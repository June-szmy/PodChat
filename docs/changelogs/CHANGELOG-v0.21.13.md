# 版本记录 v0.21.13（2026-11-27 凌晨）

> **一句话**：补上 v0.21.12 漏掉的**左栏右键菜单**（六月实测发现），做了一批一行级小活
> （schema 版本闸 / 单套计数对账 / max_tokens / 删 zod / 删死字段），清了 225 行孤儿，
> 又整了 **Markdown 第二轮**（三个真 bug）。
> **零 schema**（还是 v11）。
>
> 施工单：`docs/design/PLAN-20261127-A-小活批与左栏菜单-v2.md`、`PLAN-20261127-B-markdown第二轮-v2.md`
> 评审：`docs/reviews/REVIEW-20261127-施工单AB-第1轮.md`（猫猫 / 千问 / 小克，两轮）
> 人工清单：`docs/reference/MANUAL-CHECK-20261126.md`（39 条，不占自动计数）
>
> by 知理 · 2026-11-27

---

## 0. 这一轮最值钱的三件事

| # | 事 | 为什么值钱 |
|---|---|---|
| 1 | ★★ **「左栏右键不生效」不是 bug，是没做** | 六月实测报的那条；grep 下来全仓 `onContextMenu` 只有气泡那两处，`ChatList` 零命中。**v0.21.12 的施工单 v9 写了左栏菜单，代码只做了气泡那半**，而人工清单把没做的写成了「已实现待测」。同一批还漏了：气泡菜单**没有定位夹**、**没有键盘入口**、**没有长按**、`muted` 是**死字段**（有 DTO、有合并语义、零入口零消费）—— 人工清单 33 条里 **16 条当时不可能通过** |
| 2 | ★ **Markdown 的两个 bug 都是「静默降级」** | `podchat-file:` 被 `defaultUrlTransform` 清成空 href → 裸路径渲染成「看着像链接、点不动的字」；`remark-gfm` 没装 → 表格样式写了却永远是纯文本。**两个都不报错，只是看起来「有点怪」** |
| 3 | ★ **第三个 bug 是写验收时挖出来的** | 链接文字里出现路径会被包成 chip → 嵌套链接非法 → **外层链接整条失效**（`[看 self/a.md 说](url)` 直接把方括号和 URL 漏成正文）。这条没人报过，是写 `accept-markdown` 的阳性/阴性用例时撞出来的 |

---

## 1. 左栏菜单补做（v0.21.12 漏项 + 顺出来三个漏项）

| 层 | 做了什么 |
|---|---|
| 动作表 | `lib/chatActions.ts` 的 `chatActions(chat, {unread})`：**置顶 / 免打扰 / 标为已读 / 归档**（顺序锁死，破坏性的排最后）；`badgeTone()` 判灰点 |
| 菜单壳 | 新 `components/ContextMenu.tsx`：**`createPortal(document.body)`** / **挂载只聚焦一次**（不是内联 ref 每渲染抢焦点）/ **`useLayoutEffect` 量完再夹** / `↑↓/Enter/Esc` / 关闭后焦点归还 |
| 定位 | 新 `lib/menuPos.ts` 的 `clampMenuPos()`：右下翻转、整块留视口内、NaN 回落。★ 不复用 `floatpos.ts`（那是「可拖动浮层」语义，`y>=0` 保标题栏、左露 96，和菜单判据不同） |
| 三个入口 | 桌面右键 / 触摸端**常驻「⋯」**（`(hover:none), (pointer:coarse)`；移动端把图钉收进菜单）/ 键盘 `Shift+F10`（左栏挂**现有 `.item` 按钮**，**不给行容器加 tabIndex**） |
| 气泡补齐 | 同一个 `ContextMenu`；气泡补 `tabIndex=0` + 长按 500ms（移动 >8px 取消；Android 原生 contextmenu 已 `preventDefault` 去重） |
| 服务端 | 新 `POST /api/chats/:id/read`：**先校验 chat 存在**（否则又往 `cursors` 写孤儿），游标 = `maxSeq()`（空会话 0），广播 `chats_changed` |
| `muted` 生效 | 红点变灰、计数不变、`title` 说明。服务端 `unreadByChat` **不动** |

---

## 2. schema「库比程序新」不再静默改版本号

`db/index.ts` 的 `migrate()` 从「无条件回写」改成**四分支**：

| 分支 | 行为 |
|---|---|
| 没有 `schema_version` 行 | 写入当前版本（新库） |
| 值非法（`'abc'` / NULL / 0 / 负数） | **不回写** + WARN；`/api/health` 里 `version: null` |
| 比程序新 | **不回写** + WARN；`schema.ahead = {found, known}` + `warn` |
| 比程序旧 | 回写（普通升级路径） |

状态**现场算**（`db/meta.ts` 的 `migrationStatus()` 每次比对），**不用模块级变量** ——
一个进程会反复开关库（`accept-lineage` 就是），模块变量忘了重置会串到下一个库。

★ 边界：**只保护装了本版本之后的程序**；已经跑着老 dist 的机器照旧会把库改小。

---

## 3. 单套验收计数进对账

- `accept-count.mjs` 加**账本自检**：`details` 条数 = `suites`、名字唯一、每套 `pass === total`、
  `missing` 为空、**清单与账本的 name 集合相等**（改名只改一半 → 生成表静默缺行）。
- 新生成物 **`docs/reference/SUITES.md`**（逐套项数唯一展示页，`--write` 重写，与账本逐套对账）。
- 新增 `--table`（打 stdout，不写文件）；`--write` 的写入面锁死（只允许 `SUITES.md` + 4 个 TARGETS）。
- 历史 changelog **一律不动**（那是当时的历史记录）。

---

## 4. 一行级三条

| 项 | 改法 |
|---|---|
| `max_tokens` 默认 1024 → **65536** | `repo.ts` 默认值；新增 `scripts/bump-max-tokens.mjs`：默认 dry-run、**只抬 `===1024`（或未设）**、审计存**旧 `params_json`**、`--revert` 逐字节还原。★ 实测 live 库 6 个 agent **已经全是 262144**（存量 1024 的说法已过期），所以**没有跑 --apply** |
| 删 `zod` | 零 import + 带 high DoS 公告；`package.json` / `package-lock.json` / `pnpm-lock.yaml` 三处同步删，`npm ls zod` 为空 |
| 删 `ProviderError.retriable` | 7 处赋值、**0 处读**；`shouldAutoRetry` 从不存在（v0.21.5 只做到「看得见 + 手动续」）。删字段 + 在类型文件留注释说明「自动重试要单独设计，到时候再加」 |

---

## 5. Markdown 第二轮（三个真 bug）

| bug | 根因（探针复现） | 修法 |
|---|---|---|
| A | `defaultUrlTransform` 只放行 http/https/mailto/tel/xmpp + 相对地址，**未知 scheme 变空串** → 裸路径/行内代码的 chip 拿到 `href=""` | `lib/md.ts` 的 `mdUrlTransform`：**只对 `key==='href'`** 放行 `podchat-file:`，其余照旧走默认清洗；解不开的编码 → 纯文本 |
| B | `remark-gfm` 没装 → 表格/删除线/任务列表/自动链接全不渲染（表格样式是死代码） | `MD_REMARK_PLUGINS = [remarkGfm]` |
| C | `wrapLine` 只跳「路径紧跟 `](` 的目标」，**没处理链接文字** → 包成 chip 形成嵌套链接，外层整条失效 | `wrapLine` 改成**整行**处理：先算反引号 span，再算**真链接区间**（`[label](target)` / `[label][ref]` / 行首 `[ref]: url`，含目标段，按栈取最外层），**区间优先级高于 span**，区间内原样 |

其他：
- 渲染主体拆成 **`MarkdownCore.tsx`**（无 CSS 依赖、叶子组件依赖注入）→ 验收能 `react-dom/server` **真渲染产品映射**；`Markdown.tsx` 变薄壳。
- 工具卡片 `brief` 走 **`chipsOnly`**（`splitPathSegments` + `<FileChip>`，**不解析 Markdown**）：换行/缩进/`**x**` 原样，`rawBody` 的 JSON 不做 chip。
- `code` 分支的**第二道 chip 转换删掉**（`wrapLine` 已经做了）；顺带修「无语言标识的围栏代码块被当成行内代码」。
- **`expected-fail` 基建不做**：三个 bug 全修 → 零订阅者，动 83 套共用的 `X/Y 通过` 解析契约不值。
  替代是「**先红后绿**」：三个 bug 都用探针在未修代码上先复现过（输出见 §9）。

---

## 6. 清孤儿（六月点头后执行）

停服务 → `clean-orphans --apply`（先 `VACUUM INTO` 备份 66.5MB）→ 重启。

| 表 | 清掉 |
|---|---|
| messages（chat 已不存在） | 104 |
| cursors（chat 已不存在） | 4 |
| reflect_state（chat 已不存在） | 117 |
| **合计** | **225** |

跑完复核：三类孤儿 **0**、`messages_fts` 孤儿 0、`memories` 一行没少、
`PRAGMA integrity_check = ok`；messages 1471 → **1367**（差额 = 104）。

---

## 7. 验收

| 套 | 变化 | 验什么 |
|---|---|---|
| `accept-lineage` | 9 → **19** | schema 闸四分支：ahead / 不回写 / WARN 可见 / 脏值 `version: null` / 两条阴性 |
| `accept-menu` | 32 → **58** | 左栏动作表 / `badgeTone` / `clampMenuPos` 六种边界 / 一份菜单壳两处用 / 左栏无 tabIndex / 键盘入口 |
| `accept-orphans` | 42 → **48** | 「标为已读」的 `maxSeq` + 路由先校验 chat 存在（别转身又造孤儿） |
| `accept-agents-handle` | 15 → **24** | 新建 agent 默认 `max_tokens=65536` + `bump-max-tokens` 五条（dry-run / 只动 1024 / 2048 不碰 / 审计 / --revert 逐字节还原） |
| `accept-counts` | 新 **17** | 账本自检 / name 集合 / SUITES.md 漂移 / `--write` 幂等 / `--table` 只读（全在 tmp 副本里跑） |
| `accept-markdown` | 新 **54** | 真渲染 XSS 14 + 护栏 5 + chip 11 + 链接边界 3 + GFM 6 + 工具卡 4 + 私有 scheme 6 + 静态闸 3 |

---

## 8. 这一轮的四个教训

1. **「清单里有」≠「做过了」** —— 人工清单是照施工单写的，没对代码核。v0.21.12 的 16 条
   就这么替没做的代码背了书。**清单要能证明「照着点会怎样」，不是「施工单说会怎样」。**
2. **静默降级最难查** —— 两个 Markdown bug 都不报错：一个变成「点不动的链接」，一个「表格像纯文本」。
   **真渲染 + 断言 `href` 的实际值**才挖得出来（符号断言永远绿）。
3. **第三个 bug 是写测试写出来的** —— 阳性用例「链接文字里的路径应出 chip」写下去才发现它破坏外层链接。
   ★ 断言不只要「能失败」，还要**正反都写**（同一行的另一个路径照旧出 chip）。
4. **评审给的「零行为拆壳」很值钱**（猫猫）：先拆壳再跑红，红的是 A/B/C；
   顺序反了，红的是 `MODULE_NOT_FOUND` —— 那就等于没验。
5. **中文 Markdown 别用 PowerShell 改** —— 这轮真的踩了一次：`Get-Content -Raw | Set-Content -Encoding utf8`
   把 `PLAN-...-B-...-v1.md` 写成了乱码（GBK 解码 UTF-8 字节再写回），只能整篇重写恢复。
   `docs/HANDOFF` 里那条老教训（「文档里别用 here-string 写中文 markdown」）要扩成：
   **中文文档一律走 `write` 工具整文件写，别用 shell 管道改**。

---

## 9. 红绿证据（先红后绿）

三个 bug 都在**未修**代码上真渲染复现过（`tmp/probe-md*.mjs`，输出摘录）：

```
IN : "[裸路径](podchat-file:self%2Fa.md)"      OUT: <p><a href="">裸路径</a></p>       ← bug A
IN : "| a | b |\n| --- | --- |\n| 1 | 2 |"     OUT: <p>| a | b | …（整块纯文本）          ← bug B
IN : "[看 self/a.md 说](https://example.com)"  OUT: <p>[看 <span ...>self/a.md</span> 说](https://…)</p>  ← bug C
```

修后（同一个探针 + `accept-markdown` 54/54）：

```
OUT: <p><span data-chip="self/a.md">…</span></p>     ← chip 回来了
OUT: <table><thead>…                                  ← 表格渲染了
OUT: <a href="https://example.com">看 self/a.md 说</a>  ← 外层链接正常，里面没有 chip
```

---

## 10. 没做的（明确边界）

| 不做 | 理由 |
|---|---|
| `expected-fail` 测试基建 | 零订阅者；改用「先红后绿」证明断言有牙（§5） |
| 行内三反引号的怪相 | 不是合法 markdown；记 KNOWN-ISSUES，**不写断言**（别给坏行为发合格证） |
| 工具卡 `rawBody` 的 chip | 那是排查用的 JSON，全变 chip 反而没法看 |
| `SUITES.md` 的「这套验什么」列 | `suites.mjs` 的 `name` 已经含覆盖说明，再刮脚本注释是第二份隐式契约 |
| 自动重试（`shouldAutoRetry`） | 新功能，要设计次数/退避/可见性 + 注入式失败测试 |
| 系统通知 / 铃声 | 等桌面客户端 |

by 知理 · 2026-11-27
