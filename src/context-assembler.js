/**
 * context-assembler.js — 分层上下文组装（架构文档第 5 章）
 *
 * 固定层（system）：全局交互规则 + 角色画像 —— 每轮不变，利于 Prompt Cache 前缀复用。
 * 动态层（user）  ：时间 → 用户持续状态 → 少量相关长期记忆 → 近期对话 → 当前消息。
 *
 * 本模块不做任何 LLM 调用，纯同步读取 + 字符串拼接，保证实时链路 20–60ms 预算。
 */

import { readFileSync } from 'node:fs';

const PROMPT_PATH = new URL('../prompts/realtime.system.md', import.meta.url);
let fixedPromptCache = null;

function fixedRules() {
  if (fixedPromptCache === null) fixedPromptCache = readFileSync(PROMPT_PATH, 'utf-8');
  return fixedPromptCache;
}

/** 最近历史默认窗口（一轮 = user + assistant） */
const DEFAULT_HISTORY_ROUNDS = 8;
/** 动态层字符预算（约 1.5 字 ≈ 1 token，控制 Prefill 成本） */
const DEFAULT_MAX_DYNAMIC_CHARS = 6000;

function renderHistory(history, limit) {
  const safe = Array.isArray(history)
    ? history.filter((h) => h && ['user', 'assistant'].includes(h.role) && typeof h.content === 'string')
    : [];
  const recent = safe.slice(-limit * 2);
  if (recent.length === 0) return '（本轮是会话第一条消息）';
  return recent.map((h) => `${h.role === 'user' ? '用户' : '小满'}：${h.content}`).join('\n');
}

function renderStates(states) {
  if (!Array.isArray(states) || states.length === 0) return '（当前没有活跃状态）';
  return states.map((s) => `- [${s.category}/${s.key}] ${s.value}（置信度 ${s.confidence ?? '—'}，来源 turn ${s.source?.turnId ?? '—'}）`).join('\n');
}

function renderMemories(memories) {
  if (!Array.isArray(memories) || memories.length === 0) return '（本轮不注入长期记忆）';
  return memories
    .map((m) => `- 【用户的记忆】${m.content ?? m.value}（状态：${m.status ?? 'confirmed'}）`)
    .join('\n');
}

function timeContext(now) {
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `## 当前时间（系统运行时时钟，可信）\n${fmt.format(now)}（Asia/Shanghai）`;
}

/**
 * 组装本轮上下文。
 * @param {{ data: object, message: string, history?: Array<object>, states?: Array<object>,
 *          sessionId?: string, turnId?: string, sequence?: number, userId?: string,
 *          now?: Date, maxHistoryRounds?: number, maxDynamicChars?: number,
 *          memories?: Array<object> }} params
 * @returns {{ messages: Array<{role:string,content:string}>, snapshot: object }}
 */
export function assembleContext({
  data,
  message,
  history = [],
  states = [],
  memories = [],
  sessionId = 'session_default',
  turnId = 'turn_000',
  sequence = 0,
  userId = 'default',
  now = new Date(),
  maxHistoryRounds = DEFAULT_HISTORY_ROUNDS,
  maxDynamicChars = DEFAULT_MAX_DYNAMIC_CHARS,
}) {
  // 固定前缀：规则 + 稳定角色画像。不放时间/状态/历史，确保缓存稳定。
  const system = [
    fixedRules(),
    '',
    '## 你的人格设定（稳定，不随对话变化）',
    JSON.stringify(data.persona ?? {}, null, 2),
    '',
    '## 用户画像（长期稳定信息，未提及不要主动抖出来）',
    JSON.stringify(data.userProfile ?? {}, null, 2),
  ].join('\n');

  const dynamicBlocks = [
    timeContext(now),
    `## 用户持续状态（仍有效，但不相关就不要提）\n${renderStates(states)}`,
    `## 相关长期记忆（少量）\n${renderMemories(memories)}`,
    `## 近期对话（本轮之前）\n${renderHistory(history, maxHistoryRounds)}`,
    `## 用户最新消息\n${message}`,
  ];

  // 预算控制：优先保证时间/状态/当前消息，历史超长时从最早的轮次开始裁。
  let user = dynamicBlocks.join('\n\n');
  if (user.length > maxDynamicChars) {
    const fixed = dynamicBlocks.slice(0, 3).join('\n\n');
    const current = dynamicBlocks[4];
    const budget = Math.max(200, maxDynamicChars - fixed.length - current.length - 4);
    let hist = dynamicBlocks[3];
    while (hist.length > budget && hist.length > 40) {
      const lines = hist.split('\n');
      if (lines.length <= 3) break;
      // 一次砍掉最早一轮（两行）
      hist = ['## 近期对话（本轮之前，已裁减）', ...lines.slice(3)].join('\n');
    }
    user = [fixed, hist, current].join('\n\n');
  }

  const snapshot = Object.freeze({
    sessionId,
    turnId,
    sequence,
    userId,
    personaVersion: data.personaVersion ?? 'persona_v1',
    stateVersion: data.stateVersion ?? 0,
    summaryVersion: data.summaryVersion ?? 0,
    messageWindowStartSequence: Math.max(0, sequence - Math.min(history.length, maxHistoryRounds * 2)),
    messageWindowEndSequence: sequence,
    assembledAt: now.toISOString(),
    fixedChars: system.length,
    dynamicChars: user.length,
  });

  return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], snapshot };
}

/** 给日志/前端用的纯文本摘要 */
export function describeSnapshot(snapshot) {
  return `${snapshot.turnId} seq=${snapshot.sequence} state=v${snapshot.stateVersion} window=${snapshot.messageWindowStartSequence}-${snapshot.messageWindowEndSequence}`;
}
