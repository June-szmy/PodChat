# v0.14.6 —— 额外只读区 + 三个「看着能用其实坏了」的修

> by 知理 · 生成于 2026-11-22 16:45
> 无 schema 变更（仍是 v10）；设计版本 `v0.14.5` → **`v0.14.6`**。

这一版是三件事叠在一起：六月在截图里报的**共享区读不到**、他新要的**额外只读区**、
和一个从截图里挖出来的**真 bug**（`list_dir` 条目永远是空数组）。
最后一件是这一轮最值钱的 —— 它不是新功能，是「验收全绿但功能是坏的」那一类。

---

## 1. 截图里那两个问题，根因其实是两个

### ① 上传被藏进 `shared/uploads/`（v0.14.5 我自己的设计坑）

截图里千问 `list_dir('shared')` 看到「1 项」，然后 `read_file('shared/test.md')` → not found。
那「1 项」不是文件，是我上一版建的 **`uploads` 目录** —— 文件在 `shared/uploads/test.md`。

修法：**上传直接落 `shared/` 根**，和六月用资源管理器拖进去的位置一模一样。
「来源（本地上传 / 磁盘）」改从**审计日志尾部**的 `shared_upload` 路径集合判定
（读尾部 2MB + 按 mtime 缓存），不再靠目录结构。

### ② `list_dir` 的条目永远是空数组（真 bug，比 ① 严重）

`runFileTool` 里：

```ts
limit: Number(args.limit ?? undefined)   // 不传 → NaN
```

`listDirOp` 里 `Math.floor(NaN)` → `slice(0, NaN)` → **`[]`**。
于是：

- `brief` 照常写「共 N 项」；
- 回灌给模型的**列表一条都没有**；
- 模型只能靠猜文件名 —— 截图里猜 `shared/test.md` 就是这么来的。

**为什么验收没抓到**：`accept-files` 里 `list_dir` 走的是**直调 `listDirOp`**（单元层），
它当然是好的；差的是「工具层传参」那一层。而真服务那条只断言了 `brief` 里有没有计数 ——
**断言盯错了对象**（老教训「③ 断言盯的是 brief，不是 entries」）。
现在 `accept-extra` 里有一条专门走 `runFileTool('list_dir', {path:'self'})` 的回归，
断言 `result.entries.length > 0`。

★ 同一个 NaN 坑，`read_file` 早就写了注释防过（「不传就别传 NaN」），`list_dir` 漏了。
这说明**同一个文件里同一个坑也能复制粘贴漏**——注释不是闸，断言才是。

## 2. 额外只读区（六月新要的）

设置 → 共享区 → 「额外只读区」：挂一个本机目录（绝对路径，最多 10 个），agent 走
`extra/<别名>/...` **只读**访问。

| 能力 | 做法 |
|---|---|
| 挂载 | `POST /api/files/extra-roots`；校验绝对路径 / 是目录 / 不能与数据目录互相包含；存 realpath |
| 列表 | `GET /api/files/extra-roots`（带实时 `exists`） |
| 撤掉 | `DELETE /api/files/extra-roots/:alias`；**索引一起摘** |
| 重扫 | `POST /api/files/extra-roots/rescan`（外面改了内容时点） |
| agent | `list_dir("extra")` 列出挂载点；`read_file` / `search_files`（scope 多了 `extra`） |
| 只读 | `write_file` / `delete_file` 一律 `extra_readonly`（403） |

**路径不新写一套**：`splitVirtualPath` 多了第三个根 `extra`，别名解析后仍走
`realpath` + 「必须在挂载点内」那两道闸 —— 符号链接跳出照样拒。

**索引口径**：挂上 / 撤掉 / 重扫都当场 `sweepExtraRoots`（`agent_id='extra'`）；
`read_file` 命中时按 mtime 懒重索引**那一个文件**。撤掉别名不摘索引 = 「搜得到读不到」，
所以那一条有专门断言。

**边界**：索引不实时（重扫 / 读一次才更新）；单次最多索引 4MB 文本 / 5000 个文件（超了标 `truncated`，
读不受限）；别名全局共享；撤掉挂载不动原目录。

### 3.1 顺带修的性能 bug：索引写入没有事务（38 秒 → 1.4 秒）

挂载 `docs/` 时整个服务卡死了三十多秒（我的 GET 请求都超时）。查下来是
**每个 chunk 一条独立的隐式事务**（SQLite 默认每条语句一次 fsync）：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 挂载 59 个文件的目录（161 chunk 的大文件一个） | **38.8 秒** | **1.4 秒** |
| 撤掉（摘 59 条索引） | 20.3 秒 | 1.2 秒 |
| 重扫（无变化） | 28ms | 0.4 秒 |

★ 更糟的是它是**同步**的：索引期间整个 HTTP 服务不响应（event loop 被占住）。
现在 `rememberFile` / `forgetFile` / 启动扫描 / 额外区扫描全部走 `withTx()`
（支持嵌套：外层大事务里内层不再 BEGIN）。

★ 这条也顺手修好了启动扫描：以前 `shared/` 里放几个大 md，每次启动都会卡几秒。

**再加一道闸**：单次最多索引 4MB 文本（约 4 秒阻塞上限），超了 `truncated=true`，
UI 会提示「目录较大，只索引了前 4MB 文本」。

## 3.2 还修了 @ 按钮和两处小地方

- **工具条上的 `@` 按钮点了不出候选**：它只 `setText(t + '@')`，而弹窗是在 `onChange` 里开的 ——
  点按钮永远看不到候选（只能手打）。现在点按钮也把弹窗打开。
- **@ 弹窗加「所有人 @all」**：群聊里出现在候选列表**末尾**（默认高亮还是第一个人，
  `@` 打完直接回车不会手滑 @all）；后端 `parseMentions` 早就支持，缺的只是入口。
- **气泡里的文件大小**：12 字节显示成「0 KB」（`(size/1024).toFixed(0)` 取整没了）→ 改成 B/KB/MB。

## 4. 文档

- `DESIGN.md` / `KNOWN-ISSUES.md` **移进 `docs/`**（六月要求）。
- `docs/design/spec/` 九篇里所有指向入口的相对路径同步改（`../../../` → `../../`）。
- **`check-promises` 的 TARGETS 跟着改**（`docs/DESIGN.md` / `docs/KNOWN-ISSUES.md`）——
  漏了它 = 承诺检查对这两份文档静默失效，而它看起来还是绿的。
- `accept-count` / `accept-export` 里写死的路径同步改。

## 5. 验收

- `accept-shared` **49/49**（新增 2 条：路径不含子目录、不再建 `uploads/`）；
- `accept-extra` **45/45**（含 `list_dir` NaN 回归、挂载/撤掉/重扫/重启、符号链接/写拒绝）；
- 全量 **44 套 / 1371 项全绿**（见 §6 验证）。

## 6. 验证

- `npm run typecheck` / `npm run build` 通过；2333 重启后 `/api/health` → `schema.design=v0.14.6`；
- 全量 `npm test`：**44/44 套、1371 项**；
- `check-promises`：13 个文件 / baseline 24 / 新增 0；
- `accept-count --write` 对账通过；
- 浏览器实测（设置 → 共享区）：上传 / 列表 / 预览 / 删除 / 挂载只读区 / @all 候选。

## 7. 这一轮的教训

1. **验收断言要盯「模型看到了什么」，不是「brief 说了什么」**。
   `list_dir` 那个 bug 躺了一整轮，因为断言只看 `brief` 里的「共 N 项」。
2. **同一个坑会在同一个文件里复制**。`read_file` 防过的 NaN，`list_dir` 十行外又踩了一次。
3. **目录层数不是小事**：`shared/uploads/x` 比 `shared/x` 只多一层，
   但模型不会替你做「进目录再看」这一步 —— 它会猜。
