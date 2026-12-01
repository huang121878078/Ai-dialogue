/**
 * episodic-memory.js — S2 轻量长期记忆闭环
 *
 * Director 产出的 memoryCandidates / summaryUpdate 不再只是返回值：
 * 这里把它们按 eventId 去重后追加到 JSONL，下一轮实时上下文按话题检索少量相关条目。
 * 静态 data/memories.json 作为基线候选，与新增候选共用同一检索接口。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const STOP = new Set(['的', '了', '和', '是', '在', '我', '你', '他', '这', '那', '有', '不', '就', '都', '也', '一个', '什么', '怎么']);

function keywordsOf(text) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ');
  const words = new Set();
  for (const chunk of s.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk.length >= 2 && chunk.length <= 4 && !STOP.has(chunk)) words.add(chunk);
    for (let i = 0; i + 2 <= chunk.length; i++) {
      const w = chunk.slice(i, i + 2);
      if (!STOP.has(w)) words.add(w);
    }
  }
  return words;
}

function relevance(queryWords, text) {
  const target = keywordsOf(text);
  if (!queryWords.size || !target.size) return 0;
  let hit = 0;
  for (const w of queryWords) if (target.has(w)) hit += 1;
  return hit / Math.min(queryWords.size, target.size);
}

/**
 * @param {{ filePath?: string, staticMemories?: Array<object> }} options
 */
export function createEpisodicMemory({ filePath, staticMemories = [] } = {}) {
  function loadAll() {
    if (!filePath || !existsSync(filePath)) return [];
    const out = [];
    for (const line of readFileSync(filePath, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out;
  }

  /**
   * 持久化 Director 的记忆候选 / 会话摘要。按 eventId 幂等。
   */
  function add({ userId = 'default', eventId, turnId, candidates = [], summaryUpdate = null, at = new Date().toISOString() }) {
    if (!filePath) return { added: 0, skipped: 'no_store' };
    const existing = new Set(loadAll().map((r) => r.eventId).filter(Boolean));
    if (eventId && existing.has(eventId)) return { added: 0, skipped: 'duplicate' };

    mkdirSync(path.dirname(filePath), { recursive: true });
    const rows = [];
    for (const c of candidates) {
      const content = String(c.content ?? '').trim();
      if (!content) continue;
      rows.push({
        eventId, userId, turnId, at, kind: 'director_candidate',
        content, reason: String(c.reason ?? 'Director 异步提取'),
        status: 'confirmed',
      });
    }
    if (typeof summaryUpdate === 'string' && summaryUpdate.trim()) {
      rows.push({
        eventId, userId, turnId, at, kind: 'summary_update',
        content: summaryUpdate.trim(), reason: '会话摘要更新',
        status: 'confirmed',
      });
    }
    for (const row of rows) appendFileSync(filePath, `${JSON.stringify(row)}\n`, 'utf-8');
    return { added: rows.length, skipped: null };
  }

  /** 检索：静态记忆 + 异步沉淀候选，按关键词相关性取 top N */
  function search(query, { userId = 'default', limit = 3, minScore = 0.12 } = {}) {
    const qWords = keywordsOf(query);
    if (!qWords.size) return [];
    const persisted = loadAll().filter((r) => r.userId === userId && r.kind !== 'retracted');
    const pool = [
      ...staticMemories.map((m) => ({ content: m.content ?? m.value, status: m.status ?? 'confirmed', source: 'static' })),
      ...persisted.map((m) => ({ content: m.content, status: m.status, source: m.kind, turnId: m.turnId })),
    ];
    return pool
      .map((m) => ({ ...m, _score: relevance(qWords, m.content) }))
      .filter((m) => m._score >= minScore && m.status !== 'expired' && m.status !== 'retracted' && m.status !== 'disputed')
      .sort((a, b) => b._score - a._score)
      .slice(0, limit)
      .map((m) => ({ ...m, _score: Math.round(m._score * 100) / 100 }));
  }

  return { add, search, loadAll };
}
