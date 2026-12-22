# CHANGELOG · v1.17.0

> 发布日期：2026-12-22 · schema **v14**（不变，零新增 npm 依赖）· by 知鱼
> 定位：R6a `web_fetch` 本地直连（经 `core/outbound.ts` 的强公网护栏 + 解压后 2 MiB 流式限字节 + 64 KiB 字符集嗅探 + 单遍字符状态机 HTML 正文提取 + 0 元账本）
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md`](../design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md)（§A，v2.1 定稿；六月 A1 提前至 v1.17.0、A6 按默认拍板）

---

## 一句话

**为 `web_fetch` 增加经 `core/outbound.ts` 的本地直连抓取模式（默认仍走搜索 Provider 的 `/tools/fetch`，设置页一键切换）：`OutboundContext` 新增 `minRing?: 0 | 1 | 2` 强公网护栏与 `TARGET_RING_BLOCKED`，hop-0 字面量硬拒、直连全跳 per-chain guardedLookup 且 `floorRing` 至少抬到 `minRing`；新增 `core/html-extract.ts` 单遍字符状态机（6000 字、主内容选择、跳过脚本与噪音）；本地抓取对解压后流做 2 MiB 硬截断并 `reader.cancel()`，字符集按响应头 > 前 64 KiB meta > utf-8 判定，仅收 7 种文本 MIME，成功以 `recordZero` 写一行 0 元 `cost_ledger`；`GET /api/search` 增 `searchReady` / `fetchReady` / `fetchViaProxy`，设置页补「网页抓取方式」两档、代理信任警告与「本地抓取强制直连」勾选；全量验收 156 套 / 4919 项全绿。**

---

## 六月原话 / 开工确认

- 六月原话：「那准备1.17吧」→ 核定开工前报告后回复「就按这个流程来试试吧，先开工吧」。
- 流程：按六月定的「每小批派一个新子代理，根会话只指挥 + 核验」跑了 **3 批**（批 1 11 项 → 批 2 22 项 → 批 3 26 项）。

---

## 一、逐项做法与边界

### 1. 出站层强公网护栏（`apps/server/src/core/outbound.ts`）
- **`minRing`**：`OutboundContext` 新增 `minRing?: 0 | 1 | 2`（缺省 `undefined`，既有 Ollama / 本地模型调用零变化）。设定后，发起前按 URL 字面量调用 `classifyAddressRing(hostname)` 硬拒低于 `minRing` 的目标，抛 `OutboundError('TARGET_RING_BLOCKED', retryable: false)`；代理模式同样在进代理前拒。覆盖回环、IPv4 映射 IPv6、整数/十六进制 IP 与 `localhost` / 单标签主机 / `.local` / `.lan` / `.internal`。
- **直连全跳守卫**：`minRing` 直连时 hop-0 也使用 per-chain 一次性 Agent 的 `makeRingGuardedLookup`（原先 hop-0 用共享 `getDirectAgent()`）；`floorRing` 初值取 `ctx.minRing` 并在跳转中只增不减，保证至少 `minRing`。`makeRingGuardedLookup` 增可选错误工厂：默认仍造 `PODCHAT_SSRF_BLOCKED`，minRing 路径造 `PODCHAT_TARGET_RING_BLOCKED`。
- **安全失败映射**：`extractSafeFailureSummary` 把 `PODCHAT_TARGET_RING_BLOCKED` 映射为 `TARGET_RING_BLOCKED`（`retryable: false`，消息「目标地址位于受限地址段，禁止访问」），仍按既有白名单脱敏，不暴露原始 URL / 凭据。

### 2. 本地抓取主链（`apps/server/src/core/websearch.ts`）
- **配置**：`SearchConfig` 增 `fetchMode?: 'api' | 'local'`（默认 `'api'`）与 `localFetchForceDirect?: boolean`（默认 `false`）；`readSearchConfig` / `writeSearchConfig` 做规范化，旧配置缺字段回落 `api` / `false`，非法值同样归一，不迁 DB。
- **调用链**：`fetchPage` 在 `fetchMode === 'local'` 时走独立 `fetchPageLocal`：`outboundFetchWithCleanup` + `minRing: RING_PUBLIC` + `forceDirect: Boolean(cfg.localFetchForceDirect)` + `timeoutMs`（内联对象字面量，过 `accept-outbound` 的 AST C6）；异常一律转 `{ ok: false, error }`，不抛到 turn 层。
- **状态码与 MIME**：仅接受 2xx；MIME 白名单 **7 种**：`text/html`、`application/xhtml+xml`、`text/plain`、`application/json`、`application/xml`、`text/xml`、`text/markdown`。非 2xx、缺正文、非白名单（如 `image/png` / `application/pdf`）均取消 body 并返回错误。
- **解压后 2 MiB 硬截断**：`res.body.getReader()` 逐 chunk 累计（undici 自动解压后的字节），到 `MAX_FETCH_BYTES = 2 * 1024 * 1024` 即截到恰好 2 MiB 并 `await reader.cancel()`；异常路径也 cancel 活动 reader。6 MiB 原始流与 gzip 炸弹都只读入至多 2 MiB。
- **字符集**：响应头 `Content-Type` 的 `charset` 优先 → 前 **64 KiB** 的 `<meta charset>` / `http-equiv="content-type"` 嗅探 → 回落 `utf-8`；用 `TextDecoder(label, { fatal: false })`，非法 label 回落 utf-8。
- **正文**：`text/html` / `application/xhtml+xml` 走 `extractHtml`（6000 字），其余文本走 `normalizePlainText`（规范换行、6000 字）；无正文返回错误。
- **0 元账本**：仅成功抓取后 `recordCost({ kind: 'search', tokensIn: 0, tokensOut: 0, cost: 0, recordZero: true, detail: "fetch mode: 'local' <URL 前 60 字符>" })`；返回 `cost: 0`，失败不落账。
- **工具就绪**：`webToolsIfReady()` 中 `enabled` 仍是总闸（关了即一个都不给）；`searchReady` 仍要求 enabled + `provider_id` + 存在 provider；local 模式下 `web_fetch` 独立就绪（enabled 即可），api 模式沿用 `searchReady`。`web_fetch` 描述改为「返回正文纯文本，最多 6000 字」。

### 3. 单遍字符状态机 HTML 正文提取（新增 `apps/server/src/core/html-extract.ts`）
- **五态单遍扫描**：`TEXT` / `TAG_OPEN` / `TAG_ATTR_QUOTE` / `COMMENT` / `RAW_SKIP`，不用嵌套正则；正确处理属性内 `>`、注释里藏标签、未闭合标签与未闭合脚本。
- **跳过什么**：`RAW_SKIP` 跳过 `script` / `style` / `noscript` / `template` / `svg` / `iframe`；`nav` / `footer` / `aside` 维护嵌套深度整体跳过；`title` 单独保留。
- **主内容选择**：记录 `<article>` / `<main>` 与 `<body>` 文本；主内容有效纯文本 **≥ 200 字且 ≥ 全文 25%** 才取主内容，否则回退 `<body>`。
- **排版与解码**：块级标签换行、`<li>` 前加 `- `、`<td>` / `<th>` 之间加 ` | `、`<tr>` 换行；解码命名与十进制/十六进制实体；折叠多余空行；`MAX_EXTRACT_CHARS = 6000`。导出 `decodeEntities` / `normalizePlainText` / `extractHtml` / `MAX_EXTRACT_CHARS`。
- **边界**：这是面向网页正文的简化清洗器，不是完整 HTML5 parser（见 KNOWN-ISSUES）。

### 4. 0 元账本开关（`apps/server/src/core/cost.ts`）
- `LedgerEntry` 新增 `recordZero?: boolean`（缺省 false）：旧行为不变，0 token 且 0 元的空记账不落行；只有显式 `recordZero: true` 才落一行。本版唯一调用点是 local `web_fetch` 成功路径（0 tokens / 0 元 / detail 标 `fetch mode: 'local'`）。
- 失败、被拒、非 2xx、非白名单 MIME 不落账；既有计费与 unpriced 口径不变。

### 5. 就绪口径、API 与前端设置（`api/routes/chats.ts` / `api.ts` / `SearchTab.tsx`）
- `GET /api/search` 新增 `searchReady` / `fetchReady` / `fetchViaProxy`；`ready` 保持旧口径（`enabled && provider_id && provider` 存在，等价 `searchReady`）。`fetchReady = enabled && (fetchMode === 'local' || searchReady)`；`fetchViaProxy` 仅在 local、未勾「本地抓取强制直连」且当前 `web_fetch` 路由会走代理时为 true。
- `PUT /api/search` 白名单纳入 `fetchMode` / `localFetchForceDirect`（fetchMode 非 `'local'` 归一 `'api'`，布尔归一），交给 `writeSearchConfig` 规范化并持久化。
- `apps/web/src/lib/api.ts` 的 search 类型补两个配置字段与三个就绪字段；`SearchTab.tsx` 新增「网页抓取方式」两档（api：搜索 Provider 的 `/tools/fetch`、按次计费；local：本地直连、0 元、记 cost_ledger）、local 下「抓取已就绪 / 未就绪」、`fetchViaProxy` 时的代理信任警告原文「经代理抓取时，域名防内网依赖代理侧出站规则，本机仍硬拒显式私网 IP。」与「本地抓取强制直连」勾选；搜索就绪徽章改用 `searchReady`。
- `docs/reference/CONFIG.md` 已重生成（全局设置键 **24 → 26**，新增 `search.config.fetchMode` / `search.config.localFetchForceDirect`）。

### 6. 新增验收套件
- [`scripts/accept-web-fetch-local.mjs`](../../scripts/accept-web-fetch-local.mjs) **26 项**（W1~W26），已登记 `scripts/lib/suites.mjs`：全形 IPv4/IPv6 回环与元数据/内网字面量硬拒、本地形态主机、直连 DNS 守卫与 DNS 重绑定、302 降环、代理模式硬拒与 `forceDirect`、`minRing = RING_PRIVATE` 语义、2 MiB 流式截断与 gzip 炸弹、7 种 MIME 白名单、GBK 64 KiB 嗅探 / 头优先 / 非法 label、畸形 HTML 状态机与主内容选择、0 元账本 `recordZero`、SearchConfig 规范化、工具独立就绪、UNTRUSTED 围栏、失败语义、`/api/search` 三字段口径、设置页源码与工具描述。

---

## 二、验收与手测状态

- **新增专项套件**：[`scripts/accept-web-fetch-local.mjs`](../../scripts/accept-web-fetch-local.mjs) **26 项**（先红后绿：批 1 先红 0/11 → 11/11，批 2 先红 11/22 → 22/22，批 3 26/26）。
- **全量并行验收**：`node scripts/accept-parallel.mjs` 实测 **156/156 套 / 4919/4919 项全绿**（用时 **485.4s**），`accept-count` **0 漂**，`check-promises` **0 新增违规**，`npm run typecheck` **0 错**，`npm run build` 通过。

### 关键回归实测表

| 套件 | 实测结果 | 套件 | 实测结果 |
|---|---|---|---|
| `accept-web-fetch-local` | **26/26** | `accept-websearch` | **32/32** |
| `accept-provenance` | **41/41** | `accept-cost` | **52/52** |
| `accept-outbound` | **27/27** | `accept-settings-split` | **24/24** |
| `accept-v113-ui-and-small` | **18/18** | `accept-config-doc` | **10/10** |

- **本机 `dist` 冒烟**：`dist` 已重启，跨命令复验 `http://127.0.0.1:2333/api/health` 为 **`v1.17.0` / `schema v14` / `pid 71160`**；Vault 已解锁（`locked: False`，providers **8**）；实测 `GET /api/search` 返回 `fetchMode: 'api'`、`localFetchForceDirect: false`、`ready: true`、`searchReady: true`、`fetchReady: true`、`fetchViaProxy: false`。
- **手测（headless Chrome，隔离窗口，不碰用户窗口）**：
  - 打开 PodChat → 设置 → 联网搜索：「网页抓取方式」区正常渲染，两档单选 api / local 可见；
  - 点「本地直连（0 元，记 cost_ledger）」→ 保存成功，`GET /api/search` 实测 `fetchMode=local`、`fetchReady=true`；界面显示「抓取已就绪 / 本地模式不需要搜索 Provider。」与「本地抓取强制直连」勾选；
  - 勾选「本地抓取强制直连」→ `localFetchForceDirect=true` 落盘；取消后切回 api → 原配置完全恢复（`enabled=true`、`provider_id=p_mwno617d`、`maxResults=8`、`needContent=true`、`maxCallsPerTurn=5`、`timeoutMs=20000`、`fetchMode=api`、`localFetchForceDirect=false`）；
  - 截图证据：`tmp/ui-check-local.png`；
  - **代理警告分支未实机触发**：实测环境无全局代理，故「经代理抓取时…」警告的实机视觉未出现（隔离套件 W23 已断言 `fetchViaProxy=true` 的 API 字段，W25 已断言文案存在）。
- **未完成 / 待批准项**：
  - v1.17.0 已提交推送至 `origin/main`（`b208400` / `e0d2454` / `231c693` / `750b85c`）；已打包签名并发布 GitHub release `v1.17.0`（只挂 zip；发布目录 `backups\release\v1.17.0\`，zip **80,024,591 B（76.3 MB）/ 3311 文件**，sha256 `861141708ce7768444d938cb3aff32dc28bb94c7c5cded818408cb6979f362d9`，验签通过，便携包 33/33）；
  - `remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 合并待六月点头；
  - 工作区历史未提交文件继续保持原状。

---

## 三、升级与回滚说明

- **无数据库迁移**：维持 schema **v14**，零新增 npm 依赖；`search.config` 缺 `fetchMode` 时回落 `'api'`，旧配置与工具就绪口径在默认档无变化。
- **默认仍是 api**：`fetchMode` 默认 `'api'`，继续走搜索 Provider 的 `/tools/fetch`；升级后不切设置就维持原行为。
- **回滚**：设置页把「网页抓取方式」切回 api（或 `PUT /api/search` 传 `fetchMode: 'api'`）即回到原计费抓取，无需重启或改库；`localFetchForceDirect` 仅在 local 下生效。
- **代理信任边界**：local 且未勾「本地抓取强制直连」时，域名解析在代理侧，本机只对显式私网 / 回环字面量前置硬拒；需要本机全跳 DNS 三环校验时勾选「本地抓取强制直连」。
