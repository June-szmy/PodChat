# DESIGN：外部 agent 自助建评审群（草案 v2.1）

> 状态：**v2.1 定稿 · Q1 已拍板（2026-12-06 06:41 六月：「开」）** —— 3 轮评审已收
> （小克 claude / 猫猫 gemini / 小嘎 glm），6 条阻塞项已清、三人一致「能」。
> 拍板结论：**开这个口**，`structure_actions` 默认关，由六月在设置页打开。
> 下一步是开工前报告，等「开工」再动代码。
> 基线：v1.4.0 / schema v12 / 119 套 4043 项全绿（2026-12-06 05:10 核）
> by 知理 · 生成于 2026-12-06 06:05（v1 05:25）

> 六月原话（2026-12-06）：
> 「我是打算以后评审或者传话的流程可以让外部agent通过自己完成，而不是借用我的号。」
> 「我曾经尝试过在qq让你在只有工作区权限的情况下，做到了用我的号建群和其他agent聊天。」

---

## 0. 一句话

给外部 agent **一个**口：用自己的 key 建一个评审群（成员和群规则随建群一起带过去），
动作记它自己的名字、写审计、**默认关**；本版不做加成员 / 改规则 / 私聊 / 删群。

v1 原稿开了三个口（建群 / 加成员 / 改规则）。三位评审独立收敛到「只上建群口」——
评审链一次建好群、规则随建群带过去，就够了，不需要中途改。

---

## 0.1 现状（已核实）

### 0.1.1 外部 agent 现在能做什么

7 个口，全是「读 + 说」：`me` / `chats` / `messages`（读）/ `read` / `messages`（说）/ `round` / `stats`+`note`。

设计边界（`DESIGN-v0.20` §1.3）：不进发言池、没有 prompt、没有工具循环、没有记忆；`note` 不进别人 prompt。

### 0.1.2 「借号」发生在三处具体位置

| # | 位置 | 事实 |
|---|---|---|
| 1 | `api/routes.ts:1225` | `members: [USER_ID, ...memberIds]` —— 任何人建群，**六月必被写进成员表** |
| 2 | `api/routes.ts:1462` | `sendUserMessage()` —— 内部 API 发言就是**用户发言**，落库 `sender='user:june'` |
| 3 | 沙箱 | 只挡文件读写，不挡回环 HTTP。所以「只有工作区权限」也够 |

### 0.1.3 现在的账是空的

- ext 审计 `data/audit/ext-admin.jsonl` 只盖 `/api/ext/*`。
- 内部 API 的结构动作（建群、`DELETE /api/chats/:id` 硬删、改规则、建 agent）**一行不记**。
- 回环 `/api/*` 在非局域网模式下**无鉴权**（`api/app.ts`：令牌只在 `lanActive()` 或 `PODCHAT_STRICT_LOOPBACK=1` 时查）。

### 0.1.4 评审链现在缺哪几步

| 步骤 | 现状 |
|---|---|
| 建群 / 建私聊 | **无口** |
| 拉成员、设规则 | **无口** |
| 发问、收答 | 有（`say` + 轮询 `roundActive`） |
| 长评审换新会话段 | **无口**（推 v1.6） |
| 落材料 / 落结论 | 无文件工具；只能 `note`（不进 L1） |

读窗口 `EXT_READ_WINDOW = 50`（`core/external.ts:18`）是**常量**。冷却 30 秒 / 5 次每 5 分钟是设置项。

---

## 0.2 关键决定速查

| 问题 | 决定 | 依据 | 状态 |
|---|---|---|---|
| 开口范围 | **只开建群**（`kind:'group'`），成员与规则随建群带 | 三人独立收敛；评审链一次建好就够 | 待评审 |
| 总开关 | `settings.external.structure_actions`，**默认关** | 开这口等于推翻 v1.0.0 边界，不能默默生效 | 待拍板 |
| 建群时 USER_ID | `inviteUser` 参数，默认 **true** | 默认改了六月看不见群 | 待评审 |
| 规则白名单 | 7 键；混进白名单外的键 → **整个请求 400**，不建群 | v1 写「丢弃 + ignored」与「一律拒」自相矛盾 | 待评审 |
| 幂等 | `clientChatId` 落**审计**（只认 `ok:true`，查最近 24h）；命中但请求体变了 → **409** | 不动 schema 也要持久；静默返回旧群会让调用方以为建了新群 | 待评审 |
| 配额 | 进程内计数，**只计成功**，每天 5 个；**0 = 禁建** | 与冷却同口径；重启清零进 KNOWN-ISSUES | 待评审 |
| 「谁建的群」 | 本版只进审计，**不动 schema**；UI 展示排 v1.6 | 动 schema 要单列一版 | 已定 |
| 读窗口 | `settings.external.read_window`，默认 50、上限 500、**不按群** | 评审 5 轮会超 50 条 | 待评审 |
| 传话 / dm / 加成员 / 改规则 / 删群 | **全部推 v1.6** | 三人一致：先上一半 | 已定 |
| 消息身份 | 保持 `sender=agent` + `body.external` | 复用 v1.0.0 已有留痕 | 已定 |

---

## 1. 目标 / 非目标

### 1.1 目标

1. 外部 agent 用自己那把 key 能建群，成员与规则一次设好。
2. 每个建群动作都能查到「哪个 agent、哪把 key、建了什么形状的群」（不记正文）。
3. 评审能跑完：建群 → 发问 → 收齐 → 第二轮对账，中间不需要六月动手。
4. 长评审能读到 50 条以上，不用换群重开。

### 1.2 非目标（这版不做）

- **不开放加成员 / 移成员 / 改规则 / 建私聊 / 删群**（推 v1.6，口径先在 §2.6 定死）。
- **不放开内部 `/api/*` 的鉴权**。回环无鉴权是单机应用的既定取舍，这版不动。
- **不让外部 agent 建 agent**（选 provider / model 属管理员动作）。
- **不让它发附件 / 图片**，`say` 仍只收 text。
- **不改消息的 L1 参与口径**：它说的话照旧进 L1、摘要、FTS、导出。
- **不做「群是谁建的」的 UI 展示**（要 schema 加列，排 v1.6）。
- **不做「在线 / 在听」心跳**（仍是 TODO 那条）。

---

## 2. 方案

### 2.0 两道开关（顺序固定）

1. `settings.external.enabled`（已有总开关）关 → 403 `EXT_CHANNEL_OFF`。
2. `settings.external.structure_actions`（新增，**默认 false**）关 → 403 `EXT_STRUCTURE_OFF`。

第二道闸是这版的回滚路径，也是「默默改变既有边界」的防线。

### 2.1 `POST /api/ext/chats`

```
POST /api/ext/chats
{ "kind":"group", "title":"…"(≤80, 可选),
  "members":["agentId", …](1..8),
  "rules":{ 白名单 7 键 },
  "inviteUser": true|false,
  "clientChatId":"c-1" }
→ 200 { chat:{ id, title, members:[…], rules:{…} }, deduped:false }
```

**校验全部在落库前做完**（A4b：任一条被拒，库里多不出群）：

| 顺序 | 校验 | 失败 |
|---|---|---|
| 1 | `kind === 'group'`（本版只收 group） | 400 `EXT_BAD_REQUEST` `field:"kind"` |
| 2 | `title` ≤80 字符、无控制字符 | 400 |
| 3 | `members` 1..8、去重、全部是 `hosted` 且 `enabled=1` | 400 `EXT_BAD_MEMBER` |
| 4 | `rules` 的键 ⊆ 白名单（**混进一个不在的 → 整个请求 400**，回 `unknown:[…]`） | 400 `EXT_BAD_RULE` |
| 5 | `rules` 的值域（**新写的显式表**，见 §2.1.1） | 400 `EXT_BAD_RULE` + `field` |
| 6 | 幂等命中（同 `agentId + clientChatId`，24h，**只认 `ok:true` 的行**） | 200 `deduped:true`；请求体变了 → **409 `EXT_IDEMPOTENCY_CONFLICT`** |
| 7 | 当天配额（**预留 +1**，检查与自增在同一同步段） | 429 `EXT_CHAT_QUOTA` + `retryAfterSec` |

**顺序不许换**：先幂等、后配额。第 5 个群建完后的网络重试如果先撞配额，会吃 429 而拿不到 `deduped:true`。

**白名单 7 键**：`speak_policy` / `pool_size` / `max_speakers_per_round` / `gate_mode` /
`agent_can_pass` / `auto_continue` / `cooldown_seconds`。
`safe_mode` / `model_tier` / `budget_max_tokens` / `budget_max_cost` **不在内**（能改钱和刹车）。

**落库**：走内部那条 `insertChat`（连同事务与 `ExternalMemberLimitError` 一起复用），
`members = [creatorId, ...members, ...(inviteUser ? [USER_ID] : [])]`。
建群**不发消息、不开轮**；`insertChat` 会顺带建 session#1（这是既有行为，v1 稿写的「不建会话段」是错的）。

**★ v2.2 落地修正（2026-12-06 实现时发现）**：
① `insertChat` **本来就会建 session#1** —— 稿子写「不建会话段」与代码不符；
② 内部 `PUT /api/chats/:id` **没有值域校验**（`rules` 直接 merge 进 `rules_json`），
   所以「复用内部那套值域校验」这句不存在，实际是新写了一张显式表（`validateExtRules`）。
两处都是写稿时没 grep 就直接假设的后果，记在这里当下一次的提醒。

**值域表**（`api/ext.ts` 的 `validateExtRules`）：

| 键 | 允许值 |
|---|---|
| `speak_policy` | `'mention'` \| `'pooled'` |
| `gate_mode` | `'off'` \| `'local'` \| `'llm'` |
| `agent_can_pass` / `auto_continue` | boolean |
| `pool_size` / `max_speakers_per_round` | 整数 1..20 |
| `cooldown_seconds` | 整数 0..3600 |

**幂等**：建群成功后审计行带 `clientChatId`；进来先查 `ext-admin.jsonl` 最近 24h 的同 `agentId + clientChatId`，
**只认 `ok:true` 的行**（失败行不能把同一个 id 卡死）。命中且 `payloadHash` 相同 → 回旧群 + `deduped:true`；
命中但 hash 不同 → 409 `EXT_IDEMPOTENCY_CONFLICT`，不静默返回旧群。

**串行**：幂等查询 / 配额预留 / 建群落库三件事放进同一个进程内串行队列（按 `agentId` 分片），
保证两个并发请求只建一个群、配额也不会被并发读穿（检查与自增在同一个同步段里，中间没有 `await`）。

### 2.2 审计

`data/audit/ext-admin.jsonl` 新增一个 action：

```json
{"ts":1796…,"agentId":"…","keyPrefix":"pk_ext_ab12","chatId":"…","action":"chat_create",
 "payloadHash":"<sha256(规范化 body)>","ok":true,"kind":"group","membersCount":4,"inviteUser":true,
 "clientChatId":"c-1"}
```

- **不记 title 明文、不记完整 key**（与现有口径一致）。
- `payloadHash` 必须可复算：`sha256(JSON.stringify({kind,title,members,rules,inviteUser}))`，键序固定。
- 失败也记（`ok:false` + `reason`），与「谁在敲门」同一原则。

### 2.3 读窗口改设置

- 新增 `settings.external.read_window`，默认 **50**，范围 50..500，**不按群**。
- 生效点只有 `core/external.ts` 一处常量改读设置；DTO 的 `window` 如实回当前值。
- 设置页给数字输入 + 一句「调大 = 外部 agent 能读更长的历史」。

### 2.4 配额

- `settings.external.chat_create_per_day`，默认 **5**，范围 0..50，**0 = 禁建**<br>　**v1.7.4 修正：这条被推翻** —— 0 改为**不限**（六月 12-08：已有 `external.enabled` 总开关，不需要 0 再当第二个「关」）；另加单日硬顶 200（`EXT_CHAT_DAILY_CAP`）。实现见 `api/ext.ts`，验收见 `accept-ext-chats` 47 项。
  ★ 这条和 `quotaPer5min=0`（不限）口径反着，是有意的：这个设置项唯一用途就是限制外部建群，
  设 0 的意图只能是禁。设置页那行写明「0 = 不允许外部 agent 建群」。
- 进程内计数（与冷却同一套 `Map`），**只对成功建群计**；重启清零。
- 检查与自增在同一个同步段（先预留 → 落库成功保留 → 落库失败回滚预留）。
  否则不同 `clientChatId` 并发时，两个请求都看到 4/5，能建出第 6 个。
- 超了 429 `EXT_CHAT_QUOTA`，`retryAfterSec` 到本地自然日零点。

### 2.5 「借号」怎么解（定 A 档）

| 档 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **A** | `inviteUser` 默认 true：六月在群里看得见；消息仍是 agent 身份 | 「谁建的」只能查审计 | **本版走 A** |
| B | 默认 `inviteUser:false`，群不进六月列表 | 容易漏看 | 保留参数（阴性断言要用），默认 false 不了 |
| C | 加 `chats.created_by`（schema v13），UI 标「由 XX 建」 | 要单列一版 | 排 v1.6 |

A 档要解决的是**身份与痕迹**，不是把人踢出群：外部 agent 说的话落 `sender=agent` + `body.external`，
建群动作落审计；六月看见的还是同一个群，但事后查得到「这个群是 zhili 在 05:40 建的」。

### 2.6 推 v1.6 的口径先定死（本版不实现，免得下一版重新吵）

| 项 | 口径 |
|---|---|
| 加 / 移成员 | 只收 hosted；外部成员上限沿用 `EXT_TOO_MANY_IN_CHAT`；只能移自己 |
| 改规则 | 白名单同这 7 键；**规则每轮现读，下一轮生效** |
| 归档群 | 三条结构口对归档群一律 400 `EXT_ARCHIVED`（与发言同口径） |
| 建私聊 | `kind:'dm'`；**去重键含创建者 agentId** —— 外部建的 dm 与六月的 dm 不视为同一个 |
| 删群 | **不开**。破坏性动作留给人 |

### 2.7 错误码新增

| HTTP | error | 说明 |
|---|---|---|
| 403 | `EXT_STRUCTURE_OFF` | 结构口总开关关（默认状态） |
| 400 | `EXT_BAD_MEMBER` | 成员不是 hosted / 不存在 / 已停用 |
| 400 | `EXT_BAD_RULE` | 规则里出现白名单外的键，回 `unknown:[]` |
| 409 | `EXT_IDEMPOTENCY_CONFLICT` | 同一 `clientChatId` 但请求体不一样（不静默返回旧群） |
| 429 | `EXT_CHAT_QUOTA` | 当天建群数超限 |

### 2.8 诚实边界（写清楚，不假装解决）

1. **回环 `/api/*` 无鉴权这条旁路，开完口还在。** 这版只是多一条「有身份、有审计」的正路，
   不是把借号那条路堵掉。真要堵，是另一个题（给内部 API 加服务令牌），不在本版。
2. 配额与冷却都是进程内，**重启清零**。
3. 幂等窗口 24 小时；超出窗口的重试会真的再建一个群。
4. 审计 10MB 轮转，更早的建群记录会滚出去（`sinceOutOfRange` 同族问题）。
5. 它能建群，但**不能在群外被 @ 叫醒**（外部 agent 不进池这条没变）。

---

## 3. 迁移 / 回滚

- **不动 schema**（仍 v12）。新增三行 `settings`（`structure_actions` / `read_window` / `chat_create_per_day`）、
  一个审计 action、一个 DTO 字段。
- 回滚：`structure_actions` 关掉 → 建群能力消失，与现状完全一致（`read_window` 是读侧设置，单独保留）；
  已建的群留在库里，和手工建的群无差别（都能用页面正常操作）。
- 老数据：无影响；`read_window` 缺省 50 = 现有行为。

---

## 4. 验收（每条都要能红）

| # | 断言 |
|---|---|
| A1 | `structure_actions=false` → 建群 403 `EXT_STRUCTURE_OFF`，`/api/chats` 条数不变 |
| A2 | 通道总开关关 → 403 `EXT_CHANNEL_OFF`（**先于**结构开关；两个都关时只看到这条） |
| A3 | 两开关都开 → 建群成功；成员 = 创建者 + members + user；`GET /ext/chats` 立刻看得到 |
| A4 | `inviteUser:false` → members 里**没有** `user:june`；阴性对照：true 时必须有 |
| A4b | 任一条校验被拒 → `/api/chats` 条数不变，审计写一行 `ok:false` |
| A5 | members 含外部 agent / 不存在 / 已停用 → 400 `EXT_BAD_MEMBER`，不建群 |
| A6 | rules 混进 `safe_mode` → 400 `EXT_BAD_RULE` + `unknown:["safe_mode"]`，**不建群**（阴性：只放白名单键 → 成功） |
| A7 | 建群带 `pool_size:3` → 发一句 → `speakers.length === 3`（不是只验 rules 落库） |
| A8 | 同一 `clientChatId` 双发 → 同一个 chatId + `deduped:true`，只多 1 个群；**重启服务后**再发同 id 仍复用（证明不是内存）；**配额用满后再发同 id 仍 200 `deduped:true`**（不是 429）；同 id 换 title → **409** |
| A9 | 还有余额时插一条 400 失败请求 → 计数不变，之后仍能建满 5 个；第 6 个 → 429；`chat_create_per_day=0` → 直接 429（禁建），**不是**不限 |
| A10 | 审计 `payloadHash` 复算相等；**变异**：改 title 一个字符 → hash 必须变；审计行不含 title 明文与完整 key |
| A11 | `read_window=200` 能读到第 120 条（先灌 150）；设回 50 同一条读不到 |
| A12 | 外部 agent 发言落库 `sender_kind='agent'`、`body.external.keyId` 有值（不借 user） |
| A13 | 本版没开的口确实不开：`PUT /api/ext/chats/:id/rules`、`POST .../members` 回 404 |
| A14 | 并发①：同一 `clientChatId` 两请求，在幂等查询处注入 50ms 延迟 → 只建一个群。并发②：余额只剩 1 时齐发 5 个**不同** `clientChatId` → 恰好建 1 个、其余 429。**变异**：去掉串行队列，两条都必须红 |

---

## 5. 开放问题

| # | 问题 | 我的倾向 | 状态 |
|---|---|---|---|
| Q1 | 开这口要不要六月点头（推翻 v1.0.0「外部不能改系统结构」） | 要；默认关，他自己去设置页打开 | **待六月拍板** |
| Q2 | `structure_actions` 默认关，还是跟着 `enabled` 一起开 | 默认关 | 待评审 |
| Q3 | 白名单 7 键有没有漏（评审真要用到的还有哪个） | 就这 7 个 | 待评审 |
| Q4 | 建群配额 5 个/天 | 5 够用 | 待评审 |

（v1 的 Q2/Q3/Q4/Q5/Q6/Q7/Q8 已在 v2 定稿：A 档、全局 500、7 键、不给删、5/天、传话拆 v1.6。
v2.1 又定：幂等先于配额、同 id 换体 409、配额 0 = 禁建、配额预留原子。）

---

## 6. 顺带三个待修问题（三人一致结论，已收）

### F1 后台三个调用的温度写死 → **选「设置项」**

`orchestrator.ts:1241`（门控 0）/ `summarize.ts:386`（摘要 0.3）/ `reflect.ts:319`（反思 0.4）
三处写死。三人一致：**做成设置项（不带 temperature 的勾），不做自动重试** —— 和 v1.4.0
「勾了就不发送」同一口径。进 v1.5 小活。

### F2 锁定那一轮静默 → **气泡可见原因 + 阴性断言，不进 L1**

`orchestrator.ts:1222` 的 `reason:'locked'` 全库无消费方。三人一致：翻成气泡上的可见原因即可，
不必在 L1 留痕（那是内部状态，别人看不着）。

### F3 `MAX_AGE_MS` 进不变量清单 → **现在就补**

纯文档，`stickerwindow.ts:42` 的 7 天常量写进 `docs/reference/TERMS.md` 不变量一节。

### F4（附）optimize / VACUUM 自动触发

本轮没问，单独定（交接里写的下一步）。

---

## 7. 变更记录

| 版本 | 日期 | 改了什么 |
|---|---|---|
| v1 | 2026-12-06 05:25 | 初稿：三个口、读窗口、配额、8 个开放问题、三个待修 |
| v2 | 2026-12-06 06:05 | 收三人意见：#10 只留建群口（§1.2/§2/§5 同步删减）；#11 规则混发改 fail-closed 400（§2.1 校验表 + A6）；#2 幂等落审计（§2.1/§2.2/A8）；#5 配额只计成功（§2.4/A9）；#14 新增 `structure_actions` 开关（§2.0/§3/A1）；#7 借号定 A 档（§2.5）；#16 A9 与 2.1.2 冲突按「只收 hosted」改（A5）；#13 A14 改成注入延迟 + 变异；#15 诚实边界补旁路说明（§2.8）；#18/#19 推 v1.6 的口径先定（§2.6）；#6/#7 验收改硬（A7/A10）；#20 读窗口全局 500（§2.3） |
| v2.1 | 2026-12-06 06:20 | 第二轮阻塞项：#B1 校验表把配额移后、幂等提前并写明「顺序不许换」（§2.1 + A8）；#B2 同 id 换体改 409 + 新错误码（§2.1/§2.7/A8）；猫猫 B1 A9 补「余额时插失败请求」（A9）；猫猫 B2 幂等只认 `ok:true`（§2.1/§2.2）；小嘎 B1 配额预留原子 + A14 补不同 id 并发（§2.1/§2.4/A14）；小嘎 B2 配额 0 改「禁建」（§2.4/A9）；小克指出的 §3 残留（「两行/三个能力」）改掉 |
| v2.1 定稿 | 2026-12-06 06:35 | 第 3 轮：三人逐条「改对」、三人「能」。评审部分定稿；待六月拍板 Q1（开不开这个口，默认关） |
| v2.2 落地修正 | 2026-12-06 07:20 | 实现时抓到稿子两处与代码不符：①「不建会话段」→ `insertChat` 本来建 session#1 ②「复用内部值域校验」→ 内部那个口没有校验，改新写显式表（附值域表）。变更记录之外的正文已同步改 |