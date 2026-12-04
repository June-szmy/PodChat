# v0.6.3（2026-11-20 下午）：会话段的界面 + 一条「连锁 bug 链」

> **DESIGN 没改**（定稿仍是 v0.6.1）。这一轮修的是**实现从没落地**和**测试基建污染**两件事。
> by 知理 · 生成于 2026-11-20 14:20

---

## 一、用户报的那句：「我点新会话并没有打开新会话」

### 复现（一分钟就复现了）

```
点「新会话」前：sessions = 7
点「新会话」后：sessions = 8   ← 后端建得好好的
屏幕上          ：一条没少     ← 但列表还是全量 200 条
```

查下去，**后端一直是好的**：

| 能力 | 状态 |
|---|---|
| `POST /api/chats/:id/sessions` 建段 + 归档该 chat 下所有 active | ✅ 早就对 |
| `GET /api/chats/:id/messages?session=<id>` 按段过滤 | ✅ 早就支持 |
| `GET /api/chats/:id/sessions` 列出各段 | ✅ 早就有 |

坏的是**前端从没用过它们**：

```ts
// apps/web/src/lib/store.ts（改之前）
async loadMessages(chatId) {
  const r = await api.messages(chatId, { limit: 200 });   // ← 只传 chatId，不传 session
  set({ messages: sortMessages(r.messages) });            // ← 也压根不拉 sessions 列表
}
```

于是前端**根本不知道有分段这回事**，`MessageList` 只按「天」分组。

DESIGN §5.1 第 434 行写的是：

> 点开和「知理」的私聊 → 顶部有「新会话」；**下面按 session 分组显示，像 QQ 的日期分隔线**。

这一句**从来没实现过**。后端做完了，前端没接，谁都没发现 —— 因为验收脚本全是打 API 的，
而 API 本来就是对的。

### 修法（按六月选的「两侧都要」）

| 文件 | 干的事 |
|---|---|
| `apps/web/src/lib/timeline.ts`（新） | 纯函数：`buildTimeline` / `assembleView` / `activeSessionIdOf`。**抽成纯函数是为了能被验收脚本直接 import 跑断言**，不用开浏览器 |
| `apps/web/src/components/SessionBar.tsx`（新） | 顶部段切换器：全部 / 某一段，带「进行中」圆点、「分叉」标签、每段条数 |
| `MessageList.tsx` | 改成分段渲染：每段前面一条分隔线（`— 11-20 新会话 · 14:32 · 进行中 —`），段内再按天分组 |
| `store.ts` | `loadMessages()` 同时拉 messages + sessions；新增 `newSession()` / `setSessionFilter()` / `timeline()` |
| `ChatView.tsx` | 「新会话」走 store 的 `newSession()`，完事把焦点滚到新段 |

三条排序/装配口径（都写成注释在代码里）：

1. **段序按「段内首条消息的 seq」**，不按 `session.started_at` —— 分叉会让两条时间线时间交叉，seq 才是真实发生顺序
2. **空的已归档段不画**（空壳只占屏幕）；**空的活动段要画**（刚点完「新会话」就是这形态，不画用户就看不出「新了」）
3. **消息引用了不存在的 session → 标 `unknown`**，不静默吞掉

### 顺手补的后端洞：会话结构变化没有广播

新建 / 分叉 / 归档 session 以前**一个 WS 事件都不发**。后果：另一个标签页、以及顶部的段切换器，
都不知道该重拉 sessions —— 「点新会话」只有点的那一侧知道，另一侧看着像没反应。

加了 `session_changed` 事件（`action: created | forked | archived`），三个入口都广播。

---

## 二、跑全套时抓到一次「偶发红」，顺着挖出三层

`accept-p1b` 的「建 3 个 agent」偶发失败。**同一份代码单独跑永远是绿的** —— 这是最坑的一类。

### 第 3 层（最底层，也是真 bug）：所有 DELETE 请求都被挡在门外

```ts
// 改之前，前端和 22 个验收脚本里都是这一行
fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init })
```

Fastify 见到 `application/json` 就要求 body 是合法 JSON，**而 DELETE 本来没有 body**：

```
400 FST_ERR_CTP_EMPTY_JSON_BODY
Body cannot be empty when content-type is set to 'application/json'
```

请求**压根没到路由**。受影响的有两条：

| 受影响 | 后果 |
|---|---|
| 验收脚本收尾的 `DELETE /api/agents/:id`、`/api/chats/:id` | 全部 400 且没人看结果 → **live 库里堆了 176 个测试 agent、51 个测试群、1477 条测试消息** |
| **前端「遗忘一条记忆」按钮**（`DELETE /api/memories/:id`） | 调用处 `.catch(() => undefined)` 把错误吞了 → **点一下、没反应、记忆还在**，一句提示都没有 |

修法：
- `api.ts` 的 `req()`：**有 body 才带 Content-Type**
- 22 个验收脚本的 `api()` helper：同一个修法（一次性脚本批量改，改完删掉那个脚本）
- `MemoryDrawer` 的 `forget()`：**不再吞错**，失败弹提示

### 第 2 层：验收脚本的 handle 只有 1000 个槽

```js
handle: `mm${i + 1}${Date.now() % 1000}`   // 前缀 + 0~999 尾数
```

`agents.handle` 是 `UNIQUE` 的。而第 3 层导致清理从来没成功，槽位越占越满
（实测 t1xxx 占 4.9%、mm*xxx 各占 2.3%），迟早撞。

修法：`scripts/lib/unique.mjs` 的 `uniqueHandle(prefix)` —— 时间戳 + 随机数 + 计数器。
16 个脚本全换成它。

### 第 1 层：handle 撞车，服务端直接 500

```sql
UNIQUE constraint failed: agents.handle   -- 抛到最外层，响应体是空的
```

前端 / 脚本拿到一个**空 body 的 500**，没法知道是撞名了该换个名字重试。

修法（创建 + 改名两条路都补）：
- 先查重 → **409 + `{conflict:'handle'}` + 说清是哪个 handle 撞了**
- 再兜一层 `try/catch` 抓 UNIQUE（并发下「查重」和「插入」之间仍可能被抢）

> 这一条现在有验收：`accept-agents-handle` 15 项，含「连造 30 个不撞」和
> 「旧写法在同一毫秒内必然撞」的阴性对照（成因复现）。

---

## 三、这一轮的数字

| 项 | 之前 | 现在 |
|---|---|---|
| 验收套件 | 20 套 | **22 套**（+`accept-timeline` 32 项、+`accept-agents-handle` 15 项） |
| 断言 | 464 项 | **533 项，22/22 套全绿** |
| live 库 | 173 个 agent、50 个 chat、1817 条消息（大半是测试垃圾） | **1 个 agent（知理）、1 个 chat（私聊）、396 条消息** |

清库前备份：`data/backups/app-before-cleanup-20261120-141853.db`（连 `-wal` / `-shm` 一起拷的）。

---

## 四、教训（都是同一个病的新变种）

1. **「后端支持」不等于「用户能用」。** `?session=` 参数、sessions 列表、建段接口一样不少，
   前端一行没接 → 用户点了没反应。**验收全打 API，就永远验不出「界面没接上」这类问题。**
   所以这轮的新套件里，纯函数部分（`timeline.ts`）是**前端源码，被脚本直接 import** 的。

2. **一个错误的请求头能让整条清理链路失效一整轮。** 而它伪装得很好：
   `.catch(() => undefined)` 把错误吞了、验收脚本不看 DELETE 的返回值、
   数据库不会告警 —— 只有「跑够多轮之后偶发红」这一个极其间接的信号。
   **间接信号也要顺下去查，别当成抖动。**

3. **「偶发红」要么是并发，要么是累积状态。** 这次是后者：测试自己写进了生产库、还清不掉。
   所以修完之后补了一条规矩：**打 live 库的套件必须在收尾验证「本套造的东西真的没了」**
   （`accept-agents-handle` 的最后一项就是这么写的，而且它一开始还假红了一次 ——
   用「库里还剩几个 agent」判断是不对的，独立 DATA_DIR 会 seed 一个默认 agent）。

4. **同一条规则要覆盖所有入口。** handle 冲突这次同时改了「创建」和「改名」两条路；
   要是只改创建，第二次改名撞车照样 500。
