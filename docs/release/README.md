# 发布签名（便携包）

从 **v0.21.9** 起，便携包发布时不再只有一个 zip，而是一个发布目录：

| 文件 | 作用 |
|---|---|
| `podchat-portable-v<版本>-win-x64.zip` | 主包 |
| `SHA256SUMS.txt` | zip 的 SHA256 清单（UTF-8 无 BOM） |
| `SHA256SUMS.txt.sig` | 用发布私钥对清单做的 SSH detached 签名（ed25519，namespace = `podchat-release`） |
| `allowed_signers` | 校验方用：哪个公钥算 `podchat-release` |
| `podchat-release.pub` | 发布公钥本体 |
| `verify-release.cmd` / `.ps1` | 一键校验（双击 `.cmd`） |
| `RELEASE-NOTES.txt` | 版本、大小、哈希、公钥指纹 |

## 公钥指纹（贴发布页，防公钥被换）

```
SHA256:SFyGfxHWwAoVq0HwX18lajaacS4LHlyB+4hZN4G4/zY
```

发布公钥：

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBWNlCd1XxrBbYW9ukwrVkY7N6ZCa2QqpTY5i1yz3fzm podchat-release (June)
```

下载后对一眼：`ssh-keygen -l -f podchat-release.pub` 的输出要和上面这一行一致。

## 对方怎么验

双击发布目录里的 `verify-release.cmd`，看到「**结论：全部通过**」就行。
命令行等价写法：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\verify-release.ps1
```

它做两件事：验签名（`SHA256SUMS.txt` 是不是 `podchat-release` 签的）、按清单逐文件比 SHA256。
**老系统没有 ssh-keygen**（Win10 1809 以前）：脚本会明说「签名没验」，只比哈希，那就拿发布页上的 SHA256 人工对。

## 为什么不是 Windows 的「代码签名」

Windows 认的 Authenticode 有两个硬门槛：

1. **证书要买**：OV/EV 代码签名证书一年两千上下，2023 年后 CA 还强制硬件令牌或云 HSM，个人申请渠道很窄；
2. **咱们自己的入口签不了**：便携包自己写的那部分就是 `start.cmd` / `launcher.mjs`，`.cmd`、`.mjs` **不在 Authenticode 支持的格式里**（只认 exe/dll/ps1 等）。要让「没签名」彻底消失，得把入口改成 exe 再签 —— 那是另一个工程量。

所以现在的方案保证的是「**包没被换过、确实是发布者签的**」，**不承诺消掉 SmartScreen 首次提示**（那个是按证书 + 下载声誉算的）。
哪天真要上 Authenticode，`scripts/release-sign.mjs` 里加一段 `signtool sign /fd sha256 /tr <RFC3161 时间戳>` 就行，清单和校验脚本不用动。

## 私钥在哪、怎么备份

- 位置：`%USERPROFILE%\.ssh\podchat-release`（配 `.pub`），**无口令**
- 它在本机就等于「发布者身份」，别传给别人
- **丢了不能续签**：只能 `node scripts/release-sign.mjs --init-key` 换新钥匙，然后重新公示公钥和指纹（旧包的签名还能验，但新包对不上旧指纹了）
- 备份建议：`podchat-release` + `podchat-release.pub` 一起放进加密盘或密码管理器

## 发新版的三步

```powershell
node scripts\pack-portable.mjs      # 打包 → backups\podchat-portable-v<版本>-win-x64.zip
node scripts\release-sign.mjs       # 哈希 + 签名 + 凑好 backups\release\v<版本>\
# 把 backups\release\v<版本>\ 整个目录传发布页
```

头一次用这台机器发版，先跑一次 `node scripts\release-sign.mjs --init-key` 生成本机私钥。

## 实现细节（给以后改的人）

- `scripts/release-sign.mjs`：算哈希 → 写清单 → `ssh-keygen -Y sign -f <key> -n podchat-release SHA256SUMS.txt` → 复制公钥/校验脚本/发布说明。
- `scripts/portable/verify-release.ps1`：把清单、签名、allowed_signers 复制到一个**纯 ASCII 临时目录**再验 —— Windows 的 `ssh-keygen` 8.1 打不开含中文的参数路径（会把 UTF-8 字节当八进制转义），zip 名和发布目录都可能带中文，绕开它。
- 签清单不签 zip：清单小、以后多文件也只签一份、SHA256 已经覆盖 zip。

## 变更记录

- **2026-12-29**：**v1.22.0**（视频理解二期：批 3 + 批 4 全量收官，承接 `v1.21.0` 拍板 `1A / 2A / 3A / 4A / 5B` 与定稿设计，by 知鱼：0 schema 变更维持 **`v16`**、0 新增 npm 依赖；`ContentPart` 扩展 `video_inline` / `video_file_uri`，`GeminiNativeAdapter.capabilities.videoParts = true` 原生直传，OpenAI / Anthropic / Ollama 遇视频 part 安全降级占位文本并修复 `ollama.ts` 抛 `TypeError` 隐患，Mock 回显 `[视频:inline]`/`[视频:uri]`，后台 VLM 支持 `strategy === 'native'` 与 403/404 自愈；新建 `providers/gemini-files.ts` 落地 Gemini Files API `46h` 整段单飞复用、Resumable Start + 反 SSRF 同源/HTTPS 校验、流式 Finalize、指数退避轮询、OAuth 401 单次刷新、`FAILED` 远端清理与 403/404 自愈（全走 `outbound.ts` `purpose: 'video_upload'` 过 AST C1~C6），`routes/vision.ts` 新增 `POST /api/video/files/prune`（总路由 `163 → 164`）；抽离 `core/turn-finalize.ts` 将 `core/turn.ts` 从 `1,499` 行降至 `1,295` 行，升级 `applyTurnVideo` 异步直传（15 MiB 切分 + 20 MiB 内联墙 + 反注入头注 + `300 tok/s` 预留 + 403/404 自愈），新建 `core/viewvideo.ts` 独立导出 `VIDEO_TOOLS` 按需挂载 `view_video`；前端补齐 `api.ts` 5 个视频接口与 `isKnownVideoModel`，新建 `VideoCard.tsx` + `VideoCardBody.tsx` 挂至 `VisionTab.tsx`（设置声明 `55 → 56`），`AgentsTab.tsx` + `AgentModelTierCards.tsx` 主档/省电档补齐 `supports_video` 开关与已知 Gemini 视频模型徽标；`scripts/accept-video.mjs` 补齐至 **28/28 全绿**，全量 168/168 套 / 5,220/5,220 项全绿（461.5s），`typecheck` 0 错、`build` 通过，本机线上服务已平滑升级至 `v1.22.0 / schema v16 / pid=115208 / locked=false`）。发布目录 `backups\release\v1.22.0\`，zip **80,288,594 B（76.6 MB）/ 3342 文件**，sha256 `214d4676c9ec9356c74b395324dd86d016d1591b8d1e212ce6efbc64aafb8158`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.22.0`（只传 zip）**
- **2026-12-29**：**v1.21.0**（视频理解一期：批 1 + 批 2，DESIGN 定稿 4 轮三方评审 3/3「能」，六月拍板 `1A / 2A / 3A / 4A / 5B`，by 知鱼：Schema 由 `v15` 平滑升级至 **`v16`**，新建 `schema_v16.sql`（`video_cache` 四列主键 + `video_provider_files`）并幂等补列 `models.supports_video`，零新增 npm 依赖；`POST /api/upload/video` 独立作用域流式上传默认 `50 MiB` 绕过全局 `32 MiB` `bodyLimit`，MP4/MOV/WebM 显式魔数状态机与 Windows 先关句柄再删 `.part`，`GET /api/blobs/:hash` 升级 HTTP Range `206 / 416` 流式播放；双端 `attachments.ts` 扩充 `kind: 'video'` 与独立 `videoIdx` 防漂、浏览器零 `ffmpeg` 离屏 `<video>/<canvas>` 抽帧 `videoExtract.ts` + XHR 进度/取消上传与气泡 `<video>` 播放器/`<VideoNotes>`；新建 4 档模式引擎 `core/videomode.ts`（1A/1B 双口径真值表）、纯异步后台 VLM 队列与 `acquireDailyBudget({ kind: 'video_vlm' })` 原子日预算 `core/video.ts` 及 `12 MiB` 共享内联预算 `core/videoinline.ts`，新增 4 条 `/api/video*` 路由且 `core/turn.ts` 守住 `1,500` 行红线；路由 `158 → 163`（+5）、全局设置真源键 `38 → 53`（+15 个 `video.config.*`）、设置页 UI 声明 55 与 21 工具基线不变；新增 `accept-video` 16 项、`accept-attachments` 扩至 33 项，同步 `CONFIG.md`（10/10）与 `SUITES.md`，全量 168 套 / 5,208 项全绿，`dist/schema_v16.sql` 已打包到位）。发布目录 `backups\release\v1.21.0\`，zip **80,237,769 B（76.5 MB）/ 3336 文件**，sha256 `88829acc21ade3ccd275f4affa549e41298ccb832d2c71a955920503e9934da3`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.21.0`（只传 zip）**
- **2026-12-29**：**v1.20.3**（多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传，PLAN v3 3 轮三方评审 3/3「能」，by 知鱼：新建 `core/loop-guard.ts` 接入 `core/turn/tool-loop.ts` 拦断紧邻重复正文（归一化 `>= 24` 字）+ 调工具与连续 3 次规范化同参工具调用，补齐规则 B 切段自洽与终态重复正文去重并透出 `body.loop_guard`；`StreamRequest` 增 `toolChoice?: 'auto' | 'none' | 'omit'` 映射四家 Provider，以单跳瞬态标志 `nextHopNoTools` / `isForcedNoToolsHop` 在收尾跳与催答跳硬禁工具并设入口防偷调硬闸，修复 `budgetNoticeSent` 在 `useNativeToolRole` 下的上下文断层；`openai-compat` 落地单跳 `4,096` / 整轮 `12,000` 字纯内存思考回传、`ctx.messages` 不可变 + `projectMessagesForHop` 出站浅拷贝与 4 分类器双单调 400/422 精准降级（排除上下文超长，跨 Provider 零泄漏）；新增 `accept-tool-loop-guard` 24 项，同步 `CONFIG.md` 与 `SUITES.md`，全量 167 套 / 5191 项全绿；路由 158 / 设置声明 55 / 工具 21 / schema v15 均不变，无迁移）。发布目录 `backups\release\v1.20.3\`，zip **80,171,204 B（76.5 MB）/ 3329 文件**，sha256 `14f343e081d1bb90b93cea12b20192dbf65108c7a5623ce0ab856f85dd414669`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.20.3`（只传 zip）**
- **2026-12-29**：**v1.20.2**（L3 记忆分类重组、去重治理与可调字数上限，DESIGN v2 2 轮前置讨论 + 2 轮三方终审 3/3「能」：将 `persona` 从 L3 记忆块与展示层 6 处全链路剥离并回归 Agent 人设字段，L3 收敛为 `relation`（关系沉淀）+ `rules`（纠偏守则）两块零迁移；新建 `core/core-limits.ts` 与 `settings['memory.core_limits']`（默认 `800 / 2500 / 1500`，单块顶 `4000`，合计配置预算硬顶 `8000`，`persona` 下限 `1`，L3 块可设 `0` 禁用且保留存量，`BEGIN IMMEDIATE` 单事务部分更新 + `version` / `409 VERSION_CONFLICT`）；新增 `GET/PUT /api/memory/core-limits` 与 `/api/bootstrap` 透出、`PUT /memories/core/persona` 返 `400`、`PUT /api/agents/:id` 按 `normEol` 未改人设放行其他字段；根治人设重复与双重回灌（删催写句、空块不渲染、`searchSegment()` 传 `excludeTiers: ['L3_core']` 覆三路、写入后 `checkCoreDedupe` 轻量软提示）、彻底移除 `readCoreBlocks` `.slice` 静默截断、补齐 `rollbackCoreBlock` 单事务 FTS 同步与 `tool-loop` `memory_op` `layer: 'L3'`、接入动态 `buildMemoryTools` 守住三态 21 工具 `< 2600` 字；前端新增 `corelimits.ts` 与 `CoreLimitsCard`（删 `PERSONA_LIMIT`），同步路由 156→158、设置声明 55、`CONFIG.md` 10/10 与 `TOOL-PROMPTS.md`；新增 `accept-l3-memory-reorg` 20 项，全量 166 套 / 5167 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.20.2\`，zip **80,161,826 B（76.4 MB）/ 3327 文件**，sha256 `3d1088de97c768f567f03e6067ae7b41d43ab3e64cdeafd29bfa99c04bcf78e6`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.20.2`（只传 zip）**
- **2026-12-29**：**v1.20.1**（会话段交互精简、已归档段查看拦截与安全删除，DESIGN v2 2 轮三方终审 3/3「能」：撤除前端 `writeTarget` / 落点栏与顶部「新会话」按钮，改为顶部段切换器与左栏右键「新建会话段」并存；`sendtarget.ts` 3 态 `resolveSendSessionId` 与 `sessionsReqSeq` 防并发乱序；点击已归档段弹提示拦截、取消归档自动切入、新增 `DeleteSessionConfirmModal` 二次确认；后端新增 `DELETE /api/sessions/:id`、`deletingSessions` 锁、`chat.seq_floor.<chatId>` 单调水印、单事务删 `messages_fts → messages → sessions` 并保留账本/记忆/缓存/Blob，以及 `retry`/`continue` 对已归档段返回 `409 SESSION_ARCHIVED`；路由 155→156；新增 `accept-session-ux-delete` 18 项，全量 165 套 / 5147 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.20.1\`，zip **80,148,204 B（76.4 MB）/ 3325 文件**，sha256 `9f3a6188eff6fbde86d69cc8ea8db647f6a5086902733ae32801b728fed80bce`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.20.1`（只传 zip）**
- **2026-12-29**：**v1.20.0**（LLM 多模型候选生图与最小形态按日预算硬闸，DESIGN v5 5 轮评审 3/3「能」：新增 `settings['imagegen.config']` 多候选列表上限 16 + `defaultModelKey` + 动态白名单 `model` 参数与 `note` 说明、独立 `IMAGE_GEN_TOOLS` 守住 21 工具基线、OpenAI Images 与 Gemini 原生 `generateContent` / Imagen `:predict` 双协议（抽离共享 `resolveGeminiHeaders` + OAuth2 401 刷新）、外链 4 路 SSRF `minRing: 2` + 5 MiB 流式截断 + 魔数验真拒收 SVG/HTML、四阶段事务落 `kind: 'image'` + `nextAttemptIdx` + `visioninline` 防 N 倍喂图、`POST /api/image-gen/test` 同源硬闸 + 5 次/分限流 + 零价覆盖门禁 `UNPRICED_TEST_REQUIRES_DAILY_LIMIT`、`settings['budget.daily']` 零 Schema 按日预算硬闸、`detail GLOB 'image_gen:*'`、`stickyDebt` 原子落盘 `data/budget-sticky-debt.json`、跨午夜假时钟、对话每跳保守预占与轻量重查、前端「AI 生成」角标与 `ImageGenCard` / `DailyBudgetCard`；路由 149→155、设置声明 53→55、`CONFIG.md` 10/10；新增 `accept-image-gen` 32 项，全量 164 套 / 5129 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.20.0\`，zip **80,142,993 B（76.4 MB）/ 3325 文件**，sha256 `4e964c26363a0eccbef03b3da1f37bd270406b623a15db823bbfa4ef88258f73`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.20.0`（只传 zip）**
- **2026-12-29**：**v1.19.0**（便携版二期 / 原 R7，完成 v1.14.0~v1.19.0 路线图 9/9 收官：服务端生成 32B 随机 `shutdownToken` 写 `.runtime.json`、单飞 `gracefulShutdown`（8s 看门狗、503 拒新放行 `/api/health` 与 `/api/shutdown`、空闲 120ms flush 窗口防并发 TCP reset、即时唤醒 `/wait` & `/events/wait` 返回 `interrupted`、停全部定时器、2s 排空在途回合与 `cost_ledger` 后 `abortAllActiveChats` + 300ms 收尾、强断 WS、`Promise.race([app.close(), 2s])`、停机前临时归零 `PRAGMA busy_timeout = 0` 防外部读锁阻塞主线程再跑 `PRAGMA wal_checkpoint(TRUNCATE)` 含 200ms 重试与 `WAL_CHECKPOINT_BUSY` 告警、删 `.runtime.json` 退出）、`POST /api/shutdown` 三重安全门（回环 IP/禁反代头 + 严格回环 Host 拒任意 `Origin` 返 `403 FORBIDDEN_ORIGIN` + 常时比对 `shutdownToken`）、`vault.ts` `lock.needsSetup` 三键全缺失判定与前端 `UnlockOverlay` 首次设密引导卡、`launcher.mjs` `DATA_DIR > portable.json > ./data` + `--setup` + `--stop`/Ctrl+C 10s 超时梯度、`pack-portable.mjs` 禁打运行态/配置；同步更新路由快照 148→149、`CONFIG.md` 与全仓历史文档漂移清理；新增 `accept-portable-shutdown` 34 项，全量 163 套 / 5097 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.19.0\`，zip **80,076,469 B（76.4 MB）/ 3319 文件**，sha256 `b5cc6cf1ce4e6f27326c8067af752e9d15861b86de464bd22fe0ac8c80f490e8`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.19.0`（只传 zip）**
- **2026-12-29**：**v1.18.0**（PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0：新增 `core/atomic-store.ts`、`core/ext-msg-quota.ts` 独立日写限 `external.msg_per_day` 默认 500、`core/ext-events.ts` 外部终态事件总线与单群 `/wait` 事件化、`core/ext-wake.ts` A5 4 道防回声硬门与有锚点 6 轮跨轮硬顶、外部↔外部互 `@` 独立开关 `external.allow_ext_to_ext_wake` 默认关、自 `@` 永久关、`GET /api/ext/events/wait` 跨群聚合长轮询与 8 并发上限、`ownProse` 剥引用、`ExternalTab.tsx` 新控件与 `mention_passthrough` 预留提示，同步推出独立插件仓 `dsh-podchat-ext 2.0.0`（`773abf8` / tag `v2.0.0`，默认全关，自测 105/105）；新增 `accept-ext-events-wait` 28 项，全量 162 套 / 5063 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.18.0\`，zip **80,066,667 B（76.4 MB）/ 3319 文件**，sha256 `cd5756269f98ac1094edc094cfc0192feb740a07b4e22eb0c82bc8acf2adc11f`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.18.0`（只传 zip）**
- **2026-12-26**：**v1.17.7**（快车道小补丁：触屏端气泡「⋯」菜单改用贴底抽屉 Bottom Sheet，解决 Android Chrome 气泡偏下时向上翻转被系统原生选字浮条与蓝色水滴遮挡的问题——`bubbleTouch.ts` 新增码点安全 `formatSelectionPreview(text, maxChars = 48)`；`ContextMenu.tsx` + `ContextMenu.module.css` 新增 `sheet` / `headerText` 贴底抽屉模式、安全区适配、44px 触控行与 `{ preventScroll: true }`；`MessageBubble.tsx` 新增 `clearSelectionIn(el)` 仅清本气泡选区并在触屏 `⋯` 唤起贴底抽屉，桌面右键与键盘菜单零变化；`accept-ux-prompt` 33→36 项，全量 161 套 / 5035 项全绿；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.17.7\`，zip **80,039,637 B（76.3 MB）/ 3311 文件**，sha256 `ebaad714785e53191e9951a5701863151a42c88f03f4a8603e80dd8b66401242`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.17.7`（只传 zip）**
- **2026-12-26**：**v1.17.6**（含 v1.17.5：便利性、移动端选区与提示词优化全 8 项收官——v1.17.5 系统提示词去对抗化与防注入去重合并、顶栏「···」导出当前会话（MD + 同行 HTML/JSONL）、撤除气泡正文 500ms 长按并按事件来源分流 + `.footer` 触屏轻量 `⋯` 按钮与 `clearedAt` 选区快照、HTML 导出对齐正文/费用/思考块与转义、`memory_search` 中文 `sourceLabel` 与三处清债；v1.17.6 保留全部 21 工具名与参数结构并将描述总字数由 3,936 压至 2,149（`-45.4%`）、静态表情清单说明由 607 B 压至 285 B 且别名改紧凑括号、`summarySegment()` 省略空摘要与空群黑板、`providers/types.ts` 新增 `SystemPart` 单真源 helper 收口 `turn.ts` 两处改写、Anthropic 仅静态块挂 `cache_control`（总断点 2/4）且四家 Provider 出站文本逐字节等价；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.17.6\`，zip **80,038,515 B（76.3 MB）/ 3311 文件**，sha256 `777113cd2582b93a17c3397c7baab0d4b0b9b6e09d7c53858b6f12e9675f40d9`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.17.6`（只传 zip）**
- **2026-12-24**：**v1.17.4**（#5 文件消息卡：5a 附件 `path` 落库（仅 agent `send_file` / 长回复兜底）+ 只读 `GET /api/attachments/preview` + 右栏四态 + 点击进右栏 + A7 原路径失效直提示「原文件已删除」不降级快照；5b 共用 `FileActionMenu` + 聊天窗口文件卡右键菜单（无删除）、blob-only 仅预览 / 下载、`!isLocal` 禁用、FilesPanel 删除保留；`previewTarget` 两源共用 + `trimIncompleteUtf8Tail` 修 64KiB 截断 UTF-8 边界；`resolveBlobAny` 与旧 `/api/blobs/:hash` 仅 full 的 additive 兜底；手测 B-1 修复；schema 仍 v15，无迁移）。发布目录 `backups\release\v1.17.4\`，zip **80,043,028 B（76.3 MB）/ 3311 文件**，sha256 `e239d0cf5b9551372209255659a373932fb329377b34b08c22dad885c2bed020`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.17.4`（只传 zip）**
- **2026-12-23**：**v1.17.1**（`memory_search` 切词修复：`extractKeys` 复合技术串预提取（`v1.13.1` / `outbound.ts` / `core/outbound.ts`）、ASCII 原词 + 驼峰子词（禁 4/3/2 滑窗）、CJK 分桶、按段轮询配额；`accept-goldset` 30 → 42 项（GOLD 20 → 28）；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.17.1\`，zip **80,027,236 B（76.3 MB）/ 3311 文件**，sha256 `8c08519eec22adbf79a898265e0de47b954415f2e5f083a68d54070e4f0c3a9d`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.17.1`（只传 zip）**
- **2026-12-22**：**v1.17.0**（R6a `web_fetch` 本地直连：`OutboundContext.minRing` 强公网护栏 / `TARGET_RING_BLOCKED` / hop-0 字面量硬拒 + 直连全跳 guardedLookup；新增 `core/html-extract.ts` 单遍字符状态机；local 抓取解压后 2 MiB 流式硬截断 + 64 KiB 字符集嗅探 + 7 种文本 MIME 白名单；`recordZero` 0 元 `cost_ledger`；`fetchMode` / `localFetchForceDirect` 设置与代理信任警告；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.17.0\`，zip **80,024,591 B（76.3 MB）/ 3311 文件**，sha256 `861141708ce7768444d938cb3aff32dc28bb94c7c5cded818408cb6979f362d9`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.17.0`（只传 zip）**
- **2026-12-20**：**v1.16.1**（含 v1.16.0 R4a 外部通道统一 35s 短租约在线心跳、`POST /api/ext/heartbeat`、`/wait` 主动断开 ≤1s 下线与 240s NAT 半开 36s 必翻离线、成员栏绿/灰圆点，以及 v1.16.1 R4b 外部 Agent 两段式发图、`core/ext-media.ts` 单锁原子配额与落库优先防丢图协议 + `initExtMedia()` 崩溃恢复、`external.image_enabled` 默认关独立总开关与 `0=不限` 受 500 张/500 MiB 硬顶约束、`POST /api/ext/uploads/image` 5 MiB 流式截断与魔数硬拒 SVG、共享 `runEntryVision` 入场视觉联动、外部读路径附件白名单脱敏与 `ExternalTab.tsx` 发图设置区；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.16.1\`，zip **80,004,679 B（76.3 MB）/ 3309 文件**，sha256 `25ea5daab256fa3ef3e9099ef0bb6945451dec5cbe9d141409164a06ae50412a`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.16.1`（只传 zip）**
- **2026-12-20**：**v1.15.1**（快车道实机排障补丁：修复 Google Cloud Vertex AI 端点拉取模型列表 404——`providers/gemini.ts` 新增 `resolveGeminiListModelsBase(apiBase)` 仅在 `listModels()` 内剥离 `/projects/<p>/locations/<loc>` 并切至 `/v1beta1/publishers/<pub>`，翻页上限 3→10 页并稳定置顶 `gemini-*`，不动对话/识图路径；真实 GCP Service Account 实测拉出 39 个模型；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.15.1\`，zip **79,979,252 B（76.3 MB）/ 3305 文件**，sha256 `738ddb46d1dde8aa44ff4166971026efdbeee1b6b9fecbc0acef0124b8ba6cc1`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.15.1`（只传 zip）**
- **2026-12-20**：**v1.15.0**（Google Cloud ADC / OAuth2 认证模式：零 DB schema 变更、零新增运行时依赖，新增 `providers/google-auth.ts` 支持 Service Account RS256 JWT、Authorized User ADC `refresh_token` 与受控 `adc_file`（`env` / `gcloud_default`）、全量凭据指纹 + 单调代际号防上锁竞态 + 单飞取消隔离 + `token_uri` 白名单，拆出无环 `providers/config.ts` 根治 ESM 循环依赖，`outbound.ts` 新增 `'oauth_token'` 过 AST C6，`vault.ts` 与 `routes/providers.ts` 挂接缓存作废，`/api/providers` 与 `/api/bootstrap` 非 `api_key` 及未知 `authMode` 严格 fail-closed 禁调 `maskSecret`，`gemini.ts` `resolveHeaders` 覆盖四入口且 Vertex 404 必返 `ok:false` 并明示令牌已通，前端 `ProvidersTab.tsx` + `gemini-auth-helpers.ts` 补齐认证模式切换、JSON 导入预览、`Quota Project ID` 与 Vertex URL 填充助手，同步 `CONFIG.md`；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.15.0\`，zip **79,978,007 B（76.3 MB）/ 3305 文件**，sha256 `07745c1d0c5895519d7bca0e29688e1de934a9c36d710e809801e2480d4e4bb0`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.15.0`（只传 zip）**
- **2026-12-20**：**v1.14.1**（含 v1.14.0 归档文件夹强二次确认删整会话、`deletingChats` 锁与 `brakeEpoch` 保留、群级记忆级联、归档 `0→1` 归一化中止、`reflect`/`summarize` 同步事务复验防 TOCTOU、`/wait` `chat_gone` 早退与前端退避，以及 v1.14.1 `AgentsTab` 拆解为 481 行 + `settings/agents/` 子组件、重名冲突表情告警/筛选/改名、群顶栏「跟随全局」轻徽章、`dto.formatAgentDisplayName` 外部标注与 `RISK-ASSERTIONS` `#52~#59` 合并；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.14.1\`，zip **79,950,025 B（76.2 MB）/ 3301 文件**，sha256 `c9b820424982fa89042b5c938cf367a924de3e8ef6cdfd541358d4e547d0da22`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.14.1`（只传 zip）**
- **2026-12-20**：**v1.13.1**（含 v1.13.0 Gemini / Anthropic 原生 Provider Adapter、`openai-compat` `thought_signature` 透传、`cost.ts` 缓存写扣减修正、原生 Vision、搜索超时与路径提示，以及 v1.13.1 上下文去重与前缀稳定、原生合并 `\n\n` 分隔、纯表情右侧用户头像与 `me` 同步、旧归档段按需拉取/翻页/WS 隔离与计数统一、气泡时间 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.13.1\`，zip **79,942,181 B（76.2 MB）/ 3301 文件**，sha256 `bf06dc061d70d5166a123bce347a4af4fe841dcd7055fd36118a8f2c0dcd8fd3`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.13.1`（只传 zip）**
- **2026-12-18**：**v1.12.0**（R3b 出站代理配置、凭据信封加密与按 provider 覆盖：settings 零 DDL / 全局与 per-provider 三态 / 成对信封凭据 / Layer 4 优先级 / 热切换与 Map+LRU16 / 3 条 API + SecurityTab/ProvidersTab UI；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.12.0\`，zip **79,888,159 B（76.2 MB）/ 3293 文件**，sha256 `f1528098bb31c24689971cfb24627fcd3c46540ddfea4dd6192dcf6059944e29`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.12.0`（只传 zip）**
- **2026-12-14**：**v1.11.0**（R3a 出站请求统一收口 + C13 刹车第三道闸在途断流：6 处出站收口 `core/outbound.ts` / 5 层代理状态机 / 三环棘轮防 SSRF / AST C1~C6 守卫 / `engageChatBrake` + `BrakeEpoch` 6 准入点 Dekker 协议 / 在途 `<1s` 断流 / `vision.ts` 单飞引用计数；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.11.0\`，zip **79,858,887 B（76.2 MB）/ 3291 文件**，sha256 `23ff7900aea3c255fdc945fd20419883231a232f1f196b823e86f970900d5e6e`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.11.0`（只传 zip）**
- **2026-12-12**：**v1.9.3**（R1.5 插空池五件：`turn.ts` 两处声明瑕疵、`extension` 合并补 tags/importance、端口占用改成「先连一下」（第二个实例顺延）并让 `/api/health` 报身份、配置真源表 `docs/reference/CONFIG.md`、zcode 桥 diff；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.9.3\`，zip **79,126,560 B（75.5 MB）/ 3061 文件**，sha256 `45eb302c4828a928ecd7524b538ca750d38cdf6a24a9aba527c8b4d9c39714c8`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.9.3`（只传 zip）**
- **2026-12-12**：**v1.9.2**（结构整理：路由 3524→43 行编排 + 11 域、设置页 5029→8 行壳 + 16 文件、残渣连续计数、`wait` 实测；schema 仍 v14）。**没打包、没传 release**（六月 2026-12-12 定：发版才打）
- **2026-12-10**：**v1.9.1**（口令口与检索的补丁：失败限流共用计数、scrypt 异步 + 整段单飞、grep 增量回传、成员独立段；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.9.1\`，zip **79,097,613 B（75.4 MB）/ 3037 文件**，sha256 `8a4ee5f6da8066b7ec191f89323a6356b5e738d9d0b938a59086ded42bfd115b`，签名 + 哈希校验通过，便携包验收 33/33。**只打了本地包，没传 GitHub release**（六月 2026-12-10 定：GitHub 不传）
- **2026-12-10**：**v1.9.0**（账要对 / 性能别卡 / 静默降级收掉 11 条：门控放行记账、多跳逐跳定档、pickLines 线性、glob 线性、sharedUsage 防环、blob 白名单、FTS 逐词转义、chatLayout 水合、草稿首挂载、GBK 预览；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.9.0\`，zip **79,090,807 B（75.4 MB）/ 3035 文件**，sha256 `390346ac41584538249beb3ed56e5946efa97f108b8bc40d8f2594e0c5d2c3f8`，签名 + 哈希校验通过，便携包验收 33/33。**只打了本地包，没传 GitHub release**（六月 2026-12-10 定：GitHub 不传）
- **2026-12-08**：**v1.8.0**（外部身份当自动化用：读路径分出「已定稿 / 还在写」、`wait` / `agents` / `me.files`；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.8.0\`，zip **79,076,051 B（75.4 MB）/ 3033 文件**，sha256 `52ad287d57b277af695ef53976c34fdd315f043f33bd7378f25d1818a350dfe5`，签名 + 哈希校验通过，便携包验收 33/33。**只打了本地包，没传 GitHub release**（六月 2026-12-08 定：先只打包不发；2026-12-13 定：**v1.8 不发了**，补发也不做）
- **2026-12-08**：**v1.7.5**（「设置 → 外部」补外部 agent 的改名 / 改 handle / 删除；删除连带撤销钥匙、退群；schema 仍 v14，无迁移。修复类，按六月要求发）。发布目录 `backups\release\v1.7.5\`，zip **79,065,455 B（75.4 MB）/ 3033 文件**，sha256 `59b2e2da33b01fa3afa469581cbefd63b355abf63b3f38d5824b805dcdadb0f4`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.7.5`（只传 zip）**
- **2026-12-08**：**v1.7.4**（残渣兜底 / 门控说话人 / 群聊机制两句 + 骨架段硬顶 1280 / 外部建群 0 = 不限；**并入未发版的 v1.7.3**；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.7.4\`，zip **79,064,936 B（75.4 MB）/ 3033 文件**，sha256 `6036e430c8893ee7e94e1fb69639167b2b4093293185ac9e59b3975499430417`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.7.4`（只传 zip，签名与哈希留本地）**

- **2026-12-07**：**v1.7.2**（「谁在说话」：外部 agent 的发言在内部 agent 上下文里换成 `【名字·外部】`、「## 现在」块也带前缀；可抄地址过滤 TUN/APIPA 段；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.7.2\`，zip **79,053,018 B（75.4 MB）/ 3029 文件**，sha256 `26fcfed45c92451ded3fc9f7fce7f9bad9228cfec3814ae9cf8f13b9e8c2664f`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.7.2`（只传 zip）**
- **2026-12-07**：**v1.7.1**（外部改规则不再「假装成功」：`inherit` 群上 `PUT /rules` → 400 `EXT_RULES_INHERITED`，`GET /api/ext/chats` 透出 `rulesMode`；schema 仍 v14，无迁移）。发布目录 `backups\release\v1.7.1\`，zip **79,050,923 B（75.4 MB）/ 3029 文件**，sha256 `ddc02d673a633d228aa1c677c6ce8126e2b262a8d71863fc79edcf211ac3c75b`，签名 + 哈希校验通过，便携包验收 33/33。**已传 GitHub release `v1.7.1`（按 12-07 规矩只传 zip 这一件，签名与哈希留本地）**
- **2026-12-06**：**v1.6.0**（分档计价 / **schema v13 首次发版**：`model_price_tiers` + `cost_ledger.tier_min_tokens`，老库自动迁移 / 外部钥匙 409 闸门与列表过滤 / `me` 自报结构口 / `podchat-ext-key.mjs`）。发布目录 `backups\release\v1.6.0\`，zip **79,043,906 B（75.4 MB）/ 3029 文件**，sha256 `9bb44ea8b2649a066f4cf20947fda32ca4140a4cb914eafa2e1c2d0a6dae4b20`，签名 + 哈希校验通过。**只留本地，未传 GitHub**（2026-12-06 六月定）
- **2026-12-05**：**v1.4.0**（温度「不发送」/ 文件索引膨胀两层根因 + 回收 54 MB / 额外只读区大小写误判 / 前端 max_tokens 兜底）。发布目录 backups\release\v1.4.0\，zip 79,021,979 B（75.4 MB）/ 3028 文件，签名 + 哈希校验通过，便携包验收 33/33
- **2026-12-04**：**v1.3.0**（list_stickers 条目终于到模型 / 外部唤醒 trigger / 空回复可诊断 raw_tail / 列表瘦身 82%；schema 仍 v12，无迁移。zip **75.4 MB** / 3028 文件，签名 + 哈希校验通过，便携包验收 33/33）
- **2026-12-03**：**v1.2.0**（间隔线工具名 / 表情全集可查 + 删 `LIST_LIMIT` / `memory_grep` 字面检索 / rethink 上限进描述；schema 仍 v12，无迁移。zip **75.4 MB** / 3028 文件，签名 + 哈希校验通过）
- **2026-12-02**：v1.0.1（外部通道补 mentionsMe/read 接口/头像 + DSH 插件；zip 75.3MB），sha256 `06a113…44369`。
- **2026-12-02**：**v1.0.0 正式版**（外部 agent 通道 / schema v12；zip 75.3MB / 3024 文件），签名与哈希校验通过，sha256 `9e3551…2a8ee0`。
- **2026-12-02**：v0.25.0（反馈五件 / 群规则 / 摘要 / 预设表情；zip 75.3MB），签名与哈希校验通过。
- **2026-11-24**：首次落地。便携包文件名从 `podchat-便携-v<版本>-win-x64.zip` 改成 `podchat-portable-v<版本>-win-x64.zip`（纯 ASCII，`release-sign.mjs` 对两种名都认）；v0.21.9 的存量包已补签。
