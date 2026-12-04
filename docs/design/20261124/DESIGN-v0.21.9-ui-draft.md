# DESIGN v0.21.9 草案：浮层 / 侧栏 / 限高 / 审计分页 / 成本页 / 同模型省电档

> 状态：**v1.5 定稿候选** —— 四轮评审全部收口（§0.3 第一轮 / §0.4 第二轮 / §0.5 第三轮补问千问 / §0.7 定稿轮）。
> 落地拆成 **v0.21.9**（界面 / 分页 / 同模型省电档）与 **v0.22.0**（成本币种，唯一动库的一节）。
> 相关：`docs/design/spec/08-界面与配置.md` §10.5.1 / §10.7 / §11.1 / §30；`docs/design/spec/07-文件与共享区.md` §29.15。
> 上一轮：v0.21.8「界面布局九件事」。
>
> by 知理 · 生成于 2026-11-24 17:20 · v1.1 17:45 · v1.2 18:10 · v1.3 18:35 · v1.4 19:30 · **v1.5 20:10（定稿轮：三人 12 条，全部一行级修正）**

---

## 0. 一句话

六件事，全是「已经能做但用起来别扭」：**档案卡与设置面板能挪位置**、**记忆与预览收进可开可收的右侧栏**、
**长列表给限高和滚动条**、**审计从「更早的」改成真分页**、**成本页补排版 + 美元 + 汇率 + 人工补充**、
**省电档允许选主档同一个模型（只换思考强度）**。

---

### 0.1 六月已拍板（2026-11-24）

| # | 决策 | 内容 |
|---|---|---|
| 1 | **侧栏方案 A** | 右栏原地展开：导航态 240 ↔ 内容态 520，不开第四列 |
| 2 | **单位切换全站跟随** | 成本页、气泡用量角标、识图缓存一起切（**搜索计费说明不跟随**，v1.2 改） |
| 3 | **人工补充写进 `cost_ledger`** | 不另建表、不另存 settings |
| 4 | **价目表记录录入币种** | v1.2 收敛成一列（见 §6.2.3） |
| 5 | **成本页四个维度块换成 `DataTable`** | 接受模型名被省略号截断（全文进 `title`） |
| 6 | 浮层**只移动不改大小** | — |
| 7 | 不记浮层位置 | 不写 localStorage |
| 8 | 档案卡与记忆**保持互斥** | 开一个就关另一个 |
| 9 | **省电档允许同模型** | 见 §7 |

### 0.2 七个必须先回答的问题

1. 「挪位置」改坐标还是偏移？为什么不能 `fixed + left/top`？→ §2.2
2. 非模态之后什么时候关？→ §2.3 / §2.6
3. 侧栏三档宽度怎么和现有 `--right-w` 共存？→ §3.2 / §3.9
4. 限高为什么会让「滚轮滚不动」？→ §4.3
5. 审计分页为什么不能沿用 `before` 游标？→ §5.1
6. 账本存人民币、价目可录美元——哪个是真的钱？→ §6.2.1
7. 省电档为什么不让选主档模型？→ §7.2（不是设计决定，是实现时顺手加的闸）

### 0.3 v1.1 → v1.2 改了什么（第一轮三人评审，逐条判定）

> 评审原文：`docs/reviews/REVIEW-v0.21.9-draft-千问.md` / `-吉米奈.md` / `-小克.md`。
> 判定口径和历次一样：**按事实改，不按「谁说过」改**。认错的写出来，驳回的写理由。

| # | 谁提的 | 意见 | 判定 | v1.2 怎么改 |
|---|---|---|---|---|
| 1 | 吉米奈 | 删 `turn.ts:224` 的 `model !== agent.model_id` 会击穿「回退不夹带」 | **✅ 全对，最重的一条** | 不删守卫，改**显式 `folded` 标记**（§7.4 第 2 处） |
| 2 | 千问 | §7 四处不够，`runtimeFallback` 写入点漏了 | **✅ 对** | 补第 5 处 `turn.ts:145-148`（闩锁**消费**路径）→ 五处（§7.4） |
| 3 | 吉米奈 | 顶部夹边界允许标题栏飞出屏幕，再也拖不回来 | **✅ 对，真设计缺陷** | `clampFloatPos` 加「标题栏必须完整在视口内」（§2.5） |
| 4 | 吉米奈 / 小克 | `anchor` 只用 `ts` 挡不住同毫秒新写入 | **✅ 对** | 锚点改复合 `{ts, seq}`（§5.3） |
| 5 | 吉米奈 | 4MB 尾部窗口滑动 / 10MB 轮转会让 `total` 变、页面漂 | **✅ 对** | 新增 `stale` 检测：窗口左端移了或文件换了 → 强制回第 1 页并提示（§5.4） |
| 6 | 吉米奈 | `<1080` 时 `RailSheet`(170) 盖死档案卡(140) | **✅ 对** | `<1080` 改为「点成员先关 sheet 再开卡」（§3.7） |
| 7 | 吉米奈 | 互斥只写了「开记忆→关卡片」，漏了「开预览→关卡片」 | **✅ 对** | 补进 §3.6 |
| 8 | 吉米奈 | 桌面端 `Esc` 会把常驻右栏和档案卡一起关 | **✅ 对** | 定 Esc 优先级，且常驻侧栏不吃 Esc（§2.6） |
| 9 | 千问 / 小克 | `hidden` 属性会被 `.wrap { display:flex }` 覆盖 | **✅ 对，已核实** `FilesPanel.module.css:3` 就是 `display: flex` | 改用 `.railHidden { display: none !important }`（§3.8） |
| 10 | 吉米奈 | `ZERO_OFFSET` 是常量，写不出「每次返回新对象」 | **✅ 对，我自相矛盾** | 改成函数 `zeroOffset()`（§2.4） |
| 11 | 吉米奈 | R-3 措辞反了（应为「卡片盖住设置页」） | **✅ 对** | 改（§12） |
| 12 | 吉米奈 | 美元视图总账与人工原币账单对不上 | **✅ 对** | 人工条目按**录入时汇率**显示原值（§6.3.4） |
| 13 | 吉米奈 | `（未设汇率）` 拼进每格会撑爆数字列 | **✅ 对** | 改成面板顶部一行提示，不进单元格（§6.2.4） |
| 14 | 吉米奈 / 小克 | `detail LIKE 'manual:%'` 身兼三职且自我矛盾 | **✅ 对，是我一边说别塞 detail 一边塞** | 改用 `kind='manual'`，`detail` 保持纯备注（§6.3.2） |
| 15 | 吉米奈 | 搜索计费「每 1000 次 ¥5」是静态参考，不该跟着汇率漂 | **✅ 对** | 从「全站跟随」里划掉（§6.2.4） |
| 16 | 吉米奈 / 千问 | 前后端各算一套分页边界会漂 | **✅ 对** | 服务端唯一真源，`lib/paging.ts` **只做展示格式化**（§5.6） |
| 17 | 吉米奈 / 小克 | 动了 schema 却不升版本 | **✅ 对，我这条判错了** | 升 **v11**，单独发 v0.22.0（§6.5） |
| 18 | 小克 | §6.4「真正的 schema 变更」与 §14「不升」打架；且导入导出没交代 | **✅ 对** | 同上；补导出/导入口径（§6.5） |
| 19 | 小克 | `price_fx_rate` 显示旧汇率会误导 | **✅ 对** | 价目表**只留 `price_currency` 一列**，显示 `¥14.40 · 按美元录入`（§6.2.3） |
| 20 | 小克 | `byDay` 日界线本地还是 UTC 没写 | **✅ 对** | 写明走本地时区（沿用 `dayKey()` 现状）（§6.3.6） |
| 21 | 小克 | 人工补充输入校验 / 改账要不要进审计 没写 | **✅ 对** | 补校验表与审计口径（§6.3.7 / §6.3.8） |

**驳回或降级的 7 条**（附理由，见各节）：

| 谁提的 | 意见 | 为什么不改 |
|---|---|---|
| 千问 | `R1`：服务端返回 `page/pageCount` 又是客户端算 → 保留一份 | **部分采纳**：只留服务端口径，`lib/paging.ts` 降级成格式化（已并入 #16）。 |
| 小克 | 砍掉 `contentW` 单独 key，一个宽度就够 | **驳回**：导航 240 和内容 520 是两种信息密度，合并后要么名单被撑宽、要么内容被挤窄。见 §3.2 反例。 |
| 小克 | 砍掉 anchor 三件套，改行号/字节位置分页 | **⚠️ 我判错了**（见 §0.4 #1）：行号确实不行，但**绝对字节偏移**可以，而且比 `{ts,seq}+mark` 稳得多。v1.3 已按他说的改。 |
| 小克 | 砍掉 `price_currency` + `price_fx_rate` 两列 | **部分采纳**：砍 `price_fx_rate`（#19），留 `price_currency`。 |
| 小克 | 删掉测试数量（69→73、24 项那些） | **驳回**：这个项目的项数**不是手写目标**，是 `scripts/accept-count.mjs` 从脚本实跑结果对账出来的。删掉等于放弃对账。见 §11.1。 |
| 小克 | §2 那 24 条拖动断言太多 | **驳回**：其中 #1-11 是可失败边界，#12-24 是源码接线断言——**这个项目栽过「字段在、判定在、就差一根线」五次**，接线断言不能省。 |
| 小克 | §7 「没进过设计稿」要 grep 再写 | **采纳**：已 grep，§30 与 v0.19 草案里 `same_model` 命中 0 次（详见 §7.2 的取证命令）。 |

**评审自己也有两处事实错误**（记下来，免得下次照抄）：

| 谁 | 说法 | 事实 |
|---|---|---|
| 千问 | 「如果 `turn.ts` 里还有独立于闩锁的 404 直回退路径」 | 有，但**不是独立路径**：`turn.ts:536` 那一个 `catch` 同时由 `!latchedFlag` 和 `model !== agent.model_id` 两个条件守着。真正漏的是**闩锁消费点** `turn.ts:145`（千问自己在第 2 条里补对了）。 |
| 小克 | 「`brakes.ts` 可能读 `cost_ledger` 聚合，人工补充会触发预算闸」 | **不成立**：`brakes.ts:120` 读的是 `spend?.cost`，`spend` 来自 `orchestrator.ts:195` 的 `sessionSpend(session.stats_json)`，与 `cost_ledger` 无关。§6.3.9 的口径本来就是对的。 |

### 0.4 v1.2 → v1.3 改了什么（第二轮 5 条硬修正）

> 第二轮在**同一个群**里问（`v0.21.9 设计稿评审群 · 第二轮`），三人同时看到 v1.2。
> 吉米奈和小克都判「还要再改一版」，而且**两人在独立作答下指出了同一批问题** —— 这种情况按事实收。
> 千问这轮**因为 4 分多钟一直 streaming 没出字**（服务端断流，不是它的问题），所以第二轮没有它的意见。

| # | 谁提的 | 我的 v1.2 写法 | 为什么错 | v1.3 改成 |
|---|---|---|---|---|
| 1 | 吉米奈 + 小克 | 审计锚点 `{ts,seq}` + `mark` 指纹 + `stale` | 三条独立的坏：① `mark.rotated` 是布尔值，回传后没法比对（服务端无状态）② `seq` 是**相对 4MB 切片**的 0 起行号，窗口一滑整体位移，同毫秒问题从后门回来 ③ 只要文件在 4MB~10MB 且群里有活动，窗口几乎每翻一页都在右滑 → `stale` 过敏，**永远翻不到第 2 页** | **`seq` 改成行首绝对字节偏移**（`Buffer` 按字节找 `\n` 累计，中文 3 字节），`stale` 只保留一条判据（见 §5.4） |
| 2 | 吉米奈 + 小克 | `clampFloatPos` 约束② 写 `y <= 0` | **不等号写反**。视口坐标顶边是 0、往下为正，`y <= 0` 是把浮层锁在屏幕外，应该是 `y >= 0`。而且 `y + h >= HANDLE_MIN` 在 `y >= 0` 时恒真，防下沿应为 `y <= vh - HANDLE_MIN` | 见 §2.4 的完整约束表 |
| 3 | 吉米奈 + 小克 | §6.3.4「美元视图：API 按当前汇率、人工按录入原值，总额两种口径相加」 | **新旧两头都不成立**：`byDay`/`byKind`/`byPurpose` 是服务端聚出来的**单个人民币数**，前端拆不开里面有多少是锁死的美元原值；要么明细和汇总自相打架，要么所有聚合接口改成双字段（`formatMoney` 单一真源就破了）。而且汇率一变，只有 API 那半边在动，那个总额**既不是当时的美元也不是现在的美元** | **汇总统一按当前汇率**，只在人工**明细行**显示「录入 $100 · 当前约 $102.86」 |
| 4 | 小克 | §6.4 说 v0.20 在排队升 v11，然后又让 v0.22.0 占 v11 | 同一个撞车换了说法。已核实 `DESIGN-v0.20-external-draft.md:49` 明写「schema **v11**：只加一张 `external_keys` 表」 | **v0.22.0 用 v12**，v11 留给 v0.20 |
| 5 | 吉米奈 + 小克 | §7.6 `norm(entry.reasoning) === norm(agent.reasoning)` | **漏报**：省电档留空时运行时会**继承主档**的思考值。主档 `high` + 省电档留空 → `norm('') !== 'high'` 不报 warning，可实际跑起来就是 `high`，一分钱没省 | 先算实际生效值 `effAlt = entry.reasoning \|\| agent.reasoning` 再比 |

**另外 4 条我核实后确认「不用改」**（留证据，免得下轮又被提）：

| 谁提的 | 说法 | 核实 |
|---|---|---|
| 吉米奈 + 小克 | 404 当场重试那发请求会夹带省电档的思考值 | **已核实不会**：`turn.ts:543` 就是 `requestParams = { ...params }`，把整个 params 重置回主档（注释写着「回退主档：思考值也回主档的，不夹带省电档的」）。`folded` 标记是给**同模型**那条新路用的，异模型 404 这条路本来就是对的。**但验收要补一条断言钉住它**（§7.12 #6b）。 |
| 吉米奈 + 小克 | `turn.ts:212` 的 `no_tools` 回退可能是第三处 | **已核实不是**：`turn.ts:208` 的条件里已经有 `model !== agent.model_id`。同模型时 `model === agent.model_id`，这个分支**根本进不去**，不会「自己回退给自己」。 |
| 吉米奈 | `railWidth` 签名缺 `leftW`、缩宽规则自相矛盾 | **对，采纳**（见 §3.9） |
| 吉米奈 + 小克 | `cost_ledger.kind` 加 `'manual'` 前要查 CHECK 约束 | **已核实无 CHECK**：`schema_v3.sql:15` 是 `kind TEXT NOT NULL`，没有约束。加值不用迁表。 |

---

### 0.5 v1.3 → v1.4 改了什么（第三轮：单独补问千问）

> 千问第二轮在群里读到 v1.2 后**一直 streaming、一个字没吐**，挂了四分多钟 —— 服务端断流，不是它拒答。
> 第三轮**只单独问它**（不拉群，免得把吉米奈和小克再烧一遍），给它看 v1.3。
> 原文：`docs/reviews/REVIEW-v0.21.9-draft-补问-千问.md`

| # | 千问的意见 | 判定 | v1.4 怎么改 |
|---|---|---|---|
| 1 | **升 schema 的理由，吉米奈/小克和我都不对**：3 个可空列本身 v6/v7 先例成立；真正「动库」的是 `cost_ledger.kind` 开了新枚举值 `'manual'` —— 旧代码没有这个分支，那笔钱会进聚合、`calls` 不涨，**必然**出现「0 次调用花了 120 元」 | **✅ 全对，最值钱的一条** | §6.4 重写：把「为什么升」从习惯变成具体的坏结果 |
| 2 | 版本号**不该在设计稿里锁死**：`§11.5 #40` 写 `=== 12`，等于把发布顺序固化进验收（成本先合 / v0.20 延期就假红） | **✅ 对** | 断言改成「`> 10` 且三条 `ensureColumn` 都在」；另建 `docs/reference/SCHEMA-REGISTRY.md` 登记表 |
| 3 | **旧代码遇到高于自己的 `SCHEMA_VERSION` 是拒启还是照跑？** 这条不补，升号的收益等于没拿到 | **✅ 对，稿子漏了** | §6.4 补：**WARN 但继续跑，不拒启**；且 WARN **必须在 `/api/health` 里可见**（不是只写 stdout） |
| 4 | **`ino` 在便携盘上是废的**：FAT32/exFAT 上 `fs.stat().ino` 常年 0，而 10MB 轮转是 rename，新文件 `size` 很可能 ≥ `endBytes` → **判不出 stale → 读出完全无关的行（错数据，不是烦）** | **✅ 对，比 v1.3 那个更危险** | §5.4 判据改成 **`headHash`（切片左端那一行的 sha256）**，`ino` 只做诊断不进判据 |
| 5 | `lines.slice(1)` 会白丢最老一条 | **⚠️ 一半对**：`audit.ts:87` 已经带了 `start > 0` 判断，不会误丢。但**这个语义是被依赖的**，必须用断言钉住 | §5.4.1 + 验收 #17b |
| 6 | `clampFloatPos` 的坐标系没统一：注释说视口坐标、约束表没说是哪个，作用在偏移上 `y >= 0` 就反了 | **✅ 对** | §2.4 约束表**全部按视口坐标**表达，最后一步才返回偏移；坑 4 的编号也对齐了 |
| 7 | 美元视图改对了，但 §10 诚实边界 #4 和 §9「不做」表还挂着旧说法，等于把混合口径从后门放回来 | **✅ 对** | 两处都改了 |

### 0.6 六月拍板（2026-11-24 19:20）

| # | 决策 | 影响 |
|---|---|---|
| 1 | 成本表截断模型名：**可接受** | 不用改，原文进 `title` |
| 2 | **人工补充不跟「重置」一起清** | ★ §6.3.5 重写；验收 #34 改判据 |
| 3 | 同模型省电档**不强制**必须换思考 | §14 #4 从「待拍板」变成已定，只给 warning |

> ★ 第 2 条改了一处**语义**：`POST /api/cost/reset` 只清 API 流水（`kind != 'manual'`），
> 人工补充保留。后果是「重置后 `totalCost` 不会归零」——**界面必须让这件事看得见**。

### 0.7 v1.4 → v1.5 改了什么（第四轮：定稿轮，同一个群三人同时看）

> 定稿轮问的是**「能不能定稿开工」**，三人独立作答，结论都是
> **「还要改，但都是一行级改动，改完就能开工，不用再开一轮」**。
>
> 原文：`docs/reviews/REVIEW-v0.21.9-draft-第4轮-{千问,吉米奈,小克}.md`

| # | 谁提的 | 问题 | 判定 | v1.5 怎么改 |
|---|---|---|---|---|
| 1 | 三人一致 | **`{ino, endBytes}` 旧判据还残留在 §5.2 末 / §5.3 / §8 #6 / §11.1 / §11.4 #14 五处** —— 不变量和验收清单是实现的最后依据，照它们写就把 `ino` 又塞回判据，便携盘上照样漏判 | **✅ 全对，最要紧** | 五处全改成 `{startBytes, endBytes, headHash}` |
| 2 | 吉米奈 | **`startBytes` 和 `slice(1)` 打架**：首次查 `slice(1)` 后记下第一条完整行的行首，第 2 页再按 `[startBytes, endBytes)` 读会**再次** `slice(1)`，把第一条完整行再切掉一次，`total` 每页少 1 | **✅ 对，我完全没想到** | `readAuditTail()` 加 `aligned`：**翻页时严禁 `slice(1)`**（§5.3 / §5.5）；验收 #14b |
| 3 | 小克 | `startBytes >= size` 时 `hashOfLineAt` 会读文件外 | **✅ 对** | `stale` 加一条腿；验收 #17a |
| 4 | 三人一致 | **§7.5「`folded` 只需覆盖同模型」写反了**：`folded` 标的全是**异模型折回**；同模型根本不进回退分支，恒为 false | **✅ 全对，确实写反了** | §7.5 重写成「四种场景 × `folded`」表 + 一句话结论 |
| 5 | 小克 | **闩锁折回那条路没断言**：#6 测 `no_tools`、#6b 测 404、#9 测同模型，闩锁这条**没人测** | **✅ 对** | 验收加 #9b |
| 6 | 吉米奈 | **§3.4 点档案卡「记忆抽屉」漏设 `railOpen = true`**：卡片关了、侧栏不开，窄屏/收起态直接断链 | **✅ 对，真 bug** | §3.4 补上 |
| 7 | 吉米奈 | **§2.4 约束 ⑥ `rectX = 0` 把宽浮层的 ✕ 钉死在屏外**（1120px 设置页在 1100 窗里），拖不回来 | **✅ 对** | `rectX` 夹 `[vw - w, 0]`，允许左右都挪 |
| 8 | 千问 | §3.9 `available` 可为负（视口 < 548 时算出负宽度） | **✅ 对** | 加 `Math.max(0, ...)` |
| 9 | 小克 | §6.3.5 与重置回执**硬写 `¥`**，美元视图下单位混用 | **✅ 对** | 改成走 `formatMoney()` |
| 10 | 千问 | **§6.4 的 WARN 拦不住它想拦的东西**：旧版代码里根本没有这段 WARN，「升号拦住旧代码」在**降级**方向上是空承诺 | **✅ 对，最扎心** | §6.4 改写：真正兜底是**发版硬校验 + KNOWN-ISSUES**，WARN 只是辅助 |
| 11 | 吉米奈 | §2.5 坑 4 还写「约束 ②」（§2.4 说它指约束 ①） | **✅ 对** | 改成「约束 ①」 |
| 12 | 吉米奈 | §6.5 / §11.5 #39 措辞「退化成当前汇率口径」会被读歪 | **✅ 对** | 改成「显示按当前汇率，副标没有原值」 |

**三人结论一致**：

| 评审 | 一句话 |
|---|---|
| 千问 | 还要改（五处旧判据 + `folded` 写反），全部一行级，清完即可定稿 |
| 吉米奈 | 还要改（六处 `{ino,endBytes}` + 二次切行 + 记忆抽屉断链 + 宽浮层 ✕），改完直接定稿开工 |
| 小克 | 还要改（五处旧判据 + `folded` 写反 + 闩锁缺断言 + WARN 只在新版存在），改完即可开工，不用再开一轮 |

> ★ **最好的一个发现是吉米奈的「二次切行」**：不是概念错误，是我在 v1.4 里把
> 「首行被切开要丢掉」这个老兜底和「已对齐行首的切片」混在一起了——同一行代码在两个场景下
> 要**相反**的行为。这类 bug 只有照着实现路径走一遍才看得见。
>
> ★ **第二好的是千问的 WARN 那条**：它戳破了「升号能拦住旧代码」这个我默认成立的假设。
> 升号只对「新代码读旧库」有用；「旧代码读新库」方向上，唯一能拦住的地方是**打包和恢复演练**，
> 不是运行时。

---

## 1. 现状：五处「能跑但别扭」的实证

### 1.1 浮层全是死的

| 浮层 | 文件 | 现状 | 尺寸 |
|---|---|---|---|
| 档案卡 | `components/RightPanel.tsx:94` | 居中模态，点背景关 | 520×80vh |
| 记忆抽屉 | `components/MemoryDrawer.tsx:142` | 右侧满高模态 | 460×100% |
| 文件预览 | `components/FilePreview.tsx:68` | 右侧满高模态 | 560×100% |
| 设置面板 | `components/Settings.tsx:89` | 居中模态，可改大小 + 最大化 | 1120×820 |
| 归档文件夹 | `components/ChatList.tsx:200` | 居中模态 | 420×70vh |
| 会话编辑 | `components/ChatView.tsx:260` | 居中模态 | 560×86vh |
| 头像裁剪 | `components/AvatarPicker.tsx:193` | 居中模态 | 360 |

### 1.2 长列表一律不限高

| 位置 | 行数上限 | 现在怎么办 |
|---|---|---|
| 共享区文件列表 | 500 | ✅ v0.21.8 已 `maxRows={10}` |
| **审计表** | 500 | ❌ 100/200 行全铺开 |
| **归档文件夹** | 会话段最多 40 | ⚠️ 整个弹窗滚，标题和关闭键一起滚出去 |
| 数据页「导出当前会话」 | 每段一张卡 | ❌ |
| 会话页「现有会话」 | 无 | ❌ 两栏无限长 |

### 1.3 审计「更早的」是单向的，而且会丢行

```ts
// apps/server/src/core/audit.ts:123
if (before !== undefined && e.ts >= before) return false;
```

`before` **不含边界**，`ts` 是毫秒，`flushAudit()` 攒批写 → 同一毫秒的多条在翻页边界上整段丢掉，不报错。
这违反了 `audit.ts` 开头自己立的口径（「不全必须明说」）。

### 1.4 成本页四个毛病

| # | 毛病 | 根因 |
|---|---|---|
| 1 | 左侧标签被压成两行 | `.kv .label { width: 90px }` 硬宽 |
| 2 | 只能录人民币 | `models.price_in/out` 语义写死「元/百万 token」 |
| 3 | 没法切美元看 | 无 |
| 4 | 前期没配价花的钱补不进去 | 账本只能由 `recordCost()` 写 |

> ★ 第 2 条**推翻一条已写进注释和 DESIGN 的设计决定**（`cost.ts:5-7` 明写「不做币种换算」），
> 落地时必须同时改那段理由和 `DESIGN §11.5`。

### 1.5 省电档不许选主档模型

`modeltier.ts:230` 一行 `same_model` 400，把「同一模型、不同思考强度」堵死。

---

## 2. A 段：浮层可移动

### 2.1 范围（只两件）

| 浮层 | 能挪 | 遮罩 | 理由 |
|---|---|---|---|
| **档案卡** | ✅ | **去掉遮罩（非模态）** | 「看信息」型，挪开还能继续聊 |
| **设置面板** | ✅ | **保留遮罩（模态）** | 「改配置」型 |
| 记忆 / 预览 | — | — | 改成侧栏（§3） |
| 归档 / 会话编辑 / 头像裁剪 / 大图 / 登录 / 解锁 | ❌ | 保留 | 短命或全屏 |

### 2.2 用 `transform` 叠加偏移

浮层保持 `position: fixed; inset: 0; display: flex; 居中`，位移写进 `transform: translate(dx, dy)`。

| 方案 | 初始居中 | 窗口 resize | 换分辨率 |
|---|---|---|---|
| `left/top` 绝对坐标 | 要自己算 `(vw-w)/2` | 坐标不跟着变，跑偏 | 可能整块出屏 |
| `transform` 偏移 | flex 管，零代码 | 自动重新居中，偏移量自然叠加 | 只叠一个相对量 |

**已知冲突**：`.cardFloat` 有入场动画 `rise`（`transform: translateY(8px) scale(.99)`），
CSS 动画播放期间**优先级高于行内 `transform`**。

> **外层 wrapper 承担 `translate`，内层保留动画。** 不这么拆，拖动头 160ms 会被动画吃掉。

### 2.3 档案卡：从模态改成非模态

```
.cardLayer  { position: fixed; inset: 0; display: flex; 居中; pointer-events: none; 背景透明 }
.cardFloat  { pointer-events: auto }        ← 只有卡片本身吃鼠标
```

`pointer-events: none` 让下层聊天整块可点可滚可选中，卡片仍是视觉居中。

**关闭路径**（点遮罩那条没了）：

| 动作 | 行为 |
|---|---|
| ✕ / Esc | 关 |
| 点右栏另一个成员 | **换人**，不关 |
| 开记忆 / 开预览 | 关（互斥，§3.6） |
| 切会话 | 关（已有） |

> ★ 卡片底部小字改成「Esc 或 ✕ 关闭」，别再写「点空白处关闭」。

### 2.4 拖动实现

**`lib/floatpos.ts`（纯函数，不 import React）**

```ts
export const FLOAT_MIN_VISIBLE = 40;
/** 标题栏至少要在视口内留这么多，才抓得住 */
export const FLOAT_HANDLE_MIN = 24;
/**
 * ★ v1.3：左右各自的最小可见宽度**不是同一个数**。
 *
 *   往右拖到底时，露在视口里的是标题栏**左边**那一段（标题文字），抓得住 —— 40px 够；
 *   往左拖到底时，露出来的是标题栏**右边**那一段 —— 那里正好是 ✕ 按钮（约 32~40px，
 *   还带着 `stopPropagation()`）。只留 40px 的话，用户看不见也抓不到标题空白区，
 *   只能点 ✕ 把浮层关掉，拖不回来。
 *
 *   所以左右余量要留「✕ 宽 + 把手宽」，且有方向差。
 */
export const FLOAT_MIN_VISIBLE_LEFT = 96;   // 左边界：保证 ✕ 之外还有空白可抓
export const FLOAT_MIN_VISIBLE_RIGHT = 40;

/**
 * 入参里的 `x / y` 是**视口坐标**（`getBoundingClientRect()` 那一套），不是 transform 偏移。
 * 返回的是**偏移量**（相对初始位置），由调用方写进 `transform: translate(x, y)`。
 *
 * ★ v1.3 修了 v1.2 的两个错：
 *   ① 不等号写反了 —— 视口坐标顶边是 0、往下为正，**`y >= 0`** 才是「不飞出上沿」，
 *      v1.2 写的 `y <= 0` 会把浮层锁在屏幕外面（吉米奈 + 小克同时抓到）。
 *   ② `y + h >= FLOAT_HANDLE_MIN` 在 `y >= 0` 时恒真，防下沿应该是 `y <= vh - FLOAT_HANDLE_MIN`。
 *
 * ★ 还有一个 v1.2 没意识到的前提：**浮层比视口高的时候，偏移 0 ≠ 标题栏看得见**。
 *   `.cardLayer` 是 flex 居中，820 高的浮层在 768 高的屏上，顶边本身就是负数。
 *   所以实现必须从**实际矩形**起算，不能假设「offset=0 就安全」。
 */
export interface FloatRect { x: number; y: number; w: number; h: number; vw: number; vh: number }
export interface Offset { x: number; y: number }

export function clampFloatPos(rect: FloatRect, origin: { x: number; y: number }): Offset;

/** 位移是否达到拖动阈值（3px）—— 用来吞掉拖动结束那次误触 click */
export function isDragMoved(dx: number, dy: number): boolean;

/**
 * ★ v1.2：复位值改成**函数**。
 *   v1.1 写的 `export const ZERO_OFFSET: Offset` 根本做不到「每次返回新对象」——
 *   常量引用一旦被下游改了，第二次复位就带着脏值（评审 #10，我自相矛盾）。
 */
export function zeroOffset(): Offset;
```

**夹边界的完整约束表**（v1.4 定稿：**全部按视口坐标表达**）

> ★ 千问补问指出：v1.3 的注释说「x/y 是视口坐标、返回是偏移」，但约束表四行没说清是哪个坐标系。
> **作用在偏移上 `y >= 0` 就完全反了**。所以定死：
> **约束全部按「实际矩形的视口坐标」写**，最后一步才返回 `实际 − 初始 = 偏移`。

设实际矩形（`getBoundingClientRect()` 那一套）为 `(rectX, rectY, w, h)`，视口 `(vw, vh)`。

| # | 方向 | 约束（视口坐标） | 说明 |
|---|---|---|---|
| ① | 上 | `rectY >= 0` | 标题栏不许飞出屏幕上沿 |
| ② | 下 | `rectY <= vh - FLOAT_HANDLE_MIN` | 至少留把手高度，别整块沉到屏幕外 |
| ③ | 左 | `rectX >= -(w - FLOAT_MIN_VISIBLE_LEFT)` | 往左最多露 96px（✕ 那侧之外还有空白可抓） |
| ④ | 右 | `rectX <= vw - FLOAT_MIN_VISIBLE_RIGHT` | 往右最多露 40px（露的是标题文字，够抓） |
| ⑤ | 浮层比视口高 | `rectY = 0` | **按实际矩形对齐顶边**，不是「偏移归零」——居中的巨型浮层偏移 0 时顶边已经是负数 |
| ⑥ | 浮层比视口宽 | `rectX = 0` 是错的 → **`rectX` 夹在 `[vw - w, 0]`** | ★ v1.4.1 修（吉米奈抓到）：`rectX = 0` 会把设置页（1120px 在 1100 窗里）右上角 ✕ 钉死在屏外且拖不回来。宽浮层要允许左右都能挪，让用户自己把 ✕ 转进来 |
| ⑦ | 任意输入 `NaN` / `Infinity` | 回落 `zeroOffset()` | 别产生 `translate(NaN)` |

**与 §2.5 坑 4 的编号对齐**：坑 4 指的就是**约束 ①**（上边界），不是别的。

**`lib/useFloatDrag.ts`（hook，不参与纯函数验收）**

```ts
useFloatDrag({ onReset }) => { offset, onHandleMouseDown, movedRef, reset }
```

- 把手 = 标题栏；正文不挂（要能选字）。
- 全局 `mousemove` / `mouseup`（和 `DataTable`、`App` 拖双栏同一套）。
- 拖动中 `userSelect:none` / `cursor:move`，松手恢复。
- 双击标题栏复位。
- **`window.resize` 时重新 `clampFloatPos`**（评审 #2 的补充：1920 缩到 1000，`dx=500` 会把浮层甩出视口）。

### 2.5 四个必须处理的坑

| # | 坑 | 后果 | 处理 |
|---|---|---|---|
| 1 | 拖动结束误触关闭 | 设置页每拖一次就关一次 | `mouseup` 落在遮罩上时 `click` 派发到共同祖先 → 用 `movedRef`，位移 ≥3px 吞掉这次 click |
| 2 | 标题栏里的 ✕ | 点 ✕ 变成拖动起手 | ✕ 的 `onMouseDown` 里 `stopPropagation()` |
| 3 | z-index 顺序 | 非模态卡片**盖住**模态设置页 | 档案卡 160 → **140**（低于 150） |
| 4 | **标题栏飞出屏幕上沿** | 再也拖不回来、点不到 ✕ | `clampFloatPos` 的**约束 ①**（`rectY >= 0`，见 §2.4） |

### 2.6 Esc 优先级（评审 #8）

桌面端 `railOpen` 默认 `true`，如果不定优先级，一次 Esc 会把档案卡和常驻右栏一起关掉。

**消费顺序（谁在前谁吃这一次 Esc，吃完就停）**：

```
1. 头像裁剪 / 大图 / 确认框（模态，天然吃掉）
2. 设置面板
3. 档案卡
4. 侧栏级 1（→ 退回级 0）
5. 侧栏收起 —— ★ 仅当宿主是 RailSheet（<1080）
```

> ★ **桌面端常驻右栏不吃 Esc**：它是永远在那儿的布局，不是浮层。
> 被 Esc 顺手关掉会让人以为「点错了什么」。

### 2.7 z-index 统一

| 层 | 现值 | 新值 |
|---|---|---|
| 聊天区「···」菜单 | 40/41 | 不动 |
| 会话编辑浮层 | 60 | 60 |
| 错误条 | 100 | 100 |
| **档案卡（非模态）** | 160 | **140** |
| 设置面板 | 150 | 150 |
| RailSheet（<1080） | 170 | 170 |
| 归档文件夹 | 180 | 180 |
| 登录 / 解锁 | 200 | 200 |
| 头像裁剪 | 220 | 220 |
| 大图 lightbox | 300 | 300 |

### 2.8 不做的

不改大小 / 不记位置 / 不做吸附 / `<720px` 不启用拖动 /
**设置面板最大化时清零 `transform`**（只「禁用拖动」不够——最大化是 `calc(100vw - 16px)`，
叠加一个 `dx=300` 的偏移会飞出右下角，评审 #2 的同类问题）。

---

## 3. B 段：记忆 / 预览 → 可开可收的右侧栏

### 3.1 一句话

```
级 0（导航） 240px ── 页签：成员 / 文件
        │ 点成员卡「记忆抽屉」 / 点文件 / 点消息里的路径 chip
        ▼
级 1（内容） 520px ── 记忆（L3/L2/召回） 或 文件预览
        │ ‹ 返回
        ▼
级 0
```

**只有一层 drill-down**，两个内容页互斥（六月已确认）。

### 3.2 状态模型（store）

```ts
railTab: 'members' | 'files';
railContent:
  | { kind: 'memory'; agentId: string }
  | { kind: 'preview'; path: string; agent?: string }
  | null;
railOpen: boolean;
```

宽度是纯函数算出来的，不存第三个数：

```ts
// lib/rail.ts
export function railWidth(c: RailContent, navW: number, contentW: number, open: boolean): number {
  if (!open) return 0;
  return c ? contentW : navW;
}
```

| 参数 | 默认 | 范围 | 存哪 |
|---|---|---|---|
| `navW` | 240 | 240~360 | `localStorage['podchat.rightW']`（**沿用现有 key**） |
| `contentW` | 520 | 380~820 | `localStorage['podchat.rightCW']` |

> ★ **为什么坚持两个宽度**（驳回小克「一个 key 就够」）：
> 240 下成员名单刚好一行一个名字；把它撑到 520 后名单里每行会多出半屏空白。
> 反过来，520 的记忆正文压回 240 会变成每行 8 个汉字。这两种信息密度差 2.17 倍，
> 合并成一个值必然有一边难用。**代价多一个 localStorage key，收益是两边都能用。**
>
> 但评审提的另一半是对的：**`railWidth` 必须收视口宽度**（见 §3.9）。

### 3.3 三种宿主，一套内容

| 宿主 | 条件 | 外框 | 宽度 |
|---|---|---|---|
| `RightRail` | ≥1080 | flex 里的 `<aside>` | `railWidth()` |
| `RailSheet` | <1080 | `position: fixed` 右侧 + 遮罩 | `min(84vw, 520)` |
| 关 | `railOpen=false` | — | 0 |

```
SideRail.tsx            ← 只有一份栈逻辑（级 0/1、‹ 返回、✕、Esc）
  ├─ RailNav.tsx        ← 级 0（成员名单 / 文件树）
  ├─ MemoryBody.tsx     ← 级 1 记忆
  └─ PreviewBody.tsx    ← 级 1 预览
RightRail.tsx / RailSheet.tsx  ← 只负责外壳与宽度
```

> ★ 为什么不「桌面一套、手机再抄一套」：v0.21.8 的教训是同一个决定写两遍就会漂
> （`ChatEditPanel` 就是因此抽出来导出的）。

### 3.4 交互口径

| 动作 | 结果 |
|---|---|
| 点消息里的路径 chip | `railOpen=true` + `railContent={preview}` |
| 点文件树里的一行 | 同上 |
| 点成员卡「记忆抽屉」 | `railContent={memory}` + **关档案卡** + **`railOpen = true`**（★ 吉米奈定稿轮抓到：漏了这一条，窄屏/收起态点完卡片关了、侧栏不开 → 直接断链） |
| 点成员名单里的一行 | 开档案卡 + **`railContent=null`** |
| 点路径 chip（档案卡开着） | 开预览 + **关档案卡** ← v1.2 补，评审 #7 |
| ‹ 返回 | `railContent=null`，宽度回 `navW` |
| ✕ | `railOpen=false` |
| Esc | 见 §2.6 优先级 |
| 切会话 | `railContent=null` |
| 点预览时调试面板开着 | 自动关调试面板再展开 |

### 3.5 与档案卡的互斥（六月已确认）

| 触发 | 对另一方 |
|---|---|
| 开档案卡 | `railContent = null`（退回级 0，**不关整个侧栏**） |
| 开记忆 | `cardId = null` |
| **开预览** | **`cardId = null`** ← v1.2 补 |

### 3.6 级 1 打开时级 0 不卸载 —— 用 class，不用 `hidden`

（评审 #9，千问与小克同时提，已核实）

`FilesPanel.module.css:3` 就是 `display: flex`。而 UA 样式表里的 `[hidden] { display: none }`
**特异性与 `.wrap` 相同、但作者样式优先**，所以 `hidden` 属性会被直接无视，级 0 照样显示。

**口径**：用 `className` 切换，且带 `!important` 兜底：

```css
.railHidden { display: none !important; }
```

> 代价：级 0 多挂一会儿。
> 收益：按「‹ 返回」时目录、滚动位置、已请求的 500 条都在（`FilesPanel` 自己管 `dir`/`agentId`/滚动）。

### 3.7 窄屏降级（评审 #6 的修法）

`<1080` 时右栏本来就被媒体查询隐藏（`App.module.css:159`），侧栏必然挤死聊天，所以走 `RailSheet`。

**但 `<1080` 下档案卡（140）会被 `RailSheet`（170）盖死**，必须定规则：

| 平台 | 点成员时 |
|---|---|
| ≥1080（`RightRail`） | 开档案卡 + `railContent=null` |
| **<1080（`RailSheet`）** | **先关 sheet（`railOpen=false`），再开档案卡** —— 卡片回到整屏可用 |

> 代价：窄屏上看了卡片要重新点「面板」才能回去；收益：卡片不会被盖住。

### 3.8 级 1 内容原地切换的竞态（评审补充）

常驻侧栏后，从文件 A 直接点路径 chip 切文件 B、或从 agent A 记忆切 agent B 记忆，**组件不卸载**。

**口径**：

1. 每次发请求带 `AbortController`，切换时 `abort()` 上一个；
2. 用请求序号兜底（`seqRef`），晚归的旧响应直接丢弃；
3. 切内容后**滚动归顶**（`scrollTop = 0`）。

### 3.9 `railWidth` 要收视口宽度和左栏（v1.3 修签名）

**v1.2 写的约束是错的**（吉米奈抓的）：

- 签名里**没有左栏宽 `leftW`**，可约束条件写的是「视口 − **左栏** − 侧栏」，左栏一调宽就守不住；
- 「先压 `contentW`、压到 380 再压 `navW`」**毫无意义**——方案 A 是原地展开，级 0 用 `navW`、级 1 用 `contentW`，**两者从不同时存在**，不存在「一档压完再压另一档」。

```ts
export const CHAT_MIN_W = 280;

/**
 * 侧栏当前该多宽。
 *   ① `open=false` → 0
 *   ② 级 0 → min(navW, 可用宽度)
 *   ③ 级 1 → min(contentW, 可用宽度)
 *
 *   `available = viewportW - leftW - CHAT_MIN_W`（给聊天留够 280）
 *   可用宽度小于该档下限时，**直接取可用宽度**（不再夹回下限）——
 *   宁可侧栏窄一点，也不能把聊天区压成一条缝。
 *
 *   ★ v1.4.1（千问定稿轮）：`available` **要夹 0 下限** ——
 *     视口 < 548（280 + 268）时 `available` 是负数，直接当宽度会算出负的侧栏。
 *     `return Math.max(0, Math.min(target, available))`
 */
export function railWidth(
  c: RailContent,
  navW: number,
  contentW: number,
  open: boolean,
  viewportW: number,
  leftW: number,
): number;
```

**举例**（`leftW = 268`，`contentW = 820`）：

| 视口 | 可用 = 视口−268−280 | 级 1 实际宽度 |
|---|---|---|
| 1440 | 892 | 820（够） |
| 1280 | 732 | **732**（被压，聊天仍保有 280） |
| 1100 | 552 | **552** |

> v1.2 的错误版本在 1100 屏上会给出 820，把聊天压成 12px——**这就是评审说的「一条缝」**。

### 3.10 会被影响的既有断言

| 套件 | 断言 | 影响 |
|---|---|---|
| `accept-preview.mjs:181` | `App.tsx` 有 `FilePreviewOverlay` | 改读 `SideRail.tsx` / `PreviewBody.tsx` |
| `accept-preview.mjs:182` | 调 `api.filePreview` | 改到 `PreviewBody.tsx` |
| `accept-workbench.mjs:115` | `RightPanel.tsx` 有成员/文件页签 | 改到 `RailNav.tsx` |
| `accept-memory-rules.mjs:224` | `MemoryDrawer.tsx` 有 `forgotten` | 改到 `MemoryBody.tsx` |
| `accept-continue.mjs:279` / `accept-ui-fixes.mjs:134` | 读 `store.ts` | 只加字段，不必改 |

> ★ 一律改成新路径，**不要为了让断言绿而留旧文件当空壳**。

---

## 4. C 段：多行内容限高

### 4.1 两套口径，永远别混

| 类型 | 判据 | 做法 | 用在哪 |
|---|---|---|---|
| **表格** | 行高固定（28px） | `DataTable` 的 `maxRows` | 审计表、共享区、成本页四张表 |
| **卡片 / 列表** | 行高不定 | `max-height` + `overflow-y` | 归档、导出会话、现有会话两栏 |

> ★ 不能用「几行」算卡片列表：同样 10 行，两行标题的和一行的差一倍。

### 4.2 四处

| # | 位置 | 改成 |
|---|---|---|
| 1 | 审计表 | `<DataTable maxRows={12}>` |
| 2 | 归档文件夹 | 头部固定；两块各自 `max-height: 38vh` |
| 3 | 数据页「导出当前会话」 | `max-height: 360px` |
| 4 | 会话页「现有会话」 | 每栏 `max-height: 480px` |

不做：供应商页、记忆抽屉 L2、Agent 列表。

### 4.3 「滚轮到底就不动了」——我上一轮的建议是错的

设置面板 `.body` 本身就是 `overflow-y: auto`，里面再套限高 → 嵌套滚动。

**上一轮说「内层加 `overscroll-behavior: contain`」，这个建议是错的**，改成：

> **不设 `contain`，让浏览器默认的滚动链接生效。**

- 不加：滚到底**自动接着滚外层**（Chrome/Edge 默认），用户感觉「一滚到底」。
- 加了 `contain`：滚到底就卡住，得把鼠标移出去——**这才是「滚不动」的真正成因**。

例外：**侧栏是满高独立滚动**，那里要加 `contain`，否则在文件树底部滚轮会连带把聊天滚走。

> 一句话：**限高列表不加，满高独立面板加。**

### 4.4 「下面还有」要看得见

1. 表格 sticky 表头（已有）。
2. 卡片列表底部固定一行 `共 N 条`（我们**不截断**）。
3. 凡真截断（归档段 40 条、文件树 500 条）必须写出来——沿用现有文案。

---

## 5. D 段：文件审计分页

### 5.1 先修「同毫秒丢行」

`before` 是 `e.ts >= before` 严格排除；`ts` 是毫秒；`flushAudit()` 攒批写 →
同毫秒多条在边界上整段消失，无提示。

**修法**：改 **offset 分页**（按下标切，天然不丢），`before` 保留给旧调用方。

### 5.2 排序确定性：`seq` 用**行首绝对字节偏移**

**v1.2 写的是「行序号，0 起」，这是错的**（吉米奈 + 小克独立抓到同一个问题）：
那个行号是**相对当前 4MB 尾部切片**的，文件一超过 4MB、有人写入、窗口左端被挤掉几行，
**整批 `seq` 就整体前移** —— 于是拿旧锚点的 `seq` 去比会错页，同毫秒问题从后门绕了回来。

**改用绝对字节偏移**（行首在文件里的字节位置）：

```ts
export interface AuditEntry {
  // ...原有字段
  /** ★ v1.3：这一行在 files.jsonl 里的**行首绝对字节偏移**（不是切片内序号） */
  seq?: number;
}
```

- 解析时用 `Buffer` 按 `\n` 累计字节，**不能用字符串长度** —— 中文 UTF-8 是 3 字节，`str.length` 会算错；
- 它**稳定于窗口滑动**（同一行的偏移永远是那个数），排序依然是 `ts desc, seq desc`；
- 轮转后偏移会重新从 0 开始 —— **这由 §5.4 的 `headHash` 兜住，不是 `ino`**（`ino` 在便携盘上是 0）。

### 5.3 锚点用绝对偏移就够了，不需要复合 `{ts,seq}`

v1.2 想用 `(ts, seq)` 复合键防「同毫秒、锚点之后才写入」。**绝对字节偏移本身就带了这个信息**：

> 锚点 = `{ startBytes, endBytes, headHash }`：**切片左端行首偏移 + 窗口右边界 + 左端那一行的内容指纹**。
> 之后每次翻页固定读 `[startBytes, endBytes)` 这一段**字节区间**。

- 切片右边界锁死 → 翻页期间的新写入**根本不在切片里**，连过滤都不用；
- 切片左边界在首次查询时就定了 → 老记录不会被挤出（`total` 恒定）；
- 行首偏移是绝对的 → 排序稳定、offset 分页不重不漏。

**`startBytes` 的语义必须钉死（v1.4.1 补）**：

> `startBytes` = **切片里第一条完整行的行首字节偏移**，不是原始切点。
> 首次查询时如果原始切点落在行中间，**当次**丢掉那半行（`slice(1)`），
> 然后把这个「第一条完整行的行首」记进锚点。

**带 `anchor` 的后续读取严禁再 `slice(1)`**（吉米奈定稿轮抓到的）：因为
`startBytes` 已经对齐到行首，再切一次会把第一条完整行也切掉，`total` 每次翻页少 1。

```ts
readAuditTail(maxBytes, range?: { startBytes: number; endBytes: number; raw: true })
//  raw: true 表示「边界已对齐到行首，不要 slice(1)」
```

> ★ 这条路是**小克在第二轮提的**，我 v1.2 驳回时只想着「字节位置对不齐 JSON 行边界」，
> 忘了「按行切本来就是按行边界」——**驳回理由错了，方案是对的**（吉米奈也独立提出了同样的修正）。

### 5.4 `stale` 判据（v1.4：`ino` 在便携盘上是废的）

v1.2 那套 `mark` 指纹有三个坏点：

| 坏点 | 问题 |
|---|---|
| `rotated: boolean` 放进回传的指纹里 | 服务端无状态，回传的是**上次那个布尔值**，没法比对「现在换没换」 |
| 用 `window.fromTs` 变大当判据 | **过敏**：文件在 4MB~10MB 区间只要群里在活动，几乎每次翻页窗口都在右滑 → 反复被踹回第 1 页 |
| `seq` 相对切片 | 见 §5.2 |

v1.3 改成 `{ino, endBytes}` + `size < endBytes`。**千问补问指出 `ino` 这条路也不可靠：**

> §5.7 自己记着「v0.17.0 栽过 FAT32 mtime 精度 2 秒」——说明这库确实跑在 FAT32/exFAT 上，
> 而那些盘上 `fs.stat().ino` **常年是 0**。于是判据退化成只剩 `size < endBytes` 一条腿；
> 而 10MB 轮转是 **rename 换文件**，新文件 `size` 很可能 **≥** `endBytes`
> → **判不出 stale** → 拿旧 `endBytes` 去读一份全新文件的字节区间，**翻出来的是完全无关的行**。
>
> 这不是烦，是**错数据**。

**v1.4 判据（不依赖 `ino`）：**

```ts
/** 锚点（首次查询由服务端返回，之后每次带回） */
export interface AuditAnchor {
  /** 首次查询时窗口的右边界（字节）；切片固定为 [startBytes, endBytes) */
  endBytes: number;
  /** ★ 切片左端那一行的 sha256（前 16 字节十六进制就够）—— 不依赖 ino */
  headHash: string;
  /** 切片左端的行首字节偏移 */
  startBytes: number;
}
```

判据（**两条，任一成立 → `stale`**）：

```ts
stale =
  st.size < anchor.endBytes ||                          // 文件被截断/重建
  anchor.startBytes >= st.size ||                       // 切片左端已经在文件之外
  hashOfLineAt(anchor.startBytes) !== anchor.headHash;  // 同位置的内容不是原来那一行了
```

- **`headHash` 是承重的**：轮转后新文件从 0 开始写，`startBytes` 处的内容必然不一样 → 判得出；
- 文件只是继续 append（`size > endBytes`）→ `startBytes` 处内容没变 → **不算 stale**（正是要锁住的情况）；
- **`startBytes >= size` 必须先判**（小克提的）：否则 `hashOfLineAt` 读到文件外面，行为未定义；
- `ino` **完全不参与判定**，只作为诊断信息记在 `scanned` 旁边，不进判据。

**响应**：`stale: true` + `message`「日志轮转了，已重新从第 1 页开始」，清空 anchor 重新取一页。

**验收必须能失败**（千问提的）：§11.4 #16 原来只造「`ino` 变」这一种轮转 —— 在 `ino` 恒 0 的机器上跑不到。
**改成造「同名文件被换掉、`size` 反而更大」这个场景**，断言 `stale === true`。

### 5.4.1 `lines.slice(1)` 会白丢最老一条（千问补问）

`readAuditTail()` 现在无条件 `if (start > 0 && lines.length > 0) lines = lines.slice(1)` ——
它**已经带了 `start > 0` 的判断**（`audit.ts:87`），所以 `endBytes < 4MB` 时不会误丢。

> ★ 但这一点**必须在验收里钉住**：改成「只在 `startBytes > 0` 时丢」这个语义是被依赖的，
> 一旦有人简化成无条件 `slice(1)`，窗口不满 4MB 时就会静默少一条最老记录。
> §11.4 加一条：`endBytes < 4MB` 时 `total` == 文件里的记录数（一条不少）。

**写进 §5.8**：`total` 天然不含窗口左端被切开的那一行 —— 这是「不全」的第四个来源，必须和「只读 4MB」一起说。

### 5.5 后端：`queryAudit` 扩参

```ts
export interface AuditQuery {
  agent?: string;
  op?: string;
  since?: number;
  /** @deprecated 旧游标；保留兼容 */
  before?: number;
  /** ★ 锚点（首次查询由服务端返回；带了就锁死切片与右边界） */
  anchor?: AuditAnchor;
  offset?: number;
  limit?: number;  // 上限 500
}

export interface AuditQueryResult {
  ok: true;
  entries: AuditEntry[];
  scanned: number;
  window: AuditWindow;
  sinceOutOfRange: boolean;
  message?: string;
  total: number;
  offset: number;
  anchor: AuditAnchor | null;
  /** ★ 文件换了/被截断：本次已从第 1 页重新开始 */
  stale: boolean;
}
```

**`total` 不算性能账**：读一段固定字节区间 → 全解析 → 全过滤 → `slice`，全量结果本来就在手边。
4MB 约 2 万条，offset 完全够。

**`readAuditTail()` 要加可选参数**（不传 = 现在的行为，向后兼容）：

```ts
export function readAuditTail(
  maxBytes = AUDIT_TAIL_BYTES,
  range?: {
    startBytes: number;   // ★ 已对齐到行首（锚点里那个），传了就固定读 [startBytes, endBytes)
    endBytes: number;
    /** ★ true = 边界已对齐到行首，**不要** slice(1)（吉米奈定稿轮抓到：再切会把第一条完整行也切掉） */
    aligned: boolean;
  },
): { entries: AuditEntry[]; window: AuditWindow; ino: number };
```

- **首次查询**（无 anchor）：`aligned = false`，走现有的 `if (start > 0) slice(1)`；
- **翻页**（有 anchor）：`aligned = true`，**绝不** `slice(1)`。

### 5.6 后端是唯一口径（评审 #16）

`page / pageCount / hasPrev / hasMore` **只由服务端算**。

前端 `lib/paging.ts` 降级成：**只做展示格式化**（`第 3 页 / 共 12 页` 这种字符串），
不再自己算边界。`clampPage` 只用于「页码输入框」（v1 不做跳页，所以其实用不上）。

### 5.7 不自作聪明地缓存

每翻一页重读 4MB + 解析约 2 万行，听起来该缓存，但：

- 省几十毫秒，不值得引入一个失效判断；
- **不能用 mtime 当缓存键**——v0.17.0 栽过（FAT32 mtime 精度 2 秒），最后改用 sha256。

> 真要缓存，键必须是 `size + 末尾 1KB 的 hash`。这一版不做。

### 5.8 界面口径

| 项 | 口径 |
|---|---|
| 页码条 | `‹ 上一页` `第 3 页 / 共 12 页` `下一页 ›`；第 1 页禁用上一页，最后一页禁用下一页 |
| 条数 | `共 573 条`——**必须紧跟限定**：这是「最近 4MB 日志里符合条件的条数」 |
| 改每页条数 / 改筛选 | 回第 1 页 + 清 anchor |
| 空结果 | 不显示页码条 |
| 翻到最后一页且 `window.truncated` | 明说「更早的记录已轮转走，这里已经到底，但**不是全部历史**」 |
| `stale` | 弹一行「日志变了，已回到第 1 页」 |
| 跳页输入框 | **不做** |

### 5.9 诚实边界：翻到底 ≠ 看到全部

审计 10MB 轮转，只读当前文件的尾部 4MB，轮转走的老文件根本不参与。
**首行被切开的情况已经处理**（`audit.ts:87` 的 `lines.slice(1)`），这条不用改。

---

## 6. E 段：成本页

### 6.1 排版：四个维度块换成 `DataTable`

| 现在 | 改成 |
|---|---|
| 按用途 / 种类 / 模型 / 会话，各一堆 `.kv`（标签 90px 硬宽） | 四张 `DataTable`，列：**名称 / 花费 / 次数 / 输入 / 输出** |

可拖列宽（复用 `lib/colresize.ts`），名称列弹性，`maxRows={12}` 顺带解决限高，
数字右对齐 + `tabular-nums`。顶部三张卡保持卡片。

### 6.2 币种与汇率

#### 6.2.1 第一原则：账本永远存人民币

> **`cost_ledger.cost` 是唯一真钱，单位永远是元。美元显示都是换算，绝不回写。**

### 6.2.2 汇率

| 项 | 口径 |
|---|---|
| 存哪 | `settings['cost.fx']` = `{"cnyPerUsd": 7.2}` |
| 范围 | `> 0 且 <= 1000`；`0` / 空 / 非法 = **未设** |
| 谁填 | 人工（不联网自动取） |
| 未设时 | **不允许选美元视图**（下拉里那项禁用 + 一行提示）；价目录入的美元选项同理禁用 |

#### 6.2.3 价目表：只加一列 `price_currency`（评审 #19）

**砍掉 `price_fx_rate`。** 理由（小克提的）：存了汇率，改汇率后这一列显示的是**旧汇率**，
而行上写 `$2.00 @7.2 → ¥14.40` 会让人以为能按新汇率重算——那是个没有消费者的误导字段。

| 列 | 类型 | 含义 |
|---|---|---|
| `models.price_currency` | TEXT | `'CNY'` / `'USD'` / NULL（老数据，按元理解） |

**显示**：`¥14.40 · 按美元录入`。不显示原始美元数、不显示汇率——
因为我们只关心「这个人民币单价当时是怎么来的」，一句「按美元录入」就够了。

**换算发生在录入那一刻**：选美元 → `stored = 输入 × 当前汇率`，之后汇率变了也不动它。

#### 6.2.4 显示单位：全站跟随（但两处例外）

| 项 | 口径 |
|---|---|
| 存哪 | `settings['ui.prefs'].costUnit` = `'cny' \| 'usd'`，默认 `cny` |
| 换算 | `usd = cny / rate`，按当前汇率；历史人民币不变 |
| 未设汇率 | **回落人民币**，并在**面板顶部**加一行提示（**不进单元格**——评审 #13：每格拼五个汉字会把数字列撑到换行） |

**跟随的显示点**：

| 文件 | 位置 |
|---|---|
| `Settings.tsx` | `money()`、成本面板各处、价目表 |
| `Settings.tsx` | 识图缓存累计 `money(cfg.cache.cost)` |
| `Settings.tsx` | 搜索测试结果 `¥${cost}` |
| `MessageBubble.tsx:163` | 气泡用量角标 |

**不跟随的（v1.2 改）**：

- **联网搜索计费说明**里的「每 1000 次 ¥5」（评审 #15）——那是供应商的**静态参考价**，
  跟着本地人工汇率变成 `$0.6944` 既没意义也不准确。保留人民币原文。

**`lib/money.ts`（纯函数）**

```ts
export type CostUnit = 'cny' | 'usd';
export interface MoneyCtx { unit: CostUnit; rate: number }   // rate <= 0 = 未设
export function formatMoney(cny: number, ctx: MoneyCtx): string;
export function toStored(amount: number, unit: CostUnit, rate: number): number | null;  // 汇率未设 → null
export function fromStored(cny: number, unit: CostUnit, rate: number): number;
export function rateReady(rate: number): boolean;
```

- 小数位沿用：`<1` 给 4 位、`<0.0001` 用科学计数；
- **`toStored` 汇率未设返回 `null`**（不是 `NaN`、不是 0）—— 调用方必须处理。

### 6.3 成本补充（人工填前期实际花费）

#### 6.3.1 落点

```
kind   = 'manual'
detail = <备注，纯文本，可空>
cost   = 人民币金额
entry_amount = 用户填的原始数值（可选）
entry_currency = 'CNY' | 'USD'（可选）
```

**`kind` 新增 `'manual'`**（评审 #14）：v1.1 用 `kind='other'` + `detail LIKE 'manual:%'`
身兼三职（分类、删除鉴权、备注），而我稿子里刚说过「别往 `detail` 塞结构化数据」——自相矛盾。

现在 `detail` 回到纯备注，分类靠 `kind`，删除鉴权靠 `kind='manual'`，一条 LIKE 都不用。

#### 6.3.2 「次数」不能跟着涨

| 字段 | 含人工？ | 说明 |
|---|---|---|
| `totalCost` | ✅ | 真花的钱 |
| `calls` | ❌ | 调用次数 |
| `manualCount` / `manualCost` | 新增 | 单独报 |
| `byDay` / `byKind` | ✅ | 落在 `manual` 分类 |
| `byPurpose` | ✅ | 新增 `manual`（`purposeOf` 里判 **`kind === 'manual'`**，不判 detail） |
| `byModel` / `byChat` | ❌ | 没有模型/会话，混进去会多一行「（未知）」 |
| `unpricedCalls` | ❌ | 人工不是「没配价」 |

> ★ 不这么拆，面板会出现「**0 次调用，花了 120 元**」。

#### 6.3.3 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/cost` | 多返回 `manual: [{id, at, cost, entryAmount, entryCurrency, note}]`、`manualCount`、`manualCost` |
| POST | `/api/cost/manual` | `{ amount, unit, note?, at? }` |
| DELETE | `/api/cost/manual/:id` | 只删 `kind='manual'` 的行 |

#### 6.3.4 美元视图：汇总统一按当前汇率，**原值只放明细行**（v1.3 撤回 v1.2）

**v1.2 想的是**：API 流水按当前汇率、人工补充按录入时原值，总额两种口径相加。

**这是错的**（吉米奈和小克独立指出，同一批理由）：

1. `byDay` / `byKind` / `byPurpose` 是服务端聚出来的**单个人民币数**。前端拿到
   `byDay.cost = 720`，根本拆不开里面有多少是「锁死的美元原值」——它只有一个数。
2. 要拆就得把所有聚合接口改成「浮动人民币 + 锁死美元」双字段，`formatMoney` 的单一真源就破了。
3. 更本质：汇率一变，只有 API 那半边在动。那个总额**既不是当时的美元，也不是现在的美元**，
   是个没有含义的混合数。

**v1.3 口径**：

| 层 | 怎么显示 |
|---|---|
| **所有汇总**（总额 / byDay / byKind / byPurpose / byModel / byChat） | **统一按当前汇率** `cny / rate`，单一真源不变 |
| **人工条目明细行** | 副标写 `录入 $100 · 当前约 $102.86` |

于是面板上看到的是：总额 **$102.86**（当前汇率），明细行写清「当初你录的是 `$100`」。
两者不再打架——**汇率的变动是可见的，不是被藏起来的**。

> 这才是 §6.2.1「美元只是显示层换算」的一致做法。v1.2 那种「锁死一部分」的做法，
> 实际上是在账本里偷偷开了第二套本位。

#### 6.3.5 与「重置」的关系 —— **人工补充不跟重置一起清**（六月 2026-11-24 拍板）

**口径**：`POST /api/cost/reset` 只清 **API 流水**（`kind != 'manual'`），人工补充**保留**。

| 动作 | 清什么 |
|---|---|
| 「重置」 | 只删 `kind NOT IN ('manual')` 的行 |
| 想清人工补充 | 单独一条一条删（`DELETE /api/cost/manual/:id`），或者以后再加「清人工」按钮 |

**回执要说清**：`已清空 N 条 API 账目；另有 M 笔人工补充（共 {formatMoney(X)}）保留，需要的话逐条删。`

> ★ v1.4.1（小克定稿轮）：金额**必须走 `formatMoney`**，不能硬写 `¥` —— 美元视图下那是单位混用。

> ★ 为什么这样更好（六月拍板时的理由）：人工补充是**手填的历史事实**，不是机器流水。
> 「重新开始记 API 账」和「抹掉我手写的三年前账单」是两件事，混在一个按钮里，
> 那个人工数字就是一次误触就没的东西。

**后果**：重置之后，`totalCost` **不会归零**（它含人工那部分），只是不再增长 API 那部分。
界面必须让这件事看得见——在总额卡片的副标写上 `含人工 M 笔 {formatMoney(X)}`（同上，走 `formatMoney`）。

> ★ 这和 §6.3.2「`calls` 不含人工」是同一个思路：**两类账各自说清，不混成一个数**。

#### 6.3.6 `byDay` 的日界线：本地时区（评审 #20）

`dayKey()` 现在用 `new Date(ts)` 的 `getFullYear/getMonth/getDate`，是**浏览器/服务器本地时区**。
沿用，不改成 UTC。写进文档：**按服务进程本地时区切日**，跨时区访问的机器会看到不同的分天。

#### 6.3.7 输入校验（评审 #21）

| 字段 | 规则 | 越界 |
|---|---|---|
| `amount` | 必须是 `> 0` 的有限数，上限 `1e9` | 400 |
| `unit` | `'cny'` / `'usd'` | 400 |
| `unit='usd'` 且汇率未设 | — | 400「先填汇率」 |
| `note` | 截断 200 字 | 静默截断 |
| `at` | 毫秒时间戳；**允许过去**（补历史），**不允许 > now + 1 天** | 400 |
| `at` 省略 | **默认 `Date.now()`** | — |

#### 6.3.8 改账要不要进审计（评审 #21）

**要。** 人工补充 / 删除 / 改汇率 / 重置都是改账，进 `data/audit/files.jsonl`：

| op | 什么时候 |
|---|---|
| `cost_manual_add` | POST 成功 |
| `cost_manual_delete` | DELETE 成功 |
| `cost_fx_set` | 汇率变更 |
| `cost_reset` | 重置 |

`agentId = 'user'`（和共享区上传同一个口径）。**只有写操作记，读不记。**

#### 6.3.9 不碰预算闸

人工条目**不写** `sessions.stats_json`。

> ★ 已核实（驳回小克的疑问）：`brakes.ts:120` 读的是 `spend?.cost`，
> `spend` 来自 `orchestrator.ts:195` 的 `sessionSpend(session.stats_json)`，**与 `cost_ledger` 无关**。
> 不过验收里加一条断言把这个前提钉住（§11.5 #35）。

### 6.4 schema：**升，但不是因为「加了可空列」**（千问补问的关键区分）

前两轮三人对这件事的判断：

| 谁 | 结论 | 给的理由 |
|---|---|---|
| 我（v1.1） | 不升 | 沿用 v6/v7 先例（可空列 + `ensureColumn`） |
| 吉米奈 + 小克（第一轮） | 必须升 | 「表结构变了但版本号没动」，恢复演练和便携包对不上 |
| 我（v1.2） | 升 v11 | 认了他们 |
| 小克（第二轮） | v11 被 v0.20 占了 | `DESIGN-v0.20-external-draft.md:49` |
| 我（v1.3） | 升 v12 | — |
| **千问（补问）** | **升，但两个理由都不对** | 见下 |

**千问的区分（我判定成立，收）：**

> **3 个可空列本身，v6/v7 的先例完全成立。** 新代码读旧库靠 `NULL` 兜底（§6.5 已写成明确语义）；
> 旧代码读新库，多余列不影响、不写它们、留 `NULL`。两个方向都不需要版本号来保。
> 所以「表结构变了版本号没动」这句话，**本身不构成必须升的理由**。
>
> **真正动库的是 `cost_ledger.kind` 开了新枚举值 `'manual'`** ——旧代码没有 `kind === 'manual'` 的分支：
> 那笔钱会进聚合、`calls` 却不涨，**必然**出现「0 次调用，花了 120 元」；删除鉴权和重置口径也全是未定义。
>
> **加列 = 新代码认识、旧代码忽略；加枚举值 = 旧代码会算错。** 版本号唯一要拦的就是后者。

这条区分很关键，因为它把「为什么升」从「习惯」变成了「有一个具体的坏结果」。

**于是口径改成：**

1. **升**。`SCHEMA_VERSION` +1。
2. **号不写死**：`v12` 是**按「v0.20 先发」这个假设**推的，实际号在**发版合并那一刻**分配。
3. **`/api/health` 的 `lineage` 要能看出这次升了**（已有机制，不用新做）。
4. **补一条稿子之前没写的**：旧代码遇到**高于自己**的 `SCHEMA_VERSION` 时怎么办？
   现在的行为是**照跑**（`db/index.ts` 只比大小写 `schema_version`，不拒启）。
   → **这一版改成：版本高于自己时打一条 WARN 并继续跑，不拒启**（拒启会把「误装了新版」变成「打不开」，
   而我们的数据是本地单人库，宁可让用户看到警告也别让他打不开）。
   → 但要加一条：**WARN 必须在 `/api/health` 里可见**（不是只写 stdout——v0.15.0 那次
   「vault 锁着时 podchat.err.log 一行没有」的教训就是「日志看不见等于没提示」）。

   > ★★ **小克定稿轮指出这段是空的，我判成立**：WARN 逻辑**只存在于新版代码里**。
   > 用户把新版数据目录拿回旧版打开时，旧版根本没有这段 WARN —— 所以「升号拦住旧代码」
   > 这句话在**降级**这个方向上**根本不成立**。
   >
   > **本版真正的兜底是两个，不是 WARN：**
   > 1. **登记表落成发版硬校验**：`pack-portable.mjs` 与恢复演练读 `SCHEMA-REGISTRY.md`，
   >    版本对不上就**中止打包 / 中止恢复**（这是唯一能拦住「旧版包配新版库」的地方）；
   > 2. **`KNOWN-ISSUES.md` 明写**：「降级回旧版会算错——`kind='manual'` 那几笔会进聚合但不涨 `calls`，
   >    出现「0 次调用花了 X 元」」。
   >
   > WARN 仍然要加（对「新代码读到更旧的库」有用），但**不许把它当成升号的理由**。
5. **在 `docs/reference/` 建一张 schema 号登记表**（`SCHEMA-REGISTRY.md`），
   记「v11 = v0.20 外部通道 / v12 = 成本币种」，按**实际合并顺序**补，恢复演练和便携包读这张表、**不读设计稿**。

| 表 | 列 | DDL |
|---|---|---|
| `models` | `price_currency` | `TEXT` |
| `cost_ledger` | `entry_amount` | `REAL` |
| `cost_ledger` | `entry_currency` | `TEXT` |

（从 v1.1 的 4 列砍到 3 列：砍 `models.price_fx_rate`、砍 `cost_ledger.entry_fx_rate`。）

**`kind` 加 `'manual'` 不需要迁表**（已核实）：`schema_v3.sql:15` 是 `kind TEXT NOT NULL`，
**没有 CHECK 约束**，加一个值只要应用层认它就行 —— 但**这正是要升版本的那个理由**（见上）。

### 6.5 导出 / 导入口径（评审 #18）

**导出**：`core/exporter.ts` 的会话导出不含 `cost_ledger`，**这条不受影响**。
一键备份是 `VACUUM INTO` 整库复制，新列天然带上。

**导入**（旧包 → 新库）：新列**全部可空**，所以旧包（v10 结构）导入后：

- `models.price_currency = NULL` → 按人民币理解（和「v1.2 之前录的都是元」一致）；
- `cost_ledger.entry_amount / entry_currency = NULL` → 人工条目按当前汇率显示（退化成 API 口径）。

> **写进 `docs/KNOWN-ISSUES.md`**：跨版本导入后，历史人工补充会失去原币信息。

---

## 7. F 段：同模型省电档（只换思考强度）

### 7.1 现象

设置 → Agent → 「省电模型」选主档那个模型 → 保存报 `省电档和主档是同一个模型，没必要配`。

### 7.2 这条规则没有文档依据（已 grep 取证）

```powershell
Select-String -Path 'docs\design\DESIGN-v0.19-models-draft.md' -Pattern 'same_model|同一个模型|同模型'
Select-String -Path 'docs\design\spec\08-界面与配置.md' -Pattern 'same_model|同一个模型|同模型'
```

两处命中 **0 次**（v0.19 草案里唯一一条相关的是 §8 的「#11 用不同模型名」，那是测试夹具，不是产品规则）。

| 来源 | 有没有写「不能同模型」 |
|---|---|
| `08-界面与配置.md` §30.1 | 只写「同一 provider」「空值 = 清除」 |
| 同上 §30.2 解析规则 | 只列 `no_alt` / `bad_alt` / `bad_tier` |
| `DESIGN-v0.19-models-draft.md` | 几十条评审意见，0 条提这个 |
| `apps/server/src/core/modeltier.ts:230` | **只有这里** |
| `apps/...accept-model-tier.mjs:288` | 一条 400 断言 |

> **它是实现时顺手加的闸，从来没进过设计稿。**

### 7.3 为什么值得支持

1. 思考 token 按输出价计费，同一模型 `high → low`，单价不变、**输出总量降**，账单真降。
2. 只接了一家 provider、没有便宜模型的用户，这是**唯一能用**的省电路径。
3. **风险比换模型低**：不换 provider、不触发窗口/工具校验、不需要第二行 `models`。

### 7.4 五处代码（v1.1 写了四处，漏了第五处）

| # | 位置 | 现在 | 改成 |
|---|---|---|---|
| 1 | `modeltier.ts:230` | 同模型直接 400 | **允许**；同模型**且归一化后的思考等价**时给 warning |
| 2 | `turn.ts:224` | `choice.tier==='alt' && model !== agent.model_id && choice.reasoning ? ...` | **不删守卫**，改成显式 `folded` 标记（见 §7.5） |
| 3 | `turn.ts:142` | ``altKey = `${provider}::${model}` `` | 同模型时 `altKey = ''` |
| 4 | `turn.ts:145-148` | `if (latchedFlag && agent.model_id) { model = agent.model_id; runtimeFallback = 'model_unavailable' }` | **加 `choice.modelId !== agent.model_id` 守卫** ← 第五处 |
| 5 | `Settings.tsx` 省电档视觉 | 无条件渲染第二个视觉下拉 | 同模型时**不渲染** |

**第 4 处为什么是独立的漏点**：第 3 处只防「自己往闩锁里种」，防不住「**别的 agent 种进去、自己读到**」。

```
agent A（主档 M1，省电档 M2）撞了 M2 的 404 → 闩锁里种下 `P::M2`
agent B（主档 M2，省电档也是 M2）下一轮 → turn.ts:143 读到 latched
  → turn.ts:145 无条件把 model 换成 agent.model_id（= M2 自己）
  → runtimeFallback = 'model_unavailable'  ← 假回退痕
  → 气泡显示「回退:model_unavailable」，账本也一样
```

### 7.5 第 2 处不能靠删守卫（评审 #1，吉米奈抓得最狠）

如果只是删掉 `model !== agent.model_id`：

```
主档 M1，省电档 M2（reasoning=low），触发 no_tools 回退
  → turn.ts:212 把 model 改回 M1
  → choice.tier 仍是 'alt'、choice.reasoning 仍是 'low'（choice 是配置快照，不会跟着变）
  → 删掉守卫后，effectiveReasoning = 'low'
  → **回退到主档的请求体里带着省电档的 reasoning_effort**
  → 违反 §30.5「回退就是回退，不夹带」
```

**正确改法：加一个显式的「已经折回主档」标记，`reasoning` 覆盖只在这个标记为假时生效。**

```ts
// 概念示意，不是最终代码
let folded = false;
// no_tools 回退时（turn.ts:208）
if (choice.tier === 'alt' && altLacksTools && agent.model_id && model !== agent.model_id) {
  model = agent.model_id; caps = mainCaps; tierFallback = 'no_tools'; folded = true;
}
// 404 当场回退时（turn.ts:536）
if (code === 'NOT_FOUND' && ...) {
  model = agent.model_id; folded = true; requestParams = { ...params };  // ★ 见下面的顺序说明
}
// 闩锁消费时（turn.ts:145，第五处）
if (latchedFlag && agent.model_id && choice.modelId !== agent.model_id) {
  model = agent.model_id; runtimeFallback = 'model_unavailable'; folded = true;
}

const useAltReasoning = choice.tier === 'alt' && !folded && !!choice.reasoning;
const effectiveReasoning = useAltReasoning ? choice.reasoning! : params.reasoning;
```

**为什么必须改 `requestParams` 而不是只改一个变量**（第二轮吉米奈 + 小克都指出）：

`turn.ts:225` 是 `let requestParams = { ...params, ...(reasoning ? {reasoning} : {}) }`，
它在**发请求前**就算死了；而 404 回退在 `turn.ts:536` 的 `catch` 里，是**请求撞墙之后**。

> **当场重试那一发用的是 `requestParams`（`turn.ts:449`），不是重新算的 `effectiveReasoning`。**
> 所以凡是「折回主档后要重发」的分支，必须**重新赋值 `requestParams`**，
> 光置个 `folded` 标记没用。

**已核实的好消息**：异模型 404 这条路**现在就是对的** —— `turn.ts:543` 就是
`requestParams = { ...params }`（注释写着「回退主档：思考值也回主档的，不夹带省电档的」）。

**⭐ `folded` 到底护住什么（v1.5 修正：我 v1.4 这句话写反了，三个人同时指出）**

v1.4 写的是「`folded` 只需覆盖**同模型**那条新路」——**这句话是反的**：

| DOM | 场景 | `folded` |
|---|---|---|
| 同模型 alt | 不折回：`turn.ts:208` / `:536` 的 `model !== agent.model_id` 守卫**根本进不去** | **恒为 `false`** → 省电档 `low` 正常留着 ✅ |
| 异模型 alt + `no_tools` 回退 | `turn.ts:212` 把 `model` 改回主档 | **`true`** |
| 异模型 alt + 404 当场回退 | `turn.ts:540` 改回主档 | **`true`**（且已重置 `requestParams`） |
| 异模型 alt + 闩锁消费 | `turn.ts:146` 改回主档 | **`true`** |

**为什么非得要 `folded`**：因为我们放开了 `turn.ts:224` 那个 `model !== agent.model_id` 守卫（好让同模型生效）。
守卫一放开，上面那三条**异模型折回**路径就开始暴露——折回后 `model` 变了，但 `choice.tier` 仍是 `'alt'`、
`choice.reasoning` 仍是 `'low'`（`choice` 是配置快照，不会跟着变），于是主档请求体里会带上 `low`。

> **一句话：`folded` 保护的是「异模型折回」，同模型永远是 `false`。**
> 反过来理解会漏标三条路径中的全部或部分（我 v1.4 就是这种写法）。

**同模型的 `low` 为什么会生效**：同模型时 `model === agent.model_id`，`turn.ts:208` 和 `:536` 都进不去，
`requestParams` 不会被重置，省电档的 `low` 留在里面 —— 这正是想要的。但它是「主动语义」，不是「侥幸留着」，
所以要用显式 `folded` 把意图写清楚。

### 7.6 同模型 + 同思考 = 无效果，但允许保存

`off` 和「留空」在本系统里**等价**（`openai.ts:47`：`off` 直接不发送 `reasoning_effort`）。

**v1.2 写的归一化比较是错的**（吉米奈 + 小克第二轮都抓到）：

```ts
// ❌ v1.2 的写法：漏掉「省电档留空 = 继承主档」这一层
const norm = (v?: string) => (v === 'off' ? '' : (v ?? ''));
if (norm(entry.reasoning) === norm(agent.reasoning)) → warning
```

主档 `high` + 省电档**留空**：`norm('') !== norm('high')` → **不报 warning**，
可运行时会回落继承主档的 `high`（`turn.ts:224` 的 `params.reasoning`），**一分钱没省却不提醒**。

**正确写法：先算「实际生效的省电值」，再比。**

```ts
// ✅ v1.3：留空 = 继承主档，所以先求有效值
const norm = (v?: string) => (v === 'off' ? '' : (v ?? ''));
const effAlt = entry.reasoning || agent.reasoning;   // ★ 留空时继承主档

if (norm(effAlt) === norm(agent.reasoning)) → warning 'same_model_same_reasoning'
```

三种情况都对：

| 主档 | 省电档 | `effAlt` | 报 warning？ |
|---|---|---|---|
| `high` | 留空 | `high` | **✅ 报**（v1.2 漏了这个） |
| 留空 | `off` | `''`（`off` 归一成空） | ✅ 报 |
| `high` | `low` | `low` | ❌ 不报（真的不一样） |

### 7.7 视觉能力：两行其实是同一行

`省电档视觉` 写的是 `models` 表 `(provider, model_id)` 那一行。同模型时它和主档视觉**是同一行**。

**口径**：同模型时**不渲染**第二个视觉下拉，改显示一行提示：

> 省电档和主档是同一个模型，视觉能力共用上面「视觉」那一行。

### 7.8 主档变更要复检（评审补充）

配好同模型省电档后，用户改主档：

| 变更 | 要做什么 |
|---|---|
| 主档 `model_id` 从 M 改成 N | 原来的「同模型」变成「异模型」→ 视觉下拉要重新拉 N 的 `supports_vision`；同时复检 `same_model_same_reasoning` warning |
| 主档 `params.reasoning` 改成和省电档一致 | 复检 warning（归一化后比较） |
| 主档 `provider` 变了 | 现有逻辑已经 `dropAltModel`（`modeltier.ts` 的清理），不变 |

### 7.9 气泡要能看出「降没降思考」（评审补充）

同模型时模型名完全一样，气泡上只有「省电档」三个字，看不出思考降到哪一档。

**口径**：`body.tier` 加一个可选 `reasoning?: string`（只有在 alt 生效且带了值时写）。
气泡用量行拼成 `deepseek-flash · 省电档(low) · ...`。

`preview-round` 的 `models[]` 同样带上（否则发送前预览看不出来）。

### 7.10 已核实无问题的两处（省得白查）

| 疑点 | 核实结果 |
|---|---|
| 前端是否也有一份 `same_model` 校验（两份会漂） | **没有**。`Settings.tsx` 里搜不到 `same_model`，只有服务端一处 |
| adapter 是否按模型名判断能不能发 `reasoning_effort` | **不是**。`openai.ts:48` 无条件 `{ reasoning_effort: level }`，与模型名无关 |

### 7.11 诚实边界

1. **只省输出，不省输入**。输入单价不变，长上下文的输入账单不降。别在界面上承诺「省一半」。
2. **`off` = 不指定**，不等于真的不思考。想压用 `low` / `minimal`。
3. **同模型同思考 = 完全没效果**，只有 `body.tier` 标记不同。
4. 同模型 alt **不会有 `no_tools` 回退**（能力完全一样），**不会有 404 回退**（§7.4 第 4 处）——
   出问题直报错。

### 7.12 验收（扩 `accept-model-tier`）

| # | 断言 |
|---|---|
| 1 | 原「同模型 → 400」**反转**成 200 且读得回来 |
| 2 | 同模型 + 思考 `low` → **请求体 `reasoning_effort === 'low'`**（核心） |
| 3 | 同模型 + 无省电档思考 → 请求体跟 `agent.params.reasoning` |
| 4 | 同模型 + 同思考 → 保存成功但 `warnings` 含 `same_model_same_reasoning` |
| **5a** | 主档留空 + 省电档 `off` → 也报 warning（归一化等价） |
| **5b** | **主档 `high` + 省电档留空 → 也报 warning**（留空继承主档，v1.2 漏了） |
| 6 | **异模型 `no_tools` 回退不夹带**：主档 `xhigh`、省电 `low`，触发回退 → 请求体是 `xhigh` |
| **6b** | **异模型 404 当场重试不夹带**：断言**重试那一发**的 `reasoning_effort === xhigh`（不是 `low`） |
| 7 | 同模型切 alt 后 `body.tier.tier === 'alt'`，且 `body.tier.reasoning === 'low'` |
| 8 | 同模型 alt **不写** `runtime_fallback` / `latched` |
| 9 | **闩锁串台（同模型侧）**：A 撞 `P::M` 404 后，主档为 `M` 的 B **不带**任何回退痕 |
| **9b** | **闩锁折回不夹带（异模型侧，v1.4.1 补）**：agent C 主档 `M1` / 省电 `M2(low)`，被别的 agent 种了 `P::M2` 的闩锁 → `turn.ts:146` 折回 `M1`，断言请求体 `reasoning_effort` 是**主档的值**（不是 `low`），且 `body.tier.runtime_fallback === 'model_unavailable'`（★ 小克定稿轮指出：原来 #6 只测 `no_tools`、#6b 只测 404、#9 只测同模型，**闩锁这条没人测**） |
| 10 | 同模型 alt 撞 404 → 直报错，**不回退、不落闩锁** |
| 11 | 界面：同模型时只出现一个视觉下拉（源码断言） |
| 12 | `preview-round` 的 `models[]` 带 `reasoning` |
| **13** | **`turn.ts:208` 的 `no_tools` 分支有 `model !== agent.model_id` 守卫**（源码断言：同模型不可「回退到自己」） |
| **14** | **`turn.ts:543` 的 `requestParams = { ...params }` 还在**（源码断言：异模型 404 的「不夹带」靠这一行，删了就坏） |

> 项数 49 → **64**（原 49 + 15 条；v1.4.1 加了 #9b「闩锁折回不夹带」）。

---

## 8. 不变量

1. **账本金额永远是人民币**；美元显示都是换算，不回写。
2. `railWidth(...)` 是纯函数，且**收视口宽度与左栏**；聊天空隙不低于 280px。
3. 侧栏只有一层 drill-down：`railContent` 单一值。
4. 档案卡与 `railContent` 互斥；**开预览也关卡片**。
5. 分页：`offset + limit` 覆盖 `[0, total)`，任意两页无交集无遗漏。
6. 同一 anchor（`{startBytes, endBytes, headHash}`）下 `total` 恒定；`size < endBytes` / `startBytes >= size` / `headHash` 对不上，三者任一才 `stale`。**判据里没有 `ino`。**
7. 排序确定（`ts desc, seq desc`），`seq` 是**行首绝对字节偏移**，两次请求逐条一致。
8. 限高只改视口，不改数据条数；真截断必须写出来。
9. 浮层拖动只用 `transform`；**标题栏必须留在视口内**（上边界 `y >= 0`）。
10. 「共 N 条」永远限定为「最近 4MB 窗口内」。
11. **同模型省电档：思考等级必须真的进请求体；且任何形态的「折回主档」都不得夹带省电档的思考值。**
12. 分页边界**只由服务端算**。
13. **美元换算只有一个口径**（当前汇率）；原值只出现在人工明细行的副标。

---

## 9. 不做

| 不做 | 理由 |
|---|---|
| 浮层改大小 / 位置记忆 / 吸附 | 六月已确认 |
| 侧栏任意深栈 | 只有两个内容页 |
| 审计跳页输入框 / 读轮转文件 / 结果缓存 | §5.7 |
| 汇率自动联网 / 多币种 | 人工填，只有中美元两种真实场景 |
| 人工补充挂到会话 / 进预算闸 | 会误伤预算 |
| 成本页历史金额按新汇率重算 | 篡改历史 |
| 同模型省电档「必须换思考才能保存」 | 「先配好、过两天再调」得留着，只给 warning |
| **搜索计费说明跟随汇率** | v1.2 新增：静态参考价不该漂（评审 #15） |
| **给 `cost_ledger` 存汇率** | 人工条目只存「录入时的原值 + 币种」；**显示一律按当前汇率换算**（不是按录入时汇率），原值只作明细行副标 |

---

## 10. 诚实边界

1. **`<1080` 的侧栏仍然遮挡聊天**，且档案卡要先关 sheet 才能看全（§3.7）。
2. **审计翻到底 ≠ 全部历史**：只看当前 `files.jsonl` 尾部 4MB。
3. **美元是记账视角，不是结算**：真实扣费以供应商账单为准，汇率人填。
4. **改汇率不改历史**：人民币快照；美元视图只是换算（**汇总按当前汇率**，人工明细行副标才显示录入原值）。
5. **价目表的「录入币种」只解释当前价**，历史账存的是人民币快照。
6. **拖动在窄屏不生效**。
7. **同模型省电档只省输出 token**；`off` 等于「不指定」。
8. **跨版本导入会丢人工补充的原币信息**（§6.5）。
9. **`byDay` 按服务进程本地时区切日**，跨时区会看到不同分天。

---

## 11. 验收清单

### 11.1 四套新增 + 三套扩项

> ★ **项数不是手写目标**：跑完由 `scripts/accept-count.mjs` 从实跑结果对账，`--write` 自动改文档。
> 这里写的是**预估**，用来提前判断工作量（驳回小克「删掉数字」的理由就在这里。

| 套件 | 预估 | 重点 |
|---|---|---|
| `accept-floatpos.mjs` | 28 | 夹边界（含**标题栏不飞出上沿** + **左右余量不对称**）、阈值、误触吞掉、z-index、resize 重夹 |
| `accept-rail.mjs` | 36 | 三档宽度 + 视口与左栏保护、互斥三向、级 0 不卸载（class 而非 hidden）、竞态、窄屏 |
| `accept-paging.mjs` | 30 | **锚点 `{startBytes,endBytes,headHash}`**、同毫秒不丢不重、`stale` 只认换文件、页码边界 |
| `accept-cost-fx.mjs` | 40 | 汇率校验、录入换算、全站跟随（含**两处例外**）、人工补充口径、审计、导入 |
| `accept-audit.mjs` | 28 → 42 | `total/offset/anchor{startBytes,endBytes,headHash}/stale`、排序确定性、旧 `before` 不回归 |
| `accept-ui-layout.mjs` | 51 → 62 | 限高四处、成本页换表 |
| `accept-model-tier.mjs` | 49 → 63 | §7.12 全 14 组 |

合计 **69 → 73 套**。

### 11.2 `accept-floatpos`（28）

| # | 断言 |
|---|---|
| 1-4 | `clampFloatPos` 四向出界各夹回边界 |
| 5 | 浮层比视口宽 → `x = 0`（**按视口坐标**，不是偏移归零） |
| 6 | 浮层比视口高 → `y = 0`（同上） |
| 7 | 浮层正好等于视口 → 偏移 `{0,0}` |
| 8 | `NaN` / `Infinity` → `zeroOffset()` |
| 9 | 出界后仍留 `FLOAT_HANDLE_MIN` 可见 |
| **10** | **往上拖到底：`y >= 0`（标题栏不飞出屏幕上沿）** |
| **11** | **比视口高的浮层（820 在 768 屏上）：`y` 按视口坐标算，标题栏可见** |
| **12** | **往左拖到底：露出的宽度 ≥ `FLOAT_MIN_VISIBLE_LEFT`（96，够抓标题空白）** |
| **13** | **往右拖到底：露出的宽度 ≥ `FLOAT_MIN_VISIBLE_RIGHT`（40）** |
| 14 | `isDragMoved(2,0)=false`、`(3,0)=true`、`(0,4)=true` |
| 15 | `zeroOffset()` 两次调用返回**不同对象**，改一个不影响另一个 |
| 16 | 双击标题栏 → 归零 |
| 17 | 档案卡标题栏挂了 `onHandleMouseDown` |
| 18 | ✕ 的 `onMouseDown` 有 `stopPropagation` |
| 19 | 设置遮罩 `onClick` 里有 `movedRef` 守卫 |
| 20 | `maxed` 时**清零 transform**（不只是禁用拖动） |
| 21 | `<720` 不启用拖动 |
| 22 | 档案卡外层 `pointer-events: none`、本体 `auto` |
| 23 | 档案卡 z-index **140 < 设置 150** |
| 24 | 位移挂在外层 wrapper（内层保留动画） |
| 25 | 全局 `mousemove`/`mouseup` |
| 26 | 拖动中 `userSelect=none`、松手恢复 |
| 27 | `window.resize` 时重新 clamp |
| 28 | 不写 `localStorage`（全仓无 `podchat.float`） |

### 11.3 `accept-rail`（36）

1-3 三档宽度纯函数；4 `railOpen=false`→0；5 无内容→`navW`；6 有内容→`contentW`；
7-8 打开预览/记忆写入 railContent；9 开记忆→关卡片；10 开卡片→`railContent=null`；
**11 开预览→关卡片**；12 切会话清空；13 ‹ 返回回 navW；14 ✕→关；
15 从收起态点 chip 一步展开；**16 `<1080` 点成员先关 sheet**；17 Esc 优先级（5 档）；
18-19 `PreviewBody`/`MemoryBody` 单一来源；20 预览仍调 `api.filePreview`；
21 仍带 `chat`；**22 级 1 打开时级 0 用 class 隐藏（不是 `hidden` 属性）**；23 `railHidden` 带 `!important`；
24 侧栏有 `contain`；25 限高列表**没有** `contain`；26 调试面板让位；27 点预览自动关调试面板；
28 `navW` 沿用 `rightW`；29 `contentW` 用 `rightCW`；30 两宽度各自夹范围；
**31 `railWidth` 签名含 `leftW`**；**32 1100 屏 + contentW=820 → 侧栏被压到 552（聊天保 280）**；
33 `<1080` 走 sheet；34 sheet 宽 `min(84vw, 520)`；
**35 级 1 切换内容时 abort 旧请求 + 滚动归顶**；36 预览**仍不写审计**（不回归）。

### 11.4 `accept-paging`（30）

1-4 `pageCount` 边界；5-7 页码夹回；8-9 首末页 flags；10 `offsetOf`；
**11 同 ts 两条：两页并集 = 全量、无重复**；12 同 ts 两次顺序一致；
**13 `seq` 是行首绝对字节偏移，不是切片内序号**（造 >4MB 数据，窗口右移后再查，偏移不变）；
**14 锚点 `{startBytes,endBytes,headHash}` 锁死切片：翻页期间狂写 200 条，同一 anchor 下 `total` 不变**；
**14b 翻页不再 `slice(1)`（`aligned=true`）：第 1 页 + 第 2 页并集不多不少**（吉米奈定稿轮抓到的「二次切行少 1」）；
**15 狂写 200 条不应触发 `stale`（判据过敏的回归）**；
**16 轮转场景必须造「同名文件被换掉、新文件 `size` 反而更大」** —— 断言 `stale:true`（★ 不能只造「ino 变」：便携盘上 ino 恒 0 时那条断言跑不到，千问补问指出）；
**17 文件被截断（size < endBytes）→ `stale:true`**；
**17a `startBytes >= size` → `stale:true`，且不读文件外的字节**；
**17b `endBytes < 4MB` 时一条不丢**（`total` == 文件里的记录数，钉住 `slice(1)` 只在首次查询且 `startBytes > 0` 时生效）；
18 `stale` 时清 anchor 并回第 1 页；19 `total` 不随 offset 变；20 `total` 跟筛选变；
21 越界 offset → **夹回最后一页**（不返回空数组）；22 `limit` 上限 500；23 旧 `before` 行为不变；
24 排序 `ts desc, seq desc`；25 HTTP 返回全部新字段；26 界面有上一页/下一页；
27 界面「第 n 页 / 共 m 页」；28 改筛选回第 1 页；29 改每页条数回第 1 页；
30 空结果不显示页码条 + 「最近 4MB」限定。

### 11.5 `accept-cost-fx`（40）

1-4 汇率存取与范围；5-8 `formatMoney`（含**未设汇率不进单元格**）；9-11 `toStored`（未设返回 `null`）；
12-14 价目录入美元 → 存人民币 + `price_currency='USD'` + 显示 `· 按美元录入`；
15-16 老数据 `price_currency=NULL` 按元；
17-19 单位切换存 `prefs.costUnit` / bootstrap 带出 / 切换后人民币金额不变；
20-22 全站跟随：气泡、识图缓存、搜索测试结果；**23-24 两处例外：搜索计费说明不变、静态文案不变**；
25-27 人工补充：`totalCost` 增、`calls` **不变**、`manualCount` +1；
28-30 聚合口径：`byModel`/`byChat` 不出现、`byPurpose` 有 `manual`、`byDay` 落那天；
31-32 删除：删得掉、**非 manual 行删不掉**；
33 **美元视图下：汇总按当前汇率、明细行副标显示录入原值**（v1.3 改）；
34 **重置只清 API 流水：重置后 `manualCount` 不变、`totalCost` 保留人工那部分**（六月已拍板）；
35 **人工条目不进 `sessions.stats_json`**（钉住 §6.3.9 的前提）；
36 **审计**四条 op 都写了；
37 输入校验：负数 / 0 / 超上限 / `at` 在未来 → 400；
38 `at` 省略默认 `Date.now()`；
39 **旧库导入**：`entry_currency=NULL` 的人工条目，显示按当前汇率（和 API 流水同口径），明细行副标没有原值；
40 **`SCHEMA_VERSION > 10` 且本版三条 `ensureColumn` 都在**（★ 不写死 12：号在发版合并时分配，写死会让「成本这版先合 / v0.20 延期」变成假红——千问补问）；
41 旧库（v10 结构）打开时：`/api/health` 的 `lineage` 能看出升过；版本高于自己时 `health` 里可见 WARN 且**不拒启**。

### 11.6 扩项

- `accept-audit` 28 → 42
- `accept-ui-layout` 51 → 62
- `accept-model-tier` 49 → 63（§7.12）

### 11.7 跑法

```powershell
npm run build
node scripts/accept-parallel.mjs
node scripts/accept-count.mjs --write
```

> ★ 改了 `audit.ts` / `cost.ts` / `modeltier.ts` / `turn.ts` / `db/index.ts`，
> **必须另跑一次 dist**（v0.17.2 那两个 dist 专属 bug 就是这么漏的）。

---

## 12. 风险 → 断言映射（`RISK-ASSERTIONS.md` 加 11 条）

| # | 风险 | 哪条会红 |
|---|---|---|
| R-1 | 浮层拖出屏幕再也点不到（含上沿 / 左侧 ✕ 区） | `accept-floatpos` #1-13 |
| R-2 | 拖动结束误关设置页 | #19 |
| R-3 | 非模态卡片盖住设置页 | #23 |
| R-4 | 侧栏一开就卸载级 0，返回回到根目录 | `accept-rail` #22 |
| R-5 | 同毫秒记录翻页丢失（**当前真实存在**） | `accept-paging` #11-13 |
| R-6 | 人工补充让「次数」虚增 / 冒出未知模型行 | `accept-cost-fx` #25-30 |
| R-7 | 改汇率把历史人民币重算 | #17-19、#33 |
| R-8 | 同模型省电档「配了不生效」 | `accept-model-tier` #2 |
| R-9 | 闩锁串台导致假回退痕 | #9、#9b |
| R-10 | 折回主档时夹带省电档的思考值 | #6、#6b、#14 |
| **R-11** | **`stale` 判据过敏，活跃写入时永远翻不到第 2 页** | `accept-paging` #15 |

---

## 13. 落地顺序（七步）

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | `floatpos.ts` + `useFloatDrag` + 档案卡非模态 + 设置页拖动 | `accept-floatpos` |
| 2 | `SideRail` 骨架（store + 宽度 + 级 0/1） | `accept-rail` 前 17 条 |
| 3 | `PreviewBody`/`MemoryBody` 抽出 + 窄屏 sheet + 改 4 个既有套件路径 | `accept-rail` 全 36 |
| 4 | 限高四处 + 成本页换表 | `accept-ui-layout` |
| 5 | 审计分页（后端 + 界面） | `accept-paging` + `accept-audit` |
| 6 | **同模型省电档（五处同改）** | `accept-model-tier` |
| 7 | **成本币种（升 schema，发 v0.22.0）** | `accept-cost-fx` |

> ★ 第 6 步在第 7 步之前：第 7 步动库，回滚成本高。每步都 `npm run build` + 重启 dist。

---

## 14. 评审记录

### 第一轮（2026-11-24 17:40，三个私聊）

| 评审 | 读了多少 | 结论 | 抓到的硬伤 |
|---|---|---|---|
| 千问 | 1086 行 | 可以开工，但 §7 先补第五处 | 第五处 = 闩锁消费点；`hidden` 会被 flex 覆盖；人工补充汇率未设行为未定义 |
| 吉米奈 | 1086 行 | **不能直接开工，要改一版** | 删守卫会击穿「回退不夹带」（最重）；anchor 三个场景；`<1080` 卡片被盖死；标题栏飞出屏幕；Esc 冲突；`ZERO_OFFSET` 自相矛盾；美元视图对账冲突 |
| 小克 | 1086 行 | **不能按这版开工** | anchor 只用 ts 不够；§6 三处自相矛盾；`price_fx_rate` 误导；schema 不升版本；导入导出没交代；日界线；输入校验；改账审计 |

原文：`docs/reviews/REVIEW-v0.21.9-draft-{千问,吉米奈,小克}.md`
处理结果：§0.3 的 25 条表 —— **17 条全收 / 3 条部分收 / 5 条驳回**（含 2 条评审事实错误）。

### 第二轮（2026-11-24 18:20，同一个群，三人同看 v1.2）

> 群的 chatId 在 `tmp/send-v0219-review-r2.mjs` 里。**千问这轮因为服务端断流一直在 streaming、没出字**
> （不是它没答，是流断了），所以第二轮只有吉米奈和小克两份。

| 评审 | 结论 | 抓到的硬伤 |
|---|---|---|
| 吉米奈 | **还不能开工，落一版 v1.2.1 就能动工** | `folded` 漏了 404 重试的执行顺序；`mark` 三个坏点（布尔比不了 / seq 相对切片 / stale 过敏）；`y <= 0` 反了；美元混合相加会炸汇总表；`norm` 漏继承；`railWidth` 缺 `leftW` |
| 小克 | **还要再改一版（可以是小改）** | 同上四条（其中 `seq`/`stale` 给了「绝对字节偏移」的替代方案，比吉米奈的 `endBytes+ino` 更彻底）；v11 号码冲突；`kind` 的 CHECK 约束要查；`norm` 漏继承；`railWidth` 签名 |

**处理结果：§0.4 的 5 条硬修正 + 4 条核实后不用改。**

两人**在独立作答下指同一批问题**（`seq`/`stale`、`y <= 0`、美元混合相加、`norm`、`railWidth`），
这种交叉验证比单人评审可信得多，全部按事实收。

最值钱的两条：
- **小克第二轮推翻了我 v1.2 的驳回**：他说「字节位置对不齐 JSON 行边界」不成立——
  解析本来就是按行切的。我原来的驳回理由错了，而 `{ts,seq}+mark` 那套确实会在 4MB~10MB 区间
  把用户反复踹回第 1 页。**认了这一条，`stale` 从三条判据缩到一条。**
- **吉米奈抓 `folded` 的执行顺序**：`effectiveReasoning` 在发请求前算死，404 回退在 `catch` 里，
  光置标记没用，得重新赋值 `requestParams`。我核实后发现在**异模型**那条路上代码本来就是对的
  （`turn.ts:543`），真正要补的是同模型那条新路——但这不等于他错，他指出的机制是真的。

### 第四轮（2026-11-24 20:30，同一个群改名「定稿轮」，三人同看 v1.4）

问的是**「能不能定稿开工」**，二选一，不许给第三种。

| 评审 | 结论 | 抓到的（全部一行级） |
|---|---|---|
| 千问 | **还要改** | 五处还挂着 `{ino,endBytes}`；`folded` 那句写反；WARN 只在新版存在拦不住降级；`available` 可为负 |
| 吉米奈 | **还要改** | 六处 `{ino,endBytes}`；**二次切行**（`startBytes` 与 `slice(1)` 打架）；记忆抽屉漏 `railOpen=true`；宽浮层 ✕ 被约束 ⑥ 钉死 |
| 小克 | **还要改** | 五处旧判据；`folded` 写反；**闩锁折回缺断言**；`startBytes >= size` 未定义；硬写 `¥` |

**三个人都判「还要改」，但没有一条是设计级问题，全是一行级。** 处理结果见 §0.7 的 12 条表。

> ★ 这轮最值钱的两条：
> 1. **吉米奈的「二次切行」**——我 v1.4 把「首行被切开要丢掉」的老兜底和「已对齐行首的切片」
>    混在一起，同一行代码在两个场景下要相反的行为。照稿实现会让 `total` 每翻一页少 1。
> 2. **千问戳破「升号能拦住旧代码」**——旧版代码里没有 WARN 那段逻辑，
>    所以降级方向上这个承诺是空的。真正能拦的是发版硬校验和恢复演练。

### 四轮汇总

| 轮 | 方式 | 份数 | 有效意见 | 收 / 部分收 / 驳 |
|---|---|---|---|---|
| 1 | 三个私聊 | 3 | 25 | 17 / 3 / 5 |
| 2 | 同一个群 | 2（千问断流） | 5 硬修正 + 4 核实 | 5 / 0 / 4 |
| 3 | 单独补问千问 | 1 | 7 | 6 / 1 / 0 |
| 4 | 同一个群（定稿轮） | 3 | 12 | 12 / 0 / 0 |

**累计 4 轮 / 9 份评审 / 49 条有效意见，收 40、部分收 4、驳 5。**
其中驳掉的 5 条里，有 2 条是评审自己的事实错误（都记在 §0.3 末尾），
另外 3 条是产品取舍（`contentW` 双 key、测试项数、接线断言数量）。

### 没答的那一方 → 已补问（第三轮）

千问第二轮断流，没给出意见。这不是它「弃权」，是链路问题：
`[streaming] 0字` 挂了 4 分多钟。**按现有规矩不改代码去追**（`todo/流中断与自动重试.md` 里排着）。

**第三轮已经单独补问了**（不拉群，只发它私聊，看 v1.3）：

- 它 4 分钟读完 1387 行，回答干净——**没有复述、没有客套，直接给了判断**；
- 最值钱的一条是**它指出我们仨「为什么升 schema」的理由全错**（真正的分水岭是 `kind` 开了新枚举值，
  不是加了可空列）；
- 第二条是 **`ino` 在便携盘上是废的**——这条如果没补，第 5 步落地后会**读出完全无关的审计行**，
  比「翻页有点烦」严重一个数量级。

原文：`docs/reviews/REVIEW-v0.21.9-draft-补问-千问.md`
处理结果：§0.5 的 7 条表 —— **6 条全收 / 1 条收一半**（`lines.slice(1)` 那半条：现有代码已经带了守卫，
但语义要被断言钉住）。

> ★ 这一轮验证了一件事：**断流不等于没能力**。同一份稿子、同一个模型，
> 私聊里跑 4 分钟就读完并给出全篇最硬的两条；群里那次只是链路挂了。
> **以后遇到群里静默，别急着判定「它没意见」，单独补问一次。**

---

by 知理 · 生成于 2026-11-24 17:20 · v1.1 17:45 · v1.2 18:10 · v1.3 18:35 · v1.4 19:35 · **v1.5 20:10（定稿轮已收）**
