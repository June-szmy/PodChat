# DESIGN：R2b 工具调用残渣解析恢复执行与通用审计写入器（v1.10.0）

> 基线：**v1.9.4 / schema v14 / 141 套 4607 项全绿、对账 0**（服务 2333 在跑、vault 已解锁）
> 状态：**定稿（v5.1 · 2026-12-13）** —— 5 轮群评审（小克 / 小白 2/2「能」，阻塞项 0）+ 六月拍板定稿开工（1. 仅 L0 9 个零费只读；2. 400/422 降级终态 `status:'done'` + `body.trace` 统一可见人话；3. 默认关 + `provider.extra.residueRecover === true`，并在 `ProvidersTab` 加 1 个复选框）
> 评审采纳表：[`docs/reviews/20261213/REVIEW-20261213-r2b-residue-recover.md`](../../reviews/20261213/REVIEW-20261213-r2b-residue-recover.md)
> 上游方案：[`docs/plans/20261211/PLAN-20261211-remaining-roadmap.md`](../../plans/20261211/PLAN-20261211-remaining-roadmap.md) §3 B1、§4 R2b、§8.1
> 六月原话：「起下一轮 R2b 吧，到时候你和小克小白讨论就好」
> by 知鱼 · 初稿 2026-12-13 17:20 · v2 17:36 · v3 17:44 · v4 17:52 · **v5 更新 2026-12-13 17:56**（按小白第 4 轮意见补齐参数值内嵌标签拒收规则与协议边界，修正 §5 组数笔误）

---

## 0. 一句话

在逐 provider 显式开启且满足四项硬前置条件时，通过**手写 O(N) 线性扫描器**把中转网关未解析而吐入正文的工具调用残渣（**仅限 GLM `<arg_key>/<arg_value>` 形态，含无开标签与带 `<tool_call>` 包装两种**）解析为**仅限 L0 零费用只读工具（9 个）**的受控调用并执行、**强制走文本回灌**继续当前 turn；任何非白名单、参数不合规、重复 key、超恢复上限或回灌后中转畸形 400/422（在 `catch` 中仅次于 `AbortError` 与可识别 `maxTokensLimit` 降档、抢在带图 4xx 重试之前短路，且不设「0 输出」门槛）均安全退回既有 `stripToolResidue` 切净留痕；同时在 `core/audit.ts` 补通用审计写入器落地 `data/audit/residue.jsonl`。

### 0.1 关键决定速查（v5）

| 问题 | 决定（v2） | 依据 |
|---|---|---|
| 开关粒度与默认值 | 默认关；仅通过 `providerRow.extra.residueRecover === true` 逐 provider 显式开启（不硬编码域名白名单） | 沿用 `providerRow.extra.nativeToolRole === false` 惯例；保住既有 `accept-tool-residue` 34 项契约；零新增全局设置项与 `CONFIG.md` 变更 |
| 触发前置条件 | 四条件缺一不可：`residueRecover === true` ∧ `toolMode === 'native'` ∧ `toolCalls.length === 0` ∧ 非代码区含残渣标记 | 避免与真正原生 `tool_calls` 及 `text-protocol` 模式 `<tool>` 撞车（PLAN §3 B1 硬约束 #1） |
| 解析器实现 | **手写 O(N) 线性扫描器**（不用嵌套懒量词正则）；切点与安全前缀提取与 `core/residue.ts` 共用同一套 helper | 消除 ReDoS 回溯风险、防 `<arg_value>` 内嵌闭合标签提前闭合、杜绝 `cleanPrefix` 与 `stripToolResidue` 漂移（小克 #1） |
| 支持的残渣格式 | **仅认 GLM `<arg_key>/<arg_value>` 形态**（形态 A 无 `<tool_call>` 开头；形态 B 带 `<tool_call>` 包装）；首版**不支持** `<tool_call>{json}</tool_call>` 与 `<tool>` 文本协议（遇到时拒恢复并交既有 `stripToolResidue` 切净） | 聚焦真机已观测形态，避免 `JSON.parse` 无法检测重复键的静默覆盖风险（小白/小克 R3 B1） |
| 截断/畸形/重复 key/部分不合法 | **整跳拒绝恢复**，直接回落 `turn.ts` 原有 `stripToolResidue(text)` 切净留痕 | 残渣属异常路径，不拆半执行；避免另写一套拒绝前缀逻辑导致漂移（小白 #2 / 小克 #5） |
| 工具白名单（v2 收窄） | 双闸：`RECOVER_READONLY_ZERO_COST.has(name)` ∧ 本轮 `toolsForNative` 含该工具。**首版仅允许 L0（9 个零费只读）**；L1（3 个计费只读：`web_search`/`web_fetch`/`view_image`）与 L2（9 个写/删/发消息）均不自动恢复 | 小白 #4/#5 与小克 #5 独立一致建议：异常网关不自动触发外部请求或 VLM 计费，先用零费 L0 跑稳 |
| 参数校验 | 按目标工具 `parameters` schema 严格类型转换与校验：必填齐全、拒未知键、拒重复 key、string ≤ 4096 字符、number 仅认有限数字串（拒空串）、boolean 仅认 `true`/`false`、enum 查白名单 | 服务端补回被网关绕过的 schema 校验 |
| 回灌协议与跨 turn 隔离 | 恢复跳**强制走文本回灌**（`if (hopWasRecovered) { pushTextFeedback(); } else if (useNativeToolRole) { ... }`），无视 `useNativeToolRole`；`assistant.content` 强制取 `text.trim() || '（我调用了工具，结果见下一条）'` 绝不发空串；每跳独立重置 `hopWasRecovered = false`。经核实 `context.ts` 与 `repo.ts` 不把 `kind:'tool_result'` 重建成原生 `role:'tool'`，`recover_` 假 id 不跨 turn 外泄 | PLAN §3 B1 硬约束 #2；保住 `accept-turn-role` 字面正则；防空 assistant 触发中转 400（小克 R2 B3） |
| 轮数与恢复上限 | 恢复跳计入 `toolRound`（受 `allowRounds()` 约束），另设单 turn 恢复跳硬上限 `MAX_RECOVER_ROUNDS = 2`（两个终因分别记录 `recover_limit` 与 `tool_budget`） | PLAN §3 B1 硬约束 #3；小克 #3 区分终因 |
| 回灌后中转 400/422 降级 | `tool-loop.ts` `catch (e)` 顺位：`0) AbortError 透传` → `1) 可识别的 maxTokensLimit 降档一次（保持 lastHopWasRecovered=true）` → `2) E1 降级：lastHopWasRecovered && status ∈ {400, 422}`（**不设「0 输出」门槛，抢在带图 4xx 重试与省电 404 之前**），若本跳已有部分 `text` 保留交由 `turn.ts` 切净，直接 `break` 零重试收束 | 修复 R2 两处阻塞：不因「0 输出」门槛漏进重试（小白/小克 B1）；不把合法 `maxTokensLimit` 超限 400 误杀成畸形网关（小克 B2） |
| 降级终态与中断语义 | 降级终态 `status: 'done'`（不置 `error`，避免诱导用户重试整轮重放）；无论是否有安全前缀，均在 `body.trace` 写入明确可见人话「残渣恢复回灌被网关拒绝（HTTP 400/422），已切净留痕，未重试」（有安全前缀则同时保留在 `body.text`，无前缀落 `turn_outcome: 'noop_with_trace'`）。恢复期间断线/超时/用户中止透传 `AbortError`，不自动重放，保留已落库只读工具痕迹 | 小白 #2 + 小克 R1 #2/#5 & R3 非阻塞 |
| 审计写入落点 | `core/audit.ts` 新增 `createAuditWriter()` 工厂，残渣告警与恢复事件写入独立文件 `data/audit/residue.jsonl`；`/api/audit` 可选 `?channel=residue`（默认 `files` 不变） | 独立文件不污染 `files.jsonl` 与前端文件审计表 |
| 前端 UI 与 schema | **在「设置 → 供应商」编辑表单加 1 个复选框**（「尝试恢复工具调用残渣（仅只读工具，供不规范中转使用）」），读写 `extra.residueRecover` 且保留 `extra` 其余字段；**不动 schema（v14）** | 六月拍板选 1，便于界面直接开关 |

---

## 1. 目标 / 非目标

### 1.1 目标

1. **零费只读残渣恢复执行**：显式开启 `provider.extra.residueRecover: true` 后，将中转网关吐入正文的 GLM 工具调用残渣经线性扫描解析、双闸白名单（仅 L0 9 个零费只读工具）与严格 schema 校验后执行，强制走文本回灌继续当前 turn。
2. **严格有界与可靠降级**：计入 `toolRound` 预算 + 单轮恢复硬上限 `MAX_RECOVER_ROUNDS = 2` + 回灌后中转 400/422 在 `catch` 中仅次于 `AbortError` 与可识别 `maxTokensLimit` 降档、抢在带图 4xx 之前短路降级（不设「0 输出」门槛），零连环恢复、可见人话留痕。
3. **审计闭环**：`core/audit.ts` 补齐通用审计写入器 `createAuditWriter()`，通过 `data/audit/residue.jsonl` 落地 `residue_alert`（补齐 R1 遗留，仅在连续第 3 次时写一次）与 `residue_recover` 审计行，并开放只读查询通道 `GET /api/audit?channel=residue`。

### 1.2 非目标

- **不自动恢复 L1 计费只读工具**（`web_search` / `web_fetch` / `view_image`）—— 首版排除，待 L0 稳定且六月单独拍板后再决定是否按 provider 开放。
- **不自动恢复任何 L2 写/删/发消息类工具**（`write_file` / `append_file` / `delete_file` / `empty_trash` / `send_file` / `memory_insert` / `memory_replace` / `memory_rethink` / `memory_forget`）。
- **不引入 `shadow` 观测模式**（避免在 `provider.extra` 上增加三态配置复杂度；默认关闭本身已隔离线上风险）。
- **不大改前端布局**（仅在 `ProvidersTab` 表单加 1 个复选框读写 `extra.residueRecover`，不动其余页签与样式）。
- **不解析 `<tool_call>{json}</tool_call>` 与 `text-protocol` `<tool>` 块**：首版仅解析真机已观测到的 GLM `<arg_key>/<arg_value>` 形态（避免 `JSON.parse` 静默覆盖重复键与扩大解析攻击面）；`stream-hop.ts:126-132` 的 `text-protocol` 路径保持原样。
- **不重构 `files.ts` / `extaudit.ts` 既有写入器**（仅新通道使用 `createAuditWriter`）。
- **不新增数据库表或列**（保持 schema v14）。

---

## 2. 现状与约束（基于 v1.9.4 代码实测）

| 模块 | 位置与现状 | 本版约束 |
|---|---|---|
| 单跳流式消费 | `apps/server/src/core/turn/stream-hop.ts:45-135`：逐 chunk 累加 `acc.text` 并经 `createStreamResidueGuard()` 控制是否向前端推 `stream` delta；`acc.text` 保留完整原文 | 流式层保持只抑制不解析，解析挂载点在 `runToolLoop` 拿到 `hop` 结果之后 |
| 多跳工具循环 | `apps/server/src/core/turn/tool-loop.ts:125-461`：L132 调 `runStreamHop`，L149-227 捕获 `ProviderError`（现有 3 分支：maxTokens / 带图 4xx / 省电 404），L248 进工具执行，L346 `if (useNativeToolRole)` 原生回灌，L362 `else` 文本回灌 | 保住 10 套源码正则断言零放宽：`accept-turn-role` 要求 `useNativeToolRole` 只声明一次且精确匹配 `if (useNativeToolRole)` 与 `if (!useNativeToolRole)`；`accept-turn-utterance` 要求 `spoken.push(text.trim())` ≥ 2 次；`accept-reason-seg` 要求 `if (reasoning.trim()) {` ≥ 4 次 |
| 跨 turn 历史装配（已实测核验） | 经检查 `core/context.ts` 与 `core/repo.ts:1194, 1753`：`kind: 'tool_result'` 不参与 L1 对话历史重建，也绝不重建为 `role: 'tool'` 或 `assistant.tool_calls`；`tool_result` 落库体不含 `callId` | 合成 `recover_*` `callId` 仅活在单跳内存的 `outcomes` 中，绝不会在后续 turn 泄露给中转网关（并在验收里加回归断言守住） |
| 残渣检测与定稿 | `core/residue.ts:22-316`、`core/turn.ts:773-791, 947-974`：定稿处统一跑 `stripToolResidue(text)`，更新进程内 `residueStreakMap`，跨过 3 时仅打 `console.warn` | 既有 `accept-tool-residue.mjs`（34 项）使用 mock provider 验证默认不恢复、不重试、streak 到 3 触发 alert —— 默认关开关保住 34/34 零回归 |
| 全量 21 个工具 | `core/tools.ts`（6 个）、`core/filetools.ts`（13 个，含 `list_stickers`）、`core/websearch.ts`（2 个） | **L0 零费只读 9 个（本版唯一允许集合）**；L1 计费只读 3 个（本版禁）；L2 写删发消息 9 个（硬禁） |
| 审计读/写侧 | `core/audit.ts` 仅读 `data/audit/files.jsonl`；`files.ts:709-741` 与 `extaudit.ts:1-157` 各实现了「队列 + 单刷写者 + 10MB 轮转」；`api/routes/misc.ts:15-46` 暴露 `GET /api/audit` | 残渣审计走独立文件 `data/audit/residue.jsonl`，不污染 `files.jsonl` |
| Provider 扩展开关 | `ProviderRow.extra_json` → `ProviderConfig.extra`（`providers/index.ts:83-91`），`POST/PUT /api/providers` 透传 | 沿用 `extra.nativeToolRole === false` 惯例，不进入 `CONFIG.md` |

---

## 3. 方案设计

### 3.1 `core/residue.ts` 共用切点抽取 + `core/residue-recover.ts` 线性扫描解析器

#### 3.1.1 共用切点与安全前缀（`apps/server/src/core/residue.ts`）

从 `stripToolResidue` 抽出并导出两个内部共用纯函数，确保 `stripToolResidue` 与 `parseToolResidue` 100% 共用同一份代码区屏蔽与前缀裁切逻辑（零漂移）：

- `export function buildCodeMask(input: string): Uint8Array`（即现行 `codeMask`，豁免 ` ``` ` 围栏（含缩进围栏行 `line.trimStart().startsWith('```')`）与同行成对反引号；未闭合反引号与未闭合围栏行严格沿用现行口径）
- `export function splitResiduePrefix(input: string, markerAt: number): { safePrefix: string; keptPrefix: boolean; trailingToolName: string; toolNameStart: number }`
  - 从 `input.slice(0, markerAt)` 先剥尾部空白，再剥尾部裸工具名 `[A-Za-z_][A-Za-z0-9_]*$`（记录 `trailingToolName` 与它在原串中的起始下标 `toolNameStart`），再剥空白；
  - 末字符在 `SENT_END` 内 → `keptPrefix = true, safePrefix = stripped`；否则 `keptPrefix = false, safePrefix = ''`。
  - `stripToolResidue` 直接调用此函数，行为与现有 34 项断言逐字节一致。

#### 3.1.2 残渣解析纯模块（`apps/server/src/core/residue-recover.ts`）

```ts
/** 单 turn 内通过残渣恢复执行工具的硬上限 */
export const MAX_RECOVER_ROUNDS = 2;

/** 单跳允许解析的最大残渣工具调用数 */
export const MAX_RECOVER_CALLS_PER_HOP = 4;

/** 单个 string 参数允许的最大字符数 */
export const MAX_RECOVER_STRING_ARG_CHARS = 4096;

/** 首版唯一允许自动恢复的工具白名单：L0 纯只读、零外部费用（9 个） */
export const RECOVER_READONLY_ZERO_COST: ReadonlySet<string> = new Set([
  'memory_search',
  'memory_grep',
  'read_file',
  'stat',
  'list_dir',
  'list_stickers',
  'search_files',
  'grep_file',
  'read_attachment',
]);
```

#### 手写 O(N) 线性扫描算法 `parseToolResidue(input, allowedTools)`

全程**禁止使用嵌套量词正则**，严格使用 `indexOf` 游标单遍推进（时间复杂度严格 O(N)）：

1. **首切点探测**：若 `!input.includes('<')` 返回 `{ kind: 'none' }`；调用 `mask = buildCodeMask(input)` 与 `hit = findFirstMarker(input, mask)`，无命中返回 `{ kind: 'none' }`。
2. **确定解析起点与安全前缀**：
   - 调用 `splitResiduePrefix(input, hit.at)` 得到 `safePrefix`、`trailingToolName`、`toolNameStart`；
   - 若 `hit.marker === '<tool_call>'`：游标 `pos = hit.at`；
   - 否则若 `hit.marker === '<arg_key>'` 且 `trailingToolName` 非空：游标 `pos = toolNameStart`（无开标签的 GLM 主形态）；
   - 否则（如直接遇到孤立 `</tool_call>` / `</arg_key>` / `<arg_value>`）：返回 `{ kind: 'rejected', reason: 'malformed' }`。
3. **循环线性扫描连续调用块**（直到 `pos` 到达串尾，且最多扫描 `MAX_RECOVER_CALLS_PER_HOP` 块）：
   - 跳过空白字符（`[ \t\r\n]`）；若到达串尾则结束循环；
   - 若 `mask[pos] === 1`（意外进入代码区）：返回 `rejected ('malformed')`；
   - **分支 1：`<tool_call>` 开头（形态 B：`<tool_call>tool_name ... </tool_call>`）**：
     - `pos += '<tool_call>'.length`，跳过空白；
     - 线性读取标识符 `[A-Za-z_][A-Za-z0-9_]*` 作为 `name`（空或遇 `{` 等非标识符字符直接返回 `rejected ('malformed')`，不解析 JSON 变体）；
     - 调 `scanArgPairs(input, pos, mask)` 线性扫描零或多对 `<arg_key>...</arg_key><arg_value>...</arg_value>` 直到精确遇到 `</tool_call>`（详见下）。
   - **分支 2：非 `<tool_call>` 开头（形态 A：`tool_name<arg_key>...</arg_value></tool_call>`）**：
     - 线性读取标识符 `[A-Za-z_][A-Za-z0-9_]*` 作为 `name`（空则 `malformed`）；
     - 调 `scanArgPairs(input, pos, mask)` 要求**至少 1 对** `<arg_key>/<arg_value>` 并精确以 `</tool_call>` 闭合。
4. **`scanArgPairs(input, startPos, mask)` 严格闭合与防提前截断规则**：
   - 循环跳过空白，若当前位置精确匹配 `</tool_call>` 则前进并结束本块；
   - 否则必须精确匹配 `<arg_key>` → 用 `indexOf('</arg_key>', ...)` 找闭合（未找到 → `malformed`）→ 取出 `key`（去首尾空白，非空，且不得包含 `<` 或 `>`）；
   - **重复 key 硬拒**：若本块 `seenKeys.has(key)` → 立刻返回 `malformed`（小克 #1/#3）；
   - 跳过空白后必须精确匹配 `<arg_value>` → 用 `indexOf('</arg_value>', ...)` 找闭合（未找到 → `malformed`）→ 取出原始 `val`；
   - **参数值禁含残渣标签**：若 `val` 内包含 `RESIDUE_MARKERS` 中任一标记（如 `<arg_key>` / `<arg_value>` / `<tool_call>` / `</tool_call>` / `</arg_key>` / `</arg_value>`），立刻返回 `rejected ('malformed')`；
   - **内嵌闭合标签与协议边界**（回应小白 R4 B1）：
     - 若模型原始参数值中真实内嵌了闭合标签序列（例如 `search_files<arg_key>query</arg_key><arg_value>a </arg_value><arg_key>scope</arg_key><arg_value>extra</arg_value></arg_value></tool_call>`），扫描完提前闭合的伪参数后，外层真实闭合标签（多余的 `</arg_value>` 或 `</tool_call>`）必触发后续配对失败或尾部洁净检查失败，从而整跳 `rejected ('malformed')`；
     - 诚实边界：由于 GLM 残渣协议本身无转义机制，若恶意/偶发文本恰好不含外层多余闭合标签、在字节流上与合法双参数调用逐字节同构，则任何纯语法扫描器都无法区分；该边界由「仅允许 L0 零费只读工具白名单 + `allowedTools` 双闸 + 参数 Schema 校验」兜底（无写删与计费风险）。
5. **尾部洁净检查与块数上限**：
   - 循环结束后跳过尾部空白，若 `pos < input.length`（仍有非空白尾随正文或残缺标签）→ 返回 `rejected ('malformed')`；
   - 块数 `=== 0` 或 `> MAX_RECOVER_CALLS_PER_HOP` → 返回 `rejected ('malformed')`。
6. **白名单双闸校验**：
   - 逐条校验：`RECOVER_READONLY_ZERO_COST.has(c.name)` **且** `allowedTools.some((t) => t.name === c.name)`；
   - 任一条不通过 → 整跳返回 `{ kind: 'rejected', reason: 'disallowed_tool', rejectedTool: c.name }`。
7. **参数 Schema 严格校验与类型 Coercion**：
   - 对照目标 `ToolSchema.parameters`（`properties` + `required`）：
     - 拒未知键（不在 `properties` 中）；
     - 必填 `required` 全部存在；
     - `string`：长度 `<= MAX_RECOVER_STRING_ARG_CHARS`（4096），若有 `enum` 须命中；
     - `number` / `integer`：文本值须非空且匹配 `/^-?\d+(?:\.\d+)?$/`，转换后 `Number.isFinite`（`integer` 另须 `Number.isInteger`）；
     - `boolean`：仅认文本 `'true'` / `'false'`；
     - 任一条不通过 → 整跳返回 `{ kind: 'rejected', reason: 'invalid_args', detail }`。
8. **返回结果**：
   - 全部通过 → 返回 `{ kind: 'recovered', calls: ParsedToolCall[], cleanPrefix: safePrefix }`（`callId` 为 `recover_${hopIndex}_${idx}`）。
   - **拒恢复时绝不修改原 `text`**：由 `turn.ts` 原有 `stripToolResidue(text)` 统一裁切，确保拒绝路径的前缀与切净行为 100% 与既有逻辑一致。

---

### 3.2 `runToolLoop` 状态机与 400/422 降级顺位（`core/turn/tool-loop.ts` & `types.ts`）

#### 新增状态类型（`apps/server/src/core/turn/types.ts`）

```ts
export type ResidueRecoverReason =
  | 'disallowed_tool'
  | 'invalid_args'
  | 'malformed'
  | 'recover_limit'
  | 'tool_budget'
  | 'http_400_after_recover';

export interface ResidueRecoverTrace {
  attempts: number;
  executed: number;
  tools: { name: string; ok: boolean }[];
  outcome: 'ok' | 'rejected' | 'downgraded';
  reason?: ResidueRecoverReason;
  httpStatus?: number;
}
```

- `TurnLoopDeps` 新增：`residueRecover: boolean`（`providerRow.extra?.residueRecover === true`）。
- `TurnLoopState` 新增：`residueRecoverTrace: ResidueRecoverTrace | null`（初值 `null`）。

#### 单跳状态变量不变量（`runToolLoop` 内部）

- `let recoverRounds = 0;`（单 turn 恢复跳累计）
- `let lastHopWasRecovered = false;`（**上一跳**是否经由残渣恢复并文本回灌进入当前跳）
- `let hopIndex = 0;`
- **每跳开头显式复位**：`let hopWasRecovered = false;`（**绝不跨跳残留**，原生跳与恢复跳可安全交替：原生跳走 `useNativeToolRole`，恢复跳走文本回灌，互不干扰！）。

#### 状态流转图（v3，已修正 E1 顺位与删除「0 输出」门槛）

```mermaid
flowchart TD
    S["while (true) 每跳开头\nhopWasRecovered = false; hopIndex++"] --> H["try { await runStreamHop(...) }"]
    H -- 抛出异常 e --> E0{"顺位 0：controller.signal.aborted\n或 AbortError?"}
    E0 -- 是 --> EA["透传 throw e（外层记 aborted/TIMEOUT\n不自动重放，保留已执行工具痕迹）"]
    E0 -- 否 --> EM{"顺位 1：可识别 e.maxTokensLimit\n∧ !maxTokensDowngraded ∧ max_tokens > lim?"}
    EM -- 是 --> EMR["走原 maxTokensLimit 降档重试一次\n（保留 lastHopWasRecovered 状态）"]
    EM -- 否 --> E1{"顺位 2（E1）：lastHopWasRecovered\n∧ status ∈ {400, 422}？（无 0 输出限制）"}
    E1 -- 是 --> ED["绕过带图 4xx 与省电 404 重试！\n记 outcome='downgraded', reason='http_400_after_recover'\n保留本跳已吐 text 供 turn.ts 切净；lastHopWasRecovered=false; break"]
    E1 -- 否 --> E2["顺位 3~5：带图 4xx 去图重试 / 省电 404 回退 / throw e"]

    H -- 正常返回 text, toolCalls --> R0["lastHopWasRecovered = false"]
    R0 --> B{"四条件检查：\nresidueRecover ∧ native ∧ toolCalls=0 ∧ 有非代码残渣"}
    B -- 否 --> Z["按现有主流程（原生 toolCalls 走 useNativeToolRole 等）"]
    B -- 是 --> C1{"toolRound < allowRounds()?"}
    C1 -- 否 --> X1["记 rejected (tool_budget)\n不改 text，break → turn.ts stripToolResidue"]
    C1 -- 是 --> C2{"recoverRounds < MAX_RECOVER_ROUNDS?"}
    C2 -- 否 --> X2["记 rejected (recover_limit)\n不改 text，break → turn.ts stripToolResidue"]
    C2 -- 是 --> P["parseToolResidue(text, toolsForNative)"]
    P -- rejected --> X3["记 rejected (malformed/disallowed_tool/invalid_args)\n不改 text，break → turn.ts stripToolResidue"]
    P -- recovered --> EX["text = parsed.cleanPrefix\ntoolCalls = parsed.calls\nhopWasRecovered = true; recoverRounds++"]
    EX --> RUN["进入既有工具执行分发（L0 只读工具）\ntoolRound++, 落 tool_result, 记 toolEffects"]
    RUN --> FB["强制走文本回灌（assistant.content 非空）\nif (hopWasRecovered) pushTextFeedback()\nelse if (useNativeToolRole) 原生回灌 else pushTextFeedback()"]
    FB --> NEXT["lastHopWasRecovered = true\n更新 spoken/thoughtAll，清 text/reasoning → continue"]
```

#### 关键分支细节

1. **精确的 `catch (e)` 顺位与 E1 判据**（回应小白 R1 #1 / R2 B1 + 小克 R2 B1/B2）：
   - **顺位 0**：`controller.signal.aborted` / `AbortError` 优先透传；
   - **顺位 1**：明确识别到供应商报错 `e.maxTokensLimit`（如回灌大文件触发输出上限超限的合法 400）且尚未降档 → 走既有 `maxTokensLimit` 降档重试一次（且不清空 `lastHopWasRecovered`，若降档后再报普通 400/422 立即落入顺位 2 降级）；
   - **顺位 2（E1 降级）**：`lastHopWasRecovered && (errStatus === 400 || errStatus === 422)`，**不再要求「0 输出」**（删去 `!text && !reasoning && rawToolAcc.size === 0` 条件），直接抢在带图 4xx 去图重试之前短路：若本跳已吐出部分 `text`，原样留给外层 `turn.ts` 并入 `spoken` 并跑 `stripToolResidue` 切净，不重试、不连环恢复，立刻 `break`。
2. **保留 `accept-turn-role` 字面正则与非空 `assistant` 保护**（实测确认 `scripts/accept-turn-role.mjs:73` + 小克 R2 B3）：
   - 提取内部纯辅助 `pushTextFeedback()`，其推送的 `assistant` 消息严格写死 `content: text.trim() || '（我调用了工具，结果见下一条）'`（即使 `cleanPrefix` 为空串或纯空白也绝不发空 `assistant`，避免触发中转 400）；
   - 将回灌分支写成：
     ```ts
     if (hopWasRecovered) {
       pushTextFeedback();
     } else if (useNativeToolRole) {
       // 原生 role:'tool' 回灌（原代码不动）
     } else {
       pushTextFeedback();
     }
     ```
   - `if (useNativeToolRole)` 与预算耗尽处的 `if (!useNativeToolRole)` 均保持原字面量不变，`accept-turn-role` 13/13 零修改全绿。
3. **恢复执行中发生中断/超时/断线**（回应小白 #2）：
   - 工具执行阶段或下一跳流式阶段若触发 `controller.signal.aborted`（用户点停或单 turn 超时），直接按原路径透传至外层 `catch` 落 `aborted` / `error(TIMEOUT)`；
   - L0 工具本身零写副作用且零外部费用，已落库的 `tool_result` 与 `spoken` 保留现场，不自动重放。
4. **降级终态与统一可见提示**（回应小克 R1 #2/#5 & R3 非阻塞）：
   - 降级后 `status` 保持 `'done'`（不置 `'error'`，避免气泡露出重试按钮诱导用户整轮重放）；
   - **无论 `spoken` 是否有安全前缀**，只要 `residueRecoverTrace?.outcome === 'downgraded'`，`turn.ts` 均将可见人话写入 `turnMetaBody.trace`：`残渣恢复回灌被网关拒绝（HTTP ${httpStatus}），已切净留痕，未重试`（若 `outcome === 'noop_with_trace'` 则拼接在原工具痕迹后；若有安全前缀则前缀正常保留在 `body.text`，同时 `body.trace` 带上该提示，`body.tool_residue.recovered` 完整记录 `downgraded` 与原因）。

---

### 3.3 `body.tool_residue` 与 `residueStreakMap` 口径（`apps/server/src/core/turn.ts`）

- 只要本轮**出现过非代码区残渣**（无论最终 `residue.cut !== null` 还是 `residueRecoverTrace !== null`），即计 `residueHit = true`，推进进程内 `residueStreakMap`；只有整轮完全未吐残渣才将键 `delete` 归零。
- 告警与审计触发条件严格保持 `if (residueStreak === RESIDUE_ALERT_STREAK)`（**仅在跨过第 3 次那一响写一次**，第 4 次不再重复写 `residue_alert`；中间夹 1 条正常回复归零后，再次连吐 3 次才会写第 2 条）。
- 落库 `body.tool_residue`：
  - `residue.cut` 与 `residueRecoverTrace` 均为空 → `undefined`；
  - 恢复成功且末跳正文干净（`residue.cut === null` 且 `residueRecoverTrace.outcome === 'ok'`）：写 `{ streak, alert?, recovered }`（**不写 `marker`/`dropped`，也不禁用 `spoken_breaks`**）；
  - 其余命中场景按原有字段补充 `recovered`（若有）。

---

### 3.4 `core/audit.ts` 通用审计写入器与 `data/audit/residue.jsonl`

- **写侧工厂**：`createAuditWriter<T extends { ts: number; op: string }>(filename: string, opts?: { maxBytes?: number })`：
  - 动态基于 `dataDir()` 拼接 `path.join(dataDir(), 'audit', filename)`（支持测试隔离）；
  - 单进程内存队列 + 串行刷盘锁（并发 `append` 合并批刷、不丢行、不交错）+ 超 `maxBytes`（默认 10MB）按 `<stem>-YYYY-MM-DD-${Date.now()}.jsonl` 轮转 + 内部 `try/catch` 兜底；
  - 导出 `logResidueAudit(entry)` 与 `flushResidueAudit()`（供测试确定性等待刷盘）。
- **读侧扩展**：
  - `AuditQuery` 新增 `channel?: 'files' | 'residue'`（默认 `'files'`，严格白名单映射文件名）；
  - `GET /api/audit` 透传可选 `channel`（非法值返回 400 `INVALID_AUDIT_CHANNEL`）；默认不传与现行逐字节一致。

---

### 3.5 分批实施顺序与可砍线（不写工时）

按小克、小白建议，开工后分两批实施、每批一验收：

1. **批 1（独立无耦合，先落地）**：`core/audit.ts` 通用写入器 `createAuditWriter()` + `data/audit/residue.jsonl` 通道 + `turn.ts` 补齐 `residue_alert` 审计行 + `GET /api/audit?channel=residue` + 审计专项断言（含并发 20 行、轮转可查、第 4 次不重复写与归零重计）。
2. **批 2（残渣解析与恢复执行）**：`core/residue.ts` 共用切点 helper + `core/residue-recover.ts` O(N) 线性扫描解析器（仅 L0 9 个零费只读工具）+ `tool-loop.ts` 接线（强制非空文本回灌、400/422 抢在带图 4xx 之前短路降级）+ `accept-residue-recover.mjs` 完整验收 + 全量 142 套回归。

---

## 4. 迁移 / 回滚

- **数据库迁移**：无（schema 保持 v14）。
- **向后兼容**：默认关开关，所有未显式配置 `provider.extra.residueRecover: true` 的 provider 行为与 v1.9.4 一致；`GET /api/audit` 默认仍查 `files.jsonl`。
- **回滚**：单 provider 删去 `extra.residueRecover` 下一轮立即生效；代码级独立新文件可干净回退。

---

## 5. 验收标准（可执行断言，新增 `scripts/accept-residue-recover.mjs`）

登记进 `scripts/lib/suites.mjs`，首行 `import './lib/isolate.mjs'`，末尾汇总行 `残渣解析恢复：N/M 通过`，覆盖以下 **5 组（A~D 共 24 项可执行断言 + E 回归门禁）**：

### A. 线性扫描解析器与对抗样例（直接 import `residue-recover.ts`）
1. **GLM 主形态（无 `<tool_call>`）**：`memory_search<arg_key>query</arg_key><arg_value>PodChat</arg_value></tool_call>` → `recovered`，`cleanPrefix === ''`。
2. **合规句末前缀 + 多参数 Coercion**：`我先查一下。memory_search<arg_key>query</arg_key><arg_value>路由</arg_value><arg_key>limit</arg_key><arg_value>5</arg_value></tool_call>` → `cleanPrefix === '我先查一下。'`（且与 `stripToolResidue` 结果全等）、`args.limit === 5`（number）。
3. **带 `<tool_call>` 包装的 GLM 形态（含零参调用）**：`<tool_call>list_dir<arg_key>path</arg_key><arg_value>shared</arg_value></tool_call>` 与 `<tool_call>list_stickers</tool_call>` 均正确解析。
4. **代码区豁免（含对抗形态）**：标准围栏、**缩进代码围栏**（`  ``` `）、**未闭合围栏**、同行成对反引号内的残渣均返回 `kind: 'none'`。
5. **L1 计费工具与 L2 写删工具全部拒恢复**：抽验 L1（`web_search` / `web_fetch` / `view_image`）与 L2（`write_file` / `delete_file` / `empty_trash` / `send_file` / `memory_insert` / `memory_forget`）全部返回 `rejected (disallowed_tool)`。
6. **双闸权限校验**：`memory_search` 在 L0 白名单内，但 `allowedTools` 不含它时 → `rejected (disallowed_tool)`。
7. **参数 Schema 严格校验**：缺必填项 / 非法 number（`'abc'`、空串 `''`）/ 未知键 / 超过 4096 字符 string / 非法 enum → 全部 `rejected (invalid_args)`。
8. **对抗畸形输入与未支持形态**：缺 `</tool_call>`、缺 `</arg_value>`、**参数值内嵌闭合标签并带外层闭合（如 `search_files<arg_key>query</arg_key><arg_value>a </arg_value><arg_key>scope</arg_key><arg_value>extra</arg_value></arg_value></tool_call>`）**、**参数值内含 `RESIDUE_MARKERS` 开标签（如 `foo<arg_key>bar`）**、**同一调用内重复 `<arg_key>`**、**未支持的 `<tool_call>{"name":"stat","arguments":{"path":"self/a.md"}}</tool_call>`**、单跳超过 4 个调用 → 全部 `rejected (malformed)`（安全回退 `stripToolResidue` 切净）；超长 50KB 截断残渣解析耗时 `< 50ms`（证明无回溯爆炸）。
9. **单跳多调用含非法项**：`memory_search` + `write_file` → 整跳 `rejected (disallowed_tool)`。

### B. 端到端恢复闭环与哨兵取证（本地服务 + mock provider）
10. **默认关阴性对照**：未设 `extra.residueRecover` → 只请求 1 次、不执行工具、落库切净。
11. **开启开关 + 哨兵串真执行取证 + 非空 assistant 校验**（小克 R1 #3 / R2 B3）：提前写入记忆含唯一哨兵串 `SENTINEL_R2B_9527`；分别测带前缀与纯残渣（`cleanPrefix === ''`）两种场景：mock 第 1 跳吐残渣 `memory_search` 查 `SENTINEL_R2B_9527`，第 2 跳根据回灌正文作答 → 断言：① 第 2 跳请求体 `messages` 真实包含 `SENTINEL_R2B_9527`；② 第 2 跳请求体无 `role:'tool'` 与伪造 `tool_calls`、含 `【工具结果】`；③ **即使 `cleanPrefix === ''`，第 2 跳请求体 `messages` 中也不存在空 `content` 的 `assistant` 消息（必为非空占位句）**；④ 最终正文无残渣标记且 `body.tool_residue.recovered.outcome === 'ok'`。
12. **非 native 模式与已有原生 `toolCalls` 阴性对照**：`text-protocol` 模式或本跳已有原生 `tool_calls` 时不进残渣恢复分支。
13. **原生跳与恢复跳交替不串状态**（小克 #2）：第 1 跳原生 `tool_calls`（走 `role:'tool'`）→ 第 2 跳吐 L0 残渣（走文本回灌）→ 第 3 跳再次原生 `tool_calls`（仍正常走 `role:'tool'`，证明 `hopWasRecovered` 准确复位）。
14. **跨 turn 历史不泄露假 callId**（小克 #2）：第 1 turn 发生残渣恢复后，紧接着发第 2 turn，断言第 2 turn 发给 provider 的 `messages` 中不包含 `role:'tool'` 与 `recover_` 字样。
15. **L1/L2 端到端拒执行**：开启开关后 mock 吐 `write_file` 与 `web_search` → 均不执行、只请求 1 次、落库切净、`recovered.outcome === 'rejected'`、`reason === 'disallowed_tool'`。
16. **区分两个上限终因**（小克 #3）：
    - `recover_limit`：`maxToolRounds = 6`，mock 连吐 3 跳只读残渣 → 执行 2 次恢复后第 3 跳被拦停，`recovered.executed === 2`、`reason === 'recover_limit'`；
    - `tool_budget`：`maxToolRounds = 1`，第 1 跳正常工具用完预算，第 2 跳吐残渣 → 不再执行、`reason === 'tool_budget'`。
17. **恢复中触发用户中止（Abort）**（小白 #2 / 小克 #3）：第 1 跳残渣恢复后在第 2 跳流式阶段调用 `abortTurn(msgId)` → 落 `status === 'aborted'`、不自动重放、已执行工具的 `tool_result` 留痕在库。

### C. 中转畸形 400 / 422 降级与顺位断言（小白 R1 #1 / R2 B1 + 小克 R1 #3 / R2 B1/B2）
18. **无前缀恢复后 400 降级**：mock 第 1 跳纯残渣 `memory_search` 执行成功，第 2 跳返 HTTP 400 → 断言：总请求次数严格 `=== 2`（不发第 3 次）、`status === 'done'`、`turn_outcome === 'noop_with_trace'`、`body.trace` 含降级人话（`HTTP 400` / `未重试`）、`body.tool_residue.recovered.outcome === 'downgraded'`、`reason === 'http_400_after_recover'`、`httpStatus === 400`。
19. **带前缀恢复后 422 降级**：mock 第 1 跳带句末前缀 `我先查一下。` + 残渣，第 2 跳返 HTTP 422 → 断言：请求次数严格 `=== 2`、`status === 'done'`、`body.text === '我先查一下。'`（前缀保留、无残渣）、**`body.trace` 含降级可见人话（`HTTP 422` / `未重试`）**、`httpStatus === 422`。
20. **带图轮恢复后 400 不触发去图重试 + 部分输出遇 400 仍不重试 + `maxTokensLimit` 不被误杀**：
    - 20a（带图轮）：带图轮第 1 跳吐只读残渣恢复，第 2 跳返普通 HTTP 400 → 总请求次数严格 `=== 2`（不进带图去图重试）、`outcome === 'downgraded'`；
    - 20b（部分输出遇 400）：第 1 跳残渣恢复后，第 2 跳先吐半句正文再抛 HTTP 400 → 总请求次数严格 `=== 2`（不重试）、`outcome === 'downgraded'`、已吐部分正文保留且经 `stripToolResidue` 切净；
    - 20c（`maxTokensLimit` 合法 400）：第 1 跳残渣恢复后，第 2 跳抛带 `maxTokensLimit` 的 400 → 走一次 `maxTokensLimit` 降档重试（第 3 跳）；若第 3 跳再抛普通 400 → 立即降级不再发第 4 次！

### D. 通用审计写入器与 `residue.jsonl`（小白 #3 + 小克 #3）
21. **精确跨阈值触发与归零重计**：连发 4 轮残渣 → `flushResidueAudit()` 后 `GET /api/audit?channel=residue&op=residue_alert` 精确只有 **1 条**（`streak === 3`，第 4 次不重复写）；再发 1 轮正常回复归零，再连发 3 轮残渣 → 精确变为 **2 条**。
22. **恢复审计记录**：成功 / 拒执行 / 400 降级均写入 `residue_recover` 且字段完整。
23. **并发写入与轮转行数守恒**：并发 20 次 `append` 后 `flush()` 精确读回 20 行零丢行；用小 `maxBytes`（如 512B）触发轮转后，`queryAudit({ channel: 'residue' })` 可正常查询当前窗口，且**轮转归档文件行数 + 当前 `residue.jsonl` 行数 === 写入总行数（总行数守恒）**。
24. **通道隔离与安全边界**：`GET /api/audit`（默认 `files`）不含 `residue_*` 记录；非法 `channel=../files` 返回 400 `INVALID_AUDIT_CHANNEL`。

### E. 回归门禁
- 既有 `accept-tool-residue`（34/34）、`accept-turn-role`（13/13）、`accept-turn-split`（21/21）、`accept-audit`（28/28）全绿；
- 全量 142 套全绿 + `accept-count` 0 漂 + `check-promises` 0 新增违规 + 双端 `tsc` 0。

---

## 6. 待六月拍板

| # | 问题 | 评审共识 / 知鱼默认建议 | 不拍则按此执行 |
|---|---|---|---|
| 1 | 自动恢复白名单范围：仅 **L0（9 个零费只读）**，还是也含 L1（`web_search` / `web_fetch` / `view_image`）？ | **首版仅 L0（9 个零费只读）**（小白、小克、知鱼三方一致建议；L1 计费工具等稳定后另开） | 仅 L0 |
| 2 | 回灌后中转返 400/422 的终态：`status: 'done'`（保留安全前缀或 `noop_with_trace` + `body.trace` 写明降级人话）还是 `status: 'error'`？ | **`status: 'done'` + 可见人话留痕**（避免诱导用户点重试导致整轮重放；小克、知鱼一致） | `status: 'done'` + 可见留痕 |
| 3 | 开关默认值：仅认 `provider.extra.residueRecover === true`（默认关），还是按 `baseUrl` 域名白名单默认开？ | **仅认 `provider.extra.residueRecover === true`（默认关）**，不硬编码域名 | 默认关，显式开 |

---

## 7. 变更记录

- **v1（2026-12-13 17:20 · by 知鱼）**：初稿，覆盖残渣解析、21 工具三档分类、强制文本回灌、400 降级、审计写入器与 20 项断言。
- **v2（2026-12-13 17:36 · by 知鱼）**：按小克、小白首轮评审意见全面修订，同步 §0.1 / §1.2 / §2 / §3.1~3.5 / §5 / §6 / §7：
  1. （收 · 小白 #1）400/422 降级捕获提升到 `tool-loop.ts` `catch` 第 1 顺位（在 `maxTokensLimit` 与带图 4xx 重试之前），新增带图轮恢复后 400 不触发去图重试断言 #20；
  2. （收 · 小克 #1）解析器改为手写 O(N) 线性扫描器，拒绝重复 `<arg_key>` 与内嵌闭合标签导致的尾部残余，并与 `core/residue.ts` 共用 `buildCodeMask` / `splitResiduePrefix`；
  3. （收 · 小白 #4/#5 + 小克 #5）首版白名单收窄为仅 L0（9 个零费只读工具），排除 L1 计费工具；
  4. （收 · 小白 #2 + 小克 #2）补齐每跳显式复位 `hopWasRecovered`、恢复中 Abort 语义、降级终态 `status:'done'` + `trace` 可见人话，并实测核验 `context.ts` 不跨 turn 重建 `role:'tool'`（补断言 #13/#14/#17）；
  5. （收 · 小白 #3 + 小克 #3/#4）砍掉前端 UI 复选框，拆分批 1（审计写入器）与批 2（解析恢复）；验收扩至 24 组强断言（含哨兵串、422、区分 `recover_limit`/`tool_budget`、对抗样例、审计并发 20 行/轮转/第 4 次不重复写与归零重计）。
- **v3（2026-12-13 17:44 · by 知鱼）**：按小克、小白第 2 轮意见修正并同步 §0 / §0.1 / §3.2 / §5 / §7：
  1. （收 · 小白 B1 + 小克 B1）删去 E1 降级中的「0 输出」门槛；若本跳已吐部分正文再遇 400/422，保留部分正文经 `stripToolResidue` 切净后降级收束、零重试（补断言 #20b）；
  2. （收 · 小克 B2）重排 `catch` 顺位：`AbortError` → 可识别 `maxTokensLimit` 降档一次（不清空 `lastHopWasRecovered`）→ E1 降级（抢在带图 4xx 与省电 404 之前），防误杀合法 `max_tokens` 超限 400（补断言 #20c）；
  3. （收 · 小克 B3）写死 `pushTextFeedback()` 的 `assistant.content` 为 `text.trim() || '（我调用了工具，结果见下一条）'`，#11 补「`cleanPrefix === ''` 时第 2 跳请求体无空 `assistant`」断言；
  4. （收 · 小克 A3）#23 审计轮转补「归档文件行数 + 当前文件行数 === 写入总行数」守恒断言。
- **v4（2026-12-13 17:52 · by 知鱼）**：按小克、小白第 3 轮意见修订并同步 §0 / §0.1 / §1.2 / §3.1 / §3.2 / §5 / §7：
  1. （收 · 小白 B1 + 小克 B1）首版砍掉未在真机观测到的形态 C（`<tool_call>{json}</tool_call>`），仅保留 GLM `<arg_key>/<arg_value>` 的形态 A/B，彻底消除 `JSON.parse` 静默覆盖重复键风险；在 #8 中断言 JSON 形态被安全拒恢复（`malformed`）并由 `stripToolResidue` 切净；
  2. （收 · 小克非阻塞）统一降级可见提示：无论 `spoken` 是否有安全前缀，400/422 降级均在 `body.trace` 写入可见人话（同步更新 #19）。
- **v5（2026-12-13 17:56 · by 知鱼）**：按小白第 4 轮 B1 与小克非阻塞笔误修订并同步 §3.1.2 / §5 / §7：
  1. （收 · 小白 R4 B1）重写 §3.1.2 内嵌闭合标签规则：新增「`val` 内禁止出现任何 `RESIDUE_MARKERS` 标记」硬拒规则；精准界定真实内嵌多出外层 `</arg_value>`/`</tool_call>` 必被拒，并如实写明「无多余闭合标签的逐字节同构串」属无转义协议固有限制、由 L0 零费只读白名单兜底；#8 补齐两类对抗样例断言；
- **v5.1 定稿（2026-12-13 18:10 · by 知鱼）**：六月拍板通过全部三项（仅 L0 零费只读、`status:'done'` + 统一 `body.trace` 降级人话、默认关并在 `ProvidersTab` 加 1 个复选框开关 `extra.residueRecover` 且保留 `extra` 其他键），正式定稿进入开工。
