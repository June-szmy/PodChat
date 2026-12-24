# CHANGELOG · v1.17.4

> 发布日期：2026-12-23 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知理
> 定位：#5 文件消息卡 —— **5a**（附件 `path` 落库 + 只读附件预览 API + 右栏四态 + 点击进右栏 + A7 失效直提示）+ **5b**（共用 `FileActionMenu` + 聊天窗口文件卡右键菜单；六月 A4 聊天窗口文件卡右键不加删除，六月 A7 原路径失效直接提示「原文件已删除」、不降级看发送时快照）
> 计划定稿：[`docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md`](../plans/20261223/PLAN-20261223-v1.17.N-optimization.md)（v3）· 评审：[`docs/reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md`](../reviews/20261223/REVIEW-20261223-v1.17.N-optimization.md)

---

## 一句话

**聊天窗口非图片附件卡从 `<a href="/api/blobs/..." target="_blank">` 改成 `<button type="button">`：有 `path` 时点开进右栏预览原路径当前文件（顶部标「原文件（可能已更新）」，原路径失效只显示「原文件已删除」、不降级看发送时快照），无 `path` 的用户上传 / 旧消息走只读 `GET /api/attachments/preview?message&index&chat` 的 blob 快照预览；服务端只给 agent `send_file` 与长回复兜底 file 卡的附件写入可选 `path`，新端点绑定消息 / 下标 / 群、与 `/api/files/preview` 共享 30 次 / 10 秒限流、任何校验失败统一 404 `{error:'附件不存在'}`、只按落盘扩展名判型（无后缀 / `.html` / `.svg` fail-closed 只给下载）；`previewTarget` 两源共用，`trimIncompleteUtf8Tail` 修 64KiB 截断碎字，新增 `resolveBlobAny` 与旧 `/api/blobs/:hash` 仅 full 的 additive 兜底；5b 新增共用 `FileActionMenu`（`fileActionItems` / `runFileAction` / `useFileActionsLocal`），聊天文件卡右键 / 500ms 长按 / Shift+F10·ContextMenu 三入口给预览 / 打开（系统默认软件）/ 打开文件位置 / 复制路径 / 塞进输入框且永不出现删除，blob-only 只有预览 / 下载，`!isLocal` 时打开与打开文件位置禁用；FilesPanel 删除（进回收站）保留；手测发现并修 B-1（同 path 预览已打开时再点同一张卡不重读盘），复测 8/8 核心场景 + 23/23 步骤断言；新增 `accept-file-preview` 18 项（5a 16 / 5b 2），全量 160 套 / 4993 项。**

---

## 六月原话 / 开工确认

- 六月 2026-12-23 拍板并回「其他没问题，开工」；重启后回「继续吧」。
- PLAN v3 定稿（猫猫 / 小嘎 / 小咪 2 轮群评审，3/3「能」、阻塞 0）：**A4 聊天窗口里的文件卡右键不加删除**（FilesPanel 原有删除不动）；**A7 原路径不存在 / 不可读 / 变目录 / 越界时直接提示「原文件已删除」，不降级读发送时 blob 快照**；A1 / A2 / A3 / A5 / A6 按默认。
- 本版做 #5 文件消息卡（5a / 5b 两批）：2 个 fresh 实现子代理 **`v1174a-impl`**（5a）与 **`v1174b-impl`**（5b）改代码 + 新套件；根会话审 diff / 重跑 / bump / build / 重启 / 全量；手测 `v1174-ui`（隔离 2351 实例 + 独立 headless Chrome，未写 live）；全量 `v1174-full`（第一次）、`v1174-full2`（手测修正后第二次）。本批文档 by 知理。

---

## 一、逐项做法与边界

### 1. 5a 数据：只有 agent 能指回原路径的附件落 `path`

- **类型**：`apps/server/src/core/types.ts` 的 `MessageBody.attachments` 与 `apps/web/src/lib/types.ts` 的 `Attachment` 增可选 `path?: string`（可选字段只增，JSON 落库，无 schema 变更）。
- **写入点只有两处**：agent `send_file`（`core/turn/tool-loop.ts`，写 `f.path`）与长回复兜底 file 卡（`core/turn.ts`，写 `w.path`）；值等于 `prepareSendFile` 的虚拟路径，`blob` / `name` / `mime` / `size` 保留不变。
- **用户上传与旧消息不带**：Composer / `/api/upload` 与旧消息保持无 `path`，**不按名字猜路径、不回填**；旧附件 `name` 长得像 `self/...` 也只当显示名（`accept-file-preview` #3/#4）。无 `path` 只走发送时 blob 快照预览。

### 2. 5a 服务端：只读 `GET /api/attachments/preview?message&index&chat`

- **路由**（`apps/server/src/api/routes/files.ts`，只读）：**先** `previewRateLimited(req.ip)` —— 与 `/api/files/preview` 共用同一个 30 次 / 10 秒窗口，超限 429 + `Retry-After: 10`；**再**验参，与既有预览同序。
- **校验与统一 404**：`getMessage(message)`、非空 `chat` 且 `msg.chat_id === chat`、`msg.deleted === 0`、`index` 严格十进制非负整数（`/^\d+$/` + 安全整数）、`attachments[index]` 是对象且有非空 `blob`；任一不满足统一 **404 `{error:'附件不存在'}`**（不泄露 hash 存在性；不支持裸 hash 查询）；缺 blob 文件也 404。`chat` 必填，前端 `api.attachmentPreview(message, index, chat?)` 传 `activeChatId`。
- **响应形状**：同 `FilePreviewResult`（`ok/path/name/kind/mime/bytes/text?/encoding?/truncated?/pages?/totalPages?/downloadUrl/note?`）。`path` 是来源标识 `attachment:<messageId>/<index>`（**不是**可给 `/api/files/*` 的虚拟路径），`downloadUrl` 指 `/api/blobs/<hash>`；`name` 只作显示，缺省回退落盘 blob basename。
- **`core/preview.ts` 共用判型**：抽 `previewTarget`，虚拟路径预览与附件 blob 预览共用；**类型只看落盘文件实际扩展名，不采信前端 `name` / `mime`**：PDF 抽文本（缓存 / 抽取照旧）、图片 ≤10MB → image、`TEXT_EXTS` → 前 64KiB 文本、`.html` / `.svg` / 无后缀 / 未知扩展名 → fail-closed `binary` + 只给下载（不 inline、不 `dangerouslySetInnerHTML`），zip / 其它 binary 给 note。新增导出 `previewAttachmentBlob({hash,path,name?})`：`resolveBlob(hash,'full') ?? resolveBlobAny(hash)` 找落盘；`statSync` 失败或非普通文件 → `null` → 404。
- **`trimIncompleteUtf8Tail`（共享边界修正）**：`readHeadText` **仅 truncated 时**丢掉 64KiB 末尾落在 UTF-8 多字节序列中间的字节，避免 `U+FFFD` 碎字（旧实现会把半个汉字解成替换符，实测末尾 `aa�`）；完整文件行为不变；GBK 截断沿用旧行为未改。共享 `previewFile` 的文本边界同样受益，`accept-preview` 29/29 仍绿。

### 3. 5a 设计洞与根会话拍板 D：`resolveBlobAny` + 旧 `/api/blobs` additive 兜底

- **洞**：`media/blobs.ts` 既有 `resolveBlob(hash,'full')` 的后缀白名单本来不含 `.html` / `.svg` / 无后缀 / 未知扩展名，但 `send_file` 能写出这些 blob（旧 `/api/blobs/:hash` 也 404 死链），PLAN #10 的「binary + 下载」会做成死链。根会话拍板 **D**，属 PLAN 原定之外的实现补记。
- **不动 `resolveBlob` 现有行为**；新增导出 `resolveBlobAny(hash)`（仅 full 兜底）：blobs / avatars 的分片 + 平铺目录 `readdir` 精确匹配 `safe` 或 `safe+'.'`，`safe` 仍 `replace(/[^a-zA-Z0-9._-]/g,'')`；未知 / 无后缀 mime = `application/octet-stream`；`.html` / `.svg` 不进 MIME 表。
- **新端点**找落盘用 `resolveBlob ?? resolveBlobAny`。
- **旧 `/api/blobs/:hash`**：对原本能解析的类型**逐字节 / 逐 header 完全不变**（含 `Cache-Control: immutable`）；仅当 `size !== 'thumb'` 且 `resolveBlob` 为 null 时 additive 兜底 → 200 `application/octet-stream` + `X-Content-Type-Options: nosniff` + `Content-Disposition: attachment; filename="<safe>"`（不 inline、不设 immutable、**无 `Cache-Control`**）；`size=thumb` 不进兜底仍 404；都找不到仍原样 404 `{error:'blob 不存在'}`。`.html` / `.svg` 只下载、不可 inline。

### 4. 5a 前端：右栏四态、两源共用 `PreviewBody`、点击进右栏、A7

- **`lib/rail.ts`**：`RailContent` 冻结四型 `memory` / `preview(path, agent?)` / `blob-preview(messageId, index, name?)` / `null`（**无 fallback 字段**）；`railTitle` 覆盖三类（blob 用 `name`，缺省「文件」），`railWidth` / `railLevel` 覆盖。
- **`lib/store.ts`**：保留 `openPreview(path, agent?)`（无 fallback 参数），新增 `openBlobPreview(messageId, index, name?)`；`preview` 兼容字段只派生自 `railContent.kind === 'preview'`（其余 null），并随 `openRail` / `backToNav` / `setRailTab` / `setRailOpen(false)` / `setFilesOpen` / `focusFiles` / `closePreview` 同步清 / 派生，不残留旧 path。
- **两源共用**：`SideRail` 把 `railContent` 原样传 `PreviewBody source={...}`；`loadPreview` 两源各只调 `api.filePreview` / `api.attachmentPreview`（带 `activeChatId`）；`PreviewView` 两源共用文本 Markdown / 图片 / PDF / binary / 下载脚渲染，不重复分支。**path 源成功时顶部标「原文件（可能已更新）」**，blob 源不标。
- **A7 失效直提示**：path 源 error code `not_found` / `is_dir` / `path_outside` / `invalid_path`（HTTP 400 / 404 + `body.code`）→ 右栏**只显示「原文件已删除」**（gone 分支连下载脚都不渲染；state 换源 / 换 chat 以 key 隔离，晚归丢弃）；**不降级调 `/api/attachments/preview`、不展示发送时快照**。429 / 401 / 403 / 成员校验 / `encoding_unknown` / `binary` / `pdf_*` 等照常显示原错误；blob 源永不 gone。
- **手测修正 B-1**：首轮发现「同 path 预览已打开时直接再点同一张文件卡，右栏不重读盘」（改写后仍显示旧内容、删除后仍显示旧内容 / 下载脚；根因 `PreviewBody` effect 只依赖 `key` 字符串）。根会话修：effect 依赖 `[key]` → **`[key, source, activeChatId]`**（`openPreview()` 每次写入新的 `railContent` 对象引用 → 同 path 再点重新读盘；仍按 key 丢弃晚归）；`accept-file-preview` #14 加回归断言。
- **点击**：`MessageBubble.tsx` 非图片附件卡从 `<a href="/api/blobs/..." target="_blank">` 改 **`<button type="button">`**；新导出纯函数 `attachmentOpenTarget(path, msg, index, name?)`：严格 `/^(self|shared|extra)\//` 才算合法 path → `{kind:'preview', path, agent?}`（**仅 `self/` 带 `msg.senderId`**；shared / extra 不带 agent）；无 path / 不合法前缀 → `{kind:'blob-preview', messageId, index, name?}` → `openBlobPreview`。**图片附件灯箱未改**；文件卡不再 `target="_blank"`（右栏下载脚仍是既有 `<a>` 写法，未改）。
- **`lib/api.ts`** 新增 `attachmentPreview(message, index, chat?)`。

### 5. 5b 共用 `FileActionMenu` 与聊天窗口文件卡右键菜单

- **新组件**：`apps/web/src/components/FileActionMenu.tsx`（约 302 行）导出 `FileActionId`（`preview|open|reveal|copy-path|inject|delete|download`）、`fileActionItems(spec)`（唯一纯动作表：`surface: 'files'|'attachment'`、`isLocal`、`path`、`entryKind`、`allowDelete`）、`runFileAction(id, ctx)`（共用执行器，可注入 deps；默认接 api/store，错误走 `onError` 不静默）、`useFileActionsLocal()`（module 级缓存一次 `/api/health` local 探测；失败按 false）与薄壳 `FileActionMenu`（渲染共用 `ContextMenu`）。
- **动作表**：有合法 path 的聊天附件卡 = `预览` / `打开（系统默认软件）` / `打开文件位置` / `复制路径` / `塞进输入框`，**永不出现删除**（即使调用方误传 `allowDelete`）；**FilesPanel** 仍含 `删除（进回收站）`（仅 `root !== 'extra'`，`destructive:true`，目录无「预览」）；**blob-only** 附件只有 `预览` / `下载`（无任何 disabled 伪造项；下载 `startDownload` 用同源 `<a download>` → `/api/blobs/<hash>`，不带 `download=1`）。
- **FilesPanel 删除保留**：`confirm` 文案逐字 `删除「${entry.name}」？会移进回收站。`；成功 `api.fileDelete` 后若 `railContent.kind === 'preview' && rc.path === path` 调 `closePreview()` 并 `load()` 刷新；取消不删；行内 mini 按钮未动；旧 `copyPath` / `removeEntry` 移进共用执行器。FilesPanel 改用共用组件。
- **权限**：仅 `self/` 才传 agent（`runFileAction` 出口只对 `self/` 传 `ctx.agent`，shared / extra 即使 ctx 带 agent 也剥成 `undefined`）；附件 `delete` 是 no-op（动作表与执行器两层）。
- **`!isLocal`**：打开 / 打开文件位置 `disabled` + `hint/title = '只在跑 PodChat 那台电脑上有效'`，执行器也直接 no-op；其它项可用；FilesPanel 同款；blob-only 菜单不受影响。
- **聊天窗口三入口**（`MessageBubble` 的 `Attachments`）：右键（`shiftKey` 透传原生）、触屏 500ms 长按（移动 >8px 取消）、键盘 `Shift+F10` / `ContextMenu`；全部 `preventDefault + stopPropagation` 防叠气泡菜单；局部 `menu / err / isLocal`；图片附件分支一行未改；`MessageBubble.module.css` 加 `.attachError`（`role="alert"` 错误提示）。

### 6. 验收与测试配套

- 新增 `scripts/accept-file-preview.mjs` **18 项**（5a #1~#16 / 5b #17/#18），已登记 `scripts/lib/suites.mjs`（`tsx: true`）；隔离 service / 假 provider / 真 sqlite / esbuild 前端 bundle + SSR + 纯函数 + store 真 action + stub 执行器，不碰 live 库。先红 → 绿：5a **1/16 → 16/16**；5b **16/18 → 18/18**；B-1 修复后 #14 加回归断言，复跑 **18/18**。
- 既有断言只改指向 / 快照、不降项数：`accept-file-manager` 2 条字符串搬家断言改指 `FileActionMenu.tsx`（判据 / 项数不变，32 项）；`scripts/fixtures/routes-snapshot.json` total 147→148 + files 域插入 `GET /api/attachments/preview`（`accept-route-split` 44/44）；`docs/reference/CONFIG.md` 因 `types.ts` 行号 +4 重生成（仅行号，`accept-config-doc` 10/10）。

---

## 二、验收与实测

- **基线**：发版前 **159 套 / 4975 项**全绿（v1.17.3）。
- **批 5a（`v1174a-impl`）**：`accept-file-preview` 先红 **1/16** → 绿 **16/16**；`npm run typecheck` 0 错；相关回归 `accept-files` 70/70、`accept-rail` 61/61、`accept-menu` 58/58、`accept-attachments` 32/32、`accept-inline-sticker` 47/47、`accept-v1131-fixes` 16/16、`accept-preview` 29/29、`accept-config-doc` 10/10（先 9/10，`CONFIG.md` 重生成后绿）、`accept-route-split` 44/44（先 41/44，`routes-snapshot.json` 更新后绿）等。
- **批 5b（`v1174b-impl`）**：`accept-file-preview` 先红 **16/18**（只缺 #17/#18）→ 绿 **18/18**；`npm run typecheck` 0 错；`accept-file-manager` 32/32（先 30/32，2 条字符串搬家断言改指 `FileActionMenu.tsx` 后绿）；关键回归 `accept-files` 70/70、`accept-rail` 61/61、`accept-menu` 58/58、`accept-attachments` 32/32、`accept-inline-sticker` 47/47、`accept-v1131-fixes` 16/16、`accept-preview` 29/29、`accept-continue` 30/30、`accept-truncation` 30/30、`accept-ui-layout` 69/69、`accept-message-ux` 12/12、`accept-message-time` 18/18、`accept-proxy` 30/30 等均绿。
- **全量两次**：首次 **160 套 / 4993 项全绿**，450.9s（`tmp/accept-v1174-full.log`；发版前基线 159 套 / 4975 项 + 新增 1 套 18 项）；手测修正后再次全量复验 **160 套 / 4993 项全绿**，461.1s（`tmp/accept-v1174-full2.log`；16:36:32→16:44:13，exit 0，无失败无复跑，详见 `tmp/v1174-full2-report.md`）。
- **服务**：版本三处 `apps/server/src/version.ts` / `package.json` / `package-lock.json` 顶层两处 = **1.17.4**；已 build 并重启 dist（修手测 bug 后再次 build + 重启），`/api/health` = `version 1.17.4 / schema 15`，pid **91496**，vault 已解锁。
- **手测（`v1174-ui`，隔离 2351 实例 + 独立 headless Chrome；未写 live）**：首轮发现真 bug **B-1**（同 path 预览已打开时直接再点同一张文件卡，右栏不重读盘）；根会话修复 `PreviewBody` effect 依赖为 `[key, source, activeChatId]`、`accept-file-preview` #14 加回归断言、typecheck 0、套件 18/18、再次 build + 重启 live。**修后 UI 复测 8/8 核心场景 PASS、23/23 步骤断言 PASS**（主流程 14/14、`!isLocal` 5/5、FilesPanel 删除 + extra 4/4），Console 0 JS exception、仅 3 条预期 404（均为 `/api/files/preview` 404）。截图 / 证据：`tmp/ui-v1174-*.png`（24 张终版）、`tmp/ui-v1174-report.md`、`tmp/ui-v1174-evidence-*.json`；修前 `tmp/ui-v1174-prefix-*`。
- **手测 8 个场景**：① 有 path 文件卡点击 → 右栏预览 + 顶部「原文件（可能已更新）」+ 下载脚 `/api/files/raw?...&download=1`、无新标签；② 改写后直接再点同一张已打开同 path 的卡 → 新内容（`GET /api/files/preview` 200）；③ 删除后直接再点 → 右栏只「原文件已删除」，无旧内容 / 下载脚，Network 只有 `/api/files/preview` 404、无 `/api/attachments/preview`；④ 无 path 用户上传 / 旧 agent 附件 → blob 预览（无「原文件」标识，下载 `/api/blobs/<hash>`）；⑤ 有 path 聊天文件卡右键 → 恰 1 个「附件操作」5 项菜单、无删除（「塞进输入框」「预览」实际点击成功、无叠加消息菜单）；⑥ blob-only 右键仅 预览 / 下载（下载落盘内容一致）；⑦ `!isLocal`（CDP 加 `X-Forwarded-For` 使 `/api/health` `local:false`）→ 打开 / 打开位置 disabled + title「只在跑 PodChat 那台电脑上有效」，其它可用；FilesPanel 同款；⑧ FilesPanel 删除 confirm 文案 `删除「delete-me.md」？会移进回收站。` → 删除成功、回收站落盘、extra 无删除。
- **手测残余未测（不写成绿）**：图片 / PDF / binary 的 path 预览；图片附件 blob 预览（图片走灯箱，不是文件卡）；shared / extra 的 path 聊天卡；「复制路径」「打开」「打开文件位置」的实际点击（只验菜单状态与禁用）；触摸长按与键盘菜单（源码结构 + 纯函数，未真机 / 真实按键）；真实局域网（用 XFF 模拟 `!isLocal`）；「预览同时开着再从 FilesPanel 删除」同时态（桌面单栏 UI 不可达；unit 级真 store 验了）；回收站 UI（产品无此页，按隔离 `.trash` 验）。其它 5a / 5b 未单独验：OS ACL 层「不可读」未单独造场景；`accept-file-preview` 的 429 / 401 / 403 classify 走 stub；旧 `/api/blobs` additive 兜底无 `Cache-Control` 头；`isLocal` 是模块级缓存（失败后本页不再探测，正常 `/api/health` 不会失败）。
- **实现批边界**：两个实现子代理批内均未 build / 未重启 / 未跑全量 / 未写 live 库 / 未做浏览器手测（按施工单禁令）；全量终验、dist 重启、`/api/health` 与手测由根会话做。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接开；零新增 npm 依赖。
- **附件字段只增可选 `path`**：只有新产生的 agent `send_file` / 长回复兜底附件带 `path`；用户上传、`/api/upload`、旧消息没有也不回填；消费方须按可选字段处理。
- **新增只读 `GET /api/attachments/preview`**：既有路由与响应形状不变；`chat` 必填；429 与 `/api/files/preview` 共享同一个 30 次 / 10 秒窗口（失败请求也计入）。
- **旧 `/api/blobs/:hash` 仅 additive 兜底**：原本能解析的类型逐字节 / 逐 header 不变；仅 full 且原 `resolveBlob` 为 null 的 `.html` / `.svg` / 无后缀 / 未知扩展名 blob 改为 200 安全下载（octet-stream + nosniff + attachment，不 inline、不设 immutable、无 `Cache-Control`）；`size=thumb` 仍 404。
- **文本预览边界**：64KiB 截断时仅对 UTF-8 末尾不完整多字节序列剪尾，避免 `U+FFFD`；完整文件与 GBK 截断行为不变。
- **前端**：文件卡从 `<a>` 变 `<button>`，点击进右栏、不再新标签；图片附件灯箱未改。有 path 附件点开看原路径当前文件并标「原文件（可能已更新）」，原路径失效只显示「原文件已删除」、不降级快照；blob 快照预览无该标识。文件卡新增右键 / 长按 / 键盘菜单（有 path 五项无删除；blob-only 两项预览 / 下载）；`!isLocal` 时打开 / 打开位置禁用并给 title；FilesPanel 原有删除（进回收站）保留。
- **遗留清理点**：`FilesPanel.module.css` 的旧 `.menuOverlay` / `.menu` / `.menuItem` 现无引用但未删；`attachmentOpenTarget` 与 `FileActionMenu.isAttachmentActionPath` 同规则两处（5a 函数未改）；`isLocal` 模块级缓存见 `docs/KNOWN-ISSUES.md` 二·二十八。
- **发布**：**已打包签名并发布** —— GitHub release `v1.17.4`（只挂 zip；发布目录 `backups\release\v1.17.4\`，zip **80,043,028 B（76.3 MB）/ 3311 文件**，sha256 `e239d0cf5b9551372209255659a373932fb329377b34b08c22dad885c2bed020`，签名 + 哈希校验通过，便携包验收 33/33）。v1.17.2 / v1.17.3 未单独打包、已含在本包；`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0~v1.17.4 合并待六月点头。
