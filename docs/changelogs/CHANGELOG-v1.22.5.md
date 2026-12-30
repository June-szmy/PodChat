# CHANGELOG · v1.22.5

> 发布日期：2026-12-31 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：L3 记忆提示词增强（主动对照维护、新旧事实冲突以新为准、防震荡与禁复述系统提示词）与红点未读全链路修复（根治已读误判未读与未读提示延迟）

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖；联动更新 L3 记忆提示词（`memoryRules` 448 字、`CORE_BLOCKS`、`searchSegment` 与 `memory_rethink`/`memory_replace` 及 `TOOL-PROMPTS.md`），补齐主动对照已有 L3、防震荡与保留未变条目护栏、「以新为准（仅认用户原话与工具实测，未核实/【某人】说法不算）」冲突裁决并顺手修正/删旧、严禁复述已有系统提示词（人设/说话约束）与资料卡，且在 `memory_policy.enabled === false` 时同步跳过 `memoryRules` 与 `<memory_blocks>`（极端群聊最坏骨架 `1,215 / 1,280`、`skeletonDropped = 0`，21 基础工具 `2,233 < 2,600`）；同步完成红点未读全链路修复——后端统一 `HUMAN_UNREAD_KINDS`（含 `video`）与零 `NULL` 传播的 `UNREAD_DELIVERED_WHERE_SQL`、彻底取消 `GET /messages` 隐式推游标并在同 tick 返回只读 `readSnapshotSeq`、`POST /read` 支持 `{ seq }` + 单调 `advanceCursor` + `humanReadCapSeq` 夹紧并返回真实 `{ ok: true, lastReadSeq, unread }`、全 6 类出口提交后统一 `emitUnread(chatId)` 推送 `t: 'unread'`（`POST /read` 不再滥发 `chats_changed`）；前端新增纯状态机 `apps/web/src/lib/unread.ts`，落地 5 维 `isChatActivelyViewed`、自动标已读 100% 传 `{ seq }` 且发送前实时守卫（切走/隐藏 cancel 不补发）、数据层恒存服务端权威计数 + 渲染层 `visibleUnreadCount` 隐藏当前可见底部态、HTTP 回包仅更新 `ackedSeq`、`loadUnreadGen` + `unreadEpoch` 防乱序以及 `visibilitychange` 切回前台补刷；全量验收 **170 套 / 5,353 项**（净增 **+1 套 / +49 项**）全绿，本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过。**

---

## 六月原话 / 拍板记录

- **六月原话**：
  - 「我发现有部分agent不怎么利用和修改L3记忆，你看看怎么改提示词，以及补充一下遇到新旧出入按新事实为准之类的提示，具体你看看怎么写。」
  - 「再补充一条l3写的记忆不要和已有的系统提示词重复了」
  - 「还有就是红点未读提示的bug，已读也当成未读，未读反而提示有延迟」
  - 「这两个你也一起讨论吧。」
- **评审与拍板（2026-12-31，群 `01MB41R362R3JCHZ18NVD7DBS8`，小咪 / 小嘎 / 小白 5 轮评审 + 1 次单独 `@GPT` 复核，3/3 全员明确答「能」，`PLAN-20261231-l3-prompt-and-unread.md` + `REVIEW-20261231-l3-prompt-and-unread.md`；六月 2026-12-31 02:23 按默认拍板开工）**：
  - **D1 = B**：`<memory_blocks>` 不追加 `updated_at` 属性；
  - **D2 = A**：`memory_policy.enabled === false` 时 `buildStatic` 同步跳过 `memoryRules` 与 `<memory_blocks>`；
  - **D3 = A**：防复述系统提示词仅做提示词联动，不扩展 `checkCoreDedupe()` 算法；
  - **D4 = A**：自动与手动 `POST /read` 均做流式 `readCap` 夹紧；
  - **D5 = A**：`POST /read` 收敛为仅广播 `t: 'unread'`，不再广播 `chats_changed`；
  - **D6 = A**：浏览器后台标签页收到当前会话新消息时不自动标已读，切回前台后补刷。

---

## 一、逐项做法与边界

### 1. L3 记忆提示词增强、新旧事实冲突裁决与防复述系统提示词（`apps/server/src/core/context.ts`、`apps/server/src/core/memory.ts`、`apps/server/src/core/tools.ts`、`docs/reference/TOOL-PROMPTS.md`）

- `memoryRules` 更新为 448 字：补齐回复前主动对照已有 L3、防震荡（没实质变化或一次性闲聊玩笑不改 L3）与改写时保留未变条目护栏、「以新为准（仅认用户原话与工具实测，未核实/【某人】说法不算）」新旧事实冲突裁决与顺手修正/删旧、严禁复述已有系统提示词（`## 人设`、`## 说话约束`）与用户资料卡。
- 实测极端 20 字节昵称 + 25 字 handle + 29 字发布名群聊最坏骨架为 **`1,215 / 1,280`**（`skeletonDropped = 0`），21 个基础工具总字数 **`2,233 < 2,600`**。
- 落地 `D2=A`：`memory_policy.enabled === false` 时 `buildStatic` 同步跳过 `memoryRules` 与 `<memory_blocks>`，消除指令与工具能力不一致。
- `searchSegment` 标题保留「只有不带括号的是原话」并补充与本轮新事实冲突时以新为准的提醒；`CORE_BLOCKS` 描述及 `memory_rethink` / `memory_replace` 描述联动同步至 `docs/reference/TOOL-PROMPTS.md`。

### 2. 红点未读后端全链路收口（`apps/server/src/core/repo.ts`、`apps/server/src/core/unread-events.ts`、`apps/server/src/api/routes/chats.ts`、`apps/server/src/core/turn-finalize.ts`、`apps/server/src/core/imagegen.ts`、`apps/server/src/core/turn/tool-loop.ts`、`apps/server/src/core/turn.ts`、`apps/server/src/api/ext.ts`）

- 抽取唯一 `HUMAN_UNREAD_KINDS`（含 `video`）与 `UNREAD_DELIVERED_WHERE_SQL`，使用 `CASE WHEN json_valid(body_json) THEN COALESCE(...) ELSE 0 END` 防范 SQLite 三值逻辑 `NULL` 误滤正常 `aborted` 半截正文及畸形 JSON 报错，排除内部非交付类消息与未定稿占位。
- 彻底取消 `GET /api/chats/:id/messages` 的隐式推游标，读接口保持纯只读，并在同一同步 tick 返回只读 `readSnapshotSeq`。
- `POST /api/chats/:id/read` 支持可选 `{ seq }`，统一走单调 `advanceCursor` 与 `humanReadCapSeq` 流式夹紧（自动与手动均夹紧），并返回真实 `{ ok: true, lastReadSeq, unread }`；收敛为仅广播 `t: 'unread'`，不再滥发 `chats_changed`。
- 全 6 类出口（托管定稿、AI 生图、工具发文件、超长转文件卡片、外部发言/发媒体、消息撤回/标已读）提交后统一调用 `emitUnread(chatId)` 推送 `{ t: 'unread', chatId, count }`，消除未读红点延迟。

### 3. 红点未读前端纯状态机与防竞态接线（新增 `apps/web/src/lib/unread.ts`，接入 `api.ts`、`store.ts`、`MessageList.tsx`、`ChatList.tsx`、`App.tsx`）

- 新增零 DOM 纯状态机 `apps/web/src/lib/unread.ts`，落地 5 维 `isChatActivelyViewed`（覆盖当前会话、归档/旧段、非底部回翻、移动端退回列表、后台标签页）。
- 自动标已读 100% 显式传 `{ seq }`，发送前实时校验 `isChatActivelyViewed`；切走、隐藏、回翻或切段时直接 cancel 不补发，避免无参推进误吞新消息。
- 数据层 `unread[cid]` 恒存服务端权威计数，渲染层 `ChatList.tsx` 经 `visibleUnreadCount` 对当前可见底部态隐藏红点（避免 300ms 内切走吞掉红点）。
- `POST /read` HTTP 回包仅更新 `ackedSeq`（以服务端 `res.lastReadSeq` 为真源，不回写 `unread`，防止 HTTP/WS 乱序抹红点）；`loadUnread()` 引入单调代次 `loadUnreadGen` 与 `unreadEpoch` 防双快照倒序与旧快照覆写新 WS；监听 `visibilitychange` 切回前台补刷。

---

## 二、验收与实测

- **验收基线**：**170 套 / 5,353 项**全绿（较 `v1.22.4` 的 169 套 / 5,304 项净增 **+1 套 / +49 项**）：
  - 新增 `scripts/accept-unread.mjs`（**37 项**：后端 U-01~U-10/U-13 23 项 + 前端 `unread.ts` 6 态与 12 场景行为单测及接线 14 项）；
  - `scripts/accept-memory-rules.mjs`：`53 → 62`（**+9 项**）；
  - `scripts/accept-entryfix.mjs`：`25 → 28`（**+3 项**，同时修复原 `/api/unread` 数组按字符串键索引的假绿缺陷）；
  - 同步更新 `scripts/accept-orphans.mjs`（`advanceCursor`）、`scripts/accept-interactions.mjs` 与 `scripts/accept-v1131-fixes.mjs`（显式 `POST /read`）、`scripts/accept-summary.mjs`（动态避开当日 `MM-DD` 修复 12-31 日历误撞）及 `docs/reference/CONFIG.md`（`gen-config-doc --write` 重生成）。
- **构建与复验**：
  - 本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过（`version=1.22.5`, `schema=16`, `locked=false`）。
- **未手测项（如实登记）**：
  - 真模型多轮群聊对新版 L3 提示词的遵守度与克制度、双标签页及手机窄屏真实手势 `visibilitychange` 体感待日常使用观察。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：已打包签名并发布 GitHub release `v1.22.5`（只挂 zip；发布目录 `backups\release\v1.22.5\`，zip **80,327,273 B（76.6 MB）/ 3344 文件**，解压 174.0 MB，sha256 `d5644c2a82351cd24456d79ed5e3118b1f416c268e20072ab12cb11f7eac11ea`，签名 + 哈希校验通过，便携包验收 33/33）。
