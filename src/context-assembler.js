/**
 * context-assembler.js — 分层上下文组装（架构文档第 5 章）
 *
 * 固定层（system）：全局交互规则 + 角色稳定画像 —— 每轮不变，利于 Prompt Cache 前缀复用。
 * 动态层（user）  ：时间 → 相关用户画像/情绪/关系 → 持续状态 → 相关记忆/摘要 → 近期对话 → 当前消息。
 *
 * 本模块不做任何 LLM 调用，纯同步读取 + 字符串拼接，保证实时链路 20–60ms 预算。
 */

import { readFileSync } from 'node:fs';
import { tokensOf, overlap } from './state-relevance.js';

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
    .map((m) => {
      const entity = m.entity ? `（实体：${m.entity}${m.entityType ? ` / ${m.entityType}` : ''}）` : '';
      return `- 【用户的记忆】${m.content ?? m.value}（状态：${m.status ?? 'confirmed'}）${entity}`;
    })
    .join('\n');
}

function profileEntryText(value) {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (!value || typeof value !== 'object') return '';
  return [value.topic, value.name, value.detail, value.value, value.description]
    .filter((x) => typeof x === 'string' && x.trim())
    .join('：')
    .trim();
}

function isProfileEntryRelevant(value, queryText, queryTokens) {
  const text = profileEntryText(value);
  if (!text) return false;
  if (queryText.toLowerCase().includes(text.toLowerCase())) return true;
  const candidateTokens = tokensOf(text);
  return overlap(queryTokens, candidateTokens) >= 0.12;
}

/** 只从用户自己的明确自我介绍提取姓名/年龄；助手复述和疑问句不构成身份事实。 */
function extractLatestSelfIntroduction(message, history) {
  const userMessages = (Array.isArray(history) ? history : [])
    .filter((item) => item?.role === 'user' && typeof item.content === 'string')
    .slice(-12)
    .map((item) => item.content);
  userMessages.push(String(message ?? ''));

  const result = { name: null, age: null };
  const namePattern = /(?:我(?:的名字是|名叫|叫(?:做)?)|(?:以后|之后)叫我|你可以叫我)\s*([\u4e00-\u9fa5A-Za-z0-9_-]{1,12})(?=$|[\s，。！？、,.!?；;])/u;
  const agePattern = /我今年\s*(\d{1,3})\s*岁/u;

  for (const text of userMessages) {
    const nameMatch = namePattern.exec(text);
    if (nameMatch) result.name = nameMatch[1];
    const ageMatch = agePattern.exec(text);
    if (ageMatch) result.age = Number(ageMatch[1]);
  }
  return result;
}

/**
 * 稳定画像不等于每轮全量注入：
 * - 称呼与交流偏好是跨话题有效的交互基础；
 * - 兴趣、工作、习惯和已知事实只有与当前话题/近期用户表达相关时才注入；
 * - 同时兼容项目中的 basicFacts / communicationPreferences 旧字段。
 */
function selectProfileContext(profile, message, history) {
  const safeProfile = profile && typeof profile === 'object' ? profile : {};
  const selfIntroduction = extractLatestSelfIntroduction(message, history);
  const asksUserIdentity = /(?:你(?:知道|还记得|记得)我是谁|你知道我叫什么|你还记得我叫什么|我叫什么(?:名字)?|我的名字是什么)/u.test(String(message));
  const persistedNameEvidence = extractLatestSelfIntroduction(
    safeProfile.fieldMeta?.nickname?.evidence ?? '',
    []
  );
  const persistedAgeEvidence = extractLatestSelfIntroduction(
    safeProfile.fieldMeta?.age?.evidence ?? '',
    []
  );
  const recentUserText = (Array.isArray(history) ? history : [])
    .filter((item) => item?.role === 'user' && typeof item.content === 'string')
    .slice(-4)
    .map((item) => item.content);
  const queryText = [message, ...recentUserText].join(' ');
  const queryTokens = tokensOf(queryText);
  const selected = {};

  if (selfIntroduction.name) {
    selected.nickname = selfIntroduction.name;
    selected.nicknameSource = '用户近期明确自我介绍（优先于旧画像）';
  } else if (typeof safeProfile.nickname === 'string' && safeProfile.nickname.trim() &&
      (!asksUserIdentity || persistedNameEvidence.name)) {
    selected.nickname = safeProfile.nickname.trim();
  }
  if (selfIntroduction.age !== null) {
    selected.age = selfIntroduction.age;
    selected.ageSource = '用户近期明确自我介绍（优先于旧画像）';
  } else if (safeProfile.age !== undefined && safeProfile.age !== null && safeProfile.age !== '' &&
      (!asksUserIdentity || persistedAgeEvidence.age !== null)) {
    selected.age = safeProfile.age;
  }

  const preferences = safeProfile.communicationPreference ?? safeProfile.communicationPreferences;
  if (preferences && typeof preferences === 'object' && !Array.isArray(preferences)) {
    const likes = Array.isArray(preferences.likes) ? preferences.likes : [];
    const dislikes = Array.isArray(preferences.dislikes) ? preferences.dislikes : [];
    const compact = {
      likes: likes.filter((x) => typeof x === 'string' && x.trim()).slice(0, 4),
      dislikes: dislikes.filter((x) => typeof x === 'string' && x.trim()).slice(0, 4),
    };
    if (compact.likes.length || compact.dislikes.length) selected.communicationPreferences = compact;
  } else if (typeof preferences === 'string' && preferences.trim()) {
    selected.communicationPreferences = preferences.trim();
  }

  const interests = Array.isArray(safeProfile.interests) ? safeProfile.interests : [];
  const relevantInterests = interests
    .filter((item) => isProfileEntryRelevant(item, queryText, queryTokens))
    .slice(0, 3)
    .map((item) => profileEntryText(item))
    .filter(Boolean);
  if (relevantInterests.length) selected.relevantInterests = relevantInterests;

  const facts = [
    ...(Array.isArray(safeProfile.knownFacts) ? safeProfile.knownFacts : []),
    ...(Array.isArray(safeProfile.basicFacts) ? safeProfile.basicFacts : []),
  ];
  const topicalFacts = [
    safeProfile.work,
    ...(Array.isArray(safeProfile.habits) ? safeProfile.habits : [safeProfile.habits]),
  ].filter((x) => x !== undefined && x !== null && x !== '');
  const relevantFacts = [...facts, ...topicalFacts]
    // 最近明确自我介绍后，旧称呼事实不能与新称呼并列注入。
    .filter((item) => !(selfIntroduction.name && /(?:称呼|昵称|名字|叫我|叫做)/.test(profileEntryText(item))))
    .filter((item) => isProfileEntryRelevant(item, queryText, queryTokens))
    .map((item) => profileEntryText(item))
    .filter(Boolean);
  if (relevantFacts.length) selected.relevantFacts = [...new Set(relevantFacts)].slice(0, 4);

  return Object.keys(selected).length ? selected : null;
}

/** 情绪是有时间范围的理解信号，不能把几周前的即时心情永久带入每一轮。 */
function selectEmotionContext(emotion, now) {
  if (!emotion || typeof emotion !== 'object') return null;
  const ageHours = (stamp) => {
    const at = Date.parse(stamp ?? '');
    return Number.isFinite(at) ? Math.max(0, (now.getTime() - at) / 3_600_000) : null;
  };
  const recentAge = ageHours(emotion.recentEmotionAt ?? emotion.updatedAt);
  const trendAge = ageHours(emotion.trendUpdatedAt ?? emotion.updatedAt);
  // 没有时间戳的旧静态样例兼容保留；新运行时数据按时间衰减。
  const recentIsFresh = recentAge === null || recentAge <= 72;
  const trendIsFresh = trendAge === null || trendAge <= 24 * 30;
  const recentEmotion = recentIsFresh ? emotion.recentEmotion : null;
  const trend = trendIsFresh ? emotion.trend : null;
  if (!recentEmotion && !trend) return null;

  return {
    recentEmotion: recentEmotion || null,
    trend: trend || null,
    valence: recentEmotion ? emotion.valence ?? null : null,
    intensity: recentEmotion && Number.isFinite(Number(emotion.intensity))
      ? Number(emotion.intensity) : null,
    cause: recentEmotion ? emotion.cause ?? null : null,
    confidence: Number.isFinite(Number(emotion.confidence)) ? Number(emotion.confidence) : null,
  };
}

function selectRelationshipContext(relationship, message, history) {
  if (!relationship || typeof relationship !== 'object') return null;
  const result = {};
  if (relationship.stage) result.stage = relationship.stage;
  if (Number.isFinite(Number(relationship.familiarity))) {
    result.familiarity = Math.max(0, Math.min(1, Number(relationship.familiarity)));
  }
  const recentUserText = (Array.isArray(history) ? history : [])
    .filter((item) => item?.role === 'user' && typeof item.content === 'string')
    .slice(-4)
    .map((item) => item.content);
  const queryText = [message, ...recentUserText].join(' ');
  const queryTokens = tokensOf(queryText);
  const shared = Array.isArray(relationship.sharedExperiences)
    ? relationship.sharedExperiences.filter((item) => isProfileEntryRelevant(item, queryText, queryTokens))
      .slice(0, 2).map(profileEntryText).filter(Boolean)
    : [];
  if (shared.length) result.relatedSharedExperiences = shared;
  const habits = Array.isArray(relationship.interactionHabits)
    ? relationship.interactionHabits.filter((item) => isProfileEntryRelevant(item, queryText, queryTokens))
      .slice(0, 2).map(profileEntryText).filter(Boolean)
    : [];
  if (habits.length) result.relatedInteractionHabits = habits;
  return Object.keys(result).length ? result : null;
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
 *          memories?: Array<object>, characterContext?: object, historyNote?: string }} params
 * @returns {{ messages: Array<{role:string,content:string}>, snapshot: object }}
 */
export function assembleContext({
  data,
  message,
  history = [],
  profileHistory = null,
  states = [],
  memories = [],
  characterContext = null,
  historyNote = '',
  sessionId = 'session_default',
  turnId = 'turn_000',
  sequence = 0,
  userId = 'default',
  now = new Date(),
  maxHistoryRounds = DEFAULT_HISTORY_ROUNDS,
  maxDynamicChars = DEFAULT_MAX_DYNAMIC_CHARS,
}) {
  // 固定前缀：交互规则 + 角色稳定层（身份/性格/表达倾向）。用户画像也会演化，因此只在动态层按需注入。
  // 不放时间/状态/历史/话题相关的角色认知，确保 Prompt Cache 前缀稳定。
  const persona = data.persona ?? {};
  const stablePersona = {
    name: persona.name,
    role: persona.role,
    positioning: persona.positioning,
    voice: persona.voice,
  };
  // 用户画像、情绪、关系和摘要都是会变化的运行时认知，不能放进固定 system 前缀。
  // 否则 Director 每次更新都会使 Prompt Cache 前缀变化，摘要还会被误当成稳定画像。
  const profile = data.userProfile ?? {};
  // 对话历史只按话题相关性注入；身份画像则从独立的用户历史窗口提取，避免自我介绍随话题筛选而丢失。
  const profileContext = selectProfileContext(profile, message, Array.isArray(profileHistory) ? profileHistory : history);
  const emotion = selectEmotionContext(data.emotion ?? profile.emotion, now);
  const relationship = selectRelationshipContext(data.relationship ?? profile.relationship, message, history);
  const summary = String(data.summary ?? profile.summary ?? '').trim().slice(0, 1600);

  const system = [
    fixedRules(),
    '',
    '## 角色稳定层（身份边界 / 性格 / 表达倾向，每轮不变）',
    JSON.stringify(stablePersona, null, 2),
  ].join('\n');

  const dynamicBlocks = [
    timeContext(now),
    profileContext
      ? '## 与用户有关的长期信息（只在相关时自然使用）\n' + JSON.stringify(profileContext, null, 2)
      : null,
    emotion
      ? '## 用户近期情绪（理解语境用，不要机械复述或把每轮都变成情绪话题）\n' +
        JSON.stringify(emotion, null, 2) +
        '\n本轮明确表达优先；这些信息不是诊断，也不是用户永久性格标签。'
      : null,
    relationship
      ? '## 你与用户的关系认知（用于互动连续性，不要刻意强调）\n' + JSON.stringify(relationship, null, 2)
      : null,
    '## 用户持续状态（仍有效，但不相关就不要提）\n' + renderStates(states),
    '## 相关长期记忆（少量，属于用户）\n' + renderMemories(memories),
    summary ? '## 跨轮对话摘要（未完话题索引；当前表达不相关时忽略）\n' + summary : null,
    // 角色认知由 CharacterContextAssembler 按话题筛选后注入，与用户认知分区隔离
    characterContext?.text
      ? '## 角色认知（你自己的；素材不是任务清单）\n' + characterContext.text.slice(0, 1400)
      : null,
    '## 近期对话（本轮之前）\n' +
      (historyNote ? historyNote + '\n' : '') + renderHistory(history, maxHistoryRounds),
    '## 用户最新消息\n' + message,
  ].filter(Boolean);

  // 预算控制：时间/状态/角色认知/当前消息优先，历史超长时从最早的轮次开始裁。
  let user = dynamicBlocks.join('\n\n');
  if (user.length > maxDynamicChars) {
    const current = dynamicBlocks.at(-1);
    let hist = dynamicBlocks.at(-2);
    const fixed = dynamicBlocks.slice(0, -2).join('\n\n');
    const budget = Math.max(200, maxDynamicChars - fixed.length - current.length - 4);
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
    characterVersion: characterContext?.version ?? 0,
    characterCounts: characterContext?.counts ?? null,
    memoryCount: Array.isArray(memories) ? memories.length : 0,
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
