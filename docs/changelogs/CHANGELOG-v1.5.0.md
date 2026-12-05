# v1.5.0 · 外部 agent 自助建评审群 + 三个小修

> 发布：2026-12-06 · schema 仍 v12（**不动 schema**）· 全量 **122 套 / 4109 项**
> 需求方原话（2026-12-06）：
> 「我是打算以后评审或者传话的流程可以让外部agent通过自己完成，而不是借用我的号。」
> 「我曾经尝试过在qq让你在只有工作区权限的情况下，做到了用我的号建群和其他agent聊天。」

---

## 0. 一句话

外部 agent 现在能用**自己那把 key** 建评审群（成员与群规则随建群带过去），动作记它自己的名字、写审计；
默认**关着**，要的人自己去 设置 → 外部 打开。附带三个小修：后台调用温度可整体关掉、锁定那一轮的原因钉成断言、
`MAX_AGE_MS` 进不变量清单。

---

## 1. 外部 agent 建群（新口）

### 1.1 起因：现在的「自助」是借号

「借号」发生在三处，都核实过：

| # | 位置 | 事实 |
|---|---|---|
| 1 | `api/routes.ts`（建群） | `members: [USER_ID, ...memberIds]` —— 任何人建群，六月必被写进成员表 |
| 2 | `api/routes.ts`（发言） | 内部 API 发言走 `sendUserMessage()`，落库 `sender='user:june'` |
| 3 | 沙箱 | 只挡文件读写，不挡回环 HTTP —— 所以「只有工作区权限」也能驱动整套内部 API |

结果是事后从库里只能看到「六月半夜拉了个群、六月发了问题」，分不出是本人还是 agent 代发。
2026-12-06 的设计评审（`docs/reviews/20261206/REVIEW-20261206-external-selfservice.md`）三人一致：
**只开一个口**，把动作记到 agent 自己名下。

### 1.2 做了什么

`POST /api/ext/chats`

```
{ kind:'group', title?, members:[agentId…], rules:{白名单键}, inviteUser?, clientChatId? }
→ { chat:{ id, kind, title, members, rules, archived }, deduped }
```

- **只收 `group`**；私聊 / 加成员 / 改规则 / 删群**全部推 v1.6**（这次不做）。
- `members` 1..8，**只收 hosted 且 enabled** 的 agent；含外部 agent / 不存在 / 已停用 → 400 `EXT_BAD_MEMBER`。
- `rules` 白名单 7 键：`speak_policy` / `pool_size` / `max_speakers_per_round` / `gate_mode` /
  `agent_can_pass` / `auto_continue` / `cooldown_seconds`。
  **混进一个白名单外的键（`safe_mode` / `model_tier` / `budget_*`）→ 整个请求 400 `EXT_BAD_RULE`，不建群**
  —— 不静默丢弃，否则调用方会以为设上了。
- 值域校验是**新写的显式表**（内部 `PUT /api/chats/:id` 其实没有值域校验，直接 merge）。
- `inviteUser`（默认 `true`）：建群时把 `user:june` 放进成员表；`false` 时六月不在群里。
  **默认 true**：不然六月在列表里看不见这些群，漏看的成本比多几个群高。
- 建群**不发消息、不开轮**（`insertChat` 会顺带建 session#1，这是既有行为）。

### 1.3 两道开关

| 开关 | 默认 | 关着时 |
|---|---|---|
| `external.enabled`（已有总开关） | 关 | `/api/ext/*` 一律 403 `EXT_CHANNEL_OFF` |
| `external.structure_actions`（新） | **关** | 建群口 403 `EXT_STRUCTURE_OFF` |

第二道闸同时是**回滚路径**：关掉 = 回到 v1.4.0 的行为，已建的群留在库里、和手工建的无差别。

### 1.4 幂等 / 配额 / 审计

- **幂等**：`clientChatId` 第一层查进程内缓存，第二层查审计（`chat_create` 且 `ok:true`，24 小时窗口）
  —— **不动 schema 也有持久幂等**，重启后同 id 仍复用。
  同 id 但请求体变了 → 409 `EXT_IDEMPOTENCY_CONFLICT`，不静默返回旧群。
- **顺序钉死：先幂等、后配额**。反过来会出现「建满 5 个之后的网络重试吃 429、拿不到 `deduped`」。
- **配额**：`external.chat_create_per_day`，默认 5，**0 = 禁建**（不是不限）。
  只对**成功**建群计数；检查与自增在同一同步段，且整段在按 agentId 分片的串行队列里
  —— 否则并发时几个请求都看到 4/5，能建出第 6 个。
- **审计**：`data/audit/ext-admin.jsonl` 新增 `chat_create`
  （`chatId` / `membersCount` / `inviteUser` / `clientChatId` / `payloadHash`，**不记标题正文、不记完整 key**）。
  `payloadHash` 可复算（sha256(规范化 body) 前 12 位）。**失败也记**（`ok:false` + `reason`）。

### 1.5 读窗口可配

`external.read_window`：50..500，**默认 50**（= v1.4.0 行为）。
它决定外部 agent 的 `floor` 与 `windowStart`，调大只放松外部读，站内不受影响。
起因：评审第 5 轮就会超过 50 条，而以前那是写死的常量。

---

## 2. 三个小修

### 2.1 后台调用的 temperature 可整体关掉（F1）

门控 `0` / 摘要 `0.3` / 反思 `0.4` 三处一直写死。v1.4.0 只给 agent 轮次做了「键不存在 = 不发送」，
这三处撞上不收 `temperature` 的上游会 **400 并且在后台悄悄退兜底**（门控退安全值、摘要退原文），页面上看不出来。

现在 设置 → Agent「全局：一次回复最多等多久」下面多一个勾：
**「后台调用（门控 / 摘要 / 反思）发送 temperature」**，取消勾选 = 三处都不带这个字段。
默认仍发送（与之前行为一致）。**不做自动重试**（三人评审一致：三处各写一遍 400 判据，还会让门控多花钱）。

### 2.2 锁定那一轮的原因钉成断言（F2）

TODO 里挂着「锁定那一轮仍静默（`orchestrator.ts:1222` 的 `reason:'locked'` 没有消费方）」。
实测（2026-12-06）发现**用户视角早就不静默了**：真正拦路的是 `turn.ts` 的 `providerConfig` 异常，
v0.16 就把「vault 已锁定，provider key 解不开：去 设置 → 安全 输入口令解锁」写进气泡正文。
orchestrator 那条只是门控的 fail-open 内部信号。

所以这版**不新增 UI 行为**，只把「可见」钉成 `accept-locked` 7 项：
锁着 → `status=error`、原因出现在正文或 `body.error.message`；**阴性对照**：解锁后同一路 `status=done`、
不再出现锁定字样（证明断的不是「每轮都有的固定文案」）。

### 2.3 `MAX_AGE_MS` 进不变量清单（F3）

`stickerwindow.ts:42` 的 7 天常量写进 `docs/reference/TERMS.md` 的不变量一节（第 4 条），
并补第 5 条（外部读窗口下限 50）。

---

## 3. 验收

| 套件 | 项数 | 看什么 |
|---|---|---|
| `accept-ext-chats`（新） | 41 | A1~A14：两道开关 / 建群 / 成员与规则校验 / 幂等（含**重启后**）/ 配额（只计成功、0=禁建）/ 审计指纹可复算 / 读窗口可配 / 身份不借号 / 三个未开的口确实 404 / **并发**（同 id 与配额边界） |
| `accept-bg-temp`（新） | 14 | 起一个假 OpenAI 端点录请求体：开=三处都带（0/0.3/0.4）、关=三处都不带；`max_tokens` 没被一起删掉 |
| `accept-locked`（新） | 7 | 锁着那轮 `status=error` + 原因可见；解锁阴性对照 |

**变异自查过**（去掉实现必须红）：

- 把 `withCreateLock` 换成直接执行 → 并发那两条立刻红（实测建出 2 个群 / 5 个群）
- 把摘要那处的 `...(sendBackgroundTemperature() ? {…} : {})` 改回写死 → `B2-d` 立刻红

---

## 4. 升级提示

- **不用动 schema**（仍 v12）。新增 3 行 `settings`、1 个审计 action、1 个 DTO 字段。
- **外部建群默认关**：要用得去 设置 → 外部 勾「允许外部 agent 自己建群」。
- 想让外部 agent 读超过 50 条历史：把「外部读窗口」调大（上限 500）。
- 后台调用若撞 400：把「后台调用发送 temperature」取消勾选。
- ★ 回环 `/api/*` 无鉴权那条旁路**还在**（单机应用的既定取舍）。这版是多一条有身份、有审计的正路，
  不是把借号那条路堵掉。

by 知理 · 生成于 2026-12-06