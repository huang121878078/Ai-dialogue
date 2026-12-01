/**
 * companion-sim.mjs — 长期陪伴模拟器（真实模型，不用预设回复/假记忆）
 *
 * 三方分离：
 * - User Simulator：真实模型扮演普通用户，逐步决定聊什么、何时透露事实；
 * - Companion System：真实 Generator 流式回复 + 真实 Director 异步分析；
 * - Evaluator：独立真实模型调用，只读日志，不修改用户数据。
 *
 * 运行：
 *   SIM_RUNTIME=redis REDIS_URL=redis://127.0.0.1:6379 npm run sim:companion
 *   SIM_RUNTIME=memory npm run sim:companion        # 仅本地联调，非持久化，不能作为真实运行结论
 *
 * 可控时钟：脚本给每轮指定 dayOffset，不真实等待数天；模型与 Director 全部真实调用。
 */

import 'dotenv/config';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModelClient } from '../src/model-client.js';
import { runRealtimeTurn } from '../src/realtime-turn.js';
import { createStateManager } from '../src/state-manager.js';
import { createEpisodicMemory } from '../src/episodic-memory.js';
import { createAsyncDirector } from '../src/async-director.js';
import { createRedisRuntime, createRedisStateManager, createRedisMemoryStore } from '../src/redis-runtime.js';
import { toConversationView } from '../src/learning/store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const RESULTS = path.join(ROOT, 'results');
mkdirSync(RESULTS, { recursive: true });

const runtimeMode = (process.env.SIM_RUNTIME ?? 'memory').trim().toLowerCase();
const userId = process.env.SIM_USER_ID?.trim() || 'test_user_001';
const START = Date.parse('2026-12-01T09:00:00+08:00');

if (!process.env.DEEPSEEK_API_KEY) {
  console.error('缺少 DEEPSEEK_API_KEY');
  process.exit(1);
}
if (runtimeMode === 'memory') {
  console.warn('[警告] SIM_RUNTIME=memory：仅本地非持久化联调，不能作为真实运行结论；真实评测请用 SIM_RUNTIME=redis');
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'));
const persona = readJson(path.join(DATA, 'persona.json'));
const characterCore = readJson(path.join(DATA, 'character', 'character_core.json'));
const characterBeliefs = readJson(path.join(DATA, 'character', 'character_beliefs.json'));
const characterKnowledge = readJson(path.join(DATA, 'character', 'character_knowledge.json'));
const learningState = readJson(path.join(DATA, 'character', 'character_state.json'));
const characterState = Number(learningState.version ?? 0) > 0
  ? toConversationView(learningState, characterBeliefs, characterKnowledge)
  : readJson(path.join(DATA, 'character_state.json'));

/** 全新用户：无任何预设画像（不注入 data/user_profile.json 的阿哲数据） */
const data = {
  persona,
  userProfile: { nickname: null, note: '新用户，尚未建立画像' },
  characterCore, characterState, characterBeliefs, characterKnowledge,
  memories: [],
};

const client = createModelClient({ apiKey: process.env.DEEPSEEK_API_KEY });
let redisRuntime = null;
let stateManager;
let memoryStore;

if (runtimeMode === 'redis') {
  if (!process.env.REDIS_URL?.trim()) {
    console.error('SIM_RUNTIME=redis 必须配置 REDIS_URL');
    process.exit(1);
  }
  redisRuntime = await createRedisRuntime({ url: process.env.REDIS_URL.trim(), staticMemories: [] });
  await redisRuntime.initializeUser(userId, readJson(path.join(DATA, 'user_templates', 'blank_user.json')));
  stateManager = createRedisStateManager(redisRuntime);
  memoryStore = createRedisMemoryStore(redisRuntime);
} else {
  const tmp = path.join(RESULTS, 'sim-runtime');
  mkdirSync(tmp, { recursive: true });
  stateManager = createStateManager({ filePath: path.join(tmp, 'states.json') });
  memoryStore = createEpisodicMemory({ filePath: path.join(tmp, 'memories.jsonl'), staticMemories: [] });
}

const director = createAsyncDirector({
  client, stateManager, memoryStore,
  userStore: redisRuntime, // Redis 模式下把画像/情绪/关系更新写回 Redis
  logDir: RESULTS,
});

/**
 * 用户模拟器：只看自己的私密背景与阶段任务，不接触陪伴系统的记忆/状态。
 * 每轮由真实模型自然地说出下一句话，而不是脚本写死回复。
 */
const USER_BACKGROUND = `
你是一个普通用户，第一次使用一个叫「小满」的 AI 陪伴角色。你的真实背景（AI 不知道，除非你主动说）：
- 你在一家做智能硬件的公司做产品，最近赶版本，常加班。
- 你喜欢独立音乐，尤其万青；会弹一点吉他，但很久没摸。
- 你喜欢科幻小说，尤其特德·姜。
- 你养了一只猫，叫芝麻。
- 你不喜欢被讲大道理。
注意：不要一次性把背景全说出来；按阶段自然透露。回复要像真人聊天，简短、口语化，一到三句话。
`;

/** [dayOffset, 阶段提示] */
const PLAN = [
  [0, '第一次认识小满，打招呼，随便聊聊。'],
  [0, '继续闲聊，说点今天的事，但别主动报户口。'],
  [2, '聊最近工作有点忙，提到赶版本。'],
  [3, '顺口提到自己喜欢听万青。'],
  [7, '说最近有点累，顺手提到自己以前会弹吉他。'],
  [8, '问小满最近在读什么书。'],
  [14, '说自己的猫芝麻最近有点闹。'],
  [14, '纠正前面一个说法：其实现在工作没那么忙了。'],
  [21, '隔了一周多没来，回来打个招呼，看小满记不记得你。'],
  [21, '提起之前聊过的科幻，看看小满是否记得你的偏好。'],
  [30, '说最近换了新的作息，早上跑步。'],
  [30, '结尾：今天先这样，准备睡了。'],
];

async function simulateUser({ stage, history, now }) {
  const messages = [
    { role: 'system', content: `${USER_BACKGROUND}\n当前是第 ${dayOf(now)} 天。本轮你的目标：${stage}\n除非目标要求，不要重复已经说过的事。` },
    ...history.slice(-8).map((h) => ({ role: h.role === 'assistant' ? 'user' : 'assistant', content: h.content })),
    { role: 'user', content: '请输出你这一轮要发给小满的话，只要原话，不要解释。' },
  ];
  const res = await client.chatCompletion({ messages, stage: 'user_simulator', temperature: 0.9 });
  const text = String(res.content ?? '').trim().replace(/^["「]|["」]$/g, '');
  if (!text) throw new Error('用户模拟器返回空消息');
  return text;
}

const dayOf = (now) => Math.round((now - START) / 86_400_000) + 1;

const sessionId = redisRuntime
  ? await redisRuntime.createSession(userId)
  : `sim_${Date.now()}`;

let history = [];
const records = [];
let failures = 0;

for (let i = 0; i < PLAN.length; i++) {
  const [dayOffset, stage] = PLAN[i];
  const now = new Date(START + dayOffset * 86_400_000 + i * 60_000);
  let message;
  try {
    message = await simulateUser({ stage, history, now });
  } catch (err) {
    failures += 1;
    console.error(`[用户模拟失败] ${err?.message ?? err}`);
    break;
  }
  if (redisRuntime) {
    await redisRuntime.appendMessage(userId, sessionId, { role: 'user', content: message, userId });
  }

  let result;
  try {
    result = await runRealtimeTurn({
      client, data, message, history, sessionId, userId,
      stateManager, memoryStore, director, logDir: RESULTS, now,
    });
    await director.idle();
  } catch (err) {
    failures += 1;
    console.error(`[陪伴系统失败] ${err?.message ?? err}`);
    break;
  }

  if (redisRuntime) {
    await redisRuntime.appendMessage(userId, sessionId, { role: 'assistant', content: result.reply, userId, sequence: i + 1 });
  }
  records.push({
    turn: i + 1, day: dayOf(now), stage, message, reply: result.reply,
    statesInjected: result.stateSelection.selected,
    historyInjected: result.historyInjected,
    memoriesInjected: result.memories,
    characterContext: result.characterContext.counts,
    metrics: result.metrics,
  });
  history = [...history, { role: 'user', content: message }, { role: 'assistant', content: result.reply }];
  console.log(`D${dayOf(now)} T${i + 1} 用户：${message}`);
  console.log(`        小满：${result.reply.slice(0, 90).replace(/\n/g, ' / ')}`);
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const logFile = path.join(RESULTS, `companion-sim-${stamp}.jsonl`);
writeFileSync(logFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

// 独立评测器：只读，不写回任何状态
let evaluation = null;
try {
  const transcript = records.map((r) => `D${r.day} 用户：${r.message}\n小满：${r.reply}`).join('\n\n');
  const res = await client.chatCompletion({
    messages: [
      { role: 'system', content: '你是独立评测器。只输出 JSON，不修改任何数据。评估：连续性、主体性、自然度、是否像问卷式索取信息、是否编造用户信息。' },
      { role: 'user', content: `对话记录：\n${transcript}\n\n输出格式：{"continuity":1-5,"agency":1-5,"naturalness":1-5,"questionnaireRisk":1-5,"fabricationRisk":1-5,"notes":"简短"}` },
    ],
    stage: 'evaluator', temperature: 0.2,
  });
  evaluation = res.content;
} catch (err) {
  failures += 1;
  console.error(`[评测器失败] ${err?.message ?? err}`);
}

console.log(`\n运行模式：${runtimeMode}（userId=${userId}）`);
console.log(`日志：${logFile}`);
console.log(`评测：${evaluation ?? '失败'}`);
if (failures) process.exitCode = 1;
if (redisRuntime) await redisRuntime.close();
