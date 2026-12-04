# podchat 实现进度（对照 DESIGN.md v0.9）

> ⚠ **已被取代（2026-12-02 标注）**：这是 v0.9~v0.10 前后的进度快照（26 套 / 659 项 / schema v4），
> **不是现状**。逐套项数看 [`SUITES.md`](./SUITES.md)（生成物），当前状态看 [`../HANDOFF.md`](../HANDOFF.md) §0。
> 留在这里只作考古：想知道「某个 bug 当时怎么发现的」。

更新于 2026-11-20 10:45 · by 知理

## 一句话

**P0 / P1 / P2a / P2b / P3 成本面板 全部硬验收通过。**
上一轮把「真正缺的四条」补齐（摘要质量 / 成本面板 / 拖拽发图 / 会话分叉），
这一轮按千问第三轮评审又挖出**三个真 bug**（其中「分叉的上下文隔离」是最严重的一处），
并补了三套耐久验收（黄金集 / soak / 库血统）。
全套 **26 套 / 659 项断言全绿**，服务在 `http://127.0.0.1:2333`（`dist/server.js`，schema v4）。

---

## 分期对照

| 期 | DESIGN 验收标准 | 状态 | 证据 |
|---|---|---|---|
| **P0** | ① mock 下聊 20 轮 + 刷新记录还在 | ✅ | `scripts/smoke-p0.mjs` 10/10 |
| | ② real provider 可用（openai-compat 是产品默认） | ✅ | `scripts/accept-openai.mjs` 22/22（假端点：SSE 分块 / usage 最后一帧 / tool_calls 跨帧拼装 / 401·429 错误码） |
| | ②' Ollama 可达时同样跑通 | ✅ | `scripts/accept-ollama.mjs` 8/8（deepseek-r1:7b） |
| | ③ 流式中途 kill → 重启无僵尸气泡 | ✅ | `scripts/accept-reconcile.mjs` 8/8 |
| | ④ usage 四字段落库 | ✅ | model/tokens_in/tokens_out/latency_ms 全有 |
| **P1** | 多 agent 被 @ 后各自正确回复 | ✅ | `accept-p1b`：一次 @ 三人 → 三条不同 agent 的 done |
| | pooled 抽 2 人不重复 + 池子不够 LRU 补齐 | ✅ | `scripts/accept-p1.mjs` 9/9，连跑 3 轮累计 6 speaker |
| | **串行队列四边界** | ✅ | `scripts/accept-queue.mjs` 21/21（71s 超时收束 / 追加队尾 / aborted / reconcile） |
| | `[pass]` 不进 L1/摘要/索引 | ✅ | kind='pass' + FTS 摘除 + LIKE 也排除 + `visibleMessages(excludePass)` |
| | debug 面板能看清本轮注入了哪些段 | ✅ | `/api/chats/:id/debug` + 右栏「上下文」 |
| | key 落库是密文且错口令打不开 | ✅ | 密文 69B、行内 grep 不到明文、错口令 401、备份剥离密钥 |
| | **硬刹车六道 + 自动接力** | ✅ | `scripts/accept-brakes.mjs` 23/23 |
| **P2a** | 长会话 100 轮不爆窗 | ✅ | 预算器硬顶 0.75×contextWindow，超了按段砍 |
| | §8.5 三步验收（3 天前的事，内容和时间都对） | ✅ | 摘要 prompt 强制绝对日期；检索段渲染「N 天前 + 绝对日期」 |
| | 2 字中文查询能命中 | ✅ | `成语`→via=like，`四字成语`→via=both |
| | L3 四块 + persona 只读 | ✅ | agent 改 persona 被服务端直接拒 |
| | diff 版本链 + 一键回滚 | ✅ | `memory_revisions` 表 + 回滚 API |
| | **§8.7 可解释性** | ✅ | `scripts/accept-interactions.mjs` 30/30 |
| | **§8.5 三步验收（真跑版）** | ✅ | `scripts/accept-recall.mjs` 32/32 |
| **P2b** | 5 个记忆工具 / persona 护栏 / 回滚 / 导出 / 备份 | ✅ | 上一轮已通 |
| | **归档 / 分叉**（v0.6 补分叉；v0.6.1 补 L1 隔离） | ✅ | `scripts/accept-fork.mjs` 32/32 |
| **P3** | **成本面板**（v0.6 补；v0.6.1 补缓存价 + 按用途） | ✅ | `scripts/accept-cost.mjs` 42/42 |
| | 时间线观察台 / PWA / 向量检索 | ❌ | §19 列为不做 / 触发条件没到 |

**v0.6.1 新增的三套耐久验收**（千问第三轮评审建议）：

| 套件 | 项数 | 看什么 |
|---|---|---|
| `accept-goldset.mjs` | 25 | 20 条 query 的检索回归基线（30% 阴性对照）—— 改检索前后各跑一遍 |
| `accept-soak.mjs` | 11 | 长跑：上下文不爆 / 摘要链不退化 / DB 线性增长 / 无内存泄漏 |
| `accept-lineage.mjs` | 9 | 新建库 vs 老库：`db_lineage` 的「出生版本」不许撒谎 |
| `accept-export.mjs` | 26 | html 导出 XSS / 三格式字段清单 / 备份可恢复 + 密钥被剥 |

---

## 一、v0.9（2026-11-20 晚）：千问第四轮评审的三条

全文见 `docs/changelogs/CHANGELOG-v0.9.md`。DESIGN 升到 v0.9（§24），schema v6。

这轮没有新功能，全是「证据缺口」——她挑的问题里两条都是同一个形状：**代码是对的，但没有断言守着**。

| 改什么 | 文件 | 关键点 |
|---|---|---|
| 成本单价快照（五列） | `schema_v6.sql` + `core/cost.ts` | **老账不回填**（回填=伪造证据） |
| fork 隔离断言（+4 隔离 +1 阴性） | `scripts/accept-fork.mjs` | 以前靠「代码没写那段」，没断言 |
| 恢复演练（22 项） | `scripts/accept-restore.mjs`（新） | 真的换干净目录恢复一次 |
| 面板分开报「带快照/无快照」 | `web/Settings.tsx` 的 CostTab | 现值与历史值不混在一行 |

她说的「历史账会被按新价重算」**不成立**（面板读存下来的 `cost`），
但顺着查下去挖出更根本的：**没存当时的单价**，改完价目就解释不了某个数字怎么来的。

### v0.8（2026-11-20 傍晚）：联网搜索

全文见 `docs/changelogs/CHANGELOG-v0.8.md`。DESIGN 升到 v0.8（§23）。

**之前没有任何外部信息入口** —— agent 被问「XX 最新版本」只能靠训练知识硬猜，
猜错时你看不出来。和识图那个毛病同源：问题不在「有没有工具」，在**猜出来的东西没有任何标记**。

选型上放弃官方的 `deepseek_web_search` 服务端工具（它免费），因为实测**不能和 function 工具共存**
（同时声明 + `memory_search` 时模型跑去调记忆工具，`tool_search=0`），而 agent 天生带 5 个记忆工具。
改走原始 API + 自己声明工具，**这条路跨模型可用** —— 拿 `deepseek-v4-pro`
（自己 400 不支持服务端联网工具）实测跑通，4 次搜索 25 个 URL。

| 改什么 | 文件 | 关键点 |
|---|---|---|
| 搜索/抓取 + 配置 + 缓存无关的工具执行 | `core/websearch.ts`（新） | 失败一律降级成 `{ok:false,error}`，不抛 |
| 工具循环里和记忆工具并列 | `core/turn.ts` | **`tool_calls` 有几个就回几个结果**，少一个 400 |
| 设置页「联网搜索」页签 + 试搜按钮 | `web/Settings.tsx` | 没配时工具不注入 |
| 成本账本多一类 `search` | `core/cost.ts` | 千次 5 元，按次计费不是按 token |

### v0.7（2026-11-20 下午）：识图（VLM describe）

DESIGN v0.7（§22），schema v5（`vision_cache`）。这轮没单写 changelog，实现细节在 DESIGN §22 里。

图片 → 识图模型看一次 → 描述写回 `body.imageText` → **进 L1 和摘要，不进 FTS、不进 L2/L3**。
缓存键是 `(blob_hash, model_id)` —— 比 hub 多一个 model 维度（换模型要重看）。

### v0.6.3（2026-11-20 下午）：会话段的界面 + 一条「连锁 bug 链」

DESIGN 没动。全文见 `docs/changelogs/CHANGELOG-v0.6.3.md`。两件事：

**① 用户报「我点新会话并没有打开新会话」。** 后端一直是对的（建段 / 归档 / `?session=` 过滤 / sessions 列表都在），
坏在前端 `loadMessages()` 只传 chatId、也不拉 sessions 列表 —— 前端**根本不知道有分段这回事**。
DESIGN §5.1 第 434 行那句「下面按 session 分组显示，像 QQ 的日期分隔线」**从来没实现过**。

修法（六月选的「两侧都要」）：`lib/timeline.ts`（纯函数，能被脚本直接 import）+ 段间分隔线 + 顶部 `SessionBar` 切换器。
顺手补后端：新建/分叉/归档会话广播 `session_changed`（以前一个事件都不发，别的标签页不知道该重拉）。

**② 全套跑出一次「偶发红」，顺着挖出三层。** 最底层是真 bug：
前端和 22 个验收脚本的 `api()` 都无条件带 `Content-Type: application/json`，
而 DELETE 没有 body → Fastify 全部挡成 `400 FST_ERR_CTP_EMPTY_JSON_BODY`，请求没到路由。
后果：验收脚本清不掉自己的数据（live 库堆了 176 个测试 agent）、
**前端「遗忘一条记忆」按钮点了没反应**（调用处还把错吞了）。
上面两层是「handle 只有 1000 个槽」和「撞车时服务端 500 不回 409」。

| 改什么 | 文件 | 关键点 |
|---|---|---|
| 时间线分段 / 过滤 / 空段 / 排序（纯函数） | `web/lib/timeline.ts`（新） | 抽成纯函数才验得动「用户看到什么」 |
| 段间分隔线 + 焦点滚动 | `web/MessageList.tsx` | 点完新会话滚到新段，不掉到最底 |
| 顶部段切换器 | `web/SessionBar.tsx`（新） | 全部 / 某一段，带「进行中」「分叉」标记 |
| `loadMessages` 同时拉 sessions；新增 `newSession()` | `web/lib/store.ts` | 根因就在这一行 |
| 有 body 才带 Content-Type | `web/lib/api.ts` + 22 个脚本的 `api()` | DELETE 从此能通 |
| 遗忘失败不再吞错 | `web/MemoryDrawer.tsx` | 出错要有提示 |
| handle 撞车 → 409（创建 + 改名两条路） | `api/routes.ts` | 别再回空 body 的 500 |
| `uniqueHandle()` | `scripts/lib/unique.mjs`（新） | 时间戳+随机+计数器，替掉 `% 1000` |

live 库也顺手清了（清前备份 `data/backups/app-before-cleanup-20261120-141853.db`）：
173 个 agent → **1 个（知理）**，50 个 chat → **1 个（私聊，396 条消息不动）**。

### v0.6.2：KNOWN-ISSUES 第 5 条那一族

DESIGN 没动（仍是 v0.6.1），纯实现修 bug + 补可证伪的断言。全文见 `docs/changelogs/CHANGELOG-v0.6.2.md`。

一句话：**「duplicate 说 bump 但没 bump」不是影响小，是没有任何一条验收看得见它。**
改代码之前先加断言跑一遍，6 项红；修完 36/36 绿。顺手挖出同族第二个洞——
`retrieve()` 只 UPDATE 库、返回记分**前**的快照，`memory_search` 的 `hits` 恒少 1。

| 改什么 | 文件 | 关键点 |
|---|---|---|
| `bumpMemory()` 自己封顶并返回新值 | `core/memory.ts` | 封顶收进被调函数，调用方不会再漏 |
| agent 的 `memory_insert` 真调它 | `core/tools.ts` | 响应里带 `hits` / `importance` |
| 手动补录 API 真调它 | `api/routes.ts` | 与上面同一个口径 |
| 检索命中把记分后的值同步回返回值 | `core/memory.ts` 的 `retrieve()` | 修「库里变了、外面看不见」 |

### v0.6.1：千问第三轮评审挖出的三个真 bug

千问这份评审的定位很准：「绿了，但绿的是什么」。她四条建议里**三条实测成立**，
而且第一条是最严重的——我们上一轮刚做完分叉，**它其实是假的**。

### bug 1（最严重）：分叉的上下文隔离从来没生效过

千问说「fork 的语义没定义，26 项测的大概是能创建」。这话只说对了一半：
语义我们定过（不归档 / 不复制消息 / 不搬摘要），但 **L1 原文窗压根没按 session 过滤**。

`context.ts` 里：
```ts
const recent = lastN(chat.id, limit, { excludePass: true });  // ← 只有 chat_id！
```
`lastN → visibleMessages(chatId)` 只按 chat 取。于是：

| 场景 | 期待（session 级） | 实测（chat 级） |
|---|---|---|
| 新会话第一轮 | 2 条 / 17 token | **8 条 / 134 token** |
| 分叉第一轮 | 2 条 / 17 token | **11 条 / 178 token** |

**后果**：
- 「新会话」的弹窗写着「之后的对话从空的上下文开始」——**是假的**；
- 「分叉出去对比两种说法」**根本对比不了**，两条时间线看到的东西一模一样。

上一轮那 26 项断言全绿，是因为它们验的是「库里没有副本」，没人验「上下文里有没有」。

**修法**：`lastN(chatId, n, { sessionId })` + 排掉 `system_note`
（分叉起点那条「↘ 这一条会话是从…」是给人看的，DESIGN §5.2.1 明写它不进 L1）。
**回归**：`accept-fork.mjs` ⑩⑪⑫ 三条硬断言，直接盯 `why.segments.verbatim` 的 items。

### bug 2：摘要自愈可能造假日

千问指出「用 LLM 修 LLM 的输出，修出来的日期可能是编的」——**成立，而且比原来那个洞更严重**。

原口径只检查「有没有绝对日期、有没有相对词」。模型为了让摘要合规，完全可以**补一个原文里没有的日期**，
验证器照样放行。那比写「前几天」糟糕一个量级：
- 写「前几天」= 信息缺失，**看得出来**
- 编一个 11-17 = 信息伪造，**看不出来**，还会进 L2、进检索、滚进下一轮摘要

**修法两道闸**：
1. **日期集合包含关系**：摘要日期必须是原文日期的子集（`fabricated` 一出现就重试 → 降级）
2. **确定性事实块**：每份摘要末尾追加 `[覆盖 X ~ Y，累计 N 条消息]`，机械算出来的，零幻觉

第二道闸的意义：**即使模型那部分全是编的，这一行永远是真的**。

### bug 3：短串反义被静默合并

千问上上轮就说「含入率会误杀反义」，v0.5.3 用「归一化后逐字相同」判 conflict 修了。
但她这轮说的「第一轮那条我仍然认为是活的 bug」——**她要的正是这个**，而它真的有残余：

长度闸 `Math.min(...) >= 6` 把短串挡在 conflict 门外：

| 旧 → 新 | 修之前 | 修之后 |
|---|---|---|
| `用四字成语` → `不用四字成语` | extended（原地改文本，不写 superseded_by） | **superseded** ✅ |
| `要加班` → `不要加班` | extended | **superseded** ✅ |
| `今天可以` → `今天不可以` | **new（两条相反记忆并存）** | **superseded** ✅ |
| `别迟到` → `迟到` | **new（新串 2 字无 trigram）** | **superseded** ✅ |
| `3 天` → `5 天`（阴性对照） | new | **new**（保持不变，两件事不是改主意）✅ |

**修法**：conflict 的长度闸从「≥6 字」改成「≥6 字**或极性翻转**」+ trigram 为空时也跑一次精确骨架比对。

### 另外补的（成本口径）

千问说「价目 CRUD 齐了，但口径是否完整决定验收标准成不成立」——三条都对：

| 她说的 | 我们的处置 |
|---|---|
| prompt cache 的读/写单价与普通 input 不同 | ✅ 加 `price_cached` / `price_cache_write` + 账本 `tokens_cached`。**按全价收两遍**是实测确认的错误（缓存 800 token 时差 30%） |
| pass / 反思 / 摘要要按 purpose 拆一层 | ✅ 加 `byPurpose`：`chat` / `gate` / `summary` / `summary_heal` / `reflect` |
| 缺价目不能记 0 | ✅ 上一轮已经做了（`cost=0` + `unpriced` 标记 + `unpricedCalls`），她这条是确认我们的做法 |

---

## 二、上一轮做的四件事（2026-11-20 早段）

### ① 摘要质量：从「有代码没证据」到「三档自愈 + 43 条断言」

上一轮 REMAINING 把它列为「现在最该做的」——`summarizeSession` 的 prompt 要求「保留绝对日期」，
但**没有任何地方验证它真的保留了**。实测（`accept-summary.mjs` 第一次跑）：

- 摘要返回正常、日期也在 —— 但那是模型这次恰好听话，**不是系统保证了什么**
- 更要命的是验收方法本身：只看返回值，验不出「模型把 11-16 写成 11-17」或者「模型编了一个日期」

**所以这一轮改了两件事**：

| 改什么 | 怎么改 |
|---|---|
| 摘要输入 | 每条消息渲染成 `MM-DD HH:mm 说话人：正文`；`system_note` / `tool_result` / `pass` **一条都不进** prompt |
| 摘要输出 | 三档：一次过 → 带**具体违规词**重试一次 → 两版都坏就**降级成逐条原文摘录**（必然带日期） |
| 验收方法 | 用**假 OpenAI 端点录请求体**，直接断言 prompt 里每条消息都以 `MM-DD HH:mm` 开头、里面没有 `{"hits"` 机读串 |

为什么要假端点而不是 mock：mock 只能在返回值上做手脚，**看不到喂进去的 prompt**。
而「日期有没有渲染进 prompt」正是这一轮要验的核心。代价是脚本长了一点，收益是这条验收**真的能失败**。

顺带补的：摘要费用进账本 + `session.stats_json.summaryLast` 记 `attempts / degraded / violations / 每次试了什么`。

### ② 成本面板：从 `estimateCost() { return 0 }` 到能算准

上一轮的状态：`estimateCost()` 直接 `return 0`，`models` 表的价格列没人写，`/api/stats` 有聚合但没 UI。
**「这套东西烧不烧钱」是唯一看不见的口径。**

这一轮的落地：

- **`models.price_in / price_out`（元 / 百万 token）** + `GET/PUT/DELETE /api/prices`（PUT 是 upsert）
- **新表 `cost_ledger`**（schema v3）：`at / kind / chat_id / session_id / provider_id / model_id / tokens / cost / detail`
- **记账点三处**：turn 落库后、摘要落库后、反思落库后；**门控被拦下的 pass 也记**（DESIGN §7.2 a 明确要求）
- **`GET /api/cost?days=&chat=`**：一次给全 `byKind / byDay / byModel / byChat` + 价目表
- **设置页「成本」页签**：三个数字卡 + 按天柱状图（纯 div）+ 三张明细 + 价目录入

**一条设计判断**：没配价时 **`cost=0` 且标 `unpriced`**，不是静默记 0。
面板会显式说「N 次调用未配价」——「0 元」和「算不出来」必须能分开，否则这个面板的价值是负的（让人以为免费）。

**算得准**：`accept-cost.mjs` 里假端点固定回 `prompt_tokens=1000 / completion_tokens=500`，
配价 1 元 / 2 元每百万 → 每次调用必须正好 `0.002` 元。断言用 `1e-9` 精度比对，不是「大于 0」。

### ③ 拖拽发图 / 粘贴图片 / 自定义头像

- `POST /api/upload`：**原始 body**（不用 multipart，保持零依赖），内容寻址落 blobs，返回 `{blob,url,mime,size,image}`
- 前端：`dragover/drop` 挂 window 上（拖图进来时人会随手往屏幕中间扔）、`onPaste` 吃 `clipboardData.files`、
  「图片/文件」按钮也能选；待发区能一个个摘掉；**单文件失败不整批失败**
- 气泡：图片按 260px 网格排，点开 lightbox；非图片渲染成文件卡
- `POST /api/agents/:id/avatar`：自定义头像，缩略图由前端 Canvas 预缩（**服务端不装图像库**，DESIGN §16 第 9 条）
- 附件进上下文时渲染成「（附件：[图片 x.png]——图片内容你读不到，需要的话请用户描述）」：
  让 agent **知道自己收到了图**，但不假装能看见

### ④ 会话分叉：三条硬语义定死

上一轮 `forked_from` 字段在、逻辑无。这一轮补上，并且**把「不做什么」写进代码注释和 DESIGN**：

| 不做 | 为什么 |
|---|---|
| 不归档源 session | 归档 = 把对照组关了，分叉就没意义 |
| 不复制消息 | 同一个 seq 在两条 session 里意思不同，导出/审计/检索全失真 |
| 不搬摘要 | 摘要和 `summary_until_seq` 绑死；搬过来要么锚点错，要么提前灌结论 |

连带改了 `startNewSession()`：以前只归档 `activeSession()` 取到的那一条，
现在**归档该 chat 下所有 active** —— 多 active（两条时间线并存）是分叉带来的正常状态，
「新会话」的语义是「这段结束了重新开始」，只归档一条会剩下孤立的 active。

---

## 三、v0.6 那轮抓到的三个真 bug

### bug 1：blob 写进分片目录、读只找平铺

`writeBlob()` 写 `blobs/<hash 前 2 位>/<hash><ext>`（内容寻址分片，10 万个文件也不会一个目录塞爆），
`resolveBlob()` 只在 `blobs/` **平铺**找。**两边对不上，写进去的图永远 404。**

为什么以前没发现：此前只有**预设头像**（`preset:<slug>` 走静态资源，压根不进 blobs），
blob 读写这条路一次都没被走过。这一轮做拖拽发图正好撞上，`accept-attach.mjs` 第二条断言就挂了（`status=404`）。

修法：`resolveBlob()` 先找分片路径，再回落到平铺（老数据 / 手工丢进去的文件照样能读）。

### bug 2：dist 只拷了 `schema.sql`

`build-dist.mjs` 只 `copyFile(schema.sql)`，而 `db/index.ts` 的 `readSql('schema_v2.sql')` 找不到文件时
**被 catch 成空串**静默吞掉。

后果：**打包产物里 v2 的表（`memory_revisions` / `reflect_state`）从来没建过**。
反思一写就 `no such table: reflect_state`，而 12 套验收全绿也没抓到 —— 因为它们都跑 `tsx`，
读的是 `apps/server/src/db/`，**天然有文件**。

> 这是「开发期路径和生产路径不一致」的经典形态，而且被两层 catch 掩盖：
> 一层是 `readSql` 抛错、一层是 `schemaV2Sql()` 吞掉。

修法：`build-dist.mjs` 用正则拷**所有** `schema*.sql`；`schemaV2Sql/schemaV3Sql` 改成
找不到就 `console.warn`（不再静默）。这一轮新加的 `schema_v3.sql`（`cost_ledger`）同样受益。

### bug 3：谎报 Content-Type 能绕过上传白名单

第一版 `/api/upload` 的判定是「客户端声明的 mime 在白名单里就收」。于是：

```
POST /api/upload
Content-Type: image/png
<body>just some text, not an image at all</body>
→ 200 OK，存进 blobs，前端当图渲染
```

`accept-attach.mjs` 的「改扩展名骗不过去」那条断言直接把它点破了。

修法：`classifyUpload()` —— **声明是图片就必须真的是图片**（按文件头 PNG/JPEG/GIF/WEBP 判）；
反过来「声明 `application/octet-stream` 但文件头是图片」收下（很多浏览器拖拽给这个类型）。

---

## 四、方法论结论（两轮合起来，值得往下带）

1. **验收要能失败**。摘要那套如果只断言「返回值里有日期」，模型这次恰好听话就绿了 ——
   必须把**喂进去的东西**也断言，才验得出系统保证。假端点 / mock 记录这类「能看见输入」的手段值得多花代码。
2. **两套路径必然漂移**。`tsx` 读 src、`dist` 读打包目录 —— 这不是「可能不一致」，是「一定不一致」。
   `dist` 那条路必须单独跑一遍。
3. **「没数据」和「数据是 0」要分开表达**。成本面板如果不标 `unpriced`，用户看到 ¥0 会以为免费 ——
   这比没有面板更糟。
4. **静默 catch 是最贵的 bug 温床**。`schemaV2Sql()` 那个 `catch { return '' }` 藏了一个「表从没建过」的事实，
   藏了整整一个版本。
5. **（v0.6.1）「库里没有」≠「上下文里没有」**。上一轮 fork 验了「消息没复制进新 session」，
   全绿——但 agent 的 L1 照样读到了全部历史。**验收要盯「它看到了什么」，不能只盯「库里存了什么」**。
   这是这一轮最贵的一课。
6. **（v0.6.1）自愈机制一定要有「不可伪造的兜底」**。任何「让模型再试一次」的自愈，
   都要配一个**算出来的**事实锚——否则修出来的东西可能比原来更糟（编日期 > 说「前几天」）。
7. **（v0.6.1）阴性用例决定验收的含金量**。千问说这轮踩的坑全是「阴性缺失」导致的，成立：
   `accept-dedupe` 只有阳性断言时，把 `tagIds` 整段删掉照样绿。现在黄金集里 30% 是阴性对照。

---

## 五、落地的实现细节（几轮下来定下的，仍然成立）

1. **`agents.kind` 的语义**：schema 里是 `hosted|external`，不是 `agent`。判断能不能发言用 `kind !== 'user' && enabled === 1`。
2. **推理模型的 thinking 字段**：Ollama 的 `deepseek-r1` 放 `message.thinking`，不是 `reasoning_content`。两路都收。
3. **`appRoot()` 的判定**：打包后入口是 `<root>/dist/server.js`，`import.meta.url` 的目录就是 `<root>/dist` 本身，按 `basename === 'dist'` 判。
4. **`0.995^h` 改按天**：`0.995^(天*24)` 再乘 0.85 + 0.15 兜底。
5. **mock 走环境变量调速**：`PODCHAT_MOCK_DELAY_MS` / `PODCHAT_MOCK_CHUNK_MS`；`/api/__mock__/script` 与 `/api/__mock__/clear`（只绑 127.0.0.1）。
6. **预设头像用 `preset:<slug>` 存**，不占 blobs 也不进 DB blob。
7. **默认端口 2333**（v0.5.1 从 14514 改的）。
8. **冷却 scope 默认 `continue`**（见差异表第 3 条）。
9. **分叉的 `started_at` 强制 +1ms**：同毫秒连分叉两次时 `activeSession()` 才不会取错时间线。
10. **`cost_ledger` 是流水，改价目不改历史**：价目是「当时的价」。
11. **缓存价留空 = 按输入价算**（保守口径）：`price_cached` 为 NULL 时不假装便宜，
    而是老老实实按全价——因为「不知道缓存价就该少收」是一个会让人低估账单的假设。
12. **`db_lineage` 的「出生版本」要么是真的，要么写 unknown**：
    老库迁移时**绝不能**把当前版本写成出生版本（那是假的，报 bug 时会误导）。
    判断「已记过」的标志是 `design_version_at_create` 这一行在不在，不是 `schema_version` 表——后者被 migrate 跑两次时会误判（实测踩到）。
13. **soak 的 DB 增长断言要验「线性」不是「绝对值」**：每轮约 8KB（body_json + usage + why）是正常的，
    要抓的是超线性（那才说明有东西在无限累积）。
14. **（v0.6.2）`bumpMemory()` 自己封顶、自己返回新值**：`importance` 的上界收进函数内部
    （`Math.min(1, 传入值 ?? 当前值 + DEFAULT_BUMP)`），别在调用方手算 ——
    以前 `reflect.ts` 算、`tools.ts` / `routes.ts` 压根不算，同一个约束三种写法。
    返回值也必须是 **bump 之后**的整条，否则调用方的响应就是「库里变了、外面看不见」。
15. **（v0.6.2）`retrieve()` 要把记分后的值同步回返回值**：命中会 `UPDATE ... hits=hits+1`，
    但返回的 `h.memory` 是 UPDATE **前**的快照 —— 于是 `memory_search` 的 `hits` 恒比库里少 1。
    现在返回前 `h.memory = { ...h.memory, hits: hits+1, lastHitAt: now }`。

---

## 六、验收怎么跑

```powershell
# 起服务（★ 改完服务端必须重建，否则跑的是旧代码）
$env:TMP="$PWD\tmp\esbuild-tmp"; $env:TEMP=$env:TMP
node node_modules/typescript/bin/tsc -p apps/server/tsconfig.json
node node_modules/vite/bin/vite.js build --config apps/web/vite.config.ts
node scripts/build-dist.mjs
Get-NetTCPConnection -State Listen -LocalPort 2333 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-Process node -ArgumentList 'dist/server.js' -WorkingDirectory $PWD -NoNewWindow

# 全套（26 套 / 659 项，约 13 分钟）
node scripts/accept-all.mjs
```

单套：

| 脚本 | 验什么 | 端口 | 项数 |
|---|---|---|---|
| `smoke-p0.mjs` | 20 轮 mock + 留存 + usage | 2333 | 10 |
| `accept-reconcile.mjs` | 流式中途 kill → reconcile | 14599 | 8 |
| `accept-openai.mjs` | openai-compat adapter（假端点） | 14602 | 22 |
| `accept-p1.mjs` | pooled / LRU / mention 整词 | 2333 | 9 |
| `accept-queue.mjs` | 串行队列四边界（约 3 分钟） | 14601 | 21 |
| `accept-p1b.mjs` | 加密 + pass 管线 + 多 agent（要 tsx） | 2333 | 24 |
| `accept-brakes.mjs` | 硬刹车七条 + 自动接力 | 14603 | 23 |
| `accept-interactions.mjs` | 引用 / Markdown / 可解释性 / 未读 | 14605 | 30 |
| `accept-p2a.mjs` | 记忆三层 / 检索 / persona 护栏（要 tsx） | 2333 | 18 |
| `accept-recall.mjs` | §8.5 三步验收（真跑版） | 14607 | 32 |
| `accept-dedupe.mjs` | 判重四档 + **短串反义** + 标签回路 + **记账可证伪** + 归档反思 | 14609 | 36 |
| `accept-passphrase.mjs` | 改口令 DEK 重包裹（要 tsx） | 2333 | 12 |
| `accept-summary.mjs` | 摘要 prompt 日期渲染 / 过滤 / 增量 / 自愈 / **防造假日** | 14611 | 52 |
| `accept-cost.mjs` | 价目 / 计价精度 / **缓存价** / 四维聚合 / **按用途** | 14613 | 42 |
| `accept-attach.mjs` | 上传契约 + blob 读写一致 + 头像 | 14615 | 22 |
| `accept-fork.mjs` | 分叉三语义 / 防呆 / **L1 按 session 隔离** | 14616 | 32 |
| **`accept-timeline.mjs`** | **会话段时间线：分段 / 切换 / 空段 / 广播（前端纯函数 + 服务端契约）** | 14617 | 32 |
| **`accept-agents-handle.mjs`** | **handle 唯一性 + 冲突契约（偶发红的根因）** | 14618 | 15 |
| **`accept-vision.mjs`** | **识图：缓存 / 失败不入缓存 / 不进记忆 / 每轮上限（假 VLM 端点数调用次数）** | 14619 | 41 |
| **`accept-websearch.mjs`** | **联网搜索：多调用回灌 / 降级 / 上限 / 不进记忆（假搜索端点）** | 14621 | 32 |
| **`accept-goldset.mjs`** | **检索黄金集（20 条 query，30% 阴性对照）** | 14631 | 25 |
| **`accept-soak.mjs`** | **长跑：上下文/摘要链/DB/内存（`--rounds=N`）** | 14633 | 11 |
| **`accept-lineage.mjs`** | **新建库 vs 老库：出生版本不许撒谎** | 14641 | 9 |
| **`accept-export.mjs`** | **html 导出 XSS / 三格式字段 / 备份可恢复** | 14651 | 26 |
