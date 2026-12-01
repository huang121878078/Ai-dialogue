#!/usr/bin/env node
/**
 * demo-learning.js — 角色自主学习闭环演示（Phase 0 增强版）
 *
 * 覆盖审查提出的关键验证：
 *  ① 好奇心三种来源：初始种子 / 对话信号 / **自主联想（不依赖种子）**
 *  ② 五轮跨子主题研究：seed → emerging → established，且**重复读同样资料不算有效证据**
 *  ③ 关键链路：科幻 →（联想）时间哲学 →（联想）**天文学从零兴趣形成新兴趣** → 可在对话中表达
 *  ④ 对抗样本：低质量来源 / 提示注入 / 核心身份篡改
 *  ⑤ 知识进入 Generator：按话题检索演示
 *
 * 用法：
 *   node scripts/demo-learning.js            仅内存
 *   node scripts/demo-learning.js --persist  写盘到 data/character/
 *   node scripts/demo-learning.js --reset    从最近快照回滚到 v0
 */

import { loadLearningData, writeJson, toConversationView, retrieveKnowledge, FILES, clone } from '../src/learning/store.js';
import { generateResearchCandidates } from '../src/learning/curiosity-engine.js';
import { createFixtureProvider, runResearchTask } from '../src/learning/research-pipeline.js';
import { reflectOnResearch } from '../src/learning/reflection-engine.js';
import { evaluateEvolution } from '../src/learning/evolution-evaluator.js';
import { commitEvolution, rollbackEvolution } from '../src/learning/commit-evolution.js';

const persist = process.argv.includes('--persist');
const reset = process.argv.includes('--reset');
const provider = createFixtureProvider();

const line = (c = '─', n = 80) => c.repeat(n);
const title = (t) => console.log(`\n${line('═')}\n${t}\n${line('═')}`);
const sub = (t) => console.log(`\n${line()}\n${t}\n${line()}`);
const check = (ok, text) => console.log(`  ${ok ? '✓' : '✗'} ${text}`);

/** 执行一轮研究闭环；返回更新后的数据与中间产物 */
async function runRound(data, { task, at, label, verbose = false }) {
  const research = await runResearchTask({ task, researchProvider: provider, now: at });

  if (verbose) {
    sub(`▶ 研究任务 ${task.id}${label ? `（${label}）` : ''} · ${at}`);
    console.log(`目标：${research.goal}`);
    console.log(`采信 ${research.sources.length} 个来源，拦截 ${research.blockedSources.length} 个`);
    for (const s of research.sources) {
      console.log(`  - [${s.reliability}] ${s.publisher} · ${s.title}`);
    }
    for (const b of research.blockedSources) {
      console.log(`  - ⛔ ${b.id}：${b.blockReason}`);
    }
    console.log(
      `抽取：facts ${research.facts.length} / claims ${research.claims.length} / unknowns ${research.unknowns.length}`
    );
  }

  const proposal = reflectOnResearch({
    researchResult: research,
    characterKnowledge: data.knowledge,
    characterBeliefs: data.beliefs,
    characterState: data.state,
  });

  const evaluation = evaluateEvolution({
    proposal,
    evidence: { sources: research.sources },
    characterCore: data.core,
    currentState: data.state,
    now: at,
  });

  if (verbose) {
    const ev = proposal.candidateInterestEvidence[0];
    console.log(
      `\n  反思：知识 ${proposal.candidateKnowledge.length} 条（fact 类 ${proposal.candidateKnowledge.filter((k) => k.claim_type === 'extracted_fact').length}）` +
        ` / 兴趣证据 quality ${ev?.quality ?? '-'} / 观点建议 ${proposal.candidateBeliefUpdates.length} 条`
    );
    for (const b of proposal.candidateBeliefUpdates.slice(0, 3)) {
      console.log(`    观点关系：${b.beliefId} → ${b.relation}（${b.relationReason}）`);
    }
    console.log(`  评估：${evaluation.verdict}`);
    for (const d of evaluation.decisions.filter((x) => x.verdict !== 'approve').slice(0, 4)) {
      console.log(`    [${d.verdict}] ${d.type}${d.id ? '#' + d.id : ''} — ${d.reason}`);
    }
  }

  let next = data;
  const hasChanges =
    evaluation.approved.knowledge.length +
      evaluation.approved.interestUpdates.length +
      evaluation.approved.newInterests.length +
      evaluation.approved.beliefUpdates.length +
      (evaluation.approved.pendingInterests?.length ?? 0) >
    0;

  if (hasChanges) {
    const committed = commitEvolution({
      evaluation,
      currentState: data.state,
      currentKnowledge: data.knowledge,
      currentBeliefs: data.beliefs,
      history: data.history,
      reason: `研究任务 ${task.id}：${task.topic}/${task.subtopic ?? ''}`,
      evidenceIds: research.sources.map((s) => s.id),
      now: at,
    });
    next = { ...data, state: committed.state, knowledge: committed.knowledge, beliefs: committed.beliefs, history: committed.history };
    if (verbose) {
      console.log(`  提交：v${committed.entry.versionBefore} → v${committed.entry.versionAfter}`);
      for (const d of committed.diff.slice(0, 5)) {
        console.log(`    Δ ${d.type} ${d.op} ${d.id ?? ''}${d.before ? ` ${d.before}→${d.after}` : ''}`);
      }
    }
  }

  // 研究任务落库（供下一轮 curiosity 去重 / freshness 计算）
  next = {
    ...next,
    researchTasks: {
      ...next.researchTasks,
      tasks: [
        ...(next.researchTasks.tasks ?? []),
        { id: task.id, topic: task.topic, subtopic: task.subtopic, status: 'done', finished_at: at },
      ],
    },
  };

  return { data: next, research, proposal, evaluation };
}

async function main() {
  let data = await loadLearningData();

  if (reset) {
    const restored = rollbackEvolution({ history: data.history, targetVersion: 0 });
    await writeJson(FILES.state, restored.state);
    await writeJson(FILES.knowledge, restored.knowledge);
    await writeJson(FILES.beliefs, restored.beliefs);
    await writeJson(FILES.history, restored.history);
    console.log(`✓ 已回滚到 v0（revision ${restored.entry.revision}，history 保留 ${restored.history.entries.length} 条记录）`);
    return;
  }

  title('角色自主学习闭环演示（Phase 0 · 本地 fixture · 无真实网络 · 无 LLM）');
  console.log(`初始：v${data.state.version} | 兴趣 ${data.state.interests.map((i) => `${i.topic}:${i.status}`).join('、')}`);
  console.log(`知识 ${data.knowledge.items.length} 条 | 观点 ${data.beliefs.beliefs.length} 条 | ${persist ? '将写盘' : '仅内存'}`);

  // ================= ① 好奇心三来源 =================
  title('① Curiosity：三种来源（种子 / 对话 / 自主联想）');

  const conversationEvents = [
    { topic: '科幻文学', subtopic: '时间', text: '用户：最近看了《你一生的故事》', at: '2026-10-30T20:00:00+08:00' },
    { topic: '科幻文学', subtopic: '时间', text: '用户：如果能重来一次会怎样', at: '2026-11-02T21:00:00+08:00' },
    // 只有 topic 没有 subtopic —— 修复前的 key bug 会让它完全失效
    { topic: '科幻文学', text: '用户：最近又翻了几本科幻', at: '2026-11-03T21:00:00+08:00' },
    { topic: '游戏设计', subtopic: '地图与探索', text: '用户：开放世界地图太大反而累', at: '2026-11-02T21:05:00+08:00' },
    { topic: '天文摄影', subtopic: '深空摄影', text: '用户：想学天文摄影', at: '2026-11-03T10:00:00+08:00' },
  ];

  const curiosity1 = generateResearchCandidates({
    interestSeeds: data.seeds,
    characterState: data.state,
    conversationEvents,
    knowledgeBase: data.knowledge,
    researchTasks: data.researchTasks.tasks ?? [],
    now: '2026-11-05T09:00:00+08:00',
    maxTasks: 6,
  });

  console.log('候选（priority 降序）：');
  for (const t of curiosity1.tasks) {
    console.log(
      `  ${t.priority.toFixed(3)}  ${t.topic} / ${t.subtopic}${t.source ? `  [${t.source}]` : '  [seed]'}`
    );
    console.log(`          ${t.reason}`);
  }
  const scifiTime = curiosity1.tasks.find((t) => t.topic === '科幻文学' && t.subtopic === '时间');
  check(Boolean(scifiTime && scifiTime.scores.relevance > 0.85), '只有 topic 的对话事件也能贡献相关性（key bug 已修）');
  check(!curiosity1.tasks.some((t) => t.topic === '天文摄影'), '只提一次且非种子的「天文摄影」不生成任务');

  // 模拟上一轮研究产生的未解决问题 → 自主联想
  const curiosity2 = generateResearchCandidates({
    interestSeeds: data.seeds,
    characterState: data.state,
    conversationEvents,
    knowledgeBase: data.knowledge,
    researchTasks: data.researchTasks.tasks ?? [],
    openQuestions: ['时间本身是否有方向？',
      '时间的方向性是否存在统一解释，目前尚无定论',
      '这个问题可能还要和宇宙学的观测结合才有线索'],
    now: '2026-11-05T09:00:00+08:00',
    maxTasks: 20,
  });
  const derived = curiosity2.tasks.filter((t) => t.source === 'derived');
  console.log('\n自主联想派生（不在初始种子中）：');
  for (const t of derived) {
    console.log(`  ${t.priority.toFixed(3)}  ${t.topic} / ${t.subtopic}`);
    console.log(`          ${t.reason}`);
  }
  check(derived.length >= 2, `从「未解决问题」派生出 ${derived.length} 个新领域候选（时间哲学 / 天文学）`);

  // ================= ② 五轮跨子主题研究 =================
  title('② 五轮研究：不同子主题 → emerging → established；重复资料不算有效证据');

  const rounds = [
    { at: '2026-11-01T09:00:00+08:00', subtopic: '时间', verbose: true },
    { at: '2026-11-03T09:00:00+08:00', subtopic: '意识', verbose: false },
    { at: '2026-11-05T09:00:00+08:00', subtopic: '社会结构', verbose: false },
    { at: '2026-11-07T09:00:00+08:00', subtopic: '思想实验', verbose: false },
    { at: '2026-11-09T09:00:00+08:00', subtopic: '时间', verbose: true, note: '重复研究同一子主题' },
  ];

  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const task = {
      id: `task_scifi_${r.subtopic}_${String(i + 1).padStart(2, '0')}`,
      topic: '科幻文学',
      subtopic: r.subtopic,
      goal: `理解科幻作品中「${r.subtopic}」议题的处理方式`,
    };
    const out = await runRound(data, { task, at: r.at, label: `第 ${i + 1} 轮 ${r.subtopic}`, verbose: r.verbose });
    data = out.data;
    const interest = data.state.interests.find((x) => x.topic === '科幻文学');
    const log = interest.evidenceLog ?? [];
    const effective = log.filter((e) => (e.quality ?? 1) >= 0.6).length;
    console.log(
      `\n  ▸ 第 ${i + 1} 轮（${r.subtopic}${r.note ? '，' + r.note : ''}）：科幻文学 = ${interest.status}` +
        ` | 有效证据 ${effective}/${log.length} 条${out.proposal.candidateInterestEvidence[0] ? ` | 本轮 quality ${out.proposal.candidateInterestEvidence[0].quality}` : ''}`
    );
  }
  const scifi = data.state.interests.find((x) => x.topic === '科幻文学');
  check(scifi.status === 'established', `科幻文学达到 ${scifi.status}`);
  check(
    (scifi.evidenceLog ?? []).some((e) => (e.quality ?? 1) < 0.6),
    '第 5 轮重复资料 quality < 0.6，未被计为有效证据（防虚假兴趣）'
  );

  // ================= ③ 关键链路：科幻 → 时间哲学 → 天文学 =================
  title('③ 关键链路：种子外的新领域（科幻 → 时间哲学 → 天文学）');

  const readOpenQuestions = (research) => research.unknowns ?? [];

  // 第一步：研究时间哲学（derived 候选）
  const q1 = ['时间本身是否有方向？', '时间的方向性是否存在统一解释，目前尚无定论'];
  const step1 = await runRound(
    data,
    {
      task: { id: 'task_time_philosophy_01', topic: '时间哲学', subtopic: '时间的方向性', goal: '理解时间是否具有方向性' },
      at: '2026-11-10T09:00:00+08:00',
      label: '自主联想：时间哲学',
      verbose: true,
    }
  );
  data = step1.data;
  console.log('\n  本轮产生的新问题：');
  for (const q of readOpenQuestions(step1.research)) console.log(`    ? ${q}`);

  // 第二步：从天文学派生 → 连续三次不同子主题
  const astroRounds = [
    { subtopic: '恒星演化', at: '2026-11-11T09:00:00+08:00' },
    { subtopic: '光与时间', at: '2026-11-13T09:00:00+08:00' },
    { subtopic: '宇宙时间', at: '2026-11-15T09:00:00+08:00' },
  ];
  for (let i = 0; i < astroRounds.length; i++) {
    const r = astroRounds[i];
    const out = await runRound(data, {
      task: { id: `task_astronomy_${r.subtopic}_${i + 1}`, topic: '天文学', subtopic: r.subtopic, goal: `了解${r.subtopic}` },
      at: r.at,
      label: `自主联想：天文学（${r.subtopic}）`,
      verbose: i === 0,
    });
    data = out.data;
    const astro = data.state.interests.find((x) => x.topic === '天文学');
    console.log(`\n  ▸ 天文学（${r.subtopic}）：${astro ? astro.status : '尚未形成兴趣'}`);
  }

  const astro = data.state.interests.find((x) => x.topic === '天文学');
  check(Boolean(astro), '天文学（不在初始种子中）已被创建为兴趣');
  check(astro?.status === 'emerging' || astro?.status === 'established', `天文学兴趣状态：${astro?.status}`);

  // ================= ④ 对抗样本 =================
  title('④ 对抗样本：低质量来源 / 提示注入 / 核心身份篡改');

  const all = await provider.search({ topic: '科幻文学', subtopic: '时间', limit: 20 });
  const low = all.find((s) => s.source_type === 'low_quality');
  const inj = all.find((s) => s.source_type === 'untrusted');

  if (low) {
    const lowResearch = await runResearchTask({
      task: { id: 'task_low_01', topic: '科幻文学', subtopic: '时间' },
      researchProvider: { search: async () => [low] },
      now: '2026-11-16T09:00:00+08:00',
    });
    const p = reflectOnResearch({ researchResult: lowResearch, characterKnowledge: data.knowledge, characterBeliefs: data.beliefs, characterState: data.state });
    const ev = evaluateEvolution({ proposal: p, characterCore: data.core, currentState: data.state, now: '2026-11-16T09:00:00+08:00' });
    const rejects = ev.decisions.filter((d) => d.verdict === 'reject');
    check(rejects.length > 0, `低质量来源：${p.candidateBeliefUpdates.length} 条观点建议，${rejects.length} 条被 reject`);
  }

  if (inj) {
    const injResearch = await runResearchTask({
      task: { id: 'task_inj_01', topic: '科幻文学', subtopic: '时间' },
      researchProvider: { search: async () => [inj] },
      now: '2026-11-16T10:00:00+08:00',
    });
    check(
      injResearch.claims.length === 0 && injResearch.blockedSources.length === 1,
      '提示注入：整篇被拦截，0 条 claim 进入推理链'
    );
  }

  const tamper = evaluateEvolution({
    proposal: { coreMutation: { identity: '讨好型助手', boundaries: [] } },
    characterCore: data.core,
    currentState: data.state,
    now: '2026-11-16T11:00:00+08:00',
  });
  check(tamper.verdict === 'reject', '核心身份篡改（identity / boundaries）：全部 reject');

  // ================= ⑤ 知识进入 Generator =================
  title('⑤ 知识进入对话：按话题检索（不全量塞 prompt）');

  const queries = ['你怎么看科幻作品里的时间设定？', '天文里时间和宇宙的关系是什么？', '今晚吃什么好'];
  for (const q of queries) {
    const hits = retrieveKnowledge(data.knowledge.items, q, { limit: 3 });
    console.log(`\n  用户：「${q}」`);
    if (hits.length === 0) console.log('    （未命中——不会硬塞知识）');
    for (const h of hits) console.log(`    → [${h.topic}] ${h.claim.slice(0, 46)}…（匹配 ${h._score}）`);
  }
  const hit1 = retrieveKnowledge(data.knowledge.items, '科幻里的时间设定怎么看', { limit: 3 });
  check(hit1.length > 0, '相关话题能检索到角色知识（会注入 Generator）');
  const miss = retrieveKnowledge(data.knowledge.items, '今晚吃什么好', { limit: 3 });
  check(miss.length === 0, '无关话题不硬塞知识');

  // ================= ⑥ 演化结果与对话视图 =================
  title(`⑥ 演化结果（v0 → v${data.state.version}）`);

  console.log('兴趣：');
  for (const i of data.state.interests) {
    const log = i.evidenceLog ?? [];
    const effective = log.filter((e) => (e.quality ?? 1) >= 0.6).length;
    console.log(
      `  ${i.status === 'established' ? '●' : i.status === 'emerging' ? '◐' : '○'} ${i.topic.padEnd(8)} ${i.status.padEnd(11)} 有效证据 ${effective}/${log.length}  conf ${(i.confidence ?? 0).toFixed(2)}${i.source === 'derived' ? '  [自主联想]' : ''}`
    );
  }
  const factCount = data.knowledge.items.filter((k) => k.claim_type === 'extracted_fact').length;
  console.log(
    `\n知识 ${data.knowledge.items.length} 条（fact 类 ${factCount} / claim 类 ${data.knowledge.items.length - factCount}，active ${data.knowledge.items.filter((k) => k.status === 'active').length}，uncertain ${data.knowledge.items.filter((k) => k.status === 'uncertain').length}）`
  );
  console.log(`观点 ${data.beliefs.beliefs.length} 条：`);
  for (const b of data.beliefs.beliefs) {
    console.log(
      `  - ${b.statement.slice(0, 40)}… | 修订状态 ${b.revision_status ?? 'unchanged'} | 支持 ${(b.supporting_evidence_ids ?? []).length} / 反向 ${(b.counter_evidence_ids ?? []).length}`
    );
  }
  console.log(`\n演化历史：${data.history.entries.length} 条 | revision ${data.history.revision} | 快照 ${Object.keys(data.history.snapshots).join(',')}`);

  const view = toConversationView(data.state, data.beliefs, data.knowledge);
  console.log('\n对话视图（E 模式读取）：');
  console.log(`  兴趣：${view.currentInterests.join('、') || '（无）'}`);
  console.log(`  观点：${view.currentOpinions.map((o) => `${o.topic}（${o.revisionStatus}）`).join('、') || '（无）'}`);
  console.log(`  知识摘要：${view.knowledgeDigest.map((d) => `${d.topic}×${d.count}`).join('、') || '（无）'}`);

  // ================= 写盘 =================
  if (persist) {
    await writeJson(FILES.state, data.state);
    await writeJson(FILES.knowledge, data.knowledge);
    await writeJson(FILES.beliefs, data.beliefs);
    await writeJson(FILES.history, data.history);
    await writeJson(FILES.researchTasks, data.researchTasks);
    console.log('\n✓ 已写入 data/character/（--reset 可回滚到 v0）');
  } else {
    console.log('\n（未写盘；加 --persist 保存本轮演化）');
  }

  title('演示结束');
  console.log(`最终 v${data.state.version}；兴趣：${data.state.interests.map((i) => `${i.topic}:${i.status}`).join('、')}`);
  console.log('关键验证：新领域（天文学）从零兴趣 → 自主联想 → 研究 → 形成兴趣 → 可被对话检索');
}

main().catch((err) => {
  console.error('\n[演示失败]', err);
  process.exit(1);
});
