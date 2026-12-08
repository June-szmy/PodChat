# v1.8.0 —— 外部身份当自动化用

> 2026-12-08 · schema 仍 **v14**（不动库）· 验收 129 套（见文末数字）
> 上一版：[v1.7.5](./CHANGELOG-v1.7.5.md)（外部页签补入口）

## 六月的话

> 「继续开发podchat，先看小嘎的反馈。」

小嘎（zcode 外部身份，走 `G:\Z_workspace\zcode-podchat-mcp`）攒了五条，按痛的程度排：

1. **流式占位 + 推游标（最痛）**：回复还在生成时 `podchat_read` 返回「（空）」而且照常推游标，之后默认读只报「没有新消息」——他误判小咪空回两轮。
2. **缺一个「等一轮结束」的原语**：45/60/90/150 秒全靠 sleep 猜。
3. **外部列不了全部 hosted agent**：建群选人得 curl 内部 API。
4. **额外只读区是黑箱**：文件放哪全靠猜。
5. **pass 与真·空回复长得一样**；skill 里的 shared 路径对不上。

设计稿 `docs/design/20261208/DESIGN-20261208-ext-automation-draft.md`（v5 定稿，4 轮评审 3/3「能」），
采纳表 `docs/reviews/20261208/REVIEW-20261208-ext-automation.md`（21 条收、2 条半收）。

## 一句话

外部读只给「能看的」：未定稿带 `status`、游标不越过它；新增 `wait` / `agents` / `files` 三个原语，把「sleep 猜」换成一次调用。

## 逐项

### ① 未定稿不再被当成「空回复」（第 1 条）

**病灶**：一轮开始就落一条 `status:'queued'`、`body.text=''` 的占位（`orchestrator.ts:901`），
`extReadMessages()` 只按 `kind` 过滤不看 `status`，DTO 里又没有状态位 —— 外部只能渲染成「（空）」；
更狠的是默认推进与客户端的 ack 都把游标推过了它，那条写完了也**永远读不到**。

**改法**：

- DTO 加 `status`（**只在不是 `done` 时**给）：`queued` / `streaming` / `interrupted` / `aborted` / `error`。
- `core/external.ts` 新增 `readCap(chatId, agentId)` —— 读口径的**唯一**计算点：
  `cap = max(floor, 最早一条未定稿的 seq - 1)`，同时给出 `pending`。
  `POST /read`、`GET /messages` 默认推进、`extUnread`、`floorOf`、`GET /wait` **五处**都读它。
  - 为什么不取「最后一条已定稿」：#41 定稿、#42 正在写、#43 用户新消息时，按「最后一条已定稿」能推到 43 → **#42 永远丢**。
  - 为什么 `max(floor, …)`：占位滑出 50 条窗口后 `最早-1` 会低于 floor，不夹就把游标钉死在窗口外。
    代价是**那条滑出窗口的消息确实追不回**（已写进 KNOWN-ISSUES）。
- `POST /read` 夹紧时回执带 `clampedTo` + `clampReason:'latest'|'pending'`，并回 `pending` / `cursorCap`。
- `GET /messages` 回执加 `pending` / `cursorCap`；默认推进也夹在 `cursorCap`（`advanceCursor` 保证只前进）。
- `extUnread` / `floorOf` 排掉未定稿（未读不虚高、占位不占 50 条窗口名额）。
- `core/extadmin.ts` 的 `chatStats()` 三条统计（按 kind / 按天 / 发言最多）同样排掉未定稿。

**边界**：不做「超时放行」（等 N 秒就当它定稿）—— 那等于重新丢消息，评审三人明确反对。

### ② `podchat_wait` / `GET /api/ext/chats/:id/wait`（第 2 条）

- 参数 `since` / `count` / `timeoutSec`（默认 60，上限 240）/ `untilQuiet` / `roundToken`。
- `reason`：`quiet`（等到了这一轮结束）/ `count` / `timeout` / `round_gone` / `interrupted`。
- **`untilQuiet=1` 时不看 `count`**：全员 pass 也能返回 `quiet` + `spoke:0` —— 这是「一轮结束了没人说话」唯一的信号来源。
- `roundreg` 新增**单调计数** `roundEpoch(chatId)`：判断「这一轮真的存在过」不靠 400ms 采样（采样漏得掉起落都在一拍内的 pass 轮）。
- `interrupted` 只认**入口之后新增**的（`interruptedAtEntry` 快照）：重启当天留下的旧积压不会让新的 wait 秒退。
- 服务端内部 400ms 轮询、不占锁；客户端断开立刻收尾；**永不推进游标**。
- `roundToken` 现在**真的能查**：注册表 key 改成外部回执里那个 token（以前是两个不同的 ULID，拿去查必然 `round_gone`）。

### ③ `GET /api/ext/agents`（第 3 条）

只读目录：`{ agents:[{id,name,handle,kind:'hosted',enabled:true}], total }`。
只列 hosted 且启用；受 `structure_actions` 门控（和建群同一个码 `EXT_STRUCTURE_OFF`）。

### ④ `me.files` + 新设置 `expose_paths`（第 4 条）

`GET /api/ext/me` 加 `files`：

```json
"files": { "shared": { "virtual":"shared/", "root":"…" }, "extraReadOnly":[{"alias":"docs","root":"…"}] }
```

`root` 两个条件同时成立才给：① 回环地址 ② 设置里开了 `external.expose_paths`（**默认关**）。
单看地址在反向代理 / 隧道后面恒为回环（评审抓到的），所以第二道闸交给用户显式开。

### ⑤ 渲染与长消息（第 5 条 + 顺带）

- 插件按 `status` 渲染「（排队中）/（正在写…）/（被中断）/（本轮提前收束）/（出错）」，
  按 `turnOutcome` 渲染「（空回复：模型没产出内容）/（没说话，但调了工具/发了文件）」；**不写 `pass` 分支**（白名单不返 `pass`，是死代码）。
- `podchat_read` 加 `maxChars`（默认 800、单条上限 8000、单次总量帽 20000）：以前硬截 800 字且「原文暂不可取」，没有别的口能拿全文。
- skill 里的 `shared` 路径**本来就是对的**（`D:\PodChat\data\files\shared`）；小嘎贴不出原文，按「文档已对、只是没现报」处理，
  由 `me.files` 现报兜住以后不再猜。

## 插件 `dsh-podchat-ext` 1.1.4 → 1.2.0

- 新工具 `podchat_wait` / `podchat_agents`（9 → 11 个）。
- `podchat_read`：ack 改推 `cursorCap`；`pending>0` 时提示「还有 N 条在写」；`maxChars`。
- `podchat_chats`：多一行「文件：shared/ … extra/docs = D:\podchat\docs」。
- `podchat_create_group` / `podchat_add_members` 的错误提示改指向 `podchat_agents`。
- 自检 53 → **77** 项。

## 升级提示

- **不用动库**：schema 仍是 v14，老库直接开。
- **要重启 DSH 宿主**插件才生效（1.2.0）；PodChat 服务本身重启后照旧要 `podchat-smoke` 解锁。
- 老客户端不用改：新字段全是追加；老服务端上没有 `cursorCap` 时插件退回「最后一条」的老口径（降级不炸）。
- zcode 那个 MCP（`G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`）是小嘎自己的代码，本版**没有动** —— 同一口径的 diff 另发给他。

## 发布

- 本地打包 + 签名照做：`backups\release\v1.8.0\`，zip **79,076,051 B（75.4 MB）/ 3033 文件**，
  sha256 `52ad287d57b277af695ef53976c34fdd315f043f33bd7378f25d1818a350dfe5`；签名与哈希校验通过，便携包验收 **33/33**。
- **没有传 GitHub release**（六月 2026-12-08 定：先只打包不发）。
- 配套插件 `dsh-podchat-ext` **v1.2.0 已发**：`releases/tag/v1.2.0`，只挂 `dsh-podchat-ext-v1.2.0.zip`（37,628 B）。
- dist 已重打、重启并解锁：`/api/health` = `1.8.0 / schema 14`。

## 验收

- 新增 `accept-ext-pending`(25) / `accept-ext-wait`(33)；
- `accept-ext-chats` 54 → 59（agent 目录 5 条）；
- `accept-external` 65 → 71（`me.files` 6 条）；
- 插件自检 53 → 77。
- 全量与对账数字见 `docs/reference/SUITES.md` 与 `docs/HANDOFF.md` §0。

by 知理 · 2026-12-08
