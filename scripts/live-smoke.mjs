/**
 * live-smoke.mjs — 真实调用 DeepSeek 的 S 模式端到端验证
 *
 * 运行：npm run live:smoke
 * 验证内容：
 *  1. 单轮流式首字延迟（模型 TTFT / 端到端首字）
 *  2. 每轮实时链路只有一次 LLM 调用，Director 异步执行
 *  3. 场景 A：感冒 → 换股票话题，状态不被清除
 *  4. 场景 B：明确康复 → 状态 resolved
 *  5. 场景 C：纠正 → 旧状态 retracted + 新状态 active
 *  6. 场景 E：迟到旧 sequence 不覆盖新状态
 *
 * 使用临时状态文件与临时日志目录，不污染 results/ 与生产状态。
 */

import 'dotenv/config';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModelClient, MODEL_CONFIG } from '../src/model-client.js';
import { createStateManager } from '../src/state-manager.js';
import { createAsyncDirector } from '../src/async-director.js';
import { runRealtimeTurn } from '../src/realtime-turn.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'deepseek-live-'));
const logDir = path.join(tmp, 'logs');
const stateFile = path.join(tmp, 'states.json');

const key = process.env.DEEPSEEK_API_KEY;
if (!key) {
  console.error('缺少 DEEPSEEK_API_KEY，请先写入 .env');
  process.exit(1);
}

const data = {
  persona: {
    name: '小满',
    voice: { tics: ['嗯', '哎', '行吧', '说真的', '噢', '也是'], notMine: ['哟', '哼', '切', '喂'] },
  },
  userProfile: { nickname: '阿哲' },
};

const client = createModelClient({ apiKey: key });
const events = [];
const emit = (event, payload) => events.push({ event, payload });
const stateManager = createStateManager({ filePath: stateFile });
const director = createAsyncDirector({ client, stateManager, logDir, emit });

const report = {
  model: MODEL_CONFIG.model,
  endpoint: MODEL_CONFIG.endpoint,
  turns: [],
  checks: [],
};

async function turn(message, history, label, directorOverride = director) {
  events.length = 0;
  const before = client.__callCount ?? 0;
  const result = await runRealtimeTurn({
    client, data, message, history, sessionId: 'live_smoke', userId: 'live_user',
    stateManager, director: directorOverride, emit, logDir,
  });
  await director.idle();
  const llmCalls = events.filter((e) => e.event === 'message_start').length;
  report.turns.push({
    label, message, reply: result.reply,
    modelTTFTMs: result.metrics.modelTTFTMs,
    e2eTTFTMs: result.metrics.e2eTTFTMs,
    contextAssemblerMs: result.metrics.contextAssemblerMs,
    totalLatencyMs: result.metrics.totalLatencyMs,
    realtimeLlmCalls: result.metrics.llmCalls,
    directorLatencyMs: result.metrics.directorLatencyMs,
    emote: result.emote,
    segments: result.segments.length,
  });
  return { result, history: [...history, { role: 'user', content: message }, { role: 'assistant', content: result.reply }] };
}

function check(name, fn) {
  try {
    const detail = fn();
    report.checks.push({ name, ok: true, detail: detail ?? '' });
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    report.checks.push({ name, ok: false, detail: err?.message ?? String(err) });
    console.log(`  ✗ ${name} — ${err?.message ?? err}`);
  }
}

try {
  console.log(`真实调用 ${MODEL_CONFIG.model} @ ${MODEL_CONFIG.endpoint}`);
  console.log('（thinking 默认关闭；每轮实时链路一次调用，Director 在 done 后异步运行）\n');

  // --- 场景 A：感冒 → 换股票 ---
  console.log('场景 A：感冒后切换股票话题');
  const t1 = await turn('我感冒了，头还有点疼。', [], 'A1-陈述感冒');
  check('A1 文本已流式回复', () => t1.result.reply.length > 0 ? `${t1.result.reply.length} 字` : null);
  check('A1 异步 Director 提交 active 感冒状态', () => {
    const s = stateManager.getStates('live_user').find((x) => x.key === 'recent_illness');
    assert.ok(s, '未提取到 recent_illness');
    assert.equal(s.status, 'active');
    return `${s.value}（置信度 ${s.confidence}）`;
  });

  // 同一个状态：用户再次自述当前状况时应被注入（证明引擎不是只会过滤）
  // 这一轮只验证「注入判断」，挂一个不提交的 Director，避免异步分析改写状态影响后续 A/B 场景
  const reactivate = await turn('我最近感冒又犯了，头有点疼。', t1.history, 'A1b-自述重激活', { enqueue: () => {} });
  check('用户自述当前状况时，状态被相关性引擎注入 Generator', () => {
    const ids = reactivate.result.stateSelection.selected.map((s) => s.key);
    const detail = `实际注入：${JSON.stringify(ids)}；评分：${JSON.stringify(reactivate.result.stateSelection.scores)}；活跃：${JSON.stringify(stateManager.getStates('live_user').map((s) => s.value))}`;
    assert.ok(ids.includes('recent_illness'), detail);
    return ids.join(', ');
  });

  const t2 = await turn('最近股票跌得厉害，你说我该怎么办？', t1.history, 'A2-换股票话题');
  check('A2 实时链路只调用一次模型', () => {
    assert.equal(t2.result.metrics.llmCalls, 1);
    assert.equal(t2.result.metrics.directorLatencyMs, 0);
    return '1 次';
  });
  check('A2 换话题不会把感冒状态清掉', () => {
    const s = stateManager.getStates('live_user').find((x) => x.key === 'recent_illness');
    assert.ok(s && s.status === 'active', `当前状态：${s?.status ?? '无'}`);
    return '仍为 active';
  });
  check('A2 状态仍保留在 StateManager（换话题不丢失）', () => {
    const s = stateManager.getStates('live_user').find((x) => x.key === 'recent_illness');
    assert.ok(s && s.status === 'active', `当前状态：${s?.status ?? '无'}`);
    return 'active（完整保留）';
  });
  check('A2 相关性筛选后，健康状态不进入 Generator Prompt', () => {
    const userMsg = t2.result.generatorMessages[1].content;
    const start = userMsg.indexOf('## 用户持续状态');
    const end = userMsg.indexOf('## 相关长期记忆');
    const block = userMsg.slice(start, end);
    assert.ok(!/感冒|头疼|身体/.test(block), `状态分区仍有健康信息：${block}`);
    assert.equal(t2.result.stateSelection.selected.length, 0);
    return '状态分区为空，未注入';
  });
  check('A2 完整 Prompt 的历史区也没有旧话题残留', () => {
    const userMsg = t2.result.generatorMessages[1].content;
    const start = userMsg.indexOf('## 近期对话');
    const end = userMsg.indexOf('## 用户最新消息');
    const block = userMsg.slice(start, end < 0 ? userMsg.length : end);
    assert.ok(!/感冒|头疼|身体/.test(block), `历史区仍有旧信息：${block}；筛选结果：${JSON.stringify(t2.result.historySelection)}`);
    return '历史区干净';
  });

  // --- 场景 B：明确康复 ---
  console.log('\n场景 B：明确康复');
  const t3 = await turn('我已经好了，没事了。', t2.history, 'B1-康复');
  check('B1 状态变为 resolved', () => {
    const s = stateManager.getStates('live_user', { status: 'resolved' }).find((x) => x.key === 'recent_illness');
    assert.ok(s, '未找到 resolved 状态');
    return `v${s.version}`;
  });

  // --- 场景 C：纠正（新会话，避免 resolved 干扰） ---
  console.log('\n场景 C：纠正事实');
  const sm2 = createStateManager({ filePath: path.join(tmp, 'states2.json') });
  const director2 = createAsyncDirector({ client, stateManager: sm2, logDir });
  const c1 = await runRealtimeTurn({
    client, data, message: '我感冒了。', history: [], sessionId: 'live_c', userId: 'c_user',
    stateManager: sm2, director: director2, emit, logDir,
  });
  await director2.idle();
  const c2 = await runRealtimeTurn({
    client, data, message: '刚才说错了，不是感冒，是过敏。', history: [{ role: 'user', content: '我感冒了。' }, { role: 'assistant', content: c1.reply }],
    sessionId: 'live_c', userId: 'c_user', stateManager: sm2, director: director2, emit, logDir,
  });
  await director2.idle();
  check('C1 纠正后原状态被撤回', () => {
    const s = sm2.getStates('c_user', { status: 'retracted' }).find((x) => x.key === 'recent_illness');
    assert.ok(s, '未撤回旧状态');
    return 'retracted';
  });
  check('C1 纠正后新事实已建立', () => {
    const all = sm2.getStates('c_user', { status: 'all' });
    const ok = all.some((x) => /allerg|过敏/i.test(`${x.key}${x.value}`));
    assert.ok(ok, `未找到过敏状态：${JSON.stringify(all.map((x) => x.key))}`);
    return all.map((x) => `${x.key}:${x.status}`).join(', ');
  });

  // --- 场景 E：乱序保护（纯状态层，验证导演迟到事件） ---
  console.log('\n场景 E：异步事件乱序');
  const sm3 = createStateManager({ filePath: path.join(tmp, 'states3.json') });
  sm3.apply({ userId: 'e_user', sessionId: 'live_e', turnId: 'turn_011', sequence: 11, eventId: 'e11', candidates: [
    { operation: 'resolve', category: 'physical_condition', key: 'recent_illness', value: '已经好了', confidence: 0.95 },
  ] });
  const late = sm3.apply({ userId: 'e_user', sessionId: 'live_e', turnId: 'turn_010', sequence: 10, eventId: 'e10', candidates: [
    { operation: 'create', category: 'physical_condition', key: 'recent_illness', value: '用户最近感冒了', confidence: 0.96 },
  ] });
  check('E1 迟到第 10 轮被拒绝，最终仍为 resolved', () => {
    assert.equal(late.applied.length, 0);
    assert.equal(sm3.getStates('e_user', { status: 'resolved' })[0].status, 'resolved');
    return 'stale_sequence 已拦截';
  });

  // --- 延迟汇总 ---
  const ttfts = report.turns.map((t) => t.modelTTFTMs).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (ttfts.length) {
    report.ttft = {
      samples: ttfts.length,
      p50: ttfts[Math.floor(ttfts.length * 0.5)],
      p95: ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * 0.95))],
    };
  }
} catch (err) {
  report.fatal = err?.message ?? String(err);
  console.error('\n[中断]', err);
} finally {
  console.log('\n===== 运行汇总 =====');
  console.log(JSON.stringify(report, null, 2));
  const failed = report.checks.filter((c) => !c.ok);
  if (report.fatal || failed.length) {
    console.error(`\n验证未通过：${failed.length} 项失败${report.fatal ? '；运行中断' : ''}`);
    process.exitCode = 1;
  } else {
    console.log(`\n全部 ${report.checks.length} 项验证通过`);
  }
  rmSync(tmp, { recursive: true, force: true });
}
