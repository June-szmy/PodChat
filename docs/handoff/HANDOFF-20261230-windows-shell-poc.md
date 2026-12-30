# 交接 · 2026-12-30 · 未发版 Windows 桌面壳 PoC + 桌面 UI 架构方向

> 日期：2026-12-30 · by 知理 · **main = `33716ee`（已推 origin/main）**
> 当前代码基线：**`APP_VERSION` 仍 `v1.22.2` / schema `v16` / `169` 套 `5261` 项全绿**（HEAD 之后没有改版本号；本批是**未发版工作**：未打 tag、未发 GitHub Release、未打包上传）
> 服务：本地常驻 `http://127.0.0.1:2333` 最近实测 `pid=123016`（会随重启变，先打 `/api/health` 取 pid/port/instanceId；`/api/bootstrap` 看 `lock.locked`）。**不重启 DSH 宿主**；本轮没有重启 PodChat 服务。

---

## 1. 这一轮做了什么（按时间线）

1. **客户端方向讨论**（2026-12-30，2 轮群讨论）：3/3 选 Tauri v2 薄壳，MVP=无黑框直接启动 node、托盘常驻、单实例、`/api/shutdown` 优雅退出、兼容 `portable.json`、绿色 zip；通知/铃声回远期池；排序先 v1.23 同步底座、壳 PoC 并行不发版。六月拍板「1.按推荐 2.zip 3....只要不依赖其他浏览器能打开」。纪要：`docs/reviews/20261230/REVIEW-20261230-windows-client-direction.md`。
2. **设计评审 → 定稿 → 开工**：`docs/design/20261230/DESIGN-20261230-windows-client-draft.md` 三轮评审 3/3「能」、阻塞 0；六月 2026-12-30 17:12「按默认开工」，四条拍板项按默认全过（砍 splash/错误页、单实例全局、前端两处 `target="_blank"` 条件预算、WebView2 缺失不兜底）。实施口径：`docs/design/20261230/DESKTOP-CONTRACT.md`；评审：`docs/reviews/20261230/REVIEW-20261230-windows-client-design.md`。
3. **壳实现 + 验收**（两个子代理并行；根复核）：
   - `apps/desktop/src-tauri/**`：Tauri v2 薄壳（Rust）——五态已有实例判定（进程身份预筛防 pid 复用、instanceId 严格要求）、`External` 主窗（无 splash/错误页）、托盘、单实例（先注册、锁建立后才跑慢活）、Job Object 只收 node、`RunEvent::ExitRequested` 退出守卫、`--diagnose config|state|shutdown|job-selftest`、原生 `MessageBoxW`；Rust `cargo test` **27 passed**。
   - `scripts/portable/launcher.mjs` 加只读严格 `--print-config`（坏 `portable.json` → `PORTABLE_CONFIG_INVALID` exit 2；旧入口行为不变）。
   - `scripts/pack-portable.mjs` 加 `--desktop`：stage + `PodChat.exe` + manifest `shell:{file,version:0.1.0,sha256}` + `backups/podchat-desktop-v<APP_VERSION>-win-x64.zip`；README 双模板。
   - `scripts/accept-desktop-shell.mjs` **24 项**并登记进 `scripts/lib/suites.mjs`；`SERIAL_FILES` 3→4 套（新增 desktop-shell：D20/21 会重写共享 `tmp/portable` stage）；同步 `accept-runner-selftest`（仍 37 项）。
   - 全量 `accept-parallel`：**169/169 套、5261/5261 项**（518.7s）；`accept-count --write` 0 漂；`check-promises` 无新增；`typecheck` / `build` 通过。
4. **实机修复黑框**：release exe 原漏了 `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]` → CUI 子系统弹控制台窗（标题是 exe 路径）。补属性重编后 PE Subsystem=2（GUI）；`accept-desktop-shell` D22 增加「PE Subsystem==2」断言；重打包桌面 zip；同步替换 `D:\PodChat\PodChat.exe`。
5. **源码目录加本地双击入口**：`D:\PodChat\PodChat.exe` + `node.exe` + `launcher.mjs`（后两个是壳在源码根运行所需；全部在 `.gitignore`、不入库）。实测 `--diagnose state` 判 `external / adopt_external`；双击直接打开 2333 现有实例窗口（pid/端口不变、不起第二个 node），退出壳后原服务仍 200。
6. **桌面 UI 架构方向讨论**（1 轮，3/3 选 A）：把 QQ 式自绘标题栏 + 左侧竖向图标栏 + 多页面做成「同一份 React 文档里的桌面布局（`?desktop=1`）+ 壳最小窗口控制 IPC」。**目前只是方向，PoC 未开工、代码未动**；纪要与材料见下。

**提交记录（main 已推送）**
- `fa6d565` Windows 桌面壳 PoC（未发版）：Tauri v2 薄壳 + accept-desktop-shell 24 项
- `32805e7` 源码目录自用的桌面入口：.gitignore 忽略根目录 `PodChat.exe`/`node.exe`/`launcher.mjs`
- `3780bf3` 修桌面壳实机黑框：main.rs 补 `windows_subsystem=windows`（PE GUI 子系统=2），D22 增断言并重打包
- `33716ee` 桌面端 UI 架构方向讨论纪要：3/3 选 A，待六月定 PoC

---

## 2. 关键产物与路径

- 壳源码：`apps/desktop/src-tauri/`（`src/{main,contract,instance,shutdown,job,state,diagnose,gui}.rs`、`Cargo.toml`/`Cargo.lock`、`tauri.conf.json`、`capabilities/default.json`、`icons/`）；`apps/desktop/ui/index.html` 占位（从不加载）。
- 验收：`scripts/accept-desktop-shell.mjs`（A 配置 6 / B 实例 8 / C 停机+Job 5 / D 打包+静态 5）；`scripts/lib/suites.mjs`；`scripts/accept-runner-selftest.mjs`。
- 设计/评审/契约：
  - `docs/design/20261230/DESIGN-20261230-windows-client-draft.md`（v3 定稿 · 已实现（未发版））
  - `docs/design/20261230/DESKTOP-CONTRACT.md`
  - `docs/reviews/20261230/REVIEW-20261230-windows-client-direction.md`
  - `docs/reviews/20261230/REVIEW-20261230-windows-client-design.md`
  - `docs/reviews/20261230/REVIEW-20261230-desktop-ui-architecture.md`（**待看：下一轮方向**）
  - 材料：`data/files/shared/desktop-ui-architecture-20261230/BRIEF.md`（UI 方向讨论 BRIEF）
- 边界/未手测：`docs/KNOWN-ISSUES.md` 〇节「未发版 Windows 桌面壳 PoC（2026-12-30）的边界与未手测」。
- 产物（本机、不入库）：`backups/podchat-desktop-v1.22.2-win-x64.zip`（约 83MB；新 exe 已是 GUI 子系统）；`backups/podchat-portable-v1.22.2-win-x64.zip` 仍是旧的无壳便携包。
- 本地根目录入口（gitignored，不在 git）：`D:\PodChat\PodChat.exe`（~10.07MB，壳 0.1.0）、`D:\PodChat\node.exe`（~100MB，来自 `C:\Program Files\nodejs\node.exe` v26.13.0）、`D:\PodChat\launcher.mjs`（`scripts/portable/launcher.mjs` 的拷贝，**源文件改动后要重新拷**）。

---

## 3. 怎么跑 / 怎么验（下一会话照做）

```powershell
Set-Location D:\PodChat
Invoke-RestMethod http://127.0.0.1:2333/api/health          # version / pid / port / instanceId / schema
(Invoke-RestMethod http://127.0.0.1:2333/api/bootstrap).lock.locked
node scripts/accept-count.mjs                                # 应 169 套 / 5261 项，0 漂
node scripts/accept-desktop-shell.mjs                        # 应 24/24，约 57s；缺 exe 会 0/24 红
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml # 应 27 passed
node --check scripts/portable/launcher.mjs
```

- 构建壳：`npm run shell:build`（= `cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml`），产物 `apps/desktop/src-tauri/target/release/PodChat.exe`。
- 重新打包桌面 zip：`node scripts/pack-portable.mjs --desktop --no-build`（默认会先 cargo build；`--no-build` 用已构建 exe；`--keep` 只组 stage 不 zip）。
- 更新根目录入口（文件被运行中的 PodChat.exe 占用时会失败，先关它；关它不影响 external 模式的 2333 服务）：
  `Copy-Item apps\desktop\src-tauri\target\release\PodChat.exe D:\PodChat\PodChat.exe -Force`；
  若改了 launcher：`Copy-Item scripts\portable\launcher.mjs D:\PodChat\launcher.mjs -Force`；node.exe 缺失时再从 `C:\Program Files\nodejs\node.exe` 拷。
- 诊断口（不开 GUI）：`.\PodChat.exe --diagnose config|state [--root <dir>]`；`--diagnose shutdown --expect-pid <pid> [--expect-instance <id>]`；`--diagnose job-selftest`。

---

## 4. 实机验证到哪、没验到哪

**已实测（2026-12-30）**
- 自动：`cargo test` 27；`accept-desktop-shell` 24/24；全量 169/169、5261/5261（518.7s）；`accept-count` 0 漂；`check-promises` 无新增；`typecheck`/`build` 通过。
- GUI 冒烟：桌面 zip 解压双击 `PodChat.exe` → 窗口标题 `PodChat`、首次设密引导正常渲染（首次系统里没有 data，自起服务到 2334，`/api/health` 200）；任务管理器强杀壳后 Job 带走自起的 node，无残留；二次启动只留一个壳进程、node 不新增。
- 根目录 exe：`--diagnose state` → `external/adopt_external`；双击打开 2333 现有实例窗口（`PodChat`），不新起 node、不动 runtime；关壳后 2333 仍 200（pid 123016）。黑框已修（PE subsystem=2；旧黑窗进程 124968 已关掉并替换文件）。
- 自动套件还覆盖：真实 server 的 external 识别、`/api/shutdown` 请求头/202/等待/WAL、`job-selftest` 真杀 child、桌面 zip 内容/manifest sha256、能力/安全静态守卫。

**未手测（发版前必须逐条勾，详见 `KNOWN-ISSUES.md` 〇节与设计稿 §5.5 的 15 条）**
- 托盘左键/右键菜单/「重新启动服务」/「退出 PodChat」的实机点击全链路；关窗隐藏后再唤回（做过一次不完整尝试，不能算过）；启动期快速双击；`MessageBoxW` 弹框。
- WebView2 的导航/新窗/下载/拖放；`data_directory` 落盘持久化；无 WebView2 Runtime 机器的提示；Windows 注销/关机；托盘「退出」的优雅停机（自动套件用 `--diagnose shutdown` 覆盖了请求/等待逻辑，不是托盘动作）。
- `pack-portable --desktop` 不带 `--no-build` 的自动 cargo build 路径未单独跑（根是分开 `cargo build` 再 `pack --no-build`）。
- UI 架构 PoC 未开始（见 §6）。

---

## 5. 踩过的坑 / 注意

- **PE 子系统**：`main.rs` 的 `windows_subsystem = "windows"` 属性 + `accept-desktop-shell` D22 的 PE Subsystem==2 断言是实机黑框的修复与守卫；改 `main.rs` 别删。
- **串行车道**：`SERIAL_FILES` 是 4 套（queue / turn-timeout / grep / desktop-shell）；runner 会独占跑完串行车道再开池。`accept-desktop-shell` 的 D20/21 会重跑 `pack-portable --desktop --no-build`，重写共享 `tmp/portable/podchat-便携-v<ver>-win-x64` 与桌面 zip，不能和 `accept-portable` 并发；`accept-runner-selftest` 断言正好 4 套。
- **CONFIG.md 是生成物**：`launcher.mjs` 行号一变就要 `node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs --write`，否则 `accept-config-doc` 10/10、`accept-video` F-02、`accept-proxy` #30 会跟着红（这轮已踩过一次）。
- **不在包里/不入库**：根目录 `PodChat.exe`/`node.exe`/`launcher.mjs` 已 gitignore；桌面 zip 在 `backups/`（ignored）。`apps/desktop/src-tauri/target/` 与 `gen/schemas/` 已 gitignore（target 约 3.8GB）。
- **Rust 依赖**：tauri 2.13.1 / tauri-plugin-single-instance 2.5.5 / opener 2.7.3 / ureq 2.12.1 / windows-sys 0.61.2；`cargo-platform` 固定 0.3.3 兼容本机 rustc 1.94.0；不含 shell/updater 插件；首次编译需 crates.io 网络。
- **Defender 误报**：cargo 注册表的 `cfb-0.14.0/tests/infinite_loops_fuzzed/loop_in_alloc`（Tauri 传递依赖的测试夹具）2026-12-30 被 Defender 报 `TrojanDownloader:O97M/Donoff.CHD!MTB` 并隔离；**是误报**，未加排除、未恢复；不影响编译/运行（tests 不参与构建）。别给 Defender 加白，也别为它回滚代码。
- **外部实例模式**：根目录 exe 双击时 2333 已在跑，会采用外部实例（不 spawn、不杀、不删 runtime）；关壳不影响服务。若 2333 没在跑，它会用根目录 `node.exe` 自起自己的服务，数据走 `D:\PodChat\data`。
- **别在 2333 的 live 库上做测试**：新套件用隔离 tmp / 临时端口；本轮根只用只读 GET 与隔离夹具。
- **UI 架构讨论的共识边界**：之前的「远程页面零 Tauri IPC」若走 A 方案会改为「只开窗口控制的最小 IPC 白名单」（自定义命令，`127.0.0.1` 现场端口），这项还没实现、要等 PoC + DESIGN 评审，不要提前写进代码。

---

## 6. 下一步（按建议顺序）

1. **桌面 UI 架构 A 方案：等六月点头 → 先做 PoC（未开始）**
   - 方向：`docs/reviews/20261230/REVIEW-20261230-desktop-ui-architecture.md`（3/3 选 A）+ `shared/desktop-ui-architecture-20261230/BRIEF.md`。
   - 目标：像 QQ 的桌面聊天 UI——`decorations:false` 自绘标题栏 + 左侧竖向图标栏（聊天 / 设置 / 互动占位，后续按模块加页面）+ `?desktop=1` 桌面布局入口；壳只开极小窗口控制 IPC（自定义 `minimize / toggle-maximize / close→藏托盘 / start-dragging`，不放通用 window 权限、无 quit/fullscreen，capability 只允许 `127.0.0.1` 现场端口——`http://127.0.0.1:*` 通配待 PoC，不行就列 2333–2352 端口）。
   - PoC 必验（三位一致）：① Win10 22H2 无边框窗全手感——四边四角缩放、拖窗、最大化/还原不压任务栏、Win+↑/贴边按钮状态、隐藏托盘再唤回尺寸/最大化态、双屏不同 DPI、阴影/描边、中文 IME 候选框跟光标、按钮区不误触拖窗，并带**退回原生标题栏**开关；② 远程页面能调自定义命令、状态回传、局域网 IP 调不到、外链/新窗仍被壳拦；③ `?desktop=1` 与普通浏览器零回归（聊天/WS/草稿/主题共用好）。
   - PoC 过了再写 DESIGN 草案 → 拉群评审到 3/3「能」→ QQ 给六月，回「开工」才改正式 UI。
2. **桌面壳未手测清单**（`KNOWN-ISSUES.md` 〇节 / 设计稿 §5.5 15 条）在发版前逐条勾；重点：托盘退出优雅停机、关窗隐藏唤回、WebView2 下载/拖放/新窗/外链、缺 WebView2 机器。谁手测谁把结果记进 `KNOWN-ISSUES.md`（未验→已验/发现问题）。
3. **本轮之后排期主线**：`v1.23.0` 跨端同步数据底座（Schema `v16→v17`、`repo.ts` 拆解）还是路线图下一棒，设计稿尚未写（`todo/TODO.md` 新路线图第 2 项）。桌面壳/UI 架构 PoC 是并行线，不占版本号。
4. **发版时才做**：版本三处（`version.ts` / `package.json` / `package-lock.json`）、`CHANGELOG-v<ver>.md`、`HANDOFF-<date>-v<ver>.md`、`CHANGELOG-SUMMARY` / `INDEX` 摘要、`accept-count --write`（已做）、打包签名、GitHub Release（只挂 zip；需六月明确授权）；桌面壳文件版本独立 0.1.0，APP_VERSION 仍随 PodChat 版本三处走。

---

## 7. 第一分钟照做

```powershell
Set-Location 'D:\PodChat'
Invoke-RestMethod http://127.0.0.1:2333/api/health                  # v1.22.2 / schema v16 / pid 以实际为准
(Invoke-RestMethod http://127.0.0.1:2333/api/bootstrap).lock.locked
node scripts/accept-count.mjs                                       # 169 套 / 5261 项，0 漂
node scripts/accept-desktop-shell.mjs                               # 24/24（约 57s；需已构建 exe）
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml        # 27 passed
git log --oneline -5                                                # 最新 33716ee
```

再看：`docs/HANDOFF.md` §0 未发版条目 → 本文件 → `docs/design/20261230/DESIGN-20261230-windows-client-draft.md`（v3 定稿）→ `docs/KNOWN-ISSUES.md` 〇节 → `docs/reviews/20261230/REVIEW-20261230-desktop-ui-architecture.md` → `todo/TODO.md`。
