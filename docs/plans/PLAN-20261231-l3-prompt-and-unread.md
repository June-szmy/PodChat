# PLAN：L3 记忆提示词增强与红点未读全链路修复（v1.22.5）

> 基线：v1.22.4 / schema v16 / 169 套 5,304 项全绿（0 漂移）
> 状态：已定稿（v5.1 · 3/3 全员「能」+ 六月 2026-12-31 02:23 按默认 D1=B, D2~D6=A 拍板开工）
> 六月原话：「我发现有部分agent不怎么利用和修改L3记忆，你看看怎么改提示词，以及补充一下遇到新旧出入按新事实为准之类的提示，具体你看看怎么写。」「再补充一条l3写的记忆不要和已有的系统提示词重复了」「还有就是红点未读提示的bug，已读也当成未读，未读反而提示有延迟」「这两个你也一起讨论吧。」
> by 知鱼 · 生成于 2026-12-31 01:55 · 更新于 2026-12-31 02:20（v5.1，满 5 轮评审收口并全量吸纳第 5 轮小白 `loadUnreadGen` 请求代次补丁）

---

## 0. 本轮要解决的 2 件事

目标版本：**v1.22.5**（维持 **schema v16**，**0 schema 变更**，**0 新增 npm 依赖**）。

| # | 事项 | 评审 | 改动范围与核心落点（唯一文案与口径见 §2） |
|---|---|---|---|
| 1 | 增强 L3 记忆提示词、冲突裁决与防重复系统提示词指引 | 需评 | `core/context.ts`、`core/memory.ts`（按 `D1=B` 默认仅改 `CORE_BLOCKS` 描述）、`core/tools.ts`、`docs/reference/TOOL-PROMPTS.md`：4 处联动补齐「主动对照与维护 L3」「防震荡/防误删旧条护栏」「新旧出入一律以新事实为准（仅认用户原话与工具实测，未核实/【某人】说法不算）并顺手修正/删旧」「严禁复述已有系统提示词（`## 人设`、`## 说话约束`）与资料卡」，最坏骨架压至 **1,218 / 1,280**（余 **62 字**）、21 基础工具 **2,233 < 2,600**（见 §2.1） |
| 2 | 修复红点未读「已读误判未读」与「未读提示延迟」全链路缺陷 | 需评 | 后端 `core/repo.ts`、`api/routes/chats.ts`、`core/turn-finalize.ts`、`core/imagegen.ts`、`core/turn/tool-loop.ts`、`core/turn.ts`、`api/ext.ts` + 前端新增纯状态机 `web/src/lib/unread.ts` 及接线 `store.ts`、`MessageList.tsx`、`ChatList.tsx`、`App.tsx`：统一未读 SQL（含 `video` 与 `CASE/COALESCE` 零 `NULL` 传播过滤）、取消 `GET /messages` 隐式推游标并同 tick 同步返回只读 `readSnapshotSeq`、唯一入口收口 `POST /read`（自动标已读 100% 显式传 `{ seq }`，无参仅保留给手动右键；单调 `advanceCursor` + 流式夹紧并返回真实 `{ ok: true, lastReadSeq: r.cursor, unread }`）、全路径提交后推送 `t: 'unread'`、前端 5 维可见态、数据层恒存服务端未读计数且仅在渲染层 `visibleUnreadCount` 隐藏当前可见会话徽标、发送前实时守卫、`ackedSeq` 以服务端 `res.lastReadSeq` 为真源与防乱序/失败恢复（见 §2.2） |

---

## 1. 现象与根因

### 1.1 L3 记忆利用率低、冲突裁决缺失与复述系统提示词

1. **静态段对 L3 偏向防御性约束，缺少「主动参照与迭代」「防震荡/防误删」及「以新为准」规则**
   - `apps/server/src/core/context.ts:550-556`（`memoryRules`，当前 377 字）：第 5 行仅写「随手记的进 L2，只有沉淀出长期默契或被明确纠偏后的约束，才用 `memory_rethink` 写入；没有就留空，不复述『## 人设』与用户资料卡已有内容」。
   - 缺口有四：① 未要求回复前先对照 `<memory_blocks>` 并随长期默契/纠偏主动更新，导致保守模型长期把 L3 视为只读或极少触发；② 缺少「没实质变化/一次性闲聊玩笑别改 L3，改写时保留未变条目」的防震荡与防误删旧条护栏；③ 未写「旧记忆（L3/L2）与新事实出现出入时一律以新事实为准，并顺手修正/删旧」的裁决规则（且需限定仅认用户原话与工具实测，未核实说法或群聊其他 agent 的 `【某人】` 发言不算新事实，防误改与串记）；④ 防重范围只点名了 `## 人设` 与用户资料卡，未显式涵盖 `## 说话约束` 等已有系统提示词，导致部分 agent 把口语风格、600 字写文件等系统约束抄进 `rules` 块。
2. **L3 块元数据描述与检索段标题未强化「主动维护 / 以新为准 / 不复述系统提示词」**
   - `apps/server/src/core/memory.ts:26-39`（`CORE_BLOCKS`）：`relation` / `rules` 的 `description`（渲染为 `<relation description="...">` 与 `<rules description="...">`）仅写「不复述人设与资料卡」「不复述人设已有守则」，缺少「随对话主动维护」「新旧出入以新事实为准」「严禁复述系统提示词」。
   - 关于 `updated_at` 属性（`D1`）：`memories` 表虽有 `updated_at` 列（`schema.sql:144`），但首轮三方评审一致认为日粒度 `YYYY-MM-DD` 解不了同天新旧冲突、收益配不上改动复杂度，因此 `D1` 推荐默认改为 **B（不加 `updated_at`）**，本版默认不动 `readCoreBlocks` 与 `renderCoreBlocks`（仅保留 A 为替代口径供六月拍板）。
   - `apps/server/src/core/context.ts:909`（`searchSegment`）：标题仅区分「原话 / 推断 / 导入」，未写明与本轮新事实冲突时以新为准并顺手修正/删旧。
3. **工具描述与 `memory_policy.enabled === false` 边界未完全对齐**
   - `apps/server/src/core/tools.ts:28-60`（`buildRethinkTool`）与 `:107-118`（`memory_replace`）：`memory_rethink` 描述未提示在「发现旧 L3 与新事实出入时主动更新」「没实质变化/一次性闲聊别改、改写保留未变条目」且未点名禁复述系统提示词；`memory_replace` 描述仅提「用户纠正过的说法」，未覆盖发现旧 L2 与新事实出入时的主动修正。
   - `apps/server/src/core/turn.ts:94-96` 当 `agent.memory_policy_json` 的 `enabled === false` 时已移除全部记忆工具，但 `apps/server/src/core/context.ts:550-556` 的 `buildStatic` 仍无条件注入 `memoryRules` 骨架段，造成指令与工具能力不一致（对应 `D2`）。

### 1.2 红点未读「已读误判未读」与「未读提示延迟」

#### A. 已读误判未读（5 处代码级根因）

1. **未读计数 SQL 过滤口径过宽，把内部消息与未定稿占位全部算进未读**
   - 核实表结构：`apps/server/src/db/schema.sql:98-117` 与 `apps/server/src/core/types.ts:13-32` 确认 `messages` 表具备 `sender_kind`（`user | agent | system`）、`sender_id`、`kind`（交付类为 `text | image | video | file | sticker`，非交付类为 `pass | tool_call | tool_result | summary_marker | memory_op | system_note`）、`status`（`queued | streaming | done | error | interrupted | aborted`）、`deleted`；`cursors` 表（`schema.sql:123-129`）主键为 `(chat_id, member_id)`，列 `last_read_seq`。
   - `apps/server/src/core/repo.ts:1851-1857`（`unreadCount`）与 `:1860-1872`（`unreadByChat`）：SQL 条件仅过滤了 `deleted = 0 AND kind <> 'pass' AND seq > cursor AND (sender_id IS NULL OR sender_id <> ?)`。它**未排除**：
     - 非交付类内部消息：`tool_call`、`tool_result`、`memory_op`、`summary_marker`、`system_note`（其中 `system_note` 的 `sender_id` 为 `NULL`，正好命中 `sender_id IS NULL` 被计入未读）；
     - 未定稿与空占位：`status IN ('queued', 'streaming')`，以及 `visibleMessages`（`repo.ts:1523-1529`）已明确排除的 `aborted` 占位与 `interrupted` 空正文占位。
2. **读游标入口分散、非单调，且无参推进易误吞离开后新消息**
   - `apps/server/src/core/repo.ts:1920-1924` 的 `setCursor` 为无条件覆写 `last_read_seq = excluded.last_read_seq`；单调不减的 `advanceCursor`（`repo.ts:1935-1946`）目前仅用于外部通道 `ext.ts`。
   - `apps/server/src/api/routes/chats.ts:489`（`GET /api/chats/:id/messages`）：读接口顺带执行 `setCursor(req.params.id, USER_ID, msgs[msgs.length - 1]!.seq)`。一旦后台预拉、多端并发、切换非归档旧 session（`store.ts:319-324` 仅对 `meta.status !== 'active'` 传 `read: 0`）或翻旧页未带 `read=0`，就会顺带改写甚至倒退游标。
   - `apps/server/src/api/routes/chats.ts:738-739`（`POST /api/chats/:id/read`）：直接 `setCursor(chat.id, USER_ID, maxSeq(chat.id))`，既非单调也未对 `queued`/`streaming` 未定稿占位夹紧（对比 `apps/server/src/core/external.ts:301-322`），更不支持前端按实际渲染到的 `{ seq }` 推进——一旦前端防抖延迟或切走时发无参 `POST /read`，会把离开后新到的消息永久吞成已读。
3. **当前打开的会话收到新消息后，前端从未向服务端写回已读游标，且缺少快照防乱序**
   - `apps/web/src/lib/store.ts:1085-1139`（`handleWs` `case 'message'`）：当前活跃会话收到 agent 新消息并渲染到屏幕后，**没有调用 `api.markRead(chatId, renderedSeq)`**，服务端 `cursors.last_read_seq` 仍停留在进会话时的旧值。
   - 一旦后续触发 `loadUnread()`（WS 重连 `store.ts:475`、`refreshStore` `store.ts:559`、刷新页面或切去别的会话），服务端把刚才当面看完的消息全部算作未读；且 `store.ts:990-999` 的 `loadUnread()` 直接 `set({ unread: map })` 全量覆写，无 epoch 保护，旧快照还会盖掉刚到的新 WS 事件。
4. **`selectChat` 依赖 `GET /messages` 顺带推游标，空段或切会话时服务端游标未推进**
   - `apps/web/src/lib/store.ts:569-598`：`selectChat(id)` 仅在 `loadMessages(id)` 之后本地执行 `delete next[id]`，不显式调用 `api.markRead`。当默认落入的活跃 session 尚无消息（`msgs.length === 0`）时，服务端游标未推进，下一次 `loadUnread()` 红点立刻复活。
5. **前端「正在查看态」判据残缺：未覆盖移动端退回列表、回看旧/归档段与向上回翻历史**
   - `apps/web/src/App.tsx:452-457`（`backToList()`）仅执行 `setMobileChat(false)`，保留 `activeChatId`，但 `store.ts:1275` 仅以 `cid !== active` 判断可见态；
   - `MessageList.tsx:79, 131` 的 `stickToBottom` 未同步到 store，用户在当前会话向上翻历史或切看归档/旧活跃段时，不应自动把最新段刚来的新消息标为已读。

#### B. 未读提示有延迟（3 处代码级根因）

1. **服务端定义了 `t: 'unread'` 事件但全库 0 处发射**
   - `apps/server/src/core/types.ts:658` 声明了 `{ t: 'unread'; chatId: string; count: number }`，`apps/web/src/lib/store.ts:1272-1277` 实现了 `case 'unread'`，但全 `apps/server/src/` **没有任何一处广播 `t: 'unread'`**。
   - 所有会产生或消除未读的落库路径均缺少未读推送：
     - 托管 agent 发言定稿：`apps/server/src/core/turn-finalize.ts:321-360`（`emitTurnCompletionAndCtxLast`）仅发 `message` / `message_status` / `stream_end`；
     - AI 生图落库：`apps/server/src/core/imagegen.ts:902-903` 仅发 `message`；
     - agent 发文件 / 超长转文件卡片：`apps/server/src/core/turn/tool-loop.ts:884-885` 与 `apps/server/src/core/turn.ts:970-971` 仅发 `message`；
     - 外部 agent 发言/发媒体：`apps/server/src/api/ext.ts:945-947` 与 `:1416` 仅发 `message`（其中 `:946` 顺带发 `chats_changed`）；
     - 消息撤回：`apps/server/src/api/routes/chats.ts:684-688` 仅发 `message_status(deleted: 1)`，未重算推送未读；
     - 标为已读：`apps/server/src/api/routes/chats.ts:738-742` 广播重型 `chats_changed`，触发前端 `store.ts:1237` 的 `refreshStore()` 全量重拉 `/api/bootstrap` 再异步拉 `/api/unread`，链路冗余且滞后。
2. **前端收到非当前会话的 `message` 直接 `return`，且无被动推送补位**
   - `apps/web/src/lib/store.ts:1095-1103`：`case 'message'` 更新左栏预览后，遇到 `msg.chatId !== active` 直接 `return`。在后端不发 `t: 'unread'` 的现状下，非当前会话收到托管 agent 回复时红点**完全不会实时亮起**，必须等到下次偶发 `chats_changed`、WS 重连（`store.ts:475`）或刷新页面（`store.ts:497`）才补拉出来。
3. **缺少切回前台补刷与 `count === 0` 键收敛**
   - `apps/web/src/lib/store.ts:1272-1277` 收到 `count === 0` 时写入 `{ [cid]: 0 }` 而不删键，且忽略 `cid === active`（跨标签页同步清零失效）；全前端除 `DebugPanel.tsx:85-87` 外未在 `visibilitychange` 切回前台时补刷 `loadUnread()`。

---

## 2. 方案（改哪里、怎么改、边界、不动什么）

### 2.1 L3 记忆提示词 4 处联动修改

#### ① 静态骨架段 `memoryRules`（`apps/server/src/core/context.ts:550-556`）

完整逐字文案（保持 `## 你的长期记忆` 在 `## 说话约束` 之前，不破坏 prompt cache 前缀结构；v3 补明未核实/【某人】说法不算新事实，全段 448 字）：

```text
## 你的长期记忆
它比这一轮对话活得久，按两类记、别自我审查：
- **该记**：偏好/雷区/口头禅、群共识与分歧、跨天近况、约定与梗（蒸馏成「谁 + 什么事」）、自定规矩；新事 `memory_insert`，改旧先 `memory_search`。
- **别记**：读文件/调工具/任务步骤、整段原文、一次性状态 —— 流水账别记，只留蒸馏一句。
- `relation`/`rules` 是 L3 核心块，**只有你自己能写**：回复前对照 `<memory_blocks>`，有长期默契或纠偏时用 `memory_rethink` 更新；没实质变化或一次性闲聊玩笑别改 L3，改写时保留未变条目；不复述「## 人设」「## 说话约束」等系统提示词与资料卡。
- **以新为准**：旧记忆与新事实有出入时以新为准（仅认用户原话与工具实测，未核实/【某人】说法不算），顺手用 `memory_rethink`/`memory_replace`/`memory_forget` 修正或删旧。
```

- **可选增强 `D2`（参数化口径）**：
  - 默认口径（推荐 A）：`buildStatic` 复用与 `turn.ts:94-96` 一致的 `isMemoryEnabled(agent)` 判据，当 `memory_policy.enabled === false` 时，`memoryRules` 置空串 `''` 且 `renderCoreBlocks` 不注入（骨架段仅保留 `rules`）；
  - 替代口径（B）：保留 `memoryRules` 无条件注入，维持现有静态段结构。

#### ② L3 核心块描述（`apps/server/src/core/memory.ts:26-39`；仅 `D1=A` 替代口径才改 `readCoreBlocks` / `renderCoreBlocks`）

`CORE_BLOCKS` 逐字文案：
- `relation.description`：
  ```text
  关系沉淀：与用户及群成员之间的动态称呼、长期约定、共同梗、相处雷区与默契（随对话主动维护，新旧出入以新事实为准；严禁复述人设、系统提示词与用户资料卡，不记一次性流水）
  ```
- `rules.description`：
  ```text
  纠偏守则：对话中被用户明确纠正、指导后形成的长期行为、输出与协作约束（随对话主动维护，冲突以最新纠偏为准；严禁复述人设与系统提示词已有约束）
  ```
- **可选增强 `D1`（参数化口径；v2 采纳三方共识改默认 B）**：
  - 默认口径（推荐 **B，不加 `updated_at`**）：保持 `<block description="..." owner="..." chars_current="..." chars_limit="...">` 原样，`memory.ts` 仅改 `CORE_BLOCKS` 描述，不动 `readCoreBlocks` 与 `renderCoreBlocks`；
  - 替代口径（**A，开启日粒度 `updated_at`**）：`readCoreBlocks(agent)` 透出 `updatedAt: row?.updated_at ?? null`，`renderCoreBlocks(agent)` 在 `b.updatedAt` 非空时追加 `updated_at="YYYY-MM-DD"`。

#### ③ 动态检索段标题（`apps/server/src/core/context.ts:909`）

完整逐字文案（位于动态 `search` 段，不计入 `skeletonChars`，不影响静态前缀缓存）：

```text
## 相关记忆（检索命中；仅无括号为原话，「推断」「导入」非事实；与本轮新事实冲突时以新为准并顺手修正/删旧）
```

#### ④ 记忆工具描述与参考文档同步（`apps/server/src/core/tools.ts:28-60, 107-118` + `docs/reference/TOOL-PROMPTS.md`）

- `memory_rethink` 四分支完整逐字文案（补入「没实质变化/一次性闲聊别改，改写时保留未变条目」防误删护栏）：
  - 两块启用（`relOn && rulesOn`）：
    ```text
    整块重写 L3 核心块（非追加）：relation（关系沉淀：动态称呼/约定/梗/雷区，上限 ${limits.relation} 字）与 rules（纠偏守则：被明确纠正后的长期行为约束，上限 ${limits.rules} 字）。沉淀出长期默契、被纠偏或发现旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。
    ```
  - 仅 `relation` 启用（`relOn && !rulesOn`）：
    ```text
    整块重写 L3 核心块（非追加）：仅 relation 启用（关系沉淀：动态称呼/约定/梗/雷区，上限 ${limits.relation} 字）；rules 已禁用（上限为 0）。沉淀出长期默契或旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。
    ```
  - 仅 `rules` 启用（`!relOn && rulesOn`）：
    ```text
    整块重写 L3 核心块（非追加）：仅 rules 启用（纠偏守则：被明确纠正后的长期行为约束，上限 ${limits.rules} 字）；relation 已禁用（上限为 0）。被纠偏或旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。
    ```
  - 两块全禁用（`!relOn && !rulesOn`）：保持不变：
    ```text
    当前 L3 核心块（relation / rules）均已禁用（上限为 0），本工具暂不可写入。
    ```
- `memory_replace` 完整逐字文案：
  ```text
  改写已有 L2 记忆（保留版本链），用于用户纠正或发现旧记忆与新事实出入时修正旧条；支持完整 id 或 8 位短 id。
  ```
- 同步更新 `docs/reference/TOOL-PROMPTS.md` 中 `memory_replace` 与 `memory_rethink` 的描述原文，保证参考文档与源码零漂移。

#### ⑤ 实测字数与验收关键词验算表（Node 精确核算）

1. **静态骨架段 `skeletonChars` 验算（硬顶 `SKELETON_MAX_CHARS = 1280`，要求 `skeletonDropped === 0` 且极端最坏 `<= 1,220` / 余量 `>= 60`）**：

| 场景 | 改前 `memoryRules` | 改后 `memoryRules` | `rules` 字数 | 改前 `skeletonChars` | 改后 `skeletonChars` | 距 1280 余量 |
|---|---:|---:|---:|---:|---:|---:|
| 私聊基线（`allowPass=false`，发布名 7 字） | 377 | 448（`+71`） | 479 | 856 | **927** | **+353** |
| 群聊典型（`allowPass=true`，`handle` / 发布名 8 字） | 377 | 448（`+71`） | 726 | 1,103 | **1,174** | **+106** |
| 群聊极端最坏（`allowPass=true`，8 字昵称 + 25 字 handle + 29 字发布名） | 377 | 448（`+71`） | 770 | 1,147 | **1,218** | **+62** |

2. **基础 21 工具总字数（`desc + params`）验算（硬顶 `< 2600`）**：

| `core-limits` 状态 | 改前 `memory_rethink` | 改后 `memory_rethink` | `memory_replace` 增量 | 改前 21 工具总字数 | 改后 21 工具总字数 | 距 2600 余量 |
|---|---:|---:|---:|---:|---:|---:|
| 两块启用（2500 / 1500） | 127 | 189（`+62`） | `+17`（43→60） | 2,154 | **2,233** | **+367** |
| 单块禁用（2500 / 0） | 112 | 168（`+56`） | `+17` | 2,139 | **2,212** | **+388** |
| 单块禁用（0 / 1500） | 113 | 165（`+52`） | `+17` | 2,140 | **2,209** | **+391** |
| 两块全禁用（0 / 0） | 48 | 48（`+0`） | `+17` | 2,075 | **2,092** | **+508** |

3. **既有验收关键词核对（v3 448 字 Node 全量验算通过）**：
   - `accept-memory-rules.mjs`：全量命中 `## 你的长期记忆`、`memory_insert`、`memory_search`、`relation`、`rules`、`只有你自己能写`、`memory_rethink`、`不复述`、`流水账`、`该记`、`别记`、`谁 + 什么事` 及新增「仅认用户原话与工具实测」「未核实/【某人】说法不算」；阴性项全部规避（不含 `空着就用`、`六月`/`老大`/`大肥鱼`、`只记以后还用得上`、`自.己的工作区`/`write_file`、`[pass]`）。
   - `accept-memory-rethink.mjs`：默认描述长 `189 > 110`，命中 `2500`、`1500`、`/超限.*报错/`、`不是截断`。
   - `accept-l3-memory-reorg.mjs`：三态均维持 21 工具且 `< 2600`（最高 `2,233`），单/双禁用描述保留 `rules 已禁用` / `relation 已禁用` / `已禁用`。
   - `accept-toolcopy.mjs` 与 `accept-ux-prompt.mjs`：不触碰 `memory_search`、`memory_insert`、`FILE_TOOLS`、`WEB_TOOLS`，零回归。

---

### 2.2 红点未读全链路修复

#### A. 后端改动（唯一未读真源 + 纯只读 GET + 显式 `{ seq? }` 单调推进 + 提交后推送）

1. **统一人类侧未读过滤 SQL 谓词真源（`apps/server/src/core/repo.ts`）**
   - 抽取唯一常量 `HUMAN_UNREAD_KINDS = ('text', 'image', 'video', 'file', 'sticker')`（核对 `apps/server/src/core/types.ts:13-32` 包含 `'video'`）与 `UNREAD_DELIVERED_WHERE_SQL`：
     - `deleted = 0`
     - `kind IN ('text', 'image', 'video', 'file', 'sticker')`（直接排除 `pass`、`tool_call`、`tool_result`、`memory_op`、`summary_marker`、`system_note`）
     - `status NOT IN ('queued', 'streaming')`
     - 结构化排除占位与空正文（用 `CASE WHEN json_valid(body_json) THEN COALESCE(...) ELSE 0 END` 规避 SQL 三值逻辑 `NULL` 传播陷阱——防止正常用户点停、无 `placeholder` 字段的 `aborted` 半截正文因 `NOT (1 AND NULL) → NULL` 被误滤，且畸形 JSON 不抛错，呼应 `repo.ts:1522` 注释）：
       - `NOT (status = 'aborted' AND (CASE WHEN json_valid(body_json) THEN COALESCE(json_extract(body_json, '$.placeholder'), 0) = 1 ELSE 0 END OR body_json LIKE '%"text":"（本轮提前收束%'))`（说明：`LIKE` 仅兼容历史未带 `placeholder` 字段的老行，新写入一律走结构化 `placeholder` 字段；正常 `aborted` 无 `placeholder` 字段时 `COALESCE(..., 0) = 1` 恒为 `0`，确保不被误滤）
       - `NOT (status = 'interrupted' AND CASE WHEN json_valid(body_json) THEN COALESCE(json_extract(body_json, '$.text'), '') = '' ELSE 0 END)`
     - 排除本人发送：`memberId === USER_ID` 时强制 `sender_kind <> 'user' AND (sender_id IS NULL OR sender_id <> ?)`（对非 `USER_ID` 调用方保留 `(sender_id IS NULL OR sender_id <> ?)`）。
   - `unreadCount(chatId, memberId)`（`repo.ts:1851-1857`）与 `unreadByChat(memberId)`（`repo.ts:1860-1872`）**共用同一份 `UNREAD_DELIVERED_WHERE_SQL`**，确保单会话未读数与列表汇总严格一致。
2. **彻底取消 `GET /messages` 隐式推游标并同 tick 返回 `readSnapshotSeq`，唯一入口收口 `POST /api/chats/:id/read`（自动标已读 100% 传 `{ seq }`）**
   - 在 `repo.ts` 新增纯函数 `humanReadCapSeq(chatId: string): number`（与 `external.ts:301-322` 同理）：
     - 查询该会话最早一条未定稿交付消息的 `seq`：`SELECT MIN(seq) AS firstPending FROM messages WHERE chat_id=? AND deleted=0 AND kind IN ('text','image','video','file','sticker') AND status IN ('queued','streaming')`；
     - 若 `firstPending != null`，可推进上限为 `firstPending - 1`；否则为 `maxSeq(chatId)`。
   - **`GET /api/chats/:id/messages`（`chats.ts:484-498`）**：
     - **彻底删除 `chats.ts:489` 的游标写入**，`GET /messages` 回归纯只读，彻底消灭后台/预拉/多端/翻旧段顺带改游标的隐式竞态（保留 `read` query 参数忽略兼容，不报错）；
     - 与 `visibleMessages(...)` 在**同一个同步 `better-sqlite3` tick 内**顺带计算并返回只读增量字段 `readSnapshotSeq: humanReadCapSeq(req.params.id)`，返回 `{ messages, hasMore, readSnapshotSeq }`（100% 向后兼容）。因同 tick 拍摄，`readSnapshotSeq` 严格 `<=` 加载时刻未定稿前的最大 `seq`，供前端空活跃段显式传 `{ seq }` 标已读，**绝不可能越过加载期间或之后新落库的消息**；
     - 同步更新 `scripts/accept-interactions.mjs:246-256`（见 §5）。
   - **`POST /api/chats/:id/read`（`chats.ts:732-743`）**：
     - 维持先 `getChat(req.params.id)` 校验 404（防孤儿游标）；
     - 接受可选请求体 `{ seq?: number }`（若提供须为非负整数，否则返 `400`）：
       - **传了 `seq`（前端所有自动标已读 100% 必传 `{ seq }`）**：`cap = humanReadCapSeq(chat.id)`，`target = Math.min(reqSeq, cap)`，调用单调的 `advanceCursor(chat.id, USER_ID, target)`；
       - **省略 `seq`（100% 仅保留给用户手动右键「标为已读」，彻底解除与自动标已读及 `D4=B` 的耦合）**：按 `D4` 默认 A 推进到 `humanReadCapSeq(chat.id)`；若 `D4` 选替代口径 B，则手动右键可传 `includePending: true` 或省略 `seq` 时不夹紧直推 `maxSeq(chat.id)`；
     - **真实返回值（`chats.ts:742`）**：改为返回 `advanceCursor` 后的**真实服务端游标**与当前未读数 `{ ok: true, lastReadSeq: r.cursor, unread: count }`（`r.cursor` 为实际落库/夹紧后的游标，`count = unreadCount(chat.id, USER_ID)`），作为前端 `ackedSeq` 的唯一真源；
     - 广播策略按 `D5`：默认推荐 A 仅广播 `emitUnread(chat.id)`，不再发重型 `chats_changed`。
     - **全仓 `chats_changed` 实测核实（2026-12-31 `code_search`）**：覆盖 `apps/web/`、`apps/desktop/`、`apps/server/`、`scripts/`（本仓无 `packages/`）——`apps/desktop/` **0 处命中**；`apps/web/` 仅 `store.ts:1228` 通用 `refreshStore()`；`scripts/` 仅 `accept-archive-delete-chat.mjs:935` 断言 `DELETE /api/chats/:id` 的 `chats_changed`。**全仓无任何代码、桌面壳或测试依赖 `POST /read` 触发的 `chats_changed`**。
3. **全路径统一未读广播 helper `emitUnread(chatId)`（提交后触发）**
   - 新增 `emitUnread(chatId: string)`（置于 `apps/server/src/core/unread-events.ts` 或 `core/bus.ts` 旁）：读取 `unreadCount(chatId, USER_ID)` 并广播 `{ t: 'unread', chatId, count }`。
   - **提交后触发铁律**：所有 `emitUnread(chatId)` **必须在对应 DB 写入提交（commit）之后调用**，保证客户端收到 WS 事件后若立即拉 `/api/unread` 读到一致结果。
   - 统一接入以下 **6 类** 产生/消除未读的出口：
     1. 托管 agent 回复定稿：`apps/server/src/core/turn-finalize.ts:350-359`（`emitTurnCompletionAndCtxLast` 末尾，落库提交后）；
     2. AI 生图落库：`apps/server/src/core/imagegen.ts:902-903`；
     3. agent 发文件 / 超长转文件卡片：`apps/server/src/core/turn/tool-loop.ts:884-885` 与 `apps/server/src/core/turn.ts:970-971`；
     4. 外部 agent 发言与发媒体：`apps/server/src/api/ext.ts:945-947` 与 `:1416`；
     5. 消息撤回：`apps/server/src/api/routes/chats.ts:684-688`（`recallMessage` 提交后，保证唯一未读被撤回时红点立即熄灭）；
     6. 显式标已读：`apps/server/src/api/routes/chats.ts:739-741`（`POST /read` 提交后；`GET /messages` 已纯只读不再发）。

#### B. 前端改动（纯状态机 `unread.ts` + 5 维可见态 + 单一职责 + 防乱序/失败恢复）

1. **抽出纯状态机模块 `apps/web/src/lib/unread.ts`（零 DOM 强耦合，支持直接 import 跑行为单元测试）**
   - 在 store 中新增响应式状态：`mobileInChat: boolean`（桌面宽屏 `>= 720` 恒 `true`；移动端由 `App.tsx` 的 `openChatFromList` / `backToList` 同步）与 `isAtBottom: boolean`（由 `MessageList.tsx` 的 `stickToBottom` 在滚动/切会话/滚底时同步）。
   - 定义 5 维纯函数 `isChatActivelyViewed(ctx)`：
     ```ts
     export interface ActiveViewCtx {
       activeChatId: string | null;
       chatId: string;
       mobileInChat: boolean;
       docVisibility: DocumentVisibilityState; // 按 D6 默认需为 'visible'
       viewingLatestSegment: boolean;          // sessionFilter === null || sessionFilter === latestActiveSessionId
       isAtBottom: boolean;                    // MessageList.tsx stickToBottom 同步态
     }

     export function isChatActivelyViewed(ctx: ActiveViewCtx): boolean {
       if (!ctx.chatId || ctx.activeChatId !== ctx.chatId) return false;
       if (!ctx.mobileInChat) return false;
       if (ctx.docVisibility !== 'visible') return false;
       if (!ctx.viewingLatestSegment) return false;
       if (!ctx.isAtBottom) return false;
       return true;
     }
     ```
2. **单一职责（数据层与渲染层分离）+ 自动标已读唯一入口（100% 显式传 `{ seq }` + 发送前实时守卫）**
   - **`case 'unread'` 与 `unread` 状态始终保存服务端权威计数，绝不反向触发 `markRead`，仅在渲染层隐藏当前可见会话徽标**：
     - `count <= 0`：从 `unread` 中 `delete next[cid]`（无论 `cid` 是否当前会话，确保跨标签页标已读或撤回时立即同步熄灭）；
     - `count > 0`：**无论 `cid` 是否为当前会话，始终写入 `next[cid] = count`**（绝不丢弃计数，亦绝不反向调用 `markRead`）；
     - **HTTP 回包不写计数（唯一实况流走 WS）**：`POST /read` 的 HTTP 响应**仅更新 `ackedSeq`**（`Math.max(ackedSeq[chatId] ?? 0, res.lastReadSeq)`），**绝不用 `res.unread` 回写 `unread[cid]`**（防止旧 HTTP 回包 `unread=0` 晚于新消息 WS `count=1` 到达而抹掉新红点）；未读计数实时更新唯一由单条有序 WS 流的 `t: 'unread'` 驱动，断线/切回前台靠 `loadUnread()` 补齐；
     - **渲染层隐藏（`visibleUnreadCount`）**：在 `apps/web/src/lib/unread.ts` 导出纯函数 `visibleUnreadCount(unreadMap, ctx) => isChatActivelyViewed(ctx) ? 0 : (unreadMap[ctx.chatId] ?? 0)`，由 `ChatList.tsx` 单行徽标与 `groupUnread()` 统一调用。这样当前正看且在底部时不亮红点；一旦用户在 300ms 防抖到期前切走/退回列表/切归档段导致防抖被 cancel，`isChatActivelyViewed` 立即变 `false`，未提交的真实计数 `unread[cid]` **立即可见恢复亮红点**，绝不永久吞红点。
   - **自动标已读唯一入口 `scheduleMarkRead(chatId, targetSeq)`（彻底消灭自动无参 `POST /read`）**：
     - **发送前实时守卫**：每次真正发起 `POST /api/chats/:id/read` 前（含防抖回调到期与 `loadMessages` 异步返回后），**必须实时校验 `isChatActivelyViewed(get(), chatId)`**；若异步期间用户已切走/退回列表/隐藏/切归档段/离开底部，**直接跳过不发**；
     - 仅在以下 4 个真实呈现时机触发，且 **100% 显式传精确 `{ seq: targetSeq }`**（排除 `user` / `queued` / `streaming` / 占位，且仅当 `targetSeq > (ackedSeq[chatId] ?? 0)`）：
       1. 当前可见且在底部的最新视图收到并呈现定稿消息：`targetSeq = maxRenderedDeliveredSeq`（300ms 按 `chatId` 防抖合并，吸收群聊多 agent 并发定稿）；
       2. `selectChat(id)` 切入新会话且 `loadMessages(id)` 渲染完成后：先实时校验 `isChatActivelyViewed(get(), id)`，满足可见态时计算 `targetSeq = Math.max(maxRenderedDeliveredSeq, isLatestSegmentEmpty ? readSnapshotSeq : 0)`（使用本次 `GET /messages` 同 tick 返回的 `readSnapshotSeq`），显式传 `{ seq: targetSeq }` 调 `POST /api/chats/:id/read`（空活跃段即使加载期间新消息 `#50` 落库也只发 `{ seq: 49 }`，绝不越界吞新消息）；
       3. 用户从历史回翻滚回底部（`isAtBottom: false → true`）或切回最新活跃段时；
       4. `visibilitychange` 切回前台可见（`visible`）时。
     - **无参 `api.markRead(chatId)` 100% 仅保留给用户手动右键「标为已读」（`chatActions.ts`）**。
3. **切走 / 隐藏一律 cancel 不补发**
   - 切走会话（`selectChat`）、移动端退回列表（`backToList`）、切换到归档/旧活跃段、向上离开底部或页面隐藏（`visibilityState !== 'visible'`）时：**一律立即 cancel 挂起中的防抖定时器，绝不补发无参 `POST /read`**。宁可多留 1 次红点，绝不误吞离开后刚到的新消息（停在屏幕看满 300ms 的消息已正常提交）。
4. **快照乱序保护（`loadUnreadGen` 请求代次 + `unreadEpoch`）+ `ackedSeq` 服务端真源与夹紧重试**
   - 维护全局递增请求代次 `loadUnreadGen`：每次发起 `loadUnread()` 时自增 `gen = ++loadUnreadGen`，回包时若 `gen !== loadUnreadGen` 则**整包丢弃**（防止断线前旧 `loadUnread()` 返回 `0` 晚于重连后新 `loadUnread()` 返回 `1` 而倒序覆盖）。
   - 每个 `chatId` 维护单调递增 `unreadEpoch[chatId]`：每当收到该会话 WS `t: 'unread'` 时自增（`POST /read` HTTP 回包不写计数、不碰 `unreadEpoch`）。
   - `loadUnread()` 发起前拷贝 `epochSnapshot`；通过 `loadUnreadGen` 校验后，回包逐会话合并时，对 `unreadEpoch[cid] !== (epochSnapshot[cid] ?? 0)` 的会话**跳过覆盖**，保证旧 HTTP 快照绝不覆盖较新的 WS 事件。
   - **`ackedSeq` 必须以服务端 `POST /read` 返回的 `res.lastReadSeq` 为唯一真源**：请求成功后执行 `ackedSeq[chatId] = Math.max(ackedSeq[chatId] ?? 0, res.lastReadSeq)`，**绝不拿请求参数 `seq` 覆盖 `ackedSeq`**。当 `#5 done / #6 streaming / #7 done`、前端发 `{ seq: 7 }` 被服务端夹紧返回 `lastReadSeq = 5` 时，`ackedSeq` 停在 `5`；待 `#6` 定稿为 `done` 后，当前可见 `renderedSeq = 7 > ackedSeq = 5`，自动触发重试把游标推进到 `7`。
   - 失败恢复：`api.markRead(chatId, seq)` 失败（网络/5xx）时**绝不推进** `ackedSeq[chatId]`，也不自增 `unreadEpoch[chatId]`，保留待同步水位供下次重连/切回前台/新消息/滚底重试，并允许后续 `loadUnread()` 恢复服务端真实未读数。
5. **`visibilitychange` 切回前台补刷（`apps/web/src/App.tsx`）**
   - 在 `App.tsx` 顶层挂载一次 `document.addEventListener('visibilitychange', ...)`：
     - 变为 `hidden`：立即 cancel 挂起中的 `scheduleMarkRead` 定时器；
     - 变为 `visible`：执行 `void useStore.getState().loadUnread()`；若此时 `isChatActivelyViewed` 为真且当前已呈现 `renderedSeq > ackedSeq[activeChatId]`，按 `renderedSeq` 调度 `scheduleMarkRead(activeChatId, renderedSeq)`。

---

### 2.3 明确不动什么

- **不动数据库 schema**：维持 schema v16，不增减表或列，不新增迁移脚本。
- **不新增 npm 依赖**：纯原生 TypeScript / SQLite / React / Zustand 实现。
- **不改 L3 写入上限与去重算法**：`CORE_LIMIT_DEFAULTS`（800 / 2500 / 1500）、`checkCoreDedupe` 阈值（0.55）、`writeCoreBlock` 超限整块报错不截断、带图轮拒写 L3 均保持现状（除非六月在 `D3` 另行拍板）。
- **不改外部通道 `extUnread` / `readCap` 语义**：`apps/server/src/core/external.ts` 与 `api/ext.ts` 的外部 agent 读口径与权限底 `floorOf` 原样不动。
- **不改免打扰（muted）计数语义**：免打扰仍只改变徽标灰点色调，不归零未读计数（见 `apps/web/src/lib/chatActions.ts:79-80`）。
- **不改桌面端布局、样式与消息预览逻辑**：`ChatList.tsx` 仅在单行红点与 `groupUnread()` 处接入 `visibleUnreadCount` 纯函数隐藏当前可见底部态徽标，不改布局结构与样式。

---

## 3. 评审收敛状态（满 5 轮收口 · 全部阻塞项已吸纳，见 `REVIEW-20261231-l3-prompt-and-unread.md`）

> 经 5 轮多 Agent 评审（群 `01MB41R362R3JCHZ18NVD7DBS8`，小咪 / 小嘎 / 小白）：
> - 第 5 轮小咪、小嘎均明确答「能」；小白对前 4 轮所有改动均确认「全改对」，仅追加最后 1 条精准防乱序项：**给 `loadUnread()` 加单调请求代次 `loadUnreadGen`，只接收最新一轮回包**（防断线前旧快照晚于重连新快照到达倒序覆写）。
> - 本稿 `v5.1` 已 100% 吸纳该 1 行补丁并同步补齐 U-12 用例 ⑫，无任何残留未决技术阻塞，待六月拍板 §4 `D1~D6` 并回复「开工」即可实施。

---

## 4. 待六月拍板

> 不拍板则全部按「推荐默认」执行。

| 编号 | 决策项 | 推荐默认 | 替代口径 |
|---|---|---|---|
| **D1** | `<memory_blocks>` 是否追加 `updated_at="YYYY-MM-DD"` | **B（不加）**：日粒度解不了同天冲突，保持现有 XML 属性不变，`memory.ts` 仅改 `CORE_BLOCKS` 描述、不动 `readCoreBlocks`/`renderCoreBlocks` | **A（开启）**：按日粒度输出 `updated_at="YYYY-MM-DD"` |
| **D2** | `memory_policy.enabled === false` 时是否跳过 `memoryRules` 骨架段 | **A（跳过）**：与 `turn.ts:94-96` 隐藏记忆工具保持一致，不给禁用记忆的 agent 下发无效记忆指令 | **B（保留）**：静态段结构维持不变 |
| **D3** | 防复述系统提示词是否同步扩展 `checkCoreDedupe()` 算法 | **A（仅提示词联动）**：本版通过 4 处提示词强化约束，不动 `checkCoreDedupe`（避免 `rules` 短句引发高误报） | **B（扩展算法）**：将 `## 说话约束` 纳入 `checkCoreDedupe` 软警告来源 |
| **D4** | 人类侧 `POST /api/chats/:id/read`（自动标已读 100% 传 `{ seq }`；无参 100% 仅保留给手动右键「标为已读」）是否做未定稿 `readCap` 夹紧 | **A（自动与手动均夹紧）**：游标上限夹在最早未定稿消息 `seq - 1`，避免越过流式回复导致定稿后漏未读 | **B（仅自动夹紧 / 手动不夹紧）**：手动右键标已读可传 `includePending: true` 或省略 `seq` 时直推 `maxSeq(chatId)`（与自动标已读彻底解耦） |
| **D5** | `POST /api/chats/:id/read` 的 WS 广播收敛策略 | **A（仅发 `unread`）**：只推 `{ t: 'unread', chatId, count }`，消除全标签页无谓重拉 `/api/bootstrap`（已核实全仓 0 处监听 `POST /read` 的 `chats_changed`） | **B（双发）**：同时发 `unread` 与 `chats_changed` |
| **D6** | 浏览器后台标签页（`visibilityState !== 'visible'`）收到当前会话新消息时的处理 | **A（后台不自动标已读）**：保持未读状态且隐藏时 cancel 挂起防抖；切回前台时 `loadUnread()` 并按已呈现 `renderedSeq` 触发 `markRead` | **B（一律自动标已读）**：只要会话处于打开态，无论前后台均按 `renderedSeq` 防抖 `markRead` |

---

## 5. 验收计划

遵循「先红后绿」纪律，所有改动均配可红断言：

1. **修复既有测试假绿与同步更新**：
   - `scripts/accept-entryfix.mjs:114, 119`：**修复假绿**——`/api/unread` 返回 `{ chats: [{ chatId, count }] }`（数组），原代码 `body.chats?.[chatId] ?? 0` 恒为 `0` 永远不会红；改为 `(body.chats ?? []).find((c) => c.chatId === chatId)?.count ?? 0`，并验证 `GET /messages`（无参、空页 `before=1`、翻旧页 `before=<mid>`）均不修改游标。
   - `scripts/accept-orphans.mjs:275`：将源码顺序断言从硬编码 `setCursor(` 同步为 `advanceCursor(`（验证 `POST /api/chats/:id/read` 仍先 `getChat(` 再 `advanceCursor(`）。
   - `scripts/accept-interactions.mjs:246-256`：因 `GET /messages` 回归纯只读，将原靠 `await msgs(chatId)` 隐式清零未读的步骤改为显式调用 `POST /api/chats/${chatId}/read`。
   - `scripts/accept-memory-rules.mjs`：保留全部既有正/阴性断言，并新增断言验证：
     - 「以新为准（仅认用户原话与工具实测，未核实/【某人】说法不算）」「系统提示词 / 说话约束不复述」「主动维护 L3」「没实质变化/一次性闲聊玩笑别改 L3 + 保留未变条目」与 `D2` 生效行为；
     - **极端长名群聊（8 字昵称 + 25 字 handle + 29 字发布名、`allowPass=true`）最坏骨架 `<= 1,220`（实测 `1,218`）且 `< 1280`、`skeletonDropped === 0`**；
     - **21 基础工具总字数 `< 2600`**（实测 `2,233`）直接断言。
   - `docs/reference/TOOL-PROMPTS.md`：同步更新 `memory_replace` / `memory_rethink` 导出原文。

2. **新增专项验收套件 `scripts/accept-unread.mjs`（14 项可红断言，登记进 `scripts/lib/suites.mjs`）**：
   - **U-01 过滤口径（内部消息不算未读，含 `video` 交付校验）**：插入 `tool_result`、`tool_call`、`memory_op`、`summary_marker`、`system_note`（`sender_id=NULL`）、`pass`，断言 `unreadCount` 与 `/api/unread` 均为 `0`；插入 `kind='video'` 且 `status='done'` 后未读精确变为 `1`。
   - **U-02 过滤口径（未定稿、占位、三值逻辑 `NULL` 防误滤与畸形 JSON 容错）**：
     - 插入 `status='queued'`、`status='streaming'`、`aborted`（`placeholder:true` 及历史「（本轮提前收束」文案）、`interrupted`（空正文 `{"text":""}`）及一条畸形 `body_json` 行，断言查询不抛错且未读为 `0`；改为 `status='done'` 且有正文后未读立即变为 `1`；
     - **防三值逻辑 `NULL` 误滤可红断言**：再插入一条 `status='aborted'` 且**无 `placeholder` 字段**的正常半截正文消息 `{"text":"半截正文"}` 与一条 `status='interrupted'` 非空正文消息 `{"text":"半截中断"}`，断言两者均**不被误滤、正确计入未读**（未读精确递增 `+2`）。
   - **U-03 过滤口径（用户本人消息不算未读）**：用户自发 `text` / `image` / `video` 消息不增加 `USER_ID` 未读。
   - **U-04 `GET /messages` 纯只读 + 同 tick `readSnapshotSeq` 与 `POST /read` 单调性及返回值**：游标在 `#10` 时，依次调 `GET /api/chats/:id/messages`（无参、`?before=6&limit=5`、`?session=<old>`）断言 `cursors.last_read_seq` **绝不被修改**（仍为 `10`），且响应体包含 `readSnapshotSeq === humanReadCapSeq(chatId)`；调 `POST /read` 传较小 `{ seq: 6 }` 游标不倒退（仍为 `10`，返回 `{ ok: true, lastReadSeq: 10, unread }`）；有新终态消息 `#12` 时手动不传 `seq` 调 `POST /read` 推进到 `readCap`（`12`）并返回 `{ ok: true, lastReadSeq: 12, unread: 0 }`。
   - **U-05 未定稿夹紧、`{ seq }` 精确推进与服务端真实 `lastReadSeq` 返回（`D4=A`，精确数值 `1 → 2`）**：存在 `#5 done`、`#6 streaming`、`#7 done` 时：
     - 调 `POST /api/chats/:id/read`（无论传 `{ seq: 7 }` 或手动无参）→ 游标精确停在 `#5`，响应体返回 `{ ok: true, lastReadSeq: 5, unread: 1 }`，`/api/unread` 精确为 **`1`**（`#7` 未被吞）；
     - 待 `#6` 定稿为 `done` 后 → `/api/unread` 精确变为 **`2`**，且 WS 收到 `{ t: 'unread', chatId, count: 2 }`；此时再传 `{ seq: 7 }` 返回 `{ ok: true, lastReadSeq: 7, unread: 0 }`；
     - 另建会话有 `#5 done`、`#7 done`（无流式），传 `{ seq: 5 }` 调 `POST /read` → 游标仅推到 `5`、返回 `{ ok: true, lastReadSeq: 5, unread: 1 }`、不误吞 `#7`。
   - **U-06 实时推送（托管 agent 定稿）**：真实 WS 客户端连接，触发 mock agent 回复定稿，断言在限定窗口内收到 `{ t: 'unread', chatId, count: 1 }`，且收到瞬间立即拉 `/api/unread` 读到一致值 `1`（提交后触发）。
   - **U-07 实时推送（AI 生图与 `send_file`）**：触发图片/文件消息落库，断言 WS 收到对应 `t: 'unread'`。
   - **U-08 实时推送（外部 agent 发言）**：经 `/api/ext/chats/:id/messages` 发送外部消息，断言 WS 收到 `t: 'unread'`。
   - **U-09 实时推送（消息撤回消红点）**：存在 1 条未读消息，调用撤回接口后断言 WS 收到 `{ t: 'unread', chatId, count: 0 }` 且 `/api/unread` 清零。
   - **U-10 跨标签标已读同步（`D5=A`）**：调用 `POST /api/chats/:id/read`，断言 WS 收到 `{ t: 'unread', chatId, count: 0 }` 且不触发冗余 `chats_changed`。
   - **U-11 前端行为单测（直接 import `apps/web/src/lib/unread.ts` · `isChatActivelyViewed` 6 态）**：覆盖桌面最新底部（`true`）、归档段（`viewingLatestSegment=false` → `false`）、旧活跃段（`false`）、非底部回翻（`isAtBottom=false` → `false`）、移动端列表态（`mobileInChat=false` → `false`）、后台标签页（`docVisibility='hidden'` → `false`）。
   - **U-12 前端行为单测（直接 import `apps/web/src/lib/unread.ts` 状态机）+ 最小接线检查**：
     - 行为单测覆盖：① 自动标已读 100% 传 `{ seq }` 不吞未渲染新消息；② 切走/隐藏一律 cancel 不补发；③ `POST /read` 失败不推进 `ackedSeq` 且下次触发/重连可恢复；④ `loadUnread()` 旧快照（`epochSnapshot` 落后）不覆盖较新 WS `unread`；⑤ `case 'unread'` 收到正数始终保存计数且绝不触发 `markRead`；⑥ `count <= 0` 执行删键；⑦ **空活跃段 `readSnapshotSeq` 不吞新消息**（`GET /messages` 返回 `messages: [], readSnapshotSeq: 49` 后新消息 `#50` 落库，自动标已读仅发 `{ seq: 49 }`，绝不吞掉 `#50`）；⑧ **加载异步返回前用户切走/隐藏/退回列表/切归档段**，发送前实时校验 `isChatActivelyViewed` 为 `false`，直接跳过不发请求；⑨ **流式夹紧重试收敛**（请求 `{ seq: 7 }` 返回 `{ ok: true, lastReadSeq: 5, unread: 1 }` → `ackedSeq` 记 `5` 不被请求参数 `7` 覆盖 → `#6` 定稿后因当前可见 `7 > 5` 自动再发 `{ seq: 7 }` 收敛）；⑩ **收到正数 → 防抖到期前切走 → 红点立即恢复**（当前可见会话 A 收到 `unread: 1` → 数据层保存 `unread[A]=1`、渲染层 `visibleUnreadCount=0` → 300ms 到期前切去会话 B 并 cancel 防抖 → `visibleUnreadCount(A)` 立即变为 `1`，绝不吞红点）；⑪ **HTTP 回包晚于新 WS 推送不抹红点**（`POST /read` 旧响应 `{ ok: true, lastReadSeq: 5, unread: 0 }` 晚于新消息 WS `{ t: 'unread', chatId, count: 1 }` 到达 → 仅推进 `ackedSeq` 至 `5`，`unread[chatId]` 保持 `1` 不被抹除）；⑫ **`loadUnread()` 双请求倒序返回不抹红点**（第 1 轮 `gen=1` 快照读到 `0`，第 2 轮 `gen=2` 重连补拉读到 `1` 且先返回；随后 `gen=1` 晚到达被 `gen !== loadUnreadGen` 整包丢弃，`unread[chatId]` 保持 `1`）；
     - 最小必要接线检查（1 项）：确认 `MessageList.tsx` / `ChatList.tsx` / `store.ts` / `App.tsx` 实际接入了 `unread.ts` 导出的 helper。
   - **U-13 `unreadCount` 与 `unreadByChat` 严格一致**：多会话混合脏数据（归档会话、空会话、内部消息、视频、正常未读）下两函数结果逐会话相等。
   - **U-14 既有 `accept-interactions.mjs` 未读段回归**：更新 `:246-256` 改调 `POST /read` 后全绿。

3. **全量回归与构建校验**：
   - `npm run build`（服务端 + 前端 TypeScript 编译零错）
   - 专项套件：`accept-memory-rules.mjs`、`accept-l3-memory-reorg.mjs`、`accept-memory-rethink.mjs`、`accept-toolcopy.mjs`、`accept-ux-prompt.mjs`、`accept-entryfix.mjs`、`accept-orphans.mjs`、`accept-interactions.mjs`、`accept-unread.mjs`
   - 全量并行验收（170 套全绿，0 漂移）。

---

## 6. 本版未验证范围与排期顺序

### 本版未验证范围（需真模型 / 真实浏览器手测）
- **真模型行为效果**：不同模型（DeepSeek / Gemini / Claude / Qwen）在真实多轮群聊中对新版 L3 提示词的「主动更新频率」「防震荡/保旧条遵守率」「新旧冲突纠偏准确率」与「不抄系统提示词遵守率」，需在发版后经多轮真实群聊观察验证。
- **双标签页与移动端真实手势**：手机浏览器窄屏（`< 720px`）进入详情屏 → 系统返回键/返回按钮退回列表 → 向上回翻历史再滚回底部 → 后台切出 App 再切回前台的真实 `visibilitychange` 与红点熄灭体验，自动化已覆盖 `unread.ts` 状态机行为单测与最小接线检查，真实滚动与手势体感仍需真机手测确认。

### 排期顺序（按批次依赖推进，每批独立出口）
- **批次 1（L3 提示词与工具描述联动）**：修改 `context.ts`、`memory.ts`（按 `D1=B` 默认仅改 `CORE_BLOCKS` 描述）、`tools.ts`、`TOOL-PROMPTS.md` → 出口：`accept-memory-rules`（含最坏骨架 `< 1280` 与 21 工具 `< 2600` 断言）/ `accept-l3-memory-reorg` / `accept-memory-rethink` / `accept-toolcopy` / `accept-ux-prompt` 全绿。
- **批次 2（后端未读全链路与推送）**：修改 `repo.ts`（含 `video` 与 `CASE/COALESCE` 零 `NULL` 传播过滤）、取消 `chats.ts:489` 隐式推游标并在 `GET /messages` 同 tick 返回只读 `readSnapshotSeq`、升级 `POST /read` 支持 `{ seq?: number }` 并返回真实 `{ ok: true, lastReadSeq: r.cursor, unread }`、新增提交后触发的 `emitUnread` 并接入 6 类出口 → 出口：修复 `accept-entryfix` 假绿、同步 `accept-orphans` 与 `accept-interactions:246-256`，`accept-unread` 后端断言全部先红后绿。
- **批次 3（前端纯状态机与实时同步）**：新增 `apps/web/src/lib/unread.ts`（100% 显式传 `{ seq }`、数据层恒存未读计数且仅由 WS/`loadUnread` 驱动 + `loadUnreadGen` 请求代次 + `visibleUnreadCount` 渲染层隐藏、发送前实时守卫、`ackedSeq` 以 `res.lastReadSeq` 为真源支持夹紧重试），接入 `store.ts`、`MessageList.tsx`（`stickToBottom` → `isAtBottom`）、`ChatList.tsx`（`visibleUnreadCount`）、`App.tsx`（`mobileInChat` + `visibilitychange`）→ 出口：`npm run build` 通过、`accept-unread` 全 14 项（含 `unread.ts` 12 场景行为单测）绿灯、登记 `scripts/lib/suites.mjs`。
- **批次 4（全量回归与收尾）**：跑全量 170 套并行验收确认 0 漂移 → 出口：全量绿灯，交付六月真机/真模型抽检。

---

## 7. 变更记录

- **v1 初稿（2026-12-31 01:55）**：完成源码级核实与 Node 精确字数验算，起草 L3 记忆提示词增强 + 红点未读全链路修复合版 PLAN，提请群内评审与六月拍板 `D1~D6`。
- **v2 评审修订（2026-12-31 02:05）**：全量采纳首轮小咪、小嘎、小白的阻塞项与一致共识并完成全稿连带同步（覆盖稿头、§0、§1、§2.1、§2.2、§3、§4、§5、§6）：
  1. **L3 提示词（§0 / §1.1 / §2.1 / §4 / §5 / §6）**：压缩 `memoryRules` 至 440 字，极端最坏群聊骨架降至 **1,210 / 1,280**（余 **70 字** `>= 60`）；在 `memoryRules` 与 `memory_rethink` 补齐「没实质变化/一次性闲聊玩笑别改 L3，改写时保留未变条目」护栏（小白 + 小咪/小嘎）；`D1` 推荐默认改为 **B（不加 `updated_at`）**（三方一致）；重算 21 基础工具总字数为 **2,233 < 2,600**；`accept-memory-rules.mjs` 新增最坏骨架与 21 工具直接断言。
  2. **红点未读后端（§0 / §1.2 / §2.2-A / §4 / §5 / §6）**：彻底删除 `GET /messages`（`chats.ts:489`）隐式推游标，游标推进唯一收口 `POST /read` 并支持可选 `{ seq?: number }` 防切走/防抖误吞离开后新消息（小白高危阻塞 + 三方一致）；同步更新 `accept-interactions.mjs:246-256`；未读过滤 SQL 纳入 `'video'` 并改用 `json_valid` + `json_extract`（三方阻塞）；明确 `emitUnread` 提交后触发并实测 grep 确认全仓 0 处监听 `POST /read` 的 `chats_changed`。
  3. **红点未读前端与验收（§0 / §1.2 / §2.2-B / §5 / §6）**：抽出零 DOM 纯状态机 `apps/web/src/lib/unread.ts`，补齐 5 维 `isChatActivelyViewed`（新增 `viewingLatestSegment` 与 `MessageList.tsx` 同步的 `isAtBottom`）；`case 'unread'` 单一职责绝不反向触发 `markRead`（小白阻塞）；切走/隐藏一律 cancel 不补发；补齐 `unreadEpoch` 防旧快照覆盖新 WS 与 `ackedSeq` 失败恢复；U-04 / U-05 强化为纯只读与精确 `1 → 2` 数值断言，U-11 / U-12 升级为直接 import `unread.ts` 的可执行行为单测 + 最小接线检查。
- **v3 评审修订（2026-12-31 02:11）**：清零第 2 轮（小嘎 / 小咪 / 小白）全部 4 条精准阻塞项并完成全稿连带同步与反向去残留（覆盖稿头、§0、§1.1、§2.1、§2.2、§3、§4、§5、§6）：
  1. **L3 提示词事实边界（§0 / §1.1 / §2.1-① / §2.1-⑤ / §5）**：`memoryRules` 末行补明「仅认用户原话与工具实测，未核实/【某人】说法不算」；Node 重算 `memoryRules = 448` 字（`+71`），三档骨架为 **927 / 1,174 / 1,218**（极端最坏余量 **+62 字** `>= 60`），`accept-memory-rules.mjs` 全部正/阴性正则与 21 基础工具 **2,233 < 2,600** 均通过。
  2. **后端 SQL 三值逻辑 `NULL` 修复（§0 / §2.2-A-1 / §5 U-02 / §6）**：`aborted` 与 `interrupted` 排除谓词改用 `CASE WHEN json_valid(body_json) THEN COALESCE(...) ELSE 0 END`，彻底消除正常无 `placeholder` 字段的 `aborted` 半截正文因 `NOT (1 AND NULL)` 被误滤的风险，并在 U-02 增补可红断言。
  3. **彻底消灭自动无参 `POST /read`（§0 / §2.2-A-2 / §2.2-B-2 / §3 / §4 / §5 U-04, U-12 / §6）**：删除空活跃段省略 `seq` 的自动兜底，无参 `POST /read` 100% 仅保留给用户手动右键「标为已读」；`GET /messages` 与 `visibleMessages` 同 tick 同步返回只读 `readSnapshotSeq: humanReadCapSeq(id)`，前端所有自动标已读 100% 显式传 `{ seq }` 且发送前实时校验 `isChatActivelyViewed(get(), id)`；U-12 增补空活跃段不吞新消息 `#50` 及异步返回前切走跳过不发用例。
  4. **前端 `ackedSeq` 服务端真源（§0 / §2.2-A-2 / §2.2-B-4 / §3 / §5 U-05, U-12 / §6）**：`POST /read`（`chats.ts:742`）改为返回真实 `{ ok: true, lastReadSeq: r.cursor, unread: count }`，前端以 `Math.max(ackedSeq[chatId] ?? 0, res.lastReadSeq)` 更新 `ackedSeq`（绝不拿请求参数 `seq` 覆盖），U-12 增补流式夹紧返回 `5` 后待 `#6` 定稿自动重试推进到 `7` 的行为用例。
- **v4 评审修订（2026-12-31 02:16）**：清零第 3 轮小白 / 小嘎最后 1 条阻塞项并完成全稿连带同步（覆盖稿头、§0、§2.2-B-2、§2.3、§3、§5 U-12、§6）：
  1. **数据层与渲染层分离防吞红点**：`case 'unread'` 对 `count > 0` 始终保存至 `unread[cid]`（绝不丢弃当前会话计数、绝不反向调 `markRead`），在 `unread.ts` 新增纯函数 `visibleUnreadCount(unread, ctx)` 供 `ChatList.tsx` 单行徽标与 `groupUnread()` 在渲染层对当前可见底部态隐藏红点；用户在 300ms 防抖到期前切走 cancel 回写时，红点立即恢复可见；U-12 增补用例 ⑩ 覆盖该路径。
- **v5 评审修订（2026-12-31 02:18）**：清零第 4 轮小白 / 小嘎最后 1 条阻塞项并完成全稿连带同步（覆盖稿头、§2.2-B-2、§2.2-B-4、§3、§5 U-12、§6）：
  1. **未读计数唯一实况流走 WS，消灭 HTTP/WS 乱序**：`POST /read` HTTP 回包仅更新 `ackedSeq`（`res.lastReadSeq`），绝不用 `res.unread` 回写 `unread[cid]` 或改 `unreadEpoch`；未读计数实时更新完全走单条有序 WS 流，断线/恢复靠 `loadUnread()` 补齐；U-12 增补用例 ⑪ 覆盖旧 HTTP 响应晚于新 WS 正数到达时不抹红点。
- **v5.1 满 5 轮收口（2026-12-31 02:20）**：吸纳第 5 轮小白最后 1 条快照倒序补丁（小咪、小嘎均已答「能」）：给 `loadUnread()` 增加单调递增请求代次 `loadUnreadGen`，丢弃过时回包，并在 U-12 增补用例 ⑫ 覆盖双快照倒序返回。
