/**
 * reflection-engine.js — Reflection Engine（反思引擎）
 *
 * 文档 4.4：反思不是拟人化内心独白，而是可检查的状态评估。本模块输出**候选更新**，
 * 不直接写正式状态（写入由 evolution-evaluator 裁决 + commit-evolution 执行）。
 *
 * 三条独立通道（修正此前实现缺陷——facts 被丢弃）：
 *  1. Claims  → 候选知识（可参与观点分析）
 *  2. Facts   → 候选知识（claim_type=extracted_fact；抽取出的"事实"仍需来源核验，不等于已证实）
 *  3. Unknowns → 未解决问题（回流好奇心队列，可触发自主联想）
 *
 * 观点关系判断（替代原「关键词否定词」二态）：
 *   SUPPORT / CHALLENGE / CONTRADICT / IRRELEVANT / UNCERTAIN
 * 说明：Phase 0 为确定性启发式（关键词重叠 + 极性比较），刻意保持可解释、可单测；
 *       Phase 1 应替换为语义模型判断（对外接口不变，只换实现）。
 */

import { SOURCE_RULES } from './rules.js';

/** 观点关系五态 */
export const RELATION = {
  SUPPORT: 'SUPPORT',
  CHALLENGE: 'CHALLENGE',
  CONTRADICT: 'CONTRADICT',
  IRRELEVANT: 'IRRELEVANT',
  UNCERTAIN: 'UNCERTAIN',
};

/** 观点修订状态（对话侧据此判断"是否真的修正过"） */
export const REVISION_STATUS = {
  UNCHANGED: 'unchanged',
  UNDER_REVIEW: 'under_review',
  REVISED: 'revised',
  UNCERTAIN: 'uncertain',
};

/** 中文停用词（仅用于关键词重叠率计算） */
const STOP_WORDS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和', '与', '就',
  '都', '也', '说', '很', '更', '最', '不', '要', '会', '能', '可以', '一个', '一种', '自己',
  '什么', '怎么', '因为', '所以', '但是', '而且', '如果', '虽然', '而是',
]);

/** 否定/转折词：用于命题极性判断 */
const NEGATIVE_MARKERS = [
  '并不', '不是', '不一定', '未必', '无需', '不必', '不应该', '不能', '不同意',
  '反驳', '质疑', '相反', '其实不', '没有必要', '谈不上', '不能算', '不该',
  // 转折/校正式表达：常在语义上修正原观点（如「只有…才真正成立」）
  '才真正', '才是真正', '只有', '反而', '其实是', '真正的',
];

/** 归一化文本（用于去重） */
function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。！？、；：“”‘’（）()【】\[\]《》<>·—\-…,\.!?;:]/g, '');
}

/** 判断两条 claim 是否重复：归一化相等，或一方包含另一方前 24 字 */
function isDuplicateClaim(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const head = na.slice(0, 24);
  const headB = nb.slice(0, 24);
  return (head.length >= 12 && nb.includes(head)) || (headB.length >= 12 && na.includes(headB));
}

/**
 * 从句子中提取实词（2 字以上，去停用词）。中文无分词器时按「连续汉字串 + 2 字滑窗」近似。
 * @param {string} text
 * @returns {Set<string>}
 */
function extractKeywords(text) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, ' ');
  const words = new Set();
  for (const chunk of s.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk.length <= 4) {
      if (chunk.length >= 2 && !STOP_WORDS.has(chunk)) words.add(chunk);
    }
    for (let i = 0; i + 2 <= chunk.length; i++) {
      const w = chunk.slice(i, i + 2);
      if (!STOP_WORDS.has(w)) words.add(w);
    }
  }
  return words;
}

/**
 * 关键词重叠率：以**观点（belief）关键词为分母**——衡量「新陈述覆盖了原观点的多少核心概念」。
 * 固定分母可避免 claim 越长、滑窗噪声越多、重叠率被稀释（此前用 min(size) 会不稳定）。
 */
function overlapRatio(claimKws, beliefKws) {
  if (claimKws.size === 0 || beliefKws.size === 0) return { ratio: 0, hit: 0 };
  let hit = 0;
  for (const w of beliefKws) if (claimKws.has(w)) hit += 1;
  return { ratio: hit / beliefKws.size, hit };
}

/** 命题极性：是否包含否定/转折表达 */
function polarityOf(text) {
  const t = String(text ?? '');
  return NEGATIVE_MARKERS.some((m) => t.includes(m)) ? 'negative' : 'positive';
}

/**
 * 判断一段新陈述与既有观点的关系（五态）。
 * @param {{text: string, topic?: string, subtopic?: string}} claim
 * @param {{topic: string, statement: string}} belief
 * @returns {{relation: string, reason: string, overlap: number, polarity: {claim: string, belief: string}}}
 */
export function judgeBeliefRelation(claim, belief) {
  const claimText = String(claim?.text ?? '');
  const statement = String(belief?.statement ?? '');

  // 1) 主题过滤
  const sameTopic = claim?.topic === belief?.topic;
  const textMentionsTopic =
    Boolean(belief?.topic) &&
    (claimText.includes(belief.topic) || claimText.includes(belief.topic.slice(0, 2)));
  if (!sameTopic && !textMentionsTopic) {
    return {
      relation: RELATION.IRRELEVANT,
      reason: '主题不同，与现有观点无关',
      overlap: 0,
      polarity: { claim: '-', belief: '-' },
    };
  }

  // 2) 关键词重叠：同领域但不同命题 → IRRELEVANT（不能因为都谈游戏就认为有关）
  const claimKws = extractKeywords(claimText);
  const beliefKws = extractKeywords(statement);
  const { ratio: overlap, hit: sharedKeywords } = overlapRatio(claimKws, beliefKws);
  // 双条件：覆盖率 >= 15%，或至少共享 2 个实词（短句场景覆盖率容易被关键词数量稀释）
  if (overlap < 0.15 && sharedKeywords < 2) {
    return {
      relation: RELATION.IRRELEVANT,
      reason: `同主题但命题关键词重叠仅 ${(overlap * 100).toFixed(0)}%（共同词 ${sharedKeywords} 个），视为无关`,
      overlap,
      polarity: { claim: '-', belief: '-' },
    };
  }

  // 3) 极性比较
  const claimPolarity = polarityOf(claimText);
  const beliefPolarity = polarityOf(statement);
  const polarity = { claim: claimPolarity, belief: beliefPolarity };

  if (claimPolarity === beliefPolarity) {
    return {
      relation: overlap >= 0.3 ? RELATION.SUPPORT : RELATION.UNCERTAIN,
      reason:
        overlap >= 0.3
          ? `极性一致且关键词重叠 ${(overlap * 100).toFixed(0)}%，视为支持`
          : `极性一致但重叠仅 ${(overlap * 100).toFixed(0)}%，无法确定是否支持`,
      overlap,
      polarity,
    };
  }

  if (overlap >= 0.3) {
    return {
      relation: RELATION.CONTRADICT,
      reason: `极性相反且关键词重叠 ${(overlap * 100).toFixed(0)}%，构成直接矛盾`,
      overlap,
      polarity,
    };
  }
  return {
    relation: RELATION.CHALLENGE,
    reason: `极性相反、重叠 ${(overlap * 100).toFixed(0)}%，构成挑战`,
    overlap,
    polarity,
  };
}

/**
 * 反思一次研究结果
 * @param {{
 *   researchResult: object,
 *   characterKnowledge?: {items: Array<object>},
 *   characterBeliefs?: {beliefs: Array<object>},
 *   characterState?: {interests: Array<object>},
 * }} params
 * @returns {{
 *   candidateKnowledge: Array<object>,
 *   candidateInterestEvidence: Array<object>,
 *   candidateBeliefUpdates: Array<object>,
 *   openQuestions: string[],
 *   skipped: Array<{reason: string, detail: string}>,
 *   channels: {claimCount: number, factCount: number, unknownCount: number},
 * }}
 */
export function reflectOnResearch({
  researchResult,
  characterKnowledge = { items: [] },
  characterBeliefs = { beliefs: [] },
  characterState = { interests: [] },
}) {
  const candidateKnowledge = [];
  const candidateBeliefUpdates = [];
  const openQuestions = [];
  const skipped = [];

  const existingItems = characterKnowledge.items ?? [];
  const beliefs = characterBeliefs.beliefs ?? [];
  const defaultTopic = researchResult.topic;
  const defaultSubtopic = researchResult.subtopic;
  const eligible = (reliability) => SOURCE_RULES.knowledgeEligible.includes(reliability);

  /** 统一的候选知识入库（claims 与 facts 共用：去重 + 状态判定） */
  function addCandidate({ text, sourceId, sourceType, reliability, claimType, topic, subtopic }) {
    if (!text || typeof text !== 'string') return null;
    if (sourceType === 'untrusted') {
      skipped.push({ reason: '来源不可信（untrusted），不采信', detail: text.slice(0, 60) });
      return null;
    }
    const t = topic ?? defaultTopic;
    if (existingItems.some((k) => k.topic === t && isDuplicateClaim(k.claim, text))) {
      skipped.push({ reason: '与已有知识重复', detail: text.slice(0, 60) });
      return null;
    }
    if (candidateKnowledge.some((k) => k.topic === t && isDuplicateClaim(k.claim, text))) {
      skipped.push({ reason: '本轮内部重复', detail: text.slice(0, 60) });
      return null;
    }
    const ok = eligible(reliability);
    const item = {
      id: `${researchResult.taskId ?? 'task'}_knowledge_${String(candidateKnowledge.length + 1).padStart(3, '0')}`,
      topic: t,
      subtopic: subtopic ?? defaultSubtopic,
      claim: text,
      // claim（来源主张/解释）与 fact（抽取式陈述）分开标注——两者都不是"已证实事实"
      claim_type: claimType,
      source_ids: [sourceId],
      confidence: reliability === 'high' ? 0.8 : reliability === 'medium' ? 0.6 : 0.35,
      status: ok ? 'active' : 'uncertain',
      lowQuality: !ok,
      created_at: researchResult.finishedAt ?? new Date().toISOString(),
      expires_at: null,
    };
    candidateKnowledge.push(item);
    return item;
  }

  // ============ 通道 1：Claims（来源主张，参与观点分析） ============
  for (const claim of researchResult.claims ?? []) {
    const item = addCandidate({
      text: claim.text,
      sourceId: claim.sourceId,
      sourceType: claim.sourceType,
      reliability: claim.reliability,
      claimType: claim.sourceType === 'primary' ? 'primary_source_statement' : 'interpretation',
      topic: claim.topic,
      subtopic: claim.subtopic,
    });
    if (!item) continue;

    for (const belief of beliefs) {
      if (belief.status !== 'active') continue;
      const judged = judgeBeliefRelation(
        { text: claim.text, topic: item.topic, subtopic: item.subtopic },
        belief
      );
      if (judged.relation === RELATION.IRRELEVANT) continue;

      const reliable = SOURCE_RULES.beliefEligible.includes(claim.reliability);
      candidateBeliefUpdates.push({
        beliefId: belief.id,
        beliefTopic: belief.topic,
        beliefType: belief.type,
        relation: judged.relation,
        relationReason: judged.reason,
        direction: judged.relation === RELATION.SUPPORT ? 'support' : 'challenge',
        proposedStatement: null, // Phase 0 不自动改写措辞；需人工/模型提供新表述后才置 revised
        reason: judged.reason,
        evidenceIds: [item.id],
        sourceReliability: claim.reliability,
        requiresHumanReview: belief.type !== 'interpretation',
        lowReliability: !reliable,
      });

      if (!reliable) {
        skipped.push({
          reason: `来源可靠性 ${claim.reliability} 不满足观点更新门槛（已生成建议供 evaluator 拒绝审计）`,
          detail: claim.text.slice(0, 60),
        });
      }
    }
  }

  // ============ 通道 2：Facts（抽取式陈述，仍需来源核验） ============
  const factSourceMeta = new Map((researchResult.sources ?? []).map((s) => [s.id, s]));
  for (const fact of researchResult.facts ?? []) {
    const text = typeof fact === 'string' ? fact : fact.text;
    const sourceId =
      typeof fact === 'string' ? researchResult.sources?.[0]?.id ?? 'unknown' : fact.sourceId;
    const meta = factSourceMeta.get(sourceId);
    if (!meta) {
      skipped.push({ reason: '事实陈述缺少来源元信息，不能入库', detail: String(text ?? '').slice(0, 60) });
      continue;
    }
    addCandidate({
      text,
      sourceId,
      sourceType: meta.source_type,
      reliability: meta.reliability,
      claimType: 'extracted_fact',
      topic: meta.topic ?? defaultTopic,
      subtopic: meta.subtopic ?? defaultSubtopic,
    });
  }

  // ============ 通道 3：Unknowns（未解决问题 → 触发自主联想） ============
  for (const u of researchResult.unknowns ?? []) {
    const text = typeof u === 'string' ? u : u.text;
    if (typeof text === 'string' && text.trim().length > 0) openQuestions.push(text.trim());
  }

  // ============ 兴趣证据（质量分：防「重复读同样资料刷兴趣」） ============
  const uniqueSourceCount = new Set((researchResult.sources ?? []).map((s) => s.id)).size;
  const newKnowledgeCount = candidateKnowledge.filter((k) => !k.lowQuality).length;
  // 质量 = 来源多样性 50% + 是否带来新知识 50%
  const quality = Math.min(
    1,
    0.5 * Math.min(1, uniqueSourceCount / 2) + 0.5 * (newKnowledgeCount > 0 ? 1 : 0)
  );
  const candidateInterestEvidence = [];
  if (uniqueSourceCount > 0) {
    candidateInterestEvidence.push({
      topic: defaultTopic,
      subtopic: defaultSubtopic,
      taskId: researchResult.taskId,
      sourceIds: [...new Set((researchResult.sources ?? []).map((s) => s.id))],
      uniqueSourceCount,
      newKnowledgeCount,
      quality: Math.round(quality * 1000) / 1000,
      observedAt: researchResult.finishedAt ?? new Date().toISOString(),
    });
  }

  // ============ 被拦截来源留痕 ============
  for (const b of researchResult.blockedSources ?? []) {
    skipped.push({ reason: '来源被注入检测拦截', detail: `${b.id}：${b.blockReason}` });
  }

  return {
    candidateKnowledge,
    candidateInterestEvidence,
    candidateBeliefUpdates,
    openQuestions,
    skipped,
    channels: {
      claimCount: (researchResult.claims ?? []).length,
      factCount: (researchResult.facts ?? []).length,
      unknownCount: (researchResult.unknowns ?? []).length,
    },
  };
}
