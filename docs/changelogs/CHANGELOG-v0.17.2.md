# v0.17.2 · pdf 文本抽取：「合同.pdf」这个招牌用例终于通了

> by 知理 · 2026-11-23 · 设计稿 `docs/design/DESIGN-v0.17-files2-draft.md` §4
> **无 schema 变更**（缓存走文件，不建表）

## 0. 之前是什么样

pdf 能上传、能下载，但 `read_file` 一眼是二进制就拒 —— agent 对着一份合同只能说「这是二进制文件，不是文本」。
`read_attachment` 也一样。这一版补的是**读 pdf 里的字**。

## 1. 定死的口径

| 点 | 决定 | 理由 |
|---|---|---|
| 依赖 | `pdfjs-dist`（纯 JS） | 不破「零原生编译」 |
| 怎么引 | **运行时 `createRequire().resolve()` 找绝对路径交给 worker，不静态 import** | 静态 import 会把 9MB pdfjs 塞进 `dist/server.js`，而且 worker 文件路径打包后失效 |
| 触发 | `read_file` 读到 `.pdf`、`read_attachment` 读到 pdf 时惰性抽取；**上传口不改** | 解析失败不该让上传失败 |
| 执行 | worker 里跑，**串行** | 同时 3 个 200 页 pdf = CPU 打满，`/api/health` 会翻车 |
| CJK | cMaps / standard_fonts 全带 | 招牌用例就是中文合同 |
| 缓存 | `data/pdfcache/<内容hash16>-v<抽取器版本>-p<页数上限>.txt` | 版本或上限一改，旧缓存就是**错的**，不能复用 |
| 缓存清理 | 上限 200MB、LRU（按 mtime 淘汰）；设置 → 数据 可手动清 | 只增不减会吃满磁盘，本地应用没人盯着 data 目录 |
| 分页 | 抽出来的文本走 **read_file 同一套** offset / limit / 字节预算 | 200 页可能几百 KB，不分页第一次读就爆预算 |
| 上限 | 200 页 / 20MB | 超页数**只抽前 200** 并标 `truncatedPages`（不是拒收） |
| FTS | **不进** | 抽出来的文本质量参差（页眉页脚、断行），会污染检索（三票一致） |
| 错误 | 扫描件 / 加密件 / 坏文件**三套文案 + 三个错误码** | 「需要密码」和「没有文本层」是两回事：一个去解密，一个去 OCR |

## 2. 错误码与文案

| 码 | 什么情况 | 文案要点 |
|---|---|---|
| `pdf_encrypted` | `/Encrypt` 且拿不到密码（pdfjs 抛 `PasswordException`） | 「有密码（加密件），去掉密码再传，或者把关键段落贴给你」 |
| `pdf_no_text` | 能打开、但一页文字都没有（扫描件） | 「扫描件/图片型 PDF，没有文本层（**不是加密、不是坏文件**），要 OCR」 |
| `pdf_broken` | 结构坏了（`InvalidPDFException`） | 「结构坏了，重新导出一份」 |
| `pdf_too_large` | >20MB | 拆小一点 |
| `pdf_timeout` | 解析超 30s | 拆小一点，或者只发要用的那几页 |
| `pdf_unavailable` | 机器上没装 pdfjs-dist | 让老大重装依赖 |

★ 这三兄弟**各自留各自的错误码**（FileErrorCode 里加了 6 个 pdf 码），不许一律 `binary` ——
否则界面和验收都分不清「该去 OCR」还是「该去解密」。

## 3. 手搓的验收夹具（没有下载任何 pdf）

`scripts/lib/pdf-fixtures.mjs` 用最小 PDF 结构现造：

- `cjkPdf(text)`：Type0 + `STSong-Light` + **预定义 CMap `UniGB-UCS2-H`**，正文用 `<UTF-16BE hex>` 写。
  ★ 这条**正好验证 cMaps 没被裁**：cmaps 少了，抽出来就是空/乱码；
- `pagesPdf(n)`：n 页 ASCII 文本（验 200 页上限）；
- `scannedPdf()`：有页面、没有任何文本层；
- `encryptedPdf()`：trailer 里挂 `/Encrypt`（不需要真的加密内容 —— 验的是「错误文案能区分」）；
- `brokenPdf()`：连 PDF 头都没有。

文件按 latin1 写，整份 PDF 是纯 ASCII，xref 的字节偏移才算得准。

## 4. 实现时踩到的坑

### ① 页码行把「扫描件」伪装成「有文本」

第一版每页都先 push 一行 `[第 N 页]`。扫描件没有文字，但页码行让它「非空」→
`pdf_no_text` 永远不触发，扫描件被当成一份只有页码的合同。
修法：**整页没有任何非空文本就不输出页码行**，并用 worker 回报的 `hasText` 兜底判定。

### ② dist 起不来：`createRequire` 被声明两次

`build-dist.mjs` 的 banner 是 `import { createRequire } from 'node:module'`，
而 `pdftext.ts` 也 `import { createRequire }` → 打包后文件头两遍同名声明：

```
SyntaxError: Identifier 'createRequire' has already been declared
```

**所有验收都跑 tsx，一条都不会红**；只有 `node dist/server.js` 冒烟能抓到。
修法：banner 改成别名 `__createRequire`。这一条已经写进 `RISK-ASSERTIONS` 的口径里。

## 5. 验收（`accept-pdf.mjs` 29 项）

- 中文合同抽得出（含 `中文合同测试`）、页数 1/1；
- 缓存键含 `-v1-p200`、第二次 `cached:true`；
- `offset/limit` 作用在抽取后的行号上；
- 201 页 → `pages=200/201` + `truncatedPages`；21MB → `pdf_too_large`；
- 扫描件 / 加密件 / 坏文件**三种文案互不串味、三个码不同**；
- pdf 不产可检索正文块（`indexOneFile(...).chunks === 0`），同目录 `.md` 有块（阳性对照）；
- LRU 删旧的、手动清空、统计报数；
- 真服务：**用户上传的 pdf 附件**能被 `read_attachment` 抽出中文（招牌用例走的是这条路）、
  `self/*.pdf` 走 `read_file`、`GET/DELETE /api/pdf-cache`、设置页接线断言。

## 6. 诚实边界

- **不进 FTS**：想搜 pdf 里的字只能 `read_file` 抽出来看或 `grep_file` 搜（grep 只搜文本扩展名，`.pdf` 不在内）；
- **只抽文本层**：扫描件要 OCR（这版不做）；
- **表格会散**：pdfjs 抽的是文字流，Tab 结构的合同抽出来是「一行一行」，模型能读但排版信息没了；
- **串行抽取**：一份 200 页的大合同在解的时候，第二份要排队（有 30s 超时兜底）。

by 知理 · 生成于 2026-11-23
