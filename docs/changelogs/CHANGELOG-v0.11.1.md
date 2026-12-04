# v0.11.1（2026-11-21 凌晨）：工具调用折叠 + PodChat + 一次「测试污染」的清算

> schema 不动（仍 v7）。设计口径补进 `DESIGN.md` §10.4。
> by 知理 · 生成于 2026-11-21 01:00

---

## 一、工具调用折叠（①）

**问题**：agent 调一次 `memory_search`，时间线上就多一条**看起来像它说的话**的气泡：

```
memory_search → 1 条
  1. 千问提议、我照办的一条…
```

用户分不清「这是它说的」还是「它查到的」。而且一条回复调三次工具就刷三条，比回复本身还长。

**现在**：跟 DSH 一样，agent 气泡下面挂一条灰色的 `🔧 调用了 3 次工具 · memory_search、web_search ⌄`，
点开能看见每次的：工具名 / OK 还是失败 / 时间 / 人话摘要（后端 `renderToolBrief` 写的）/
**再多一层折叠**的原始 JSON（截 8000 字符）。

### 归属规则（这是唯一需要想清楚的地方）

`tool_result` 的 `round_token` 是空的（见 `turn.ts` 那段注释：填了会撞
`UNIQUE(chat_id, round_token, sender_id, attempt_idx)` 幂等键），所以不能按 roundToken 对。

实际时序是：agent 消息落库 → 工具结果落库 → 同一 agent 再出最终回复。于是：

> **一个 `tool_result` 的归属 = 它前面最近的那条、sender_id 相同的 agent 消息。**

★ 为什么不按「后面最近的一条」：工具结果先落库、最终回复后落库，按「后面」对的话
**最后一个 tool_result 会找不到归属**（后面没消息了）。

★ **找不到归属也不丢**：收进游离组（`__orphan__`）照样显示。
归属对不上通常意味着那一轮中途断了（用户中断 / 崩溃 reconcile），但**工具确实被调用了、钱确实花了** ——
让审计记录凭空消失比位置怪更糟。

### 验收

`accept-toolcard`（21 项，**全程纯函数**，不开服务不开浏览器）：
`lib/toolcards.ts` 的 `groupToolCalls` / `splitToolResults` / `toToolItem` 直接 import 跑断言。

跟 `accept-timeline` 验 `lib/timeline.ts` 是同一个套路 —— HANDOFF 第 ⑤ 条：
**界面逻辑抽纯函数，别只打 API。**

覆盖：归属正/反例、游离组、3 次工具合成一个卡片、失败标红、并行多工具（一个失败就整条失败）、
脏数据不炸、真实库形态走一遍。

---

## 二、标题改 PodChat（②）

只改**用户看得见的**名字：`<title>`、启动横幅、锁屏 logo、设置页文案。

**协议标识一个都没动**，这不是偷懒：

| 不动的东西 | 改了会怎样 |
|---|---|
| cookie 名 `podchat_lan` | 老用户的 cookie 全失效，得重新登录 |
| 环境变量 `PODCHAT_*` | 所有部署脚本、验收脚本、文档里的命令全失效 |
| localStorage key `podchat.*` | 每个用户的主题/令牌会被当成「第一次打开」 |
| HTTP 头 `x-podchat-token` | 前端与服务端的合约断了 |
| AAD 里的 `podchat-sentinel-v1` | **加密哨兵解不开，等于密钥全废** |
| `package.json` 的 `name` | npm 包名本来就不该有大写 |

> 一句话：**显示名可以自由改，数据契约改一次就是一次不可逆迁移。**

---

## 三、那条「爱吃大白饭」的记忆 —— 我的错，已经清了

六月看见 live 库里有一条 `老大六月，爱吃大白饭，讨厌四字成语收尾`，问我是不是把偏好当成他的。

**是。** 那是 `accept-p2a.mjs` 写的**测试数据**，我图省事直接拿他平时的偏好当语料，
而且那个脚本**直接打 live 的 2333**。

### 根因：6 个验收脚本在写你正在用的库

| 脚本 | 打哪 | 有清理吗 |
|---|---|---|
| `accept-p1.mjs` | `127.0.0.1:2333` | 有，但常被 `process.exit` 提前跳过 |
| `accept-p1b.mjs` | 同上 | 同上 |
| `accept-p2a.mjs` | 同上 | **完全没有** |
| `smoke-p0.mjs` | 同上 | 有 |
| `accept-passphrase.mjs` | 同上 | 改口令/改回，不动数据 |
| `accept-ollama.mjs` | 同上 | 有 |

同族的后果不只是「脏」：每次跑都在 live 库建 agent / 建群 / 写记忆，攒久了就是
HANDOFF 里那条「live 库堆了 176 个测试 agent → handle 槽位占满」。

### 修法：6 个全部改成隔离进程

套用 `accept-interactions` / `accept-user-profile` 那套已经在用的模板：

```
自己在 146xx 起 node dist/server.js（tsx 版）→ DATA_DIR=tmp/<name>-data → 跑完 kill + 删目录
```

端口分配：p1=14661 / p1b=14662 / p2a=14663 / smoke-p0=14664 / ollama=14665 / passphrase=14666。

**顺手修的三个连带问题**：
1. `smoke-p0` 里写的是小写 `base`（原来靠顶层 `const base` 传参），隔离后变量名对不上 → 全改成 `BASE`
2. `accept-p1b` 重复 `import fs/path` → 删掉重复的那两行
3. `accept-passphrase` 读的还是 `path.resolve(..., 'data', 'app.db')`（live 库）→ 改成读 `DATA`

### 清掉的污染

live 库里删了 3 条（软删：`superseded_by='deleted:test-contamination'`）：

- `老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾（第 99999 号测试样本）`
- `我们之间的约定：写东西别用四字成语收尾（第 73612 次验收）`（×2，含迁移过来的那条）

**保留的 7 条都是真从对话里学到的**（「今天吃什么」答煎蛋盖饭、老大反复测试要点破次数这类）。

> ★ 教训写在这里：**验收脚本打 live 库 = 慢性的数据污染**。
> 它不报错、不失败、单看那次跑还是绿的 —— 只是你的库里慢慢多出一堆不是你说的话。

---

## 四、改了哪些文件

| 文件 | 改动 |
|---|---|
| `web/lib/toolcards.ts` | **新增**。`groupToolCalls` / `splitToolResults` / `toToolItem`（纯函数） |
| `web/components/ToolCallCard.tsx` + `.module.css` | **新增**。折叠卡片 + 原始返回再套一层折叠 |
| `web/components/MessageList.tsx` | 渲染时过滤 `tool_result`，挂到对应气泡下；游离组兜底显示 |
| `web/lib/types.ts` | `Message.body.toolResult`；补 `pick` / `pickReason`（v0.10.1 加的字段之前没同步到前端类型） |
| `web/index.html` / `web/App.tsx` / `server/main.ts` / `server/routes.ts` / `Settings.tsx` | `podchat` → `PodChat`（只改显示名） |
| `scripts/accept-toolcard.mjs` | **新增 21 项**（纯函数） |
| `scripts/accept-p1.mjs` / `p1b` / `p2a` / `smoke-p0` / `accept-ollama` / `accept-passphrase` | **全部改成隔离进程 + 独立 DATA_DIR** |
| `scripts/accept-all.mjs` | 30 套 |

---

## 五、还欠着的

| 事项 | 状态 |
|---|---|
| 点群成员看档案卡（⑥） | 下一轮 |
| 模型列表存下来 + 下拉（⑦） | 下一轮 |
| 设置项加注释（⑧，只做了「我」那个页签） | 下一轮 |
| 手机下钻导航（④⑤⑪） | 第 2 轮 |

by 知理 · 生成于 2026-11-21 01:00
