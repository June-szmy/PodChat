# v0.16.0 —— 便携整包：解压、双击、就跑（机器上不用装 Node）

> by 知理 · 生成于 2026-11-23 01:05
> 无 schema 变更（仍是 v10）；设计版本 `v0.15.2` → **`v0.16.0`**。

六月拍的板：「包形态走 A（绿色目录）、自带我的 Node 26.13.0、data 跟包走」。
这一版把它做出来了，外加三份评审（千问 / 吉米奈 / 小克）里那些不补就会翻车的细节。

产物：`backups/podchat-便携-v0.16.0-win-x64.zip` —— 解压 **109.6MB**，zip 41MB，2907 个文件。

## 1. 包里有什么

```
podchat-便携-v0.16.0-win-x64\
  node.exe                  v26.13.0 x64（官方二进制，sha256 记在 MANIFEST 里）
  dist\                     server.js + web + 11 个 schema_v*.sql
  node_modules\             npm ci --omit=dev 装的 43 个包（约 14MB）
  launcher.mjs              启动器
  start.cmd / stop.cmd      薄壳
  package.json              精简版（type: module 必须有）
  README-便携版.md  NODE-LICENSE.txt  licenses\THIRD-PARTY.md
  PORTABLE-MANIFEST.json
```

## 2. 启停链路（每个决定都有理由）

| 环节 | 做法 | 为什么不能省 |
|---|---|---|
| 可写检测 | **真写一个临时文件再删** | `fs.access(W_OK)` 在 Windows 上会说谎（只读属性、杀软、盘满都让 ACL 看着能写） |
| 不可写 | **拒绝启动**，人话提示 + 教用户挪到哪 | 回落到 `%APPDATA%` 是便携软件最招人恨的做法：用户以为拷走了，数据其实留在旧机器 |
| 单实例 | 服务写 `<data>\.runtime.json`（port/pid），启动器读到后**再打一次 `/api/health`** | 只看文件会信到崩溃残留的旧货；两个进程抢写一个 SQLite 会坏库 |
| 端口 | 服务内部照旧「被占就顺延」，启动器**读文件**拿真实端口再开浏览器 | 以前只在控制台打大字，脚本读不到，只能猜 |
| 日志 | `data\logs\podchat.out.log` / `.err.log` | 写进临时目录的话，出问题时日志不跟着包走 |
| 停止 | `stop.cmd` → 先确认端口上真的是 PodChat，再按 **pid** 杀 | 纯按端口杀会误伤别的程序 |
| 搬家 | 整个目录随便挪 | `DATA_DIR` 由启动器显式传**绝对路径**；服务端也把相对的 `DATA_DIR` 按程序根解析，不按 cwd |

`launcher.mjs` 只用 Node 内置模块（包里自带 node.exe），不引任何依赖。

## 3. 三条评审意见的落地

- **R1 钥匙跟不跟包** → 默认**口令模式**（KEK 只由口令派生、只在内存），所以整个文件夹拷到另一台机器、输入同一口令就能用；
  `PODCHAT_KEY_IN_DATA=1` 才把 `master.key` 放进 `data\.keys\`。README 里写死：「开了之后整个文件夹 = 保险箱连着钥匙，别外发」。
- **R2 写权限** → 拒绝启动（见上表）。
- **R3 更新** → **整包换 + 拷 `data\`**，不做 `dist` 增量包。省 30MB 换一堆版本错配，不值。

另外三条「不补就会翻车」的：

- **打包终检**不能只盯 `app.db` → 扫 `data/`、`*.db(-wal|-shm)`、`*.key`、`.env`、`*.log`；
- **node.exe 钉 hash** → `PORTABLE-MANIFEST.json` 里记版本 + sha256；
- **密钥解不开要看得见** → vault 锁着时，那一轮以前是「status=error + 空正文 + err.log 无字」，现在气泡上直接写
  「vault 已锁定，provider key 解不开：去 设置 → 安全 输口令解锁，再点重试」（这条以前记在 TODO 里，便携包天天踩，这轮补掉）。

## 4. 这轮抓到的真 bug：`new URL(import.meta.url).pathname` 是百分号编码

便携包第一次放进 `tmp\便携 测试 (2)\` 就起不来：

```
[fatal] Error: schema.sql 未找到，找过：.../tmp/%E4%BE%BF%E6%90%BA%20.../dist/schema.sql | ...
```

`db/index.ts` 的 `readSql()` 用 `new URL(import.meta.url).pathname` 取当前目录 ——
它返回的是**百分号编码**的路径，只要路径里有中文/空格就全错。
仓库路径 `projects\podchat` 是纯 ASCII，所以这条从 v1 躺到现在没炸。

修法：`fileURLToPath(import.meta.url)`（`db/index.ts`、`launcher.mjs` 都改了）。
★ 这条正好是 TODO 里挂了很久的「#14 Windows 路径断言」——现在由 `accept-portable` 天天验。

## 5. 验收：`accept-portable` 29 项

不验「代码对不对」，验「别人拿到这个 zip 能不能用」：

| 组 | 盯什么 |
|---|---|
| 产物 | 包里该有的都在；**独立复扫**一遍没有任何 data/、*.db*、master.key、*.log |
| 刁钻路径 | 复制到「便携 测试 (2) & 特殊」，`--check` 通过；**包不完整时退出码 1**（拒绝启动） |
| 起服务 | 45 秒内起来、schema v10、design=v0.16.0、pid 活着、`data/app.db` 就在解压目录里、日志在 `data/logs` |
| 单实例 | 第二次双击只开浏览器，pid 不变 |
| 聊天 | 种子会话能发能收（mock，不花钱） |
| 停止 | 端口释放、`.runtime.json` 清掉 |
| 搬家 | 整个目录挪到另一个「搬到这里 的 & 目录 (3)」，再起来，**旧消息一条不少** |

## 6. 没做 / 已知边界

- **不做单 exe**（Node SEA）：体积差不多，每次发版还要重跑一遍打包链，收益只有一个「单文件」。留给桌面壳那轮。
- **zip 没签名**：`node.exe` 是官方签名二进制，但整包没有代码签名，首次运行会被 SmartScreen 提示一次。
- **Node 的完整第三方许可**（V8/ICU/OpenSSL…）没有内嵌，`NODE-LICENSE.txt` 里给了上游链接。
- **U 盘直接拔**仍可能坏库：README 写了「先 `stop.cmd` 再拔」，但没做强制（做 WAL checkpoint on stop 是下一步）。

by 知理 · 生成于 2026-11-23 01:05
