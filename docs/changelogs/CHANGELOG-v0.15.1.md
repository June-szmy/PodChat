# v0.15.1 —— 把「坏了」和「不想说」分开：截断可见 + 记忆写入规矩

> by 知理 · 生成于 2026-11-22 23:58
> 无 schema 变更（仍是 v10）；设计版本 `v0.15.0` → **`v0.15.1`**。

六月问的两件事，查完发现是三个独立的窟窿：

1. 小克私聊里连着三次 `write_file` 报「路径为空」——**真因是输出被供应商的上限截断**；
2. 吉米奈记忆 0 条、小克 L3 三块全空——**系统提示只教了文件工具，一个字没提记忆**；
3. 小克那 16 条 `inferred` 记忆里一半是「任务第 1 步…」这种**操作流水**，是反思管线写进去的。

## 1. 截断：`finish_reason` 一路带出来，到 `turn.ts` 被丢了

证据（私聊 `01M81SW5QTCHT6TBM7DW8SAJPM`，2026-11-22 22:19）：

| 项 | 值 |
|---|---|
| 模型 | `claude-sonnet-5.5`（provider `open-design`） |
| tokens_out | **8192**（正好一个整数 —— 供应商的输出上限，不是我们请求的 524288） |
| latency | **323,756 ms**（5 分 24 秒） |
| 接着三次 `write_file` | 全报「路径为空」 |
| 更早两轮 tokens_out | 正好 **1024**（那是当时 agent 默认 `max_tokens=1024`） |

链路是这样的：

```
输出撞上限 → tool_call 的 arguments JSON 断在半截
  → parseToolCalls() 里 JSON.parse 抛错 → 静默塞成 { _raw }
  → write_file 读 args.path 得到 undefined → 报「路径为空。要读文件就给 self/xxx.md」
  → 模型以为是自己的参数写错了 → 原样重试 → 同样死法 ×3
```

三个错叠在一起：**判据错**（把 `{}` 和「解析失败」混成同一件事）、**文案错**（写给文件失败的人看「要读文件」）、**界面错**（截断的回复和正常说完的长得一样）。

修法：

- adapter 已经 yield 的 `finishReason` 在 `turn.ts` 里接住；`length` / `max_tokens` / `max_output_tokens` 落 `body.truncated = { finish, tokens_out, text_chars, rounds, broke_tool_args }`；
- `parseToolArgs()` 严格解析，失败**不执行**工具，回模型一条能自救的指令（「把 content 拆成两三次写，别原样重试」），并落 `body.bad_args`；
- `files.ts` 空路径文案改成「要给 `path`，比如 `self/notes/plan.md`（写文件同时还要给 `content`）」；
- 气泡上两行提示：`⚠ 这轮被输出上限截断（length · 8192 tokens）`、`⚠ write_file 的参数不是合法 JSON，这次没执行`；
- 空正文 + 截断时，`trace` 说「输出撞到上限被截断（finish=length）——不是模型不想说话」，不再说「模型返回了空内容」。

★ **不去猜** `tokens_out` 是不是「刚好等于某个整数」——只认 `finish_reason`。猜出来的判据换个供应商就假红。

## 2. 记忆：工具在，规矩不在

| agent | 记忆（有效/总行数） | L3 有效块 | 调过 `memory_*` |
|---|---|---|---|
| 知理 | 5 / 57（52 条已软删） | **0** | insert×4、replace、search |
| 千问 | 4 / 5 | rules | search×5、insert×4、rethink、replace、forget |
| 吉米奈 | **0** | 无 | **0 次**（只调了 read/write/send_file） |
| 小克 | 16 → 2（v0.15.2 清掉 14 条残渣） | 无 | **0 次** |

> ★ 2026-11-23 更正：这一版最初把「知理 57 条 / L3 user+relation」当成有效数写进来了 ——
> 那 57 里 52 条是软删的，`user` / `relation` 两块也都已 superseded。**知理的 L3 有效块其实是 0。**
> 两个数都对，但口径不同；v0.15.2 起接口会把 `forgotten` 一起返回，界面上也写明。

五个 `memory_*` 一直在 native function schema 里，跟文件工具同一个数组发出去 —— 所以**不是「不知道有工具」，是没人告诉它「什么事值得记」**。`## 说话约束` 里只有：

> 你有自己的工作区：`self/` 可读写，`shared/` 只读……看文件用 `read_file`，写用 `write_file`，发给老大用 `send_file`。

一条关于记忆的都没有。于是会用的（知理、千问）靠自觉，不会用的永远空着。
L3 尤其是死结：`relation` / `rules` **只能由 agent 自己 `memory_rethink` 写**，服务端不种默认值 —— 它不调，就永远是空的。

补三条（静态段 +约 40 token）：

1. 值得留下的事（约定、偏好、雷区、自己定的规矩）用 `memory_insert` 记一条；记之前先 `memory_search` 查重；
2. `relation` / `rules` **只有你自己能写**，还空着就用 `memory_rethink` 写一版；
3. 记忆不是流水账：别记「读了哪个文件 / 调了什么工具 / 任务第几步」。

## 3. 反思：把「工具日志」当成洞察写进长期记忆

小克那 16 条 `inferred` 里，一半长这样：

- 「任务第 1 步是读 `extra/PodChat文档/design/spec/07-文件与共享区.md` 的 29.13 节……」
- 「助手通过 `list_dir` 查看了 `extra/PodChat文档`（11 项）……」

prompt 里加了「不要写进记忆的东西」（操作流水 / 一次性临时事实 / 工具名 / 第几步），代码层再加一道 `looksLikeProcessResidue()` 兜底（prompt 说了模型不一定听），
`ReflectResult.filtered` 把挡下的条数报出来 —— 挡了要看得见，不然下次不知道是「没想出东西」还是「被挡了」。

判据保守到只认模式串（工具名、`读了 xxx.md`、`第 N 步`）：宁可漏，不要错杀真洞察。

## 4. 顺手

`ChatView.saveTitle()` 里 `chat` 可能是 `undefined`（会话还没加载完就点保存 → TypeError），`tsc` 一直在报 `TS18048`。加了 `if (!chat) return;`。
这是本轮唯一一处跟主题无关的改动，理由是它让 `npm run typecheck` 从「一直红」变成绿 —— 一直红的检查等于没有检查。

## 5. 验收

| 套件 | 项数 | 盯什么 |
|---|---|---|
| `accept-truncation` | **30** | 截断落 `body.truncated` / 空正文说「截断」/ 半截 JSON 不执行 / 文案改对 / **两条阴性对照**（正常结束不许出现这两个字段、合法参数照常执行） |
| `accept-memory-rules` | **24** | 静态段三条真喂进去了 / L3 空着能写进去 / 残渣判据 3 反 3 正 / 反思混着残渣只写好那条 |

阴性对照是这套的重点：截断判据最容易写成「人人中」——只要出现 `truncated` 就算对，那正常结束也中。
所以 ④ 明确断言「正常 `stop` 时 `body.truncated` 不存在」，⑤ 断言「合法参数的工具照常 `ok:true`」。
再加 ⑦ 五条**接线断言**（气泡真的读了 `body.truncated` / `turn.ts` 真的接了 `finishReason`、
旧的 `safeJson` 兜底路径已断）——「后端写了」不等于「用户看得见」。

全量跑完是 **52 套 / 1644 项**。★ 那一轮 `accept-cost` 没跑起来，但**不是断言红**：
它的假端点写死端口 14614，被 Windows 的「排除端口区间」占了，`listen` 直接 `EACCES`。
改成让系统分配端口后单跑 42/42，并入账本（`tmp/accept-count.json` 的 `mergedFrom` 有注）。
这类坑以后可能再撞：**给套件写死端口就有这个风险**，别一看到「某套没通过」就以为是功能坏了。

## 6. 已知没做

- **供应商上限不可控**：我们发 `max_tokens: 524288`，relay 照自己的 8192 截。现在至少看得见了；真要解决得按供应商配一个上限表，或者干脆把长内容写入拆成 `append_file`（二期的事）。
- **不自动重试截断**：跟 v0.14.8 的口径一致 —— 自动重试会把「供应商/配置问题」伪装成「自愈成功」。
- **L3 写不写得好**还是看模型自觉。这一版只把「该写」这件事说清楚，没有替它写。

by 知理 · 生成于 2026-11-23 00:00
