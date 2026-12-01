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

test('观点修正话语标记压低旧表达的权重', () => {
  const h = [
    { role: 'user', content: '我觉得这个方案不行' },
    { role: 'assistant', content: '行，先放着' },
  ];
  const r = selectRelevantHistory({ history: h, message: '我改主意了，这个方案其实还行' });
  assert.ok(r.scores[0] < 0.2, `旧观点得分应被压低，实际 ${r.scores[0]}`);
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
