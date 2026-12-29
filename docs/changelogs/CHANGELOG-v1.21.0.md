# CHANGELOG · v1.21.0

> 发布日期：2026-12-29 · schema **v16**（由 `v15` 平滑升级，零新增 npm 依赖）· by 知鱼
> 定位：视频理解一期（拍板 `1A / 2A / 3A / 4A / 5B`，批 1 + 批 2）：Schema `v16`、流式 MP4/MOV/WebM 上传与 Range 206 播放、4 档模式引擎、浏览器零 `ffmpeg` 离线抽帧与纯异步后台 VLM

---

## 一句话

**数据库 Schema 由 `v15` 平滑升级至 `v16`、零新增 npm 依赖，路由由 `158 → 163`（+5），配置真源全局设置键由 `38 → 53`（+15 个 `video.config.*`），设置页 UI 声明维持 `55`、21 工具基线保持不变；落地视频理解一期（批 1 + 批 2）完整可用闭环——新建 `schema_v16.sql`（四列复合主键 `video_cache` + `video_provider_files`）并幂等补列 `models.supports_video`；以独立封装子插件落地 `POST /api/upload/video` 流式上传（默认 `50 MiB` 绕过 `32 MiB` `bodyLimit`、显式 MP4/MOV/WebM 魔数状态机、413/415 `Connection: close` 限时排空、Windows 先关句柄再删 `.part`）并将 `GET /api/blobs/:hash` 升级支持单段 Range `206 / 416`；同步双端 `attachments.ts` 扩充 `kind: 'video'` 与独立 `videoIdx`、新建浏览器零 `ffmpeg` 离屏 `<video>/<canvas>` 抽帧 `videoExtract.ts` 与 XHR 进度/取消上传及聊天气泡 `<video>` 播放器；落地 4 档模式引擎 `core/videomode.ts`、纯异步后台 VLM 队列与 `acquireDailyBudget({ kind: 'video_vlm' })` 原子日预算 `core/video.ts` 及 `12 MiB` 共享内联预算 `core/videoinline.ts`，新增 4 条 `/api/video*` 路由且 `turn.ts` 严格守住 `1,500` 行红线；新增 `scripts/accept-video.mjs` 16 项全绿并同步重生成 `CONFIG.md`（53 全局键，10/10）与 `SUITES.md`，全量并发回归 168/168 套 / 5,208/5,208 项全绿（615.8s，对账 0），`typecheck` 0 错、`build` 通过，本机线上服务已平滑迁移至 `v1.21.0 / schema v16`。**

---

## 六月原话 / 拍板记录

- 六月原话：「5b其他a开工吧」
- 最终拍板：
  - `1A`：原生直传为主 + 关键帧降级；
  - `2A`：上传上限默认 `50 MiB`；
  - `3A`：`15 MiB` 切分 + Files API `46h` 单飞复用；
  - `4A`：首版不开放外部上传端点；
  - `5B`：分两期推进，一期先交付批 1 + 批 2 可用闭环，二期续作批 3 + 批 4。
- 设计稿：[`docs/design/20261229/DESIGN-20261229-video-understanding-draft.md`](../design/20261229/DESIGN-20261229-video-understanding-draft.md)（已定稿，拍板 `1A/2A/3A/4A/5B`）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.21.0-video-understanding.md`](../reviews/20261229/REVIEW-20261229-v1.21.0-video-understanding.md)（小嘎 / 小克 / 小白 4 轮 3/3 全员「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. Schema `v15 → v16` 与模型能力元数据

- **独立迁移脚本与幂等补列**：新建 `apps/server/src/db/schema_v16.sql`，定义四列复合主键 `video_cache(blob_hash, provider_id, model_id, strategy)` 与 `video_provider_files`；`apps/server/src/db/index.ts` 将 `SCHEMA_VERSION` 升至 `16`，严格接在 `v15` 之后迁移并幂等补列 `models.supports_video`；`dist/schema_v16.sql` 已自动打入构建产物。
- **能力元数据透传**：`core/cost.ts`（`PriceRow` / `listPrices` / `upsertPrice` / `purposeOf`）、`core/modeltier.ts`（`getModelMeta` / `isKnownVideoModel`）与 `api/routes/cost.ts`（`GET`/`PUT /api/prices`）同步透传 `supports_video`，更新价目未传该字段时保持原值不覆写。

### 2. 流式视频上传与 HTTP Range `206 / 416` 播放

- **魔数状态机与 Windows 句柄安全**：`apps/server/src/media/upload.ts` 实现显式魔数状态机 `feedVideoSniff`（MP4/MOV 支持前置 `free/wide/skip` box 与靠后兼容品牌，WebM 校验 EBML DocType `webm`，拒收伪装 HTML / PNG / matroska 返 `415`）；落地 Windows 安全关句柄 `closeWriteStream`（先关流再删 `.part`）与 `parseByteRange`。
- **独立封装流式上传与断点续播**：`apps/server/src/api/routes/files.ts` 以独立封装子插件（`removeAllContentTypeParsers` + `'*'` 流 parser）实现 `POST /api/upload/video`（默认 `50 MiB` 绕过全局 `32 MiB` `bodyLimit`，超限返 `413` + `Connection: close` 限时排空销毁，断连清 `.part` 零残留）；`GET /api/blobs/:hash` 升级单段 Range `206 / 416` 与 `Accept-Ranges: bytes`（不伤 `?size=thumb` 与 `.html` 下载）；`config.ts` `ensureDirs()` 启动清理超 1h 孤儿 `.part`。

### 3. 双端 `attachments.ts` 防漂、离线抽帧与前端播放气泡

- **双端附件口径对齐**：前后端 `attachments.ts` 同步扩充 `kind: 'video'` 与独立 `videoIdx`（3 参 `videoDescs` 向后兼容 2 参），`context.ts` / `exporter.ts` / `summarize.ts` 与 `MessageBubble.tsx` 同步适配，气泡渲染 `<video controls preload="metadata" playsInline poster=...>` 与 `<VideoNotes>`。
- **零 `ffmpeg` 离线抽帧与进度上传**：新建 `apps/web/src/lib/videoExtract.ts`，利用浏览器离屏 `<video>/<canvas>` 预抽关键帧，采用 WebP/JPEG `256 KiB` 降压并生成 `posterBlob`，编解码不支持时优雅降级；`api.ts` 新增 XHR `uploadVideo` 实时进度与取消能力，联动 `Composer.tsx`（含 `sendTarget.kind === 'blocked'` 禁用拦截）。

### 4. 4 档视频模式引擎、纯异步后台 VLM 与原子日预算

- **双口径真值表与配置校验**：新建 `apps/server/src/core/videomode.ts` 承载 1A（13 行）与 1B（10 行）双口径真值表；新建 `apps/server/src/core/video.ts` 管理 15 个 `video.config.*` 配置键（严格校验、`windowTurns: 0` 不被 `||` 吞、`video_cache` 四列隔离）。
- **纯异步后台 VLM 与原子日预算**：`core/video.ts` 落地纯异步并发队列，接入 `acquireDailyBudget({ kind: 'video_vlm' })` 原子预占与 `stickyDebt`，具备 `VaultLockedError` 守卫、`isChatBraked` / `isSessionDeleting` `AbortSignal` 中止、`patchMessageBody` 回写与 WS `message_updated` 广播。
- **共享内联预算与接口收口**：新建 `apps/server/src/core/videoinline.ts`，与图片共享 `12 MiB` base64 墙并单调抽疏覆盖首尾帧；`routes/vision.ts` 新增 `GET`/`PUT /api/video`、`GET /api/video/precheck`、`POST /api/video/cache/clear`（总路由 `158 → 163`）；`core/turn.ts` 严格控行 `1,500` 守住红线。

---

## 二、验收与实测

- **基线**：`v1.20.3` 为 **167 套 / 5,191 项**。
- **新增与同步套件**：
  - 新增 `scripts/accept-video.mjs` **16 项全绿**（`A-01~A-05`、`B-01~B-05`、`D-02~D-05`、`F-02`、`F-03`）；
  - `scripts/accept-attachments.mjs` 扩至 **33 项**（+1）；
  - 13 套历史套件与 `accept-proxy.mjs` 同步 `schema 16`，`accept-l3-memory-reorg.mjs` 放宽路由下限 `>= 158`；
  - 同步重生成 `docs/reference/CONFIG.md`（**53 全局键，10/10**）与 `docs/reference/SUITES.md`；路由 `158 → 163`（+5）、设置页 UI 声明维持 `55`、21 工具基线不变。
- **全量回归与构建**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过（`dist/schema_v16.sql` 到位）；
  - 全量并发回归：**168/168 套 / 5,208/5,208 项**全绿（615.8s，对账 0）。
- **本地 `dist` 实测**：
  - 升级前留存冷备 `backups/pre-v16-20261229/app.db`；
  - 本机线上服务 `http://127.0.0.1:2333` 已重启平滑迁移至 **`v1.21.0 / schema v16 / pid=114696 / locked=false`**；
  - 实测 `/api/video` 默认 `mode=off`、`maxUploadBytes=52428800`，`/api/video/precheck` 返回 13 个托管 agent。
- **二期预留与未覆盖范围（不写成已验）**：
  - 下一版（`v1.21.1` / `v1.22.0`，批 3 + 批 4）待补：Gemini 原生 `video_inline`/`video_file_uri` 直传与 Files API `46h` 单飞缓存、`POST /api/video/files/prune`、按需回看工具 `view_video`（独立 `VIDEO_TOOLS`，接入前先为 1,500 行的 `turn.ts` 腾出行数）、`VisionTab.tsx` 视频卡片与 `AgentsTab.tsx` `supports_video` 开关 UI，以及 `accept-video.mjs` 补齐剩余 12 项至全 28 项；
  - 浏览器实机上传大视频、Range 拖拽进度条、离屏抽帧与真实上游 VLM 调用待实机复测。

---

## 三、升级与回退提示

- **Schema `v15 → v16` 自动迁移**：首次启动自动创建 `video_cache` / `video_provider_files` 并幂等补列 `models.supports_video`，零新增 npm 依赖；视频理解默认 `mode = 'off'`，未手动开启时不产生额外模型调用费用。
- **冷备与回退边界**：本机升级前已留存 `backups/pre-v16-20261229/app.db`；若需回退至 `v1.20.3`（schema `v15`），需恢复该 `v15` 备份库。
- **发布状态**：已完成便携包打包、SSH 签名与哈希验签（`backups\release\v1.21.0\`，zip 80,237,769 B / 3336 文件，sha256 `88829acc21ade3ccd275f4affa549e41298ccb832d2c71a955920503e9934da3`，便携包验收 33/33）并上传 GitHub Release `v1.21.0`（只挂 zip）。
