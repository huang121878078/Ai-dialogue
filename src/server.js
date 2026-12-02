/**
 * server.js — 原生 node:http 服务：静态文件 + API（/api/chat SSE、/api/data、/api/reset、/api/memory/reset）
 * 无状态：会话历史由前端维护并随请求传入
 */

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { createModelClient, MODEL_CONFIG } from './model-client.js';
import { runTurn } from './orchestrator.js';
import { createMem0Client } from './mem0-client.js';
import { createCompanionMemClient } from './companionmem-client.js';
import { createNebulaClient } from './nebula-client.js';
import { toConversationView, retrieveKnowledge } from './learning/store.js';
import { createStateManager } from './state-manager.js';
import { createAsyncDirector } from './async-director.js';
import { createEpisodicMemory } from './episodic-memory.js';
import { createRedisRuntime, createRedisStateManager, createRedisMemoryStore } from './redis-runtime.js';
import { startRedisDirectorWorker } from './redis-director-worker.js';
import { resolveUserId } from './identity.js';

/** S 模式（低延迟新架构）的持续状态、情景记忆与异步 Director */
let globalStateManager = null;
let globalMemoryStore = null;
let globalDirector = null;
/** 真实运行模式：redis=Redis 持久化 + 真实模型；local=实验台本地 JSON */
const PERSISTENCE = (process.env.PERSISTENCE ?? 'local').trim().toLowerCase();
let globalRuntime = null;
let globalDirectorWorker = null;

let globalMem0Client = null;
let globalCompanionMemClient = null;
/** Nebula Memory 本地引擎客户端（零依赖四臂召回；MEMORY_SOURCE=nebula 时启用） */
let globalNebulaClient = null;
/** 当前 CompanionMem 生效的 agentId（reset 接口校验用） */
let globalCmAgentId = null;

/**
 * 默认测试设备 ID（写死）：CM_AGENT_ID 未配置时使用。
 * 与生产设备完全隔离的专属记忆库——实验台对话可安全写入（默认开）、蒸馏、召回，
 * 不污染 Yodada 生产记忆；需要接生产数据时在 .env 显式配置 CM_AGENT_ID。
 */
const DEFAULT_TEST_AGENT_ID = 'c8:47:8c:de:ad:01';

import { isModelIoLogEnabled } from './console-logger.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';

/** 请求体大小上限（字节） */
const MAX_BODY_BYTES = 1_000_000;

/** 静态文件 content-type 映射 */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** 启动即校验 API Key（缺失直接报清晰错误退出） */
function assertApiKey() {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error(
      [
        '[启动失败] 缺少 DEEPSEEK_API_KEY。',
        '请复制 .env.example 为 .env，填入 https://platform.deepseek.com 创建的 API Key。',
      ].join('\n')
    );
    process.exit(1);
  }
}

/**
 * 静态数据加载。
 * Redis 真实模式下不加载任何「用户侧」实验数据（画像/记忆/情绪/关系）——
 * 它们必须来自 Redis 中真实互动沉淀；角色侧静态 JSON 与实验模式保持一致。
 */
const EMPTY_USER_DATA = Object.freeze({
  userProfile: { nickname: null, interests: [], note: '新用户，资料尚未建立' },
  memories: [],
  emotion: {},
  relationship: { stage: 'new_acquaintance', familiarity: 0 },
});

async function loadStaticData({ includeUserData = true } = {}) {
  const readJson = async (name) =>
    JSON.parse(await readFile(path.join(DATA_DIR, name), 'utf-8'));
  const [persona, core, characterState] = await Promise.all([
    readJson('persona.json'),
    readJson('character_core.json'),
    readJson('character_state.json'),
  ]);
  const userData = includeUserData
    ? {
        userProfile: await readJson('user_profile.json'),
        memories: (await readJson('memories.json')).memories,
        emotion: await readJson('emotion.json'),
        relationship: await readJson('relationship.json'),
      }
    : EMPTY_USER_DATA;
  const characterCore = core;

  // 角色动态状态来源（E 模式用）：
  //  static（默认）：data/character_state.json —— 手写基线，便于对照组实验
  //  learning      ：data/character/ 下学习系统已提交的状态（version > 0 时生效），
  //                  经 toConversationView 映射（只暴露已审核状态，不含候选研究结果）
  let effectiveCharacterState = characterState;
  let characterKnowledge = { items: [] };
  let characterBeliefs = { beliefs: [] };
  const stateSource = (process.env.CHARACTER_STATE_SOURCE ?? 'static').trim().toLowerCase();
  if (stateSource === 'learning') {
    try {
      const learningState = await readJson('character/character_state.json');
      characterBeliefs = await readJson('character/character_beliefs.json');
      // 角色知识：全量加载（数量小），每轮由 retrieveKnowledge 按话题检索后再注入 Generator
      characterKnowledge = await readJson('character/character_knowledge.json');
      const view = toConversationView(learningState, characterBeliefs, characterKnowledge);
      // 学习系统尚未产生任何演化（version 0）时保持手写基线，避免空状态让 E 模式"失忆"
      if (Number(learningState.version ?? 0) > 0 && view.currentOpinions.length + view.currentInterests.length > 0) {
        effectiveCharacterState = view;
        console.log(
          `[角色状态] 来源=learning（学习系统 v${learningState.version}：兴趣 ${view.currentInterests.length} 项 / 观点 ${view.currentOpinions.length} 条）`
        );
      } else {
        console.log('[角色状态] 来源=learning 但学习系统尚无演化（v0），回落手写基线');
      }
    } catch (err) {
      console.warn(`[角色状态] 读取学习系统状态失败，回落手写基线：${err?.message ?? err}`);
    }
  }

  // S 模式始终需要角色观点（即使 E 模式用 static 角色状态）
  if (!characterBeliefs.beliefs?.length) {
    try {
      characterBeliefs = await readJson('character/character_beliefs.json');
    } catch {
      /* 没有观点库就按空处理 */
    }
  }

  return {
    persona,
    ...userData,
    characterCore,
    characterState: effectiveCharacterState,
    // S 模式 CharacterContextAssembler 用：角色观点 / 角色知识（只暴露已提交内容）
    characterBeliefs,
    // 角色知识库（E 模式运行时按话题检索注入；不含候选/未审核内容）
    characterKnowledge: characterKnowledge.items ?? [],
  };
}

/**
 * 读取请求体（JSON）
 * @param {http.IncomingMessage} req
 * @returns {Promise<object>} 解析后的 JSON；解析失败抛错
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大（上限 1MB）'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 提供静态文件（public/ 下），带路径穿越防护
 * @param {string} urlPath 形如 '/' 或 '/app.js'
 * @returns {Promise<{status: number, body: Buffer, contentType: string}|null>} null 表示 404
 */
async function serveStatic(urlPath) {
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const absolute = path.normalize(path.join(PUBLIC_DIR, relative));
  // 防目录穿越：只允许命中 public/ 内部（含边界目录本身）
  if (absolute !== PUBLIC_DIR && !absolute.startsWith(PUBLIC_DIR + path.sep)) return null;
  const ext = path.extname(absolute).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) return null; // 只提供映射内的类型
  try {
    const info = await stat(absolute);
    if (!info.isFile()) return null;
    const body = await readFile(absolute);
    return { status: 200, body, contentType };
  } catch {
    return null;
  }
}

/** 统一 JSON 响应 */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 处理 POST /api/chat（SSE 流式响应）
 * 事件序列：stage(director) → brief → stage(generator) → delta* → done / error
 */
async function handleChat(req, res, client, data) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const { message, mode, history, includeThinking, enableSearch, sessionId, userId } = body ?? {};
  let realUserId;
  try {
    realUserId = resolveUserId(req, userId, { allowClientUserId: PERSISTENCE !== 'redis' });
  } catch (err) {
    sendJson(res, err.status ?? 401, { error: err.message });
    return;
  }

  let realSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
  let effectiveHistory = Array.isArray(history) ? history : [];
  let persistedSequence;
  if (typeof message !== 'string' || message.trim().length === 0) {
    sendJson(res, 400, { error: 'message 必须为非空字符串' });
    return;
  }
  if (!['A', 'B', 'C', 'D', 'E', 'R', 'S'].includes(mode)) {
    sendJson(res, 400, { error: 'mode 必须为 A/B/C/D/E/R/S 之一' });
    return;
  }
  if (includeThinking !== undefined && typeof includeThinking !== 'boolean') {
    sendJson(res, 400, { error: 'includeThinking 必须为布尔值' });
    return;
  }
  if (enableSearch !== undefined && typeof enableSearch !== 'boolean') {
    sendJson(res, 400, { error: 'enableSearch 必须为布尔值' });
    return;
  }
  if (
    history !== undefined &&
    (!Array.isArray(history) ||
      history.some((h) => !h || typeof h.content !== 'string' || !['user', 'assistant'].includes(h.role)))
  ) {
    sendJson(res, 400, { error: 'history 必须是 {role, content} 数组' });
    return;
  }

  // 尽早建立 SSE：即使 Redis 预处理或模型首 token 较慢，浏览器也能立即收到进度。
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  /** 每条 SSE 消息：event 行 + data 行 */
  const send = (event, payload) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\\ndata: ${JSON.stringify(payload)}\\n\\n`);
    } catch {
      // 连接已断开，忽略写入错误
    }
  };

  // 前端收到该事件后立即显示「整理上下文」，不再出现长时间空白。
  send('stage', { stage: 'context', status: 'start' });

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  // Redis 预处理必须在 SSE 头之后执行；各自独立的读取并行化。
  const preflightStartedAt = Date.now();
  let requestData = data;
  if (PERSISTENCE === 'redis') {
    try {
      if (!globalRuntime) {
        send('error', { message: 'Redis 运行时未初始化', status: 503 });
        res.end();
        return;
      }

      // 用户初始化与会话创建使用不同 Redis key，可以并发执行。
      const [, createdSessionId] = await Promise.all([
        globalRuntime.initializeUser(realUserId),
        globalRuntime.createSession(realUserId, realSessionId ?? undefined),
      ]);
      realSessionId = createdSessionId;

      // 历史、画像、情绪、关系与摘要互不依赖，先并行读取。
      // 当前用户消息必须在 getMessages 之后追加，避免历史中重复出现本轮消息。
      const [stored, profile, emotion, relationship, summary] = await Promise.all([
        globalRuntime.getMessages(realUserId, realSessionId, 40),
        globalRuntime.getProfile(realUserId),
        globalRuntime.getEmotion(realUserId),
        globalRuntime.getRelationship(realUserId),
        globalRuntime.getSummary(realUserId),
      ]);
      effectiveHistory = stored.length ? stored : effectiveHistory;

      // 消息持久化与序号分配也互不依赖，可以并发执行。
      const [, nextSequence] = await Promise.all([
        globalRuntime.appendMessage(realUserId, realSessionId, {
          role: 'user', content: message.trim(), userId: realUserId,
        }),
        globalRuntime.nextSequence(realUserId),
      ]);
      persistedSequence = nextSequence;

      requestData = {
        ...data,
        userProfile: { ...profile, emotion, relationship, summary },
        emotion,
        relationship,
        memories: [],
      };
    } catch (err) {
      send('error', {
        message: err?.message ?? String(err),
        status: /归属校验/.test(err?.message ?? '') ? 403 : 500,
      });
      res.end();
      return;
    }
  }
  const preflightMs = Date.now() - preflightStartedAt;
  send('stage', { stage: 'context', status: 'ready', preflightMs });

  try {
    const turnResult = await runTurn({
      client,
      data: requestData,
      message: message.trim(),
      history: effectiveHistory,
      mode,
      emit: send,
      externalSignal: abortController.signal,
      includeThinking: includeThinking === true,
      enableSearch: enableSearch === true,
      preflightMs,
      // R 模式的路由引擎配置：DECISION_WORKSPACE_ID 配置时用百炼决策模型，否则规则引擎
      decisionConfig:
        mode === 'R'
          ? { workspaceId: process.env.DECISION_WORKSPACE_ID, apiKey: process.env.DEEPSEEK_API_KEY }
          : undefined,
      mem0Client: globalMem0Client,
      companionMemClient: globalCompanionMemClient,
      nebulaClient: globalNebulaClient,
      toolOptions: { iqsApiKey: process.env.IQS_API_KEY },
      stateManager: globalStateManager,
      memoryStore: globalMemoryStore,
      director: globalDirector,
      sessionId: realSessionId ?? (typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : 'session_default'),
      userId: realUserId,
      sequence: persistedSequence,
    });

    if (PERSISTENCE === 'redis' && turnResult?.reply) {
      await globalRuntime.appendMessage(realUserId, realSessionId, {
        role: 'assistant', content: turnResult.reply, userId: realUserId,
        sequence: persistedSequence,
      });
    }
  } catch (err) {
    const msg = err?.name === 'AbortError'
      ? '请求已中断'
      : err?.message ?? String(err);
    send('error', { message: msg });
  } finally {
    if (!res.writableEnded) res.end();
  }
}

/** 主入口：启动服务 */
async function main() {
  assertApiKey();
  const data = await loadStaticData({ includeUserData: PERSISTENCE !== 'redis' });
  const client = createModelClient({ apiKey: process.env.DEEPSEEK_API_KEY });

  if (PERSISTENCE === 'redis') {
    // 真实运行模式：Redis 是唯一的用户运行时存储；本地 JSON 只作为静态角色/知识基线。
    if (!process.env.REDIS_URL?.trim()) {
      console.error('[启动失败] PERSISTENCE=redis 时必须配置 REDIS_URL（例如 redis://127.0.0.1:6379）');
      process.exit(1);
    }
    globalRuntime = await createRedisRuntime({
      url: process.env.REDIS_URL.trim(),
      // 真实模式不注入实验用户的静态记忆；用户记忆只来自 Redis 中真实互动沉淀
      staticMemories: [],
    });
    globalStateManager = createRedisStateManager(globalRuntime);
    globalMemoryStore = createRedisMemoryStore(globalRuntime);
    globalDirector = createAsyncDirector({
      client,
      stateManager: globalStateManager,
      memoryStore: globalMemoryStore,
      // 用户画像 / 情绪 / 关系的真实更新入口（模型只提候选，Redis 负责持久化）
      userStore: globalRuntime,
      // 真实 Director 任务写入 Redis Stream，进程内队列被绕过
      queueAdapter: { enqueue: (event) => globalRuntime.enqueueDirectorTask(event) },
    });
    globalDirectorWorker = startRedisDirectorWorker({ runtime: globalRuntime, director: globalDirector });
    globalDirectorWorker.start();
    console.log(`[运行时] Redis 持久化已启用：${process.env.REDIS_URL.trim()}（key 前缀 ${process.env.REDIS_PREFIX ?? 'ac:'}）`);
    console.log('[运行时] Director 任务队列：Redis Stream（失败保留 PEL，不丢任务）');
  } else {
    // 实验台模式：本地 JSON 持久化状态 + 进程内异步 Director
    const stateFile = process.env.STATE_FILE?.trim() || path.join(DATA_DIR, 'runtime', 'user-states.json');
    globalStateManager = createStateManager({ filePath: stateFile });
    globalMemoryStore = createEpisodicMemory({
      filePath: process.env.EPISODIC_MEMORY_FILE?.trim() || path.join(DATA_DIR, 'runtime', 'episodic-memories.jsonl'),
      staticMemories: data.memories ?? [],
    });
    globalDirector = createAsyncDirector({
      client, stateManager: globalStateManager, memoryStore: globalMemoryStore,
    });
  }

  // Mem0 长记忆客户端（复用 Yodada 的自建 Mem0 服务；未配置三项 env 时为 null → 用静态记忆）
  globalMem0Client = createMem0Client({
    apiUrl: process.env.MEM0_API_URL,
    apiKey: process.env.MEM0_API_KEY,
    agentId: process.env.MEM0_AGENT_ID,
  });
  // CompanionMem 长记忆客户端（Yodada 生产同款服务：recall 分层记忆 + context 分区覆盖
  // 情绪/关系输入 + 轮后 add 异步蒸馏；未配置 CM_API_URL/CM_API_KEY 时为 null。优先级：companionmem > mem0 > static）
  // agentId 缺省时使用写死的默认测试设备（与生产记忆完全隔离，可安全开启写入闭环）
  const cmAgentId = process.env.CM_AGENT_ID?.trim() || DEFAULT_TEST_AGENT_ID;
  globalCmAgentId = cmAgentId;
  // 写入开关：MEMORY_WRITE 显式配置时按配置；否则仅在使用默认测试设备时默认开启
  // （生产 agent 必须显式 MEMORY_WRITE=on 才写，防止污染生产记忆库）
  const memoryWriteConfigured = process.env.MEMORY_WRITE !== undefined;
  const cmWriteEnabled = memoryWriteConfigured
    ? /^(on|1|true)$/i.test(process.env.MEMORY_WRITE)
    : cmAgentId === DEFAULT_TEST_AGENT_ID;
  globalCompanionMemClient = createCompanionMemClient({
    apiUrl: process.env.CM_API_URL,
    apiKey: process.env.CM_API_KEY,
    agentId: cmAgentId,
    writeEnabled: cmWriteEnabled,
  });

  // Nebula Memory（零依赖本地引擎，四臂召回）：MEMORY_SOURCE=nebula 时启用，优先级最高。
  // 与 CompanionMem 是两条路线——本地词法/图扩散 vs 服务端 LLM 蒸馏，用 A/B 比较召回质量与延迟。
  const memorySourcePreference = (process.env.MEMORY_SOURCE ?? '').trim().toLowerCase();
  if (memorySourcePreference === 'nebula') {
    // 领域同义词（可选）：纯词法召回不懂同义/指代，靠这份词典把「猫→芝麻」这类概念补上。
    // 文件格式：[[词, 别名...], ...]，缺失时按纯词法跑（会明显掉点，见 README 的对比数据）
    const synonymsFile =
      process.env.NEBULA_SYNONYMS_FILE?.trim() || path.join(DATA_DIR, 'nebula-synonyms.json');
    let nebulaSynonyms = null;
    try {
      nebulaSynonyms = JSON.parse(await readFile(synonymsFile, 'utf-8'));
    } catch {
      /* 没配就按纯词法跑 */
    }
    globalNebulaClient = await createNebulaClient({
      dir: process.env.NEBULA_DIR?.trim() || path.join(DATA_DIR, 'nebula'),
      k: Number(process.env.NEBULA_TOP_K ?? 6),
      writeEnabled: /^(on|1|true)$/i.test(process.env.NEBULA_WRITE ?? 'on'),
      synonyms: nebulaSynonyms,
    });
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];

    // GET 且非 /api/*：一律按 public/ 下静态文件处理（/ → index.html）
    if (req.method === 'GET' && !urlPath.startsWith('/api/')) {
      const file = await serveStatic(urlPath);
      if (file) {
        res.writeHead(file.status, { 'Content-Type': file.contentType });
        res.end(file.body);
      } else {
        sendJson(res, 404, { error: '未找到资源' });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/data') {

      sendJson(res, 200, data);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/status') {
      // 运行时状态（前端展示当前记忆归属设备等；不暴露任何密钥）
      sendJson(res, 200, {
        memorySource: globalNebulaClient
          ? 'nebula'
          : globalCompanionMemClient
            ? 'companionmem'
            : globalMem0Client
              ? 'mem0'
              : 'static',
        companionMemAgentId: globalCompanionMemClient ? globalCmAgentId : null,
        isDefaultTestAgent: globalCompanionMemClient ? globalCmAgentId === DEFAULT_TEST_AGENT_ID : false,
        memoryWriteEnabled: cmWriteEnabled,
        nebulaDir: globalNebulaClient ? globalNebulaClient.dir : null,
        searchEnabled: Boolean(process.env.IQS_API_KEY),
        persistence: PERSISTENCE,
        redisConfigured: Boolean(process.env.REDIS_URL?.trim()),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/user/init') {
      if (PERSISTENCE !== 'redis') {
        sendJson(res, 400, { error: '仅 Redis 运行模式支持用户初始化' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      try {
        const userId = resolveUserId(req, body?.userId ?? 'test_user_001', { allowClientUserId: false });
        const result = await globalRuntime.initializeUser(userId);
        sendJson(res, 200, { userId, ...result });
      } catch (err) {
        sendJson(res, err.status ?? 401, { error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/history') {
      if (PERSISTENCE !== 'redis') {
        sendJson(res, 400, { error: '仅 Redis 运行模式提供服务端历史' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      let targetUserId;
      try {
        targetUserId = resolveUserId(req, url.searchParams.get('userId'), { allowClientUserId: false });
      } catch (err) {
        sendJson(res, err.status ?? 401, { error: err.message });
        return;
      }
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? 40);
      if (!sessionId) {
        sendJson(res, 400, { error: 'sessionId 必填' });
        return;
      }
      try {
        const messages = await globalRuntime.getMessages(targetUserId, sessionId, limit);
        sendJson(res, 200, { userId: targetUserId, sessionId, messages });
      } catch (err) {
        sendJson(res, /归属校验|不存在/.test(err?.message ?? '') ? 403 : 500, { error: err?.message ?? String(err) });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/states') {
      // S 模式：查看当前持续状态（用于验证 resolve / retract / 乱序保护）
      const url = new URL(req.url ?? '/', 'http://localhost');
      const targetUserId = resolveUserId(req, url.searchParams.get('userId'), { allowClientUserId: PERSISTENCE !== 'redis' });
      const status = url.searchParams.get('status') ?? 'active';
      try {
        // 本地实现同步、Redis 实现异步；Promise.all 两者都兼容
        const [version, states] = await Promise.all([
          globalStateManager.getVersion(targetUserId),
          globalStateManager.getStates(targetUserId, { status }),
        ]);
        sendJson(res, 200, { userId: targetUserId, version, states });
      } catch (err) {
        sendJson(res, 500, { error: err?.message ?? String(err) });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chat') {
      await handleChat(req, res, client, data);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/reset') {
      // 后端无会话状态，重置由前端完成；此处仅返回确认
      sendJson(res, 200, { ok: true, note: '后端无状态，会话重置在前端本地完成' });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/memory/reset') {
      // Nebula 是纯本地目录，无生产库污染风险，直接清空
      if (globalNebulaClient) {
        const result = await globalNebulaClient.reset();
        console.log(`[nebula] 本地记忆已清空（dir=${globalNebulaClient.dir}）`);
        sendJson(res, 200, result);
        return;
      }
      // 清空 CompanionMem 测试设备的全部记忆（测试前重置）。
      // 防误清：只允许作用于默认测试设备——当前配置了其他 agent（如 Yodada 生产设备）时拒绝
      if (!globalCompanionMemClient) {
        sendJson(res, 400, { ok: false, error: '未配置 CompanionMem（CM_API_URL / CM_API_KEY）' });
        return;
      }
      if (globalCmAgentId !== DEFAULT_TEST_AGENT_ID) {
        sendJson(res, 403, {
          ok: false,
          error: `当前 agent（${globalCmAgentId}）不是默认测试设备，拒绝清空——清空生产设备记忆请走 Yodada 侧管理`,
        });
        return;
      }
      const result = await globalCompanionMemClient.clearAll();
      console.log(`[companionmem] 测试记忆重置（agent=${DEFAULT_TEST_AGENT_ID}）：${result.message}`);
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    sendJson(res, 404, { error: '未找到路由' });
  });

  server.listen(PORT, HOST, () => {
    console.log(`陪伴实验台已启动：http://${HOST}:${PORT}`);
    console.log(`模式：A/B（单模型） · C/D/E（双模型 Director→Generator） · R（智能路由） · S（低延迟新架构：单模型流式 + 异步 Director + 持续状态）`);
    console.log(`模型：${MODEL_CONFIG.model} @ ${MODEL_CONFIG.endpoint}（thinking 默认关闭）`);
    console.log(
      process.env.DECISION_WORKSPACE_ID
        ? 'R 模式路由引擎：百炼决策模型（decision-model-preview）'
        : 'R 模式路由引擎：规则引擎（在 .env 配置 DECISION_WORKSPACE_ID 可切换为百炼决策模型）'
    );
    console.log(
      globalNebulaClient
        ? `记忆源：Nebula 本地四臂召回（零依赖，dir=${globalNebulaClient.dir}，词法/激活/图扩散/画像，毫秒级不烧 token）· 写入${/^(on|1|true)$/i.test(process.env.NEBULA_WRITE ?? 'on') ? '已开启' : '关闭'}`
        : globalCompanionMemClient
          ? `记忆源：CompanionMem 实时召回（agent=${process.env.CM_AGENT_ID?.trim() || DEFAULT_TEST_AGENT_ID}${process.env.CM_AGENT_ID?.trim() ? '' : ' · 默认测试设备，与生产隔离'}，L0/L1 分层蒸馏 + context 情绪/关系覆盖）${cmWriteEnabled ? ' · 写入已开启（对话→蒸馏→召回闭环）' : ' · 写入关闭（MEMORY_WRITE=on 开启）'}`
          : globalMem0Client
            ? `记忆源：Mem0 实时检索（agent=${process.env.MEM0_AGENT_ID}，复用 Yodada 记忆服务；配置 CM_API_URL / CM_API_KEY / CM_AGENT_ID 可切换 CompanionMem）`
            : '记忆源：静态 data/memories.json（配置 MEMORY_SOURCE=nebula 用本地引擎，或 CM_* 三项用 CompanionMem）'
    );
    console.log(
      process.env.IQS_API_KEY
        ? '联网搜索：IQS 工具模式（web_search function calling，开启「联网搜索」开关后模型按需调用）'
        : '联网搜索：未配置 IQS_API_KEY（「联网搜索」开关将不挂载 web_search 工具）'
    );
    // 角色认知状态来源（E 模式）：static=手写基线，learning=学习系统已提交状态
    {
      const src = (process.env.CHARACTER_STATE_SOURCE ?? 'static').trim().toLowerCase();
      const interestCount = Array.isArray(data.characterState?.currentInterests)
        ? data.characterState.currentInterests.length
        : 0;
      const opinionCount = Array.isArray(data.characterState?.currentOpinions)
        ? data.characterState.currentOpinions.length
        : 0;
      console.log(
        src === 'learning'
          ? `角色认知状态：来源=learning（学习系统已提交状态：兴趣 ${interestCount} 项 / 观点 ${opinionCount} 条 / 知识 ${Array.isArray(data.characterKnowledge) ? data.characterKnowledge.length : 0} 条）——运行 npm run demo:learning:persist 可产生演化`
          : `角色认知状态：来源=static（手写 data/character_state.json：兴趣 ${interestCount} 项 / 观点 ${opinionCount} 条）；设置 CHARACTER_STATE_SOURCE=learning 可读取学习系统演化结果`
      );
    }
    // 模型 IO 调试日志状态（启动即告知，避免「为什么终端没打印」的困惑）
    console.log(
      isModelIoLogEnabled()
        ? '模型 IO 调试日志：已开启（完整打印每次调用的上下文与返回；设置 LOG_MODEL_IO=off 可关闭，LOG_MAX_CHARS=2000 可截断超长内容）'
        : '模型 IO 调试日志：已关闭（设置 LOG_MODEL_IO=on 可开启）'
    );
  });
}

main().catch((err) => {
  console.error('[启动失败]', err);
  process.exit(1);
});
