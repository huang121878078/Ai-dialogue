/**
 * nebula-client.js — Nebula Memory（yb-zhai/agent-memory）接入层
 *
 * 为什么接它：现有记忆源是 CompanionMem（Yodada 生产同款，服务端 L0/L1 蒸馏，要联网）
 * 与静态 data/memories.json。Nebula 是另一条路线——**零依赖、纯本地、四臂召回**
 * （词法 TF-IDF / FSRS 激活衰减 / 图扩散 2 跳 / 画像），毫秒级、不烧 token。
 * 把它做成与 companionmem-client 同形状的客户端，编排层就能一行切换做 A/B。
 *
 * 引擎位置：vendor/agent-memory（git clone，MIT）
 * 依赖：无（纯 Node.js + JSONL）
 */

import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url)); // experiment/src
/** 引擎可能放在项目根（推荐）或 experiment/ 下，两个位置都认 */
const ENGINE_CANDIDATES = [
  path.resolve(HERE, '../../vendor/agent-memory/memory/index.mjs'), // <repo>/vendor
  path.resolve(HERE, '../vendor/agent-memory/memory/index.mjs'), // experiment/vendor
];

/** 默认返回条数（与 CompanionMem 的 k 对齐，便于同口径比较） */
const DEFAULT_K = 6;

/**
 * 把 Nebula 的召回结果映射为实验台的记忆对象。
 * 与 companionmem-client 的 toMemoryItem 保持同一字段形状，Director 侧无需区分来源。
 * @param {object} hit Nebula recall 的命中项
 * @param {number} index 序号（用于生成稳定的展示 id）
 * @returns {{id: string, content: string, type: string, status: string, importance: number, curated: boolean}}
 */
function toMemoryItem(hit, index) {
  const parts = [];
  if (hit.kind) parts.push(hit.kind);
  if (Number.isFinite(hit.ageDays)) parts.push(`${hit.ageDays} 天前`);
  parts.push(`score ${hit.score}`);
  const suffix = parts.length ? `（${parts.join('；')}）` : '';
  return {
    id: `nb-${String(index + 1).padStart(3, '0')}`,
    content: `【用户的记忆】${String(hit.text ?? '')}${suffix}`,
    // fact/profile 属于「结论型」，episode 属于「原文型」——Director 选择时看的粒度不同
    type: hit.kind === 'episode' ? 'experience' : 'inference',
    status: 'confirmed',
    importance: Number.isFinite(hit.importance) ? hit.importance : 0.5,
    curated: false,
    /** 原始命中（分数拆解、tags、时间），供对比脚本与调试使用 */
    raw: hit,
  };
}

/**
 * 创建 Nebula 记忆客户端
 * @param {{ dir: string, k?: number, writeEnabled?: boolean, logger?: Function }} options
 * @returns {Promise<object|null>} 引擎不可用（未 clone / 初始化失败）时返回 null
 */
export async function createNebulaClient({ dir, k = DEFAULT_K, writeEnabled = true, synonyms = null, logger } = {}) {
  if (!dir) {
    console.warn('[nebula] 未配置 dir，跳过');
    return null;
  }
  const enginePath = ENGINE_CANDIDATES.find((p) => existsSync(p));
  if (!enginePath) {
    console.warn(
      `[nebula] 找不到引擎（已尝试：${ENGINE_CANDIDATES.join(' / ')}）。先执行：\n` +
        '  git clone https://github.com/yb-zhai/agent-memory vendor/agent-memory'
    );
    return null;
  }

  let NebulaMemory;
  try {
    ({ NebulaMemory } = await import(`file://${enginePath.replace(/\\/g, '/')}`));
  } catch (err) {
    console.warn(`[nebula] 引擎加载失败：${err?.message ?? err}`);
    return null;
  }

  const memory = new NebulaMemory({ dir, log: logger });
  try {
    await memory.init();
  } catch (err) {
    console.warn(`[nebula] 初始化失败：${err?.message ?? err}`);
    return null;
  }

  // 领域同义词：纯词法召回不懂「猫 → 芝麻」「游戏 → 塞尔达」，必须靠人给概念组。
  // 这是本地引擎补语义缺口的主要手段（官方文档的 64%→88% 就靠它），所以要能配。
  if (Array.isArray(synonyms) && synonyms.length > 0) {
    try {
      const require = createRequire(import.meta.url);
      const synPath = path.resolve(path.dirname(enginePath), 'synonyms.cjs');
      const syn = require(synPath);
      syn.setUserSynonyms(synonyms);
      const st = syn.stats();
      console.log(`[nebula] 已注入 ${synonyms.length} 组领域同义词（词典共 ${st.concepts} 组 / ${st.keys} 词条）`);
    } catch (err) {
      console.warn(`[nebula] 同义词注入失败：${err?.message ?? err}`);
    }
  }

  return {
    name: 'nebula',
    dir,

    /**
     * 四臂召回
     * @param {string} query 用户消息
     * @param {{ limit?: number }} [options]
     * @returns {Promise<Array<object>>} 与 companionmem-client 同形状的记忆数组
     */
    async recall(query, options = {}) {
      const q = String(query ?? '').trim();
      if (!q) return [];
      try {
        const hits = await memory.recall(q, { limit: options.limit ?? k });
        return (hits ?? []).map(toMemoryItem);
      } catch (err) {
        console.warn(`[nebula] 召回失败：${err?.message ?? err}`);
        return [];
      }
    },

    /**
     * 写入一轮对话（episode，不蒸馏——本地引擎不做 LLM 抽取）
     * @param {string} userMessage
     * @param {string} assistantMessage
     * @returns {Promise<boolean>}
     */
    async add(userMessage, assistantMessage) {
      if (!writeEnabled) return false;
      if (!userMessage && !assistantMessage) return false;
      const text = [
        userMessage ? `用户：${userMessage}` : '',
        assistantMessage ? `助手：${assistantMessage}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      try {
        await memory.remember({ text, kind: 'episode', source: 'experiment-bench' });
        return true;
      } catch (err) {
        console.warn(`[nebula] 写入失败：${err?.message ?? err}`);
        return false;
      }
    },

    /**
     * 直接写入一条事实（供种子脚本 / 对比实验使用）
     * @param {{ text: string, kind?: string, importance?: number, tags?: string[], source?: string }} input
     */
    async remember(input) {
      return memory.remember(input);
    },

    /** 统计（节点数 / 边数 / 体积 / 分层） */
    async stats() {
      try {
        return await memory.stats();
      } catch {
        return null;
      }
    },

    /** 清空整个库（测试设备重置用）——直接删目录，引擎无 deleteAll */
    async reset() {
      try {
        await memory.close();
      } catch {
        /* 忽略 */
      }
      await rm(dir, { recursive: true, force: true });
      return { ok: true, message: 'Nebula 记忆已清空（目录已删除，重启后重建）' };
    },

    async close() {
      try {
        await memory.close();
      } catch {
        /* 忽略 */
      }
    },
  };
}
