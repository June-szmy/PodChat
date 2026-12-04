# CHANGELOG v0.21.14（识图上下文「两套口径」+ 按需重看）

> 基线：v0.21.13 / schema v11 / 85 套 3022 项全绿。
> 现在：**86 套 / 3081 项全绿**（并行 `--jobs=2`）。
> 方案：`docs/design/PLAN-20261127-图片上下文与重看-v3.md`（两轮评审定稿，六月 11-27 拍板四条）
> 评审：`docs/reviews/REVIEW-20261127-识图上下文与重看.md`
> 摘录：`docs/reference/SOURCE-SNIPPETS-20261127-vision.md`
> **零 schema 变更**（`vision.config` 是 settings 里的 JSON）
> by 知理 · 2026-11-27

---

## 0. 六月拍的四条

| # | 拍板 | 落地 |
|---|---|---|
| 1 | 窗口默认保持 1 | ✅ 默认 `windowTurns=1`，新增 0/1/2 三档（设置页可调） |
| 2 | `view_image` 带原图 | ✅ 能看图的 agent 拿原图，看不了的自动退描述 |
| 3 | `[图 #ref]` 只在给 agent 的上下文显示 | ✅ 占位行里是 `图 #<后8位>`，界面不动 |
| 4 | **PLAN-B 走乙：接受断链** | ✅ 摘要里只留 `[图片]`，细节靠 `view_image`；**不跑**「摘要前补描述」那笔钱 |

---

## 1. 修的是什么（一句话）

发图 → 中间跑一次滚动摘要 → 下一轮追问，agent 说「没拿到图」，
而且**连 `body.vision` 都不写**：图按 `round_token` 算还活着，L1 按 `summary_until_seq` 已经把它划走，
两套口径打架，全链**静默**。

**根因三条**：① 摘要把带图那条划到锚点之前（现场 `43 > 30`）；② 选图只看 `picked`，
图不在里面 → `hasCandidates=false` → 一个字不写；③ 那张图**从来没有 `imageText`**
（self 档只给被丢的图补描述），连摘要都没东西可转述。

---

## 2. 改了什么

### 2.1 三个口径彻底拆开（★ 本轮最贵的一课）

v2 方案把它们写成一个集合、加了 `seq > anchor`，**把主根因自己过滤掉了** —— 第 2 轮被猫猫和小克
各自代入现场数字独立抓到（`30 > 43` 为假 → 空集 → 照样静默 → 验收必挂）。

| 口径 | 函数 | 带不带 anchor | 为什么 |
|---|---|---|---|
| 预算上界 | `countInlineCandidates` | **带**（+ `session_id`） | 不该为进不了 L1 的图白留 1200 token |
| 差集全集 | `collectWindowImages`（新） | **绝对不带** | 「图滑出 L1」正是因为锚点推过了它 |
| 入口门 | `turn.ts` | — | `candidateCount > 0` → `upperCount > 0 \|\| windowHasImages` |

### 2.2 差集 + 占位 + `body.vision` 必写

- **差集** `diffOutOfContext()`：`窗口全集 − picked`，逐张报 `out_of_context`。
  ★ 两条排除必须和 `planInlineImages` 一致：① 消息本身在 picked 里；② 本轮有新图时旧图滑出**是设计如此**。
- **占位**：并进 `ctx.messages[0]`（system）**末尾**，不新增 message。
  ★ `attachVisionParts()` 用 `ctx.messages[i+1]` 贴原图，**插一条就全错位**。
  ★ 生成位置在 `assemble` **内部** —— 放 turn 侧追加，第二次装配就丢。
  ★ 第一版文案**不提 `view_image`**（那时工具还不存在）；**step 3/4 已上线，文案已改成「要看就调 `view_image`」**。
- **`body.vision` 判据**：`hasImageTurn` → `windowHasImages || outOfContext.length || reviewed.length`。
- **二次装配后重算差集**：占位自己占几十 token 可能把带图那条挤出去 → 用最终 `picked` 重算，
  不一致就**原地改 system 里那段占位**（不做第三次 build）。

### 2.3 三个 flag 不许混（猫猫抓的软闸洞）

`hasCandidates`（现行判据，不动）/ `windowHasImages`（`body.vision` 必写）/ `fromImageTurn`
（`memory_rethink` 软闸，**保持 = `hasCandidates` 不扩散**）。
★ 若把 `out_of_context` 混进 `fromImageTurn`，「图早就滑出、这轮只留个占位」的轮次会**静默禁止写 L3 核心记忆**。

### 2.4 `view_image`（按需重看）

| 项 | 做法 |
|---|---|
| 引用 | 上下文里 `图 #<后8位>`；工具收完整 id 或短码 |
| 短码歧义 | 命中多条 → **报错**（`ambiguous`），不许静默挑一条（千问） |
| 权限 | 按 **chat** 拒（沿用 `read_attachment`）；**同 chat 不同 session 放行** —— 「新会话问旧图」正是核心场景 |
| 能看图 | 原图作为一条 `role:'user'` 追加；**不跑 VLM、不写回**；有现成描述/缓存就附一句，没有只说「以原图为准」 |
| 看不了 | 现跑 `describeOne`（自己查 `vision_cache`，只有真跑才记账） |
| 注入点 | 原生：**整批 tool 之后**；非原生：**合并进那条聚合 user**（不新增第二条 user，防严格交替端点 400） |
| 去重 | 同轮同 `(msgId,index)` 只一次；L1 已带原图直接回「已在上面」；上限 `inlinePerTurn` |
| off 档 | 工具**不进 schema**（模型根本不知道有这能力） |
| 审计 | `op='image_view'`（和文本 `read` 分开），记账本，进 `body.vision.reviewed[]` |

### 2.5 顺手修的既有 bug

| # | bug | 实测算清 |
|---|---|---|
| D1 | `findPrevUserRoundToken` / `countInlineCandidates` **都不带 `sessionId`** | 新会话第一轮会把**别的会话**的图算成候选，违背 v0.6.1 |
| D1b | `lastN(chatId, 30)` 按条数取会挤丢 | 14 个活跃会话里 **2 个**的第三个 user turn 距最新 ≥36 条 → 改 SQL 按 session 取 |
| D2 | `read_attachment` 用**附件下标**查 `imageText`（那是**图片下标**） | 混发 `[a.pdf, b.png]` 会取错描述。live 库实测混发 **0 条** → 真缺陷、当前不可触发；`view_image` 用正确口径 |
| D3 | `read_attachment` 的 note 写「读不了原图」 | 上线 `view_image` 后改口 |
| — | **`windowTurns` 存不进库** | `PUT /api/vision` 白名单没这个键 → 设置页保存 **200 但库没变**。和 v0.21.12「清单里有、代码没做」同一类错 |

---

## 3. 新增验收：`accept-vision-context`（59 项）

不是断言返回值，而是**假端点录下请求体**（还照真 OpenAI 的规矩：`assistant.tool_calls` 后面缺 tool 就回 400）：

| 组 | 验什么 | 代表断言 |
|---|---|---|
| 现场复现 | 图 → 推锚点 → 追问 | `body.vision` **必须写**、`images=0`、`fallbacks` 含 `out_of_context`、`dropped[].msgId` 指向真图 |
| 占位 | 位置与措辞 | system 里有且**只出现一次**；带短码；说「滑出」不说「较早轮次」 |
| 阴性 | 别到处贴条 | 没图的追问 `body.vision` **不存在**、system 里没占位 |
| 隔离 | 新会话 | 不冒旧会话的图占位、不写 `out_of_context` |
| 边界 | 新图替换旧图 | 旧图滑出**不算异常** |
| 档位 | 0 / 1 / 2 | 夹具能区分：**仅 N-2 有图**测 2 vs 1，**仅 N-1**测 1 vs 0（评审点名的「永远绿」） |
| **`view_image`** | 真调工具 | 请求里**真的出现 image part**；tool 顺序合法（`assistant.tool_calls` → `tool` → `user`）；`reviewed` 有记录 |
| | 越权 / off | 跨 chat 被拒且不发图；off 档工具**不在 schema** |
| 源码闸 | 口径别再混 | `collectWindowImages` **不带** anchor；`countInlineCandidates` **带**；软闸 flag 没扩散；`reviewed` 没进 `VisionDropReason` |

---

## 4. PLAN-B（乙：接受断链）—— 六月拍定

摘要层**不做**「给 `imageText` 为空的图补描述」：那是一笔**每张图都要花一次 VLM 钱**的默认值改动，
chat 内的可追溯性已由「占位 + `view_image`」兜住；丢的只是**摘要（L2）里的叙事层**。

已知代价（写进 KNOWN-ISSUES）：图滑出 L1 后，摘要里只留 `[图片]（未识别）`。

---

## 5. 这一轮踩到的五条

1. **方案里的每个集合都要拿现场真数字代一遍** —— v2 的 `W` 加了 anchor，符号上完全合理，代入 `30 > 43` 直接空集。抓到它的不是读代码，是两个人各自算了一遍。
2. **占位不能是 message** —— `attachVisionParts` 用 `messages[i+1]` 对齐，插一条全错位。这条是读源码发现的，三人评审都没提。
3. **占位要在 `assemble` 内部生成** —— 在 turn 侧拼，二次装配一次就丢（千问钉死的顺序）。
4. **设置项加进 config 不算完，还要加进 PUT 白名单** —— 否则「保存 200、库没变」。
5. **假端点要像真的一样严格** —— 宽松的假端点会让「tool 顺序搞错了」永远测不出来（评审原话）。

---

## 6. 数字

| 项 | 前 | 后 |
|---|---|---|
| 套件 | 85 | **86** |
| 断言 | 3022 | **3081** |
| 新增套件 | — | `accept-vision-context` 59 项 |
| schema | v11 | **v11（零变更）** |

by 知理 · 2026-11-27
