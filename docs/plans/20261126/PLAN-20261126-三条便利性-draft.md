# 施工单草案：三条便利性（v0.21.11 候选）

> 六月 2026-11-26 傍晚提的三条，原话：
> 「1. 会话列表能拖动位置更换顺序  2. 会话窗口默认显示最新会话」
> 「还有一条记忆抽屉和文件预览右上角有个收起侧边栏，和现在会话窗口的侧栏按钮功能重复了，可以去掉，只保留会话窗口的。」
>
> ★★ **2026-11-26 17:20 六月澄清了两条指代**（上一轮 HANDOFF §6 记错了）：
> - ① = **左栏聊天列表**（私聊/群聊那一列），**不是**聊天区顶上「会话段」下拉里的段。
> - ② = **聊天区顶上「会话段」下拉默认选最新那段**，不是「打开 App 自动选中最近聊过的会话」。
>
> 本文是**给评审的稿子**，不是定稿。评审完把结论并进正文再动手。
>
> by 知理 · 2026-11-26 17:30

---

## 0. 一句话，以及一条要先请评审核的结论

**三条里没有一条需要动 schema。** 上一轮 HANDOFF 写着「① 要加 `sessions.sort_order` → schema v12」——
那是建立在「①=会话段」这个错误前提上的。现在指代澄清了：

| # | 事项 | 落在哪 | 动不动库 |
|---|---|---|---|
| ① | 左栏会话列表拖动排序 | `chats` 的显示顺序 | 见 §2，**倾向零 schema**（`settings` 存 JSON 顺序表） |
| ② | 会话段下拉默认选最新那段 | 纯前端 `store.sessionFilter` | 不动 |
| ③ | 侧栏「收起」去重 | 纯前端删一个按钮 | 不动 |

★ **要评审核的就是这一条**：按 `docs/reference/SCHEMA-REGISTRY.md` 的判据，
① 如果走 `chats` 加一列可空 `sort_order`，属于「可空列 + 纯新增字段」——登记表说这种**不必须**升版本。
但我倾向于**连这一列都不加**（理由见 §2.3）。这两条判断哪条对，请直接说。

---

## 1. ① 左栏会话列表拖动排序

### 1.1 现状（已读代码核对）

| 位置 | 事实 |
|---|---|
| `apps/server/src/core/repo.ts:267` `listChats()` | `ORDER BY updated_at DESC`（归档时同） |
| `apps/server/src/core/repo.ts:374` `touchChat()` | 只改 `updated_at`；调用点两处：`repo.ts:566`（发消息）、`repo.ts:684`、`summarize.ts:526` |
| `apps/web/src/components/ChatList.tsx:111-115` | `toChatItems(chats, agents)` → `groupChatItems()`，**顺序原样用** store 里的顺序（分组只归类不排序，注释写死了） |
| `apps/web/src/lib/chatgroups.ts:48` | 同上，「组内顺序原样保留」 |
| `chats.pinned_json` | 有置顶/免打扰的**字段**（`repo.ts:929-948`，`PUT /api/chats/:id/flags`），但**左栏一次都没读它**（全库 `pinned` 只出现在 `WhyPanel` 的无关语境） |

→ 也就是说：左栏现在的顺序 = 后端 `updated_at DESC`，**没有任何用户可控顺序**，置顶字段挂着没接线。

### 1.2 真正的设计难点不是「怎么拖」，是「拖完之后新消息还顶不顶」

这一条必须先拍，否则实现出来必然打架：

- 现在一条新消息 → `touchChat()` → 该会话跳到左栏最顶。
- 用户手动把 A 拖到第 3 位，B 来一条消息 → B 又跳到顶，A 被挤下去 —— **手动顺序等于白排**。

三种口径（**请评审各给一条判**）：

| 口径 | 行为 | 代价 |
|---|---|---|
| **甲 · 冻结** | 一旦用户手动排过，整张表就按存的顺序显示；新消息**不**改位置，只更新红点与右侧时间 | 最符合「我排的就是我排的」；但「刚来消息的会话不往上浮」对 IM 习惯是反直觉 |
| **乙 · 分层** | 手动顺序只在「同层」内生效；有未读的会话整体浮到最上（未读区内部按手动顺序） | 兼顾两头；实现和解释都复杂，且未读清掉后会「掉」回原位置，容易让人以为排错了 |
| **丙 · 置顶位** | 只有被「钉」的会话有固定顺序，其余仍按 `updated_at` 滚 | 最省事，但**不满足六月的原话**（他要的是整列能拖） |

★ 我的倾向：**甲**，并且补一条产品口径 —— 拖动是低频动作，用户排完就是想要固定顺序；
「谁有新消息」这件事已经由未读红点和时间戳表达了，不必再用位置表达。
但这条我不拍，等评审和六月。

### 1.3 存储方案（两选一，倾向 B1）

**B1 · `settings` 表存一份 JSON 顺序表（不动 schema）**

```
key: 'ui.chat_order'
value_plain: {"order":["chatId1","chatId2",...]}
```

- 读：`listChats()` 之后按数组顺序重排；数组里没有的（新建的、老库第一次升级）按 `updated_at DESC` **接在末尾**还是**插到顶部**要定（我倾向：新会话插最顶，和微信一致）。
- 写：`PUT /api/chats/order { ids: [...] }` → 校验「id 集合与当前未归档会话一致」（少一个就 400，别静默吞掉顺序），整表覆盖。
- 好处：**零 schema、零迁移、零降级风险**；坏 JSON 一律回落 `updated_at`（和 `extrapaths.ts` 读配置同一个兜底姿势）。
- 代价：顺序是「显示偏好」不是「实体属性」，以后要是做多用户/同步得挪地方。

**B2 · `chats` 加可空列 `sort_order INTEGER`**

- 读：`ORDER BY COALESCE(sort_order, <大数>) , updated_at DESC`（未排过的落在排过的后面 —— 这条口径本身也别扭）。
- 按 `SCHEMA-REGISTRY.md` §判据表：**可空列 + 纯新增字段 → 不必升版本**（旧代码忽略这一列，只是顺序不同，不「算错」）。
- 好处：顺序跟着 chat 走，删 chat 自动带走。
- 代价：拖一次要 UPDATE N 行（17 个 chat 无所谓）；`listChats` 的 SQL 变复杂。

★ 我选 B1：**这轮的原则是「不为了一个显示顺序去动库」**。请评审判这个取舍，特别是「显示偏好放 settings 会不会以后变成第二个真源」。

### 1.4 交互（这块才是真坑）

- 左栏每一项现在是 `<button onClick={selectChat}>`（`ChatList.tsx:165-184`）。
  **拖动和点击在同一元素上**，必须分开：
  - 桌面：hover 时左侧浮出拖拽手柄 `⋮⋮`（`cursor: grab`），**只有按在手柄上才进拖动态**；
  - 触摸：长按 300ms 进拖动态（不能用手柄 —— 手机上没那么精细）。
- 用 **Pointer Events**（`pointerdown/move/up` + `setPointerCapture`），不用 HTML5 DnD：
  DnD 在移动端基本不工作，而且拖影和滚动打架。
- 拖动中要**禁用列表滚动**（`touch-action: none` 只加在拖拽层），并在列表上下边缘做自动滚动。
- 分组（私聊/群聊）怎么办？**拖动只在组内生效**，跨组拖一律回弹 —— 否则一个私聊被拖进群聊区，分组就废了。
  顺序表因此得是「全局一份、按组切两段」还是「两组各存一份」要定（我倾向全局一份，渲染时按组过滤，天然支持以后改分组规则）。
- Esc 取消拖动（回原位）；拖完失败（网络错）要**回滚并报错**，不能界面变了库里没变。

### 1.5 验收（`accept-chat-order` 新套，预计 22 项）

必须能失败的断言（照 `RISK-ASSERTIONS.md` 的口径）：

1. **阳性**：拖完 `GET /api/chats` 顺序真的变了；刷新页面还在。
2. **阴性-1**：没拖动过时，顺序必须**等于** `updated_at DESC`（防止我「排序写死」让测试全绿）。
3. **阴性-2**：`ids` 少一个 / 多一个 / 有重复 / 有不存在的 id → **400**，且**库里的顺序一个字没变**（不能半截写入）。
4. **阴性-3**：坏 JSON（`settings` 里塞 `"{oops"`）→ 列表照常按 `updated_at` 出，**不 500**。
5. **归档**：归档一个中间项 → 剩下顺序保持相对关系；取消归档 → 出现在末尾（不是插回原位，因为位置已被别人占）。
6. **新会话**：新建 chat 后出现在约定位置（顶部/末尾），且**不破坏已有顺序**。
7. **接线**：`ChatList.tsx` 真调了 `api.setChatOrder`（不是只改本地 state —— v0.21.4 撤回那次就是这么「看着修了」的）。
8. **跨组回弹**：把私聊拖到群聊区 → 顺序不变。

---

## 2. ② 会话段下拉默认选最新

### 2.1 现状

| 位置 | 事实 |
|---|---|
| `apps/web/src/lib/store.ts:136` | `sessionFilter: null`（= 全部，段间画分隔线） |
| `store.ts:226-238` `selectChat()` | 切 chat 时**重置成 null** |
| `store.ts:248-264` `loadMessages()` | 拉完 messages + sessions 一起存，**没有选段逻辑** |
| `store.ts:284` `newSession()` / `:361` `fork()` | 故意设 `null`（新建后要看新段 —— 这两处**不能**跟着改） |
| `apps/web/src/lib/timeline.ts:114` `assembleView()` | `filter` 非空只留那段 |

### 2.2 改法（纯前端）

`loadMessages()` 拉完 sessions 后：**如果当前 `sessionFilter` 为 null 且这是「进入 chat」的第一次加载**，
就把它设成「最新 active 段」——判据用现成的 `activeSessionIdOf(sessions)`（`timeline.ts:42`，已经在按 `status==='active'` + `started_at` 最大取，和 `activeSession.ts` 同口径）。

★ 关键：**不能写成「filter 为 null 就填」**——用户手动点「全部」也是 null，那样他一点「全部」就被弹回去，
永远看不了全量时间线。必须区分「用户选的 null」和「初始 null」：

- 甲：`selectChat` 里直接设（进入 chat 时算一次，之后用户点「全部」不会再被覆盖）；
- 乙：加一个 `filterTouched: boolean`，用户手动选过就不再自动填。

我倾向**甲**（少一个状态位），但甲有个副作用：`newSession()` 之后还是 null（故意的），
用户看到的是全部视图 —— 和新口径不一致但符合「刚建完要看新段」。请评审判这个不一致要不要抹平。

### 2.3 边界（要逐条进断言）

| 场景 | 期望 |
|---|---|
| 全归档、没有 active 段 | 保持 `null`（全部），**不**去选一个归档段 |
| 只有一段 | 选它（和 null 视觉上一样，但下拉里要对得上） |
| 分叉后有多条 active | 选 `started_at` 最大的那条（`activeSessionIdOf` 已覆盖） |
| WS 推来 `session_changed`（别的标签页建了新段） | **不**偷偷改用户当前选择（只有「进入 chat」那一刻算） |
| 刷新页面 | 默认最新 active（这是本条的目的） |
| 空 chat（还没消息） | 选那段空的 active —— `buildTimeline` 会补一个空段，别出现空白屏 |

### 2.4 验收（并进 `accept-timeline`，约 +8 项）

- 阳性：3 段里最新那段 active → 进 chat 后 `filter === 最新段 id`。
- 阴性-1：**「全部」入口还能用** —— 手动设 null 后不再被自动覆盖（这条是这一条最容易被实现成「永远弹回去」的地方）。
- 阴性-2：没有 active 段时 filter 保持 null。
- 阴性-3：`newSession()` / `fork()` 里的 null **仍然是 null**（防止我顺手全改成最新段）。
- 接线：`selectChat` 真的算了一次（源码断言 + 行为断言各一条）。

---

## 3. ③ 侧栏「收起」去重

### 3.1 现状

`apps/web/src/components/SideRail.tsx:97-105`：级 1 头部渲染 `{inSheet ? <✕ close> : <› collapse>}`。
桌面那个 `›` 调的就是 `setRailOpen(false)` —— 和聊天区顶栏「侧栏 ›」（`ChatView.tsx:272-281`）**完全重复**。

### 3.2 改法

- `SideRail.tsx`：三元改成 `{inSheet && <button className={styles.close}>✕</button>}`，桌面**不渲染** `collapse`。
- `SideRail.module.css` 的 `.collapse`：**留着**（一行 CSS，删了以后要回来又得翻 commit），但加注释说明「现在没人用，留着是为了…」——
  ★ 反方观点：留着就是「死代码」，`accept-rail` 里那条「桌面用 collapse」的断言会永远绿不了；
  我倾向**删使用、留 CSS**，并把断言改成「桌面**没有** collapse（`styles.collapse` 在 tsx 里零命中）」。
- `scripts/accept-rail.mjs:100-102` 三条断言重写：桌面无 collapse / 窄屏有 close / **两者都走 setRailOpen(false)** 改成「窄屏走 setRailOpen(false)、顶栏走 setRailOpen(!railOpen)」。

### 3.3 要确认的一件事（我认为是真风险）

去掉之后，**桌面上还剩几个入口能收起侧栏？**
- 顶栏「侧栏 ›」（`width > 1080` 才有，`App.tsx:397`）—— 有。
- 级 1 里的 ‹ 返回 —— 那是回级 0，不关侧栏。
- Esc —— `SideRail.tsx:61-70` 只回级 0，不关。

→ 结论：桌面只剩顶栏一个入口。这正是六月要的「只保留会话窗口的」。
但**窄屏（≤1080）**顶栏那个按钮是 `undefined`（`App.tsx:397`），窄屏收侧栏只有 sheet 的 ✕。
所以 ③ 改完，**窄屏行为一个字节都不变** —— 这条要进断言，别顺手把窄屏也删了。

---

## 4. 三条的公共部分

- 一起做、**一次 build**（`npm run build` 三个产物要一起出，`$env:TMP` 先指 `tmp\esbuild-tmp`）。
- 新增验收套：`accept-chat-order`（约 22）+ `accept-timeline` 扩（+8）+ `accept-rail` 改写（3 条换向）。
- 文档：`DESIGN.md` 版本行、`docs/design/spec/08-界面与配置.md`、`CHANGELOG-v0.21.11.md`、`todo/TODO.md` 勾掉这三条。
- **升级不破坏老库**：B1 方案下完全没有迁移；老库第一次打开时 `ui.chat_order` 不存在 → 按 `updated_at` 排，正常。

---

## 5. 要评审回答的（就五条，别展开成散文）

1. **① 的排序口径选甲/乙/丙哪一个？** 理由一句。有没有我没列到的第四种？
2. **① 的存储选 B1（settings JSON）/ B2（chats.sort_order 可空列）？** 另外请核：B2 到底要不要升 schema 版本（登记表说可空列不必升，我判「不必」）？
3. **② 里「newSession/fork 之后仍是全部视图」这个不一致，要不要抹平？** 要抹平的话怎么抹才不违背「新建后要看新段」？
4. **② 的「用户选了全部又被自动填回去」**，我给的两个解法（甲：只在 selectChat 算一次 / 乙：加 filterTouched），哪个更不容易出洞？还有第三个办法吗？
5. **③ 有没有你看到的、我没提的连带影响？**（比如键盘可达性、`aria-pressed` 语义、窄屏 sheet 的 Esc 顺序）

★ 通读全文再答，别只读前 100 行。全文约 190 行，路径 `extra/docs/design/PLAN-20261126-三条便利性-draft.md`。
★ 不用写代码、不用调工具改库，只要判断和理由。
