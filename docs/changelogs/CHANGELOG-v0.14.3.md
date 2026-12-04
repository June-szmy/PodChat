# v0.14.3 —— 保存资料清头像 / 归档文件夹 / 夜间主题

> by 知理 · 生成于 2026-11-22 13:05
> 无 schema 变更（仍是 v10）；设计版本 `v0.14.2` → **`v0.14.3`**。

v0.14.2 之后六月在网页端口述的三件事。前两条是**真 bug**，第三条是补功能。

---

## 1. 设置 → 我：点保存，头像没了

**现象**：上传头像后预览会变（v0.14.2 修的），但点左下角「保存」→ 头像又变回首字色块。

**根因**（不是前端）：`PUT /api/user-profile` 把四个字段都传给 `writeUserProfile`：

```ts
writeUserProfile({ name: b.name, bio: b.bio, avatarBlob: b.avatarBlob, avatarThumbBlob: b.avatarThumbBlob })
```

保存名字时请求体里没有 `avatarBlob`，于是传进去的是 **undefined**；而
`const next = { ...cur, ...patch }` 里 undefined **覆盖**了 cur 的头像 →
`avatarBlob: next.avatarBlob ?? null` 把它写成 null。所以「保存资料」= 顺手清空头像。

**修法**：
- `core/user.ts` 先剔掉 patch 里的 undefined 再合并；
- 路由也改成只传真正带了的字段（两道）；
- 明确口径：**undefined = 这次没动这个字段，null = 明确清空**。「移除头像」走的 null 不能误伤。

**断言**（进 `accept-user-profile`）：
- 上传头像 → PUT 名字/自我介绍 → GET 头像仍在（这一条以前**根本没有**，所以 bug 活着）；
- 显式传 null → 头像真的被清空（撤销路径没坏）。
- 套件 50 → 55 项。

> 又一次「说做了什么 ≠ 真的做了什么」：v0.14.2 只测了「传头像后名字没被冲掉」，
> 没测反方向「保存名字后头像没被冲掉」。

## 2. 左栏「归档文件夹」点了没反应

`ChatList.tsx` 里那个按钮**没有 onClick** —— 从 v0.6 起就是个摆设。

现在：
- 点开是一个浮层，拉 `GET /api/chats?archived=1`，列出归档会话（头像 / 名字 / 私聊群聊 / 人数 / 日期）；
- 每条能「恢复」（`PUT /api/chats/:id { archived: 0 }`），恢复后回到左栏；
- 归档入口补在 设置 → 会话 → 每个会话的「归档」按钮（`archived: 1`，不删消息）；
- 接口面进了 `accept-user-profile` 的 ⑨ 段：归档 → 不在在用列表 → 恢复。

## 3. 夜间模式的灰色主题

以前 `theme.css` 里有一个 `[data-theme='dark']`，但**没有任何代码去设它** —— 等于摆设。
而且那套颜色是 `#1a1a1a / #262626`，偏黑。

现在：
- 调色板整档抬成**深灰**：`--bg-side:#2a2a2d`、`--bg-main:#343438`、`--line:#4a4a50`，
  文字 `#ececee`；气泡 `#1d4a63` / `#3d3d42`。
- 设置 → 会话 →「外观」三选一：**浅色 / 夜间（深灰）/ 跟随系统**。
- 存 `settings.ui.prefs.theme`（和「私聊自动弹卡」同一个键），换设备一致；
  `main.tsx` 在 render 之前先用 localStorage 缓存把 `data-theme` 挂上，避免白屏闪一下；
  「跟随系统」会监听 `prefers-color-scheme` 的变化。
- `color-scheme` 同步设置，浏览器原生滚动条 / select 也会跟着变。

## 4. 验证

- `npm run typecheck` 通过；`npm run build` 通过；2333 重启到新 dist，`/api/health` 的
  `schema.design` = `v0.14.3`；
- `accept-user-profile` **55/55**（含新加的 5 项）；
- 偏好接口冒烟：`theme` 写 dark / light 可读回，非法值回落 light；
- **全量验收 42/42 套、1272 项通过**（`tmp/accept-v0143.log`）；
- `accept-count --write` 已把各文档的「42 套 / 1272 项」对齐；
- **live 上实测过这条路径**：事故现场资料卡已被清成空（头像 null、名字「六月」），
  但 12:25 / 12:27 两次上传的原图+缩略图都还在 `data/avatars` 与 `data/blobs`。
  用最后一版（12:27:48）的 hash 把 `avatarBlob/avatarThumbBlob` 写回去，
  再走一次「只传 name/bio 的 PUT」→ 头像**保持**，缩略图 `/api/blobs/...?size=thumb` 200。

## 5. 仍然没做的

L3 上限 800 / 2500 / 1500、跨 agent 工作区：见 `todo/TODO.md`。

## 6. 过程备注（一次自己造成的返工）

改 `DESIGN_VERSION` 时图省事，用 PowerShell `Get-Content -Raw` 读了
`apps/server/src/db/index.ts` 再 `Set-Content` 写回。PS 5.1 按 ANSI（GBK）解码 UTF-8，
整个文件的中文变乱码，模板字符串里的 `$` 也被吃掉，`tsc` 直接报一串错。

恢复方式：从 `backups/podchat-20261121-181847.zip` 取回 v0.13.3 的 `db/index.ts`（注释完整）
作底，补上 v0.13.4 的 `migrateTurnOutcome`、v0.14 的 `migrateVisibleProductOutcome` 与 v10 schema；
字符串按编译产物里的原文对齐。**42 套全绿**说明迁移行为对得上。

教训：**改单个常量别用 PowerShell 读整个文件**——用 edit 工具，或者 `-Encoding utf8` 显式指定。
