/**
 * seed-companionmem.js — 把同一批静态事实灌入 CompanionMem（默认测试设备）
 *
 * 目的：让 CompanionMem 与 Nebula 在同一份 26 条语料上可比。
 * ⚠️ 只允许作用于默认测试设备（c8:47:8c:de:ad:01），配置了生产 agent 时直接拒绝。
 *
 * 用法：node scripts/seed-companionmem.js [--keep] [--wait 90]
 *   --keep   不先清空（默认清空）
 *   --wait   写入后等待蒸馏的秒数（默认 90，服务端 L0→L1 是异步的）
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env') });

const DEFAULT_TEST_AGENT = 'c8:47:8c:de:ad:01';
const URL_BASE = (process.env.CM_API_URL ?? '').trim().replace(/\/$/, '');
const KEY = (process.env.CM_API_KEY ?? '').trim();
const AGENT = (process.env.CM_AGENT_ID ?? '').trim() || DEFAULT_TEST_AGENT;

const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const WAIT_SEC = Number(args[args.indexOf('--wait') + 1] ?? 90) || 90;

if (!URL_BASE || !KEY) {
  console.error('未配置 CM_API_URL / CM_API_KEY');
  process.exit(1);
}
if (AGENT !== DEFAULT_TEST_AGENT) {
  console.error(`当前 agent=${AGENT} 不是默认测试设备，拒绝灌入（防止污染生产记忆）`);
  process.exit(1);
}

const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` };

if (!KEEP) {
  const res = await fetch(`${URL_BASE}/v1/agents/${AGENT}`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(20000),
  }).catch((e) => ({ ok: false, status: `ERR ${e.message}` }));
  console.log(`清空测试设备记忆：HTTP ${res.status}`);
}

const { memories } = JSON.parse(await readFile(path.join(ROOT, 'data/memories.json'), 'utf-8'));

let ok = 0;
for (const m of memories) {
  // CompanionMem 的 add 接口吃的是「消息」，事实作为一条用户自述写入
  const res = await fetch(`${URL_BASE}/v1/memories/add`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      agent_id: AGENT,
      messages: [{ role: 'user', content: m.content }],
      distill: true,
    }),
    signal: AbortSignal.timeout(30000),
  }).catch((e) => ({ ok: false, status: `ERR ${e.message}` }));

  if (res.ok) ok += 1;
  else console.warn(`  写入失败 ${m.id}: HTTP ${res.status}`);
}

console.log(`✓ 已提交 ${ok}/${memories.length} 条到 CompanionMem（agent=${AGENT}）`);
if (WAIT_SEC > 0) {
  console.log(`等待服务端异步蒸馏 ${WAIT_SEC}s…`);
  await new Promise((r) => setTimeout(r, WAIT_SEC * 1000));
}
console.log('完成。接着跑：node scripts/compare-memory.js');
