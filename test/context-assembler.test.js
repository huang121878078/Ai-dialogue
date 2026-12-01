/**
 * context-assembler.test.js — 分层上下文的确定性测试（无 LLM）
 * 覆盖：固定前缀稳定、动态层顺序、状态注入、当前消息在末尾、快照字段、超长历史裁剪。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleContext } from '../src/context-assembler.js';

const data = {
  persona: { name: '小满', voice: { tics: ['嗯'] } },
  userProfile: { nickname: '阿哲' },
};
const states = [{ category: 'physical_condition', key: 'recent_illness', value: '用户最近感冒了', confidence: 0.96, source: { turnId: 'turn_001' } }];
const history = [
  { role: 'user', content: '我感冒了' },
  { role: 'assistant', content: '怎么突然感冒了？' },
  { role: 'user', content: '最近股票跌得厉害' },
];
const now = new Date('2026-12-01T12:00:00+08:00');

test('固定层只含规则与画像，两次不同状态/历史下完全一致（利于 Prompt Cache）', () => {
  const a = assembleContext({ data, message: '你好', history, states, now });
  const b = assembleContext({ data, message: '股票', history: [], states: [], now });
  assert.equal(a.messages[0].content, b.messages[0].content);
  assert.ok(a.messages[0].content.includes('小满'));
  assert.ok(!a.messages[0].content.includes('用户最近感冒了'));
});

test('动态层顺序：时间 → 状态 → 记忆 → 历史 → 当前消息（当前消息在末尾）', () => {
  const { messages } = assembleContext({
    data, message: '最近股票跌得厉害', history, states, now,
    memories: [{ content: '用户喜欢弹吉他', status: 'confirmed' }],
  });
  const user = messages[1].content;
  const positions = [
    user.indexOf('## 当前时间'),
    user.indexOf('## 用户持续状态'),
    user.indexOf('## 相关长期记忆'),
    user.indexOf('## 近期对话'),
    user.indexOf('## 用户最新消息'),
  ];
  assert.ok(positions.every((p) => p >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.ok(user.includes('用户最近感冒了'));
  assert.ok(user.includes('【用户的记忆】用户喜欢弹吉他'));
  assert.ok(user.trimEnd().endsWith('最近股票跌得厉害'));
});

test('上下文快照包含 turnId / sequence / stateVersion / 窗口信息且不可变', () => {
  const { snapshot } = assembleContext({
    data: { ...data, stateVersion: 7 }, message: '嗯', history, states,
    sessionId: 's1', turnId: 'turn_012', sequence: 12, now,
  });
  assert.equal(snapshot.sessionId, 's1');
  assert.equal(snapshot.turnId, 'turn_012');
  assert.equal(snapshot.sequence, 12);
  assert.equal(snapshot.stateVersion, 7);
  assert.equal(snapshot.messageWindowEndSequence, 12);
  assert.equal(snapshot.assembledAt, now.toISOString());
  assert.throws(() => { snapshot.sequence = 99; }, TypeError);
});

test('没有状态时明确写「没有活跃状态」，不编造', () => {
  const { messages } = assembleContext({ data, message: '你好', now });
  assert.ok(messages[1].content.includes('（当前没有活跃状态）'));
});

test('超长历史按最早轮次裁剪，当前消息与状态绝不被裁掉', () => {
  const longHistory = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `历史消息${i}` }));
  const { messages, snapshot } = assembleContext({
    data, message: '最后一句', history: longHistory, states, now, maxDynamicChars: 1200,
  });
  const user = messages[1].content;
  assert.ok(user.includes('用户最近感冒了'));
  assert.ok(user.includes('最后一句'));
  assert.ok(!user.includes('历史消息0'), '最早的历史应被裁掉');
  assert.ok(snapshot.dynamicChars <= 1200 + 200, `动态层过长：${snapshot.dynamicChars}`);
});

test('变化中的用户认知不污染固定前缀，并进入动态上下文', () => {
  const first = assembleContext({
    data: {
      ...data,
      userProfile: { nickname: '阿哲', interests: ['科幻'] },
      emotion: { recentEmotion: '疲惫', trend: '近期压力偏高', confidence: 0.9 },
      relationship: { stage: '熟悉朋友', familiarity: 0.7 },
      summary: '用户正在准备一个新的陪伴产品项目',
    },
    message: '今天继续聊聊',
    now,
  });
  const second = assembleContext({
    data: {
      ...data,
      userProfile: { nickname: '小哲', interests: ['音乐'] },
      emotion: { recentEmotion: '开心', trend: '状态好转', confidence: 0.9 },
      relationship: { stage: '熟悉朋友', familiarity: 0.8 },
      summary: '用户最近开始学习吉他',
    },
    message: '今天继续聊聊',
    now,
  });

  assert.equal(first.messages[0].content, second.messages[0].content,
    '用户运行时认知变化不应改变固定 system 前缀');
  const dynamic = first.messages[1].content;
  assert.ok(dynamic.includes('阿哲'));
  assert.ok(dynamic.includes('疲惫'));
  assert.ok(dynamic.includes('熟悉朋友'));
  assert.ok(dynamic.includes('用户正在准备一个新的陪伴产品项目'));
  assert.ok(!first.messages[0].content.includes('阿哲'));
});
