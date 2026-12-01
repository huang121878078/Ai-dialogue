/** 
 * async-director-emotion.test.js — 情绪认知必须来自用户原话，趋势须有跨轮证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAsyncDirector } from '../src/async-director.js';

function makeHarness(output, initialEmotion = {}) {
  let emotion = { ...initialEmotion };
  let memoryInput = null;
  const userStore = {
    async getEmotion() { return { ...emotion }; },
    async setEmotion(_userId, value) { emotion = { ...value }; },
  };
  const memoryStore = {
    async add(input) { memoryInput = input; return { added: input.candidates.length, skipped: null }; },
  };
  const stateManager = {
    async getStates() { return []; },
    async apply(input) { return { applied: input.candidates, skipped: [] }; },
  };
  const client = {
    async chatCompletion() { return { content: JSON.stringify(output), promptTokens: 1, completionTokens: 1 }; },
  };
  const director = createAsyncDirector({ client, stateManager, memoryStore, userStore, logDir: null });
  return {
    director,
    getEmotion: () => emotion,
    getMemoryInput: () => memoryInput,
  };
}

const base = {
  stateChanges: [],
  summaryUpdate: null,
  memoryCandidates: [],
  profileUpdates: [],
  emotionUpdate: null,
  relationshipUpdate: null,
};

test('单轮用户情绪可更新，但不能仅凭一条旧消息生成趋势', async () => {
  const h = makeHarness({
    ...base,
    emotionUpdate: {
      recentEmotion: '开心',
      trend: '最近状态持续好转',
      valence: 'positive',
      intensity: 3,
      cause: '完成了一件重要的事',
      expressionType: 'explicit',
      confidence: 0.94,
      evidence: '我今天真的挺开心',
    },
  });
  await h.director.analyze({
    userId: 'u', sessionId: 's', turnId: 't2', sequence: 2,
    message: '我今天真的挺开心',
    reply: '太好了',
    recentUserMessages: ['昨天有点累'],
  });
  assert.equal(h.getEmotion().recentEmotion, '开心');
  assert.equal(h.getEmotion().valence, 'positive');
  assert.equal(h.getEmotion().trend, null);
  assert.equal(h.getEmotion().sequence, 2);
});

test('趋势分析需要多条近期用户表达，且情绪证据必须能在用户原话中找到', async () => {
  const h = makeHarness({
    ...base,
    emotionUpdate: {
      recentEmotion: '疲惫',
      trend: '近期持续感到工作压力较大',
      valence: 'negative',
      intensity: 3.5,
      cause: '连续加班',
      expressionType: 'explicit',
      confidence: 0.91,
      evidence: '我最近连续加班很累',
    },
  });
  await h.director.analyze({
    userId: 'u', sessionId: 's', turnId: 't3', sequence: 3,
    message: '我最近连续加班很累',
    reply: '听起来确实辛苦',
    recentUserMessages: ['这周每天都加班', '昨天也忙到很晚'],
  });
  assert.equal(h.getEmotion().recentEmotion, '疲惫');
  assert.equal(h.getEmotion().trend, '近期持续感到工作压力较大');
  assert.equal(h.getEmotion().intensity, 3.5);
});

test('AI 回复不能作为用户情绪证据，也不能借此写入长期记忆', async () => {
  const h = makeHarness({
    ...base,
    emotionUpdate: {
      recentEmotion: '焦虑',
      trend: null,
      valence: 'negative',
      intensity: 4,
      cause: 'AI 判断',
      expressionType: 'implicit',
      confidence: 0.99,
      evidence: '你看起来很焦虑',
    },
    memoryCandidates: [{
      content: '用户长期焦虑',
      reason: '从对话推断',
      entity: null,
      entityType: null,
      confidence: 0.99,
      evidence: '你看起来很焦虑',
    }],
  });
  await h.director.analyze({
    userId: 'u', sessionId: 's', turnId: 't4', sequence: 4,
    message: '今天就是普通的一天',
    reply: '你看起来很焦虑',
    recentUserMessages: ['昨天去买了水果'],
  });
  assert.equal(h.getEmotion().recentEmotion, undefined);
  assert.deepEqual(h.getMemoryInput().candidates, []);
});

test('过期的异步分析不能覆盖更新一轮的情绪状态', async () => {
  const h = makeHarness({
    ...base,
    emotionUpdate: {
      recentEmotion: '难过',
      trend: null,
      valence: 'negative',
      intensity: 4,
      cause: null,
      expressionType: 'explicit',
      confidence: 0.95,
      evidence: '我今天很难过',
    },
  }, {
    recentEmotion: '平静',
    trend: null,
    confidence: 0.9,
    sequence: 10,
  });
  await h.director.analyze({
    userId: 'u', sessionId: 's', turnId: 't9', sequence: 9,
    message: '我今天很难过',
    reply: '抱抱',
    recentUserMessages: [],
  });
  assert.equal(h.getEmotion().recentEmotion, '平静');
  assert.equal(h.getEmotion().sequence, 10);
});


test('重复的同一句历史文本不计作多条独立情绪趋势证据', async () => {
  const h = makeHarness({
    ...base,
    emotionUpdate: {
      recentEmotion: '疲惫',
      trend: '近期持续感到工作压力较大',
      valence: 'negative',
      intensity: 3,
      cause: null,
      expressionType: 'explicit',
      confidence: 0.9,
      evidence: '我今天很累',
    },
  });
  await h.director.analyze({
    userId: 'u', sessionId: 's', turnId: 't5', sequence: 5,
    message: '我今天很累',
    reply: '辛苦了',
    recentUserMessages: ['我昨天很累', '我昨天很累'],
  });
  assert.equal(h.getEmotion().recentEmotion, '疲惫');
  assert.equal(h.getEmotion().trend, null);
});
