# 开发流程（一页）

> 这页是**门禁速查**，给接手的会话/六月看。完整执行版在 skill `podchat-dev-lifecycle`（`~/.dsh/skills/`，草案在工作区 `skills/podchat-dev-lifecycle/SKILL.md`）。
> 一句话：**稿子没过定稿不写代码，报告没回「开工」不动手，验收没对账不算完。**
> by 知理 · 2026-12-02

## 九步与门禁

| # | 阶段 | 产物 | 门禁 |
|---|---|---|---|
| 1 | 接需求 / 反馈 | 六月原话 + 基线数字 + 「修 bug 还是新功能」判定 | 写进稿头，不靠记忆 |
| 2 | 写设计稿 / 计划 | `docs/plans/PLAN-YYYYMMDD-*.md`（排障）或 `docs/design/DESIGN-*-draft.md`（新功能） | 每条有「病灶 + 改法 + 能红的断言」；写清不动什么、没验过什么 |
| 3 | 多轮评审 | `docs/reviews/REVIEW-YYYYMMDD-*.md`（采纳表） | 2~4 人、不同模型、≤5 轮；全员「能定稿」才算完 |
| 4 | 定稿 / 决策 | 定稿状态行 + 待拍板清单（每条带默认值） | 阻塞项清零；拍板项有安全默认；六月点头 |
| 5 | 开工前报告 | 一页报告（见下） | **六月回「开工」**；没回不动手，范围变了重报 |
| 6 | 动工 | 代码 + 新断言 | 先红后绿、一批一验收；schema 变更单独一版 |
| 7 | 验收 | 套数 / 项数 / 对账 0 / dist 冒烟 / 手测 | 全绿 + 对账 0 + dist 冒烟；红项先分「测试自身 / 产品」 |
| 8 | 验收后报告 | 数字 + 关键回归 + 手测 + 遗留 | 六月知道「现在是什么状态」 |
| 9 | 收尾 | 版本号 / CHANGELOG / 交接 / 包 / 索引 / **重启 dist** | 清单全打勾（见下） |

**额外要单独点头的三类**：打包发版、删数据/清孤儿、改方向。这三类不包含在「开工」里。

## 两个报告的固定格式

**开工前**（等回「开工」）：

```
结论：一句话说清这一版做什么。
改：N 处，主要 ①②③。
不动：schema / API / 其他功能的边界。
风险：最可能返工的和最可能炸的各一条。
验收：新增 accept-xxx X 项；全量基线 N 套 M 项。
要你拍板：X 条（每条给默认值）。
版本：vX.Y.Z / schema vN。
```

（★ 不写工时估算 —— 六月 2026-12-10 定；排期只给顺序与出口。）

**验收后**：

```
全量 N 套 / M 项全绿，对账 0；新增 accept-xxx X 项。
关键回归：……；双端 tsc 0；dist 冒烟通过。
手测：点了哪几条、结果如何（没点的明说没点）。
没做 / 遗留：……；下一步：……。
```

## 收尾清单（4 组）

- **代码与版本**：`apps/server/src/version.ts` 的 `APP_VERSION` → `package.json` / `package-lock.json`（lock **只改顶层两处**）；新套件登记 `scripts/lib/suites.mjs` + `accept-count --write`。
- **☆ 重启 dist（必做）**：`npm run build` → 停 2333 旧进程 → `Start-Process node -ArgumentList 'dist/server.js'` → `/api/health` 的 `version` 必须是这一版 → **用初始口令 `podchat-smoke` 解锁**（重启会让 vault 重新上锁）。**DSH 宿主不许自己重启。**
- **文档**：`changelogs/CHANGELOG-v*.md`、`CHANGELOG-SUMMARY.md`、`HANDOFF.md` §0、`handoff/HANDOFF-*.md` + `handoff/README.md`、`INDEX.md`、`todo/TODO.md`、`KNOWN-ISSUES.md`、`DESIGN.md` 版本表 + `design/spec/0X`（**被推翻的旧决定标「vX.Y 修正」别偷删**）、`reviews/REVIEW-*.md` + `reviews/README.md`。
- **打包**（等点头）：`pack-portable.mjs` → `release-sign.mjs` → `verify-release.ps1` → 便携包验收 `accept-portable.mjs`（33/33）→ `release/README.md` 加一行。
- **收尾断言（一条命令）**：`node scripts/check-closeout.mjs` —— 版本三处一致 / 必更文档命中 / CHANGELOG 与交接文件存在 / 新套件已登记 / `SUITES.md` 是 LF / `accept-count` + `check-promises` 两道闸；最后一行 `收尾断言：14/14 通过` 才收工。
- **通知与自检**：QQ 报六月；`accept-count.mjs` 0 漂（`--write` 后紧接着那次可能报 1 条，**单独重跑为准**）；`Select-String` 旧版本号；查文档路径引用；历史陈述标时间。

> **开发期间 vault 锁着就用初始口令 `podchat-smoke` 解锁**（README 里写明的测试口令），别停下来等人；解不开才是口令被改过，那时再找六月。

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

未定稿写代码 · 评审意见当命令 · 全绿就说没问题 · 手改生成物 · 发版不等点头 · 改完不 build/不重启 · 文档写裸状态不标时间 · 把 `design/` 里的历史快照当现行规格。
