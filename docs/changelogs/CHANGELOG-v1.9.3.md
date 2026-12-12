# CHANGELOG v1.9.3（2026-12-12）

> 版本：**v1.9.3** / schema **v14（不变）**
> 施工单：[`../plans/20261212/PLAN-20261212-R1.5.md`](../plans/20261212/PLAN-20261212-R1.5.md)
> 上游方案：[`../plans/20261211/PLAN-20261211-remaining-roadmap.md`](../plans/20261211/PLAN-20261211-remaining-roadmap.md) §4 的 R1.5 行（v3 定稿）
> 六月原话：「继续开发podchat，整理好内容后开工。」
by 知理 · 生成于 2026-12-12 13:50

## 1. 一句话

R1.5 插空池的五件小刀：**修两个声明级 bug**（工具回灌走错分支、计时串轮）、**补上 `extension` 合并丢的标签与权重**、**让 `/api/health` 报出自己是谁**（启动器据此分辨双实例）、**把配置默认值变成一页生成物并加断言**、**给 zcode 的 MCP 桥交了同步 diff**。没有新界面、没有 schema 变更、没有既有接口字段的语义变化。

## 2. 逐项（病灶 → 改法 → 边界）

### 2.1 W1 `turn.ts` 两处声明瑕疵

- **病灶**
  - `useNativeToolRole` 在 `core/turn.ts` **声明了两次**：外层是「adapter 认 + 本轮真有原生工具 + provider 没关」三条件，内层又声明一次、只判前两条件里的两个 —— 于是 `toolMode === 'text-protocol'`（本轮没有原生 `tool_calls`）时也会走「原生回灌」分支，伪造 `assistant{tool_calls}` + `role:'tool'`。
  - `turnStart` 是**模块级可变**：一轮开始就覆盖全局，两个轮次并发时先起的那轮后面每个 `markTurn` 都在拿另一轮的起点算差值（只影响 `PODCHAT_DEBUG_TIMING` 的计时日志）。
- **改法**
  - 删掉内层那次声明，统一用外层三条件的；注释改成指向「本函数开头那处声明」（不再写死行号，行号会漂）。
  - 计时起点改成按消息 id 记的进程内 Map（`turnStarts`）：`markTurn` 本来就收 `msgId`，**调用点一个都没改**；`finally` 里与 `activeTurns.delete` 一起摘掉。
- **边界**：只动声明与生命周期，不动流式循环、不动残渣切点、不动回灌内容。
- **断言**：`accept-turn-role` 13 项 —— 只声明一次、声明含 `toolsForNative`、两条回灌分支都在、`turnStart` 零残留、Map 三件套（set / get / delete）。变异取证：把 `!!toolsForNative` 去掉 → 2 条红。

### 2.2 W2 `extension` 合并丢 tags / importance

- **病灶**：`core/memory.ts` 的 `replaceMemory()` 只 `UPDATE memories SET text=?`；FTS 重建还用**旧** `tags_json`。三个 extension 调用点（`core/tools.ts` 的 `memory_insert`、`api/routes/agents.ts` 的手动补录、`core/reflect.ts` 的反思合并）都不传新内容带的 tags / importance —— 一条记忆被扩展后，「这次新加的信息」对应的标签与权重直接消失。
- **改法**
  - `replaceMemory` 的 `opts` 增 `addTags?: string[]`（并集，`trim` 后去重、空串丢掉、不截断）与 `importance?: number`（`max(旧, 新)`，新值先夹到 `[0,1]`）。
  - `UPDATE` 一并写 `tags_json` / `importance`；FTS 的 `tags` 列统一写空格分隔（与 `insertMemory` 同形）。
  - 三个调用点补传；`memory_replace`（显式改写一条）**不传** —— 它没有 tags 入参，保持旧口径。
- **边界**：合并语义只增不减（标签不会被清掉、重要度不会被调低）；判重判据（`dedupe`）一字未动；`memory_replace` 行为不变。
- **断言**：`accept-memory-extend` 20 项 —— 并集去重、重要度 `max` 与「更低不压低」、夹取、**FTS 按新标签真能搜到**（trigram 分词，用 ≥3 字标签查）、`memory_replace` 不动标签、三个调用点的源码接线各一条。变异取证：把 `tools.ts` 的 `addTags` 去掉 → 对应那条红。

### 2.3 W3 双实例：选端口先连一下 + `/api/health` 报身份 + 收尸只收自己的（C10）

- **病灶**（实测校正，原方案那句「两进程都能 bind 2333」不准确）
  - A 绑 `127.0.0.1:P`、B 再绑同一地址 → **`EADDRINUSE`**；能并存的是 **A 绑 `0.0.0.0:P`、B 绑 `127.0.0.1:P`**。
  - 并存之后**新连接**打到**后绑的具体地址那个**（`probe-dualbind-third.mjs` 实测、便携包真跑复现），**已建立的连接**留在原来那个 —— 同一个人两个页面能看到两份数据。
  - `findFreePort()` 只「试着 bind」判占用，于是第二个实例以为端口空着就绑上去（它 bind 得成功）。
  - 启动器判据是「文件里的 pid 活着 + 端口上有应答」，分不清「应答的是不是我记录的那个」；`--stop` 按 `rt.pid` 收，杀完端口还在响。
  - health 只回 version / startedAt / uptimeMs / db / schema / local，**没有任何身份**。
- **改法**
  - ★★ **选端口先连一下**：`findFreePort()` 加 `portAnswers(port)`（`net.connect` 到 `127.0.0.1:port`、300ms 超时；连通＝有人应答 → 跳过）。第二个实例因此**顺延**，不会再抢同一个端口。
  - `/api/health` 加 `pid` / `port` / `instanceId`（原有字段一字未改）；`.runtime.json` 同步加 `instanceId`。
  - 启动器 `alreadyRunning()` 比「应答方 pid」与「文件里记的 pid」（`instanceId` 两边都有也比）；不一致 → **不许再起一个**、也不假装在跑；`--check` 把两个进程号列出来。
  - ★★ `--stop` **只收 `rt.pid`**（这个包自己的实例）。并存时「应答的那个」可能属于**另一个数据目录**，杀它等于杀了别人家的实例；收完只报剩余 pid、不再接着杀。
  - ★ 服务端**不做**「启动时探自己端口」：实测进程自己连自己的绑定点会打回自己（`answeredPid=35908 me=35908`），那版探针永远探不出并存，已删除并留注释记这个结论。
- **边界**：健康接口是**加字段**，老客户端无感；**不新增 OS 级互斥**（`SO_EXCLUSIVEADDRUSE`（`listen({exclusive:true})`）实测挡不住「通配 + 具体」并存，`probe-exclusive-bind.mjs`）；端口被占时顺延（与以前一致）。
- **断言**：`accept-instance-id` 18 项 —— 真起两个进程（A `0.0.0.0` + B `127.0.0.1`），断言 **B 顺延到下一个端口**（实测 7656→7657）、A 仍独占原端口、两边各自自洽、选端口前确实先 `portAnswers()`、启动器四条源码判据（比 pid / 比 instanceId / 双实例拒起 / `--stop` 只收自己的）。变异取证：health 去掉 `pid` → 2 条红。

### 2.4 W4 配置项唯一真源表（C15）

- **病灶**：默认值散在 `types.ts` 的 `DEFAULT_RULES`、`brakes.ts` 的 `normalizeRules`、`limits.ts` / `autolock.ts` / `prefs.ts` / `websearch.ts` / `vision.ts` 的常量，外加一批 `process.env.*`；设置页、设计稿、代码各写一份，**没有任何断言守着它们一致**。
- **改法**
  - `scripts/gen-config-doc.mjs`：用 tsx **import 真实模块**取值（不解析源码猜），再扫 `apps/server/src` 与 `scripts/portable/launcher.mjs` 的具名 `process.env.*` 取读取点；输出确定性 Markdown（无时间戳、无绝对路径、LF、无 BOM）。`--write` 才落盘。
  - 生成物 `docs/reference/CONFIG.md`：3 节 / 71 行 —— 28 个群规则键（默认值 + 夹取范围 + 真源行）、24 个全局设置键、19 个环境变量。
  - `scripts/accept-config-doc.mjs`：重生成逐字节比对 + 每个键都在表里 + 夹取范围用 `normalizeRules(-999999/999999)` 实测比对 + 环境变量三边相等且行号能回指到含该 `process.env` 的源码行 + 格式检查。
- **边界**：纯文档 + 一个生成器，**不动任何业务代码**；行号是生成时的快照（改了相关源码要重生成一次，断言会提醒）。
- **断言**：`accept-config-doc` 10 项。变异取证：把表里的 `60000` 改成 `61000` → 3 条红；`--write` 复原 → 全绿。

### 2.5 W5 zcode MCP 桥同步（C19，只给 diff）

- **病灶**：`G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`（小嘎的工作区）停在 v1.7 口径：`podchat_read` 不渲染 `status`、ack 不带 `cursorCap`、没有 `maxChars`、没有 `podchat_wait` / `podchat_agents`。
- **做法**：逐条对照 `docs/reference/EXTERNAL-API.md`、`api/ext.ts`、DSH 插件 v1.2.0 的实现，产出**可直接 `git apply -p1` 的 diff**（222 增 / 16 删、14 个 hunk）+ 说明。覆盖 4 处必改，另补 5 处同源（`pending` 提示两处、`/me` 的 `files` 块、`turnOutcome`、`EXT_CHAT_DAILY_CAP`、`podchat_read` 的工具描述）。
- **边界**：**G: 盘一个字节没动**（只 `Copy-Item` 读出来打 diff）。套用与语法验证在工作区外做：`git apply` 干净套上 + `node --check` 通过 + 起 stdio 得 11 个工具、`serverInfo.version = 1.2.0`。
- **产物**：[`../reference/c19/podchat-mcp-v1.7-to-v1.9.diff`](../reference/c19/podchat-mcp-v1.7-to-v1.9.diff) + [`../reference/c19/C19-zcode-mcp-notes.md`](../reference/c19/C19-zcode-mcp-notes.md)（含 apply 姿势、基线与 sha、三件要他自己拍板的事）。
- **顺带核对出 6 处文档与代码的出入**（记进 `KNOWN-ISSUES` 二·二十 #6）：`EXTERNAL-API.md` 抬头停在 v1.8.0、`wait` 的 `reason:'closed'` 漏写、`/messages` 的 `limit` 上限实际 200（文档 50）、`chat.roundActive` 是硬编码 `false` 却被当状态字段、`maxChars` 是桥自己的渲染参数（服务端没有）、`api/ext.ts` 而不是 `api/routes/ext.ts`。

## 3. 验收数字

- 全量 **140 套 / 4586 项全绿**，对账 0（`node scripts/accept-parallel.mjs`；本轮新建 4 套 61 项）。
- 新增：`accept-turn-role` 13 / `accept-memory-extend` 20 / `accept-instance-id` 18 / `accept-config-doc` 10。
- 变异取证：三处刻意改坏各红一次（`toolsForNative` 缺项 / `addTags` 不传 / health 无 `pid`），复原后全绿。
- 双端 `tsc --noEmit` 0；`npm run build` 后 `node dist/server.js` 冒烟：`/api/health` = `1.9.3` / schema 14 / 新字段在。
- 便携包验收 **33/33**（重建 `tmp/portable/` 组装目录之后）。
- **便携包真跑（双实例形态）**：常驻实例占 `0.0.0.0:2333` 时起便携包 → 它**顺延到 2334**；`--check` 报「在跑（端口 2334）」；再双击只开浏览器不起第二个进程；`--stop` 只收自己那个（2334 释放、2333 仍在跑）。
- 专项：`accept-portable` 33/33、`accept-tool-residue` 34/34、`accept-reason-seg`、`accept-truncation` 全绿（后三套都按路径读 `turn.ts`，本轮改过它）。

## 4. 升级提示

- **接口**：`/api/health` 多了 `pid` / `port` / `instanceId` 三个字段（只增不改）。外部客户端如按字段集合做严格校验，要把这三个认进去。
- **行为**：`extension` 合并现在会更新标签与重要度；已有记忆不会被追溯修改，只有**新发生**的合并才带上。
- **便携版**：
  - 端口被占时现在会**顺延**（以前在「`0.0.0.0` 已被占」的情况下还能 bind 同一个端口，新连接会打到后起的那个）—— 如果之前遇到过「同一个地址两个页面数据不一样」，原因就是这个。
  - `.runtime.json` 的 pid 与「端口上应答的 pid」不一致时**拒绝启动**（以前会当「已经在跑」直接开浏览器）。
  - `stop.cmd` **只收这个包自己的实例**；如果端口上还有别人的实例，它会报出那个 pid 但不替你杀。
- **开发**：`docs/reference/CONFIG.md` 是生成物；改过 `core/` 里的默认值/夹取/环境变量读取后，跑一次 `node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs --write`，否则 `accept-config-doc` 会红（这是有意的）。
- **数据库**：schema 不变（v14），老库直接开。

## 5. 打包与发布（2026-12-12）

| 项 | 值 |
|---|---|
| 便携包 | `backups\podchat-portable-v1.9.3-win-x64.zip` · **79,126,560 B（75.5 MB）/ 3061 文件** · 解压后 169.7 MB |
| sha256 | `45eb302c4828a928ecd7524b538ca750d38cdf6a24a9aba527c8b4d9c39714c8` |
| 发布目录 | `backups\release\v1.9.3\`（zip 副本 + `SHA256SUMS.txt` + `.sig` + `allowed_signers` / 公钥 / `RELEASE-NOTES.txt` / `verify-release.cmd`·`.ps1`）；签名 + 哈希**校验通过** |
| 便携包验收 | **33/33** |
| GitHub release | [`releases/tag/v1.9.3`](https://github.com/June-szmy/PodChat/releases/tag/v1.9.3) —— **只挂 zip 一个附件**（79,126,560 B），签名与哈希留本地发布目录 |
| tag | `v1.9.3`（annotated，指向 `d603b80`） |
