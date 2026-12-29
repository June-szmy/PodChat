# CHANGELOG · v1.20.2

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：L3 记忆分类重组（`persona` 剥离 L3、精简为 `relation` + `rules` 两块）、人设防重组合拳与全局可调字数上限（总池硬顶 8,000 字）

---

## 一句话

**零 DB Schema 变更（维持 `v15`）、零新增 npm 依赖，将 `persona` 从 L3 记忆块与记忆展示层剥离并回归 Agent 人设字段，把 L3 收敛为零迁移成本的 2 块（`relation` 关系沉淀 / `rules` 纠偏守则）；落地「空块与禁用块不注入 + 删去催写句与防重指引 + `searchSegment` 排除 `L3_core` 堵死首尾双注入 + 写入后确定性 trigram 软去重提示」组合拳，并同步修复 `readCoreBlocks` 读时 `.slice` 静默截断、`rollbackCoreBlock` 单事务 FTS 同步与 `memory_rethink` 的 `layer:'L3'` 广播；开放全局可调字数上限（`settings['memory.core_limits']`、默认 `800/2500/1500`、总顶 `8,000`、单块顶 `4,000`、`persona` 下限 `1`、`relation`/`rules` 支持设 `0` 禁用与 `BEGIN IMMEDIATE` 原子版本并发控制）与前端 `CoreLimitsCard`；路由快照同步 `156 → 158`，`CONFIG.md` 全局设置 `37 → 38` 键，新增 `scripts/accept-l3-memory-reorg.mjs` 20 项，全量 166 套 / 5167 项全绿（473.3s），`typecheck` 0 错，`build` 通过，`accept-count` 0 漂移，`check-promises` 0 违规。**

---

## 六月原话 / 拍板记录

- 原始需求：「① 解决当前 L3 人设块与 agent 自己记录内容重复的问题；② 重新设计 L3 分类结构（具体分类方案开新会话后拉群讨论定稿）；③ 顺带开放 L3 各块上限可调（替代当前 800 / 2500 / 1500 硬常量），所有块合计硬上限 8,000 字。」
- 方案拍板：**「按默认开」**（§6 5 条默认项全采纳：① `8,000` 为配置预算与新建/修改写入硬顶，降限超长存量完整注入为例外态并标红；② 维持 `relation`（关系沉淀）+ `rules`（纠偏守则）两块零迁移；③ 单块局部上限 `4,000`；④ `PUT /api/agents/:id/memories/core/persona` 直接返 `400` 引导改走 `PUT /api/agents/:id`；⑤ `persona` 最小下限 `1` 字）。
- 设计定稿：[`docs/design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md`](../design/20261229/DESIGN-20261229-l3-memory-reorg-draft.md)（v2 终审定稿；沿用 schema v15 不变）
- 评审记录：[`docs/reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md`](../reviews/20261229/REVIEW-20261229-v1.20.2-l3-memory-reorg.md)（2 轮前置讨论 + 2 轮正式评审，小白 / 小嘎 / 小咪 3/3「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. `persona` 剥离 L3 与两块重组（零迁移）

- **服务端块定义与路由收敛**：`apps/server/src/core/memory.ts` 将 `persona` 移出 `CORE_BLOCKS`，仅保留 `relation`（关系沉淀）与 `rules`（纠偏守则）两块，既有 DB `L3_core` 行与 `memory_revisions` 版本链原封不动；彻底移除 `readCoreBlocks()` 的读时 `.slice` 静默截断，并补充 `disabled`、`overLimit` 与 `description` 字段。
- **接口与展示去 `persona`**：`apps/server/src/api/routes/agents.ts` 中 `GET /api/agents/:id/memories/core` 仅返 2 块，`PUT /api/agents/:id/memories/core/persona` 直接返回 `400`；`context.ts` 的 `why.tiers.l3` 仅含 `relation`/`rules`；前端 `MemoryBody.tsx` 与 `WhyPanel.tsx` 同步摘除 `persona` 展示。

### 2. 全局可调字数上限、原子并发控制与降限护栏

- **唯一校验与事务源**：新建 `apps/server/src/core/core-limits.ts`，读取/写入 `settings['memory.core_limits']`（默认 `{ persona: 800, relation: 2500, rules: 1500 }`，合计硬顶 `8,000`，单块上限 `4,000`，`persona` 下限 `1`，`relation`/`rules` 支持 `0` 禁用不注入且保留存量）；通过 SQLite `BEGIN IMMEDIATE` 单事务完成部分更新合并与校验，并返回递增 `version`（携带过期 `expectedVersion` 时返 `409 VERSION_CONFLICT`），同时提供 `normEol` 统一换行比对。
- **路由与未改人设放行**：`apps/server/src/api/routes/system.ts` 新增 `GET /api/memory/core-limits` 与 `PUT /api/memory/core-limits`（`routes-snapshot.json` `156 → 158`），并在 `/api/bootstrap` 透出 `coreLimits` 与 `coreLimitsVersion`；`routes/agents.ts` 的 `PUT /api/agents/:id` 按 `normEol` 判定人设正文未变时放行修改昵称等其他字段，防止降限后锁死常规编辑。
- **前端接入**：新建 `apps/web/src/lib/corelimits.ts` 纯函数校验源；更新 `types.ts`、`api.ts`、`store.ts`（支持乐观版本号与 `409` 自动刷新）；`shared.tsx` 删除硬编码 `PERSONA_LIMIT`；`LimitsCards.tsx` 新增 `CoreLimitsCard`；`AgentsTab.tsx` 与 `AgentProfileForm.tsx` 全面接入动态上限与超限标红。

### 3. 人设防重组合拳、动态工具与两笔历史小债

- **消除催写与首尾双重回灌**：`apps/server/src/core/context.ts` 跳过空块与禁用块（两块全空/全禁时省略 `<memory_blocks>`），删去催写句并重写 `memoryRules`（377 字，含防重与留空指引，群聊最坏骨架实测 `1027 / 1280`）；`memory.ts` 的 `retrieve()` 新增 `excludeTiers` 参数并覆盖 FTS / LIKE / tags 三路，`context.ts` 的 `searchSegment()` 传入 `excludeTiers: ['L3_core']` 阻断首尾重复注入（`memory_search` 与调试检索保持不变）。
- **写入后软去重提示与动态 21 工具**：`memory.ts` 新增确定性 `checkCoreDedupe`（trigram 含入率 `>= 0.55` 且源长度 `>= 6` 字）；`tools.ts` 接入 `buildMemoryTools` 动态生成 `memory_rethink` 描述与枚举，并在落盘成功后附带软去重提示（`userBio` 取 `readUserProfile().bio.trim()`），不硬拒写入；`turn.ts` 接入 `buildMemoryTools`，在「两块启用 / 单块禁用 / 两块全禁」三种状态下均守住 **21 工具**且总字数实测 `2154 / 2139 / 2075 < 2600`。
- **历史小债同步修复**：`memory.ts` 的 `rollbackCoreBlock()` 将禁用检查、正文更新、`memory_revisions` 与 `memories_fts` 同步合入单一 `BEGIN IMMEDIATE` 事务；`turn/tool-loop.ts` 在执行 `memory_rethink` 时广播 `memory_op` 事件的 `layer: 'L3'`。
- **快照与文档守卫**：同步 `scripts/fixtures/settings-decls.json`（仍 55 项）、`docs/reference/CONFIG.md`（10/10，全局设置 `37 → 38` 键）与 `docs/reference/TOOL-PROMPTS.md`。

---

## 二、验收与实测

- **基线**：`v1.20.1` 为 **165 套 / 5147 项**。
- **新增套件**：`scripts/accept-l3-memory-reorg.mjs`（**20/20** 全绿），覆盖分类与 `persona` 剥离（A-01~A-04）、可调上限与事务/降限护栏（B-01~B-05）、防重组合拳与三路 `excludeTiers` 正反双证（C-01~C-05）、穿透 `turn.ts` 的动态 21 工具三态基线与回滚 FTS/L3 广播（D-01~D-04），以及前端纯函数与组件接线（E-01~E-02）。
- **同步更新与关键回归**：
  - `accept-memory-rethink`、`accept-memory-rules`、`accept-p2a`、`accept-user-profile`、`accept-interactions` 同步后全绿；
  - `accept-config-doc`（**10/10**）、`accept-route-split`（**44/44**）、`accept-settings-split`（**24/24**）、`accept-ux-prompt`（**36/36**）、`accept-image-gen`（**32/32**）全绿。
- **全量回归与构建**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 全量基线：**166 套 / 5167 项**全绿（473.3s）；
  - `node scripts/accept-count.mjs`：0 漂移；
  - `node scripts/check-promises.mjs`：0 违规。
- **本地 `dist` 实测**：
  - 已重打 `dist` 并重启 `http://127.0.0.1:2333`（`pid=37216`，`version=1.20.2`，`schema=15`，Vault 已解锁，`/api/bootstrap` 与 `/api/memory/core-limits` 实测返回 `800/2500/1500`、`v=0`、`totalMax=8000`、`personaMin=1`）。
- **未手测范围（不写成已验）**：
  - 浏览器内 `CoreLimitsCard` 表单、超限标红与 `MemoryBody` / `WhyPanel` 展示。

---

## 三、升级与回退提示

- **零 Schema 升级（维持 v15）**：无 DDL、无数据库迁移、零新增 npm 依赖，老库直接启动即可；未配置 `settings['memory.core_limits']` 时默认按 `800 / 2500 / 1500` 运行。
- **回退边界**：未调大过字数上限（或存量均保持在 `800 / 2500 / 1500` 以内）时可直接回退至 `v1.20.1`；若已在 `v1.20.2` 调大上限并写入超出旧硬顶的内容，回退旧版会导致旧 `readCoreBlocks()` 对超过 800 字的 `persona` 执行静默 `.slice(0, 800)` 截断、且超限 `relation`/`rules` 无法再被编辑或 `memory_rethink`，异常时采取先压回旧上限、向前修复或连同数据库备份一并回退。
- **发布状态**：收尾断言通过后由本轮直接打包签名并发布 GitHub Release `v1.20.2`（只挂 zip），打包哈希随后回填 `docs/release/README.md`。
