# CHANGELOG · v1.17.1

> 发布日期：2026-12-23 · schema **v14**（不变，零新增 npm 依赖）· by 知鱼
> 定位：`memory_search` 切词修复（`extractKeys` 重写：复合技术串预提取 / ASCII 原词 + 驼峰 / CJK 分桶 / 按段轮询配额）
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md`](../design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md)（§B，v2.1 定稿 + v2.2 实施注记）

---

## 一句话

**重写 `extractKeys`：先预提取版本号与带点技术串（`v1.13.1`、`core/outbound.ts`）各自成桶排最前并从正文抹掉；ASCII 段保留完整原词（小写）+ 驼峰子词（≥2 字符），去单字符与高频英文停用词，不再做 4/3/2 滑窗；CJK 段沿用去中文虚词 + 4/3/2 滑窗并每段独立成桶；最后按段轮询分配关键词配额（`limit` 默认 16、`retrieve` 传 12 即 12）。`retrieve` 不动、schema v14 不变；`accept-goldset` 30 → 42 项（GOLD 20 → 28：6 条英文/混合正例 Top-1 + 2 条高混淆负例，4 条 `extractKeys` 单测），全量 156 套 / 4931 项全绿。**

---

## 六月原话 / 开工确认

- 六月原话：「准备继续开发podchat。顺带几个小问题：…」→ 答完两个小问题并交开工前报告后回「小问题记todo吧，后面单独做一轮优化。开工吧」。
- 两个小问题（消息时间戳进 prompt / 会话标题更显眼）已记 `todo/TODO.md`「待排」，不在本版范围。
- 本版只派 1 个实现子代理（v1171-impl）改 `memory.ts` + `accept-goldset.mjs`，根会话核 diff、重跑断言。

---

## 一、逐项做法与边界

### 1. `extractKeys` 重写（`apps/server/src/core/memory.ts`）

- **复合技术串预提取**：按标点拆块前先匹配版本号与带点技术串（`v1.13.1`、`outbound.ts`、`core/outbound.ts`），每个整串小写后各自成桶、排在所有普通段之前；随后把匹配区间从正文抹掉，不再切成 `v1` / `13` 这种碎片。转义仍由 `retrieve` 的 `ftsLiteral(term)` 负责，没有新增转义逻辑。
- **ASCII 段**：按非字母数字（含 `_`）分块后，每块保留完整原词小写 + 驼峰子词（`CAMEL_RE`，≥ `min` 字符、默认 2）——`outboundFetch` → `outboundfetch` / `outbound` / `fetch`；`application_default_credentials` → `application` / `default` / `credentials` 三桶。去单字符与 `STOP_EN` 高频英文停用词（a / an / the / and / of / to / …），**不再做 4/3/2 滑窗**。
- **CJK 段**：沿用 `STOP_N` 多字虚词 + `STOP_1` 单字虚词剥离与 4/3/2 滑窗，每段独立成桶。
- **按段轮询（Round-Robin）**：先轮流取每段第 1 个 key，再第 2 个……直到 `limit`（默认 16；`retrieve` 传 `limit: 12` 时按 12 生效）。`retrieve` 其它逻辑一字未动。
- **边界**：英文停用词表是固定小表；驼峰按 `CAMEL_RE` 拆（`ECONNRESET` 等全大写串保持整段）；`_` 仍按分块符；技术串只认带点的形态。

### 2. 验收扩展（`scripts/accept-goldset.mjs`）

- **GOLD 20 → 28**：+6 条英文/混合正例（`outboundFetch`、`application_default_credentials`、`v1.13.1`、`core/outbound.ts`、`排查日志 ECONNRESET`、`fetchWithRetry`），新增 `top1: true` 判据收紧到「第一条命中」；+2 条高混淆英文负例（`outageFlag`、`credible_store_v2`）必须 0 命中；原 20 条判据与 2 条 `memory.ts` 源码正则断言原样保留。
- **设计稿负例修正（v2.2 实施注记）**：设计稿举例的 `credential_store_v2` 与 `application_default_credentials` 的合法子词 `credential` 共享子串，trigram 会命中，不能当 0 命中负例 → 改用 `credible_store_v2`（共享 `cred` 片段、词义无关）。
- **+4 条 `extractKeys` 单元断言**（`spawnSync` 起 tsx 子进程加载 TS 源码，不改 `suites.mjs` 的 `tsx:false`）：3 条设计指定（`outboundFetch` / `application_default_credentials` / `v1.13.1`）+ 1 条 Round-Robin（`limit=4` 时首段不再吃干配额）。
- 套件总项 **30 → 42**（黄金集 28 条：阳性 20 / 阴性 8，阴性占比 29%）。

---

## 二、验收与实测

- **先红（只加断言、保留原实现）**：`accept-goldset` **35/42**，GOLD **26/28**。NG 7 条 = 2 条负例（`outageFlag`、`credible_store_v2`）+ 4 条 `extractKeys` 单测 + 黄金集通过率；6 条新端到端 Top-1 正例在旧实现下已是 OK（trigram 子串仍命中碎片），切词差异由单测 + 负例抓。
- **后绿**：`accept-goldset` **42/42**（GOLD 28/28）。
- **全量并行验收**：`node scripts/accept-parallel.mjs` 实测 **156/156 套 / 4931/4931 项全绿**（用时 435.6s），`accept-count` **0 漂**，`check-promises` **0 新增违规**，`npm run typecheck` **0 错**，`npm run build` 通过，`check-closeout` **14/14**。
- **关键回归全绿**：`accept-memory-grep` 34/34、`accept-recall` 34/34、`accept-p2a` 32/32、`accept-dedupe` 36/36、`accept-memfix` 20/20、`accept-memory-rules` 53/53、`accept-dbatch` 14/14。
- **本机 dist 冒烟**：dist 已重启，`http://127.0.0.1:2333/api/health` 为 `v1.17.1` / schema v14 / pid 29008，Vault 已解锁。
- **手测**：本版无 UI 改动；`memory_search` 用隔离服务 HTTP 端到端（accept-goldset）与 `extractKeys` 单测覆盖；未在 live 记忆上跑检索（避免写 hits / last_hit_at）。

---

## 三、升级提示与发版边界

- 无数据库 schema 变更（维持 schema **v14**），无需迁移；升级后 `memory_search` 直接生效。
- 已打包签名并发布 GitHub release `v1.17.1`（2026-12-23，只挂 zip；发布目录 `backups\release\v1.17.1\`，zip **80,027,236 B（76.3 MB）/ 3311 文件**，sha256 `8c08519eec22adbf79a898265e0de47b954415f2e5f083a68d54070e4f0c3a9d`，验签通过，便携包 33/33）；`D:\PodChat-remote` 仍停在 `v1.16.1-remote.1`（`3d3f464`），v1.17.0 / v1.17.1 合并待六月点头。
