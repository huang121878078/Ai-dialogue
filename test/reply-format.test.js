/**
 * reply-format.test.js — 回复形态（分段 + 情绪节拍）的回归测试
 *
 * 关键约束：流式阶段用户看到的文字必须干净（控制标记被吞掉），
 * 且标记被拆成多个 chunk 到达时也不能漏出来。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createControlStripper, parseReplyControl, splitSegments, EMOTES } from '../src/reply-format.js';

/** 把若干 chunk 依次喂给过滤器，返回用户实际看到的文本 */
function collect(chunks) {
  let out = '';
  const s = createControlStripper((t) => {
    out += t;
  });
  for (const c of chunks) s.push(c);
  s.flush();
  return out;
}

// ---------- 流式过滤 ----------

test('完整控制标记被吞掉，正文不受影响', () => {
  const out = collect(['馄饨好啊，暖胃。\n\n趁热吃吧。\n<<emote:happy>>']);
  assert.equal(out.trim(), '馄饨好啊，暖胃。\n\n趁热吃吧。');
});

test('标记被拆成多个 chunk 也不漏（逐字符喂）', () => {
  const raw = '行吧。\n<<emote:playful>>';
  const out = collect(raw.split(''));
  assert.equal(out.trim(), '行吧。');
});

test('正文中的单个 < 不会被吞', () => {
  const out = collect(['3<5 对吧', '？']);
  assert.equal(out, '3<5 对吧？');
});

test('未闭合的 << 超过长度上限后原样放行（不卡住正文）', () => {
  const long = `<<${'x'.repeat(240)}`;
  const out = collect([long]);
  assert.ok(out.length > 200, '超长未闭合片段应被放行');
});

test('没有标记时正文逐块透传', () => {
  const out = collect(['你', '好', '呀']);
  assert.equal(out, '你好呀');
});

// ---------- 解析 ----------

test('解析出 emote 并剥掉标记', () => {
  const r = parseReplyControl('馄饨好啊。\n\n趁热。\n<<emote:happy>>');
  assert.equal(r.emote, 'happy');
  assert.equal(r.text, '馄饨好啊。\n\n趁热。');
});

test('全角冒号 / 空格 / 大小写都能识别', () => {
  assert.equal(parseReplyControl('好。\n<< EMOTE ： Shy >>').emote, 'shy');
});

test('单尖括号的标记也能剥掉（模型实测会写 <emote:playful>）', () => {
  const r = parseReplyControl('馄饨皮薄。\n<emote:playful>');
  assert.equal(r.emote, 'playful');
  assert.equal(r.text, '馄饨皮薄。');
});

test('单尖括号标记在流式里也不会漏出来', () => {
  const out = collect('馄饨皮薄。\n<emote:playful>'.split(''));
  assert.equal(out.trim(), '馄饨皮薄。');
});

test('自造的情绪名不映射（宁可没有）', () => {
  const r = parseReplyControl('好。\n<<emote:angry>>');
  assert.equal(r.emote, null);
  assert.equal(r.text, '好。');
});

test('没有标记时 emote 为 null，正文原样', () => {
  const r = parseReplyControl('嗯，你好呀。');
  assert.equal(r.emote, null);
  assert.equal(r.text, '嗯，你好呀。');
});

test('多余的空行被收敛，避免前端出现空段', () => {
  const r = parseReplyControl('第一段。\n\n\n\n第二段。');
  assert.equal(r.text, '第一段。\n\n第二段。');
});

// ---------- 分段 ----------

test('按空行切段', () => {
  assert.deepEqual(splitSegments('第一句。\n\n第二句。'), ['第一句。', '第二句。']);
});

test('只有单换行时也能切（模型偶尔少空一行）', () => {
  assert.deepEqual(splitSegments('第一句。\n第二句。'), ['第一句。', '第二句。']);
});

test('单段不硬拆', () => {
  assert.deepEqual(splitSegments('就一句话。'), ['就一句话。']);
});

test('空文本返回空数组', () => {
  assert.deepEqual(splitSegments('   '), []);
});

test('最多保留 4 段（防止模型写小作文）', () => {
  const many = ['1', '2', '3', '4', '5', '6'].join('\n\n');
  assert.equal(splitSegments(many).length, 4);
});

// ---------- 情绪集合 ----------

test('情绪集合不含「底色」类（warm/thinking）与傲娇型（angry）', () => {
  // 节拍是事件，不是底色：warm 放进来会被模型当默认值，覆盖率会飙到 50%
  assert.equal(EMOTES.angry, undefined);
  assert.equal(EMOTES.warm, undefined);
  assert.equal(EMOTES.thinking, undefined);
  assert.ok(EMOTES.happy && EMOTES.shy && EMOTES.sad && EMOTES.surprised && EMOTES.tired && EMOTES.playful);
});
