# CHANGELOG · v1.15.0

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-google-adc-oauth2-draft.md`](../design/20261220/DESIGN-20261220-google-adc-oauth2-draft.md)（v2.1，六月 2026-12-20 A3 按默认拍板）
> 评审存档：[`docs/reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)（小克 / 小白 / 小嘎，3 轮 3/3「能」、阻塞项 0）

---

## 一句话

**在零 DB schema 变更、零新增运行时依赖的前提下，为 `kind === 'gemini'` 原生供应商落地 Google Cloud ADC / OAuth2 认证模式（支持加密导入 Service Account JSON、Authorized User ADC JSON 与受控 `adc_file`），经单飞内存令牌缓存与 `core/outbound.ts` 代理通道一次覆盖 `stream`、`vision`、`listModels`、`test`，并同步拆出无环 `providers/config.ts`、补齐前端配置界面与 `CONFIG.md` 真源表。**

---

## 一、核心改动

### 1. OAuth2 / ADC 令牌引擎与无环配置模块
- 新建 `apps/server/src/providers/google-auth.ts`：
  - 支持四种 `authMode` 枚举：`api_key`（默认）、`service_account`（Node 内置 `node:crypto` 签发 `RS256` JWT 换票）、`adc_authorized_user`（`refresh_token` 换票）、`adc_file`（仅允许 `env` / `gcloud_default` 两受控来源，Windows 读 `APPDATA`，POSIX 优先 `XDG_CONFIG_HOME`，拒绝任意自定义路径）。
  - 内存单飞（Single-Flight）令牌缓存与取消隔离：并发请求共享单次换票，单路取消不中断其余等待者；提前 `300_000 ms` 主动刷新。
  - 全量凭据指纹 `credentialFingerprint`（基于整段凭据明文 + `authMode` + `scopes` + `quotaProjectId` + `adcSource` 的纯内存 SHA-256）：换私钥、换项目或换 scope 均即时失效旧缓存。
  - 单调全局代际号 `cacheGeneration` 与三重复验防上锁竞态：`vault.lock()`、`changePassphraseLocked()`、`PUT /api/providers/:id`、`DELETE /api/providers/:id` 同步递增代际、清空缓存并中止在途换票；换票返回写回缓存与 401 重试前复验 `!locked && gen && fp`。
  - `token_uri` 硬锁白名单 `https://oauth2.googleapis.com/token`；测试覆写变量 `PODCHAT_TEST_OAUTH_TOKEN_URL` 仅在隔离测试标记 `PODCHAT_ISOLATED_TEST === '1'` 下生效，非隔离态严格忽略。
- 新建 `apps/server/src/providers/config.ts` 并调整 `apps/server/src/providers/index.ts`：
  - 回归阶段发现 `gemini.ts → google-auth.ts → providers/index.ts → new GeminiNativeAdapter()` 存在 ESM TDZ 循环依赖，将供应商配置读取与共享类型抽离至无环模块 `providers/config.ts`，根治启动与单测加载期环依赖。

### 2. 出站代理、Vault 与路由联动
- `apps/server/src/core/outbound.ts`：`OutboundPurpose` 与 `API_STRICT_PURPOSES` 新增 `'oauth_token'`，所有换票请求统一经 `outboundJson` 走按供应商覆盖代理策略，并以内联字面量传 `timeoutMs` 满足 AST C6 守卫。
- `apps/server/src/crypto/vault.ts`：`lock()` 与 `changePassphraseLocked()` 挂接 `invalidateGoogleTokenCache()`；敏感 JSON 凭据加密复存 `providers.api_key_enc / key_dek_enc`，自动复用改密重包与备份擦除。
- `apps/server/src/api/routes/providers.ts` 与 `apps/server/src/api/routes/system.ts`：
  - `POST/PUT /api/providers` 校验 4 种 `authMode` 枚举、`token_uri` 白名单、`scopes` 前缀（`https://www.googleapis.com/auth/`）与受控 `adc_file` 来源；`PUT`/`DELETE` 同步触发 `invalidateGoogleTokenCache()`。
  - `/api/providers` 与 `/api/bootstrap` 严格按 `authMode` 分支：仅 `authMode === 'api_key'`（或未设置）调用 `maskSecret`，任何非 `api_key` 或未知 `authMode` 一律 fail-closed 禁调 `maskSecret`，零密文片段透出。
- `apps/server/src/providers/gemini.ts`：
  - 同步 `headers()` 升级为异步 `resolveHeaders()`，统一覆盖 `stream`、`vision`、`listModels`、`test` 四处入口；OAuth2 模式发送 `Authorization: Bearer <token>`（及可选 `x-goog-user-project`），不发 `x-goog-api-key`。
  - 未输出 chunk 前遇 401 强制刷新并单次重试；`VaultLockedError` 透传 423；`test()` 仅 HTTP 200 返回 `ok: true`，Vertex AI 端点 404 返回 `ok: false` 并在详情注明 OAuth2 令牌获取成功。

### 3. 前端配置界面与真源表同步
- 新建 `apps/web/src/components/settings/providers/gemini-auth-helpers.ts`：抽离认证模式默认值、JSON 解析预览、Vertex AI URL 拼接与卡片状态判断等纯函数。
- 更新 `apps/web/src/components/settings/shared.tsx` 与 `apps/web/src/components/settings/ProvidersTab.tsx`（672 行，零新增顶层声明）：
  - Gemini 供应商新增认证模式切换、`.json` 文件导入或粘贴及只读元信息预览（`client_email` / `project_id` / `quota_project_id`）、受控 `adc_file` 来源选择、`Quota Project ID` / `Scopes` 配置、按 Project ID + Region 一键填充 Vertex AI URL（`base_url` 保持唯一真源），以及 `adc_file` 等非密钥模式的卡片状态徽章（不误显「无 key」）。
- 同步 `scripts/gen-config-doc.mjs`、`scripts/accept-config-doc.mjs`、`docs/reference/CONFIG.md` 与 `docs/reference/SUITES.md`；同步版本号 `apps/server/src/version.ts`、`package.json`、`package-lock.json` 为 `1.15.0`。

---

## 二、验收与同步

- 新增专项验收套件 [`scripts/accept-google-adc-oauth2.mjs`](../../scripts/accept-google-adc-oauth2.mjs) **23 项**（先红 0/20 → 后端 20/20 → 补前端 3 项后 23/23 全绿，已登记 `scripts/lib/suites.mjs`），覆盖 Service Account RS256 验签、Authorized User 换票、受控 `adc_file` 与 Windows `APPDATA`、非隔离态忽略 `PODCHAT_TEST_OAUTH_TOKEN_URL`、`token_uri` 白名单拦截、单飞去重与取消隔离、临期刷新与 401 单次重试、Vault 上锁与在途换票竞态、全量指纹防换私钥误命中、改密重包/备份擦除/未知模式 fail-closed、Vertex 404 不误报、本地真实 HTTP 代理桩、Vision 联动及前端纯函数与 UI 接线。
- 全量并行验收：`node scripts/accept-parallel.mjs` 实测 **153/153 套 / 4861/4861 项全绿**（用时 510.4s，较 v1.14.1 `152 套 / 4838 项` 新增 1 套 23 项）；`accept-count` **0 漂**、`check-promises` **0 新增违规**、`npm run typecheck` **0 错**、`npm run build` 通过。
- 关键回归实测：`accept-outbound` 27/27、`accept-proxy` 30/30、`accept-config-doc` 10/10、`accept-provider-gemini` 全绿、`accept-v1131-fixes` 16/16、`accept-settings-split` 24/24、`accept-v113-ui-and-small` 18/18、`accept-ui-fixes` 44/44、`accept-ui-layout` 69/69。
- 运行态与未完成项声明：`dist` 已重建并经 `start.ps1` 独立重启，跨命令复验 `http://127.0.0.1:2333/api/health` 为 `v1.15.0` / `schema v14` / `pid 80728`，vault 已解锁（`locked: False`，`providers_count: 8`）；**真实 GCP 外网 Vertex AI 端点（SA / gcloud ADC 真实换票）与浏览器 UI（认证模式切换、JSON 导入、Vertex URL 一键填充、`adc_file` 卡片徽章）待实机手测**；Git 提交推送、打包签名、GitHub Release 与 `D:\PodChat-remote` 合并均待六月确认。

---

## 三、升级提示

- 无数据库 schema 变更（维持 schema v14），存量 `kind === 'gemini'` 供应商默认回落 `'api_key'` 模式，可直接覆盖更新。
- 启用 OAuth2 / ADC 模式时，敏感 JSON 凭据与 API Key 共用信封加密存储；使用 `backupDb` 导出的备份副本会擦除凭据列，恢复备份后需重新导入 JSON 凭据。
