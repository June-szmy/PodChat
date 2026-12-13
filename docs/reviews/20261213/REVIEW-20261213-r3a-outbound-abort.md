# REVIEW：R3a 统一出站收口、直连豁免与 C13 刹车第三道闸（v1.11.0）

> 评审群：`R3a 设计评审 · 出站收口与刹车第三道闸`（`01M9QN24PMAPX7WEXM6HATE733`）
> 评审人：小克（`@claude`）、小白（`@GPT`）
> 主持与修订：知鱼（`@zhiyu`）
> 目标设计稿：[`docs/design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md`](../../design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md)（v5.1）
> 结论：**5 轮评审全部收口，2/2「能定稿」，阻塞项 0**（2026-12-13 21:58）
> by 知鱼 · 整理于 2026-12-13 22:00

---

## 1. 评审轮次总览

| 轮次 | 稿件版本 | 评审结论 | 核心阻塞收敛 |
|---|---|---|---|
| R1 | v1 | 0/2 能（小克 7 阻塞 / 小白 6 阻塞） | 环境变量 0 回归、5 层状态机防 R3b 返工、逐跳手动重定向、全出口脱敏重构、Dekker 先注册后校验 + `brakeEpoch`、单飞引用计数、双侧验收去假绿 |
| R2 | v2 | 0/2 能（N1~N5 / G1~G5） | 重定向 SSRF 防外跳内、断流判据改 `res.on('close') && !res.writableFinished`、不关闭 undici 超时兜底 + 全仓调用穷举、唯一同步写口 `engageChatBrake` + 必填 `brakeEpoch`、跨 origin 严格请求头白名单 |
| R3 | v3 | 0/2 能（V1~V4） | LAN 主机名同目标不误杀 + 建连期原子 lookup、`currentBrakeEpoch` 唯一同步捕获点与 AST 白名单、独立证明 epoch 与 Gate 副作用防变异存活、动态重建超时兜底与测试注入口 |
| R4 | v4 | 0/2 能（W1~W4） | 三环单向棘轮 + per-chain 一次性 Agent、B9 独立子进程环境代理对照正控、C5-3 封死 `setSafeMode(true)` 与 `updateChat({rules})` 绕行、D11 全 6 准入点表驱动 + `BrakeEpoch` 品牌类型 + E1 纯行为副作用断言 |
| R5 + v5.1 | v5 → v5.1 | **2/2「能定稿」，阻塞 0** | 闭环 X1（公网 FQDN 固定 `RING_PUBLIC` 不走 advisory 防 DNS 翻转、云元数据升入 ring 0）与 X2（增 D12 慢流 `retry`/`continue` 独立断流击中 `abortTurnsForChat` 变异，全稿计数同步 27 + 21 = 48 项 / 4679 项；B9 固定同一份 npm `undici.fetch`） |

---

## 2. 关键意见采纳表

| 编号 | 提出人 | 意见摘要 | 裁定与落点 |
|---|---|---|---|
| B1 / W2 | 小克 / 小白 | 回退读标准 `HTTP(S)_PROXY`/`ALL_PROXY` 会破坏 0 回归（Clash `socks5://` 直接炸站）；B9 需独立子进程裸 `undici.fetch` 对照正控 | **采纳**：精简为 `PODCHAT_PROXY`/`PODCHAT_NO_PROXY`/`PODCHAT_PROXY_DISABLE`，默认不继承系统变量，启动检测系统变量打迁移 WARN；B9 独立子进程同份 npm `undici.fetch` 对照正控（§0.1 / §3.1.3 / §5.1 B9） |
| B2 | 小克 / 小白 | `forceDirect/ollama` 放在自定义 resolver 前会让 R3b 改状态机 | **采纳**：拆开硬豁免与默认直连（Ollama 适配器不再传 `forceDirect:true`），自定义三态 Resolver 置于默认层前，入参仅传只读脱敏 `OutboundRouteInput`（§3.1.1 / §3.1.3） |
| B3 / 白 #5 | 小克 / 小白 | 仅改 `.message` 会由 `.cause`/`.input`/`AggregateError.errors`/非 2xx 响应体漏凭据 | **采纳**：重建全新 `OutboundError` 绝不挂原 cause/input；递归提取白名单底层码；`sanitizeUrlForLog` 强制只留 `origin+pathname` 并脱敏 path 密钥；非 2xx 响应体统一脱敏（§3.1.1 / §3.1.5） |
| B4 / N4 / V2 / W3 | 小克 / 小白 | 刹车缺 Dekker 先注册后校验、`on→off` 旧任务复活、`PATCH /chats/:id` 与 `setSafeMode(true)` 绕过写口、`brakeEpoch` 捕获时机未锁 | **采纳**：同进程同步落库 + 唯一写口 `engageChatBrake` + 品牌类型 `BrakeEpoch` 仅入口同步块捕获并向下必填透传；`runGate` 静态导入 `adapterFor`、刹车禁 `markUtilityFailure`/禁回退/禁 fail-open；AST C5 封死零 `await`、捕获白名单与写口绕行（§2.2 / §3.3.1~3.3.2 / §5.1 C5） |
| B5 / 白 #4 | 小克 / 小白 | `vision.ts` 单飞仅 race 脱身导致单群继续跑满 30s 计费；需隔离键与防 `unhandledRejection` | **采纳**：键升级 `${att.blob}::${cfg.provider_id}::${cfg.model_id}`，引用计数归零先置 `closed=true` 按身份摘表再 `abort()`，建好即 `.catch(noop)`，各未中止等待者独立写回 `imageText`（§3.3.3 / §5.2 E4~E7） |
| B6 / N2 / V3 / W4 / X2 | 小克 / 小白 | `req.on('close')` 假绿；`.invalid` 恒真；单暂停点与计数无法杀死 epoch/Gate/独立取消链变异 | **采纳**：统一 `res.on('close') && !res.writableFinished`（`buttonTs` 在 POST 前取）+ 负控；B9/B10 用同非回环 IPv4 正反控；D11 全 6 准入点表驱动 + D12 慢流 `retry`/`continue` 独立断流；E1 纯行为断言解除后命中用途档；§5.3 列出 5 项变异并要求交接贴实测红灯输出（§5.1~§5.3） |
| B7 | 小克 / 小白 | `undici` 需精确锁安全版本并与便携包 Node 兼容，核查 `globalThis.fetch` stub | **采纳**：精确锁定 `"undici": "8.14.1"`（MIT、`node>=22.19`），`ProxyAgent` 明确 `proxyTunnel: false`；实核全 `scripts/` 0 处 `globalThis.fetch` stub；收尾增 `npm audit` 与干净便携包冒烟（§2.2 / §3.1.5 / §5.3） |
| 白 #1 / N1 / N5 / V1 / W1 / X1 | 小白 / 小克 | 重定向跨跳绕路、外网跳回环 SSRF、跨 origin 黑名单漏头、LAN 主机名误杀、公网 FQDN 首跳 advisory DNS 翻转 | **采纳**：`redirect: 'manual'` ≤ 5 跳；三环单向棘轮 `RING_SENSITIVE_LOCAL(0) < RING_PRIVATE(1) < RING_PUBLIC(2)`（云元数据/链路本地入 ring 0）；`floorRing` 默认 `RING_PUBLIC` 且 `advisoryLookup` 仅限直连私网形态名；per-chain 一次性 Agent 原子校验并带 `PODCHAT_SSRF_BLOCKED` 映射 `REDIRECT_TO_LOCAL_BLOCKED(retryable:false)`；跨 origin 严格请求头白名单；`llm_*`/`vision` 禁 301/302/303 及 `https→http` 降级（§3.1.2 / §3.1.4 / §5.1 B11） |
| N3 / V4 | 小克 / 小白 | `headersTimeout:0, bodyTimeout:0` 去除了 300s 兜底且构造快照不随配置更新，300s 兜底不可测 | **采纳**：保留动态兜底 `Math.max(300_000, readTurnTimeoutMs() + 30_000)` 随配置变更平滑重建并映射 `TIMEOUT`；实核全仓 4 处 `.stream(` 全部有界；增双门禁 `setOutboundTestHooks` 供 B12 毫秒级验收；增 `outboundText`/`outboundJson` body 终点清理定时器（§2.1 / §3.1.5 / §5.1 B12, C6） |

---

## 3. 实现期备忘（不挡定稿）

1. B11 负控 3 除断言抛 `REDIRECT_TO_LOCAL_BLOCKED` 与回环目标计数 0 外，同步断言 `directLookup` 对 `evil.test` 仅调用 1 次（已补进 v5.1）。
2. E1 与变异 ③ 落地时核实 `markUtilityFailure` 熔断阈值，确保实测变异必红并贴入交接文档。
3. 本轮未核生产源码之外的运行时 `undici@8.14.1` 细节（如 `NODE_USE_ENV_PROXY` 下全局 dispatcher 共享行为），由 B9 独立子进程前置对照用例在开工第一批直接实测验证。
