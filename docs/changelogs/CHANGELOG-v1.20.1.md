# CHANGELOG · v1.20.1

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：会话段交互精简（废除写落点双轨状态机）、已归档段查看拦截与取消归档自动切入，以及仅限已归档会话段的安全永久删除

---

## 一句话

**零 DB Schema 变更（维持 `v15`）、零新增 npm 依赖，废除 `writeTarget` 独立写落点与顶部「新会话」按钮，收敛为「点到哪个未归档段就往哪段发、失效目标硬阻断绝不串段」的单一状态机（保留顶部段切换器与左栏右键「新建会话段」并存）；点击已归档段原地弹提示拦截查看、取消归档后自动切入该段；补齐 `DELETE /api/sessions/:id` 仅限已归档会话段的单事务永久删除闭环（清理 `messages_fts → messages → sessions`、落库 `chat.seq_floor.<chatId>` 并拆分 `maxSeq` 与 `seqWatermark` 防止游标倒退、四道轻量并发守卫不误刹同群活跃段、完整保留 `cost_ledger` / `memories` / `vision_cache` / `data/blobs/`）与前端双入口二次确认浮层；路由快照同步 155 → 156，新增 `scripts/accept-session-ux-delete.mjs` 18 项，全量 165 套 / 5147 项全绿，`typecheck` 0 错，`build` 通过，`accept-count` 0 漂移，`check-promises` 0 违规。**

---

## 六月原话 / 拍板记录

- 原始需求：「① 取消「取消归档并继续」与「正在往这段写」两套分离状态，改为点到哪个未归档会话段就直接在哪个会话段发送内容（`全部（按时间线）` 视图下回落到最新未归档段）；② 点击已归档会话段时，明确提示「已归档对话暂时无法查看，请取消归档后查看。」；③ 新增删除已归档会话段功能（二次确认防误删，妥善处理关联消息/FTS 与既有成本账本统计）。」
- 方案拍板：**「按默认开」**（§6 4 条默认项全采纳：① 方案 A 仅前端拦截已归档段查看、后端保持只读兼容以保全导出与外部读取；②「全部（按时间线）」视图继续展示已归档段消息；③ 点击「取消归档」后自动切入该段并收起菜单；④ 写过 `chat.seq_floor.*` 后采用向前修复或带库备份回退）。
- 设计定稿：[`docs/design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md`](../design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md)（v2 终审定稿；沿用 schema v15 不变）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md`](../reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md)（小白 / 小嘎 / 小咪 2 轮评审 3/3「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. 前端单一状态机与显式三态防串段

- **彻底移除双轨写落点**：`apps/web/src/lib/store.ts` 移除 `writeTarget` 与 `setWriteTarget`；`apps/web/src/lib/sendtarget.ts` 改为显式三态 `resolveSendSessionId`（`default` / `explicit` / `blocked`），并抽出纯函数 `reconcileSessionFilter`、`onSelectSessionItem` 与 `deleteConfirmTransition`。
- **硬阻断失效目标**：`store.ts` 新增按 chat 递增的 `sessionsReqSeq` 与 `refreshSessionsAndReconcile` 丢弃并发乱序旧响应；`send()` 遇 `blocked` 直接硬拦并触发对账刷新，避免竞态下静默串入最新活跃段。
- **交互精简与双入口新建**：`SessionBar.tsx`、`SessionBar.module.css`、`Composer.tsx` 与 `ChatList.tsx` 撤除落点栏与顶部「新会话」按钮，改为顶部会话段切换器与左栏右键「新建会话段」并存。

### 2. 已归档段查看拦截与取消归档自动切入

- **前端原地拦截（方案 A）**：在 `SessionBar` 点击已归档段时原地弹出「已归档对话暂时无法查看，请取消归档后查看。」并保持菜单展开、不切换当前视图；后端 `GET /api/chats/:id/messages?session=` 维持只读兼容，不破坏导出、外部通道 `podchat_read` 与既有归档翻页回归。
- **全部时间线与取消归档流转**：「全部（按时间线）」视图继续展示已归档段历史消息；点击「取消归档」成功后自动切入该段并收起菜单，可直接续聊。

### 3. 仅限已归档会话段的永久删除与单调水位

- **路由与快照**：`apps/server/src/api/routes/chats.ts` 新增 `DELETE /api/sessions/:id`（非归档段拒 `409 SESSION_NOT_ARCHIVED`，缺失返 `404`），`scripts/fixtures/routes-snapshot.json` 路由基线由 **155 → 156**；`apps/web/src/lib/api.ts` 新增 `deleteSession`。
- **纯 `maxSeq` 与 `seqWatermark` 拆分**：`apps/server/src/core/repo.ts` 保持 `maxSeq` 纯粹返回现存消息最大 `seq`（不污染外部未读数、`since` 与空群判断），新增 `readSeqFloor` 与 `seqWatermark` 驱动 `nextSeq` 单调递增；`deleteChat` 同事务清理 `chat.seq_floor.<chatId>`。
- **单事务数据清理边界**：`deleteArchivedSession` 在单一 `BEGIN IMMEDIATE` 事务内复验归档态、抬高 `chat.seq_floor.<chatId>`，并按 `messages_fts → messages → sessions` 顺序硬删；完整保留 `cost_ledger`、`memories`、`vision_cache` 与磁盘 `data/blobs/`。
- **前端二次确认浮层**：新建 `apps/web/src/components/DeleteSessionConfirmModal.tsx`，`SessionBar` 与 `ChatList` 归档弹窗双入口均走二次确认防误删；`apps/server/src/core/types.ts` 中 `session_changed.action` 新增 `'deleted'`。

### 4. 四道轻量并发守卫与 `retry`/`continue` 归档拦截

- **无误刹并发锁**：`apps/server/src/core/brake-control.ts` 新增 `deletingSessions` 锁（不调用群级刹车，不影响同群其他活跃段）；`apps/server/src/core/summarize.ts` 落库前复验 `isSessionDeleting`；`apps/server/src/core/orchestrator.ts` 在 `runRound` / `runSubRound` 入口拦截正在删除的段；`repo.ts` 的 `appendMessage` 在事务内校验会话段存活。
- **补齐重试/续写归档拦截**：`orchestrator.ts` 与 `api/routes/chats.ts` 对已归档段消息调用 `retry` / `continue` 时返回 `409 SESSION_ARCHIVED`（`session_archived`）。

---

## 二、验收与实测

- **基线**：`v1.20.0` 为 **164 套 / 5129 项**。
- **新增套件**：`scripts/accept-session-ux-delete.mjs`（**18 项**全绿），覆盖三态 `resolveSendSessionId`、预览/发信阻断、已归档段拦截与取消归档自动切入、`DELETE /api/sessions/:id` 事务清理与保留边界、`maxSeq` / `seqWatermark` 与游标/`since` 单调性、并发守卫、`retry`/`continue` 409 拦截以及前端纯决策函数与组件接线。
- **同步更新与关键回归**：
  - `accept-send-target`：**69/69**（同步单一状态机口径）；
  - `accept-archive-delete-chat`：**15/15**（同步支持删除已归档段）；
  - `accept-image-gen`：**32/32**（`F-01` 路由数放宽为 `>= 155`）；
  - `accept-timeline`（**53/53**）、`accept-v1131-fixes`（**16/16**）、`accept-route-split`（**44/44**）、`accept-sessions` 全绿。
- **全量回归与构建**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 全量基线：**165 套 / 5147 项**全绿；
  - `node scripts/accept-count.mjs`：0 漂移；
  - `node scripts/check-promises.mjs`：0 违规。
- **本地 `dist` 实测**：
  - 已重打 `dist` 并重启 `http://127.0.0.1:2333`（`pid=68412`，`version=1.20.1`，`schema=15`，Vault 已解锁，`DELETE /api/sessions/nonexistent` 返回 HTTP 404）。
- **未手测范围（不写成已验）**：
  - 浏览器内会话段下拉菜单、点击已归档段提示、取消归档自动切入与删段确认浮层的实机交互视觉。

---

## 三、升级与回退提示

- **零 Schema 升级（维持 v15）**：无 DDL、无数据库迁移、零新增 npm 依赖，老库直接启动即可。
- **回退边界**：未删除过包含最大 `seq` 的已归档段（未写入 `chat.seq_floor.*`）时可直接回退至 `v1.20.0`；一旦落库 `chat.seq_floor.*`，回退至 `v1.20.0` 会忽略该水位键导致后续消息重用历史 `seq` 影响游标与外部 `since`，异常时采取向前修复或连同数据库备份一起回退。
- **发布状态**：收尾断言通过后由本轮直接打包签名并发布 GitHub Release `v1.20.1`（只挂 zip），打包哈希随后回填 `docs/release/README.md`。
