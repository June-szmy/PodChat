# 真模型全链路验收报告（2026-11-26）

> 六月要求「这轮先做真模型全链路」，指定用 **glm-5.3-flash** 当主力测试模型。
> 结论先说：**10 项全通，但没有一项是「协议问题」——全部是「真模型会怎么用它」的观察。**
> by 知理 · 生成于 2026-11-26 16:05

---

## 0. 怎么跑的（可复现）

**没有碰 live 库。** 起了一个隔离实例：

```powershell
$env:DATA_DIR = (Resolve-Path tmp\real-chain-data).Path   # live 库的副本
$env:PODCHAT_KEY_IN_DATA = '1'                            # 让它去 data\.keys\ 找 master.key
$env:PORT = '2341'
node dist/server.js
```

- `app.db` 从 `data/app.db` 整份拷过去（60 MB），`master.key` 也拷了一份 → provider key 能解开，真调上游。
- 全程只写 `tmp/real-chain-data/`，live 库（2333）**一条新消息都没多**。
- 测试脚本：`tmp/real-00` ~ `real-09`（共 10 个，都能复跑）。

### 花了多少

| | |
|---|---|
| 总调用 | **102 次** |
| 输入 | 1,861,093 tokens |
| 输出 | 127,639 tokens |
| **glm-5.3-flash 单独** | **52 次 / 245,462 in / 12,045 out** |

其余 50 次是「多 agent 群聊」那几项顺带打的其他模型（gemini/qwen/gpt/claude）。
单价表是空的（`priced=false`），所以账本里显示 ¥0 —— **这不代表没花钱**，是价目表没填。

---

## 1. 十项结果

| # | 验什么 | 结果 |
|---|---|---|
| ① | 基本对话 | ✅ 8.4s，正文通顺，usage 记全（3776 in / 52 out） |
| ② | 工具调用（write_file + read_file） | ✅ 两轮工具跑通，文件真写盘、真读回，hash 对得上 |
| ③ | 多 agent 群聊 cap=1（对照组） | ✅ 3 人各一句就散，和旧行为完全一致 |
| ④ | 多 agent 群聊 cap=2（本轮新功能） | ✅ **跑满 6 句，每人正好 2 句**，没失控 |
| ⑤ | 记忆管线（memory_insert → 下一轮召回） | ✅ 记住了，隔一轮问「端口多少」答 **2333**，`why.memories` 命中 1 条 |
| ⑥ | 长回复 → 写文件 → send_file | ✅ 3922 字节落盘，模型先说了摘要再发文件 |
| ⑦ | 时间感知 | ✅ 答「2026 年 11 月 26 号，周四，下午 15:45」，和真实时间**分毫不差** |
| ⑧ | 表情工具（空库 → 有库） | ✅ 空库时它如实说「发不出来」；塞一张后真发出去了，`uses` +1 |
| ⑨ | 失败可见性 | ✅ base_url 指死地址 → 4.1s 报 `NETWORK 连不上 provider`，`body.error.chars=0` |
| ⑩ | 长会话上下文（6 条事实 + 3 段长对话后考它） | ✅ **六条全对**，`search:172` `summary:175` `verbatim:126` |

---

## 2. ★ 七个「只有真模型才会暴露」的观察

### 2.1 「一人一句」在真模型下不需要救

我之前担心小群第 3 波散场会让人觉得「坏了」。真模型下：
**三人各说一句，然后自己就停了** —— 它们没抱怨「轮到我就没了」。
`cap=1` 的天花板在真模型下**不构成体验问题**，`max_speaks_per_agent` 是「想要更多」的锦上添花，不是修 bug。

### 2.2 cap=2 在真模型下**没有变成复读机**

最担心的是「同一个人被抽回来会说重复的话」。实测**没有**：
- 千问第二轮主动说「这话头是第二遍原样端上来了，我数着呢，这轮不重炒」
- 小克补的是**新角度**（「有没有人在盯」而不是「事情重不重要」）

→ 分桶抽签 + 模型自己的能力够用。**不需要额外的「别重复」闸**。

### 2.3 真模型会**主动承认自己没调工具**（这是意外收获）

第 ⑩ 项追问它「刚才调了几次工具」时它答：

> 「照实说，就两次……另外坦白一句：第一次回复你时我其实没调工具就答了——那部分内容是从之前的上下文里来的。」

这是**对的行为**。说明「先 grep 再读片段」那套提示词 + 工具的 `brief` 回执够它自省。

### 2.4 ★ 空表情库时它会解释「为什么发不出来」，而不是硬发

以前（mock 下）`send_sticker` 在空库时被注入是个 bug（FIX-LIST #8 修过）。
真模型下现在的行为是：调工具 → 收到「你还没有任何表情」→ **如实告诉用户「表情库是空的，这锅我不背」**。
修复生效了，而且它的处理方式比预期好。

### 2.5 长回复它**自己选择写文件而不是硬塞进气泡**

1200 字的要求，它 `write_file` + `send_file`，正文只留一句摘要（「写好啦，文件发你了~」）。
这正是 v0.21.5 设计的行为（长回复折叠成文件卡片），**但它是自己选的，不是我 prompt 逼的**。

### 2.6 摘要真的在跑，而且质量能用

`session.summary` 里是这个形状：

```
**已定**
- 小嘎身份：抱着黑书的黑狐……
**已做**
- 11-26 15:40 文件写入测试：新建 notes/real-chain-test.txt，读回验证通过
- 11-26 15:43 写入长期记忆：六月的 PodChat 跑在 2333 端口……
```

**它把「什么时候做了什么」按时间排了**，不是那种「用户和 AI 进行了友好的交流」。

### 2.7 长会话里 `search` 段真的被用上了

第 ⑩ 项那轮 `why.segments = static:834 / summary:175 / verbatim:126 / search:172 / current:235`。

`search:172` 说明检索段不是空的 —— 六条事实里有几条是从 L2 检索回来的（`why.memories: 5 条`），
不是全靠 L1 窗口硬撑。**这正是这轮修「检索三路互斥」想看到的效果。**

---

## 3. 顺带发现的三件事

### 3.1 `docs/reference/FIX-LIST-20261125.md` 有 1326 行，不是 26 节那个数

模型读的时候报「第 480-539 行 / 共 1326 行」。HANDOFF 里写的是「26 节」，没说行数，不冲突。

### 3.2 `/api/upload` 收裸 body，不是 multipart

我第一次用 `FormData` 传，被 415 挡了（`FST_ERR_CTP_INVALID_MEDIA_TYPE`）。
正确的用法是 `POST /api/upload?name=x.png` + `Content-Type: image/png` + 裸 Buffer。
**这不是 bug**（代码注释写了「类型以文件头为准」），但前端没这个用法文档，容易踩。

### 3.3 `/api/stickers` 返回的形状是 `{ stickers: [...], limits: {...} }`

不是 `{ value: [...] }` 也不是裸数组。我的脚本第一次按 `value` 取，拿到 `undefined`，
误判成「表情库是空的」——**这是脚本的错，不是 API 的错**，但值得记一笔，因为不同接口形状不统一。

---

## 4. 没验到的（要说明白，别假装全绿）

| 项 | 为什么没验 |
|---|---|
| **流中断 / 断流续写（说到一半断）** | ★ 试过了：把 `turnTimeoutMs` 调到 5 秒，glm 跑到 10.2 秒被截 → `status=error` / `body.error={code:TIMEOUT, chars:0}`。**但那是「一个字都没吐」的零输出超时**，续写按钮正确地不开放（`chars=0`）。真正要验的是「已经写了 800 字然后断开」，这次没构造出来 |
| **识图（VLM / self 四档）** | 要真图片 + 看 `supports_vision`。glm 的 `models.supports_vision=1`，但这次没发图 |
| **联网搜索** | 要 provider 侧配置搜索，这次没测 |
| **反思（reflect）** | 触发条件是 token 累积，`shouldReflect` 没到阈值 |
| **预算闸（budget_max_tokens）** | 要 session 累计超阈值，单会话跑不到 |
| **切模型档位（省电档）** | 要配 `alt_models`，这次没配 |

★ **这六项仍然只有 mock 覆盖**。要全验得再花一轮，成本大概几百次调用。

### 4.1 ~~价目表是空的~~ → ✅ 2026-11-26 16:30 已补

详见 `PRICES-20261126-价目表补录.md`。六月给了 `F:\Desktop\open-design成本.csv`（美元），汇率 **6.66**，**只补 open-design**（45 个模型）。

补完实测：
- 新调用开始计价 —— 跑一轮 glm（8831 in / 143 out）→ 账本记 **¥0.00198**，`priced=true`
- 历史不回填 —— 39 次旧调用仍是 `unpriced`
- **这轮真测按现价算 ≈ ¥19.64**，其中 `gemini-4-neon` 一项 **¥10.49**（11 次 / 66 万输入），
  而 glm 那 52 次只花了 **¥0.15**

以下是补录前的记录：

```
已配价格的模型: 0 / 6
glm-5.3-flash    in=null  out=null  cached=null   ← 没填
```

**102 次调用、186 万输入 token，账本记了 ¥0。**

不是这次的问题（一直没填），但「真模型全链路」跑完而成本看不见，等于只验了一半。
`/api/cost` 里 `priced=false` 的调用会进 `unpricedCalls`，聚合金额恒为 0。

**修法**：`PUT /api/cost/price`（或设置页「成本 → 价目表」）把五家 in/out 单价填上。
`cached` 那一列 deepseek-flash 和 qwen3.8-flash 已经填了（0.04 / 0.1），说明**字段和入口都是通的，只是没人填**。

---

## 5. 结论

**假端点验的是协议，真模型验的是「像不像人在用」。这一轮没有发现协议级 bug —— 因为假端点已经把协议验得很好了。**

真模型暴露的全是「行为层」的东西，而且**结论普遍是好的**：
- cap=2 没有变成复读机
- 空表情库它会解释
- 长文它自己写文件
- 摘要按时间排
- 检索段真的被用上

**唯一值得改的是价目表**：102 次调用、186 万输入 token，账本里全是 ¥0。
不是这次的问题（一直没填），但既然要「真模型全链路」，账本对不上就等于没验成本。

---

## 6. 下一步建议

1. **填价目表**（半小时的活，填 glm/qwen/gemini/gpt/claude 五家的 in/out 单价）—— 否则以后真模型测试的成本永远看不见。
2. **补那六项没验的**（尤其是「说到一半断流」和识图，这两项真模型最容易出行为差异）。
3. 然后才轮到 **v0.20 外部 agent 通道** —— 它现在有了「真链路基线」，出问题时能分清是新逻辑还是老毛病。

---

## 7. 复跑方法（隔离实例还留着）

跑完之后我把隔离实例留在 `2341` 上没关，方便追加验证：

```powershell
# 已经在跑的（PID 会变，用端口找）
Get-NetTCPConnection -LocalPort 2341 -State Listen

# 想自己再起一个
$env:DATA_DIR = (Resolve-Path tmp\real-chain-data).Path
$env:PODCHAT_KEY_IN_DATA = '1'
$env:PORT = '2341'
node dist/server.js

# 脚本（按顺序，都能单独跑）
node tmp\real-00-basic.mjs      # 基本对话
node tmp\real-01-tools.mjs      # 工具调用
node tmp\real-02-multi.mjs      # 多 agent cap=1 / cap=2
node tmp\real-03-memory.mjs     # 记忆管线
node tmp\real-04-long.mjs       # 长回复 → 写文件
node tmp\real-05-others.mjs     # 时间 / 表情 / mention / pooled
node tmp\real-06c-sticker-send.mjs  # 表情（先跑 06b 塞一张进去）
node tmp\real-07-errors-summary.mjs # 失败可见 + 摘要
node tmp\real-08-budget.mjs     # 大文件读 + 工具预算
node tmp\real-09-context.mjs    # 长会话上下文
node tmp\real-10-pricing.mjs    # 价目表现状
node tmp\real-12-timeout.mjs    # 超时可见性
```

★ 隔离实例**共用一份 live 库副本**，所以脚本会看到前一个脚本留下的对话。
想从干净状态跑：删 `tmp/real-chain-data`，重新从 `data/app.db` 拷一份。
★ 停止：`Stop-Process -Id (Get-NetTCPConnection -LocalPort 2341 -State Listen).OwningProcess`

by 知理 · 生成于 2026-11-26 16:05
