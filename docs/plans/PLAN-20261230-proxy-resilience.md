# PLAN：代理抖动缓解优化（v1.22.4）
> 基线：v1.22.3 / schema v16 / 169 套 5,281 项全绿
> 状态：已定稿 · 施工中（六月 2026-12-30 23:02 拍板开工：D1 拉长为 `5s → 10s → 30s` 3 次 + 附带根治 `tool_result` 移出 L1；D2/D3/D4 按默认）
> 六月原话：「待会把缓解代理抖动的优化也做一下：1. 0 输出瞬断自动重试 + 换新连接（最立竿见影）：现在 tool-loop.ts 对 NETWORK / PROXY_CONNECT_FAILED / STREAM 是 0 重试直接报错。可以加一条护栏：还没吐出任何正文/思考/工具调用（0 输出）时遇到这类瞬断，退避重试 1–2 次（如 1s → 2.5s），并顺手淘汰旧的 ProxyAgent 连接池，避免重连还撞上刚坏掉的半开 socket。2. 已收到终态 finishReason 的流尾 EOF 宽容（直接消灭刚才 #18 的冤案）：刚才 #18 其实 394 字已经全吐完了，只是等最后一个 EOF chunk 时代理断了一下，gemini.ts 没管之前是否已经收到 finishReason: STOP，直接 throw STREAM，把完整回复打上了红标。改为：如果已经收到明确的 STOP 且有输出，后续 EOF 读流异常只记告警、按正常完成收尾，不再把好回复判成 error。3. 给 ProxyAgent 加上 TCP Keep-Alive：outbound.ts 里 ProxyAgent / Pool 目前只设了 headersTimeout / bodyTimeout，可以加上 connect: { keepAlive: true, keepAliveInitialDelay: 15_000 }，降低长思考静默期被代理或 NAT 掐断的概率。4. 多跳工具后的单跳重试：现在如果第 1 跳调完工具、第 2 跳读流中途断了，用户点「重试」会重跑整轮；有需要的话后续也能支持只重跑失败的那一跳（已吐一半正文时则保留现状避免拼接重复）。」
> by 知鱼 · 生成于 2026-12-30 22:32 · 定稿于 2026-12-30 22:50（v3.1）

## 0. 本轮要解决的 3 件事（+ 1 项延后评估）

1. **0 输出瞬断自动重试 + 请求级 CAS 定向淘汰旧 ProxyAgent 连接池**：单跳尚未产出任何正文/思考/工具调用/厂商不透明块时，命中显式标记 `retryable === true` 的网络/代理/读流瞬断，则通过请求级 CAS 池实例句柄精确淘汰命中的旧代理池并退避重试（单跳最多 3 次 `5_000ms → 10_000ms → 30_000ms`，整轮跨跳封顶 3 次），避免半开 socket 导致首帧即红标（详见 §2.1）。
2. **已收到终态 `finishReason` 的流尾 EOF 宽容**：横向覆盖 Gemini、OpenAI 兼容、Anthropic 原生三家 SSE 适配器，统一仅在产出非空正文或思考（`hasTextOrReasoning`）、明确收到正常终态白名单（不含截断/拒答/工具调用）、无残帧无未完工具块的前提下，流尾等 EOF 时代理断连按正常完成收尾并记诊断告警（详见 §2.2）。
3. **出站连接池开启 TCP Keep-Alive（15s）**：为直连 `Agent`、代理 `ProxyAgent`（经由 `proxyTls`/`requestTls` 避开 `undici@8.14.1` 顶层 `connect` 覆盖坑）及 `chainAgent` 统一启用 15s TCP Keep-Alive，降低长思考静默期被代理或 NAT 掐断的概率（详见 §2.3）。
4. **（附带根治 · 已拍板）将 `tool_result` 移出 L1 上下文**：`apps/server/src/core/repo.ts:43` 的 `L1_QUERY_EXCLUDED_KINDS` 漏排了 `tool_result`，导致 `read_file → 读了 ...` 等工具留痕以普通聊天身份灌入 L1 上下文被 GLM 模仿复读并占掉一半窗口；本版将其补入 `L1_QUERY_EXCLUDED_KINDS`（不影响本轮内存多跳 `role: 'tool'` 回灌），并更新 `scripts/accept-message-time.mjs` 断言验证 `tool_result` 不进 L1。
5. **（延后评估 · D4）多跳工具后的「手动点击单跳重试」**：方向 1 已覆盖第 2 跳 0 输出瞬断原地自动重跑；手动点击按钮重跑失败单跳需跨后端编排与前端引入内存 `HopCheckpoint`，已拍板拆出 `v1.22.4` 观察后再独立评估（详见 §2.4）。

## 1. 现象与根因（精确到 file:line）

### 1.1 病灶一：0 输出瞬断 0 重试且复用到坏掉的半开连接池

- **无自动重试出口**：`apps/server/src/core/turn/tool-loop.ts:290-527` 的 `runStreamHop` `catch (e)` 链只处理了 `maxTokensLimit`（`:321-339`）、残渣恢复 400/422 降级（`:345-353`）、Gemini `functionResponse.parts` 400 降级（`:355-374`）、`video_inline` 413/400 降级（`:376-409`）、通用 400/422 协议降级（`:411-440`）、带图 4xx 去图重试（`:441-477`）、省电档 404 回退（`:478-489`）与 Gemini `file_uri` 403/404 重传（`:491-525`）。当代理或链路在首字节前瞬断，适配器抛出 `NETWORK` / `PROXY_CONNECT_FAILED` / `STREAM` 时，代码直接穿透至 `:526` `throw e;`，单跳 0 输出即直接判错。
- **连接池缺少按请求实例精确淘汰的句柄**：`apps/server/src/core/outbound.ts:1108` 的 `proxyAgents` 按 `proxyUrl` 缓存 `ProxyAgent`（LRU 16），`getProxyAgent(proxyUrl)`（`:1167-1212`）与 `retireDispatcher(d)`（`:1113-1121`）均为模块私有，对外仅导出全量清空函数 `resetOutboundProxyAgents()`（`:1218-1225`，会清掉全部代理并归零 `proxyAgentStats.created / evicted`）。当某条代理链路出现半开 socket 抖动时，调用方无法只优雅排空本次请求实际命中的那一个 `ProxyAgent` 实例，即便重试也会再次复用到刚坏掉的旧连接池；而若由上层靠配置 URL 重新路由反推，又存在自定义 `baseUrl`/重定向路由漂移与跨请求误杀新建池的风险。
- **错误对象 `retryable` 口径不统一**：
  - `outbound.ts:747-760` 与 `:1682-1688` 已精确区分代理 HTTP 407 认证失败（`PROXY_CONNECT_FAILED`, `retryable: false`）与普通代理/网络瞬断（`retryable: true`），三家适配器在 `outboundFetch` 失败时已将 `e.retryable` 透传到 `ProviderError`（`gemini.ts:808`、`openai.ts:225`、`anthropic.ts:379`）；
  - 但三家适配器在读流失败时抛出的 `ProviderError('STREAM', ...)`（`gemini.ts:884`、`openai.ts:292`、`anthropic.ts:447`）均未区分底层错误类型、也未传 `retryable`（`err.retryable === undefined`）；经本地 `undici@8.14.1` 实测，真实 `bodyTimeout`（`TypeError: terminated` + `cause: BodyTimeoutError / UND_ERR_BODY_TIMEOUT`）与真实 `socket.destroy()`（`TypeError: terminated` + `cause: SocketError / UND_ERR_SOCKET`）外层同样是 `TypeError('terminated')` 且均非 `AbortError`，若不遍历 `cause` 链分类，会把响应体超时误当传输瞬断；且 `ProviderError`（`apps/server/src/providers/types.ts:280-303`）与 `tool-loop.ts:299` 的局部错误类型断言目前均未声明 `retireProxyPool`，`tool-loop.ts:299` 也未声明 `retryable?: boolean`。

### 1.2 病灶二：三家 SSE 适配器在收到终态 `finishReason` 后等 EOF 断连误判 `STREAM`

- **真实现场**：live 测试 `#18` 中模型已完整输出 394 字并收到 `finishReason: "STOP"`，但在下一次 `reader.read()` 等待流尾 EOF chunk 时代理断连，结果整条完整回复被打成 `error` 红标。
- **三家共性根因与现有 `hasOutput` 口径差异**：
  1. **Gemini 原生**（`apps/server/src/providers/gemini.ts`）：`:839` 将 `finishReason` 预初始化为 `'stop'`，但未区分「默认值」与「上游真实下发的原始 `candidate.finishReason`」；`:1000-1005` 收到 `candidate.finishReason` 后只做 `mapFinishReason` 赋值，循环继续执行 `:880` `await reader.read()` 等 EOF；一旦此时断连，`:881-885` 在排除 `AbortError` 后于 `:884` 无条件 `throw new ProviderError('STREAM', ...)`，跳过 `:1015-1022` 的 `takeBuffered()` / `usage` / `debug` / `done` 收尾。此外，现有 `hasOutput`（`:841`）不仅在 `:974`（思考）与 `:977`（正文）置 `true`，也在 `:987`（`part.functionCall`）置 `true`（服务于 `:915` 流内 `json.error` 判据）。
  2. **OpenAI 兼容**（`apps/server/src/providers/openai.ts`）：`:247` 同样将 `finishReason` 预初始化为 `'stop'` 且尚无正文/思考产出标志；`:406-411` 因开启 `stream_options: { include_usage: true }`（`:186`）特意在收到 `choice.finish_reason` 后不早退以等待尾部的 usage / `[DONE]` / EOF 帧；若该等待窗口内代理断连，`:289-293` 在 `:292` 无条件抛 `STREAM`。
  3. **Anthropic 原生**（`apps/server/src/providers/anthropic.ts`）：`:400` 将 `finishReason` 预初始化为 `'stop'`；`:628-630` 在 `message_delta` 记录 `d.stop_reason`，`:659-662` 收到 `message_stop` 后仅 `continue` 继续读流直到 EOF；若尾包之后等 EOF 断连，`:444-448` 在 `:447` 无条件抛 `STREAM`。注意 Anthropic 在 `max_tokens` / `refusal` / `tool_use` 之后同样会下发 `message_stop`，因此绝不能把 `message_stop` 当作正常完成的充分条件。此外，现有 `hasOutput`（`:407`）除 `:512`/`520`/`557`/`563`（正文/思考）外，也在 `:535`（`tool_use` 开始）与 `:571`（`input_json_delta`）置 `true`（服务于 `:650` 流内 `error` 判据）。
- **对照排除**：`apps/server/src/providers/ollama.ts:196-201` 在收到 `json.done` 时当场置 `completed = true`、yield `usage`/`done` 并 `return`，不再调用 `reader.read()`，不受此问题影响。

### 1.3 病灶三：出站连接池未配置短周期 TCP Keep-Alive，且 `undici` `ProxyAgent` 存在顶层 `connect` 覆盖坑

- **默认 60s 过长**：`apps/server/src/core/outbound.ts` 在三处构造连接池——直连 `getDirectAgent()`（`:1151-1162`）、代理 `getProxyAgent()`（`:1180-1196`）与重定向/强公网 `chainAgent`（`:1644-1660`）——均只设置了 `headersTimeout` / `bodyTimeout`，未设置 `keepAliveInitialDelay`。底层 `undici@8.14.1` 的 `buildConnector`（`node_modules/undici/lib/core/connect.js:141-143`）默认 `keepAliveInitialDelay` 为 60 秒；在推理模型长思考静默期，30~60s 空闲超时的代理/NAT 会在首个 Keep-Alive 探测包发出前静默掐断 TCP 连接。
- **`undici@8.14.1` `ProxyAgent` 实测陷阱**：`node_modules/undici/lib/dispatcher/proxy-agent.js:207-208` 在 `ProxyAgent` 构造器内直接以内部代理建连函数硬覆盖顶层 `opts.connect`。因此若像普通 `Agent` 一样往 `new ProxyAgent({ connect: { keepAlive: true, keepAliveInitialDelay: 15_000 } })` 传顶层 `connect`，该配置会被静默丢弃、完全不生效。实际生效入口是 `proxyTls`（同时驱动 HTTPS CONNECT 外层代理连接 `proxy-agent.js:150-151` 与 `proxyTunnel: false` 下 HTTP 前向代理 `connectHTTP1` `proxy-agent.js:187-188`）与 `requestTls`（隧道内目标连接）；且 `outbound.ts:1193-1195` 已有 `testHooks?.proxyRequestTls`，若直接覆盖会破坏 `scripts/accept-outbound.mjs` 的自签证书代理测试。

## 2. 方案（改哪里、怎么改、边界、不动什么）

> 本节为所有常量、阈值、枚举、函数签名与边界条件的**唯一事实源**；其他章节仅引用本节短标题。

### 2.1 0 输出瞬断自动重试 + 请求级 CAS 定向淘汰旧 ProxyAgent 连接池

#### A. `apps/server/src/core/outbound.ts` 与 `apps/server/src/providers/types.ts`：请求级 CAS 池实例句柄回调

- **新增导出类型**（`apps/server/src/core/outbound.ts`）：
  ```ts
  export type ProxyPoolRetireResult = {
    retired: boolean;
    reason: 'retired' | 'already_retired' | 'direct';
  };
  export type ProxyPoolRetireFn = () => ProxyPoolRetireResult;
  ```
- **CAS 闭包构造器**（`apps/server/src/core/outbound.ts` 模块内部）：
  - 当 `outboundFetchInternal`（`:1633-1634`）走代理路由拿到 `const proxyAgent = getProxyAgent(currentRoute.proxyUrl);` 时，构造一个闭合捕获 `(proxyUrl: currentRoute.proxyUrl, capturedAgent: proxyAgent)` 的 `retireProxyPool: ProxyPoolRetireFn`：
    ```ts
    function makeProxyPoolRetireFn(proxyUrl: string, capturedAgent: ProxyAgent): ProxyPoolRetireFn {
      return () => {
        const cur = proxyAgents.get(proxyUrl);
        if (!cur || cur.agent !== capturedAgent) {
          return { retired: false, reason: 'already_retired' };
        }
        proxyAgents.delete(proxyUrl);
        retireDispatcher(cur.agent); // 仅调优雅 close()，绝不调 destroy()；不清零 proxyAgentStats.created / evicted
        return { retired: true, reason: 'retired' };
      };
    }
    ```
  - **并发防风暴与零误杀语义**：
    - 同一旧池 A 上并发 2 条流同时失败调用句柄：第 1 次命中 `cur.agent === capturedAgent`，从 `proxyAgents` 摘除并优雅 `retireDispatcher(cur.agent)`，返回 `{ retired: true, reason: 'retired' }`；第 2 次查表为空或已指向新池 B，直接返回 `{ retired: false, reason: 'already_retired' }`，天然防风暴、无需任何固定冷却时间窗口；
    - 新建池 B 后，旧池 A 上迟到失败的流调用句柄：`cur.agent !== capturedAgent`，返回 `{ retired: false, reason: 'already_retired' }`，**绝不误杀新池 B**；
    - 新池 B 自身发生瞬断时调用其句柄：立即命中 `cur.agent === capturedAgent` 并返回 `{ retired: true, reason: 'retired' }`，不被任何冷却期误挡；
    - 仅调 `retireDispatcher(cur.agent)`（`:1113-1121` 的 `d.close()`），**严禁调 `destroy()`**，确保旧池 A 上其他并发活跃长流正常读完收尾；且**不清零 `proxyAgentStats.created / evicted`**（保护 `scripts/accept-proxy.mjs` 既有统计口径）；
    - 直连模式不挂句柄（helper 返回 `{ retired: false, reason: 'direct' }`）。
- **句柄双路径挂接（建连失败 + 读流失败双覆盖，零侵入原生 `UndiciResponse`）**：
  - 核查 `outbound.ts:1861-1868` 确认 `outboundFetch` 直接返回原生 `Promise<UndiciResponse>`（非包装对象）。因此采用 **`WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入方案**，既不污染原生 `Response` 属性，也不改现有 `outboundFetch` 返回签名：
    1. **路径一（建连 / 发包阶段失败抛 `OutboundError`）**：在 `OutboundError`（`outbound.ts:135-153`）构造器 `opts` 增加可选 `retireProxyPool?: ProxyPoolRetireFn`，通过 `Object.defineProperty(this, 'retireProxyPool', { value: opts.retireProxyPool, enumerable: false, writable: false, configurable: false })` 挂为**只读、不可枚举、非序列化属性**（绝不暴露 `proxyUrl` 明文凭据，不进入 `JSON.stringify` 或日志）；`mapAbortOrFailure`（`:1562-1565`）及 `outboundFetchInternal` 两处 catch（`:1679`、`:1849`）在 `hopIsProxy` 时把当前跳的 `hopRetireProxyPool` 传入 `OutboundError`（注意 `:1683-1688` HTTP 407 仍固定 `retryable: false`，不会被重试）。
    2. **路径二（`outboundFetch` 成功返回 `UndiciResponse`，后续读流阶段失败）**：在模块顶层维护 `const responseProxyRetireMap = new WeakMap<UndiciResponse, ProxyPoolRetireFn>();`；`outboundFetchInternal` 在 `:1691-1717` 成功返回前，若 `hopRetireProxyPool` 存在则执行 `responseProxyRetireMap.set(res, hopRetireProxyPool);`。
  - **新增 2 个零侵入导出 helper**（`apps/server/src/core/outbound.ts`）：
    ```ts
    export function retireOutboundProxyForResponse(res: UndiciResponse): ProxyPoolRetireResult {
      const fn = responseProxyRetireMap.get(res);
      return fn ? fn() : { retired: false, reason: 'direct' };
    }

    export function retireOutboundProxyForError(err: unknown): ProxyPoolRetireResult {
      if (err instanceof OutboundError && typeof err.retireProxyPool === 'function') {
        return err.retireProxyPool();
      }
      return { retired: false, reason: 'direct' };
    }
    ```
- **错误句柄透传**（`apps/server/src/providers/types.ts` + 三家适配器）：
  - `ProviderError`（`types.ts:280-303`）增加只读不可枚举属性 `readonly retireProxyPool?: ProxyPoolRetireFn;`（构造器 `opts` 接受 `retireProxyPool?: ProxyPoolRetireFn`，同样用 `Object.defineProperty(..., { enumerable: false, writable: false, configurable: false })` 挂接，仅持内存函数引用，不含凭据、不进序列化）。
  - 三家适配器（`gemini.ts` / `openai.ts` / `anthropic.ts`）双路径透传：
    - `outboundFetch` 失败 catch（`gemini.ts:808`、`openai.ts:225`、`anthropic.ts:379`）：`throw new ProviderError(mappedCode, ..., { retryable: e.retryable, ...(e.retireProxyPool ? { retireProxyPool: e.retireProxyPool } : {}) });`；
    - `reader.read()` catch（`gemini.ts:881-885`、`openai.ts:289-293`、`anthropic.ts:444-448`）：统一先经 §2.2 的 `classifyStreamReadError(err, req.signal)` 四分类判别；**仅当分类为 `'transport'`**（且未命中流尾 EOF 宽容）时，才抛出 `ProviderError('STREAM', ..., { retryable: true, retireProxyPool: () => retireOutboundProxyForResponse(res) })`；分类为 `'timeout'` 抛 `ProviderError('TIMEOUT', ..., { retryable: false })`；分类为 `'other'` 抛 `ProviderError('STREAM', ..., { retryable: false })`；分类为 `'abort'` 抛 `ProviderError('ABORTED', ..., { retryable: false })`。

#### B. `apps/server/src/core/turn/tool-loop.ts`：0 输出瞬断退避重试护栏

- **常量收口（已按六月拍板定稿）**：
  - `const TRANSIENT_RETRY_CODES = new Set(['NETWORK', 'PROXY_CONNECT_FAILED', 'STREAM']);`
  - `const TRANSIENT_RETRY_DELAYS_MS = [5_000, 10_000, 30_000] as const;`（单跳最多重试 `3` 次；支持测试通过 `deps` 或测试钩子覆盖延迟为 `0~10ms` 防拖慢验收套件）；
  - `const MAX_TRANSIENT_RETRIES_PER_HOP = 3;`
  - `const MAX_TRANSIENT_RETRIES_PER_TURN = 3;`（六月最终拍板：代理波动或上游短故障需更宽恢复窗口，总退避上限 45s 且全程可被 `AbortSignal` 零延迟打断）。
- **新增纯函数与工具函数**：
  1. `export function isHopZeroOutput(text: string, reasoning: string, rawToolAccSize: number, providerBlocksLen: number): boolean`：
     - 严格判定 `!text && !reasoning && rawToolAccSize === 0 && providerBlocksLen === 0`；只要本跳已吐出任意正文、思考、工具调用 delta 或厂商不透明块（如 `redacted_thinking` / `thoughtSignature`），一律返回 `false`，绝不自动重试。
  2. `function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean>`：
     - 若 `signal.aborted` 立即返回 `false`；否则监听 `signal` 的 `abort` 事件（`{ once: true }`）与 `setTimeout` 竞速，触发中止时立刻 `clearTimeout` 并返回 `false`（用户点停止 / 刹车 C13 / 单 turn 超时零延迟退出）。
- **循环内状态与拦截落点**：
  - 在 `runToolLoop` 顶层声明 `let turnTransientRetries = 0;` 与 `let hopTransientRetries = 0;`；在 `runStreamHop` 成功返回后（`:272` 之后）归零 `hopTransientRetries = 0;`。
  - 在 `:299` 错误断言补齐 `retryable?: boolean; retireProxyPool?: ProxyPoolRetireFn;`。
  - 在 `:526` `throw e;` 之前新增**瞬断重试分支**（位于所有 400/404/413 协议降级分支之后、中止顺位 0 之后）：
    1. 命中条件（全部满足，**显式白名单**）：
       - `!controller.signal.aborted`；
       - `code !== undefined && TRANSIENT_RETRY_CODES.has(code)`（明确排除 `TIMEOUT`、`HTTP`、`RATE_LIMIT`、`BAD_KEY`、`FORBIDDEN`、`NOT_FOUND`、`SERVER`、`PROXY_AUTH_LOCKED`、`ABORTED`）；
       - **`err.retryable === true`**（显式白名单：未明确分类为可重试传输瞬断的未知异常、HTTP 407 代理认证失败、SSRF/三环拦截、空响应体、流内业务错误、非法 SSE、200+HTML 错误页等一律不自动重试）；
       - `isHopZeroOutput(text, reasoning, rawToolAcc.size, hopAcc.providerBlocks.length)`；
       - `hopTransientRetries < MAX_TRANSIENT_RETRIES_PER_HOP && turnTransientRetries < MAX_TRANSIENT_RETRIES_PER_TURN`。
    2. 命中后动作：
       - 计算退避延迟 `const delayMs = TRANSIENT_RETRY_DELAYS_MS[hopTransientRetries] ?? 2_500;`；
       - `hopTransientRetries += 1; turnTransientRetries += 1;`；
       - 一行精确换池（无需反推 URL、零路由漂移）：
         ```ts
         const retireRes = err.retireProxyPool
           ? err.retireProxyPool()
           : ({ retired: false, reason: 'direct' } as const);
         ```
       - 调 `markTurn(msgId, 'transient 0-output retry', { code, hop: hopIndex, hopAttempt: hopTransientRetries, turnAttempts: turnTransientRetries, delayMs, proxyRetire: retireRes.reason })`；
       - `const ok = await sleepAbortable(delayMs, controller.signal);`；醒来后若 `!ok || controller.signal.aborted`，直接 `throw new ProviderError('ABORTED', '用户中断', { retryable: false })`（与顺位 0 一致）；
       - **完整状态复位清单**（确保重入 `while (true)` 零污染）：
         - `if (isForcedNoToolsHop) nextHopNoTools = true;`（还原在 `:185-186` 已被消费的禁工具终跳标记）；
         - `hopIndex -= 1;`（回退 `:184` 自增，避免无谓抬高逻辑跳号，干扰 `loopGuard.hop` / `parseToolResidue` / 日志口径）；
         - `rawToolAcc.clear(); hopAcc.providerBlocks = []; hopAcc.hopReasoningRaw = '';`；
         - **保留不清空 `lastHopWasRecovered`**（`:148`，只在 `:529` 本跳成功后或 `:350` 触发顺位 2 时归 `false`；若上一跳经残渣恢复而本跳瞬断重试后又遇 400/422，仍须正常落入顺位 2 降级）；
         - **保留不清空所有 400/422 单调降级开关**（`maxTokensDowngraded` / `geminiFunctionResponsePartsDisabled` / `videoInlinePayloadRetried` / `reasoningReplayDisabled` / `toolChoiceNoneDisabled` / `latchedFlag`），避免已触发的协议降级在瞬断重试时回退；
         - **`hopLease` 已于 `catch` 开头（`:291-293`）安全释放**，重入后 `:221` `acquireDailyBudget` 重新预占，不会重复扣费或泄漏额度；
         - 执行 `continue;` 重入 `while (true)`。
- **多跳保态验证**：
  - 重入 `while (true)` 完整保留前面已完成跳的 `ctx.messages`、`providerBlocks`、`mediaParts`、`spoken` 与 `toolEffects`，因此**第 1 跳工具执行完毕、第 2 跳 0 输出瞬断时，自动原地只重跑第 2 跳、绝不重跑第 1 跳工具**。

### 2.2 已收到终态 `finishReason` 的流尾 EOF 宽容与读流四分类（横向覆盖三家 SSE Adapter）

- **全仓共享读流错误四分类纯函数**（新增于 `apps/server/src/providers/types.ts`，供 Gemini / OpenAI / Anthropic 三家统一调用）：
  ```ts
  export type StreamReadErrorKind = 'abort' | 'timeout' | 'transport' | 'other';
  export function classifyStreamReadError(err: unknown, signal?: AbortSignal): StreamReadErrorKind
  ```
  - 沿 `err` 及最多 5 层 `cause` 链按严格优先级分类（`undici@8.14.1` 实测 `bodyTimeout` 与 `socket.destroy()` 外层均为 `TypeError('terminated')`，全靠 `cause` 链区分）：
    1. **`'abort'`（顺位 1，永不宽容、永不重试）**：`signal?.aborted === true`，或任意层 `name === 'AbortError'` / `code === 'ABORT_ERR'` / `code === 'UND_ERR_ABORTED'`；映射为 `ProviderError('ABORTED', '用户中断', { retryable: false })`。
    2. **`'timeout'`（顺位 2，永不宽容、永不重试、不换池）**：任意层 `code` ∈ `{ 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT' }`，或任意层 `name` ∈ `{ 'BodyTimeoutError', 'HeadersTimeoutError', 'ConnectTimeoutError', 'TimeoutError' }`；映射为 `ProviderError('TIMEOUT', \`读流超时：${...}\`, { retryable: false })`。
    3. **`'transport'`（顺位 3，唯一允许触发流尾 EOF 宽容 & 唯一允许标 `retryable: true` 的类别）**：任意层 `code` ∈ `{ 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_HTTP2_STREAM_CANCEL', 'ERR_HTTP2_GOAWAY_SESSION' }`，或任意层 `name` ∈ `{ 'SocketError', 'ClientClosedError', 'ClientDestroyedError' }`；未命中流尾 EOF 宽容时，映射为 `ProviderError('STREAM', ..., { retryable: !isHtmlResponse, ...(isHtmlResponse ? {} : { retireProxyPool: () => retireOutboundProxyForResponse(res) }) })`（其中 `const isHtmlResponse = /\btext\/html\b/i.test(res.headers.get('content-type') ?? '');`——正常读流不拦截，仅在 `200 + text/html` 错页首块前断连时关闭 `retryable` 且不换池，零误杀兼容中转且彻底闭合 HTML 错页边界）。
    4. **`'other'`（顺位 4，未知读流异常 / 解码异常，永不宽容、永不重试）**：不满足以上三类的任意异常（例如 `SyntaxError`、自定义解码异常、无底层 socket/流断连特征的通用 `Error`）；映射为 `ProviderError('STREAM', ..., { retryable: false })`。

- **三家共同硬底线**：
  1. **统一先走 `classifyStreamReadError(err, req.signal)`**：`'abort'` / `'timeout'` / `'other'` 一律直接按上表抛错，**绝不进入流尾 EOF 宽容，也绝不标 `retryable: true`**；只有分类明确命中 `'transport'` 时，才进入流尾 EOF 宽容判定或抛 `STREAM (retryable: true)`；
  2. **统一 `hasTextOrReasoning` 严格定义**：
     - Gemini、OpenAI、Anthropic 三家统一增设 `let hasTextOrReasoning = false;`，**仅当实际产出非空正文（`delta`）或非空思考（`reasoning`）时才置为 `true`**；
     - **严禁**因工具调用块（Gemini `part.functionCall`、OpenAI `delta.tool_calls`、Anthropic `tool_use` / `input_json_delta`）、厂商不透明块（`redacted_thinking` / `signature_delta`）、空心跳、纯 `usage` 或元数据置 `true`；
     - 核查现有 `hasOutput` 置位点：`gemini.ts:987`（`part.functionCall`）与 `anthropic.ts:535, 571`（`tool_use` 开始与 `input_json_delta`）目前将工具块也计入 `hasOutput` 并用于流内 `error` 判据（`gemini.ts:915`、`anthropic.ts:650`）。为做到语义绝对清晰且零破坏既有流内 `error` 行为，**保留既有 `hasOutput` 专供流内 `error` 判据，三家统一以独立的 `hasTextOrReasoning` 驱动流尾 EOF 宽容**。
  3. **无残帧守卫**：`buf.trim().length === 0`（若 `buf` 中残留未换行的半截 SSE 帧，绝不宽容，按真实截断抛 `STREAM`）；
  4. **流内业务错与非流响应隔离**：上游流内业务错误（`gemini.ts:916`、`anthropic.ts:651,656`）、空响应流（`gemini.ts:834`）、非法 SSE 或 200+HTML 错误页均不进入 `'transport'` 分支，**绝不标 `retryable: true`**，配合 §2.1B 的 `err.retryable === true` 彻底杜绝误重试；
  5. **宽容收尾动作**：命中 `kind === 'transport'` 且满足各家终态条件时，写诊断日志 `pushTail(\`[eof-tolerated] finish=${...} err=${sanitizeErrorText(err.message, secrets).slice(0, 160)}\`)`，置 `completed = true; break;`，正常走出 `try/finally` 并执行尾部 flush（Gemini `takeBuffered()` + 三家 `usage` / `debug` / `done`），不抛 `STREAM`。

- **逐家精确改法与条件**：
  1. **Gemini 原生**（`apps/server/src/providers/gemini.ts:839-885, 973-1005`）：
     - `:839` 附近新增 `let rawFinishReason: string | null = null;` 与 `let hasTextOrReasoning = false;`；
     - 仅在 `:974`（`part.thought === true && part.text`）与 `:977`（`!part.thought && part.text`）置 `hasTextOrReasoning = true;`（`:987` `part.functionCall` **不置** `hasTextOrReasoning`）；
     - `:1000-1005` 收到 `candidate.finishReason` 时同步记录 `rawFinishReason = candidate.finishReason;`；
     - `:881-885` `catch` 块在 `AbortError` 判断后检查：
       ```ts
       rawFinishReason === 'STOP' && hasTextOrReasoning && toolIdx === 0 && buf.trim().length === 0
       ```
       （`toolIdx === 0` 为拍板点 D2 默认保守护栏，§3 #2 讨论是否放开已完成 `functionCall` 跳）。
     - **严禁宽容**：`MAX_TOKENS`、`SAFETY`、`RECITATION`、`PROHIBITED_CONTENT`、`MALFORMED_FUNCTION_CALL`、`UNEXPECTED_TOOL_CALL`、`OTHER`、`null`（未收到终态）。
  2. **OpenAI 兼容**（`apps/server/src/providers/openai.ts:244-293, 360-411`）：
     - `:247` 附近新增 `let sawFinishReason: string | null = null;` 与 `let hasTextOrReasoning = false;`；
     - 仅在 `:361`（非空 `reasoningDelta`）与 `:362`（非空 `delta.content`）置 `hasTextOrReasoning = true;`（`:363-405` `delta.tool_calls` **不置** `hasTextOrReasoning`）；
     - `:406-411` 收到 `choice.finish_reason` 时同步记录 `sawFinishReason = String(choice.finish_reason);`；
     - `:289-293` `catch` 块在 `AbortError` 判断后检查：
       ```ts
       sawFinishReason === 'stop' && hasTextOrReasoning && toolAcc.size === 0 && buf.trim().length === 0
       ```
     - **严禁宽容**：`toolAcc.size > 0`（增量工具参数拼装场景）、`length`、`content_filter`、`tool_calls`、`function_call`、`null`。
  3. **Anthropic 原生**（`apps/server/src/providers/anthropic.ts:400-448, 511-574, 625-662`）：
     - `:400` 附近新增 `let sawStopReason: string | null = null;` 与 `let hasTextOrReasoning = false;`；
     - 仅在 `:512`（`text` 块 `initText`）、`:520`（`thinking` 块 `initThinking`）、`:557`（`text_delta` 非空 `d.text`）、`:563`（`thinking_delta` 非空 `d.thinking`）置 `hasTextOrReasoning = true;`（`:535` `tool_use`、`:571` `input_json_delta`、`:523` `redacted_thinking`、`:566` `signature_delta` 均**不置** `hasTextOrReasoning`）；
     - `:628-630` 收到 `d.stop_reason` 时同步记录 `sawStopReason = d.stop_reason;`；
     - `:444-448` `catch` 块在 `AbortError` 判断后**仅认 `stop_reason` 显式白名单**（**严禁**以 `message_stop` 作为 `||` 宽容分支，因 Anthropic 在 `max_tokens` / `refusal` / `tool_use` 之后同样会下发 `message_stop`）：
       ```ts
       (sawStopReason === 'end_turn' || sawStopReason === 'stop_sequence') &&
         hasTextOrReasoning &&
         blocks.size === 0 &&
         nextToolSlot === 0 &&
         buf.trim().length === 0
       ```
       （`blocks.size === 0` 确保所有 `content_block` 均已收到 `content_block_stop` 完整闭合，`nextToolSlot === 0` 确保无工具块）。
     - **严禁宽容**：`max_tokens`（即使后续收到了 `message_stop`）、`tool_use`、`refusal`、未闭合 `blocks.size > 0`、`null`。

### 2.3 出站连接池开启 TCP Keep-Alive（15 秒）

- **唯一常量**（`apps/server/src/core/outbound.ts`）：
  ```ts
  const TCP_KEEP_ALIVE_OPTS = {
    keepAlive: true,
    keepAliveInitialDelay: 15_000,
  } as const;
  ```
  （拍板点 D3 默认先收口为常量 `15_000ms`，不新增 UI/设置项复杂度。）
- **3 处连接池接线**：
  1. **直连池 `getDirectAgent()`**（`outbound.ts:1151-1162`）：将 `connectOpts` 初值由 `{}` 改为 `{ ...TCP_KEEP_ALIVE_OPTS }`，再按需合并 `testHooks.directLookup` 与 `testHooks.directTlsCa`，始终传入 `connect: connectOpts`。
  2. **代理池 `getProxyAgent(proxyUrl)`**（`outbound.ts:1180-1196`）：**绝不传顶层 `connect`**（避开 `undici@8.14.1` `proxy-agent.js:207-208` 覆盖陷阱），改为同时传入：
     - `proxyTls: { ...TCP_KEEP_ALIVE_OPTS }`（同时驱动 CONNECT 隧道外层与 `proxyTunnel: false` 前向 HTTP 代理连接）；
     - `requestTls: { ...TCP_KEEP_ALIVE_OPTS, ...(testHooks?.proxyRequestTls ?? {}) }`（驱动隧道内目标连接，且**合并**而非覆盖 `testHooks?.proxyRequestTls`，确保 `scripts/accept-outbound.mjs` 自签证书代理测试零回归）。
  3. **重定向 / `minRing` 一次性 `chainAgent`**（`outbound.ts:1644-1660`）：将 `connectOpts` 初值展开 `...TCP_KEEP_ALIVE_OPTS`，再合并 `lookup`（三环棘轮）与 `testHooks?.directTlsCa`。

### 2.4 方向 4 评估：多跳工具后的「手动点击单跳重试」（默认拆出 v1.22.4）

- **现状与重叠度**：
  - 高频痛点「第 1 跳工具刚跑完、第 2 跳发往模型时遭遇代理 0 输出瞬断」已被 §2.1 自动重试完整覆盖（自动原地重跑第 2 跳、绝不重跑工具、用户无感知）；
  - 剩余场景为「自动重试耗尽或第 2 跳已吐出部分正文后断流，用户主动点击界面重试按钮只想重跑第 2 跳」。
- **若要落地的改动面与安全红线**：
  - 需在后端 `tool-loop.ts` → `turn.ts` → `orchestrator.ts` → `routes/chats.ts` 引入进程内内存 `HopCheckpoint`（按 `msgId` 缓存上一跳已完成工具后的 `ctx.messages` 快照 + TTL 过期清理），前端 `MessageBubble.tsx` / `store.ts` / `api.ts` 区分「重试失败跳」与「整轮重试」入口；
  - **硬红线**：`providerBlocks` / `thought_signature` / `mediaParts` 严禁落库，因此 `HopCheckpoint` 只能存内存（重启即自动回退整轮重试）。
- **默认结论（D4）**：本版（`v1.22.4`）**拆出方向 4**，先落地 §2.1~§2.3 观察实际抖动残余率，后续确有高频需求再按内存 `HopCheckpoint`（方案 A）单独立项。

### 2.5 不动什么（明确边界）

- **不动 DB schema**：维持 `schema v16`，零 DDL、零迁移脚本。
- **不动对外 HTTP / WS 协议与前端页面**：若 D4 采纳默认拆出、D3 采纳常量收口，则 `apps/web` 与 `apps/server/src/api` 零改动。
- **不动 `outboundFetch` 既有返回签名**：仍返回原生 `Promise<UndiciResponse>`，经模块级 `WeakMap` 挂载代理池淘汰句柄，对全仓所有既有调用方零破坏。
- **不动 `ollama.ts`**：其收到 `json.done === true` 当场 `return`，无流尾等待 EOF 窗口。
- **不动 `TIMEOUT` / `RATE_LIMIT` / `HTTP 5xx` / `BAD_KEY` / `PROXY_AUTH_LOCKED` 重试策略**：本版只针对 0 输出连接/读流瞬断（且严格满足 `err.retryable === true`），不扩大自动重试范围、不引入「已吐部分正文后自动重试」（防拼接重复与二次计费）。
- **不动 `undici` 版本**：锁定 `undici@8.14.1`，不新增任何 npm 依赖。

## 3. 要评审的问题（首轮已收口项 + 待确认项）

1. **跨跳总重试上限 `MAX_TRANSIENT_RETRIES_PER_TURN` 取 `2` 还是 `3`（对应 D1）**：
   - 首轮评审 2:1 多数意见（小白、小嘎建议保守取 `2`，小咪建议 `3`），本修订稿已将默认值调整为**单跳最多 2 次（`1_000ms → 2_500ms`）+ 整轮跨跳总计封顶 `2` 次**（最坏整轮额外等待 ≤ `3.5s`）；备选口径保留 `3` 次，供六月拍板。
2. **Gemini 流尾 EOF 宽容是否允许 `toolIdx > 0`（对应 D2）**：
   - 三方评审一致认同默认先保守锁 `toolIdx === 0`，彻底杜绝「工具调用不完整却被宽容执行」的风险；备选口径为放开 `toolIdx > 0`。
3. **读流错误分类与 `STREAM` 重试白名单边界（v3 已补齐实测四分类纯函数）**：
   - 本地 `undici@8.14.1` 实测确认：真实 `bodyTimeout`（`TypeError('terminated')` + `cause: BodyTimeoutError / UND_ERR_BODY_TIMEOUT`）与真实 `socket.destroy()`（`TypeError('terminated')` + `cause: SocketError / UND_ERR_SOCKET`）外层均为 `TypeError('terminated')` 且非 `AbortError`。v3 已新增共享纯函数 `classifyStreamReadError(err, signal)` 沿 `cause` 链严格分为 `'abort'` / `'timeout'` / `'transport'` / `'other'` 四类：**仅 `'transport'`** 可进入流尾 EOF 宽容或标 `STREAM (retryable: true)`；`'timeout'` 映射为 `TIMEOUT (retryable: false)`、`'other'` 映射为 `STREAM (retryable: false)`，两条路径均既不吞错也不重试；验收同步补入真实 `bodyTimeout` 与真实 `socket.destroy()` 端到端反例。
4. **请求级 CAS 池句柄回调替代「反推 URL + 固定冷却」（已按首轮意见重构）**：
   - 原首稿的 URL 反推路由与固定冷却方案已整套替换为 `WeakMap<UndiciResponse, ProxyPoolRetireFn>` + `OutboundError` 不可枚举 `retireProxyPool` 句柄 + CAS 实例比对（见 §2.1A），彻底消除路由漂移、空值 bug、并发重复销毁及误杀新池/冷却误挡问题。对账轮请复核 CAS 语义与双路径透传是否闭环。

## 4. 待六月拍板（每条给安全默认值与双口径说明）

| 编号 | 拍板项 | 默认建议（安全默认值） | 备选口径 |
|---|---|---|---|
| **D1** | 0 输出瞬断重试上限（§2.1） | **单跳最多 2 次（`1_000ms → 2_500ms`）+ 整轮跨跳总计封顶 `2` 次**：首轮评审 2:1 多数意见，最坏整轮额外等待不超过 `3.5s`，先保守上线观察 | **整轮封顶 `3` 次**：多跳工具轮次中前后两跳各扛 1 次抖动也能自愈，最坏额外等待 ≤ `6s` |
| **D2** | Gemini 流尾 EOF 宽容的工具跳边界（§2.2） | **保守加 `toolIdx === 0` 护栏**：仅宽容纯文本/思考正常收尾的 `STOP`，绝不冒险把可能残缺的工具跳当完成 | **放开 `toolIdx > 0`**：依赖 Gemini `functionCall` 整对象下发特征，工具跳等 EOF 断连也宽容 |
| **D3** | TCP Keep-Alive 探测间隔 `15_000ms` 是否暴露为设置项（§2.3） | **常量收口 `15_000ms`**：零 UI/配置复杂度，直接生效于全量直连与代理出站 | **做成系统设置项 / 环境变量**：允许用户自定义秒数，但增加配置文档与校验面 |
| **D4** | 方向 4「多跳工具后的手动点击单跳重试」（§2.4） | **拆出 `v1.22.4`**：先上线 §2.1~§2.3（§2.1 已自动解决第 2 跳 0 输出瞬断），观察实际剩余痛点后再以内存 `HopCheckpoint` 单独立项 | **并入 `v1.22.4` 同步实现**：本版同步跨后端编排 + 前端补内存 `HopCheckpoint` 与双重试按钮 |

## 5. 验收计划（新增断言、改动套件、能红的断言与实测基线）

### 5.1 实测基线（v1.22.3）

- 全量验收基线：**169 套 / 5,281 项全绿**；`undici` 锁定 `8.14.1`。
- 本版直接关联既有套件（核自 `docs/reference/SUITES.md` 与 `CHANGELOG-v1.22.3.md`）：
  - `scripts/accept-outbound.mjs`（27 项）
  - `scripts/accept-proxy.mjs`（30 项）
  - `scripts/accept-provider-gemini.mjs`（31 项）
  - `scripts/accept-provider-anthropic.mjs`（29 项）
  - `scripts/accept-tool-loop-guard.mjs`（24 项）
  - `scripts/accept-continue.mjs`（30 项）
  - `scripts/accept-brake-abort.mjs`（21 项）

### 5.2 新增 / 扩充的能红硬断言清单（每条对应「病灶 → 改法 → 能红断言」）

1. **扩充 `scripts/accept-outbound.mjs`（+4 项）**：
   - `O-KA1`（病灶 1.3）：验证 `getDirectAgent()`、`getProxyAgent()` 与 `chainAgent` 均注入 `TCP_KEEP_ALIVE_OPTS`（`keepAlive: true, keepAliveInitialDelay: 15_000`），且 `ProxyAgent` 通过 `proxyTls` + 合并后的 `requestTls` 生效（而非被覆盖的顶层 `connect`），同时既有自签证书 `testHooks.proxyRequestTls` 测试保持全绿；
   - `O-RT1`（病灶 1.1 CAS 并发防风暴与不误删）：同一旧代理池 A 并发触发两次淘汰（分别覆盖建连失败 `retireOutboundProxyForError(err)` 与读流失败 `retireOutboundProxyForResponse(res)`），第 1 次返回 `{ retired: true, reason: 'retired' }`（缓存 `size` 减 1、下次请求重建新 `ProxyAgent`），第 2 次返回 `{ retired: false, reason: 'already_retired' }`；**不误删**同表其他 `proxyUrl`，**不清零** `proxyAgentStats.created / evicted`；且 `JSON.stringify(err)` 不含 `retireProxyPool` 或任何代理凭据；
   - `O-RT2`（病灶 1.1 CAS 绝不误杀新池且新池可立即淘汰）：旧池 A 被淘汰并已新建池 B 后，旧池 A 迟到失败调用其句柄返回 `{ retired: false, reason: 'already_retired' }` 且**绝不误杀池 B**；随后池 B 自身句柄被调用时**立即返回** `{ retired: true, reason: 'retired' }`（不被任何固定冷却误挡）；直连请求返回 `{ retired: false, reason: 'direct' }`；
   - `O-RT3`（病灶 1.1 优雅排空）：淘汰旧池 A 期间，旧池 A 上已有并发活跃长流不被 `destroy()` 强杀，正常读完收尾。
2. **扩充 `scripts/accept-tool-loop-guard.mjs`（或新建 `scripts/accept-proxy-resilience.mjs`）（+7 项）**：
   - `R-01`（病灶 1.1）：单跳 0 输出遇到 `NETWORK` / `PROXY_CONNECT_FAILED` / `STREAM`（`retryable: true`）时自动退避重试并在第 2/3 次成功返回；断言重试次数、退避序列与 `err.retireProxyPool()` 被调用；
   - `R-02`（病灶 1.1 阴性守卫）：单跳已吐出任意 1 字正文、1 字思考、1 个 `toolCallDelta` 或 1 个 `providerBlock` 后断流，`isHopZeroOutput` 返回 `false`，**0 次自动重试**直接抛错（绝不拼接重复）；
   - `R-03`（病灶 1.1 显式白名单 + 真实超时反例）：
     - 单元守卫：`PROXY_CONNECT_FAILED`（`retryable: false`，模拟 HTTP 407）、`STREAM`（`retryable: false` / `undefined`，对应 `'other'` 未知异常/空流/200+HTML 错页）、`TIMEOUT`、`RATE_LIMIT`、`BAD_KEY`、`PROXY_AUTH_LOCKED` 均 **0 次自动重试**；
     - **真实端到端 `bodyTimeout` 与 `200 + text/html` 断流反例**（经真实 loopback HTTP server，不靠预设假错误）：① 响应 200 后挂起触发 `undici` 真实 `UND_ERR_BODY_TIMEOUT`，适配器经 `classifyStreamReadError` 准确抛 `ProviderError('TIMEOUT', ..., { retryable: false })`，`runToolLoop` **0 次自动重试、0 次换池**；② 响应 `200 + Content-Type: text/html` 首块前 `socket.destroy()`，适配器因 `isHtmlResponse === true` 标 `retryable: false`，`runToolLoop` **0 次自动重试、0 次换池**。
   - `R-04`（病灶 1.1 中止守卫）：退避等待期间触发 `controller.abort()`（模拟停止按钮 / 刹车 C13），`sleepAbortable` 立即中断并退出，**绝不再发**下一次请求；
   - `R-05`（病灶 1.1 多跳保态与状态复位）：第 1 跳调用工具成功执行（计数 `toolExecCount === 1`），第 2 跳 0 输出遇 `STREAM`（`retryable: true`）瞬断后自动重跑第 2 跳成功；硬断言 `toolExecCount === 1`（绝不重跑第 1 跳工具）、`hopIndex` 不虚增、日预算无双扣、`lastHopWasRecovered` 与已触发的 400/422 单调开关不被误清；
   - `R-06`（病灶 1.1 `isForcedNoToolsHop` 还原）：禁工具终跳 0 输出瞬断重试后，重发请求仍带 `toolChoice: 'none'`（或降级后的 `'omit'`），不会丢失禁工具约束；
   - `R-07`（病灶 1.1 双上限封顶）：连续瞬断超过单跳 `2` 次或跨跳总计 `MAX_TRANSIENT_RETRIES_PER_TURN`（默认 `2`）次后准确停止重试并透传最后一次错误。
3. **扩充 `scripts/accept-provider-gemini.mjs`（+5 项）**：
   - `G-EOF1`（病灶 1.2）：假 SSE 端点发完正文与 `finishReason: "STOP"` 后在 EOF 前强制 `socket.destroy()`（真实 `UND_ERR_SOCKET`）；改前必红（抛 `STREAM`），改后按正常 `done` 收尾、正文完整、不抛错且 `debug.tail` 含 `[eof-tolerated]`；
   - `G-EOF2`（病灶 1.2 阴性）：未收到 `finishReason` 或收到 `MAX_TOKENS` / `SAFETY` / `MALFORMED_FUNCTION_CALL` 时 `socket.destroy()` 断开，仍严格抛 `STREAM`（`retryable: true` 且附 `retireProxyPool`）；
   - `G-EOF3`（病灶 1.2 阴性）：收到 `STOP` 但 `buf` 残留未换行残帧、或 `hasTextOrReasoning === false`（含仅有 `functionCall` 而无正文/思考）、或（按 D2 默认）`toolIdx > 0` 时流尾断开，仍严格抛 `STREAM`；
   - `G-EOF4`（病灶 1.2 阴性）：收到 `STOP` 后 `req.signal` 已中止再触发读流异常，仍严格抛 `ABORTED`（绝不宽容中止）；
   - `G-EOF5`（病灶 1.2 真实 `bodyTimeout` & `'other'` 阴性反例）：① 假 SSE 端点发完正文与 `STOP` 后不关连接挂起直至触发真实 `undici` `UND_ERR_BODY_TIMEOUT`（通过短 `bodyTimeout` 测试钩子），经 `classifyStreamReadError` 准确抛 `TIMEOUT`（`retryable: false`），**绝不宽容吞错**；② `classifyStreamReadError` 对未知非传输 `Error` 返回 `'other'`，对应 `STREAM (retryable: false)` 不宽容也不重试。
4. **扩充 `scripts/accept-provider-anthropic.mjs`（+3 项）**：
   - `A-EOF1`（病灶 1.2）：`content_block_stop` 闭合且已有非空正文/思考（`hasTextOrReasoning === true`）后收到 `message_delta(stop_reason: "end_turn")`（或 `"stop_sequence"`），随后在 EOF 前强制断流，按正常 `done` 收尾并保留 `usage` 与 `[eof-tolerated]` 日志；
   - `A-EOF2`（病灶 1.2 阴性，含组合反例）：`message_delta(stop_reason: "max_tokens")` + `message_stop` 之后流尾断连，仍严格抛 `STREAM`（绝不因收到 `message_stop` 而吞掉截断）；同样，`stop_reason: "refusal"` / `"tool_use"`、`blocks.size > 0`（块未闭合）、`hasTextOrReasoning === false` 或 `nextToolSlot > 0` 时断流，均严格抛 `STREAM`；
   - `A-EOF3`（病灶 1.2 阴性）：`req.signal` 中止时仍严格抛 `ABORTED`。
5. **OpenAI 兼容流尾宽容断言（纳入 `scripts/accept-continue.mjs` 或独立 `scripts/accept-proxy-resilience.mjs`，+3 项）**：
   - `OA-EOF1`（病灶 1.2）：`include_usage: true` 下收到非空正文/思考（`hasTextOrReasoning === true`）与 `finish_reason: "stop"` 后在等待 usage/`[DONE]`/EOF 时强制断流，按正常 `done` 收尾并记录 `[eof-tolerated]`；
   - `OA-EOF2`（病灶 1.2 阴性）：`toolAcc.size > 0`、`hasTextOrReasoning === false`、`finish_reason: "length"` / `"tool_calls"` / 未收到 `finish_reason` 或 `buf` 有残帧时断流，仍严格抛 `STREAM`；
   - `OA-EOF3`（病灶 1.2 阴性）：`req.signal` 中止时仍严格抛 `ABORTED`。

## 6. 本版未验证范围与施工顺序

### 6.1 分批施工顺序、出口与可砍线

| 批次 | 改动范围 | 每批出口 |
|---|---|---|
| **批 1：出站地基（TCP Keep-Alive + CAS 池实例淘汰句柄）** | `apps/server/src/core/outbound.ts`、`apps/server/src/providers/types.ts`（§2.1A + §2.3） | `scripts/accept-outbound.mjs` 与 `scripts/accept-proxy.mjs` 全绿，新增 `O-KA1` / `O-RT1~O-RT3` 能红转绿 |
| **批 2：三家 SSE 读流四分类 + 流尾 EOF 宽容 + 句柄透传** | `apps/server/src/providers/types.ts`、`gemini.ts`、`openai.ts`、`anthropic.ts`（§2.1A + §2.2） | `accept-provider-gemini.mjs`、`accept-provider-anthropic.mjs`、`accept-continue.mjs` 全绿，新增 `G-EOF1~5` / `A-EOF1~3` / `OA-EOF1~3` 能红转绿 |
| **批 3：0 输出瞬断自动重试闭环** | `apps/server/src/core/turn/tool-loop.ts`（§2.1B） | `accept-tool-loop-guard.mjs`、`accept-brake-abort.mjs` 及新增 `R-01~R-07` 全绿，随后跑通全量 `accept-parallel`（169+ 套零回归） |

- **可砍线**：
  - **最小止血线（批 1 + 批 2）**：立即消灭「已吐完正文却因流尾 EOF 瞬断被打红标」的冤案，并给全量出站补上 15s TCP Keep-Alive；
  - **完整交付线（批 1 + 批 2 + 批 3）**：叠加上层 0 输出自动重试与请求级 CAS 换池，覆盖首帧瞬断与多跳工具第 2 跳瞬断。

### 6.2 本版未验证范围

- **真实代理 / NAT 环境下 15s TCP Keep-Alive 实测效果**：本地自动化测试可断言 `undici` 连接参数透传与真实 loopback socket 行为，但不同商业代理服务端（HTTP/HTTPS/SOCKS 网关）或运营商 NAT 对 TCP Keep-Alive 探测包的实际响应策略需在六月本机日常长思考对话中观察验证。
- **真实 Gemini / Vertex AI / OpenAI 兼容中转的长回复流尾抖动复现**：自动化测试通过本地可控假 SSE 服务端在 `STOP` 后注入 `socket.destroy()` 验证协议逻辑，真实线上中转的断流形态需结合上线后 `debug.tail` 中的 `[eof-tolerated]` 与 `markTurn` 重试日志持续观测。
- **方向 4（手动点击单跳重试）**：若 D4 采纳默认拆出，本版不包含 `HopCheckpoint` 与前端双按钮改造，不在本版验证范围内。

## 7. 变更记录

- **2026-12-30 22:38（首轮多 Agent 评审修订）**：
  1. **修复 Anthropic 流尾 EOF 宽容条件（§2.2 / §5 `A-EOF1~2`）**：删除原稿 `sawMessageStop || ...` 分支，改为仅认 `stop_reason` 显式白名单 `end_turn` / `stop_sequence`，并补充 `max_tokens + message_stop` 后流尾断连仍严格抛 `STREAM` 的组合反例；
  2. **统一三家正文/思考产出标志（§1.2 / §2.2 / §5）**：核实 `gemini.ts:987` 与 `anthropic.ts:535,571` 现有 `hasOutput` 包含工具块，保留其专供流内 `error` 判据，三家统一新增 `hasTextOrReasoning`（仅非空 `delta` / `reasoning` 置 `true`）用于 EOF 宽容；
  3. **架构简化：CAS 池实例句柄替代 URL 反推与固定 3s 冷却（§0 / §1.1 / §2.1A / §2.1B / §3 / §5 `O-RT1~3`）**：删除 `resolveProviderOriginForRetire`、`PROXY_RETIRE_COOLDOWN_MS = 3_000`、`proxyRetireCooldown` 与 `retireOutboundProxyAgent`，改为 `WeakMap<UndiciResponse, ProxyPoolRetireFn>` + `OutboundError` / `ProviderError` 不可枚举只读 `retireProxyPool` 句柄 + `retireOutboundProxyForResponse` / `retireOutboundProxyForError` 双 helper；
  4. **收紧瞬断重试白名单与补全状态复位清单（§1.1 / §2.1B / §2.2 / §5 `R-03,R-05`）**：将 `tool-loop.ts` 放行条件由 `err.retryable !== false` 收紧为显式白名单 `err.retryable === true`，明确流内业务错 / 空流 / 非法 SSE / 200+HTML 错页不标 `retryable: true`，并写清 `lastHopWasRecovered`、400/422 单调开关与 `hopLease` 复位边界；
  5. **对齐拍板默认值 D1（§0 / §2.1B / §3 / §4 / §5 `R-07`）**：依评审 2:1 多数意见，将 `MAX_TRANSIENT_RETRIES_PER_TURN` 默认建议由 `3` 下调为 `2`（保留 `3` 为备选口径）。
- **2026-12-30 22:48（v3 · 第二轮对账评审修订）**：
  1. **补齐读流错误四分类纯函数 `classifyStreamReadError(err, signal)`（§1.1 / §2.1A / §2.2 / §3 / §5 `R-03, G-EOF5` / §6.1）**：采纳小白、小嘎对账轮指出的「真实 `bodyTimeout` 非 AbortError 却被 `reader.read()` catch 误标 `STREAM (retryable: true)` 或误吞 EOF」漏洞，经 `undici@8.14.1` 实测确认 `bodyTimeout`（`cause: BodyTimeoutError / UND_ERR_BODY_TIMEOUT`）与 `socket.destroy()`（`cause: SocketError / UND_ERR_SOCKET`）外层均为 `TypeError('terminated')`；在 `providers/types.ts` 新增共享四分类函数（`'abort'` / `'timeout'` / `'transport'` / `'other'`），仅 `'transport'` 允许触发流尾 EOF 宽容或抛 `STREAM (retryable: true)`，`'timeout'` 映射为 `TIMEOUT (retryable: false)`，`'other'` 映射为 `STREAM (retryable: false)`；
  2. **补入真实 `bodyTimeout` 端到端反例（§5 `R-03` / `G-EOF5`）**：不依赖预设 `retryable` 假错误，经本地 loopback server 真实触发 `UND_ERR_BODY_TIMEOUT`，同时覆盖「0 输出首帧前超时 0 重试 0 换池」与「收到 `STOP` 后超时不宽容吞错」。
- **2026-12-30 22:50（v3.1 · 第 3 轮评审收口）**：
- **2026-12-30 23:03（定稿 · 六月拍板）**：
  1. **D1 拍板拉长**：退避序列定稿为 `[5_000, 10_000, 30_000]`（`5s → 10s → 30s`），`MAX_TRANSIENT_RETRIES_PER_HOP = 3`、`MAX_TRANSIENT_RETRIES_PER_TURN = 3`（给代理节点切换与上游短期波动留足恢复时间，退避全程可被 `AbortSignal` 零延迟打断）；
  2. **附带根治**：将 `'tool_result'` 加入 `apps/server/src/core/repo.ts:43` 的 `L1_QUERY_EXCLUDED_KINDS`，同步更新 `scripts/accept-message-time.mjs` 断言为验证 `tool_result` 不进 L1，根治模型模仿工具摘要行并释放 L1 上下文窗口；
  3. **D2 / D3 / D4**：按默认拍板（Gemini 锁 `toolIdx === 0`、Keep-Alive 常量 `15_000ms`、方向 4 手动单跳重试拆出本版）。

