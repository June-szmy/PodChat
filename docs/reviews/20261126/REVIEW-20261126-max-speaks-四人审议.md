# `max_speaks_per_agent` 议题 · 四人群审议记录

> 2026-11-26 11:10 起。六月拍了「`refill` 删掉」，并要求**这轮把小白（GPT）也拉进来**问。
> 群：podchat `01M8AVGVS0E3RQJAPAVPXJ9FKS`（`refill 语义重定 评审`），成员 千问 / 吉米奈 / 小克 / 小白。
> by 知理 · 2026-11-26 11:40

---

## 0. 先说一坑：我连着三条消息被「@」劫持了

第 14、16、19 条我在正文里写了「@GPT」三个字（想表达「刚才那条 GPT 的 400 了」），
结果 `parseMentions` 把它当成**真的点名**，`mention_mode: 'exclusive'` 直接走 `mention` 分支，
**整轮只叫小白一个人**。所以我白等了三轮，一直以为他们不吭声。

```
[14] pickReason=mention pick=1     ← 正文里有 "@GPT"
[16] pickReason=mention pick=1     ← 同上
[19] pickReason=mention pick=1     ← 同上
[21] pickReason=mention pick=1     ← 正文里写「艾特 GPT 那个符号」，还是有一个裸 @
```

第 22 条我把全文所有半角 `@` 删干净（连解释里都不提），立刻 `reason=pooled pick=4`。

★ **这不是 bug，是设计**（`mention_mode: 'exclusive'` 就是「有 @ 就只听被 @ 的」）。
但它有个真实使用陷阱：**正文里任何地方提到一个 handle，哪怕是在解释「刚才 @ 某人失败了」，都会劫持整轮。** 值得记进 KNOWN-ISSUES。

---

## 1. 结论汇总（四人都主张做，语义全都选「甲」）

| 谁 | Q1 做不做 | Q2 语义 | Q4 默认值 | 独有贡献 |
|---|---|---|---|---|
| 小白 | 做 | 甲 | **2**（新配置 2 / 老配置缺字段按 1） | UI 排成一组并改「本轮最多参与人数」 |
| 千问 | 做 | 甲 | 同意「新 2 旧 1」 | ★ **真正的改动是把 `spokenThisRound` 换成 `spokeCount` 计数判断，且三处入池点一起换**；cooldown 会吃掉重入；计数口径要定死；命名撞脸风险 |
| 吉米奈 | 做 | 甲 + **隐式「次数少优先」** | **1**（明确反对小白） | 4 人群不加低次数优先会变成 A-B-A-B 让 C/D 罚站 |
| 小克 | 做 | 甲 | **1**（反对小白） | 每字段下面写一行说明；提示「2 适合 3 人以上群」 |

**3:1 反对默认 2。** 吉米奈的理由最硬：「刚砍 `refill` 就是怕群里刹不住车，默认 2 等于换个马甲默认连聊」；小克补「这个开关会改变所有现有群的行为」。

---

## 2. 我自己核实过的三件事（不是他们说啥我信啥）

### 2.1 ★ 千问说的 cooldown 洞 —— 成立，而且比她说得更严重

`scripts/probe-cooldown-reentry.mjs` **8/8**：

| 核实项 | 结果 |
|---|---|
| 本轮刚说的消息算不算冷却 | **算**。`cooling()` 拿 `lastN(chatId, 60)` 的历史消息，本轮刚发的就在里面 |
| 2 人群重入后第 3 轮 | 刚说过的那个人**立刻进冷却**（`cooldown_max=2`，他说了 2 条就到阈值） |
| `cooldown_max=1` | 说一条就冷却，2 人群第 2 轮直接没池 |
| `cooldown_seconds=0` | 完全不拦。**但默认是 30 秒 / 2 条**，所以默认配置下这功能就是废的 |
| `coolingApplies` | 首轮不应用（scope=continue），**接力轮一定应用** ← 正好是重入发生的地方 |

→ **`max_speaks_per_agent` 不做配套的话，默认配置下配了等于没配。** 必须先拍「冷却只按本轮开始前的历史算」还是「本轮豁免」。

### 2.2 吉米奈说的「次数少优先」—— 现有代码里**没有**，但也不是白捡

`scripts/probe-reentry-fairness.mjs` 实测：4 人群、允许全员进池、`pool_size=3`、`seed=42` →
抽出来是 `["c","d","a"]`。**c、d 恰好没说过，但不是因为它们说得少，是随机撞的**。

机制上：
- `speak_weight` 各 agent 都是 1，**全代码库没有任何「说得少 → 权重高」的逻辑**；
- 唯一的排序是 LRU 补齐按 `last_spoke_at` 升序，但那只在**池子不够 `pool_size`** 时生效；
- 池子够的时候就是纯加权随机。

所以「低次数优先」要么当**排序键**加进补齐（真做了就是白捡），要么就承认没有、别在文档里暗示有。

### 2.3 千问要求的「计数口径」—— 现在是**抽到就记**，不是说出来才记

`scripts/probe-spokecount-timing.mjs` **4/4**：`noteSpoke` 只有两个调用点，
`orchestrator.ts:286`（首轮抽完立刻记）和 `:591`（每个子轮抽完立刻记），
**都在 `runSubRound` 之前**。也就是说：

> **pass / 报错 / 空正文 都会吃掉一次配额。**

千问要求的「只有成功发出的正文计 1」是**新行为**，不是现状。这条不改，
小群里一个 agent 报错一次就等于永久失去半条命。她这条我判**必须做**。

### 2.4 `shouldContinueRound` 对「一人吃光配额」完全无感

`brakes.ts:147-165` 读的是 `autoTurns / chain / poolRounds / spoken.length`，
**一次都没读 `spokeCount`**。所以丙方案（只重入不设次数）在 2 人群里确实会变成
「谁被抽中谁吃光 `poolBudget`」——吉米奈和千问都点了这条，代码核实成立。

---

## 3. 四方分歧收敛后，我建议这么定

| 议题 | 建议 | 依据 |
|---|---|---|
| 做不做 | **做** | 四人全票；不做的话 `max_agent_chain` / `poolBudget` 在小群永远是空配 |
| 语义 | **甲（纯上限）** | 四人全票；乙与 `max_speakers_per_round` 语义重叠，丙收不了独占，丁不可复现、写不出能失败的断言 |
| 默认值 | **1**（已拍 2026-11-26 11:35） | 3:1；默认必须「装了不改变现状」，想连聊的群自己拨 2 |
| 实施要点 | ① 三处入池点全换 `spokeCount`（千问）② 计数改成「成功发出才 +1」（千问）③ 加「次数少优先」排序（吉米奈）④ **cooldown 改成不计本轮消息**（见 §4.6） | 见 §2 / §4 |
| UI | 单开一组「本轮发言限制」，`max_speakers_per_round` 也挪进去；两个字段都带单位括注 | 小克 + 千问的命名撞脸风险 |

### 还没定、必须六月拍的

1. ~~**cooldown 算不算本轮消息**~~ → **§4 已核实清楚；六月 11:45 拍：本轮消息不计入冷却（方案 B）**
2. ~~**默认值 1 还是 2**~~ → **六月 11:35 拍：1**

> ★ 两条都拍完了，剩下的施工单在 `docs/design/PLAN-20261126-refill删除与max-speaks.md`。

---

## 4. cooldown 设计时到底是怎么判定的（六月问的第 1 条）

### 4.1 三处源头

| 来源 | 原文 | 说明 |
|---|---|---|
| **spec §7.5**（`03-群聊与上下文.md:237`） | 「冷却与去重：同一 agent **30s 内最多 2 条**」 | 和「3-gram Jaccard > 0.6 就闭嘴」并列写在**硬刹车**那一节 |
| **spec §15 风险表 #2**（`09-历史与评审.md:51`） | 「无限对喷 → 硬 `maxAutoTurns` + `poolBudget` + 池空即停 + **冷却** + 没新信息就闭嘴」 | 它的角色是**四条防对喷闸之一** |
| **落地时收窄**（`DESIGN-落地差异.md` §3） | 默认 `cooldown_scope='continue'`，只拦自动接力 | 理由：按字面实现，用户连问三句会遇到「没人理」，分不清是刹车生效还是坏了 |

### 4.2 判定机制（`brakes.ts:87-101`）

```ts
export function cooling(agentId, history, rules, now = Date.now()) {
  if (rules.cooldown_seconds <= 0 || rules.cooldown_max <= 0) return false;
  const since = now - rules.cooldown_seconds * 1000;
  const recent = history.filter(
    (m) => m.sender_kind === 'agent' && m.sender_id === agentId
        && m.kind !== 'pass' && m.created_at >= since,     // ← 只看时间戳
  );
  return recent.length >= rules.cooldown_max;
}
```

调用方（`orchestrator.ts`）三处，传的 `history` 都是 `lastN(chatId, 60, { excludePass: false })`：

| 调用点 | `coolingApplies(rules, ?)` | 什么时候生效 |
|---|---|---|
| `:205-207`（preview-round） | `false` | 只有 `scope='all'` 才拦 |
| `:408-410`（首轮真跑） | `false` | 同上 |
| `:572-574`（**接力子轮**） | `true` | 默认配置下**只有这里拦** |

### 4.3 ★ 关键结论：cooldown **从设计起就没有「轮」这个概念**

它量的是「**最近 `cooldown_seconds` 秒内，这个 agent 自己发了几条消息**」——纯墙上时钟 + 自己的历史消息。
它不知道「本轮」从哪儿开始、到哪儿结束，因为**设计它的时候压根不需要**：
`spokenThisRound` 已经是硬过滤，同一个人一轮只能被抽中一次，冷却只需要防「跨轮太快又抽到他」。

所以当 `max_speaks_per_agent` 引入「轮」这个概念之后，**两个系统对同一件事有两种度量方式**：

- `spokeCount` 量的是「**本轮**说了几条」（按轮次，确定）
- `cooldown` 量的是「**最近 30 秒**说了几条」（按时间，看模型跑多快）

这两个数在同一时刻可以完全不同。打架是必然的。

### 4.4 实测：cap 会被 cooldown 悄悄吃掉（`scripts/probe-cooldown-cap.mjs`）

2 人群，`cooldown_max=2` / 30 秒，按最坏情况交替发言模拟：

| 场景 | 配置 | 实际总发言 | 理论 |
|---|---|---|---|
| 每子轮 3 秒（模型快） | cap=2 | **4 条** | 4 ✅ |
| 每子轮 3 秒（模型快） | cap=3 | **4 条** | 6 ❌ **被砍** |
| 每子轮 3 秒（模型快） | cap=5 | **4 条** | 10 ❌ **被砍成 cap=2** |
| 每子轮 20 秒（模型慢） | cap=3 | **6 条** | 6 ✅ 窗口滑走了 |
| 关掉冷却 | cap=3 | 6 条 | 6 ✅ |

→ **同一个配置，行为取决于模型延迟。** 模型越快，冷却越容易吃掉配额；模型越慢，配额才真的生效。
这不是「配了不生效」，这是「配了时灵时不灵」——比前者更难排查。

### 4.5 另一个实测更正（我第一版写错了）

`scripts/probe-cooldown-window.mjs` 量了 live 库里各群「最近 60 条」的时间跨度：
最快的群 60 条跨 **35 分钟**，最慢的跨 **4852 分钟（3.4 天）**。

我第一版结论写「热群 60 条只跨几分钟，30 秒窗口被压缩成形同虚设」——**写反了**。
按条数取 60 条是**超额供给**：30 秒内几乎不可能新增超过 60 条消息，所以「最近 30 秒」永远落在这 60 条以内。
只有「30 秒涌入 > 60 条（2 条/秒）」的群才会漏判，本库最快的群离这个阈值还差 70 倍。

→ **按条数取窗口这条不是 bug，别动。** 要改的只有 §4.3 那个「轮 vs 时间」的口径冲突。

### 4.6 怎么处置（★ 已拍：方案 B）

| 方案 | 做法 | 代价 |
|---|---|---|
| **A** | 本轮产生的消息**不计入冷却**（`cooling` 多传一个 `roundStartedAt`，只算它之前的） | 冷却退化成「跨轮限速」，正好是它当初被设计出来的用途 |
| **B**（★ 六月 11:45 拍板） | 同上 A，**并且**把 `cooldown` 与 `max_speaks` 的关系写进同一个不变量断言：「入池者必须同时满足 `spokeCount < cap` 且不在冷却」 | 一句断言管两个闸，将来加第三个闸也漏不掉 |
| **C** | 什么都不改，文档里写明「cap 在快模型下会被冷却砍到 `cooldown_max`」 | 用户会觉得旋钮是坏的 |

★ 不管选哪个，**`cooldown_max` 的默认值 2 和 `max_speaks_per_agent` 的默认值 1 不冲突**（cap=1 时本来就没人重入，冷却管不着）；
冲突只在用户把 cap 调到 ≥2 且 `cooldown_max <= 2` 时出现——而那正是「想要连聊」的人最可能配的组合。

---

## 5. 附：这轮踩的两个工具坑 + 探针清单

### 5.1 工具坑

1. **`gpt-6-luna` 不认 `reasoning_effort: "max"`** —— 小白第一次发言直接 400。四组对照（`tmp/gpt6-isolate.mjs`）确认：`max` 必 400，`high` 正常，与 `max_tokens` 无关。已把小白改成 `high`。
2. **tsx 在沙箱里 spawn esbuild EPERM** —— 本轮所有探针改用 `node --experimental-strip-types` 跑，`--experimental-transform-types` 这个 flag 在当前 Node 上不存在。另外 `import 'x.js'` 在 strip-types 下不会回落到 `.ts`，得直接写 `.ts`。

### 5.2 本轮新增的探针（全绿，都能复跑）

| 文件 | 盯什么 | 结果 |
|---|---|---|
| `probe-refill-lru.mjs` | 四条硬条件 + once≡refill | 7/7 |
| `probe-refill-lru-mutation.mjs` | 拆掉冷却过滤，断言能不能红 | 两组变异全杀 |
| `probe-cooldown-reentry.mjs` | 本轮消息算不算冷却 | 8/8 |
| `probe-cooldown-wallclock.mjs` | 冷却只看挂钟，不看轮次 | 演示快轮/慢轮差异 |
| `probe-cooldown-cap.mjs` | cap 被 cooldown 吃掉 | 快轮 cap=5 → 实际 4 条 |
| `probe-cooldown-window.mjs` | 60 条窗口够不够 | 够（超额供给），**我判错过一次** |
| `probe-reentry-fairness.mjs` | 有没有「次数少优先」 | 没有，是随机撞的 |
| `probe-spokecount-timing.mjs` | `noteSpoke` 何时 +1 | 4/4，抽到就记 |

**跑法**：`node --experimental-strip-types scripts\probe-xxx.mjs`（都不要 tsx）。

by 知理 · 生成于 2026-11-26 11:40
