/**
 * identity.test.js — 服务端身份边界
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveUserId } from '../src/identity.js';

test('实验模式允许客户端 userId', () => {
  assert.equal(resolveUserId({ headers: {} }, 'alice', { allowClientUserId: true }), 'alice');
  assert.equal(resolveUserId({ headers: {} }, '', { allowClientUserId: true }), 'default');
});

test('真实模式忽略客户端 userId，只认可信 Header', () => {
  process.env.AUTH_SHARED_SECRET = '';
  process.env.AUTH_USER_HEADER = 'x-authenticated-user-id';
  const req = { headers: { 'x-authenticated-user-id': 'server_user' } };
  assert.equal(resolveUserId(req, 'attacker', { allowClientUserId: false }), 'server_user');
  assert.throws(() => resolveUserId({ headers: {} }, 'attacker', { allowClientUserId: false }), /缺少可信 Header/);
});

test('配置共享密钥时必须有 Bearer 凭证', () => {
  process.env.AUTH_SHARED_SECRET = 'secret-123';
  const req = { headers: { 'x-authenticated-user-id': 'u1' } };
  assert.throws(() => resolveUserId(req, null, { allowClientUserId: false }), /服务端凭证/);
  req.headers.authorization = 'Bearer secret-123';
  assert.equal(resolveUserId(req, null, { allowClientUserId: false }), 'u1');
  process.env.AUTH_SHARED_SECRET = '';
});
