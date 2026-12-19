# CHANGELOG · v1.13.1

> 发布日期：2026-12-19 · schema **v14**（不变）· by 知鱼
> 六月原话：「图1.bug如图（本轮消息重复且 `## 现在` 无换行紧贴；用户看不到自己头像）」「图2.刚开发那会留下的记录，会话写134条点进去是0条」「待会顺便做多件小事，现在聊天气泡显示时间只有HH:MM，改成MM-DD HH:MM:SS吧」→「1.气泡时间正文统一HH:MM:SS，悬停 title 展示完整 MM-DD HH:MM:SS，不用加年份 2.可以 开工吧」
> 施工定稿：[`docs/plans/20261219/PLAN-20261219-v1.13.1.md`](../plans/20261219/PLAN-20261219-v1.13.1.md)（v2.2）
> 评审存档：[`docs/reviews/20261219/REVIEW-20261219-v1.13.1.md`](../reviews/20261219/REVIEW-20261219-v1.13.1.md)（小克 / 小嘎 / 小白，2 轮 3/3「能」、阻塞项 0）

---

## 一句话

**修复上下文组装重复发送本轮触发消息与原生 Gemini/Anthropic 相邻合并无换行粘连、纯表情消息漏渲染用户头像及资料刷新漏同步 `me`、旧归档会话段点进去 0 条与计数分裂，并将聊天气泡时间升级为正文 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`。**

---

## 一、核心改动

### 1. 上下文去重与原生 Adapter 相邻合并换行分隔（P1）
- **保留 `picked` 零改写 + 末尾独立易变 `tail`（2 态）**：
  - `apps/server/src/core/orchestrator.ts`：`startRoundFromMessage()` 新增显式必传 `sourceIsTrigger: boolean`（用户发言与外部 `POST /messages` 传 `true`，外部 `POST /round` 传 `false`）；`runRound` / `runSubRound` 透传 `triggerMessageId`；`runForcedSpeaker()` 拆出独立 `forcedNotice` 不再污染 `triggerText`。
  - `apps/server/src/core/repo.ts`：新增索引查询 `findTriggerMessageForReply(chatId, sessionId, beforeSeq, roundToken)`（同 `round_token` 优先 + 同段 `seq < beforeSeq` 倒序兜底，突破原 `lastN(chat.id, 6)` 截断），供 `retryMessage()` 与 `continueMessage()` 精确回查触发消息。
  - `apps/server/src/core/context.ts`：`picked` 原样渲染以保护 `attachVisionParts` 索引对齐与 Prompt Cache 稳定前缀；末尾独立 `tail` 在 `triggerMessageId` 已位于 `picked` 时仅注入易变时间/记忆/强制提示（不复读触发消息正文，同步消除群聊后手复读）；未命中 `picked` 时维持原有兜底。
  - `apps/server/src/providers/mock.ts`：加固 `lastUserText()`，剥除纯时间/强制提示尾条后继续向前扫描含正文的 `user`/`tool` 消息。
- **原生 Adapter 保留多块、后块纯文本前置 `\n\n`**：
  - `apps/server/src/providers/gemini.ts`：合并相邻同 role turn 时保留多 part 结构、不改前块，仅当相邻为非 `thought` 文本 + 纯文本 part 时给后块前置 `\n\n`，不触碰 `thought`/`thoughtSignature`/`inlineData`/`functionCall`/`functionResponse`。
  - `apps/server/src/providers/anthropic.ts`：合并相邻同 role 且完成 `tool_result` 前置重排后，保留多 block 结构、不改前块，仅给相邻普通纯文本后块前置 `\n\n`，不触碰 `thinking`/`redacted_thinking`/`tool_use`/`tool_result`/`image` 与带 `cache_control` 的块。

### 2. 纯表情用户头像与资料刷新同步（P2）
- `apps/web/src/components/MessageBubble.tsx`：`msg.kind === 'sticker'` 与 `stickerOnly` 两个早返回分支补齐右侧 `{mine && <Avatar size={28} isUser name={me.name} blob={me.avatar ?? null} />}`。
- `apps/web/src/lib/store.ts`：`refreshStore()` 与 WS `onReconnect` 同步写入 `me: b.me`，设置页更新昵称/头像后即时生效。

### 3. 旧归档会话段按需拉取、向上翻页、WS 隔离与计数统一（P3）
- **后端同源计数谓词**：`apps/server/src/core/repo.ts` 抽出共用 `timelineVisibleWhereSql({ includeToolResult })`，`visibleMessages()`（`includeToolResult: true`）与 `listSessions()` 的 `message_count`（`includeToolResult: false`）同源派生，排除 `pass`、`tool_result` 与非 `('text','sticker')` 软删行。
- **前端统一加载器与护栏**：
  - `apps/web/src/lib/api.ts`：`api.messages()` 新增可选 `read?: 0`。
  - `apps/web/src/lib/store.ts`：封装 `fetchMessagesForView()` 按 `?session=&limit=200`（归档段附加 `read=0` 防回写已读游标）按需拉取；新增 `messagesReqId` 防并发切段覆盖、`inFlightWsMsgs` 防在途 WS 新消息被覆写、`loadMoreMessages()` 向上翻页（`before` + `read=0`）；停在单一非落点旧段发消息自动切回落点段并拉取；`handleWs` 单段过滤态下隔离跨段消息并同步维护 `message_count`。
  - `apps/web/src/components/SessionBar.tsx` / `MessageList.tsx`：顶部按钮与下拉项统一读 `message_count`，「全部（按时间线）」汇总全段总条数；列表顶部按 `messagesHasMore` 展示「加载更早消息」按钮。

### 4. 聊天气泡时间格式（P4）
- `apps/web/src/components/MessageBubble.tsx` / `MessageBubble.module.css`：导出 `fmtTime()`（正文 `HH:MM:SS`）与 `fmtHoverTime()`（悬停 `title` `MM-DD HH:MM:SS`，不含年份），`.time` 补充 `white-space: nowrap; font-variant-numeric: tabular-nums;`；非聊天气泡时间格式保持不动。

---

## 二、验收与同步

- 新增专项验收套件 [`scripts/accept-v1131-fixes.mjs`](../../scripts/accept-v1131-fixes.mjs) **16 项**（登记进 `scripts/lib/suites.mjs`），覆盖私聊去重、两轮前缀逐字节稳定、群聊 A→B 后手、带图/纯图、强迫发言、外部 `/round`、超 6 条重试回查、Gemini/Anthropic 相邻 `\n\n` 与元数据保护、纯表情头像与 `me` 同步、后端同源计数、旧段超 200 条按需拉取+翻页+`read=0` 游标保护、前端加载器/隔离护栏及气泡时间格式。
- 同步更新 `scripts/accept-provenance.mjs`（外部触发消息在 L1 严格出现 1 次且带 `【外部来源·外部】` + 末尾独立 `## 现在`）与 `scripts/accept-provider-gemini.mjs`（3 条相邻 user 保留 3 个 part 拼接为 `'一\n\n二\n\n三'`）。
- 全量验收：**150 套 / 4811 项全绿**，`accept-count` 0 漂、`check-promises` 新增 0、`check-closeout` 14/14。

---

## 三、升级提示

- 无数据库 schema 变更（维持 schema v14），可直接覆盖更新。
- 重启 `dist` 后按口令模式需在界面重新解锁 vault。
