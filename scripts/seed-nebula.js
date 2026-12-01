/**
 * seed-nebula.js — 把 data/memories.json 的静态记忆灌入 Nebula 本地库
 *
 * 目的：让「本地四臂召回」与「CompanionMem 服务端蒸馏」在同一份语料上可比。
 * 用法：node scripts/seed-nebula.js [--dir data/nebula] [--keep]
 *   --keep  不先清空（默认清空，保证可复现）
 */

import { readFile } from 'node:fs/promises';
import { existsSync as existsSyncFor } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 实验台的记忆类型 → Nebula 的 kind（fact=结论型，episode=原文型） */
const KIND_MAP = {
  preference: 'fact',
  fact: 'fact',
  profile: 'fact',
  inferred: 'fact',
  experience: 'episode',
  shared_experience: 'episode',
};

const args = process.argv.slice(2);
const dirArg = args.indexOf('--dir');
const DIR = path.resolve(ROOT, dirArg !== -1 ? args[dirArg + 1] : 'data/nebula');
const KEEP = args.includes('--keep');

const ENGINE = [
  path.resolve(ROOT, '../vendor/agent-memory/memory/index.mjs'),
  path.resolve(ROOT, 'vendor/agent-memory/memory/index.mjs'),
].find((p) => existsSyncFor(p));
if (!ENGINE) {
  console.error('找不到引擎，先执行：git clone https://github.com/yb-zhai/agent-memory vendor/agent-memory');
  process.exit(1);
}
const { NebulaMemory } = await import(`file://${ENGINE.replace(/\\/g, '/')}`);

if (!KEEP) {
  await rm(DIR, { recursive: true, force: true });
  console.log(`已清空 ${DIR}`);
}

const { memories } = JSON.parse(await readFile(path.join(ROOT, 'data/memories.json'), 'utf-8'));

const memory = new NebulaMemory({ dir: DIR });
await memory.init();

let n = 0;
for (const m of memories) {
  await memory.remember({
    text: m.content,
    kind: KIND_MAP[m.type] ?? 'fact',
    importance: m.importance ?? 0.5,
    tags: [m.type, m.status].filter(Boolean),
    source: m.source ?? 'memories.json',
    meta: { originalId: m.id, originalType: m.type, originalStatus: m.status, curated: Boolean(m.curated) },
  });
  n += 1;
}

const stats = await memory.stats();
console.log(`✓ 已灌入 ${n} 条 → ${DIR}`);
console.log(`  节点 ${stats.nodes} / 边 ${stats.edges} / 体积 ${stats.bytes}B / 分层 ${JSON.stringify(stats.layers)}`);
await memory.close();
