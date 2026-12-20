# DESIGN：v1.18.0（原 v1.17.0）PodChat 喊一下就在 DSH 起会话（插件 2.0，原 R5）

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**v3 基线过审 · 排期按 A1 调至 `v1.18.0`（按 A5：开工前需就「其他 agent `@` 触发与防回声」再单开一轮讨论后最终定稿）**（小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)）
> 六月原话（2026-12-08 拍板）：「已定：会话粒度 = 一对一常驻绑定（新消息走 `followup` 进同一段，不照 hub 的每次新建/结束归档）；通道先长轮询跑通再换 webhook，不走 WS；落地前先拉几个 agent 一起讨论怎么实现，再出 DESIGN 草案 + 评审。」→ **2026-12-20 12:52 A1/A5 拍板**：与 `web_fetch`/记忆切词互换顺延至 `v1.18.0`；日后有必要让其他 agent `@` 也触发，先做完前面版本，开工前再单独讨论一轮。
> by 知鱼 · 生成于 2026-12-20 04:24 · 更新于 2026-12-20 12:55（v3.1 排期与 A5 备忘同步）

---

## 0. 一句话

在 PodChat 侧新增零 schema 变更、事件驱动的**跨群聚合长轮询口 `GET /api/ext/events/wait`**（先挂监听再初扫防漏、必传 `cursors` 零服务端游标耦合、单 agent 并发 wait 硬上限 8、服务端日写限兜底），配合 `dsh-podchat-ext 2.0` 的**一对一常驻绑定 + 单实例锁 + 2s 去抖 + 单群串行 + 仅认人类 `@`（永久禁止托管 agent 唤醒）+ `clientMsgId` 幂等回写**，跑通最小安全闭环。

### 0.1 最需要评审的 5 个方向（v2 已按首轮方向研讨收口）

1. **永久删除 `allowHostedMention` 与一期砍枝（三方阻塞全部清零）**：首轮研讨确认在 `mentionsOnly=1` 下插件根本无法判断托管 agent 间是否存在人类消息，直接**删除 `allowHostedMention` 开关**（永久仅认 `sender.kind === 'user' && mentionsMe === true`）；一期同步砍掉 `allowReplyWake` / `repliesToMe` 与 `orchestrator.ts` 在线 `@` 提示改词，固定 `wake.allowChats` 默认为空数组 `[]`。
2. **`GET /api/ext/events/wait` 零竞态 + 零服务端游标冲突**：
   - **消除初扫/订阅竞态**：严格按 **① 先注册内存监听器（缓冲 `bufferedEvents[]`）→ ② 再跑 SQLite 初扫（`seq > clientCursor`）→ ③ 按 `(chatId, seq)` 去重合并 → ④ 非空立即解绑返回、空则挂起** 执行；
   - **消除与 D3 的 `cursors` 语义冲突**：强制必传 `cursors` 查询参数（`chatId1:seq1,...` 或冷启动显式 `cursors=init` 仅返回各群 `latestSeq` 基线；缺失或非法返 `400 EXT_BAD_CURSORS`），**完全不读写既有 `cursors` 表**；
   - 新增单外部 agent 全局并发长连接硬上限（`/wait` + `/events/wait` 合计最多 `8` 条，超限返 `429 EXT_TOO_MANY_WAITS`）+ 对齐 `v1.16.0` 35s 短租约（插件后台长轮询 `timeoutSec=55` 期间每 20s 并行发一次 `/heartbeat` 续租，NAT 断链 35s 必下线）。
3. **服务端兜底日写限（防删改插件本地状态绕过闸门）**：针对「删改 `wake-state.json` 会把三道本地闸归零」的阻塞点，在 PodChat 服务端 `POST /api/ext/chats/:id/messages` 现有 `WRITE_PER_MIN = 20` 之上新增**服务端按 `agentId` 的硬日写上限**（`external.msg_per_day`，默认 `500 条/天`，复用 `ext-media` 同款原子落盘日计数，超限返 `429 EXT_DAILY_WRITE_LIMIT`）。
4. **插件侧单实例保护与两阶段 `pendingIntent` 崩溃恢复**：增加单实例 lease 锁文件（`.wake.lock` 防双开）；`pendingIntent` 明确含 `status: 'calling_dsh' | 'reply_ready'` 与 **`replyText?: string`** 字段——调 DSH 前落盘 `'calling_dsh'`，DSH 返回后、回写 PodChat 前立即原子落盘 `'reply_ready'` + `replyText`；崩溃恢复时仅对 `'reply_ready'`（有缓存回复）重放同一 `clientMsgId`，对 `'calling_dsh'`（无回复）直接放弃并推进 `lastProcessedSeq` 不重调 DSH（防双扣费）。
5. **跨仓发布与重启窗口**：明确标出 `v1.17.0` 涉及修改 `dsh-podchat-ext` 并需要六月安排一次人工重启 DSH 宿主窗口。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | 会话粒度 | **一对一常驻绑定**（1 个 PodChat `chatId` ↔ 1 个 DSH 会话，新唤醒走 `followup`）；DSH 侧 404/失效自动重建绑定 | 六月 2026-12-08 拍板 |
| D2 | 一期通信通道与游标归属 | **聚合长轮询 `GET /api/ext/events/wait`**（必传 `cursors`，缺失 400，**绝不读写服务端 `cursors` 表**；二期再评估仅绑 `127.0.0.1` 的 webhook；不做 WS） | 1 条连接听全部白名单群，淘汰 400ms SQLite 轮询且与 D3「唤醒器游标全权插件本地管」100% 自洽 |
| D3 | Schema 是否升级 | **不变（维持 v14）**；唤醒器状态（`wake-state.json`）与单实例锁落盘插件本地目录 | 不新增 PodChat 表，库外持久态配完整崩溃恢复验收 |
| D4 | 唤醒触发条件（一期定死） | **仅认 `sender.kind === 'user'` 且 `mentionsMe === true`**；彻底删除 `allowHostedMention`，一期砍掉 `allowReplyWake`/`repliesToMe` 与在线提示改词；固定 `wake.enabled = false`、`wake.allowChats = []` | 首轮三方研讨共识：彻底根绝回声风暴与切面膨胀 |
| D5 | 服务端兜底闸 + 并发限制 | ① PodChat 服务端新增单 agent 并发 `/wait`+`/events/wait` 上限 **`8`**（超限 `429 EXT_TOO_MANY_WAITS`）；② 新增服务端 `external.msg_per_day`（默认 `500`，超限 `429 EXT_DAILY_WRITE_LIMIT`）兜底防客户端状态文件被删绕过 | 即使插件本地被篡改或误删，服务端侧仍有硬防线 |
| D6 | 去抖、串行与两阶段崩溃幂等 | `DEBOUNCE_MS = 2000`；单群并发 `= 1`；`pendingIntent` 两阶段落盘（调 DSH 前写 `calling_dsh`，DSH 返回后回写前写 `reply_ready + replyText`）；回写带确定性 `clientMsgId` 且恒定 `trigger: 'none'` | 防会话风暴、崩溃丢回复/双扣费与人机死循环 |
| D7 | 冷启动与损坏恢复 | 首次见新群或 `wake-state.json` 损坏重建时，调 `cursors=init` 将 `lastProcessedSeq` 置为各群当前 `latestSeq`，绝不重放历史 `@` | 防止首次开启或重建状态引爆历史消息风暴 |

---

## 1. 目标 / 非目标

- **目标**：
  1. PodChat 服务端提供零漏事件、强 `cursors` 校验的 `GET /api/ext/events/wait`、单 agent 并发 wait 限额（8）与日写限兜底（500/天），顺手将单群 `/wait` 切为内存事件驱动降低 SQLite 轮询开销。
  2. `dsh-podchat-ext 2.0` 提供白名单群内人类 `@` 自动唤醒、一对一常驻绑定、单实例锁、防回声与崩溃幂等回写。
- **非目标**：
  - 永久不支持托管 agent 或其他外部 agent 自动唤醒 DSH（不提供 `allowHostedMention` 开关）。
  - 一期不做 `allowReplyWake` / `repliesToMe`、不改 `orchestrator.ts` 在线 `@` 提示文案、不做 webhook、不做 WS。

---

## 2. 现状与约束（已核实源码）

1. **外部通道现有限流与轮询（`apps/server/src/api/ext.ts`）**：
   - `READ_PER_MIN = 120`、`WRITE_PER_MIN = 20`、`ADMIN_PER_5MIN = 30`（L69-93），目前**无并发 wait 上限、无日写限**。
   - `GET /api/ext/chats/:id/wait`（L1528-1635）内部每 400ms 轮询 SQLite（L1608）。
2. **`@handle` 与幂等（`core/strategy.ts` / `api/ext.ts` / `core/repo.ts`）**：
   - `toExtMessageDto`（`ext.ts:184-213`）已提供 `sender: { kind, id, name, handle, external }` 与 `mentionsMe: boolean`（L207）。
   - `findDedupedExternalMessage`（`repo.ts:1645-1656`）支持同群同 agent 最近 200 条内按 `clientMsgId` 精确幂等回放。
3. **跨仓与前置依赖**：依赖 `v1.16.0`（R4a 在线心跳）与 B3 `wait` 超时实测；插件侧修改 `dsh-podchat-ext` 需六月重启 DSH 宿主生效。

---

## 3. 方案

### 3.1 PodChat 服务端改动（零 schema 变更）

1. **内存事件分发器（`apps/server/src/core/ext-events.ts`）**：
   - 在消息定稿统一出口与 `deleteChat` 发出轻量事件 `{ type: 'message_final' | 'chat_deleted', chatId, seq, senderKind, senderId }`；同步优化单群 `/api/ext/chats/:id/wait` 改走事件唤醒 + 2s 兜底校验，淘汰 400ms 轮询。
2. **并发长连接硬限额（`core/ext-presence.ts` 扩展）**：
   - 按 `agentId` 统计活跃 `/wait` + `/events/wait` 总数（配合单条连接硬超时 `timeoutSec + 5s` 槽位回收）；超过上限 **`MAX_CONCURRENT_WAITS = 8`** 立即返 `429 { error: 'EXT_TOO_MANY_WAITS', max: 8 }`。
   - 在线态统一服从 `v1.16.0` 的 `ONLINE_LEASE_MS = 35_000` 短租约（`/events/wait` 进入授 35s，插件后台每 20s 并发发 `POST /api/ext/heartbeat` 续租，NAT 半开 35s 内必翻离线）。
3. **服务端日写限兜底（`api/ext.ts` + `core/external.ts`）**：
   - 新增配置 `external.msg_per_day`（默认 `500`，范围 `10..5000`，存于 `settings.value_plain`）；
   - 按 `(YYYY-MM-DD, agentId)` 计数并原子落盘（与 `v1.16.1` 同套互斥原子写工具），在 `POST /api/ext/chats/:id/messages`（幂等重放不扣额度）超限时返 `429 { error: 'EXT_DAILY_WRITE_LIMIT', limit, retryAfterSec }`。
4. **新增聚合事件长轮询 `GET /api/ext/events/wait`（先挂监听再初扫防漏）**：
   - 鉴权：`authenticate(req)`，耗 1 read 配额，受 `MAX_CONCURRENT_WAITS = 8` 限额并登记 `enterExtWait(agent.id, waitToken, now)`（与 `v1.16.0` R4a 35s 短租约联动）。
   - 参数校验：
     - **`cursors`（必传）**：格式为 `cursors=init`（冷启动模式：立即返回该外部 agent 已加入的全部未归档群当前 `{ latestCursors: { [chatId]: latestSeq } }`，不挂起）或 `chatId1:seq1,chatId2:seq2`（最多 50 群，非成员群静默过滤或标 `removedChats`；**缺失或格式非法一律返 `400 EXT_BAD_CURSORS`**，绝不隐式读取/修改服务端 `cursors` 表）；
     - `mentionsOnly`：`'1' | '0'`（默认 `'1'`）；
     - `timeoutSec`：`1..240`（默认 `55`）；`limit`：`1..50`（默认 `20`）。
   - **零漏事件执行序**：
     1. 校验通过后，**第一步先向 `ext-events.ts` 注册临时监听器**，把回调中到来的匹配事件暂存到局部数组 `buffered[]`；
     2. **第二步执行 SQLite 初扫**：按 `cursors` 查各群 `seq > clientSeq` 且 `seq <= readCap(chat)` 的已定稿消息（当 `mentionsOnly === '1'` 时只保留 `mentionsMe === true`）；
     3. **第三步去重合并**：将初扫结果与 `buffered[]`（复查 SQLite 拿完整 DTO）按 `(chatId, seq)` 去重排序；若非空立即解绑监听器返回 `{ reason: 'messages', events, nextCursors, serverTime }`；
     4. **第四步挂起等待**：若空则保持监听，任一匹配定稿事件到达（经 `50ms` 微聚合或立即返回）或 `timeoutSec` 到期或 `reply.raw.on('close')` 触发，**`finally` 中无条件解绑监听器与调用 `leaveExtWait`**。

### 3.2 `dsh-podchat-ext 2.0` 插件侧唤醒器架构

```mermaid
flowchart TD
  BOOT["启动: 获取单实例锁 .wake.lock + 校验 wake-state.json(v1)"] --> INIT{"存在未登记的白名单群或状态重建?"}
  INIT -->|是| CINIT["GET /api/ext/events/wait?cursors=init 落盘 latestSeq (不重放历史)"]
  INIT -->|否| LOOP["长轮询 GET /api/ext/events/wait?cursors=...&mentionsOnly=1&timeoutSec=55"]
  CINIT --> LOOP
  LOOP --> E{"收到新事件?"}
  E -->|timeout / 网络错| BACKOFF["指数退避 (1s..30s+jitter) 重连"]
  BACKOFF --> LOOP
  E -->|messages| GATE["硬过滤: allowChats 白名单 && sender.kind==='user' && mentionsMe===true"]
  GATE -->|不通过| ADV["推进本地 lastProcessedSeq 原子落盘"]
  GATE -->|通过| DEB["单群 2s 去抖合并槽 + 单群并发=1 串行锁"]
  DEB --> LIM{"本地单群日限<=30 && 全局日限<=100?"}
  LIM -->|超限| SKIP["记告警日志并推 seq"]
  LIM -->|通过| INT["落盘 pendingIntent(status='calling_dsh', clientMsgId)"]
  INT --> DSH{"已有 dshSessionId?"}
  DSH -->|有| FU["DSH followup (遇 404/失效则新建覆盖绑定)"]
  DSH -->|无| NEW["DSH 新建会话并原子落盘绑定"]
  NEW --> FU
  FU --> CACHE["原子落盘 pendingIntent(status='reply_ready', replyText)"]
  CACHE --> SAY["POST /api/ext/chats/:id/messages (带确定性 clientMsgId, replyTo=末条触发id, trigger='none')"]
  SAY --> DONE["清 pendingIntent + 更新 lastProcessedSeq & dailyCount 原子落盘"]
```

关键鲁棒性细则：
1. **单实例保护**：启动时在插件状态目录创建 `.wake.lock`（写 `{ pid, startedAt, leaseUntil }` 并每 15s 续期）；检测到其他存活 PID 持有未过期租约时拒绝启动第二个唤醒循环（防止双开重唤）。
2. **状态文件版本与崩溃恢复（`wake-state.json`，`tmp -> rename` 原子写）**：
   - 顶层含 `version: 1`；若读取失败/版本不符，改名备份 `.corrupt.<ts>` 并走 `cursors=init` 冷启动基线；
   - **两阶段 `pendingIntent` 结构与崩溃恢复语义**：
     ```json
     {
       "chatId": "01...",
       "batchMaxSeq": 42,
       "replyTo": "01...",
       "clientMsgId": "wake-<sha256-32>",
       "status": "calling_dsh | reply_ready",
       "replyText": "（仅 reply_ready 阶段写入的 DSH 最终回复文本，截断 <= 4000 字）",
       "createdAt": 1797700000000
     }
     ```
     - 调 DSH 前先原子写 `status: 'calling_dsh'`（不含 `replyText`）；
     - **DSH 成功返回回复后、发 `POST /api/ext/chats/:id/messages` 前，立即原子更新为 `status: 'reply_ready'` 并持久化 `replyText`**；
     - 启动恢复规则（零歧义）：
       - 见 `status === 'reply_ready'` 且 `replyText` 非空 → 直接用原 `clientMsgId` + `replyText` 重放 `POST /api/ext/chats/:id/messages`（命中 PodChat 200 条幂等窗，既不丢回复也不双发），成功后清 `pendingIntent` 并推进 `lastProcessedSeq`；
       - 见 `status === 'calling_dsh'`（崩溃在 DSH 返回前，无回复缓存）→ **绝不重调 DSH（防重复扣费/副作用）**，直接写告警日志放弃该 intent 并推进 `lastProcessedSeq` 到 `batchMaxSeq`。
   - DSH 失败/超时：回写一条简短错误回执（带 `clientMsgId`，仅 1 次）并推进 `lastProcessedSeq`；自然日切换时自动归零 `dailyCount`；
   - PodChat 会话段切换（`sessionId` 改变）：保持同一 `dshSessionId`（严守一对一常驻绑定），在送给 DSH 的消息前附注 `[PodChat 已切入新会话段]`。
3. **默认全关白名单**：`wake.enabled = false`、`wake.allowChats = []`（固定默认，绝不自动扫描未授权群）、`wake.debounceMs = 2000`、`wake.maxPerChatPerDay = 30`、`wake.maxGlobalPerDay = 100`、`wake.replyTrigger = 'none'`。

### 3.3 二期 Webhook 契约预留（本版不实施）

一期长轮询稳定后按需评估：插件仅监听 `127.0.0.1:<随机端口>` + PodChat 强校验回环 URL + HMAC-SHA256 签名，100% 复用一期绑定/去抖/保命闸。

---

## 4. 迁移 / 回滚

- **迁移**：PodChat 侧零 schema 变更（维持 v14），完全兼容旧版 `dsh-podchat-ext 1.2.0`。
- **回滚**：插件 `wake.enabled = false` 一秒退回纯被动 11 工具模式；PodChat 侧回退新端点即可。

---

## 5. 验收标准

### 5.1 PodChat 服务端验收（新增 `scripts/accept-ext-events-wait.mjs`，预计 16 项）

1. **`cursors` 参数硬校验**：缺 `cursors` 或格式非法必返 `400 EXT_BAD_CURSORS`；`cursors=init` 立即返全部未归档群 `latestCursors` 且**绝不修改服务端 `cursors` 表**。
2. **初扫与订阅竞态防漏（核心硬断言）**：通过测试钩子在「注册监听之后、SQLite 初扫返回前」插入一条带 `@外部agent` 的定稿消息 → 断言 `/events/wait` 必不漏该消息且按 `(chatId, seq)` 去重仅返回 1 次。
3. **多群单连接唤醒 & 流式不早漏**：50 群压力建群，1 条 `/events/wait?mentionsOnly=1` 在群 #42 收到人类 `@` 时立即返回；普通无 `@` 消息与未定稿流式消息均不触发早退。
4. **并发 wait 硬限额（8）与零监听器泄漏**：同一外部 agent 挂满 8 条 `/events/wait` 成功、第 9 条必返 `429 EXT_TOO_MANY_WAITS`；连续建立并中途 abort 20 条连接后断言事件监听器计数归 0。
5. **半开连接与 R4a 35s 短租约联动**：挂起 `timeoutSec=240` 的 `/events/wait` 期间 `online === true`；模拟 NAT 半开（不发 `/heartbeat` 也不触发 `close`），时钟推进 36s 巡检 → `online` 远早于 240s 翻 `false`；连接硬超时（`timeoutSec + 5s`）后并发槽位自动释放。
6. **服务端日写限兜底**：设 `external.msg_per_day = 3`，外部连续写 3 条成功、第 4 条返 `429 EXT_DAILY_WRITE_LIMIT`（同 `clientMsgId` 幂等重放不扣额度），重启服务后第 4 条仍返 `429`。

### 5.2 插件侧（`dsh-podchat-ext 2.0`）验收（独立脚本，预计 10 项）

1. **冷启动 & 损坏状态重建防历史风暴**：群内已有 10 条旧 `@` → 首次启动或人工写坏 `wake-state.json` 重启 → 0 次 DSH 调用，`lastProcessedSeq` 对齐 `latestSeq`。
2. **单实例锁防双开**：启动实例 1 后启动实例 2 → 实例 2 识别有效 `.wake.lock` 拒绝启动。
3. **2s 去抖 + 一对一常驻绑定 + DSH 404 自动重建**：500ms 内 3 条人类 `@` 合并为 1 次新建；后续 `@` 复用同一 `dshSessionId` 走 `followup`；模拟 DSH 返 404 后自动新建覆盖绑定不丢触发消息。
4. **单群串行 & 仅认人类 `@`**：托管 agent `@`、自己 `@`、其他外部 agent `@` 全部 0 次触发；在途 3s 期间新人类 `@` 排队等结束后 `followup`。
5. **删本地状态受服务端日限兜底 & 两阶段 `pendingIntent` 崩溃恢复**：① 删除 `wake-state.json` 后疯狂触发仍被 PodChat 服务端 `429 EXT_DAILY_WRITE_LIMIT` 拦截；② 模拟在 `status === 'reply_ready'`（已持久化 `replyText`）后、回写前/回写超时崩溃重启 → 重放同 `clientMsgId` 恢复回复且群内仅落 1 条；③ 模拟在 `status === 'calling_dsh'`（无回复）崩溃重启 → **DSH 调用计数不递增**，直接记告警并推进 `lastProcessedSeq`。

---

## 6. 六月拍板与开工前专题补评待办（2026-12-20 12:52 A1/A5）

1. **A1 调序**：本稿目标版本顺延至 **`v1.18.0`**（在 `v1.17.0` `web_fetch` 本地直连与 `v1.17.1` `memory_search` 切词之后实施）。
2. **A5 补评议题（开工前单开一轮，不急于当前）**：六月确认**日后仍有必要支持其他 agent `@` 触发**。因此本版现有 v3 已过审方案作为**基础设施与人类 `@` 闭环基线**保留；待 `v1.14 ~ v1.17` 完成后、`v1.18.0` 正式开工前，再拉小克/小白/小嘎专题研讨**「其他 agent `@` 触发的服务端 hop/人类消息间隔计数与防回声方案」**，合入本稿 v4 并安排人工重启 DSH 宿主窗口后动工。

---

## 7. 变更记录

- **v1（2026-12-20 04:24 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:11 · by 知鱼）**：按首轮三方研讨与全部阻塞项修订，**§0.1 / §0.2 / §1 / §3.1 / §3.2 / §5 / §6 同步**：① 永久删除 `allowHostedMention`（解决 `mentionsOnly=1` 无法判 `maxHop` 漏洞），一期砍掉 `allowReplyWake`/`repliesToMe` 与在线提示改词，固定 `allowChats=[]`；② `/events/wait` 改为「先注册监听 → 再 SQLite 初扫 → 去重合并」消除漏事件竞态，并改为必传 `cursors`（缺失 400、不碰服务端 `cursors` 表）消除与 D3 冲突；③ 新增单 agent 并发 wait 上限（8）与服务端 `external.msg_per_day`（默认 500）日写限兜底防删本地状态绕过；④ 插件侧补单实例 `.wake.lock`、`pendingIntent` 崩溃恢复与损坏状态重建；⑤ 补齐 50 群并发、初扫竞态、半开连接与跨仓重启窗口拍板项。
- **v3（2026-12-20 05:28 · by 知鱼）**：按第二轮对账意见修订，**§0.1 / §0.2 / §3.1 / §3.2 / §5 / §7 同步**：① 补全两阶段 `pendingIntent` 字段结构（`status: 'calling_dsh' | 'reply_ready'` + 持久化 `replyText`）与无歧义恢复规则（`reply_ready` 用 `clientMsgId` 重放不丢回复，`calling_dsh` 直接放弃不重调 DSH）；② 与 `v1.16.0` v3 的 35s 短租约制对齐（长轮询并行每 20s 续心跳，半开 36s 必下线）。
