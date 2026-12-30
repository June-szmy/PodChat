# CHANGELOG · v1.22.3

> 发布日期：2026-12-30 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：彻底修复 Gemini 原生多模态工具 400、视频内联动态墙与 Vertex AI Files API 0ms 短路、前端抽帧透传与发图/发视频上限调优

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖；彻底修复 Gemini 原生（含 Vertex AI）调用 `view_image` / `view_video` 注入媒体必报 HTTP 400（`ChatMessage` 新增当轮内存字段 `mediaParts`，Gemini 3+/4 走官方 `functionResponse.parts`，严禁含 `functionResponse` 的 `user` turn 顶层混拼 `text`/`inlineData`/`fileData` 并加固 `emptyNudges` 合并走 `system_notice`，旧版 1.x/2.x 与中转改名 `Unknown name "parts"` 400 单次降级剥离并改写回执防模型编图，OpenAI/Anthropic 协议零改动）；移除 3 处写死的 20 MiB base64 视频内联硬墙改按 `maxInlineVideoBase64Bytes(cfg)` 编码前预判（硬顶 `160 MiB` base64 防 OOM），新增 `geminiSupportsFilesApi(baseUrl)` 对 Vertex AI 端点 0ms 短路 Files API 并清晰提示退回关键帧，遇明确 413 / payload size 400 自动剥离 `video_inline` 退关键帧单次重发模型请求（不重跑工具）；打通前端视频抽帧 `video.config` 透传（`/api/bootstrap` 下发 `videoExtract`、`store` 与 `VideoCard` 保存即同步、`Composer.tsx` 结束 6 帧死锁、`videoExtract.ts` 放开至 32 帧、边长 `1536/1024` 与 15–60s 动态总超时）；在守住 `windowTurns=1` 与 `dedup` 防重复读前提下全面放宽发图/发视频与次数上限（视频 `maxUploadBytes` `100→500 MiB`、`inlineMaxBytes` `20→100 MiB`、`inlineVideosPerTurn` `2→20`、`windowTurns` `0..5`、`keyframeCount` `12→32`、`keyframeMaxBytes` `512 KiB→2 MiB`、`maxPerTurn` `4→30`、`maxTokens` `2048→8192`、`timeoutMs` `300→600s`；人类发图/共享区/生图 `MAX_IMAGE_BYTES` `5→25 MiB` 而头像与外部 Agent 发图维持独立 `5 MiB`、`MAX_INLINE_IMAGE_BYTES` `4→20 MiB`、图+帧共享墙 `MAX_INLINE_TOTAL_BYTES` `12→64 MiB`、`vision.inlinePerTurn` `8→50`、`vision.maxPerTurn` `20→50`、`MAX_DEGRADED_DESCRIBE_PER_TURN` `9→30`、`vision.windowTurns` `0..5`、`vision.maxTokens` 补控件与 `8192` 上限、`vision.timeoutMs` `120→300s`、单条附件数 `MAX_ATTACH` `6→20`）；全量验收 **169 套 / 5,281 项**（净增 +20 项）全绿，`typecheck` 0 错、`build` + `dist/server.js` 重启冒烟通过，并在本地新启 `v1.22.3` 服务上用干净测试群实测真实 Vertex AI（`@gemini` 猫猫 / `gemini-4-neon`）验证 `view_image` 与 `view_video` 零 400 且准确识别画面细节。**

---

## 六月原话 / 拍板记录

- **六月原话**：
  - 「流汗了，还有个问题就是感觉现在的很多设置项上限都太保守了，放不开手脚。你先看看是什么问题」
  - 「看图也400」
  - 「目前感觉最明显的上限就是发图发视频。我觉得做上限最主要考虑的是防止重复读导致浪费消耗，而不是成本问题。你修吧」
  - 「你提的都没问题，我觉得问题是次数的上限比较紧。视频图片只保留一两轮，后面也不会进上下文，只用按需调用工具看，所以我觉得次数限制可以放得很松」
- **评审与拍板（2026-12-30，小嘎 / 小白 / 小咪 1 轮评审收敛，`PLAN-20261230-media-tool-400-and-limits.md` + `REVIEW-20261230-media-tool-400-and-limits.md`）**：
  - **D1 = A+自愈**：旧版 `gemini-1.*`/`2.*` 不发 `functionResponse.parts` 并同步改写回执防编图；中转改名遇 `Unknown name "parts"` 400 单次剥离重试；
  - **D2 = 160 MiB base64**：单轮原生内联视频 base64 硬保护顶（编码前预判防 OOM，可容纳单段 `100 MiB` 视频）；
  - **D3 = A**：遇明确 413 / payload size 400 自动剥离 `video_inline` 退关键帧单次重发模型请求（不重跑工具）；
  - **D4 = B**：人类发图 / 共享区 / 生图放宽至 `25 MiB`，头像与外部 Agent 发图维持独立 `5 MiB` 防刷盘；并按六月要求大幅放宽图/视频次数与单条附件数上限。

---

## 一、逐项做法与边界

### 1. Gemini 原生多模态工具 400 彻底修复（`providers/types.ts`、`core/turn/tool-loop.ts`、`providers/gemini.ts`、`core/loop-guard.ts`）

- `ChatMessage` 新增当轮内存字段 `mediaParts?: ContentPart[]`（不落库，跨轮媒体仍从 DB 原始附件装配）。
- `view_image` / `view_video` 在 Gemini 3+/4 走官方 `functionResponse.parts`（`inlineData` / `fileData` 附带唯一 `displayName`），提示文本写入 `functionResponse.response.mediaNote`，严禁含 `functionResponse` 的 `user` turn 顶层混拼 `text` / `inlineData` / `fileData`。
- 同步加固相邻同 role 合并逻辑：循环内 `emptyNudges` / `budgetNoticeSent` 等系统催答紧跟 `role: 'tool'` 时合并写入最后一个 `functionResponse.response.system_notice`（不篡改原 `response.result`），杜绝同源 400。
- 旧版 `gemini-1.*` / `gemini-2.*` 不输出 `functionResponse.parts` 并同步改写回执文本防止模型编图幻觉；中转改名模型返回 `Unknown name "parts"` 400 且本跳 0 输出时，触发单次降级开关剥离 `parts` 并改写回执重发模型请求（不重跑工具）。
- 403/404 `refreshInjectedVideoFileUris` 同步覆盖挂在 `role: 'tool'` `mediaParts` 上的 `video_file_uri`。
- OpenAI / Anthropic / Ollama 原协议零改动。

### 2. 视频内联动态墙 + Vertex AI Files API 0ms 短路 + D3 413 自动退关键帧（`core/videoinline.ts`、`core/video.ts`、`core/viewvideo.ts`、`providers/gemini.ts`、`providers/gemini-files.ts`、`core/turn/tool-loop.ts`）

- 移除 `videoinline.ts`、`viewvideo.ts`、`video.ts` 三处写死的 20 MiB base64 硬墙，改为编码前按原始字节预判 `maxInlineVideoBase64Bytes(cfg)`，硬保护顶 `HARD_INLINE_VIDEO_BASE64_CAP = 160 MiB` base64 防 Node 内存峰值 OOM。
- `providers/gemini.ts` 新增导出 `geminiSupportsFilesApi(baseUrl)`，在 `gemini-files.ts`、`videoinline.ts`、`viewvideo.ts` 前置短路 Vertex AI 端点（零网络请求、0ms 耗时），消除 6 秒盲等并给出清晰降级原因提示；`VideoCardBody.tsx` 同步补充 Vertex AI 使用建议。
- 遇上游明确 413 或 payload size 超限 400 且本跳 0 输出时，自动剥离 `video_inline` 退回预抽关键帧并仅重发模型请求 1 次（绝不重跑工具）。

### 3. 前端视频抽帧透传 `video.config`（`api/routes/system.ts`、`web/src/lib/types.ts`、`store.ts`、`VideoCard.tsx`、`Composer.tsx`、`videoExtract.ts`）

- `GET /api/bootstrap` 下发只读 `videoExtract: { maxUploadBytes, keyframeCount, keyframeMaxBytes }`；`store.ts` 接入同步状态，且 `VideoCard.tsx` 保存配置成功后即刻写入 store（无需刷新页面）。
- `Composer.tsx` 透传 `keyframeCount` / `keyframeMaxBytes` / `maxUploadBytes`，彻底结束此前恒定 6 帧死锁。
- `videoExtract.ts` 硬夹上限从 12 放开至 32 帧，抽帧边长 `MAX_FRAME_EDGE` `1024→1536` / `FALLBACK_FRAME_EDGE` `768→1024`，总超时由固定 12s 改为按帧数动态缩放 `15–60s`。

### 4. 发图 / 发视频与次数上限全面放宽（守住 `windowTurns=1` 与 `dedup` 防重复读）

- **视频配置与上传**（`core/video.ts`、`api/routes/files.ts`、`VideoCardBody.tsx`）：
  - `maxUploadBytes` 上限 `100→500 MiB`（同步去除 `files.ts` 独立写死的 100 MiB 硬编码）、`inlineMaxBytes` `20→100 MiB`、`inlineVideosPerTurn` `2→20`、`windowTurns` 保持默认 `1` 且可选范围 `0..2→0..5`、`keyframeCount` `12→32`、`keyframeMaxBytes` `512 KiB→2 MiB`、`maxPerTurn` `4→30`、`maxTokens` `2048→8192`、`timeoutMs` `300→600s`。
- **图片、识图与附件**（`media/upload.ts`、`core/vision.ts`、`api/routes/vision.ts`、`api/routes/agents.ts`、`api/routes/chats.ts`、`api/ext.ts`、`VisionTab.tsx`、`Composer.tsx`、`docs/reference/CONFIG.md`）：
  - 人类发图 / 共享区 / AI 生图 `MAX_IMAGE_BYTES` `5→25 MiB`；头像（`MAX_AVATAR_BYTES`）与外部 Agent 发图（`EXT_MAX_IMAGE_BYTES`）维持独立 `5 MiB` 防刷盘；
  - `MAX_INLINE_IMAGE_BYTES` `4→20 MiB`、图+帧共享墙 `MAX_INLINE_TOTAL_BYTES` `12→64 MiB`；
  - `vision.inlinePerTurn` `8→50`、`vision.maxPerTurn` `20→50`、`MAX_DEGRADED_DESCRIBE_PER_TURN` `9→30`、`vision.windowTurns` 保持默认 `1` 且可选范围 `0..2→0..5`、`vision.maxTokens` 补齐前端输入框与 `8192` 上限、`vision.timeoutMs` `120→300s`、单条消息附件上限 `MAX_ATTACH` `6→20`。

---

## 二、验收与实测

- **验收基线**：**169 套 / 5,281 项**全绿（较 `v1.22.2` 的 5,261 项净增 **+20 项**）：
  - `scripts/accept-provider-gemini.mjs`：24 → **31 项**（+7）；
  - `scripts/accept-video.mjs`：28 → **34 项**（+6）；
  - `scripts/accept-vision-modes.mjs`：57 → **62 项**（+5）；
  - `scripts/accept-attach.mjs`：30 → **32 项**（+2）；
  - 关键回归全绿：`accept-config-doc` 10/10、`accept-ext-image` 18/18、`accept-v1131-fixes` 16/16、`accept-shared` 49/49。
- **构建与冒烟**：
  - `npm run typecheck`：0 错；
  - `npm run build` + `dist/server.js` 重启冒烟通过（`version=1.22.3`, `schema=16`）。
- **活体实测（真实 Vertex AI 端点）**：
  - 在本地新启的 `v1.22.3` 服务上，使用干净测试群（`01MB3KS83M35GQ5N40ZB9JZFKM`）实测真实 Vertex AI（`@gemini` 猫猫 / `gemini-4-neon`）：
    - `view_image`：零 400，准确读出滑窗外原图里的红色报错文案、400 状态码、时间戳 `20:41:01`、`调用了 2 次工具 · view_image` 与模型名；
    - `view_video`：20.0156 MiB 视频超 20 MiB 内联线，0ms 短路 Vertex AI Files API 并清晰提示退回关键帧，零 400 且准确识别关键帧画面细节。
- **未手测范围（如实登记）**：
  - 真实浏览器上传 100–500 MiB 大视频与 32 帧离屏 Canvas 抽帧耗时/内存占用、`VideoCard` / `VisionTab` 新控件 UI 交互、AI Studio 直连 Files API 实网链路以及第三方中转网关 50–100 MiB 请求体隐性 413 阈值；其余既有待手测项沿用登记。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：已完成打包、签名、验签与便携包验收（33/33）并发布 GitHub Release `v1.22.3`（只挂 zip，`76.6 MB`，SHA256 `127c6924b0dc2ee68c56118b8a999bedc3072923541c38b0b8acb0adb1a35c34`）。
