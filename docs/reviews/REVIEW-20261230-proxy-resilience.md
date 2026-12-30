# v1.22.4 排障评审：代理抖动缓解优化 · 多 agent 评审

- 群：`v1.22.4 排障评审：代理抖动缓解优化`（`01MB3NZVPYKXZBR9G1Z25EZFNE`）
- 成员：小咪（`@kimi`） / 小白（`@GPT`） / 小嘎（`@glm`）
- 轮次：3（3 轮收口：首轮 4 阻塞 + 第 2 轮 `bodyTimeout` 阻塞 + 第 3 轮 `200 + text/html` 轻守卫均已闭环；第 3 轮小咪/小嘎「能」，小白所提 HTML 断流边界已按零侵入方式吸收收口）
- 材料：`data/files/shared/review-20261230-proxy-resilience/`
- 整理：by 知鱼 · 2026-12-30 22:50

## 采纳表

| # | 意见 | 来源 | 结论（收/半收/不收/待拍板） | 处理与理由 |
|---|---|---|---|---|
| 1 | **【阻塞】** Anthropic 流尾 EOF 宽容写 `sawMessageStop \|\| sawStopReason === ...` 会把 `max_tokens` / `refusal` / `tool_use` 后的 `message_stop` 静默吞成正常完成 | 小白 / 小嘎 | 收 | §2.2 删除 `sawMessageStop \|\|` 分支，改为仅认 `stop_reason` 显式白名单（`end_turn` / `stop_sequence`），并在 §5 `A-EOF2` 补入 `message_delta(stop_reason: "max_tokens")` + `message_stop` 后断连仍严格抛 `STREAM` 的组合反例 |
| 2 | **【阻塞】** 三家 `hasOutput` 口径未统一，且 `gemini.ts:987` 与 `anthropic.ts:535,571` 目前把工具调用块也置为 `hasOutput = true` | 小咪 / 小白 / 小嘎 | 收 | §1.2 与 §2.2 统一增设独立标志 `hasTextOrReasoning`（仅非空 `delta` 或 `reasoning` 置 `true`，绝不因工具块、不透明块、空心跳或纯 `usage` 置 `true`），保留既有 `hasOutput` 专供流内 `error` 判据以防回归 |
| 3 | **【阻塞 + 架构简化】** `resolveProviderOriginForRetire` 存在默认/自定义基址漂移、`targetOrigin === null` 时 `retireRes` 未赋值；固定 3s 冷却与 1s 重试冲突且会误挡新池淘汰 | 小白 / 小咪 / 小嘎 | 收 | 彻底删除 `resolveProviderOriginForRetire`、`PROXY_RETIRE_COOLDOWN_MS`、`proxyRetireCooldown` 与 `retireOutboundProxyAgent`；改用请求级 CAS 池实例句柄回调（`WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入挂接 + `OutboundError` / `ProviderError` 不可枚举只读 `retireProxyPool` + `retireOutboundProxyForResponse` / `retireOutboundProxyForError` 双 helper），同步重写 §5 `O-RT1~O-RT3` 验 CAS 防风暴与绝不误杀新池 |
| 4 | **【阻塞】** `tool-loop.ts` 瞬断重试放行条件 `err.retryable !== false` 过宽，未分类异常、空流、流内业务错或 200+HTML 错误页可能误入自动重试；需写清重入状态复位清单 | 小白 / 小嘎 | 收 | §2.1B 将放行条件收紧为显式白名单 `err.retryable === true`，三家适配器仅在 `reader.read()` 底层传输异常显式标 `retryable: true`；§2.1B 补全重入复位清单（恢复 `nextHopNoTools`、回退 `hopIndex`、清空瞬态累加器，保留 `lastHopWasRecovered` 与 400/422 单调开关，`hopLease` 由 `catch` 开头释放）并更新 §5 `R-03` / `R-05` |
| 5 | **【拍板 D1】** 整轮跨跳总重试上限 `MAX_TRANSIENT_RETRIES_PER_TURN` 取值：小白、小嘎建议保守取 `2`，小咪建议 `3` | 小白 / 小嘎（2）vs 小咪（3） | 收（默认改 2）/ 待拍板 | 依 2:1 多数意见，§0 / §2.1B / §3 / §4 / §5 默认建议调整为单跳最多 2 次（`1_000ms → 2_500ms`）+ 整轮跨跳总计封顶 `2` 次（最坏整轮额外等待 ≤ `3.5s`），保留 `3` 次为备选口径交六月拍板 |
| 6 | **【拍板 D2】** Gemini 流尾 EOF 宽容保持 `toolIdx === 0` 保守护栏，不冒险宽容工具跳 | 小咪 / 小白 / 小嘎 | 收（维持默认）/ 待拍板 | 三方共识，§2.2 与 §4 维持默认 `toolIdx === 0`（备选为放开 `toolIdx > 0`），并已在 `G-EOF3` 钉死仅有 `functionCall` 不宽容 |
| 7 | **【拍板 D3】** 15s TCP Keep-Alive 常量收口，且确认 `undici@8.14.1` `ProxyAgent` 通过 `proxyTls` + 合并 `requestTls` 绕开顶层 `connect` 覆盖坑 | 小咪 / 小白 / 小嘎 | 收（维持默认）/ 待拍板 | 三方认同，§2.3 与 §4 维持常量 `15_000ms` 收口，零 UI/配置复杂度，并由 `O-KA1` 验证不破坏 `testHooks.proxyRequestTls` |
| 8 | **【拍板 D4】** 方向 4（多跳工具后的手动点击单跳重试 / 内存 `HopCheckpoint`）拆出 `v1.22.4` | 小咪 / 小白 / 小嘎 | 收（维持默认）/ 待拍板 | 三方认同，§2.1 自动重试已覆盖第 2 跳 0 输出瞬断痛点，§2.4 与 §4 维持先拆出观察后再评估 |
| 9 | **【第 2 轮阻塞】** `reader.read()` catch 里「非 AbortError 一律标 `STREAM (retryable: true)`」会把真实 `bodyTimeout` 误当传输瞬断（0 输出误重试换池，收到 `STOP` 后误宽容吞错），且 R-03 只测假错误未测真实超时路径 | 小白 / 小嘎 | 收 | 经 `undici@8.14.1` 实测确认 `bodyTimeout`（`cause: BodyTimeoutError / UND_ERR_BODY_TIMEOUT`）与 `socket.destroy()`（`cause: SocketError / UND_ERR_SOCKET`）外层均为 `TypeError('terminated')`；v3 在 `providers/types.ts` 新增共享纯函数 `classifyStreamReadError(err, signal)` 严格分四类（`'abort'` / `'timeout'` / `'transport'` / `'other'`），仅 `'transport'` 允许宽容或标 `STREAM (retryable: true)`，`'timeout'` 抛 `TIMEOUT (retryable: false)`，`'other'` 抛 `STREAM (retryable: false)`；同步在 `R-03` 与 `G-EOF5` 补入真实 loopback `UND_ERR_BODY_TIMEOUT` 端到端反例 |
| 10 | **【第 3 轮收口项】** 若网关返回 `200 + Content-Type: text/html` 错页且首块前 `socket.destroy()`，仍可能按 `'transport'` 触发换池重发 | 小白（提）/ 小嘎（认为非阻塞） | 收（轻量零误杀版） | 不在读流前粗暴拦截 `text/html`（防误杀异常响应头中转），仅在读流前记录 `isHtmlResponse = /\btext\/html\b/i.test(res.headers.get('content-type') ?? '')`，当 `'transport'` 断连时设为 `retryable: !isHtmlResponse` 且不换池，并补入 `R-03` 真实断流反例；三行代码零副作用、同时满足双方诉求 |

## 待六月拍板

- **D1**：0 输出瞬断重试上限——默认 **单跳最多 2 次（`1_000ms → 2_500ms`）+ 整轮跨跳封顶 `2` 次**（评审 2:1 保守多数）；备选整轮封顶 `3` 次。
- **D2**：Gemini 流尾 EOF 宽容的工具跳边界——默认 **保守锁 `toolIdx === 0`**；备选放开 `toolIdx > 0`。
- **D3**：TCP Keep-Alive 15s 是否暴露为设置项——默认 **常量收口 `15_000ms`**；备选做成设置项/环境变量。
- **D4**：方向 4「多跳工具后的手动点击单跳重试」——默认 **拆出 `v1.22.4`**；备选并入本版同步实现内存 `HopCheckpoint` 与前端双按钮。

## 我的判断

三轮评审含金量很高，一共拦下了 5 处真正会在生产环境翻车的暗坑：
1. Anthropic `message_stop` 在 `max_tokens` / `refusal` 下照常下发，用 `||` 会静默吞截断；
2. `gemini.ts:987` 与 `anthropic.ts:535,571` 现有 `hasOutput` 包含工具块，必须独立出 `hasTextOrReasoning` 驱动 EOF 宽容；
3. 「按 URL 反推 + 固定 3s 冷却」换成「请求级 CAS 池实例句柄回调 + `WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入挂载」后，既消除了路由漂移和空值 bug，又实现了无冷却并发防风暴与绝不误杀新池；
4. 实测证实 `undici@8.14.1` 的 `bodyTimeout` 与 `socket.destroy()` 外层同为 `TypeError('terminated')`，新增 `classifyStreamReadError(err, signal)` 沿 `cause` 链四分类后彻底消灭「响应体超时被误当瞬断重试或吞错」；
5. 第 3 轮小白提出的 `200 + text/html` 错页首块前断连边界，用 `retryable: !isHtmlResponse` 三行零侵入收口，不误杀正常读流且杜绝错页换池重发。

方案与采纳表均已闭环，可直接呈交六月做开工前拍板。
