# 变更记录 · v1.9.0（2026-12-10）

> 基线：v1.8.1 / schema v14 / 130 套 4379 项全绿
> 结果：**133 套 / 4422 项全绿**、对账 0；schema **v14 不变**（无迁移）
> 施工单：[`plans/20261210/PLAN-20261210-v1.9.0.md`](../plans/20261210/PLAN-20261210-v1.9.0.md)（v3 定稿）
> 评审：[`reviews/20261210/REVIEW-20261210-v1.9.0.md`](../reviews/20261210/REVIEW-20261210-v1.9.0.md)（小克 / 小嘎 / 猫猫，3 轮）
> 依据：`podchat_v1.8.0_code_review_verification.md` 的第三/四批建议

一句话：账要对、性能别卡、静默降级收掉 —— 三批 11 件，不动库结构。

## 1. 钱（B1）

### 1.1 摘要按每次调用现取 adapter、按实际档记账

- **病灶**：`summarize.ts:361` 的 `const adapter = adapterFor(cfg.kind)` 只建一次，且按**房间档**的 provider kind；`:369-378` 换用途档后没重建 adapter，第一次调用会用房间档的请求格式打用途档。记账则记房间档（`:530-539` 的 `choice.providerId/modelId`），与实际跑的那档相反。
- **改法**：adapter 挪进 `runOnce(prompt, model, cfg)`，每次按 `cfg.kind` 现取；记账点记 `usedProviderId + useModel`（用途档优先、回落房间档时同步回退）。
- **边界**：用途档为空/用不了仍回落房间档；摘要 prompt 与水位线不动。
- **断言**：房间 ollama + 用途 openai 时请求走 openai 格式；记账的 provider/model 是实际那档。

### 1.2 门控「放行」也记账

- **病灶**：`orchestrator.ts:1038-1064` 的 `recordCost` 只在 `!verdict.speak` 分支；放行（含 `gate_fail_open`）时 `runGate` 返回的 tin/tout 丢掉。`runGate` 返回体也没有实际 provider/model，只能按房间档记。
- **改法**：`runGate` 返回体补 `providerId / modelId / utility`；调用点两支都记账，`detail` 前缀 `gate`（`purposeOf` 按 `detail.includes('gate')` 归到 gate 用途）。
- **边界**：usage 缺失（0/0）不写行；`max_tokens=24` 口径不动。
- **断言**：门控返回 `speak:true` + 30/8 → 账本出现 `gate:放行` 行、tokens 30/8、provider/model 为实际那档。

### 1.3 多跳一轮一行账、内部逐跳定档求和

- **病灶**：`turn.ts:866` 按请求累加、`:1824-1831` 只写一条账；`cost.ts:553` 用合并后的 tin 查档、`:113` 整单换档 —— 两跳各 60k 合并 120k 就按 100k 档整条重算。同一轮的预算数字走另一路：`turn.ts:1443` 的 `finalUsage.cost` 也按合并 tin 估，喂 `sessionSpend`。而 `cost_ledger` 没有 `message_id` 列。
- **改法**：新增 `costOfHops(hops)`（逐跳 `costForCall` 求和、任一跳没价则 `priced=false`）；`turn.ts` 记 `hopUsages`（每次请求 push），账本仍写**一行**、`detail` 写 `hops=N tin=[…]`，多跳行 `price_stamped=0`（不带单档快照）；`finalUsage.cost` 用同一函数。`recordCost` 新增可选 `hops`，**仍不传 `cost`**（保住 `turn.ts:1821` 的 `unpriced` 语义）。
- **边界**：单跳轮行为与旧一致（一行、带快照）；`calls` 仍按行计（不膨胀）；摘要的两次尝试同样走 `hops`。
- **断言**：双跳（各 600/100）金额 = 2×0.0008 = 0.0016，不是合并按档的 0.0032；`detail` 有 `hops=2`；消息 `usage.cost` 与账本同值。

## 2. 性能（B2）

### 2.1 `pickLines` 一次按字节截断

- **病灶**：`files.ts:821-828` 超长单行每轮对整串跑 `Buffer.byteLength`、只切 200 字符；16MiB 单行 + 64KB 预算约 8.4 万轮，同步卡主线程。
- **改法**：一次 `Buffer.from(p).subarray(0, byteCap)` 解出字符串，尾部若为 `\uFFFD` 再按字节回退（最多 3 次）。保证字节 ≤ 预算、无替换字符。
- **断言**：2MiB 单行 <500ms、`cutLine=true`、字节 ≤ 预算；中文单行无 `\uFFFD`；普通多行结果与旧逐值一致。

### 2.2 `globMatch` 换线性通配

- **病灶**：`files.ts:1124-1135` 拼正则，`*` → `[^/\\]*` 有指数回溯（`*a*a*a*a*b` 型），`name_filter` 由模型直接给、无长度上限；`?` 还会跨分隔符。
- **改法**：改 O(n×m) DP，`*`/`?` 都不跨 `/` 与 `\`；`name_filter > 128` 字符返回 `invalid_path`，不截断。
- **断言**：回溯模式 <50ms 且 false；`?`/`*` 不跨分隔符、大小写不敏感、中文/点开头照旧；129 字符报错。

### 2.3 `sharedUsage` 不跟链接、环与深度保护

- **病灶**：`shared.ts:414` 用 `statSync`（跟链接）递归全树，无 visited、无深度上限；在 `GET /api/files/shared` 与共享列表的请求路径上；junction 自环会递归到栈溢出且被 catch 吞掉。
- **改法**：`lstatSync` + 显式跳过 `isSymbolicLink()`；`visited`（realpath 去重）+ 深度上限 64；正常树口径不变（`.tmp` 仍跳过）。
- **断言**：固定 fixture 计数精确；65 层不抛；self-loop junction 计数不膨胀且 <1s。

## 3. 静默降级（B3）

1. **blob 白名单**（`media/blobs.ts`）：下载侧只认图片/文档后缀，agent 发的 `.py/.js/.ts/.log/.sql/.yml/.ps1` 是 404。补**文本后缀白名单**并统一直出 `text/plain; charset=utf-8`；`.html/.htm/.svg/.xml` 故意不补（同源执行与 XML 解析面）。
2. **FTS 字面量转义**：`repo.ts` / `memory.ts` 的 `MATCH ?` 裸绑原始串，`AND` / `(` / 未闭合引号会语法错、被 catch 吞掉退化成「只扫最近 N 条」。新增 `core/fts.ts` 的 `ftsLiteral()`：按空白切词、逐词包引号、词内 `"` 双写成 `""`。整串包引号会掉召回，所以按词包。
3. **`chatLayout` 水合**：服务端 bootstrap 一直给 `chatLayout`，前端类型与三个水合点（boot / 重连 / refreshStore）全漏。补类型 + 三处 `chatLayout: b.chatLayout ?? 'grouped'`。
4. **草稿首挂载**：`Composer.tsx` 的 `prevChatRef` 初值等于 `activeChatId`，首挂时直接 return、跳过 `loadDraft`，300ms 后防抖把空草稿 `removeItem`。初值改 `null`。
5. **GBK 预览误判**：`previewShared` 截断点落在半个汉字时严格 UTF-8 解不开 → 退 GBK → 整篇乱码。改为先按「去掉尾部 1~3 字节」严格解 UTF-8，能解就用它。

## 4. 验收

- 新增 3 套（合计 53 项）：`accept-cost-attribution` 14 / `accept-perf-guards` 19 / `accept-ui-hydrate` 10。
- 扩 2 套：`accept-cost` 52 项（原 52 里一条断言按新口径放宽：门控放行也记账后，配价前的 unpriced 调用可能不止一条）；其余受影响的定向套件无需改夹具。
- 全量 **133 套 / 4422 项**全绿、对账 0；双端 `tsc --noEmit` 0；`npm run build` + 重启 dist + `/api/health` = `version 1.9.0 / design v1.9.0 / schema 14`，vault 已用 `podchat-smoke` 解锁。

## 5. 行为变化与升级提示

- **账本口径变了**：门控放行开始记账；多跳按每跳定档求和；摘要按实际模型记。**历史账不回填**，跨 v1.9.0 前后的环比会看到一次台阶 —— 这是口径分界，不是数据被改。
- **`name_filter` 超过 128 字符**现在会直接报错（以前照跑）。
- **`.html/.xml/.svg` 附件**仍然不能通过 `/api/blobs/:hash` 打开（只补了文本/代码后缀）。

## 6. 没验过的东西

- `pickLines` 的真实 200 页 pdf 抽取路径没压（只压了单行文件）。
- `sharedUsage` 的环是 tmp 里造的 junction（Windows 上 `lstatSync` 对 junction 的取值已实测，但其它文件系统未测）。
- 多跳计价只在假端点造 3 跳内的场景；真实网关「一次请求 = 一次计费」的前提没验。
- 摘要两次尝试的 `hops` 计价只跑了单元口径，没用真实用途档熔断跑端到端。
- `chatLayout` / 草稿两条是源码接线断言 + 草稿行为，**没有真实浏览器复现**。
- `memory.ts` 的 FTS 逐词转义对长关键词的召回影响没做黄金集对照。

by 知理 · 2026-12-10
