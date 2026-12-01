/**
 * memory-loop.test.js — 记忆写入到下一轮召回的离线集成测试（Mock 模型，不联网）
 * 验证真实链路：Director 产出 memoryCandidate → episodic JSONL 写入 →
 * 下一轮检索 → Generator Prompt 收到该记忆。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runRealtimeTurn } from '../src/realtime-turn.js';
import { createStateManager } from '../src/state-manager.js';
import { createEpisodicMemory } from '../src/episodic-memory.js';
import { createAsyncDirector } from '../src/async-director.js';

const data = { persona: { name: '小满' }, userProfile: { nickname: '阿哲' } };

test('Director 记忆候选经落盘后，在下一轮 Generator Prompt 中可被召回', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'memory-loop-'));
  try {
    const memoryStore = createEpisodicMemory({
      filePath: path.join(dir, 'episodic.jsonl'),
      staticMemories: [],
    });
    const stateManager = createStateManager({ filePath: path.join(dir, 'states.json') });

    const directorClient = {
      async chatCompletion() {
        return {
          content: JSON.stringify({
            stateChanges: [],
            summaryUpdate: null,
            memoryCandidates: [{ content: '用户明确说自己喜欢手冲咖啡', reason: '稳定偏好', confidence: 0.96, evidence: '我喜欢手冲咖啡' }],
            profileUpdates: [],
            emotionUpdate: null,
            relationshipUpdate: null,
          }),
          promptTokens: 50, completionTokens: 20, cachedTokens: 0,
        };
      },
    };
    const director = createAsyncDirector({
      client: directorClient, stateManager, memoryStore, logDir: dir,
    });

    const genCalls = [];
    const genClient = {
      async streamChatCompletion({ messages, onDelta }) {
        genCalls.push(messages);
        onDelta('行，记下了');
        return {
          content: '行，记下了', reasoning: '', promptTokens: 100, completionTokens: 10,
          cachedTokens: 0, usageKnown: true, firstTokenMs: 10, firstContentMs: 10,
        };
      },
    };

    await runRealtimeTurn({
      client: genClient, data, message: '我喜欢手冲咖啡', history: [],
      sessionId: 'loop', userId: 'u1', stateManager, memoryStore, director, logDir: dir,
    });
    await director.idle();

    assert.equal(memoryStore.loadAll().length, 1, 'Director 候选应已落盘');
    assert.equal(memoryStore.loadAll()[0].kind, 'director_candidate');

    const second = await runRealtimeTurn({
      client: genClient, data, message: '手冲咖啡怎么冲比较好', history: [],
      sessionId: 'loop', userId: 'u1', stateManager, memoryStore, director, logDir: dir,
    });
    await director.idle();

    assert.ok(second.memories.some((m) => m.content.includes('手冲咖啡')), '第二轮检索应命中新增记忆');
    const prompt = genCalls[1][1].content;
    assert.ok(prompt.includes('用户明确说自己喜欢手冲咖啡'), 'Generator Prompt 必须收到该记忆');
    assert.ok(prompt.includes('## 相关长期记忆'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('摘要更新也落盘，且相同 eventId 不重复写入', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'memory-loop-'));
  try {
    const store = createEpisodicMemory({ filePath: path.join(dir, 'm.jsonl') });
    const result = store.add({
      userId: 'u1', eventId: 's:t1', turnId: 't1',
      candidates: [], summaryUpdate: '用户最近在聊咖啡和朋友',
    });
    assert.equal(result.added, 1);
    assert.equal(store.loadAll()[0].kind, 'summary_update');
    assert.equal(store.add({ userId: 'u1', eventId: 's:t1', turnId: 't1', candidates: [] }).skipped, 'duplicate');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
