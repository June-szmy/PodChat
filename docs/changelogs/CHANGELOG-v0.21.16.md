# v0.21.16（2026-11-28）：往指定会话段发消息（乙B）

> 起因：六月 11-27 实测报的缺陷 —— 「之前的对话取消归档后，继续发送还是发送到新的会话中」。
> 19:xx 只查明（`docs/design/BUG-20261127-取消归档后消息仍落新会话.md`），
> 11-28 00:58 拍板：**① 做 ② 用双入口 ③ 要（按条件提示）**。
> 两轮三人评审（千问 / 猫猫 / 小克）：
> `docs/reviews/REVIEW-20261127-往指定会话段发消息-三人审议.md`（方案，20 条 18 收 2 驳）
> `docs/reviews/REVIEW-20261128-施工单-第2轮.md`（施工单，20 条 18 收 2 判不需要）
> 施工单：`docs/design/PLAN-20261128-往指定会话段发消息-施工单-v2.md`
> 基线 v0.21.15 / schema v11 → **仍是 v11（零 DDL）**。by 知理 · 2026-11-28

---

## 0. 一句话

**「这条消息发到哪一段」从「服务端按 `started_at` 排序猜」变成「用户显式指定」，**
入口两个：归档段「取消归档并继续」、active 非最新段「在这段里继续」。
**不指定 = 今天的行为一个字没变。**

---

## 1. 为什么不做甲（刷 `started_at`）

缺陷稿里我原来推荐甲（一行 SQL）。六月选乙的理由是**功能性**，实现完发现乙其实更省：

| | 甲：取消归档刷 `started_at` | 乙：发送加 `sessionId` |
|---|---|---|
| 改什么 | 一行 SQL | 2 个取值点 + 前端状态 |
| 「看哪段」和「写哪段」 | 仍然绑死（`started_at` 同时当排序键和落点） | **拆开** |
| 分叉段 / 老 active 段想写进 | 做不到 | 能做到 |
| 代价 | 时间线顺序会跳 | 多一个前端状态 |

★ 最关键的论据：**乙不是新语义**。`retryMessage` / `continueMessage` 早就按
`msg.session_id` 落库 —— 点旧段里一条消息的「重试/续写」，新消息**本来就**落回那段。
乙只是让「发送」这条路跟上另外两条。

---

## 2. 服务端

### 2.1 `findSessionForSend(chatId, sessionId)`（`repo.ts`，只读）

三条约束（每条都对应一类事故）：

1. **只读，绝不回落 `activeSession()`** —— `activeSession()` 在找不到 active 段时会
   **`INSERT` 一行新 session**。写成 `getSession(id) ?? activeSession()` 就等于
   「目标段无效 → 悄悄建个新段再写进去」，比 409 坏一个量级。
2. **`chat_id` 在 WHERE 里**，不是查出来再比。
3. **非 active 就拒**，不替用户「顺手取消归档」（自动改状态 = 静默替人做决定）。

配套 `SendTargetError`（两个 code：`session_archived` / `session_not_found`）。

### 2.2 `resolveSendSession()`（`orchestrator.ts`）

```ts
if (!wanted) return activeSession(chatId);      // 不设目标 = 老行为
const r = findSessionForSend(chatId, wanted);
if (!r.ok) throw new SendTargetError(r.code);
return r.session;
```

★ 改完 `sendUserMessage` 只有 `:92` 那一行变了 —— 后面 `noteSystem` / `runRound` /
摘要 / 预算闸全跟 `session.id` 走，一处都不用动。

### 2.3 `previewRound` 同口径（第 4 参 `sessionId`）

- 传了就必须按那段算 —— **且必须调同一个 `findSessionForSend`**（三人一致：口径是判定函数，不是调用点的 if）
- 解析失败**不 4xx**，回 `sessionError` 给前端画（预览是打字的实时提示）
- 回执多 `sessionId` + `budget`

### 2.4 `SendResult` 多两个字段

```ts
sessionId: string;                                   // 真的落进哪段（前端切视图 / 验收比对）
budget: { downgrade, reason, used, limit };          // 预算闸结论
```

★ **`budget` 直接取 `budgetGate` 那一次的返回值，不许在回执里重算**。
为此把闸**提到刹车判断之前**算（它是纯函数、不花钱）—— 否则刹车早退那条 return 带不上
`budget`，验收「preview 与真实同口径」就没法比（千问第 2 轮点的）。

### 2.5 `after_anchor`（`listSessions()` 多一列）

「这一段里、摘要锚点之后、还能进 L1 的原文有几条」。只服务一个粗判据（≤2 → 提示）。

★ **排除表抽成常量共用**（`repo.ts`）：

```ts
L1_QUERY_EXCLUDED_KINDS    = ['summary_marker','memory_op','tool_call']   // 查询层（context.ts import）
L1_EFFECTIVE_EXCLUDED_KINDS= [...上面, 'pass', 'system_note']             // 净效果（after_anchor 用）
```

为什么拆两个：`system_note` **不在查询层**（v0.18.2 让 handoff note 能进 L1），
是下游 `capHandoffNotes()` 把非 handoff 的丢掉。各写一份 → 提示说「还有原文」实际装不进去。

★ 两处**已知偏差**（方向相反，写进注释了）：L1 只取 `limit+8` 条 → 这一列偏大（≤8）；
handoff note 最多 4 条 → 偏小（≤4）。**不许当「L1 实际条数」展示。**

---

## 3. 前端

### 3.1 `lib/sendtarget.ts`（新，纯函数）

`resolveWriteSessionId` / `shouldWarnAnchorTail` / `anchorTailHint` / `writeTargetLabel` / `newestActiveId`。

### 3.2 状态机（`store.writeTarget`）

`{ chatId, sessionId } | null`，**和 `sessionFilter` 完全独立**，**不持久化**。

| 事件 | 写目标 |
|---|---|
| 发完一条 | **保留**（不然连聊两句第二句飞回最新段），靠那行的 `×` 退出 |
| 409 已归档 | **保留** + 可行动错误（清掉 = 静默回落最新段 = 复刻原 bug） |
| 400 不存在 | **清** + 明示（留着只会死循环） |
| 切 chat / 新会话 / 分叉 | 清 |
| 本端归档目标段 | 立刻清（不等 WS） |
| WS `session_changed` | 重拉后**按 status 判**：目标段被归档才清（防竞态误清） |

### 3.3 双入口 + 「最新段不给按钮」

| 段状态 | 显示 |
|---|---|
| 最新 active | 「默认」标签，**没有继续按钮** |
| 其它 active | 「在这段里继续」 |
| archived | 「取消归档并继续」（先 unarchive 成功，再设目标） |
| 已是写目标 | 「正在往这段写」（点了取消） |

★ **最新段不给按钮**是这轮最漂亮的一笔：让 `writeTarget !== null` **天然等价于「非最新段」**，
于是「要不要弹二次确认」只判一个 null，不用再算一次谁最新。

★ 「取消归档并继续」**不许乐观先设目标** —— unarchive 失败时界面会写着「将发到 X」而库里还是 archived，一发生就是 409 死循环。

### 3.4 ★ 两条最容易漏的接线

1. **`StickerPicker` 也带 `sessionId`** —— 它是 `api.send` 的**第二个调用点**，绕开 `store.send`。
   不修的话：设了写目标「A 段」、输入框写着「将发到 A 段」，点个表情发出去落进最新段。
   （小克第 2 轮抓的，全仓库只有两条发送路径，他一个 grep 就看出来了。）
2. **发完切视图** —— `buildTimeline` 按「段内第一条消息的 seq」排序，往旧段写的话
   那句话会画在时间线中部，滚到底看不见。★ 但**没设写目标时不许动筛选**（用户可能正翻旧段历史）。

---

## 4. 验收

**新套件 `accept-send-target`：68 项**（`scripts/lib/suites.mjs` 已登记，`tsx: true`）。

| 组 | 验什么 |
|---|---|
| A 纯函数 | `resolveWriteSessionId` 四态 / `shouldWarnAnchorTail` 0-2-3 边界 / `newestActiveId` / 文案 |
| B 落段 | 不带 = 最新段；带 = 真落那段且**最新段一条不多**；跨 chat → 400；归档 → 409 |
| **B 关键** | **解析不许 fallback**：不存在 id → 400 且 **sessions 行数不变**（证明没偷偷建段） |
| C 同口径 | 预置老段超支 → **preview 与 send 的 `downgrade` + `reason` 完全相同**；反向阴性两边都 false |
| C2 | 归档段/不存在段 → **200 + `sessionError`**（不是空 speakers 了事），且与真发 409 的 code 同源 |
| D | `after_anchor`：锚点推到第 3 条 → 2；四类系统 kind + 软删一条 → **一条都不算** |
| E 接线 | 两个发送入口 / 最新段无按钮 / sessionError 有渲染 / 排除表只有一个真源 |

★ 这套自己也踩了两个坑（都已修，记在这里免得下次重犯）：
1. **`safe_mode` 下每轮会多一条 `system_note`** → 「条数 +1」这种绝对断言会假红，改成断言增量方向；
2. **锚点要按 `kind='text'` 取**，不能按「第 3 行」—— 行里夹着 system_note。

**回归**：`accept-sessions.mjs:166-169` 那条**旧断言显式改写**了（原来把旧行为写成预期）：

```diff
-ok('允许两段同时 active（和分叉同口径，取最新那段收新消息）', ...)
+ok('两段可以同时 active（分叉口径不变）', ...)
+ok('★ 不指定 sessionId 时仍落最新段（默认行为不许变）', ...)
```

---

## 5. 这一轮学到的三件事

### ① 「名字像纯查询」的函数可能带写副作用

`activeSession()` 在找不到段时会 `INSERT`。任何「按 id 找段」的新路径都不能拿它当兜底 ——
那等于把「找不到」翻译成「建一个新的」。
★ 看到名字像只读、实现里有 `INSERT` 的 getter，先当**写操作**对待。

### ② 把一个运行时判断换成类型不变式

「最新段不给继续按钮」之后，`writeTarget !== null` ⟺ 非最新段。
一个 null 判断替掉了「弹二次确认时再判一次谁最新」。**先问「这个状态能不能靠值域排除掉一半」**，
而不是在每个使用点各判一次。

### ③ 评审看不到源码时，会把 spec 的旧话当现状

千问这轮说「`lastN` 排掉 `system_note`（v0.6.1 修的）」—— 实际 v0.18.2 特意改成**不排**。
**结论对、机制错一半**（真凶是下游 `capHandoffNotes`）。
给评审的稿子该固定带一节「已修清单 + 与 spec 有意不一致的地方」。

---

## 6. 未做（留档）

- **`shouldSummarize()` 的闸没动**：`turns >= 20 || tokens > 30000`，turns 过 20 就恒真。
  往旧段连写时理论上可能每轮都摘一次（真花钱）。实测 live 库平均 6.4 轮一次，今天不炸。
  → 加了个观测探针（`tmp/probe-summary-amplify.mjs`），红了另开一轮。
- `pickSpeakers` 的窗口仍是 **chat 级**（不按段切）—— 有意为之。
- 「新会话」仍是全归档（`repo.ts:585`，2026-11-20 治孤立 active 的闸，不许放宽）。

by 知理 · 2026-11-28
