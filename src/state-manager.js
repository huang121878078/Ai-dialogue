/**
 * state-manager.js — 持续用户状态管理（架构文档第 6 章）
 *
 * 关键点：
 * - 状态与「当前意图」分离：换话题不会让既有状态失效。
 * - 每条状态带来源 turnId / sequence、confidence、version、生命周期。
 * - 异步 Director 只提交「变更候选」，由这里校验、去重、按 sequence 排序后提交。
 * - 迟到的旧 sequence 不得覆盖新状态（文档 14.4 的乱序场景）。
 *
 * 纯逻辑（applyStateCandidates / getStatesFromStore / getVersionFromStore）与存储解耦：
 * 本地 JSON 与 Redis 共用同一套校验规则，避免两种实现行为漂移。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 允许的状态生命周期（文档 6.3） */
export const STATE_STATUSES = ['active', 'resolved', 'expired', 'retracted', 'uncertain'];

const OPERATION_STATUS = {
  create: 'active', confirm: 'active', resolve: 'resolved', resolved: 'resolved',
  retract: 'retracted', expire: 'expired', uncertain: 'uncertain',
};

const MIN_CONFIDENCE = 0.6;
export const createEmptyStateStore = () => ({ version: 0, users: {}, processedEvents: {}, conflicts: [] });

function userBucket(store, userId) {
  const id = String(userId ?? 'default');
  if (!store.users[id]) store.users[id] = { states: {}, lastSequence: 0 };
  return store.users[id];
}

export const stateId = (category, key) => `${String(category)}:${String(key)}`;

export function getStatesFromStore(store, userId = 'default', { status = 'active' } = {}) {
  const bucket = userBucket(store, userId);
  const list = Object.values(bucket.states);
  return (status === 'all' ? list : list.filter((s) => s.status === status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getVersionFromStore(store, userId = 'default') {
  const bucket = userBucket(store, userId);
  return Object.values(bucket.states).reduce((max, s) => Math.max(max, s.version), 0);
}

/**
 * 纯函数式提交：直接修改传入的 store 对象，不做持久化。
 * Redis / 本地文件 / 内存测试共用此逻辑。
 */
export function applyStateCandidates(store, {
  userId = 'default', sessionId = 'session_default', turnId, sequence, eventId, candidates = [],
} = {}, { now = () => new Date() } = {}) {
  const result = { applied: [], skipped: [], version: 0, duplicate: false };
  const eid = eventId ? String(eventId) : `${sessionId}:${turnId}`;
  if (store.processedEvents[eid]) {
    result.duplicate = true;
    result.skipped.push({ reason: 'duplicate_event', eventId: eid });
    return result;
  }

  const bucket = userBucket(store, userId);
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

    if (existing && seq < existing.lastSequence) {
      store.conflicts.push({ at: timestamp, stateId: id, incomingSequence: seq, existingSequence: existing.lastSequence, turnId });
      result.skipped.push({ reason: 'stale_sequence', stateId: id, incomingSequence: seq });
      continue;
    }
    if (conf < MIN_CONFIDENCE && !existing) {
      result.skipped.push({ reason: 'low_confidence', stateId: id, confidence: conf });
      continue;
    }

    let effectiveStatus = status;
    let effectiveConf = conf;
    const changed = Boolean(existing && existing.value !== value);
    const destructive = ['resolve', 'retract', 'expire'].includes(operation);
    if (changed && !destructive && existing.status === 'active' && existing.confidence >= 0.8 && conf < existing.confidence) {
      effectiveStatus = 'uncertain';
      store.conflicts.push({ at: timestamp, stateId: id, incomingSequence: seq, existingSequence: existing.lastSequence, turnId, reason: 'low_confidence_overwrite' });
    }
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
        stateId: id, userId: String(userId), category, key, value, status,
        confidence: conf,
        importance: Number.isFinite(Number(raw.importance)) ? Number(raw.importance) : 0.5,
        source: { type: raw.sourceType ?? 'user_explicit_statement', turnId, sequence: seq, sessionId },
        createdAt: timestamp, updatedAt: timestamp,
        lastConfirmedAt: operation === 'confirm' ? timestamp : null,
        expiresAt: raw.expiresAt ? String(raw.expiresAt) : null,
        version: 1, lastSequence: seq,
        metadata: { durationType: raw.durationType ?? 'temporary', ...(raw.metadata ?? {}) },
        history: [{ turnId, sequence: seq, operation, value, status, at: timestamp }],
      };
    }
    next.lastSequence = seq;
    bucket.states[id] = next;
    bucket.lastSequence = Math.max(bucket.lastSequence, seq);
    result.applied.push({ stateId: id, operation, status: next.status, value: next.value, version: next.version, turnId, sequence: seq });
  }

  store.processedEvents[eid] = { turnId, sequence: seq, at: timestamp };
  store.version += 1;
  result.version = store.version;
  return result;
}

/** 本地文件版 StateManager（实验模式）；真实模式用 RedisStateManager */
export function createStateManager({ filePath = null, now = () => new Date() } = {}) {
  let store = createEmptyStateStore();
  if (filePath && existsSync(filePath)) {
    try {
      const loaded = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (loaded && typeof loaded === 'object' && loaded.users) store = { ...createEmptyStateStore(), ...loaded };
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
    renameSync(tmp, filePath);
  }

  return {
    getStates: (userId = 'default', opts) => getStatesFromStore(store, userId, opts),
    getVersion: (userId = 'default') => getVersionFromStore(store, userId),
    // 本地存储一次读取即可同时取得状态与版本，避免实时链路重复查询。
    getSnapshot: (userId = 'default', opts) => ({
      states: getStatesFromStore(store, userId, opts),
      version: getVersionFromStore(store, userId),
    }),
    apply: (input) => {
      const result = applyStateCandidates(store, input, { now });
      persist();
      return result;
    },
    dump: () => JSON.parse(JSON.stringify({ version: store.version, users: store.users, conflicts: store.conflicts })),
    stateId,
  };
}
