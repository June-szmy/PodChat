# CHANGELOG v1.4.0（2026-12-05）

> 版本：**v1.4.0** / schema **v12**（不动库）
> 验收：**119 套 / 4043 项全绿**，对账 0，双端 `tsc --noEmit` 0
> 上一版：[`CHANGELOG-v1.3.0.md`](./CHANGELOG-v1.3.0.md)

---

## 六月原话

- 2026-12-05 02:51：「写吧，顺便还有个前端max_token还是1024的问题，你们先讨论吧我睡了」
- 2026-12-05 13:28：「关于400的问题，我发现了有些模型是不能设置温度的（或者只能设置为1）……
  所以温度的设置要加一个不发送的选项」
- 2026-12-05 15:12：「做 #1 吧」（#1 = 文件索引维护）
- 2026-12-05 16:09：「收尾吧」

---

## 一句话

温度能设成「不发送」了；文件全文索引的膨胀根因掐掉并回收了 54 MB；额外只读区不再因大小写误判而全站读不到；新建 agent 的前端默认值跟上了后端。

---

## 逐项

### 1. 温度「不发送」选项（六月新提）

**病灶**：有些上游模型不收 `temperature`（或只接受 1），设了别的值直接回 400，而且请求在计费前就被拒、`cost_ledger` 一条记录都没有。适配器本来就是 `!== undefined` 才发，缺的是**前端无法表达「不发」**。

**做法**：
- 新增纯函数层 `apps/web/src/lib/agentParams.ts`：`readTemperature` / `writeTemperature` / `parseTemperatureInput`
- 用「**键不存在**」表达不发送 —— 不设 `null`（会被上游当 0 或报错）、不设 1（语义错）
- `Settings.tsx` 温度输入旁加 `□ 不发送` 勾选；勾上时输入框禁用、值显示空串
- `toAgentDraft` 不再用 `?? 0.8` 兜底（那会把「键不存在」吃掉，状态永远读不回来）

**边界**：只做「勾了就不发」一种行为，不做「勾了发某个指定值」的第三态（六月 13:43 拍板）。

### 2. 文件索引膨胀：根因两层，都修了

**病灶**：`file_text_fts` 用 62.69 MB 索引撑 3.85 MB 正文（同库 `messages_fts` 只有 6.79 B/字符，它是 17.07）。

- **第一层 churn**：`rememberFile()` 每次重建都整份 delete+insert，FTS5 的 `DELETE` 只写 tombstone 不回收块。`file_chunks` 历史上插过 23,885 行、现存 3,984（**6.0×**）。孤儿行实测 **0** —— 「漏 delete」这个原假设不成立
- **第二层（本轮查出）**：写路径记 `mtime: Date.now()`，扫描判据是 `live.mtime === Math.floor(st.mtimeMs)`。实测 20 次写里 **16 次不等（80%）** → 每写 5 个文件就有 4 个在下一次启动时被判成「变了」整份重建。**这才是 churn 的入口**

**做法**：
- `WriteResult` / `AppendResult` 加 `mtime`（`finishWrite` 里 `statSync` 拿磁盘真实值）
- 两个调用点（`filetools.ts` 的 `indexWritten`、`turn.ts` 的过长回复落盘）都用它
- 新增 `npm run compact-index`（`scripts/compact-index.mjs`）回收存量

**活库实测**：

| 项 | 前 | 后 |
|---|---|---|
| 库文件 | 107.41 MB | **53.25 MB** |
| 索引本体 | 63.26 MB | **15.23 MB** |
| WAL | 43.10 MB | **0** |
| chunk 行 | 4025 | 4025（不变） |

**边界**：`optimize`/`VACUUM` 的自动触发（启动跑 / 阈值 / API 按钮）**推 v1.5**。这版只给手动脚本。

### 3. 额外只读区大小写误判（评审群三个 agent 同时踩到）

**病灶**：`files.ts` 的 junction 防洞检查是 `realpathNearest(cfg.path) !== path.resolve(cfg.path)`。活库配置存 `D:\podchat\docs`（小写），`fs.realpathSync.native()` 回 `D:\PodChat\docs`（磁盘真实大小写）—— Windows 上同一个目录，严格比较却不相等，于是 `list_dir('extra/docs')` 全报「目录不在了，或者被换成了符号链接/junction」。

**做法**：改成**大小写归一后**逐字比较。防洞职责不变（真被换成 junction 时 realpath 指向链接目标，归一后仍不等，照样 `not_found`）。

**边界**：不新增 schema 字段，不改挂载/撤销语义。

### 4. 前端 `max_tokens` 兜底（todo 挂了很久的一行）

**病灶**：后端 `repo.ts:197` 在 v0.21.13 就把默认值改成 65536，前端 `Settings.tsx` 还写着 `?? 1024`。新建 agent 表单显示 1024，中途改别的字段保存就把 1024 写进库。

**做法**：抽成 `DEFAULT_AGENT_MAX_TOKENS = 65536` 常量，前后端同口径。

**存量也已订正**：`scripts/bump-max-tokens.mjs --apply` 抬了小黑 1024 → 65536（备份在 `data\backups\bump-max-tokens\`）。
★ 这条是评审第 3 轮千问与小咪**同一轮独立命中**的：兜底只防新建，救不了库里已有的受害者。

### 5. 顺带修的两条测试自身缺陷

- `accept-epoch`：断言用 `'/**\n *...'` 切函数体，但文件工作区是 CRLF（`core.autocrlf=true` 检出时转的），`indexOf` 返回 -1 → 切片一直切到文件尾，把别的函数里的 `Date.now` 也算进来。改为切前先归一换行
- `accept-portable`：`tmp\portable` 里留着 12-03 的 v1.2.0 旧包（README 叫 `.md` 不叫 `.txt`、更新日志也是旧的）。重跑 `pack-portable` 后恢复

---

## 验收数字

| 项 | 数 |
|---|---|
| 全量 | **119 套 / 4043 项全绿** |
| 对账 | `accept-count` 0 漂 |
| 类型 | 双端 `tsc --noEmit` 0 |
| 新增套件 | `accept-agent-defaults` 20 / `accept-temperature-unset` 33 / `accept-extra-case` 12 / `accept-fts-maintenance` 38 |
| 修前基线 | 115 套 / 3944 项（v1.3.0） |

---

## 升级提示

- **schema 不动**，v12 直接开
- **建议跑一次索引整理**：`npm run compact-index`（先 dry-run 看数字，确认后加 `--apply`）。
  脚本会先 `VACUUM INTO` 备份、检测到活库上有服务在跑会拒跑、跑完做 `integrity-check`
- 前端产物变了（设置页温度那一栏），**建议硬刷新一次**
- 老数据没有 `mtime` 修正问题：索引行会在下次扫描时按新口径重建一次，只发生一次
