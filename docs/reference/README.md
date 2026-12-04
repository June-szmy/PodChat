# reference/ 目录说明

> 环境事实、速查表、考古记录都在这。**现行还是历史看下表**，别只看文件名。
> by 小嘎 · 2026-12-04

| 文件 | 角色 | 状态 |
|---|---|---|
| `ENVIRONMENT.md` | 端口 / 口令 / vault / Node / 构建 / schema / 设计版本（不常变的参考） | ★ 现行 |
| `SUITES.md` | 验收套件逐套项数 | ★ 现行（**生成物**，`accept-count --write` 生成，别手改） |
| `SCHEMA-REGISTRY.md` | schema 版本号唯一真源 | ★ 现行 |
| `TERMS.md` | 术语表 + 不变量（「池」五个数字的关系、三层上下文边界、哪些 kind 不进 FTS） | ★ 现行 |
| `RISK-ASSERTIONS.md` | 风险 → 断言映射（#1–#51） | ★ 现行；**#52–#59 在 `RISK-ASSERTIONS-v0.21.12.md`，还没并回**，引用时两份都要看 |
| `RISK-ASSERTIONS-v0.21.12.md` | 主表的增补件（#52–#59） | 增补，待并回主表 |
| `EXTERNAL-API.md` | 外部 agent 通道接口速查（认证 / 读 / 写 / 游标 / 错误码） | ★ 现行 |
| `TOOL-PROMPTS.md` | agent 工具描述全文（由代码导出，不是手抄） | ★ 现行（改工具后重新导出） |
| `MANUAL-CHECK-20261126.md` | 交互层人工手测清单（39 条） | 已测完（2026-11-29），留作复测底稿 |
| `REMAINING.md` | 坑清单（§四 19 条）+ 按设计不做 | 头部已挂过期横幅；**坑清单段仍被 `HANDOFF.md` §4 引用** |
| `REMAINING-20261126.md` | v0.21.10 时点的待办盘点 | 过期，看 `HANDOFF.md` §0 |
| `PROGRESS.md` | bug 考古（v0.6~v0.9 的发现链叙事） | 已被 `SUITES.md` + `HANDOFF` §0 取代，只作考古 |
| `FIX-LIST-20261125.md` | 2026-11-25 那轮 26 节考古（v0.21.9 基线） | 只当历史证据，**别照着改现在的代码** |
| `SOURCE-SNIPPETS-20261126/27/27-vision.md` | 三轮评审用的源码摘录（主题互不重叠） | 行号是当时的，只作评审证据 |
