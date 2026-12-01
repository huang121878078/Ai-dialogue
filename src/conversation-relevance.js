/**
 * conversation-relevance.js — Conversation Context Relevance（对话历史相关性）
 *
 * 与 State Relevance 分工：
 * - State Relevance 决定「哪些持续状态」进入当前上下文；
 * - Memory Relevance 决定「哪些长期记忆」进入当前上下文；
 * - 本模块决定「近期哪些对话片段仍值得保留」。
 *
 * 设计约束：
 * - 不认识任何具体话题，源码里没有任何业务词表；
 * - 完整历史始终留在存储层（前端 history / 日志），这里只决定本轮 Prompt 带哪些片段；
 * - 不简单截断到最近 1 轮：上一轮也可能完全无关；
 * - 话题切换 / 观点修正 / 追问 用通用话语信号识别，不用领域关键词；
 * - 判断失败时宁可不带，也不让已经结束的话题继续影响回复。
 */

import { tokensOf, overlap } from './state-relevance.js';

/** 通用话题切换话语标记（不是领域词表） */
const TOPIC_SHIFT_RE = /^(对了|另外|换个|换一个|不说这个|算了|话说回来|话说|再说|回到|说回)/;
/** 通用观点修正话语标记 */
const CORRECTION_RE = /改主意|改想法|说错|我说错|不是.*而是|其实|倒觉得|换个说法|更正|我撤回/;
/** 通用追问/省略表达：需要上一轮做指代消解 */
const FOLLOW_UP_RE = /^(为什么|怎么|怎么会|然后呢|还有呢|后来呢|它|他|她|那|这个|那个|真的吗|是吗|继续|具体|说说|展开)/;

function contentOf(message) {
  return typeof message?.content === 'string' ? message.content : '';
}

/** 把扁平历史切成 (user, assistant) 轮次；不成对的消息单独成组 */
function toRounds(history) {
  const safe = Array.isArray(history)
    ? history.filter((h) => h && ['user', 'assistant'].includes(h.role) && typeof h.content === 'string')
    : [];
  const rounds = [];
  let current = null;
  for (const h of safe) {
    if (!current || current.role === 'assistant') {
      current = { role: h.role, messages: [h], index: rounds.length };
      rounds.push(current);
    } else {
      current.messages.push(h);
      current.role = h.role; // 更新最后一条的角色，否则后续 user 会被并进同一轮
    }
  }
  return rounds;
}

/**
 * @param {{ history: Array<object>, message: string, limit?: number,
 *          threshold?: number }} params
 * @returns {{ selected: Array<object>, excluded: Array<object>, scores: object,
 *          reason: string, keptRounds: number[] }}
 */
export function selectRelevantHistory({
  history = [],
  message = '',
  limit = 4,
  threshold = 0.12,
} = {}) {
  const rounds = toRounds(history);
  if (rounds.length === 0) {
    return { selected: [], excluded: [], scores: {}, reason: 'no_history', keptRounds: [] };
  }

  const msg = String(message ?? '');
  const qTokens = tokensOf(msg);
  const shifted = TOPIC_SHIFT_RE.test(msg);
  const corrected = CORRECTION_RE.test(msg);
  const followUp = FOLLOW_UP_RE.test(msg);

  // 追问/省略：没有词面重叠也必须保留最近一轮用于指代消解
  if (followUp && !shifted) {
    const last = rounds.at(-1);
    return {
      selected: last.messages,
      excluded: rounds.slice(0, -1).flatMap((r) => r.messages),
      scores: Object.fromEntries([[last.index, 'continuation']]),
      reason: 'follow_up',
      keptRounds: [last.index],
    };
  }

  const scored = rounds.map((round) => {
    const text = round.messages.map(contentOf).join(' ');
    const rTokens = tokensOf(text);
    const lexical = overlap(qTokens, rTokens);
    const hits = [...qTokens].filter((t) => rTokens.has(t)).length;
    const age = rounds.length - 1 - round.index;
    const recency = 1 / (1 + age * 0.15);
    // 长查询只命中一个泛化词（如「今天」）属于弱证据，不保留旧话题
    let score = qTokens.size >= 4 && hits < 2 ? 0 : lexical * recency;

    // 最近一轮通常最相关；话题切换时这个加成失效
    if (round.index === rounds.length - 1 && !shifted && score > 0) score += 0.15;
    // 话题切换：之前的话题整体降权（通用话语信号，不判断具体是什么话题）
    if (shifted) score *= 0.4;
    // 观点修正：旧表达里与新表达重合的部分应该被新说法取代，降权
    if (corrected && lexical > 0) score *= 0.25;

    return { round, score: Math.min(1, Math.round(score * 1000) / 1000), lexical: Math.round(lexical * 1000) / 1000 };
  });

  const kept = scored
    .filter((x) => x.score >= threshold)
    .sort((a, b) => b.round.index - a.round.index)
    .slice(0, limit)
    .sort((a, b) => a.round.index - b.round.index);

  const keptIndexes = new Set(kept.map((x) => x.round.index));
  return {
    selected: rounds.filter((r) => keptIndexes.has(r.index)).flatMap((r) => r.messages),
    excluded: rounds.filter((r) => !keptIndexes.has(r.index)).flatMap((r) => r.messages),
    scores: Object.fromEntries(scored.map((x) => [x.round.index, x.score])),
    reason: kept.length ? 'relevance_scored' : 'no_relevant_history',
    keptRounds: [...keptIndexes],
  };
}
