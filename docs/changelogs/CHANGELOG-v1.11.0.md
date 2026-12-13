# CHANGELOG · v1.11.0

> 发布日期：2026-12-14 · schema **v14**（不变）· by 知鱼
> 设计定稿：[`docs/design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md`](../design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md)（v5.1）
> 评审存档：[`docs/reviews/20261213/REVIEW-20261213-r3a-outbound-abort.md`](../reviews/20261213/REVIEW-20261213-r3a-outbound-abort.md)

---

## 一句话

**R3a 出站请求统一收口 + C13 刹车第三道闸**：全仓 6 处出站网络请求统一收口至 `core/outbound.ts`（5 层代理状态机、逐跳三环防 SSRF、零回归直连策略），并落地以 `BrakeEpoch` 单调品牌代际与四表 Dekker 准入为核心的 C13 刹车在途断流机制。

---

## 一、核心改动

### 1. 出站统一收口与代理状态机（`apps/server/src/core/outbound.ts`）

- **全仓收口**：`providers/openai.ts`、`providers/ollama.ts`、`core/vision.ts`、`core/websearch.ts`、`core/summarize.ts`、`core/reflect.ts` 全部经由 `outboundFetch` / `outboundText` 发起请求，不再裸调全局 `fetch` 或 `undici.fetch`。
- **5 层代理状态机与零回归**：
  - 仅识别 `PODCHAT_PROXY` / `PODCHAT_NO_PROXY` / `PODCHAT_PROXY_DISABLE`，默认**不继承**系统 `HTTP(S)_PROXY` / `ALL_PROXY` / `NODE_USE_ENV_PROXY`（启动检测到系统代理环境变量时打迁移 WARN 提示改设 `PODCHAT_PROXY`）；
  - 第 0 跳直连显式传入 `getDirectAgent()`，回环地址与 Ollama 默认强制直连（可由 `setOutboundProxyResolver` 覆写），禁用 `socks*://` 与 URL userinfo，失败显式报 `PROXY_CONNECT_FAILED` / `UNSUPPORTED_PROXY_PROTOCOL` 等不可重试错误，绝不静默降级直连。
- **三环单向棘轮与 per-chain Agent 防 SSRF**：
  - `RING_SENSITIVE_LOCAL(0) < RING_PRIVATE(1) < RING_PUBLIC(2)`，仅对直连私网形态主机名启用 `advisoryLookup`，公网形态 FQDN 固定 `RING_PUBLIC` 禁止降级；重定向直连跳采用 per-chain 一次性 `Agent` 原子 `lookup` 校验，阻断 DNS rebinding（`REDIRECT_TO_LOCAL_BLOCKED`）；跨 origin 重定向严格剥离敏感头（`Authorization`、`Cookie`、`X-Goog-Api-Key`、`OpenAI-Organization` 等）。
- **脱敏与配置表**：`sanitizeUrlForLog` / `sanitizeErrorText` / `extractSafeFailureSummary` 递归剥除凭据与 `.cause`/`.input`；`undici` 精确锁定 `8.14.1` 并加入 `scripts/build-dist.mjs` external；同步生成 [`docs/reference/CONFIG.md`](../reference/CONFIG.md)。

### 2. C13 刹车第三道闸在途断流（`apps/server/src/core/brake-control.ts` + `orchestrator.ts` + `turn.ts`）

- **唯一同步写口 `engageChatBrake(chatId, opts)`**：`POST /api/chats/:id/safe-mode`（`on: true`）与 `PUT /api/chats/:id`（`safe_mode` 激活）均同步走同一入口：① 落库 `safe_mode = true` → ② 递增单调品牌代际 `BrakeEpoch` → ③ 同步调用 `abortChatActivity` 先中止 `activeTurns`（`abortTurnsForChat`）并计数，再中止 `roundControllers`、`activeEntryVisions`、`activeGates` 并清空待触发队列。
- **Dekker 准入协议与 6 准入点拦截**：`sendUserMessage`、`visionEntry`、`dequeue`、`runGate`、`runTurn`、`forcedSpeaker` 均严格遵守「先同步注册进活跃表 → 紧接同步校验 `isChatBraked(chatId, brakeEpoch)`（两步间零 `await`）」，彻底消灭快速 `on→off` 引起的旧代任务复活。
- **下游全链路信号传导**：
  - `turn.ts` / `tool-loop.ts` / `viewimage.ts` / `filetools.ts` / `websearch.ts` 透传 `signal` 与 `brakeEpoch`，识图阶段中止走 `abortBeforeStream` 空体占位收尾（不发孤立 `stream_end`）；
  - `runGate` 命中刹车中止时禁止 `markUtilityFailure` 熔断用途档、禁止回退房间档、禁止 fail-open `speak: true`；
  - `retryMessage` / `continueMessage` 在刹车态返回 `409 Conflict`（`code: 'SAFE_MODE'`）；
  - `vision.ts` 单飞 `describeOne` 升级为引用计数 `InflightVision`（`waiters` 归零才中止底层请求，兜底吞掉归零 abort 拒绝，零 `unhandledRejection`）；
  - `summarize.ts` / `reflect.ts` 底层流补齐 `AbortSignal.timeout(Math.max(60_000, readTurnTimeoutMs()))`，刹车后禁止新派发。

---

## 二、验收与安全检查

- **全量验收**：`node scripts/accept-parallel.mjs` **144/144 套、4679/4679 项全绿**（含新增 `accept-outbound.mjs` 27 项、`accept-brake-abort.mjs` 21 项），`accept-count` 对账 0 漂，`check-promises` 新增违规 0。
- **专项与便携包**：`accept-safemode` 42/42、`accept-config-doc` 10/10、`accept-portable` 33/33，`npm audit --omit=dev` 0 漏洞，双端 `npm run typecheck` 0 错。
- **可复现变异验证**：跳过 `isChatBraked` `epoch` 比较、置空 `abortTurnsForChat`、`runGate` 放回 `markUtilityFailure`、删去直连显式 `dispatcher`、放宽 `advisoryLookup` 至全部主机名，对应断言全部按预期必红。
