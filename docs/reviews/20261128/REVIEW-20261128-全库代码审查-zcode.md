# 全库代码审查（2026-11-28，v0.21.16 / v0.21.17 基线）

> 范围：`apps/` 全部源码（131 个文件，约 4.3 万行），只读审查、未改任何文件。
> 方法：5 个并行评审块（轮次引擎 / API+DB / 文件与外部内容安全 / Web 前端 / 记忆·视觉·横切），
> 已对照 `docs/KNOWN-ISSUES.md` 与 `HANDOFF-20261128-v0.21.16.md`，**下列均为文档未记录的新问题**；
> 已知的「知道、暂时不修」边界不重复列入。
> 两端 `tsc --noEmit` 全绿。
> by zcode · 2026-11-28

---

## 0. 一句话结论

**v0.21.16/17 宣称修的两件事都真修好了**（send-target 三条硬约束、budget 同源、双入口、
`spoken` 累加主路径全部核实兑现）；文件沙盒结构（字符串闸 → realpath 双判定 → 单一入口
`resolvePath`）扎实，无跨 agent 越权写入。但扫出一批文档之外的真缺陷：**5 个 P1、约 15 个 P2**。
最优先：SPA 兜底路由路径穿越（局域网免令牌读任意文件）、`activeTurns` 泄漏、
前端 store.ts 三件套（切会话竞态 / WS 重复 boot / writeTarget 被静默清掉），
以及 **v0.21.17 合并点新引入的两个回归**。

---

## 1. P1（5 个，建议立即排期）

### P1-1 SPA 兜底路由路径穿越 → 任意文件读取（局域网模式下**不需要令牌**）

- 位置：`apps/server/src/api/routes.ts:2830-2843`；鉴权豁免 `apps/server/src/api/app.ts:57-62`
- 链路（已实测验证）：Node HTTP parser 原样保留 `GET /../../data/app.db`（不规范化）→
  find-my-way 9.10.1 把含 `..` 的路径照常分发到 `/*` 通配路由 →
  `path.join(distWeb, '../../data/app.db')` 归一化后逃出 `dist/web` →
  `existsSync && isFile` 命中 → 整库文件流式下载。
- 危害放大的关键：`authRequiredFor` 只对 `/api/` 前缀要求令牌（「静态壳子放行」），
  这条穿越走的正是非 `/api/` 路径。**局域网模式下同网段任意设备免令牌可读
  dist/web 之外可达的任意文件**——含未加密的 `app.db`（消息正文、记忆、掩码后的密钥元数据）、
  `data/blobs/`、`data/avatars/`。直接绕过 KNOWN-ISSUES §二「局域网令牌 = 进这扇门的钥匙」。
- 回环-only 模式下浏览器会把 `..` 规范化掉，攻击面小；LAN 是明确支持的部署形态，按 LAN 口径定 P1。
- 修法：兜底入口 `if (url.includes('..')) 404`，或 `path.normalize` 后断言仍在 `distWeb` 内；
  更彻底是鉴权豁免改白名单静态文件而非整个非 `/api/` 空间。

### P1-2 `activeTurns` 只进不出：每轮泄漏 + 「停止」对已完成的轮返回假成功

- 位置：`apps/server/src/core/turn.ts:131`（Map 声明）、`:444`（set）、finally 块 `:1229-1234`
- 全文 grep 无一处 `.delete()`。后果：
  ① 长跑单进程每轮泄漏一个 AbortController + msgId，`activeTurnCount()` 恒增、
  `listActiveTurns()` 返回陈旧 id；
  ② `routes.ts:1307`（`POST /api/messages/:id/stop`）与 `api/ws.ts:85` 对早已完成的消息
  也会 `abort()` 死 controller 并返回 `true`——UI 显示「已停止」，实际什么也没停。
- 修法一行：finally 里 `activeTurns.delete(msgId)`。

### P1-3 `loadMessages` 竞态：旧会话的响应会覆盖新会话的消息列表

- 位置：`apps/web/src/lib/store.ts:313-325`
- 注释明说防「快速 A→B 切、A 的响应晚回来」，但 `stillCurrent` 只护了 `sessionFilter`——
  `messages` 和 `sessions` **无条件写入**。快速切换时若 A 的响应后到，最终 state 是
  `activeChatId=B` + A 的消息 + A 的 sessions：界面把 A 的对话显示成 B，
  乐观 append 也落在错误列表上。无 AbortController、无请求序号。
- 修法：`if (!stillCurrent) return {}` 丢弃整个响应。

### P1-4 `boot()` 重跑会泄漏 WebSocket 并让每个 WS 事件被重复处理

- 位置：`apps/web/src/lib/store.ts:234-257`
- `connectWs(...); set({ ws })`，全程没有 `get().ws?.close()`。而 `boot()` 至少被 7 处反复调用：
  `ChatList.tsx:104`、`MemoryBody.tsx:111`、`ModelTierButton.tsx:30`、`SafeModeButton.tsx:55`、
  `Settings.tsx:246`、`ChatView.tsx:125`、以及 WS `safe_mode` 事件本身（`store.ts:791`）。
  每次新建一条 socket、旧 socket 的 `closedByUs` 永远 false → 无限重连永不停止，
  每条 socket 都把同样的广播喂给 `handleWs`。
- 实害：`case 'stream'`（`store.ts:727-734`）是**累加**语义——开过一次刹车（或保存过一次设置）后，
  同一条流式消息的每个 delta 被 append 两次，**流式期间气泡文字翻倍**，直到 `stream_end` 才纠正。
  另 `main.tsx` 用了 `<StrictMode>`，dev 下挂载即双 boot、双 socket。
- 修法：`boot()` 里复用已连接的 socket；或拆出 `refreshStore()`（只重拉数据）替代那 7 处调用。

### P1-5 `boot()` 重跑静默清掉 writeTarget / sessionFilter / replyTo

- 位置：`apps/web/src/lib/store.ts:260-262` → `selectChat(first)` → `store.ts:275-295`
- `selectChat` 无条件 `sessionFilter:'auto' ... writeTarget:null, anchorHint:'', replyTo:null`。
  用户设了「将发到 X 段」后，任何一个常见操作——开关刹车、归档/恢复会话、设置页保存、
  记忆/模型档保存——都会整段重走 `selectChat`，把写目标、视图过滤、引用状态全部抹掉，
  **下一条消息悄悄落回最新段**。这是 v0.21.16 要治的「界面说发 A 段、实际落别处」的复发面
  （「将发到」那行会消失，但对十分钟前设目标的用户等于静默失效）。
- 修法：重拉 `chats/rules` 不需要动 writeTarget——`boot()` 去掉无条件 `selectChat`，
  与 P1-4 的 `refreshStore()` 拆分一并做。

---

## 2. P2 —— v0.21.17 新引入的回归（2 个，验收套件没盖到）

### P2-R1 合并点打破 `disablePass` 的文档契约：强开口路径的 `[pass]` 字面量被整段吞掉

- 位置：`apps/server/src/core/turn.ts:1256-1261`，对照 `:84-85` 的契约注释
- `TurnOptions:84` 写明「这条路不许回 [pass]（回了也当普通文本留档，不折叠）」。
  但合并逻辑剥 `[pass]` 段不看 `disablePass`，`isPass` 被压成 false 时 `text` 已被剥成 `''`
  → 落库 `body.text=''`、`turn_outcome='empty_completion'`。
- 后果：`runForcedSpeaker`（`orchestrator.ts:1017-1028`，min_speakers 兜底被逼开口）若模型仍回
  纯 `[pass]`，用户从看到一句字面量变成「这轮没有产出：模型返回了空内容」+ 重试入口，且 `delivered=false`。
- `accept-turn-utterance` C 组只测了非 disablePass 的三态，`accept-brakes` 改写后用「第三跳给真话」，都没盖这条。
- 修法：strip 以 `!opts.disablePass` 为条件；或改掉 `:84` 注释承认新语义（二选一，别两头都留）。

### P2-R2 「说过话 → 调工具 → 下一跳请求失败」时，失败占位句混进合并正文

- 位置：`apps/server/src/core/turn.ts:1226`（占位句）、`:1256`（合并）、`:1391`（error.chars）；
  `continuepoint.ts:22-25`（只剥开头的占位句）；`orchestrator.ts:1391-1392、1452`（续写）
- 第 1 跳的话已进 `spoken`；第 2 跳请求失败（5xx / TIMEOUT）→
  `（生成失败：…）` 占位句塞进 `text` → 合并后 `body.text = "我说的话\n\n（生成失败：…）"`。
  占位句**不在开头**，`realProducedText()` 的 `startsWith` 判据剥不掉：
  ① `error.chars` 把 40~300+ 字的服务端文案算成「模型真写出来的字」，`body.error.chars` 虚高；
  ② 更实际的是 `continueMessage` 拿 `produced` 当「你上一条的结尾」贴进续写 prompt——
  模型会看到自己「写过」一句「（生成失败：TIMEOUT 单 turn 超时（60s））」。
- v0.21.17 之前占位句独占 `text`，`startsWith` 能剥掉，不存在此问题。
- 修法：占位句单独存字段（如 `body.error.note`）或改段落级剥离。

---

## 3. P2 —— 服务端其余

### 3.1 记忆层（越界面最大的一组）

- **`memory_insert` 可静默改写 L3 core 块**——`memory.ts:759` 的 dedupe 查询
  `SELECT ... WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL ORDER BY updated_at DESC LIMIT 200`
  **不过滤 tier**，把 `L3_core`（relation/rules）行也拉进判重；`tools.ts:166-175` extension 分支
  直接 `replaceMemory`。一条普通 `memory_insert`（工具描述写「往 L2 档案新增」）若新文本几乎包住
  rules 块的 trigram，就整块覆盖 rules——绕过 `writeCoreBlock` 的 1500 字上限（`replaceMemory`
  无长度校验）、绕过带图轮防护（只拦 `memory_rethink`）、绕过「rethink=整块重写 / insert=档案新增」
  的语义分工。conflict 分支同理会 `supersedeMemory` 作废 core 块。
  KNOWN-ISSUES 第 4 条只写了「extension 丢 tags/importance」，没写跨层覆盖。
- **`memory_replace` / `memory_forget` 无归属校验**——`tools.ts:222-224, 256-258` →
  `memory.ts:263, 279` 只按 id SELECT，不校验 `owner_kind/owner_id` 是否当前 agent；
  UI 路由 `routes.ts:2755-2758` `DELETE /api/memories/:id` 同病。
  当前 id 暴露面有限（`memory_search` 只回自己的），定 P2 不是 P1；修法便宜：
  WHERE 补 `owner_kind='agent' AND owner_id=?`。
- **`memory_search` 工具 schema 宣称 `scope/since/until`，实现全忽略**——`tools.ts:29-31`（schema）
  vs `tools.ts:117`（只传 limit）。模型带 `since:"3d"` 查「最近三天」，静默返回全历史、
  不报错。且 `memory.ts:478-481` 注释明说 scope 参数已删，schema 还在广告它。
- **`memory_insert` 的 `scope` 同样是空头支票**——`tools.ts:46` 声明 `enum:['private','group','user']`，
  `tools.ts:180-207` 从未读 `args.scope`，一律写私有记忆。全仓无任何代码写 group/user 记忆。
- **DeepSeek 缓存命中 token 读不到**——`providers/openai.ts:187` 只认 OpenAI 风格
  `prompt_tokens_details.cached_tokens`；DeepSeek 的 `prompt_cache_hit_tokens` /
  `prompt_cache_miss_tokens` 全仓无一处读取。配了 `price_cached` 的用户**缓存命中部分一直按全价入账**，
  成本面板系统性高估——恰是 `cost.ts:134-138` 注释声称要防住的事。

### 3.2 API 入口「不设防」一族

- **消息列表 limit**：`routes.ts:1195` `Math.min(Number(req.query.limit||50),200)`——
  `?limit=-5` → SQLite `LIMIT -5` = 无上限（一次返回全部消息）；`?limit=abc` → NaN 绑定抛
  `datatype mismatch` → 500。
- **游标推进**：`routes.ts:1198-1200`——对不存在的 chatId 返回 200 + 空数组且无条件 `setCursor`
  写孤儿行（`/api/chats/:id/read` 的注释自己写着「v0.21.12 刚清完这类孤儿，别转身又造」，
  同一个病在 messages 路没治）；`msgs.length===0` 时游标被写成 **0**——任何空页（`before`
  越界 / `before=abc`）都把已读游标重置、unread 全亮；带 `before` 翻旧页时游标倒退
  （当前前端不传 `before`，暂不触发，属埋雷）。
- **搜索接口 limit 不设防**：`routes.ts:1339` + `repo.ts:1298-1306`——`?limit=100000` →
  LIKE 兜底一次拉 200 万行 `body_json` 进内存逐行 `includes()`；NaN 在 try 外抛 500；
  `messages_fts MATCH ?` 传原始 `q`，FTS 语法字符静默改变语义（有 LIKE 兜底，语义漂无提示）。
- **`POST /api/chats` 三重校验缺失**：`routes.ts:1008-1037`——`kind` 不验证（任意字符串落库，
  类型声明是假的）；`members` 不验证存在性（无 FK，`["ghost-agent"]` 造幻影成员——同文件
  v0.11 在加人端点修过同一刀，创建路径漏了）；`kind:'dm'` 且多人直接放行；`b.rules`
  原样并入写入（不经 `parseRules` 白名单）。
- **`forkSession` seq 不在事务内**：`repo.ts:688-758`——`appendMessage`（v0.21.12）特意把
  `nextSeq()` 挪进 `BEGIN IMMEDIATE`，`forkSession` 的 `nextSeq` 裸跑，且路由直接调用、
  不经 orchestrator 单写者 enqueue。发送进行中点「分叉」→ 两边分配同一 seq →
  UNIQUE 冲突 → 一边 500。session INSERT 与 system_note INSERT 之间也无事务。
- **表情 blob 无大小校验**：`stickers.ts:303-330` 只查非空，bodyLimit 32MB 内的任意 base64
  字符串直接入库；`updateSticker` 的 `thumb` 同病（`stickers.ts:367-377`）。
  `/api/upload` 有 5MB 硬闸，这条路是「校验只做了 label 没做 blob」的半截子工程。

### 3.3 轮次引擎 / 编排

- **去图重试从 DB 重建 ctx**：`turn.ts:735-757`——`visionPlan.images` 多轮工具后不清空，
  第 2+ 跳被 4xx 拒时也进去图重试，`buildCtx()` 把本轮已 push 的各跳 assistant/tool 消息、
  observation 全部丢掉（重试请求只能看到 DB 里 `tool_result` 的一行 brief），同时把第 1 跳
  已被正常接受的内联图标 `rejected` 全部丢弃。落库文本不受影响（`spoken` 已累加），
  但那一跳的模型上下文质量大幅退化。KNOWN-ISSUES 只记了「去图重试兜底」，未记「重建 ctx 丢
  in-turn 历史」这个副作用。
- **`summarizeSession` 无 in-flight 防重**：`orchestrator.ts:966-969` fire-and-forget 无互斥。
  一个子轮里多个 speaker 各自触发、摘要流比下一个 turn 慢时，两次调用读同一锚点、
  同段内容摘两遍（**双倍真花钱**），后写者覆盖先写者；`patchSessionStats`（`repo.ts:779`）
  读-改-写合并可能丢 `aux.summary` 计数。与已记录的「闸恒真」差异在**并发重叠**这一层。
  建议 per-session 加 in-flight 标志。

### 3.4 文件区

- **`extra/` 挂载点漂移**（P2）：`files.ts:349-363`（`realpathNearest`）+ `:471-474`——
  挂载目录被删/改名后，`realpathNearest(cfg.path)` 回退成最近已存在祖先（如 `D:\`），
  `isInside` 恒真 → 解析放行：`list_dir` 列整个盘根、`read_file`/`grep_file` 读盘上任意文本、
  `prepareSendFile`（`files.ts:1738`）可把任意 ≤1MB 文件发进会话。`validateExtraPath`
  的双向排除在漂移后完全失效。self/shared 不受影响（`ensureDirs()` 每次重建）。
  修法一行级：回退到祖先 ≠ cfg.path 本身时直接报 `not_found`。

### 3.5 前端

- **`chats_changed` 处理器与服务端意图脱节**：`store.ts:779-782`——
  完全忽略 `ev.chatId`，重拉的是当前 active 会话的消息（无关变更）；不刷新 `store.chats`
  （跨标签改名/置顶/归档不传播）；不调 `loadUnread()`（跨标签红点不灭——`routes.ts:1369`
  注释明说「别的标签页红点也要灭」，意图落空）；`active` 为 null 时 `loadMessages('')`
  → `/api/chats//messages` 404 → 弹红色错误条。
- **`send()` await 后无条件 set**：`store.ts:449-465`——set 回调不校验 `s.activeChatId===chatId`。
  发送往返期间切到 B 时：A 的 userMessage 被 append 进 B 的列表；`landedHere` 还会把 B 的
  `sessionFilter/focusSessionId` 指到 A 的段；同一条消息的 WS `message` 事件因 chatId 不匹配被
  丢弃，错误状态无自愈路径。附带：此刻 Composer 成功回调 `setText('')` 会把刚载入的 B 草稿
  一并抹掉并被防抖写回 localStorage（B 的草稿被毁）。

---

## 4. P3（按主题归组，均核实过）

### 前端

1. **「新会话 + writeTarget」二次确认没实现**：`ChatView.tsx:106` 是一句与写目标无关的通用
   confirm；HANDOFF §2②/§6③ 和 KNOWN-ISSUES #90 都承诺「设了写目标时弹『当前正往 X 写，
   新会话会把它一起归档』」。全仓 grep 无任何按 `writeTarget !== null` 分叉的确认。
   **手测清单第 3 条按现状跑必然失败。**
2. **发送成败靠 `errorAt = Date.now()` 比对**：`Composer.tsx:453-457` + `store.ts:548-550`——
   失败发生在快照同毫秒内（本地连接即刻拒绝是可能的）→ `failed=false` → **输入框和草稿被清空、
   消息实际没发出去**。反方向：发送期间任何无关 `setError`（WS 触发）会让成功被误判失败。
   根因是 `send()` 失败不抛错；改成返回布尔即可根治。
3. **悬停条的「撤回」绕过二次确认**：`MessageBubble.tsx:777-783` 直接 `recall(msg.id)`，
   右键菜单同一动作走 `runAction('recall')` 有 confirm（`messageActions.ts:37-38` 标注
   destructive）。同一动作两入口行为不一致；旁边「分叉」按钮同样另写了一份 onClick。
4. **StickerPicker 发送缺两个后置动作**：`StickerPicker.tsx:44`——writeTarget 带上了（钉死的那条
   没问题），但不清 `anchorHint`、不做 `landedHere` 视图切换，与 Composer 路径行为不一致。
5. **`imagePolicy` 的 `data:` 分支是死代码**：`md.ts:91-95` 声称内联，但 react-markdown 9 的
   `defaultUrlTransform` 把 `data:` 一律剪成 `''` → 图和 alt 无声消失。无安全风险
   （默认清洗比注释声称的更严），只是注释与实现不符、行为无声吞掉。
6. **`connectWs` 的 ready promise 无超时、不 reject**：`api.ts:922-935` + `store.ts:258`——
   WS 首连打不开时 boot 停在中途，界面空态无提示。

### 记忆 / 检索

7. **LIKE 未转义 `%` `_`**：`memory.ts:531` `'%'+term+'%'`——含 `_` 变单字符通配、含 `%` 变
   任意通配。`memory.ts:507` FTS MATCH 传原始 term：含 `"`/`(`/`-` 等语法字符时抛错被 catch
   吞掉、**静默 0 命中**。无注入风险（参数化），纯正确性。
8. **FTS 索引维护三处不一致**：`memory.ts:157-174` `writeCoreBlock` 新建 core 块不插
   `memories_fts`；`db/index.ts:427-460` `migrateOutUserCoreBlock` 同样不插——这些行 FTS 路永远
   检索不到；`memory.ts:271-275` `replaceMemory` 重建 FTS 时 tags 列写原始 JSON 串，而
   `insertMemory` 写 `tags.join(' ')`——同一列两种格式。
9. **dedupe 只扫最近 200 条**：`memory.ts:759` `LIMIT 200`——老库超 200 条后更早的记忆不参与
   判重，重复会重新入库。规模边界，未在 KNOWN-ISSUES 写明。
10. **反思/摘要失败路径不进成本账本**：`reflect.ts:338-340` 非法 JSON 早退不执行 `recordCost`；
    `summarize.ts:407,421` 同理（chat 轮的 `turn.ts:1546` 在错误态也记账，KNOWN-ISSUES
    「失败也记账」那条只对 chat 轮成立）。金额小但正是面板「算不平」的来源。
    附带 `summarize.ts:399` 重试时 `first` 被整个覆盖，第一次尝试的 tin/tout 丢弃。

### 视觉 / 工具

11. **识图预算两个口径偏差**：`vision.ts:536-539` `spent++` 在判 `cached` **之前**——缓存命中
    （免费）也消耗 `maxPerTurn` 额度，与「不再花钱」的设计意图不符；`orchestrator.ts:249`
    `describeAttachments` 每条消息各给一份 `maxPerTurn`——「每轮最多识几张」实际是
    「**每条消息**最多识几张」，连发多条带图消息时单轮可花 3×N 次 VLM。
12. **`view_image` 下标越界静默钳到末位**：`viewimage.ts:222` `Math.min(Math.max(0,…), n-1)`——
    模型要第 5 张、只有 2 张时默默给第 2 张且不告知；模型会照着错的图回答。与该文件
    「歧义必须报错不许猜」的既定原则相悖（同文件短码路径就是报错的）。
13. **`view_image` 列表模式的识图描述未包 UNTRUSTED**：`filetools.ts:749-758`——单图 desc 走
    `wrap`，列表模式直接拼 desc 不经过 `wrap`。同一条信息单图有围栏、列表没有，实现层不一致。
14. **web 工具失败路径的外部错误文本未围栏**：`websearch.ts:172-180` 把上游响应体前 120 字节
    拼进 error，`turn.ts:1967-1971` 只对 `o.ok` 包围栏——恶意站点可用非 2xx body 携带注入指令
    无围栏进模型上下文。注入面 120 字符；修法：失败也 `wrapUntrusted` 或剥掉上游 body。
15. **`stat` 对 pdf 一律 `readable:true`**：`files.ts:1085`——加密 pdf 实际 `read_file` 会报
    `pdf_encrypted`，误导模型。

### 文件 / 审计

16. **索引侧大小写变体目录 skip 判定失效**：`fileindex.ts:370-374` 把磁盘目录名传给
    `publishConflictOf`（该函数是拿冻结名比对磁盘条目、且要求 `e.name !== dirName`）——
    磁盘目录和自己比永远 null → 变体目录不被跳过、其下文件照常入索引 →
    「搜得到、读不到」，违反 §29.2 可见性不变量（fail-closed 方向，仅一致性）。
17. **审计静默丢失窗口**：`files.ts:692-715` `flushAudit` 先 splice 后 appendFileSync，
    append 抛错（磁盘满/杀软锁文件/轮转失败）时 catch 吞掉，**整批审计行永久丢失**且无告警。
18. **`sharedUsage` 跟随符号链接且无环检测**：`shared.ts:400-428` 用 `fs.statSync`（跟随
    junction）判目录后递归、无深度保护——用户在 `shared/` 放指向祖先的 junction 即栈溢出崩进程。
    同仓 `usageOf`/`publishUsageOfDir` 都做对了，唯这处 UI 统计漏。
19. **配额并发可小幅超限**：`files.ts:1236-1261` `withPathLock` 按路径加锁，同一 agent 两个并发
    turn 写不同文件时各自扫描、各自通过 → 超出 100MB 上限（超限量 = 并发数 × 单次上限，有界）。
    同类：`deleteSync` 的 trash 满判定允许最后一个文件把回收站顶过 50MB 一点。
20. **异步文件操作 fs 异常可炸掉整个 sub-turn**：`files.ts:1540-1542`（`deleteSync` 的
    `statSync` 在 await 空隙后）与 `:1510`——stat 与真删之间文件被并发删 → ENOENT 穿过
    `runFileTool`（无兜底）→ 整个 sub-turn 以 error 收场，模型拿不到可自救的工具错误
    （对比：其余失败都回 `FileError`）。
21. **preview pdf 预览按 code-unit 截断**：`preview.ts:102` 把 64KB **字节**上限当字符数 slice，
    中文实际可回 ~192KB，与常量口径不符。
22. **`sanitizeSharedName` 不剥 bidi/零宽字符、不做 NFC**：`shared.ts:102-133`——publish 侧的
    `sanitizePublishName` 剥了，共享上传漏 → 文件名可带 RTL 覆盖符做视觉欺骗。
23. **`withPathLock` 键不含 agentId**：`files.ts:498`——不同 agent 的同名 self 路径互相串行
    （假共享，纯性能）。

### API / 服务

24. **三个头像路由仍用 latin1 回字节**：`routes.ts:560、1067、2233` `Buffer.from(raw,'binary')`——
    `rawBodyToBuffer`（`:161-169`）修的正是 v0.14.1 的中文截坏坑并注释「上传/共享区共用一份」，
    这三处没换。text/plain 客户端会踩回老 bug。
25. **GET debug 触发 `activeSession` 写副作用**：`routes.ts:2579`——全归档的 chat 打开 debug 面板
    → 悄悄 INSERT 一条新 active 段，之后不带 sessionId 的发送会落进这个空段。
    `previewRound` 无 sessionId 时（`orchestrator.ts:488-489`）同样会为打字预览建段——
    「预览不落库」只对消息成立，对 session 行不成立。
26. **版本字段撒谎**：`main.ts:21` `VERSION='0.1.0'` 硬编码，`/api/health`、bootstrap、启动横幅、
    `.runtime.json` 全报 v0.1.0（实为 v0.21.16/17）——KNOWN-ISSUES §四让用户「报 bug 先看
    /api/health」，正是自家「DTO 不许撒谎」的反例。
27. **`toAgentDto` 又复制了一份**：`routes.ts:2888-2909` 与 `core/dto.ts:108-127` 逐字段相同——
    `toChatDto`/`toMessageDto` 已收敛为委托，这个漏了（注释自己警告的既成形状）。
28. **WS 细节**：`ws.ts:96-102` broadcast 不看 `bufferedAmount`（慢客户端无背压）；
    `:71` `!req.url.startsWith('/ws')` 放行 `/wsanything`；`ws.ts:62` 令牌比较是 `===`
    逐字符短路（HTTP 路径 `app.ts:129-137` 是 timingSafe；`lan.ts:72` 注释自己立的规矩
    在 WS 路没执行）。
29. **CSRF Origin 端口判断**：`app.ts:196` `u.port === ''` 放行无端口 Origin，需攻击者同机占
    80/443，风险很低。
30. **purge 接口通配符直通**：`routes.ts:2692-2697` pattern 直接当 LIKE 用，传 `%` 可软删任意记忆。
    走 `forgetMemory` 软删、留审计、LAN 需令牌，按设计是验收清理口，仅记录。
31. **小事务缺口**：`insertChat`（repo.ts:390-421，三步无事务）、`startNewSession`（`:664-672`，
    UPDATE 归档 + INSERT 之间崩溃 → chat 零 active 段，靠 `activeSession` 自愈兜底）。崩溃窗口极小。
32. **`toChatDto` N+1**：`dto.ts:151` 逐 chat 查成员；单机库小，无实际影响。

### 轮次引擎小项

33. `turn.ts:1262` `finalStatus = status==='done' && isPass ? 'done' : status` ——恒等式死代码。
34. `turn.ts:1572` `ctx.injected.memories.length >= 0` ——恒真，条件只剩 `!isPass`。
35. `turn.ts:71/:448` `turnStart` 是模块级变量，并发 turn 互相覆盖——`PODCHAT_DEBUG_TIMING`
    日志全是相对最后一个 turn 的起点，排障时序图会骗人。
36. `turn.ts:1495-1503` `body.truncated` 混用首末来源：`finish`/`rounds` 取 `truncations[0]`、
    `tokens_out` 取 `truncations[last]`。
37. `turn.ts:81` `TurnOptions.attemptIdx` 声明后全函数未使用，三处传它均无效果，易让人以为
    它参与幂等。
38. `turn.ts:1050` 内层 `useNativeToolRole` 遮蔽外层 `:623`（外层多 `!!toolsForNative` 条件）——
    ollama `nativeToolRole:false` 故今天不可达，属潜伏口径分叉。
39. `turn.ts:199-202` NO_PROVIDER 早退只 emit reason、不写 body——刷新后气泡上一句解释都没有。
40. `turn.ts:579` `JSON.parse(agent.memory_policy_json||'{}')` 无 try/catch——导入/手改库后
    一旦坏，一个 agent 的坏配置同步抛错、整轮被吞成一行日志。
41. `context.ts:831` `getSession(...) ?? activeSession(chat.id)` ——`activeSession` 是会 INSERT 的
    「假 getter」（v0.21.16 评审自己点名的反模式）；runTurn 现在总传 sessionId，属潜伏。
42. `context.ts:836/:1013` `outReserve` 算完即 `void`，死代码。
43. `orchestrator.ts` previewRound 预算降级时不把 `auto_continue=false` /
    `mention_mode='exclusive'` 应用到自己的 est——降级段的预览上界偏大（budget 本身同源，与
    changelog 承诺不冲突）。
44. `brakes.ts:234-237` cost 触发降级时返回的 `used/limit` 仍是 token 口径，回执里与 reason
    对不上，仅展示层误导。
45. **ollama 适配器**：`providers/ollama.ts:132` `reader.read()` 无 try/catch（流中断抛原始
    Error 而非 ProviderError）；`:157` tool_call id 每帧现造——若 arguments 分多帧流式吐出，
    `rawToolAcc` 会把两份完整 JSON 拼坏（当前 ollama 单帧返回，潜伏坑）。

---

## 5. 确认干净 / 与定稿一致的部分（核实过）

- **v0.21.16 send-target 链路**：`findSessionForSend`（repo.ts:595-602）只读、`chat_id` 在 WHERE、
  非 active 拒；`resolveSendSession`（orchestrator.ts:127-132）两分支分开、无 `?? activeSession()`
  回落；preview 与 send 的 budget 同源（`spendGate` 单次计算、回执引用同一变量）；
  `SendTargetError` 按 409/400 分流且只接这一种。`after_anchor` 用净效果排除表、无注入面。
- **v0.21.17 spoken 主路径**：两处累加点判据正确；`max_tokens` 降档不累加；「纯 pass /
  先说后 pass / 先 pass 后说」三态与定稿一致；`turn_outcome` 三态、`delivered` 判据、
  usage 两层累计均无新问题。
- **前端两条发送路径都带上了 writeTarget**（`store.ts:447` + `StickerPicker.tsx:43-44`，
  全仓 grep 确认无第三条 `api.send(`）；**react-markdown 的 XSS 面干净**（无 rehype-raw、
  href 只放行 `podchat-file:` 且 decode 校验、`javascript:` 剪空降级纯文本、外链
  `rel="noreferrer noopener"`、chip 只经 `FileChip` 渲染）。
- **字符串级路径闸**：绝对路径/盘符/UNC/ADS 冒号/控制字符/保留名/`..`/深度全在位；
  extra 写一律 403；发布区归属/配额 fail-closed；`grep_file` ReDoS 三层与文档一致；
  pdftext 队列/超时/缓存全兜住；audit 读侧（字节锚点 + headHash）细致。
- **cost.ts 记账本体**：无双重计费；vision 缓存命中不重复记账；turn.ts 的
  roundUsage/usage 拆分正确（mock 双帧也不 double）。
- **vision 上下文窗口无 off-by-one**；`viewImage` 的张数/字节墙在工具层当场判，无打架。
- **LAN 限流无绕过**：封禁期内先查 `authBlockedFor` 直接 429；Host/DNS-rebinding 挡板正确；
  HTTP 侧令牌 sha256 哈希 + timingSafeEqual。
- **autolock / stickers / mock / models.ts / recall.ts / safe.ts**：干净。
- **日志泄密**：grep 全部 log 输出，无 token/apiKey/passphrase 落日志。
- **db/index.ts**：迁移幂等、血统分支、schema_version 处理正确。
- **ulid.ts / seed.ts**：单调性、溢出推进、幂等，均正确。
- **事务正确的地方**：`deleteChat`、`deleteAgent`、`appendMessage`。
- `/api/audit` 的 offset/limit 有正确 clamp（NaN→1）。

---

## 6. 建议修复顺序

| 序 | 事项 | 理由 |
|---|---|---|
| 1 | P1-1 SPA 兜底穿越 | 安全收益最大，一行级改动 |
| 2 | P1-3/4/5 store.ts 三件套 | 都在 `store.ts`，改动面小；#5 是「落错段」复发面 |
| 3 | P1-2 `activeTurns` 泄漏 | finally 一行 `delete` |
| 4 | P2-R1/R2 v0.21.17 两个回归 | 本轮新引入；顺手给 `accept-turn-utterance` 补 disablePass 用例 |
| 5 | §3.1 记忆层（跨层覆盖 + 归属校验） | WHERE 一句话的事，越界面大 |
| 6 | §3.2 入口不设防一族 | 同族可一并修（数字 clamp / 存在性校验 / 事务） |
| 7 | DeepSeek 缓存 token（§3.1 末条） | 成本面板系统性高估，读两个字段就行 |

> 与自家规矩的对照：P1-1 / §3.2 属「入口校验欠账」；P1-5 / §3.5 属「两条发送路径」铁律的
> 存活面漏洞；P2-R1/R2 是「合并点改动打破既有不变式」的典型形状——修的时候记得
> **给回归各补一条能失败的验收断言**（交接文档 §7 的教训：断言方向一律用增量）。

by zcode · 2026-11-28
