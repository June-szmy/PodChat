# v0.17.0 · 改一个文件不用重写全文（stat / append_file / if_match + 审计列表）

> by 知理 · 2026-11-23 · 设计稿 `docs/design/DESIGN-v0.17-files2-draft.md`（v2，三人评审 18 条并入）
> **无 schema 变更**（`/api/health` 的 `design` 到 v0.17.2 才一起跳；schema 仍 v10）

## 0. 一句话

agent 以前只能整篇覆盖写文件：改一行 = 重写全文，长文一改就撞输出上限。
这一版给它 `stat`（看现状 + 拿 sha256）、`append_file`（只追加）、`if_match`（带版本号写）——
外加一个「它到底动过哪些文件」的审计列表（日志从 v0.14 起就在写，一直没人看）。

## 1. 三个工具 + 一个参数

| 工具 | 做什么 | 关键决定 |
|---|---|---|
| `stat(path)` | 看一个文件的现状：`size / mtime / lines / hash / kind / encoding` | hash 是**sha256 全文**；>16MiB 不算 hash 与行数（明说，不静默给空） |
| `append_file(path, content, if_match?, raw?)` | 往**已有**文件末尾追加 | 不建文件（`not_found` 引导用 `write_file`）；默认补换行；单次 1MB |
| `write_file(path, content, if_match?)` | 老工具，多一个可选参数 | 不匹配 → `conflict` |
| `delete_file(path, if_match?)` | 同上 | 「删错版本」也能防 |

`read_file` 的返回头也带上了 `sha256` —— 实际干活都是「先读再改」，头里顺手给能省一整轮 `stat`。

## 2. 六条定死的口径

### ① hash 用 sha256 全文，不用 mtime

FAT32 的 mtime 精度是 2 秒，同一秒里连写两次分辨不出来；NTFS 也不保证「同尺寸覆盖一定更新 mtime」。
内容是唯一不会撒谎的东西。v0.14 的 `slice(0,16)` 作废 —— 那时候 hash 只是索引标识，
没人拿它当版本号；`if_match` 改变用途之后，截短就是拿 64 bit 赌版本唯一性。

**一处实现**：`sha256Hex()`，stat / read / write / append / if_match 全调它。验收断言三处一致。

### ② `if_match` 不匹配 = `conflict`，文案要能让人自救

`「self/notes/a.md 在这次读之后被改过（或已经不存在了）。先 stat（或 read_file）看一眼现在的 hash，再决定怎么改」`

带 `if_match` 但文件不存在，也是 `conflict` —— 不是「悄悄建一个」。这条单独立了用例。

### ③ TOCTOU：按路径的进程内锁，而且锁是真起作用的

「校验 → 写」中间只要有一次 `await`，两个并发写就会**都读到旧 hash、都通过校验、都写成功** ——
校验等于没有。所以：

- `withPathLock(归一化虚拟路径)` 把「校验 → 配额 → 落盘」圈在同一个临界区；
- 写盘走 `fs.promises`（异步），锁才是**承重的**：去掉它，两个并发写都成功。

★ **变异验证过**：临时把 `withPathLock` 改成直接 `fn()`，`accept-file-edit` 的
「两个并发 if_match 写只有一个成功」立刻变红（成功 2 个）。删掉断言或删掉锁，都能在测试里看见。

**边界**：这把锁只管**本进程**。单实例由启动器（v0.16）保证；同时开两个 PodChat 进程写同一个文件
不在保护范围内 —— 写进代码注释，也写进规格 §29.14.1。

### ④ append 默认补换行 + `raw:true`

模型忘换行的概率，远高于「要追加半行」的需求。判断看的是**最后一个字节**（不是解码后的字符串）：

- 文件末尾不是 `\n` → 先补一个，`addedNewline: true`；
- `raw: true` → 不补；
- 空文件 / 末尾已经是 `\n` → 不补。

### ⑤ append 不建文件；而且**原文件不是 UTF-8 就拒**

追加写进去的是 UTF-8 字节。原文件要是 GBK，追加完就是「前一半 GBK + 后一半 UTF-8」，
两边都解不干净 —— 这是**静默损坏**，不是报错。所以宁可拒绝，让模型改用 `write_file` 重写整篇。

（这条不在设计稿里，是实现时发现的口子：设计稿只说「追加」，没说「追加到非 UTF-8 怎么办」。）

### ⑥ append 算进每轮写预算

`takeWrite()` 照走：单次 1MB、每轮 1MB / 20 次操作。不然「整篇写有预算、追加没有」就是一条绕过闸的路。

## 3. 审计列表（设置 → 数据）

- 后端：`GET /api/audit?agent=&op=&since=&before=&limit=`，**只读**，读 `data/audit/files.jsonl` **尾部 4MB**
  （和发布区归属判定同一个窗口，见 `publish.ts`）。
- ★ **`since` 早于窗口 = 结果一定不全**：返回 `sinceOutOfRange` + `message`，界面上显示「审计只保留了最近 4MB…这次的结果不全」。
  千问评审点的那条：筛旧日期**静默不全**比报错更坏。
- 首行半截（从中间切开）**丢掉**，不算「一条坏记录」—— 坏行跳过，但计数别被它带偏。
- 前端：设置 → 数据 →「文件审计」；可按 agent / op / 时间筛、可翻页（`before`）；**不做回滚/撤销**；不自动清。
- 新增 op：`append` / `grep`（v0.17.1）/ `pdf`（v0.17.2）。

## 4. 改了哪些文件

| 文件 | 改了什么 |
|---|---|
| `apps/server/src/core/files.ts` | `sha256Hex` / `statFileOp` / `appendFileOp`(+Async) / `if_match`（write / delete）/ `withPathLock`；`ReadResult.hash` 改成全文；pdf 走 `readFileOpAsync`；错误码加 `conflict` 与 6 个 pdf 码 |
| `apps/server/src/core/filetools.ts` | 三个新工具的 schema 与执行；`runFileTool` 变 async；模型侧渲染带 sha256 |
| `apps/server/src/core/audit.ts` | **新**：尾部读取 + 过滤 + 「不全」判定 |
| `apps/server/src/api/routes.ts` | `GET /api/audit`、`GET/DELETE /api/pdf-cache`（v0.17.2） |
| `apps/server/src/core/context.ts` | 静态段那句工作区说明补上新工具（一句话，别撑爆） |
| `apps/web/src/components/Settings.tsx` | 设置 → 数据：文件审计表 +（v0.17.2）pdf 缓存 |
| `apps/web/src/lib/api.ts` | `audit()` / `pdfCache()` / `clearPdfCache()` |
| `apps/server/src/config.ts` | `ensureDirs` 多一个 `pdfCache` |

## 5. 验收

新增 `scripts/accept-file-edit.mjs`（41 项）+ `scripts/accept-audit.mjs`（28 项）；
`accept-files.mjs` 从 54 项扩到 65 项（新工具注册、真服务调用、过期 `if_match`、审计留痕）。

阴性用例（这套的含金量全在这）：
- 过期 hash 写 → `conflict` 且**文件内容没变**（不是「报了错还是写了」）；
- append 到不存在的文件 → `not_found` 且**磁盘上真的没有它**；
- GBK 文件 append → 拒，且文件仍是 4 字节（没被写坏）；
- 并发两个 `if_match` 写 → 只有一个成功，落盘的是赢家那份；
- `since` 越窗 → `sinceOutOfRange` + 文案里有「不全」；
- 界面接线：`Settings.tsx` 里有「文件审计」并真的调 `api.audit`（不是只有接口）。

## 6. 诚实边界

- **`if_match` 防的是「我不知道文件变了」，不是「别人不能改」**：不带 `if_match` 的写照样覆盖。
- **审计只读尾部 4MB**：更早的记录要翻 `data/audit/` 的归档文件（10MB 轮转），界面上会明说。
- **`stat` 对 >16MiB 的文件不给 hash**：读一遍 16MB 对一次 UI 操作来说不划算，明说「未算」。
- 全绿仍然只证明「已写的断言都过了」；覆盖度看 `docs/reference/RISK-ASSERTIONS.md`（这次加了 #34~#38 的回填）。

by 知理 · 生成于 2026-11-23
