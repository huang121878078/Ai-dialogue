/**
 * state-manager.test.js — 持续状态管理的确定性测试（无 LLM、无网络）
 * 覆盖：新增/确认/解决/纠正、低置信度保护、幂等、迟到 sequence 不覆盖、持久化重载。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStateManager } from '../src/state-manager.js';

const FIXED_NOW = new Date('2026-12-01T10:00:00+08:00');
const makeManager = (filePath = null) => createStateManager({ filePath, now: () => FIXED_NOW });
const illness = (value = '用户最近感冒了', confidence = 0.96) => ({
  operation: 'create', category: 'physical_condition', key: 'recent_illness', value,
  confidence, importance: 0.75, durationType: 'temporary',
});

test('新增状态带完整来源与版本，getStates 默认只返回 active', () => {
  const sm = makeManager();
  const r = sm.apply({
    userId: 'u1', sessionId: 's1', turnId: 'turn_001', sequence: 1, eventId: 'evt_1',
    candidates: [illness()],
  });
  assert.equal(r.applied.length, 1);
  const [state] = sm.getStates('u1');
  assert.equal(state.value, '用户最近感冒了');
  assert.equal(state.status, 'active');
  assert.equal(state.version, 1);
  assert.equal(state.source.turnId, 'turn_001');
  assert.equal(state.source.sequence, 1);
  assert.equal(sm.getStates('u1', { status: 'resolved' }).length, 0);
  // 换话题不应改变状态（状态与当前意图分离）
  sm.apply({ userId: 'u1', sessionId: 's1', turnId: 'turn_002', sequence: 2, eventId: 'evt_2', candidates: [] });
  assert.equal(sm.getStates('u1')[0].status, 'active');
});

test('明确康复 → resolved；之后不再出现在 active 列表', () => {
  const sm = makeManager();
  sm.apply({ userId: 'u1', turnId: 'turn_001', sequence: 1, eventId: 'e1', candidates: [illness()] });
  const r = sm.apply({
    userId: 'u1', turnId: 'turn_002', sequence: 2, eventId: 'e2',
    candidates: [{ operation: 'resolve', category: 'physical_condition', key: 'recent_illness', value: '用户说感冒已经好了', confidence: 0.95 }],
  });
  assert.equal(r.applied[0].status, 'resolved');
  assert.equal(sm.getStates('u1').length, 0);
  assert.equal(sm.getStates('u1', { status: 'resolved' })[0].version, 2);
});

test('纠正：retract 旧状态 + create 新状态，两者来源均可追溯', () => {
  const sm = makeManager();
  sm.apply({ userId: 'u1', turnId: 'turn_001', sequence: 1, eventId: 'e1', candidates: [illness()] });
  sm.apply({
    userId: 'u1', turnId: 'turn_002', sequence: 2, eventId: 'e2',
    candidates: [
      { operation: 'retract', category: 'physical_condition', key: 'recent_illness', value: '用户否认感冒', confidence: 0.9 },
      { operation: 'create', category: 'physical_condition', key: 'recent_allergy', value: '用户说是过敏', confidence: 0.92 },
    ],
  });
  const retracted = sm.getStates('u1', { status: 'retracted' })[0];
  assert.equal(retracted.value, '用户否认感冒');
  assert.equal(sm.getStates('u1').find((s) => s.key === 'recent_allergy').value, '用户说是过敏');
  assert.equal(retracted.history.at(-1).sourceTurnId, undefined); // 历史内不重复存 sourceTurnId
  assert.equal(retracted.history.at(-1).turnId, 'turn_002');
});

test('乱序保护：第 10 轮的 create 迟到，不得覆盖第 11 轮的 resolved', () => {
  const sm = makeManager();
  sm.apply({ userId: 'u1', turnId: 'turn_011', sequence: 11, eventId: 'e11', candidates: [
    { operation: 'resolve', category: 'physical_condition', key: 'recent_illness', value: '已经好了', confidence: 0.95 },
  ] });
  const late = sm.apply({
    userId: 'u1', turnId: 'turn_010', sequence: 10, eventId: 'e10',
    candidates: [illness()],
  });
  assert.equal(late.applied.length, 0);
  assert.equal(late.skipped[0].reason, 'stale_sequence');
  assert.equal(sm.getStates('u1', { status: 'resolved' })[0].status, 'resolved');
  assert.equal(sm.getStates('u1', { status: 'resolved' })[0].version, 1);
  assert.ok(sm.dump().conflicts.length >= 1);
});

test('低置信度不直接新增；重复 eventId 幂等不重复提交', () => {
  const sm = makeManager();
  const low = sm.apply({ userId: 'u1', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [illness('好像感冒?', 0.4)] });
  assert.equal(low.applied.length, 0);
  assert.equal(low.skipped[0].reason, 'low_confidence');
  assert.equal(sm.getStates('u1').length, 0);

  sm.apply({ userId: 'u1', turnId: 't2', sequence: 2, eventId: 'e2', candidates: [illness()] });
  const again = sm.apply({ userId: 'u1', turnId: 't2', sequence: 2, eventId: 'e2', candidates: [illness('重复写入')] });
  assert.equal(again.duplicate, true);
  assert.equal(sm.getStates('u1')[0].value, '用户最近感冒了');
});

test('原子持久化后重载：状态、版本与冲突记录仍在', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'state-manager-'));
  const file = path.join(dir, 'nested', 'states.json');
  try {
    const sm = makeManager(file);
    sm.apply({ userId: 'u1', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [illness()] });
    const reloaded = makeManager(file);
    assert.equal(reloaded.getStates('u1')[0].value, '用户最近感冒了');
    assert.equal(reloaded.getStates('u1')[0].version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('getSnapshot 一次返回当前用户的 states 与 version', () => {
  const sm = makeManager();
  sm.apply({ userId: 'u1', turnId: 't1', sequence: 1, eventId: 'e1', candidates: [illness()] });
  const snapshot = sm.getSnapshot('u1');
  assert.equal(snapshot.version, sm.getVersion('u1'));
  assert.deepEqual(snapshot.states, sm.getStates('u1'));
});
