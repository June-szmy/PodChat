# v0.14.10 —— 工具预算可配 + 读长文档读得完

> 日期：2026-11-22 20:10 · by 知理
> 影响面：**无 schema 变更**（settings 增三个键）；`DESIGN v0.14.9 → v0.14.10`；验收 47 套 → **48 套**（新增 `accept-tool-budget` 34 项）。
> 六月原话：「一次 read_file 只能读 200 行，那显然读长文档的效率低下」「我看调用 2 次工具就会结束一轮」「优先考虑实用性，实在担心成本过高可以在设置里做低成本开关」

## 1. 为什么改（实测出来的，不是推的）

让 podchat 里的千问 agent 自己评审 §29.13 设计稿（447 行 / 29KB），用了**四轮**才把文件读完：

| 轮 | 发生了什么 |
|---|---|
| 1 | `list_dir("extra")` + `list_dir(.../design/spec)` 两轮探索后**只回了一句「开始读正文」**就收尾 |
| 2 | 读 1–200、201–400 两段 → 落成 `noop_with_trace`（调了工具没写字） |
| 3 | 她说「前 400 行的正文已经不在上下文里了」——**跨轮工具结果不累积** |
| 4 | 一轮里读完三段（1–200 / 201–400 / 401–447）才写出评审 |

对着代码看，卡住的是**三层闸**，任何一层都够呛：

| 闸 | v0.14 的值 | 代码 |
|---|---|---|
| 单次 `read_file` 输出 | 默认 200 行 / 8KB | `files.ts` 的 `READ_DEFAULT_LINES/BYTES` |
| 每 turn 读累计 | 64KB | `TURN_READ_BUDGET` |
| 工具轮数 | **2 轮** | `turn.ts` 的 `opts.maxToolRounds ?? 2` |

29KB 的规格：8KB 要 4 次、64KB 只够两次、2 轮根本不给第三次 —— 三个闸一起把「读完整份再评」这条路堵死了。

## 2. 改了什么

| 位置 | 改动 |
|---|---|
| `core/budgets.ts`（新） | 三个数的默认值 / 省钱预设 / 范围、`readToolBudget` / `writeToolBudget`、纯函数 `roundsWithBonus` / `worstCaseRounds` |
| `core/files.ts` | 默认改成**读到字节预算为止**（`limit:0` = 读到底）；单文件可读 4MB → **16MiB**；`TurnBudget` 改成构造时传预算 |
| `core/filetools.ts` | `read_file` 描述改成「整份读完就 `limit: 0`」；返回里写「还剩 N 行（用 offset=X 或 limit:0）」 |
| `core/turn.ts` | 轮数现读设置；**截断补偿**：这一轮有 `truncated` → 多给 2 轮（硬顶 8） |
| `core/orchestrator.ts` | `estimateMaxCalls` 的上界改用 `worstCaseRounds`（基础 + 补偿） |
| `api/routes.ts` | `GET/PUT /api/limits` 带 `budget` / `budgetDefaults` / `budgetFrugal` / `budgetRanges` / `toolRoundHardMax` / `truncationBonusRounds` |
| `Settings.tsx` | 设置 → Agent 加「工具预算」卡：三个输入 + **省钱模式** + 恢复默认 |

口径：

- **默认按实用给足**：单次 64KB（≈2 万汉字）/ 每轮 128KB / 4 轮。省钱模式 = 8KB / 64KB / 2 轮（v0.14 的行为）。
- **`limit: 0` 不等于无限**：仍受单次字节预算约束，超出照样 `truncated` + `nextOffset`。
- **16MiB 是「能读」，不是「一次进上下文」**：大文件靠 `search_files` + 片段读，整份塞进 prompt 物理上做不到。
- **截断补偿只在有截断时给**：普通问答不多花那两轮的钱。
- **成本面板上界跟着变**：`estCallsUpper` 用「基础 + 补偿」，否则又是 v0.10.1 那个低估的坑。

## 3. 顺手修的 bug

`readFileOp` 的字节兜底写反了：原文是「超过 256KB 就一路缩到 **8KB**」（循环条件是 `> READ_DEFAULT_BYTES`）。
现在改成**按行累计到预算**，一行一行装，装不下就停在上一行（超长单行才截断那一行）。

## 4. 验收：`accept-tool-budget.mjs`（34 项，全绿）

- 纯函数：默认值 / 省钱预设 / `4+截断=6` / 封顶 8 / `worstCaseRounds`
- 读行为：500 行文档**一次读完**；8KB 预算时按行截断且 `nextOffset` 正确；`limit:0` 仍受预算；显式 `limit` 按行；超长单行不返回空；**5MB 文件能读**
- 设置：GET 带全量元数据；PUT 单项生效；4096B / 9 轮 / 1KB 一律 400；空 body 400；省钱 / 默认两个预设；**重启后还在**
- 接线：`turn.ts` 走 `allowRounds()`、不再写死 2 轮；`orchestrator` 用 `worstCaseRounds`；设置页真调了 `api.setBudget`；工具描述教了 `limit:0`

## 5. 边界（写清楚，别当成已验）

- **跨轮工具结果不累积**：L1 只带最近几条消息，上一轮读到的正文下一轮就没了。长文档要么一轮读完，要么边读边把要点写进 `self/`。
- **单轮上下文有物理上限**：装配预算 48k token + 工具结果。128KB 中文 ≈ 4 万 token，再大就要靠分片。
- **16MiB 只验了「5MB 能读」**：没造 16MB 文件跑（写盘慢），常量与上限逻辑分开验的。
- 轮数放宽后**单轮成本上界变大**，成本面板的数字会跟着变——这是有意的，别当成回归。
