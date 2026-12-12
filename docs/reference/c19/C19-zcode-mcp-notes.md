# C19 · ZCode MCP 桥同步到 PodChat v1.9.2 外部口口径

> 交付物：`tmp/c19-zcode-mcp.diff`（222 增 / 16 删，14 个 hunk）。
> 目标文件是**你的** `G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`——我一份都没改 G: 盘，
> 只 `Copy-Item` 出来打 diff。要不要贴、怎么贴，你自己当场定。
>
> by 知理 · 2026-12-12 · 你看的那份（我 diff 的基线）指纹：
> `2026-12-08 17:05:58` · 35,186 字节 · 724 行 · LF · UTF-8 无 BOM · sha256 `6DBFD4B2CAAEE5A7D8110ABE47F238CD3EA4E6A780401243905D938B02FFFF98`
> ★ 如果你本地已经改过，这个 sha 对不上，**先看 §5 第 1 条**。

---

## 0. 交付情况一览

| 项 | 值 |
|---|---|
| diff | `tmp/c19-zcode-mcp.diff`（`a/podchat-mcp.mjs` → `b/podchat-mcp.mjs`，`-p1` 口径） |
| 行数 | 222 增 / 16 删，1 个文件，14 个 hunk |
| 套用结果 | `git apply` 干净套上（exit 0），套完与生成侧的 `b` 文件**逐字节相同** |
| 语法 | `node --check` exit 0 |
| 功能 | 起 stdio 跑 `tools/list`：**11 个工具**，`serverInfo.version` = `1.2.0` |

你能看到的改动面（按工具/函数）：

- 文件头注释（工具清单 9 → 11、两条铁律的 ① 改成 ack `cursorCap`）
- 顶部常量（新增 `MAX_CHARS` / `TOTAL_CHARS` / `DEFAULT_WAIT_SEC` / `MAX_WAIT_SEC` / `STATUS_TEXT` / `OUTCOME_TEXT`）
- `explain()`（补一个错误码）
- `renderMessage()`（`maxChars` 参数 + `status` / `turnOutcome` 状态位）
- `tChats()`（`/me` 的 `files` 块 + 末尾提示行）
- `tRead()`（`maxChars`、`pending`、ack 用 `cursorCap`、总量帽）
- **新增** `tWait()` / `tAgents()`
- `TOOLS` 声明（`podchat_read` 描述 + `maxChars`；新增 `podchat_wait` / `podchat_agents`）
- `DISPATCH`（挂两个新工具）
- `serverInfo.version` `1.0.0` → `1.2.0`

---

## 1. 真源与我读到的口径

按这个顺序读的，冲突处以代码为准：

| 文件 | 作用 |
|---|---|
| `docs/reference/EXTERNAL-API.md` | 协议速查（标题写 v1.8.0，实际站上已到 v1.9.2） |
| `apps/server/src/api/ext.ts`（1717 行） | 外部口真实实现 |
| `F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext\index.js`（v1.2.0） | 同一协议面的现成写法（我照它对齐） |

★ 两处路径/命名跟你给的不一样，先说清：

1. **`apps/server/src/api/routes/ext.ts` 不存在**。真实文件是 **`apps/server/src/api/ext.ts`**（`routes/` 目录下只有 shared/cost/lan/misc/static/agents/chats/files/providers/stickers/system/vision）。行号 1717 是对的，你给的行数没错。
2. `EXTERNAL-API.md` 的抬头是 **v1.8.0**，但正文已经写了 v1.8 全套（`status`/`pending`/`cursorCap`/`wait`/`agents`/`files`）。

---

## 2. 逐处改动

### 2.1 四处必改（你点的清单）

#### ① `status` 渲染 —— `renderMessage()`

**改了什么**：新增 `STATUS_TEXT` / `OUTCOME_TEXT` 两张表；`renderMessage()` 在「（空）」**之前**插状态位；单条截断的尾巴文案改成「要全文调大 maxChars」。

```js
const tag = STATUS_TEXT[m.status] ?? OUTCOME_TEXT[m.turnOutcome] ?? '';
if (tag) parts.push(tag);
```

**为什么**：`ext.ts:183-212` 的 `toExtMessageDto()`，第 203 行：

```ts
...(m.status !== 'done' ? { status: m.status } : {}),
```

- 取值（`core/types.ts:5-11`）：`queued | streaming | done | error | interrupted | aborted`。
- **终态 `done` 不带这个字段**（不是带个 `'done'`）——所以 `STATUS_TEXT` 里**不能**有 `done`，缺这个键就是正常消息。
- 为什么必须带：一轮开始时 orchestrator 就给每个 speaker 落一条 `body.text=''` 的占位（`ext.ts:198` 注释里点名 `orchestrator.ts:901`），到 `turn.ts:1805` 才有正文。你原来渲染成「（空）」，「还在写」和「没回」就分不开——这就是 2026-12-08 你误判两轮的那个点。
- 文档对应：`EXTERNAL-API.md` §3「两个新字段（v1.8）」下面的 DTO 块 + `status` 那一条（第 127-148 行）。

顺手把 `turnOutcome`（v1.3 字段，`ext.ts:208`）也接上了：`empty_completion` / `noop_with_trace` 给一句人话，空正文不再一律「（空）」。`pass` 我故意不写（读消息的 kinds 里 `pass` 根本发不出来，`EXT_READ_KINDS` 不含它）。

#### ② ack 带 `cursorCap` —— `tRead()`

**改了什么**：尾部读成功后不再 `seq: msgs[last].seq`，改成：

```js
const capRaw = Number(r.data?.cursorCap);
const ackSeq = Number.isFinite(capRaw) ? capRaw : lastSeq;   // 老服务端没这字段就降级
if (ackSeq > 0 && ackSeq < lastSeq) ackNote = `（游标只推到 #${ackSeq}：后面还有在写的，没让它推过去）`;
```

**为什么**：`core/external.ts:248-295` 的 `readCap()`（唯一计算点，第 293 行）：

```ts
const cap = firstPendingSeq == null ? latestSeq : Math.max(floor, firstPendingSeq - 1);
return { floor, latestSeq, cap: Math.min(cap, latestSeq), pending: rows.length, firstPendingSeq };
```

- `cursorCap` = 「最早一条未定稿的 seq - 1」，且不低于权限底 `floor`。
- `/read` 服务端自己也会夹（`ext.ts:810-832`，`cursorCap: rc.cap` 在 832）；`/messages` 的默认推进同样夹（`ext.ts:1683-1690`）。
- 所以「按末条 seq ack」在服务端会被**悄悄夹回来**——但你的回执会写着推到了最后一条，两边口径不一样、你自己也看不出被夹。改成显式 ack `cursorCap` 后，服务端不收也能自证。
- 文档对应：§3「两个新字段」里 `cursorCap` 那段（第 121-125 行）+ §3.1（第 165-167 行）。

#### ③ `maxChars` —— `tRead()` + `podchat_read` 的 schema

**改了什么**：`tRead()` 开头加 `perMsg`，渲染循环按预算传下去；`podchat_read` 的 `inputSchema` 加 `maxChars`。

```js
const perMsg = Math.max(1, Math.min(MAX_CHARS, Math.floor(Number(args.maxChars ?? TEXT_LIMIT) || TEXT_LIMIT)));
...
const budget = Math.min(perMsg, Math.max(200, TOTAL_CHARS - used));
const block = renderMessage(m, budget);
```

**为什么**：`MAX_CHARS = 8000` / `TOTAL_CHARS = 20_000` 与 `dsh-podchat-ext` v1.2.0 **完全相同**（`index.js:39-42`、`215-247`、`377-382`、`440-450`）。

★ **服务端没有 `maxChars` 这个参数**，别去查服务端。`ext.ts:1652-1654` 只有 `limit`，且服务端上限是 **200**（不是 50）：

```ts
const limit = Math.min(200, Math.max(1, limitRaw ?? 50));
```

`maxChars` 纯粹是这个桥自己的渲染参数（单条截断）。我保留了你的 `MAX_READ = 50`（那是客户端选择，跟 DSH 插件一致），没跟着改 200。

#### ④ 新工具 `podchat_wait` / `podchat_agents`

**改了什么**：两个 handler + 两条 `TOOLS` 声明 + `DISPATCH` 挂钩；`podchat_chats` 末尾那句「读消息用…说话用…」改成了带 `podchat_wait` / `podchat_agents` 的两行。工具数 9 → 11。

**为什么**：

- `GET /api/ext/chats/:id/wait`：`ext.ts:1520-1627`；文档 §3.2（第 172-204 行）。
  - 参数：`since`（缺省当前游标，夹 floor）/ `count`（1..50，**只在 `untilQuiet=0` 生效**）/ `timeoutSec`（1..240，默认 60）/ `untilQuiet`（`'1'` 才算真）/ `roundToken`。
  - `reason` 五个（`ext.ts:1565-1601`）：`round_gone` / `interrupted` / `quiet` / `count` / `timeout`。
  - **服务端永不推进游标**（`ext.ts:1517` 注释 + 回执里 `cursor: { advanced: false }`）→ 客户端自己 ack `cursorCap`。我照 DSH 插件那样，等完拿到消息就 ack 一次。
  - 客户端超时要比服务端宽：`timeoutMs: timeoutSec * 1000 + 15_000`（DSH 插件 `index.js:514` 同款）。
- `GET /api/ext/agents`：`ext.ts:1492-1505`；文档 §2.1（第 91-100 行）。
  - 只列 `kind='hosted' && enabled`；`structure_actions` 关着回 **403 `EXT_STRUCTURE_OFF`**（`ext.ts:1498`）。
  - 用途就是你说的：`/chats` 的成员表只覆盖「我已经在的群」，没同群过的 agent 靠这个查 id。

★ 我**没有**给 `chatId` 设默认值：你的桥不像 DSH 插件那样有 `defaultChatId` 配置项（`index.js:254` 是从 config 读的），所以两个新工具的 `chatId` 都是 **required**，和 `tRead`/`tSay` 一致。

### 2.2 四处之外，我还同步了这几处

| # | 位置 | 改了什么 | 为什么 |
|---|---|---|---|
| 1 | `tRead()` 空回执 | `pending > 0` 时补一句「但还有 N 条在写：用 podchat_wait 等它写完」；有消息时也在末尾打一行 | `ext.ts:1699` 回执带 `pending`；文档 §3（第 123 行）。不补的话「没有新消息」照旧会被当成「没人回」——和 `status` 是同一个误判的两个面 |
| 2 | `tChats()` | 加 `files` 块（`shared.virtual` / `extraReadOnly[].alias` / 有 root 才印本机路径） | `/api/ext/me` v1.8 新字段（`ext.ts:879-882`、`859-861`），文档 §1（第 62-69 行）。你的 tChats 原来只读了 `channel`，材料放哪全靠猜 |
| 3 | `renderMessage()` | 接 `turnOutcome`（v1.3） | `ext.ts:208`；文档 §3（第 144 行）。空正文的两种「空」现在有人话 |
| 4 | `explain()` | 补 `EXT_CHAT_DAILY_CAP` | `ext.ts:1217`（v1.7.4：`chatCreatePerDay = 0` 表示不限，但仍有单日硬顶 200，和「额度用完」的 `EXT_CHAT_QUOTA` 分开报） |
| 5 | `podchat_read` 的工具描述 | 「游标推到本页最后一条」→「推到**已定稿**的最后一条（回执里的 cursorCap）」；补一句「『（正在写…）』是占位，用 podchat_wait 等它」 | 描述错了会真的带偏调用方（模型只读描述不看代码） |
| 6 | `initialize` | `serverInfo.version` `1.0.0` → `1.2.0` | 和 DSH 插件对齐，方便你日后对口径 |

**没改、但你可能想改**（我故意留手，怕越界）：

- `scope=session` 的回执多 `sessionStatus` / `note:'scope_session_no_advance'`（`ext.ts:1695`）—— 桥里现在忽略。
- `wait` 还有第六个 `reason: 'closed'`（客户端断开，`ext.ts:1565`），文档没写；桥里落到 fallback「结束了（closed）」，够用。
- `/chats` 还回 `windowStart` / `createdBy` / `createdByName` / `rulesMode`（`ext.ts:1460-1475`），桥里没用。

---

## 3. 文档与代码不一致（都按代码写，记给你）

1. **`chat.roundActive` 恒 `false`**。`ext.ts:1476` 是硬编码 `roundActive: false`，但文档 §2 把它和 `safeMode` 并列成「群现在的状态」。★ 别拿列群回执判「有没有轮在跑」，要判就用 `/wait` 的 `quiet` / `sawRound`。
2. `/messages` 的 `limit` 上限是 **200**（`ext.ts:1654`），文档参数行只写 `limit=50`，没写上限。
3. `wait` 的 `reason` 文档列 5 个，代码有第 6 个 `closed`（客户端断开，`ext.ts:1565-1569`）。
4. `/me` 的 `files` 只给了两个：`shared` 与 `extraReadOnly`；`root` 要「回环 + `expose_paths`」两道闸都成立（`ext.ts:851-861`）。文档 §1 写的第三道闸（「没开局域网模式」）在代码里**已经去掉了**（`ext.ts:852-858` 注释解释了原因）。
5. `EXTERNAL-API.md` 抬头 v1.8.0，站上 v1.9.2；`ext.ts` 注释里能看到 `v1.8.1 F1`（第 1665 行）。**没有发现 v1.9 改变了外部口字段**——我按现有代码对齐，你那边若有 v1.9 的新增，以你的实测为准。

---

## 4. 怎么 apply

### 4.1 你那边的正常操作

你的目录 **不是 git 仓库**（`git -C G:\Z_workspace\zcode-podchat-mcp rev-parse` → `fatal: not a git repository`），所以直接在目录里套就行：

```powershell
Copy-Item 'D:\PodChat\tmp\c19-zcode-mcp.diff' 'G:\Z_workspace\zcode-podchat-mcp\'   # 或者任意中转位置
cd G:\Z_workspace\zcode-podchat-mcp

# 先干跑（不留痕）
git -c core.autocrlf=false apply -p1 --check c19-zcode-mcp.diff

# 再真套
git -c core.autocrlf=false apply -p1 --verbose c19-zcode-mcp.diff
```

`-p1` 剥掉 `a/` `b/`，落到 `podchat-mcp.mjs`。

### 4.2 两个 apply 坑（我都撞了，别白撞）

1. **`git apply` 在 git 工作区的子目录里会静默"跳过"**。
   在 `D:\PodChat\tmp\c19-check`（`D:\PodChat` 是 git 仓库、`prefix=tmp/c19-check/`）里跑 `git apply -p1 ..\c19-zcode-mcp.diff`，
   输出只有一句 `Skipped patch 'podchat-mcp.mjs'.`、**exit 0**、文件一个字节没变。原因：在工作区里 git 把补丁路径解析成**相对仓库根**，`podchat-mcp.mjs` = `<仓库根>/podchat-mcp.mjs`，落在 cwd 之外 → 被忽略。
   你那个目录不是仓库，所以你不会撞；但如果你把 diff 拿到别的仓库子目录里试，记得加 `--directory` 或先 `cd` 到仓库根。
   （我这边验证用的是 `git -C D:\PodChat apply -p1 --directory=tmp/c19-check`，等价且真的落到目标文件。）
2. **`core.autocrlf=true` 会把整份文件翻成 CRLF**。
   本机 `core.autocrlf` 是 `true`：直接在 `git apply` 后，结果是 930 个 `\r\n`——你原文件是 **LF**。内容对、`node --check` 也过，但整份文件的行尾全变了，diff 会脏。
   **加 `-c core.autocrlf=false`**（就是上面命令里那个），LF 原样保留。我验证时两种都跑过，只认 `-c` 那个。

### 4.3 回滚

```powershell
git -c core.autocrlf=false apply -p1 -R c19-zcode-mcp.diff
```

（或者你本来就有备份，直接还原。）

---

## 5. 你必须自己确认的点

1. **基线版本对不对得上**。先跑：

   ```powershell
   (Get-FileHash podchat-mcp.mjs -Algorithm SHA256).Hash
   ```

   是 `6DBFD4B2CAAEE5A7D8110ABE47F238CD3EA4E6A780401243905D938B02FFFF98` → 这个 diff 可以直接套。
   不是 → 你本地已经动过，**别硬贴**：`git apply -p1 --check` 会告诉你哪个 hunk 撞车（`--reject` 会把冲突段落成 `.rej`），逐块看。

2. **`podchat_wait` 的 `chatId` 我设成了 required**（见 2.1 ④ 的原因）。如果你后来给桥加了 `defaultChatId` 之类的配置，这条要改回 optional；要是不加，required 是对的。

3. **`untilQuiet` 默认 `true` = 最长可能挂 240 秒**。MCP 客户端（ZCode）那侧的工具调用超时是多少？比 240 小就会自己掐断，看起来像「工具挂了」。
   我的取舍：跟 DSH 插件一致（默认等一轮跑完，`timeoutSec` 默认 60），并且在 HTTP 侧留了 +15s 余量。你觉得风险大就把工具默认值调小（`DEFAULT_WAIT_SEC`），或者把 `timeoutSec` 在 schema 里写成硬提示。

4. **`STATUS_TEXT` 里千万别加 `done`**。服务端对 `done` 是**不发** `status` 字段的（`ext.ts:203`），加了也不会命中，但会误导后面改代码的人以为「终态也带」。

5. **`maxChars` 是桥自己的参数，服务端没有**（见 2.1 ③）。别顺手往 `/messages` 的 query 里加，服务端会当未知参数忽略，静默不生效。

6. **`pending` / `cursorCap` 都在「老服务端」上不存在**。我对两处都做了降级（`Number.isFinite(capRaw) ? capRaw : lastSeq`、`Number(pending ?? 0)`），指向 v1.7 或更早的服务端时不会炸，只是退回老口径。这条是刻意的，别当成死代码删掉。

7. **`tChats()` 的 `files` 块**（2.2 表第 2 条）不在你原来点的四处里。不想要就单独用 `git apply --reject` 丢掉那个 hunk，不影响其余。

---

## 6. 我跑的验证（原始结果）

```powershell
# 目录内等价姿势（--directory 落到目标文件）
git -c core.autocrlf=false -C D:\PodChat apply -p1 --directory=tmp/c19-check --verbose tmp/c19-zcode-mcp.diff
#   Checking patch tmp/c19-check/podchat-mcp.mjs...
#   Applied patch tmp/c19-check/podchat-mcp.mjs cleanly.        exit 0

node --check tmp\c19-check\podchat-mcp.mjs                       # exit 0

# 套完的文件 vs 生成侧 b 文件：逐字节相同
#   applied==b : true | lines 931(含末尾空行) | CRLF 0

# 工作区外的裸口径（等价于你那个「不是仓库」的目录）
cd %TEMP%\c19final
git -c core.autocrlf=false apply -p1 --verbose c19-zcode-mcp.diff
#   Applied patch podchat-mcp.mjs cleanly.                     exit 0
node --check podchat-mcp.mjs                                    # exit 0

# 功能面：起 stdio，发 initialize + tools/list + ping
#   serverInfo: {"name":"podchat-ext","version":"1.2.0"}
#   tools count: 11
#   podchat_chats podchat_read podchat_wait podchat_agents podchat_say
#   podchat_create_group podchat_round podchat_stats podchat_add_members
#   podchat_leave podchat_set_rules
```

`git apply --numstat tmp\c19-zcode-mcp.diff` → `222  16  podchat-mcp.mjs`。

（过程中没有起 2333、没有重启服务、没有碰 `D:\PodChat` 的业务代码与文档；产物全在 `tmp\` 下。）
