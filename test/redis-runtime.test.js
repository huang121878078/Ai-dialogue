/**
 * redis-runtime.test.js — Redis 运行时的确定性测试（内存假 Redis，不启服务）
 * 覆盖：空白用户模板、按 userId 隔离、状态幂等/乱序、记忆闭环、跨会话历史、Director Stream 队列。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedisRuntime, createRedisStateManager, createRedisMemoryStore, BLANK_USER_TEMPLATE } from '../src/redis-runtime.js';
import { createAsyncDirector } from '../src/async-director.js';

function makeFakeRedis() {
  const strings = new Map();
  const sets = new Map();
  const lists = new Map();
  const streams = new Map();
  const groupCursors = new Map();
  let streamId = 0;
  const api = {
    async setnx(k, v) { if (strings.has(k)) return 0; strings.set(k, v); return 1; },
    async set(k, v) { strings.set(k, v); return 'OK'; },
    async get(k) { return strings.has(k) ? strings.get(k) : null; },
    async incr(k) { const n = Number(strings.get(k) ?? 0) + 1; strings.set(k, String(n)); return n; },
    async sadd(k, v) { const s = sets.get(k) ?? new Set(); const had = s.has(v); s.add(v); sets.set(k, s); return had ? 0 : 1; },
    async smembers(k) { return [...(sets.get(k) ?? [])]; },
    async rpush(k, v) { const a = lists.get(k) ?? []; a.push(v); lists.set(k, a); return a.length; },
    async lpush(k, v) { const a = lists.get(k) ?? []; a.unshift(v); lists.set(k, a); return a.length; },
    async lrange(k, start, end) {
      const a = lists.get(k) ?? [];
      const s = start < 0 ? Math.max(0, a.length + start) : start;
      const e = end < 0 ? a.length + end + 1 : end + 1;
      return a.slice(s, e);
    },
    async ltrim(k, start, end) {
      const a = lists.get(k) ?? [];
      const s = start < 0 ? Math.max(0, a.length + start) : start;
      const e = end < 0 ? a.length + end + 1 : end + 1;
      lists.set(k, a.slice(s, e));
      return 'OK';
    },
    async watch() {}, async unwatch() {},
    multi() {
      const ops = [];
      return {
        set(k, v) { ops.push(() => strings.set(k, v)); return this; },
        lpush(k, v) { ops.push(() => { const a = lists.get(k) ?? []; a.unshift(v); lists.set(k, a); }); return this; },
        async exec() { ops.forEach((fn) => fn()); return ops.map(() => [null, 'OK']); },
      };
    },
    async xgroup() { return 'OK'; },
    async xadd(stream, _id, field, value) {
      const id = `${++streamId}-0`;
      const a = streams.get(stream) ?? [];
      a.push([id, { [field]: value }]);
      streams.set(stream, a);
      return id;
    },
    async xreadgroup(_g, _group, _consumer, _COUNT, count, _BLOCK, _block, _STREAMS, stream, _id) {
      const a = streams.get(stream) ?? [];
      const cursor = groupCursors.get(stream) ?? 0;
      if (cursor >= a.length) return null;
      const batch = a.slice(cursor, cursor + Number(count ?? 10));
      groupCursors.set(stream, cursor + batch.length);
      return [[stream, batch]];
    },
    async xack() { return 1; },
    async eval(script, numkeys, ...args) {
      const keys = args.slice(0, numkeys);
      const argv = args.slice(numkeys);
      if (script.includes('cjson.decode')) {
        // createSession 的原子 Lua
        const [metaKey, sessionsKey] = keys;
        const [uid, sid, metaJson] = argv;
        const existing = strings.get(metaKey);
        if (existing) {
          const decoded = JSON.parse(existing);
          if (String(decoded.userId) !== String(uid)) return -1;
        } else {
          strings.set(metaKey, metaJson);
        }
        const s = sets.get(sessionsKey) ?? new Set();
        s.add(sid);
        sets.set(sessionsKey, s);
        return 1;
      }
      if (script.includes("redis.call('SADD', KEYS[1], ARGV[1])")) {
        // addMemory 的原子 Lua
        const [eventSetKey, memoriesKey, eventsKey, summaryKey] = keys;
        const [eventId, eventRow, summaryJson, ...rows] = argv;
        const s = sets.get(eventSetKey) ?? new Set();
        if (s.has(eventId)) return [0, 0];
        s.add(eventId);
        sets.set(eventSetKey, s);
        const list = lists.get(memoriesKey) ?? [];
        for (const row of rows) list.push(row);
        lists.set(memoriesKey, list);
        const events = lists.get(eventsKey) ?? [];
        events.unshift(eventRow);
        lists.set(eventsKey, events);
        if (summaryJson) strings.set(summaryKey, summaryJson);
        return [1, rows.length];
      }
      throw new Error('fake redis: unknown eval script');
    },
    async hincrby(k, field, by) {
      const map = sets.get(k) ?? new Map();
      const key = `${field}`;
      const next = (Number(map.get(key) ?? 0) + Number(by)) || Number(by);
      map.set(key, next);
      sets.set(k, map);
      return next;
    },
    async xautoclaim(stream, _group, _consumer, _idle, _start, _COUNT, count) {
      // PEL 里的任务未 ACK 前应可被反复认领；这里不做游标推进
      const a = streams.get(stream) ?? [];
      return ['0-0', a.slice(0, Number(count ?? 10))];
    },
    async quit() {},
  };
  return api;
}

async function makeRuntime(staticMemories = []) {
  return createRedisRuntime({ redis: makeFakeRedis(), prefix: 'test:', staticMemories });
}

test('全新用户模板完全空白，重复初始化不会覆盖已有资料', async () => {
  const rt = await makeRuntime();
  const first = await rt.initializeUser('test_user_001');
  assert.equal(first.created, true);
  assert.equal(first.profile.nickname, null);
  assert.deepEqual(first.profile.interests, []);
  assert.equal(first.profile.work, null);
  assert.deepEqual(await rt.getStates('test_user_001'), []);
  assert.deepEqual(await rt.listSessions('test_user_001'), []);
  assert.equal(BLANK_USER_TEMPLATE.source, 'blank_template');

  await rt.patchProfile('test_user_001', { nickname: '小北' }, { confidence: 0.9 });
  const second = await rt.initializeUser('test_user_001');
  assert.equal(second.created, false);
  assert.equal(second.profile.nickname, '小北', '重复初始化不得抹掉真实互动形成的画像');
});

test('userId 隔离：状态、记忆、会话互不串号', async () => {
  const rt = await makeRuntime();
  await rt.initializeUser('u1');
  await rt.initializeUser('u2');
  const input = {
    userId: 'u1', sessionId: 's1', turnId: 't1', sequence: 1, eventId: 'e1',
    candidates: [{ operation: 'create', category: 'profile', key: 'city', value: '用户住在杭州', confidence: 0.95, importance: 0.7, durationType: 'long_term' }],
  };
  await rt.applyStates(input);
  assert.equal((await rt.getStates('u1')).length, 1);
  assert.equal((await rt.getStates('u2')).length, 0);
  assert.equal((await rt.getVersion('u2')), 0);
});

test('状态提交幂等 + 迟到 sequence 保护（与本地版同一套规则）', async () => {
  const rt = await makeRuntime();
  const base = { userId: 'u', sessionId: 's', eventId: 'e1', candidates: [
    { operation: 'create', category: 'profile', key: 'city', value: '用户在杭州', confidence: 0.9, importance: 0.7, durationType: 'long_term' },
  ] };
  await rt.applyStates({ ...base, turnId: 't1', sequence: 2 });
  const dup = await rt.applyStates({ ...base, turnId: 't1', sequence: 2 });
  assert.equal(dup.duplicate, true);
  const late = await rt.applyStates({
    userId: 'u', sessionId: 's', turnId: 't0', sequence: 1, eventId: 'e0',
    candidates: [{ operation: 'resolve', category: 'profile', key: 'city', value: '不在杭州了', confidence: 0.9 }],
  });
  assert.equal(late.applied.length, 0);
  assert.equal(late.skipped[0].reason, 'stale_sequence');
  assert.equal((await rt.getStates('u'))[0].status, 'active');
});

test('Director 记忆候选真实落 Redis，事件重复不写入，检索按用户隔离', async () => {
  const rt = await makeRuntime([{ id: 'static1', content: '静态基线记忆', status: 'confirmed' }]);
  const result = await rt.addMemory({
    userId: 'u', eventId: 's:t1', turnId: 't1',
    candidates: [{ content: '用户明确说喜欢手冲咖啡', reason: '稳定偏好', confidence: 0.96, evidence: '我喜欢手冲咖啡' }],
    summaryUpdate: '用户在聊咖啡',
  });
  assert.equal(result.added, 2);
  assert.equal((await rt.addMemory({ userId: 'u', eventId: 's:t1', turnId: 't1', candidates: [] })).skipped, 'duplicate');
  const found = await rt.searchMemories('u', '手冲咖啡', { limit: 3 });
  assert.ok(found.some((m) => m.content.includes('手冲咖啡')));
  assert.equal(await createRedisMemoryStore(rt).getSummary('u'), '用户在聊咖啡');
  const summarySearch = await rt.searchMemories('u', '用户在聊咖啡');
  assert.ok(!summarySearch.some((m) => m.kind === 'summary_update'),
    '摘要通过独立 summary 区块注入，不重复作为普通长期记忆召回');
  assert.ok(!(await rt.searchMemories('u2', '手冲咖啡')).some((m) => m.content.includes('手冲咖啡')));
});

test('跨会话历史：消息写入 session，重新读取可继续', async () => {
  const rt = await makeRuntime();
  const s1 = await rt.createSession('u', 's1');
  assert.equal(s1, 's1');
  await rt.appendMessage('u', s1, { role: 'user', content: '你好' });
  await rt.appendMessage('u', s1, { role: 'assistant', content: '嗨' });
  const messages = await rt.getMessages('u', s1, 10);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.ok((await rt.listSessions('u')).includes('s1'));
});

test('会话归属校验：其他用户不能创建同名会话或读取/写入历史', async () => {
  const rt = await makeRuntime();
  await rt.createSession('u1', 'shared');
  await assert.rejects(() => rt.createSession('u2', 'shared'), /归属校验/);
  await assert.rejects(() => rt.getMessages('u2', 'shared', 10), /归属校验/);
  await assert.rejects(() => rt.appendMessage('u2', 'shared', { role: 'user', content: '入侵' }), /归属校验/);
});

test('Director PEL 恢复：超时任务被认领，超过重试上限进死信', async () => {
  const rt = await makeRuntime();
  await rt.enqueueDirectorTask({ userId: 'u', turnId: 't1', sequence: 1 });
  const once = await rt.recoverDirectorTasks({ consumer: 'recover-1', minIdleMs: 0, maxAttempts: 2 });
  assert.equal(once.length, 1);
  assert.equal(once[0].recovered, true);
  const twice = await rt.recoverDirectorTasks({ consumer: 'recover-2', minIdleMs: 0, maxAttempts: 2 });
  assert.equal(twice.length, 1, '第二次仍在重试上限内');
  const dead = await rt.recoverDirectorTasks({ consumer: 'recover-3', minIdleMs: 0, maxAttempts: 2 });
  assert.equal(dead.length, 0, '第三次超过上限进死信，不再返回');
});

test('异步 Director：状态读取、提交与记忆写入都真正 await', async () => {
  const asyncStateManager = {
    getStates: async () => [{ stateId: 'x:1', value: '已有状态', status: 'active' }],
    apply: async () => ({ applied: [{ stateId: 'x:1' }], skipped: [] }),
  };
  const asyncMemoryStore = {
    add: async () => ({ added: 2, skipped: null }),
  };
  const client = {
    async chatCompletion() {
      return {
        content: JSON.stringify({
          stateChanges: [{ operation: 'confirm', category: 'profile', key: 'city', value: '用户在杭州', confidence: 0.9, importance: 0.7, durationType: 'long_term', evidence: '我住在杭州' }],
          summaryUpdate: null,
          memoryCandidates: [{ content: '用户住在杭州', reason: '用户自述', confidence: 0.96, evidence: '我住在杭州' }, { content: '用户喜欢西湖', reason: '用户自述', confidence: 0.96, evidence: '我喜欢西湖' }],
          profileUpdates: [],
          emotionUpdate: null,
          relationshipUpdate: null,
        }),
        promptTokens: 10, completionTokens: 10,
      };
    },
  };
  const director = createAsyncDirector({
    client, stateManager: asyncStateManager, memoryStore: asyncMemoryStore, logDir: null,
  });
  const payload = await director.analyze({
    userId: 'u', sessionId: 's', turnId: 't1', sequence: 1,
    message: '我住在杭州', reply: '杭州挺好', recentUserMessages: ['我喜欢西湖'],
  });
  assert.deepEqual(payload.commit.applied, [{ stateId: 'x:1' }]);
  assert.deepEqual(payload.memoryWrite, { added: 2, skipped: null });
});

test('Director 用户认知更新：画像/情绪/关系按证据提交，无变化不强写', async () => {
  const rt = await makeRuntime();
  await rt.initializeUser('u');
  const client = {
    async chatCompletion() {
      return {
        content: JSON.stringify({
          stateChanges: [],
          summaryUpdate: null,
          memoryCandidates: [],
          profileUpdates: [
            { field: 'nickname', value: '小北', confidence: 0.9, evidence: '用户说：叫我小北' },
            { field: 'age', value: 18, confidence: 0.92, evidence: '我今年18岁' },
            { field: 'nickname', value: '黑客', confidence: 0.3, evidence: '模型猜的' },
          ],
          emotionUpdate: {
            recentEmotion: '开心', trend: '刚升职', valence: 'positive', intensity: 3, cause: '升职', expressionType: 'explicit', confidence: 0.92, evidence: '我升职了',
          },
          relationshipUpdate: {
            stage: 'familiar', familiarity: 0.6, note: '开始主动分享生活', evidence: '用户连续三轮主动分享',
          },
        }),
        promptTokens: 20, completionTokens: 20,
      };
    },
  };
  const director = createAsyncDirector({
    client, stateManager: createRedisStateManager(rt), memoryStore: createRedisMemoryStore(rt),
    userStore: rt, logDir: null,
  });
  const payload = await director.analyze({
    userId: 'u', sessionId: 's', turnId: 't1', sequence: 1,
    message: '叫我小北，我今年18岁，我升职了', reply: '恭喜',
  });
  assert.equal((await rt.getProfile('u')).nickname, '小北');
  assert.equal((await rt.getProfile('u')).age, 18);
  assert.equal((await rt.getProfile('u')).fieldMeta.nickname.evidence, '用户说：叫我小北');
  assert.equal((await rt.getProfile('u')).fieldMeta.age.evidence, '我今年18岁');
  assert.equal((await rt.getEmotion('u')).recentEmotion, '开心');
  assert.equal((await rt.getRelationship('u')).familiarity, 0.6);
  assert.equal(payload.userUpdates.profile.length, 2, '低置信度画像候选应被拒绝，姓名和年龄应成功更新');
});

test('空白用户不包含静态画像或实验记忆', async () => {
  // 真实模式启动时 staticMemories 传空数组（server.js 已如此）
  const rt = await makeRuntime([]);
  await rt.initializeUser('fresh');
  const profile = await rt.getProfile('fresh');
  assert.equal(profile.nickname, null);
  assert.deepEqual(profile.interests, []);
  assert.deepEqual(await rt.searchMemories('fresh', '静态记忆'), []);
  assert.deepEqual(await rt.getEmotion('fresh').then((e) => e.recentEmotion), null);
});

test('Director Stream 队列：任务入队后可被消费并 ACK', async () => {
  const rt = await makeRuntime();
  await rt.enqueueDirectorTask({ userId: 'u', turnId: 't1', sequence: 1 });
  const tasks = await rt.readDirectorTasks({ consumer: 'c1', block: 1 });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].payload.turnId, 't1');
  assert.equal(await rt.ackDirectorTask(tasks[0].id), 1);
});

test('接口适配器可直接传给 runRealtimeTurn', async () => {
  const rt = await makeRuntime();
  const sm = createRedisStateManager(rt);
  const ms = createRedisMemoryStore(rt);
  await sm.apply({ userId: 'u', sessionId: 's', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [
    { operation: 'create', category: 'profile', key: 'city', value: '用户在杭州', confidence: 0.9 },
  ] });
  assert.ok((await sm.getStates('u'))[0].value.includes('杭州'));
  await ms.add({ userId: 'u', eventId: 'e2', turnId: 't2', candidates: [{ content: '用户喜欢科幻小说', confidence: 0.96, evidence: '我喜欢科幻小说' }] });
  const found = await ms.search('科幻小说', { userId: 'u' });
  assert.ok(found.length > 0);
});


test('Redis StateManager getSnapshot 同时返回状态和版本', async () => {
  const rt = await makeRuntime();
  const sm = createRedisStateManager(rt);
  await sm.apply({
    userId: 'u', sessionId: 's', turnId: 't1', sequence: 1, eventId: 'e1',
    candidates: [{ operation: 'create', category: 'profile', key: 'city', value: '用户住在杭州', confidence: 0.9 }],
  });
  const snapshot = await sm.getSnapshot('u');
  assert.equal(snapshot.version, await sm.getVersion('u'));
  assert.deepEqual(snapshot.states, await sm.getStates('u'));
});
