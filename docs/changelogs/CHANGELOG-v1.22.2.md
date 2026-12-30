# CHANGELOG · v1.22.2

> 发布日期：2026-12-30 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：快车道根治多模型正文开头仿冒历史时间戳与双时间戳传染

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖，路由（164）、全局设置键（53）、设置页 UI 声明（56）、基础工具基线（21）与 `core/turn.ts`（1,295 行）均不变；针对 Kimi / GLM / Claude 三家模型均在回复开头模仿 `[YYYY-MM-DD HH:MM:SS → YYYY-MM-DD HH:MM:SS]` 等多种时间变体的问题，按六月拍板实施三层防线快车道 5 文件优化——`core/residue.ts` 保留 `createStreamResidueGuard` 与 `stripToolResidue` 不变，新增并导出 `stripLeadingPromptTimestamp` 与 O(1) 流式前置过滤器 `createLeadingTimestampFilter`（单段 64 字上限、普通正文首字 0 延迟直通、任意切片粒度与终态逐字符等价）；`core/context.ts` 扩展 `PROMPT_TIME_LEGEND` 提示并在 `formatPromptMessage` 对 `agent` 历史消息正文先剥前置假时间戳（不动 `user` 消息与 DB 存量），斩断 `[真时间] [假时间]` 双时间戳套娃传染全群；`core/turn/stream-hop.ts` 与 `core/turn.ts` 接入流式零闪现过滤、流结束 flush、每跳 `text-protocol` 解析前清洗及终态落库前幂等兜底，确保流式 delta、`spoken`、`spoken_breaks` 偏移与落库正文四处逐字一致；`scripts/accept-message-time.mjs` 扩至 23/23 全绿（18 → 23，+5 项 `#19~#23`），全量 **168/168 套 / 5,237/5,237 项全绿**（577.9s，对账 0），`typecheck` 0 错、`build` 通过，本机线上服务已重启并跨命令复验常驻 `v1.22.2 / schema v16 / pid=77316 / locked=false`。**

---

## 六月原话 / 拍板记录

- 触发问题：排查发现 Kimi / GLM / Claude 三家模型均会在回复正文开头模仿历史上下文里的 `[YYYY-MM-DD HH:MM:SS → YYYY-MM-DD HH:MM:SS]` 等时间变体，且旧污染消息回灌上下文后形成 `[真时间] [假时间]` 双时间戳套娃并继续传染全群。
- 六月原话：「不止小咪有这个问题，你看看怎么优化处理一下。小改动直接动手就行了」

---

## 一、逐项做法与边界

### 1. 开头仿冒时间戳剥离与 O(1) 流式前置过滤（`apps/server/src/core/residue.ts`，+203 行）

- 保留既有 `createStreamResidueGuard` 与 `stripToolResidue` 实现与签名不变。
- 新增并导出 `stripLeadingPromptTimestamp`：精准剥离正文开头仿冒历史时间戳，覆盖单时间、带秒范围、右半省略日期、省略秒、ASCII `->`、单/双换行与多层套娃；不误伤正文中间时间与 `[表情]`、`[pass]`、`[1]`、`[2026年]` 等非时间戳方括号内容。
- 新增并导出 O(1) 流式前置过滤器 `createLeadingTimestampFilter`：单段缓冲上限 64 字，普通正文首字 0 延迟直通，任意切片粒度流式输出与终态 `stripLeadingPromptTimestamp` 逐字符等价。

### 2. 图例明确禁仿与历史回灌斩断双时间戳传染（`apps/server/src/core/context.ts`，+7/-2 行）

- `PROMPT_TIME_LEGEND` 保留原有测试断言子串，并在末尾追加「这些时间戳由系统自动标注，回复正文不要自行输出。」。
- `formatPromptMessage` 对 `agent` 历史消息正文先剥离前置假时间戳，不修改 `user` 消息正文，也不改动数据库存量历史记录，斩断旧污染消息进入上下文形成 `[真时间] [假时间]` 双时间戳套娃并继续传染全群。

### 3. 流式零闪现、多跳偏移对齐与终态幂等兜底（`apps/server/src/core/turn/stream-hop.ts`，+18 行 & `apps/server/src/core/turn.ts`，+6/-5 行）

- `core/turn/stream-hop.ts` 接入 `createLeadingTimestampFilter` 实现流式零闪现过滤与流结束 flush，并在 `text-protocol` 解析前每跳对 `acc.text` 执行清洗，确保流式 delta、`spoken`、`spoken_breaks` 偏移与落库正文四处逐字一致。
- `core/turn.ts`（维持 `1,295` 行不变）在终态落库前再执行一次幂等兜底清洗。

### 4. 专项验收补齐（`scripts/accept-message-time.mjs`，+235 行，18 → 23 项）

- 新增 `#19~#23` 共 5 项断言，覆盖：
  - 全变体剥离与放行边界（正文中间时间与 `[表情]`/`[pass]`/`[1]`/`[2026年]` 不误伤）；
  - 流式跨切片逐字等价与普通正文首字 0 延迟直通；
  - `PROMPT_TIME_LEGEND` 更新与历史消息防双时间戳套娃；
  - 单/多跳 `runTurn` 端到端流式零闪现与 `spoken_breaks` 偏移对齐。

---

## 二、验收与实测

- **基线变更**：`v1.22.1` 为 **168 套 / 5,232 项**；本版 `accept-message-time.mjs` 由 18 项扩至 **23 项**（+5），全量并发回归 **168/168 套 / 5,237/5,237 项全绿**（577.9s，对账 0）。
- **构建与静态检查**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 路由（164）、全局设置键（53）、设置声明（56）、基础工具基线（21）、`core/turn.ts`（1,295 行）与 schema（`v16`）均不变。
- **本地 `dist` 实测**：
  - 本机线上服务 `http://127.0.0.1:2333` 已重启并跨命令复验常驻 **`v1.22.2 / schema v16 / pid=77316 / locked=false`**。
- **未手测范围（如实登记）**：
  - 既有待手测项沿用登记：`v1.22.0` 浏览器视频/设置 UI 与真实上游 Gemini 直传、`v1.20.3` 推理活体收敛、`v1.20.2` `CoreLimitsCard`、`v1.20.1` 会话段删段、`v1.20.0` 真实生图、`v1.19.0` 便携首启解锁、`v1.18.0` DSH 宿主重启 B4。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：已打包签名（`backups\release\v1.22.2\`，zip `80,293,779 B / 3342 文件`，SHA256 `215eef2f8fe619c779db083d3c2a17abaacde5d42a44942ad9d59787fa8bc9d8`，签名与哈希校验通过，便携包验收 33/33）并发布 GitHub Release `v1.22.2`（只挂 zip）。
