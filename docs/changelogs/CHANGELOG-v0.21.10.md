# CHANGELOG v0.21.10 · `refill` 删除 + 每人每轮发言上限 + 冷却口径修正

> 2026-11-26 下午。**无 schema 变更**（还是 v11）。
> 验收：**77 套 / 2627 项全绿**（本轮前 76 套 / 2599 项）。
> by 知理 · 生成于 2026-11-26 13:20

---

## 一句话

`pool_mode` 从三档变两档；新增 `max_speaks_per_agent`（默认 1，装上不改任何现有行为）；
冷却不再把「本轮自己说的话」和「工具调用记录」当成发言。

---

## 1. `refill` 这一档删掉了

六月当天拍板。它从加进来那天起就是死代码 —— 池空要「放宽窗口」那件事，
`strategy.ts` 的 LRU 补齐早就代劳了，两个模式跑出来是同一份结果。

| 改了什么 | 位置 |
|---|---|
| 类型收窄成 `'once' \| 'merge'` | `types.ts`（server + web） |
| `parseRules` 读到 `refill` → 归一化成 `once` + **按 chatId 去重**打一次 WARN | `repo.ts` |
| `normalizeRules` 再兜一次（这条路不经过 parseRules） | `brakes.ts` |
| 删掉 `refill` 死代码那段的注释改成实话 | `strategy.ts` |
| **删掉 `applyPoolMode` 整个函数**（全库零调用的重构遗孤） | `brakes.ts` |
| 设置页去掉 refill 选项 | `Settings.tsx` |

★ **live 库实测有 2 个群在用 `refill`**（v0.19 模型档位、v0.18 文件工作台）。
重启后的日志里已经打出来了：

```
[rules] 01M82W9YZN1SQX9VARD9JJ3K0D: pool_mode='refill' 已废弃（等价 once），已按 once 运行。
[rules] 01M8288GMZ4NF91F6NZK7A6K9H: pool_mode='refill' 已废弃（等价 once），已按 once 运行。
```

下次保存规则时会写回 `once`。

---

## 2. 新旋钮 `max_speaks_per_agent`（默认 1）

**每人每轮最多说几次。** 默认 1 = 和以前完全一样（一人一句），想要小群能连聊的拨到 2。

它和 `pool_mode` 是**两条正交的轴**：
- `pool_mode` —— 窗口内说过话的人还能不能进池
- 本字段 —— 一轮里同一个人最多被抽中几次

### 三套计数（别再合并回去）

| 名字 | 什么时候 +1 | 谁在用 |
|---|---|---|
| `spoken` | **抽中即记** | 防重抽 / 点名 fresh / 续轮判定 / min_speakers |
| `delivered` | **成功发出才记** | `max_speaks_per_agent` 的配额 |
| `attempted` | 抽中即记 | 防「失败→重抽→失败」烧光子轮预算（上限 `cap + 1`） |

★ 以前那个 `spokeCount` 就是 `delivered` 的前身，但**全库没有一处读它**，等于白记。现在接上了。

### 判据复用，不另写

「真发出去了」= `turn.ts` 的 `visibleOutput`（正文 ∪ 表情 ∪ 文件 ∪ 折叠的全文），
由 `TurnResult.delivered` 透出来。**不另写一份** —— 两处各写一份就是下一个「两套口径拆台」。

### 被点名的人不受它限制

六月拍板。点名就是一次，而且是所有刹车里优先级最高的那条（DESIGN §7.2 ①）。
cap 只管「池子抽出来的人」。

### 抽签从「纯加权随机」改成「分桶」

`weightedSampleWithoutReplacement` 拿到 pool 会自己按 `u^(1/w)` 重排，
**调用前怎么 sort 都没用**。cap ≥ 2 之后人会回池，纯随机在 4 人群里很容易跑成 A-B-A-B
让 C/D 全程罚站。所以新增 `bucketSampleByCount()`：先只在「说得最少」那档里加权抽，
不够再往下一档补。

---

## 3. 冷却口径三处修正

### 3.1 排除本轮

`cooling()` 多一个 `before` 参数，`created_at < before` 才算。
`before` 就是 `sendUserMessage` 入口捕获的 `roundStartedAt`（毫秒，和 `repo.ts` 的 `now()` 同源）。

★ 为什么不能等 `newRoundState` 里取：`:205` 判首轮冷却时 `RoundState` 还没创建。

### 3.2 ★ 只认「真的说了话」

以前条件是 `kind !== 'pass'`，于是 **`tool_result` / `file` / `sticker` 全算「说了一条」**。

实测（live 库，工具消息最多的会话）：最坏的 30 秒窗口里同一个 agent 被算成 **6 条**，
其中 **5 条是工具结果** —— 一个忙的工具回合，能在他说第一句正文之前就把自己冷却掉。

改成 `isDeliveredMessage()`：`status === 'done'` 且 `kind` 是 text（正文非空）/ sticker / file / image。

### 3.3 顺手挡住 `queued` / `aborted` 占位

占位消息的 `kind` 也是 `'text'`，光按 kind 过滤挡不住。
`aborted` 那条正文还写着「（本轮提前收束：…）」，落在本轮结束后 —— 下一轮的 30 秒窗口会把它当真发言。

---

## 4. ★ 两个必炸雷（这轮评审逼出来的）

### 4.1 占位建库没传 `attemptIdx`

`messages` 表有 `UNIQUE(chat_id, round_token, sender_id, attempt_idx)`，
而 `appendMessage` 不传时默认 `attemptIdx = 0`。

→ 同一轮里同一个人被抽中第二次（cap ≥ 2 或失败重抽）**100% 撞唯一键**，
然后被 `if (!isUniqueViolation(e)) throw e; continue;` **静默吞掉** —— 消息不出现，界面上什么都不显示。

以前不炸是因为 `spoken` 是硬过滤，一人一轮最多被抽中一次。**新旋钮一开就必炸。**

### 4.2 `spokeCount` 是 `Map`，用下标取值永远是 `undefined`

`undefined < cap` 恒真 → **cap 完全失效，而且测试全绿**。
这正是这个项目最恨的假绿。改成 `.get(id)`，并进验收。

---

## 5. 验收

| 套件 | 变化 |
|---|---|
| **`accept-max-speaks`** | **新增，21 项** |
| `accept-strategy-edges` | 23 → **29 项**（新增 ⑦ 入池四条件 + 两条防假绿） |
| `accept-brakes` | ⑥ 从「refill 连续 3 轮出人」改成「老值归一化成 once 且行为等同」 |
| `accept-cost-fx` | 72 → **77 项**（prompt ⑥：价目名下拉 + CSS 类存在性） |
| `accept-portable` | 重跑通过（31/31） |

### 5.1 同轮追加：价目表补录 + 成本页模型名下拉（16:30）

六月 16:10 追加的三件事，同批做完：

- **价目表补录**：按 `F:\Desktop\open-design成本.csv`（美元 / GB18030），汇率 **6.66**，
  只写 open-design 的 **45 个模型**（其他 provider 按六月要求先不补）。
  每行都标 `price_currency='USD'`。★ CSV 的分档注释行在价格行**后面**，
  第一版看错了方向，`gpt-5.6-sol` 拿到高档价、`claude-opus-4.8` 被整条跳过 —— 改成看下一行才对。
  分档模型**只取基础档**（保守口径）。
  实测：新调用开始计价（glm 一轮 ¥0.00198，`priced=true`），历史不回填。
- **成本页「模型名」做成下拉**：`<input list> + <datalist>`（可选可输），候选 = 该供应商已缓存模型 ∪ 价目表已有模型；
  价目表每一行**可点**载入表单，改价不用重抄模型名。
- ★ **顺手修两个空 className**：`styles.tiny`（人工补充的「删」按钮从来没被样式过）和
  `styles.pageInfo`（审计分页那行）。验收里加了一条**通用断言**：把 `Settings.tsx` 全量 `styles.X`
  逐个查 CSS 有没有 —— 现在 94 个全有。

详见 `docs/reviews/PRICES-20261126-价目表补录.md`。

`accept-max-speaks` 里最值钱的几条：

| 断言 | 怎么让它红 |
|---|---|
| cap=1 全回归（3 人各一句就停） | 默认改 2 就红 |
| cap=2 + 3 人群跑满 6 句且每人正好 2 句 | 不换 `poolBase` 就红 |
| **同一个 agent 的第 2 条真的落库了**（`attempt_idx` 不再撞唯一键） | 不修 4.1 就红 |
| merge 档也跑满 6 句 | 只改初始建池、漏补齐就红 |
| pass 没吃掉配额（先 pass 过的 a1 仍说满 2 句） | `noteSpoke` 不拆就红 |
| cap=3 + `cooldown_max=2` 仍能超过 2 句 | 冷却不排除本轮就红 |

★ 写这套时踩了两个坑，都记在注释里了：
① `GET /api/chats/:id/messages` **默认过滤 pass**（`excludePass ?? true`），别拿它当前置断言；
② `POST .../messages` 是异步的，返回时占位还没落库 —— 直接轮询会看到「队列空」就判「跑完了」。

---

## 6. 踩坑记录

| 坑 | 症状 | 教训 |
|---|---|---|
| **简化伪代码省掉的条件会被当成不存在** | 两个模型据此提出了不存在的异议（merge 绕冷却、LRU 补回冷却者） | 给评审要么给真代码，要么在伪代码旁写「以下条件被省略」 |
| **shared 副本分叉** | `data/files/shared/podchat-review-20261125/` 里的 `strategy.ts` 是 411 行旧版（还含 `refillPool`），源码 476 行 | 下一轮评审前必须重新同步，否则模型改的是空气 |
| **预排序 + 加权随机 = 白排** | 我第一版施工单写的「按次数升序作主排序键」物理上不成立 | 要影响加权随机的结果，只能改权重或分桶 |
| **`--experimental-transform-types` 在当前 Node 不存在** | flag 报错 | 只加 `--experimental-strip-types`；另外 `import 'x.js'` 在 strip-types 下不会回落到 `.ts` |

---

## 7. 没做的

- **`max_speaks_per_agent` 上限夹到 5** —— 和 `pool_size` 一致，没做「>5 二次确认」那套 UI。
- **历史消息里那些「被误判成发言的 `tool_result`」** 没有回溯修正 —— 它只影响冷却判断，不回写数据。
- **`refill` 的存量数据**只做了运行时归一化，**没有批量写回库**（下次保存规则时自然落 `once`）。

by 知理 · 生成于 2026-11-26 13:20
