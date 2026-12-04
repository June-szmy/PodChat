# v0.14.0 变更记录 · agent 文件能力

> 2026-11-21 · by 知理
>
> 从「agent 能不能读写文档」这个问句开始，中间过了**四轮千问评审**（`docs/design/DESIGN-v0.14-files-draft2.md` 是定稿第 4 版），
> 这一版把 v0.14 范围真正落了地。schema **v10**。

---

## 0. 一句话

**每个 agent 有自己的草稿纸（`self/`）、老大有一个只读的公开资料区（`shared/`），
读到的内容一律当数据不当指令，长回复写 md 发文件卡片。**

---

## 1. 落了什么

| 层 | 内容 |
|---|---|
| 沙盒 | `core/files.ts`：两个虚拟根、逐段净化、realpath 二次判定、配额、回收站、审计、编码回退 |
| 索引 | `core/fileindex.ts`：`files` / `file_chunks` / `file_text_fts`（schema v10），全文分块、生命周期绑定、`search_files` |
| 工具 | `core/filetools.ts`：`read_file` / `list_dir` / `search_files` / `write_file` / `delete_file` / `empty_trash` / `send_file` / `read_attachment` |
| 编排 | `turn.ts`：文件工具进工具循环、`send_file` 落 `kind='file'` 消息、读结果套 UNTRUSTED、长回复兜底、三态并集 |
| 上下文 | 静态段三条规矩（工作区怎么用 / 长文写文件 / 读到的是数据）；L1 里文件消息带「用哪个工具读」 |
| 迁移 | `schema_v10.sql` + `migrateVisibleProductOutcome()`（存量「只发表情」错标回填） |
| 启动 | `main.ts` 扫一遍磁盘：清 `.tmp`、清超龄回收站、补文件索引 |

---

## 2. 和定稿不一样的地方（都是实现时才发现的）

| # | 定稿 | 实现 | 为什么 |
|---|---|---|---|
| 1 | `write_file` 隐式比对 mtime，变了回 `file_changed` | 先只做「写前 mtime 快照 + 写时再比」的单进程保护，**没有做写锁** | 单进程写同一文件本来就串行（工具在 turn 里逐个跑）；跨进程撞车的场景不存在（podchat 是单进程）。真要多开再补 |
| 2 | `read_file` 硬上限 256KB | 先拦 4MB 再按行切，单次返回仍按 8KB 兜 | 定稿里「默认 8KB、硬上限 256KB」是两层，实现时把「文件本体多大就不给读」拉到 4MB，避免大文件直接拒 |
| 3 | `empty_trash` 单次 200 个 / 20MB | 同 | — |
| 4 | 审计要「读也记」 | 实现时 `read/list/search` 都记，`write/delete/empty_trash` 也记 | 定稿只点了读，顺手补齐写 |
| 5 | 三态并集导致旧断言要翻转 | 已经**故意翻转**两条老断言，并留了记录（见下） | ★ 静默改测试是最坏的一种「全绿」 |

### 5.1 「旧断言红 → 新断言绿」的记录（v0.14 唯一一处行为变更）

| 套件 | 旧断言 | 现在 |
|---|---|---|
| `accept-turn-outcome` ⑤ | 「占位行是 `empty_completion`（表情不算有文本产出）」 | 改成「是 `noop_with_trace`」，并加一条「trace 里说清发了哪张」 |
| `accept-sticker-cache` ④ | 「被标成 `empty_completion`」+「trace 说没产出」 | 改成「是 `noop_with_trace`」+「trace 里带表情名」 |

★ 第一次跑全套时这两条红了（40/42）。**那是预期的红**：
判据从「只有成功副作用才算有产出」扩成「可见产出 ∪ 成功副作用」，
只发表情的轮从「故障」变成「有产出」。改完两条都绿，套件项数各 +1。

---

## 3. 实现时抓到的真 bug（三处，都是「静默」型）

### ⓪ v0.14.1：上传白名单是张纸（老大问「现在能上传什么文件」时查出来的）

问这句话之前，文档里写着「txt / md / json / csv / pdf / zip ≤32MB 都能传」。
照着自己写的白名单逐条打了一遍，实际只有 **图片 + text/plain** 能过：

| 类型 | 实际 | 为什么 |
|---|---|---|
| `image/png|jpeg|webp|gif` | ✅ | 有 content-type 解析器，按文件头判 |
| `text/plain` | ✅ | Fastify 自带解析器 |
| `text/markdown` | ❌ 415 | **没有解析器**，路由之前就被挡 |
| `text/csv` | ❌ 415 | 同上 |
| `application/pdf` | ❌ 415 | 同上 |
| `application/zip` | ❌ 415 | 同上 |
| `application/json` | ❌ 400 | 被全局 JSON 解析器吃掉，路由拿到的是对象不是字节 |
| `application/octet-stream` | ❌ 415 | 解析得进来，但 `classifyUpload` 的白名单里没有它 |

还有第二个洞：`text/plain` 的 body 是**已解码字符串**，路由用 `Buffer.from(raw,'binary')`
回字节 —— latin1 把每个非 ASCII 字符截成一个字节，上传「hello 世界」回来是「hello L」（12B → 8B）。
**中文用户的 txt 全是这种，等于传上来就坏了。**

修法：
- 给 `text/markdown` / `text/csv` / `application/pdf` / `application/zip` 补 buffer 解析器；
- 上传路由支持 `?mime=`（前端带真实类型），对象 body 重新序列化，字符串按 **utf8** 回字节；
- 前端非图片一律用 `octet-stream` 发、真实类型走 `?mime=`（避开全局 JSON 解析器）；
- `accept-attach` 22 → **30 项**，把白名单里**每一种 mime** 各测一遍 + 中文 txt 字节一致 + 对照（docx 415）。

★ 这条是这一版最典型的一课：**白名单写在代码里 ≠ 白名单真的生效**。
原来那套验收只测了 `text/plain` 一行，纸上的其余六行从来没被验过。

### ① `read_file` 不传 `limit` 会返回空内容

```ts
limit: Number(args.limit ?? undefined)   // Number(undefined) === NaN
// readFileOp: allLines.slice(offset-1, offset-1+NaN) === []
```

表现：读一个有 2 行的文件，返回「第 1-0 行 / 共 2 行」和一段空正文 —— **不报错**。
这正是这个项目最怕的那类：模型以为读到了、其实什么都没读到，然后开始瞎编。

修法：参数没传就不传（`args.limit !== undefined ? ... : undefined`），
并在 `readFileOp` 里对 NaN 兜底回默认值。

### ② 全新安装时第一次写文件直接崩

`resolvePath` 里 `fs.realpathSync.native(rootAbs)` —— 根目录还不存在时抛 `ENOENT`，
整个工具链在「第一次用」这条路上炸掉。
修法：两边都走「最近已存在祖先」的 `realpathNearest()`。

★ 这两条都是单测能抓到、而「只在真模型下跑一次」抓不到的。这就是为什么要写 54 项而不是 5 项。

---

## 4. 验收

`scripts/accept-files.mjs`，**54 项**，三层（全套回归：**42 套 / 1259 项全绿**，schema v10，`/api/health` 的 `design` = v0.14.0）：

| 层 | 覆盖 |
|---|---|
| 单元 | 路径沙盒 8 条（`../` / 绝对路径 / 盘符 / ADS / 保留设备名 / `self-evil/` / 符号链接跳出 / 尾部点归一）、配额（文件数边界、删除即释放）、每 turn 读写预算、回收站（同名唯一化、7 天门槛、超龄才清）、编码（UTF-8 / GBK / 二进制）、全文分块索引（文末词可搜、更新后旧内容摘除、scope 过滤） |
| 真服务 | `write_file` 落盘、`send_file` 落 `kind='file'` 消息、读结果在 prompt 里被 UNTRUSTED 围栏包住（含行号 + 路径）、只 `write_file` 不吐字 → `noop_with_trace`、什么都没做 → `empty_completion`、长回复兜底（气泡 ≤300 字 + 文件 + `body.trimmed`）、`send_file` 每轮第 4 个被拒、跨群 `read_attachment` 拒、上传不自动进 `shared` |
| 回归 | 存量「只发表情」的 `empty_completion` 重启后被回填成 `noop_with_trace` 且带 `body.backfilled`；老大直接往 `shared/` 拖的文件重启后被索引、搜得到 |

### 测试自己的三个坑（记下来免得下轮再踩）

| 症状 | 真因 |
|---|---|
| 「什么都没做 → empty_completion」红，实际回了「好」 | 假端点的 `{type:'empty'}` 分支没实现，落进了 text 默认值 |
| 「每轮第 4 个 send_file 被拒」数出 5 个文件消息 | 数的是**整个会话**的 `kind='file'`，把前几轮的文件卡片也数进去了 |
| 「只 write_file 不吐字」拿不到占位行 | `maxToolRounds=2`：三个写 + 一个发共 4 轮，后两轮压根没执行。把多次写塞进同一轮 |

---

## 5. 文档

- `DESIGN.md` **§29 文件能力**（落地规格 + 不变量清单）
- `docs/design/DESIGN-v0.14-files-draft2.md`（第 4 版，四轮评审的取舍留档）
- `docs/HANDOFF.md` / `KNOWN-ISSUES.md` / `docs/reference/REMAINING.md` / `docs/reference/TERMS.md` / `docs/reference/RISK-ASSERTIONS.md` 同步

by 知理 · 生成于 2026-11-21 21:20
