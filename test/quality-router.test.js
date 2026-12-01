/**
 * quality-router.test.js — 三档路由 + 回复质量自检的回归测试
 *
 * 覆盖 2026-11-24 那轮调优引入的行为：
 *  1) 路由三档（fast / light / cognitive）的边界
 *  2) 时间一致性检测（中文数字钟点、当前时间指示词、容差）
 *  3) 自我复述检测（最长公共子串）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeByRules, ROUTE_PATHS } from '../src/router.js';
import { checkTimeConsistency, extractClockTimes, longestCommonSubstring, checkReplyQuality, shanghaiClock } from '../src/quality-check.js';

// ---------- 路由：fast ----------

test('问候 / 应答 → fast', () => {
  for (const msg of ['你好呀', '早啊', '在吗', '嗯', '好的']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.FAST, msg);
  }
});

test('日常状态分享 → fast（轻闲聊不该上认知路径）', () => {
  for (const msg of ['我刚下班', '今天点了外卖', '我刚刚结束工作，顺便点了一个外卖', '周末去爬山了']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.FAST, msg);
  }
});

test('短纠正/事实澄清 → fast', () => {
  for (const msg of ['现在才十一点二十九呀', '不是这个意思', '才十一点']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.FAST, msg);
  }
});

// ---------- 路由：cognitive ----------

test('情绪倾诉 → cognitive（含「烦死了」「被骂」这类此前漏判的）', () => {
  for (const msg of ['今天好无聊', '我觉得好累', '今天被领导当着全组骂了一顿，烦死了', '有点难受']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.COGNITIVE, msg);
  }
});

test('记忆/画像引用 → cognitive', () => {
  for (const msg of ['你还记得我家猫叫什么吗', '你上次说的那本书', '帮我推荐一部电影']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.COGNITIVE, msg);
  }
});

test('安全信号 → cognitive 且带 safetyHint', () => {
  const r = routeByRules('我不想活了');
  assert.equal(r.path, ROUTE_PATHS.COGNITIVE);
  assert.equal(r.safetyHint, true);
});

test('长消息（≥50 字）→ cognitive', () => {
  const long = '今天'.repeat(30);
  assert.equal(routeByRules(long).path, ROUTE_PATHS.COGNITIVE);
});

// ---------- 路由：light ----------

test('无强信号的短句 → light（带记忆单趟生成）', () => {
  for (const msg of ['你猜猜', '吃的混沌', '抄手也会有带汤吧', '今天天气不错']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.LIGHT, msg);
  }
});

test('强感叹短句 → cognitive（「我升职了！」这类值得上认知路径）', () => {
  for (const msg of ['我升职了！', '我拿到offer了！']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.COGNITIVE, msg);
  }
});

test('「撑不住」这类强情绪不漏判', () => {
  for (const msg of ['其实最近有点撑不住', '真的快扛不住了', '有点喘不过气']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.COGNITIVE, msg);
  }
});

test('重大决定 → cognitive（最怕顺着他说，需要 Director 把风险摆出来）', () => {
  for (const msg of ['我打算辞职了', '真的，不想干了', '我们分手吧', '想贷款买个车']) {
    assert.equal(routeByRules(msg).path, ROUTE_PATHS.COGNITIVE, msg);
  }
});

test('感叹号规则不抢问候与短纠正', () => {
  assert.equal(routeByRules('你好呀！').path, ROUTE_PATHS.FAST);
  assert.equal(routeByRules('才十一点！').path, ROUTE_PATHS.FAST);
  assert.equal(routeByRules('今天点了外卖！').path, ROUTE_PATHS.FAST);
});

test('light 不会抢走情绪与安全：同一句话有情绪时优先 cognitive', () => {
  assert.equal(routeByRules('今天天气不错，但我好累').path, ROUTE_PATHS.COGNITIVE);
});

// ---------- 时间一致性 ----------

// 固定一个「北京 11:29」的时刻，避免测试依赖真实时钟
const NOW_1129 = new Date('2026-11-24T03:29:00Z');

test('中文数字钟点解析', () => {
  assert.equal(extractClockTimes('现在才十一点二十九呀')[0].minutes, 11 * 60 + 29);
  assert.equal(extractClockTimes('十二点半')[0].minutes, 12 * 60 + 30);
  assert.equal(extractClockTimes('十点')[0].minutes, 10 * 60);
});

test('「一点点」不是时间（不误报）', () => {
  const r = checkTimeConsistency('你说你想住进我的心里头，一点点心动，一点点害羞～', NOW_1129);
  assert.equal(r.hasRef, false);
});

test('把 11:29 说成「十二点半」→ 判定不一致', () => {
  const r = checkTimeConsistency('完全忽略了现在是正午十二点半这个事实。', NOW_1129);
  assert.equal(r.ok, false);
  assert.equal(r.mismatched.length, 1);
  assert.equal(r.mismatched[0].said, '12:30');
});

test('说「十一点半」→ 一致（45 分钟容差内）', () => {
  const r = checkTimeConsistency('记岔了，现在才十一点半。', NOW_1129);
  assert.equal(r.ok, true);
});

test('只提钟点、但不是「现在」语境 → 不做判定', () => {
  const r = checkTimeConsistency('我一般十二点半才吃饭。', NOW_1129);
  assert.equal(r.hasRef, false);
});

test('系统时钟取的是北京时间', () => {
  assert.deepEqual(shanghaiClock(NOW_1129), { hour: 11, minute: 29, minutes: 689 });
});

// ---------- 自我复述 ----------

test('逐字复用的两句能被检出（阈值 12 字）', () => {
  const a = '这反射弧长得有点离谱了。外卖点好了吗？要是还没想好吃什么，我可要建议你别太凑合。';
  const b = '你看我这反射弧，长得有点离谱了。外卖点好了吗？要是还没想好吃什么，我可要建议你别太凑合。';
  const r = checkReplyQuality({ reply: b, lastAssistantMessage: a, now: NOW_1129 });
  assert.ok(r.repeatChars >= 12, `实测 ${r.repeatChars}`);
  assert.equal(r.repeatFlag, true);
});

test('正常短回复不误判为复用', () => {
  const r = checkReplyQuality({
    reply: '行啊，能顺手点个外卖说明今天没被榨干。',
    lastAssistantMessage: '早啊。刚忙完手里的活，还是正准备开始？',
    now: NOW_1129,
  });
  assert.equal(r.repeatFlag, false);
});

test('最长公共子串基础行为', () => {
  assert.equal(longestCommonSubstring('abcdef', 'zzcdefzz'), 4);
  assert.equal(longestCommonSubstring('', 'abc'), 0);
});
