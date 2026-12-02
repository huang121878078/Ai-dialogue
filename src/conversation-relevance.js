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
 * - 不简单截断到最近 1 轮：上一轮也可能完全无关，旧话题也可能重新变相关；
 * - 话题切换 / 观点修正 / 追问 用通用话语信号识别，不用领域关键词；
 * - 判断失败时宁可不带，也不让已经结束的话题继续影响回复。
 */

import { tokensOf } from './state-relevance.js';

/** 通用话题切换话语标记（不是领域词表） */
const TOPIC_SHIFT_RE = /^(对了|另外|换个|换一个|不说这个|算了|话说回来|话说|再说|回到|说回)/;
/** 通用观点修正话语标记 */
export const CORRECTION_RE = /改主意|改想法|说错|我说错|不是.*而是|其实我|其实|倒觉得|换个说法|更正|我撤回|我之前说/;
/**
 * 通用追问/承接表达：拆成几类模式，不靠一条「必须以疑问词开头」的正则。
 * 1) 疑问词开头（含省略）
 * 2) 疑问词前有称谓/主语（「你为什么…」）
 * 3) 指向上一轮表达的引用结构（「你刚才说…」）
 * 4) 承接/省略主语
 */
const FOLLOW_UP_PATTERNS = [
  /^\s*(为什么|怎么|怎么会|然后呢|还有呢|后来呢|它|他|她|那|这个|那个|真的吗|是吗|继续|具体|说说|展开)/,
  /(你|您|你们)(为什么|怎么|怎么会|刚才|之前|说的|提到的|觉得|喜欢|手上|最近)/,
  /(刚才|之前|先前|前面|你说的|你刚才|你提到|你上次|上面说的)/,
  /^\s*(那么|所以|于是|接着|然后|后来|这倒是|也就是说)/,
];

/** 低信息词：时间/语气/指示词，任何话题都会出现，不能作为相关性的有效证据 */
const LOW_INFO_TOKENS = new Set([
  '今天', '昨天', '明天', '最近', '现在', '刚才', '后来', '然后', '一下', '一点',
  '有点', '真的', '这个', '那个', '这样', '那样', '怎么', '什么', '还有', '就是',
]);
const LOW_INFO_WEIGHT = 0.2;
const MIN_EFFECTIVE_HITS = 1;

/** 用户问「我是谁」时，精确找最近一次由用户本人说出的姓名，而不是助手的猜测/复述。 */
const USER_IDENTITY_QUERY_RE = /(?:你(?:知道|还记得|记得)我是谁|你知道我叫什么|你还记得我叫什么|我叫什么(?:名字)?|我的名字是什么)/u;
const EXPLICIT_USER_NAME_RE = /(?:我(?:的名字是|名叫|叫(?:做)?)|(?:以后|之后)叫我|你可以叫我)\\s*[\\u4e00-\\u9fa5A-Za-z0-9_-]{1,12}(?=$|[\\s，。！？、,.!?；;])/u;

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

const weightOf = (token) => (LOW_INFO_TOKENS.has(token) ? LOW_INFO_WEIGHT : 1);

/**
 * @param {{ history: Array<object>, message: string, limit?: number,
 *          threshold?: number }} params
 * @returns {{ selected: Array<object>, excluded: Array<object>, scores: object,
 *          reason: string, keptRounds: number[], correction: boolean }}
 */
export function selectRelevantHistory({
  history = [],
  message = '',
  limit = 4,
  threshold = 0.12,
} = {}) {
  const rounds = toRounds(history);
  if (rounds.length === 0) {
    return { selected: [], excluded: [], scores: {}, reason: 'no_history', keptRounds: [], correction: false };
  }

  const msg = String(message ?? '');
  const qTokens = tokensOf(msg);
  const shifted = TOPIC_SHIFT_RE.test(msg);
  const correction = CORRECTION_RE.test(msg);
  const followUp = FOLLOW_UP_PATTERNS.some((re) => re.test(msg));

  // 这是「用户问自己的身份」，不是「用户问角色是谁」。
  // 只取最近一轮用户明确自报姓名的原话，不把助手的确认/猜测当作身份事实。
  if (USER_IDENTITY_QUERY_RE.test(msg)) {
    const identityRound = [...rounds].reverse().find((round) =>
      round.messages.some((item) => item.role === 'user' && EXPLICIT_USER_NAME_RE.test(contentOf(item)))
    );
    if (identityRound) {
      return {
        selected: identityRound.messages,
        excluded: rounds.filter((round) => round.index !== identityRound.index).flatMap((round) => round.messages),
        scores: Object.fromEntries([[identityRound.index, 'explicit_user_identity']]),
        reason: 'explicit_user_identity',
        keptRounds: [identityRound.index],
        correction,
      };
    }
    return {
      selected: [],
      excluded: rounds.flatMap((round) => round.messages),
      scores: {},
      reason: 'user_identity_not_found',
      keptRounds: [],
      correction,
    };
  }

  // 追问/省略：没有词面重叠也必须保留最近一轮用于指代消解
  if (followUp && !shifted) {
    const last = rounds.at(-1);
    return {
      selected: last.messages,
      excluded: rounds.slice(0, -1).flatMap((r) => r.messages),
      scores: Object.fromEntries([[last.index, 'continuation']]),
      reason: 'follow_up',
      keptRounds: [last.index],
      correction,
    };
  }

  const scored = rounds.map((round) => {
    const text = round.messages.map(contentOf).join(' ');
    const rTokens = tokensOf(text);
    let qTotal = 0;
    let rTotal = 0;
    let hitWeight = 0;
    for (const t of qTokens) {
      qTotal += weightOf(t);
      if (rTokens.has(t)) hitWeight += weightOf(t);
    }
    for (const t of rTokens) rTotal += weightOf(t);
    const lexical = Math.min(1, hitWeight / Math.min(qTotal || 1, rTotal || 1));
    const age = rounds.length - 1 - round.index;
    const recency = 1 / (1 + age * 0.15);

    // 有效证据不足（只命中「今天」这类低信息词）时不保留，与查询长短无关
    let score = hitWeight >= MIN_EFFECTIVE_HITS ? lexical * recency : 0;

    // 最近一轮加成只在有足够有效证据时生效
    if (round.index === rounds.length - 1 && !shifted && hitWeight >= MIN_EFFECTIVE_HITS) score += 0.15;
    if (shifted) score *= 0.4;
    // 观点修正不再等同于话题切换：旧讨论背景保留，是否失效由当前消息与状态层决定。
    // 旧轮次只要与当前表达有实质重叠就保底留下（阈值 + 0.05），否则角色会丢掉「用户改了什么主意」。
    if (correction && hitWeight >= MIN_EFFECTIVE_HITS && lexical >= 0.15) {
      score = Math.max(score * 0.85, threshold + 0.05);
    }

    return {
      round,
      score: Math.min(1, Math.round(score * 1000) / 1000),
      lexical: Math.round(lexical * 1000) / 1000,
      effectiveHits: Math.round(hitWeight * 100) / 100,
    };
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
    evidence: Object.fromEntries(scored.map((x) => [x.round.index, x.effectiveHits])),
    reason: kept.length ? 'relevance_scored' : 'no_relevant_history',
    keptRounds: [...keptIndexes],
    correction,
  };
}
