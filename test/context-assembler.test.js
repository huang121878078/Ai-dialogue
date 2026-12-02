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


test('兼容真实画像字段，并且只注入当前话题相关的兴趣与事实', () => {
  const profile = {
    nickname: '阿哲',
    interests: [
      { topic: '音乐', detail: '喜欢万能青年旅店' },
      { topic: '游戏', detail: '玩塞尔达传说' },
    ],
    communicationPreferences: {
      likes: ['直接交流', '聊具体的事'],
      dislikes: ['机械化安慰'],
    },
    basicFacts: [
      '独居，养了一只猫叫芝麻',
      '互联网行业，工作日常加班',
    ],
  };

  const petContext = assembleContext({
    data: { ...data, userProfile: profile },
    message: '今晚带芝麻去医院',
    now,
  }).messages[1].content;
  assert.ok(petContext.includes('阿哲'));
  assert.ok(petContext.includes('芝麻'));
  assert.ok(petContext.includes('直接交流'));
  assert.ok(!petContext.includes('万能青年旅店'));
  assert.ok(!petContext.includes('塞尔达传说'));
  assert.ok(!petContext.includes('工作日常加班'));

  const stockContext = assembleContext({
    data: { ...data, userProfile: profile },
    message: '今天股票跌得有点厉害',
    now,
  }).messages[1].content;
  assert.ok(!stockContext.includes('芝麻'));
  assert.ok(!stockContext.includes('万能青年旅店'));
  assert.ok(stockContext.includes('机械化安慰'));
});

test('即时情绪超过有效期后不再注入，但仍有效的趋势可以保留', () => {
  const emotion = {
    recentEmotion: '疲惫',
    trend: '近期工作压力持续偏高',
    valence: 'negative',
    intensity: 3,
    confidence: 0.9,
    recentEmotionAt: '2026-11-25T10:00:00.000Z',
    trendUpdatedAt: '2026-11-20T10:00:00.000Z',
  };
  const { messages } = assembleContext({
    data: { ...data, emotion },
    message: '我们聊聊电影吧',
    now: new Date('2026-12-01T12:00:00+08:00'),
  });
  const dynamic = messages[1].content;
  assert.ok(!dynamic.includes('"recentEmotion": "疲惫"'));
  assert.ok(dynamic.includes('近期工作压力持续偏高'));
  assert.ok(!dynamic.includes('"intensity": 3'));
});

test('动态上下文区块使用真实换行，摘要位于历史之前且当前消息在末尾', () => {
  const { messages } = assembleContext({
    data: { ...data, summary: '用户计划周末带芝麻去体检' },
    message: '先聊聊周末安排',
    history,
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(dynamic.includes('\\n\\n## 用户最新消息') === false);
  assert.ok(dynamic.includes('\n\n## 用户最新消息'));
  assert.ok(dynamic.indexOf('## 跨轮对话摘要') < dynamic.indexOf('## 近期对话'));
  assert.ok(dynamic.trimEnd().endsWith('先聊聊周末安排'));
});


test('固定提示词区分普通身份询问与 AI 身份询问，并禁止编造当前行为', () => {
  const { messages } = assembleContext({ data, message: '你是谁？', now });
  const system = messages[0].content;
  assert.ok(system.includes('你是谁 / 你叫什么'));
  assert.ok(system.includes('你是 AI 吗 / 你是真人吗'));
  assert.ok(system.includes('AI 驱动的虚拟陪伴角色'));
  assert.ok(system.includes('不要为了营造生活感临时编造'));
  assert.ok(!system.includes('存在方式跟人不一样'));
});


test('近期明确自我介绍覆盖旧姓名和年龄，助手先前的误判不构成用户身份', () => {
  const identityHistory = [
    { role: 'user', content: '你知道我是睡吗' },
    { role: 'assistant', content: '知道，你是睡。' },
    { role: 'user', content: '我叫小明，今年18岁' },
  ];
  const { messages } = assembleContext({
    data: {
      ...data,
      userProfile: {
        nickname: '阿哲',
        age: 17,
        basicFacts: ['旧称呼可用阿哲', '独居'],
      },
    },
    history: identityHistory,
    message: '你知道我是谁吗？',
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(dynamic.includes('"nickname": "小明"'));
  assert.ok(dynamic.includes('"age": 18'));
  assert.ok(!dynamic.includes('阿哲'), '近期明确姓名应覆盖旧画像称呼');
  assert.ok(!dynamic.includes('"nickname": "睡"'), '疑问/错字和助手复述不能形成姓名');
});

test('「你知道我是睡吗」不会被识别为自我介绍', () => {
  const { messages } = assembleContext({
    data: { ...data, userProfile: { nickname: '阿哲' } },
    message: '你知道我是睡吗',
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(dynamic.includes('"nickname": "阿哲"'));
  assert.ok(!dynamic.includes('"nickname": "睡"'));
});


test('用户明确自我介绍独立于普通历史筛选，后续换话题仍保留最新称呼', () => {
  const { messages } = assembleContext({
    data: { ...data, userProfile: { nickname: '阿哲' } },
    history: [],
    profileHistory: [
      { role: 'user', content: '我叫小明，今年18岁' },
      { role: 'assistant', content: '小明，记住了。' },
    ],
    message: '你能干什么？',
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(dynamic.includes('"nickname": "小明"'));
  assert.ok(dynamic.includes('"age": 18'));
  assert.ok(!dynamic.includes('阿哲'));
  assert.ok(!dynamic.includes('我叫小明'), '不需要为了保留姓名而重新注入整段旧对话');
});


test('用户问「我是谁」时忽略没有用户原话证据的旧昵称', () => {
  const { messages } = assembleContext({
    data: { ...data, userProfile: { nickname: '睡', age: 17 } },
    message: '你知道我是谁吗？',
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(!dynamic.includes('"nickname": "睡"'));
  assert.ok(!dynamic.includes('"age": 17'));
});

test('用户问「我是谁」时允许使用带用户原话证据的持久化身份画像', () => {
  const { messages } = assembleContext({
    data: {
      ...data,
      userProfile: {
        nickname: '小明',
        age: 18,
        fieldMeta: {
          nickname: { evidence: '我叫小明', confidence: 0.95 },
          age: { evidence: '我今年18岁', confidence: 0.95 },
        },
      },
    },
    message: '你知道我是谁吗？',
    now,
  });
  const dynamic = messages[1].content;
  assert.ok(dynamic.includes('"nickname": "小明"'));
  assert.ok(dynamic.includes('"age": 18'));
});
