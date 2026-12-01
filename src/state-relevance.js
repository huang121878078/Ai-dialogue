/**
 * state-relevance.js — Context Relevance Engine（通用上下文相关性引擎）
 *
 * 设计约束（重要）：
 * - **不认识任何具体话题**：代码里没有任何业务词表，
 *   也没有按状态类别做 if-else 过滤。任意话题组合走同一套判断。
 * - 判断依据全部是通用信号：
 *   1. 词法重叠（2-gram + 中文片段），无人工词表
 *   2. 第一人称自述结构（用户当前是否直接陈述自身状况）
 *   3. 时间有效性（状态新鲜度 / durationType）
 *   4. 置信度
 *   5. 话题延续桥接（当前消息 ↔ 上一轮用户消息 ↔ 状态，三者链式相关）
 *   6. 上下文预算（top N + 阈值；判断失败宁可不注入）
 * - 状态永远完整保留在 StateManager，筛选只影响本轮 Generator 上下文。
 *
 * 典型行为（不是硬编码，是上述信号的自然结果）：
 *   - 只谈市场行情  → 与「身体不适」状态词法无重叠 → 不注入
 *   - 「我身体不舒服，没心思看盘」→ 与状态重叠 + 自述结构 → 注入
 *   - 开发者从未预设的话题组合也按同一套信号判断。
 */

const STOP = new Set([
  '的', '了', '和', '是', '在', '我', '你', '他', '这', '那', '有', '不', '就', '都', '也',
  // 通用疑问/功能词：任何话题都会出现，不能拿来判断两个话题是否相关
  '一个', '什么', '怎么', '怎样', '怎么办', '还是', '可以', '知道', '觉得', '这个', '那个',
  '这样', '那样', '真的', '一下', '一点', '有点', '还有', '就是', '但是', '因为', '所以',
  '如果', '最近', '现在', '今天', '昨天', '明天', '后来', '然后',
]);

/** 通用中文 / 英文片段切分（2-gram + 2~4 字整块），不含任何领域词表 */
export function tokensOf(text) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ');
  const words = new Set();
  for (const chunk of s.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk.length === 1) words.add(chunk);
    if (chunk.length >= 2 && chunk.length <= 4 && !STOP.has(chunk)) words.add(chunk);
    for (let i = 0; i + 2 <= chunk.length; i++) {
      const w = chunk.slice(i, i + 2);
      if (!STOP.has(w)) words.add(w);
    }
  }
  return words;
}

/** overlap coefficient：短查询与长状态之间比 Jaccard 更稳 */
export function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const w of a) if (b.has(w)) hit += 1;
  return hit / Math.min(a.size, b.size);
}

/**
 * 通用第一人称自述结构：主语是「我」，且陈述自身处境。
 * 这不是话题词表——任何「我 + 状况」都适用。
 */
function isSelfStatement(message) {
  const m = String(message ?? '');
  return /^\s*(我|最近我|我现在|我今天|我昨天|我这|刚才我|我刚才|我最近|我自己|说实话我)/.test(m) ||
    /(我(现在|最近|这两天|这阵子|今天|昨天|刚才)?[^，。！？；]{0,10}(了|着|在|有|觉得|感觉|有点|挺))/.test(m);
}

/** 用户主动询问过去：通用回忆句式，不是业务规则 */
const RECALL_RE = /还记得|记得我|之前说|上次说|先前|以前.*(事|说)|我的状态|那些事|当时|此前/;

/**
 * 通用极性信号：「没意思」和「有意思」词面重合但含义相反。
 * 只看**重合词本身前面**是否有否定字，不看整句——
 * 否则「已经发生，但还没完全结束」会被误判成否定整件事。
 */
function tokenNegated(text, token) {
  const idx = String(text ?? '').indexOf(token);
  if (idx < 0) return false;
  return /[没不无非未]/.test(String(text)[idx - 1] ?? '');
}

export function polarityMismatch(message, stateValue, queryTokens, stateTokens) {
  const shared = [...queryTokens].filter((t) => t.length >= 2 && stateTokens.has(t));
  if (shared.length === 0) return false;
  const mismatch = shared.filter((t) => tokenNegated(message, t) !== tokenNegated(stateValue, t)).length;
  return mismatch / shared.length >= 0.5;
}

/** 时间有效性：越旧越弱；一次性状态过期后明显降权（通用，不针对某类内容） */
function recencyFactor(state, now) {
  const t = Date.parse(state.updatedAt ?? state.createdAt ?? '');
  if (!Number.isFinite(t)) return 0.85;
  const days = Math.max(0, (now - t) / 86_400_000);
  const decay = 1 / (1 + days / 21);
  const once = state.metadata?.durationType === 'one_time' ? 0.6 : 1;
  return Math.max(0.3, decay * once);
}

/**
 * 判断哪些活跃状态值得进入本轮 Generator 上下文。
 * @param {{ states: Array<object>, message: string, history?: Array<object>,
 *          limit?: number, threshold?: number, now?: Date }} params
 * @returns {{ selected: Array<object>, excluded: Array<object>, scores: object,
 *          reason: string, signals: object }}
 */
export function selectRelevantStates({
  states = [],
  message = '',
  history = [],
  limit = 3,
  threshold = 0.2,
  now = new Date(),
} = {}) {
  const safe = Array.isArray(states) ? states.filter((s) => s && s.status === 'active') : [];
  if (safe.length === 0) return { selected: [], excluded: [], scores: {}, reason: 'no_active_states', signals: {} };

  const msg = String(message ?? '');
  const qTokens = tokensOf(msg);
  const lastUser = (Array.isArray(history) ? history : [])
    .filter((h) => h?.role === 'user')
    .slice(-1)
    .map((h) => h.content)
    .join(' ');
  const lastTokens = tokensOf(lastUser);

  if (RECALL_RE.test(msg)) {
    const picked = safe.slice(0, Math.max(limit, 5));
    return {
      selected: picked,
      excluded: safe.filter((s) => !picked.includes(s)),
      scores: Object.fromEntries(picked.map((s) => [s.stateId ?? s.key, 'recall'])),
      reason: 'explicit_recall',
      signals: {},
    };
  }

  const self = isSelfStatement(msg);
  const scored = safe.map((s) => {
    const stateTokens = tokensOf(`${s.key ?? ''} ${s.value ?? ''}`);
    const lexical = overlap(qTokens, stateTokens);
    // 话题延续桥接：当前消息与上一轮相似，且上一轮与状态相似时才生效。
    // 用户换了话题，桥接自然归零——不需要知道新话题是什么。
    const bridge = overlap(qTokens, lastTokens) * overlap(lastTokens, stateTokens) * 0.4;
    const base = lexical + bridge;
    const polarityFactor = polarityMismatch(msg, s.value, qTokens, stateTokens) ? 0.3 : 1;
    const score = base === 0
      ? 0
      : base * (self ? 1.8 : 1) * polarityFactor * recencyFactor(s, now) * (0.8 + 0.2 * (Number(s.confidence) || 0.6));
    return {
      state: s,
      score: Math.min(1, Math.round(score * 1000) / 1000),
      signals: {
        lexical: Math.round(lexical * 1000) / 1000,
        bridge: Math.round(bridge * 1000) / 1000,
        selfStatement: self,
        polarityMatch: polarityFactor === 1,
        recency: Math.round(recencyFactor(s, now) * 100) / 100,
      },
    };
  });

  const selected = scored
    .filter((x) => x.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.state);
  const selectedIds = new Set(selected.map((s) => s.stateId ?? s.key));

  return {
    selected,
    excluded: safe.filter((s) => !selectedIds.has(s.stateId ?? s.key)),
    scores: Object.fromEntries(scored.map((x) => [x.state.stateId ?? x.state.key, x.score])),
    reason: selected.length ? 'relevance_scored' : 'no_relevant_state',
    signals: Object.fromEntries(scored.map((x) => [x.state.stateId ?? x.state.key, x.signals])),
  };
}
