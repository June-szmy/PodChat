# PodChat v1.3.0 —— 表情工具修复 / 外部唤醒 / 空回复可诊断 / 列表瘦身

> 上线日期：2026-12-04　schema：**v12（不动）**　验收：**115 套 / 3941 项**
> 基线：v1.2.1（115 套 / 3920 项）

---

## 六月原话

「1.准备修　2.ab你们讨论推荐一个　3.a　4.a　5.ab你们讨论推荐　6.你们讨论推荐」

评审 3 轮（小克 / 猫猫 / 小嘎），**27 条意见收 26 条**，全员「能」定稿。

---

## 一句话

修了一个「工具数据全对、模型却一条都收不到」的 P0，打通了外部 agent 唤醒内部 agent 的链路，让空回复带上现场，并把消息列表瘦身 82%。

---

## 逐项

### ① `list_stickers` 的条目从来没到过模型（P0）

**病灶**：数据全对（`items` 有 87 条 `{n, label, aliases}`），但 `renderFileOutcomeForModel()` 只按工具名逐个 `if` 渲染，**没有 `list_stickers` 分支** → 掉到兜底 `return o.brief`，模型只收到一行「表情全集共 87 张，下面是第 1~5 张」。

**后果比「调不动工具」更隐蔽**：v0.22 起 `send_sticker` 已删，模型是**在正文里直接写 `[标签]`**。所以它只知道静态清单里那 30 张，**剩 57 张写不出来**。

**三处认知更正**（写进 KNOWN-ISSUES）：
1. 「以前能用」是误记——那 30 张是系统提示硬写的（`STATIC_LIST_LIMIT = 30`），和 `list_stickers` 是两个独立入口
2. `send_sticker` 工具在 v0.22 就删了
3. `KNOWN-ISSUES.md:174` / `CHANGELOG-v1.2.0.md:159` 都写过「真库 87 张下的回执长度没实测」——没实测的就是这条

**做法**：`filetools.ts` 兜底前插分支，照 `list_dir` 的写法从 `r.items` 拼。三个要点：
- 用 `r.note` 不用 `o.brief`（note 带「还有 N 张没显示，加 offset 继续」）
- 不加围栏（`wrap` 对非 `read_file` 是恒等函数）
- 条目格式与静态清单一致（`- 标签（也可以叫：别名）`）

**为什么套件一直绿**：`accept-stickers-visible` 的 C5~C17 只查结构化 `result`，`items.length === 50` 绿得发亮，模型那边一条收不到。**断言的层次差了一层。** 现在补了 C18~C21 直接调渲染函数。

### ② 外部 agent @ 内部 agent 永远不唤醒（P1）

**病灶**：`podchat_say` 的请求体**不带 `trigger`**，服务端默认 `trigger:'none'`，只落消息不起轮。

**库里证据**：群 `794B7Y` 的 seq=16/17 两条 `@zhili0 帮我查天气` 只有 `action:"say"` 审计，**没有任何 pick_json**。

**方案选 A（插件加 trigger 参数）**，评审 3/3：

不选 B（服务端把 @ 当开轮）的原因是**「引用也算叫醒」**——agent 转述历史消息时正文里带 `@xxx`，`parseMentions` 对自由文本匹配，等于外部 key 每引用一次人就可能误开一轮。A 的语义边界干净：**传了 round 才是「我要它回」**。

**顺带修的两件**：
- **`@外部` 不再静默跳过**：v1.0.1 的 `if (agent.kind === 'external') continue;` 让用户「点了名、没人回、也没提示」，比原来那句误导的「已被禁用」更糟。现在收进 `invalidMentions`（reason=`external`），上层说「@zhili 是外部 agent（不在本站运行）——已给它留话，它自己来看」
- **`pick_json.via` 标记**：`/round` 会借「外部 agent 最近一条消息」当 source 记账，那条**早就发过的普通消息**身上会多出一份 `pick_json`，排查时看着像「它开了轮」。现在有 `via: 'user' | 'external_round'` 能分清

**★ 要重启 DSH 宿主才生效**（插件是符号链接进 profile 的，改源码不用重装）。

### ③ 空回复（`empty_completion`）现场不可诊断（P1）

**病灶**：2026-12-03 21:41:48，猫猫（gemini-4-neon）那条记着 `latency_ms=163157`、`tokens_in=0`、`tokens_out=0`，而供应商确实扣了钱。**库里没有任何现场。**

**不是超时**：turn 超时走 `status='error'`，这条是 `status=done`。同时段 48 秒 / 53 秒两条都正常，唯独 163 秒那条空。

**`tokens_in:0` 的真相**：不是消耗为零，是**上游一个 usage 帧都没发**，`?? 0` 填成了 0。

**HTTP 原始响应从来没落库**：

| 环节 | 有没有留原文 |
|---|---|
| 200 响应 | ❌ 流式逐块消费，读完即弃 |
| 非 200 响应 | ✅ 留前 800 字进 `error.detail` |
| SSE 单帧解析失败 | ❌ `continue`，静默 |
| **`choices` 为空** | ❌ **`continue`，静默** |

**做法（评审方案 C）**：

1. `StreamChunk` 加 `debug` 帧，adapter 在结束时吐 `StreamDebug`：总帧数、有效帧数、首字节耗时、**空 choices 帧数**、坏 JSON 帧数、finish_reason、最后 usage、关键帧原文（**8 KB 上限**）
2. **★ 滤掉心跳帧再算 tail**——163 秒里上游会发心跳，按帧数简单淘汰会把 `finish_reason` / `error` / `usage` 挤出去（小克第 2 轮指出）
3. `empty_completion` 时写 `body.raw_tail`，**无闸门一律写**（评审 3/3 否决了我「30s 闸门」的半收：超时走 error 不进这分支、空回复本来就少、compact 会剥它）
4. `trace` 带耗时和 token：`这轮没有产出：模型返回了空内容（等待 163.2s，输出 0 token，输入 0 token）`

**`describeStreamDebug()`** 把快照翻成一句人话，debug 面板第一眼看到结论：
- 一帧都没收到 → 上游连上了但没吐任何 `data:` 帧
- 有帧但全空 choices → 上游接了请求、跑了、但没给内容
- 有帧但没 finish_reason → 流被提前切断
- 坏 JSON 多 → 上游回了非 SSE 格式（常见于网关报错页）

### ④ 列表 DTO 瘦身（P2）

**实测 20 个会话 4.65 MB**：`toolResult` 占 **3.80 MB（82%）**、`why` 占 5%，去掉这两项只剩 0.60 MB。单会话最夸张：v0.20 评审群 1477 KB 里 1413 KB 是 toolResult。

**做法**：`toMessageDto(m, { compact })` + `toMessageDtoForWire()` 统一出口

- 列表 / WS `message` / WS `message_updated` **全走 compact**（评审：WS 不减等于白减）
- `toolResult` → `[{name, ok}]` + `toolResultFull: false`
- `why` / `raw_tail` 剥掉 + `hasWhy` / `hasRawTail` 标记
- **★ `raw_tail` 在助手消息上，不在 `tool_result` 上** —— compact 要单独处理（小克）
- 详情路径：`GET /api/messages/:id?full=1&chatId=...`，**强制校验 chat 归属**（不给 400、给错 403、不存在 404）

**★ 小克在撤回 C3 时提的一个更危险的问题**：

> `toToolItem` 没读 `toolResultFull`。compact 之后 `RawPayload` 会把它当完整 JSON 渲染——**展开层显示一份缺了 `result` 的假数据，不是空白，更难发现。**

**这比原 C3 杀伤力大**（空白至少一眼看出坏了）。前端已按标记走「点开加载」，三态齐全：可点 / 正在拉 / 失败可重试。

### 顺手修

- `send_file` 的 `Math.round(p.bytes / 1024)` 少了 `Math.max(1, …)`，小文件显示 0KB（和 `list_dir` 不一致）——小克在小样本上抓的

---

## 验收

| 套件 | 之前 | 现在 | 新增 |
|---|---|---|---|
| `accept-stickers-visible` | 36 | **41** | C18~C21（渲染层这一层） |
| `accept-external` | 56 | **65** | 插件 trigger 契约 / `@外部` 提示 / `pick_json.via` |
| `accept-turn-outcome` | 47 | **53** | trace 带耗时 / raw_tail / 详情归属校验 |
| `accept-payload` | — | **18** | 新套件（#4 全链路） |
| 其他 8 套 | — | 修好 | 都是「断言读列表拿 why/toolResult」被 compact 打破，改从详情读 |

**全量：115 套 / 3941 项**（基线 3920，净增 21）。

> ★ **2026-12-04 补正（不改上面的历史数字）**：`accept-payload` 那 18 项**没算进 3941**，
> 因为它写完之后**一直没注册进 `scripts/lib/suites.mjs`** —— 两个 runner 都读那份清单，
> 没登记 = 全量跑不到它。所以这条「净增 21」实际是「9 套修好 + 新套件没跑」。
> 账本后来的 3944 同样不含它。这个是「绿了但没跑」的典型，已记进 `todo/TODO.md`。

---

## ★ 施工中踩的两个坑（记进 skill 了）

1. **正则替换多行结构把大括号吞了**（两次）。`orchestrator.ts` 用贪婪正则替换 `emit({...})`，把后面的 `}` 吃掉，`tsc` 报 TS1472。**回滚重做，改成逐行精确字符串匹配才对。有备份才没出事。**
2. **`package-lock.json` 的 `-replace` 正则把换行吃掉了**，整份压成一行（JSON 内容仍合法，但格式毁了）。用 `npm install --package-lock-only` 重新格式化回来。**这条 skill 里本来就警告过，我还是踩了。**

---

## 没验过的（坦白）

1. **21:41 那条上游为什么空** —— 六月说不查。但 v1.3 装上之后，**下次再出这种情况就有现场了**。
2. **`raw_tail` 能不能真的抓到上游异常帧** —— 假 provider 造不出真 SSE，只有下次真出问题才知道。属于「装了探针，等事故发生」。
3. ~~插件 trigger 只在源码层验过契约~~ → **已真机验过（2026-12-04 02:52，重启 DSH 后）**：外部 `podchat_say(trigger=round)` 在群 `794B7Y` 开了轮、叫到内部 zhili0、seq=22→23 正常回复；审计记 `action:"say_round", ok:true`；`pick_json.via="external_round"`；`@外部` 出了系统提示「是外部 agent（不在本站运行）——已给它留话」。
4. **#6 文件 FTS 的 13.5× 异常没解决** —— 见下。

---

## #6 文件 FTS：评审的两条建议都被实测证伪

评审让我先看 DDL 是不是 trigram、再跑 `optimize`。实测结果**两边都反了**：

```
messages_fts    tokenize: "trigram"
memories_fts    tokenize: "trigram"
file_text_fts   tokenize: "trigram"     ← 三个全是
```

- **`optimize` 不但没回收，反而涨了 1.95 MB**（80.36 → 82.31 MB，864ms）
- **「trigram 下 13 倍是正常值」不对**：`file_text_fts` 是 48.74 MB / 3.61 MB = **13.5×**，而 `messages_fts` 在同一种分词器下只有 **0.3×**，trigram 的固有膨胀实测只有 **1.7×**
- **「给单文件索引设上限」这条也行不通**：chunk 平均 0.9 KB、最长 2 KB，**没有大 chunk 可砍**

**真问题是「3.63 MB 原文撑起 48.74 MB 索引」这个 13.5× 异常**，而且是重扫后行数还在涨（不是删后碎片）。更像「同一批内容被反复写入 FTS、旧行没删干净」。**已记 KNOWN-ISSUES，v1.4 单独查 `rememberFile()` 的 FTS 写入路径。**

---

## 升级提示

- **schema 不动**，v12 直接开
- **要重启 DSH 宿主**，外部唤醒才生效
- 前端产物变了（`ToolCallCard` 改成按需拉取），**建议硬刷新一次**
- 老消息的历史 `why` / `toolResult` 全文都还在库里，只是列表不带了
