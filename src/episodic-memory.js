/**
 * episodic-memory.js — S2 轻量长期记忆闭环
 *
 * Director 产出的 memoryCandidates / summaryUpdate 不再只是返回值：
 * 这里把它们按 eventId 去重后追加到 JSONL，下一轮实时上下文按话题检索少量相关条目。
 * 静态 data/memories.json 作为基线候选，与新增候选共用同一检索接口。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const STOP = new Set(['的', '了', '和', '是', '在', '我', '你', '他', '这', '那', '有', '不', '就', '都', '也', '一个', '什么', '怎么']);

function keywordsOf(text) {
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

/**
 * IDF 自动降权：高频泛词（在任何话题里都容易出现）权重自然降低，
 * 不需要人工列举任何领域词表。
 */
function buildIdf(queryWords, pool) {
  const n = pool.length || 1;
  const map = new Map();
  for (const w of queryWords) {
    const df = pool.reduce((count, m) => count + (keywordsOf(m.content).has(w) ? 1 : 0), 0);
    // 平滑 IDF：出现在很多条记忆里的词权重低，冷门词权重高。无人工词表。
    map.set(w, Math.log(1 + (n + 1) / (df + 0.5)));
  }
  return map;
}

function relevance(queryWords, text, idf) {
  const target = keywordsOf(text);
  let strongest = 0;
  let hits = 0;
  for (const w of queryWords) {
    const matched = target.has(w) || (w.length === 2 && text.includes(w)) || (w.length === 1 && text.includes(w));
    if (!matched) continue;
    hits += 1;
    if (w.length >= 2) {
      const weight = idf.get(w) ?? 1;
      strongest = Math.max(strongest, Math.min(0.55, 0.1 + weight * 0.2));
    }
  }
  if (hits === 0) return 0;
  // 长查询只命中一个词属于弱证据（「生活没意思」命中「外卖分量变少」这类误召回），
  // 要求至少两个不同词命中；短查询仍允许一个。
  if (queryWords.size >= 4 && hits < 2) return 0;
  if (strongest === 0) return 0.25; // 仅单字命中，弱证据
  return Math.min(1, strongest + Math.min(0.2, Math.max(0, hits - 1) * 0.08));
}

/** 把 Director 的分析结果规范化成可存储记忆行（本地 JSONL / Redis 共用） */
export function buildMemoryRows({
  userId = 'default', eventId, turnId, candidates = [], summaryUpdate = null,
  at = new Date().toISOString(),
} = {}) {
  const rows = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const content = String(c?.content ?? '').trim();
    if (!content) continue;
    const rawConfidence = Number(c.confidence);
    const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0;
    const evidence = String(c.evidence ?? '').trim();
    // 缺少可追溯证据的候选只能作为 inferred 保留，不能因默认置信度而变成已确认事实。
    const confirmed = confidence >= 0.75 && evidence.length >= 2;
    rows.push({
      eventId, userId, turnId, at, kind: 'director_candidate',
      content,
      reason: String(c.reason ?? 'Director 异步提取'),
      evidence,
      confidence,
      status: confirmed ? 'confirmed' : 'inferred',
      // 实体型记忆的结构化索引：宠物名/人名/项目名等单实体即可高置信召回
      entity: typeof c.entity === 'string' && c.entity.trim() ? c.entity.trim() : null,
      entityType: typeof c.entityType === 'string' && c.entityType.trim() ? c.entityType.trim() : null,
    });
  }
  if (typeof summaryUpdate === 'string' && summaryUpdate.trim()) {
    rows.push({
      eventId, userId, turnId, at, kind: 'summary_update',
      content: summaryUpdate.trim(), reason: '会话摘要更新', status: 'confirmed',
    });
  }
  return rows;
}

/** 纯检索：对一组记忆行评分、过滤、取 top-N。Redis 与本地文件共用 */
export function searchMemoryPool(pool, query, { limit = 3, minScore = 0.2 } = {}) {
  const qWords = keywordsOf(query);
  if (!qWords.size || !Array.isArray(pool)) return [];
  const idf = buildIdf(qWords, pool);
    return pool
      .map((m) => {
        let score = relevance(qWords, m.content, idf);
        // 精确实体召回：高区分度实体（宠物名/人名/项目名）单独命中即可，
        // 不受「长查询至少两个词」的通用规则限制。
        const entity = String(m.entity ?? '').trim();
        if (entity.length >= 2 && String(query).includes(entity)) {
          score = Math.max(score, entity.length >= 3 ? 0.75 : 0.6);
        }
        if (m.status === 'inferred' || /^推测/.test(m.content)) score *= 0.4;
      return { ...m, _score: Math.round(score * 1000) / 1000 };
    })
    .filter((m) => m._score >= minScore && !['expired', 'retracted', 'disputed', 'inferred'].includes(m.status))
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map((m) => ({ ...m, _score: Math.round(m._score * 100) / 100 }));
}

/**
 * @param {{ filePath?: string, staticMemories?: Array<object> }} options
 */
export function createEpisodicMemory({ filePath, staticMemories = [] } = {}) {
  // 本地 JSONL 在同一进程中通常只由本 MemoryStore 写入。
  // 用 size + mtimeMs 做轻量失效判断，避免每轮 search/getSummary 都同步读完整文件。
  let cachedRows = null;
  let cachedSignature = null;

  function fileSignature() {
    if (!filePath) return null;
    try {
      const info = statSync(filePath);
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return null;
    }
  }

  function loadAll() {
    if (!filePath) return [];
    const signature = fileSignature();
    if (cachedRows && signature === cachedSignature) return cachedRows;
    if (signature === null || !existsSync(filePath)) {
      cachedRows = [];
      cachedSignature = null;
      return cachedRows;
    }
    const out = [];
    for (const line of readFileSync(filePath, 'utf-8').split('\\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* 跳过损坏行 */
      }
    }
    cachedRows = out;
    cachedSignature = fileSignature();
    return cachedRows;
  }

  /**
   * 持久化 Director 的记忆候选 / 会话摘要。按 eventId 幂等。
   */
  function add({ userId = 'default', eventId, turnId, candidates = [], summaryUpdate = null, at = new Date().toISOString() }) {
    if (!filePath) return { added: 0, skipped: 'no_store' };
    const previousRows = loadAll();
    const existing = new Set(previousRows.map((r) => r.eventId).filter(Boolean));
    if (eventId && existing.has(eventId)) return { added: 0, skipped: 'duplicate' };

    mkdirSync(path.dirname(filePath), { recursive: true });
    const rows = buildMemoryRows({ userId, eventId, turnId, candidates, summaryUpdate, at });
    if (rows.length > 0) {
      appendFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\\n') + '\\n', 'utf-8');
      cachedRows = [...previousRows, ...rows];
      cachedSignature = fileSignature();
    }
    return { added: rows.length, skipped: null };
  }

  /** 检索：静态记忆 + 异步沉淀候选，按关键词相关性取 top N */
  function search(query, { userId = 'default', limit = 3, minScore = 0.2 } = {}) {
    const qWords = keywordsOf(query);
    if (!qWords.size) return [];
    const persisted = loadAll().filter((r) => r.userId === userId && r.kind !== 'retracted' && r.kind !== 'summary_update');
    const pool = [
      ...staticMemories.map((m) => ({ content: m.content ?? m.value, status: m.status ?? 'confirmed', source: 'static' })),
      ...persisted.map((m) => ({
        ...m,
        content: m.content, status: m.status, source: m.kind, turnId: m.turnId,
      })),
    ];
    return searchMemoryPool(pool, query, { limit, minScore });
  }

  function getSummary(userId = 'default') {
    const summaries = loadAll().filter((row) => row.userId === userId && row.kind === 'summary_update');
    return summaries.at(-1)?.content ?? '';
  }

  return { add, search, loadAll, getSummary };
}
