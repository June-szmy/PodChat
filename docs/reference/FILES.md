# 主要文件目录

> **相对路径基准：项目根 `D:\PodChat`**（下文所有路径都不带盘符，指的都是这个根下的相对位置）。
> 只列「主要文件」：入口、按模块拆开的源码、脚本、文档与运行产物目录；逐个文件的全量清单见各目录。
> 更新于 2026-12-13 · v1.10.0 / schema v14 · by 知鱼（接续知理版）

## 一、根目录

| 路径 | 是什么 |
|---|---|
| `README.md` | 项目说明：怎么起、怎么验收、怎么打包 |
| `package.json` / `package-lock.json` | 依赖与脚本；版本号与 `apps/server/src/version.ts` 同步维护 |
| `LICENSE` / `LICENSE-ASSETS` | 代码许可 / 素材许可（预设头像、表情） |
| `start.ps1` | 本机启动脚本（起 `dist/server.js`，单实例，写 `.runtime.json`） |
| `.gitignore` | 排除 `node_modules` / `dist` / `data` / `backups` / `logs` / `tmp` / `todo` |

## 二、服务端 `apps/server/src`

### 1.5 桌面壳 `apps/desktop`（2026-12-30 未发版 PoC）

| 路径 | 是什么 |
|---|---|
| `apps/desktop/src-tauri/` | Tauri v2 薄壳（Rust）：`main.rs`（`--diagnose` 分发）、`contract.rs`（`--print-config` 调用/预检）、`instance.rs`（五态判定 + 进程身份预筛 + health）、`shutdown.rs`（原生 HTTP `/api/shutdown`）、`job.rs`（Job Object 只收 node）、`state.rs`、`diagnose.rs`、`gui.rs`（单实例/托盘/External 窗口/退出守卫/MessageBoxW） |
| `apps/desktop/src-tauri/tauri.conf.json` / `capabilities/default.json` | 产品名 `PodChat`、identifier `com.podchat.desktop`、`bundle.active=false`、仅 `core:default`（页面零 IPC） |
| `apps/desktop/ui/index.html` | `frontendDist` 占位（一行空 HTML，从不加载） |
| `scripts/accept-desktop-shell.mjs` | 桌面壳 24 项验收（A 配置/B 实例/C 停机+Job/D 打包+静态）；串行车道 |

### 2.1 入口与装配

| 路径 | 是什么 |
|---|---|
| `main.ts` | 进程入口：读环境（PORT / DATA_DIR）→ 建库 → 装配 Fastify → 起 WS → 注册路由 |
| `version.ts` | **版本号唯一真源** `APP_VERSION`（服务端 / 导出头 / 健康检查都读它） |
| `config.ts` | 数据目录、项目根、`ensureDirs()` 这类路径口径 |

### 2.2 `api/`（HTTP 与 WS 入口）

| 路径 | 是什么 |
|---|---|
| `api/app.ts` | Fastify 实例 + 安全头（Host / Origin 校验 + 局域网令牌） |
| `api/routes.ts` | 路由总装：43 行编排，依次调 11 个域 register + 外部通道 |
| `api/routes/shared.ts` | 共享：`ServerDeps`、预览限流、错误码、原始 body、`toChatDto`、静态产物表 |
| `api/routes/system.ts` | 健康 / 引导 / 锁与口令 / 偏好 / 规则 / 上限 / 统计 / 备份 / `__mock__`（23 条） |
| `api/routes/chats.ts` | 群与会话、消息、排序、搜索（37 条） |
| `api/routes/agents.ts` | agent 档案、模型档、头像预设、用户资料（20 条） |
| `api/routes/providers.ts` | provider 增删、模型清单、ollama 状态（8 条） |
| `api/routes/files.ts` | 文件浏览 / 读取 / 上传 / 写入 / 发布 / 回收站 / 额外只读区（22 条） |
| `api/routes/stickers.ts` | 表情清单 / 创建 / 改名 / 删除 / 排序 / 使用计数（10 条） |
| `api/routes/cost.ts` | 账本、价目、按 chat 归属（8 条） |
| `api/routes/vision.ts` | 识图请求与缓存（5 条） |
| `api/routes/lan.ts` | 局域网开关、令牌、地址（4 条） |
| `api/routes/misc.ts` | 反思开关 / 摘要开关 / 记忆浏览 / 审计尾（6 条） |
| `api/routes/static.ts` | `dist/web` 兜底服务（`/*`，必须最后注册） |
| `api/ext.ts` | 外部 agent 通道：数据面 `/api/ext/*` + 管理面 `/api/external/*` |
| `api/ws.ts` | WS hub：把事件总线广播给客户端，接取消生成等命令 |

### 2.3 `core/`（业务核心，按用途分组）

**轮次与编排**

| 路径 | 是什么 |
|---|---|
| `core/turn.ts` | 单 turn 编排入口（上下文装配 / 超时中断 / 落库 / 对外 re-export，v1.9.4 瘦身至 1432 行） |
| `core/turn/types.ts` | ★ v1.9.4：turn 子模块共享类型与常量（`TurnLoopDeps` / `TurnLoopState` / `REASONING_KEEP_CHARS` 等） |
| `core/turn/stream-hop.ts` | ★ v1.9.4：单跳流式消费 `runStreamHop` + 增量残渣守卫接线 + `addUsage` |
| `core/turn/tool-loop.ts` | ★ v1.9.4：多跳工具循环 `runToolLoop` + 双路回灌 + 围栏渲染函数 |
| `core/orchestrator.ts` | 轮次编排：落用户消息 → 选人 → 串行跑 turn → 刹车 → 自动接力 |
| `core/writer.ts` | per-chat 单写者队列：同一 chat 的写操作串行 |
| `core/brakes.ts` | 群聊六道硬刹车 + 自动接力 |
| `core/safe.ts` | 刹车总开关（红按钮，持久化） |
| `core/strategy.ts` | 发言策略 mention + pooled |
| `core/roundreg.ts` | 活跃轮注册表（进程内状态机） |
| `core/speaker.ts` | 门控 prompt 用的说话人名（用户 / 我 / 别人 / 外部） |
| `core/tools.ts` | 5 个记忆工具（search / insert / replace / rethink / forget） |
| `core/budgets.ts` | 工具预算：单次读 / 每轮读 / 一轮几轮工具 |
| `core/limits.ts` | 全局运行时限（单 turn 超时） |
| `core/residue.ts` | 工具调用残渣：定稿切正文 + 连续次数（`streakAfter` / 阈值 3）+ v1.9.4 线性流式守卫 `createStreamResidueGuard` + v1.10.0 共用切点 helper |
| `core/residue-recover.ts` | ★ v1.10.0：手写 O(N) 残渣线性扫描解析器（仅 GLM 形态 A/B + 仅 L0 9 个零费只读双闸白名单 + Schema 严格校验） |
| `core/bus.ts` | 事件总线（core 不直接碰 socket） |

**上下文与记忆**

| 路径 | 是什么 |
|---|---|
| `core/context.ts` | 3S 上下文装配 + 预算器（含骨架段 / `members` 段） |
| `core/memory.ts` | 三层记忆（L1 / L2 / L3）+ 双路检索 + 判重 |
| `core/summarize.ts` | 增量滚动摘要（锚点不重摘不漏摘） |
| `core/summaryswitch.ts` | 自动摘要总开关 + 单会话三态 |
| `core/reflect.ts` | 反思（双触发 + 水位线 + 每日预算闸） |
| `core/recall.ts` | 撤回（本地软删 + 占位） |
| `core/continuepoint.ts` | 续写两个纯函数：写到第几字 / 再续花多少 |
| `core/handoff.ts` | 跨 agent 交接（发布即 note） |
| `core/attachments.ts` | 附件判据：每个附件各自判「有没有内容可读」 |

**文件与共享**

| 路径 | 是什么 |
|---|---|
| `core/files.ts` | agent 工作区：路径沙盒 + 读写 + 配额 + 回收站 + 审计（`withPathLock`） |
| `core/filetools.ts` | 文件工具 schema + 执行 |
| `core/fileindex.ts` | 文件索引：元数据 + 分块 + FTS + 检索 |
| `core/grepfile.ts` | 正文搜索 `grep_file`（worker 池 + 增量回传） |
| `core/publish.ts` | 发布区：发布名映射 / 净化 / 查重 / 配额 / 归属 |
| `core/shared.ts` | 共享区：发布 / 直传 / 列表 / 预览 / 软删 + 索引 + 审计 |
| `core/preview.ts` | 文件预览 / 原文件下载 |
| `core/pdftext.ts` | pdf 文本抽取 |
| `core/extrapaths.ts` | 额外只读区（本机挂一个目录给 agent 读） |
| `core/fts.ts` | FTS5 查询串转义 |

**外部通道**

| 路径 | 是什么 |
|---|---|
| `core/external.ts` | 外部 key、设置、读取窗口（`readCap` 唯一口径） |
| `core/extadmin.ts` | 外部 agent 的 L3 辅助管理（门控 / 聚合 / 笔记幂等） |
| `core/extaudit.ts` | 外部管理动作审计 |

**表情**

| 路径 | 是什么 |
|---|---|
| `core/stickers.ts` | 表情库：标签 / 别名 / 归属 / 撞名（agent 只看描述） |
| `core/stickergroups.ts` | 表情分组 + 手动顺序 |
| `core/stickerwindow.ts` | 表情清单的 epoch 窗口 |
| `core/stickersuggest.ts` | 让 VLM 给一张图起名 |
| `core/presetstickers.ts` | 首次启动导入预设表情包 |

**识图与联网**

| 路径 | 是什么 |
|---|---|
| `core/vision.ts` | 识图：VLM describe |
| `core/visioninline.ts` | 原图透传：选图窗口 / 限额 / content parts / 懒跑 |
| `core/visionmode.ts` | 识图档位解析（配置档 + 模型能力 → 本 turn 生效档） |
| `core/viewimage.ts` | `view_image`：按需重看一张历史图片 |
| `core/websearch.ts` | 联网搜索 `web_search` / `web_fetch` |

**成本与模型**

| 路径 | 是什么 |
|---|---|
| `core/cost.ts` | 价目表 + 记账 + 聚合（含分档计价） |
| `core/modeltier.ts` | 模型档位（房间档 / agent 省电档 / 后台用途档） |
| `core/models.ts` | 模型列表缓存 |
| `core/utility.ts` | 后台用途档：门控 / 摘要用哪个模型 |

**安全、审计与运维**

| 路径 | 是什么 |
|---|---|
| `crypto/vault.ts`（不是 `core/`） | 锁 / 解锁 / 改口令（口令口限流在 `core/authlimit.ts`） |
| `core/authlimit.ts` | 口令口失败限流（`/api/unlock` 与 `/api/passphrase` 共用计数） |
| `core/autolock.ts` | 空闲自动锁（设置项） |
| `core/lan.ts` | 局域网模式：配置、令牌、地址判定、爆破限流 |
| `core/audit.ts` | 文件审计读侧（真分页） |
| `core/backup.ts` | 备份（`VACUUM INTO`） |

**数据与小工具**

| 路径 | 是什么 |
|---|---|
| `core/repo.ts` | 数据访问层：所有 SQL 集中在这里 |
| `core/dto.ts` | DTO 映射（REST 与 WS 同一结构） |
| `core/types.ts` | 共享类型：消息 / agent / chat / provider / usage |
| `core/exporter.ts` | 导出 md / jsonl / html |
| `core/chatsort.ts` | 会话列表手动排序（纯函数） |
| `core/layout.ts` | 左栏布局（两模式二选一） |
| `core/prefs.ts` | 界面偏好（与用户资料分开） |
| `core/user.ts` | 用户资料卡 |
| `core/seed.ts` | 首次启动种子（mock provider + 默认 agent + 私聊） |
| `core/ulid.ts` | ULID 生成（消息 id） |

### 2.4 其它目录

| 路径 | 是什么 |
|---|---|
| `crypto/envelope.ts` | 信封加密：口令 → KEK(scrypt) → 每条 secret 独立 DEK(AES-256-GCM) |
| `crypto/vault.ts` | 锁状态 / 解锁 / 改口令（settings 里的哨兵与 salt） |
| `db/index.ts` | SQLite 连接 + 迁移（`node:sqlite`，零原生依赖） |
| `db/meta.ts` | 数据库元信息：路径、迁移版本 |
| `db/schema.sql` / `db/schema_v2…v13.sql` | 建表与逐版迁移脚本（现 schema v14） |
| `media/upload.ts` | 上传：图片 / 文件落 blobs |
| `media/blobs.ts` | blob 文件服务（头像原图 / 缩略图） |
| `media/presets.ts` | 预设头像清单（原图在根 `avatar/`） |
| `providers/index.ts` | `adapterFor` / `capabilitiesFor` |
| `providers/types.ts` | provider 接口与流式块类型 |
| `providers/openai.ts` | openai-compat（流式 / usage / 工具调用） |
| `providers/ollama.ts` | 本地 ollama |
| `providers/mock.ts` | mock（可编排延迟 / 工具调用 / 错误，验收主力） |
| `types/picomatch.d.ts` | 第三方类型补丁 |

## 三、前端 `apps/web/src`

### 3.1 入口

| 路径 | 是什么 |
|---|---|
| `main.tsx` | React 挂载 |
| `App.tsx` | 顶层布局：左栏 / 聊天区 / 右侧栏 / 设置页入口 |
| `App.module.css` | 顶层布局样式 |

### 3.2 `components/`（按用途分组；每个组件同名 `.module.css` 在旁边）

| 路径 | 是什么 |
|---|---|
| `components/ChatList.tsx` | 左栏会话列表（分组 / 置顶 / 拖动排序 / 行动作） |
| `components/ChatView.tsx` | 聊天区（头部 / 成员 / 流式 / 输入 / 会话编辑面板） |
| `components/MessageList.tsx` | 消息列表与段切换 |
| `components/MessageBubble.tsx` | 气泡：引用 / Markdown / 分叉 / 附件 / 识图描述 / 三态 |
| `components/Composer.tsx` | 输入框（拖拽发图 / 粘贴 / 表情入口 / 发送目标） |
| `components/SideRail.tsx` | 左侧竖栏（会话切换 / 导航） |
| `components/RightPanel.tsx` | 右侧栏（三档宽度 / 内容栈） |
| `components/SessionBar.tsx` | 会话段切换器 |
| `components/Settings.tsx` | 设置页**入口壳**（8 行 re-export：`Settings` / `ChatEditPanel`） |
| `components/StickerPicker.tsx` / `StickerTab.tsx` | 表情选择器 / 表情管理页 |
| `components/SharedTab.tsx` | 共享区页签（面包屑 / 列表 / 上传 / 预览 / 软删） |
| `components/FilesPanel.tsx` / `FileChip.tsx` / `PreviewBody.tsx` | 文件抽屉 / 文件卡片 / 预览本体 |
| `components/ExternalTab.tsx` / `KeyList.tsx` / `KeyConflictPanel.tsx` / `RevokedToggle.tsx` | 外部页签 / 钥匙列表 / 冲突提示 / 撤销开关 |
| `components/WhyPanel.tsx` | 「为什么这么说」（上下文用量与命中） |
| `components/ReflectPanel.tsx` / `MemoryBody.tsx` | 反思面板 / 记忆正文 |
| `components/ToolCallCard.tsx` | 工具调用折叠卡片 |
| `components/Markdown.tsx` / `MarkdownCore.tsx` | Markdown 渲染（含 XSS 处理） |
| `components/DataTable.tsx` | 可拖列宽表格 |
| `components/CollapsibleSection.tsx` | 可折叠区块 |
| `components/ContextMenu.tsx` | 右键菜单 |
| `components/ErrorBar.tsx` | 顶部错误条 |
| `components/SafeModeButton.tsx` | 刹车总开关按钮 |
| `components/ModelTierButton.tsx` | 模型档位按钮 |
| `components/Avatar.tsx` / `AvatarPicker.tsx` | 头像 / 头像裁剪选择 |
| `components/PasswordField.tsx` | 口令输入（可见切换） |
| `components/DebugPanel.tsx` | 调试面板 |

### 3.3 `components/settings/`（v1.9.2 按页签拆开）

| 路径 | 是什么 |
|---|---|
| `components/settings/index.tsx` | 设置页外壳：页签路由表与尺寸记忆 |
| `components/settings/shared.tsx` | 常量 / 类型 / 格式函数 / store 刷新 |
| `components/settings/ProfileTab.tsx` | 「我」页 |
| `components/settings/ProvidersTab.tsx` | 「供应商」页 |
| `components/settings/AgentsTab.tsx` | 「Agent」页（列表 + 编辑，874 行） |
| `components/settings/UtilityModelCard.tsx` | 后台用途模型卡 |
| `components/settings/LimitsCards.tsx` | 「上限」与「工具预算」两张卡 |
| `components/settings/ChatsTab.tsx` / `ChatEditPanel.tsx` | 「会话」页 / 会话编辑面板（聊天区也用） |
| `components/settings/UiTab.tsx` | 「界面」页 |
| `components/settings/RulesTab.tsx` | 「群规则」页 |
| `components/settings/CostTab.tsx` | 「成本」页 |
| `components/settings/VisionTab.tsx` / `SearchTab.tsx` | 「识图」/「搜索」页 |
| `components/settings/DataTab.tsx` | 「数据」页（备份 / 缓存 / 审计） |
| `components/settings/SecurityTab.tsx` | 「安全」页（口令 / 锁 / 局域网） |
| `components/Settings.module.css` | 设置页样式（**刻意留在原处**，页签文件都引用它） |

### 3.4 `lib/`（纯函数与状态；多数被验收直接 import）

| 路径 | 是什么 |
|---|---|
| `lib/api.ts` | API 客户端 + WS 连接 |
| `lib/store.ts` | zustand store：会话 / 消息 / 流式状态 / 队列 |
| `lib/types.ts` | 前端类型（与 server DTO 对齐） |
| `lib/timeline.ts` | 时间线装配：消息按 session 切段 |
| `lib/chatgroups.ts` / `chatname.ts` / `chatpreview.ts` / `chatorder.ts` / `chatActions.ts` | 会话分组 / 显示名 / 预览行 / 手动排序 / 行动作表 |
| `lib/attachments.ts` | 附件判据（前端镜像，与 server 版有防漂断言） |
| `lib/toolcards.ts` | 工具调用归属分组 |
| `lib/spoken.ts` / `stickermd.ts` | 按跳切段 / 内联表情文本变换 |
| `lib/stickers.ts` | 表情映射表的前端状态（拉一次、订阅、跨标签页刷新） |
| `lib/visionState.ts` | 识图档位的只读缓存 |
| `lib/filepaths.ts` / `filesort.ts` / `mdpreview.ts` | 虚拟路径识别 / 文件排序 / 预览 md 判定 |
| `lib/md.ts` | Markdown 渲染判据 |
| `lib/money.ts` | 金额格式化（纯函数） |
| `lib/continuecost.ts` / `lib/agentParams.ts` | 续写花费估算 / agent 参数口径 |
| `lib/sendtarget.ts` / `lib/enterkey.ts` / `lib/draft.ts` | 发送目标 / Enter 语义 / 输入框草稿 |
| `lib/rail.ts` / `lib/floatpos.ts` / `lib/useFloatDrag.ts` / `lib/menuPos.ts` / `lib/colresize.ts` | 右侧栏宽度 / 浮层位置 / 拖动 hook / 菜单定位 / 列宽 |
| `lib/extkeys.ts` | 外部钥匙纯函数 |
| `lib/image.ts` | 客户端预缩（一次解码喂三个尺寸） |
| `lib/lan.ts` / `lib/theme.ts` | 局域网令牌 / 外观主题 |
| `styles/theme.css` | 主题变量 |

## 四、`scripts/`

| 路径 | 是什么 |
|---|---|
| `scripts/accept-parallel.mjs` | 全量验收（并行，默认；140 套） |
| `scripts/accept-all.mjs` | 全量验收（串行版） |
| `scripts/accept-*.mjs` | **140 套验收脚本**；清单唯一真源是 `scripts/lib/suites.mjs`，逐套项数见 `docs/reference/SUITES.md` |
| `scripts/lib/suites.mjs` | 验收清单（两个 runner 都读它）+ 必须串行的三套 |
| `scripts/lib/isolate.mjs` | 验收隔离（必须是每个套件的第一条 import） |
| `scripts/lib/port.mjs` / `unique.mjs` | 取空闲端口 / 唯一 handle |
| `scripts/lib/source.mjs` | 源码读取工具：`serverRoutes()` / `settingsTabs()` 读目录树 |
| `scripts/lib/pdf-fixtures.mjs` | pdf 用例夹具 |
| `scripts/fixtures/routes-snapshot.json` | 144 条路由快照（v1.9.1 拆前基线） |
| `scripts/fixtures/settings-decls.json` | 47 个设置页声明基线 |
| `scripts/accept-count.mjs` / `accept-counts.mjs` | 文档里的「N 套 / M 项」对账（`--write` 自动改） |
| `scripts/gen-config-doc.mjs` | 生成 `docs/reference/CONFIG.md`（import 真实模块取默认值 + 扫 `process.env`；`--write` 才落盘） |
| `scripts/check-promises.mjs` | 「承诺了但没断言」检查 |
| `scripts/check-closeout.mjs` | 收尾断言一条命令：版本三处一致 / 必更文档命中 / 新套件已登记 / SUITES.md 行尾 / 两道闸（v1.9.3 新增） |
| `scripts/build-dist.mjs` | 构建 `dist/`（server + web + schema + 预设素材） |
| `scripts/pack-portable.mjs` | 打便携包（zip）；`--desktop` 加壳并出 `podchat-desktop-v<ver>-win-x64.zip` |
| `scripts/release-sign.mjs` | 哈希 + 签名 |
| `scripts/portable/launcher.mjs` / `start.cmd` / `stop.cmd` | 便携包里的启动器与开关；`launcher.mjs --print-config` 是壳的只读严格配置源 |
| `scripts/portable/verify-release.ps1` | 验签名与哈希 |
| `scripts/make-update-notes.mjs` | 生成更新说明 |
| `scripts/probe-wait-cap.mjs` | `wait` 超时语义探针（1s / 3s 两档 + 240 上限） |
| `scripts/probe-*.mjs` | 其它一次性探针（冷却 / 补位 LRU / 评审结论等，历史留档） |
| `scripts/smoke-p0.mjs` | P0 冒烟 |
| `scripts/compact-index.mjs` | 索引整理（dry-run 默认） |
| `scripts/clean-orphans.mjs` / `fix-trimmed-replies.mjs` / `restore-agent-memories.mjs` | 数据修复工具 |
| `scripts/backup.mjs` / `backup-db-meta.mjs` | 备份 |
| `scripts/bump-max-tokens.mjs` | 批量调 agent 的 max_tokens |
| `scripts/export-preset-stickers.mjs` | 导出预设表情包（生成 `assets/preset-stickers/`） |
| `scripts/make-avatar-sheet.py` / `make-avatar-thumbs.py` | 头像拼图 / 缩略图 |
| `scripts/send-utf8.mjs` / `podchat-ext-key.mjs` | 带 BOM 发 UTF-8 / 取外部钥匙 |

## 五、`docs/`

| 路径 | 是什么 |
|---|---|
| `docs/INDEX.md` | **文档地图**（先看这份，再进子目录） |
| `docs/HANDOFF.md` | **当前现状总览**（§0 是最新状态） |
| `docs/PROCESS.md` | 开发流程一页（门禁 / 两个报告 / 收尾清单） |
| `docs/DESIGN.md` | 设计方案 + 版本沿革表 |
| `docs/design/spec/01…09` | 长期规格（目标 / 数据 / 群聊 / 记忆 / 识图 / 运行时 / 文件 / 界面 / 历史） |
| `docs/design/YYYYMMDD/` | 按日期的设计稿（草案 / 定稿） |
| `docs/design/superseded/` | 已被推翻的旧稿 |
| `docs/KNOWN-ISSUES.md` | 已知缺陷 / 能力边界 / 按设计不做 |
| `docs/CHANGELOG-SUMMARY.md` | 版本史（内部，含评审与断言视角） |
| `docs/UPDATE-NOTES.md` | 更新日志（给用户看；打包时拷成 `更新日志.md`） |
| `docs/changelogs/` | 逐版变更记录 `CHANGELOG-v*.md` |
| `docs/handoff/` | 历史交接 `HANDOFF-YYYYMMDD-v*.md`（`README.md` 是索引） |
| `docs/plans/YYYYMMDD/` | 施工单 `PLAN-*.md` / 开工报告 |
| `docs/reviews/YYYYMMDD/` | 评审采纳表 `REVIEW-*.md` |
| `docs/reference/` | 速查：`ENVIRONMENT.md`（环境）/ `CONFIG.md`（生成物，配置项默认值与夹取）/ `SUITES.md`（生成物，每套几项）/ `TERMS.md` / `RISK-ASSERTIONS.md` / `REMAINING.md` / `EXTERNAL-API.md` / `c19/`（zcode MCP 桥的同步 diff 与说明） |
| `docs/release/` | 发布记录与校验说明 |
| `docs/reports/` / `docs/research/` | 专项报告 / 根因研究留档 |
| `docs/promises-baseline.json` | 「承诺 vs 断言」检查的基线 |
| `docs/旧路径对照.md` | 目录搬家后的旧路径 → 新路径 |

## 六、素材与运行产物

| 路径 | 是什么 |
|---|---|
| `assets/preset-stickers/manifest.json` | 预设表情包清单（9 组 87 条：label / aliases / file） |
| `assets/preset-stickers/files/` | 预设表情原图（87 张，sha 命名） |
| `assets/avatars/` | 预设头像（`preset-*.sm.webp` / `.thumb.webp` + `manifest.json`） |
| `avatar/` | 9 张模型拟人原图（`GLM.png` 等，缩略图来源） |
| `data/` | **运行数据（不入库）**：`app.db` + `-wal` / `-shm`、`files/`（agent 工作区）、`blobs/`（附件与头像）、`exports/`、`pdfcache/`、`audit/`、`avatars/`、`backups/`、`.trash/`、`.runtime.json` |
| `dist/` | 构建产物：`dist/server.js` + `dist/web/` + `deps.json`（`npm run build` 生成） |
| `backups/` | 外来备份：便携包 zip、`release/v<版本>/`（签名 + 哈希）、源码快照 |
| `logs/` | `server.log` / `server.err.log` |
| `tmp/` | 临时目录（验收隔离数据、探针产物、构建临时目录，会被清） |
| `todo/` | 自己的待办与备忘（**刻意不入库**，`.gitignore` 排掉） |

## 七、想改什么，先看这几个文件

| 想改的东西 | 从哪下手 |
|---|---|
| HTTP 接口 / 返回值 | `api/routes/<对应域>.ts` → `core/dto.ts` → `lib/api.ts` |
| 一轮对话怎么跑 | `core/orchestrator.ts` → `core/turn.ts` |
| 送进模型的上下文 | `core/context.ts`（骨架段 / 预算器） |
| 记忆与检索 | `core/memory.ts` + `core/tools.ts` |
| 群聊刹车 / 发言策略 | `core/brakes.ts` / `core/strategy.ts` |
| 文件区与配额 | `core/files.ts` + `core/publish.ts` + `core/shared.ts` |
| 外部 agent 通道 | `api/ext.ts` + `core/external.ts` |
| 表情库 | `core/stickers.ts` + `components/StickerTab.tsx` |
| 成本与账本 | `core/cost.ts` + `components/settings/CostTab.tsx` |
| 设置页某个页签 | `components/settings/<XxxTab>.tsx` |
| 验收项数 / 加一套验收 | `scripts/lib/suites.mjs` + `scripts/accept-*.mjs` + `accept-count --write` |
| 版本号 / 发版 | `apps/server/src/version.ts` + `package.json` + `package-lock.json`（顶层两处） |
