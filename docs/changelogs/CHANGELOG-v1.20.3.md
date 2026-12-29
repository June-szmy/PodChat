# CHANGELOG · v1.20.3

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传

---

## 一句话

**零 DB Schema 变更（维持 `v15`）、零新增 npm 依赖，路由（158 条）、设置声明（55 条）与工具基线（21 个）均保持不变；针对多跳工具循环失控复读事故，新建纯函数模块 `apps/server/src/core/loop-guard.ts` 落地正文重复+调工具熔断（`repeat_spoken_with_tools`）、连续 3 次同参工具熔断（`repeat_identical_tool_calls`）与终态重复正文去重（`dedup_final_text`）并透传 `body.loop_guard`；为 `StreamRequest` 新增 `toolChoice?: 'auto' | 'none' | 'omit'` 完成 4 家 Provider 精确协议映射，并以单跳瞬态标志 `nextHopNoTools` / `isForcedNoToolsHop` 实现收尾跳与空正文催答跳硬禁工具及入口防偷调硬闸；在 `openai-compat` 路径落地仅存内存的 `ChatMessage.reasoningContent` 同轮思考回传（单跳 4,096 字 / 整轮 12,000 字上限、`ctx.messages` 不可变 + 出站浅拷贝过滤、双单调粘滞 400/422 降级、上下文超长 400 禁降级、跨 Provider 零泄漏）；新增 `scripts/accept-tool-loop-guard.mjs` 24 项全绿并同步重生成 `CONFIG.md`（10/10）与 `SUITES.md`，全量并发回归 167/167 套 / 5191/5191 项全绿（450.4s，对账 0），`typecheck` 0 错，`build` 通过。**

---

## 六月原话 / 拍板记录

- 六月原话：「才注意到了小咪抽风了是什么问题？」「先修bug吧」「开工」
- 事故背景：小咪（`kimi-k3.2-flash-eco` / `open-design`）在评审群第 2 跳出 48 字结论 + `memory_insert` 后，第 3–24 跳因多跳回灌丢失思考上下文叠加 few-shot 复读，重复吐出 24 遍正文并连调 24 次随机工具（26 跳、`tokens_in=769,459`、`tokens_out=7,812`、`157.4s`）。
- 方案拍板：D1–D6 均按默认 A 落地。
- 施工单：[`docs/plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md`](../plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md)（v3）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md`](../reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md)（小白 `@GPT` / 小嘎 `@glm` / 小咪 `@kimi` 3 轮 3/3 全员「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. 多跳失控熔断与终态去重

- **独立纯函数守卫模块**：新建 `apps/server/src/core/loop-guard.ts`，收口正文归一化、同参工具签名、出站投影 `projectMessagesForHop` 以及 4 个正交 400/422 错误文本分类器。
- **工具执行前双规则拦断**：在 `apps/server/src/core/turn/tool-loop.ts` 工具执行前拦断两类失控形态：
  - `repeat_spoken_with_tools`：本跳正文归一化长度 `>= 24` 字且与紧邻上一段一致、同时仍发出工具调用时直接熔断（零副作用，不执行该跳工具）；
  - `repeat_identical_tool_calls`：连续 3 次完全同参工具调用时熔断，若本轮尚未产生正文则走单次 `toolChoice: 'none'` 收尾跳。
- **终态去重与切段对齐**：终态无工具跳若正文与紧邻上一段重复，执行去重留痕（`dedup_final_text`），保持 `spoken_breaks` / `tools_after_segment` 与前端 `splitByBreaks` 严格对齐；`core/types.ts`、`core/turn/types.ts`、`core/turn.ts`（1,495 行 <= 1,500）透传 `body.loop_guard`。

### 2. 收尾跳 & 空正文催答跳硬禁工具

- **4 家 Provider 精确协议映射**：`providers/types.ts` 的 `StreamRequest` 新增 `toolChoice?: 'auto' | 'none' | 'omit'`；`openai.ts` 精确映射 `none`/`omit`/`auto`，`anthropic.ts` 使用 `{ type: 'none' }` 与 `thinking` 共存，`gemini.ts` 映射为 `toolConfig.functionCallingConfig.mode = 'NONE'`，`ollama.ts` 在禁工具时省略 `tools`。
- **单跳瞬态禁工具与防偷调硬闸**：`tool-loop.ts` 采用单跳瞬态标志 `nextHopNoTools` / `isForcedNoToolsHop` 消除粘滞禁工具；在 400/422 降级重试期间全程保持 `isForcedNoToolsHop = true` 与工具入口防偷调硬闸（零执行直接收束）；同步修补 `budgetNoticeSent` 在 `useNativeToolRole` 路径下缺失前跳正文上下文的边界。

### 3. `openai-compat` 同轮思考回传

- **纯内存回传与双上限**：`ChatMessage` 新增内存可选字段 `reasoningContent`（不落库）；`stream-hop.ts` 单跳上限 `4_096` 字、`tool-loop.ts` 整轮累计总上限 `12_000` 字（不受落库 `REASONING_KEEP_CHARS = 2000` 截断）；`openai.ts:345` 原式保持零改动。
- **不可变上下文与双单调降级**：`ctx.messages` 严格只追加不改写原对象，400/422 异常降级通过 `projectMessagesForHop` 在出站浅拷贝副本上过滤 `reasoningContent`；双单调粘滞开关各自每轮至多翻转 1 次（单拒/同次双拒 1 次重试、分步双拒正反双序精确 2 次重试，耗尽原样抛错）；上下文超长 400 严禁降级；跨 Anthropic / Gemini / Ollama 严格零泄漏。

---

## 二、验收与实测

- **基线**：`v1.20.2` 为 **166 套 / 5167 项**。
- **新增套件**：`scripts/accept-tool-loop-guard.mjs` **24 项全绿**（`A(4)+B(4)+C(2)+D(7)+E(7)`）并登记至 `scripts/lib/suites.mjs`；同步重生成 `docs/reference/CONFIG.md`（**10/10**）与 `docs/reference/SUITES.md`；路由 158 条、设置声明 55 条、工具基线 21 个均保持不变。
- **全量回归与构建**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 全量并发回归：**167/167 套 / 5191/5191 项**全绿（450.4s，对账 0）。
- **本地 `dist` 实测**：
  - 本机线上服务 `http://127.0.0.1:2333` 已重打 `dist` 重启并跨命令验证 `v1.20.3 / schema v15 / locked=false`。
- **未验证范围（不写成已验）**：
  - 真实上游推理模型活体收敛率待线上对话复测；
  - 语义改写式复读超出字面/同参守卫范围，由预算+收尾禁工具兜底；
  - 非标代理返 HTTP 500 或 200 错帧不触发 400/422 降级（E7 阴性对照）。

---

## 三、升级与回退提示

- **零 Schema 升级（维持 v15）**：无 DDL、无数据库迁移、零新增 npm 依赖，老库直接启动即可。
- **回退边界**：`reasoningContent` 仅存单轮内存且不落库，`body.loop_guard` 为可选留痕字段，异常时可直接无损回退至 `v1.20.2`。
- **发布状态**：已完成便携包打包、SSH 签名与哈希验签（`backups\release\v1.20.3\`，zip 80,171,204 B / 3329 文件，sha256 `14f343e081d1bb90b93cea12b20192dbf65108c7a5623ce0ab856f85dd414669`，便携包验收 33/33）并上传 GitHub Release `v1.20.3`（只挂 zip）。
