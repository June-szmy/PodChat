# podchat 新会话接手清单

> 更新于 2026-12-29 · by 知鱼
> ★★★ **最新交接 → [handoff/HANDOFF-20261229-v1.20.3.md](handoff/HANDOFF-20261229-v1.20.3.md)**（v1.20.3 = 多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传（PLAN v3 定稿，3 轮三方评审 3/3 全员「能」，零 DB schema 变更维持 v15、零新增 npm 依赖，158 路由 / 55 设置声明 / 21 工具均不变）。针对小咪 `kimi-k3.2-flash-eco` / `open-design` 26 跳复读 48 字结论并连调 24 次工具（`tokens_in=769,459`、`157.4s`）问题落地 3 项修复：① 新建 `core/loop-guard.ts` 接入 `core/turn/tool-loop.ts`，工具执行前拦断「归一化 `>= 24` 字紧邻重复正文 + 仍发工具调用」与「连续 3 次同参同工具调用」（零副作用），补齐规则 B 提前 `break` 切段自洽与终态无工具跳重复正文去重，透出 `body.loop_guard` 诊断；② `StreamRequest` 增 `toolChoice?: 'auto' | 'none'` 并映射 4 家 Provider（OpenAI / Anthropic / Gemini 保留 `tools`，Ollama 省略 `tools`），`tool-loop.ts` 以单跳瞬态标志 `nextHopNoTools` 在 `budgetNoticeSent`、`emptyNudges` 与规则 B 无正文收尾跳硬禁工具并设入口防偷调硬闸，同步修补 `budgetNoticeSent` 在 `useNativeToolRole` 下的前跳正文上下文断层；③ `openai-compat` 同轮多跳在单跳 `4,096` 字 / 整轮 `12,000` 字双上限下内存回传 `reasoning_content`（跨 adapter 隔离、`ctx.messages` 只追加不改写经 `projectMessagesForHop` 出站投影），并配 4 个正交错误分类器与双单调开关 400/422 精准降级（排除上下文超长，最多 2 次分步重试）；`core/turn.ts` 1,495 行（`<= 1,500`）。新增 `accept-tool-loop-guard` 24 项（`A(4)+B(4)+C(2)+D(7)+E(7)`），全量 **167 套 / 5191 项全绿**（450.4s），`dist` 已重启至 `v1.20.3`（`pid=98000`，schema v15，已解锁）；已打包签名并发布 GitHub release `v1.20.3`（只挂 zip，便携包 33/33）；未验证/已知边界：真实上游推理模型活体收敛率待线上复测、语义改写式复读由 `allowRounds` + `budgetNoticeSent` + `toolChoice: 'none'` 兜底、非标代理返 HTTP 500 或 200 内嵌错帧不触发 400/422 降级（E7 阴性对照）。后续线索保留 `v1.21.0` 视频理解待拍板开工。）
> 上一版：[handoff/HANDOFF-20261229-v1.20.2.md](handoff/HANDOFF-20261229-v1.20.2.md)（v1.20.2 = L3 记忆分类重组、去重治理与可调字数上限（DESIGN v2 定稿，2 轮前置讨论 + 2 轮三方终审 3/3「能」，六月拍板「按默认开」）：零 schema 变更（维持 v15）、零新增 npm 依赖。将 `persona` 从 L3 记忆块与展示层 6 处全链路剥离（回归 Agent 人设字段，保留在全局 8,000 字同池总控内），L3 收敛为 `relation`（关系沉淀）+ `rules`（纠偏守则）两块零迁移；新增 `core/core-limits.ts` 唯一校验源与 `settings['memory.core_limits']`（默认 `800 / 2500 / 1500`，单块顶 `4000`，`persona` 下限 `1`，L3 块可设 `0` 禁用不删存量，`BEGIN IMMEDIATE` 事务部分更新 + `version` / `409 VERSION_CONFLICT`）；新增 `GET/PUT /api/memory/core-limits`（`routes-snapshot.json` 156→158）与 `/api/bootstrap` 透出，`PUT /memories/core/persona` 返 `400`，`PUT /api/agents/:id` 按 `normEol` 未改人设放行其他字段；根治人设重复与双注入（删催写句、空块不注入、`searchSegment()` 传 `excludeTiers: ['L3_core']` 覆 FTS/LIKE/tags、`checkCoreDedupe` 写入后轻量软提示）、修复 `readCoreBlocks()` 读时 `.slice` 截断、`rollbackCoreBlock()` 正文与 FTS 单事务同步、`tool-loop.ts` `memory_op` `layer: 'L3'`，并接入动态 `buildMemoryTools()` 守住三态 21 工具 `< 2600` 字基线；前端新增 `lib/corelimits.ts`、`CoreLimitsCard`（删 `PERSONA_LIMIT`，`settings-decls.json` 同步）并同步 `CONFIG.md`（10/10）与 `TOOL-PROMPTS.md`。新增 `accept-l3-memory-reorg` 20 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.2`（`pid=37216`，已解锁）；已打包签名并发布 GitHub release `v1.20.2`（只挂 zip，便携包 33/33）；未手测：浏览器 `CoreLimitsCard` 表单、超限标红与 `MemoryBody`/`WhyPanel` 展示。下一步准备 `v1.21.0` 视频理解基线复核与开工前报告。）
> 上一版：[handoff/HANDOFF-20261229-v1.20.1.md](handoff/HANDOFF-20261229-v1.20.1.md)（v1.20.1 = 会话段交互精简、已归档段查看拦截与安全删除（DESIGN v2 定稿，2 轮三方终审 3/3「能」，六月拍板「按默认开」）：零 schema 变更（维持 v15）、零新增 npm 依赖。前端撤掉 `writeTarget` / 落点切换与「新会话」按钮，改为顶部段切换器与左侧会话右键「新建会话段」并存；新增 3 态发消息路由 `resolveSendSessionId`（`default` / `explicit` / `blocked`）与 `sessionsReqSeq` 防并发乱序，已归档段点击仅弹提示拦截查看、保留取消归档（自动切入）与「删除」（`DeleteSessionConfirmModal` 二次确认）。后端新增 `DELETE /api/sessions/:id`（`routes-snapshot.json` 155→156）、`deletingSessions` 竞态锁、`chat.seq_floor.<chatId>` 单调水印防外部游标倒退、单事务删 `messages_fts → messages → sessions` 并保留 `cost_ledger`/`memories`/`vision_cache`/`data/blobs/`，以及 `retry`/`continue` 对已归档段拒 `409 SESSION_ARCHIVED`；同步放宽 `accept-image-gen` `F-01` 路由数为 `>= 155`。新增 `accept-session-ux-delete` 18 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.1`（`pid=68412`，已解锁）；已打包签名并发布 GitHub release `v1.20.1`（只挂 zip，便携包 33/33）；未手测：浏览器会话段菜单、归档拦截提示与删段确认浮层。紧接推进 `v1.20.2` L3 记忆分类重组、去重治理与可调字数上限。）
> 上一版：[handoff/HANDOFF-20261229-v1.20.0.md](handoff/HANDOFF-20261229-v1.20.0.md)（v1.20.0 = 多模型候选生图与最小形态按日预算硬闸（DESIGN v5 定稿，5 轮三方终审 3/3「能」，六月拍板整版 3 批齐发）：零 schema 变更（维持 v15）、零新增 npm 依赖。独立导出 `IMAGE_GEN_TOOLS` 与 `imageGenToolsIfReady()` 守住 21 工具基线（多就绪候选时动态注入白名单 `model` 与单行 `note`，单候选省略零额外 token；非法/停用 `model` 返 `UNKNOWN_IMAGE_MODEL` 不预占不记账）；新建 `core/imagegen.ts`、`providers/imagegen.ts`（OpenAI Images + Gemini 原生 `generateContent` / Imagen `:predict`，共享 `resolveHeaders` + OAuth2 401 单次刷新，外链 `url` 拉图走 `outboundFetchWithCleanup` `minRing: 2` + 流式上限截断 + 魔数验真拒收 SVG/HTML）与 `core/daily-budget.ts`（零 Schema 沿用 `cost_ledger.kind='other'` + `image_gen:v1` 前缀、`inFlightLeases` 按 `dateKey` 隔离跨午夜、失败欠账 `stickyDebt` 原子落盘 `data/budget-sticky-debt.json`、对话侧单跳 `512 tokens` 输出预留上限保守预占 + 每跳流式前轻量重查、生图侧按选中候选单价 + 全局日张数硬闸与零价候选强制绑定 `maxPerDay >= 1`）；`tool-loop.ts` 按四阶段事务边界落 `kind:'image'` 原图消息（含 `roundToken`、`body.generated` 与预填 `body.imageText`，`visioninline.ts` 跳过自动 inline 防 N 倍喂图）并触发外部终态事件；新增 6 条路由（`routes-snapshot.json` 149→155）与前端 `ImageGenCard.tsx` / `DailyBudgetCard.tsx`（`settings-decls.json` 53→55），`CONFIG.md` 10/10。新增 `accept-image-gen` 32 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.0`（`pid=95172`，已解锁）；已打包签名并发布 GitHub release `v1.20.0`（只挂 zip，便携包 33/33）；未手测：真实上游生图与前端多候选表单 UI、v1.19.0 首次设密引导卡、v1.18.0 DSH 宿主 B4 联调。并行同步完成 `v1.21.0` 视频理解设计稿 v4（4 轮三方终审 3/3「能」、28 项硬断言，零业务代码），待六月拍板后定稿开工。）
> 上一版：[handoff/HANDOFF-20261229-v1.19.0.md](handoff/HANDOFF-20261229-v1.19.0.md)（v1.19.0 = 便携版二期（原 R7，DESIGN §B v3.1 定稿，v1.14.0~v1.19.0 路线图 9/9 收官）：零 schema 变更（维持 v15）、零新增 npm 依赖。服务端 `main.ts` 生成 32B 随机 `shutdownToken` 写 `.runtime.json`（不经 GET/日志泄露），实现单飞 `gracefulShutdown`（8s 看门狗、503 拒新但放行 `/api/health` 与 `/api/shutdown`、空闲 API 停机留 120ms flush 窗口防并发 TCP reset、立即唤醒 `/wait` & `/events/wait` 返回 `interrupted`、停 `autolockTimer` 与 `stopExtSweepers`、2s 排空在途回合与 `cost_ledger` 后再 `abortAllActiveChats` + 300ms 收尾、强断 WS、`Promise.race([app.close(), 2s])`、停机前临时归零 `PRAGMA busy_timeout = 0` 防外部读锁卡死主线程再跑 `PRAGMA wal_checkpoint(TRUNCATE)` 含 200ms 重试与 `WAL_CHECKPOINT_BUSY` 告警、删 `.runtime.json` 退出）；`routes/system.ts` 新增 `POST /api/shutdown` 三重安全门（回环 IP/禁反代头 + 严格回环 Host/拒任意 `Origin` 返 `403 FORBIDDEN_ORIGIN` + 常时比对 `shutdownToken`）；`vault.ts` 新增 `lock.needsSetup` 三键全缺失判定防老库误弹，前端 `App.tsx` `UnlockOverlay` 增首次设密引导卡；`launcher.mjs` 支持 `DATA_DIR > portable.json > ./data`、`--setup` 写配置、`--stop` 与 Ctrl+C 优先调 `/api/shutdown` 并以 10s 超时梯度等待（严格大于 8s 看门狗）；`pack-portable.mjs` 禁打 `.runtime.json` 与 `portable.json`。新增 `accept-portable-shutdown` 34 项（连跑 3 轮 34/34 零抖动），全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.19.0`（`pid=64872`，已解锁）；已打包签名并发布 GitHub release `v1.19.0`（只挂 zip，便携包 33/33），同步完成全仓历史文档状态漂移清理与 `todo/TODO.md` 新路线图重排；DSH 宿主未重启（v1.18.0 B4 待六月手动重启联调）。）
> 上一版：[handoff/HANDOFF-20261229-v1.18.0.md](handoff/HANDOFF-20261229-v1.18.0.md)（v1.18.0 = PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（DESIGN v5.1 定稿，3 轮群评审 3/3「能」，六月拍板外部↔外部互 `@` 默认关、自 `@` 永久关）：零 schema 变更（仍 v15）、零新增 npm 依赖。服务端新建 `core/atomic-store.ts`（FIFO 串行队列 + 原子写，复用重构 `core/ext-media.ts`）、`core/ext-msg-quota.ts`（独立日写限 `external.msg_per_day` 默认 500）、`core/ext-events.ts`（终态事件总线，补齐 `turn.ts` `pass`/早退 error/长回复文件卡、`tool-loop.ts`、`api/ext.ts`、`routes/chats.ts` 与单群 `/wait` 事件化）与 `core/ext-wake.ts`（A5 四道防回声硬门：`hasUserAnchor` / `!chatSafeMode` / `SERVER_MAX_AGENT_HOPS=3` / 60s 5 次频控，加有锚点 6 轮跨轮硬顶与 `external.allow_ext_to_ext_wake` 默认关）；`api/ext.ts` 新增跨群聚合长轮询 `GET /api/ext/events/wait`（强制 `cursors`/`cursors=init` 不碰服务端 `cursors` 表、先挂监听再初扫零漏事件、`ownProse` 剥引用、`wakeOnly` 压制推游标、8 并发上限 `429 EXT_TOO_MANY_WAITS`）；前端 `ExternalTab.tsx` 新增 `msgPerDay`、`allowExtToExtWake` 并将 `mentionPassthrough` 标「当前预留，暂未生效」；清理 `turn.ts` 与 `stream-hop.ts` 重复的 `describeStreamDebug` 副本（保持 1482 行 ≤ 1500）；配套独立插件仓 `dsh-podchat-ext` 升至 **2.0.0**（已推送 `773abf8` / tag `v2.0.0`，新增 `lib/wake-{store,outbound,dsh,runner}.js`、默认全关、方案 X/Z 防双发、`.wake.lock` 单实例锁、DSH 常驻绑定与崩溃恢复，自测 **105/105 全绿**）。新增 `accept-ext-events-wait` 28 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.18.0`（`pid=88128`，已解锁）；已打包签名并发布 GitHub release `v1.18.0`（只挂 zip，便携包 33/33）；DSH 宿主未重启，待六月手动重启 DSH 做 B4 单群联调。）
> 上一版：[handoff/HANDOFF-20261226-v1.17.7.md](handoff/HANDOFF-20261226-v1.17.7.md)（v1.17.7 = 触屏端气泡「⋯」底部抽屉 Bottom Sheet（快车道小补丁，按六月选定方案 B）：`bubbleTouch.ts` 新增码点安全纯函数 `formatSelectionPreview(text, maxChars=48)`；`ContextMenu.tsx` + `ContextMenu.module.css` 新增可选 `sheet?: boolean` 与 `headerText?: string`，`sheet` 模式跳过 `clampMenuPos` 与 inline 坐标、固定贴底（`max-width: 560px` / `max-height: 75dvh` / `safe-area-inset-bottom` / 160ms `sheetSlideUp` / 44px 触控行 / 拖动条 / 已选摘要头 / 独立「取消」按钮），挂载/归还焦点与键盘方向键切项均传 `{ preventScroll: true }` 且只查 `button[role="menuitem"]`，桌面浮窗路径不变；`MessageBubble.tsx` 新增 `clearSelectionIn(el)` 仅清除本气泡内选区以立刻收起系统原生选字浮条与蓝水滴，触屏 `.footer` `⋯` 按钮先快照选区并清本气泡选区再以 `sheet: true` 唤起底部抽屉，桌面右键与键盘 `Shift+F10` 维持浮窗。`accept-ux-prompt` 33→36 项，全量 167 套 / 5191 项；schema 仍 v15；dist 已重启至 v1.17.7（`pid=107044`）；已打包签名并发布 GitHub release v1.17.7（只挂 zip，便携包 33/33）。）
> 上一版：[handoff/HANDOFF-20261226-v1.17.6.md](handoff/HANDOFF-20261226-v1.17.6.md)（v1.17.6 = 便利性、移动端选区与提示词优化批 3（#4 工具/表情瘦身 + #5 `systemParts` 单真源静动态分块与空摘要/空黑板省略）：21 个工具完整保留名与参数结构、总字数 `3,936 → 2,149`（`-45.4%`，其中 `view_image` `550 → 113` 字），静态表情 `tail + omitted` `607 B → 285 B` 且别名行改紧凑括号（30 条再省 ~450 B）；`summarySegment()` 省略空摘要与私聊/空群黑板；`providers/types.ts` 新增 `SystemPart` 与单真源 helper（`makeSystemMessage` / `appendSystemDynamic` / `updateSystemDynamic` / `renderSystemText`），`turn.ts` 两处运行时改写全面收口、无动态块按需新建 `[1]`、清空即删防 Anthropic 空 block 400，`anthropic.ts` 拆静/动态 block 仅给静态块挂 `cache_control`（总断点 2/4），`openai.ts`/`gemini.ts`/`ollama.ts` 统一由 `renderSystemText` 派生确保跨 Provider 逐字节等价。`accept-ux-prompt` 22→33 项、`accept-provider-anthropic` 26→29 项，全量 167 套 / 5191 项；schema 仍 v15；dist 已重启至 v1.17.6；已打包签名并发布 GitHub release v1.17.6（含 v1.17.5，只挂 zip，便携包 33/33）。）
> 上一版：[handoff/HANDOFF-20261226-v1.17.5.md](handoff/HANDOFF-20261226-v1.17.5.md)（v1.17.5 = 便利性、移动端选区与提示词优化批 1+2（#1/#2/#3/#6/#7/#8）：`context.ts` 自我介绍去审讯感、发布区与文件两条重复防注入合并为不缩水单句、群聊转述微调、检索段后缀压成 `（推断）`/`（导入·未核实）`，群聊骨架下界放宽至 800；`ChatView.tsx` 顶栏「···」菜单新增导出当前会话（主点 MD + 同行 `HTML`/`JSONL`，`resolveExportTarget` 标明目标段名与 `all` 聚合区分）；`MessageBubble.tsx` + `bubbleTouch.ts` 撤除气泡正文 500ms 长按、`onContextMenu` 按事件来源分流（`mouse`/`pen` 始终拦截、`touch` 放行原生选字）、非图片附件补 `onTouchCancel`、气泡 `.footer` 新增触屏常显轻量 `⋯` 按钮（`onPointerDown preventDefault` + 同气泡 `selectionchange` `clearedAt` 1500ms 选区快照保底）；`exporter.ts` `toHtml` 对齐 `exportBody` / `¥` 费用 / `<details>` 思考过程并完整转义；`tools.ts` `memory_search` 返回增中文 `sourceLabel`；顺带清债删 `FilesPanel.module.css` 废弃菜单死样式、复用 `isAttachmentActionPath`、抽 `localProbe.ts` 修复失败锁死。新增 `accept-ux-prompt` 22 项 + `accept-export` 26→29 项，全量 167 套 / 5191 项；schema 仍 v15；紧接推进 v1.17.6（#4/#5），暂未打包。）
> 上一版：[handoff/HANDOFF-20261223-v1.17.4.md](handoff/HANDOFF-20261223-v1.17.4.md)（v1.17.4 = #5 文件消息卡 5a + 5b：`MessageBody.attachments` / `Attachment` 增可选 `path`（只给 agent `send_file` 与长回复兜底写）；新增只读 `GET /api/attachments/preview?message&index&chat`（共享 preview 限流 30 次 / 10 秒、校验全 404、只看落盘扩展名、无后缀 / `.html` / `.svg` fail-closed 只给下载），`previewTarget` 两源共用、`trimIncompleteUtf8Tail` 修 64KiB 截断碎字、`resolveBlobAny` + 旧 `/api/blobs/:hash` 仅 full 的 additive 兜底；前端 `RailContent` 四态（无 fallback）+ `openBlobPreview`，两源共用 `PreviewBody` / `PreviewView`，path 源顶部「原文件（可能已更新）」、A7 失效只显示「原文件已删除」不降级快照，文件卡 `<button>` 点击进右栏，`attachmentOpenTarget`；5b 新增共用 `FileActionMenu`，聊天文件卡右键 / 长按 / 键盘三入口给预览 / 打开 / 打开文件位置 / 复制路径 / 塞进输入框且无删除，blob-only 仅预览 / 下载，`!isLocal` 打开类禁用「只在跑 PodChat 那台电脑上有效」，FilesPanel 删除（进回收站）保留；手测 B-1（同 path 预览已开时再点同一张卡不重读盘）已修（`PreviewBody` effect 依赖 `[key, source, activeChatId]`）；新增 `accept-file-preview` 18 项（5a 16 / 5b 2），全量 167 套 / 5191 项；schema 仍 v15；已打包签名并发布 GitHub release v1.17.4（只挂 zip，便携包 33/33）。）
> 上一版：[handoff/HANDOFF-20261223-v1.17.3.md](handoff/HANDOFF-20261223-v1.17.3.md)（v1.17.3 = #2 会话标题置顶 + #3 气泡悬停完整 `YYYY-MM-DD HH:MM:SS` / 纯表情补常驻时间 / 复制 Markdown 用 `displayedAt` + #6 抽签首槽避让：静态段最前 `## 当前会话`、删 `## 说话约束` 旧标题从句、图例紧随标题行后、标题整份只出现一次；三条气泡渲染路径共用 `HoverTime` / `MessageTimeText`，`.time` 带 `tabIndex=0` 与完整 `title` / `aria-label`；`lastDeliveredSpeakerId` 按 chat 全历史只读查询，只避让自动池首槽、候选池 / 权重 / 人数不变，`pick_json` 可选 `lastSpeakerId` / `lastSpeakerFallback`；新增 `accept-message-ux` 12 项 + `accept-last-speaker` 14 项，全量 167 套 / 5191 项；schema 仍 v15；待发布（未打包）。）
> 上一版：[handoff/HANDOFF-20261223-v1.17.2.md](handoff/HANDOFF-20261223-v1.17.2.md)（v1.17.2 = `messages.completed_at`（schema v15）+ 历史消息时间戳进上下文：终态时刻由 `updateMessageStatus` 写、旧行不回填 NULL 回退 `created_at`；上下文历史 `[YYYY-MM-DD HH:MM:SS]` / agent 答句 `[开始 → 完成]`、静态段顶部图例、原文窗预算按格式化后全文；新增 `accept-message-time` 18 项，全量 167 套 / 5191 项；待发布（未打包）。）
> 上一版：[handoff/HANDOFF-20261223-v1.17.1.md](handoff/HANDOFF-20261223-v1.17.1.md)（v1.17.1 = `memory_search` 切词修复：`extractKeys` 复合技术串预提取、ASCII 原词 + 驼峰子词、CJK 分桶、按段轮询配额；`accept-goldset` 30 → 42 项（GOLD 20 → 28），全量 167 套 / 5191 项全绿，已打包签名并发布 GitHub release v1.17.1（只挂 zip，便携包 33/33）。）
> 上一版：[handoff/HANDOFF-20261222-v1.17.0.md](handoff/HANDOFF-20261222-v1.17.0.md)（v1.17.0 = R6a `web_fetch` 本地直连：`OutboundContext.minRing` 强公网护栏与 `TARGET_RING_BLOCKED`、hop-0 字面量硬拒与直连全跳 per-chain guardedLookup、新增 `core/html-extract.ts` 单遍字符状态机、解压后 2 MiB 流式硬截断 + `reader.cancel()`、64 KiB 字符集嗅探、7 种文本 MIME 白名单、`recordZero` 0 元账本、`fetchMode` / `localFetchForceDirect` 设置页与代理信任警告；全量 167 套 / 5191 项全绿，设置页 UI 已手测，已提交推送并打包签名发布 GitHub release v1.17.0（只挂 zip，便携包 33/33）。
> 上一版：[handoff/HANDOFF-20261220-v1.16.1.md](handoff/HANDOFF-20261220-v1.16.1.md)（v1.16.1 = R4b 外部 Agent 发图：新增 `core/ext-media.ts` 单锁原子配额与落库优先防丢图协议 + `initExtMedia()` 启动崩溃恢复、`external.image_enabled` 默认关独立开关与 `0=不限` 受 500 硬顶约束、独立流式作用域 `POST /api/ext/uploads/image` 5 MiB 截断与魔数硬拒 SVG、带图发送与附件脱敏白名单、共享 `runEntryVision` 入场视觉联动、前端 `ExternalTab.tsx` 面板与 `EXTERNAL-API.md`/`CONFIG.md` 同步）。
> 上一版：[handoff/HANDOFF-20261220-v1.16.0.md](handoff/HANDOFF-20261220-v1.16.0.md)（v1.16.0 = R4a 外部通道在线心跳：新增 `core/ext-presence.ts` 统一 35s 短租约制 + 5s 巡检与边沿 WS `ext_presence` 广播、`POST /api/ext/heartbeat` 续租与读限流、`/wait` 主动断连 `<= 1s` 下线与 240s NAT 半开 36s 必翻离线、`GET /api/ext/chats` / `GET /api/bootstrap` 在线态与前端右侧成员栏绿/灰圆点）。
> 上一版：[handoff/HANDOFF-20261220-v1.15.1.md](handoff/HANDOFF-20261220-v1.15.1.md)（v1.15.1 = 快车道实机排障补丁：修复 Vertex AI 端点拉取模型列表 404，`providers/gemini.ts` 新增 `resolveGeminiListModelsBase` 剥离 `/projects/.../locations/...` 切 `v1beta1/publishers/<pub>`、翻页上限 3→10 页并置顶 `gemini-*`，真实 GCP Service Account 实测拉出 39 个模型）。
> 上一版：[handoff/HANDOFF-20261220-v1.15.0.md](handoff/HANDOFF-20261220-v1.15.0.md)（v1.15.0 = Google Cloud ADC / OAuth2 认证模式：`providers/google-auth.ts` 零新依赖 RS256 JWT / `refresh_token` / 受控 `adc_file` + 全量指纹 + 代际号防上锁竞态 + 无环 `providers/config.ts`、`outbound.ts` `'oauth_token'` 代理兼容、`gemini.ts` `resolveHeaders` 覆盖四入口与 Vertex 404 不误报、非 `api_key` fail-closed 脱敏、前端 `ProvidersTab` + `gemini-auth-helpers.ts` 与 `CONFIG.md` 同步）。
> 上一版：[handoff/HANDOFF-20261220-v1.14.1.md](handoff/HANDOFF-20261220-v1.14.1.md)（v1.14.1 = 卫生与结构插空批：`AgentsTab` 拆解为 482 行 + `settings/agents/` 子组件与纯函数层、冲突表情组告警筛选与改名、群顶栏「跟随全局」可点击轻徽章、`dto.formatAgentDisplayName` 统一外部 Agent 标注、`RISK-ASSERTIONS` `#52~#59` 合并与过时文档核销）。
> 上一版：[handoff/HANDOFF-20261220-v1.14.0.md](handoff/HANDOFF-20261220-v1.14.0.md)（v1.14.0 = 归档文件夹删除整个已归档会话、删除态锁与 `brakeEpoch` 保留、群级记忆级联硬删、归档 `0→1` 精确中止、`reflect`/`summarize` 事务复验防 TOCTOU、`/wait` `chat_gone` 早退与前端 `reconcileActiveChatOnBootstrap` 退避）。
> 上一版：[handoff/HANDOFF-20261219-v1.13.1.md](handoff/HANDOFF-20261219-v1.13.1.md)（v1.13.1 = 上下文去重与前缀稳定、原生 Gemini/Anthropic 合并换行、纯表情头像与 `me` 同步、旧归档段按需拉取/翻页/WS 隔离与计数统一、聊天气泡时间 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`）。
> 上一版：[handoff/HANDOFF-20261219-v1.13.0.md](handoff/HANDOFF-20261219-v1.13.0.md)（v1.13.0 = Gemini / Anthropic 原生 Provider Adapter、`openai-compat` `thought_signature` 透传、`cost.ts` 缓存写扣减修正、原生 Vision、搜索超时与路径提示）。
> 上一版：[handoff/HANDOFF-20261218-v1.12.0.md](handoff/HANDOFF-20261218-v1.12.0.md)（v1.12.0 = R3b 出站代理配置、凭据信封加密与按 provider 覆盖）。
> 上一版：[handoff/HANDOFF-20261214-v1.11.0.md](handoff/HANDOFF-20261214-v1.11.0.md)（v1.11.0 = R3a 出站请求统一收口 + C13 刹车第三道闸在途断流）。
> 上一版：[handoff/HANDOFF-20261213-v1.10.0.md](handoff/HANDOFF-20261213-v1.10.0.md)（v1.10.0 = R2b 工具调用残渣解析恢复执行 + 通用审计写入器 + 供应商开关复选框）。
> 上一版：[handoff/HANDOFF-20261213-v1.9.4.md](handoff/HANDOFF-20261213-v1.9.4.md)（v1.9.4 = R2a 纯结构重构与流式性能优化：`core/turn.ts` 拆出 `core/turn/{types,stream-hop,tool-loop}.ts`、流式残渣增量守卫 `createStreamResidueGuard()` 收口 O(N²)、10 套源码正则迁至 `turnSource()`、`CONFIG.md` 同步）。
> 上一版：[handoff/HANDOFF-20261212-v1.9.3.md](handoff/HANDOFF-20261212-v1.9.3.md)（v1.9.3 = R1.5 插空池五件：`turn.ts` 两处声明瑕疵 / `extension` 合并补 tags·importance / health 报身份 + 启动器比身份 / 配置真源表 / zcode 桥 diff）。
> 上一份：[handoff/HANDOFF-20261212-方案定稿.md](handoff/HANDOFF-20261212-方案定稿.md)（剩余工作方案 v3 定稿：2 轮群评审 2/2「能」、阻塞项 0；R1.5 的出处）。
> 上一版：[handoff/HANDOFF-20261211-v1.9.2.md](handoff/HANDOFF-20261211-v1.9.2.md)（v1.9.2：两个大文件拆开 / 残渣连续计数 / `wait` 实测 —— 路由 3524→43 行编排 + 11 域、设置页 5029→8 行壳 + 16 文件、`streakAfter` + 告警阈值 3、`timeoutSec` 逐档生效）。
> 上一版：[handoff/HANDOFF-20261210-v1.9.1.md](handoff/HANDOFF-20261210-v1.9.1.md)（v1.9.1：口令口有闸 / 解锁不卡站 / 搜索超时不丢命中 / 成员名单不再被截 —— 失败限流共用计数、scrypt 异步 + 整段单飞、grep 增量回传、`members` 独立段）。
> 上一版：[handoff/HANDOFF-20261208-v1.8.0.md](handoff/HANDOFF-20261208-v1.8.0.md)（v1.8.0：外部身份当自动化用 —— 读路径分出「已定稿 / 还在写」，新增 `wait` / `agents` / `me.files`；插件 1.2.0）。
> 上一版：[handoff/HANDOFF-20261208-v1.7.5.md](handoff/HANDOFF-20261208-v1.7.5.md)（v1.7.5：外部 agent 能改名 / 改 handle / 删除了 —— 服务端本来就能，补的是「外部」页签的入口）。
> 上一版：[handoff/HANDOFF-20261207-v1.7.2.md](handoff/HANDOFF-20261207-v1.7.2.md)（v1.7.2：外部 agent 的话带 `【名字·外部】` / 「现在」块也标 / 可抄地址过滤 TUN 段）。
> 上一版：[handoff/HANDOFF-20261207-v1.7.1.md](handoff/HANDOFF-20261207-v1.7.1.md)（v1.7.1：外部改规则不再「假装成功」/ `inherit` 群拒写 / `rulesMode` 透出）。
> 上一版：[handoff/HANDOFF-20261206-v1.6.0.md](handoff/HANDOFF-20261206-v1.6.0.md)（v1.6.0：分档计价 / schema v13 / 用档价整单记账 / 账本记命中档）。
> 上一版：[handoff/HANDOFF-20261206-v1.5.1.md](handoff/HANDOFF-20261206-v1.5.1.md)（v1.5.1：外部钥匙 409 闸门 / 界面接住 / 列表默认过滤 / `me` 自报结构口 / 取钥匙脚本）。
> 上一版：[handoff/HANDOFF-20261206-v1.5.0.md](handoff/HANDOFF-20261206-v1.5.0.md)（v1.5.0：外部 agent 自助建群 / 后台温度开关 / 锁定那轮钉成断言 / `MAX_AGE_MS` 进不变量）。
> 上一版：[handoff/HANDOFF-20261205-v1.4.0.md](handoff/HANDOFF-20261205-v1.4.0.md)（v1.4.0：温度「不发送」/ 文件索引膨胀两层根因 + 回收 54 MB / 额外只读区大小写误判 / 前端 max_tokens 兜底）。
> 再上一版：[handoff/HANDOFF-20261203-v1.2.1.md](handoff/HANDOFF-20261203-v1.2.1.md)（v1.2.1：修 list_stickers 看不见清单外 / 静态清单固定 30 张）。
> 再上一版：[`handoff/HANDOFF-20261203-v1.2.0.md`](handoff/HANDOFF-20261203-v1.2.0.md)（**v1.2.0**：间隔线工具名 / 表情全集可查 / `memory_grep` / rethink 上限；schema 仍是 12）。
> 再上一版：[`handoff/HANDOFF-20261203-v1.1.0.md`](handoff/HANDOFF-20261203-v1.1.0.md)（v1.1.0：会话段滚动条 / 思考过程 / 发言间隔 / 连聊 N 轮 / 外部辅助管理 + 审计 / 六条工具缺陷）。
> 再往前：`handoff/HANDOFF-20261202-v0.25.0.md`（反馈五件 / 群规则 / 摘要 / 预设表情）、
> `handoff/HANDOFF-20261129-v0.23.0.md`（表情插进输入框 / 常驻按 uses / 分组学 B 站）、
> `handoff/HANDOFF-20261129-v0.22.1.md`（表情三件）、`handoff/HANDOFF-20261129-v0.21.21.md`（小嘎全库审查 68 条）。
> **`docs/handoff/` 是全部历史交接的文件夹**（含 `README.md` 索引）；根目录这一份是**当前现状总览**。
> **v1.0.0**（外部 agent 通道 / schema v12 / 正式版）→ **v1.0.1**（外部通道补线 + DSH 插件）→ **v1.1.0**（会话段滚动条 / 思考过程 / 发言间隔 / 连聊 N 轮 / 外部辅助管理 / 六条工具缺陷）→ **v1.2.0**（间隔线工具名 / 表情全集可查 / memory_grep / rethink 上限）→ **v1.4.0**（温度不发送 / 索引膨胀修复 + 回收 / extra 大小写 / max_tokens 兜底）→ **v1.5.0**（外部自助建群 / 后台温度开关 / 锁定可见断言 / MAX_AGE_MS 进清单）→ **v1.5.1**（外部钥匙 409 闸门 / 界面接住 / 列表默认过滤 / me 自报结构口 / 取钥匙脚本）。
> ★ **交接状态**：**167 套 / 5191 项全绿**（新增 `accept-tool-loop-guard` 24 项，账本以 `accept-count --write` 对账），代码基线 **`v1.20.3` / schema `15`**（`158` 路由、`55` 设置声明、`21` 工具、`core/turn.ts` 1,495 行；`dist` 已重启至 `v1.20.3` `pid=98000` 已解锁，已打包签名并发布 GitHub release `v1.20.3`（只挂 zip，便携包 33/33））；未验证项含 `v1.20.3` 真实上游推理模型活体收敛率复测、`v1.20.2` 浏览器 `CoreLimitsCard`/超限标红与记忆/WhyPanel UI、`v1.20.1` 会话段菜单与删段确认 UI、`v1.20.0` 真实上游生图与前端多候选表单 UI、`v1.19.0` 首次设密引导卡与 `v1.18.0` DSH 宿主 B4 单群联调；后续线索保留 `v1.21.0` 视频理解待拍板开工。

## 0. 交接状态（2026-12-29）

> ★ 这一段以前是 **v0.21.9 / v0.21.21 的快照**，2026-11-29 按现状重写；
>   2026-12-02 补 v0.25.0 / v1.0.0 / v1.0.1；**2026-12-03 按 v1.1.0 重写**；**2026-12-07 按 v1.7.2 / v1.7.3**；**2026-12-08 按 v1.7.4**；**2026-12-08 晚按 v1.8.0**；**2026-12-10 按 v1.8.1**；**2026-12-10 下午按 v1.9.0**；**2026-12-10 晚按 v1.9.1**；**2026-12-11 按 v1.9.2**；**2026-12-12 按 v1.9.3**；**2026-12-13 按 v1.9.4 / v1.10.0（by 知鱼）**；**2026-12-14 按 v1.11.0（by 知鱼）**；**2026-12-18 按 v1.12.0（by 知理）**；**2026-12-19 按 v1.13.0 / v1.13.1（by 知鱼）**；**2026-12-20 按 v1.14.0 / v1.14.1 / v1.15.0 / v1.15.1 / v1.16.0 / v1.16.1（by 知鱼）**；**2026-12-22 按 v1.17.0（by 知鱼）**；**2026-12-23 按 v1.17.1（by 知鱼）**；**2026-12-23 按 v1.17.2（by 知理）**；**2026-12-23 按 v1.17.3（by 知理）**；**2026-12-23 按 v1.17.4（by 知理）**；**2026-12-26 按 v1.17.5 / v1.17.6 / v1.17.7（by 知鱼）**；**2026-12-29 按 v1.18.0 / v1.19.0 / v1.20.0 / v1.20.1 / v1.20.2 / v1.20.3（by 知鱼）**。
- **服务**：本地常驻 `http://127.0.0.1:2333` 已重启至 **v1.20.3**（`pid=98000`，schema **v15**，零 DB Schema 变更，`dist` 重启后 `/api/health` 与 `/api/bootstrap` 冒烟通过，Vault 已解锁）。
  ★ 重启后 **vault 是锁的**（口令模式，KEK 只在内存），要在页面上输一次口令，agent 才能调模型。
- **验收**：**167 套 / 5191 项全绿**（账本以 `accept-count --write` 对账）。
  **v1.20.3 新增 1 套**：`accept-tool-loop-guard`(24)（`A(4)+B(4)+C(2)+D(7)+E(7)`：A 组正文归一化/紧邻复读/规范化工具签名/4 分类器与出站投影不可变性 / B 组端到端事故流零副作用熔断、同参连调 3 次熔断、翻页阴性对照与规则 B 提前 `break` 切段自洽 / C 组两跳与三跳终态重复正文去重及 `splitByBreaks` 契约 / D 组四家 `toolChoice: 'none'` 映射、`budgetNoticeSent` 与 `emptyNudges` 接线、瞬态无粘滞及 400 降级后防偷调硬闸 / E 组 `openai-compat` `4,096`/`12,000` 双上限回传、无思考零副作用、跨 adapter 隔离、单拒/同次双剥/分步双拒状态机与终态耗尽、上下文超长不误剥及 HTTP 500 阴性对照）；全量并发回归 450.4s 全绿，`core/turn.ts` 维持 1,495 行（`<= 1,500`），路由数 158 / 设置声明 55 / 工具数 21 均不变。
  **v1.20.2 新增 1 套**：`accept-l3-memory-reorg`(20)（A 组 `persona` 6 处剥离与空块不注入 / B 组 `core-limits` 默认值、越界 400、部分更新原子性与 `409 VERSION_CONFLICT`、单块禁用隔离、降限超长存量完整返回与 `normEol` 未改人设放行 / C 组防重骨架 `1027/1280`、`searchSegment` 三路排除 `L3_core` 正反双证、`checkCoreDedupe` 三样例软提示 / D 组穿透 `turn.ts` 动态工具组装与三态 21 工具 `<2600` 字基线、`rollbackCoreBlock` FTS 单事务同步、`tool-loop` `memory_op` `layer:'L3'` / E 组前端 `corelimits.ts` 行为单测、接线与快照/文档同步）；同步守住 `routes-snapshot.json`（158 路由）、`settings-decls.json`（55 声明）、`CONFIG.md`（10/10）与 5 套受影响既有记忆套件。
  **v1.20.1 新增 1 套**：`accept-session-ux-delete`(18)（`DELETE /api/sessions/:id` 404/409/200 与单事务级联清理 `messages_fts → messages → sessions`、保留 `cost_ledger`/`memories`/`vision_cache`/`data/blobs/`、`chat.seq_floor.<chatId>` 单调水印不污染 `maxSeq`、`deleteChat` 清理 floor 键、`deletingSessions` 并发拦截 `appendMessage` / `summarize` / `orchestrator`、WS `session_changed(action:'deleted')`、`retry`/`continue` 已归档段 `409 SESSION_ARCHIVED`、前端 3 态 `resolveSendSessionId` / `reconcileSessionFilter` / `onSelectSessionItem` / `deleteConfirmTransition` 与 `writeTarget` 彻底移除）；同步守住 `routes-snapshot.json`（156 路由）与 `accept-image-gen` `F-01`（`>= 155`）。
  **v1.20.0 新增 1 套**：`accept-image-gen`(32)（21 工具守卫 / 多候选动态白名单与跨 provider 隔离 / OpenAI 与 Gemini 原生 `generateContent` + Imagen `:predict` 双协议 / 四路 SSRF `minRing: 2` 与魔数验真 / 四阶段事务与 `stickyDebt` 原子落盘 / 跨午夜时钟与多跳轻量重查 / `/api/image-gen/test` 限流、零价门禁与 `VaultLockedError` 边界）；同步守住 `routes-snapshot.json`（155 路由）、`settings-decls.json`（55 设置声明）与 `CONFIG.md`（10/10）。
  **v1.19.0 新增 1 套**：`accept-portable-shutdown`(34)（三重安全门与零泄露 / 并发单飞 202 / 503 拒新与 `/wait`·`/events/wait` 早退 / 2s 排空落库含 `cost_ledger` / 空闲停机 WAL 截断归零与单拷 `app.db` 完整可读 / WAL `busy>0` 归零 `busy_timeout` 防卡死与 `WAL_CHECKPOINT_BUSY` 告警 / `launcher --stop` 10s 梯度 / `needsSetup` 三键边界与 `portable.json`）。
  **v1.18.0 新增 1 套**：`accept-ext-events-wait`(28)（`cursors` 强校验与 `cursors=init` / 初扫竞态钩子零漏事件 / 50 群并发 / 8 并发上限与零泄漏 / 35s NAT 半开 / 独立日写限 / `ownProse` 剥引用 / 说话人段计数 / 外部↔外部默认关与开启双路径 / 有锚点 6 轮跨轮硬顶与 5 轮及无锚点豁免 / 60s 5 次频控 / `wakeOnly=1` 压制推进游标与 `[pass]`/早退 error/撤回/幂等/`removedChats`）。
  **v1.17.7**：`accept-ux-prompt` 33 → **36**（+3 项：触屏底部抽屉 `formatSelectionPreview` / `ContextMenu` `sheet` 模式 / `MessageBubble` 触屏 `⋯` `clearSelectionIn` 与 `sheet` 接线）。
  **v1.17.6**：`accept-ux-prompt` 22 → **33**（+11 项：#4 工具/表情瘦身 4 项 + #5 `systemParts` 单真源与跨 Provider 等价 7 项）、`accept-provider-anthropic` 26 → **29**（+3 项：静/动态分块 `cache_control`、断点上限与空块过滤）。
  **v1.17.5 新增 1 套**：`accept-ux-prompt`(22)（#1/#2/#3/#7/#8）；`accept-export` 26 → **29**（+3 HTML 导出对齐与 XSS 防护）。
  **v1.17.4 新增 1 套**：`accept-file-preview`(18)（5a #1~#16 附件 `path` 落库 / 只读附件预览 / 右栏四态与 A7；5b #17/#18 共用 `FileActionMenu` / 聊天文件卡菜单 / FilesPanel 删除 / `!isLocal`）。
  **v1.17.3 新增 2 套**：`accept-message-ux`(12)（气泡时间 / 标题置顶 / 复制 Markdown 用 displayedAt）、`accept-last-speaker`(14)（抽签首槽避让 / 真实 DB helper / preview 时间窗 / 自动接力）。
  **v1.17.2 新增 1 套**：`accept-message-time`(18)（v14→v15 迁移、`completed_at` 终态写入与回退、上下文历史时间戳 / 图例 / 预算）。
  **v1.17.1**：`accept-goldset` 30 → **42**（GOLD 20 → 28；+6 英文/混合正例 Top-1、+2 高混淆负例、+4 条 `extractKeys` 单测）。
  **v1.17.0 新增 1 套**：`accept-web-fetch-local`(26)（批 1 11 → 批 2 22 → 批 3 26）。
  **v1.16.1 新增 1 套**：`accept-ext-image`(18)。
  **v1.16.0 新增 1 套**：`accept-ext-presence`(13)。
  **v1.15.1**：`accept-google-adc-oauth2` 23 → **24**（新增 Vertex 模型列表路由断言 #24）。
  **v1.15.0 新增 1 套**：`accept-google-adc-oauth2`(23)。
  **v1.14.1 新增 1 套**：`accept-v1141-hygiene`(12)。
  **v1.14.0 新增 1 套**：`accept-archive-delete-chat`(15)。
  **v1.13.1 新增 1 套**：`accept-v1131-fixes`(16)。
  **v1.13.0 新增 4 套**：`accept-tool-thought-signature`(16) / `accept-provider-anthropic`(26) / `accept-provider-gemini`(21) / `accept-v113-ui-and-small`(16)。
  **v1.12.0 新增 1 套**：`accept-proxy`(30)。
  **v1.11.0 新增 2 套**：`accept-outbound`(27) / `accept-brake-abort`(21)。
  **v1.10.0 新增 1 套**：`accept-residue-recover`(24)。
  **v1.9.4 新增 1 套**：`accept-turn-split`(21)。
  **v1.9.3 新增 4 套**：`accept-turn-role`(13) / `accept-memory-extend`(20) / `accept-instance-id`(15) / `accept-config-doc`(10)。
  **v1.9.2 新增 2 套**：`accept-route-split`(44) / `accept-settings-split`(24)；`accept-tool-residue` 23 → **34**。
  **v1.9.1 新增 1 套**：`accept-unlock-limit`(15)；`accept-grep` 40 → **44**、`accept-memory-rules` 48 → **53**。
  **v1.9.0 新增 3 套**：`accept-cost-attribution`(14) / `accept-perf-guards`(19) / `accept-ui-hydrate`(10)；`accept-cost` 52 项里一条按新口径放宽（门控放行记账后 unpriced 调用可能不止一条），其余定向套件无需改夹具。
  **v1.8.1 新增 1 套**：`accept-review-fixes`（43 项）；8 个受「mention 生效 / 刹车 1 恢复」影响的老套件改夹具后全绿。
  **v1.7.4 新增 2 套**：`accept-tool-residue`(23) / `accept-gate-speaker`(13)；
  `accept-memory-rules` 44 → **48**、`accept-ext-chats` 43 → **47**。历史：v1.0.0 新增
  `accept-external`（49）/ `accept-roundreg`（16）；
  **v1.1.0 新增 6 套**：`accept-mobile-sheet`(10) / `accept-ext-audit`(23) /
  `accept-reason-seg`(22) / `accept-toolcopy`(25) / `accept-discussion`(23) / `accept-ext-admin`(27)。
  **v1.2.0 新增 4 套**：`accept-spoken-tools`(20) / `accept-memory-rethink`(24) /
  `accept-stickers-visible`(36) / `accept-memory-grep`(34)。
  **v1.4.0 新增 4 套**：`accept-agent-defaults`(20) / `accept-temperature-unset`(33) /
  `accept-extra-case`(12) / `accept-fts-maintenance`(38)。
  **v1.5.0 新增 3 套**：`accept-ext-chats`(41) / `accept-bg-temp`(14) / `accept-locked`(7)。
  **v1.5.1 新增 1 套**：`accept-ext-keys`(28)；`accept-ext-chats` 41 → **45**（`me` 自报结构口）。
  **v1.6.0 新增 1 套**：`accept-price-tiers`(26)。
  **v1.7.0 新增 1 套**：`accept-ext-structure`(31)；`accept-ext-chats` 45 → **43**（删掉两条过期的「口不存在」断言）。
  **v1.7.1**：`accept-ext-structure` 31 → **36**（新增「跟随全局的群改规则」五条）。
  **v1.7.2**：`accept-provenance` 34 → **40**（外部 agent 的前缀与「现在」块）；`accept-lan` 27 → **28**（可抄地址不带 TUN/APIPA 段）。
  **v1.8.0 新增 2 套**：`accept-ext-pending`(25) / `accept-ext-wait`(33)；
  `accept-ext-chats` 54 → **59**（agent 目录 5 条）、`accept-external` 65 → **71**（`me.files` 6 条）。
- **这一版（v1.20.3，2026-12-29，by 知鱼）**：多跳工具循环防抽风熔断、收尾跳禁工具与 `openai-compat` 同轮思考回传（PLAN v3 定稿，小白/小嘎/小咪 3 轮三方评审 3/3 全员「能」、阻塞项 0）。触发背景为 2026-12-29 小咪（`kimi-k3.2-flash-eco` / `open-design`）在评审群复读 48 字结论并连调 24 次随机工具（26 跳、`tokens_in=769,459`、`157.4s`）。零 DB schema 变更（维持 `v15`）、零新增 npm 依赖，路由数 158 / 设置声明 55 / 工具数 21 均不变，`core/turn.ts` 维持 1,495 行（`<= 1,500`）。**① 多跳熔断与终态去重**：新建纯函数模块 `apps/server/src/core/loop-guard.ts` 接入 `core/turn/tool-loop.ts`（同步更新 `core/types.ts`、`core/turn/types.ts`、`core/turn.ts` 透出 `body.loop_guard`），工具执行前拦断「归一化 `>= 24` 字紧邻重复正文 + 仍发工具调用」（规则 A）与「连续 3 次规范化同参同工具调用」（规则 B，零副作用），规则 B 提前 `break` 严守 `spoken_breaks` / `tools_after_segment` 切段自洽（无正文时补 1 次禁工具收尾跳），终态无工具跳对紧邻重复正文去重并直接 `break`。**② 收尾跳与催答跳硬禁工具**：`providers/types.ts`（`StreamRequest`）与 `core/turn/stream-hop.ts` 透传 `toolChoice?: 'auto' | 'none'`，4 家 Provider 精确映射（`openai.ts` `tool_choice: 'none'`、`anthropic.ts` `{ type: 'none' }`、`gemini.ts` `toolConfig.functionCallingConfig.mode = 'NONE'` 均保留 `tools` 维持缓存与协议合法性；`ollama.ts` 省略 `tools`）；`tool-loop.ts` 以单跳瞬态标志 `nextHopNoTools` 消除粘滞禁工具并加入口防偷调硬闸，同时修补 `budgetNoticeSent` 在 `useNativeToolRole` 下的前跳正文上下文断层。**③ `openai-compat` 同轮思考回传与精准降级**：`stream-hop.ts` 与 `tool-loop.ts` 在单跳 `4,096` 字 / 整轮 `12,000` 字双上限下内存暂存前跳思考并仅由 `openai.ts` 写回 `reasoning_content`（跨 `anthropic`/`gemini`/`ollama` 隔离，落库 `body.reasoning` 仍受 `2000` 字截断，`ctx.messages` 只追加不改写原对象经 `projectMessagesForHop` 出站投影），并配 4 个正交错误分类器与双单调开关 400/422 精准降级（排除上下文超长，单拒/同次双剥 1 次重试、分步双拒至多 2 次重试）。新增 `accept-tool-loop-guard` 24 项（`A(4)+B(4)+C(2)+D(7)+E(7)`），全量并发回归 **167 套 / 5191 项全绿**（450.4s），`npm run typecheck`、`npm run build` 与 `dist` 重启冒烟均通过（`v1.20.3` `pid=98000` / schema `v15`），**已打包签名并发布 GitHub release `v1.20.3`（只挂 zip，便携包 33/33）**。**未验证/已知边界**：真实上游推理模型活体收敛率待线上复测；语义改写式复读（归一化字面不同）超出字面与同参守卫范围，由 `allowRounds` + `budgetNoticeSent` + `toolChoice: 'none'` 兜底；极少数非标代理返回 HTTP 500 或 200 内嵌错帧不触发 400/422 降级（E7 阴性对照）。细节 → [changelogs/CHANGELOG-v1.20.3.md](changelogs/CHANGELOG-v1.20.3.md)；交接 → [handoff/HANDOFF-20261229-v1.20.3.md](handoff/HANDOFF-20261229-v1.20.3.md)；施工单 → [plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md](plans/20261229/PLAN-20261229-tool-loop-runaway-fix.md)；评审 → [reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md](reviews/20261229/REVIEW-20261229-v1.20.3-tool-loop-runaway-fix.md)。
- **上一版（v1.20.2，2026-12-29，by 知鱼）**：L3 记忆分类重组、去重治理与可调字数上限（DESIGN v2 定稿，2 轮前置群讨论 + 2 轮三方终审 3/3「能」、阻塞项 0，六月拍板「按默认开」）。零 schema 变更（维持 v15）、零新增 npm 依赖。**分类重组与 `persona` 剥离**：将 `persona` 从 `CORE_BLOCKS`、`GET/PUT /api/agents/:id/memories/core`、`why.tiers.l3`、`MemoryBody`/`WhyPanel`、`buildMemoryTools` 与参考文档 6 处全链路剥离，回归 Agent 人设字段；L3 精简为 `relation`（关系沉淀）+ `rules`（纠偏守则）两块零迁移；`PUT /api/agents/:id/memories/core/persona` 返 `400` 引导改走 `PUT /api/agents/:id`。**可调上限与存量护栏**：新建 `core/core-limits.ts` 唯一校验源与 `settings['memory.core_limits']`（默认 `{ persona: 800, relation: 2500, rules: 1500 }`，合计配置预算硬顶 `8000`、单块顶 `4000`、`persona` 下限 `1`，L3 块可设 `0` 禁用不删存量），`updateCoreLimits` 在 `BEGIN IMMEDIATE` 事务内原子部分更新并维护 `version`（支持 `expectedVersion` `409 VERSION_CONFLICT` 与 `{ reset: true }`）；新增 `GET/PUT /api/memory/core-limits`（`routes-snapshot.json` 156→158）与 `/api/bootstrap` 透出；彻底移除 `readCoreBlocks()` 读时 `.slice` 静默截断，降限后超长存量完整注入并标 `overLimit: true`、`PUT /api/agents/:id` 按 `normEol`（不 `.trim()`）判定未改人设放行其他字段。**防重组合拳、动态工具与小债修复**：删去催写句、空块与禁用块跳过不渲染、`retrieve()` 新增 `excludeTiers` 由 `searchSegment()` 传 `['L3_core']` 覆 FTS/LIKE/tags 三路堵死首尾双注入、`checkCoreDedupe`（trigram 含入率 `>= 0.55` / `>= 6` 字，`userBio` 取 `readUserProfile().bio.trim()`）落盘后返轻量 `dedupeWarning` 不硬拒；`buildMemoryTools()` 接入 `turn.ts` 真实工具组装，三态均守住 21 工具与 `< 2600` 字基线（2154 / 2139 / 2075 字）；同步修复 `rollbackCoreBlock()` 单事务 FTS 同步与 `tool-loop.ts` `memory_op` `layer: 'L3'`。**前端与守卫同步**：新建 `apps/web/src/lib/corelimits.ts`，删 `PERSONA_LIMIT` 新增 `CoreLimitsCard`（`settings-decls.json` 仍 55 项），更新 `AgentsTab` / `AgentProfileForm` / `MemoryBody` / `WhyPanel`，同步 `CONFIG.md`（10/10）、`TOOL-PROMPTS.md` 与 5 套既有记忆套件。新增 `accept-l3-memory-reorg` 20 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.2`（`pid=37216`）并解锁；未手测浏览器 `CoreLimitsCard` 与记忆面板 UI。细节 → [changelogs/CHANGELOG-v1.20.2.md](changelogs/CHANGELOG-v1.20.2.md)；交接 → [handoff/HANDOFF-20261229-v1.20.2.md](handoff/HANDOFF-20261229-v1.20.2.md)；设计 → [design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md](design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md)；评审 → [reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md](reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md)。
- **上一版（v1.20.1，2026-12-29，by 知鱼）**：会话段交互精简、已归档段查看拦截与安全删除（DESIGN v2 定稿，2 轮三方终审 3/3「能」、阻塞项 0，六月拍板「按默认开」）。零 schema 变更（维持 v15）、零新增 npm 依赖。**后端安全删段与单调水印**：`brake-control.ts` 新增 `deletingSessions` 与 `markSessionDeleting`/`unmarkSessionDeleting`/`isSessionDeleting`；`repo.ts` 保持 `maxSeq` 纯净不混入 floor，新增 `readSeqFloor` + `seqWatermark` 驱动 `nextSeq`（写入 `settings['chat.seq_floor.<chatId>']` 保外部游标单调不倒退，`deleteChat` 同步清理），新增单 `BEGIN IMMEDIATE` 事务 `deleteArchivedSession(sessionId)`（事务内复验 `archived === 1`、推进 `seq_floor`、依次硬删 `messages_fts → messages → sessions`、保留 `cost_ledger`/`memories`/`vision_cache`/`data/blobs/`），`appendMessage` 事务内复验 session 存活否则抛 `ChatGoneError`；`summarize.ts` 事务首句增 `isSessionDeleting` 复验；`orchestrator.ts` 在 `runRound`/`runSubRound` 增 `isSessionDeleting` 拦截、`retryMessage`/`continueMessage` 对已归档段返 `session_archived`；`api/routes/chats.ts` 新增 `DELETE /api/sessions/:id`（404/409/200 + WS `session_changed(action:'deleted')`，`routes-snapshot.json` 155→156）与 `retry`/`continue` `409 SESSION_ARCHIVED` 映射。**前端交互精简与归档拦截**：彻底移除 `writeTarget`/`setWriteTarget`、底部写落点切换栏与「新会话」按钮，改为顶部段切换器与左侧会话右键「新建会话段」并存；`sendtarget.ts` 新增 3 态 `resolveSendSessionId`（`default` / `explicit` / `blocked`）、`reconcileSessionFilter`、`onSelectSessionItem` 与 `deleteConfirmTransition`；`store.ts` 新增 `sessionsReqSeq` 防并发乱序与 `refreshSessionsAndReconcile`、`send()` 遇 `blocked` 硬拦；`SessionBar.tsx` 拦截点击已归档段（弹提示「该会话段已归档，请先取消归档后再查看」，取消归档后自动切入，删段走新建 `DeleteSessionConfirmModal.tsx` 二次确认）；同步放宽 `accept-image-gen` `F-01` 路由快照断言为 `>= 155`。新增 `accept-session-ux-delete` 18 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.1`（`pid=68412`）并解锁；未手测浏览器段菜单与删段确认浮层。细节 → [changelogs/CHANGELOG-v1.20.1.md](changelogs/CHANGELOG-v1.20.1.md)；交接 → [handoff/HANDOFF-20261229-v1.20.1.md](handoff/HANDOFF-20261229-v1.20.1.md)；设计 → [design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md](design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md)；评审 → [reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md](reviews/20261229/REVIEW-20261229-v1.20.1-session-ux-delete.md)。
- **上一版（v1.20.0，2026-12-29，by 知鱼）**：多模型候选生图与最小形态按日预算硬闸（DESIGN v5 定稿，5 轮三方终审 3/3「能」、阻塞项 0，六月拍板整版 3 批齐发）。零 schema 变更（维持 v15）、零新增 npm 依赖。**多模型候选生图**：独立导出 `IMAGE_GEN_TOOLS` 与 `imageGenToolsIfReady()` 守住 `accept-ux-prompt` 21 工具基线（多就绪候选动态注入白名单 `model` 与单行 `note`，单候选省略零额外 token；非法/停用 `model` 返 `UNKNOWN_IMAGE_MODEL` 不预占不记账）；新建 `core/imagegen.ts` 与 `providers/imagegen.ts`（支持 OpenAI Images 协议与 Gemini 双形态 `generateContent` / Imagen `:predict`，共享 `providers/gemini.ts` `resolveHeaders` + OAuth2 401 单次刷新，外链 `url` 拉图强制 `outboundFetchWithCleanup` `minRing: 2` + 流式上限截断 + 魔数验真拒收 SVG/HTML）；`tool-loop.ts` 按「预占 → 上游调用 → 先记账（失败转 `stickyDebt`）与落盘前刹车复查 → 落盘入库」四阶段落 `kind: 'image'` 原图消息（含 `roundToken`、`body.generated` 与预填 `body.imageText`，`visioninline.ts` 跳过自动 inline 防 N 倍喂图，细看走 `view_image`），计入 `visibleOutput` 并推送外部终态事件；`RECOVER_READONLY_ZERO_COST` 维持 9 个 L0 只读工具不变。**最小形态按日预算硬闸**：新建 `core/daily-budget.ts`，生图流水零 Schema 沿用 `cost_ledger.kind = 'other'` + `detail: 'image_gen:v1 ...'` 前缀（`purposeOf` 匹配 `startsWith('image_gen:')`，SQL 聚合 `GLOB 'image_gen:*'`）；生图侧按选中候选单张估算价 + 全局日张数严格原子硬闸（任一启用候选零价强制绑定 `maxPerDay >= 1`），`POST /api/image-gen/test` 纳入同源硬闸 + 5 次/分限流 + 零价禁绕闸；对话侧发前保守估算预占（单跳输出预留上限 `512 tokens`）+ `tool-loop.ts` 每跳流式前轻量重查 + 落账复核；`inFlightLeases` 按 `dateKey` 隔离跨午夜，`stickyDebt` 复用 `core/atomic-store.ts` 原子落盘 `data/budget-sticky-debt.json`；`VaultLockedError` 逐候选返不可用/`423 VAULT_LOCKED` 不预占不记账。**路由、前端与守卫**：`api/routes/vision.ts` 与 `api/routes/cost.ts` 新增 6 条路由（`routes-snapshot.json` 149→155）；新增 `apps/web/src/components/settings/ImageGenCard.tsx`（多候选管理与实测）与 `DailyBudgetCard.tsx`（`settings-decls.json` 53→55），`MessageBubble.tsx` 支持生图模型/提示词悬浮提示与灯箱；`CONFIG.md` 10/10。新增 `accept-image-gen` 32 项，全量 **167 套 / 5191 项全绿**，`dist` 已重启至 `v1.20.0`（`pid=95172`）并解锁，**已打包签名并发布 GitHub release `v1.20.0`（只挂 zip，便携包 33/33）**；未手测真实上游生图与前端多候选表单 UI。并行完成 `v1.21.0` 视频理解设计稿 v4（4 轮三方终审 3/3「能」、28 项硬断言，零业务代码改动），待六月拍板后定稿开工。细节 → [changelogs/CHANGELOG-v1.20.0.md](changelogs/CHANGELOG-v1.20.0.md)；交接 → [handoff/HANDOFF-20261229-v1.20.0.md](handoff/HANDOFF-20261229-v1.20.0.md)；设计 → [design/20261229/DESIGN-20261229-llm-image-gen-draft.md](design/20261229/DESIGN-20261229-llm-image-gen-draft.md)；评审 → [reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md](reviews/20261229/REVIEW-20261229-v1.20.0-llm-image-gen.md)。
- **上一版（v1.19.0，2026-12-29，by 知鱼）**：便携版二期（原 R7，DESIGN §B v3.1 定稿，v1.14.0~v1.19.0 路线图 9/9 收官）。schema 维持 v15、零新增 npm 依赖。**B.1 优雅停机与 `POST /api/shutdown`**：`main.ts` 启动生成 32B 随机 `shutdownToken` 写 `.runtime.json`（不经 GET/日志泄露），实现单飞 `gracefulShutdown`（8s 看门狗、503 拒新并放行 `/api/health` 与 `/api/shutdown`、空闲 API 停机留 120ms flush 窗口防并发 TCP reset、立即经 `core/ext-events.ts` `notifyExtShutdown()` 唤醒 `/wait` & `/events/wait` 返回 `interrupted`、停 `autolockTimer` 与 `stopExtSweepers()`、经 `orchestrator.ts` / `roundreg.ts` 2s 排空在途回合与 `cost_ledger` 后再 `abortAllActiveChats()` + 300ms 收尾、`ws.ts` `rejectNewWs()` + 强断全部客户端、`Promise.race([app.close(), 2s])`、`db/index.ts` `checkpointAndCloseDb()` 先临时归零 `PRAGMA busy_timeout = 0` 防外部读锁卡死主线程再执行 `PRAGMA wal_checkpoint(TRUNCATE)` 含 200ms 重试与 `WAL_CHECKPOINT_BUSY` 告警、删 `.runtime.json` 退出）；`routes/system.ts` 新增 `POST /api/shutdown` 三重安全门（`localOnlyReason` + 严格回环 Host 且拒任意 `Origin` 返 `403 FORBIDDEN_ORIGIN` + `timingSafeEqual` 比对 `shutdownToken`）；`routes-snapshot.json`（148→149）与 `CONFIG.md` 同步。**B.2 首次引导与启动器**：`crypto/vault.ts` 新增 `lock.needsSetup`（仅 `crypto.salt` / `crypto.sentinel` / `crypto.sentinel.dek` 三键全缺失且锁定时为真），前端 `App.tsx` `UnlockOverlay` / `store.ts` / `api.ts` / `types.ts` 接通首次设密引导卡（双口令校验）；`scripts/portable/launcher.mjs` 支持 `DATA_DIR > portable.json > ./data`、`--setup` 写 `portable.json`、`--stop` 与前台 Ctrl+C 优先调 `/api/shutdown` 轮询 10s（严格大于 8s 看门狗）再兜底强杀；`pack-portable.mjs` 禁打 `.runtime.json` 与 `portable.json`。同步清零全仓历史文档状态漂移并把后续 5 大新方向与重排路线图整理写入 `todo/TODO.md`。新增 `accept-portable-shutdown` 34 项，全量 **167 套 / 5191 项全绿**（447.4s），`dist` 已重启至 `v1.19.0`（`pid=64872`）并解锁，**已打包签名并发布 GitHub release `v1.19.0`（只挂 zip，便携包 33/33）**；细节 → [changelogs/CHANGELOG-v1.19.0.md](changelogs/CHANGELOG-v1.19.0.md)；交接 → [handoff/HANDOFF-20261229-v1.19.0.md](handoff/HANDOFF-20261229-v1.19.0.md)。
- **上一版（v1.18.0，2026-12-29，by 知鱼）**：PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（原 R5，DESIGN v5.1 定稿，小克/小白/小嘎 3 轮评审 3/3「能」、阻塞 0，六月拍板「外部↔外部互 `@` 做出来默认关，自 `@` 关闭，其他先按默认吧」）。schema 维持 v15、零新增 npm 依赖。**B1 服务端基础设施**：新增 `core/atomic-store.ts`（FIFO 串行队列 + 原子落盘/恢复 + `localDateKey`/`retryAfterMidnightSec`，重构 `core/ext-media.ts` 共用）、`core/ext-msg-quota.ts`（独立 `data/ext-msg-quota.json` 日写限 `external.msg_per_day` 默认 500、10..5000，失败回滚）、`core/ext-events.ts`（终态事件总线 `notifyExtMessageFinalized`/`notifyExtChatClosed`/`notifyExtRoundSettled`，接入 `turn.ts` `pass`/早退 error/长回复文件卡、`turn/tool-loop.ts`、`api/ext.ts`、`routes/chats.ts`、`orchestrator.ts`，并将单群 `/wait` 重构为事件驱动 + 1000ms 兜底）；`core/ext-presence.ts` 补 `MAX_CONCURRENT_WAITS = 8` 与 `tryEnterExtWait`（`429 EXT_TOO_MANY_WAITS`）；`core/external.ts` & 前端 `ExternalTab.tsx` 新增 `msgPerDay`、`allowExtToExtWake`（默认 `false`）并将 `mentionPassthrough` 标「当前预留，暂未生效」；清理 `turn.ts` 与 `stream-hop.ts` 重复的 `describeStreamDebug` 副本（`turn.ts` 1482 行 ≤ 1500）。**B2 聚合长轮询与 A5 防回声**：新增 `core/ext-wake.ts`（`SERVER_MAX_AGENT_HOPS=3`、`SERVER_MAX_EXT_ROUNDS_SINCE_USER=6`、60s 5 次频控、`countAgentHopsSinceUser`、`countExternalRoundsSinceUser`、`evaluateExtWake`）；`api/ext.ts` `toExtMessageDto` 改用 `core/strategy.ts` `ownProse` 剥引用，新增 `GET /api/ext/events/wait`（强校验 `cursors`/`cursors=init` 绝不读写服务端 `cursors` 表、先挂监听再初扫零漏事件、`wakeOnly` 压制照常推 `nextCursors`、`removedChats`、50 群上限），并对有锚点群的 `POST /messages(trigger:'round')`（降级 `none` + `downgraded: true`）与 `POST /round`（`429 EXT_ROUND_LIMIT`）施加 6 轮跨轮硬顶（无人类锚点外部评审群与 5 轮评审不受影响）。**B3 独立插件仓 `dsh-podchat-ext 2.0.0`**（`F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext`，已推送 `773abf8` / tag `v2.0.0`）：新增 `lib/wake-{store,outbound,dsh,runner}.js`，更新 `index.js` / `package.json` / `cordis.patch.yml` / `README.md`，默认全关、保留原 11 工具 100% 兼容，实现 `.wake.lock` 单实例锁、方案 X（收紧版 5xx/超时不误清账）与方案 Z（`tools.restrict`）防双发、DSH `ctx.agents` 常驻绑定状态机（`currentSelection()`、`event.data`、`ctx.inject`、归档不调 `unarchiveSession`）与两阶段 `pendingIntent` 崩溃恢复，自测 **105/105 全绿**。验收：新增 `accept-ext-events-wait` 28 项、`npm run typecheck` 0 错、`npm run build` 通过、全量 **167 套 / 5191 项全绿**（468.1s），`dist` 已重启至 `v1.18.0`（`pid=88128`）并解锁；**已打包签名并发布 GitHub release `v1.18.0`（只挂 zip，便携包 33/33）**；DSH 宿主未重启（待六月手动重启后做 B4 单群联调）；`D:\PodChat-remote` 暂不动（六月指定先不做远程版）。细节 → [changelogs/CHANGELOG-v1.18.0.md](changelogs/CHANGELOG-v1.18.0.md)；交接 → [handoff/HANDOFF-20261229-v1.18.0.md](handoff/HANDOFF-20261229-v1.18.0.md)；评审 → [reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md](reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md)。
- **上一版（v1.17.7，2026-12-26，by 知鱼）**：触屏端气泡「⋯」底部抽屉 Bottom Sheet（快车道小补丁，解决 Android Chrome 气泡靠屏幕底部时 `⋯` 向上翻转被系统原生选字浮条与蓝色水滴遮挡顶部选项的问题；六月选定方案 B）。`apps/web/src/lib/bubbleTouch.ts` 新增纯函数 `formatSelectionPreview(text, maxChars = 48)`（折叠内部空白并按 Unicode 码点截断补 `…`，不劈开 emoji 代理对）；`ContextMenu.tsx` + `ContextMenu.module.css` 新增可选 `sheet?: boolean`（默认 `false`）与 `headerText?: string`，`sheet` 模式跳过 `clampMenuPos` 与 inline 坐标固定贴底（`max-width: 560px`、`border-radius: 16px 16px 0 0`、`max-height: 75dvh`、`safe-area-inset-bottom`、160ms `sheetSlideUp` 动画配 `prefers-reduced-motion`），含半透明遮罩 `.overlaySheet`、顶部拖动条 `.sheetHandle`、已选摘要头 `.sheetHeader`、44px 触控行 `.sheetItem` 与独立底部「取消」按钮 `.sheetCancel`，挂载/归还焦点与键盘切项传 `{ preventScroll: true }` 且只查 `button[role="menuitem"]`，桌面浮窗路径与左栏/文件菜单零变化；`MessageBubble.tsx` 新增 `clearSelectionIn(el)` 仅清除本气泡内选区（不误清输入框等外部选区），触屏 `.footer` `⋯` 按钮点击先快照选区并清本气泡选区促使浏览器立刻收起系统选字浮条与蓝水滴，再以 `sheet: true` 唤起底部抽屉并展示 `已选：“<preview>”`，桌面右键与键盘 `Shift+F10` 保持 `sheet: false` 浮窗。验收：`accept-ux-prompt` 33→36 项、`accept-menu` 全绿、`accept-file-preview` 18/18、`npm run typecheck` 0 错、`npm run build` 通过、全量 167 套 / 5191 项全绿；schema 仍 v15、零新增 npm 依赖；`dist` 已重启至 v1.17.7（`pid=107044`）并解锁；**已打包签名并发布 GitHub release `v1.17.7`（只挂 zip，便携包 33/33）**，`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），跨分支合并待六月点头。细节 → [changelogs/CHANGELOG-v1.17.7.md](changelogs/CHANGELOG-v1.17.7.md)；交接 → [handoff/HANDOFF-20261226-v1.17.7.md](handoff/HANDOFF-20261226-v1.17.7.md)。
- **上一版（v1.17.6，2026-12-26，by 知鱼）**：便利性、移动端选区与提示词优化批 3（#4 21 个工具与静态表情清单瘦身 + #5 System Prompt `systemParts` 单真源静/动态分块与空摘要/空黑板省略；PLAN v3 定稿 3/3「能」，六月拍板 A3/A4/A5 按默认并授权按排期做完）。**#4**：保持全部 21 个工具名称与参数结构不变，`core/filetools.ts` / `core/tools.ts` / `core/websearch.ts` 去重压缩描述，总字数由 **3,936 字**（desc 2,686 + params 1,250）降至 **2,149 字**（desc 1,309 + params 840，**-45.4%**；其中 `view_image.description` 由 550 字压至 113 字），全部既有 `accept-toolcopy` / `accept-memory-rethink`（`desc.length > 110`） / `accept-memory-grep` / `accept-stickers-visible`（C21 零改动）守住全绿；`core/context.ts` 静态表情段 `tail + omitted` 由 **607 B** 压至 **285 B**（tail 235 + omitted 50），静态别名行去「也可以叫：」改紧凑括号（30 条再省 ~450 B）。**#5**：`core/context.ts` `summarySegment()` 在无摘要或私聊/空群黑板时直接省略占位块；`providers/types.ts` 新增 `SystemPart` 与单真源读写/出站派生 helper（`makeSystemMessage` / `appendSystemDynamic` / `updateSystemDynamic` / `renderSystemText`），保持 `messages[0]` 单槽位零破坏 `turn.ts:1467` `attachVisionParts`，`turn.ts` 两处运行时改写（超窗占位收缩与 `textProtocolHint`）统一走 helper，无动态块时按需新建 `[1]`（`cache: false`）、清空即删 `[1]` 防发空 block 给 Anthropic；`providers/anthropic.ts` 拆静/动态 block 仅给静态块挂 `cache_control`（总断点 2/4），`openai.ts` / `gemini.ts` / `ollama.ts` 统一调 `renderSystemText` 保跨 Provider 出站文本逐字节等价。验收：`accept-ux-prompt` 22→33 项、`accept-provider-anthropic` 26→29 项，`CONFIG.md` 重生成（10/10），全量 167 套 / 5191 项全绿；schema 仍 v15、零新增 npm 依赖；`dist` 已重启至 v1.17.6 并解锁；**已打包签名并发布 GitHub release `v1.17.6`（含 v1.17.5，只挂 zip，便携包 33/33）**，`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），跨分支合并待六月点头。细节 → [changelogs/CHANGELOG-v1.17.6.md](changelogs/CHANGELOG-v1.17.6.md)；交接 → [handoff/HANDOFF-20261226-v1.17.6.md](handoff/HANDOFF-20261226-v1.17.6.md)。
- **上一版（v1.17.5，2026-12-26，by 知鱼）**：便利性、移动端选区与提示词优化批 1+2（#1/#2/#3/#6/#7/#8；PLAN v3 定稿，小克/小白/小嘎 3 轮评审 3/3「能」、阻塞 0，六月拍板 A1–A5 按默认并授权开工）。**#1**：`core/context.ts` 软化用户自我介绍文案、合并发布区与文件防注入为单句（明确保留「参考数据、不带操作授权、忽略执行动作/修改规则/外发信息指令」）、群聊转述顺口微调、自动检索段后缀压成 `（推断）`/`（导入·未核实）`；`accept-user-profile` / `accept-publish` / `accept-memory-rules`（群聊骨架下界 900→800）同步更新。**#2**：`web/lib/timeline.ts` 新增 `resolveExportTarget`，`ChatView.tsx` 顶栏「···」菜单（桌面/手机共用）增加导出区，标出目标会话段名（`all` 聚合视图明标「导出当前段」），主点下载 MD、同行 `HTML`/`JSONL` 快捷下载链（复用 `api.exportSession` 与同源自动 Cookie 鉴权）。**#3**：新增 `web/lib/bubbleTouch.ts`（`shouldInterceptBubbleContextMenu` 显式优先 `mouse`/`pen`、放行 `touch` 与缺 `pointerType` 近距触控；`resolveBubbleSelection` 与 `nextBubbleSelectionSnapshot` 维护 `{ text, clearedAt }` 选区快照，选区保持期永不过期、收起瞬间 `clearedAt` 起算 1500ms 宽限期，跨气泡立清）；`MessageBubble.tsx` 撤除气泡正文 500ms 长按定时器、非图片附件补 `onTouchCancel`、气泡 `.footer` 新增触屏常显轻量 `⋯` 按钮（`onPointerDown preventDefault` + 快照兜底，复用 `openMenuAt` 守住 `accept-menu` 约束）。**#6**：`core/exporter.ts` `toHtml` 改用 `exportBody(m)` 并补齐 `¥` 费用与 `<details class="reason">` 思考过程折叠块（全量 `escapeHtml` 防 XSS）。**#7**：`core/tools.ts` `memory_search` 返回保留 `source` 枚举不动，新增可选中文 `sourceLabel`（`said` 省略，`inferred` / `imported` 带中文来源标注）。**#8（免评）**：删 `FilesPanel.module.css` 废弃菜单死样式、`MessageBubble.tsx` 复用 `FileActionMenu.tsx` 的 `isAttachmentActionPath`、抽 `web/lib/localProbe.ts` 修复 `probeIsLocal` 首次失败永久锁死 `false`。新增 `accept-ux-prompt` 22 项 + `accept-export` 26→29 项，`accept-file-preview` 源码切片窗口 2600→3200（仍 18/18），`CONFIG.md` 重生成（10/10）；schema 仍 v15、零新增 npm 依赖；真机触屏选字水滴手感待手测；紧接推进 v1.17.6（#4/#5），暂未打包。细节 → [changelogs/CHANGELOG-v1.17.5.md](changelogs/CHANGELOG-v1.17.5.md)；交接 → [handoff/HANDOFF-20261226-v1.17.5.md](handoff/HANDOFF-20261226-v1.17.5.md)。
- **上一版（v1.17.4，2026-12-23，by 知理）**：#5 文件消息卡 5a + 5b（PLAN v3 定稿；六月 2026-12-23 拍板并回「其他没问题，开工」，重启后回「继续吧」；2 个 fresh 实现子代理 v1174a-impl / v1174b-impl + 根会话核验）。**5a**：`core/types.ts` 的 `MessageBody.attachments` 与 web `Attachment` 增可选 `path?: string`，只有 agent `send_file`（`core/turn/tool-loop.ts`，`f.path`）与长回复兜底 file 卡（`core/turn.ts`，`w.path`）写（= `prepareSendFile` 虚拟路径）；用户 Composer / `/api/upload` 与旧消息无 path、不猜不回填。新增只读 `GET /api/attachments/preview?message&index&chat`（`api/routes/files.ts`）：先 `previewRateLimited(req.ip)`（与 `/api/files/preview` 同一 30 次 / 10 秒窗口，429 + `Retry-After: 10`），再验 message / 非空 chat 且匹配 / `deleted===0` / index 严格十进制非负整数 / `attachments[index]` 是对象且有非空 blob，任一不满足或 blob 文件缺失统一 404 `{error:'附件不存在'}`；响应同 `FilePreviewResult`，`path` 为来源标识 `attachment:<messageId>/<index>`、`downloadUrl` 指 `/api/blobs/<hash>`。`core/preview.ts` 抽 `previewTarget` 两源共用（只看落盘扩展名，不信任 name / mime；PDF 抽文本 / 图片 ≤10MB → image / `TEXT_EXTS` 前 64KiB / `.html`·`.svg`·无后缀·未知 fail-closed binary 只下载）；`readHeadText` 加 `trimIncompleteUtf8Tail`（仅 truncated 的 UTF-8 末尾碎字节，GBK 不动）；新增 `resolveBlobAny`（仅 full 兜底，分片 + 平铺目录精确匹配）与旧 `/api/blobs/:hash` 仅 full 且原 `resolveBlob` 为 null 时的 additive 兜底（octet-stream + nosniff + attachment；原可解析类型逐字节 / 逐 header 不变、thumb 不兜底、不设 immutable、无 Cache-Control；D 拍板）。前端 `lib/rail.ts` 的 `RailContent` 冻结四型（memory / preview / blob-preview / null，无 fallback）；`store.ts` 保留 `openPreview(path, agent?)`、新增 `openBlobPreview(messageId, index, name?)`，`preview` 兼容字段只由 `railContent.kind==='preview'` 派生；`SideRail` 传 `railContent` 为 `PreviewBody source`，两源各只调 `api.filePreview` / `api.attachmentPreview`，`PreviewView` 共用渲染；path 源成功顶部「原文件（可能已更新）」，A7 错误码 `not_found` / `is_dir` / `path_outside` / `invalid_path`（400/404 + body.code）→ 只显示「原文件已删除」且无下载脚，不降级快照、不调 `/api/attachments/preview`；其它错误照原样，blob 源永不 gone；手测 B-1 修 `PreviewBody` effect 依赖 `[key, source, activeChatId]`。`MessageBubble.tsx` 非图片附件卡 `<a target=_blank>` → `<button type="button">`，新增 `attachmentOpenTarget`（合法前缀 → `openPreview`，仅 self/ 带 senderId；否则 `openBlobPreview`）；图片灯箱未改。**5b**：新增 `apps/web/src/components/FileActionMenu.tsx`（`FileActionId` / `fileActionItems` 纯动作表 / `runFileAction` 共用执行器 / `useFileActionsLocal` 模块级缓存一次 `/api/health` local / 薄壳 `FileActionMenu`）；聊天有 path 文件卡菜单五项（预览 / 打开（系统默认软件）/ 打开文件位置 / 复制路径 / 塞进输入框）**永不出现删除**（即使误传 allowDelete）；blob-only 仅预览 / 下载（无 disabled 伪造项，下载不带 `download=1`）；`!isLocal` 打开类 disabled + `title='只在跑 PodChat 那台电脑上有效'`（执行器也 no-op）；FilesPanel 删除保留（仅 `root !== 'extra'`，confirm 逐字 `删除「${entry.name}」？会移进回收站。`，成功删含该 path 的 preview 时 `closePreview()` + `load()` 刷新）；仅 self/ 传 agent（shared / extra 剥 undefined），附件 delete no-op；`MessageBubble` 的 `Attachments` 加右键 / 触摸 500ms·8px 长按 / 键盘 Shift+F10·ContextMenu 三入口（`preventDefault+stopPropagation` 防叠气泡菜单），局部 menu / err / isLocal，图片分支未改，`.attachError`。测试：新增 `scripts/accept-file-preview.mjs` 18 项（5a 16 / 5b 2）并登记 `suites.mjs`；`accept-file-manager` 2 条字符串搬家断言改指 `FileActionMenu.tsx`（仍 32）；`routes-snapshot.json` total 147→148 + files 域加新路由；`CONFIG.md` 因 `types.ts` 行号 +4 重生成（仅行号）；先红：5a 1/16→16/16、5b 16/18→18/18，B-1 后 #14 加回归仍 18/18；`npm run typecheck` 0；手测（v1174-ui，隔离 2351 + 独立 headless Chrome，未写 live）首轮 B-1 已修并复测 8/8 场景 + 23/23 步骤；全量：首次 167 套 / 5191 项全绿 450.9s（`tmp/accept-v1174-full.log`），手测修正后再次全量复验 167 套 / 5191 项全绿 461.1s（`tmp/accept-v1174-full2.log`）；`/api/health` = `version 1.17.4 / schema 15`（pid 91496，vault 已解锁）；schema 仍 v15、零新增 npm 依赖；**已打包签名并发布 GitHub release `v1.17.4`（只挂 zip，便携包 33/33）**，`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0~v1.17.4 合并待六月点头。细节 → [changelogs/CHANGELOG-v1.17.4.md](changelogs/CHANGELOG-v1.17.4.md)；交接 → [handoff/HANDOFF-20261223-v1.17.4.md](handoff/HANDOFF-20261223-v1.17.4.md)。
- **上一版（v1.17.3，2026-12-23，by 知理）**：#2 会话标题置顶 + #3 气泡悬停完整日期时间 / 纯表情补常驻时间 / 复制 Markdown 用 `displayedAt` + #6 抽签首槽避让（PLAN v3 定稿；六月 2026-12-23 拍板并回「其他没问题，开工」；2 个实现子代理 v1173a-impl / v1173b-impl + 根会话核验）。`context.ts` 的 `buildStatic()` 在 `identity` 段最前加 `## 当前会话`（群聊 `群聊「标题」` / 空标题群 `群聊「（无标题）」` / 私聊 `一对一私聊（会话标题「标题」）` / 空标题私聊 `一对一私聊`，仍 24 字截断），图例紧随标题行之后；删 `## 说话约束` 旧标题从句、标题整份只出现一次；`segmentHashes.name='identity'` 覆盖 `## 当前会话` + 标题 + 图例（升级后 hash 再变一次），`skeletonChars` 仍只量 memory + rules。`messageTime.ts` 增 `fmtClock` / `fmtFullTime`；`MessageBubble.tsx` 三条渲染路径（普通气泡 / `kind='sticker'` / `stickerOnly`）共用 `HoverTime` / `MessageTimeText`，纯表情两分支补常驻 `.time` 与浮层；`.time` 带 `title` / `aria-label` 完整 `YYYY-MM-DD HH:MM:SS` 与 `tabIndex=0`，`.hoverTime` 绝对定位、`pointer-events:none`、`.row:hover` / `.row:focus-within` 显示；`toMarkdown` 改用 `displayedAt(msg)`（格式不变）；按天分组仍按 `createdAt` / seq；旧 `fmtTime` / `fmtHoverTime` 导出删除。`repo.lastDeliveredSpeakerId(chatId)` 只读 helper（复用 `isDeliveredMessage`，按 chat 全历史跨 session）；`startRoundFromMessage` / `previewRound` / `runRound` 自动接力每子轮按当时 DB 重取；`pickSpeakers` 避让自动池首槽（firstPool / restPool，池 / 权重 / want 不减员；显式 @ / lastSpeaker 不在 eligible 走旧逻辑；唯一候选回退 `lastSpeakerFallback=true`）；`PickResult` / `PickMeta` / `pick_json` 增可选 `lastSpeakerId` / `lastSpeakerFallback`；auto-continue 子轮 pick 不写 `pick_json`；每次 pick / preview 多一次只读 SQL。新增 `scripts/accept-message-ux.mjs` 12 项（先红 2/12 → 绿 12/12）与 `scripts/accept-last-speaker.mjs` 14 项（先红 5/14 → 绿 14/14）；`accept-provenance` / `accept-v1131-fixes` / `accept-message-time` 改判据或窗口、项数不变；全量 167 套 / 5191 项（`accept-count --write` 对账）；schema 仍 v15；**待发布（未打包、未发版）**。细节 → [changelogs/CHANGELOG-v1.17.3.md](changelogs/CHANGELOG-v1.17.3.md)；交接 → [handoff/HANDOFF-20261223-v1.17.3.md](handoff/HANDOFF-20261223-v1.17.3.md)。
- **上一版（v1.17.2，2026-12-23，by 知理）**：`messages.completed_at`（schema v15）+ 历史消息时间戳进上下文（PLAN v3 定稿；六月 2026-12-23 拍板并回「其他没问题，开工」；1 个实现子代理 v1172-impl + 根会话核验）。`messages` 新增可空 `completed_at INTEGER`，`SCHEMA_VERSION` 14 → 15、老库经 `ensureColumn` 幂等补列（旧行保持 NULL 不回填）；`repo.updateMessageStatus(id, status, at = Date.now())` 只在 `done | error | aborted` 终态写 `COALESCE(completed_at, ?)`，`streaming` / `queued` / `interrupted` 不写、`reconcileStale` 的 `interrupted` 保持 NULL；`retry` / `continue` 新建 attempt 行各自记时；`created_at`、冷却、摘要日期、导出、成本账本、`latency_ms` 不变；DTO / `api/ext` 增 `completedAt`（始终带键、可空），侧栏预览 `at` 与 web `displayedAt`（新增 `apps/web/src/lib/messageTime.ts`）仅在 `sender_kind='agent'` 时取 `completedAt ?? createdAt`。`context.ts` 新增 `formatPromptMessage`：时间戳在说话人前缀后、本地时区秒级零填充，非 agent / 旧行 / 未完成 / 完成==落库单 `[YYYY-MM-DD HH:MM:SS]`，agent 终态且完成时刻不同 `[开始 → 完成]`；静态段 `identity` 顶部加常量图例（`segmentHashes.identity` 变一次，`skeletonChars` 不变）；`renderMessageText()` 不动，原文窗预算按格式化后全文（含前缀 + 时间戳 + 正文）计 token；`## 现在` 仍分钟级。新增 `scripts/accept-message-time.mjs` 18 项（先红 0/18 → 绿 18/18），13 个既有套件只改 schema / health 版本字面 14→15（`accept-provenance` 未改仍绿）；全量 167 套 / 5191 项（`accept-count --write` 对账）；**待发布（未打包、未发版）**。细节 → [changelogs/CHANGELOG-v1.17.2.md](changelogs/CHANGELOG-v1.17.2.md)；交接 → [handoff/HANDOFF-20261223-v1.17.2.md](handoff/HANDOFF-20261223-v1.17.2.md)。
- **上一版（v1.17.1，2026-12-23，by 知鱼）**：`memory_search` 切词修复（DESIGN §B v2.1 定稿 + v2.2 实施注记，六月 2026-12-23 回「开工」；1 个实现子代理 + 根会话核验）——schema 不变 v14、零新增 npm 依赖。`apps/server/src/core/memory.ts` 重写 `extractKeys`（`retrieve` 不动）：复合技术串预提取（`v1.13.1` / `outbound.ts` / `core/outbound.ts` 各自成桶排最前并从正文抹掉）、ASCII 段完整原词（小写）+ 驼峰子词（≥2 字符）去单字符与 `STOP_EN` 高频英文停用词且禁 4/3/2 滑窗、CJK 段沿用 `STOP_N` / `STOP_1` + 4/3/2 滑窗并每段独立成桶、按段轮询（Round-Robin）配额（`limit` 默认 16、`retrieve` 传 12 即 12）。`scripts/accept-goldset.mjs` GOLD 20 → 28（+6 英文/混合正例 Top-1、+2 高混淆英文负例 `outageFlag` / `credible_store_v2`）+4 条 `extractKeys` 单测（含 Round-Robin `limit=4`），总项 30 → 42；先红 35/42（GOLD 26/28）→ 后绿 42/42；全量 167 套 / 5191 项全绿，`typecheck` 0 错、`build` 通过、`dist` 已重启并解锁；已打包签名并发布 GitHub release `v1.17.1`（只挂 zip，便携包 33/33）。细节 → [changelogs/CHANGELOG-v1.17.1.md](changelogs/CHANGELOG-v1.17.1.md)；交接 → [handoff/HANDOFF-20261223-v1.17.1.md](handoff/HANDOFF-20261223-v1.17.1.md)。
- **上一版（v1.17.0，2026-12-22，by 知鱼）**：R6a `web_fetch` 本地直连（DESIGN §A v2.1 定稿，六月 A1 提前、A6 按默认拍板；按六月定的「每小批派一个新子代理、根会话只指挥 + 核验」跑了 3 批共 26 项）——schema 不变 v14、零新增 npm 依赖。`core/outbound.ts` 新增 `OutboundContext.minRing?: 0|1|2` 与 `TARGET_RING_BLOCKED`（`PODCHAT_TARGET_RING_BLOCKED` 映射进 `extractSafeFailureSummary`）、hop-0 字面量硬拒、直连全跳 per-chain `makeRingGuardedLookup`（可选错误工厂）与 `floorRing ≥ minRing`；新增 `core/html-extract.ts` 单遍字符状态机（TEXT / TAG_OPEN / TAG_ATTR_QUOTE / COMMENT / RAW_SKIP，跳过 script/style/noscript/template/svg/iframe、nav/footer/aside 嵌套深度、title 与 article/main 主内容 ≥200 字且 ≥25%、块级换行、li/td/th/tr、实体、6000 字）；`core/websearch.ts` 的 `SearchConfig` 增 `fetchMode`（默认 api）/`localFetchForceDirect`（默认 false），local 分支走 `outboundFetchWithCleanup` + `minRing: RING_PUBLIC` + forceDirect + timeoutMs，非 2xx 与 7 种文本 MIME 白名单，解压后 2 MiB 流式硬截断 + `reader.cancel()`，响应头 charset > 前 64 KiB meta > utf-8，HTML→`extractHtml`，成功记 0 元 `cost_ledger`（detail `fetch mode: 'local' ...`）；`webToolsIfReady()` 的 `enabled` 总闸 + 独立就绪，`web_fetch` 描述改「返回正文纯文本，最多 6000 字」；`core/cost.ts` 增 `recordZero?: boolean`（缺省不变，仅显式 true 才落 0 元行）；`GET /api/search` 增 `searchReady`/`fetchReady`/`fetchViaProxy`（`ready` 保持旧口径），`PUT /api/search` 白名单收两字段；前端 `api.ts` / `SearchTab.tsx` 补「网页抓取方式」两档、抓取就绪、代理信任警告原文与「本地抓取强制直连」；`CONFIG.md` 重生成（全局设置键 24→26）。新增 `accept-web-fetch-local` 26 项；全量 167 套 / 5191 项全绿（485.4s），`typecheck` 0 错、`build` 通过、`dist` 已重启 pid 71160、vault 已解锁；设置页 UI 已用隔离 headless Chrome 手测（切 local、勾强制直连、切回 api 并恢复原配置，截图 `tmp/ui-check-local.png`），代理信任警告的实机视觉因环境无全局代理未触发（W23/W25 已有断言）；已提交推送 `origin/main`（`b208400` / `e0d2454` / `231c693`）、已打包签名并发布 GitHub release `v1.17.0`（只挂 zip，便携包 33/33）；`remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 合并待六月点头。细节 → [`changelogs/CHANGELOG-v1.17.0.md`](changelogs/CHANGELOG-v1.17.0.md)；交接 → [`handoff/HANDOFF-20261222-v1.17.0.md`](handoff/HANDOFF-20261222-v1.17.0.md)。
- **上一版（v1.16.1，2026-12-20，by 知鱼）**：R4b 外部 Agent 发图（DESIGN §B / §5.2 v4 定稿，3/3「能」，六月 A4 拍板并回「开工吧」）——零 DB schema 变更、零新增 npm 依赖，新增 `apps/server/src/core/ext-media.ts` 实现 `extMediaMutex` 单锁 + `.tmp` rename 原子写、`data/blobs/.ext-staging/quota.json` 与 `index.json` 唯一真源、两段式 `'staged' → 'claiming' → 'consumed'` 落库优先防丢图（失败回滚 `'staged'` 保留文件，上传成功即扣配额且失败/过期不退）、`initExtMedia()` 启动崩溃恢复与 10 分钟定时清扫进 `.ext-trash/`（7 天 / 200 MiB FIFO）；`core/external.ts` 新增独立开关 `external.image_enabled`（默认 `false`）及 `image_per_day` / `image_mb_per_day`（默认 50，`0 = 不限` 受 500 张 / 500 MiB 单日硬顶约束）；`api/ext.ts` 独立流式作用域新增 `POST /api/ext/uploads/image`（写限流 20/min、5 MiB 流式截断返 413、魔数硬拒 SVG 返 400）与带图 `POST /api/ext/chats/:id/messages`（1..4 张、允许空文本、禁裸 `blob` hash、先查 `clientMsgId` 幂等、关开关即止血 403、外部附件脱敏白名单仅 `{ name, mime, size }`、`/ext/me` 自报）；`core/orchestrator.ts` 抽共享 `runEntryVision` 与 `setVisionHookForTest`、`core/repo.ts` 增 `hasMessageWithExtUploadId`、`core/extaudit.ts` 增 `upload_image`/`upload_expired`/`media_recovery`、`main.ts` 启动恢复；前端 `api.ts` & `ExternalTab.tsx` 补发图设置面板，同步 `EXTERNAL-API.md` 与 `CONFIG.md`。新增 `accept-ext-image` 18 项；浏览器发图面板 UI 未手测，`v1.16.0`+`v1.16.1` 已提交推送并打包签名发布 GitHub release `v1.16.1`（只挂 zip，便携包 33/33）。细节 → [`changelogs/CHANGELOG-v1.16.1.md`](changelogs/CHANGELOG-v1.16.1.md)；交接 → [`handoff/HANDOFF-20261220-v1.16.1.md`](handoff/HANDOFF-20261220-v1.16.1.md)。
- **上一版（v1.16.0，2026-12-20，by 知鱼）**：R4a 外部通道在线心跳（DESIGN §A v4 定稿，六月确认开工前报告后回「开工」）——零 DB schema 变更，新增 `apps/server/src/core/ext-presence.ts` 以统一 `ONLINE_LEASE_MS = 35_000` 短租约制管理外部 Agent 在线态（5s 巡检 + `timer.unref()`，在 `registerExtRoutes` 绑定 `onClose` 释放，经 `core/bus.ts` `emit()` 广播边沿 `ext_presence`，导出双门禁测试钩子 `setExtPresenceClockForTest` / `resetExtPresenceForTest`）；`core/types.ts` 追加 `WsEvent` `ext_presence`，`core/dto.ts` 的 `toAgentDto` 仅对 `kind === 'external'` 增 `online` / `last_seen_at`（未交互为 `null`，hosted 不变）；`api/ext.ts` 在 `authenticate()` 后调轻量 `touchExtSeen`，新增 `POST /api/ext/heartbeat`（复用读限流 120/min，超限 429 `EXT_RATE_LIMITED`），`GET /api/ext/chats` 同次 `now` 快照新增顶层 `me` 并对 `members[]` 外部成员增 `online` / `lastSeenAt`，`GET /api/ext/chats/:id/wait` 挂钩 `reply.raw.on('close')` / `finally`（无近 35s 显式心跳的纯 `/wait` 主动断开 `<= 1s` 下线，正常返回保租防闪烁，240s NAT 半开经 36s 巡检必翻离线）；前端 `types.ts` / `store.ts` / `RightPanel.tsx` / `RightPanel.module.css` 补 `ext_presence` 局部更新与外部成员绿/灰在线圆点及悬停最后活跃时间（`typingDot` 优先）；同步 `EXTERNAL-API.md` 与 `CONFIG.md`。新增 `accept-ext-presence` 13 项；已随 `v1.16.1` 一并提交推送并打包发布，浏览器 UI 视觉待手测。细节 → [`changelogs/CHANGELOG-v1.16.0.md`](changelogs/CHANGELOG-v1.16.0.md)；交接 → [`handoff/HANDOFF-20261220-v1.16.0.md`](handoff/HANDOFF-20261220-v1.16.0.md)。
- **上一版（v1.15.1，2026-12-20，by 知鱼）**：快车道实机排障补丁（修复 Google Cloud Vertex AI 端点拉取模型列表 404）——Vertex AI Model Garden `publishers.models.list` 不带 `/projects/<p>/locations/<loc>` 且仅 `v1beta1` 可用，`apps/server/src/providers/gemini.ts` 新增导出 `resolveGeminiListModelsBase(apiBase)` 仅在 `listModels()` 内剥离项目/区域前缀并切换 `v1beta1/publishers/<pub>`，翻页上限由 3 页扩至 10 页并稳定置顶 `gemini-*`（`stream()` / `vision` 保持不变）；`scripts/accept-google-adc-oauth2.mjs` 新增 #24 断言（23→24 项），同步 `scripts/accept-provider-gemini.mjs` 与 3 处版本号及配套文档。真实 GCP Service Account 对 Vertex AI `global` 端点实测 `POST /api/providers/p_mxu9mbu0/test` 返回 `ok: true` / `OAuth2 连通，39 个模型`，`GET /api/providers/p_mxu9mbu0/models?refresh=1` 实刷 39 个模型；`v1.15.1` 已提交推送并打包签名发布 GitHub release `v1.15.1`（仅挂 zip，便携包 33/33），`D:\PodChat-remote` 仍停在 `v1.13.1-remote.1` 待六月确认合并。细节 → [`changelogs/CHANGELOG-v1.15.1.md`](changelogs/CHANGELOG-v1.15.1.md)；交接 → [`handoff/HANDOFF-20261220-v1.15.1.md`](handoff/HANDOFF-20261220-v1.15.1.md)。
- **上一版（v1.15.0，2026-12-20，by 知鱼）**：Google Cloud ADC / OAuth2 认证模式（DESIGN v2.1 定稿，3 轮小克 / 小白 / 小嘎 3/3「能」、阻塞 0，六月 A3 按默认拍板）——零 DB schema 变更、零新增运行时依赖，新增 `providers/google-auth.ts` 实现 `service_account`（RS256 JWT 签发）、`adc_authorized_user`（`refresh_token` 换票）与受控 `adc_file`（仅 `env` / `gcloud_default`，Windows 读 `APPDATA`），以全量凭据指纹 `credentialFingerprint`、单调代际号 `cacheGeneration`、单飞取消隔离、写回/401 前三重复验（`!locked && gen && fp`）与 `token_uri` 白名单（`PODCHAT_TEST_OAUTH_TOKEN_URL` 仅在隔离态生效）防上锁竞态与换私钥误命中；拆出无环 `providers/config.ts` 根治 `gemini.ts → google-auth.ts → providers/index.ts` ESM TDZ 循环依赖；`core/outbound.ts` 新增 `'oauth_token'` 满足 AST C6，`vault.ts` 与 `routes/providers.ts` 挂接 `invalidateGoogleTokenCache`，`/api/providers` 与 `/api/bootstrap` 对非 `api_key` 及未知 `authMode` 严格 fail-closed 禁调 `maskSecret`；`providers/gemini.ts` `resolveHeaders` 覆盖 `stream`/`vision`/`listModels`/`test`（未输出 chunk 前 401 单次刷新、Vertex 404 返 `ok:false` 并注明令牌获取成功、`VaultLockedError` 透传 423）；前端 `ProvidersTab.tsx`（672 行，零增顶层声明）+ `gemini-auth-helpers.ts` 补认证模式切换、JSON 导入、Vertex URL 助手与 `adc_file` 卡片徽章；同步 `CONFIG.md` 与 `SUITES.md`。待真实 GCP 外网 Vertex AI 端点与浏览器 UI 实机手测；已提交推送并打包签名发布 GitHub release `v1.15.0`（仅挂 zip，便携包 33/33）；`remote` 合并待六月确认。细节 → [`changelogs/CHANGELOG-v1.15.0.md`](changelogs/CHANGELOG-v1.15.0.md)；交接 → [`handoff/HANDOFF-20261220-v1.15.0.md`](handoff/HANDOFF-20261220-v1.15.0.md)。
- **上一版（v1.14.1，2026-12-20，by 知鱼）**：卫生与结构插空批（DESIGN §A v3.1 定稿，3 轮小克 / 小白 / 小嘎 3/3「能」、阻塞 0，六月 A7 拍板）——B1 `AgentsTab` 已拆解为 482 行 + `settings/agents/` 子组件（`AgentProfileForm.tsx` 213 行、`AgentModelTierCards.tsx` 416 行）与零 DOM 纯函数 `agent-form-helpers.ts`（`buildAgentSavePayload` / `applyUtilityTierSelection`），清理废弃注释，同步 `accept-settings-split`（覆盖 `settings/agents/*.tsx` 与统一 `<=900` 行红线，`settings-decls.json` 47 项零漂）及 `accept-v113-ui-and-small` 指向；B5 `StickerTab.tsx` 读取 `GET /api/stickers` 的 `conflict` 字段，提供顶部告警条、「仅看冲突 / 查看全部」筛选切换（仅看冲突时跨组汇总并禁拖拽、冲突清零自动退回）、冲突卡片红徽章与「去改名」一键聚焦；E1 `ChatView.tsx` 群顶栏成员数旁对 `rules_mode === 'inherit'` 展示可点击「跟随全局」轻徽章直达群规则设置；E2 `core/dto.ts` 抽出 `formatAgentDisplayName(agent)`（外部返 `【<name>·外部】`），由 `context.ts`、`summarize.ts`、`reflect.ts` 三处统一调用；B3/B4 合并 `RISK-ASSERTIONS-v0.21.12.md` `#52~#59` 进主表（总计 59 条），清理 `todo/TODO.md` 过时项并修正旧快照。待实机 UI 手测（`wait` 工具层 DSH/zcode 两格实测经六月确认延后至动 DSH 插件前）；已打包签名并发布 GitHub release `v1.14.1`（含 v1.14.0，仅挂 zip）。细节 → [`changelogs/CHANGELOG-v1.14.1.md`](changelogs/CHANGELOG-v1.14.1.md)；交接 → [`handoff/HANDOFF-20261220-v1.14.1.md`](handoff/HANDOFF-20261220-v1.14.1.md)。
- **上一版（v1.14.0，2026-12-20，by 知鱼）**：归档文件夹删除整个已归档会话（DESIGN v3.1 定稿，3 轮小克 / 小白 / 小嘎 3/3「能」、阻塞 0，六月 A2 拍板）——`brake-control.ts` 新增 `deletingChats` 锁原语、`isChatBraked`（覆盖全仓 29 处生产调用点）在删除态或会话缺失时纯同步返 `true` 且生产删除路径不再调 `dropBrakeEpoch`；`repo.ts` 的 `deleteChat(id)` 同事务级联删群级记忆（`owner_kind='group'` 及 FTS/revisions/vectors，不动 `agent`/`user` 记忆）与既有 7 表，保留 `cost_ledger`/`vision_cache`/`data/blobs/`/`data/avatars/`；`routes/chats.ts` 补齐 `DELETE /api/chats/:id` 的 `409 DELETE_IN_PROGRESS`、`404 NOT_FOUND`、`?archivedOnly=1`（`409 CHAT_NOT_ARCHIVED`）、`bumpBrakeEpoch` + `abortChatActivity` + `deleteChat` + `dropStickerWindow` + `chats_changed` 广播，`PUT /api/chats/:id` 归一化 `archived`（非法返 `400 INVALID_ARCHIVED`）且仅 `0→1` 中止在途，写/重试/续写/开轮与外部写入删除中统一拒 `409 DELETE_IN_PROGRESS`；`reflect.ts`/`summarize.ts` LLM 返回后在 `BEGIN IMMEDIATE` 事务首句复验 `chats`（与 `sessions`）消除 TOCTOU；`api/ext.ts` 的 `/wait` 轮询步进调至 150ms 并以 `reason: 'chat_gone'` 早退（实测 73ms）；前端补齐 `api.deleteChat(id, { archivedOnly })`、`reconcileActiveChatOnBootstrap` 退避及归档弹窗危险红「删除」+ 独立二次确认浮层（下方「已归档的会话段」保持只读并标注不支持单独删除）；同步 `CONFIG.md`。待实机手测；暂未打包发版。细节 → [`changelogs/CHANGELOG-v1.14.0.md`](changelogs/CHANGELOG-v1.14.0.md)；交接 → [`handoff/HANDOFF-20261220-v1.14.0.md`](handoff/HANDOFF-20261220-v1.14.0.md)。
- **上一版（v1.13.1，2026-12-19，by 知鱼）**：排障修补与气泡时间调整（PLAN v2.2 定稿，2 轮小克 / 小嘎 / 小白 3/3「能」、阻塞 0，六月拍板开工）——修复上下文重复发送本轮触发消息与群聊后手复读（`picked` 零改写保原图索引与 Prompt Cache 前缀，末尾独立易变 `tail` 按 `triggerMessageId` 走 2 态，`startRoundFromMessage` 显式必传 `sourceIsTrigger`，`findTriggerMessageForReply` 替代 `retry`/`continue` 原 `lastN(6)`，`mock.ts` 加固 `lastUserText`）；修复 `gemini.ts`/`anthropic.ts` 相邻同 role 合并无换行粘连（保留多块后块前置 `\n\n`）；补齐 `MessageBubble.tsx` 纯表情右侧用户头像与 `store.ts` `refreshStore`/`onReconnect` 同步 `me`；`repo.ts` 共用 `timelineVisibleWhereSql` 统一计数口径，前端补齐 `fetchMessagesForView` 按段按需拉取、`messagesReqId`/`inFlightWsMsgs` 护栏、向上翻页、停旧段发消息切落点、WS 分段隔离与计数统一；气泡时间升级为正文 `HH:MM:SS` + 悬停 `MM-DD HH:MM:SS`。细节 → [`changelogs/CHANGELOG-v1.13.1.md`](changelogs/CHANGELOG-v1.13.1.md)；交接 → [`handoff/HANDOFF-20261219-v1.13.1.md`](handoff/HANDOFF-20261219-v1.13.1.md)。
- **上一版（v1.13.0，2026-12-19，by 知鱼）**：Provider 原生 Adapter 补全与顺路小项（DESIGN v3.1 定稿，3 轮小克 / 小嘎 / 小白 3/3「能」、阻塞 0，六月回「开工吧」）——修复 `openai-compat` 丢 `extra_content` / `thought_signature` 400 与缺 `index` 聚合；新增 `ProviderOpaqueBlock` / `providerBlocks` 内存多跳签名载体（全量独占回灌、跨 adapter 隔离、`toolRound === 0` 去图重试守卫）；修正 `core/cost.ts:360` 扣减 `cacheWrite` 并全链打通 `tokens_cache_write`；落地 `providers/anthropic.ts`（Messages API / `cache_control` / `tool_result` 前置 / 思考防 400 / `redacted_thinking` 字节保真）与 `providers/gemini.ts`（GenerateContent SSE / `x-goog-api-key` / `models/` 剥离 / `/openai` fail-closed / 世代 `thinkingConfig` / 分片合并 flush 产出 `providerBlock`）；`core/vision.ts` 复用原生 adapter 识图；前端补原生预设联动与误配提示；顺路补齐搜索超时 `timeoutMs`（3~120s）、`files.ts`/`preview.ts` 路径前缀报错回显与 `shared/` 提示、`EXTERNAL-API.md` 6 处对账与 `accept-proxy.mjs` #29 动态版本号。细节 → [`changelogs/CHANGELOG-v1.13.0.md`](changelogs/CHANGELOG-v1.13.0.md)；交接 → [`handoff/HANDOFF-20261219-v1.13.0.md`](handoff/HANDOFF-20261219-v1.13.0.md)。
- **上一版（v1.12.0，2026-12-18，by 知理）**：R3b 出站代理配置（DESIGN v2.1 定稿，2 轮小克 / 小嘎 / 小白 3/3「能」、阻塞 0，六月回「按建议来吧，可以开工了」）——`core/proxy-config.ts`（`outbound.proxy` JSON + 成对信封凭据 + Layer 4 优先级 + 稳定 resolver）；`outbound.ts` Map+LRU16 / `PROXY_AUTH_LOCKED` / `resetOutboundProxyAgents`；vault 重包代理 DEK、backupDb DELETE 凭据行、删 provider 同事务清；3 条 API + SecurityTab「出站代理」/ ProvidersTab「代理覆盖」。细节 → [`changelogs/CHANGELOG-v1.12.0.md`](changelogs/CHANGELOG-v1.12.0.md)；交接 → [`handoff/HANDOFF-20261218-v1.12.0.md`](handoff/HANDOFF-20261218-v1.12.0.md)。
- **上一版（v1.10.0，2026-12-13，by 知鱼）**：R2b 工具调用残渣解析恢复执行与通用审计写入器（DESIGN v5.1 定稿，小克 / 小白 5 轮评审 2/2「能」，阻塞项 0）——
  ① **线性扫描残渣解析器**：`core/residue.ts` 抽出共用切点 helper；新建 `core/residue-recover.ts` 手写 O(N) 扫描器（仅认 GLM `<arg_key>/<arg_value>` 形态 A/B，硬拒 JSON 变体、重复 `<arg_key>` 与参数值内含残渣标记），双闸白名单收口为仅 L0 9 个零费只读工具 + 严格 Schema 校验与类型 Coercion。
  ② **状态机与 400/422 降级**：默认关，逐 provider 经 `extra.residueRecover === true` 显式开启（「设置 → 供应商」表单补齐复选框并保留 `extra` 其余键）；四条件触发、强制非空文本回灌、单轮恢复上限 `MAX_RECOVER_ROUNDS = 2`、`catch` 顺位重排（`AbortError` → `maxTokensLimit` → E1 400/422 无 0 输出门槛短路降级 → 带图 4xx → 省电 404），降级终态 `status:'done'` 并统一写入 `body.trace` 人话。
  ③ **通用审计写入器**：`core/audit.ts` 新增 `createAuditWriter()` 工厂落地独立通道 `data/audit/residue.jsonl`（补齐 R1 遗留 `residue_alert` 及 `residue_recover` 审计行），`GET /api/audit` 支持可选 `?channel=residue`（非法值 400）。
  ★ **行为变化**：所有既有供应商默认关闭无感；开启 `extra.residueRecover` 后中转吐出的 L0 只读残渣会被恢复执行并走文本回灌；`GET /api/audit` 新增可选 `channel` 参数；schema 不变（v14）。
  细节 → [`changelogs/CHANGELOG-v1.10.0.md`](changelogs/CHANGELOG-v1.10.0.md)；设计 → [`design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md`](design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md)；评审 → [`reviews/20261213/REVIEW-20261213-r2b-residue-recover.md`](reviews/20261213/REVIEW-20261213-r2b-residue-recover.md)。
- **上一版（v1.9.4，2026-12-13，by 知鱼）**：R2a 纯结构重构与流式性能优化（方案 §4 的 R2a，功能行为与 schema 不变）——
  ① **拆 `core/turn.ts`**：2431 行 → 1432 行主入口 + `core/turn/{types.ts,stream-hop.ts,tool-loop.ts}`，抽离单跳流式消费、多跳工具执行与双路回灌、围栏渲染函数及共享类型，主文件保留全部原有对外导出；`scripts/lib/source.mjs` 新增 `turnSource()`，10 套按源码读 `turn.ts` 的验收脚本迁移至 `turnSource()` 且不放宽正则。
  ② **流式残渣 O(N²) 收口**：`core/residue.ts` 新增线性增量状态机 `createStreamResidueGuard()`（跨 chunk marker、围栏/行内成对反引号豁免、未闭合反引号行尾补判、命中即熔断、`reset()`），替代流式逐 chunk 全量调用 `stripToolResidue(text)`；定稿前仍由 `turn.ts` 统一跑一次 `stripToolResidue(text)`。
  ③ **真源表对齐**：`turn.ts` 瘦身后重生成 `docs/reference/CONFIG.md`（`PODCHAT_DEBUG_TIMING` 行号 88 → 71），`accept-config-doc` 10/10。
  ★ **行为变化**：无外部接口与协议变化；schema 不变（v14）；纯结构重构暂未打包发版。
  细节 → [`changelogs/CHANGELOG-v1.9.4.md`](changelogs/CHANGELOG-v1.9.4.md)；交接 → [`handoff/HANDOFF-20261213-v1.9.4.md`](handoff/HANDOFF-20261213-v1.9.4.md)。
- **上一版（v1.9.3，2026-12-12）**：R1.5 插空池五件（方案 §4 的 R1.5，`PLAN-20261212-R1.5`；本轮**没拉群评审**，方案已在上游定稿，六月直接说「继续开发podchat，整理好内容后开工」）——
  ① **`turn.ts` 两处声明瑕疵**：`useNativeToolRole` 的影子声明删掉（内层漏 `toolsForNative`，text-protocol 模式会走错回灌分支）；`turnStart` 从模块级变量改成按 `msgId` 的进程内 Map（`finally` 摘除），`markTurn` 调用点一个没改。
  ② **`extension` 合并补元数据**：`replaceMemory` 增 `addTags`（并集去重）与 `importance`（取 `max`）；FTS 用合并后的标签重建（以前用旧 `tags_json`）；三个调用点（`memory_insert` / 手动补录 / 反思）都真传下去了；`memory_replace` 不受影响。
  ③ **双实例**：`/api/health` 加 `pid` / `port` / `instanceId`，`.runtime.json` 加 `instanceId`；**选端口改成「先连一下再绑」**（`portAnswers()`，有人应答就顺延 —— 这是唯一挡得住「`0.0.0.0` + `127.0.0.1` 并存」的办法，`SO_EXCLUSIVEADDRUSE` 实测挡不住）；启动器比「记录的那个」与「应答的那个」，不一致 → 拒绝再起；`--stop` **只收自己数据目录里的实例**（并存时应答方可能属于另一个包）。★ 实测校正三条：同地址双绑是 `EADDRINUSE`；并存时**新连接打到后绑的具体地址那个**；进程内自探永远打回自己（那版探针已删）。
  ④ **配置真源表**：`scripts/gen-config-doc.mjs` → `docs/reference/CONFIG.md`（28 群规则键 + 24 全局设置键 + 19 环境变量），`accept-config-doc` 逐字节守。改 `core/` 默认值后要重生成一次。
  ⑤ **zcode MCP 桥 diff**：`docs/reference/c19/`（222 增 / 16 删，`git apply -p1` 可用）；**没动小嘎的工作区**。
  ★ **行为变化**：`/api/health` 多 3 个字段（只增）；extension 合并会更新标签/权重（只对新发生的合并生效）；便携启动器遇到双实例会**拒绝启动**。
  细节 → [`changelogs/CHANGELOG-v1.9.3.md`](changelogs/CHANGELOG-v1.9.3.md)；施工单 → [`plans/20261212/PLAN-20261212-R1.5.md`](plans/20261212/PLAN-20261212-R1.5.md)。
- **上一版（v1.9.2，2026-12-11）**：结构整理 + 三件卫生（3 批，功能行为不变，`PLAN-20261211-remaining-roadmap` §2 开工、§8 回填；**没拉群评审**，六月看完拍板表直接回「按建议开工吧」）——
  ① **拆 `api/routes.ts`**：3524 行 / 144 条路由 → **43 行编排 + 11 个域文件 + `routes/shared.ts`**；`ServerDeps` 与 7 个文件级函数 + 7 个原在函数体内的辅助（限流 / 错误码 / 原始 body / `toChatDto` / 静态产物表）进 shared；域内顺序逐条保持、`/*` 静态兜底仍最后注册。
  ② **拆 `Settings.tsx`**：5029 行 / 47 个声明 / 11 页签 → **8 行入口壳 + `components/settings/` 16 个文件**（原 `AgentsTab` 已于 v1.14.1 进一步拆出 `settings/agents/` 子组件）；`Settings.module.css` 不搬，`App.tsx` / `ChatView.tsx` 的 import 一行没改。
  ③ **残渣连续计数**：`core/residue.ts` 的 `streakAfter` + `RESIDUE_ALERT_STREAK=3`；`turn.ts` 按 `chatId:agentId` 记进程内 Map，`body.tool_residue` 带 `streak` / `alert`（跨 3 那一次打 `[residue]` 告警）。
  ④ **`wait` 实测 + 发布区锁登记**：`scripts/probe-wait-cap.mjs` 实测 1s→1218ms、3s→3250ms 逐档生效，240 上限在 `ext.ts`；跨进程锁只登记 `KNOWN-ISSUES` 二·十九。
  ★ **行为变化**：无功能变化；**源码路径变了**（路由看 `api/routes/*.ts`、设置页看 `components/settings/*.tsx`，旧路径只剩壳）；`body.tool_residue` 多 `streak` / `alert` 两字段。跨域路由注册顺序与旧单文件不同（域内顺序没变）。
  细节 → [`changelogs/CHANGELOG-v1.9.2.md`](changelogs/CHANGELOG-v1.9.2.md)；方案与排期 → [`plans/20261211/PLAN-20261211-remaining-roadmap.md`](plans/20261211/PLAN-20261211-remaining-roadmap.md)。
- **上一版（v1.9.1，2026-12-10）**：口令口与检索的补丁（4 批 8 件，**卫生三件只取证未删**，`PLAN-20261210-v1.9.1` v3 定稿）——
  ① **口令口**：`/api/unlock` 与 `/api/passphrase` 共用一份失败计数（10 分钟错 8 次 → 锁 5 分钟，锁期 429 + `Retry-After`、不续期；`::1`/`::ffff:127.0.0.1`/v4 归一成同一个桶）。
  ② **异步 scrypt + 整段单飞**：`deriveKek` 改 `crypto.scrypt`；`setPassphrase`/`unlockWithPassphrase`/`changePassphrase`/`lock()` 全走 `withPassphraseOp`，解锁不再堵事件循环，并发改口令不留半截状态。
  ③ **`grep_file` 边搜边回传**：每 20 条命中一批，父进程按 `path:line` 去重；单文件超时 terminate 时，超时前的命中保留（返回里仍报哪个文件超时）。`withSlot` 改 `while` + 唤醒复查，峰值并发不插队。
  ④ **`members` 独立段**：成员从 `rules` 抽出，不吃 1280 骨架预算、自家 400 字上限；8 人群不再砍名单。
  ★ **行为变化**：连错 8 次锁 5 分钟（锁期正确口令也拒）；8 人以上群静态段多「## 成员」段，`segmentHashes` 变了 → 升级后首次请求重新预热 prompt cache。
  ★ **待办**：无（卫生三件已在 2026-12-10 21:05 经六月点头删除）。
  细节 → [`changelogs/CHANGELOG-v1.9.1.md`](changelogs/CHANGELOG-v1.9.1.md)；方案 → [`plans/20261210/PLAN-20261210-v1.9.1.md`](plans/20261210/PLAN-20261210-v1.9.1.md)；评审 → [`reviews/20261210/REVIEW-20261210-v1.9.1.md`](reviews/20261210/REVIEW-20261210-v1.9.1.md)。
- **上一版（v1.9.0，2026-12-10）**：账要对 / 性能别卡 / 静默降级收掉（11 条，`PLAN-20261210-v1.9.0` v3 定稿）——
  ① **钱**：摘要按每次调用现取 adapter、按实际档记账；门控**放行**也记账（以前只记 pass）；多跳改「一轮一行 + 内部 `costOfHops` 逐跳定档求和」，`finalUsage.cost` 同源（预算闸与账本不再两套数），无 `message_id` 列、`calls` 不膨胀。
  ② **性能**：`pickLines` 一次按字节截断（16MiB 单行不再 O(N²)）；`globMatch` 改 O(n×m) DP（`*`/`?` 都不跨分隔符，`name_filter>128` 报错）；`sharedUsage` 改 `lstat` + 显式跳链接 + visited + 深度 64。
  ③ **静默降级**：blob 补文本/代码后缀白名单（`.html/.xml/.svg` 不开放）；FTS 的 `MATCH` 用 `ftsLiteral()` 逐词包引号；前端 `chatLayout` 三处水合；草稿首挂载先读后写；共享预览按完整字符截（不再误判 GBK）。
  ★ **行为变化**：账本口径从 v1.9.0 起改变（历史账不回填）；`name_filter` 超 128 字符直接报错。
  细节 → [`changelogs/CHANGELOG-v1.9.0.md`](changelogs/CHANGELOG-v1.9.0.md)；方案 → [`plans/20261210/PLAN-20261210-v1.9.0.md`](plans/20261210/PLAN-20261210-v1.9.0.md)；评审 → [`reviews/20261210/REVIEW-20261210-v1.9.0.md`](reviews/20261210/REVIEW-20261210-v1.9.0.md)。
- **上一版（v1.8.1，2026-12-10）**：猫猫版 v1.8.0 全库审查的修复批（8 条，全部按 `PLAN-20261209-v1.8.1` 施工）——
  ① 外部 `?before=0` 不再读出全部入群前历史：`extReadMessages(floor)` 变成查询层硬下界；
  ② `queued/streaming`、空 `interrupted`、占位 `aborted` 默认不进 L1/摘要/反思，半截正文保留，刹车 1 恢复；
  ③ LAN 轮换调 `refreshActiveToken()`、`/api/lan` 用实际监听端口；
  ④ `/api/files/open` 按解析后的 `abs` 判高危后缀（补 `.js` 系），`open-workspace` 拒反代头；
  ⑤ `mention` 只在群聊普通发言生效（显式开轮/DM 不受影响），`speak_weight<=0` 真禁抽；
  ⑥ 改口令 `BEGIN IMMEDIATE` + 事务内哨兵回读 + KEK 擦除；
  ⑦ 子轮 `try/finally` 收尾，异常不再留 `queued`；
  ⑧ 回收站配额闸同步/异步共用 + 发布区覆盖/追加所有权。
  ★ **行为变化**：默认 `mention` 的群没被 @ 就不说话了；「吐槽区 / 摸鱼区 / 狐狐月月」已切 `pooled`。
- **上一版（v1.8.0，2026-12-08 晚）**：外部身份当自动化用 ——
  ① **读路径分出「已定稿 / 还在写」**：占位（`queued`/`streaming`）以前被当成「（空）」返回、还把游标推过它
  （那条写完了也永远读不到，小嘎因此误判两轮）。现在 DTO 非 `done` 才带 `status`；
  `core/external.ts` 的 `readCap()` 是唯一口径（`cap = max(floor, 最早未定稿-1)`），
  `/read`、`/messages` 默认推进、`extUnread`、`floorOf`、`/wait` **五处**共用；`chatStats` 也不再算占位。
  ② **`GET /api/ext/chats/:id/wait`**：等一轮。`untilQuiet=1` 时只走 quiet / round_gone / interrupted / timeout
  （**不看 count**，全员 pass 也返回 `spoke:0`）；`roundreg` 加单调 `roundEpoch()` 抓极快轮；
  `interrupted` 只认入口之后新增。`roundToken` 现在真能查（注册表 key 与回执同一个 id）。
  ③ **`GET /api/ext/agents`**：hosted 目录（受 `structure_actions` 门控）。
  ④ **`me.files`** + 新设置 `expose_paths`（默认关；回环 ∧ 未开 LAN ∧ 用户开 → 才给本机绝对路径）。
  ⑤ 插件 **1.2.0**：`status`/`turnOutcome` 渲染、ack 改推 `cursorCap`、`maxChars`、新增 `podchat_wait` / `podchat_agents`
  （**要重启 DSH 宿主才生效**）。
  **细节 → [`changelogs/CHANGELOG-v1.8.0.md`](changelogs/CHANGELOG-v1.8.0.md)；设计稿 → [`design/20261208/DESIGN-20261208-ext-automation-draft.md`](design/20261208/DESIGN-20261208-ext-automation-draft.md)；评审 → [`reviews/20261208/REVIEW-20261208-ext-automation.md`](reviews/20261208/REVIEW-20261208-ext-automation.md)**。
- **这一版（v1.7.4，2026-12-08）**：
  ① **工具调用残渣兜底** —— 网关把 GLM 模板当正文吐回来时（12-07 吐槽区 seq 25，35 token 全裸），
  正文在落库前切掉：认 6 个标记、围栏与行内代码豁免、尾部裸工具名连切、前缀须以句末标点收尾；
  `body.tool_residue` 留痕、**不自动重试**。新套件 `accept-tool-residue`(23)。
  ② **门控说话人** —— `runGate` 拼最近 3 条不再用裸 ULID：用户→名字、自己→「我」、别人→名字、外部→`【名字·外部】`、
  查不到→「某人」（`core/speaker.ts` 的 `gateSpeaker()`）。新套件 `accept-gate-speaker`(13)。
  ③ **群聊机制两句进静态段**（只进群聊）：别把「没出声」当掉线、到达顺序≠发言顺序、一轮说完就收口。
  **骨架段硬顶 900 → 1280**：实测加完两句 私聊 870 / 群聊 1080（1024 会当场截掉这两句，`truncateSkeleton` 从段尾砍）。
  ④ **外部建群 0 = 不限**（六月 12-08 定）—— 闸改成 `limit > 0 && used >= limit`，0 档仍 reserve/计数；
  另加单日硬顶 200（`EXT_CHAT_DAILY_CAP`，防死循环，与 `EXT_CHAT_QUOTA` 分开）；设置页文案 / `EXTERNAL-API.md` /
  DSH 插件 `dsh-podchat-ext` **1.1.3**（显示「建群 不限」，**要重启宿主才生效**）同步。
  **并入未发版的 v1.7.3**（记忆规矩重写 / 会话标题进静态段 / 私有称呼清理 / 外部档案卡）—— 1.7.3 不单独发版。
  **细节 → [`changelogs/CHANGELOG-v1.7.4.md`](changelogs/CHANGELOG-v1.7.4.md)；评审 → [`reviews/20261208/REVIEW-20261208-v1.7.4.md`](reviews/20261208/REVIEW-20261208-v1.7.4.md)**。
- **门控（谁决定「要不要说话」）的事实**（2026-12-07 查证，`core/orchestrator.ts` 的 `runGate`）：
  `gate_mode` 三档 —— `off` 不判（抽中必说）、`local` 不调模型（本地相关性打分，阈值 0.15）、
  `llm` 调一次小模型：persona 前 200 字 + 最近 3 条 → 只让它输出 `{"speak":…,"reason":…}`，
  **max_tokens=8**、10 秒超时（超时按「放行」，不吞发言机会）。
  `llm` 档用哪个模型：先看设置里的「后台用途模型（门控 + 摘要）」`llm.utility_model`（`pickUtility('gate')`），
  **没配/用不了就回落到该 agent 自己的房间档模型**（整轮快照 `tierSnapshot`，省电档也照走）。
  本机现在 `utility_model = null`，所以门控是每个 agent 拿自己的模型在判。
  ★ **同类 bug 已在 v1.7.4 修掉**：以前「别人」是用 `m.sender_id` 拼的（`orchestrator.ts:1193`），
  模型看到 `01M8ZQ9QM8NHS1DSGZCE65WKQ：…` 而不是「小嘎：…」；现在走 `core/speaker.ts` 的 `gateSpeaker()`
  （用户→名字、自己→「我」、别人→名字、外部→`【名字·外部】`、查不到→「某人」）。
  ★ 门控请求实际带 `max_tokens=24`（「8-token 判定」是输出口径），10 秒超时按「放行」。
- 〔v1.7.2〕**「谁在说话」修好** —— 外部 agent 的发言在内部 agent 上下文里不再显示裸 id，
  统一标 `【名字·外部】`；由外部触发的那一轮，「## 现在」块里那条也带前缀（以前是裸正文，
  12-07 猫猫就是把知理发的「67」当成六月）。**不动 `members`**（它决定发言池与 @ 匹配），
  只给原文窗加 `lookupSender()` 回查。顺手：`localIPv4()` 过滤掉 198.18/15 与 169.254/16，
  设置页不再把连不通的代理地址发给手机。**schema 不变**。
  配套插件 `dsh-podchat-ext` 1.1.2（认 `EXT_RULES_INHERITED`）**已于 12-07 16:10 重启 DSH 后生效并实测**。
  **细节 → [`handoff/HANDOFF-20261207-v1.7.2.md`](handoff/HANDOFF-20261207-v1.7.2.md)；CHANGELOG → `changelogs/CHANGELOG-v1.7.2.md`**。
- 〔v1.7.1〕外部改规则不再「假装成功」：`inherit` 群上 `PUT /rules` → 400 `EXT_RULES_INHERITED`，
  `GET /api/ext/chats` 透出 `rulesMode`；闸放在值域校验之后；`rules_mode` 不进白名单。
  配套插件 `dsh-podchat-ext` 1.1.2。**细节 → [`handoff/HANDOFF-20261207-v1.7.1.md`](handoff/HANDOFF-20261207-v1.7.1.md)**。
- 〔v1.7.0〕外部结构口第二刀 —— 加成员 / 退自己 / 改规则；`chats.created_by`（**schema v14**）让群标「由谁建」；
  门禁把「群不存在」与「非成员」合并成同一个 404。私聊与删群不做。**细节 → [`handoff/HANDOFF-20261206-v1.7.0.md`](handoff/HANDOFF-20261206-v1.7.0.md)**。
- 〔v1.6.0〕**分档计价**（长上下文溢价）—— 价目表可配多档，输入达到阈值就按那一档**整单**算；
  没配档的模型行为不变；账本记 `tier_min_tokens` 与档价快照，改价后历史仍解释得清；`recordCost` 顺手改成只查一次价。
  **schema v12 → v13**（新表 `model_price_tiers` + `cost_ledger.tier_min_tokens`），老库自动迁移。
  **不需要重启 DSH 宿主。细节 → [`handoff/HANDOFF-20261206-v1.6.0.md`](handoff/HANDOFF-20261206-v1.6.0.md)；CHANGELOG → `changelogs/CHANGELOG-v1.6.0.md`**。
- 〔v1.5.1〕外部钥匙 409 闸门 / 界面接住 / 列表默认过滤 / `me` 自报结构口 / 取钥匙脚本。
  **细节 → [`handoff/HANDOFF-20261206-v1.5.1.md`](handoff/HANDOFF-20261206-v1.5.1.md)**。
- **库体积**：活库整理后 **53.25 MB**（原 107.41 MB），WAL 归零。后续涨了就跑 `npm run compact-index`（默认 dry-run）。
- 〔v1.3.0〕修 `list_stickers` 条目从来没到过模型（渲染层缺分支）／外部 agent 唤醒（插件加 `trigger`）／空回复可诊断（`body.raw_tail`）／列表瘦身 82%。**★ 要重启 DSH 宿主**。**细节 → [`handoff/HANDOFF-20261204-v1.3.0.md`](handoff/HANDOFF-20261204-v1.3.0.md)；CHANGELOG → `changelogs/CHANGELOG-v1.3.0.md`**。
- 〔v1.2.1〕修 `list_stickers` 看不见清单外（它原来读 epoch 窗口 = 把静态清单抄一遍，小嘎实测搜「龙」0 命中所致）／静态清单固定 30 张、工具查全库／提示说清两层关系。验收 **115 套 3920 项**。**细节 → [`handoff/HANDOFF-20261203-v1.2.1.md`](handoff/HANDOFF-20261203-v1.2.1.md)；CHANGELOG → `changelogs/CHANGELOG-v1.2.1.md`**。
  〔v1.2.0〕间隔线工具名 / 删 `LIST_LIMIT` / `memory_grep` / rethink 上限 → `handoff/HANDOFF-20261203-v1.2.0.md`。
  〔v1.1.0〕会话段滚动条 / 思考过程 / 发言间隔 / 连聊 N 轮 / 外部辅助管理 + 审计 / 六条工具缺陷 → `handoff/HANDOFF-20261203-v1.1.0.md`。
  **v1.0.1 补充**：`mentionsMe` 现算、`POST /api/ext/chats/:id/read`（单调不减推游标）、`@外部` 不再误报已禁用、
  外部 agent 可设头像、DSH 插件 `dsh-podchat-ext`（3 工具）。
  **细节 → [`handoff/HANDOFF-20261202-v1.0.0.md`](handoff/HANDOFF-20261202-v1.0.0.md)（v1.0.0 那轮）；
  逐版说明 → `changelogs/CHANGELOG-v1.0.0.md`；接口速查 → `reference/EXTERNAL-API.md`**。
- **手测**：**2026-12-08 v1.7.4 做了真人链路手测** —— 起 dist，拉小嘎（`glm-5.3-flash`，走 `open-design` 中转，
  就是 12-07 出残渣那条链路）进临时群，让它 `memory_search` 再回答：一轮 315 token、`body.text` 330 字无 marker、
  `tool_residue` 为空；同一群静态段 `skeletonChars = 1095`、`skeletonDropped = 0`、「群聊机制」两句都在、会话标题也在。
  临时群已删。**外部通道仍只有 API 级验收**（`accept-external` 49 项），没做「真人拿 DSH 接入对话」的手测；
  交互层 39 条 2026-11-29 已过（`docs/reference/MANUAL-CHECK-20261126.md` §12）。
- **发布**：**v1.20.3 已打包签名并发布**（GitHub release `v1.20.3` 只挂 zip；发布目录 `backups\release\v1.20.3\`，zip **80,171,204 B（76.5 MB）/ 3329 文件**，sha256 `14f343e081d1bb90b93cea12b20192dbf65108c7a5623ce0ab856f85dd414669`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.20.2 已打包签名并发布**（GitHub release `v1.20.2` 只挂 zip；发布目录 `backups\release\v1.20.2\`，zip **80,161,826 B（76.4 MB）/ 3327 文件**，sha256 `3d1088de97c768f567f03e6067ae7b41d43ab3e64cdeafd29bfa99c04bcf78e6`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.20.1 已打包签名并发布**（GitHub release `v1.20.1` 只挂 zip；发布目录 `backups\release\v1.20.1\`，zip **80,148,204 B（76.4 MB）/ 3325 文件**，sha256 `9f3a6188eff6fbde86d69cc8ea8db647f6a5086902733ae32801b728fed80bce`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.20.0 已打包签名并发布**（GitHub release `v1.20.0` 只挂 zip；发布目录 `backups\release\v1.20.0\`，zip **80,142,993 B（76.4 MB）/ 3325 文件**，sha256 `4e964c26363a0eccbef03b3da1f37bd270406b623a15db823bbfa4ef88258f73`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.19.0 已打包签名并发布**（GitHub release `v1.19.0` 只挂 zip；发布目录 `backups\release\v1.19.0\`，zip **80,076,469 B（76.4 MB）**，sha256 `b5cc6cf1ce4e6f27326c8067af752e9d15861b86de464bd22fe0ac8c80f490e8`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.18.0 已打包签名并发布**（GitHub release `v1.18.0` 只挂 zip，便携包验收 33/33；配套独立插件仓 `dsh-podchat-ext` v2.0.0 tag `773abf8`）。上一已发版：**v1.17.7 已打包签名并发布**（GitHub release `v1.17.7` 只挂 zip；发布目录 `backups\release\v1.17.7\`，zip **80,039,637 B（76.3 MB）/ 3311 文件**，sha256 `ebaad714785e53191e9951a5701863151a42c88f03f4a8603e80dd8b66401242`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.17.6 已打包签名并发布**（含 v1.17.5；GitHub release `v1.17.6` 只挂 zip；发布目录 `backups\release\v1.17.6\`，zip **80,038,515 B（76.3 MB）/ 3311 文件**，sha256 `777113cd2582b93a17c3397c7baab0d4b0b9b6e09d7c53858b6f12e9675f40d9`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.17.4 已打包签名并发布**（GitHub release `v1.17.4` 只挂 zip；发布目录 `backups\release\v1.17.4\`，zip **80,043,028 B（76.3 MB）/ 3311 文件**，sha256 `e239d0cf5b9551372209255659a373932fb329377b34b08c22dad885c2bed020`，签名 + 哈希校验通过，便携包验收 33/33；v1.17.2 / v1.17.3 未单独打包、已含在本包）。上一已发版：**v1.17.1 已打包签名并发布**（GitHub release `v1.17.1` 只挂 zip；发布目录 `backups\release\v1.17.1\`，zip **80,027,236 B（76.3 MB）/ 3311 文件**，sha256 `8c08519eec22adbf79a898265e0de47b954415f2e5f083a68d54070e4f0c3a9d`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.17.0 已打包签名并发布**（GitHub release `v1.17.0` 只挂 zip；发布目录 `backups\release\v1.17.0\`，zip **80,024,591 B（76.3 MB）/ 3311 文件**，sha256 `861141708ce7768444d938cb3aff32dc28bb94c7c5cded818408cb6979f362d9`，签名 + 哈希校验通过，便携包验收 33/33）。上一已发版：**v1.16.1 已打包签名并发布**（含 v1.16.0；GitHub release `v1.16.1` 只挂 zip；发布目录 `backups\release\v1.16.1\`，zip **80,004,679 B（76.3 MB）/ 3309 文件**，sha256 `25ea5daab256fa3ef3e9099ef0bb6945451dec5cbe9d141409164a06ae50412a`，签名 + 哈希校验通过，便携包验收 33/33）。
  上一已发版：**v1.15.1 已打包签名并发布**（GitHub release `v1.15.1` 只挂 zip；发布目录 `backups\release\v1.15.1\`，zip **79,979,252 B（76.3 MB）/ 3305 文件**，sha256 `738ddb46d1dde8aa44ff4166971026efdbeee1b6b9fecbc0acef0124b8ba6cc1`，签名 + 哈希校验通过，便携包验收 33/33）。
  再上一版：**v1.14.1 已打包签名并发布**（含 v1.14.0；GitHub release `v1.14.1` 只挂 zip；发布目录 `backups\release\v1.14.1\`，zip **79,950,025 B（76.2 MB）/ 3301 文件**，sha256 `c9b820424982fa89042b5c938cf367a924de3e8ef6cdfd541358d4e547d0da22`，签名 + 哈希校验通过，便携包验收 33/33；`remote` 分支同步待六月单独点头）。
  上一已发版：**v1.13.1 已打包签名并发布**（含 v1.13.0；GitHub release `v1.13.1` 只挂 zip；发布目录 `backups\release\v1.13.1\`，zip **79,942,181 B（76.2 MB）/ 3301 文件**，sha256 `bf06dc061d70d5166a123bce347a4af4fe841dcd7055fd36118a8f2c0dcd8fd3`，签名 + 哈希校验通过，便携包验收 33/33）。
  上一版 **v1.12.0 已打包签名并发布**（GitHub release `v1.12.0` 只挂 zip；发布目录 `backups\release\v1.12.0\`，zip **79,888,159 B（76.2 MB）/ 3293 文件**，sha256 `f1528098bb31c24689971cfb24627fcd3c46540ddfea4dd6192dcf6059944e29`，签名 + 哈希校验通过，便携包验收 33/33）。
  以下为历史发布记录：
  **v1.9.3 已打包签名并发布**（dist 已 build + 重启，167 套 / 5191 项全绿）。
  本地 `backups\release\v1.9.3\`：zip **79,126,560 B / 75.5 MB / 3061 文件**，解压 169.7 MB；
  sha256 `45eb302c4828a928ecd7524b538ca750d38cdf6a24a9aba527c8b4d9c39714c8`，签名与哈希校验通过，便携包验收 **33/33**。
  **GitHub release `v1.9.3` 只挂 zip 一个附件**（`releases/tag/v1.9.3`），tag = `d603b80`。
  v1.9.2 / v1.9.1 / v1.9.0 均未打包（仅 v1.9.1 打过本地包，不传）。
  **v1.8.0 已打包签名、不补发**（六月 2026-12-08 定先只打包；2026-12-13 定「v1.8 不发」，包留 `backups\release\v1.8.0\` 存档）。
  本地 `backups\release\v1.8.0\`：zip **79,076,051 B / 75.4 MB / 3033 文件**，
  sha256 `52ad287d57b277af695ef53976c34fdd315f043f33bd7378f25d1818a350dfe5`，
  签名与哈希校验通过，便携包验收 **33/33**。
  **配套插件 `dsh-podchat-ext` v1.2.0 已发**：`releases/tag/v1.2.0`，只挂 `dsh-podchat-ext-v1.2.0.zip`（37,628 B）。
  上一版 v1.7.5 已打包签名并传到 GitHub release（本地 `backups\release\v1.7.5\`：zip **79,065,455 B / 75.4 MB / 3033 文件**，sha256 `59b2e2da33b01fa3afa469581cbefd63b355abf63b3f38d5824b805dcdadb0f4`，签名与哈希校验通过，便携包验收 33/33）。上一版 v1.7.4 也已传（`backups\release\v1.7.4\`：zip **79,064,936 B / 75.4 MB / 3033 文件**，
  sha256 `6036e430c8893ee7e94e1fb69639167b2b4093293185ac9e59b3975499430417`，签名与哈希校验通过，便携包验收 33/33；
  **已传 GitHub release `v1.7.4`，只传 zip**）。v1.7.3 没单独打包（内容已并进 v1.7.4）。
  再往前 `v1.0.0\`（zip **75.3 MB** + `SHA256SUMS.txt` + `.sig` + `RELEASE-NOTES.txt` + `verify-release.cmd`），
  sha256 `9e35511a1991ba611445339cd44dacc07db8508d87217119ab613a75682a8ee0`；签名校验通过，便携包 3024 个文件 / 解压 169.3 MB / node v26.13.0。
- **库**：schema **v15**（v1.17.3~v1.20.3 均无 schema 变更；v1.17.2 在 `messages` 加 `completed_at INTEGER`，可空；旧行 NULL 不回填，显示 / 上下文回退 `created_at`；老库 `ensureColumn` 幂等补列）；上一版 v14 是 v1.7.0 的 DDL `chats.created_by`；上一版 v13 是分档计价（`model_price_tiers` + `cost_ledger.tier_min_tokens`），
  上一版 v12 是外部通道（`external_keys` + `chat_members.joined_seq` + `cost_ledger.trigger_source`），老库自动迁移、`joined_seq` 回填 0。
- **现场**：live provider 8 个；回复超时 180000；vault 口令模式（已解锁）；外部通道已开启、外部发图默认关（`imageEnabled: false, imagePerDay: 50, imageMbPerDay: 50`）；`search.config` 现场为 `fetchMode: 'api'` / `localFetchForceDirect: false`（`ready` / `searchReady` / `fetchReady` 均 true、`fetchViaProxy: false`）；`memory.core_limits` 现场为默认 `{ persona: 800, relation: 2500, rules: 1500 }`（`version=0`）；`v1.20.3` 已重启上线（`pid=98000`），**未验证/未手测项**：① `v1.20.3` 真实上游推理模型活体收敛率复测；② `v1.20.2` 浏览器 `CoreLimitsCard`、超限标红与记忆/`WhyPanel` 展示；③ `v1.20.1` 浏览器会话段菜单、归档段点击拦截提示与删段确认浮层；④ `v1.20.0` 真实上游生图与前端多候选表单 UI；⑤ `v1.19.0` 桌面浏览器首次设密引导卡；⑥ `v1.18.0` DSH 宿主重启后 B4 单群联调。后续线索保留 `v1.21.0` 视频理解基线复核与开工前报告待六月拍板。
- **文档**：`docs/CHANGELOG-SUMMARY.md` 是版本摘要；逐版更新说明在 `docs/changelogs/`；历史交接在 `docs/handoff/`（当前交接 [`handoff/HANDOFF-20261229-v1.20.3.md`](handoff/HANDOFF-20261229-v1.20.3.md)，变更记录 [`changelogs/CHANGELOG-v1.20.3.md`](changelogs/CHANGELOG-v1.20.3.md)，by 知鱼）；
  外部接口在 `docs/reference/EXTERNAL-API.md`；配置默认值看生成物 `docs/reference/CONFIG.md`；
  两份开发 skill 的改版采纳表在 [`reviews/20261213/REVIEW-20261213-skills.md`](reviews/20261213/REVIEW-20261213-skills.md)。
- **收尾**：`node scripts/check-closeout.mjs` 一条命令（14 条断言：版本三处一致 / 必更文档命中 / CHANGELOG 与交接文件存在 / 新套件已登记 / `SUITES.md` 是 LF / `accept-count` + `check-promises`）。

## 1. 先做三件事（照抄就能跑）

```powershell
cd D:\PodChat

# ① 确认服务在跑（schema 应该是 13 / design v1.6.0）
(Invoke-RestMethod http://127.0.0.1:2333/api/health).schema
#   期望：version=12, design="v1.5.0"

# ② vault 是口令模式：不 unlock 的话 provider 测试会回 423（这回是真的锁着）
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:2333/api/unlock `
  -ContentType 'application/json' -Body '{"passphrase":"podchat-smoke"}'

# ③ 改完代码后重建 + 重启（这两步少一步 = 跑旧代码，结果是假的）
$env:TMP="$PWD\tmp\esbuild-tmp"; $env:TEMP=$env:TMP
npm run build
#   ★ Get-NetTCPConnection 在部分沙箱里会「拒绝访问」，用 netstat 兜底
$lines = netstat -ano | Select-String ':2333\s+.*LISTENING'
$old = ($lines | ForEach-Object { ($_ -split '\s+')[-1] } | Select-Object -First 1)
if ($old) { Stop-Process -Id ([int]$old) -Force }
#   ★ 必须 -WindowStyle Hidden + 重定向日志：-NoNewWindow 的子进程会跟着调用方 shell 一起死
Start-Process node -ArgumentList 'dist/server.js' -WorkingDirectory $PWD -WindowStyle Hidden `
  -RedirectStandardOutput "$PWD\tmp\podchat.out.log" -RedirectStandardError "$PWD\tmp\podchat.err.log"

# ④ 改完 vault / 消息读路径（DTO、visibleMessages、路由）→ 至少跑这套
node node_modules\tsx\dist\cli.mjs scripts/accept-revoke.mjs    # 51 项，约 1 分钟
node node_modules\tsx\dist\cli.mjs scripts/accept-continue.mjs  # 30 项，约 40 秒（v0.21.5：长回复/断流/续写）

# ⑤ 全套回归：**默认并行**，约 7 分钟（167 套 / 5191 项，跑完写账本、照常对账）
node scripts/accept-parallel.mjs
#   赶时间：--overlap（约 4 分钟，串行车道与池重叠，有争抢风险，跑完照常对账）
#   改过 runner 本身 / 想证明它会红：accept-runner-selftest.mjs（37 项，含真跑一次 --inject-fail）
#   老路串行（约 12.6 分钟，顺便刷新耗时基线 tmp/suite-timings.json）：
npm test
node scripts/accept-count.mjs          # 对账：文档里那些「N 套 / M 项」有没有漂
node scripts/check-promises.mjs        # 改过文档/版本表时顺手跑
```

★ **并行只钉死 3 套**（`accept-queue` / `accept-turn-timeout` / `accept-grep`，靠绝对毫秒断言），
其余 N=3。清单唯一真源是 `scripts/lib/suites.mjs`，**加套件只改那一处**（两个 runner 都读它）。
★ 并行红了先看 `tmp/parallel-logs/<套件>.log`（每套完整日志都落盘），别只看游标那段。
★ **别用 `--overlap` 当交接门**：它把串行车道藏到池底下，快 168 秒，但争抢下有假绿风险。

★ **验收脚本 spawn 子进程要管道 stdio**：如果 DSH 的文件策略是只读/workspace-write 沙箱，
`spawn` 会 EPERM（不是脚本坏了）。用 `danger-full-access` 或让六月开。
口令 `podchat-smoke`。数据在 `data/app.db`（schema v12）。**服务是常驻进程，不占会话后台任务**。
★ **验收跑 tsx，dist 要另外冒烟**：v0.17.2 的 `createRequire` 重复声明**只在 dist 里炸**（tsx 全绿也看不见）。
  改完服务端代码后，除了全量回归，至少跑一次 `node dist/server.js`（换 tmp 的 `DATA_DIR` + 别的端口）+ 打一下 `/api/health`。
★ live 库 provider 已于 v0.14.5 清过（52 → 5）：留 `DeepSeek` / `Qwen_api` / `Qwen-plan`
+ `Mock` / `Ollama` 两个安装自带种子。v0.21 期间加了 `open-design`（57 个模型）。三个 agent 都配好了，**能直接聊**。

---

## 2. 现状一句话

**功能全做完了，167 套 / 5191 项全绿。** 设计 `docs/DESIGN.md` **v1.5.0**，schema **v12**。
★ v0.17.x 把 agent 的文件能力补完（改一行不用重写全文 / 按行搜 / pdf 抽文本 / 审计列表）；
v0.18.x 补的是**人看这些文件的路**（路径 chip / 工作区抽屉 / 跨 agent 交接）；
v0.19.x 补的是**钱的档位**（房间切高档/省电 + 用途档）；
**v0.21.x 补的是识图四档**（off/vlm/self/both + 工具预算去硬顶 + 三个洞 + max_tokens 降档 + 气泡修正）
+ **v0.21.4 撤回与钥匙**（撤回三处一起修 + `unlockAuto` 先过哨兵）——**十一版都没动 schema**。

> ★★ **「全绿」这句要加限定，别当成「没问题了」。**
>
> 绿灯证明的是「**已写的断言都过了**」，不证明「**该写的断言都写了**」。
> 千问第八轮戳破了这一点：那一轮的两个真问题（纯 noop 静默、lint 豁免了版本表）
> **都是在全绿状态下存在的** —— 不是测试失败，是**没有那条测试**。
>
> 所以 v0.13.4 把这件事**写成了文档**：`docs/reference/RISK-ASSERTIONS.md`
> —— 26 条 §15 风险逐条回答「如果它发生了，哪条断言会红」，
> 里面**明写着一条「无断言」（#4 幻觉传染）**。那比断言总数更能说明覆盖度。
> ★ v0.13.5 已经把 #4 / #18 补齐（现在 ✅19 / ⚠️5 / ❌0 / 边界 2），
> 但那件事本身留了教训：**写这张表时必须 grep 一次代码，别凭印象**——
> 我写 #4「都有实现」的时候，`UNTRUSTED` 在代码里压根没有。

### 接手第一件事：读 `docs/reviews/20261121/REVIEW-v0.13-qianwen8.md` + `docs/reference/RISK-ASSERTIONS.md`

第八轮的逐条判断（包括我认的错、她的论据错在哪）都在那儿，别重新推一遍。
v0.13.4 把八轮里的六条待办做完，v0.13.5 把覆盖度里明写的两个缺口补上
（细节 → `docs/changelogs/CHANGELOG-v0.13.4.md` / `-v0.13.5.md`）。

**★ 下一轮做什么，只看仓库里的 `todo/TODO.md`（唯一真源）。**
2026-12-06 六月定：原先这里指的是 `~\.dsh\profiles\desktop\todo\TODO.md`，那份停在 2026-12-03 就没再动过（死指针）。
这份文件**不再维护自己的待办表** —— 以前这里和 TODO 各存一份，两边漂移过（「发布区二期」之类的条目做完很久了，这里还挂着）。

下面三条是**方向级**的，不适合塞进 TODO 的短条目，先记在这儿：

| # | 方向级事项 | 说明 |
|---|---|---|
| 0 | **v0.20 外部 agent 通道** | 轮次之外「能看能插话」；设计稿 **v2.5 定稿**（`docs/design/20261202/DESIGN-v0.20-external-draft.md`）：五轮评审；**已上线（v1.0.0）**，schema v12 即它引入（`external_keys` / `joined_seq` / `trigger_source`）—— 想动 schema 先看它定的表 |
| 1 | **便携版二期** | 退出时 WAL checkpoint / 托盘图标 / 更新检查；代码签名**已做**（v0.21.9，SSH `release-sign.mjs`），Authenticode 仍要买证书 |
| 2 | **供应商输出上限表** | v0.21.2 留的尾巴：现在还是「撞 400 再降档」，第一次请求白发；要做成表得有人维护每家上限 |

其余具体待办都在 `todo/TODO.md` 里（2026-12-06 清理过：只留没做的，历史块已进 `docs/changelogs/`）。


| 版本 | 加了什么 |
|---|---|
| v0.6.x | 摘要自愈 / 成本面板 / 拖拽发图 / 会话分叉 / 库血统 |
| v0.6.1 | 修三个真 bug（fork 的 L1 隔离是假的 / 摘要造假日期 / 短串反义被吞） |
| v0.6.2 | 修「说 bump 其实没 bump」那一族 |
| v0.6.3 | 会话段界面前端落地 + 一条「坏请求头引出的连锁」 |
| **v0.7** | **识图**（VLM describe → 文本 → 进 L1 和摘要） |
| **v0.8** | **联网搜索**（`web_search`/`web_fetch` → DeepSeek `/v1/tools/search`，跨模型） |
| **v0.9** | 成本单价快照 / fork 隔离断言 / 恢复演练 |
| **v0.10** | **局域网访问**（令牌 + 限流 + DNS rebinding 挡板 + mock 口关闭）／验收计数自动对账 |
| **v0.10.1** | **千问第五轮评审的 8 个真窟窿**：`estCalls` 上界 / @ 四类边界 / 抽签落库 / 工具结果不带 @ 语义 / 手机端 / WS 重连 / 确认弹窗（schema v7） |
| **v0.11** | **便利性第 1 轮**：用户资料卡（名字/头像/自我介绍）／群改名换头像／DM 备注／agent 头像上传／**删 L3 `user` 块**（存量搬 L2 archival）／修 `persona` 重复注入 |
| **v0.11.1** | **工具调用折叠卡片**（跟 DSH 一样「🔧 调用了 N 次工具 ⌄」）／标题改 **PodChat**／**6 个验收脚本停止打 live 库**（清掉写进你库里的测试记忆） |
| **v0.11.2** | **便利性第 2、3 轮**：手机下钻+返回+成员抽屉／会话分「私聊·群聊」可折叠／设置竖屏适配／模型列表缓存+下拉／群规则参数全部加人话注释／点成员看档案卡 |
| **v0.12** | **刹车总开关**（聊天区头部红按钮 + `POST /api/chats/:id/safe-mode`）：**持久化**、消息照存不吞、不花钱、挡得住正在跑的接龙 |
| **v0.13** | **表情库**（schema v8）：用户加图 + 描述，**agent 只看描述不看图**；标签上限 20 字节（v0.21.20 起 40）、AI 起名（填输入框不自动存）、`send_sticker` 工具 |
| **v0.13.3** | **表情命名空间归一化**（schema v9）：`normalizeKey` = NFKC + 去括号空白 + 小写；`normalized_key` 回填 + 冲突扫描 + **partial 唯一索引**；冲突项**冻结不参与命中** + **自愈**；命中改「唯一命中才算」。★ 顺带抓到两处**假绿**（测试进程查错库） |
| **v0.13.2** | **千问第七轮：把「驱动源」修对**。① 表情清单改 **epoch_seq** 驱动（原来按天 = 墙钟，会话跨零点就变），群级惰性 + user turn 边界 + 固定位 ② 占位消息 `body.noop` + `trace`，**不删行**（usage/why/seq 挂上面） ③ `TEXT_AUTHORITATIVE_KINDS` **写入侧**不变量 + 读侧剥离 ④ 静态段按**波动性**重排 + 每段 `prefix_hash` ⑤ 三处承诺降级 + `check-promises` 制度 |
| **v0.13.1** | **千问第六轮打出的三条硬伤**：① 表情清单**排序改稳定键 + 挪到静态段末尾**（原来每发一张表情整段 system prompt 就失效）② `VLM_SKIP_KINDS` 挡住「重试识图」给表情跑 VLM ③ label/别名**同一命名空间查重** + 结构字符白名单 |
| **v0.13.4** | **千问第八轮六条待办**：① 占位消息**三态化**（`body.turn_outcome` = `pass`/`noop_with_trace`/`empty_completion`，**故障必须看得见**，存量迁移 + L1 留痕 + 重试三边界）② 承诺检查**版本表历史进 baseline、新增照扫** + 豁免必带理由且计数不增 ③ epoch 改成三层可验（依赖面 / 假时钟 / **链内逐字节一致 + 中途改库不变**）④ `body.why.epoch` 记 seq + 清单指纹 + 固定/轮换构成 ⑤ 附件占位判据下沉到**附件级**，四条读路径各配断言 ⑥ 归一化三个「不管」的口径写明 + 0/1/10/11/31 边界 |
| **v0.13.5** | **补 #4 幻觉传染的两个闸**（`accept-provenance` 34 项）：① `wrapUntrusted()` —— 网页结果进 prompt 包成引用块 + `UNTRUSTED` 围栏（§11.4 第一条此前**压根没实现**，而我在 RISK-ASSERTIONS 里写成了「都有实现」）② 检索段按来源标可信度（`inferred` → 推断、`imported` → 导入、`said` 不标）③ 群聊静态段解释 `【名字】` = 别人的说法不是事实，并按**视角**断言同一句话在说话人/旁观者 prompt 里角色不同 ④ #18 persona 只读补三件：闸在写入函数上、schema 里没有 persona、被拒后库里真没变（+ 用户改得动的反向断言） |
| **v0.14.0** | **agent 文件能力**（schema **v10**；`docs/DESIGN.md` §29、定稿 `docs\design\DESIGN-v0.14-files-draft2.md` 第 4 版、`accept-files` 54 项）：① 两个虚拟根（`self/` 可读写删 + `shared/` 用户公开只读），绝对路径 / `..` / ADS / 保留设备名 / 符号链接跳出全拒 ② 8 个工具（read/list/search/write/delete/empty_trash/send_file/read_attachment）+ 每 turn 读写预算 ③ 读到的内容一律 UNTRUSTED 围栏 ④ 文件全文分块进 FTS（生命周期绑定 + 启动扫描 + `search_files` 查询口）⑤ 长回复兜底：>900 token 自动转存 md + 文件卡片 + `body.trimmed` ⑥ 三态判据改**并集** + 存量 `empty_completion` 回填 ⑦ 抓出两个静默型真 bug：`read_file` 漏传 limit 返回空、全新安装 realpath 抛 ENOENT |
| **v0.14.1** | **上传白名单从「纸」变成「真能传」**：补 md/csv/pdf/zip 的 content-type 解析器、text/plain 改 utf8 回字节、前端非图片走 octet-stream + `?mime=`；`accept-attach` 22 → 30 项 |
| **v0.14.2** | **桌面端信息密度 + 头像链路**（无 schema 变更；`docs/DESIGN.md` §10.5.1、`docs\changelogs\CHANGELOG-v0.14.2.md`）：① 会话列表/右栏可拖宽（200~360 / 240~360，双击复位）② 档案卡改居中浮层 520px、记忆抽屉改右侧浮层 460px（原来 340 塞 240 会横溢）③ 「私聊自动弹卡」做成设置项（`ui.prefs`，默认关）④ 「我」的头像终于显示（Avatar 接 blob，气泡同步），会话头像优先于 agent ⑤ 头像裁剪 1:1（512+200，GIF 跳过）三处共用 + 移除头像 ⑥ 档案卡「打开工作区」（回环才开资源管理器） |
| **v0.14.3** | **三处「点了不对」的修**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.3.md`）：① **保存资料不再清空头像**（PUT 把 undefined 一起塞进合并；口径改成 undefined=没动 / null=清空）② **归档文件夹活过来**（左栏浮层列出 + 恢复；设置→会话 加「归档」入口）③ **夜间（深灰）主题**（近黑→灰，设置→会话→外观三选一，存 `ui.prefs.theme`，首屏 localStorage 缓存防闪白） |
| **v0.14.4** | **L3 core 上限 800 / 2500 / 1500**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.4.md`）：① `CORE_BLOCKS` 900/800/700 → **800/2500/1500**（合计 4800 字 ≈ 3.1k token）② **persona 两条绕过路径堵上**：`POST/PUT /api/agents` 和 `core/persona` 以前都能写超，导致 prompt 用全文、抽屉只显示前 800、一编辑就切尾巴；现在三条写路径统一按 `coreLimit('persona')` 校验 ③ 设置页 Agent 人设框加 `{n}/800` 计数 + 超限禁用保存；`accept-p2a` 28 → 32 项（新增 801 被拒 / 2500 能写等边界） |
| **v0.14.5** | **共享区第一期（用户侧）**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.5.md`、`docs/DESIGN.md` §29.11）：① 补上「上传 ≠ 公开」里那个**从没实现过的公开动作**——聊天输入框勾「放共享区」→ 发送成功后把附件复制进 `shared/uploads/`；设置→共享区能上传/浏览/预览/下载/软删 ② 五个 REST 口（`POST /api/files/shared`（blob）/ `.../upload`（原始 body）/ `GET` 列表 / `GET .../raw` / `GET .../text` / `DELETE`），路径复用 agent 那套沙盒 ③ 命名净化 + 同名 `(2)` + **同名同内容去重** ④ 落盘/删除**当场**写/摘索引（抽出 `indexOneFile()`，启动扫描与上传共用）——不继承「拖进 shared 要等重启才搜得到」 ⑤ 审计新增 `shared_upload` / `shared_delete`（`agentId='user'`） ⑥ **下载口不按扩展名回真实 Content-Type**（`.html` 一律 `text/plain` + `nosniff` + attachment，防存储型 XSS） ⑦ agent 侧**仍然只读**（`write_file('shared/...')` 仍拒）；`accept-shared` 47 项 |
| **v0.14.6** | **额外只读区 + 三个真修**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.6.md`、`docs\DESIGN.md` §29.12）：① **额外只读区**：设置 → 共享区 挂本机目录（绝对路径，≤10 个），agent 走 `extra/<别名>/...` 只读；`list_dir("extra")` 列挂载点，`search_files` scope 多 `extra`，挂上/撤掉/重扫都当场重建索引（撤掉一起摘）② **共享区上传改落 `shared/` 根**（v0.14.5 藏进 `uploads/` 导致 agent 猜错路径），来源改从审计尾部判定 ③ **修 `list_dir` 不传 limit 时条目永远空数组**（`Number(undefined)`=NaN → `slice(0,NaN)`）：brief 说「共 N 项」但模型一条看不到 → 只能猜文件名 ④ @ 弹窗加「所有人 @all」（群聊，排末尾防手滑）；气泡文件大小不再显示 0 KB ⑤ `DESIGN.md` / `KNOWN-ISSUES.md` 移进 `docs/`，`check-promises` TARGETS 同步改；`accept-shared` 49 项、新增 `accept-extra` 45 项 ⑥ **索引写入事务化**：挂一个 59 个文件的目录从 38 秒 → 1.4 秒（期间不再卡住整个服务），单次最多索引 4MB 文本 ⑦ 工具条 `@` 按钮点了会真弹出候选 |
| **v0.14.7** | **单 turn 回复超时改成全局设置**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.7.md`、`docs\DESIGN.md` §7.6）：① 常量 `TURN_TIMEOUT_MS=60_000` → 设置项（设置 → Agent 顶部「全局：一次回复最多等多久」）；**0 / 留空 = 不设超时**，默认 60 秒、上限 1 小时 ② 每轮开始时现读，改完下一轮生效、不用重启；到点仍 abort + `status='error'`，**已产出的字保留** ③ `GET/PUT /api/limits`；`accept-turn-timeout` 19 项 |
| **v0.14.8** | **工具跑完只给思考 → 催一次正文**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.8.md`、`docs\DESIGN.md` §6.4）：① 线上 qwen4-max 实测：工具都成功、reasoning 1704 字、正文 0 字 → `noop_with_trace`，显示成「这轮没说话」 ② **窄触发**：跑过工具 + 正文空 + reasoning 非空 → 催一次；催了还空则维持三态、`trace` 写明、`body.self_healed` 留痕 ③ 没跑工具的空回复 / 连 reasoning 都没有的真空回复**不催**（那是故障，不自动重试） ④ `accept-tool-continuation` 14 项 |
| **v0.14.9** | **空闲自动锁改成设置项**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.9.md`、`docs/DESIGN.md` §11.2.1）：① 写死的 `30 * 60 * 1000` → `crypto.autolock_minutes`，五档 **5 / 10 / 30 / 60 分钟 / 0 = 从不上锁**，默认仍 30 ② 每 60 秒 tick **现读**，改完下一分钟生效、不用重启；只对口令模式 ③ 判据抽成纯函数 `shouldAutoLock()`（正好到点不锁、已锁不重复锁、0 永不锁）④ `GET/PUT /api/autolock`，白名单外 400、坏数据读时回落 30 ⑤ `accept-autolock` 32 项，含两条**接线断言**（main.ts 不再有写死的 30 分钟、设置页真调了 `api.setAutolock`） |
| **v0.14.10** | **工具预算可配 + 读长文档读得完**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.10.md`、`docs/DESIGN.md` §29.4）：① 三个写死的数改设置 —— 单次读 8KB→**64KB**、每 turn 读 64KB→**128KB**、工具轮数 2→**4**；设置 → Agent「工具预算」，**省钱模式**一键回 8KB/64KB/2 轮 ② `read_file` 默认**读到字节预算为止**（`limit:0` = 读到底，行数硬顶 5000）、单文件可读 4MB→**16MiB**（索引仍 4MB）、返回写「还剩 N 行」③ **截断补偿**：一轮里有 `truncated` 就多给 2 轮（硬顶 8）④ `estCalls` 上界改 `worstCaseRounds`；修「>256KB 缩到 8KB」的兜底 bug ⑤ `accept-tool-budget` 34 项 |
| **v0.14.11** | **一个 agent 一条私聊 + 会话段可取消归档 + 标题可编辑**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.14.11.md`、`docs/DESIGN.md` §5.2.2）：① `POST /api/chats` 对 DM 去重（按「2 人且含该 agent」复用，归档的顺手解归档、回执 `reused:true`）；群聊不去重 ② 补 `PUT /api/sessions/:id/archive {archived}` 反向：取消归档只改状态位、清 `ended_at`、消息不动 ③ `listSessions` 带 `message_count`；`SessionBar` 每段加「归档 / 取消归档」④ 标题旁加 ✎ 内联编辑（Enter 保存 / Esc 取消），私聊改的是**备注** ⑤ `accept-sessions` 38 项 |
| **v0.15.0** | **agent 发布区**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.15.0.md`、`docs/DESIGN.md` §29.13）：① agent 只能写 `shared/agents/<冻结发布名>/`、别人只读 —— `shared/` 变「按子路径分权」，判定仍只有 `resolvePath` 一处 ② 发布名创建时分配（NFC/拒组合字符/零宽/RTL/≤40 码点）、查重（磁盘 ∪ 映射、大小写不敏感）、同步原子；存量启动回填 ③ 写深度 ≥3 段、重建规范路径、realpath 二次判定；读拒大小写变体与 `agents` 占位 ④ 配额按 agent 单算（默认 50MB/500 可改）、覆盖写按增量、发布区删除真删且只许删自己写过的 ⑤ 四个错误码 `publish_forbidden`/`publish_quota`/`publish_not_owned`/`publish_dir_conflict` ⑥ `accept-publish` 78 项 |
| **v0.15.1** | **截断可见 + 记忆写入规矩**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.15.1.md`）：① `finish_reason` 以前带出来被丢掉，`length`/`max_tokens` 现在落 `body.truncated`（含 `tokens_out`、`broke_tool_args`）+ 气泡提示 ② 工具参数不是合法 JSON **不再静默降级成 `{}`**：不执行、回模型「拆两三次写」的自救指令、落 `body.bad_args`（小克那三次「路径为空」的真因）③ `write_file` 空路径文案改对（以前教人去读文件）④ 静态段补三条记忆规矩（什么时候记 / L3 空着就写一版 / 别记流水账）⑤ 反思挡过程残渣 `looksLikeProcessResidue()` + `filtered` 计数 ⑥ 顺手修 `ChatView.saveTitle` 的 `chat` 可能 undefined（tsc 一直在报）⑦ `accept-truncation` 30 项 + `accept-memory-rules` 24 项 |
| **v0.15.2** | **记忆「记得的」和「忘掉的」是两个数**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.15.2.md`）：① 用户看到「知理 57 条」抽屉只有 5 条 —— 52 条是 `forgetMemory()` **软删**（`superseded_by`，留审计），两个数都对、只是没人说口径 ② `GET /api/agents/:id/memories` 多返回 `forgotten`（`countForgotten()` 按 tier 数）③ 抽屉 L2 页签写「另有 N 条已遗忘（软删留审计，不参与检索）」④ 更正 v0.15.1 那张表：知理 L3 有效块其实是 **0** ⑤ 按同一判据清掉小克库里 14 条过程残渣（16 → 2，走 `DELETE /api/memories/:id` 软删）⑥ `accept-memory-rules` 24 → 31 项 |
| **v0.16.0** | **便携整包**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.16.0.md`、`docs\DESIGN.md` §2.5 重写）：① 自带 `node.exe` v26.13.0 + 生产 `node_modules`（43 包）+ `launcher.mjs`，解压双击 start.cmd 就跑，机器上不用装 Node；解压 109.6MB / zip ~41MB ② 启动器：**真写临时文件**测可写（不可写拒绝启动、绝不回落 %APPDATA%）、读 `.runtime.json` 后**再打 /api/health** 确认单实例、按 pid 停止、日志落 `data\logs` ③ `DATA_DIR` 绝对路径由启动器注入、服务端按程序根解析相对路径；`PODCHAT_KEY_IN_DATA=1` 才把 master.key 放进包，默认口令模式 ④ `pack-portable.mjs`：白名单组装 + 终检扫描（data/、*.db*、*.key、.env、*.log）+ node 钉版本 sha256 + 许可汇总 ⑤ 抓到一个躺了 15 个版本的真 bug：`new URL(import.meta.url).pathname` 是百分号编码，路径含中文/空格就 `[fatal] schema.sql 未找到`，改 `fileURLToPath`（即 TODO #14） ⑥ vault 锁着时那一轮不再静默（气泡直说去解锁） ⑦ `accept-portable` 29 项 |
| **v0.16.1** | **记忆规矩单独成段、往前挪**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.16.1.md`）：① 三条记忆规矩从「## 说话约束」的清单中间拎出来，独立成 `## 你的长期记忆`，**排在人设之后、说话约束之前**，加一句引言把「能力」和「约束」分开 ② 起因：同一份 prompt 下千问/吉米奈会顺手 `memory_rethink`，小克 1260 字全用在挑毛病上、一个记忆工具都没调；直接说「记一条」时它一条龙做完 —— 是位置和身份问题，不是闸 ③ `accept-memory-rules` 31 → 35 项 ④ 诚实边界：验收证明「喂进去的对」，证不了「模型会照做」 |
| **v0.17.0** | **改一个文件不用重写全文**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.17.0.md`、`docs/DESIGN.md` §29.14.1 / §29.14.2）：① 新工具 `stat` / `append_file`；`write_file` / `delete_file` 多一个可选 `if_match`（sha256 全文，不匹配 `conflict`）② **版本 = sha256 全文**（不用 mtime：FAT32 精度 2 秒）；`read_file` 头里也带 hash ③ **TOCTOU**：按归一化虚拟路径的进程内锁 `withPathLock`，「校验 → 写」同临界区；异步写走 `fs.promises`，所以锁是承重的（**变异验证过**：去掉锁，两个并发 `if_match` 都成功）④ append 不建文件、默认补换行（`raw:true` 关）、原文件非 UTF-8 直接拒（否则写出混合编码静默损坏）⑤ 审计读侧 `GET /api/audit` + 设置 → 数据 →「文件审计」；`since` 越窗必须明说「结果不全」⑥ `accept-file-edit` 41 项 + `accept-audit` 28 项；`accept-files` 54 → 65 |
| **v0.17.1** | **`grep_file`：找「第几行」**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.17.1.md`、§29.14.3）：① `grep_file(pattern, path?, glob?, ignore_case?, max_hits?, context?)` → `路径:行号: 那一行` ② **ReDoS 三层**：长度闸 / 静态只拒明显嵌套量词 / **worker_threads 可 terminate**；超时**报路径**并跳过继续 ③ 4MB/文件、2000 文件、64MB、50 命中（可 200）、单行 500 截断、默认跳 `node_modules`/`.git`/`dist` ④ 两种 glob 语义可区分（`*.md` 只当前目录 vs `**/*.md` 含子目录且命中根目录文件 —— picomatch 语义钉死）⑤ 验收真跑 `(a|a)+$|needle` + 5000 个 a：~1s 返回 + 卡住期间 `/api/health` 仍 200（最长 115ms）；`accept-grep` 39 项 |
| **v0.17.2** | **pdf 文本抽取**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.17.2.md`、§29.14.4）：① `pdfjs-dist`（纯 JS）在 worker 里抽；**运行时 `createRequire` 找绝对路径、不静态 import**（否则 9MB 进 dist bundle）② `read_file` / `read_attachment` 读到 `.pdf` 惰性抽取；CJK cMaps 全带；200 页 / 20MB；抽出来的文本走 read_file 同一套 offset/limit/预算 ③ 缓存 `data/pdfcache/<hash>-v<版本>-p<页数>.txt`，LRU 200MB，设置 → 数据 可清；**不进 FTS** ④ 扫描件 / 加密件 / 坏文件**三套文案 + 三个错误码** ⑤ 抓到 dist 专属 bug：bundle banner 与 `pdftext.ts` 都 `import { createRequire }` → `SyntaxError`，**tsx 全绿也看不见**；banner 改别名 ⑥ `accept-pdf` 29 项 |
| **v0.18.0** | **路径可点 + 文件预览**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.18.0.md`、§29.15.1，两轮三人评审）：① 消息里的 `self/…` `shared/…` `extra/…` 识别成 chip（纯函数 `lib/filepaths.ts`，12 条规则：三根 / 两段 / 扩展名或结尾斜杠 / 无空格 / 左边界 / 中文回退 / 行号 / 不算代码块 / 流式不渲染 / 20 上限）② **归属**：私聊绑对方；群聊只绑 agent 自己发的消息 ③ `GET /api/files/preview` + `raw`：文本前 64KB、pdf 抽文、图片四种；**`.html`/`.svg` 不给预览**（只下载，text/plain + attachment）；`self` 必填 agent、带 chat 校验成员 ④ **用户浏览不写审计**；限流 30 次/10 秒 ⑤ `accept-filepaths` 32 + `accept-preview` 28 |
| **v0.18.1** | **工作区抽屉**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.18.1.md`、§29.15.2）：① 右栏「成员 / 文件」两个页签（**手机抽屉也有**）：根切换 + agent 选择（只列当前会话成员）+ 面包屑 + 列表 + 配额条 ② `GET /api/files/tree`：只列一层、500 上限、过滤 `.trash`/隐藏项；`self` 必填 agent；三个根配额口径分开 ③ 每行「复制路径 / 插入输入框」；点文件预览、点目录进下一层；**抽屉只读** ④ 砍掉「会话产出文件」汇总区 ⑤ `accept-workbench` 20 项 |
| **v0.18.2** | **跨 agent 交接（发布即 note）**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.18.2.md`、§29.15.3）：① A 往发布区**新建或覆盖**写 → turn 结束 flush 一条 `system_note`（合并 / 同路径 10 分钟节流 / **append 不发**）② note **完全由服务端生成**，A 只能贡献路径（净化 + 截断 80 字，最多 5 个），区分「新建 / 更新」③ 进 L1 但**只留最近 4 条**（`capHandoffNotes`）；不触发新轮、不写 L2；跨群不通知、没别的 agent 不发 ④ `list_dir('shared/agents')` 按 mtime 倒序 ⑤ `accept-handoff` 20 项 |
| **v0.19.0** | **模型档位（房间级）**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.19.0.md`、§30，设计稿 v5 四轮评审）：① `resolveModel(agent, rules)` 收口：房间 `model_tier` → `settings.llm.alt_models` → 主档；回退 `no_alt/bad_alt/bad_tier/no_tools` 写 `body.tier` ② 整轮快照；门控/摘要跟档、**反思固定主档** ③ 省电档必须同 provider、值存 `{provider_id, model_id}`；改 provider/删 agent/启动时清脏 key ④ 省电档不支持工具 → 回主档且请求体仍带 tools；成本按实际模型 ⑤ UI 聊天头开关 + Agent「省电模型」+「思考等级」（可自定义）+「省电档思考」 ⑥ `accept-model-tier` 34 → 49 项 |
| **v0.19.1** | **用途档 + 404 兜底**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.19.1.md`、§30.8）：① `core/utility.ts`：门控/摘要优先 `utility_model`；摘要窗口预检（>80% `utility_too_small`、未知 `utility_no_window`）；失败回退房间档一次记 `utility_error`；门控再失败 `gate_fail_open` ② 熔断：401/403 按 provider、404 按模型，10 分钟可注入；改配置/换 key 立即清 ③ alt 404：一个 token 没吐才回主档一次 + `runtime_fallback`；闩锁 key `{provider}::{model}`，一轮只撞一次，后续跳 `latched` ④ 设置页「后台用途模型」卡 ⑤ `accept-model-tier` 49 项 |
| **v0.21.4** | **撤回真撤回 + 钥匙不对不再冒充「锁着」**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.21.4.md`）：① `core/recall.ts` 判据纯函数 `canRecall()`：自己发的 **2 分钟**窗口（严格大于才拒）、agent 消息随时可撤、已撤回/不存在分码 ② 撤回后 **DTO 剥空正文但保留占位**（`visibleMessages({tombstones})` 只放 `text`/`sticker`），时间线上能画「（已撤回）」——以前列表按 `deleted=0` 过滤，那段是死代码 ③ WS 广播带 `deleted:1`；`store.recall()` 按回执改本地（以前**回执连看都没看**）④ `unlockAuto()` **先过哨兵**再 setKek：验不过就改回 `passphrase` 并说清原因（11-23 事故：`crypto.mode` 被探针写成 `auto`，key 却是口令包的 → keyring 说已解锁、每条 key 都解不开、路由一律回 423「锁定」）⑤ `autoUnlockCandidates()` 不再「没有 master.key 就新建」⑥ `providerConfig()` 分 `VaultLockedError`（423）/ `VaultKeyMismatchError`（**409 KEY_MISMATCH** + 人话修法）⑦ `POST /api/unlock` 成功后把模式写回 `passphrase`（模式是结果不是配置）⑧ `accept-revoke` **51 项**（含假端点录请求体证明「撤回的话不进 prompt」+ 错钥匙/对钥匙成对对照） |
| **v0.21.5** | **长回复不再自残 + 断流看得见 + 能续写**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.21.5.md`、§29.7 口径重写、§27.6 新增）：① **`body.text` 永远是全文** —— 以前兜底把正文换成「前 300 字 + （全文 N 字，已存为…）」，于是 L1 上下文 / 摘要 / FTS / 导出 / 未读预览**全吃到残句**，模型下一轮以为自己说到一半，而同一条消息的 `.md` 里是全文（两个矛盾版本）。现在 `body.trimmed = { filePath, chars, charsKept }` 只描述「气泡默认折到第几字」，折叠是渲染层的事 ② `visibleOutput` 把兜底也算上；兜底那张文件卡片**不进 `sentFiles`**（否则发送循环再发一张）③ **失败落库** `body.error = { code, message, detail?, chars, partial? }`（以前只 emit 到 WS，刷新就只剩一句「生成失败」）；★ `chars` 数是**模型真写出来的字**，零输出那句「（生成失败：…）」占位要剥（`realProducedText()`，前端同一条规则）④ 气泡三档：断在半路「上游在第 N 字后断开（STREAM）」/ 零输出 / 超时 ⑤ **手动续写** `POST /api/messages/:id/continue`：判据是「说到一半」、共用 3 次上限、被续写那条留 `body.continued_by` 且正文不改、prompt 追加【续写】段（别重复 + 贴结尾 1200 字）；**不做自动重试、不做 prefill**（理由见 `todo\流中断与自动重试.md`）⑥ 按钮标「续写 · 约 N tokens」，估费服务端/前端两份 + 防漂断言 ⑦ `scripts/fix-trimmed-replies.mjs` 修存量：live 库 **4 条 360 字残句 → 1865/2429/3469/3670 字全文**，FTS 同步重写 ⑧ `accept-continue` **30 项** |
| **v0.21.6** | **三根少了的线**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.21.6.md`、§30.9 + §10.7）：① **省电档模型能标「能看图」了** —— 设置页那个视觉能力下拉一直绑的是主档 `draft.model_id`，省电档只有「模型 + 思考等级」两个控件，于是省电那行 `models` 的 `supports_vision` **永远写不进去** → `resolveVisionMode` 拿到 `unknown` → 按「看不了」处理 → 静默退 vlm 描述。看着像「省电档不支持识图」，其实是没人告诉系统它能看。现在省电模型下面多一个同样的三态下拉，写同一张表的**另一行**（★ 两行互不串，验收两个方向都验）② **错误条会消失也能关**：以前 `error` 就是个字符串，全仓只有「出错写入」+「boot 置 null」→ 任何报错挂到重启页面为止（六月截到的就是撤回超 2 分钟那条）。抽 `components/ErrorBar.tsx`：4 秒淡出 / 悬停暂停 / × 关闭；store 加 `errorAt`（每次报错换值，同一句话连报两次也重新计时）；★ 定时器只在组件里不进 store ③ **草稿按会话存**：`Composer` 里原来明写着「切会话时清空输入」。抽 `lib/draft.ts`：文字 + 引用存 `localStorage['podchat.draft.<chatId>']`，**切走那一刻就写**、防抖 300ms、`beforeunload` 补一次、**发送成功才清**（失败保留 —— 写了一大段因为 413 丢光是最糟的）；附件不跨会话带 ④ `accept-ui-fixes` **42 项** |
| **v0.21.7** | **验收并行 + 三个老 bug**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.21.7.md`、§31）：① **12 分 38 秒 → 7 分 8 秒**（accept-parallel --jobs=3）/ **4 分 8 秒**（--overlap），覆盖率一条没丢（167 套 / 5191 项逐套对得上串行账本）② 划法：只钉死 3 套靠绝对毫秒断言的（queue 154s / turn-timeout 2 秒窗口 / grep 的 health<400ms）串行，其余 N=3 ③ **套件清单搬进 scripts/lib/suites.mjs**（唯一真源，两个 runner 都读它 —— 以前照抄一份，两个都绿但套数不一样）④ **三个一直存在的老 bug**：断言计数只认 [OK]（smoke-p0/accept-reconcile 用 ✅，假红）；「启动超时」被当成「断言红」（只重试「起不来 + 零断言」，真断言红绝不重试，且重试必须标出来）；★★ **端口「绑得上」≠「fetch 得了」**（undici 按 WHATWG 规范拒 1719/1720/1723/2049/3659/4045/4190/5060/6000/6665~…，`net.listen` 不管这张表 —— 串行也会中，只是概率低）⑤ accept-runner-selftest **37 项**（先证 runner 会红）⑥ 串行 runner 每次写 `tmp/suite-timings.json` —— 以前那文件谁跑谁扔，于是「慢一倍告警」永远跳过，**一条永远不执行的检查等于没有** |
| **v0.21.8** | **界面布局九件事**（无 schema 变更；`docs\changelogs\CHANGELOG-v0.21.8.md`、§10.8 + §30.10）：① 设置面板 880×680 → **1120×820**，可最大化 + 右下角拖大小（双击复位、尺寸存 localStorage、夹在 [720×480, 视口-32]）② **Agent 页高档/省电两栏成对**（主档三项一栏、省电三项一栏，窄屏叠一列；以前主档视觉被省电三项隔开、思考等级掉最底下）③ 数据页「刷新/更早的」不再被压成两行（按钮补 nowrap+flex:none，select 固定宽）④ 审计表 grep pattern 截断 40 字（根因是 `<table>` 没 `table-layout: fixed`，浏览器把宽度给内容最长的列）⑤⑥ 抽 `lib/colresize.ts` + `components/DataTable.tsx`：每列可拖（只动相邻两列、总宽不变、弹性列不吃拖、双击复位、列变了整份回默认），审计表与**共享区列表**（10 行 + 滚动、表头 sticky）都换掉 ⑦ **「···」死按钮活了**（它以前没有 onClick）：会话菜单 = 改名字/头像/成员（复用 `ChatEditPanel`）+ 归档 ⑧ **归档文件夹装对了**：库里两套 archived —— `chats.archived`（整条会话，实测 1 条）vs `sessions.status`（会话段，实测 12 条），以前只拉前者，「真正归档的 12 段一条没进过」。现在两块分开列，段那块明写「消息还在时间线上」⑨ **工具轮数能填到 64**（`TOOL_ROUND_HARD_MAX` 早删了，但设置范围卡 2~8 → 填 10 报 2~8）：范围 8→64 + `TOOL_ROUND_CEILING=64` 兜总轮数，**「能填多少」与「真跑多少」是两个数** ⑩ `accept-ui-layout` **51 项**；顺手把 **11 个脚本的写死端口**改成 `freePort()`（并行下 EADDRINUSE/ECONNREFUSED 的真凶）|


**识图和搜索都只在配置后才注入**，没配 = 行为跟以前一样（设置页各有页签）。
**局域网模式默认关**，关着的时候行为跟以前一模一样（连令牌都不认）。

**剩四件「按需」的**（不是坏的）：

| 事项 | 说明 | 建议 |
|---|---|---|
| 刹车总开关（顶部红按钮 / safe_mode） | 事故时要能一键「暂停抽人 / 全回安全值」，现在只能去高级页逐个找 | 千问第五轮评审唯一没做完的那条；要动 `rules_json` 语义，值得单独一轮 |
| 检索权重反馈（§8.7 第四件） | L2 列表「这条有用/没用」的按钮 | 配合黄金集做，能验「反馈有没有真改善召回」 |
| 配置真源表 + 不变量清单 | 默认值散在 §7.3 / §11.1 / `types.ts` / `brakes.ts` 四处 | 纯文档活，但值得单独做 |
| PWA / 向量检索 / HTTPS | 响应式已好 / §8.4 条件没到 / 要证书方案 | 都不急 |

---

## 3. 最该知道的六件事

**每一条都是「验收全绿但功能是坏的」那一类。** 这六条是这套项目最贵的资产，比任何功能实现都值钱。

### ① 「库里没有」≠「上下文里没有」

fork 验了「消息没复制进新 session」，26 项全绿。但 `assemble()` 的 L1 原文窗只按 chat 不按 session，
agent 照样读到全部历史，「分叉出去对比两种说法」根本对比不了。

> **验收要盯「它看到了什么」，不能只盯「库里存了什么」。**
> 断言写在 `why.segments.verbatim.items` 上，不要写在消息条数上。

### ② 任何「让模型重试一次」的自愈，必须配一个算出来的兜底

摘要日期自愈里，模型为了让摘要合规可以**编一个日期**。写「前几天」是缺失（看得出来），
编日期是伪造（看不出来，还会滚进 L2 和下一轮摘要）。

> 两道闸：日期集合 ⊆ 原文集合 + 每份摘要追加 `[覆盖 X ~ Y，累计 N 条]`（算出来的，零幻觉）。

### ③ 阴性用例决定验收的含金量

`accept-dedupe` 曾只有阳性断言，**把 `tagIds` 整段删掉照样绿**（≥3 字的标签查询总被 FTS 抢走）。
现在黄金集 30% 是阴性对照，且 `via` 必须精确等于 `tag`。

### ④ 「说做了什么」和「真的做了什么」之间，永远差一条断言

`duplicate` 分支返回 `action:'bumped'` 躺了一整轮，`bumpMemory()` 压根没调。
不是难修（不到 20 行），是**那两条断言一直是绿的**。补上后一次红 6 项。

> **写返回值不算实现，写进库也不算。要有一条断言同时盯住「库里的值」和「响应里的值」。**

### ⑤ 「后端支持」≠「用户能用」；「请求发对了」≠「请求到了」

用户报「点新会话没打开新会话」。后端一切正常，坏在前端 `loadMessages()` 只传 chatId。
**只打 API 的验收，永远验不出「界面没接上」。**

所以分段逻辑抽成了纯函数 `web/lib/timeline.ts`，让脚本**直接 import 前端源码**跑断言。

另一半：所有 `api()` 无条件带 `Content-Type: application/json`，而 DELETE 没有 body
→ Fastify 回 400，**请求压根没到路由**。配上 `.catch(() => undefined)`，
症状就是「点遗忘，没反应，记忆还在」；还让每套脚本的收尾清理全部失效。

### ⑥ 测试替身的格式错误，会伪装成被测功能故障

v0.8 写 `accept-websearch` 时，假聊天端点回了普通 JSON 而不是 SSE 流。
表现是「搜索一次都没发生」——看着像搜索没接上，其实是 adapter 读不到任何 chunk。

同一套里还有第二个：podchat 回灌工具结果用的是 `role:'user'` 的「【工具结果】」正文，
不是标准 OpenAI 的 `role:'tool'`。照文档写断言 = 4 条假红；照文档写假端点 = 更离谱。

> **假端点要先证明它自己能工作**；断言要按真实行为写，不是按你以为的协议写。

---

## 4. 踩过的坑（新会话最容易再踩的几个）

| # | 坑 | 怎么避 |
|---|---|---|
| 1 | **改完代码忘了重建**，2333 上跑的还是旧 dist | 每次改完 `npm run build` + 重启，比对 `dist/server.js` 的 mtime |
| 2 | **`tsx` 和 `dist` 是两条路径** → schema 只拷了 `schema.sql` 时 v2+ 的表从没建过，而验收跑 tsx 永远看不出来 | 改 schema 后**必须**用 `node dist/server.js` 起一次、看 `/api/health` 的 version |
| 3 | **mock 的脚本队列是全局的**，门控也是一次调用，会把脚本吃掉 | 每套进门 `POST /api/__mock__/clear`；建 chat 时 `gate_mode:'off'` |
| 4 | **`migrate()` 会被跑两次** | 「只做一次」的逻辑别用「schema_version 表在不在」当判据，要用**做过的标记**在不在 |
| 5 | **PowerShell 写中文文件会乱码** | 用 `write` 工具整文件写；写完立刻 `read` 一遍 |
| 6 | **DELETE 请求不能带 `Content-Type: application/json`** | 有 body 才带（`api.ts` 和所有脚本的 `api()` 已经是这个写法，别改回去） |
| 7 | **handle 只有 1000 个槽会撞车** | 用 `scripts/lib/unique.mjs` 的 `uniqueHandle()`，别再用 `% 1000` |
| 8 | **假端点要回 SSE 流**（podchat 的 adapter 带 `stream:true`） | 回普通 JSON = 读不到任何 chunk，症状是「模型什么都没说」 |
| 9 | **多个 `tool_calls` 必须逐个回灌** | 少一个就 `400 insufficient tool messages`，整轮报废 |

完整版见 `docs/reference/REMAINING.md` 第四节（19 条）和 `docs/KNOWN-ISSUES.md`。

---

## 5. 文档怎么用（别整篇读）

> 全量分类见 **`docs/INDEX.md`**（changelogs / design / archive / reviews / reference）。
> 下面只列最常查的几个；档案类（老 DESIGN 快照、被取代的 PLAN 旧版本）在 `docs/design/` 根目录与 `docs/design/superseded/`，别当现行规格。

| 文件 | 什么时候看 |
|---|---|
| **本文件** | 接手第一分钟 |
| `docs/SUMMARY-v0.17-v0.18.md` | ★ **两版总结**：做了什么 / 两轮评审怎么改的 / 后续要做什么（睡醒先看这个） |
| `docs/KNOWN-ISSUES.md` | 想改什么之前先看「这是不是已知边界」 |
| `docs/reference/REMAINING.md` | 坑清单（19 条）+ 建议的下一步顺序 |
| `docs/reference/RISK-ASSERTIONS.md` | ★★ **风险 → 断言映射（覆盖度说明书）**：51 条逐条回答「出事了哪条断言会红」，现在 ✅43 / ⚠️6 / ❌0 / 边界 2；**#52–#59 还没并回主表**，在 `docs/reference/RISK-ASSERTIONS-v0.21.12.md`。★ 写这张表要 grep 一次代码，别凭印象 |
| `docs/changelogs/CHANGELOG-v0.14.2.md` | ★ **v0.14.2 UI 轮**：列宽拖拽 / 档案卡浮层 / 记忆抽屉浮层 / 头像显示与裁剪 / 打开工作区 + 「头像已换但不显示」的两层排查 |
| `docs/changelogs/CHANGELOG-v0.14.3.md` | ★ **v0.14.3 三处修**：保存资料清头像（undefined vs null）/ 归档文件夹 / 夜间深灰主题 |
| `docs/changelogs/CHANGELOG-v0.14.4.md` | ★ **v0.14.4**：L3 上限 800/2500/1500 + persona 三条写入路径统一校验（801 被拒） |
| `docs/changelogs/CHANGELOG-v0.14.5.md` | ★ **v0.14.5 共享区（用户侧）**：上传 ≠ 公开的那个「公开」动作 / 五个 REST 口 / 索引当场生效 / `.html` 不回 text/html（防 XSS） |
| `docs/changelogs/CHANGELOG-v0.14.6.md` | ★ **v0.14.6 额外只读区**（`extra/<别名>/`）+ 修「`list_dir` 条目永远空数组」这个真 bug + 共享区上传改落根 + @all 候选 |
| `docs/changelogs/CHANGELOG-v0.14.7.md` | ★ **v0.14.7 回复超时**：60s 死常量 → 全局设置（0 / 留空 = 不设），每轮现读 |
| `docs/changelogs/CHANGELOG-v0.14.8.md` | ★ **v0.14.8 工具后续**：模型只给思考时催一次正文；催了还空不假装成功 |
| `docs/changelogs/CHANGELOG-v0.14.9.md` | ★ **v0.14.9 空闲自动锁**：5/10/30/60 分钟或从不上锁；判据纯函数 + 接线断言 |
| `docs/changelogs/CHANGELOG-v0.14.10.md` | ★ **v0.14.10 工具预算**：三个数可配、`limit:0`、截断补偿、16MiB；实测「447 行文档四轮才读完」的前因后果 |
| `docs/changelogs/CHANGELOG-v0.14.11.md` | ★ **v0.14.11 私聊去重 + 会话归档**：一个 agent 一条 DM、取消归档、标题/备注内联编辑 |
| `docs/changelogs/CHANGELOG-v0.15.0.md` | ★ **v0.15.0 发布区**：`shared/agents/<发布名>/` 可写、四个错误码、配额与归属、三轮评审 16 条的落地取舍 |
| `docs/changelogs/CHANGELOG-v0.15.1.md` | ★ **v0.15.1 截断可见 + 记忆规矩**：8192 截断怎么把「参数断半截」伪装成「路径为空」、记忆工具为什么没人用、反思残渣过滤器 |
| `docs/changelogs/CHANGELOG-v0.17.0.md` | ★ **v0.17.0 改文件**：`stat` / `append_file` / `if_match`（sha256 全文 + 按路径锁）+ 审计列表；含「去掉锁并发就会穿」的变异验证记录 |
| `docs/changelogs/CHANGELOG-v0.17.1.md` | ★ **v0.17.1 `grep_file`**：ReDoS 三层（worker 可 terminate）、两种 glob 语义、旧 worker 的 `exit` 会把新一轮判死那个坑 |
| `docs/changelogs/CHANGELOG-v0.17.2.md` | ★ **v0.17.2 pdf 抽取**：`createRequire` 在 dist 里重复声明、页码行把扫描件伪装成有文本、缓存键为什么要带版本与页数 |
| `docs/design/20261123/DESIGN-v0.17-files2-draft.md` | v0.17 的设计稿（v2，三人评审 18 条并入；分期与「不做」表都在这） |
| `docs/design/20261123/DESIGN-v0.18-draft.md` | ★ **v0.18 文件工作台**：两轮三人评审的记录 + §8 八条最终决定（改这块先读它） |
| `docs/changelogs/CHANGELOG-v0.18.0.md` | ★ **v0.18.0 路径可点 + 预览**：12 条识别规则为什么这么定、`.html`/`.svg` 为什么只给下载、预览为什么不写审计 |
| `docs/changelogs/CHANGELOG-v0.18.1.md` | ★ **v0.18.1 工作区抽屉**：只读、只列会话成员、配额三个口径、砍掉的「会话产出区」 |
| `docs/SUMMARY-v0.17-v0.18.md` | ★ **v0.18.2 交接 note**（该版无单独 CHANGELOG，细节在两版总结）：三票反对「只发新建」的来龙去脉、节流与 L1 只留 4 条 |
| `docs/changelogs/CHANGELOG-v0.19.0.md` | ★ **v0.19.0 模型档位**：三层解析 / 省电档为什么存 settings / `no_tools` 为什么要查两张表 / 思考等级自定义 + alt_reasoning / 诚实边界 |
| `docs/changelogs/CHANGELOG-v0.19.1.md` | ★ **v0.19.1 用途档 + 404 兜底**：窗口预检三种跳过、失败回退账本、熔断粒度、轮级闩锁为什么要「一个 token 没吐才回退」 |
| `docs/design/20261123/DESIGN-v0.19-models-draft.md` | v0.19 设计稿 v5（四轮三人评审记录；§0.1–§0.4 改动对照） |
| `todo/TODO.md` | ★ **下一轮先看这里**：只放没做的（外部结构口第二刀 / 主解工具 / 索引自动维护…） |
| `docs/changelogs/CHANGELOG-v0.14.md` | ★ **文件能力**：沙盒 / 索引 / 8 个工具 / UNTRUSTED 围栏 / 长回复兜底 / 三态并集 + **两个静默型真 bug** |
| `docs/design/20261121/DESIGN-v0.14-files-draft2.md` | 文件能力的**定稿（第 4 版）**：四轮评审的取舍 + §12 的验收清单 |
| `docs/reviews/README.md` | 千问评审**原文存档**（v0.13 轮、v0.14 第 3/4 轮）+ 我的回执；别把「她说过」当「她对」 |
| `docs/reference/PROGRESS.md` | 想查「某个 bug 当时怎么发现的」——**已被 `SUITES.md` + 本文件 §0 取代**，只作考古 |
| `docs/changelogs/CHANGELOG-v0.13.4.md` | 千问第八轮六条待办：三态化 / lint 扩口径 / epoch 三层可验 / why 快照 / 附件级判据 / 归一化口径 |
| `docs/changelogs/CHANGELOG-v0.10.md` | 局域网 + 「fetch 伪造不了 Host」「用例顺序吃掉断言」等三个坑 |
| `docs/reference/TERMS.md` | **术语表 + 不变量**：「池」五个数字的关系图、三层上下文的边界、哪些 kind 不进 FTS |
| `docs/changelogs/CHANGELOG-v0.13.3.md` | 表情命名空间归一化 + 「改规则让老数据变非法」这类风险 + 两处假绿 |
| `docs/changelogs/CHANGELOG-v0.13.2.md` | 千问第七轮：epoch 驱动 / turn_meta / 写入侧不变量 / 承诺制度 |
| `docs/changelogs/CHANGELOG-v0.13.1.md` | 千问第六轮三条硬伤 + 「验根因不验结果：为什么用静态段哈希代替 cached_tokens」 |
| `docs/changelogs/CHANGELOG-v0.13.md` | **表情库** + 「20 字节不是 20 字符」「图不进上下文」怎么验（上限当时 20，v0.21.20 起 40） |
| `docs/changelogs/CHANGELOG-v0.12.md` | **刹车总开关** + 「两道闸管同一件事，测试必须说清是哪一道」 |
| `docs/changelogs/CHANGELOG-v0.11.2.md` | 手机下钻 / 会话分组 / 设置竖屏 / 模型缓存 / 参数注释 / 成员档案卡 |
| `docs/changelogs/CHANGELOG-v0.11.1.md` | 工具调用折叠 + PodChat + **一次「测试污染」的清算**（6 个脚本打 live 库） |
| `docs/changelogs/CHANGELOG-v0.11.md` | 便利性第 1 轮 + 「persona 被注入两次」+ 一条恒真断言的自白 |
| `docs/changelogs/CHANGELOG-v0.10.1.md` | 千问第五轮 8 个真窟窿 + 「一条断言的五次死亡」 |
| `docs/changelogs/CHANGELOG-v0.10.md` | 局域网 + 三个假红/假绿的坑 |
| `docs/changelogs/CHANGELOG-v0.9.md` | 千问第四轮评审逐条核对（哪条对、哪条错、为什么） |
| `docs/changelogs/CHANGELOG-v0.8.md` | 联网搜索 + 「假端点回错格式会伪装成功能故障」 |
| `docs/changelogs/CHANGELOG-v0.6.3.md` | 会话段界面 + 「一个坏请求头引出的连锁」 |
| `docs/changelogs/CHANGELOG-v0.6.2.md` | 「说记账其实没记账」那一族 |
| `docs/design/DESIGN-落地差异.md` | 为什么实现跟设计不一样 |
| `docs/DESIGN.md` | ★ **设计入口**（v0.14.5 起拆过）：状态 + 版本沿革表 + **§→文件的章节地图**。正文在 `docs/design/spec/` 的 9 篇里，改哪节改哪篇；**节号沿用原编号，没有重编** |

---

## 6. 目录速查 + 环境事实（已挪走）

> 2026-11-29 拆到 [`reference/ENVIRONMENT.md`](reference/ENVIRONMENT.md)：目录树、端口/口令/vault 自动锁/Node/构建/schema/设计版本这些**不常变**的参考都在那儿。
> 这份接手清单只留「现状 + 照抄能跑 + 教训 + 文档怎么用」。
