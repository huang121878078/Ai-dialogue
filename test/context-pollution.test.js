/**
 * context-pollution.test.js — 跨层集成测试（Mock Generator，不联网）
 * 检查真实 runRealtimeTurn 产出的完整 Generator Prompt：
 * - 换话题后，持续状态区与对话历史区都不应残留旧信息；
 * - 用户重新自述该状况时，信息应能恢复；
 * - 用户问角色自身时，不注入用户记忆（主体隔离）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRealtimeTurn } from '../src/realtime-turn.js';
import { createStateManager } from '../src/state-manager.js';
import { createEpisodicMemory } from '../src/episodic-memory.js';

const data = { persona: { name: '小满' }, userProfile: { nickname: '阿哲' } };
const DIR = mkdtempSync(path.join(tmpdir(), 'context-pollution-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

function makeClient() {
  const calls = [];
  return {
    calls,
    async streamChatCompletion({ messages, onDelta }) {
      calls.push(messages);
      onDelta('好，我知道了');
      return {
        content: '好，我知道了', reasoning: '', promptTokens: 100, completionTokens: 10,
        cachedTokens: 0, usageKnown: true, firstTokenMs: 10, firstContentMs: 10,
      };
    },
  };
}

function sectionsOf(messages) {
  const user = messages[1].content;
  const between = (a, b) => {
    const s = user.indexOf(a);
    const e = b ? user.indexOf(b) : user.length;
    return s < 0 ? '' : user.slice(s, e < 0 ? user.length : e);
  };
  return {
    states: between('## 用户持续状态', '## 相关长期记忆'),
    memories: between('## 相关长期记忆', '## 角色认知'),
    history: between('## 近期对话', '## 用户最新消息'),
    all: user,
  };
}

test('换话题：状态区与历史区都没有旧话题残留', async () => {
  const sm = createStateManager({ filePath: path.join(DIR, 's1.json') });
  sm.apply({ userId: 'u', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [
    { operation: 'create', category: 'physical_condition', key: 'unwell', value: '用户最近身体不太舒服', confidence: 0.95 },
  ] });
  const memoryStore = createEpisodicMemory({
    filePath: path.join(DIR, 'm1.jsonl'),
    staticMemories: [{ content: '用户最近身体不太舒服', status: 'confirmed' }],
  });
  const client = makeClient();
  const history = [
    { role: 'user', content: '我身体不太舒服' },
    { role: 'assistant', content: '那今天少折腾点' },
  ];
  const result = await runRealtimeTurn({
    client, data, message: '今天写代码写得很顺', history, userId: 'u',
    sessionId: 'pollution1', stateManager: sm, memoryStore, logDir: DIR,
  });

  const s = sectionsOf(client.calls[0]);
  assert.ok(!/身体|不舒服/.test(s.states), `状态区污染：${s.states}`);
  assert.ok(!/身体|不舒服/.test(s.history), `历史区污染：${s.history}`);
  assert.ok(!/身体|不舒服/.test(s.memories), `记忆区污染：${s.memories}`);
  assert.equal(result.stateSelection.selected.length, 0);
  assert.equal(result.historySelection.selected.length, 0);
});

test('话题 A → B → A：旧话题重新进入 Prompt，中间话题不进入', async () => {
  const client = makeClient();
  let history = [];
  const run = async (message) => {
    const r = await runRealtimeTurn({
      client, data, message, history, userId: 'u', sessionId: 'roundtrip', logDir: DIR,
    });
    history = [
      ...history,
      { role: 'user', content: message },
      { role: 'assistant', content: r.reply },
    ];
    return r;
  };
  await run('我最近在准备露营的东西');
  await run('今天写代码写得很顺');
  const third = await run('露营的东西准备得怎么样了');

  const s = sectionsOf(client.calls[2]);
  assert.ok(/露营/.test(s.history), `旧话题应重新召回：${s.history}`);
  assert.ok(!/写代码/.test(s.history), `中间话题不应进入：${s.history}`);
  assert.equal(third.historySelection.selected.length > 0, true);
});

test('用户重新自述该状况时，状态与历史都能恢复', async () => {
  const sm = createStateManager({ filePath: path.join(DIR, 's2.json') });
  sm.apply({ userId: 'u', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [
    { operation: 'create', category: 'physical_condition', key: 'unwell', value: '用户最近身体不太舒服', confidence: 0.95 },
  ] });
  const client = makeClient();
  const history = [
    { role: 'user', content: '我身体不太舒服' },
    { role: 'assistant', content: '那今天少折腾点' },
  ];
  const result = await runRealtimeTurn({
    client, data, message: '我今天身体还是不太舒服', history, userId: 'u',
    sessionId: 'pollution2', stateManager: sm, logDir: DIR,
  });
  const s = sectionsOf(client.calls[0]);
  assert.ok(/身体/.test(s.states), `状态应恢复：${s.states}`);
  assert.ok(result.historySelection.selected.length > 0, '历史应被重新召回');
  assert.ok(/身体/.test(s.history), `历史区应恢复：${s.history}`);
});

test('异步存储：Redis 式 Promise 状态与记忆必须真正进入 Prompt', async () => {
  const client = makeClient();
  const state = {
    stateId: 'profile:city', category: 'profile', key: 'city',
    value: '用户住在杭州', status: 'active', confidence: 0.9, updatedAt: new Date().toISOString(),
  };
  const asyncStateManager = {
    getStates: async () => [state],
    getVersion: async () => 3,
    apply: async () => ({ applied: [] }),
  };
  const asyncMemoryStore = {
    search: async () => [{ content: '用户提过西湖', status: 'confirmed', source: 'static' }],
    add: async () => ({ added: 0 }),
  };
  await runRealtimeTurn({
    client, data, message: '我住在杭州，杭州有什么好玩的', history: [], userId: 'u',
    sessionId: 'async', stateManager: asyncStateManager, memoryStore: asyncMemoryStore, logDir: DIR,
  });
  const prompt = client.calls[0][1].content;
  assert.ok(prompt.includes('用户住在杭州'), `状态未进入 Prompt：${prompt}`);
  assert.ok(prompt.includes('用户提过西湖'), `记忆未进入 Prompt：${prompt}`);
});

test('主体隔离：用户问角色自身时不注入用户记忆', async () => {
  const memoryStore = createEpisodicMemory({
    filePath: path.join(DIR, 'm3.jsonl'),
    staticMemories: [{ content: '用户喜欢科幻小说', status: 'confirmed' }],
  });
  const client = makeClient();
  const result = await runRealtimeTurn({
    client, data, message: '你为什么喜欢科幻？', history: [], userId: 'u',
    sessionId: 'pollution3', memoryStore, logDir: DIR,
  });
  assert.equal(result.asksAboutCharacter, true);
  assert.equal(result.memories.length, 0);
  assert.ok(!/用户喜欢科幻小说/.test(sectionsOf(client.calls[0]).memories));
});
