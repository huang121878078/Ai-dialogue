/**
 * conversation-relevance.test.js — 对话历史相关性筛选（零 LLM，无业务词表）
 * 覆盖：换话题不保留旧轮、追问保留最近轮、话题切换标记、观点修正、完整历史不被修改。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectRelevantHistory } from '../src/conversation-relevance.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const history = [
  { role: 'user', content: '我最近在准备露营的东西' },
  { role: 'assistant', content: '哦？露营装备挑得怎么样了' },
  { role: 'user', content: '今天写代码写得很顺' },
  { role: 'assistant', content: '那手感来了就多写一会儿' },
];

test('换话题时旧轮次不保留，当前话题相关轮次保留', () => {
  const r = selectRelevantHistory({ history, message: '代码写着写着就忘了时间' });
  assert.ok(r.selected.some((m) => m.content.includes('写代码')));
  assert.ok(!r.selected.some((m) => m.content.includes('露营')));
  assert.ok(r.excluded.some((m) => m.content.includes('露营')));
  assert.deepEqual(history[0], { role: 'user', content: '我最近在准备露营的东西' }, '原历史不修改');
});

test('追问/省略表达保留最近一轮做指代消解', () => {
  const r = selectRelevantHistory({ history, message: '为什么？' });
  assert.equal(r.reason, 'follow_up');
  assert.ok(r.selected.some((m) => m.content.includes('写代码')));
});

test('话题切换话语标记让旧轮次整体降权', () => {
  const r = selectRelevantHistory({ history, message: '对了，代码写完想去哪玩' });
  assert.ok(!r.selected.some((m) => m.content.includes('露营')));
});

test('短查询不能只靠「今天」这类泛词召回历史', () => {
  const h = [
    { role: 'user', content: '今天我去公园了' },
    { role: 'assistant', content: '那地方远吗' },
  ];
  const r = selectRelevantHistory({ history: h, message: '今天呢？' });
  assert.equal(r.selected.length, 0);
  assert.equal(r.reason, 'no_relevant_history');
});

test('自然语言追问：疑问词前有称谓也能命中，保留上一轮', () => {
  const h = [
    { role: 'user', content: '你觉得科幻怎么样' },
    { role: 'assistant', content: '我挺喜欢那种把时间拧过来的写法' },
  ];
  const r = selectRelevantHistory({ history: h, message: '你为什么喜欢科幻？' });
  assert.equal(r.reason, 'follow_up');
  assert.ok(r.selected.some((m) => m.content.includes('时间')));
});

test('引用上一轮表达也算追问', () => {
  const h = [
    { role: 'user', content: '我最近在露营' },
    { role: 'assistant', content: '装备选好了吗' },
  ];
  const r = selectRelevantHistory({ history: h, message: '你刚才说的那个营地在哪？' });
  assert.equal(r.reason, 'follow_up');
});

test('观点修正不丢掉旧讨论背景，只做轻度降权并标记', () => {
  const h = [
    { role: 'user', content: '我觉得这个方案不行' },
    { role: 'assistant', content: '行，先放着' },
  ];
  const r = selectRelevantHistory({ history: h, message: '我改主意了，这个方案其实还行' });
  assert.equal(r.correction, true);
  assert.ok(r.keptRounds.includes(0), '旧讨论背景应保留，不能被当成无关话题清掉');
  assert.ok(r.scores[0] < 0.5, `旧观点应轻度降权，实际 ${r.scores[0]}`);
});

test('观点反转时保留旧讨论背景（哪怕相关性刚好低于阈值）', () => {
  const h = [
    { role: 'user', content: '我觉得科幻电影都挺无聊的' },
    { role: 'assistant', content: '那也行，各人口味不同' },
  ];
  const r = selectRelevantHistory({ history: h, message: '我改主意了，科幻其实还挺有意思的' });
  assert.equal(r.correction, true);
  assert.ok(r.keptRounds.includes(0), `旧讨论应保留：${JSON.stringify(r)}`);
});

test('无历史时返回空', () => {
  const r = selectRelevantHistory({ history: [], message: '你好' });
  assert.equal(r.reason, 'no_history');
  assert.equal(r.selected.length, 0);
});

test('历史相关性模块源码不含业务词表', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'conversation-relevance.js'), 'utf-8');
  assert.ok(!/股票|感冒|电影|编程|旅游|露营/.test(src), '历史筛选不应出现业务词');
});


test('询问「我是谁」只召回最近一次用户明确自报姓名的原话', () => {
  const h = [
    { role: 'user', content: '你知道我是睡吗' },
    { role: 'assistant', content: '知道，你是睡。' },
    { role: 'user', content: '你知道我是谁吗？' },
    { role: 'assistant', content: '你是睡。' },
    { role: 'user', content: '我叫小明，今年18岁' },
    { role: 'assistant', content: '小明，十八岁。' },
  ];
  const result = selectRelevantHistory({ history: h, message: '你知道我是谁吗？' });
  assert.equal(result.reason, 'explicit_user_identity');
  assert.deepEqual(result.selected, h.slice(4, 6));
  assert.ok(!result.selected.some((m) => m.content.includes('睡')));
});

test('没有用户明确自我介绍时，不把助手猜测当作用户身份', () => {
  const h = [
    { role: 'user', content: '你知道我是睡吗' },
    { role: 'assistant', content: '知道，你是睡。' },
  ];
  const result = selectRelevantHistory({ history: h, message: '你知道我是谁吗？' });
  assert.equal(result.reason, 'user_identity_not_found');
  assert.deepEqual(result.selected, []);
});
