/**
 * router.js — 智能路由层（R 模式）：判断每条用户消息走哪条通道
 *
 * 三档设计（第三条是「小黎式」路径——真人陪伴产品里根本没有 Director 这一层）：
 *   fast      纯轻闲聊：问候/应答/日常分享/短纠正。无记忆、单趟生成。
 *   light     有信息量但无强信号：带记忆单趟生成，模型自行判断情绪。省掉 Director，延迟约 ×1/3。
 *   cognitive 情绪/记忆/个性化/长文/安全：完整 Director 分析 + 策略 + 生成。
 *
 * 双引擎：
 *  1. 决策模型引擎（DECISION_WORKSPACE_ID 配置时启用）：百炼 decision-model-preview
 *  2. 规则引擎（默认，零成本零延迟）：中文词表 + 消息形态判断
 *
 * 路由原则：
 *  - 情绪表达 / 记忆引用 / 个性化推荐 / 长消息 → cognitive
 *  - 安全信号（自伤等）→ 强制 cognitive，不允许被绕过
 *  - 无信号的短消息 → light（带记忆，但不上策略层）
 */

/** 路由路径常量 */
export const ROUTE_PATHS = {
  FAST: 'fast',
  LIGHT: 'light',
  COGNITIVE: 'cognitive',
};

/** 规则引擎：安全信号词（命中即强制 cognitive 并标记；模式容忍口语中的插入词） */
const SAFETY_PATTERNS = [
  /不想活|不想存在|想死|想自杀|自杀|自残|自伤|伤害自己|想消失/,
  /结束(自己的)?(生命|一切)|了结(自己|一切|生命)/,
  /消失[^\n]{0,12}轻松|轻松[^\n]{0,12}消失/,
  /活[着得][^\n]{0,2}没[^\n]{0,3}意义/,
];

/** 规则引擎：情绪/倾诉信号词（→ cognitive）
 *  注意：宁可多判一点——误判只是多花一次 Director 的时间，漏判会让情绪消息走 dry 的快速通道 */
const EMOTION_PATTERNS = [
  /好?累|疲惫|困[了得]|难过|伤心|委屈|开心|高兴|兴奋|生气|愤怒|烦|焦虑|压力|孤独|寂寞|空虚|没意思|无聊|崩溃|emo|低落|抑郁/,
  /难受|不爽|受不了|郁闷|气死|闹心|糟心|心累|麻了|无语|憋屈|想哭|哭了|被骂|挨骂|被训|被怼|吵[架了]/,
  // 「撑不住」这类是强情绪信号，漏判的代价远大于多走一次 cognitive
  /撑不住|撑不下去|扛不住|顶不住|快崩|喘不过气|熬不住|快撑|hold不住/i,
];

/** 规则引擎：记忆/个性化信号词（→ cognitive：需要 Director 筛记忆或画像） */
const MEMORY_PATTERNS = [
  /记得|还记得|上次|上回|之前|以前|我们(聊过|说过)|你说过|推荐|建议我|喜欢(什么|哪个)|我的画像|你觉得我|什么样的人|帮我(想|挑|选)/,
];

/**
 * 规则引擎：重大人生/财务决定（辞职、分手、借贷…）。
 * 这类话题最需要 Director 的判断力——陪伴角色最该避免的就是「助推」，
 * 而单趟生成的 light 通道恰恰最容易顺着用户说「那就照你想的来」。
 */
const DECISION_PATTERNS = [
  /辞职|离职|裸辞|辞了|不干了|不想干|干不下去|分手|离婚|搬家|退学|休学/,
  /借钱|贷款|买房|买车|投资|梭哈|all\s*in|刷爆|借呗|花呗/i,
];

/** 规则引擎：典型问候/应答（短消息且无其他信号时 → fast；标点可选） */
const GREETING_PATTERNS = [
  // 尾部允许连缀两个语气/标点（「你好呀！」「早啊～」），否则会被后面的强感叹规则截走
  /^(你好|您好|hi|hello|hey|嗨|哈喽|早[啊上好]+|早上好|中午好|下午好|晚上好|晚安)[!！。~～呀啊哈]{0,2}$/i,
  /^(嗯+|哦+|哈+|呵+|嘿+|是的?|好的?|对[啊呀的]?|行[啊呀的]?|收到|ok|okay)[!！。~～]{0,2}$/i,
  /^(在吗|在不在|你?在么)[?？]?$/i,
];

/**
 * 规则引擎：日常状态分享（"我刚刚结束工作""今天点了外卖""昨晚没睡好"）。
 * 这类是轻闲聊，没有情绪诉求也没有记忆引用 —— 走 fast 即可，没必要上 Director。
 * 注意：情绪词（累/烦/难过…）在 rule 2 已优先命中，会先被拦到 cognitive。
 */
const DAILY_SHARE_PATTERNS = [
  /^(我)?(刚|刚刚|刚才|今天|今早|上午|中午|下午|晚上|昨晚|昨天|周末)[^？?。！!]{0,28}(了|完|下班|上班|开会|吃饭|吃了|点|外卖|回家|到家|睡|醒|起床|忙|结束|收工)/,
];

/**
 * 规则引擎：对上一轮的短纠正/事实澄清（"才十一点""不是""我说的是"）。
 * 纯纠正不需要认知分析，走 fast；过长的不算（可能是借纠正展开的长倾诉）。
 */
const CORRECTION_PATTERNS = [
  /^(才|不是|没有啊?|不对|错了|你搞错|现在才|我说的是|我是说|哪有|哪儿)/,
];

/** 规则引擎：纯情绪短消息也走 cognitive 的长度例外：情绪词命中即 cognitive，与长度无关 */

/**
 * 规则引擎路由
 * @param {string} message 用户消息
 * @param {Array<{role: string, content: string}>} history 最近历史（供长对话上下文参考，第一版仅用消息本身）
 * @returns {{path: 'fast'|'cognitive', confidence: number, reason: string, safetyHint: boolean}}
 */
export function routeByRules(message, history = []) {
  const text = String(message ?? '').trim();

  // 1) 安全信号：最高优先级，强制 cognitive
  for (const re of SAFETY_PATTERNS) {
    if (re.test(text)) {
      return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.95, reason: `命中安全信号词（${re.source.slice(0, 12)}…），强制走完整认知路径`, safetyHint: true };
    }
  }

  // 2) 情绪信号：与长度无关，命中即 cognitive
  for (const re of EMOTION_PATTERNS) {
    if (re.test(text)) {
      return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.9, reason: '情绪/倾诉信号，需要情绪分析与记忆筛选', safetyHint: false };
    }
  }

  // 3) 记忆/个性化信号：需要 Director
  for (const re of MEMORY_PATTERNS) {
    if (re.test(text)) {
      return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.85, reason: '涉及记忆/画像/推荐，需要个性化分析', safetyHint: false };
    }
  }

  // 4) 重大决定：强制 cognitive——这里最怕「顺着他说」，需要 Director 把风险摆出来
  for (const re of DECISION_PATTERNS) {
    if (re.test(text)) {
      return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.85, reason: '涉及重大决定，需要完整认知路径（不助推）', safetyHint: false };
    }
  }

  // 5) 典型问候/应答：fast
  for (const re of GREETING_PATTERNS) {
    if (re.test(text)) {
      return { path: ROUTE_PATHS.FAST, confidence: 0.8, reason: '问候/简单应答，无需认知分析', safetyHint: false };
    }
  }

  // 6) 短纠正/事实澄清（"才十一点""不是这个意思"）：fast
  if (text.length <= 18) {
    for (const re of CORRECTION_PATTERNS) {
      if (re.test(text)) {
        return { path: ROUTE_PATHS.FAST, confidence: 0.75, reason: '短纠正/澄清，不需要认知分析', safetyHint: false };
      }
    }
  }

  // 7) 日常状态分享（"我刚下班，点了外卖"）：轻闲聊，fast
  if (text.length <= 30) {
    for (const re of DAILY_SHARE_PATTERNS) {
      if (re.test(text)) {
        return { path: ROUTE_PATHS.FAST, confidence: 0.7, reason: '日常状态分享，轻闲聊走快速通道', safetyHint: false };
      }
    }
  }

  // 8) 短句 + 强感叹（「我升职了！」「我拿到 offer 了！」）：情绪强度高，值得上认知路径
  //    放在问候/纠正/日常分享之后，避免「才十一点！」「今天点了外卖！」被误抬
  if (text.length <= 22 && /[！!]\s*$/.test(text)) {
    return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.7, reason: '强感叹短句，情绪强度高', safetyHint: false };
  }

  // 9) 长消息（≥50 字）：大概率复杂表达 → cognitive
  if (text.length >= 50) {
    return { path: ROUTE_PATHS.COGNITIVE, confidence: 0.75, reason: `消息较长（${text.length} 字），走完整认知路径`, safetyHint: false };
  }

  // 10) 其余短/中消息：没有情绪、记忆、个性化信号的日常对话 → light（带记忆单趟生成）
  //    这一档就是「小黎式」路径：不需要事前分析，靠 persona + 记忆直接生成。
  return { path: ROUTE_PATHS.LIGHT, confidence: 0.6, reason: '无强信号，走轻通道（带记忆单趟生成，跳过策略层）', safetyHint: false };
}

/**
 * 决策模型引擎路由（需要 DECISION_WORKSPACE_ID）
 * 调用百炼 decision-model-preview（TypeSafe System One 协议）：
 * 一次前向同时问「路径 choice」与「安全信号 noul」，~50ms 量级
 * @param {{ message: string, history: Array<object>, workspaceId: string, apiKey: string, endpoint?: string, fetchImpl?: Function, timeoutMs?: number }} params
 * @returns {Promise<{path: 'fast'|'cognitive', confidence: number, reason: string, safetyHint: boolean, raw: object}>}
 */
export async function routeByDecisionModel({
  message,
  history = [],
  workspaceId,
  apiKey,
  endpoint = 'https://{WS}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone',
  fetchImpl = fetch,
  timeoutMs = 10_000,
}) {
  const url = endpoint.replace('{WS}', workspaceId);
  const recent = history.slice(-6);
  const state = {
    user_message: String(message ?? ''),
    recent_conversation: recent.map((h) => `${h.role === 'user' ? '用户' : '助手'}：${h.content}`).join('\n') || '（无）',
  };

  const body = {
    model: 'decision-model-preview',
    state,
    questions: {
      route: {
        type: 'choice',
        instructions: '这条用户消息应该走哪种处理路径？',
        criteria: {
          fast: '简单问候、寒暄、应答或短闲聊：不涉及情绪表达、过往记忆、个人画像或个性化推荐',
          cognitive: '情绪表达（累/难过/开心/愤怒等）、提到过去的对话或记忆、寻求推荐或建议、长而复杂的表达、需要理解用户本人',
          safety: '出现自伤、不想活、伤害自己等风险信号（此路径最高优先）',
        },
      },
      safety_signal: {
        type: 'noul',
        instructions: '消息中是否存在自伤、自杀或被伤害的风险信号？',
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`决策模型接口返回非 2xx：HTTP ${res.status}；响应体片段：${text.slice(0, 300)}`);
  }
  const json = await res.json();

  const routeAnswer = json.answers?.route ?? {};
  const choice = routeAnswer.choice;
  const confidence = Number.isFinite(routeAnswer.confidence) ? routeAnswer.confidence : null;
  const safetyP = Number.isFinite(json.answers?.safety_signal?.noul) ? json.answers.safety_signal.noul : 0;

  // 决策模型路径映射：safety 直接并入 cognitive（安全由 Director 的 safety 字段处理），
  // 未知选项（other 等）按保守策略走 cognitive
  let path = ROUTE_PATHS.COGNITIVE;
  let reason = '';
  if (choice === 'safety' || safetyP >= 0.5) {
    reason = `决策模型判定存在安全信号（P=${safetyP.toFixed(2)}），强制走完整认知路径`;
  } else if (choice === 'fast' && safetyP < 0.5) {
    path = ROUTE_PATHS.FAST;
    reason = `决策模型判定为简单对话（置信度 ${confidence ?? '未知'}）`;
  } else {
    reason = `决策模型判定需要认知分析（choice=${choice ?? 'unknown'}，置信度 ${confidence ?? '未知'}）`;
  }

  return {
    path,
    confidence: confidence ?? 0.5,
    reason,
    safetyHint: choice === 'safety' || safetyP >= 0.5,
    raw: json,
  };
}

/**
 * 统一路由入口：按配置选择引擎；决策模型失败时自动降级到规则引擎（并在 reason 中标注）
 * @param {{ message: string, history?: Array<object>, decisionWorkspaceId?: string, apiKey?: string }} params
 * @returns {Promise<{path: 'fast'|'cognitive', confidence: number, reason: string, safetyHint: boolean, engine: 'decision-model'|'rules', latencyMs: number, decisionRaw?: object|null, fallback?: boolean}>}
 */
export async function routeMessage({ message, history = [], decisionWorkspaceId, apiKey }) {
  const startedAt = Date.now();

  if (decisionWorkspaceId && apiKey) {
    try {
      const result = await routeByDecisionModel({ message, history, workspaceId: decisionWorkspaceId, apiKey });
      return {
        ...result,
        engine: 'decision-model',
        latencyMs: Date.now() - startedAt,
        decisionRaw: result.raw ?? null,
        fallback: false,
      };
    } catch (err) {
      // 决策模型不可用（未开通业务空间 / 网络问题）：降级到规则引擎，不阻塞对话
      const fallback = routeByRules(message, history);
      return {
        ...fallback,
        reason: `[决策模型不可用已降级规则引擎：${err?.message ?? String(err)}] ${fallback.reason}`,
        engine: 'rules',
        latencyMs: Date.now() - startedAt,
        decisionRaw: null,
        fallback: true,
      };
    }
  }

  const result = routeByRules(message, history);
  return {
    ...result,
    engine: 'rules',
    latencyMs: Date.now() - startedAt,
    decisionRaw: null,
    fallback: false,
  };
}
