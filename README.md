# AI 陪伴双模型实验对话控制台

一个 AI 陪伴产品的静态数据验证实验台：A/B 为单模型对照，C/D/E 为 Director → Generator 双模型对照，R 为智能路由，**S 为《低延迟 AI 生活陪伴架构设计方案 V1.0》的落地实现**（单模型实时流式 + 异步 Director + 持续状态管理）。网页控制台用于人工体验回复质量并观察中间产物。全部用户数据来自本地静态 JSON（画像、记忆、情绪、关系），不接数据库。

模型已切换为 **DeepSeek OpenAI 兼容接口**：用户指定的 `deepseek-v3.1-flash` 被 API 明确拒绝（当前只接受 `deepseek-flash` / `deepseek-v4-pro`），因此默认使用当前 Flash 型号 `deepseek-flash`（DeepSeek-V4.1-Flash-1017），可通过 `DEEPSEEK_MODEL` 覆盖。实测关闭思考后首字延迟 228–624ms。

## 架构

```
用户（浏览器）
   │  POST /api/chat (SSE)
   ▼
┌──────────────────────────────────────────────┐
│ Orchestrator（编排）                          │
│  ├─ A/B：单模型，直接组装全量/精选数据 ─────────┐   │
│  └─ C/D：Director → JSON提取 → Ajv校验 ────┐  │   │
│              → 记忆白名单 → (失败:修复重试→降级) │  │   │
│                                              ▼  ▼   │
│                                     Generator（流式） │
│                                            │        │
└────────────────────────────────────────────┼────────┘
                                             ▼
                                    JSONL 实验日志（results/）
```

## 准备

1. Node.js 24 / 26 LTS
2. 安装依赖：`npm install`
3. 复制 `.env.example` 为 `.env`，填入 `DEEPSEEK_API_KEY=` 你的 DeepSeek API Key（https://platform.deepseek.com）

## 启动

```bash
npm start
```

服务监听 `127.0.0.1:3000`（端口可用环境变量 `PORT` 修改），浏览器打开 http://127.0.0.1:3000 。

启动时若缺少 `DEEPSEEK_API_KEY` 会直接报错退出，请先完成上面的 `.env` 配置。

## 控制台调试日志

`npm start` 的那个终端会打印**每次调用大模型的完整输入与输出**，用于人工调试观察（无需打开浏览器 DevTools）：

- **请求**：`▶ Director 请求 / ▶ Generator 请求`，含 `model / temperature / thinking: on|off / stream: true|false / format: json_schema|json_object|none`，以及 `messages` 的逐条完整内容（system 与 user 全文，多行不缩进，便于复制）。首轮请求标题不带任何次数；两类「第二次」用不同措辞区分：
  - `▶ Director 请求 · 修复重试` —— Director 输出校验失败后的**修复重试**（模型调用第 2 次）；
  - `▶ Generator 请求（format 已回退至第 2 级：json_object）` —— `response_format` 被供应商拒后的**格式降级**（不是重试 N 次）。
- **响应**：`◀ Director 响应 / ◀ Generator 响应`，含整体耗时（`7.3s (7300 ms)`）、`in / out` token、`firstToken`（「请求发出 → 首个 token」的真实延迟；未测到时不显示该字段）；先打印 `── reasoning ──`（思考全文，开启思考时可达数千字），再打印 `── content ──`（正文全文）。
- **错误**：`✖ … 调用失败`（红色），含错误类型、HTTP 状态、当时所处的 `format:` 档位与响应体片段。
- **轮次汇总**：`■ 轮次完成 | 模式 C | 总耗时 … ms | Director … ms | 成本 ¥… | 降级 否`，随后一行 `Brief 摘要：情绪 [疲惫 0.90, 虚无 0.80] | 策略 … | 记忆 M003, M026, M001`。A/B 为单模型路径，既不显示 `Director … ms` 也不显示 `降级 …`（无 Director、无降级概念）；C/D 缺 Brief 时区分「Director 校验失败已降级」与「无 Brief」。

不同模式的日志组数：

| 模式 | 日志组 |
|---|---|
| A / B（单模型） | 只有 1 组 Generator 请求/响应 |
| C / D（双模型） | Director 一组 + Generator 一组（另有轮次汇总） |

补充说明：

- Director 校验失败触发修复重试时，会出现**第二组** `▶ Director 请求 · 修复重试` 日志（可对比两次输入的差异）。
- `response_format` 被供应商拒绝时会逐级回退（`json_schema → json_object → none`），每次回退尝试都会打一组请求日志，标题带 `（format 已回退至第 N 级：…)`——这是预期行为，可据该后缀与 `format:` 字段观察降级过程。
- 客户端断开（关闭页面）导致的 `AbortError` 也会打印一组错误日志。

环境变量（写入 `.env`）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `LOG_MODEL_IO` | `on` | 设为 `off` / `0` / `false`（不区分大小写）时关闭本模块的全部控制台输出（请求/响应/错误块/轮次摘要），不影响 `results/` 下的 JSONL 实验日志；`response_format` 被拒时的 `console.warn` 降级告警属于运行告警，不受此开关控制 |
| `LOG_MAX_CHARS` | `0` | 单段文本（一条 message / content / reasoning）打印上限；`0` 为不截断，正整数时超长部分截断并标注 `…（已截断，共 N 字符）` |
| `NO_COLOR` | 未设置 | 设置任意非空值即禁用 ANSI 颜色（默认仅在 TTY 终端下着色：请求=青、响应=绿、错误=红、分隔线与摘要=灰） |

日志全部走 `console.log`（stdout），可直接用 `npm start > run.log 2>&1` 重定向留档。

## 实验模式（A/B/C/D/E 五组对照 + R 智能路由）

| 模式 | 架构 | 上下文 | 验证目的 |
|---|---|---|---|
| A | 单模型 | 注入**全部**静态数据（persona + 画像 + 全部记忆 + 情绪 + 关系 + 历史） | 基线：不加筛选、不做理解时，个性化与聚焦度如何 |
| B | 单模型 | 同 A，但记忆只注入 `curated: true` 的精选子集 | 「人工理想筛选」能带来多大提升（记忆质量的对照组） |
| C | 双模型 | Director 输出完整 Brief（含 conversationStrategy）→ 校验 → Generator | 引入理解与策略规划后的回复质量上限 |
| D | 双模型 | Director 只做理解与记忆分析（**不输出策略**）→ Generator | 拆分变量：策略本身贡献了多少（C - D 即策略的净效应） |
| E | 双模型 | **C + Character Agency**：额外注入角色自身认知（`character_core` 稳定层 / `character_state` 动态层），Director 额外输出 `characterContribution`（本轮角色自己的观点/兴趣/待续话题 + 主动方式 + 观点强度） | 拆分「角色主体性」的净增量：E - C 即「角色有自己的观点和兴趣」带来的收益 |
| R | 智能路由 | Router 三档判定：问候/日常分享/短纠正 → **Fast Path**（无记忆单趟）；无强信号的短句 → **Light Path**（带记忆单趟，跳过策略层，即「小黎式」路径）；情绪/记忆/画像/长文 → **Cognitive Path**（Director 极简 Brief + Generator）；安全信号强制 Cognitive | 验证「避免不必要的认知计算」：三档的延迟—质量曲线。实测 Fast ≈1.2s / Light ≈1.2s / Cognitive ≈3.8–5.5s |
| **S** | **低延迟新架构** | **每轮只调用一次 Generator 并流式输出；Director 移到 SSE done 之后异步分析，产出状态变更候选；StateManager 负责生命周期/来源/版本/乱序保护；ContextAssembler 分层组装固定前缀 + 时间 + 活跃状态 + 近期对话；不改已发出的回复** | 验证架构文档 V1.0 的两个核心问题：首字延迟（实测模型 TTFT 228–624ms）与跨话题记忆连续性（感冒 → 股票 → 康复 / 纠正 / 乱序） |

A/B/C/D/E 使用同一套静态数据与人格，仅注入方式与流程不同，便于横向对比；R 为工程化模式（对应 PM 性能方案第二节的三种处理路径）；S 为架构文档 V1.0 的独立实现，与 C/D/E 的双模型串行链路直接对照。

### S 模式实现要点

| 模块 | 文件 | 职责 |
|---|---|---|
| `ContextAssembler` | `src/context-assembler.js` | 固定层（规则 + 角色画像）保持不变以复用 Prompt Cache；动态层顺序：时间 → 活跃状态 → 少量记忆 → 近期对话 → 当前消息；输出不可变上下文快照 |
| `StateManager` | `src/state-manager.js` | `active/resolved/expired/retracted/uncertain` 生命周期；来源 turnId/sequence、confidence、version、history；幂等 + 迟到 sequence 拒绝；本地 JSON 原子落盘（`data/runtime/user-states.json`） |
| `AsyncDirector` | `src/async-director.js` | 对话结束后串行消费事件，DeepSeek `json_schema` 严格输出状态变更候选；失败进死信队列，不影响已发回复；完成发 `state_update` |
| `RealtimeTurn` | `src/realtime-turn.js` | 生成 turnId/sequence → 组装快照 → **一次**流式调用 → 首个有效文本立刻推送 → done → 入队异步事件 |
| Prompt | `prompts/realtime.system.md` / `prompts/async-director.system.md` | 实时角色规则（含「状态在上下文里 ≠ 该说出口」）；后台提取规则 |

S 模式前端新增「状态」面板，可直接查看异步沉淀的结果；指标面板显示模型 TTFT / 端到端首字 / 上下文组装耗时 / Prompt Cache 命中 token。

### S2 针对性修正（对话质量评审后）

按评审意见做的五处修改，没有推翻 S 模式架构：

1. **角色五层化**：`data/persona.json` 改为 Identity / Personality / Preferences / CharacterState / voice 五层；`character_core.json` 的「明确承认 AI 身份」改为统一的「不主动披露、被追问时如实说明」规则，消除与 persona 的冲突。
2. **Prompt 去硬约束**：`prompts/realtime.system.md` 删掉「每段 25–45 字 / 最多一个问句 / 第一句绝对不提感冒」，改为相关性判断与表达倾向；补事实边界（不临时编造书名、地点、亲身经历）。
3. **角色认知接入**：新增 `src/character-context.js`，按话题检索角色兴趣 / 观点 / 知识 / 偏好 / 当前关注；-user 认知与角色认知分区注入，稳定层固定、其他按相关性选择。
4. **记忆闭环**：新增 `src/episodic-memory.js`，Director 的 `memoryCandidates` / `summaryUpdate` 落盘（`data/runtime/episodic-memories.jsonl`），下一轮按话题检索 top 3 注入；静态 `data/memories.json` 与新增记忆共用检索接口。
5. **状态更新策略**：`state-manager.js` 增加 confirm 置信度强化、低置信度新值只标 uncertain 不覆盖高置信状态。

自测命令：

```bash
npm run test:realtime   # 34 个确定性单测（含角色认知检索、记忆闭环、乱序与状态冲突）
npm run live:smoke      # 真实调用 DeepSeek，跑感冒→股票→康复→纠正→乱序 10 项断言
npm run review:dialogue # 真实 9 轮对话评审，输出 results/dialogue-review-*.jsonl
```

`review:dialogue` 的 JSONL 每轮一行，包含：用户输入 / 回复 / **完整 Generator Prompt** / 注入的用户状态与记忆 / 角色认知快照 / 异步 Director 结果与状态提交 / TTFT 指标。评审脚本每轮从干净状态启动，避免上一轮演练污染证据。

### S3 上下文层修正（第二轮日志审查后）

按外部审查的三个 P0 + 两个 P1 修改，重点从「继续加 Prompt 禁令」转为**修数据边界**：

1. **角色当前活动注入**：`persona.json` 的 `characterState.currentActivities` 是角色当前行为的唯一数据源（带 status/source/updatedAt）；`character-context.js` 在用户问「最近在读什么 / 在忙什么」或话题相关时注入。实测第 7 轮从编造「一本讲咖啡的书」变为回答「正在重读特德·姜的《你一生的故事》」。
2. **字符串展开 Bug**：`toConversationView().currentInterests` 是字符串数组，旧代码把它当 focus 候选对象展开，Prompt 里出现 `{"0":"科","1":"幻"...}`。现在 focus 只取 `current_focus`，字符串/对象分开处理，且不再把 currentInterests 重复当 focus。
3. **Context Relevance Engine**：`src/state-relevance.js`（零 LLM）**不含任何业务词表**，不按类别写 if-else。评分只用通用信号：词法重叠、第一人称自述结构、时间有效性、置信度、话题延续桥接、词级肯否极性、top-N 预算。任意未预设的话题组合走同一套逻辑；判断失败宁可不注入，状态仍完整保留在 StateManager。
4. **记忆召回评分**：`episodic-memory.js` 用平滑 IDF 自动压低高频泛词（无人工词表），叠加词级相关性与 inferred 降权 0.4，相关性不足返回空。
5. **闭环集成测试**：`test/memory-loop.test.js` 用 Mock Director 验证「候选写入 JSONL → 下一轮检索 → Generator Prompt 收到」。

其他：菜单式追问改为正反例表格并允许不提问；前端新增 `clientFirstRenderMs`（点击发送 → 首字真正渲染），区别于服务端 TTFT。

```bash
npm test                # 185 项
npm run test:realtime   # 48 项（含任意话题组合、自述重激活、源码无业务词断言、记忆闭环、历史污染）
npm run live:smoke      # 12 项真实 API 断言（同时验证状态区与历史区无污染、该注入时仍注入）
npm run review:dialogue # 9 轮真实对话，JSONL 每轮含 statesInjected / stateSelection / 完整 Prompt
```

### S4 对话历史相关性（第三个入口）

状态筛选只堵住了一个入口：旧话题还会通过「近期对话」整段进入 Prompt。新增 `src/conversation-relevance.js`，与状态/记忆筛选并列：

- 完整历史始终保留在前端与日志，只有相关轮次进入 Generator。
- 判断信号同样是通用的：词法重叠、话题切换话语标记、观点修正标记、追问/省略表达、时间衰减、通用停词、top-N 预算；源码无业务词表。
- 「对了 / 换个话题」让旧轮次整体降权；「改主意了 / 其实」压低旧表达；「为什么 / 然后呢」保留最近一轮做指代消解。
- 主体隔离：用户问「你为什么喜欢…」这类角色自身问题时，不注入用户记忆。
- 记忆召回收紧：长查询只有单个词命中不召回（避免同词误召回）。

跨层集成测试 `test/context-pollution.test.js` 直接检查真实 `runRealtimeTurn` 产出的完整 Prompt：状态区、记忆区、历史区都不得残留旧话题；用户重新自述时信息要能恢复。

```bash
npm test                # 190 项
npm run test:realtime   # 53 项
npm run live:smoke      # 12 项真实 API 断言
npm run review:context  # 16 轮上下文专项评测（真实 API）
```

### S5 上下文专项评测后的边界修复

- 短查询不再因为「今天」这类低信息词召回历史：时间/语气词降权到 0.2，按**有效证据命中数**判断相关性，末轮加成也要求有效证据。
- 追问识别从单条正则拆成四类通用模式：疑问词开头、疑问词前有称谓（「你为什么…」）、指向上一轮的引用（「你刚才说的…」）、承接省略（「那后来呢」）。
- 观点修正不再等同于话题切换：旧讨论背景保留，只做轻度降权，并在历史区加通用提示「旧观点可能已被用户当前表达修正，以本轮消息为准」；只有实质重叠的轮次才保底留下。
- 跨层测试补齐：验证「话题 A → B → A」时旧话题重新进入 Prompt、中间话题不进入；「重新自述」测试真正断言历史区恢复。
- 新增 `npm run review:context`：16 轮真实对话专项评测，覆盖话题切换、跨轮追问、旧话题回归、观点反转、短查询、同义表达，输出 `results/context-review-*.jsonl`（每轮含完整 Prompt 与三层筛选结果）。

> 已知限制：语义同义表达（「有点蔫」对应「身体不舒服」）仍会漏匹配——专项评测第 11 轮就是反例。没有引入 embedding 或额外同步 LLM 调用，避免牺牲首字延迟。观点反转靠话语标记 + 状态层更新，不是语义理解。

### 真实运行模式（Redis-backed，P0）

从实验台升级为可持续运行的陪伴系统。`PERSISTENCE=local`（默认）保持原实验台；`PERSISTENCE=redis` 启用真实运行模式：

- **Redis 是唯一用户运行时存储**：`user:{id}:profile / states / memories / summary / relationship / sessions / events`、序列 `INCR`、`session:{id}:messages`、角色 `character:{id}:state`，全部按 userId 隔离。状态提交用 WATCH/MULTI 防并发覆盖；记忆按 eventId 幂等；Assistant 回复落会话消息，关闭页面后可从 `/api/history` 继续。
- **真实模型**：Generator 每轮真实流式调用，Director 每轮结束后真实分析，结果写入 Redis；失败只记日志，不用固定答案/默认情绪兜底。
- **可靠异步**：Director 任务写 Redis Stream（`XADD`），worker `XREADGROUP` 消费、成功才 `XACK`；启动时与每 15 秒用 `XAUTOCLAIM` 回收 PEL 超时任务，超过 3 次进死信 Stream；源码与本地版共用状态校验逻辑（`applyStateCandidates`）。多 Worker 部署时同一用户的 Director 顺序仍需按 userId 分区（当前单 consumer 顺序消费）。
- **全链路异步**：实时链路与 Director 对 Redis 的 `getStates / getVersion / search / apply / add` 全部 `await`；本地同步 Mock 仍可复用。
- **用户数据隔离**：Redis 模式不加载 `user_profile.json / memories.json / emotion.json / relationship.json`；画像、记忆、情绪、关系、摘要都从 Redis 读取，静态 JSON 只用于角色人格与角色知识。会话必须 `userId + sessionId` 共同定位，跨用户同名 sessionId 会被拒绝。
- **空白用户**：`data/user_templates/blank_user.json` 只有空字段；`npm run init:user -- test_user_001` 初始化，不再使用预设「阿哲」画像。
- **当前消息不重复**：先读历史，再落本轮用户消息；当前消息只出现在「用户最新消息」区。
- **身份边界**：Redis 模式不从 body/query 读 userId，只接受网关鉴权后注入的 `AUTH_USER_HEADER`（默认 `x-authenticated-user-id`）；配置 `AUTH_SHARED_SECRET` 时还要求 Bearer 凭证。网关必须剥离客户端自带同名 Header。
- **可靠性补丁**：`/api/states` 已 await；Director 入队 Promise rejection 显式捕获并发 `director_error` 事件；`createSession` 用 Lua 原子校验 owner；`addMemory` 用 Lua 原子提交「幂等标记 + 记忆行 + 摘要 + 事件流水」；PEL 恢复有 in-flight 去重、独立恢复 consumer、3 次重试后死信。
- **实体记忆召回**：`memoryCandidates` 可带 `entity/entityType`；宠物名/人名/项目名等单实体即可高置信召回，不受「长查询两词命中」门槛限制。
- **用户认知更新闭环**：Director 可输出 `profileUpdates / emotionUpdate / relationshipUpdate`，代码做字段白名单、置信度、证据校验后写入 Redis；无充分证据就返回空/null。画像/情绪/关系不会因一次闲聊被强行改写。
- **真实模式启动前必须配置 `REDIS_URL`**，并开启 AOF + RDB（Redis 承担持久化，不能当纯缓存）。

```bash
# 1) 配置 .env：PERSISTENCE=redis / REDIS_URL=redis://127.0.0.1:6379
npm run init:user -- test_user_001
npm run start:redis
# POST /api/chat 带 {"userId":"test_user_001","sessionId":"...","message":"..."}
```

**长期陪伴模拟器（P1）**：`npm run sim:companion`。用户由另一个真实模型扮演，私有背景不暴露给陪伴系统；陪伴侧仍走真实 Generator + Director；最后独立 Evaluator 只读评测。`SIM_RUNTIME=redis` 才是真实持久化评测；`SIM_RUNTIME=memory` 仅本地联调，不能作为结论。脚本用可控时钟模拟第 1/3/7/14/21/30 天，无需真实等待。

> 本环境没有 Redis 服务，Redis 模式用内存假 Redis 做确定性单测（隔离、幂等、乱序、记忆闭环、跨会话历史、Stream 队列、PEL 恢复、异步 await、身份边界、原子 Lua 模拟、实体召回），未做真实 Redis 联调/WATCH 并发/AOF 重启验证。`npm test` 211/211。本地联调跑通 12 轮三方真实模型链路；第 31 天模型把猫名「芝麻」误当成食材，随后自行承认串线——评测器给出连续性 4/5、自然度 4/5、编造风险 2/5。

> 实测残留：「是 A 还是 B」式追问仍偶有出现（prompt 约束对中文高频句式效果有限）。

### 对话质量约束（回复形态 + 机器自检）

Prompt 层（`prompts/generator.system.md`，所有模式生效）——三条硬规则，都来自实测反例：

| 规则 | 内容 | 反例（实测出现过） |
|---|---|---|
| **长度与形状** | 默认**两句 25–45 字 = 一句反应 + 一句自己的话**；一轮最多一个问句；禁菜单/导师范儿/总结陈词/复述自己 | 「想起之前看你加班到深夜的样子……这已经是不错的结局了」（138 字） |
| **口语颗粒度** | 每轮至少一个语气标记 / 半句自己的状态 / 一个具体的东西 / 允许话没说完；`persona.voice` 里定义了角色自己的口癖，`notMine` 明确排除傲娇型腔调（哟/哼/切/喂） | 「有啊，红油抄手也是带汤的。」（正确但干） |
| **事实与归属** | 不许从「中午/刚下班」推算钟点；用户给的数字要复述；**自己说过的话不能算到对方头上**；记忆里的人/物属于用户 | 11:29 说成「正午十二点半」且用户纠正后仍复用；「你刚才不是自己说它们是一回事嘛」 |
| **重大决定不助推** | 辞职/分手/借贷等话题，不唱赞歌（「那就顺着心意来」），只帮他把决定想清楚——问一句最关键的，或指出他没算的那一步 | 「我打算辞职了」→「那就顺着心意来，别委屈自己」 |

### 回复形态：分段（segments）+ 情绪节拍（emote）

语音陪伴产品的回复不是「一段话」，而是「1–3 个气口 + 一个非语言节拍」。实测同类产品的单条消息就是 `segments[] + 表情插入点`。

**输出契约**（写在 prompt 里，模型只需遵守两条）：正文按空行分 1–3 段；需要时在**最后单独一行**写 `<<emote:xxx>>`。

**为什么不用 JSON**：JSON 会破坏流式——用户会先看到 `{"segments":[` 的半截括号。用行尾控制标记，正文可以边生成边显示，标记在流式时被 `createControlStripper` 吞掉（支持逐字符到达，正文里的单个 `<` 不会被误吞）。

**情绪集合只有 6 个强情绪**：`happy / playful / shy / sad / surprised / tired`。

> 设计教训：最初把 `warm`（温和）放进集合，模型立刻把它当默认值，覆盖率飙到 **50%**；砍掉「底色类」情绪后回到 **33%**（目标 25–35%）。**节拍是事件，不是底色。**

前端：流式阶段显示纯文本（保首字延迟），`done` 时按 segments 重排为多段依次浮现，并在气泡末尾贴情绪徽标；指标面板显示「回复形态 N 段 · 情绪 xxx」。

代码层（`src/quality-check.js`，零 LLM 成本）——每轮算三项写进 `metrics`，异常时终端告警、前端指标面板可见：

- **`timeConsistency`**：解析回复中的中文/阿拉伯钟点（`十一点半`、`11:29`），同句需含「现在/这会儿/都…了」才判定，容差 45 分钟；不一致打 `mismatch`
- **`replyRepeatChars`**：与上一条助手消息的最长公共子串，≥12 字判定为模板复用
- **`replyChars`**：回复字数（>90 提示偏长）

> 实测：同一组四轮对话，改前 117/138/176/179 字、时延 2.2/7.9/8.8/9.0s、两轮逐字重复 50 字；改后 19/21/39/47 字、1.6/1.5/1.0/1.1s、重复 ≤2 字。

### 角色主体性（Character Agency，E 模式）

核心思想：**用户认知与角色认知是两套独立数据**——用户喜欢 RPG 不代表角色也喜欢。

| 数据 | 文件 | 性质 |
|---|---|---|
| 用户认知 | `user_profile.json` / `memories.json` / `emotion.json` / `relationship.json` | 关于**用户**的画像、经历、情绪、关系 |
| 角色认知·稳定层 | `character_core.json` | 角色是谁、价值观、偏好、**观点强度策略**（strong/lean/uncertain 何时用哪种） |
| 角色认知·动态层 | `character_state.json` | 角色当前关注（currentInterests）、观点（currentOpinions，带 stance/reason/confidence）、待续话题（openTopics）、近期贡献、主动度默认值 |
| 表达层 | `persona.json` | 怎么说话（语气/风格/边界）——与「怎么想」分工 |

Director 在 E 模式额外输出 `characterContribution`：`hasContribution` / `topic` / `stance` / `basis` / `strength`（strong/lean/uncertain/none）/ `initiative`（low/moderate/high）/ `initiativeMove`（none/share_opinion/continue_topic/explore/share_interest）。Generator 把它当**候选而非任务**，不合适就不说；同时硬约束禁止「每句话都塞我觉得」这种新的模板化。

**验收用例**：`data/test_cases.json`（六类场景：稳定偏好 / 观点分歧 / 无明确问题 / 建议型无聊 / 多轮一致性 / 信念修正）。三个量化指标：**角色自主表达率**（适合表达观点的场景里是否真的贡献了想法）、**观点一致性**（不同问法下立场是否连续）、**自然交流度**（主动表达是否自然，而非为展示人格刻意堆内容）。每轮 `metrics.*` 记录 `characterHasContribution / characterInitiative / characterMove / characterStrength / characterTopic`，可直接从 `results/*.jsonl` 统计。

**已知边界**：`character_state` 第一阶段为静态种子 + 手动维护，未做自动写入——自动更新（post-turn worker 提取观点变更）需限制单轮变更幅度并记 changelog，否则会观点漂移（参考 Shikigami Persona Evolution 的 0-2 处变更 + 可回滚模式）。

### R 模式的路由引擎（双实现，自动选择）

- **规则引擎**（默认，零成本）：安全词表（强制认知路径）→ 情绪词表 → 记忆/个性化词表 → 问候/应答模式 → 长度判断 → 不确定时保守走认知路径。每条路由结果带理由与置信度，前端「路由决策」卡片可见。
- **百炼决策模型**（可选）：`.env` 配置 `DECISION_WORKSPACE_ID` 后启用 `decision-model-preview`（TypeSafe System One 协议，~50ms）——一次前向同时返回路径 choice 与安全信号 noul 的概率分布与置信度；决策模型不可用时自动降级规则引擎。开通方式：百炼控制台开通业务空间并获取 WorkspaceId。

## 目录结构

```
experiment/
├── public/            # 前端（单页，原生 JS/CSS，离线可用）
├── data/              # 静态数据：persona / user_profile / memories / emotion / relationship
│                      #   + character_core（角色稳定认知）/ character_state（角色动态认知）/ test_cases（主体性用例）
│   ├── character/     # 学习系统数据：core / interest_seeds / state / knowledge / beliefs / queue / history
│   └── research/fixtures/  # 本地研究资料（模拟网页，含低质量与提示注入样本）
├── scripts/           # demo-learning.js（自主学习闭环）· seed-nebula / seed-companionmem / compare-memory
├── src/learning/      # curiosity-engine / research-pipeline / reflection-engine / evolution-evaluator / commit-evolution / rules / store
├── schemas/           # director-brief.schema.json（C/D/E 由代码派生变体）+ r-brief.schema.json（R 的极简 Brief）
├── prompts/           # director.system.md / generator.system.md
├── src/
│   ├── server.js        # 原生 node:http：静态文件 + API（/api/chat SSE、/api/data）
│   ├── orchestrator.js  # 编排：上下文组装、调度、校验、降级、指标、日志
│   ├── director.js      # Director 调用、JSON 提取、修复重试；D 模式裁剪策略段
│   ├── generator.js     # Generator 消息组装（A/B / light / fast / C-D-E 四套）与流式生成
│   ├── quality-check.js # 回复自检：时间一致性（中文钟点解析）+ 自我复述（最长公共子串）
│   ├── reply-format.js  # 回复形态：流式控制标记过滤 + 分段（segments）+ 情绪节拍（emote）
│   ├── nebula-client.js # Nebula 本地记忆引擎适配层（四臂召回，零依赖）
│   ├── model-client.js  # DeepSeek OpenAI 兼容客户端（原生 fetch，thinking 默认 disabled，prompt cache usage）
│   ├── context-assembler.js / state-manager.js / async-director.js / realtime-turn.js  # S 模式新架构四模块
│   ├── validators.js    # Ajv 校验、记忆白名单校验、JSON 提取
│   ├── console-logger.js # 控制台模型 IO 调试日志（完整上下文/返回/耗时）
│   └── logger.js        # JSONL 实验日志（results/session-*.jsonl）
├── results/           # 运行时写入的实验日志
└── .env.example       # 环境变量样例
```

## API

- `POST /api/chat`：`{message, mode: "A"|"B"|"C"|"D"|"E"|"R", history: [{role, content}], includeThinking?: boolean, enableSearch?: boolean}`，响应为 SSE 流，事件序列：`stage(director)` → `reasoning`(多次，仅开启思考时) → `brief` → `stage(generator)` → `reasoning`(多次，仅开启思考时) → `delta`(多次) → `done`；出错发 `error`。A/B 模式跳过 director/brief 两步。后端无状态，历史由前端传入。
  - `includeThinking`（默认 false）：开启 qwen3.7 思考模式（`enable_thinking: true`），Director 与 Generator 的思考过程通过 `reasoning` 事件实时流出（`{text, source: "director"|"generator"}`），前端展示在回复气泡上方的「思考过程」折叠区。注意：思考会显著增加耗时与 token 消耗，默认关闭。
- `enableSearch`（默认 false）：开启**联网搜索工具模式**（对齐 Yodada 的 function calling 设计）——Generator 挂载 `web_search` 工具（阿里云 IQS 统一搜索，需配置 `IQS_API_KEY`），模型按工具描述中的调用原则**自主决定是否搜索**；搜索结果以「标题/来源/链接/摘要」Markdown 回填（前 5 条，带来源）。适用场景：实时资讯、新闻、特定实体查询、用户明确要求搜索；闲聊与情绪陪伴不会触发搜索。工具调用过程经 `tool_call` / `tool_result` 事件实时可见（前端显示「🔧 正在联网搜索…」状态条）。
- **时间工具**（始终挂载，零成本）：`getLocalTime` function calling 工具（模型按需查询当前本地时间，含星期与时区）；与每轮的运行时时间注入（见下）构成双保险——同 Yodada 的 TimeSituationInjector + TimeFunctionProvider 设计。
- **运行时时间注入**（始终开启，无需参数）：每轮对话的 Director 与 Generator 输入中自动注入「当前时间（系统运行时时钟，UTC+8）」——涉及时间判断（今天星期几/现在几点）一律以此时钟为准，模型不会用训练数据或静态记忆充当当前时间。
- **Nebula 本地记忆**（`MEMORY_SOURCE=nebula` 时启用，优先级最高）：接入 [yb-zhai/agent-memory](https://github.com/yb-zhai/agent-memory) 的零依赖本地引擎——**四臂召回**（词法 TF-IDF / FSRS 激活衰减 / 图扩散 2 跳 / 画像），纯 Node.js + JSONL，不联网、不调模型、不烧 token。实测召回 p50 **0.2ms**。领域同义词走 `data/nebula-synonyms.json`（纯词法不懂「猫→芝麻」，必须靠这份词表补）。接入代码：`src/nebula-client.js`；对比脚本：`npm run compare:memory[:syn]`。
- **CompanionMem 长记忆**（配置 `CM_API_URL` / `CM_API_KEY` 后启用）：C/D/E/R 模式的 Director 候选记忆从 Yodada 生产同款 CompanionMem 服务实时召回——记忆带 **L0 原始对话 / L1 蒸馏摘要分层**、归属人、事件时间、置信度元信息；recall 响应的 **context 分区**（state：心情/身体/压力；relation_state：态度/信任/亲密/冲突/边界）有值时会覆盖 Director 输入中的静态情绪/关系数据（无值时保持 `data/emotion.json` / `data/relationship.json` 兜底）。

> 两套记忆源的实测对比见 `analysis/记忆引擎对比-Nebula-vs-CompanionMem.md`：同一份 26 条语料、12 道标注题，纯词法 Nebula 与 CompanionMem 命中打平（75% vs 75%），但 Nebula 快 340 倍、负样本干净返回空；补领域同义词后 Nebula 到 100%。
  - **默认测试设备**：`CM_AGENT_ID` 未配置时自动使用写死的测试设备 `c8:47:8c:de:ad:01`（与生产记忆完全隔离），并**默认开启写入闭环**——实验台的每轮对话会异步写入并触发服务端蒸馏（L0→L1），后续轮次即可召回，形成「对话→记忆→召回」的自演化测试体。
  - 接 Yodada 生产设备时显式配置 `CM_AGENT_ID`（此时写入必须显式 `MEMORY_WRITE=on`，防止污染生产记忆库）。
- **Mem0 长记忆**（配置 `MEM0_API_URL` / `MEM0_API_KEY` / `MEM0_AGENT_ID` 且 CM_* 未配置时启用）：Director 候选记忆从 Mem0 实时检索（Yodada 上一代记忆方案，扁平记忆无分层，top 8 / threshold 0.3）。未配置任何记忆服务时使用静态 `data/memories.json`（A/B 对照组始终用静态数据，保证实验可比性）。当前轮实际使用的记忆源会显示在启动横幅与 JSONL 日志的 `memorySource` 字段（`companionmem` / `mem0` / `static`）。
- `GET /api/data`：返回全部静态数据 JSON（前端「数据」面板用）。
- `POST /api/reset`：后端无会话状态，重置在前端本地完成，此接口仅返回确认。
- `GET /api/states?userId=default[&status=active]`：S 模式持续状态查询；`status=all` 可看 resolved / retracted / uncertain 等历史状态。响应含 `version` 与带来源、置信度、版本的 `states` 数组。
- S 模式 SSE 事件序列：`message_start`（含上下文快照与活跃状态数）→ `delta`* → `done`（含 TTFT 与一次调用标记）。异步 Director 完成后发 `state_update`（通常流已关闭，前端改为轮询 `/api/states`）。
- `POST /api/memory/reset`：**清空默认测试设备（c8:47:8c:de:ad:01）在 CompanionMem 的全部记忆**——测试前重置用（前端「清空测试记忆」按钮）。安全限制：当前配置了非默认 `CM_AGENT_ID`（如 Yodada 生产设备）时返回 403 拒绝，清生产记忆请走 Yodada 侧管理。

每轮会写入 `results/session-YYYYMMDD-HHmmss-SSS.jsonl`（时间戳到毫秒，同一秒内的多个请求不会合并到同一文件；测试运行时写入系统临时目录，不污染 `results/`）：`{timestamp, mode, message, brief, validation, reply, metrics, directorRawOutput, directorReasoning, generatorReasoning}`。metrics 包含 directorLatencyMs、generatorFirstTokenMs、totalLatencyMs、directorTokens / generatorTokens、estimatedCostCNY、degraded、retries；开启思考时 directorReasoning / generatorReasoning 记录思考全文，便于事后分析。

## 角色自主学习与人格演化（Phase 0）

角色不再只靠手写状态：它可以「研究 → 反思 → 演化」，但**核心人格不可被学习流程改写**。

### 闭环

```
对话事件 → Curiosity Engine（候选 + 5 维评分）
        → Research Pipeline（本地 fixture 模拟网页；注入检测）
        → Reflection Engine（候选知识 / 兴趣证据 / 观点更新建议）
        → Evolution Evaluator（approve / hold / reject，六项检查）
        → Commit（版本 + diff + 快照，可回滚）
        → 对话视图（E 模式读取已提交状态）
```

### 命令

```bash
npm run demo:learning           # 完整闭环演示（仅内存，不写盘）
npm run demo:learning:persist   # 同上，且把演化结果写入 data/character/
npm run reset:character         # 从最早快照回滚到 version 0（追加 rollback 记录，不删历史）
npm run test:learning           # 好奇心/研究/兴趣形成/观点修正/人格边界/数据隔离
npm run test:evolution          # 演化提交与回滚
```

### 数据布局（学习系统）

| 路径 | 内容 | 是否可自动演化 |
|---|---|---|
| `data/character/character_core.json` | 身份、气质、价值观、边界、learning_policy、**locked_fields** | ❌ 锁定（reject） |
| `data/character/interest_seeds.json` | 兴趣种子（只是「愿意探索」的方向） | ❌ 由产品配置 |
| `data/character/character_state.json` | 兴趣（seed/emerging/established）、当前关注、待续话题 | ✅ 有门槛 |
| `data/character/character_beliefs.json` | 观点（审美/价值/解释），带证据链与修订历史 | ✅ 有门槛（价值判断须人工审核） |
| `data/character/character_knowledge.json` | 知识条目（必须可追溯到 source_ids） | ✅ |
| `data/character/curiosity_queue.json` | 研究候选队列 | ✅（生成） |
| `data/character/evolution_history.json` | 每次演化的 diff、证据、前后快照 | 只增不改 |
| `data/research/fixtures/*.json` | 本地研究资料（模拟网页，含低质量与注入样本） | ❌ 只读 |

### 关键门槛（`src/learning/rules.js` 可调）

- **兴趣形成看「有效证据」而非次数**：`seed → emerging` 需 ≥3 条有效证据且 ≥3 次研究、跨度 ≥2 天；`emerging → established` 需 ≥4 条有效证据 + ≥5 次研究、跨度 ≥3 天。
  - 有效证据 = `quality ≥ 0.6`，`quality = 来源多样性 50% + 是否带来新知识 50%`。**反复读同样几篇文章只会得到 quality 0.5，不计入有效证据**（防止刷出虚假兴趣）。
- **新领域可形成兴趣**：不在 `interest_seeds` 中的主题（如天文学）由「自主联想」派生 → 研究 → 证据先进 `state.pendingInterests`（候选区）累积 → 达标后转正为 `emerging`。
- **观点关系五态**：`SUPPORT / CHALLENGE / CONTRADICT / IRRELEVANT / UNCERTAIN`（关键词重叠 + 极性比较的确定性启发式，Phase 1 换语义模型）。`IRRELEVANT` 保证「同领域但不同命题」不会被当成观点冲突。
- **观点修订状态**：`unchanged / under_review / revised / uncertain`。登记反向证据只把观点置为 `under_review`，**不会假装已修正**；只有提供新表述（人工/模型）并批准后才变 `revised`。
- **知识入库（三通道）**：`claims`（来源主张）、`facts`（抽取式陈述，标 `claim_type=extracted_fact`）、`unknowns`（未解决问题）；都必须带 `source_ids`，低质量来源只入 `uncertain`。
- **注入防护**：命中注入模式（中英文指令、HTML 注释、改写 core 等）→ 整篇丢弃，内容**不进入 claims**，只留审计记录。
- **核心身份**：`character_core.locked_fields` 内任何变更一律 `reject`；非锁定字段 `hold`。
- **预算与去重**：近 7 天研究过的子主题跳过；单次研究最多 3 个来源、单来源最多 5 条 claim。

### 演化历史存储

`evolution_history.json` 不再每版保存全量快照：

- 平时只记 **diff + 本次变更 payload**（可重放）
- v0 基线 + 每 5 个版本保存一次完整快照
- 回滚 = 从「≤目标版本的最近快照」重放 diff
- 版本语义：`revision` **永远递增**（含 rollback），`activeSnapshotVersion` 表示当前生效的认知版本

### 与对话的集成

`.env` 配置 `CHARACTER_STATE_SOURCE=learning`（当前已配置）后，E 模式的角色状态来自学习系统的**已提交**状态（经 `toConversationView` 映射，不含候选研究结果）；设为 `static` 则用 `data/character_state.json` 手写基线。启动横幅显示来源、演化版本、兴趣/观点/知识条数。

**知识进入 Generator**：`character_knowledge` 全量加载，但**每轮按用户消息检索 top 3 注入**（`retrieveKnowledge`），不全量塞 prompt；无关话题检索为空时不注入（前端指标面板显示「注入角色知识 N 条」）。

> 实测（v9 状态：科幻文学 established + 天文学 emerging + 41 条知识）：
> - 问「你怎么看科幻作品里那些时间设定」→ 注入 3 条知识，回复用上了「好的时间设定应该让读者合上书后还想：如果是我会怎么选」这个学到的判据，并表达「为了反转而反转是偷懒」的立场；
> - 问「我们看到的星星是现在的吗」→ 注入 2 条天文学知识，回复用「光速有限 → 看到的是过去的宇宙」作答——**这是角色自主形成的新兴趣**；
> - 问「今晚吃什么」→ 注入 0 条（不硬塞）。
> - C 模式（无角色状态）对同一问题只会泛泛谈阅读感受——主体性净增量的可观察差异。

## 已知边界

- 学习系统目前由脚本手动驱动（`npm run demo:learning:persist`），**尚未接入对话后的自动入队**（Phase 1 的 PostTurn Learning Worker）；研究使用本地 fixture，未联网。
- 静态数据不演化：记忆、情绪、关系不会随对话自动更新（beliefUpdateRequired 仅记录在 Brief 中）；E 模式的角色状态来自学习系统的已提交版本（非每轮更新）。
- Director 校验两次（含一次带错误回传的修复重试）仍失败时，保守降级为 A 组单模型方式生成，绝不让 Director 的 JSON 直接面向用户；前端会出现黄色降级提示条。
- 成本估算为近似值：流式响应若供应商未返回 usage 则记 0 并标注 unknown。
- 后端无会话状态：一次 /api/chat 请求即生成一个 session 日志文件。
- 记忆候选集中刻意包含过期（expired）、相互冲突（disputed）与推断（inferred）记忆，用于观察 Director 的甄别能力。

## 常见问题

- **启动报 401 / 调用返回 401**：API Key 错误，检查 `.env` 中的 `DEEPSEEK_API_KEY`。
- **报错「supported API model names are deepseek-flash, deepseek-v4-pro」**：`deepseek-v3.1-flash` 已下线，改为 `deepseek-flash`（默认）或设置 `DEEPSEEK_MODEL=deepseek-v4-pro`。
- **思考模式**：DeepSeek-V4.1-Flash 默认开启思考，本项目每次请求显式传 `thinking: {type:"disabled"}`，避免 reasoning 抢首字；勾选顶栏「显示模型思考」后改为 `enabled`，思考过程实时展示在回复气泡上方。
- **Prompt Cache**：实测 `cached_tokens` 有命中（S 模式一轮输入 1753 token 中 1536 命中），固定前缀稳定是关键，不要把时间/状态写进 system。
- **开启思考后明显变慢且更贵**：正常现象——模型先思考再输出，思考 token 也计费（实测 C 模式一轮约 40-60 秒、成本约为不思考的 4 倍）。观察过程用，日常对照实验建议关闭。
- **响应变慢**：Director 校验失败会触发一次修复重试，指标面板的「Director 修复重试」次数可见；连续失败会降级。
