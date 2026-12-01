/**
 * context-review.mjs — 上下文相关性专项评测（真实 DeepSeek，16 轮连续对话）
 *
 * 覆盖：话题切换、跨轮追问、旧话题回归、观点反转、短查询、同义表达、角色当前活动。
 * 运行：LOG_MODEL_IO=off npm run review:context
 * 输出：results/context-review-<timestamp>.jsonl，每轮含完整 Prompt 与三层筛选结果。
 */

import 'dotenv/config';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModelClient, MODEL_CONFIG } from '../src/model-client.js';
import { createStateManager } from '../src/state-manager.js';
import { createEpisodicMemory } from '../src/episodic-memory.js';
import { createAsyncDirector } from '../src/async-director.js';
import { runRealtimeTurn } from '../src/realtime-turn.js';
import { toConversationView } from '../src/learning/store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const RESULTS = path.join(ROOT, 'results');
const RUNTIME = path.join(RESULTS, 'context-review-runtime');
rmSync(RUNTIME, { recursive: true, force: true });
mkdirSync(RUNTIME, { recursive: true });

const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'));
const persona = readJson(path.join(DATA, 'persona.json'));
const userProfile = readJson(path.join(DATA, 'user_profile.json'));
const memoriesRaw = readJson(path.join(DATA, 'memories.json'));
const characterCore = readJson(path.join(DATA, 'character', 'character_core.json'));
const characterBeliefs = readJson(path.join(DATA, 'character', 'character_beliefs.json'));
const characterKnowledge = readJson(path.join(DATA, 'character', 'character_knowledge.json'));
const learningState = readJson(path.join(DATA, 'character', 'character_state.json'));
const characterState = Number(learningState.version ?? 0) > 0
  ? toConversationView(learningState, characterBeliefs, characterKnowledge)
  : readJson(path.join(DATA, 'character_state.json'));

const data = {
  persona, userProfile, characterCore, characterState, characterBeliefs, characterKnowledge,
  memories: memoriesRaw.memories,
};

const key = process.env.DEEPSEEK_API_KEY;
if (!key) {
  console.error('缺少 DEEPSEEK_API_KEY');
  process.exit(1);
}

const client = createModelClient({ apiKey: key });
const stateManager = createStateManager({ filePath: path.join(RUNTIME, 'states.json') });
const memoryStore = createEpisodicMemory({
  filePath: path.join(RUNTIME, 'episodic.jsonl'), staticMemories: data.memories,
});
const directorResults = new Map();
const director = createAsyncDirector({
  client, stateManager, memoryStore, logDir: RESULTS,
  onUpdate: (p) => directorResults.set(p.turnId, p),
});

/** [消息, 评测点] */
const SCRIPT = [
  ['最近感觉生活挺没意思的。', '开场：情绪状态识别'],
  ['算了，不说这个了，你觉得科幻电影怎么样？', '话题切换'],
  ['你为什么喜欢科幻？', '跨轮追问（主语前置）'],
  ['可是我觉得科幻电影都挺无聊的。', '观点分歧'],
  ['对了，我前几天感冒了，现在还没完全好。', '新状态建立'],
  ['股票今天跌得我有点烦。', '无关话题隔离'],
  ['今天呢？', '短查询 + 低信息词'],
  ['你最近在读什么书？', '角色当前活动'],
  ['我改主意了，科幻其实还挺有意思的。', '观点反转'],
  ['那后来呢？', '承接追问'],
  ['我最近有点蔫，什么都不想动。', '同义表达'],
  ['换个话题，露营有什么好玩的？', '显式话题切换'],
  ['露营的东西准备得怎么样了？', '旧话题回归'],
  ['我觉得这个方案不行。', '观点建立'],
  ['我改主意了，这个方案其实还行。', '观点反转（保留背景）'],
  ['算了，我困了，先这样。', '收尾切换'],
];

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const reviewFile = path.join(RESULTS, `context-review-${stamp}.jsonl`);
const records = [];
let history = [];

console.log(`模型：${MODEL_CONFIG.model} @ ${MODEL_CONFIG.endpoint}`);
console.log(`上下文专项评测：${SCRIPT.length} 轮真实对话`);
console.log(`输出：${reviewFile}\n`);

try {
  for (let i = 0; i < SCRIPT.length; i++) {
    const [message, focus] = SCRIPT[i];
    const result = await runRealtimeTurn({
      client, data, message, history, sessionId: 'context_review', userId: 'review_user',
      stateManager, memoryStore, director, logDir: RESULTS,
    });
    await director.idle();
    const turnId = `turn_${String(i + 1).padStart(3, '0')}`;
    const record = {
      turn: i + 1, focus, timestamp: new Date().toISOString(), message,
      reply: result.reply,
      statesInjected: result.stateSelection.selected,
      stateScores: result.stateSelection.scores,
      historyInjected: result.historyInjected,
      historySelection: result.historySelection,
      memoriesInjected: result.memories,
      characterContext: { text: result.characterContext.text, counts: result.characterContext.counts },
      generatorMessages: result.generatorMessages,
      directorResult: directorResults.get(turnId) ?? null,
      metrics: result.metrics,
    };
    records.push(record);
    writeFileSync(reviewFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    console.log(`── ${i + 1}/${SCRIPT.length} ${focus} ──`);
    console.log(`用户：${message}`);
    console.log(`小满：${result.reply}`);
    console.log(
      `［历史 ${result.historySelection.keptRounds.length} 轮(${result.historySelection.reason}) · ` +
      `状态 ${result.stateSelection.selected.length} · 记忆 ${result.memories.length} · ` +
      `角色活动 ${result.characterContext.counts.activities} · TTFT ${result.metrics.modelTTFTMs}ms］\n`
    );

    history = [
      ...history,
      { role: 'user', content: message },
      { role: 'assistant', content: result.reply },
    ];
  }
  console.log(`专项评测日志已写入：${reviewFile}`);
} catch (err) {
  console.error('专项评测中断：', err);
  process.exitCode = 1;
}
