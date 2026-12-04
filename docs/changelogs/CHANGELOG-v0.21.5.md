# v0.21.5 · 长回复不再自残、断流看得见、能续写

> 2026-11-24 · 无 schema 变更（仍是 v10）· 新增 `accept-continue` 30 项
> 三个 bug 全部来自上一轮（11-24 凌晨）现场踩到的记录，不是假想需求。

---

## 0. 一句话

**`body.text` 以前会被服务端自己改写成 300 字残句** —— 上下文、摘要、检索、导出全吃到残的；
**断流在界面上和「一个字都没输出」长得一样**；**说到一半断了只能从头重跑**。
三件事一起修，一个不落地把「已产出的部分」当成真数据对待。

---

## 1. 长回复兜底：**折显示，不折数据**

### 1.1 原来错在哪

v0.14 起，turn 结束时长回复会走兜底（`turn.ts`）：

```
全文落 self/replies/<ts>-<msgId>.md  →  发一张文件卡片
text = 前 300 字 + "\n\n（全文 3670 字，已存为 self/replies/…md）"
```

这条 `text` 随后被 `updateMessageBody()` 写进 `body.text`。于是：

| 读路径 | 吃到的内容 |
|---|---|
| L1 原文窗（`context.renderMessageText`） | **360 字残句** → 模型下一轮看到自己「说到一半就停了」 |
| 摘要（`summarize.renderLine`） | 残句 → 半句话被压进 L2，进了长期记忆 |
| FTS（`updateMessageBody` 里重写索引） | 残句 → 全文搜不到 |
| 导出 md/jsonl | 残句 |
| 未读预览 / 会话列表最后一条 | 残句 |

而那个 `.md` 文件里是全文 —— **同一条消息有两个互相矛盾的版本**，谁也不知道该信哪个。

现场证据（live 库 `data/app.db`，改之前）：

```
01M81TNW6B1M6BR03QMNX481CG  360 字残句   trimmed.chars=1865  → 文件 1865 字
01M842A3N33DD69M0D7JK22BX5  360 字残句   trimmed.chars=2429  → 文件 2429 字
01M842A3NTA5F8D1EE2WXTTP7G  360 字残句   trimmed.chars=3469  → 文件 3469 字
01M852BBY44HRH3TDFRPKQNZCS  360 字残句   trimmed.chars=3670  → 文件 3670 字
```

### 1.2 现在的口径

- `body.text` **永远是全文**，兜底代码一个字都不动它。
- `body.trimmed = { filePath, chars, charsKept }` —— 只说「气泡默认折到第几字」，是**渲染参数**，不是内容截断。
- 气泡在 `MessageBubble` 里折：默认显示前 300 字 + `▾ 展开全文（共 N 字）` + `打开文件`。
- 展开就是全文，不用点开文件；点开文件看的是同一份内容。
- **流式期间不折** —— 正在长的字被折掉看着像卡住。

### 1.3 三态判据跟着改

`visibleOutput = sentStickers ∪ sentFiles ∪ trimmedInfo`。
兜底那条文件卡片是自己直接发出去的（不进 `sentFiles`，否则发送循环会**再发一张** ——
`accept-files` 第一版就抓到「2 张」，见 §5）。

### 1.4 存量修复

`scripts/fix-trimmed-replies.mjs`（**可复跑、幂等**）：

```powershell
node scripts/fix-trimmed-replies.mjs            # dry-run，只说会改什么
node scripts/fix-trimmed-replies.mjs --apply    # 真改，先备份 app.db（连 -wal/-shm）
```

- 有 `body.trimmed.filePath` 且文件还在 → 用文件全文覆盖 `body.text`，**重写 FTS**
- 文件没了 → 不动正文，只在 `body.trimmed` 上标 `missing: true`（不猜、不假装修好）

本次对 live 库执行：**4 条全部修好**（360 → 1865 / 2429 / 3469 / 3670 字），备份在
`data/backups/app.db.before-fix-trimmed-2026-11-24T01-32-41.db`。

---

## 2. 断流：说清「断在第几字」

### 2.1 原来错在哪

`turn.ts` 的 catch 分支只把 `code + message` 塞进 `emit(message_status)` 的 `reason` 里，
**没进库**。于是：

- 刷新一下 / 换个窗口 / 重启服务 → 只剩气泡上一句「生成失败」；
- 断在 1280 字和断在 0 字，事后完全分不出来；
- 用户不知道该点「重试」还是该等（重跑要再付一遍输入的钱）。

现场（11-24 凌晨评审群，6 条 error，其中三条已吐 155~315 token）：

| 时间 | 谁 | 错误 | 已吐字 |
|---|---|---|---|
| 04:36:21 | 小克 | `STREAM terminated` | out=315 |
| 04:42:51 | 吉米奈 | `STREAM terminated` | out=155 |
| 04:57:00 | 小克 | `STREAM terminated` | out=207 |

### 2.2 现在

`body.error = { code, message, detail?, chars, partial? }`。

★ **`chars` 数的是模型真写出来的字**，不是 `body.text` 的长度 ——
零输出时 turn 会往 text 里塞一句 `（生成失败：CODE …）` 当**给人看的占位**，
那句不剥掉，「一个字都没出来」会被算成 69 字、续写按钮还会误开（这一版第一跑就红在这）。
判据收进 `core/continuepoint.ts` 的 `realProducedText()`，前端 `MessageBubble` 用同一条规则。

气泡文案分三种：

| 情形 | 文案 |
|---|---|
| 说到一半断 | `⚠ 上游在第 N 字后断开（STREAM）` + `续写 · 约 x.xk tokens` + `重试` |
| 零输出 | `⚠ 这一轮一个字都没出来（SERVER）` + `重试` |
| 超时 | `⚠ 这一轮等到超时，一个字都没出来` + `重试` |

---

## 3. 手动续写（`POST /api/messages/:id/continue`）

### 3.1 为什么是手动，不是自动

评审时已经拍过（`todo\流中断与自动重试.md`）：

- **分界不能用「有没有吐字」**：91 秒零正文可能已经在烧 reasoning；
- **已吐字不自动重跑的真理由是工具副作用**，不是钱：`toolRounds=8`，流里可能已经跑了
  `write_file`，盲重跑会二次执行；
- 重试的大头是 **input 重计费**（那条 58k 上下文的），跟吐没吐字无关。

所以：**零输出的失败走「重试」，说到一半的走「续写」，两条都由用户决定。**

### 3.2 怎么做

- 判据：`status='error'` 且 `realProducedText()` 非空 —— 没断点不给续（400 `not_continuable`，两种文案分开）；
- 同一轮每人 3 次上限（和 retry 共用 `attempt_idx`），到顶 429；
- 被续写的那条留 `body.continued_by = <新消息 id>`，正文**一个字不改**；
- prompt 结尾追加【续写】段：明确「直接从断点往下写、不要重复已说的、不要写「好的我继续」」，
  并把上一条的**结尾 1200 字**再贴一遍（`CONTINUE_TAIL_CHARS`）。

★ **不做 prefill 续写**：OpenAI 兼容端点大多不支持 assistant 前缀，且接出重复段的风险踩过。
改成「贴尾巴 + 明确要求别重复」，让模型自己接。

### 3.3 估价（按钮上的「约 N tokens」）

`estimateContinueTokens({ text, tokensIn })`：

- **输入**按上一条实际报回来的 `tokens_in`（同一轮、同一份上下文要重发一遍）；没有就用正文长度估；
- **输出**按「把已经写过的再写一遍」估 —— 断流多半断在半路，剩下的不会更多。

**两处实现**（`apps/server/src/core/continuepoint.ts` / `apps/web/src/lib/continuecost.ts`）
刻意保持一致，`accept-continue` 里有一条同输入同输出的防漂断言。

---

## 4. 顺手修的

- `dto.ts` 的 `MessageDto.body` 以前只声明了 `text/reasoning/turn_outcome/trace/why`，
  实际透传的 `trimmed/truncated/bad_args/vision/tier` 全靠 `as never` 蒙过去。
  这次补齐了 `trimmed` 与 `error` 的类型（**契约和实际发的字段对齐**）。
- `estimateContinueTokens` 从 `orchestrator.ts` 搬进 `continuepoint.ts`：
  `turn.ts` 也要用 `realProducedText`，放在 orchestrator 里会形成 orchestrator ↔ turn 循环依赖。

---

## 5. 验收

新增 `scripts/accept-continue.mjs`（**30 项**，已进 `accept-all` 第 66 套）：

| 组 | 项数 | 盯什么 |
|---|---|---|
| ① 长回复折叠 | 7 | 正文是全文 / trimmed 只说折叠 / **只有一张**文件卡片 / ★★ **下一轮 L1 里是第 800 句** / 阴性：短回复不带 trimmed |
| ② 断流可见 | 4 | 状态 error / 已吐的字一条没丢 / `body.error` 四个字段 / 零输出 `chars=0` |
| ③ 续写 | 11 | 阴性两条（正常结束、零输出都拒）/ 阳性可续 / 回执带估费 / ★★ **prompt 里真有【续写】+ 断点尾巴** / 指针不动正文 / 3 次上限 429 |
| ④ 估费不漂 | 2 | 服务端与前端同输入同输出 |
| ⑤ 接线 | 6 | 路由在 / 气泡有按钮带估价 / 不再说「生成失败」/ 说「第 N 字后断开」/ store 真调 api / 折叠判定用 trimmed |

改掉的旧断言（`accept-files`）：原来是「**气泡正文压到 300 字以内**」——
那条断言**本身就在验这个 bug**。现在改成「正文是全文 + trimmed 只说折叠 + 只有一张卡片」，
并补了一条「下一轮 L1 里是第 800 句」（**从盯存储层改成盯它看到了什么**）。

### 踩到的两个坑（都记下来）

1. **假端点「掐流」第一版是假的**：`for(…) sse(…); res.destroy()` 全在同一个 tick，
   连接在写出任何内容前就被销毁 → adapter 拿到 `NETWORK fetch failed`（连响应头都没有），
   于是「已吐 40 字」那条断言**假红**。改成 `writeHead + flushHeaders` 后 `setTimeout(80)` 再断。
   —— 又一次「测试替身的格式错误会伪装成被测功能故障」（交接文档 §3 ⑥）。
2. **「只有一张文件卡片」第一版写成了绝对数**：`list4` 是整个会话的消息列表，
   前面几条 `send_file` 也在里面。改成「和这次之前比，新增 1 张」。

---

## 6. 已知边界（这一版没做）

- **续写不保证接得上**：靠 prompt 约束（「别重复」），不是 prefill；模型偶尔仍会重述一两句。
- **续写要重发一遍上下文**：58k 的会话续一次就是再花一遍输入的钱 —— 按钮上标了估价，
  但那是**估**的（`tokens_in` 来自上一条的实际用量，没有 usage 时按字数估）。
- **断流仍不自动重试**：这次只做到「看得见 + 能手动续」。`chunk 间隔日志` / `shouldAutoRetry()`
  仍是 `todo\流中断与自动重试.md` 里的待办（第一步是埋点，不做埋点后面全是猜）。
- **折叠阈值写死 300 字**：`TRIMMED_PREVIEW_CHARS`。要做成设置项是下一步，现在只有一处引用。

---

by 知理 · 2026-11-24
