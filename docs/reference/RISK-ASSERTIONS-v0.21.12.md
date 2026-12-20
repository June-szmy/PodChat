# 风险断言清单（RISK-ASSERTIONS）· v0.21.12 追加

> 已于 v1.14.1 并入主表 `docs/reference/RISK-ASSERTIONS.md`（#52-#59），本文件保留作历史存档。（by 知鱼）

> 这份文件记的是**「哪些风险已经被断言守住了」**，不是待办。
> 新加一条的判断标准：**这条风险如果没被守住，会静默错、而且验收看不出来**。

---

## #52 孤儿写入（在途轮次 / 测试脚本往不存在的 chat 写消息）

| 项 | 内容 |
|---|---|
| 风险 | 往一个已经被删的 chat 写消息：链路上一处会报错的地方都没有（`touchChat()` 是 0 行空操作），于是库里攒一堆没有宿主的行 |
| 实测 | live 库 messages 孤儿 104 行 / cursors 4 / reflect_state 117；★ 已确认的源头之一是 `accept-p1b.mjs` 没设 `DATA_DIR`（跑一次多一行，复现过） |
| 守住它的断言 | `accept-orphans`：① 往不存在的 chat 写 → 抛 `ChatGoneError('CHAT_GONE')` 且库里一行没多；② chat 还在但 agent 已删 → `AGENT_GONE`；③ **阴性对照**：`system`/`user` 类不受影响（不误杀）；④ `deleteChat` 后七张表全干净 |
| 还漏着的 | 编排层接住之后**只 warn 不重试**这条只有源码断言，没有真跑「删 chat 时在途轮次」的端到端场景 |

## #53 置顶会改时间戳

| 项 | 内容 |
|---|---|
| 风险 | `setChatFlags()` 顺手刷 `updated_at` → 「置顶一下它自己跳到置顶块最上面」，而这一轮的方向恰恰是「置顶项之间按活跃排」 |
| 守住它的断言 | `accept-pin-layout` ①：`setChatFlags` 前后 `updated_at` 必须**相等**；② round-trip：置顶 → 取消 → 全量快照 `(id, updated_at, pinned)` 逐行相等，**两种模式各一遍** |
| 为什么必须两种模式 | 默认是 `grouped`，只测 `flat` 等于没测默认路径（小克评审点的） |

## #54 测试进程写进 live 库

| 项 | 内容 |
|---|---|
| 风险 | 验收脚本在**自己进程里** import 服务端模块（`db/index.ts` / `core/repo.ts`），但没设 `DATA_DIR` → `dataDir()` 回落到 `appRoot()/data` = **live 库**。脚本再拿隔离实例的 chat.id 写消息，孤儿就落进去了 |
| 实测 | `accept-p1b` 跑一次 live 的 messages 1371→1372、孤儿 103→104（2026-11-26 22:12 复现） |
| 守住它的断言 | ① `scripts/lib/isolate.mjs`：脚本第一条 import 就把 `PODCHAT_TEST=1` 设上，并在 `DATA_DIR` 缺省时指到 `tmp/isolate-<pid>`；② **`db/index.ts` 的硬闸**：`PODCHAT_TEST=1` 且目标路径不含 `tmp/` → 直接抛错（忘设 `DATA_DIR` 的脚本会当场炸，而不是悄悄写脏）；③ `assertIsolated()` 两条断言：在 `tmp/` 下 + 父进程库路径 === 子服务 `/api/health.db`；④ `accept-orphans` 里逐个断言 15 个脚本都含 `assertIsolated` |
| 硬闸自检 | 三条场景都验过：测试进程指 live → 抛错；测试进程指 tmp → 开得起来；正常服务指 live → 照常 |

## #55 断言「正确实现也会红」（v0.21.12 新增）

| 项 | 内容 |
|---|---|
| 风险 | 为了让断言「能失败」，把阈值写反 —— 于是**正确实现也被判红**，逼着实现去迁就一个错断言 |
| 实例 | `ulid()` 溢出后 `lastTime` 推进到 T+1，之后 `ulid(T)` 的 `t = max(T, T+1) = T+1`，时间戳段**相等**。我 v7 写的是「严格大于」，正确实现会红（小克抓的） |
| 守住它的断言 | `accept-pin-layout` ③：时间戳段 **≥；** 整串严格递增（靠 rand 段区分）；另加「溢出后连续 8 次，9 个 id 两两不等且严格递增」 |
| 教训 | **「能失败」和「能通过」要一起验**。只想着前者，就会写出一条逼着人改实现的假红灯 |

## #56 两条归档路由只接了一条

| 项 | 内容 |
|---|---|
| 风险 | `reflect()` 有**四个**调用点（自动 / PUT 归档 / POST 归档 / 手动）。两条归档路由里漏传 `source`，那条路就绕过闸 → 关掉自动反思后归档还在跑 |
| 守住它的断言 | `accept-reflect-toggle` ⑥：源码断言两条归档路由**都**传 `'archive'`（命中数必须 = 2）+ 运行时断言 `reflect(source='archive')` 关着时 `skipped === '反思已关闭'` |
| 为什么要有运行时那条 | 只数源码出现次数的话，把 `source` 写在注释里也能骗过 |

## #57 三道闸只装了一道

| 项 | 内容 |
|---|---|
| 风险 | 实测调用顺序是 `tickReflection()` → `shouldReflect()` → `reflect()`。只堵最后一道，关掉之后计数照样涨、`reflect_state` 行照样建 |
| 守住它的断言 | `accept-reflect-toggle` ②：全关状态下逐个入口调，靠**返回形状 + 副作用**分辨是哪道拦的 —— `tickReflection` 返回 `void` 且 **`reflect_state` 行数仍为 0（必须用没建过行的新 chat）**；`shouldReflect` 给 `{yes:false, reason:'反思已关闭'}`；`reflect(auto/archive)` 给 `{ok:false, skipped:'反思已关闭'}`；`reflect(manual)` **放行** |
| 为什么不能「只开一道」验 | 三道闸读同一个全局开关，没有分闸开关（小克指出我原来那个验法做不到） |

## #58 基线锚定把「开着」当成「从关到开」

| 项 | 内容 |
|---|---|
| 风险 | `writeReflectEnabled(true)` 重复调用时又锚定一次 → 把还没反思的消息全跳过 |
| 守住它的断言 | `accept-reflect-toggle` ④：① 关着聊 30 条 → 开灯 → 水位线 = 当前 MAX(seq)；② **连着再开 3 次 → `anchored === 0`，水位线不动**；③ 空群（`MAX(seq)` 是 NULL）不炸且锚成 0；④ 空库（settings 没这键）点开也不锚定 |

## #59 动作表两处渲染漂掉

| 项 | 内容 |
|---|---|
| 风险 | 悬停条和右键菜单各写一遍按钮 → 菜单加了、悬停条忘了 |
| 守住它的断言 | `accept-menu` ②：① 两处都调 `messageActions()`（命中数 = 2）；② 组件里**不许出现动作文案的字面量**（`复制正文` / `复制为 Markdown` 等）；③ 动作表定义在 `lib/messageActions.ts` |
| 为什么不能只数调用点 | 我第一版就写成「只许有 1 个调用点」—— 那是错的：两处渲染本来就该两次调用（ctx 不同）。**判据要盯「有没有第二份表」，不是「调用几次」** |

---

by 知理 · 2026-11-27
