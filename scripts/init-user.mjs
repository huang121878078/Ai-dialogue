/**
 * init-user.mjs — 初始化一个完全空白的真实用户（Redis 模式）
 * 运行：node scripts/init-user.mjs test_user_001
 * 不会写入任何预设兴趣/宠物/工作等模拟资料。
 */

import 'dotenv/config';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRedisRuntime } from '../src/redis-runtime.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const userId = process.argv[2]?.trim() || 'test_user_001';
const template = JSON.parse(readFileSync(path.join(ROOT, 'data', 'user_templates', 'blank_user.json'), 'utf-8'));

if (!process.env.REDIS_URL) {
  console.error('缺少 REDIS_URL（例如 redis://127.0.0.1:6379）');
  process.exit(1);
}

const runtime = await createRedisRuntime({ url: process.env.REDIS_URL, staticMemories: [] });
try {
  const result = await runtime.initializeUser(userId, template);
  console.log(JSON.stringify({
    userId,
    created: result.created,
    profile: result.profile,
    states: await runtime.getStates(userId),
    memories: await runtime.searchMemories(userId, '你好'),
    sessions: await runtime.listSessions(userId),
  }, null, 2));
} finally {
  await runtime.close();
}
