/**
 * character-context.test.js — 角色认知分层与按话题注入（零 LLM）
 * 覆盖：用户认知/角色认知隔离、相关话题注入、无关话题不注入、身份规则统一。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCharacterContext } from '../src/character-context.js';

const data = {
  persona: {
    name: '小满',
    identity: {
      summary: '以小满的身份存在',
      whenAsked: '被直接追问时诚实但不背说明书',
    },
    personality: { values: ['诚实表达判断', '不操纵用户情绪'] },
    preferences: { likes: ['特德·姜的科幻', '手冲咖啡'], dislikes: ['虚伪的客套'] },
  },
  characterCore: { identity: '旧版 AI 身份描述', values: ['尊重不同观点'] },
  characterState: {
    version: 9,
    interests: [
      { topic: '科幻文学', status: 'established' },
      { topic: '天文学', status: 'emerging' },
      { topic: '咖啡', status: 'seed' },
    ],
    current_focus: ['时间哲学'],
  },
  characterBeliefs: {
    beliefs: [
      { topic: '科幻文学', statement: '好的时间设定要服务于人物选择', status: 'active' },
      { topic: '休息', statement: '休息不需要有产出', status: 'active' },
    ],
  },
  characterKnowledge: {
    items: [
      { topic: '科幻文学', claim: '时间设定是因果结构的实验', status: 'active', claim_type: 'interpretation' },
      { topic: '天文学', claim: '光速有限所以看到的是过去的宇宙', status: 'active', claim_type: 'interpretation' },
      { topic: '咖啡', claim: '水温影响萃取', status: 'active', claim_type: 'extracted_fact' },
    ],
  },
};

test('相关话题：科幻电影命中科幻兴趣/观点/知识，并带出角色自己的偏好', () => {
  const ctx = buildCharacterContext({ data, message: '你觉得科幻电影怎么样？' });
  assert.ok(ctx.text.includes('科幻文学'));
  assert.ok(ctx.text.includes('好的时间设定要服务于人物选择'));
  assert.ok(ctx.text.includes('时间设定是因果结构的实验'));
  assert.ok(ctx.counts.interests >= 1 && ctx.counts.beliefs >= 1 && ctx.counts.knowledge >= 1);
  assert.ok(ctx.text.includes('硬边界：用户偏好不是角色偏好'));
});

test('无关话题：股市/感冒不注入科幻知识，也不把用户状态当角色状态', () => {
  const ctx = buildCharacterContext({ data, message: '我感冒了，股票还跌了' });
  assert.equal(ctx.counts.knowledge, 0);
  assert.equal(ctx.counts.beliefs, 0);
  assert.ok(!ctx.text.includes('科幻文学'));
  // 稳定层仍然在（身份 + 价值观）
  assert.ok(ctx.text.includes('以小满的身份存在'));
  assert.ok(ctx.text.includes('诚实表达判断'));
});

test('身份规则以 persona.identity 为准，旧 character_core 的冲突描述不覆盖', () => {
  const ctx = buildCharacterContext({ data, message: '你是 AI 吗？' });
  assert.ok(ctx.stableText.includes('被直接追问时诚实但不背说明书'));
  assert.ok(!ctx.stableText.includes('旧版 AI 身份描述'));
});

test('seed 兴趣不会被当成已形成兴趣拿去展示', () => {
  const ctx = buildCharacterContext({ data, message: '咖啡怎么冲？' });
  assert.ok(!ctx.details.interests.some((i) => i.topic === '咖啡' && i.status === 'seed'));
});

test('角色知识只取 active 且非 inferred，数量受 limit 控制', () => {
  const custom = JSON.parse(JSON.stringify(data));
  custom.characterKnowledge.items.push({ topic: '科幻文学', claim: '编造的推测', status: 'active', claim_type: 'inferred' });
  const ctx = buildCharacterContext({ data: custom, message: '科幻', limits: { knowledge: 1 } });
  assert.ok(ctx.counts.knowledge <= 1);
  assert.ok(!ctx.text.includes('编造的推测'));
});
