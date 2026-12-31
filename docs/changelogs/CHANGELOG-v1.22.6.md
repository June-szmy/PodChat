# CHANGELOG · v1.22.6

> 发布日期：2026-12-31 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：体验优化四项修复（生图候选模型下拉与刷新、GIF/JPEG 候选缩略图 404 止血、桌面顶栏 3 按钮改小图标、Agent 发文件/生图/长回复兜底气泡同段归位）与未发版 Windows 桌面壳 PoC 0.1.0 托盘动态文案增量

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖；完成 Web/Server 四项体验修复——① 生图设置 `ImageGenCard.tsx` 新增按所选供应商拉取候选模型 ID 下拉（`<datalist id="podchat-imagegen-models">`）与刷新按钮（兼手填、防切商竞态覆盖与失败清原值）；② `blobs.ts` 缩略图白名单补齐 `.jpeg` / `.gif` 止血发送候选区 404，待发区与气泡均用 `<img>` 播原动图；③ `ChatView.tsx` + `ChatView.module.css` 桌面顶栏「新会话 / 设置 / 侧栏」改手写内联 SVG 小图标（28×28 对齐 `···`，保留 `plainActions.label` 与 `railToggleText` 供窄屏菜单与无障碍断言）；④ 以零 schema 方案 C 修复 Agent 发文件 / 生图 / 长回复兜底气泡掉到底部问题（`types.ts` / `dto.ts` 新增 `body.parentMsgId` + `parentAttachSlot`，`tool-loop.ts` / `turn.ts` / `imagegen.ts` 写入，新建 `apps/web/src/lib/messageOrder.ts` 与 `MessageList.tsx` / `toolcards.ts` / `exporter.ts` 实现前端同段重排与 Markdown/HTML 导出同序，不动 L1 上下文、分页与未读游标）；同步落地未发版 Windows 桌面壳 PoC 0.1.0 托盘右键首项「隐藏/显示 PodChat」动态文案与双向切换（不占 Web 版号，左键单击保持始终唤起，已重编并同步根目录 `PodChat.exe`）。全量套件总数 **171 套 / 5,370 项**（净增 **+1 套 / +17 项**：新增 `accept-v1226-ux-fixes.mjs` 16 项、`accept-desktop-shell.mjs` 24 → 25 项增 D25），`npm run typecheck` / `npm run build` 全绿。**

---

## 评审与拍板记录

- **多 Agent 讨论与排期定案（2026-12-31，群 `01MB5A0A9SBBYGT8TQ2HY8YF27`，小嘎 / 小白 / 小咪 / 知鱼 2 轮讨论，纪要 `docs/reviews/REVIEW-20261231-ux-polish-and-settings.md`；六月 2026-12-31 14:12 拍板）**：
  - **`#9` 范围定案**：采用方案 C，不改 DB schema、不动 L1 上下文排序，仅修前端同段展示重排与 Markdown / HTML 导出同序；
  - **桌面壳 `#2` 交互定案**：托盘右键首项按窗口可见态动态切换「隐藏 PodChat」/「显示 PodChat」，左键单击保持始终唤起；
  - **后续分批排期定案**：`v1.22.7`（群聊节奏包：`#5` `…` 菜单快捷改讨论轮数 + `#7` 群规则设置简化降噪 + `#6` 群聊第 X / 最多 Y 轮提示词）、`v1.22.8`（`#8` 设置页按六月定版 9 页重分类，含「插件」主从布局）、`v1.22.9`（`#3b` 动态 GIF 抽帧理解，WebCodecs `ImageDecoder` + 后端强制 keyframes 链路）。

---

## 一、逐项做法与边界

### 1. 生图候选模型 ID 下拉与刷新（`#1`，`apps/web/src/components/settings/ImageGenCard.tsx`）

- 选定供应商后调用 `api.providerModels` 拉取模型清单，通过 `<datalist id="podchat-imagegen-models">` 提供下拉候选并保留手动输入能力。
- 提供手动「刷新」按钮，增加切商竞态保护防止慢响应覆写当前供应商列表，拉取失败时保留已填原值不清空。

### 2. GIF / JPEG 发送候选缩略图 404 止血（`#3a`，`apps/server/src/media/blobs.ts`）

- `blobs.ts` 中 `size === 'thumb'` 后缀白名单补入 `.jpeg` 与 `.gif`，消除发送候选区请求 `?size=thumb` 时 404 裂图。
- 待发候选区与聊天气泡均直接用 `<img>` 播放原动图；动态 GIF 抽帧理解留至已定案的 `v1.22.9`（`#3b`）。

### 3. 桌面顶栏 3 按钮改小图标（`#4`，`apps/web/src/components/ChatView.tsx`、`apps/web/src/components/ChatView.module.css`）

- 桌面端顶栏「新会话 / 设置 / 侧栏」按钮改为手写内联 SVG（`+` / 齿轮 / 右侧分栏图标），尺寸统一为 `28×28` 与 `···` 对齐。
- 保留 `plainActions.label` 与 `railToggleText`，维持窄屏折叠菜单文本与既有无障碍断言兼容。

### 4. Agent 发文件 / 生图 / 长回复兜底气泡同段归位（`#9`，方案 C，零 schema 变更）

- **服务端标注（`apps/server/src/core/types.ts`、`apps/server/src/api/dto.ts`、`apps/server/src/core/turn/tool-loop.ts`、`apps/server/src/core/turn.ts`、`apps/server/src/core/imagegen.ts`）**：
  - 在消息 `body` 新增可选字段 `parentMsgId` 与 `parentAttachSlot`（绝不复用 `replyTo`），于 `send_file`、超长回复转文件兜底、AI 生图三处写入。
- **前端同段重排与导出同序（新增 `apps/web/src/lib/messageOrder.ts`，接入 `apps/web/src/components/MessageList.tsx`、`apps/web/src/lib/toolcards.ts`、`apps/server/src/core/exporter.ts`）**：
  - 实现 `orderMessagesForDisplay` 同段归位重排：长回复兜底紧贴父气泡，工具产物（发文件 / 生图）排在 `ToolCallCard` 之后；
  - 折叠工具卡时不隐藏附件；跨午夜产物归入父消息日期桶；父消息被删或分页截断时孤儿产物原位兜底；排除子附件抢占 toolcard anchor；
  - `exporter.ts` 的 Markdown 与 HTML 导出复用 `orderMessagesForDisplay` 保持同序，JSONL 保持原始 `seq`；不改动 L1 上下文排序、分页游标与未读游标。

### 5. 未发版 Windows 桌面壳 PoC 0.1.0 增量（`#2`，不占 Web 版号，`apps/desktop`）

- `state.rs` 新增 `toggle_menu_label`，`gui.rs` 通过后台线程异步调用 `set_text` 同步托盘右键首项文案：窗口可见时显示「隐藏 PodChat」并点击隐藏，隐藏或销毁时显示「显示 PodChat」并点击唤起；左键单击保持始终唤起。
- `scripts/accept-desktop-shell.mjs` 新增 D25（24 → 25 项全部通过），已重新编译并同步至根目录 `PodChat.exe`。

---

## 二、验收与实测

- **验收基线**：全量套件总数 **171 套 / 5,370 项**（较 `v1.22.5` 的 170 套 / 5,353 项净增 **+1 套 / +17 项**）：
  - 新增 `scripts/accept-v1226-ux-fixes.mjs`（**16 项**真断言，覆盖 `#1` / `#3a` / `#4` / `#9`）；
  - `scripts/accept-desktop-shell.mjs`：`24 → 25`（**+1 项** D25 托盘动态文案）；
  - `npm run typecheck` / `npm run build` 全绿，全量 **171 套 / 5,370 项**与便携包验收 **33/33** 全部通过，本机 `127.0.0.1:2333` 已重打 `dist` 重启并复验 `v1.22.6 / schema v16 / locked=false`。
- **未手测项（如实登记）**：
  - 浏览器实机点验生图候选模型下拉与刷新、GIF/JPEG 发送候选与聊天气泡动图播放、桌面顶栏 3 图标视觉对齐、群聊多 Agent 发文件/生图/长回复兜底气泡同段归位及折叠工具卡表现，以及 Windows 桌面壳托盘右键「隐藏/显示 PodChat」双向切换手感。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：便携包 `backups\release\v1.22.6\podchat-portable-v1.22.6-win-x64.zip`（**80,330,802 B / 76.6 MB / 3344 文件**，sha256 `22850d109571760d5306b596f0b389589e89c1ad0208e2a682a88227029fdb7d`）已完成签名与哈希校验、便携包验收 33/33，并发布至 GitHub Release `v1.22.6`（仅挂 zip）。
