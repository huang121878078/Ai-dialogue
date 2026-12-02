/**
 * realtime-turn.js — 文档第 4 章的实时主链路
 *
 * 用户消息 → 生成 turnId/sequence → 组装上下文快照 → **一次**流式 LLM 调用
 * → 首个有效文本立即推送 → done → 之后才把事件交给异步 Director。
 *
 * 实时主链路绝不等待 Director / StateManager 的模型分析。
 */

import { assembleContext } from './context-assembler.js';
import { buildCharacterContext } from './character-context.js';
import { selectRelevantStates } from './state-relevance.js';
import { selectRelevantHistory } from './conversation-relevance.js';
import { createControlStripper, parseReplyControl, splitSegments, EMOTES } from './reply-format.js';
import { TEMPERATURES, estimateCostCNY } from './model-client.js';
import { SessionLogger } from './logger.js';

/** 进程内会话序号（生产应放 Redis；实验台够用） */
const sequences = new Map();
export function nextSequence(sessionId) {
  const id = String(sessionId ?? 'session_default');
  const n = (sequences.get(id) ?? 0) + 1;
  sequences.set(id, n);
  return n;
}
export function resetSequences() {
  sequences.clear();
}

/**
 * @param {{ client: object, data: object, message: string, history?: Array<object>,
 *   sessionId?: string, userId?: string, sequence?: number, stateManager?: object,
 *   director?: object, memoryStore?: object, emit?: Function, externalSignal?: AbortSignal,
 *   includeThinking?: boolean, logDir?: string, now?: Date, preflightMs?: number }} params
 */
export async function runRealtimeTurn({
  client,
  data,
  message,
  history = [],
  sessionId = 'session_default',
  userId = 'default',
  sequence: explicitSequence,
  stateManager,
  memoryStore,
  director,
  emit = () => {},
  externalSignal,
  includeThinking = false,
  logDir,
  now = new Date(),
  preflightMs = 0,
}) {
  const gatewayReceivedAt = Date.now();
  const sequence = Number.isFinite(explicitSequence) ? explicitSequence : nextSequence(sessionId);
  const turnId = `turn_${String(sequence).padStart(3, '0')}`;
  const eventId = `${sessionId}:${turnId}`;
  const metrics = {
    mode: 'S',
    turnId,
    sequence,
    gatewayReceivedAt,
    messagePersistedAt: gatewayReceivedAt, // 实验台消息随请求到达即视为已记录
    contextLoadStartAt: null,
    contextReadyAt: null,
    llmRequestStartAt: null,
    llmFirstTextAt: null,
    serverFirstDeltaAt: null,
    modelTTFTMs: null,
    e2eTTFTMs: null,
    directorLatencyMs: 0, // 架构约束：Director 不在首字链路上
    generatorFirstTokenMs: null,
    generatorTokens: { input: 0, output: 0 },
    cachedTokens: 0,
    llmCalls: 1,
    totalLatencyMs: 0,
    preflightMs: Number.isFinite(Number(preflightMs)) ? Number(preflightMs) : 0,
    contextPrepareMs: 0,
    stateReadMs: 0,
    memorySearchMs: 0,
    summaryReadMs: 0,
    contextAssemblerMs: 0,
    degraded: false,
    estimatedCostCNY: 0,
  };

  const logger = new SessionLogger({ logDir });
  let reply = '';
  let reasoning = '';
  let segments = [];
  let emote = null;

  try {
    // ---- 1. 上下文快照（无 LLM、无远程依赖） ----
    metrics.contextLoadStartAt = Date.now();
    // 身份问题只需要角色自己的资料；不要把用户画像、情绪、关系、历史或摘要带入自我介绍。
    const asksAboutIdentity = /(?:你(?:到底)?是谁|你叫什么(?:名字)?|你的名字|你是什么(?:身份|角色|模型)?|你是(?:个)?\s*(?:AI|人工智能|机器人|真人|人|模型)(?:吗)?|你是不是\s*(?:AI|人工智能|机器人|真人|人|模型))/i.test(String(message));
    // 更广义的角色问题也不应拿用户记忆充当角色回答依据。
    const asksAboutCharacter = asksAboutIdentity || /(?:你(为什么|怎么|最近|平时|觉得|喜欢|在|读|看|手上)|你的|你自己)/.test(String(message));
    // 所有彼此独立的存储读取并发启动，避免 Redis RTT 串行叠加在首字延迟上。
    // 身份问题仍只读取角色资料；其他问题的状态、记忆与摘要按需并行读取。
    const measureAsync = async (task) => {
      const startedAt = Date.now();
      const value = await task();
      return { value, elapsedMs: Date.now() - startedAt };
    };
    const stateTask = measureAsync(async () => {
      if (asksAboutIdentity) return { states: [], version: 0 };
      if (typeof stateManager?.getSnapshot === 'function') {
        return (await stateManager.getSnapshot(userId)) ?? { states: [], version: 0 };
      }
      const [states, version] = await Promise.all([
        Promise.resolve(stateManager?.getStates?.(userId) ?? []),
        Promise.resolve(stateManager?.getVersion?.(userId) ?? 0),
      ]);
      return { states, version };
    });
    const memoryTask = measureAsync(async () => {
      if (asksAboutCharacter || typeof memoryStore?.search !== 'function') return [];
      return (await memoryStore.search(message, { userId, limit: 3 })) ?? [];
    });
    const suppliedSummary = data.summary ?? data.userProfile?.summary;
    const summaryTask = measureAsync(async () => {
      if (asksAboutIdentity) return '';
      if (suppliedSummary !== undefined) return suppliedSummary ?? '';
      if (typeof memoryStore?.getSummary === 'function') return (await memoryStore.getSummary(userId)) ?? '';
      return '';
    });

    const [stateResult, memoryResult, summaryResult] = await Promise.all([
      stateTask, memoryTask, summaryTask,
    ]);
    const allActiveStates = stateResult.value.states ?? [];
    const stateVersion = asksAboutIdentity ? 0 : (stateResult.value.version ?? 0);
    const memories = memoryResult.value;
    const persistedSummary = summaryResult.value;
    metrics.stateReadMs = stateResult.elapsedMs;
    metrics.memorySearchMs = memoryResult.elapsedMs;
    metrics.summaryReadMs = summaryResult.elapsedMs;

    const stateSelection = selectRelevantStates({ states: allActiveStates, message, history });
    const states = asksAboutIdentity ? [] : stateSelection.selected;
    // 完整历史始终留在存储层；本轮只带与当前话题相关的片段。
    const historySelection = selectRelevantHistory({ history, message });
    const effectiveHistory = asksAboutIdentity ? [] : historySelection.selected;
    // 角色认知只读本地角色资料，与用户存储读取无关。
    const characterContext = buildCharacterContext({ data, message });
    const contextData = asksAboutIdentity
      ? {
          persona: data.persona,
          personaVersion: data.personaVersion,
          characterState: data.characterState,
          characterCore: data.characterCore,
          characterBeliefs: data.characterBeliefs,
          characterKnowledge: data.characterKnowledge,
          stateVersion: 0,
          summary: '',
        }
      : { ...data, stateVersion, summary: persistedSummary ?? '' };

    const assembleStartedAt = Date.now();
    const { messages, snapshot } = assembleContext({
      data: contextData,
      message,
      history: effectiveHistory,
      profileHistory: asksAboutIdentity ? [] : history,
      states,
      memories,
      characterContext,
      // 观点修正时保留讨论背景，但明确标注旧观点不能覆盖当前表达（通用提示，不含业务词）
      historyNote: !asksAboutIdentity && historySelection.correction
        ? '（历史中的旧观点可能已被用户当前表达修正，以本轮消息为准）'
        : '',
      sessionId,
      turnId,
      sequence,
      userId,
      now,
    });
    metrics.contextAssemblerMs = Date.now() - assembleStartedAt;
    metrics.contextReadyAt = Date.now();
    metrics.contextPrepareMs = metrics.contextReadyAt - metrics.contextLoadStartAt;

    emit('message_start', {
      turnId, sequence, sessionId,
      snapshot: {
        ...snapshot,
        activeStates: states.length,
        totalActiveStates: allActiveStates.length,
        stateSelectionReason: stateSelection.reason,
        historyRoundsKept: historySelection.keptRounds.length,
        historyRoundsTotal: Math.ceil(history.length / 2),
        historySelectionReason: historySelection.reason,
        characterContext: characterContext.counts,
      },
    });

    // ---- 2. 唯一一次模型调用：流式，收到有效文本立即推送 ----
    const stripper = createControlStripper((text) => {
      if (!text) return;
      if (metrics.serverFirstDeltaAt === null) {
        metrics.serverFirstDeltaAt = Date.now();
        metrics.e2eTTFTMs = metrics.serverFirstDeltaAt - gatewayReceivedAt;
      }
      emit('delta', { turnId, text });
    });

    metrics.llmRequestStartAt = Date.now();
    const result = await client.streamChatCompletion({
      messages,
      temperature: TEMPERATURES.generator,
      externalSignal,
      includeThinking,
      stage: 'generator',
      label: 'S 实时',
      onDelta: (chunk) => {
        reply += chunk;
        stripper.push(chunk);
        if (metrics.llmFirstTextAt === null && chunk) {
          metrics.llmFirstTextAt = Date.now();
          metrics.modelTTFTMs = metrics.llmFirstTextAt - metrics.llmRequestStartAt;
        }
      },
      onReasoning: (text) => {
        reasoning += text;
        if (includeThinking) emit('reasoning', { text, source: 'generator' });
      },
    });
    stripper.flush();

    const parsed = parseReplyControl(reply);
    reply = parsed.text;
    emote = parsed.emote;
    segments = splitSegments(reply);
    if (reply.length < 15) emote = null;
    metrics.generatorFirstTokenMs = result.firstTokenMs ?? null;
    metrics.generatorTokens = { input: result.promptTokens ?? 0, output: result.completionTokens ?? 0 };
    metrics.cachedTokens = result.cachedTokens ?? 0;
    metrics.usageKnown = result.usageKnown !== false;
    metrics.estimatedCostCNY = estimateCostCNY({
      directorTokens: { input: 0, output: 0 },
      generatorTokens: metrics.generatorTokens,
    });
    metrics.totalLatencyMs = Date.now() - gatewayReceivedAt;

    emit('done', {
      metrics,
      turnId,
      segments,
      emote,
      emoteMeta: emote && Object.hasOwn(EMOTES, emote) ? EMOTES[emote] : null,
      degraded: false,
    });

    // ---- 3. 对话已经完成，之后才投递异步事件（不阻塞响应） ----
    const event = {
      eventId, userId, sessionId, turnId, sequence,
      message, reply: parsed.text,
      // 供 Director 判断画像/情绪/关系变化；不是模型结论，只是当前 Redis 中的事实基线
      userContext: {
        profile: data.userProfile ?? {},
        emotion: data.emotion ?? {},
        relationship: data.relationship ?? {},
        summary: contextData.summary,
      },
      // Director 使用最近若干条用户原话判断情绪是否延续，不能只凭本轮一句话推断长期趋势。
      // 仅传用户消息，不把 Generator 的措辞混入用户事实/情绪证据。
      recentUserMessages: (Array.isArray(history) ? history : [])
        .filter((item) => item?.role === 'user' && typeof item.content === 'string')
        .slice(-8)
        .map((item) => item.content.slice(0, 500)),
      occurredAt: new Date().toISOString(),
      schemaVersion: 1,
    };
    // enqueue() 只做入队（Director 内部用 setImmediate 启动分析），不等待任何模型调用。
    // Redis enqueue 返回 Promise：必须显式吞掉 rejection，避免未处理的 Promise rejection；
    // 但绝不 await，否则会把入队 I/O 加进首字延迟。
    try {
      const enqueueResult = director?.enqueue(event);
      if (enqueueResult && typeof enqueueResult.then === 'function') {
        enqueueResult.catch((err) => {
          console.error(`[realtime] Director 事件入队失败（eventId=${eventId}）：${err?.message ?? err}`);
          emit?.('director_error', {
            eventId,
            message: err?.message ?? String(err),
            note: '入队失败，本轮回复不受影响；该事件需由 Outbox/重试机制补偿',
          });
        });
      }
    } catch (err) {
      console.error(`[realtime] Director 事件入队失败（eventId=${eventId}）：${err?.message ?? err}`);
      emit?.('director_error', { eventId, message: err?.message ?? String(err) });
    }

    logger.log({
      timestamp: new Date().toISOString(),
      mode: 'S',
      message,
      reply: parsed.text,
      segments,
      emote,
      snapshot,
      activeStates: states,
      allActiveStates,
      stateSelection,
      history,
      historySelection,
      historyInjected: effectiveHistory,
      asksAboutCharacter,
      asksAboutIdentity,
      memories,
      characterContext: { text: characterContext.text, counts: characterContext.counts, version: characterContext.version, details: characterContext.details },
      // 完整 Generator Prompt（评审要求：能看到模型实际收到了什么）
      generatorMessages: messages,
      generatorReasoning: includeThinking ? reasoning : null,
      asyncEvent: event,
      metrics,
    });

    return {
      reply: parsed.text, segments, emote, brief: null, validation: null,
      metrics, snapshot, memories, characterContext, generatorMessages: messages,
      stateSelection, allActiveStates, historySelection, historyInjected: effectiveHistory,
      asksAboutCharacter, asksAboutIdentity, loggerFile: logger.filePath,
    };
  } catch (err) {
    metrics.totalLatencyMs = Date.now() - gatewayReceivedAt;
    logger.log({ timestamp: new Date().toISOString(), mode: 'S', message, reply, metrics, error: err?.message ?? String(err) });
    throw err;
  }
}
