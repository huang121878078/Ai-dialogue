/**
 * episodic-memory.test.js — Director 记忆候选/摘要落盘与下一轮检索闭环
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEpisodicMemory } from '../src/episodic-memory.js';

const staticMemories = [{ id: 'M001', content: '用户喜欢弹吉他放松', status: 'confirmed', curated: true }];

test('add 写入候选与摘要；search 能检索到；同一 eventId 幂等', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'episodic-'));
  try {
    const file = path.join(dir, 'mem.jsonl');
    const store = createEpisodicMemory({ filePath: file, staticMemories });
    const first = store.add({
      userId: 'u1', eventId: 's:t1', turnId: 't1',
      candidates: [{ content: '用户对科幻电影有持续兴趣', reason: '多次提到', confidence: 0.95, evidence: '我对科幻电影有持续兴趣' }],
      summaryUpdate: '用户最近在聊工作与科幻',
    });
    assert.equal(first.added, 2);
    const again = store.add({
      userId: 'u1', eventId: 's:t1', turnId: 't1',
      candidates: [{ content: '重复写入' }],
    });
    assert.equal(again.skipped, 'duplicate');

    const byTopic = store.search('科幻电影', { userId: 'u1' });
    assert.ok(byTopic.some((m) => m.content.includes('科幻电影')));
    const byStatic = store.search('弹吉他', { userId: 'u1' });
    assert.ok(byStatic.some((m) => m.source === 'static'));
    assert.equal(store.loadAll().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('无关话题不硬塞记忆；用户隔离', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'episodic-'));
  try {
    const store = createEpisodicMemory({ filePath: path.join(dir, 'mem.jsonl'), staticMemories });
    store.add({ userId: 'u1', eventId: 'e1', turnId: 't1', candidates: [{ content: '用户养了一只猫叫芝麻', confidence: 0.96, evidence: '我养了一只猫叫芝麻' }] });
    assert.deepEqual(store.search('量子力学', { userId: 'u1' }), []);
    assert.ok(!store.search('猫', { userId: 'u2' }).some((m) => m.content.includes('芝麻')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('本地记忆库可按用户读取最近摘要，供下一轮上下文使用', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'episodic-summary-'));
  try {
    const store = createEpisodicMemory({ filePath: path.join(dir, 'm.jsonl') });
    store.add({
      userId: 'u1', eventId: 'e1', turnId: 't1',
      summaryUpdate: '用户正在推进陪伴产品的上下文记忆改造',
    });
    store.add({
      userId: 'u1', eventId: 'e2', turnId: 't2',
      summaryUpdate: '用户接下来准备验证情绪趋势分析',
    });
    assert.equal(store.getSummary('u1'), '用户接下来准备验证情绪趋势分析');
    assert.equal(store.getSummary('u2'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('本地 JSONL 读取使用缓存，新增记忆后 search 与 summary 立即可见', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'episodic-cache-'));
  try {
    const file = path.join(dir, 'memory.jsonl');
    const store = createEpisodicMemory({ filePath: file });
    assert.deepEqual(store.search('咖啡', { userId: 'u1' }), []);
    store.add({
      userId: 'u1',
      eventId: 'cache-1',
      turnId: 't1',
      candidates: [{ content: '用户喜欢手冲咖啡', confidence: 0.96, evidence: '我喜欢手冲咖啡' }],
      summaryUpdate: '用户最近聊到手冲咖啡',
    });
    assert.ok(store.search('手冲咖啡', { userId: 'u1' }).some((m) => m.content.includes('手冲咖啡')));
    assert.equal(store.getSummary('u1'), '用户最近聊到手冲咖啡');
    assert.equal(store.loadAll().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
