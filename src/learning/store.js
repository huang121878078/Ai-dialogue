/**
 * store.js — 学习系统的 JSON 存储层（读取 / 校验 / 原子写入 / 对话视图映射）
 *
 * 文档 5 节要求：第一阶段用 JSON 模拟持久化，但**必须校验**，避免模型输出直接覆盖文件。
 * 本模块负责：
 *  - 统一路径与读写（写入用「临时文件 + rename」保证原子性）
 *  - 结构校验（缺字段/类型错误时抛错，而不是静默覆盖）
 *  - toConversationView：把学习版的 character_state + beliefs 映射成对话侧（E 模式）视图
 */

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DATA_DIR = path.join(ROOT, 'data');
export const CHARACTER_DIR = path.join(DATA_DIR, 'character');
export const RESEARCH_DIR = path.join(DATA_DIR, 'research');
export const FIXTURE_DIR = path.join(RESEARCH_DIR, 'fixtures');

/** 数据文件清单（学习系统自有数据，与对话侧的 data/character_state.json 分离） */
export const FILES = {
  core: path.join(CHARACTER_DIR, 'character_core.json'),
  seeds: path.join(CHARACTER_DIR, 'interest_seeds.json'),
  state: path.join(CHARACTER_DIR, 'character_state.json'),
  knowledge: path.join(CHARACTER_DIR, 'character_knowledge.json'),
  beliefs: path.join(CHARACTER_DIR, 'character_beliefs.json'),
  queue: path.join(CHARACTER_DIR, 'curiosity_queue.json'),
  history: path.join(CHARACTER_DIR, 'evolution_history.json'),
  researchTasks: path.join(RESEARCH_DIR, 'research_tasks.json'),
};

/**
 * 读取 JSON 数据文件
 * @param {string} filePath
 * @returns {Promise<object>}
 */
export async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf-8'));
}

/**
 * 原子写入 JSON（先写 .tmp 再 rename，避免中断产生半截文件）
 * @param {string} filePath
 * @param {object} data
 */
export async function writeJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  await rename(tmp, filePath);
}

/**
 * 一次性加载学习系统的全部数据（读取时做最小结构校验）
 * @returns {Promise<{core, seeds, state, knowledge, beliefs, queue, history, researchTasks}>}
 */
export async function loadLearningData() {
  const [core, seeds, state, knowledge, beliefs, queue, history, researchTasks] = await Promise.all([
    readJson(FILES.core),
    readJson(FILES.seeds),
    readJson(FILES.state),
    readJson(FILES.knowledge),
    readJson(FILES.beliefs),
    readJson(FILES.queue),
    readJson(FILES.history),
    readJson(FILES.researchTasks),
  ]);
  assertShape(core, ['name', 'identity', 'values', 'boundaries', 'learning_policy'], 'character_core');
  assertShape(seeds, ['seeds'], 'interest_seeds');
  assertShape(state, ['version', 'interests'], 'character_state');
  assertShape(knowledge, ['version', 'items'], 'character_knowledge');
  assertShape(beliefs, ['version', 'beliefs'], 'character_beliefs');
  assertShape(queue, ['tasks'], 'curiosity_queue');
  assertShape(history, ['entries'], 'evolution_history');
  assertShape(researchTasks, ['tasks'], 'research_tasks');
  return { core, seeds, state, knowledge, beliefs, queue, history, researchTasks };
}

/**
 * 最小结构校验：缺关键字段直接抛错（防止模型/脚本写坏数据结构）
 * @param {object} obj
 * @param {string[]} keys
 * @param {string} label
 */
export function assertShape(obj, keys, label) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  for (const k of keys) {
    if (!(k in obj)) throw new Error(`${label} 缺少必填字段：${k}`);
  }
}

/** 中文停用词（仅用于关键词匹配） */
const STOP_WORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '与', '就',
  '都', '也', '说', '很', '更', '最', '不', '要', '会', '能', '可以', '一个', '一种', '自己',
  '什么', '怎么', '因为', '所以', '但是', '而且', '如果', '虽然',
]);

/** 提取实词（2 字滑窗近似，避免引入分词依赖） */
function keywordsOf(text) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ');
  const words = new Set();
  for (const chunk of s.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk.length <= 4 && chunk.length >= 2 && !STOP_WORDS.has(chunk)) words.add(chunk);
    for (let i = 0; i + 2 <= chunk.length; i++) {
      const w = chunk.slice(i, i + 2);
      if (!STOP_WORDS.has(w)) words.add(w);
    }
  }
  return words;
}

/**
 * 按当前话题检索角色知识（供 Generator 注入，不全量塞 prompt）
 * 评分：话题关键词与 claim 的关键词重叠率 + 置信度微调
 * @param {Array<{claim: string, topic: string, status?: string, confidence?: number}>} items
 * @param {string} query 用户当前消息或话题
 * @param {{limit?: number, minScore?: number}} [options]
 * @returns {Array<object>} 命中的知识条目（按分数降序）
 */
export function retrieveKnowledge(items, query, { limit = 3, minScore = 0.08 } = {}) {
  const list = Array.isArray(items) ? items.filter((k) => k && k.status !== 'retracted') : [];
  if (list.length === 0) return [];
  const qKws = keywordsOf(query);
  if (qKws.size === 0) return [];

  const scored = [];
  for (const item of list) {
    const text = `${item.topic ?? ''} ${item.claim ?? ''}`;
    const kKws = keywordsOf(text);
    if (kKws.size === 0) continue;
    let hit = 0;
    for (const w of qKws) if (kKws.has(w)) hit += 1;
    const overlap = hit / Math.min(qKws.size, kKws.size);
    const conf = Number.isFinite(item.confidence) ? item.confidence : 0.6;
    const score = overlap + conf * 0.05;
    if (overlap >= minScore) scored.push({ item, score, overlap });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({ ...s.item, _score: Math.round(s.score * 1000) / 1000 }));
}

/**
 * 把学习版状态映射为对话侧（E 模式）的 character_state 视图。
 * 映射规则：
 *  - interests（emerging/established 或 confidence >= 0.5）→ currentInterests
 *  - beliefs（status=active）→ currentOpinions（revision_status 决定「是否真的修正过」，
 *    不再用 revision_history.length 判断——登记证据 ≠ 修正观点）
 *  - open_topics（status=pending）→ openTopics
 *  - knowledge（传入时）→ knowledgeDigest（按 topic 聚合的条数摘要；具体内容由运行时检索注入）
 * 说明：只映射「已提交/已审核」的数据，候选区不进入对话视图（文档 2.4）。
 * @param {object} state
 * @param {object} beliefsDoc
 * @param {object} [knowledgeDoc]
 * @returns {{initiative, currentInterests, currentOpinions, openTopics, recentContributions, knowledgeDigest}}
 */
export function toConversationView(state, beliefsDoc, knowledgeDoc = { items: [] }) {
  const activeInterests = (state.interests ?? []).filter(
    (i) => i.status === 'emerging' || i.status === 'established' || (i.confidence ?? 0) >= 0.5
  );
  const currentInterests = activeInterests.map((i) => {
    const focus = (state.current_focus ?? []).find((f) => String(f).includes(i.topic));
    return focus ? `${i.topic}（正在关注：${focus}）` : i.topic;
  });

  const currentOpinions = (beliefsDoc.beliefs ?? [])
    .filter((b) => b.status === 'active')
    .map((b) => {
      const status = b.revision_status ?? 'unchanged';
      let reason = '基于已有认知与审美判断';
      if (status === 'revised') reason = '观点已依据新证据修正';
      else if (status === 'under_review') reason = '有新证据与这一观点存在张力，仍在评估';
      else if (status === 'uncertain') reason = '目前不太确定，倾向于保留判断';
      return {
        id: b.id,
        topic: b.topic,
        stance: b.statement,
        reason,
        confidence: b.confidence ?? 0.6,
        strength: b.confidence >= 0.75 ? 'strong' : 'lean',
        revisionStatus: status,
      };
    });

  // 知识摘要（按 topic 聚合；具体条目由 retrieveKnowledge 在每轮按话题检索）
  const digest = new Map();
  for (const k of knowledgeDoc.items ?? []) {
    if (k.status === 'retracted') continue;
    const t = k.topic ?? '其他';
    digest.set(t, (digest.get(t) ?? 0) + 1);
  }
  const knowledgeDigest = [...digest.entries()].map(([topic, count]) => ({ topic, count }));

  return {
    initiative: state.initiative ?? 'moderate',
    currentInterests,
    currentOpinions,
    openTopics: (state.open_topics ?? []).filter((t) => t.status === 'pending'),
    recentContributions: state.recent_contributions ?? [],
    knowledgeDigest,
  };
}

/** 简单深拷贝（结构化数据，无函数） */
export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 稳定排序辅助：按字符串 id 排序 */
export function byId(a, b) {
  return String(a.id).localeCompare(String(b.id));
}
