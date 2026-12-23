# CHANGELOG · v1.17.2

> 发布日期：2026-12-23 · schema **v15**（`messages.completed_at`，零新增 npm 依赖）· by 知理
> 定位：#4 agent 回复时间改记「完成时刻」（`messages.completed_at`，schema v14 → v15）+ #1 历史消息带时间戳进上下文
> 计划定稿：[`docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md`](../plans/20261223/PLAN-20261223-v1.17.N-optimization.md)（v3）· 评审：[`docs/reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md`](../reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md)

---

## 一句话

**新增 `messages.completed_at`（schema v15）记 agent 回复进入终态（`done | error | aborted`）的时刻，历史消息进上下文带本地时区秒级时间戳（agent 终态答句 `[开始 → 完成]`、其余单 `[开始]`），静态段顶部加一行常量图例，原文窗预算按格式化后全文（含说话人前缀 + 时间戳）估算，`renderMessageText()` 原样不动；`accept-message-time` 18 项，全量 157 套 / 4949 项。**

---

## 六月原话 / 开工确认

- 六月原话：「继续开发podchat，先整理现状写plan」（2026-12-23）。
- PLAN 2 轮群评审（猫猫 / 小嘎 / 小咪，3/3「能」、阻塞 0）；六月 2026-12-23 拍板并回「其他没问题，开工」：A1 / A2 / A3 / A5 / A6 按默认；**A4 改成聊天窗口里的文件卡右键不加删除**（FilesPanel 原有删除不动）；**A7 改成原路径不存在 / 不可读 / 变目录 / 越界时直接提示「原文件已删除」，不降级读发送时 blob 快照**。A1 的版本切法：v1.17.2 = #4 + #1；v1.17.3 = #2 + #3 + #6；v1.17.4 = #5（5a / 5b）。
- 本版只做 #4 + #1；#2 标题置顶、#3 气泡时间、#6 抽签首槽避让、#5 文件卡不在本版范围。
- 1 个实现子代理（v1172-impl）改代码 + `accept-message-time`；根会话核 diff、重跑断言与收尾；本批文档 by 知理。

---

## 一、逐项做法与边界

### 1. `messages.completed_at`（schema v15）

- **数据模型**：`messages.completed_at INTEGER`，可空；`apps/server/src/db/schema.sql` 新库定义带该列；`apps/server/src/db/index.ts` 的 `SCHEMA_VERSION` 14 → 15，`migrate()` 用既有 `ensureColumn(instance, 'messages', 'completed_at', 'INTEGER')` 幂等补列（老库含 v14 直接开，`schema_version` 自动升 15）。**旧行不回填**，保持 NULL。
- **终态写入**：`repo.updateMessageStatus(id, status, at = Date.now())` 加可选第三参（生产不传 = 当前时间；隔离验收传固定时钟）。新状态是 `done | error | aborted` 时同一条 SQL 写 `completed_at = COALESCE(completed_at, ?)`（首次终态时刻生效，后续重复终态不改写）；`streaming` / `queued` / `interrupted` 不碰 `completed_at`。`reconcileStale()` 把启动时遗留的 `streaming` / `queued` 修补为 `interrupted` 时**保持 `completed_at` 为 NULL**（不是真实完成）。`retryMessage()` / `continueMessage()` 各自新建 `attempt_idx + 1` 的新消息行：旧行保留自己的 `completed_at`，新行完成后再写自己的。
- **不改口径**：`created_at`、`latency_ms` 定义、冷却、摘要日期、导出日期、成本账本均不改；`completed_at` 只作展示与上下文的完成时刻。旧行 / NULL 回退 `created_at`；不用 `created_at + latency_ms` 近似（`latency_ms` 从 `runTurn()` 入口起算，不含排队与 `runGate()` 等待）。
- **透出**：`MessageRow.completed_at: number | null`；`MessageDto` 增 `completedAt: number | null`；`api/ext` 的 `toExtMessageDto` 输出 `completedAt: number | null`（始终带键，user / 旧行 / 未完成为 null，`createdAt` 原义保留）；web `Message.completedAt?: number | null`。无新错误码、无新路由，additive nullable column / field。
- **展示取时**：`repo.lastMessagePreviews` 多选 `completed_at`，`previewOfRow` 的 `at = sender_kind === 'agent' ? (completed_at ?? created_at) : created_at`（user / 其它 kind 不串列）；新增 `apps/web/src/lib/messageTime.ts` 的 `displayedAt(msg)`（agent 取 `completedAt ?? createdAt`，其它 kind 取 `createdAt`），`apps/web/src/lib/chatpreview.ts` 改用它。本版只加这一个纯函数；气泡悬停 / 纯表情补时间 / 复制 Markdown 换 `displayedAt` 留 v1.17.3（#3）。按天分组仍按 `createdAt` / seq（`MessageList` 未改）。

### 2. 历史消息带时间戳进上下文（`apps/server/src/core/context.ts`）

- **格式**：新增导出 `formatPromptMessage(m, speakerPrefix, body)`，时间戳在说话人前缀**之后**、本地时区（与 `## 现在` 同）、秒级零填充：
  - 用户 / 旧 agent（`completed_at IS NULL`）/ 未完成 / `completed_at === created_at`：单时间 `[YYYY-MM-DD HH:MM:SS]`。用户与自己的 assistant 行无说话人前缀，时间戳在行首。
  - agent 终态（`done | error | aborted`）且 `completed_at` 非空并与 `created_at` 不同：`[YYYY-MM-DD HH:MM:SS → YYYY-MM-DD HH:MM:SS]`（左 = 落库 / 排到时间 `created_at`，右 = 回答完成时间 `completed_at`）。例：`【小嘎】[2026-12-23 10:15:30 → 2026-12-23 10:15:45] <正文>`。
  - 外部 agent 当前总是直接落库、`completed_at` NULL → 单时间，`startsWith('【外部来源·外部】')` 的读法保持。
  - 历史仍按 seq 排序；左列 `created_at` 随 seq 不下降，右列 `completed_at` 可以晚于后续 tool / file 行的 `created_at`（不重排）。
- **`renderMessageText()` 完全未改**：直接调用不带时间戳（附件 / 识图判据继续走原文），只在 `assemble()` 历史循环最外层拼时间。
- **图例**：静态段顶部（当前是 `identity` 段最前、`你是「…」` 之上）加常量图例：`原文窗每行开头的 [YYYY-MM-DD HH:MM:SS] 是消息时间；agent 的 [开始 → 完成] 后者是回答完成时间。` 纯常量、不含挂钟；`segmentHashes.name='identity'` 覆盖它（升级后同一 chat 的 identity hash 变一次，之后稳定），`skeletonChars` 不变（仍只量 memory + rules）。v1.17.3 加 `## 当前会话` 时把它插在图例之上。
- **原文窗预算**：`assemble()` 在预算前先给每条 `recent` 算最终 `{ role, content }`（`memberById` / `lookupSender` 提前到预算前）；`usedVerbatim` / `stats.verbatim.tokens` / `tiers.l1.tokens` 按**格式化后全文（含说话人前缀 + 时间戳 + `renderMessageText()` 输出）**估 token，不再只看 `m.body.text`；`picked` 与 push 复用同一份内容。同样窗口下长会话 L1 条数可能比旧版略少。
- `## 现在` 保持现状（分钟级、只表示此刻、不含历史时间）；摘要、导出、冷却、成本账本仍按 `created_at`；消息时间回退只用 `created_at`，不用 `created_at + latency_ms` 伪造。

### 3. 验收与测试配套（`scripts/accept-message-time.mjs` 等）

- 新增 `scripts/accept-message-time.mjs` **18 项**，已登记 `scripts/lib/suites.mjs`（`tsx:true`）；进程内隔离 `buildFastify` + 隔离 DB + 本地假 openai-compat SSE 端点，不碰 live `data/app.db`。
- 13 个既有 `accept-*.mjs` 只改 schema / health 版本字面 14 → 15（含标签与 `accept-proxy` #29），未改断言逻辑或项数；`accept-provenance` 未改且仍绿。
- `docs/reference/EXTERNAL-API.md` 消息 DTO 示例加 `completedAt` 并补字段说明（实现子代理已改，本批文档未重复改）。

---

## 二、验收与实测

- **基线**：发版前 v1.17.1 / schema v14 / **156 套 / 4931 项**全绿。
- **先红**（只加断言、生产源码未改）：`accept-message-time` **0/18**，exit 1（`tmp/v1172-red.log`）。
- **后绿**：`accept-message-time` **18/18**，exit 0（`tmp/v1172-green.log`）；`npm run typecheck` 双端 **0 错**。
- **回归**：PLAN §5.1 必跑 7 套全绿 —— `accept-attachments` 32/32、`accept-sticker-cache` 68/68、`accept-mergefix` 12/12、`accept-vision-context` 88/88、`accept-provenance` 41/41、`accept-summary` 57/57、`accept-continue` 30/30。另跑 `accept-reconcile` 8/8、`accept-brake-abort` 21/21、`accept-gate-speaker` 13/13、`accept-memory-rules` 53/53、`accept-handoff` 20/20、`accept-v1131-fixes` 16/16、`accept-fork` 38/38、`accept-interactions` 35/35、`accept-lineage` 19/19、`accept-config-doc` 10/10，以及 13 个更新版本期望的套件（`accept-cost-fx` 80/80 等）全绿。
- **全量**：**157 套 / 4949 项**（基线 156 套 / 4931 项 + 本套 18 项；以根全量终验与 `node scripts/accept-count.mjs --write` 对账为准）。
- **实现批边界**：实现子代理批内未 build / 未重启 / 未跑全量 / 未写 live 库（按施工单禁令）；全量终验、dist 重启、live v14→v15 迁移、`/api/health`（`1.17.2 / schema 15`）与最终手测由根收尾执行。本版无气泡 / 悬停 UI 改动；web 侧只改侧栏会话预览取时，未做浏览器手测。

---

## 三、升级提示与发版边界

- **schema v14 → v15**：老库直接开 —— 启动时 `migrate()` 以 `ensureColumn` 幂等补 `messages.completed_at INTEGER`，`schema_version` 自动升 15；新库 DDL 自带该列。
- **旧行不回填**：`completed_at` 保持 NULL；显示 / 上下文 / 预览回退 `created_at`，不出现 `null` / `NaN`，也不用 `latency_ms` 推算。只有经 `updateMessageStatus` 进入终态的新消息才有完成时刻；直接 `appendMessage({ status:'done' })` 的旧行 / system / 部分外管消息保持 NULL。
- **`reconcileStale` 的 `interrupted` 不算完成**：`completed_at` 保持 NULL，显示回退 `created_at`。
- **界面**：v1.17.2 只在数据层 / 上下文 / 会话列表预览生效；气泡底部与悬停仍是旧形态，完整 `YYYY-MM-DD HH:MM:SS` 悬停、纯表情补时间在 v1.17.3。
- **发布**：**待发布 —— 未打包、未发版**（六月点头后再打包签名并发布 GitHub release，只挂 zip）。`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 / v1.17.1 / v1.17.2 合并待六月点头。
