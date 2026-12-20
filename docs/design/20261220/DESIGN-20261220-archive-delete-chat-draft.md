# DESIGN：v1.14.0 归档文件夹删除整个已归档会话

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**已于 v1.14.0 落地验收（151 套 / 4826 项全绿）**（v3.1 定稿；小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)）
> 六月原话（2026-12-19 拍板）：「归档文件夹只删整个已归档会话，不删单个会话段；需走 DESIGN + 拉小克/小嘎/小白评审，重点补齐 `deleteChat` 在途活动中止 `abortChatActivity`、`chats_changed` 广播与二次确认边界。」
> by 知鱼 · 生成于 2026-12-20 04:16 · 更新于 2026-12-20 05:26（v3）

---

## 0. 一句话

在前端归档文件夹的「已归档会话」行新增带强二次确认的**删除整个已归档会话**入口（严禁删除单个会话段），并补齐后端 `DELETE /api/chats/:id` 与归档（`0→1`）的在途活动硬中止、`brakeEpoch` 永不归零、`reflect`/`summarize` 事务复验防 TOCTOU、群级记忆级联、`/wait` 早退、`chats_changed` 广播及前端 `refreshStore()` 删除退避。

### 0.1 最需要评审的 4 个方向（v2 已按首轮阻塞项加固）

1. **删除并发状态机（零 TOCTOU、epoch 永不归零、统一拒新写）**：
   - `DELETE /api/chats/:id` 不再设 60s 墓碑 TTL、不再调用 `dropBrakeEpoch(id)`——`bumpBrakeEpoch(id)` 保留至进程重启，杜绝超 60s 的长反思/摘要回流；
   - `isChatBraked(chatId, expectedEpoch)` 核实全仓 **29 处**生产调用点（`orchestrator.ts` 26 处 + `turn.ts` 3 处，见 §2.3 完整逐行清单），在 `deletingChats.has(chatId)` 或 `!getChat(chatId)` 时统一返回 `true`；
   - `deletingChats` 期间全写入入口统一拒接 `409 DELETE_IN_PROGRESS`，事务失败安全释放锁不发假广播；
   - `reflect.ts` / `summarize.ts` 写回改为在同步 `BEGIN IMMEDIATE` 事务内复验 `chats` 存在，彻底消灭 `await LLM` 导致的 TOCTOU 孤儿重插。
2. **归档中止精确判定式（含入参归一化）**：`PUT /api/chats/:id` 先对 `req.body.archived` 做统一归一化（`1 | true -> 1`、`0 | false -> 0`、非法类型返 `400`），且仅当**库内旧值 `existing.archived === 0` 且归一化后 `normalizedArchived === 1`** 时才调用 `bumpBrakeEpoch` + `abortChatActivity`，既兼容前端布尔/数字传参又保证改标题/改规则绝不误砍在途回合。
3. **数据清理边界与硬删知情确认**：同一 `BEGIN IMMEDIATE` 事务级联删除群级记忆（`owner_kind='group' AND owner_id=?` 及索引/修订/向量）与既有 7 表；明确保留 `cost_ledger`、`agent`/`user` 记忆、`vision_cache`、`data/blobs/` 磁盘文件；硬删无回收站须请六月知情确认。
4. **前端同步与行为级验收**：补发 `broadcast({ t: 'chats_changed', chatId })`；抽出纯函数 `reconcileStoreAfterBootstrap` 修复 `store.ts:448-463` 删除后 404 并可直接写行为级单测；强化慢 mock 流真实中止与 `<= 1` 轮询周期 `chat_gone` 断言。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | 能否删除单个已归档会话段 | **明确不做**，归档弹窗下方 `archivedSessions`（`ChatList.tsx:491-510`）保持只读 | 六月 2026-12-19 明确拍板 |
| D2 | Schema 是否变更 | **不变（维持 v14）**；`chats.archived INTEGER DEFAULT 0` 已够用 | 无需新增列或迁移 |
| D3 | 不存在会话删除返回码 | `404 { error: 'NOT_FOUND' }` | 原 `chats.ts:272-278` 静默返 200，掩盖误删/双删 |
| D4 | `archivedOnly=1` 护栏 | 当 `?archivedOnly=1` 时校验 `chat.archived === 1`，否则返 `409 CHAT_NOT_ARCHIVED`；未传参数保留对 `ChatsTab` 兼容（待拍板 Q1） | 保证归档文件夹绝不会误删活跃会话，不误伤现有回归 |
| D5 | 在途活动中止、epoch 保留与失败语义 | `deletingChats.add(id)`（期间全写入入口拒 `409 DELETE_IN_PROGRESS`）→ `bumpBrakeEpoch(id)`（**永不归零，不调 `dropBrakeEpoch`**）→ `abortChatActivity(id)` → `deleteChat(id)` 事务 → `dropStickerWindow(id)` → `broadcast({ t: 'chats_changed', chatId: id })`；事务抛错则释放 `deletingChats`、不广播、透传 500 | 消除原 60s TTL 过短问题与 `dropBrakeEpoch` 归零绕过 Dekker 缺陷 |
| D6 | 归档（`0→1`）触发中止判定式 | 对 `req.body.archived` 统一归一化（`1 \| true → 1`、`0 \| false → 0`、非法值 `400`）并传入 `updateChat`；仅当 `existing.archived === 0 && normalizedArchived === 1` 时调 `bumpBrakeEpoch(id)` + `abortChatActivity(id)` | 兼容数字与布尔入参，避免改标题/改置顶等普通 `PUT` 误杀在途回合（属行为变更，入 §6 拍板） |
| D7 | 群级记忆 / 反思 TOCTOU / Blob 边界 | **删**：群级 `memories`（+ FTS/revisions/vectors）与既有 7 表；**留**：`cost_ledger`、`agent`/`user` 记忆、`vision_cache`、`data/blobs/`；`reflect`/`summarize` 写回在 `BEGIN IMMEDIATE` 事务内复验 `chats` 存在 | 彻底根治群级记忆孤儿与 `await LLM` 后 TOCTOU 重插 `reflect_state` |
| D8 | `/api/ext/chats/:id/wait` 早退 | 400ms 轮询循环内（`ext.ts:1574-1609`）每轮复验 `getChat(id)`，消失于 ≤1 个轮询周期内返回 `{ reason: 'chat_gone', messages: [] }` | 杜绝删聊后空转长达 240s |

---

## 1. 目标 / 非目标

- **目标**：
  1. 在 `ChatList.tsx` 归档文件夹弹窗「已归档会话」列表中，提供强二次确认的「删除整个已归档会话」操作。
  2. 封堵 `DELETE /api/chats/:id` 与归档操作引发的在途 LLM 扣费、TOCTOU 孤儿 `reflect_state`、孤儿群级记忆、`/wait` 长空转、多标签页 UI 404 错乱。
  3. 保持 schema v14 与既有 `/api/ext/*` 兼容（仅 `/wait` 增 `chat_gone` 早退）。
- **非目标**：
  - 不支持删除单个会话段（`sessions`）。
  - 不做会话回收站 / 软删除 / 撤销删除（硬删不可逆，以强二次确认边界兜底）。
  - 不做磁盘 `data/blobs/` 引用计数与垃圾回收。

---

## 2. 现状与约束（已核实源码）

1. **后端路由与 DB 现状**：
   - `GET /api/chats?archived=1`（`routes/chats.ts:76-86`）与 `GET /api/bootstrap`（`routes/system.ts:184-215`）按 `chats.archived` 过滤；归档/恢复走 `PUT /api/chats/:id`（`chats.ts:190-237`）。
   - `DELETE /api/chats/:id`（`chats.ts:272-278`）：直接 `deleteChat(id)` + `dropStickerWindow(id)` + `dropBrakeEpoch(id)` 返 `{ ok: true }`——缺存在性校验、缺 `archived` 护栏、缺 `abortChatActivity`、缺 `chats_changed` 广播。
   - `deleteChat(id)`（`repo.ts:837-854`）：`BEGIN IMMEDIATE` 删 `messages_fts`/`messages`/`sessions`/`chat_members`/`cursors`/`reflect_state`/`chats` 7 表；漏删群级 `memories`（`owner_kind='group'`, `schema.sql:130-143`，无 FK）。
2. **竞态与前端现状**：
   - `reflect.ts:149-164` `readState(chatId)` 及写回与 `summarize.ts:287-315` 在入口检查和落库之间跨着 `await LLM`，存在 TOCTOU 竞态。
   - `ext.ts:1531-1635` `/wait` 仅入口查一次 `getChat`，400ms 循环（L1574-1609）内不复验。
   - 归档文件夹位于 `apps/web/src/components/ChatList.tsx:66-117, 445-514`（L462-475 为已归档整聊行，L491-510 为只读 `archivedSessions`）；`store.ts:448-463` `refreshStore()` 对已删 `activeChatId` 无条件 `loadMessages` 触发 404。
3. **全仓 `isChatBraked` 调用点逐一核对清单（已实测 `Select-String`，合计 29 处生产调用）**：
   - `apps/server/src/core/orchestrator.ts` 共 **26 处**（逐行核清：L394、L409、L426、L495、L939、L959、L972、L989、L1083、L1090、L1196、L1220、L1262、L1293、L1302、L1313、L1342、L1371、L1425、L1484、L1548、L1566、L1577、L1604、L1774、L1869——覆盖入场识图、回合启停、门控、反思触发 L1302、摘要触发 L1313、续写/重试；另 L14/L194 为 import/re-export 非调用点）；
   - `apps/server/src/core/turn.ts` 共 **3 处**（L92、L329、L412——覆盖 turn 入口与开流前/中闸门；另 L31 为 import）；
   - 外部测试调用：`scripts/accept-brake-abort.mjs:1281`（单测收尾调 `dropBrakeEpoch`，保留该导出专供测试清理）。
   - **逐一核对结论**：上述全部 **29 处**生产调用的唯一语义均为「本会话若不可继续推进则立即停手」（其中 L1302/L1313 用 `!isChatBraked` 控制是否启动反思/摘要）。因此把 `brake-control.ts:85` 的 `if (!fresh) return false;` 改为 **`if (deletingChats.has(chatId) || !fresh) return true;`** 对全部 29 处均为严格更安全的行为收敛，且**不破坏 `accept-outbound.mjs` C5 Dekker 零 await AST 校验**（函数保持纯同步零 await）。

---

## 3. 方案

### 3.1 后端删除状态机与并发防线

1. **刹车与删除锁原语（`apps/server/src/core/brake-control.ts`）**：
   - 导出内存集合操作 `markChatDeleting(chatId)` / `unmarkChatDeleting(chatId)` / `isChatDeleting(chatId)`。
   - 修改 `isChatBraked(chatId, expectedEpoch)`（L78-90）：
     - 第一步保留 epoch 校验；
     - 第二步若 `deletingChats.has(chatId)` 返回 `true`；
     - 第三步查 `const fresh = getChat(chatId)`：若 `!fresh` 返回 **`true`**（不再返回 `false`！）。
   - **绝不在生产删除路径调用 `dropBrakeEpoch(chatId)`**（`chatBrakeEpoch` 中的数值递增记录保留至进程重启；仅保留 `dropBrakeEpoch` 供测试清理用），彻底避免任何长耗时在途协程（> 60s）遇 epoch 归零复活。
2. **统一拒绝删除中写入**：
   - 在 `POST /api/chats/:id/messages`、`PUT /api/chats/:id`、`POST /api/chats/:id/retry`、`POST /api/chats/:id/continue`、`POST /api/ext/chats/:id/messages`、`POST /api/ext/chats/:id/round` 与 `startRoundFromMessage` 同步入口检查 `if (isChatDeleting(id))`，命中返 `409 { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' }`。
3. **`DELETE /api/chats/:id` 精确执行序列（`apps/server/src/api/routes/chats.ts:272-278`）**：
   1. 若 `isChatDeleting(id)` → `409 DELETE_IN_PROGRESS`。
   2. 查 `const chat = getChat(id)`：不存在 → `404 { error: 'NOT_FOUND', message: '会话不存在' }`。
   3. 若 `req.query.archivedOnly === '1' || req.query.archivedOnly === 'true'` 且 `chat.archived !== 1` → `409 { error: 'CHAT_NOT_ARCHIVED', message: '只能删除已归档的会话' }`。
   4. `markChatDeleting(id)`；
   5. `try {`
      - `bumpBrakeEpoch(id)`（单调递增不回退）；
      - `abortChatActivity(id)`（同步中止 `activeTurns`/`roundControllers`/`activeEntryVisions`/`activeGates`、清 `queueSnapshot`）；
      - `const deleted = deleteChat(id)`（见 §3.2 同步 `BEGIN IMMEDIATE` 事务；若此处异常抛错，SQLite 自动回滚，后续不广播、透传 500，已中止的在途回合由用户显式重发即可，不留假删状态）；
      - `dropStickerWindow(id)`；
      - `broadcast({ t: 'chats_changed', chatId: id })`；
      - 返回 `200 { ok: true, id, deleted }`；
      `} finally { unmarkChatDeleting(id); }`。
4. **归档中止精确判定与入参归一化（`PUT /api/chats/:id`，`chats.ts:190-237`）**：
   - 复用既有 `const existing = getChat(req.params.id)`（L192）；先对 `b.archived` 归一化：`b.archived === undefined ? undefined : (b.archived === 1 || b.archived === true ? 1 : b.archived === 0 || b.archived === false ? 0 : reply.code(400) 拒收)`，将 `normalizedArchived` 传入 `updateChat` / `engageChatBrake`；
   - 仅当 **`existing.archived === 0 && normalizedArchived === 1`** 时，同步写库后立即调用 `bumpBrakeEpoch(id)` + `abortChatActivity(id)`。既完整兼容数字 `1`/`0` 与前端布尔 `true`/`false`，又确保改标题、置顶、规则或对已归档会话重复提交绝不误触发中止。
5. **消除 `reflect` / `summarize` TOCTOU 孤儿写回与 `/wait` 早退**：
   - `apps/server/src/core/reflect.ts`：`readState(chatId)` 在入口检查 `if (!getChat(chatId) || isChatDeleting(chatId)) return null`；**反思 LLM 返回后，将写入 `reflect_state` 与群级记忆包裹在同一个 `BEGIN IMMEDIATE ... COMMIT` 事务中，首句复验 `SELECT 1 FROM chats WHERE id = ?`，不存在即 `ROLLBACK` 并静默丢弃**（零 await 窗口，彻底消灭 TOCTOU）。
   - `apps/server/src/core/summarize.ts`：摘要 LLM 返回后，在同步 `BEGIN IMMEDIATE` 事务内首句复验 `chats` 与 `sessions` 均存在后再 `UPDATE sessions SET summary = ...`，不存在即 `ROLLBACK` 放弃。
   - `apps/server/src/api/ext.ts:1574-1609`：`/wait` 循环每轮检查 `if (!getChat(chatId) || isChatDeleting(chatId))` 即刻返回 `{ messages: [], reason: 'chat_gone', ... }`。

### 3.2 `deleteChat(id)` 事务清理范围（`apps/server/src/core/repo.ts:837-854`）

在同一 `BEGIN IMMEDIATE ... COMMIT` 事务内按序执行：
1. 群级记忆级联（先于 `chats`）：
   - 查 `SELECT id, rowid FROM memories WHERE owner_kind = 'group' AND owner_id = ?`；
   - 若非空，依次删 `memories_fts`（按 rowid）、`memory_revisions`、`memory_vectors`、`memories`；
   - 不碰 `owner_kind IN ('agent', 'user')` 的记忆。
2. 既有 7 表删除（先 `messages_fts` 后 `messages`）：
   - `messages_fts` → `messages` → `sessions` → `chat_members` → `cursors` → `reflect_state` → `chats`。
3. 明确不动：`cost_ledger`（历史成本账本）、`vision_cache`（内容寻址缓存）、`data/blobs/` 与 `data/avatars/` 磁盘文件。
4. 返回统计 `{ messages, sessions, groupMemories }`。

### 3.3 前端 API、Store 纯函数退避与归档文件夹 UI

1. **API 客户端（`apps/web/src/lib/api.ts:603`）**：
   - 扩展 `deleteChat(id: string, opts?: { archivedOnly?: boolean })`，当 `opts?.archivedOnly` 为真时请求 `DELETE /api/chats/${id}?archivedOnly=1`。
2. **Store 退避纯函数（`apps/web/src/lib/store.ts:448-463`）**：
   - 抽出独立可单测纯函数 `reconcileActiveChatOnBootstrap(state, nextChats)`：当 `state.activeChatId` 非空且不在 `nextChats` 中时，返回清空状态 `{ activeChatId: null, messages: [], sessions: [], activeSessionId: null, writeTarget: null, replyTo: null, streaming: {}, queue: [], shouldLoadMessages: false }`；否则 `shouldLoadMessages: true`。
   - `refreshStore()` 调用该函数，仅在 `shouldLoadMessages === true` 时调 `loadMessages(chatId)`，彻底杜绝删聊后 404 与脏状态残留。
3. **归档文件夹 UI（`apps/web/src/components/ChatList.tsx:445-514`）**：
   - 仅在「已归档会话」行（L462-475）「恢复」按钮旁加危险红「删除」按钮；下方的 `archivedSessions`（L491-510）**绝不加任何删除按钮**并附说明「单个归档段不支持单独删除」。
   - 点击「删除」弹出独立内联确认浮层：明确展示「将永久删除已归档会话『{title}』，含全部消息、会话段与该群记忆（不可恢复、无回收站）」；「确认永久删除」按钮提交中 `disabled` 防重复点击，调用 `api.deleteChat(c.id, { archivedOnly: true })`；成功后从列表移除并触发 `refreshStore()`，失败清晰报错不吞错。

---

## 4. 迁移 / 回滚

- **迁移**：无 DB schema 变更（维持 v14）。
- **回滚**：代码回退即可无缝回到 `v1.13.1`；已硬删的会话数据本身不可回滚（靠二次确认浮层保护）。

---

## 5. 验收标准（新增 `scripts/accept-archive-delete-chat.mjs`，预计 15 项）

所有断言必须**先红后绿**，登记至 `scripts/lib/suites.mjs`，首行 `import './lib/isolate.mjs'`：

1. **正常删已归档整会话**：创建群聊（含多段 sessions、消息、cursor、reflect_state、群级记忆+修订+向量与 agent 级记忆、cost_ledger、共享磁盘 blob）→ 归档 → `DELETE /api/chats/:id?archivedOnly=1` 返 `200` + 统计计数；查库断言 `chats`/`sessions`/`messages`/`messages_fts`/`chat_members`/`cursors`/`reflect_state`/群级 `memories`（含 FTS/revisions/vectors）全归零，而 `agent` 级记忆、`cost_ledger` 与磁盘 blob 完好留存。
2. **未归档会话拦截（409）**：对 `archived = 0` 会话调 `DELETE /api/chats/:id?archivedOnly=1` 必返 `409 CHAT_NOT_ARCHIVED`，库内数据一行未少。
3. **不存在会话（404）**：删不存在 id 或重复删除同一 id 必返 `404 NOT_FOUND`。
4. **单会话段不可删**：`DELETE /api/sessions/:id` 返 `404`，且 `ChatList.tsx` `archivedSessions` 块不含删除操作。
5. **真慢 mock 流在途硬中止与 epoch 永不归零**：真实启动延迟 2s 吐字的 mock 回合（非假注入）→ 流中途触发归档并立即删除 → 断言 mock 上游流收到 abort、`isChatBraked(id, startEpoch) === true`、`currentBrakeEpoch(id) > 0`（永不归零）、等待 300ms 后库内零新增孤儿消息、零未捕获异常。
6. **`reflect` / `summarize` 真实 TOCTOU 并发防孤儿**：启动带延迟门栓的反思/摘要过程 → 在 LLM 等待门栓期间删除该会话 → 放行门栓让写回进入 `BEGIN IMMEDIATE` 事务 → 断言 `reflect_state` 为 0 行、`memories` 为 0 行、无未捕获异常。
7. **外部 `/wait` 单周期早退**：挂起 `GET /api/ext/chats/:id/wait?timeoutSec=30` → 触发删聊 → 断言在 **≤ 1 个轮询周期（≤ 500ms）内**以 `reason === 'chat_gone'` 返回。
8. **并发双删与删中拒写**：并发发出两个 `DELETE /api/chats/:id?archivedOnly=1` → 断言精确 1 个返 `200`、1 个返 `404` 或 `409`；在 `deletingChats` 置位态发消息/`PUT` 必返 `409 DELETE_IN_PROGRESS`。
9. **归档（`0→1`）中止 vs 改标题不误杀**：① 活跃慢流中 `PUT { title: '新名' }`（未改 `archived`）→ 流**不被中断**正常完成；② 活跃慢流中 `PUT { archived: 1 }` 与 `PUT { archived: true }`（`0→1`）→ 流均**立即中止**；传非法 `archived: 'yes'` 返 `400`。
10. **WS 广播必达**：WS 客户端监听 → 删已归档会话 → 必收 `{ t: 'chats_changed', chatId }`。
11. **前端 `reconcileActiveChatOnBootstrap` 行为单测 + UI 接线检查**：直接导入纯函数验证当前 `activeChatId` 从 bootstrap 消失时 `activeChatId/messages/sessions/streaming/queue/replyTo` 全部清零且 `shouldLoadMessages === false`；同时验证 `ChatList.tsx` 归档整聊行传 `archivedOnly: true` 并含确认浮层。
12. **既有刹车与出站守卫零回归**：`scripts/accept-brake-abort.mjs` 与 `scripts/accept-outbound.mjs`（C5 Dekker 零 await）全绿。

---

## 6. 开放问题（待评审 & 六月拍板）

1. **Q1（与总纲 Q2 联动）**：设置页 `ChatsTab.tsx:49-57` 保持可删任意会话，还是全局收紧为「必须先归档再删」？
   - **默认建议**：后端用 `?archivedOnly=1` 强护归档文件夹，`ChatsTab` 暂保兼容不误伤既有习惯与回归测试。
2. **Q2（行为变更 & 硬删知情确认）**：① 确认「归档（`0→1`）即同步中止在途回合」这一行为变更；② 确认硬删不可逆且群级记忆随群级联删除、无回收站（`agent`/`user` 记忆与 `cost_ledger` 保留）。
   - **默认建议**：两项均采纳，以强二次确认浮层兜底误触。
3. **Q3**：二次确认浮层用「展示标题/不可逆警告 + 点确认按钮（两步点击）」即可，还是要求手输会话标题？
   - **默认建议**：独立确认浮层 + 危险红按钮两步点击（不给高频清理添过度输入摩擦）。

---

## 7. 变更记录

- **v1（2026-12-20 04:16 · by 知鱼）**：初稿，基于 `chats.ts`/`repo.ts`/`brake-control.ts`/`orchestrator.ts`/`reflect.ts`/`ext.ts`/`ChatList.tsx`/`store.ts` 源码勘察形成。
- **v2（2026-12-20 05:04 · by 知鱼）**：按首轮三方评审全部阻塞项修订，**§0.1 / §0.2 / §2.3 / §3.1 / §3.3 / §5 / §6 同步**：① 列出全仓调用点逐一核对确认安全；② 移除 60s 墓碑 TTL、改为 `brakeEpoch` 永不归零（生产不调 `dropBrakeEpoch`）；③ `reflect`/`summarize` 改同步 `BEGIN IMMEDIATE` 事务内复验防 TOCTOU；④ 补充 `deletingChats` 全入口拒写 409 与事务失败回滚语义；⑤ 精确归档中止判定式并入拍板项；⑥ 强化慢流真实中止、≤500ms `chat_gone` 与 `reconcileActiveChatOnBootstrap` 行为单测。
- **v3（2026-12-20 05:26 · by 知鱼）**：按第二轮对账意见修订，**§0.1 / §0.2 / §2.3 / §3.1 / §5 / §7 同步**：① 修正 §2.3 `isChatBraked` 调用点精确计数为 `orchestrator.ts` 26 处 + `turn.ts` 3 处 = 全仓 **29 处**；② 核实 `chats.ts:190-237` 后对 `PUT /api/chats/:id` 的 `archived` 补齐 `1|true → 1` / `0|false → 0`（非法值 400）归一化，防止前端传布尔 `true` 漏中止，并同步补齐验收 #9。
