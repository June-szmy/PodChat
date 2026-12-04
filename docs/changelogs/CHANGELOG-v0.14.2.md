# v0.14.2 —— 桌面端信息密度 + 头像链路

> by 知理 · 生成于 2026-11-21 23:44
> 无 schema 变更（仍是 v10）；设计版本 `v0.14.1` → **`v0.14.2`**。

这一轮不是新能力，是六月在网页端用出来的**四个「看着像小毛病、其实是断链」**的问题：

1. 会话列表和档案卡不能拖宽，档案卡 240px 栏里正文不到 180px；
2. 记忆抽屉的按钮括号太啰嗦；
3. 「设置 → 我」换头像，提示「头像已换」但哪儿都不变；
4. L3 字数上限想改（这轮**没做**，见文末）。

---

## 1. 布局：两条拖拽 + 两张浮层

| 元素 | 之前 | 现在 |
|---|---|---|
| 会话列表 | 写死 268px | 可拖 200~360，双击复位，存 localStorage |
| 右栏（成员） | 写死 240px | 可拖 240~360 |
| 档案卡 | 行内展开在 240px 里，人设 160 字截断 | **居中浮层 520px**，人设全文 |
| 记忆抽屉 | 写死 340px 塞在 240px 右栏里 | **右侧浮层 460px**（手机 100vw） |

顺带补了一个洞：窗口 **720~1080** 时右栏被隐藏，而成员按钮只在 <720 出现 ——
中间这段既看不到名单、也没有入口。现在 `onOpenMembers` 在 <1080 就传。

### 为什么抽屉原来是坏的（值得记）

`MemoryDrawer.module.css` 的 `.wrap` 是 `width: 340px`，而它渲染在 `RightPanel` 的
`aside`（`--right-w: 240px`）里。`aside` 的 `overflow-y: auto` 会让 `overflow-x` 计算成
`auto` —— 打开抽屉就是**横向滚动一个 340px 的面板**，关闭按钮在右边外面，要横滚才看得到。
改成 `position: fixed` 的右侧浮层后，这个问题从结构上消失。

### 「私聊自动弹卡」做成设置项

- 存服务端 `settings` 的 `ui.prefs`（`apps/server/src/core/prefs.ts`），默认 `false`；
- `GET/PUT /api/prefs`，`bootstrap` 里也带一份；
- 设置 →「会话」顶部开关。为什么不存 localStorage：家里电脑 + 手机局域网是两台设备，
  偏好只存本地会各说各话。

## 2. 档案卡加「打开工作区」

档案卡里两个按钮：`记忆抽屉`（原来带括号，现在只留这四个字）、`打开工作区`。

- `POST /api/agents/:id/open-workspace`，服务端按 `agent.id` 拼 `data/files/agents/<id>/`，
  前端没有路径参数可传；
- **只在回环访问时执行**（`req.ip` 为 127.0.0.1 / ::1）。局域网手机点了会 403 并说明原因 ——
  否则窗口会开在跑服务那台电脑上，用户看不到还以为坏了；
- 用 `spawn(..., { stdio: 'ignore', detached: true })`：沙箱里 pipe stdio 会 EPERM，
  这里也不需要子进程输出。

## 3. 头像：两层问题，一层是真 bug

### 3.1 前端：用户头像根本没有显示入口

`Avatar` 只接 `agent/chat` 的 `avatar_thumb_blob`；设置页「我」是
`<Avatar isUser name={name}>`，聊天气泡也是。所以**就算库里写成功，界面上也永远是首字色块**。
这一轮：

- `Avatar` 加 `blob` 入参；`ProfileTab` 预览、`MessageBubble` 自己的气泡都传 `me.avatar`；
- 上传成功后 `refreshStore()` 把 `me` 刷掉，气泡立刻变；
- 会话自定义头像**优先于** agent 头像（DM 里用户换的头像以前永远不显示）。

### 3.2 后端：查了半天，其实是好的

现场证据：`data/avatars` 里有两张 1024×1536 的原图（22:27:38 / 22:27:52）和对应
`data/blobs` 的两张 webp 缩略图；但 22:33 读 `/api/user-profile` 时 `avatarThumbBlob` 还是 null。

用 tmp 独立实例（`DATA_DIR=tmp/avatar-repro`）复现：同一张图上传 → 立刻 GET → **写进去了**；
重启实例再 GET → **还在**。所以路由和 settings 写入没问题。

后来 23:10 再读 live，`avatarBlob` 已经是 `6fd602…`、`avatarThumbBlob` 是 `b7ec17…`
（就是 22:27:52 那张的缩略图）—— 说明六月后来又传了一次，这次落库了。
**22:27 那两次为什么没落，没复现出来**；当时的 `podchat.err.log` 是空的，不像是 500。
不在这一轮深挖，但结论要记清：**「头像已换」≠「头像会显示」**，这次两层都补上了。

### 3.3 上传时可裁剪（`AvatarPicker`）

- 1:1 方形裁剪，拖动 + 滑块缩放，预览框就是最终头像；
- 确认后出两张：`full` 最长边 **512**、`thumb` **200×200**（都 webp，jpeg 兜底）；
- **GIF 跳过裁剪**：canvas 只会画第一帧，裁一次动图就变静图。原图直接传，缩略图取第一帧；
- HEIC / BMP / AVIF 这类浏览器解不开的，直接提示「先转成 png / jpg / webp」，
  不再让请求走到服务端才 415（服务端只认 png/jpeg/webp/gif 的文件头）；
- 三处共用：设置 → 我 / Agent / 会话（群或 DM）；
- 三处都加了「移除头像」，回到首字色块 / 预设。

> 为什么不用 cropper 库：项目零依赖（DESIGN §2.5），而「正方形裁剪 + 拖动 + 缩放」
> 就是 canvas 一次 `drawImage`。引一个库省不了多少代码，还多一棵依赖树。

## 4. 没做的（留给下一期）

- **L3 上限 800 / 2500 / 1500**：讨论到一半，这轮按「一两期」先收在 UI。
  改法见 `todo/TODO.md`（一个常量 + 两处绕过上限的校验 + 两套验收 + 文档）。
- **跨 agent 工作区**：现在读不到（self 按 agentId 映射，路径只认 self/shared，FTS 也按
  agent_id 过滤）。交换意见现有两条路：群聊文件卡片 + `read_attachment`、`shared/` 公共区。
  真要做「工作区互通」，方案在 `todo/TODO.md`（推荐显式发布区或群共享草稿，不推荐全量 peers 只读）。
- 桌面应用壳：还没开始。

## 5. 验证

- `npm run typecheck` 通过（server + web）；
- `npm run build` 通过；2333 已重启到新 dist，`/api/health` 的 `schema.design` = `v0.14.2`；
- 冒烟：`/api/bootstrap` 带 `prefs`；`PUT /api/prefs` 可写可读；不存在的 agent 调
  `open-workspace` 回 404；
- 头像后端在 tmp 实例上验证「上传 → GET → 重启 → GET」全程保持；
- **全量验收 42/42 套、1267 项通过**（`tmp/accept-v0142-final.log`）。

## 6. 顺手修的一个环境坑：14605 被腾讯 QQ 占了

第一次全量跑时 `accept-interactions` 整套红在 `ECONNREFUSED 127.0.0.1:14605`。
看着像服务没起来，实际是：

1. 腾讯 QQ（`QQPCExternal.exe`）在 `0.0.0.0:14605` 有一个 **Bound**（只 bind 不 listen）的套接字；
2. `listen(127.0.0.1:14605)` 因此报 **EACCES**；
3. 服务端 `findFreePort` 把它当「被占」，自动顺延到 14606；
4. 脚本还死等 14605 → 连接被拒。

修法：脚本启动前用 `listen(port, '127.0.0.1')` 探一个真的能 bind 的端口（`pickPort`），
不再写死。这不是产品 bug，但会让「全绿」变红，所以记一笔。

★ 教训：**「端口被占」不一定是 EADDRINUSE**；Windows 上第三方应用的 Bound 套接字
会让指定地址的 bind 报 EACCES，而 `netstat` 的 LISTENING 里根本看不到它。
（`Get-NetTCPConnection -LocalPort` 能看到 `State: Bound`。）
