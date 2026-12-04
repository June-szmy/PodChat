# v0.14.4 —— L3 core 上限 800 / 2500 / 1500

> by 知理 · 生成于 2026-11-22 14:50
> 无 schema 变更（仍是 v10）；设计版本 `v0.14.3` → **`v0.14.4`**。

六月在 v0.14 讨论里定的最后一件事：`persona` 压到 800，`relation` 给到 2500，`rules` 给到 1500。
真正的活儿不是改数字，是**把 persona 的两条绕过路径堵上**——否则上限只是写在注释里。

---

## 1. 上限：900/800/700 → 800/2500/1500

`apps/server/src/core/memory.ts` 的 `CORE_BLOCKS`：

| 块 | 旧 | 新 | 理由 |
|---|---|---|---|
| `persona` | 900 | **800** | 实际人设写不到 900（现有三个 agent 是 92 / 19 / 109 字），压一点 |
| `relation` | 800 | **2500** | 约定、梗、雷区最容易越写越长 |
| `rules` | 700 | **1500** | 规矩会比现在多，但也不该到「操作手册」的量 |

合计 4800 字 ≈ 14.4KB ≈ 3.1k token。参照 DSH-mnemon 的 USER.md 4KB / MEMORY.md 10KB。
上限是天花板：不写满就不涨；静态段吃 prefix cache，成本主要是「第一次」和「改完之后」。

## 2. persona 的两条绕过路径（重点）

v0.14.4 之前，800/900 这个上限**只有 `writeCoreBlock` 一条路在拦**：

- `POST /api/agents` / `PUT /api/agents/:id`：设置页保存人设走的是 `updateAgent`，没校验；
- `PUT /api/agents/:id/memories/core/persona`：抽屉里编辑 persona，直接 `updateAgent`，没校验。

后果是一个很难发现的静默错位：**prompt 用全文，抽屉只显示 `persona.slice(0, limit)`**——
用户看到的是截断版，一编辑保存就把尾巴切掉。v0.13.5 补了「agent 改不动 persona」，
但「用户改得动、而且能改超」这半边漏了。

现在三条写入路径统一按 `coreLimit('persona')` 校验（新增导出，别各自再写死数字）：

| 路径 | 之前 | 现在 |
|---|---|---|
| `POST /api/agents` | 不校验 | 801 字 → 400 |
| `PUT /api/agents/:id` | 不校验 | 801 字 → 400 |
| `PUT .../memories/core/persona` | 不校验 | 801 字 → 400 |
| `writeCoreBlock`（agent 工具 / 反思） | 已有 | 不变（800） |

设置 → Agent 的人设框加了 `{n}/800 字` 计数，超限时禁用保存并提示「保存会被服务端拒绝」。
前端只是提示，硬闸在服务端。

## 3. 验收

- `accept-p2a`：上限断言改成 800/2500/1500；新增 4 项边界：
  - 编辑 agent 写 801 字被拒；
  - `core/persona` 写 801 字被拒（旧路径）；
  - `relation` 写 2501 字被拒；
  - `relation` 恰好 2500 字能写（上限不是纸糊的）。
  套件 28 → **32 项**。
- `accept-user-profile`：core limits 断言同步成新数字（仍 55 项）。
- 全量 42 套（见 §5）。

## 4. 没做的

- **上限做成设置里可调**：这轮按约定先落常量。要做的话：`settings` 加 `memory.core_limits`，
  `readCoreBlocks` / `writeCoreBlock` 读当前值，设置页加三个输入 + 恢复默认；`chars_limit`
  和抽屉显示会自动跟。已记在 `todo/TODO.md`。
- **跨 agent 工作区**：下一轮；方案三选一还没拍（显式发布区 / 群共享草稿 / peers 只读）。

## 5. 验证

- `npm run typecheck`、`npm run build` 通过；2333 已重启，`schema.design` = `v0.14.4`；
- 线上 core 接口冒烟：知理 `persona 92/800、relation 0/2500、rules 0/1500`；
- 全量验收 **42/42 套、1276 项**通过（`tmp/accept-v0144.log`）；
- `accept-count --write` 已把文档里的计数对齐。
