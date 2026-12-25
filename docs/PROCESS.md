# PodChat 开发流程（通用版）

> 任何 agent 在 `D:\PodChat` 做一轮开发都按这份走。一句话：**没过定稿不写代码，没回「开工」不动手，验收没对账不算完，重启没做等于没收尾。**
> by 知理 · 2026-12-02；2026-12-23 更新

## 八步门禁

| # | 阶段 | 产物 | 过闸条件 |
|---|---|---|---|
| 1 | 接需求 | 六月原话 + 实测基线 + 子代理现状报告（主责抽验）+ 分流判定 | 不擅自改写需求；写清非目标 |
| 2 | 写稿 | `docs/plans/PLAN-YYYYMMDD-*.md`（排障）或 `docs/design/DESIGN-*-draft.md`（新功能） | 每条「病灶 + 改法 + 能红的断言」；写清不动什么、没验过什么；不写工时 |
| 3 | 多轮评审 | `docs/reviews/REVIEW-YYYYMMDD-*.md`（采纳表） | 2~3 人、不同模型 / 视角、≤5 轮；全员明确「能」才算评审通过 |
| 4 | **定稿 + 开工前报告** | 定稿状态行 + 待拍板清单（带默认值）+ 一页开工前报告 | 阻塞项清零（或列为六月拍板项并给安全默认）；速查表 / 正文 / 验收清单 / 变更记录对齐；**报告与定稿一起给六月，回「开工」= 定稿 + 开工**；范围变了重报 |
| 5 | 动工 | 代码 + 新断言 | 先红后绿、一批一验收；schema 变更单独一版 |
| 6 | 验收 | 专项 + 全量 + 对账 + check-promises + dist 冒烟 + 手测 | 全绿 + 对账 0 + dist 冒烟 + 手测如实 |
| 7 | 验收后报告 | 数字 + 关键回归 + 手测 + 遗留 | 数字对得上 `accept-count`，回归放最前 |
| 8 | 收尾 | 版本 / 文档 / **重启 dist** / 收尾断言 / Git / 包 | 清单全打勾 + `check-closeout` 14/14；打包发版另等六月点头 |

- 快车道（单文件 / 纯文档 / 确定性小修）：不写 PLAN、不拉群，仍要**先红后绿 + 专项 / 全量 + 报数 + 文档同步**。一半 bug 一半新功能拆两轮；需求要变先问六月。
- 评审：首轮各自独立判断、不露倾向；对账轮只问差异，每人明确「能 / 不能」；评审意见是输入，采不采纳都写理由进 REVIEW。
- **「开工」之外的额外授权**：打包发版（含上传 GitHub Release，只挂 zip）、删数据 / 清孤儿、改变设计方向。六月点头前不动。
- **开工先看**：版本真源 `apps/server/src/version.ts`；套件 / 项数以 `docs/reference/SUITES.md` 和 `accept-count` 实测为准。确认 `package.json` 在、`accept-count` 0 漂、`/api/health` 的 version / schema、`/api/bootstrap` 的 `lock.locked`；vault 锁着就在自己的开发机用 README 的初始测试口令 `podchat-smoke` 解锁（不是自己的机器就停）。服务独立起、不占会话托管后台任务；只重启 PodChat，**不重启 DSH 宿主**。

## 子代理分工

- **开工前探查（默认）**：派 1~3 个新子代理按可独立核查的面查现状，顺手扫这轮会碰的接口面（API 路由白名单 / 前端类型 / 配置真源 / 套件登记 / 版本三处 / 文档），交带 `file:line` 与实测证据的报告。主责写自包含任务单、审报告并**抽验 1~2 条**；快车道单文件小修可不派。
- **实现（大中改动可按批）**：按可独立验收的出口切批，一批一个新子代理；施工单自包含；子代理先红后绿 + 该批断言与回归；主责看 diff、重跑断言与关键回归才收批。实现子代理不跑全量、不 build / 重启、不 commit / push。
- **全量终验（可派）**：批全交完后，验收子代理跑最终全量，失败先分「测试自身 / 产品」；主责不重复跑全量，自己跑新增专项 + 对账并抽验。
- **收尾文档批（可派）**：子代理按已核 diff / 版本号 / 验收数字做 CHANGELOG、SUMMARY、HANDOFF、INDEX、TODO 等机械同步；主责给事实口径、看 diff、跑 `check-closeout`；版本三处 / build / 重启 / commit 仍由主责做。
- **UI 手测（可派）**：用独立 `--user-data-dir` 的 headless Chrome，不碰六月正在用的窗口；测完恢复设置、截图落 `tmp/ui-check-*.png`，主责看截图判断；没测的分支写「未手测」。
- **不交出去**：需求取舍、评审采纳表、定稿、开工 / 验收报告、最终验收、对外发言。

## 两个报告

**开工前**（和定稿状态、待拍板清单放同一条消息；回「开工」= 定稿 + 开工）：

```
结论：一句话说清这一版做什么。
改：N 处，主要 ①②③。
不动：schema / API / 其他功能的边界。
风险：最可能返工的和最可能炸的各一条。
验收：新增 accept-xxx X 项；全量基线 N 套 / M 项。
顺序与可砍线：按批顺序 + 每批出口（不写工时）。
要六月拍板：X 条（每条给默认值，不拍就按默认跑）。
版本：vX.Y.Z / schema vN。
```

**验收后**：

```
全量 N 套 / M 项全绿，对账 0，check-promises 0 违规；新增 accept-xxx X 项。
关键回归：……；双端 typecheck 0 错；build + dist 冒烟通过。
手测：点了哪几条、结果如何（没点的明说没手测）。
没做 / 遗留：……；下一步：……。
```

- 报告是「我准备这么做」，不是「已经开始做了」；范围变了重报；有回归先说回归，不写工时估算。
- 六月不在电脑前用 `desktop-qq-send.ps1 -Text "..."`（不写 `-To`，默认六月私聊）。

## 收尾清单

- **版本**：`apps/server/src/version.ts` 的 `APP_VERSION` → `package.json` / `package-lock.json`（lock **只改顶层两处**）；新套件登记 `scripts/lib/suites.mjs` + `node scripts/accept-count.mjs --write`。
- **重启 dist（必做）**：重新 build → 停 2333 旧进程 → 起 `dist/server.js` → `/api/health` 的 `version` 必须是这一版 → 用 `podchat-smoke` 解锁（重启会让 vault 重新上锁）。
- **文档**：`CHANGELOG-v<版本>.md`、`CHANGELOG-SUMMARY.md`、`HANDOFF.md` §0、新 `handoff/HANDOFF-*.md` + README、`INDEX.md`、`todo/TODO.md`、`KNOWN-ISSUES.md`、`DESIGN.md` 版本表 + `design/spec/0X`（被推翻的旧决定标「vX.Y 修正」、不偷删）、`REVIEW-*.md` + README。
- **打包发版（等六月点头；含上传 GitHub Release，只挂 zip）**：打包 → 签名 → 验签 → 便携包验收 `accept-portable.mjs`（33/33）→ `release/README.md`；上传用 `scripts/release-github.mjs`（先 `--dry-run`；正文写面向用户的摘要，不贴 `RELEASE-NOTES.txt`）。
- **收尾断言**：`node scripts/check-closeout.mjs` 到 `收尾断言：14/14 通过` 且 exit 0；单独重跑 `accept-count` 应 0 漂；查旧版本号残留与文档路径引用，历史陈述标时间。

## 文档分工

| 想知道 | 写哪 |
|---|---|
| 这轮怎么做、有什么取舍 | `plans/PLAN-*` / `design/DESIGN-*` |
| 评审谁提了什么、采没采 | `reviews/REVIEW-*` |
| 这一版改了什么、为什么 | `changelogs/CHANGELOG-v*` |
| 每一版一句话 | `CHANGELOG-SUMMARY.md` |
| 现在是什么状态 | `HANDOFF.md` §0 |
| 上一轮发生了什么 | `handoff/HANDOFF-*` |
| 设计规格（长期） | `design/spec/01~09` + `DESIGN.md` 章节地图 |
| 已知缺陷 / 能力边界 | `KNOWN-ISSUES.md` |
| 端口 / 路径 / 构建 | `reference/ENVIRONMENT.md` |
| 每套几个断言 | `reference/SUITES.md`（生成物） |
| 目录里有什么 | `INDEX.md` |

## 别做

未定稿写代码 · 评审意见当命令 · 全绿就说没问题 · 手改生成物 · 发版不等点头 · 改完不 build / 不重启 · 文档写裸状态不标时间 · 把 `design/` 里的历史快照当现行规格。
