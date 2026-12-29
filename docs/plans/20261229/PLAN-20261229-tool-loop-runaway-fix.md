# PLAN：v1.20.3 多跳工具循环防抽风熔断、收尾跳禁工具与思考内容同轮回传

> 状态：**评审通过（v3 · 3/3 全员「能」，阻塞项清零，待六月拍板开工）**
> 基线：**v1.20.2 / schema v15 / 166 套 5167 项全绿 / 158 条路由 / 55 设置声明**。目标版本：**v1.20.3**（零 Schema 变更，维持 `v15`，零新增 npm 依赖）。
> 需求来源：六月 2026-12-29 原话——「才注意到了小咪抽风了是什么问题？」「先修bug吧」。
> 本轮非目标：不改数据库 schema（维持 `v15`）；不改 `roundsWithBonus` 策略与 `TOOL_ROUND_CEILING = 64` 上限；不改用户已落库历史消息；不改 21 工具基线与字数上限；不引入新 npm 依赖；不改前端 `MessageBubble.tsx` / `spoken.ts` 渲染契约。
> by 知鱼 · 生成于 2026-12-29 · v3 修订于 2026-12-29

---

## 0. 本轮要解决的 3 件事

| # | 事项 | 评审 | 改动落点与边界（方案详见 §2） |
|---|---|---|---|
| 1 | 多跳重复正文 + 失控工具循环熔断 & 终态重复正文去重 | 需评 | 新建纯函数模块 `core/loop-guard.ts`（同步承载正文归一化、同参签名、出站消息投影纯函数 `projectMessagesForHop` 与 4 个 400/422 错误文本分类器），在 `core/turn/tool-loop.ts` 工具执行前拦断「与紧邻上一段重复正文 + 仍发工具调用」与「连续同参重复调用」，规则 B 提前 `break` 与终态无工具跳去重严守 `spoken_breaks` / `tools_after_segment` 契约（见 §2.1） |
| 2 | 预算耗尽收尾跳 & 空正文催答跳硬禁工具调用（`toolChoice: 'none'`） | 需评 | `StreamRequest` 增 `toolChoice?: 'auto' | 'none'`，4 家 Provider 精确协议映射（保留 `tools` 维持缓存前缀与协议合法性）；`tool-loop.ts` 用单跳瞬态标志 `nextHopNoTools` 消除粘滞禁工具，400/422 分步降级重试期间保持 `isForcedNoToolsHop = true` 与防偷调硬闸，并同步修补 `budgetNoticeSent` 在 `useNativeToolRole` 下的前跳正文上下文断层（见 §2.2） |
| 3 | `openai-compat` 同轮多跳 `reasoning_content` 回传 | 需评 | 单 turn 内存暂存每跳原始思考（单跳上限 `4_096` 字 + 整轮累计总上限 `12_000` 字，不受 `REASONING_KEEP_CHARS = 2000` 截断）；无论正常多跳还是 400/422 降级，`ctx.messages` 均保持只追加不改写原对象（降级仅通过出站请求副本过滤 `reasoningContent`），统一写 `reasoning_content` 且 `openai.ts:345` 原式零改动，跨 adapter 严格隔离并附双单调开关精准降级（每开关本轮至多翻转 1 次，支持单次同剥或分步双拒至多 2 次重试，见 §2.3） |

---

## 1. 现象与根因（精确到 file:line）

### 1.1 事故现场实录（`data/app.db`）

- 群 `01MAZWX0Y2WTND78QHQARMPZAC`，消息 `01MAZXQPJHPD8K084P8HR082BZ`（小咪 `kimi-k3.2-flash-eco`，provider `openai-compat` `open-design`，`params: {"max_tokens":262144,"reasoning":"max"}`，2026-12-29 11:33:06–11:36:19）：
  - **第 1 跳**：并行 3 次 `read_file` 读设计稿，结果含截断信号，触发 `apps/server/src/core/turn/tool-loop.ts:475-477`（`sawTruncated = true`），经 `apps/server/src/core/budgets.ts:72-75, 187-191`（`roundsWithBonus`）使 `allowRounds` 由 `16` 增至 `24`；
  - **第 2 跳**：同一跳内同时吐出 48 字最终结论（`**A.** 全改对\n\n**B.** 无异议\n\n**C.** 能（§6 四项按文档默认建议执行）`）与 1 次 `memory_insert`；
  - **第 3~24 跳**：因 `openai-compat` 多跳回灌缺失前跳思考字段 + few-shot 自放大复读，小咪思考链反复写着「I already output the answer before tool call? ... Let me stop cleanly now」，甚至在第 10/13 跳自己调用 `memory_rethink` 写入「收口不再附带工具调用」的守则，但解码层仍每跳原样复读 48 字正文并附带 1 个随机工具（依次触发 `memory_search`/`list_dir`/`stat`/`memory_grep`/`memory_rethink`/`write_file`/`read_file`/`list_stickers`/`delete_file`/`empty_trash`/`web_search`），持续跑满 24 轮预算（共 26 跳、`tokens_in=769,459`、`tokens_out=7,812`、耗时 `157.4s`），单条气泡拼接 24 遍重复正文。

### 1.2 代码级根因

1. **工具循环无失控熔断，且每跳正文无条件累加拼接**
   - `apps/server/src/core/turn/tool-loop.ts:410-468`：只要满足 `toolCalls.length && toolRound < allowRounds()` 即直接执行全部工具调用，未对「本跳正文与紧邻前段 `spoken` 重复且继续附带工具调用」或「连续同参重复调用同一工具」做前置熔断，导致 `write_file` / `delete_file` / `empty_trash` / `web_search` 等带写删副作用或外部计费的工具被连续执行。
   - `apps/server/src/core/turn/tool-loop.ts:589-595`：每跳工具执行后无条件将 `text.trim()` 推入 `spoken`，并同步写入 `spokenBreaks` 与 `toolsAfterSegment`；终态落库 `apps/server/src/core/turn.ts:795`（`[...spoken, dropLastJump ? '' : lastJump.trim()].filter(Boolean).join('\n\n')`）也未对末跳重复正文去重。前端 `apps/web/src/components/MessageBubble.tsx:848-894` 经 `apps/web/src/lib/spoken.ts:44-79`（`splitByBreaks`）按 `spoken_breaks` 切段后，单条气泡完整渲染出 24 遍重复正文与间隔线。
2. **预算耗尽收尾跳与空正文催答跳仅靠口头提示，未在协议层禁工具**
   - `apps/server/src/providers/types.ts:174-184`（`StreamRequest`）与 `apps/server/src/core/turn/stream-hop.ts:23-36`（`StreamHopOptions`）缺少 `toolChoice` 控制参数；`tool-loop.ts:199-211` 每跳均固定传入 `tools: toolsForNative`。
   - 4 家 Provider 当前均未支持单跳禁用工具调用：`apps/server/src/providers/openai.ts:181-185` 硬编码 `body.tool_choice = 'auto'`；`apps/server/src/providers/anthropic.ts:231-234` 仅写 `body.tools = tools`；`apps/server/src/providers/gemini.ts:382-385` 仅写 `body.tools = tools`；`apps/server/src/providers/ollama.ts:103-106` 在 `caps.tools === 'native'` 时无条件附带 `body.tools`。
   - 结果是 `tool-loop.ts:613-640`（`budgetNoticeSent`）和 `tool-loop.ts:646-673`（`emptyNudges`）虽在 `role: 'user'` 提示词里要求停止调用工具，协议层仍允许模型发出 `tool_calls`，导致第 25 跳预算耗尽后依然继续发起工具调用、白耗 1 跳。
   - 同期核实 `tool-loop.ts:616-632` 的上下文边界：当 `useNativeToolRole === true` 且进入 `budgetNoticeSent` 分支时，`:616` 仅在 `!useNativeToolRole` 时向 `ctx.messages` 推入 `assistant` 消息，但 `:628-632` 又把本跳 `text` 推入了 `spoken`；这使模型在收尾跳的输入历史里看不到自己刚吐出的正文，极易再次复读同一段正文。
3. **`openai-compat` 多跳回灌丢弃同轮前跳思考内容**
   - `apps/server/src/providers/openai.ts:345-346` 虽已读取 `delta.reasoning_content ?? delta.reasoning` 并经 `chunk.reasoning` 上报，但 `apps/server/src/core/turn/stream-hop.ts:79-82` 仅将其累加到展示用 `acc.reasoning`；`tool-loop.ts:557-568` 在 `useNativeToolRole` 分支推入 `ctx.messages` 的 `assistant` 消息中只有 `role`、`content`、`toolCalls`、`providerBlocks`，`openai.ts:77-91`（`toApiMessages`）未向请求体写回思考字段。
   - 同时 `tool-loop.ts:603-606` 的 `thoughtAll` 受展示截断上限 `REASONING_KEEP_CHARS = 2000`（`apps/server/src/core/turn/types.ts:45`）约束，无法直接作为多跳推理回灌真源。对 Kimi / DeepSeek 等推理模型而言，同轮工具回灌缺失前跳思考会破坏推理连贯性，叠加已落袋正文后触发自放大复读。
4. **既有守卫与红线约束核查**
   - **`core/turn.ts` 行数红线**：当前 `apps/server/src/core/turn.ts` 为 **1,493 行**，`scripts/accept-turn-split.mjs:39-40` 硬断言 `turnLines <= 1500`（仅剩 7 行余量）。
   - **`core/turn/` 文件列表锁**：`scripts/accept-turn-split.mjs:34-36, 66-67` 硬断言 `core/turn/` 下 `.ts` 文件严格等于 `['stream-hop.ts', 'tool-loop.ts', 'types.ts']`，且 `./` 相对导入白名单仅含这 3 个文件。
   - **`accept-reason-seg.mjs` 静态正则锁**：`scripts/accept-reason-seg.mjs:135-158` 硬断言 `turnSource()` 中 `if (reasoning.trim()) {` `>= 4` 处、`thoughtAll = thoughtAll.slice(0, REASONING_KEEP_CHARS)` 存在、末跳并入正则匹配、`spoken_breaks: !residue.cut && spokenBreaks.length >= 2 ? spokenBreaks : undefined` 存在，以及 `openai.ts` 精确包含 `delta.reasoning_content ?? delta.reasoning`。
   - **`accept-turn-role.mjs` 双分支锁**：`scripts/accept-turn-role.mjs:73-74` 硬断言 `turnSource()` 代码行中同时存在 `if (useNativeToolRole)` 与 `if (!useNativeToolRole)`（当前整个 `turnSource()` 中仅 `tool-loop.ts:616` 一处 `if (!useNativeToolRole)`）。
   - **`accept-tool-thought-signature.mjs` 切片锁**：`scripts/accept-tool-thought-signature.mjs:464-471` 取 `tool-loop.ts` 中 `else if (useNativeToolRole)` 起 600 字符断言透传 `c.extraContent`；`:248-255` 断言普通工具调用请求体不带额外键。
   - **历史脚本核对**：当前仓库 `scripts/` 下不存在 `accept-p0-real.mjs`，相关多跳催答与 OpenAI 流式断言位于 `scripts/accept-tool-continuation.mjs:131-218` 与 `scripts/accept-openai.mjs:95-198`。

---

## 2. 方案（改哪里、怎么改、边界、不动什么）

### 2.1 修复点 ①：多跳重复正文 + 失控工具循环熔断 & 终态重复正文去重

- **改哪里**：
  - 新建纯函数模块 `apps/server/src/core/loop-guard.ts`（与同级 `core/residue.ts`、`core/residue-recover.ts`、`core/budgets.ts` 对齐，由 `core/turn/tool-loop.ts` 通过 `../loop-guard.js` 导入；既零触碰 `accept-turn-split.mjs:35, 67` 的 `core/turn/` 3 文件白名单，也避免向 1,493 行的 `core/turn.ts` 增加体积），同时承载正文归一化、同参工具签名、出站消息投影 `projectMessagesForHop` 与 4 个 400/422 错误文本分类器（详见 §2.2 / §2.3）。
  - 修改 `apps/server/src/core/turn/tool-loop.ts`（在 `:410` 工具执行前接入熔断守卫与禁工具硬闸、在 `:646` 终态无工具出口接入重复正文去重）。
  - 修改 `apps/server/src/core/turn/types.ts`（`TurnLoopState` 新增可选 `loopGuard` 诊断结构）与 `apps/server/src/core/types.ts`（`MessageBody` 新增可选 `loop_guard` 诊断结构）、`apps/server/src/core/turn.ts`（仅增 1–2 行透传 `loopGuard` 至 `turnMetaBody`，保持总行数 `<= 1500`）。
- **怎么改**：
  1. **正文归一化与长度门槛（`core/loop-guard.ts`）**：
     - `normalizeSpokenForLoop(raw: string): string`：执行 `trim()`、统一 `\r\n` 为 `\n`、将连续空白折叠为单空格，并剥离尾部标点空格差异（保留实质字符与 Markdown 标记）。
     - 设实质正文门槛 `LOOP_REPEAT_TEXT_MIN_CHARS = 24`（归一化后长度 `>= 24` 才触发「重复正文 + 调工具」熔断），明确放行「我先查一下」「好的，我再看看」类短过渡语（通常 4–12 字），精准拦住类似事故现场 48 字完整结论的复读。
  2. **熔断规则 A：同轮「与紧邻上一段重复正文 + 仍发工具调用」（执行前零副作用拦截）**：
     - 位置：`tool-loop.ts:410`（`if (toolCalls.length && toolRound < allowRounds())`）**入口最前、工具循环之前**（位于禁工具硬闸之后）。
     - 判据：记 `norm = normalizeSpokenForLoop(text)`；**仅比对紧邻上一段**：
       `spoken.length > 0 && norm.length >= 24 && norm === normalizeSpokenForLoop(spoken[spoken.length - 1]!)`
       （中间纯无正文工具跳不向 `spoken` 推入条目，因此跨无正文跳的相邻有字段依然精确命中，同时避免误杀多步任务中跨段复用同一模板句的合法场景）。
     - 默认**第 2 次出现即熔断**（即紧邻上一段复读且仍附带 `toolCalls` 时立刻收口；§3 #1 / §4 D1 提供「连续 2 次复读再断」备选）。
     - **动作**：跳过整批 `toolCalls` 执行（零副作用，彻底拦截 `write_file` / `delete_file` / `empty_trash` / `web_search` / `generate_image` / `memory_rethink`）；不将重复 `text` 推入 `spoken`；置 `text = ''`（防止外层 `turn.ts:795` 把重复 `lastJump` 再次拼进正文）；保留本跳 `reasoning`（由外层 `turn.ts:1001-1003` 正常并入 `thoughtAll`）；记录 `loopGuard = { reason: 'repeat_spoken_with_tools', hop: hopIndex, blocked_tools: toolCalls.map((c) => c.name), repeat_count: 2 }` 与 `markTurn(msgId, 'loop guard tripped -> repeat_spoken_with_tools', ...)`；干净 `break`。
  3. **熔断规则 B：完全相同 `(toolName, canonicalArgs)` 连续重复调用 & 提前 `break` 切段自洽**：
     - 覆盖「无正文或短正文、但模型卡死反复以完全相同参数调用同一工具」的场景。
     - 纯函数 `canonicalToolSignature(calls: ParsedToolCall[]): string | null`：仅对 `argsOk === true` 的调用生成稳定签名——递归按字典序重排对象键后 `JSON.stringify(args)`，每条拼为 `${c.name}:${canonicalArgs}` 并按数组字典序排序后以 `\n` 连接（屏蔽并行调用顺序抖动；含 `argsOk === false` 时返回 `null` 不误判，仍交由既有 `badArgumentsOutcome` 自救）。
     - 在 `tool-loop.ts:410` 工具执行前比对：若本跳非空签名与上一跳签名完全一致，则 `sameToolCallStreak += 1`，否则重置为 `1`。当 `sameToolCallStreak >= REPEAT_TOOL_CALL_LIMIT`（默认 `3`，即允许第 1 次执行 + 第 2 次重试，第 3 次连续完全同参直接拦断）：
       - 跳过工具执行，记录 `loopGuard = { reason: 'repeat_identical_tool_calls', hop: hopIndex, blocked_tools: toolCalls.map((c) => c.name), repeat_count: sameToolCallStreak }` 与 `markTurn`；
       - **出口分流与切段自洽**：
         - **情况 1（已有正文或本跳有正文：`spoken.length > 0 || text.trim()`），直接 `break`**：
           - **重复正文去重**：若本跳 `text.trim()` 非空且 `spoken.length > 0`，记 `norm = normalizeSpokenForLoop(text)`，当 `norm.length >= 8 && norm === normalizeSpokenForLoop(spoken[spoken.length - 1]!)` 时，显式置 `text = ''` 防复读；
           - **新正文保留**：若本跳 `text.trim()` 为新正文，保留在 `text` 作为外层 `turn.ts:795` 的 `lastJump` 落库，且**不**向 `spoken` / `spokenBreaks` / `toolsAfterSegment` 推入条目（因本跳被拦的 `toolCalls` 未执行，不存在该段之后的间隔线）；
           - **切段不变量证明**：设提前 `break` 时 `spoken` 已落 $K$ 段（$K \ge 0$），则 `spokenBreaks[0..K-1]` 与 `toolsAfterSegment[0..K-1]` 严格对应前 $K$ 段正文及其后已执行的 $K$ 批工具。① 若 `text` 保留新正文 `lastJump`，外层 `turn.ts:795` 拼出 $K+1$ 段正文，第 $K$ 个切点 `spokenBreaks[K-1]` 精确落在第 $K$ 段末尾、`lastJump` 紧接第 $K$ 刀之后，前端 `splitByBreaks` 切出 $K+1$ 段且 $K$ 条间隔线与 `tools_after_segment[0..K-1]` 一一对应零错位；② 若 `text` 被清空（或本跳无正文），外层仅拼出前 $K$ 段，最终长度 $n = \text{spokenBreaks}[K-1]$，`apps/web/src/lib/spoken.ts:53` 的 `b > 0 && b < n` 精确过滤末尾等长偏移，仅保留前 $K-1$ 个有效切点（$K=1$ 时 `turn.ts:1022` 已按 `>= 2` 门槛输出 `undefined`），与 `tools_after_segment[0..K-2]` 严格对齐、零越界。
         - **情况 2（本轮尚无任何可见正文：`spoken.length === 0 && !text.trim()`）**：默认将瞬态标志 `nextHopNoTools = true` 并进入 1 次带 `toolChoice: 'none'` 的收尾提示跳（复用 §2.2 硬禁工具通道，仅限 1 次，避免落空或继续调工具；§3 #2 / §4 D2 对比直接落 `noop_with_trace`）。
  4. **终态无工具跳重复正文去重（保 `spokenBreaks` / `toolsAfterSegment` / `emptyNudges` 契约）**：
     - 位置：`tool-loop.ts:646`（`emptyNudges` 判定之前），此时 `toolCalls.length === 0`。
     - 判据：若 `spoken.length > 0 && text.trim()` 且 `normalizeSpokenForLoop(text) === normalizeSpokenForLoop(spoken[spoken.length - 1]!)`（归一化长度 `>= 8`，精准覆盖「第 k 跳发正文 + `memory_insert`，第 k+1 跳无工具再吐一遍同样正文」）：
       - 置 `text = ''`，若 `loopGuard` 尚未记录则写入 `{ reason: 'dedup_final_text', hop: hopIndex }`，记录 `markTurn(msgId, 'loop guard -> dedup final repeated text', { hop: hopIndex })` 并**直接 `break`**。
     - **不误触 `emptyNudges` / `empty_completion`**：因直接 `break` 跳过 `:646`，不会误发催答；外层 `turn.ts:795` 拼接 `[...spoken, ''].filter(Boolean)` 产出非空 `spoken` 正文，不会落入 `empty_completion`。
     - **前端切段契约校验**：同规则 B 切段证明中的情况 ②（`K = 1` 输出 `undefined` 整段无间隔线；`K >= 2` 由 `spoken.ts:53` 的 `b > 0 && b < n` 过滤尾部等长偏移，与 `tools_after_segment[0..K-2]` 严格对齐）。
- **边界 / 不动什么**：
  - 不同参数的同类工具连续调用（如 `read_file` 按不同 `offset` 翻页读长文 10 跳）签名互不相同，100% 正常放行；
  - 多步任务中跨段复用同一模板句（如 `A -> B -> A` 且 `A !== B`）因仅比对紧邻上一段，不触发规则 A 误杀；
  - 短过渡语（`< 24` 字，如「我再查一下」）配新工具调用不触发重复正文熔断；
  - 流式已推给前端的重复 delta 在最终落库 `message` 事件中由前端 `store.ts` 整条替换覆盖（与既有 `createStreamResidueGuard` 终态覆盖机制一致）。

### 2.2 修复点 ②：预算耗尽收尾跳 & 空正文催答跳硬禁工具调用（`toolChoice: 'none'`）

- **改哪里**：
  - `apps/server/src/providers/types.ts`（`:174-184` `StreamRequest` 增 `toolChoice?: 'auto' | 'none'`）。
  - `apps/server/src/core/turn/stream-hop.ts`（`:23-36, 55-61` `StreamHopOptions` 透传 `toolChoice` 至 `req`）。
  - 4 家 Provider：`apps/server/src/providers/openai.ts:181-185`、`apps/server/src/providers/anthropic.ts:231-234`、`apps/server/src/providers/gemini.ts:382-385`、`apps/server/src/providers/ollama.ts:103-106`。
  - `apps/server/src/core/turn/tool-loop.ts`（单跳瞬态标志 `nextHopNoTools`、`isForcedNoToolsHop` 入口防偷调硬闸、`:199-211` 传入 `toolChoice`、`:613-640` `budgetNoticeSent` 修复 `useNativeToolRole` 历史拼装、`catch` 分支精准 400/422 降级）。
- **怎么改**：
  1. **保留 `tools` 声明不变 + 协议层硬禁工具**：
     - 除 Ollama 外，3 家主流协议在 `toolChoice === 'none'` 时**继续发送 `tools` 声明**：① 维持 Anthropic / OpenAI / Gemini 的 Prompt Cache 前缀不失效；② 避免历史消息含 `tool_calls`/`tool_use` 与 `tool`/`tool_result` 时省略 `tools` 触发 Anthropic 等上游 HTTP 400。
     - **4 家 Provider 精确映射表**：

| Provider | 源码位置 | `toolChoice` 省略 / `'auto'`（默认） | `toolChoice === 'none'` | 协议兼容核查 |
|---|---|---|---|---|
| `openai-compat` | `providers/openai.ts:181-185` | `body.tools = tools; body.tool_choice = 'auto'`（零变化） | `body.tools = tools; body.tool_choice = 'none'` | OpenAI Chat Completions 标准值；若极少数老旧中转报 400/422 拒收 `tool_choice`，由 `tool-loop.ts` 精准分类降级省略 `tool_choice` 重试（该开关本轮至多翻转 1 次），并由入口硬闸阻止执行工具 |
| `anthropic` | `providers/anthropic.ts:231-234` | `body.tools = tools`（不写 `tool_choice`，零变化） | `body.tools = tools; body.tool_choice = { type: 'none' }` | **Extended Thinking 兼容核查**：Anthropic 规范允许 `thinking`（`enabled`/`adaptive`）与 `tool_choice: { type: 'auto' }` 或 `{ type: 'none' }` 共存，仅禁止 `any` / 指定 `tool`；本方案只用 `none`，无 400 冲突 |
| `gemini` | `providers/gemini.ts:382-385` | `body.tools = tools`（不写 `toolConfig`，零变化） | `body.tools = tools; body.toolConfig = { functionCallingConfig: { mode: 'NONE' } }` | GenerateContent REST API 标准枚举，与 `tools` 声明及 `thinkingConfig` 共存 |
| `ollama` | `providers/ollama.ts:103-106` | `caps.tools === 'native'` 时写 `body.tools = tools`（零变化） | 跳过写 `body.tools`（`req.toolChoice !== 'none'`） | Ollama `/api/chat` 无 `tool_choice` 字段且 `nativeToolRole: false`（历史走文本回灌），省略 `tools` 无历史协议冲突 |

  2. **单跳瞬态标志 `nextHopNoTools` + 防偷调工具硬闸 + `budgetNoticeSent` 边界修复**：
     - **消除粘滞禁工具**：引入单跳瞬态标志 `let nextHopNoTools = false;`，仅在进入 `budgetNoticeSent` 提示跳、`emptyNudges` 催答跳、或规则 B 无正文收尾跳这三处单次置 `nextHopNoTools = true`。每跳循环入口立即消费：
       `const isForcedNoToolsHop = nextHopNoTools; nextHopNoTools = false;`
       请求参数按 `const hopToolChoice: 'auto' | 'none' | undefined = isForcedNoToolsHop && !toolChoiceNoneDisabled ? 'none' : undefined;` 传入 `runStreamHop`。催答跳成功恢复后下一正常跳自动恢复默认 `tool_choice: 'auto'`，绝不粘滞。
     - **安全降级闭环（防偷调工具硬闸）**：当 `isForcedNoToolsHop === true` 的收尾跳遭遇 400/422 降级重试（无论是单次同剥还是分步双拒，至多 2 次重试）时，重试期间均**保持 `isForcedNoToolsHop = true`**（`continue` 前回写 `nextHopNoTools = true` 且不消耗工具轮次）；同时在 `tool-loop.ts:410` 工具执行入口最前增设硬闸——凡 `isForcedNoToolsHop === true && toolCalls.length > 0`，**直接清空忽略 `toolCalls`（零执行）并 `break` 收口**，确保入口防偷调硬闸在每次重试均生效，杜绝剥离 `tool_choice` 后重新开放工具调用。
     - **`budgetNoticeSent` 分支（`tool-loop.ts:616-632`）**：保留 `if (!useNativeToolRole)`（守住 `accept-turn-role.mjs:74`），补 `else if (text.trim()) { ctx.messages.push({ role: 'assistant', content: text.trim() }); }`（**不附带 `toolCalls`**，因为该批调用未执行且无对应 `role: 'tool'` 回执）；再推入 `role: 'user'` 预算耗尽提示并置 `nextHopNoTools = true`。如此在 `useNativeToolRole` 下收尾跳能看到前跳已吐正文，配合 §2.1 终态去重彻底杜绝双份正文。

### 2.3 修复点 ③：`openai-compat` 同轮多跳 `reasoning_content` 回传（双上限 + 精准降级）

- **改哪里**：
  - `apps/server/src/providers/types.ts`（`ChatMessage` 仅增可选内存字段 `reasoningContent?: string`；`StreamChunk` 零新增字段）。
  - `apps/server/src/providers/openai.ts`（`:77-91` `toApiMessages` 回传 `reasoning_content`；`:345-346` 保持原式一字不动）。
  - `apps/server/src/core/turn/stream-hop.ts`（`HopAccumulator` 增 `hopReasoningRaw: string`，每跳复位，单跳上限 `HOP_REASONING_REPLAY_MAX_CHARS = 4_096`）。
  - `apps/server/src/core/loop-guard.ts`（新增出站消息投影纯函数 `projectMessagesForHop` 与 4 个职责正交的 400/422 错误文本分类器）。
  - `apps/server/src/core/turn/tool-loop.ts`（维护整轮累计回灌计数 `turnReasoningReplayChars` 与总上限 `TURN_REASONING_REPLAY_BUDGET_CHARS = 12_000`；每次调用 `runStreamHop` 通过 `projectMessagesForHop` 生成出站消息，保持 `ctx.messages` 只追加不改写；`:557-568` 原生回灌按预算附加 `reasoningContent`；`catch` 分支接入 4 分类器与双单调粘滞开关降级状态机）。
- **怎么改**：
  1. **读取侧零改动、100% 过静态锁**：
     - `openai.ts:345-346` **保持原式一字不动**：
       `const reasoningDelta = delta.reasoning_content ?? delta.reasoning;`
       既无冗余来源字段追踪，也天然 100% 通过 `accept-reason-seg.mjs:158` 静态正则锁。
  2. **`ctx.messages` 严格只追加不改写 + 出站投影 `projectMessagesForHop` + 双限流上限与 Prompt Cache 语义**：
     - **核心不变量**：**无论正常多跳还是 400/422 异常降级，`ctx.messages` 一律只追加、绝不原地改写或删改历史消息对象**。
     - `stream-hop.ts` 每跳开始清空 `acc.hopReasoningRaw = ''`。收到 `chunk.reasoning` 时，展示通道 `acc.reasoning += chunk.reasoning` 照旧（落库仍受 `REASONING_KEEP_CHARS = 2000` 约束）；内存回灌缓冲 `acc.hopReasoningRaw` 仅在未满单跳上限 `HOP_REASONING_REPLAY_MAX_CHARS = 4_096` 字时追加，超限即停。
     - `tool-loop.ts` 维护 `let turnReasoningReplayChars = 0;` 与整轮累计上限 `TURN_REASONING_REPLAY_BUDGET_CHARS = 12_000`（约 3 跳满思考）。每跳入栈前计算剩余额度 `rem = TURN_REASONING_REPLAY_BUDGET_CHARS - turnReasoningReplayChars`：
       - 若 `rem > 0`，取 `replay = hopAcc.hopReasoningRaw.slice(0, rem)` 附加为 `reasoningContent` 并累加 `turnReasoningReplayChars += replay.length`；
       - 一旦达到 `12_000` 字总预算，后续跳不再附加 `reasoningContent`，且已推入 `ctx.messages` 的历史消息维持不变。
     - **出站请求消息投影（`apps/server/src/core/loop-guard.ts`）**：新增纯函数 `projectMessagesForHop(messages: ChatMessage[], stripReasoning: boolean): ChatMessage[]`：
       - `stripReasoning === false` 时直接原样返回 `messages`（零拷贝、零开销）；
       - `stripReasoning === true` 时返回浅拷贝数组，仅对携带 `reasoningContent` 的元素做对象解构浅拷贝剥离 `reasoningContent`（`const { reasoningContent: _, ...rest } = m; return rest;`），**`ctx.messages` 原数组与原消息对象一字不改**。
     - `tool-loop.ts` 每次调用 `runStreamHop` 时传入 `messages: projectMessagesForHop(ctx.messages, reasoningReplayDisabled)`；本跳是否实际发送了思考字段记为 `const hopSentReasoning = !reasoningReplayDisabled && ctx.messages.some((m) => m.role === 'assistant' && Boolean(m.reasoningContent));`。
     - **Prompt Cache 语义（正常路径 vs 异常降级路径）**：
       - **正常路径（`reasoningReplayDisabled === false`）**：`ctx.messages` 只追加且原样透传，即使达到 `12_000` 字整轮总预算后，前序跳已入栈的 `reasoning_content` 仍稳定不变，保住 Prompt Cache 前缀；
       - **400/422 异常降级路径（`reasoningReplayDisabled` 由 `false` 单向翻转为 `true`）**：不改写 `ctx.messages`，仅在本次重试及本轮后续所有跳的出站请求副本中永久过滤 `reasoningContent`（且后续新推入的 `assistant` 消息也不再附带 `reasoningContent`）。因原请求本就被上游 400/422 拒收，此次一次性异常降级会在该降级 turn 上触发一次前缀切换/缓存冷启，之后本轮剩余各跳恢复前缀稳定且永久不再发送 `reasoning_content`。
     - 该字段**绝不落库**（`turn.ts` 持久化只写 `body.reasoning`），仅存在于单 turn 内存 `ctx.messages` 生命周期内。
  3. **按需回传与跨 adapter 零副作用隔离**：
     - `tool-loop.ts:557-568`（`useNativeToolRole` 分支）：仅当 `!reasoningReplayDisabled && hopAcc.hopReasoningRaw.trim() && rem > 0` 时，才在推入 `ctx.messages` 的 `assistant` 消息中附加 `reasoningContent: replay`（保持对象紧凑，确保 `c.extraContent` 仍位于 `else if (useNativeToolRole)` 后 600 字符内，满足 `accept-tool-thought-signature.mjs:464-471`）；出站请求统一经由 `projectMessagesForHop(ctx.messages, reasoningReplayDisabled)` 投影传入 `runStreamHop`。
     - `openai.ts:77-91`（`toApiMessages`）：仅当 `m.role === 'assistant' && m.toolCalls?.length && m.reasoningContent` 时，向请求体 `assistant` 消息统一写出 `reasoning_content: m.reasoningContent`（D4=A 默认方案）。普通无思考模型与 mock 端点因 `hopReasoningRaw` 为空，请求体**零字节变化**。
     - **跨 adapter 严格隔离**：`anthropic.ts`、`gemini.ts`、`ollama.ts` 均不读取 `m.reasoningContent`；`anthropic.ts` 继续走 `providerBlocks`（`thinking.signature` / `redacted_thinking`），`gemini.ts` 继续走 `providerBlocks` / `thoughtSignature`，`accept-tool-thought-signature.mjs`、`accept-provider-anthropic.mjs`、`accept-provider-gemini.mjs` 零破坏。
  4. **4 个正交错误分类器 + 双单调粘滞开关降级状态机（闭合分步双拒与终态）**：
     - 在 `apps/server/src/core/loop-guard.ts` 定义 **4 个职责正交的纯函数分类器**（消除 `"Unknown field 'reasoning_content'"` 同时命中通用正则导致误伤 `tool_choice: 'none'` 的隐患）：
       1. `isContextLengthError(text)`：命中 `/context_length|maximum context|too many tokens|prompt.*too long|input.*too long|exceeds.*context/i` → 严禁降级，立刻原样透传；
       2. `isToolChoiceRejectError(text)`：`!isContextLengthError(text)` 且命中 `/tool_choice|function_call|functionCallingConfig|unsupported.*none|invalid.*tool/i`；
       3. `isReasoningReplayRejectError(text)`：`!isContextLengthError(text)` 且命中 `/reasoning_content/i`；
       4. `isGenericSchemaRejectError(text)`：`!isContextLengthError(text)` 且命中 `/extra_forbidden|unrecognized|unknown (field|property|parameter)|additional properties/i`。
     - **双单调粘滞开关 + 精确判定公式（`tool-loop.ts` `catch` 分支，仅限 HTTP `400` / `422` 且 `!isContextLengthError(errText)`）**：
       - 整轮维护两个单调布尔开关，初始均为 `false`，本轮内**各自最多由 `false -> true` 翻转 1 次，永不回退**：
         `let reasoningReplayDisabled = false;` / `let toolChoiceNoneDisabled = false;`
       - 判定公式：
         ```ts
         const specificTool = isToolChoiceRejectError(errText);
         const specificReason = isReasoningReplayRejectError(errText);
         const genericSchema = isGenericSchemaRejectError(errText) && !specificTool && !specificReason;
         const flipReason = !reasoningReplayDisabled && hopSentReasoning && (specificReason || genericSchema);
         const flipTool = !toolChoiceNoneDisabled && hopToolChoice === 'none' && (specificTool || genericSchema);
         ```
       - **状态转移与严格重试上限**：
         - 若 `flipReason || flipTool`：按命中结果置位 `reasoningReplayDisabled` / `toolChoiceNoneDisabled`（`ctx.messages` 保持只读不改写原对象，后续及本次重试由 `projectMessagesForHop` 在出站副本中过滤 `reasoningContent`），清 `rawToolAcc` / `providerBlocks`，若 `isForcedNoToolsHop` 为 `true` 则回写 `nextHopNoTools = true` 保持禁工具硬闸，**不消耗工具轮次**，直接 `continue` 重试当前跳。
         - **明确重试次数上限**：由于两个独立开关本轮各自仅能翻转 1 次，整套 400/422 降级状态机在单跳及整轮中**最多触发 2 次降级重试**：
           - 仅拒单一字段 → **1 次重试**（另一开关保持 `false` 不误伤，例如 `"Unknown field 'reasoning_content'"` 仅关思考回传、保留 `tool_choice: 'none'`）；
           - 同次双拒（错误文本同时点名两字段，或仅返回未点名具体字段的通用 schema 错如 `extra_forbidden`）→ **1 次重试**（双开关同次同时置 `true`）；
           - **分步双拒**（上游实际同时拒收两字段，但第 1 次 400 只点名其一、重试后第 2 次 400 再点名另一字段，无论先后顺序）→ **2 次分步重试**（第 1 次翻开关 A，第 2 次翻开关 B，第 3 次请求两者均不再下发且保持 `isForcedNoToolsHop = true` 防偷调硬闸）。
         - **终态定义（预算耗尽或未命中）**：凡 `!(flipReason || flipTool)`（包括错误未命中分类器、命中字段的开关已为 `true`，或两开关均已翻为 `true` 后第 3 次请求仍返回 400/422），**立即停止降级重试**，交由 `catch` 链后续分支（带图去图重试 / 省电档 404 回退，若不适用则原样向上抛错进入既有 turn 失败终态，零额外重试、零死循环）。
     - **严格保留 `catch` 优先级链**：
       `ABORTED` → `maxTokensLimit` → `lastHopWasRecovered` → **上下文超长直接透传** → **新增精准 400/422 降级** → **带图去图重试** → **省电档 404 回退**。

### 2.4 明确不动什么

- 不改 DB schema（维持 `v15`），不做数据迁移，不修改 `data/app.db` 已落库历史消息；
- 不改 `roundsWithBonus` 截断补偿与 `TOOL_ROUND_CEILING = 64` 逻辑；
- 不改 21 工具基线定义、参数 schema 与字数上限；
- 不引入新 npm 依赖；
- 不改 `apps/web/src/components/MessageBubble.tsx` 与 `apps/web/src/lib/spoken.ts` 渲染逻辑。

---

## 3. 要评审的问题

1. **规则 A 紧邻重复正文熔断阈值与长度门槛（§2.1）**：归一化正文长度门槛设为 `24` 字（放行「我先查一下」类短过渡语），仅比对紧邻上一段 `spoken[spoken.length - 1]`（避免误杀跨段模板句复用），并在「第 2 次出现相同正文 + 仍附带 `tool_calls`」即在执行前立刻熔断，对比「允许连续复读 2 次、第 3 次才熔断」，是否确认采用「24 字 + 紧邻首次复读即断」？
2. **连续同参重复调用熔断后的空正文出口（§2.1）**：连续 `3` 次完全相同 `(toolName, canonicalArgs)` 调用在执行前熔断；当熔断发生且本轮尚未产出任何可见正文（`spoken.length === 0 && !text.trim()`）时，是补跑 1 次带 `toolChoice: 'none'`（瞬态 `nextHopNoTools = true` + 防偷调硬闸）的收尾跳让模型直接作答（方案 A），还是直接结束落 `noop_with_trace` 零额外请求（方案 B）？
3. **纯函数守卫模块落点（§2.1）**：放在 `apps/server/src/core/loop-guard.ts`（与 `core/residue.ts` / `core/residue-recover.ts` 同级，零改动 `accept-turn-split.mjs` 的 `core/turn/` 3 文件白名单，方案 A），还是放在 `apps/server/src/core/turn/loop-guard.ts` 并同步更新 `accept-turn-split.mjs:35, 67`（方案 B）？
4. **`openai-compat` 多跳思考回传的请求字段名（§2.3）**：当上游中转（如 `open-design`）在 SSE 响应中使用 `delta.reasoning` 而非 `delta.reasoning_content` 时，下一跳请求体 `assistant` 消息统一写事实标准 `reasoning_content` 且不引入额外来源字段追踪（方案 A），还是按响应来源字段原样写回（方案 B）？
5. **严格代理遇 HTTP 400/422 的精准降级策略（§2.2 & §2.3）**：当请求携带 `reasoning_content` 或 `tool_choice: 'none'` 遭遇上游 400/422 时，启用 4 分类器精准匹配（排除上下文超长）+ 双单调开关（各自每轮至多翻转 1 次，支持单次同剥 1 次重试或分步双拒至多 2 次重试后原样抛错）+ 出站请求副本过滤不改写 `ctx.messages`（方案 A），还是仅通过 `provider.extra` 开关手动关闭（方案 B）？
6. **修复点 ③ 思考回灌的上线节奏（§2.3）**：是在本版 `v1.20.3` 将 ①②③ 同批落地（带 `4,096 / 12,000` 双上限只追加不改写历史 + 精准 400 降级，方案 A），还是本版先落 ①②（熔断 + 切段 + `toolChoice: 'none'`），③ 思考回灌留待下版按活体数据启用（方案 B）？

---

## 4. 待六月拍板清单

| 编号 | 决策项 | 选项（细节见 §2） | 默认推荐 |
|---|---|---|---|
| D1 | 重复正文 + 调工具熔断阈值（§2.1） | A：归一化 `>= 24` 字，与紧邻上一段一致时第 2 次出现即在执行前熔断 / B：连续复读 2 次、第 3 次才断 | **默认 A**（现场第 2 跳已出完整结论，第 3 跳即停可省掉后续 22 跳全部 token 与副作用，且紧邻比对不误杀跨段模板句） |
| D2 | 同参连调 3 次熔断且无正文时的出口（§2.1） | A：置 `nextHopNoTools = true` 补 1 次 `toolChoice: 'none'` 收尾跳要求直接总结 / B：直接 `break` 落 `noop_with_trace` | **默认 A**（避免用户只看到一条无正文的 trace 气泡，且有 `toolChoice: 'none'` + 入口防偷调硬闸双兜底） |
| D3 | 纯函数守卫文件位置（§2.1） | A：`apps/server/src/core/loop-guard.ts` / B：`apps/server/src/core/turn/loop-guard.ts`（同步改 `accept-turn-split.mjs`） | **默认 A**（与 `core/residue.ts` / `core/residue-recover.ts` 同构，零改既有目录白名单） |
| D4 | `openai-compat` 回传思考字段名（§2.3） | A：统一写标准 `reasoning_content`（`openai.ts:345` 零改动） / B：按响应来源字段原样写回 | **默认 A**（DeepSeek / Kimi / vLLM / SGLang 多跳回灌通用标准，零冗余字段，配合 D5 精准降级兜底最稳） |
| D5 | 严格代理 400/422 精准自动降级（§2.2 & §2.3） | A：4 分类器精准匹配（排除上下文超长）+ 双单调开关（各自每轮至多翻转 1 次，支持单次同剥 1 次重试或分步双拒至多 2 次重试后原样抛错）+ 出站请求副本过滤不改写 `ctx.messages` / B：仅手动 `provider.extra` 开关 | **默认 A**（既兼容非标中转与分步双拒又不掩盖上下文超长真因，且不改写历史对象、重试跳全程保持禁工具硬闸） |
| D6 | 修复点 ③ 思考回灌上线节奏（§2.3） | A：①②③ 本版 `v1.20.3` 同批落地（带 `4,096 / 12,000` 双上限 + 精准 400 降级） / B：本版先落 ①②（熔断 + 切段 + `toolChoice: 'none'`），③ 思考回灌留待下版按活体数据启用 | **默认 A**（双上限只追加不改写历史已消除二次方膨胀并保住 Prompt Cache，同批落地可直接根治推理模型失忆复读） |

---

## 5. 验收计划

### 5.1 编译与静态门禁

- `npm run typecheck`、`npm run build` 零报错。
- `git diff --stat` 核对改动严格收敛在规划文件内，DB schema 维持 `v15`，`apps/server/src/core/turn.ts` 行数维持 `<= 1500`。

### 5.2 新增独立套件：`scripts/accept-tool-loop-guard.mjs`

首行 `import './lib/isolate.mjs'`，实现后登记至 `scripts/lib/suites.mjs` 并运行 `node scripts/accept-count.mjs --write` 对账。分组与可失败硬断言：

- **A 组：纯函数守卫、归一化、出站投影与 400 分类器（4 项）**
  - A1：`normalizeSpokenForLoop` 对 `\r\n`/多空格/首尾空白归为同串，且 `< 24` 字短过渡语（如「我先查一下」「好的，我再看看」）不触发重复正文熔断。
  - A2：紧邻上一段匹配边界——`>= 24` 字实质正文（复现现场 48 字结论）与紧邻上一段归一化一致时精确命中；跨段复用同一模板句（如 `A -> B -> A` 且 `A !== B`）不误触发；中间夹杂无正文纯工具跳时，相邻有字段仍精确命中。
  - A3：`canonicalToolSignature` 对不同对象键顺序（`{a:1,b:2}` vs `{b:2,a:1}`）与并行调用顺序产出相同签名；参数不同（如翻页 `offset: 0` vs `offset: 100`）产出不同签名；含 `argsOk: false` 时返回 `null` 不误判。
  - A4：4 个错误分类纯函数与出站投影不可变性——覆盖 `isContextLengthError`、`isToolChoiceRejectError`、`isReasoningReplayRejectError`、`isGenericSchemaRejectError` 全部 4 个纯函数（验证 `"Unknown field 'reasoning_content'"` 仅命中 `isReasoningReplayRejectError` 而不触发 `genericSchema` 误伤 `tool_choice: 'none'`，上下文超长使其他三者均返回 `false`）；同时验证 `projectMessagesForHop` 不可变性（`stripReasoning=false` 原样返回零拷贝、`stripReasoning=true` 返回剥离 `reasoningContent` 的新副本且 `ctx.messages` 原对象及字段原封不动）。
- **B 组：端到端熔断、零副作用拦截与规则 B 切段自洽（4 项）**
  - B1：模拟小咪事故流（第 1 跳 `read_file`；第 2 跳输出 48 字结论 + `memory_insert`；第 3 跳复读 48 字结论 + `write_file`/`delete_file`），硬断言：第 3 跳在工具执行前熔断、`write_file`/`delete_file` **零执行**（文件未创建/未删除）、上游总请求数 `=== 3`、`body.text` 仅含 1 遍 48 字结论、`body.loop_guard.reason === 'repeat_spoken_with_tools'` 且 `blocked_tools` 含被拦工具名。
  - B2：无正文连续 3 跳调用完全同参 `memory_search({ query: 'foo' })`，硬断言：第 1、2 跳正常执行，第 3 跳在执行前熔断、`memory_search` 实际执行次数 `=== 2`、`body.loop_guard.reason === 'repeat_identical_tool_calls'`（按 D2 拍板验证收尾跳带 `tool_choice: 'none'` 或落 `noop_with_trace`）。
  - B3：阴性对照——连续 4 跳调用 `read_file` 传入不同 `offset` 翻页读长文，硬断言全部 4 跳正常放行、`loop_guard` 为 `undefined`。
  - B4：规则 B 提前 `break` 切段对齐与去重——子场景一（带新正文提前 `break`）：前 $K$ 跳已落 $K$ 段正文与工具，第 $K+1$ 跳触发规则 B 且产出新正文，硬断言新正文作为 `lastJump` 落库、`spoken_breaks` 与 `tools_after_segment` 未推入未执行条目、`splitByBreaks(body.text, body.spoken_breaks)` 切出 $K+1$ 段且与 `tools_after_segment` 一一对应零错位；子场景二（带重复正文提前 `break`）：本跳正文与 `spoken[K-1]` 归一化一致（`>= 8` 字），硬断言 `text` 自动清空去重、`splitByBreaks` 过滤末尾等长偏移且切点不越界。
- **C 组：终态重复正文去重与前端切段契约（2 项）**
  - C1：两跳场景（第 1 跳输出正文 + `memory_insert`，第 2 跳无工具原样复读同一正文），硬断言：`body.text` 仅含 1 遍正文、不触发 `empty_completion`、不触发 `self_healed === 'empty_after_tools'`、`body.spoken_breaks === undefined`、`body.tools_after_segment === undefined`。
  - C2：三跳场景（第 1 跳正文 A + `read_file`、第 2 跳正文 B + `memory_insert`、第 3 跳无工具复读正文 B），硬断言：`body.text === 'A\n\nB'`、`spoken_breaks.length === tools_after_segment.length`、调用前端 `splitByBreaks(body.text, body.spoken_breaks)` 精确切出 `['A', 'B']` 两段且无空段、无重复。
- **D 组：`toolChoice: 'none'` 四家协议映射、瞬态标志与防偷调工具硬闸（7 项）**
  - D1：`OpenAiCompatAdapter` 在 `toolChoice: 'none'` 时请求体含 `tools` 且 `tool_choice === 'none'`；未传时维持 `tool_choice === 'auto'`。
  - D2：`buildAnthropicBody` 在 `toolChoice: 'none'` 时请求体含 `tools` 且 `tool_choice` 为 `{ type: 'none' }`，并在同时开启 `params.reasoning = 'high'`（`thinking`）时正常产出两者不冲突；未传时不输出 `tool_choice`。
  - D3：`buildGeminiBody` 在 `toolChoice: 'none'` 时请求体含 `tools` 且 `toolConfig.functionCallingConfig.mode === 'NONE'`；未传时不输出 `toolConfig`。
  - D4：`OllamaAdapter` 在 `toolChoice: 'none'` 时省略 `body.tools`；未传时原生模型照常输出 `body.tools`。
  - D5：端到端 `budgetNoticeSent` 与 `emptyNudges` 场景（`useNativeToolRole: true`），硬断言收尾跳发往假端点的请求体真实携带 `tool_choice: 'none'`，且 `budgetNoticeSent` 场景下收尾跳 `messages` 包含前跳 `assistant` 文本（不带 `tool_calls`）紧接预算耗尽 `user` 提示。
  - D6：瞬态无粘滞校验——某跳触发 `emptyNudges` 催答（该跳携带 `tool_choice: 'none'`）后恢复正常对话/下一正常工具轮，硬断言 `nextHopNoTools` 仅生效于催答当跳，后续正常跳恢复 `tool_choice: 'auto'` 不粘滞禁工具。
  - D7：400 降级后防偷调工具硬闸——`isForcedNoToolsHop === true` 的收尾跳因上游返回 `tool_choice` 拒收 400 触发降级重试，假端点在重试跳仍返回 `tool_calls` + 正文，硬断言 `runToolLoop` 在工具执行入口前硬拒执行（工具调用次数 `=== 0`）并直接 `break` 收口。
- **E 组：`openai-compat` 同轮 `reasoning_content` 双上限回传、隔离与精准 400 降级（7 项）**
  - E1：单跳与整轮双上限——第 1 跳返回 3,500 字 `delta.reasoning_content`（或 `delta.reasoning`）+ `tool_calls`，第 2 跳请求体 `assistant` 消息带回完整 3,500 字 `reasoning_content`（不受 `REASONING_KEEP_CHARS = 2000` 截断）；单跳超 `4_096` 字时按 `4_096` 截断；连续 4 跳每跳 4,096 字思考时，前 3 跳累计至 `12_000` 字总上限（第 3 跳按剩余额度截断），第 4 跳不再附加 `reasoning_content` 且**不回改**前 3 跳已入栈的历史消息（保住 Prompt Cache 前缀）；落库 `body.reasoning` 仍按 `2000` 字截断并带尾注。
  - E2：阴性零副作用对照——普通模型第 1 跳无思考字段 + `tool_calls`，第 2 跳请求体 `assistant` 消息不含 `reasoning_content` / `reasoning` 键，与改前逐字节一致。
  - E3：跨 adapter 隔离——向 `buildAnthropicBody`、`buildGeminiBody`、`toOllamaMessages` 传入带 `reasoningContent` 的 `ChatMessage`，硬断言三者请求体均不出现 `reasoning_content` / `reasoning` 字段。
  - E4：单字段降级、同次双剥与 `ctx.messages` 不可变——依次验证：① 单拒 `tool_choice`（1 次重试）；② 单拒 `reasoning_content`（1 次重试，断言仍保留 `tool_choice: 'none'` 未误伤，且 `ctx.messages` 原对象 `reasoningContent` 完好未改）；③ 通用 schema 错 `extra_forbidden` 同次双剥（1 次重试，双开关同置位，出站请求副本不含 `reasoning_content` 与 `tool_choice`，`ctx.messages` 原对象未改，保持 `isForcedNoToolsHop = true` 防偷调硬闸）。
  - E5：分步双拒状态机与终态耗尽——子场景一（分步双拒正反双序）：收尾跳同时带 `reasoning_content` 与 `tool_choice: 'none'`，假端点第 1 次返 400 仅报 `Unknown field 'reasoning_content'`、第 2 次返 400 仅报 `Unsupported tool_choice: none`、第 3 次返 200（另测反序先拒 `tool_choice` 后拒 `reasoning_content`），硬断言总请求 `=== 3`（精确 2 次分步重试）、第 2 次请求仅剥首拒字段且保留另一字段、第 3 次请求两者皆剥且保持 `isForcedNoToolsHop = true` 防偷调、`ctx.messages` 历史原对象全程未改写、后续同轮再跳不再发送 `reasoning_content`；子场景二（终态耗尽）：第 3 次请求在两开关均已开启后仍返回 400，硬断言立刻停止重试（总请求 `=== 3`，零第 4 次请求）并原样透传第 3 次上游错误。
  - E6：上下文超长 400 不误剥——假端点在携带 `reasoning_content` 时返回 HTTP 400（错误体含 `maximum context length` / `too many tokens`），硬断言不触发降级重试（零额外重试请求）且原样透传原始错误。
  - E7：HTTP 500 阴性对照——假端点在携带 `reasoning_content` 或 `tool_choice: 'none'` 时返回 HTTP 500，硬断言不触发 400/422 降级分支，按既有错误路径记录行为并透传。

**总项数汇总**：`A(4) + B(4) + C(2) + D(7) + E(7) = 24 项`（全部实现后预期全量基线：`167 套 / 5191 项`，即 `166 + 1 / 5167 + 24`）。

### 5.3 受影响既有套件逐条核对

| 既有套件 | 核对要点 | 预期改动 |
|---|---|---|
| `scripts/accept-turn-split.mjs` | `core/turn/` 3 文件列表、`core/turn.ts <= 1500` 行、`./` 导入白名单、`turnSource()` 拼合 | **0 改动**（按 D3 默认 A） |
| `scripts/accept-reason-seg.mjs` | `if (reasoning.trim()) {` `>= 4` 处、`thoughtAll` 截断、末跳并入、`spoken_breaks` 门槛、`openai.ts` 精确匹配 `delta.reasoning_content ?? delta.reasoning` | **0 改动** |
| `scripts/accept-spoken-tools.mjs` | `describeToolBreak` 三分叉与 `tools_after_segment` 恒等长口径 | **0 改动** |
| `scripts/accept-turn-role.mjs` | `useNativeToolRole` 单次声明、`if (useNativeToolRole)` 与 `if (!useNativeToolRole)` 双分支均保留 | **0 改动** |
| `scripts/accept-tool-thought-signature.mjs` | `else if (useNativeToolRole)` 后 600 字内保留 `extraContent` 透传、普通调用零额外键 | **0 改动** |
| `scripts/accept-residue-recover.mjs` | `catch` 降级顺位保持 `ABORTED` → `maxTokensLimit` → `lastHopWasRecovered` → 上下文超长透传 → 精准 400 降级 | **0 改动** |
| `scripts/accept-provider-anthropic.mjs` | 默认不写 `tool_choice`、`providerBlocks` 独占与 `thinking` 护栏无回归 | **0 改动** |
| `scripts/accept-provider-gemini.mjs` | 默认不写 `toolConfig`、`providerBlocks` / `thoughtSignature` 无回归 | **0 改动** |
| `scripts/accept-openai.mjs` / `scripts/accept-tool-continuation.mjs` | 流式 `reasoning_content`、`empty_after_tools` 自愈留痕全绿 | **0 改动** |

---

## 6. 本版未验证范围

- **真实上游模型收敛表现**：`open-design` + `kimi-k3.2-flash-eco`（及其他 DeepSeek / Kimi / Claude / Gemini 推理模型）在接入同轮 `reasoning_content` 回传与 `tool_choice: 'none'` 后的真实多跳收敛率与成本表现，需在实现落地后于活体对话中复测验证。
- **语义级改写复读**：若模型在失控循环中每跳改写措辞（归一化字面不同但语义重复）并持续调用不同参数的随机工具，超出本版字面归一化与同参连调守卫范围，仍由 `allowRounds` 预算与 `budgetNoticeSent` + `toolChoice: 'none'` 兜底收口。
- **非标网关报错形态**：极少数第三方代理在拒收 `reasoning_content` 或 `tool_choice: 'none'` 时可能返回 HTTP 500 或 HTTP 200 内嵌错误帧而非 400/422，不在本版 400/422 降级范围内（E7 已纳入 HTTP 500 阴性对照），需结合线上实测日志按需扩展。

---

## 7. 变更记录

### v1 → v2（2026-12-29，收敛小白 `@GPT` / 小嘎 `@glm` / 小咪 `@kimi` 首轮三方评审 6 项一致意见）

1. **收窄规则 A 重复正文判据（3/3 阻塞项）**：涉及 §0 #1、§1.2、§2.1 #2、§3 #1、§4 D1、§5.2 A2；废除全量历史集合判重，改为仅比对紧邻上一段 `spoken[spoken.length - 1]`（长度 `>= 24` 字），兼顾相邻有字段命中与跨段模板句放行。
2. **补齐规则 B 提前 `break` 切段自洽与去重证明（3/3 阻塞项）**：涉及 §0 #1、§2.1 #3、§5.2 B4；明确规则 B 提前 `break` 时重复正文清空去重、新正文留作 `lastJump` 且不向 `spoken`/`spokenBreaks`/`toolsAfterSegment` 推入条目，并给出 $K$ 段切点与 `splitByBreaks` 对齐证明。
3. **修复禁工具粘滞漏洞并增设降级防偷调硬闸（3/3 阻塞项，含小白关键阻塞点）**：涉及 §0 #2、§2.2 #2、§3 #2、§4 D2、§5.2 D6/D7；将原粘滞条件替换为单跳瞬态标志 `nextHopNoTools` / `isForcedNoToolsHop`，且降级重试期间保持 `isForcedNoToolsHop = true`，入口遇 `toolCalls` 硬拒执行并直接 `break`。
4. **400/422 降级升级为错误文本精准匹配 + 双独立开关 + 同次双剥（3/3 阻塞项）**：涉及 §0 #2/#3、§2.1、§2.3 #4、§3 #5、§4 D5、§5.2 A4/E4/E5、§5.3；在 `core/loop-guard.ts` 新增 3 个错误分类纯函数（上下文超长严禁降级、原样透传），通用 schema 拒收支持单次同剥双开关，并明确 `catch` 完整优先级链。
5. **消除思考回灌二次方膨胀并删掉冗余来源字段追踪（3/3 阻塞项与共同建议）**：涉及 §0 #3、§2.3 #1–#3、§3 #4/#6、§4 D4/D6、§5.2 E1；改为只追加不改写历史 + `4_096` 单跳 / `12_000` 整轮累计双上限（保住 Prompt Cache 前缀），移除冗余来源字段追踪使 `openai.ts:345` 零改动，并新增拍板项 D6 供六月裁决上线节奏。
6. **补齐 §5.2 验收用例与精确总数对账（3/3 建议）**：涉及 §5.2、§6；新增 A4、B4、D6、D7、E5、E6 共 6 项硬断言（含上下文超长不误剥与 HTTP 500 阴性对照），并在 §5.2 末尾补齐 `A(4)+B(4)+C(2)+D(7)+E(6) = 23 项` 精确汇总对账。

### v2 → v3（2026-12-29，收敛小白 `@GPT` / 小嘎 `@glm` 二轮评审 2 项一致阻塞项）

1. **闭合双字段分步 400/422 拒收状态机与终态定义（2/2 阻塞项）**：涉及 §0 #1–#3、§2.1、§2.2 #2、§2.3 #4、§3 #5、§4 D5、§5.2 A4/E4/E5/E6/E7、§6、§7；将 400/422 错误文本分类拆分为 4 个正交纯函数（消除 `"Unknown field 'reasoning_content'"` 命中通用正则误伤 `tool_choice: 'none'` 的隐患），明确双单调粘滞开关各自每轮至多翻转 1 次（单拒/同次双拒 1 次重试，分步双拒正反双序精确 2 次重试，耗尽或未命中即停止重试交由后续 `catch` 链或原样抛错），且分步重试期间全程保持 `isForcedNoToolsHop = true` 与入口防偷调硬闸。
2. **消除 `ctx.messages` 历史改写矛盾并明确 Prompt Cache 语义（2/2 阻塞项）**：涉及 §0 #1/#3、§2.1、§2.3 #2–#4、§3 #5、§4 D5、§5.2 A4/E4/E5、§7；在 `core/loop-guard.ts` 新增纯函数 `projectMessagesForHop(messages, stripReasoning)`，降级时仅对出站请求浅拷贝副本过滤 `reasoningContent`，保证无论正常多跳还是 400/422 降级 `ctx.messages` 原数组与原对象均只追加、一字不改，并如实区分正常路径缓存前缀保稳与异常降级 turn 一次性前缀切换/冷启后的后续稳定语义；同步新增 E5 使总验收项由 23 项更新至 24 项（预期全量基线 `167 套 / 5191 项`）。
