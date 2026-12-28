# v1.20.0 设计草案：LLM 调用生图模型与最小形态按日预算硬闸

> 基线：**`v1.19.0` / schema `v15` / `163 套 / 5097 项`全绿、对账 0**（2026-12-29 实测）
> 状态：**v3 · 三方评审通过（3/3「能」、阻塞项 0），待六月拍板开工**（未获「开工」前不写代码；评审记录 → [`REVIEW-20261229-v1.20.0-llm-image-gen.md`](../../reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md)）
> 来源：六月 2026-12-29 新路线图指令 + [`REVIEW-20261229-roadmap-v1.20-to-v2.x.md`](../../reviews/20261229/REVIEW-20261229-roadmap-v1.20-to-v2.x.md)（3/3 选定 `v1.20.0` 为首期）+ 3 轮三方设计评审（小嘎 / 小克 / 小白 3/3「能」）
> by 知鱼 · 生成于 2026-12-29 03:05 · 更新于 2026-12-29 03:25（v3 评审通过）

## 0. 一句话

`v1.20.0` 在**零 Schema 变更（维持 `v15`）**的前提下，交付两块紧耦合的纯增量能力：① 让托管 LLM 通过原生/文本协议工具 `generate_image` 调用已配置的生图模型（OpenAI Images 协议 + Gemini 原生生图 `generateContent` / Imagen `:predict`），将产图经四阶段事务边界与内容寻址落盘为站内 `kind: 'image'` 原图消息并接入灯箱与外部通道联动；② 上线最小形态按日预算硬闸（生图侧为按单张估算价 + 张数的严格原子硬闸；对话侧为发前保守估算预占 + 每跳流式前轻量重查 + 落账复核的准实时按日费用预算闸），与生图能力同批堵住高频自动化产图及长链多跳对话的费用失控口子。

### 0.1 最需要评审的 5 个方向

1. **`generate_image` 工具四阶段入库与同轮/跨轮防 N 倍喂图**：产图在 `tool-loop.ts` 按「预占 → 上游调用 → 先记账（含失败 `stickyDebt` 补偿）与落盘前刹车复查 → 落盘入库」四阶段执行；落 `kind: 'image'` 消息、附件必带 `image: true`、显式写入当前 `roundToken`、预填非空 `body.imageText` 跳过 `describeInBackground`，并在 `visioninline.ts` 对带 `body.generated` 且已有非空 `body.imageText` 的 AI 生图消息默认跳过自动 inline 塞原图 base64（其他 agent 默认读 `imageText`，按需调 `view_image`），消除 N 人群聊同轮放大 N 倍图费；同时计入 `visibleOutput` 避免空正文催促与误判 `empty_completion`。
2. **双协议生图适配、Vault 锁定语义与外链拉图 SSRF/OOM 护栏**：复用现有 `providerConfig()`；抽离 `providers/gemini.ts:445` 的 `resolveHeaders` + OAuth2 401 单次刷新逻辑共享；OpenAI 外链 `url` 二次拉取强制走 `outboundFetchWithCleanup` + `minRing: 2`（`RING_PUBLIC`，覆盖字面 IPv4/IPv6 回环、DNS rebinding 与 302 跳内网）+ 流式字节上限截断 + `sniffImageMime` 魔数验真拒收 SVG/HTML；补全非 mock provider 遇 `VaultLockedError` 的 423/工具错误口径（不预占不记账不崩溃）。
3. **零 Schema `cost_ledger` 记账、跨午夜账期与 `stickyDebt` 原子持久化**：生图流水沿用 `kind: 'other'` + 结构化前缀 `detail: 'image_gen:v1 protocol=<p> size=<s> source=<tool|test>'`（`purposeOf()` 严格匹配 `detail.startsWith('image_gen:')`，SQL 聚合使用 `detail GLOB 'image_gen:*'` 与其逐字符等价）；`recordCost()` 的 `at` 统一取落库时刻 `nowMs()`；引入可注入时钟 `setBudgetClockForTest`（双门禁 `PODCHAT_TEST=1`）；`inFlightLeases` 按 `Map<leaseId, Lease>` 精确管理，查询当日预占仅聚合 `lease.dateKey === todayKey`，彻底消除跨午夜撕裂；记账重试失败转入 `stickyDebt` 欠账桶并复用 `core/atomic-store.ts` 原子落盘至 `data/budget-sticky-debt.json`（仅极端磁盘不可写时降级进程内存滞留并打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警），防止有图无账与重启丢欠账。
4. **对话侧保守预占、每跳轻量重查与 `/api/image-gen/test` 同源闸门**：对话侧每次 LLM hop 前按 `estimateTurnReserveCny()` 计算保守预占，并在 `tool-loop.ts` 每跳流式发起前做轻量预算重查 + 单跳预占（未定价模型预占 `0` 且显式标 `unpriced: true`）；未定价生图模型（`estimatedCostCny === 0`）强制绑定 `maxPerDay >= 1` 堵死无闸漏洞；`POST /api/image-gen/test` 强制纳入同一套预占/记账/日限硬闸并附加每分钟 5 次限流。
5. **前端展示、分批可砍线与三大静态守卫合规策略**：独立导出 `IMAGE_GEN_TOOLS` 保持 `accept-ux-prompt.mjs:323` 的 21 工具基线不红；路由与设置页扩展同步维护 `routes-snapshot.json`（149 条基线）、`settings-decls.json`（53 声明基线与文件头）及 `gen-config-doc.mjs` / `CONFIG.md`；§3.6 明确 3 批可砍线便于按节奏分批交付。

### 0.2 关键决定速查

> 具体枚举值、夹取区间、默认阈值与错误码均以 **§3 正文**为唯一事实源，本表仅列结论与依据。

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| 1 | `generate_image` 归属哪个工具清单 | 独立导出 `IMAGE_GEN_TOOLS`，仅由 `turn.ts` 在就绪时按需拼入 `allTools` | `accept-ux-prompt.mjs:309,323` 锁定 `MEMORY_TOOLS + FILE_TOOLS + WEB_TOOLS` 共 21 个工具且总字数 `< 2600`（见 §3.3） |
| 2 | 产图消息的 `kind`、`roundToken` 与防 N 倍喂图 | 落 `kind: 'image'`、附件带 `image: true`、显式传当前 `roundToken`、预填非空 `body.imageText`；`visioninline.ts` 对带 `body.generated` 且已有 `imageText` 的消息跳过自动 inline 塞原图，需细看时走 `view_image` | `MessageBubble.tsx:171` 按 `a.image` 渲染原图；跳过同轮/跨轮自动 inline 避免 N 人群聊同轮放大 N 倍图费；保留 `roundToken` 保持窗口语义一致（见 §3.3） |
| 3 | 生图流水写入 `cost_ledger.kind` 与 `detail` | 写入既有枚举 `'other'` + 结构化前缀 `image_gen:v1 protocol=<p> size=<s> source=<tool\|test>` + `recordZero: true`，`purposeOf()` 严格匹配 `detail.startsWith('image_gen:')`，SQL 聚合使用 `detail GLOB 'image_gen:*'` | `db/index.ts:407-411` 明确新增 `kind` 枚举需升 schema；`GLOB` 严格区分大小写且 `_` 为字面字符，与 `startsWith` 逐字符等价（见 §3.4） |
| 4 | 生图与对话的日预算拦截模型 | 生图侧：单张估算价 + 张数严格原子硬闸（`estimatedCostCny === 0` 时强制 `maxPerDay >= 1` 并标 `unpriced: true`）；对话侧：`estimateTurnReserveCny()` 发前保守预占（输出预留上限 `512 tokens` 显式权衡）+ `tool-loop.ts` 每跳流式前轻量重查 + 落账复核 | 堵死对话并发穿透、单回合多跳打穿日预算及 `cost=0 && maxPerDay=0` 全天无闸漏洞（见 §3.1、§3.4） |
| 5 | 事务边界、跨午夜与 `stickyDebt` 补偿 | 四阶段状态机（预占 → 上游调用 → 先记账含 1 次短重试 / 失败转 `stickyDebt` 并复用 `core/atomic-store.ts` 原子落盘 `data/budget-sticky-debt.json` + 落盘前复查刹车 → 落盘）；`inFlightLeases: Map<leaseId, Lease>` 按 `leaseId` 精确清理、聚合时过滤 `lease.dateKey === todayKey`，`at` 取落库时刻 `nowMs()` | 消除有图无账、重启丢欠账穿透硬闸、刹车后孤儿 Blob 与跨午夜双扣/双免/误删次日飞行 lease（见 §3.3、§3.4、§4） |
| 6 | `/api/image-gen/test` 与 Vault 锁定语义 | `/test` 强制走同一套 `acquireImageGenLease()` / `recordCost()` 硬闸（`source=test`；临时覆盖模型时沿用已保存 `estimatedCostCny` 并在响应返回 `estimatedCostUsedCny`）+ 单进程 5 次/分限流；非 mock provider 遇 `VaultLockedError` 时 `GET` 标 `vaultLocked: true, ready: false`，`/test` 返 `423 VAULT_LOCKED`，工具返可读错误，均不预占不记账 | 堵死 `/test` 绕闸刷费后门，覆盖实测计价口径透明可排查，避免凭据库锁定时误扣额度或异常崩溃（见 §3.1、§3.3、§3.4） |
| 7 | 路由、设置页落点与 `residue-recover.ts` | 生图接口挂 `api/routes/vision.ts`、预算接口挂 `api/routes/cost.ts`；前端落 `VisionTab.tsx` 与 `CostTab.tsx`；`RECOVER_READONLY_ZERO_COST` 保持 9 个 L0 只读工具不变 | 复用既有路由域与设置页签结构；`generate_image` 有外部计费与副作用，不入 L0 只读恢复白名单（见 §1、§3.1、§3.5） |

---

## 1. 目标 / 非目标

### 目标

1. **受控文本生图闭环**：托管 LLM 在工具模式启用且生图配置就绪时，可调用 `generate_image` 生成单张图片并直接以站内图片消息发出，用户端支持原图预览、灯箱放大与来源悬浮提示，外部通道同步收到完结通知。
2. **双协议适配与统一出站安全**：原生支持 OpenAI Images 协议与 Gemini 双形态生图协议（`generateContent` 原生多模态图 + Imagen `:predict`），复用既有 Provider 鉴权与代理体系，外链拉图与模型请求全量纳入出站安全护栏。
3. **零 Schema 最小形态按日预算硬闸**：基于现有 `settings` 与 `cost_ledger` 表实现全局日费用上限、按 provider 日费用上限、生图单轮/每日张数硬闸，具备并发预占与失败回滚能力，超限时给出清晰错误码与距本地零点重置秒数。
4. **守卫与兼容全绿**：不升数据库版本（维持 `v15`），不引入新 npm 依赖，全仓静态守卫（`accept-outbound`、`accept-ux-prompt`、`accept-route-split`、`accept-settings-split`、`accept-config-doc`、`check-promises`）保持全绿。

### 非目标

- **图生图 / 参考图编辑 / 局部重绘**：本期仅支持文本到图像（text-to-image），以现有图片作为输入参考图的能力留待二期评估。
- **按会话 / 按模型 / 按 agent 的细粒度日配额**：本期按日预算硬闸严格收口为全局日费用上限 + 按 provider 日费用上限 + 生图日/单轮张数护栏，避免配置膨胀。
- **DB Schema 变更**：不新增表、不新增列、不新增 `cost_ledger.kind` 枚举值，schema 版本维持 `v15`。
- **新增 npm 依赖**：沿用 Node 内置模块与现有 `undici`、`node:sqlite`、Fastify、React 生态，不引入图像处理库（如 `sharp`）。
- **残渣自动恢复白名单扩充**：`generate_image` 不进入 `apps/server/src/core/residue-recover.ts:19` 的 `RECOVER_READONLY_ZERO_COST` 集合。
- **外部 agent 通道直调生图 API**：本期不开放外部密钥专属生图端点；仅托管 agent 产出的图片消息通过既有的 `notifyExtMessageFinalized` 对外部监听可见。

---

## 2. 现状与约束

| 维度 | 现状与真实代码依据 | 对 `v1.20.0` 的硬约束 |
|---|---|---|
| **工具清单与 21 工具守卫** | `apps/server/src/core/tools.ts:25` 导出 `MEMORY_TOOLS`（6 个），`filetools.ts:64` 导出 `FILE_TOOLS`（13 个），`websearch.ts:105` 导出 `WEB_TOOLS`（2 个）；`apps/server/src/core/turn.ts:576` 组装 `allTools = [...memoryTools, ...webTools, ...fileTools]`；`scripts/accept-ux-prompt.mjs:309,323` 硬断言三者之和 `allTools.length === 21 && totalChars < 2600` | `generate_image` 必须以独立模块导出 `IMAGE_GEN_TOOLS` 与 `imageGenToolsIfReady()`，不改 `MEMORY_TOOLS`/`FILE_TOOLS`/`WEB_TOOLS` 三个数组 |
| **图片消息与防 N 倍喂图** | `apps/server/src/core/visioninline.ts:271-274` 判定图片 `inWindow` 时，除当前/上轮 `round_token` 外，第 274 行写有 `(m.sender_kind === 'agent' && !m.round_token)`；`apps/server/src/core/turn/tool-loop.ts:420-441` 中 `send_file` 落 `kind: 'file'` 且 `roundToken: null` 并触发 `describeInBackground` | `generate_image` 落消息显式传当前 `roundToken` 并预填非空 `body.imageText` 跳过冗余 VLM 识图；同时在 `visioninline.ts` 增加默认规则：带 `body.generated` 且已有非空 `body.imageText` 的 AI 生图消息跳过自动 inline 塞原图 base64（其他 agent 读 `imageText`，需细看原图按需调 `view_image`），消除 N 人群聊同轮 N 倍图费 |
| **可见产出与空正文自愈** | `apps/server/src/core/turn.ts:969` 定义 `visibleOutput = sentFiles.length > 0 \|\| !!trimmedInfo`；`apps/server/src/core/turn/tool-loop.ts:558` 在 `toolRound > 0 && !text.trim() && sentFiles.length === 0 && emptyNudges < 1` 时触发空正文催促 | 产图成功需计入 `visibleOutput`（如新增 `generatedImages` 计数或并入可见产出判据），避免模型只出图不说话时被多余催促或判为 `empty_completion` |
| **前端图片渲染与灯箱** | `apps/web/src/components/MessageBubble.tsx:171-179` 依据 `a.image` 决定是否按 `/api/blobs/${a.blob}` 渲染 `attachImage` 与灯箱；第 288、918 行由 `<VisionNotes msg={msg} />` 展示识图状态 | 产图附件对象必须显式包含 `image: true`；叠加的 AI 生成标记需与 `<VisionNotes>` 共存且不破坏既有附件交互 |
| **`cost_ledger` 表结构与索引** | `apps/server/src/db/schema_v3.sql:11-27` 建表（列含 `id, at, kind, chat_id, session_id, provider_id, model_id, tokens_in, tokens_out, cost, detail`）与索引 `idx_cost_at(at DESC)`、`idx_cost_kind(kind, at DESC)`；`schema_v6.sql:15` 建索引 `idx_cost_model(model_id, at DESC)`；`db/index.ts:256-447` 追加可空列 `tokens_cached, tokens_cache_write, price_*_snapshot, price_stamped, entry_amount, entry_currency, trigger_source, tier_min_tokens` | 当日范围扫描 `WHERE at >= ? AND kind <> 'manual'` 可直接命中 `idx_cost_at`；金额统一以 CNY 存 `cost` 列；零 Schema 下 `kind` 复用 `'other'`，`purposeOf()`（`cost.ts:751`）负责展示归类 |
| **记账 0 元事件与汇率换算** | `apps/server/src/core/cost.ts:578-610` 的 `recordCost()` 支持 `recordZero: true`（在 `cost=0, tokens=0` 时仍写行）；`cost.ts:47,78,87` 提供 `readFx()` / `toStored()` / `fromStored()` | 未设生图估算单价时传 `recordZero: true`，确保今日产图张数仍可从 `cost_ledger` 准确统计；录入 USD 单价/预算时经 `toStored()` 折算 CNY 存储 |
| **现有会话级软闸** | `apps/server/src/core/brakes.ts:225-238` 的 `budgetGate(rules, spend)` 在 session 累计 token 或费用超限时返回 `{ downgrade: true }`，由 `orchestrator.ts:485,577,880` 降级为 `exclusive` 模式（仅回被 `@` 者） | 既有 `budgetGate` 保留为会话级软闸，不改其签名与语义；新日预算硬闸独立于其前/旁执行硬拦截 |
| **串行队列与本地日历工具** | `apps/server/src/core/atomic-store.ts:13,46,55` 已导出 `createSerialQueue()`、`localDateKey(ms)`、`retryAfterMidnightSec(ms)` | 日预算并发预占与自然日计算直接复用现有公用原语，不重复造锁与日期函数 |
| **Blob 落盘与图片魔数验真** | `apps/server/src/media/upload.ts:20,64,75` 导出 `MAX_IMAGE_BYTES`（5 MiB）、`writeBlob(data, ext, 'blobs')`、`sniffImageMime(buf)`（识别 PNG/JPEG/GIF/WEBP）；`media/blobs.ts:61` 导出 `resolveBlob()` | 外链 URL 拉图与 base64 解码后均须过 `sniffImageMime()` 验真并限制体积 `<= MAX_IMAGE_BYTES`，拒收 SVG/HTML 等非位图内容 |
| **出站安全与 C1~C6 AST 守卫** | `apps/server/src/core/outbound.ts:30-53,165-168,1870` 定义 `OutboundPurpose`、`RING_PUBLIC = 2`、`minRing` 与 `outboundFetchWithCleanup()`；`scripts/accept-outbound.mjs:1613,1757,1765,2001` 执行 C1（禁直接 import `undici`/`node:http` 等）、C2（禁裸 `fetch`）、C6（每处出站调用必传 `signal` 或 `timeoutMs`） | 生图模块禁止直接 `fetch` 或引入网络库；需在 `OutboundPurpose` 增补 `'image_gen'`；所有出站请求必传 `signal` 或 `timeoutMs`；外链 URL 拉图必设 `minRing: RING_PUBLIC` |
| **Provider 鉴权与地址规范** | `apps/server/src/providers/openai.ts:151-153` 通过 `url(cfg, '/chat/completions')` 处理路径；`apps/server/src/providers/gemini.ts:78,121,445-505` 提供 `normalizeGeminiApiBase`、`stripGeminiModelPrefix` 及私有 `resolveHeaders`（含 OAuth2 令牌与 401 刷新） | 生图适配器复用 `providerConfig(providerId)`，并抽离 `resolveGeminiHeaders()` 供对话与生图共用，保留 API Key 与 Google OAuth2/ADC 两套鉴权 |
| **三大静态快照与配置文档守卫** | `scripts/accept-route-split.mjs`（基线 `scripts/fixtures/routes-snapshot.json` 共 149 条路由、域内顺序强校验）；`scripts/accept-settings-split.mjs`（基线 `scripts/fixtures/settings-decls.json` 共 53 个声明 + 文件头 `Created by Zhili` / `Executive Produced by June`）；`scripts/accept-config-doc.mjs` + `gen-config-doc.mjs` 校验 `docs/reference/CONFIG.md` 逐字节一致 | 新增路由、设置页顶层声明与全局 `settings` 键时，必须同步更新对应 fixture 与 `gen-config-doc.mjs` 并重生成 `CONFIG.md` |

---

## 3. 方案

### 3.1 配置槽位与管理 API

全部配置存放在既有 `settings` 表（零 Schema），以 JSON 字符串落入 `plain` 列，读侧做完整默认值合并与范围夹取，写侧做严格校验并在越界时返回 `400`（不静默吞错）。

#### 1) 生图配置槽位：`settings['imagegen.config']`

导出常量 `DEFAULT_IMAGEGEN` 与类型 `ImageGenConfig`（位于 `apps/server/src/core/imagegen.ts`）：

| 字段 | 类型 | 默认值 | 校验 / 夹取口径 |
|---|---|---|---|
| `enabled` | `boolean` | `false` | 布尔值；关闭时 `imageGenToolsIfReady()` 返回 `[]` |
| `provider_id` | `string \| null` | `null` | 非空时须指向存在的 provider |
| `model_id` | `string \| null` | `null` | 非空字符串（trim 后 `<= 128` 字符） |
| `protocol` | `'auto' \| 'openai' \| 'gemini_generate' \| 'gemini_imagen'` | `'auto'` | 严格白名单；`auto` 按 `provider.kind` 与 `model_id` 推导（见 §3.2） |
| `defaultSize` | `'1024x1024' \| '1536x1024' \| '1024x1536' \| '1792x1024' \| '1024x1792'` | `'1024x1024'` | OpenAI Images 协议使用的默认分辨率白名单 |
| `aspectRatio` | `'1:1' \| '16:9' \| '9:16' \| '4:3' \| '3:4'` | `'1:1'` | Gemini / Imagen 协议使用的默认画幅白名单 |
| `quality` | `'auto' \| 'low' \| 'medium' \| 'high' \| 'standard' \| 'hd'` | `'auto'` | 仅 OpenAI 协议透传；`'auto'` 时省略该字段由上游决定 |
| `timeoutMs` | `number` | `90000` | 整数夹取 `10000 ~ 300000`（ms） |
| `maxPerTurn` | `number` | `2` | 整数夹取 `1 ~ 4`（单轮最多成功/发起产图张数） |
| `maxPerDay` | `number` | `20` | 整数夹取 `0 ~ 500`；**安全绑定**：当 `estimatedCostCny === 0`（未配单价）时强制 `maxPerDay >= 1`；仅当 `estimatedCostCny > 0` 且开启全局或对应 provider 费用闸时才允许 `maxPerDay === 0`（表示不限日张数），违反绑定时写接口整单返 `400` |
| `estimatedCostCny` | `number` | `0` | 有限非负数 `0 ~ 1000`（人民币/张，唯一落库真源；`0` 表示未配单价，DTO 显式返回 `unpriced: true`，仍以 `recordZero: true` 记账留痕并强制受 `maxPerDay >= 1` 约束） |
| `priceCurrency` | `'CNY' \| 'USD' \| null` | `null` | 录入币种标记，与 `models.price_currency` 同口径；录入 USD 时写接口按 `readFx()` 经 `toStored()` 折算为 `estimatedCostCny`（汇率未设返 `400`） |

`imageGenStatus(cfg)` 区分三个布尔状态：
- `configured`: `cfg.enabled === true && !!cfg.provider_id && !!cfg.model_id && !!getProvider(cfg.provider_id)`（且 `protocol` 解析成功）；
- `vaultLocked`: `configured === true && prov.kind !== 'mock' && keyring.locked === true`；
- `ready`: `configured === true && vaultLocked === false`（`imageGenReady(cfg)` 等价于 `ready`）。

#### 2) 按日预算硬闸配置槽位：`settings['budget.daily']`

导出常量 `DEFAULT_DAILY_BUDGET` 与类型 `DailyBudgetConfig`（位于 `apps/server/src/core/daily-budget.ts`）：

| 字段 | 类型 | 默认值 | 校验 / 夹取口径 |
|---|---|---|---|
| `enabled` | `boolean` | `false` | 总开关；关闭时不执行任何日预算硬拦 |
| `globalDailyCostCny` | `number` | `0` | 有限非负数 `0 ~ 100000`（`0` 表示不设全局日费用上限） |
| `byProviderCny` | `Record<string, number>` | `{}` | 键为 `provider_id`，值为 `0 ~ 100000`（`0` 或缺省表示该 provider 不单独设限；最多 64 项） |
| `includeBackground` | `boolean` | `false` | 是否对后台辅助调用（`summary` / `reflect` / `vision` / `gate`）执行硬拦；为 `true` 且命中上限时优雅跳过该次后台任务并记日志，不抛错、不产生残渣消息（见 §3.4 与 §6 拍板项 #2） |
| `unit` | `'CNY' \| 'USD'` | `'CNY'` | 仅记录最近一次录入币种供 UI 展示，落库数值恒为 CNY |

#### 3) 管理 API 路由

不新增路由域文件，复用既有域并同步更新 `scripts/fixtures/routes-snapshot.json`（从 149 条增至 155 条，域内追加于末尾）：

- **挂入 `apps/server/src/api/routes/vision.ts`**（视觉与生图域）：
  - `GET /api/image-gen`：返回 `{ config, configured, vaultLocked, ready, unpriced, todayCount, limits, protocols, sizes, aspectRatios, qualities }`（当 `config.estimatedCostCny === 0` 时 `unpriced: true`；非 mock provider 且 `keyring.locked` 时 `vaultLocked: true, ready: false`）。
  - `PUT /api/image-gen`：局部更新 `settings['imagegen.config']`；若传入 `estimatedCost` + `unit: 'usd'`，调用 `toStored(amount, 'usd', readFx().cnyPerUsd)` 折算 CNY，汇率未设返 `400`；若合并后的有效配置满足 `estimatedCostCny === 0 && maxPerDay === 0`（或 `maxPerDay === 0` 但未启用全局/对应 provider 日费用闸），整单返 `400` 拒绝保存；其余字段越界整单返 `400`。
  - `POST /api/image-gen/test`：使用当前已保存配置（或请求体临时覆盖的 `provider_id`/`model_id`/`protocol`）发起一次受限连通性测试（固定短 prompt，受 `timeoutMs` 与出站护栏约束，不落聊天消息），返回 `{ ok, protocol, mime, bytes, latencyMs, estimatedCostUsedCny, error? }`；**硬约束**：
    - 目标为非 mock provider 且 `keyring.locked`（遇 `VaultLockedError`）时，直接返回 HTTP `423 { error: 'VAULT_LOCKED', message: '凭据库已锁定，请先解锁' }`，不预占、不记账；
    - 附加单进程频率限流（每分钟最多 5 次，超限返回 HTTP `429 { error: 'RATE_LIMITED', ... }`）；
    - **强制纳入同一套 `acquireImageGenLease()` 预占、`recordCost()` 记账（`detail` 标 `image_gen:v1 protocol=<p> size=<s> source=test`）与 `maxPerDay` / 日预算硬闸**，受限时返回 HTTP `429`（`IMAGE_DAILY_LIMIT` / `DAILY_BUDGET_EXCEEDED` / `PROVIDER_DAILY_BUDGET_EXCEEDED`）及 `retryAfterMidnightSec`；
    - **临时覆盖模型时的计价口径**：若请求体临时覆盖了 `provider_id` / `model_id`，预占与记账仍沿用当前已保存配置的 `estimatedCostCny`（并受 `maxPerDay` 计数硬约束），且 `cost_ledger.model_id` / `detail` 记实测覆盖模型，响应体额外标明 `estimatedCostUsedCny` 供排查；
    - `provider.kind === 'mock'` 走 mock 适配器，但同样走通 `acquireImageGenLease()` 预占与 `recordZero: true` 的 0 元留痕。
- **挂入 `apps/server/src/api/routes/cost.ts`**（成本与预算域）：
  - `GET /api/cost/budget`：返回 `{ config: DailyBudgetConfig, fx: FxConfig }`。
  - `PUT /api/cost/budget`：局部更新 `settings['budget.daily']`，支持按 `unit: 'cny' | 'usd'` 折算为 CNY 存库，校验不合法整单返 `400`。
  - `GET /api/cost/daily`：返回当日实时消耗快照 `{ dateKey, localDayStartMs, retryAfterMidnightSec, totalCostCny, reservedCostCny, stickyDebtCostCny, byProvider: Record<string, { spentCny, reservedCny, stickyDebtCny, limitCny }>, imageGen: { count, reservedCount, stickyDebtCount, maxPerDay, unpriced }, unpricedNote }`，其中 `unpricedNote` 明示「未定价模型不受费用估算拦截，仅按已落库账本计数」，供设置页与排障直接观测。

#### 4) `CONFIG.md` 唯一真源同步

在 `scripts/gen-config-doc.mjs` 中 import `DEFAULT_IMAGEGEN` 与 `DEFAULT_DAILY_BUDGET`，将 `imagegen.config` 与 `budget.daily` 的默认值、夹取范围及真源路径（`apps/server/src/core/imagegen.ts`、`apps/server/src/core/daily-budget.ts`）纳入自动生成，执行 `--write` 更新 `docs/reference/CONFIG.md`，并在 `scripts/accept-config-doc.mjs` 纳入校验。

---

### 3.2 生图适配器与出站安全

采用清晰双层拆分：
- **`apps/server/src/providers/imagegen.ts`**（协议适配层）：纯传输与协议编解码，接收已解密的 `ProviderConfig` 与标准化 `ImageGenRequest`，返回 `{ data: Buffer, mime: string, ext: string, revisedPrompt?: string, usage?: { tokensIn?: number; tokensOut?: number }, protocol: ResolvedImageProtocol }`。
- **`apps/server/src/core/imagegen.ts`**（业务编排层）：配置读写、协议自动推导、日预算/张数预占、调用适配器、写入 `writeBlob()`、记账 `recordCost()`、工具 schema 与 `runImageGenTool()`。

#### 1) 协议自动推导规则（`protocol === 'auto'`）

1. `prov.kind === 'mock'` → `'mock'`；
2. `prov.kind === 'gemini'` → 若 `stripGeminiModelPrefix(modelId)` 匹配 `/^imagen-/i` 走 `'gemini_imagen'`，否则走 `'gemini_generate'`；
3. `prov.kind === 'openai'`（含所有 OpenAI 兼容中转站）→ `'openai'`；
4. 其他不支持生图的 `kind`（如 `anthropic`、`ollama`）→ 明确返回配置错误 `UNSUPPORTED_IMAGE_PROVIDER`（不静默降级）。

#### 2) 四条协议实现细节

1. **Mock 快路径（`prov.kind === 'mock'`）**：
   - 不发任何网络请求；支持测试注入队列（类似 `providers/mock.ts:49` 的 `enqueueMockImageScript`，可配置延迟 `delayMs`、返回合法 1×1 最小 PNG `Buffer`、或注入指定错误码/超时/中断响应），满足全自动化无网验收与并发竞态测试。
2. **OpenAI Images 协议（`'openai'`）**：
   - URL 构造：基于 `cfg.baseUrl` 去尾斜杠，若以 `/chat/completions` 结尾则剥离该后缀；若匹配 `/\/v\d+(\.\d+)?$/` 则拼 `/images/generations`，否则拼 `/v1/images/generations`（与 `core/vision.ts:411-412` 兼容惯例一致）。
   - 请求体：`{ model, prompt, n: 1, size }`，当 `quality !== 'auto'` 时附加 `quality`；优先请求 `response_format: 'b64_json'`（对不认 `response_format` 的新模型如 `gpt-image-1` 若上游返 400 且报错含 `response_format`，自动去掉该字段单次重试）。
   - 响应解析两路：
     - **`b64_json` 路**：直接 `Buffer.from(b64, 'base64')` → 校验体积 `<= MAX_IMAGE_BYTES`（5 MiB）→ `sniffImageMime(buf)` 魔数验真（仅认 PNG/JPEG/WEBP/GIF，否则拒收）。
     - **外链 `url` 二次拉取路**：对上游返回的 `data[0].url` 发起二次拉图时，强制套用全套 SSRF/OOM 护栏：
       - 仅允许 `http:` / `https:` 协议（由 `outboundFetchWithCleanup` 校验并拒绝 userinfo）；
       - 必传 `minRing: RING_PUBLIC`（`2`），发起前按 URL 字面量硬拒回环/私网/链路本地地址，直连全跳 DNS 守卫防重绑定与重定向跳内网；
       - 通过 `outboundFetchWithCleanup()` 获取响应流，在 `try/finally` 中确保 `cleanup()` 释放超时器；
       - 用 `res.body.getReader()` 逐 chunk 累计字节数，超过 `MAX_IMAGE_BYTES`（5 MiB）时立即 `reader.cancel()` 并抛 `IMAGE_TOO_LARGE`（防止响应体 OOM，不调用无界 `res.arrayBuffer()`）；
       - 读完后执行 `sniffImageMime(buf)` 魔数验真：即使上游响应头伪造 `Content-Type: image/png`，只要实际字节是 SVG（`<svg`）、HTML（`<!doctype`）或其他非位图载荷，一律拒收并报 `INVALID_IMAGE_MIME`。
3. **Gemini 原生生图路（`'gemini_generate'`）**：
   - 鉴权复用：将 `apps/server/src/providers/gemini.ts:445` 的 `private async resolveHeaders(...)` 抽离为导出函数 `resolveGeminiHeaders(cfg, opts)`（保留 API Key 模式 `x-goog-api-key` 与 OAuth2/ADC 模式 `Authorization: Bearer ...` + `x-goog-user-project`），并在 401 时复用同款 `for (let attempt = 0; attempt < 2; attempt++)` 单次 `forceRefresh: true` 重试。
   - 端点：`{normalizeGeminiApiBase(cfg.baseUrl)}/models/{encodeURIComponent(stripGeminiModelPrefix(model))}:generateContent`。
   - 请求体：`{ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'], ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) } }`。
   - 响应解析：遍历 `candidates[0].content.parts`，提取首个 `inlineData`（`data` base64 解码）做体积与 `sniffImageMime()` 验真；若有伴随文本 part 可记录为 `revisedPrompt` 供摘要参考；若命中安全过滤无图返回，给出明确可恢复错误（不记产图成功）。
4. **Gemini Imagen 路（`'gemini_imagen'`）**：
   - 同样复用 `resolveGeminiHeaders` + OAuth2 401 单次刷新重试。
   - 端点：`{normalizeGeminiApiBase(cfg.baseUrl)}/models/{encodeURIComponent(stripGeminiModelPrefix(model))}:predict`。
   - 请求体：`{ instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio } }`。
   - 响应解析：提取 `predictions[0].bytesBase64Encoded` 解码后执行体积与 `sniffImageMime()` 验真。

#### 3) 出站安全与 AST 守卫合规

- 在 `apps/server/src/core/outbound.ts:30` 的 `OutboundPurpose` 联合类型新增 `'image_gen'`。
- 所有生图 API 请求与外链拉图均走 `outboundJson` / `outboundFetchWithCleanup`，传入 `{ purpose: 'image_gen', providerId: cfg.id, providerKind: cfg.kind, chatId, timeoutMs, redactSecrets: secrets }` 及 `signal`（由外部 turn `controller.signal` 透传），严格满足 `accept-outbound.mjs` 的 C1（零直接网络库导入）、C2（零裸 `fetch`）、C6（每处出站调用显式传 `signal` 或 `timeoutMs`）。
- 所有错误消息经 `sanitizeErrorText(msg, secrets)` 脱敏，不泄露 API Key、OAuth Access Token 或外链查询串中的签名参数。

---

### 3.3 `generate_image` 工具契约与 `tool-loop.ts` 落盘闭环

#### 1) 独立导出与 21 工具红线保护

在 `apps/server/src/core/imagegen.ts` 独立导出：
- `IMAGE_GEN_TOOLS: ToolSchema[]`（仅含 `generate_image` 1 个工具）；
- `imageGenToolsIfReady(): ToolSchema[]`（仅在 `imageGenReady(readImageGenConfig())` 为真时返回 `IMAGE_GEN_TOOLS`，否则返回 `[]`）；
- `isImageGenTool(name: string): boolean`。

在 `apps/server/src/core/turn.ts:576` 改为：
```ts
const imageGenTools = imageGenToolsIfReady();
const allTools = [...memoryTools, ...webTools, ...fileTools, ...imageGenTools];
```
由于 `MEMORY_TOOLS`、`FILE_TOOLS`、`WEB_TOOLS` 保持原样，未启用生图时行为与 `v1.19.0` 零差异，`scripts/accept-ux-prompt.mjs:309,323` 的 21 工具数量与 `< 2600` 字符断言不受任何影响。

#### 2) 工具参数契约

```ts
{
  name: 'generate_image',
  description: '调用生图模型生成一张图片并直接发到当前对话。仅在用户明确需要配图/画图时使用。',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: '画面描述（主体、构图、风格、光线等），必填，上限 2000 字' },
      size: { type: 'string', enum: ['1024x1024', '1536x1024', '1024x1536', '1792x1024', '1024x1792'], description: '可选分辨率（OpenAI 协议生效）' },
      aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3', '3:4'], description: '可选画幅比例（Gemini/Imagen 协议生效）' },
    },
    required: ['prompt'],
  },
}
```

#### 3) 四阶段不可逆事务边界与 `tool-loop.ts` 落盘闭环

在 `apps/server/src/core/turn/tool-loop.ts:346` 的工具分发循环中增加 `isImageGenTool(c.name)` 分支，前置校验后严格按**四阶段不可逆状态机**执行：

- **前置校验（不预占、不记账）**：
  - 检查 `controller.signal.aborted || isChatBraked(chat.id, opts.brakeEpoch)`，命中直接中止；
  - 校验 `prompt` 非空且 trim 后长度 `<= 2000`；`size` / `aspect_ratio` 若提供则必须在上述枚举白名单内，非法返回结构化错误（不抛异常拖垮 turn）；
  - 读取已解密 Provider 配置，若非 mock provider 遇到 `VaultLockedError`，直接返回明确可读错误（`{ ok: false, code: 'VAULT_LOCKED', error: '凭据库已锁定，请先解锁后再调用生图' }`），**不预占、不记账、不崩溃**；
  - 检查本 turn 累计 `generatedImages.length >= cfg.maxPerTurn` → 返回 `{ ok: false, code: 'IMAGE_TURN_LIMIT', error: ... }`。
- **阶段 1（预占）**：
  - 通过串行队列调用 `acquireImageGenLease({ providerId: cfg.provider_id, estimatedCostCny: cfg.estimatedCostCny, imageCount: 1, maxImagesPerDay: cfg.maxPerDay })`（底层走统一 `acquireDailyBudget()`，见 §3.4），校验余额/张数并记入 `inFlightLeases: Map<leaseId, Lease>`；超限则返回明确错误码（`DAILY_BUDGET_EXCEEDED` / `PROVIDER_DAILY_BUDGET_EXCEEDED` / `IMAGE_DAILY_LIMIT`）及 `retryAfterMidnightSec`。
- **阶段 2（上游调用前/在途）**：
  - 调用 `generateImage(req, provCfg, { signal: controller.signal, timeoutMs: cfg.timeoutMs, chatId: chat.id })`（含外链拉图与 `sniffImageMime()` 魔数验真）；
  - 在上游尚未返回成功图像字节流且未通过 `sniffImageMime()` 校验前，若发生取消、刹车、超时、网络报错或魔数拒收 → `finally` 按 `leaseId` 释放 lease，**0 记账、0 落盘**。
- **阶段 3（上游成功返图且 `sniffImageMime()` 校验通过 = 上游已确定计费）**：
  - **先记账（含 1 次短重试）**：调 `recordCost()` 落 `cost_ledger`（`at` 固定取落库时刻 `nowMs()`，`detail` 固定写 `image_gen:v1 protocol=<p> size=<s> source=tool`）；落库完成后按 `leaseId` 释放 `inFlightLeases` 中对应项；
  - **记账失败补偿（`stickyDebt` 原子持久化）**：若 `recordCost()` 经 1 次短重试后仍抛错，绝不静默豁免额度——将该 lease 转入 **`stickyDebt`（滞留欠账桶，复用 `core/atomic-store.ts` 原子落盘至 `data/budget-sticky-debt.json`，并打 `[budget] LEDGER_WRITE_FAILED_STICKY_DEBT` 错误日志；仅当极端磁盘满/不可写导致落盘也失败时，降级为进程内存滞留并打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警）**再移除 `inFlightLeases`，后续预算校验及进程重启后始终计入 `spent + reserved + stickyDebt`；
  - **落盘前复查刹车/删群**：若此时 `controller.signal.aborted || isChatBraked(chat.id, opts.brakeEpoch)` 或目标会话/群已删除，**跳过 `writeBlob()` 与 `appendMessage()`（0 孤儿 Blob、0 新消息）**，保留已落库（或 `stickyDebt`）的实费账单（因为上游已真实计费）。
- **阶段 4（落盘入库与防 N 倍喂图）**：
  - 调 `writeBlob(res.data, res.ext, 'blobs')` 写入 `data/blobs/<前2位>/<sha256><ext>`（记录该 blob 是否为本次新建）；
  - 构造预填描述 `imageText = 'AI 生成图片：' + prompt.slice(0, 120)`（保证非空，满足 `vision.ts` 与 `MessageBubble.tsx` 的已描述口径，**不调用** `describeInBackground()`，避免花第二笔 VLM 费用）；
  - 调 `appendMessage()` 落一条独立消息：
    - `senderKind: 'agent'`, `senderId: agent.id`；
    - `kind: 'image'`, `status: 'done'`；
    - **`roundToken: roundToken`**（显式写入当前轮次 `roundToken`，保持窗口语义一致）；
    - `body` 字段：
      ```ts
      {
        text: '',
        imageText,
        attachments: [{ blob, name: `gen-${shortId}${res.ext}`, mime: res.mime, size: res.data.length, image: true }],
        generated: {
          providerId: cfg.provider_id,
          modelId: cfg.model_id,
          protocol: res.protocol,
          prompt: prompt.slice(0, 500),
          revisedPrompt: res.revisedPrompt?.slice(0, 500),
        },
      }
      ```
  - **孤儿文件清理**：若 `appendMessage()` 意外抛错且 blob 为本次新建（非既有内容寻址复用），尝试删除新建的孤儿文件并保留已落账单；
  - **同轮/跨轮防 N 倍喂图（`visioninline.ts` 默认规则）**：在 `apps/server/src/core/visioninline.ts` 增加规则——对于带 `body.generated` 且已有非空 `body.imageText` 的 AI 生图消息，无论同轮还是后续轮，均跳过自动 inline 塞原图 base64，同群其他视觉 agent 默认直接读 `body.imageText`（需要细看画面细节时按需调 `view_image`），彻底消除 N 人群聊同轮把同一张图向其余 N-1 个 agent 自动喂原图的费用放大；
  - 广播 WS：`emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(imgMsg)! })`；
  - 外部通道联动：`notifyExtMessageFinalized(imgMsg.id)`；
  - 记录 `generatedImages.push({ msgId: imgMsg.id, blob, name })`。
- **可见产出与 `tool_result` 回灌**：
  - `turn.ts:969` 更新为 `const visibleOutput = sentFiles.length > 0 || generatedImages.length > 0 || !!trimmedInfo;`；
  - `tool-loop.ts:558` 的空正文自愈条件同步增加 `&& generatedImages.length === 0`，避免 agent 生成完图片后若未附带额外文字被冗余催促一跳；
  - `renderToolOutcomeForModel()`（`tool-loop.ts:803`）新增 `isImageGenTool(o.name)` 分支：
    - 成功时回灌简洁人话：`generate_image 已生成图片并发送到对话（消息引用 ${shortRef(msgId)}，文件 ${name}）。`（若上游返回 `revisedPrompt` 可附一句简短说明，经 `wrapUntrusted` 包裹，防止上游改写 prompt 注入）；
    - 失败时回灌 `wrapUntrusted('generate_image 调用失败：' + safeError)`，与 `isWebTool` 失败路径围栏风格保持一致，不触碰 `accept-toolcopy` 与 `accept-dbatch` 的既有断言。

---

### 3.4 零 Schema 按日预算硬闸与并发防穿透

新建模块 `apps/server/src/core/daily-budget.ts`，统一承接日预算配置、自然日聚合、并发预占、`stickyDebt` 补偿、可注入时钟与超限判定。

**双轨定性**：
- **生图侧**：按单张估算价 + 日张数的**严格原子硬闸**（未配价时强制 `maxPerDay >= 1` 并标 `unpriced: true`）。
- **对话侧**：**发前保守估算预占 + 每跳流式前轻量重查 + 落账复核**的准实时按日费用预算闸。

#### 1) `cost_ledger` 零 Schema 记账与聚合口径

- **生图结构化记账**：
  - `kind: 'other'`；
  - `at`: 统一取**落库完成时刻 `nowMs()`**（走可注入预算时钟）；
  - `detail`: 统一结构化前缀 `image_gen:v1 protocol=<p> size=<s/ar> source=<tool|test>`（当 `estimatedCostCny === 0` 时追加 `unpriced=1`，以 `cost: 0, recordZero: true` 落行确保日张数可统计；`estimatedCostCny > 0` 时按实写 `cost: cfg.estimatedCostCny`）；
  - `providerId: cfg.provider_id`, `modelId: cfg.model_id`, `chatId`, `sessionId`, `triggerSource` 照实填充；
  - `apps/server/src/core/cost.ts:751` 的 `purposeOf(kind, detail)` 严格匹配前缀：
    `if (kind === 'other' && d.startsWith('image_gen:')) return 'image_gen';`
    避免模糊匹配误伤其他 `other` 流水，同时不新增 `kind` 枚举值、保持旧版兼容。
- **可注入时钟与本地自然日聚合查询 `queryDailyUsage(nowMs = budgetNowMs())`**：
  - 导出 `setBudgetClockForTest(fn)`（双门禁 `PODCHAT_TEST=1`，生产环境调用直接抛错），默认时钟为 `Date.now`；
  - 本地零点时间戳：`localDayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()`；
  - 查询语句固定过滤手工补录账并使用 `detail GLOB 'image_gen:*'` 严格匹配前缀（`GLOB` 严格区分大小写且 `_` 为字面字符，与 `purposeOf()` 的 `detail.startsWith('image_gen:')` 逐字符等价）：
    ```sql
    SELECT
      COALESCE(SUM(cost), 0) AS total_cost,
      provider_id,
      SUM(CASE WHEN kind = 'other' AND detail GLOB 'image_gen:*' THEN 1 ELSE 0 END) AS image_count
    FROM cost_ledger
    WHERE at >= ? AND kind <> 'manual'
    GROUP BY provider_id
    ```
  - 该查询直接命中 `idx_cost_at(at DESC)`，单日记录通常在数十至数千条量级，毫秒内完成。

#### 2) 对话侧保守估算预占模型 `estimateTurnReserveCny()`

每次 LLM hop 发起前，通过 `estimateTurnReserveCny(providerId, modelId, promptChars, maxTokens)` 计算单跳最小保守预占：
- **已配价格模型**：按 `estInputTokens = Math.ceil(promptChars / 3)` 计算输入 token 估算费用，叠加小额保守输出预留（`min(maxTokens, 512)` 对应输出单价）并折算 CNY，返回 `{ reserveCny, unpriced: false }`。单跳保守输出预留上限设为 **`512 tokens`** 的设计意图是避免对短对话误拦，真实长输出由本跳落账与后续跳前重查收口；这是单跳粒度下的显式权衡边界；
- **未配价格模型**：返回 `{ reserveCny: 0, unpriced: true }`，不基于估算拦截，仅在当日已落库真实花费（+ 同日其他已定价预占 + `stickyDebt`）已达或超过上限（`>= limit`）时拦截，并在 UI 与 `GET /api/cost/daily` 快照中明示「未定价模型不受费用估算拦截，仅按已落库账本计数」。

#### 3) 并发防穿透、跨午夜一致性与 `stickyDebt` 原子持久化

PodChat 为单机单进程服务，并发场景来自群聊并行/多会话同时发消息、同一轮内连续/并发调用生图或 `/api/image-gen/test`。复用 `apps/server/src/core/atomic-store.ts:13` 的 `createSerialQueue()`，维护进程内飞行预占表与原子持久化欠账状态：
- **`inFlightLeases: Map<leaseId, { leaseId, dateKey, providerId, costCny, imageCount, kind }>`**：按唯一 `leaseId` 精确索引，**不在跨日时粗暴清空整张表**；
- **`stickyDebt`（原子持久化至 `data/budget-sticky-debt.json`）**：记录阶段 3 中 `recordCost()` 经 1 次短重试仍失败的滞留欠账，复用 `apps/server/src/core/atomic-store.ts` 原子落盘至 **`data/budget-sticky-debt.json`**，结构为 `{ dateKey, totalCostCny, byProvider: Record<string, number>, imageCount }`，遵循与 `data/ext-msg-quota.json` 相同的 `.tmp` rename 原子写与单队列串行化；启动加载时若 `dateKey === todayKey` 恢复欠账、若为历史旧日则重置清零；`backupDb()` 不打包该运行态文件，`pack-portable.mjs` 禁止打入便携包。仅当极端磁盘满/不可写导致 `data/budget-sticky-debt.json` 写盘也同时失败时，才降级为进程内存滞留并打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警（兜底边界见 §4）。

**`acquireDailyBudget(req)`**（生图侧封装为 `acquireImageGenLease()`）在串行队列内原子执行：
1. 取 `now = budgetNowMs()` 与 `todayKey = localDateKey(now)`；
2. 同步查 SQLite `queryDailyUsage(now)` 得到已落库消耗 `dbTotal`、`dbByProvider`、`dbImageCount`；
3. 聚合 `inFlightLeases` 中**仅满足 `lease.dateKey === todayKey`** 的项得到 `resTotal`、`resByProvider`、`resImageCount`；
4. 叠加当日 `stickyDebt`（若 `stickyDebt.dateKey === todayKey` 取其欠账，跨日则归零）得到 `debtTotal`、`debtByProvider`、`debtImageCount`；
5. 令 `used = db + res + debt`，依次校验三道硬闸：
   - **生图日张数闸**（仅 `req.imageCount > 0` 且 `maxImagesPerDay > 0`）：`usedImageCount + req.imageCount > maxImagesPerDay` → 拒绝 `IMAGE_DAILY_LIMIT`；
   - **按 provider 日费用闸**（仅 `budgetCfg.enabled` 且 `byProviderCny[providerId] > 0`）：若 `req.reserveCny > 0` 校验 `usedProv + req.reserveCny > provLimit`，若 `req.reserveCny === 0`（未定价模型）校验 `usedProv >= provLimit` → 拒绝 `PROVIDER_DAILY_BUDGET_EXCEEDED`；
   - **全局日费用闸**（仅 `budgetCfg.enabled` 且 `globalDailyCostCny > 0`）：若 `req.reserveCny > 0` 校验 `usedTotal + req.reserveCny > globalLimit`，若 `req.reserveCny === 0` 校验 `usedTotal >= globalLimit` → 拒绝 `DAILY_BUDGET_EXCEEDED`；
6. 校验通过后生成唯一 `leaseId` 写入 `inFlightLeases`，返回 `{ ok: true, lease: { leaseId, dateKey: todayKey, commitAndRelease(recordFn), release() } }`。

**跨午夜与释放/补偿规则**：
- **正常落账（`commitAndRelease`）**：先执行 `recordCost()`（`at = budgetNowMs()`，失败做 1 次短重试），成功后再按 `leaseId` 从 `inFlightLeases` 精确删除；若重试仍失败，在串行队列内将本 lease 金额/张数累加到当日 `stickyDebt`（按 `localDateKey(budgetNowMs())` 对齐）并原子写盘至 `data/budget-sticky-debt.json`，打 `[budget] LEDGER_WRITE_FAILED_STICKY_DEBT` 错误日志（若写盘亦失败，则保留于进程内存并额外打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警），再按 `leaseId` 删除 `inFlightLeases`；
- **跨午夜场景**：请求在 `D1 23:59:59.500` 拿到 `leaseId`（`lease.dateKey = D1`），于 `D2 00:00:02.000` 完成落账（`at ∈ D2`）时：
  - `D2` 的并发查询因过滤 `lease.dateKey === D2` 不会把 `D1` 旧 lease 计入 `D2` 预占；
  - 落账后 `at` 落入 `D2` 账本，`finally` 按 `leaseId` 精确删除 `D1` 旧 lease，不会误删 `D2` 飞行中的其他 lease；
  - 结果：D2 准确计扣 1 次、D1 随日切自然过期，零双扣、零双免；
- **上游调用失败/中止（阶段 2）**：在 `finally` 中调用 `lease.release()` 按 `leaseId` 精确删除，不落库、不入 `stickyDebt`。

#### 4) 拦截层级与现有会话级软闸 `budgetGate` 的分工

| 入口 | 检查动作 | 超限行为 |
|---|---|---|
| `core/imagegen.ts`（`generate_image` 工具） | 检查 `VaultLockedError` + `maxPerTurn` + `acquireImageGenLease`（含 `IMAGE_DAILY_LIMIT` 与费用上限） | 不发上游请求，返回结构化工具失败与 `retryAfterMidnightSec`，由 agent 向用户说明原因 |
| `api/routes/vision.ts`（`POST /api/image-gen/test`） | 检查 `VaultLockedError`（`423`）+ 单进程 5 次/分限流（`429 RATE_LIMITED`）+ `acquireImageGenLease` + `recordCost(source=test)` | 受限返回 `429`（`IMAGE_DAILY_LIMIT` / `DAILY_BUDGET_EXCEEDED` / `PROVIDER_DAILY_BUDGET_EXCEEDED` / `RATE_LIMITED`）；成功同口径落账留痕 |
| `core/turn.ts` 与 `core/turn/tool-loop.ts`（对话首跳 + **每跳流式发起前**） | 每跳 LLM 流式发起前调 `estimateTurnReserveCny()` + `acquireDailyBudget()` 做保守预占与轻量重查，单跳流式落账后释放本跳 lease | 首跳超限：将占位消息置为 `status: 'error'`、写入可读提示（含已用/上限与重置倒计时）并 `notifyExtMessageFinalized`；**多跳中途超限**：保留已产出可见消息，不再发起下一跳流式请求，优雅结束本回合返回预算超限提示（开放问题 #5 默认 B） |
| `core/orchestrator.ts`（起轮与选人前） | 快速预检全局日上限（仅当 `enabled && globalDailyCostCny > 0` 且 `spent + reserved + stickyDebt >= globalLimit`） | 避免在全局预算已耗尽时仍为多个 agent 创建一堆占位消息再逐个报错；直接结束轮次并广播 `turn_end`（`reason: 'daily_budget_exceeded'`）+ 系统提示 |
| 后台辅助（`summarize.ts` / `reflect.ts` / `vision.ts` / `orchestrator.ts` `runGate`） | 默认跳过日预算硬拦（`includeBackground: false`）；若开启 `includeBackground: true` 则做轻量预算检查 | 开启后命中上限时**优雅跳过该次后台任务并记日志，不抛错、不产生残渣消息** |

与现有 `brakes.ts:225` `budgetGate()` 的边界：
- **`budgetGate`（会话级软闸）**：按单 session 的 `budget_max_tokens` / `budget_max_cost` 判定，超限后**不阻断对话**，而是把群聊降级为 `exclusive`（仅被 `@` 的 agent 发言）。
- **`daily-budget`（机器级按日硬闸）**：按本地自然日全站/按 provider 统计真实 API 花费与产图张数，超限后**硬拦截**上游请求，返回明确错误码与 `retryAfterMidnightSec`，次日 00:00 本地时间自动恢复。两者互不覆盖、各自独立生效。

---

### 3.5 前端气泡展示与设置页

#### 1) 聊天图片气泡（`apps/web/src/components/MessageBubble.tsx`）

- **复用既有渲染链路**：产图消息 `kind: 'image'` 且附件携带 `image: true`，天然走 `MessageBubble.tsx:171-179` 的原图缩略渲染与点击灯箱放大，无需新增消息组件。
- **轻量「AI 生成」角标**：当 `msg.body.generated` 存在时，在图片按钮右下角叠加一枚轻量半透明标签「AI 生成」，`title` 悬浮显示 `modelId` 与截断后的 `prompt`（不遮挡主体，不改动 `VisionNotes` 渲染条件；由于 `body.imageText` 已预填，不会出现卡在「识图中…」的假状态）。
- **日预算超限气泡提示**：`turn.ts` 硬拦写入的错误消息沿用现有 error 气泡样式，前端识别 `errorCode`（`DAILY_BUDGET_EXCEEDED` / `PROVIDER_DAILY_BUDGET_EXCEEDED`）时展示剩余重置时间（由 `retryAfterMidnightSec` 格式化为「约 X 小时 Y 分钟后重置」）。

#### 2) 设置页落点与静态守卫合规

为遵守 `scripts/accept-settings-split.mjs` 的目录与声明约束（基线 53 个顶层声明、所有文件必须带 `Created by Zhili` / `Executive Produced by June` 文件头、不增删 11 个基础页签）：

- **生图配置区**：直接作为子卡片挂在 `apps/web/src/components/settings/VisionTab.tsx` 下半区（视觉能力同页收口：上半区识图、下半区生图），包含开关、Provider/Model 选择、协议选择、默认尺寸/画幅/质量、超时、单轮/每日张数、估算单价（支持 CNY/USD 切换与汇率提示；未定价时显示 `unpriced` 徽标与 `maxPerDay >= 1` 约束提示）、凭据库锁定提示条（`vaultLocked: true` 时禁用测试按钮并引导先解锁）及「测试连通」按钮。
- **按日预算硬闸区**：直接作为子卡片挂在 `apps/web/src/components/settings/CostTab.tsx`（成本与预算同页收口），包含总开关、全局日上限、按 provider 日上限列表、`includeBackground` 开关，当日已用 / 预占 / `stickyDebt` / 重置倒计时实时条，以及「未定价模型不受费用估算拦截，仅按已落库账本计数」说明条。
- 若新增抽取子组件（例如 `ImageGenCard` / `DailyBudgetCard`），同步更新 `scripts/fixtures/settings-decls.json` 的 `total` 与 `decls` 数组，并保持两行版权文件头，确保 `accept-settings-split.mjs` 全绿。

---

### 3.6 实施分批顺序与可砍线

> 仅列先后依赖、可独立交付边界与每批出口标准；可按六月节奏先交付批 1、批 1+2，或整版 3 批齐发。

| 批次 | 内容与依赖 | 出口标准 |
|---|---|---|
| **批 1：核心最小闭环** | 扩展 `outbound.ts` `OutboundPurpose`；实现 `providers/imagegen.ts` 的 Mock + OpenAI Images（含外链 4 路 SSRF/OOM/魔数护栏）；实现 `core/daily-budget.ts`（保守预占、每跳重查、跨日可注入时钟、`detail GLOB 'image_gen:*'` 聚合、`stickyDebt` 复用 `core/atomic-store.ts` 原子落盘 `data/budget-sticky-debt.json`、未定价安全绑定）；接入 `cost.ts` `purposeOf('image_gen:')`；实现 `core/imagegen.ts` 与 `turn.ts` / `tool-loop.ts` / `orchestrator.ts` / `visioninline.ts` 四阶段闭环与防 N 倍喂图；挂入 `GET/PUT /api/image-gen` 与 `GET/PUT /api/cost/budget` / `GET /api/cost/daily`；同步 `routes-snapshot.json` 与 `CONFIG.md` | Mock + OpenAI 闭环、预占/补偿重启持久/跨日/多跳重查/防 N 倍喂图硬断言全绿；`accept-outbound`、`accept-ux-prompt`、`accept-route-split`、`accept-config-doc`、`accept-toolcopy`、`accept-dbatch` 全绿 |
| **批 2：Gemini 双协议与鉴权复用** | 抽离 `providers/gemini.ts` `resolveGeminiHeaders`；补齐 Gemini 原生生图（`generateContent`）+ Imagen（`:predict`）+ OAuth2 401 单次刷新重试 | Gemini 双协议与 OAuth2 401 刷新脱敏断言全绿 |
| **批 3：连通测试与前端 UI** | 补齐 `POST /api/image-gen/test`（含同源预算/张数闸 + 每分钟 5 次限流 + `423 VAULT_LOCKED` + `estimatedCostUsedCny`）；落地 `MessageBubble.tsx` 角标、`VisionTab.tsx` 生图卡片、`CostTab.tsx` 日预算卡片；同步 `settings-decls.json`；收口 `scripts/accept-image-gen.mjs` 全部 29 项并入 `suites.mjs` | `accept-settings-split` + `accept-image-gen`（29 项）+ 全量回归套件全绿 |

**可砍线（按六月节奏灵活裁切）**：
- **最小可用线（仅交批 1）**：先跑通 OpenAI Images + 完整日预算/补偿/跨日硬闸 + 工具落盘闭环，通过 API 配置即可上线使用；
- **中档交付线（交批 1+2，砍 Imagen 或前端表单）**：若暂不需要 Imagen `:predict` 端点或设置页表单，可保留协议枚举与路由位，将 Imagen 或 `VisionTab.tsx` / `CostTab.tsx` 表单延后；
- **整版交付线（批 1+2+3 齐发）**：三批连续收口，一并交付全协议、`/test` 连通测试与设置页 UI。

---

## 4. 迁移 / 回滚

- **数据库迁移**：零 Schema 变更，数据库版本保持 `v15`；升级前后 `cost_ledger`、`messages`、`settings` 表结构完全不变。
- **存量数据兼容**：
  - 未配置 `settings['imagegen.config']` 或 `enabled: false` 时，系统不注入 `generate_image` 工具，不改变任何既有 turn 行为；
  - 未配置 `settings['budget.daily']` 或 `enabled: false` 时，系统不执行日预算硬拦；
  - 新增生图账单使用既有 `kind = 'other'`，旧版本代码打开同一数据库时仍能正常聚合 `totalCost` 与 `calls`，不触发未知枚举错误。
- **运行态文件与极端磁盘故障边界**：
  - `data/budget-sticky-debt.json` 属于当日预算补偿运行态文件，遵循与 `data/ext-msg-quota.json` 相同的 `.tmp` rename 原子写与单队列串行化；`backupDb()` 不打包该运行态文件，`pack-portable.mjs` 禁止将其打入便携包；进程跨日启动时若 `dateKey !== todayKey` 自动重置清零，代码回退时可直接忽略或安全删除；
  - 仅当极端磁盘满/不可写导致 SQLite `cost_ledger` 与 `data/budget-sticky-debt.json` 写盘**同时失败**时，`stickyDebt` 才降级为进程内存滞留并输出 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警（该极端故障下若进程重启会丢失此笔未落盘欠账，属磁盘不可用兜底边界）。
- **回滚方案**：
  - 软关闭：将 `imagegen.config.enabled` 与 `budget.daily.enabled` 置 `false`，零重启停用全部新能力；
  - 代码回退：直接回退代码到 `v1.19.0` 即可安全启动，已生成的图片消息本身是标准 `kind: 'image'` + `data/blobs/` 文件，旧版前端与 `view_image` 仍可正常显示与回看，无需清理数据库。

---

## 5. 验收标准

新增独立验收脚本 `scripts/accept-image-gen.mjs`（并登记至 `scripts/lib/suites.mjs`），共规划 **29 项硬断言**（按 A~F 六组编号），每条均给出构造场景、断言结果与故障定位：

| 编号 | 构造场景 | 断言结果 | 坏了哪行代码会红 |
|---|---|---|---|
| **A-01** | 读取 `MEMORY_TOOLS`、`FILE_TOOLS`、`WEB_TOOLS` 与 `IMAGE_GEN_TOOLS` | 前三者合并仍为 21 个工具且总字数 `< 2600`；`IMAGE_GEN_TOOLS` 独立含 `generate_image` | `core/tools.ts` / `filetools.ts` / `websearch.ts` 误塞工具，或 `accept-ux-prompt.mjs:323` |
| **A-02** | 分别在未启用、启用已解锁、启用且非 mock provider 遇 `keyring.locked` 三种状态下请求 `GET /api/image-gen` 并调用 `runImageGenTool` | 未启用时 `imageGenToolsIfReady()` 返回 `[]`；已解锁时 `configured: true, vaultLocked: false, ready: true`；锁定时 `configured: true, vaultLocked: true, ready: false`，且 `runImageGenTool` 返回可读 `VAULT_LOCKED` 错误、不预占、不记账、不崩溃 | `core/imagegen.ts` `imageGenStatus` / `VaultLockedError` 处理分支 |
| **A-03** | `PUT /api/image-gen` 传入越界 `timeoutMs`/`maxPerTurn` 或无汇率 USD 单价 | 均返回 HTTP `400` 且数据库原配置未被半写 | `routes/vision.ts` 写校验或 `cost.ts:78` `toStored` |
| **A-04** | `PUT /api/image-gen` 提交 `estimatedCostCny: 0, maxPerDay: 0`；再提交 `estimatedCostCny: 0, maxPerDay: 5` 并查 `GET /api/image-gen` | 前者返回 HTTP `400` 拒存（堵死 `cost=0 && maxPerDay=0` 无闸漏洞）；后者保存成功且 DTO 返回 `unpriced: true`；仅当 `estimatedCostCny > 0` 且费用闸开启时才允许 `maxPerDay: 0` | `core/imagegen.ts` 未定价生图安全绑定校验或 DTO 拼装 |
| **A-05** | 模型残渣输出 `<tool_call>generate_image</tool_call>` | `parseToolResidue()` 返回 `rejected`（`reason: 'disallowed_tool'`），不触发任何生图调用 | `core/residue-recover.ts:19` `RECOVER_READONLY_ZERO_COST` 被误扩充 |
| **B-01** | OpenAI 假端点返回 `b64_json` 合法 1×1 PNG（baseUrl 带 `/chat/completions` 后缀） | 请求路径正确剥离 `/chat/completions` 并打到 `/images/generations`，返回 `mime: 'image/png'` 且字节一致 | `providers/imagegen.ts` OpenAI URL 规范化或 `b64_json` 解码 |
| **B-02** | OpenAI 假端点返回合法公网模拟外链 `url`（经出站测试钩子放行到测试端点） | 二次拉图走 `outboundFetchWithCleanup` 成功下载 PNG 并过魔数校验 | `providers/imagegen.ts` 外链拉图主路径 |
| **B-03** | OpenAI 假端点分别返回 4 类危险外链：① 字面 IPv4 内网（`http://127.0.0.1:...` / `169.254.169.254`）；② **IPv6 回环（`http://[::1]:...`）**；③ **域名解析到内网（DNS rebinding 钩子）**；④ **公网 302 跳转至内网** | 4 路全部被 `minRing: 2`（`RING_PUBLIC`）拦下，抛 `TARGET_RING_BLOCKED` 且内网目标端点 0 请求 | `providers/imagegen.ts` 漏传 `minRing: RING_PUBLIC`、绕过 `outbound.ts` 或重定向未复检 |
| **B-04** | OpenAI 外链 `url` 返回超 5 MiB（`MAX_IMAGE_BYTES + 64 KiB`）流式响应 | 流式 reader 在超限处立即 `cancel()` 并报错 `IMAGE_TOO_LARGE`，不完整读入内存 | `providers/imagegen.ts` 流式截断循环或误用 `res.arrayBuffer()` |
| **B-05** | OpenAI 外链 `url` 伪造 `Content-Type: image/png` 但正文为 `<svg><script>...</script></svg>` 或 `<html>` | `sniffImageMime()` 返回 `null`，拒收并报 `INVALID_IMAGE_MIME`，不写 `data/blobs/` | `providers/imagegen.ts` 漏调 `media/upload.ts:75` `sniffImageMime` |
| **B-06** | Gemini 假端点 `generateContent` 返回 `inlineData` PNG + 文本 part | 正确发送 `responseModalities: ['IMAGE', 'TEXT']`，提取图片字节与 `revisedPrompt` | `providers/imagegen.ts` Gemini `generateContent` 请求体或响应解析 |
| **B-07** | Gemini 假端点 Imagen `:predict` 返回 `predictions[0].bytesBase64Encoded` | `protocol: 'auto'` 对 `imagen-3.0-generate-002` 自动选 `gemini_imagen` 并成功出图 | `providers/imagegen.ts` `auto` 协议判定或 `:predict` 解析 |
| **B-08** | Gemini OAuth2 模式首次请求返回 `401`，第二次持刷新后 token 返回 `200` | 复用 `resolveGeminiHeaders` 触发 `forceRefresh: true` 单次重试并成功出图；报错文本不含 token 原文 | `providers/gemini.ts:445` 抽离后的共享鉴权或 401 重试分支 |
| **C-01** | 托管 agent 在 Mock 模式下调用 `generate_image` 且不输出正文 | 落盘 `kind: 'image'` 消息，附件 `image: true`、文件存在于 `data/blobs/`、`body.generated` 完整；turn 判定 `visibleOutput === true`、不触发 `emptyNudge`、状态非 `empty_completion` | `turn/tool-loop.ts:558` 或 `turn.ts:969` `visibleOutput` 判据 |
| **C-02** | 开启 `vision.mode = 'vlm'` 时托管 agent 调用 `generate_image` | 落盘消息自带非空 `body.imageText`，且 VLM 识图端点调用次数为 `0`（不触发 `describeInBackground`） | `turn/tool-loop.ts` 误调 `describeInBackground` 或漏填 `body.imageText` |
| **C-03** | 群聊中 agent A 第 1 轮调用 `generate_image`，同轮内 agent B 随后发言，以及后续多轮其他视觉 agent 发言 | 产图消息 `round_token` 非空且等于第 1 轮 `roundToken`；在**同轮与后续轮**中，`visioninline.ts` 对该带 `body.generated` 且已有 `body.imageText` 的消息均不自动 inline 塞原图 base64（仅喂 `imageText`），且其他 agent 仍可通过 `view_image` 按需调出原图 | `core/visioninline.ts` AI 生图防 N 倍喂图规则或 `tool-loop.ts` `roundToken` 透传 |
| **C-04** | 接 C-03，历史产图滚出窗口后另一 agent 调用 `view_image` 引用其短码 | `view_image` 成功找到该消息并返回原图/描述，无越界或 404 | `core/viewimage.ts` 与 `media/blobs.ts:61` `resolveBlob` |
| **C-05** | 产图落盘后监听 `ext-events` 回调与 WS 广播 | WS 收到 `t: 'message'`（含 `attachments[0].image === true`），且 `notifyExtMessageFinalized` 对该消息 ID 触发一次 | `turn/tool-loop.ts` 广播或外部事件通知接线 |
| **D-01** | 设置 `maxPerDay = 2`，用 **Deferred barrier（真并发屏障）** 让 3 路同毫秒并发进入 Mock 生图 | 屏障挂起中间态时断言 `GET /api/cost/daily` 中 `reservedCount === 2`，且第 3 路当场拒 `IMAGE_DAILY_LIMIT`；放行屏障后断言 `reservedCount === 0` 且 `count === 2` | `core/daily-budget.ts` `createSerialQueue()` 串行预占或 `inFlightLeases` 聚合 |
| **D-02** | 阶段 3 事务补偿、重启持久与防孤儿双测：① 注入 `recordCost()` 连续抛错钩子（含短重试失败）写入 `data/budget-sticky-debt.json` 后，模拟模块重载（清内存态再从磁盘重载）；② 注入上游返图通过 `sniffImageMime()` 后、落盘前触发群刹车 | ① 断言欠账原子落盘 `data/budget-sticky-debt.json` 并打 `[budget] LEDGER_WRITE_FAILED_STICKY_DEBT` 错误日志，模块重载后当日剩余额度仍计入该欠账并继续触发超限拦截（磁盘不可写时降级进程内存滞留并打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警）；② 断言已记实费账单、**0 孤儿 Blob**、**0 新消息** | `core/daily-budget.ts` `stickyDebt` 原子落盘/重载逻辑或 `core/imagegen.ts` 四阶段顺序与落盘前刹车复查 |
| **D-03** | 调用 `POST /api/image-gen/test`：① 正常与 Mock 调用（含临时覆盖 `provider_id`/`model_id`）；② 命中 `maxPerDay` / 日预算上限；③ 1 分钟内连续第 6 次调用；④ 目标非 mock provider 且 Vault 锁定 | ① 正常与 Mock 均走预占并落 `cost_ledger`（`detail` 含 `image_gen:v1 ... source=test`；临时覆盖模型时沿用已保存 `estimatedCostCny`、`cost_ledger.model_id`/`detail` 记实测覆盖模型且响应含 `estimatedCostUsedCny`）；② 返回 `429 IMAGE_DAILY_LIMIT` / `DAILY_BUDGET_EXCEEDED`；③ 第 6 次返回 `429 RATE_LIMITED`；④ 返回 `423 VAULT_LOCKED` 且不扣额度不落账 | `routes/vision.ts` `/test` 闸门接线、覆盖模型计价口径、单进程限流器或 `VaultLockedError` 映射 |
| **D-04** | 同一 turn 内设置 `maxPerTurn = 1`，模型连续发起 2 次 `generate_image` | 第 1 次成功，第 2 次返回 `IMAGE_TURN_LIMIT` 并通过 `renderToolOutcomeForModel` 正常回灌，不崩 turn | `turn/tool-loop.ts` 单轮张数计数或错误回灌 |
| **D-05** | 设置 `maxPerDay = 1`，在阶段 2（上游调用在途）注入失败抛错/中止 | 在 `finally` 中按 `leaseId` 精确释放预占，0 记账、0 落盘、不进 `stickyDebt`；随后再次发起生图仍可成功 | `core/daily-budget.ts` 阶段 2 `finally` 释放路径 |
| **E-01** | `budget.daily` 开启 `globalDailyCostCny = 1.0`，先写入 `0.8` API 流水 + `50.0` `manual` 手工账：① 并发 N 路已定价模型对话进入流式；② 单 turn 多跳工具循环第 1 跳产出可见消息后消耗触顶，进入第 2 跳前重查 | ① `manual` 手工账不计入，但 `estimateTurnReserveCny()` 保守预占阻断超限并发穿透；② 第 2 跳流式发起前重查命中日预算熔断，保留第 1 跳已产出可见消息并优雅结束本回合返回超限提示与 `retryAfterMidnightSec` | `core/daily-budget.ts` `estimateTurnReserveCny` / SQL `kind <> 'manual'` 或 `turn/tool-loop.ts` 每跳重查 |
| **E-02** | 配置 `byProviderCny = { provA: 0.5 }` 且 `provA` 今日已花 `0.5`，分别用 `provA` 与 `provB` 发起请求 | `provA` 返回 `PROVIDER_DAILY_BUDGET_EXCEEDED`，`provB` 正常放行 | `core/daily-budget.ts` 按 provider 分组聚合或校验分支 |
| **E-03** | 启用 `PODCHAT_TEST=1` 注入 `setBudgetClockForTest`：时钟设 `D1 23:59:59.500` 发起生图预占，再于 `D2 00:00:01.000` 发起另一飞行预占，于 `D2 00:00:02.000` 完成首笔落账 | 首笔 `recordCost()` 的 `at` 落入 `D2`、`detail` 以 `image_gen:v1` 开头且 `purposeOf()` 严格返回 `'image_gen'`；首笔 `finally` 按 `leaseId` 精确清理旧 lease 且不误删 `D2` 飞行 lease；`D2` 额度准确计扣 1 次，零双扣、零双免 | `core/daily-budget.ts` `inFlightLeases` 按 `leaseId` 清理 / `dateKey` 过滤 / 可注入时钟，或 `cost.ts:751` `purposeOf` |
| **E-04** | ① 未定价对话模型发请求并查 `GET /api/cost/daily`；② 日预算触顶时分别在 `includeBackground: false` 与 `true` 下触发 `summarize`/`reflect`/`vision`/`gate` | ① 未定价模型预占 `0` 且快照标明未定价说明，未触顶时放行、触顶后拦；② `includeBackground: false` 放行后台任务；`true` 命中上限时优雅跳过该次后台任务并记日志，不抛错、0 残渣消息 | `core/daily-budget.ts` `unpriced` 口径或后台调用跳过分支 |
| **E-05** | 向 `cost_ledger` 插入干扰行 `kind = 'other', detail = 'imageXgen:v1'`，分别调用 `dailySpend()` 与 `purposeOf('other', 'imageXgen:v1')` | `dailySpend()` 生图计数为 `0`（SQL `detail GLOB 'image_gen:*'` 严格区分大小写且 `_` 为字面字符，不误匹配单字符通配），`purposeOf()` 不将其归入 `'image_gen'` | `core/daily-budget.ts` SQL 聚合条件或 `cost.ts:751` `purposeOf` 前缀校验 |
| **F-01** | 串行执行现有静态守卫套件 | `accept-outbound`（C1~C6）、`accept-ux-prompt`（21 工具）、`accept-route-split`（路由快照）、`accept-settings-split`（声明基线+文件头）、`accept-config-doc`（`CONFIG.md`）、`check-promises` 全绿 | 对应守卫 fixture 或 AST 合规项 |

---

## 6. 开放问题（待评审 & 六月拍板）

> 各选项均已按首轮三方评审共识更新默认建议，对账无异议即按默认口径进入开发。

| # | 开放问题 | 候选方案 | 默认值 |
|---|---|---|---|
| 1 | **`v1.20.0` 是否顺手包含最小形态按日预算硬闸**（呼应 `REVIEW-20261229-roadmap-v1.20-to-v2.x.md` 待确认项 #1） | A：同版交付，生图严格原子硬闸 + 对话发前保守预占与每跳重查（共用预占、跨日时钟与 `cost_ledger`）；B：仅做生图护栏（张数 + 生图费用），对话日费用闸后移 | **A**（三方共识，同版收口生图与多跳对话费用风险，见 §3.4） |
| 2 | **日预算硬闸命中后是否阻断后台辅助调用**（`summary` / `reflect` / `vision` / `gate`） | A：默认不拦后台调用，通过 `includeBackground` 开关按需开启；B：默认纳入后台拦截（命中时优雅跳过该次后台任务并记日志，不抛错、不产生残渣消息） | **A**（`includeBackground: false`；选 B 时按优雅跳过口径执行，见 §3.1、§3.4） |
| 3 | **首版 Gemini 协议覆盖范围** | A：同时支持 Gemini 原生生图（`generateContent`）与 Imagen（`:predict`）两路；B：首版仅做 `generateContent` 原生生图，Imagen 留后续 | **A**（两路共用 `resolveGeminiHeaders`，见 §3.2） |
| 4 | **生图未配估算单价（`estimatedCostCny === 0`）时的行为** | A：允许出图，但**强制绑定 `maxPerDay >= 1`**（仅 `estimatedCostCny > 0` 且开启费用闸时才允许 `maxPerDay === 0`），以 `recordZero: true` 写账并在 DTO 显式标 `unpriced: true`；B：强制要求先填单价才允许启用生图 | **A**（三方共识，堵死 `cost=0 && maxPerDay=0` 全天无闸漏洞，见 §3.1、§3.4） |
| 5 | **日预算硬闸对正在进行中的多跳工具循环的处理** | A：仅在 turn 启动前置与 `generate_image` 调用前检查；B：在 `tool-loop.ts` **每一跳** LLM 流式发起前均做轻量预算重查 + 单跳预占，超限时保留已产出可见消息并优雅结束本回合 | **B**（**v2 改默认 B**，收口三方一致意见，防止单回合多跳工具循环打穿日预算，见 §3.4） |
| 6 | **交付批次节奏（是否整版 3 批齐发）** | A：整版 3 批（核心闭环 + Gemini 双协议 + `/test` 与前端 UI）连续齐发；B：先交付批 1+2（砍 Imagen 或设置页 UI 延后），或先交付批 1 核心闭环 | **A**（§3.6 已给出 3 批可砍线，六月可随时拍板切换 B） |

---

## 7. 变更记录

- **v1（2026-12-29 03:05 · by 知鱼）**：基于 `v1.19.0` 架构实测与第一场路线图群讨论共识，完成 `v1.20.0`（LLM 调用生图模型 + 最小形态按日预算硬闸，零 Schema）设计草案初稿，待评审与六月拍板。
- **v2（2026-12-29 03:15 · by 知鱼）**：根据首轮三方设计评审（小嘎 / 小克 / 小白）全部 6 条阻塞项与高价值建议完成连带同步修订：
  1. 修复对话侧 `estimatedCostCny: 0` 假预占，改由 `estimateTurnReserveCny()` 计算每跳保守预占（未定价显式标 `unpriced: true`），开放问题 #5 默认改 B（`tool-loop.ts` 每跳流式前轻量重查）；未定价生图强制绑定 `maxPerDay >= 1`（同步 `§0 / §0.1 / §0.2 / §3.1 / §3.4 / §5 / §6`）。
  2. 收口「预占 → 上游调用 → 先记账（含 1 次短重试 / 失败转 `stickyDebt`）与落盘前刹车复查 → 落盘（失败清理新建孤儿 Blob）」四阶段不可逆状态机（同步 `§0.1 / §0.2 / §3.3 / §3.4 / §5`）。
  3. 堵死 `POST /api/image-gen/test` 绕闸后门：强制纳入 `acquireImageGenLease()` / `recordCost(source=test)` 硬闸与单进程 5 次/分限流（同步 `§0.1 / §0.2 / §3.1 / §3.4 / §3.6 / §5`）。
  4. 根治跨午夜账期撕裂：引入双门禁可注入时钟 `setBudgetClockForTest`，`recordCost()` `at` 统一取落库时刻 `nowMs()`，`inFlightLeases` 改为 `Map<leaseId, Lease>` 按 `leaseId` 精确清理且仅聚合 `lease.dateKey === todayKey`（同步 `§0.1 / §0.2 / §3.4 / §5`）。
  5. 补全 Vault 锁定语义：`GET /api/image-gen` 区分 `configured` / `vaultLocked` / `ready`，`/test` 返 `423 VAULT_LOCKED`，`runImageGenTool` 返回可读错误，均不预占不记账不崩溃（同步 `§0.1 / §0.2 / §3.1 / §3.3 / §3.5 / §5`）。
  6. 强化三处细节：`visioninline.ts` 对带 `body.generated` 且已有 `imageText` 的 AI 生图消息默认跳过自动 inline 塞原图防 N 倍喂图；统一结构化 `detail` 前缀 `image_gen:v1 ...` 并令 `purposeOf()` 严格匹配 `image_gen:`；明确后台调用选 B 时优雅跳过记日志、不抛错无残渣（同步 `§0.1 / §0.2 / §2 / §3.3 / §3.4 / §5 / §6`）。
  7. 升级 §5 验收清单至 **28 项全硬断言**（后于 v3 增补 E-05 升至 29 项；含 B-03 四路 SSRF、C-03 防 N 倍喂图、D-01 Deferred barrier 并发屏障、D-02 `stickyDebt` 与防孤儿、D-03 `/test` 闸门与 423、E-01 对话并发预占与多跳重查、E-03 假时钟跨午夜）。
  8. 重排 §3.6 为 3 批可砍线，并同步 §6 拍板表（新增 #6 批次节奏拍板项）与 §7 变更记录。
- **v3（2026-12-29 03:22 · by 知鱼）**：根据第 2 轮三方对账结果（小嘎/小克答「能」、小白 2 条阻塞项清零）完成全稿连带同步修订（同步章节索引：`§0.1 / §0.2 / §3.1 / §3.3 / §3.4 / §3.6 / §4 / §5 / §7`）：
  1. **修复 SQLite `LIKE 'image_gen:%'` 下划线通配符陷阱**：正文与 SQL 全部替换为 `detail GLOB 'image_gen:*'`（严格区分大小写且 `_` 为字面字符，与 `purposeOf()` 的 `detail.startsWith('image_gen:')` 逐字符等价），§5 新增 `E-05` 干扰行 `imageXgen:v1` 硬断言（总断言数升至 **29 项**）。
  2. **`stickyDebt` 升级为复用 `core/atomic-store.ts` 原子持久化**：落盘至 `data/budget-sticky-debt.json`（`{ dateKey, totalCostCny, byProvider: Record<string, number>, imageCount }`，同 `data/ext-msg-quota.json` 原子写与单队列串行化；启动按 `dateKey` 恢复或清零；`backupDb()` 不打包、`pack-portable.mjs` 禁入便携包）；仅极端磁盘满/不可写时降级进程内存滞留并打 `[budget] STICKY_DEBT_PERSIST_FAILED` 告警，同步 §4 边界说明与 §5 `D-02` 重启重载持久断言。
  3. **明示 `POST /api/image-gen/test` 临时覆盖模型计价口径**：临时覆盖 `provider_id` / `model_id` 时预占与记账沿用已保存 `estimatedCostCny`（受 `maxPerDay` 硬约束），`cost_ledger.model_id` / `detail` 记实测覆盖模型，响应体返回 `estimatedCostUsedCny` 供排查。
  4. **明示对话单跳输出预留上限 `512 tokens` 权衡边界**：在 §3.4 说明该上限旨在避免短对话误拦、长输出由本跳落账与后续跳前重查收口。
