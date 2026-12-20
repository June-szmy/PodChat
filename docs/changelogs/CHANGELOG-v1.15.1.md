# CHANGELOG · v1.15.1

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 定位：快车道实机排障补丁（修复 Google Cloud Vertex AI 端点拉取模型列表 404）

---

## 一句话

**修复 Google Cloud Vertex AI 端点在拉取模型列表与连通性测试时报 HTTP 404 的问题：`apps/server/src/providers/gemini.ts` 新增导出 `resolveGeminiListModelsBase(apiBase)`，在 `listModels()` 中剥离 `/projects/<project>/locations/<location>` 并切换至 `v1beta1/publishers/<publisher>`，同时将 Vertex 模型列表翻页上限由 3 页扩至 10 页并将 `gemini-*` 稳定置顶；`stream()` 与 `vision` 路径保持不变。**

---

## 一、根因与改动

### 1. 根因
- Google Cloud Vertex AI 的 Model Garden `publishers.models.list` 接口不接受 `/projects/<project>/locations/<location>` 路径前缀，且仅在 `v1beta1` 版本路径下可用；`v1.15.0` 的 `listModels()` 直接沿用带项目/区域的 Vertex `base_url`，导致在「设置 → 供应商」测试连通性与 Agent 模型下拉刷新时返回 HTTP 404。

### 2. 核心改动
- `apps/server/src/providers/gemini.ts`：
  - 新增导出纯函数 `resolveGeminiListModelsBase(apiBase)`。
  - `listModels()` 调用 `resolveGeminiListModelsBase`：将带 `/projects/<project>/locations/<location>` 的 Vertex publisher 路径，以及 `aiplatform.googleapis.com` 下无项目前缀的 `/v1/publishers/<pub>`，统一规范化为 `/v1beta1/publishers/<pub>`。
  - Vertex 模型列表翻页上限由 3 页扩展至 10 页，并将 `gemini-*` 模型稳定置顶，其余模型保持原序。
  - `stream()` 与 `vision` 路径保持不变，继续走 `normalizeGeminiApiBase` 指向用户配置的项目与区域端点。
- `scripts/accept-google-adc-oauth2.mjs`：新增 #24 断言覆盖 Vertex AI 模型列表路由规范化与翻页置顶，总计 **24 项**（23→24）。
- `scripts/accept-provider-gemini.mjs`：对齐 mock Vertex 模型列表路由。
- 版本与配套文档同步：`apps/server/src/version.ts`、`package.json`、`package-lock.json` 同步至 `1.15.1`；同步 `docs/UPDATE-NOTES.md`、`docs/CHANGELOG-SUMMARY.md`、`docs/reference/SUITES.md` 及本轮收尾文档。

---

## 二、验收与实机实测

- 专项复验：
  - `scripts/accept-google-adc-oauth2.mjs`：**24/24 通过**（新增 #24）。
  - `scripts/accept-provider-gemini.mjs`：全绿。
  - `scripts/accept-outbound.mjs`：**27/27 通过**。
- 全量验收：
  - `node scripts/accept-parallel.mjs` 实测 **153/153 套 / 4862/4862 项全绿**（用时 579.7s，较 v1.15.0 新增 1 项）。
  - `accept-count` **0 漂**、`check-promises` **0 新增违规**、`npm run typecheck` **0 错**、`npm run build` 通过、`check-closeout` **14/14 通过**。
- 真实 GCP 实机实测：
  - `dist` 已重建并经 `start.ps1` 独立重启，跨命令复验 `http://127.0.0.1:2333/api/health` 为 **`v1.15.1` / `schema v14` / `pid 81944`**，vault 已解锁（`locked: False`，`providers: 8`）。
  - 真实 GCP Service Account 对 Vertex AI `global` 端点执行 `POST /api/providers/p_mxu9mbu0/test` 返回 **`ok: true` / `OAuth2 连通，39 个模型`**。
  - `GET /api/providers/p_mxu9mbu0/models?refresh=1` 实刷出 **39 个模型**（含 `gemini-2.5-pro`、`gemini-2.5-flash`、`gemini-3-flash-preview`、`gemini-3.1-pro-preview`、`gemini-3.5-flash` 等），日常对话已实测可用。

---

## 三、升级提示与发版边界

- 无数据库 schema 变更（维持 schema **v14**），存量供应商配置与 OAuth2 / ADC 凭据无需迁移，直接覆盖更新后在设置页刷新模型列表即可。
- 发版边界：`v1.15.1` 仅提交推送 `origin/main`，暂未重新打包便携包或发布 GitHub Release（`v1.15.0` Release 已发布）；`D:\PodChat-remote` 仍停在 `v1.13.1-remote.1`，待六月确认后再合并。
