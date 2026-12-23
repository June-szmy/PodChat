# CHANGELOG · v1.17.3

> 发布日期：2026-12-23 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知理
> 定位：#2 会话标题置顶 + #3 气泡悬停完整日期时间 / 纯表情补常驻时间 / 复制 Markdown 用 `displayedAt` + #6 抽签首槽避让
> 计划定稿：[`docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md`](../plans/20261223/PLAN-20261223-v1.17.N-optimization.md)（v3）· 评审：[`docs/reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md`](../reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md)

---

## 一句话

**静态段最前加 `## 当前会话`（群聊 / 私聊标题置顶、删 `## 说话约束` 旧标题从句、标题整份只出现一次、图例紧随标题行后）；普通气泡 / `kind='sticker'` / `stickerOnly` 三条渲染路径共用 `displayedAt` 的 `HH:MM:SS` 常驻时间与 `YYYY-MM-DD HH:MM:SS` 悬停浮层（纯表情两分支补常驻时间、`.time` 带 `tabIndex=0`），复制 Markdown 改用 `displayedAt`；自动抽人时上一轮最后一条真正交付的 hosted agent 发言者避开下一轮自动池首槽、候选池 / 权重 / 人数不变；新增 `accept-message-ux` 12 项 + `accept-last-speaker` 14 项，全量 159 套 / 4975 项。**

---

## 六月原话 / 开工确认

- 六月原话：「继续开发podchat，先整理现状写plan」「其他没问题，开工」（2026-12-23）。
- PLAN 2 轮群评审（猫猫 / 小嘎 / 小咪，3/3「能」、阻塞 0）；六月 2026-12-23 拍板并回「其他没问题，开工」：A1 / A2 / A3 / A5 / A6 按默认；**A4 改成聊天窗口里的文件卡右键不加删除**（FilesPanel 原有删除不动）；**A7 改成原路径不存在 / 不可读 / 变目录 / 越界时直接提示「原文件已删除」，不降级读发送时 blob 快照**。A1 的版本切法：v1.17.2 = #4 + #1；v1.17.3 = #2 + #3 + #6；v1.17.4 = #5（5a / 5b）。
- 本版做 #2 + #3 + #6；#5 文件卡归 v1.17.4，不在本版范围。
- 2 个实现子代理（v1173a-impl 批 1 = #2 + #3；v1173b-impl 批 2 = #6）改代码 + 新套件；根会话核 diff、重跑断言、build / 重启 / 全量终验与收尾；本批文档 by 知理。

---

## 一、逐项做法与边界

### 1. #2 会话标题置顶（`apps/server/src/core/context.ts`）

- **位置与文本**：`buildStatic()` 的 `identity` 段最前加 `## 当前会话` 块，再放原来的「你是「…」…」；`## 人设` 在其后。群聊：`## 当前会话\n群聊「标题」`；空标题群沿用旧代码的括号写法 `群聊「（无标题）」`；私聊：`一对一私聊（会话标题「标题」）`；空标题私聊不括标题：`一对一私聊`。标题仍按旧口径截到 24 字（`slice(0,24)+'…'`），不放开长度。
- **时间戳图例位置**：v1.17.2 的常量图例（`原文窗每行开头的 [YYYY-MM-DD HH:MM:SS] 是消息时间；agent 的 [开始 → 完成] 后者是回答完成时间。`）直接放在标题行下一行（`## 当前会话` → 标题 → 图例 → 空行 → `你是…`），仍属 `identity` 段。
- **删旧从句**：删除 `## 说话约束` 两个分支里的标题从句；群聊仍 `这是群聊，我（…）也在这个群里…`，私聊仍 `这是一对一私聊，对方是…`。整份 `staticText` 里标题只出现 1 次；标题不进 `## 现在` tail（同一 chat 连续两轮 tail 都不含标题）。
- **hash / 预算**：`segmentHashes.name='identity'` 现覆盖 `## 当前会话` + 标题 + 图例（v1.17.3 改标题后 identity 静态 hash 再变一次，之后同一 chat 稳定）；`skeletonChars` 仍只量 memory + rules（删标题从句后略降，仍 ≤ 1280）。
- **边界**：不改 `session` 段标题、不改 `chat.title` 数据、不改成员段 `/ 说话约束` 其他文字；`renderMessageText()` / 历史时间戳 / 原文窗预算口径均未改。`accept-provenance` 的旧标题断言改为新顶部句子 + 在 `## 人设` 之前（`startsWith('## 当前会话\n群聊「provenance」\n')`，仍 41 项）；`accept-message-time` 的 identity hash 校验改为 `startsWith('## 当前会话')`、图例在其后且头部只出现一次（仍 18 项）。
- **未验**：模型是否真的不再说「看不到标题」未在真实 provider 轮次观察；自动断言只验 `staticText` 的位置与唯一性。

### 2. #3 气泡悬停完整日期时间、纯表情补常驻时间、复制 Markdown 用 `displayedAt`

- **时间工具**（`apps/web/src/lib/messageTime.ts`）：新增纯函数 `fmtClock(ts)`（`HH:MM:SS`）与 `fmtFullTime(ts)`（`YYYY-MM-DD HH:MM:SS`，本地时区、年份 4 位零填充，复用 `fmtClock`）。`displayedAt(msg)` 口径不变：agent 优先 `completedAt`、缺省 / null 回落 `createdAt`；user 消息（即使带 `completedAt`）仍取 `createdAt`。
- **三条渲染路径统一**（`MessageBubble.tsx`）：普通气泡、`kind='sticker'`、`stickerOnly` 都渲染新导出组件 `HoverTime({ at, above? })`（只输出 `span.hoverTime`，`aria-hidden="true"`）与 `MessageTimeText({ msg })`（`span.time`：文本 `fmtClock(displayedAt(msg))`，`title` / `aria-label` 为 `fmtFullTime(displayedAt(msg))`，`tabIndex=0`）。两个纯表情分支补 `<div className={styles.footer}><MessageTimeText msg={msg} /></div>`，因此纯表情也有常驻 `HH:MM:SS` 与 hover 浮层。旧导出 `fmtTime` / `fmtHoverTime` 已删（全仓无引用），不留第二套无年份格式。
- **浮层布局与交互**（`MessageBubble.module.css`）：`.main` 加 `position: relative`；`.hoverTime` 绝对定位（`right:0`，默认 `top:0`）、默认 `opacity:0`、`pointer-events:none`、`z-index:2`，不占布局、不挡点击；`.row:hover .hoverTime, .row:focus-within .hoverTime` 显示（`opacity:1`）；`.row.mine .hoverTime` 仍贴右缘（`left:auto`）。浮层显示完整 `YYYY-MM-DD HH:MM:SS`，`title` / `aria-label` 同源；浮层 `aria-hidden="true"` 避免读屏重复朗读。
- **手测修正（2026-12-23，隔离 headless Chrome）**：第一轮手测发现自己短气泡键盘 focus 时浮层被 `max-width:100%` 压窄、文字溢出压到头像，且用户气泡 / 纯表情分支 `top:0` 会压在正文首行或表情图右上角。修正：去掉 `max-width:100%`；`HoverTime` 增可选 `above`，三条渲染路径传 `above={mine || !showName}`，为 true 时加 `.hoverTimeAbove`（`top:auto; bottom:calc(100% + 3px)`，贴在 `.main` 上缘之外 3px）；有昵称行的 agent 气泡仍走 `top:0` 昵称行右侧。复测：普通 agent 气泡 hover、自己短气泡 focus、自己带附件气泡 hover、`stickerOnly` / `kind='sticker'` hover、键盘 focus、390×844 触屏仿真常驻时间均通过，浮层文字完整且不再压头像 / 正文 / 表情图。
- **手测残余边界**：`above` 浮层贴 `.main` 上方 3px 后，该气泡滚到滚动容器最顶部（`.main` 顶距容器顶 < 22.8px）时会被 `overflow-y:auto` 部分或全部裁掉（贴顶时看不到浮层，滚下一点即可）；窄屏下 `above` 浮层可能压到上方日期线文字或工具卡摘要几像素。详见 `docs/KNOWN-ISSUES.md` 二·二十七。未测：真实 provider 轮次模型行为、真实触屏设备（仅 390×844 仿真）、live 跨午夜 `completedAt`（live 全为 NULL，0/1768）。
- **复制 Markdown**（`apps/web/src/lib/messageActions.ts`）：`toMarkdown(msg, senderName)` 的签名与格式（`YYYY-MM-DD HH:MM`）不变，时间源改为 `displayedAt(msg)`（agent 取完成时刻，其它取 `createdAt`）。
- **按天分组不动**：`MessageList` 仍按 `createdAt` / seq 分组与排序，不按 `displayedAt`；跨午夜夹具（`createdAt` 23:59:40、`completedAt` 次日 00:00:30）下 agent 答句仍在上一天组内，日期线不裂、不重复。
- **键盘 / 触屏口径**：`.time` 的 `tabIndex=0` 使键盘 Tab 可聚焦并触发 `:focus-within` 显示浮层（纯表情分支无气泡可聚焦）；触屏没有 hover，只读常驻 `HH:MM:SS`，完整日期在 `title` / `aria-label`。`HoverTime` 只输出浮层 span，不参与布局。
- **边界**：不改灯箱、超时 / 错误 / pass 行、行动作表；真实浮层与昵称行 / 模型标签 / 短气泡 / 附件按钮的重叠、背景对比度、自己气泡靠右位置与纯表情 hover / focus 观感未自动验证（自动套件只验 SSR HTML / CSS 声明；真实浮层已做隔离 headless Chrome 手测，见上）。`accept-v1131-fixes` P4 按新口径改（`fmtClock` / `fmtFullTime`、旧 `fmtHoverTime` 不再存在、agent `completedAt` 夹具验 `toMarkdown` 用 `displayedAt`；仍 16 项）；其 `stickerOnly` 源码切片窗口 `+900 → +1600`（新增 footer / 浮层后原窗口截不到分支末尾，判据句未变）。

### 3. #6 抽签首槽避让（`strategy.ts` / `orchestrator.ts` / `repo.ts` / `types.ts`）

- **根因更正（PLAN §1.6）**：不是「抽选状态没有跨轮持久化 / 每轮独立随机 / 上一轮最后发言者对新一轮不可见」。同一轮内 `RoundState` 一直记着 `spokenThisRound / deliveredThisRound / attemptedThisRound` 并传给下一子轮；跨轮证据在 DB 消息里。真因是 `cap=2` 时上一子轮双方 `delivered=1` 仍允许再选，`pool_size=4` 把仅有的 2 个 hosted 成员都补进池，二人在同一 `delivered` 桶内随机排序，上一子轮末位可以排到下一子轮第一位（2026-12-23 狐狐月月 seq 28-32 现场）。
- **lastSpeaker 定义**：最近一条真正发出去的 hosted agent 可见消息的发送者。新增只读 helper `repo.lastDeliveredSpeakerId(chatId)`：按 `chat_id` 的 `seq DESC` 取第一条 `sender_kind='agent'`、`agents.kind='hosted'`、`deleted=0`、`status='done'` 且通过 `isDeliveredMessage()`（text 正文非空或 sticker / file / image）的消息，取第一条的 `sender_id`；无则 `undefined`。自然忽略 user / external / pass / tool_result / system_note / queued / streaming / error / aborted / 撤回 / 空正文；尾部 gate-pass 仍返回更早的交付者；空会话 `undefined`；**不做 session 过滤（按 chat 全历史跨 session）**。复用既有 `isDeliveredMessage()`，`brakes.ts` 未动。
- **调用点（三处同一口径）**：`startRoundFromMessage()`、`previewRound()`、`runRound()` 自动接力（每个子轮）都按当时 DB 重取 `lastDeliveredSpeakerId(chat.id)` 并传 `pickSpeakers({ ..., lastSpeakerId })`；preview 仍只是预览（不写库、不缓存），preview 到实发之间新增交付消息时 actual 用新的 lastSpeaker；`startRoundFromMessage` 写 `PickMeta` 时按需带 `lastSpeakerId` / `lastSpeakerFallback`。
- **只改自动池首槽**：`pickSpeakers` 新增可选入参 `lastSpeakerId`（不传 = 旧行为，结果对象连键都不出现）。仅当 `head.length===0 && want>0 && lastSpeakerId` 在 `eligible` 中时：`firstPool = eligible` 去掉 lastSpeaker，首槽用 `bucketSampleByCount(firstPool, 1, deliveredOf, rng)`；把它从 `restPool`（保留 lastSpeaker）移除后，再用 `bucketSampleByCount(restPool, want-1, ...)` 补齐。候选池构造（once / merge / LRU / cooling / cap / 窗口）、`pool` / `poolIds` / `eligible` / 权重 / `want` 都不变、不减员；lastSpeaker 仍可在本轮后续槽出现。
- **旧逻辑保持**：`head.length>0`（显式 @ / plus）走旧逻辑，点名排前优先于避让；`lastSpeaker` 不在 `eligible`（权重 0 / cooling / cap / attempted / 窗口未入池 / `noPool`）完全走旧逻辑，不给后门、不标 fallback；`eligible` 仍空返 `empty_pool`；唯一合格候选就是 lastSpeaker（`firstPool` 空）时回退旧逻辑抽它并标 `lastSpeakerFallback=true`（单 hosted 不空转）；纯函数不传 `lastSpeakerId` 时旧输入 / seed / 结果逐项不变。
- **留痕字段**：`PickResult`、`PickMeta`（`types.ts`）与 `pick_json` 增加可选 `lastSpeakerId`（调用方传了且走 base 含 exclusive / mention 早退分支时回显，表示本轮参考过谁）与 `lastSpeakerFallback`（只在回退时为 `true`）；不传 / 无历史时不出现，JSON 无需 schema 迁移（仍 v15）。`auto-continue` 子轮 pick 仍不落 `pick_json`（既有设计）：`pick_json` 只挂初始触发消息，记录初始轮的 `lastSpeakerId` / 回退时的 `lastSpeakerFallback`。
- **代价 / 边界**：每次 pick / preview 多一次只读 SQL（按 `idx_messages_chat_seq` 扫该 chat 的 done hosted 消息并逐条 `isDeliveredMessage`，无缓存）；`previewRound` 不写库；不改 `RoundState` / DB schema；不改 `pool_window` 原始口径；不引入最近 N 位惩罚 / 空闲权重。

### 4. 验收与测试配套

- 新增 `scripts/accept-message-ux.mjs` **12 项**（已登记 `scripts/lib/suites.mjs`、`tsx: true`）：时间纯函数、`displayedAt`、SSR 真渲染三条路径 `.time` / `.hoverTime`、组件与 CSS 粗回归、按天分组跨午夜回归、`assemble` 的标题置顶 / 唯一性 / 私聊与空标题 / 24 字截断、`identity` hash 覆盖顶部标题与图例、`skeletonChars` ≤ 1280 与 tail 不重复。
- 新增 `scripts/accept-last-speaker.mjs` **14 项**（已登记 `scripts/lib/suites.mjs`）：旧行为逐项不变、once / merge / 现场 2 hosted cap=2 首槽非 lastSpeaker 且人数不减、`want=1`、唯一候选回退、权重 0 / cooling / cap / attempted / noPool 不开后门、显式 @ / plus 旧逻辑、复现实测坑的 2 hosted fixture、真实 DB helper、preview→实发窗口重取、隔离 DB 自动接力集成与 `pick_json` 回读。
- 既有断言只改判据或窗口、不降项数：`accept-provenance`（标题顶部新口径，41 项）、`accept-v1131-fixes`（P4 时间新口径 + `stickerOnly` 源码窗口，16 项）、`accept-message-time`（identity hash 新口径，18 项）；其余未改。

---

## 二、验收与实测

- **基线**：发版前 v1.17.2 / schema v15 / **157 套 / 4949 项**全绿。
- **批 1（#2 + #3）**：`accept-message-ux` 先红 **2/12**（只用例、生产源码未改；通过的是 `#2` / `#8` 旧行为护栏，失败 10 项：`fmtClock` 缺失、普通气泡仍取 `createdAt`、无 hover 浮层、纯表情无时间、无 `HoverTime` / `MessageTimeText` 导出、`staticText` 无 `## 当前会话`、标题仍在 `rules` 段、identity hash 不含顶部标题；日志 `tmp/v1173a-red.log`）→ 后绿 **12/12**（`tmp/v1173a-green.log`）；相关回归 19 套 892 项全绿；`npm run typecheck` 0 错。
- **批 2（#6）**：`accept-last-speaker` 先红 **5/14**（`#1/#7/#8/#9/#10` 是护栏 / 旧行为断言先绿，`#2/#3/#4/#5/#6/#11/#12/#13/#14` 共 9 项 NG；日志 `tmp/v1173b-red.log`）→ 后绿 **14/14**（复跑仍 14/14，exit 0，`tmp/v1173b-green1.log`）；必跑 7 套 + 追加 9 套共 16 套 472 项全绿；`npm run typecheck` 0 错。
- **全量**：**159 套 / 4975 项全绿**（157 套 / 4949 项 + 新增 2 套 26 项；手测修正后全量复验 450.8s，账本与 `node scripts/accept-count.mjs --write` 对账；首次全量 157/159 卡在 `CONFIG.md` 行号漂移，重生成后 `accept-config-doc` 10/10、`accept-proxy` 30/30 绿并复验）。
- **服务**：根会话已把版本 bump 到 `1.17.3`（`apps/server/src/version.ts` / `package.json` / `package-lock.json` 顶层两处）并 build、重启 dist；手测修正后再次 build + 重启，`/api/health` = `version 1.17.3 / schema 15`，pid `95524`，vault 已解锁。
- **实现批边界**：两个实现子代理批内均未 build / 未重启 / 未跑全量 / 未写 live 库 / 未做浏览器手测（按施工单禁令）。全量终验、dist 重启、`/api/health` 与手测由根会话做。手测做了（隔离 headless Chrome，只读）：普通 agent 气泡 hover、自己短气泡键盘 focus、自己带附件气泡 hover、`stickerOnly` / `kind='sticker'` hover、390×844 触屏仿真常驻时间；首轮发现的浮层问题已修并复测，见上。未做：真实 provider 顶部标题轮次、真实触屏设备、live 跨午夜答句（live `completedAt` 全 NULL）。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接开；无新增路由、无错误码变化。本版只改 prompt 静态段、web 气泡时间 / 复制 Markdown、服务端抽签首槽与只读 DB helper；`created_at` / `completed_at` 数据口径、持久化、按天分组、摘要 / 导出 / 冷却 / 成本账本均未改。
- **hash 再变一次**：`## 当前会话` 置顶后 `segmentHashes.name='identity'` 再变一次，升级后同一 chat 首次请求重新预热 prompt cache，之后稳定；`skeletonChars` 仍只量 memory + rules，删标题从句后略降。
- **旧导出删除**：`MessageBubble.tsx` 的 `fmtTime` / `fmtHoverTime` 不再导出；悬停 `title` 从无年份 `MM-DD HH:MM:SS` 改为完整 `YYYY-MM-DD HH:MM:SS`。
- **抽签字段只增**：`PickResult` / `PickMeta` / `pick_json` 的 `lastSpeakerId` / `lastSpeakerFallback` 为可选字段；不传 `lastSpeakerId` 的旧调用与纯函数验收保持原结果；auto-continue 子轮 pick 仍不写 `pick_json`。
- **发布**：**待发布 —— 未打包、未发版**（六月点头后再打包签名并发布 GitHub release，只挂 zip）。v1.17.2 也未打包；`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 / v1.17.1 / v1.17.2 / v1.17.3 合并待六月点头。
