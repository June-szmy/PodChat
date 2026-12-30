# Windows 薄壳 · 开工实施契约（`--print-config` / `--diagnose` JSON 口径）

> 伴随 [DESIGN-20261230-windows-client-draft.md](./DESIGN-20261230-windows-client-draft.md) 的**实现层精确口径**（不改设计意图，只把字段名/退出码钉死，让 Node 验收套件与 Rust 壳对齐）。
> by 知理 · 2026-12-30 17:20 · 开工用。

## 1. `launcher.mjs --print-config`（stdout 单行 JSON，无 banner）

成功（退出码 0）：

```json
{"ok":true,"root":"<launcher 所在目录绝对路径>","node":"<root>/node.exe","server":"<root>/dist/server.js","dataDir":"<绝对路径>","runtimeFile":"<dataDir>/.runtime.json","logDir":"<dataDir>/logs","configSource":"env|portable|default"}
```

失败（退出码 2，stdout 仍只有一行 JSON）：

```json
{"ok":false,"error":"PORTABLE_CONFIG_INVALID","message":"<中文原因>"}
```

规则：
- 只读：不预检、不起服务、不开浏览器、不写任何文件、不删 `.runtime.json`；分支放在 `--stop`/`--check`/主流程之前。
- `DATA_DIR` 环境变量存在但 `trim()` 后为空 → 视为未设（继续 portable.json / 默认）。相对 `DATA_DIR` 按 `root` 解析。
- `portable.json` 不存在 → 默认；存在但 JSON 解析失败、顶层非对象、或存在 `dataDir` 字段但不是**非空字符串** → 失败 `PORTABLE_CONFIG_INVALID`；合法对象但**没有** `dataDir` 字段 → 默认（configSource default）。
- `portable.json` 存在且读失败（非 ENOENT，如权限错）→ 失败 `PORTABLE_CONFIG_INVALID`。
- `dataDir` 相对路径按 `root` 解析；路径分隔符按 Windows 原生绝对路径输出。
- 旧入口（无 `--print-config`）行为一律不变（含坏 portable.json 静默回落的既有行为）。

## 2. `PodChat.exe --diagnose [config|state|shutdown|job-selftest] [--root <dir>]`

- 不初始化 Tauri、不开窗、不碰单实例锁/托盘；stdout 单行 JSON；正常诊断退出码 **0**（即使 `decision` 是 refuse/fail_preflight）；CLI 用法错误/门禁拒绝退出码 **2**。
- `--root` 默认 = 当前 exe 所在目录；可相对（按 cwd 解析）可绝对。缺省无 verb = `state`。

### 2.1 通用字段（`config` / `state` 两种 mode）

```json
{
  "mode": "config|state",
  "ok": true,
  "root": "<绝对>",
  "config": {"ok":true,"root":"...","node":"...","server":"...","dataDir":"...","runtimeFile":"...","logDir":"...","configSource":"env|portable|default"},
  "preflight": {"nodeExe":true,"server":true,"launcher":true,"nodeModules":true,"dataDirWritable":true,"notUnc":true},
  "state": "none|stale|external|conflict|unconfirmed",
  "decision": "spawn_own|adopt_external|refuse_conflict|refuse_unconfirmed|fail_preflight",
  "exitPolicy": "owned_graceful|external_none|refuse",
  "runtime": {"port":2333,"pid":1234,"instanceId":"...","version":"1.22.2"},
  "url": "http://127.0.0.1:2333",
  "error": "PACKAGE_INCOMPLETE",
  "message": "中文说明"
}
```

- `ok=true` 表示诊断跑出来了；预检失败时 `ok=false`、`decision="fail_preflight"`、带 `error/message` 与（若已拿到）`config`/`preflight`；config 本身失败时 `config.ok=false` 且带 `error`（`PORTABLE_CONFIG_INVALID` / `CONFIG_HELPER_FAILED`）。
- **`config` mode**：只做配置 + 预检，不探测实例；预检通过 → `decision="spawn_own"`、`exitPolicy="owned_graceful"`、`state=null`；失败 → `decision="fail_preflight"`、`exitPolicy=null`、`state=null`。
- **`state` mode**：在 config+preflight 通过后做五态判定；`state` 为五态之一；`decision` 与 `exitPolicy` 映射：
  - `none` / `stale` → `spawn_own` / `owned_graceful`
  - `external` → `adopt_external` / `external_none`，`url="http://127.0.0.1:<port>"`，带 `runtime`
  - `conflict` → `refuse_conflict` / `refuse`
  - `unconfirmed` → `refuse_unconfirmed` / `refuse`
  - `runtime` 仅在 `.runtime.json` 可解析且（external/conflict）时给 `{port,pid,instanceId,version}`；**任何 output 都不含 `shutdownToken`**。
- 错误码集合：`PACKAGE_INCOMPLETE`、`DATA_DIR_UNWRITABLE`、`DATA_DIR_UNSUPPORTED_UNC`、`PORTABLE_CONFIG_INVALID`、`CONFIG_HELPER_FAILED`、`IDENTITY_CONFLICT`、`UNCONFIRMED_INSTANCE`、`SERVER_EXITED`、`STARTUP_TIMEOUT`、`SHUTDOWN_UNAVAILABLE`。
- `state` 模式**只读**：不创建 dataDir、不写/删 `.runtime.json`（预检的可写探测只写一个 `.write-probe-<pid>` 并删除，不创建 app.db；`config`/`state` 不要写探针残留）。

### 2.2 `shutdown`

调用：`--diagnose shutdown --expect-pid <pid> [--expect-instance <id>] [--root <dir>]`

- 没有 `--expect-pid`（或非正整数）→ **不发请求**，stdout `{"mode":"shutdown","ok":false,"error":"EXPECT_PID_REQUIRED","message":"..."}`，退出码 2。
- 解析出的 runtime 不存在/不可解析，或 `rt.pid !== --expect-pid`，或给了 `--expect-instance` 但与 `rt.instanceId` 不等 → **不发请求**，`{"mode":"shutdown","ok":false,"error":"EXPECT_MISMATCH","message":"..."}`，退出码 2。
- 身份符合 → 按壳式优雅停机发一次 `POST http://127.0.0.1:<rt.port>/api/shutdown`：header 仅 `Host`（自然带）、`X-PodChat-Shutdown-Token: <rt.shutdownToken>`、`Content-Length: 0`；**无 Origin、无 Content-Type、无 X-Forwarded-*/X-Real-IP、不走代理**；请求超时 3s，最多重试 2 次（500ms 间隔）。
  - 收到 202 `{ok:true}` → 轮询 `expect-pid` 是否退出（150ms 间隔，最多 10s）。
  - 未 202/超时 → 不等待、不杀（诊断没有 child 所有权，**不强制终止外部进程**）。
- 输出（退出码 0）：
```json
{"mode":"shutdown","ok":true,"requested":true,"status":202,"accepted":true,"waitMs":1234,"exited":true,"forced":false}
```
`status` 为 null（连接失败/超时）或 HTTP 状态码；`accepted`=是否收到 202；`exited`=是否观察到进程退出；`forced` 永远 `false`（诊断不杀进程）；`waitMs` 为从请求发出到观察结束的毫秒数。
- 不打印 token。

### 2.3 `job-selftest`

调用：`--diagnose job-selftest [--root <dir>]`

- 从配置里拿 `<root>/node.exe`（或直接 `<root>/node.exe`）；建 Job（`KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK`）→ `spawn node.exe -e "setTimeout(()=>{},60000)"`（`CREATE_NO_WINDOW`）→ Assign → stdout `{"mode":"job-selftest","ok":true,"childPid":<pid>}`（退出码 0）→ 进程正常结束（不显式 Terminate），OS 关 Job 句柄时 child 应被带走。
- 失败（缺 node.exe 等）→ `{"mode":"job-selftest","ok":false,"error":"...","message":"..."}` 退出码 2。

## 3. 壳 GUI 行为要点（与设计 §3 一致，实现时不要走样）

- 单实例插件第一个注册；所有慢活在 Tauri setup 之后的后台线程；托盘从 setup 起显示「启动中」。
- 就绪后 `WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))` 建主窗（不 navigate、不 splash、不 error 页）；失败用原生 `MessageBoxW`。
- `RunEvent::ExitRequested`：非 `Exiting` → `api.prevent_exit()`；`Exiting` → 放行（`app.exit(0)`）。**禁止 `std::process::exit`**（诊断 CLI 路径除外：诊断是普通 main 返回）。
- Job 只收 node 本体（`SILENT_BREAKAWAY_OK`；不把壳进程自己放进 Job）。
- token 不进日志/URL/页面/诊断输出。
- `apps/desktop/ui/index.html` 只是 `frontendDist` 占位（batch 1 建），壳从不加载它。

## 4. 验收套件期望的 CLI 约定（batch 1 写套件时按此）

- 套件 `scripts/accept-desktop-shell.mjs` 与 Rust 壳全部按本文件 §1–§3。默认把 `apps/desktop/src-tauri/target/release/PodChat.exe` 当被测 exe；若不存在，套件立即输出 `[NG] PodChat.exe 未构建（先 npm run shell:build）` 并以 `Windows 桌面壳：0/24 通过` 退出 1（不跳过）。
- 套件里 `--diagnose` 调用都带 `--root <临时根>`；临时根用硬链接/复制提供 `node.exe`（`process.execPath`）、复制真实的 `launcher.mjs`（来自 `scripts/portable/launcher.mjs`）；真实 server 用仓库 `dist/server.js` 起在隔离 DATA_DIR + 自由端口（`PODCHAT_TEST=1`、`PORT` 用空闲口）。
- 24 项编号与内容按设计 §5.1；其中 A 组 1–4 直接调 `launcher.mjs --print-config`（不经 exe），5–6 与 B/C 组调 exe，D 组打包/静态。
- 套件登记进 `scripts/lib/suites.mjs`；跑完账本更新等收尾批处理。
