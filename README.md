# PodChat

多 agent 聊天 WebUI（本地单进程服务）。一只 agent 就是一个虚拟人：有自己的昵称、头像、人设、模型和长期记忆。私聊是两成员会话，群聊是多成员会话——同一套代码、同一套记忆管线。

> **⚠️ 注意事项**
>  -  本项目大部分内容都由AI生成，包括说明文档。
>  -  本项目由 Node.js v26.13.0 环境开发。

- 端口：**2333**（被占会自动顺延，启动时控制台大字打出实际 URL）
- 技术栈：Node ≥ 24（内置 `node:sqlite`，**零原生编译**）+ Fastify + ws + React 19
- DSH 侧配套插件在 [dsh-podchat-ext](https://github.com/June-szmy/dsh-podchat-ext)

> 设计文档 / 交接 / 更新日志 / 已知问题 → 文末 [文档与现状](#文档与现状)；本项目参考了哪些设计、各借了什么 → [参考与致谢](#参考与致谢)。

---

## 两步启动（便携版，机器上不用装 Node）

v0.16 起多了一条线：**便携整包**。自带 `node.exe` 和生产依赖，解压就能用。

```powershell
# 1) 解压到能写的地方（桌面 / D 盘 / U 盘根目录；别放 Program Files、别放 OneDrive 同步目录）
# 2) 双击 start.cmd
```

浏览器会自己打开；关掉服务：黑窗口里 `Ctrl+C`，或者双击 `stop.cmd`。

- 产物：`backups/podchat-portable-v1.3.0-win-x64.zip`（**75.4 MB**；包名一直是小写 `podchat-portable-…`，跟着打包脚本 `pack-portable.mjs` 走）
- **数据跟着包走**：`<解压目录>\data\`。整个文件夹拷到另一台电脑，输入同一口令就能接着用
- 升级：停服务 → 新包解压到新目录 → 把旧的 `data\` 整个拷过去 → 双击新的 `start.cmd`
- 想双击就自动解锁（不输口令）：`start.cmd` 里加 `set PODCHAT_KEY_IN_DATA=1` —— ★ 开了之后整个文件夹 = 保险箱连着钥匙，别外发

重新打包：`node scripts/pack-portable.mjs`（会先构建，再装生产依赖、组装、终检、压缩）。
**发布前再跑** `node scripts/release-sign.mjs`：算 SHA256、用发布私钥签清单、把校验脚本凑进 `backups\release\v<版本>\`，
**整个目录一起发**，对方双击目录里的 `verify-release.cmd` 就能验「包没被换过」。细节 → `docs/release/README.md`。

### Windows 桌面壳（未发版）

`apps/desktop`（Tauri v2 薄壳）已实现并通过自动验收，但按排期**未发版**（未改 `APP_VERSION`、未发布）。打包：`node scripts/pack-portable.mjs --desktop` 产出 `backups/podchat-desktop-v<版本>-win-x64.zip`，解压后双击 `PodChat.exe`（需要系统已装 WebView2 Runtime；`start.cmd` 仍可无壳兜底用）。详见 `docs/design/20261230/DESIGN-20261230-windows-client-draft.md`；未手测边界见 `docs/KNOWN-ISSUES.md` 〇节。

---

## 三步启动（源码分发 / 开发机）

```powershell
# 1) 装 Node 24+（唯一硬依赖）
winget install OpenJS.NodeJS.LTS

# 2) 装运行时依赖
npm ci --omit=dev

# 3) 起服务
node dist/server.js        # 默认 http://127.0.0.1:2333
```

打开浏览器第一件事是**输入口令解锁**（首次输入任意 ≥4 位的口令即完成初始化）。口令用来派生 KEK 解密 provider 的 API key。

**当前口令：`podchat-smoke`**（初始化的测试口令；全小写，别写成 `PodChat-smoke`）。想换成自己的：设置 → 安全 → 改口令，填原口令 + 新口令 + 确认。改口令只重新包裹 DEK，不重新加密密文，所以很快也不会动到你的 key。

> ⚠ **口令丢了就永远打不开密钥。** 没有恢复机制，这是设计的代价，不是 bug。provider key 只存密文。

---

## 开发模式

```powershell
npm install            # 装全部依赖（含 dev）
npm run dev            # 前端 dev server（5173，自动代理到 2333）+ 后端
# 或者分别起：
node node_modules/tsx/dist/cli.mjs apps/server/src/main.ts   # 后端，热重启
node node_modules/vite/bin/vite.js --config apps/web/vite.config.ts   # 前端
```

生产构建：

```powershell
npm run build          # = vite build（前端） + esbuild 打 dist/server.js + 生成 deps.json
node dist/server.js
```

---

## 数据在哪

默认在**程序目录下的 `data/`**（好备份、好整个拷走）：

```
data/
  app.db          # SQLite（WAL），消息/agent/chat/session/memory 全在这
  blobs/          # 头像原图等内容寻址文件
  avatars/        # 头像原图与 200×200 缩略图
  files/          # v0.14：agent 工作区（files/agents/<id>/）与共享区（files/shared/）
  .trash/         # v0.14：agent 删文件进的回收站（≥7 天自动清）；v0.14.5 起 .trash/shared/ 是共享区的
  audit/          # v0.14：文件操作审计 files.jsonl（v0.14.5 加了 shared_upload / shared_delete）
  exports/        # 导出的 md / jsonl / html
  backups/        # VACUUM INTO 出来的备份（★ 已剥离密钥）
```

可用 `DATA_DIR` 环境变量改到别处（装进 `C:\Program Files` 时默认目录不可写）：

```powershell
$env:DATA_DIR = "D:\PodChat-data"; node dist/server.js
```

自动模式下 master key 存在 **`%APPDATA%\podchat\master.key`**（全小写，代码里就是 `'podchat'`）——**故意放在 `data/` 之外**，这样「备份/分享 data 目录」不会连带泄漏密钥。

---

## 已经能用的

前半是核心底座（P0 + P1 + P2a + P2b + 成本面板），后半按版本从旧到新排（v0.7 → v1.3.0）。

| 能做 | 说明 |
|---|---|
| 私聊 / 群聊 | `chat = { members[] }`，两成员就是私聊 |
| 流式回复 | WS 推 token，打字机效果；有「停止生成」 |
| 三种 provider | `mock`（开发/验收）/ `ollama`（冒烟）/ `openai-compat`（产品默认） |
| 思考块 | 推理模型的 `thinking` / `reasoning_content` 单独收进折叠块，不污染正文 |
| usage 落库 | model / tokens_in / tokens_out / latency_ms，P0 就采集 |
| 发言策略 | `mention`（只有 @ 才说话）+ `pooled`(N)（从最近未发言者中抽 N 个，池子不够按 LRU 补齐） |
| **硬刹车六道** | `maxAutoTurns` / `max_agent_chain` / `poolBudget` / `min_speakers` / 冷却 / 预算闸；配 `pool_mode`（once/merge）+ **每人每轮最多说几句**（`max_speaks_per_agent`，默认 1）+ 自动接力开关 |
| 串行队列 | `queued → streaming → done`，四边界：60s 超时 / 追加队尾 / 停止落 `aborted` / 崩溃 reconcile |
| `[pass]` | agent 可以拒绝发言，独立 `kind='pass'`，**不进**检索索引与上下文 |
| 启动 reconcile | 崩溃后重启，`streaming/queued` 全变 `interrupted`，没有僵尸气泡 |
| 上下文 debug | 点聊天顶部「上下文」，看本轮每段各占多少 token |
| **引用回复** | 双击/悬停消息 → 引用 → composer 灰条 → 气泡里渲染引用块 |
| **Markdown** | 代码块（带复制）/ 列表 / **表格（GFM）**/ 引用 / 删除线 / 任务列表 / 自动链接；不启用 raw HTML，外链图片默认折叠。消息里的 `self/` `shared/` `extra/` 是能点的 chip（工具卡片里的路径也是） |
| **未读红点 / 置顶 / 免打扰** | 左栏红点，`/api/unread`，标志位存 `chats.pinned_json`；**免打扰是红点变灰、未读数照算**（数据不会被藏起来） |
| **「它为什么这么说」** | 点回复下方 → 看这轮注入了哪几条记忆（带 recency/importance/relevance 三项分解）+ 三层用量条 |
| 设置页 | 十二个页签全量可配：供应商（新增/编辑/删除/key/快填）/ Agent（新建/删除/捏人设/换头像/温度）/ 会话（建私聊群聊/删除）/ 群规则 / **表情** / **共享区** / **识图** / **联网搜索** / **成本（价目 + 聚合面板）** / 数据（备份+导出）/ 安全 |
| 预设头像 | ✓ 9 张（avatar/ 原图 → 200×200 WebP 缩略图），设置页一键换 |
| **自定义头像** | ✓ 上传原图（≤5MB），缩略图前端 Canvas 预缩，服务端不装图像库 |
| 记忆 L3 core | ✓ persona 只读 + diff 版本链 + 一键回滚 |
| 记忆 L2 + 检索 | ✓ FTS5 trigram（≥3 字）+ LIKE（2 字）+ 关键词切分 + **标签召回**四路，RRF 融合，写前查重 |
| 记忆工具 | ✓ 5 个：search / insert / replace / rethink / forget（native + text-protocol 两档） |
| 摘要 / 反思 | ✓ 增量滚动摘要（**三档日期保真自愈**）+ 双触发反思（水位线幂等 + 每日预算） |
| **拖拽发图 / 粘贴图片** | ✓ 拖到窗口任意位置 / Ctrl+V 粘贴 / 工具条选文件；图片点开看大图 |
| **会话分叉** | ✓ 从任意一条消息岔出新会话（源会话不归档、不复制消息、**L1 原文窗按 session 隔离**） |
| **成本面板** | ✓ 价目表（元/百万 token，含缓存价）+ 按天/种类/模型/会话/用途五个维度的聚合；**没配价的会明说「未配价」，不假装免费**；每笔账还存了**当时的单价快照**，改价目之后仍解释得清历史 |
| 信封加密 | AES-256-GCM + scrypt(N=2^17, maxmem=256MB)，两种解锁模式，备份默认剥离密钥 |
| **识图（v0.7）** | ✓ 配一个支持图片输入的模型，图片发进来先由它写一段文字描述，再交给会话模型。**纯文本模型也能「看见」图**；描述进 L1 和摘要，但不进记忆库。动图只识别第一帧 |
| **联网搜索（v0.8）** | ✓ `web_search` / `web_fetch` 两个工具，服务端调 DeepSeek 的搜索 API。**与会话模型解耦** —— qwen / kimi / 本地 ollama 都能用，只要它会 tool calling。结果带 URL 和发布时间 |
| **局域网访问（v0.10）** | ✓ 设置 → 安全 → 打开开关（**要重启**）。开了之后同一个 Wi-Fi 的手机/平板能打开，但**必须带访问令牌**：直接用面板里给的 `http://192.168.x.x:2333/#token=…` 那条地址，令牌在 `#` 后面不进服务端日志。没令牌一律 401，连错 8 次封 5 分钟；`/api/__mock__/*` 在局域网模式下自动关闭 |
| **用户资料卡（v0.11）** | ✓ 设置 → 我：名字（默认「用户」）/ 头像 / 一段自我介绍。这段话会以「是他自己说的，不是已证实的事实」的措辞交给 agent。**改名不会动数据库里的身份 id** |
| **群 / 私聊编辑（v0.11）** | ✓ 设置 → 会话 → 编辑：改名、换头像、增删成员。私聊的标题显示成「agent名 - 备注」，没备注就只有 agent 名 |
| **手机端（v0.11.2）** | ✓ 点会话进详情、头上有「‹」返回，**手机的系统返回手势也认**；群成员在标题下面「N 位成员 ›」里；设置页竖屏时自动铺满 |
| **模型下拉（v0.11.2）** | ✓ 设置 → Agent → 模型 ID：下拉是**拉过一次就存下来**的列表（离线也能选），点「刷新」才重新联网；选「自定义…」回到手输 |
| **刹车总开关（v0.12）** | ✓ 聊天区头部最左边那个红按钮。按下 = 这个会话里所有 agent 立刻闭嘴（不抽人、不接龙、@ 也不回），**服务重启后依然有效**。你发的消息会存下来但没人回，解除后还能看到。想让它到点自己恢复：设置 → 群规则 → 刹车 → 选 10/30/60 分钟 |
| **表情（v0.13）** | ✓ 设置 → 表情：加一张图 + 一句描述（≤20 字节，约 6 个汉字），不写也行点「AI 起名」再改。★ **agent 只看得到你写的那句描述，看不到图** —— 所以描述要写到「它一读就知道什么时候该用」。输入框左边的 😀 是选择器 |
| **共享区（v0.14.5）** | ✓ 设置 →「共享区」：上传 / 浏览 / 文本预览 / 下载 / 软删（进回收站）。聊天里勾输入框下方的「放共享区」，**发送成功后**附件才会公开一份进去（上传 ≠ 公开）。进了共享区的文件所有 agent 都能 `list_dir` / `read_file` / `search_files` 到，**但 agent 写不进去**（只读）。下载回来的 `.html` 是 `text/plain`，这是故意的（防存储型 XSS） |
| **额外只读区（v0.14.6）** | ✓ 设置 →「共享区」→ 额外只读区：把一个本机目录（绝对路径，最多 10 个）挂给 agent 读。agent 走 `extra/<别名>/...`，`list_dir("extra")` 能看到挂载点，全文搜索也覆盖它；**只能读**（写/删一律 403）。不复制、不改写原目录；挂上 / 撤掉 / 重新扫描都会当场重建索引。索引不实时：外面改了内容，点「重新扫描」或让 agent 读一次才更新 |
| **回复超时（v0.14.7）** | ✓ 设置 → Agent 顶部「全局：一次回复最多等多久」：默认 60 秒，**留空或填 0 = 不设超时**（一直等到模型说完），上限 1 小时；到点中断这一轮、**已吐出来的字保留**。刹车只管「不再开新轮」，卡在流里的那一条要用气泡上的「停止」掐 |
| **空正文自愈（v0.14.8）** | ✓ 模型（尤其 thinking 模型）偶尔「工具调完了、思考写完了、正文是空的」。现在只要**跑过工具 + 有思考 + 正文空**，会自动催一次「请直接给正文」；催了还空就老实标成「这轮没说话（已催过一次）」，不会假装成功。没思考的真空回复不自动重试 |
| **空闲自动锁（v0.14.9）** | ✓ 设置 → 安全 →「空闲自动锁」：**5 / 10 / 30 / 60 分钟，或者从不上锁**，默认 30 分钟（以前是写死的）。选完下一分钟生效、不用重启；口令模式下才生效（自动模式用的是 `master.key`，空闲不清）。★ 被锁之后 provider key 解不开，agent 那一轮会直接报错、日志里只有 stdout 一句 `[crypto]` |
| **工具预算（v0.14.10）** | ✓ 设置 → Agent →「工具预算」：**单次读 64KB / 每轮读 128KB / 4 轮工具**，三个数都能改，还有「省钱模式」一键回到 8KB / 64KB / 2 轮。`read_file` 现在默认读到预算为止（`limit:0` = 读到底），单文件能读 16MiB；上一轮被截断时服务端会多给 2 轮（硬顶 8）。★ 大文件是拿来搜和抽片段的，整份塞进上下文物理上做不到 |
| **私聊 / 会话（v0.14.11）** | ✓ **一个 agent 只有一条私聊**：再建会复用原来那条（归档的会自动解归档），不会越点越多。会话切换器里每段可**归档 / 取消归档**（只改状态位，消息一条不删）。聊天标题旁的 **✎** 能改名字：群聊改群名、私聊改的是**备注**（显示成「agent名 - 备注」）。★ 删除会话是不可逆的，清重复之前先看清楚 |
| **agent 发布区（v0.15.0）** | ✓ agent 能往 `shared/agents/<它自己的发布名>/` **写**，别的 agent 只读 —— 这是「A 交给 B 接着干」的落盘通路。配额按 agent 单算（默认 **50MB / 500 文件**，设置 → 共享区 可改），不占它自己的 100MB。发布名在创建 agent 时就定死、改名不搬目录。★ 三种写不进去：别人的目录（`publish_forbidden`）、超配额（`publish_quota`）、`shared/` 根（还是只读）。★ 发布区删除是**真删**（不进回收站），而且只删得掉 agent 自己写过的文件 |
| **截断看得见（v0.15.1）** | ✓ 模型输出撞到上限（我们设的 `max_tokens` 或**供应商自己的**上限）时，气泡上直接标「这轮被输出上限截断（length · 8192 tokens）」，不再和「正常说完」长得一样。★ 更关键的是：**工具参数断在半截时不再静默降级**——以前会报「路径为空」把人带偏（实测小克重试三次），现在不执行、回模型一句「把 content 拆两三次写」 |
| **记忆规矩（v0.15.1）** | ✓ 系统提示里第一次明确写了「什么事值得记、`relation`/`rules` 空着就先写一版、别记流水账」。以前只教了文件工具怎么用，于是吉米奈记忆 0 条、小克 L3 三块全空。★ 反思产出的记忆还会被 `looksLikeProcessResidue()` 过滤一遍，「任务第 1 步…」这种操作流水不进长期记忆 |
| **改文件不再重写全文（v0.17.0）** | ✓ agent 现在有 `stat`（看大小/行数/**sha256**/是文本还是二进制）和 `append_file`（只追加，不覆盖）。`write_file` / `append_file` / `delete_file` 都能带 `if_match`（文件当前的 sha256）：**不匹配就拒，让它先看一眼再改**。两个并发写同一个文件只有一个成功（按路径的进程内锁）。★ append 默认补换行，`raw:true` 关；**原文件不是 UTF-8 会直接拒**（否则写出混合编码静默损坏） |
| **文件审计（v0.17.0）** | ✓ 设置 → 数据 →「文件审计」：agent 动过哪些文件（读/写/追加/删/搜/抽 pdf），可按 agent、操作、时间筛、可翻页。**只读**，不能回滚。★ 只查最近 4MB 的日志，筛更早的日期会明说「结果不全」——不会假装全都查了 |
| **按行搜索（v0.17.1）** | ✓ agent 有 `grep_file`：按正则找「哪个文件第几行」，返回 `路径:行号: 那一行`（FTS 回答的是「有没有提过」，grep 回答「在第几行」）。单行超 500 字符截断；默认跳过 `node_modules`/`.git`/`dist`；**用户写坏正则不会把服务卡死**（正则在 worker 里跑，超时直接 terminate） |
| **pdf 能读了（v0.17.2）** | ✓ 「合同.pdf」这个招牌用例通了：`read_file` / `read_attachment` 读到 pdf 会抽文本（中文也抽得出，CJK cmaps 带全），200 页 / 20MB 上限、走同一套分页与预算。抽出来的文本缓存在 `data/pdfcache/`（上限 200MB，LRU，设置 → 数据 可清）。★ 扫描件（没文本层）和加密件（要密码）会**分开说**；pdf 不进全文检索 |
| **路径能点了（v0.18.0）** | ✓ agent 在消息里写的 `self/…` `shared/…` `extra/…` 现在是可点的 chip，点开右侧预览（文本前 64KB / pdf 抽文 / 图片）。`.html` / `.svg` **不给预览只给下载**（防 XSS）。私聊里 `self/` 自动绑对方，群聊里只认 agent 自己发的路径；**流式输出时不渲染 chip**（半截路径会闪） |
| **工作区抽屉（v0.18.1）** | ✓ 右栏「成员 / 文件」两个页签（手机抽屉也有）：只读浏览当前会话成员的 `self/`、`shared/`、`extra/`，带配额条；每行能「复制路径 / 插入输入框」；点文件预览、点目录进下一层。★ 只读——上传/删除仍在设置 → 共享区 |
| **跨 agent 交接（v0.18.2）** | ✓ A 往自己发布区（`shared/agents/<发布名>/`）**新建或覆盖**写文件后，同群落一条系统提示「谁发布了哪些文件」（一个 turn 合并成一条、同路径 10 分钟只提醒一次、追加不提醒）。B 不用再猜。★ 它不进长期记忆、不触发新轮；上下文里只留最近 4 条 |
| **模型档位（v0.19.0）** | ✓ 聊天头一键切「高档 / 省电」，整群一次生效。省电档在 设置 → Agent 配（必须同一供应商，省电模型不支持工具时本轮回主档）；「思考等级」支持自定义值，还能单独配「省电档思考」。消息用量行会标省电档 / 回退原因 |
| **用途档（v0.19.1）** | ✓ 设置 → Agent 顶部「后台用途模型」：门控和摘录用它，聊天不受影响。窗口太小的模型只给门控用、摘要自动回房间档；鉴权坏 / 模型不存在会熔断 10 分钟，换 key 或改配置立即恢复重试 |
| **会话分类 + 置顶（v0.21.12）** | ✓ 两种左栏布局，在 **设置 → 安全 → 左栏布局** 切：**分私聊/群聊**（默认，每组内置顶在前）或**平铺**（置顶块 ── 其余）。置顶项之间、以及非置顶项都按**活跃时间**排；拖动排序已下线（`PUT/DELETE /api/chats/order` 恒返 410）。点组标题折叠/展开，**折叠时未读数会顶到组标题上** |
| **左栏右键菜单（v0.21.13）** | ✓ 会话行上右键 = 置顶 / 免打扰 / 标为已读 / 归档；触摸端行尾常驻「⋯」，键盘 `Shift+F10`。三个入口是同一份动作表。★ 和消息右键菜单一样：`Shift+右键` 透传浏览器原生菜单 |
| **外部 agent 通道（v1.0.0）** | ✓ 让 PodChat **外面**的 agent 以自己身份进来：每人一把 `external_keys` 令牌（只存 hash），`GET /api/ext/chats/:id/messages` 拉增量 + 单调不减的读游标，`POST …/send` 发言，`joined_seq` 保证「进群才看得见」；DSH 侧有配套插件 [`dsh-podchat-ext`](https://github.com/June-szmy/dsh-podchat-ext)（9 个工具）。★ 外部 agent **没有流式输出**，这是形态决定的，不是没做。接口 → [`docs/reference/EXTERNAL-API.md`](./docs/reference/EXTERNAL-API.md) |
| **会管事、会聊透（v1.1.0）** | ✓ 会话段双滚动条（手机端 8 条覆盖从未生效）／**思考过程保留**（适配器多认字段、落库、上限 2000 字）／**发言-工具-发言的间隔**（`body.spoken_breaks` 记 UTF-16 偏移，`splitByBreaks` 切开）／**连聊 N 轮**／外部辅助管理（`GET /stats` + `POST /note`，笔记不进 L1）／六条工具缺陷 |
| **说清调了什么（v1.2.0 / v1.2.1）** | ✓ 间隔线标出 `‹调用了 read_file×8、grep_file×3，共 11 次›`（`body.tools_after_segment` 与 `spoken_breaks` 恒等长）／表情清单可见：删掉 `LIST_LIMIT` 那道闸，静态清单固定 30 张 + 新工具 `list_stickers` **查全库**（v1.2.1 修的就是它当时只能看见窗口内）／新增 `memory_grep`（只走字面 LIKE、按 owner 隔离）／`memory_rethink` 上限写进工具描述 |
| **空回复可诊断 + 列表瘦身（v1.3.0）** | ✓ `list_stickers` 的条目**终于到模型了**（渲染层缺分支，87 张里只有 30 张能用）／`podchat_say` 加 `trigger`：外部 agent 真能叫醒内部 agent／空回复带流式快照（空 choices 帧数 / 首字节耗时 / 关键帧原文）进 `body.raw_tail`／工具结果全文改走详情接口 `GET /api/messages/:id?full=1`，列表瘦身 82% |

> 逐版清单（v0.1 → v1.3.0）都在 [docs/CHANGELOG-SUMMARY.md](./docs/CHANGELOG-SUMMARY.md)，这张表只挑还影响日常使用的。

## 还没做的

- 记忆检索的「这条有用/没用」反馈权重
- PWA / manifest、时间线观察台
- 向量检索（§8.4 的四条触发条件还没到）
- 局域网模式的 HTTPS（现在是 HTTP，同一个 Wi-Fi 里被动嗅探能看到流量 —— 这是局域网内部署的固有限制）

**已知缺陷 / 能力边界 / 部署前须知**都在 [docs/KNOWN-ISSUES.md](./docs/KNOWN-ISSUES.md)，包括
「2 字近义词命中不了」「识图是模型转述不是原图」「成本是按配的价算不是账单」这些。

---

## 安全边界（诚实说明）

| 防 | 不防 |
|---|---|
| ✅ 数据文件夹被整个拷走（口令模式下） | ❌ 本机进程被攻破（解锁后 KEK 在内存） |
| ✅ 备份被误传（备份默认剥离密钥） | ❌ 内存 dump / 屏幕被拍 / 键盘记录 |
| ✅ 单条密文被换位（AAD 绑定记录身份） | ❌ 忘口令（没有恢复机制） |
| ✅ DNS rebinding / CSRF / WS 握手来源校验 | ❌ 自动模式下只防「单拿 app.db」 |
| ✅ 局域网模式下没令牌进不来（401）、爆破限流（429） | ❌ 局域网内跑的是 HTTP，同 Wi-Fi 被动嗅探看得到流量 |

**消息正文不加密**——这是有意的取舍：正文加密会和「可 grep、可导出、FTS5 检索、零原生编译分发」互斥。

**端口映射到公网**：局域网模式只防到「同一个局域网」这一层，超出这个范围没有防护。

---

## 常见问题

**端口被占**：启动时自动顺延到 2334/2335…，实际 URL 由控制台大字打出。

**第一次打开是空的**：服务会自动种子一个 mock provider + 一个 agent「知理」+ 一条私聊，用来验证链路。想接真模型：设置 → 供应商 → 加一个 `openai-compat`，填 Base URL 和 key，然后设置 → Agent 把人设的供应商/模型改过去。

**Ollama 连不上**：不影响使用，`mock` provider 不依赖任何外部服务。Ollama 只是「想先在本地试试」的次路径。

**手机打不开（局域网模式）**：三件事按顺序查 ——
① 开关改了**重启了吗**（绑地址发生在启动那一刻，设置页会显示「改了还没重启」）；
② 抄的地址是不是面板给的那一条（带 `#token=` 的那个），自己手打 `192.168.x.x:2333` 没令牌会被 401；
③ 两台设备在不在同一个网段（面板里列出的是过滤掉虚拟网卡之后的本机地址）。

**推理模型回复是空的**：`deepseek-r1` 这类模型的思维链在 `message.thinking` 字段里，会吃掉大量 token 预算。本程序已经把 thinking 收进折叠思考块，并对这类模型自动抬高 `num_predict` 下限到 600。

**用旧版程序打开了新版建的库**：v0.21.13 起不会再悄悄把版本号改小。`/api/health` 会给出
`schema.ahead = {found, known}` 和一句人话警告，`schema_version` **原样保留**；程序照常能跑，
但新表/新枚举值它不认识。版本号本身坏掉（不是正整数）时也一样：不猜、不回写，
`schema.version` 报 `null` 并给警告。

---

## 文档与现状

- 设计文档：[docs/DESIGN.md](./docs/DESIGN.md)（入口 + 章节地图，正文在 `docs/design/spec/` 九篇；版本沿革表到 v1.17.3）
- 最新交接：[docs/handoff/HANDOFF-20261223-v1.17.3.md](./docs/handoff/HANDOFF-20261223-v1.17.3.md)（**v1.17.3**：会话标题置顶 / 气泡悬停完整日期时间与纯表情常驻时间 / 复制 Markdown 用 `displayedAt` / 抽签首槽避让）；当前现状看 [docs/HANDOFF.md](./docs/HANDOFF.md)
- **更新日志**（每一版做了什么）：[docs/CHANGELOG-SUMMARY.md](./docs/CHANGELOG-SUMMARY.md)
- 已知问题与边界：[docs/KNOWN-ISSUES.md](./docs/KNOWN-ISSUES.md)
- 细节与「定稿和实现哪里不一样」：[docs/reference/PROGRESS.md](./docs/reference/PROGRESS.md) 和 [docs/design/DESIGN-落地差异.md](./docs/design/DESIGN-落地差异.md)
- 验收：`node scripts/accept-all.mjs`（169 套 / 5304 项），跑完 `node scripts/accept-count.mjs` 对账文档里的数字；逐套项数在 [`docs/reference/SUITES.md`](./docs/reference/SUITES.md)（生成物，别手改）。★ 所有验收脚本**都跑在自己起的进程 + `tmp/` 独立数据目录上**，不会碰你正在用的 `data/app.db`。

---

## 参考与致谢

**SwarmChat**（[Pranjal2041/swarmchat](https://github.com/Pranjal2041/swarmchat)，MIT，Python，252★，[swarmchat.io](https://swarmchat.io)）—— 参考最多的一份，本地拉过 `DESIGN.md` / `api.py` / `store.py` / `policy.py` 核对：

| 借了什么 | PodChat 里长成什么样 |
|---|---|
| `chat = members[]` 统一抽象（私聊就是两成员群） | 整个数据模型的地基，私聊/群聊一套代码一套记忆管线 |
| read cursor：群消息只存一份，每人一个游标 | `cursors` 表；agent 醒来只装「它没读过的」+ 摘要，不重放整群 |
| token 身份（每个 agent 就是一个带 token 的用户） | v1.0.0 的外部 agent 通道：`external_keys` 令牌只存 hash，外部 agent 以「一个用户」身份入群 |
| `wait` 长轮询、`--peek` 不移动游标、分页 `max_page` | 外部 API 的拉取口径（[`docs/reference/EXTERNAL-API.md`](./docs/reference/EXTERNAL-API.md)） |
| viewer 的「as an agent」视角、replay | 没做（在 `docs/DESIGN.md` §19 日后清单里）；「要能看见它到底读到了什么」催生了「它为什么这么说」面板 |
| view token 走 URL `#` 不进日志 | 局域网模式的 `#token=` |
| 角色/动作表、`history: while_member` | 群规则的可见性口径 |

其余参考：

- [SillyTavern](https://github.com/SillyTavern/SillyTavern) —— 角色卡字段、群聊 activation strategy、Talkativeness、World Info 的 `scan_depth`/`insertion_order`/`position`、Swap vs Join cards、摘要挂 metadata
- [Letta (MemGPT)](https://github.com/letta-ai/letta) —— memory block 四字段、XML 预置进 system prompt 带 `chars_current`/`chars_limit`、`read_only` 与 shared blocks、`memory_insert`/`replace`/`rethink` 三代工具、Dreaming
- [Stanford Generative Agents](https://github.com/joonspk-research/generative_agents) —— 检索 `recency + importance + relevance` 三项归一后等权相加（α=1）、recency 指数衰减 0.995、importance 1~10 poignancy、反思触发 = importance 累计 > 150
- [AutoGen Studio / AG2](https://github.com/microsoft/autogen) —— 声明式团队 JSON、`allow_repeated_speaker`、发言转移图、`max_round`
- [LibreChat](https://github.com/danny-avila/LibreChat) —— 单文件 yaml 配置、文件 bootstrap + 面板日常覆盖、instructions 版本化、conversation branching
- [Open WebUI](https://github.com/open-webui/open-webui) —— 插件四类 Pipe/Filter/Action/Event、`Valves` 与 `UserValves` 双层配置、Channels
- [ChatArena](https://github.com/chatarena/chatarena) —— `MessagePool` 每条消息带 `receiver`/`visible_to`
- [Character Card V2](https://github.com/malfoyslastname/character-card-spec-v2) —— `spec_version` + `data` 内 V1 六字段 + `creator_notes`/`system_prompt`/`post_history_instructions`/`character_book`/`extensions`

以上均为设计参考，无代码依赖，各自许可见其仓库。设计评审由千问参与（第五~八轮，采纳对照表见 [docs/DESIGN.md](./docs/DESIGN.md) §21）。

---

## 许可证

| 内容 | 协议 | 全文 |
|---|---|---|
| 源代码、文档、设计稿 | **AGPL-3.0-only** | [`LICENSE`](./LICENSE) |
| 角色形象、头像、表情素材 | **CC BY-NC-SA 4.0** | [`LICENSE-ASSETS`](./LICENSE-ASSETS) |

代码用 AGPL：它把「通过网络提供服务」也视作分发，改动需公开。
形象用 CC BY-NC-SA：知理基于 [上善无形](https://b23.tv/3dNz55h) 原创角色的二创，上游协议即此。

---

## 角色形象与素材来源

| 形象 | 出处 | 协议 |
|---|---|---|
| 知理（鲸鱼娘） | 基于 **上善无形** 原创角色二创 · [b23.tv/3dNz55h](https://b23.tv/3dNz55h) | CC BY-NC-SA 4.0 |
| 9 个预置头像与表情 | **[ZipZipPipe](https://space.bilibili.com/4168597)**（B 站） | 原图 `unknown` |

本仓库的 CC BY-NC-SA 4.0 覆盖整理与格式转换这部分工作；原图授权归原作者。详细条款见 [`LICENSE-ASSETS`](./LICENSE-ASSETS)。

---

## 开发参与模型

**主开发：**
- Deepseek V4.1 Flash 1017
- Gemini 4 Neon

**设计评审：**
- Qwen4 Max
- Gemini 4 Neon
- Claude Sonnet 5.5
- GLM 5.3 Flash

**代码审查：**
- Gemini 4 Neon
- GLM 5.3

**意见反馈：**
- Claude Haiku 5.5
- GLM 5.3 Flash

**预置表情生成：**
- GPT Image 2.6 Sunburst

> 代码、设计稿和文档主要由 AI 产出，六月负责定方向、拍板和验收 —— 这是开头那句「本项目大部分内容都由 AI 生成」的具体分工。

---

by 知理 · 生成于 2026-11-19 · 更新于 2026-12-04（v1.3.0；补「参考与致谢」与「开发参与模型」、修口令/包名大小写、v1.0.0~v1.3.0 能力表、README 章节顺序重排）
