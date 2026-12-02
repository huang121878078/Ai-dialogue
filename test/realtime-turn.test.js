/**
 * realtime-turn.test.js — S 模式实时主链路（mock 模型，不联网）
 * 覆盖：每轮只一次 LLM 调用、Director 不在首字链路、流式增量与 done 顺序、
 *      控制标记不泄漏、异步 Director 完成后才提交状态、最近对话兜底。
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRealtimeTurn, resetSequences } from '../src/realtime-turn.js';
import { createStateManager } from '../src/state-manager.js';
import { createAsyncDirector } from '../src/async-director.js';

beforeEach(() => resetSequences());

const REPLY = '嗯，我看见了，你慢慢说别着急呀';
const LOG_DIR = mkdtempSync(path.join(tmpdir(), 'realtime-turn-'));
process.on('exit', () => rmSync(LOG_DIR, { recursive: true, force: true }));

const data = { persona: { name: '小满' }, userProfile: { nickname: '阿哲' } };
const NOW = new Date('2026-12-01T12:00:00+08:00');

function makeClient({ chunks = [REPLY, '\n\n<<emote:happy>>'], candidates = [] } = {}) {
  const calls = [];
  return {
    calls,
    async streamChatCompletion({ onDelta, onReasoning, messages, stage, label }) {
      calls.push({ kind: 'generator', messages, stage, label });
      for (const c of chunks) onDelta(c);
      return {
        content: chunks.join(''), reasoning: '', promptTokens: 120, completionTokens: 20,
        cachedTokens: 30, usageKnown: true, firstTokenMs: 15, firstContentMs: 18,
      };
    },
    async chatCompletion({ messages, jsonSchema, temperature }) {
      calls.push({ kind: 'director', messages, jsonSchema, temperature });
      return {
        content: JSON.stringify({
          stateChanges: candidates, summaryUpdate: null, memoryCandidates: [],
          profileUpdates: [], emotionUpdate: null, relationshipUpdate: null,
        }),
        reasoning: '', promptTokens: 80, completionTokens: 25, cachedTokens: 0,
      };
    },
  };
}

const illnessCandidate = {
  operation: 'create', category: 'physical_condition', key: 'recent_illness',
  value: '用户最近感冒了', confidence: 0.96, importance: 0.75,
  durationType: 'temporary', evidence: '用户明确说：我感冒了',
};

test('S 模式：仅一次 Generator 调用；Director 不参与实时链路；事件顺序 message_start→delta*→done', async () => {
  const client = makeClient();
  const enqueued = [];
  const director = { enqueue: (e) => enqueued.push(e) };
  const events = [];
  const result = await runRealtimeTurn({
    client, data, message: '我感冒了', history: [], now: NOW, logDir: LOG_DIR, director,
    emit: (event, payload) => events.push({ event, payload }),
  });

  assert.deepEqual(events.map((e) => e.event), ['message_start', 'delta', 'delta', 'done']);
  assert.equal(client.calls.filter((c) => c.kind === 'generator').length, 1);
  assert.equal(client.calls.filter((c) => c.kind === 'director').length, 0);
  assert.equal(result.metrics.directorLatencyMs, 0);
  assert.equal(result.metrics.llmCalls, 1);
  assert.equal(result.metrics.cachedTokens, 30);
  assert.ok(result.metrics.modelTTFTMs >= 0);
  assert.ok(result.metrics.e2eTTFTMs >= 0);
  assert.equal(result.reply, REPLY);
  assert.equal(result.emote, 'happy');
  assert.equal(result.segments.length, 1);
  assert.ok(events.every((e) => e.event !== 'delta' || !e.payload.text.includes('emote')));
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].turnId, 'turn_001');
  assert.equal(enqueued[0].sequence, 1);
});

test('Redis Director 入队 Promise 失败不抛到实时链路，也不增加 Director 调用', async () => {
  const client = makeClient();
  const director = {
    enqueue: () => Promise.reject(new Error('XADD failed')),
  };
  const events = [];
  const result = await runRealtimeTurn({
    client, data, message: '我感冒了', history: [], now: NOW, logDir: LOG_DIR, director,
    emit: (event, payload) => events.push({ event, payload }),
  });
  assert.equal(result.reply, REPLY);
  assert.equal(client.calls.filter((c) => c.kind === 'director').length, 0);
  assert.ok(events.some((e) => e.event === 'director_error'));
});

test('异步 Director 在 done 之后才提交状态；不影响已发出的回复', async () => {
  const events = [];
  const stateManager = createStateManager();
  const client = makeClient({ candidates: [illnessCandidate] });
  const director = createAsyncDirector({
    client, stateManager, logDir: LOG_DIR,
    emit: (event, payload) => events.push({ event, payload }),
  });

  const result = await runRealtimeTurn({
    client, data, message: '我感冒了', history: [], now: NOW, logDir: LOG_DIR,
    stateManager, director, emit: (event, payload) => events.push({ event, payload }),
  });

  assert.equal(result.reply, REPLY);
  assert.ok(events.findIndex((e) => e.event === 'done') >= 0);
  await director.idle();

  const states = stateManager.getStates('default');
  assert.equal(states.length, 1);
  assert.equal(states[0].value, '用户最近感冒了');
  const update = events.find((e) => e.event === 'state_update');
  assert.ok(update, '异步分析完成应发 state_update');
  assert.ok(events.findIndex((e) => e.event === 'done') < events.findIndex((e) => e.event === 'state_update'));
  assert.equal(client.calls.filter((c) => c.kind === 'director').length, 1);
});

test('场景 D：Director 尚未完成时，Generator 仍能从最近对话看到刚说的事实', async () => {
  const client = makeClient({ chunks: ['行，股票我先不提'] });
  const result = await runRealtimeTurn({
    client, data, message: '我感冒了，最近股票怎么样？',
    history: [{ role: 'user', content: '我感冒了' }, { role: 'assistant', content: '怎么突然感冒了？' }],
    now: NOW, logDir: LOG_DIR, stateManager: createStateManager(),
  });
  assert.equal(result.snapshot.sequence, 1);
  // 直接检查组装后的输入（client.calls 已记录本次 Generator 的 messages）
  assert.ok(client.calls[0].messages[1].content.includes('我感冒了'));
  assert.ok(client.calls[0].messages[1].content.includes('最近股票怎么样？'));
});

test('Director 失败不抛到实时链路，死信可查且状态保持不变', async () => {
  const stateManager = createStateManager();
  const client = makeClient();
  client.chatCompletion = async () => { throw new Error('模拟 Director 失败'); };
  const director = createAsyncDirector({ client, stateManager, logDir: LOG_DIR });

  const result = await runRealtimeTurn({
    client, data, message: '我感冒了', history: [], now: NOW, logDir: LOG_DIR,
    stateManager, director,
  });
  assert.equal(result.reply, REPLY);
  await director.idle();
  assert.equal(stateManager.getStates('default').length, 0);
  assert.equal(director.getDeadLetters().length, 1);
});


test('本地 MemoryStore 摘要会进入下一轮 Generator 上下文', async () => {
  const client = makeClient({ chunks: ['接着上次的话题聊'] });
  const memoryStore = {
    async search() { return []; },
    async getSummary() { return '用户正在推进陪伴产品的上下文记忆改造'; },
  };
  const result = await runRealtimeTurn({
    client,
    data,
    message: '我们继续吧',
    history: [],
    memoryStore,
    now: NOW,
    logDir: LOG_DIR,
  });
  const prompt = client.calls[0].messages[1].content;
  assert.ok(prompt.includes('## 跨轮对话摘要'));
  assert.ok(prompt.includes('用户正在推进陪伴产品的上下文记忆改造'));
  assert.equal(result.generatorMessages[1].content, prompt);
});


test('直接询问角色身份时只使用角色资料，不注入用户侧上下文', async () => {
  for (const message of ['你是谁？', '你叫什么？', '你是 AI 吗？', '你是真人吗？', '你是什么模型？']) {
    const client = makeClient({ chunks: ['我是小满'] });
    const memoryQueries = [];
    let summaryReads = 0;
    const memoryStore = {
      async search(query) {
        memoryQueries.push(query);
        return [{ content: '用户自己的项目记忆，不应进入角色身份回答' }];
      },
      async getSummary() {
        summaryReads += 1;
        return '用户此前讨论过的项目摘要，不应进入角色身份回答';
      },
    };
    const identityData = {
      ...data,
      userProfile: { nickname: '阿哲', basicFacts: ['用户养了一只猫叫芝麻'] },
      emotion: { recentEmotion: '难过', trend: '近期压力较大', confidence: 0.9 },
      relationship: { stage: '熟悉朋友', familiarity: 0.9 },
    };
    const result = await runRealtimeTurn({
      client,
      data: identityData,
      message,
      history: [{ role: 'user', content: '我最近很难过' }, { role: 'assistant', content: '我听见了' }],
      memoryStore,
      stateManager: {
        async getStates() { return [{ category: 'emotion', key: 'sad', value: '用户最近难过' }]; },
        async getVersion() { return 7; },
      },
      now: NOW,
      logDir: LOG_DIR,
    });
    const dynamic = result.generatorMessages[1].content;
    assert.equal(result.asksAboutCharacter, true, message);
    assert.equal(result.asksAboutIdentity, true, message);
    assert.deepEqual(memoryQueries, [], message);
    assert.equal(summaryReads, 0, message);
    for (const userDetail of ['阿哲', '芝麻', '难过', '近期压力较大', '熟悉朋友', '用户此前讨论过的项目摘要', '我最近很难过']) {
      assert.ok(!dynamic.includes(userDetail), `${message} 不应注入：${userDetail}`);
    }
  }
});


test('身份记忆连续性：问「你知道我是谁」时采用最新明确姓名，不采用助手误判', async () => {
  const client = makeClient({ chunks: ['你叫小明，今年18岁。'] });
  const history = [
    { role: 'user', content: '你知道我是睡吗' },
    { role: 'assistant', content: '知道，你是睡。' },
    { role: 'user', content: '你知道我是谁吗？' },
    { role: 'assistant', content: '你是睡。' },
    { role: 'user', content: '我叫小明，今年18岁' },
    { role: 'assistant', content: '小明，十八岁。' },
  ];
  const result = await runRealtimeTurn({
    client,
    data: { ...data, userProfile: { nickname: '阿哲', age: 17, basicFacts: ['旧称呼可用阿哲'] } },
    message: '你知道我是谁吗？',
    history,
    stateManager: createStateManager(),
    memoryStore: { async search() { return []; } },
    now: NOW,
    logDir: LOG_DIR,
  });
  const dynamic = result.generatorMessages[1].content;
  assert.equal(result.asksAboutIdentity, false);
  assert.ok(dynamic.includes('"nickname": "小明"'));
  assert.ok(dynamic.includes('"age": 18'));
  assert.ok(!dynamic.includes('睡'));
  assert.ok(!dynamic.includes('阿哲'));
});

test('S 模式并行启动状态、记忆和摘要读取，并分别记录耗时', async () => {
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const stateManager = {
    async getSnapshot() {
      started.push('state');
      await gate;
      return { states: [], version: 3 };
    },
  };
  const memoryStore = {
    async search() {
      started.push('memory');
      await gate;
      return [];
    },
    async getSummary() {
      started.push('summary');
      await gate;
      return '并行读取的摘要';
    },
  };
  const client = makeClient({ chunks: ['收到'] });
  const pending = runRealtimeTurn({
    client,
    data,
    message: '继续聊聊',
    history: [],
    stateManager,
    memoryStore,
    preflightMs: 42,
    now: NOW,
    logDir: LOG_DIR,
  });
  await Promise.resolve();
  assert.deepEqual(new Set(started), new Set(['state', 'memory', 'summary']));
  release();
  const result = await pending;
  assert.equal(result.metrics.preflightMs, 42);
  assert.ok(result.metrics.contextPrepareMs >= result.metrics.contextAssemblerMs);
  assert.ok(result.metrics.stateReadMs >= 0);
  assert.ok(result.metrics.memorySearchMs >= 0);
  assert.ok(result.metrics.summaryReadMs >= 0);
});
