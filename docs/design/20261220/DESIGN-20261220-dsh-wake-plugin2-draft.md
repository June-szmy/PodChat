# DESIGN：v1.18.0 PodChat 喊一下就在 DSH 起会话（插件 2.0，原 R5）

> 基线：**v1.17.7 / schema v15 / 161 套 5035 项全绿、对账 0**（2026-12-28 实测）；`dsh-podchat-ext` 现版本 **1.2.0**（11 工具、53 项 selftest）
> 状态：**定稿 v5.1（2026-12-29 六月拍板并授权开工）**（A5 专题与定稿评审群 `01MAYMA2A2P3JGV3QHJ3HCD27K`，3 轮评审小克/小白/小嘎全员答「能」、阻塞项 0，评审记录 → [`REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md`](../../reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md)；六月 2026-12-29 最终拍板：「外部↔外部互 `@` 做出来默认关，自 `@` 关闭，其他先按默认吧」；承接 2026-12-20 v3 基线评审 [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)）
> 六月原话（2026-12-08 拍板）：「已定：会话粒度 = 一对一常驻绑定（新消息走 `followup` 进同一段，不照 hub 的每次新建/结束归档）；通道先长轮询跑通再换 webhook，不走 WS；落地前先拉几个 agent 一起讨论怎么实现，再出 DESIGN 草案 + 评审。」→ **2026-12-20 12:52 A1/A5 拍板**：与 `web_fetch`/记忆切词互换顺延至 `v1.18.0`；日后有必要让其他 agent `@` 也触发，先做完前面版本，开工前再单独讨论一轮。
> by 知鱼 · 生成于 2026-12-20 04:24 · 更新于 2026-12-28（v5 第 2 轮评审阻塞项清零与细节收口）

---

## 0. 一句话

PodChat 侧零 schema 变更（维持 schema v15）新增事件驱动跨群聚合长轮询 `GET /api/ext/events/wait`（先挂监听再初扫、必传 `cursors`、并发上限 8、独立日写限 `external.msg_per_day`、统一 `ownProse` 引用剥离、基于 SQLite 的说话人段防回声与有锚点跨轮开轮硬闸），配合 `dsh-podchat-ext 2.0` 的 `ctx.agents` 一对一常驻绑定状态机、单实例锁、2s 去抖、唤醒回合防拉轮约束、`OUTBOUND_CHAT_TOOLS` 统一防双发出口与两阶段 `pendingIntent` 崩溃恢复，在默认全关白名单下支持人类 `@` 与可控的托管 agent `@` 唤醒。

### 0.1 本版 v5 核心修订点

1. **阻塞项 B1 双层防拉轮与有锚点跨轮硬闸**：插件侧在唤醒回合针对绑定群调用 `podchat_say` 强制覆写 `trigger = 'none'`，并直接拦截绑定群 `podchat_round`；服务端新增 `countExternalRoundsSinceUser(chatId, sessionId, upToSeq, cap = 64)`，在 `POST /api/ext/chats/:id/messages`（`trigger === 'round'` 分支）与 `POST /api/ext/chats/:id/round` 入口仅当 `hasUserAnchor === true && externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)` 时降级 `'none'`（正常落库返 `downgraded: true`）或返 `429 EXT_ROUND_LIMIT`，无人类锚点的新建外部评审群与常规 5 轮评审零误伤；同步保持 A5 托管 agent `@` 独立二级开关（`wake.agentMention.*`、`maxAgentHops` 默认 `1`）、`ownProse` 引用剥离与 `countAgentHopsSinceUser` 出队口硬闸。
2. **阻塞项 B2 `podchat_say` 严格 at-most-once 记账口径**：明确**仅 4xx（服务端明确拒收未落库）或请求发出前/连接被拒（如 `ECONNREFUSED`）**视为明确未落库才清账允许走 `pendingIntent` 兜底；**2xx、5xx、请求超时与连接中断（`ECONNRESET`/`ETIMEDOUT`/`AbortError`）一律视为已落库或结果未知**，维持 `spokeInTurn = true` 严防 5xx 实际已落库后的兜底双发；唤醒器兜底路径复用同一确定性 `clientMsgId` 保证重试与崩溃恢复幂等。
3. **阻塞项 B3 全量 11 工具盘点与 `OUTBOUND_CHAT_TOOLS` 统一清单**：盘点 `dsh-podchat-ext 1.2.0` 全部 11 工具，确认向群写消息出口当前仅 `podchat_say`（`podchat_round` 仅开轮不发消息，且唤醒回合针对绑定群拦截）；抽出统一常量 `OUTBOUND_CHAT_TOOLS = ['podchat_say']`，供方案 X（`hybrid`）`spokeInTurn` 账本与确定性 `clientMsgId` 注入、以及方案 Z（`single-writer`）`agentCtx.tools.restrict({ deny: OUTBOUND_CHAT_TOOLS })` 共享。
4. **细节收口与实态对齐**：`external.mention_passthrough` 保持原控件、字段名与 API 兼容不变（确保 `accept-external.mjs:327` 零破坏），并在 `ExternalTab.tsx` 对应项旁补充「当前预留，暂未生效」、`core/external.ts` 标注 `@reserved`；修正 §3.2.2 事件路由条件为 `session?.id === binding.dshSessionId && event.seq > baselineSeq && turnGen === currentTurnGen`；维持 schema v15、`core/atomic-store.ts`、`data/ext-msg-quota.json`、`tryEnterExtWait`、显式 `notifyExtMessageFinalized(msgId)` 与 `ctx.agents` 常驻绑定状态机。
5. **四批分步实施与全量可执行验收对齐**：保持 B1（服务端地基）→ B2（服务端 A5 与 `/events/wait`）→ B3（`dsh-podchat-ext 2.0` 主链路 + 一次人工重启 DSH 宿主窗口）→ B4（实机联调与单群灰度开闸）；服务端验收扩至 **28 项**（`scripts/accept-ext-events-wait.mjs`），插件 selftest 扩至 **79 项**（原 53 + 新增 26 条）。

### 0.2 关键决定速查（D1~D10）

| # | 主题 | 默认决定 | 关键边界与依据 |
|---|---|---|---|
| D1 | 会话粒度与归档 | 一对一常驻绑定（1 PodChat `chatId` ↔ 1 DSH `SessionId('podchat-ext:' + chatId + '.g' + generation)`）；每次 `followup` 前查 `workspaceRegistry.archivedSessionIds`（并兜底捕获 `turn/end blocked`），遇已归档**不自动 `unarchive`**，直接 `generation + 1` 新建替换绑定并附注说明 | 承接六月 2026-12-08 拍板；避免强行解档破坏用户主动归档意图 |
| D2 | 通信通道与游标 | 新增跨群聚合长轮询 `GET /api/ext/events/wait`（必传 `cursors`、`cursors=init` 冷启动、绝不读写服务端 `cursors` 表；先挂监听再初扫去重合并）；单群 `/api/ext/chats/:id/wait` 同步事件化淘汰 150ms 轮询，但**保持全量消息语义不做唤醒过滤** | 1 条连接听全部白名单群，淘汰 SQLite 轮询且不影响既有 `podchat_wait` 语义 |
| D3 | Schema 与库外持久态 | 维持 **schema v15** 不变；PodChat 侧抽公用 `core/atomic-store.ts`，`external.msg_per_day` 独立落盘 `data/ext-msg-quota.json`（不混 `.ext-staging/quota.json`）；插件侧 `wake-state.json`（单写者串行队列）与 `.wake.lock`（含 `{ pid, token, startedAt, heartbeatAt }`）落盘 `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'podchat-ext')`（支持 `config.dataDir` 覆盖） | 零数据库迁移风险；状态与锁隔离在独立目录并带崩溃恢复 |
| D4 | A5 触发方向、引用剥离与防回声 | 人类 `@` 由 `wake.enabled`（默认 `false`）+ `wake.allowChats`（默认 `[]`）控制；托管 agent `@` 由独立二级开关 `wake.agentMention.enabled`（默认 `false`）+ `wake.agentMention.allowChats`（默认 `[]`，独立于 `wake.allowChats`）+ `wake.agentMention.maxAgentHops`（默认 **`1`**，范围 `1..3`）控制；**外部↔外部互 `@` 做出来默认关**（双闸：服务端 `external.allow_ext_to_ext_wake = false` + 插件 `wake.agentMention.allowExternal = false`，双开后仍受全部 `hasUserAnchor` / `chatSafeMode` / `hops <= 3` / 60s 频率闸约束）；**自 `@` 永久关闭（不给开关）**；`toExtMessageDto` 复用 `core/strategy.ts:59` 的 `ownProse` 剥引用；服务端 `countAgentHopsSinceUser` 按说话人段计跳并在 `/events/wait` 出队口硬闸截断；**双层防拉轮**：插件侧唤醒回合强制覆写绑定群 `podchat_say.trigger = 'none'` 并拦截绑定群 `podchat_round`，服务端新增 `countExternalRoundsSinceUser` 仅当 `hasUserAnchor === true && externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)` 时将 `POST /messages(trigger:'round')` 降级 `'none'`（正常落库返 `downgraded: true`）、`/round` 返 `429 EXT_ROUND_LIMIT`，无人类锚点的新建评审群完全不拦截 | 六月 2026-12-29 拍板 + 三方评审共识：单点剥引用防假唤醒、说话人段计数防文件卡误伤、外部互 `@` 双闸默认关且共用全套防回声硬闸、自 `@` 永久关闭 |
| D5 | 服务端并发上限、租约与日写限 | `core/ext-presence.ts` 扩展原子准入 `tryEnterExtWait(agentId, waitToken, MAX_CONCURRENT_WAITS = 8)`，`/wait` 与 `/events/wait` 共用 `activeWaits`（超限 `429 EXT_TOO_MANY_WAITS`）；维持 `ONLINE_LEASE_MS = 35_000` 短租约，长轮询（`timeoutSec=55`）每 20s 并发 `/heartbeat` 续租，NAT 半开 36s 必下线；`external.msg_per_day`（默认 `500`，范围 `10..5000`，`ExternalTab.tsx` 同步暴露）独立落 `data/ext-msg-quota.json`，幂等命中先于扣额 | 即使插件本地状态被删改，服务端仍有并发连接与单日写限硬防线 |
| D6 | DSH 回复出口与防双发 | 抽出统一常量 `OUTBOUND_CHAT_TOOLS = ['podchat_say']` 供方案 X 与方案 Z 共用；默认 `wake.replyOutlet = 'hybrid'`（**方案 X 收紧版**）：唤醒回合针对绑定群调用 `podchat_say` 时强制覆写 `trigger = 'none'` 并自动注入确定性 `clientMsgId = ${intent.clientMsgId}-t${callSeq}`，针对绑定群调用 `podchat_round` 直接拦截返回提示；按 `(chatId, turnGen)` 记账 `spokeInTurn`——**仅 4xx（服务端明确拒收未落库）或请求发出前/连接被拒（如 `ECONNREFUSED`）清账允许兜底**，**2xx、5xx、请求超时与连接中断（`ECONNRESET`/`ETIMEDOUT`/`AbortError`）一律视为已落库或结果未知，维持 `spokeInTurn = true`**（严格 at-most-once）；回合正常结束若 `spokeInTurn === true` **整条丢弃 `assistant/message`（不做旁白启发式猜测）**，仅未 spoke 且正常结束且非空非静默标记时走 `pendingIntent(status='reply_ready', replyText)` 兜底回写（携带同一确定性 `clientMsgId`、恒 `trigger:'none'`）；预留 `wake.replyOutlet = 'single-writer'`（**方案 Z**）经 `agentCtx.tools.restrict({ deny: OUTBOUND_CHAT_TOOLS })` 降级 | 兼顾多工具自主发消息与纯文本直出，堵死 5xx 误清账双发、唤醒回合拉轮与新增出站工具遗漏 |
| D7 | DSH `ctx.agents` 常驻绑定状态机 | 动态 `import()` 宿主包 + `ctx.inject(['agents', 'agentDefaultModel'])` + `ctx.get?.(name)`；绑定字段 `{ chatId, dshSessionId, presetId, generation, baselineSeq, status, consecutiveErrors, updatedAt }`，状态 `unbound \| creating \| idle \| running \| draining \| invalid_preset \| conflict \| circuit_open`；`wake.dsh.agentPreset` 默认空字符串=显式禁用（启动 `agentPresets.resolve(pid)` 校验，缺失标 `invalid_preset` 告警；换 preset 自动新建替换）；`create` 必传 `meta.agentPreset` 且 `setup` 内 `agentPresets.mount`；续聊先查归档 → `agents.get` 领养（仅 `idle` 才用，冲突不抢占/不 dispose 别人句柄，退避 ≤3 标 `conflict`）→ `agents.resume`；`createUserMessage` 用 `source: { kind: 'podchat-ext', form: 'wake', summary }`（严禁 `kind:'plugin'`）；先订阅 `session/event` 再 `followup`，按 `(session?.id === binding.dshSessionId, event.seq > baselineSeq, turnGen === currentTurnGen)` 过滤并忽略非 `podchat-ext` 外来回合；`Promise.race([whenIdle(), timeout(turnTimeoutSec=180)])` 超时 `dispose('timeout')` 入 `draining` 隔离迟到事件；连错 3 次 `circuit_open`；热重载经 `ctx.effect` + `process.once('exit')` 按 `token` 释放锁与资源 | 完整对齐 DSH 宿主实测 API 契约，避免抢占会话、错收外来事件与热重载句柄泄漏 |
| D8 | PodChat `ext-events.ts` 显式定稿通知 | 显式 `notifyExtMessageFinalized(msgId)`（内部重查最终 DB 行、按 `msgId` 幂等去重、排除 `deleted=1` / 非 `EXT_READ_KINDS` / `placeholder:true`），覆盖：用户消息、外部消息（幂等重放不发）、托管终态（必须在 `turn.ts` `changeMessageKind('pass')` **之后**；早退无 key 在 `updateMessageBody` **之后**）、工具文件卡与长回复兜底卡、重试/续写（新 seq 走常规终态；原地编辑同 seq 不重唤醒）；`/events/wait` 出队构 DTO 前复查 `deleted===0`；`notifyExtChatClosed(chatId, 'deleted' \| 'archived')` 与非成员群触发 `removedChats` | 显式定稿出口比监听底层 DB 更新更可控，精确规避 `[pass]` 误推与早退空内容 |
| D9 | `external.mention_passthrough` 处置 | 实测 `ExternalTab.tsx:293-296` 原语义为「别人 `@外部` 时其他托管 agent 闭嘴或照常抽签」（且 `accept-external.mjs:327` 锁定控件），与 A5 语义不同；本版保持原控件、字段名与 API 兼容不变，仅在 `ExternalTab.tsx` 对应项旁补充一行「当前预留，暂未生效」并在 `core/external.ts` 注释标明 `@reserved`（拍板选项见 P5） | 防止旧开关语义污染或破坏既有验收断言，同时消除“僵尸开关”误导 |
| D10 | 四批落地顺序 | B1 服务端地基 → B2 服务端 A5 与 `/events/wait` → B3 `dsh-podchat-ext 2.0` 插件主链路（默认全关，部署需一次六月人工重启 DSH 宿主窗口）→ B4 实机联调与 A5 灰度开闸（不改代码，单群按需开启） | 分层验收、每批独立可回滚，先人类 `@` 稳定再单群按需开 A5 |

---

## 1. 目标 / 非目标

- **目标**：
  1. PodChat 服务端在维持 **schema v15** 的前提下，提供事件驱动跨群聚合长轮询 `GET /api/ext/events/wait`、单 agent 并发 wait 限额（8）、独立落盘日写限兜底（`external.msg_per_day`，默认 500）、`ownProse` 统一引用剥离、基于 SQLite 说话人段的 A5 防回声计数与出队口硬闸、有锚点跨轮开轮硬闸（`SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6`），并同步将单群 `/api/ext/chats/:id/wait` 切为事件驱动淘汰 150ms 轮询。
  2. `dsh-podchat-ext 2.0` 基于 DSH 宿主 `ctx.agents` 提供默认全关白名单下的人类 `@` 与可控托管 agent `@` 自动唤醒、一对一常驻绑定状态机、单实例锁、2s 去抖、唤醒回合防拉轮约束、`OUTBOUND_CHAT_TOOLS` 统一严格 at-most-once 防双发出口（含方案 Z 降级口）与两阶段 `pendingIntent` 崩溃幂等恢复。
- **非目标**：
  - 永久关闭自 `@` 自动唤醒（不提供开关）；外部↔外部互 `@` 仅在服务端 `external.allow_ext_to_ext_wake` 与插件 `wake.agentMention.allowExternal` 双开时可用（默认全关），且强制共用全部防回声硬闸。
  - 本版不做 `allowReplyWake` / `repliesToMe`、不做 webhook（仅保留二期契约）、不做 WS。
  - 本版保持 `external.mention_passthrough` 的既有控件、字段名与 API 兼容不变（仅补 UI 预留说明与 `@reserved` 注释，不改变运行行为），不改动 `orchestrator.ts` 在线 `@` 提示文案。
  - 本版不升级数据库 schema（维持 schema v15）。

---

## 2. 现状与约束（2026-12-28 实测源码位置）

### 2.1 PodChat 服务端现状

1. **外部通道现有限流、轮询与 DTO（`apps/server/src/api/ext.ts`）**：
   - `api/ext.ts:92-116` 定义 `READ_PER_MIN = 120`、`WRITE_PER_MIN = 20`、`ADMIN_PER_5MIN = 30`，目前无并发 wait 上限、无单日写限。
   - `api/ext.ts:184-237` 的 `toExtMessageDto` 直接基于原始文本计算 `mentions` / `mentionsMe`，尚未调用 `ownProse` 剥离代码块与 `> ` 引用块。
   - `api/ext.ts:662-974` 为 `POST /api/ext/chats/:id/messages` 写入链路，已有 `findDedupedExternalMessage`（200 条窗内按 `clientMsgId` 幂等回放）与 `triggerGate`（冷却 + 5min 配额）；无人类消息的新建群内允许外部主动 `trigger: 'round'`（且既有 `accept-external` / `accept-ext-chats` 依赖该行为）。
   - `api/ext.ts:1860-2001` 的 `GET /api/ext/chats/:id/wait` 内部仍以 150ms 间隔轮询 SQLite。
2. **在线租约与原子写前置资产**：
   - `apps/server/src/core/ext-presence.ts`（v1.16.0 已落地）已实现 `ONLINE_LEASE_MS = 35_000` 短租约与 `activeWaits` 登记，需扩展原子准入 `tryEnterExtWait` 以强制并发上限 8。
   - `apps/server/src/core/ext-media.ts`（v1.16.1 已落地）已实现 FIFO 串行锁与 `tmp -> rename` 原子落盘（用于 `.ext-staging/quota.json`），需抽取公用 `core/atomic-store.ts` 供 `ext-media` 与 `ext-msg-quota` 共享。
3. **引用剥离、托管终态与删群/归档出口**：
   - `apps/server/src/core/strategy.ts:59` 已导出 `ownProse(text)`（剥离围栏代码块与 `> ` 引用块），`orchestrator.ts:1329` 已复用，可直接作为 `toExtMessageDto` 单点来源。
   - `apps/server/src/core/turn.ts:183-185` 早退无 key 路径先写错误状态再调用 `updateMessageBody`；`turn.ts:1239-1280` 托管回合结束时 `changeMessageKind('pass')` 晚于 `updateMessageStatus` 约 40 行，因此定稿通知不能盲挂在 `updateMessageStatus` 内，必须采用显式 `notifyExtMessageFinalized(msgId)`。
   - `apps/server/src/api/routes/chats.ts:207-326` 在归档/删群时直接调用 `ws.broadcast`，同步需补 `notifyExtChatClosed(chatId, 'deleted' | 'archived')`。
4. **Schema、UI 与验收守门约束**：
   - `schema.sql` 当前为 **schema v15**，已有复合索引 `idx_messages_session_seq` 可直接支撑倒序扫描 `countAgentHopsSinceUser`。
   - `ExternalTab.tsx:293-296` 已有 `external.mention_passthrough` 开关且被 `accept-external.mjs:327` 锁定（当前未被运行逻辑消费，需补充预留说明与 `@reserved` 注释消除误导）；新增 `external.msg_per_day` 需在 `ExternalTab.tsx` 同步暴露。
   - `accept-route-split.mjs` 不覆盖 `ext.ts`；若新增任何 `process.env.*` 环境变量，需同步更新 `accept-config-doc.mjs` 对应配置文档。

### 2.2 DSH 插件与宿主实测契约

1. **现有插件（`F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext`）**：
   - 现版本 **1.2.0**，53 项 selftest；当前为 `index.js` 单文件结构，无本地持久化状态目录、无单实例锁、无后台唤醒循环。
   - **全部 11 工具盘点**：`chats/read/wait/agents/say/create_group/round/stats/add_members/leave/set_rules`（对应 `podchat_*`）。确认向群写消息的出口当前**仅 `podchat_say`**（`podchat_round` 仅开轮不发消息，已在唤醒回合针对绑定群拦截）。
   - 部署新版插件需六月安排一次人工重启 DSH 宿主窗口生效。
2. **DSH 宿主实测服务契约**：
   - 插件通过动态 `import()` 加载宿主包，以 `ctx.inject(['agents', 'agentDefaultModel'])` 声明依赖，并用 `ctx.get?.(name)` 按需获取 `agentPresets`、`workspaceRegistry` 等可选宿主服务。
   - 会话归档态位于 `workspaceRegistry.archivedSessionIds`；向已归档会话发 `followup` 会触发 `turn/end blocked`。
   - 新建会话通过 `agents.create`（必传 `meta.agentPreset` 且在 `setup` 内 `agentPresets.mount`），续聊先查 `agents.get` 领养（仅 `idle` 可复用），否则调用 `agents.resume`。
   - `createUserMessage` 的 `source` 字段需使用 `{ kind: 'podchat-ext', form: 'wake', summary }`（宿主严禁自定义插件冒用 `kind: 'plugin'`）。
   - 事件订阅走 `session/event`，工具收口走 `agentCtx.tools.restrict({ deny: [...] })`，热重载与进程退出清理分别挂 `ctx.effect` 与 `process.once('exit')`。

---

## 3. 方案

### 3.1 PodChat 服务端（B1 + B2，零 schema 变更）

#### 3.1.1 B1：服务端地基（原子写、并发限额、日写限、显式定稿事件）

1. **公用原子落盘（`apps/server/src/core/atomic-store.ts`）**：
   - 从 `core/ext-media.ts` 抽取 FIFO 串行写队列 + `tmp -> rename` 原子落盘工具；`ext-media.ts` 保持使用 `.ext-staging/quota.json`，新增的日写限计数器独立落盘 `data/ext-msg-quota.json`（按 `(YYYY-MM-DD, agentId)` 计数），互不混写。
2. **并发长连接原子准入（`apps/server/src/core/ext-presence.ts`）**：
   - 扩展 `tryEnterExtWait(agentId, waitToken, MAX_CONCURRENT_WAITS = 8)`，`/api/ext/chats/:id/wait` 与 `/api/ext/events/wait` 共用 `activeWaits` 计数与单条硬超时（`timeoutSec + 5s`）自动回收；超限立即返回 `429 { error: 'EXT_TOO_MANY_WAITS', max: 8 }`。
   - 保持 `ONLINE_LEASE_MS = 35_000` 短租约不变：进入长轮询授 35s 租约，插件在 `timeoutSec=55` 等待期间每 20s 并发调用 `POST /api/ext/heartbeat` 续租，NAT 半开 36s 内必翻离线。
3. **服务端日写限兜底与预留开关标注（`api/ext.ts` + `core/external.ts` + `ExternalTab.tsx`）**：
   - 新增配置 `external.msg_per_day`（默认 `500`，范围 `10..5000`，存 `settings.value_plain`），在 `ExternalTab.tsx` 同步暴露；`external.mention_passthrough` 保持原控件、字段名与 API 兼容不变（确保 `accept-external.mjs:327` 零破坏），仅在 `ExternalTab.tsx` 对应项旁补充一行「当前预留，暂未生效」并在 `core/external.ts` 注释标明 `@reserved`。
   - 在 `POST /api/ext/chats/:id/messages` 中先执行 `findDedupedExternalMessage` 幂等检查（幂等命中直接回放、**不扣额度**），再检查并累加 `data/ext-msg-quota.json`；超限返 `429 { error: 'EXT_DAILY_WRITE_LIMIT', limit, retryAfterSec }`。
4. **显式定稿事件总线（`apps/server/src/core/ext-events.ts`）**：
   - 提供 `notifyExtMessageFinalized(msgId)`：内部按 `msgId` 重查 SQLite 最终行并做 `msgId` 幂等去重，显式过滤 `deleted === 1`、非 `EXT_READ_KINDS`、`placeholder: true` 的记录；仅推送 `{ type: 'message_final', chatId, seq, msgId }`。
   - 显式调用点覆盖全部定稿入口：
     - 用户消息落库后；
     - 外部消息落库后（幂等重放不触发）；
     - 托管 agent 终态：必须在 `core/turn.ts` 完成 `changeMessageKind('pass')` **之后**触发（`[pass]` 非 `EXT_READ_KINDS` 自动被过滤）；早退无 key 路径必须在 `updateMessageBody` **之后**触发；
     - 工具文件卡（`send_file`）与长回复兜底卡落库后；
     - 重试 / 续写产生新 `seq` 时走常规终态（原地编辑同 `seq` 不重唤醒）。
   - 提供 `notifyExtChatClosed(chatId, reason: 'deleted' | 'archived')`，在 `api/routes/chats.ts:207-326` 删群/归档处与 `ws.broadcast` 同步触发。
   - 同步将单群 `GET /api/ext/chats/:id/wait` 改走 `ext-events.ts` 事件唤醒 + 2s 兜底校验，淘汰 150ms SQLite 轮询，但**保持全量消息返回语义不做唤醒过滤**，确保 `podchat_wait` 行为不变。

#### 3.1.2 B2：A5 引用剥离、说话人段防回声计数与 `GET /api/ext/events/wait`

1. **`ownProse` 引用剥离单点统一（`api/ext.ts`）**：
   - `toExtMessageDto` 直接复用 `core/strategy.ts:59` 已导出的 `ownProse(body.text)` 提取正文（自动剥离代码块与 `> ` 引用块），再用其计算 `mentions` 与 `mentionsMe`，与 `orchestrator.ts:1329` 保持同源单点，杜绝引用历史 `@外部` 触发误唤醒。
2. **说话人段防回声计数（`countAgentHopsSinceUser`）**：
   - 函数签名：`countAgentHopsSinceUser(chatId, sessionId, upToSeq, cap = 64)`。
   - 查询规则：沿已有索引 `idx_messages_session_seq` 倒序扫描 `seq <= upToSeq` 且满足 `deleted = 0 AND kind IN EXT_READ_KINDS AND status IN ('done', 'error', 'aborted')` 且非 `placeholder: true` 的消息，直到遇到第一条人类消息（`sender_kind = 'user'`）或达到上限 `cap = 64`。
   - 判定与计数规则：
     - 扫完仍未遇到人类消息 → 返回 `{ hasUserAnchor: false, anchorSeq: null, agentHopsSinceUser: 0 }`，**所有 agent 来源 `@` 一律压制不可唤醒**；
     - 遇到人类消息（记录 `anchorSeq`）→ 对 `anchorSeq < seq <= upToSeq` 范围内的非人类消息按**说话人段（speaker runs）**计数：同一 `sender_id` 的连续消息（如正文 + `send_file` 文件卡）合并为 `1` 跳，发送者 `sender_id` 切换时 `+1`。
   - **4 组手算样例**（直观区分 `maxAgentHops = 1` 与 `2`）：
     1. `人类 → 托管A(@DSH)`：说话人段 `[A]` → **`agentHopsSinceUser = 1`**（`maxAgentHops = 1` 允许）。
     2. `人类 → 托管A(正文) → 托管A(send_file 文件卡 @DSH)`：同 `sender_id` 合并 `[A]` → **`agentHopsSinceUser = 1`**（`maxAgentHops = 1` 允许，不因文件卡多算 1 跳）。
     3. `人类 → 托管A → 托管B(@DSH)`：说话人段 `[A, B]` → **`agentHopsSinceUser = 2`**（`maxAgentHops = 1` 压制，`maxAgentHops = 2` 允许）。
     4. `人类 → 托管A → DSH → 托管A(@DSH)`：说话人段 `[A, DSH, A]` → **`agentHopsSinceUser = 3`**（`maxAgentHops = 1` 与 `2` 均压制，仅 `3` 允许；下一跳 DSH 回写后托管再 `@` 即为 `5 > 3` 被服务端硬闸截停）。
3. **事件 `wake` 子对象与出队口硬闸（`evaluateExtWake`）**：
   - 每个事件对象新增 `wake` 子对象：
     ```ts
     wake: {
       eligible: boolean,
       suppressReason?: 'not_mentioned' | 'self' | 'external_agent_disabled' | 'no_user_anchor' | 'chat_safe_mode' | 'hop_limit' | 'agent_rate_limit',
       senderScope: 'human' | 'hosted_agent' | 'external_agent',
       hasUserAnchor: boolean,
       anchorSeq: number | null,
       agentHopsSinceUser: number,
       chatSafeMode: boolean,
     }
     ```
   - `evaluateExtWake` 统一挂在 `/events/wait` 出队口（初扫与实时缓冲复用同一函数），压制规则：
     - `mentionsMe !== true` → `suppressReason = 'not_mentioned'`；
     - 发送者为自身 → `'self'`（永久关闭）；
     - 发送者为其他外部 agent（`senderScope === 'external_agent'`）→ 若服务端 `external.allow_ext_to_ext_wake !== true` 则压制 `'external_agent_disabled'`；若服务端已开启，则继续执行下方与 `hosted_agent` 完全相同的 4 道防回声硬闸；
     - `senderScope === 'human'` → 仅需 `mentionsMe === true`，不受 `hasUserAnchor` / `chatSafeMode` / `agentHopsSinceUser` / 频率闸阻断；
     - `senderScope === 'hosted_agent'`（以及服务端开闸后的 `'external_agent'`）→ 依次检查：
       1. `!hasUserAnchor` → `'no_user_anchor'`；
       2. `chatSafeMode === true` → `'chat_safe_mode'`（仅压制 agent 来源，不阻人类 `@`）；
       3. `agentHopsSinceUser > SERVER_MAX_AGENT_HOPS (3)` → `'hop_limit'`；
       4. `(chatId, viewerId)` 滑窗 60s 内 agent 来源唤醒次数超过 `5` → `'agent_rate_limit'`。
4. **有锚点跨轮开轮硬闸（`countExternalRoundsSinceUser`）与无人类锚点评审群保护**：
   - **保护边界**：外部 MCP（如知鱼）在无人类消息的新建评审群内主动调用 `podchat_say(trigger: 'round')` 或 `/round` 发起多 agent 研讨是合法核心工作流，且既有 `accept-external` / `accept-ext-chats` 验收依赖该语义，因此**当 `hasUserAnchor === false` 时完全不拦截**。
   - **有锚点跨轮计数**：新增 `countExternalRoundsSinceUser(chatId, sessionId, upToSeq, cap = 64)`，沿已有索引 `idx_messages_session_seq` 倒序扫至最近有效人类消息（同 `countAgentHopsSinceUser` 过滤条件），统计期间外部 agent 经 `trigger: 'round'` 或 `/round` 触发开轮的次数（识别 `body.external?.trigger === 'round'` 或 `round_token` 外部开轮记录）。
   - **精确降级硬闸（`SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6`）**：在 `POST /api/ext/chats/:id/messages`（`trigger === 'round'` 分支）与 `POST /api/ext/chats/:id/round` 入口检查——**仅当 `hasUserAnchor === true` 且 `externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)`** 时触发：
     - `POST /api/ext/chats/:id/messages`：将 `trigger` 自动降级为 `'none'`（**正常落库消息不拒写**），响应体返回 `trigger: { started: false, reason: 'ext_round_limit', downgraded: true }`；
     - `POST /api/ext/chats/:id/round`：直接返回 `429 { error: 'EXT_ROUND_LIMIT', limit: 6 }`；
     - 阈值 `6` 高于常规 5 轮多 agent 评审上限，既保护知鱼评审群与既有 `accept-external` / `accept-ext-chats` 零误伤，又彻底堵死外部绕过插件直接狂发 `trigger: 'round'` 的跨轮死循环。
   - A5 回声闭环由**四道硬闸合围截断**：
     1. 插件侧防拉轮：唤醒器回写恒定 `trigger: 'none'`，且唤醒回合针对绑定群调用 `podchat_say` 强制覆写 `trigger = 'none'`、调用 `podchat_round` 直接拦截返回提示；
     2. 服务端出队口跳数闸：`/events/wait` 出队口 `hasUserAnchor && agentHopsSinceUser <= 3` 必在有限跳内熔断（例如 `A(1) → DSH(2) → A(3) → DSH(4) → A(5 > 3)` 截停）；
     3. 服务端有锚点跨轮硬闸：`hasUserAnchor === true && externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)` 降级 `'none'` 或返 `429 EXT_ROUND_LIMIT`；
     4. 既有 `triggerGate`（冷却 + 5min 配额）与新增服务端日写限 `external.msg_per_day = 500` 提供最终兜底。
5. **跨群聚合长轮询 `GET /api/ext/events/wait`**：
   - 鉴权与配额：`authenticate(req)`，耗 1 次 read 配额，通过 `tryEnterExtWait(agent.id, waitToken, 8)` 准入。
   - 查询参数：
     - `cursors`（**必传**）：`cursors=init`（冷启动：立即返回已加入未归档群的 `{ latestCursors, serverTime }`，不挂起）或 `chatId1:seq1,chatId2:seq2`（上限 50 群；非成员或已删/归档群归入 `removedChats`；缺失或格式非法一律返 `400 EXT_BAD_CURSORS`，**绝不读写服务端 `cursors` 表**）；
     - `wakeOnly`：`'1' | '0'`（默认 `'1'`；为 `'1'` 时压制事件不出队，但 **`nextCursors` 仍推进越过其 `seq`** 并返回 `suppressedCount` 防止重复扫描）；
     - `timeoutSec`：`1..240`（默认 `55`）；`limit`：`1..50`（默认 `20`）。
   - **零漏事件执行序**：
     1. 参数校验通过后，先向 `ext-events.ts` 注册临时监听器（接收 `message_final` 与 `chat_closed` 写入局部 `buffered[]`）；
     2. 执行 SQLite 初扫（按 `cursors` 查各群 `seq > clientSeq` 且 `seq <= readCap(chat)` 的定稿消息）；
     3. 将初扫与 `buffered[]` 按 `(chatId, seq)` 去重合并，出队构 DTO 前逐条复查 `deleted === 0` 并运行 `evaluateExtWake`；若存在可交付事件、被压制推进游标或 `removedChats`，立即解绑监听器返回 `{ reason, events, nextCursors, suppressedCount, removedChats, serverTime }`；
     4. 若无更新则挂起等待，任一匹配事件（50ms 微聚合）、`chat_closed`、`timeoutSec` 到期或 `reply.raw.on('close')` 触发后，在 `finally` 中无条件解绑监听器并释放 `leaveExtWait`。

### 3.2 `dsh-podchat-ext 2.0` 插件侧（B3）

```mermaid
flowchart TD
  BOOT["启动: 校验 agentPreset + 获取 .wake.lock(pid,token,heartbeatAt) + 恢复 pendingIntent"] --> INIT{"存在未登记白名单群或 wake-state 损坏?"}
  INIT -->|是| CINIT["GET /api/ext/events/wait?cursors=init 落盘 latestSeq (不重放历史)"]
  INIT -->|否| LOOP["长轮询 /api/ext/events/wait?cursors=...&wakeOnly=1&timeoutSec=55 (每20s并发 /heartbeat)"]
  CINIT --> LOOP
  LOOP --> E{"收到响应?"}
  E -->|timeout / 网络错| BACKOFF["指数退避 (1s..30s+jitter) 重连"]
  BACKOFF --> LOOP
  E -->|removedChats| CLEAN["清理移除群游标与绑定态"]
  CLEAN --> LOOP
  E -->|messages| GATE["本地二次硬过滤: 人类走 wake.allowChats; 托管走 wake.agentMention.enabled && allowChats && hops<=maxAgentHops"]
  GATE -->|不通过| ADV["推进 lastProcessedSeq 经单写者队列落盘"]
  GATE -->|通过| DEB["单群 2s 去抖合并槽 + 单群并发=1 串行锁"]
  DEB --> LIM{"本地单群日限<=30 && 全局日限<=100 && 非 circuit_open?"}
  LIM -->|否| SKIP["记告警日志并推 seq"]
  LIM -->|是| INT["落盘 pendingIntent(status='calling_dsh', clientMsgId)"]
  INT --> BIND["查归档 -> agents.get(仅idle领养) -> agents.resume / 新建(generation+1)"]
  BIND --> SUB["先订阅 session/event 再 followup (source.kind='podchat-ext', 180s超时)"]
  SUB --> OUT{"回合正常结束且 spokeInTurn===true?"}
  OUT -->|是| DROP["整条丢弃 assistant/message (方案X收紧版, 防双发)"]
  OUT -->|否| SIL{"非空且非静默标记?"}
  SIL -->|是| CACHE["落盘 pendingIntent(status='reply_ready', replyText) -> POST /messages (trigger='none')"]
  SIL -->|否| DONE["清 pendingIntent + 更新 lastProcessedSeq & dailyCount"]
  DROP --> DONE
  CACHE --> DONE
```

#### 3.2.1 存储路径、单实例锁与单写者状态队列

1. **存储路径**：默认落盘 `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'podchat-ext')`，支持 `config.dataDir` 覆盖；所有 JSON 写入经单写者串行 Promise 队列 + `tmp -> rename` 原子替换。
2. **单实例锁（`.wake.lock`）**：
   - 文件内容：`{ pid, token, startedAt, heartbeatAt }`，每 15s 刷新 `heartbeatAt`。
   - 启动时若锁存在且 `heartbeatAt` 未过期且 PID 存活，拒绝启动第二个唤醒循环；若 PID 已退出或租约过期（stale），原子接管。
   - 释放锁（`ctx.effect` 热重载清理或 `process.once('exit')`）时先比对文件中的 `token === ownToken` 再 unlink，防止误删新实例的锁。
3. **两阶段 `pendingIntent` 崩溃恢复**：
   - `wake-state.json` 顶层含 `version: 1`；文件损坏或版本不符时备份为 `.corrupt.<ts>` 并走 `cursors=init` 冷启动。
   - `pendingIntent` 结构：`{ chatId, batchMaxSeq, replyTo, clientMsgId, status: 'calling_dsh' | 'reply_ready', replyText?, createdAt }`。
   - 调 DSH 前落盘 `calling_dsh`；需兜底回写前立即原子落盘 `reply_ready` + `replyText`（截断 ≤ 4000 字）。
   - 启动恢复：`reply_ready` 且 `replyText` 非空 → 用原 `clientMsgId` 重放 `POST /api/ext/chats/:id/messages`（命中服务端 200 条幂等窗），成功后清 intent 推 `lastProcessedSeq`（若遇不可恢复 4xx 记告警放弃、遇 429 经有界退避仍受限则记告警放弃并推进 `lastProcessedSeq`，防无限卡死队列）；`calling_dsh` → **绝不重调 DSH**，写告警日志放弃并推进 `lastProcessedSeq` 到 `batchMaxSeq`。

#### 3.2.2 DSH `ctx.agents` 常驻绑定状态机

1. **宿主接入与 Preset 校验**：
   - 动态 `import()` 宿主包，通过 `ctx.inject(['agents', 'agentDefaultModel'])` 与 `ctx.get?.(name)` 获取 `agentPresets`、`workspaceRegistry`。
   - `wake.dsh.agentPreset` 默认为空字符串（显式禁用唤醒循环）；非空时启动调用 `agentPresets.resolve(pid)` 校验，缺失则标 `invalid_preset` 并输出告警不启动唤醒；运行中配置更换 preset 时自动 `generation + 1` 新建替换绑定。
2. **绑定字段与状态集合**：
   - 单群绑定记录：`{ chatId, dshSessionId, presetId, generation, baselineSeq, status, consecutiveErrors, updatedAt }`。
   - `dshSessionId` 固定格式：`SessionId('podchat-ext:' + chatId + '.g' + generation)`。
   - 状态集合：`unbound | creating | idle | running | draining | invalid_preset | conflict | circuit_open`。
3. **建会、领养、归档替换与事件隔离**：
   - **归档检查**：每次 `followup` 前查询 `workspaceRegistry.archivedSessionIds`（并兜底捕获 `turn/end blocked`）；若已归档，**不自动 `unarchive`**，直接 `generation + 1` 新建替换绑定并在首条送入消息前附注 `[原 DSH 会话已归档，已开启新绑定段]`。
   - **建会**：调用 `agents.create` 时必传 `meta.agentPreset`，并在 `setup` 钩子内执行 `agentPresets.mount`。
   - **续聊领养**：优先调 `agents.get(dshSessionId)`——仅当返回句柄处于 `idle` 时领养复用；若正在被其他回合占用，**不抢占、不 `dispose` 他人句柄**，指数退避重试 ≤ 3 次仍占用则标 `conflict` 并放行本次队列；未加载则调 `agents.resume`。
   - **发消息与事件过滤**：`createUserMessage` 使用 `source: { kind: 'podchat-ext', form: 'wake', summary }`（严禁 `kind: 'plugin'`）；PodChat 会话段切换（`sessionId` 变更）时保持同一 `dshSessionId` 并附注 `[PodChat 已切入新会话段]`。
   - **先订后发**：先订阅 `ctx.on('session/event', (session, event) => ...)` 再发 `followup`，仅接收满足 `session?.id === binding.dshSessionId && event.seq > baselineSeq && turnGen === currentTurnGen` 的事件，自动忽略非 `podchat-ext` 来源的外来回合。
   - **超时与熔断**：`Promise.race([whenIdle(), timeout(turnTimeoutSec = 180)])`；超时后调用 `dispose('timeout')` 并转入 `draining` 隔离迟到事件，回写 1 条简短超时回执（带确定性 `clientMsgId`）；连续失败 3 次转入 `circuit_open` 暂停该群自动唤醒（需人工复位或配置重载解除）。

#### 3.2.3 回复出口防双发（`OUTBOUND_CHAT_TOOLS` 统一清单 + 方案 X 收紧版 + 方案 Z 降级口）

- **全量 11 工具盘点与统一出站清单 `OUTBOUND_CHAT_TOOLS`**：
  - 盘点 `dsh-podchat-ext 1.2.0` 全部 11 工具（`chats/read/wait/agents/say/create_group/round/stats/add_members/leave/set_rules`），确认向群写消息的出口当前**仅 `podchat_say`**（`podchat_round` 仅开轮不发消息）。
  - 插件侧抽象统一常量 `OUTBOUND_CHAT_TOOLS = ['podchat_say']`：方案 X（`hybrid`）的 `spokeInTurn` 账本与确定性 `clientMsgId` 注入、以及方案 Z（`single-writer`）的 `agentCtx.tools.restrict({ deny: OUTBOUND_CHAT_TOOLS })` 共用同一份清单；未来若插件新增外部发图/发文件工具统一挂入该清单，防遗漏出站口导致双发。
- **唤醒回合防拉轮强制约束（针对绑定群）**：
  - 在唤醒回合内针对当前绑定群调用 `podchat_say` 时，handler **强制将 `trigger` 覆写为 `'none'`**（无论模型传什么值）；
  - 在唤醒回合内针对当前绑定群调用 `podchat_round` 时，handler **直接拦截返回提示**（禁止唤醒回合主动拉起新一轮托管抽签）。
- **默认 `wake.replyOutlet = 'hybrid'`（方案 X 收紧版）**：
  - 唤醒回合保留 `OUTBOUND_CHAT_TOOLS`（当前即 `podchat_say`）可用；在插件自身的 handler 内按 `(chatId, turnGen)` 维护内存账本 `spokeInTurn`：
    - 唤醒回合针对当前绑定群调用 `podchat_say` 时，自动注入确定性 `clientMsgId = ${intent.clientMsgId}-t${callSeq}`（`callSeq` 从 1 递增）并强制 `trigger = 'none'`；
    - **严格 at-most-once 记账口径**：
      - **仅 4xx（服务端明确拒收未落库）或请求发出前/连接被拒（如 `ECONNREFUSED`）**视为「明确未落库」，才清账允许回合结束走 `pendingIntent` 兜底；
      - **2xx、5xx、请求超时与连接中断（`ECONNRESET`/`ETIMEDOUT`/`AbortError`）一律视为「已落库或结果未知」**，维持 `spokeInTurn = true`（严格 at-most-once，绝不因 5xx 实际已落库而触发 `assistant/message` 兜底双发）。
  - 回合正常结束时：
    - 若 `spokeInTurn === true`：**整条丢弃 `assistant/message`**，不做任何旁白/正文启发式猜测；
    - 若 `spokeInTurn === false` 且 `assistant/message` 文本非空且非静默标记（如 `（沉默）` / `（不回复）`）：走 `pendingIntent(status='reply_ready', replyText)` 原子落盘并调用 `POST /api/ext/chats/:id/messages`（携带同一确定性 `clientMsgId` 命中服务端 200 条幂等窗，遇 5xx/超时重试或崩溃恢复时幂等不双发；恒定 `trigger: 'none'`、`replyTo` 指向本批末条触发消息）。
- **降级口 `wake.replyOutlet = 'single-writer'`（方案 Z）**：
  - 在会话 `setup` 内调用 `agentCtx.tools.restrict({ deny: OUTBOUND_CHAT_TOOLS })`，强制所有回复均经插件单出口 `pendingIntent` 回写，按配置一键切换。

#### 3.2.4 插件默认配置（全部安全关闭）

```json
{
  "wake": {
    "enabled": false,
    "allowChats": [],
    "debounceMs": 2000,
    "maxPerChatPerDay": 30,
    "maxGlobalPerDay": 100,
    "replyTrigger": "none",
    "replyOutlet": "hybrid",
    "agentMention": {
      "enabled": false,
      "allowExternal": false,
      "allowChats": [],
      "maxAgentHops": 1
    },
    "dsh": {
      "agentPreset": "",
      "turnTimeoutSec": 180
    }
  }
}
```

### 3.3 四批落地顺序与可砍线（B1~B4）

1. **B1（PodChat 服务端地基）**：抽 `core/atomic-store.ts`、`data/ext-msg-quota.json` + `external.msg_per_day`（含 `ExternalTab.tsx`）、`tryEnterExtWait` 并发上限 8、`core/ext-events.ts` 显式定稿与删群/归档通知、单群 `/wait` 事件化淘汰 150ms 轮询。
2. **B2（PodChat 服务端 A5 与 `/events/wait`）**：`toExtMessageDto` 接入 `ownProse`、`countAgentHopsSinceUser` 说话人段计数、`countExternalRoundsSinceUser` 有锚点跨轮硬闸（`SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6`）、`evaluateExtWake` 出队口硬闸（含 `external.allow_ext_to_ext_wake` 默认关双闸）、`GET /api/ext/events/wait` 与 `scripts/accept-ext-events-wait.mjs`（28 项）全绿。
3. **B3（`dsh-podchat-ext 2.0` 插件主链路）**：单实例 `.wake.lock`、单写者 `wake-state.json`、`ctx.agents` 常驻绑定状态机、唤醒回合防拉轮、`OUTBOUND_CHAT_TOOLS` 统一清单（方案 X 收紧版 + Z 降级口）、两阶段 `pendingIntent`、`allowExternal` 默认关开关、`selftest.mjs`（79 项）全绿；默认 `wake.enabled = false` 与 `wake.agentMention.enabled = false` 部署，需安排一次六月人工重启 DSH 宿主窗口生效。
4. **B4（实机联调与 A5 灰度开闸）**：不改代码，先在单个测试群开启人类 `@` 验证完整闭环，再按需在指定白名单群开启 `wake.agentMention.enabled`（`maxAgentHops = 1` 起步）。
- **可砍线**：若 B3 阶段宿主实测发现 `hybrid` 与特定模型工具调用存在兼容性瑕疵，可直接将 `wake.replyOutlet` 切至 `single-writer`（方案 Z），不阻塞主线交付；A5 托管 agent `@` 为独立二级开关，随时可单独关闭而不影响人类 `@`。

### 3.4 二期 Webhook 契约预留（本版不实施）

一期长轮询稳定后按需评估：插件仅监听 `127.0.0.1:<随机端口>` + PodChat 强校验回环 URL + HMAC-SHA256 签名，完全复用一期绑定状态机、去抖、防双发出口与服务端防回声硬闸。

---

## 4. 迁移 / 回滚

- **迁移与兼容性**：
  - PodChat 侧维持 **schema v15** 零迁移，完全向后兼容既有 `dsh-podchat-ext 1.2.0` 与外部 MCP 工具调用。
  - **行为变化说明**：`toExtMessageDto` 接入 `ownProse` 后，消息中位于代码块或 `> ` 引用块内的 `@外部` 不再置 `mentionsMe = true`（与托管侧 `orchestrator.ts:1329` 一致），属于修正引用误判。
  - 新增 `external.msg_per_day` 默认 `500`，独立落盘 `data/ext-msg-quota.json`，不影响既有 `.ext-staging/quota.json` 媒体配额。
- **回滚**：
  - 仅关 A5：置 `wake.agentMention.enabled = false` 即可立刻退回纯人类 `@` 模式；
  - 全局关唤醒：置 `wake.enabled = false` 即可退回 `dsh-podchat-ext` 纯被动 11 工具模式；
  - 服务端回退：回退 `/api/ext/events/wait` 路由与 `ext-events` 挂点，不涉及任何数据库回滚。

---

## 5. 验收标准（可执行硬断言清单）

### 5.1 PodChat 服务端验收（`scripts/accept-ext-events-wait.mjs`，预计 28 项）

1. **`cursors` 参数硬校验（2 项）**：缺 `cursors` 或非法格式必返 `400 EXT_BAD_CURSORS`；`cursors=init` 立即返回全部已加入未归档群 `latestCursors` 且**绝不修改服务端 `cursors` 表**。
2. **初扫与订阅竞态防漏（2 项）**：通过测试钩子在「注册监听之后、SQLite 初扫返回前」插入一条带 `@外部` 的定稿消息 → 断言 `/events/wait` 必不漏该消息且按 `(chatId, seq)` 去重仅返回 1 次；同步验证未定稿流式消息不早漏。
3. **50 群单连接并发唤醒（1 项）**：50 群建群，1 条 `/events/wait?wakeOnly=1` 在目标群收到人类 `@` 时立即返回；普通无 `@` 消息不触发早退。
4. **并发 wait 硬限额 8 与零监听器泄漏（2 项）**：同一外部 agent 挂满 8 条 `/wait` + `/events/wait` 成功、第 9 条必返 `429 EXT_TOO_MANY_WAITS`；连续建立并中途 abort 20 条连接后断言事件监听器计数与 `activeWaits` 归 0。
5. **半开连接与 35s 短租约联动（2 项）**：挂起 `timeoutSec=240` 期间 `online === true`；模拟 NAT 半开（停发 `/heartbeat` 且不触发 `close`），时钟推进 36s 巡检 → `online` 翻 `false`；硬超时（`timeoutSec + 5s`）后并发槽位自动释放。
6. **服务端日写限 500 独立落盘与重启持久（3 项）**：设 `external.msg_per_day = 3` 落盘 `data/ext-msg-quota.json`（不污染 `.ext-staging/quota.json`），连续写 3 条成功、第 4 条返 `429 EXT_DAILY_WRITE_LIMIT`；同 `clientMsgId` 幂等重放先于扣额返回成功；重启服务后第 4 条仍返 `429`。
7. **`ownProse` 引用块与代码块剥离（2 项）**：`> @外部 引用内容` 与 ```` ```\n@外部\n``` ```` 的 `mentionsMe === false` 且不触发唤醒；阴性对照（正文区含 `@外部`）`mentionsMe === true` 正常触发。
8. **说话人段防回声计数 `countAgentHopsSinceUser`（3 项）**：验证 `人类 → A(正文) + A(send_file)` 计 `agentHopsSinceUser = 1`；`人类 → A → B` 计 `2`；`人类 → A → DSH → A` 计 `3`。
9. **无人类锚点、外部↔外部默认关/开闸硬闸与自 `@` 永久关闭（5 项）**：无人类消息的新建群内托管 `@外部` 返 `hasUserAnchor=false, eligible=false, suppressReason='no_user_anchor'`；自 `@` 恒返 `suppressReason='self'`；默认 `external.allow_ext_to_ext_wake=false` 时外部↔外部互 `@` 返 `suppressReason='external_agent_disabled'`；开启 `external.allow_ext_to_ext_wake=true` 后有人类锚点且 `hops<=3` 的外部↔外部 `@` 放行（`eligible=true`），但无人类锚点或 `hops>3` 或 `chatSafeMode` 仍被服务端硬闸压制。
10. **`chatSafeMode` 差异化压制、跨轮 ping-pong 熔断与有锚点跨轮硬闸（4 项）**：开启 `chatSafeMode` 后托管 `@` 被压制（`suppressReason='chat_safe_mode'`）而人类 `@` 仍放行；模拟跨轮 `trigger:'round'` 连续 ping-pong 在 `agentHopsSinceUser > 3` 必被 `hop_limit` 截停；有锚点群内 `externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)` 时 `POST /messages(trigger:'round')` 自动降级 `'none'`（正常落库且响应返 `trigger: { started: false, reason: 'ext_round_limit', downgraded: true }`）、`POST /round` 返 `429 EXT_ROUND_LIMIT`；同时验证有锚点 5 轮评审与无人类锚点群内外部主动 `POST /messages(trigger:'round')` / `POST /round` 均不被误伤。
11. **60s 频率闸、`wakeOnly=1` 游标推进与定稿边界（2 项）**：同 `(chatId, viewerId)` 60s 内第 6 次 agent 唤醒触发 `agent_rate_limit`；`wakeOnly=1` 下被压制事件不出队但 `nextCursors` 仍越过其 `seq` 且返回 `suppressedCount > 0`；覆盖 `[pass]` 不误推、早退 error 在 `updateMessageBody` 后定稿、等待窗内撤回 `deleted=1` 不出队、外部幂等重放不重推、删群/归档返回 `removedChats`。

### 5.2 插件侧验收（`dsh-podchat-ext/scripts/selftest.mjs`，原 53 + 新增 26 = 79 项）

1. **冷启动、损坏状态重建与单写者队列（3 项）**：新群或人工写坏 `wake-state.json` 重启时走 `cursors=init` 仅对齐 `latestSeq`、0 次 DSH 调用且备份 `.corrupt.<ts>`；并发 10 次状态变更经单写者队列落盘无竞态丢写。
2. **`.wake.lock` 单实例锁、token 防误删与 stale 接管（3 项）**：存活有效锁阻止实例 2 启动；过期/死 PID 锁被安全接管；退出释放时比对 `token`，不误删已被新实例接管的锁文件。
3. **2s 去抖、常驻绑定、换 preset 与归档新建（4 项）**：500ms 内 3 条 `@` 合并为 1 次建会；后续 `@` 复用同一 `dshSessionId` 走 `followup`；更换 `agentPreset` 或查见 `workspaceRegistry.archivedSessionIds`（含 `turn/end blocked` 兜底）时 `generation + 1` 新建替换绑定且**不调 `unarchive`**；`agentPreset` 缺失标 `invalid_preset` 显式禁用。
4. **写句柄冲突、超时 `draining`、事件隔离与熔断（4 项）**：`agents.get` 非 `idle` 时退避 ≤ 3 次标 `conflict` 且不抢占/不 `dispose` 他人句柄；超时触发 `dispose('timeout')` 入 `draining`，按 `(session.id, seq > baselineSeq, generation)` 丢弃迟到事件并忽略非 `podchat-ext` 外来回合；连续 3 错进入 `circuit_open` 暂停唤醒。
5. **两阶段 `pendingIntent` 崩溃恢复（2 项）**：`status === 'reply_ready'` 崩溃重启后用原 `clientMsgId` 幂等重放恢复回复且群内仅落 1 条；`status === 'calling_dsh'` 崩溃重启后 DSH 调用计数不递增，记告警并推 `lastProcessedSeq`。
6. **方案 X 收紧版出口账本、防拉轮与方案 Z 共享清单（6 项）**：`hybrid` 下 `podchat_say` 2xx 落库后 `spokeInTurn = true` 整条丢弃 `assistant/message` 并验证确定性 `clientMsgId` 注入；唤醒回合内 `podchat_say` 返回 **5xx** 或超时/连接中断（`ECONNRESET`/`ETIMEDOUT`/`AbortError`）时维持 `spokeInTurn = true` 不触发兜底双发（对照 **4xx** 明确拒收或 `ECONNREFUSED` 清账走 `pendingIntent` 兜底回写，且兜底携带同一确定性 `clientMsgId` 幂等不双发）；唤醒回合内针对绑定群调用 `podchat_say` 强制覆写 `trigger = 'none'` 并直接拦截绑定群 `podchat_round`；`single-writer` 模式下断言 `setup` 调用 `tools.restrict({ deny: OUTBOUND_CHAT_TOOLS })` 且与方案 X 共用同一 `OUTBOUND_CHAT_TOOLS` 清单。
7. **A5 二级开关默认全关、`allowExternal` 双控与 `ctx.effect` 热重载清理（4 项）**：默认配置下托管 `@`、外部 `@` 与人类 `@` 均 0 次触发，仅对白名单内且 `hops <= maxAgentHops` 的托管 `@` 放行；外部↔外部事件在 `allowExternal=false` 时 0 触发、双开且 `hops <= maxAgentHops` 时正常触发；触发 `ctx.effect` 清理钩子后长轮询 abort、心跳定时器清空、`.wake.lock` 按 token 释放。

---

## 6. 待六月拍板清单（P1~P6，附默认安全值）

| # | 拍板项 | 默认安全值 | 备选与影响 |
|---|---|---|---|
| P1 | A5 触发方向与开关默认（**已拍板**） | 人类 `wake.enabled = false`、`allowChats = []`；托管 `wake.agentMention.enabled = false`、`allowChats = []`；**外部↔外部互 `@` 做出来默认关**（服务端 `external.allow_ext_to_ext_wake = false` + 插件 `wake.agentMention.allowExternal = false`，双开后共用全套防回声硬闸）；**自 `@` 永久关闭** | 上线零行为变化，单群按需手动加白 |
| P2 | 托管 `@` 跳数上限 `maxAgentHops` | 默认 **`1`**（范围 `1..3`，服务端硬封顶 `3`） | 选 `1` 仅允许「人类 → 托管A → DSH」；选 `2` 允许「人类 → A → B → DSH」多跳接力 |
| P3 | DSH 回复出口策略（Q2） | 默认 `hybrid`（**方案 X 收紧版**：共用 `OUTBOUND_CHAT_TOOLS` 清单，唤醒回合强制覆写绑定群 `podchat_say.trigger='none'` 并拦截 `podchat_round`；仅 4xx/`ECONNREFUSED` 清账，2xx/5xx/超时均维持 `spokeInTurn = true` 丢弃 `assistant/message`）+ 保留 `single-writer`（**方案 Z**）一键降级 | 若特定模型在混合模式下偶发静默或误判，改配置切 `single-writer` 无需改代码 |
| P4 | DSH 会话参数（preset / 超时 / 归档 / 熔断） | `agentPreset = ""`（显式禁用，部署时填目标 preset）；`turnTimeoutSec = 180`；已归档 `generation + 1` 新建不 `unarchive`；连错 3 次 `circuit_open` | 避免默认误用全局模型或破坏手工归档会话 |
| P5 | 日写限与 `mention_passthrough` 处置 | `external.msg_per_day = 500`（范围 `10..5000`，独立落 `data/ext-msg-quota.json`）；`external.mention_passthrough` **标注预留（默认）**：保持原控件、字段名与 API 兼容不变，在 `ExternalTab.tsx` 旁补「当前预留，暂未生效」并在 `core/external.ts` 标 `@reserved` | 备选：另案接通 / 保持现状；默认方案零破坏 `accept-external.mjs:327` 且消除“僵尸开关”误导 |
| P6 | B3 插件部署与宿主重启窗口（**已拍板**） | B1+B2 先行合入并跑通服务端 28 项验收；B3 完成 79 项 selftest 后由六月安排一次人工重启 DSH 宿主窗口生效，再进 B4 单群灰度 | 跨仓改动集中在 B3，宿主重启仅需一次 |

---

## 7. 变更记录

- **v1（2026-12-20 04:24 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:11 · by 知鱼）**：按首轮三方研讨与全部阻塞项修订，**§0.1 / §0.2 / §1 / §3.1 / §3.2 / §5 / §6 同步**：① 永久删除 `allowHostedMention`（解决 `mentionsOnly=1` 无法判 `maxHop` 漏洞），一期砍掉 `allowReplyWake`/`repliesToMe` 与在线提示改词，固定 `allowChats=[]`；② `/events/wait` 改为「先注册监听 → 再 SQLite 初扫 → 去重合并」消除漏事件竞态，并改为必传 `cursors`（缺失 400、不碰服务端 `cursors` 表）消除与 D3 冲突；③ 新增单 agent 并发 wait 上限（8）与服务端 `external.msg_per_day`（默认 500）日写限兜底防删本地状态绕过；④ 插件侧补单实例 `.wake.lock`、`pendingIntent` 崩溃恢复与损坏状态重建；⑤ 补齐 50 群并发、初扫竞态、半开连接与跨仓重启窗口拍板项。
- **v3（2026-12-20 05:28 · by 知鱼）**：按第二轮对账意见修订，**§0.1 / §0.2 / §3.1 / §3.2 / §5 / §7 同步**：① 补全两阶段 `pendingIntent` 字段结构（`status: 'calling_dsh' | 'reply_ready'` + 持久化 `replyText`）与无歧义恢复规则（`reply_ready` 用 `clientMsgId` 重放不丢回复，`calling_dsh` 直接放弃不重调 DSH）；② 与 `v1.16.0` v3 的 35s 短租约制对齐（长轮询并行每 20s 续心跳，半开 36s 必下线）。
- **v4（2026-12-28 · by 知鱼）**：融合 A5 专题首轮研讨共识（群 `01MAYMA2A2P3JGV3QHJ3HCD27K`）、v1.17.7 服务端实态与 DSH 宿主实测契约，**稿头 / §0 / §0.1 / §0.2 / §1 / §2 / §3 / §4 / §5 / §6 / §7 同步**：① 同步基线至 `v1.17.7 / schema v15 / 161 套 5035 项全绿、对账 0` 与 `dsh-podchat-ext 1.2.0`（11 工具、53 项 selftest），清除正文历史旧值；② 合入 A5 托管 agent `@` 二级独立开关（`wake.agentMention.*`、`maxAgentHops` 默认 1 范围 `1..3`、永久硬禁外部↔外部互 `@` 与自 `@`）、`toExtMessageDto` 复用 `core/strategy.ts:59` `ownProse` 剥引用、`countAgentHopsSinceUser` 说话人段计数（附 4 组手算样例）与 `/events/wait` 出队口硬闸 `evaluateExtWake`（明确不在 `POST /messages` 误伤无人类锚点的合法 `trigger:'round'`）；③ 细化 `core/atomic-store.ts`、`data/ext-msg-quota.json`、`tryEnterExtWait`、显式 `notifyExtMessageFinalized(msgId)` 规避 `turn.ts` `[pass]` 与早退 error 时序陷阱、单群 `/wait` 事件化保持全量语义、`external.mention_passthrough` 原位不动；④ 补齐 DSH `ctx.agents` 常驻绑定状态机、归档 `generation + 1` 不 `unarchive`、方案 X 收紧版（`spokeInTurn` + 确定性 `clientMsgId`）+ 方案 Z 降级口、`.wake.lock` token 防误删与 `ctx.effect` 热重载清理；⑤ 扩充四批落地顺序（B1~B4）、可执行硬断言清单（服务端 24 项 / 插件 75 项）与 P1~P6 待拍板表。
- **v5（2026-12-28 · by 知鱼）**：闭合第 2 轮三方评审全部 3 条阻塞项与 2 处细节对齐，**稿头 / §0 / §0.1 / §0.2 / §1 / §2 / §3 / §5 / §6 / §7 同步**：① 阻塞项 B1 双层防拉轮：插件侧唤醒回合强制覆写绑定群 `podchat_say.trigger = 'none'` 并直接拦截绑定群 `podchat_round`，服务端新增 `countExternalRoundsSinceUser` 并在 `POST /messages(trigger:'round')` 与 `POST /round` 设精确降级硬闸（仅 `hasUserAnchor === true && externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER (6)` 时降级 `'none'` 正常落库返 `downgraded: true` 或返 `429 EXT_ROUND_LIMIT`，无人类锚点评审群与 5 轮评审零误伤）；② 阻塞项 B2 修正 `podchat_say` 严格 at-most-once 记账口径：仅 4xx 或请求发出前/连接被拒（`ECONNREFUSED`）清账走兜底，2xx/5xx/超时/连接中断（`ECONNRESET`/`ETIMEDOUT`/`AbortError`）一律维持 `spokeInTurn = true`，且 `pendingIntent` 兜底携带同一确定性 `clientMsgId` 幂等不双发；③ 阻塞项 B3 盘点 `dsh-podchat-ext 1.2.0` 全部 11 工具并抽统一常量 `OUTBOUND_CHAT_TOOLS = ['podchat_say']` 供方案 X 账本与方案 Z `tools.restrict` 共用；④ 细节收口：`external.mention_passthrough` 保持控件/字段/API 兼容不变并补 UI「当前预留，暂未生效」与 `@reserved` 注释（P5 保留「标注预留（默认） / 另案接通 / 保持现状」拍板项），修正 §3.2.2 事件路由条件为 `session?.id === binding.dshSessionId && event.seq > baselineSeq && turnGen === currentTurnGen`，去除稿头重复署名；⑤ 同步增补 §5.1（24 → 26 项）与 §5.2（原 53 + 新增 24 = 77 项）硬断言并更新全稿状态行与项数。
- **v5.1 定稿（2026-12-29 · by 知鱼）**：按六月最终拍板（「外部↔外部互 `@` 做出来默认关，自 `@` 关闭，其他先按默认吧」）定稿并授权开工，**稿头 / §0.1 / §0.2 D4 / §1 / §3.1.2 / §3.2.4 / §3.3 / §5.1 / §5.2 / §6 P1·P6 / §7 同步**：外部↔外部互 `@` 改为双闸默认关（服务端 `external.allow_ext_to_ext_wake = false` + 插件 `wake.agentMention.allowExternal = false`，双开后与托管 agent 共用全部 `hasUserAnchor`/`chatSafeMode`/`hops<=3`/60s 频率闸），自 `@` 永久关闭；服务端验收扩至 28 项、插件 selftest 扩至 79 项；同步合入 R3 `pendingIntent` 遇不可恢复 4xx/429 放弃防卡队列注记。
