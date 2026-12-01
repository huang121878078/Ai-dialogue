/**
 * commit-evolution.js — 版本化提交与回滚
 *
 * 文档 5.8 / 9.4：每次正式演化都必须有变更记录并可回滚。
 *
 * 存储策略（修正「每版全量快照导致 history 膨胀」）：
 *  - 平时只记录 **diff + 本次变更的完整 payload**（payload 很小，可重放）
 *  - 每 SNAPSHOT_INTERVAL 个版本保存一次完整快照（含 v0 基线快照）
 *  - 回滚：从「<= 目标版本的最近快照」出发，重放其后的 diff 到目标版本
 *
 * 版本语义（修正「rollback 让 version 回退，与单调递增矛盾」）：
 *  - revision：操作序号，**永远递增**（含 rollback）
 *  - activeSnapshotVersion：当前生效的认知版本，回滚时会回退
 *  - version：= activeSnapshotVersion（兼容旧字段）
 */

import { clone } from './store.js';

/** 每 N 个认知版本保存一次完整快照 */
const SNAPSHOT_INTERVAL = 5;

let seq = 0;
function nextEntryId(now) {
  seq += 1;
  const ts = String(now).replace(/[-:.TZ]/g, '').slice(0, 14);
  return `evo_${ts}_${String(seq).padStart(3, '0')}`;
}

/** 兼容旧历史结构：补齐 revision / activeSnapshotVersion / snapshots */
function normalizeHistory(history) {
  const h = clone(history ?? { entries: [] });
  h.entries = Array.isArray(h.entries) ? h.entries : [];
  if (!Number.isFinite(h.revision)) {
    h.revision = h.entries.length;
  }
  if (!Number.isFinite(h.activeSnapshotVersion)) {
    h.activeSnapshotVersion = Number.isFinite(h.version) ? h.version : 0;
  }
  h.version = h.activeSnapshotVersion;
  if (!h.snapshots || typeof h.snapshots !== 'object') h.snapshots = {};
  // 迁移旧格式（每版全量快照）：beforeSnapshot/afterSnapshot → snapshots[版本]
  for (const e of h.entries) {
    if (e.beforeSnapshot && Number.isFinite(Number(e.versionBefore)) && !h.snapshots[String(e.versionBefore)]) {
      h.snapshots[String(e.versionBefore)] = e.beforeSnapshot;
    }
    if (e.afterSnapshot && Number.isFinite(Number(e.versionAfter)) && !h.snapshots[String(e.versionAfter)]) {
      h.snapshots[String(e.versionAfter)] = e.afterSnapshot;
    }
  }
  return h;
}

/** 取快照（键为字符串版本号） */
function snapshotOf(version) {
  return { version: String(version) };
}

/**
 * 应用一条 diff（含 payload 重放），作用于传入的 state/knowledge/beliefs（原地修改）
 * @param {{state: object, knowledge: object, beliefs: object}} target
 * @param {object} entry 历史条目
 */
function applyEntry(target, entry) {
  const payload = entry.payload ?? {};

  // 知识：按 id 去重后追加
  for (const item of payload.knowledgeAdded ?? []) {
    if (!item?.id) continue;
    if (!(target.knowledge.items ?? []).some((k) => k.id === item.id)) {
      target.knowledge.items.push(clone(item));
    }
  }

  // 候选兴趣区：恢复该版本的状态
  if (Array.isArray(payload.pendingInterests)) {
    target.state.pendingInterests = clone(payload.pendingInterests);
  }

  // 新领域兴趣：追加（去重）
  for (const ni of payload.newInterests ?? []) {
    if (!ni?.id) continue;
    if (!(target.state.interests ?? []).some((i) => i.id === ni.id)) {
      target.state.interests.push(clone(ni));
    }
  }

  // 兴趣：按 id 更新 status / evidenceLog / confidence
  for (const upd of payload.interestUpdates ?? []) {
    const interest = (target.state.interests ?? []).find((i) => i.id === upd.id);
    if (!interest) continue;
    if (upd.status) interest.status = upd.status;
    if (upd.evidenceLog) {
      interest.evidenceLog = clone(upd.evidenceLog);
      interest.evidence_ids = upd.evidenceLog.flatMap((e) => e.sourceIds ?? []);
      const times = upd.evidenceLog.map((e) => e.at).filter(Boolean).sort();
      if (times.length > 0) {
        interest.first_observed_at = interest.first_observed_at ?? times[0];
        interest.last_reinforced_at = times[times.length - 1];
      }
    }
    if (Number.isFinite(upd.confidence)) interest.confidence = upd.confidence;
  }

  // 观点：登记证据 + revision_status
  for (const upd of payload.beliefUpdates ?? []) {
    const belief = (target.beliefs.beliefs ?? []).find((b) => b.id === upd.beliefId);
    if (!belief) continue;
    if (upd.proposedStatement && upd.revisionStatus === 'revised') {
      belief.statement = upd.proposedStatement;
    }
    if (upd.direction === 'challenge') {
      belief.counter_evidence_ids = [...new Set([...(belief.counter_evidence_ids ?? []), ...upd.evidenceIds])];
    } else {
      belief.supporting_evidence_ids = [...new Set([...(belief.supporting_evidence_ids ?? []), ...upd.evidenceIds])];
    }
    if (upd.revisionStatus) belief.revision_status = upd.revisionStatus;
    belief.revision_history = belief.revision_history ?? [];
    belief.revision_history.push({
      at: entry.at,
      relation: upd.relation ?? upd.direction,
      evidenceIds: upd.evidenceIds,
      reason: upd.reason,
      statementChanged: Boolean(upd.proposedStatement) && upd.revisionStatus === 'revised',
    });
  }

  // 版本与时间
  const v = Number(entry.versionAfter ?? target.state.version);
  if (Number.isFinite(v)) {
    target.state.version = v;
    target.knowledge.version = v;
    target.beliefs.version = v;
  }
  target.state.last_updated_at = entry.at ?? target.state.last_updated_at;
}

/**
 * 应用一次已批准的演化，产出新版本（纯函数，不写盘）
 * @param {{
 *   evaluation: object,
 *   currentState: object,
 *   currentKnowledge: object,
 *   currentBeliefs: object,
 *   history: object,
 *   reason?: string,
 *   evidenceIds?: string[],
 *   now?: string,
 * }} params
 * @returns {{state: object, knowledge: object, beliefs: object, history: object, entry: object, diff: Array<object>}}
 */
export function commitEvolution({
  evaluation,
  currentState,
  currentKnowledge,
  currentBeliefs,
  history,
  reason = '',
  evidenceIds = [],
  now = new Date().toISOString(),
}) {
  const h = normalizeHistory(history);
  const before = {
    state: clone(currentState),
    knowledge: clone(currentKnowledge),
    beliefs: clone(currentBeliefs),
  };

  const state = clone(currentState);
  const knowledge = clone(currentKnowledge);
  const beliefs = clone(currentBeliefs);
  const diff = [];

  // ---------- 知识入库 ----------
  const existingIds = new Set((knowledge.items ?? []).map((i) => i.id));
  const knowledgeAdded = [];
  for (const item of evaluation?.approved?.knowledge ?? []) {
    if (!item || !item.id || existingIds.has(item.id)) continue;
    knowledge.items.push(item);
    existingIds.add(item.id);
    knowledgeAdded.push(clone(item));
    diff.push({ type: 'knowledge', op: 'add', id: item.id, topic: item.topic, claim: item.claim });
  }

  // ---------- 新领域兴趣（自主联想产生） ----------
  const newInterests = [];
  for (const ni of evaluation?.approved?.newInterests ?? []) {
    if (!ni?.id) continue;
    if ((state.interests ?? []).some((i) => i.id === ni.id || i.topic === ni.topic)) continue;
    state.interests.push(ni);
    newInterests.push(clone(ni));
    diff.push({ type: 'interest', op: 'create', id: ni.id, topic: ni.topic, status: ni.status });
  }

  // ---------- 兴趣状态 ----------
  const interestUpdates = [];
  for (const upd of evaluation?.approved?.interestUpdates ?? []) {
    const interest = (state.interests ?? []).find((i) => i.id === upd.id);
    if (!interest) continue;
    const prevStatus = interest.status;
    const prevConfidence = interest.confidence ?? 0;
    if (upd.status && upd.status !== interest.status) {
      interest.status = upd.status;
      diff.push({ type: 'interest', op: 'status', id: interest.id, before: prevStatus, after: upd.status });
    }
    if (upd.evidenceLog) {
      interest.evidenceLog = upd.evidenceLog;
      interest.evidence_ids = upd.evidenceLog.flatMap((e) => e.sourceIds ?? []);
      if (upd.evidenceLog.length > 0) {
        const times = upd.evidenceLog.map((e) => e.at).filter(Boolean).sort();
        interest.first_observed_at = interest.first_observed_at ?? times[0] ?? null;
        interest.last_reinforced_at = times[times.length - 1] ?? interest.last_reinforced_at;
      }
    }
    if (Number.isFinite(upd.confidence) && upd.confidence !== prevConfidence) {
      interest.confidence = upd.confidence;
      diff.push({ type: 'interest', op: 'confidence', id: interest.id, before: prevConfidence, after: upd.confidence });
    }
    interestUpdates.push(clone(upd));
  }

  // ---------- 观点证据 / 修订状态 ----------
  const beliefUpdates = [];
  for (const upd of evaluation?.approved?.beliefUpdates ?? []) {
    const belief = (beliefs.beliefs ?? []).find((b) => b.id === upd.beliefId);
    if (!belief) continue;
    if (upd.proposedStatement && upd.revisionStatus === 'revised') {
      belief.statement = upd.proposedStatement;
    }
    if (upd.direction === 'challenge') {
      belief.counter_evidence_ids = [...new Set([...(belief.counter_evidence_ids ?? []), ...upd.evidenceIds])];
    } else {
      belief.supporting_evidence_ids = [...new Set([...(belief.supporting_evidence_ids ?? []), ...upd.evidenceIds])];
    }
    belief.revision_status = upd.revisionStatus ?? belief.revision_status ?? 'unchanged';
    belief.revision_history = belief.revision_history ?? [];
    belief.revision_history.push({
      at: now,
      relation: upd.relation ?? upd.direction,
      evidenceIds: upd.evidenceIds,
      reason: upd.reason,
      statementChanged: Boolean(upd.proposedStatement) && upd.revisionStatus === 'revised',
    });
    beliefUpdates.push(clone({ ...upd }));
    diff.push({
      type: 'belief',
      op: 'evidence',
      id: belief.id,
      relation: upd.relation ?? upd.direction,
      revisionStatus: belief.revision_status,
      evidenceIds: upd.evidenceIds,
    });
  }

  // 候选兴趣区（未达标但需持续累积证据的新领域）——必须落库，否则跨轮证据丢失、
  // 新领域永远达不到门槛（审查指出的「新领域发现」缺口）
  if (Array.isArray(evaluation?.approved?.pendingInterests)) {
    state.pendingInterests = clone(evaluation.approved.pendingInterests);
    diff.push({
      type: 'pending_interest',
      op: 'sync',
      topics: state.pendingInterests.map((p) => p.topic),
    });
  }

  // ---------- 版本推进 ----------
  const versionBefore = Number(currentState.version ?? 0);
  const versionAfter = versionBefore + 1;
  state.version = versionAfter;
  state.last_updated_at = now;
  knowledge.version = versionAfter;
  beliefs.version = versionAfter;

  const revision = (h.revision ?? 0) + 1;
  const entry = {
    id: nextEntryId(now),
    at: now,
    revision,
    versionBefore,
    versionAfter,
    verdict: evaluation?.verdict ?? 'approve',
    reason: reason || '研究学习闭环：候选更新通过评估',
    evidenceIds: [...new Set(evidenceIds)],
    decisions: evaluation?.decisions ?? [],
    diff,
    // 完整 payload：使「快照 + 重放 diff」可行（比重放语义推理小得多）
    payload: { knowledgeAdded, newInterests, interestUpdates, beliefUpdates, pendingInterests: clone(state.pendingInterests ?? []) },
  };

  // 快照：v0 基线 + 每 SNAPSHOT_INTERVAL 版一次
  if (!h.snapshots['0'] && versionBefore === 0) {
    h.snapshots['0'] = clone(before);
  }
  if (versionAfter % SNAPSHOT_INTERVAL === 0) {
    h.snapshots[String(versionAfter)] = {
      state: clone(state),
      knowledge: clone(knowledge),
      beliefs: clone(beliefs),
    };
    entry.snapshotAt = versionAfter;
  }

  h.entries.push(entry);
  h.revision = revision;
  h.activeSnapshotVersion = versionAfter;
  h.version = versionAfter;

  return { state, knowledge, beliefs, history: h, entry, diff };
}

/**
 * 回滚到指定版本：从最近快照重放 diff，追加 rollback 记录（不删除历史）
 * @param {{history: object, targetVersion: number, now?: string}} params
 */
export function rollbackEvolution({ history, targetVersion, now = new Date().toISOString() }) {
  const h = normalizeHistory(history);
  const target = Number(targetVersion);
  if (!Number.isFinite(target) || target < 0) {
    throw new Error(`无效的目标版本：${targetVersion}`);
  }

  // 找到 <= target 的最近快照
  const snapKeys = Object.keys(h.snapshots)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n) && n <= target)
    .sort((a, b) => b - a);
  if (snapKeys.length === 0) {
    throw new Error(`找不到版本 ${target} 的可用快照（需要 v0 基线快照），无法回滚`);
  }
  const baseVersion = snapKeys[0];
  const snap = h.snapshots[String(baseVersion)];
  const restored = {
    state: clone(snap.state),
    knowledge: clone(snap.knowledge),
    beliefs: clone(snap.beliefs),
  };

  // 重放 baseVersion → target 之间的提交（按 versionAfter 升序）
  const toReplay = h.entries
    .filter(
      (e) =>
        e.type !== 'rollback' &&
        Number(e.versionAfter) > baseVersion &&
        Number(e.versionAfter) <= target
    )
    .sort((a, b) => Number(a.versionAfter) - Number(b.versionAfter));
  for (const e of toReplay) applyEntry(restored, e);

  const currentVersion = Number(h.activeSnapshotVersion ?? 0);
  const revision = (h.revision ?? 0) + 1;
  const entry = {
    id: nextEntryId(now),
    at: now,
    type: 'rollback',
    revision,
    versionBefore: currentVersion,
    versionAfter: target,
    reason: `回滚到版本 ${target}（基于快照 v${baseVersion} + 重放 ${toReplay.length} 条 diff）`,
    diff: [{ type: 'rollback', op: 'restore', fromVersion: currentVersion, toVersion: target, baseSnapshot: baseVersion }],
    payload: {},
  };
  h.entries.push(entry);
  h.revision = revision;
  h.activeSnapshotVersion = target;
  h.version = target;

  return { ...restored, history: h, entry };
}
