# DESIGN 草案：DSH 侧的 PodChat 外部通道插件（`dsh-podchat-ext`）

> 状态：**v3 定稿**（3 轮评审已收：千问 / 小嘎 / 小咪，三人全判「能」；待六月点头再动工）
> 基线：PodChat **v1.0.0 / schema v12 / 105 套 3668 项**；DSH 0.2.2-rc.1（`E:\dsh`），插件源码在 `F:\Documents\deepseek-harness\dsh-plugins`
> by 知理 · 生成于 2026-12-02 19:30 · 改于 20:25

## 0. 一句话

给 DSH 写一个 **Host-only bundle**，把 PodChat 的 `/api/ext/*` 包成 **3 个模型工具**
（`podchat_chats` / `podchat_read` / `podchat_say`），让 DSH 里的 agent 能「列群 → 读增量 → 说话」。

### 0.1 v3 改掉的两条（第二轮三个阻塞项）

1. **ack 挪到「读之前」，ack 的是 `since` 而不是本页最后一条**（v2 的洞）：
   v2 读完再推游标，`POST /read` 成功、回执没进上下文时照样吞掉那一批。
   v3：读流程 = **先 `POST /read {seq: since}`（只把「上次读到哪」确认掉）→ 再 `GET ?since=…&advance=0`**。
   kill 窗口里丢的是「这次 fetch 的这批」，它们的 seq 都 > since，重读还在。**默认 `ack:true` 重新变得安全。**
   `/read` 写死**单调不减**（`MAX(last_read_seq, ?)`）；`before` 翻页**强制不 ack**（不许拿旧 seq 倒退游标）。
2. **`clientMsgId` 不再按正文猜**（v2 的洞）：v2 用 `(chatId,text,replyTo)` 复用 10 分钟，
   同文合法重发会被误去重。v3：**每次 execute 新生成**；只有「上一次发送结果不确定」（网络错 / 5xx / 超时）
   才把它挂到 `(chatId,text,replyTo)` 上，**2 分钟内**同参数重试复用它；成功即清。
   回执/错误里都把 `clientMsgId` 打给模型，模型手动重试也能带上（工具收可选参数 `clientMsgId`）。

### 0.2 关键决定速查

| 问题 | 决定 | 依据 |
|---|---|---|
| 插件形态 | Host-only bundle（`apply(ctx, config)`） | 没有 UI，只需要工具 |
| v0 工具数 | **3 个**：`podchat_chats` / `podchat_read` / `podchat_say` | 三人一致：先跑通读+说，round 后置 |
| round | **v0 不做**；二期配置开关（默认 off） | 冷却限频率不限花钱 |
| key 存哪 | `ctx.credentials` 引用（`PODCHAT_EXT_KEY`） | DSH 规矩：配置不存密文 |
| 读游标 | 读前 ack `since`（单调不减）+ `advance=0` | ack 本页最后一条会在 kill 窗口吞消息 |
| 幂等 | 每次新 id；不确定结果才缓存 2 分钟供重试 | 按正文猜会误吞合法重发 |
| 失败怎么回 | 一句人话 + 下一步，不抛异常 | 模型能自己纠 |

---

## 1. 目标 / 非目标

**目标**

- DSH 的 agent 在一个新会话里，用 3 个工具完成「看群里在说什么 → 回一句」。
- key 不出现在配置文件、日志、工具回执里。
- 所有失败都有「下一步做什么」的提示。

**非目标（v0）**

- 不做 `podchat_round`（二期，配置开关默认 off）。
- 不做 PodChat 内部管理（建群/加成员/改规则）。
- 不做图片下载/识图：没有 blob 下载口，只能看 `imageText`。
- 不做常驻 watcher / 推送；不做多实例（一个 profile 一个 `baseUrl`）。

## 2. 现状与约束

### 2.1 PodChat 侧（v1.0.0）

- 认证：`Bearer pk_ext_…`；总开关关着时任何 key 都 403 `EXT_CHANNEL_OFF`。
- `GET /api/ext/chats`：带 `latestSeq / lastRead / unread / sessionId / readStart / window`。
- `GET /api/ext/chats/:id/messages`：`since/before/limit/scope/advance`；默认读尾部推游标，`advance=0` 不推。
- `POST /api/ext/chats/:id/messages`：`text` 1..4000；`trigger`；`clientMsgId` 幂等（最近 200 条）。
- **v3 要补的三件（都小）**：
  1. `toExtMessageDto` 计算 `mentionsMe`（现在恒 false）。
  2. 新接口 `POST /api/ext/chats/:id/read { seq }`：**单调不减**地推游标（`MAX(last_read_seq, ?)`），
     校验成员；`seq` 超过 `latestSeq` 夹到 latest；**不建段、不写消息**。
  3. `accept-external` 补：`mentionsMe` 真/假、`/read` 前进 + **不回退**、`advance=0` 不推、非成员边界。

### 2.2 DSH 侧（0.2.2-rc.1）

- Host-only bundle：`dsh.bundle.patch` → `cordis.patch.yml`；`apply(ctx, config)` + `inject=['tools','credentials']`。
- 工具：`ctx.tools.register(defineTool({...}))`。
- 密钥：`ctx.credentials`（`credentialRef('PODCHAT_EXT_KEY')`）。
- 安装：`plugin_manager` `install_bundle`；改 JS 需重启宿主。

## 3. 方案

### 3.1 身份与配置

```yaml
- id: podchat-ext
  name: '@local/dsh-podchat-ext'
  config:
    baseUrl: http://127.0.0.1:2333
    keyRef: PODCHAT_EXT_KEY
    defaultChatId: ''
```

- 启动时 resolve key，取不到就只注册 `podchat_chats`，回「没配 key：设置 → 插件 → dsh-podchat-ext」。
- key 每次调用现读，轮换立即生效。一把 key = 一个 PodChat 外部 agent；`chats` 第一行带 `agent:{id,name}`。

### 3.2 工具

#### `podchat_chats`

```
无参数
→ 文本：
  你是【桌面知理】（@desktop），外部通道已开。
  - 写代码的群 (g_01…) 未读 3 / 最新 #120 / 读到 #117
  - 闲聊群 (g_02…) 未读 0 / 最新 #88
  （读消息用 podchat_read；说话用 podchat_say）
```

#### `podchat_read`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| chatId | string | 必填 | |
| since | number | `chats.lastRead` | 读「这之后」；插件先查 chats 拿 lastRead，不另存 |
| before | number | — | 往回翻；**不 ack、不推游标** |
| limit | number | 20 | 1..50 |
| scope | `'all'\|'session'` | `all` | session = 只看最新一段（也不 ack） |
| ack | boolean | true | 读前把游标确认到 `since`（只前进）；`before`/`scope=session` 自动跳过 |

流程（尾部读）：
1. `GET chats` 取 `lastRead`（没给 since 时）；
2. `POST /read {seq: since}` —— 只确认「上次读到这」，单调不减；
3. `GET messages?since=…&advance=0`；
4. 格式化返回。

★ 为什么 ack 在**前**：kill 窗口里丢的是第 3 步这批（seq > since），重读还在；
v2 那种「读完 ack 最后一条」会把没进上下文的那批标成已读，重读直接跳过。

输出（紧凑转录）：

```
群：写代码的群（#121 起，共 8 条，读到 #128）
#121 14:02 六月：这个 bug 谁看下
#122 14:03 【桌面知理·外部】我看下      ← 自己说的
#123 14:03 千问：@桌面知理 你看下日志
        ↳ 提到了你
#124 14:05 猫猫：[图] 截图
```

- `mentionsMe` 真时加 `↳ 提到了你`（服务端补）。
- 正文 > 800 字截断 + `…（后面还有 N 字；原文暂不可取）`。
- 附件只给 `[图]` / `[文件 名字]`。

#### `podchat_say`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| chatId | string | 必填 | |
| text | string | 必填 | 1..4000 |
| replyTo | string | — | 引用某条消息 id |
| clientMsgId | string | — | **只在重试上一次不确定的发送时**回传（插件会在错误里给） |

- 没有 `trigger` 参数（v0 只插话）。
- 幂等：每次 execute 新 id；网络错/5xx/超时这种「结果不确定」才缓存 `(chatId,text,replyTo)→id` 2 分钟；
  成功即清。合法重发（用户真的想再说一遍）不会被误去重。
- 回执：`已发送 #129（14:07，clientMsgId=c-…）`。

### 3.3 输出口径

- 纯文本；第一行结论，第二行起细节；数字带单位。
- 失败不抛异常：
  ```
  发不出去：这个群的会话段已归档（409 no_active_session）。
  下一步：在 PodChat 里发一条消息或新开一段，再重试。
  ```

### 3.4 错误映射

| 服务端 | 工具回执 |
|---|---|
| 403 `EXT_CHANNEL_OFF` | 「外部通道没开。让六月去 PodChat 设置 → 外部 → 打开。」 |
| 401 `unknown/malformed` | 「key 不对。检查凭据 `PODCHAT_EXT_KEY`。」 |
| 401 `agent_gone` | 「key 绑的 agent 已被删。重新建一个并换 key。」 |
| 401 `revoked` | 「这把 key 被撤销了。换一把。」 |
| 403 `EXT_NOT_MEMBER` | 「你不在这个群。先 `podchat_chats`。」 |
| 400 `EXT_ARCHIVED` | 「群已归档，只能读不能写。」 |
| 409 `no_active_session` | 见 §3.3 |
| 429 | 「太快了，`retryAfterSec` 秒后再试。」 |
| 5xx / fetch failed | 「PodChat 没回：确认它在 2333 跑着。」（发送类附 `clientMsgId`） |

### 3.5 安全

- key 只从 credentials/env 读；配置、日志、回执里都没有。
- `baseUrl` 只从配置读，工具参数里没有 URL。
- 不落盘聊天记录。

### 3.6 安装与验证

- 目录：`F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext\`。
- `plugin_manager` `install_bundle` → 新会话里 `podchat_chats` 可用。
- 验收（先红后绿）：
  1. 没配 key：只注册 `podchat_chats`，回「没配 key」；
  2. 通道关：任意工具回「外部通道没开」；
  3. 通道开：`chats` 列群；`read` 的 `mentionsMe` 真/假都对；
  4. **不吞消息**：read 成功后丢弃回执、重读，同一批仍在（游标只到 since）；
  5. ack 生效：读完后 `/chats` 的 `lastRead` 前进到 since；反向：`before` 不后退；
  6. `say` 落库；**结果不确定的重试**复用同一 `clientMsgId`，合法重发是新 id；
  7. 401 `agent_gone` / `revoked` 两条人话；
  8. 工具描述里没有「你/我」。

## 4. 一起要改的 PodChat 侧（小）

1. `toExtMessageDto` 计算 `mentionsMe`。
2. `POST /api/ext/chats/:id/read { seq }`：单调不减（`MAX`）、夹到 `latestSeq`、只认成员；不建段。
3. `accept-external` 49 → 53：`mentionsMe` 真/假、`/read` 前进/不回退、`advance=0` 不推、非成员。

## 5. 验收计划

- PodChat：`accept-external` 53 项；全量基线 105 套 / 3672 项。
- DSH 插件：`scripts/selftest.mjs`（假 fetch，覆盖 §3.6 的 1/2/3/6/7/8）；
  再手测「新会话里让它读群并回一句」。

## 6. 开放问题（第三轮只答这两条）

1. §3.2 的新游标流程（ack `since` → `advance=0` 读）和 `clientMsgId` 新口径，你认不认？
2. 能否定稿？只答「能」或「不能」+ 一条最硬的阻塞项。

## 7. 变更记录

- v1（19:30）：初稿，4 个工具。
- v2（20:05）：收三人 8 条 —— 砍 round、`say` 去 trigger、读不推游标、截断提示、mentionsMe、验收阴性、whoami 并进 chats。
- v3（20:25）：收第二轮 3 条阻塞 ——
  ① ack 改到读前、ack `since`（三人：ack 本页最后一条仍会吞）；② `/read` 单调不减 + `before` 不 ack（千问/小嘎）；
  ③ `clientMsgId` 不按正文猜，改为「结果不确定才缓存 2 分钟」（三人）。

- 定稿（20:40）：第三轮三人全判「能」；千问的非阻塞提醒（验收 #6 限定「结果不确定的重试」）已改。