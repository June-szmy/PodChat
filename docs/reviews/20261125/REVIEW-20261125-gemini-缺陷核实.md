# PodChat v0.21.9 缺陷核实复审（猫猫判断）

> 审阅对象：`shared/podchat-review-20261125/` 源码副本  
> 口径：只基于实际读到的源码行号下判断；未附前端源码的条目（§4.1）按请求文档给出的证据链推理。

---

## 一、四个核心必答项

### 1. 占位文案「（调用工具）」漏进正文 —— 真 bug，但成因推反了

- **结论**：是真 bug，但**不是**代码把占位字符串漏进了 `text` 变量。
- **源码证据**：
  - `turn.ts:784`（`ctx.messages.push({ role: 'assistant', content: text || '（调用工具）' })`）和 `turn.ts:826`（`'（想调用工具）'`）都只写进回灌上下文 `ctx.messages`，**从未修改 `text` 变量**。
  - `turn.ts:809`、`834` 会把 `text` 清空。如果在 `turn.ts:839` 预算用尽 `break` 时模型没输出正文，`text` 是空串 `''`，会正确落入 `turn.ts:1004` 的 `noop_with_trace`，不会落这五个字。
  - **真正成因（few-shot 协议污染）**：系统没有用原生 `tool_calls` + `tool` role 回灌，而是连续 5～6 轮把工具调用伪装成纯文本 `{ role: 'assistant', content: '（调用工具）' }`。模型连看 6 轮示范后，在最后一次回复里**自己把字面文本 `（调用工具）` 当正文吐了出来**，从而绕过了 `noText` 的三态判据。
  - **佐证**：`turn.ts:855`（空正文催促提示）里早就专门写过一句 `不要再调用工具，也不要说「调用工具」`，说明以前已经撞见过模型复读这五个字；但 `turn.ts:831`（预算用尽提示）里没加这句，且根因（纯文本占位回灌）没解决。
- **为什么以前少见**：平时工具只跑 1～2 轮，few-shot 诱导弱；连续 5～6 轮工具叠加预算耗尽时，模型极易照抄前文格式直接吐字面文本。

---

### 2. `strategy.ts` 的 `refill` 分支是不是死代码 —— 是，100% 死代码

- **集合证明**（`strategy.ts:297-333`）：
  - 记 $A = \text{poolBase.filter}(a \Rightarrow \neg \text{cooling.has}(a.\text{id}))$，这正是 `:315` 的 `refillPool`。
  - 正常配置下 `rules.pool_size >= 1`。如果第 4 步结束后 `pool.length === 0`，必满足 `:304` 的 `pool.length < rules.pool_size`，从而进入 LRU 补齐。
  - 进入补齐时 `pool` 为空，`:305-306` 的 `rest` 就是完整的 $A$。只要 $|A| > 0$，`:308` 至少补进 1 人，补齐后 `pool.length >= 1`，**不可能进入 `:312` 的 `if (pool.length === 0)`**。
  - 唯一能同时满足 `pool.length === 0` 且 `refillPool.length > 0` 的条件是 **`rules.pool_size <= 0`**（跳过 `:304`）。但即便进去，`:320` 的 `Math.min(rules.pool_size, rules.max_speakers_per_round)` 仍为 `0`，照样抽不出任何人。
- **判断**：知理的死代码判断**完全成立**。LRU 补齐已经提前完成了「放宽 `spokeRecently`」的工作，不仅架空了 `refill`，事实上也顺带改写了 `once` 模式的语义。

---

### 3. `@all` / `@某人` 静默的触发条件 —— 推论半对半错

- **纠正两点**：
  1. 默认 `mention_mode === 'exclusive'` 下，**首轮不会静默**（`:270-281` 直接返回被点名者）。
  2. **`pool_mode === 'refill'` 不背锅**——在 `exclusive` 模式下根本走不到 `:297`，与 `pool_mode` 无关。
- **唯一触发条件**：`mention_mode === 'plus'` **且**「未被 @ 的剩余可抽签成员为空」（包括：`@all`、单人群 `@唯一成员`、把全群所有 enabled 成员都 @ 了、或没被 @ 的人正好都在冷却）。
- **52 的现场 `{"reason":"cooldown","speakers":[],"mentionAll":true}` 推导**：
  - **根本不需要 `spoken` 里有人**。
  - 只要群是 `mention_mode === 'plus'`，首轮一发 `@all`：
    1. `:252` `effectiveMentioned` = 全群 enabled；
    2. 绕过 `:270`（因为不是 `exclusive`）；
    3. `:297` `poolBase` 排除了所有 `effectiveMentioned` → **`poolBase` 直接为空** → `pool` 为空；
    4. `:312` 进入池空分支 → `:335` 命中 `effectiveMentioned.length > 0` → **直接返回 `{ speakers: [], reason: 'cooldown', mentionAll: true }`！**
  - **根因**：被 @ 的人（`head`）要到 `:348` 才拼回 `speakers`，但 `:312` 池空提前 `return` 时把 `effectiveMentioned` 一起吞掉了。
- **附带小点**：在 `exclusive` 模式下，如果开启了 `auto_continue` 自动接力（`orchestrator.ts:576-584` 仍拿同一句含 `@all` 的 `ctx.triggerText` 调 `pickSpeakers`），当全员都在 `spoken` 里时，`:278` 会返回 `{ speakers: [], reason: 'mention' }`（语义有点怪，但不影响 `orchestrator.ts:586` 终止循环）。

---

### 4. `turn.ts:847` 去掉 `reasoning.trim().length > 0` 会不会把真故障伪装成自愈？

- **结论**：**不会掩盖真故障，但不能裸删条件。**
- **为什么不会伪装成自愈**：
  - `emptyNudges < 1` 限制最多只催 1 次。如果模型/接口真坏了，催完依然空正文 → 落进 `:1004` 三态判据（无成功工具进 `empty_completion`，有成功工具进 `noop_with_trace`），且 `:1053` 的 `self_healed` 和 `:1113` 的 `trace` 会完整留痕。
  - 如果催 1 次它真答出正文了，说明它不是坏了，而是工具回灌后误判任务结束（非思考模型上很常见）。
- **但裸删会踩两个边界坑**：
  1. **误催合法的「只做可见产出不说话」**：模型只调了 `send_sticker` 或 `send_file` 打算收工时，去掉 `reasoning` 会强行多花一次调用催它补字。必须补上 `sentStickers.length === 0 && sentFiles.length === 0` 才催。
  2. **提示词与截断边界**：对不返回 `reasoning_content` 的模型，`:854` 说「你上一轮只输出了思考过程」不准确，应改成中性表述（如「你上一轮调用了工具但没有输出正文」）；另外若本轮因 `length` 截断导致空正文，盲目催促也可能再次撞上限。

---

## 二、README 其余条目的核实（含一处关键反转）

### 5. §2.1 重复读同一文件 —— **双方都看漏的关键事实**

- 52 说「`assemble()` 不排除 `tool_result`，文件内容还在上下文里」；知理认为「小文件还在，大文件是被 `verbatimBudget`（24k token）挤出去了」。
- **实测源码结论：两个前提都不成立——哪怕 50 字节的超小文件，跨 turn 后正文也不在 L1 上下文里！**
  - `turn.ts:698-702` 落库 `tool_result` 消息时，`body.text` **只存一行简短摘要**（`renderToolBrief`，例如 `读了 strategy.ts（第 1-411 行）`），完整结果存在 `body.toolResult`。
  - `context.ts:653` 和 `:680`（`renderMessageText`）装配 L1 原文窗时，**只读 `m.body.text`，根本不读 `m.body.toolResult`**。
  - 所以跨 turn 后，模型在 L1 里看到的只有「上轮读过这个文件」的一行 brief，**完全没有文件内容**。52 的「5 分钟内跳过重复读」补丁对小文件同样会导致模型变瞎、凭记忆瞎编。
- 算术本身：`64k * 0.75 * 0.5 = 24000` token 没错；外部文件改动不清内存 Map 的风险也没有高估。

### 6. §1.4 表情标签瞎编 &「正文除了文本啥都没」

- **没有第二条消费链路 bug**：`turn.ts:655` 和 `:718-740` 只要 `o.send` 非空就会落库并 emit `kind: 'sticker'` 消息。
- **真正漏掉的点**：看 `turn.ts:452`：
  ```ts
  const allTools = [...memoryTools, ...webTools, ...STICKER_TOOLS, ...fileTools];
  ```
  `webTools` 走了 `webToolsIfReady()`（没配就不注入），但 **`STICKER_TOOLS` 在 `stickers` 表为 0 条时依然无条件注入**，且 schema 示例写着 `[deepseek肯定]`。模型照抄调用失败后收到 `available: []`，折叠掉一条失败工具卡片，接着正常输出纯文本——正好对应「调了表情返回空，正文里只有文本」。修法：空库时不注入 `send_sticker`。

### 7. §1.1 时间概念 & §4.1 侧边栏 ✕ & §4.2 pass 顺序

- **§1.1**：模型确实拿不到当前时间。建议不要另开一个 `## 当前时间` 和 `## 现在` 打架，直接把 `context.ts:689` 合并为 `## 现在（2026-11-25 20:30 周三）`。**务必放在易变段尾部，绝对不要放进 `buildStatic` 静态段，否则每轮都会打穿 prompt cache。**
- **§4.1**（基于文档证据链）：是真 bug。`SideRail.tsx:43-44` 明确把桌面常驻侧栏定性为「布局不是浮层」，但 ✕ 把它当浮层关了且 `>1080` 无恢复入口。要么只在 `<=1080` 窄屏显示 ✕，要么宽屏加一个收起/展开切换按钮并持久化状态。
- **§4.2**：确实是设计取舍，想省钱应走 `gate_mode` 前置门控，而不是在 `turn.ts` 里硬拆工具和正文。

---

## 三、额外挖出的 3 个未提及真 Bug（源码实锤）

### Bug A（高危）：多轮工具调用时，`send_file` 会重复发送同一份文件
- **位置**：`turn.ts:449`、`:662`、`:746-781`
- **成因**：对比表情和文件的实现：
  - 表情有轮内临时数组 `stickersToSend`（`:637`，每轮工具重置）和 turn 级数组 `sentStickers`（`:451`）；
  - 文件**只有 turn 级数组 `sentFiles`**（`:449`）。每轮工具调用后，`:746` 都全量遍历 `sentFiles` 执行 `writeBlob` + `appendMessage(kind: 'file')`，且遍历完没有清空（因为 `:950`、`:998`、`:1107` 还要读取它）。
- **后果**：只要模型在第 1 轮调用 `send_file("a.md")`，第 2 轮又调了任意工具（哪怕只是 `memory_insert`），`a.md` 会被**再发一遍**；跑 N 轮就发 N 遍，且每遍都会重写一份 blob。

### Bug B（中危）：`memory.ts` 的 RRF 多路融合已完全失效，且相关性权重几乎归零
- **位置**：`memory.ts:523`、`:559`、`:566-595`、`:496-502`
- **四连坑**：
  1. **RRF 融合失效**：`:523`（`runLike`）排除了已在 `ftsIds` 中的 id，`:559`（标签路）又排除了已在 `ftsIds` 和 `likeIds` 中的 id。三路结果**两两互斥**，导致 `:570-571` 的分数叠加和 `:582` 的 `via === 'both'` **全部变成死代码**。
  2. **相关性未归一化**：`:593` `rec * 0.34 + imp * 0.33 + score * 0.33`，注释写「三项各归一后等权」，但 `rec` 和 `imp` 在 `[0, 1]`，而单路 RRF `score = 1/(60 + rank)` 最大只有 `1/61 ≈ 0.0164`。相关性实际贡献不到 `0.6%`，排序几乎完全由时间和 importance 决定。
  3. **`since` / `until` 漏滤**：只有 `runLike`（`:512-519`）过滤了时间范围，`runFts`（`:496`）和标签路（`:546`）完全没过滤。
  4. **`opts.scope` 未生效**：`retrieve` 签名收了 `scope?: 'all' | 'L2'`，但函数体内从未使用。

### Bug C（中危）：多轮工具调用时，`usage` 被覆盖而非累加
- **位置**：`turn.ts:505-513`
- **成因**：在 `while (true)` 工具循环中，每次新流返回的 `chunk.usage` 直接覆盖了 `usage.tokens_in / tokens_out / cached`（而不是 `+=` 累加）。
- **后果**：只要一个 turn 跑了多轮工具（比如 6 轮工具 = 7 次模型请求），`finalUsage` 和 `estimateCost`（`:896-903`）**只记了最后一次调用的 token 和费用**，前面所有工具轮的输入输出成本在 `finalUsage` 上全部蒸发。
