# CHANGELOG · v1.20.0

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：新路线图第一期 —— 托管 LLM 多模型候选生图（`generate_image`：OpenAI Images + Gemini 原生生图 `generateContent` / Imagen `:predict`，含默认项与 agent 按白名单 `model` 自选）+ 最小形态按日预算硬闸（生图原子硬闸 + 对话发前保守预占与每跳轻量重查）

---

## 一句话

**零 DB Schema 变更（维持 `v15`）、零新增 npm 依赖，交付托管 LLM 多模型候选生图（OpenAI Images + Gemini 原生生图 `generateContent` / Imagen `:predict`，支持默认项 `defaultModelKey` 与 agent 按白名单 `model` 参数自选）与最小形态按日预算硬闸（生图按候选单价 + 全局日张数原子硬闸；对话每跳发前保守预占 + 轻量重查）；同步更新路由快照（149 → 155 条）、设置声明基线（53 → 55）与 `CONFIG.md`（37 全局键 / 28 规则键 / 25 环境变量）；新增 `scripts/accept-image-gen.mjs` 32 项，全量 164 套 / 5129 项全绿，`typecheck` 0 错，`build` 通过，`accept-count` 0 漂移，`check-promises` 0 新增违规；真实 OpenAI / Gemini 上游生图 API 实网出图与浏览器内多候选设置表单手测留给六月按需体验。**

---

## 六月原话 / 拍板记录

- 原始需求：「大语言模型能调用生图模型来生成图片」
- 多候选增补：「能不能做成有多个模型候选，含默认值，agent 可以通过加额外参数调用其他可用生图模型？」
- 方案拍板：「都按推荐来就行了」
- 设计定稿：[`docs/design/20261229/DESIGN-20261229-llm-image-gen-draft.md`](../design/20261229/DESIGN-20261229-llm-image-gen-draft.md)（v5 终审定稿；沿用 schema v15 不变）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md`](../reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md)（小克 / 小白 / 小嘎 5 轮评审 3/3「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. 多模型候选配置与未定价安全绑定（`settings['imagegen.config']`）

- **候选列表与默认项**：配置存 `settings['imagegen.config']`，维护 `candidates`（上限 **16** 条）与 `defaultModelKey`，每条候选可独立绑定 `providerId`、`model`、协议类型、尺寸/画幅、`estimatedCostCny`、单行 `note` 与启用态。
- **未定价安全绑定**：只要任意已启用候选 `estimatedCostCny === 0`（`hasUnpriced: true`），强制绑定 `maxPerDay >= 1`；仅当全部已启用候选均已定价且全局或全部启用候选所属 provider 均设有日费用闸时，才允许将 `maxPerDay` 设为 `0`（不限张数）。

### 2. 动态 `generate_image` 工具 Schema

- **独立工具集守住基线**：`generate_image` 独立导出为 `IMAGE_GEN_TOOLS`，不进入 `MEMORY_TOOLS` / `FILE_TOOLS` / `WEB_TOOLS`，守住 `accept-ux-prompt` 既有的 **21 工具**基线；不进入 `residue-recover.ts` L0 只读恢复白名单。
- **按就绪候选数动态拼装**：`imageGenToolsIfReady()` 仅在全局生图就绪时按需拼入 `turn.ts`——就绪候选 `> 1` 时注入可选 `model` 白名单 `key` 枚举与单行 `note`；仅 **1 个**就绪候选时省略 `model` 参数（零额外 token）；非法或停用 `model` 直接返回 `UNKNOWN_IMAGE_MODEL`，不预占、不记账。

### 3. 四阶段事务状态机与防 N 倍喂图

- **四阶段边界**：`tool-loop.ts` 严格按「**预占 → 上游调用 → 先记账（含短重试；失败转入 `stickyDebt` 并经 `core/atomic-store.ts` 原子落盘 `data/budget-sticky-debt.json`）+ 落盘前刹车复查 → 落盘入库**」四阶段执行；落盘前命中刹车直接收口，确保 **0 孤儿** Blob / 消息。
- **落库与展示语义**：产图以 `kind: 'image'` 消息入库，附件带 `image: true`、显式写入 `roundToken` 与 `nextAttemptIdx`、`body.generated` 记录 `modelKey`、预填非空 `body.imageText` 跳过 `describeInBackground`，并计入 `visibleOutput` 避免空正文催促与误判 `empty_completion`。
- **同轮/跨轮防 N 倍喂图**：`visioninline.ts` 对带 `body.generated` 且已有非空 `body.imageText` 的 AI 生图消息默认跳过自动 inline 塞原图 base64（同群其他 agent 默认读 `imageText`，需细看再调 `view_image`），避免 N 人群聊同轮放大 N 倍图像输入费。

### 4. 双协议适配与外链 4 路护栏

- **双协议与共享鉴权**：覆盖 OpenAI Images 协议与 Gemini 双形态（`generateContent` 原生生图 / Imagen `:predict`）；抽离 `resolveGeminiHeaders` 复用既有 Provider 鉴权、代理及 OAuth2 401 单次刷新逻辑。
- **外链 4 路 SSRF / OOM / 魔数护栏**：OpenAI 返回外链 `url` 二次拉取强制走 `outboundFetchWithCleanup` + `minRing: RING_PUBLIC`（防字面 IPv4/IPv6 回环、DNS rebinding 与 302 跳内网）+ 流式字节上限截断防 OOM + `sniffImageMime` 魔数验真拒收 SVG / HTML。

### 5. `POST /api/image-gen/test` 同源硬闸

- 支持指定 `modelKey`、默认候选或临时覆盖字段，强制走同一套预占 / 记账 / 日限硬闸，并附 **5 次/分**限流。
- Vault 锁定遇到凭据读取时返回 **`423 VAULT_LOCKED`**（不预占、不记账）；零价临时覆盖且 `maxPerDay === 0`（非 mock）时直接拒收 **`400 UNPRICED_TEST_REQUIRES_DAILY_LIMIT`**。

### 6. 最小形态按日预算硬闸（`settings['budget.daily']`）

- **零 Schema 记账与聚合**：生图流水写 `cost_ledger` 既有枚举 `kind: 'other'` + 结构化前缀 `detail: 'image_gen:v1 ...'`，`purposeOf()` 匹配 `detail.startsWith('image_gen:')`，SQL 聚合使用 `detail GLOB 'image_gen:*'` 与其逐字符等价。
- **双门禁假时钟与跨午夜安全**：引入双门禁测试时钟（`setBudgetClockForTest`），`inFlightLeases` 按 `leaseId` 精确管理并仅聚合 `lease.dateKey === todayKey`，消除跨午夜撕裂；对话侧每跳发前保守预占 + 流式前轻量重查；后台任务遵循 `includeBackground` 开关，超预算时优雅跳过不崩溃。

### 7. 前端展示、设置卡片与路由扩展

- 聊天气泡为 AI 生图增加「**AI 生成**」角标与模型/提示词提示；设置页「识图 / 媒体」新增 **`ImageGenCard`**（多候选管理与测试），「费用」新增 **`DailyBudgetCard`**（全局 / 按 provider 日预算与状态）。
- 新增 **6 条** API 路由（路由快照 **149 → 155 条**），设置声明基线 **53 → 55**，`CONFIG.md` 同步更新为 **37 全局键 / 28 规则键 / 25 环境变量**。

---

## 二、验收与实测

- **基线**：v1.19.0 为 **163 套 / 5097 项**。
- **新增套件**：`scripts/accept-image-gen.mjs`（**32 项**全绿），覆盖多候选配置与未定价安全绑定、动态 schema（单/多候选与 `UNKNOWN_IMAGE_MODEL`）、四阶段状态机 / `stickyDebt` 原子落盘 / 落盘前刹车 0 孤儿 / 防 N 倍喂图 / `visibleOutput`、OpenAI + Gemini 双协议与外链 4 路 SSRF/OOM/魔数护栏、`/api/image-gen/test` 同源闸门 / 限流 / `423 VAULT_LOCKED` / `UNPRICED_TEST_REQUIRES_DAILY_LIMIT`、以及按日预算跨午夜与 `includeBackground` 跳过。
- **全量回归与构建**：
  - `npm run typecheck`：0 错。
  - `npm run build`：通过。
  - 全量基线：**164 套 / 5129 项**全绿。
  - `node scripts/accept-count.mjs`：0 漂移。
  - `node scripts/check-promises.mjs`：0 新增违规。
- **未手测范围（不写成已验）**：
  - 真实 OpenAI / Gemini 上游生图 API 实网出图与浏览器内多候选设置表单 / 日预算卡片手测留给六月按需体验。

---

## 三、升级与回滚提示

- **零 Schema 升级（维持 v15）**：无 DDL、无数据库迁移、零新增 npm 依赖，老库直接启动即可。
- **软开关停用与安全回退**：关闭 `imagegen.config` 生图总开关与 `budget.daily` 预算总开关即可无感停用；未改表结构，如需回滚可直接安全回退至 `v1.19.0`。
