/**
 * redis-runtime.test.js — Redis 运行时的确定性测试（内存假 Redis，不启服务）
 * 覆盖：空白用户模板、按 userId 隔离、状态幂等/乱序、记忆闭环、跨会话历史、Director Stream 队列。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedisRuntime, createRedisStateManager, createRedisMemoryStore, BLANK_USER_TEMPLATE } from '../src/redis-runtime.js';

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
    candidates: [{ content: '用户明确说喜欢手冲咖啡', reason: '稳定偏好' }],
    summaryUpdate: '用户在聊咖啡',
  });
  assert.equal(result.added, 2);
  assert.equal((await rt.addMemory({ userId: 'u', eventId: 's:t1', turnId: 't1', candidates: [] })).skipped, 'duplicate');
  const found = await rt.searchMemories('u', '手冲咖啡', { limit: 3 });
  assert.ok(found.some((m) => m.content.includes('手冲咖啡')));
  assert.ok(!(await rt.searchMemories('u2', '手冲咖啡')).some((m) => m.content.includes('手冲咖啡')));
});

test('跨会话历史：消息写入 session，重新读取可继续', async () => {
  const rt = await makeRuntime();
  const s1 = await rt.createSession('u', 's1');
  assert.equal(s1, 's1');
  await rt.appendMessage(s1, { role: 'user', content: '你好' });
  await rt.appendMessage(s1, { role: 'assistant', content: '嗨' });
  const messages = await rt.getMessages(s1, 10);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.ok((await rt.listSessions('u')).includes('s1'));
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
  await ms.add({ userId: 'u', eventId: 'e2', turnId: 't2', candidates: [{ content: '用户喜欢科幻小说' }] });
  const found = await ms.search('科幻小说', { userId: 'u' });
  assert.ok(found.length > 0);
});
