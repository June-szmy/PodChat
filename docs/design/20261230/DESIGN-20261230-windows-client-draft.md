# Windows 桌面客户端设计草案：Tauri v2 薄壳（独立窗口打开本地 PodChat）

> 规划基线：**`v1.22.2` / schema `v16` / `168` 套 `5237` 项全绿**（HEAD `948f1aa`；本稿**不改** schema、路由、设置键、工具、server 行为）
> 状态：**v3 定稿 · 已实现（未发版）**（三轮评审 3/3「能」、阻塞 0，记录见 [REVIEW-20261230-windows-client-design.md](../../reviews/20261230/REVIEW-20261230-windows-client-design.md)；六月 2026-12-30 17:12「按默认开工」。2026-12-30 实现完成：`apps/desktop/src-tauri`（Tauri v2 薄壳）+ `launcher --print-config` + `pack-portable --desktop` + `accept-desktop-shell` 24 项 + Rust 单测 27；全量 **169 套 / 5261 项全绿**；**PoC/壳先不发版**：未改版本号、未打包发布，发布版本号待排期；未手测清单见 `KNOWN-ISSUES.md` 〇节）
> 来源：方向讨论纪要 [REVIEW-20261230-windows-client-direction.md](../../reviews/20261230/REVIEW-20261230-windows-client-direction.md) + 六月 2026-12-30 拍板（「1.按推荐 2.zip 3.可以的，我想要的效果只是不依赖其他浏览器就能打开。你继续写设计吧」）
> 排期：按六月拍板——**先推 `v1.23.0` 同步数据底座，壳 PoC 并行起草契约，本线先不发版**；本稿不绑定发布版本号（原 `v1.22.0` 槽位顺延），发版时再定
> 现状证据：[NOTES-20261230-windows-client-survey.md](../../../tmp/NOTES-20261230-windows-client-survey.md)（只读探查，file:line 见正文引用）、[NOTES-20261230-tauri2-research.md](../../../tmp/NOTES-20261230-tauri2-research.md)（Tauri v2 官方文档/源码核对，本轮只读调研）
> by 知理 · 生成于 2026-12-30 15:40 · 更新于 2026-12-30 19:55（实现完成 + 实机修 GUI 子系统黑框、未发版）

---

## 0. 一句话

给现有 PodChat 便携包加一个 `PodChat.exe`（Tauri v2 薄壳）：双击后壳在后台**直起**随包的 `node.exe dist/server.js`（无黑框），就绪后用内置 WebView2 窗口打开 `http://127.0.0.1:<port>` 的本地页面；提供托盘常驻、关窗最小化、单实例唤醒、复用 `/api/shutdown` 的优雅退出；同 `DATA_DIR` 已有健康外部实例时只复用界面、不接管、退出不杀。**目标只是「不依赖其他浏览器就能打开」**，别的一概不加。

### 0.1 最需要评审的 5 条方向

1. **配置解析的唯一收口（`DATA_DIR` / `portable.json`）**：方向纪要写「数据目录与端口协商归后端」，实测后端**不读 `portable.json`**、只认 `DATA_DIR`（`apps/server/src/config.ts:53-57`，全仓 `apps/server/src` 无 `portable.json`），且 `DATA_DIR` 缺失/空串会**静默回落** `appRoot()/data`。壳要给 server 传绝对 `DATA_DIR` 又必须尊重 `portable.json`。**设计选：`launcher.mjs` 新增只读模式 `--print-config`（唯一解析源），壳调用它读 JSON**；服务进程仍由壳直接 spawn。替代方案是壳内用 Rust 复写三行优先级——两份实现会漂。是否接受「壳先问一次 launcher 配置」这条薄契约？（v2 补：调用必须 `CREATE_NO_WINDOW`，预检把 `launcher.mjs` 列进包完整性检查）
2. **已有实例判定更严（首轮三方的阻塞/建议已并入）**：① health 与 runtime 都**必须有 `instanceId` 且相等**，缺一边不再走 launcher 的宽松老口径；② `rt.pid` 活不直接算候选——先做进程身份预筛（可打开、映像名 `node.exe`、创建时间不晚于 `rt.startedAt + 5s`），不满足判 `stale`，打不开/无权限判 `unconfirmed`，防 pid 复用卡死；③ 五态里只有 `external` 复用界面，`conflict`/`unconfirmed` 拒绝启动、不杀、不删；④ spawn 后若发现 runtime 已被另一个健康实例抢先写走（pid≠自己的 child），终止自己的 child 报 `conflict`（TOCTOU）。请复查。
3. **端口口径与方向纪要不一致**：纪要写「端口被非 PodChat 进程占用才报错」；实测 server `findFreePort` 对**任何**占用者都顺延（2333 起最多 20 个，全满才 exit 1，`main.ts:92-104,224,393-397`）。**设计选：不改后端端口策略**——任何占用都顺延，壳只读 `.runtime.json` 的 `port`；只有在「同 DATA_DIR 已有身份冲突的外部实例」时才报错。首轮 3/3 同意。
4. **窗口层最小切法（首轮 2:1 主张砍 splash/错误页，已采）**：**不做 splash、不做内置错误页、不用 `navigate` 跨源切页**——服务就绪后直接 `WebviewWindowBuilder::new(..., WebviewUrl::External(url))` 建主窗；启动期间的可见反馈是**托盘图标 + tooltip「PodChat（启动中…）」**；配置/预检/启动失败用**原生 `MessageBoxW`**（不依赖 WebView2，preflight 失败也能报）显示错误码 + 日志路径，壳留在托盘可「重新启动服务」/「退出」。**退出守卫（v3 补，第二轮唯一阻塞）**：`RunEvent::ExitRequested` 在非 `Exiting` 状态一律 `api.prevent_exit()`——重试时销毁唯一旧主窗不会把壳退掉；只有托盘「退出」置位 `Exiting` 后 `app.exit(0)` 才放行。导航/新窗/下载/拖放仍须显式挂 `on_navigation`/`on_new_window`/`on_download` 与 `disable_drag_drop_handler()`（PoC 核对）。
5. **验收与边界**：新增套件 `accept-desktop-shell`（**24 项**，需先构建 `PodChat.exe`，缺 exe 红灯不跳过），用壳的 `--diagnose` 诊断口驱动真实配置解析 / 实例判定 / 停机请求，并用 `--diagnose job-selftest` 实测「壳进程退出 → Job 带走 node」；Rust `cargo test` ≥ 13 条覆盖纯逻辑与状态机；UI 托盘/单实例/拖拽/下载走手测 15 条。**单实例按 app identifier 全局生效**：同一用户同一时刻只有一个壳，不同 `DATA_DIR` 不能并行开两个壳（§1 非目标已改口径）；退出期间（≤10s）再次双击会被单实例吞掉是接受的边界。请评审。

### 0.2 关键决定速查

> 具体字段、超时、错误码以 **§3 正文**为唯一事实源；本表只列结论与依据。

| # | 问题 | 决定 | 依据 |
|---|---|---|---|
| 1 | 壳形态 | **Tauri v2 薄壳**（Rust，单窗 + 托盘）；环境：Win10 22H2 x64、WebView2 Runtime、Rust ≥ 1.92（tauri 2.13.1 `rust-version`；插件文档写 ≥1.94）；本机 rustc 1.94.0、WebView2 159.0.4402.78 | 方向纪要 3/3 一致；六月「只要不依赖其他浏览器能打开」 |
| 2 | 服务进程 | 壳**直接 spawn** `<root>/node.exe <root>/dist/server.js`，`cwd=<root>`，env 透传 + `DATA_DIR=<绝对路径>`，不设 `PORT`/`HOST`；**不经 launcher** | 方向纪要「壳直起 node」；端口顺延归 server（`main.ts:224`） |
| 3 | 配置解析 | `launcher.mjs` 新增 `--print-config`（只读，不起服务/不开浏览器/不写文件，stdout 单行 JSON；壳调用时 `CREATE_NO_WINDOW`）；坏 `portable.json` 明确报错不静默回落；**全部耗时工作放在 single-instance 锁建立之后（Tauri setup 之后的后台线程）** | `launcher.mjs:38-60` 的优先级是唯一现成实现；避免两份漂移 |
| 4 | 已有实例 | 五态：`none / stale / external / conflict / unconfirmed`（§3.3）。`stale` 判定含**进程身份预筛**（映像 `node.exe` + 创建时间 ≤ `rt.startedAt+5s`）；`external` 要求 `pid`、`port`、`instanceId` 三处一致（缺 instanceId 归 conflict）；`conflict`/`unconfirmed` 拒绝启动、不杀、不删 | 首轮评审合并；防 pid 复用与双写库 |
| 5 | 就绪判据 | `.runtime.json` 可解析且 `rt.pid === child.pid`，`GET /api/health` 200、`ok`、`pid===rt.pid===child.pid`、`port===rt.port`、`instanceId` 一致；45s 上限、300ms 轮询；期间 runtime 被另一个健康实例抢先写走 → 终止自己的 child 报 conflict | `main.ts:353`、`system.ts:80-109`；比 launcher 自起后只验 `health.ok` 严（`launcher.mjs:506-512`） |
| 6 | 窗口加载 | **无 splash/无错误页**：就绪后直建 `WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))`；失败一律原生 `MessageBoxW` + 托盘留「重新启动服务/退出」；重试成功前先销毁旧主窗再新建（全程不用 `navigate`）；**`RunEvent::ExitRequested` 非 `Exiting` 一律 `prevent_exit()`**，销毁唯一主窗不退壳；`Exiting` 放行 `app.exit(0)` | 首轮 2:1 主张砍 splash；第二轮唯一阻塞（销毁旧窗退进程）已补 |
| 7 | WebView2 数据目录 | `<DATA_DIR>/.webview2`，Rust `WebviewWindowBuilder::data_directory` 传绝对路径（配置项只能相对 localDataDir）；数据目录 UNC/网络盘或不可写 → 预检报错 | 猫猫方向意见；Microsoft 不建议 UDF 放网络盘 |
| 8 | 托盘/单实例/关窗 | 托盘从启动起在：显示窗口 / 重新启动服务（**仅 Failed 可点**）/ 打开数据目录 / 打开日志目录 / 退出；关窗只隐藏；单实例插件**第一个注册**，再次启动只唤醒窗口（**全局按 identifier**，不按 DATA_DIR 分开）；`show_menu_on_left_click(false)` | 方向纪要 + 首轮评审（锁时机、全局范围） |
| 9 | 退出 | 只对**自己 spawn 的 child**：读 `.runtime.json` 的 `port`/`shutdownToken`，原生 HTTP POST `/api/shutdown`（Host 回环、无 Origin、无代理头、token 头）→ 202 后等 child 退出 ≤10s → 超时才终止自己的 Job；外部实例退出什么都不做；用 `app.exit(0)` 不用 `std::process::exit` | `system.ts:112-155`、`launcher.mjs:235-271`；shutdown 拒任何 Origin |
| 10 | 进程防僵尸 | 每次壳运行建一个 Job Object，只放自己的 `node.exe`：`KILL_ON_JOB_CLOSE \| SILENT_BREAKAWAY_OK`；壳崩溃/被杀时 OS 带走 node；node 的子孙（explorer/cmd/默认浏览器助手）不进 Job、不被误杀；不采用「壳进程自己入 Job」（会连带 WebView2 进程） | 首轮评审；Win32 Job 语义；不沿用 `taskkill /T`（`launcher.mjs:305-317`） |
| 11 | 绿色 zip | 扩展 `pack-portable.mjs --desktop`：现有白名单 stage + `PodChat.exe` + manifest 壳条目（sha256）；产物 `backups/podchat-desktop-v<ver>-win-x64.zip`；入口双击 `PodChat.exe`，`start.cmd`/`launcher.mjs` 留作无壳兜底；首版只发 zip、不签名、不装安装器、不做自动更新 | 六月拍板「2.zip」；现有 zip 80.3MB（`backups/podchat-portable-v1.22.2-win-x64.zip`） |
| 12 | 不动什么 | 不改 server 代码、schema、路由、设置键、工具；前端默认不改（仅留 §6 的 `target=_blank` 极小预算）；不新增 npm 运行时依赖；无新 env | 见 §1 非目标 |

---

## 1. 目标 / 非目标

### 目标

1. **不依赖浏览器打开 PodChat**：双击 `PodChat.exe` 即出现一个独立的 PodChat 窗口（内置 WebView2），页面仍是服务端提供的同一套 Web UI。
2. **关窗不杀服务**：点窗口右上角关闭只是隐藏到托盘；托盘可唤回；在跑的回合不被关窗打断。
3. **单实例（全局）**：再次启动 `PodChat.exe` 只唤醒已有窗口，不新起 node、不改 `.runtime.json`。
4. **优雅退出**：托盘「退出」复用 `/api/shutdown`，等 server 排空 + WAL checkpoint + 删 `.runtime.json` 后壳再退；超时才终止自己的进程。
5. **兼容现有底座**：`DATA_DIR > portable.json > ./data`、端口顺延、`portable.json` 只读、外部实例只复用不杀、`launcher.mjs`/`start.cmd`/`stop.cmd` 保持无壳可用。
6. **绿色 zip 可整包拷走**：沿用现有便携包内容 + 壳 exe；数据默认落包旁 `data/`。

### 非目标（这版明确不做）

- 不改前端功能、不改后端逻辑、**不新增任何 `/api/*` 路由、schema、设置键、工具或环境变量**（`DATA_DIR`/`PORT`/`HOST` 等沿用现状；新增的只有 `launcher.mjs --print-config` 与 `PodChat.exe --diagnose` 两个 CLI 开关）。
- **不做 splash 页、不做内置错误页**；失败/预检错误只用原生 `MessageBoxW`（无 WebView2 也能报）。
- 不做安装器（NSIS/MSI）、不做 Authenticode 签名、不做自动更新/增量更新、不做开机自启。
- 不做系统通知（Toast）、消息提示铃声、多窗口、PWA、离线模式、移动端/局域网远程壳。
- **不做多实例并行**：单实例按壳 identifier 全局生效（同一台机器同一用户只会有一个壳，第二个启动只唤醒已有窗口），不同 `DATA_DIR` 不能并行开两个壳；要并行请用无壳方式（launcher/start.cmd），不在本版范围。
- 不接管、不停止、不删除外部（非壳 spawn）启动的 PodChat 实例及其 `.runtime.json`；不做「外部实例中途消失后自动接管」。
- 不改现有 `launcher.mjs --stop` 的语义（其 pid 复用误杀面是既有风险，见 §2.3；壳不调用它）。
- **WebView2 Runtime 缺失时不做壳内自检/下载引导**：绿色 zip 没有安装器步骤，缺 runtime 时由 Tauri 内置错误对话框提示（官方 issue #13817 记录，本轮未实复现），README 写明前提；友好中文引导/自检后置。

---

## 2. 现状与约束

### 2.1 基线

- 代码基线 **`v1.22.2` / schema `v16` / 168 套 5237 项全绿**（`accept-count` 0 漂，HEAD `948f1aa`）。
- 本地 live `http://127.0.0.1:2333`：`ok=true`、`version=1.22.2`、`pid=77316`、`instanceId=9bf7e980-…`、`schema.version=16`；`/api/bootstrap` `locked=false`。
- 目标机：Win10 22H2（19045）、已装 WebView2 Runtime `159.0.4402.78`、Rust/cargo `1.94.0`、Node `v26.13.0`（≥24）。仓库内**没有任何 Tauri/壳代码**（全仓 grep 仅文档提及）。

### 2.2 现有启动/停机底座（事实，带 file:line）

| 事实 | 位置 |
|---|---|
| 数据目录优先级 `env DATA_DIR > 同目录 portable.json(dataDir) > ./data`；相对路径按 launcher 所在目录解析；`portable.json` 坏 JSON **静默回落** | `scripts/portable/launcher.mjs:38-60` |
| launcher 起 server：`spawn(process.execPath, [SERVER], {cwd: BASE, env: {...process.env, DATA_DIR: DATA}, stdio: ['ignore', 追加 outLog, 追加 errLog], windowsHide: true})`；`SERVER=<root>/dist/server.js`；日志 `data/logs/podchat.{out,err}.log` | `launcher.mjs:481-486, 468-474` |
| 已有实例：`health.ok` + `pidAlive(rt.pid)` + `health.pid===rt.pid` 且 instanceId 一致 → **开浏览器**并 exit 0；identity 不符 → 报双实例 exit 1；health 不通 → **删 `.runtime.json`** 当陈旧 | `launcher.mjs:158-196, 432-446` |
| `--stop`：先 POST `/api/shutdown`（header `X-PodChat-Shutdown-Token`、无 Origin、3s 超时）→ `waitPidExit(rt.pid, 10_000)` → 超时 `taskkill /PID /T /F`（`launcher.mjs:305-317, 346-398`）；`SHUTDOWN_WAIT_MS = 10_000` | `launcher.mjs:35, 235-271, 319-399` |
| launcher `--check` 只打印体检/运行状态，退出码只看能否写数据目录 | `launcher.mjs:412-421` |
| server `dataDir()` 只读 `DATA_DIR`，缺失/空串/未设 → `appRoot()/data`，不 trim、不报错、不预检可写，也不读 `portable.json` | `apps/server/src/config.ts:53-57`；`main.ts:129-135` |
| 端口 `DEFAULT_PORT = Number(process.env.PORT || 2333)`，`findFreePort(start, 20, bindHost)`：**任何**占用/绑定失败都顺延，全占满才 `throw` → `[fatal]` exit 1 | `config.ts:117`；`main.ts:92-104, 224, 331, 393-397` |
| `.runtime.json` 写在 `<data>/.runtime.json`，位于 `listen + attachWs` 之后；先删后写；字段 `port, pid, instanceId, startedAt, url, appRoot, version, shutdownToken`；**写失败只记日志**、服务继续跑 | `main.ts:339-358`、`main.ts:353` |
| `/api/health` 返回 `ok, version, startedAt, uptimeMs, pid, port, instanceId, db, schema, local`；**无** `shutdownToken`、`url`、`appRoot`；停机期间仍 200（只豁免 `/api/health` 与 `/api/shutdown`） | `api/routes/system.ts:80-109`；`api/app.ts:172-175` |
| `/api/shutdown` 安全门：回环 IP 且无代理头 → Host 严格回环 → **有任何 Origin 头即 403 `FORBIDDEN_ORIGIN`** → `x-podchat-shutdown-token` 常时比对 → 202 `{ok:true, shuttingDown:true}` | `api/routes/system.ts:112-155` |
| 停机时序：8s 看门狗 → 拒新/释外部长轮询 → 2s 排空（未排空则 abort + 300ms）→ 断 WS → 120ms 202 flush → 关监听 ≤2s → WAL `checkpoint(TRUNCATE)` + 关库 → 删 `.runtime.json` → exit 0（异常 exit 1） | `main.ts:235-309`；`db/index.ts:811-846` |
| 打包：`pack-portable.mjs` 组 stage（dist + 精简 package.json + `npm ci --omit=dev --omit=optional` + `node.exe` + `launcher.mjs/start.cmd/stop.cmd` + 许可/更新日志/清单），终检禁 `data/`、`*.db*`、`*.key`、`.env*`、`*.log`、`.runtime.json`、`portable.json`、`tmp/`、`backups/`；zip 产物 `backups/podchat-portable-v<ver>-win-x64.zip` | `scripts/pack-portable.mjs:89-343` |
| 现有验收：`accept-portable` 33 项测 `tmp/portable` 组装目录（**不解压 zip**）；`accept-portable-shutdown` 34 项覆盖 `/api/shutdown` 安全门/并发单飞/排空/WAL/`launcher --stop`/portable.json；`accept-instance-id` 18 项覆盖 pid/port/instanceId 三处一致与顺延 | 探查 §2.5；`scripts/lib/suites.mjs` |

### 2.3 现状坑（设计必须处理，不能假设后端已做）

1. **`portable.json` 只有 launcher 读**；壳若直起 server 只传 env，`portable.json` 不生效；env 没设又走 server 静默回落 → 与「兼容 portable.json」冲突（§0.1 #1 的方案解决）。
2. **端口对任何占用都顺延**，不存在「仅非 PodChat 占用报错」的判据（§0.1 #3）。
3. **launcher 自起后只验 `health.ok`，不比 pid**（`launcher.mjs:506-512`）——壳必须自己比。
4. **`--stop` 的 pid 复用误杀面**：`answeredBy !== rt.pid` 只警告、不终止，之后仍会对 `rt.pid` 走 `taskkill /T /F`（`launcher.mjs:346-372`）。壳**绝不调用** launcher 的停止/清理语义，只杀自己 spawn 的 child/Job。
5. **`.runtime.json` 会被后起 server 先删后写覆盖**；`.runtime.json` 的 `pid` 是 server 自身。壳判身份必须比 `pid + instanceId + port`，不能只看文件存在/端口有响应。
6. **launcher/server 都无条件删 `.runtime.json`**（`launcher.mjs:189-195, 558-575`；`main.ts:288-293`）——壳只在确认文件仍记着自己 child 的 `pid + instanceId` 时才清理；外部实例的文件绝不碰；诊断 `state` 不删任何文件。
7. **停机期间 health 仍 200** → 等待必须盯 child 退出/pid 存活，不能等 health 不通。
8. **`/api/shutdown` 对带 Origin 的请求一律 403** → 必须从 Rust 原生 HTTP 发（不带 Origin、不走系统代理、不带 `X-Forwarded-*`）。
9. **launcher `requestApiShutdown` 只有 3s 超时**，accepted=false 就立刻 `killPid`——壳的等待梯度另写（§3.6），不复用这 3s 当「10s」。
10. **health 探测 800ms 超时偏短**；主线程忙时 `alreadyRunning` 会误判。壳用 1.5s 超时 + 重试预算，并把「未确认」做成拒绝启动而不是删文件（§3.3）。
11. **server 会按需 detached 起系统助手**（`explorer.exe`/`cmd`/默认浏览器等，`api/routes/shared.ts:164-169`、`core/files.ts:616-642`、`core/agents.ts:470-478`）——Job Object 不能把它们一起误杀（§3.4 用 `SILENT_BREAKAWAY_OK` 只收 node 本体）。
12. **现有 `accept-portable` 不解包 zip**——新套件至少校验 zip 条目/PodChat.exe；真正解压起壳放 PoC 手测（§5.5）。
13. **health 暴露 `db` 绝对路径**；壳不得把 health/运行时令牌写进日志、页面或 URL。
14. 现有 `portable.json` 坏文件静默回落会悄悄把数据落到包旁 `data/`；壳入口必须**明确报错拒绝启动**（`--print-config` 做严格校验；普通 launcher 入口行为这版不动）。
15. **pid 复用**：`.runtime.json` 的 pid 活着不等于原实例还活着（§3.3 用「映像名 `node.exe` + 创建时间 ≤ startedAt+5s」预筛，防止永久停在未确认）。

### 2.4 约束与工具链

- 后端维持 Node ≥ 24 + `node:sqlite`，**零原生编译依赖**；桌面壳是另一套 Rust 工具链（tauri 2.13.1 的 Cargo.toml `rust-version = "1.92"`，单实例/壳插件文档写 Rust ≥ 1.90/1.94；本机 1.94.0 已核）。构建需要 Microsoft C++ Build Tools（VS 2022 已见安装目录，PoC 时确认 linker 可用）。WebView2 官方前置只要求 Rust crates，无需单独安装 WebView2 SDK。
- 不新增 npm 运行时依赖；构建期用 `cargo build --release` 直接编 Tauri exe（不引入 Tauri CLI 的 npm 依赖；如后续要 NSIS 再议）。
- 壳的依赖（`Cargo.toml`）：`tauri 2`（feature `tray-icon`）、`tauri-plugin-single-instance 2`、`tauri-plugin-opener 2`、`serde`/`serde_json`、`ureq`（纯 HTTP，loopback）、`windows-sys`（Job Object / 进程存活与身份 / CREATE_NO_WINDOW / MessageBoxW）；`tauri-build 2` 作 build-dep；锁定 `Cargo.lock`。
- 绿色 zip（不签名、不安装器）：SmartScreen 对无签名 exe 的提示属已知边界，写进 README；不承诺无提示。
- 本线「先不发版」：PoC 与验收在排期轮到它之前不打包发布。

---

## 3. 方案

### 3.1 总体结构与进程模型

```
PodChat.exe（Tauri v2，Rust）
 ├─ 启动：single-instance 插件最先注册并挂锁 → setup 后启动后台线程做全部慢活
 │        （期间只有托盘：tooltip「启动中」；出错用原生 MessageBoxW）
 ├─ 主窗口（就绪后才建，WebviewUrl::External(url)，label "main"）
 │    WebView2，data_directory=<DATA_DIR>/.webview2；直接加载 127.0.0.1:<port> 的 PodChat Web UI（原样）
 ├─ 托盘 + 单实例唤醒 + 关窗→隐藏
 ├─ 配置：node.exe launcher.mjs --print-config（CREATE_NO_WINDOW）→ dataDir/runtimeFile/logDir/server
 ├─ 实例判定：读 <DATA_DIR>/.runtime.json + 进程身份预筛 + GET /api/health 校验 pid/port/instanceId
 ├─ 自有模式：spawn node.exe dist/server.js（cwd=<root>, DATA_DIR=<绝对>, CREATE_NO_WINDOW）
 │              并把 node 本体放进本次壳的 Job（KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK）
 ├─ 外部模式：不 spawn、不接管、不杀；托盘标「外部运行」
 └─ 退出：自有 → POST /api/shutdown（token, 无 Origin）→ 等 ≤10s → 超时才终止 Job
```

- **不做「壳再调 launcher 起服务」**：只调 launcher 的只读 `--print-config` 解析配置；服务进程始终由壳直起，`shell:false`，不经 cmd。
- **Web UI 零改动**：页面由 server 同源提供，WebSocket、`/api/*`、cookie、`localStorage` 的 origin 都是 `http://127.0.0.1:<port>`；远程页面默认拿不到 Tauri IPC（Tauri `Origin::Remote` 不授予 IPC，能力文件里也不可能加远程域）。
- 组件职责：壳=窗口/托盘/单实例/进程生命周期/配置读取/实例判定/退出；server=端口/`.runtime.json`/health/shutdown（不动）；launcher=配置唯一解析源（只增 `--print-config`）+ 无壳兜底；`pack-portable.mjs`=加 `--desktop` 组装。

### 3.2 启动顺序、目录、配置与预检

**启动顺序（首轮评审阻塞项 #1 的修法）**：
1. `main()` 只做两件事：带 `--diagnose` 就直接走诊断（不开 Tauri、不碰窗口/单实例）；否则 `tauri::Builder` 启动。
2. 插件顺序：**第一个**注册 `tauri-plugin-single-instance`（回调=唤醒已有多实例窗口）；然后 `tauri-plugin-opener`。
3. 所有慢活（`--print-config` 子进程、可写探测、health 重试最多 ~6s、spawn）都在**单实例锁建立之后**（Tauri setup 钩子起的后台线程）执行；`main()` 与 setup 之前不做任何配置/网络/进程判定。这样启动期间快速双击的第二个 exe 会在插件 setup 阶段被拦截并转发唤醒，不会完整跑一遍判定/双 spawn（PoC 手测第 2 条核对插件锁与 setup 的先后）。
4. 主窗在「就绪」后才创建；启动期间托盘已在（`tooltip` 为「PodChat（启动中…）」），关窗/隐藏逻辑只对已存在的主窗生效。

**根目录**：壳的根 = `PodChat.exe` 所在目录（`current_exe().parent()`）。**不做 dev 根覆盖**；开发/验收时把构建出的 exe 放进临时便携目录（与发布形态一致）。

**`launcher.mjs --print-config`（新增，只读）**：
- 位置：`scripts/portable/launcher.mjs`；参数分支放在最前（`--print-config` 先于 `--stop`/`--check`/主流程）；不预检、不起服务、不开浏览器、不写任何文件、不删 `.runtime.json`。
- stdout **只有一行 JSON**（无 banner），UTF-8：
  `{"ok":true,"root":"<BASE>","node":"<BASE>/node.exe","server":"<BASE>/dist/server.js","dataDir":"<绝对>","runtimeFile":"<dataDir>/.runtime.json","logDir":"<dataDir>/logs","configSource":"env|portable|default"}`
- 失败（如 `portable.json` 坏 JSON / `dataDir` 非字符串或空串）：
  `{"ok":false,"error":"PORTABLE_CONFIG_INVALID","message":"..."}`，**退出码 2**；不静默回落。
  - 普通 launcher 主流程的旧行为（读坏静默回落）**这版不改**；只有 `--print-config` 严格。差异写进 README/本稿变更说明。
  - `DATA_DIR` 环境变量存在但为空白：按现有规则视为未设（继续看 portable.json / 默认）；相对路径按 `BASE` 解析（与现有 `resolveDataDir` 一致）。
- 退出码：0 成功、2 配置错。`--print-config` 输出字段一次定死，壳与验收都按这个 JSON 解析。
- 壳调用它：`Command::new(<root>/node.exe).arg(<root>/launcher.mjs).arg("--print-config").current_dir(<root>).creation_flags(CREATE_NO_WINDOW)`，超时 5s、捕获 stdout（**丢弃/不外泄 stderr 里的任何令牌也无 token 可言**），解析 `ok:true` 的 JSON；非 0/超时/坏 JSON → `CONFIG_HELPER_FAILED`。

**预检（壳在 spawn 前做，失败不 spawn；`launcher.mjs` 也列入包完整性）**：
1. `<root>/node.exe`、`<root>/dist/server.js`、`<root>/launcher.mjs`、`<root>/node_modules/` 存在（缺任一 → `PACKAGE_INCOMPLETE`）。
2. `dataDir` 真写探测：建目录 + 写删 `.write-probe-<pid>`（与 `launcher.mjs:102-112` 同法）；失败 → `DATA_DIR_UNWRITABLE`（不偷偷换目录）。
3. `portable.json` 坏/无法解析由 `--print-config` 的 `PORTABLE_CONFIG_INVALID` 报出。
4. `dataDir` 在 UNC/网络盘（`\\` 开头）→ `DATA_DIR_UNSUPPORTED_UNC`（WebView2 UDF 不放网络盘）；WebView2 UDF 目录 `<dataDir>/.webview2` 无法创建/写入同样报 `DATA_DIR_UNWRITABLE`。
- 错误码（统一 `ShellError`，用于 `--diagnose` JSON、原生 MessageBoxW 文案）：`PACKAGE_INCOMPLETE`、`DATA_DIR_UNWRITABLE`、`DATA_DIR_UNSUPPORTED_UNC`、`PORTABLE_CONFIG_INVALID`、`CONFIG_HELPER_FAILED`、`IDENTITY_CONFLICT`、`UNCONFIRMED_INSTANCE`、`SERVER_EXITED`、`STARTUP_TIMEOUT`、`SHUTDOWN_UNAVAILABLE`。
- 预检/配置失败时**还没有 WebView2 窗口**：用 `user32::MessageBoxW` 弹「PodChat 启动失败：<错误码/一句中文>；日志目录：<logDir>」；壳留在托盘（Failed）可重试/退出。

**传给 server 的环境**：`env = 继承自壳的 process env，再覆盖 DATA_DIR=<绝对>`；不设 `PORT`、`HOST`、`NODE_ENV`、`PODCHAT_NO_BROWSER`（保留用户已设的）。`cwd=<root>`。`node.exe` argv：`[ <root>/dist/server.js ]`（无额外参数）。

### 3.3 已有实例判定（五态）

在 spawn 前执行（`--diagnose state` 用同一函数；`state` **只读、不删任何文件**）：

**进程身份预筛**（判定 `stale` 还是 `unconfirmed` 的关键，防 pid 复用）：
- `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, pid)`：
  - 打不开且错误是 `ERROR_INVALID_PARAMETER`（无此进程）→ **pid 已死 → `stale`**；
  - 打不开但无权限/其它错误 → 无法确认 → **`unconfirmed`**；
- `QueryFullProcessImageNameW` 取映像文件名（只比 basename，不要求路径在 root 下，外部实例可以是别处 node）：basename 不是 `node.exe`（大小写不敏感）→ 该 pid 已被别的程序复用 → **`stale`**；
- `GetProcessTimes` 取创建时间：若创建时间 > `rt.startedAt + 5000ms` → 该进程晚于 runtime 文件创建，是复用 pid → **`stale`**（rt.startedAt 缺失时跳过此判据，保守视为候选）；
- 超过上面三项 → 视为「候选实例的 node 仍活」。

| 态 | 触发条件 | 动作 |
|---|---|---|
| `none` | `<dataDir>/.runtime.json` 不存在 | 起自己的 |
| `stale` | 文件存在且可解析，但 pid 已死 / 进程身份预筛不通过（非 node.exe 或创建时间过晚） | 起自己的（不主动删文件，server 启动会先删后写）；诊断口不改文件 |
| `external` | 候选活；`GET http://127.0.0.1:<rt.port>/api/health` 返回 `ok:true`，且 `health.pid===rt.pid`、`health.port===rt.port`、**`health.instanceId` 与 `rt.instanceId` 两边都存在且相等** | **复用界面**：不 spawn、不接管、退出不调 shutdown/不杀/不删 runtime；打开 `http://127.0.0.1:<rt.port>`；托盘标「外部运行」 |
| `conflict` | health 有应答但 pid/port 不符，或任一边缺 `instanceId`（不再按 launcher 老口径放行；v1.22.2 server 必写两边） | 拒绝启动：`MessageBoxW`「检测到端口上有另一个 PodChat 实例/身份不一致」；**不** spawn 第三个、**不**杀任何一个、**不**删文件；留托盘可重试/退出 |
| `unconfirmed` | 候选活，但 health 无应答/超时/非 JSON/`ok!==true`/401 | 拒绝 spawn：`MessageBoxW`「已有实例未确认（可能在忙），请稍后重试；不会启动第二个」；**不**删 runtime；留托盘可重试/退出 |

- health 探测：`GET /api/health`，超时 **1.5s**、最多 **3 次**（间隔 400ms），总预算 ≤ 5.5s；`200` 才看 JSON；`401`（`PODCHAT_LAN_STRICT_LOOPBACK=1` 时）归 `unconfirmed`。
- `rt.pid` 活而不健康时**不删文件**是刻意区别于 launcher（§2.3 #10）；同 DATA_DIR 单一写者优先于「尽量起得来」。
- 外部实例的 health 没有 `shutdownToken`（不泄露）；壳不缓存外部 token，也不需要。
- 端口被别人（非本 DATA_DIR 的 PodChat 或其他程序）占着：与 `none` 等价——起自己的 server，由 server 顺延端口（`main.ts:224`）；壳只读自己这次 runtime 的 `port`。

### 3.4 拉起自有服务、Job Object 与就绪判据

**spawn**（Rust `std::process::Command`，非 `tauri-plugin-shell`）：
- `Command::new(<root>/node.exe).arg(<root>/dist/server.js).current_dir(<root>)`
- `.env("DATA_DIR", <绝对 dataDir>)`
- **stdout 与 stderr 分别追加打开两个文件**：`<logDir>/podchat.out.log` 与 `<logDir>/podchat.err.log`（各自 `OpenOptions::append(true).create(true)` 后 `Stdio::from`，不要用同一个句柄 clone 给两边）；先 `create_dir_all(logDir)`；**不用 pipe**，避免管道回压阻塞 server。
- Windows `creation_flags(CREATE_NO_WINDOW = 0x08000000)`（无黑框）。
- **Job Object**：壳启动时 `CreateJobObjectW` → `SetInformationJobObject` 设 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` → `Command::spawn` 后立即 `AssignProcessToJobObject(job, child.handle)`（`child.id()` 即 `rt.pid`，server 的 pid 是 node 自身）。**只收 node 本体**：`SILENT_BREAKAWAY_OK` 让 node 创建的子进程不自动进入 Job，所以 server 的 `explorer.exe`/`cmd`/默认浏览器等 detached 助手不被退壳误杀；PodChat server 没有必须被 Job 罩住的子进程，因此不需要 `CREATE_SUSPENDED` 的孙进程竞态处理。**不采用「壳进程自己入 Job」**（那会把 WebView2 子进程一起纳入退出清理，行为需另验）。壳进程崩溃/被杀时 OS 关 Job 句柄 → node 被带走。只有「强制终止自有进程」时 `TerminateJobObject`；**绝不对不是自己 spawn 的 pid 调用**。
- 壳**不调用** `launcher.mjs --stop`、`stop.cmd`、`taskkill /T /F`。

**就绪判据（300ms 轮询，45s 上限）**：
1. 子进程已退出（`child.try_wait()`）→ 失败 `SERVER_EXITED(code)`；
2. 读 `<dataDir>/.runtime.json`，可解析：
   - 若 `rt.pid !== child.id()`：**TOCTOU 检查**——若该 `rt.pid` 仍活且 `/api/health` 验证它确实是另一个健康实例（pid/port/instanceId 一致）→ 终止自己的 Job、失败 `IDENTITY_CONFLICT`（不杀对方）；否则视为尚未被自己 child 覆盖的旧文件/写盘前窗口，**继续等**；
3. `rt.pid === child.id()` 时 `GET http://127.0.0.1:<rt.port>/api/health`（超时 800ms，每轮一次）返回 200 + JSON `ok===true` + `pid===rt.pid` + `pid===child.id()` + `port===rt.port` +（`instanceId` 两边都有时）相等；
4. 取 `url = http://127.0.0.1:<rt.port>`（**不信任 `rt.url` 字段**）；
5. 满足 → `ReadyOwned(port, pid, instanceId, version)`，创建主窗（§3.5）；超时（45s）→ 终止自己的 Job、失败 `STARTUP_TIMEOUT`。
- `runtime` 写失败时 server 还会继续跑（`main.ts:356-357`），此时判据永远不成立，45s 后超时失败并终止自有 child——可预期行为，日志里有 `[boot] 写 .runtime.json 失败`。

### 3.5 窗口、WebView2、托盘与单实例

**主窗（就绪后才建）**：`WebviewWindowBuilder::new(app_handle, "main", WebviewUrl::External(Url::parse(url)?))`：
- 尺寸 1280×820、最小 960×640、居中、可缩放；标题 `PodChat`；图标用仓库现有品牌图（PoC 定素材；需 ico）；`devtools(false)`（release；debug 保留）。
- `data_directory(<dataDir>/.webview2)`（Windows；官方配置项 `dataDirectory` 只能相对 `localDataDir()`，绝对路径必须用 builder 的 `data_directory`，故不依赖 config）；目录不存在先建；UDF 不可写/UNC 在 §3.2 预检已拦。
- `disable_drag_drop_handler()`（对应配置 `dragDropEnabled:false`；Windows 上不关会抢走 WebView2 的拖放事件，导致聊天窗的网页 HTML5 拖拽上传失效）。
- **无 splash、无内置错误页、不用 `navigate`**：主窗只在 `ReadyOwned`/`ReadyExternal` 时创建并直接加载最终 URL；`重新启动服务` 重试成功后若旧主窗还在（比如 ReadyOwned 崩溃后重试），先关闭销毁旧主窗再新建，避免跨源切页（由下面的 ExitRequested 守卫保证销毁唯一窗口不会退壳）。
- 导航策略（`on_navigation`，闭包捕获本次 `port`；每次新建窗口/重试都绑定当前端口）：
  - 允许：同源 `http://127.0.0.1:<port>`（同 host+port、http）；其它一律拒并交给下一步；
  - `http/https` 其它源 → `tauri-plugin-opener` 打开系统默认浏览器，返回 `false`；
  - 其它 scheme（`file:`、`javascript:`、`data:` 等）→ 拒绝。
- 新窗请求（`on_new_window`）：**必须注册**（不注册时 Tauri 默认吞掉 `target=_blank`，`MarkdownCore.tsx:115` 的外链就点不动）；`http/https` 外链交系统浏览器；同源 URL 的新窗请求按 PoC 结果处理（见 §6 拍板项 #2）。
- 下载（`on_download`）：放行并让文件落系统默认下载目录（或 PoC 决定是否弹保存框）；必须覆盖聊天文件卡/预览/共享区的下载（`MessageBubble.tsx:251` 的 `<a download>`、`PreviewBody.tsx:183`、`SharedTab.tsx:367` 的 `target="_blank" download`）。
- `frontendDist` 只放一个占位 `apps/desktop/ui/index.html`（一行空 HTML，满足 Tauri 构建校验；**从不加载**）；不打包任何前端资产。
- **Windows GUI 子系统（防黑框）**：`main.rs` 顶部必须有 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`；release exe 的 PE OptionalHeader.Subsystem 必须为 2（Windows GUI），3 是控制台子系统、双击会弹黑框（2026-12-30 实机抓到并修；`accept-desktop-shell` D22 增 PE 子系统=2 断言守门）。

**退出守卫（`RunEvent::ExitRequested`，v3 补）**：Tauri 在最后一个窗口被销毁（或全部窗口关闭）时会触发 `ExitRequested`，若无人拦截就会直接结束进程。主窗重试时要「销毁旧窗→建新窗」，中间有一段**零窗口**窗口期——因此必须挂 `RunEvent::ExitRequested`：**状态不是 `Exiting` 时一律 `api.prevent_exit()`**；托盘「退出」先置 `Exiting`、走完优雅停机、再 `app.exit(0)`，`Exiting` 时放行（不在 `ExitRequested` 里阻止）；进程最后释放 Job 句柄由 OS 兜底（正常停机后 node 已退）。不得用 `std::process::exit` 绕过（会跳过 Tauri 清理、残留托盘/单实例锁）。PoC 核对：程序性销毁最后一个 webview 触发的是 `ExitRequested`（可拦截）而非直接 `Exit`。

**托盘**（`TrayIconBuilder`，图标同 app 图标；Tauri 2 左键默认也会弹菜单，需 `show_menu_on_left_click(false)` 才是「左键唤窗、右键菜单」）：
- 从 Tauri setup 起就创建；tooltip 随状态：`PodChat（启动中…）` / `PodChat` / `PodChat（外部运行）` / `PodChat（启动失败）`。
- 菜单：`显示 PodChat` / `重新启动服务`（**仅 `Failed` 时可用**；`Starting`/`ReadyOwned`/`ReadyExternal`/`Exiting` 置灰）/ `打开数据目录` / `打开日志目录` / `退出 PodChat`。
- 左键单击：显示并聚焦主窗口（隐藏则 `unminimize()`→`show()`→`set_focus()`；窗口还没建时只记录待聚焦，就绪建窗后直接显示聚焦）。
- 所有托盘菜单动作都在 Rust 侧执行（不依赖 JS IPC）。
- **外部模式限制**：`ReadyExternal` 时若外部服务中途消失，托盘仍显示「外部运行」且「重新启动服务」置灰；页面会报连接错。恢复方式=托盘退出后再双击 `PodChat.exe`（重新判定为 stale/none 后起自己的）。不做自动接管；写进 KNOWN-ISSUES/手测。

**关闭语义**：`WindowEvent::CloseRequested` → 若状态是 `Exiting` 则放行；否则 `api.prevent_close()` + `window.hide()`（只藏窗，server 不停）。关窗不弹确认。

**单实例（全局）**：`tauri-plugin-single-instance` 第一个注册（锁在插件 setup 阶段生效，之后才跑 §3.2 的慢活）；回调里取 `main` 窗口 `unminimize/show/set_focus`；窗口还没建时记录 `wake_pending`，就绪建好后直接显示聚焦。第二次启动**不**进入配置/spawn 流程（不产生第二个 node、不写 runtime）。插件只在 Rust 侧，不需要 JS 权限。**作用域是 app identifier 的全局单实例**：同一用户同一时刻只有一个壳，**不按 DATA_DIR 区分**；第二个来自别的目录的 `PodChat.exe` 也只会唤醒现有窗口（§1 非目标已改口径）。**退出期间（≤10s）再次双击**会被单实例吞掉（第二个进程 setup 即退，首实例正在退出不会响应唤窗）——接受边界，稍等重开。

**状态机**（简化符号）：

```
Starting（仅托盘「启动中」）
   ├─ external  → ReadyExternal(url)          [建主窗；托盘「外部运行」]
   ├─ 自有就绪  → ReadyOwned(port, pid)       [建主窗；托盘正常]
   ├─ none/stale → Spawning → ReadyOwned | Failed(SERVER_EXITED/STARTUP_TIMEOUT)
   ├─ conflict  → Failed(IDENTITY_CONFLICT)   [原生弹框；不起不杀]
   └─ unconfirmed → Failed(UNCONFIRMED)       [原生弹框；不起不杀]
ReadyOwned(port,pid) ──关窗→ hidden（仍 ReadyOwned）
ReadyOwned ──child 意外退出→ Failed(SERVER_EXITED)   [原生弹框；托盘「重新启动服务」可点]
Ready*  ──托盘退出→ Exiting →（自有）shutdown → 等 ≤10s → TerminateJob(自有) → app.exit(0)
                                   （外部）直接 app.exit(0)
Failed  ──托盘「重新启动服务」→ Starting（销毁旧主窗若有 → 重新判定/拉起）
```

- `ReadyOwned` 下 `child.try_wait()` 每 500ms 在后台监视线程里检查（就是启动线程后续循环）；意外退出 → `Failed`。`Starting`/`Exiting` 时不自动重启。
- `重新启动服务` 只在 `Failed` 可点；`ReadyOwned` 想重启请退出再开（首轮 3/3 默认同意；`External` 崩溃见上面限制）。

### 3.6 退出与异常

**优雅退出（仅自有模式）**：
1. 置 `Exiting`；读 `.runtime.json`；只有当 `rt.pid === child.id()`（且 `instanceId` 与就绪时一致）才继续；否则视为文件已被覆盖 → 不发请求，直接进第 4 步。
2. 原生 HTTP `POST http://127.0.0.1:<rt.port>/api/shutdown`：header 只带 `Host: 127.0.0.1:<port>`、`X-PodChat-Shutdown-Token: <rt.shutdownToken>`、`Content-Length: 0`；**不带 Origin、Content-Type、X-Forwarded-For 等代理头**；不走系统代理（`ureq` 默认不读环境代理；PoC 确认）；请求超时 3s。
3. 收到 **202**（`{ok:true}`）→ 盯 `child.try_wait()`，**最多等 10s**（从 202 起算；服务端 8s 看门狗 < 10s）；期间不看 health。
   - 未收到 202 / 连接失败 / 3s 超时：最多重试 **2 次**（间隔 500ms，总请求预算 5s）；仍无 202 → 跳过等待，直接进第 4 步。
   - 注意：`/api/shutdown` 可能在 server 主线程排队时超时；重试是允许的（服务端 `gracefulShutdown` 单飞，并发 202 无害）。
4. 10s 内 child 退出 → 完成；未退出 → `TerminateJobObject(job)`（只杀自有的 node；`SILENT_BREAKAWAY_OK` 下其 detached 助手不在 Job 里）。
5. 清理：仅当 `.runtime.json` 的 `pid === child.id()` 且 `instanceId` 一致时才 `remove_file`（优雅退出时 server 已删；强杀时补删，防陈旧文件）；否则不动。
6. `app.exit(0)`（走 Tauri 的退出清理，不用 `std::process::exit`，避免托盘图标残留/单实例锁不释放）。壳退出过程中忽略关窗/单实例唤醒。
- 退出可被二次触发时幂等（`Exiting` 标志）。

**外部模式退出**：不调 shutdown、不杀、不删 runtime；直接 `app.exit(0)`。

**异常**：
- 壳崩溃 / 被任务管理器强杀：Job 句柄随进程关闭 → node 被 OS 杀掉（KILL_ON_JOB_CLOSE）；`.runtime.json` 留下陈旧文件 → 下次壳按 `stale`（pid 死/身份不符）处理并起自己的（server 会先删后写）。不能优雅排空，属可接受边界。
- node 意外退出（自有）：进 `Failed(SERVER_EXITED(code))`；原生弹框 + 托盘「重新启动服务」/「退出」。不自动重启（避免重启炸弹）。
- Windows 注销/关机：不保证 shell 得到优雅退出时机；Job 兜底带走 node，WAL 由 SQLite 崩溃恢复；写进 KNOWN-ISSUES/PoC 手测项。
- 启动失败（包不完整、数据目录不可写、配置坏、45s 超时、server 早退、冲突/未确认）：原生 `MessageBoxW` 显示 `ShellError` 文案 + 日志路径；托盘可重试/退出；`--diagnose` 输出同一错误码。

### 3.7 安全边界

- **远程页面零 IPC**：能力文件只给 `core:default`；不加 `dangerousRemoteDomainIpcAccess`，不启用 `withGlobalTauri`；不注册任何远程域。壳不内置任何带 JS 的页面（无 splash/错误页）。所有托盘/窗口动作在 Rust 侧；远程 PodChat 页面只走 HTTP/WS。
- **shutdownToken**：只从 `.runtime.json` 读进 Rust 内存；不出现在 URL、页面、JS、stdout/stderr、日志、`--diagnose` 输出、`/api/health`、`/api/bootstrap`；只作为 `X-PodChat-Shutdown-Token` 头发给 `127.0.0.1:<port>` 的 `/api/shutdown`；每次启动新 token，壳不缓存跨进程。
- **HTTP 只打回环**：health 与 shutdown 都只连 `127.0.0.1`；不用系统代理；shutdown 不带 Origin。
- **只杀自己**：强杀路径只有 `TerminateJobObject(自有 job)`；绝不按 `.runtime.json` 里的 pid 去 `taskkill`、也不调用 launcher 的 `--stop`。
- **外部实例只读**：不 spawn、不 shutdown、不删 runtime；退出不改其状态。
- **导航限制**：主窗只允许同源 `127.0.0.1:<本次 port>`；外链交默认浏览器；其它 scheme 拒绝；`on_new_window` 不放开任意新窗。
- 文件写面：`data/logs/*.log`、`data/.webview2/`（WebView2 缓存）、`.write-probe-<pid>`（后删）；仅此。

### 3.8 打包、构建与目录布局

**仓库新增**：
```
apps/desktop/
  src-tauri/
    Cargo.toml            # tauri 2 (tray-icon) / single-instance / opener / ureq / serde / windows-sys
    Cargo.lock            # 锁定
    build.rs              # tauri_build::build()
    tauri.conf.json       # productName PodChat, identifier com.podchat.desktop, frontendDist="../ui",
                          #   bundle.active=false（裸 exe，不做安装器）, version="0.1.0"（壳自身版本）
    capabilities/default.json   # 仅 core:default；无远程域
    icons/                # app icon（ico/png）
    src/main.rs, src/contract.rs, src/instance.rs, src/shutdown.rs, src/job.rs, src/diagnose.rs
  ui/index.html           # 一行空 HTML 占位（frontendDist 校验用，从不加载；无脚本）
```
- 根 `package.json` 加脚本（不新增依赖）：`"shell:build": "cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml"`（可选 `"shell:check"`）。`cargo` 本机在 PATH。
- **版本**：壳文件版本（Cargo/tauri.conf）用壳自身 `0.1.0` 起的语义版本，**不随 PodChat 版本号三处漂**；App 版本继续由 zip 名、`PORTABLE-MANIFEST.json` 的 `app/design`、服务端 `/api/health` 表达。manifest 新增 `shell:{file:"PodChat.exe", version:"0.1.0", sha256:"…"}`。

**打包（扩展 `scripts/pack-portable.mjs`）**：
- `node scripts/pack-portable.mjs --desktop [--no-build] [--keep] [--node <path>]`：默认流程不变；加 `--desktop` 时在组完现有 stage 后：
  1. 找 `apps/desktop/src-tauri/target/release/PodChat.exe`（`--no-build` 时不自动编；不存在则 fail：`先 npm run shell:build`）；若未传 `--no-build`，先跑 `cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml`；
  2. 复制到 stage 根 → `<stage>/PodChat.exe`；sha256 入 manifest 的 `shell` 字段与终检；
  3. `README-便携版.txt` 的 `--desktop` 模板改为「双击 PodChat.exe 打开；`start.cmd` 仍可在无壳时用」；`PORTABLE-MANIFEST.json` 增 `shell`、`desktop:true`；
  4. 产物 zip 名：`backups/podchat-desktop-v<ver>-win-x64.zip`（ASCII 便于 release-sign）；不传 `--desktop` 仍生成原 `podchat-portable-v<ver>-win-x64.zip`（行为完全不变）；
  5. 终检白名单补 `PodChat.exe`；保持禁 `data/`、`.runtime.json`、`portable.json`、`*.db*`、`*.key`、`*.log` 等（`pack-portable.mjs:242-254`）。
- 绿色包布局（解压后）：
```
podchat-desktop-v<ver>-win-x64/
  PodChat.exe          ← 双击入口（Tauri）
  node.exe  dist/  node_modules/  package.json
  launcher.mjs  start.cmd  stop.cmd
  licenses/  NODE-LICENSE.txt  README-便携版.txt  更新日志.md  UPDATE-NOTES-v<ver>.txt
  PORTABLE-MANIFEST.json
  data/（首次运行生成；含 logs、.runtime.json、.webview2、app.db…）
  portable.json（可选，用户/--setup 生成，不在包里）
```
- 首版**只发 zip**；不签名（Authenticode）、无 NSIS；SmartScreen 提示写 README（「不保证无提示」）。GitHub Release 签名链（`release-sign.mjs` 的 SHA256SUMS）不变。

### 3.9 诊断口（`--diagnose`，公开的排障/验收缝）

`PodChat.exe --diagnose [config|state|shutdown|job-selftest] [--root <dir>]`：**不开窗、不初始化 Tauri、不碰单实例锁**（`main()` 先解析 args），输出一行 JSON 后退出：

- `config`：调 `--print-config` 解析同一套逻辑，输出 `{ok,root,node,server,dataDir,runtimeFile,logDir,configSource}` + 预检 `{nodeExe,server,launcher,nodeModules,dataDirWritable,notUnc}`（失败带 `error/message`）。
- `state`（默认）：同上 + 五态判定 `{state:"none|stale|external|conflict|unconfirmed", runtime:{port,pid,instanceId,version}（**不含 shutdownToken**）, decision:"spawn_own|adopt_external|refuse_conflict|refuse_unconfirmed|fail_preflight", exitPolicy:"owned_graceful|external_none|refuse", url?}`。
- `shutdown --expect-pid <pid> [--expect-instance <instanceId>]`：**必须带 `--expect-pid`**（且与 runtime 的 pid 一致、instanceId 提供时也一致），否则**不发请求、退出码 2**；身份对上才走「壳式优雅停机」（POST→等待），输出 `{requested,status,accepted,waitMs,exited,forced}`；**不打印 token**。GUI 的退出路径只对自己 child 用，不存在这条 CLI 入口。
- `job-selftest`：用与 GUI 相同的 Job 配置（`KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK`）创建 Job → spawn `<root>/node.exe -e "setTimeout(()=>{},60000)"`（`CREATE_NO_WINDOW`）→ Assign → 输出 `{"ok":true,"childPid":N}` → **进程正常结束（不显式 Terminate）**；OS 关 Job 句柄时该 child 应被带走。供验收断言「壳进程退出 → Job 杀 node」。
- `--root` 仅诊断用（默认 = exe 所在目录）；GUI 路径永远用 exe 目录。缺省无参数运行 GUI。
- 诊断口不写数据目录（`shutdown` 只触发 server 自己的正常停机写盘；`state` 只读、不删文件）。

---

## 4. 迁移 / 回滚

- **零数据迁移**：schema 不动（`v16` 保持），`data/app.db`、`portable.json`、现有 `data/` 布局不变；新增的仅是壳自己写 `data/.webview2/`（WebView2 缓存，可删，删了只丢窗口缓存）与沿用 `data/logs/`。
- **无破坏性接口变更**：server 代码零改动；`launcher.mjs` 只加 `--print-config`（纯只读分支），`--stop`/`--check`/主流程行为不变；`pack-portable.mjs` 默认行为不变（`--desktop` 才产出壳 zip）。
- **回滚**：删 `PodChat.exe` 即回到「launcher + 浏览器」；旧便携包/旧 zip 完全可用；`data/` 不动即可回退。`--print-config` 坏文件严格报错只影响壳入口，旧 launcher 行为保留。
- **失败隔离**：壳启动失败不写 `.runtime.json`（除非 server 已起又超时，由服务端自己写/删）；不触碰已有外部实例的 runtime。

---

## 5. 验收标准

> 预期全量基线：**168 套 / 5237 项 → 169 套 / 5261 项**（`accept-desktop-shell` +1 套 24 项；`SUITES.md` 由 `accept-count --write` 生成）。先红后绿；缺 `PodChat.exe` 时此套红灯并提示先构建，不跳过。

### 5.1 新增 Node 套件 `scripts/accept-desktop-shell.mjs`（24 项）

登记进 `scripts/lib/suites.mjs`（`{name:'Windows 桌面壳', file:'scripts/accept-desktop-shell.mjs'}`），输出 `[OK]/[NG]` + 末尾 `Windows 桌面壳：X/Y 通过`。舞台用隔离临时根（复制真实 `launcher.mjs`、`node.exe` 硬链接/复制、真实 `dist/` 或夹具）与空闲端口；不碰 live 数据。四组：

**A. 配置与预检（6）**
1. `launcher.mjs --print-config` 无 `DATA_DIR`、无 `portable.json` → stdout 是纯单行 JSON（无 banner、`ok:true`、`dataDir===<root>/data`、`server===<root>/dist/server.js`、`runtimeFile===<dataDir>/.runtime.json`、`logDir===<dataDir>/logs`、`configSource==='default'`）。
2. `portable.json` 的**相对** `dataDir` → 解析为绝对路径、按 launcher 所在目录（root）而非 cwd；`configSource==='portable'`。
3. `DATA_DIR` **相对**路径按 root 解析；`DATA_DIR` 覆盖 `portable.json`（`configSource==='env'`）；`DATA_DIR` 纯空白串按未设处理（回 `portable.json`/default）。
4. 坏 `portable.json`（非 JSON / `dataDir` 非字符串或空串）→ `--print-config` 退出码 2、`{"ok":false,"error":"PORTABLE_CONFIG_INVALID",...}`，**不**回落默认。
5. `PodChat.exe --diagnose config --root <fixture>` 输出的 `dataDir` 与 launcher `--print-config` 一致；缺 `dist/server.js` **或**缺 `launcher.mjs` → `decision:"fail_preflight"` 且 `error` 为 `PACKAGE_INCOMPLETE`（不 spawn；`--diagnose` 不创建窗口）。
6. 数据目录不可写（夹具把 `data` 路径做成指向只读文件/只读目录）→ `--diagnose config` 报 `DATA_DIR_UNWRITABLE`，不 spawn、不写探针残留。

**B. 实例判定（8）**
7. 空数据目录 → `--diagnose state` 输出 `state:"none"`、`decision:"spawn_own"`、`exitPolicy:"owned_graceful"`。
8. 夹具 runtime（pid=夹具 server 自身、instanceId=abc、port+startedAt）且 `/api/health` 返回同 pid/port/instanceId、ok:true → `state:"external"`、`decision:"adopt_external"`、`exitPolicy:"external_none"`、`url==="http://127.0.0.1:<port>"`；stdout 无 `shutdownToken`。
9. 夹具 health 返回 pid 与 runtime 不同 → `state:"conflict"`、`decision:"refuse_conflict"`、`exitPolicy:"refuse"`。
10. 夹具 health 或 runtime 任一边缺 `instanceId`（或不等）→ `state:"conflict"`、`decision:"refuse_conflict"`。
11. 夹具 runtime 的 pid 是活的 `node.exe`、创建时间早于 `startedAt`，但 health 超过 2s 不应答 → `state:"unconfirmed"`、`decision:"refuse_unconfirmed"`；耗时落在重试预算内（≤8s）。
12. runtime 的 pid 已死 → `state:"stale"`、`decision:"spawn_own"`；**诊断前后 `.runtime.json` 内容不变（不删）**。
13. runtime 的 pid 是活着的**非 node.exe** 进程（夹具起一个 `powershell.exe -Command Start-Sleep 30`）→ `state:"stale"`、`decision:"spawn_own"`（pid 复用预筛生效）；诊断不改该进程、不删文件。
14. **真 server**：隔离 DATA_DIR 起 `dist/server.js`（`PODCHAT_TEST=1`，自由端口）→ runtime 8 字段齐全；`PodChat.exe --diagnose state --root` 判 `external` 且 `runtime.pid`/`instanceId`/`port` 与 `/api/health` 三处一致；stdout 无 token。

**C. 优雅停机与 Job（5）**
15. 夹具 HTTP 服务记录停机请求：`PodChat.exe --diagnose shutdown --expect-pid <夹具 pid> --expect-instance <abc>` 发出 POST `/api/shutdown`，header 含 `x-podchat-shutdown-token`（等于夹具 runtime 写的值）、`Host` 为 `127.0.0.1:<port>`、**无 `Origin`**、无 `X-Forwarded-For`/`X-Real-IP`、`Content-Length: 0`；输出 `accepted:true`。
16. **门禁**：`--diagnose shutdown` 不带 `--expect-pid`，或 `--expect-pid` 与 runtime 不符 → 退出码 2、**零请求**到夹具；`--expect-instance` 不符同样零请求。
17. **真 server**：隔离 DATA_DIR 起服 → 带正确 expect 的 `--diagnose shutdown`：`accepted:true`、`exited:true`、等待 ≤10s、server 退出码 0、`.runtime.json` 被删、`app.db-wal` 不存在或 0 字节。
18. 夹具返回 403 `INVALID_SHUTDOWN_TOKEN`（错误 token）→ 输出 `accepted:false`、`exited:false`，**不**把「health 仍 200」当作已停；夹具仍活着、未被强杀。
19. **`--diagnose job-selftest`**：解析输出的 `childPid`；PodChat.exe 进程退出后 3s 内该 `childPid` 不再是活进程（`KILL_ON_JOB_CLOSE` 生效，壳退出 → node 被带走）。

**D. 打包与静态守卫（5）**
20. `pack-portable.mjs --desktop --no-build --keep` 产出 stage：含 `PodChat.exe`、`node.exe`、`dist/server.js`、`dist/web/index.html`、`launcher.mjs`；**不含** `data/`、`.runtime.json`、`portable.json`、`*.db*`、`*.key`、`*.log`；`PORTABLE-MANIFEST.json` 含 `shell:{file:'PodChat.exe',version:'0.1.0',sha256}` 且 sha256 **等于**实际文件哈希、`app` 版本等于 `APP_VERSION`。
21. zip `backups/podchat-desktop-v<APP_VERSION>-win-x64.zip` 存在、文件名 ASCII、可被 `ZipFile.OpenRead` 列出，且顶层含 `PodChat.exe`、`node.exe`、`launcher.mjs`、`dist/server.js`、`PORTABLE-MANIFEST.json`。
22. `tauri.conf.json` 静态检查：`productName==='PodChat'`、`identifier` 非空、`bundle.active===false`、无 updater 插件；`main.rs`/窗口构建源码去注释后含 `WebviewUrl::External`、`.data_directory(`、`.disable_drag_drop_handler(`、`.devtools(false)`、`show_menu_on_left_click(false)`（弱静态，仅守配置面；行为由 §5.2 Rust 单测 + 手测覆盖）。
23. 能力/安全静态检查：`capabilities` 仅 `core:default`、无 `remote` 域块、无 `dangerousRemoteDomainIpcAccess`、`withGlobalTauri` 未启用；壳源码去注释后不含 `taskkill`、`--stop` 调用、`std::process::exit`、把 `shutdownToken` 写入日志/URL/页面的调用；shutdown 请求代码不设 `Origin`/`Content-Type`。
24. 既有行为回归：`launcher.mjs --check` 在可写隔离根退出 0（只体检可写性，行为不变）；`--print-config` 运行前后不创建 `dataDir`、不写文件；`accept-portable` 33/33、`accept-portable-shutdown` 34/34、`accept-instance-id` 18/18 由全量回归覆盖。

### 5.2 Rust 单测（`cargo test`，不占 Node 账本，但为合入门禁；≥13 条）

`contract.rs`/`instance.rs`/`shutdown.rs`/`job.rs` 的纯逻辑与状态机单测（mock/本地 TCP 夹具）：
1. `--print-config` JSON 正常/错误/坏行解析；
2. 五态判定表：none / stale(dead) / stale(非 node) / external / conflict(pid 不符) / conflict(instanceId 缺) / unconfirmed；
3. 进程身份预筛：创建时间 `> startedAt+5s` → 不通过；失败/无权限 → `unconfirmed`；
4. health 身份严格校验：pid/port/instanceId（缺一即拒）；`ok!==true`/非 JSON 处理；
5. shutdown 请求头构造：带 token、无 Origin、`Host: 127.0.0.1:<port>`、`Content-Length: 0`；
6. shutdown 决策：202→等 child；403/超时→最多重试 2 次后进强杀；10s 等待常量 > 服务端 8000ms；
7. 导航判定：同源（含动态端口）允许；外部 http/https → OpenExternal；`file:`/`javascript:` 拒绝；端口变化后旧端口被拒、新端口允许；
8. 状态机：`ReadyOwned` child 意外退出 → `Failed(SERVER_EXITED)`；`Failed` 重试 → `Starting`；`Exiting` 幂等；`ReadyExternal` 退出路径不产生 shutdown/不产生强杀；
9. `--diagnose` JSON 形状：`state` 输出不含二次校验的 token；`shutdown` 缺 `--expect-pid` 拒绝；
10. `job-selftest` 辅助函数：Job 句柄 drop 后 child 被终止（进程内集成测试，可在 Windows 上跑）；
11. 配置来源优先级（env/portable/default；空白、相对、绝对、坏 JSON）纯函数；
12. `exitPolicy` 三值决策（owned_graceful / external_none / refuse）与日志文案映射。
13. 退出守卫：非 `Exiting` 的 `RunEvent::ExitRequested` 决策=prevent；`Exiting` 决策=allow；重试销毁旧主窗的状态路径不会进入 `Exiting`（守卫决策纯函数 + 状态机模拟）。

### 5.3 既有套件回归

- 全量并发回归 `accept-parallel`：**169 套 / 5261 项**（新套 24 项 + 原有 5237 项）；`accept-count` 0 漂；`typecheck` 0 错；`build` 通过；`check-promises` 无新增。
- 直接相关专项：`accept-portable` 33/33、`accept-portable-shutdown` 34/34、`accept-instance-id` 18/18；`npm run shell:build` 成功；`cargo test` 全绿。

### 5.4 文档面（实现批的收尾，必须在同一版完成）

- 新增 `docs/changelogs/CHANGELOG-<ver>.md` / `handoff/HANDOFF-<date>-<ver>.md`（届时版本号由排期定）；更新 `HANDOFF.md §0`、`docs/INDEX.md`、`docs/reference/SUITES.md`（`accept-count --write`）、`docs/reference/FILES.md`（apps/desktop 新增）、`docs/design/README.md` 索引、`README.md`、`scripts/portable/README-便携版.txt`（`--desktop` 文案）、`docs/reference/CONFIG.md` 若 CLI 新增 env 则同步（本设计**不加 env**，CLI 旗标不进 env 表）。
- 本设计稿状态从「评审中」→ 定稿；变更记录逐轮记。

### 5.5 PoC 手测清单（实现完成后、发版前逐条勾；不进自动账本）

1. 双击 `PodChat.exe`：托盘出现「启动中」→ 服务就绪后主窗出现并进入 PodChat 界面；全程无黑框控制台窗。
2. 关闭主窗 → 托盘仍在、server 仍 200；托盘/再次双击 exe → 窗口唤回并聚焦；**不新起 node**（pid 不变）。**启动期间（服务未就绪时）快速双击**：仍只有一个壳、一个 node；第二个启动被单实例拦截（验证 §3.2 启动顺序）。
3. 托盘「退出 PodChat」→ server 优雅退出（WAL 归零、runtime 删除、无残留 node）；随后 `start.cmd` 仍能起（无壳兜底）。
4. 外部实例：`start.cmd` 起好 → 双击 `PodChat.exe` 直接显示同一实例界面、托盘「外部运行」→ 退出壳后外部 server 仍 200、runtime 未变。
5. 身份冲突：同 DATA_DIR 双实例/错误 pid 的 runtime → 壳原生弹框报错、不启第三个、不杀现有。
6. 未装 WebView2 Runtime 的机器上启动：看到 Tauri 自带错误对话框（官方 issue #13817；本机未复现），README 写明依赖与获取方式。
7. 把文件（图片/文档）拖进聊天输入区能上传/入列（`disable_drag_drop_handler` 生效）。
8. 点击 Markdown 外链 → 系统默认浏览器打开，主窗不跳走；`http`/`https` 外链同样。
9. 下载：消息文件卡、预览「下载」、共享区下载都能落盘成功（普通 `<a download>` 与 `target=_blank download` 两条都要测）。
10. 页面内：WebSocket 正常、图片/视频预览正常、文件预览右栏正常、F5/Ctrl+R 行为符合预期、无开发者工具。
11. 解压到含中文/空格路径、整目录搬家后双击仍能起且数据还在（数据跟包走）。
12. 首次启动空库：页面内「首次设密」流程与浏览器一致（壳不改页面逻辑）。
13. `PodChat.exe --diagnose`（config/state）在有外部实例/无实例/启动失败三种现场的输出与托盘中一致，且输出里搜不到 token。
14. 退出后任务管理器无孤儿 `node.exe`；任务管理器强杀 `PodChat.exe` 后 node 随之消失（Job Object 生效）；Windows 注销/关机后没有二次写入的 runtime。
15. ReadyOwned 下 kill 掉 node（模拟崩溃）→ 弹框「服务意外退出」、托盘「重新启动服务」可点 → 重试成功、旧主窗被替换，**且销毁旧窗到新窗建好之间壳不退出**（ExitRequested 守卫生效）；外部实例中途消失 → 页面报错、托盘仍外部运行（不自动接管）；退出后重开恢复。

### 5.6 这版没验过什么（开工前坦白，PoC 要逐条核）

- **以下 Tauri v2 / WebView2 行为文档/源码已核（见 `tmp/NOTES-20261230-tauri2-research.md`），但本机未实跑**：`WebviewUrl::External` 直接建窗加载 `http://127.0.0.1:<port>`（无 splash/navigate）；`on_navigation`/`on_new_window`/`on_download` 的实际拦截效果；`target=_blank download` 是触发下载还是新窗请求；`WebviewWindowBuilder::data_directory` 指到 `<dataDir>/.webview2` 后 WebView2 是否正常（以及 localStorage/cookie 是否按预期落盘）；`disable_drag_drop_handler()` 后网页拖拽上传是否恢复；`devtools(false)` 有效；托盘 `show_menu_on_left_click(false)` + 左键唤窗 + 隐藏后恢复；**单实例插件 setup 锁**与「§3.2 慢活放在 setup 之后」的时序（快速双击 PoC 手测第 2 条）；`MessageBoxW` 在无主窗时的模态行为。
- **Job Object**：`AssignProcessToJobObject` 在 `Command::spawn` 之后立即调用、配合 `SILENT_BREAKAWAY_OK` 的实际行为（手测第 14 条 + `--diagnose job-selftest` 自动项 #19）；Windows 注销/关机时的 Job 关闭时序。
- **`--print-config` 与现有 launcher 兼容**：`--print-config` 不改旧入口行为（`accept-portable`/`shutdown` 回归）；新增 CLI 旗标不影响 `accept-config-doc`（它扫 `process.env`，预计不涉及）。
- **WebView2 Runtime 缺失**时的 Tauri 提示形态/文案（官方 issue #13817 记录，未在干净 Win10 复现）；无签名 exe 的 SmartScreen 实际拦截面。
- **WebView 的页面能力**：PDF/文件预览（依赖 `<iframe>`/blob）、剪贴板复制、滚轮、右键（PodChat 自己的右键菜单 vs WebView2 默认菜单）在 WebView2 里是否与 Chrome 一致；`http://127.0.0.1` 是否被 WebView2 当 secure context（影响 `navigator.clipboard`）。
- **zip 解压后的壳实机起停**：现有 `accept-portable` 不解 zip；本版手测第 11 条覆盖，自动套件只到 zip 条目/manifest。
- **退出守卫时序**：`RunEvent::ExitRequested` 在「程序性销毁唯一 webview 窗口」「托盘 `app.exit(0)`」「Windows 注销/关机」三种路径下的触发与 `prevent_exit()` 行为（按 Tauri 语义采信，PoC 手测第 15 条 + Rust 单测 #13）。
- **本机 PoC 构建链**：Rust 1.94.0 已有、VS 2022 目录在，但 MSVC linker 是否能被 cargo 找到未跑 `cargo build` 验证；`tauri` 2 首次 `cargo fetch` 需网络（构建期，非运行期）。

---

## 6. 已收敛的拍板项（首轮 3/3 或 2:1 落稿，待六月随定稿确认）

1. **配置解析走 `launcher --print-config`**（3/3 同意默认）：单源，壳只读 JSON；坏 `portable.json` 严格报错；调用加 `CREATE_NO_WINDOW`。
2. **已有实例判定收紧**（3/3 同意默认）：五态 + pid 进程身份预筛 + instanceId 严格 + TOCTOU 复查；`conflict`/`unconfirmed` 拒绝启动、不杀、不删。
3. **端口口径**（3/3 同意默认）：任何占用都顺延，壳不为此报错；设计文本已按实测修正方向纪要口径。
4. **前端极小预算**（3/3 同意默认）：优先不改前端；若 PoC 证明 `PreviewBody.tsx:183`/`SharedTab.tsx:367` 的 `target="_blank" download` 在 WebView2 不触发下载，则**只去掉这两处 `target="_blank"`**（保留 `download`）。
5. **砍 splash 与内置错误页**（首轮 2:1：猫猫/小嘎主张砍，小克主张保留 splash；采 2/3 多数）：就绪后直建 `WebviewUrl::External` 窗口，预检/启动失败用原生 `MessageBoxW`，托盘从启动起显示「启动中」。请六月确认这个体感取舍（冷启动 1~3 秒内只有托盘图标，无启动窗）。
6. **单实例范围=全局**（3/3 同意默认）：同用户同 identifier 只一个壳，不按 DATA_DIR 分；要并行用无壳方式。§1 非目标已改措辞。
7. **`--diagnose shutdown` 加 `--expect-pid/--expect-instance` 门禁**（3/3 同意）：缺/不符不发请求；仅排障/验收用，GUI 不走它。
8. **WebView2 缺失不做自检/引导**（3/3 同意后置）：依赖 Tauri 自带错误对话框 + README；自检/中文引导/下载后置。
9. **重试范围（小克/小嘎默认；猫猫提外部恢复）**：`重新启动服务` 仅 `Failed` 可点；`ReadyOwned` 要重启请退出再开；`ReadyExternal` 中途断开不自动接管（退出重开恢复）。已按此落稿；若六月要 ReadyOwned 热重启再加。
10. **退出期间双击被吞**为接受边界（≤10s 窗口）；不做交接握手工夫。
11. **销毁始终只有一窗的旧主窗不能退壳**（第二轮 3/3 阻塞后补，v3）：`RunEvent::ExitRequested` 非 `Exiting` 一律 `prevent_exit()`；托盘「退出」置 `Exiting` 后 `app.exit(0)` 放行；Rust 单测 #13 + 手测第 15 条守门。

---

## 7. 变更记录

- **实现（2026-12-30，by 知理）**：开工后由两个实现子代理并行落地（Batch 1 Node 契约+验收、Batch 2 Rust 壳），根复核后收尾。新增 `apps/desktop/src-tauri/**`（tauri 2.13.1 / single-instance 2.5.5 / opener 2.7.3 / ureq 2.12.1 / windows-sys 0.61.2；`cargo-platform` 固定 0.3.3 兼容本机 rustc 1.94.0；不含 shell/updater 插件；图标 5 个）与 `apps/desktop/ui/index.html` 占位；`scripts/portable/launcher.mjs` 加只读严格 `--print-config`；`scripts/pack-portable.mjs` 加 `--desktop`（stage + PodChat.exe + manifest.shell{file,version:0.1.0,sha256} + `backups/podchat-desktop-v<ver>-win-x64.zip`；`README-便携版.txt` 桌面/非桌面双模板）；`package.json` 加 `shell:build`；新增 `scripts/accept-desktop-shell.mjs` **24 项**并登记进 `scripts/lib/suites.mjs`（串行车道 3→4 套，同步 `accept-runner-selftest` 37 项；`CONFIG.md` 重新生成 10/10）。验证：`cargo test` **27 passed**；`accept-desktop-shell` **24/24**；全量 `accept-parallel` **169/169 套、5261/5261 项**（518.7s，账本已 `accept-count --write`）；`check-promises` 无新增违规。GUI 冒烟：从桌面 zip 解压启动 `PodChat.exe`，窗口标题 `PodChat`、首次设密引导渲染正常（临时端口 2334、health 200）；强杀壳后 Job 带走 node（无残留）；二次启动只留一个壳进程、node 不新增。**未手测**：托盘菜单/关窗隐藏唤回/优雅退出全链路、WebView2 导航/新窗/下载/拖放、无 WebView2 机器、注销/关机等（清单见 `KNOWN-ISSUES.md` 〇节）。未改 `APP_VERSION`（仍 v1.22.2）、未打包发 GitHub Release。
- **v3**（2026-12-30，by 知理）：第二轮对账 3/3 均答「全改对」，共同阻塞 1 条——§3.5 重试「先销毁旧主窗再新建」未处理 `RunEvent::ExitRequested`，销毁唯一窗口会触发 Tauri 退进程。v3 补：§0.1 #4、§0.2 #6、§3.5 新增「退出守卫」段（非 `Exiting` 一律 `api.prevent_exit()`；`Exiting` 放行 `app.exit(0)`；重试销毁旧窗不再退壳；禁 `std::process::exit`），§5.2 增第 13 条守卫单测（≥12 → ≥13 条）、§5.5 第 15 条补「销毁旧窗到新窗建好之间壳不退出」、§5.6 补守卫时序未验项、§6 增第 11 条拍板项。其余 24 项验收、169 套/5261 项等数字不变。
- **实现修补（2026-12-30 19:55，by 知理）**：实机双击根目录 `PodChat.exe` 发现 release exe 是控制台子系统（弹标题为 exe 路径的黑窗，GUI 窗被挡在后面）。根因：`main.rs` 没写 Tauri 模板默认带的 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`。修：`apps/desktop/src-tauri/src/main.rs` 顶部加该属性 → 重编后 PE Subsystem=2（GUI，实测）；`accept-desktop-shell` D22 增「PE Subsystem==2」断言（仍 24 项）；重编 release → `apps/desktop/src-tauri/target/release/PodChat.exe`；重打包桌面绿色 zip（stage/zip 内 exe 同步新版）；根目录 `D:\PodChat\PodChat.exe` 同步替换（未入库、已 ignore）。重跑 `accept-desktop-shell` 24/24。
- **v2**（2026-12-30，by 知理）：收首轮评审（小克 / 猫猫 / 小嘎，群 `01MB2YP6RAW3WE8Z5P0WFMMXPT`），采纳表见 [REVIEW-20261230-windows-client-design.md](../../reviews/20261230/REVIEW-20261230-windows-client-design.md)。改动：§0.1/§0.2 #2 #4 #6 #8 #10、§1（单实例全局口径 + 不做 splash/错误页/WebView2 自检）、§2.3 #15（pid 复用）、§2.4（Rust 版本口径）、§3.1（启动顺序/无 splash 图示）、§3.2（慢活挪到 single-instance 锁后；`--print-config` 调用加 CREATE_NO_WINDOW；预检补 `launcher.mjs` + UNC；失败原生 `MessageBoxW`）、§3.3（进程身份预筛；external 严格要求 instanceId；诊断不删文件）、§3.4（stdout/stderr 分开；TOCTOU 复查；Job 理由）、§3.5（无 splash/错误页/navigate；失败弹框；托盘从启动起 + 动态端口导航；仅 Failed 重试；外部断开限制）、§3.6（`app.exit(0)`）、§3.8（ui 占位；apps/desktop 结构）、§3.9（`--diagnose` 加 `--expect-pid`/`--expect-instance`/`exitPolicy`/`job-selftest`）、§5.1（20 → 24 项，补门禁/pid 复用/job-selftest/zip sha256/静态守卫）、§5.2（≥12 条）、§5.3（169 套/5261 项）、§5.5（15 条手测）、§5.6（未验清单按新方案更新）、§6（8 个开放问题收敛为 10 条拍板项）。**不收**：首轮小克「同意 splash，优先 navigate」一条（2:1 多数采砍 splash）；其余阻塞项全部并入。
- **v1**（2026-12-30，by 知理）：首版草案。基于方向讨论纪要（2026-12-30，2 轮三方一致）+ 六月拍板（按推荐 / zip / 仅不依赖浏览器打开）+ 现状探查（`tmp/NOTES-20261230-windows-client-survey.md`）。已按实测纠正方向纪要两处口径：① 端口不是「仅非 PodChat 占用报错」，server 对任何占用顺延；② `portable.json` 只有 launcher 读，server 只认 `DATA_DIR`（因此设计加 `launcher --print-config` 作为唯一解析源）。新增 Tauri v2 事实核对：`dragDropEnabled` 默认 true、Windows 需关；`on_navigation`/`on_new_window`/`on_download` 存在于 `WebviewWindowBuilder`；未注册 `on_new_window` 会吞 `target=_blank`；单实例插件要求 Rust ≥1.90；WebView2 安装模式见 §7 参考。

### 参考（外部技术依据）

- Tauri v2 配置参考（`dragDropEnabled` 默认 true，Windows HTML5 拖放需禁用）：<https://v2.tauri.app/reference/config/>
- Tauri v2 Windows 安装器 / WebView2 安装模式：<https://v2.tauri.app/distribute/windows-installer/>
- Tauri v2 系统托盘：<https://v2.tauri.app/learn/system-tray/>
- Tauri v2 单实例插件：<https://v2.tauri.app/plugin/single-instance/>
- Tauri v2 opener 插件：<https://v2.tauri.app/plugin/opener/>
- Tauri v2 能力与远程 API 访问：<https://v2.tauri.app/security/capabilities/>
- `tauri::WebviewWindowBuilder`（`data_directory`、`on_download`、`devtools` 等）：<https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html>
- Tauri issue #13817（缺 WebView2 Runtime 的错误对话框）：<https://github.com/tauri-apps/tauri/issues/13817>
- 现状证据：`tmp/NOTES-20261230-windows-client-survey.md`（本次只读探查）、`tmp/NOTES-20261230-tauri2-research.md`（Tauri v2 调研：官方文档/源码，含 crates 版本基准 `tauri 2.13.1`）
