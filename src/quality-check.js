/**
 * quality-check.js — 回复质量自检（纯确定性计算，零 LLM 成本）
 *
 * 存在意义：prompt 约束是"软"的，模型仍会犯两类可机器检测的错：
 *  1) 时间数字自造 —— 例如系统时间 11:29，回复却说"正午十二点半"，且用户纠正后仍复用；
 *  2) 自我复述 —— 上一轮说过的整句在本轮逐字重现（模板复用）。
 * 这两类都能用规则检出，检出后打标 + 终端告警，便于调 prompt 时立刻看到回归。
 */

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/**
 * 中文数字（0-59）转阿拉伯数字
 * @param {string} s 如「十」「十一」「二十三」「五」
 * @returns {number} 无法解析时返回 NaN
 */
function cnToNumber(s) {
  if (!s) return NaN;
  if (/^[零一二两三四五六七八九]$/.test(s)) return CN_DIGITS[s];
  const idx = s.indexOf('十');
  if (idx === -1) return NaN;
  const tens = idx === 0 ? 1 : CN_DIGITS[s[idx - 1]];
  const ones = idx === s.length - 1 ? 0 : CN_DIGITS[s[idx + 1]];
  if (!Number.isFinite(tens) || !Number.isFinite(ones)) return NaN;
  return tens * 10 + ones;
}

/** 阿拉伯数字钟点：「11:29」「11点半」「12:00」 */
const ARABIC_TIME_RE = /(\d{1,2})\s*[:：点]\s*(\d{2})?\s*(半|一刻|三刻)?/g;
/** 中文数字钟点：「十一点半」「十二点」 */
const CN_TIME_RE = /([零一二两三四五六七八九十]{1,3})\s*点\s*(半|[零一二两三四五六七八九十]{1,3}\s*分?)?/g;
/** 当前时间指示词：只有同句出现这些词，才认为模型在描述「现在」
 *  注意不要把裸「才」算进来——「我一般十二点半才吃饭」是习惯句，不是当前时刻。 */
const NOW_CUE_RE = /现在|这会儿|这个点|目前|已经|都[^。！？]{0,8}了/;

/**
 * 取北京时间的时/分
 * @param {Date} now
 * @returns {{hour: number, minute: number, minutes: number}}
 */
export function shanghaiClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return { hour, minute, minutes: hour * 60 + minute };
}

/**
 * 抽取文本中的钟点（阿拉伯 + 中文数字）
 * @param {string} text
 * @returns {Array<{raw: string, minutes: number}>}
 */
export function extractClockTimes(text) {
  const src = String(text ?? '');
  const out = [];
  for (const m of src.matchAll(ARABIC_TIME_RE)) {
    const hour = Number(m[1]);
    if (!(hour >= 0 && hour <= 24)) continue;
    let minute = m[2] ? Number(m[2]) : 0;
    if (m[3] === '半') minute = 30;
    else if (m[3] === '一刻') minute = 15;
    else if (m[3] === '三刻') minute = 45;
    if (!(minute >= 0 && minute <= 59)) continue;
    out.push({ raw: m[0], minutes: hour * 60 + minute });
  }
  for (const m of src.matchAll(CN_TIME_RE)) {
    // 「一点点」「有点点」这类不是时间：后面紧跟重复字就跳过
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 1);
    if (after && after === m[0].slice(-1)) continue;
    const hour = cnToNumber(m[1]);
    if (!Number.isFinite(hour) || hour > 24) continue;
    let minute = 0;
    if (m[2] === '半') minute = 30;
    else if (m[2]) {
      const parsed = cnToNumber(String(m[2]).replace(/\s*分?$/, ''));
      if (!Number.isFinite(parsed)) continue;
      minute = parsed;
    }
    if (!(minute >= 0 && minute <= 59)) continue;
    out.push({ raw: m[0], minutes: hour * 60 + minute });
  }
  return out;
}

/**
 * 时间一致性检查
 * @param {string} reply 模型回复
 * @param {Date} now 当前时间（用于取系统时钟）
 * @param {number} toleranceMinutes 容差（默认 45 分钟）
 * @returns {{hasRef: boolean, ok: boolean, system: string, mismatched: Array<{raw: string, said: string}>}}
 */
export function checkTimeConsistency(reply, now = new Date(), toleranceMinutes = 45) {
  const clock = shanghaiClock(now);
  const system = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
  const text = String(reply ?? '');

  // 按句切分，只在含「当前时间指示词」的句子里判定
  const sentences = text.split(/[。！？\n!?]/).filter((s) => s.trim().length > 0);
  const mismatched = [];
  for (const sentence of sentences) {
    if (!NOW_CUE_RE.test(sentence)) continue;
    for (const t of extractClockTimes(sentence)) {
      if (Math.abs(t.minutes - clock.minutes) > toleranceMinutes) {
        const h = Math.floor(t.minutes / 60);
        const m = t.minutes % 60;
        mismatched.push({ raw: t.raw, said: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` });
      }
    }
  }
  const hasRef = sentences.some((s) => NOW_CUE_RE.test(s) && extractClockTimes(s).length > 0);
  return { hasRef, ok: mismatched.length === 0, system, mismatched };
}

/**
 * 最长公共子串长度（忽略空白）——用于检测「上一轮的整句在本轮重现」
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function longestCommonSubstring(a, b) {
  const s1 = String(a ?? '').replace(/\s+/g, '');
  const s2 = String(b ?? '').replace(/\s+/g, '');
  if (!s1 || !s2) return 0;
  const A = s1.slice(0, 400);
  const B = s2.slice(0, 400);
  let best = 0;
  let prev = new Array(B.length + 1).fill(0);
  let cur = new Array(B.length + 1).fill(0);
  for (let i = 1; i <= A.length; i += 1) {
    for (let j = 1; j <= B.length; j += 1) {
      if (A[i - 1] === B[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      } else {
        cur[j] = 0;
      }
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return best;
}

/**
 * 汇总一轮回复的质量自检
 * @param {{reply: string, lastAssistantMessage?: string, now?: Date}} params
 * @returns {{replyChars: number, time: object, repeatChars: number, repeatFlag: boolean}}
 */
export function checkReplyQuality({ reply, lastAssistantMessage = '', now = new Date() }) {
  const text = String(reply ?? '').trim();
  const time = checkTimeConsistency(text, now);
  const repeatChars = lastAssistantMessage ? longestCommonSubstring(text, lastAssistantMessage) : 0;
  return {
    replyChars: text.length,
    time,
    repeatChars,
    // 连续 12 字以上逐字重现，基本可判定为模板复用（正常口语重复不会这么长）
    repeatFlag: repeatChars >= 12,
  };
}
