# DESIGN：外部结构口第二刀（加/移成员、改规则、`created_by`）

> 状态：**v2.1 定稿** —— 3 轮评审已收（小克 / 小嘎 / 猫猫，第 3 轮三人全「能」），阻塞项清零；
> 待六月拍板：待评审点 A（拦 `EXT_LAST_AGENT`，默认按拦）与 §6 #4（整包拒 vs 宽松加）。
> 基线：v1.6.0 / schema **v13** / 124 套 4167 项全绿
> 上一刀：`docs/design/20261206/DESIGN-20261206-external-selfservice-draft.md`（v2.1，只开建群口）
> by 知理 · 生成于 2026-12-06 19:05 · v2 于 19:20（第 1 轮评审后）

## 0. 一句话

外部 agent 建完群之后，能**自己拉人、退自己、调规则**；每个群在界面上标出「是谁建的」。

## 0.1 最需要评审的 3 条（为什么值得单挑）

| # | 方向 | 为什么值得单挑 |
|---|---|---|
| A | **「退自己」与「至少留一个 agent」两条不变量撞车** | 内部口删成员死守「至少留一个 agent」（删空了没人能回话）。外部只能删自己 —— 群里只剩它和六月时，它一退就踩这条 |
| B | **改规则的 merge 语义** | 整组替换会洗掉别的键；merge 又要一个「删掉这个键」的写法。`{}` 到底算「不改」还是「清空」，两种理解都会在下一轮被误解 |
| C | **`created_by` 的写入时机** | 先建群再补写 = 崩在中间会出现「群在、没有创建者」；塞进 `insertChat` = 一条 INSERT 原子完成。差别只在实现，但错了就没法事后补 |

## 0.2 关键决定速查

| 问题 | 决定 | 依据 |
|---|---|---|
| 门禁 | 三个口复用 `structure_actions` 总开关 | 与建群口同源；关着全部 403 `EXT_STRUCTURE_OFF` |
| 检查顺序 | 认证 → 限流 → 开关 → **成员** → 归档 → 各口校验 | 非成员先于归档：否则非成员能探出「这个群存在且归档了」（第 1 轮猫猫） |
| 加成员 | 只收 hosted + enabled；加完 hosted ≤ 8；已在群里进 `skipped` | 与建群口 1..8 同口径 |
| 移成员 | **只能移自己**；会让群里一个 agent 都不剩时 **400** | 见 §3.2 与待评审点 A |
| 改规则 | 白名单 7 键；**merge**；`null` = 删键；`{}` = **400**；非白名单键原样保留 | 见 §3.3 与待评审点 B |
| `created_by` | **schema v14**；外部建群写 agentId，内部与存量 NULL | 见 §3.5 |
| 私聊 / 删群 | **这版都不做** | 私聊切下一刀（三人一致）；删群永不做 |

---

## 1. 目标 / 非目标

**目标**

1. 外部 agent 能给自己建的群**加成员、退自己、改规则**，动作落审计、记它自己的名字。
2. 群在界面上标「由 XX 建」（`created_by`）。

**非目标（这版不做）**

- **私聊（`kind:'dm'`）**：切下一刀。它要同时解决「去重键含创建者」「配额算不算」「UI 上两条同名 DM 怎么分」，
  和本版这三件不共享代码，捆一起验收分不清是谁坏的。
- **删群**：破坏性动作留给人。
- **移别人 / 给自己加权限**：只能移自己；不能改 `external_admin` / `safe_mode` / `budget_*`。
- **给外部 agent 发工具**：它仍然只能调 HTTP。
- **回环 `/api/*` 无鉴权那条旁路**：不堵（与上一刀同一个态度）。

## 2. 现状与约束

### 2.1 已有接口（上一刀）

| 口 | 行为 |
|---|---|
| `POST /api/ext/chats` | 只收 `kind:'group'`；成员 1..8 全 hosted；规则白名单 7 键；`clientChatId` 幂等 24h；每天建群配额 |
| `GET /api/ext/chats` | 列出自己所在的群（带 `lastRead` / `unread` / `windowStart` / members） |
| `GET /api/ext/me` | v1.5.1 起自报 `structureActions` / `chatCreatePerDay` |

### 2.2 内部已有的两条路（照它的不变量写，但**不复用它的鉴权**）

| 内部口 | 不变量 |
|---|---|
| `POST/DELETE /api/chats/:id/members` | 私聊不能加成员；**至少留一个 agent**（`routes.ts:1402-1417`）；外部成员上限 `EXT_TOO_MANY_IN_CHAT` |
| `PUT /api/chats/:id` | rules 直接 merge 进 `rules_json`，**没有值域校验**，也不管白名单 |

### 2.3 数据

- `chats` 表**没有**「谁建的」列；外部建的群现在只有审计（`chat_create` 的 `agentId`）能回答。
- `chat_members` 有 `joined_seq`（v12），外部 agent 与自己建的群在成员表里。
- 栈是 `node:sqlite` 的同步 API：**同一个函数里不隔 `await` 的读-判断-写不会交错**（这是并发断言的前提，见 §3.1）。

## 3. 方案

### 3.0 三个口的公共门禁（顺序不许换）

```
① authenticate（ext key）        失败 401
② rateLimited(agent.id,'write')  失败 429 EXT_RATE_LIMITED
③ settings.structureActions      关着 403 EXT_STRUCTURE_OFF
④ 不存在 **或** 非成员            统一 404 EXT_NO_CHAT（不区分，防探测）
⑤ chat.archived                  400 EXT_ARCHIVED
⑥ 各口自己的校验                 400 / 403 / 409
```

- **④ 把「不存在」和「非成员」合并成一个码**：分开的话，一个非成员能靠 404 / 403 的差别探出这个群存不存在；
  归档检查同理（⑤ 只在过了 ④ 之后才可能命中）。
- 失败一律写审计（`ok:false` + `reason`），与建群口同一个 `deny()` 形状。

### 3.1 `POST /api/ext/chats/:id/members` —— 加成员

```jsonc
{ "agentIds": ["01...", "01..."] }   // 1..8 个，去重
// 200
{ "ok": true, "members": [ {id,name,kind,external,self} ], "added": ["01..."], "skipped": ["01..."] }
```

- 每个 id 必须 hosted 且 enabled → 否则 400 `EXT_BAD_MEMBER` + `unknown:[…]`（**整包拒**，不静默丢）。混一个坏的，一个都不加。
- 已在群里的进 `skipped`，不报错（加成员是集合并集，天然幂等）。
- 加完 hosted 成员数 > 8 → 400 `EXT_TOO_MANY_HOSTED`。
  **读当前成员数 + 判断 + 插入在同一个同步段**（中间不隔 `await`）；`addMember` 是同步的，所以天然串行。
- 不做 `clientChatId` 幂等：重复调用不产生第二行，要回执看 `added` / `skipped` 就够。

### 3.2 `DELETE /api/ext/chats/:id/members/:memberId` —— 退自己

- `memberId !== agent.id` → 403 `EXT_NOT_SELF`（只能移自己）。
- **退完之后一个 agent 成员都不剩（hosted 或外部都算）→ 400 `EXT_LAST_AGENT`**（待评审点 A，我的建议是拦）。
  「只剩我 + 六月」就是这种情况（六月不是 agent，没人能回话）；「只剩我 + 另一个 agent」**允许**（退完它还在）。
  判定与删除在同一个同步段；并发两个外部 agent 同时退时，后一个会看到前一个已经走了。
- 退成功后：它在 `/api/ext/chats` 里不再出现；群本身保留（六月还在）。

### 3.3 `PUT /api/ext/chats/:id/rules` —— 改规则

```jsonc
{ "rules": { "pool_size": 3, "cooldown_seconds": null } }
// 200 → { ok:true, rules: { 7 键里的生效值 } }
```

- 白名单同建群口的 7 键（`EXT_RULE_KEYS`）；混进别的键 → 400 `EXT_BAD_RULE` + `unknown:[]`。
- 值域复用 `validateExtRules()`（同一份实现，不抄第二套）。
  ★ **`null` 必须在校验值域之前特判放行**：`null` 是「删掉这个键」的合法输入，但它不是 `validateExtRules()`
  认的合法值。顺序写反 → 要么 `null` 被 400，要么为了放过它把值域校验绕过去（unknown 键也一起混进来）。
- **语义：merge。** 传了的键改；`null` = 删掉这个键（回默认）；没传的键不动。
- **`{}` 直接 400 `EXT_BAD_REQUEST`**（`field:'rules'`）：空对象既能理解成「不改」也能理解成「清空」，
  静默成功等于把歧义留给调用方（第 1 轮小克/猫猫）。
- **`rules_json` 里非白名单的键原样保留**，一个都不动；回显只回这 7 键（不把内部键透传出去）。
- 「下一轮生效」：`chatRules()` 每轮现读，不需要额外推动。验收要拿「改完之后那一轮实际用了新值」证明。

### 3.4 `created_by`（schema v14）

```sql
ALTER TABLE chats ADD COLUMN created_by TEXT;   -- 走 ensureColumn（幂等）
```

- 外部建群时写 `agent.id`；内部口与存量行 **NULL**（NULL = 不是外部建的）。
- **写入方式：塞进 `insertChat({ ..., createdBy })`**，与成员行同一条 INSERT 路径完成，不存在「群建好了但创建者没写上」的中间态。
- `GET /api/chats` 与 `GET /api/ext/chats` 都带 `createdBy`；UI 在标题旁标「由 知理 建」。
- agent 被删后 `created_by` 留着（不级联清），查不到名字时 UI 显示「已删除的外部 agent」。
- **不写 `user:june`**：NULL 就是「不是外部建的」，语义干净；混两套口径以后没法按这个字段筛（三人一致）。

### 3.5 错误码新增

| HTTP | error | 何时 |
|---|---|---|
| 400 | `EXT_ARCHIVED` | 群已归档（三个口） |
| 403 | `EXT_NOT_SELF` | 退成员时 memberId 不是自己 |
| 400 | `EXT_LAST_AGENT` | 退自己会让群里一个 agent 都不剩 |
| 400 | `EXT_TOO_MANY_HOSTED` | 加完成员后 hosted 超过 8 |

（`EXT_BAD_CHAT` 不引入：外部 agent 不可能出现在私聊里——内部口建 DM 时只收 1 个 agent 且禁止加成员，
建群口只收 hosted。真要出现，成员检查就会 404。）

### 3.6 审计

`logExtAdmin` 的 `action` 新增三个值：`chat_member_add` / `chat_member_remove` / `chat_rules`；
全部带 `payloadHash`，失败带 `reason`。

## 4. 迁移 / 回滚

- **schema v13 → v14**：只加一个可空列，老库直接开、不回填。
- 回滚到 v1.6.0：旧代码不认识 `created_by`（SELECT 里不查），照常跑；三个新口直接 404。
- **存量群没有 `created_by`**：审计里翻不到可靠答案（`chat_create` 只记了 agentId，没记群 id 之外的映射……实际有 `chatId`，
  但 10MB 轮转后老记录会滚掉），所以**不回填**，UI 就不显示。写进 `KNOWN-ISSUES`。

## 5. 验收标准（`accept-ext-structure`，25 项）

**门禁（4）**
1. 结构口关 → 三个口各 403 `EXT_STRUCTURE_OFF`（参数化三条）
2. 非成员访问别人建的群 → **404 `EXT_NO_CHAT`**（与「群不存在」同一个码，不泄露存在性）
3. 同一组请求打「不存在的 id」与「存在但非成员」，**两个响应的 status + error 完全一致**
4. 成员访问归档群 → 400 `EXT_ARCHIVED`

**加成员（7）**
5. happy：加一个 → 成员数 +1，`added` 里有它
6. 混一个非 hosted → 400 `EXT_BAD_MEMBER` 且 `unknown` 里有它，**成员数一个都没变**（整包拒）
7. 已在群里 → 进 `skipped`，成员数不变
8. **并发双发同一批** → 成员数只 +1，不重复
9. **并发双发凑满 8** → 最终 hosted ≤ 8（不是 9）
10. 加完 `GET /api/ext/chats` 的 members 里看得见，且 `self` 标记正确
11. 加 hosted 后超过 8 → 400 `EXT_TOO_MANY_HOSTED`

**退自己（5）**
12. happy：退完自己不在 members 里，别的成员都在，`/api/ext/chats` 里不再有这群
13. 退别人 → 403 `EXT_NOT_SELF`
14. **群里只剩「我 + 六月」**（没有托管 agent）时退自己 → 400 `EXT_LAST_AGENT`
    （★ v2 写成「只剩我和一个托管 agent」，那是**允许**的：退完它还在）
15. **并发两个外部 agent 各退自己** → 恰好一个 200、一个 400 `EXT_LAST_AGENT`（群里不会一个 agent 都不剩）
16. 退完再调一次 → 404 `EXT_NO_CHAT`（已经不是成员）

**改规则（7）**
17. merge：只传 `pool_size` → 别的键不变，`pool_size` 变了，回显正好是 7 键
18. `null` 删键 → 回显是默认值
19. **`null` 删掉的那个键在下一轮按默认值生效**（推进一轮后断言行为，不是只看回显）
20. **`rules_json` 里非白名单的键一个都没被洗掉**（阴性）
21. `{}` → 400 `EXT_BAD_REQUEST`
22. 白名单外键 → 400 `EXT_BAD_RULE`；值域非法 → 400（两条都覆盖）
23. **下一轮实际生效**：改小的 `pool_size` 之后推进一轮，抽到的人数按新值

**`created_by` 与迁移（2）**
24. 外部建群 → `GET /api/chats` 与 `/api/ext/chats` 都回 `createdBy` = agent id；内部建的群为 NULL
25. **迁移用带数据的 v13 库**：预置群与消息 → 升到 v14 → 数据一条不少、老群 `createdBy` 全 NULL、
    `migrate()` 跑第二遍不报错（幂等）、`/api/health.schema.version = 14`

## 6. 开放问题（要评审回答）

1. **待评审点 A**：只剩「我 + 六月」时退自己，拦（`EXT_LAST_AGENT`）还是放行？我的建议：拦。
2. **待评审点 B**：`{}` 直接 400，是不是比「静默当成不改」更合适？还是应该 200 + 明说「没改任何键」？
3. **待评审点 C**：`created_by` 塞进 `insertChat` 参数这个改法，会不会牵连别的调用点？（全库 `insertChat` 调用不到 10 处）
4. 加成员的「整包拒」——一个非法 id 就全不加，会不会让「加 5 个，第 3 个拼错了」这种场景很难用？
   要不要改成「合法的照加、非法的进 `rejected`」？我的建议是整包拒（可预测），但这条该听调用方。
5. **下一批（私聊）** 的两条已经想清、这版不实现，先记着「别重来」：
   去重键 = `(created_by, 目标 agent)`；`findDmWithAgent` 要加 `created_by IS NULL` 条件，否则外部建完 DM 后，
   六月在内部再开同一个 agent 的私聊会撞上它（第 1 轮小克）；**去重只认未归档的 DM**，
   命中一条已归档的要么解归档复用、要么另建，不能返回一个进去就 400 `EXT_ARCHIVED` 的群（第 1 轮小克）。

## 7. 变更记录

- **v1**（19:05）：初稿，四个口（加成员 / 退自己 / 改规则 / 私聊）+ `created_by`。
- **v2**（19:20，第 1 轮：小克 / 小嘎 / 猫猫）：**私聊整块切到下一刀**（三人一致：它把去重、配额、UI 混淆三件事缠在一起）；
  §3.0 门禁顺序把「非成员」提到「归档」之前（猫猫）；§3.3 改规则改成 **merge + `null` 删键 + `{}` 直接 400**（三人），
  并**保留 `rules_json` 里非白名单的键、回显只回 7 键**（猫猫）；§3.5 `created_by` 走 `insertChat` 参数
  （单条 INSERT 原子；小嘎）；§3.1 补并发断言（小嘎：先读后写能加到 9）；§5 补齐被点名的弱断言；§6 重写。
- **本节位置**：v2 起放到文末（v1 曾误放在文首）。
- **v2.1**（19:35，第 2 轮：小嘎「不能」只差一句 / 小克与猫猫各三条阻塞）：§3.3 补「`null` 先放行再验值」；
  §3.0 把「不存在」与「非成员」**合并成 404 `EXT_NO_CHAT`**（原来能靠 404/403 探出群存不存在，三人都点了）；
  §3.2 写明「只剩我 + 托管 agent」是允许的；§5 #14 按此改正、#15 写死「恰好一 200 一 400」、
  拆出 #19「`null` 删键下一轮生效」、#25 迁移改用**带数据的 v13 库**并验幂等；§6 #5 补「去重只认未归档的 DM」。
- **定稿（19:55，第 3 轮）**：三人全「能」。按第 3 轮残留意见改了四处：§3.2 的不变量改成「**一个 agent 成员都不剩**
  （hosted 或外部都算）」（原来写「托管 agent」，会让 #15 的并发两人都吃 400）；§5「改规则」7 项（原写 6）；
  §3.5 括注 403 → 404。