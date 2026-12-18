# DESIGN：R3b 代理配置 UI、凭据信封加密与按 provider 覆盖（v1.12.0）

> 基线：**v1.11.0 / schema v14 / 144 套 4679 项全绿、对账 0**（2026-12-18 实测；服务 2333 在线；`/api/health` = `version 1.11.0 / schema 14`）
> 状态：**v2.1 定稿（2026-12-18）** —— 2 轮 3 人（小克 / 小嘎 / 小白）3/3「能」，阻塞项 0；六月 12:37 点头。待拍板：§6 的 10 条（不拍按建议默认）
> 评审：[`docs/reviews/20261218/REVIEW-20261218-r3b-proxy-config.md`](../../reviews/20261218/REVIEW-20261218-r3b-proxy-config.md)（2 轮 3 人；采纳表见该文件）
> 上游：[`docs/plans/20261211/PLAN-20261211-remaining-roadmap.md`](../../plans/20261211/PLAN-20261211-remaining-roadmap.md) §1.2 B2、§4 R3；[`DESIGN-20261213-r3a-outbound-abort-draft.md`](../20261213/DESIGN-20261213-r3a-outbound-abort-draft.md) §3.1 的 Layer 4 挂载点
> 上一轮：[`docs/handoff/HANDOFF-20261214-v1.11.0.md`](../../handoff/HANDOFF-20261214-v1.11.0.md)
> 前期输入：2026-12-18 R3b 只读摸底（Gemini Web / Neon 高，gemlatch `task_20261217_182625_fe8efa`，47 次工具调用，changed_files 为空）；本文按 v1.11.0 代码复核
> 六月原话：「先写设计稿吧」
> by 知理 · 初稿 2026-12-18 07:56 · v2 11:50 · v2.1 11:53

---

## 0. 一句话

把 R3a 在 Layer 4 预留的 `setOutboundProxyResolver` 接到落库配置：`设置 → 安全` 加一块「出站代理」（全局），`设置 → 供应商` 的 provider 表单加「代理覆盖」三态（跟随全局 / 直连 / 自定义代理）；非敏策略放 `settings.value_plain` 的一条 JSON，代理用户名/密码用现有信封加密存 `settings.value_enc` 的成对键（**schema 仍 v14，无 DDL**）；每次保存原子替换 snapshot，下一次解析（含在途请求的下一跳）生效，同时清空代理缓存；`PODCHAT_PROXY_DISABLE`、回环豁免、Ollama 默认直连、R3a 的 SSRF/脱敏/超时契约全部不动。

### 0.1 最需要评审的 5 条

1. **DB 在 Layer 4 的优先级与 Ollama 例外。** Layer 4 在 Layer 5 之前，DB 配置天然压过 `PODCHAT_PROXY`。本稿：有 per-provider 覆盖就按覆盖；没有覆盖的 `providerKind==='ollama'` 返 `inherit` 回落 Layer 5 的 `ollama_default`（不被全局 DB 代理劫持）；其它情况才看全局 DB，`inherit` 才交给 Env。需要挑：全局代理「看起来漏了 Ollama」是否可接受；per-provider `direct` 是否也要压过 Env。
2. **凭据的存储形态与生命周期。** 用 settings 的 `.auth` / `.auth.dek` 成对键 + 现有 `encryptSecret`/`decryptSecret`，零 DDL；代价是 `changePassphraseLocked`、`backupDb`、`deleteProvider` 三处都要按 scope 列举与清理。需要挑：settings 的通用遍历会不会误扫这两类键；导出/备份还有没有第二个漏口。
3. **运行时快照与热生效。** 不做请求级策略冻结：只装一个稳定的 resolver，每次调用读当前 snapshot（保存后原子替换）；保存成功后 retire 全部缓存 ProxyAgent，当前一跳 graceful 收完，下一跳/新请求用新配置；凭据不跨请求缓存、每次经当前 KEK 解密。需要挑：保存/改口令后旧在途的下一跳按新配置是否可接受；失败不降级。
4. **多代理连接池。** `activeProxy` 单槽必须改为按 proxyUrl 键控、带上限的 Map，否则两个 provider 各配一个代理会互相驱逐。需要挑：LRU 上限（本稿 16）与被摘除 agent 的在途请求边界。
5. **锁态与失败契约。** 未配凭据的代理在 vault 锁着时照用；配了凭据且锁着 → 新增 `PROXY_AUTH_LOCKED`（`retryable:false`），不静默直连；凭据写入在锁态回 423。需要挑：新增错误码，以及 UI 的锁态文案与保存按钮状态。

### 0.2 关键决定速查（草案 v1）

| 问题 | 决定 | 依据 |
|---|---|---|
| 配置落点 | 只借 `settings`：`outbound.proxy`（JSON，非敏）+ `outbound.proxy.auth.*`（成对密文）；**schema v14 不变** | `settings` 现值 `key/value_enc/value_plain`（`db/schema.sql:160-164`）；`crypto.sentinel` + `.dek` 已有同形成对键先例（`crypto/vault.ts:84-85`） |
| 凭据内容 | 仅 HTTP Basic 的 `username` + `password`，JSON 序列化后 `encryptSecret`；`url` 拒带 userinfo；`clearAuth` 显式清 | 现有信封加密；`extra_json` 会原样下发前端，不能放密码；不引入 SOCKS/NTLM/Kerberos |
| 路由优先级 | Layer 1→2→3 不变 → Layer 4：provider `direct/proxy` → 无覆盖的 ollama 返 `inherit` → 全局 DB `direct/proxy` → 其余 `inherit` → Layer 5 Env | `outbound.ts:834-920` 的层序；`PODCHAT_PROXY_DISABLE` 仍在 Layer 3 压过一切 DB 配置 |
| NO_PROXY | 复用 `noProxyMode: inherit / clear / replace`；默认 `inherit`；本稿不做 DB 与 Env 拼接的 merge | `OutboundResolverDecision` 只有这三种（`outbound.ts:60-68`） |
| 界面落点 | 全局放 `SecurityTab` 的「出站代理」块；per-provider 放 `ProvidersTab` 的编辑表单；**不加第 15 个页签** | SecurityTab 已有锁态与加密范围文案（`SecurityTab.tsx:120-130`）；14 个页签横滑（`settings/index.tsx:109-159`） |
| 热生效 | 稳定 resolver 每次调用读当前 snapshot；保存：事务写 DB → 原子换 snapshot → `resetOutboundProxyAgents()` → 下一次解析生效（含在途请求的下一跳），不重启 | `outboundFetchInternal` 的 `snapResolver` 是函数引用（`outbound.ts:1495-1499`、`:1683`）；resolver 读模块内 current snapshot，不做请求级冻结 |
| 连接池 | `activeProxy` 单槽 → `Map<proxyUrl, CachedProxyAgent>`，LRU 上限 16；保存/上锁时清空代理缓存；`resetOutboundAgents` 与测试钩子一并覆盖 | `outbound.ts:1062`、`:1118-1152` 的现状；不同 provider 用不同代理会 `retireDispatcher(old)` 互相驱逐 |
| 改口令 / 备份 / 删 provider | `changePassphraseLocked` 追加重包全部代理凭据 DEK；`backupDb()` 额外清掉代理凭据密文；删 provider 同清其覆盖与凭据 | `vault.ts:152-165` 现在只重包 providers；`core/backup.ts:28-29` 现在只剥 providers |
| 接口 | 新增 3 条：`GET/PUT /api/proxy-config` + `PUT /api/providers/:id/proxy` | 同 `/api/autolock`、`/api/search`、`/api/vision` 的 GET/PUT 设置组形态 |
| 错误契约 | 参数错 400；provider 不存在 404；锁态写凭据 423；运行期锁态读凭据 → `PROXY_AUTH_LOCKED`（新）且不降级；非法保存不落库 | 沿用 providers 的 423 口径（`routes/providers.ts:82-85,119-122`）与 Layer 4「抛错不降级」 |
| 验收 | 新增 `scripts/accept-proxy.mjs` **30 项**；全量 144 套 4679 项 → **145 套 4709 项**；`accept-outbound` 27 项不变 | 见 §5；数字以 `accept-count --write` 后对账为准 |

---

## 1. 目标 / 非目标

### 1.1 目标

1. **全局代理配置**：`设置 → 安全` 新增「出站代理」块：模式 `跟随环境变量 / 直连 / 使用代理`、代理地址、`NO_PROXY` 三态、可选的代理用户名/密码；保存后热生效。支持未配凭据的普通 HTTP 代理。
2. **按 provider 覆盖**：`设置 → 供应商` 的每个 provider 编辑表单加「代理覆盖」三态；支持 `跟随全局`、`直连`、`自定义代理`；provider 卡片能看出当前有没有覆盖。
3. **凭据信封加密**：代理用户名/密码只在被解锁的 vault 内解密；DB 文件、`GET /api/proxy-config`、`/api/bootstrap`、报错、日志里不出现明文；改口令后仍可解；备份里不残留密文。
4. **零返工接入 R3a**：只通过既有 `setOutboundProxyResolver` 与 `OutboundRouteInput` 工作，不改 `OutboundRouteInput` 的字段、不改 5 层顺序、不改 SSRF 棘轮、不新增环境变量。
5. **多代理并行可用**：两个 provider 配不同代理、并发请求时，不互相驱逐 `ProxyAgent`；热切换不重启，当前一跳由 graceful close 收完，下一跳/新请求用新配置。
6. **可验收**：30 条可执行断言覆盖决策矩阵、API 校验、信封加密生命周期、热生效与连接池；并同步既有侦察发现的三个守卫基线（route snapshot / settings_decls / CONFIG.md）。

### 1.2 非目标

- **不支持 SOCKS**（`socks*://`）、PAC、auto-detect、NTLM/Kerberos 代理认证；只接受 `http:`/`https:` 与一个可选的 `username/password`（HTTP Basic）。
- **不改** `PODCHAT_PROXY` / `PODCHAT_NO_PROXY` / `PODCHAT_PROXY_DISABLE` 的读取口径、默认不继承系统代理变量。
- **不改** Layer 1（目标 URL 校验）、Layer 2（loopback / forceDirect 硬豁免）、Layer 3（disable 闸）、三环 SSRF 棘轮、跨 origin 剥头、超时与脱敏逻辑。
- **不改** `OutboundRouteInput` / `OutboundResolverDecision` 的形状；不改 `providerId` / `providerKind` 的透传点。
- **不改 schema 版本**（保持 v14）；不新建表；不新增迁移。
- **不把代理配置存进 `providers.extra_json`**（那个字段经 `GET /api/providers`、`/api/bootstrap` 原样下发前端）。
- **不做**代理连通性测试按钮、自动测速、测速目标选择；也不在 R3b 新增独立的 loopback「停用代理」HTTP 口（仍走 `PODCHAT_PROXY_DISABLE`）。
- **不改** 现有 provider API key 的加密/掩码/写回语义（留空=保留、`****` 不回写）；代理凭据独立存、只回 `hasAuth`。
- **不改** `websearch.ts` 未合并 `prov.extra.headers` 的既有行为；不解决代理模式下远端 DNS 的既有 SSRF 残余边界。
- **不写代码、不跑实现**。本轮只用只读方式产稿。

---

## 2. 现状与约束（基于 v1.11.0 代码实测）

### 2.1 R3a 留下的契约

| 项 | 现状 | 位置 |
|---|---|---|
| 自定义 resolver 挂载 | `setOutboundProxyResolver(fn: OutboundProxyResolver \| null): void` 写模块单例 | `apps/server/src/core/outbound.ts:770-774` |
| resolver 形态 | `(input: OutboundRouteInput) => OutboundResolverDecision`，**同步**；不支持 Promise | `outbound.ts:70` |
| 只读入参 | `protocol / hostname / port / origin / purpose / providerId? / providerKind?`，`Object.freeze`；不带 path、query、chatId、redactSecrets | `outbound.ts:50-58`、`:858-866` |
| 三态决策 | `{action:'inherit'}` / `{action:'direct'}` / `{action:'proxy', proxyUrl, noProxyMode?:'inherit'\|'clear'\|'replace', noProxy?}` | `outbound.ts:60-68` |
| 调用时机 | 首跳前 `snapEnv` + `snapResolver`；第 0 跳用 `resolveProxyRouteWithSnapshot`；每个 3xx 重定向用同一快照再解析 `nextUrl` | `outbound.ts:1495-1499`、`:1683` |
| Layer 4 的错误处理 | resolver 抛错 → `OutboundError('RESOLVER_ERROR', ..., {retryable:false})`，**绝不降级** | `outbound.ts:869-878` |
| Layer 5 | `providerKind==='ollama'` → `ollama_default`（直连）→ `PODCHAT_NO_PROXY` → `PODCHAT_PROXY` → `none` | `outbound.ts:907-919` |
| Layer 2 / 3 | 回环 + `ctx.forceDirect` 硬豁免；`PODCHAT_PROXY_DISABLE` 在坏代理校验前短路 | `outbound.ts:844-854` |
| Agent 缓存 | `let activeProxy: CachedProxyAgent \| null` 为**单槽**；`getProxyAgent(proxyUrl)` 遇不同 url 就 `retireDispatcher(old)` 重建 | `outbound.ts:1062`、`:1118-1152` |
| 清理 | `resetOutboundAgents({forceAfterMs?})` 遍历缓存与 `drainingDispatchers` | `outbound.ts:1157-1198` |
| 脱敏 | `extractProxySecrets` 会把 proxyUrl 中的凭据并入脱敏列表；`sanitizeUrlForLog` / `sanitizeErrorText` 已在出口 | `outbound.ts:725`、`:1530-1532` |

**全仓 6 个出站运输点都带了 provider 身份**（4 文件）：

| # | 位置 | 调用 | providerId / kind |
|---|---|---|---|
| 1 | `providers/openai.ts:138-152` | `stream` | `cfg.id` / `cfg.kind` |
| 2 | `providers/openai.ts:350-359` | `listModels` / `test` | `cfg.id` / `cfg.kind` |
| 3 | `providers/ollama.ts:107-120` | `stream` | `cfg.id` / `'ollama'` |
| 4 | `providers/ollama.ts:211-220` | `listModels` / `test` | `cfg.id` / `'ollama'` |
| 5 | `core/vision.ts:361-383` | `callVision`（含 stickersuggest） | `prov.id` / `prov.kind` |
| 6 | `core/websearch.ts:172-187` | `callTool`（web_search / web_fetch 共用） | `prov.id ?? cfg.provider_id` / `prov.kind` |

例外：`GET /api/ollama/status` 在无 ollama 配置行时传虚拟 `id:'probe', kind:'ollama'`（`api/routes/providers.ts:218-231`）——`probe` 不会命中真实 provider 的覆盖；`kind:'ollama'` 又让它走本稿的「无覆盖 ollama 不劫持」分支。

### 2.2 配置、密钥与 UI 的现状约束

- **schema v14 已够用**：`settings(key TEXT PRIMARY KEY, value_enc BLOB, value_plain TEXT)`（`db/schema.sql:160-164`）；`getSetting(key) → {plain, enc|null}` / `setSetting(key, {plain?, enc?})`（`core/repo.ts:1734-1746`，同步读 SQLite）。`crypto.sentinel` 的密文与 `.dek` 就是用两条 settings 行成对存（`crypto/vault.ts:84-85`）。
- **信封原语**：`encryptSecret(kek, plaintext, aad)` 生成独立 32B DEK、AES-256-GCM 加密并 wrap DEK；`decryptSecret(kek, cipher, wrappedDek, aad)` 解包解密；`pack` 是 `iv|tag|data`（`crypto/envelope.ts:165-180`）。`keyring.peek()` 锁态抛错。
- **`changePassphraseLocked` 只重包 provider DEK**（`crypto/vault.ts:152-165`，`SELECT id, api_key_enc, key_dek_enc FROM providers`）；`rewrapped` 目前是「provider key 条数」，`SecurityTab.tsx:106` 的文案是「重新包裹了 N 条 provider key」——加入代理凭据后要改文案或改计数含义。
- **`backupDb()` 在备份副本里只清 providers 的密文列**（`core/backup.ts:28-29`：`UPDATE providers SET api_key_enc = NULL, key_dek_enc = NULL`）；未清 settings 里的路线是它没做过的事。
- **provider 写回语义**：`GET /api/providers` 解锁态把 `api_key` 掩为 `'****'`，锁态 null（`routes/providers.ts:66`）；`PUT /api/providers/:id` 用 `if (b.api_key)`，缺省/`""`/`null` 都是「保留旧值」，没有清空通道（`:118-126`）；若把 `'****'` 当明文提交会覆盖密文。
- **`providers.extra_json` 原样进 DTO**：`GET /api/providers`、`/api/bootstrap`、`toProviderDto`（`core/dto.ts:249`）都会下发；不能存代理密码或带 userinfo 的 URL。「非敏策略」可以经它走，但本稿统一放 `settings`，避开 extra 的合并逻辑。
- **settings 的既有读法**：配置项落 `settings` 表，通常由 `core/<domain>.ts` 做「写合法性校验 + 读坏值回落默认 + 运行时现读」（参考 `core/autolock.ts:23-49`）。除 `lan.enabled` 外均热生效。
- **前端结构**：`settings/index.tsx:109-159` 是 14 个横滑页签；`ProvidersTab.tsx:16-272` 是卡片列表 + 内联 draft 表单（`ProviderDraft` 见 `shared.tsx:115-126`，`extraBase` 无损合并见 `:52-55,220-229`）；`SecurityTab.tsx:14-403` 已有 locked 状态（`:120-123`）、「加密范围：仅 API key / 代理密码 / token」文案（`:130`）、改口令与 `<LanSection/>`（`:242-403`）。
- **三套既有静态守卫**：`accept-route-split` 严核 `scripts/fixtures/routes-snapshot.json` 的 **144** 条路由与域内顺序；`accept-settings-split` 严核 `components/settings/*.tsx` 的 **47** 个顶层声明（`scripts/fixtures/settings-decls.json`）；`accept-config-doc` 逐字节守 `docs/reference/CONFIG.md`（由 `scripts/gen-config-doc.mjs` 生成）。新增 3 条路由 + 新组件声明后，这三处必须同一次对齐；`outbound.ts` 行号变化后要重生成 CONFIG.md。
- **`main.ts:211` 的启动日志只读 Env**：`logOutboundStartupStatus()`（`outbound.ts:936-...`）不会知道 DB 配置。R3b 安装 resolver 后要另打一行只含「模式 / 覆盖个数」的日志（不含 URL、凭据）。

---

## 3. 方案设计

### 3.1 数据模型（零 DDL）

#### 3.1.1 策略（非敏）：`settings.value_plain`

新模块 `apps/server/src/core/proxy-config.ts` 定义并独占以下 key：

- `outbound.proxy` —— 一条 JSON：

```json
{
  "v": 1,
  "global": { "mode": "proxy", "url": "http://127.0.0.1:7890", "noProxyMode": "inherit", "noProxy": "" },
  "providers": {
    "p_abc": { "mode": "direct" },
    "p_def": { "mode": "proxy", "url": "http://127.0.0.1:7891", "noProxyMode": "replace", "noProxy": "api.internal" }
  }
}
```

- `mode ∈ 'inherit' | 'direct' | 'proxy'`；没有该键/没有 `global`/没有某个 provider 条目 = `inherit`。
- `url` 只在 `proxy` 模式有意义；保存时由 `validateProxyUrl` 规范化（`http:`/`https:`，拒 userinfo，缺 `://` 的提示沿用 Layer 5 同款口径）。
- `noProxyMode` 缺省 `inherit`；`replace` 时使用 `noProxy` 字符串，`clear` 等价于把有效 NO_PROXY 清空，`inherit` 用 `PODCHAT_NO_PROXY`。
- `v` 为未来迁移保留；本稿只写 1，读到未知 `v` 按 `inherit` 归一化。
- 读坏 JSON/类型不对的条目：归一为 `inherit` 并 `console.warn` 一次（不含原值）；不抛错打断启动。写入端永远先校验，不写坏值。

#### 3.1.2 凭据（密文）：`settings.value_enc` 成对键

按 scope 分四类 key（`scope` 是 `global` 或 `provider:<id>`）：

| key | value_enc 内容 |
|---|---|
| `outbound.proxy.auth.global` | `cipher`（`encryptSecret(...).cipher`，`pack` 过的 `iv\|tag\|data`） |
| `outbound.proxy.auth.global.dek` | `wrappedDek` |
| `outbound.proxy.auth.provider.<id>` | 同上，按 `provider:<id>` 的 AAD |
| `outbound.proxy.auth.provider.<id>.dek` | 同上 |

- 明文是 `JSON.stringify({ username, password })`；AAD 固定为 `outbound.proxy:auth:global` / `outbound.proxy:auth:provider:<id>`。
- 两条行都非空才算「已配凭据」；缺半行按未配凭据处理并 `console.warn`，`changePassphraseLocked` 跳过它；`value_plain` 恒为 NULL。
- 不把用户名放明文、也不在响应里回传用户名/掩码；公开接口只回 `hasAuth: boolean`。这样不会出现「`****` 当明文写回」的旧坑。
- 不缓存明文：resolver 每次需要代理（且该 scope `hasAuth`）才 `keyring.peek()` → `decryptSecret(...)` → 用 URL 的 `username/password` setter 拼出带认证的 `proxyUrl`；vault 自动上锁后下一次解析立刻受影响，且绝不静默直连。

### 3.2 路由决策（Layer 4 的纯函数）

`buildProxyResolver(snapshot: ProxyConfigSnapshot): OutboundProxyResolver` 是一个纯函数工厂，snapshot 只含 §3.1.1 的非敏策略；凭据按 §3.1.2 每次从 keyring/DB 现取。规则：

```
resolver(input):
  p = snapshot.providers[input.providerId]          // 无 providerId → undefined
  if p 且 p.mode == 'direct' → { action: 'direct' }
  if p 且 p.mode == 'proxy'  → proxy 决策（带该 scope 的凭据）
  if input.providerKind === 'ollama' → { action: 'inherit' }   // 由 Layer 5 给 ollama_default
  g = snapshot.global
  if g.mode == 'direct' → { action: 'direct' }
  if g.mode == 'proxy'  → proxy 决策（带 global scope 的凭据）
  → { action: 'inherit' }                           // 留给 Layer 5 的 Env 缺省
```

决策矩阵（非 loopback、未 `forceDirect`）：

| 配置 | providerKind | 结果 | reason |
|---|---|---|---|
| 任意（含 DB proxy）且 `PODCHAT_PROXY_DISABLE` 命中 | 任意 | Layer 3 直连 | `proxy_disabled` |
| 目标 loopback 或 `ctx.forceDirect` | 任意 | Layer 2 直连 | `loopback` / `force_direct` |
| provider `direct` | 任意 | 直连 | `custom_direct` |
| provider `proxy` | 任意 | 用该 URL | `custom_proxy` |
| provider `inherit` / 无覆盖 | `ollama` | `inherit` → Layer 5 | `ollama_default` |
| 无有效 provider 覆盖、global `direct` | 非 ollama | 直连（盖过 Env） | `custom_direct` |
| 无有效 provider 覆盖、global `proxy` | 非 ollama | 用该 URL（盖过 Env） | `custom_proxy` |
| 无有效 provider 覆盖、global `inherit` | 非 ollama | `inherit` → Layer 5 按原口径 | `env_proxy` / `no_proxy` / `none` |

要点：

- **DB 配置在 Layer 4，Env 在 Layer 5**；`global.direct` 的语义是「直连，忽略 `PODCHAT_PROXY`」，`inherit` 的语义是「不表态，交给 Env」。UI 文案按这两个语义写。
- **Ollama 的直连不是硬豁免**：R3a 特意让 ollama 的 `ollama_default` 留在 Layer 5，以便 R3b 的 Layer 4 覆盖；本稿只在「没有显式 provider `proxy` 覆盖」时让它回 `inherit`。给 ollama 配 provider `proxy` 就走代理；不配就仍直连，不受全局 DB proxy 影响。
- **不跨请求缓存凭据**。若该 scope 的 `hasAuth` 为真而 `keyring` 锁着，resolver 抛带标记的 `ProxyAuthLockedError`；`outbound.ts` 的 Layer 4 catch 把它转成 `OutboundError('PROXY_AUTH_LOCKED', '代理凭据已加密：请到「设置 → 安全」解锁后重试', {retryable:false})`（新增 `OutboundErrorCode`），**不返 `inherit`**、不改走直连。没有配凭据的代理不受锁态影响。一次解析结果中的带认证 `proxyUrl` 只存在于本次 `OutboundResolverDecision` 与对应 `ProxyAgent`；保存配置/上锁时随代理缓存一起清掉（§3.4）。
- **装/卸 resolver**：启动时（DB 打开之后、`main.ts:211` 的 `logOutboundStartupStatus()` 附近）读一次 snapshot → 只安装**一个稳定的** `buildProxyResolver` 闭包（`setOutboundProxyResolver(fn)`；空快照也装，返回 `inherit`）。每次保存成功只原子替换模块内的 `currentSnapshot`，**不换函数对象**：`outboundFetchInternal` 的 `snapResolver` 是同一个函数，但每次 hop 都读新 snapshot——**保存后的下一次解析（包括在途请求的下一跳）用新配置**；同时 `resetOutboundProxyAgents()` 把旧代理 agent 全部 retire（当前已发出的那一跳 graceful 收完）。不承诺请求级策略冻结。每次换 snapshot 后另打一行 `[outbound] DB 代理：global=<mode>, providerOverrides=<N>`（不含 URL/用户名/凭据）。
- `PODCHAT_*` 三变量的快照、坏代理校验、重试语义都不改。

### 3.3 凭据生命周期

#### 3.3.1 保存 / 清空 / 锁态

- `PUT /api/proxy-config` 对 global scope、`PUT /api/providers/:id/proxy` 对 provider scope，均接受：`{ mode, url?, noProxyMode?, noProxy?, username?, password?, clearAuth? }`。
- `mode` 只接受 3 个枚举；`proxy` 时 `url` 必填并规范化；`noProxyMode` 只接受 `inherit|clear|replace`；`replace` 且 `noProxy` 缺省视为空串。非法 → 400，**不修改任何一行**。
- 凭据三态：`username` 与 `password` 必须同时出现且非空 → 用当前 KEK 加密写入（`clearAuth:true` 同时出现 → 400）；`clearAuth:true` → 删掉该 scope 的 `.auth` 与 `.auth.dek` 两行；都不是 → 保留旧值。`mode` 的切换不隐式清凭据。
- 锁态：带凭据写入或 `clearAuth:true` 且 `keyring.locked` → 423 `LOCKED`（与 providers 同口径）；只改 mode/url/noProxy 的 PUT 不碰 keyring，锁态照常 200。
- `saveGlobalProxyConfig` / `saveProviderProxyConfig` 的**整个**「读 JSON → 改一个 scope → 写回 → 写/删凭据两行」都在同一个 `BEGIN IMMEDIATE` 事务内（不是先读后写）；两个 scope 并发保存、以及与 `changePassphraseLocked` 之间都由同一写锁串行化；失败整个回滚（不会出现 mode=proxy 配了但 DEK 没写、或反过来的状态）。
- commit 后：`swapProxySnapshot()` → `resetOutboundProxyAgents()` → `clearUtilityCircuits()`（与改 provider key 同口径，防止改代理前已熔断的 utility 缓存遮住新配置）；下一次 resolver 调用读新 snapshot。
- `PUT /api/providers/:id/proxy` 的 id 先在 `getProvider(id)` 确认存在（404），再写；body 里不认识的字段忽略（与现有 providers 路由一致）。
- 读取：`GET /api/proxy-config` 只给 `hasAuth`、不 return 用户名/密码/cipher/DEK。锁态也照样可以读非敏策略。

#### 3.3.2 改口令：`changePassphraseLocked`

- 在同一个 `BEGIN IMMEDIATE` 事务内（与保存配置互斥），除了现有 providers 的 `SELECT id, api_key_enc, key_dek_enc ...`，再枚举 `settings` 里 `outbound.proxy.auth.%` 的 `.auth` + `.auth.dek` 成对键：两条都非空的 scope 才处理；缺半行（坏数据）`console.warn` 并跳过。逐 scope：
  - 读 `.auth` cipher + `.auth.dek` wrappedDek；`unwrapDek(oldKek, wrappedDek, aad)` → `wrapDek(newKek, dek, aad)` → `UPDATE settings SET value_enc=? WHERE key=?`（只动 `.dek` 行；`.auth` 密文不动；`dek.fill(0)`）。
  - 任一条 `unwrapDek` 失败 → 抛错 → 现有事务 ROLLBACK（哨兵与所有已改的行都不落盘）。
- `rewrapped` 计数扩展为「provider 数 + proxy 凭据 scope 数」；`SecurityTab.tsx:106` 的「N 条 provider key」文案需同步改成「N 条密钥」（否则会误导）。
- 事务尾部现有「哨兵回读校验」保留；每条 proxy DEK 在 `wrapDek(newKek, ...)` 后立刻用 newKek `unwrapDek` 回读验证可解，失败即抛错并 ROLLBACK。

#### 3.3.3 备份、导出与删除

- `core/backup.ts` 的 `backupDb()` 在临时副本上，现有 `UPDATE providers SET api_key_enc=NULL, key_dek_enc=NULL` 之后，追加 **`DELETE FROM settings WHERE key LIKE 'outbound.proxy.auth.%'`**（`.auth` 与 `.auth.dek` 整行都删，不留空行）。只动备份副本，不动现库。
- `DELETE /api/providers/:id`：`deleteProvider`、`outbound.proxy` 里的 `providers[id]` 条目、`.auth/.auth.dek` 两行放在**同一个 `BEGIN IMMEDIATE` 事务**内（用不自行开事务的内层函数）；任一步失败全回滚（避免孤儿密文与下次撞 id 时的旧凭据复用）。
- `apps/server/src/core/exporter.ts` 本轮未读；导出要是会把 settings 全带出去，按同口径排除（列入 §7「未确认」）。`backupDb` 以外的别的备份/导出路径要在开工前 grep 全。
- 未要求「代理配置进便携包」之类的行为——settings 本在 DB 里，照旧跟 DB 走。

### 3.4 多代理连接池（`outbound.ts` 的最小改动）

现状 `activeProxy` 单槽（`outbound.ts:1062`）在多 provider 各配不同代理时会每切一次就把上一次的 `ProxyAgent` retire 并重建，既有并发流与连接复用都受影响。改法：

- `let activeProxy: CachedProxyAgent | null` → `const proxyAgents = new Map<string, CachedProxyAgent>()`；键 = 最终 `proxyUrl`（已带认证的串）。
- 命中条件仍是 `proxyUrl ===`、`fallbackMs ===`、`hooksRef ===`；不满足该项时只 retire 该项再建。
- 上限 16（LRU；命中就 delete+set 重插到尾部）；超限时取最老的一项 `retireDispatcher(old)`。`retireDispatcher` 继续沿用现实现的「放进 drainingDispatchers 等 close()」。
- `detachCachedAgents()` / `resetOutboundAgents()` 遍历 Map 的全部 value；测试钩子（`hooksRef` 变）触发的重建按项处理。
- 模块不新增按 URL 的对外查询；只为验收新增只读的 `getOutboundProxyAgentStats(): { size: number; created: number; evicted: number }`（无 URL/无凭据，且只在 `PODCHAT_TEST==='1'` 时返回数值；其余环境返回 0）。
- 任何一次保存成功（含 `clearAuth`、改 URL）后都调用 `resetOutboundProxyAgents()`：清空 Map 并对全部旧 `ProxyAgent` `retireDispatcher`（graceful close；当前这一跳收完，下一跳/新请求按新 snapshot 建新 agent）。`vault.lock()` / 自动锁也调用它（只清代理缓存，不动 direct agent）。这样带认证信息的 proxyUrl 不会长期留在 Map key / `ProxyAgent` 里。

### 3.5 HTTP API 与校验

新增 3 条路由（`system.ts` 放全局配置，`providers.ts` 放 provider 覆盖，沿用各自域）：

| 方法 | 路径 | 请求体 | 成功响应 |
|---|---|---|---|
| GET | `/api/proxy-config` | — | `{ global: PublicProxyConfig, providers: Record<id, PublicProxyConfig> }` |
| PUT | `/api/proxy-config` | `ProxyConfigInput`（global） | `{ ok:true, global: PublicProxyConfig }` |
| PUT | `/api/providers/:id/proxy` | `ProxyConfigInput` | `{ ok:true, providerId, config: PublicProxyConfig }` |

```ts
type ProxyMode = 'inherit' | 'direct' | 'proxy';
interface PublicProxyConfig {
  mode: ProxyMode;
  url: string | null;                    // 规范化后的地址，永不带 userinfo
  noProxyMode: 'inherit' | 'clear' | 'replace';
  noProxy: string;                       // 仅 replace 时有意义，其余 ''
  hasAuth: boolean;
}
interface ProxyConfigInput {
  mode: ProxyMode;
  url?: string;
  noProxyMode?: 'inherit' | 'clear' | 'replace';
  noProxy?: string;
  username?: string;
  password?: string;
  clearAuth?: boolean;
}
```

- 校验顺序：mode → 若 proxy 则 `validateProxyUrl(url)` → noProxyMode → 凭据成对/clearAuth → provider 存在性（per-provider 路由）。任一失败 400/404，**不写库**。
- `validateProxyUrl` 现在是 `outbound.ts:805` 的私有函数；改为 `export`（或导出同实现的 `normalizeProxyUrlInput`），保存校验与 Layer 5 运行期校验同源，**不复制规则**。对 `proxyUrl` 的 userinfo 一律拒绝（`URL_USERINFO_FORBIDDEN`），故 UI 必须用独立的用户名/密码框。
- `GET` 不回传用户名（只 `hasAuth`），也不回传 `'****'` 掩码。
- `/api/bootstrap` 不加代理配置（前端打开「安全」「供应商」时按需 GET `/api/proxy-config`；不把凭据状态塞进全局首屏）。
- 既有 provider 路由都不改；`toProviderSafe` 不加字段。
- 静态守卫：routes-snapshot 144 → **147**（精确 3 条：`system.ts` 2 条全局、`providers.ts` 1 条 per-provider）；同域的注册顺序按上表保持；`accept-settings-split` 的 settings 顶层声明基线随新组件按实际新增登记（原 47 条逐条仍要查，不放宽旧基线）。

### 3.6 前端 UI

**全局（`SecurityTab` 尾部、`<LanSection/>` 之前）**：新内联块「出站代理」（用不新增顶层声明的方式挂，或新文件 + 更新 settings-decls fixture）：

- 模式三选：`跟随环境变量`（默认）/ `直连（忽略环境代理）` / `使用代理`。
- `使用代理` 时显示：代理地址（placeholder `http://127.0.0.1:7890`）、NO_PROXY 模式（跟随环境变量 / 自定义 / 不用）、NO_PROXY 文本。
- 凭据区：用户名、密码（type=password）；`hasAuth` 时显示「已保存；留空不改」与「清除已保存凭据」勾选；锁态（bootstrap 的 `lock.locked`）显示「vault 已锁定，解锁后才能保存 / 更换凭据」并把凭据输入置灰。保存按钮走 `PUT /api/proxy-config`，成功后重取 `GET /api/proxy-config`，失败按 400/423 文案显示。
- 一段说明只写现状：`回环地址永远直连；Ollama 默认直连，除非在供应商里单独配代理；不支持 SOCKS。`

**按 provider（`ProvidersTab` 的 draft 编辑表单内）**：

- 在现有字段下加「代理覆盖」三选：`跟随全局`（默认）/ `直连` / `自定义代理`。
- 选「自定义代理」时复用同一套 `ProxyFields` 子组件显示 URL / NO_PROXY / 用户名 / 密码 / hasAuth 提示；保存走 `PUT /api/providers/:id/proxy`。提交 provider 其余字段的现有 `PUT /api/providers/:id` 不改。
- 每个 provider 卡片上用 badge 标 `代理：直连` / `代理：自定义`（`跟随全局` 不标或灰标）；数据来自 `GET /api/proxy-config` 的 `providers` map。
- 保存顺序：先 `PUT /api/providers/:id/proxy` 成功再 `PUT /api/providers/:id`？两条接口互不依赖；界面按现有 `refreshStore` 后重取 `/api/proxy-config`。**不允许**把 `'****'` 写进 `proxy.username/password`；proxy 的 `hasAuth` 只用于 UI 占位。
- 新增的 fetch 函数放 `apps/web/src/lib/api.ts`（`getProxyConfig` / `putProxyConfig` / `putProviderProxy`）。`ProviderDraft` 不含 proxy 字段（避免与 `extra_json` 混在一起）。

### 3.7 改动文件清单（病灶 → 改法 → 断言）

| 文件 | 病灶 / 缺口 | 改法 | 能红断言 |
|---|---|---|---|
| `apps/server/src/core/proxy-config.ts`（新） | 没有 DB 策略读取、校验归一、resolver 工厂 | 导出 `readProxyConfigSnapshot` / `buildProxyResolver` / `installProxyResolver` / `saveGlobalProxyConfig` / `saveProviderProxyConfig` / `clearProviderProxyConfig` / `listProxyAuthScopes` / `getProxyPublicView`；`validateProxyUrl` 从 outbound 导出复用 | §5 #1–#11、#16、#25 |
| `apps/server/src/core/outbound.ts` | `activeProxy` 单槽；没有 `PROXY_AUTH_LOCKED` 错误码；`validateProxyUrl` 私有 | Map + LRU 16 + 统计；新增 `resetOutboundProxyAgents()`；`OutboundErrorCode` 加 `PROXY_AUTH_LOCKED`；Layer 4 catch 把带标记的失败转该码；导出 `validateProxyUrl`；`resetOutboundAgents` 遍历 Map | §5 #7、#11、#19、#21、#27 |
| `apps/server/src/crypto/vault.ts` | 改口令只重包 providers DEK | `changePassphraseLocked` 追加遍历 proxy auth `.dek`（跳过缺半行）、同事务新旧 KEK 重包 + 回滚；`rewrapped` 含二者 | §5 #22 |
| `apps/server/src/core/backup.ts` | 备份只清 providers 密文 | `backupDb` 临时副本追加 **DELETE** `outbound.proxy.auth.%` 整行 | §5 #23 |
| `apps/server/src/api/routes/system.ts` | 没有 global proxy API | `GET/PUT /api/proxy-config` | §5 #12–#16、#18、#20 |
| `apps/server/src/api/routes/providers.ts` | 没有 per-provider proxy API；删 provider 不清覆盖 | `PUT /api/providers/:id/proxy`；`DELETE` 与 provider 行删除同事务清覆盖与凭据 | §5 #15、#24 |
| `apps/server/src/main.ts` | 启动不装 DB resolver，日志不知道 DB | DB 初始化后 `installProxyResolver()`，打只含模式/个数的状态行 | §5 #1、#25 |
| `apps/web/src/components/settings/SecurityTab.tsx` | 没有全局代理表单 | 加「出站代理」块（复用 `ProxyFields`） | §5 #30 的 UI fixture |
| `apps/web/src/components/settings/ProvidersTab.tsx` | 没有代理覆盖表单 | 加三选 + `ProxyFields` + 卡片 badge | §5 #30 |
| `apps/web/src/lib/api.ts` | 无三个请求函数 | `getProxyConfig` / `putProxyConfig` / `putProviderProxy` | §5 #30 |
| `scripts/accept-proxy.mjs`（新） + `scripts/lib/suites.mjs` | 没有这个覆盖 | 以下 30 项；登记后 `accept-count --write` 重写 SUITES | §5 全 |
| 三套守卫基线 + docs | 行号 / 计数随新路由与新组件变 | 更新 `scripts/fixtures/routes-snapshot.json`（144→147）、`settings-decls.json`（按新增项）、`docs/reference/CONFIG.md`（生成）；`accept-count` 后 0 漂 | §5 #30 |

### 3.8 实施分批（不进同一批验收）

1. **纯策略层**：`proxy-config.ts` 的数据/归一/工厂 + outbound 导出 validate + `buildProxyResolver` 的矩阵断言（不碰 UI/路由/vault）。
2. **凭据与生命周期**：加密存储、锁态、`changePassphrase`、`backupDb`、删除清理、`PROXY_AUTH_LOCKED`。
3. **连接池**：Map/LRU、stats、reset。
4. **API + UI**：3 条路由、SecurityTab/ProvidersTab、静态守卫对齐。
5. **收尾**：accept-count、全量、文档、交接（遵循 lifecycle §9；本稿不写工时）。

**可砍线 A（首轮三人都提，收）**：第一刀只上「全局 direct/proxy、无凭据、SecurityTab」——不改 `activeProxy` 单槽；第二刀再加凭据信封、per-provider、Map/LRU。整份 DESIGN 仍按全量 R3b 评审。

---

## 4. 迁移 / 回滚

- **零迁移**：没有 `outbound.proxy*` key 的库 = 全部 `inherit`，与 v1.11.0 行为相同；老库直接开，schema 仍 v14。
- **降级**：旧代码读 v14 库时忽略未知 settings 键；`PODCHAT_*` 环境变量路径照旧，但 DB 代理在旧版本不生效。不需要回滚 db。
- **行为回滚**：把 global 设 `inherit` 并逐 provider 设 `inherit`（或删 `outbound.proxy`、`outbound.proxy.auth.*`）；不会破坏 provider API key（两套 AAD 与存放位置不同）。
- **应急**：`PODCHAT_PROXY_DISABLE=1` 在 Layer 3 短路（在读 DB 配置之前、也在 validateProxyUrl 之前），可在坏代理保存后先恢复所有出站直连。DB 配置坏到读不进来时读侧归一为 `inherit`，回 Layer 5。
- **改口令失败回滚**：新增的 proxy DEK 重包在现有 `BEGIN IMMEDIATE` 内，失败 ROLLBACK，不留「部分 provider 用新 KEK、proxy 仍用旧 KEK」的状态。
- **备份文件**：`backupDb()` 的副本 DELETE 掉 `outbound.proxy.auth.%` 整行；恢复后代理凭据需重新录入（`hasAuth=false`），现有 provider key 的恢复语义不变。

---

## 5. 验收标准（可执行断言，先红后绿）

新增 `scripts/accept-proxy.mjs`（**30 项**；登记 `scripts/lib/suites.mjs`），并用现有 `scripts/lib/isolate.mjs` 的临时数据目录 + `setOutboundTestHooks`（双门禁）起 mock provider/代理。基线：**144 套 4679 项** → **145 套 4709 项**（`accept-count --write` 后以实际对账为准）。以下编号即断言序号。

**A. 路由矩阵（#1–#11）**

1. 没有 `outbound.proxy` 与 `outbound.proxy.auth.*` 时，非回环目标在 `PODCHAT_PROXY` 下仍返回 `env_proxy`，无 Env 返回 `none`；`accept-outbound` 的 27 项全绿（零配置回归）。
2. global `proxy`（非 ollama、无 provider override）→ `custom_proxy`，proxyUrl 为配置值。
3. global `direct` + `PODCHAT_PROXY` 已设 → `custom_direct`（DB 直连压过 Env）。
4. provider `direct` + global `proxy` → `custom_direct`（per-provider 优先）。
5. provider `proxy` + global `direct` → `custom_proxy`，用 provider 的 URL。
6. provider `inherit` → 回落到 global 的 proxy/direct；global 也 `inherit` → 回落到 Env。
7. ollama（无覆盖）+ global `proxy` → `ollama_default` 直连，mock proxy 0 连接。
8. ollama 显式 provider `proxy` → 走该代理（`custom_proxy`）。
9. `PODCHAT_PROXY_DISABLE=1` + global `proxy` → `proxy_disabled` 直连，mock proxy 0 连接。
10. 回环目标 / `ctx.forceDirect` 在 global proxy 下仍直连（`loopback` / `force_direct`）。
11. `noProxyMode: inherit/clear/replace` 各一条：inherit 用 `PODCHAT_NO_PROXY`；clear 忽略 Env NO_PROXY；replace 用条目自己的 `noProxy` 且命中 `matchesNoProxy` → `no_proxy` 直连。

**B. API / 校验 / 锁态（#12–#20）**

12. `PUT /api/proxy-config` 的 `url` 为 `socks5://...` 或畸形 → 400，读完前后 settings 不变。
13. `url` 带 `user:pass@` → 400，不落库。
14. 非法 `mode` / `noProxyMode`、`proxy` 模式缺 `url` → 400；`username` 和 `password` 只给一个 → 400。
15. `PUT /api/providers/p_missing/proxy` → 404。
16. `GET /api/proxy-config` 的 public 形状只有 `mode/url/noProxyMode/noProxy/hasAuth`；body/响应里不存在 `password`、`username`、`value_enc`、`'****'`。
17. vault 锁着：带 `password` 的 PUT → 423；只改 `mode/url/noProxy` → 200（不碰 keyring）。
18. `clearAuth:true` → `hasAuth:false`、`.auth/.dek` 两行不存在；下一次请求不发送 `Proxy-Authorization`；`clearAuth` 与 username/password 同时出现 → 400。
19. 无凭据的代理在 vault 锁着时照常成功；带凭据的代理在锁态 → 错误 `PROXY_AUTH_LOCKED`、`retryable:false`，**无**静默直连、**无** Env 回退；负控：直连口/Env mock 0 命中，错误码不是其它；文案含「解锁后重试」。
20. 用唯一 canary 串（如 `R3B-PROXY-CANARY-<uuid>`）作 username/password 保存（解锁态）后，DB 原始字节、日志、API 响应都 0 命中该串；`GET /api/proxy-config` 只 `hasAuth:true`。

**C. 加密生命周期（#21–#24）**

21. 用错误 AAD 或篡改 `.auth` cipher / `.dek` 后 `decryptSecret` 必失败；正确 scope 才解出 `{username,password}`。
22. `POST /api/passphrase` 改口令后：既有 provider API key 与新 proxy 凭据都能解；`rewrapped` 计数含二者；旧口令解锁失败；事务失败时回滚（可用注入让一条 unwrap 失败断言全回滚）；两个 scope 并发保存 + 改口令交错时写锁串行、无丢条目/半新半旧。
23. `backupDb()` 产物的 SQLite 里 `outbound.proxy.auth.%` **0 行残留**（DELETE 整行，不是置 NULL）；原库仍能解密，`hasAuth` 不变；拿备份副本走改口令不因半行炸。
24. `DELETE /api/providers/:id` 后该 provider 的 `providers[id]` 配置与两条 auth 行都消失，其他 provider 不受影响；同事务——注入失败时 provider 也还在（全回滚）。

**D. 热生效 / 并发 / 守卫（#25–#30）**

25. 运行中的服务保存 global 代理 URL 后，**不重启**下一次请求就打到新 mock 代理（旧 0 新增）；下一次出站前 `resolveProxyRoute` 的决议变。
26. 慢流在途：旧请求（慢 stream / 带重定向）在保存新配置后，**当前一跳 graceful 收完不被打断**，下一跳/新请求按新 policy（含新 host）；mock 同时记录 host+path；旧 ProxyAgent 被 retire。
27. 两个 provider 各配不同 mock 代理、并发 20 次交替请求：两个代理都收到正确目标；`getOutboundProxyAgentStats()` 的 `created === 2`、`evicted === 0`。LRU 顺序：测试钩子把上限设小（或造 17 个 URL），按 A/B/A/C 访问后应淘汰最久未用的 B，再访问 B 会新建（created +1）——不能只断言 evict>0。
28. `accept-outbound` 27 项不变、`accept-brake-abort` 21 项、既有关键套件与全量都绿（无回归）。
29. `npm run typecheck` 双端 0；`npm run build` + dist 重启后 `/api/health` = `version 1.12.0 / schema 14`，vault 解锁后保存/读回代理配置成功。
30. 三套守卫对齐：`accept-route-split` 的 snapshot 144 → 147（3 条新路由）；`accept-settings-split` 新声明按实际登记而旧 47 条仍查；`accept-config-doc` 重生成 CONFIG.md 通过；`accept-count` 0 漂；`check-promises` / 收尾断言 14/14。

---

## 6. 待六月拍板（每项带建议默认；不拍就按「建议」评审）

| # | 问题 | 建议 / 不拍就按这个跑 |
|---|---|---|
| 6.1 | 全局代理 UI 放哪：新页签 / SecurityTab / ProvidersTab 顶部 | **SecurityTab 底部「出站代理」块**；per-provider 在 ProvidersTab 表单。理由：锁态提示与加密范围已在该页，14 页签不增。 |
| 6.2 | DB 配置与 Env 的优先级 | **Layer 3 disable > Layer 2 回环/force > 所有 DB 覆盖 > Env（PODCHAT_PROXY）**；`inherit` 才落 Env；把这些写进 UI 文案。 |
| 6.3 | 全局 DB proxy 是否也劫持 Ollama | **不**：无 per-provider 覆盖的 ollama 保持 `ollama_default` 直连；要让它走代理就在该 provider 上显式选「自定义代理」。 |
| 6.4 | NO_PROXY 合并 | 不自动 merge；支持 **inherit / clear / replace** 三态（复用现有 `noProxyMode`），默认 `inherit`。 |
| 6.5 | 凭据的录入与存储 | **用户名 + 密码分框、两条都加密**；URL 不允许带 userinfo；`clearAuth` 显式清；`mode` 不改凭据。 |
| 6.6 | vault 锁着时的行为 | 非敏配置可改；写凭据 423；**有凭据的代理在锁态报 `PROXY_AUTH_LOCKED`、不降级**；无凭据代理不受影响。文案：「请到『设置 → 安全』解锁后重试」；`retryable` 仍为 false（`orchestrator.ts:1554` 用它判是否走 utility fallback，锁着时自动重试没意义）。 |
| 6.7 | 数据落点：settings（v14）还是 schema v15 加列 | **settings：`outbound.proxy` JSON + `.auth/.dek` 成对键，schema 仍 v14**；若评审认为 settings 不适合放策略，再走 v15 的独立列并补迁移。 |
| 6.8 | 备份要不要带代理凭据 | **不带**：按现有 backupDb 的密钥剥离口径在备份副本 DELETE `outbound.proxy.auth.%` 整行；恢复后需重录。 |
| 6.9 | 本轮要不要加：代理测试按钮 / loopback 停用口 | **不加**；用 `PODCHAT_PROXY_DISABLE=1` 兜底，测试按钮留后续。 |
| 6.10 | 新增错误码 `PROXY_AUTH_LOCKED` | **加**；只用于「有凭据、锁态、又要走该代理」的运行时错误；UI 文案指到「设置 → 安全」解锁。 |

---

## 7. 这版没验过 / 风险

- 本稿**没有实现、没有跑任何新断言**。基线 144 套 4679 项、`/api/health` v1.11.0/schema 14 已实测；新数字（30 项、145 套 4709 项、144→147 路由）只是按本稿方案的预估，实现后以 `accept-count --write` 与真跑对账为准。
- `apps/server/src/core/exporter.ts` 未读：导出是否会带出 `settings` 的 proxy 密文未知。开工前要到源码里核对「还有哪些备份/导出入口」；本稿只覆盖 `backupDb`、`changePassphraseLocked`、`deleteProvider` 三处。
- `apps/server/src/api/app.ts` 与 `api/routes/shared.ts` 的 `localOnlyReason` 未逐行读；6.9 的「不加 loopback 停用口」因此没做实现设计。
- `ProxyAgent.close()` 在在途请求上的排空保证依据 undici 接口说明与现有 `retireDispatcher` 的使用，没有做真机慢流验证；LRU 淘汰/旧 agent 被 retire 时的在途行为（§3.4）是理论推演。
- UI 的 `accept-settings-split` 顶层声明计数、新增组件会不会触发其他快照断言，未在实现前预跑；`docs/reference/CONFIG.md` 的行号变化要生成后确认。
- R3a 的残余边界保留：走代理时远端 DNS 由代理解析，本地 SSRF 三环不覆盖代理侧出口。不是本稿新增，也不在本稿范围。
- 摸底里提到 `websearch.ts` 的 `prov.extra.headers` 未合并、`ollama/status` 虚拟 providerId `probe` —— 本稿按现状接受；改不改留给后续轮。
- 行号以 v1.11.0（2026-12-18）为准；进入实现前按当前 HEAD 复核。

---

## 8. 变更记录

- v1（2026-12-18 07:56）：初稿。依据 R3a 定稿、v1.11.0 交接与 2026-12-18 只读摸底；提出 settings 零 DDL、Layer 4 决策矩阵（Ollama 例外）、成对信封凭据、热生效快照、Map 连接池、3 条 API、30 项断言与 10 条待拍板。
- v2（2026-12-18 11:50）：首轮 3 人（小克 / 小嘎 / 小白）已收，采纳表见 `docs/reviews/20261218/REVIEW-20261218-r3b-proxy-config.md`。收：取消请求级策略冻结，稳定 resolver 每次读 current snapshot，保存/上锁 `resetOutboundProxyAgents()`；整段读改写进 `BEGIN IMMEDIATE`；`backupDb` 改 DELETE 整行 + 缺半行跳过；删 provider 同事务；#19/#20/#22/#23/#24/#26/#27 加强；加可砍线 A（全局无凭据先上）。半收：6.6 文案改「解锁后重试」，`retryable:false` 不改。三人认可 6.3/6.7/6.10 默认。
- v2.1（2026-12-18 11:53）：第二轮对账 3/3「能」、阻塞项 0；修 §0 一句话的 resolver 旧表述、§4「备份文件」与 §6.8 的「value_enc 置空」旧文案为 DELETE 口径。结论未改，待六月点头。
- 2026-12-18 12:37：六月点头，**v2.1 定稿**。待拍板 §6 的 10 条，不拍按建议默认；下一步是开工前报告 → 等「开工」。
