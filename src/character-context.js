/**
 * character-context.js — 角色认知的轻量检索（S2：CharacterContextAssembler）
 *
 * 原则（评审意见）：
 * - 用户认知与角色认知彻底分开：用户喜欢万青 ≠ 角色喜欢万青。
 * - 稳定价值观固定注入；兴趣/观点/知识/当前关注按话题相关性选择性注入。
 * - 零 LLM 调用，纯关键词重叠评分，保持实时链路 <20ms。
 */

const STOP = new Set(['的', '了', '和', '是', '在', '我', '你', '他', '这', '那', '有', '不', '就', '都', '也', '一个', '什么', '怎么', '觉得', '可以', '现在', '最近', '一下']);

function keywordsOf(text, minLen = 2, maxLen = 4) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ');
  const words = new Set();
  for (const chunk of s.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk.length >= minLen && chunk.length <= maxLen && !STOP.has(chunk)) words.add(chunk);
    for (let i = 0; i + 2 <= chunk.length; i++) {
      const w = chunk.slice(i, i + 2);
      if (!STOP.has(w)) words.add(w);
    }
  }
  return words;
}

function score(queryWords, text) {
  const target = keywordsOf(text);
  if (target.size === 0 || queryWords.size === 0) return 0;
  let hit = 0;
  for (const w of queryWords) if (target.has(w)) hit += 1;
  return hit / Math.min(queryWords.size, target.size);
}

/** 中文话题同义映射（极简，避免纯词法漏掉「科幻电影」→「科幻文学」） */
const TOPIC_ALIASES = [
  [['科幻', '电影', '小说', '小说家', '时间旅行'], '科幻文学'],
  [['咖啡', '手冲', '研磨'], '咖啡'],
  [['音乐', '万青', '乐队'], '独立音乐'],
  [['星星', '宇宙', '天文', '光速'], '天文学'],
  [['游戏', '开放世界'], '游戏设计'],
];

function expandQuery(message) {
  const q = String(message ?? '');
  let extra = '';
  for (const [words, topic] of TOPIC_ALIASES) {
    if (words.some((w) => q.includes(w))) extra += ` ${topic}`;
  }
  return `${q}${extra}`;
}

/**
 * 构建本轮注入的角色认知（不含用户认知）。
 * @param {{ data: object, message: string, limits?: object }} params
 */
export function buildCharacterContext({ data = {}, message = '', limits = {} } = {}) {
  const max = { activities: 2, interests: 2, beliefs: 2, knowledge: 2, preferences: 2, ...limits };
  const qWords = keywordsOf(expandQuery(message));
  const persona = data.persona ?? {};
  const core = data.characterCore ?? {};
  const cState = data.characterState ?? {};

  // 稳定层：身份边界 + 价值观（每轮固定，简短）
  const identity = persona.identity ?? {};
  const stable = [
    `身份：${identity.summary ?? core.identity ?? '以小满的身份存在'}`,
    identity.whenAsked ? `被追问身份时：${identity.whenAsked}` : '',
    `价值观：${(persona.personality?.values ?? core.values ?? []).join('；')}`,
    '硬边界：用户偏好不是角色偏好，不要把用户的兴趣写成自己的。',
  ].filter(Boolean).join('\n');

  const pick = (items, textOf, limit) => {
    if (!Array.isArray(items)) return [];
    return items
      .map((item) => ({ item, s: score(qWords, textOf(item)) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => ({ ...x.item, _relevance: Math.round(x.s * 100) / 100 }));
  };

  // 角色当前活动：唯一数据源是 persona.characterState.currentActivities。
  // 用户问「最近在读什么 / 在忙什么 / 最近怎么样」时直接注入；其他话题只在词法相关时带一句。
  const activitySource = Array.isArray(persona.characterState?.currentActivities)
    ? persona.characterState.currentActivities
    : [];
  const asksAboutActivity = /读什么|在读|看书|最近.*(忙|干嘛|做什么|怎么样)|日常|生活里|这段时间/.test(String(message));
  const activities = activitySource
    .filter((a) => a && (a.status ?? 'active') === 'active')
    .map((a) => ({ ...a, s: score(qWords, `${a.type ?? ''} ${a.description ?? ''}`) }))
    .filter((a) => a.s > 0 || asksAboutActivity)
    .sort((a, b) => b.s - a.s)
    .slice(0, (max.activities ?? 2))
    .map((a) => ({ ...a, _relevance: Math.round(a.s * 100) / 100 }));

  const interests = pick(
    cState.interests && cState.interests.length
      ? cState.interests
      : cState.currentInterests?.map((t) => ({ topic: typeof t === 'string' ? t : t.topic })),
    (i) => `${i.topic ?? ''} ${i.status ?? ''}`,
    max.interests
  ).filter((i) => i.status !== 'seed' || i._relevance >= 0.5);

  const beliefs = pick(
    data.characterBeliefs?.beliefs ?? cState.currentOpinions?.map((o) => ({ topic: o.topic, statement: o.stance })) ?? [],
    (b) => `${b.topic ?? ''} ${b.statement ?? b.stance ?? ''}`,
    max.beliefs
  ).filter((b) => (b.status ?? 'active') !== 'retracted');

  const knowledge = pick(
    data.characterKnowledge?.items ?? [],
    (k) => `${k.topic ?? ''} ${k.subtopic ?? ''} ${k.claim ?? ''}`,
    max.knowledge
  ).filter((k) => k.status === 'active' && k.claim_type !== 'inferred');

  const prefs = [];
  for (const kind of ['likes', 'dislikes']) {
    for (const p of pick((persona.preferences?.[kind] ?? []).map((x) => ({ text: x })), (x) => x.text, max.preferences)) {
      prefs.push(`${kind === 'likes' ? '喜欢' : '不喜欢'}：${p.text}`);
    }
  }

  // 注意：toConversationView().current_focus 是字符串数组；currentInterests 已经是兴趣列表，
  // 不能再拿来当 focus 复用（重复注入），更不能把字符串直接交给 pick()——
  // 展开字符串会把每个汉字变成对象属性，Prompt 里出现 {"0":"科","1":"幻"...}。
  const focusSource = Array.isArray(cState.current_focus)
    ? cState.current_focus
    : typeof cState.current_focus === 'string'
      ? [cState.current_focus]
      : [];
  const focus = pick(
    focusSource.map((f) => (typeof f === 'string' ? { label: f } : f)),
    (f) => String(f?.label ?? f?.topic ?? ''),
    2
  )
    .map((f) => f.label ?? f.topic)
    .filter((x) => typeof x === 'string' && x.length > 0);

  const lines = [
    '## 角色自己的认知（你自己的，不是用户的）',
    stable,
    activities.length
      ? `你当前的真实活动（可以直接据此回答近况，不要另编）：${activities.map((a) => `${a.description}（来源 ${a.source ?? 'character_state'}，更新于 ${a.updatedAt ?? '—'}）`).join('；')}`
      : '',
    interests.length ? `你已形成的兴趣（只在相关时自然带出）：${interests.map((i) => i.topic).join('、')}` : '',
    beliefs.length ? `你自己的观点（可以坚持，不必迎合）：${beliefs.map((b) => b.statement ?? b.stance).join('；')}` : '',
    knowledge.length ? `你读到的东西（别当资料汇报）：${knowledge.map((k) => k.claim).join('；')}` : '',
    prefs.length ? prefs.join('\n') : '',
    focus.length ? `你正在关注：${focus.join('、')}` : '',
  ].filter(Boolean).join('\n');

  return {
    text: lines,
    stableText: stable,
    counts: { activities: activities.length, interests: interests.length, beliefs: beliefs.length, knowledge: knowledge.length, preferences: prefs.length, focus: focus.length },
    version: cState.version ?? 0,
    details: { activities, interests, beliefs, knowledge, preferences: prefs, focus },
  };
}
