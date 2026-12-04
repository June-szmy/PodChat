# 版本记录 v0.21.12（2026-11-27 凌晨）

> **一句话**：拖动排序下线 → 换成「置顶 + 按活跃排」；加了右键菜单、口令可见切换、
> 反思全局开关与状态面板；顺手把**孤儿数据的源头**堵了（含一个从没被发现的测试隔离洞）。
> **零 schema**（还是 v11）。
>
> 施工单：`docs/design/PLAN-20261126-晚-置顶与菜单-v9.md`（**八轮评审**，v9 定稿）
> 人工清单：`docs/reference/MANUAL-CHECK-20261126.md`（34 条，不占自动计数）
>
> by 知理 · 2026-11-27

---

## 0. 这一轮最值钱的三件事

| # | 事 | 为什么值钱 |
|---|---|---|
| 1 | ★★ **发现并堵上测试隔离洞** | `accept-p1b.mjs` 在**自己进程里** import 服务端模块却没设 `DATA_DIR` → 打开的是 live 库，再用隔离实例的 chat.id 写消息 → **一条孤儿落进 live**。实测复现：跑一次 messages 1371→1372。之前没人知道那 102 条孤儿是哪来的，我一直以为「有活进程在写」 |
| 2 | ★ **`setChatFlags` 顺手刷 `updated_at`** | 「点一下置顶」= 「这个会话刚有活跃」，它会自己跳到置顶块最上面。这轮的方向恰恰是「置顶项之间按活跃排」，所以这个 bug 会把新功能直接变成笑话 |
| 3 | ★ **反思闸从一道变三道** | 实测调用顺序是 `tickReflection()` → `shouldReflect()` → `reflect()`（orchestrator:815-819）。只堵 `reflect()` 的话，关掉之后计数照样在涨、`reflect_state` 行照样在给每个聊过天的群建 |

---

## 1. 拖动排序下线

| 层 | 做了什么 |
|---|---|
| 服务端 | `PUT` / `DELETE /api/chats/order` **恒返 410** + `{deprecated:true}` + 说得清的中文错误 |
| `/api/chats`、`/api/bootstrap` | 摘掉 `mergeChatOrder()` / `readChatOrder()`；`chatOrderRev` **恒为 0** + 新增 `chatOrderDeprecated:true` |
| 前端 store | `chatOrderRev` / `reorderChats` / `resetChatOrder` **三个成员整段删除** |
| 前端界面 | 拖拽手柄、`dragId`/`overId`/`dragGroup` 三个 state、`commitGroupOrder`、顶部「顺序：手动排过」横条 —— **全删** |
| CSS | `.grip` / `.rowDragging` / `.rowOver` / `.sortBar` / `.sortReset` **五个类删掉** |
| 代码保留 | `core/chatsort.ts`、`lib/chatorder.ts` 的纯函数**留着**（零调用，验收还在跑它们） |

★ **为什么不像一般人那样「留着代码只是不渲染」**：拖拽 state 留着，以后谁给行加个 `onDragOver`
就会让「顺序变了但库里没变」这个最难查的 bug 回来。整段删干净。

## 2. 置顶 + 分类

- **两模式**（`settings['ui.chat_layout']`，默认 `grouped`）：`flat` = 置顶块 ── 其余；`grouped` = 私聊组 / 群聊组，**每组内**置顶在前。
- **置顶项之间按活跃时间排**（六月定）→ **不需要 `pinned_at`**。
- **置顶交互**：桌面 hover 出图钉、已置顶常亮；触摸端常驻（没有 hover）。
- **取消置顶不做落位计算** —— `pinned` 置 false，自然回到 `(updated_at DESC, id DESC)` 该在的位置。

### 三个必修 bug（全修）

| # | bug | 修法 |
|---|---|---|
| 1 | `setChatFlags()` 顺手刷 `updated_at` | 去掉 `updated_at=?` |
| 2 | `pinned` 没进 DTO | `toChatDto` 加 `pinned` / `muted`，统一成**布尔**（不是 `undefined`/`0`） |
| 3 | `updated_at DESC` 无第二排序键 | 加 `id DESC`（**不是 `rowid`** —— `chats` 是 `id TEXT PRIMARY KEY`，rowid 隐式、VACUUM 会重排） |

### ULID 进位 bug（新发现，顺手修）

`ZZZZZZZZZZZZZZZZ` + 1 → `000000000000000000`，字典序变小。概率 1/2^80，但它是真错误。

- 进位逻辑抽成**纯函数** `nextRand(prev)`，**溢出抛 `RangeError`**，不 mutate 入参
- `ulid()` 捕获后**把逻辑毫秒推进 +1** 再随机；`lastTime` / `lastRand` **两条路径最后同一句更新**
- 导出 `__setUlidStateForTest()`（双下划线 = 只给验收）
- 排序口径因此只写「**确定性全序**」，不写「`id` 等于时间序」

## 3. 右键菜单

- 一份动作表：`lib/messageActions.ts` 的 `messageActions(msg, ctx) → MenuAction[]`
- **悬停条和右键菜单共用同一份**（组件里两处调用，文案零字面量）
- 气泡内**统一拦截**（有选区时第一项就是「复制选中内容」）；`Shift+右键` 透传原生；**输入框绝不拦截**
- 撤回：破坏性动作排最后 + 标红 + **二次确认**

## 4. 口令可见切换

- 抽出 `components/PasswordField.tsx`：默认 `password`、点眼睛变 `text`、**光标位置保留**、`autoComplete="current-password"`、`aria-label` 跟状态翻
- 解锁浮层改成 `<form>` + `type=submit`（**密码管理器只认 form**）
- 设置页改口令三格全换成它

## 5. 反思：全局开关 + 状态面板

- `settings['llm.reflect_enabled']`（默认开）—— **全局**，只有设置页能改
- **三道闸**：`tickReflection()`（不涨不建行）/ `shouldReflect()`（直接 false）/ `reflect()`（只拦 auto/archive，**放行 manual**）
- **签名定死**：`reflect(chatId, { source, agentId? })`，`source` **必填 + 运行时校验枚举**（`'oops'` 抛 `TypeError`）
- **基线锚定**只在「关→开」这一跳做，**事务内读 prev**，`COALESCE(MAX(seq),0)`，没行的先建行
- 右栏第三页签 **反思**：走 `reflectStateOf()`（不裸查库 —— 库里有 14 行预算爆表、50 行「花了钱没产出」）

## 6. 孤儿断源与清理

### 断源

| 改什么 | 怎么改 |
|---|---|
| `deleteChat()` | 补 `reflect_state` + 包 `BEGIN IMMEDIATE`；**先 FTS 后 messages** |
| `appendMessage()` | **事务内**校验 chat 存在 → 抛 `ChatGoneError('CHAT_GONE')`；★ 再校验 agent 存在（`AGENT_GONE`）；`nextSeq()` 进事务 |
| `deleteAgent()` | 包事务；记忆标 `'__agent_deleted__'`（带 `superseded_by IS NULL`）；**先收 id 再 UPDATE 再逐条删 FTS**；顺手往 settings 记 `memories.deleted_agent.<id>` = `{name, handle, at}` |
| 编排层 | `runRound` / `runSubRound` / `runForcedSpeaker` / `retry+continue` 五处接住 `ChatGoneError`：**只 warn、不刷错误条、不重试** |
| 测试隔离 | `scripts/lib/isolate.mjs` + `db/index.ts` 的**硬闸**（测试进程想开 live 库直接抛错）；15 个脚本补隔离 |

### 清理脚本

`scripts/clean-orphans.mjs`：默认 `--dry-run`；备份用 **`VACUUM INTO`**（不裸拷）；先 FTS 后 messages；**不碰 memories**。

**live 库实测（2026-11-26 23:5x）**：

```
messages（chat 已删）                     104 行  ← 可清
cursors（chat 已删）                        4 行  ← 可清
reflect_state（chat 已删）                117 行  ← 可清
messages（sender agent 已删但 chat 还在）    0 行  ← 不动
memories（owner agent 已删）               118 行  ← 标记不删（六月拍板）
```

★ **没自动执行** —— 出报告等六月确认（稿子 §11 第 5 步）。

## 7. 验收

| 套 | 项数 | 验什么 |
|---|---|---|
| `accept-password-field`（新） | 29 | 真渲染 type/aria/tabIndex、光标保留、form、三格、阴性不许 preventDefault |
| `accept-chat-order`（改向） | 36 | 拖动下线：接口恒 410、库里塞顺序表也不生效、前端三处删干净 |
| `accept-pin-layout`（新） | 59 | ULID 进位 + 回退防线、三个必修 bug、双模式 round-trip、手写 fixture、边界 |
| `accept-orphans`（新） | 42 | deleteChat 七表事务、事务内双校验、标哨兵不硬删、编排不炸、clean-orphans 契约 |
| `accept-reflect-toggle`（新） | 44 | 开关、三道闸各拦各的、manual 放行、source 枚举、基线锚定、四调用点接线 |
| `accept-menu`（新） | 32 | 动作表 id/顺序/disabled、选区优先、prompt 带说话人、Markdown 格式、一份表两处渲染 |

**本轮合计**：83 套 / 2900 项全绿（开工前是 78 套 / 2720 项，净增 5 套 180 项）。

★ 交互层（右键 preventDefault / Shift 透传 / 键盘 / 长按 / 定位夹）进
`docs/reference/MANUAL-CHECK-20261126.md` 的 **34 条人工清单**，**不占自动计数**。

## 8. 这一轮的四个教训

1. **「测试脚本自己不会写脏 live 库」是假的** —— 只要它在进程内 import 服务端模块，
   就有第二个开库入口。硬闸必须放在**开库那一刻**，而不是「每个脚本自觉设环境变量」。
2. **改完一个 bug 会从修复本身长出新洞** —— `ulid()` 溢出处理我只写了「溢出时回写」，
   普通路径漏了，等于只修一半；而验收断言又写反（要求时间戳段「严格大于」，正确实现会红）。
   **断言必须既能失败、也能被正确实现通过**，两个方向都要验。
3. **「三道闸」不能靠开关隔离来验** —— 三道闸读同一个全局开关，没法只开一道。
   靠**返回形状 + 副作用**（有没有建行、计数涨没涨）分辨，才是能落地的验法。
4. **承诺和代码事实要对账** —— 「标记之后抽屉里能看见也能手动删」写得很顺，
   但抽屉只列 `superseded_by IS NULL`，标完就看不见了。**做不到的就改承诺，不硬做。**

## 9. 没做的（明确边界）

| 不做 | 理由 |
|---|---|
| `accept-markdown` / `remark-gfm` / chip 修复 / `expected-fail` 基建 | 单独一轮 |
| `setRailTab` 清 `railContent` | 牵 `accept-rail` 61 项，另开 TODO |
| 系统通知 / 铃声 | 等桌面客户端 |
| `countForgotten` 把哨兵算进「已遗忘」 | 要动前端文案，另开 TODO |
| 抽屉展示 `__agent_deleted__` 条目 | 要动 UI；本期只保证「库里还在 + 脚本可恢复」 |
| agent 快照 / 一键恢复 | 要动 schema；恢复脚本要求**先手工重建 agent** |

by 知理 · 2026-11-27
