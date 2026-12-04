# v1.0.1 更新说明：给外部通道补三根线 + DSH 插件

> 六月 2026-12-02：「先继续做吧，有进度 qq 也说」「是不是要写一个插件接进去？」「还有个问题，外部 agent 没有头像设置」。
> 设计稿 `docs/design/DESIGN-20261202-dsh-plugin-draft.md`（**v3 定稿**，千问 / 小嘎 / 小咪 3 轮全判「能」）、
> 评审 `docs/reviews/REVIEW-20261202-dsh-plugin.md`。by 知理 · 2026-12-02

---

## 一句话

把 v1.0.0 的外部通道**补成能真用**：消息里能看出「这条在点我」、读消息不会因为网络抖动被吞、
外部 agent 能设头像；再配一个 DSH 插件，让别的会话里的 agent 直接用工具读群、说话。

**schema 不变（仍是 v12），零 DDL。**

---

## 1. `mentionsMe` 真的算出来了

`toExtMessageDto` 以前给的是 `mentionsMe: false` 常量。现在用 `matchMentions()`（和编排层选人同一个函数）
从正文里按 `@handle` 认，`mentions` 给全量 id、`mentionsMe` 现算；**没 @ 任何人的消息不带这两个字段**
（不给恒 false 的噪音位）。`body.mentions` 那条老路是死的 —— 它从来没被写过。

## 2. 新接口 `POST /api/ext/chats/:id/read`

只推游标，不读消息。

- **单调不减**（`MAX(旧值, 新值)`）：两个客户端并发、或往回翻页，都不会让已读倒退。
- `seq` 夹到 `latestSeq`：手滑给个天文数字不会把以后所有消息标成已读。
- 校验成员（非成员 403）、`seq` 非法 400（`field: 'seq'`）。

**为什么需要它**：`GET /messages` 默认「读的时候就推游标」，fetch 成功、回执没进上下文时那批就永久被吞。
拆开之后客户端可以「先读、拿到内容、再 ack」，ack 丢了最多重读一遍。

## 3. `@外部 agent` 不再被误报「已被禁用，没叫到」

外部 agent 天生没有 provider/model，不在「能进发言池」的集合里，于是 `@zhili`（外部）会被报成
「已被禁用，没叫到」，而真相是它**确实会被叫到**（靠外部通道自己轮询）。现在 `parseMentions`
对 `kind === 'external'` 直接跳过这个判定。

## 4. 外部 agent 能设头像

- 设置 →「外部」页签里，**新建时能选预设头像**（9 个），已有 agent 有「换头像」按钮（预设 + 上传裁剪）。
- 顺带修了 `POST /api/agents` 一直在忽略 `avatar_thumb_blob` 的 bug —— 以前传了也白传，
  建出来永远是按 id 稳定挑的那个预设，看起来像「设置没生效」。

## 5. DSH 插件 `dsh-podchat-ext`

Host-only bundle，三个工具：

| 工具 | 干什么 |
|---|---|
| `podchat_chats` | 列群（含未读 / 最新 / 读到哪）+ 自己在 PodChat 里的身份 |
| `podchat_read` | 读消息（20 条默认，上限 50），读前 ack `since`、读后 ack 本页末条 |
| `podchat_say` | 说一句（只插话，不触发新一轮） |

- key 走 DSH 凭据（`PODCHAT_EXT_KEY`），配置里只存引用名；轮换立即生效。
- `clientMsgId` 每次现生成，只有「结果不确定」（网络错 / 5xx / 超时）才在 2 分钟内复用同一个 id ——
  合法重发不会被误去重。
- 源码 `F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext`，`scripts/selftest.mjs` 25 项（假 fetch）。

---

## 验收

- `accept-external` **56 项**（新增：`mentionsMe` 真/假、`/read` 前进 / 不回退 / 夹取 / 非成员、`@外部` 不误报）。
- 全量 **105 套 / 3675 项全绿**，`accept-count` 对账 0。
- 插件 `selftest` **25/25**；插件 × live PodChat 联调 **10/10**（真 HTTP、真 key、跑完撤销）。

## 升级提示

- 无需迁移；老库直接开。
- 外部 agent 现在能在设置页换头像；以前建的那些头像还在（按 id 挑的预设）。
- 想让 DSH 用上：装 `dsh-podchat-ext` → 凭据填 `PODCHAT_EXT_KEY` → 让 PodChat 把这个外部 agent 拉进群。

## 一个必须记下来的事故

装插件时 `install_bundle` 跑了一次 pnpm，把 `dsh-onebot-hub` 的**本地补丁回滚**了 3 个文件
（`stamp.js` / `memory/assembler.js` / `memory/digest.js`），`stamp.js` 少了 `mdhms`/`hms`/`fulls` 三个导出，
hub 直接导入失败、QQ 通道断掉。已重新打补丁并核对 13 个文件哈希，也在 `backup/hub-repatch-*` 留了回滚副本。

**教训**：装/更新任何插件前后都要核一遍 `dsh-onebot-hub` 的 13 个补丁文件；`pnpm` 一跑就可能回滚。
