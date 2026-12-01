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
        },
        required: ['content', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['stateChanges', 'summaryUpdate', 'memoryCandidates'],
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

/**
 * @param {{ client: object, stateManager: object, memoryStore?: object, emit?: Function,
 *          logDir?: string, onUpdate?: Function }} options
 */
export function createAsyncDirector({ client, stateManager, memoryStore, emit = () => {}, logDir, onUpdate, queueAdapter = null }) {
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
      `用户本轮消息：${event.message}`,
      `AI 本轮回复：${event.reply}`,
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
    const memoryWrite = memoryStore
      ? await memoryStore.add({
          userId: event.userId,
          eventId: event.eventId ?? `${event.sessionId}:${event.turnId}`,
          turnId: event.turnId,
          candidates: parsed.memoryCandidates ?? [],
          summaryUpdate: parsed.summaryUpdate ?? null,
        })
      : { added: 0, skipped: 'no_store' };

    const payload = {
      turnId: event.turnId,
      sequence: event.sequence,
      commit,
      summaryUpdate: parsed.summaryUpdate ?? null,
      memoryCandidates: parsed.memoryCandidates ?? [],
      memoryWrite,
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
