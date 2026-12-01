/**
 * redis-runtime.js — Redis-backed 真实陪伴运行时（第一阶段，不接 MySQL）
 *
 * 设计原则：
 * - Redis 是唯一的用户运行时存储（画像/状态/记忆/摘要/关系/会话/事件/序列）。
 * - Generator / Director 必须真实调用模型；本模块不产生任何模型结论。
 * - 模型只提交候选，校验/生命周期/去重/乱序保护由代码执行（复用 state-manager 纯逻辑）。
 * - 按 userId 严格隔离；所有 key 以可配置前缀开头。
 *
 * Redis 部署建议（本代码不负责启服务）：
 * - appendonly yes（AOF），save 900 1 / 300 10（RDB 快照），定期备份。
 * - 生产环境设置 requirepass 与 bind，Redis URL 通过 REDIS_URL 注入，不写死在源码。
 */

import Redis from 'ioredis';
import {
  applyStateCandidates, createEmptyStateStore, getStatesFromStore, getVersionFromStore,
} from './state-manager.js';
import { buildMemoryRows, searchMemoryPool } from './episodic-memory.js';

export const BLANK_USER_TEMPLATE = Object.freeze({
  nickname: null,
  age: null,
  interests: [],
  work: null,
  habits: [],
  communicationPreference: null,
  knownFacts: [],
  createdAt: null,
  source: 'blank_template',
});

export const BLANK_EMOTION = Object.freeze({ recentEmotion: null, trend: null, confidence: 0 });

export const BLANK_RELATIONSHIP = Object.freeze({
  stage: 'new_acquaintance',
  familiarity: 0,
  sharedExperiences: [],
  interactionHabits: [],
  updatedAt: null,
});

const j = (value) => JSON.stringify(value ?? null);
const parse = (raw, fallback = null) => {
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
};

/**
 * @param {{ url?: string, redis?: object, prefix?: string, staticMemories?: Array<object> }} options
 */
export async function createRedisRuntime({
  url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  redis: injectedRedis,
  prefix = process.env.REDIS_PREFIX ?? 'ac:',
  staticMemories = [],
} = {}) {
  const redis = injectedRedis ?? new Redis(url, { lazyConnect: true, maxRetriesPerRequest: null });
  if (!injectedRedis && redis.status === 'wait') await redis.connect();

  const k = (...parts) => `${prefix}${parts.join(':')}`;
  const userKey = (userId, part) => k('user', String(userId), part);

  /** 初始化全新用户：所有画像字段为空，绝不预设兴趣/宠物/工作等模拟数据 */
  async function initializeUser(userId, template = BLANK_USER_TEMPLATE) {
    const id = String(userId);
    const at = new Date().toISOString();
    const profile = { ...template, createdAt: at };
    const created = await redis.setnx(userKey(id, 'profile'), j(profile));
    if (created === 1) {
      await redis.setnx(userKey(id, 'states'), j(createEmptyStateStore()));
      await redis.setnx(userKey(id, 'summary'), j(''));
      await redis.setnx(userKey(id, 'relationship'), j({ ...BLANK_RELATIONSHIP, updatedAt: at }));
      await redis.setnx(userKey(id, 'emotion'), j({ ...BLANK_EMOTION, updatedAt: at }));
      await redis.setnx(userKey(id, 'memories'), j([]));
      await redis.setnx(userKey(id, 'sequence'), '0');
      await redis.sadd(k('users'), id);
      await redis.lpush(userKey(id, 'events'), j({ at, type: 'user_initialized', userId: id }));
    }
    return { created: created === 1, profile: parse(await redis.get(userKey(id, 'profile')), profile) };
  }

  async function getProfile(userId) {
    return parse(await redis.get(userKey(userId, 'profile')), { ...BLANK_USER_TEMPLATE });
  }

  /** 画像更新必须带来源与置信度；不允许模型输出直接覆盖既有事实 */
  async function patchProfile(userId, patch = {}, { source = 'director', confidence = 0.7 } = {}) {
    const current = await getProfile(userId);
    const next = { ...current };
    for (const [field, value] of Object.entries(patch)) {
      if (value === null || value === undefined || value === '') continue;
      if (Array.isArray(next[field]) && Array.isArray(value)) {
        const merged = [...new Set([...(next[field] ?? []), ...value])];
        if (merged.length) next[field] = merged.slice(0, 30);
      } else if (confidence >= 0.7) {
        next[field] = value;
      }
    }
    next.updatedAt = new Date().toISOString();
    next.lastSource = { source, confidence };
    await redis.set(userKey(userId, 'profile'), j(next));
    return next;
  }

  async function getStateStore(userId) {
    return parse(await redis.get(userKey(userId, 'states')), createEmptyStateStore());
  }

  /** 状态提交：WATCH/MULTI 防止同用户并发互相覆盖；纯校验逻辑与本地版共用 */
  async function applyStates(input = {}) {
    const userId = String(input.userId ?? 'default');
    const key = userKey(userId, 'states');
    for (let attempt = 0; attempt < 3; attempt++) {
      await redis.watch(key);
      try {
        const store = parse(await redis.get(key), createEmptyStateStore());
        const result = applyStateCandidates(store, { ...input, userId });
        const tx = redis.multi();
        tx.set(key, j(store));
        tx.lpush(userKey(userId, 'events'), j({
          at: new Date().toISOString(), type: 'states_committed', userId,
          turnId: input.turnId, sequence: input.sequence, applied: result.applied,
        }));
        const exec = await tx.exec();
        if (exec === null) continue; // 并发冲突，重试
        return result;
      } finally {
        await redis.unwatch();
      }
    }
    throw new Error('状态提交并发冲突超过重试上限');
  }

  const getStates = async (userId, opts) => getStatesFromStore(await getStateStore(userId), userId, opts);
  const getVersion = async (userId) => getVersionFromStore(await getStateStore(userId), userId);
  const nextSequence = (userId) => redis.incr(userKey(userId, 'sequence'));

  async function addMemory(input = {}) {
    const userId = String(input.userId ?? 'default');
    const eventId = String(input.eventId ?? '');
    if (!eventId) return { added: 0, skipped: 'no_event_id' };
    // 事件级幂等：重复投递的 Director 结果不会重复写入记忆
    const addedEvent = await redis.sadd(userKey(userId, 'memoryEvents'), eventId);
    if (addedEvent === 0) return { added: 0, skipped: 'duplicate' };
    const rows = buildMemoryRows(input);
    for (const row of rows) {
      await redis.rpush(userKey(userId, 'memories'), j(row));
    }
    if (rows.length) {
      await redis.lpush(userKey(userId, 'events'), j({
        at: new Date().toISOString(), type: 'memories_committed', userId,
        eventId, turnId: input.turnId, count: rows.length,
      }));
      // 摘要更新同时落到用户 summary（来自 Director 的真实输出，不是预设画像）
      const summary = rows.find((r) => r.kind === 'summary_update');
      if (summary) await setSummary(userId, summary.content);
    }
    return { added: rows.length, skipped: null };
  }

  async function searchMemories(userId, query, options = {}) {
    const raw = await redis.lrange(userKey(userId, 'memories'), 0, -1);
    const persisted = raw.map((line) => parse(line, null)).filter(Boolean);
    const pool = [
      ...staticMemories.map((m) => ({ content: m.content ?? m.value, status: m.status ?? 'confirmed', source: 'static' })),
      ...persisted.map((m) => ({ content: m.content, status: m.status, source: m.kind, turnId: m.turnId })),
    ];
    return searchMemoryPool(pool, query, options);
  }

  const getSummary = async (userId) => parse(await redis.get(userKey(userId, 'summary')), '') ?? '';
  const setSummary = (userId, text) => redis.set(userKey(userId, 'summary'), j(String(text ?? '')));
  const getRelationship = async (userId) => parse(await redis.get(userKey(userId, 'relationship')), { ...BLANK_RELATIONSHIP });
  const setRelationship = (userId, value) => redis.set(userKey(userId, 'relationship'), j(value));
  const getEmotion = async (userId) => parse(await redis.get(userKey(userId, 'emotion')), { ...BLANK_EMOTION });
  const setEmotion = (userId, value) => redis.set(userKey(userId, 'emotion'), j(value));

  /**
   * 会话所有权：userId + sessionId 共同定位。
   * 用户 B 传入用户 A 的 sessionId 时必须拒绝，不能靠 setnx 静默放行。
   */
  async function assertSessionOwner(userId, sessionId) {
    const meta = parse(await redis.get(k('session', String(sessionId), 'meta')), null);
    if (!meta) throw new Error(`会话不存在：${sessionId}`);
    if (String(meta.userId) !== String(userId)) throw new Error('会话归属校验失败：userId 与 sessionId 不匹配');
    return meta;
  }

  async function createSession(userId, sessionId) {
    const id = String(sessionId ?? `s_${Date.now()}`);
    const metaKey = k('session', id, 'meta');
    const existing = parse(await redis.get(metaKey), null);
    if (existing) {
      if (String(existing.userId) !== String(userId)) throw new Error('会话归属校验失败：该 sessionId 属于其他用户');
      await redis.sadd(k('user', String(userId), 'sessions'), id);
      return id;
    }
    await redis.setnx(metaKey, j({ userId: String(userId), createdAt: new Date().toISOString() }));
    await redis.sadd(k('user', String(userId), 'sessions'), id);
    return id;
  }

  async function appendMessage(userId, sessionId, message) {
    await assertSessionOwner(userId, sessionId);
    const row = { at: new Date().toISOString(), userId: String(userId), ...message };
    await redis.rpush(k('session', String(sessionId), 'messages'), j(row));
    await redis.ltrim(k('session', String(sessionId), 'messages'), -2000, -1);
    return row;
  }

  async function getMessages(userId, sessionId, limit = 40) {
    await assertSessionOwner(userId, sessionId);
    const raw = await redis.lrange(k('session', String(sessionId), 'messages'), -limit, -1);
    return raw.map((line) => parse(line, null)).filter(Boolean);
  }

  async function listSessions(userId) {
    return [...(await redis.smembers(k('user', String(userId), 'sessions')))];
  }

  const getCharacterState = async (characterId = 'xiaoman') => parse(await redis.get(k('character', characterId, 'state')), null);
  const setCharacterState = (characterId, value) => redis.set(k('character', characterId, 'state'), j(value));

  /**
   * Director 可靠任务队列：Redis Stream + consumer group。
   * 服务重启未 ACK 的任务会进入 PEL，可由 recover 逻辑重新投递，避免进程内队列丢任务。
   */
  const directorStream = k('director', 'stream');
  const directorGroup = k('director', 'group');
  const directorDeadStream = k('director', 'dead');
  const attemptsKey = k('director', 'attempts');
  async function ensureDirectorGroup() {
    try {
      await redis.xgroup('CREATE', directorStream, directorGroup, '0', 'MKSTREAM');
    } catch (err) {
      if (!/BUSYGROUP/.test(String(err?.message ?? err))) throw err;
    }
  }
  async function enqueueDirectorTask(payload) {
    await ensureDirectorGroup();
    return redis.xadd(directorStream, '*', 'payload', j(payload));
  }
  async function readDirectorTasks({ consumer = 'worker-1', count = 10, block = 5000 } = {}) {
    await ensureDirectorGroup();
    const rows = await redis.xreadgroup(
      'GROUP', directorGroup, consumer,
      'COUNT', count, 'BLOCK', block,
      'STREAMS', directorStream, '>'
    );
    if (!rows) return [];
    return rows.flatMap(([, messages]) => messages.map(([id, fields]) => ({
      id, payload: parse(fields.payload, null), attempts: Number(fields.attempts ?? 0),
    })));
  }

  /**
   * 回收 Pending（PEL）里的超时任务。服务重启后未 ACK 的 Director 任务靠这里重新处理。
   * 超过 maxAttempts 的任务进死信 Stream，不再无限重试。
   */
  async function recoverDirectorTasks({
    consumer = 'recoverer', minIdleMs = 60_000, count = 10, maxAttempts = 3, now = Date.now(),
  } = {}) {
    await ensureDirectorGroup();
    const result = await redis.xautoclaim(
      directorStream, directorGroup, consumer, minIdleMs, '0-0', 'COUNT', count
    );
    const entries = Array.isArray(result) ? (result[1] ?? []) : [];
    const recovered = [];
    for (const [id, fields] of entries) {
      const attempts = (await redis.hincrby(attemptsKey, id, 1)) || 1;
      const payload = parse(fields.payload, null);
      if (attempts > maxAttempts) {
        await redis.xadd(directorDeadStream, '*',
          'payload', j(payload), 'attempts', String(attempts), 'failedAt', String(now));
        await redis.xack(directorStream, directorGroup, id);
        continue;
      }
      recovered.push({ id, payload, attempts, recovered: true });
    }
    return recovered;
  }

  const ackDirectorTask = (id) => redis.xack(directorStream, directorGroup, id);

  async function close() {
    if (!injectedRedis) await redis.quit();
  }

  return {
    redis, k, initializeUser, getProfile, patchProfile,
    getStates, getVersion, applyStates, nextSequence,
    addMemory, searchMemories, getSummary, setSummary, getRelationship, setRelationship, getEmotion, setEmotion,
    createSession, assertSessionOwner, appendMessage, getMessages, listSessions,
    getCharacterState, setCharacterState,
    enqueueDirectorTask, readDirectorTasks, recoverDirectorTasks, ackDirectorTask,
    close,
  };
}

/** StateManager 接口适配器：让 runRealtimeTurn 无需知道底层是 Redis */
export function createRedisStateManager(runtime) {
  return {
    getStates: (userId, opts) => runtime.getStates(userId, opts),
    getVersion: (userId) => runtime.getVersion(userId),
    apply: (input) => runtime.applyStates(input),
  };
}

/** MemoryStore 接口适配器 */
export function createRedisMemoryStore(runtime) {
  return {
    add: (input) => runtime.addMemory(input),
    search: (query, { userId = 'default', ...opts } = {}) => runtime.searchMemories(userId, query, opts),
    loadAll: async () => [],
  };
}
