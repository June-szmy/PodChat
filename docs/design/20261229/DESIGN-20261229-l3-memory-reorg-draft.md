# v1.20.2 设计草案：L3 记忆分类重组、去重治理与可调字数上限

> 状态：**已定稿（v2 · 2026-12-29 终审 3/3「能」，六月拍板「按默认开」：8,000 为配置预算与写入硬顶 / 降限超长存量完整注入为例外态、维持 relation + rules 两块零迁移、单块顶 4,000、`PUT /memories/core/persona` 返 400、`persona` 下限 1）**
> 基线：实测基线 `v1.20.0` / schema `v15` / `164 套 5129 项` 全绿 / `155` 条路由（紧接 `v1.20.1` 会话段优化之后实施；若 `v1.20.1` 先合入，则基线为 `165 套 5147 项 / 156 条路由`，本文增量均按「相对 `v1.20.0` 增量 + 紧接 `v1.20.1` 说明」双口径标明）
> 目标版本：`v1.20.2`（零 Schema 变更，维持 `v15`，不占用已终审待拍板的 `v1.21.0` 视频理解）
> 前置群讨论：群 `01MAZX8GPAPDMXB09YQ8WNGGQS`（小白 / 小嘎 / 小咪 2 轮讨论 3/3 一致收敛）
> 六月原话（`todo/TODO.md` 近期便利性与记忆优化批 #2）：「① 解决当前 L3 人设块与 agent 自己记录内容重复的问题；② 重新设计 L3 分类结构（具体分类方案开新会话后拉群讨论定稿）；③ 顺带开放 L3 各块上限可调（替代当前 800 / 2500 / 1500 硬常量），所有块合计硬上限 8,000 字。」
> by 知鱼 · 生成于 2026-12-29

## 0. 一句话

`v1.20.2` 在**零 DB Schema 变更（维持 `v15`）**的前提下，将 `persona` 彻底剥离出 L3 记忆块与记忆展示层（回归 Agent 人设字段，但字数上限与 L3 同池总控 `<= 8,000` 字——**`8,000` 为配置预算与新建/修改写入硬顶，降限后超长存量完整注入为明示例外态**），把 L3 精简收敛为职责清晰且零迁移成本的 2 块（`relation` 关系沉淀 / `rules` 纠偏守则），通过「删催写 + 空块不注入 + 检索段排除 `L3_core` + 写入后轻量软去重提示 + 修复读时截断与两笔历史小债」组合拳根治人设重复与双重回灌，并开放三项可调字数上限（支持原子事务部分更新、L3 单块设 `0` 禁用与降限超长存量护栏）。

### 0.1 最需要评审的 5 个方向

1. **`persona` 剥离 6 处全链路收口与退场**：`persona` 从 `CORE_BLOCKS` / `GET+PUT /memories/core` / `why.tiers.l3` / `MemoryBody`+`WhyPanel` / `buildMemoryTools` / 四大快照与文档 6 处全链路移除，仅保留在 `AgentProfileForm` 与 `## 人设` 静态段；`PUT /api/agents/:id/memories/core/persona` 推荐对齐 `v0.11` 删 `user` 块的先例直接返 `400` 引导改走 `PUT /api/agents/:id`（薄兼容代理留 §6 #4 拍板）。
2. **`8,000` 配置预算硬顶、`persona` 下限修正与并发原子事务**：明确 `persona + relation + rules <= 8,000` 约束配置预算与写入、降限超长存量完整注入为明示例外态（§6 #1 拍板）；`PUT /api/memory/core-limits` 的部分更新合入 SQLite `BEGIN IMMEDIATE` 单事务并返 `version`（支持 `expectedVersion` 返 `409`）；`persona` 最小下限按 `agents.ts:141` 非空约束修正为 `1` 字（`1` vs `100` 留 §6 #5 拍板），单块局部顶默认 `4,000`（§6 #3）。
3. **防重组合拳与精确数据来源**：删去 `context.ts:536` 的催写句、空块跳过不渲染、`searchSegment()` 排除 `L3_core` 堵死首尾双注入；新 `memoryRules` 实算仅增 `+55` 字（322 → 377 字，群聊最坏总骨架约 `1057 / 1280`，余量 `223` 字）；软去重纯函数由 `tools.ts` 调 `readUserProfile().bio.trim()` 对齐 `context.ts:723-730`（群聊与私聊一致），`0.55 / 6 字` 作为工程默认常量。
4. **动态 `memory_rethink` Schema 与穿透 `turn.ts` 的 21 工具守卫**：`buildMemoryTools(limits)` 接入 `turn.ts:547` 真实工具组装链路，配置不变则字节级确定性（零 Prompt Cache 抖动）；两块全禁用时仍保留 `memory_rethink`（非空 `enum`）以守住 **21 工具**与 `< 2600` 字基线，§5 `D-01`/`D-02` 直接穿透 `turn.ts` → provider 链路防假绿。
5. **降限超长存量护栏、回滚事务原子性与诚实回滚边界**：彻底修复 `readCoreBlocks()` 读时 `.slice` 截断；`PUT /api/agents/:id` 按实查的「原样存库不 `.trim()`」规则以 `normEol` 精确判未改人设放行其他字段；`rollbackCoreBlock()` 将禁用检查、正文更新、`memory_revisions` 与 `memories_fts` 删插合入同一 `BEGIN IMMEDIATE` 事务；§4 如实写明调大上限后的降级副作用。

### 0.2 关键决定速查

> 具体边界、公式、状态码与同步清单均以 **§3 正文**为唯一事实源，本表仅列结论与索引。

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| 1 | `persona` 是否留在 L3 记忆块中 | 剥离出 L3 块与记忆展示层（6 处全链路收口），回归 Agent 人设；上限仍纳入全局同池总控 | 根治双重身份混淆，前置群 3/3 共识（见 §3.1） |
| 2 | L3 分类结构 | 维持 2 块且 key 不变：`relation`（关系沉淀）+ `rules`（纠偏守则），不新增第 3 块 | 零 DB 迁移、职责互斥不撞车；第 3 块留 §6 #2 拍板（见 §3.1） |
| 3 | 可调上限存储、口径与并发事务 | `settings['memory.core_limits']`，`BEGIN IMMEDIATE` 原子合并校验并返 `version`（支持 `expectedVersion` `409`）；默认 `{ persona: 800, relation: 2500, rules: 1500 }`，配置预算与写入合计 `<= 8000`（降限存量完整注入为例外态），单块 `<= 4000` | 零 Schema 变更、杜绝并发部分更新合写超 `8000`（见 §3.2 / §6 #1） |
| 4 | 设 `0` 禁用与 `persona` 下限 | `relation` / `rules` 允许 `0`（禁用不注入不可写，保留存量）；`persona` 下限 `1`（禁设 `0`） | `agents.ts:141` 建托管 Agent 仅要求 `persona` 非空（见 §3.2 / §6 #5） |
| 5 | `searchSegment()` 双重回灌 | `retrieve()` 新增 `excludeTiers?: MemoryTier[]`，仅 `searchSegment()` 传 `['L3_core']` | 堵死顶部+尾部重复注入，同时保留 `memory_search` 与调试检索（见 §3.3） |
| 6 | 写入重复人设如何处理 | 落盘成功后做确定性 trigram 含入率软检测（工程默认 `>= 0.55` / `>= 6` 字，`userBio` 取 `readUserProfile().bio.trim()`），成功回执附 `dedupeWarning`，绝不硬拒 | 避免硬拒诱发模型立刻重试烧 token，群聊/私聊同源（见 §3.3） |
| 7 | 两块全禁时 `memory_rethink` 去留 | 保留在 21 工具表内（`enum` 维持非空），执行时返回清晰禁用错误，三种启用态总描述均 `< 2600` | 守住 21 工具基线与 Prompt Cache，防空 `enum` 触发 400（见 §3.4） |
| 8 | 历史小债与读时截断 | 同批修 `readCoreBlocks` 静默 `.slice`、`rollbackCoreBlock` 正文与 FTS 同入 `BEGIN IMMEDIATE` 事务、`tool-loop.ts:479` `layer:'L3'` | 成本极低、消除 FTS 撕裂与层级误标（见 §3.2 / §3.4） |

---

## 1. 目标 / 非目标

### 目标

1. **理顺 L3 职责与边界**：将 `persona` 剥离出 L3 记忆体系，L3 精简为 `relation`（关系沉淀）与 `rules`（纠偏守则）两块，保持 DB `block` key 不变、零数据迁移。
2. **根治人设重复与双重回灌**：移除催写提示、空块不注入、自动检索段排除 `L3_core`、写入后提供轻量确定性软去重提示，并补齐 `rollbackCoreBlock` FTS 同步与 `memory_op` 的 `L3` 层级修正。
3. **开放全局可调字数上限**：通过 `settings['memory.core_limits']` 与 `GET/PUT /api/memory/core-limits`（及 `/api/bootstrap` 透出）开放三项字数上限配置，总和硬顶 `<= 8,000` 字，支持 L3 单块 `0` 禁用与降限超长存量无损展示/阻断超限保存。
4. **全仓契约与守卫同步**：保持 schema `v15` 与 21 工具基线，同步 `CONFIG.md`、`TOOL-PROMPTS.md`、`routes-snapshot.json`、`settings-decls.json` 及受影响的既有验收脚本，新增 `scripts/accept-l3-memory-reorg.mjs`。

### 非目标

- **DB Schema 变更**：不新增表或列，维持 `schema_version = 15`。
- **自动改写或批量清洗存量 L3 文本**：不跑 LLM 后台自动重写已有 `relation`/`rules`；存量由用户手动编辑或 Agent 后续自然迭代压缩。
- **按 Agent 独立配置字数上限（per-agent limits）**：本期为全局预算配置（与 `/api/limits` 一致），不做每 Agent 单独覆盖。
- **语义向量/Embedding 去重**：软去重坚持零依赖确定性字符 trigram 纯函数，不引入额外模型调用或原生依赖。
- **硬拒写入型去重闸**：不因内容疑似与人设重合而拒绝落盘，避免造成 Agent 重试死循环。

---

## 2. 现状与约束

| 维度 | 现状与真实代码依据 | 对 `v1.20.2` 的硬约束 |
|---|---|---|
| **L3 块定义与读时静默截断** | `apps/server/src/core/memory.ts:24,37-46` 硬编码 `CORE_BLOCKS` 为 `persona(800) / relation(2500) / rules(1500)`；`readCoreBlocks()`（`memory.ts:123-134`）在 L127 对 `persona` 执行 `agent.persona.slice(0, def.limit)` 静默截断 | `CORE_BLOCKS` 仅留 `relation` / `rules`（默认值）；新增 `readCoreLimits()` 读全局配置；彻底移除读时 `.slice` |
| **Prompt 催写与空块占位** | `apps/server/src/core/context.ts:531-537` 的 `memoryRules` 末行含「空着就用 `memory_rethink` 写一版」；`renderCoreBlocks()`（`context.ts:150-160`）对空块仍渲染 `<relation ...>（空）</relation>` | 删催写句、改为防重与留空指引；`renderCoreBlocks()` 跳过空块与禁用块，两块全空/全禁时返回 `''` 省略 `<memory_blocks>` |
| **骨架段预算 `1280` 硬顶** | `apps/server/src/core/context.ts:577-580,617` 以 `SKELETON_MAX_CHARS = 1280` 框定 `memory + rules`（成员段已独立 `MEMBERS_MAX_CHARS = 400`）；`accept-memory-rules.mjs:129-139` 强断言 `skeletonChars < 1280` 且 `skeletonDropped === 0` | 新 `memoryRules` 必须精确算字数并留足余量，确保最坏群聊场景仍远低于 `1280` |
| **检索段双重回灌 L3** | `context.ts:864-876` 的 `searchSegment()` 调 `retrieve('agent', agent.id, query, { limit: 6 })` 未排除 `L3_core`；`memory.ts:758-897` 三路召回（FTS/LIKE/tags）均扫全表活记忆，且 `v0.21.21` 起 L3 已进 FTS | `retrieve()` 新增 `excludeTiers?: MemoryTier[]` 并在 FTS/LIKE/tags 三路同步过滤；仅 `searchSegment()` 传入 `['L3_core']`，`memory_search` 与 `GET /memories/search` 保持不变 |
| **工具表 21 基线与字数上限** | `apps/server/src/core/tools.ts:25-105` 静态导出 `MEMORY_TOOLS`（6 工具）；`turn.ts:547` 直接引用；`accept-ux-prompt.mjs:309-326` 与 `accept-image-gen.mjs:168-186` 均锁定 `[...MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS]` 恒为 **21 工具**且总描述 `< 2600` 字 | 保留 `MEMORY_TOOLS` 默认导出不变，新增 `buildMemoryTools(limits)` 供 `turn.ts` 按轮动态构建；两块全禁用时仍保留 `memory_rethink`（非空 `enum`），执行时报错 |
| **两笔历史小债** | `rollbackCoreBlock()`（`memory.ts:271-290`）无事务保护、回滚后只 `UPDATE memories` 未同步 `memories_fts`；`apps/server/src/core/turn/tool-loop.ts:478-480` 广播 `memory_op` 时非 web 工具一律标 `layer: 'L2'`（导致 `memory_rethink` 误标 `L2`） | `rollbackCoreBlock()` 将禁用检查、正文更新、`memory_revisions` 与 `memories_fts` 删插合入同一 `BEGIN IMMEDIATE` 事务；`tool-loop.ts:479` 对 `memory_rethink` 广播 `layer: 'L3'` |
| **Agent 人设与 Core 路由校验** | `apps/server/src/api/routes/agents.ts:141,150-157,180,241,247-253,267-269` 与 `repo.ts:193,219-236` 创建/编辑托管 Agent 要求 `persona` 非空（技术下限 `>= 1`）并**原样存库（不做 `.trim()`）**；`agents.ts:585-623` 提供 `GET /memories/core` 与 `PUT /memories/core/:block`（L606-616 特判 `persona`） | 托管 Agent 校验改读动态 `coreLimit('persona')`（下限 `1`），`PUT /api/agents/:id` 前移 `beforeAgent` 并以 `normEol` 精确判未改人设放行；`GET /memories/core` 只返 L3 两块；`PUT /memories/core/persona` 返 `400` 引导走 `PUT /api/agents/:id` |
| **前端硬常量与展示层** | `apps/web/src/components/settings/shared.tsx:21` 硬编码 `PERSONA_LIMIT = 800`，被 `AgentsTab.tsx:13,356` 与 `AgentProfileForm.tsx:12,121,131,188` 引用；`MemoryBody.tsx:53-57,185-238` 展示 `persona`；`WhyPanel.tsx:76-91` 渲染 `why.tiers.l3`（含 `persona`） | 删除 `PERSONA_LIMIT` 常量，从 `/api/bootstrap`（`coreLimits`）读取动态上限并标红超限；`MemoryBody` 与 `WhyPanel` 摘除 `persona`；在 `AgentsTab` 顶部新增 `CoreLimitsCard` |
| **既有快照与文档守卫** | `scripts/fixtures/routes-snapshot.json`（155 路由）、`scripts/fixtures/settings-decls.json`（`accept-settings-split.mjs` 与 `accept-image-gen.mjs:1699` 核对）、`scripts/gen-config-doc.mjs` + `accept-config-doc.mjs`、`docs/reference/TOOL-PROMPTS.md` | 同步更新全部 4 处快照/文档与 §3.6 所列 8 套受影响既有验收脚本 |

---

## 3. 方案

### 3.1 L3 新分类结构与 `persona` 剥离

#### 1) 身份拆离与职责分工

将 `persona` 从 L3 核心记忆体系中彻底剥离，回归 Agent 静态人设属性：

| 层级 / 位置 | 标识符 | 中文名 | 写入方 | 默认上限 | 定位与正向边界 | 负向边界（严禁写入） |
|---|---|---|---|---|---|---|
| Agent 字段 → `## 人设` | `persona` | 人设 | 仅用户（`AgentProfileForm`） | `800` | Agent 是谁、说话风格、性格锚点、基础设定 | 不再作为 L3 块出现在 `MemoryBody` / `WhyPanel` / `GET /memories/core` |
| L3 核心块 → `<memory_blocks>` | `relation` | 关系沉淀 | Agent（`memory_rethink`）或用户（`MemoryBody`） | `2500` | 与用户及群成员之间的动态称呼、长期约定、共同梗、相处雷区与默契 | 不复述 `## 人设` 性格/口癖、不抄用户资料卡已有资料、不记一次性流水事件（归 L2） |
| L3 核心块 → `<memory_blocks>` | `rules` | 纠偏守则 | Agent（`memory_rethink`）或用户（`MemoryBody`） | `1500` | 对话中被用户明确纠正、指导后形成的长期行为/输出/协作约束 | 不复述 `## 人设` 已有守则与通用安全规范；刻意避用「约定」二字避免与 `relation` 撞车 |

- **零迁移设计**：`memories` 表中已有行的 `tier='L3_core'`、`block IN ('relation','rules')` 与 `memory_revisions` 版本链**原封不动**；`agents.persona` 本就存在 `agents` 表中，剥离无任何数据搬迁。
- **不新增第 3 块**：维持 2 块防止出现低质量流水账垃圾桶，同时保证 `<memory_blocks>` 结构与 Prompt Cache 稳定（是否扩展第 3 块保留至 §6 拍板）。

#### 2) 服务端类型与 `CORE_BLOCKS` 收敛（`apps/server/src/core/memory.ts`）

- 类型拆分为：
  - `export type CoreBlock = 'relation' | 'rules';`（纯 L3 核心块）
  - `export type CoreLimitKey = 'persona' | CoreBlock;`（预算池三键）
- `CORE_BLOCKS` 仅保留 `relation` 与 `rules` 两项（更新 `description` 为上表正负向边界的紧凑版，供 `<memory_blocks>` 属性与 UI 使用）。
- `readCoreBlocks(agent)` 仅查询 `memories` 表中的 `relation` / `rules`，返回 `{ block, owner: 'agent', text, limit, disabled, overLimit, description }[]`：
  - `limit` 取自 `readCoreLimits()[block]`；
  - `disabled = limit === 0`；
  - `overLimit = limit > 0 && text.length > limit`；
  - **彻底移除读时 `.slice()`**：无论存量多长均原样返回 `row?.text ?? ''`。

#### 3) `persona` 剥离 6 处全链路收口核对表

为避免「后端改了一半、前端或快照仍残留 `persona`」的半迁移态，施工与验收必须逐项核销以下 6 处：

| # | 收口位置 | 涉及文件 | 收口要求 |
|---|---|---|---|
| 1 | `CORE_BLOCKS` / 类型 | `apps/server/src/core/memory.ts` | `CoreBlock = 'relation' \| 'rules'`；`CoreLimitKey = 'persona' \| CoreBlock`；`CORE_BLOCKS` 与 `readCoreBlocks()` 不再包含 `persona` |
| 2 | `GET` + `PUT /memories/core` | `apps/server/src/api/routes/agents.ts:585-623` | `GET` 仅返回 `relation`/`rules` 2 块；`PUT .../memories/core/persona` 返 `400` 引导走 `PUT /api/agents/:id` |
| 3 | `why.tiers.l3` | `apps/server/src/core/context.ts:1248-1254` | `why.tiers.l3` 仅统计 `relation`/`rules` 2 项（`persona` 归属 `segments.static` 与 `segmentHashes.identity`） |
| 4 | `MemoryBody` + `WhyPanel` | `apps/web/src/components/MemoryBody.tsx`、`WhyPanel.tsx` | `MemoryBody` 移除 `persona` 块映射与底部文案；`WhyPanel` L3 列表不含 `persona` 并正确渲染禁用/超限态 |
| 5 | `buildMemoryTools` | `apps/server/src/core/tools.ts`、`turn.ts:547` | `memory_rethink` 的 `block.enum` 与描述仅涵盖 `relation`/`rules`，由 `turn.ts` 每轮动态组装 |
| 6 | 四大快照与参考文档 | `scripts/fixtures/routes-snapshot.json`、`settings-decls.json`、`docs/reference/CONFIG.md`、`TOOL-PROMPTS.md` | 同步新增 `core-limits` 路由与配置项、摘除 `PERSONA_LIMIT` 声明、刷新 `memory_rethink` 描述原文 |

---

### 3.2 可调上限配置、`8,000` 硬顶、`0` 禁用与降限存量护栏

#### 1) 存储结构、唯一校验源与并发原子事务（新增 `apps/server/src/core/core-limits.ts`）

沿用 `core/limits.ts` 与 `core/budgets.ts` 范式，持久化于 `settings['memory.core_limits']`（JSON 串，零 DDL；同 JSON 内维护单调递增 `version`，未配置时默认 `0`）：

```ts
export interface CoreLimits {
  persona: number;  // 范围 1..4000，默认 800
  relation: number; // 范围 0..4000，默认 2500（0 = 禁用）
  rules: number;    // 范围 0..4000，默认 1500（0 = 禁用）
}
export interface CoreLimitsRecord extends CoreLimits {
  version: number;  // 单调递增版本号，初始 0
}
export const CORE_LIMIT_DEFAULTS: CoreLimits = { persona: 800, relation: 2500, rules: 1500 };
export const CORE_LIMIT_TOTAL_MAX = 8000;
export const CORE_LIMIT_SINGLE_MAX = 4000;
export const PERSONA_LIMIT_MIN = 1;
```

- **纯函数校验 `validateCoreLimits(input)`**（唯一服务端校验源，任何一条不满足整体返 `400`，绝不静默夹取或部分落库）：
  1. 三项均为有限非负整数（`Number.isInteger`）；
  2. `persona` 须在 `[1, 4000]`（实查 `agents.ts:141` 创建托管 Agent 仅要求 `!b.persona` 非空，技术下限为 `1`、禁设 `0`；是否额外加产品防误设下限留 §6 #5）；
  3. `relation`、`rules` 须在 `[0, 4000]`；
  4. 合计硬顶：`persona + relation + rules <= 8000`（报错明示当前合计与 `8000` 配置预算上限）。
- **并发部分更新原子事务 `updateCoreLimits(patch, opts?: { expectedVersion?: number })`**：
  - 整个「`BEGIN IMMEDIATE` → 读取当前 `settings['memory.core_limits']`（无则取默认与 `version: 0`）→ 若传入 `expectedVersion !== undefined && expectedVersion !== current.version` 则 `ROLLBACK` 并返 `409 VERSION_CONFLICT`（附 `currentVersion` 与当前 `limits`）→ 合并 `patch`（或 `reset: true` 时置为 `CORE_LIMIT_DEFAULTS`）→ `validateCoreLimits(merged)` → 写回 `{ ...merged, version: current.version + 1 }` → `COMMIT`」在**单个 SQLite 事务内原子执行**，彻底消灭两个管理员并发部分更新合写超 `8000` 的竞态。
- **读取容错 `readCoreLimits()` / `readCoreLimitsRecord()`**：未配置或 JSON 损坏时安全回落 `CORE_LIMIT_DEFAULTS` 与 `version: 0`；每轮 `assemble()` / `buildMemoryTools()` / 写接口均现读，**改完下一轮立即生效，无需重启**。
- **`coreLimit(key: CoreLimitKey)`**：改为委托 `readCoreLimits()[key]`，让 `agents.ts:151,248` 与 `writeCoreBlock` 共享唯一事实源。

#### 2) 单块设为 `0`（禁用态）语义

仅适用于 `relation` / `rules`：

- **上下文注入**：`renderCoreBlocks()` 跳过 `limit === 0` 的块，不向模型暴露；
- **写入拦截**：`writeCoreBlock()` 与 `memory_rethink` 返回 `{ ok: false, error: 'L3 块 ${block} 已禁用（上限为 0），无法写入' }`（用户经 `PUT /memories/core/:block` 也同样 `400` 拒绝，避免写入看不见的数据）；
- **数据无损保留**：设为 `0` **绝不删除** `memories` 行与 `memory_revisions` 历史；UI 在 `MemoryBody` 显示「已禁用」徽标与既有只读内容（若有），将上限调回 `> 0` 后存量立即恢复注入与可编辑；
- **回滚仍受限**：禁用态下 `rollbackCoreBlock()` 同样拒绝（避免在禁用时修改内容），调回 `> 0` 后可照常回滚。

#### 3) 调小上限后的超长存量护栏（含 `8,000` 硬顶例外态声明）

> **`8,000` 硬顶口径明确声明**：`persona + relation + rules <= 8,000` 约束的是**配置预算与所有新建/修改写入**。调小上限后未压缩存量完整注入是**刻意保留的例外态**（宁可短暂超配置预算也不静默丢记忆），系统不承诺任意时刻实际 prompt 注入总量绝对 `<= 8,000`；一旦下次编辑或 `memory_rethink` 重写即强制收敛回新上限内（口径拍板见 §6 #1）。

若用户先将 `relation` 设为 `3500` 并写入 `3000` 字，随后调小上限为 `2000`（或对 `persona` 同样操作）：

1. **读时不截断、注入不丢失**：`readCoreBlocks()` 与 `## 人设` 均原样返回完整 `3000` 字并照常完整注入上下文，绝不做静默 `.slice()` 丢数据；
2. **UI 显式标红**：`MemoryBody` 与 `AgentProfileForm` 展示红色计数 `3000 / 2000 字（已超限 1000 字，下次保存需压缩至 2000 字以内）`，`WhyPanel` 的 L3 进度条封顶 100% 并标红超限；
3. **写时严格拦闸**：下次用户编辑保存（`PUT /api/agents/:id` / `PUT /api/agents/:id/memories/core/:block`）或 Agent 调用 `memory_rethink`，必须将全文压回 `<= 新上限` 才放行，否则整块拒绝并保留原文不动；
4. **特例——仅改 Agent 其他字段不误伤超长人设（基于 `agents.ts` 实查的精确比对规则）**：实查 `agents.ts:152,180,241,269` 与 `repo.ts:193,219-236` 确认 `agents.persona` 创建与更新均**原样存库、不做 `.trim()`**。当前 `agents.ts:247` 只要请求体含 `typeof patch.persona === 'string'` 即触发拦截，且 `beforeAgent = getAgent(req.params.id)` 位于 `L267` 之后；改造为将 `beforeAgent` 前移至 `L247` 之前（不存在直接返 `404`），仅做换行符归一化 `normEol = (s: string) => s.replace(/\r\n/g, '\n')`（**不做 `.trim()`**，避免误把有意增删空格判为未改，也防止存量含尾随空格时前端误判）：
   - 当 `normEol(patch.persona) === normEol(beforeAgent.persona)` 时视为「未修改人设」，跳过超限校验并 `delete patch.persona` 避免无意义覆写，确保用户可正常修改模型/头像/昵称；
   - 只要 `normEol(patch.persona) !== normEol(beforeAgent.persona)`，即严格校验 `patch.persona.length <= coreLimit('persona')`；前端 `AgentsTab.tsx` 复用同一 `normEol` 比对函数保持前后端口径 100% 一致。

---

### 3.3 防重组合拳（Prompt 骨架验算 + 排除双重回灌 + 写入后软去重）

#### 1) 改写 `## 你的长期记忆` 与 `SKELETON_MAX_CHARS = 1280` 精确验算

修改 `apps/server/src/core/context.ts:531-537` 的 `memoryRules`：删除第 5 行催写句「空着就用 `memory_rethink` 写一版」，改为明确正负向分工与「没有就留空、不复述人设与资料卡」：

```ts
const memoryRules = [
  '## 你的长期记忆',
  '它比这一轮对话活得久。按下面两类记，别自我审查：',
  '- **该记**：偏好/雷区/口头禅、群里的共识与不同观点、跨天的近况（这周在赶论文）、约定与梗（蒸馏成「谁 + 什么事」，如「阿明怕香菜」）、你给自己定的规矩 —— 新事直接 `memory_insert`，改旧事才先 `memory_search`。',
  '- **别记**：读了哪个文件、调了什么工具、任务第几步、把这一轮原文整段贴进去、一次就过气的状态（刚查了天气）—— 这些是流水账；值得留的那句蒸馏成一句再记。',
  '- `relation`（关系沉淀）与 `rules`（纠偏守则）是 L3 核心块，**只有你自己能写**：随手记的进 L2，只有沉淀出长期默契或被明确纠偏后的约束，才用 `memory_rethink` 写入；没有就留空，不复述「## 人设」与用户资料卡已有内容。',
].join('\n');
```

**精确字数验算（UTF-16 `.length`）**：
- 行 1：`9` 字；行 2：`24` 字；行 3：`127` 字；行 4：`80` 字；行 5：`133` 字；4 个换行符：`4` 字 → 新 `memoryRules` 合计 **`377` 字**（旧版 `322` 字，净增 `+55` 字）。
- 既有 `rules` 段（`context.ts:456-516`）：最坏群聊（含 `publishLine` 约 70 字 + 群聊机制两句 + `[pass]` 行）约 **`680` 字**；私聊约 `465` 字。
- 新骨架总计（`memory + rules`）：最坏群聊约 **`1057` 字**，距 `SKELETON_MAX_CHARS = 1280` 仍有 **`223` 字**安全余量，`skeletonDropped` 恒为 `0`。

#### 2) `renderCoreBlocks()` 空块/禁用块不注入（`context.ts:150-160`）

- 过滤条件改为：`readCoreBlocks(agent).filter((b) => !b.disabled && b.text.trim().length > 0)`；
- 当过滤后为空（两块均为空或均被禁用），直接返回 `''`，`buildStatic()` 末端的 `.filter((s) => s.text)` 自动省略整段 `<memory_blocks>`，消除模型看到 `（空）` 占位后被迫“填空抄人设”的诱因。

#### 3) `searchSegment()` 排除 `L3_core`（`memory.ts:758-897` + `context.ts:864-876`）

- `retrieve()` 的 `opts` 新增可选参数 `excludeTiers?: MemoryTier[]`：
  - 在 `runFts`（`memory.ts:791`）、`runLike`（`memory.ts:823`）与标签扫描（`memory.ts:874`）三条 SQL 路径统一追加 `tier NOT IN (...)`（当 `excludeTiers?.length > 0` 时）；
- `context.ts:872` 的 `searchSegment()` 改为 `retrieve('agent', agent.id, query, { limit: 6, excludeTiers: ['L3_core'] })`，彻底堵死「顶部 `<memory_blocks>` + 尾部 `## 相关记忆`」双重注入；
- **保留其他调用方不变**：`tools.ts:134`（`memory_search`）与 `routes/agents.ts:647`（`GET /api/agents/:id/memories/search` 供记忆抽屉「召回测试」与 `accept-dbatch.mjs` 验证 L3 FTS）均不传 `excludeTiers`，保持既有人机检索能力。

#### 4) 写入成功后轻量软去重提示（纯函数 + 3 组手算验证）

在 `apps/server/src/core/memory.ts`（或独立纯函数模块）新增 `checkCoreDedupe(text: string, sources: { persona?: string; userBio?: string })`：

- **规范化 `norm(s)`**：移除空白与中英文常见标点，ASCII 转小写；
- **分句**：按 `[\n。！？；;]+` 切分候选 `text`，仅检测 `norm(c).length >= 6` 的句子（过滤短词/称呼防误报）；
- **单向字符 trigram 含入率**：对每个长度 `>= 6` 的参考源 $r \in \{\text{persona}, \text{userBio}\}$ 计算：
  $$\text{score}(c, r) = \frac{|T(\text{norm}(c)) \cap T(\text{norm}(r))|}{|T(\text{norm}(c))|}$$
  其中 $T(s) = \{ s[i..i+3] \mid 0 \le i \le |s|-3 \}$ 为去重三元组集合；
- **触发阈值（工程默认常量）**：`score >= 0.55` 且句长 `>= 6` 字记为命中，取分数最高的前 3 条组成 `dedupeWarning: { message, hits: { source: 'persona' | 'user_bio'; snippet: string; score: number }[] }`；
- **精确数据来源（群聊与私聊 100% 一致）**：实查 `apps/server/src/core/context.ts:10,413,539,723-730`，`userSection(me)` 在群聊与私聊中均统一调用 `readUserProfile()`（`apps/server/src/core/user.ts:45`，读全局唯一 `settings['user.profile']`）并注入 `me.bio.trim()`（不区分 `chat.kind`）。因此 `apps/server/src/core/tools.ts:318-341`（`case 'memory_rethink'`）直接导入 `readUserProfile`，传入 `{ persona: agent.persona, userBio: readUserProfile().bio.trim() }`，与 prompt 注入源完全对齐；
- **调用时机**：仅在 `runMemoryTool('memory_rethink')` **写入落盘成功（`r.ok === true`）之后**执行，将 `dedupeWarning` 附加到成功回执 `result` 中（`{ ok: true, block, chars, dedupeWarning? }`）。**绝不阻断写入**，避免模型立刻重复调用烧 token。

**3 组样例手算验证**：

| 样例 | 参考源（`persona` / `userBio`） | 待写入 `text` | 关键计算过程 | 结论 |
|---|---|---|---|---|
| **① 明显抄人设** | `persona`: `"你说话毒舌但热心，喜欢用短句吐槽，绝不写长篇大论。"`（`norm` 22 字） | `"保持说话毒舌但热心，用短句吐槽，不写长篇大论。"`（`norm` 20 字，18 个互异 trigram） | 命中 12 个：`说话毒 / 话毒舌 / 毒舌但 / 舌但热 / 但热心 / 用短句 / 短句吐 / 句吐槽 / 不写长 / 写长篇 / 长篇大 / 篇大论`；未命中 6 个：`保持说 / 持说话 / 热心用 / 心用短 / 吐槽不 / 槽不写`。$12/18 = 0.67 \ge 0.55$ | **命中警告**（`source:'persona', score:0.67`），写入仍 `ok:true` |
| **② 正常引用人名与项目名** | `persona` 同上；`userBio`: `"阿明，负责 PodChat 后端开发，作息偏晚。"`（`norm` 19 字） | `"和阿明约定评审 PodChat 改动时先给结论再贴代码。"`（`norm` 25 字，23 个互异 trigram） | 对 `persona` 命中 `0/23 = 0.00`；对 `userBio` 仅命中 `pod / odc / dch / cha / hat` 共 5 个，$5/23 = 0.217 \approx 0.22 < 0.55$ | **不误报**（`dedupeWarning` 不返回） |
| **③ 空人设 / 极短资料** | `persona`: `"测试用。"`（`norm` 3 字 `< 6`）；`userBio`: `""` | `"以后输出表格不超过 5 列。"` | 两个参考源均 `< 6` 字，直接跳过 | **跳过**（返回 `null`，无警告） |

---

### 3.4 动态工具描述、缓存稳定性与两笔历史小债修复

#### 1) `buildMemoryTools(limits)` 与 21 工具守卫（`apps/server/src/core/tools.ts` + `turn.ts`）

- 新增 `export function buildMemoryTools(limits: CoreLimits = readCoreLimits()): ToolSchema[]`，保留 `export const MEMORY_TOOLS: ToolSchema[] = buildMemoryTools(CORE_LIMIT_DEFAULTS)` 兼容静态导入与基线测试；
- **穿透真实 `turn.ts` 工具组装链路**：实查 `apps/server/src/core/turn.ts:547-584` 与 `apps/server/src/core/turn/tool-loop.ts:206`，`turn.ts:547` 将静态 `MEMORY_TOOLS` 替换为 `buildMemoryTools()`，经 `allTools`（L583）→ `toolsForNative`（L584）→ `loopDeps.toolsForNative`（L631）直传 `adapter.stream({ tools: toolsForNative })`（`tool-loop.ts:206`）。为确保验收不假绿，`turn.ts` 将 L546-584 抽为可导出纯组装入口 `buildTurnTools(...)` 并由 `runTurn` 直接调用，且 §5 `D-01`/`D-02` 穿透真实 turn/provider 链路校验 `req.tools`（配置不变时生成字节级恒定字符串，零 Prompt Cache 抖动）；
- `memory_rethink` 描述与参数规则（控制默认描述总增量约 `+40` 字，**两块启用 / 单块禁用 / 两块全禁用三种状态下 21 工具总描述均 `< 2600` 字**）：
  - **两块均启用**：`block.enum = ['relation', 'rules']`，描述写明：`整块重写 L3 核心块（非追加）：relation（关系沉淀：动态称呼/约定/梗/雷区，上限 ${limits.relation} 字）与 rules（纠偏守则：被明确纠正后的长期行为约束，上限 ${limits.rules} 字）。勿复述人设或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。`
  - **单块禁用**：`block.enum` 仅列启用块，描述注明另一块已禁用（上限为 0）；
  - **两块全禁用**：保留 `memory_rethink` 在工具数组中且 `block.enum = ['relation', 'rules']`（避免空 `enum: []` 引发上游 Provider 400），描述改为 `当前 L3 核心块（relation / rules）均已禁用（上限为 0），本工具暂不可写入。`，实际调用由 `writeCoreBlock()` 返回明确禁用错误。

#### 2) 两笔历史小债同批修复

1. **`rollbackCoreBlock()` 事务原子化与 FTS 同步**（`apps/server/src/core/memory.ts:271-290`）：将**禁用态检查（`readCoreLimits()[block] === 0`）+ 读取目标行与最新 revision + `INSERT INTO memory_revisions` + `UPDATE memories` + `DELETE FROM memories_fts` + `INSERT INTO memories_fts`**（tags 为 `['core', block].join(' ')`）全部包入同一个 SQLite **`BEGIN IMMEDIATE ... COMMIT`** 事务内（异常自动 `ROLLBACK`），彻底杜绝半截失败导致正文与 FTS 撕裂或残留旧索引。
2. **`memory_rethink` 广播层级修正**（`apps/server/src/core/turn/tool-loop.ts:479`）：将 `layer: isWebTool(o.name) ? 'web' : 'L2'` 改为 `layer: isWebTool(o.name) ? 'web' : o.name === 'memory_rethink' ? 'L3' : 'L2'`，让 WS `memory_op` 事件与日志准确反映 L3 变更。

---

### 3.5 API 与前端 UI 改造

#### 1) 新增与调整 API（`apps/server/src/api/routes/system.ts` & `agents.ts`）

- **新增 `GET /api/memory/core-limits`**（`routes/system.ts`，紧邻 `GET/PUT /api/limits`）：
  - 返回 `{ limits: CoreLimits, version: number, defaults: CORE_LIMIT_DEFAULTS, totalMax: 8000, singleMax: 4000, personaMin: 1 }`。
- **新增 `PUT /api/memory/core-limits`**（`routes/system.ts`）：
  - 入参支持 `{ persona?: number, relation?: number, rules?: number, expectedVersion?: number }` 或 `{ reset: true, expectedVersion?: number }`（一键恢复默认 `800 / 2500 / 1500`）；经 `updateCoreLimits()` 在 SQLite `BEGIN IMMEDIATE` 单事务内原子合并校验；校验不通过返 `400 { error }`、版本冲突返 `409 { error, code: 'VERSION_CONFLICT', currentVersion, limits }`，成功返 `200 { ok: true, limits, version }`。
- **扩展 `GET /api/bootstrap`**（`routes/system.ts:256-286`）：
  - 新增 `coreLimits: CoreLimits` 与 `coreLimitsVersion: number`，供前端 store 全局消费（避免 `AgentProfileForm` 与 `AgentsTab` 各自重复拉取）。
- **收口 `GET /api/agents/:id/memories/core`**（`routes/agents.ts:585-593`）：
  - 仅返回 L3 两块（`relation` / `rules`），每块附带 `{ block, owner, text, limit, disabled, overLimit, description }`，不再包含 `persona`。
- **退场 `PUT /api/agents/:id/memories/core/persona`**（`routes/agents.ts:606-616`）：
  - 返回 `400 { error: 'persona 已归属 Agent 人设字段，请改用 PUT /api/agents/:id 修改' }`（对齐 `v0.11` 删 `user` 块策略；保留薄代理的备选方案见 §6 #4）。
- **细化 `PUT /api/agents/:id` 人设上限校验**（`routes/agents.ts:247-269`）：
  - 将 `beforeAgent = getAgent(req.params.id)` 前移至 `L247` 之前（不存在直接返 `404`）；仅当 `typeof patch.persona === 'string' && normEol(patch.persona) !== normEol(beforeAgent.persona)` 且 `patch.persona.length > coreLimit('persona')` 时返 `400`（未改时 `delete patch.persona` 放行其他字段保存）。

#### 2) 前端 UI 改造

| 文件 | 改动要点 |
|---|---|
| `apps/web/src/lib/corelimits.ts`（新增纯函数模块） | 封装三项合法性/合计 `<= 8000` 校验、单块状态（`disabled` / `overLimit` / 超出字数）、`normEol` 人设变更判定与「是否允许保存」逻辑，供 `CoreLimitsCard` / `AgentsTab` / `AgentProfileForm` 共享并直接做行为级单测 |
| `apps/web/src/lib/api.ts` & `store.ts` | 新增 `api.coreLimits()` / `api.setCoreLimits()`；store 缓存 `coreLimits` 与 `coreLimitsVersion`（来自 `/api/bootstrap`），**保存成功后一律以服务端回包的 `limits` 与 `version` 覆盖本地 store**，不在本地重复计算合并结果；遇 `409 VERSION_CONFLICT` 用回包刷新本地并提示 |
| `apps/web/src/components/settings/shared.tsx` | 删除 `export const PERSONA_LIMIT = 800` 硬常量 |
| `apps/web/src/components/settings/LimitsCards.tsx` & `AgentsTab.tsx` | 新增 `CoreLimitsCard` 置于 `AgentsTab` 顶部（紧邻 `GlobalLimitsCard` / `ToolBudgetCard`）：3 项数字输入（人设 `1~4000`、关系沉淀 `0~4000`、纠偏守则 `0~4000`）、实时合计条 `当前合计 X / 8000 字`（超 `8000` 或单项越界标红并禁用保存）、L3 填 `0` 禁用说明、「恢复默认」按钮；`AgentsTab.tsx:356` 改用 `corelimits.ts` + store 动态 `coreLimits.persona`，仅在人设经 `normEol` 判定有改动且超限时拦截 |
| `apps/web/src/components/settings/agents/AgentProfileForm.tsx` | 接收动态 `personaLimit`，文案由 `（L3 persona 块上限）` 改为 `（人设字数上限）`；存量超限时标红提示「当前超限 N 字，编辑人设保存需压缩至上限内」；未改人设允许保存其他字段 |
| `apps/web/src/components/MemoryBody.tsx` | `BLOCK_LABEL` 移除 `persona`，更新为 `relation（关系沉淀）` 与 `rules（纠偏守则）`；底部注释删去 `persona` 句；`b.disabled` 时显示「已禁用（保留存量，调回 >0 恢复）」且隐藏编辑/回滚按钮；`b.overLimit` 时红色高亮 `当前 / 上限` 与超限提示 |
| `apps/web/src/components/WhyPanel.tsx` & `context.ts:1248-1254` | `why.tiers.l3` 仅含 `relation` / `rules`（`persona` 已归属 `segments.static`「静态段（人设 + L3）」与 `segmentHashes.identity`）；`WhyPanel` 对 `limit === 0` 显示「已禁用」徽标（防 `0/0` 困惑），对 `chars > limit` 标红超限 |

---

### 3.6 既有测试、路由快照与文档守卫同步

#### 1) 快照与参考文档同步清单

1. `scripts/fixtures/routes-snapshot.json`：`system` 域新增 `GET /api/memory/core-limits` 与 `PUT /api/memory/core-limits`，总路由数 `155 → 157`（若紧接 `v1.20.1` 则为 `156 → 158`）。
2. `scripts/gen-config-doc.mjs` + `scripts/accept-config-doc.mjs`（§⑧ `expected`）+ 重新生成 `docs/reference/CONFIG.md`：补入 `memory.core_limits`（默认值 `{"persona":800,"relation":2500,"rules":1500}`、范围说明与真源位置）。
3. `docs/reference/TOOL-PROMPTS.md`：同步更新 `memory_rethink` 描述原文。
4. `scripts/fixtures/settings-decls.json`（守卫 `accept-settings-split.mjs` 与 `accept-image-gen.mjs:1699`）：移除 `PERSONA_LIMIT` 声明，新增 `CoreLimitsCard` 声明。

#### 2) 受影响既有验收脚本同步表

| 脚本 | 既有绑定断言（精确行号） | `v1.20.2` 同步方式 |
|---|---|---|
| `scripts/accept-memory-rethink.mjs` | L52-55 读 `CORE_BLOCKS` 验 `persona:800` | B1 改为验 `CORE_LIMIT_DEFAULTS.persona === 800`（`CORE_BLOCKS` 仅验 `relation:2500` / `rules:1500`）；A 组继续验默认描述含 `2500`/`1500`/`超限报错`/`不是截断` |
| `scripts/accept-memory-rules.mjs` | L112 验静态段含 `空着`+`memory_rethink`；L192 验 `blocks.length === 3` | L112 翻转阴性断言（删去催写句、含「不复述」防重指引）；L192 改为 `blocks.length === 2`（`relation` / `rules`） |
| `scripts/accept-p2a.mjs` | L119-120 / L173 / L196-204 经 `/memories/core/persona` 读写 `persona` | L119-120 验 `PUT /memories/core/persona` 返 `400`；L173/196-204 改为经 `GET/PUT /api/agents/:id` 验证 `persona` 未被 agent 改动且用户可正常更新 |
| `scripts/accept-user-profile.mjs` | L219-225 验 `core` 接口返回 3 块且含 `persona:800` | 改为验 `core` 接口返回 2 块（`relation:2500` / `rules:1500`）且不含 `persona` |
| `scripts/accept-interactions.mjs` | L222 验 `why.tiers.l3.length === 3`；L225 验 `l3` 中 `persona.chars > 0` | 改为验 `why.tiers.l3.length === 2`（仅 `relation`/`rules`）且不含 `persona` |
| `scripts/accept-route-split.mjs` | 比对 `routes-snapshot.json` | 随快照更新自动通过 |
| `scripts/accept-settings-split.mjs` / `accept-image-gen.mjs` | 比对 `settings-decls.json`（及 21 工具基线） | 随 `settings-decls.json` 同步自动通过；21 工具 `< 2600` 持续守绿 |
| `scripts/accept-memfix.mjs` / `accept-dbatch.mjs` | 仅操作 `rules` 块与 `/memories/search` | 零破坏，直接全绿 |

---

### 3.7 施工两刀切法与唯一校验源

- **第一刀（服务端纯函数唯一校验源 + 垂直切片 + 专项验收 A–D 组）**：先落 `apps/server/src/core/core-limits.ts`（校验、事务合并、版本控制唯一源），再依次落 `memory.ts` / `context.ts` / `tools.ts` / `turn.ts` / `tool-loop.ts` / `routes/system.ts` / `routes/agents.ts`，跑通 `scripts/accept-l3-memory-reorg.mjs` A–D 组全部硬断言。
- **第二刀（前端纯函数与 UI + 快照/文档/全仓回归）**：先落 `apps/web/src/lib/corelimits.ts`（前端纯函数校验源）与 UI 接入（`api.ts` / `store.ts` / `LimitsCards.tsx` / `AgentsTab.tsx` / `AgentProfileForm.tsx` / `MemoryBody.tsx` / `WhyPanel.tsx`），同步 §3.6 四大快照/参考文档与 8 套既有验收脚本，跑通 `E-01`/`E-02` 与 `accept-all` 全绿。

---

## 4. 迁移 / 回滚

### 迁移

- **零 Schema 迁移**：维持 `schema_version = 15`，老库直接启动；未写过 `settings['memory.core_limits']` 时默认读取 `{ persona: 800, relation: 2500, rules: 1500 }`，与既有行为无缝衔接。
- **存量数据无损**：`agents.persona` 与 `memories` 表中所有 `L3_core`（`relation` / `rules`）及 `memory_revisions` 原封不动。

### 回滚边界（诚实声明）

- **场景 A（未调大过任何上限，或存量仍 `<= 800 / 2500 / 1500`）**：可直接回退二进制至 `v1.20.0`（或 `v1.20.1`），`settings['memory.core_limits']` 会被旧版静默忽略，零数据损坏。
- **场景 B（已在 `v1.20.2` 调大上限并写入超过旧硬顶 `800 / 2500 / 1500` 的内容）**：**不可承诺无副作用降级**——
  1. 回退后旧版 `readCoreBlocks()`（`memory.ts:127`）会对 `> 800` 字的 `persona` 执行静默 `.slice(0, 800)`，导致抽屉截断显示、用户一保存即永久切掉尾巴；
  2. 回退后 `> 2500` 的 `relation` 或 `> 1500` 的 `rules` 虽仍会被旧版注入，但任何后续编辑或 `memory_rethink` 均会被旧硬顶拒绝，必须先手动压缩或连同 DB 备份回滚；
  3. 回退前建议先将 `memory.core_limits` 恢复默认并把超限内容压回旧上限内，或采用前滚修复策略。

---

## 5. 验收标准

新增独立验收套件 `scripts/accept-l3-memory-reorg.mjs`（**20 项硬断言**，每项均具可失败判据），并全量通过受影响既有套件与 `accept-all`：

| 编号 | 分组 | 硬断言内容 | 坏了什么会红 |
|---|---|---|---|
| `A-01` | 分类与剥离 | `GET /api/agents/:id/memories/core` 仅返回 `relation` / `rules` 2 块，不含 `persona` | `persona` 仍残留在 L3 列表 |
| `A-02` | 分类与剥离 | `PUT /api/agents/:id/memories/core/persona` 返 `400` 且 `agents.persona` 原文不变 | 废弃入口仍接受写入或静默改库 |
| `A-03` | 分类与剥离 | `assemble()` 产出的 `why.tiers.l3` 仅含 `relation` / `rules` 2 项，不含 `persona` | `WhyPanel` 数据源仍混入 `persona` |
| `A-04` | 分类与剥离 | `renderCoreBlocks()` 对两块全空返回 `''`，静态段不含 `<memory_blocks>`；写 1 块后仅渲染该非空块 | 空块仍输出 `（空）` 占位诱发模型填空 |
| `B-01` | 可调上限与护栏 | `GET /api/memory/core-limits` 默认返回 `{800, 2500, 1500}`、`version:0`、`totalMax=8000`、`personaMin=1`；`/api/bootstrap` 同步透出 `coreLimits` 与 `coreLimitsVersion` | 默认值漂移或 bootstrap 漏透出 |
| `B-02` | 可调上限与护栏 | `PUT /api/memory/core-limits` 拒绝合计 `> 8000`、单项 `> 4000`、`persona < 1`、负数/小数（均 `400`）；**部分字段更新（如仅传 `{ relation: 4000 }`）触发超 `8000` 或越界失败后，三项原配置与 `version` 完整不变**；传过期 `expectedVersion` 返 `409 VERSION_CONFLICT` 且原配置不变 | 越界配置写入、部分更新原子性破损或并发版本冲突漏拦 |
| `B-03` | 可调上限与护栏 | 合法调大（如 `persona:1200, relation:3000, rules:2000`）后 `version` 递增且立刻允许写入 `1000` 字人设与 `2800` 字 `relation` | 校验路径仍读旧硬常量未走动态配置 |
| `B-04` | 可调上限与护栏 | **单块隔离**：仅禁用一块（`rules: 0, relation: 2500`）时 `rules` 不注入且写/回滚拒错，而 `relation` 照常注入与可写；两块均设 `0` 后 DB 存量与 revisions 完好，调回 `> 0` 立即恢复注入 | 设 `0` 误伤另一块、误删存量或恢复失效 |
| `B-05` | 可调上限与护栏 | 降限造成存量超长后：`readCoreBlocks()` 与 `assemble()` 均完整返回不截断、`overLimit=true`；改人设（含增删空格）超限被拒，仅改 Agent 昵称（传原样 `persona` 或仅 `\r\n` 差异）放行；压回新上限内保存成功 | 读时静默截断丢数据，或降限卡死修改其他字段 |
| `C-01` | 防重组合拳 | 静态段 `## 你的长期记忆` 已删催写句、含防重指引，且群聊最坏 `skeletonChars < 1280` 且 `skeletonDropped === 0` | 骨架膨胀触发截断或旧催写句残留 |
| `C-02` | 防重组合拳 | **正反双证 + 三路全覆**：预置含专属高匹配词（FTS）、2 字短词（逼出 LIKE）与专属 tag 的 `L3_core` + `L2` fixture；先正验不传 `excludeTiers`（及 `GET /memories/search`）时 FTS / LIKE / tags 三路均命中该 `L3_core`，再反验 `searchSegment()`（`excludeTiers:['L3_core']`）三路均返回 `0` 条 `L3_core` 且正常返回 `L2` | 任一召回路径漏过滤 `L3_core`，或测试空打假绿、误伤调试检索 |
| `C-03` | 防重组合拳 | `checkCoreDedupe` 样例 ①（抄人设，12/18=0.67）命中 `persona` 警告，且 `memory_rethink` 返回 `ok:true` + `dedupeWarning` 并成功落盘 | 软去重漏报，或误做成硬拒阻断落盘 |
| `C-04` | 防重组合拳 | `checkCoreDedupe` 样例 ②（正常引用人名与项目名，5/23=0.22）返回 `null` 不误报 | 阈值过严导致正常关系沉淀频繁误报 |
| `C-05` | 防重组合拳 | `checkCoreDedupe` 样例 ③（空人设 / 短于 6 字参考源）跳过不报错且返回 `null` | 空源除零 `NaN` 或短串误触发 |
| `D-01` | 工具与小债 | **穿透 `turn.ts` 真实链路**：经 mock provider 捕获 `turn.ts` → `tool-loop.ts:206` 实发 `req.tools`（或直测 `turn.ts` 导出的真实工具组装入口 `buildTurnTools`），实测调用 `PUT /api/memory/core-limits` 前后下一轮上游收到的 `memory_rethink` 描述与 `block.enum` 真实变更，且同配置连续两轮逐字节一致 | `turn.ts` 仍引静态 `MEMORY_TOOLS` 假绿，或破坏 Prompt Cache |
| `D-02` | 工具与小债 | **三态基线守卫**：穿透 `turn.ts` 真实工具组装在「两块启用 / 单块禁用 / 两块全禁用」三种状态下均保持 **21 工具**且总描述字数均 **`< 2600`**；两块全禁用时 `block.enum` 非空且执行 `memory_rethink` 返回明确禁用错误 | 任一启用态破坏 21 工具/`2600` 字基线或空 `enum` 触发 400 |
| `D-03` | 工具与小债 | `rollbackCoreBlock()` 在单事务内回滚后，经 FTS 检索可命中旧版词且不再命中被回滚的新词；禁用态下调用拒绝且正文/FTS 均不变 | 回滚未同步更新 `memories_fts` 或缺少事务/禁用态保护 |
| `D-04` | 工具与小债 | `tool-loop.ts` 执行 `memory_rethink` 广播的 `memory_op` 事件 `layer === 'L3'`（`memory_insert` 仍为 `'L2'`） | 广播层级仍硬编码为 `L2` |
| `E-01` | 前端纯函数与接线 | **行为级单测 + 最小接线闸**：实测 `apps/web/src/lib/corelimits.ts`（合法性/合计 `<= 8000` / `disabled` & `overLimit` / `normEol` 人设变更 / `canSave` 边界）全通过，辅以组件接线断言（`shared.tsx` 无 `PERSONA_LIMIT`、`MemoryBody.tsx` 无 `persona` 映射、`AgentsTab.tsx` 挂载 `CoreLimitsCard` 并引用 `corelimits.ts`） | 前端校验逻辑出错、残留旧硬常量或未接入配置卡片 |
| `E-02` | 全仓回归 | `accept-config-doc`、`accept-route-split`、`accept-settings-split`、`accept-ux-prompt` 与 §3.6 同步后的既有套件全绿 | 快照/文档/既有测试漂移 |

- **精确汇总对账**：`A(4) + B(5) + C(5) + D(4) + E(2) = 20 项`；相对 `v1.20.0` 基线（`164 套 5129 项`）净增 `+1 套 +20 项`（既有同步套件断言数不变时为 `165 套 5149 项`；若在 `v1.20.1` 之后实施则为 `166 套 5167 项`）。

---

## 6. 开放问题（待评审与六月拍板）

| # | 问题 | 备选方案 | 安全默认值 |
|---|---|---|---|
| 1 | **`8,000` 字硬顶口径**？ | A. 配置预算与新建/修改写入硬顶，允许降限后的存量例外完整注入并标红；B. 实际 prompt 注入绝对硬顶（超限时读时强裁至 `<= 8,000`） | **A（配置预算硬顶 + 降限存量完整注入例外）**，宁可短暂超预算也不静默截断丢记忆 |
| 2 | 是否新增第 3 个 L3 低频稳态块（如 `notes` / `projects`）？ | A. 维持 2 块（`relation` + `rules`）；B. 新增第 3 块并分摊 8,000 预算 | **A（维持 2 块）**，前置群 3/3 共识，零迁移且防退化为流水账垃圾桶 |
| 3 | 单块局部上限是否设为 `4,000` 字？ | A. 单块上限 `4,000`（总和 `<= 8,000`）；B. 不设单块局部顶，仅控总和 `<= 8,000` | **A（单块 `<= 4,000`）**，防止单块吃满 8,000 挤压另外两块 |
| 4 | `PUT /api/agents/:id/memories/core/persona` 退场方式？ | A. 直接返 `400` 引导改用 `PUT /api/agents/:id`（小咪/小嘎推荐，对齐 `v0.11` 删 `user` 块）；B. 保留薄兼容代理并标废弃（小白偏好） | **A（直接返 `400`）**，彻底收口单一写入路径 |
| 5 | `persona` 最小下限？ | A. `1` 字（与 `agents.ts:141` 建托管 Agent 仅要求非空的技术约束一致）；B. `100` 字（产品防误设下限） | **A（`1` 字）**，无武断魔数、技术自洽 |

---

## 7. 变更记录

- **v2（2026-12-29）**：吸收首轮三方评审（小白 / 小咪 / 小嘎）全部 5 项阻塞与 2 项结构建议，并补齐 3 处源码实查（`agents.ts:135-165,240-269` 原样存库不 `.trim()`、`context.ts:723-730` + `tools.ts:318-341` `readUserProfile()` 群聊/私聊同源、`turn.ts:547-584` → `tool-loop.ts:206` 工具组装链路）：① `PUT /api/memory/core-limits` 合入 SQLite `BEGIN IMMEDIATE` 原子事务并返回 `version`（支持 `expectedVersion` `409`），前端保存后一律以服务端回包覆盖 store；② 明确 `8,000` 为配置预算与写入硬顶、降限存量完整注入为明示例外态，新增 §6 #1 拍板；③ `rollbackCoreBlock()` 将禁用检查、正文更新、`memory_revisions` 与 `memories_fts` 删插合入同一 `BEGIN IMMEDIATE` 事务；④ §3.1 补齐 `persona` 剥离 6 处全链路收口核对表，修正 `persona` 下限由原 `100` 改为 `1`（保留 `1` vs `100` 于 §6 #5）；⑤ 升级 §5 `B-02`、`B-04`、`C-02`、`D-01`/`D-02`、`E-01` 弱断言（20 项精确对账）；⑥ 新增 §3.7「施工两刀切法与唯一校验源」；⑦ §6 收敛为 5 项拍板（移除原 `0.55 / 6 字` 软去重阈值项，降为工程默认常量）。同步发布 `DESIGN.md` 与 `DIFF-v2.md` 至 `data/files/shared/design-20261229-l3-memory/`。
- **v1（2026-12-29）**：依据前置群 `01MAZX8GPAPDMXB09YQ8WNGGQS` 3/3 共识与实查源码形成初稿，完成 `persona` 剥离、L3 两块重组、`8,000` 总控可调上限、`SKELETON_MAX_CHARS` 实算、trigram 软去重公式与 3 组手算验证、动态 21 工具守卫、两笔历史小债修复与 20 项验收清单；同步发布至 `data/files/shared/design-20261229-l3-memory/DESIGN.md` 待评审。
