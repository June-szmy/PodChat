# docs 目录索引

> by 知理 · 生成于 2026-11-22 14:20 · 末次更新 **2026-12-30**（by 知鱼 · v1.22.2：快车道根治多模型正文开头仿冒历史时间戳与双时间戳传染，排查 Kimi / GLM / Claude 三家模型均在回复开头模仿时间变体后六月原话「不止小咪有这个问题，你看看怎么优化处理一下。小改动直接动手就行了」，实施三层防线 5 文件优化；0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具基线 21 / `core/turn.ts` 1,295 行均不变 —— `core/residue.ts` 新增 `stripLeadingPromptTimestamp` 与 O(1) 流式前置过滤器 `createLeadingTimestampFilter`（单段 64 字上限、首字 0 延迟直通、任意切片与终态逐字符等价，保留 `createStreamResidueGuard`/`stripToolResidue` 不变）；`core/context.ts` 扩展 `PROMPT_TIME_LEGEND` 并在 `formatPromptMessage` 对 `agent` 历史消息先剥前置假时间戳（不动 `user` 与 DB 存量）斩断双时间戳套娃传染；`core/turn/stream-hop.ts` 与 `core/turn.ts` 接入流式零闪现过滤、flush、每跳 `text-protocol` 解析前清洗与终态幂等兜底；新增 `handoff/HANDOFF-20261230-v1.22.2.md` / `changelogs/CHANGELOG-v1.22.2.md`，`scripts/accept-message-time.mjs` 扩至 23 项（+5），预期全量 168/168 套 / 5,237/5,237 项；`dist` 已重启并跨命令复验常驻 `v1.22.2 / schema v16 / pid=77316 / locked=false`）
> 上一轮（**v1.22.1**）：快车道修复「刹车 1：`no_new_info`」首子轮跨轮误杀与自动接力外层循环未终止，排查 `v1.20.3` 评审群 18:01:34 误跳过事故后六月原话「a快修吧」拍板方案 A；0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具基线 21 均不变 —— `core/strategy.ts` 新增 `NO_NEW_INFO_MIN_CHARS = 40` / `NO_NEW_INFO_JACCARD_THRESHOLD = 0.6` / `isNoNewInfoRepeat`（短表态永不误触，保留 `trigramJaccard`/`trigrams` 不变）；`core/orchestrator.ts` 新增本轮内存表 `spokenTextsInRound`，首子轮（`subRound === 1`）绝不触发 `no_new_info` 与连坐，仅 `subRound >= 2` 命中返回 `stopReason: 'no_new_info'` 并由外层 `runRound` 立即 `emit('turn_end', { reason: 'no_new_info' })` 后 `break` 彻底中止自动接力；新增 `handoff/HANDOFF-20261230-v1.22.1.md` / `changelogs/CHANGELOG-v1.22.1.md`，`scripts/accept-brakes.mjs` 扩至 36 项（+12），全量 168/168 套 / 5,232/5,232 项全绿；`dist` 已重启并跨命令复验常驻 `v1.22.1 / schema v16 / pid=115364 / locked=false`
> 上一轮（**v1.22.0**）：视频理解二期（批 3 + 批 4 全量收官，承接 `v1.21.0` 拍板 `1A / 2A / 3A / 4A / 5B` 与定稿设计，六月原话「先照基线检查一遍然后直接起手干二期吧」；0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 `163 → 164`、全局设置键维持 `53`、设置声明 `55 → 56`、基础工具基线 `21`）—— `ContentPart` 扩展 `video_inline`/`video_file_uri` 与 `GeminiNativeAdapter` 原生直传、OpenAI/Anthropic/Ollama 安全降级与后台 VLM `native` 403/404 自愈；新建 `providers/gemini-files.ts`（Files API `46h` 整段单飞复用 + 反 SSRF + 指数退避轮询 + 过 AST C1~C6）与 `POST /api/video/files/prune`；抽离 `core/turn-finalize.ts` 将 `turn.ts` 从 `1,499` 行压至 `1,295` 行，升级 `applyTurnVideo` 异步直传并新建 `core/viewvideo.ts` 独立 `VIDEO_TOOLS` 按需挂载 `view_video`；前端新建 `VideoCard.tsx`/`VideoCardBody.tsx` 挂至 `VisionTab.tsx` 并于 `AgentsTab.tsx`/`AgentModelTierCards.tsx` 补齐 `supports_video` 开关与已知 Gemini 模型徽标；新增 `handoff/HANDOFF-20261229-v1.22.0.md` / `changelogs/CHANGELOG-v1.22.0.md`，`scripts/accept-video.mjs` 补齐至 28/28 全绿，全量 168/168 套 / 5,220/5,220 项全绿；`dist` 已平滑升级至 `v1.22.0 / schema v16 / pid=115208 / locked=false`
> 上一轮（**v1.21.0**）：视频理解一期（拍板 `1A / 2A / 3A / 4A / 5B`，批 1 + 批 2；DESIGN 定稿，小嘎 / 小克 / 小白 4 轮评审 3/3 全员「能」、阻塞 0，六月原话「5b其他a开工吧」；Schema 由 `v15` 平滑升级至 `v16`、零新增 npm 依赖，路由 `158 → 163`、全局设置键 `38 → 53`、设置声明维持 55、工具基线 21 不变）—— 新建 `db/schema_v16.sql`（四列复合主键 `video_cache` + `video_provider_files`）并幂等补列 `models.supports_video`；`media/upload.ts` 落地显式魔数状态机 `feedVideoSniff` + Windows 先关句柄再删 `.part` + `parseByteRange`，`routes/files.ts` 以独立封装子插件落地 `POST /api/upload/video`（默认 `50 MiB`）与 `GET /api/blobs/:hash` 单段 Range `206/416`；双端 `attachments.ts` 扩充 `kind: 'video'` 与独立 `videoIdx`，前端新建 `videoExtract.ts` 零 `ffmpeg` 离屏抽帧与 XHR 进度/取消上传及 `<video>` 气泡；新建 `core/videomode.ts`、`core/video.ts`（15 键校验、纯异步后台 VLM + `acquireDailyBudget({ kind: 'video_vlm' })` 原子日预算 + `stickyDebt`）与 `core/videoinline.ts`（共享 `12 MiB` 墙），`routes/vision.ts` 新增 4 条 `/api/video*` 路由，`turn.ts` 严格控行 `1,500`；新增 `handoff/HANDOFF-20261229-v1.21.0.md` / `changelogs/CHANGELOG-v1.21.0.md`、`scripts/accept-video.mjs` 16 项，`accept-attachments` 扩至 33 项，全量 168/168 套 / 5,208/5,208 项全绿（615.8s，对账 0）；`dist` 已平滑迁移至 `v1.21.0 / schema v16 / pid=114696 / locked=false`
> 上一轮（**v1.20.3**）：多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传（PLAN v3 定稿，小白 `@GPT` / 小嘎 `@glm` / 小咪 `@kimi` 3 轮评审 3/3 全员「能」、阻塞 0，D1–D6 均按默认 A 落地；零 DB schema 变更维持 v15、零新增 npm 依赖，路由 158 / 设置声明 55 / 工具基线 21 不变）—— 新建纯函数模块 `core/loop-guard.ts`（正文归一化、同参工具签名、`projectMessagesForHop`、4 个正交 400/422 分类器），`turn/tool-loop.ts` 工具执行前拦断紧邻重复正文（`>= 24` 字）+ 调工具（`repeat_spoken_with_tools`）与连续 3 次同参调用（`repeat_identical_tool_calls`）及终态重复正文去重（`dedup_final_text`）并透传 `body.loop_guard`；`providers/types.ts` 增 `toolChoice?: 'auto' | 'none' | 'omit'` 完成 4 家精确映射，以单跳瞬态标志 `nextHopNoTools`/`isForcedNoToolsHop` + 入口防偷调硬闸封堵收尾跳与催答跳工具调用并修补 `budgetNoticeSent` 上下文；`ChatMessage` 增内存 `reasoningContent`（不落库、单跳 4,096 / 整轮 12,000、`ctx.messages` 不可变、浅拷贝投影与双单调粘滞 400/422 降级、上下文超长 400 禁降级、跨家零泄漏、`openai.ts:345` 零改动）；新增 `handoff/HANDOFF-20261229-v1.20.3.md` / `changelogs/CHANGELOG-v1.20.3.md` / `plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md` / `reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md`、`scripts/accept-tool-loop-guard.mjs` 24 项，全量 167/167 套 / 5191/5191 项全绿（450.4s，对账 0）；`dist` 已重启至 `v1.20.3 / schema v15 / locked=false`
> 上一轮（**v1.20.2**）：L3 记忆分类重组、去重治理与可调字数上限（DESIGN v2 定稿，小白/小嘎/小咪 2 轮前置讨论 + 2 轮正式评审 3/3「能」、阻塞 0，六月拍板「按默认开」；零 DB schema 变更维持 v15、零新增 npm 依赖）—— 新建 `core/core-limits.ts`（默认 800/2500/1500、总顶 8,000、单块顶 4,000、`persona` 下限 1、`BEGIN IMMEDIATE` 单事务部分更新 + `version`/`409`、`normEol`），`memory.ts` 移出 `persona` 仅留 `relation`/`rules` 两块零迁移并移除读时 `.slice` 截断、`rollbackCoreBlock` 单事务同步 FTS、`retrieve` 增 `excludeTiers` 覆三路与 `checkCoreDedupe` 软去重提示，`context.ts` 空块/禁用块不渲染、删催写句、`searchSegment` 排 `L3_core`、`why.tiers.l3` 去 `persona`，`tools.ts`/`turn.ts` 接入动态 `buildMemoryTools` 守 21 工具（2154/2139/2075 < 2600）与 `tool-loop.ts` 广播 `layer:'L3'`，`routes/system.ts` 增 `GET`/`PUT /api/memory/core-limits`（路由快照 156→158）与 `routes/agents.ts` `PUT core/persona` 返 400；前端新增 `lib/corelimits.ts`、`CoreLimitsCard` 并去 `PERSONA_LIMIT` 与 `MemoryBody`/`WhyPanel` 的 `persona`，同步 `settings-decls.json`、`CONFIG.md`（全局 37→38 键）与 `TOOL-PROMPTS.md`；新增 `handoff/HANDOFF-20261229-v1.20.2.md` / `changelogs/CHANGELOG-v1.20.2.md` / `design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md` / `reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md`、`scripts/accept-l3-memory-reorg.mjs` 20 项，全量 166 套 / 5167 项全绿（473.3s）；`dist` 已重启至 `v1.20.2`（`pid=37216`），已打包签名并发布 GitHub Release `v1.20.2`
> 上一轮（**v1.20.1**）：会话段交互精简、已归档段查看拦截与安全删除（DESIGN v2 定稿，小白/小嘎/小咪 2 轮评审 3/3「能」、阻塞 0，六月拍板「按默认开」；零 DB schema 变更维持 v15、零新增 npm 依赖）—— 前端撤除 `writeTarget`/落点栏与顶部「新会话」按钮改为顶部段切换器与左栏右键「新建会话段」并存，`sendtarget.ts` 3 态 `resolveSendSessionId` + `sessionsReqSeq` 防乱序覆盖，`send()` 遇 `blocked` 硬拦防串段；点击已归档段原地弹提示拦截查看（方案 A，全部时间线继续展示）、取消归档自动切入，新建 `DeleteSessionConfirmModal.tsx` 双入口二次确认删段；后端新增 `DELETE /api/sessions/:id`（路由快照 155→156）、`deletingSessions` 锁、`repo.ts` 纯 `maxSeq` + `readSeqFloor`/`seqWatermark` + 单事务删 `messages_fts→messages→sessions`（保留 `cost_ledger`/`memories`/`vision_cache`/`blobs`）+ `appendMessage` 存活校验、`summarize.ts` 复验、`orchestrator.ts` 删段拦截与 `retry`/`continue` 已归档段 `409 SESSION_ARCHIVED`；新增 `handoff/HANDOFF-20261229-v1.20.1.md` / `changelogs/CHANGELOG-v1.20.1.md` / `design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md` / `reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md`、`scripts/accept-session-ux-delete.mjs` 18 项，全量 165 套 / 5147 项全绿；`dist` 已重启至 `v1.20.1`（`pid=68412`），已打包签名并发布 GitHub Release `v1.20.1`
> 上一轮（**v1.20.0**）：LLM 多模型候选生图与最小形态按日预算硬闸（DESIGN v5 定稿，5 轮评审 3/3「能」、阻塞 0；零 DB schema 变更维持 v15、零新增 npm 依赖）—— 多模型候选 `settings['imagegen.config']`（上限 16、未定价绑定 `maxPerDay >= 1`）、动态 `generate_image`（独立 `IMAGE_GEN_TOOLS` 守住 21 工具基线）、四阶段事务状态机（`stickyDebt` 原子落盘 `data/budget-sticky-debt.json` + 落盘前刹车 0 孤儿 + 防 N 倍喂图）、OpenAI Images + Gemini 双协议与外链 4 路护栏、`POST /api/image-gen/test` 同源硬闸与 5 次/分限流、`settings['budget.daily']` 按日预算硬闸、前端「AI 生成」角标/`ImageGenCard`/`DailyBudgetCard` 与 6 条新路由（149→155）；新增 `handoff/HANDOFF-20261229-v1.20.0.md` / `changelogs/CHANGELOG-v1.20.0.md`、`scripts/accept-image-gen.mjs` 32 项，全量 164 套 / 5129 项全绿；`dist` 已重启至 `v1.20.0`（`pid=95172`），已打包签名并发布 GitHub Release `v1.20.0`（只挂 zip，便携包 33/33）；并行完成 `v1.21.0` 视频理解设计稿 v4 终审 3/3「能」待六月拍板
> 上一轮（**v1.19.0**）：便携版二期（原 R7，DESIGN §B v3.1 定稿，3 轮评审 3/3「能」、阻塞 0；零 DB schema 变更、零新增 npm 依赖，完成 v1.14.0 ~ v1.19.0 路线图 9/9 收官）—— 服务端单飞 `gracefulShutdown`（8s 看门狗、503 拒新、120ms flush 窗口、2s 排空落库、`busy_timeout = 0` + `wal_checkpoint(TRUNCATE)` 降级告警）、`POST /api/shutdown` 三重安全门、`launcher.mjs` 10s 超时梯度与 `portable.json`/`--setup`、`vault.ts` `lock.needsSetup` 三键判定与 `UnlockOverlay` 首启设密引导卡；新增 `handoff/HANDOFF-20261229-v1.19.0.md` / `changelogs/CHANGELOG-v1.19.0.md`、`scripts/accept-portable-shutdown.mjs` 34 项，全量 163 套 / 5097 项；schema 仍 v15；历史文档漂移清零，新路线图写入 `todo/TODO.md`；`dist` 已重启至 `v1.19.0`（`pid=64872`），已打包签名并发布 GitHub Release `v1.19.0`（只挂 zip，便携包 33/33）
> 上一轮（**v1.18.0**）：PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（原 R5，DESIGN v5.1 定稿，3 轮评审 3/3「能」、阻塞 0；零 DB schema 变更、零新增 npm 依赖）—— 服务端新增 `core/atomic-store.ts`、`core/ext-msg-quota.ts`、`core/ext-events.ts`、`core/ext-wake.ts` 与跨群聚合长轮询 `GET /api/ext/events/wait`，单群 `/wait` 事件化并设 8 并发上限，前端补 `msgPerDay`/`allowExtToExtWake` 与 `mentionPassthrough` 预留提示，配套插件仓 `dsh-podchat-ext 2.0.0`（已推送 `773abf8` / `v2.0.0`，105/105 全绿）；新增 `handoff/HANDOFF-20261229-v1.18.0.md` / `changelogs/CHANGELOG-v1.18.0.md` / `reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md`、`scripts/accept-ext-events-wait.mjs` 28 项，全量 162 套 / 5063 项全绿；schema 仍 v15；已打包签名并发布 GitHub Release `v1.18.0`（只挂 zip，便携包 33/33）；DSH 宿主未重启待 B4 联调
> 上一轮（**v1.17.7**）：触屏端气泡「⋯」底部抽屉 Bottom Sheet 快车道小补丁 —— `bubbleTouch.ts` 新增 `formatSelectionPreview(text, maxChars = 48)` 按码点截断；`ContextMenu.tsx`/`ContextMenu.module.css` 新增 `sheet` 贴底抽屉模式与 `headerText`（跳过 `clampMenuPos`、安全区、`sheetSlideUp`、44px 行、独立「取消」、`preventScroll: true`、桌面浮窗零回归）；`MessageBubble.tsx` 新增 `clearSelectionIn(el)` 仅清气泡内选区，触屏点 `⋯` 先快照再收起原生选字条并以 `sheet: true` 展示 `已选：“<preview>”`；新增 `handoff/HANDOFF-20261226-v1.17.7.md` / `changelogs/CHANGELOG-v1.17.7.md`，`accept-ux-prompt` 36 项，全量 161 套 / 5035 项；schema 仍 v15；已打包签名并发布 GitHub release v1.17.7
> 上一轮（**v1.17.6**）：便利性、移动端选区与提示词优化批 3（PLAN v3 收官）—— `#4` 21 个工具描述与静态表情清单瘦身：保留全部 21 工具名与参数结构、总字数 `3,936 → 2,146` 字（-45.5%，`view_image` 550→113 字），`stickerSection` 说明 `607 → 285 B` 且静态别名改紧凑括号、按 A3 不动 `list_stickers` 返回格式；`#5` System Prompt 静/动态 `systemParts` 单真源分块与空摘要/空群黑板省略：`summarySegment` 空占位省略、`providers/types.ts` 新增 `SystemPart` 与 4 个单真源 helper（单 `messages[0]` 槽位、按需建删 `[1]`）、`turn.ts` 两处运行时改写收口、`anthropic.ts` 仅静态块挂 `cache_control`（2/4 断点）并过滤空块、`openai`/`gemini`/`ollama` 统一调 `renderSystemText(m)`；新增 `handoff/HANDOFF-20261226-v1.17.6.md` / `changelogs/CHANGELOG-v1.17.6.md`，`accept-ux-prompt` 33 项、`accept-provider-anthropic` 29 项；全量 161 套 / 5032 项；schema 仍 v15；已随 `v1.17.7` 一并发布
> 上一轮（**v1.17.5**）：便利性、移动端触屏选区与提示词优化第一批 —— `#1` `context.ts` 自我介绍柔化与防注入去重、群聊骨架下界放宽至 800；`#2` `timeline.ts` `resolveExportTarget` + `ChatView.tsx` 顶栏「···」导出当前会话（主点 MD + 同行 `HTML`/`JSONL`、明标段名、复用自动 Cookie、无段禁点）；`#3` `bubbleTouch.ts` + `MessageBubble.tsx` 撤正文 500ms 长按、`onContextMenu` 按来源分流、非图片附件补 `onTouchCancel`、底栏触屏 `⋯` 与 `selectionchange` 选区快照；`#6` `exporter.ts` `toHtml` 对齐 Markdown 并全量 `escapeHtml`；`#7` `tools.ts` `memory_search` 增中文 `sourceLabel`；`#8` 清 v1.17.4 遗留三债含 `localProbe.ts`；新增 `handoff/HANDOFF-20261226-v1.17.5.md` / `changelogs/CHANGELOG-v1.17.5.md` / `plans/20261226/PLAN-20261226-v1.17.N-ux-prompt-optimization.md` / `reviews/20261226/REVIEW-20261226-v1.17.N-ux-prompt-optimization.md`、`scripts/accept-ux-prompt.mjs` 22 项、`accept-export` 29 项；全量 161 套 / 5018 项；schema 仍 v15；已随 `v1.17.6` / `v1.17.7` 一并发布
> 上一轮（**v1.17.4**）：#5 文件消息卡 5a + 5b —— 新增只读 `GET /api/attachments/preview`（消息 / 下标 / 群绑定、共享 preview 限流、校验全 404、只看落盘扩展名）、`resolveBlobAny` 与旧 `/api/blobs/:hash` 仅 full 的 additive 兜底、`trimIncompleteUtf8Tail` 修 64KiB 截断碎字；前端 `RailContent` 四态 + `openBlobPreview`、两源共用 `PreviewBody` / `PreviewView`、path 顶部「原文件（可能已更新）」、A7 失效只显示「原文件已删除」不降级快照、文件卡 `<button>` 点击进右栏；5b 共用 `FileActionMenu`、聊天文件卡右键 / 长按 / 键盘三入口五项无删除、blob-only 仅预览 / 下载、`!isLocal` 打开类禁用「只在跑 PodChat 那台电脑上有效」，FilesPanel 删除保留；手测 B-1 已修；新增 `handoff/HANDOFF-20261223-v1.17.4.md` / `changelogs/CHANGELOG-v1.17.4.md`、`scripts/accept-file-preview.mjs` 18 项；全量 160 套 / 4993 项；schema 仍 v15；已打包发布 GitHub release v1.17.4
> 上一轮（**v1.17.3**）：#2 会话标题置顶（静态段最前 `## 当前会话`、删 `## 说话约束` 旧标题从句、图例紧随标题行后）+ #3 气泡悬停完整 `YYYY-MM-DD HH:MM:SS` / 纯表情补常驻 `HH:MM:SS` / 复制 Markdown 用 `displayedAt` + #6 抽签首槽避让（`lastDeliveredSpeakerId` 按 chat 全历史只读查询，仅避让自动池首槽、不减员，`pick_json` 可选 `lastSpeakerId` / `lastSpeakerFallback`）；新增 `handoff/HANDOFF-20261223-v1.17.3.md` / `changelogs/CHANGELOG-v1.17.3.md`、`scripts/accept-message-ux.mjs` 12 项、`scripts/accept-last-speaker.mjs` 14 项；全量 159 套 / 4975 项；schema 仍 v15；待发布（未打包）
> 上一轮（**v1.17.2**）：新增 `handoff/HANDOFF-20261223-v1.17.2.md` / `changelogs/CHANGELOG-v1.17.2.md`；`messages.completed_at`（schema v15）+ 历史消息带时间戳进上下文：`[YYYY-MM-DD HH:MM:SS]` / `[开始 → 完成]`、identity 顶部图例、原文窗预算按格式化后全文；`accept-message-time` 18 项，全量 157 套 / 4949 项；待发布（未打包）
> 上一轮（**v1.17.1**）：新增 `handoff/HANDOFF-20261223-v1.17.1.md` / `changelogs/CHANGELOG-v1.17.1.md`；`memory_search` 切词修复：`extractKeys` 复合技术串预提取、ASCII 原词 + 驼峰子词（禁 4/3/2 滑窗）、CJK 分桶、按段轮询配额；`accept-goldset` 30 → 42 项（GOLD 20 → 28），全量 156 套 / 4931 项；已打包签名并发布 GitHub release v1.17.1（只挂 zip，便携包 33/33）
> 上一轮（**v1.17.0**）：新增 `handoff/HANDOFF-20261222-v1.17.0.md` / `changelogs/CHANGELOG-v1.17.0.md` / `apps/server/src/core/html-extract.ts` / `scripts/accept-web-fetch-local.mjs`；R6a `web_fetch` 本地直连：`OutboundContext.minRing` 强公网护栏、`TARGET_RING_BLOCKED`、hop-0 字面量硬拒与直连全跳 guardedLookup、单遍字符状态机、解压后 2 MiB 流式硬截断、64 KiB 字符集嗅探、7 种文本 MIME 白名单、`recordZero` 0 元账本、`fetchMode` / `localFetchForceDirect` 设置页与代理信任警告；新增 `accept-web-fetch-local` 26 项，全量 156 套 / 4919 项）
> 上一轮（**v1.16.1**）：新增 `handoff/HANDOFF-20261220-v1.16.1.md` / `changelogs/CHANGELOG-v1.16.1.md` / `scripts/accept-ext-image.mjs`；R4b 外部 Agent 发图：`core/ext-media.ts` 单锁原子配额与落库优先防丢图 + `initExtMedia()` 崩溃恢复、`external.image_enabled` 独立开关与 `0=不限` 500 硬顶、`POST /api/ext/uploads/image` 5 MiB 流式截断与魔数硬拒 SVG、带图发送与附件脱敏白名单、共享 `runEntryVision` 入场视觉联动、前端 `ExternalTab.tsx` 面板，新增 `accept-ext-image` 18 项，全量 155 套 / 4893 项）
> 上一轮（**v1.16.0**）：新增 `handoff/HANDOFF-20261220-v1.16.0.md` / `changelogs/CHANGELOG-v1.16.0.md`；R4a 外部通道在线心跳：`core/ext-presence.ts` 35s 短租约制 + 5s 巡检与 WS `ext_presence` 边沿广播、`POST /api/ext/heartbeat`、`/wait` 主动断开 `<=1s` 下线与 240s NAT 半开 36s 必翻离线、前端成员栏绿/灰圆点，新增 `accept-ext-presence` 13 项，全量 154 套 4875 项
> 上一轮（**v1.15.1**）：新增 `handoff/HANDOFF-20261220-v1.15.1.md` / `changelogs/CHANGELOG-v1.15.1.md`；快车道实机排障补丁：修复 Vertex AI 端点拉取模型列表 404，`providers/gemini.ts` 新增 `resolveGeminiListModelsBase` 切 `v1beta1/publishers/<pub>`、翻页上限 3→10 页并置顶 `gemini-*`，真实 GCP Service Account 实测拉出 39 个模型
> 上一轮（**v1.15.0**）：新增 `handoff/HANDOFF-20261220-v1.15.0.md` / `changelogs/CHANGELOG-v1.15.0.md`；Google Cloud ADC / OAuth2 认证模式：`providers/google-auth.ts` 零新依赖换票与上锁竞态防线、无环 `providers/config.ts`、`outbound.ts` `'oauth_token'` 代理兼容、`gemini.ts` `resolveHeaders` 四入口与 Vertex 404 不误报、前端 `ProvidersTab` + `gemini-auth-helpers.ts` 与 `CONFIG.md` 同步
> 上一轮（**v1.14.1**）：新增 `handoff/HANDOFF-20261220-v1.14.1.md` / `changelogs/CHANGELOG-v1.14.1.md`；卫生与结构插空批：`AgentsTab` 拆解为 482 行 + `settings/agents/` 子组件与纯函数层、冲突表情组告警筛选改名、群顶栏「跟随全局」轻徽章、`dto.formatAgentDisplayName` 统一外部 Agent 标注、`RISK-ASSERTIONS` `#52~#59` 合并与过时文档核销
> 上一轮（**v1.14.0**）：新增 `handoff/HANDOFF-20261220-v1.14.0.md` / `changelogs/CHANGELOG-v1.14.0.md` / `handoff/HANDOFF-20261220-roadmap-design-signoff.md` / `design/20261220/DESIGN-20261220-*.md`（7 份）/ `reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`；归档文件夹删除整个已归档会话、删除态锁与 `brakeEpoch` 保留、群级记忆级联、归档 `0→1` 中止、`reflect`/`summarize` TOCTOU 复验、`/wait` `chat_gone` 早退与前端退避
> 上一轮（**v1.13.1**）：新增 `handoff/HANDOFF-20261219-v1.13.1.md` / `changelogs/CHANGELOG-v1.13.1.md` / `plans/20261219/PLAN-20261219-v1.13.1.md` / `reviews/20261219/REVIEW-20261219-v1.13.1.md`；排障修补与气泡时间调整：上下文去重与前缀稳定、原生 Gemini/Anthropic 合并换行、纯表情头像与 `me` 同步、旧归档段按需拉取/翻页/WS 隔离与计数统一、气泡时间 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`
> 上一轮（**v1.13.0**）：新增 `handoff/HANDOFF-20261219-v1.13.0.md` / `changelogs/CHANGELOG-v1.13.0.md`；设计 `design/20261219/DESIGN-20261219-provider-adapters-draft.md`（v3.1 定稿）/ 评审 `reviews/20261219/REVIEW-20261219-provider-adapters.md`；Gemini / Anthropic 原生 Provider Adapter 补全、`openai-compat` `thought_signature` 透传、`cost.ts` 缓存写扣减修正、原生 Vision、搜索超时与路径提示
> 上一轮（**v1.12.0**）：新增 `handoff/HANDOFF-20261218-v1.12.0.md` / `changelogs/CHANGELOG-v1.12.0.md`；设计 `design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md`（v2.1 定稿）/ 评审 `reviews/20261218/REVIEW-20261218-r3b-proxy-config.md`；R3b 出站代理配置、凭据信封加密与按 provider 覆盖
> 上一轮（**v1.11.0**）：新增 `handoff/HANDOFF-20261214-v1.11.0.md` / `changelogs/CHANGELOG-v1.11.0.md` / `design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md`（v5.1 定稿）/ `reviews/20261213/REVIEW-20261213-r3a-outbound-abort.md`；R3a 出站请求统一收口 + C13 刹车第三道闸在途断流
> 上一轮（**v1.10.0**）：新增 `handoff/HANDOFF-20261213-v1.10.0.md` / `changelogs/CHANGELOG-v1.10.0.md` / `design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md`（v5.1 定稿）/ `reviews/20261213/REVIEW-20261213-r2b-residue-recover.md`；R2b 残渣解析恢复执行 + 通用审计写入器 + 供应商开关复选框
> 上一轮（**v1.9.4**）：新增 `handoff/HANDOFF-20261213-v1.9.4.md` / `changelogs/CHANGELOG-v1.9.4.md`；R2a `core/turn.ts` 拆出 `core/turn/{types,stream-hop,tool-loop}.ts` + 流式残渣 O(N²) 增量守卫 `createStreamResidueGuard`
> 上一轮（**v1.9.3**）：新增 `handoff/HANDOFF-20261212-v1.9.3.md` / `changelogs/CHANGELOG-v1.9.3.md` / `plans/20261212/PLAN-20261212-R1.5.md` / `reference/CONFIG.md`（生成物）/ `reference/c19/`；R1.5 插空池五件
> 上一轮（**v1.9.2**）：新增 `plans/20261211/PLAN-20261211-remaining-roadmap.md`（v3 定稿）/ `reviews/20261212/REVIEW-20261212-roadmap.md` / `handoff/HANDOFF-20261212-方案定稿.md` / `changelogs/CHANGELOG-v1.9.2.md` / `handoff/HANDOFF-20261211-v1.9.2.md`；路由与设置页拆文件、残渣连续计数
> 文档按用途分文件夹。**接手第一分钟先读 [`HANDOFF.md`](HANDOFF.md)**（当前现状），再按需点 `handoff/` 里最新那一份；这里只是地图。

```
docs/
  HANDOFF.md          ← 接手清单（入口，留根目录方便记忆/脚本引用）
  handoff/            ← ★ 历史交接（每轮一份，README.md 是索引）
  SUMMARY-v0.17-v0.18.md ← 两版总结（一次性记录，不是现状）
  旧路径对照.md        ← 2026-12-04 目录按日期重排的旧→新路径映射（脚本生成，改结构后重新生成）
  INDEX.md            ← 本文件
  promises-baseline.json  ← check-promises 的 baseline（工具数据，不是文档）
  changelogs/         ← 每个版本的变更记录（按版本号）
  plans/YYYYMMDD/     ← 施工单 / 方案，**按生成日期分文件夹**（2026-12-04 整理）
  PROCESS.md          ← ★ 开发流程一页（九步门禁 + 文档分工 + 指向 skill）
  design/YYYYMMDD/    ← 设计稿（DESIGN-*）+ UX 计划 + 缺陷查明，**按生成日期分文件夹**
  design/spec/        ← ★ v0.14.5 起：设计规格正文（9 篇，节号沿用原 DESIGN.md）
  design/superseded/  ← 被取代的 PLAN 旧版本（**不是现行规格**）
  reviews/YYYYMMDD/   ← 评审原文 + 采纳表 / 我的回执，**按生成日期分文件夹**
  reference/          ← TOOL-PROMPTS.md（工具描述全文）、术语、风险→断言映射、bug 考古、剩余清单、外部接口速查（EXTERNAL-API.md）
  release/            ← 发布签名说明（包怎么验、私钥在哪）
  reports/            ← 批次验收 / 联调会话纪要（一次性记录，不是现状）
  research/           ← 根因调查与工具反馈（FTS-ROOT-CAUSE-20261205.md / TOOL-FEEDBACK-20261203.md）
```

> ★ **2026-12-04 目录按日期重排过**：`design/`、`plans/`、`reviews/` 三处**根上不再堆文件**，
> 各自按 `YYYYMMDD/` 建子文件夹。旧的平铺路径（如 `design/DESIGN-xxx.md`）在历史文档里还能看到，
> **找文件请以本页表格与各目录 README 为准**；映射见 §旧路径对照。

| 文件夹 | 放什么 | 什么时候看 |
|---|---|---|
| `changelogs/` | `CHANGELOG-v*.md`，按版本 | 想知道「某版为什么这么改 / 踩过什么坑」 |
| `plans/YYYYMMDD/` | 施工单 / 方案：`PLAN-YYYYMMDD-*.md`、`FIX-PLAN-*`、`KICKOFF-*`；`shelved-20261129-v0.23.0/` 只剩说明（源码在 `backups\shelved-20261129-v0.23.0\`） | 想知道「这一轮打算怎么做、评审问了什么」 |
| `design/spec/` | **设计正文 9 篇**：01 目标与架构 / 02 数据与会话 / 03 群聊与上下文 / 04 记忆与检索 / 05 识图与联网 / 06 运行态与可靠性 / 07 文件与共享区 / 08 界面与配置 / 09 历史与评审 | 改功能前读对应那篇（入口 `DESIGN.md` 有 §→文件 的章节地图） |
| `design/YYYYMMDD/` | 设计稿：`DESIGN-v*-draft.md`（已落地/未开工）、`UX-PLAN-v0.11.md`、缺陷查明 `BUG-*`；**只放设计，不放施工单**（施工单统一在 `plans/`）；`DESIGN-落地差异.md` 与 `README.md` 仍在根上 | 改设计之前；看实现和设计哪里不一样；查旧行为 |
| `design/superseded/` | 被取代的 `PLAN-*` 旧版本（置顶 draft/v2–v7、图片上下文 v1/v2 等 14 份） | 对照稿；**别当现行规格引用** |
| `reviews/YYYYMMDD/` | 评审原文、采纳表、我的回执；`README.md` 索引仍在根上 | 想知道某条要求是谁提的、当时怎么判的 |
| `reference/` | `TERMS.md`（术语/不变量）、`RISK-ASSERTIONS.md`（覆盖度）、`PROGRESS.md`（bug 考古，已被取代）、`REMAINING.md`（坑 + 下一步） | 按需查；别整篇读 |
| `release/` | `README.md`：发布目录结构、公钥指纹、三步发版、私钥位置 | 发版 / 对方验包时 |
| `reports/` | 批次验收（BATCH1~3）、2026-12-03 联调与性能会话纪要 | 想知道某批验收当时怎么过的 |
| `research/` | `TOOL-FEEDBACK-20261203.md`：agent 对工具的反馈汇总（82 条逐字 + 改进清单）；`FTS-ROOT-CAUSE-20261205.md`：文件 FTS 索引超大的根因实测（churn / 回收三条路 / 安全性） | 想知道 agent 们对工具提了什么；想知道 FTS 那条欠账怎么来的 |

## docs 根目录下的关键文档（v0.14.6 起 DESIGN / KNOWN-ISSUES 也在这里）

| 文件 | 说明 |
|---|---|
| **`reference/FILES.md`** | ★ **主要文件目录**（相对项目根的路径 + 每个文件干什么 + 「想改什么先看哪几个」速查） |
| **`PROCESS.md`** | ★ **开发流程一页**：九步门禁（需求→稿→评审→定稿→开工报告→动工→验收→验收报告→收尾）+ 文档分工；完整版在 skill `podchat-dev-lifecycle` |
| **`CHANGELOG-SUMMARY.md`** | 版本史（**内部**）：每一版做了什么，含评审与断言视角，不进便携包 |
| **`UPDATE-NOTES.md`** | 更新日志（**给用户看**）：每版多了什么功能、修了什么；打包时拷成包里的 `更新日志.md` |
| **`handoff/HANDOFF-20261230-v1.22.2.md`** | ★★ **最新交接**（by 知鱼）：v1.22.2 快车道根治多模型正文开头仿冒历史时间戳与双时间戳传染（0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具 21 / `core/turn.ts` 1,295 行均不变）—— `core/residue.ts` 新增 `stripLeadingPromptTimestamp` 与 O(1) 流式前置过滤器 `createLeadingTimestampFilter`（单段 64 字上限、首字 0 延迟直通、任意切片与终态逐字符等价，保留 `createStreamResidueGuard`/`stripToolResidue` 不变）、`core/context.ts` 扩展 `PROMPT_TIME_LEGEND` 并在 `formatPromptMessage` 对 `agent` 历史消息先剥前置假时间戳（不动 `user` 与 DB 存量）斩断双时间戳套娃传染、`core/turn/stream-hop.ts` 与 `core/turn.ts` 接入流式零闪现过滤、flush、每跳 `text-protocol` 解析前清洗及终态幂等兜底；`accept-message-time` 扩至 23 项（+5），预期全量 168/168 套 / 5,237/5,237 项，`dist` 已重启并跨命令复验常驻 `v1.22.2 / schema v16 / pid=77316 / locked=false` |
| **`handoff/HANDOFF-20261230-v1.22.1.md`** | 上一份交接（by 知鱼）：v1.22.1 快车道修复「刹车 1：`no_new_info`」首子轮跨轮误杀与自动接力外层循环未终止（0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具 21 均不变）—— `core/strategy.ts` 新增 `NO_NEW_INFO_MIN_CHARS = 40` / `NO_NEW_INFO_JACCARD_THRESHOLD = 0.6` / `isNoNewInfoRepeat`（短表态永不误触，保留 `trigramJaccard`/`trigrams` 不变）、`core/orchestrator.ts` 新增本轮内存表 `spokenTextsInRound`、首子轮（`subRound === 1`）绝不触发 `no_new_info` 与连坐、仅 `subRound >= 2` 命中返回 `stopReason: 'no_new_info'` 并由外层 `runRound` 立即 `emit('turn_end', { reason: 'no_new_info' })` 后 `break` 彻底中止自动接力；`accept-brakes` 扩至 36 项（+12），全量 168/168 套 / 5,232/5,232 项全绿，`dist` 已重启并跨命令复验常驻 `v1.22.1 / schema v16 / pid=115364 / locked=false` |
| **`handoff/HANDOFF-20261229-v1.22.0.md`** | 上一份交接（by 知鱼）：v1.22.0 视频理解二期（批 3 + 批 4 全量收官；0 schema 变更维持 `v16`、0 新增 npm 依赖，路由 `163 → 164`、全局设置键维持 `53`、设置声明 `55 → 56`、基础工具基线 `21`）—— Gemini 原生 `video_inline`/`video_file_uri` 直传与跨 Adapter 安全降级（修复 `ollama.ts` 抛 `TypeError` 隐患）及后台 VLM `native` 403/404 自愈、`providers/gemini-files.ts` Files API `46h` 整段单飞复用与 `POST /api/video/files/prune`、抽离 `core/turn-finalize.ts` 将 `turn.ts` 从 `1,499` 行降至 `1,295` 行、升级 `applyTurnVideo` 异步直传与新建 `core/viewvideo.ts` 独立 `VIDEO_TOOLS` 按需挂载 `view_video`、前端 `VideoCard.tsx`/`VideoCardBody.tsx` 挂至 `VisionTab.tsx` 与 `AgentsTab.tsx`/`AgentModelTierCards.tsx` `supports_video` 开关及徽标；`accept-video` 补齐至 28/28 全绿，全量 168/168 套 / 5,220/5,220 项全绿，`dist` 已平滑升级至 `v1.22.0 / schema v16 / pid=115208 / locked=false` |
| **`handoff/HANDOFF-20261229-v1.21.0.md`** | 上一份交接（by 知鱼）：v1.21.0 视频理解一期（拍板 `1A / 2A / 3A / 4A / 5B`，批 1 + 批 2；Schema `v15 → v16`、零新增 npm 依赖，路由 `158 → 163`、全局设置键 `38 → 53`、设置声明维持 55、工具基线 21 不变）—— `schema_v16.sql`（四列主键 `video_cache` + `video_provider_files`）与 `models.supports_video` 幂等补列、`POST /api/upload/video` 独立封装流式上传（默认 `50 MiB`、MP4/MOV/WebM 魔数状态机、Windows 安全关句柄与 Range `206/416`）、双端 `attachments.ts` 同步与 `videoExtract.ts` 零 `ffmpeg` 离线抽帧及 `<video>` 气泡、`core/videomode.ts` / `core/video.ts`（15 键校验、纯异步后台 VLM + `acquireDailyBudget({ kind: 'video_vlm' })` + `stickyDebt`） / `core/videoinline.ts`（共享 `12 MiB` 墙）与 4 条 `/api/video*` 路由、`turn.ts` 守住 `1,500` 行；新增 `accept-video` 16 项，`accept-attachments` 扩至 33 项，全量 168/168 套 / 5,208/5,208 项全绿（615.8s，对账 0） |
| **`handoff/HANDOFF-20261229-v1.20.3.md`** | 上一份交接（by 知鱼）：v1.20.3 多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传（PLAN v3 定稿，3 轮评审 3/3 全员「能」、阻塞 0，D1–D6 均按默认 A 落地；零 DB schema 变更维持 v15、零新增 npm 依赖，路由 158 / 设置声明 55 / 工具基线 21 不变）—— `core/loop-guard.ts` 纯函数守卫与 4 个正交 400/422 分类器、`repeat_spoken_with_tools` / `repeat_identical_tool_calls` 熔断与 `dedup_final_text` 终态去重、`StreamRequest.toolChoice` 4 家协议映射与单跳瞬态禁工具/防偷调硬闸、`openai-compat` 纯内存 `reasoningContent` 同轮思考回传（4,096/12,000 上限、`ctx.messages` 不可变、双单调粘滞降级、跨家零泄漏）；新增 `accept-tool-loop-guard` 24 项，全量 167/167 套 / 5191/5191 项全绿（450.4s，对账 0）；下一步推进 `v1.21.0` 视频理解待拍板开工 |
| **`handoff/HANDOFF-20261229-v1.20.2.md`** | 上一份交接（by 知鱼）：v1.20.2 L3 记忆分类重组、去重治理与可调字数上限（DESIGN v2 定稿，2 轮前置讨论 + 2 轮评审 3/3「能」、阻塞 0，六月拍板「按默认开」；零 DB schema 变更维持 v15、零新增 npm 依赖）—— `persona` 剥离 L3 与展示层、精简为 `relation`/`rules` 两块零迁移、全局可调上限（默认 800/2500/1500、总顶 8,000、单块顶 4,000、`persona` 下限 1、`relation`/`rules` 支持 `0` 禁用、`BEGIN IMMEDIATE` 单事务部分更新 + `version`/`409`）、移除读时 `.slice` 截断、`searchSegment` 排除 `L3_core` 与落盘软去重提示、`turn.ts` 动态 21 工具守卫、`rollbackCoreBlock` 单事务同步 FTS 与 `layer:'L3'` 广播、`GET`/`PUT /api/memory/core-limits`（路由 156→158）及前端 `CoreLimitsCard`；新增 `accept-l3-memory-reorg` 20 项，全量 166 套 / 5167 项全绿；下一步准备 `v1.21.0` 视频理解基线复核与开工前报告 |
| **`handoff/HANDOFF-20261229-v1.20.1.md`** | 上一份交接（by 知鱼）：v1.20.1 会话段交互精简、已归档段查看拦截与安全删除（DESIGN v2 定稿，2 轮评审 3/3「能」、阻塞 0，六月拍板「按默认开」；零 DB schema 变更维持 v15、零新增 npm 依赖）—— 废除 `writeTarget`/落点栏与顶部「新会话」按钮改为顶部段切换器与左栏右键「新建会话段」并存、3 态 `resolveSendSessionId` + `sessionsReqSeq` + `send()` 硬拦防串段、点击已归档段原地拦截提示（方案 A，全部时间线继续展示）、取消归档自动切入、`DELETE /api/sessions/:id`（路由 155→156）+ `deletingSessions` 锁 + 纯 `maxSeq`/`seqWatermark` + 单事务清理 `messages_fts→messages→sessions`（保留 `cost_ledger`/`memories`/`vision_cache`/`blobs`）+ `retry`/`continue` 409 拦截、`DeleteSessionConfirmModal.tsx` 双入口确认；新增 `accept-session-ux-delete` 18 项，全量 165 套 / 5147 项全绿；紧接推进 `v1.20.2` L3 记忆分类重组与字数上限 |
| **`handoff/HANDOFF-20261229-v1.20.0.md`** | 上一份交接（by 知鱼）：v1.20.0 LLM 多模型候选生图 + 最小形态按日预算硬闸（DESIGN v5 定稿，零 DB schema 变更维持 v15、零新增 npm 依赖）—— 多候选 `settings['imagegen.config']`（上限 16、未定价绑定 `maxPerDay >= 1`）、动态 `generate_image`（独立 `IMAGE_GEN_TOOLS` 守 21 工具基线）、四阶段事务状态机（`stickyDebt` 原子落盘 `data/budget-sticky-debt.json`、落盘前刹车 0 孤儿、防 N 倍喂图）、OpenAI Images + Gemini 双协议与外链 4 路护栏、`POST /api/image-gen/test` 同源硬闸、`settings['budget.daily']` 按日预算硬闸、前端「AI 生成」角标/`ImageGenCard`/`DailyBudgetCard` 与 6 条新路由（149→155）；新增 `accept-image-gen` 32 项，全量 164 套 / 5129 项全绿；并行完成 `v1.21.0` 视频理解设计稿 v4 终审 3/3「能」（待六月拍板 §6 5 条议题） |
| **`handoff/HANDOFF-20261229-v1.19.0.md`** | 上一份交接（by 知鱼）：v1.19.0 便携版二期（原 R7，DESIGN §B v3.1 定稿，零 DB schema 变更、零新增 npm 依赖，完成 v1.14.0 ~ v1.19.0 路线图 9/9 收官）—— 服务端单飞 `gracefulShutdown`（8s 看门狗、503 拒新、120ms flush 窗口、2s 排空落库、`busy_timeout = 0` + `wal_checkpoint(TRUNCATE)` 含 200ms 重试与 `WAL_CHECKPOINT_BUSY` 告警）、`POST /api/shutdown` 三重安全门、`launcher.mjs` 10s 超时梯度与 `portable.json`/`--setup`、`vault.ts` `lock.needsSetup` 三键判定与 `UnlockOverlay` 首启设密引导卡；新增 `accept-portable-shutdown` 34 项（连跑 3 轮 34/34），全量 163 套 / 5097 项；schema 仍 v15；历史文档漂移清零，新路线图写入 `todo/TODO.md`；桌面浏览器首启设密卡 UI 未手测，`dist` 已重启至 `v1.19.0`（`pid=64872`），已打包签名并发布 GitHub Release `v1.19.0`（只挂 zip，便携包 33/33） |
| **`handoff/HANDOFF-20261229-v1.18.0.md`** | 上一份交接（by 知鱼）：v1.18.0 PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（原 R5，DESIGN v5.1 定稿，3 轮评审 3/3「能」、阻塞 0）—— `core/atomic-store.ts`、`core/ext-msg-quota.ts`（独立日写限 `data/ext-msg-quota.json` 默认 500）、`core/ext-events.ts`（外部终态事件总线与单群 `/wait` 事件化）、`core/ext-wake.ts`（A5 防回声 4 道硬门、自 `@` 恒压制、外部↔外部默认关、有锚点跨轮 6 轮硬顶）、`ext-presence.ts` 8 并发上限、`GET /api/ext/events/wait` 跨群聚合长轮询、前端 `msgPerDay`/`allowExtToExtWake` 与 `mentionPassthrough` 预留标注、配套独立插件仓 `dsh-podchat-ext 2.0.0`（已推送 `773abf8` / `v2.0.0`，105/105 全绿）；新增 `accept-ext-events-wait` 28 项，全量 162 套 / 5063 项全绿（468.1s）；schema 仍 v15；已打包签名并发布 GitHub Release `v1.18.0`（只挂 zip，便携包 33/33）；DSH 宿主未重启待 B4 联调 |
| **`handoff/HANDOFF-20261226-v1.17.7.md`** | 上一份交接（by 知鱼）：v1.17.7 触屏端气泡「⋯」底部抽屉 Bottom Sheet（快车道小补丁，六月选定方案 B）—— `bubbleTouch.ts` 新增 `formatSelectionPreview(text, maxChars = 48)` 按码点截断；`ContextMenu.tsx`/`ContextMenu.module.css` 新增 `sheet` 贴底抽屉模式与 `headerText`（跳过 `clampMenuPos`、安全区、`sheetSlideUp`、44px 行、独立「取消」、`preventScroll: true`、桌面浮窗零回归）；`MessageBubble.tsx` 新增 `clearSelectionIn(el)` 仅清气泡内选区，触屏点 `⋯` 先快照再收起原生选字条并以 `sheet: true` 展示 `已选：“<preview>”`；`accept-ux-prompt` 36 项，全量 161 套 / 5035 项；schema 仍 v15；已打包签名并发布 GitHub release v1.17.7 |
| **`handoff/HANDOFF-20261226-v1.17.6.md`** | 上一份交接（by 知鱼）：v1.17.6 便利性、移动端选区与提示词优化批 3（PLAN v3 收官）—— `#4` 21 工具描述瘦身（`3,936 → 2,146` 字，-45.5%）与 `stickerSection` 说明压至 285 B、静态别名改紧凑括号（按 A3 不动 `list_stickers`）；`#5` `summarySegment` 空摘要/空黑板省略、`providers/types.ts` 新增 `SystemPart` 与 4 个单真源 helper（保 `messages[0]` 单槽位、按需建删 `[1]`）、`turn.ts` 两处运行时改写收口、`anthropic.ts` 仅静态块挂 `cache_control`（2/4 断点）并过滤空块、`openai`/`gemini`/`ollama` 统一走 `renderSystemText(m)`；`accept-ux-prompt` 33 项、`accept-provider-anthropic` 29 项，全量 161 套 / 5032 项；schema 仍 v15；已随 `v1.17.7` 一并发布 |
| **`handoff/HANDOFF-20261226-v1.17.5.md`** | 上一份交接（by 知鱼）：v1.17.5 便利性、移动端触屏选区与提示词优化第一批 —— `#1` `context.ts` 自我介绍柔化与防注入去重、群聊骨架下界 800；`#2` `timeline.ts` `resolveExportTarget` + `ChatView.tsx` 顶栏「···」导出当前会话（主点 MD + 同行 `HTML`/`JSONL`、明标段名、无段禁点）；`#3` `bubbleTouch.ts` + `MessageBubble.tsx` 撤正文 500ms 长按、按来源分流放行触屏选字、非图片附件补 `onTouchCancel`、底栏触屏 `⋯` 与 `selectionchange` 选区快照（`clearedAt` 1500ms 宽限）；`#6` `exporter.ts` `toHtml` 对齐 Markdown 并 `escapeHtml`；`#7` `tools.ts` `memory_search` 增 `sourceLabel`；`#8` 清 v1.17.4 三处遗留（含 `localProbe.ts`）；新增 `accept-ux-prompt` 22 项、`accept-export` 29 项，全量 161 套 / 5018 项；schema 仍 v15；已随 `v1.17.6` / `v1.17.7` 一并发布 |
| **`handoff/HANDOFF-20261223-v1.17.4.md`** | 上一份交接（by 知理）：v1.17.4 文件消息卡 —— 5a 附件 `path` 落库（只 agent `send_file` / 长回复兜底）+ 只读 `GET /api/attachments/preview`（共享 preview 限流、校验全 404、只看落盘扩展名、无后缀 / `.html` / `.svg` fail-closed 只下载）+ `previewTarget` / `trimIncompleteUtf8Tail` / `resolveBlobAny` + 旧 `/api/blobs` additive 兜底；`RailContent` 四态（无 fallback）+ `openBlobPreview`、两源共用 `PreviewBody`、「原文件（可能已更新）」/「原文件已删除」（不降级快照）、点击 `<button>` 进右栏、`attachmentOpenTarget`；5b 共用 `FileActionMenu`（动作表 / 执行器 / isLocal），聊天文件卡右键 / 长按 / 键盘三入口五项无删除，blob-only 仅预览 / 下载，`!isLocal` 打开类禁用，FilesPanel 删除保留；手测 B-1 已修并复测 8/8 场景 + 23/23 步骤；新增 `accept-file-preview` 18 项（5a 16 / 5b 2），全量 160 套 / 4993 项；schema 仍 v15；已打包发布 GitHub release v1.17.4 |
| **`handoff/HANDOFF-20261223-v1.17.3.md`** | 上一份交接（by 知理）：v1.17.3 会话标题置顶 + 气泡悬停完整日期时间 / 纯表情补常驻时间 / 复制 Markdown 用 `displayedAt` + 抽签首槽避让 —— 静态段最前 `## 当前会话`、删 `## 说话约束` 旧标题从句、图例紧随标题行后、标题整份只出现一次；`HoverTime` / `MessageTimeText` 三路径共用、`.time` `tabIndex=0` + `title` / `aria-label` 完整时间；`lastDeliveredSpeakerId` 按 chat 全历史只读查询、只避让自动池首槽不减员、`pick_json` 可选 `lastSpeakerId` / `lastSpeakerFallback`；新增 `accept-message-ux` 12 项 + `accept-last-speaker` 14 项，全量 159 套 / 4975 项；schema 仍 v15；已随 v1.17.4 一并发布 |
| **`handoff/HANDOFF-20261223-v1.17.2.md`** | 上一份交接（by 知理）：v1.17.2 `messages.completed_at`（schema v15）+ 历史消息带时间戳进上下文 —— 终态时刻只由 `updateMessageStatus` 写（`COALESCE`）、旧行 NULL 回退 `created_at`；上下文 `[YYYY-MM-DD HH:MM:SS]` / agent `[开始 → 完成]`、identity 顶部图例、原文窗预算按格式化后全文；`accept-message-time` 18 项，全量 157 套 / 4949 项；已随 v1.17.4 一并发布 |
| **`handoff/HANDOFF-20261223-v1.17.1.md`** | 上一份交接（by 知鱼）：v1.17.1 `memory_search` 切词修复 —— `extractKeys` 复合技术串预提取（`v1.13.1` / `outbound.ts`）、ASCII 原词 + 驼峰子词（禁 4/3/2 滑窗）、CJK 分桶、按段轮询配额；`accept-goldset` 30 → 42 项（GOLD 20 → 28），全量 156 套 / 4931 项；已打包签名并发布 GitHub release v1.17.1（只挂 zip，便携包 33/33） |
| **`handoff/HANDOFF-20261222-v1.17.0.md`** | 上一份交接（v1.17.0，by 知鱼）：R6a `web_fetch` 本地直连 —— `OutboundContext.minRing` 强公网护栏与 `TARGET_RING_BLOCKED`、hop-0 字面量硬拒、直连全跳 guardedLookup、新增 `core/html-extract.ts` 单遍字符状态机（6000 字 / 主内容选择）、解压后 2 MiB 流式硬截断 + `reader.cancel()`、64 KiB 字符集嗅探、7 种文本 MIME 白名单、`recordZero` 0 元账本、`fetchMode` / `localFetchForceDirect` 设置页与代理信任警告；新增 `scripts/accept-web-fetch-local.mjs` 26 项，全量 156 套 / 4919 项；设置页 UI 已 headless Chrome 手测，已提交推送并发布 GitHub Release `v1.17.0`（只挂 zip，便携包 33/33） |
| **`handoff/HANDOFF-20261220-v1.16.1.md`** | 上一份交接（v1.16.1，by 知鱼）：R4b 外部 Agent 发图 —— 新增 `core/ext-media.ts`（单锁原子写、唯一真源 `quota.json`/`index.json`、落库优先防丢图与失败回滚、`initExtMedia()` 崩溃恢复与定时清扫）、`external.image_enabled` 独立开关与 `0=不限` 500 硬顶、`POST /api/ext/uploads/image` 5 MiB 流式截断与魔数硬拒 SVG、带图发送与附件脱敏白名单、`orchestrator.ts` 共享 `runEntryVision`、前端 `ExternalTab.tsx` 面板；新增 `scripts/accept-ext-image.mjs` 18 项，全量 155 套 / 4893 项 |
| **`changelogs/CHANGELOG-v1.22.2.md`** | v1.22.2 逐项说明（by 知鱼：快车道根治多模型正文开头仿冒历史时间戳与双时间戳传染 / `stripLeadingPromptTimestamp`、`createLeadingTimestampFilter` O(1) 流式前置过滤、`PROMPT_TIME_LEGEND` 禁仿提示与 `formatPromptMessage` 历史去套娃、`stream-hop.ts`/`turn.ts` 流式零闪现与偏移对齐、`accept-message-time` 18→23 项） |
| **`changelogs/CHANGELOG-v1.22.1.md`** | v1.22.1 逐项说明（by 知鱼：快车道修复「刹车 1：`no_new_info`」首子轮跨轮误杀与自动接力外层循环未终止 / `isNoNewInfoRepeat` 40 字与 0.6 阈值、`spokenTextsInRound` 本轮内存表、`subRound === 1` 不触发、`subRound >= 2` 命中返回 `stopReason: 'no_new_info'` 并由外层 `runRound` 立即 `turn_end` 后 `break`、`accept-brakes` 24→36 项） |
| **`changelogs/CHANGELOG-v1.22.0.md`** | v1.22.0 逐项说明（by 知鱼：视频理解二期（批 3 + 批 4 全量收官）/ Gemini 原生直传与跨 Adapter 安全降级、`providers/gemini-files.ts` Files API `46h` 单飞复用与 `POST /api/video/files/prune`、`turn-finalize.ts` 瘦身 `turn.ts` 至 `1,295` 行与按需回看工具 `view_video`、`VideoCard.tsx`/`AgentsTab.tsx` 前端设置 UI、`accept-video` 28/28 全绿与未手测声明） |
| **`changelogs/CHANGELOG-v1.21.0.md`** | v1.21.0 逐项说明（by 知鱼：视频理解一期（拍板 `1A / 2A / 3A / 4A / 5B`，批 1 + 批 2）/ Schema `v15 → v16`、`POST /api/upload/video` 独立封装流式上传与 Range `206/416`、双端 `attachments.ts` 与 `videoExtract.ts` 零 `ffmpeg` 离线抽帧、4 档模式引擎与纯异步后台 VLM + `acquireDailyBudget({ kind: 'video_vlm' })`、4 条 `/api/video*` 路由、`accept-video` 16 项、升级提示与二期预留） |
| **`changelogs/CHANGELOG-v1.20.3.md`** | v1.20.3 逐项说明（by 知鱼：多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传 / `core/loop-guard.ts`、`repeat_spoken_with_tools`、`repeat_identical_tool_calls`、`dedup_final_text`、4 家 `toolChoice` 映射、单跳瞬态禁工具与入口防偷调硬闸、`reasoningContent` 内存回传与双单调粘滞降级、`accept-tool-loop-guard` 24 项与未验证边界） |
| **`plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md`** | **v1.20.3 已落地（v3，24 项全绿**，by 知鱼）：多跳失控熔断与终态去重、收尾跳与空正文催答跳硬禁工具、`openai-compat` 同轮思考回传（`ctx.messages` 不可变 + 浅拷贝投影 + 双单调粘滞 400/422 降级）与 24 项硬断言（D1–D6 按默认 A 落地） |
| **`reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md`** | v1.20.3 施工单群评审采纳表（群 `01MB07YTX77YKYDE85K654VRXP`，小白 `@GPT` / 小嘎 `@glm` / 小咪 `@kimi`，3 轮 3/3 全员「能」、阻塞 0，已落地 v1.20.3） |
| **`changelogs/CHANGELOG-v1.20.2.md`** | v1.20.2 逐项说明（by 知鱼：L3 记忆分类重组、去重治理与可调字数上限 / `persona` 剥离 L3 与 `relation`+`rules` 两块零迁移、`core-limits.ts` 8000 总池与 `BEGIN IMMEDIATE` 原子并发、移除读时 `.slice` 截断、`searchSegment` 排 `L3_core` 与 trigram 软去重、动态 21 工具守卫、`rollbackCoreBlock` 单事务 FTS、`CoreLimitsCard`、`accept-l3-memory-reorg` 20 项与回退边界） |
| **`design/20261230/DESIGN-20261230-windows-client-draft.md`** | **未发版 Windows 桌面壳 PoC（v3 定稿 + 已实现；自动验收 24 项 / Rust 27 / 全量 169 套 5261 项**，by 知理）：Tauri v2 薄壳（无 splash/错误页、就绪直建 External 窗、五态实例判定+进程身份预筛、`launcher --print-config`、`--diagnose` 含 expect-pid 门禁与 job-selftest、Job Object 只收 node、绿色 zip；未改 `APP_VERSION`、未发版）；评审 `reviews/20261230/REVIEW-20261230-windows-client-design.md`（3 轮 3/3「能」、阻塞 0） |
| **`design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md`** | **v1.20.2 已落地（v2，20 项全绿**，by 知鱼）：`persona` 剥离 6 处全链路收口、L3 收敛为 `relation` + `rules` 两块零迁移、`settings['memory.core_limits']`（默认 800/2500/1500、总顶 8,000、单块顶 4,000、`persona` 下限 1、`relation`/`rules` 支持 `0` 禁用）与降限超长存量护栏、防重组合拳与 20 项硬断言 |
| **`reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md`** | v1.20.2 设计稿群评审采纳表（群 `01MAZX8GPAPDMXB09YQ8WNGGQS`，小白 / 小嘎 / 小咪，2 轮前置讨论 + 2 轮评审 3/3「能」、阻塞 0，已落地 v1.20.2） |
| **`changelogs/CHANGELOG-v1.20.1.md`** | v1.20.1 逐项说明（by 知鱼：会话段交互精简、已归档段查看拦截与安全删除 / 3 态 `resolveSendSessionId`、`sessionsReqSeq`、前端方案 A 拦截与取消归档自动切入、`DELETE /api/sessions/:id`、`deletingSessions` 锁、纯 `maxSeq` 与 `seqWatermark` 拆分、`DeleteSessionConfirmModal`、`accept-session-ux-delete` 18 项与回退边界） |
| **`design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md`** | **v1.20.1 已落地（v2，18 项全绿**，by 知鱼）：废除 `writeTarget` 单一状态机（3 态 `resolveSendSessionId` + `reconcileSessionFilter` + `sessionsReqSeq`）、已归档段前端拦截与取消归档自动切入、`DELETE /api/sessions/:id` 单事务清理与 `chat.seq_floor.<chatId>` / `seqWatermark` 拆分、四道轻量无误刹并发守卫与 18 项硬断言 |
| **`reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md`** | v1.20.1 设计稿群评审采纳表（群 `01MAZWX0Y2WTND78QHQARMPZAC`，小白 / 小嘎 / 小咪，2 轮 3/3「能」、阻塞 0，已落地 v1.20.1） |
| **`changelogs/CHANGELOG-v1.20.0.md`** | v1.20.0 逐项说明（by 知鱼：LLM 多模型候选生图 + 最小形态按日预算硬闸 / `settings['imagegen.config']`、`generate_image` 动态 schema、四阶段事务状态机与 `stickyDebt` 原子落盘、双协议与外链 4 路护栏、`POST /api/image-gen/test` 同源硬闸、`settings['budget.daily']`、`ImageGenCard`/`DailyBudgetCard`、`accept-image-gen` 32 项） |
| **`changelogs/CHANGELOG-v1.19.0.md`** | v1.19.0 逐项说明（by 知鱼：便携版二期 / `POST /api/shutdown` 三重安全门、先排空 2s 落库后强停的 WAL checkpoint 优雅停机引擎、`launcher.mjs` 10s 超时梯度与 `portable.json`/`--setup`、`lock.needsSetup` 三键判定与首启设密卡、`accept-portable-shutdown` 34 项） |
| **`design/20261229/DESIGN-20261229-video-understanding-draft.md`** | **v1.21.0 + v1.22.0 设计方案（已定稿，拍板 `1A/2A/3A/4A/5B` · 一期 `v1.21.0` + 二期 `v1.22.0` 全部 4 批 / 28 项已实现**，by 知鱼）：Schema `v16`、`POST /api/upload/video` 独立作用域流式上传（MP4/MOV/WebM 状态机）+ `GET /api/blobs/:hash` Range `206/416`、4 档视频理解（`off/vlm/self/both`）与方案 A/B 双口径、Gemini Files API 单飞缓存、零 `ffmpeg` 离线抽帧、纯异步 VLM + `acquireDailyBudget()` 原子预占、独立 `VIDEO_TOOLS` `view_video` 与 28 项硬断言 |
| **`reviews/20261229/REVIEW-20261229-v1.21.0-video-understanding.md`** | v1.21.0 / v1.22.0 视频理解设计稿群评审采纳表（群 `01MAZP77RRQK585N566ZT9V1ZK`，小克 / 小白 / 小嘎，4 轮 3/3「能」、阻塞 0，六月拍板 `1A/2A/3A/4A/5B`，一期 `v1.21.0` + 二期 `v1.22.0` 全部 4 批 / 28 项已实现） |
| **`design/20261229/DESIGN-20261229-llm-image-gen-draft.md`** | **v1.20.0 已落地（v5，32 项全绿**，by 知鱼）：多模型候选生图（`candidates` + `defaultModelKey` + agent 可选白名单 `model` 参数，OpenAI Images + Gemini 原生生图/Imagen）+ 最小形态零 Schema 按日预算硬闸、`stickyDebt` 原子持久化、`GLOB 'image_gen:*'` 与 32 项验收 |
| **`reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md`** | v1.20.0 设计稿群评审采纳表（群 `01MAZ0TAVTA3XX0YFCAHV5PMHC`，小克 / 小白 / 小嘎，5 轮 3/3「能」、阻塞 0，已落地 v1.20.0） |
| **`reviews/20261229/REVIEW-20261229-roadmap-v1.20-to-v2.x.md`** | 新路线图排期与大致方法群讨论纪要（群 `01MAZ00A8SBG2QGRK2305SFHG5`，小克 / 小白 / 小嘎，2 轮，选定 v1.20.0 生图首期与 v1.20~v2.2 完整重排） |
| **`changelogs/CHANGELOG-v1.18.0.md`** | v1.18.0 逐项说明（by 知鱼：DSH 唤醒插件 2.0 / 服务端 B1+B2 事件总线、A5 防回声、跨群长轮询 `/api/ext/events/wait`、独立日写限 + 独立插件仓 `dsh-podchat-ext 2.0.0` B3 + `accept-ext-events-wait` 28 项与未测边界） |
| **`design/20261220/DESIGN-20261220-dsh-wake-plugin2-draft.md`** | v1.18.0 设计方案（**v5.1 定稿 + B1/B2/B3 已落地**，by 知鱼）：跨群事件长轮询、A5 防回声硬闸、外部↔外部默认关与自 `@` 压制、独立日写限、方案 X 收紧版 at-most-once 与 DSH 常驻绑定状态机 |
| **`reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md`** | v1.18.0 DSH 唤醒插件 2.0（A5 防回声与 v4→v5 定稿）群评审（群 `01MAYMA2A2P3JGV3QHJ3HCD27K`，小克 / 小白 / 小嘎，3 轮，3/3「能」、阻塞 0，by 知鱼） |
| **`changelogs/CHANGELOG-v1.17.7.md`** | v1.17.7 逐项说明（by 知鱼：触屏端气泡「⋯」底部抽屉 Bottom Sheet 快车道小补丁 —— `formatSelectionPreview`、`ContextMenu` `sheet` 模式与 `headerText`、`MessageBubble` `clearSelectionIn`、`accept-ux-prompt` 36 项、真机未验证边界与发版状态） |
| **`changelogs/CHANGELOG-v1.17.6.md`** | v1.17.6 逐项说明（by 知鱼：`#4` 21 个工具描述与静态表情清单瘦身 / `#5` System Prompt `systemParts` 单真源静/动态分块与空摘要/空群黑板省略；`accept-ux-prompt` 33 项 + `accept-provider-anthropic` 29 项、未验证边界与升级提示） |
| **`changelogs/CHANGELOG-v1.17.5.md`** | v1.17.5 逐项说明（by 知鱼：`#1` 系统提示柔化与防注入去重 / `#2` 顶栏「···」导出当前会话 / `#3` 移动端触屏选区与 `⋯` 快照 / `#6` HTML 导出对齐 / `#7` `memory_search` `sourceLabel` / `#8` 遗留三清债；`accept-ux-prompt` 22 项 + `accept-export` 29 项、升级提示） |
| **`plans/20261226/PLAN-20261226-v1.17.N-ux-prompt-optimization.md`** | v1.17.N 便利性、移动端选区与提示词优化方案（**v3 定稿，8 项全部收官**，by 知鱼）：六月拍板 A1–A5 按默认拆两版——`#1`/`#2`/`#3`/`#6`/`#7`/`#8` 已落地 v1.17.5，`#4`（工具/表情瘦身）与 `#5`（系统提示 `systemParts` 静/动态分块）已落地 v1.17.6 |
| **`reviews/20261226/REVIEW-20261226-v1.17.N-ux-prompt-optimization.md`** | v1.17.N 便利性、移动端选区与提示词优化 PLAN 群评审（群 `01MAQ4MB3TWSKVPS9N9Y0KGK67`，小克 / 小白 / 小嘎，3 轮，3/3「能」、阻塞 0，by 知鱼） |
| **`changelogs/CHANGELOG-v1.17.4.md`** | v1.17.4 逐项说明（by 知理：#5 文件消息卡 5a 数据 / 只读预览 / 右栏四态与 A7 / D additive 兜底 / B-1 + 5b 共用 `FileActionMenu` / 三入口 / FilesPanel 删除保留；逐项做法与边界、先红→绿数字、`accept-file-preview` 18 项、升级提示） |
| **`changelogs/CHANGELOG-v1.17.3.md`** | v1.17.3 逐项说明（by 知理：#2 会话标题置顶 / #3 气泡时间与复制 Markdown / #6 抽签首槽避让的做法、口径决定与边界、先红→绿数字、`accept-message-ux` 12 项 + `accept-last-speaker` 14 项、升级提示） |
| **`changelogs/CHANGELOG-v1.17.2.md`** | v1.17.2 逐项说明（by 知理：`messages.completed_at`（schema v15）+ 历史消息时间戳的实现与边界、`accept-message-time` 18 项、升级提示） |
| **`plans/20261223/PLAN-20261223-v1.17.N-optimization.md`** | v1.17.N 优化批方案（**v3 定稿** + §7 v4 施工与手测补记，by 知理）：#4 `messages.completed_at`（schema v15）+ #1 历史时间戳已落地 v1.17.2；#2 标题置顶 / #3 气泡时间 / #6 抽签首槽避让已落地 v1.17.3；#5 文件卡已落地 v1.17.4（5a / 5b）；含 A1~A7 六月拍板记录 |
| **`reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md`** | v1.17.N 优化批 PLAN 群评审（猫猫 / 小嘎 / 小咪，2 轮，3/3「能」、阻塞 0；首轮 13 条意见，六月按拍板改 A4 / A7） |
| **`changelogs/CHANGELOG-v1.17.1.md`** | v1.17.1 逐项说明（by 知鱼：`memory_search` 切词修复实现与边界、先红 35/42 → 42/42、`accept-goldset` 30 → 42 与升级提示） |
| **`changelogs/CHANGELOG-v1.17.0.md`** | v1.17.0 逐项说明（by 知鱼：R6a `web_fetch` 本地直连实现与边界、关键回归表与手测记录、`accept-web-fetch-local.mjs` 26 项与升级回滚说明） |
| **`design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md`** | v1.17.0 / v1.17.1 设计方案（**v2.1 定稿 + v2.2 实施注记**，by 知鱼）：§A `web_fetch` 本地直连（已落地 v1.17.0）/ §B `memory_search` 切词（已落地 v1.17.1） |
| **`changelogs/CHANGELOG-v1.16.1.md`** | v1.16.1 逐项说明（by 知鱼：R4b 外部 Agent 发图实现与边界、关键回归表、`accept-ext-image.mjs` 18 项与升级回滚说明） |
| **`handoff/HANDOFF-20261220-v1.16.0.md`** | 上一份交接（v1.16.0，by 知鱼）：R4a 外部通道在线心跳 —— 新增 `core/ext-presence.ts`（35s 短租约制、5s 巡检与 WS `ext_presence` 边沿广播）、`POST /api/ext/heartbeat`、`GET /api/ext/chats` 顶层 `me` 与外部成员在线态、`/wait` 主动断开 `<=1s` 下线与 240s NAT 半开 36s 必翻离线、前端成员栏绿/灰圆点；新增 `accept-ext-presence` 13 项，全量 154 套 4875 项 |
| **`changelogs/CHANGELOG-v1.16.0.md`** | v1.16.0 逐项说明（by 知鱼：R4a 外部通道在线心跳、35s 短租约与断连语义、`accept-ext-presence` 13 项与升级提示） |
| **`handoff/HANDOFF-20261220-v1.15.1.md`** | 上一份交接（v1.15.1，by 知鱼）：快车道实机排障补丁（修复 Vertex AI 端点拉取模型列表 404）——`providers/gemini.ts` 新增 `resolveGeminiListModelsBase` 剥离项目/区域切 `v1beta1/publishers/<pub>`、翻页上限 3→10 页并置顶 `gemini-*`，真实 GCP Service Account 实测连通并拉出 39 个模型；全量 153 套 4862 项 |
| **`changelogs/CHANGELOG-v1.15.1.md`** | v1.15.1 逐项说明（by 知鱼：Vertex AI 模型列表 404 根因与修复、`accept-google-adc-oauth2` #24 断言、真实 GCP 39 模型实测与升级提示） |
| **`handoff/HANDOFF-20261220-v1.15.0.md`** | 上一份交接（v1.15.0，by 知鱼）：Google Cloud ADC / OAuth2 认证模式 —— `providers/google-auth.ts` 零新依赖 RS256 JWT / `refresh_token` / 受控 `adc_file`、全量凭据指纹与代际号防上锁竞态、无环 `providers/config.ts`、`outbound.ts` `'oauth_token'` 代理兼容、`gemini.ts` `resolveHeaders` 四入口与 Vertex 404 不误报、非 `api_key` fail-closed 脱敏、前端 `ProvidersTab` + `gemini-auth-helpers.ts`；全量 153 套 4861 项 |
| **`changelogs/CHANGELOG-v1.15.0.md`** | v1.15.0 逐项说明（by 知鱼：Google Cloud ADC / OAuth2 认证模式、无环 `config.ts`、`accept-google-adc-oauth2` 23 项与升级提示） |
| **`design/20261220/DESIGN-20261220-google-adc-oauth2-draft.md`** | v1.15.0 设计方案（**v2.1 定稿 + 已落地**，by 知鱼）：OAuth2 / ADC 认证层、全量凭据指纹、`cacheGeneration` 防上锁竞态、单飞缓存与出站代理兼容 |
| **`handoff/HANDOFF-20261220-v1.14.1.md`** | 上一份交接（v1.14.1，by 知鱼）：卫生与结构插空批 —— `AgentsTab` 拆解为 482 行 + `settings/agents/` 子组件与纯函数层、冲突表情组告警筛选与一键改名、群顶栏「跟随全局」可点击轻徽章、`dto.formatAgentDisplayName` 统一外部 Agent 标注、`RISK-ASSERTIONS` `#52~#59` 合并与文档核销；全量 152 套 4838 项 |
| **`changelogs/CHANGELOG-v1.14.1.md`** | v1.14.1 逐项说明（by 知鱼：B1/B5/E1/E2/B3/B4 改动详情、`accept-v1141-hygiene` 12 项与升级提示） |
| **`handoff/HANDOFF-20261220-v1.14.0.md`** | 上一份交接（v1.14.0，by 知鱼）：归档文件夹删除整个已归档会话、`deletingChats` 锁与 `brakeEpoch` 保留、群级记忆级联硬删、归档 `0→1` 精确中止、`reflect`/`summarize` 事务复验防 TOCTOU、`/wait` `chat_gone` 早退与前端退避；全量 151 套 4826 项 |
| **`changelogs/CHANGELOG-v1.14.0.md`** | v1.14.0 逐项说明（by 知鱼：归档文件夹删除整个已归档会话、在途中止、TOCTOU 消除、数据保留边界与升级提示） |
| **`design/20261220/DESIGN-20261220-archive-delete-chat-draft.md`** | v1.14.0 设计方案（**v3.1 定稿 + 已落地**，by 知鱼）：删除态并发状态机、归档中止判定式、群级记忆级联与前端二次确认 |
| **`design/20261220/DESIGN-20261220-roadmap-v1.14-to-v1.19-draft.md`** | 后续总路线图与分版排期（**v4 定稿**，by 知鱼）：`v1.14.0`~`v1.19.0` 9 版排期（含 `v1.14.1` 卫生批、`v1.15.0` Google ADC、`v1.16.0~1`、`v1.17.0~1`、`v1.18.0`、`v1.19.0`） |
| **`reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`** | `v1.14.0`~`v1.19.0` 群评审采纳表（小克 / 小白 / 小嘎，分两群各 3 轮，3/3「能」、阻塞 0，含六月 A1~A7 拍板） |
| **`handoff/HANDOFF-20261220-roadmap-design-signoff.md`** | 2026-12-20 路线图定稿与 `v1.14.0` 开工准备交接（纯规划，未改源码） |
| **`handoff/HANDOFF-20261219-v1.13.1.md`** | 上一份交接（v1.13.1，by 知鱼）：上下文去重与前缀稳定、原生 Gemini/Anthropic 合并换行、纯表情头像与 `me` 同步、旧归档段按需拉取/翻页/WS 隔离与计数统一、聊天气泡时间 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`；全量 150 套 4811 项 |
| **`changelogs/CHANGELOG-v1.13.1.md`** | v1.13.1 逐项说明（by 知鱼：排障修补与气泡时间调整 / `accept-v1131-fixes` 16 项 / 升级提示） |
| **`handoff/HANDOFF-20261219-v1.13.0.md`** | 上一份交接（v1.13.0，by 知鱼）：Gemini / Anthropic 原生 Provider Adapter、`openai-compat` `thought_signature` 透传、`cost.ts` 缓存写扣减修正、原生 Vision、搜索超时、路径前缀提示与 `EXTERNAL-API.md` 6 处对账；全量 149 套 4788 项 |
| **`changelogs/CHANGELOG-v1.13.0.md`** | v1.13.0 逐项说明（by 知鱼：双原生 Adapter + `thought_signature` + `cost.ts` 修正 + 顺路小项 / 新增 4 套 79 项 / 升级提示） |
| **`design/20261219/DESIGN-20261219-provider-adapters-draft.md`** | v1.13.0 设计方案（**v3.1 定稿**，by 知鱼）：`ProviderOpaqueBlock` 全量独占回灌、Anthropic Messages 与 Gemini GenerateContent 原生适配器、`cost.ts` 扣减修正与顺路小项 |
| **`reviews/20261219/REVIEW-20261219-provider-adapters.md`** | v1.13.0 群评审采纳表（小克 / 小嘎 / 小白，3 轮 3/3「能」、阻塞 0，六月 2026-12-19 点头） |
| **`handoff/HANDOFF-20261218-v1.12.0.md`** | 上一份交接（v1.12.0，by 知理）：R3b 出站代理配置、凭据信封加密与按 provider 覆盖（`core/proxy-config.ts` / Layer 4 / 成对信封 / 热切换 / Map+LRU16 / 3 条 API + UI）；全量 145 套 4709 项 |
| **`changelogs/CHANGELOG-v1.12.0.md`** | v1.12.0 逐项说明（by 知理：R3b 病灶·改法·边界 / `accept-proxy` 30 项 / 升级提示） |
| **`design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md`** | v1.12.0（R3b）设计方案（**v2.1 定稿**，by 知理）：settings 零 DDL、Layer 4 路由优先级、成对信封凭据、热生效、Map+LRU16、3 条 API 与 30 项断言 |
| **`reviews/20261218/REVIEW-20261218-r3b-proxy-config.md`** | R3b 群评审采纳表（小克 / 小嘎 / 小白，2 轮 3/3「能」、阻塞 0，六月 2026-12-18 点头） |
| **`handoff/HANDOFF-20261214-v1.11.0.md`** | 上一份交接（v1.11.0，by 知鱼）：R3a 出站统一收口 + C13 刹车第三道闸；全量 144 套 4679 项 |
| **`changelogs/CHANGELOG-v1.11.0.md`** | v1.11.0 逐项说明（by 知鱼：R3a / C13 病灶·改法·边界 / `accept-outbound` 27 + `accept-brake-abort` 21） |
| **`handoff/HANDOFF-20261213-v1.10.0.md`** | 上一份交接（v1.10.0，by 知鱼）：R2b 工具调用残渣解析恢复执行 + 通用审计写入器；全量 142 套 4631 项 |
| **`changelogs/CHANGELOG-v1.10.0.md`** | v1.10.0 逐项说明（by 知鱼：R2b 病灶·改法·边界 / `accept-residue-recover` 24 项 / 升级提示） |
| **`design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md`** | v1.10.0（R2b）设计方案（**v5.1 定稿**，by 知鱼）：线性扫描解析器、L0 双闸白名单、`catch` 降级顺位、通用审计写入器与 24 组强断言 |
| **`reviews/20261213/REVIEW-20261213-r2b-residue-recover.md`** | R2b 群评审采纳表（小克 / 小白，5 轮，17 条意见逐条处理，2/2「能」、阻塞项 0） |
| **`handoff/HANDOFF-20261213-v1.9.4.md`** | 上一份交接（v1.9.4，by 知鱼）：R2a 纯结构重构与流式性能优化（`core/turn.ts` 2431→1432 行 + `core/turn/{types,stream-hop,tool-loop}.ts` / `createStreamResidueGuard` O(N) 守卫 / `turnSource()` 迁移 10 套源码正则 / `CONFIG.md` 同步）；全量 141 套 4607 项 |
| **`changelogs/CHANGELOG-v1.9.4.md`** | v1.9.4 逐项说明（by 知鱼：R2a 病灶·改法·边界 / `accept-turn-split` 21 项 / 升级提示） |
| **`handoff/HANDOFF-20261212-v1.9.3.md`** | 上一份交接（v1.9.3）：R1.5 插空池五件（turn.ts 两处声明瑕疵 / `extension` 合并补 tags·importance / 双实例（选端口先连一下 + health 报身份 + 收尸只收自己）/ 配置真源表 / zcode 桥 diff）；含本轮十一条坑。**2026-12-13 补**：发版、`check-closeout.mjs` 收了尾断言、两份 skill 改版与采纳表 |
| **`changelogs/CHANGELOG-v1.9.3.md`** | v1.9.3 逐项说明（5 件的病灶·改法·边界 / 能红的断言 / 5 条新边界 / 升级提示） |
| **`plans/20261212/PLAN-20261212-R1.5.md`** | v1.9.3 施工单（W1~W5 病灶指到行号 + 改法 + 17 条断言方向 + 验收计划；含「双绑」与「进程内自探无效」两次实测修正） |
| **`reference/CONFIG.md`** | ★ **配置项唯一真源表**（生成物）：28 个群规则键 / 26 个全局设置键 / 19 个环境变量，含默认值、夹取范围、真源行号；`accept-config-doc` 守着它不许与代码漂 |
| **`reference/c19/C19-zcode-mcp-notes.md`** | zcode MCP 桥的同步说明（`podchat-mcp.mjs` 从 v1.7 口径到 v1.9）：12 处改动的逐条理由、apply 姿势、以及 `EXTERNAL-API.md` 与代码的 6 处出入 |
| **`reference/c19/podchat-mcp-v1.7-to-v1.9.diff`** | 那份同步 diff（222 增 / 16 删，`git apply -p1` 可直接套；未改对方工作区） |
| **`handoff/HANDOFF-20261212-方案定稿.md`** | 上一份交接：剩余工作方案 **v3 定稿**（2 轮群评审 2/2「能」、阻塞项 0），R1.5 的出处；含那轮六条坑 |
| **`reviews/20261212/REVIEW-20261212-roadmap.md`** | 改稿群评审采纳表（猫猫 / 小嘎，2 轮）：14 条意见 14 收 / 1 半收 / 0 不收 + 定稿结论 |
| **`reviews/20261213/REVIEW-20261213-skills.md`** | 两份开发 skill 的改版采纳表（猫猫，2026-12-13）：10 组建议全收或半收、无驳回；口令规则统一 / commit 口径改写 / §9.5 脚本化 / 小修快车道 |
| **`handoff/HANDOFF-20261211-v1.9.2.md`** | 上一份交接（v1.9.2）：两个大文件拆开（路由 3524→43 行编排 + 11 域、设置页 5029→8 行壳 + 16 文件）/ 残渣连续计数 / `wait` 实测；新增 2 套 68 项，全量 136 套 4525 项；schema 不变 v14 |
| **`changelogs/CHANGELOG-v1.9.2.md`** | v1.9.2 逐项说明（3 批 / 拆分边界与偏差 / 6 条新边界 / 升级提示） |
| **`handoff/HANDOFF-20261210-v1.9.1.md`** | 上一轮交接（v1.9.1）：口令口有闸 / 解锁不卡站 / 搜索超时不丢命中 / 成员名单不再被截；新增 1 套 15 项，全量 134 套 4446 项；schema 不变 v14 |
| **`changelogs/CHANGELOG-v1.9.1.md`** | v1.9.1 逐项说明（4 批 8 件 / 病灶与断言 / 卫生三件只取证未删 / 升级提示） |
| **`plans/20261210/PLAN-20261210-v1.9.1.md`** | v1.9.1 施工单（**v3 定稿 + 已实施**）：口令闸与异步 scrypt / grep 回传与并发 / 骨架段 members / 卫生三件 |
| **`reviews/20261210/REVIEW-20261210-v1.9.1.md`** | v1.9.1 评审采纳表（小白 / 猫猫 / 小嘎，3 轮 + 六月补问 1 轮；11 条采纳；3/3「能」定稿） |
| **`plans/20261211/PLAN-20261211-remaining-roadmap.md`** | ★ 剩余工作总方案与排期（**v3 定稿**）：41 条全量盘点（A 结构卫生 / B 设计线 / C 插空池 / D 等条件）+ v1.9.2 三批详细方案（病灶·改法·断言）+ 7 条设计线 + R1~R8 排期（顺序·出口·可砍线）+ 7 条待拍板 |
| **`handoff/HANDOFF-20261210-v1.9.0.md`** | 上一轮交接（v1.9.0）：账要对 / 性能别卡 / 静默降级收掉（11 条）—— 门控放行记账 / 多跳逐跳定档 / pickLines 线性 / glob 线性 / sharedUsage 防环 / blob 白名单 / FTS 逐词转义 / chatLayout 水合 / 草稿首挂载 / GBK 预览；新增 3 套 53 项；schema 不变 v14 |
| **`changelogs/CHANGELOG-v1.9.0.md`** | v1.9.0 逐项说明（11 条病灶 / 改法 / 断言 / 账本口径分界 / 升级提示） |
| **`plans/20261210/PLAN-20261210-v1.9.0.md`** | v1.9.0 施工单（**v3 定稿 + 已实施**）：钱 / 性能 / 静默降级三批 11 件，含排期、可砍线、7 条拍板项与实施记录 |
| **`plans/20261210/PLAN-20261210-v1.9.1.md`** | v1.9.1 施工单（**v3 定稿**）：口令闸与异步 scrypt / grep 回传与并发 / 骨架段 members / 卫生三件 |
| **`reviews/20261210/REVIEW-20261210-v1.9.1.md`** | v1.9.1 评审采纳表（小白 / 猫猫 / 小嘎，3 轮 + 六月补问 1 轮；11 条采纳；3/3「能」定稿） |
| **`reviews/20261210/REVIEW-20261210-v1.9.0.md`** | v1.9.0 评审采纳表（小克 / 小嘎 / 猫猫，3 轮；19 条采纳 / 1 不收；小克第 2/3 轮 relay 400 未答） |
| **`handoff/HANDOFF-20261210-v1.8.1.md`** | 上一轮交接（v1.8.1）：猫猫版审查的 8 条修复 —— `?before=0` 不再读入群前历史 / 占位不进 L1·摘要·反思 / LAN 轮换 / `.js` 打开闸 / mention+权重 / 改口令事务 / 子轮收尾 / 回收站+发布区；新增 43 项。schema 不变 v14 |
| **`plans/20261209/PLAN-20261209-v1.8.1.md`** | v1.8.1 的施工单（v5.1 定稿，5 轮评审 3/3「能」；8 条病灶 + 改法 + 断言） |
| **`reviews/20261209/REVIEW-20261209-v1.8.1-review-fixes.md`** | 这轮评审的采纳表（小克 / 小嘎 / 猫猫，5 轮，17 收 / 2 半收 / 2 不收） |
| **`changelogs/CHANGELOG-v1.8.1.md`** | v1.8.1 逐项说明（8 条病灶 / 改法 / 断言 / mention 行为变化 / 升级提示） |
| **`handoff/HANDOFF-20261208-v1.8.0.md`** | 上一轮交接（v1.8.0）：外部身份当自动化用 —— 读路径分出「已定稿 / 还在写」（`status` + `cursorCap`）、新增 `wait` / `agents` / `me.files`；插件 1.2.0。schema 不变 v14 |
| **`handoff/HANDOFF-20261208-v1.7.5.md`** | 上一轮交接（v1.7.5）：外部 agent 能改名 / 改 handle / 删除，「外部」页签补上入口；删除连带撤销钥匙。schema 不变 v14 |
| **`handoff/HANDOFF-20261208-v1.7.4.md`** | 上上轮交接（v1.7.4）：残渣兜底 / 门控说话人 / 群聊机制两句 + 骨架段硬顶 1280 / 外部建群 0 = 不限（单日硬顶 200）；**并入未发版的 v1.7.3**。schema 不变 v14 |
| `design/20261208/DESIGN-20261208-ext-automation-draft.md` | v1.8.0 的设计稿（**v5 定稿**，4 轮评审 3/3「能」；含 wait 状态机 v4 与 6 条边界） |
| `reviews/20261208/REVIEW-20261208-ext-automation.md` | 这轮评审的采纳表（小克 / 小嘎 / 猫猫，4 轮，21 收 / 2 半收） |
| `changelogs/CHANGELOG-v1.8.0.md` | v1.8.0 逐项说明（五条病灶 / 五处 readCap / wait 状态机 / 三道闸 / 升级提示） |
| `changelogs/CHANGELOG-v1.7.5.md` | v1.7.5 逐项说明（三条入口 / 为什么是界面缺 / 54 项验收） |
| `changelogs/CHANGELOG-v1.7.4.md` | v1.7.4 逐项说明（四条病灶 / 并版说明 / 新增 23+13 项与两套扩项 / 升级提示） |
| `plans/20261208/PLAN-20261208-v1.7.4.md` | 这轮的施工单（v3 定稿，2 轮评审，含切点规则与验收计划） |
| `reviews/20261208/REVIEW-20261208-v1.7.4.md` | 这轮评审的采纳表（猫猫 / 小嘎，2 轮；另含「0 = 不限」那次追加提问与两人意见） |
| `handoff/HANDOFF-20261207-v1.7.2.md` | 上一轮交接（v1.7.2）：外部 agent 的发言在内部 agent 上下文里换成 `【名字·外部】`、「## 现在」块也带前缀；可抄地址过滤 TUN/APIPA 段。schema 不变 |
| `changelogs/CHANGELOG-v1.7.2.md` | v1.7.2 逐项说明（三条病灶 / 两处前缀 / 40 项与 28 项验收 / 变异三条 / 猫猫复述验证） |
| `handoff/HANDOFF-20261207-v1.7.1.md` | 上一轮交接（v1.7.1）：外部改规则不再「假装成功」——`inherit` 群上 `PUT /rules` → 400 `EXT_RULES_INHERITED`，`GET /api/ext/chats` 透出 `rulesMode`；配套插件 1.1.2 |
| `changelogs/CHANGELOG-v1.7.1.md` | v1.7.1 逐项说明（病灶 / 闸的位置与顺序 / 36 项验收 / 变异两条） |
| `handoff/HANDOFF-20261206-v1.7.0.md` | 上一轮交接（v1.7.0）：外部结构口第二刀（加成员 / 退自己 / 改规则 + `chats.created_by`，schema v14） |
| `changelogs/CHANGELOG-v1.7.0.md` | v1.7.0 逐项说明（三个新口 + 门禁合并 404 + 归属字段 + 变异自查） |
| `handoff/HANDOFF-20261206-v1.6.0.md` | 上一轮交接（v1.6.0）：分档计价（schema v13，`model_price_tiers` + 账本 `tier_min_tokens` + 设置页分档块） |
| `changelogs/CHANGELOG-v1.6.0.md` | v1.6.0 逐项说明（表 / `priceOf` 入参 / 快照 / 设置页 / 变异自查） |
| `handoff/HANDOFF-20261206-v1.5.1.md` | 上一轮交接（v1.5.1）：外部钥匙 409 闸门 / 界面接住 409 / 钥匙列表默认只显示活的 / `me` 自报结构口 / `scripts/podchat-ext-key.mjs` |
| `changelogs/CHANGELOG-v1.5.1.md` | v1.5.1 逐项说明（钥匙三件 + 取钥匙脚本 + 验收与变异自查） |
| `plans/20261206/PLAN-20261206-v1.5.1-v1.6.md` | v1.5.1 + v1.6（分档计价）两批的稿子与逐条断言（4 轮评审后 v2.2） |
| `reviews/20261206/REVIEW-20261206-v1.5.1-v1.6.md` | 上面那份稿子的四轮评审 + 采纳表（收 25 条、驳回 2 条） |
| `handoff/HANDOFF-20261206-v1.5.0.md` | 上一轮交接（v1.5.0）：外部 agent 自助建群（`POST /api/ext/chats`，默认关、写审计）/ 后台三个调用的 temperature 可整体不发 / 锁定那轮的原因钉成断言 / `MAX_AGE_MS` 进不变量 |
| `changelogs/CHANGELOG-v1.5.0.md` | v1.5.0 逐项说明（建群口 + 三个小修 + 验收与变异自查） |
| `handoff/HANDOFF-20261205-v1.4.0.md` | 上一轮交接（v1.4.0）：温度「不发送」选项 / 文件索引膨胀两层根因 + 回收 54 MB / 额外只读区大小写误判 / 前端 `max_tokens` 兜底 |
| `changelogs/CHANGELOG-v1.4.0.md` | v1.4.0 逐项说明（四件 + 两条测试修复） |
| `handoff/HANDOFF-20261204-v1.3.0.md` | 上一轮交接（v1.3.0）：`list_stickers` 条目终于到模型 / 外部 agent 唤醒（`podchat_say` 加 `trigger`）/ 空回复可诊断（`body.raw_tail`）/ 列表瘦身 82% |
| `changelogs/CHANGELOG-v1.3.0.md` | v1.3.0 逐项说明（四件 + 一顺手） |
| `handoff/HANDOFF-20261203-v1.2.1.md` | 上一轮交接（v1.2.1）：修 `list_stickers` 看不见清单外 / 静态清单固定 30 张；含「验收要问『接错数据源哪条会红』」与「按行号覆盖写坏文件」两课 |
| `changelogs/CHANGELOG-v1.2.1.md` | v1.2.1 逐项说明（含小嘎原始反馈 + 这个 bug 为什么溜过验收 + 写坏 filetools.ts 的事故记录） |
| `changelogs/CHANGELOG-v1.2.0.md` | v1.2.0 逐项说明（含两条「交接根因写错」的实测反证 + 这版没验过的三件事） |
| `design/20261203/DESIGN-20261203-v1.2.md` | v1.2 设计稿（v7 定稿）：4 件事，5 轮评审后的修订与变更记录 |
| `reviews/20261203/REVIEW-20261203-v1.2.md` | v1.2 五轮评审：六问 3/3 一致 → 四次「不能」全修，含两个设计洞（记忆隔离 / 无字跳归属） |
| `changelogs/CHANGELOG-v1.1.0.md` | v1.1.0 逐项说明（做法 + 边界 + 升级提示） |
| `design/20261203/DESIGN-20261203-v1.1-draft.md` | v1.1 设计稿（定稿）：五件事拆三批，含三轮评审后的修订与变更记录 |
| `reviews/20261203/REVIEW-20261203-v1.1-round1.md` | v1.1 第 1 轮评审（28 条意见，收 24） |
| `reviews/20261203/REVIEW-20261203-v1.1-round2.md` | v1.1 第 2 轮评审（三人全答「不能」，8 条阻塞项 + ULID 碰撞实测数据） |
| `reviews/20261203/REVIEW-20261203-v1.1-round3.md` | v1.1 第 3 轮评审（定稿轮：前后缀写反 / 漏末跳 / 整表保存偷改，全修） |
| `research/TOOL-FEEDBACK-20261203.md` | agent 对工具的反馈汇总（82 条逐字引用 + 20 条老大要求 + 13 条改进清单） |
| `reports/BATCH1-20261203-v1.1.md` | 批 1 验收：手机端滚动条（CSS 覆盖从未生效的实测证据）+ 外部审计接线 |
| `reports/BATCH2-20261203-v1.1.md` | 批 2 验收：思考保留 / 发言间隔（UTF-16 单位）/ 六条工具缺陷 |
| `reports/BATCH3-20261203-v1.1.md` | 批 3 验收：连聊 N 轮 / 外部辅助管理（两级开关矩阵） |
| `reports/2026-12-03-会话纪要-联调与性能.md` | 12-03 晚联调纪要：搬迁与换盘测速 / 5 个真 bug 的取证 / 6 条待拍板 / 诚实标注没查的 |
| `plans/20261203/KICKOFF-20261203-v1.1.md` | v1.1 开工前报告（改什么 / 不动什么 / 风险 / 5 条待拍板） |
| `handoff/HANDOFF-20261202-v1.0.0.md` | v1.0.0 那轮：外部 agent 通道 / 活跃轮注册表 / 成本按触发方 / 设置页「外部」页签；打包 v1.0.0 已发 |
| `handoff/HANDOFF-20261202-v0.25.0.md` | 上一轮（v0.25.0）：反馈五件 / 群规则 / 摘要 / 预设表情 / 手机会话段抽屉 |
| `changelogs/CHANGELOG-v1.0.1.md` | 这一版的逐项更新说明（v1.0.1） |
| `changelogs/CHANGELOG-v1.0.0.md` | v1.0.0 的逐项更新说明 |
| `reference/TOOL-PROMPTS.md` | ★ **agent 工具描述全文**（19 个工具的 `description` + 参数说明，由代码导出，不是手抄） |
| `reference/EXTERNAL-API.md` | 外部 agent 通道接口速查（认证 / 读 / 写 / read 游标 / 错误码 / 示例） |
| `changelogs/CHANGELOG-v0.25.0.md` | v0.25.0 的逐项更新说明 |
| `handoff/HANDOFF-20261129-v0.23.0.md` | 上一轮交接（v0.22.2 → v0.23.0）：表情插进输入框 / 常驻按 uses / 分组学 B 站 / 打包发布 |
| `handoff/HANDOFF-20261129-v0.22.1.md` | 上一轮（v0.22.0 + v0.22.1）：表情三件（内联出图 / 手动排序 / 别名编辑） |
| `handoff/HANDOFF-20261129-v0.21.21.md` | 再上一轮（v0.21.18~.21）：小嘎全库审查 68 条落地 |
| `handoff/HANDOFF-20261128-v0.21.16.md` | v0.21.16 + v0.21.17：往指定会话段发消息 + 中途说的话不被抹掉 |
| `handoff/HANDOFF-20261127-晚-v0.21.15.md` | v0.21.14 + v0.21.15：识图上下文「两套口径」+ `view_image` 重看 |
| `handoff/`（其余） | 更早的每轮交接，见 `handoff/README.md` 索引 |
| **`reference/ENVIRONMENT.md`** | 目录速查 + 环境事实（端口 / 口令 / vault 自动锁 / Node / 构建 / schema / 设计版本 / 界面开关）。2026-11-29 从 HANDOFF 拆出 |
| `DESIGN.md` | **设计入口**（v0.14.6）：状态 + 版本沿革表 + **§→文件的章节地图**；正文在 `design/spec/` 的 9 篇里 |
| `KNOWN-ISSUES.md` | 已知缺陷 / 能力边界 / 部署前须知 |
| `reference/FIX-LIST-20261125.md` | **考古记录**（2026-11-25 那轮，v0.21.9 基线）：26 节，P0~P3 每条带源码行号、成因、改法、能红的断言；**只当历史证据，别照着改现在的代码** |
| **`reference/SUITES.md`** | ★ **验收套件清单（生成物）**：逐套项数；由 `accept-count --write` 生成，**别手改**；与账本不一致会红 |
| `reference/MANUAL-CHECK-20261126.md` | 交互层人工手测清单（v0.21.13 起 39 条，不占自动计数） |
| `reference/SOURCE-SNIPPETS-*.md` | 评审用的源码摘录（三份：11-26 / 11-27 / 11-27-vision）；**行号是当时的**，只作评审证据 |
| **`plans/20261128/PLAN-20261128-中途说的话被抹掉-修复方案.md`** | ★ **已落地（v0.21.17）**：`spoken` 累加 + `[pass]` 判据 + 断流出口 + 两处口径 |
| `reviews/20261128/REVIEW-20261128-修复方案-三人意见.md` | ★ 三人独立抓到我方案里 `[pass]` 判据写反（改动新引入的回归）+ 我驳回的「续写按钮」那条 |
| **`plans/20261128/PLAN-20261128-往指定会话段发消息-施工单-v2.md`** | ★ **已落地（v0.21.16）**：乙B 施工单，三人第 2 轮 20 条意见已并；含回执顺序、`StickerPicker` 绕路两条硬约束 |
| `design/superseded/PLAN-20261128-往指定会话段发消息-施工单-v1.md` | 施工单初稿（v2 已取代，留作对照） |
| `reviews/20261128/REVIEW-20261128-施工单-第2轮.md` | ★ 第 2 轮：小克抓到 `StickerPicker` 真洞 + 千问的 `system_note`（结论对、机制说错一半）+ 我自曝的 kind 漏排 |
| **`plans/20261127/PLAN-20261127-往指定会话段发消息-v2.md`** | 方案定稿（乙方案）：含「锚点本来就按段取」的证明 + 四条硬约束 + 状态机 |
| `design/20261127/BUG-20261127-取消归档后消息仍落新会话.md` | 缺陷查明（不改代码）：取消归档只改 `status`，`started_at` 不动 → 消息仍落最新段；附甲乙丙三方案与现场复现 |
| `reviews/20261127/REVIEW-20261127-往指定会话段发消息-三人审议.md` | ★ 第 1 轮：千问/猫猫/小克一致选乙B + 20 条采纳表（2 条我驳回） |
| `plans/20261127/PLAN-20261127-图片上下文与重看-v3.md` | v0.21.14 已落地：识图上下文「两套口径」+ 按需重看 `view_image`（v1/v2 在 `design/superseded/` 留作证据链） |
| `reviews/20261127/REVIEW-20261127-识图上下文与重看.md` | ★ v0.21.14/15 两轮评审 + 猫猫补问：三人一致「候选以 picked 为准」错、要给差集 |
| `reviews/20261127/REVIEW-20261127-施工单AB-第1轮.md` | ★ v0.21.13 两轮评审：三个人的独有价值 + 我顶了多数意见的两处（A2 生成物 / A1 非法版本值）+ 小克的不做 `SUITES.md` 反对 |
| `reviews/20261125/REVIEW-20261125-gemini-缺陷核实.md` | 吉米奈三轮复审（她挑出 6 个真 bug，推翻我 2 个判断） |
| `reviews/20261125/REVIEW-20261125-工具预算硬上限-三人意见.md` | 千问/吉米奈/小克对「硬上限调多高」的意见 + 我的核实与驳回 |
| `HANDOFF.md` | 现状总览（功能描述到 v0.21.9；**版本号几处已修正**，仍是最全的一份现状） |
| `../README.md` | 三步启动 + 能用的功能 |
| `../todo/TODO.md` | 下一轮待办（总索引） |

## 路径变更说明（v0.14.3 / v0.14.6 / 2026-12-02）

- **2026-11-22**：先把原来 36 个文件平铺在 `docs/` 下改成按上表分文件夹；
  再把根目录的 `DESIGN.md` / `KNOWN-ISSUES.md` 移进 `docs/`。
  仓库里的引用已全量替换，`accept-count.mjs` / `check-promises.mjs` 的硬编码路径也跟着改了。
- **2026-12-02 目录整理**：
  - `docs/archive/` 9 份**拍平**进 **`docs/design/`** 根目录（`DESIGN-v*-backup.md`），`archive` 子层已删——里面全是 DESIGN 血统，跟着设计走；
  - 被取代的 PLAN 旧版本（置顶与菜单 draft/v2–v7、图片上下文 v1/v2、提词接线 v1、会话段 v1、施工单 v1、A/B v1）
    收进 **`docs/design/superseded/`**，`design/` 根目录只留定稿版；目录说明见 `design/README.md`；
  - `plans/`、`release/`、`PROCESS.md` 补进本表（以前地图里漏了）；
  - **新稿约定**：新的施工单/方案一律写 `docs/plans/`；v0.21 那批定稿施工单留在 `design/`（引用太多，不搬）。

旧根路径不再存在，如果哪个外部笔记还指着旧路径，按本表换一下。
