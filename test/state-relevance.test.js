/**
 * state-relevance.test.js — 用户状态注入前的相关性筛选（零 LLM）
 * 覆盖：换话题不注入健康状态、显式提及健康时注入、主动回忆放宽、历史不污染当前话题。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectRelevantStates } from '../src/state-relevance.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const states = [
  { stateId: 'physical_condition:recent_illness', category: 'physical_condition', key: 'recent_illness', value: '用户最近感冒了，还没完全好', status: 'active' },
  { stateId: 'work_study:overtime', category: 'work_study', key: 'overtime', value: '用户最近经常加班', status: 'active' },
  { stateId: 'preference:sci_fi', category: 'preference', key: 'sci_fi', value: '用户觉得科幻电影无聊', status: 'active' },
];

test('聊股票时不注入感冒状态，即使上一轮刚说过感冒', () => {
  const r = selectRelevantStates({
    states,
    message: '股票今天跌得我有点烦',
    history: [{ role: 'user', content: '我前几天感冒了，现在还没完全好' }],
  });
  assert.ok(!r.selected.some((s) => s.category === 'physical_condition'));
  assert.ok(r.excluded.some((s) => s.category === 'physical_condition'));
  assert.equal(r.scores['physical_condition:recent_illness'], 0);
});

test('用户主动说身体不适时，健康状态被注入', () => {
  const r = selectRelevantStates({ states, message: '我感冒了，头还有点疼' });
  assert.ok(r.selected.some((s) => s.category === 'physical_condition'));
});

test('用户明确回忆过去时放宽筛选，能看到健康状态', () => {
  const r = selectRelevantStates({ states, message: '你还记得我上次说的感冒吗？' });
  assert.equal(r.reason, 'explicit_recall');
  assert.ok(r.selected.some((s) => s.category === 'physical_condition'));
});

test('科幻话题只注入科幻相关状态，加班状态不进 Prompt', () => {
  const r = selectRelevantStates({ states, message: '科幻电影都挺无聊的' });
  assert.ok(r.selected.some((s) => s.key === 'sci_fi'));
  assert.ok(!r.selected.some((s) => s.key === 'overtime'));
});

test('状态完整保留在 StateManager：筛选只影响本轮 selected，不修改原数组', () => {
  const copy = JSON.parse(JSON.stringify(states));
  selectRelevantStates({ states, message: '股票' });
  assert.deepEqual(states, copy);
  assert.equal(states.length, 3);
});

test('通用性：开发者没预设的话题组合按同一套信号判断', () => {
  // 状态与话题都是临时构造的，引擎里没有这些词
  const custom = [
    { stateId: 'plan:camping', category: 'plan', key: 'camping', value: '用户准备周末去露营', status: 'active', confidence: 0.9 },
    { stateId: 'work:code', category: 'work_study', key: 'code', value: '用户最近在写代码', status: 'active', confidence: 0.9 },
  ];
  const unrelated = selectRelevantStates({ states: custom, message: '今天写代码写得很顺' });
  assert.ok(unrelated.selected.some((s) => s.key === 'code'));
  assert.ok(!unrelated.selected.some((s) => s.key === 'camping'));

  const related = selectRelevantStates({ states: custom, message: '我准备去露营了' });
  assert.ok(related.selected.some((s) => s.key === 'camping'));
});

test('自述重激活：同一话题里用户直接陈述自身状况时，状态应被注入', () => {
  const bodyState = [{
    stateId: 'physical_condition:unwell', category: 'physical_condition',
    key: 'unwell', value: '用户身体不舒服', status: 'active', confidence: 0.95,
  }];
  const r = selectRelevantStates({ states: bodyState, message: '我身体不舒服，今天没心思看盘' });
  assert.equal(r.selected.length, 1);
  assert.equal(r.signals['physical_condition:unwell'].selfStatement, true);
});

test('通用极性信号：词面重合但肯否相反时降权，不注入', () => {
  const s = [{
    stateId: 'mood:bored', category: 'preference', key: 'bored',
    value: '用户觉得生活没意思', status: 'active', confidence: 0.9,
  }];
  const r = selectRelevantStates({ states: s, message: '我觉得科幻挺有意思的' });
  assert.equal(r.selected.length, 0);
  assert.equal(r.signals['mood:bored'].polarityMatch, false);
});

test('相关性引擎源码不含任何业务话题词表', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'state-relevance.js'), 'utf-8');
  assert.ok(!/股票|感冒|电影|编程|旅游|露营/.test(src), '相关性引擎不应出现业务词');
  assert.ok(!/DOMAIN_CUES|DOMAIN_/.test(src), '不应存在领域词表');
});

test('记忆检索源码不含人工泛词表', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'episodic-memory.js'), 'utf-8');
  assert.ok(!/股票|感冒|电影|GENERIC/.test(src), '泛词应由 IDF 自动降权，不应人工列举');
});

test('resolved 状态不参与筛选', () => {
  const resolved = { ...states[0], status: 'resolved' };
  const r = selectRelevantStates({ states: [resolved], message: '我感冒了' });
  assert.equal(r.selected.length, 0);
});
