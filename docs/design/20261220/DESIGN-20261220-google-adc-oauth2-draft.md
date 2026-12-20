# DESIGN：v1.15.0 Google Cloud ADC / OAuth2 认证模式

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**已于 v1.15.0 落地验收（2026-12-20 · 153 套 / 4861 项全绿）**（v2.1 定稿，六月 A3 按默认拍板；小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)）
> 六月原话（2026-12-19 新增 TODO）：「给 PodChat 增加 Google Cloud ADC（Application Default Credentials）/ OAuth2 认证模式，支持 Vertex AI / Google Cloud Gemini 平台除 API Key 外的 OAuth2 / 服务账号 / ADC 令牌获取与自动刷新（动之前先出设计稿，评估凭据安全存储、token 缓存与出站 `outbound.ts` 代理兼容）。」
> by 知鱼 · 生成于 2026-12-20 04:18 · 更新于 2026-12-20 05:06（v2）

---

## 0. 一句话

在不升 schema、零新增运行时依赖的前提下，为 `kind === 'gemini'` Provider 扩展 OAuth2 / ADC 认证层（主推导入信封存库的 Service Account JSON 与 Authorized User ADC JSON，可选受控本机 ADC 文件模式），以**全量凭据指纹 + 代际号防上锁竞态**的单飞内存令牌缓存经 `core/outbound.ts` 完成换票，一次改造同步覆盖 `stream`、`vision`、`listModels`、`test`。

### 0.1 最需要评审的 5 个方向（v2 已按首轮阻塞项加固）

1. **Vault 上锁 / 改密与在途单飞换票竞态防线（核心阻塞已闭环）**：引入单调全局代际号 `cacheGeneration`（`vault.lock()`、`changePassphrase()`、`PUT|DELETE /api/providers/:id` 均同步 `++cacheGeneration`、清缓存并 abort 在途换票）；换票返回后写入缓存与返回 token 前**必须复验 `!keyring.locked && cacheGeneration === startGen && currentFingerprint === startFp`**，401 重试路径执行同样复验，绝不让锁库前在途换票把 token 写回缓存。
2. **全量凭据指纹 `credentialFingerprint` 精确定义**：`sha256(canonicalJson({ authMode, secretPayload, scopes, quotaProjectId, adcSource }))`（纯内存，绝不落盘/写日志）；换私钥、换项目、换 scope 均立变指纹，绝不误命中旧 token。
3. **`test()` 绝不误报 Vertex 404 为 `ok: true`**：核实既有 `gemini.ts:672-677` 对 Vertex 404 返回 `ok: false`；OAuth2 模式保持**仅 200 才返 `ok: true`**，Vertex 404 仍返 **`ok: false`**，但明确说明「OAuth2 令牌获取成功（凭据与代理均通过），该 Vertex 端点不支持拉取模型列表（404）；请核对 project/location 并在 Agent 手填模型 ID 实测」。
4. **Schema-free 存储、未知模式 fail-closed 与 `adc_file` 边界**：非敏感元数据存 `extra_json`，敏感 JSON 复存 `api_key_enc / key_dek_enc`（自动复用改密重包与备份擦除）；`/api/bootstrap` 与 `/api/providers` 仅对 `authMode === 'api_key'` 调 `maskSecret`，**任何非 `api_key` 或未知 `authMode` 一律 fail-closed 禁调 `maskSecret`**；`adc_file` 仅用户显式选中（默认仍 `api_key`），且可按六月拍板砍至 `v1.15.1`。
5. **出站代理真实桩验证 + AST C6 + 测试钩子隔离**：`PODCHAT_TEST_OAUTH_TOKEN_URL` 仅在隔离测试标志（`PODCHAT_ISOLATED_TEST === '1'`）下生效，生产无条件忽略；所有 `outboundJson` 内联字面量传 `timeoutMs` 过 C6；验收起本地真实 HTTP 代理桩验证代理出站，真实 GCP 外网环境标注人工手测。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | Schema 是否升级 | **不变（维持 v14）**：非敏感元数据放 `providers.extra_json`，敏感 JSON 凭据加密复存 `providers.api_key_enc / key_dek_enc` | 自动复用 `vault.ts` 改密重包、`backup.ts` 擦除、`DELETE` 清理，无迁移风险 |
| D2 | 运行时新依赖 | **零新依赖**（Node 24 内置 `node:crypto` 签 `RSA-SHA256` JWT + 现有 `outboundJson`） | 保持极简 5 依赖，无原生编译包风险 |
| D3 | 支持的 `authMode` 枚举 | `'api_key'`（默认）\| `'service_account'` \| `'adc_authorized_user'` \| `'adc_file'`（两受控枚举 `'env' \| 'gcloud_default'`，默认不启用，可按 Q1 砍至 `v1.15.1`） | 覆盖 GCP Service Account 与 `gcloud` ADC 两大桌面主力场景，同时保持默认零外部文件访问 |
| D4 | GCE `169.254.169.254` 探测 | **一期明确不做** | `outbound.ts:319-339` 对其 `isLoopbackHost=false` 会误转代理；桌面盲探慢且有 SSRF 风险 |
| D5 | `token_uri` 白名单与测试钩子 | 生产硬锁 `https://oauth2.googleapis.com/token`；仅当 `PODCHAT_ISOLATED_TEST === '1'` 时允许 `PODCHAT_TEST_OAUTH_TOKEN_URL` 覆写，非隔离态严格忽略 | 防止恶意 JSON 将 JWT/refresh_token 外泄，且生产无法借环境变量劫持换票地址 |
| D6 | 指纹、代际号与缓存失效 | `credentialFingerprint = sha256(整段密文明文 + authMode + scopes + quotaProjectId + adcSource)`；提前 `300_000 ms` 刷新；`vault.lock()` / `changePassphrase()` / `PUT\|DELETE provider` 同步 `++cacheGeneration` + 清缓存 + abort 在途换票；写回前复验 `!locked && gen && fp` | 彻底封堵换私钥命中旧 token 与上锁瞬间在途换票回填缓存两大竞态 |
| D7 | `test()` 连通判据与鉴权头 | OAuth2 发 `Authorization: Bearer <token>`（+ 可选 `x-goog-user-project`），不发 `x-goog-api-key`；**`test()` 只认 `200` 为 `ok: true`**，Vertex `404` 沿用 `gemini.ts:672-677` 返 `ok: false` 并注明令牌已获成功 | 防止错 project/location 404 被误报绿灯 |

---

## 1. 目标 / 非目标

- **目标**：
  1. 为 `kind === 'gemini'` Provider 增加 Service Account JSON 与 Authorized User ADC OAuth2 鉴权，同步覆盖 `stream`、`vision`、`listModels`、`test`。
  2. 严格满足信封加密、锁库零明文零回填、全链路脱敏、经 `core/outbound.ts` 走代理。
- **非目标**：
  - 不做浏览器交互式 OAuth2 登录流。
  - 不做 GCE/Cloud Run Metadata Server 探测（`169.254.169.254`）。
  - 不扩展 AWS Bedrock / Azure Entra ID。

---

## 2. 现状与约束（已核实源码）

1. **Gemini Adapter 统一入口（`apps/server/src/providers/gemini.ts`）**：
   - `isVertexAiHost`（L42-49）、`isVertexPublisherBase`（L51-53）、`normalizeGeminiApiBase`（L70-90）已能识别 `aiplatform.googleapis.com` 与 `.../publishers/<pub>`。
   - `stream()`（L426-450）、`listModels()`（L685-740）、`test()`（L660-683，其中 L672-677 对 Vertex 404 返 `ok: false`）与 `vision.ts:345-368`（委托 `adapterFor('gemini').stream`）全部经 `GeminiNativeAdapter` 鉴权头构造（原同步 `headers(cfg)` L416-424），演进为异步 `resolveHeaders` 时必须逐一覆盖这 4 处，并保留 `api_key` 模式零回归。
2. **DB / Vault / 脱敏联动**：
   - `providers` 表（`schema.sql:14-23`）含 `api_key_enc / key_dek_enc / extra_json`；`vault.ts:153-186` 改密自动重包、`backup.ts:28-31` 自动擦除。
   - `routes/system.ts:194-204`（`/api/bootstrap`）与 `routes/providers.ts:72-74` 必须改按 `authMode` 严格分支：仅 `authMode === 'api_key'`（或未设置）才调 `maskSecret`，**所有 OAuth2 模式与未知 `authMode` 一律 fail-closed 不透出任何密文截取片段**。
3. **Outbound 与 AST C6 守卫**：
   - `core/outbound.ts:37-48` `OutboundPurpose` 增 `'oauth_token'`；`providerId: cfg.id` 自动命中按 Provider 覆盖代理。
   - `scripts/accept-outbound.mjs:2001-2034`（C6）：`outboundJson` 调用必须内联对象字面量传入 `timeoutMs` 或 `signal`。

---

## 3. 方案

### 3.1 配置模型与凭据校验（Schema-free）

`providers.extra_json`（仅 `kind === 'gemini'` 生效，缺省为 `'api_key'`）：

```ts
interface GeminiAuthExtra {
  authMode?: 'api_key' | 'service_account' | 'adc_authorized_user' | 'adc_file';
  oauthMeta?: {
    type?: 'service_account' | 'authorized_user';
    clientEmail?: string;
    projectId?: string;
    quotaProjectId?: string;
    scopes?: string[];        // 默认 ['https://www.googleapis.com/auth/cloud-platform']
    adcSource?: 'env' | 'gcloud_default'; // 仅 authMode==='adc_file' 生效
  };
}
```

1. **保存校验（`POST /api/providers` & `PUT /api/providers/:id`）**：
   - 校验 `authMode` 属于白名单 4 枚举之一（未知值返 `400 INVALID_AUTH_MODE`）。
   - `service_account`：解析 JSON，校验 `type === 'service_account'`、非空 `client_email`、`crypto.createPrivateKey(private_key)` 合法、`token_uri`（若存在）严格等于 `https://oauth2.googleapis.com/token`（否则 `400 INVALID_TOKEN_URI`）；提取非敏感 `clientEmail`/`projectId` 写 `extra_json.oauthMeta`，将精简凭据 JSON 加密存 `api_key_enc / key_dek_enc`。
   - `adc_authorized_user`：校验 `type === 'authorized_user'` 及 `client_id`/`client_secret`/`refresh_token` 非空，提取 `quota_project_id` 至 `oauthMeta`，精简加密存 `api_key_enc`。
   - `adc_file`（用户显式选用，不存库密文）：仅允许 `adcSource: 'env' | 'gcloud_default'`；`'env'` 读 `process.env.GOOGLE_APPLICATION_CREDENTIALS`；`'gcloud_default'` 在 Windows 读 `path.join(process.env.APPDATA ?? '', 'gcloud', 'application_default_credentials.json')`、在 POSIX 读 `path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json')`（测试侧支持通过受控环境变量覆写目录，绝不依赖 Windows 下失效的 `HOME`）。实时读文件并跑同样 `type` 与 `token_uri` 白名单校验。
2. **脱敏返回 fail-closed（`routes/system.ts:196-201`、`routes/providers.ts:72-74`）**：
   - `authMode === undefined || authMode === 'api_key'`：原 `maskSecret`；
   - `'service_account'`：`SA: ${oauthMeta?.clientEmail ?? '已配置'}`；
   - `'adc_authorized_user'`：`ADC: authorized_user`（可选附 `quotaProjectId`）；
   - `'adc_file'`：`ADC 文件 (${adcSource})`；
   - **其他未知 `authMode`**：一律返回 `'(未知认证模式)'`，绝不解密进 `maskSecret`。

### 3.2 零依赖 OAuth2 令牌引擎（新增 `apps/server/src/providers/google-auth.ts`）

```mermaid
flowchart TD
  A["GeminiNativeAdapter 请求前"] --> B{"authMode == api_key?"}
  B -->|是| C["header: x-goog-api-key"]
  B -->|否| D["googleAuth.getAccessToken(cfg, opts)"]
  D --> E["捕获 startGen = cacheGeneration & 计算全量 startFp"]
  E --> F{"未锁定 && 缓存命中 && expiresAt-now>300s && entry.fp==startFp && entry.gen==startGen?"}
  F -->|是| G["直接返回 accessToken"]
  F -->|否| H{"inFlight 存在同 (providerId, startGen, startFp)?"}
  H -->|是| I["race(inFlight.promise, opts.signal)"]
  H -->|否| J["建独立 AbortController 写入 inFlight 并向 oauth2.googleapis.com/token 换票"]
  J --> K["换票返回后复验: !keyring.locked && cacheGeneration==startGen && currentFp==startFp"]
  K -->|不通过| L["丢弃 token，抛 VaultLockedError(423) 或重取"]
  K -->|通过| M["写入内存缓存并返回 token"]
  G --> N["Authorization: Bearer <token> (+ x-goog-user-project) + redactSecrets"]
  I --> N
  M --> N
```

关键不变式：
1. **全量凭据指纹**：`credentialFingerprint = sha256(JSON.stringify({ authMode, secretPayload, scopes, quotaProjectId, adcSource }))`（其中 `secretPayload` 为解密后的凭据原文或 `adc_file` 实时读出的文件内容），仅驻留内存，绝不落盘、绝不入日志。
2. **单调代际号 `cacheGeneration` 与强失效钩子**：
   - `invalidateGoogleTokenCache(providerId?)` 同步执行：① `++cacheGeneration`；② 删除指定或全部 `tokenCache` 条目；③ 调用对应或全部 `inFlight` 任务的 `controller.abort()` 并从 `inFlight` 移除。
   - 挂接点：`vault.lock()`、`vault.changePassphrase()`（清全量）；`PUT /api/providers/:id`、`DELETE /api/providers/:id`（清对应 `providerId`）。
   - 每次换票落缓存前、以及每次 401 强制刷新重试前，**必同步复验 `!keyring.locked && cacheGeneration === startGen && computeFingerprint(freshCfg) === startFp`**，彻底堵死上锁/改密瞬间在途换票回填缓存竞态。
3. **RS256 JWT & Authorized User 换票（零依赖 + AST C6）**：
   - `service_account`：`node:crypto` `crypto.sign('RSA-SHA256', ...)` 签 1h JWT assertion；
   - `adc_authorized_user`：`grant_type=refresh_token` 表单；
   - 目标 URL：默认恒定 `https://oauth2.googleapis.com/token`；仅当 `process.env.PODCHAT_ISOLATED_TEST === '1'` 且 `process.env.PODCHAT_TEST_OAUTH_TOKEN_URL` 非空时允许覆写，生产环境严格忽略；
   - 经 `outboundJson` 发起，**内联对象字面量**传 `{ purpose: 'oauth_token', providerId: cfg.id, providerKind: 'gemini', timeoutMs: 15_000, redactSecrets }` 满足 AST C6。
4. **单飞取消隔离 & 401 刷新一次**：
   - 共享 `inFlight` 使用独立 `AbortController`（受 `invalidateGoogleTokenCache` 与 15s 超时控制），不绑定单个调用者的 `opts.signal`；调用者通过 `Promise.race` 立即响应自身刹车取消而不误杀同伴请求。
   - 401 重试仅在未输出任何 chunk 前触发一次，且先复验 `!keyring.locked` 再清旧缓存重取；连续两次 401 直接报错。

### 3.3 `GeminiNativeAdapter` 与 `ProvidersTab.tsx`

1. **`providers/gemini.ts`**：同步 `headers(cfg)` 升级为异步 `resolveHeaders(cfg, opts)`，统一覆盖 `stream()`、`listModels()`、`test()` 与 `vision.ts:345-368`（保持 `api_key` 零回归）。
2. **`test(cfg)` 连通语义（绝不误报 404 为绿灯）**：
   - OAuth2 模式下先调 `resolveHeaders(cfg)` 验证能成功换到有效 Bearer token（若凭据错/代理不通/Vault 锁直接报错）；
   - 再调 `listModels(cfg)`：仅 `200` 返 `{ ok: true, detail: 'OAuth2 连通，N 个模型', models }`；
   - 若 Vertex publisher 端点返 `404`（沿用 `gemini.ts:672-677`），仍返 **`{ ok: false, detail: 'OAuth2 令牌获取成功（凭据与代理已验证），但该 Vertex 端点不支持拉取模型列表（404）；请核对 project/location 路径并在 Agent 手填模型 ID 实测' }`**。
3. **前端 `ProvidersTab.tsx:259-272`**：`kind === 'gemini'` 增认证方式切换（默认 `API Key`）、JSON 导入/密文框、只读元信息展示、`Quota Project ID` 与「按 Project + Region 填充 Vertex Base URL」辅助按钮。

---

## 4. 迁移 / 回滚

- **迁移**：零 DB schema 变更（维持 v14），存量 `kind === 'gemini'` 自动回落 `'api_key'`。
- **回滚**：代码回退即可，不影响存量数据与其他 provider。

---

## 5. 验收标准（新增 `scripts/accept-google-adc-oauth2.mjs`，预计 20 项）

本地起 mock OAuth2 + mock Vertex HTTP Server + 本地可观测 HTTP Proxy 桩，零外网依赖、动态生成测试 RSA-2048 密钥：

1. **Service Account RS256 端到端**：验签 JWT（`alg=RS256/iss/aud/scope/exp-iat=3600`）→ mock Vertex 收到 `Authorization: Bearer` 且无 `x-goog-api-key` → 流式正常。
2. **Authorized User ADC 端到端**：校验 `grant_type=refresh_token` → mock Vertex 收到 `Authorization: Bearer` + `x-goog-user-project`。
3. **`adc_file` 受控模式与 Windows 路径**：测试覆写 `GOOGLE_APPLICATION_CREDENTIALS` 与 `APPDATA` 均可正确读取换票；传任意自定义路径字段被 `400` 拒绝；**非隔离态（移除 `PODCHAT_ISOLATED_TEST`）下 `PODCHAT_TEST_OAUTH_TOKEN_URL` 被严格忽略**。
4. **`token_uri` SSRF 拦截**：篡改 `token_uri` 指向内网在保存阶段即返 `400 INVALID_TOKEN_URI`。
5. **Single-Flight 并发去重 & 取消隔离**：5 路并发仅打 1 次 mock OAuth2；A/B 并发换票中途 abort A，A 立刻取消、B 仍成功拿到 token。
6. **临期刷新 & 401 仅重试一次**：① `expires_in = 200` 下次主动刷新；② 首次 401 二次 200 自动刷新成功；③ 连续两次 401 立刻失败（换票 ≤ 2 次）。
7. **Vault 上锁 vs 在途慢换票竞态（核心安全断言）**：mock OAuth2 延迟 300ms 返回，100ms 时调 `vault.lock()` → 在途请求返 `423`、**换票返回后绝不写入缓存（缓存条数 === 0）**、后续请求同样 `423`；401 重试途中上锁同样拒绝回填。
8. **全量指纹防换私钥/换项目误命中**：换用同一 `client_email` + 同一 `private_key_id` 但不同私钥/不同 `project_id` 更新 provider → 指纹立即变化，立刻触发重新换票，旧 token 绝不复用。
9. **改密重包 & 备份擦除 & 未知模式 fail-closed**：① `changePassphrase()` 后解锁仍可换票；② `backupDb()` 擦除 `api_key_enc`；③ `/api/bootstrap` & `/api/providers` 扫描零 `BEGIN PRIVATE KEY`/`refresh_token` 片段，向库注入未知 `authMode: 'weird'` 时 fail-closed 不调 `maskSecret`。
10. **Vertex 404 不误报连通**：mock Vertex `/models` 返 `404` → `test()` 必返 `ok === false` 且 `detail` 含「OAuth2 令牌获取成功」。
11. **本地真实 HTTP 代理桩 + AST C6 + Vision 联动**：配置按 provider 代理指向本机可观测 HTTP 代理桩 → 断言代理桩**真实收到**换票请求；`accept-outbound.mjs` 全量（含 C1~C6）全绿；`vision` 走 Bearer 鉴权通过；**（本版未验证范围：真实 GCP 外网 Vertex AI 端点需交付后人工手测确认）**。

---

## 6. 开放问题（待评审 & 六月拍板）

1. **Q1（与总纲 Q3 联动）**：一期是否同时包含受控 `adc_file`（两枚举 `'env' | 'gcloud_default'`，默认不开启），还是先只做加密导入、文件模式放 `v1.15.1`？
   - **默认建议**：一期保留受控 `adc_file`（仅显式选中才生效），若想压缩首版切面可砍至 `v1.15.1`。
2. **Q2**：Vertex 地区化 URL 继续以 `base_url` 为唯一真源（前端给 Project+Region 一键填充按钮），不新增双字段拼接？
   - **默认建议**：是，保持 `base_url` 单一真源。
3. **Q3**：默认 `scopes` 为 `['https://www.googleapis.com/auth/cloud-platform']`，高级项仅放行 `https://www.googleapis.com/auth/` 前缀？
   - **默认建议**：是。

---

## 7. 变更记录

- **v1（2026-12-20 04:18 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:06 · by 知鱼）**：按首轮三方评审全部阻塞项修订，**§0.1 / §0.2 / §2 / §3.1 / §3.2 / §3.3 / §5 同步**：① 新增 `cacheGeneration` 代际号 + 写回前 `!locked && gen && fp` 复验彻底堵死 Vault 上锁与在途换票/401 重试竞态；② 精确定义全量凭据内容 `credentialFingerprint`；③ 修正 `test()` Vertex 404 必返 `ok: false`（不误报绿灯）；④ 补齐非隔离态忽略测试钩子、Windows `APPDATA` 路径与未知 `authMode` fail-closed；⑤ 验收补齐上锁竞态、换私钥指纹失效、本地真实代理桩并明标真实 GCP 外网手测边界。
- **v2.1 / 落地记录（2026-12-20 · by 知鱼）**：已于 `v1.15.0` 完整落地并验收通过（新增 `scripts/accept-google-adc-oauth2.mjs` 23 项，全量 `153 套 / 4861 项` 全绿、`accept-count` 0 漂、`check-promises` 0 新增违规）；实施期间顺带拆出无环 `apps/server/src/providers/config.ts` 根治 `gemini.ts → google-auth.ts → providers/index.ts` ESM TDZ 循环依赖；真实 GCP 外网 Vertex AI 端点与浏览器 UI 待实机手测。
