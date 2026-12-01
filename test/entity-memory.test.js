/**
 * entity-memory.test.js — 精确实体召回
 * 场景来自 12 轮陪伴模拟：用户说「今晚先拿芝麻做个实验」时，
 * 只有「芝麻」一个关键实体，传统两词命中规则会漏掉「用户养了只猫叫芝麻」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEpisodicMemory, buildMemoryRows, searchMemoryPool } from '../src/episodic-memory.js';

test('单实体记忆不会被两词命中门槛过滤', () => {
  const pool = [{
    content: '用户养了一只叫芝麻的猫',
    entity: '芝麻', entityType: 'pet',
    status: 'confirmed', source: 'director_candidate',
  }];
  const hits = searchMemoryPool(pool, '今晚先拿芝麻做个实验', { limit: 3 });
  assert.equal(hits.length, 1);
  assert.ok(hits[0].content.includes('芝麻'));
  assert.equal(hits[0].entity, '芝麻');
});

test('实体不出现时不因无关实体召回', () => {
  const pool = [{ content: '用户养了一只叫芝麻的猫', entity: '芝麻', entityType: 'pet', status: 'confirmed' }];
  const hits = searchMemoryPool(pool, '今天写代码写得很顺', { limit: 3 });
  assert.equal(hits.length, 0);
});

test('Director 候选中的 entity/entityType 被持久化', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'entity-memory-'));
  try {
    const store = createEpisodicMemory({ filePath: path.join(dir, 'm.jsonl') });
    store.add({
      userId: 'u', eventId: 's:t1', turnId: 't1',
      candidates: [{
        content: '用户养了一只叫芝麻的猫', reason: '用户自述',
        confidence: 0.96, evidence: '我家猫叫芝麻',
        entity: '芝麻', entityType: 'pet',
      }],
    });
    const rows = store.loadAll();
    assert.equal(rows[0].entity, '芝麻');
    assert.equal(rows[0].entityType, 'pet');
    const hits = store.search('芝麻是猫吗', { userId: 'u' });
    assert.ok(hits.some((h) => h.content.includes('芝麻')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMemoryRows 会规范化可选实体字段', () => {
  const rows = buildMemoryRows({
    userId: 'u', eventId: 'e', turnId: 't',
    candidates: [{ content: '用户的项目叫星河', reason: '明确', entity: ' 星河 ', entityType: ' project ' }],
  });
  assert.equal(rows[0].entity, '星河');
  assert.equal(rows[0].entityType, 'project');
});

test('低置信度记忆保留证据但不会进入正常召回', () => {
  const rows = buildMemoryRows({
    userId: 'u', eventId: 'e-low', turnId: 't-low',
    candidates: [{
      content: '用户可能准备养一只猫',
      reason: 'Director 推测',
      confidence: 0.42,
      evidence: '用户只是问了养猫需要什么',
    }],
  });
  assert.equal(rows[0].status, 'inferred');
  assert.equal(rows[0].confidence, 0.42);
  assert.equal(rows[0].evidence, '用户只是问了养猫需要什么');
  assert.deepEqual(searchMemoryPool(rows, '养猫', { limit: 3 }), []);
});

test('高置信度实体记忆保留证据并可精确召回', () => {
  const rows = buildMemoryRows({
    userId: 'u', eventId: 'e-high', turnId: 't-high',
    candidates: [{
      content: '用户养了一只叫芝麻的猫',
      reason: '用户明确自述',
      confidence: 0.96,
      evidence: '我家猫叫芝麻',
      entity: '芝麻',
      entityType: 'pet',
    }],
  });
  assert.equal(rows[0].status, 'confirmed');
  assert.equal(rows[0].confidence, 0.96);
  assert.equal(rows[0].evidence, '我家猫叫芝麻');
  assert.equal(searchMemoryPool(rows, '今晚带芝麻去医院', { limit: 3 })[0].entity, '芝麻');
});
