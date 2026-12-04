# DESIGN v0.20 草案：外部 agent 通道（轮次外「能看能插话」）

> 状态：**v2.5 定稿** —— 2026-12-02：小嘎基线复核 8 条 + 六月四条产品决定 + 第五轮三人 20 条已并；第五轮第 3 轮 **猫猫 / 小克 / 小嘎 全部答「能」**，阻塞项清零。
> **一行代码都没改**，第五轮收完、六月点头再开工。
> **基线已对齐 v0.25.0 / schema v11 / 103 套 3598 项**（2026-12-02 复核）。
> ★ 原稿写于 2026-11-23，**早于 v0.21.16 的 send-target 与 v0.21.2x 的 rules/摘要改动**；那之后的代码事实按 §0.6 重核过。
> 版本号占位：落地后改成 **v0.20.0（核心）/ v0.20.1（加固）**。
> 动的是「**只做托管型**」这条方向（§2 / §19 明确写过「外部型不做」），所以要单独一稿、单独评审，别和模型档位那种小功能混在一起。
> 上一稿：`DESIGN-v0.19-models-draft.md`（已全部落地）。
>
> by 知理 · 生成于 2026-11-23 18:20 · v2 改于 2026-11-24 05:10 · v2.3 改于 2026-12-02（基线复核）

---

## 0. 一句话

让 PodChat **外面**运行的 agent（比如 DSH 里的知理）当一个「外部成员」：**拉增量读消息、以自己身份发言**；
要不要因此开一轮由它自己说；本站正有一轮在跑时，**只落消息、不叠第二轮**。

一句话之外的三个关键字，是本稿的全部取舍：

| 关键字 | 含义 | 不做的是什么 |
|---|---|---|
| **拉取** | 客户端 `GET ...?since=`，自己决定什么时候看 | 不做推送、不做 webhook、不做常驻 watcher |
| **显式** | 开一轮必须显式 `trigger:'round'`，默认 `none` | 不做「群里一有新消息就触发」 |
| **成员** | 身份 = `agents` 表里 `kind='external'` 的一行 + 成员关系 | 不做独立的外部 agent 表、独立会话视图、独立权限系统 |

### 0.1 这一稿最需要评审的三条方向

| # | 方向 | 为什么值得单挑出来 |
|---|---|---|
| 1 | 外部 agent **就是 `agents` 表的一行**（`kind='external'`），不是独立实体 | schema 从 v1 就有 `agents.kind`，`isSpeakingAgent()` 也已经把 external 排除了——**这半条路早就铺好了，只是从来没人写过 external**。复用它，消息归属/头像/成员/未读/导出全部不用新建一套。★ 第一轮评审补了一条：**所有 `listAgents()` / `listMembers()` 的调用点都要审计**，只要某处自己 filter `enabled` 而不走 `isSpeakingAgent`，外部 agent 就会漏进去（§12.1.1） |
| 2 | 发言走「**显式 trigger**」，默认不开轮 | 默认开轮 = 一个外部脚本每拉一次就可能烧掉本站一轮的钱；默认沉默，误操作只是多发一条消息。★ 第一轮补：**光有默认值挡不住"串行烧钱"**，要单独的 trigger 频率闸（§3.5.1） |
| 3 | 权限范围 = **成员关系**，不另做 ACL | 少一张表、少一套后台；加群/移群沿用现有 UI。代价：外部 agent 能读到它所在群的历史 —— **六月 12-02 拍定「最近 50 条 + 不早于入群」**（§4.3.1） |

### 0.2 关键决定速查

| 问题 | 决定 | 依据 |
|---|---|---|
| 数据里是什么 | `agents.kind='external'` 的一行 + 0..N 把 key + 成员关系 | `agents.kind` 列已存在（v1 schema） |
| 身份怎么证明 | `Authorization: Bearer pk_ext_…`，库里只存 sha256 + 前缀 | 这是客户端凭据，不需要解密，只需要比对 |
| 能不能被自动抽中 | **不能**（永不在发言池） | `isSpeakingAgent()` 已经这么判；本稿只补验收 |
| 能不能被 @ | 能，但只算「留话」，不算「要求它现在发言」 | 拉取式通道，@ 不会叫醒任何人 |
| @ 外部 agent 会不会让房间里其他人闭嘴 | **设置开关**：`settings.external.mention_passthrough`，默认 `'0'`=B（闭嘴），`'1'`=A（不闭嘴） | 六月 12-02 拍板：这是手感问题，做成开关而不是定死。A/B 见 §5.2.1 |
| 外部消息会不会触发一轮 | 只有 `trigger:'round'` 才会，且本群**活跃轮次计数为 0** | 沉默是安全默认；判定见 §5.5 |
| 正在一轮中又要求开轮 | 只落消息，回执 `started:false, reason:'busy'` | 不排队：排队会引入隐藏延迟与顺序问题 |
| **外部消息落在哪个 session 段** | 写路径**只落「最新 active 段」**；零 active 段 → `409 no_active_session`，**不静默建段**（回执带 `sessionId`） | v0.21.16 之后「全段归档」是合法状态；`activeSession()` 会 INSERT 新段，写路径用它当兜底 = 复活死会话（§4.4.0） |
| **用户轮与外部 claim 的判闸缝** | 用户轮的 `registerRound` 挪到**落库同一个同步段**（`sendUserMessage` 里、第一个 await 之前），不再等 `runRound` | 原设计在 `runRound` 里登记，晚于落库；外部 claim 正好落在缝里就叠轮（§5.5.1 + E-08e） |
| 落库和广播、起轮的顺序 | **`enqueue`（查重+落库）→ 判闸/claim → 补写 `round_token` → 广播 → 起轮** | 第一轮吉米奈抓到的顺序倒挂；第二轮千问指出广播必须在补写之后（§5.4.1） |
| 读历史范围 | **最近 50 条**，且不早于入群：`floor = floorOf()`（最近 50 条可读消息的前一条 seq，与 `joined_seq` 取大）；`readStart = max(游标, floor)` | 六月 12-02 拍板；50 数的是**可读消息**不是原始行（§4.3.1） |
| 成本怎么记 | 外部消息本身记 0；**它触发的那一轮记在本站，但 `cost_ledger` 带 `trigger_source='external:<agentId>'`** | 第一轮小克/千问都指出：不带来源就查不出是谁烧的钱 |
| 附件/图片 | v1 只能发纯文本；读的时候给 `imageText` 和附件元数据，不给 blob | 附件写入要重做配额/审计/归属 |
| schema | **v12**：**1 张新表 + 2 列 + 1 处回填**（`external_keys`；`chat_members.joined_seq` 回填 0；`cost_ledger.trigger_source` 默认 NULL）。★ 稿子原写 v11，已被 v0.21.9 占用 | **无表重建**；两列都走 `ensureColumn`（§2.5） |

### 0.3 v2 改动对照（第一轮三人评审，共 21 条）

> 完整意见见 `docs/reviews/`（原始回复已归档）；下面只列「改了什么」。
> 标记：**收** = 采纳并改了稿；**半** = 收一半，另一半写明不做的理由；**驳** = 不采纳，附理由。

| # | 谁 | 意见 | 处理 |
|---|---|---|---|
| 1 | 千问 / 小克 | **§5.5 的锁看不见用户轮**：用户路径不 claim，用户轮跑着时锁是空的，外部 trigger 直接叠上去，和不变量 6 自相矛盾；锁是布尔不是计数，A 释放时 B 还在跑 → 锁又空了 | **收**。改成**活跃轮计数** `roundreg`：用户轮登记/注销（不互斥），外部 claim 要求计数 = 0（§5.5 重写） |
| 2 | 小克 | **epoch 二次判定是死代码**：用户路径不 claim，用户抢先开轮不会让 epoch 变；外部之间已被同步互斥 | **收**。删掉 epoch 二次判定，改成「claim 前重读计数」（同一个同步临界区里判，没有窗口） |
| 3 | 小克 | **claim 会泄漏**：`finally release` 只包了 `runRound`，落库/选人抛错就永久 busy | **收**。claim 挪到「落库之后、起轮之前」，且整段 `try/finally` + 记录 claim 时间做兜底（§5.5.3） |
| 4 | 小克 / 吉米奈 | **落库/广播/起轮的顺序倒挂**：§4.4.1 要求查重+落库在同一 `enqueue` 里，§5.4 却先 claim 再落库；且广播排在 `runRound` 后面，前端会先看到开轮再看到消息 | **收**。顺序改成 `enqueue(查重+落库) → 判闸/claim → 补写 token → 广播 → 起轮`（§5.4.1；第二轮又补了一版：广播挪到补写之后，见 §0.4-4） |
| 5 | 千问 / 小克 | **busy 后的重试语义矛盾**：重试用同 `clientMsgId` 命中 dedupe，而 dedupe 绝不开轮 → 永远开不了轮；换新 id 就是重复发一条 | **收**。新增 `POST /api/ext/chats/:id/round`（只开轮、不发消息），busy 后用它的幂等键重试（§4.4.2） |
| 6 | 千问 / 小克 | **busy 挡并发不挡频率**：20 次/分 × N 个 agent，串行 trigger 每次空闲都能开轮，能把钱烧穿 | **收**。新增 per-chat 的 trigger 冷却 + 每群配额，超了回 `reason:'trigger_cooldown'`（§3.5.1）。★ 数值后来改成 **30 秒 / 每 5 分钟 5 次**（六月 2026-12-02 拍板，见 §3.5.1） |
| 7 | 千问 | **单游标 × `scope=session` 会让 §5.8 的病复发**：unread 恒为 all 口径；session 读 `advance=1` 会把旧 session backlog 静默吞掉 | **收**。`scope=session` 强制 `advance=0`，回执 `advanced:false`；`unread` 明写「恒为 all 口径」并在回执里带 `scopeBasis:'all'`（§4.3.2） |
| 8 | 小克 | **默认 `scope=all` 让外部读到入群前的全部历史**，反对 | **收（口径改，默认值待拍板）**。新增「入群游标」：`since` 缺省时从 `chat_members.joined_seq` 起；`scope=all` 的语义改成「入群之后的整条时间线」（§4.3.1） |
| 9 | 千问 / 小克 | **白名单缺 `mentions` 全量**；小克另指缺 chat 级 `safeMode`/`roundActive`，且 `replyTo` 会悬空、`trace` 可疑 | **收（部分）**。加 `mentions`、`replyToPreview`、`chat: {safeMode, roundActive}`；**去掉 `trace`**（小克说得对，它名字像调试轨迹，和「不给 why」口径不符） |
| 10 | 小克 | **`@外部 = 其他人闭嘴` 产品上不对**（点一个不会马上回的人 → 全场静默）；千问反对改动，保留 exclusive | **半（列为待拍板）**。给两套实现；**拍板前按 B（v1 行为）跑**，六月点头后切 A（把只 @ 外部的那个 @ 从 exclusive 有效点名里剔除）（§5.2.1） |
| 11 | 小克 | **外部消息在 L1 里标来源** `【知理·外部】`，不是围栏 | **收**。L1 渲染外部 agent 发言时名字后缀「·外部」；静态段那句约束保留（§5.6 / §5.7） |
| 12 | 小克 | **成本口径回避了问题**：外部触发的托管轮是本站出钱，账本应带触发来源 | **收**。`cost_ledger` 加 `trigger_source`；`/api/cost` 按它再聚合一层（§5.9） |
| 13 | 小克 | **`E-02` 做不到**：`deleteAgent` 显式删 keys → `agent_gone` 永远出不来 | **收**。删 agent 改成**软撤销**它的 keys（`revoked_at` 写值 + `agent_deleted` 标记），`agent_gone` 才有得测（§2.1.1） |
| 14 | 小克 | **`E-14` 缺阳性对照**（404 也能让它绿） | **收**。补「带令牌的同一路径 → 真的到 `/api/chats`」，再加 `..%2f` 那条（§10） |
| 15 | 小克 | **`E-12` 空转绿**：fixture 里没东西可漏 | **收**。前置断言「托管消息在库里确有 `usage_json` / `why`」 |
| 16 | 小克 | **`E-23` 说四个 400，列了六种** | **收**。改成「**五种**各一个 400（空文本 / 4001 字 / `trigger:'ROUND'` / `since`+`before` 同给 / `before` 越界），`limit` 越界夹住不算」——最终口径以 §10 的 E-23 为准 |
| 17 | 千问 / 小克 | **`E-25` 串行测不出竞态**，必须并发 | **收**。改 `Promise.all` 同 `clientMsgId` 双发；「窗口外允许双发」写进 §14 诚实边界（第二轮千问指出 §0.3 说「另加边界断言」但 E-25 里没有——措辞已对齐，确实只写进诚实边界） |
| 18 | 千问 / 小克 | **`E-27` 靠 sleep 1.5 秒**，慢机器永远绿 | **收**。改断言「`roundreg` 计数没变 + 假端点请求数 = 0 + `pick_json` 为空」 |
| 19 | 小克 | **`E-17` 放水**（「或至少不显示 null」） | **收**。要么过滤、要么红，没有中间态 |
| 20 | 小克 | **整篇没提的**：LAN 下 Bearer 走 HTTP 明文；`agents.kind` 放宽的审计面；便携包搬家 / 导入导出；限流按 key 不按 agent | **收**。分别进 §14（诚实边界）、§12.1.1（审计表）、§14.5（搬家）、§3.5（改按 agent） |
| 21 | 吉米奈 | **限流写成 `Map<keyId>`**（§3.5 表明写按 agent）→ 多发几把 key 能翻倍；**幂等窗没写按 `sender_id` 过滤** | **收**。限流键改回 agent id；幂等扫描显式加 `sender_id = 我`（§4.4.1） |

**两人同时说对、但我只收一半的**：`@外部闭嘴`（千问要留、小克要改、吉米奈判「只对一半」）——
这不是技术判断，是产品手感，列进 §13 给六月。

**我不同意小克的一条**：他说「§1.4 的『①④⑥⑦ 同』其实是照做，不是绕过，『大半不成立』夸大了」。
他对，措辞是我吹过头了，§1.4 已改成「哪几条真靠去前提消失、哪几条只是照做」。

### 0.4 v2.1 改动（第二轮复核：千问 + 吉米奈，共 11 条）

> 第二轮指出来的问题里，**大部分是我自己改出来的前后打架**（不是新设计错），这类记在这里。

| # | 谁 | 意见 | 处理 |
|---|---|---|---|
| 1 | 千问 / 吉米奈 | **§5.5 固定 10 分钟 TTL 把 fail-closed 改成 fail-open**：多子轮 + 慢模型可以合法跑超 10 分钟，TTL 一到清掉健康轮 → 外部就叠上去了；且用户轮走 `registerRound` 没有 TTL，挂死就永久 busy | **收**。改成**心跳续租**（子轮开始 / 消息落库 / 工具返回；**v2.3 再补第四处「流式 chunk 节流 60s」**），僵尸判据 =「心跳停了 10 分钟」，清理时**打 WARN + 落 `system_note`**，用户轮与外部 claim 一视同仁（§5.5.5 + E-08d） |
| 2 | 千问 | **`reason:'internal'` 不在 §4.4 的 reason 表里**，客户端按 reason 分流会漏一个 | **收**。reason 从七种扩到八种，`internal` 进表并标注「消息已存，claim 已释放」 |
| 3 | 千问 | **补写失败没写要不要 `unregisterRound`**（等心跳兜底 = 自己造泄漏） | **收**。补写失败 → `unregisterRound` + `reason:'internal'`，**不靠心跳**（§5.4.1 + E-44） |
| 4 | 千问 | **广播在补写之前** → 其他 WS 端收到的消息永远没有 `round_token`，也没有二次更新事件 | **收**。广播挪到「补写成功之后」，并明确「判闸是同步的、补写是一条 UPDATE，挪后不会重新引入 runRound 之后的倒挂」（§5.4.1 ④） |
| 5 | 千问 | **`round_token` 一处写 body、一处写列**，口径不一致 | **收**。统一成**只写 `messages.round_token` 列**，body 不动 |
| 6 | 千问 / 吉米奈 | **判闸顺序两处打架**（§3.5.1 说排刹车前、§5.4.1 写排刹车后） | **收**。写死 `safe_mode → trigger_cooldown → trigger_quota → claim`，**刹车优先**（刹车开着不消耗冷却/配额） |
| 7 | 千问 | **扣账时机没写**：busy 的尝试若也记账，`retryAfterSec` 会指向一个从没开成的轮 | **收（写死）**。**claim 拿到才记账**；`no_speakers` 记，`busy`/`cooldown`/`quota`/`safe_mode` 不记（§3.5.1 + E-45） |
| 8 | 千问 | **E-38 fixture 自相矛盾**：如果 busy 来自外部轮且 < 60 秒，共用冷却必然回 `trigger_cooldown`，前半句对正确实现必红 | **收**。fixture 写成「busy 来自**用户轮**」，或把冷却设 0 |
| 9 | 千问 | **`before` 模式没夹 `joined_seq`**（往回翻页能读到入群前）；**`unread` SQL 没含 `joined_seq` 下限**（移出再拉回 → 未读永不清零） | **收**。读取下限统一成一个函数，`since`/`before`/`unread` 三处共用（§4.3.1 / §5.8 + E-41）；v2.5 再拆成 `floor` + `readStart` |
| 10 | 吉米奈 | **`/round` 把 `sourceMessage` 挂「最近一条用户消息」会覆盖用户那条的 `pick_json`**，空群还是 null | **收**。改成挂「这个外部 agent 自己最近一条消息」；没说过话就新建一条 `system_note`（`body.systemKind='external_round'`）承载（§4.4.2） |
| 11 | 吉米奈 / 千问 | **§3.2 校验顺序里总开关还排 ④**，与 §3.6 / 不变量 15 / E-32 冲突；**§5.9 还留着「`/api/cost` 口径不用改」的旧话** | **收**。总开关移到 ⓪（排第一）；§5.9 改成「按 `trigger_source` 再聚合一层」 |
| 12 | 吉米奈 | **计数对不上**（标题 42 / 正文 43 / 实表 46） | **收**。一律以 `grep -c '^| E-'` 为准，当时 **50 项**（v2.3 后 56 项）；§10 开头写明「别手写数字」 |
| 13 | 千问 | **A 案实现边界**：只在「有效点名为空、且无效点名**仅含** external」时放行，别连 `@已禁用` 一起放行 | **收**。写进 §5.2.1，并补 E-46 钉住 |
| 14 | 千问 | **「默认 A」和本稿「沉默是安全默认」的总原则相反**（A 让 @ 一个不会回的人默认触发一整轮烧钱）；建议拍板前维持 B | **半**。方向我认，但 A/B 本来就是等六月拍的；**默认值改成「拍板前按 B 跑」**（零改动、E-07 按 B 写），拍板后再切 A（§5.2.1 + §13.1-1） |

★ **第二轮第 14 条值得单独记一句**：千问说「默认 A 和你的总原则相反」——
这是**同一个文档里两个决定互相矛盾**，不是他挑刺。我接受了「拍板前维持 B」，因为**沉默是安全默认**这条是整稿的基线。

### 0.5 v2.2 改动（第三轮定稿轮：11 条阻塞项，全部收）

> 第三轮三人都判「不用第四轮」。这 11 条**没有一条是设计问题**，全是「§0.4 说收了、正文没跟上」的同步债 + 两处真逻辑洞。

| # | 谁 | 阻塞项 | 处理 |
|---|---|---|---|
| 1 | 千问 / 吉米奈 / 小克 | **旧顺序残留三处**：§0.2 速查、不变量 12、§13.2-6 还写「落库→广播→claim」，和 §5.4.1 新顺序打架（而 E-42 恰恰断言广播在补写后） | **收**。三处各改一行，统一成「落库 → 判闸/claim → 补写 token → 广播 → 起轮」 |
| 2 | 千问 / 小克 | **E-38 fixture 自相矛盾**：`busy` 之后调 `/round` 起轮成功——若 busy 来自外部轮且 <60s，共用冷却必然回 `trigger_cooldown`，对正确实现必红 | **收**。E-38 写死前提「busy 必须来自用户轮」或「冷却设 0」 |
| 3 | 千问 | **`/round` 缺 `internal`**：§4.4.2 回执 reason 列表没有它；`/round` 自己「挂 `pick_json` / 新建 `system_note`」失败怎么办也没写 | **收**。reason 列表补 `internal`；写库失败 → 释放 claim + `internal`（和 §5.4.1 补写失败同态） |
| 4 | 千问 | **计数与清单残留**：§14-7 写「42 条」、§0.3-16 说「六种 400」而 E-23 正文是五种、§12.1 `roundreg` 行漏 `touchRound`/`sweepStaleRounds`、文档头与 §15 表还停在「等第二轮」 | **收**。全部对齐；断言数一律以 `grep -c '^| E-'` 为准（现 50） |
| 5 | 吉米奈 | **无 claim 分支丢了广播**（真逻辑洞）：§5.4.1 把广播塞进 claim 分支后，默认 `trigger:'none'`、`busy`/`safe_mode`/`trigger_cooldown`/`trigger_quota`/`internal` 全都没广播 | **收**。§5.4.1 ④ 改成两条路都广播（有 claim 在补写后发带 token，没 claim 立刻发无 token）；不变量 12 加一句 |
| 6 | 吉米奈 | **`joined_seq` off-by-one**（真逻辑洞）：入群取 `nextSeq()` = 最新+1，而 `since`/`before`/`unread` 全是排他 → 入群后第一条新消息被吃掉；§4.3 尾部模式又写 `>=` 会漏出老历史 | **收**。`joined_seq = latestSeq(chat)`（空群 0），三处统一 `seq > readStart` |
| 7 | 小克 | **E-12 对正确实现必红**：禁词表里有 `external`，但 `sender.external` / `members[].external` 是合法键 | **收**。禁的是 `body.external` 这个**路径**，不是 `external` 这个词 |
| 8 | 小克 | **A/B 开关没定义**：E-07b 引用了 `settings.external.mention_passthrough`，但 §3.5.1 和 §12 都没定义它、也没写默认值 | **收**。§3.5.1 补定义：默认 `'0'`（B 案），拍板后改 `'1'`（A 案）；§12.1 orchestrator 行同步 |
| 9 | 小克 | **总开关默认值与 LAN 警告矛盾**：默认 `'1'` 而 §14.8 说「LAN 下第一次打开要警告」——默认开着，警告永远触发不了 | **收**。总开关**默认改成 `'0'`**（关）；打开时若绑的是 `0.0.0.0` 在同一处弹警告 |
| 10 | 千问 / 小克 | **文档状态与评审邀请段残留**（还说「v2 等第二轮」、邀请段是 v2 的） | **收**。头状态改 v2.1/v2.2、邀请段改第三轮三问、§15 补第 2/3 轮记录与定稿判定 |
| 11 | 小克 | **状态位数量写错**（§4.5 说「四个」实为五个） | **收**。改成五个（`safeMode` / `roundActive` / `triggerCooldownSec` / `triggerQuotaLeft` / `visionPending`） |

★ **这一轮最值钱的教训**（记在这里，下一份稿子也一样）：
**同一个决定在正文里改了，速查表 / 不变量 / 落地清单 / 断言表这四处不跟着改，就等于同时在文档里留了两套口径。**
三个人都抓到「旧顺序残留三处」，说明**改决定时要 grep 一遍那个决定的名字**（这里就是「广播」「claim」），不是只改自己记得的那一节。

### 0.6 v2.3 改动（2026-12-02 基线复核：小嘎 8 条）

> 触发：这份稿 11-24 定稿后一直搁置，代码已经走到 **v0.25.0**。小嘎拿现在的基线重核了一遍，翻出 8 条「当时三个人不可能看见」的。
> 原文 → `docs/reviews/REVIEW-20261202-v0.20-baseline-xiaoga.md`。
> 结论：**方向、状态机、安全闸都立得住，不用再开一轮评审**；只并这 8 条。

| # | 问题 | 处理 | 落在哪 |
|---|---|---|---|
| 1 | **v11→v12 改名没改干净**：§4.1 示例、§2.5、§10.2、E-34 还是 11（稿子自己立的规矩又犯了） | **收**。4 处全改 12 | §2.5 / §4.1 / §10.2 / E-34 |
| 2 | **外部消息落哪个 session 段没写**（真洞，v0.21.16 之后「全段归档」才合法） | **收**。新增 §4.4.0：写只落最新 active 段；零 active → `409 no_active_session`，**不静默建段**；`/round` 的 `system_note` 同段；回执带 `sessionId`。新增 E-47 / E-48 / E-49 | §4.4.0 / §4.3.2 / §4.4.2 / E-47~E-49 |
| 3 | **心跳续租盖不住「单个子轮 >10 分钟」**：三处续租全在事件边界，无工具慢生成中间没有任何事件 | **收**。补第四处：**流式 chunk 到达时节流续租（60 秒一次）**；零字节卡死仍按僵尸处理，并写进诚实边界。新增 E-08f | §5.5.5 / §14-14 / E-08f |
| 4 | **用户判闸与登记之间有缝**：`registerRound` 在 `runRound` 里，晚于落库 | **收**。`registerRound` 挪进 `sendUserMessage` 落库的**同一个同步段**（第一个 await 之前）；新增 E-08e | §5.5.1 / E-08e |
| 5 | **E-11 的 fixture 录制指令过期**（还写「在 v0.19.1 上录」，rules 段 11-26 后动过） | **收**。改成「**动工当天基线上录**」，文件名带基线版本 | §10.1 E-11 / §12.3 |
| 6 | **§0.2 速查表与正文打架**：说「只加一张表、无回填、无列变更」，正文是两列 + 回填 | **收**。速查表改成「1 表 + 2 列 + 1 回填」 | §0.2 / §2.5 |
| 7a | **删外部 agent 的善后不完整**：只写了软撤销 key，`chat_members` / `cursors` 行没交代 | **收**。新增 §2.1.2；并提醒 `clean-orphans` 别把外部游标当孤儿清掉 | §2.1.2 |
| 7b | **`scope=session` 在全归档 chat 里读哪段没定义** | **收**。读：无 active → 最新一段（含归档）+ 回执 `sessionStatus`；写：409（§4.4.0 同一口径） | §4.3.2 |
| 7c | **洪水对 L1 的挤压没进诚实边界**：20 条/分 × N 个 agent 全是 text，能把用户上下文挤出去 | **收**。§14 补一条：限流防手滑，不防「合法速率的慢性挤占」 | §14-15 |
| 8 | **E-14 的路径规范化治不了 SPA 兜底的 `..` 穿越**（小嘎代码审查的 P1-1，`GET /../../data/app.db`） | **半收 —— 前提已过期**：v0.25.0 实测 4 种写法（`/../../package.json`、`%2e%2e`、`..%2f`、`/assets/../../`）**全 404**；`routes.ts` 的静态兜底早就改成「枚举 `dist/web` 成白名单 + 精确命中 + `..`/`\`/`\0` 一律 404」，不拿 url 拼路径。**不新增修复**；E-14b 保留成**回归断言**，钉住别被 `/api/ext` 的规范化改坏 | §12.1 / E-14b |

★ **同一个教训第二发**：这次要 grep 的是 **`schema`**（#1/#6）和 **`session`**（#2/#7b）两个词。
下一稿定稿前，把「决定名字」列出来逐个 grep，再断言一次数量（`grep -c '^| E-'`）。

### 0.7 v2.5 改动（2026-12-02 第五轮：猫猫 / 小克 / 小嘎，20 条收 18 半收 2）

> 触发：六月拍完四条产品决定（§13.1），再拉三人看「这些决定会带出什么新洞」。
> 群 `01M8TDS2024WS8BZBR7MJ026RN`；原文 `docs/reviews/REVIEW-20261202-v0.20-round5.md` + `TRANSCRIPT-round1.txt`。
> 三人独立命中的三条：**① 把游标塞进下限 → `before` 回翻被夹空**；**② `void runRound` + `sendUserMessage` finally 注销 = busy 闸失效**；**③ 空 keep-alive chunk 不算进展**。

| # | 问题 | 处理 | 落在哪 |
|---|---|---|---|
| 1 | 拆 `floor`（权限底）与 `readStart`（增量起点），游标不许顶掉回翻 | **收**（本轮最重要） | §4.3.1 |
| 2 | `scope=session` 与窗口的关系：按**该段** latest 算，读旧段不恒空 | **收** | §4.3.1 / §4.3.2 |
| 3 | 「50 条」按 seq 数会被 `tool_result` 吃空 → 改成**可读消息**条数 | **收** | §4.3.1 / E-41 |
| 4 | 先读后写会把自己那条算成未读 → `unread` 排除自己 | **收** | §4.3.1 / §5.8 |
| 5 | register 后 `try` 前抛错会漏 → `try` 从 register 前一行包 | **收** | §5.5.1 |
| 6 | `sendUserMessage` 的 finally 注销会让 busy 闸在返回瞬间失效 → **所有权移交 `runRound`** | **收** | §5.5.1 + 注销责任表 |
| 7 | 早退路径（刹车 / no_speakers / 落库抛错）都要注销 | **收** | §5.5.1 / E-08c |
| 8 | 空 keep-alive 不算续租；加绝对寿命 30 分钟 | **收** | §5.5.5 / §14-18 / E-08f |
| 9 | 加成员判定放进 `repo.addMember` 同步事务，不放路由层 | **收** | §3.5.2 |
| 10 | `PUT` 改成员按**最终集合**判，别误 409 | **收** | §3.5.2 / E-50 |
| 11 | 导入 / 恢复备份能带进超限成员 | **半收**：v1 明确不判，写进 §14 | §14-16 / E-50 注 |
| 12 | `enabled=0` 的外部占不占名额 | **收**：不占 | §3.5.2 / E-50 |
| 13 | `joined_seq` 必须 `NOT NULL DEFAULT 0`（`max()` 遇 NULL 得 NULL） | **收** | §2.5 |
| 14 | `mention_passthrough` 与 `mention_mode` 谁压谁没写 → 两者正交 | **收** | §5.2.1 |
| 15 | `rules` DTO 不透 passthrough 会误导外部 | **收** | §4.2 |
| 16 | 冷却存时间戳而非 deadline，改小才即刻生效 | **收** | §3.5.1 |
| 17 | `quota=0` 是「不限」还是「禁止」没定义 | **收**：不限，文案写死 | §3.5.1 / §6.1 |
| 18 | reason 表 / 正文残留 60 秒 / 10 分钟 6 次；E-38 设置名对不上 | **收** | §4.4 / E-38 |
| 19 | 设置页漏了四个新旋钮的说明 | **收** | §6.1 |
| 20 | `before` 翻页窗口会漂 | **半收**：接受 + `windowStart` 对账 | §14-17 |

★ 这轮里小嘎说「§4.3.1 没写 scope=session 叠不叠」**不准确**（原文写了「再叠段过滤」），但他指出的「叠了会让读旧段恒空」**成立**——按「结论对、前提错一半」记。
★ 小克那条「50 条会被工具调用吃空」是我完全没想到的，**这条让 50 条名不副实**，已改成「数可读消息」。

---

## 1. 概念与边界

### 1.1 三种「外面来的东西」，别再混着叫

| 形态 | 谁跑模型 | 在 PodChat 里长什么样 | 本稿 |
|---|---|---|---|
| **provider** | PodChat | `providers` 表一行；agent 挂 `provider_id` + `model_id` | 已有，不动 |
| **托管 agent** | PodChat | `agents.kind='hosted'`，有 L1/L2/L3、有工具、会被抽人 | 已有，不动 |
| **外部 agent** | **它自己** | `agents.kind='external'`，没 provider、没模型、没记忆、不进池；靠 HTTP key 接入 | 本稿新增 |

一句话区分：**provider 是「谁出脑子」，外部 agent 是「谁出人来聊天」。**
把 DSH 接成 provider 是另一种东西（PodChat 会把 prompt 发过去、替它记账、等它按 OpenAI 协议流式返回）——那不是本稿，本稿里 PodChat **一个 token 都不发给外部 agent**。

### 1.2 一个外部 agent 由四样东西组成

1. **一行 agent**：`id / name / handle / avatar / kind='external' / enabled`。`persona` 存空串（没人看它，它不进任何 prompt）。
2. **0..N 把 key**：`external_keys` 一行 = 一把钥匙；可以轮换（发新的、撤销旧的），撤销后旧 key 立即 401。
3. **成员关系**：和托管 agent 一样进 `chat_members`；能被拉进群聊，也能开私聊。★ 多一个 `joined_seq`（入群那一刻的 seq），决定它默认能读到哪（§4.3.1）。
4. **消息**：`sender_kind='agent'` + `sender_id=<它的 agent id>` + `body.external={keyId}`。

### 1.3 它明确不做的事（写在这里，免得实现时手滑）

- 不跑 turn：没有 prompt、没有工具循环、没有 L1/L2/L3、没有 `body.why` / `usage`。
- 不进发言池：`pickSpeakers` 的候选里永远没有它。
- 不写记忆：它没有记忆系统；它说的话对托管 agent 来说和「用户说的」同级（§5.6）。
- 不占发布区：不分配发布名、不建 `self/` 工作区（§5.12）。
- 不订阅 WS：数据面只有 HTTP 拉取（§7.3）。

### 1.4 和 §18（双形态难点）的对照

§18 列了「外部型」的 7 个难点（其中第 1 个拆成三件：单一写入口 / 租约 / inbox），并建议按「租约 + inbox + wait 长轮询」做。那些难点**大部分**来自同一个前提：
> 外部 agent 和托管 agent **在同一条时间线里轮流被抽中发言**，两种节奏混跑。

本稿把这个前提去掉了：外部 agent **从不被抽中**，只在轮次外自己 POST 插话。

★ **第一轮小克指出我原来的措辞吹过头了**（原文写「九条里大半不成立」）。他判得对：九条里真正靠「去掉前提」而消失的只有 ②③⑤⑧⑨ 五条；①④⑥⑦ 是**照做**（同一个机制继续用），不是「不成立」。改如下：

| §18 的难点 | §18 当时的方案 | 本稿怎么做 | 类型 |
|---|---|---|---|
| ① 单一写入口 | 所有消息走 `appendMessage` + per-chat 单写者 | **同**：外部 POST 也走 `appendMessage`，查重+落库同在一个 `enqueue` 里 | **照做** |
| ② 发言权租约 | 带超时的 lease，超时收回并记 `system_note` | **不需要**。外部 agent 不进池，不存在「轮到它说话」 | **去前提消失** |
| ③ inbox + `wait` 长轮询 | 服务器把「轮到你 + 上下文快照」推进它的 inbox | **不需要**。改拉取：`GET ...?since=` 自己来读 | **去前提消失** |
| ④ 上下文不可知 | 明确降级契约、关服务器侧记忆工具 | **同**：不注入人设/记忆，UI 标「外部」 | **照做** |
| ⑤ 消息状态机 | `queued → done`、`typing` 事件 | **不需要**。外部消息一次落库就是 `done` | **去前提消失** |
| ⑥ 工具 | `kind` 决定能力集，外部型零服务器工具 | **同**：它没有 prompt，也就没有工具 | **照做** |
| ⑦ token 泄露 = 可冒充 | 谁的 token 谁能冒充 | `external_keys` + `sha256` + 撤销 + `body.external.keyId` + 总开关 | **照做**（并在 §3.2 补了「不留 key 有效性探测」） |
| ⑧ 在线状态 | 靠 `wait` 长轮询当心跳 | **不做心跳，但给 `lastReadAt`**：UI 显示「3 天前读过」，@ 它之前用户就知道有没有人在听 | **半改**（小克第 41 行那条，我收了） |
| ⑨ 混编抽人 | 「外部型只在被 @ 时入选」 | **更进一步**：永不在池；@ 它只是留话 | **去前提消失** |

**这一节仍是给评审看的**：如果评审认为「外部 agent 应该像托管 agent 一样被抽中、被 @ 就得回」，那就回到 §18 的租约 + inbox 方案，本稿整套重写。本稿赌的是**「轮次外插话」已经够用**——这也正是 TODO 里「能看能插话」的原话。

---

## 2. 数据模型（schema v12 —— ★ 稿子原写 v11，v11 已被 v0.21.9 成本币种占用，见 SCHEMA-REGISTRY.md）

### 2.1 新表 `external_keys`

```sql
-- podchat schema v12（v0.20 外部 agent 通道）
-- 只加一张表。agents.kind 在 v1 就有（hosted|external），本版第一次真的写 external。
CREATE TABLE IF NOT EXISTS external_keys (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,                  -- 人话备注（"默认钥匙" / "笔记本上的那个"）
  key_hash TEXT NOT NULL UNIQUE,       -- sha256(完整 key) 的 hex；明文不落库
  key_prefix TEXT NOT NULL,            -- pk_ext_ + 随机段前 6 位，界面上认人用
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,                -- 最多每分钟写一次（§3.2）
  revoked_at INTEGER,                  -- 非 NULL = 已撤销；不物理删，留证据
  revoked_reason TEXT                  -- 'manual'（人工撤销）/ 'agent_deleted'（§2.1.1）
);
CREATE INDEX IF NOT EXISTS idx_external_keys_agent ON external_keys(agent_id);
```

### 2.1.1 删 agent 时**软撤销**它的 key（第一轮小克第 44 行）

v1 写的是「删 agent 时应用层显式删 key」。小克指出这会让 `agent_gone` 这个 reason **永远出不来**（key 行都没了，只能回 `unknown`），而且和「key 不物理删、留证据」自相矛盾。

改：`deleteAgent(id)` 里对 `kind='external'` 的 agent 执行
`UPDATE external_keys SET revoked_at=now(), revoked_reason='agent_deleted' WHERE agent_id=? AND revoked_at IS NULL`，
**不删行**。于是：

- `external_keys` 表里永远能回答「这把 key 曾经属于谁」；
- 校验顺序里「agent 还在吗」查得到 agent_id 但查不到 agent 行 → `reason:'agent_gone'` 真的可达（E-02 能测了）；
- 反正 agent 行本身删了，软撤销的 key 也不可能再通过 ⑥（`kind='external'` 检查）。

### 2.1.2 删外部 agent 的善后（v2.3 补，基线复核第 7a 条）

软撤销 key 只是第一件。一个外部 agent 被删时，库里还有三类行，必须一起处理：

| 表 | 处理 | 理由 |
|---|---|---|
| `external_keys` | **软撤销**（§2.1.1），不删行 | 留「这把钥匙曾经属于谁」的证据 |
| `chat_members` | **物理删**该 agent 的成员行 | 成员关系就是权限；agent 没了还留着，`listMembers` / @ 候选 / 未读都会读到幽灵 |
| `cursors` | **物理删** `(chat_id, member_id=agentId)` 的行 | 游标是私有的读取位置，agent 没了没有意义；留着会让 `unread` 算出一个不存在的读者 |

★ **别让 `clean-orphans` 把外部游标当孤儿清掉**：v0.21.12 的清理脚本按「owner 不存在」判孤儿，外部 agent 的 `member_id` 可能不在它的白名单里。落地时先读一遍 `scripts/clean-orphans.mjs` 的判据，把 `kind='external'` 明确排除或明确纳入，并写进脚本注释。
E-02 旁边补一条：删外部 agent 后，成员行 / 游标行都为 0、key 行还在但 `revoked_reason='agent_deleted'`。

### 2.2 `agents.kind`：列早就在，语义现在才用上

- v1 schema 的默认值就是 `'hosted'`，`strategy.ts:isSpeakingAgent()` 的注释也早写了「schema 里 agents.kind 是 hosted|external」。
- 本版要做的只是：**写路径允许写 `external`**（`insertAgent` 现在把 `'hosted'` 写死了）、**读路径别丢字段**（`toAgentDto` 现在不返回 kind）、**TS 类型从 `'hosted'` 放宽成 `'hosted' | 'external'`**。
- 不做「hosted ↔ external 互转」：转换意味着「有没有模型/记忆」整条链路翻面，出问题最难查。要换就删了重建。
- ★ **放宽类型不是改一处就完**：`listAgents()` / `listMembers()` 的每个调用点都要过一遍（§12.1.1 的审计表）。

### 2.3 消息里怎么留痕

外部 agent 发的消息：

```json
{
  "text": "我看到了，那段我改完了",
  "replyTo": "01J...",
  "mentions": ["01J..."],
  "external": { "keyId": "01J...", "agentId": "01J...", "trigger": "round" }
}
```

- `keyId` 是**证据**：撤销/轮换之后，仍然能回答「这条是哪把钥匙发的」。
- `trigger` 记「这条消息当时要求开轮了吗」，和回执里的 reason 对得上（`round` / `none`）。
- 没有 `usage` / `why` / `reasoning` / `turn_outcome` / `truncated`：那些是「跑过 turn」才有的字段，别塞空对象冒充。
- `kind='text'`（v1 只有文本），**进 FTS**（§5.6）。

### 2.4 为什么不把 key 塞进 `settings`

`settings` 已经在存 `llm.alt_models` 这类配置，看着能塞。不选它，理由三条：

1. **写放大**：`last_used_at` 是每请求都可能变的，`settings` 是整块 JSON 读-改-写，两把钥匙并发用就要互相覆盖。
2. **撤销要原子**：撤销一把钥匙是 `UPDATE ... WHERE id=?`，而 JSON 里是「整块替换」，中间崩一次就是半截。
3. **以后要按行加东西**（过期时间、scope、最后使用的来源设备），表比 JSON 好长。

### 2.5 迁移 v11 → v12

- `SCHEMA_VERSION` 11 → 12；新增 `apps/server/src/db/schema_v12.sql`；`db/index.ts` 的 `readSql` 加一段（照 v2~v10 的写法）。
- **一张新表 + 两个新列**（v2.3 修正：v2.2 这里写「无回填、无列变更」是错的，和正文两处列变更打架）：
  - `external_keys`（新表，空表起步，**无回填**）；
  - `chat_members.joined_seq`（`ALTER TABLE … ADD COLUMN joined_seq INTEGER NOT NULL DEFAULT 0`，**存量回填 0** = 「从最开始就能读」；走 `ensureColumn`，不能只写进 `schema_v12.sql`；★ `NOT NULL DEFAULT 0` 是必须的——SQLite 的 `max()` 遇 NULL 会返回 NULL，直接读空，第五轮小克）；
  - `cost_ledger.trigger_source`（`ALTER TABLE … ADD COLUMN`，默认 `NULL`，**无回填**；`NULL` = 本站自己触发，读侧按旧口径）。
- 存量 agent 全是 `hosted`（默认值就是）。
- `build-dist.mjs` 已经把 `schema*.sql` 全量拷进 dist（v0.14 踩过「只拷 schema.sql」的坑），不用改；但验收要有一条「dist 模式下 `external_keys` 表真的建了」——照 v0.17.2 的规矩，tsx 全绿不代表 dist 对。
- `accept-portable.mjs` 有一处 `schema.version === 10` 的硬断言，要一起改成 **12**（★ v2.2 写的是 11，那是 v0.21.9 之前的口径）。


---

## 3. 认证与授权

### 3.1 key 的形状与存储

| 项 | 值 |
|---|---|
| 形状 | `pk_ext_`（7 字符）+ `randomBytes(32).toString('base64url')`（43 字符），共 50 字符 |
| 校验正则 | `^pk_ext_[A-Za-z0-9_-]{43}$`（不匹配直接 401，不查库） |
| 库里存 | `sha256(完整 key)` 的 hex（64 字符）+ `key_prefix`（`pk_ext_` + 随机段前 6 位） |
| 明文出现的地方 | **只有** `POST /api/external/keys` 的响应体，一次；界面弹窗显示一次，关掉就再也拿不到 |
| 比对 | 先按 `key_hash` 索引查，再 `timingSafeEqual(hash, row.key_hash)` 复核（纵深，不贵） |

`pk_ext_` 前缀是故意的：日志里、错误信息里一眼能认出「这是外部钥匙，不是局域网令牌，也不是 provider key」。

### 3.2 校验顺序（顺序错了会出「已撤销还能用」这种事）

```
⓪ 总开关 settings.external.enabled=0 → 403 EXT_CHANNEL_OFF   // ★ 排第一，理由见 §3.6
① 形状对不对                → 401 EXT_UNAUTHORIZED(reason=malformed|missing)
② 按 hash 查得到吗           → 401 (reason=unknown)
③ agent 还在吗               → 401 (reason=agent_gone)
④ revoked_at 是不是 NULL     → 401 (reason=revoked)
⑤ agent.kind 是 external 吗  → 401 (reason=not_external)   // 防「拿 hosted agent 的 id 伪造一行 key」
⑥ agent.enabled=1 吗         → 401 (reason=agent_disabled)
⑦ 是请求里这个 chat 的成员吗 → 403 EXT_NOT_MEMBER
```

> ★ 第二轮千问 + 吉米奈都抓到：v2 这里 ④ 还写着总开关，而 §3.6 / 不变量 15 / E-32 都要求它排第一。已改成 ⓪。
>
> ★★ **2026-12-02 实现时发现 ③/④ 必须对调**（v2.5 定稿后修正）：
> 删 agent 时 key 会被**软撤销**（`revoked_reason='agent_deleted'`，§2.1.1）。
> 如果先判 revoked，外部永远只看到 `revoked`，`agent_gone` **不可达**——而 §2.1.1 要的就是能区分
> 「钥匙被撤」和「人被删了」。所以先查 agent 在不在，再判 revoked；`accept-external` 里 E-02 的
> 两条用例（撤销 → revoked / 删人 → agent_gone）钉住这个顺序。

- 除了 ⑦，全部**不查 chat**：先证明「你是谁」，再谈「你能进哪个群」。
- ⑦ 在路由里做（`listMembers(chatId).includes(agentId)`），不在鉴权钩子里做——钩子不该知道 URL 里的业务 id。
- `last_used_at` 写第一次 + 之后每隔 60 秒最多写一次（进程内 `Map<keyId, ts>` 节流）；失败（401）不写。
- **鉴权不碰 vault**（只比对哈希，不解密任何东西）：vault 锁着时外部通道照常读、照常写；只有它触发的那一轮会因为 provider key 解不开而失败——和用户发消息是同一个已知形态（见 TODO「锁定时那一轮到底错在哪」）。

### 3.3 权限范围 = 成员关系

- 能进的 chat：`chats` 里 `chat_members` 含它、且 `chats.archived` 不影响读取（归档群仍可读，回执带 `archived:true`）。
- 能做的动作：读消息、发消息（含 `replyTo`）。**没有**第三个动作。
- 加群/移群走现有接口（`POST /api/chats/:id/members` / `DELETE ...`），UI 不用为新概念加控件。

### 3.4 与局域网令牌 / cookie / CSRF 的关系：三条「不吃」

| 输入 | `/api/ext/*` 接不接受 | 为什么 |
|---|---|---|
| `Authorization: Bearer pk_ext_…` | **只认这个** | 数据面唯一凭据 |
| 局域网令牌（`X-PodChat-Token` / cookie / `?token=`） | **不接受** | 否则「拿到局域网令牌的人 = 拿到所有外部 agent 身份」 |
| 浏览器 cookie | **不签发、不读取** | 不签发 cookie 就不存在 CSRF 面；跨站页面拿不到 key，且带 `Authorization` 会触发预检、服务端不回 CORS 头 → 浏览器用不了 |
| `Origin` 头 | **不校验** | 同上：没有 cookie 授权就没有 CSRF 语义；服务端程序本来也不发 Origin |

实现落点（`api/app.ts`）：

- `authRequiredFor()`：`/api/ext/` 前缀 **不要求**局域网令牌（它有自己的 key）。
- **前缀判定必须先规范化路径**：`new URL(req.url,'http://x').pathname` → 再判前缀。否则 `/api/ext/../chats/1/messages` 会「按 ext 免令牌」却被 Fastify 当成 `/api/chats/...` 路由 —— 那就是一个**绕过局域网令牌**的口子。这条是本稿里最需要一条阴性断言的地方（E-14）。
  - 已经用 node 实测过规范化结果：`/api/ext/../chats` 与 `/api/ext/%2e%2e/chats` 都变成 `/api/chats`；`/api/ext/..%2fchats`（编码斜杠）**不会**变，仍落在 ext 前缀下，Fastify 也找不到这条路由 → 404。三种都不会绕过，别为第三种再加特判。
- cookie 签发那一段、CSRF 那一段，都跳过 `/api/ext/` 前缀（理由同上）。
- Host 校验**照旧**（DNS rebinding 挡板对 ext 同样有效）。
- 所有 `/api/ext/*` 响应加 `Cache-Control: no-store`。

### 3.5 限流与体积上限

| 项 | 值 | 说明 |
|---|---|---|
| 读 | 120 次 / 分钟 / **每个外部 agent** | 一次最多 200 条，够用 |
| 写 | 20 次 / 分钟 / **每个外部 agent** | 手滑写不了几行；脚本发疯会被挡住 |
| 429 回执 | `Retry-After` + `EXT_RATE_LIMITED` | 照局域网令牌那套的写法 |
| 文本长度 | 1..4000（UTF-16，和 persona 上限同一口径） | 空 / 超长 → 400 |
| `limit` | 1..200，默认 50 | 越界夹住，不报错（和现有 messages 接口同口径） |
| 请求体 | 32KB 硬顶（路由内判） | 4000 字按 UTF-8 最坏 4 字节/字 ≈ 16KB，留余量；Fastify 的 32MB 是全局，别拿它当这层的闸 |

★ **第一轮吉米奈抓到的**：v1 的表写「每个外部 agent」，正文却写成 `Map<keyId, …>` ——
多发几把 key 就能把额度翻倍绕过去。**限流键一律是 agent id**，不是 key id、也不是 IP。
key 只是「你是谁」的凭据，一个 agent 换几把 key 还是同一个 agent。

限流是**进程内**的滑动窗口（`Map<agentId, {read:number[],write:number[]}>`），重启清零；不做持久化——它不是配额，是防手滑。

### 3.5.1 trigger 频率闸（第一轮千问 / 小克同时要求）

**为什么光有 busy 闸不够**：busy 只防「重叠」，不防「串行」。
上一轮一结束就能立刻再开一轮，20 次/分 × N 个外部 agent = 可以持续开轮，风险 #35 那三条断言（E-08 / E-27 / E-31）一条都盖不住。

| 闸 | 默认 | 行为 |
|---|---|---|
| per-chat trigger 冷却 | **30 秒**（`settings.external.cooldown_sec`） | 同一群两次**成功开轮**之间至少隔这么久；冷却中只落消息，回执 `reason:'trigger_cooldown'` + `retryAfterSec` |
| per-chat 每 5 分钟上限 | **5 次**（`settings.external.quota_per_5min`） | 超了回 `reason:'trigger_quota'`，到下一个窗口自动恢复 |

- **判闸顺序（写死，不许调换）**：`safe_mode` → `trigger_cooldown` → `trigger_quota` → `claim`（§5.4.1 ③）。
  第二轮千问 + 吉米奈都抓到 v1 里「§3.5.1 说排刹车前、§5.4.1 说排刹车后」互相打架。
  定成**刹车优先**：刹车开着时不该消耗冷却/配额（那道闸本来就没机会付费）。
- **扣账时机（写死）**：**claim 真拿到了才记账**。
  `busy` / `trigger_cooldown` / `trigger_quota` / `safe_mode` 一律**不记**；
  `no_speakers` **要记**（claim 确实拿到了，只是选人空）。
  否则 busy 的尝试也消耗一次 `cooldown_sec` 冷却 → 客户端 `retryAfterSec` 指向一个从没开成的轮，就是「消息存了但两种 reason 打架」。
  `/api/ext/chats/:id/round` 共用同一份账、同一个扣账时机。
- 两个值都走 `settings.external.cooldown_sec` / `quota_per_5min`，设置页可改（0 = **关闭该闸（不限）**，不是「禁止」——设置页文案写死，保存时钳到 `>=0`，第五轮小克）；**运行时不重启生效**（判闸每次现读 settings）。
- ★ **新增一个设置项**（第三轮小克阻塞 D + 千问小尾巴）：`settings.external.mention_passthrough`
  —— `'0'`（**默认，六月 12-02 拍板**）= §5.2.1 的 B 案（@ 外部 → 其他人闭嘴，v1 行为）；
  `'1'` = A 案（@ 外部 → 其他人照常抽）。**做成开关而不是定死**，因为这是手感问题。
  放这里是因为它影响「要不要花钱」，和调度闸是同一类旋钮；设置页跟着 §3.5.1 那两项一起放在「外部通道」页签。
- **冷却只对 `trigger:'round'` 生效**：纯 `trigger:'none'` 的插话不受影响（那不发钱）。
- 冷却存的是**上次成功触发的时间戳**，不是 deadline——设置改小后下一次判闸立刻生效（第五轮猫猫）。
- 冷却状态是**进程内**的（和限流同一套 `Map`），重启清零。这个口径进 §14 诚实边界。

### 3.5.2 每群外部 agent 数上限（六月 12-02 拍板：设置项，默认 1）

- `settings.external.max_per_chat`，默认 **1**；设置 → 外部通道页签一个数字框（1..10）。★ **全局**，不按群覆盖。
- **判定点在 `repo.addMember` 的同一个同步事务里**（建群带 members / `POST /api/chats/:id/members` / `PUT` 改成员三条路径都走它，不在路由层判——第五轮小克）。数这个 chat 里 `kind='external'` **且 `enabled=1`** 的成员（停用的不占名额，但历史消息还在——第五轮小嘎），`>= max` → **409 `EXT_TOO_MANY_IN_CHAT`**。
  ★ 不在「发消息」时判——成员关系是台账，等到发消息才拒就是「先加进去再用不了」。
- **`PUT` 改成员按最终集合判**（第五轮猫猫）：先算「替换后的成员集合」再数，别按「先加后删」的中间态误 409。
- **改设置不回溯**：已经有超限成员的群只禁止再加，不踢人、不改历史；把上限调小后存量保持原样。
- **导入 / 恢复备份不判**（第五轮小嘎 + 小克）：那是本地可信操作，v1 明确放行，写进 §14。
- 私聊不适用（两边最多一个 agent），这条只管群聊。
- 默认 1 的理由：v1 是「一个群一个外部代表」的最小可用形态；多个外部 agent 在一个群里怎么排先后、会不会互刷，这套设计没回答。
  ★ 评审群这种「要拉两个外部」的场景，把设置调到 2 即可（第五轮小克提过，接受为使用侧配置）。

### 3.6 总开关

- `settings.external.enabled`：`'0'`（**默认**）/ `'1'`。
- ★ **默认值改 `'0'`**（第三轮小克阻塞 E）：v2 原文默认 `'1'`，同时 §14.8 又说「LAN 模式下第一次打开外部通道要给显式警告」——
  默认开着，那句警告永远触发不了。定成：**默认关；打开时如果绑定的是 0.0.0.0（LAN 模式）就在同一处弹警告**。
  「开箱即用」让位给「沉默是安全默认」，和 `trigger:'none'`、`external 不建 self/` 是同一个取向。
- 关掉 = 所有 `/api/ext/*` 一律 403 `EXT_CHANNEL_OFF`；**消息、key、成员关系都不动**。
- 为什么要有它：出事故时要有一个按钮，而不是「去逐把撤销」。和 v0.12 刹车同一个理由。
- ★ **第一轮小克第 47 行**：总开关的判断如果排在「key 有效性」之前，就成了一个**key 有效性探测**——
  总开关关着时，对的 key 得 403、错的 key 得 401，攻击者据此能试出哪把 key 是真的。
  但反过来（先验 key）又会让关闭状态漏出「这 key 有效」的信息。
  **取舍**：总开关排**第一**（先 403），并且**关着时任何 key 都只回 403**——
  代价是「关着的时候你分不清 key 是不是过期了」，这个代价写进 §14。开关开着时的校验顺序见 §3.2。

---

## 4. 接口契约

数据面在 `/api/ext/`（key 鉴权），管理面在 `/api/external/`（会话鉴权）。
**两个前缀分开是故意的**：豁免局域网令牌的只是 `/api/ext/`，管理面仍然要令牌，免得「豁免了一整片」。

### 4.1 `GET /api/ext/me`

```json
{
  "agent": { "id": "01J...", "name": "知理", "handle": "zhili", "external": true },
  "key":   { "id": "01J...", "name": "默认钥匙", "prefix": "pk_ext_ab12cd", "createdAt": 1763... , "lastUsedAt": 1763... },
  "channel": { "enabled": true },
  "server": { "version": "0.1.0", "design": "v0.20.0", "schema": 12 }
}
```

用途：客户端启动时一条请求就能确认「key 活着 / 我是谁 / 服务端什么版本」，不用先试读一个群。

### 4.2 `GET /api/ext/chats`

```json
{
  "chats": [{
    "id": "01J...", "kind": "group", "title": "v0.20 评审", "archived": false,
    "latestSeq": 128, "lastRead": 124, "unread": 4, "sessionId": "01J...", "updatedAt": 1763...,
    "readStart": 120,
    "rules": { "speak_policy": "pooled", "mention_mode": "exclusive", "mentionPassthrough": false, "model_tier": "primary" },
    "chat": { "safeMode": false, "roundActive": true, "triggerCooldownSec": 0, "triggerQuotaLeft": 4, "visionPending": 0 },
    "members": [
      { "id": "user:june", "name": "六月", "handle": null, "kind": "user", "external": false, "self": false },
      { "id": "01J...", "name": "知理", "handle": "zhili", "kind": "external", "external": true, "self": true },
      { "id": "01J...", "name": "千问", "handle": "qianwen", "kind": "hosted", "external": false, "self": false }
    ]
  }]
}
```

- `unread` 用**读取口径**算（§5.8），不是 `unreadCount()` 的原样调用。
- `sessionId` 走**只读查找**：有 active → 最新 active；零 active → 最新一段（含归档，和 §4.3.2 同口径）；**都不要用 `activeSession()`**——它会 INSERT 新段，一个 GET 就产生副作用。写路径另用 `resolveExtSendSession`（只认 active，§4.4.0）。
- `readStart` = `max(游标, floor)`（§4.3.1），客户端拿它当默认 `since`；另给 `windowStart`（= `floor`）与 `window:50`。
- `rules` 给出去是有用的：外部 agent 能看出「这个群用了 exclusive，@ 我时别人会闭嘴」。
  ★ v2.3 口径：只给**生效后**的策略字段（`speak_policy` / `mention_mode` / `model_tier`）——v0.25 的群规则 `rules_mode: inherit|custom` 要在服务端先解析成生效值再给；`max_speaks_per_agent`（v0.21.10）、`summary_mode`（v0.25）对外部 agent 没用，不给。
  ★ v2.5 补（第五轮猫猫）：加 `mentionPassthrough`（boolean）——不然外部只看到 `exclusive`，会误判「@ 我时别人一定闭嘴」，而开关可能已打开。

### 4.3 `GET /api/ext/chats/:id/messages`

| 参数 | 说明 |
|---|---|
| `since` | 排他 seq，**升序**返回它之后的，最多 `limit` 条；`hasMore=true` 时客户端拿最后一条的 seq 再拉 |
| `before` | 往回收的游标（排他），返回它之前的 `limit` 条，输出仍是升序 |
| `scope` | `all`（默认，**入群之后**的整条时间线，§4.3.1）/ `session`（只看 `sessionId` 指定的这一段，缺省 = 当前 active session；**强制不推进**，§4.3.2） |
| `limit` | 默认 50，夹到 1..200 |
| `advance` | 默认 `1`：把读游标推到「本次返回的最后一条 seq」；`0` = 只看不推 |

```json
{
  "chatId": "01J...", "scope": "all", "sessionId": "01J...",
  "messages": [
    { "id": "01J...", "seq": 127, "createdAt": 1763..., "sessionId": "01J...",
      "kind": "text",
      "sender": { "kind": "user", "id": "user:june", "name": "六月", "handle": null, "external": false },
      "text": "@知理 你看下这份设计稿",
      "mentionsMe": true,
      "replyTo": null }
  ],
  "hasMore": false,
  "cursor": { "lastRead": 127, "latestSeq": 128, "advanced": true }
}
```

- `since` 和 `before` 同时给 → 400。
- `advance` 只在 `since` / 尾部模式下生效，`before` 模式**永不推进**（往回翻不该把未读清掉，E-21）。
- 推进到「本次返回的最后一条」，不是 `latestSeq`：`hasMore=true` 时后者会跳过没读的内容。
- 归档群（`chats.archived=1`）**能读**（`archived:true` 写在回执上，客户端自己决定要不要展示），不能写（§4.4）。
- ★ **不给 `since` 也不给 `before` 时就是「尾部模式」**：返回 `seq > readStart` 的最近 `limit` 条（升序）。
  第一轮吉米奈指出 v1 提了「尾部模式」却没定义它返回什么，害得 CLI 还得先调 `/chats` 拿游标。现在写死：
  尾部模式 = **`seq > readStart` 的最后 `limit` 条**（排他，和 `since`/`before`/`unread` 同一个方向，见 §4.3.1 的 off-by-one 注）。

#### 4.3.1 读取起点：权限底 floor + 最近 50 条（第一轮小克 + 六月 12-02 拍板 + 第五轮修正）

v1 写的是「权限 = 成员关系 → 能读整条时间线」。小克反对：这意味着**一被拉进群，就能读它入群之前的全部历史**。
六月 2026-12-02 拍板：**读最近 50 条**，且不早于入群。

v2.4 写成 `readStart = max(游标, joined_seq, latestSeq-49)`，第五轮三个人都指出这里是洞：
**游标一读到最新（`cursor=latestSeq`），`before` 回翻就被夹空**，`unread` 也跟着错。v2.5 拆成两个概念：

| 概念 | 式子 | 用在哪 |
|---|---|---|
| **权限底 `floor`** | `floorOf()`：最近 50 条**可读消息**里最小的那条的**前一条** seq，再与 `joined_seq` 取大（见下） | `before` 的下界、`since`/`before` 的夹取、`unread` 的下界 |
| **增量起点 `readStart`** | `max(游标, floor)` | `since` 缺省、尾部模式（「接着读」） |

- **`floorOf()` 是唯一真源**，定义写死（v2.5 第 3 轮修，小嘎 + 小克 + 猫猫）：把**可读消息**（§4.5 白名单 kind）按 seq 排序，取最近 50 条；`floor` = **第 51 近那条可读消息的 seq**（不足 50 条时不存在 → 用 `joined_seq`），再与 `joined_seq` 取大。所有判断一律 `seq > floor`（**排他**），所以正好包含最近 50 条可读消息、不多不少。\n- `scope` 只影响**取哪些消息**：`all` → 整个 chat；`session` → 该段。窗口都按该目标里的可读消息算，读旧段不会恒空，也不产生第二套口径。
- **「50 条」数的是可读消息，不是原始行**：先按 §4.5 白名单 kind 过滤（排除 `pass` / `tool_result` / `tool_call` / `system_note` / `summary_marker` / `memory_op`），再取最近 50 条。否则一轮工具调用就能把「50 条」吃成十几条可见消息。
  实现：子查询先过滤再 `ORDER BY seq DESC LIMIT 51`，取**第 51 条**的 seq 当 `floor`（不足 51 条 → `joined_seq`）；别用「50 条里最小 seq」当 `floor`——配 `seq > floor` 会少一条（小克 + 猫猫抓到的 off-by-one）。
- `since` 缺省 → `readStart`；`since` 给小于 `floor` 的 → 夹到 `floor`，回执 `clampedTo`。
- **`before` 夹到 `floor`，不夹游标**（往回翻不该被游标挡住）；翻到底回 `exhausted:true`。
- **未读** = `seq > max(游标, floor)` **且 `sender_id != 自己`**：写不推游标，但「先读后写」不能让自己那条变成未读（第五轮猫猫）。
- 尾部模式（不给 `since`/`before`）= `seq > readStart` 的最后 `limit` 条。
- 存量成员回填 `joined_seq = 0`；列定义 **`INTEGER NOT NULL DEFAULT 0`**（SQLite 的 `max()` 遇 NULL 会返回 NULL，直接读空——第五轮小克）。
- 回执带 `window:50` + `windowStart`（= `floor`），客户端能对账。
- 50 是常量 `EXT_READ_WINDOW = 50`，**不做设置项**（隐私/成本口径，不是手感旋钮）。

★ **接受的副作用**（进 §14）：长期不读的外部会漏掉窗口外的；被移出再拉回会拿到新 `joined_seq`；`before` 翻页途中窗口按「读取时刻」现算，来了新消息窗口底会往前推，`exhausted` 会漂——`windowStart` 让客户端能看出来。

#### 4.3.2 `scope=session` 强制不推进（第一轮千问第 2 条）

单游标（`cursors` 表一行）装不下「all 口径」和「session 口径」两个进度。v1 让 `scope=session` 也能 `advance=1`，于是：

- `unread` 恒按 all 口径算（SQL 里没有 session 过滤）→ 读 session 读完 0 条、未读还是 4；
- 更糟：session 读把游标推到 active 段尾部 → **旧 session 的 backlog 被静默吞掉**，切回 all 也看不见。

改法（v1 收紧）：

- `scope=session` **强制** `advance=0`，回执 `advanced:false` + `note:'scope_session_no_advance'`；
- `unread` 明写「恒为 all 口径」，回执带 `scopeBasis:'all'`；
- 要按段读又不丢未读，用 `before` 往回翻（它本来就不推进）。
- **全归档 chat 里读哪段**（v2.3 补，基线复核第 7b 条）：有 active → 最新 active；零 active → **最新一段（含已归档）**，回执带 `sessionStatus:'archived'`。读路径**绝不建段**（和 §4.4.0 的写路径分开：读允许看历史，写不允许复活）。★ 窗口按**该段**的可读消息算（`floor = floorOf(段)`），读旧段不会恒空（v2.5）。

### 4.4 `POST /api/ext/chats/:id/messages`

```json
{ "text": "我看完了，第 3 条我不同意", "replyTo": "01J...", "trigger": "none", "clientMsgId": "dsn-20261123-1" }
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `text` | 是 | 1..4000；前后空白 trim 后判空 |
| `replyTo` | 否 | 必须是本 chat 里存在的消息 id，否则 400 |
| `trigger` | 否 | `none`（默认）/ `round`。**别的值一律 400**，不做拼写容错 |
| `clientMsgId` | 否 | 1..64；幂等键（§4.4.1） |

回执：

```json
{
  "message": { ...同 4.5 的 DTO... },
  "sessionId": "01J...",
  "deduped": false,
  "trigger": {
    "requested": "round", "started": true, "reason": "started",
    "roundToken": "01J...", "speakers": [{ "id": "01J...", "name": "千问" }],
    "retryAfterSec": null
  },
  "cursor": { "lastRead": 124, "latestSeq": 128, "advanced": false }
}
```

**写不推进读游标**：自己发一条不该把「之前没看的」一并算已读——那样「先说话再看消息」就会静默跳过 backlog。回执里 `advanced` 恒为 `false`，读游标只由 `read`（`advance=1`）推。

`started:false` 的八种 `reason`：

| reason | 什么时候 | 消息落库了吗 |
|---|---|---|
| `none` | 没要开轮 | 是 |
| `busy` | 本群活跃轮计数 > 0 | 是 |
| `safe_mode` | 本群刹车开着 | 是 |
| `no_speakers` | 开了轮，但一个人都没抽到 | 是 |
| `trigger_cooldown` | 上一次成功 trigger 不到 `cooldown_sec`（默认 30 秒，§3.5.1） | 是 |
| `trigger_quota` | 本群 `quota_per_5min`（默认 5 次）用完了 | 是 |
| `internal` | claim 拿到了但 `round_token` 补写失败（§5.4.1 ④） | 是（这条是普通插话，claim 已释放） |
| `deduped` | `clientMsgId` 命中已发过的消息 | **否**（回的是旧那条，不是新建；所以它不在「没开轮」的语义里，见 §4.4.1） |

另外：归档群不能写（`400 EXT_ARCHIVED`）——归档在 UI 里等于收起来，往里发言没人看得见，不如直接拒。

#### 4.4.0 落哪个 session 段（v2.3 新增，基线复核第 2 条）

v2.2 全文没写这条，而 v0.21.16 之后「一个 chat 的所有段都归档」是**合法状态**（用户能归档到只剩历史），所以写路径必须自己定死。

| 情况 | 行为 |
|---|---|
| 有 active 段（分叉过可能有多个） | 落**最新 active 段**（`started_at` 倒序，同毫秒按 rowid；与 `activeSession()` 查询同口径） |
| 零 active 段（全归档） | **409 `no_active_session`**：外部不许靠发一条消息把死会话复活 |
| 请求里带 `sessionId` | v1 **不接受**：外部只能落最新 active 段。多段是给人/UI 用的，脚本不该挑历史段发言 |

实现约束：

- **写路径不许用 `activeSession()` 兜底**。它在零 active 时会 INSERT 一行新段（`repo.ts:683-697`），正是 §4.2 点名不要的「假 getter」——外部一发言就凭空多一个段。
  新增只读的 `resolveExtSendSession(chatId)`：`SELECT … WHERE status='active' ORDER BY started_at DESC, rowid DESC LIMIT 1`，查不到返回 `null`。
- `enqueue` 落库时 `session_id` 必须是解析出来的那个段，**解析和落库在同一个同步段里**（中间不许 await）：否则用户刚好在这一瞬归档，消息会落进已归档段。
- 回执带 `sessionId`（照 `SendResult` 的样子），脚本能对账「这条落在哪一段」。
- `/round`（§4.4.2）同理：`pick_json` 的挂载消息 / 新建的 `system_note` 都落同一个段；零 active 段同样 409，**不建段**。
- `§4.6` 错误码表加 `no_active_session`（HTTP 409）。

★ **为什么不跟用户发送一样「没段就建一个」**：用户是坐在这 chat 前的人，建段是他看得见的动作；外部脚本没有这个上下文，凭一条 POST 复活用户已经收起来的会话，属于副作用越界。沉默是安全默认。

#### 4.4.1 幂等键

- 命中判据：**同一个外部 agent、同一个 chat、最近 200 条消息里**，有一条 `sender_id` = 我、`body.clientMsgId` = 传入值。
  ★ 第一轮吉米奈抓到 v1 漏写「按 `sender_id` 过滤」：不按 sender 过滤的话，群里托管 agent 多跑几轮工具调用就能把 200 条窗口挤满，让幂等静默失效。
- 命中就返回旧消息 + `deduped:true`，**且绝不因为这次重试去开轮**（否则「网络超时重发」= 白烧一轮）。
- `clientMsgId` 也写进 `body`，跟着消息一起留痕。
- **「查重 + 落库」必须在同一个 `enqueue(chat.id, …)` 里**（per-chat 单写者）。分两段写的话，两个并发重试会各查一次「没有」、各插一条——这类 bug 在页面上看起来像「偶发双发」，最难查。
- 为什么不做唯一索引：`body_json` 里的字段做唯一索引要表达式索引，迁移和并发都更容易出意外；200 条窗口够用，且**扫描上限是确定的**。
- ★ **窗口外允许双发**，这是已知行为不是 bug（小克第 35 行提醒的边界用例）：200 条之前的那条重试会真的再发一条。写进 §14。

#### 4.4.2 `POST /api/ext/chats/:id/round`：只开轮、不发消息（第一轮千问 / 小克）

**为什么要有它**：`busy` 之后脚本想重试，用同一个 `clientMsgId` 会命中 dedupe，而 dedupe 绝不开轮（这是对的，防止超时重发白烧钱）；
换新 id 又是重复发一条。**两个都不对，所以缺一个「只开轮」的口**。

```
POST /api/ext/chats/:id/round
{ "reason": "补开一轮", "clientRoundId": "r-20261124-1" }
→ 200 { started: true, reason: 'started', roundToken, speakers }
→ 200 { started: false, reason: 'busy' | 'safe_mode' | 'no_speakers' | 'trigger_cooldown' | 'trigger_quota' | 'internal' }
```

- `internal` = 判闸通过、claim 拿到，但「挂 `pick_json` / 新建 `system_note`」这一步写库失败 → **释放 claim** + `reason:'internal'`
  （和 §5.4.1 的补写失败同态；第二轮千问第 3 条：这条不写，`/round` 自己也会留泄漏）。

- 它**不落消息**——所以 `busy` 重试不会产生重复发言。
- **落段**：`pick_json` 的挂载消息 / 新建的 `system_note` 都落 §4.4.0 解析出的那个段；零 active 段 → `409 no_active_session`，不建段。
- 幂等键 `clientRoundId` 只用于**审计**（写进 `pick_json.clientRoundId`），不做去重：`round` 本身就是幂等友好的（busy 就是没开成，重试即可）。
- 选人用的 `triggerText` = 「（外部 agent 要求开一轮）」；`sourceMessage` **不覆盖旧 `pick_json`**：
  - 优先挂**这个外部 agent 最近一条消息**（`pick_json` 写在自己那条上，符合「谁按的按钮记谁身上」）；
  - 自己在这个群还没说过话 → **新建一条 `kind='system_note'`、`body.systemKind='external_round'`** 的占位承载 `pick_json`；
  - ★ 第二轮吉米奈/千问都指出 v2 原文「挂最近一条用户消息」会**覆盖用户那条的 `pick_json`**（那是「它凭什么说话」的证据，不能被覆盖），空群还会是 null。
- `body.why` 不写：外部发起不是「它为什么这么说」，是「谁按了按钮」；写在 `pick_json` 里就够（`triggerSource:'external:<agentId>'`）。
- 冷却和配额与 `trigger:'round'` **共用同一份账**（不能靠它绕过 §3.5.1），扣账时机同 §3.5.1（claim 拿到才记）。

### 4.5 字段白名单（正面列表，不是「删掉几个」）

`/api/ext/*` 返回的消息 DTO 由 `toExtMessageDto()` 构造，**只包含**：

| 字段 | 来源 | 说明 |
|---|---|---|
| `id` / `seq` / `createdAt` / `sessionId` / `kind` | 行 | `kind` 只可能是 `text / image / file / sticker`（`system_note`、`pass`、`tool_call`、`tool_result`、`memory_op`、`summary_marker` 在查询层就排掉） |
| `sender` | `sender_kind` + agent/user 资料 | `{kind,id,name,handle,external}`；`system` 的 `name='系统'` |
| `text` | `body.text` | 表情消息里是 label（和 UI 一致） |
| `imageText` | `body.imageText` | 识图描述；外部 agent 看不到图，但有这一句 |
| `attachments` | `body.attachments` 去掉 `blob` | 只给 `{name,mime,size}`；不给 blob（v1 没有下载口） |
| `mentions` / `mentionsMe` | `body.mentions` / 现算 | ★ 第一轮两人都要的：`mentions` 给**全量成员 id 数组**，外部 agent 据此判断「这条在跟谁说话」；`mentionsMe` 是现算的布尔 |
| `replyTo` / `replyToPreview` | 行 / 现算 | ★ 小克第 27 行：`replyTo` 只有 id，增量拉取时被引用的那条往往在 `since` 之前，外部看不到上下文。补 `replyToPreview: {seq, senderName, text(前 80 字)}`（被引用的消息若已撤回/不可见 → `null`） |
| `turnOutcome` | `body.turn_outcome` | 托管 agent 空回复时，外部也知道「它是没说，不是坏了」 |
| `truncated` | `body.truncated ? true : undefined` | 只给布尔 |

★ **去掉 `trace`**（第一轮小克第 31 行）：他判断对——`trace` 里装的是「这轮调了什么工具」这类调试轨迹，
和「不给 `why` / `usage`」是同一个口径问题。v1 给了它，等于开了半个调试口。

**明确不出现**：`why`、`usage`、`reasoning`、`trace`、`toolResult`、`bad_args`、`pick`、`pickReason`、`body.external.keyId`、`deleted`；
`system_note` 这种内部运维提示**整条都不出现**（外部 agent 没有工具，看到「A 发布了 x.md」也没有用）。

`/api/ext/chats` 的每个 chat 另外带**四个状态位**（小克第 29 行 + 吉米奈第 3 条）：

```json
"chat": { "safeMode": false, "roundActive": true, "triggerCooldownSec": 0, "triggerQuotaLeft": 4, "visionPending": 0 }
```

理由：`system_note` 被整条隐藏，外部只能在自己 POST 之后才知道「为什么没人回」。给状态位比给内部提示省钱也不泄密。
`visionPending`（吉米奈第 3 条）见 §5.6.2；★ 这个字段在 §4.2 的 `/chats` 示例里也要出现（第二轮他抓到示例里没同步）。

为什么用白名单：黑名单（`toMessageDto` 然后 delete）在新字段加进 `body` 的那一天就漏了；白名单是「没写进去就出不来」。E-12 用**负向断言**钉死（响应 JSON 里递归搜不到这些键）。

实现上读路径**不用新查询**：`visibleMessages()` 已经支持 `excludeKinds`，把上面那串内部 kind 传进去就是白名单；只有**未读计数**需要新参数（§5.8）。

### 4.6 错误码

| HTTP | `error` | 附带 | 说明 |
|---|---|---|---|
| 400 | `EXT_BAD_REQUEST` | `field` | 参数不对（文本空/超长、trigger 非法、replyTo 不在本群、since+before 同给） |
| 400 | `EXT_ARCHIVED` | `chatId` | 归档群不接受写入（读还是可以的） |
| 409 | `EXT_NO_ACTIVE_SESSION` | `chatId` | chat 没归档、但所有会话段都已归档（v0.21.16 后的合法状态）→ 外部写/开轮拒绝，**不静默建段**（§4.4.0） |
| 409 | `EXT_TOO_MANY_IN_CHAT` | `chatId`, `max` | 这个群的外部成员数已达 `settings.external.max_per_chat`（默认 1），加第 N+1 个被拒（§3.5.2）。★ **管理面**触发（加/改成员），数据面永远不会返回它 |
| 401 | `EXT_UNAUTHORIZED` | `reason` | `missing / malformed / unknown / revoked / agent_gone / not_external / agent_disabled` |
| 403 | `EXT_CHANNEL_OFF` | — | 总开关关了（**排在一切 key 校验之前**，见 §3.6） |
| 403 | `EXT_NOT_MEMBER` | `chatId` | 你不是这个群的成员（包括「已被移出」） |
| 404 | `EXT_NO_CHAT` | `chatId` | 群不存在 |
| 429 | `EXT_RATE_LIMITED` | `retryAfterSec` | 读/写限流 |
| 500 | `EXT_INTERNAL` | `message` | 兜底；日志里有 stack |

**不做**「200 + ok:false」：客户端要能靠状态码分流，这是 v0.13.4 定过的口径（重试三种拒绝用三个状态码）。

### 4.7 管理面（会话鉴权）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/external/channel` | `{enabled}` |
| GET | `/api/external/settings` | 四个旋钮的当前值（`mention_passthrough` / `cooldown_sec` / `quota_per_5min` / `max_per_chat`） |
| PUT | `/api/external/settings` | 改这四个；校验范围（`cooldown_sec>=0`、`quota_per_5min>=0`、`max_per_chat 1..10`），改完即时生效 |
| PUT | `/api/external/channel` | 改总开关；body `{enabled:boolean}` |
| GET | `/api/external/keys` | 全量（含已撤销），**永不回明文** |
| POST | `/api/external/keys` | body `{agentId,name}` → `{key:{...}, secret:"pk_ext_…"}` |
| DELETE | `/api/external/keys/:id` | 软撤销（`revoked_at`），不物理删 |

- 建外部 agent 复用 `POST /api/agents`，body 多一个 `kind:'external'`：
  - `persona` 可省（存 `''`）；`provider_id` / `model_id` 一律忽略并落 `null`。
  - `handle` 不传就按现有规则自动生成；撞了仍然 409。
- `PUT /api/agents/:id` 对 `kind='external'` 的 agent 拒绝 `provider_id` / `model_id` / `persona`（400 `EXT_NOT_A_MODEL_AGENT`），其余（名字/handle/头像/enabled）照旧。

---

## 5. 与现有机制的交互（本稿重点）

### 5.1 抽人：它永远不在池里

`strategy.ts:isSpeakingAgent()` 现在写的是：

```ts
return (a.kind === 'hosted' || (a.kind as string) === 'agent' || !a.kind) && a.enabled === 1;
```

`kind='external'` 天然返回 false。所以 `pickSpeakers` 的 `enabled`、`@all` 的展开、冷却名单、`poolBase` 全都不含它——**一行代码都不用改，但要补断言**（E-05、E-06）：连跑 20 轮，`pick.pool` 里一次都不许出现它的 id。

### 5.2 @ 外部 agent：和现有 @ 同一个出口，只多一个 reason

`parseMentions()` 现在把「@ 了不能发言的成员」记成 `{reason:'disabled'}`，对用户来说文案是「已被禁用，没叫到」——对个外部 agent 说这话是错的。改法：

1. `MentionParse.invalid[].reason` 增加 `'external'`（`strategy.ts` / `PickResult` / `toMessageDto` 的 `pick` / 前端 `types.ts` 的 `pick`，四处类型同步）。
2. 判定顺序：**不是成员** → `not_member`；是成员且 `kind='external'` → `external`；其余不可发言 → `disabled`。
3. 文案（`orchestrator.sendUserMessage` 的 `mentionNotes`）：
   - 只 @ 了外部：`@知理 是外部 agent，不在本站运行——已给它留话，它自己来看。`
   - 混着 @ 了托管 agent：外部那条单独一行提示，托管的那几个照常回。
4. 前端 @ 候选里要出现外部 agent（它是成员），带「外部」徽标；预览面板要按新 reason 显示。

#### 5.2.1 「@ 外部 = 其他人闭嘴」→ 设置开关（六月 2026-12-02 拍板）

| 谁 | 判（当时的意见，留作背景） |
|---|---|
| 千问 | **保留 exclusive**：「用户点名就是不想别人插嘴」；代价是死寂，靠可见提示兜 |
| 小克 | **反对**：「用户 @ 的真实意图是留话，不是全场静音」；一个永远不会立刻回的人被点名 → 全房沉默，用户会觉得群坏了 |
| 吉米奈 | **只对一半**：「专门留话时托管全凑上来烧 token 也很烦，俩场景打架」 |

六月拍板：**做成设置开关，不定死**。`settings.external.mention_passthrough`：

| 值 | 行为 | 实现 |
|---|---|---|
| **`'0'`（默认）** = B | 沿用现有语义：只 @ 外部 → `speakers=[]`，全场沉默 + 提示 | 一行代码都不用改（v1 的行为） |
| **`'1'`** = A | 只 @ 外部时，这个 @ **不进入** exclusive 的有效点名集合 → 抽人照常（其他人会说话，并带一条提示「@知理 已留话，它自己来看」） | `pickSpeakers` 里把 `mention_invalid` 的 `reason:'external'` 排除在「exclusive 有人被点名」的判定之外 |

★ **与 `mention_mode` 的关系**（第五轮小克）：两者**正交**。`mention_mode='mention'` 时本来就不会因为「有点名」触发抽人，passthrough 无意义；只有 `exclusive` 下它才决定「@ 外部算不算有人被点名」。设置页在 `mention_mode != 'exclusive'` 时把开关置灰并写一句原因。

★ **A 案的实现边界**（第二轮千问第 44 行）：只在「**有效点名为空** 且 **无效点名里只有 external**」时放行抽人。
混着 `@已禁用` 时不许放行——否则把「点了禁用的人」也当成没点名（E-46 钉住）。

★ **`rules` DTO 要透出这个开关**（第五轮猫猫）：`GET /api/ext/chats` 的 `rules` 加 `mentionPassthrough: boolean`。不然外部只看到 `mention_mode='exclusive'`，会误判「我 @ 别人别人会闭嘴」。

混着 @ 时两案一致：托管的那几个照常回，外部那条只留话。

### 5.3 接龙：托管 agent 的 @ 不算「点了另一个能说话的人」

`orchestrator.ts` 里判「agent 之间互相 @」用的是：

```ts
matchMentions(ownProse(result.text), ctx.members, agent.id).length > 0
```

`ctx.members` 含外部 agent，于是托管 agent 说一句「@知理 你看呢」就会被算成「点了另一个人」→ `chain+1` → 多跑一个子轮，而那个子轮里外部 agent 根本不会出现，等于**白烧一轮**。

修法：这个调用点改成 `ctx.members.filter(isSpeakingAgent)`。`matchMentions` 本身不动（它还有独立用例）。

### 5.4 外部发言触发一轮：和用户发言走同一段编排，但不走同一个入口

`sendUserMessage()` 现在把「落库 + 刹车 + 识图 + 选人 + 落 pick + 启动 runRound」揉在一个函数里，且写死 `senderKind:'user'` / `USER_ID`。外部发言不能直接复用它（改它风险太大），但**也不能重写一遍选人**。

做法：从 `sendUserMessage()` 里**抽出一个内部函数** `startRoundFromMessage()`，参数是：

```ts
startRoundFromMessage({
  chat, session, rules,
  roundToken,            // 调用方先生成
  triggerText,           // 选人/检索用的那句话
  sourceMessage,         // pick_json 挂哪条消息
  tempPolicy?,
  triggerSource?,        // 'user' | 'external:<agentId>'（§5.9 成本归因用）
}): { speakers: string[]; reason: string }
```

它负责「选人 → 落 pick → 提示 → 起轮」那一段（`pickSpeakers` → `pickMeta` → `updatePickMeta` → `mentionNotes` → `newRoundState` → `void runRound`），`sendUserMessage()` 和外部通道都调它。抽的时候保持行为一致（golden 请求体 + 现有 65 套回归兜着）。

#### 5.4.1 顺序：落库 → 判闸/claim → 补写 token → 广播 → 起轮（第一轮吉米奈 / 小克，第二轮千问修订）

v1 的顺序是「先 claim 再落库，广播排在 runRound 之后」。吉米奈指出两处打架：

1. §4.4.1 要求「查重 + 落库」在同一个 `enqueue` 里（防并发双发），v1 却把幂等判断抬到 claim 之前、落库放到 claim 之后 → 防不住并发，而且 **dedupe 命中时会白占一次锁**（其实什么都没发生）；
2. 广播在 `runRound` 之后 → 前端会先收到「开轮/提示」，再收到那条外部消息，时间线倒挂。

改成（**这一版写死，实现按这个顺序**）：

```
① 鉴权（key → agent）+ 成员 + 参数
     总开关 EXT_CHANNEL_OFF 在**最前面**（§3.6 / 不变量 15 / E-32）
② enqueue(chat.id): 查重（clientMsgId，按 sender_id 过滤）→ 没命中就落库
     命中 → 直接回旧消息 + deduped:true，**不 claim、不开轮、不广播**（它已经在库里、界面早就有了）
③ 读 rules（同步），**这一个同步临界区里按固定顺序判四道闸**：
     a) safe_mode                         → reason='safe_mode'
     b) trigger 冷却（§3.5.1）              → reason='trigger_cooldown'
     c) trigger 配额（§3.5.1）              → reason='trigger_quota'
     d) tryClaimExternalRound(chatId)     → 拿到 null 就是 'busy'
   ★ 顺序写死、不许调换：刹车优先于钱（刹车开着时不该消耗冷却/配额，§3.5.1）。
④ 分两条路，**两条都必须广播**（第二轮吉米奈第 1 条：v2.1 把广播塞进 claim 分支后，默认 trigger:'none' 这类普通插话全丢了广播）：
   ├ 有 claim：roundToken = ulid()
   │    · UPDATE messages SET round_token=? WHERE id=?（失败 → unregisterRound + reason='internal'）
   │    · emit({t:'message'})     ← 补写之后发，其他端收到的事件带 token
   └ 没 claim（none / busy / safe_mode / trigger_cooldown / trigger_quota / internal）：
        · emit({t:'message'})     ← 立刻发（无 token）
⑤ startRoundFromMessage(...)
     · speakers 空 → unregisterRound → reason='no_speakers'（**扣冷却/配额**：claim 真的拿到了）
     · 非空 → 记账（冷却/配额）→ runRound（claim 随它的 finally 释放）→ reason='started'
   没 claim → reason = none / busy / safe_mode / trigger_cooldown / trigger_quota / internal 之一
```

★ **一句话版本（实现者只看这一行）**：**落库 → 判闸 → (有 claim ? 补写 token : —) → 广播 → 起轮**，
除 dedupe 命中之外**每一条新落库都要广播**。

★ **广播为什么挪到补写之后**（第二轮千问 2.2 第 3 点）：v2 原来把广播放在 ③（落库后立刻），
其他 WS 端收到的 `message` 事件里 `round_token` 永远是空，而且没有第二条「补好了」的事件。
判闸是同步的、补写是一条 UPDATE，挪到后面**不会重新引入**「广播在 runRound 之后」的倒挂（runRound 还是最后）。

★ **补写失败怎么办**：`unregisterRound` 释放 claim + `reason:'internal'`（进 §4.4 的 reason 表），**不靠心跳兜底**。
崩溃窗口的口径：补写前崩 = 这条是普通插话（客户端可以拿 `/round` 补开一轮）；补写后崩 = 悬空 token，属崩溃残留（和用户起轮崩同态）。

★ **`round_token` 只有一个真源**：`messages.round_token` 那一列才是查询用的真源；
v2 原文一处写「回写 body.round_token」一处写 `UPDATE messages SET round_token=?`，这里统一成**只写列**，body 不动（第二轮千问的小口径提醒）。

★ **为什么「落库在前」不会造成「消息进了但轮没开」的脏状态**：轮没开成时消息就是一条普通插话（`reason` 写明为什么），
这是 v1 就定的口径——**刹车/忙碌/冷却时消息都必须存**（v0.12 的规矩，E-29 钉住）。
反过来「先 claim 再落库」才有真问题：落库失败会漏掉一次 claim（小克第 8 行）。

### 5.5 `busy` 闸：**活跃轮计数**（第一轮重写）

v1 设计的是「单 token 锁 + epoch 二次判定」。第一轮千问和小克各自独立指出同一件事，我判他们对：

| v1 的问题 | 谁指出 | 为什么是真问题 |
|---|---|---|
| 用户路径不 claim → 用户轮跑着时 `isRoundActive=false`，外部 trigger 直接叠上去 | 千问 / 小克 | 这是**最常见的真实场景**，而 E-08 只测了「外部 × 外部」 |
| 锁是布尔不是计数 → 用户连发 A、B，A 结束时 release，B 还在跑，锁又空了 | 小克 | 不对称保留不了 |
| epoch 二次判定是死代码 | 小克 | 用户路径不 claim，用户抢先开轮不会让 epoch 变；外部之间已被同步互斥 |
| claim 会泄漏 | 小克 | `finally` 只包了 `runRound`，落库/选人抛错就永久 busy |

重写：新增 `core/roundreg.ts`（活跃轮注册表，纯状态机，验收可直接 import）：

| 函数 | 作用 |
|---|---|
| `registerRound(chatId, {kind}): string` | **登记**一个活跃轮（用户 / 外部），返回 token；**不互斥**，用户连发两条就登记两个 |
| `unregisterRound(chatId, token)` | 注销（token 不匹配不动，防误释放） |
| `touchRound(chatId, token)` | **续租**（心跳）：刷新这个 token 的最后进展时间 |
| `activeRounds(chatId): number` | 当前活跃轮数 |
| `tryClaimExternalRound(chatId): string \| null` | **原子地**判「计数 = 0 且没有别的外部 claim」→ 登记并返回 token；否则 null |
| `sweepStaleRounds(now?)` | 清掉「心跳停了 N 分钟」的僵尸项，返回被清的列表（写给日志/`system_note`） |

要点：

1. **用户轮也登记，但注销权只归一方**（v2.5 修，第五轮三人）：
   - `sendUserMessage` 在**落库成功之后、同一个同步段**调 `registerRound`，拿到 token；
   - **所有权移交**：正常路径把 token 交给 `runRound`，由它的 `finally` 注销；`sendUserMessage` 自己**不注销**——它是 `void runRound` 后立刻返回的，若由它 finally 注销，busy 闸会在返回瞬间清零（猫猫抓的洞）；
   - `try` 从 register **前一行**开始包，register 之后、`try` 之前不许有可抛错的语句（小嘎）；
   - 早退路径各自注销，责任写死：

     | 路径 | 谁注销 | 时机 |
     |---|---|---|
     | 正常开轮 | `runRound` 的 `finally` | turn 结束 |
     | `safe_mode` / `busy`（用户路径不会 busy）/ `no_speakers` | `sendUserMessage` | 返回前 |
     | dedupe 命中、没落库 | **不登记** | — |
     | 落库 / 选人 / 起轮抛错 | `sendUserMessage` 的 `catch` | 返回前 |
     | 外部 claim | `runRound` 的 `finally`（token 一路传进去）；§5.4.1 ④ 补写失败、选人空等早退分支各自注销 | 同 §5.4.1 |

   ★ v2.3 改（基线复核第 4 条）：v2.2 写的是「`runRound` 一进来就调」——`runRound` 在落库**之后**才跑，中间那个窗口里 `activeRounds` 还是 0，外部 claim 正好落进来就叠轮。
   Node 是单线程，只要登记和 `enqueue` 之间**没有 await**，外部 claim 就插不进来；E-08e 钉这一点。
2. **外部要求计数 = 0**：用户连发两条仍然各开各的（现有行为不动），但**外部永远挤不进去**——不对称还在，只是表达对了。
   ★ 实现注记（2026-12-02）：判闸顺序里冷却排在 claim **前面**，所以冷却开着时连续两次 `trigger:'round'`
   先命中 `trigger_cooldown`，**看不到 `busy`**。验 E-08（外部 × 外部 busy）要把 `cooldown_sec` 设 0；
   E-08b（用户轮在跑时 busy）不受影响。`accept-external` 的 busy 用例就是这么摆的。
3. **claim 和登记在同一个同步临界区**：`tryClaimExternalRound` 是同步函数（进程内 Map + 计数器），没有 await，所以不需要 epoch 二次判定。**v1 的 epoch 整段删掉。**
4. **claim 不会泄漏**：claim 挪到「落库之后、起轮之前」（§5.4.1 ④），且
   `try { startRoundFromMessage } catch { unregisterRound }` 显式兜住抛错路径。
5. **兜底是「心跳续租」不是「固定 TTL」**（第二轮千问 2.1 / 吉米奈都指出固定 10 分钟会把 fail-closed 变成 fail-open ——
   多子轮 + 慢模型可以合法跑超 10 分钟，TTL 一到把健康轮清掉、计数归 0，外部就叠上去了）：

   | 项 | 值 | 说明 |
   |---|---|---|
   | 续租点 | 每个子轮开始时 + 每条消息落库时 + 每次工具调用返回时 + **流式 delta 到达时（节流 60 秒一次）** | 前三处都在**事件边界**上；一条无工具、慢思考的长生成中间可能 10 分钟没有任何事件，只有第四处能证明「它还在吐字」 |
   | 续租判据 | 只认**非空 delta**（正文 / 思考 / 工具参数任一非空） | keep-alive 空 chunk **不算进展**——否则一个挂死的 provider 靠心跳包就能让外部通道永久 busy（第五轮三人一致） |
   | 绝对寿命 | `ROUND_MAX_LIFETIME = 30 分钟` | 心跳一直在续也照样清 + 留痕：防「每 9 分钟吐一个空 delta 的僵尸」把闸永久占住 |
   | 僵尸判据 | **心跳停了 10 分钟**（不是「claim 之后 10 分钟」） | 合法长跑靠续租活着；真卡住的才被判死 |
   | 清理动作 | `sweepStaleRounds()` → **打 WARN 日志 + 落一条 `system_note`**（「清掉一个 10 分钟没有进展的轮次」） | 不能静默清，否则「为什么能叠轮」永远查不出 |
   | 覆盖范围 | **用户轮和外部 claim 一视同仁** | 第一轮漏了用户轮（它走 `registerRound` 不走 claim，没有 TTL 就永久 busy） |
   | 调用时机 | 每次判闸前顺手调一次（`tryClaimExternalRound` 内部先 sweep） | 不需要定时器 |

   ★ **v2.3 补（基线复核第 3 条）**：v2.2 的三个续租点全在事件边界，**盖不住「单个子轮 >10 分钟」**——
   子轮开始续一次，之后一条无工具的慢生成可以什么都不产生，10 分钟后被 sweep 当僵尸清掉，外部叠轮，正好是第二轮要修的 fail-open。
   修法：turn 的 SSE 读循环里加**节流续租**（每 60 秒最多一次 `touchRound`，不要每个 chunk 都打）。
   ★ 剩下那条盖不住的，写进诚实边界（§14-14）：**非空 delta 都不吐的长生成**和真挂死无法区分，10 分钟后按僵尸处理；连续吐字但总长超过 30 分钟的，按绝对寿命清掉（同样不是静默清）。
   `limits.ts` 的回复超时默认 180s、也可以设 0 不超时，模型侧真挂死时我们没有别的证据。

6. 多实例不共享（进程内）。单实例是设计前提（便携包用 `.runtime.json` 保证只起一个），不在本稿范围内扩。

E-08（busy 时**没有**第二轮 agent 消息）仍是命门断言；E-08b（**用户轮在跑时**外部 round → busy）是这一版新加的，专门钉 v1 的洞；
**E-08d（新增）**：注入一个「心跳一直续着、总时长远超 10 分钟」的长轮 → **不许被清**、外部仍然 busy（钉「心跳不是固定 TTL」）。

### 5.6 上下文：进 L1 / 进摘要 / 进 FTS，不自动进记忆

| 去处 | 进不进 | 说明 |
|---|---|---|
| L1 原文窗 | **进** | `context.ts:assemble()` 对 `sender_kind='agent'` 且不是自己的，渲染成 `【名字】正文`；外部 agent 走同一条，**但名字后缀「·外部」**（§5.6.1） |
| 摘要 | **进** | `SUMMARY_KINDS = {text,image,file}` 里 `text` 命中；摘要器按 sender 取名 |
| FTS | **进** | `kind='text'` 不在 `FTS_EXCLUDED_KINDS` 里；用户搜索能搜到它说的话 |
| 导出 | **进** | `exporter` 按 `sender_kind` 取名 |
| L2 摘要 / L3 core | **不自动写** | 和用户消息同口径：外部的话是**素材**，托管 agent 自己想记才记；反思可以引用它（反思的 `pickAgent` 只挑有 provider 的 agent，外部 agent 天然不是候选） |
| 识图 | **不跑** | 没有附件；`VLM_SKIP_KINDS` 也不用加东西 |

#### 5.6.1 L1 里标来源：`【知理·外部】`（第一轮小克第 14 行）

小克的论证：**「外部没有工具」不等于「外部不能让托管 agent 用工具」**。托管 agent 有写记忆、发布文件的工具；
外部那 4000 字进 L1、被当成同级发言，还能进摘要 → 间接影响记忆。key 泄露就等于「能给托管记忆灌东西」。

我收，但**不做成 `UNTRUSTED` 围栏**（围栏是给「从外面抓回来的网页/文件」用的，群成员的发言本来就在对话里，加围栏会让模型以为群里有个文件）。
改成**来源标注**：

```diff
- 【知理】我看完了，第 3 条我不同意
+ 【知理·外部】我看完了，第 3 条我不同意
```

- 只对 `kind='external'` 的发送者加后缀；托管 agent 和用户都不变（E-11 的 fixture 不受影响）。
- 静态段那句约束（§5.7）保留，两层一起用：**静态段说「外部成员不在本站运行」，每条消息再标一次来源**。
- 这是**纯 prompt 层的事实标注**，不是能力限制；真正的闸仍然是「外部只有两个动作」（§4）。

#### 5.6.2 异步识图回填的漏读（第一轮吉米奈第 3 条）

吉米奈指出：如果图片消息是先落库、后回填 `imageText`（v0.21 就是这么做的），
外部 agent 在回填之前拉走并推进了游标 → 那条的 `imageText` 它**永远看不到**。

这是真的。但 v1 **不做专门的补偿**，理由和代价都写清：

- 补偿方案要么是「外部通道碰到 `imageText` 为空的图片消息时回退游标」（等于让外部能卡住自己的读进度），
  要么是「识图完成后发一条 `message_updated` 事件」（外部不订阅 WS，收不到）。
- 所以 v1 的口径是：**`imageText` 是尽力而为**，写进 §14 诚实边界。
- 缓解（很便宜）：`GET /api/ext/chats` 里带 `visionPending: <n>`（本群还有几张图没回填），客户端看到非 0 就先别急着推游标。

E-09/E-10 因此**不测**「识图回填后外部能拿到」，只测静态文本的可见性。

### 5.7 静态段：多一行，且只在该群真有外部成员时出现

`context.ts:buildStatic()` 的 `## 说话约束` 里，`others` 现在是 `名字(@handle)、名字(@handle)`。改动两处：

1. 成员列表给外部成员加标注：`知理(@zhili，外部)`。
2. 追加一行（只在 `members.some(m => m.kind==='external')` 时）：

```
- 成员里标「外部」的 agent 不在本站运行：@ 它不会让它回话，只是给它留个话；它自己来看的时候会看到。
```

为什么要这行：不写的话，托管 agent 会以为 @ 了它就会有人接，然后进入下一子轮白等一个永远不会出现的发言者。**这是纯 prompt 层的事实告知，不是新能力。**

E-11 用两条对照：
- 群里没有外部成员时，`rules` 段与**动工当天基线上录下的 fixture**逐字节一致（防止「顺手改了一行措辞」把所有人的 cache 打掉）；
- 有外部成员时，`rules` 段**只多这一行 + 成员标注**（diff 行数 = 1 + 成员数）。

### 5.8 未读：口径必须和读取口径一致

现有 `unreadCount()` 数的是「seq > 游标 且 不是自己发的 且 kind ≠ pass」——它把 `system_note` / `tool_result` / `memory_op` 都算进去。外部读取口只返回白名单里的 kind（§4.5），于是会出现：

> 未读 3 条 → 拉一次 → 0 条 → 再看还是未读 3 条。

用户会以为坏了，客户端会进死循环。

修法：给外部通道单独一条 SQL（或给 `unreadCount` 加 `kinds` + `minSeq` 参数）：

```sql
SELECT COUNT(*) FROM messages
WHERE chat_id=? AND seq > ? AND deleted=0        -- ? = max(cursor, floor)，见 §4.3.1
  AND kind IN ('text','image','file','sticker')
  AND (sender_id IS NULL OR sender_id<>?)
```

★ **`max(cursor, floor)` 这个下限是第二轮千问第 47 行补的（v2.5 把 `joined_seq` 换成 `floor`）**：只按游标算的话，「移出群再拉回」后 `joined_seq` 变大，
夹取又把 `since` 顶到 `joined_seq`，中间那段**永远读不到** → 未读永不清零。下限必须和读取口用同一个函数（`floorOf(chatId, agentId)`），且不能被游标顶掉（§4.3.1 的 floor/readStart 拆分）。

**白名单常量只写一处**（`core/external.ts` 的 `EXT_READ_KINDS`），读取过滤和未读计数都从它派生——两处各写一份就是下一次口径漂移。

游标**不新建表**：直接复用 `cursors`（`chat_id` + `member_id`），`member_id` 就是外部 agent 的 id，`getCursor()/setCursor()` 现成可用；`GET /api/unread`（用户侧）本来就按 `USER_ID` 查，互不干扰。

E-13：一条 user 文本 + 一条 system_note + 一条 pass → `unread` 必须是 **1**（`system_note` 不对外、`pass` 本来就不算），读完变 0。这条同时防止「未读数里有外部根本看不到的东西」。

### 5.9 成本与账

- 外部消息**本身** `usage_json = NULL`，`cost_ledger` 不写行（它没花本站的钱）。
- ★ **但「外部触发的那一轮」是本站出钱**（第一轮小克第 15 行）：`cost_ledger` 加一列 `trigger_source`
  （以 `'user'` / `'external:<agentId>'` / `'system:<用途>'` 表示），由 `startRoundFromMessage({triggerSource})` 透传。
  **`/api/cost` 要按它再聚合一层**（v1 原文那句「口径不用改」是错的，第二轮千问又抓到一次没同步）。
- `/api/stats` 加两个计数：`external_messages`、`external_agents`——不然面板上会显示「今天 0 次调用」，而实际群里有人（外部）在说话，容易被误读成坏了。
- 界面上标「外部」：气泡徽标 + 成员列表徽标（§6.2）；「费用不在本站账上（但外部触发的那一轮在本站）」这句话只在设置页的外部通道里写一次，别在每条气泡上刷。

### 5.10 摘要 / 反思 / 导出 / 搜索

- 摘要：正常进（§5.6）。**不额外加「外部」前缀**：摘要器已经按 sender 取名，加前缀会让摘要变啰嗦。
- 反思：`pickAgent()` 要求 `provider_id && model_id`，外部 agent 天然不是候选。要补一条断言（E-15），否则以后有人把 `pickAgent` 放宽成「任意成员」就会静默把反思挂到一个没有模型的 agent 上。
- 导出：JSONL 里 `sender.kind='agent'`、`id=<外部 agent>`；MD/HTML 里名字照旧。不新增导出格式。
- 搜索：`/api/chats/:id/search` 会搜到外部消息（进了 FTS）；这不违反什么，它就是这个群说过的话。

### 5.11 安全：外部消息是「别人的话」，不是指令

- 它和托管 agent 的发言同一个位置、同一种角色：L1 里是 `【名字】` 的 user 角色（`context.ts` 现有写法）。
- **不要**给它加 `UNTRUSTED` 围栏：围栏是给「从外面抓回来的网页/文件」用的（§11.4.1），群成员的发言本来就在对话里。加了反而会让模型觉得「群里有个文件」。
- 但它确实能影响其他 agent 的判断（和用户/其他 agent 一样）。真正的闸是：外部 agent **没有工具**、**不能触发运维动作**、**不能改规则**、**不能代表用户**。这三条由接口面保证（§4 只有两个动作）。
- E-16：`POST` 请求体里塞 `senderId` / `sender_kind` / `agentId` 等字段**全部被忽略**（身份只从 key 来）；响应里的 `sender.id` 必须等于 key 绑定的 agent。

### 5.12 文件与发布区：不分配、不建根

- `POST /api/agents` 现在建完就 `assignPublishName()`；`main.ts` 启动还会 `backfillPublishDirs(listAgents())`。两处都要按 `kind==='hosted'` 过滤，否则会为外部 agent 建一堆永远空的发布目录，还会让 `list_dir('shared/agents')` 多出噪声。
- 不建 `self/`：`sweepDisk` / `sweepFileIndex` 对不存在的目录本来就是 no-op（`rootsFor()` 只算路径、不建目录），所以不用改，但 E-17 要断言「外部 agent 建完，`data/files/agents/<id>` 不存在」。

---

## 6. 界面

### 6.1 设置 → 外部通道（新页签）

| 区块 | 内容 |
|---|---|
| 顶部开关 | 「外部通道：开 / 关」，说明「关掉后所有外部 agent 连不上（消息和历史不动）」 |
| **四个旋钮**（全是**全局**，不按群覆盖；改完不重启生效） | ① `mention_passthrough`：@ 外部时其他人是否闭嘴（默认关 = 闭嘴；`mention_mode != exclusive` 时置灰并说明）② `cooldown_sec`：两次成功开轮的最小间隔（默认 30，0 = 不限）③ `quota_per_5min`：每 5 分钟最多开几轮（默认 5，0 = 不限）④ `max_per_chat`：每群最多几个外部成员（默认 1） |
| 外部 agent 列表 | 名字 / `@handle` / 状态 / 在几个群 / 钥匙数 / 最近使用 / 操作（删） |
| 「+ 新建外部 agent」 | 填名字（handle 自动）→ 建完直接弹「给它一把钥匙」 |
| 钥匙表（按 agent 展开） | `pk_ext_ab12cd…` / 备注名 / 创建时间 / 最后使用 / 撤销 |
| 「+ 发一把新钥匙」 | 备注名 → 弹窗显示**明文一次** + 复制按钮 + 「关掉这个窗口就再也看不到」 |
| 底部 | 一段 `curl` 示例 + `node scripts/podchat-ext.mjs` 用法（可复制） |

空态文案写清楚：**「还没有外部 agent。建一个之后，外面跑的 agent 就能拉这个群的消息、以自己身份发言。」**

### 6.2 成员列表 / @ 候选 / 气泡

- 右栏成员行、@ 候选行：名字后一个灰色小徽标「外部」。
- 消息气泡：作者名后同款徽标；不显示模型名/省电档/重试按钮（没有 turn 可重试）。
- 聊天头不加东西（外部成员不影响房间档位）。

### 6.3 Agent 页签对外部 agent 的降级显示

设置 → Agent 的卡片里，`kind='external'` 的：
- 不显示 provider / 模型 / 省电档 / 人设 / 记忆入口；
- 显示「外部连接」+ 一句「它不在本站运行，去『外部通道』页签管理钥匙」+ 「删除」。

「后台用途模型」那张卡、`/api/model-tiers` 的预览里，外部 agent 要过滤掉——否则会显示一行「model: null」，看起来像配置坏了。

### 6.4 明文钥匙只出现一次

- 只在 `POST /api/external/keys` 的响应里；`GET` 只回 `prefix`，不回明文（E-03）。
- 前端不要把它写进 localStorage、不要进「最近使用」日志。
- 弹窗关掉后，只能「撤销旧的、发新的」。

---

## 7. 客户端工具：`scripts/podchat-ext.mjs`

服务端只提供 HTTP；真要用起来得有个顺手的客户端。这是**工具**不是后端能力，放在 `scripts/` 下，不进 dist、不进便携包。

### 7.1 子命令

```bash
# 我是谁 / key 活不活
node scripts/podchat-ext.mjs me

# 我在哪些群、各自未读
node scripts/podchat-ext.mjs chats

# 读（不给 --since 就从读取起点接着读；--since 0 = 从入群那一刻起）
node scripts/podchat-ext.mjs read <chatId> [--since N] [--before N] [--limit 50] [--scope all|session] [--no-advance] [--json]

# 说（默认 trigger=none；要开一轮就 --trigger round）
node scripts/podchat-ext.mjs say <chatId> "文本" [--trigger round] [--reply-to <msgId>] [--client-id <id>]

# 只开一轮、不发消息（busy 之后重试用，§4.4.2）
node scripts/podchat-ext.mjs round <chatId>
```

- 环境变量：`PODCHAT_EXT_KEY`（必填）、`PODCHAT_URL`（默认 `http://127.0.0.1:2333`）。
- **游标只有服务端一份**：`read` 不给 `--since` 时，先读 `GET /api/ext/chats` 里这个群的 `readStart`（服务器已经算好 `max(游标, floor)`），再带 `since=<readStart>` 拉；拉完由服务端 `advance=1` 推进。`--since 0` = 从入群那一刻起；`--no-advance` 传 `advance=0`。客户端不存本地游标——两份游标迟早会漂。
- 人读格式：`12:04 六月：…` / `12:05 知理（外部）：…`；`--json` 出原始回执（给脚本用）。
- 退出码：`0` 成功 / `1` 用法错 / `2` 401 / `3` 403 / `4` 429 / `5` 网络或 5xx。
- ★ **`say` 收到 `busy` / `trigger_cooldown` / `trigger_quota` 时要提示「消息已经存下了，只是没开轮」**（小克第 9 行）：
  使用者看到的回执里 `started:false` 不等于失败，最容易误判成「没发出去」然后再发一遍。CLI 的人读输出要显式分两行：`已发送 ✓` + `未开轮（原因：…，N 秒后可重试）`。
- ★ **重试开轮用 `round` 子命令，不要换 `clientMsgId` 重发 `say`**——那会真的多出一条消息（§4.4.2）。

为什么要它：DSH 会话里要「看一眼 PodChat 群里聊到哪了」时，一条命令就够，不用现写 fetch；也顺便把「key 从环境变量来、不进命令行历史」这件事固定下来（`--key` 只在调试时用，且会打警告）。

### 7.2 它不做 watcher（默认）

`--loop 30` 这种轮询可以以后再加，**默认不做**：常驻进程 + 断线重连 + 谁负责杀，是另一个数量级的工程（v0.16 便携包那套已经证明「常驻」有多贵）。v1 的用法是「人来的时候跑一次」。

---

## 8. 不变量

1. 外部身份只能来自 key；请求体里的任何 sender / agent 字段一律忽略。
2. key 明文不落库、不落日志（日志只打 `prefix`）；库里只有 sha256。
3. `kind='external'` 的 agent 永远不进发言池（唯一判据是 `isSpeakingAgent()`）。
4. 外部消息只有一种写法：`sender_kind='agent'` + `sender_id=<外部 agent id>` + `body.external`；没有 `kind='external_message'` 这种东西。
5. `/api/ext/*` 只认 `Authorization: Bearer pk_ext_…`；不吃 cookie、不吃局域网令牌、不吃 `?token=`。
6. `trigger='round'` 只在「本群**活跃轮计数为 0**」且没被冷却/配额挡住时生效；否则消息照存。
7. 外部消息没有 `usage` / `why` / `reasoning` / `trace` / `turn_outcome`。
8. `/api/ext` 的响应走白名单构造；新增内部字段不会自动出现。
9. 撤销 key / 关总开关 / 停用 agent / 删 agent，四种情况下一次请求就是 401/403（不做授权缓存）。
10. 外部通道不存在「外部 → 外部自动接力」的路径：开轮只能从 `trigger` 来，而外部永远不在池里。
11. **删 agent 只软撤销 key**（`revoked_reason='agent_deleted'`），`external_keys` 行永不物理删——否则 `agent_gone` 这个 reason 不可达。
12. **顺序写死**：`enqueue`（查重+落库）→ **判闸/claim → 补写 `round_token` → 广播 → 起轮**。
    claim 在落库之后；广播在补写之后（§5.4.1）。★ **无 claim 的分支（`none`/`busy`/`safe_mode`/`trigger_cooldown`/`trigger_quota`/`internal`）在判闸后立刻广播**（无 token）。
13. **`round_token` 是落库后补写的**（外部路径唯一一处「写了再改」），补写失败时这一轮按没开处理并回 `reason:'internal'`。
14. **限流的键是 agent id**，不是 key id、不是 IP。
15. **总开关排在一切 key 校验之前**：关着时任何 key 都只回 403，不分有效无效。

---

## 9. 不做

| 不做 | 理由 |
|---|---|
| 收件箱 / 未读推送 / webhook / SSE | 推送的失败形态（断线、重复投递、堆积）比拉取多一个数量级；v1 的未读就是一个数字 + 一个游标 |
| 发言权租约（lease）/ 抢话协调 | 跨进程协调；本稿用「活跃轮计数为 0」这条硬闸代替，够用且可验 |
| 被叫必回 | 外部 agent 不在本站跑，没法保证；@ 只是留话 |
| 常驻 watcher | PodChat 不叫醒任何人（§7.2） |
| 附件 / 图片 / 表情发送 | 写文件要重做配额、回收站、审计、归属；v1 先只发文本 |
| 给外部 agent 注入记忆 / 人设 | 它有自己的系统；L2/L3 只归托管 agent |
| 一把 key 绑多个 agent | 审计和权限都变模糊 |
| 独立的外部 agent 表 / 独立会话视图 | 成员、消息归属、未读、导出要各来一套；复用 `agents` 表成本最低 |
| 外部 agent 触发运维动作（建群、改规则、归档、反思） | 两个动作的接口面是刻意的（§4） |
| 给外部 agent 分配发布名 / `self/` 工作区 | 它没有文件工具，建了也是空目录 |
| 公网暴露 / HTTPS | 局域网模式已经够；公网要证书和隧道，条件没到 |
| **删除消息的墓碑** | 用户撤回一条消息，拉过的外部永远不知道（§14.4） |
| **`imageText` 回填的追赶** | 异步识图后回填，外部若已推进游标就永远看不到那张图的描述（§14.4，缓解见 §5.6.2） |

---

## 10. 验收清单（新增 `accept-external`，**57 项**）

### 10.1 断言表

每条都要**能失败**：把实现改坏要红。fixture 用三条消息 + 一个外部 agent + 两个托管 agent。

> ★ 计数演进：第一轮 36 → v2 42 → v2.1（第二轮复核后）50 → v2.3（基线复核后）56 → **v2.4（六月四条拍板）57**。
> 第二轮新增 E-08d / E-44 / E-45 / E-46，并在 E-31 / E-41 / E-42 里各补一条；
> v2.3 新增 **E-08e / E-08f / E-14b / E-47 / E-48 / E-49**；v2.4 新增 **E-50** 并改 E-37 / E-41。
> 实数以 `grep -c '^| E-'` 为准（**别手写数字**——第二轮和第三轮都各自抓到过我对不上）。
> ★ 标了 **【改】** 的是第一轮评审指出「原来那条会永远绿」的。

| # | 断言 |
|---|---|
| E-01 | 不带 key → 401（`reason:'missing'`）；形状不对（少一位 / 非 `pk_ext_` / 带空格）→ 401（`reason:'malformed'`），且**不进 chat 解析**（响应里没有 `chatId`） |
| E-02 | 错 key、已撤销 key、**删掉的 agent**、停用的 agent → 四种各自 401 且 `reason` 不同（`unknown` / `revoked` / `agent_gone` / `agent_disabled`）；**撤销后下一次请求就 401**（不留缓存）。★ 依赖 §2.1.1 的软撤销，否则 `agent_gone` 不可达。★ v2.3 另加：**删外部 agent 的善后**——删完 `chat_members` / `cursors` 行都为 0，`external_keys` 那把 key 还在但 `revoked_reason='agent_deleted'`（§2.1.2） |
| E-03 | 创建响应里有明文 `pk_ext_…`；之后用这把 key 能进；`GET /api/external/keys` 的响应体里**不包含那串 secret**（拿创建时返回的值精确比对）；直接开库 `SELECT key_hash` ≠ 明文 |
| E-04 | 回环也不放行：从 127.0.0.1 不带 key → 401；带**局域网令牌**（三种带法）→ 401；带 cookie → 401（阴性对照三连） |
| E-05 | 外部 agent 在群里连跑 20 轮（mock 脚本）：**先断言至少有一轮 `pick.pool` 非空**（否则空转绿），再断言任何一轮的 `pick.pool` / `speakers` 里都没有它 |
| E-06 | `@all` 抽中的人里没有外部 agent（阳性：托管 agent 有人在里面） |
| E-07 | 用户发 `@外部`（**拍板前按 B 案**）：`pick.invalidMentions` 含 `{token,reason:'external'}`；`speakers` 不含它；**其他托管 agent 也没被抽中**；系统提示含「外部 agent」字样。★ 若六月拍 A 案，这条要改成「托管 agent **真的被抽中**」并补 E-07b 的对照 |
| E-07b | **（新）A/B 两案的对照**：B 案下 `speakers=[]`；A 案下（`mention_mode` 同为 `exclusive`）托管 agent 被抽中、且 `speakers` 仍不含外部 agent。**预先写好两套期望值、按 `settings.external.mention_passthrough` 选**，避免拍板后返工 |
| E-08 | busy：先发一条 `trigger='round'` 且 mock 慢响应；**先断言第一条真的开轮了**（同 round_token 的 agent 消息 ≥1），再在它跑的时候发第二条 `trigger='round'` → 第二条回执 `started:false,reason:'busy'`，且**没有第二批 agent 消息**（按 round_token 分组数） |
| E-08b | **（新，千问第 1 条）用户轮在跑时外部 busy**：用户发一条让 mock 慢响应 → **先断言用户轮真的在跑**（有 streaming 消息）→ 外部 `trigger:'round'` → `reason:'busy'` 且**没有第二批 agent 消息** |
| E-08c | **（新，小克第 8 条 + 第五轮三人）注销不泄漏**：①`startRoundFromMessage` 里注入一次抛错（用 `__mock__` 的 error 脚本），之后同一群再发 `trigger:'round'` **不能**是 `busy`；②**用户路径早退**：`safe_mode` 开着发一条用户消息 → `activeRounds(chatId)===0`（没起轮就注销了）；③**落库抛错**：注入 enqueue 失败 → 立刻 `activeRounds===0`，不能等 sweep；④正常用户轮跑着时 `activeRounds===1`（证明所有权移交后没被 `sendUserMessage` 的 finally 提前清掉） |
| E-08d | **（新，第二轮千问 2.1 / 吉米奈）心跳不是固定 TTL**：造一个「心跳一直续着、总时长超过 10 分钟」的长轮 → `activeRounds` 仍是 1、外部仍 `busy`；再造一个「claim 后心跳停了 10 分钟」的僵尸 → 被 `sweepStaleRounds()` 清掉且**留了 `system_note` 与 WARN 日志**（不能静默清） |
| E-08e | **（v2.3）判闸没有缝**：**不 await** 用户发送（`sendUserMessage(...)` 拿到 Promise 就往下走），紧接着发 `trigger:'round'` → 必须 `busy`，且**没有第二批 agent 消息**。实现把 `registerRound` 放回 `runRound` 里，这条就红（§5.5.1） |
| E-08f | **（v2.3）单个长子轮不被误清**：假端点**每 30 秒吐一个 chunk、全程不调工具**、总时长 >10 分钟 → 轮不被 sweep 清、外部仍 `busy`；阴性对照：假端点吐完第一段后**一个字节都不给**挂 11 分钟 → 被清且留 `system_note`（§5.5.5 的第四续租点 + §14-14 的边界） |
| E-09 | L1：假端点抓下一个托管 agent 的请求体，system+user 里有 **`【<外部名>·外部】`**（§5.6.1 的后缀）`<它那句话>`；阴性：另一条没发过的文本不在请求体里 |
| E-10 | 摘要输入：抓摘要 prompt，外部那句话在里面（先断言摘要真的跑了一次，防 0 次空转绿） |
| E-11 | 静态段：**在动工当天的基线上录一份 `rules` 段 fixture**（v2.3 修正：原写「在 v0.19.1 上录」，而 rules 段 v0.21.2x 动过——骨架段尺子 900 字、时间并进标题，拿旧 fixture 逐字节比会开红）。文件名带基线版本（如 `rules-segment-v0.25.0.txt`），录制前先跑一次 `accept-count` 记基线；改完断言「群里没有外部成员时逐字节一致」；有外部成员时只多「外部不在本站运行」那一行 + 成员列表里的「，外部」标注（diff 行数 = 1 + 成员数）。★ L1 的后缀（§5.6.1）**不影响**这条：它只改消息行，不改静态段 |
| E-12 | **【改】** 白名单：**先断言 fixture 里托管消息在库中确有 `usage_json` / `body.why` / `body.reasoning`**（否则没东西可漏、空转绿）；再**递归收集响应里所有 object 的键名**（不是 grep 文本——正文里出现 "usage" 这个词是合法的），不得出现 `why`/`usage`/`reasoning`/`trace`/`toolResult`/`bad_args`/`pick`/`pickReason`/`body.external`（★ 注意：`sender.external` 与 `members[].external` 是**合法的**，所以禁的是 `body.external` 这个路径而不是 `external` 这个词——第一轮我写成禁 `external` 会把正确实现误红）；`attachments[]` 里没有 `blob` |
| E-13 | 未读口径：一条 user 文本 + 一条 system_note + 一条 pass → `unread=1`（`system_note` 不对外）；`advance=0` 读一次后 `unread` 不变；默认读一次后变 0；**回执带 `scopeBasis:'all'`** |
| E-14 | **【改】** 路径穿越不能绕过局域网令牌，**带阳性对照**：`/api/ext/../chats` 与 `/api/ext/%2e%2e/chats` 在 LAN 模式下不带令牌 → 401 `LAN_UNAUTHORIZED`（不是外部 401）；**带令牌 → 真的路由到 `/api/chats` 且不是 404**；再加一条 `/api/ext/..%2fchats` → 404（编码斜杠不规范化） |
| E-14b | **（v2.3，小嘎 P1-1 · 回归）SPA 兜底的 `..` 仍然要 404**：`GET /../../package.json`、`GET /%2e%2e/%2e%2e/package.json`、`GET /..%2f..%2fdata%2fapp.db`、`GET /assets/../../package.json` 四种写法在 LAN 与回环下都 **404**，响应体不含 `SQLite format` 头。★ **v0.25.0 实测已是这个结果**，这条是防退化（E-14 的规范化改动别把它带坏），不是新功能 |
| E-15 | 反思的 `pickAgent` 永远不选外部 agent：一个群里只有「用户 + 外部」时反思返回「没有可用模型」，不会去调 provider（0 次调用） |
| E-16 | 伪造身份无效：POST body 里塞 `senderId`/`senderKind`/`agentId`，落库的 `sender_id` 仍是 key 绑定的那个；`body.external.keyId` 是这把 key |
| E-17 | **【改】** 外部 agent 建完：`data/files/agents/<id>` **不存在**；没有发布名映射；`GET /api/model-tiers` 的响应里**查不到它**（不写成「或至少不显示 null」） |
| E-18 | 非成员群 → 403 `EXT_NOT_MEMBER`；不存在的群 → 404 `EXT_NO_CHAT`；归档群 → 读 200 / 写 400 `EXT_ARCHIVED`；三种都不落消息。★ 另加**移出群后立刻 403**（小克第 63 行） |
| E-19 | `scope`：同群有两个 session，默认 `scope=all` 能读到旧 session 的消息；`scope=session` 读不到（阴性：旧 session 那条的 id 不在结果里） |
| E-20 | `since` 是升序增量：`since=0&limit=2` 返回最老两条 + `hasMore`；用最后一条 seq 再拉返回接下来的；不会重复也不会跳过 |
| E-21 | `before` 往回翻：返回的 `cursor.advanced=false`，库里读游标**没动**（直查 `cursors` 表） |
| E-22 | `advance=1`（默认）把游标推到「本次最后一条」，不是 `latestSeq`：`limit=1` 时游标只前进 1；**POST 一条不推进游标**（发完再读，之前的 backlog 还在） |
| E-23 | **【改】** 参数边界：空文本 / 4001 字 / `trigger:'ROUND'` / 同时给 `since`+`before` / `before` 越界 — **五种各一个 400**；`limit=0` 与 `limit=999` **被夹住不报错**（分开写清，别混在「四个 400」里） |
| E-24 | `replyTo` 指向别的群的消息 → 400；指向本群存在的 → 200 且 `body.replyTo` 对得上 |
| E-25 | **【改】** 幂等并发：`Promise.all` **同时**发两个同 `clientMsgId` 的 POST → 库里只有一条；其中一个 `deduped:true`；**没有因此开两轮**（round_token 数量 ≤ 1）。★ 串行连发测不出 §4.4.1 担心的竞态 |
| E-26 | 幂等键按 **agent** 隔离：同一 agent 换一把 key 用同一个 `clientMsgId` → 仍然 dedupe（只有一条）；换一个外部 agent 用同一 id → 落两条 |
| E-27 | **【改】** `trigger='none'`：**先断言外部消息落库了**；再断言「`roundreg.activeRounds(chatId) === 0`（纯函数直读）+ 假端点请求数 = 0 + `pick_json` 为空」——**不用 sleep 1.5 秒**（慢机器上那条会永远绿） |
| E-28 | `trigger='round'`：`pick_json` 挂在**外部那条消息**上；有 agent 回复；**外部那条的 `round_token` 与 agent 回复相同**（钉 §5.4.1 的补写） |
| E-29 | `safe_mode` 开着发 `trigger='round'`：消息照存（不是丢掉），`reason='safe_mode'`，库里没有 agent 新消息 |
| E-30 | `no_speakers`：私聊里只有「用户 + 外部」时 `trigger='round'` → `started:false,reason:'no_speakers'`；消息照存 |
| E-31 | **【改】** 限流：**先把 120/20 两个常量导出并断言其值**（验机制也验配置），再真跑一次「写 21 次 → 第 21 次 429 + `Retry-After`」；★ **另加**「同一个 agent 拿两把 key 交替发 → 合计仍是 20 次/分钟」（第二轮吉米奈：限流键是 agent 不是 key） |
| E-32 | 总开关：关掉 → 403 `EXT_CHANNEL_OFF`；**关着时一把乱写的 key 也必须是 403**（不是 401，§3.6 的可探测性）；打开 → 同一把 key 立刻 200（不重启、不缓存） |
| E-33 | 接龙：托管 agent 正文里只 @ 外部 agent → `chain` 不 +1（子轮数不变，agent 消息数不变）；@ 另一个托管 agent → +1（阳性对照，防「把 matchMentions 整个关掉」也绿） |
| E-34 | dist 冒烟：`node dist/server.js`（换 DATA_DIR + 端口）后 `/api/health` 的 `schema.version=12` 且 `external_keys` 表在、`chat_members.joined_seq` 列在（tsx 绿不算） |
| E-35 | 重启：发一把 key → 重启进程 → 同一把 key 仍可用；`last_used_at` 有值 |
| E-36 | **【改】** 接线：**纯函数直读 + 源码断言双份**——设置页源码里真的调了 `api.createExternalKey` / `api.revokeExternalKey`；成员列表/气泡组件里有「外部」徽标分支；**并且** `import` 外部模块拿 `toExtMessageDto` 跑一遍真实 fixture，断言输出键集合恰好等于白名单（grep 只能证明函数名存在） |
| E-37 | **（新，千问第 3 条 / 小克第 16 行）trigger 频率闸**：连着两次 `trigger:'round'`（间隔 < 30s）→ 第二次 `reason:'trigger_cooldown'` + `retryAfterSec > 0`；把 `settings.external.cooldown_sec` 设 0 后同一场景能开成（证明这个闸可关）；5 分钟配额同理（注入小窗口，别真等 5 分钟；配额改 2 后第 3 次回 `trigger_quota`） |
| E-38 | **（新，小克第 9 条 + 第二轮千问）`/api/ext/chats/:id/round` 只开轮**：★ fixture 前提写死——**`busy` 必须来自用户轮**（不是外部轮），或把 `settings.external.cooldown_sec` 设 0；否则共用冷却账必然回 `trigger_cooldown`，对正确实现会误红。断言：`busy` 之后调它起轮成功且**库里没有多出消息**；连调两次第二次 `trigger_cooldown`（共用同一份账） |
| E-39 | **（新，小克第 45 行）key 不进日志**：跑一整轮读写后读 `tmp/<data>/logs/*` 与 stdout，**搜不到明文 key**（只允许出现 `pk_ext_` + 6 位前缀）；同时断言 32KB 体积上限与畸形 JSON → 400（不是 500） |
| E-40 | **（新，千问第 2 条）`scope=session` 不推进**：`scope=session&advance=1` → 回执 `advanced:false`；直查 `cursors` 表**没动**；再拉 `unread` 与之前一致 |
| E-41 | **（新，小克第 33 行 + 第二轮千问 + 六月 12-02 拍板 + 第五轮三人）权限底 + 50 条窗口 + 游标三者分开**：①群有 120 条、外部在 seq=120 入群 → 缺省只返回入群之后；②`since=0` 被夹到 `floor` 且回执有 `clampedTo`；③**`before` 夹 `floor` 不夹游标**：`cursor=latestSeq` 之后再用 `before=latestSeq` 仍能读回 `floor` 到 latest 的消息（**这条是 v2.5 的核心回归**，v2.4 的实现会读空）；④50 数的是**可读消息**：构造 120 条消息，其中 100 条可读、20 条 `tool_result` 穿插，断言返回**恰好 50 条可读**，且第 51 条可读的 seq 不出现（`seq > floor` 排他、不多不少）；⑤`unread` 用 `max(cursor, floor)` 且**排除自己发的**：先读到底、自己再 POST 一条 → `unread` 不含自己那条；⑥`floor` 单函数：四路读取（since/before/尾部/unread）都从 `floorOf()` 取，任何一路自己写 `max(...)` 就红（源码断言，小嘎建议）；⑦存量成员 `joined_seq=0` 行为不变，列是 `NOT NULL DEFAULT 0` |
| E-42 | **（新，吉米奈第 1 条）顺序**：`trigger:'round'` 成功后，**外部消息的 seq 小于它触发的 agent 消息**，且外部消息的 created_at 不晚于 agent 第一条（钉「落库→补写→广播→起轮」）；**另断言 WS 端收到的 `message` 事件里带 `roundToken`**（钉广播在补写之后） |
| E-43 | **（新，小克第 15 行）成本归因**：外部 `trigger:'round'` 开出的那一轮，`cost_ledger` 里那一行的 `trigger_source` = `external:<agentId>`；纯用户发起的那轮 = `user`（阳性对照，防「全都写成 external」也绿） |
| E-44 | **（新，第二轮千问 2.2 / 吉米奈）补写失败释放 claim**：注入 `round_token` 补写失败 → 回执 `reason:'internal'`，且同一群下一次 `trigger:'round'` **不是 `busy`**（claim 已释放，不靠心跳兜底） |
| E-45 | **（新，第二轮千问 2.3）扣账时机**：`busy` / `trigger_cooldown` / `trigger_quota` / `safe_mode` 这四种失败**不消耗**冷却；`no_speakers` **消耗**（claim 拿到了）。用假时钟读 `triggerCooldownSec` 断言 |
| E-46 | **（新，第二轮千问第 44 行）`@外部` 只放行「仅含 external」**：一群里有「用户 + 外部 + 被禁用的托管 agent」时，用户只 @ 外部 → 其他人照常抽（A 案）；但混着 @ 一个**已禁用** agent 时，A 案**不许**把禁用的也一起放行（`speakers` 不能含它） |
| E-47 | **（v2.3）全归档 chat 写入被拒**：把某 chat 的所有段归档 → 外部 POST 与 `/round` 都 `409 EXT_NO_ACTIVE_SESSION`；**直查 `sessions` 表行数不变**（钉「不静默建段」，§4.4.0） |
| E-48 | **（v2.3）落段正确**：同一 chat 分叉出两个 active 段 → 外部 POST 落**最新那个**（`message.session_id` 与回执 `sessionId` 一致）；`trigger:'round'` 时 `pick_json` / 新建的 `system_note` 也在**同一段** |
| E-49 | **（v2.3）`scope=session` 在无 active 段时读最新段**：全归档 chat 读 `scope=session` → 200，回的是**最新一段**（含已归档），回执带 `sessionStatus:'archived'`；**直查 `sessions` 表行数不变**（读也不建段） |
| E-50 | **（v2.4，六月拍板）每群外部成员数上限**：`max_per_chat=1` 时，往已有 1 个外部的群加第 2 个 → 409 `EXT_TOO_MANY_IN_CHAT`；把设置改成 2 后同一操作成功；再把设置改回 1 → **不踢人**（存量成员还在，只是加不了新的）。★ 另断言：`enabled=0` 的外部**不占名额**（停用一个 + 加一个新的能成功）；`PUT` 替换成员按**最终集合**判（一次换人别误 409）；**导入/恢复不判**（v1 明确接受，§14） |

### 10.2 计数与注册

- 套件进 `scripts/accept-all.mjs`（放在 v0.19 后面）；`scripts/accept-count.mjs` 的 `TARGETS` 加 `accept-external` 的项数。
- 预计总数：**104 套 / 3655 项**（现有 103 套 / 3598 项 + 新套件 **57 项**）。★ 实数由 `grep -c '^| E-'` 数出来：**57 条**（E-01..E-50 + 07b/08b/08c/08d/08e/08f/14b）。落地后以 `accept-count.mjs` 对账为准。
- `accept-portable.mjs` 的 `schema.version === 10` 改成 **12**。

---

## 11. 风险与断言映射（`docs/reference/RISK-ASSERTIONS.md` 新增 8 条）

| 编号 | 风险 | 哪条断言会红 |
|---|---|---|
| #33 | key 泄露 = 能读能写整个群 | E-02（撤销立即生效 / 四种 reason 分明）、E-03（库里无明文、GET 不回明文）、E-32（总开关 + 不可探测）、E-39（不进日志） |
| #34 | 冒充别的 agent 发言 | E-16（身份只从 key 来） |
| #35 | 脚本狂发 `trigger:'round'` 把钱包烧穿 | E-08（busy 不叠轮）、E-08b（用户轮在跑也 busy）、**E-37（trigger 冷却 + 每 5 分钟配额）**、E-27（默认不开轮）、E-31（限流）。★ 第一轮千问指出 v1 这三条**盖不住「串行烧钱」**，E-37 就是补这个洞的 |
| #36 | 外部 agent 被抽中 → `resolveModel` 拿到 null 直接炸 | E-05/E-06（池与 @all 都没有它）；同时是 `isSpeakingAgent` 的回归；**外加 §12.1.1 的调用点审计表**（第一轮小克第 70 行：光验抽人池不够） |
| #37 | 外部消息被当成系统指令 / 借托管的手写记忆 | 接口面只有读/写两个动作（§4）+ 不变量 7；**E-09 钉 L1 的 `·外部` 来源标注**；E-12 保证它拿不到 `why`/`usage` 这类内部结构 |
| #38 | 路径穿越绕过局域网令牌 | E-14（两种编码 + **阳性对照**）；**E-14b**（SPA 兜底 `..`，v0.25.0 实测已 404，作为回归钉住） |
| #39 | **外部触发的一轮把成本记错人**（第一轮新增） | §5.9 的 `cost_ledger.trigger_source`；断言在 `accept-external` 的 E-43（新增，见 §10.2） |
| #40 | **外部 key 与「删 agent」的死锁**（第一轮新增） | §2.1.1 软撤销 + E-02 的 `agent_gone` 可达 |

这些要写进 `RISK-ASSERTIONS.md` 的「§15 风险 → 断言」表，保持「每条风险都答得出哪条断言会红」。

---

## 12. 落地清单（真要开工时按这个动）

### 12.1 服务端

| 文件 | 改什么 |
|---|---|
| `apps/server/src/db/schema_v12.sql` | 新增（`external_keys` 含 `revoked_reason`） |
| `apps/server/src/db/index.ts` | `SCHEMA_VERSION=12`、`readSql` 加 v12、`migrate()` 里 exec；**`chat_members.joined_seq` 走 `ensureColumn`** |
| `apps/server/src/core/types.ts` | `Agent.kind: 'hosted' \| 'external'`；`MessageBody.external?`；`MentionParse` 的 reason 加 `'external'`；`CostLedger.trigger_source?` |
| `apps/server/src/core/repo.ts` | `insertAgent` 接受 `kind`；`external_keys` 的增删查改；`unreadCount` 加 kinds 参数（或新增 `unreadCountFor`）；**新增只读的 `resolveExtSendSession`**（写路径专用，零 active 返回 null，**不是** `activeSession`）；**`deleteAgent` 改成软撤销 key + 删 `chat_members` / `cursors` 行**（§2.1.1 / §2.1.2）；`addMember` 写 `joined_seq` |
| `apps/server/src/core/strategy.ts` | `parseMentions` 加 `'external'` 判定；`isSpeakingAgent` 不动（注释补一句「外部走这里被排除」） |
| `apps/server/src/core/external.ts` | 新增：key 生成/校验、`EXT_READ_KINDS`、`toExtMessageDto()`、参数校验、**trigger 冷却/配额**（纯函数优先，验收直接 import） |
| `apps/server/src/core/roundreg.ts` | 新增：`registerRound` / `unregisterRound` / **`touchRound`** / `activeRounds` / `tryClaimExternalRound` / **`sweepStaleRounds`**（§5.5） |
| `apps/server/src/core/orchestrator.ts` | 抽 `startRoundFromMessage()`（带 `triggerSource`）；`matchMentions` 调用点加 `filter(isSpeakingAgent)`；mention 文案加 external 分支 + **A 案的 exclusive 剔除**（受 `settings.external.mention_passthrough` 控制）；**`sendUserMessage` 落库成功后同步 register（和 enqueue 同一段，不 await），token 所有权移交给 `runRound`**——`sendUserMessage` **自己不在 finally 注销**（`void runRound` 后立刻返回，注销就清零 busy 闸）；早退/抛错路径按 §5.5.1 的责任表注销；**四处 `touchRound` 接线**（子轮开始 / 消息落库 / 工具返回 / **流式非空 delta 节流 60s**） |
| `apps/server/src/core/context.ts` | `others` 加「，外部」；有外部成员时多一行约束；**L1 渲染外部发送者时名字后缀 `·外部`** |
| `apps/server/src/api/app.ts` | `authRequiredFor` / cookie / CSRF 三处按规范化路径跳过 `/api/ext/`；★ 改这段时**别带坏静态兜底的 `..` 拒绝**（现有白名单 + 精确命中，v0.25.0 实测 404；E-14b 是回归断言） |
| `apps/server/src/api/ext.ts` | 新增：数据面**五条**路由（me / chats / messages GET / messages POST / **round**）+ `requireExternalKey` preHandler |
| `apps/server/src/api/routes.ts` | 管理面五条 + `POST /api/agents` 支持 `kind` + `PUT` 的拒改 + `/api/stats` 两个计数 + `/api/cost` 按 `trigger_source` 聚合；末尾 `registerExternalRoutes(app)` |
| `apps/server/src/core/cost.ts` | `cost_ledger` 写 `trigger_source`（迁移加列走 `ensureColumn`） |
| `apps/server/src/core/dto.ts` | `toAgentDto` 加 `kind` |
| `apps/server/src/main.ts` | 发布名回填按 `kind==='hosted'` 过滤 |

#### 12.1.1 `agents.kind` 放宽的调用点审计表（第一轮小克第 70 行）

**为什么要这张表**：设计里只列了「抽人 / 反思 / model-tiers」三处过滤，
但代码里凡是**自己 filter `enabled` 而不走 `isSpeakingAgent()`** 的地方，外部 agent 都会漏进去。
E-05 只覆盖了抽人池，盖不住这些。落地时**逐个 grep 一遍**，把结论填进这张表：

| 调用点 | 现状 | 该不该含外部 | 处理 |
|---|---|---|---|
| `strategy.ts:pickSpeakers` 的 `enabled` | 走 `isSpeakingAgent` | 不该 | 不改（补断言 E-05） |
| `@all` 展开 | 走 `isSpeakingAgent` | 不该 | 不改（补断言 E-06） |
| `orchestrator.ts:matchMentions(ctx.members)` | 用原始 members | 不该 | 改 `filter(isSpeakingAgent)`（§5.3） |
| `reflect.ts:pickAgent` | 要求 `provider_id && model_id` | 不该 | 不改（补断言 E-15） |
| `modeltier.ts:listKnownModels` / `/api/model-tiers` | 按 agent 列 | 不该 | **过滤**（E-17） |
| `summarize.ts` 选摘要器 | 按 provider 挑 | 不该 | 不改（外部没有 provider） |
| `gate`（`gate_mode='llm'`） | 按 provider 挑 | 不该 | 不改 |
| `files.ts` 的 `rootsFor` / `sweepDisk` | 按 agent id 算路径 | 不该 | 不建目录即可（E-17） |
| `publish.ts` 的发布名分配 / 回填 | 按 agent 列表 | 不该 | 改 `kind==='hosted'`（§5.12） |
| `cost.ts` 的 byAgent 聚合 | 按 sender | **该**（它是群成员） | 不改，但要显示「外部」 |
| 导出 / 搜索 / 未读 | 按成员 | **该** | 不改 |
| 前端 `RightPanel` / `Composer` / `MessageBubble` | 各写各的 | — | 收成 `lib/external.ts` 一处判据 |

### 12.2 前端

| 文件 | 改什么 |
|---|---|
| `apps/web/src/lib/types.ts` | `Agent.kind`、`Message.body.external?`、`pick.invalidMentions` 的 reason、`Ext*` 回执类型 |
| `apps/web/src/lib/api.ts` | `createExternalKey` / `revokeExternalKey` / `listExternalKeys` / `getExternalChannel` / `setExternalChannel` / `getExternalSettings` / `setExternalSettings` |
| `apps/web/src/components/Settings.tsx` | 新「外部通道」页签；Agent 页签对 external 降级；**四个旋钮**：`mention_passthrough`（checkbox）/ `cooldown_sec` / `quota_per_5min` / `max_per_chat`（数字框，0=不限，随改随存） |
| `apps/web/src/components/RightPanel.tsx` / `Composer.tsx` / `MessageBubble.tsx` | 「外部」徽标；气泡不显示 turn 相关按钮 |
| `apps/web/src/lib/external.ts`（新） | 把「这个成员是不是外部」的判据收一处，别三个组件各写 `kind==='external'` |

### 12.3 脚本与文档

- 新增 `scripts/accept-external.mjs`（**57 项**）+ `scripts/podchat-ext.mjs`。
- 新增 fixture `scripts/fixtures/rules-segment-<基线版本>.txt`：**动手改 `context.ts` 之前**在**动工当天的基线**上录一份（v2.3 修正：原写死 v0.19.1，rules 段在 v0.21.2x 动过，旧 fixture 逐字节比会开红；E-11 要用它证明「没有外部成员时静态段没变」）。
- 改 `accept-all.mjs` / `accept-count.mjs` / `accept-portable.mjs`（schema **12**）。
- 文档：
  - `docs/DESIGN.md` 版本表加 v0.20.0；地图加一行 **§31 外部 agent 通道**；
  - 新规格篇 `docs/design/spec/10-外部通道.md`（§31.1 数据 / §31.2 接口 / §31.3 交互 / §31.4 安全）；
  - **`check-promises.mjs` 的 `TARGETS` 加这一篇**（漏了它 = 承诺检查对整篇静默失效，这是文件结构规矩第 4 条）；
  - `docs/INDEX.md`、`docs/KNOWN-ISSUES.md`（新边界：入群游标、busy/冷却只在单实例内、`imageText` 尽力而为、窗口外允许双发）、`docs/reference/TERMS.md`（外部 agent / 外部通道 / key prefix / 活跃轮注册表）、`README.md` 功能表一行、`docs/HANDOFF.md`、`todo/TODO.md`。
- 快照与便携包：照惯例出 `backups/podchat-2026xxxx-xxxxxx.zip` + 重打便携包。

### 12.4 顺序（每步都能停）

| 步 | 内容 | 能验什么 |
|---|---|---|
| 1 | schema v12 + `external_keys` + `joined_seq` + 迁移 + dist 冒烟 | E-34 |
| 2 | `agents.kind` 写读 + `toAgentDto` + 管理面 key 接口 + 软撤销 | E-01/02/03/17 |
| 3 | 数据面读（me/chats/messages + 未读口径 + 入群游标 + 全归档读段） | E-04/12/13/18/19/20/21/22/40/41/49 |
| 4 | 数据面写（none + 幂等 + 落段）+ 广播 + **顺序** | E-16/24/25/26/42/47/48 |
| 5 | trigger + `roundreg` + 冷却/配额 + 抽人/接龙/@ 三处交互 | E-05~08f、E-27~30、E-33、E-37、E-38 |
| 6 | 静态段 + L1 `·外部` 后缀 + 上下文/摘要断言 | E-09/10/11/15 |
| 7 | 前端页面与徽标 | E-36 |
| 8 | CLI 工具 + 全量回归 + 对账 + 文档 | 全部 |

---

## 13. 拍板与已定

> ★ 第一轮之后，**吉米奈把七条分成「该六月拍」和「该我直接定」**。按他的分法重排：四条已由六月拍完（2026-12-02），其余是我定的。

### 13.1 六月已拍板（4 条，2026-12-02）

| # | 事项 | 六月 2026-12-02 决定 | 落成什么 |
|---|---|---|---|
| 1 | **@ 外部 agent 时别人闭不闭嘴**（§5.2.1 的方案 A / B） | **做成设置开关** | `settings.external.mention_passthrough`：`'0'`=B（闭嘴，**默认**）、`'1'`=A（不闭嘴）；设置 → 外部通道页签一个 checkbox，改完即时生效 |
| 2 | **外部 agent 能读多久的历史**（§4.3.1） | **最近 50 条** | `floor = floorOf()`（最近 50 条可读消息的前一条 seq）、`readStart=max(游标, floor)`；`before` 夹 floor；回执带 `window:50` / `windowStart` |
| 3 | **trigger 冷却与配额**（§3.5.1） | **默认 30 秒 / 每 5 分钟 5 次，做成设置项** | `settings.external.cooldown_sec=30`、`settings.external.quota_per_5min=5`；设置页两个数字框，运行时不重启生效 |
| 4 | **每群外部 agent 数** | **做成设置项，默认 1** | `settings.external.max_per_chat=1`；加第 2 个外部成员时 409 `EXT_TOO_MANY_IN_CHAT`；**改设置不回溯踢人**（存量超限的群只禁再加） |

### 13.2 我直接定的（工程自洽，不需要你操心）

| # | 事项 | 定成什么 |
|---|---|---|
| 5 | busy 之后的**重试语义** | 新增 `POST /api/ext/chats/:id/round`（只开轮不发消息），`clientMsgId` 只给「发消息」用 |
| 6 | 锁/幂等/广播/起轮的**状态机顺序** | `enqueue(查重+落库) → 判闸/claim → 补写 token → 广播 → 起轮`（§5.4.1；无 claim 的分支直接广播） |
| 7 | 删 agent 时 key 怎么办 | **软撤销**（`revoked_reason='agent_deleted'`），不物理删（§2.1.1） |
| 8 | `scope=session` 推不推进游标 | **强制不推进**（§4.3.2） |
| 9 | 白名单里 `trace` 给不给 | **不给**（和「不给 `why`/`usage`」同一口径） |
| 10 | 外部消息在 L1 里怎么标 | **`【名字·外部】`** 来源标注，不加 `UNTRUSTED` 围栏（§5.6.1） |
| 11 | 要不要给外部 agent 默认头像 | **要**，沿用现有预设分配 + UI「外部」徽标 |
| 12 | 外部消息进不进反思素材 | **进**（和用户消息同口径，不加开关） |
| 13 | 私聊能不能拉外部 agent | **能**（私聊里 `trigger:'round'` 得到 `no_speakers`） |
| 14 | `trigger` 默认值 | **`none`** |

---

## 14. 诚实边界（这套东西验不到什么）

1. **验不到「客户端真的看懂了」**：我们只能证明「它拉到了、它说了」，证明不了它理解了。所以 §5.9 只报数，不报「外部 agent 工作正常」。
2. **busy 闸 / 冷却 / 配额都是进程内的**：两个实例同时跑（不该发生，但真发生了）会各跑各的。便携包的单实例靠 `.runtime.json` + `/api/health`，不是靠这套注册表。
3. **验不到「key 不会泄露」**：只能证明它不在库里明文、不在日志里、不在 `GET` 响应里；证明不了拿 key 的人不把它贴到别处。
4. **验不到「用户知道 @ 外部不会马上回」**：只能保证提示可见（E-07 断言文案），保证不了人读了。
5. **不保证记忆不被污染**：外部的话是素材，托管 agent 自己想记就会记（和用户消息一样）。我们只保证不**自动**写 L2/L3。★ 第一轮小克把它升级成「key 泄露 = 能给托管记忆灌东西」——这个能力是**设计允许**的（它就是群成员），闸是「外部只有两个动作」，不是「隔离」。
6. **服务器不知道它「看了什么」**：拉取式意味着「群里有哪几条」我们知道，「它实际拉了哪几条」只有它自己知道。§18 难点 2 建议的 `context_snapshot` 在这里不存在——这是拉取换来的简单，也是它的代价。
7. **「全绿 ≠ 全覆盖」**：这 **57** 条只要有一条写不出能红的用例，就等于没有。落地时按 E-08 / E-08b / E-08e / E-14 / E-14b 先写——它们分别是「计数器会说谎」和「安全边界」的类型，最容易写成永远绿。
8. **【新】传输是明文 HTTP**（第一轮小克第 69 行）：LAN 模式下 Bearer key 走 HTTP，同网段嗅探就能拿到。
   v1 的口径：**外部通道默认只绑回环**；LAN 模式下第一次打开外部通道要在设置页给一条**显式警告**（「局域网内明文传输，仅供可信网络」）。
   这条要进 `KNOWN-ISSUES`，不能只写在设计稿里。
9. **【新】删除消息没有墓碑**（小克第 34 行）：用户撤回一条消息，拉过的外部永远不知道它消失过。
   它下次拉的时候只会看到「没有这条」——如果它引用了被撤回的消息，`replyTo` 会悬空（§4.5 的 `replyToPreview` 给 `null`）。
10. **【新】`imageText` 是尽力而为**（§5.6.2）：异步识图回填之后，已经推进游标的外部看不到那张图的描述。
11. **【新】幂等窗只有 200 条**：窗口外允许双发（§4.4.1），这是已知行为。
12. **【新】总开关关着时无法诊断 key**：任何 key 都回 403，包括已经过期的（§3.6 的可探测性取舍换来）。
13. **【新】便携包搬家 / 导入导出**（小克第 71 行）：
    key 表随库走 → **搬家后旧 key 仍然有效**（同一份 `app.db`）；
    JSONL 导出**带 `sender.id`**，但 `body.external.keyId` 要不要导出**没定**——我倾向**不带**（导出件是给人看的，keyId 是内部审计）。
    这条落地时补进导出规格。
14. **【新】单个子轮「一个字节都不吐」和真挂死无法区分**（v2.3，基线复核第 3 条）：
    心跳在流式 chunk 上续租，但只要模型连续 10 分钟一个字节都不给，sweep 就会按僵尸清掉。
    这与「固定 TTL 会误伤合法长跑」不矛盾：**合法长跑至少会吐字**（思考/正文都会出 chunk），零字节更像挂死。
    `limits.ts` 的回复超时默认 180s、也能设 0 不超时；设 0 时这条边界就真的存在，接受。
15. **【新】合法速率的慢性挤占**（v2.3，基线复核第 7c 条）：
    限流管的是「手滑刷屏」（20 条/分钟/agent），管不了「每个 agent 每分钟 1 条、五个 agent 一起发」——
    全是 `kind='text'`，会真的把 L1 窗口里的用户消息挤出去。
    v1 不加配额、也不加 L1 份额上限，**这条是设计接受的**：外部成员本来就是群成员，人多了上下文被稀释是产品事实，不是通道 bug。
    真要做，单独一稿做「外部消息在 L1 的份额上限」。
16. **【新】导入 / 恢复备份不判每群外部数**（v2.5，第五轮小嘎 + 小克）：
    带备份进来的群可能已经超过 `max_per_chat`；v1 **明确不判**（本地可信操作），只保证「再加新成员时会被拒」。
17. **【新】`before` 翻页时窗口会漂**（v2.5，第五轮小嘎）：
    窗口按「读取时刻的 latestSeq」现算，翻页途中来了新消息，`floor` 会往前推，`exhausted` 的时机会变。
    回执带 `windowStart` 让客户端能对账；不为此把窗口落库（那会让「最近 50 条」变成「上次那 50 条」）。
18. **【新】keep-alive 与超长轮的边界**（v2.5，第五轮三人）：
    续租只认**非空 delta**，空心跳不算；另有 `ROUND_MAX_LIFETIME=30 分钟` 硬顶。
    两个都清人的动作都留 `system_note` + WARN，不静默。

---

> **v2.3 基线复核（2026-12-02）**：小嘎按 **v0.25.0** 重核，8 条意见全并（§0.6），结论「方向、状态机、安全闸都立得住，不用再开一轮」。
> 原文 → `docs/reviews/REVIEW-20261202-v0.20-baseline-xiaoga.md`。

---

## 15. 评审记录

### 第 1 轮（2026-11-24 04:40，千问 / 吉米奈 / 小克）

- 千问：全文 45 行意见（`docs/reviews/REVIEW-v0.20-draft-第1轮-qianwen.md`），三条硬伤 + 白名单漏项 + 弱断言挑刺 + §13 逐条表态。
- 小克：全文 74 行意见（`docs/reviews/REVIEW-v0.20-draft-第1轮-claude.md`），三条最重 + 白名单 + §1.4 绕过是否成立 + 验收弱断言 + 整篇没提的东西。
- 吉米奈：先答了「验收并行」那题（与设计稿无关），随后补交设计稿意见（`docs/reviews/REVIEW-v0.20-draft-第1轮-gemini.md`）。

**汇总**：21 条意见 —— **收 19 条**（其中 2 条只收一半并写明理由）、**驳 0 条**、**升级为待拍板 2 条**（§5.2.1 的 @ 行为、§4.3.1 的入群游标）。
另外**自己认错 1 处**：§1.4 的「九条里大半不成立」措辞夸大（小克指出），已改成「哪几条真靠去前提消失、哪几条只是照做」。

### 第 2 轮（2026-11-24 05:10，千问 / 吉米奈）

v2 投出后两人复核。**14 条**：收 13（含 1 条半收 —— A/B 默认值改回 B）、0 驳。
其中 **11 条是我自己改出来的前后打架**（固定 TTL、广播位置、判闸顺序、扣账时机、旧顺序三处、计数对不上），
不是新设计错 —— 这类「对照表说收了、正文没跟上」的同步债是这轮最大的收获。

### 第 3 轮（2026-11-24 05:20，千问 / 吉米奈 / 小克）

**千问**：14 条逐条对账全「改对」，阻塞项 4 条（旧顺序残留三处 / E-38 fixture / `/round` 的 `internal` / 计数与清单残留），结论 **「能开工，四条改完即可定稿，不需要第四轮」**。
**吉米奈**：7 条对账全「改对」，另抓 2 条真逻辑洞：
① **无 claim 分支丢了广播**（默认 `trigger:'none'` 会收不到）——已收，§5.4.1 ④ 改成两条路都广播；
② **`joined_seq` off-by-one**（用 `nextSeq` 会吃掉入群后第一条）——已收，改 `latestSeq` + 三处统一 `seq > readStart`。结论 **「能开工，清掉这几条即可定稿，不用开第四轮」**。
**小克**：全文读完再答，阻塞项 5 条（旧顺序三处 / E-38 fixture / **E-12 禁词会把正确实现误红** / A/B 开关没定义 / **总开关默认值与 LAN 警告矛盾**），结论 **「修完这 5 条就能开工，方向和状态机没问题，不用再评审一轮」**。

**这一轮的共同结论：方向、状态机、接口契约、当时的 50 条断言都立得住，剩下的全是文字同步与断言措辞。**
三条都指了「旧顺序残留三处」，说明**同一个决定改在正文里但没同步到速查表/不变量/落地清单**，是最容易漏的一类。

### 第 5 轮（2026-12-02，猫猫 / 小克 / 小嘎）· 六月四条决定之后

只问「四个决定（@ 开关 / 最近 50 条 / 30s + 5 次 / 每群 1 个）会带出什么新洞」，不投票方向。
三人交回 **20 条：18 收、2 半收**（导入不判、窗口漂移）。三条独立命中：**游标塞进下限会让 `before` 夹空**、**`void runRound` + 发送方 finally 注销 = busy 失效**、**空 keep-alive 不算续租**。
原文：`docs/reviews/REVIEW-20261202-v0.20-round5.md`。

### 第 4 轮（2026-12-02，小嘎 · 基线复核）

前三轮评审都在 11-24，之后代码走到 **v0.25.0**（send-target / rules 骨架段 / 摘要 / 表情都动过），所以补一轮**只核代码事实**的复核，不重开设计方向。

小嘎读出 8 条：**4 条文字同步债**（schema 11/12、速查表与正文打架、E-11 fixture 版本、断言计数）、**2 条真洞**（落段未定义、判闸缝）、**1 条覆盖不全**（心跳只在事件边界）、**1 条前提已过期**（SPA 兜底 `..` 穿越——v0.25.0 实测四种写法全 404，代码注释里就写着修法，只留回归断言 E-14b）。

结论：**「方向、状态机、安全闸都立得住，不用再开一轮」**。8 条全并（§0.6，其中第 8 条半收），新增 6 条断言（E-08e / E-08f / E-14b / E-47~E-49），总数 50 → 56。
原文：`docs/reviews/REVIEW-20261202-v0.20-baseline-xiaoga.md`。

| 轮次 | 时间 | 谁 | 条数 | 处理 |
|---|---|---|---|---|
| 1 | 2026-11-24 04:40 | 千问 / 吉米奈 / 小克 | 21 | 收 19（含 2 条半收）、升级待拍板 2、自认措辞 1 处 |
| 2 | 2026-11-24 05:10 | 千问 / 吉米奈 | 14 | **收 13**（含 1 条半收：A/B 默认值改回 B）、0 驳 |
| 3 | 2026-11-24 05:20 | 千问 / 吉米奈 / 小克 | 11（4+2+5 阻塞项） | **全收，已修完**；三人均判「不用第四轮」 |
| 4 | 2026-12-02 | 小嘎（单人对基线） | 8 | **全收**：2 真洞 + 1 覆盖不全 + 4 同步债 + 1 半收（SPA 兜底前提已过期） |
| 5 | 2026-12-02 | 猫猫 / 小克 / 小嘎 | 20 | **收 18、半收 2**（导入不判 / 窗口漂移）；断言 57 → 57（改 3 条、无新增） |

### 定稿判定

**方向与状态机已定，四条产品决定已落（§13.1）**；第五轮只问「这四个决定会带出什么新洞」，**不再投票方向**。
收完若没有阻塞项 → v2.5 定稿；有阻塞项就改，最多再一轮（总轮次 ≤ 3，见 `podchat-group-review` §10.4）。

| 拍板项 | 六月 2026-12-02 决定 | 落成什么 |
|---|---|---|
| @ 外部时别人闭不闭嘴 | **设置开关** | `settings.external.mention_passthrough`：`'0'`=B 闭嘴（默认）、`'1'`=A 不闭嘴 |
| 外部能读多久历史 | **最近 50 条** | `floor = floorOf()`、`readStart=max(游标, floor)`；`EXT_READ_WINDOW=50` 常量，唯一真源 §4.3.1 |
| trigger 冷却 / 配额 | **30 秒 / 每 5 分钟 5 次** | `settings.external.cooldown_sec=30`、`quota_per_5min=5`，设置页可改、不重启生效 |
| 每群外部 agent 数 | **设置项，默认 1** | `settings.external.max_per_chat=1`，加成员时 409 `EXT_TOO_MANY_IN_CHAT`，改设置不回溯踢人 |

