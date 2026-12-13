# CHANGELOG v1.9.4（2026-12-13）

> 版本：**v1.9.4** / schema **v14（不变）**
> 上游方案：[`../plans/20261211/PLAN-20261211-remaining-roadmap.md`](../plans/20261211/PLAN-20261211-remaining-roadmap.md) §4 的 R2a（v3 定稿，12-12 群评审拆刀）
> 六月原话：「那先直接把r2a做了吧」
by 知鱼 · 生成于 2026-12-13 16:55

## 1. 一句话

R2a 纯结构重构与流式性能优化：**把 `core/turn.ts`（2431 行）拆出单跳流式消费、多跳工具循环与共享类型三个子模块**（主文件瘦身至 1432 行），并把流式逐 chunk 的 `stripToolResidue(text)` 全量扫描（O(N²)）**收口为增量状态机 `createStreamResidueGuard()`（O(N)）**。没有新界面、没有 schema 变更、没有外部协议或接口字段变化。

## 2. 逐项（病灶 → 改法 → 边界）

### 2.1 `core/turn.ts` 抽离「流式循环 / 工具回灌」两段

- **病灶**：`apps/server/src/core/turn.ts` 单文件达 2431 行，单跳流式消费、多跳工具执行与回灌（原生 `role:'tool'` 与文本回灌两分支）、预算耗尽提示、空正文催一次、围栏与渲染辅助全部堆在 `runTurn()` 同一个函数里；后续 R2b（残渣解析回 `tool_calls`）和 R3（出站 `fetch` 收口）都要动它，改动冲突面过大。
- **改法**：新建 `apps/server/src/core/turn/` 目录，按职责拆出 3 个模块：
  - `core/turn/types.ts`（185 行）：共享类型（`TurnOutcome` / `TurnOptions` / `TurnResult` / `ParsedToolCall` / `ToolOutcome` / `TurnLoopDeps` / `TurnLoopState` 等）与常量（`REASONING_KEEP_CHARS` / `TRUNCATED_FINISH`）。
  - `core/turn/stream-hop.ts`（191 行）：单跳流式请求 `runStreamHop()`、`addUsage()` 与增量残渣守卫接线。
  - `core/turn/tool-loop.ts`（692 行）：多跳工具循环 `runToolLoop()`（含三类流式自愈重试、工具执行与双路回灌、预算耗尽、空正文自愈，通过 `finally` 完整回写 `TurnLoopState`）及围栏/渲染函数（`startsWithPass` / `wrapUntrusted` / `wrapShared` / `wrapExtra` 等）。
  - `core/turn.ts`（2431 → 1432 行）：保留上下文装配、超时/中断生命周期、落库与对外 re-export（旧调用方 import 路径不变）。
- **源码正则套件兼容**：在 `scripts/lib/source.mjs` 新增 `turnSource()`（按「先 `turn.ts` 后 `core/turn/*.ts`」拼接源码），10 套按源码读 `turn.ts` 的验收脚本迁至 `turnSource()`，原有正则未做放宽。
- **边界**：纯结构搬移，不改任何协议、API 字段、错误码或数据库 schema（v14）；`turnStart` 与 `useNativeToolRole` 已在 v1.9.3 处理完毕，本轮保持原状。

### 2.2 `stripToolResidue` 流式 O(N²) 收口

- **病灶**：流式循环里每收到一个 `chunk.delta`，都会对不断变长的全量 `text` 调用一次 `stripToolResidue(text)`（内部构造全串 `codeMask` + 扫 6 个 marker），整体复杂度为 O(N²)。
- **改法**：
  - `apps/server/src/core/residue.ts` 新增导出 `createStreamResidueGuard()`（接口 `{ feed(delta), hit, reset }`）：单跳内按字符流维护代码围栏（` ``` `）、同行成对反引号及尾部短窗（最大 marker 长度 12），命中残渣 marker 后立即置位 `hit = true` 熔断后续扫描；同行未闭合反引号在换行处按 `codeMask` 口径补判命中。
  - `core/turn/stream-hop.ts` 每跳创建独立 `residueGuard`，以 `residueGuard.feed(chunk.delta)` 决定是否向前端推 `stream` delta，不再每 chunk 调用 `stripToolResidue(text)`。
  - 落库前定稿处（`core/turn.ts`）仍统一跑一次 `stripToolResidue(text)` 决定 `body.text`、`body.tool_residue` 与 `spoken_breaks` 抑制。
- **边界**：不解析残渣回 `tool_calls`（留给 R2b，需先 DESIGN + 评审）；跨跳各自独立创建守卫实例，互不串跳。

### 2.3 配置真源表同步

- `turn.ts` 瘦身后 `PODCHAT_DEBUG_TIMING` 读取点从第 88 行移至第 71 行，已重跑 `gen-config-doc.mjs --write` 同步 `docs/reference/CONFIG.md`（`accept-config-doc` 10/10 通过）。

## 3. 验收数字

- 全量：**141 套 / 4607 项全绿**，对账 0，`check-promises` 0 新增违规，`check-closeout` 14/14 通过。
- 新增：`accept-turn-split.mjs`（21 项，登记进 `scripts/lib/suites.mjs`）—— 目录结构与瘦身边界 8 项 + 流式残渣守卫接线 3 项 + `createStreamResidueGuard` 行为边界与 100KB O(N) 性能护栏 10 项（实测 16ms）。
- 关键回归：10 套迁至 `turnSource()` 的老套件（`accept-turn-role` 13 / `accept-turn-utterance` 22 / `accept-reason-seg` 22 / `accept-tool-budget` 56 / `accept-truncation` 30 / `accept-toolcopy` 25 / `accept-vision-context` 88 / `accept-dbatch` / `accept-fts-maintenance` / `accept-orphans` 48）与 `accept-tool-residue`（34/34）全部通过。
- 类型、构建与运行态：双端 `npm run typecheck` 0 错；`npm run build` 成功；`2333` 上重启 `dist/server.js` 并解锁，`/api/health` 报 `version: 1.9.4 / schema: 14`；便携包验收 `accept-portable` 33/33 通过。

## 4. 升级提示

- **外部接口与数据库**：无字段变化、schema 仍为 v14，老库直接打开。
- **开发路径**：单跳流式代码位于 `apps/server/src/core/turn/stream-hop.ts`，多跳工具循环与围栏函数位于 `apps/server/src/core/turn/tool-loop.ts`，共享类型位于 `apps/server/src/core/turn/types.ts`；`apps/server/src/core/turn.ts` 保留所有原有导出，外部调用方无需改 import。
