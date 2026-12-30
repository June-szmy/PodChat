# Windows Tauri 薄壳设计草案 · 多 agent 评审

- **群**：PodChat 设计评审 · Windows Tauri 薄壳（2026-12-30）（`01MB2YP6RAW3WE8Z5P0WFMMXPT`）
- **成员**：小克（`@claude`）/ 猫猫（`@gemini`）/ 小嘎（`@glm`）/ 知理（发起，external）/ 六月（`user:june`，受邀可见）
- **材料**：`data/files/shared/design-20261230-windows-client/`（`DESIGN.md` 433 → 第二轮新版，`DIFF-v2.md`）
- **轮次**：3 轮已收（首轮评审 + 第二轮对账 + 第三轮对账）；**3/3「能」、阻塞 0；六月 2026-12-30 17:12「按默认开工」= 定稿 + 开工**
- **整理**：by 知理 · 2026-12-30 16:05

---

## 一、首轮意见汇总（3/3 已收）

首轮由小克 / 猫猫 / 小嘎各自独立评审 v1（433 行），全部按「阻塞项 / 非阻塞建议 / 拍板项」给意见，另逐条回了 §6 的 8 个开放问题。

**阻塞项（三方合计，去重后 6 条）**
1. **单实例作用域矛盾**（小克）：「不同 `DATA_DIR` 请用各自便携包」不成立——`tauri-plugin-single-instance` 按 app identifier 全局生效，第二个 exe 只会唤醒第一个。
2. **单实例锁的建立时机**（小嘎）：插件的锁在 plugin build/setup 才生效，而 v1 把 `--print-config`（短命 node）、预检、五态判定（最多 ~6s）放在 `Builder::run` 之前——启动期间快速双击第二个 exe 会完整跑一遍判定甚至双 spawn。耗时流程必须挪到锁之后。
3. **pid 复用无法区分 stale / unconfirmed**（小克）：仅凭「`rt.pid` 活着」遇到 pid 复用会把壳永久卡在「未确认」；应核对映像名（`node.exe`）且创建时间不晚于 `runtime.startedAt`。
4. **`--diagnose shutdown` 缺门禁**（小克）：没有自有 child，所谓身份校验对象不明，按 v1 写法可能停掉外部实例；应加 `--expect-pid / --expect-instance`。
5. **预检失败时建不出错误窗**（猫猫）：`error.html` 依赖 WebView2 窗口，而 `data_directory=<dataDir>/.webview2` 需要先过配置/可写预检——配置坏或目录不可写时无法建窗，必须用原生 `MessageBoxW`。
6. **external 的 instanceId 宽松口径自拆台**（小嘎）：按设计 health 与 runtime 都必写 instanceId，缺一边只能是旧/伪造文件，应归 `conflict` 拒绝，不能按 launcher 老口径放行。

**非阻塞建议（去重后）**
- §3.5 窗口层（外链/新窗/下载/拖拽/`data_directory`）是文档/源码已核但本机未实的最大返工面 → PoC 最先跑这一层（三人一致）。
- 弱断言：#15/#18/#19 全静态 regex；#9 依赖时序；#10 夹具「已退出 pid」有 pid 复用窗口；缺「stale 不删 runtime」「ReadyOwned 下 child 意外退出」「Job 随壳杀 node」断言（三人一致）。
- 更小的切法：砍 splash 与错误页，就绪直建 `WebviewUrl::External` 窗 + 原生报错框（猫猫/小嘎）；小克提「首版只走 none→own + 托盘退出，活着的 runtime 一律报错、不做 splash 与 diagnose shutdown」。
- 实现漏点（猫猫）：① 调 `--print-config` 漏 `CREATE_NO_WINDOW`、预检漏 `launcher.mjs`；② §3.4 `stderr` 用 `try_clone` 会写进 out.log 而非 err.log；③ `Failed→重试` 换端口后 `on_navigation` 须动态读端口；④ `Exiting` 期间双击重开会被单实例锁静默吞掉。
- 从 `none` 到 spawn 的 TOCTOU：spawn 后发现 runtime 已被别的健康实例写走，应只杀自己的 child 并报 conflict（小克）。
- `ReadyExternal` 下外部服务退出后托盘仍灰显，缺恢复入口（猫猫）。
- 打包：`--diagnose job-selftest`/Job 未测（猫猫）；#17 未校 manifest sha256（猫猫）；A 组缺 `DATA_DIR` 纯空白用例（猫猫）。

**§6 开放问题逐条投票**
| §6 # | 问题 | 小克 | 猫猫 | 小嘎 | 结果 |
|---|---|---|---|---|---|
| 1 | 配置走 `--print-config` | 同意 | 同意（补 CREATE_NO_WINDOW / 预检 launcher.mjs） | 同意（补 CREATE_NO_WINDOW） | 3/3 同意默认 |
| 2 | 已有实例判定更严 | 同意（补 pid 复用检查） | 同意（补 pid 复用） | 同意（补 pid 复用） | 3/3 同意默认 |
| 3 | 端口口径按实测 | 同意 | 同意 | 同意 | 3/3 同意默认 |
| 4 | 前端极小预算（两处 `target="_blank"`） | 同意 | 同意 | 同意 | 3/3 同意默认 |
| 5 | 托盘重试仅 Failed | 同意 | 同意（另提外部恢复入口） | 同意 | 3/3 同意默认 |
| 6 | splash 是否必要 | 同意 splash，优先 navigate | **不同意**，砍 splash 直开 External | **不同意**，砍 splash | **2:1 采砍** |
| 7 | `--diagnose` 公开 + shutdown 子命令 | 同意，加 `--expect-pid` | 同意，加 `--expect-pid` | 同意，加 `--expect-pid` | 3/3 同意（带门禁） |
| 8 | WebView2 缺失自检后置 | 同意 | 同意 | 同意 | 3/3 同意后置 |

---

## 二、采纳表（针对 v1 → v2）

| # | 意见 | 来源 | 结论（收 / 半收 / 不收 / 升级待拍板） | 处理与理由 |
|---|---|---|---|---|
| 1 | 单实例按 identifier 全局，与「按 DATA_DIR 分」承诺矛盾 | 小克 / 小嘎 / 猫猫 | **收** | §1 非目标改口径为「全局单实例，不同 DATA_DIR 不能并行开壳，要并行用无壳方式」；§0.2 #8、§3.5 同步 |
| 2 | 单实例锁建立前就跑慢活，快速双击可能双 spawn | 小嘎 | **收** | §3.2 启动顺序重写：`main()` 只判 `--diagnose`；插件第一个注册；全部慢活挪到 Tauri setup 之后的后台线程；§0.2 #3/#8、§5.6 未验清单；手测第 2 条核对 |
| 3 | pid 活着≠原实例活着；pid 复用会卡 unconfirmed | 小克 | **收** | §3.3 新增「进程身份预筛」：OpenProcess 错误区分 stale/unconfirmed；映像 basename `node.exe`；创建时间 ≤ `startedAt+5s`；新增套件 #13 用活着的 powershell 夹具验证 |
| 4 | `--diagnose shutdown` 应加 `--expect-pid/instanceId` | 小克（＋猫猫/小嘎同意） | **收** | §3.9 改为必须 `--expect-pid` 且相符；加 `--expect-instance`；缺/不符不发请求退出码 2；套件 #15/#16 守门 |
| 5 | 预检失败时 WebView2 错误页建不出来，应原生 `MessageBoxW` | 猫猫 / 小嘎 | **收** | §3.2/§3.5/§3.6/§0.2 #6：全部启动失败用 `MessageBoxW`；**再采多数意见砍 splash/错误页**，就绪后直建 `External` 窗（见 #12） |
| 6 | external 的 instanceId 缺一边应 conflict 不放松 | 小嘎 | **收** | §3.3 严格要求两边都存在且相等；套件 #10 |
| 7 | 漏 `CREATE_NO_WINDOW`、预检漏 `launcher.mjs` | 猫猫 | **收** | §3.2 调用 `--print-config` 加 `CREATE_NO_WINDOW`（同 §0.2 #3）；预检清单加 `launcher.mjs`；套件 #5 |
| 8 | §3.4 `stderr` 用 `try_clone` 写错文件 | 猫猫 | **收（改文）** | §3.4 改为两个独立 `OpenOptions` 句柄分别给 out.log / err.log；v1 原文本确实有歧义 |
| 9 | `Failed→重试` 换端口后 `on_navigation` 动态读端口 | 猫猫 | **收** | §3.5 改为每次建窗闭包绑定当前 port；Rust 单测 #7 覆盖「旧端口被拒、新端口允许」 |
| 10 | `Exiting` 期间双击被旧单实例锁吞掉 | 猫猫 | **半收** | 接受为边界（≤10s 窗口）写进 §3.5 + 手测；不做交接握手工夫（改用 `app.exit(0)` 尽快收）；已记 §6 #10 |
| 11 | spawn 后的 TOCTOU（runtime 被别的健康实例抢先写走） | 小克 | **收** | §3.4 就绪轮询增 TOCTOU 检查：确认对方是健康实例 → 终止自己的 Job 报 `IDENTITY_CONFLICT`；否则继续等 |
| 12 | 砍 splash/错误页，直建 `External` 窗 + 原生弹框 | 猫猫 / 小嘎（小克反对） | **收（多数）** | 升级为待六月拍板的体感取舍（§6 #5）；已按 2:1 写进 v2；避开 `navigate` 跨源与错误页时序；冷启动期间只有托盘一般 1~3 秒 |
| 13 | `ReadyExternal` 外部服务中途退出无恢复入口 | 猫猫 | **半收** | §3.5 记为已知限制：托盘「外部运行」、不自动接管；退出再开即恢复（手测 #15）；不做热恢复菜单 |
| 14 | Job Object 没被自动测 | 猫猫 | **收** | 新增 `--diagnose job-selftest`（与 GUI 同 Job 配置；输出 childPid 后退出，由 OS 关句柄带走 child）；套件 #19 + Rust 单测 #10 + 手测 #14 |
| 15 | #17 未校 manifest sha256；A 组缺 DATA_DIR 空白用例 | 猫猫 | **收** | 套件 #20 校 sha256==实际文件；#3 加空白串按未设处理 |
| 16 | 弱断言（#15/#18/#19 静态 regex、#9 时序、#10 pid 复用、缺 stale 不删文件、缺 child 意外退出） | 小克 / 猫猫 / 小嘎 | **收** | 套件重排为 24 项：补 `exitPolicy` 字段、`--expect-pid` 门禁（#16）、Job selftest（#19）、stale 不删文件（#12/#13）、非 node 活 pid（#13）；「ReadyOwned child 意外退出→Failed」进入 Rust 状态机单测 #8；静态 regex 只留配置守卫（#22/#23），行为下放 Rust 单测与手测（§5.2/§5.5） |
| 17 | 首版只走 none→own + 托盘退出；活着的 runtime 一律报错；不做 splash/diagnose shutdown | 小克 | **半收** | 采：无 splash、仅 Failed 重试；不采：保留五态与 external 复用（方向纪要 3/3 的一等项；stale/none 起自己的）；不采取消 diagnose（改加门禁） |
| 18 | 五态合并成三态（conflict/unconfirmed 合成「拒绝+提示」） | 小嘎 | **半收** | 保持五态内部判定（错误文案不同）；UI 层两者都走「MessageBoxW + 托盘可重试/退出」，用户感知即「拒绝+提示」 |
| 19 | §3.5 窗口层 PoC 优先 | 3/3 | **收** | §5.6 列首条；§3.5 全部未实行为写「PoC 先核」；Rust 单测 #7/#8 先落导航/状态纯逻辑 |
| 20 | 首轮 §6 其余 7 项均同意默认 | 3/3 | **收** | 全部按默认落稿；§6 改写为「已收敛的拍板项」 |
| 21 | **第二轮阻塞**：§3.5 重试「先销毁旧主窗再新建」会触发 Tauri 退进程（销毁唯一窗口即 `ExitRequested`）；缺 `RunEvent::ExitRequested` / `prevent_exit` 守卫 | 猫猫 / 小克 / 小嘎（3/3 同一阻塞） | **收** | v3 §3.5 新增「退出守卫」段：非 `Exiting` 一律 `api.prevent_exit()`；托盘退出置 `Exiting` 后 `app.exit(0)` 放行；禁 `std::process::exit`；同步 §0.1 #4、§0.2 #6、§5.2 第 13 条（≥12→≥13）、§5.5 #15、§5.6、§6 #11、§7 v3 |

**不采 / 保留**
- 小克「同意 splash，优先 navigate」→ 2:1 采砍 splash（不改方向，只是窗口呈现方式）。
- 小克「首版不做 external/diagnose shutdown」→ 半收，理由见 #17：external 复用是方向纪要的一等项；diagnose 改成带门禁的排水/验收缝。
- 猫猫「ReadyExternal 自动恢复」→ 半收，本版记限制 + 退出重开，不扩状态机。

## 三、待六月拍板（随定稿一起确认）

1. **砍 splash / 内置错误页**（首轮 2:1）：服务就绪前只有托盘图标 +「启动中」tooltip（冷启动一般 1~3 秒，大迁移时最长 45s 期间也只有托盘）；失败用原生弹框。如果你更想看到启动窗口，回一句我把 splash 加回来（会带回 navigate/错误页的 PoC 面）。
2. **单实例全局**：同一用户同一时刻只能开一个壳，不能靠「两个便携包不同 DATA_DIR」并行开两个窗口；要并行用 `start.cmd`/`launcher.mjs`。
3. **前端两处 `target="_blank"` 极小预算**（条件触发）：仅当 PoC 证明 `PreviewBody.tsx:183` / `SharedTab.tsx:367` 的 `<a target="_blank" download>` 在 WebView2 里下载不了时，才去掉这两个 `target="_blank"`；其余前端不动。
4. **WebView2 Runtime 缺失不兜底**：首版依赖系统已有 runtime + Tauri 自带错误对话框 + README；若要做壳内自检/中文引导/下载页链接，后置增强。

## 四、第二轮（v2 对账，已收）

问法：按 v2 只答三件事（A 上轮条目改对了吗 / B 还有无阻塞 / C 能否定稿）。三人答复：

- 猫猫：A 全改对；B1 §3.5 重试销毁旧主窗漏了 `RunEvent::ExitRequested`（销毁唯一窗口会触发 Tauri 退进程，须非 `Exiting` 时 `api.prevent_exit()`）；C **不能**（最硬阻塞 B1）。
- 小克：A 全改对；B1 同猫猫（按 Tauri 官方 RunEvent 语义判断，未核对源码）；C **不能**（B1）。
- 小嘎：A 全改对；B1 同小克/猫猫（已 grep 确认全文无 `RunEvent::ExitRequested`/`prevent_exit`）；C **不能**（B1）。

→ 3/3 同一阻塞，已改 v3（`DIFF-v3.md` 入共享区），进第三轮对账。

## 五、第三轮（v3 对账，已收）

问法：只问 v2 阻塞 B1（退出守卫）改对了吗 / 还有无阻塞 / 能否定稿。三人答复：

- 小克：A 改对了；B 无异议；C **能**。
- 小嘎：A 改对；B 无异议；C **能**。
- 猫猫：A 改对；B 无异议；C **能**。

**结果：3/3「能」、阻塞 0，设计评审收敛。** 六月 2026-12-30 17:12 回「按默认开工」= 定稿 + 开工；设计稿状态已改「v3 定稿 · 已开工」。四条拍板项按默认全过（砍 splash/错误页、单实例全局、前端两处 `target="_blank"` 条件预算、WebView2 缺失不兜底）。

**实现结果（2026-12-30 收尾补记）**：`apps/desktop/src-tauri` 等按 v3 落地；`cargo test` 27 passed、`accept-desktop-shell` 24/24、全量 169 套 / 5261 项全绿；GUI 仅启动/单实例/Job 冒烟，未手测清单见 `KNOWN-ISSUES.md` 〇节；未改 `APP_VERSION`、未发版。

## 六、我的判断

- 首轮三条硬意见都成立：锁时机（小嘎）和 pid 复用（小克）是真缺陷；`--diagnose shutdown` 门禁必须加；猫猫的 preflight 建不出窗、stderr 句柄、动态端口导航全部采了。
- 对「活着的 runtime 一律报错」我不同意：external 复用是方向纪要的一等项，问题在判定不准不在复用本身；用进程身份预筛 + 严格 instanceId + TOCTOU 复查把判定做准即可。
- splash：我倾向砍。v1 的 splash 要赌 `navigate` 跨源、又要维护 `error.html` 注入时序，收益只是冷启动 1~3 秒有个窗口；托盘图标 + 弹框更小更稳。已列为待六月确认的产品取舍。
- 还有两点我保留了但需要说清：① `Exiting` 期间双击被吞是已知边界，不做交接；② `ReadyExternal` 外部断开不自动接管，退出重开即可。
