# v1.20.1 设计草案：会话段交互精简、已归档段查看拦截与安全删除

> 状态：**已定稿（v2 · 2026-12-29 六月拍板「按默认开」：§6 #1 方案 A / #2 全部视图继续展示 / #3 取消归档自动切入 / #4 接受 `seq_floor` 落库后仅前滚或连库回滚）**
> 基线：v1.20.0 / schema v15 / 164 套 5129 项全绿 / 155 条路由
> 目标版本：v1.20.1（零 Schema 变更）
> 六月原话：「① 取消「取消归档并继续」与「正在往这段写」两套分离状态，改为点到哪个未归档会话段就直接在哪个会话段发送内容（`全部（按时间线）` 视图下回落到最新未归档段）；② 点击已归档会话段时，明确提示「已归档对话暂时无法查看，请取消归档后查看。」；③ 新增删除已归档会话段功能（二次确认防误删，妥善处理关联消息/FTS 与既有成本账本统计）。」
> by 知鱼 · 生成于 2026-12-29（v2 吸纳小咪/小嘎/小白首轮评审修订）

## 0. 一句话

`v1.20.1` 在**零 DB Schema 变更（维持 `v15`）**的前提下，把会话段交互从「看哪段（`sessionFilter`）与写哪段（`writeTarget`）分离」收敛为**单一状态机（点到哪个未归档段就往哪段发，显式失效目标硬阻断绝不静默串段）**，在点击已归档会话段时拦截切换并弹出明确提示，同时补齐**仅限已归档会话段的永久删除闭环**（事务级清理消息与 FTS、`settings` 动态键持久化 `seq_floor` 与 `seqWatermark` 拆分以保持 `maxSeq` 纯净、四道轻量无误刹并发守卫、完整保留成本账本与长期记忆）。

### 0.1 最需要评审的 4 个方向

1. **前端单一状态机收口与显式三态防串段（废除 `writeTarget` 双轨）**：以 `sessionFilter`（`'auto' | 'all' | { sessionId }`）作为唯一事实源，发送消息与 `preview-round` 统一经 `resolveSendSessionId(sessionFilter, sessions)` 返回显式三态 `SendTargetResolution`（`default` / `explicit` / `blocked`），**严禁把失效段折叠成 `null` 静默串段**；抽出纯函数 `reconcileSessionFilter` 统一驱动 HTTP 降级与 WS `session_changed`，并以 `sessionsReqSeq` 丢弃并发乱序响应；移除 `SessionBar` 中「取消归档并继续」「在这段里继续」「正在往这段写」三组分离按钮，仅保留「归档 / 取消归档」与「删除（仅已归档）」。
2. **已归档段不可查看边界、`preview-round` 对齐与取消归档直入**：前端在 `SessionBar` 点击已归档段时经纯决策 `onSelectSessionItem` 就地拦截（保持菜单展开、不切视图、提示精确文案「已归档对话暂时无法查看，请取消归档后查看。」）；点击「取消归档」成功后默认直接切入该段并收起菜单；`Composer` 遇 `blocked` 时不发预览直接提示，并发窗口复用后端 `POST /api/chats/:id/preview-round` 已有的 `sessionError` 契约；后端推荐保持 `GET /api/chats/:id/messages?session=<archivedId>` 只读兼容（方案 A），列出方案 B 供拍板。
3. **零 Schema `seq_floor` 拆分 `maxSeq` 与 `seqWatermark` 语义**：删除包含当前最大 `seq` 的已归档段后，`maxSeq(chatId)` **保持纯粹「现存消息最大 `seq`」**，绝不混入 `seq_floor` 污染外部 `ext.ts` 未读数、`since` 或空群判断；新增独立高水位函数 `seqWatermark(chatId) = Math.max(maxSeq(chatId), readSeqFloor(chatId))`，`nextSeq(chatId) = seqWatermark(chatId) + 1` 保单调不回退，并在 `deleteChat` 事务内同步清理 `chat.seq_floor.<chatId>`。
4. **四道轻量无误刹并发守卫、`retry`/`continue` 归档守卫与诚实回滚边界**：因删段仅限 `status === 'archived'`，一期不侵入改造在途轮次表，改为「绝不调群级刹车 + `deletingSessions` 拦截摘要落库与排队轮次出队 + `appendMessage` 事务查 `sessions` 存活 + `deleteArchivedSession` 事务复验 `status === 'archived'`」四道轻量守卫；补齐 `retryMessage` / `continueMessage` 归档拦截（`409 SESSION_ARCHIVED`）；诚实声明一旦写过 `chat.seq_floor.*` 不可安全降级回 `v1.20.0`，只接受前滚修复或连同 DB 备份回滚。

### 0.2 关键决定速查

> 具体状态码、文案、SQL 顺序与边界条件均以 **§3 正文**为唯一事实源，本表仅列结论与依据。

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| 1 | 发送目标与视图状态是否合一 | 废除 `writeTarget`，由 `resolveSendSessionId` 返回 `default` / `explicit` / `blocked` 三态（失效段前端阻断 + 后端硬拒，绝不静默串段） | 六月原话需求 1 + 3/3 评审阻断意见（见 §3.1） |
| 2 | 已归档段不可查看的拦截落点 | 推荐方案 A：前端 `SessionBar` 统一拦截并提示精确文案，后端保留 `GET /messages?session=` 只读兼容 | 不破坏 `/export`、外部通道 `podchat_read` 与 `accept-v1131-fixes` 项 12；方案 B 列入 §6 供拍板（见 §3.2） |
| 3 | 「全部（按时间线）」视图中的已归档段 | 默认保持展示完整时间线历史，仅禁止单独切入已归档段 | 保留既有跨段检索与时间线连续性；是否隐藏列入 §6（见 §3.2） |
| 4 | 零 Schema 下如何防 `seq` 回退且不污染未读 | `settings['chat.seq_floor.<chatId>']` 事务内原子抬高；`maxSeq` 保持纯净现存最大 `seq`，新增 `seqWatermark` 驱动 `nextSeq` | 避免把历史高水位伪装成现存消息污染 `ext.ts` 未读与空群判断，维持 schema `v15`（见 §3.3） |
| 5 | 删除已归档段的并发防撞策略 | 四道轻量无误刹守卫：禁调群级刹车 + `deletingSessions`（摘要落库 & 队列出队前检查）+ `appendMessage` 事务查段存活 + 事务内复验 `archived` | 删段仅限已归档，一期最小改动零误刹同群活跃段（见 §3.3） |
| 6 | 删除已归档段的数据清理边界 | 事务内先删 `messages_fts` 再删 `messages` 与 `sessions`，保留 `cost_ledger`、`memories`（含群/agent/user）、`vision_cache` 与磁盘 blobs | 历史账本与长期记忆跨段生效，不可因清理单段损坏财务统计与记忆图谱（见 §3.3） |
| 7 | 取消归档后的默认动作与删除入口 | 取消归档默认直接切入该段并收起菜单；`SessionBar` 与 `ChatList` 双入口删除均复用 `DeleteSessionConfirmModal`（`alertdialog`） | 与「请取消归档后查看」无缝衔接（3/3 评审推荐）；双入口口径一致防误删（见 §3.4 / §6.3） |
| 8 | 写过 `seq_floor` 后的回滚策略 | 未删尾部段可回退 `v1.20.0`；一旦落库 `chat.seq_floor.*` 仅支持前滚修复或连同 DB 备份回滚，不承诺降级回 `v1.20.0` | 旧版忽略 `seq_floor` 会重用历史 `seq` 导致游标与外部 `since` 永久漏读（见 §4 / §6.4） |

---

## 1. 目标 / 非目标

### 目标

1. **单一心智的会话段切换与发送**：点哪个未归档会话段就直接在哪个会话段聊天与预览轮次；在「全部（按时间线）」视图发消息回落最新未归档段；失效目标段显式阻断绝不静默串段；移除双轨按钮与独立 `writeTarget` 状态。
2. **已归档段只读拦截与清晰引导**：点击已归档会话段时不切换视图，原地明确提示「已归档对话暂时无法查看，请取消归档后查看。」，点击「取消归档」后默认直接切入该段并收起菜单。
3. **安全可控的已归档会话段永久删除**：提供 `DELETE /api/sessions/:id` 与前端双入口二次确认，仅允许删除 `status='archived'` 的段，事务清理关联消息与 FTS、拆分 `seqWatermark` / `maxSeq` 保单调且不污染未读、四道轻量守卫防并发误刹与孤儿写入、完整保留成本账本与记忆资产。
4. **全仓契约与既有回归同步**：保持 schema `v15`、零新增 npm 依赖，同步更新 `routes-snapshot.json`（155 → 156）与受影响的既有验收脚本，并补齐专项验收套件 `accept-session-ux-delete.mjs`（18 项硬断言）。

### 非目标

- **删除未归档（`active`）会话段**：未归档段必须先归档再删除，后端强制 `409 SESSION_NOT_ARCHIVED`，不提供「一键强删活跃段」。
- **回收站 / 软删除恢复**：已归档段删除为永久硬删除，无回收站机制（与 `v1.14.0` 删除已归档整会话同口径）。
- **物理清理附件 Blob 与 `cost_ledger` 流水**：磁盘 blobs 可能被其他消息或缓存引用，`cost_ledger` 为财务流水真源，均不在删段时删除。
- **DB Schema 变更**：不新增表、不新增列，保持 `schema_version = 15`，不占用 `v1.21.0` 视频理解版本号。
- **批量勾选删除多个已归档段**：本期仅提供逐段二次确认删除。
- **一期侵入式改造 `activeTurns` / `roundControllers` 全链路**：因删段仅限已归档段，一期不引入按 `sessionId` 改造在途轮次表的高风险改动，统一以四道轻量守卫闭环，后续仅按实证需求评估补齐。

---

## 2. 现状与约束

| 维度 | 现状与真实代码依据 | 对 `v1.20.1` 的硬约束 |
|---|---|---|
| **`seq` 分配、`maxSeq` 语义与下游依赖** | `apps/server/src/core/repo.ts:1197-1212` 中 `nextSeq(chatId)` 与 `maxSeq(chatId)` 均读 `COALESCE(MAX(seq),0)`；`addMember`（`repo.ts:719-747`，L721 直查 `COALESCE(MAX(seq),0)` 写 `joined_seq`）、`routes/chats.ts:733`（标为已读）与 `apps/server/src/api/ext.ts:784,804,1042,1091,1163,1197,1856` 均依赖 `maxSeq` 表示「现存消息最大 seq」；`cursors.last_read_seq`、`reflect_state.reflected_upto_seq` 及外部 `since` 依赖 `nextSeq` 单调递增 | `maxSeq(chatId)` **必须保持纯净现存最大 `seq`**；新增 `seqWatermark(chatId)` 融合 `chat.seq_floor.<chatId>` 专供 `nextSeq(chatId)` 防回退，并在 `deleteChat`（`repo.ts:841-880`）同步清理该键 |
| **`settings` 动态键与配置守卫** | `apps/server/src/core/stickerwindow.ts:44,333-338` 已使用 `settings` 动态前缀键 `stickers.window.<chatId>`；`scripts/accept-config-doc.mjs:277-298` 仅核对 `expected` 固定全局配置清单并扫描 `process.env.*`（165-190 行），不扫 `settings` 运行期动态键 | `chat.seq_floor.<chatId>` 落入 `settings` 表完全兼容 `accept-config-doc.mjs`，无需改动 `gen-config-doc.mjs` 或 `CONFIG.md` |
| **FTS 与消息删除顺序** | `apps/server/src/core/repo.ts:834-836,862-864` 明确要求先删 `messages_fts`（依赖子查询 `SELECT rowid FROM messages ...`），再删 `messages`；`apps/server/src/db/schema.sql:84-116` 中 `messages` 无指向 `sessions` 的外键级联 | `deleteArchivedSession` 必须在同一 `BEGIN IMMEDIATE` 事务中按「复验 `archived` → 写 `seq_floor` → 删 `messages_fts` → 删 `messages` → 删 `sessions`」顺序执行 |
| **在途活动刹车粒度与出队点** | `apps/server/src/core/orchestrator.ts:230-262`（`abortChatActivity`）与 `brake-control.ts:76-80`（`bumpBrakeEpoch`）均为群级；`orchestrator.ts:1043-1053,1072`（`runRound` 入口与子轮循环）及 `1206-1209`（`runSubRound` 出队点 `dequeue`）均按 `ctx.sessionId` 执行；`summarize.ts:556-566` 已有落库前 `sessAlive` 事务检查 | 删段绝不调群级刹车/中止；一期不改在途表，以 `deletingSessions` 守住 `summarize.ts` 与 `runRound`/`runSubRound` 出队前检查，并在 `appendMessage`（`repo.ts:1297-1315`）事务内校验 `sessions` 存活 |
| **`previewRound` 与 `retry`/`continue` 校验** | `apps/server/src/core/orchestrator.ts:821-895`（`previewRound`）与 `routes/chats.ts:556-571`（`POST /api/chats/:id/preview-round`）已通过 `findSessionForSend` 校验并返回 HTTP 200 内嵌 `sessionError?: 'session_not_found' | 'session_archived'`；但 `orchestrator.ts:1865-1939`（`retryMessage`）与 `1954-2030`（`continueMessage`）未校验 `msg.session_id` 段态 | 前端复用 `preview-round` 既有 `sessionError` 契约且在 `blocked` 时不发预览；后端为 `retryMessage` / `continueMessage` 补查 `getSession(msg.session_id)`，不存在返 `404 NOT_FOUND`，已归档返 `409 SESSION_ARCHIVED` |
| **消息读取、导出与外部通道** | `apps/server/src/api/routes/chats.ts:460-493` 提供 `GET /api/chats/:id/messages?session=&read=`；`routes/chats.ts:900-913` 提供 `GET /api/sessions/:id/export`；`apps/server/src/api/ext.ts:2170-2171` 在零 active 段时通过 `latestSession(chat.id)` 允许 `podchat_read(scope='session')` 读最新已归档段 | 已归档段查看拦截不得破坏 `/export` 与外部 `podchat_read`；前端与后端分工须清晰界定 |
| **前端双轨状态、请求竞态与 UI 入口** | `apps/web/src/lib/store.ts:73,86,620-662,721-765,1204-1223` 并存 `sessionFilter` 与 `writeTarget`；`store.ts:285,295,318` 已有 `messagesReqId` 防消息乱序覆盖，但 `api.sessions` 刷新尚无序号守卫；`SessionBar.tsx` 含三组双轨按钮；`ChatList.tsx:538` 含「单个归档段不支持单独删除」旧文案 | 废除 `writeTarget`；对齐 `messagesReqId` 新增按 chat 递增的 `sessionsReqSeq` 与纯函数 `reconcileSessionFilter`；更新 `SessionBar`、`Composer` 与 `ChatList` |
| **路由快照与既有测试绑定** | `scripts/fixtures/routes-snapshot.json:2-4,363-390` 锁定 155 条路由与域内顺序；`scripts/accept-send-target.mjs:364-377` 断言 `writeTarget` 与旧按钮文案；`scripts/accept-archive-delete-chat.mjs:497-516`（项 5）断言 `DELETE /api/sessions/:id` 返 404 且 `ChatList.tsx` 无删段按钮；`scripts/accept-v1131-fixes.mjs:781-840`（项 12）测旧归档段 `?session=&read=0` 翻页 | 新增路由须同步 `routes-snapshot.json`（155 → 156），并按 §3.6 精确同步受影响的既有验收断言 |

---

## 3. 方案

### 3.1 前端单一状态机与会话段交互精简

废除 `store.ts` 与 `sendtarget.ts` 中的独立 `writeTarget` 状态及 `setWriteTarget()`，将既有的三态 `sessionFilter: 'auto' | 'all' | { sessionId: string }`（`apps/web/src/lib/timeline.ts:68`）确立为「当前查看段 = 当前发送段」的唯一事实源。

#### 1) 纯函数发送目标解析与视图对账（`apps/web/src/lib/sendtarget.ts`）

移除 `WriteTarget` 类型与旧版 `resolveWriteSessionId(target, chatId)`，替换为**显式三态**纯函数，严禁把失效段折叠成 `null` 静默串段：

```ts
export type SendTargetResolution =
  | { kind: 'default' }
  | { kind: 'explicit'; sessionId: string }
  | { kind: 'blocked'; sessionId: string; reason: 'archived' | 'missing' };

export function resolveSendSessionId(
  filter: SessionFilter | null | undefined,
  sessions: { id: string; status: string }[],
): SendTargetResolution {
  const sid = filterSessionId(filter);
  if (!sid) return { kind: 'default' }; // 'auto' / 'all' / null → 不传 sessionId，由后端回落最新 active 段或自动建新段
  const meta = sessions.find((s) => s.id === sid);
  if (!meta) return { kind: 'blocked', sessionId: sid, reason: 'missing' };
  if (meta.status !== 'active') return { kind: 'blocked', sessionId: sid, reason: 'archived' };
  return { kind: 'explicit', sessionId: sid };
}
```

- **前后端双保险阻断串段**：
  - 当 `resolveSendSessionId` 返回 `{ kind: 'blocked', reason }` 时，前端**阻断发送与预览**，明确提示失效原因（`archived`：「当前会话段已归档，请取消归档或切换其他会话段后再发」；`missing`：「当前会话段已删除，已自动切换视图」），并立即触发 `refreshSessions(activeChatId)` 与 `reconcileSessionFilter` 修正视图；
  - 若处于并发窗口（本地尚未感知远端归档/删段），前端仍发出显式 `sessionId`，后端 `findSessionForSend` 会硬拒 `409 session_archived` / `400 session_not_found`，前端收到后同口径提示并刷新对账，**绝不静默串入最新段**。
- **统一纯函数 `reconcileSessionFilter(currentFilter, sessions)`**：
  - 若 `currentFilter` 为 `'auto'`，返回 `resolveAutoFilter(sessions)`；
  - 若 `currentFilter` 为 `'all'`，保持 `'all'`；
  - 若 `currentFilter` 为 `{ sessionId }`，仅当 `sessions` 中存在该段且 `status === 'active'` 时保留，否则回落 `resolveAutoFilter(sessions)` 并返回 `{ nextFilter, changed: true, clearAnchorHint: true }`；
  - 由 HTTP 归档/取消归档/删段降级路径与 WS `session_changed` 路径统一复用，消除双路径漂移。
- 保留 `shouldWarnAnchorTail(s)`（阈值 `<= 2` 不变）、`anchorTailHint(s)`、`newestActiveId(sessions)` 与 `writeTargetLabel(target)`（供 `Composer` 显示当前非最新段名称）。

#### 2) 单一状态机全场景流转

| 触发动作 | `sessionFilter` 变化 | 发送 `sessionId` 参数 | 视图与提示行为 |
|---|---|---|---|
| 进入/切换会话（`selectChat`） | 重置为 `'auto'`，拉回 `sessions` 后经 `reconcileSessionFilter` 消费为最新 `active` 段或 `'all'` | 由解析后的 `sessionFilter` 推导 | 清 `anchorHint`；不切进任何已归档段 |
| 点击某**未归档（active）段**（含非最新 active 段） | 设为 `{ sessionId: s.id }` | `{ kind: 'explicit', sessionId: s.id }` → 传 `s.id` | 拉取该段消息并关闭下拉/抽屉；若 `shouldWarnAnchorTail(s)` 且 `!anchorWarned.has(s.id)`，挂一次 `anchorHint` 并记入 `anchorWarned` |
| 点击**「全部（按时间线）」** | 设为 `'all'` | `{ kind: 'default' }` → 不传（`undefined`） | 拉取全时间线消息；发消息由后端 `activeSession(chatId)` 落入最新未归档段 |
| 点击**已归档（archived）段** | **不变** | **不变** | 见 §3.2，经纯决策 `onSelectSessionItem` 原地拦截提示、菜单保持展开 |
| 点击已归档段的**「取消归档」** | **默认自动切为 `{ sessionId: s.id }`**（刷新 `sessions` 后拉取该段消息；备选见 §6.3） | 随新视图变为 `{ kind: 'explicit', sessionId: s.id }` | 收起菜单并清除归档拦截提示，直接进入该段查看/续聊；失败时展示错误提示且不改本地状态 |
| 点击活跃段的**「归档」** | 刷新 `sessions` 后经 `reconcileSessionFilter` 判定：若归档的正是当前查看段，立刻回落最新剩余 active 段（无则 `'all'`）并拉取对应视图；否则不变 | 自动跟随新 `sessionFilter` | 归档当前查看段时同步清 `anchorHint`，避免停留在已归档视图 |
| 无任何未归档段时发送消息（如全段已归档且处于 `'all'`） | 发前为 `'all'`；发完收到回执 `sessionId: landed` 后切为 `{ sessionId: landed }` | `{ kind: 'default' }` → 不传（`undefined`） | 后端 `activeSession(chatId)` 自动创建新 active 段；前端切入 `landed` 并刷新 `sessions` |
| 显式目标段失效时尝试发送（`blocked`） | 阻断发送，触发 `refreshSessions` + `reconcileSessionFilter` 修正视图 | **不发请求**（并发窗口内发往后端则被硬拒 `409`/`400`） | 展示精确失效原因提示并清 `anchorHint`，绝不静默串段 |
| WS 收到 `session_changed`（`archived` / `deleted` 等） | 经带 `sessionsReqSeq` 守卫的 `refreshSessions` 更新 `sessions` 并走 `reconcileSessionFilter`；若当前段已失效则立刻回落并重拉消息 | 自动跟随新 `sessionFilter` | 同步清 `anchorHint`，乱序旧响应直接丢弃，避免在另一标签页归档/删段后继续往失效段发送 |

#### 3) `SessionBar` 与 `Composer` 交互收敛

- **`SessionBar.tsx`**：
  - 彻底移除 `writeTarget`、`setWriteTarget`、`continueHere` 以及「取消归档并继续」「正在往这段写」「在这段里继续」「正在写」标签。
  - 活跃段行右侧：`[归档]`（最新活跃段可保留低调 `默认` 标徽，提示它是「全部」视图下的默认落点）。
  - 已归档段行右侧：`[取消归档]` + `[删除]`（详见 §3.4）。
  - 标题按钮 `title` 更新：未归档段为「切到这一段并在此段发送消息」，已归档段为「已归档，请取消归档后查看」。
- **`Composer.tsx`**：
  - 统一调用 `const target = resolveSendSessionId(sessionFilter, sessions)`：
    - 当 `target.kind === 'blocked'` 时，**不发 `api.previewRound` 请求**，直接展示段失效提示并禁用/阻断提交；
    - 当 `target.kind === 'explicit'` 时，将 `target.sessionId` 同步传给 `api.previewRound(activeChatId, text, undefined, target.sessionId)` 与 `send()`；
    - 当 `target.kind === 'default'` 时，不传 `sessionId`（`undefined`）。
  - 并发窗口兜底：若 `previewRound` 返回 HTTP 200 且 `r.sessionError` 为 `'session_archived' | 'session_not_found'`，展示与实发 `409`/`400` 同口径的失效提示（不误显示为「没人会回」）。
  - 轻提示条：仅当 `target.kind === 'explicit' && target.sessionId !== newestId`（当前正在非最新活跃段聊天）时显示低调提示「当前会话段：<段名>」，右侧提供「回最新段」快捷按钮（点击等价于 `setSessionFilter(newestId)`，不再使用容易误解为“仅取消写目标”的 `×`）。
  - 保留 `anchorHint` 一次性提示条。

---

### 3.2 已归档段不可查看拦截与文案

#### 1) 前端统一拦截与纯决策函数（`SessionBar.tsx`）

抽出无副作用纯函数 `onSelectSessionItem(item, currentFilter)`（供 `SessionBar` 桌面下拉与手机底部 `inline` 抽屉复用，并直接支持行为级单测）：

- 当 `item.status !== 'active'` 时返回 `{ nextFilter: currentFilter, closeMenu: false, notice: '已归档对话暂时无法查看，请取消归档后查看。' }`：
  - **不调用** `setSessionFilter(s.id)`，不触发消息请求，不改变当前视图；
  - **保持菜单/抽屉展开**（不调 `closeMenu()`），方便用户紧接着点击同行的「取消归档」或「删除」；
  - 在菜单顶部（及必要时同步到轻提示区）展示**精确文案**：
    > `已归档对话暂时无法查看，请取消归档后查看。`
- 当 `item.status === 'active'` 时返回 `{ nextFilter: { sessionId: item.id }, closeMenu: true, notice: null }`；
- 当用户点击其他未归档段、「全部（按时间线）」、成功「取消归档」或关闭菜单时自动清除该提示。

#### 2) 后端 `GET /api/chats/:id/messages?session=<archivedId>` 双口径对比

| 方案 | 后端行为 | 对导出与外部通道的影响 | 对既有测试的影响 | 结论 |
|---|---|---|---|---|
| **方案 A（推荐）** | 保持 `GET /api/chats/:id/messages?session=<id>` 只读兼容（不拦已归档段），由前端 `SessionBar` + `store.ts`（`resolveAutoFilter` 永不选已归档段、WS 命中归档立刻回落）做统一守卫 | `GET /api/sessions/:id/export`、`ext.ts` `podchat_read(scope='session')` 100% 原样工作 | `accept-v1131-fixes.mjs` 项 12（旧归档段 `?session=&read=0` 翻页）零改动全绿 | **推荐默认** |
| **方案 B（备选）** | 对 `GET /api/chats/:id/messages` 显式携带 `?session=<archivedId>` 时查 `getSession(sessionId)`，若 `status !== 'active'` 返 `409 { error: '已归档对话暂时无法查看，请取消归档后查看。', code: 'SESSION_ARCHIVED' }` | 明确保留 `GET /api/sessions/:id/export`（`routes/chats.ts:900`）与 `ext.ts:2170` `podchat_read(scope='session')` 放行 | 需同步改写 `accept-v1131-fixes.mjs` 项 12（改为测非最新 active 段或先取消归档再翻页） | 列入 §6 供拍板 |

#### 3) 「全部（按时间线）」视图口径

`GET /api/chats/:id/messages`（不带 `session` 参数）当前返回该 chat 全部可见消息并在前端按段画分隔线。本期默认**保持「全部（按时间线）」展示完整历史**，仅禁止单独切入已归档段；是否需在「全部」视图中一并隐藏已归档段消息，列入 §6 开放问题由六月拍板。

---

### 3.3 删除已归档段后端 API、事务清理、`seq` 单调防回退与并发隔离

#### 1) 接口契约：`DELETE /api/sessions/:id`

挂载于 `apps/server/src/api/routes/chats.ts`（紧随 `POST /api/sessions/:id/archive` 之后注册，保持路由域聚合）。

- **前置校验与状态码**：
  - `404 { error: 'NOT_FOUND', message: '会话段不存在' }`：目标 `session` 不存在，或重复删除同一 `id`；
  - `409 { error: 'DELETE_IN_PROGRESS', message: '会话或会话段正在删除中' }`：`isChatDeleting(s.chat_id)` 或 `isSessionDeleting(s.id)` 为真；
  - `409 { error: 'SESSION_NOT_ARCHIVED', message: '只能删除已归档的会话段' }`：`s.status !== 'archived'`（活跃段不可删）。
- **成功响应（`200`）**：
  ```json
  {
    "ok": true,
    "id": "<sessionId>",
    "chatId": "<chatId>",
    "deleted": { "messages": 12 },
    "seqFloor": 48
  }
  ```
- **WS 广播**：在 `apps/server/src/core/types.ts:628` 的 `session_changed` 事件 `action` 联合类型中增补 `'deleted'`，删除成功后广播：
  `broadcast({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: 'deleted' })`。

#### 2) 零 Schema `seq_floor` 与 `maxSeq` / `seqWatermark` 语义拆分（`apps/server/src/core/repo.ts`）

- **存储位置**：既有 `settings` 表，键名 `chat.seq_floor.<chatId>`，`value_plain` 存非负整数字符串（与 `stickers.window.<chatId>` 同为按 `chatId` 隔离的运行期内部键）。
- **读函数与独立高水位**：
  - `readSeqFloor(chatId: string): number`：解析 `settings['chat.seq_floor.' + chatId]`，缺失或非法返回 `0`；
  - `maxSeq(chatId: string): number`（`repo.ts:1209-1212`）：**严格保持纯粹「现存消息最大 `seq`」（`COALESCE(MAX(seq), 0)`），绝不混入 `seq_floor`**；
  - `seqWatermark(chatId: string): number`：新增独立高水位函数，返回 `Math.max(maxSeq(chatId), readSeqFloor(chatId))`；
  - `nextSeq(chatId: string): number`（`repo.ts:1197`）：改为返回 `seqWatermark(chatId) + 1`，确保新消息序号单调递增永不回退。
- **整群清理同步**：在 `deleteChat(id)`（`repo.ts:841-880`）同一 `BEGIN IMMEDIATE` 事务末尾追加：
  ``db.prepare('DELETE FROM settings WHERE key = ?').run(`chat.seq_floor.${id}`);``，杜绝孤儿键残留。

**全仓 `maxSeq(` 调用点审计表（证明保持 `maxSeq` 纯净无副作用）**：

| 调用点 | 场景与语义 | 保持 `maxSeq` 纯净的必要性 |
|---|---|---|
| `apps/server/src/api/ext.ts:784` | `POST /api/ext/chats/:id/messages`（去重返回 `cursor.latestSeq`） | 仅反映现存最大消息，避免删尾部段后给外部端报出虚假未读差值 |
| `apps/server/src/api/ext.ts:804` | `POST /api/ext/chats/:id/messages`（`countExternalRoundsSinceUser`） | 以现存消息区间统计人类锚点后的外部轮次，不受已删历史水位干扰 |
| `apps/server/src/api/ext.ts:1042` | `POST /api/ext/chats/:id/messages`（写消息返回 `cursor.latestSeq`） | 写不推进读游标，返回现存最新消息 `seq` 语义准确 |
| `apps/server/src/api/ext.ts:1091` | `POST /api/ext/chats/:id/round`（开轮前 `latestSeqBeforeRound`） | 统计人类锚点后的外部轮次，与现存消息表一致 |
| `apps/server/src/api/ext.ts:1163` | `POST /api/ext/chats/:id/round`（`recordExternalRoundTrigger`） | 记录本次外部开轮覆盖到的现存最大 `seq` |
| `apps/server/src/api/ext.ts:1197` | `POST /api/ext/chats/:id/read`（外部 ack `seq` 上界裁剪） | 防止外部端把已删或不存在的未来序号 ack 进游标 |
| `apps/server/src/api/ext.ts:1856` | `GET /api/ext/chats`（外部列表 `latestSeq` / 未读 / 空群判断） | 全删清空后 `maxSeq === 0`，不把历史 `seq_floor` 伪装成现存消息产生虚假未读 |
| `apps/server/src/api/routes/chats.ts:733` | `POST /api/chats/:id/read`（人类「标为已读」） | 空会话推 `0`、非空推现存最大 `seq`，后续新消息拿 `seqWatermark + 1` 仍大于游标无漏读 |
| `apps/server/src/core/repo.ts:721`（同类直查） | `addMember` 写 `chat_members.joined_seq`（空群 `0`） | 现存最大 `seq <= seqWatermark`，新入群成员读不到已删消息，且能正常读到 `seqWatermark + 1` 起的新消息 |
| `scripts/accept-ext-events-wait.mjs` / `accept-orphans.mjs:255,262-263` | 外部事件等待起点与空会话 `maxSeq === 0` 断言 | 既有断言 100% 保持原语义，零回归风险 |

#### 3) 原子事务清理：`deleteArchivedSession(sessionId: string)`

在 `apps/server/src/core/repo.ts` 新增并导出，全程包在 `BEGIN IMMEDIATE ... COMMIT` 中：

1. **事务内复核**：`SELECT * FROM sessions WHERE id = ?`，不存在返 `not_found`，`status !== 'archived'` 返 `not_archived`（消灭路由层查询与删除之间的 TOCTOU）。
2. **原子抬高 `seq_floor`**：
   - 查 `deletedMaxSeq = COALESCE(MAX(seq), 0)`（条件 `WHERE chat_id = ? AND session_id = ?`）；
   - 查 `oldFloor = readSeqFloor(s.chat_id)`；
   - `nextFloor = Math.max(oldFloor, deletedMaxSeq)`，当 `nextFloor > oldFloor` 时写入 `settings`（`ON CONFLICT(key) DO UPDATE`）。
3. **先 FTS 后消息，最后删段**：
   - `DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE chat_id = ? AND session_id = ?)`；
   - `const delMsgs = DELETE FROM messages WHERE chat_id = ? AND session_id = ?`；
   - `DELETE FROM sessions WHERE id = ? AND chat_id = ?`。
4. **明确不触碰（留存边界）**：
   - `cost_ledger`（保留历史费用账本统计，按 `chat_id` / `at` 聚合不受影响）；
   - `memories` / `memories_fts` / `memory_revisions` / `memory_vectors`（群级、agent 级与 user 级长期记忆全部保留）；
   - `vision_cache` 与磁盘 `blobs`（保留，避免误伤跨消息引用）；
   - `chats`、`chat_members`、`cursors`、`reflect_state`（保留，且因 `seq_floor` + `seqWatermark` 保护游标与水位线持续有效）。

#### 4) 四道轻量无误刹并发守卫、执行序与 `preview-round` / `retry` / `continue` 契约

- **四道轻量无误刹守卫（一期不侵入改造在途轮次表）**：
  - **(a) 绝不触发群级刹车**：删段路径**严禁**调用群级 `bumpBrakeEpoch(chatId)` 或 `abortChatActivity(chatId)`，保证同群其他活跃段正在流式运行的轮次与队列毫发无损。
  - **(b) `deletingSessions` 集合守卫（防重入 + 摘要落库 + 队列出队前拦截）**：
    - `apps/server/src/core/brake-control.ts`：新增 `deletingSessions = new Set<string>()` 及 `markSessionDeleting` / `unmarkSessionDeleting` / `isSessionDeleting`；
    - `apps/server/src/core/summarize.ts:556-566`：落库事务已有 `sessAlive` 检查，追加 `isSessionDeleting(sessionId)` 判定；在途摘要遇删段安全回滚并返 `{ ok: false, reason: 'chat_gone' }`；
    - `apps/server/src/core/orchestrator.ts`：在 `runRound` 入口（`orchestrator.ts:1048`）与子轮循环（`orchestrator.ts:1072`）以及 `runSubRound` 队列出队点（`orchestrator.ts:1206-1209`，`await runBeforeAdmitHook('dequeue', chat.id)` 之后）校验 `isSessionDeleting(ctx.sessionId)`，若为真则直接安全退出（不落 `queued` 占位、释放 `regToken`、`emit({ t: 'turn_end', chatId: chat.id, reason: 'chat_gone' })`），防止排队的旧段轮次撞出队。
  - **(c) `appendMessage` 事务内段存活校验**：在 `apps/server/src/core/repo.ts:1297-1315`（`BEGIN IMMEDIATE` 内）追加 `SELECT id FROM sessions WHERE id = ? AND chat_id = ?` 校验，若目标段已删则抛 `ChatGoneError('CHAT_GONE', ...)`，与既有 `isChatGone` 容错路径无缝衔接，断绝任何延迟回调写入孤儿消息。
  - **(d) `deleteArchivedSession` 事务内复验 `status === 'archived'`**：消灭路由层预查与落库删除之间的 TOCTOU（例如并发取消归档）。
- **`DELETE /api/sessions/:id` 执行序**：
  1. 路由层预查 `const s = getSession(id)`：不存在直接 `404 NOT_FOUND`，`isChatDeleting(s.chat_id) || isSessionDeleting(s.id)` 返 `409 DELETE_IN_PROGRESS`，`s.status !== 'archived'` 直接 `409 SESSION_NOT_ARCHIVED`（快速失败，不进入删除标记）；
  2. 调用 `markSessionDeleting(s.id)`，进入 `try { ... } finally { unmarkSessionDeleting(s.id) }`；
  3. 调用原子事务 `deleteArchivedSession(s.id)`（事务内复验 `status === 'archived'`、抬高 `seq_floor`、先 FTS 后消息再删段）；
  4. 若事务返回 `not_found` / `not_archived`，映射为 `404 NOT_FOUND` / `409 SESSION_NOT_ARCHIVED`；
  5. 成功后触发 WS 广播 `session_changed(action: 'deleted')`，返回 `200` 与 `{ ok: true, id, chatId, deleted: { messages }, seqFloor }`。
- **`POST /api/chats/:id/preview-round` 既有契约对齐**：
  - 实查 `apps/server/src/api/routes/chats.ts:556-571` 与 `apps/server/src/core/orchestrator.ts:821-895`：传入 `sessionId` 时已走 `findSessionForSend(chatId, sessionId)`；当目标段已归档或不属于本 chat/已删除时，**不抛错、不返 4xx**（避免打字期间每敲一字弹错误），而是返回 HTTP `200` 与 `{ speakers: [], models: [], reason: 'session_invalid', sessionId: null, budget: null, sessionError: 'session_archived' | 'session_not_found' }`；
  - 前端 `Composer.tsx` 当 `resolveSendSessionId` 返回 `blocked` 时直接阻断、不发预览请求；若并发窗口内收到 `r.sessionError`，按与实发 `409`/`400` 同口径展示失效提示。
- **`retryMessage` 与 `continueMessage` 补齐归档拦截**：
  - 在 `apps/server/src/core/orchestrator.ts:1873`（`retryMessage`）与 `1962`（`continueMessage`）查完 `chat` / `agent` 后，立刻查 `const sess = getSession(msg.session_id)`：
    - `!sess` → `{ ok: false, reason: 'not_found', error: '会话段不存在' }`（路由层 `404`）；
    - `sess.status !== 'active'` → `{ ok: false, reason: 'session_archived', code: 'SESSION_ARCHIVED', error: '这段会话已归档，请取消归档后再试' }`（路由层 `routes/chats.ts:586-590,610-614` 映射为 `409`）。

**本期新增/对齐的接口契约与错误码映射速查**：

| 路由 | HTTP | `code` / 内嵌字段 | 触发条件 |
|---|---|---|---|
| `DELETE /api/sessions/:id` | `404` | `NOT_FOUND` | 会话段不存在或已被重复删除 |
| `DELETE /api/sessions/:id` | `409` | `DELETE_IN_PROGRESS` | 所属会话或该会话段正在删除中 |
| `DELETE /api/sessions/:id` | `409` | `SESSION_NOT_ARCHIVED` | 目标会话段仍处于 `active` 状态 |
| `POST /api/chats/:id/preview-round` | `200` | `reason: 'session_invalid'`, `sessionError: 'session_archived' \| 'session_not_found'` | 显式传入已归档或不存在/已删 `sessionId`（咨询接口不返 4xx，不打断输入） |
| `POST /api/chats/:id/messages/:msgId/retry` | `404` | `NOT_FOUND` | 原消息所属会话段已被删除 |
| `POST /api/chats/:id/messages/:msgId/retry` | `409` | `SESSION_ARCHIVED` | 原消息所属会话段处于 `archived` 状态 |
| `POST /api/chats/:id/messages/:msgId/continue` | `404` | `NOT_FOUND` | 原消息所属会话段已被删除 |
| `POST /api/chats/:id/messages/:msgId/continue` | `409` | `SESSION_ARCHIVED` | 原消息所属会话段处于 `archived` 状态 |

---

### 3.4 前端双入口与二次确认 UI

#### 1) 入口一：`SessionBar.tsx`（桌面下拉 + 手机底部抽屉）

- 在 `s.status !== 'active'` 的行右侧展示 `[取消归档]` 与 `[删除]`（红色危险次按钮，`disabled={busyId === s.id || deletingSessionId === s.id}`）。
- 点击 `[删除]` 打开二次确认 `alertdialog`（桌面与手机抽屉共用同一套确认弹窗状态）。

**`SessionBar` 交互矩阵**：

| 列表项 / 操作 | 点击行为 | 视图变化 | 菜单状态 |
|---|---|---|---|
| `全部（按时间线）` | `setFilter('all')` | 展示全历史，发送回落最新活跃段 | 收起 |
| 活跃会话段（行主体） | `setFilter({ sessionId: s.id })` | 切到该段，后续发送直发该段 | 收起 |
| 活跃会话段 `[归档]` | `POST /api/sessions/:id/archive` | 经 `reconcileSessionFilter` 判定：若为当前选中段则回落最新活跃段 | 保持展开 |
| 已归档会话段（行主体） | 经 `onSelectSessionItem` 展示精确提示文案 | **不切视图**（保持原 `sessionFilter`） | 保持展开 |
| 已归档会话段 `[取消归档]` | `PUT /api/sessions/:id/archive { archived: false }` | **默认自动切入该段**（`sessionFilter = { sessionId: s.id }`）并拉取该段消息（备选见 §6.3） | **收起** |
| 已归档会话段 `[删除]` | 打开 `DeleteSessionConfirmModal` | 确认后移出列表，必要时刷新 `'all'` | 弹窗接管焦点 |

#### 2) 入口二：`ChatList.tsx`（左栏「归档文件夹 → 已归档的会话段」）

- 移除 `ChatList.tsx:538` 的旧提示 `<p className={styles.modalNote}>单个归档段不支持单独删除</p>`。
- 在 `openArchive()`（`ChatList.tsx:95-108`）拉取 `api.sessions(c.id)` 时一并记录 `message_count: s.message_count ?? 0`。
- 每条已归档会话段行右侧新增 `[删除]` 危险按钮（与上方「已归档的会话」区块按钮视觉一致）。

#### 3) 统一 `alertdialog` 二次确认规范与纯状态机

复用 `ChatList.tsx:560-625` 既有模式（`role="alertdialog"`、`aria-modal="true"`、`aria-label="确认永久删除已归档会话段"`），抽为轻量共享组件 `DeleteSessionConfirmModal` 供 `SessionBar` 与 `ChatList` 共用，并将其状态转换抽为无副作用纯函数（便于行为级单测）：

- **展示信息**：所属会话名（归档文件夹入口展示）、会话段标题、消息条数（`N 条消息`）；
- **明确风险与保留边界**：「将永久删除已归档会话段「{title}」（共 {count} 条消息）及其检索索引，不可恢复、无回收站。已记录的成本账本统计与长期记忆将保留。」
- **防重入与状态转换（纯函数 `deleteConfirmTransition`）**：
  - `open(target)` → `{ target, busy: false, error: null }`；
  - `submit` → 若 `busy === true` 或 `target === null` 直接忽略（防重入），否则 `{ ...state, busy: true, error: null }`；
  - `fail(message)` → `{ ...state, busy: false, error: message }`（保留弹窗与错误信息，不假删列表、允许重试或取消）；
  - `succeed` / `close`（仅 `busy === false` 允许关闭）→ `{ target: null, busy: false, error: null }`；
  - `busy === true` 时锁定确认/取消按钮、遮罩点击与 `Escape` 键。
- **成功后刷新**：从本地列表移除该段；若当前正在浏览对应 chat，触发带 `sessionsReqSeq` 守卫的 `refreshSessions(chatId)`（并在当前处于 `'all'` 视图时刷新 `messages` 以立刻移除已删段消息）。
- **组件最小契约（`DeleteSessionConfirmModal`）**：
  - `target: { sessionId: string; title: string; messageCount: number; chatTitle?: string } | null`（`null` 时不渲染）；
  - `busy: boolean`、`error: string | null`、`onConfirm: () => Promise<void>`、`onCancel: () => void`。

---

### 3.5 WS 同步、并发乱序防护与降级边界

- **`apps/web/src/lib/api.ts`**：新增 ``deleteSession: (sessionId: string) => req<{ ok: boolean; id: string; chatId: string; deleted: { messages: number }; seqFloor: number }>(`/api/sessions/${sessionId}`, { method: 'DELETE' })``。
- **`apps/web/src/lib/store.ts`（对齐既有 `messagesReqId` 模式）**：
  - 参考 `store.ts:285,295,318` 已有的 `messagesReqId` 防乱序机制，新增按 `chatId` 递增的 `sessionsReqSeq = new Map<string, number>()` 与统一方法 `refreshSessions(chatId, opts?: { action?: string })`；
  - 每次发 `api.sessions(chatId)` 前自增 `seq = (sessionsReqSeq.get(chatId) ?? 0) + 1`，响应返回时若 `get().activeChatId !== chatId || sessionsReqSeq.get(chatId) !== seq` 则**直接丢弃过期响应**，彻底杜绝 WS 与 HTTP 并发刷新时旧响应覆写新状态；
  - 有效响应统一调用 `reconcileSessionFilter(s.sessionFilter, sessions)`：若当前查看段已不在列表或 `status !== 'active'`，立刻回落 `nextFilter`、清 `anchorHint` 并调用 `fetchMessagesForView(chatId, nextFilter)`；
  - 若 `opts?.action === 'deleted'` 且当前 `sessionFilter === 'all'`，额外触发一次 `fetchMessagesForView(chatId, 'all')` 清掉时间线上已删段的残留气泡。
- **WS `session_changed`（`store.ts:1204-1225`）与断线降级**：
  - `handleWs` 收到 `session_changed` 时直接调用 `refreshSessions(chatId, { action: ev.action })`；
  - 归档 / 取消归档 / 删除操作在 HTTP 成功返回后同样调用 `refreshSessions(chatId)` 就地更新，不依赖 WS 到达，双路径共享同一套 `sessionsReqSeq` 与 `reconcileSessionFilter`。

---

### 3.6 既有测试与契约同步

| 文件 | 现状影响 | `v1.20.1` 同步动作 |
|---|---|---|
| `scripts/fixtures/routes-snapshot.json` | 锁定 `total: 155` 及 `chats` 域路由顺序 | `total` 改为 `156`，在 `chats` 域 `["POST", "/api/sessions/:id/archive"]` 后插入 `["DELETE", "/api/sessions/:id"]` |
| `scripts/accept-send-target.mjs` | A 节测旧 `resolveWriteSessionId(target, chatId)`；E 节断言 `writeTarget`、`在这段里继续`、`取消归档并继续`、`正在往这段写` | A 节改为测单一事实源三态 `resolveSendSessionId(sessionFilter, sessions)`（保留 `shouldWarnAnchorTail`/`anchorTailHint`/`newestActiveId`/`writeTargetLabel`）；E 节改断言 `sessionFilter` 唯一驱动发送与预览、`SessionBar` 已归档拦截与单按钮「取消归档」 |
| `scripts/accept-archive-delete-chat.mjs` | 项 5（497-516 行）断言 `DELETE /api/sessions/:id` 返 404 且 `ChatList.tsx` `archivedSessions` 区块无 `<button>` | 项 5 改断言：对**未归档（active）段**调 `DELETE /api/sessions/:id` 返 `409 SESSION_NOT_ARCHIVED`，且 `ChatList.tsx` `archivedSessions` 区块不误调 `deleteChat`（仅走 `deleteSession`） |
| `scripts/accept-sessions.mjs` | 测私聊去重、段归档/取消归档、不传 `sessionId` 落最新段 | 零破坏，直接全绿回归 |
| `scripts/accept-timeline.mjs` | 测 `SessionFilter` 三态与 `buildTimeline`/`assembleView` | 零破坏，直接全绿回归 |
| `scripts/accept-v1131-fixes.mjs` | 项 12 测旧归档段 `?session=&read=0` 翻页；项 13a 测 `switchToLanded` 与 `sessionFilter: { sessionId: landed }` | 方案 A 下零改动全绿；若拍板选方案 B，则同步调整项 12 为非最新活跃段翻页 |
| `scripts/accept-config-doc.mjs` | 校验固定全局配置表与环境变量扫描 | 零改动（`chat.seq_floor.<chatId>` 不触发扫描） |

---

## 4. 迁移 / 回滚

- **迁移**：零 DB Schema 变更（`schema_version` 维持 `15`），无存量数据迁移脚本；历史库首次删除已归档段时按需懒写入 `settings['chat.seq_floor.<chatId>']`。
- **回滚（分级边界，诚实声明）**：
  - **未执行过删尾部已归档段（`settings` 中无 `chat.seq_floor.*` 落库）**：可直接回退代码提交恢复 `v1.20.0` 全部行为；
  - **一旦执行过删尾部已归档段并写入 `chat.seq_floor.*`**：**不可安全降级回 `v1.20.0`**——`v1.20.0` 的 `nextSeq` 会忽略 `chat.seq_floor.*` 并按 `MAX(seq)+1` 重用历史 `seq`，导致既有 `cursors.last_read_seq`、`chat_members.joined_seq`、`reflect_state.reflected_upto_seq` 与外部通道 `since` 永久漏消息。此时仅接受**前滚修复**或**连同数据库备份一起回滚**（已纳入 §6 开放问题 4 请六月拍板）；
  - 已确认永久删除的已归档会话段消息不可通过代码回滚恢复（与整会话删除一致，需依靠既有的数据库备份）。

---

## 5. 验收标准

新增专项验收套件 `scripts/accept-session-ux-delete.mjs`（**18 项硬断言**，隔离目录运行，无真实外网依赖）：

| # | 验收项 | 硬断言口径 | 坏了什么会红 |
|---|---|---|---|
| 1 | `resolveSendSessionId` 三态与显式失效硬拒 | 纯函数实测：`'auto'`/`'all'`/`null` 返 `{ kind: 'default' }`；活跃段返 `{ kind: 'explicit', sessionId }`；已归档/不存在段返 `{ kind: 'blocked', reason: 'archived' \| 'missing' }`；并发窗口下将失效 `sessionId` 显式发往 `POST /messages` 必返 `409 session_archived` / `400 session_not_found`，绝不静默串入最新段 | 失效目标被折叠为 `null` 静默串段或后端未硬拒 |
| 2 | 非最新活跃段直发与 `preview-round` 同源及归档校验 | 取消归档旧段后，`POST /messages` 与 `POST /preview-round` 传旧段 `sessionId` 均精确落入旧段且 `budget` 判定一致；`POST /preview-round` 传已归档或已删/不存在 `sessionId` 必返 HTTP `200` 且 `reason === 'session_invalid'`、`sessionId === null`、`sessionError === 'session_archived' \| 'session_not_found'` | 切到非最新活跃段消息偷落最新段，或预览未透出 `sessionError` 误显为「没人会回」 |
| 3 | 全归档下发消息自动建新段 | 将某 chat 全部段归档后不传 `sessionId` 发消息，服务端自动创建新 `active` 段并返回新 `sessionId` | 全归档后发消息报错或写进已归档段 |
| 4 | `retryMessage` / `continueMessage` 归档与已删拦截 | 对已归档段内可重试/可续写消息调 `/retry` 与 `/continue`，均返 `409` 且 `code === 'SESSION_ARCHIVED'`；对已删段消息均返 `404 NOT_FOUND`，不落新消息 | 绕过发送拦截往已归档或已删段注入重试/续写消息 |
| 5 | 正常删除已归档段与事务清理 | `DELETE /api/sessions/:id` 返 `200`、`deleted.messages` 与 `seqFloor`；目标 `sessions`、`messages`、`messages_fts` 均归零，同群其他段消息毫发无损 | 删段漏清 FTS、误删同群其他段或返回统计不准 |
| 6 | 删除边界留存保护 | 删已归档段后，`cost_ledger` 既有流水、`memories`（群/agent/user）、`vision_cache`、`cursors`、`chat_members`、`reflect_state` 均完好留存 | 删段误删财务账本、长期记忆或群元数据 |
| 7 | 未归档段、不存在/重复删与重入拦截 | 删 `active` 段返 `409 SESSION_NOT_ARCHIVED`；删不存在 id 或重复删同一已删段均返 `404 NOT_FOUND`；`isSessionDeleting` 为真时并发请求返 `409 DELETE_IN_PROGRESS` | 误删活跃段、幂等错误码漂移或并发重入冲突 |
| 8 | `seq_floor` 防回退、`maxSeq` 纯净与下游游标/`since` 实测 | 删掉包含当前最大 `seq`（如 `seq=10`）的尾部已归档段后：`settings['chat.seq_floor.<chatId>']` 为 `10`、`seqWatermark` 为 `10`；**`maxSeq(chatId)` 严格等于现存最大消息（清空时为 `0`）绝不虚高**；随后新消息分配 `seq=11`，实测 `cursors.last_read_seq` 与外部 `since` 读取 `seq=11` 无漏读、无虚假未读 | `seq` 回退漏消息，或 `maxSeq` 混入 `seq_floor` 导致空群/外部端出现虚假未读 |
| 9 | 整群删除同步清理 `seq_floor` 键 | 先删已归档段产生 `chat.seq_floor.<chatId>`，再删整群后，该 `settings` 键一并归零无孤儿残留 | 长期运行在 `settings` 表攒孤儿 `seq_floor` 键 |
| 10 | 同群零误刹隔离与排队出队 `isSessionDeleting` 拦截 | 同群活跃段 A 正在跑慢 mock 流式回复时删已归档段 B：段 B 删除成功、段 A 完整收尾、`BrakeEpoch` 未递增；且当 `isSessionDeleting(sessionId)` 为真时，`runRound`/`runSubRound` 出队前安全拦截不落 `queued` 占位 | 删段误调群级刹车掐断活跃聊天，或排队旧段轮次撞出队 |
| 11 | 在途摘要与删段竞态防孤儿 | 已归档段 B 在途跑慢摘要期间被删除：摘要收尾因 `sessAlive` / `isSessionDeleting` 安全退出（`reason: 'chat_gone'`），零 `unhandledRejection`、零孤儿行 | 删段与在途摘要竞态炸进程或回写脏数据 |
| 12 | `appendMessage` 事务级 `sessions` 存活校验 | 对已删除 `sessionId` 调用 `appendMessage` 必抛 `ChatGoneError` 且零消息/FTS 落库 | 延迟回调往已删段写入孤儿消息 |
| 13 | WS `session_changed(action='deleted')` 广播 | 订阅 WS 后删已归档段，收到 `{ t: 'session_changed', chatId, sessionId, action: 'deleted' }` | 多标签页不同步删除结果 |
| 14 | 行为级实测：`reconcileSessionFilter` 与 `sessionsReqSeq` 竞态乱序丢弃 | 实测当前段被归档/删段时回落 `resolveAutoFilter` 并清 `anchorHint`；实测 HTTP 降级与重复 WS 事件幂等；模拟先发后到旧序号 `api.sessions` 响应被 `sessionsReqSeq` 丢弃、绝不覆写新列表 | 双路径漂移，或并发刷新时旧响应覆写新段状态 |
| 15 | 行为级实测：已归档段点击拦截 `onSelectSessionItem` 与取消归档直入 | 实测点击已归档段返回不切视图、保持菜单展开、精确提示「已归档对话暂时无法查看，请取消归档后查看。」；点击未归档段切入并收起；点击取消归档成功后切入该段、清提示并收起 | 点归档段误切视图、误关菜单或取消归档未切入该段 |
| 16 | 行为级实测：确认弹窗状态机 `deleteConfirmTransition` 防重入 | 实测 `open` 载入目标、`submit` 置 `busy=true` 后二次 `submit` 与 `close` 均被忽略、失败返回保留弹窗与错误文案、成功后关闭并清空状态 | 连点删除触发重复请求，或失败误关弹窗假删列表 |
| 17 | 前端 `SessionBar` / `Composer` / `store` 接线验证 | 核验 `store.ts` 已移除 `writeTarget`/`setWriteTarget` 并接入 `reconcileSessionFilter` + `sessionsReqSeq`；`SessionBar.tsx` 已移除旧双轨按钮并接通 `onSelectSessionItem` 与取消归档直入；`Composer.tsx` 遇 `blocked` 跳过预览直接提示、正常走 `resolveSendSessionId` | 组件未真正接通纯函数与三态守卫 |
| 18 | 前端 `ChatList` 归档文件夹删段接线验证 | 核验 `ChatList.tsx` 已移除「单个归档段不支持单独删除」，`archivedSessions` 区块接通 `api.deleteSession`、复用 `DeleteSessionConfirmModal` 与保留账本/记忆说明 | 归档文件夹仍显示旧限制文案或缺少二次确认防误删 |

**全量回归汇总（自洽对账）**：
- 既有基线：`164 套 / 5129 项`（含同步后的 `accept-route-split` 156 条路由、`accept-send-target`、`accept-archive-delete-chat`、`accept-sessions`、`accept-timeline`、`accept-v1131-fixes`、`accept-config-doc`）。
- 本期新增：`1 套 / 18 项`（`scripts/accept-session-ux-delete.mjs`）。
- 落地后预期基线（假设既有套项数不变）：**`165 套 / 5147 项`**（施工验收时以 `accept-count` 实测对账 0 漂移为准）。

---

## 6. 开放问题（待评审与六月拍板）

1. **后端 `GET /api/chats/:id/messages?session=<archivedId>` 口径（方案 A vs 方案 B）**：
   - *安全默认建议*：**方案 A**（前端 `SessionBar` 统一拦截并提示精确文案，后端保持只读兼容），不破坏导出、外部通道 `podchat_read` 与 `accept-v1131-fixes` 项 12；若六月希望从接口层也硬拒单段拉取，则切方案 B 并同步更新项 12。
2. **「全部（按时间线）」视图是否继续展示已归档段的消息**：
   - *安全默认建议*：**默认继续展示**，仅禁止单独切入已归档段，以保留完整上下文回溯与时间线连续性；若六月希望「全部」视图也过滤掉已归档段，需同步明确前端 `buildTimeline` 与后端无 `session` 参数查询的过滤口径。
3. **点击「取消归档」后的视图动作**：
   - *安全默认建议（v2 已按 3/3 评审一致意见调整）*：**取消归档成功后自动切入该段（`sessionFilter = { sessionId }`）并收起菜单、拉取该段消息**，与「已归档对话暂时无法查看，请取消归档后查看。」形成一步闭环；备选为「原地刷新列表不自动切入（保持下拉/抽屉展开）」。
4. **`seq_floor` 落库后的回滚口径确认**：
   - *安全默认建议*：**接受「一旦执行过删尾部已归档段写入 `chat.seq_floor.*`，仅支持前滚修复或连同数据库备份回滚，不承诺降级回 `v1.20.0`」**（未写过该键时仍可直接回退 `v1.20.0`）。

---

## 7. 变更记录

- **v2（2026-12-29）**：吸纳首轮三方评审（小咪 / 小嘎 / 小白）全部 4 项阻塞与 4 项建议完成修订：
  - **§0.1 / §0.2 / §3.1 / §5.1**（小咪+小嘎+小白 · 阻塞 #1）：`resolveSendSessionId` 改为显式三态 `SendTargetResolution`（`default` / `explicit` / `blocked`），彻底消除失效段折叠成 `null` 静默串段风险，与后端 `findSessionForSend` 形成双保险；
  - **§0.1 / §0.2 / §2 / §3.3 / §5.8**（小咪+小白 · 阻塞 #2）：拆分 `maxSeq`（保持纯净现存最大 `seq`）与 `seqWatermark`（融合 `seq_floor` 专供 `nextSeq`），补全 9 处服务端调用点 + 测试套件的 `maxSeq(` 审计表；
  - **§0.1 / §2 / §3.1 / §3.3 / §5.2**（小嘎+小白 · 阻塞 #3）：实查并写明 `POST /api/chats/:id/preview-round`（`routes/chats.ts:556-571` / `orchestrator.ts:821-895`）的 `sessionError` 契约，补齐前端 `blocked` 跳过预览与后端验收断言；
  - **§0.2 / §4 / §6.4**（小咪+小嘎+小白 · 阻塞 #4）：删除错误的「向前/向后兼容」回滚表述，诚实声明 `seq_floor` 落库后仅前滚或连同 DB 备份回滚，并纳入 §6.4 拍板；
  - **§0.1 / §0.2 / §1 / §2 / §3.3 / §5.10**（小咪+小嘎+小白）：一期移除侵入式 `activeTurns` / `roundControllers` 改造（移入 §1 非目标），收敛为四道轻量无误刹守卫并明确 `orchestrator.ts:1048,1072,1206-1209` 出队前 `isSessionDeleting` 检查；
  - **§0.1 / §2 / §3.1 / §3.2 / §3.4 / §3.5 / §5.14-16**（小嘎+小白）：抽离 `reconcileSessionFilter`、`onSelectSessionItem`、`deleteConfirmTransition` 三个纯函数，对齐 `store.ts:285` 既有 `messagesReqId` 新增按 chat 递增的 `sessionsReqSeq` 防 WS/HTTP 并发乱序覆盖；
  - **§0.2 / §3.1 / §3.4 / §6.3**（小咪+小嘎+小白）：取消归档默认行为由「原地刷新列表不自动切入」调整为「自动切入该段并收起菜单」；
  - **§5**（小咪+小白）：验收清单由 16 项升级为 **18 项硬断言**（行为级纯函数实测替换弱静态断言），精确核对全量预期基线为 `165 套 / 5147 项`。
- **v1（2026-12-29）**：初稿，基于 `v1.20.0` 基线与源码逐行核查完成，覆盖单一状态机、已归档段查看拦截、零 Schema `seq_floor` 防回退、会话段级并发隔离、双入口二次确认及 16 项专项验收口径，待三方评审与六月拍板。
