# v0.11（2026-11-21 凌晨）：便利性第一轮 —— 资料卡 / 群编辑 / L3 瘦身

> **schema 仍是 v7**（`message.pick_*` 那两列），但**做了数据搬迁**：L3 的 `user` 块搬进 L2 archival。
> 设计文档补了 `§10.5`（移动端口径）。**这条线是六月拍的 11 条便利性优化里的第 1 轮**。
> by 知理 · 生成于 2026-11-21 00:25

---

## 一、这一轮做了四条

| # | 做了什么 |
|---|---|
| **①** | **用户资料卡**：名字 / 头像 / 一段自我介绍，进 system prompt 静态段。默认名字是「用户」不是「六月」 |
| **②** | **群聊改名 + 换头像**，顺带 DM 也能写「备注」（显示成「agent名 - 备注」） |
| **③** | **Agent 头像自定义上传**（这条后端早就有，一直没人接按钮） |
| **⑨** | **删掉 L3 的 `user` 块**，600 字节按实际膨胀率分给另外三块；存量内容搬进 L2 archival |

---

## 二、最值钱的两个发现

### ① `persona` 一直被注入两次

`staticSegment()` 先写 `## 人设\n${agent.persona}`，再调 `renderCoreBlocks()` ——
而后者**又把 persona 输出了一遍**：

```html
<persona description="我是谁、怎么说话、性格锚点" owner="user" read_only="true"
         chars_current="92" chars_limit="600">你是「知理」，一只鲸鱼娘…</persona>
```

**为什么一直没人发现**：库里三个 agent 的 persona 都是 19~109 字，`slice(0, 600)` 一个都没截断。
一旦有人把 persona 写到 600 字以上，第二份就被**静默截断** ——
agent 看到「一份完整 + 一份残缺」，而它没有任何理由知道这两份是同一段话。

修法：`renderCoreBlocks` 过滤掉 `persona`（它归 `## 人设` 那段管）。

> 这条是六月提「删掉 `user` 块」时顺手查出来的。
> **他提的理由（和资料卡重叠）是对的，但真正严重的是这条他没提的。**

### ② 「六月」硬编码在 12 处，改一处是不够的

```
context.ts:104,105      exporter.ts:24       memory.ts:16（user 块的 description）
orchestrator.ts:61,664  reflect.ts:165       summarize.ts:496
store.ts:69             Composer.tsx:333
MessageBubble.tsx:144,316
```

只改 `USER_NAME` 常量的话，**导出 md、摘要 prompt、反思 prompt、引用块、气泡署名**全都会继续显示「六月」。
界面叫「用户」、导出叫「六月」——**改一半比不改更糟**。

现在统一走 `core/user.ts` 的 `userName()`。验收里有两条专门盯这个：
- 导出的 md 里必须是新名字（`accept-user-profile` ③）
- 静态段里**不能有**「六月」（同一条断言）

---

## 三、L3 `user` 块：删了，但内容没丢

**为什么删**（六月的理由，我核对后同意）：`user` 块（「关于老大六月我知道什么」）
和用户资料卡重叠 —— 资料卡是**他自己声明**的，`user` 块是 **agent 观察**的。
混在一起 agent 分不清哪句可信。

**字节怎么分**（`user` 那 600 字空出来）：

| 块 | 旧上限 | 新上限 | 理由 |
|---|---|---|---|
| `persona` | 600 | **900** | 最常写，要装下「你怎么说话」的全部细节 |
| `relation` | 600 | **800** | 「约定/梗/雷区」最容易越写越长 |
| `rules` | 600 | **700** | 「我给自己定的规矩」相对稳定 |

**存量怎么办**：`migrate()` 里加了一段 `migrateOutUserCoreBlock()` ——
把 `tier='L3_core' AND block='user'` 的行**复制**进 `tier='archival'`（`source_kind='migrated_core'`），
然后把原行标成 `superseded_by='migrated:v0.11'`（不再当 core 块注入，但内容还在）。

**为什么不直接删**：现在库里那条是「老大六月，爱吃大白饭，讨厌四字成语收尾」——
这是 agent **学到**的东西。删了等于让它重新学一遍，而且用户不会知道丢了什么。
搬进 archival 之后它还能被检索命中、能在记忆抽屉里看见、能被「遗忘」删掉。

**幂等**：判据是「还有没有得搬」（`archival` 里有没有 `migrated_core` + `L3` 里还有没有 `user` 块），
**不是 `schema_version`==7** —— migrate 会被跑多次，用版本号判会在第二次跳过或重搬一次（v0.6.1 踩过同款）。

---

## 四、顺手修的三个静默失败

| 洞 | 以前 | 现在 |
|---|---|---|
| **DM 能加成员** | `POST /api/chats` 建 DM 时限制了「只一个 agent」，但 `POST /api/chats/:id/members` 没有 → 直接打就能把私聊变三人群 | 400 + 「私聊不能加成员」 |
| **能加不存在的 agent** | `addMember` 会往 `chat_members` 塞一个指向空气的 id | 404 |
| **能把群成员删空** | 删空之后 `pickSpeakers` 候选池为空 → **发了消息没人回、零提示** | 400 + 「至少要留一个 agent」 |

---

## 五、还顺手补了一件事：静态段正文现在存下来了

`assemble()` 以前只回 `stats: [{name, tokens}]` —— **有 token 数、没有内容**。
于是「它到底看到了什么」这个问题，debug 面板答不了、验收也断言不了。

现在 `assemble()` 多回一个 `staticText`，`turn.ts` 写进 `session.stats_json.ctxLast.staticText`（截 6000 字）。

> **这不是给测试开的口子。** 排查「人设注入了两次」那种 bug，
> 能看见真静态段是省时间最多的一件事 —— 而这轮的第一版验收就因为拿不到正文，
> 写了一条**恒假**的断言（`JSON.stringify(why).includes('阿七')`，而 `why.segments` 里根本没有正文）。

---

## 六、验收写成什么样：三条教训

### ① 一条恒真的断言（差点混进去）

`accept-user-profile` 里验「persona 只注入一次」，第一版写的是：

```js
(seg.match(/## 人设/g) ?? []).length === 1
```

看着合理 —— 但重复注入的那第二份长这样：`<persona chars_current="92" ...>`，
**完全不含「## 人设」这三个字**。所以变异测试（把过滤去掉）照样 49/49 全绿。

正确写法是验 **`<persona` 这个 XML 标签一次都不该出现**。改完再打变异，红了一项。

> 教训跟 HANDOFF 第 ③ 条一样：**阴性用例决定含金量**。
> 一条永远绿的断言，比没有断言更糟 —— 它让人以为验过了。

### ② 验收要断言「它看到了什么」，不是「记了什么统计」

第一版想用 `why` 验「静态段里是新名字」。但 `why.segments` 只有 token 数。
这跟 HANDOFF 第 ① 条（「库里没有」≠「上下文里没有」）是同一个坑，只是方向反了：
这次是「**记了统计** ≠ **记了内容**」。

### ③ 纯函数仍然是最好的验法

`lib/chatname.ts` 的 `dmTitle()` 抽成纯函数之后，DM 命名的五条规则（无备注 / 有备注 /
备注等于 agent 名 / 备注是空白 / 群聊走 title）**全是三行断言**，
而如果塞在组件里，就只能靠「跑起来看一眼」。

---

## 七、改了哪些文件

| 文件 | 改动 |
|---|---|
| `core/user.ts` | **新增**。资料卡读写 + 字节校验（`Buffer.byteLength`，不是 `s.length`）+ `userName()` |
| `core/context.ts` | `staticSegment` 加「## 和我聊天的人」；`renderCoreBlocks` 过滤 persona；`assemble` 多回 `staticText` |
| `core/memory.ts` | `CoreBlock` 删 `user`；三块上限改 900/800/700 |
| `core/orchestrator.ts` | `USER_NAME` 从常量改成动态 getter（`userName()`）；**`USER_ID` 一个字没动** |
| `core/exporter.ts` / `summarize.ts` / `reflect.ts` | 硬编码「六月」→ `userName()` |
| `core/repo.ts` | `updateChat` 支持头像两列 |
| `core/turn.ts` | 把 `staticText` 写进 `ctxLast` |
| `core/tools.ts` | `memory_rethink` 的 block 枚举去掉 `user` |
| `db/index.ts` | `migrateOutUserCoreBlock()`（幂等搬迁） |
| `api/routes.ts` | `/api/user-profile`（GET/PUT/avatar）；`/api/chats/:id/avatar`；成员增删三个边界；`bootstrap.me` 带 name/avatar/bio |
| `web/lib/user` 相关 | `api.userProfile` / `saveUserProfile` / `uploadUserAvatar` / `uploadChatAvatar` |
| `web/lib/chatname.ts` | **新增**。`dmTitle` / `chatDisplayName` / `dmPartner`（纯函数，验收直接 import） |
| `web/lib/store.ts` / `types.ts` | `me` 类型加 avatar/bio；默认名改「用户」 |
| `web/components/Settings.tsx` | **新增「我」页签**；群编辑面板（改名/头像/成员增删）；agent 头像上传按钮 |
| `web/components/MemoryDrawer.tsx` | 删 `user` 块的标签 |
| `web/components/ChatList.tsx` / `ChatView.tsx` / `MessageBubble.tsx` / `Composer.tsx` | 走 `chatDisplayName`；气泡署名用资料卡名字 |
| `scripts/accept-user-profile.mjs` | **新增 50 项** |
| `scripts/accept-p2a.mjs` / `accept-interactions.mjs` | 跟着改（`user` 块 → `relation`，四块 → 三块） |

---

## 八、没做的

| 事项 | 为什么 |
|---|---|
| 点群成员看档案卡（⑥） | 下一轮 |
| 模型列表存下来 + 下拉（⑦） | 下一轮 |
| 设置项加注释（⑧） | 下一轮（`ProfileTab` 里已经顺手写了，其余页签还没） |
| 手机下钻导航（④⑤⑪） | 第 2 轮 |

by 知理 · 生成于 2026-11-21 00:25
