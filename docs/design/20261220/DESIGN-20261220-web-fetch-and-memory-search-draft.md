# DESIGN：v1.17.0（原 v1.18.0 `web_fetch` 本地直连）& v1.17.1（`memory_search` 切词优化）

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**已落地 v1.17.0 / v1.17.1**（注：§0 历史编号 `v1.18.0`/`v1.18.1` 实际发布为 `v1.17.0`/`v1.17.1`；原 v2.1 定稿于 2026-12-20 12:55，小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)；同步于 2026-12-29 by 知鱼）
> 来源：`todo/TODO.md:71-74`、`PLAN-20261211-remaining-roadmap.md`（R6 / C2 / C3）、`docs/KNOWN-ISSUES.md:167`
> by 知鱼 · 生成于 2026-12-20 04:26 · 更新于 2026-12-20 12:55（v2.1 定稿·版本号同步为 v1.17.0/v1.17.1）

---

## 0. 一句话

按首轮评审共识将原 R6 拆为两个完全解耦的小版本（均维持 schema v14、零新增运行时依赖）：**§A `v1.18.0`（R6a）** 为 `web_fetch` 增加经 `core/outbound.ts` 的本地直连抓取模式（补齐 hop-0 强公网防 SSRF、明晰代理信任模型、解压后 2 MiB 硬熔断防 gzip 炸弹、64 KiB 字符集嗅探与有限状态 HTML 清洗，`cost_ledger` 记 0 元；砍掉过早的 `SearchProviderDriver` 抽象）；**§B `v1.18.1`（R6b）** 修复 `memory_search` 的 `extractKeys` 切碎英文长串/驼峰/下划线缺陷，经 28/28 黄金集 Top-1 回归验收。

### 0.1 最需要评审的 5 个方向（v2 已按首轮阻塞项加固）

1. **拆版与砍掉过早抽象**：正式拆为 `v1.18.0`（联网 `web_fetch` 本地化）+ `v1.18.1`（`memory_search` 切词优化）；因当前仅有 DeepSeek 一个真实搜索源，**砍掉 `SearchProviderDriver` 抽象与搜索去重**（待未来接入第二个真实源再立项，避免接口猜错）。
2. **`minRing: RING_PUBLIC` 全形 IP 覆盖 + 代理模式显式信任边界**：
   - 已核实 `outbound.ts:371-384` `classifyAddressRing()` 原生内置 `parseIpv6ToBytes`（覆盖 `::ffff:127.0.0.1`）、`parseIpv4BytesWithShorthand`（覆盖整数 `2130706433` 与十六进制 `0x7f000001` IP）与 `isPrivateStyleHostname`（单标签主机与 `.local`/`.lan`/`.internal`）；
   - **明确代理模式信任边界（解决首轮阻塞）**：配置全局代理时域名 DNS 解析发生在代理端，`minRing` 无法校验代理后域名指向——① 进代理前本机仍硬拒全部显式私网/回环 IP 与本地后缀；② UI 开启 `local` 且存在全局代理时**显式弹出信任警告**，并提供勾选开关「本地抓取强制直连（`forceDirect: true`，保证全跳本机 DNS 三环校验）」；默认策略列入 §6 拍板。
3. **防 gzip 炸弹 + 64 KiB 字符集嗅探 + 有限状态 HTML 清洗**：
   - 2 MiB 上限同时作用于**解压后的流读取层**（防 20 KB gzip 压缩包解压成 10 MiB+ OOM），超限立即 `reader.cancel()` 并验证实测读入字节有界；
   - `<meta charset>` 嗅探窗由 4 KiB 提至 **`64 KiB`**（覆盖深层 `<meta>`），配合 Node 24 full-ICU `TextDecoder` 解 GBK/GB18030/Big5；
   - 放弃脆弱嵌套正则，改用极简**字符有限状态扫描器（`core/html-extract.ts`，~120 行）**精确处理注释 `<!--...-->`、原始文本块 `<script>/<style>/<noscript>/<template>/<svg>`、属性内 `>` 与畸形未闭合标签。
4. **`cost_ledger` 0 元记账**：本地直连 `web_fetch` 写入 `cost_ledger` 记 `cost_rmb = 0`（标 `mode: 'local'`），留存调用次数审计且不计费（入 §6 拍板确认）。
5. **`memory_search` `runFts` 转义已核实 + 黄金集 Top-1 收紧**：已直接核实源码 `apps/server/src/core/memory.ts:727` `runFts` 已调用 `ftsLiteral(term)` 转义 `.`/`-`/`AND`/`(`，不会触发 FTS5 语法错；新英文/技术串黄金用例收紧为 **Top-1 精确命中**（原 Top-3 偏松）。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | 拆版、Schema 与依赖 | 拆 **`v1.18.0`（`web_fetch` 本地直连）** + **`v1.18.1`（`memory_search` 切词）**；schema **v14** 不变；零新增 npm 依赖；砍掉过早的 `SearchProviderDriver` | 首轮三方共识：完全解耦、零过早抽象 |
| D2 | `web_fetch` 默认模式与 `cost_ledger` | 首版默认维持 `'api'`，设置页一键切 `'local'`；本地模式写入 `cost_ledger` 记 **`cost_rmb = 0`** | 零回归风险且保留调用审计可观测性 |
| D3 | SSRF 护栏与代理信任边界 | `OutboundContext` 增 `minRing?: 0 \| 1 \| 2`（本地 `web_fetch` 设 `RING_PUBLIC`）；直连模式 hop 0..5 全走 `makeRingGuardedLookup(RING_PUBLIC)`；代理模式下本机仍硬拒全部显式私网/IPv4 映射/整数/十六进制 IP 与本地后缀，UI 显示代理信任提示并提供「本地抓取强制直连」复选框 | 直连零 SSRF/DNS 重绑定死角，代理模式信任边界显式透明可控 |
| D4 | 体积熔断、编码与 HTML 提取 | **解压后**流式硬限 `2 MiB`（防 gzip 炸弹）；MIME 白名单；`64 KiB` `<meta charset>` 嗅探 + Node 24 ICU `TextDecoder`；极简有限状态机 `html-extract.ts`；100% 保留 `wrapUntrusted` 围栏 | 解决 4 KiB 漏 `<meta>`、正则遇畸形 HTML 崩坏及压缩炸弹 OOM 风险 |
| D5 | `memory_search` 切词与 FTS 转义 | ASCII 词保留完整原词 + 驼峰子词（禁 4/3/2 滑窗）；预提取版本号/带点路径串（依赖已核实存在的 `memory.ts:727` `ftsLiteral` 安全进 FTS5）；CJK 按块轮询分配配额（`limit = 16`） | 根治英文长串/下划线丢词与 RRF 稀释 |
| D6 | 黄金集验收门槛 | 原 20 条 **20/20** 零退化 + 新 8 条英文/混合样本 **Top-1** 精准命中与高混淆负例零误召回（28/28） | 杜绝弱断言与「修英文伤中文」退化 |

---

## 1. 目标 / 非目标

- **目标**：
  1. `v1.18.0`：让 `web_fetch` 支持免费、零新依赖、经 `outbound.ts` 全跳防 SSRF 的本地直连抓正文。
  2. `v1.18.1`：根治 `memory_search` 查英文标识符、配置键名、版本号、错误码时被切碎丢词的真实缺陷。
- **非目标**：
  - 不做无头浏览器 JS SPA 渲染、不绕过验证码/登录墙。
  - 不做 `SearchProviderDriver` 多源抽象与搜索结果去重（等真有第二搜索源再立项）。
  - 不改 `memories_fts` 表结构或重构为向量检索。

---

## 2. 现状与约束（已核实源码）

1. **`web_fetch` 与 `outbound.ts`**：
   - `core/websearch.ts:1-395` 当前 `fetchPage` 走 `/tools/fetch`（0.005 RMB/次，截 6000 字），`turn/tool-loop.ts:633-642, 648-674, 808-814` 再截 4000 字并无论成败强包 `wrapUntrusted`。
   - `core/outbound.ts:371-384` `classifyAddressRing()` 已内置 `isLoopbackHost`、`parseIpv6ToBytes`、`parseIpv4BytesWithShorthand`、`isPrivateStyleHostname`；但 `outboundFetchInternal`（L1596-1598）第 0 跳走共享 `getDirectAgent()` 不拦 Ring 0/1；`outboundText`（L1839-1860）无流式字节上限与 MIME 过滤（本地抓取改用 `outboundFetchWithCleanup` L1827-1834）。
2. **`memory_search`（`apps/server/src/core/memory.ts`）**：
   - `extractKeys`（L618-663）实测 `"outboundFetch"` 丢原词/驼峰、`"application_default_credentials"` 丢 100% 的 `default` 与 `credentials`。
   - **已核实源码 `memory.ts:727`**：`runFts` 已执行 `const args = [ftsLiteral(term), ...]` 字面量转义，含 `.`/`-`/`AND`/`(` 的技术串进 `memories_fts MATCH ?` 安全无语法错。
   - `scripts/accept-goldset.mjs`（20 条样本，100% 门槛，L208-262 含 2 条源码正则断言）。

---

## §A. `v1.18.0` 方案：`web_fetch` 本地直连经 `outbound.ts`

### A.1 `core/outbound.ts` 新增 `minRing` 强公网护栏

1. `OutboundContext`（L37-48）增 `minRing?: 0 | 1 | 2`（缺省 `undefined`，现有 Ollama/本地模型调用零变化）。
2. 当 `ctx.minRing !== undefined` 时：
   - **代理前/直连前字面量硬拦截**：直接调用 `classifyAddressRing(parsedUrl.hostname)`（覆盖 `127.0.0.1`、`[::1]`、`::ffff:127.0.0.1`、整数 `2130706433`、十六进制 `0x7f000001`、`169.254.169.254`、`10.x`/`192.168.x`、`localhost`、单标签主机及 `.local`/`.lan`/`.internal`）；若 `< ctx.minRing` 立即抛 `OutboundError('TARGET_RING_BLOCKED')`；
   - **直连模式（含 `forceDirect: true`）全跳 DNS 守卫**：设 `floorRing = Math.max(floorRing, ctx.minRing)`，在 `redirects === 0` 时同样绑定 `makeRingGuardedLookup(floorRing)` 单链 Agent（校验 DNS 返回全部 IPv4/IPv6 均 `>= floorRing`，并延续至 `redirects = 1..5`），彻底封死 hop-0 SSRF 与 DNS Rebinding；
   - **代理信任模型显式化**：走配置代理时无法在本地校验代理侧 DNS 解析结果——由设置页 `localFetchForceDirect?: boolean` 开关供用户自选（勾选则传 `forceDirect: true` 保证全跳本机 DNS 三环校验；不勾则走全局代理并在 UI 明示「经代理抓取时，域名防内网依赖代理侧出站规则，本机仍硬拒显式私网 IP」）。

### A.2 流式限字节（防压缩炸弹）、64 KiB 字符集嗅探与有限状态 HTML 清洗

1. **配置与工具就绪**：`search.config` 增 `fetchMode?: 'api' | 'local'`（默认 `'api'`）与 `localFetchForceDirect?: boolean`（默认 `false`）；`webToolsIfReady()`（`websearch.ts:393-395`）按 `web_search` 与 `web_fetch` 独立判定就绪（`fetchMode === 'local'` 时无需搜索 Provider 即可单独开放 `web_fetch`）。
2. **抓取调用（内联对象字面量过 AST C6）**：
   ```ts
   const res = await outboundFetchWithCleanup(
     targetUrl,
     {
       method: 'GET',
       headers: {
         Accept: 'text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.1',
         'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
         'User-Agent': 'PodChat-WebFetch/1.0',
       },
       signal,
     },
     {
       purpose: 'web_fetch',
       minRing: RING_PUBLIC,
       forceDirect: Boolean(cfg.localFetchForceDirect),
       timeoutMs: cfg.timeoutMs,
     },
   );
   ```
   - 校验状态码（非 2xx 取消 body 报错）与 MIME 白名单（`text/html`、`application/xhtml+xml`、`text/plain`、`application/json`、`application/xml`、`text/xml`、`text/markdown`；拒绝图片/PDF/二进制流并立即 `body.cancel()`）；
   - **解压后流式字节硬上限（`MAX_FETCH_BYTES = 2 * 1024 * 1024`）**：经 `res.body.getReader()` 逐 chunk 累积（undici 自动解压后的数据流在此计字节，**天然挡住高压缩比 gzip/br 炸弹！**），一旦 `totalBytes > MAX_FETCH_BYTES`，截取至恰好 `2 MiB` 并立即调用 `await reader.cancel()` 切断底层连接；
   - **字符集嗅探（64 KiB 窗口）**：优先响应头 `Content-Type` `charset=`；否则在已读字节前 **`65_536` 字节**（`latin1` 视图）中匹配 `<meta charset="...">` / `http-equiv="content-type"`；送入 Node 24 内置 full-ICU `new TextDecoder(label, { fatal: false })`（非法 label 捕获回落 `'utf-8'`）。
3. **有限状态 HTML 清洗器（新增 `apps/server/src/core/html-extract.ts`）**：
   - `text/plain` / `text/markdown` / `application/json` / `application/xml` 直接规范换行截断 6000 字；
   - `text/html` / `application/xhtml+xml`：采用**单遍字符状态机（无回溯正则）**处理 `TEXT` / `TAG_OPEN` / `TAG_ATTR_QUOTE` / `COMMENT(<!--...-->)` / `RAW_SKIP(<script>/<style>/<noscript>/<template>/<svg>/<iframe>)` 状态：
     - 跳过 `nav`/`footer`/`aside` 噪音容器并准确维护嵌套深度；
     - 同步记录 `<title>` 与主内容区间（若 `<article>`/`<main>` 有效纯文本 ≥ 200 字且占全文 ≥ 25% 则取主内容，否则取 `<body>`）；
     - 块级标签换行、`<li>` 转 `- `、`<td>`/`<th>` 转 ` | `、`</tr>` 换行；
     - 解码命名与十进制/十六进制数字 HTML 实体 → 折叠多余空行 → 截断 6000 字；
   - 写入 `cost_ledger` 记 `cost_rmb = 0`（标 `mode: 'local'`），下游 `tool-loop.ts` 保持截断 4000 字 + 100% `wrapUntrusted` 围栏。

---

## §B. `v1.18.1` 方案：`memory_search` 切词修复（`apps/server/src/core/memory.ts:618-663`）

1. **复合技术串预提取**：按标点拆块前先提取版本号与带点技术串（如 `v1.13.1`、`outbound.ts`），作为高优先级 key（已核实 `memory.ts:727` `ftsLiteral` 保障 FTS5 安全查询）。
2. **ASCII / CJK 分类切分**：
   - **ASCII 段**：去单字符与极高频英文停用词，保留完整词原文（小写）+ 驼峰拆分出的子词（≥ 2 字符），**禁止 4/3/2 滑窗切片**；
   - **CJK 段**：沿用去中文停用词 + 4/3/2 滑窗，但每个段独立成桶。
3. **按块轮询公平配额（Round-Robin，`limit = 16`）**：先轮流取每段第 1 个主 key，再取第 2 个、第 3 个，杜绝首块吃干配额。
4. 同步校验 `scripts/accept-goldset.mjs:208-262` 的 2 条 `memory.ts` 源码断言不削弱约束。

---

## 4. 迁移 / 回滚

- **迁移**：两版均维持 schema v14；`search.config` 缺省 `fetchMode` 回落 `'api'`。
- **回滚**：`web_fetch` 切回 `'api'` 秒级退回；`memory.ts` 回退 `extractKeys` 即还原旧切词。

---

## 5. 验收标准

### 5.1 `v1.18.0` 联网套件（新增 `scripts/accept-web-fetch-local.mjs`，预计 18 项）

1. **全形态 hop-0 SSRF 硬拦截**：请求 `127.0.0.1`、`[::1]`、`::ffff:127.0.0.1`、整数 IP `http://2130706433/`、十六进制 `http://0x7f000001/`、`169.254.169.254`、`localhost`、`foo.local` → 全部抛 `TARGET_RING_BLOCKED`，本机 mock server 命中计数 **=== 0**。
2. **DNS 重绑定与重定向降环拦截**：① 注入测试 lookup 首次返公网 IP、第二次返 `127.0.0.1` → 拦截 `TARGET_RING_BLOCKED`；② 302 跳转内网 → 拦截 `REDIRECT_TO_LOCAL_BLOCKED`。
3. **代理模式下显式私网拦截 & `forceDirect` 开关**：起本地可观测 HTTP 代理桩，① 经代理请求 `http://127.0.0.1/...` 在进代理前即被本机硬拒（代理桩命中 **=== 0**）；② 勾 `localFetchForceDirect: true` 后请求公网测试桩确认不经代理直连。
4. **2 MiB 流式截断 & gzip 炸弹熔断（可量化断言）**：① 持续吐 6 MiB 原始 HTML → 断言客户端返回字节 `<= 2 MiB` 且服务端侧流收到提前关闭（未吐满 6 MiB）；② 构造高压缩比 gzip（压缩体 ~20 KB，解压后 10 MiB）→ 断言解压后实际缓存字节严格 `<= 2 MiB` 且流提前取消。
5. **MIME 白名单与 64 KiB GBK 嗅探**：① `image/png`/`application/pdf` 立即拒收；② GBK 网页把 `<meta charset="gb18030">` 放在 20 KiB 注释之后 → 准确解码中文零乱码。
6. **状态机 HTML 清洗（含畸形输入）**：测属性含 `>`（`<div title="a>b">正文</div>`）、未闭合 `<script>`、嵌套 `<nav>`、HTML 注释内藏标签与表格 `<td>A</td><td>B</td>` → 不崩溃、无脚本残留、保留正文与表格行。
7. **`UNTRUSTED` 围栏 + `cost_ledger` 0 元 + AST C6**：走 `tool-loop` 校验必带 `UNTRUSTED` 围栏、`cost_ledger` 记 `cost_rmb === 0`、无搜索 Provider 时 `local` `web_fetch` 独立就绪、`accept-outbound.mjs` C1~C6 全绿。

### 5.2 `v1.18.1` 记忆套件（扩展 `scripts/accept-goldset.mjs`，20 → 28 项）

1. **原 20 条零退化**：20/20 全绿（含负例率 ≥ 20%、RRF 与既有源码校验）。
2. **新增 8 条英文/混合用例（收紧至 Top-1 命中）**：
   - `extractKeys` 单元测试：`outboundFetch` 含 `outboundfetch`/`outbound`/`fetch` 且不含 `utbo`；`application_default_credentials` 同时含 `application`/`default`/`credentials`；`v1.13.1` 含 `v1.13.1`；
   - 端到端写入含 `outboundFetch`、`application_default_credentials`、`v1.13.1`、`core/outbound.ts`、中英混排日志的记忆 → 查各关键词（含 `.`/`-` 经 `runFts` `ftsLiteral` 不报错）均 **Top-1** 精准命中；
   - 新增 2 条高混淆英文负例（如共享部分字母但词义无关的 `outageFlag`、`credential_store_v2`）命中为空，证明无误召回。
     - **v1.17.1 实施注记（2026-12-23）**：`credential_store_v2` 与 `application_default_credentials` 的合法子词 `credential` 共享子串，FTS trigram 会命中——不能当 0 命中负例；实际改用 `credible_store_v2`（共享 `cred` 片段、词义无关），`outageFlag` 保留。

---

## 6. 开放问题（待评审 & 六月拍板）

1. **Q1（与总纲 Q6 联动）**：`web_fetch` 本地直连首版默认维持 `'api'`（手动切 `'local'`）；存在全局代理时默认走代理（弹信任提示 + 提供「本地抓取强制直连」开关）；本地模式写入 `cost_ledger` 记 `0 元`——三项默认值是否均认可？
   - **默认建议**：全部按上述默认执行。
2. **Q2**：确认 `v1.18.0`（联网 `web_fetch`）与 `v1.18.1`（`memory_search` 切词）拆成两小版，且本轮砍掉 `SearchProviderDriver` 与搜索去重？
   - **默认建议**：是。

---

## 7. 变更记录

- **v1（2026-12-20 04:26 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:14 · by 知鱼）**：按首轮三方评审全部阻塞项修订，**§0.1 / §0.2 / §1 / §2 / §A / §B / §5 / §6 同步**：① 拆为两小版并砍掉过早的 `SearchProviderDriver` 与去重；② 核实 `outbound.ts:371-384` `classifyAddressRing` 全形 IP 覆盖并显式化代理信任边界（UI 警告 + `localFetchForceDirect` 开关）；③ 字符集嗅探窗提至 64 KiB、2 MiB 硬熔断覆及 gzip/br 解压流、HTML 清洗升级为单遍有限状态机；④ 明确本地 `web_fetch` 写 `cost_ledger` 记 0 元；⑤ 核实 `memory.ts:727` `ftsLiteral` 并把新英文黄金集收紧至 Top-1 命中 + 高混淆负例。
- **v2.1 定稿（2026-12-20 12:55 · by 知鱼）**：按六月 A1/A6 拍板定稿，目标版本号由原 `v1.18.0`/`v1.18.1` 提前为 **`v1.17.0`（`web_fetch` 本地直连）与 `v1.17.1`（`memory_search` 切词）**，正文中原 `v1.18.0`/`v1.18.1` 标号均对应 `v1.17.0`/`v1.17.1`；全部方案按默认定稿。
- **v2.2 实施注记（2026-12-23 · v1.17.1 落地）**：§5.2 负例 `credential_store_v2` 按实测改为 `credible_store_v2`（`credential` 是 `application_default_credentials` 的合法子词，trigram 子串必命中）；实现上复合技术串预提取后从正文抹掉（`v1.13.1` 不再切出 `v1`/`13`），下划线仍按分块符（`application` / `default` / `credentials` 各自成桶）；`accept-goldset` 30 → 42 项（GOLD 20 → 28：+6 英文/混合正例 Top-1、+2 负例；+4 条 `extractKeys` 单测，含 Round-Robin `limit=4`）。
