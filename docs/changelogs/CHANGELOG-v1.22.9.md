# CHANGELOG · v1.22.9

> 发布日期：2027-01-02 · schema **v16**（0 schema 变更维持 `v16`，0 后端新增路由，0 新增 npm 依赖，0 新增设置页组件声明维持 66 项；`vision.config` 新增 1 字段 `gifMaxFrames`，已同步 `docs/reference/CONFIG.md`）· by 知鱼
> 定位：动态 GIF 分片 4×3 雪碧图自适应抽帧理解（`#3b` · 前端 WebCodecs `ImageDecoder` 16×16 灰度 MAD 去重 + 变化弧长均匀采样 + 零水印紧凑网格拼图 + 会话范围帧绑定 LRU + 后端三链路统一拼图提示词与全链路 32 张 / 64 MiB 联合封口）

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零后端新增路由、零新增 npm 依赖、零新增设置页组件声明（维持 66 项，仅 `vision.config` 新增 1 字段 `gifMaxFrames` 并同步 `docs/reference/CONFIG.md`）；完成 `#3b` 动态 GIF 分片雪碧图自适应抽帧理解——① 前端新建 `apps/web/src/lib/gifExtract.ts` 并联动 `videoExtract.ts` / `api.ts` / `store.ts` / `VisionTab.tsx` / `Composer.tsx`：WebCodecs `ImageDecoder` + 统一 `ArrayBuffer` 读取，超 120 帧均匀预采样，两遍极轻解码（第一遍 `16×16` 灰度 MAD 阈值 `0.015` 贪心去重 + 有效变化帧/变化弧长自适应定页 + `[prevIdx+1, E-K+m]` 弧长均匀采样与最小下标 tie-break；第二遍按紧凑网格 `1×2..3×4`、单格限高 360px / 限宽 640px / 不放大且多页末张同样收紧合成 `2px` `#E5E7EB` 分割线 + `#FFFFFF` 白底 0 水印雪碧图），`1 MiB` 压缩阶梯（`1.0x@0.82 → 1.0x@0.65 → 0.75x@0.65`）+ 超 `2 MiB` 前端弃页护栏，`prepareGifKeyframes` 整体 15s `Promise.race` + `settled` 状态锁防编码挂起与迟到回写，静态/全重复/无 `ImageDecoder`/超时静默退普通单图，`VisionTab.tsx` 新增「动态 GIF 最大抽帧数」下拉（`12/24/36/48/60`，默认 `36`，保存即同步 `store.gifExtract`），保持 `#3a` 原动图播放与零气泡角标；② 后端双端 `VideoKeyframe` 补 4 个向后兼容网格可选字段（`gridRows`/`gridCols`/`gridFrames`/`tsEndSec`，单条 GIF 最多 5 页，残缺/越界页整页判废剔除），`POST /api/upload` 既有 `Querystring` 补可选 `chatId` 维护 `${chatId}::${blobHash}` 会话范围绑定 LRU（验 `repo.getChat(chatId)`、TTL 15 分钟、上限 2048），`POST /api/chats/:id/messages` 跨会话重放或未登记整批剥离退单图，外部通道 `ext.ts:735` 白名单锁死不收 `keyframes`；③ 抽取共用 `resolveGifKeyframes`（清洗→磁盘实读 MIME 与 2 MiB 硬顶→双预算抽疏→最终送模 `selected` 含网格元数据定 `visionCacheKey` `${blobHash}#gifkf:<16hex>`，退原图回退原 `blobHash` 与单飞键），三链路统一零水印单/多页拼图中文提示词，无 `keyframes` 单图补 20 MiB VLM 保护，全链路联合封口 `MAX_INLINE_IMAGE_PARTS = 32` 与 `64 MiB`（`InlinePlan.imageParts` → `videoinline.ts` → `turn.ts:418,455` 仅 +3 行稳守 `<= 1500` 行红线 → `newViewImageState` + `downgradeInlineVideosToKeyframes` 同池扣减，`filetools.ts:905` 以不可枚举属性透传 `_gifKeyframes` 给 `tool-loop.ts` 零二次重选且不落库 `filePath`，兼容四家 Provider），`video.ts`/`videoinline.ts`/`gemini-files.ts` 禁 `image/gif` 走原生视频与 Files API 双保险；④ 新增 `scripts/accept-v1229-gif-keyframes.mjs`（37 项真断言并登记 `scripts/lib/suites.mjs`），全量套件总数 **174 套 / 5,475 项**（较 `v1.22.8` 净增 **+1 套 / +37 项**）。**

---

## 评审与拍板记录

- **前置排期（2026-12-31 14:12 六月拍板，纪要 `docs/reviews/REVIEW-20261231-ux-polish-and-settings.md`）**：
  - 锁定 `#3b` 动态 GIF 抽帧理解排入 `v1.22.9` 收官。
- **两阶段多 Agent 评审（群 `v1.22.9 方案评审：动态 GIF 抽帧理解（#3b）` `01MBACNFP3APNKFJTZC4KECY4P`，小嘎 / 小白 / 小咪 / 知鱼 两阶段共 7 轮，定稿方案 `docs/plans/PLAN-20270102-gif-keyframes-v1229.md` v7 591 行，评审纪要 `docs/reviews/REVIEW-20270102-v1229-gif-keyframes.md`）**：
  - **第一阶段（v1→v5，5 轮）**：安全与预算底座评审 3/3 全员「能」、0 阻塞，封死跨会话重放、前端编码挂起、缓存串味与全链路超 32 张 / 64 MiB 风险；
  - **第二阶段（新会话段 `01MBAQMCT2EJFHBYRBR50XZJ5V`，v6→v7，2 轮）**：按六月 2027-01-02 16:05 拍板升级为分片 4×3 雪碧图 + 16×16 灰度相似度自适应抽帧 + `vision.config.gifMaxFrames` 架构复审 3/3 全员「能」、0 阻塞，现场 4×4 零序号拼帧图多模型眼力实测 3/3 满分（精准顺读连续动作、零漫画分镜误判）。

---

## 一、逐项做法与边界

### 1. 前端分片 4×3 雪碧图与 16×16 灰度相似度自适应抽帧

- **纯模块与抽帧流水线（新建 `apps/web/src/lib/gifExtract.ts`，更新 `videoExtract.ts`、`api.ts`、`store.ts`、`VisionTab.tsx`、`Composer.tsx`）**：
  - WebCodecs `ImageDecoder` + 统一 `ArrayBuffer` 读取，超过 120 帧均匀预采样，两遍极轻解码并逐帧释放 `image.close()` / `decoder.close()`；
  - 第一遍以 `16×16` 灰度 MAD（阈值 `0.015`）贪心去重，按有效变化帧与变化弧长自适应定页，使用 `[prevIdx+1, E-K+m]` 可行区间弧长均匀采样并固定等距最小下标 tie-break；
  - 第二遍按紧凑网格（`1×2..3×4`，单格限高 360px / 限宽 640px / 不放大，多页末张同样收紧，绝不循环凑帧）合成 `2px` `#E5E7EB` 分割线 + `#FFFFFF` 白底 0 水印雪碧图；
  - 单页采用 `1 MiB` 压缩阶梯（`1.0x@0.82 → 1.0x@0.65 → 0.75x@0.65`）+ 超 `2 MiB` 前端弃页护栏；`prepareGifKeyframes` 整体 15s `Promise.race` + `settled` 状态锁防止编码挂起与迟到回写；
  - 静态 GIF、全重复帧、环境无 `ImageDecoder` 或超时均静默回退普通单图；保持 `#3a` 原动图播放与零气泡角标；
  - `VisionTab.tsx` 在既有组件内新增「动态 GIF 最大抽帧数」下拉（`12/24/36/48/60`，默认 `36`，0 新增设置页组件声明），保存后同步更新 `store.gifExtract`。

### 2. 后端配置、网格元数据结构与会话维度帧绑定

- **配置与数据结构（`types.ts`、`attachments.ts`、`routes/vision.ts`、`routes/system.ts`、`gen-config-doc.mjs`、`docs/reference/CONFIG.md`）**：
  - `VisionConfig` 新增 `gifMaxFrames`（默认 `36`，枚举 `12/24/36/48/60`）并经 `/api/bootstrap` 下发 `gifExtract`；已同步更新 `docs/reference/CONFIG.md`；
  - 双端 `VideoKeyframe` 补齐 4 个向后兼容网格可选字段（`gridRows` / `gridCols` / `gridFrames` / `tsEndSec`），单条 GIF 最多 5 页拼图，残缺或越界网格页整页判废剔除（避免多帧拼图误降级为静态单帧）。
- **会话范围帧绑定防重放（`upload.ts`、`files.ts`、`chats.ts`、`ext.ts`）**：
  - `POST /api/upload` 既有 `Querystring` 补可选 `chatId`（0 新增路由），维护 `${chatId}::${blobHash}` 会话范围绑定 LRU（校验 `repo.getChat(chatId)` 存在、TTL 15 分钟、上限 2048）；
  - `POST /api/chats/:id/messages` 遇跨会话重放或未登记拼图页整批剥离并退单图；外部通道 `ext.ts:735` 白名单锁死不接收 `keyframes`。

### 3. 统一拼图提示词、复合缓存键与全链路 32 张 / 64 MiB 联合封口

- **唯一选页、缓存键与三链路提示词（`vision.ts`、`visioninline.ts`、`orchestrator.ts`）**：
  - 共用 `resolveGifKeyframes` 统一完成「清洗 → 磁盘实读 MIME 与 2 MiB 硬顶校验 → 双预算抽疏 → 以最终送模 `selected`（含网格元数据）生成 `visionCacheKey` `${blobHash}#gifkf:<16hex>`」，退原图时缓存键与单飞键均回退原 `blobHash`；
  - 后台 VLM、主模型自看与 `view_image` 三链路统一使用零水印单/多页拼图中文提示词（声明非漫画分镜、先左到右再上到下阅读、忽略空白底色格、抽疏缺页提示、`totalGridFrames === 1` 切静态单帧预览、自定义 `cfg.prompt` 前置叠加）；无 `keyframes` 单图补 20 MiB VLM 保护。
- **全链路双约束联合封口与视频禁入双保险（`video.ts`、`videoinline.ts`、`viewimage.ts`、`filetools.ts`、`turn.ts`、`turn/tool-loop.ts`、`gemini-files.ts`）**：
  - 全链路联合封口 `MAX_INLINE_IMAGE_PARTS = 32` 与 `64 MiB`：`InlinePlan.imageParts` → `videoinline.ts` 首发选帧前先扣自看 → `turn.ts:418,455` 最小透传（仅 +3 行稳守 `<= 1500` 行红线）→ `newViewImageState` + `downgradeInlineVideosToKeyframes` 同池扣减；
  - `filetools.ts:905` 以不可枚举属性透传 `_gifKeyframes` 给 `tool-loop.ts`（零二次重选且绝不序列化 `filePath` 落库），兼容四家 Provider；
  - `video.ts` / `videoinline.ts` / `gemini-files.ts` 禁止 `image/gif` 走原生视频与 Files API 双保险。

### 4. 契约与测试同步

- 新增 `scripts/accept-v1229-gif-keyframes.mjs`（**37 项**真断言，覆盖网格布局/缩放/弧长采样真值、配置下发与 `CONFIG.md` 同步、会话绑定防跨会话重放、前端依赖注入硬截止、三链路提示词与全链路 `32 张 / 64 MiB` 联合封口），已登记至 `scripts/lib/suites.mjs`。

---

## 二、验收与实测

- **验收基线**：全量套件数 **174 套 / 5,475 项**（较 `v1.22.8` 的 `173 套 / 5,438 项` 净增 **+1 套 / +37 项**）：
  - 专项与回归：`accept-v1229-gif-keyframes` **37/37**、`accept-vision` **41/41**、`accept-vision-modes`、`accept-vision-context`、`accept-video` **34/34**、`accept-attachments` **33/33**、`accept-route-split` **44/44**、`accept-settings-split` **24/24**、`accept-mobile-layout`、`accept-v1226-ux-fixes`、`accept-config-doc`、`accept-turn-split`、`npm run typecheck`、`npm run build` 全部通过；
  - 本机 `127.0.0.1:2333` 已重启至 `v1.22.9 / schema v16 / locked=false / pid=115124`（`gifExtract.maxFrames=36`）。
- **未手测项（如实登记）**：
  - 真实 Chrome / Edge / Tauri WebView2 实机手测 3~4 张样本 GIF（5 帧循环、50+ 帧高动态剧情、透明/局部 disposal method、静态 1 帧 GIF）及设置页 `36→60` 切换与真实外部多模态上游理解表现。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 后端新增路由、0 新增 npm 依赖、0 新增设置页组件声明（维持 66 项），`vision.config.gifMaxFrames` 默认 `36` 向后兼容旧配置，替换 `dist` 重启即可生效。
- **发布状态**：便携包打包签名与 GitHub Release 发布待本批收尾检查通过后推进并同步 `docs/release/README.md`。
