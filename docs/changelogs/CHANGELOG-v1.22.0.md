# CHANGELOG · v1.22.0

> 发布日期：2026-12-29 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：视频理解二期（批 3 + 批 4 全量收官，承接 `v1.21.0` 拍板 `1A / 2A / 3A / 4A / 5B`）：Gemini 原生视频直传与 Files API 46h 单飞复用、`turn.ts` 瘦身与按需回看工具 `view_video`、前端 `VideoCard` 与 `AgentsTab` 能力开关 UI、全量 28 项专项验收

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖，路由由 `163 → 164`（+1），全局设置键维持 `53`，设置页 UI 声明由 `55 → 56`（+1），基础工具基线维持 `21`；完成视频理解二期（批 3 + 批 4）全量收官——扩展 `ContentPart` 支持 `video_inline` / `video_file_uri`，`GeminiNativeAdapter` 开启 `capabilities.videoParts = true` 原生直传，OpenAI / Anthropic / Ollama 遇视频 part 安全降级占位文本（消除 `ollama.ts` 抛 `TypeError` 隐患），Mock 支持 `[视频:inline]` / `[视频:uri]` 回显，后台 VLM（`runDefaultVideoVlm`）同步支持 `strategy === 'native'` 与 403/404 自愈重传；新建 `providers/gemini-files.ts` 落地 Gemini Files API `46h` 整段单飞复用、Resumable Start + 反 SSRF 同源/HTTPS 校验、流式 Upload Finalize、`PROCESSING → ACTIVE` 指数退避轮询、OAuth 401 单次刷新、FAILED 远端清理与 403/404 自愈（全走 `outbound.ts` `purpose: 'video_upload'` 过 AST C1~C6），`routes/vision.ts` 新增 `POST /api/video/files/prune`（支持 `?all=1` 尽力远端清理）；抽离 `core/turn-finalize.ts` 将 `core/turn.ts` 由 `1,499` 行压至 `1,295` 行（净减 204 行，保留 `core/turn/` 3 文件目录结构），升级 `core/videoinline.ts` `applyTurnVideo` 异步直传（`15 MiB` 切分 + `20 MiB` 内联墙 + 反注入头注 + `300 tok/s` 预留 + 403/404 单次自愈），新建 `core/viewvideo.ts` 独立导出 `VIDEO_TOOLS` 按需挂载 `view_video`（复用 `resolveMessageRef`、同轮 `msgId#videoIndex` 去重、共享 `12 MiB` 关键帧墙并写入 `turnMetaBody.video.reviewed[]`）；前端补齐 `api.ts` 5 个视频接口与 `isKnownVideoModel`，新建 `VideoCard.tsx` + `VideoCardBody.tsx` 挂载至 `VisionTab.tsx`，`AgentsTab.tsx` + `AgentModelTierCards.tsx` 补齐 `supports_video` 开关与已知 Gemini 视频模型徽标；`scripts/accept-video.mjs` 由一期 16 项补齐至 28/28 全绿，全量回归 168/168 套 / 5,220/5,220 项全绿，`typecheck` 0 错、`build` 通过，本机线上服务已重启平滑升级至 `v1.22.0 / schema v16 / pid=115208 / locked=false`。**

---

## 六月原话 / 拍板记录

- 六月原话：「先照基线检查一遍然后直接起手干二期吧」
- 承接 `v1.21.0` 拍板 `1A / 2A / 3A / 4A / 5B` 与定稿设计：[`docs/design/20261229/DESIGN-20261229-video-understanding-draft.md`](../design/20261229/DESIGN-20261229-video-understanding-draft.md)（全部 4 批 / 28 项已实现）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.21.0-video-understanding.md`](../reviews/20261229/REVIEW-20261229-v1.21.0-video-understanding.md)（小嘎 / 小克 / 小白 4 轮 3/3 全员「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. Gemini 原生视频直传与跨 Adapter 安全降级

- **多模态结构扩展**：`ContentPart` 扩展 `video_inline` 与 `video_file_uri`；`GeminiNativeAdapter.capabilities.videoParts = true`，将两类 part 分别映射为原生 `inlineData` 与 `fileData.fileUri`。
- **跨 Adapter 降级与 VLM 对齐**：OpenAI / Anthropic / Ollama Adapter 遇视频 part 时统一安全降级为占位文本（同步修复 `ollama.ts` 遇视频 part 抛出 `TypeError` 的隐患）；Mock Adapter 支持 `[视频:inline]` / `[视频:uri]` 回显；后台 VLM（`runDefaultVideoVlm`）同步支持 `strategy === 'native'` 与 403/404 自愈重传。

### 2. Gemini Files API `46h` 单飞复用与远端清理

- **独立上传与缓存模块**：新建 `apps/server/src/providers/gemini-files.ts`，落地 `ensureGeminiFileUri` 整段单飞去重 + `46h` 有效窗 + Resumable Start + 反 SSRF 同源/HTTPS 校验 + 流式 Upload Finalize + `PROCESSING → ACTIVE` 指数退避轮询 + OAuth 401 单次刷新 + `FAILED` 远端清理 + `invalidateGeminiFileUri` 403/404 自愈，所有出站请求统一走 `outbound.ts`（`purpose: 'video_upload'`）通过 AST C1~C6 守卫。
- **远端清理接口与路由同步**：`apps/server/src/api/routes/vision.ts` 新增 `POST /api/video/files/prune`（支持 `?all=1` 尽力远端 `DELETE` 并容忍 404）；总路由由 `163 → 164`（`scripts/fixtures/routes-snapshot.json` 已同步）。

### 3. `turn.ts` 瘦身与按需回看工具 `view_video`

- **`turn.ts` 结构瘦身**：抽离 `apps/server/src/core/turn-finalize.ts`，`apps/server/src/core/turn.ts` 从 `1,499` 行降至 `1,295` 行（净减 `204` 行，远低于 `1,500` 行红线），保持 `core/turn/` 3 文件目录结构不变。
- **异步视频直传管线**：`apps/server/src/core/videoinline.ts` 升级 `applyTurnVideo` 异步直传，落实 `15 MiB` 切分、`20 MiB` 原生内联墙、反注入头注、`300 tok/s` token 预留与 403/404 单次自愈重试。
- **按需回看工具 `view_video`**：新建 `apps/server/src/core/viewvideo.ts` 独立导出 `VIDEO_TOOLS`，不污染 21 基础工具基线、不进残渣恢复白名单，仅在 `mode !== 'off'` 且当前 chat 含视频时按需挂载；复用 `resolveMessageRef`、同轮 `msgId#videoIndex` 去重、与 `view_image` 共享 `12 MiB` 关键帧预算墙并写入 `turnMetaBody.video.reviewed[]`。

### 4. 前端设置 UI 补全

- **接口与模型识别**：`apps/web/src/lib/api.ts` 补齐 `getVideo` / `saveVideo` / `precheckVideo` / `clearVideoCache` / `pruneVideoFiles` 与 `isKnownVideoModel`。
- **视频理解设置卡片**：新建 `apps/web/src/components/settings/VideoCard.tsx` + `apps/web/src/components/VideoCardBody.tsx` 并挂载到 `VisionTab.tsx`，提供 4 档切换、预检表、VLM 模型/策略配置、Vault 锁定提示、全量护栏参数与缓存/远端文件统计和清理按钮（设置声明由 `55 → 56`）。
- **Agent 能力开关**：`AgentsTab.tsx` + `AgentModelTierCards.tsx` 主档/省电档补齐 `supports_video` 开关与已知 Gemini 视频模型徽标（不自动覆写用户已有勾选）。

---

## 二、验收与实测

- **基线**：`v1.21.0` 为 **168 套 / 5,208 项**（`accept-video.mjs` 一期 16 项）。
- **专项验收补齐**：
  - `scripts/accept-video.mjs` 从 16 项补齐至 **28/28 全绿**（更新 `A-05` 与 `F-02`，新增 `C-01~C-05`、`D-01`、`E-01~E-04`、`F-01`、`F-04`）；
  - 路由快照 `163 → 164`，全局设置键维持 `53`，设置声明 `55 → 56`，基础工具基线维持 `21`。
- **全量回归与构建**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 全量并发回归：**168/168 套 / 5,220/5,220 项**全绿。
- **本地 `dist` 实测**：
  - 本机线上服务 `http://127.0.0.1:2333` 已重启平滑升级至 **`v1.22.0 / schema v16 / pid=115208 / locked=false`**；
  - `/api/video`、`/api/video/precheck`（13 个托管 agent）、`POST /api/video/files/prune` 冒烟均通过。
- **未手测范围（如实登记）**：
  - 浏览器实机点验视频上传/播放/离线抽帧、`VideoCard` / `AgentsTab` 交互以及真实上游 Gemini 原生视频直传与 Files API 调用尚未实机手测；
  - 前期既有待手测项沿用登记：`v1.20.3` 推理活体收敛、`v1.20.2` `CoreLimitsCard`、`v1.20.1` 会话段删段、`v1.20.0` 真实生图、`v1.19.0` 便携首启解锁、`v1.18.0` DSH 宿主重启 B4。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖；视频理解默认维持 `mode = 'off'`，未手动开启时不产生额外模型调用费用。
- **发布状态**：已打包签名（`backups\release\v1.22.0\`，zip `80,288,594 B / 3342 文件`，SHA256 `214d4676c9ec9356c74b395324dd86d016d1591b8d1e212ce6efbc64aafb8158`，签名与哈希校验通过，便携包验收 33/33）并发布 GitHub Release `v1.22.0`（只挂 zip）。
