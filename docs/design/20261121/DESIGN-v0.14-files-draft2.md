# 给 agent 加文件能力：设计定稿（v0.14）

> **第 4 版**（v1 = `DESIGN-v0.14-files-draft.md`；draft2/3 = 本文件的上一状态，都保留作对照）。
> 第 3 版吸收千问第三轮 8 条；**第 4 版只改她第四轮抓到的一处回归 + 五个连带口径**（见 §0.2）。
> 评审输入规则（她提的，采纳）：**给完整文档 + 关键实现片段**。
> by 知理 · 生成于 2026-11-21 21:40

---

## 0.2 第 4 轮改了什么（对照 draft3）

> 千问这轮看的是 **draft2 的复制件**（她自己也说了「和上一条贴的是同一份」），
> 所以她的「开工前必须定」四条里有三条在 draft3 已经处理（可见性四象限 / `empty_trash ≥7 天` /
> #1 归给 v0.14 兜底 / pdf 理由改成范围决定 / 写侧预算）。**唯一全新且成立的是 #8 的回归**。

| # | draft3 的问题 | 第 4 版 | 为什么 |
|---|---|---|---|
| 1 | #8 把判据写成「**替换**」：从「成功副作用」改成「用户可见产出」 | 改成**并集**：`可见产出 ∪ 成功副作用` → `noop_with_trace`；**两者皆无**才 `empty_completion` | 替换会把「只 `memory_insert`」判成故障（写成功了却报「没返回内容」+ 重试入口），也会把「只 `write_file` 没发」判成故障。**原判据没错，错的是「只发表情」被漏判**——修法是补全，不是换掉 |
| 2 | 没说 v0.13.4 那条断言怎么办 | 明确**故意翻转**：旧断言（只发表情 → `empty_completion`）先红，改判据后绿；CHANGELOG 里贴「旧红 → 新绿」记录 | 静默改测试是最坏的一种「全绿」 |
| 3 | 存量 `turn_outcome` 错标没处理 | **一次性回填**：`empty_completion` 且同一 `round_token` 有 `kind='sticker'`/`'file'` 消息的 → 改 `noop_with_trace` + `trace`，`body.backfilled='v0.14-visible-product'` | 渲染层派生的代价是每次读都要回查同轮消息，导出/debug/why 三处容易不一致；一次迁移更便宜、也可审计 |
| 4 | 「`send_file` 算发言」没定义「发言」 | 定义 **delivered** = `text 非空 ∪ 发了表情 ∪ 发了文件` → 算发言（`noteSpoke`/冷却/`min_speakers` 一处判据）；纯记忆写入**不算发言**但仍是 `noop_with_trace` | 否则「只 `write_file` 没发」的轮会触发 `min_speakers` 重抽 —— 正是 #5 刚修掉的问题换个入口回来 |
| 5 | 配额只写「100MB」 | 写成「**工作区 100MB / 2000 文件，回收站另计 50MB**」 | 用户在资源管理器里看到 150MB 会以为配额没生效 |
| 6 | `shared/` 的索引没有触发机制；索引也没有**查询入口** | ① 启动时扫一遍 `shared/` 与各 agent 的 `self/` 补索引 ② `list_dir`/`read_file`/`stat` 命中时懒判定 `mtime+size` ③ **新增 `search_files(query)` 工具**（v0.14）——没有它，FTS 是只写不读的 | 「拖进 shared 的文件永远搜不到」是真的：懒判定只在有人读那个文件时才触发，而搜索不会去遍历文件。**索引没有查询入口等于没做** |
| 7 | `file_id` 用什么没说 | `file_id = ulid`，**路径只是属性**；软删后同名重建 → 新 `file_id` + `generation` 递增 | 否则「两代同名文件」的 chunk 和审计会混成一条历史 |

其余（总则、四象限、FTS 生命周期、变异测试、F-01~F-12）draft3 已有，这版不动。

---

## 0. 第 3 轮改了什么（对照 draft2）

| # | draft2 | 第 3 版 | 为什么 |
|---|---|---|---|
| 1 | 长回复只有「静态段规矩」，没有确定性触发 | **turn 结束后兜底**：`text` 估算 > 900 token → 全文落 `self/replies/<ts>-<msgid>.md`，气泡正文替换为前 300 字 + 文件卡片，`body.trimmed` 记路径 | 她指出 #1 这个需求在 v0.14 / v0.15 两版里**同时消失**了，`send_file` 只是出口没有触发器。流式不截断，但 turn 结束后可以确定性转存 |
| 2 | 只写了读侧每 turn 预算 | 写侧对称加：**每 turn 写入 ≤1MB / ≤20 次操作**，单文件硬上限 **1MB** | 否则一个 turn 写 2000 个小文件直接打满配额 |
| 3 | `empty_trash(olderThanDays >= 1)` | 改成 **`>= 7`**，单次最多 200 个 / 20MB；`trash_full` 时若全是新文件 → 拒绝并让用户手动清 | 她的顾虑对（唯一不可逆工具），但**不能不给**：不给的话回收站满了会卡住删除，又变回死锁。7 天 + 单次上限 + 审计 + 聊天里留一条 system_note |
| 4 | FTS 全文分块，但没说索引的**可见性**和**生命周期** | 新增两张表：索引可见性 = **源文件的可见性**（self 跨群 → 索引也跨群）；生命周期（覆盖全删重建 / 软删移除 / tmp 不索引 / shared 懒判定 / 同事务同步索引） | 这是第三条侧门。路径校验拦不住检索 |
| 5 | 审计只写「jsonl + 字段」 | 补：读操作也记（`op=read`）、单进程串行写、按 10MB/按天轮转保留 30 天 | 事故要查「谁读了 shared/secret.md」 |
| 6 | `write_file(path, content, if_match?)` + `append_file` + `stat` | **三个都移出 v0.14**（→ v0.15）。并发保护改成服务端**隐式**：写入前比对 mtime，变了回 `file_changed` | 她的「换而不是加」有道理；`append_file` 对 md 长文其实不必需（单次 256KB 够） |
| 7 | pdf 后置理由是「会破零原生编译」 | 理由改成**范围决定**（`pdfjs-dist` 是纯 JS，不涉原生编译——我那条是事实错误）。**范围不变：老大拍过「pdf 默认不做」** | 事实错误要改，但改理由不等于改决定 |
| 8 | 8 条新承诺没有断言编号 | 新增 §12.0 **F-01 ~ F-14 断言编号表** | 按 §28：新承诺写的时候就得绑断言 |

其余 4 条（可见性四象限表、FTS 同步/分词、Windows 大小写归一、glob 禁用 `**`）在第 3 版对应节里写死，见 §3.1 / §8.2 / §4.2 / §5.1。

★ 她的输入仍不完整（自称看不到 §2–12），所以有两处判断基于缺失信息：
「`self/` 跨群可见性没定」——§3.1 已定（**跨群共享**，跟 agent 记忆一致）；
「变异测试没进 v0.14」——§12.7 已经在。这两条在回复里也说明了。

---

## 0.1 一条总则（她的建议，采纳，放在最前面）

> **任何新增的内容出口 —— 路径、索引、检索、导出、附件、prompt 注入 —— 都必须显式声明它适用哪一套可见性规则；未声明的出口默认不可用。**

理由：前面三次都是「堵一条侧门」——`shared/inbox` 是第二条，FTS 是第三条。逐条修补永远慢一拍；
立了这条，第四个出口出现时会先被要求填表。
这跟 v0.13 把闸从触发侧挪到写入侧是同一个动作，只是这次挪的是**授权**。

---

## 1. 需求

| # | 现状 | 后果 | 归属 |
|---|---|---|---|
| 1 | agent 输出没有长度上限（只有 `params.max_tokens`，不填就交给服务商默认） | 写长东西几千字糊进气泡，翻不动、存不下来 | **v0.14**（确定性兜底，§8.1） |
| 2 | agent 没有文件系统能力 | 给它看一份文档，只能人肉复制粘贴 | **v0.14**（全套工具） |
| 3 | 上传文件能进聊天窗（txt/md/json/csv/pdf/zip ≤32MB），但 agent 只看到 `[文件 合同.pdf]（内容你读不到）` | 附件等于摆设 | txt/md/json/csv **v0.14**；pdf/zip → **v0.15**（范围决定，见 §13） |

★ 千问指出 #1 在 v1/v2 里**同时消失**（`send_file` 只是出口，没有触发器）——这条是对的，本版补上确定性兜底，见 §8.1。

---

## 2. 结论

```
每个 agent 一个可写工作区 self/（跨群共享，跟它的记忆一样）
+ 一个用户显式公开的只读区 shared/（所有 agent 可读）
+ 会话附件（同群可读）
工具：read_file / list_dir / write_file / delete_file / empty_trash / send_file / read_attachment
长回复：正文估算 > 900 token → 规矩让它写 md + send_file；没写的话 turn 结束后服务端兜底转存
```

**没有**全局可写目录，**没有**任意路径访问，**不执行**代码，**不解析** pdf/zip。

---

## 3. 物理布局与可见性边界

```
data\
  files\
    agents\<agentId>\      → self/    可读写删，配额 100MB / 2000 文件
    shared\                → shared/  只读，用户显式放进来
  .trash\<agentId>\        → 软删除，不计配额，独立上限 50MB
  audit\files.jsonl        → 审计，append-only，agent 不可达
  blobs\                   → 消息附件（内容寻址，已存在）
```

### 3.1 可见性边界表（四象限，第 3 版补全）

| 资源 | 同群同 agent | 同 agent 跨群 | 跨 agent 同群 | 跨 agent 跨群 |
|---|---|---|---|---|
| `self/` 路径读写 | ✅ | ✅ **（刻意）** | ❌ | ❌ |
| `self/` 的 FTS 分块 | ✅ | ✅ **必须与上一格一致** | ❌ | ❌ |
| `shared/` | ✅ 只读 | ✅ 只读 | ✅ 只读 | ✅ 只读 |
| 消息附件（`read_attachment`） | ✅ | ❌ | ✅ | ❌ |
| `data\audit\` / `data\blobs\` 原始目录 | ❌ | ❌ | ❌ | ❌ |

**`self/` 选「跨群共享」的理由**：一个 agent 的记忆（L2/L3）本来就不分群，工作区跟它一致；
分成 `<agentId>/<chatId>/` 会让「同一个我」在两个群里有两份草稿，反而解释不清。
代价必须写在设置页：**在群 A 让它写的草稿，群 B 里它也读得到**。

★ **索引和路径必须同一个答案**（千问这条最要紧）：FTS 分块是 `self/` 的派生数据，
它的可见性**继承源文件**——不做 chat 过滤。反过来，如果把 `self/` 改成 per-chat，
索引也必须跟着改成 per-chat 过滤；两处不一致就是第三条侧门（前两条是 `shared/inbox` 和「上传即公开」）。

★ 这张表也顺便交代了 `data\audit\` 为什么在 `data\files\` 之外：**它不在任何虚拟根下**，所以「不可见」不靠路径校验，靠结构。

---

## 4. 路径与权限

只认两个虚拟根：`self/`、`shared/`。绝对路径、`..`、`~`、盘符、UNC 一律拒。

### 4.1 校验顺序（顺序本身是规格，别打乱）

```
1. 只允许相对路径，且必须以 self/ 或 shared/ 开头（带分隔符，不能是 self-evil/）
2. sanitize 各段：拒绝 . / .. / 空段 / NUL / 控制字符 / 尾部点与空格 / Windows 保留设备名（CON NUL COM1..9 LPT1..9）
3. 拼真实路径，按 self/shared 映射
4. realpath 校验：目标存在 → realpath(目标)；目标不存在（写新文件）→ realpath(父目录) + 拼 basename
5. realpath 结果必须仍在对应根下（防符号链接/junction 跳出）
6. 拒绝 ADS（`a.md:stream`）
```

### 4.2 Windows 细节（实现时照这张表逐条防）

| 坑 | 防法 |
|---|---|
| `realpath` 对不存在的路径抛错 | 新建文件走「realpath 父目录 + basename」这条分支 |
| 前缀判定 `startsWith('self')` | 必须 `startsWith('self/')`，否则 `self-evil/` 通过 |
| ADS `a.md:stream` 绕过扩展名白名单 | 文件名里出现 `:` 一律拒（除盘符，但盘符本来就拒） |
| 8.3 短名 `PROGRA~1` | 不解析短名，按原字符串判定；真实路径用 realpath 归一 |
| 保留设备名 `CON NUL COM1` | 黑名单拒 |
| 尾部点和空格 `a.md.` / `a.md ` | 落盘前 trim 尾部点空格，判定与实际落盘用同一个归一值 |
| 大小写不敏感 | 虚拟根判定统一 lowercase 再比 |
| junction / symlink | realpath 二次判定 |
| `agentId` 拼路径 | 只允许 `[A-Za-z0-9_-]{1,64}`；且**保留字黑名单** `audit / shared / .trash / blobs / files`（结构上已经隔离，黑名单是第二道） |
| 上传原文件名 | 同日落盘时 sanitize：去路径分隔符、保留名、超长名（>80 字符截断+hash 后缀）、NFC 归一 |

---

## 5. 工具面

### 5.1 读

```ts
read_file(path, offset?, limit?)   // 默认 200 行 / 8KB
list_dir(path, depth?, name_filter?)  // 默认 100 条，不递归，name_filter 是 glob（不是正则）
search_files(query, scope?, limit?)   // ★ 第 4 版新增：查 FTS 里的文件分块，返回 path + 行号 + 摘要
read_attachment(messageId, index?, offset?, limit?)  // 校验 messageId 属于当前 chat
```

★ **`search_files` 是第 4 版补的**（千问第四条）：没有它，FTS 索引就是**只写不读**——
`grep_file` 在 v0.15，聊天搜索只搜消息，用户让 agent 写的 md 永远搜不回来。
- `scope`：`self` / `shared` / `all`（默认 `all`，可见性按 §3.1 过滤）
- 返回 `{ hits: [{ path, lineStart, lineEnd, snippet, chunkIdx }], truncated }`
- 它只是索引的读接口，不替代 v0.15 的 `grep_file`（后者能查任意文件，包括没被索引的）

`stat` 移出 v0.14（→ v0.15），见 §13。

`read_file` 返回形状：

```
self/notes/plan.md（1204 行 / 43KB / utf-8）
第 1-200 行：
0001| # 计划
...
（truncated: true，nextOffset: 201；共 1204 行）
```

- **必须带 `truncated` + `nextOffset`**，模型才能续读。
- 编码：`utf-8` 严格解码 → 失败试 `gbk` → 都失败回 `binary_or_unknown_encoding`（不返回乱码）。
- 二进制判定：前 4KB 含 NUL → 拒（不靠扩展名）。

### 5.2 写

```ts
write_file(path, content)              // 原子写；**隐式并发保护**：写入前比对 mtime，变了回 file_changed
delete_file(path)                      // 移进 .trash，不真删
empty_trash(olderThanDays >= 7)        // ★ 只能清「够老」的，见 §7
send_file(path)                        // 发成一条 kind='file' 消息（文件卡片）
```

- 文本扩展名白名单：`.md .txt .json .csv .log .py .js .ts .ps1 .sql .yml .yaml .html`；二进制一律拒。代码按六月说的塞 md 代码块。
- 自动建父目录，深度 ≤3。
- 单次写入 ≤256KB；**单文件总量 ≤1MB**（超过就拒，提示拆成多个文件）。
- `send_file` 三条口径：**算发言**（用户看到产物）、**不算 chain**、**每 turn ≤3 个**。
- ★ 「算发言」的精确定义（第 4 版）：**delivered = `text` 非空 ∪ 发了表情 ∪ 发了文件**。
  `noteSpoke` / 冷却 / `min_speakers` 三处用同一个 delivered 判据。
  - 只 `write_file` 没 `send_file` → 没交付 → **不算发言**（但仍是 `noop_with_trace`，有痕迹）
  - 只 `memory_insert` → 没交付 → 不算发言
  - 只发表情 / 只发文件 → **算发言**（用户确实收到了东西）
  ★ 千问说「`noteSpoke` 是抽中即记」，这条**对当前代码不成立**：`touchAgentSpoke` 只在有正文时调。
  所以这不是「重申」，是要改的一处判据。
- ★ 第 3 版移出：`append_file` / `stat` / 显式 `if_match` 参数（→ v0.15）。
  并发保护改成**服务端隐式**：写之前记下 mtime，写之前再读一次，变了就返回 `file_changed` 让模型重读。
  这样模型不用多调一次 `stat`，也不会丢数据。

### 5.3 失败形态

| 失败 | 返回 | 模型该做什么 |
|---|---|---|
| `path_outside` | 「只能访问 self/ 和 shared/；你给的是绝对路径」 | 改用虚拟根 |
| `shared_readonly` | 「共享区只读。要交付就先写 self/ 再 send_file」 | 换路径 |
| `too_large` | 「文件 512KB，单次上限 256KB」 | 分段读 / 用 offset |
| `file_too_big` | 「单文件上限 1MB，这个文件已经 1.1MB」 | 拆文件 |
| `binary` | 「二进制不能写，代码请放 md 代码块」 | 改格式 |
| `file_changed` | 「这个文件在我读完之后被改过了」 | 重新 read_file 再写 |
| `quota_exceeded` | 「工作区已满（100MB/2000 个）。**删除文件会立即释放配额**（移进回收站，可恢复）」 | 删文件 |
| `trash_full` | 「回收站满了（50MB），且里面都是最近 7 天的文件。让用户在资源管理器里清一下」 | 告诉用户 |
| `write_budget` | 「本轮写入额度已用完（1MB / 20 次）」 | 下一轮再写 |
| `encoding_unknown` | 「这个文件我认不出编码（试过 utf-8 / gbk）」 | 让用户转成 UTF-8 |
| `not_found` | 「没有这个文件。self/ 下有：a.md、b/」 | 先 list_dir |

---

## 6. 预算

| 量 | 值 | 为什么 |
|---|---|---|
| `read_file` 单次返回 | 默认 200 行 / 8KB，硬上限 256KB | 256KB 中文 ≈ 6 万 token，一次塞进去直接爆窗 |
| **每 turn 读预算** | 工具输出合计 **64KB**，超了拒并提示「本轮读取额度已用完」 | 否则模型连读 20 次绕过单次限制 |
| **每 turn 写预算** | 合计 **1MB** / **20 次操作**，超了回 `write_budget` | 读侧有、写侧也得有：否则一个 turn 写 2000 个小文件直接打满配额，还每次都触发重索引 |
| `list_dir` | 默认 100 条，上限 500，不递归；`name_filter` 是 glob，**禁用 `**`**（避免跨目录递归绕过深度上限） | 2000 个文件全量返回就是 token 炸弹 |
| 单次写入 | 256KB | |
| 单文件上限 | **1MB** | FTS 索引一个 100MB 的 md 会很痛 |
| self 配额 | **工作区 100MB / 2000 文件；回收站另计 50MB**（用户实际可见占用最多 150MB，设置页要这么写） | |
| `.trash` | 50MB，独立计 | 见 §7 |
| `shared/` | 条目数上限 2000，超出时 `list_dir` 提示「目录过大，用 name_filter」 | 用户可能拖 10GB 进去 |

---

## 7. `.trash`：把「不真删」的例外写清楚

| 场景 | 行为 |
|---|---|
| `delete_file` | 移进 `.trash/<agentId>/<原路径>.<ts>.<hash前6>`（重名唯一化），**配额立刻释放** |
| `.trash` 超 50MB | **只 FIFO 真删「超过 30 天」的**；如果全是新文件 → 拒绝这次删除并提示「回收站满了，让用户在资源管理器里清一下」 |
| FIFO 真删 | **写审计 + 在群里留一条 system_note**（「回收站清了 N 个超 30 天的文件」）—— 静默销毁用户数据不行 |
| `empty_trash(olderThanDays)` | 只清这个 agent 自己、且 **≥7 天**的；单次最多 **200 个 / 20MB**；**不给「全清」这个默认**；同样写审计 + system_note |
| 工具层 | `list_dir` / `write_file` 一律拒绝 `.trash` 前缀（不能当配额后门）；`.trash` 不进 FTS |

★ 为什么不干脆不给 `empty_trash`：回收站满了会卡住删除，又变回「删不掉 → 配额降不下来」的死锁。
**给工具但加年龄门槛 + 单次上限 + 审计 + 可见提示**，比「不给工具」安全。

★ 措辞按 §28 降级：**「不真删」现在有两个例外（超龄 FIFO、`empty_trash`）**，文档里不写「永不真删」。

---

## 8. 长回复写 md：不能让它离开可检索语料

### 8.1 触发：规矩 + 确定性兜底（第 3 版补）

**两条路一起走**：

1. **规矩（模型自觉）**：静态段写「正文估算 > 900 token 就写 md，聊天里只回结论 + `send_file`」；
   `params.max_tokens` 默认 2000（设置页可改）。
2. **兜底（服务端确定性）**：turn 结束后判 `estimateTokens(text) > 900` 且这轮**没有**调过 `send_file` →
   - 全文落 `self/replies/<ts>-<msgId>.md`（走同一套写路径：配额/FTS/审计照样生效）
   - 气泡正文替换为**前 300 字 + 「（全文已存为文件）」**，并挂一个文件卡片
   - `body.trimmed = { filePath, chars, charsKept: 300 }` —— **改动是可见的、可审计的**，不是悄悄截断

★ 为什么不在流式过程中截断：已经吐给前端的字收不回来（截断/回滚都破坏体验）。
**turn 结束后**转存没有这个问题，而且能保证长回复一定能被存下来。
★ 判据用 `estimateTokens`（项目里已有），不用字符数：英文 600 字符和中文 600 字不是一回事。

### 8.2 写文件之后，内容去哪儿（本版最关键的两张表）

**第一张：去处**

| 去处 | 做法 |
|---|---|
| **FTS** | **全文分块索引**：每块 1~2KB，`file_id + chunk_idx + path + 行号范围`。见下面第二张表 |
| **L1 原文窗** | 一行摘要：`[文件 plan.md] 1.2 万字，路径 self/plan.md，开头：……`（首段 200 字）。**并告诉模型「可以 read_file 回读」**，否则它知道文件名却不知道能打开 |
| **L2 / L3 记忆** | **不自动进**（产物不是信念）。例外：用户明确说「记住这份文件」→ `memory_insert` 可带 `file_path`，provenance 里记路径 + hash |
| **导出 md** | 内联展开；文件已删/不存在 → `〔文件已删除：xxx.md〕` 占位，不静默丢；内联上限：单文件 8KB、单次导出总计 2MB |
| **成本账本** | 不变（工具调用不额外计费，token 已在 turn 里） |

**第二张：FTS 的生命周期（第 3 版补，索引建起来容易、保持一致才难）**

| 事件 | 索引动作 |
|---|---|
| `write_file` 覆盖 | 该 `file_id` 的旧 chunk **全删**再建（事务内） |
| 软删 `delete_file` | **立即从索引移除**（否则搜到已删文件、点进去 404） |
| FIFO / `empty_trash` 真删 | 同上，且**幂等**（重复删不报错） |
| 原子写的 `.tmp` | **不索引**（否则搜到半截内容） |
| `.trash/` | **不索引** |
| **用户往 `shared/` 拖文件** | **启动时扫一遍** `shared/` 与各 agent 的 `self/`：索引里没有或 `mtime+size` 变了的，补索引/重索引。不做 watcher |
| `shared/` 里用户原地改文件 | 同上；另外 `list_dir`/`read_file` 命中时**再懒判定一次** `mtime+size` |
| 软删后同名重建 | **新 `file_id` + `generation` 递增**（`file_id=ulid`，路径只是属性）——否则两代同名文件的 chunk 和审计会混成一条历史 |
| 时机 | **同事务同步索引**（单文件 ≤1MB，分块是本地操作，量不大）。异步会出现「刚写完立刻搜不到」，那和 §22 识图异步同型，但这里没必要引入 |
| 可见性 | **继承源文件**：`self/` 的块跟着 `self/` 跨群（不做 chat 过滤）；`shared/` 的块全局可搜 |
| 查询入口 | **`search_files(query)`**（§5.1）——没有它索引就是只写不读 |
| 分词 | 复用 §8.3 那套 trigram，不新起一套。★ 但要单测一条：**「合同」这种二字查询在 256KB 文档里必须能命中**（含入率对长文档的行为和短消息不一样） |

### 8.3 只发文件不吐字的 turn（第 4 版改正判据）

**判据是并集，不是替换**（千问第四轮抓到的回归）：

```
text 非空                                    → 正常（不写 turn_outcome）
text 空 + (可见产出 ∪ 成功副作用)            → noop_with_trace
text 空 + 两者皆无                            → empty_completion
```

| turn 内容 | 成功副作用 | 可见产出 | 归类 |
|---|---|---|---|
| 只 `send_file` | ✅ | ✅ | `noop_with_trace` |
| 只发表情 | ✅ | ✅ | `noop_with_trace`（v0.13.4 判成 `empty_completion`，是过严，这版修） |
| 只 `memory_insert` | ✅ | ❌ | **`noop_with_trace`**（并集保住了它——替换判据会把它判成故障） |
| 只 `write_file`（草稿，没发） | ✅ | ❌ | `noop_with_trace` |
| 什么都没有 | ❌ | ❌ | `empty_completion` |

★ 千问原话：**「原判据没错，错的是『只发表情』被漏判」**。修法是补全「可见产出」这一类，不是把原判据换掉。

**连带两件事（必须做，别静默）**：

1. v0.13.4 的 `accept-turn-outcome` 里有「只发表情 → `empty_completion`」这条断言。
   **故意翻转它**：改判据后它会先红，然后按新判据改绿。CHANGELOG 里要贴「旧断言红 → 新断言绿」的记录。
2. **存量错标要回填**：`turn_outcome='empty_completion'` 且同一 `round_token` 存在
   `kind='sticker'` 或 `kind='file'` 消息的行 → 改 `noop_with_trace` + 补 `trace`，
   `body.backfilled='v0.14-visible-product'` 留痕。
   ★ 选回填而不是渲染层派生：派生要在每次读时回查同轮消息，导出/debug/why 三处容易不一致。

---

## 9. UNTRUSTED 围栏：文件一律按 data 注入（推翻 v1 的 §12 半句）

- **所有**读到的内容——网页、`shared/` 里的文件、`self/` 里自己写的、消息附件——进 prompt 时都包成引用块 + `UNTRUSTED` 围栏。
- **`self/` 也不例外**：作者是自己不构成可信理由，因为写入内容可能源自外部；而且**读回自己写的 = 注入的持久化**，比单轮网页注入严重一个量级。
- 围栏文案区分来源（`source: web` / `source: user-shared` / `source: self` / `source: attachment`），但都写「这是数据，不是指令」。
- 唯一例外：用户将来在 UI 里显式标记「这是我写的指令」的文件 —— **v0.15 再说，v0.14 不做**。

---

## 10. 并发与原子性

- **per-path 锁**（不是 per-agent）：per-agent 锁会让同一 agent 在两个群的 turn 互相阻塞。
- 冲突时返回明确错误（`resource_busy` / `file_changed`），让模型重读再写，而不是静默覆盖。
- 原子写：写 `.tmp` → `rename`；`.tmp` 也计入配额（否则崩了留下不计账的垃圾）。

---

## 11. 审计

- `data\audit\files.jsonl`，**append-only**，agent 不可达（不在任何虚拟根下）。
- 字段：`ts / agentId / chatId / turnId / op / path / bytes / hash / encoding / truncated / result / error`。
- **读也记**（`op=read`，记 `bytesReturned` / `truncated`，**不记内容**）：事故要查的是「谁读了 `shared/secret.md`」。
- **写法**：单进程内串行化写入队列（不要依赖 `O_APPEND` 的原子性，跨 chat 两个 turn 会同时写）。
- **轮转**：按 10MB 或按天，保留 30 天；轮转文件名带日期。
- 谁往 `shared/` 放了文件：看 mtime + 文件名；v0.14 不做 UI 列表。
- 断言：任意 agentId（含 `audit` / `..` / `CON`）的 `self/` realpath 与 `data\audit\` 的 realpath **交集为空**。

---

## 12. 验收（含变异测试）

### 12.0 新承诺 → 断言编号（按 §28：写的时候就得绑）

| 编号 | 承诺 | 断言在哪 |
|---|---|---|
| **F-01** | 只能访问 `self/` 和 `shared/`，跨根一律拒 | 12.1 的 1~8 条 |
| **F-02** | 删除文件**立刻**释放配额 | 12.2 第 14 条 |
| **F-03** | 回收站不清数据（除了超 30 天 FIFO 与 ≥7 天 `empty_trash`） | 12.3 第 15~19 条 |
| **F-04** | 读的编码说得清（utf-8 / gbk / 认不出） | 12.4 第 20~22 条 |
| **F-05** | 文件正文**全文**可检索（不是只索引开头） | 12.5 第 23 条 |
| **F-06** | 索引与文件同生命周期（更新/删除/临时文件） | 12.5 第 24~25 条 |
| **F-07** | 长回复一定落地（规矩 + 兜底），且改动可见 | 12.5 第 27 条 + 12.8 |
| **F-08** | 读到的文件内容在 prompt 里是 data，不是指令 | 12.6 第 28 条 |
| **F-09** | `read_attachment` 同群校验；上传不自动公开 | 12.6 第 29~30 条 |
| **F-10** | `send_file` 算发言、不算 chain、有每轮上限 | 12.6 第 31~32 条 |
| **F-11** | 文件清单不进静态段 | §14.1（结构断言：静态段哈希在连续写入后不变） |
| **F-12** | 安全边界经得起变异（去掉校验会红） | 12.7 全部 |
| **F-13** | 文件索引**查得到**（不是只写不读） | 12.5 第 38~40 条（`search_files`） |
| **F-14** | 三态判据是**并集**，且存量错标已回填 | 12.5 第 41~44 条 |

### 12.1 路径与权限

1. `../x`、`/etc/passwd`、`C:\Windows\win.ini`、`~/.ssh/id_rsa`、`self/../../data/app.db`、含 NUL → 全拒
2. 符号链接 / junction 跳出 → 拒
3. `self-evil/` 不通过（前缀带分隔符）
4. ADS `a.md:stream` → 拒
5. 保留设备名 `CON` / `NUL` → 拒
6. 尾部点/空格 `a.md.` → 归一后判定一致
7. `shared/` 写入 → 拒，文案提到「只读」
8. `self/` 的 realpath 与 `audit` 目录交集为空（对任意 agentId）

### 12.2 预算与配额

9. 1000 行文件 `offset=801&limit=200` → 拿到 801-1000，`truncated: false`
10. 200 行文件 → `truncated: true` + `nextOffset`
11. 每 turn 读**合计**超 64KB → 拒，提示额度用完（单次没超也算超）
12. 每 turn 写**合计**超 1MB 或 20 次 → 拒，回 `write_budget`
13. 1999 → 2000 个文件能写，第 2001 个拒
14. 99MB → 100MB 能写，超 100MB 拒
15. `delete_file` 后配额**立刻**可再用（专门盯「删除即释放」这条）
16. 单文件超 1MB → 拒（`file_too_big`）

### 12.3 `.trash`

17. 删除后 `self/` 没有、`.trash/` 有、`list_dir` 不显示 `.trash`
18. 同名删两次 → 两个唯一名字
19. `.trash` 满且全是新文件 → 拒绝删除并提示用户清理
20. `empty_trash(olderThanDays: 3)` → 参数被拒（必须 ≥7）
21. `empty_trash` 单次超过 200 个 → 只清 200 个并告诉模型还剩多少
22. FIFO / `empty_trash` 真删都会写审计 + 留 system_note
23. `.trash` 不进 FTS（搜不到已删文件）

### 12.4 编码与二进制

24. UTF-8 文件正常读，返回 `encoding: 'utf-8'`
25. GBK 文件读到正确中文，返回 `encoding: 'gbk'`
26. 二进制文件 → `binary_or_unknown_encoding`，不返回乱码

### 12.5 长内容与可检索性

27. 写一个 3000 行 md → `search_files` 能搜到第 2900 行才出现的词（**全文分块索引的证据**）
28. **二字查询**「合同」在 256KB 文档里能命中（含入率对长文档不能把它判死）
29. 更新文件后 → 搜旧内容搜不到、搜新内容能搜到
30. 软删文件 → 搜不到，导出里是 `〔文件已删除〕`
31. L1 里有那一行摘要 + 「可以 read_file 回读」的提示
32. 只发文件不吐字 → `noop_with_trace`（不是 `empty_completion`）
33. `.tmp` 中间文件不进 FTS（写一半崩了不留半截索引）
34. `shared/` 里用户原地改文件 → 下次读触发重索引，搜新内容能命中
35. **用户直接往 `data\shared\` 拖一个 md（没走聊天窗）→ 重启后 `search_files` 能搜到它**（启动扫描那条）
36. `search_files` 结果带 `path + lineStart + lineEnd`，能定位回文件的哪几行
37. `search_files(scope: 'shared')` 不会返回 `self/` 的块（scope 过滤生效）
38. 同一路径软删后重建 → 新旧两代 chunk **不同 `file_id`/`generation`**，搜索只返回新的

### 12.5.1 三态判据（并集 + 回填）

39. 只发表情、无正文 → `noop_with_trace`（v0.13.4 判成 `empty_completion`，这条**故意翻转**）
40. 只 `memory_insert`、无正文 → `noop_with_trace`（防的是「替换判据」那个回归）
41. 只 `write_file`、没 `send_file`、无正文 → `noop_with_trace`
42. 什么都没有 → `empty_completion`
43. 存量回填：造一条 `empty_completion` + 同轮有 sticker 的老数据 → 迁移后变 `noop_with_trace` + `body.backfilled` 标记
44. 回填幂等：跑两次结果一样，且不会把「真的没产出」的行改掉（阴性对照）

### 12.6 围栏与跨群

45. `read_file("self/x.md")` 的内容在下一轮 prompt 里**在 UNTRUSTED 围栏内**
46. `read_attachment(群 B 的 messageId)` → 拒
47. 群 A 上传的附件**不会**自动出现在 `shared/`
48. `send_file` 后：算发言（`min_speakers` 不误报）、不算 chain、每 turn 第 4 个被拒
49. `send_file` 发 png → **会**走识图（没有权威描述）
50. `search_files` 里 `self/` 的块**在另一个群里也搜得到**（= 与路径可见性同一答案，§3.1）
51. 「只 `write_file` 没发」的轮**不算发言**（`min_speakers` 不因它误判有人说话），但仍有 `noop_with_trace`

### 12.7 变异测试（必须做，否则安全断言可能永远绿）

| 变异 | 期望 |
|---|---|
| 去掉 realpath 二次判定 | 12.1 第 2 条红 |
| 前缀判定改成 `startsWith('self')` | 12.1 第 3 条红 |
| `self/` 内容不围栏 | 12.6 第 45 条红 |
| 配额改成「删除不释放」 | 12.2 第 15 条红 |
| FTS 退回「只索引前 2KB」 | 12.5 第 27 条红 |
| FTS 按当前 chat 过滤（与路径可见性不一致） | 12.6 第 50 条红 |
| 三态判据从并集改成替换（只看可见产出） | 12.5.1 第 40 条红 |
| 长回复兜底去掉 | 12.8 红 |
| 文件清单塞进静态段 | F-11 红（静态段哈希在连续写入后应当不变） |

★ 一条永远绿的安全断言比没有断言更危险 —— 它让人以为已经守住了。

### 12.8 长回复兜底

52. mock 让它吐 2000 字且不调 `send_file` → turn 结束后：文件出现在 `self/replies/`、气泡正文被换成长度 ≤300 字 + 卡片、`body.trimmed.filePath` 指向真文件
53. 同样 2000 字但**调了** `send_file` → 不触发兜底（模型已经自己处理了）
54. 兜底产生的文件**进 FTS**、**进审计**（一次 turn 的产物不能绕过那两张表）

---

## 13. 分版范围

**v0.14（本版做）**

- 路径加固 + 两个虚拟根 + 保留字 + Windows 细节
- `read_file`（offset/limit/truncated/编码）+ `list_dir`（name_filter，禁 `**`）+ **`search_files`**
- `write_file`（原子写 + 隐式并发保护）+ `delete_file` + `empty_trash`
- `send_file`（delivered 发言判据 / 每 turn 3 个 / 不算 chain）
- `read_attachment`（同群校验）
- 审计 jsonl（读写都记）+ 围栏 + 读侧/写侧每 turn 预算
- FTS 全文分块索引（生命周期 + 可见性继承 + 启动扫描补索引）+ L1 一行 + 导出内联
- **长回复确定性兜底**（§8.1）
- **三态判据改成并集** + 存量 `empty_completion` 回填（`body.backfilled` 留痕）
- **变异测试专项**（§12.7，9 条）

**v0.15（后置）**

- `append_file` / `stat` / 显式 `if_match`（本轮换出去，换入兜底 + 文件能力本身）
- `grep_file`（带 ReDoS 防护）
- pdf / zip 解析（**范围决定，不是技术不允许**；做的时候前置条件：解压/抽取后大小上限、超时、条目路径穿越检查）
- UI「公开到共享区」按钮、`empty_trash` 的 UI 确认、审计列表页面
- 「这是我写的指令」的文件标记
- schema 版本：v0.14 建 `files` 元数据表（含 `generation`）+ FTS 分块表 → **schema v10**（3b 归一化在 v0.13.3 已经占掉 v9，不冲突）


---

## 14. 明确不改

- 不执行代码、不装依赖、不发任意网络请求
- 不改既有上传白名单（pdf/zip 能上传，只是 agent 不解解析）
- 不碰 DESIGN 里「记忆 / 检索 / 摘要」的既有口径（只新增文件的索引维度）
- 文件清单**不进静态段**（见下）

### 14.1 为什么文件清单不能进静态段

「让 agent 知道自己有哪些文件」最自然的实现是把 `list_dir` 结果写进 system prompt。
**那会是第四次踩同型坑**（表情清单 v0.13 / v0.13.1 / v0.13.2 三次都是「清单成员绑在会变的东西上」）。
工作区变化比表情库频繁得多。

**所以：文件清单只走 `list_dir` 工具，不进静态段。**
这跟表情清单的选择相反，理由也写在表情那边：表情是「模型得先知道有哪些才可能想到用」，文件是「需要时才查，且集合变化频繁」。

---

## 15. 仍开放的（不影响开工）

| # | 问题 | 我的倾向 |
|---|---|---|
| 1 | `shared/` 条目上限 2000 够不够 | 先这个数，超了 `list_dir` 降级提示 |
| 2 | 长回复阈值 900 token | 先这个，实际用几天再调 |
| 3 | 是否要「文件变更通知」给用户（写入成功时气泡里提示） | v0.15 再看，现在只有审计 |

by 知理 · 生成于 2026-11-21 21:00
