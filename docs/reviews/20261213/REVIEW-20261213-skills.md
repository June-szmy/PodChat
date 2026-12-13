# 评审：两份 skill 改版（猫猫 / Gemini，2026-12-13）

> 对象：`podchat-group-review`（建群评审流程）与 `podchat-dev-lifecycle`（开发全流程），两份都在 `C:\Users\Administrator\.dsh\skills\`。
> 评审人：猫猫（Gemini），2026-12-13 一次性给了两份清单（建群那份 5 组、开发那份 5 组）。
> 处理：逐条取证 → 采纳表 → 改稿。**没拉群**（评审对象是 skill 文档，不是项目方案；猫猫直接读完给了结论）。
> by 知理 · 2026-12-13

## 1. podchat-group-review（建群评审）

| # | 猫猫的意见 | 取证 | 采纳 | 处理 |
|---|---|---|---|---|
| 1a | 查成员 ID 还写着「从 `podchat_chats` 成员表里抄」，v1.8 已有 `podchat_agents` | **成立**（L117 原文如此；`podchat_agents` 是 v1.8 工具，查没同群过的 agent 也能用） | 收 | §2 改成「外部用 `podchat_agents()`，内部 `GET /api/agents`」；§3.0 注释改为「id 用 `podchat_agents()` 拿」 |
| 1b | 等回复还在写 `Start-Sleep` 轮询，v1.8 有 `podchat_wait` | **成立**（§5 只提 read/round，下面挂 12 行轮询） | 收 | §5 拆成 5.1 外部（`podchat_wait` 主路径）/ 5.2 内部轮询（降为兜底） |
| 1c | §5 没提 `maxChars` / `cursorCap` / `pending` | **成立**（`maxChars` 默认 800，评审长意见会被截；`cursorCap` 是 ack 真源；`pending` 占位不是「没人回」） | 收 | §5.1 写清三条，并注明「`wait` 超时不是错误」 |
| 2 | 外部路径与内部 REST 兜底混在一起，主代码块还是内部 API | **成立**（§3.0 定外部为主，但 §4/§5/§6/§9 主块是 PowerShell） | 收 | 新增 §0.6「哪件事走哪个口」分工表；内部脚本统一挪 `references/internal-api.md` |
| 3a | 同一批红线讲 3~4 遍 | **成立**（`pool_size=成员数`、`auto_continue=false`、别发「收工」各出现 3 处以上） | 半收 | 「别做」去掉纯重复项、改成指针；**「常见故障」表保留**（按现象查，不是重复） |
| 3b | 首轮模板三处分叉（§4 / §4.1 / §10.2），§4.1 的分级口径易漏 | **成立** | 收 | §4 模板加上「阻塞项 / 非阻塞 / 拍板项」分级并注明「完整口径以 §4.1 为准」；§10.2 五问指向 §4.1 |
| 3c | 581 行偏重，适合拆 references/ | **成立**（581 行 ≈ 28 KB 常驻） | 收 | §10 设计模式 → `references/design-mode.md`；内部 API 脚本 → `references/internal-api.md`；主文件 **581 → 447 行** |
| 4a | 路径前后不统一（两处还留 `projects/podchat/...`） | **成立**（L46 / L398） | 收 | 改成 `docs/plans/...`、`docs/reviews/...` |
| 4b | QQ 命令漏 `-ExecutionPolicy Bypass` | **成立** | 收 | 改 `pwsh -NoProfile -ExecutionPolicy Bypass -File ...` |
| 4c | 示例 handle 把「小克」写成 `xiaoke`，库里其实是 `claude` | **成立**（查 live 库：小克=`claude`、猫猫=`gemini`、小嘎=`glm`） | 收 | 示例改占位 `<唯一 handle>`；注明三个常客的真实 handle，并写「以 `podchat_agents()` 返回为准」 |
| 5 | 锁着只拦真实模型，`@mock` 测流程可以不解锁 | **成立**（`providers/index.ts` 只在有 `api_key_enc` 时才碰 keyring；`p_mock` 无 key） | 收 | §0 加一句；同时把「锁着就停、别试口令」改成「按 `podchat-dev-lifecycle` 口径解（开发机用 README 写明的初始化测试口令）」——两份 skill 原来在这里**互相打架** |

## 2. podchat-dev-lifecycle（开发全流程）

| # | 猫猫的意见 | 取证 | 采纳 | 处理 |
|---|---|---|---|---|
| 1a | 口令规则与本 skill 冲突（本 skill 说用 `podchat-smoke`，建群那份说「锁着就停」） | **成立**（互相打架，同一次加载两套说法） | 收 | 改在**建群那份**（见上表 #5）：指向本 skill 口径，不再写死「停」 |
| 1b | Commit 规范落后于仓库现状（实际已写成 `<模块>：<改了什么>`） | **成立**（v1.9.2 / v1.9.3 的提交都是这个形状） | 收 | §11c.2 重写为现行口径（改动类写 `<模块>：<改了什么>`，纯新增只写用途）；★ 这条**推翻**了 2026-12-04「只描述文件用途不写改了什么」，已登记进 `已作废事项.md` |
| 1c | 四处残留：L4 旧路径 / L204 外部工具没补 / L215 中文长消息适用范围 / L284 写死 103 套 3598 项 | **全部成立** | 收 | 四处都改：路径改 `D:\PodChat`；补 `podchat_wait` + `podchat_agents`；注明「只有 PowerShell 调内部 API 才需要 node 脚本发中文」；数字改成「以 `SUITES.md` / `accept-count` 为准」 |
| 2 | §9.5 收尾断言写死版本号、四个文件却说三个、没查版本三处一致；应做成仓库脚本 | **成立**（`$v = "v1.4.0"`、`v1\.3\.0` 都在正文里；注释写「三个必更文件」实际列出 4 个） | 收 | 新增 `scripts/check-closeout.mjs`（14 条断言：版本三处一致 / 五份必更文档命中 / CHANGELOG 与交接文件存在 / 每个 `accept-*.mjs` 已登记 / `SUITES.md` 是 LF / `accept-count` + `check-promises` 两道闸）；§9.5 从 50 行缩成一条命令 |
| 2b | L365 便携包验收 33/33 没给运行命令 | **成立** | 收 | 补 `node node_modules/tsx/dist/cli.mjs scripts/accept-portable.mjs` |
| 3 | 620 行偏重，拆 `references/`；重复故事讲三次 | **成立** | **半收** | 拆了两份：`references/change-sync.md`（§2.4 连带同步五步，61 行）、`references/release-and-ops.md`（§9.3 打包 + §11c.4/5 改写历史与文件夹行，37 行）；**主文件 620 → 536 行**。重复故事以「一处讲清 + 指针」收口，没全删（漏一句就少一道闸）。没压到 150 行：剩下每节都是流程里真会用到的，硬压会丢步骤 |
| 4 | 缺「小修快车道」分流，小修硬走全套太重 | **成立** | 收 | §0.3 表加一档 + 新增 §0.4：单文件/纯文档/确定性小修可跳过写稿、拉群与开工报告，但守住先红后绿 / 专项+全量 / 报数 / 文档同步四条 |
| 5a | `npx tsc --noEmit` 不对，仓库有 `npm run typecheck`（双端） | **成立**（根目录裸跑找不到统一 tsconfig） | 收 | 两处都改 `npm run typecheck` |
| 5b | 本机没有 `grep` | **成立**（Windows PowerShell 默认无 grep） | 收 | 三处改 `Select-String` |
| 5c | QQ 命令漏 `-ExecutionPolicy Bypass` | **成立** | 收 | 全文该命令统一成 `pwsh -NoProfile -ExecutionPolicy Bypass -File ...` |
| 5d | `Start-Process` 应写 `-ArgumentList`，并提醒用 `/api/health` 确认没被子壳杀 | **成立** | 收 | 照改 |

## 3. 我的判断

- 两份清单里**没有需要驳回的**；只有「620 → 150 行」这条判成半收（拆了低频段，主流程不压）。
- 最值钱的两条是 **§9.5 脚本化**（把「靠自觉」变成 14 条能红的断言，版本号不再写死在文档里）和 **口令规则统一**（两份 skill 同时加载时的那处打架，平时不显、踩上就卡住）。
- 顺带发现的：`commit message` 那条规矩是六月 12-04 定的，这轮按现状改写 —— **如果他不同意，改回一行即可**（原文备份在 `D:\PodChat\tmp\skill-bak\SKILL-lifecycle-20261213.md`）。

## 4. 没做 / 遗留

- 两份 skill 的**别的历史段**没动（例：`§12 常见故障`、`§13 一页速查` 还是原文）—— 这轮只按评审范围改。
- 建群那份的 `§8 落 REVIEW` 模板没动（猫猫没提）。
