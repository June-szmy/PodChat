# DESIGN：R3a 统一出站收口、直连豁免与 C13 刹车第三道闸（v1.11.0）

> 基线：**v1.10.0 / schema v14 / 142 套 4631 项全绿、对账 0、收尾 14/14**（2026-12-13 实测；服务 2333 在跑、vault 已解锁；Node `v26.13.0`）
> 状态：**定稿（v5.1 · 2026-12-13）** —— 5 轮群评审（小克 / 小白 **2/2「能」**，阻塞项 **0**）+ 六月拍板按默认选项开工（1. 仅认 3 个 `PODCHAT_*` 变量、默认不继承系统代理；2. 后台 `reflect`/`summarize` 选 A；3. 刹车态 `retry`/`continue` 返 `409 + SAFE_MODE`；4. 精确锁定 `undici@8.14.1`）
> 评审采纳表：[`docs/reviews/20261213/REVIEW-20261213-r3a-outbound-abort.md`](../../reviews/20261213/REVIEW-20261213-r3a-outbound-abort.md)
> 上游方案：[`docs/plans/20261211/PLAN-20261211-remaining-roadmap.md`](../../plans/20261211/PLAN-20261211-remaining-roadmap.md) §1.2 B2、§1.3 C13、§3 B2、§4 R3、§5 #2/#6、§8.1
> 上一轮交接：[`docs/handoff/HANDOFF-20261213-v1.10.0.md`](../../handoff/HANDOFF-20261213-v1.10.0.md)
> 六月原话：「继续开发podchat，先看d:\PodChat\docs\handoff\HANDOFF-20261213-v1.10.0.md」
> by 知鱼 · 初稿 2026-12-13 20:15 · v2 20:36 · v3 21:11 · v4 21:23 · v5 21:37 · **v5.1 更新 2026-12-13 21:58**（闭环第 5 轮 X1/X2：公网 FQDN 固定 `RING_PUBLIC` 不走 advisory、云元数据/链路本地升入 ring 0、补 D12 慢流 `retry`/`continue` 独立断流用例并全稿同步计数 27 + 21 = 48 项 / 4679 项，B9 前置对照固定同一份 npm `undici.fetch`）

---

## 0. 一句话

将 `apps/server/src` 全仓 **4 文件 6 处**真实出站 `fetch` 统一收口到 `core/outbound.ts`（同一份精确锁定版本的 npm `undici@8.14.1`），实现**基于三环单向棘轮（`RING_SENSITIVE_LOCAL < RING_PRIVATE < RING_PUBLIC`，公网 FQDN 固定 `RING_PUBLIC` 不走 advisory 防 DNS 翻转）与 per-chain 一次性 Agent 原子 lookup 的防 SSRF 逐跳手动重定向（保住 LAN 主机名跨端口/HTTP→HTTPS/跳私网 IP 零误杀 + 跨 origin 严格请求头白名单）**、**五层状态机（默认不继承系统代理变量，直连显式传 `directAgent` 保证 0 回归）**、**随全局 `turn_timeout_ms` 动态重建的 undici 超时兜底**与**全出口安全错误重构脱敏**；并入 **C13 刹车第三道闸**，将「落库 + 单调品牌类型 `BrakeEpoch` + 全表扫停」收敛进唯一同步写口 `engageChatBrake()`，强制 `BrakeEpoch` 仅在入口同步块捕获并向下必填透传，引用计数升级 `vision.ts` singleflight 保证归零真断线与零 `unhandledRejection`，并以服务端 `res.on('close') && !res.writableFinished` 真实断流计时、全 6 准入点表驱动 epoch 测试、独立 `retry`/`continue` 断流与纯行为 Gate 副作用断言验收（新增 2 套 48 项，全量 144 套 4679 项）。

### 0.1 关键决定速查（v5.1）

| 问题 | 决定（v5.1） | 依据 |
|---|---|---|
| 真实出站总数 | 实测确认 **4 文件 6 处运输点**（`core/vision.ts:358`、`core/websearch.ts:164`、`providers/openai.ts:136,324`、`providers/ollama.ts:106,178`），对应 **5 个非 Ollama 运输函数 + 2 个 Ollama 默认直连函数** | 2026-12-13 全仓只读侦察实测 |
| HTTP 客户端与版本锁定 | 根 `package.json` 精确锁定 `"undici": "8.14.1"`（MIT、`engines.node: ">=22.19.0"`，匹配 PodChat `>=24` 与便携包 `v26.13.0`，高于 2026-07-24 安全修复线），纳入 `scripts/build-dist.mjs` `external` 与 `purpose` 映射；`core/outbound.ts` 从同一份 npm `undici` 导入 `fetch`/`ProxyAgent`/`Agent`；直连**始终显式传 `dispatcher: getDirectAgent()`**；`ProxyAgent` 显式配置 **`proxyTunnel: false`**（HTTP 目标走 absolute-form 兼容企业 Squid，HTTPS 目标按 RFC 走 `CONNECT` 隧道）；全 `scripts/` 实测 **0 处 `globalThis.fetch` stub**；收尾增 `npm audit` | 小克 B7/S9/v4-S1 + 小白建议 #1/#4 |
| R3a 环境变量与 0 回归 | 仅引入 **3 个专属环境变量**：`PODCHAT_PROXY`、`PODCHAT_NO_PROXY`（支持 IPv4 CIDR）、`PODCHAT_PROXY_DISABLE`（认 `1/true/yes/on`）。**默认不继承系统标准 `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY`**；B9 在独立子进程以 `NODE_USE_ENV_PROXY=1` + 全量系统代理变量先用同一份 npm `undici.fetch` 做裸对照正控再测直连 0 代理命中；启动打脱敏模式日志 + 检测到系统变量打迁移 WARN | 小克 B1/W2/v5-S4 + 小白 W2/v5 |
| 5 层路由状态机（零返工 R3b） | ① 目标 URL 规范化 + 仅认 `http/https` + 拒带 userinfo 目标 URL → ② **硬豁免**（回环不可覆盖；调用方真 `forceDirect`）→ ③ **应急直连闸**（`PODCHAT_PROXY_DISABLE` 在坏代理校验前短路）→ ④ **自定义三态 Resolver**（只读脱敏 `OutboundRouteInput`，返 `direct` / `proxy(noProxyMode)` / `inherit`，抛错不降级）→ ⑤ **默认层**（`providerKind==='ollama'` 默认直连 → `PODCHAT_NO_PROXY` → `PODCHAT_PROXY` 严格 `http/https` 白名单） | 小克 B2 + 小白阻塞 #2；Ollama 适配器不传 `forceDirect:true` |
| 逐跳防 SSRF 三环单向棘轮 + 跨 origin 头白名单（v5.1 收口） | `redirect: 'manual'`，≤ 5 跳；3xx 无 `Location` 原样返回；定义三环 **`RING_SENSITIVE_LOCAL(0) < RING_PRIVATE(1) < RING_PUBLIC(2)`**（ring 0 含回环 + `0.0.0.0/8` + `255.255.255.255` + 链路本地 `169.254.0.0/16` & `fe80::/10` + 阿里云元数据 `100.100.100.200`，防 `10.x` 跳云元数据；ring 1 含 RFC1918 + `100.64.0.0/10` 其余 + `fc00::/7` + `192.0.0.0/24` + 组播，IPv4-mapped IPv6 统一还原 IPv4 复判）；**`floorRing` 永有确定初值（默认 `RING_PUBLIC`，绝不 `undefined`）**：`advisoryLookup` **仅对直连私网形态名（单标签 / `.lan` / `.local` / `.internal` / `.home.arpa` / `.corp`）生效**，所有公网形态 FQDN 固定 `RING_PUBLIC` 不查 DNS（防首跳 DNS 翻转）；每跳只升不降，**同 ring 内放行**（保住 LAN 显式端口 HTTP→HTTPS、跨端口、主机名→内网 IP 零误杀），**禁止跳入 `< floorRing` 的更内环**；重定向直连跳改用 **per-chain 一次性 `Agent`**（lookup 闭包捕获链 `floorRing`、违环抛带 marker `PODCHAT_SSRF_BLOCKED` 严格映射 `REDIRECT_TO_LOCAL_BLOCKED(retryable:false)`，`finally` 直接调优雅 `chainAgent.close()`）；SSRF 判定先于 `REDIRECT_NOT_FOLLOWED`；**跨 origin 严格头白名单**：仅留 `accept`/`accept-encoding`/`user-agent`（307/308 留 body 时加 `content-type`） | 小克 X1/W1/v5-S1,S2 + 小白 X1/W1 |
| 动态超时兜底与非流式 body 清理 | `directAgent` / `activeProxy` / per-chain `Agent` 均传合法顶层 `headersTimeout` / `bodyTimeout = desiredFallbackMs`（`Math.max(300_000, readTurnTimeoutMs() + 30_000)`，其中 `llm.turn_timeout_ms` 已实核为全局设置不按群抖动），缓存记 `fallbackMs`，配置变更自动平滑摘除重建；`combineAbortSignals` 定时器 `.unref()` + `outboundText`/`outboundJson` 读完 body 后 `finally` 清理定时器 | 小克 V4/v4-S7 + 小白 V4 |
| 全出口脱敏与安全错误重构 | 对外仅抛新建 `OutboundError`（`code`、`retryable`），绝不挂原 `.cause`/`.input`/`AggregateError.errors`/`signal.reason`；沿 `cause` 链识别 `PODCHAT_SSRF_BLOCKED` 与白名单底层码；`sanitizeUrlForLog(raw, extraSecrets?)` 只留 `origin+pathname` 并支持 path 密钥打码（非法返 `<invalid-url>`）；非 2xx 响应体脱敏；配置错 `retryable:false` | 小克 B3/S2/S3/v4-S2 + 小白阻塞 #5 |
| C13 唯一写口 + `BrakeEpoch` 品牌类型 + 写口守卫（v5 升级） | 唯一同步写口 `engageChatBrake(chatId, opts)` 覆盖全部 2 处 `rules` 写路径（`POST /safe-mode` 与 `PATCH /api/chats/:id`）；定义品牌类型 `type BrakeEpoch = number & { readonly __brand: 'BrakeEpoch' }`，生产代码仅可在入口同步块（`sendUserMessage`/`retryMessage`/`continueMessage`/`api/ext.ts`）调 `currentBrakeEpoch(chatId)` 产出并向下必填透传；AST C5 守卫覆盖四张活跃表零 `await`、`currentBrakeEpoch(` 白名单，以及 **W3 封死绕行**：除 `engageChatBrake` 外禁止生产代码调 `setSafeMode(on≠false)`、写 `safe_mode: true` 或调含 `rules` 键的 `updateChat(`（非关闭路径），同时保留 `safe.ts` 纯函数导出兼容 `accept-safemode` 42 项 | 小克 W3/V2/v4-S5 + 小白 W3 |
| `runGate` 与 `vision.ts` 单飞 | `runGate` 顶层静态导入 `adapterFor`、共用 `gateController` 记首因，命中刹车禁 `markUtilityFailure`/禁回退房间档/禁 fail-open；`vision.ts` 单飞键 `${att.blob}::${cfg.provider_id}::${cfg.model_id}`，建好即挂 `.catch(noop)`，引用计数归零先置 `closed=true` 按身份摘表再 `abort()`，各成功等待者独立写回 `imageText` | 小克 B4/B5/S2 + 小白阻塞 #3/#4 |
| 测试钩子双门禁 + 表驱动验收（v5 升级） | `setOutboundTestHooks` / `setOrchestratorTestHooks` / `mintBrakeEpochForTest` 强制双门禁 **`PODCHAT_TEST === '1'` ∧ `DATA_DIR` 位于 `tmp/`**，AST C5 禁止 `apps/server/src` 生产代码引用；`accept-outbound` / `accept-brake-abort` 同进程起 Fastify 实例（遵循 `isolate.mjs`）；**D11 全 6 准入点逐一表驱动**（`sendUserMessage`/`visionEntry`/`dequeue`/`runGate`/`runTurn`/`forcedSpeaker`）；E1 纯行为断言解除后下轮 Gate 直接命中用途档 mock 且房间档计数不变；服务端 `res.on('close') && !res.writableFinished` + `buttonTs` 在 POST 前取 | 小克 W4/v4-S4 + 小白 W4/建议 #2 |
| schema 与前端 UI | **不动 schema（v14）**；**不动前端页面**（已核 `api.ts:177` + `store.ts:592,601` 弹 409 错误、`SafeModeButton.tsx:75` 文案匹配、`accept-safemode` 42 项无冲突）；收尾同步 `docs/specs/` 与 `KNOWN-ISSUES`（含代理模式下下游 DNS 残余边界） | 小克 S6/v4-S3 |

---

## 1. 目标 / 非目标

### 1.1 目标

1. **全仓出站单一入口 + 三环棘轮防 SSRF 逐跳安全路由**：4 文件 6 处真实出站全部切到 `core/outbound.ts`（`undici@8.14.1`），实现 5 层路由状态机、三环单向棘轮 + per-chain 一次性 Agent 原子 lookup 防 SSRF 逐跳重定向（兼顾 LAN 主机名零误杀与防 DNS rebinding + 跨 origin 严格请求头白名单）、动态重建 undici 超时兜底、全出口脱敏重构错误，并用 TypeScript `TypeChecker` AST 守卫封死绕行。
2. **零配置 0 回归 + R3b 零返工接口**：R3a 仅认 3 个专属环境变量（默认不继承系统代理变量，直连显式传 `directAgent`，启动检测系统变量打迁移 WARN），通过三态 `setOutboundProxyResolver` 与只读 `OutboundRouteInput` 为 R3b 预留稳固挂载点。
3. **C13 刹车第三道闸**：通过唯一同步写口 `engageChatBrake` + 入口唯一同步捕获的品牌类型 `BrakeEpoch` + Dekker「先注册后校验」，在任意启用刹车路径瞬间真实断开在途 LLM 流（OpenAI/Ollama）、Gate 决策、工具 HTTP 请求（`web_search`/`web_fetch`）及归零单飞识图，清理同子轮 `queued` 占位与待触发队列，阻断 `runForcedSpeaker`、`retry`/`continue` 与刹车后的后台 `reflect`/`summarizeSession`，在快速 `on→off` 下绝不复活旧任务。
4. **修复侦察暴露的隐性缺陷**：补齐 `ollama.ts:132` 读流 `try/catch` 与 `:115` 裸拼 `baseUrl`、`listModels`/`test` 与后台 `summarize`/`reflect` 缺失超时、`GET /api/ollama/status` 透传真实 DB provider 行（保持探针目标 `rows[0]` 不变）。

### 1.2 非目标

- **不做代理配置 UI、DB 持久化与凭据信封加密**——全部留给 R3b。
- **不做按 provider 代理覆盖的存储与界面**——留给 R3b（R3a 仅定死状态机层与三态 resolver 契约）。
- **不引入 SOCKS 代理支持**——由 `resolveProxyRoute` 协议白名单唯一把关，仅放行 `http:` / `https:`，遇 `socks*://` 明确报错。
- **不默认继承系统 `HTTP(S)_PROXY` / `ALL_PROXY` / `NO_PROXY`**。
- **不改 `websearch.ts` 未合并 `prov.extra.headers` 的既有行为**。
- **不主动中断按钮前已派发到后台的 `reflect` / `summarizeSession` 请求**——按 §6 #2 选 A 口径，允许已发出的那次在超时内自然完结落库（不发言、不追加新出站），按钮后及旧代严格禁止新派发。
- **不新增或修改 SQLite schema**（保持 v14），**不修改前端组件**。

---

## 2. 现状与约束（基于 v1.10.0 代码实测）

### 2.1 全仓真实出站清单（4 文件 6 处运输点）与超时来源穷举

| # | 文件:行号 | 函数 | 调用方与超时来源（R3a 落地后 100% 有界） |
|---|---|---|---|
| 1 | `apps/server/src/core/vision.ts:358` | `callVision` | `outboundJson` 传 `timeoutMs: cfg.timeoutMs`（默认 30s，下限 3s）+ 外部/单飞 `signal` |
| 2 | `apps/server/src/core/websearch.ts:164` | `callTool`（`searchWeb` / `fetchPage` 共用） | `outboundText` 传 `timeoutMs: cfg.timeoutMs`（默认 20s，下限 3s）+ 外部 `signal` |
| 3 | `apps/server/src/providers/openai.ts:136` | `OpenAiCompatAdapter.stream` | 全仓全部 4 处 `.stream(` 调用点均带明确 `signal`（见 §2.2 #1）+ undici 动态兜底上限 |
| 4 | `apps/server/src/providers/openai.ts:324` | `OpenAiCompatAdapter.listModels`（`test` 复用） | `outboundJson` 传 `timeoutMs: 15_000` + 可选外部 `signal` |
| 5 | `apps/server/src/providers/ollama.ts:106` | `OllamaAdapter.stream` | 同 #3（4 处 `.stream(` 全带明确 `signal` + undici 动态兜底上限）；补 `:132` 读流 `try/catch` 与 `:115` 脱敏 |
| 6 | `apps/server/src/providers/ollama.ts:178` | `OllamaAdapter.listModels`（`test` 复用） | `outboundJson` 传 `timeoutMs: 10_000` + 可选外部 `signal` |

### 2.2 源码补核实测事实（全量实核）

1. **全仓 `adapter.stream(` 调用点递归穷举（严格 4 处）**：`core/turn/stream-hop.ts:59`（`llm.turn_timeout_ms`）、`core/orchestrator.ts:1303`（`GATE_TIMEOUT_MS` 10s）、`core/reflect.ts:319`（R3a 补 `Math.max(60_000, readTurnTimeoutMs())`）、`core/summarize.ts:401`（R3a 补 `Math.max(60_000, readTurnTimeoutMs())`）。除此之外全仓无其他 `.stream(` 调用点。
2. **全仓 `chats` 表写入与 `safe_mode` 写路径递归穷举**：
   - `core/repo.ts:643`（`createChat`）、`:764`（`updateChat`）、`:799`（`patchChatRulesRaw`，仅 `ext.ts` 7 键不含 `safe_mode`）、`:804,1691`（仅 `updated_at`/`pinned_json`）；
   - `updateChat` 涉及 `rules` 严格仅 2 处：`api/routes/chats.ts:260`（`POST /api/chats/:id/safe-mode`）与 `api/routes/chats.ts:182`（`PATCH /api/chats/:id`），两处启用刹车均走唯一同步写口 `engageChatBrake`；`core/safe.ts:50` 的 `setSafeMode(on, opts?)` 保持导出以兼容 `accept-safemode.mjs:23` 纯函数单测，生产代码中除 `engageChatBrake` 外由 AST C5 禁止调用 `setSafeMode(on≠false)`。
3. **自动 `reflect` / `summarizeSession` 派发点**：仅 `core/orchestrator.ts:1135` 与 `:1145` 两处；`llm.turn_timeout_ms` 为全局单值设置（`settings` 表），不按群波动。
4. **`vision.ts:585-654`（`inflightDescribe`）**：现有键 `` `${att.blob}::${cfg.model_id}` ``，v5 升级为 `` `${att.blob}::${cfg.provider_id}::${cfg.model_id}` `` + 引用计数 + 建好即 `.catch(noop)` + 各成功等待者独立写回 `imageText`。
5. **`orchestrator.ts:1235-1365`（`runGate`）与 `getChat`**：L1291 动态 `await import('../providers/index.js')` 改顶层静态导入；L1334 用途档失败调 `markUtilityFailure` → 回退房间档 → L1349 fail-open；`getChat`/`updateChat` 基于 `node:sqlite` 同步执行。
6. **`turn.ts:78,399,699`（`activeTurns`）**：保留 `finally` 身份比对 `activeTurns.get(msgId)?.controller === controller`。
7. **`api/routes/providers.ts:218-225`（`GET /api/ollama/status`）**：保持 `row = rows[0]` 与 `baseUrl` 不变，仅 `row` 存在时传真实 `id: row.id`。
8. **前端与既有验收实核**：`api.ts:177` + `store.ts:592,601` 已把 409 `body.error` 弹至前端错误条；`SafeModeButton.tsx:75` 文案本就是「立刻停止说话」；`accept-safemode.mjs` 全 260 行 42 项无「在途 done」断言；全 `scripts/` 下 **0 处** `globalThis.fetch` stub。
9. **便携包 Node 与 `undici` 实测**：`pack-portable.mjs` 复制运行中 `node.exe`（`v26.13.0`）；`npm view undici@8.14.1` 确认为 `MIT`、`engines.node: ">=22.19.0"`。

### 2.3 构建、文档与既有断言红线

- `scripts/build-dist.mjs:26` 将 `'undici'` 加入 `external` 与 `purpose` 映射；`accept-portable` 全绿并在干净便携解包目录以内置 `node.exe` 实测直连与代理冒烟。
- `scripts/gen-config-doc.mjs` + `scripts/accept-config-doc.mjs` 同步登记 3 个新环境变量（`PODCHAT_PROXY`、`PODCHAT_NO_PROXY`、`PODCHAT_PROXY_DISABLE`）及升级迁移提示，确保逐字节一致（LF）。
- C1 静态导入白名单文件精确列明：`apps/server/src/main.ts`（`node:http` 本地 HTTP 服务监听、`node:net` 端口探活/回环监听）、`apps/server/src/api/ws.ts`（入站 `WebSocketServer`）。

---

## 3. 方案设计

### 3.1 统一出站模块（`apps/server/src/core/outbound.ts`）

#### 3.1.1 类型与错误契约

```ts
import { fetch as undiciFetch, ProxyAgent, Agent, type Dispatcher, type RequestInit as UndiciRequestInit } from 'undici';

export type OutboundPurpose =
  | 'llm_stream'
  | 'llm_models'
  | 'vision'
  | 'web_search'
  | 'web_fetch';

export interface OutboundContext {
  purpose: OutboundPurpose;
  providerId?: string;
  providerKind?: string;
  chatId?: string;
  /** 仅用于真正的硬直连豁免（如本地探针）；Ollama 适配器不传此项，改由默认层直连 */
  forceDirect?: boolean;
  /** 可选超时（ms）；与 init.signal 组合并记录首因 */
  timeoutMs?: number;
  /** 仅用于错误出口与日志脱敏的调用方已知敏感串（如 apiKey），绝不传入 resolver */
  redactSecrets?: string[];
}

export interface OutboundRouteInput {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: string;
  readonly origin: string;
  readonly purpose: OutboundPurpose;
  readonly providerId?: string;
  readonly providerKind?: string;
}

export type OutboundResolverDecision =
  | { action: 'inherit' }
  | { action: 'direct' }
  | { action: 'proxy'; proxyUrl: string; noProxyMode?: 'inherit' | 'clear' | 'replace'; noProxy?: string };

export type OutboundProxyResolver = (input: OutboundRouteInput) => OutboundResolverDecision;

export type OutboundErrorCode =
  | 'INVALID_URL'
  | 'URL_USERINFO_FORBIDDEN'
  | 'INVALID_PROXY_URL'
  | 'UNSUPPORTED_PROXY_PROTOCOL'
  | 'RESOLVER_ERROR'
  | 'PROXY_CONNECT_FAILED'
  | 'NETWORK_ERROR'
  | 'REDIRECT_TO_LOCAL_BLOCKED'
  | 'REDIRECT_NOT_FOLLOWED'
  | 'TOO_MANY_REDIRECTS'
  | 'UNREPLAYABLE_REDIRECT_BODY'
  | 'TIMEOUT'
  | 'ABORTED';

export class OutboundError extends Error {
  readonly code: OutboundErrorCode;
  readonly retryable: boolean;
  readonly abortCause?: 'external' | 'timeout';
  constructor(code: OutboundErrorCode, message: string, opts: { retryable: boolean; abortCause?: 'external' | 'timeout' }) {
    super(message); // 绝不传 { cause: rawErr }，防未脱敏原始错误/URL.input 泄漏
    this.name = code === 'ABORTED' ? 'AbortError' : code === 'TIMEOUT' ? 'TimeoutError' : 'OutboundError';
    this.code = code;
    this.retryable = opts.retryable;
    this.abortCause = opts.abortCause;
  }
}
```

#### 3.1.2 地址三环分类、回环与 `NO_PROXY`（纯函数导出）

1. **IPv4-mapped IPv6 统一还原 helper `extractMappedIpv4(normalizedHost: string): string | null`**：
   - 将 WHATWG 规范化后的 `::ffff:XXXX:XXXX`（如 `::ffff:7f00:1` → `127.0.0.1`、`::ffff:6464:64c8` → `100.100.100.200`）或点分 `::ffff:a.b.c.d` 统一还原为标准点分 IPv4，复用同一套 IPv4 段判定（零手写十六进制漏段）。
2. **`isLoopbackHost(normalizedHostname: string): boolean`**（喂 WHATWG `new URL(...).hostname`）：
   - 去 `[` `]`、转小写、去末尾 `.`；若 `extractMappedIpv4(h)` 非空则以还原 IPv4 判定；
   - 命中 `localhost`、`*.localhost`、`::1`、`::`、`0.0.0.0`、IPv4 `127.0.0.0/8` 返回 `true`；不把 RFC1918 误当回环。
3. **三环地址分类 `classifyAddressRing(hostnameOrIp: string): 0 | 1 | 2`**（`RING_SENSITIVE_LOCAL = 0 < RING_PRIVATE = 1 < RING_PUBLIC = 2`）：
   - **`RING_SENSITIVE_LOCAL (0)`**：`isLoopbackHost(h)`、IPv4 `0.0.0.0/8`、`255.255.255.255`、链路本地 IPv4 `169.254.0.0/16`（含云元数据 `169.254.169.254`）与 IPv6 `fe80::/10`、阿里云元数据 `100.100.100.200`（防止云上内网 `10.x` 中转 307 跳云元数据）；
   - **`RING_PRIVATE (1)`**：
     - CGNAT / 共享地址段其余：IPv4 `100.64.0.0/10`（除已升入 ring 0 的 `100.100.100.200`）；
     - RFC1918 私网：IPv4 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`；
     - 特殊保留与组播：IPv4 `192.0.0.0/24`、`224.0.0.0/4`，IPv6 ULA `fc00::/7`、组播 `ff00::/8`；
     - **私网形态主机名判定 `isPrivateStyleHostname(h)`**：单标签无点主机名（如 `nas`、`intranet-admin`）及 `.local` / `.lan` / `.internal` / `.home.arpa` / `.corp` 后缀在字面层判为 `RING_PRIVATE`；
   - **`RING_PUBLIC (2)`**：其余合法公网 IP 或外网 FQDN；
   - `isRestrictedLocalAddress(h)` 等价于 `classifyAddressRing(h) < RING_PUBLIC`。
4. **`matchesNoProxy(targetUrl: URL, noProxyRaw: string | undefined | null): boolean`**：
   - 按 `,` 拆项去空白忽略空项；`*` → `true`；支持 **IPv4 CIDR**（`192.168.0.0/16`、`10.0.0.0/8`），IPv6 CIDR 保守返回 `false` 并记一次性无原值 warn；支持 `(patternHost, patternPort?)`（含 `[::1]:8080` 与默认端口 `80`/`443`）；域名去前导点/尾点小写精确或 `.suffix` 匹配（杜绝 `evil-example.com` 误命中）。

#### 3.1.3 5 层路由状态机（`resolveProxyRoute`）

按严格顺序求值（短路豁免不校验无关坏代理）：

1. **目标 URL 规范化与凭据入口拦截**：`new URL(...)` 失败 → `INVALID_URL`；非 `http:`/`https:` → `INVALID_URL`；含 `username` 或 `password` → `URL_USERINFO_FORBIDDEN`。
2. **硬豁免层（不可覆盖）**：`isLoopbackHost(url.hostname)` → `{ mode: 'direct', reason: 'loopback' }`；`ctx.forceDirect === true` → `{ mode: 'direct', reason: 'force_direct' }`。
3. **应急直连闸（不可覆盖）**：`env.PODCHAT_PROXY_DISABLE` 去空白转小写命中 `'1' | 'true' | 'yes' | 'on'` → `{ mode: 'direct', reason: 'proxy_disabled' }`（在坏代理校验前短路）。
4. **自定义 Resolver 层（R3b 挂载点）**：传只读 `OutboundRouteInput`；抛错 → `RESOLVER_ERROR`（绝不当 `inherit`）；`direct` → `custom_direct`；`proxy` → 按 `noProxyMode`（`'inherit' | 'clear' | 'replace'`）算有效 `noProxy`，未命中则校验 `decision.proxyUrl`；`inherit` → 第 5 层。
5. **默认策略层（R3a 环境变量，默认不继承系统标准变量）**：`ctx.providerKind === 'ollama'` → `ollama_default`；命中 `PODCHAT_NO_PROXY` → `no_proxy`；读取 `rawProxy = (env.PODCHAT_PROXY ?? '').trim()`，为空走 `direct / none`，非空严格校验 `http:`/`https:` 协议白名单（缺 `://` 报 `INVALID_PROXY_URL`，`socks*://` 报 `UNSUPPORTED_PROXY_PROTOCOL`，全部 `retryable: false`，绝不静默直连）。

> **安全边界说明**：`http://` 目标经 `http://` 代理时 `Authorization` 头对代理可见，高敏感密钥优先用 `https://`；代理凭据仅用于代理握手（`Proxy-Authorization`），绝不转发给目标。

#### 3.1.4 逐跳防 SSRF 三环单向棘轮与 per-chain 一次性 Agent（`redirect: 'manual'`，上限 5 跳）

1. 第 0 跳开始前捕获本次请求的**配置快照**（当前 `customResolver` + `env`）；第 0 跳直连**显式传 `dispatcher: getDirectAgent()`**（绝不传 `undefined`），代理传 `getProxyAgent(route.proxyUrl)`；
2. 无 3xx 时直接返回，零额外开销；
3. 首次遇到 `301 | 302 | 303 | 307 | 308`：
   - **无 `Location` 头**：按最终响应原样返回（不报错、不重定向）；
   - 有 `Location` 头时，**初始化单向棘轮 `floorRing: 0 | 1 | 2 = RING_PUBLIC`**（在任何分支均有确定初值，严禁 `undefined` 导致 fail-open，初始化后只升不降）：
     - 若首跳为字面 IP 或回环主机名 → `floorRing = classifyAddressRing(initialUrl.hostname)`；
     - 若首跳走**直连**且命中 **`isPrivateStyleHostname(initialUrl.hostname)`**（仅限单标签无点名及 `.lan`/`.local`/`.internal`/`.home.arpa`/`.corp`）→ 做一次仅用于分类的 `advisoryLookup(initialUrl.hostname, { all: true })`（不用于放行、不用于钉 IP），取全部解析地址的 `max(classifyAddressRing(ip))`（全部落私网则 `floorRing = RING_PRIVATE`，同私网 ring 后续跳转合法放行）；
     - **所有公网形态 FQDN（如 `api.relay.com`、`evil.test`）以及代理模式下的非字面主机名，固定保持 `floorRing = RING_PUBLIC`，绝不调用 `advisoryLookup`（彻底杜绝首跳 DNS 翻转压低 `floorRing`！）**。
   - **严格按以下顺序执行每一跳校验**：
     - ① 超过 5 跳 → 释放 body 抛 `TOO_MANY_REDIRECTS`；
     - ② 释放前跳 body：`await res.body?.cancel().catch(() => undefined)`；
     - ③ 解析 `nextUrl = new URL(location, currentUrl)`，校验仅 `http:`/`https:` 且不含 `userinfo`；
     - ④ **优先执行三环单向棘轮 SSRF 校验（先于 `REDIRECT_NOT_FOLLOWED`）**：
       - 字面层判定：若 `nextUrl.hostname` 为字面 IP/回环，或下一跳走代理且命中受限字面内网名，令 `litRing = classifyAddressRing(nextUrl.hostname)`；若 `litRing < floorRing` → **立即抛 `OutboundError('REDIRECT_TO_LOCAL_BLOCKED', '禁止重定向到更内层本机或内网地址', { retryable: false })`**（`PODCHAT_NO_PROXY` 不放行 SSRF！）；否则 `floorRing = Math.max(floorRing, litRing)`；
       - **建连期原子强制（per-chain 一次性 `Agent`）**：若该重定向跳经 5 层路由走**直连**，按需创建该重定向链专属的 `chainAgent = new Agent({ headersTimeout, bodyTimeout, connect: { lookup: makeRingGuardedLookup(() => floorRing, (r) => { floorRing = Math.max(floorRing, r); }) } })`（在 `outboundFetch` 的 `finally` 中直接调用优雅 `chainAgent.close().catch(() => undefined)`，由 undici 在终跳响应体自然读完或取消后自动回收连接，并加终跳慢 body 验收断言）；
       - `makeRingGuardedLookup` 在实际建连的同一次 DNS 回调里（同时兼容 `options.all === true` 数组与单地址，匹配 `autoSelectFamily`）：遍历解析出的全部 IP，**只要任一 IP 满足 `classifyAddressRing(ip) < floorRing`**，立刻回调带内部 marker `code = 'PODCHAT_SSRF_BLOCKED'` 的错误拒绝建连（`extractSafeFailureSummary` 沿 `cause` 链识别此 marker 并**严格映射为 `OutboundError('REDIRECT_TO_LOCAL_BLOCKED', ..., { retryable: false })`**，绝不落成可重试 `NETWORK_ERROR`！）；全部通过则推进 `floorRing = Math.max(floorRing, maxIpRing)` 并直接把本次解析结果交还 socket 建连（**零二次预检、零 TOCTOU DNS rebinding 窗口**！）。
       - **代理模式残余边界（入 `KNOWN-ISSUES`）**：代理模式下外网域名重定向到未命中字面规则的内网别名时，目标 DNS 由代理服务器解析，需由代理自身出口策略共治。
     - ⑤ **API 目的限制（在 SSRF 校验之后）**：若 `ctx.purpose` 为 `'llm_stream' | 'llm_models' | 'vision'`：
       - 若发生 `https:` → `http:` 降级跳，抛 `OutboundError('REDIRECT_NOT_FOLLOWED', '禁止接口从 HTTPS 降级重定向至 HTTP', { retryable: false })`；
       - 若状态码为 `301 | 302 | 303`，抛 `OutboundError('REDIRECT_NOT_FOLLOWED', '接口返回 ${status} 重定向至 ${sanitizeUrlForLog(nextUrl.href, ctx.redactSecrets)}，请更新供应商 Base URL', { retryable: false })`；
     - ⑥ **跨 origin 严格请求头白名单**：`nextUrl.origin !== currentUrl.origin` 时仅留 `accept`、`accept-encoding`、`user-agent`（307/308 保留 body 时加 `content-type`），剥离其余全部头（含 `authorization`/`cookie`/`proxy-authorization`/`x-goog-api-key`/`openai-organization`/`ocp-apim-subscription-key`/任意 `prov.extra.headers`），`host`/`content-length` 由 `undici` 重建；
     - ⑦ 方法与体规则：`303` 或 `301`/`302` 遇 `POST` 改 `GET` 并剥 body/`content-length`/`content-type`；`307`/`308` 保留原方法与可重放 body（流式不可重放抛 `UNREPLAYABLE_REDIRECT_BODY`）。

#### 3.1.5 动态超时兜底、ProxyAgent 隧道配置、脱敏与双门禁测试钩子

1. **随全局 `turn_timeout_ms` 动态重建的超时兜底**：
   - `desiredFallbackMs = testHooks?.fallbackTimeoutMs ?? Math.max(300_000, readTurnTimeoutMs() + 30_000)`（`llm.turn_timeout_ms` 为全局单值设置，不会因不同群交替请求而抖动）；
   - `directAgent` 与 `activeProxy` 各自记录构造时的 `fallbackMs`；每次取用比对 `cached.fallbackMs !== desiredFallbackMs`，变化时平滑摘除旧实例（后台 `old.close().catch(() => undefined)` 排空在途流）并重建；
   - **`ProxyAgent` 明确隧道配置（undici 8.14.1）**：构造 `new ProxyAgent({ uri: proxyUrl, headersTimeout: desiredFallbackMs, bodyTimeout: desiredFallbackMs, proxyTunnel: false })`（HTTP 目标走标准 HTTP absolute-form，兼容企业 Squid 等仅放行 443 CONNECT 的代理；HTTPS 目标按 RFC 走 `CONNECT` 隧道）；
   - `UND_ERR_HEADERS_TIMEOUT` / `UND_ERR_BODY_TIMEOUT` 映射为 `OutboundError('TIMEOUT', '出站响应超时', { retryable: true, abortCause: 'timeout' })`。
2. **信号首因与非流式 body 定时清理**：
   - `combineAbortSignals(externalSignal, timeoutMs)` 记录首因 `cause: 'external' | 'timeout' | null`，定时器一律 `.unref()`；
   - 提供 `outboundText` / `outboundJson` 封装，在读完 `res.text()` / `res.json()` 后的 `finally` 自动调用 `cleanup()`，确保非流式超时覆盖至 body 终点且零定时器残留。
3. **全出口安全脱敏**：
   - `sanitizeUrlForLog(raw: string, extraSecrets?: string[]): string`：输出 `${u.origin}${u.pathname}` 并对 path 过 `extraSecrets` 打码（非法返 `'<invalid-url>'`）；
   - `sanitizeErrorText(text, extraSecrets)`：清洗 `([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@`、`Bearer\s+\S+`、`Basic\s+\S+`，过滤空串与 `<4` 字符后同时替换原文、`encodeURIComponent` 与安全 `decodeURIComponent` 形态；
   - `extractSafeFailureSummary(err, secrets, isProxy)`：递归 `cause` 与 `AggregateError.errors[]`（深度 ≤ 6 + `WeakSet` 环保护）：**优先识别 `code === 'PODCHAT_SSRF_BLOCKED'` 映射为 `REDIRECT_TO_LOCAL_BLOCKED (retryable:false)`**；其次提取白名单底层诊断码（`ECONNREFUSED`/`ENOTFOUND`/`ETIMEDOUT`/`ECONNRESET`/`ERR_TLS_*`/HTTP 407/502）拼入安全文案，代理建连失败归 `PROXY_CONNECT_FAILED`；**新建 `OutboundError` 绝不挂原 `.cause`/`.input`/`AggregateError.errors`/`signal.reason`**。
4. **双门禁测试钩子（仅 isolate 同进程验收可用）**：
   - `setOutboundTestHooks(hooks: { fallbackTimeoutMs?: number; directLookup?: typeof dns.lookup; guardedLookup?: typeof dns.lookup; directTlsCa?: string; proxyRequestTls?: Record<string, unknown> } | null)` 强制双重门禁：**`process.env.PODCHAT_TEST === '1'` 且解析后的 `DATA_DIR` 位于仓库 `tmp/` 下**，否则直接抛错（明确分工：`directLookup` 供首跳 `directAgent` 与 `advisoryLookup` 使用，`guardedLookup` 供 per-chain 重定向 `chainAgent` 底层解析使用，`directTlsCa` 供直连自签 HTTPS 验收使用）；AST C5 禁止 `apps/server/src` 生产代码引用该钩子。
5. **Dispatcher 生命周期与启动日志**：
   - `resetOutboundAgents(opts?: { forceAfterMs?: number })` 等待排空（默认 1500ms）后超时 `destroy()`；
   - 启动调 `logOutboundStartupStatus()` 打一行脱敏模式日志；无效 `PODCHAT_PROXY` 打脱敏 WARN；检测到 `NODE_USE_ENV_PROXY` / `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 非空且 `PODCHAT_PROXY` 未设时打迁移 WARN。

### 3.2 6 处出站与间接调用方收口明细

| 文件 | 改动内容 |
|---|---|
| `apps/server/src/core/vision.ts` | `:358` 改 `outboundJson(..., { purpose: 'vision', providerId: prov.id, providerKind: prov.kind, timeoutMs, redactSecrets })`；非 2xx 响应体过 `sanitizeErrorText`；按 `abortCause === 'external'` 重抛 `AbortError`，仅 `'timeout'` 返 `failure: 'timeout'`；`describeOne` 升级单飞键与引用计数（§3.3.3） |
| `apps/server/src/core/websearch.ts` | `:164` 改 `outboundText(..., { purpose: path === '/tools/fetch' ? 'web_fetch' : 'web_search', providerId: prov.id, providerKind: prov.kind, timeoutMs: cfg.timeoutMs, redactSecrets })`；补 `ProviderConfigLike.id`；非 2xx 过 `sanitizeErrorText`；全链路透传 `signal`；按 `abortCause` 区分外部中止（重抛 `AbortError`）与超时（「搜索超时」） |
| `apps/server/src/providers/openai.ts` | `:136` `stream` 切 `outboundFetch`、`:324` `listModels` 切 `outboundJson`（`timeoutMs: 15_000` + 可选 `signal`）；`OutboundError` `retryable:false` 映射 `ProviderError` 标 `retryable: false`；非 2xx `detail` 过 `sanitizeErrorText`；异常/早退调 `reader.cancel().catch(() => undefined)` |
| `apps/server/src/providers/ollama.ts` | `:106` `stream` 切 `outboundFetch`、`:178` `listModels` 切 `outboundJson`（`timeoutMs: 10_000` + 可选 `signal`，`providerKind: 'ollama'` 不传 `forceDirect:true`）；`:115` 改 `sanitizeUrlForLog(this.base(cfg))`；`:132` `reader.read()` 包 `try/catch`（中止→`ABORTED`，其余→`STREAM`）并在 finally/catch 调 `reader.cancel().catch(() => undefined)` |
| `apps/server/src/api/routes/providers.ts` | `:218-225` `GET /api/ollama/status` 保持 `row = rows[0]` 与 `baseUrl` 不变，有 `row` 时传真实 `id: row.id` |
| `apps/server/src/core/summarize.ts` & `core/reflect.ts` | 底层 `adapter.stream` 补 `AbortSignal.timeout(Math.max(60_000, readTurnTimeoutMs()))`（覆盖读流全程），超时释放单飞锁不提交半截结果 |

### 3.3 C13 刹车第三道闸设计

#### 3.3.1 唯一同步写口 `engageChatBrake` + 品牌类型 `BrakeEpoch` + Dekker 协议

**单进程前提声明**：PodChat 单机单进程，`getChat` / `updateChat` 基于 `node:sqlite` 同步执行（零 `await`）。

- **品牌类型与单调代际表**：
  ```ts
  export type BrakeEpoch = number & { readonly __brand: 'BrakeEpoch' };
  ```
  - `chatBrakeEpoch = new Map<string, number>()`（默认 `0`）；删群或测试 reset 清理对应键，新群 ULID 永不复用旧 `chatId`；`safe_mode_until` 自然到期视为解除刹车，不回退已递增的 `brakeEpoch`。
  - 生产代码**只有 `currentBrakeEpoch(chatId): BrakeEpoch` 能产出该类型**（传裸字面量 `0` 直接编译失败）；双门禁测试辅助 `mintBrakeEpochForTest(n)` 供单测使用且被 AST C5 禁止在生产目录引用。
- **唯一同步写口 `engageChatBrake(chatId, opts)`（零 `await`）**：
  1. 同步调 `updateChat(chatId, { rules: ... })` 持久化 `safe_mode = true`；
  2. 同步 `bumpBrakeEpoch(chatId)`（`+1`）；
  3. 同步 `abortChatActivity(chatId)` 扫表取消全部 4 类活跃对象（`roundControllers`、`activeEntryVisions`、`activeGates`、`activeTurns`）并清空待触发队列；
  4. 覆盖全仓全部 2 处 `rules` 写路径（`POST /api/chats/:id/safe-mode` 与 `PATCH /api/chats/:id`），并由 AST C5-3 封死任何生产代码通过 `setSafeMode(true)` / `safe_mode: true` / `updateChat({ rules })` 绕过 `engageChatBrake`。
- **`currentBrakeEpoch(chatId)` 唯一允许捕获点**：
  - 仅允许在以下**入口同步块**（与 `safeModeActive(liveRules)` 检查同一同步块、任何 `await` 之前）捕获一次：
    1. `core/orchestrator.ts`：`sendUserMessage` 头部、`retryMessage` 头部、`continueMessage` 头部；
    2. `api/ext.ts`：外部通道开轮同步入口（`postExtMessage` / `triggerExtRound` 头部）。
  - 下游全链路只许必填透传 `brakeEpoch: BrakeEpoch`，严禁在任何下游函数或 `await` 之后重取（AST C5 白名单强制守卫）。
- **读端 Dekker 准入协议（零 `await`，AST C5 守卫）**：
  - 全部 4 张群级活跃表准入点（`roundControllers.set`、`activeEntryVisions.add`、`activeGates.add`、`activeTurns.set`）严格同步执行：① 注册 `controller` 进对应 `Map<chatId, Set<...>>` → ② 紧接同步调 `isChatBraked(chatId, brakeEpoch)`（`safeModeActive(getLiveRules(chatId)) || getBrakeEpoch(chatId) !== brakeEpoch`）；两步间严禁 `await`。

#### 3.3.2 逐模块联动改动

1. **`apps/server/src/core/turn.ts`**：
   - `activeTurns` 升级 `Map<string, { controller: AbortController; chatId: string }>`；保留 `abortTurn(msgId)` 兼容，新增 `abortTurnsForChat(chatId): string[]`（仅计 `!entry.controller.signal.aborted`）；`finally` 保留身份比对 `if (activeTurns.get(msgId)?.controller === controller) activeTurns.delete(msgId)`。
   - `runTurn` 接收**必填 `brakeEpoch: BrakeEpoch`**；在 `prepareVisionForTurn`（`:314`）前同步执行「注册 `activeTurns` → `isChatBraked(chat.id, brakeEpoch)`」；识图阶段中止走空体占位 `abortPending` 路径（不发孤立 `stream_end`、不进 L1、不卡摘要水位线）。
2. **`apps/server/src/core/turn/tool-loop.ts` & `stream-hop.ts`**：
   - 工具循环每条工具执行前、以及 400 降级重试 / 带图 4xx 重试 / 空回复重试入口先判 `if (signal?.aborted) throw makeAbortError()`；向 `runWebTool`（`:356`）与 `viewImage`（`:243`）透传 `signal`；工具重抛 `AbortError` 直接上浮走 `aborted` 收尾。
3. **`apps/server/src/core/orchestrator.ts`**：
   - `adapterFor` 改顶层静态导入，消除 `runGate:1291` 的 `await` 窗口；
   - 四张群级活跃表均按 `chatId` 索引：`roundControllers: Map<string, Set<AbortController>>`、`activeEntryVisions: Map<string, Set<AbortController>>`、`activeGates: Map<string, Set<{ controller: AbortController; onBrake: () => void }>>` 及 `turn.ts` 的 `activeTurns`；明确取消链分工：`abortTurnsForChat` 负责直断单条在途 turn（覆盖不经 `roundControllers` 的 `retryMessage` / `continueMessage` / 单跑 turn），`roundControllers` 负责整轮子轮与跨异步点级联取消；
   - `abortChatActivity(chatId): { turns: number; gates: number; queued: number }` 同步依次取消上述四张表并清空待触发队列（绝不删已落库用户消息）；`turns`/`gates` 仅计本次首次触发取消条目；`queued` 计被清空的待触发队列轮次数；
   - `runGate` 接收必填 `brakeEpoch: BrakeEpoch`，先注册 `activeGates` 后查 `isChatBraked`；共用同一 `gateController` 并记首因 `gateAbortCause: 'brake' | 'timeout' | null`；**命中 `'brake'` 时禁 `markUtilityFailure`、禁回退房间档、禁 fail-open `speak: true`**，直接返回 `{ speak: false, reason: 'safe_mode_aborted', aborted: true, ... }`；
   - `sendUserMessage` 入口识图、队列出队交接（保存入队时的 `brakeEpoch`）、`runSubRound` 循环头、`runGate` 后、`runTurn` 后、`runForcedSpeaker` 入口（必填 `brakeEpoch: BrakeEpoch`）及 `:1135` `reflect` / `:1145` `summarizeSession` 派发前均校验 `isChatBraked(chatId, brakeEpoch)`；
   - 双门禁测试钩子 `setOrchestratorTestHooks({ beforeAdmit })`（要求 `PODCHAT_TEST === '1'` ∧ `DATA_DIR` 在 `tmp/` 下）：回调接收准入点名 `point: 'sendUserMessage' | 'visionEntry' | 'dequeue' | 'runGate' | 'runTurn' | 'forcedSpeaker'`，供 D11 表驱动复现每个点的 `await` 缝隙 `on→off` 竞态；
   - `retryMessage` / `continueMessage` 在建占位、截断或入队前同步校验 `safeModeActive(liveRules)` 并捕获 `brakeEpoch`，命中刹车抛 `code: 'SAFE_MODE'`（路由层转 `409 Conflict` + `{ code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' }`）。
4. **`apps/server/src/api/routes/chats.ts`**：
   - `POST /api/chats/:id/safe-mode`（`on === true`）与 `PATCH /api/chats/:id`（`safe_mode` 由非激活转为激活）均调用 `engageChatBrake`；
   - 仅当 `aborted.turns + aborted.gates > 0` 时写一条可区分 `system_note`（「🛑 刹车已启用，已向 ${aborted.turns} 条进行中的回复与 ${aborted.gates} 个决策发送中止信号。」），空闲态、仅清队列或重复/并发二次 `on=true` 均不重复写 note；响应保留全部既有字段并增量附加 `aborted`。

#### 3.3.3 `vision.ts` 单飞引用计数与零未捕获拒绝

```ts
interface InflightVision {
  controller: AbortController;
  promise: Promise<VisionCallResult>;
  waiters: number;
  closed: boolean;
}
const key = `${att.blob}::${cfg.provider_id}::${cfg.model_id}`;
```

- 复用：存在 `!entry.closed` 且 `!opts.force` → `entry.waiters++`；
- 新建：`entry = { controller, promise, waiters: 1, closed: false }`，**建好即挂 `entry.promise.catch(() => undefined)` 兜底吞掉归零 abort 拒绝（杜绝 `unhandledRejection`）**；底层仅受 `entry.controller.signal` 控制，成功时仅做共享 `recordCost` + `cachePut`（被中止绝不记账/落缓存/写占位）；底层 `finally` 按身份比对删表；
- 等待与释放：调用方 `raceWithAbort(entry.promise, opts.signal)`，`finally` 幂等 `waiters--`；归零且 `!entry.closed` 时先置 `entry.closed = true`、按身份摘表、再 `entry.controller.abort()`；未中止等待者各自调用 `patchMessageBody(messageId, ...)` 写回自己消息。

---

## 4. 迁移 / 回滚

- **数据库迁移**：无（schema 保持 v14）。
- **零配置兼容性**：默认不继承系统代理变量，未设 `PODCHAT_PROXY` 时 100% 直连；若曾依赖 `NODE_USE_ENV_PROXY` / `HTTPS_PROXY`，启动打迁移 WARN 提示改设 `PODCHAT_PROXY`；启用 `PODCHAT_PROXY` 后如需紧急直连，设 `PODCHAT_PROXY_DISABLE=1` 重启即可。
- **回滚策略**：git revert 本轮提交 → 重新 `npm run build` 并重启 `dist/server.js`；若已产出便携包，须重跑 `node scripts/pack-portable.mjs`。

---

## 5. 验收标准（可执行断言，先红后绿）

新增两套验收脚本，首行均为 `import './lib/isolate.mjs'`、在**同进程内**以 `PODCHAT_TEST=1` + `tmp/` 隔离目录启动服务端实例并登记至 `scripts/lib/suites.mjs`（合计 **27 + 21 = 48 项**）：

### 5.1 `scripts/accept-outbound.mjs`（27 项）

- **A 组 · 纯函数与策略单元（A1~A7，7 项）**：
  - **A1** `isLoopbackHost` & `classifyAddressRing` 表驱动（经 `new URL()` 路径）：覆盖 `RING_SENSITIVE_LOCAL(0)`（`127.1`/`2130706433`/`sub.localhost.`/`[::ffff:7f00:1]`/`0.0.0.0/8`/`255.255.255.255`/`169.254.169.254`/`fe80::1`/`100.100.100.200`/`[::ffff:6464:64c8]`）、`RING_PRIVATE(1)`（`100.64.0.1`、RFC1918、`fc00::1`、`192.0.0.1`、组播 `224.0.0.1` & `ff02::1`、私网形态主机名）与 `RING_PUBLIC(2)` 负例。
  - **A2** `matchesNoProxy` 表驱动：`*`、精确、前导点、端口与默认端口、IPv4 CIDR（`192.168.0.0/16`）、边界负例 `evil-example.com`、IPv6 CIDR 保守不命中。
  - **A3** 5 层状态机与 Resolver 三态：回环压过自定义代理；`PODCHAT_PROXY_DISABLE=yes` 在 `PODCHAT_PROXY=socks5://bad` 下短路直连不抛；Resolver `direct` / `proxy(inherit|clear|replace)` / `inherit`；Resolver 抛错返 `RESOLVER_ERROR` 不降级；Ollama 默认直连但可被 Resolver 显式 `proxy` 覆写。
  - **A4** 协议白名单与入口拦截：`socks5://`、`socks5h://`、`socks4://`、`socks://` 抛 `UNSUPPORTED_PROXY_PROTOCOL`；无协议 `localhost:7890` 与畸形 URL 抛 `INVALID_PROXY_URL`；带 userinfo 目标 URL 抛 `URL_USERINFO_FORBIDDEN`；全部 `retryable: false`。
  - **A5** 零配置 0 回归策略与启动提示：进程环境设 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 且不设 `PODCHAT_PROXY` → 走 `direct / none` 0 报错，且启动自检发出迁移 WARN。
  - **A6** 脱敏纯函数：`sanitizeUrlForLog` 剥净 userinfo/query/fragment 并对 path 嵌入密钥打码、非法返 `<invalid-url>`；`sanitizeErrorText` & 安全重构递归 `cause` 与 `AggregateError.errors`、识别 `PODCHAT_SSRF_BLOCKED` 映射 `REDIRECT_TO_LOCAL_BLOCKED(retryable:false)`、覆盖 encoded/decoded、过滤空串与 `<4` 短串、重构错误不含 `.cause`/`.input`。
  - **A7** 重定向规则单元：3xx 无 `Location` 原样返回；先查 SSRF 后查 `REDIRECT_NOT_FOLLOWED`；`llm_stream`/`vision` 遇 `301`/`302`/`303` 及 `https→http` 降级抛 `REDIRECT_NOT_FOLLOWED`；`web_fetch` 301/302 POST→GET、307/308 留可重放 body；**跨 origin 严格头白名单**（仅留 `accept`/`accept-encoding`/`user-agent` + 307/308 `content-type`，剥 `Authorization`/`Cookie`/`X-Goog-Api-Key`/`OpenAI-Organization`/`Ocp-Apim-Subscription-Key`/`X-Custom-Secret`）；超 5 跳抛 `TOO_MANY_REDIRECTS`。
- **B 组 · 本地 Mock 代理与双侧端到端（B1~B14，14 项）**：
  - 本地可控代理同时实现 **HTTP absolute-form**（用于 HTTP 目标，`proxyTunnel: false`）与 **HTTPS `CONNECT` 隧道**（配合本地自签 TLS 目标 mock + 测试钩子 `proxyRequestTls: { ca }` 验证完整 HTTPS 隧道），支持将客户端断连传导至上游，单独计数并校验 `Proxy-Authorization` 仅在代理握手出现；通过 `os.networkInterfaces()` 预检确认可直达的本机非回环 IPv4（无则明确失败报环境缺失，不跳过算绿）：
  - **B1~B5** 5 个非 Ollama 运输函数经 `.invalid` 代理正向穿透：`B1 openai.stream`（HTTP absolute-form + HTTPS `CONNECT` 双形态）、`B2 openai.listModels`、`B3 vision.callVision`、`B4 websearch.searchWeb`、`B5 websearch.fetchPage`（目标校验 path/body/`Authorization` 且反向断言目标无 `Proxy-Authorization`）。
  - **B6~B7** 间接调用方穿透：`B6 POST /api/providers/:id/test` + `GET /api/providers/:id/models`；`B7 suggestStickerLabel`。
  - **B8** Ollama 默认直连（指向本机非回环 IPv4 目标 + 开启代理）：`ollama.stream` + `ollama.listModels` + `GET /api/ollama/status` → **代理计数 == 0 且目标计数 == 3**。
  - **B9~B10** 同非回环目标正反控 + **独立子进程环境代理对照正控**：
    - `B9` spawn 独立子进程带 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY=<mock>` + `HTTPS_PROXY=<mock>` + `ALL_PROXY=<mock>`（不设 `PODCHAT_PROXY`），指向本机非回环目标：① **前置对照**：先在同子进程调用**与生产同一份 npm `undici.fetch`**（不传 dispatcher），断言 mock 代理计数 ≥ 1（证明环境代理在当前子进程对同一 `undici` 实现真实生效）；② **被测路径**：再调 `outboundFetch`（显式 `dispatcher: getDirectAgent()`），断言 **mock 代理新增计数 == 0 且目标直连计数 == 1**；
    - `B10` 指向拒绝连接的本地死代理（含假密码 `s3cr3t%40pw`）及代理返回 407/502 变体 → 明确报 **`code === 'PROXY_CONNECT_FAILED'`**（带白名单底层码），**目标计数 == 0（绝不静默直连）**，且报错/序列化 JSON 均不含明文或编码凭据、无原 `.cause`/`.input`。
  - **B11** **三环棘轮防 SSRF + LAN 三类正控 + DNS rebinding + 跨 origin 白名单**：
    - 负控 1（`purpose: 'web_fetch'` 302 与 `purpose: 'llm_stream'` 307）：代理外网 `.invalid` → `127.0.0.1:<port>` / `169.254.169.254` / `100.100.100.200` → 抛 **`code === 'REDIRECT_TO_LOCAL_BLOCKED'`（`retryable === false`）**，回环目标计数 == 0；`llm_stream` 302 跳公网抛 `REDIRECT_NOT_FOLLOWED`；`llm_stream` `https→http` 307 抛 `REDIRECT_NOT_FOLLOWED`；
    - 负控 2（DNS rebinding + 零重试）：通过 `setOutboundTestHooks({ guardedLookup })` 模拟公网跨目标直连重定向域名解析出 `127.0.0.1` / `192.168.1.5` / `100.100.100.200`（覆盖 `all:true` 数组与单地址）→ per-chain Agent 原子抛 **`code === 'REDIRECT_TO_LOCAL_BLOCKED'`**（`retryable: false`），目标计数 == 0、上层重试次数 == 0；
    - **负控 3（公网 FQDN 首跳 DNS 翻转，防 X1）**：通过 `setOutboundTestHooks({ directLookup, guardedLookup })` 让 `evil.test` 第一次（hop 0）解析公网可达 mock，第二次若走 advisory 则回 `127.0.0.1`；mock 返回 `307 http://127.0.0.1:<port>` → 因公网形态 FQDN 固定 `RING_PUBLIC` 不走 advisory，必抛 **`code === 'REDIRECT_TO_LOCAL_BLOCKED'`**，回环目标计数 == 0，且断言 `directLookup` 对 `evil.test` 仅调用 1 次（证明 advisory 未触发）；
    - **正控 1（LAN 三条不误杀 + 终跳慢 body）**：通过 `setOutboundTestHooks({ directLookup, guardedLookup, directTlsCa })` 将 `nas.lan` / `nas` 解析至本机非回环私网 IP，分别验证：① `http://nas.lan:<P1>` → `308 https://nas.lan:<P2>`（显式非特权端口 HTTP→HTTPS 升级 + 终跳慢流 body 正常读完且无提前关闭）；② `nas:<P1>`→`nas:<P2>` 同 host 换端口；③ `nas`→`<本机私网 IP>` 主机名跳内网 IP —— 三条同属 `RING_PRIVATE` 全部放行成功，而 `nas`→`127.0.0.1` 或 `169.254.169.254`（ring 1→0）被拦 `REDIRECT_TO_LOCAL_BLOCKED`；
    - 正控 2（外网→外网跨 origin 白名单剥头）：代理外网 A → 307 代理外网 B（带 `Authorization`、`X-Goog-Api-Key`、`OpenAI-Organization`、`X-Custom-Secret`）→ 放行且目标 B 仅收到白名单传输头，4 个敏感/自定义头全部剥净。
  - **B12** 直连→代理重定向 + **直连与代理双路径 undici 超时兜底实测（含配置热重建）**：
    - 直连非回环目标 → `302` 至代理外网目标（首跳直连、第二跳切代理、白名单剥头）；
    - 通过双门禁 `setOutboundTestHooks({ fallbackTimeoutMs: 400 })` 分别对**直连与代理双路径**测慢响应头（`headersTimeout`）与慢响应体（`bodyTimeout`），均 `< 2s` 映射为 `OutboundError('TIMEOUT')`；再切换 `fallbackTimeoutMs` 确认旧 Agent 自动摘除重建。
  - **B13** 真实错误出口脱敏：带 userinfo 目标 URL 与非 2xx 回显假 `Bearer` 密钥响应体均被脱敏，不泄露至 `ProviderError`、消息体或日志。
  - **B14** Dispatcher 生命周期：活跃慢流进行中热切 resolver，旧流自然排空完成、新请求切新代理，`resetOutboundAgents()` 后无句柄/定时器残留。
- **C 组 · TypeScript `TypeChecker` AST 静态守卫（C1~C6，6 项）**：
  - 使用 `ts.createProgram` + `TypeChecker` 解析 `apps/server/src/**/*.ts`：
  - **C1** Import / Require / 动态导入守卫：除 `core/outbound.ts` 外，禁止静态 `import`、动态 `import()`、`require()` 引入 `undici`、`node:http`、`node:https`、`node:net`、`node:tls`、`node:dns`（精确白名单仅限 `main.ts` 入站监听与 `api/ws.ts` 入站 WS）。
  - **C2** 符号级调用/引用守卫：除 `core/outbound.ts` 外，禁止调用或解构/别名引用全局 `fetch`、`globalThis.fetch`、`globalThis['fetch']`、`const { fetch } = globalThis`、`new WebSocket`（通过 `TypeChecker` 精确区分全局 `fetch` 与成员 `.fetch`）。
  - **C3** 守卫正反例自检：合成违规代码（含 `const f = fetch; f(u)`、`updateChat(id, { rules: setSafeMode(true) })`）必红；合法 `web_fetch(u)` / `updateChat(id, { rules: setSafeMode(false) })` / 注释 / 字符串必绿。
  - **C4** `ollama.ts` 无裸拼 `${this.base(cfg)}` 进报错，且流式 `reader.read()` 位于 `try/catch` 内。
  - **C5** **Dekker 零 `await` + 捕获白名单 + 写口封死 + 测试钩子隔离守卫**：
    1. `roundControllers.set` / `activeEntryVisions.add` / `activeGates.add` / `activeTurns.set` 与紧随的 `isChatBraked(` 之间不存在 `AwaitExpression`；
    2. `currentBrakeEpoch(` 调用仅允许出现在白名单入口函数（`sendUserMessage`、`retryMessage`、`continueMessage` 及 `api/ext.ts` 开轮同步入口）；
    3. **刹车写口封死**：全生产目录禁止除 `engageChatBrake` 外调用 `setSafeMode(` 且第一参不为字面量 `false`、禁止除 `core/safe.ts` 与 `engageChatBrake` 外写 `safe_mode: true`、禁止除白名单（`engageChatBrake` / `POST /safe-mode` 关闭分支 / `PATCH /api/chats/:id` 分流分支）外调用含 `rules` 键的 `updateChat(`；
    4. **测试钩子隔离**：全 `apps/server/src/**/*.ts` 除定义处外禁止引用 `setOutboundTestHooks` / `setOrchestratorTestHooks` / `mintBrakeEpochForTest`。
  - **C6** **出站超时必填守卫**：非 `core/outbound.ts` 的每一处 `outboundFetch` / `outboundText` / `outboundJson` 调用均显式传入 `signal` 或 `timeoutMs`。

### 5.2 `scripts/accept-brake-abort.mjs`（21 项）

**统一真实断流判据**：mock HTTP 服务端在响应对象监听 **`res.on('close', () => { if (!res.writableFinished) recordAbortClose(performance.now()); })`**；**`buttonTs = performance.now()` 必须在发出 `POST /safe-mode` 请求之前获取**；断言严格写为 **`buttonTs <= closeTs && closeTs - buttonTs < ABORT_WINDOW_MS`**（`ABORT_WINDOW_MS = 1000`）。测试入口先执行判据自检（不按按钮让慢流自然完结，断言 `writableFinished === true` 且未触发断流记录），核心断流场景配负控：

- **D 组 · 红按钮主链路、写口收敛、竞态与防复活（D1~D12，12 项）**：
  - **D1** 单 agent 慢流中按红按钮（含不按按钮负控 + **走 `PODCHAT_PROXY` 代理断流变体**）→ `aborted.turns === 1`；mock 服务端 `buttonTs <= closeTs && closeTs - buttonTs < 1000`；消息落库 `status === 'aborted'` 保留半截文本；随后 1.5s 内 mock 总请求数不增长。
  - **D2** 多 agent 同子轮（A 慢流、B `queued`）→ 按红按钮后 A 断流中止、B 占位清理、mock 总请求 == 1。
  - **D3** 后台防新派发：先正控确认该群配置确实触发自动 `reflect`/`summarizeSession`；再跑慢流按红按钮 → 刹车后 0 新增后台请求。
  - **D4** `system_note` 与幂等：中断在途写 1 条可区分 note（诚实措辞「已发送中止信号」）；连按两次 `on: true` 第二次 `aborted.turns === 0` 且不重复写 note；空闲态按红按钮不写中断 note。
  - **D5** 群隔离：群 A 与群 B 并发慢流，仅群 A 按红按钮 → 群 A 真实断流 `< 1s`，群 B 正常 `done`。
  - **D6** 刹车态下对真实可重试/可续写消息调 `retry` 与 `continue` → 均返 `409` + `code: 'SAFE_MODE'`，0 占位创建、0 LLM 调用。
  - **D7** 快速 `on → off` 集成用例：群 A 慢流/排队中按 `on: true` 后 50ms 立刻 `on: false` → 旧轮绝不复活派发下一 speaker 或排队轮次，mock 服务端 0 新增旧代请求，已落库用户消息仍在库且不自动补跑。
  - **D8** 先注册后校验入口识图竞态：群 A 卡在 `sendUserMessage` 入口可控慢识图时按红按钮并迅速解除 → 识图真实断流脱身、不建占位、不开轮、mock 服务端 0 新增旧代请求。
  - **D9** `PATCH /api/chats/:id` 统一写口闭环：慢流进行中通过 `PATCH /api/chats/:id` 将 `rules.safe_mode` 设为 `true` → 同样走 `engageChatBrake`，触发 `< 1s` 真实断流与 `brakeEpoch` 推进。
  - **D10** 解除刹车后发新消息，该群完全恢复正常流式回复。
  - **D11** **`BrakeEpoch` 全 6 准入点逐一表驱动（单元 + 暂停点集成，杀掉任意漏检变异）**：
    - ① 表驱动集成：通过双门禁 `setOrchestratorTestHooks({ beforeAdmit })` 逐一覆盖全部 **6 个准入点**（`sendUserMessage`、`visionEntry`、`dequeue`、`runGate`、`runTurn`、`forcedSpeaker`）：在每个点暂停于「已捕获 `oldEpoch`、尚未注册进活跃表」的 `await` 缝隙，执行 `on` → `off`（扫表杀不到且 DB 已恢复 `safe_mode = false`）再放行 → 全部 6 点均 0 新增网络请求、0 占位创建、0 副作用；
    - ② 单元直调：`on→off` 后携旧 `BrakeEpoch` 直调 `runTurn` / `runGate` / `runForcedSpeaker` → 全部立即返回中止、0 请求。
  - **D12** **独立单跑 `retryMessage` / `continueMessage` 在途断流（击中 `abortTurnsForChat` 独立链，防 X2）**：
    - 慢流 `retryMessage` 与慢流 `continueMessage` 各一例（两者不经 `sendUserMessage` 的 `roundControllers`），在途按红按钮 → `aborted.turns === 1`、mock 服务端 `buttonTs <= closeTs && closeTs - buttonTs < 1000`、消息落库 `status === 'aborted'`（含不按按钮负控）。
- **E 组 · Gate / 工具 / Ollama / 视觉单飞与首因（E1~E9，9 项）**：
  - **E1** **`runGate` 刹车断流与纯行为副作用断言（不新开生产导出）**：配用途档 mock + 房间档 mock，用途档慢响应时按红按钮 → mock 服务端真实断流 `< 1s`、`aborted.gates === 1`，并断言：① 返回值 `{ speak: false, aborted: true, reason: 'safe_mode_aborted' }`（未 fail-open）；② **解除刹车后立刻触发下一轮 Gate，请求直接命中用途档 mock（计数 +1）、房间档 mock 计数始终为 0**（纯行为实证用途档未被 `markUtilityFailure` 误熔断且未回退房间档）；③ 0 占位消息创建。
  - **E2** 工具循环执行慢 `web_search`/`web_fetch` 时按红按钮 → mock 搜索服务端真实断流 `< 1s`，不报「搜索超时」、不回灌模型、不发下一跳 LLM。
  - **E3** Ollama 慢 NDJSON 流途中按红按钮 → mock Ollama 服务端真实断流 `< 1s`，`reader.read()` 转 `ProviderError('ABORTED')`；另测非取消读流断连 → 转 `ProviderError('STREAM')`。
  - **E4** 视觉单飞引用计数（单等待者）：单群慢识图按红按钮 → mock VLM 真实断流 `< 1s`，不记账、不写缓存、`unhandledRejection === 0`。
  - **E5** 视觉单飞引用计数（双群共享 · A 先 B 后）：群 A 先发起、群 B 加入（mock VLM 收 1 请求）→ 群 A 按红按钮立刻脱身，底层不断流，群 B 正常完成识图与回复，`unhandledRejection === 0`。
  - **E6** 视觉单飞引用计数（双群共享 · B 先 A 后 + 全退）：群 B 先发起、群 A 加入，两者先后按红按钮 → 最后一人退出时 mock VLM 真实断流 `< 1s`，`unhandledRejection === 0`。
  - **E7** 视觉单飞归零后立即同键重入：归零中止后立即同键发起新识图 → 新任务正常完成，不被旧任务 `finally` 误删，`unhandledRejection === 0`。
  - **E8** `prepareVisionForTurn` 阶段按红按钮 → 不发孤立 `stream_end`，空体占位走 `abortPending` 清理，不进 L1、不卡摘要水位线。
  - **E9** 超时首因区分：先触发内部搜索超时再随后按红按钮 → 仍准确归类为超时（`abortCause === 'timeout'`），不误判外部取消。

### 5.3 可复现变异验证、回归与收尾闸

- **可复现变异验证（落地证据贴入交接文档）**：
  - 变异 ①（**常驻 isolate 回归** + 交接记录）：跳过 `isChatBraked` 的 `epoch` 比较 → D11 全 6 点必红；
  - 变异 ②（确认独立取消链）：分别注释 `abortTurnsForChat`（击中 **D12** 慢流 `retryMessage`/`continueMessage` 断流）与注释 `roundControllers` 扫表（击中 D2/D7）→ 各自必红；
  - 变异 ③：放回 `runGate` 刹车路径 `markUtilityFailure`（实施时同步核实熔断阈值确保实测必红）→ E1 解除刹车后命中用途档必红；
  - 变异 ④：删掉 `outboundFetch` 直连分支显式 `dispatcher` → B9 必红；
  - 变异 ⑤：去掉三环棘轮（把直连私网主机名首跳硬当公网）→ B11 LAN 三正控必红；以及把 `advisoryLookup` 放宽到无条件对所有主机名生效 → B11 负控 3（`evil.test` DNS 翻转）必红。
- **全量回归**：`node scripts/accept-parallel.mjs` 全绿（基线 142 套 / 4631 项 + 新增 2 套 / 48 项 = **144 套 / 4679 项**）；`accept-safemode` 42/42 零放宽；`accept-config-doc` 全绿。
- **便携包与安全检查**：`node scripts/accept-portable.mjs` 全绿 + 干净便携解包目录用内置 `node.exe` 实测直连与代理冒烟；发版前运行 `npm audit` 核查 `undici` 安全公告。
- **文档与收尾闸**：双端 `npm run typecheck` 0 错、`npm run build` + `dist/server.js` 重启冒烟、`accept-count` 0 漂、`check-promises` 0 违规、`check-closeout` 14/14，同步更新 `docs/specs/` 与 `KNOWN-ISSUES`（刹车新语义 + 代理模式下下游 DNS 残余边界）。

---

## 6. 待六月拍板清单（小克 / 小白已一致认可默认建议）

| # | 问题 | 默认建议 | 不拍就按这个跑 |
|---|---|---|---|
| 1 | 代理环境变量范围与 0 回归 | R3a 仅认 `PODCHAT_PROXY` / `PODCHAT_NO_PROXY` / `PODCHAT_PROXY_DISABLE` 三个变量，**默认不继承**系统标准 `HTTP(S)_PROXY` / `ALL_PROXY`（启动检测到系统变量打迁移 WARN） | 仅认 3 个 `PODCHAT_*` 变量 |
| 2 | 按钮前已派发的后台 `reflect` / `summarizeSession` | 选 A：按钮后禁止新派发 + 补 `Math.max(60s, turn_timeout_ms)` 超时；已发出的那次允许自然完结落库（不发言、不追加新出站） | 按选 A |
| 3 | 刹车态调用 `retry` / `continue` | 返回 `409 Conflict` + `{ code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' }`（已核前端自动弹错） | 返回 409 + `SAFE_MODE` |
| 4 | 生产依赖新增 `undici` | 精确锁定 `"undici": "8.14.1"`（MIT），加入 `build-dist.mjs` `external`，随便携包 `npm ci --omit=dev` 打包 | 锁定 `undici@8.14.1` |

---

## 7. 变更记录

- **v1（2026-12-13 20:15，by 知鱼）**：初稿，基于 v1.10.0 只读侦察报告完成 4 文件 6 处出站收口与 C13 刹车第三道闸设计。
- **v2（2026-12-13 20:36，by 知鱼）**：吸收小克 B1~B7 与小白 #1~#6，完成环境变量 0 回归收口、5 层状态机、逐跳手动重定向、全出口脱敏重构、Dekker + `brakeEpoch`、单飞引用计数与双侧验收改造。
- **v3（2026-12-13 21:11，by 知鱼）**：闭环 N1~N5 / G1~G5 五条阻塞及 S1~S10 建议，补核全仓 `.stream(`、`updateChat`、`api.ts:req()`、`SafeModeButton.tsx` 与 `accept-safemode.mjs`。
- **v4（2026-12-13 21:23，by 知鱼）**：闭环 V1~V4 阻塞项及全部建议。
- **v5（2026-12-13 21:37，by 知鱼）**：闭环第 4 轮 W1~W4 全部阻塞项及建议（`§0 / §0.1 / §3.1.2 / §3.1.4 / §3.1.5 / §3.3.1 / §3.3.2 / §5.1 / §5.2 / §5.3 / §7` 同步）：
  1. **W1 三环单向棘轮 + per-chain 一次性 Agent（§3.1.2 / §3.1.4 / §5.1 A1, B11）**：以 `RING_LOOPBACK(0) < RING_PRIVATE(1) < RING_PUBLIC(2)` 单向棘轮取代过窄的 `hostname:port` 豁免，保住 LAN 主机名 80→443、同 host 换端口、主机名→内网 IP 三类合法重定向零误杀；重定向直连跳改用 per-chain 一次性 `Agent`（lookup 闭包捕获链状态、违环抛带 marker `PODCHAT_SSRF_BLOCKED` 映射 `REDIRECT_TO_LOCAL_BLOCKED(retryable:false)`，链结束 `close()`）；补齐 `192.0.0.0/24`、`255.255.255.255`、组播及代理模式内网后缀保守拦截；B11 增 `directLookup` 钩子、LAN 三正控及零重试断言。
  2. **W2 B9 独立子进程环境代理对照正控（§5.1 B9 / §5.3）**：在独立 spawn 子进程带 `NODE_USE_ENV_PROXY=1` + 全量系统代理变量先做裸 `fetch` 对照（断言代理命中 ≥ 1），再测显式 `getDirectAgent()` 代理新增 0 / 目标 1，并把删显式 dispatcher 变异写入 §5.3。
  3. **W3 C5-3 写口守卫封死 `setSafeMode(true)` 与 `updateChat({rules})` 绕行（§2.2 / §5.1 C3, C5）**：保留 `safe.ts` 纯函数导出兼容 `accept-safemode` 42 项，同时 AST C5-3 封死生产代码绕过 `engageChatBrake` 调用 `setSafeMode(on≠false)` 或含 `rules` 的 `updateChat(`，并在 C3 加绕行正反自检。
  4. **W4 D11 全 6 准入点表驱动 + `BrakeEpoch` 品牌类型 + E1 纯行为断言 + 独立取消链变异（§3.3.1~3.3.2 / §5.2 D11, E1 / §5.3）**：`BrakeEpoch` 升级为品牌类型；D11 逐一表驱动全部 6 个准入点；E1 改为纯行为断言（解除刹车后下轮 Gate 直接命中用途档 mock、房间档计数不变）；明确双取消链分工并细分变异 ②~⑤。
  5. **其余建议同步落袋**：明确 `ProxyAgent` 取 `proxyTunnel: false` + B1 同时覆 HTTP absolute-form 与 HTTPS `CONNECT`（S1）；测试钩子强制 `PODCHAT_TEST==='1'` ∧ `DATA_DIR` 在 `tmp/` 双门禁 + 同进程起服务 + AST 禁生产引用（S4）；确认 `llm.turn_timeout_ms` 全局单值无抖动（S7）。
- **v5.1（2026-12-13 21:58，by 知鱼）**：闭环第 5 轮 X1/X2 全部阻塞与建议（`§0 / §0.1 / §3.1.2 / §3.1.4 / §3.1.5 / §5.1 / §5.2 / §5.3 / §7` 同步）：
  1. **X1 堵死公网 FQDN 首跳 DNS 翻转**：`advisoryLookup` 严格仅对直连私网形态主机名（单标签 / `.lan` / `.local` / `.internal` / `.home.arpa` / `.corp`）生效，所有公网形态 FQDN 固定 `RING_PUBLIC` 不查 DNS；`floorRing` 永有明确初值（默认 `RING_PUBLIC` 绝不 `undefined`）；链路本地与云元数据（`169.254.0.0/16`、`fe80::/10`、`100.100.100.200`）升入 `RING_SENSITIVE_LOCAL(0)`；per-chain Agent 在 `finally` 统一调优雅 `close()`；B11 补负控 3（`evil.test` DNS 翻转）、非特权端口 `P1→P2` + `directTlsCa` 及终跳慢 body 断言；变异 ⑤ 追加 advisory 无条件生效必红。
  2. **X2 补齐独立取消链验收与计数同步**：新增 **D12**（慢流 `retryMessage` 与慢流 `continueMessage` 在途断流），使变异 ② 注释 `abortTurnsForChat` 100% 必红；全稿计数同步为 **27 + 21 = 48 项 / 全量 144 套 4679 项**；B9 前置对照固定使用同一份 npm `undici.fetch`。
