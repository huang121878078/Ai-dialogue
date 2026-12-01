/**
 * reply-format.js — 回复的结构化形态：分段（segments）+ 情绪节拍（emote）
 *
 * 为什么需要这一层：
 *  语音陪伴产品的回复不是「一段话」，而是「1–3 个气口 + 一个非语言节拍」。
 *  实测同类产品（小黎）的一条消息就是 segments[] + 表情插入点，TTS 逐段播报。
 *  本模块把「流式纯文本」翻译成这个结构，同时保证前端看到的文字始终干净。
 *
 * 输出契约（写在 generator.system.md 里，模型只需遵守）：
 *   正文按空行分成 1–3 段；
 *   最后可单独一行写 <<emote:xxx>>，xxx 取自 EMOTES，不需要就不写。
 *
 * 为什么不用 JSON：JSON 会破坏流式（用户会先看到 {"segments":[ ... 的半截括号）。
 * 用行尾控制标记，正文可以边生成边显示，标记在流式时被吞掉。
 */

/**
 * 情绪节拍集合。
 *
 * 设计原则：只收「明显偏离日常水位」的情绪，不收「温和 / 平静 / 琢磨」这类默认状态——
 * 实测把 warm 放进集合后，模型会把它当默认值，覆盖率飙到 50%（目标 25–35%）。
 * 节拍是「事件」，不是「底色」。
 *
 * 注意：这是「小满」的取值域，不是照抄小黎——小黎的表情 47% 是 angry（傲娇人设），
 * 小满偏温和，所以 angry 不在集合里。
 */
export const EMOTES = {
  happy: { label: '开心', emoji: '😄' },
  playful: { label: '打趣', emoji: '😏' },
  shy: { label: '不好意思', emoji: '😳' },
  sad: { label: '低落', emoji: '😔' },
  surprised: { label: '意外', emoji: '😮' },
  tired: { label: '疲惫', emoji: '😪' },
};

/** 控制标记：支持双/单尖括号（模型实测会写成 <emote:xxx>），容忍全角冒号、空格、大小写 */
const EMOTE_RE = /<{1,2}\s*emote\s*[:：]\s*([a-zA-Z_]+)\s*>{1,2}/gi;
/** 任何控制片段（解析时一并剥掉，避免残留到用户可见文本） */
const ANY_CONTROL_RE = /<{1,2}\s*[a-z_]+\s*[:：][^>]{0,40}>{1,2}/gi;
/** 流式：控制标记的「开头」形态 */
const START_RE = /<{1,2}\s*emote\s*[:：]/i;

/** 控制标记的所有合法开头（单/双尖括号 × 半角/全角冒号） */
const START_PREFIXES = ['<emote:', '<<emote:', '<emote：', '<<emote：'];

/**
 * 判断一段文本末尾是否是「半个控制标记开头」——是则必须扣住，不能吐给用户。
 * @param {string} s
 * @returns {number} 需要扣住的尾部长度（0 表示不需要）
 */
function partialStartLength(s) {
  const m = /<{1,2}[a-z]{0,5}$/i.exec(s);
  if (!m) return 0;
  const frag = m[0].toLowerCase();
  return START_PREFIXES.some((p) => p.startsWith(frag)) ? m[0].length : 0;
}

/**
 * 流式过滤器：把控制标记从增量文本里吞掉。
 * 正文正常透传（保持首字延迟），只有「像控制标记开头但还没闭合」的片段会被暂扣。
 * @param {(text: string) => void} onText 过滤后的增量回调
 * @returns {{push: (chunk: string) => void, flush: () => void}}
 */
export function createControlStripper(onText) {
  let pending = '';
  /** 上一步用单个 '>' 收尾，若下一个字符也是 '>' 则属于同一个标记，要一起吞掉 */
  let swallowNextGt = false;
  const MAX_PENDING = 200; // 超过这个长度还不闭合，判定为普通文本，直接放行

  function drain(final = false) {
    let out = '';
    for (;;) {
      const m = START_RE.exec(pending);
      if (!m) {
        // 没有开头：只扣住可能是半个开头的尾巴
        const hold = final ? 0 : partialStartLength(pending);
        if (hold > 0) {
          out += pending.slice(0, pending.length - hold);
          pending = pending.slice(pending.length - hold);
        } else {
          out += pending;
          pending = '';
        }
        break;
      }
      out += pending.slice(0, m.index);
      const gt = pending.indexOf('>', m.index);
      if (gt === -1) {
        pending = pending.slice(m.index);
        // 未闭合且已经很长：不是控制标记，原样吐出（防止正文被卡住）
        if (pending.length > MAX_PENDING || final) {
          out += pending;
          pending = '';
        }
        break;
      }
      // 吞掉 <emote:xxx> 或 <<emote:xxx>>
      const hasSecondGt = pending[gt + 1] === '>';
      const closeEnd = hasSecondGt ? gt + 2 : gt + 1;
      // 单 '>' 收尾且恰好到缓冲区末尾：下一个字符若是 '>' 属于同一标记
      if (!hasSecondGt && closeEnd >= pending.length) swallowNextGt = true;
      pending = pending.slice(closeEnd);
    }
    if (out) onText(out);
  }

  return {
    push(chunk) {
      if (!chunk) return;
      if (swallowNextGt) {
        if (chunk[0] === '>') chunk = chunk.slice(1);
        swallowNextGt = false;
        if (!chunk) return;
      }
      pending += chunk;
      drain(false);
    },
    flush() {
      swallowNextGt = false;
      drain(true);
    },
  };
}

/**
 * 解析最终回复：拆出干净正文与 emote
 * @param {string} raw 模型原始输出（含控制标记）
 * @returns {{text: string, emote: string|null}}
 */
export function parseReplyControl(raw) {
  const src = String(raw ?? '');
  let emote = null;
  for (const m of src.matchAll(EMOTE_RE)) emote = m[1].toLowerCase();
  if (emote && !Object.hasOwn(EMOTES, emote)) emote = null; // 模型自造的情绪名不做映射，宁可没有
  const text = src
    .replace(ANY_CONTROL_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, emote };
}

/**
 * 按空行切段（气口）。只有单段时，退化为按单换行切。
 * @param {string} text 干净正文
 * @param {number} max 最多保留几段（默认 4）
 * @returns {string[]}
 */
export function splitSegments(text, max = 4) {
  const t = String(text ?? '').trim();
  if (!t) return [];
  let parts = t.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 1) {
    const lines = t.split(/\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length > 1) parts = lines;
  }
  return parts.slice(0, max);
}
