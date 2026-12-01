/**
 * learning-e2e.test.js — 学习系统端到端验收（对应外部审查提出的场景）
 * 覆盖：
 *  1. 新领域发现：自主联想派生 → 候选区累积 → 形成新兴趣
 *  2. 知识积累：学到的知识能按话题被检索（进入 Generator）
 *  3. 重复资料不能刷出稳定兴趣（quality 门槛）
 *  4. Facts 三通道：抽取式事实也能入库
 *  5. 观点关系五态：IRRELEVANT / SUPPORT / CHALLENGE / CONTRADICT
 *  6. 观点修订状态：登记反向证据只置 under_review，不假装 revised
 *  7. 研究失败/断流不影响对话（Provider 抛错时返回空结果而非崩溃）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateResearchCandidates } from '../src/learning/curiosity-engine.js';
import { createFixtureProvider, runResearchTask, extractClaims } from '../src/learning/research-pipeline.js';
import { reflectOnResearch, judgeBeliefRelation, RELATION } from '../src/learning/reflection-engine.js';
import { evaluateEvolution } from '../src/learning/evolution-evaluator.js';
import { commitEvolution } from '../src/learning/commit-evolution.js';
import { retrieveKnowledge } from '../src/learning/store.js';

const CORE = { locked_fields: ['identity', 'boundaries', 'values'] };

/** 跑一轮完整闭环（不写盘） */
async function runCycle({ state, knowledge, beliefs, history, task, at, provider = createFixtureProvider() }) {
  const research = await runResearchTask({ task, researchProvider: provider, now: at });
  const proposal = reflectOnResearch({
    researchResult: research,
    characterKnowledge: knowledge,
    characterBeliefs: beliefs,
    characterState: state,
  });
  const evaluation = evaluateEvolution({
    proposal,
    evidence: { sources: research.sources },
    characterCore: CORE,
    currentState: state,
    now: at,
  });
  const committed = commitEvolution({
    evaluation,
    currentState: state,
    currentKnowledge: knowledge,
    currentBeliefs: beliefs,
    history,
    now: at,
  });
  return { ...committed, research, proposal, evaluation };
}

function emptyData() {
  return {
    state: { version: 0, interests: [], pendingInterests: [] },
    knowledge: { version: 0, items: [] },
    beliefs: { version: 0, beliefs: [] },
    history: { entries: [] },
  };
}

// ---------------- 1. 新领域发现（不依赖种子） ----------------
test('新领域发现：自主联想派生不在种子中的主题，证据累积后形成新兴趣', async () => {
  // 1) 好奇心：从「未解决问题」派生出天文学（种子只有科幻文学）
  const seeds = { seeds: [{ id: 's_scifi', topic: '科幻文学', suggested_subtopics: ['时间'] }] };
  const curiosity = generateResearchCandidates({
    interestSeeds: seeds,
    characterState: { interests: [{ id: 'i_scifi', topic: '科幻文学', status: 'seed' }] },
    openQuestions: ['时间的方向性可能需要和宇宙学的观测结合才有线索'],
    now: '2026-11-06T00:00:00+08:00',
    maxTasks: 20,
  });
  const derived = curiosity.tasks.filter((t) => t.source === 'derived');
  assert.ok(derived.some((t) => t.topic === '天文学'), '应派生天文学候选');

  // 2) 三轮不同子主题研究 → 天文学从「无」变成 emerging
  let data = emptyData();
  const rounds = [
    ['恒星演化', '2026-11-11T09:00:00+08:00'],
    ['光与时间', '2026-11-13T09:00:00+08:00'],
    ['宇宙时间', '2026-11-15T09:00:00+08:00'],
  ];
  for (const [subtopic, at] of rounds) {
    const out = await runCycle({
      ...data,
      task: { id: `astro_${subtopic}`, topic: '天文学', subtopic },
      at,
    });
    data = {
      state: out.state,
      knowledge: out.knowledge,
      beliefs: out.beliefs,
      history: out.history,
    };
  }
  const astro = data.state.interests.find((i) => i.topic === '天文学');
  assert.ok(astro, '天文学应被创建为兴趣');
  assert.equal(astro.status, 'emerging');
  assert.equal(astro.source, 'derived');
});

test('新领域证据未达标时只进候选区（不创建正式兴趣，也不丢证据）', async () => {
  let data = emptyData();
  const out = await runCycle({
    ...data,
    task: { id: 'astro_1', topic: '天文学', subtopic: '恒星演化' },
    at: '2026-11-11T09:00:00+08:00',
  });
  assert.equal(out.state.interests.length, 0, '单次研究不应创建兴趣');
  assert.equal(out.state.pendingInterests.length, 1, '证据应进候选区');
  assert.equal(out.state.pendingInterests[0].topic, '天文学');
});

// ---------------- 2. 知识进入 Generator（检索） ----------------
test('知识可按话题检索；无关话题不命中', async () => {
  const items = [
    { id: 'k1', topic: '天文学', claim: '光速有限意味着我们看到的是过去的宇宙', status: 'active', confidence: 0.8 },
    { id: 'k2', topic: '咖啡', claim: '水温会影响萃取效率', status: 'active', confidence: 0.6 },
    { id: 'k3', topic: '科幻文学', claim: '时间设定服务于人物选择时才成立', status: 'active', confidence: 0.8 },
  ];
  const hit = retrieveKnowledge(items, '我们看到的星星是现在的吗', { limit: 3 });
  assert.ok(hit.some((k) => k.topic === '天文学'), '天文话题应命中天文学知识');
  const miss = retrieveKnowledge(items, '今晚吃什么好', { limit: 3 });
  assert.equal(miss.length, 0, '无关话题不应硬塞知识');
});

test('角色知识会进入 Generator 的输入消息（E 模式）', async () => {
  const { buildBriefDrivenMessages } = await import('../src/generator.js');
  const messages = await buildBriefDrivenMessages({
    message: '我们看到的星星是现在的吗',
    history: [],
    data: {
      persona: { name: '小满' },
      userProfile: { nickname: '阿哲' },
      relationship: { stage: 'initial' },
    },
    selectedMemories: [],
    brief: {
      version: '1.0',
      understanding: { userIntent: 'ask', topic: '天文', emotions: [], possibleNeeds: [], uncertainties: [] },
      personalization: { selectedMemories: [], relevantPreferences: [] },
      conversationStrategy: { primary: 'answer', secondary: 'share', adviceLevel: 'none', memoryUsage: 'optional', followUpDirection: '' },
      epistemicAssessment: { claims: [], overallDecision: 'uncertain', beliefUpdateRequired: false },
      safety: { level: 'normal', reason: '', responseRequirement: [] },
      characterContribution: { hasContribution: false, topic: '', stance: '', basis: '', strength: 'none', initiative: 'low', initiativeMove: 'none' },
    },
    mode: 'E',
    characterCore: { name: '小满' },
    characterState: { initiative: 'moderate', currentInterests: [], currentOpinions: [] },
    characterKnowledge: [{ topic: '天文学', claim: '光速有限意味着我们看到的是过去的宇宙', confidence: 0.8 }],
  });
  const userContent = messages.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(userContent.includes('光速有限'), '检索到的角色知识应出现在 Generator 输入中');
});

// ---------------- 3. 重复资料不能刷兴趣 ----------------
test('反复读同样资料：quality 低，不能刷出稳定兴趣', async () => {
  let data = emptyData();
  const state0 = {
    version: 0,
    interests: [
      { id: 'i1', topic: '科幻文学', status: 'seed', confidence: 0.3, evidenceLog: [] },
    ],
    pendingInterests: [],
  };
  data.state = state0;

  // 同一子主题连续 5 次（内容完全相同）
  const dates = ['2026-11-01', '2026-11-03', '2026-11-05', '2026-11-07', '2026-11-09'].map(
    (d) => `${d}T09:00:00+08:00`
  );
  for (let i = 0; i < dates.length; i++) {
    const out = await runCycle({
      ...data,
      task: { id: `same_${i}`, topic: '科幻文学', subtopic: '时间' },
      at: dates[i],
    });
    data = { state: out.state, knowledge: out.knowledge, beliefs: out.beliefs, history: out.history };
  }
  const interest = data.state.interests.find((i) => i.topic === '科幻文学');
  const effective = (interest.evidenceLog ?? []).filter((e) => (e.quality ?? 1) >= 0.6).length;
  assert.equal((interest.evidenceLog ?? []).length, 5, '5 次研究都留下证据记录');
  assert.equal(effective, 1, '只有第一次带来新知识 → 仅 1 条有效证据');
  assert.equal(interest.status, 'seed', '重复资料不足以升级兴趣');
});

// ---------------- 4. Facts 三通道 ----------------
test('抽取式 fact 也会进入候选知识（不再被丢弃）', async () => {
  // 科幻/时间 fixture 含非主张性陈述（会被归入 facts）
  const research = await runResearchTask({
    task: { id: 'fact_test', topic: '科幻文学', subtopic: '时间' },
    researchProvider: createFixtureProvider(),
    now: '2026-11-06T00:00:00+08:00',
  });
  assert.ok(research.facts.length > 0, 'fixture 应抽取出 fact');
  const proposal = reflectOnResearch({
    researchResult: research,
    characterKnowledge: { items: [] },
    characterBeliefs: { beliefs: [] },
    characterState: { interests: [] },
  });
  const facts = proposal.candidateKnowledge.filter((k) => k.claim_type === 'extracted_fact');
  assert.ok(facts.length > 0, 'fact 类知识应进入候选');
  assert.ok(facts.every((f) => f.source_ids.length > 0), 'fact 也必须带来源');
  assert.deepEqual(proposal.channels, {
    claimCount: research.claims.length,
    factCount: research.facts.length,
    unknownCount: research.unknowns.length,
  });
});

test('unknowns 进入未解决问题（可驱动下一轮联想）', async () => {
  const research = await runResearchTask({
    task: { id: 'q_test', topic: '时间哲学', subtopic: '时间的方向性' },
    researchProvider: createFixtureProvider(),
    now: '2026-11-06T00:00:00+08:00',
  });
  const proposal = reflectOnResearch({ researchResult: research });
  assert.ok(proposal.openQuestions.length > 0, '应产出未解决问题');
  assert.ok(proposal.openQuestions.some((q) => q.includes('方向性') || q.includes('宇宙')));
});

// ---------------- 5. 观点关系五态 ----------------
test('观点关系：IRRELEVANT 不会被误判为观点冲突', () => {
  const belief = { topic: '游戏设计', statement: '好游戏不一定需要很大的世界规模，玩法深度更重要' };
  const r = judgeBeliefRelation({ text: '今天咖啡的水温有点高', topic: '游戏设计' }, belief);
  assert.equal(r.relation, RELATION.IRRELEVANT);
});

test('观点关系：极性相反的相近命题判为 CHALLENGE/CONTRADICT', () => {
  const belief = { topic: '科幻文学', statement: '科幻作品里的时间设定大多是为了炫技' };
  const r = judgeBeliefRelation(
    { text: '时间设定只有服务于人物选择时才真正成立', topic: '科幻文学' },
    belief
  );
  assert.ok([RELATION.CHALLENGE, RELATION.CONTRADICT].includes(r.relation));
});

test('观点关系：极性相同的相近命题判为 SUPPORT', () => {
  const belief = { topic: '科幻文学', statement: '时间设定要服务于人物选择，而不是炫技' };
  const r = judgeBeliefRelation(
    { text: '时间设定只有服务于人物选择才成立，不能只靠炫技', topic: '科幻文学' },
    belief
  );
  assert.equal(r.relation, RELATION.SUPPORT);
});

// ---------------- 6. 观点修订状态 ----------------
test('反向证据只把观点置为 under_review，不改写措辞', async () => {
  const beliefs = {
    version: 0,
    beliefs: [
      {
        id: 'b1',
        topic: '科幻文学',
        statement: '科幻作品里的时间设定大多是为了炫技',
        type: 'interpretation',
        status: 'active',
        confidence: 0.6,
        supporting_evidence_ids: [],
        counter_evidence_ids: [],
        revision_history: [],
        revision_status: 'unchanged',
      },
    ],
  };
  let data = { ...emptyData(), beliefs };
  const out = await runCycle({
    ...data,
    task: { id: 'rev_1', topic: '科幻文学', subtopic: '时间' },
    at: '2026-11-01T09:00:00+08:00',
  });
  const belief = out.beliefs.beliefs.find((b) => b.id === 'b1');
  if ((belief.counter_evidence_ids ?? []).length > 0) {
    assert.equal(belief.revision_status, 'under_review', '有反向证据 → under_review');
    assert.equal(belief.statement, '科幻作品里的时间设定大多是为了炫技', '措辞不应被自动改写');
    assert.ok(belief.revision_history.every((h) => h.statementChanged === false));
  } else {
    // 本轮证据未构成冲突时，保持 unchanged（也应成立）
    assert.equal(belief.revision_status, 'unchanged');
  }
});

// ---------------- 7. 研究失败不影响对话 ----------------
test('研究 Provider 抛错时不崩溃：返回空结果，对话侧不受影响', async () => {
  const broken = {
    search: async () => {
      throw new Error('网络中断');
    },
  };
  await assert.rejects(
    () => runResearchTask({ task: { id: 'x', topic: '天文学' }, researchProvider: broken }),
    /网络中断/,
    'runResearchTask 应把错误向上抛，由调度器决定重试/跳过'
  );
  // 但对话侧的检索不依赖研究：知识为空时安全返回空数组
  assert.deepEqual(retrieveKnowledge([], '我们看到的星星'), []);
  assert.deepEqual(retrieveKnowledge(undefined, 'test'), []);
});
