# PodChat 版本史（内部）

> 按版本倒序，只写**每一版做了什么**（怎么做的、为什么这么做见各自的 `docs/changelogs/` 与设计稿）。
> 当前版本 **v1.22.9**，schema **v16**。逐套验收项数见 [`reference/SUITES.md`](./reference/SUITES.md)。
> ★ **这份是内部的**（含评审、断言、根因这类视角），**不进便携包**。
>   便携包带的是 [`UPDATE-NOTES.md`](./UPDATE-NOTES.md) —— 那份只说多了什么功能、修了什么。
> by 知鱼 · 2027-01-02（沿用知理整理版）

## v1.22.9 · 2027-01-02

动态 GIF 分片 4×3 雪碧图自适应抽帧理解（`#3b`，by 知鱼；承接 `REVIEW-20261231-ux-polish-and-settings.md` 排期定案，经群 `v1.22.9 方案评审：动态 GIF 抽帧理解（#3b）` `01MBACNFP3APNKFJTZC4KECY4P` 小嘎 / 小白 / 小咪 / 知鱼 两阶段 7 轮评审——v1→v5 安全与预算底座 5 轮 3/3「能」+ 新会话段 `01MBAQMCT2EJFHBYRBR50XZJ5V` v6→v7 分片雪碧图架构升级 2 轮 3/3「能」、0 阻塞，附现场 4×4 零序号拼帧图多模型眼力实测 3/3 满分，定稿 `PLAN-20270102-gif-keyframes-v1229.md` v7 591 行与 `REVIEW-20270102-v1229-gif-keyframes.md`；0 DB schema 变更维持 **`v16`**、0 后端新增路由、0 新增 npm 依赖、0 新增设置页组件声明维持 66 项，仅 `vision.config` 新增 1 字段 `gifMaxFrames` 并同步 `docs/reference/CONFIG.md`）：① 前端新建 `apps/web/src/lib/gifExtract.ts` 并联动 `videoExtract.ts` / `api.ts` / `store.ts` / `VisionTab.tsx` / `Composer.tsx`——WebCodecs `ImageDecoder` + 统一 `ArrayBuffer` 读取，超 120 帧均匀预采样，两遍极轻解码（第一遍 `16×16` 灰度 MAD 阈值 `0.015` 贪心去重 + 有效变化帧/变化弧长自适应定页 + `[prevIdx+1, E-K+m]` 弧长均匀采样与最小下标 tie-break；第二遍按紧凑网格 `1×2..3×4`、单格限高 360px / 限宽 640px / 不放大且多页末张同样收紧合成 `2px` `#E5E7EB` 分割线 + `#FFFFFF` 白底 0 水印雪碧图），`1 MiB` 压缩阶梯（`1.0x@0.82 → 1.0x@0.65 → 0.75x@0.65`）+ 超 `2 MiB` 前端弃页护栏，`prepareGifKeyframes` 整体 15s `Promise.race` + `settled` 状态锁防编码挂起与迟到回写，静态/全重复/无 `ImageDecoder`/超时静默退普通单图，`VisionTab.tsx` 新增「动态 GIF 最大抽帧数」下拉（`12/24/36/48/60`，默认 `36`，保存即同步 `store.gifExtract`），保持 `#3a` 原动图播放与零气泡角标；② 后端 `VisionConfig` 新增 `gifMaxFrames`（默认 `36`，枚举 `12/24/36/48/60`）经 `/api/bootstrap` 下发，双端 `VideoKeyframe` 补 4 个向后兼容网格可选字段（`gridRows`/`gridCols`/`gridFrames`/`tsEndSec`，单条 GIF 最多 5 页，残缺/越界网格页整页判废剔除）；`POST /api/upload` 既有 `Querystring` 补可选 `chatId` 维护 `${chatId}::${blobHash}` 会话范围绑定 LRU（验 `repo.getChat(chatId)`、TTL 15 分钟、上限 2048），`POST /api/chats/:id/messages` 跨会话重放或未登记整批剥离退单图，外部通道 `ext.ts:735` 白名单锁死不收 `keyframes`；③ 抽取共用 `resolveGifKeyframes`（清洗→磁盘实读 MIME 与 2 MiB 硬顶→双预算抽疏→最终送模 `selected` 含网格元数据定 `visionCacheKey` `${blobHash}#gifkf:<16hex>`，退原图回退原 `blobHash` 与单飞键），三链路统一零水印单/多页拼图中文提示词（非漫画分镜、先左到右再上到下、忽略空白底色格、抽疏缺页提示、`totalGridFrames === 1` 切静态单帧预览、自定义 `cfg.prompt` 前置叠加），无 `keyframes` 单图补 20 MiB VLM 保护；全链路联合封口 `MAX_INLINE_IMAGE_PARTS = 32` 与 `64 MiB`（`InlinePlan.imageParts` → `videoinline.ts` 首发选帧前先扣自看 → `turn.ts:418,455` 仅 +3 行稳守 `<= 1500` 行红线 → `newViewImageState` + `downgradeInlineVideosToKeyframes` 同池扣减，`filetools.ts:905` 以不可枚举属性透传 `_gifKeyframes` 给 `tool-loop.ts` 零二次重选且不落库 `filePath`，兼容四家 Provider），`video.ts`/`videoinline.ts`/`gemini-files.ts` 禁 `image/gif` 走原生视频与 Files API 双保险；④ 新增 `scripts/accept-v1229-gif-keyframes.mjs`（37 项真断言并登记 `scripts/lib/suites.mjs`）。全量套件数 **174 套 / 5,475 项**（较 `v1.22.8` 净增 **+1 套 / +37 项**），专项与回归（`accept-v1229-gif-keyframes` 37/37、`accept-vision` 41/41、`accept-vision-modes`、`accept-vision-context`、`accept-video` 34/34、`accept-attachments` 33/33、`accept-route-split` 44/44、`accept-settings-split` 24/24、`accept-mobile-layout`、`accept-v1226-ux-fixes`、`accept-config-doc`、`accept-turn-split`、`npm run typecheck`、`npm run build`）全部通过，本机 `127.0.0.1:2333` 已重启至 `v1.22.9 / schema v16 / locked=false / pid=115124`（`gifExtract.maxFrames=36`）；真实浏览器样本 GIF 手测与便携包打包签名发布待本批收尾检查通过后推进。

## v1.22.8 · 2026-12-31

设置页按六月定版 9 页重分类（`#8`，含「插件」主从布局，by 知鱼；承接 `REVIEW-20261231-ux-polish-and-settings.md` 9 页定版与排期，经群 `v1.22.8 方案评审：设置页 9 页重分类与插件主从布局` `01MB5SZQ6XJQH03VJK6D3ZMQXV` 小嘎 / 小白 / 小咪 / 知鱼 3 轮评审 3/3 全员「能」、0 阻塞，定稿 `PLAN-20261231-settings-reorg-v1228.md` v3 与 `REVIEW-20261231-v1228-settings-reorg.md`，六月拍板按默认 `D1~D4` 全 A 开工；0 DB schema 变更维持 **`v16`**、0 后端 API 变更、0 新增 npm 依赖）：① 顶层设置页由 14 页收口为 **9 页**——个人与外观（`ProfileTab`+`UiTab`，保留各自独立保存路径）、会话与表情（二级：会话/表情）、群聊规则（原样保留 `v1.22.7`）、Agent 与记忆（Agent 档案 + 记忆三件套[`CoreLimitsCard` + 自 `DataTab`/`SecurityTab` 迁出的 `AutoSummaryCard`/`ReflectCard`] + 默认收起受控 `<CollapsibleSection id="agent-limits">` 折叠限额区，`AgentsTab.tsx` 460 行稳守 `<= 500` 行红线）、连接与网络（3 枚二级子 Tab：供应商与模型 / 外部通道 / 代理与局域网，同文件定义 `OutboundNetworkCard` 与迁自 `SecurityTab` 的 `LanSection`）、插件（主从布局）、数据（2 枚二级子 Tab：备份与审计[保留单段「立即摘要」] / 共享与挂载）、花费与预算（整页改名）、安全（仅留凭据库锁/空闲锁/改口令），严格保留 `initialTab?: Tab` 与 `useEffect([initialTab])` 兼容群聊顶栏直达群规则；② 新建零 React/DOM 依赖纯模块 `apps/web/src/lib/settingsPlugins.ts`（声明式注册表 `SETTINGS_PLUGINS`、分词中英别名搜索 `filterPlugins`、四路判别联合 `derivePluginStatus`[识图与视频 `mode='self'` 判绿点「模型直传」不误判警告，缺字段/未知 `mode` 兜底 `off`]、按 `PluginId` 单调 `reqSeq` 状态机 `createPluginStatusStore`/`beginPluginRequest`/`applyPluginResponse` 根治初始慢 GET 覆盖新保存）与 `PluginsTab.tsx`（`Promise.allSettled` 预加载、`store.locked` 监听、惰性首次挂载 + 隐藏保活、字面量 JSX 挂载、非嵌套按钮 `.pluginItemRow`+`.pluginRetryBtn` 显式错误重试、空搜索保住右侧编辑态、`<= 640px` 窄屏横向芯片条），4 个叶组件（剥离 `<ImageGenCard>`/`<VideoCard>` 后的 `VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab`）6 处保存点接极轻 `onSaved?: () => void`；③ `shared.tsx` 抽取共用 `SubTabItem`/`SubTabs` 供三处二级子 Tab 复用，页内二级子 Tab 与插件详情统一惰性首次挂载 + 隐藏保活（0 定时器/0 全局监听，切换 0 丢草稿），清理 `SecurityTab.tsx` 未使用的 `chatLayout` 死代码并同步全仓 7 处旧 Tab 路径中文引导文案（`App.tsx`×2、`StickerPicker.tsx`、`ChatList.tsx`、`RulesTab.tsx`、`ChatsTab.tsx`、`VisionTab.tsx`）；④ `scripts/fixtures/settings-decls.json` 精确更新 `56 → 66` 项，同步 5 套历史强耦合脚本（`accept-settings-split`、`accept-ui-tab`、`accept-external`、`accept-image-gen`、`accept-video` 去硬编码 56 改双向集合相等 + 唯一性校验），新增 `scripts/accept-v1228-settings-reorg.mjs`（50 项真断言并登记 `scripts/lib/suites.mjs`）。套件总数 **173 套 / 5,438 项**（较 `v1.22.7` 净增 **+1 套 / +50 项**），全量 173 套 / 5,438 项验收、`dist` 重启与便携包打包发布待本轮收尾最终落地后核销。

## v1.22.7 · 2026-12-31

群聊节奏包（`#5` + `#7` + `#6`）与 D5 工具卡快捷切换（by 知鱼；承接 `REVIEW-20261231-ux-polish-and-settings.md` 排期定案，经群 `01MB5H21Q1D2H4C83GZ4XAZ47M` 小嘎 / 小白 / 小咪 / 知鱼 5 轮评审 3/3 全员「能」，定稿 `PLAN-20261231-group-rhythm-v1227.md` v5 与 `REVIEW-20261231-v1227-group-rhythm.md`，六月拍板按默认 `D1~D5=A` 开工；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖）：① `#5` 群聊 `…` 菜单快捷改自主讨论轮数与并发防乱序底座（新建 `apps/web/src/lib/groupRules.ts` 纯模块，`ChatView.tsx`/`ChatView.module.css` 在 `.moreMenu` 增加 `pooled` 1..8 步进、`>=8` 禁 `+`、`11→10` 严格递减、`chain=0` 禁用说明、`mention` 置灰 + 「切为自动抽人」、`stopPropagation` 不关菜单及 D4 双载体 `.rhythmNotice` + 3.5s `.rhythmBanner` 中性轻提示；后端 `repo.ts`/`main.ts`/`chats.ts`/`dto.ts`/`system.ts` 落地持久化 `settings['runtime.rules_epoch']` + 内存单调 `rulesRev` 全序版本、`inherit→custom` 实时 `chatRules(cur)` 原子基底、剥离非激活刹车分支误带 `safe_mode*` 及 `/api/bootstrap` 顶层 `rulesEpoch`；前端 `store.ts` 接入全序版本守卫防同字段/跨字段/跨重启乱序及旧包盖群名）；② D5 `…` 菜单「工具卡（全站）：全部 / 仅失败」分段切换（群聊与私聊均提供，复用 `prefs.toolCards` / `savePrefs` 与「设置 → 界面」双向同步）；③ `#7` `RulesTab.tsx`（保持唯一顶层声明，零触碰 56 声明基线）与 `Settings.module.css` 落地 4 枚场景预设芯片、基础区 4 个人话控件（`mention` 态隐藏「每次抽几人」且保留跳过可编辑）、`CollapsibleSection` 默认收起的高级 3 组、`inherit` 只读生效规则镜像卡片及按 `(targetKey, draftGen)` 守卫的 `reconcileDirtyKeysWithGuard` 增量保存，`settings/index.tsx` + `App.tsx` + `ChatView.tsx` 联动实现 D2 顶栏「跟随全局」徽章直达当前群规则视图；④ `#6` `brakes.ts` 导出零副作用 `HARD_MAX_SUBROUNDS = 12` 与 `computeMaxSubRounds`，`orchestrator.ts → turn/types.ts → turn.ts → context.ts` 透传 `discussionProgress`（覆盖 `runSubRound`/`runForcedSpeaker`，跳过重试/续写/DM/单轮/预算降级），`formatDiscussionProgress` 仅在 `chat.kind === 'group' && max > 1` 拼入末尾 `role: 'user'` `tail`（常规轮「可能提前结束」、尾轮「本轮为最后一轮，请自然收口」、禁写「还剩几次发言」），100% 零破坏四家 Prompt Cache。全量套件总数 **172 套 / 5,388 项**（净增 **+1 套 / +18 项**：新增 `accept-v1227-group-rhythm.mjs` 18 项并已登记 `suites.mjs`），`npm run typecheck` / `npm run build` 全绿，本机 `127.0.0.1:2333` 已重打 `dist` 重启至 `v1.22.7 / schema v16`，待本轮便携包打包签名验收与 GitHub Release 发布（即将执行）。

## v1.22.6 · 2026-12-31

体验优化四项修复与未发版 Windows 桌面壳 PoC 0.1.0 托盘动态文案增量（by 知鱼；经群 `01MB5A0A9SBBYGT8TQ2HY8YF27` 小嘎 / 小白 / 小咪 / 知鱼 2 轮讨论，纪要 `REVIEW-20261231-ux-polish-and-settings.md`，六月 2026-12-31 14:12 拍板排期与 `#9` 方案 C 范围；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖）：① `#1` 生图候选模型 ID 下拉与刷新（`ImageGenCard.tsx`：选供应商后调用 `api.providerModels` + `<datalist id="podchat-imagegen-models">` + 刷新按钮，兼手填、防切商竞态覆盖与失败保留原值）；② `#3a` GIF / JPEG 发送候选缩略图 404 止血（`blobs.ts` `size === 'thumb'` 白名单补 `.jpeg`/`.gif`，待发区与气泡均用 `<img>` 播原动图）；③ `#4` 桌面顶栏 3 按钮改小图标（`ChatView.tsx` + `ChatView.module.css`：「新会话 / 设置 / 侧栏」改手写内联 SVG `+`/齿轮/右侧分栏，28×28 对齐 `···`，保留 `plainActions.label` 与 `railToggleText` 供窄屏菜单与无障碍断言）；④ `#9` Agent 发文件 / 生图 / 长回复兜底气泡掉到底部修复（方案 C，零 schema 变更：`types.ts` / `dto.ts` 新增 `body.parentMsgId` + `parentAttachSlot`，绝不复用 `replyTo`，`tool-loop.ts` / `turn.ts` / `imagegen.ts` 三处写入；新建 `apps/web/src/lib/messageOrder.ts` + `MessageList.tsx` / `toolcards.ts` 实现同段归位重排、长回复兜底贴父气泡、工具产物排 `ToolCallCard` 后、折叠工具卡不藏附件、跨午夜归入父日期桶、父删/截断孤儿兜底、排除子附件抢占 toolcard anchor；`exporter.ts` Markdown / HTML 导出复用 `orderMessagesForDisplay` 同序，JSONL 保持原 `seq`；不动 L1 上下文、分页与未读游标）；⑤ 未发版 Windows 桌面壳 PoC 0.1.0 增量（不占 Web 版号，`#2`：`state.rs` `toggle_menu_label` + `gui.rs` 后台线程异步 `set_text`，窗口可见显「隐藏 PodChat」并点击隐藏、隐藏/销毁显「显示 PodChat」并点击唤起，左键单击保持始终唤起，`accept-desktop-shell.mjs` 25/25 通过，已重编并同步根目录 `PodChat.exe`）。全量套件总数 **171 套 / 5,370 项**（净增 **+1 套 / +17 项**：新增 `accept-v1226-ux-fixes` 16 项、`accept-desktop-shell` 24→25 增 D25），`npm run typecheck` / `npm run build` 全绿，便携包与 GitHub Release 状态为待打包回填。

## v1.22.5 · 2026-12-31

L3 记忆提示词增强与红点未读全链路修复（by 知鱼；经群 `01MB41R362R3JCHZ18NVD7DBS8` 小咪 / 小嘎 / 小白 5 轮评审 + 1 次单独 `@GPT` 复核全员 3/3 明确答「能」，六月 2026-12-31 02:23 按默认拍板 `D1=B`、`D2~D6=A` 开工；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖）：① `core/context.ts`、`core/memory.ts`、`core/tools.ts` 与 `docs/reference/TOOL-PROMPTS.md` 联动更新——`memoryRules` 扩至 448 字，补齐主动对照已有 L3、防震荡与保留未变条目护栏、「以新为准（仅认用户原话与工具实测，未核实/【某人】说法不算）」冲突裁决并顺手修正/删旧、严禁复述已有系统提示词（人设/说话约束）与资料卡，`memory_policy.enabled === false` 时 `buildStatic` 同步跳过 `memoryRules` 与 `<memory_blocks>`（极端群聊最坏骨架 `1,215 / 1,280`、`skeletonDropped = 0`，21 基础工具 `2,233 < 2,600`），`searchSegment` 保留「只有不带括号的是原话」并补冲突提醒，`CORE_BLOCKS` 与 `memory_rethink`/`memory_replace` 描述同步更新；② 红点未读后端（`core/repo.ts`、`core/unread-events.ts`、`api/routes/chats.ts`、`core/turn-finalize.ts`、`core/imagegen.ts`、`core/turn/tool-loop.ts`、`core/turn.ts`、`api/ext.ts`）抽取唯一 `HUMAN_UNREAD_KINDS`（含 `video`）与 `UNREAD_DELIVERED_WHERE_SQL`（`CASE WHEN json_valid(body_json) THEN COALESCE(...) ELSE 0 END` 防 SQL 三值逻辑 `NULL` 误滤正常 `aborted` 半截正文及畸形 JSON 报错），彻底取消 `GET /messages` 隐式推游标并在同 tick 返回只读 `readSnapshotSeq`，`POST /read` 支持可选 `{ seq }` + 单调 `advanceCursor` + `humanReadCapSeq` 流式夹紧并返回真实 `{ ok: true, lastReadSeq, unread }`，全 6 类出口提交后统一 `emitUnread(chatId)` 推送 `{ t: 'unread', chatId, count }`（`POST /read` 收敛为仅发 `unread`，不再滥发 `chats_changed`）；③ 红点未读前端新增零 DOM 纯状态机 `apps/web/src/lib/unread.ts`（接入 `api.ts`、`store.ts`、`MessageList.tsx`、`ChatList.tsx`、`App.tsx`），落地 5 维 `isChatActivelyViewed`（含归档/旧段、非底部回翻、移动端退回列表、后台标签页）、自动标已读 100% 传 `{ seq }` 且发送前实时守卫（切走/隐藏 cancel 不补发）、数据层恒存服务端权威计数 + 渲染层 `visibleUnreadCount` 隐藏当前可见底部态、HTTP 回包仅更新 `ackedSeq`（防 HTTP/WS 乱序）、`loadUnreadGen` + `unreadEpoch` 防双快照倒序与旧快照覆写新 WS 以及 `visibilitychange` 切回前台补刷。验收基线 **170 套 / 5,353 项**全绿（净增 **+1 套 / +49 项**：新增 `accept-unread` 37 项、`accept-memory-rules` 53→62/+9、`accept-entryfix` 25→28/+3 并修复原 `/api/unread` 数组按字符串键索引假绿；同步 `accept-orphans`、`accept-interactions`、`accept-v1131-fixes`、`accept-summary` 与 `CONFIG.md`），本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过（`version=1.22.5`, `schema=16`, `locked=false`）。

## v1.22.4 · 2026-12-30

代理抖动缓解优化、`tool_result` 移出跨轮 L1 上下文与发送消息后自动回到底部（by 知鱼；经群 `01MB3NZVPYKXZBR9G1Z25EZFNE` 小咪 / 小白 / 小嘎 3 轮评审收敛至 `REVIEW-20261230-proxy-resilience.md`，六月 2026-12-30 23:02 拍板 D1 拉长为 `5s → 10s → 30s` 3 次 + 附带根治 `tool_result` 移出 L1、D2/D3/D4 按默认；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖）：① `core/outbound.ts` 导出 `TCP_KEEP_ALIVE_OPTS = { keepAlive: true, keepAliveInitialDelay: 15_000 }`，直连 `getDirectAgent`/`chainAgent` 经 `connect`、代理 `getProxyAgent` 经 `proxyTls` + 合并后的 `requestTls` 避开 `undici@8.14.1` 顶层 `connect` 覆写坑且不覆盖 `testHooks.proxyRequestTls`；② `core/outbound.ts` 与 `providers/types.ts` 落地请求级 CAS 代理池淘汰句柄（`WeakMap<UndiciResponse, ProxyPoolRetireFn>` 零侵入挂接响应 + `OutboundError`/`ProviderError` 只读不可枚举 `retireProxyPool` + `retireOutboundProxyForResponse`/`retireOutboundProxyForError` 双 helper），仅 `cur.agent === capturedAgent` 时优雅 `close()` 排空，绝不 `destroy()` 误杀并发流、绝不误杀新池、不清零 `proxyAgentStats`；③ `providers/types.ts`、`gemini.ts`、`openai.ts`、`anthropic.ts` 新增 `classifyStreamReadError(err, signal)` 沿 `cause` 链分 `'abort'`/`'timeout'`/`'transport'`/`'other'` 四类，独立 `hasTextOrReasoning`（不含工具块）+ 显式正常终态白名单（Gemini `STOP && toolIdx===0` / OpenAI `stop && toolAcc.size===0` / Anthropic 仅 `end_turn` 或 `stop_sequence` 且 `blocks.size===0`，严禁 `message_stop ||`）+ 无残帧守卫落地流尾 EOF 宽容，`UND_ERR_BODY_TIMEOUT` 映射 `TIMEOUT (retryable: false)`，`200 + text/html` 断连标 `retryable: false` 且不换池；④ `core/turn/tool-loop.ts` 与 `turn/types.ts` 落地 0 输出瞬断退避重试闭环，仅 `NETWORK`/`PROXY_CONNECT_FAILED`/`STREAM` 且显式 `err.retryable === true` 且严格 0 输出（`isHopZeroOutput` 含 `providerBlocks.length === 0`）按 `[5_000, 10_000, 30_000]`（`5s → 10s → 30s`）退避重试，单跳/整轮均封顶 `3` 次，支持 `AbortSignal` 零延迟打断，重试前一行 `err.retireProxyPool()` 换池并复位 `nextHopNoTools`/`hopIndex`/瞬态累加器（保留 `lastHopWasRecovered` 与 400/422 单调开关），多跳工具第 2 跳瞬断原地重跑绝不重跑第 1 跳工具；⑤ `core/repo.ts` `L1_QUERY_EXCLUDED_KINDS` 补入 `'tool_result'` 移出跨轮 L1 上下文根治工具留痕模仿并释放窗口（不影响本轮内存多跳原生 `role: 'tool'` 回灌）；⑥ 前端 `store.ts` 与 `MessageList.tsx` 新增 `scrollToBottomSeq`，仅在用户主动发送内容时恢复 `stickToBottom` 并滚到底部（上翻历史不乱拉）；方向 4（手动点击单跳重试 / 内存 `HopCheckpoint`）拆出观察后再评估。验收基线 **169 套 / 5,304 项**全绿（净增 **+23 项**：`accept-outbound` 27→31/+4、`accept-provider-gemini` 31→36/+5、`accept-provider-anthropic` 29→32/+3、`accept-openai` 22→25/+3 且 `suites.mjs` 改 `tsx: true`、`accept-tool-loop-guard` 24→31/+7 含真实 loopback `UND_ERR_BODY_TIMEOUT` 与 `200 + text/html` 断流反例、`accept-send-target` 69→70/+1；同步 `accept-message-time` 断言 `tool_result` 不进 L1 与 `accept-proxy` `#28` 校验 `>= 27`），本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验通过。

## v1.22.3 · 2026-12-30

彻底修复 Gemini 原生多模态工具 400、视频内联动态墙与 Vertex AI Files API 0ms 短路、前端抽帧透传与发图/发视频上限调优（by 知鱼；六月原话「流汗了，还有个问题就是感觉现在的很多设置项上限都太保守了，放不开手脚。你先看看是什么问题」/「看图也400」/「目前感觉最明显的上限就是发图发视频。我觉得做上限最主要考虑的是防止重复读导致浪费消耗，而不是成本问题。你修吧」/「你提的都没问题，我觉得问题是次数的上限比较紧。视频图片只保留一两轮，后面也不会进上下文，只用按需调用工具看，所以我觉得次数限制可以放得很松」，经小嘎 / 小白 / 小咪 1 轮评审拍板 `D1=A+自愈 / D2=160 MiB / D3=A / D4=B`；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖）：① `providers/types.ts` `ChatMessage` 新增当轮内存字段 `mediaParts`，`core/turn/tool-loop.ts` 与 `providers/gemini.ts` 让 Gemini 3+/4 的 `view_image` / `view_video` 走官方 `functionResponse.parts`（`inlineData`/`fileData`），严禁含 `functionResponse` 的 `user` turn 顶层混拼 `text`/`inlineData`/`fileData`（同步加固 `emptyNudges` 等循环内催答合并走 `system_notice`），旧版 1.x/2.x 与中转改名返回 `Unknown name "parts"` 400 时单次降级剥离 `parts` 并同步改写回执防模型编图，OpenAI/Anthropic 原协议零改动；② `core/videoinline.ts`、`core/video.ts`、`core/viewvideo.ts` 移除 3 处写死 20 MiB base64 硬墙改为编码前预判 `maxInlineVideoBase64Bytes(cfg)`（硬顶 `160 MiB` base64 防 OOM），`providers/gemini.ts` 新增 `geminiSupportsFilesApi(baseUrl)` 在 `gemini-files.ts` / `videoinline.ts` / `viewvideo.ts` 0ms 短路 Vertex AI 端点省去 6 秒盲等并给清晰降级提示，遇明确 413 / payload size 400 自动剥离 `video_inline` 退关键帧单次重发模型请求（不重跑工具）；③ `GET /api/bootstrap` 下发 `videoExtract`、`store.ts` 与 `VideoCard.tsx` 保存即同步、`Composer.tsx` 透传 `keyframeCount` / `keyframeMaxBytes` / `maxUploadBytes` 结束 6 帧死锁，`videoExtract.ts` 放开至 32 帧、边长 `1536/1024` 与按帧数动态总超时（15–60s）；④ 守住 `windowTurns=1` 与 `dedup` 防重复读前提下全面放宽上限——视频 `maxUploadBytes` `100→500 MiB`（去除 `files.ts` 100 MiB 独立硬编码）、`inlineMaxBytes` `20→100 MiB`、`inlineVideosPerTurn` `2→20`、`windowTurns` `0..2→0..5`、`keyframeCount` `12→32`、`keyframeMaxBytes` `512 KiB→2 MiB`、`maxPerTurn` `4→30`、`maxTokens` `2048→8192`、`timeoutMs` `300→600s`；人类发图/共享区/生图 `MAX_IMAGE_BYTES` `5→25 MiB`（头像与外部 Agent 发图维持独立 `5 MiB` 防刷盘）、`MAX_INLINE_IMAGE_BYTES` `4→20 MiB`、图+帧共享墙 `MAX_INLINE_TOTAL_BYTES` `12→64 MiB`、`vision.inlinePerTurn` `8→50`、`vision.maxPerTurn` `20→50`、`MAX_DEGRADED_DESCRIBE_PER_TURN` `9→30`、`vision.windowTurns` `0..2→0..5`、`vision.maxTokens` 补前端控件与 `8192` 上限、`vision.timeoutMs` `120→300s`、单条附件数 `MAX_ATTACH` `6→20`。验收基线 **169 套 / 5,281 项**全绿（净增 +20 项：`accept-provider-gemini` 24→31/+7、`accept-video` 28→34/+6、`accept-vision-modes` 57→62/+5、`accept-attach` 30→32/+2；`accept-config-doc` 10/10、`accept-ext-image` 18/18、`accept-v1131-fixes` 16/16、`accept-shared` 49/49 全绿），`typecheck` 0 错、`build` + `dist/server.js` 重启冒烟通过（`version=1.22.3`, `schema=16`）；本地干净测试群（`01MB3KS83M35GQ5N40ZB9JZFKM`）实测真实 Vertex AI（`@gemini` 猫猫 / `gemini-4-neon`）验证 `view_image` 零 400 准确读出滑窗外原图红色报错文案、400 状态码、时间戳 `20:41:01`、`调用了 2 次工具 · view_image` 与模型名，`view_video` 20.0156 MiB 视频 0ms 短路 Vertex AI Files API 退回关键帧零 400 且准确识别画面细节。

## v1.22.2 · 2026-12-30

快车道根治多模型正文开头仿冒历史时间戳与双时间戳传染（by 知鱼；排查 Kimi / GLM / Claude 三家模型均在回复开头模仿 `[YYYY-MM-DD HH:MM:SS → YYYY-MM-DD HH:MM:SS]` 等多种时间变体后，六月原话「不止小咪有这个问题，你看看怎么优化处理一下。小改动直接动手就行了」，实施三层防线 5 文件优化；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具基线 21 / `core/turn.ts` 1,295 行均不变）：`apps/server/src/core/residue.ts`（+203 行）保留 `createStreamResidueGuard` 与 `stripToolResidue` 不变，新增并导出 `stripLeadingPromptTimestamp`（精准剥离正文开头仿冒时间戳，覆盖单时间、带秒范围、右半省略日期、省略秒、ASCII `->`、单/双换行与多层套娃，不误伤正文中间时间与 `[表情]`/`[pass]`/`[1]`/`[2026年]`）与 O(1) 流式前置过滤器 `createLeadingTimestampFilter`（单段 64 字上限、普通正文首字 0 延迟直通、任意切片粒度与终态逐字符等价）；`apps/server/src/core/context.ts`（+7/-2 行）在 `PROMPT_TIME_LEGEND` 保留原测试子串并在末尾追加「这些时间戳由系统自动标注，回复正文不要自行输出。」，`formatPromptMessage` 对 `agent` 历史消息正文先剥前置假时间戳（不动 `user` 消息与 DB 存量），斩断旧污染消息形成 `[真时间] [假时间]` 双时间戳套娃继续传染全群；`apps/server/src/core/turn/stream-hop.ts`（+18 行）与 `apps/server/src/core/turn.ts`（+6/-5 行，维持 1,295 行）接入 `createLeadingTimestampFilter` 流式零闪现过滤与流结束 flush，并在 `text-protocol` 解析前每跳对 `acc.text` 清洗（确保流式 delta、`spoken`、`spoken_breaks` 偏移与落库正文四处逐字一致），`turn.ts` 终态落库前再做幂等兜底；`scripts/accept-message-time.mjs`（+235 行，18 → **23 项**，+5 项 `#19~#23`）覆盖全变体与放行边界、流式跨切片逐字等价与 0 延迟直通、图例与历史防双时间戳套娃、以及单/多跳 `runTurn` 端到端流式零闪现与 `spoken_breaks` 偏移对齐。预期全量基线 **168/168 套 / 5,237/5,237 项**，`typecheck` 0 错、`build` 通过，本机线上 `http://127.0.0.1:2333` 已重启并跨命令复验常驻 `v1.22.2 / schema v16 / pid=77316 / locked=false`。

## v1.22.1 · 2026-12-30

快车道修复「刹车 1：`no_new_info`」首子轮跨轮误杀与自动接力外层循环未终止（by 知鱼；排查 `v1.20.3` 评审群 18:01:34 小白/小嘎被 `（本轮提前收束：no_new_info）` 误跳过事故后，六月原话「a快修吧」拍板方案 A 快车道修复；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖，路由 164 / 全局设置键 53 / 设置声明 56 / 基础工具基线 21 均不变，仅改动 3 文件）：`apps/server/src/core/strategy.ts`（+15 行）保持 `trigramJaccard`/`trigrams` 语义与签名不变，新增并导出 `NO_NEW_INFO_MIN_CHARS = 40`、`NO_NEW_INFO_JACCARD_THRESHOLD = 0.6` 与 `isNoNewInfoRepeat(prevText, nextText)`（双方去空白后均 `>= 40` 字且 Jaccard `> 0.6` 才判复读，短表态如「同意」「A. 全改对 / B. 无异议 / C. 能」永不误触）；`apps/server/src/core/orchestrator.ts`（+42/-13 行）在 `runRound` 维护本轮内存表 `spokenTextsInRound`（按 `agent.id` 记录本轮已交付非空非 pass 正文，跨新消息自然清零），首子轮（`subRound === 1`）绝不触发 `no_new_info` 刹车且不连坐后续未发言成员，仅自动接力子轮（`subRound >= 2`）比对本轮已交付正文，命中后 `skipRemaining(idx + 1, 'no_new_info')`（保留 `placeholder: true` 与 `（本轮提前收束：no_new_info）`）并返回 `stopReason: 'no_new_info'`，外层 `runRound` 立即 `emit('turn_end', { reason: 'no_new_info' })` 并 `break` 彻底中止自动接力循环，移除 `orchestrator.ts` 不再使用的 `lastAgentMessage`/`trigramJaccard` import（`repo.ts` 保留 `lastAgentMessage` 导出）；`scripts/accept-brakes.mjs`（+181 行，24 → **36 项**，+12）新增第 ⑧ 节覆盖 40 字/0.6 边界、首子轮跨轮短/长文不误杀与不连坐、自动接力短表态放行及自动接力长段本轮复读收束占位 + 外层 `turn_end(reason:'no_new_info')` 一停到底。预期全量基线 **168/168 套 / 5,232/5,232 项**，`typecheck` 0 错、`build` 通过，本机线上 `http://127.0.0.1:2333` 已重启并跨命令复验常驻 `v1.22.1 / schema v16 / pid=115364 / locked=false`。

## v1.22.0 · 2026-12-29

视频理解二期（批 3 + 批 4 全量收官，by 知鱼；承接 `v1.21.0` 拍板 `1A / 2A / 3A / 4A / 5B` 与定稿设计 `DESIGN-20261229-video-understanding-draft.md`，六月原话「先照基线检查一遍然后直接起手干二期吧」；0 DB schema 变更维持 **`v16`**、0 新增 npm 依赖，路由 `163 → 164`（+1），全局设置键维持 `53`，设置页 UI 声明 `55 → 56`（+1），基础工具基线维持 `21`）：扩展 `ContentPart` 支持 `video_inline` / `video_file_uri`，`GeminiNativeAdapter.capabilities.videoParts = true` 映射 `inlineData` / `fileData.fileUri`，OpenAI / Anthropic / Ollama 遇视频 part 安全降级占位文本（修复 `ollama.ts` 抛 `TypeError` 隐患），Mock 支持 `[视频:inline]` / `[视频:uri]` 回显，后台 VLM（`runDefaultVideoVlm`）同步支持 `strategy === 'native'` 与 403/404 自愈重传；新建 `providers/gemini-files.ts`（`ensureGeminiFileUri` 整段单飞去重 + `46h` 有效窗 + Resumable Start + 反 SSRF 同源/HTTPS 校验 + 流式 Upload Finalize + `PROCESSING → ACTIVE` 指数退避轮询 + OAuth 401 单次刷新 + `FAILED` 远端清理 + `invalidateGeminiFileUri` 403/404 自愈 + 全走 `outbound.ts` `purpose: 'video_upload'` 过 AST C1~C6），`routes/vision.ts` 新增 `POST /api/video/files/prune`（支持 `?all=1` 尽力远端 `DELETE` 容忍 404），同步 `routes-snapshot.json`（164 条）；抽离 `core/turn-finalize.ts` 将 `core/turn.ts` 从 `1,499` 行压至 `1,295` 行（净减 204 行，保留 `core/turn/` 3 文件目录结构），`core/videoinline.ts` 升级 `applyTurnVideo` 异步直传（`15 MiB` 切分 + `20 MiB` 内联墙 + 反注入头注 + `300 tok/s` 预留 + 403/404 单次自愈重试），新建 `core/viewvideo.ts` 独立导出 `VIDEO_TOOLS`（不污染 21 基础工具基线、不进残渣恢复白名单，仅 `mode !== 'off'` 且当前 chat 含视频时按需挂载，复用 `resolveMessageRef`、同轮 `msgId#videoIndex` 去重、共享 `12 MiB` 关键帧墙并写入 `turnMetaBody.video.reviewed[]`）；前端 `api.ts` 补齐 `getVideo`/`saveVideo`/`precheckVideo`/`clearVideoCache`/`pruneVideoFiles` 与 `isKnownVideoModel`，新建 `VideoCard.tsx` + `VideoCardBody.tsx` 挂载至 `VisionTab.tsx`（4 档切换 + 预检表 + VLM 模型/策略 + Vault 锁定提示 + 全护栏参数 + 缓存与远端文件统计/清理按钮），`AgentsTab.tsx` + `AgentModelTierCards.tsx` 主档/省电档补齐 `supports_video` 开关与已知 Gemini 视频模型徽标（不自动覆写用户勾选）。`scripts/accept-video.mjs` 从一期 16 项补齐至 **28/28 全绿**（更新 `A-05` 与 `F-02`，新增 `C-01~C-05`、`D-01`、`E-01~E-04`、`F-01`、`F-04`），全量回归 **168/168 套 / 5,220/5,220 项**全绿，`typecheck` 0 错、`build` 通过；本机线上 `http://127.0.0.1:2333` 已重启平滑升级至 `v1.22.0 / schema v16 / pid=115208 / locked=false`（`/api/video`、`/api/video/precheck` 13 个托管 agent、`POST /api/video/files/prune` 冒烟通过）；浏览器实机点验视频上传/播放/离线抽帧、`VideoCard` / `AgentsTab` 交互以及真实上游 Gemini 原生视频直传与 Files API 调用尚未实机手测。

## v1.21.0 · 2026-12-29

视频理解一期（拍板 `1A / 2A / 3A / 4A / 5B`，批 1 + 批 2，by 知鱼；DESIGN 定稿，小嘎 / 小克 / 小白 4 轮评审 3/3 全员「能」、阻塞项 0，六月原话「5b其他a开工吧」；Schema 由 `v15` 平滑升级至 **`v16`**、零新增 npm 依赖，路由 `158 → 163`（+5），全局设置键 `38 → 53`（+15 个 `video.config.*`），设置页 UI 声明维持 `55`、21 工具基线不变）：新建 `db/schema_v16.sql`（四列复合主键 `video_cache(blob_hash, provider_id, model_id, strategy)` + `video_provider_files`），`db/index.ts` `SCHEMA_VERSION = 16` 严格接在 `v15` 后迁移并幂等补列 `models.supports_video`（`dist/schema_v16.sql` 已打入构建产物），`core/cost.ts` / `core/modeltier.ts` / `api/routes/cost.ts` 透传 `supports_video` 且未传不覆写；`media/upload.ts` 实现显式魔数状态机 `feedVideoSniff`（MP4/MOV 含前置 `free/wide/skip` box 与靠后兼容品牌、WebM EBML DocType `webm`，拒收 HTML/PNG/matroska 返 `415`）、Windows 安全关句柄 `closeWriteStream` 先关再删 `.part` 与 `parseByteRange`，`routes/files.ts` 以独立封装子插件（`removeAllContentTypeParsers` + `'*'` 流 parser）实现 `POST /api/upload/video`（默认 `50 MiB` 绕过 `32 MiB` `bodyLimit`、超限 `413 + Connection: close` 限时排空、断连清 `.part` 零残留），`GET /api/blobs/:hash` 升级单段 Range `206 / 416` + `Accept-Ranges: bytes`（不伤 `?size=thumb` 与 `.html` 下载），`config.ts` `ensureDirs()` 清理超 1h 孤儿 `.part`；前后端 `attachments.ts` 同步扩充 `kind: 'video'` 与独立 `videoIdx`（3 参 `videoDescs` 向后兼容 2 参），`context.ts`/`exporter.ts`/`summarize.ts` 与 `MessageBubble.tsx` 同步适配（渲染 `<video controls preload="metadata" playsInline poster=...>` 与 `<VideoNotes>`），前端新建 `lib/videoExtract.ts`（零 `ffmpeg` 离屏 `<video>/<canvas>` 预抽关键帧 + WebP/JPEG `256 KiB` 降压 + `posterBlob` + 编解码不支持优雅降级）、`api.ts` XHR `uploadVideo` 实时进度与取消联动 `Composer.tsx`（含 `sendTarget.kind === 'blocked'` 拦截）；新建 `core/videomode.ts`（1A 13 行 / 1B 10 行双口径真值表）、`core/video.ts`（15 键 `video.config` 严格校验、`windowTurns: 0` 不被 `||` 吞、`video_cache` 四列隔离、纯异步并发队列 + `acquireDailyBudget({ kind: 'video_vlm' })` 原子预占 + `stickyDebt` + `VaultLockedError` 守卫 + `isChatBraked`/`isSessionDeleting` `AbortSignal` 中止 + `patchMessageBody` + WS `message_updated`）、`core/videoinline.ts`（与图片共享 `12 MiB` base64 墙单调抽疏覆盖首尾），`routes/vision.ts` 新增 `GET/PUT /api/video`、`GET /api/video/precheck`、`POST /api/video/cache/clear`，`turn.ts` 严格控行 `1,500` 守住红线。新增 `scripts/accept-video.mjs` **16 项全绿**（`A-01~A-05`、`B-01~B-05`、`D-02~D-05`、`F-02`、`F-03`），`accept-attachments.mjs` 扩至 33 项（+1），13 套历史套件与 `accept-proxy.mjs` 同步 `schema 16`，`accept-l3-memory-reorg.mjs` 放宽路由下限 `>= 158`，同步重生成 `CONFIG.md`（53 全局键，10/10）与 `SUITES.md`；全量并发回归 **168/168 套 / 5,208/5,208 项**全绿（615.8s，对账 0），`typecheck` 0 错、`build` 通过；本机线上 `http://127.0.0.1:2333` 升级前已留存 `backups/pre-v16-20261229/app.db` 冷备，重启平滑迁移至 `v1.21.0 / schema v16 / pid=114696 / locked=false`（`/api/video` 默认 `mode=off`、`maxUploadBytes=52428800`，`/api/video/precheck` 返回 13 个托管 agent）；二期（批 3 + 批 4：Gemini 原生直传 / Files API `46h` 单飞 / `view_video` / 设置页 UI / `accept-video` 补齐剩余 12 项）留待下一版。

## v1.20.3 · 2026-12-29

多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传（by 知鱼；PLAN v3 定稿，小白 `@GPT` / 小嘎 `@glm` / 小咪 `@kimi` 3 轮评审 3/3 全员「能」、阻塞项 0，D1–D6 均按默认 A 落地；零 DB schema 变更维持 v15、零新增 npm 依赖，路由 158 / 设置声明 55 / 工具基线 21 不变）：针对小咪（`kimi-k3.2-flash-eco` / `open-design`）第 2 跳出结论 + `memory_insert` 后第 3–24 跳失控复读并连调 24 次随机工具（26 跳、`tokens_in=769,459`、`tokens_out=7,812`、`157.4s`），新建纯函数模块 `core/loop-guard.ts`（正文归一化、同参工具签名、出站投影 `projectMessagesForHop`、4 个正交 400/422 分类器）；`turn/tool-loop.ts` 在工具执行前拦断紧邻重复正文（`>= 24` 字）+ 调工具（`repeat_spoken_with_tools`，零副作用）与连续 3 次同参调用（`repeat_identical_tool_calls`，无正文时走单次 `toolChoice:'none'` 收尾跳），终态无工具跳重复正文去重（`dedup_final_text`）并守住 `spoken_breaks` / `tools_after_segment` 与 `splitByBreaks` 对齐，`core/types.ts` / `turn/types.ts` / `turn.ts`（1,495 行 <= 1,500）透传 `body.loop_guard`；`providers/types.ts` `StreamRequest` 增 `toolChoice?: 'auto' | 'none' | 'omit'` 并完成 4 家精确映射（`openai` `none`/`omit`/`auto`、`anthropic` `{type:'none'}` 与 `thinking` 共存、`gemini` `mode='NONE'`、`ollama` 省略 `tools`），`tool-loop.ts` 用单跳瞬态标志 `nextHopNoTools` / `isForcedNoToolsHop` 消除粘滞并在降级重试期间保持入口防偷调硬闸，修补 `budgetNoticeSent` 在 `useNativeToolRole` 下缺失前跳正文上下文；`ChatMessage` 增内存可选字段 `reasoningContent`（不落库），`stream-hop.ts` 单跳 4,096 字 / `tool-loop.ts` 整轮 12,000 字上限（不受落库 `REASONING_KEEP_CHARS=2000` 截断），`ctx.messages` 只追加不改写原对象，400/422 降级经 `projectMessagesForHop` 浅拷贝过滤与双单调粘滞开关（单拒/同次双拒 1 次重试、分步双拒正反双序 2 次重试、耗尽抛错），上下文超长 400 禁降级、跨 Anthropic/Gemini/Ollama 零泄漏、`openai.ts:345` 零改动。新增 `scripts/accept-tool-loop-guard.mjs` **24 项**（`A(4)+B(4)+C(2)+D(7)+E(7)`）并登记 `suites.mjs`，同步重生成 `CONFIG.md`（10/10）与 `SUITES.md`；全量并发回归 **167/167 套 / 5191/5191 项**全绿（450.4s，对账 0），`typecheck` 0 错、`build` 通过；`dist` 已重启至 `v1.20.3 / schema v15 / locked=false`；真实上游推理模型活体收敛率待线上对话复测。

## v1.20.2 · 2026-12-29

L3 记忆分类重组、去重治理与可调字数上限（by 知鱼；DESIGN v2 定稿，小白/小嘎/小咪 2 轮前置讨论 + 2 轮正式评审 3/3「能」、阻塞项 0，六月拍板「按默认开」5 条默认项全采纳；零 DB schema 变更维持 v15、零新增 npm 依赖）：新建 `core/core-limits.ts`（默认 800/2500/1500、总顶 8,000 为配置预算与写入硬顶且降限超长存量完整注入为例外态、单块顶 4,000、`persona` 下限 1、`relation`/`rules` 支持设 `0` 禁用、`BEGIN IMMEDIATE` 单事务部分更新 + `version` / `409 VERSION_CONFLICT`、`normEol`）；`memory.ts` 将 `persona` 移出 `CORE_BLOCKS` 仅留 `relation`（关系沉淀）+ `rules`（纠偏守则）两块零迁移，彻底移除 `readCoreBlocks` 的 `.slice` 静默截断并补 `disabled`/`overLimit`/`description`，`rollbackCoreBlock` 合并禁用检查+正文+`revisions`+FTS 入单事务同步，`retrieve` 新增 `excludeTiers` 覆 FTS/LIKE/tags 三路，新增 `checkCoreDedupe`（trigram `>= 0.55` / `>= 6` 字）；`context.ts` 空块/禁用块不渲染、删去催写句、`memoryRules` 377 字含防重指引、群聊最坏骨架 1027/1280、`searchSegment` 传 `excludeTiers:['L3_core']`、`why.tiers.l3` 仅含 `relation`/`rules`；`tools.ts` 增动态 `buildMemoryTools` 与落盘后软去重提示（`userBio` 取 `readUserProfile().bio.trim()`），`turn.ts` 接入 `buildMemoryTools` 三态均守 21 工具且总字数 2154/2139/2075 < 2600，`turn/tool-loop.ts` 对 `memory_rethink` 广播 `memory_op` `layer:'L3'`；`routes/system.ts` 新增 `GET`/`PUT /api/memory/core-limits`（`routes-snapshot.json` 156 → 158）且 `/api/bootstrap` 透出 `coreLimits` & `coreLimitsVersion`，`routes/agents.ts` `core` 仅返 2 块、`PUT core/persona` 返 400、`PUT /api/agents/:id` 按 `normEol` 判未改人设放行其他字段；前端新建 `lib/corelimits.ts`，更新 `types.ts`/`api.ts`/`store.ts`（乐观版本号与 409 刷新），`shared.tsx` 删除 `PERSONA_LIMIT`，`LimitsCards.tsx` 新增 `CoreLimitsCard`，`AgentsTab`/`AgentProfileForm`/`MemoryBody`/`WhyPanel` 接入动态上限与去 `persona`；同步 `settings-decls.json`（仍 55 项）、`CONFIG.md`（10/10，全局设置 37→38 键）与 `TOOL-PROMPTS.md`。新增 `scripts/accept-l3-memory-reorg.mjs` **20 项**，同步 `accept-memory-rethink`/`accept-memory-rules`/`accept-p2a`/`accept-user-profile`/`accept-interactions` 及 `accept-config-doc`（10/10）/`accept-route-split`（44/44）/`accept-settings-split`（24/24）/`accept-ux-prompt`（36/36）/`accept-image-gen`（32/32）全绿；全量 **166 套 / 5167 项**全绿（473.3s），`typecheck` 0 错、`build` 通过、`accept-count` 0 漂移、`check-promises` 0 违规；`dist` 已重启至 `v1.20.2`（`pid=37216`，已解锁，`/api/bootstrap` 与 `/api/memory/core-limits` 实测返回 800/2500/1500、v=0、totalMax=8000、personaMin=1）；收尾断言通过后打包签名并发布 GitHub Release `v1.20.2`（只挂 zip）；未手测浏览器内 `CoreLimitsCard` 表单、超限标红与 `MemoryBody` / `WhyPanel` 展示。

## v1.20.1 · 2026-12-29

会话段交互精简、已归档段查看拦截与安全删除（by 知鱼；DESIGN v2 定稿，小白/小嘎/小咪 2 轮评审 3/3「能」、阻塞项 0，六月拍板「按默认开」4 条默认项全采纳；零 DB schema 变更维持 v15、零新增 npm 依赖）：前端 `store.ts` 彻底移除 `writeTarget`/`setWriteTarget`、新增 `sessionsReqSeq` 与 `refreshSessionsAndReconcile` 防乱序覆盖，`sendtarget.ts` 改为 3 态 `resolveSendSessionId`（`default`/`explicit`/`blocked`）并抽出 `reconcileSessionFilter`/`onSelectSessionItem`/`deleteConfirmTransition`，`send()` 遇 `blocked` 硬拦防串段；`SessionBar`/`Composer`/`ChatList` 撤除落点栏与顶部「新会话」按钮，改为顶部段切换器与左栏右键「新建会话段」并存，点击已归档段原地弹提示拦截查看（方案 A，全部时间线继续展示已归档段消息），取消归档后自动切入该段，新建 `DeleteSessionConfirmModal.tsx` 承接双入口删段二次确认，`api.ts` 增 `deleteSession`；后端新增 `DELETE /api/sessions/:id`（`routes-snapshot.json` 155 → 156）、`brake-control.ts` `deletingSessions` 锁（不误刹同群活跃段）、`repo.ts` 保持纯 `maxSeq` 并拆分 `readSeqFloor`/`seqWatermark` 与 `deleteChat` 清理 `chat.seq_floor.<chatId>`、单 `BEGIN IMMEDIATE` 事务 `deleteArchivedSession` 删 `messages_fts → messages → sessions` 并保留 `cost_ledger`/`memories`/`vision_cache`/`blobs`、`appendMessage` 会话存活校验、`summarize.ts` `isSessionDeleting` 复验、`orchestrator.ts` `runRound`/`runSubRound` 删段拦截与 `retry`/`continue` 对已归档段返 `409 SESSION_ARCHIVED`（`session_archived`），`types.ts` `session_changed.action` 新增 `deleted`。新增 `scripts/accept-session-ux-delete.mjs` **18 项**，同步 `accept-send-target`（69/69）、`accept-archive-delete-chat`（15/15）、`accept-image-gen`（32/32，F-01 路由数放宽为 `>= 155`），关键回归 `accept-timeline`（53/53）/`accept-v1131-fixes`（16/16）/`accept-route-split`（44/44）/`accept-sessions` 全绿；全量 **165 套 / 5147 项**全绿，`typecheck` 0 错、`build` 通过、`accept-count` 0 漂移、`check-promises` 0 违规；`dist` 已重启至 `v1.20.1`（`pid=68412`，已解锁，`DELETE /api/sessions/nonexistent` 返 404）；收尾断言通过后打包签名并发布 GitHub Release `v1.20.1`（只挂 zip）；未手测浏览器会话段菜单、归档拦截提示、取消归档自动切入与删段确认浮层视觉。

## v1.20.0 · 2026-12-29

LLM 多模型候选生图与最小形态按日预算硬闸（by 知鱼；DESIGN v5 终审定稿，小克/小白/小嘎 5 轮评审 3/3「能」、阻塞项 0，六月拍板「都按推荐来就行了」；零 DB schema 变更维持 v15、零新增 npm 依赖）：新增 `settings['imagegen.config']`（`candidates` 上限 16、`defaultModelKey`、未定价安全绑定 `maxPerDay >= 1`）与独立 `IMAGE_GEN_TOOLS`（守住 21 工具基线；单就绪候选省略 `model`，多候选暴露白名单 `model` 与单行 `note`，非法返 `UNKNOWN_IMAGE_MODEL`）；`tool-loop.ts` 落地四阶段事务状态机（预占 → 上游 → 先记账含短重试与 `stickyDebt` 原子落盘 `data/budget-sticky-debt.json` → 落盘前刹车复查 0 孤儿 → `kind: 'image'` + `nextAttemptIdx` + `visibleOutput`），`visioninline.ts` 对 AI 生图默认跳过自动 inline 防止 N 倍喂图；覆盖 OpenAI Images + Gemini 原生生图 `generateContent` / Imagen `:predict`（抽离共享 `resolveGeminiHeaders` 含 OAuth2 401 刷新），OpenAI 外链拉图走 4 路 SSRF/OOM/魔数护栏；`POST /api/image-gen/test` 走同源硬闸 + 5 次/分限流 + `423 VAULT_LOCKED` + `400 UNPRICED_TEST_REQUIRES_DAILY_LIMIT`；新增 `settings['budget.daily']` 最小形态按日预算硬闸（生图按候选单价 + 全局日张数原子硬闸，对话每跳发前保守预占 + 轻量重查，`detail GLOB 'image_gen:*'`、双门禁假时钟跨午夜、`includeBackground` 优雅跳过）；前端补聊天气泡「AI 生成」角标、`ImageGenCard` 与 `DailyBudgetCard`，新增 6 条路由（149 → 155 条），设置声明 53 → 55，`CONFIG.md` 更新为 37 全局键 / 28 规则键 / 25 环境变量。新增 `scripts/accept-image-gen.mjs` **32 项**，全量 **164 套 / 5129 项**全绿，`typecheck` 0 错、`build` 通过、`accept-count` 0 漂移、`check-promises` 0 新增违规；真实 OpenAI / Gemini 上游生图实网出图与浏览器内多候选设置表单手测留给六月按需体验。

## v1.19.0 · 2026-12-29

便携版二期（原 R7，C8 + C9，by 知鱼；DESIGN §B v3.1 定稿，3 轮评审 3/3「能」、阻塞项 0；零 DB schema 变更、零新增 npm 依赖，完成 v1.14.0 ~ v1.19.0 路线图 9/9 收官）：服务端落地单飞 `gracefulShutdown`（8s 看门狗、503 拒新放行 `/api/health` 与 `/api/shutdown`、空闲 API 停机留 120ms flush 窗口防并发 TCP reset、立即唤醒 `/wait` & `/events/wait` 返 `interrupted`、停 `autolockTimer` 与 `stopExtSweepers`、2s 排空在途回合与 `cost_ledger` 后再 `abortAllActiveChats` + 300ms 收尾、强断 WS、`Promise.race([app.close(), 2s])`、停机前临时归零 `PRAGMA busy_timeout = 0` 防读锁同步阻塞主线程再跑 `PRAGMA wal_checkpoint(TRUNCATE)` 含 200ms 重试与 `WAL_CHECKPOINT_BUSY` 告警、删 `.runtime.json` 退出）；新增 `POST /api/shutdown` 三重安全门（`localOnlyReason` → 严格回环 Host 且拒任意 `Origin` 返 `403 FORBIDDEN_ORIGIN` → 32B 随机 `shutdownToken` 常时比对返 `403 INVALID_SHUTDOWN_TOKEN`，令牌不经 GET/日志泄露，放行通过 `app.ts` 通用 auth/CSRF 直接进入三重门，并发单飞返 `202`）；`launcher.mjs` 补齐目录解析（`DATA_DIR` > `portable.json` > `./data`）、`--setup` 写 `portable.json`、`--stop` 与前台 Ctrl+C 优先调 `/api/shutdown` 轮询 10s（严格大于 8s 看门狗）再兜底强杀，`pack-portable.mjs` 禁打 `.runtime.json` 与 `portable.json`；`vault.ts` 新增 `lock.needsSetup` 三键全缺失判定，前端 `App.tsx` `UnlockOverlay` 补首次设密引导卡（双口令校验）；同步更新 `routes-snapshot.json`（148 → 149 条）与 `CONFIG.md`。新增 `scripts/accept-portable-shutdown.mjs` 34 项（连跑 3 轮 34/34 零抖动），全量 **163 套 / 5097 项**，`typecheck` 0 错；schema 仍 v15；桌面浏览器首启设密卡 UI 实机点验未手测；`dist` 已重启至 `v1.19.0`（`pid=64872`），已打包签名并发布 GitHub Release `v1.19.0`（只挂 zip，便携包 33/33）。

## v1.18.0 · 2026-12-29

PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（原 R5，by 知鱼；DESIGN v5.1 定稿，小克/小白/小嘎 3 轮评审 3/3「能」、阻塞项 0，六月拍板远程版暂不做、外部↔外部默认关与自 `@` 关闭；零 DB schema 变更、零新增 npm 依赖）：新增 `core/atomic-store.ts`（FIFO 写队列、原子写、`localDateKey`、`retryAfterMidnightSec`、`loadOrRecoverJson` 并重构 `core/ext-media.ts` 复用）、`core/ext-msg-quota.ts`（独立日写限 `data/ext-msg-quota.json` 默认 500 条/日、发送失败回滚）、`core/ext-events.ts`（进程内外部终态事件总线，接入 `turn.ts`/`tool-loop.ts`/`api/ext.ts`/`routes/chats.ts`/`orchestrator.ts`，单群 `/wait` 事件化 + 1000ms 兜底）、`core/ext-wake.ts`（A5 防回声 4 道硬门、自 `@` 恒压制、外部↔外部双开关默认关、有锚点跨轮外部开轮 6 轮硬顶）；`core/ext-presence.ts` 增 `MAX_CONCURRENT_WAITS = 8`（超限 `429 EXT_TOO_MANY_WAITS`）；`api/ext.ts` `toExtMessageDto` 复用 `ownProse` 剥引用，新增 `GET /api/ext/events/wait` 跨群聚合长轮询（`cursors=init` 零写游标表、先挂监听再初扫、50 群上限、`wakeOnly=1` 压制推进 `nextCursors`、`removedChats`），有锚点超 6 轮时 `POST /messages(trigger:'round')` 降级 `none` 返 `downgraded: true`、`POST /round` 返 `429 EXT_ROUND_LIMIT`，日写超限返 `429 EXT_DAILY_WRITE_LIMIT`；`external.ts`/`api.ts`/`ExternalTab.tsx` 补 `msgPerDay` 与 `allowExtToExtWake` 并标注 `mentionPassthrough` 预留；`turn.ts` 复用 `stream-hop.ts` 的 `describeStreamDebug`（1482 行）；配套独立插件仓 `dsh-podchat-ext 2.0.0`（已推送 `origin/main` `773abf8` 与 tag `v2.0.0`，105/105 selftest 全绿）。新增 `accept-ext-events-wait` 28 项，全量 **162 套 / 5063 项全绿**（468.1s），`dist` 已重启至 `v1.18.0 / schema 15`（`pid=88128`）；已打包签名并发布 GitHub Release `v1.18.0`（只挂 zip，便携包 33/33）；DSH 宿主未重启，真实 DSH 运行时 B4 单群联调与热重载卸载时序待六月手动重启 DSH 后手测。

## v1.17.7 · 2026-12-26

触屏端气泡「⋯」底部抽屉（Bottom Sheet）快车道小补丁（by 知鱼；针对 v1.17.5/v1.17.6 真机反馈 Android Chrome 气泡偏下时点 `⋯` 向上翻转被原生选字浮条及蓝色水滴遮挡顶部选项，六月选定方案 B；schema 仍 v15、无 DDL / 无迁移、零新增 npm 依赖）：`apps/web/src/lib/bubbleTouch.ts` 新增 `formatSelectionPreview(text, maxChars = 48)` 折叠内部空白、按 Unicode 码点截断并补 `…`（不劈开 emoji 代理对）；`ContextMenu.tsx` & `ContextMenu.module.css` 新增可选 `sheet?: boolean`（默认 `false`）与 `headerText?: string`，`sheet` 模式跳过 `clampMenuPos` 与 inline `left/top` 固定贴底（`max-width: 560px`、`border-radius: 16px 16px 0 0`、`max-height: 75dvh`、安全区 `safe-area-inset-bottom`、160ms `sheetSlideUp` 配 `prefers-reduced-motion`），含半透明遮罩 `.overlaySheet`、顶部拖动条 `.sheetHandle`、已选摘要 `.sheetHeader`、44px 触控行 `.sheetItem` 与独立底部「取消」按钮 `.sheetCancel`，挂载/还焦/方向键切项均传 `{ preventScroll: true }` 且只查 `button[role="menuitem"]`，桌面右键与键盘浮窗路径及左栏会话/文件操作菜单保持原样零回归；`MessageBubble.tsx`（未触碰 `Attachments`）新增 `clearSelectionIn(el)` 仅清除当前气泡内选区，触屏 `.footer` `⋯` 点击时先快照选区并清气泡内选区促使系统收起原生选字条与蓝水滴，再以 `sheet: true` 打开菜单并展示 `已选：“<preview>”` 摘要（桌面右键与 `Shift+F10` 仍 `sheet: false`）；`accept-ux-prompt` 33→**36/36**（+3），`accept-menu` 全绿、`accept-file-preview` 18/18、`typecheck` 0 错、`build` 通过、`dist` 已重启至 v1.17.7（`pid=107044`）并解锁；全量 **161 套 / 5035 项全绿**；Android Chrome / iOS Safari 真机视觉、安全区边距与选字条收起手感待六月真机手测；已推送并打包签名发布 GitHub Release `v1.17.7`（只挂 zip，便携包 33/33）。

## v1.17.6 · 2026-12-26

便利性、移动端选区与提示词优化批 3（by 知鱼；PLAN v3 定稿 3 轮评审 3/3「能」、阻塞 0，至此 PLAN v3 8 项收官）：`#4` 21 个工具描述与静态表情清单瘦身——`filetools.ts`/`tools.ts`/`websearch.ts` 完整保留全部 21 个工具名与参数名/类型结构，去重压缩冗余与重复描述（`if_match`/`sha256` 6 处重复、600 字落盘重复、`view_image` 与 `【关于图】` 逐句重复），实测 21 工具总字数（`desc + params`）由 **3,936 字**（desc 2,686 + params 1,250）降至 **2,149 字**（desc 1,309 + params 840，净省 **1,787 字 / -45.4%**，`view_image.description` 550→113 字），既有工具断言（`accept-toolcopy`/`accept-memory-rethink` 含 `desc.length > 110`/`accept-memory-grep`/`accept-stickers-visible` C21）零改动通过；`context.ts` `stickerSection` 的 `tail + omitted` 说明由 **607 B** 压至 **285 B**（tail 235 + omitted 50，保留 `${totalAll}`、`显示成普通文字` 与 `list_stickers`），静态别名行改紧凑括号 `（a、b）`（30 条再省 ~450 B），按 A3 默认不动 `list_stickers` 返回格式。`#5` System Prompt 静/动态 `systemParts` 单真源分块与空摘要/空群黑板省略——`context.ts` `summarySegment` 在摘要为空时省略 `## 会话摘要（L2）`、私聊或群共享黑板为空时省略 `## 群共享黑板`（皆空返回 `''`），`## 现在` 与自动检索段维持末尾 `user` tail；`providers/types.ts` 新增 `SystemPart` 与 `makeSystemMessage`/`appendSystemDynamic`/`updateSystemDynamic`/`renderSystemText` 单真源 helper，维持 `messages[0]` 单槽位零破坏 `turn.ts:1467` `attachVisionParts`，空动态段追写按需新建 `[1]`（`cache: false`）不落进静态 `[0]`、动态段清空即删 `[1]` 防 Anthropic 空 block 400；`turn.ts` 两处运行时改写（`:357` 超窗占位收缩、`:595` `textProtocolHint`）统一收口；`anthropic.ts` 仅对 `cache === true` 静态块挂 `cache_control: { type: 'ephemeral' }`（总断点 2/4：末位工具 + 静态 system）并自动过滤空块、兼容无 `systemParts` 旧消息；`openai.ts`/`gemini.ts`/`ollama.ts` 统一调 `renderSystemText(m)` 与 Anthropic 逐字节等价。`accept-ux-prompt` 22→**33/33**（+11）、`accept-provider-anthropic` 26→**29/29**（+3）、重生成 `CONFIG.md`（`accept-config-doc` 10/10），12 道专项与回归一次全绿、`typecheck` 0 错、`build` 通过、`dist` 已重启至 v1.17.6；全量 **161 套 / 5032 项全绿**（425.8s），schema 仍 v15，已随 `v1.17.7` 一并提交推送并打包签名发布 GitHub Release（只挂 zip，便携包 33/33）。

## v1.17.5 · 2026-12-26

便利性、移动端触屏选区与提示词优化第一批（by 知鱼；PLAN v3 定稿，3 轮评审 3/3「能」、阻塞 0，六月拍板 A1–A5 按默认拆 `v1.17.5` + `v1.17.6`）：`context.ts` 柔化自我介绍措辞（「他本人填的参考信息，细节以聊天记录为准」）、合并发布区与文件重复防注入为单条含无操作授权/禁执行动作/禁改规则/禁外发信息的边界声明、群聊转述顺口保留「另一个 agent / 不是事实」、相关记忆后缀压为 `（推断）` / `（导入·未核实）`，`accept-memory-rules.mjs` 群聊骨架下界放宽至 800；`timeline.ts` 新增 `resolveExportTarget`，`ChatView.tsx` 桌面/手机共用顶栏「···」菜单新增导出当前会话（主点下载 Markdown，同行附 `HTML` / `JSONL` 快捷链，标明目标段名、`all` 视图明标「导出当前段（<段名>）」，复用 `api.exportSession` 与同源自动 Cookie，无段禁点）；新增 `bubbleTouch.ts`（`shouldInterceptBubbleContextMenu` / `resolveBubbleSelection` / `nextBubbleSelectionSnapshot`），`MessageBubble.tsx` 撤除正文 500ms 长按定时器、`onContextMenu` 按事件来源分流（明确 `mouse`/`pen` 拦截，`touch` 或缺 `pointerType` 且近距 touch 放行原生选字）、非图片附件补 `onTouchCancel`，气泡 `.footer` 新增触屏常显轻量 `⋯` 按钮与同气泡 `selectionchange` 选区快照（选区保持期不超时、收起瞬间 `clearedAt` 起算 1500ms 宽限期、跨气泡立清）；`exporter.ts` 的 `toHtml` 改用 `exportBody(m)` 补齐识图描述/附件占位、`.meta` 费用 `¥` 与 `<details class="reason">` 折叠块并全量 `escapeHtml`；`tools.ts` 的 `memory_search` 返回保留 `source` 并新增 `sourceLabel` 中文标注（`said` 省略，`inferred`/`imported` 给说明）；顺带清债三处（删 `FilesPanel.module.css` 死样式、`MessageBubble.tsx` 复用 `isAttachmentActionPath`、新增 `localProbe.ts` 修复 `probeIsLocal()` 首次失败锁死 `false`）；新增 `accept-ux-prompt` 22 项、`accept-export` 扩至 29 项（+3）、重生成 `CONFIG.md`，全量 **161 套 / 5018 项全绿**（425.1s），schema 仍 v15，已随 `v1.17.6` / `v1.17.7` 一并发布。

## v1.17.4 · 2026-12-23

文件消息卡：聊天窗口非图片附件卡从新标签打开 blob 改为点击进右栏预览（有 path 的 agent 文件看原路径当前内容、顶部标「原文件（可能已更新）」，原路径失效只显示「原文件已删除」、不降级看发送时快照；无 path 的用户上传 / 旧消息走 blob 快照预览）；新增只读 `GET /api/attachments/preview`（消息 / 下标 / 群绑定，共享 preview 限流，校验失败统一 404，只按落盘扩展名判型，无后缀 / `.html` / `.svg` 只给下载），`resolveBlobAny` 与旧 `/api/blobs/:hash` 仅 full 的 additive 安全下载兜底，`trimIncompleteUtf8Tail` 修 64KiB 截断碎字；5b 新增共用 `FileActionMenu`，聊天文件卡右键 / 500ms 长按 / 键盘菜单给预览 / 打开（系统默认软件）/ 打开文件位置 / 复制路径 / 塞进输入框、无删除，blob-only 仅预览 / 下载，`!isLocal` 时打开与打开文件位置禁用并提示「只在跑 PodChat 那台电脑上有效」，FilesPanel 原有删除（进回收站）保留；修复手测 B-1（同 path 预览已打开时再点同一张卡不重读盘），修后手测 8/8 场景 + 23/23 步骤；新增 `accept-file-preview` 18 项（5a 16 / 5b 2），全量 **160 套 / 4993 项**；schema 仍 v15；已打包签名并发布 GitHub Release `v1.17.4`（只挂 zip，便携包 33/33）。

## v1.17.3 · 2026-12-23

会话标题置顶 + 气泡悬停完整日期时间 / 纯表情补常驻时间 / 复制 Markdown 用 `displayedAt` + 抽签首槽避让（by 知理；PLAN v3 定稿，六月 2026-12-23 拍板并回「其他没问题，开工」；2 个实现子代理 v1173a-impl / v1173b-impl + 根会话核验）：`context.ts` 的 `buildStatic()` 在 `identity` 段最前加 `## 当前会话`（群聊 / 空标题群「（无标题）」/ 私聊，24 字截断），图例紧随标题行之后，删 `## 说话约束` 旧标题从句、整份标题只出现一次，`identity` hash 覆盖标题 + 图例（再变一次），`skeletonChars` 仍量 memory + rules；`messageTime.ts` 增 `fmtClock` / `fmtFullTime`，`MessageBubble.tsx` 普通气泡 / `kind='sticker'` / `stickerOnly` 三路径共用 `HoverTime` / `MessageTimeText`（纯表情两分支补常驻 `.time` 与浮层，`.time` `tabIndex=0` + 完整 `title` / `aria-label`，`.hoverTime` 绝对定位 / `pointer-events:none` / hover 与 focus-within 显示），`toMarkdown` 改用 `displayedAt`（格式仍 `YYYY-MM-DD HH:MM`），按天分组仍按 `createdAt` / seq，旧 `fmtTime` / `fmtHoverTime` 导出删除；`repo.lastDeliveredSpeakerId(chatId)` 只读 helper（复用 `isDeliveredMessage`，按 chat 全历史跨 session），`startRoundFromMessage` / `previewRound` / `runRound` 自动接力每子轮按当时 DB 重取，`pickSpeakers` 仅避让自动池首槽（firstPool / restPool，池 / 权重 / 人数不变；显式 @ / lastSpeaker 不在 eligible 走旧逻辑；唯一候选回退 `lastSpeakerFallback=true`），`PickResult` / `PickMeta` / `pick_json` 增可选 `lastSpeakerId` / `lastSpeakerFallback`（auto-continue 子轮仍不写 `pick_json`；每 pick / preview 多一次只读 SQL）。新增 `accept-message-ux` 12 项（先红 2/12 → 绿 12/12）+ `accept-last-speaker` 14 项（先红 5/14 → 绿 14/14）；`accept-provenance` / `accept-v1131-fixes` / `accept-message-time` 改判据或窗口、项数不变；全量 **159 套 / 4975 项**；schema 仍 v15；待发布（未打包）。

## v1.17.2 · 2026-12-23

`messages.completed_at`（schema v15）+ 历史消息时间戳进上下文（by 知理；PLAN v3 定稿，六月 2026-12-23 拍板并回「其他没问题，开工」）：`messages` 新增可空 `completed_at INTEGER`，`SCHEMA_VERSION` 14→15、老库经 `ensureColumn` 幂等补列（旧行 NULL 不回填，显示 / 上下文 / 预览回退 `created_at`）；`updateMessageStatus` 只在终态 `done | error | aborted` 写 `COALESCE(completed_at, ?)`（`reconcileStale` 的 `interrupted` 保持 NULL）；DTO / `api/ext` 增 `completedAt`（始终带键、可空），侧栏预览 `at` 与 web `displayedAt` 在 `sender_kind='agent'` 时取 `completedAt ?? createdAt`；`context.ts` 的 `formatPromptMessage` 给历史消息加本地秒级时间戳（说话人前缀后；agent 终态答句 `[开始 → 完成]`，其余单 `[YYYY-MM-DD HH:MM:SS]`），静态段 `identity` 顶部加常量图例，`renderMessageText()` 不变，原文窗预算按格式化后全文（含前缀 + 时间戳）计。新增 `accept-message-time` 18 项（先红 0/18 → 绿 18/18）；全量 **157 套 / 4949 项**；待发布（未打包）。

## v1.17.1 · 2026-12-23

`memory_search` 切词修复（by 知鱼；DESIGN §B v2.1 定稿 + v2.2 实施注记；六月 2026-12-23 回「开工」；1 个实现子代理 + 根会话核验）：重写 `apps/server/src/core/memory.ts` 的 `extractKeys`（`retrieve` 不动、schema v14 不变、零新增依赖）——复合技术串预提取（`v1.13.1` / `outbound.ts` / `core/outbound.ts` 各自成桶排最前并从正文抹掉）、ASCII 段完整原词（小写）+ 驼峰子词（≥2 字符）去单字符与 `STOP_EN` 高频英文停用词且禁 4/3/2 滑窗、CJK 段沿用 `STOP_N` / `STOP_1` + 4/3/2 滑窗并每段独立成桶、按段轮询（Round-Robin）配额（`limit` 默认 16、`retrieve` 传 12 即 12）。`scripts/accept-goldset.mjs` GOLD 20 → 28（+6 英文/混合正例 Top-1、+2 高混淆英文负例 `outageFlag` / `credible_store_v2`；设计稿示例 `credential_store_v2` 因与 `credentials` 合法子串共享改为 `credible_store_v2`，记 v2.2 实施注记）+4 条 `extractKeys` 单测（含 Round-Robin `limit=4`）；总项 30 → 42。先红 35/42（GOLD 26/28）→ 后绿 42/42；全量 **156 套 / 4931 项**全绿（0 漂）；`typecheck` 0 错、`build` 通过、`dist` 已重启并解锁；已打包签名并发布 GitHub release `v1.17.1`（只挂 zip，便携包 33/33）。

## v1.17.0 · 2026-12-22

R6a `web_fetch` 本地直连（by 知鱼；DESIGN §A v2.1 定稿，六月 A1 提前、A6 按默认拍板；按「每小批一个新子代理，根会话只指挥 + 核验」跑 3 批）：schema v14 不变、零新增 npm 依赖。`core/outbound.ts` 新增 `OutboundContext.minRing?: 0 | 1 | 2` 与 `TARGET_RING_BLOCKED`（`PODCHAT_TARGET_RING_BLOCKED` 映射进 `extractSafeFailureSummary`）、hop-0 字面量硬拒、直连全跳 per-chain `makeRingGuardedLookup`（可选错误工厂）与 `floorRing ≥ minRing`；新增 `core/html-extract.ts` 单遍字符状态机（TEXT / TAG_OPEN / TAG_ATTR_QUOTE / COMMENT / RAW_SKIP，跳过 script / style / noscript / template / svg / iframe、nav / footer / aside 嵌套深度、title 与 article / main 主内容 ≥200 字且 ≥25%、块级换行、li / td / th / tr、实体、6000 字）；`core/websearch.ts` 的 `SearchConfig` 增 `fetchMode`（默认 api）与 `localFetchForceDirect`（默认 false），local 分支走 `outboundFetchWithCleanup` + `minRing: RING_PUBLIC` + forceDirect + timeoutMs，非 2xx 与 7 种文本 MIME 白名单，解压后 2 MiB 流式硬截断 + `reader.cancel()`，响应头 charset > 前 64 KiB meta > utf-8，HTML→`extractHtml`，成功记 0 元 `cost_ledger`（detail `fetch mode: 'local' ...`）；`webToolsIfReady()` 的 `enabled` 总闸 + 独立就绪，`web_fetch` 描述改「返回正文纯文本，最多 6000 字」；`core/cost.ts` 增 `recordZero?: boolean`（缺省不变，仅显式 true 时 0 元也落行）；`GET /api/search` 增 `searchReady` / `fetchReady` / `fetchViaProxy`（`ready` 保持旧口径），`PUT /api/search` 白名单收两字段；前端 `api.ts` 与 `SearchTab.tsx` 补「网页抓取方式」两档、抓取就绪、代理信任警告原文与「本地抓取强制直连」；`CONFIG.md` 重生成（全局设置键 24→26）。新增 `scripts/accept-web-fetch-local.mjs` 26 项并登记 `suites.mjs`，全量 **156 套 / 4919 项**全绿（0 漂）；设置页 UI 已 headless Chrome 手测（切 local、勾强制直连、切回 api 并恢复原配置），代理警告分支未实机触发；已提交推送并发布 GitHub release `v1.17.0`（只挂 zip，便携包 33/33）；`remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 合并待六月点头。

## v1.16.1 · 2026-12-20

R4b 外部 Agent 发图（by 知鱼；DESIGN §B / §5.2 v4 定稿，3/3「能」，六月 A4 拍板并回「开工吧」）：零 DB schema 变更、零新增 npm 依赖，新增 `apps/server/src/core/ext-media.ts`（`extMediaMutex` 单锁 + `.tmp` rename 原子写、`data/blobs/.ext-staging/quota.json` 与 `index.json` 唯一真源、`'staged' → 'claiming' → 'consumed'` 落库优先防丢图与失败回滚、上传即扣配额失败/过期不退、`initExtMedia()` 启动崩溃恢复对账 SQLite 与 `.ext-trash/` 7 天/200 MiB FIFO 清理、10 分钟定时清扫及双门禁测试钩子）；`core/external.ts` 新增独立开关 `external.image_enabled`（默认 `false`）及 `image_per_day` / `image_mb_per_day`（默认 50，`0 = 不限` 受 500 张 / 500 MiB 单日硬顶约束）；`api/ext.ts` 独立流式作用域新增 `POST /api/ext/uploads/image`（写限流 20/min、5 MiB 流式截断返 413、魔数校验仅认 PNG/JPEG/WebP/GIF 硬拒 SVG 返 400、开关关 403、超额 429 附次日零点 `retryAfterSec`），扩展 `POST /api/ext/chats/:id/messages` 支持 1..4 张 `attachments: { uploadId, name? }[]`（允许空文本、禁裸 `blob` hash、先查 `clientMsgId` 幂等、关开关即止血 403、跨 Agent 404、双消费 409），外部读路径附件白名单脱敏（仅 `{ name, mime, size }`），`/ext/me` 自报三项发图配置；`core/orchestrator.ts` 抽共享 `runEntryVision` 与 `setVisionHookForTest`、`core/repo.ts` 增 `hasMessageWithExtUploadId`、`core/extaudit.ts` 增 `upload_image`/`upload_expired`/`media_recovery`、`main.ts` 启动调 `initExtMedia()`；前端 `api.ts` & `ExternalTab.tsx` 补发图设置面板，同步 `EXTERNAL-API.md` 与 `CONFIG.md`。新增 `accept-ext-image`(18)，全量实测 155 套 / 4893 项全绿（0 漂）；schema 不变 v14。浏览器发图设置面板 UI 未手测；`v1.16.0`+`v1.16.1` 尚未提交推送与打包发版（待六月点头）。

## v1.16.0 · 2026-12-20

R4a 外部通道在线心跳（by 知鱼；DESIGN §A v4 定稿，六月 2026-12-20 回「开工」）：零 DB schema 变更，新增 `apps/server/src/core/ext-presence.ts` 实现统一 `35s` 短租约制（`ONLINE_LEASE_MS = 35_000`、`getExtPresenceNow`/`isExtOnline`/`getExtPresence`/`touchExtSeen`/`enterExtWait`/`leaveExtWait`/`recordExtHeartbeat`/`sweepExtPresence`、5s 巡检 `startExtPresenceSweeper` + `timer.unref()` 并在 `registerExtRoutes` 绑定 `onClose` 释放、经 `core/bus.ts` `emit()` 广播边沿 `ext_presence`，导出 `setExtPresenceClockForTest`/`resetExtPresenceForTest`）；`core/types.ts` 的 `WsEvent` 追加 `ext_presence`，`core/dto.ts` 的 `toAgentDto` 仅对 `kind === 'external'` 增 `online`/`last_seen_at`（未交互为 `null`，hosted 不变）；`api/ext.ts` 在 `authenticate()` 通过后调轻量 `touchExtSeen`，新增 `POST /api/ext/heartbeat`（复用读限流 120/min，超限 429 `EXT_RATE_LIMITED`，返 `{ ok, online, ttlSec, activeWaits, serverTime }`），`GET /api/ext/chats` 同次 `now` 快照新增顶层 `me` 并对 `members[]` 外部成员增 `online`/`lastSeenAt`，`GET /api/ext/chats/:id/wait` 挂钩 `reply.raw.on('close')`/`finally` 幂等退出（纯 `/wait` 主动断连且无近 35s 显式心跳时 `<= 1s` 下线，正常返回保留剩余 35s 租约防短轮询闪烁，240s NAT 半开经 36s 巡检必翻离线）；前端 `types.ts`/`store.ts`/`RightPanel.tsx`/`RightPanel.module.css` 补齐 `ext_presence` 局部更新与外部成员绿/灰圆点及悬停最后活跃时间（`typingDot` 优先）；同步 `EXTERNAL-API.md` 并重生成 `CONFIG.md`。新增 `accept-ext-presence`(13)，目标基线 154 套 4875 项；schema 不变 v14。浏览器 UI 视觉待手测；尚未提交推送与打包发版（待六月点头）。

## v1.15.1 · 2026-12-20

修复 Google Cloud Vertex AI 端点拉取模型列表 404（by 知鱼；快车道实机排障小修）：真实 GCP Vertex AI 的 `publishers.models.list` 接口不带 `/projects/<project>/locations/<location>` 且仅在 `v1beta1` 可用，在 `apps/server/src/providers/gemini.ts` 新增导出 `resolveGeminiListModelsBase(apiBase)` 仅在 `listModels()` 内将带项目/区域的 Vertex publisher 路径及 `aiplatform.googleapis.com` 下无项目 `/v1/publishers/<pub>` 规范化为 `/v1beta1/publishers/<pub>`（`stream()` / `vision` 仍走原 `normalizeGeminiApiBase`），Vertex 列表翻页上限由 3 页扩至 10 页并将 `gemini-*` 稳定置顶；`scripts/accept-google-adc-oauth2.mjs` 新增 #24 断言（23→24 项）并同步 `scripts/accept-provider-gemini.mjs`。全量 153 套 4862 项全绿；schema 不变 v14；已实机验证真实 GCP Service Account 拉出 39 个模型；已打包签名并发布（GitHub release `v1.15.1` 只挂 zip）。

## v1.15.0 · 2026-12-20

Google Cloud ADC / OAuth2 认证模式（by 知鱼；DESIGN v2.1 定稿，小克/小白/小嘎 3/3「能」、阻塞 0，六月 2026-12-20 A3 按默认拍板）：零 DB schema 变更、零新增运行时依赖，新增 `providers/google-auth.ts` 实现 `service_account`（`node:crypto` RS256 JWT 签发）、`adc_authorized_user`（`refresh_token` 换票）与受控 `adc_file`（仅 `env` / `gcloud_default` 两枚举，Windows 读 `APPDATA`、POSIX 优先 `XDG_CONFIG_HOME`），引入全量凭据指纹 `credentialFingerprint`、单调代际号 `cacheGeneration`、单飞取消隔离、写回/401 前三重复验（`!locked && gen && fp`）与 `token_uri` 硬锁白名单（`PODCHAT_TEST_OAUTH_TOKEN_URL` 仅在 `PODCHAT_ISOLATED_TEST==='1'` 生效），并拆出无环 `providers/config.ts` 根治 `gemini.ts → google-auth.ts → providers/index.ts` ESM TDZ 循环依赖；`core/outbound.ts` 新增 `OutboundPurpose` / `API_STRICT_PURPOSES` 的 `'oauth_token'` 并满足 AST C6 内联超时；`crypto/vault.ts`（`lock()`/`changePassphraseLocked()`）与 `api/routes/providers.ts`（`PUT`/`DELETE`）挂接 `invalidateGoogleTokenCache`；`providers/gemini.ts` 将 `headers()` 升异步 `resolveHeaders()` 覆盖 `stream`、`vision`、`listModels`、`test`（含未输出 chunk 前 401 单次刷新、Vertex 404 必返 `ok:false` 并明示令牌获取成功、`VaultLockedError` 透传 423）；`/api/providers` 与 `/api/bootstrap` 严格按 `authMode` 分支，非 `api_key` 与未知 `authMode` 一律 fail-closed 禁调 `maskSecret`；前端 `ProvidersTab.tsx`（672 行，零增顶层声明）与纯函数 `settings/providers/gemini-auth-helpers.ts` 补齐认证模式切换、JSON 文件导入与只读预览、受控 `adc_file`、`Quota Project ID`/`Scopes`、Vertex Base URL 一键填充及卡片不误显「无 key」；同步 `gen-config-doc.mjs`/`accept-config-doc.mjs`/`CONFIG.md`。新增 `accept-google-adc-oauth2`(23)，全量 153 套 4861 项；schema 不变 v14。待真实 GCP 外网 Vertex AI 与浏览器 UI 手测；已打包签名并发布（GitHub release `v1.15.0` 只挂 zip）。

## v1.14.1 · 2026-12-20

卫生与结构插空批（by 知鱼；DESIGN §A v3.1 定稿，3 轮小克/小白/小嘎 3/3「能」、阻塞 0，六月 2026-12-20 A7 拍板）：B1 拆解 `AgentsTab.tsx`（896→482 行并删废弃注释）为 `settings/agents/AgentProfileForm.tsx`（213 行）、`AgentModelTierCards.tsx`（416 行）与零 DOM 纯函数 `agent-form-helpers.ts`（`buildAgentSavePayload` / `applyUtilityTierSelection`），同步更新 `accept-settings-split`（覆盖 `settings/agents/*.tsx` 与统一 `<=900` 行红线，`settings-decls.json` 47 项零漂）与 `accept-v113-ui-and-small` 指向；B5 `StickerTab.tsx` 接入 `GET /api/stickers` 的 `conflict` 字段，提供顶部告警条、「仅看冲突 / 查看全部」筛选切换（仅看冲突时跨组汇总并禁拖拽、冲突清零自动退回）、冲突卡片红徽章与「去改名」一键聚焦；E1 `ChatView.tsx` 群顶栏成员数旁对 `rules_mode === 'inherit'` 展示可点击「跟随全局」轻徽章直达群规则设置；E2 `core/dto.ts` 抽出 `formatAgentDisplayName(agent)`（外部返 `【<name>·外部】`）并由 `context.ts`/`summarize.ts`/`reflect.ts` 三处统一调用；B3/B4 合并 `RISK-ASSERTIONS-v0.21.12.md` `#52~#59` 进主表（总计 59 条），清理 `todo/TODO.md` 过时项并修正 `HANDOFF.md`/`KNOWN-ISSUES.md` 旧快照。新增 `accept-v1141-hygiene`(12)，全量 152 套 4838 项；schema 不变 v14。待实机 UI 手测（`wait` 工具层两格实测延后至动 DSH 插件前）；暂未打包发版。

## v1.14.0 · 2026-12-20

归档文件夹删除整个已归档会话（by 知鱼；DESIGN v3.1 定稿，3 轮小克/小白/小嘎 3/3「能」、阻塞 0，六月 2026-12-20 A2 拍板）：`brake-control.ts` 新增 `deletingChats` 锁原语、`isChatBraked`（覆盖 29 处调用点）在删除态/缺失时纯同步返 `true` 且生产删除路径不再调 `dropBrakeEpoch`；`repo.ts` 的 `deleteChat(id)` 在同事务内先级联删群级记忆（`owner_kind='group'` 及 FTS/revisions/vectors，不动 `agent`/`user` 记忆）再删既有 7 表，保留 `cost_ledger`/`vision_cache`/`data/blobs/`/`data/avatars/`；`routes/chats.ts` 补齐 `DELETE /api/chats/:id` 的 `409 DELETE_IN_PROGRESS`、`404 NOT_FOUND`、`?archivedOnly=1`（`409 CHAT_NOT_ARCHIVED`）、`bumpBrakeEpoch` + `abortChatActivity` + `deleteChat` + `dropStickerWindow` + `chats_changed` 广播，`PUT /api/chats/:id` 归一化 `archived`（非法返 `400 INVALID_ARCHIVED`）且仅 `0→1` 中止在途，写/重试/续写/开轮与外部写入删除中统一拒 `409 DELETE_IN_PROGRESS`；`reflect.ts`/`summarize.ts` 改为 LLM 返回后在 `BEGIN IMMEDIATE` 事务首句复验 `chats`（与 `sessions`）消除 TOCTOU；`api/ext.ts` 的 `/wait` 轮询步进调至 150ms 并以 `reason: 'chat_gone'` 早退（实测 73ms）；前端 `api.ts`/`store.ts`/`ChatList.tsx` 补齐 `?archivedOnly=1`、`reconcileActiveChatOnBootstrap` 退避、归档弹窗「已归档会话」危险红删除按钮与独立二次确认浮层（下方「已归档的会话段」保持只读并标注不支持单独删除）；同步 `CONFIG.md`。新增 `accept-archive-delete-chat`(15)，全量 151 套 4826 项；schema 不变 v14。待实机手测；暂未打包发版。

## v1.13.1 · 2026-12-19

排障修补与气泡时间调整（by 知鱼；PLAN v2.2 定稿，2 轮小克/小嘎/小白 3/3「能」、阻塞 0，六月 2026-12-19 拍板开工）：修复上下文重复发送本轮触发消息与群聊后手复读（`picked` 零改写保护原图索引与 Prompt Cache 前缀，末尾独立易变 `tail` 按 `triggerMessageId` 走 2 态，`startRoundFromMessage` 新增显式必传 `sourceIsTrigger`，`repo.ts` 新增无深度上限 `findTriggerMessageForReply` 替代 `retry`/`continue` 原 `lastN(6)`，`mock.ts` 加固 `lastUserText`）；修复 `providers/gemini.ts` 与 `providers/anthropic.ts` 合并相邻同 role 消息时纯文本无换行紧贴（保留多块、仅给后块纯文本前置 `\n\n`，不动前块与 `thought`/`thoughtSignature`/`cache_control`/`inlineData`/`tool_result`）；补齐 `MessageBubble.tsx` 两个纯表情分支的右侧用户头像并修复 `store.ts` `refreshStore`/`onReconnect` 漏同步 `me: b.me`；抽出共用 `timelineVisibleWhereSql` 对齐 `listSessions` 与 `visibleMessages` 计数口径，前端补齐 `fetchMessagesForView` 按 `?session=&read=0` 按需拉取、`messagesReqId` + `inFlightWsMsgs` 护栏、`loadMoreMessages` 向上翻页、停旧段发消息自动切落点、WS 分段隔离与计数同步、`SessionBar` 顶部/下拉同源计数与 `MessageList` 顶部翻页按钮；聊天气泡时间改为正文 `HH:MM:SS` + 悬停 `title` `MM-DD HH:MM:SS`（不加年份）。新增 `accept-v1131-fixes`(16)，同步 `accept-provenance` / `accept-provider-gemini` 各 1 处，全量 150 套 4811 项；schema 不变 v14。已打包签名并发布（GitHub release `v1.13.1` 只挂 zip）。

## v1.13.0 · 2026-12-19

Provider 原生 Adapter 补全（Gemini / Anthropic）与顺路小项（by 知鱼；DESIGN v3.1 定稿，3 轮小克/小嘎/小白 3/3「能」、阻塞 0，六月 2026-12-19 拍板并回「开工」）：修复 `openai-compat` 流式工具调用丢失 `extra_content`（含 `thought_signature`）与缺 `index` 聚合问题（`mergeExtraContent`）；新增内存多跳载体 `ProviderOpaqueBlock` / `ChatMessage.providerBlocks`（全量独占回灌、跨 adapter 隔离、`toolRound === 0` 去图重试守卫）；修正 `core/cost.ts:360` 为 `tokensIn - cached - cacheWrite` 并全链打通 `tokens_cache_write`；落地 `providers/anthropic.ts`（Messages API、`x-api-key`、`cache_control: ephemeral`、`tool_result` 前置与首条补位留痕、`thinking` 预算防 400 护栏、`redacted_thinking` 字节保真、覆盖式 `message_delta` usage）与 `providers/gemini.ts`（GenerateContent SSE、`x-goog-api-key`、`models/` 剥离、`/openai` fail-closed 抛 `CONFIG`、世代自适应 `thinkingConfig` 与 `off` 防 400、分片合并与 flush 产出 `providerBlock`、`usageMetadata` 含 `thoughtsTokenCount`）；`core/vision.ts` 复用原生 adapter 识图（`purpose: 'vision'`）；前端 `ProvidersTab`/`shared.tsx` 更新原生预设联动与误配警示；顺路补齐 `SearchTab`/`websearch.ts` 超时 `[3000, 120000]`（同步 `CONFIG.md`）、`files.ts`/`preview.ts` 路径前缀报错回显与 `shared/` 安全提示、`EXTERNAL-API.md` 6 处对账、`accept-proxy.mjs` #29 动态版本校验。新增 `accept-tool-thought-signature`(16) / `accept-provider-anthropic`(26) / `accept-provider-gemini`(21) / `accept-v113-ui-and-small`(16)，全量 149 套 4788 项；schema 不变 v14。

## v1.12.0 · 2026-12-18

R3b 出站代理配置（by 知理；DESIGN v2.1 定稿，2 轮小克/小嘎/小白 3/3「能」、阻塞 0，六月 2026-12-18 回「按建议来吧，可以开工了」）：新增 `core/proxy-config.ts`，在 `settings.value_plain` 的 `outbound.proxy` 存全局 + 按 provider 三态策略（`inherit/direct/proxy`、NO_PROXY 三态），`settings.value_enc` 以 `outbound.proxy.auth.global/.dek` 与 `.provider.<id>/.dek` 成对信封存 HTTP Basic 凭据（AAD 分 scope；公开接口只回 `hasAuth`）；Layer 4 优先级为 provider 覆盖 → 无覆盖 Ollama `inherit`（Layer 5 `ollama_default` 直连）→ 全局 DB → Env，`PODCHAT_PROXY_DISABLE` 与回环/forceDirect 仍更高；保存走 `BEGIN IMMEDIATE` 整段事务，commit 后 `swapProxySnapshot()` → `resetOutboundProxyAgents()` → `clearUtilityCircuits()`，唯一稳定 resolver 每次调用读 current snapshot，在途下一跳也生效，当前跳 graceful 收完；`activeProxy` 单槽改 `Map` + LRU16 + 测试环境只读统计，新增 `PROXY_AUTH_LOCKED`（retryable:false，锁态不降级直连）；`changePassphraseLocked` 追加重包代理 `.dek` 并回读校验，`backupDb()` 在副本 DELETE `outbound.proxy.auth.%` 整行，删 provider 同事务清覆盖与凭据，`vault.lock()`/空闲自动锁清代理缓存；新增 3 条路由 `GET/PUT /api/proxy-config`、`PUT /api/providers/:id/proxy`，`设置 → 安全`「出站代理」与 `设置 → 供应商`「代理覆盖」三态 + 卡片 badge；新增 `accept-proxy` 30 项，全量 145 套 4709 项；schema 不变 v14。已打包签名并发布（GitHub release `v1.12.0` 只挂 zip）。

## v1.11.0 · 2026-12-14

R3a 出站请求统一收口与 C13 刹车第三道闸在途断流（DESIGN v5.1 定稿，by 知鱼）：全仓 6 处出站网络请求统一收口至 `core/outbound.ts`（5 层代理状态机、仅认 `PODCHAT_PROXY`/`PODCHAT_NO_PROXY`/`PODCHAT_PROXY_DISABLE`、默认不继承系统代理变量并打迁移 WARN、三环单向棘轮 + per-chain 一次性 Agent 防 SSRF 与 DNS rebinding、跨 origin 严格剥头、全出口脱敏、TypeChecker AST C1~C6 静态守卫），`undici@8.14.1` 锁定进生产依赖与 `build-dist.mjs` external；同步落地 C13 刹车第三道闸（唯一同步写口 `engageChatBrake`、单调品牌代际 `BrakeEpoch`、6 准入点 Dekker 零 `await` 先注册后校验协议、`abortChatActivity` 先中止 `activeTurns` 再中止 `roundControllers`/`activeEntryVisions`/`activeGates`、在途 `< 1s` 真实断流并保留半截正文 `status:'aborted'`、`runGate` 刹车禁熔断用途档、`retry`/`continue` 刹车态返 `409 SAFE_MODE`、`vision.ts` 单飞引用计数零 `unhandledRejection`、`summarize`/`reflect` 读流超时与刹车禁新派发）。新增 `accept-outbound` 27 项 + `accept-brake-abort` 21 项，全量 144 套 4679 项。schema 不变 v14。**已打包签名并发布**（`releases/tag/v1.11.0`）。

## v1.10.0 · 2026-12-13

R2b 工具调用残渣解析恢复执行与通用审计写入器（DESIGN v5.1 定稿，小克 / 小白 5 轮评审 2/2「能」，阻塞项 0）：新增 `core/residue-recover.ts` 手写 O(N) 线性扫描解析器（仅认 GLM `<arg_key>/<arg_value>` 形态 A/B，硬拒 JSON 变体、重复 `<arg_key>`、参数值内含残渣标记与尾随残余），与 `core/residue.ts` 共用 `buildCodeMask`/`findFirstMarker`/`splitResiduePrefix`；白名单双闸收口为仅 L0 零费只读工具 9 个（排除 L1 计费与 L2 写删类）+ 严格 Schema 校验与类型 Coercion；默认关闭，逐 provider 经 `extra.residueRecover === true` 开启并在「设置 → 供应商」表单补齐复选框（保留 `extra` 其余键）；`runToolLoop` 四条件触发、强制非空文本回灌（保住 `accept-turn-role` 字面正则）、单轮恢复上限 `MAX_RECOVER_ROUNDS = 2`（区分 `recover_limit` 与 `tool_budget`）、`catch` 顺位重排（`AbortError` → `maxTokensLimit` → E1 400/422 无 0 输出门槛短路降级 → 带图 4xx → 省电 404），降级终态 `status:'done'` 并统一写入 `body.trace` 可见人话；`core/audit.ts` 新增 `createAuditWriter()` 工厂落地独立通道 `data/audit/residue.jsonl`（补齐 R1 遗留的 `residue_alert` 及 `residue_recover` 审计行），`GET /api/audit` 支持可选 `?channel=residue`（非法值 400）。新增 `accept-residue-recover` 24 项，全量 142 套 4631 项。schema 不变 v14。

## v1.9.4 · 2026-12-13

R2a 纯结构重构与流式性能优化（功能行为、接口与 schema 不变）：`core/turn.ts`（2431 行）拆出 `core/turn/types.ts`（共享类型与常量）、`core/turn/stream-hop.ts`（单跳流式消费与增量残渣守卫）、`core/turn/tool-loop.ts`（多跳工具执行与双路回灌、围栏与渲染 helper），主文件瘦身至 1432 行并保留全部对外 re-export；`core/residue.ts` 新增线性增量状态机 `createStreamResidueGuard()`（跨 chunk marker、围栏/行内成对反引号豁免、未闭合反引号行尾补判、命中即熔断、`reset()`），消灭流式每 chunk 全量扫描 `stripToolResidue(text)` 的 O(N²)，定稿落库仍由 `turn.ts` 统一跑一次 `stripToolResidue(text)`；`scripts/lib/source.mjs` 新增 `turnSource()`，10 套读 `turn.ts` 的源码正则断言迁至 `turnSource()` 且不放宽正则；重生成 `docs/reference/CONFIG.md` 对齐行号。新增 `accept-turn-split` 21 项，全量 141 套 4607 项。schema 不变 v14。

## v1.9.3 · 2026-12-12

R1.5 插空池五件：`core/turn.ts` 两处声明瑕疵（`useNativeToolRole` 影子声明漏 `toolsForNative`（text-protocol 模式会走错回灌分支）、`turnStart` 从模块级变量改成按 `msgId` 的进程内 Map，`finally` 摘除）；`extension` 合并补 tags 并集与 importance 取 `max`（`replaceMemory` 的两个可选入参 + 三个调用点接线 + FTS 用合并标签重建，`memory_replace` 不受影响）；`/api/health` 加 `pid`/`port`/`instanceId`，`.runtime.json` 同步加 instanceId，便携启动器改比「应答方身份」、双实例拒绝启动、`--stop` 按应答方收尸（★ 实测校正：同地址双绑是 EADDRINUSE，能并存的是 `0.0.0.0` + `127.0.0.1`；进程内自探永远打回自己，判据只能放启动器）；新增生成物 `docs/reference/CONFIG.md`（28 群规则键 + 24 全局设置键 + 19 环境变量，`gen-config-doc.mjs` 从真实模块取值，`accept-config-doc` 逐字节比对）；zcode MCP 桥交同步 diff（`docs/reference/c19/`，未改对方工作区）。新增 `accept-turn-role` 13 / `accept-memory-extend` 20 / `accept-instance-id` 18 / `accept-config-doc` 10，全量 140 套 4586 项。schema 不变 v14。**已打包签名并发布**（`releases/tag/v1.9.3`，只挂 zip；发布目录 `backups\release\v1.9.3\`，便携包验收 33/33）。

## v1.9.2 · 2026-12-11

结构整理，功能行为不变：`api/routes.ts`（3524 行 / 144 条路由）拆成 43 行编排 + 11 个域文件 + `routes/shared.ts`，域内顺序逐条保持、`/*` 静态兜底仍最后（跨域先后变了，find-my-way 静态优先，由 144 条快照逐条比对守着）；`Settings.tsx`（5029 行 / 47 个声明 / 11 页签）拆成 8 行入口壳 + `components/settings/` 16 个文件，CSS 与对外 import 都没动；15 套按路径读源码的断言改读目录树（`scripts/lib/source.mjs`）。补三件卫生：残渣连续计数（`streakAfter` + `RESIDUE_ALERT_STREAK=3`，`body.tool_residue` 带 `streak`/`alert`，`accept-tool-residue` 23→34）、`wait` 实测（1s→1.2s、3s→3.25s 逐档生效，240 上限在 `ext.ts`，DSH/zcode 两格待人工）、发布区跨进程锁只登记 `KNOWN-ISSUES`。新增 `accept-route-split` 44 / `accept-settings-split` 24，全量 136 套 4525 项。schema 不变 v14。

## v1.9.1 · 2026-12-10

口令口与检索的补丁（4 批 8 件，卫生三件只取证未删）：`/api/unlock` 与 `/api/passphrase` 共用一份失败计数（10 分钟错 8 次 → 锁 5 分钟，锁期 429 + `Retry-After`，不续期；源地址 `::1`/`::ffff:127.0.0.1`/v4 归一）；KEK 派生改 `crypto.scrypt` 异步，`setPassphrase`/`unlockWithPassphrase`/`changePassphrase`/`lock()` 走同一道整段单飞闸（解锁不再堵事件循环，并发改口令不会留半截状态）。`grep_file` 每攒 20 条命中就回传增量、父进程按 `path:line` 去重 —— 单文件超时被 terminate 时，超时前的命中不再丢；`withSlot` 改 `while` + 唤醒复查，并发峰值不再插队超过 2。骨架段把成员名单从 `rules` 抽成独立 `members` 段（不吃 1280 预算、自家 400 字上限），8 人群不再为了省字砍名单。新增 `accept-unlock-limit` 15 项，`accept-grep` 40→44、`accept-memory-rules` 48→53，全量 134 套 4446 项。schema 不变 v14。

## v1.9.0 · 2026-12-10

账要对、性能别卡、静默降级收掉（11 条）：摘要按每次调用现取 adapter、按实际档记账（以前用房间档的请求格式打用途档、账也记房间档）；门控**放行**那一次也记账（以前只记 pass，放行的 token 丢掉）；一轮多次请求改成「一轮一行账 + 内部逐跳定档求和」，同时 `finalUsage.cost` 改用同一函数（不然预算闸与账本是两套数），值不变 `message_id` 列、`calls` 不膨胀。`pickLines` 改成一次按字节截断（16MiB 单行不再 O(N²) 卡主线程）；`globMatch` 换 O(n×m) DP（不再有回溯），`name_filter >128` 报错；`sharedUsage` 改 `lstat` + 显式跳链接 + visited + 深度 64（GET 请求路径上的全树递归）。blob 下载补齐文本/代码后缀白名单（`.html/.xml/.svg` 不开放）；FTS 的 `MATCH` 参数改成 `ftsLiteral()` 逐词包引号（语法错不再静默降级）；前端补 `chatLayout` 三处水合、草稿首挂载先读后写；共享区预览截断按完整字符收口（不再误判 GBK）。新增 `accept-cost-attribution` 14 / `accept-perf-guards` 19 / `accept-ui-hydrate` 10，全量 133 套 4422 项。schema 不变 v14。

## v1.8.1 · 2026-12-10

猫猫版 v1.8.0 全库审查里够 P0/P1 的 8 条：外部 `?before=0` 不再读出全部入群前历史（`floor` 变成查询层硬下界）；`queued`/`streaming`/空 `interrupted`/占位 `aborted` 默认不进 L1、摘要、反思，刹车 1 恢复工作；LAN 轮换后旧令牌立刻失效、地址用实际监听端口；`/api/files/open` 按解析后的真实后缀判（补 `.js` 系）；`mention` 策略在群聊普通发言上真正生效、`speak_weight<=0` 真不被抽中（显式开轮/DM 不受影响）；改口令进 `BEGIN IMMEDIATE` + 事务内哨兵回读 + KEK 擦除；子轮异常用 `try/finally` 收尾，不再留永久 queued；回收站配额闸同步/异步共用，发布区已存在且非自己写的文件不许覆盖/追加。新增 `accept-review-fixes` 43 项，全量 130 套 4379 项。schema 不变 v14。

## v1.8.0 · 2026-12-08

> 外部读路径分出「已定稿 / 还在写」：未定稿消息带 `status`、未读与 50 条窗口都不算它、读游标**不许推过**它（以前推过去那条写完了也永远读不到）；新增 `GET /wait`（等一轮，`untilQuiet` 不看 count，全员 pass 也能出「0 条发言」）、`GET /agents`（可拉的 hosted agent 目录）、`me.files`（共享区与额外只读区自报，绝对路径要三道闸）；`podchat_read` 加 `maxChars`。插件 `dsh-podchat-ext` 1.2.0（11 个工具）。schema 不变 v14。

## v1.7.5 · 2026-12-08

> 「外部」页签里补上外部 agent 的改名 / 改 handle / 删除三个入口（服务端本来就能改能删，缺的是界面）；删除会连带撤销它的钥匙、退出所有群。schema 不变 v14。

## v1.7.4 · 2026-12-08

> 网关吐回来的工具调用残渣不再当成正话发出去（围栏与行内代码豁免、句末标点才保留前缀、留痕不重试）；门控 prompt 里的说话人从裸 ULID 换成名字（外部带 `·外部`）；群聊机制两句进静态提示词，骨架段硬顶 900 → 1280；外部建群 `0` 从「禁建」改成「不限」，另加单日硬顶 200（`EXT_CHAT_DAILY_CAP`）。**并入未发版的 v1.7.3**（记忆规矩重写 / 会话标题进静态段 / 私有称呼清理 / 外部档案卡）。schema 不变 v14。

## v1.7.2 · 2026-12-07

> 外部 agent 说的话在内部 agent 的上下文里带名字了（`【知理·外部】`），不再显示裸 id、也不再丢 `·外部`；「## 现在」块同样标。顺手过滤掉可抄地址里连不通的 TUN 段。schema 不变。

## v1.7.1 · 2026-12-07

> 「跟随全局」的群上，外部改规则从「回 200 但没用」改成直接 400 `EXT_RULES_INHERITED`；`GET /api/ext/chats` 多带 `rulesMode`。schema 不变。

## v1.7.0 · 2026-12-06

> 外部 agent 能自己拉人、退自己、改群规则了；每个群标出「由谁建」。**schema v14**（chats.created_by）。私聊与删群不做。

## v1.6.0 · 2026-12-06

> 价目表能配分档价了（输入达到阈值就整单换档），长上下文请求不再按便宜档记账；账本记下每笔命中的是哪一档，改价后历史仍解释得清。**schema v13**（新表 `model_price_tiers` + `cost_ledger.tier_min_tokens`）。

## v1.5.1 · 2026-12-06

> 外部 agent 的钥匙不再越堆越多：同一 agent 已有活钥匙时再发回 409（要 `force` 才发）；界面把已有钥匙摆出来并给「仍要新建」；钥匙列表默认只显示活的；`me` 自报能不能建群；新增本机取钥匙脚本。schema 仍是 v12。

## v1.5.0 · 2026-12-06

> 外部 agent 能用自己那把 key 建评审群（默认关、有身份、写审计）；后台三个调用的 temperature 可整体不发；锁定那轮的原因钉成断言；`MAX_AGE_MS` 进不变量清单。schema 仍是 v12。

## v1.4.0 · 2026-12-05

> 温度能设成「不发送」；文件索引膨胀根因两层都修掉并回收 54 MB；额外只读区大小写误判修复；前端 max_tokens 兜底跟上后端。schema 仍是 v12。


## v1.3.0 · 2026-12-04

> 修一个「工具数据全对、模型却一条都收不到」的 P0；打通外部 agent 唤醒内部 agent；空回复带上现场；消息列表瘦身 82%。schema 仍是 v12。

- **`list_stickers` 条目终于到模型了**：渲染层缺分支，掉进兜底只回一行统计 —— 87 张里只有静态清单那 30 张能用，**剩 57 张写不出来**。补分支 + 4 条直接调渲染函数的断言
- **外部 agent 能叫醒内部 agent 了**：`podchat_say` 加 `trigger` 参数（默认 none，要人回必须显式传 round）；回执会说清「这一轮没开成，因为冷却/配额/忙/没人」
- **`@外部` 不再静默**：以前点了名没人回也没提示，现在说「是外部 agent，已给它留话」
- **`pick_json.via`**：分清「这条消息开了轮」和「被借去记账的」
- **空回复可诊断**：adapter 加流式快照（空 choices 帧数 / 首字节耗时 / 关键帧原文，8 KB 上限），空回复写进 `body.raw_tail`；trace 带耗时和 token
- **列表瘦身 82%**：`toolResult` 全文 / `why` / `raw_tail` 改走详情接口；新增 `GET /api/messages/:id?full=1&chatId=`（强制校验归属）
- **修 `send_file` 的 0KB**：补 `Math.max(1, …)`，和 `list_dir` 一致
- 全量 **115 套 / 3941 项全绿**
- ★ **要重启 DSH 宿主**，外部唤醒才生效

---

## v1.2.1 · 2026-12-03

> 修 v1.2.0 的 `list_stickers`：它当时和静态清单读同一份数据，看不见清单外的表情。schema 仍是 v12。

- **`list_stickers` 改为查全库**：原来接的是 epoch 窗口（= 静态清单那 40 张），清单外的照样看不到，小嘎实测搜「龙」0 命中后报上来
- **静态清单固定 30 张**：两层职责分开 —— 提示负责「常用的有哪些」，工具负责「清单外的怎么找」；数字运行时算
- **提示说清两层关系**：明写「上面只是最常用的 30 张，其余用 list_stickers 查到名字再用」
- **验收补 8 条断言**（28 → 36 项）：新增「工具能看到窗口外」「窗口外能搜到」，之前数据量小于窗口所以测不出来
- 全量 **115 套 / 3920 项全绿**

---

## v1.2.0 · 2026-12-03

> 说清调了什么、看得见全部表情、能按字面找记忆。schema 仍是 v12。

- **间隔线说清调了什么工具**：新增 `body.tools_after_segment`，按**调用次数**列出 `‹调用了 read_file×8、grep_file×3，共 11 次›`；`undefined`（老消息）/ `[]`（工具没执行）/ 有值 三种分叉，且都画线
- **无正文工具跳不再丢**：连调工具那几跳不 push 正文，工具追加进上一个已落的条目（开头无字则并进第一段）
- **表情清单从 30 张变 40 张**：删掉 `LIST_LIMIT` 这道多余的闸（它才是「只看到 30 张」的真根因，不是字节预算）；`limits.listLimit` 改 `null`
- **新增只读工具 `list_stickers`**：查表情全集、按标签/别名过滤、分页；提示里补运行时算的真数字 + 指路
- **新增工具 `memory_grep`**：字面子串检索，不切词不融合 FTS，按 `owner` **只查自己的**（防跨 agent 泄漏）
- **`memory_rethink` 上限写进描述**：relation 2500 / rules 1500，并明说超限**报错**不是截断（实现本来就报错，之前描述没写）
- 验收 **115 套 / 3912 项全绿**，对账 0，新增四套 103 项

---

---

## v1.1.0 · 2026-12-03

> 会管事、会聊透、聊得清楚。schema 仍是 v12。

- **手机端会话段不再双滚动条**：`.menuInline` 的 8 条覆盖**从未生效**（特异性相同、源码顺序在后被盖回去），改复合选择器
- **思考过程回来了**：适配器多认一个字段名；工具跳不再清零思考；落库前并入末跳；上限 2000 字
- **发言-工具-发言看得出间隔**：服务端落 UTF-16 偏移数组，前端切段画细线
- **一条消息能连聊 N 轮**：设置页一个框（1~8），直接写现有三项，不新增字段；整表保存不偷改配置
- **外部 agent 能做辅助管理**：`GET /stats` 读聚合统计 + `POST /note` 写笔记，两级开关默认全关；笔记不进 L1
- **外部动作全部进审计**：两条开轮路径都记、失败也记、不记正文
- **六条工具缺陷**：本地文件不再被当「外部网页内容」/ 删掉已废弃工具名的残留 / `because of` 不再污染记忆正文 / `write_file` 说清两个根 / `limit` 语义统一 / 注入块给短 id 且后缀唯一匹配

---

## v1.0.1 · 2026-12-02

> 外部通道补三根线 + DSH 插件。

- **mentionsMe 真的算出来**：按 `@handle` 从正文认（和编排层同一个 `matchMentions`），没 @ 人的消息不带这个字段
- **新接口 `POST /api/ext/chats/:id/read`**：只推游标、单调不减、夹到 latestSeq；读消息改成「先 ack since → advance=0 拉 → 再 ack 本页末条」，kill 窗口不再吞消息
- **`@外部 agent` 不再误报「已被禁用，没叫到」**：它确实会被叫到（靠外部通道轮询）
- **外部 agent 能设头像**：新建时选预设、已有可换（含上传裁剪）；顺带修了 `POST /api/agents` 一直忽略 avatar 字段的 bug
- **DSH 插件 `dsh-podchat-ext`**：3 个工具（chats / read / say），key 走凭据，幂等只对「结果不确定的重试」生效；selftest 25 + live 联调 10
- `accept-external` 56 项；**105 套 / 3675 项全绿**；schema 仍 **v12**

---
## v1.0.0 · 2026-12-02

> 外部 agent 通道，正式版。

- **外部通道**：`/api/ext/*` 用 `pk_ext_…` 钥匙认证；外部 agent 能读群（最近 50 条可读消息、入群前的看不见）、发言、按需开一轮（busy / 冷却 / 配额都有回执 reason）
- **bridge 闸**：活跃轮注册表（用户轮也算数）、心跳续租、10 分钟僵尸清理、30 分钟绝对寿命
- **成本**：`cost_ledger.trigger_source`，外部触发的那一轮单独记；成本页「按触发方」+ `/api/stats` 外部计数
- **界面**：设置 →「外部」页签（开关 / @ 外部时闭嘴 / 冷却 / 配额 / 每群上限 / 建外部 agent / 发撤钥匙），气泡「外部」徽标
- **顺手**：记忆工具描述改第三人称、允许记闲聊；`POST /api/agents` 支持 `kind:"external"`
- schema **v12**（新表 `external_keys` + `chat_members.joined_seq` + `cost_ledger.trigger_source`）；新套件 `accept-external` 49 / `accept-roundreg` 16；**105 套 / 3668 项全绿**

---
## v0.25.0 · 2026-12-02

> 反馈五件 + 群规则/摘要/预设表情。

- **#2 正在思考**：四条 queued 占位路径先推 `message` 再推 `message_status`，不再等 F5
- **#3 左栏预览**：`last_message` 批量下发 + WS 更新 + `sortChats()` 同口径；群聊带说话人，空正文按附件兜底
- **#1 通知 X**：`empty_completion` / `bad_args` / `truncated` 本地隐藏 + 会话菜单恢复；工具卡加「全部 / 仅失败」(`ui.prefs.toolCards`)
- **#5 摘要**：按锚点积压计数（≥20 条或 >90KB）、全局开关 + 单会话三态、并发锁、失败冷却 10 分钟、HTML 补摘要、摘要关 thinking（400 回退）
- **#6 群规则**：全局默认 + 每群 `inherit/custom`；存量群 custom、新群 inherit、建群显式带 rules 则 custom；刹车/模型档/摘要永远单群；`agent_can_pass=false` 不再提供 `[pass]`
- **#4 预设表情**：87 张 / 9 组 / 25.8MB，首启空库导入（3.3 秒），分组/顺序恢复，`dist/assets` 随包走
- **手机端**：「··· → 会话段…」底部抽屉切历史段，固定 68% 屏高 + portal，不再被输入区裁掉
- 顺手：群规则候选只列群聊、设置遮罩点空白不关
- 新套件 `accept-summary-trigger` 10 / `accept-rules-scope` 13 / `accept-preset-stickers` 8；**103 套 / 3598 项全绿**，schema 仍是 **v11**
## v0.24.1 · 2026-11-30

> 文件页两处实测修正。

- **删除不能用**（六月实测报「没有 shared/shared/test.md」）：`deleteShared()` 要的是**相对 shared 的路径**，
  而前端给的是虚拟路径 `shared/xxx`，直接传进去就成了 `shared/shared/xxx`。现在入口先把前缀剥掉
- **行尾「删除」换成「引用」**：删除留在右键 /「⋯」菜单里（那里有二次确认），行尾按钮改成把路径塞进输入框
- `accept-file-manager` 补两条回归断言（前缀剥离、行尾按钮是引用）。**100 套 / 3530 项全绿**
## v0.24.0 · 2026-11-30

> 文件页四件：排序自选 / `..` 上一级 / md 渲染 / 右键菜单。

- **排序**：按名称 / 修改日期 / 类型 / 大小 + 升降序，目录永远在前；`filename2` 排在 `filename10` 前；偏好存本地
- **`..` 上一级**：列表固定首行（WinRAR 式），面包屑点哪级跳哪级；桌面 `Backspace` / `Alt+↑`
- **md 预览**：`.md` 走 Markdown 渲染（≤200KB 且未被截断），相对图片改写 `/api/files/raw`，外链 `_blank + noopener`
- **右键菜单**（桌面右键 / 手机 `⋯`）：预览、打开（系统默认软件）、打开文件位置、复制路径、塞进输入框、删除（进回收站）
  - 打开/定位**只在本机**：loopback + 拒绝任何代理头（`x-forwarded-for` / `x-real-ip` / `forwarded` / `cf-connecting-ip`）；
    高危后缀（`.exe/.bat/.cmd/.ps1/...`）只给定位；子进程不走 shell
  - `/api/health` 新增 `local`，前端据此灰掉菜单项；删除进 `.trash`，只读区 403
- 设置「我」页的示例 placeholder 已删
- 测试基建：`freePort` 加重试（负载高时 `listen(0)` 偶发失败会返回 0，导致并行验收假红）
- 新套件 `accept-file-manager` 30 项。**100 套 / 3528 项全绿**
## v0.23.3 · 2026-11-30

> 顶栏去重 + 会话段列表整理 + 设置页拆出「界面」。

- **顶栏不再重复**：「综合」标 `mobileOnly`（桌面右边就是常驻侧栏）、「侧栏」标 `desktopOnly`（手机上右栏本来隐藏）；
  「···」菜单只在 <720 时折入会话动作，桌面上不再和顶栏那排重复
- **会话段下拉**：按 `started_at` **倒序**（最近的在最前）；高度按 **8 条 + 「全部」** 算（`--row-h: 44px`，手机 48px），多出来的滚动
- **设置新增「界面」页**：外观（主题）、左栏分类方式（从「安全」搬来）、私聊自动弹卡（从「会话」搬来）—— 纯搬家不动接口；
  两条保存路径各自保留（`savePrefs` vs `setChatLayout`）
- **13 个页签**改横滑单行（`overflow-x: auto` + `flex: none`），点中的页签自动滚进视口；`spec/08` 同步修正
- 新套件 `accept-ui-tab` 20 项。**99 套 / 3498 项全绿**
## v0.23.2 · 2026-11-30

> 手机实测：私聊没右侧入口 / 点「上下文」没反应 / 成员面板空一片；另修「点同一个会话进不去」。

- **综合页**：右栏「成员」页签改名 **综合** —— 上成员、下上下文，两块都**可折叠**（`CollapsibleSection`，状态存 localStorage，折叠即卸载）
- **上下文**：`DebugPanel` 内容抽成 `ContextBody` 内嵌综合页，外壳删掉；轮询 2s → **5s** 且后台不拉，切回来先渲染上次数据
- **入口**：删 `debugOpen` 分支；顶栏「上下文」改名「综合」，`openCombo()` 三态（开/切页/收起）；**私聊副标题「综合 ›」可点**
- **手机下钻 bug**：下钻原来只挂在 `activeChatId` 变化上，同会话再点进不去 → 改走 `openChatFromList()`，无条件进详情屏 + 历史守卫
- 手机细节：档案卡窄屏 z-index 140→160（压过抽屉）、宽 `calc(100vw - 2rem)`；抽屉 `100dvh`；成员区限高 40dvh
- 新套件 `accept-combo-panel` 29 项。**98 套 / 3473 项全绿**
## v0.23.1 · 2026-11-30

> 手机实测三件 + 设置页文案去版本沿革。

- **手机没法换行**：Enter 归 `lib/enterkey.ts` 的 `enterAction()` 判 —— 触屏 Enter=换行、Ctrl/Cmd+Enter=发送；桌面维持 Enter 发送 / Shift+Enter 换行。
  判据只认 `pointer: coarse`（`maxTouchPoints` 会把触屏笔记本误判）；顺手补 `isComposing || keyCode===229`（中文选词不再误发）
- **会话列表不填满**：`.side` 的 `--side-w`（默认 268px）在 ≤720 断点改成 `width:100%`、去掉右边框
- **头部挤爆**：会话动作抽成一份 `plainActions` 数组，桌面渲染成按钮、手机收进「···」菜单；手机头部只剩 返回/刹车/模型/···，
  模型标签缩成「省电」；触控目标 ≥40px；`.header` 改 `min-height`。★ 刻意不加 `overflow:hidden`（会把 ··· 菜单裁掉）
- **手机基建**：`viewport-fit=cover`（以前没写，`env(safe-area-inset-*)` 恒为 0）、`interactive-widget=resizes-content`、
  两处 `100vh` → `100dvh`、手机 textarea 15 → 16px（iOS 不放大整页）
- **设置页文案**：去掉「v0.14.9 起可配，以前是写死的 30 分钟」这类版本沿革
- 新套件 `accept-mobile-layout` 35 项。**97 套 / 3444 项全绿**
## v0.23.0 · 2026-11-29

> 表情分组（学 QQ / B 站）。

- **数据**：`settings['stickers.layout'] = { rev, groups: [{id,name,ids}] }` —— 零 DDL，`rev` 乐观并发（不匹配 409 并回最新）；
  默认组永远第一、不可删不可改名；一张只在组内；组名按**字符**≤20；读的时候过滤悬空 id
- **迁移**：老 `stickers.order` 读时合成进默认组，**不在读路径落库**
- **接口**：`GET /api/stickers` 带 `layout`；`PUT /api/stickers/layout`（整文档覆盖）；
  `POST /api/stickers` 收 `groupId`；老 `/order` 只重排默认组；只有拍平顺序变了才 bump 版本
- **选择器**：底部改成 **B 站那种封面条**（组里第一张当封面 + 组名，当前组高亮，`‹ ›` 翻，竖向滚轮也能翻）
- **档位**：只留 **小 96（默认）/ 大 160**（「中」128 在 560 面板里放不下 4 个，撤了）
- **设置页**：左列分组（新建 / 双击改名 / 删组），右边网格；组内拖动 / ↑↓，跨组用「移到…」，删组只删组
- 新套件 `accept-sticker-groups` 32 项。**96 套 / 3409 项全绿**

## v0.22.6 · 2026-11-29

- **点表情插完就关面板**（此前按评审意见做成「不关、能连插」，六月试了要它关）
- **静态文件补缓存头**：`index.html` → `no-cache`（以前一个头都不发，浏览器启发式缓存会让「重启了还是老样子」），`/assets/*-hash.*` → 一年 immutable

## v0.22.5 · 2026-11-29

- **格子按可用宽度反算**：档位只当「期望尺寸」，余量平均分给各列，整行铺满（此前 4×128+3×10=542 > 540，差 2px 掉成 3 列）

## v0.22.4 · 2026-11-29

- **表情格子被裁半截**：`aspect-ratio` + `height:100%` 循环依赖 → 图按原自然比例撑高、被 `overflow:hidden` 裁掉。
  改成尺寸全走 inline + `object-fit: contain`；设置页卡片同修
- 补缓存头（见 v0.22.6 的说明）

## v0.22.2 · 2026-11-29

> 表情三件的第二轮反馈。

- **点表情 = 插进输入框**（不再直接发消息），面板插完不关可连插（后被 v0.22.6 改成插入即关）
- **常驻位按使用次数**：`PINNED_SLOTS` 10 → **16**、窗口 30 → **40**、静态段预算 2000 → **3400**；
  `uses` 只在重算时读一次，设置页加「重算清单」按钮；记账口径扩到**用户正文**（同条同标签只记 1 次、跳过围栏代码块）
- **面板**：460 → 560 宽、默认 128、格子加内边距 + 描边（白底表情和格子不再融成一片）
- **内联表情压住上一行字**：去掉 `.inlineSticker` 的负 margin
- **附件「清空（N）」**（只清已挂上的，上传中的不动）
- **8 个预设头像标签**改成 `Qwen · 古风少女` 这种（保留 ` · ` 空格）
- 单发大图阈值 2 → 3
## v0.22.1 · 2026-11-29

> 表情三件的后两件：面板看得清、顺序自己排、别名能改。

- **选择器放大**：面板 320 → 460px，格子 64 → **96 / 128 两档**（宽高都是 1:1），128 档回源原图不糊
- **设置页卡片**：110 / 150 / 190 三档，图片区 `aspect-ratio: 1`（以前是横条），点开看大图；新上传缩略图 200 → 320
- **手动排序**：`settings['stickers.order']`（零 DDL），设置页拖动 / ↑↓；**新加的插最前**；
  有顺序时**固定位 = 前 10**、其余按顺序轮换 —— 顺序真的进模型清单，不只是界面好看
- **别名编辑**：描述 + 别名同一个编辑框；新建宽容（`warnings` 说清哪个没存上）、
  编辑严格（任一别名非法就整条 400，绝不留半截）
- 新套件 `accept-sticker-order` 35 项。**95 套 / 3370 项全绿**

## v0.22.0 · 2026-11-29

> 表情改成「正文里写 [标签] 直接出图」（学 B 站），顺手删掉 send_sticker。
> 方案与两轮群评审见 `docs/plans/20261129/PLAN-20261129-v0.22-stickers.md`。

- **内联表情**：stickermd.ts 把正文里的 [标签] 换成 `![标签](sticker:<id>)`，前端渲成图；
  代码块 / 行内代码 / 真链接里的方括号一律不动（复用 v0.21.13 那套扫描）。
  正文、导出、搜索、复制、L1 上下文里**仍然全是 [标签] 原文**
- **两层映射**：全局一张 + scope='agent' 按 owner 各一张，A/B 同名私有表情各渲各的，不连坐
- **删 send_sticker**：每用一次表情少一轮模型往返；旧人格还喊它只会吃一条 unknown tool
- **记账**：落 agent 正文时抽 [...] 记 uses（链接里的不算；用户手打的不算）
- **跨标签页**：表情增删改广播 WS stickers_changed
- **校验**：标签 / 别名禁内部方括号（[a]b] 会把图片语法切坏）
- 新套件 accept-inline-sticker 42 项；改 4 套旧套件。**94 套 / 3335 项全绿**

## v0.21.21 · 2026-11-29

> 评审 D 批（P3 那一堆里选出来「低风险、改完不用重跑黄金集」的 8 条）。收尾版：这版之后这一轮审查就收口了。

- **版本号不再撒谎**：新建 `apps/server/src/version.ts` 的 `APP_VERSION` 作为代码里唯一真源，
  `main.ts` 的启动横幅 / `/api/health` / bootstrap / 导出文件头全读它（导出头以前硬编码 `podchat/0.1.0`）。
  `package.json` 同步到 0.21.21（这个仍要手动）
- **三处头像**：`Buffer.from(raw, 'binary')` 全换成 `rawBodyToBuffer()`（v0.14.1 修中文截坏那套）
- **`toAgentDto` 单一真源**：`routes.ts` 里那份逐字段抄的副本删掉，改 import `core/dto.ts`
- **L3 core 块进 FTS**：`writeCoreBlock()` 新建/改写、`migrateOutUserCoreBlock()` 搬迁，三处都补 `memories_fts`
  （以前新建的 core 块只能靠 LIKE 全表扫才能搜到）
- **LIKE 按字面匹配**：`memory.ts` 的 `%term%` 先转义 `\ % _` 再配 `ESCAPE '\'`（搜「50%」不再命中一切）
- **`view_image` 越界报错**：要第 5 张只有 2 张时回 `bad_index` 并告诉可选范围，
  不再静默钳到末位（模型会照着错的图回答）
- **列表模式识图描述也包围栏**：`view_image` 列图时 desc 走 `wrap()`（和单图同一个可信度）
- **web 工具失败路径也围栏**：上游非 2xx 时那 120 字节原文以前裸着进上下文（注入面），现在也 `wrapUntrusted`
- 新套件 `accept-dbatch` **14 项**；**唯一没做的一条**：`stat` 对 pdf 恒 `readable:true` ——
  那个字段全仓没有消费者，删了怕影响导出，留着当已知死字段（记在 KNOWN-ISSUES）

## v0.21.20 · 2026-11-29

> 表情两件是六月 11-28 提的（「20 字节太短」「没有编辑功能」）；入口那批来自小嘎审查 §3.2。

- **表情标签 20 → 40 字节**（约 6 → 13 个汉字）：`LABEL_MAX_BYTES` 一处改，AI 起名的「不超过 N 个汉字」跟着改；
  代价写清：静态段每轮注入前 30 张，20 → 40 字节等于这段从约 600B 变 1200B
- **前端不再自己存一份上限**：`StickerTab` 改成从 `GET /api/stickers` 的 `limits.labelBytes` 读
  （以前前端写死 20，改上限时两边会打架，一边能存一边拦着）
- **表情「改描述」加可见入口**：功能其实一直通着（点名字进编辑 + `PUT /api/stickers/:id` 都有），
  但名字长得像纯文本、只有 hover 才有 title，六月就以为只能删了重加 —— 卡片上补一个显式「改」按钮，点名字那条路保留
- **★★ 入口不设防一族**（评审 §3.2，七条）：
  - 消息列表 `?limit`：`-5` 是 SQLite 的「无上限」、`abc` 的 NaN 会让 LIMIT 整个不拼 → 都钳到 1..200、NaN 回落默认
  - 不存在的 chatId 回 **404**（以前 200 + 空数组，还顺手写一行 `chat_id=''` 的孤儿游标）；空页不再把已读游标重置成 0
  - 搜索 `?limit=100000` 钳到 200（以前能一次把几十万行 `body_json` 拉进内存逐行 includes）；空 query 直接空结果
  - `POST /api/chats` 四道校验：`kind` 只认 dm/group、`members` 必须真存在（以前能造幽灵成员）、`dm` 只能一个成员、`rules` 只收白名单键
  - 表情 `blob` / `thumb` 必须是**真的能解出文件的 blob**（以前 bodyLimit 以内的任意字符串都能写进库）
  - `forkSession` 的两条 INSERT + `nextSeq()` 收进一个事务（以前中间挂了会留半个分叉段）
  - `chats_changed` 不再拿空 `activeChatId` 去请求（服务端这版起会 404），改成 `refreshStore()` 一次刷全
- 新套件 `accept-entryfix` **23 项**

## v0.21.19 · 2026-11-28

> 来源：小嘎审查 §3.1 记忆层越界（C 批第一条），方案 `FIX-PLAN-20261128-v0.21.18.md` §2。

- **★★ 判重不再把 L3 core 块拉进来**：`dedupe()` 的候选集加了 `tier <> 'L3_core'`。以前一条普通
  `memory_insert` 只要新文本和 `rules`/`relation` 的三元组含入率≈1（`cont` 是双向的，包含和被包含都算），
  就会走 `replaceMemory()` 把**整块 rules 覆盖成一句话** —— 绕过 1500 字上限、绕过「rethink=整块重写 /
  insert=档案新增」的分工；conflict 分支还会把 core 块直接 supersede 掉。工具和手动补录两个入口同一份 dedupe，一起治了
- **★★ `memory_replace()` 三道闸**：① **空串**（原来 `new_text=''` 能把任意一条正文清空、还不置 superseded，界面上看不出）；
  ② **L3 core**（只能 `memory_rethink` 整块重写）；③ **归属**（agent 只能改自己的，以前只按 id 查）
- **`memory_forget()` 补归属**（同第三道闸）
- **工具 schema 收口**：`memory_search` 的 `scope` / `since` / `until`、`memory_insert` 的 `scope` 全删 ——
  这四个参数**从没接线**，模型照着「最近三天」查会静默返回全历史。宁可少一个参数，不许广告假能力
- 新套件 `accept-memfix` **20 项**（核心是「写之前/写之后 core 都没变」和「别人的记忆改不动」两类能失败的断言）

## v0.21.18 · 2026-11-28

> 来源：小嘎的全库审查（68 条）+ 我逐条复核（58 成立 / 8 只说一半 / 2 算错）；
> 方案与小嘎 / 猫猫 / 小克群评审过（`docs/plans/20261128/FIX-PLAN-20261128-v0.21.18.md`）。

- **★★ 静态兜底路由路径穿越**（唯一能远程打的那条）：原来 `path.join(distWeb, url.slice(1))` 直接发文件，
  `GET /../../data/app.db` 能整库下载（实测 74,088,448 字节），而鉴权只对 `/api/` 前缀要令牌 →
  局域网下同网段设备免令牌可读。现在改成**枚举 `dist/web` 白名单**（只放行精确命中项）、
  `..`/`%5c`/`\0`（decode 后）一律 404、命中后再走一次 realpath 断言；深链刷新仍回 `index.html`
- **★ store 三件套**：`boot()` 重入闸 + 复用已有 socket（`CONNECTING` 也算活，StrictMode 双挂载不再造两条）；
  拆出 `refreshStore()`（只刷数据、绝不碰 ws），7 处「开关刹车 / 存设置 / 存记忆 / 切档 / 归档恢复 / safe_mode 事件」全改调它
- **★ `loadMessages` 竞态**：`stillCurrent` 为假时**整段丢弃**（以前 `messages`/`sessions` 无条件写，A 的响应晚到会把 B 的列表覆盖成 A 的）
- **★ `boot()` 不再无条件 `selectChat`**：只有还没进过会话时才选第一个。以前任何一次刷新都会清掉 `writeTarget`/`sessionFilter`/`replyTo`，
  用户设了「将发到 X 段」后随手开一下刹车就静默落回最新段
- **`activeTurns` 不再只进不出**：`finally` 里带身份比对删掉自己那条（以前零 `delete`，Map 无界增长，
  且对已完成的消息点 stop 会返回 `true`、UI 显示「已停止」其实没停）
- **`extra/` junction 洞**（复核新挖的）：挂载点被换成 junction 时 `cfg.path` 的 realpath 解析到外面，
  配置期「不许挂 data 目录」被绕过。现在根的 realpath 必须逐字等于配置值，否则 `not_found`
- **★★ v0.21.17 合并点回归 R1**：`disablePass`（min_speakers 强开口）回了 `[pass]` 时，合并逻辑把字面量整段丢掉 →
  `body.text=''` + `empty_completion` + `delivered=false`，跟 `TurnOptions.disablePass` 的契约相反。
  现在「丢最后一跳」和「判 pass」拆成两个判据
- **★★ 合并点回归 R2**：第 1 跳说过话、第 2 跳请求失败时，`（生成失败：…）` 会被拼进**中间**，
  `realProducedText()` 的 `startsWith` 剥不到 → `error.chars` 虚高、续写 prompt 里出现「你上一条的结尾是（生成失败：TIMEOUT…）」。
  现在占位句落 `body.error.note`，正文只放模型真说的话；L1 遇到「空正文 + error」补一句固定人话（不给空 assistant 行）；
  老数据保留段尾剥离兼容（FTS/导出不回填，见 KNOWN-ISSUES）
- 新套件 `accept-secfix` **18 项** + `accept-mergefix` **12 项**；`accept-timeline` 那条「只护 filter」的旧断言按新判据收紧

## v0.21.17 · 2026-11-28

- **多轮工具时「中途说的话」不再被抹掉**（六月 11-26 实测）：`turn.ts` 的 `text` 只活一跳，工具轮回灌前清空 → 那段推给模型看过、库里从来没有。现在用 `spoken[]` 累加，落库前 `\n\n` 拼成正文
- 三处 `text = ''` 重新分类：**回灌前**累加、**预算用尽提示前**累加、**空正文 nudge 前**空操作、**`max_tokens` 降档重试前**不累加（请求级 400，一个字都没收到）
- ★ **`[pass]` 判据跟着改**（三人独立抓到我方案写反了）：`isPass = spoken 为空 && 最后一跳是 [pass]`；`[pass]` 段不进正文。不这么改，「先 `[pass]` 再说话」会被误判成 pass、真话整段被吞
- 空正文 nudge 文案分两句（说过话时不说「正文是空的」，免得模型重说一遍）
- **`body.error.chars` 改成数整轮**（「说一句然后断流」不再显示「断在第 0 字」）；长回复兜底 `> 900` 同样看整轮
- 暴露并修掉两条**假绿**旧断言：`accept-brakes` 的 `min_speakers=1` 一直靠 `[pass]` 字面量充数；`accept-tool-continuation` 六条把 bug 写成了预期
- 新套件 `accept-turn-utterance` **22 项**；不加 `body.rounds`（无读方），合并不可逆这一点已写进文档

## v0.21.16 · 2026-11-28

- **往指定会话段发消息**（六月报的「取消归档后消息仍落新会话」）：发送可带 `sessionId`，写进指定段；不指定仍是老行为（落最新段）
- 服务端 `findSessionForSend()` **只读解析**，解析不了就拒（归档 409 / 不然 400）——**绝不回落 `activeSession()`**（那个函数找不到 active 段会 INSERT 一行新段）
- `preview-round` 同口径收 `sessionId`，回 `sessionId` + `budget`；`POST /messages` 回执加 `sessionId` + `budget`
- 前端 `writeTarget` 独立于 `sessionFilter`（看哪段 ≠ 写哪段），不持久化；发完切视图并聚焦
- **双入口**：归档段「取消归档并继续」+ active 非最新段「在这段里继续」；**最新段只标「默认」不给按钮**（让 `writeTarget≠null` 天然等价于「非最新段」）
- 「将发到：<段名> ×」常驻行 + 条件提示「这段已有摘要，接着写主要依据摘要」（`after_anchor ≤ 2`，每段一次）
- `listSessions()` 多一列 `after_anchor`；L1 排除表抽成常量 `L1_QUERY_EXCLUDED_KINDS` / `L1_EFFECTIVE_EXCLUDED_KINDS` 共用
- 修掉 `StickerPicker` **绕过 store 发送**的洞：发表情也会带上写目标
- 新套件 `accept-send-target` 68 项；`accept-sessions:166-169` 旧断言改写

## v0.21.15 · 2026-11-27

- **两处提示词**：`view_image` 工具描述 + 每轮 system 附注（只在涉图轮次出现），告诉模型「占位不等于没图」
- **七个接线洞**：L1 占位带短码 / 短码按 SQL 后缀查（不受 2000 条窗口限制）/ capable 分支校验 blob / `!st` 分支不再假承诺 / `off` 档不进占位 / 多图 index 对齐 / 短码歧义列全候选 + 字节上限
- `accept-vision-context` 59 → **88 项**

## v0.21.14 · 2026-11-27

- **识图「两套口径」修掉**：窗口（`round_token`）、预算上界（同 session + `seq > anchor`）、差集全集（**不带** anchor）三个集合拆开；占位并进 `system` 末尾（不插 message，否则 `attachVisionParts` 下标全错）
- **按需重看 `view_image`**：能看图给原图、看不了给描述、短码歧义报错、同 chat 跨 session 放行、同轮去重
- `windowTurns` 三档（0/1/2，设置页下拉 + PUT 白名单）；`body.vision` 必写
- `accept-vision-context` **59 项**

## v0.21.13 · 2026-11-27

- **左栏会话右键菜单**：置顶 / 免打扰 / 标为已读 / 归档；触摸端行尾常驻「⋯」，键盘 `Shift+F10`；三个入口同一份动作表
- 消息右键菜单补齐**定位夹、键盘入口、长按**；免打扰真正生效（红点变灰、未读数照算）
- 新增 `POST /api/chats/:id/read`（标为已读）
- **schema 版本保护**：库比程序新时不再改写版本号，`/api/health` 给出 `ahead` / `warn`；版本号非法时报 `version: null`
- 验收**单套计数进对账**，新增生成物 `docs/reference/SUITES.md`
- 新建 agent 默认 `max_tokens` 1024 → **65536**；新增存量抬档脚本（默认 dry-run）
- 删掉无用依赖 `zod`、删掉只写不读的 `ProviderError.retriable`
- **Markdown**：路径 chip 修复（裸路径/行内代码）、支持 GFM 表格/删除线/任务列表/自动链接、工具卡片里的路径可点
- 清掉 live 库 225 行孤儿数据

## v0.21.12 · 2026-11-27

- 拖动排序**下线**，改成「**置顶 + 按活跃时间排**」
- 左栏两种布局：分私聊/群聊（每组内置顶在前）/ 平铺（置顶块 ── 其余），设置 → 安全 → 左栏布局
- **消息右键菜单**：复制正文 / 复制选中内容 / 复制为 Markdown / 就选中的一段提问 / 引用 / 分叉 / 撤回
- 口令**可见/不可见切换**（解锁浮层 + 设置页三格）
- 反思**全局开关** + 右栏「反思」状态页签
- 孤儿数据**断源**：删会话/删 agent 时的残留不再产生；新增清理脚本
- 新增人工手测清单（交互层）

## v0.21.11 · 2026-11-26

- 左栏会话列表**能拖动改顺序**（v0.21.12 已下线）＋「恢复自动排序」
- 会话段下拉**默认选最新那段**
- 删掉侧栏里重复的「收起」按钮，收敛 1080 断点

## v0.21.10 · 2026-11-26

- `pool_mode` 收成两档（`refill` 删掉）
- 新增**每人每轮最多说几句**（`max_speaks_per_agent`，默认 1）
- 冷却口径修正（不算本轮、只认真的发出去了的消息、挡掉占位）

## v0.21.9 · 2026-11-24

- 浮层可移动（档案卡非模态、设置面板标题栏可拖、最大化）
- **记忆 / 预览搬到右侧栏**（两档宽度，窄屏用 sheet）
- 归档两列表限高各自滚动
- 文件审计**真分页**（字节锚点，不再丢同毫秒记录）
- **成本币种**：美元录入、汇率可配、人工补充前期花费
- 省电档可以选主档同一个模型

## v0.21.8 · 2026-11-24

- 界面布局九件：列宽可拖、设置面板可最大化、Agent 页两栏、归档两块、「···」菜单、轮数上限抬到 64 等

## v0.21.7 · 2026-11-24

- 验收**并行跑**（串行车道 + N 路池），全量从 12 分多降到 9 分钟左右

## v0.21.6 · 2026-11-24

- 省电档在界面上有「当前档」标记
- 错误条不再不消失/关不掉
- **草稿按会话保存**，切会话不再丢

## v0.21.5 · 2026-11-24

- 长回复**折显示不折数据**（气泡里折叠，正文/上下文/导出都是全文）
- 断流**看得见**（断在第几字、已吐出来的保留）
- **手动续写**（`POST /api/messages/:id/continue`）

## v0.21.4 · 2026-11-23

- **撤回**真的撤回（占位、正文剥离、2 分钟窗口只管自己发的）
- provider 返回 423 时不再冒充「vault 锁着」，明说「钥匙不对」

## v0.21.3 · 2026-11-23

- 气泡不再假显示「识图中…」（按当前档位决定是否显示/可重试）

## v0.21.2 · 2026-11-23

- `max_tokens` 被供应商判超限时**自动降到上限重试一次**

## v0.21.1 · 2026-11-23

- 视觉能力（`supports_vision`）可写：识图 self 档真正能用
- 成本页加「重置」
- 文件审计的「谁」不再显示 ULID

## v0.21.0 · 2026-11-23

- **识图四档**（off / vlm / self / both）+ 能力回退 + 单轮多图 + 失败可见
- 工具预算**去掉硬顶**（上限可配）

## v0.19.1 · 2026-11-23

- **用途档**：门控 + 摘要用便宜模型，聊天不受影响
- 模型 404 的兜底（主档一次 + 轮级闩锁）

## v0.19.0 · 2026-11-23

- **模型档位**：聊天头一键切「高档 / 省电」，整群一次生效
- 思考等级可自定义，省电档可单独配

## v0.18.1 · 2026-11-23

- **工作区抽屉**：右栏「成员 / 文件」两页签，聊天时就能翻 agent 的 `self/`

## v0.18.0 · 2026-11-23

- 消息里的 `self/…` `shared/…` `extra/…` 变**可点的 chip**，点开右侧预览
- `.html` / `.svg` 只给下载不给预览；流式期间不渲染 chip

## v0.17.2 · 2026-11-23

- **pdf 文本抽取**：`read_file` / `read_attachment` 读到 pdf 自动抽文本（中文可抽），带缓存

## v0.17.1 · 2026-11-23

- **`grep_file`**：按正则找「哪个文件第几行」，带 ReDoS 三层防护

## v0.17.0 · 2026-11-23

- agent 有了 `stat` / `append_file` / `if_match`（改文件不用重写全文）
- 设置 → 数据 →「文件审计」列表

## v0.16.1 · 2026-11-23

- 记忆规矩从「说话约束」里拎出来单独一段、往前挪

## v0.16.0 · 2026-11-23

- **便携整包**：自带 `node.exe` + 生产依赖，解压双击 `start.cmd` 就能跑

## v0.15.2 · 2026-11-23

- 「记得的」和「忘掉的」分成两个数显示，不再对不上

## v0.15.1 · 2026-11-22

- 输出被截断**看得见**（气泡标「被输出上限截断」）
- 记忆规矩写进系统提示；反思产出的操作流水不再进长期记忆

## v0.15.0 · 2026-11-22

- **agent 发布区**：A 往 `shared/agents/<发布名>/` 写、B 只读，同群自动出一条交接提示
- 发布名创建时分配、配额按 agent 单算

## v0.14.11 · 2026-11-22

- 一个 agent 只有**一条私聊**（再建会复用）
- 会话段可**归档 / 取消归档**；聊天标题旁 **✎** 能改名/备注

## v0.14.10 · 2026-11-22

- **工具预算可配**（单次读 / 每轮读 / 工具轮数），一键「省钱模式」
- 长文档读得完了（`limit:0` 读到预算为止，单文件 16MiB）

## v0.14.9 · 2026-11-22

- **空闲自动锁**从写死改成设置项：5 / 10 / 30 / 60 分钟 / 从不上锁

## v0.14.8 · 2026-11-22

- 模型「工具跑完、思考写完、正文空」时**自动催一次**；催了还空就老实标「这轮没说话」

## v0.14.7 · 2026-11-22

- **单轮回复超时**从死常量变全局设置（默认 60 秒，0 = 不设，上限 1 小时）

## v0.14.6 · 2026-11-22

- **额外只读区**：把本机目录挂给 agent 读（`extra/<别名>/…`）
- 修掉 @ 按钮和两处「看着能用其实坏了」

## v0.14.5 · 2026-11-22

- **共享区（用户侧）**：上传 / 浏览 / 预览 / 下载 / 软删；聊天里勾「放共享区」发送后才公开
- agent 对共享区只读

## v0.14.4 · 2026-11-22

- L3 core 三块上限调整成 800 / 2500 / 1500；堵住 persona 的两条绕过路径

## v0.14.3 · 2026-11-22

- 保存资料不再把头像清掉
- 左栏「归档文件夹」能点开了
- 加夜间主题

## v0.14.2 · 2026-11-21

- 布局两条拖拽 + 两张浮层；档案卡加「打开工作区」
- 头像链路修复

## v0.14 · 2026-11-21

- **agent 文件能力**：沙盒路径、8 个文件工具、索引、围栏、长回复兜底（schema v10）

## v0.13.5 · 2026-11-21

- **幻觉传染围栏**（`UNTRUSTED`）+ persona 只读不变量

## v0.13.4 · 2026-11-21

- 占位消息**三态化**（pass / noop_with_trace / empty_completion）
- 承诺检查、epoch 可验、`why.epoch` 快照、附件级占位判据、表情归一化口径

## v0.13.3 · 2026-11-21

- 表情命名空间**归一化**（全角/大小写/NFKC）+ 冲突冻结与自愈

## v0.13.2 · 2026-11-21

- 抽签驱动源修正（静态段不再每轮变）、tool-only turn 不留空气泡、写入侧不变量

## v0.13.1 · 2026-11-21

- 排序稳定（静态段缓存不再全失效）、表情不被识图抓走、label 只挡结构破坏

## v0.13 · 2026-11-21

- **表情库**：加图 + 一句描述（≤20 字节），agent 只看描述不看图；`send_sticker` 工具
- 用户发和 agent 发走同一条通道

## v0.12 · 2026-11-21

- **刹车总开关**：聊天区头部红按钮，整个会话的 agent 立刻闭嘴；持久化，可设定时恢复

## v0.11.2 · 2026-11-21

- 手机端能返回（系统返回手势也认）
- 会话分组（私聊 / 群聊，折叠时未读顶到组标题）
- 模型下拉缓存、参数注释、成员档案卡

## v0.11.1 · 2026-11-21

- **工具调用折叠卡片**（「已调用工具 ⌄」）
- 标题改成 PodChat

## v0.11 · 2026-11-21

- **用户资料卡**（名字/头像/自我介绍，会交给 agent）
- **群 / 私聊编辑**（改名、换头像、增删成员）
- L3 瘦身（`user` 块搬进 L2）

## v0.10.1 · 2026-11-20

- 千问第五轮 8 个真窟窿（含抽签元数据落库，schema v7）
- 可抄地址里过滤虚拟网卡

## v0.10 · 2026-11-20

- **局域网访问模式**：设置 → 安全 打开（要重启），手机/平板同 Wi-Fi 能连
- 强制访问令牌 + 爆破限流 + DNS rebinding 挡板；局域网模式下 mock 接口自动关闭

## v0.9 · 2026-11-20

- **成本单价快照**：每笔账存当时的单价，改价目不动历史

## v0.8 · 2026-11-20

- **联网搜索**：`web_search` / `web_fetch` 两个工具，与会话模型解耦

## v0.6.3 · 2026-11-20

- 点「新会话」真的打开新会话（会话段时间线）
- 清掉一批测试写进生产库的垃圾

## v0.6.2 · 2026-11-20

- 修掉「说记账其实没记账」那一族（`usage` / 计费口径）

---

## 更早的版本

`v0.1`–`v0.6.1` 没有独立 changelog；`v0.7`（识图：配一个视觉模型给图片写描述）也没有单独一篇，
它的能力在 **v0.21.0 的「识图四档」**里重做过一轮。

**P0 / P1 / P2a / P2b 与成本面板**（v0.1–v0.6）打的是地基：三种 provider、流式回复与串行队列、
群聊发言策略、硬刹车、三层记忆 + 检索、摘要与反思、成本账本、导出与备份。

---

## 读法

- 想知道**某一版为什么这么改 / 踩了什么坑**：进 `docs/changelogs/CHANGELOG-<版本>.md`
- 想知道**现在缺什么**：`docs/KNOWN-ISSUES.md`（边界）+ `README.md` 的「还没做的」+ `docs/handoff/HANDOFF-*.md`（最新一份交接）
