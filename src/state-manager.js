/**
 * state-manager.js — 持续用户状态管理（架构文档第 6 章）
 *
 * 关键点：
 * - 状态与「当前意图」分离：换话题不会让「最近感冒」失效。
 * - 每条状态带来源 turnId / sequence、confidence、version、生命周期。
 * - 异步 Director 只提交「变更候选」，由这里校验、去重、按 sequence 排序后提交。
 * - 迟到的旧 sequence 不得覆盖新状态（文档 14.4 的乱序场景）。
 *
 * 实验台用本地 JSON 文件代替 Redis + RDBMS；接口语义保持一致，便于后续替换。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 允许的状态生命周期（文档 6.3） */
export const STATE_STATUSES = ['active', 'resolved', 'expired', 'retracted', 'uncertain'];

/** 操作 → 目标状态 */
const OPERATION_STATUS = {
  create: 'active',
  confirm: 'active',
  resolve: 'resolved',
  resolved: 'resolved',
  retract: 'retracted',
  expire: 'expired',
  uncertain: 'uncertain',
};

/** 低于该置信度的「新增」不写入；已有状态只记录为 uncertain（文档 6.4 第 6 条） */
const MIN_CONFIDENCE = 0.6;

const emptyStore = () => ({ version: 0, users: {}, processedEvents: {}, conflicts: [] });

/**
 * @param {{ filePath?: string|null, now?: () => Date }} options
 */
export function createStateManager({ filePath = null, now = () => new Date() } = {}) {
  let store = emptyStore();
  if (filePath && existsSync(filePath)) {
    try {
      const loaded = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (loaded && typeof loaded === 'object' && loaded.users) {
        store = { ...emptyStore(), ...loaded };
      }
    } catch (err) {
      console.warn(`[state-manager] 状态文件损坏，按空状态启动：${err?.message ?? err}`);
    }
  }

  function persist() {
    if (!filePath) return;
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
    renameSync(tmp, filePath); // 原子替换，避免读到半截 JSON
  }

  const userBucket = (userId) => {
    const id = String(userId ?? 'default');
    if (!store.users[id]) store.users[id] = { states: {}, lastSequence: 0 };
    return store.users[id];
  };

  const stateId = (category, key) => `${String(category)}:${String(key)}`;

  /** 取指定状态（默认只看 active，供实时上下文注入） */
  function getStates(userId = 'default', { status = 'active' } = {}) {
    const bucket = userBucket(userId);
    const list = Object.values(bucket.states);
    return (status === 'all' ? list : list.filter((s) => s.status === status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 当前状态版本号（写进上下文快照，便于定位「某轮为何没看到某状态」） */
  function getVersion(userId = 'default') {
    return userBucket(userId).states
      ? Object.values(userBucket(userId).states).reduce((max, s) => Math.max(max, s.version), 0)
      : 0;
  }

  /**
   * 提交异步 Director 产出的状态变更候选。
   * @param {{ userId?: string, sessionId?: string, turnId: string, sequence: number,
   *          eventId?: string, candidates?: Array<object> }} input
   */
  function apply({ userId = 'default', sessionId = 'session_default', turnId, sequence, eventId, candidates = [] }) {
    const result = { applied: [], skipped: [], version: 0, duplicate: false };
    const eid = eventId ? String(eventId) : `${sessionId}:${turnId}`;
    if (store.processedEvents[eid]) {
      result.duplicate = true;
      result.skipped.push({ reason: 'duplicate_event', eventId: eid });
      return result;
    }

    const bucket = userBucket(userId);
    const seq = Number.isFinite(Number(sequence)) ? Number(sequence) : 0;
    const timestamp = now().toISOString();

    for (const raw of Array.isArray(candidates) ? candidates : []) {
      if (!raw || typeof raw !== 'object') {
        result.skipped.push({ reason: 'invalid_candidate' });
        continue;
      }
      const category = String(raw.category ?? '').trim();
      const key = String(raw.key ?? '').trim();
      const value = String(raw.value ?? '').trim();
      const operation = String(raw.operation ?? 'create').toLowerCase();
      const status = OPERATION_STATUS[operation];
      if (!category || !key || !value || !status) {
        result.skipped.push({ reason: 'invalid_candidate', category, key });
        continue;
      }
      const confidence = Number(raw.confidence);
      const conf = Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5;

      const id = stateId(category, key);
      const existing = bucket.states[id];

      // 乱序保护：迟到事件不得覆盖更新状态（第 10 轮 create 不能覆盖第 11 轮 resolve）
      if (existing && seq < existing.lastSequence) {
        store.conflicts.push({
          at: timestamp, stateId: id, incomingSequence: seq,
          existingSequence: existing.lastSequence, turnId,
        });
        result.skipped.push({ reason: 'stale_sequence', stateId: id, incomingSequence: seq });
        continue;
      }

      // 低置信度不能直接覆盖用户明确陈述
      if (conf < MIN_CONFIDENCE && !existing) {
        result.skipped.push({ reason: 'low_confidence', stateId: id, confidence: conf });
        continue;
      }

      // 更新策略：同 key 的新值与高置信 active 状态冲突、且新值证据更弱 → 只标 uncertain，不直接覆盖
      let effectiveStatus = status;
      let effectiveConf = conf;
      const changed = Boolean(existing && existing.value !== value);
      const destructive = ['resolve', 'retract', 'expire'].includes(operation);
      if (changed && !destructive && existing.status === 'active' && existing.confidence >= 0.8 && conf < existing.confidence) {
        effectiveStatus = 'uncertain';
        store.conflicts.push({
          at: timestamp, stateId: id, incomingSequence: seq,
          existingSequence: existing.lastSequence, turnId, reason: 'low_confidence_overwrite',
        });
      }
      // 多次确认强化置信度（上限 1）
      if (operation === 'confirm' && existing) {
        effectiveConf = Math.min(1, Math.max(conf, existing.confidence) + 0.02);
      }

      let next;
      if (existing) {
        next = {
          ...existing,
          value,
          status: effectiveConf < MIN_CONFIDENCE ? 'uncertain' : effectiveStatus,
          confidence: effectiveConf,
          importance: Number.isFinite(Number(raw.importance)) ? Number(raw.importance) : existing.importance,
          source: { type: raw.sourceType ?? 'user_explicit_statement', turnId, sequence: seq, sessionId },
          updatedAt: timestamp,
          lastConfirmedAt: operation === 'confirm' ? timestamp : existing.lastConfirmedAt,
          expiresAt: raw.expiresAt ? String(raw.expiresAt) : existing.expiresAt,
          version: existing.version + 1,
          metadata: { ...existing.metadata, ...(raw.metadata ?? {}), durationType: raw.durationType ?? existing.metadata?.durationType ?? 'temporary' },
          history: [...(existing.history ?? []), { turnId, sequence: seq, operation, value, status, at: timestamp }].slice(-20),
        };
      } else {
        next = {
          stateId: id,
          userId: String(userId),
          category,
          key,
          value,
          status,
          confidence: conf,
          importance: Number.isFinite(Number(raw.importance)) ? Number(raw.importance) : 0.5,
          source: { type: raw.sourceType ?? 'user_explicit_statement', turnId, sequence: seq, sessionId },
          createdAt: timestamp,
          updatedAt: timestamp,
          lastConfirmedAt: operation === 'confirm' ? timestamp : null,
          expiresAt: raw.expiresAt ? String(raw.expiresAt) : null,
          version: 1,
          lastSequence: seq,
          metadata: { durationType: raw.durationType ?? 'temporary', ...(raw.metadata ?? {}) },
          history: [{ turnId, sequence: seq, operation, value, status, at: timestamp }],
        };
      }
      next.lastSequence = seq; // 统一更新，确保乱序比较用最新来源
      bucket.states[id] = next;
      bucket.lastSequence = Math.max(bucket.lastSequence, seq);
      result.applied.push({
        stateId: id, operation, status: next.status, value: next.value,
        version: next.version, turnId, sequence: seq,
      });
    }

    store.processedEvents[eid] = { turnId, sequence: seq, at: timestamp };
    store.version += 1;
    result.version = store.version;
    persist();
    return result;
  }

  /** 供调试/测试：整体快照（不含私有 processedEvents） */
  function dump() {
    return JSON.parse(JSON.stringify({ version: store.version, users: store.users, conflicts: store.conflicts }));
  }

  return { getStates, getVersion, apply, dump, stateId };
}
