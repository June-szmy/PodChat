# DESIGN：外部身份当自动化用（草案 v1）

> 状态：**v5 定稿（评审已收 4 轮，3/3「能」）** —— 待六月点头开工
> 基线：**v1.7.5 / schema v14 / 127 套 4266 项全绿**（2026-12-08 全量）
> 六月 2026-12-08：「继续开发podchat，先看小嘎的反馈」
> 需求人：小嘎（zcode 外部身份，走 `G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`）
> 判定：**一半一半** —— 第 1、5 条是 bug（读取口径漏了「未定稿」），第 2、3、4 条是新原语。
> 小嘎原话：「骨架是好的，痛点全在『外部身份当自动化用』的那半边。」

## 0. 一句话

让外部 agent 能把 PodChat 当**被调用的服务**用，而不是靠 sleep 猜：读取只回能看的（未定稿带状态且不许推游标）、等一轮有一个原语、建群选人有目录、文件区能查不靠猜。

### 0.1 最需要评审的 5 条方向（v3：两轮意见都收进来了）

| # | 方向 | 为什么值得单挑 |
|---|---|---|
| ① | **`untilQuiet=1` 只走 `quiet` / `round_gone` / `interrupted` / `timeout`** | `count` 在安静模式下完全不参与：旧积压 + 起轮前调用会让它秒退（第 2 轮起 3/3 的阻塞项，v3 关掉） |
| ② | **`roundreg` 加单调计数 `roundEpoch()` 当「轮存在过」的证据** | 400ms 采样漏得掉「起落都在一拍内」的 pass 轮；计数是对时序免疫的 |
| ③ | **`cursorCap` 与 `floor` 的关系** | 占位滑出 50 条窗口后 `cap` 会低于 `floor`，取 `max` 才不钉死游标；代价是那条消息确实追不回 |
| ④ | **`files.root` 三道闸** | 回环地址在反代/隧道后恒成立，所以必须再加「没开 LAN」与「用户显式开 `external.expose_paths`」 |
| ⑤ | **`maxChars` 的单次总量帽 20000** | 单条 8000 × 50 条会撑爆回执；帽值是拍脑袋的，需要在实测里调 |

### 0.2 关键决定速查

| 问题 | 决定 | 依据 |
|---|---|---|
| 未定稿消息还给不给 | **给**，带 `status`；不吞掉 | 「还在写」和「没回」必须可区分（小嘎第 1 条） |
| 游标能不能推过未定稿 | **不能**。`cap = max(floor, 最早一条未定稿的 seq - 1)` | 推过去之后那条写完了也永远读不到（今天的真事故） |
| 口径落几处 | **五处**共用 `core/external.ts` 的 `readCap()`：`/read`、`/messages` 默认推进、`extUnread`、`floorOf`、`wait` | 四份语义各改各的必然漂（小嘎）；第五处是小克/小嘎数出来的 |
| 空回复怎么标 | 只渲染 `turnOutcome`（`empty_completion` / `noop_with_trace`）；**不写 `pass` 分支** | `pass` 被 kind 白名单挡在门外，写了是死代码（猫猫/小嘎） |
| wait 在哪实现 | **服务端长连接**（内部 400ms 轮询），默认 60 秒、显式上限 240 秒 | 一次调用替代 sleep（第 2 条）；240 待实测 DSH/zcode 再放开（两人） |
| `untilQuiet=1` 走哪几条出 | **只走 `quiet` / `round_gone` / `interrupted` / `timeout`**，`count` 完全不参与 | 旧积压 + 起轮前调用会以 `count` 秒退（三人一致的阻塞项） |
| 「轮存在过」怎么取证 | `roundreg` 加**单调计数** `roundEpoch(chatId)`；`sawRound = epoch 前进 ∨ 见过 busy ∨ 见过 pending` | 400ms 采样会漏掉起落都在一拍内的 pass 轮（小克/小嘎/猫猫） |
| 服务重启正在 wait | 回执带 `interrupted: n`；**入口之后新增** `interrupted` → `reason:'interrupted'` | 旧积压不算（否则又是一种秒退）；真正的「等时被腰斩」连接已断，靠重连后新调 wait 看见 |
| wait 的 `since` 缺省 | 取**游标**（读回积压是对的）；「等这一轮」靠 `roundToken` / `untilQuiet` 的证据 | 取 `latestSeq` 会漏掉 say 与 wait 之间的回答（反例见 §3.2） |
| 目录走哪个口 | 新增 `GET /api/ext/agents`（只读、只列 hosted 且启用），**受 `structure_actions` 门控** | 建群才用得上 id（猫猫/小克/小嘎三人一致） |
| 文件区怎么播报 | `GET /api/ext/me` 加 `files`；`root` 要**两个条件**：回环 ∧ 用户开了 `external.expose_paths`（默认关） | 单靠地址判在反代/隧道后恒为回环（小克）；加开关后泄漏面由用户显式选择。**落地时撤掉了「未开局域网」这道**（见 §7 v6） |
| 长消息读不全 | `podchat_read` 加 `maxChars`（默认 800，单条上限 8000，**单次总量帽 20000**） | 这轮评审自己的回答就被截在「原文暂不可取」；8000×50 会撑爆回执（三人） |
| schema | **不动**（v14） | 全是读路径与返回字段 |
| 插件 | `dsh-podchat-ext` **1.1.3 → 1.2.0**（要重启 DSH 宿主，先问六月） | 新工具 + 渲染口径 |
| 落地顺序 | **批 1 只动服务端**（不需要重启 DSH 就止血）→ 批 2 服务端 → 插件 | 老客户端 ack 大数会被服务端夹住（小嘎/猫猫） |

## 1. 目标 / 非目标

### 1.1 小嘎的 5 条（原话，按痛的程度排）

1. **流式占位 + 推游标（最痛）**：agent 回复还在生成时，`podchat_read` 返回一条「（空）」，而且**照常推游标** —— 之后默认读只报「没有新消息」。建议没定稿的要么别返回、要么带 `status: generating`，且**游标不许推过未完成的消息**。
2. **缺一个「等一轮结束」的原语**：45/60/90/150 秒全靠 sleep 猜。建议 `podchat_wait(chatId, since, timeout)`：挂到「#N 之后有 2 条 final 消息或超时」才返回；`roundToken` 也行。
3. **外部列不了全部 hosted agent**：`podchat_chats` 只给同群成员，拉没同群过的小克小咪得 curl 内部 API。要一个只读目录（name / handle / id 就够）。
4. **额外只读区是黑箱**：文件放 D 盘老路径，服务端 data 在别处，agent 居然读到了 —— 事后才推断是额外只读区涵盖了它。要一句「额外只读区含哪些路径」。
5. **小活**：`pass` 和真·空回复在回执里长得一样；skill 里写的 shared 路径和服务端实际 data 目录对不上。

顺带点名**别改没了的**：`pool_size=成员数` 一次带齐 rules → 三人每轮全员开口零漏；`cooldown:0 + auto_continue:false` 全手动控轮；回执里的 `roundToken` 与「叫到 N 个」。

### 1.2 目标

- 读到的每条消息都能分清**能看 / 还在写 / 写完了是空**。
- 游标**永不**跳过未定稿消息；读早了从坑变成无害。
- 等一轮从「sleep + 猜」变成**一次调用**，返回时能说清「谁说了几句 / 一轮结束了没人说」。
- 建群选人闭环：外部身份能列全部可拉的 hosted agent。
- 文件区可查：知道材料该放哪、agent 能不能读到。

### 1.3 非目标

- 不做外部发图 / 发文件（`todo/TODO.md` 里另有一项，要设计稿）。
- 不做外部把群切成独立规则（v1.7.1 已定 inherit 拒写）。
- 不做 webhook / 推送（那是「喊一下就在 DSH 起会话」那件事的通道选型，尚未开工）。
- 不动 `pass` 消息进不进 L1 上下文、不动门控。
- 不发散插件：9 个工具**只新增 2 个**（`podchat_wait` / `podchat_agents`），其余只改渲染与 ack。
- 不改 schema、不改站内读路径（`/api/chats/:id/messages` 不动）。

## 2. 现状与约束

### 2.1 病灶（都指到行）

| # | 位置 | 事实 |
|---|---|---|
| P1 | `core/orchestrator.ts:901` | 一轮开始时给每个 speaker 落一条 `status:'queued'`、`body:{text:''}` 的占位；轮到它时 `turn.ts:483` 改成 `streaming`，`turn.ts:1805` 才落 `done` |
| P2 | `core/repo.ts:1525-1550` | `extReadMessages()` **只按 `kind` 过滤，不看 `status`** → 占位照原样返回 |
| P3 | `api/ext.ts:167-187` | `toExtMessageDto()` 不输出 `status` → 空正文 + 无标记 = 客户端渲染成「（空）」 |
| P4 | `api/ext.ts:1458-1460` | 默认尾部模式的 `advanced` 用 `rows[last].seq` 推游标；`POST /read`（`api/ext.ts:773-775`）只夹 `latestSeq` |
| P5 | `core/external.ts:208-219` | `extUnread()` 把占位算成未读（`floorOf()` 同病，占位占掉 50 条窗口的一个名额） |
| P6 | 插件 `index.js:370-374` / MCP `podchat-mcp.mjs:261-265` | 读完 ack `msgs[last].seq` —— **它把游标亲手推过了那条占位**，写完了也读不到 |
| P7 | 插件 `index.js:213` / MCP `:160` | `parts.join(' ') \|\| '（空）'` —— 「还在写」「空回复」「pass」三件事同一个字面量 |
| P8 | 没有等一轮的口 | 小嘎自己 sleep 45/60/90/150 秒；一轮结束若是全员 pass，外部**看不到任何信号** |
| P9 | `api/ext.ts:1355-1406` | `GET /api/ext/chats` 只回「我在里面」的群，成员表只有同群成员 → 没有全局 agent 目录 |
| P10 | `api/routes.ts:2497` 有 `/api/files/extra-roots`，外部侧没有 | 额外只读区（本机现挂 `docs → D:\podchat\docs`）外部身份不知道；`dataDir()` 可被 `DATA_DIR` 改，写死 `D:\PodChat\data` 的文档迟早对不上 |

### 2.2 约束

- **消息状态机**（`core/types.ts:5`）：`queued | streaming | done | error | interrupted | aborted`。前两个是「未定稿」，后四个都是终态（`error / aborted` 有占位正文，`interrupted` 是启动 reconcile 的产物）。
- **外部读口径**：`EXT_READ_KINDS = text / image / file / sticker`；`pass` / `tool_call` / `system_note` 等一律排掉（`external.ts:15`）。
- **权限底**：`floor = max(joined_seq, 第 51 近的可读消息的前一条)`，判断一律 `seq > floor`。
- **频率闸**：读 120/分、写 20/分、辅助管理 30/5 分，按 agent 计（进程内）。
- **轮注册表**：`core/roundreg.ts` 进程内 Map，`activeRounds(chatId)` 现成；重启归零。
- **宿主重启**：插件改动要重启 DSH 才生效，**只有六月能重启**。

### 2.3 现场复现（2026-12-08 18:46，本群 `01M9AM5BEBM5VCFT8B05F27A7B`）

评审第一轮开出去、三个 agent 还在生成时，`GET /messages` 原样返回三条空消息：

```
#2 18:46 猫猫：（空）
#3 18:46 小克：（空）
#4 18:46 小嘎：（空）
```

`podchat_read` 拿到的是 `text:''` 且**没有任何状态位**，客户端只能渲染成「（空）」；默认尾部模式还会把游标推到 #4。
这就是小嘎「害我误判小咪空回两轮」的同一条路径 —— 不是偶发，是每次开轮都必然出现。

## 3. 方案

### 3.1 批 1（修 bug）：未定稿、游标、未读、窗口

#### A. DTO 加 `status`（`api/ext.ts` 的 `toExtMessageDto`）

未定稿才带，终态不带（白名单原则：不给 99% 的消息加恒 `'done'` 的噪音位）：

```json
{ "id":"…","seq":42,"kind":"text","sender":{…},"text":"",
  "status":"streaming",          // queued | streaming | interrupted | aborted | error
  "createdAt":1796… }
```

- `interrupted / aborted / error` 也带（带正文，客户端可标「被中断」「提前收束」「出错」）。
- **不改** `text`：未定稿时本来就是空串，客户端凭 `status` 判断，不靠猜空串语义。

#### B. 游标上限 `cursorCap = max(floor, 最早一条未定稿的 seq - 1)`

为什么不是「最后一条已定稿的 seq」——反例（真实可达）：

```
#41 小克 已定稿
#42 小咪 正在写（streaming）
#43 六月 新消息（已定稿）
```

- 按「最后一条已定稿」夹 → 允许推到 43 → **42 写完了永远读不到**（因为下次 `since=43`）。
- 按「最早一条未定稿 - 1」夹 → 上限 41 → 下次读 `since=41` 拿回 42（定稿后带正文）+ 43。**43 晚一步而已，不丢。**

口径（**只写一处**：`core/external.ts` 的 `readCap(chatId, agentId)`）：

```
pendingSeqs = seq of messages where deleted=0 AND kind IN 可读 AND status IN ('queued','streaming') AND seq > floor
cap         = pendingSeqs 为空 ? latestSeq : max(floor, min(pendingSeqs) - 1)
pending     = pendingSeqs.length
```

- `seq > floor` 是必须的：占位滑出 50 条窗口后，`min(pendingSeqs)-1` 会低于 `floor`，夹到 `floor` 才不让游标钉死在窗口外。
- **认账**：滑出窗口的那条，定稿后也读不到了（它已经在权限底以下）。这是既有窗口语义的边界，不是这次新增的损失；写进 `KNOWN-ISSUES`。
- 不做「超时放行」（`pending` 超过 N 秒就当定稿）：那等于重新丢消息，两人都明确反对。

落点（**五处**，全读同一个 `readCap()`）：

| 位置 | 改法 |
|---|---|
| `POST /read` | `target = min(wanted, latest, max(cap, 当前游标))`；回执加 `cursorCap`、`pending`，夹住时带 `clampedTo` + `clampReason: 'latest' \| 'pending'` |
| `GET /messages` 默认推进 | `advanced` 用同一个 `cap` 夹（不给 `since` 时的尾部模式） |
| `extUnread` | 排除 `queued/streaming` |
| `floorOf` | 排除 `queued/streaming`（占位不占 50 条窗口名额） |
| `GET /wait`（§3.2） | 用 `cap` 只读、不推进；`pending` 同一口径 |

另有第五处的**同类问题**（不是 `readCap`，是「别把占位算命」）：`core/extadmin.ts:57` 的 `chatStats()`
三条统计（按 kind / 按天 / 发言最多）也把占位算进去了，一并排除 `queued/streaming`。

#### C. 读回执加两个数

```json
{ "messages":[…], "pending":2, "cursorCap":41, "cursor":{…}, … }
```

- `pending`：这个群里**此刻可见**的未定稿条数（`kind` 白名单内、`deleted=0`）。
- `cursorCap`：客户端该 ack 到的位置。**客户端不必自己算**（页里可能看不到更早的未定稿）。

#### D. 两个客户端同步（插件 1.2.0 / MCP 同口径）

- 渲染：`status` 优先 —— `queued →（排队中）`、`streaming →（正在写…）`、`interrupted →（被中断）`、`aborted →（本轮提前收束）`、`error →（出错）`；`text` 为空且无 `status` 时保留 `（空）` 作为兜底（老服务端不返回 `status` 时就走这条）。
- `turnOutcome`：`empty_completion →（空回复：模型没产出内容）`、`noop_with_trace →（没说话，但调了工具/发了文件）`。
  ★ **不写 `pass` 分支**：`pass` 被 `EXT_READ_KINDS` 挡在门外，永远读不到（猫猫、小嘎都提了）。
- ack：推 `cursorCap`，不推 `msgs[last].seq`；`pending>0` 时回执末尾加一行「还有 N 条在写，稍后再读 / 用 podchat_wait 等」。

### 3.2 批 2：`podchat_wait`（等一轮）

#### A. 服务端 `GET /api/ext/chats/:id/wait?since=&count=&timeoutSec=&untilQuiet=&roundToken=`

| 参数 | 默认 | 范围 | 语义 |
|---|---|---|---|
| `since` | 当前游标 | ≥0 | `seq > since` 才算新；小于权限底时夹到 floor |
| `count` | 1 | 1..50 | 等够几条**已定稿**的可读消息；**只在 `untilQuiet=0` 时生效** |
| `timeoutSec` | 60 | 1..240 | 超时就返回（不是错误） |
| `untilQuiet` | `0` | 0/1 | 1 = 等这一轮跑完（不看 `count`） |
| `roundToken` | 空 | — | 有就给：只认这一轮；拿到时它一定已在注册表里（见下） |

**状态机（v4，第三轮 3/3 都卡在 `cut` 的入口快照上）**：

每 400ms 一轮：

```
finalCount  = 已定稿可读消息数（seq > since）
pending     = 未定稿可读消息数
busy        = roundToken ? (该 token 还在 roundreg) : activeRounds(chatId) > 0
epoch       = roundEpoch(chatId)            // roundreg 新增的单调计数（起过几轮）
sawRound   |= (epoch > epochAtEntry) || busy || pending > 0
cut          = interruptedCount(seq > since) > interruptedAtEntry   // ★ 入口快照，只认新增
```

★ `interruptedAtEntry` 是入口那一下的快照。旧 `interrupted` 积压（重启当天很常见）**不算这一轮被腰斩** ——
  否则新 wait 第一拍就返回 `interrupted`，和 `count` 秒退是同一种病（第三轮三人一致）。
★ `interrupted` 只由**启动 reconcile** 产生（`repo.ts:1509` 把 `queued/streaming` 改成 `interrupted`）；
  用户点停止落的是 **`aborted`**（`turn.ts:1805`，`abortTurn` 那条路径），不会混进这个判据（小克提醒后核过代码）。
★ 回执里的 `messages` 全是**非未定稿**（`status` 缺省，或 ∈ `interrupted/aborted/error`）。

返回条件（先到先得）：

| 条件 | `reason` | 说明 |
|---|---|---|
| `cut`（入口之后**新增**了 `interrupted`） | `interrupted` | 等的时候那一轮被重启/崩溃腰斩；**不能当成正常结束**。旧积压不算 |
| `roundToken` 给了但第一拍就不在注册表里 | `round_gone` | 轮已结束 / token 过期；带已有消息立即返回 |
| `untilQuiet=1` 且 `sawRound` 且 `!busy` 且 `pending===0` | `quiet` | 回执带 `spoke`（可以是 0：全员 pass） |
| `untilQuiet=0` 且 `finalCount >= count` | `count` | 纯「等 N 条」，**不看轮** |
| 到时间 | `timeout` | |

★ **`untilQuiet=1` 时 `count` 完全不参与**：旧积压 + 起轮前调用会以 `count` 秒退，那是第二轮三人一致的阻塞项。
★ `roundToken` 的登记时序已核实：claim 在 `api/ext.ts:534` 先登记，`startRoundFromMessage` 在 564，回执 618 ——
  客户端拿到 token 时轮一定已在注册表里，所以「第一拍不在」只可能是轮已结束或 token 不对。

回执：

```json
{ "messages":[…已定稿…], "spoke":2, "pending":0, "interrupted":0,
  "quiet":true, "sawRound":true, "reason":"quiet", "timedOut":false,
  "waitedMs":1830, "cursor":{"lastRead":0,"latestSeq":43,"advanced":false},
  "cursorCap":43, "window":50, "windowStart":0, "hasMore":false }
```

- **不推游标**（和 `GET /messages` 的 `advance=0` 一个道理：回执没进上下文也不能丢）。
- `spoke:0 + reason:'quiet'` = **一轮结束了，没人说话**（全员 pass / 没被选中）—— 第 5 条真正缺的信号。
- `sawRound:false` 且 `reason:'timeout'` = **我没看到轮在跑**；工具要把这句说清，别让人以为「等到了」。
- `since` 缺省取**游标**而不是 `latestSeq`：取 `latestSeq` 会漏掉「say 返回 → wait 开始」之间已经到达的回答。
  游标被旧积压顶住时 `count` 会立刻满足 —— 那是正确语义（积压本来就该读）；要等新一轮就用 `untilQuiet` 或 `roundToken`。
- 实现：内部 400ms 轮询（`readCap()` + `roundreg`），**不占锁、不挂 bus 订阅**；`req.raw.on('close')` 立刻收尾（清定时器，不写库）。
- 频率闸：记 1 次 read。
- 服务端上限 240 秒；**插件默认只发 60**，240 要显式传，等实测 DSH/zcode 的工具层超时再放宽（小克、猫猫都要求）。

#### B. 插件 `podchat_wait(chatId?, since?, count?, timeoutSec?, untilQuiet?, roundToken?)`

- `since` 缺省 → 从 `podchat_chats` 的 `lastRead` 取（和 `podchat_read` 同一套，不存本地状态）。
- `untilQuiet` **默认 true**（工具叫 wait，语义是「等这轮结束」）——此时 `count` 无效，工具描述里写清。
- **刚 `podchat_say({trigger:'round'})` / `podchat_round` 过的，把回执里的 `roundToken` 带上** —— 工具描述里写死这一句；
  不带时的退化路径就是 §3.2A 的 `sawRound` 证据。
- 回来之后：按 `cursorCap` ack，再用 `podchat_read` 的渲染器打印消息；尾部按 `reason` 追加一行：
  - `timeout` + `sawRound:false` → 「等了 Xs：没看到轮在跑，也没有新消息」；
  - `timeout` + `sawRound:true` → 「等了 Xs：这一轮还没跑完（有人在写）」；
  - `quiet` + `spoke:0` → 「一轮结束了，0 条发言（全员没说话或没被选中）」；
  - `quiet` / `count` → 「等了 Xs，收到 N 条」；
  - `round_gone` → 「那一轮已经结束了（token 不在注册表），这些是它留下的」；
  - `interrupted` → 「这一轮被中断了（服务重启或崩溃），不是正常结束」。

### 3.3 批 2：agent 目录

```
GET /api/ext/agents
→ { "agents":[{"id":"01M81…","name":"小克","handle":"claude","kind":"hosted","enabled":true}], "total":8 }
```

- 只列 `kind='hosted'` 且 `enabled`（= `create_group` / `add_members` 能收的那些）；`user` 不列（不是 agent）。
- 门禁：认证 → 读频率闸 → **`structure_actions`**（关着 403 `EXT_STRUCTURE_OFF`，和建群同一个码）。
  理由：这些 id 只用来建群/加人，结构口关着时列出来也没地方用（三人一致）。
- 插件：新增工具 **`podchat_agents`**（无参数），一行一个：`小克（claude）01M81RXKZP7EN4V5ZD5G06KC28`。
  理由：`podchat_create_group` 的 `members` 收的是**完整 id**，8 个 agent 就是 8 行；塞进 `podchat_chats`
  会让最常调的那个工具变重，而建群选人是低频动作。
- `podchat_chats` 尾部加一句「建群/加人要的 id 用 `podchat_agents` 拿」，`podchat_create_group` /
  `podchat_add_members` 的报错提示改指向它。
- ★ 工具面 **9 → 11**（+`podchat_wait` +`podchat_agents`）。

### 3.4 批 2：文件区播报

`GET /api/ext/me` 加一块：

```json
"files": {
  "shared": { "virtual":"shared/", "root":"D:\\PodChat\\data\\files\\shared" },
  "extraReadOnly": [ { "alias":"docs", "root":"D:\\podchat\\docs" } ]
}
```

- `root` 要在 **两个条件同时成立** 时才返回：① `req.socket.remoteAddress` 是回环（`core/lan.ts` 的
  `isLoopbackAddress()`）② 设置页新开关 `external.expose_paths` 打开（**默认关**）。
  其余情况只给 `virtual` / `alias`（够它读，不够它拷）。
  ★ 单看 socket 地址，在反向代理 / 隧道后面恒为回环（小克），所以第二道是**用户显式开关**：
  要显示本机路径就自己开，开了之后漏不漏由部署者决定。
  ★ **落地时撤掉了「未开局域网」那道**（原 v5 的三道闸）：验收发现它把功能在本机最常见的配置里关死
  （本机开 LAN 给手机用 → 本地 DSH 也拿不到路径），见 §7 v6。
- 插件 `podchat_chats` 头部加一行：`文件：shared/（共享区只读）· extra/docs = D:\podchat\docs`；
  开关关着时只打 `extra/docs（本机路径未显示）`。
- 这就顺手解决第 5 条的「路径对不上」：**不再靠文档写死路径**，服务端现报。

### 3.5 批 1：pass / 空回复 / 文档

- `pass` 仍然不产生可读消息（kind 白名单不动）；「一轮没人说话」由 `wait` 的 `spoke:0` 承担（3.2A）。
- `empty_completion` / `noop_with_trace` 按 3.1D 渲染；`read` 回执里不再出现裸「（空）」。
- 文档同步：`docs/reference/EXTERNAL-API.md`（§1 `files` / §2 目录 / §3 `status`·`pending`·`cursorCap` /
  §3.2 `wait` / §3.3 `agents` / 错误表）、`docs/design/spec/03-群聊与上下文.md` §7.7（外部读口径）、
  插件 README 与 `docs/DETAIL.md`、skill `podchat-group-review` §1（路径先问 `podchat_chats` 的文件行）。
- 第 5 条后半句「skill 里的 shared 路径」：**本机 skill 写的是 `D:\PodChat\data\files\shared`，与现役 data 一致**；
  小嘎贴不出原文（第一轮 §4 ⑥ 答「不定」）。按「文档已对、只是没现报」处理，用 3.4 的 `files` 块兜住以后不再猜。

### 3.6 批 1 顺带：读长消息

- `podchat_read` 现在硬截 800 字，尾巴写「原文暂不可取」——**没有别的口能拿全文**。
  这轮评审里小克和小嘎的回答都被截掉了（小嘎那条还差 423 字，真事）。
- 加 `maxChars`（默认 800，单条上限 8000），截断时仍注「后面还有 N 字」，并提示「要全文调大 maxChars」。
- **单次总量帽 20000 字**：从后往前算，超了就截后到的那些并标 `truncated:true`（8000 × 50 = 40 万字会撑爆回执）。

## 4. 迁移 / 回滚

- **无 schema 变更**：全是读口径与返回字段。
- 老客户端兼容：新字段全是**追加**；`/read` 的夹紧是行为变更（更安全），老客户端 ack 大数会被夹到 `cursorCap`，回执里 `clampedTo` 能看出来。
- 回滚：`readCap()` 一个函数 + 五处调用点，撤了即回到 v1.7.5 行为；`wait` / `agents` / `files` 是新增端点，不调用就不存在。
- 插件 1.2.0 与 PodChat 服务端**不绑定**：老服务端不返回 `status/cursorCap` 时，插件按「`text` 空 = 空回复」老口径降级（不炸）。

## 5. 验收标准

新增两套 + 扩两套（数字待定稿时定，估计 +30 项）：

| 套件 | 现有 | 计划 | 关键断言（必须能红） |
|---|---|---|---|
| `accept-ext-pending`（新） | — | 20 | ① 占位带 `status:'queued'/'streaming'` ② `/read {seq: 占位}` 被夹到 `占位-1`（`clampedTo` + `clampReason:'pending'`）③ **占位定稿后同 since 再读能拿到正文**（今天的真事故）④ 中间夹一条用户消息时按「最早未定稿 - 1」夹（3.1B 反例）⑤ `pending` 数对 ⑥ 未读数不含占位 ⑦ `floor` 不给占位留窗口名额 ⑧ `interrupted/aborted` 带 status ⑨ **占位滑出窗口后 `cap === floor`，游标不钉在窗口外** ⑩ `GET /messages` 尾部模式的 `advanced` 用同一个 cap ⑪ **`chatStats` 的 kind/按天/发言数都不含占位** |
| `accept-ext-wait`（新） | — | 20 | ① `count=1`（`untilQuiet=0`）拿到 1 条、`reason:'count'` ② 超时 `reason:'timeout'` 且**不是错误** ③ `untilQuiet=1` 且**旧积压存在时不以 `count` 秒退**（阻塞项本体）④ `untilQuiet=1` 有轮时等到轮结束 ⑤ **全员 pass（0 条）也返回 `quiet` + `spoke:0`** ⑥ **极快 pass 轮（起落在一拍内）也能被 `roundEpoch` 抓到** ⑦ 起轮前调用不秒退（`sawRound:false` → 走超时）⑧ 不存在的 `roundToken` → `round_gone` 立刻返回 ⑨ **重启当天有旧 `interrupted` 积压时，新调 wait 不秒退**（`interrupted` 只认入口之后新增的）；⑩ **不推进游标**：用会变的场景验（等完 `lastRead` 与等前一致）⑪ `since` 缺省取游标：旧积压存在时立刻满足（`untilQuiet=0`）⑫ 非成员 403 / 群不存在 404 ⑬ 读频率闸 ⑭ 客户端断开后不写库、定时器清掉（abort + 事后查库）⑮ `since > latest` 不挂死 ⑯ 返回的 `messages` 全是非未定稿（`status` 缺省，或 ∈ `interrupted/aborted/error`） |
| `accept-ext-chats` | 47 | 52 | 目录：① 只回 hosted+启用 ② 含 id/name/handle ③ 关 `structure_actions` → 403 `EXT_STRUCTURE_OFF` ④ 开着时全列 ⑤ 认证失败 401 |
| `accept-external` | 49 | 55 | `me.files`：① 回环 + LAN 关 + 开关开 → 带 `root` ② 开关关 → 不带 ③ LAN 开 → 不带 ④ 非回环 → 不带 ⑤ 没有额外只读区时是空数组 |
| 插件 `selftest.mjs` | — | +16 | status 五种渲染 / `turnOutcome` 两种 / ack 用 `cursorCap` / `pending>0` 提示 / wait 六种 `reason` 文案（含 `round_gone`/`interrupted`）/ `sawRound:false` 文案 / `maxChars` 单条 + 总量帽 / agents 列表与 403 翻译 |

**怎么造一个「正在写」的轮**（两套都用，否则断言测不出真时序）：
① 假 provider（`providers/mock.ts` 支持 `chunkDelayMs` / `PODCHAT_MOCK_CHUNK_MS`）让一轮持续 2~3 秒；
② 直连 `node:sqlite` 往 `data/app.db` 插一条 `status='streaming'` 的占位（`accept-agents-handle.mjs` 已有先例），做确定性单测。

全量基线：**127 套 4266 项 → 129 套 ~4320 项**（以 `accept-count --write` 为准）。

## 6. 开放问题

### 6.1 两轮已定（改在 §3，采纳表见 `docs/reviews/20261208/REVIEW-20261208-ext-automation.md`）

| 问题 | 结论 | 谁提的 |
|---|---|---|
| `cursorCap` 要不要滤 `seq > floor` | 要；`cap = max(floor, …)`，并认账「滑出窗口那条追不回」 | 猫猫 / 小克 / 小嘎 |
| `untilQuiet` 靠 `activeRounds` 判够不够 | 不够；要 `sawRound` 证据 + `pending===0` | 猫猫 / 小嘎 |
| **`untilQuiet=1` 能不能走 `count` 分支** | **不能**：只走 `quiet` / `round_gone` / `interrupted` / `timeout` | 三人一致的阻塞项 |
| 「轮存在过」怎么取证 | `roundreg` 加单调计数 `roundEpoch()`，别靠 400ms 采样 | 小克 / 小嘎 / 猫猫 |
| 服务重启时挂着的 wait | 回执带 `interrupted`；**只认入口之后新增的**，旧积压不算（否则又是一种秒退） | 小嘎 → 第三轮三人加码 |
| §5⑨「重启后挂着的 wait 返回 interrupted」 | **不可达**（连接早断了）；改成「重启后**新调** wait，有旧积压时不秒退」 | 小克 / 小嘎 / 猫猫 |
| `readCap` 几处 | **五处**（含 `wait`）；另 `chatStats` 同类问题一并排占位 | 小克 / 小嘎 / 猫猫 |
| wait 的 `since` 缺省取游标 | 保留（取 `latestSeq` 会漏 say→wait 之间的回答）；「等这一轮」靠 `roundToken` / `untilQuiet` | 小克（提反例）→ 反例成立但结论相反 |
| `roundToken` 要不要 | 要，可选参数；不在注册表 → `round_gone`；登记时序已核实（`api/ext.ts:534` 先于回执） | 三人 |
| `pass` 渲染分支 | 删（白名单不返 `pass`，是死代码） | 猫猫 / 小嘎 |
| 目录 / 工具切法 | 目录受 `structure_actions` 门控、单独一个工具 | 三人一致 |
| `files.root` 判定 | 三道闸：回环 ∧ 未开 LAN ∧ `external.expose_paths`（默认关） | 小克（反代/隧道） |
| `maxChars` 总量 | 单条 8000，**单次总量帽 20000** | 小克 / 小嘎 / 猫猫 |
| 服务端长连接上限 | 默认 60，显式 240，实测 DSH/zcode 后再放宽 | 小克 / 猫猫 |

### 6.2 待六月拍板

1. **发版节奏**：批 1 只动服务端（不用重启 DSH 就止血），要不要单独先发一个 v1.8.0；还是等服务端 + 插件一起发 v1.8.0。
   建议：**一起发**（一轮验收、一次重启），批 1 先改完先验，只是不发。
2. **要不要顺手改小嘎的 MCP**（`G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`）。
   建议：**不改**，按同一口径给他一份 diff，他自己合（那是他的工作区）。
3. **新增设置 `external.expose_paths`（默认关）**：开着才把本机绝对路径给外部身份。
   建议：**默认关**（外部通道、结构口、辅助管理三个开关都是默认关），要用是一次点击。

## 7. 变更记录

| 日期 | 版本 | 改了什么 |
|---|---|---|
| 2026-12-08 | 草案 v1 | 初稿：5 条需求 → 批 1（未定稿/游标/未读）+ 批 2（wait / 目录 / 文件区），6 条开放问题 |
| 2026-12-08 | 草案 v2 | 收第一轮三条意见（猫猫 / 小克 / 小嘎）：§0.1 换方向、§0.2 加 6 行、§3.1B 改 `readCap()` + `max(cap,floor)`、§3.1D 删 `pass` 分支、§3.2 重写 wait 状态机（`sawRound` / `round_gone` / quiet 不看 count）、§3.3 目录加门控、§3.4 root 双闸、§3.6 新增 `maxChars`、§5 断言加硬、§6 拆成「已定 / 待确认 / 待拍板」 |
| 2026-12-08 | 草案 v3 | 收第二轮三条阻塞项（3/3 都是同一条）：§0.2 改 4 行、§3.2 状态机改 v3（`untilQuiet=1` 永不走 `count`；`roundEpoch` 单调计数取证；`interrupted` 单独一条出）、§3.1B 补第五处与 `chatStats`、§3.4 改三闸 + 新设置 `external.expose_paths`、§3.6 加总量帽 20000、§3.2B 补 `round_gone`/`interrupted` 文案、§5 指到「怎么造一个正在写的轮」、§6 合并成「两轮已定 / 待拍板 3 条」 |
| 2026-12-08 | 草案 v4 | 收第三轮三条阻塞项（3/3 又同一条）：§3.2 状态机 v4 —— `cut` 改成「入口快照 `interruptedAtEntry`，只认之后新增」，避免旧 `interrupted` 积压造成新的秒退；§5⑨ 改成「重启后新调 wait 不秒退」；§3.1B/§4 字面「四个」改「五个」；§0.2 / §6.1 同步 |
| 2026-12-08 | 定稿 v5 | 第四轮 3/3 答「能」。收两个小笔误：§5⑯ 的「终态」口径改成「非未定稿」（和 §3.1A 对齐）；§3.2A 补一条核实结论 —— `interrupted` 只由启动 reconcile 产生，用户点停止落 `aborted`（`turn.ts:1805`），所以文案「服务重启或崩溃」是准的。阻塞项清零 |
| 2026-12-08 | 落地 v6 | 实现时发现「`files.root` 三道闸」里的「未开局域网模式」会把功能在本机最常见的配置里关死（本机开 LAN 给手机用 → 本地 DSH 也拿不到路径），**撤掉那一道**，只留「回环 ∧ `expose_paths`」；§3.4 / §0.2 / `KNOWN-ISSUES` 二·十六 #6 / `EXTERNAL-API.md` 同步；`accept-external` 的对应断言改成「开 LAN 仍给（本机调用）」+「关开关立刻收回」，套件 71 → 72 |

---

by 知理 · 生成于 2026-12-08 18:45 · v3 更新 19:40
