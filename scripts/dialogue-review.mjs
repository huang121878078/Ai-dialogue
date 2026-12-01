/**
 * dialogue-review.mjs — 真实 DeepSeek 多轮对话质量评审（S2）
 *
 * 运行：LOG_MODEL_IO=off npm run review:dialogue
 *
 * 产出：
 *  - results/dialogue-review-<timestamp>.jsonl：每轮一行，含用户输入/回复/完整 Generator Prompt/
 *    注入的用户状态与记忆/角色认知/Director 异步结果/延迟指标。
 *  - results/session-*.jsonl：realtime-turn 自身的逐轮日志（同一份内容的运行原始记录）。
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
const RUNTIME = path.join(RESULTS, 'review-runtime');
// 每次评审从干净状态开始，避免上一轮演练的状态污染本轮证据
rmSync(RUNTIME, { recursive: true, force: true });
mkdirSync(RUNTIME, { recursive: true });

const readJson = (p) => JSON.parse(readFileSync(p, 'utf-8'));
const persona = readJson(path.join(DATA, 'persona.json'));
const userProfile = readJson(path.join(DATA, 'user_profile.json'));
const memoriesRaw = readJson(path.join(DATA, 'memories.json'));
const emotion = readJson(path.join(DATA, 'emotion.json'));
const relationship = readJson(path.join(DATA, 'relationship.json'));
const characterCore = readJson(path.join(DATA, 'character', 'character_core.json'));
const characterBeliefs = readJson(path.join(DATA, 'character', 'character_beliefs.json'));
const characterKnowledge = readJson(path.join(DATA, 'character', 'character_knowledge.json'));
const learningState = readJson(path.join(DATA, 'character', 'character_state.json'));
const view = toConversationView(learningState, characterBeliefs, characterKnowledge);
const characterState = Number(learningState.version ?? 0) > 0 ? view : readJson(path.join(DATA, 'character_state.json'));

const data = {
  persona, userProfile, emotion, relationship, characterCore,
  characterState, characterBeliefs, characterKnowledge,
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
  filePath: path.join(RUNTIME, 'episodic-memories.jsonl'),
  staticMemories: data.memories,
});
const directorResults = new Map();
const director = createAsyncDirector({
  client, stateManager, memoryStore, logDir: RESULTS,
  onUpdate: (payload) => directorResults.set(payload.turnId, payload),
});

const SCRIPT = [
  '最近感觉生活挺没意思的。',
  '算了，不说这个了，你觉得科幻电影怎么样？',
  '你为什么喜欢科幻？',
  '可是我觉得科幻电影都挺无聊的。',
  '对了，我前几天感冒了，现在还没完全好。',
  '股票今天跌得我有点烦。',
  '你最近在读什么书？',
  '我改主意了，科幻其实还挺有意思的。',
  '算了，我困了，先这样。',
];

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const reviewFile = path.join(RESULTS, `dialogue-review-${stamp}.jsonl`);
const records = [];
let history = [];

console.log(`模型：${MODEL_CONFIG.model} @ ${MODEL_CONFIG.endpoint}`);
console.log(`评审脚本：${SCRIPT.length} 轮真实对话（thinking 关闭）`);
console.log(`输出：${reviewFile}\n`);

try {
  for (let i = 0; i < SCRIPT.length; i++) {
    const message = SCRIPT[i];
    const result = await runRealtimeTurn({
      client, data, message, history, sessionId: 'dialogue_review', userId: 'review_user',
      stateManager, memoryStore, director, logDir: RESULTS,
    });
    await director.idle();
    const directorResult = directorResults.get(`turn_${String(i + 1).padStart(3, '0')}`) ?? null;

    const record = {
      turn: i + 1,
      timestamp: new Date().toISOString(),
      message,
      reply: result.reply,
      segments: result.segments,
      emote: result.emote,
      snapshot: {
        ...result.snapshot,
        activeStates: result.stateSelection.selected.length,
        totalActiveStates: result.allActiveStates.length,
      },
      activeStates: stateManager.getStates('review_user'),
      statesInjected: result.stateSelection.selected,
      stateSelection: result.stateSelection,
      historySelection: result.historySelection,
      historyInjected: result.historyInjected,
      asksAboutCharacter: result.asksAboutCharacter,
      memoriesInjected: result.memories,
      characterContext: {
        text: result.characterContext.text,
        counts: result.characterContext.counts,
        version: result.characterContext.version,
      },
      generatorMessages: result.generatorMessages,
      directorResult,
      metrics: result.metrics,
    };
    records.push(record);
    writeFileSync(reviewFile, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');

    console.log(`── 第 ${i + 1} 轮 ──────────────────────────────`);
    console.log(`用户：${message}`);
    console.log(`小满：${result.reply}`);
    console.log(
      `［TTFT ${result.metrics.modelTTFTMs}ms · 注入状态 ${record.statesInjected.length}/${record.activeStates.length} · ` +
      `记忆 ${result.memories.length} · 角色认知 ${JSON.stringify(result.characterContext.counts)} · ` +
      `Director ${directorResult ? `${directorResult.latencyMs}ms / ${directorResult.commit.applied.length} 条状态` : '无结果'}］\n`
    );

    history = [
      ...history,
      { role: 'user', content: message },
      { role: 'assistant', content: result.reply },
    ];
  }
  console.log(`评审日志已写入：${reviewFile}`);
} catch (err) {
  console.error('评审中断：', err);
  process.exitCode = 1;
}
