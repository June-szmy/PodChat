# CHANGELOG · v1.22.4

> 发布日期：2026-12-30 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：代理抖动缓解优化（15s TCP Keep-Alive、请求级 CAS 代理池淘汰句柄、三家 SSE 四分类 + 流尾 EOF 宽容 + `200+text/html` 轻守卫、0 输出瞬断退避重试闭环）、`tool_result` 移出跨轮 L1 上下文与发送消息后自动回到底部

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖；针对代理半开 socket 抖动与长思考静默期断流，落地出站 15s TCP Keep-Alive（`TCP_KEEP_ALIVE_OPTS`，`ProxyAgent` 走 `proxyTls` + 合并 `requestTls` 避开 `undici@8.14.1` 顶层 `connect` 覆写坑）、请求级 CAS 代理池淘汰句柄（`WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入挂载 + `OutboundError`/`ProviderError` 只读不可枚举 `retireProxyPool`，仅 `cur.agent === capturedAgent` 优雅 `close()` 排空防风暴且绝不误杀并发流或新池）、三家 SSE 读流四分类（`classifyStreamReadError` 沿 `cause` 链分 `'abort'`/`'timeout'`/`'transport'`/`'other'`）+ 独立 `hasTextOrReasoning` 显式终态白名单流尾 EOF 宽容（`UND_ERR_BODY_TIMEOUT` 映射 `TIMEOUT (retryable: false)`，`200 + text/html` 断连标 `retryable: false` 且不换池）、以及 0 输出瞬断退避重试闭环（`NETWORK`/`PROXY_CONNECT_FAILED`/`STREAM` 且显式 `err.retryable === true` 且严格 0 输出按 `5s → 10s → 30s` 退避重试，单跳/整轮均封顶 `3` 次，支持 `AbortSignal` 零延迟打断，多跳第 2 跳瞬断原地重跑绝不重跑第 1 跳工具）；附带根治将 `'tool_result'` 补入 `L1_QUERY_EXCLUDED_KINDS` 移出跨轮 L1 上下文（不影响本轮内存多跳原生 `role: 'tool'` 回灌），并新增前端 `scrollToBottomSeq` 实现发送消息后自动回到底部（上翻历史不乱拉）；全量验收 **169 套 / 5,304 项**（净增 **+23 项**）全绿，本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过。**

---

## 六月原话 / 拍板记录

- **六月原话**：
  - 「待会把缓解代理抖动的优化也做一下：1. 0 输出瞬断自动重试 + 换新连接（最立竿见影）：现在 tool-loop.ts 对 NETWORK / PROXY_CONNECT_FAILED / STREAM 是 0 重试直接报错。可以加一条护栏：还没吐出任何正文/思考/工具调用（0 输出）时遇到这类瞬断，退避重试 1–2 次（如 1s → 2.5s），并顺手淘汰旧的 ProxyAgent 连接池，避免重连还撞上刚坏掉的半开 socket。2. 已收到终态 finishReason 的流尾 EOF 宽容（直接消灭刚才 #18 的冤案）：刚才 #18 其实 394 字已经全吐完了，只是等最后一个 EOF chunk 时代理断了一下，gemini.ts 没管之前是否已经收到 finishReason: STOP，直接 throw STREAM，把完整回复打上了红标。改为：如果已经收到明确的 STOP 且有输出，后续 EOF 读流异常只记告警、按正常完成收尾，不再把好回复判成 error。3. 给 ProxyAgent 加上 TCP Keep-Alive：outbound.ts 里 ProxyAgent / Pool 目前只设了 headersTimeout / bodyTimeout，可以加上 connect: { keepAlive: true, keepAliveInitialDelay: 15_000 }，降低长思考静默期被代理或 NAT 掐断的概率。4. 多跳工具后的单跳重试：现在如果第 1 跳调完工具、第 2 跳读流中途断了，用户点「重试」会重跑整轮；有需要的话后续也能支持只重跑失败的那一跳（已吐一半正文时则保留现状避免拼接重复）。」
- **评审与拍板（2026-12-30，群 `01MB3NZVPYKXZBR9G1Z25EZFNE`，小咪 / 小白 / 小嘎 3 轮评审收敛，`PLAN-20261230-proxy-resilience.md` + `REVIEW-20261230-proxy-resilience.md`）**：
  - **D1 拍板**：0 输出瞬断退避拉长为 **`[5_000, 10_000, 30_000]`（`5s → 10s → 30s`）**，单跳与整轮跨跳均封顶 **`3` 次**；
  - **D2 = 默认**：Gemini 流尾 EOF 宽容保守锁 `toolIdx === 0`，不冒险宽容工具跳；
  - **D3 = 默认**：15s TCP Keep-Alive 常量收口，不新增配置项；
  - **D4 = 默认**：方向 4（手动点击单跳重试 / 内存 `HopCheckpoint`）拆出 `v1.22.4`，待观察后再评估；
  - **附带拍板**：同步将 `'tool_result'` 移出跨轮 L1 上下文，并补上前端发送消息后自动回到底部。

---

## 一、逐项做法与边界

### 1. 出站 15s TCP Keep-Alive（`apps/server/src/core/outbound.ts`）

- 导出常量 `TCP_KEEP_ALIVE_OPTS = { keepAlive: true, keepAliveInitialDelay: 15_000 }`。
- 直连 `getDirectAgent` 与 `chainAgent` 经 `connect` 注入；代理 `getProxyAgent` 经 `proxyTls` + 合并后的 `requestTls` 注入，避开 `undici@8.14.1` `ProxyAgent` 构造器顶层 `connect` 被覆写的坑，且保留并不覆盖 `testHooks.proxyRequestTls`。

### 2. 请求级 CAS 代理池淘汰句柄（`apps/server/src/core/outbound.ts`、`apps/server/src/providers/types.ts`）

- 以 `WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入挂接响应对象，同时在 `OutboundError` / `ProviderError` 上通过只读、不可枚举属性挂接 `retireProxyPool`，并导出 `retireOutboundProxyForResponse` / `retireOutboundProxyForError` 双 helper。
- 淘汰逻辑严格做实例级 CAS 校验：仅当 `cur.agent === capturedAgent` 时从缓存摘除并优雅 `close()` 排空，绝不调用 `destroy()` 误杀同池其他并发活跃流、绝不误杀已重建的新池、且不清零 `proxyAgentStats`。

### 3. 三家 SSE 读流四分类 + 流尾 EOF 宽容 + `200+text/html` 轻守卫（`providers/types.ts`、`gemini.ts`、`openai.ts`、`anthropic.ts`）

- 新增共享纯函数 `classifyStreamReadError(err, signal)`，沿 `cause` 链精确归类为 `'abort'` / `'timeout'` / `'transport'` / `'other'` 四类；`UND_ERR_BODY_TIMEOUT` 明确映射为 `TIMEOUT (retryable: false)`，不再被误判为传输瞬断。
- 三家适配器统一独立出 `hasTextOrReasoning`（不含工具块）驱动流尾 EOF 宽容，并收紧显式正常终态白名单 + 无残帧守卫：
  - Gemini：`STOP && toolIdx === 0`；
  - OpenAI 兼容：`stop && toolAcc.size === 0`；
  - Anthropic 原生：仅 `end_turn` 或 `stop_sequence` 且 `blocks.size === 0`（严禁 `message_stop ||` 避免吞掉 `max_tokens` / `refusal` / `tool_use` 截断）。
- 读流前记录 `text/html` 响应头标记，遇到 `200 + text/html` 断连时标记 `retryable: false` 且不触发换池，避免对错误页盲目重试。

### 4. 0 输出瞬断退避重试闭环（`apps/server/src/core/turn/tool-loop.ts`、`apps/server/src/core/turn/types.ts`）

- 仅当错误码为 `NETWORK` / `PROXY_CONNECT_FAILED` / `STREAM`、显式 `err.retryable === true` 且本跳严格 0 输出（`isHopZeroOutput`，含 `providerBlocks.length === 0`）时触发退避重试。
- 退避梯度为 `[5_000, 10_000, 30_000]`（`5s → 10s → 30s`），单跳与整轮均封顶 `3` 次；退避等待挂接 `AbortSignal` 支持零延迟打断。
- 重试前一行调用 `err.retireProxyPool()` 换池，并复位 `nextHopNoTools` / `hopIndex` / 瞬态累加器（保留 `lastHopWasRecovered` 与 400/422 单调开关）。
- 多跳工具链路中第 2 跳 0 输出瞬断时原地重跑第 2 跳，绝不重跑第 1 跳已执行的工具。

### 5. `tool_result` 移出跨轮 L1 上下文（`apps/server/src/core/repo.ts`）

- `L1_QUERY_EXCLUDED_KINDS` 补入 `'tool_result'`，根治模型把历史 `read_file → 读了 ...` 工具留痕当作普通对话模仿发进正文并释放 L1 窗口空间。
- 仅作用于跨轮 L1 查询，不影响本轮内存多跳原生 `role: 'tool'` 回灌。

### 6. 发送消息后自动回到底部（`apps/web/src/lib/store.ts`、`apps/web/src/components/MessageList.tsx`）

- 新增 `scrollToBottomSeq` 状态信号，仅在用户主动发送消息时递增并恢复 `stickToBottom` 滚到底部；平时上翻历史查看旧回复时不会无故被拉回底部。

---

## 二、验收与实测

- **验收基线**：**169 套 / 5,304 项**全绿（较 `v1.22.3` 的 169 套 / 5,281 项净增 **+23 项**）：
  - `scripts/accept-outbound.mjs`：`27 → 31`（+4：`O-KA1`, `O-RT1~O-RT3`）；
  - `scripts/accept-provider-gemini.mjs`：`31 → 36`（+5：`G-EOF1~G-EOF5`）；
  - `scripts/accept-provider-anthropic.mjs`：`29 → 32`（+3：`A-EOF1~A-EOF3`）；
  - `scripts/accept-openai.mjs`：`22 → 25`（+3：`OA-EOF1~OA-EOF3`，`suites.mjs` 改为 `tsx: true`）；
  - `scripts/accept-tool-loop-guard.mjs`：`24 → 31`（+7：`R-01~R-07`，含真实 loopback `UND_ERR_BODY_TIMEOUT` 与 `200 + text/html` 断流反例）；
  - `scripts/accept-send-target.mjs`：`69 → 70`（+1：发送后自动回底源码契约）；
  - `scripts/accept-message-time.mjs`：同步更新为断言 `tool_result` 不再进入 L1 上下文；
  - `scripts/accept-proxy.mjs`：`#28` 放宽为校验 `出站收口` 项数 `>= 27`。
- **构建与复验**：
  - 本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过（`version=1.22.4`, `schema=16`）。
- **未手测与延后范围（如实登记）**：
  - 真实代理长思考静默期 15s Keep-Alive 长期观测与浏览器端发送后自动回底实机手感待日常使用观察；方向 4（多跳工具后的手动点击单跳重试 / 内存 `HopCheckpoint`）已拆出 `v1.22.4` 列入后续观察候选。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：已完成打包、签名、验签与便携包验收（33/33）并发布 GitHub Release `v1.22.4`（只挂 zip，`80,321,024 B` / `76.6 MB` / `3342 文件`，SHA256 `99a9cddcb482acb419fd7d09606c425e806cc408343afae7f50b6b809ce94939`）。
