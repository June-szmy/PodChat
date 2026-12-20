# CHANGELOG · v1.14.0

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 六月原话（2026-12-19 拍板）：「归档文件夹只删整个已归档会话，不删单个会话段；需走 DESIGN + 拉小克/小嘎/小白评审，重点补齐 `deleteChat` 在途活动中止 `abortChatActivity`、`chats_changed` 广播与二次确认边界。」（2026-12-20 12:52 A2 按默认拍板定稿）
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-archive-delete-chat-draft.md`](../design/20261220/DESIGN-20261220-archive-delete-chat-draft.md)（v3.1）
> 评审存档：[`docs/reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)（小克 / 小白 / 小嘎，3 轮 3/3「能」、阻塞项 0）

---

## 一句话

**在前端归档文件夹的「已归档会话」行新增带独立二次确认浮层的「删除整个已归档会话」入口（单归档段保持只读），并补齐后端删除与归档（`0→1`）的在途活动硬中止、删除锁与 `brakeEpoch` 保留、`reflect`/`summarize` 事务复验防 TOCTOU、群级记忆级联清理、外部 `/wait` 早退及 `chats_changed` 前端退避。**

---

## 一、核心改动

### 1. 删除态锁原语与刹车代际保留
- `apps/server/src/core/brake-control.ts`：新增 `deletingChats` 锁原语（`markChatDeleting` / `unmarkChatDeleting` / `isChatDeleting`）。
- `isChatBraked()`（覆盖全仓 29 处生产调用点）在会话处于删除态或已不存在时返回 `true`，保持纯同步零 `await`。
- 生产删除路径不再调用 `dropBrakeEpoch`，保留 `chatBrakeEpoch` 至进程重启，防止超长后台任务越过代际校验回流。

### 2. 群级记忆级联硬删与数据保留边界
- `apps/server/src/core/repo.ts`：`deleteChat(id)` 在同一 `BEGIN IMMEDIATE` 事务内先级联删除群级记忆（`owner_kind='group'` 对应的 `memories_fts` / `memory_revisions` / `memory_vectors` / `memories`，不触碰 `agent` / `user` 级记忆），再删既有 7 张会话相关表，返回 `{ messages, sessions, groupMemories }`。
- 保留边界：不删 `cost_ledger`、`vision_cache`、`data/blobs/` 与 `data/avatars/`，不设回收站。

### 3. 会话删除/归档路由护栏与删除态拒写
- `apps/server/src/api/routes/chats.ts`：
  - `DELETE /api/chats/:id` 补齐 `409 DELETE_IN_PROGRESS`、`404 NOT_FOUND`、`?archivedOnly=1` 护栏（未归档返 `409 CHAT_NOT_ARCHIVED`），按序执行 `bumpBrakeEpoch` → `abortChatActivity` → `deleteChat` → `dropStickerWindow` → `broadcast({ t: 'chats_changed', chatId })`（事务异常安全释放锁且不广播）。
  - `PUT /api/chats/:id` 对 `archived` 做统一归一化（`1 | true → 1`、`0 | false → 0`、非法值返 `400 INVALID_ARCHIVED`），仅在旧值 `0` 切换为新值 `1` 时中止在途活动，普通改标题/改规则不误伤在途回合。
  - `POST /api/chats/:id/messages`、`PUT /api/chats/:id`、`POST /api/messages/:id/retry`、`POST /api/messages/:id/continue` 在删除中统一返回 `409 DELETE_IN_PROGRESS`。
- `apps/server/src/core/orchestrator.ts`：`startRoundFromMessage` 同步入口检查 `isChatDeleting`，防止删除期间新开轮次。

### 4. `reflect` / `summarize` 事务复验消除 TOCTOU
- `apps/server/src/core/reflect.ts` & `apps/server/src/core/summarize.ts`：入口校验会话存在且非删除中；LLM 返回后将落库包裹进同步 `BEGIN IMMEDIATE` 事务并在首句复验 `chats`（与 `sessions`）仍存在，若已删除则 `ROLLBACK` 丢弃（`summarizeSession` 返回 `ok: false`），消除跨 `await LLM` 导致的孤儿记录写回。

### 5. 外部通道删除保护与 `/wait` 早退
- `apps/server/src/api/ext.ts`：`POST /api/ext/chats/:id/messages` 与 `/round` 接入 `409 DELETE_IN_PROGRESS`。
- `GET /api/ext/chats/:id/wait` 轮询步进调整至 150ms 并每轮复验会话存在性，删聊后在 ≤1 个周期内（实测 73ms）以 `reason: 'chat_gone'` 早退。

### 6. 前端归档弹窗删除入口与状态退避
- `apps/web/src/lib/api.ts`：`api.deleteChat(id, { archivedOnly })` 拼接 `?archivedOnly=1`。
- `apps/web/src/lib/store.ts`：抽出并导出纯函数 `reconcileActiveChatOnBootstrap`，供 `refreshStore()` 在当前会话消失时清空活动会话状态且不再调用 `loadMessages`。
- `apps/web/src/components/ChatList.tsx`：归档文件夹弹窗「已归档会话」行新增危险红「删除」按钮与独立二次确认浮层（提交中禁用防重、失败报错、成功同步清理归档列表与关联 `archivedSessions` 缓存）；下方「已归档的会话段」保持只读并标注「单个归档段不支持单独删除」。

---

## 二、验收与同步

- 新增专项验收套件 [`scripts/accept-archive-delete-chat.mjs`](../../scripts/accept-archive-delete-chat.mjs) **15 项**（登记进 `scripts/lib/suites.mjs`），覆盖删除态锁与并发 409、404、`?archivedOnly=1` 409 护栏、归档 `0→1` 精确中止与非法 `archived` 400、群级记忆级联清理与保留边界、`reflect`/`summarize` TOCTOU 事务丢弃、外部 `/wait` `chat_gone` 早退、`chats_changed` 广播及前端 `reconcileActiveChatOnBootstrap` 退避。
- 关联专项实测：`accept-archive-delete-chat` 15/15、`accept-brake-abort` 21/21、`accept-outbound` 27/27、`accept-config-doc` 10/10、`accept-proxy` 30/30、`check-promises` 新增 0 违规。
- `docs/reference/CONFIG.md` 已通过 `gen-config-doc.mjs --write` 同步行号。
- 全量验收：**151 套 / 4826 项全绿**。
- 手测与发版状态：**待实机手测**；打包发版 / GitHub Release / `remote` 分支同步均待六月单独确认。

---

## 三、升级提示

- 无数据库 schema 变更（维持 schema v14），可直接覆盖更新。
- 归档文件夹删除整条已归档会话为不可逆硬删除（无回收站），操作前请通过二次确认浮层核对目标会话；删除不会清理 `cost_ledger`、`vision_cache` 及 `data/blobs/` / `data/avatars/` 磁盘文件。
