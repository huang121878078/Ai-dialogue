/**
 * async-director.js — 后台认知分析器（架构文档第 7 章）
 *
 * 职责：对话**完成后**异步识别状态变更候选，交给 StateManager 校验提交。
 * 硬约束：
 * - 实时回复不等待本模块；enqueue() 立即返回。
 * - 分析失败只记死信，不影响已发出的回复。
 * - 单会话串行消费，避免同一会话内部再乱序。
 */

import { readFile } from 'node:fs/promises';
import { SessionLogger } from './logger.js';

/** DeepSeek json_schema strict 模式要求：所有对象 required 补全 + additionalProperties:false */
const STATE_CHANGE_SCHEMA = {
  type: 'object',
  properties: {
    stateChanges: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: ['create', 'confirm', 'resolve', 'retract', 'expire', 'uncertain'] },
          category: { type: 'string' },
          key: { type: 'string' },
          value: { type: 'string' },
          confidence: { type: 'number' },
          importance: { type: 'number' },
          durationType: { type: 'string', enum: ['temporary', 'long_term', 'one_time'] },
          sourceTurnId: { type: 'string' },
          sequence: { type: 'integer' },
          evidence: { type: 'string' },
        },
        required: ['operation', 'category', 'key', 'value', 'confidence', 'importance', 'durationType', 'sourceTurnId', 'sequence', 'evidence'],
        additionalProperties: false,
      },
    },
    summaryUpdate: { type: ['string', 'null'] },
    memoryCandidates: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          reason: { type: 'string' },
          entity: { type: ['string', 'null'] },
          entityType: { type: ['string', 'null'] },
          confidence: { type: 'number' },
          evidence: { type: 'string' },
        },
        required: ['content', 'reason', 'entity', 'entityType', 'confidence', 'evidence'],
        additionalProperties: false,
      },
    },
    profileUpdates: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: ['nickname', 'age', 'interests', 'work', 'habits', 'communicationPreference'] },
          value: { type: ['string', 'number', 'array', 'null'], items: { type: 'string' }, maxItems: 20 },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidence: { type: 'string' },
        },
        required: ['field', 'value', 'confidence', 'evidence'],
        additionalProperties: false,
      },
    },
    emotionUpdate: {
      type: ['object', 'null'],
      properties: {
        recentEmotion: { type: ['string', 'null'] },
        trend: { type: ['string', 'null'] },
        valence: { type: ['string', 'null'], enum: ['positive', 'neutral', 'negative', 'mixed', null] },
        intensity: { type: ['number', 'null'], minimum: 0, maximum: 5 },
        cause: { type: ['string', 'null'] },
        expressionType: { type: 'string', enum: ['explicit', 'implicit', 'mixed', 'uncertain'] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        evidence: { type: 'string' },
      },
      required: ['recentEmotion', 'trend', 'valence', 'intensity', 'cause', 'expressionType', 'confidence', 'evidence'],
      additionalProperties: false,
    },
    relationshipUpdate: {
      type: ['object', 'null'],
      properties: {
        stage: { type: ['string', 'null'] },
        familiarity: { type: 'number', minimum: 0, maximum: 1 },
        note: { type: ['string', 'null'] },
        evidence: { type: 'string' },
      },
      required: ['stage', 'familiarity', 'note', 'evidence'],
      additionalProperties: false,
    },
  },
  required: ['stateChanges', 'summaryUpdate', 'memoryCandidates', 'profileUpdates', 'emotionUpdate', 'relationshipUpdate'],
  additionalProperties: false,
};

let promptCache = null;
async function loadPrompt() {
  if (promptCache === null) {
    promptCache = await readFile(new URL('../prompts/async-director.system.md', import.meta.url), 'utf-8');
  }
  return promptCache;
}

/** 从模型输出里提取 JSON（容忍 ```json 围栏） */
function extractJson(text) {
  const src = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(src);
  const body = fenced ? fenced[1].trim() : src;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** 规范化证据文本：允许 Director 添加「用户明确表示：」等说明前缀，但核心引文必须来自用户原话。 */
function normalizeEvidenceText(value) {
  return String(value ?? '')
    .replace(/^(?:用户)?(?:明确)?(?:表示|说|提到|自述|说过)\s*[:：]?\s*/u, '')
    .replace(/[\s，。！？；：、“”"'‘’（）()【】,.!?;:]/gu, '')
    .toLowerCase();
}

function hasEvidenceText(value) {
  return typeof value === 'string' && value.trim().length >= 2;
}

function evidenceMatchesUser(event, evidence) {
  if (!hasEvidenceText(evidence)) return false;
  const quote = normalizeEvidenceText(evidence);
  if (!quote || quote.length < 2) return false;
  const sources = [
    event.message,
    ...(Array.isArray(event.recentUserMessages) ? event.recentUserMessages : []),
  ];
  return sources.some((source) => {
    const normalized = normalizeEvidenceText(source);
    return normalized.includes(quote);
  });
}

/**
 * @param {{ client: object, stateManager: object, memoryStore?: object, emit?: Function,
 *          logDir?: string, onUpdate?: Function }} options
 */
export function createAsyncDirector({ client, stateManager, memoryStore, userStore = null, emit = () => {}, logDir, onUpdate, queueAdapter = null }) {
  /** @type {Array<object>} 待处理事件（单队列，按入队顺序） */
  const queue = [];
  let running = false;
  const deadLetters = [];
  const waiters = [];
  const logger = new SessionLogger({ logDir, prefix: 'director-' });

  const notifyIdle = () => {
    if (running || queue.length > 0) return;
    while (waiters.length) waiters.shift()();
  };

  /** 等待队列清空（仅测试/离线脚本使用；实时链路绝不调用） */
  function idle() {
    if (!running && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  /**
   * 用户认知更新：模型只提出候选，代码做字段白名单、置信度和来源校验后再提交。
   * 没有充分证据就返回 null，不强制更新画像/情绪/关系。
   */
  async function applyUserUpdates(event, parsed) {
    if (!userStore) return { profile: [], emotion: null, relationship: null };
    const MIN = 0.7;
    const evidenceOk = (s) => evidenceMatchesUser(event, s);
    const result = { profile: [], emotion: null, relationship: null };

    const allowedFields = new Set(['nickname', 'age', 'interests', 'work', 'habits', 'communicationPreference']);
    for (const raw of Array.isArray(parsed.profileUpdates) ? parsed.profileUpdates : []) {
      if (!raw || !allowedFields.has(raw.field) || !evidenceOk(raw.evidence)) continue;
      if (!(Number(raw.confidence) >= MIN)) continue;
      let value = raw.value;
      if (Array.isArray(value)) value = value.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20);
      else if (typeof value === 'string') value = value.trim();
      else if (typeof value === 'number') {
        if (raw.field !== 'age' || !Number.isInteger(value) || value < 0 || value > 120) continue;
      } else if (value !== null) continue;
      if (value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
      if (typeof userStore.patchProfile !== 'function') continue;
      await userStore.patchProfile(event.userId, { [raw.field]: value }, {
        source: `director:${event.turnId}`,
        confidence: Number(raw.confidence),
        evidence: raw.evidence.trim(),
      });
      result.profile.push({ field: raw.field, value, confidence: Number(raw.confidence) });
    }

    const emo = parsed.emotionUpdate;
    if (emo && evidenceOk(emo.evidence) && Number.isFinite(Number(emo.confidence))) {
      const expressionType = ['explicit', 'implicit', 'mixed', 'uncertain'].includes(emo.expressionType)
        ? emo.expressionType : 'explicit';
      const confidence = Number(emo.confidence);
      const minEmotionConfidence = expressionType === 'implicit' || expressionType === 'uncertain' ? 0.8 : 0.68;
      const hasRecentEmotion = typeof emo.recentEmotion === 'string' && emo.recentEmotion.trim().length > 0;
      const hasTrendCandidate = typeof emo.trend === 'string' && emo.trend.trim().length > 0;
      // 情绪趋势至少需要多条用户原话作依据；单轮情绪不能直接升级成「近期趋势」。
      const historicalExpressions = (Array.isArray(event.recentUserMessages) ? event.recentUserMessages : [])
        .map(normalizeEvidenceText)
        .filter((text) => text.length >= 2);
      const enoughHistoryForTrend = new Set(historicalExpressions).size >= 2;
      const canUpdateTrend = hasTrendCandidate && enoughHistoryForTrend && confidence >= 0.8;

      if (confidence >= minEmotionConfidence && (hasRecentEmotion || canUpdateTrend) &&
          typeof userStore.setEmotion === 'function') {
        const current = typeof userStore.getEmotion === 'function'
          ? await userStore.getEmotion(event.userId) : {};
        const currentSequence = Number(current?.sequence ?? -1);
        const incomingSequence = Number(event.sequence ?? -1);
        // 多 worker / 任务恢复时，旧轮次不能覆盖较新的情绪状态。
        if (incomingSequence >= 0 && currentSequence > incomingSequence) {
          result.emotion = { skipped: 'stale_sequence' };
        } else {
          const now = new Date().toISOString();
          const valenceValues = new Set(['positive', 'neutral', 'negative', 'mixed']);
          const intensityValue = Number(emo.intensity);
          const validIntensity = Number.isFinite(intensityValue) && intensityValue >= 0 && intensityValue <= 5
            ? Math.round(intensityValue * 10) / 10 : null;
          const next = {
            ...current,
            recentEmotion: hasRecentEmotion ? emo.recentEmotion.trim() : current.recentEmotion ?? null,
            trend: canUpdateTrend ? emo.trend.trim() : current.trend ?? null,
            valence: hasRecentEmotion
              ? (valenceValues.has(emo.valence) ? emo.valence : null)
              : current.valence ?? null,
            intensity: hasRecentEmotion ? validIntensity : current.intensity ?? null,
            cause: hasRecentEmotion && typeof emo.cause === 'string' && emo.cause.trim()
              ? emo.cause.trim() : hasRecentEmotion ? null : current.cause ?? null,
            expressionType: hasRecentEmotion ? expressionType : current.expressionType ?? null,
            confidence,
            evidence: emo.evidence.trim(),
            sourceTurnId: event.turnId,
            sequence: incomingSequence >= 0 ? incomingSequence : currentSequence,
            recentEmotionAt: hasRecentEmotion ? now : current.recentEmotionAt ?? null,
            trendUpdatedAt: canUpdateTrend ? now : current.trendUpdatedAt ?? null,
            updatedAt: now,
          };
          await userStore.setEmotion(event.userId, next);
          result.emotion = {
            recentEmotion: next.recentEmotion,
            trend: next.trend,
            valence: next.valence,
            intensity: next.intensity,
          };
        }
      }
    }

    const rel = parsed.relationshipUpdate;
    if (rel && hasEvidenceText(rel.evidence) && Number.isFinite(Number(rel.familiarity)) &&
        Number(rel.familiarity) >= 0 && Number(rel.familiarity) <= 1 &&
        typeof userStore.setRelationship === 'function') {
      const current = typeof userStore.getRelationship === 'function' ? await userStore.getRelationship(event.userId) : {};
      const next = {
        ...current,
        stage: typeof rel.stage === 'string' && rel.stage.trim() ? rel.stage.trim() : current.stage ?? null,
        familiarity: Number(rel.familiarity),
        notes: typeof rel.note === 'string' && rel.note.trim()
          ? [...(Array.isArray(current.notes) ? current.notes : []), rel.note.trim()].slice(-20)
          : current.notes ?? [],
        evidence: rel.evidence.trim(),
        sourceTurnId: event.turnId,
        updatedAt: new Date().toISOString(),
      };
      await userStore.setRelationship(event.userId, next);
      result.relationship = { stage: next.stage, familiarity: next.familiarity };
    }
    return result;
  }

  async function analyze(event) {
    const startedAt = Date.now();
    const system = await loadPrompt();
    // 本地 StateManager 同步、Redis StateManager 异步；统一 await
    const currentStates = (await stateManager.getStates(event.userId)) ?? [];
    const user = [
      `turnId: ${event.turnId}`,
      `sequence: ${event.sequence}`,
      `sessionId: ${event.sessionId}`,
      `当前活跃状态（供你判断是新增、确认还是解决）：`,
      JSON.stringify(currentStates, null, 2),
      '',
      `当前用户认知基线（只有证据充分才更新，没变化就留空/null）：`,
      JSON.stringify(event.userContext ?? {}, null, 2),
      '',
      '近期用户原话（从旧到新；仅用于判断跨轮趋势和事实证据）：',
      JSON.stringify(Array.isArray(event.recentUserMessages) ? event.recentUserMessages : [], null, 2),
      '',
      `用户本轮消息：${event.message}`,
      `AI 本轮回复（只用于理解对话，不得作为用户事实或情绪证据）：${event.reply}`,
    ].join('\n');

    const res = await client.chatCompletion({
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0.1,
      jsonSchema: { name: 'state_change_candidates', schema: STATE_CHANGE_SCHEMA },
      stage: 'director',
      label: '异步',
    });
    const parsed = extractJson(res.content);
    if (!parsed || !Array.isArray(parsed.stateChanges)) {
      throw new Error(`Director 输出无法解析为状态候选：${String(res.content).slice(0, 200)}`);
    }

    // 二次校验：只接受与本轮来源一致、字段完整的候选（不信任模型自报的 turnId/sequence）
    const candidates = parsed.stateChanges
      .filter((c) => c && typeof c === 'object')
      .filter((c) => c.operation && c.category && c.key && c.value)
      .filter((c) => evidenceMatchesUser(event, c.evidence))
      .map((c) => ({
        ...c,
        sourceTurnId: event.turnId,
        sequence: event.sequence,
        confidence: Math.min(1, Math.max(0, Number(c.confidence) || 0)),
        importance: Math.min(1, Math.max(0, Number(c.importance) || 0.5)),
      }));

    const commit = await stateManager.apply({
      userId: event.userId,
      sessionId: event.sessionId,
      turnId: event.turnId,
      sequence: event.sequence,
      eventId: event.eventId ?? `${event.sessionId}:${event.turnId}`,
      candidates,
    });

    // S2：memoryCandidates / summaryUpdate 不再只是返回值，落盘供下一轮检索
    const verifiedMemoryCandidates = (Array.isArray(parsed.memoryCandidates) ? parsed.memoryCandidates : [])
      .filter((candidate) => candidate && typeof candidate === 'object')
      .filter((candidate) => evidenceMatchesUser(event, candidate.evidence));
    const memoryWrite = memoryStore
      ? await memoryStore.add({
          userId: event.userId,
          eventId: event.eventId ?? `${event.sessionId}:${event.turnId}`,
          turnId: event.turnId,
          candidates: verifiedMemoryCandidates,
          summaryUpdate: parsed.summaryUpdate ?? null,
        })
      : { added: 0, skipped: 'no_store' };

    const userUpdates = await applyUserUpdates(event, parsed);

    const payload = {
      turnId: event.turnId,
      sequence: event.sequence,
      commit,
      summaryUpdate: parsed.summaryUpdate ?? null,
      memoryCandidates: verifiedMemoryCandidates,
      memoryWrite,
      userUpdates,
      latencyMs: Date.now() - startedAt,
      tokens: { input: res.promptTokens ?? 0, output: res.completionTokens ?? 0 },
    };
    emit('state_update', payload);
    onUpdate?.(payload);
    logger.log({ timestamp: new Date().toISOString(), event: { ...event, reply: undefined }, payload, rawOutput: res.content });
    return payload;
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const event = queue.shift();
        try {
          await analyze(event);
        } catch (err) {
          deadLetters.push({ event, error: err?.message ?? String(err), at: new Date().toISOString() });
          console.warn(`[director] 异步分析失败（不影响已发回复）：${err?.message ?? err}`);
        }
      }
    } finally {
      running = false;
      notifyIdle();
    }
  }

  /**
   * 入队后立即返回——实时链路不等待。
   * @param {object} event
   */
  function enqueue(event) {
    // 真实 Redis 模式：直接投递到可靠队列（Stream），进程内队列不再参与
    if (queueAdapter?.enqueue) return queueAdapter.enqueue(event);
    queue.push(event);
    // 让本轮 SSE done / res.end 先完成，再启动后台分析
    setImmediate(() => { pump().catch(() => {}); });
    return { queued: true, queueSize: queue.length };
  }

  return {
    enqueue, analyze, idle,
    getDeadLetters: () => deadLetters.slice(),
    getQueueSize: () => queue.length,
  };
}

/** 导出 schema 供单测校验结构 */
export { STATE_CHANGE_SCHEMA };
