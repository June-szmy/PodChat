# 接下来要做什么：`refill` 删除 + `max_speaks_per_agent`（两次拍板后的施工单）

> 六月 2026-11-26 11:30 拍：**`refill` 删掉**。
> 六月 2026-11-26 11:35 拍：**`max_speaks_per_agent` 默认 1**。
> 六月 2026-11-26 11:45 拍：**cooldown 改成「本轮消息不计入」**。
>
> ★★ **2026-11-26 12:20 已按四人评审修订**（千问/吉米奈/小克/小白，13 条意见全部核实成立）。
> 修订明细见 `docs/reviews/REVIEW-20261126-施工单核实.md`，本文标 ★修订★ 的都是改过的。
>
> by 知理 · 2026-11-26 12:00（12:20 修订）

---

## 0. 一句话

**两件事，一个 build，一套验收。** 三处拍板互相咬合（删 `refill` 让 `pool_mode` 变两档、新旋钮依赖 `spokeCount`、cooldown 口径决定旋钮能不能用），
所以**必须同一批做完再一次 build**——分开做会两次重启 dist、两次跑全量验收。

---

## 1. 任务 A：删掉 `refill`

### 1.1 现状摸底（已实测）

`scripts/probe-rules-inventory.mjs` 扫了 live 库 13 个未归档会话：

| 值 | 数量 | 分布 |
|---|---|---|
| `once` | 11 | 全部 DM + 摸鱼区 + v0.20/v0.21 评审群 |
| **`refill`** | **2** | **v0.19 模型档位 设计评审**、**v0.18 文件工作台 设计评审** |
| `merge` | 0 | —— |

→ **有真实存量数据要迁移**，WARN 那条不是走过场。

### 1.2 改动清单

| # | 文件 | 改动 |
|---|---|---|
| A1 | `types.ts:244` / `:287` | `'once' \| 'refill' \| 'merge'` → `'once' \| 'merge'` |
| A2 | `types.ts:397` 附近 `DEFAULT_RULES` | `pool_mode: 'once'`（不动） |
| A3 | `repo.ts:63` `parseRules` + `brakes.ts:12` `normalizeRules` | ★修订★ **两处都要**：读到 `refill` → 归一成 `once` 并打 WARN（**按 chatId 进程内去重**）；`normalizeRules` 也要兜一次（`orchestrator.ts:368` 走的是它）。★ `parseRules` 只收 JSON、**拿不到 chatId**，打日志得补参数或挪到 `chatRules(chat)` 那里 |
| A4 | `strategy.ts:192-193` / `:242` / `:291` / `:428` | 类型收窄；`weightFor` 的签名跟着改；`:348-367` 那段「已删除」的大注释压缩成三行实话 |
| A5 | `brakes.ts:189-214` `applyPoolMode` | **整个函数删掉**（全库零调用，三方评审逐个核过：是早期重构遗孤，非互补） |
| A6 | `Settings.tsx:2430` | 去掉 `<option value="refill">` |
| A7 | `apps/web/src/lib/types.ts:222` | 类型跟着收窄 |
| A8 | `accept-brakes.mjs:315-330`（⑥） | 「refill 连续 3 轮都抽到人」改成「老值 `refill` 写进去能解析、行为等同 once」 |
| A9 | `accept-strategy-edges.mjs:261-318`（⑥） | 从「refill ≡ once」改成「`refill` 被归一化成 `once` 且打了 WARN」 |
| A10 | 文档 | `spec/02-数据与会话.md:72`、`spec/03-群聊与上下文.md:200`、`spec/08-界面与配置.md:155`、`DESIGN.md` 版本行、`KNOWN-ISSUES.md:114` |

★ A5 是白捡的清理：`applyPoolMode` 是个**从未被调用过**的函数（`pool_mode` 的真实逻辑在 `strategy.ts` 里），
删 `refill` 正好把它一起带走。

---

## 2. 任务 B：`max_speaks_per_agent`（默认 1）

### 2.1 核心：把已经白记的数接上

`RoundState.spokeCount: Map<string, number>` **一直在记**（`brakes.ts:52`、`noteSpoke` 里 `+1`），
但**全库没有一处读它**。所以这个功能的主体不是加字段，是接线。

★修订★ **但它是 `Map`，不是 plain object** —— 施工单原来写的 `spokeCount[a.id]` 永远拿到 `undefined`，
`undefined < cap` 恒真 → **cap 完全失效且测试全绿**。必须 `.get(a.id)`，且这条要进断言。

### 2.2 ★修订★ 必改：占位建库要传 attemptIdx（不修会静默吞消息）

`orchestrator.ts:619` 建 queued 占位时**没传 `attemptIdx`**（默认 0），
而 `messages` 表有 `UNIQUE(chat_id, round_token, sender_id, attempt_idx)`（已实测）。

→ 同一轮第 2 次抽到同一个 agent（cap≥2 或失败重抽）**100% 撞唯一键**，
被 `:631-633` 的 `if (!isUniqueViolation(e)) throw e; continue;` **静默吞掉**——
消息不出现，UI 上什么都不显示。

改法：`attemptIdx: nextAttemptIdx(chat.id, ctx.roundToken, agentId)`。

★ 连带：`MAX_ATTEMPTS_PER_ROUND = 3`（`:1030`）跟 `attempt_idx` 是同一个数，
cap 调到 3~5 时正常发言就把额度用光，用户点手动重试会被告知「已经试了 3 次」。
**「本轮发言次数」和「重试次数」必须拆成两个计数器。**

### 2.3 ★修订★ 五处必须同时改（漏一处 = 没做）

| # | 文件:行 | 现在 | 改成 |
|---|---|---|---|
| B1 | `strategy.ts:297` `poolBase` | `!spoken.has(a.id)` | `(delivered.get(a.id) ?? 0) < cap`（**不是 `spokeCount[...]`**） |
| B2 | `strategy.ts:299-301` `pool`（once/merge 分支） | 继承 B1 | 继承 B1（改了 B1 就自动跟着） |
| B3 | `strategy.ts:305-307` LRU 补齐 `rest` | 继承 B1 | 继承 B1 |
| B4 | `orchestrator.ts:286` / `:591` `noteSpoke` | 抽完立刻 +1 | **拆两套**（见 2.4） |
| B5 | `brakes.ts:87` `cooling` | 拿全量历史算 | **排除本轮 + 只看 `status='done'`**（见任务 C） |
| **B6** | `orchestrator.ts:619` 占位建库 | 没传 attemptIdx | ★新增★ `nextAttemptIdx(...)` |
| **B7** | `orchestrator.ts:544-553` `runForcedSpeaker` | 成功也不记账 | ★新增★ 成功后也要记账 |
| **B8** | `brakes.ts:12-28` `normalizeRules` | 没管这两个字段 | ★新增★ `pool_mode` 归一 + `max_speaks` clamp |

★ 千问原话：「初始建池、LRU 补齐、merge 三处只要漏一处，merge 档就照样第 3 波死。」

### 2.4 ★修订★ 拆两套计数（小克提的，三方都认）

`state.spoken` 不只喂 `pickSpeakers` ——
`brakes.ts:163` `shouldContinueRound` 读 `spoken.length`，`min_speakers` 兜底也靠它。
直接把 `noteSpoke` 挪到「成功才记」会让**全员 pass 的轮 `spoken.length` 变成 0**，续轮判定全变。

| 名字 | 什么时候 +1 | 谁在用 |
|---|---|---|
| `spoken` | **抽中即记**（保持现状） | 防重抽 / 点名 fresh / 续轮判定 / min_speakers |
| `delivered` | **成功发出才记** | 只给 `max_speaks_per_agent` 用 |

`delivered` 的判据**直接复用 `turn.ts:1145` 的 `visibleOutput`**（= text ∪ sticker ∪ file ∪ trimmedInfo），
v0.14 定的，别写第二份。需要把它从 `TurnResult` 透出来（现在没有，见 2.5）。

### 2.5 ★修订★ TurnResult 要补 delivered

`turn.ts:94-106` 的 `TurnResult` **只有** `ok / status / text / usage / pass / error / contextStats`，
没有 `delivered` / `sentStickers` / `sentFiles`。

→ agent 只发表情或只发文件时 `result.text === ''`，按正文判会漏记，
和 §9「表情/文件算发言」直接矛盾。

改法：把 `visibleOutput` 透进 `TurnResult`。

### 2.6 新字段

| 项 | 值 |
|---|---|
| 名 | `max_speaks_per_agent`（`chat.rules_json`） |
| 默认 | **1**（已拍） |
| 夹取 | `clamp(1, 5)` |
| 老配置无此字段 | ★修订★ **静默按 1，不打 WARN**（见任务 A 的 A3 说明） |
| 派生显示 | 「本轮理论上限 ≈ 人数 × 次数」（UI 里算给用户看） |

### 2.7 ★修订★ 公平性：必须分桶，不能预排序

`probe-reentry-fairness.mjs` 实测现在**没有**「次数少优先」（`speak_weight` 全是 1，纯加权随机）。

★ **原施工单写的「抽签前按 spokeCount 升序作主排序键」是物理上不成立的**：
`weightedSampleWithoutReplacement`（`strategy.ts:160-173`）拿到 pool 就自己按 `u^(1/w)` 重排，
调用前怎么 sort 都没用。

**改法：按 `spokeCount` 分桶**——先从最小次数的桶里加权抽，不够 `want` 再往下一档补。
`speak_weight` 在桶内仍然生效。

### 2.5 UI（`Settings.tsx`）

单开一组「本轮发言限制」，把 `max_speakers_per_round` 也挪进去：

```
本轮最多几人开口（人）      max_speakers_per_round    ← 从上面挪下来
每人最多说几句（次/人）      max_speaks_per_agent      ← 新增，值=1 时灰字「一人一句（现状）」

── 接力总量 ──
接力最大跳数                max_agent_chain
总抽取预算                  poolBudget

── 候选池 ──
候选池大小                  pool_size
```

命名撞脸风险（千问）：`max_speakers_per_round` vs `max_speaks_per_agent` 长得很像，
**必须靠单位括注区分**：「几人（人）」vs「几句（次/人）」。

---

## 3. 任务 C：cooldown 排除本轮消息（已拍）

### 3.1 ★修订★ 改法

`cooling()` 多一个参数 `roundStartedAt?: number`，过滤时加 `m.created_at < roundStartedAt`。

**`roundStartedAt` 从哪来**：`orchestrator.ts:205`（preview）/ `:408`（首轮）判冷却时，
`state` 要到 `:285` 才 `newRoundState` 创建 —— **`state.startedAt` 在那两处还不存在**（千问和吉米奈都提了）。

→ 在 `sendUserMessage` 入口捕获 `const roundStartedAt = Date.now()`，同时喂给
`newRoundState` 和三个 `cooling()` 调用点。

★ 单位已核：`repo.ts:24` `const now = () => Date.now()` —— **毫秒**，和 `Date.now()` 同源，可直接比。
（小克提的更稳方案是用 `seq` 边界，免疫时钟精度；但那是实现细节，先按时间，出问题再换。）

### 3.2 ★ 顺手修一个真 bug（我这轮新查出来的）

`cooling()` 的过滤条件是 `sender_kind === 'agent' && kind !== 'pass'` ——
**`tool_result` / `file` / `sticker` 全算「说了一条」**。

`scripts/probe-cooldown-kinds.mjs` 实测：live 库里工具消息最多的会话，
最坏的 30 秒窗口里同一个 agent 被算成 **6 条**（`cooldown_max` 默认 2），
其中 5 条是 `tool_result`，只有 1 条是真正文。

> **→ 一个忙的工具调用回合，能在他一句正文都还没说的时候就把自己冷却掉。**

★修订★ **改法（三方意见合并）**：不用自己写 kind 清单，**复用 `turn.ts:1145` 的 `visibleOutput` 判据**
（text ∪ sticker ∪ file）——v0.14 就定过，写第二份就是下一个「两套口径拆台」。

★ 还要加两个条件（吉米奈 + 小白都提了）：
- **`status === 'done'`**：`queued` 占位 / `error` / `aborted` 的 `kind` 也是 `'text'`，会污染
- **按 turn 去重，不按消息条数**：一轮 `send_file` 最多发 3 个，按条数会被算 3 次

★ 特别注意 `aborted` 占位：`orchestrator.ts:654` 给它写的正文是「（本轮提前收束：…）」，
落在**本轮结束后**，下一轮的 30 秒窗口里它就是一条真发言。不修会让冷却凭空多一条。

这条不改，任务 B 的 `delivered` 和 cooldown 会继续用两套口径互相拆台。

### 3.3 三个闸收进一条不变量

```
进第 7 步（抽签）的 pool 里，任何人必须同时满足：
  ① enabled
  ② 不在 effectiveMentioned
  ③ delivered.get(id) < max_speaks_per_agent     ← 不是 spokeCount[...]
  ④ 不在冷却（本轮消息不计，且只算 status=done 的 delivered 消息）
```

**四种不合格各喂一个，每种都要能红**（小克要求，照 v0.12 刹车那个坑）。

★ 另加三条「防假绿」断言（都是这轮评审逼出来的）：
- `spokeCount` 用 `Map` 下标取值 → 断言必须红（现在这种写法会静默失效）
- 占位建库没传 `attemptIdx` → cap≥2 时第二条必须出现，不能静默消失
- 预排序当排序键 → 断言必须红（加权随机不看进来顺序）

---

## 4. 执行顺序（一次 build）

```
① 先写断言（红）        accept-max-speaks 骨架 + 改 accept-brakes/accept-strategy-edges
② 任务 A：删 refill      做完单独跑 accept-brakes + accept-strategy-edges
③ 任务 C：改 cooling     做完跑 probe-cooldown-* 全部
④ 任务 B：接 spokeCount  做完跑 accept-max-speaks
⑤ npm run build（$env:TMP 先指 tmp\esbuild-tmp）
⑥ 重启 dist（别重启宿主）+ 跑全量 accept-parallel
⑦ 更新文档 + HANDOFF
```

★ **tsx 全绿 ≠ dist 能跑**（v0.17.2 `createRequire` 那次）。⑥ 必须是 dist 上跑。

---

## 5. 验收要点

### 新增 `accept-max-speaks`（预估 20~24 项）

| 断言 | 怎么让它红 |
|---|---|
| cap=1 全回归（3 人群第 3 波散场） | 默认改 2 就红 |
| cap=2 + 3 人群跑满 6 句 | 不换 B1 就红 |
| cap=2 + **merge 档**也能跑满 | 只改初始建池、漏补齐就红 |
| cap=2 时**同一 agent 的第二条真的出现了** | ★新增★ 占位不传 attemptIdx → 静默吞消息就红 |
| pass 不吃配额 | B4 不改就红 |
| 报错不吃配额 | 同上 |
| ★ 报错**不能变成无限重抽** | ★新增★ `attempted` 不单独记就红（见下） |
| 只发表情 / 只发文件算一次 | ★新增★ `TurnResult` 不补 `delivered` 就红 |
| `runForcedSpeaker` 成功也计数 | ★新增★ B7 不做就红 |
| tool_result 不算「说了一条」 | C.2 不改就红 |
| `queued` / `aborted` 占位不算 | ★新增★ 不加 `status='done'` 就红 |
| 本轮消息不计入冷却 | C.1 不改就红 |
| 老配置缺字段 → **静默**按 1 | ★修订★ 不打 WARN 才对（原写反了） |
| `refill` 老值 → 归一 once 且**打一次 WARN** | A3 不做就红；★去重后要测「首次打、后续不打」两态 |
| 四种不合格各一条不变量 | 拆掉任一过滤就红 |

### ★新增★ 失败重抽不能变成自动重试（三方都提了）

`delivered` 只在成功时 +1 → 报错的人下一子轮还是 0 → 被重新抽中 → 报错 → …
一直刷到 `HARD_MAX_SUBROUNDS`。这**从侧门推翻了 11-24 拍板的「已开始的调用不自动重试」**。

**改法**：`delivered`（给 cap 用）之外再记一个 `attempted`（抽中即记），
`attempted >= cap + 1` 就不再自动抽它。确定性错误（模型配错）也不会烧满预算。

### 改存量套件

| 套件 | 改什么 |
|---|---|
| `accept-brakes` ⑤（`scope=all`） | 断言「预热 2 条后第三轮被拦」——**现在预热靠用户发消息跨轮，不受 C 影响**，不用改；但要补一条「本轮内连说被拦」 |
| `accept-brakes` ⑥ | refill 改成「老值能解析 → 归一化 once」 |
| `accept-strategy-edges` ⑥ | 同上 |
| `accept-portable` | 它会读包里的 `SCHEMA_VERSION`——**这次不动 schema（还是 v11）**，但 `DEFAULT_RULES` 变了要重跑 |

---

## 6. 版本与文档

| 项 | 值 |
|---|---|
| schema | **不动，还是 v11**（`max_speaks_per_agent` 进 `rules_json`，不加列） |
| 版本号 | v0.21.10（行为变更，无 schema 变更） |
| 要更新的文档 | `spec/02`、`spec/03` §7.2/§7.5、`spec/08` §15 表、`DESIGN.md` 版本行、`KNOWN-ISSUES.md`、`HANDOFF`（或新开一份）、`todo/TODO.md` |
| 新增文档 | `docs/changelogs/CHANGELOG-v0.21.10.md` |

---

## 7. 我发现的、要单独记一笔的四件事

1. **`applyPoolMode` 是死函数** —— `brakes.ts:197` 定义，全库零调用。删 `refill` 顺带清掉。
2. **`cooling` 把工具消息算成发言** —— 见 §3.2，实测 6 条/30 秒。这条**不在任何人给我的清单里**，是我查 `kind` 分布时撞见的。
3. **live 库有 2 个 `refill` 群** —— 迁移 WARN 那条不是仪式。
4. **`shouldContinueRound` 一次都没读 `spokeCount`**（`brakes.ts:147-165` 只读 `autoTurns/chain/poolRounds/spoken.length`）—— 所以丙方案（只重入不设次数）在 2 人群里会变成「谁被抽中谁吃光 `poolBudget`」。这解释了为什么必须选甲。

---

## 7.5 本轮新增的探针（全部可复跑，全绿）

跑法统一：`node --experimental-strip-types scripts\probe-xxx.mjs`（**别用 tsx**，沙箱里 spawn esbuild 会 EPERM）。

| 文件 | 盯什么 | 结果 |
|---|---|---|
| `probe-refill-lru.mjs` | 四条硬条件不被 LRU 绕过 + once≡refill | **7/7** |
| `probe-refill-lru-mutation.mjs` | 拆掉冷却过滤，断言能不能红 | **两组变异全杀** |
| `probe-cooldown-reentry.mjs` | 本轮消息算不算冷却 | **8/8** |
| `probe-cooldown-wallclock.mjs` | 冷却只看挂钟不看轮次 | 演示快轮/慢轮差异 |
| `probe-cooldown-cap.mjs` | cap 被 cooldown 吃掉 | 快轮 cap=5 → 实际只有 4 条 |
| `probe-cooldown-kinds.mjs` | 哪些 kind 被算成「说了一条」 | **tool_result 也算，最坏 6 条/30 秒** |
| `probe-cooldown-window.mjs` | 60 条窗口够不够 | 够（超额供给），**我判错过一次，已更正** |
| `probe-reentry-fairness.mjs` | 有没有「次数少优先」 | 没有，是随机撞的 |
| `probe-spokecount-timing.mjs` | `noteSpoke` 何时 +1 | **4/4**，抽到就记 |
| `probe-rules-inventory.mjs` | live 库 pool_mode 分布 | once 11 / **refill 2** / merge 0 |
| `probe-review-verdicts.mjs` | ★新增★ 四人评审那 13 条意见逐条核实 | **13/13 全部成立** |
| `probe-unique-round.mjs` | ★新增★ `messages` 表的 UNIQUE 约束 | 确认有 `UNIQUE(chat_id, round_token, sender_id, attempt_idx)` |

---

## 7.6 ★新增★ 一个必须先处理的坑：shared 副本已经分叉

`data/files/shared/podchat-review-20261125/strategy.ts` 是 **411 行旧版**（`refillPool` 死代码还在），
源码是 **476 行新版**。哈希不同：

```
源码 8373274DCB4AD1405E2D778D99ECE59A9AEC66BA4D8E55460933BD8D807063D2
副本 1E5975EF05040BD8AD9EA49C0393D4C3833DB5107EA085D694DFB99C5250B27E
```

→ **这轮四个模型读的是旧版**，凡引用 `strategy.ts` 行号的意见都对不上源码。
结论我逐条核过仍然成立，但**下一轮评审前必须重新同步 shared 副本**，否则他们改的是空气。

---

## 8. 待确认（我按默认走，有异议喊停）

| 项 | 我的默认 | 评审后状态 |
|---|---|---|
| 表情 / 文件算不算「说了一次」 | **算** | ✅ 四方一致，但要用 `delivered` 判据 |
| `max_speaks_per_agent` 夹取上限 | **5**（和 `pool_size` 上限一致） | 无异议 |
| 老配置缺字段的行为 | ~~按 1 + WARN~~ → ★修订★ **静默按 1** | 四方一致：缺字段是常态，不是异常 |
| 版本号 | v0.21.10 | 无异议 |
| ★新增★ 被 @ 的人适不适用 cap | **不适用**（点名就是一次），cap 只管池子 | **这条要六月点头** |

by 知理 · 生成于 2026-11-26 12:00（12:20 按四人评审修订）
