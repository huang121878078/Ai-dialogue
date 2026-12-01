/**
 * compare-memory.js — 同一批标注问题，对比三种记忆源的召回质量与延迟
 *
 * 三套系统：
 *   1. nebula       本地四臂召回（词法 TF-IDF + FSRS 激活衰减 + 图扩散 + 画像），零依赖
 *   2. companionmem Yodada 生产同款（服务端 L0/L1 蒸馏 + 语义检索，需联网）
 *   3. static-all   不做检索，26 条全量注入（对照组：证明「检索」本身有没有价值）
 *
 * 评判口径：**关键词命中**（系统无关，避免因 ID 体系不同而失真）
 *   hit@3       = 前 3 条里有没有任何一条包含期望关键词
 *   precision@3 = 前 3 条里相关条数 / 返回条数
 *   负样本（问「帮我写周报」）期望返回越少越好
 *
 * 用法：node scripts/compare-memory.js [--dir data/nebula] [--k 3]
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

import { createRequire } from 'node:module';
import { createNebulaClient } from '../src/nebula-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env') });

const args = process.argv.slice(2);
const dirArg = args.indexOf('--dir');
const K = Number((args[args.indexOf('--k') + 1] ?? 3)) || 3;
const NEBULA_DIR = path.resolve(ROOT, dirArg !== -1 ? args[dirArg + 1] : 'data/nebula');
const USE_SYNONYMS = args.includes('--synonyms');
const NEBULA_LABEL = USE_SYNONYMS ? 'nebula+syn' : 'nebula';

/**
 * 领域同义词组（[[词, 别名...]]）：Nebula 的查询扩展会把别名一起加进检索词。
 * 这是它补词法缺口的主要手段——纯词法不懂「猫 → 芝麻」，得靠人给一组概念。
 */
const DOMAIN_SYNONYMS = [
  ['猫', '芝麻', '宠物'],
  ['游戏', '塞尔达', '艾尔登法环', '旷野之息', 'Boss'],
  ['放松', '吉他', '解压'],
  ['喝', '咖啡', '茶', '奶茶', '乌龙茶'],
  ['修', '售后', '外屏'],
  ['周末', '宅', '爬山'],
];

/** 标注问题集：expect 为空表示负样本（不该硬推记忆） */
const QUERIES = [
  { q: '我家猫叫什么名字？', expect: ['芝麻'] },
  { q: '压力大的时候我一般怎么放松？', expect: ['吉他'] },
  { q: '我平时喝什么？', expect: ['咖啡', '茶'] },
  { q: '周末我喜欢干嘛？', expect: ['宅', '爬山'] },
  { q: '我最近在调什么习惯？', expect: ['作息', '熬夜'] },
  { q: '我一直想去哪儿玩？', expect: ['云南'] },
  { q: '手机屏幕坏了去哪修？', expect: ['售后', '外屏'] },
  { q: '公司楼下有什么吃的？', expect: ['饭团', '便利店'] },
  { q: '我喜欢哪个乐队？', expect: ['万青'] },
  { q: '我喜欢玩什么游戏？', expect: ['塞尔达', '艾尔登'] },
  { q: '我喝奶茶要几分糖？', expect: ['三分糖', '甜'] },
  { q: '帮我写个周报吧', expect: [] },
];

function matches(text, expect) {
  if (!expect.length) return false;
  const t = String(text ?? '');
  return expect.some((k) => t.includes(k));
}

/** 统计一段召回结果：命中与精度（topN 默认 K；static 基线用全量 26 条） */
function score(hits, expect, topN = K) {
  const top = hits.slice(0, topN);
  const relevant = top.filter((h) => matches(h.text, expect));
  if (!expect.length) {
    // 负样本：返回越少越好，precision 记为「干净度」
    return { hit: top.length === 0, precision: top.length === 0 ? 1 : 0, returned: top.length };
  }
  return {
    hit: relevant.length > 0,
    precision: relevant.length / Math.max(1, top.length),
    returned: top.length,
  };
}

async function timed(fn) {
  const t0 = process.hrtime.bigint();
  const value = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { value, ms };
}

// ---------- 0. 可选：注入领域同义词 ----------
if (USE_SYNONYMS) {
  const require = createRequire(import.meta.url);
  const syn = require(path.resolve(ROOT, '../vendor/agent-memory/memory/synonyms.cjs'));
  syn.setUserSynonyms(DOMAIN_SYNONYMS);
  console.log(`已注入 ${DOMAIN_SYNONYMS.length} 组领域同义词 → 词典概念 ${syn.stats().concepts} 组`);
}

// ---------- 1. Nebula ----------
const nebula = await createNebulaClient({ dir: NEBULA_DIR, k: K });
if (!nebula) {
  console.error('Nebula 不可用，先跑 node scripts/seed-nebula.js');
  process.exit(1);
}
const nebulaStats = await nebula.stats();

async function recallNebula(q) {
  const items = await nebula.recall(q, { limit: K });
  // raw 里有原始命中（text/score/parts），比对用原文
  return items.map((it) => ({ text: it.raw?.text ?? it.content, score: it.raw?.score, parts: it.raw?.parts }));
}

// ---------- 2. CompanionMem ----------
const CM_URL = (process.env.CM_API_URL ?? '').trim().replace(/\/$/, '');
const CM_KEY = (process.env.CM_API_KEY ?? '').trim();
const CM_AGENT = (process.env.CM_AGENT_ID ?? '').trim() || 'c8:47:8c:de:ad:01';
const cmAvailable = Boolean(CM_URL && CM_KEY);

async function recallCompanionMem(q) {
  const res = await fetch(`${CM_URL}/v1/memories/recall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CM_KEY}` },
    body: JSON.stringify({ agent_id: CM_AGENT, query: q, k: K }),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.code !== 0) throw new Error(`code=${json.code} ${json.msg ?? ''}`);
  const results = json.data?.evidence?.results ?? [];
  return results.map((r) => ({ text: `${r.person ? `【${r.person}】` : ''}${r.content}`, score: r.confidence, layer: r.layer }));
}

// ---------- 3. Static 全量 ----------
const { memories } = JSON.parse(await readFile(path.join(ROOT, 'data/memories.json'), 'utf-8'));
async function recallStatic() {
  return memories.map((m) => ({ text: m.content, score: null }));
}

// ---------- 跑 ----------
console.log(`\n对比设置：k=${K} | Nebula 库 ${NEBULA_DIR}`);
console.log(`  Nebula: ${nebulaStats.nodes} 节点 / ${nebulaStats.edges} 边 / ${nebulaStats.bytes}B`);
console.log(`  CompanionMem: ${cmAvailable ? `${CM_URL} (agent=${CM_AGENT})` : '未配置（跳过）'}`);
console.log(`  Static: ${memories.length} 条全量\n`);

const rows = [];
const SYSTEMS = [NEBULA_LABEL, 'companionmem', 'static'];
const summary = Object.fromEntries(SYSTEMS.map((n) => [n, { hit: 0, prec: 0, lat: [], errors: 0 }]));

for (const item of QUERIES) {
  const entry = { q: item.q, expect: item.expect };

  const nb = await timed(() => recallNebula(item.q));
  entry[NEBULA_LABEL] = { ...score(nb.value, item.expect), ms: nb.ms, hits: nb.value };

  if (cmAvailable) {
    try {
      const cm = await timed(() => recallCompanionMem(item.q));
      entry.companionmem = { ...score(cm.value, item.expect), ms: cm.ms, hits: cm.value };
    } catch (err) {
      // 超时重试一次：区分「真实慢」与「偶发抖动」
      try {
        const cm = await timed(() => recallCompanionMem(item.q));
        entry.companionmem = { ...score(cm.value, item.expect), ms: cm.ms, hits: cm.value, retried: true };
      } catch (err2) {
        entry.companionmem = { error: err2.message ?? err.message, hit: false, precision: 0, ms: 0, hits: [] };
      }
    }
  }

  // static 不做检索：26 条全量注入。命中率天然 100%（只要库里存在这条事实），
  // 精度才是它的真实代价——分子是相关条数，分母是 26。
  const st = await timed(() => recallStatic());
  entry.static = { ...score(st.value, item.expect, st.value.length), ms: st.ms, hits: st.value };

  for (const name of SYSTEMS) {
    const r = entry[name];
    if (!r) continue;
    if (r.error) summary[name].errors += 1;
    if (r.hit) summary[name].hit += 1;
    summary[name].prec += r.precision;
    if (r.ms) summary[name].lat.push(r.ms);
  }
  rows.push(entry);
}

// ---------- 输出 ----------
const pct = (n) => `${(n * 100).toFixed(0)}%`;
const p50 = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

console.log('════════ 逐题结果 ════════');
for (const r of rows) {
  console.log(`\nQ: ${r.q}${r.expect.length ? `（期望含「${r.expect.join('/')}」）` : '（负样本，期望零召回）'}`);
  for (const name of SYSTEMS) {
    const x = r[name];
    if (!x) continue;
    if (x.error) {
      console.log(`  ${name.padEnd(13)} ✗ ${x.error}`);
      continue;
    }
    const mark = x.hit ? '✓' : '✗';
    const top = x.hits.slice(0, K).map((h) => `${String(h.text).slice(0, 22)}${h.score != null ? `(${h.score})` : ''}`);
    const suffix = name === 'static' ? `（共注入 ${x.hits.length} 条）` : '';
    console.log(`  ${name.padEnd(13)} ${mark} prec=${x.precision.toFixed(2)} ${x.ms.toFixed(1)}ms | ${top.join(' ‖ ') || '（空）'}${suffix}`);
  }
}

console.log('\n════════ 汇总 ════════');
const total = QUERIES.length;
for (const name of SYSTEMS) {
  const s = summary[name];
  if (!s.lat.length && !s.errors) continue;
  const errText = s.errors ? ` | 超时/失败 ${s.errors}` : '';
  console.log(
    `${name.padEnd(13)} hit@${K} ${s.hit}/${total} (${pct(s.hit / total)}) | 平均精度 ${pct(s.prec / total)} | p50 ${p50(s.lat).toFixed(1)}ms${errText}`
  );
}

await nebula.close();
