# CHANGELOG · v1.22.1

> 发布日期：2026-12-30 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：快车道修复「刹车 1：`no_new_info`」首子轮跨轮误杀与自动接力外层循环未终止

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖，路由（164）、全局设置键（53）、设置页 UI 声明（56）与基础工具基线（21）均不变；针对 `v1.20.3` 评审群 18:01:34 发生的小白/小嘎被 `（本轮提前收束：no_new_info）` 误跳过事故，按方案 A 快车道完成 3 文件定点修复——`core/strategy.ts` 保持 `trigramJaccard`/`trigrams` 语义与签名不变，新增并导出 `NO_NEW_INFO_MIN_CHARS = 40`、`NO_NEW_INFO_JACCARD_THRESHOLD = 0.6` 与 `isNoNewInfoRepeat(prevText, nextText)`（双方去空白后均 `>= 40` 字且 Jaccard `> 0.6` 才判复读，短表态如「同意」「A. 全改对 / B. 无异议 / C. 能」永不误触）；`core/orchestrator.ts` 在 `runRound` 维护本轮内存表 `spokenTextsInRound`（按 `agent.id` 记录本轮已交付非空非 pass 正文，跨新消息自然清零），首子轮（`subRound === 1`）绝不触发 `no_new_info` 刹车且不连坐后续未发言成员，仅自动接力子轮（`subRound >= 2`）比对本轮已交付正文并在命中后 `skipRemaining(idx + 1, 'no_new_info')`（保留 `placeholder: true` 与 `（本轮提前收束：no_new_info）`）同时返回 `stopReason: 'no_new_info'`，外层 `runRound` 立即 `emit('turn_end', { reason: 'no_new_info' })` 并 `break` 彻底中止自动接力循环；`scripts/accept-brakes.mjs` 扩至 36/36 全绿（+12 项），全量 **168/168 套 / 5,232/5,232 项全绿**（465.0s，对账 0），`typecheck` 0 错、`build` 通过，本机线上服务已重启并跨命令复验常驻 `v1.22.1 / schema v16 / pid=115364 / locked=false`。**

---

## 六月原话 / 拍板记录

- 触发事故：排查 `v1.20.3` 评审群 18:01:34 小白/小嘎被 `（本轮提前收束：no_new_info）` 误跳过问题。
- 六月原话：「a快修吧」（拍板方案 A 快车道修复）。

---

## 一、逐项做法与边界

### 1. 复读判据收紧与短表态豁免（`apps/server/src/core/strategy.ts`，+15 行）

- 保持既有 `trigramJaccard` 与 `trigrams` 语义与函数签名不变，不破坏已有调用方与单测。
- 新增并导出 `NO_NEW_INFO_MIN_CHARS = 40`、`NO_NEW_INFO_JACCARD_THRESHOLD = 0.6` 与 `isNoNewInfoRepeat(prevText, nextText)`：仅当双方去除空白后字符数均 `>= 40` 字且 trigram Jaccard 相似度 `> 0.6` 时才判为复读，短表态（如「同意」「A. 全改对 / B. 无异议 / C. 能」）永不误触。

### 2. 本轮内存作用域与自动接力外层一停到底（`apps/server/src/core/orchestrator.ts`，+42/-13 行）

- **本轮内存表**：在 `runRound` 内维护 `spokenTextsInRound`（按 `agent.id` 记录本轮已交付的非空非 pass 正文），随新一轮消息自然清零，不再跨轮读取历史消息做复读比对。
- **首子轮免误杀**：首子轮（`subRound === 1`）绝不触发 `no_new_info` 刹车，也不连坐跳过后续尚未发言的成员。
- **自动接力精准收束与外层硬停**：仅自动接力子轮（`subRound >= 2`）将当前发言与 `spokenTextsInRound` 中同成员本轮已交付正文经 `isNoNewInfoRepeat` 比对；命中后调用 `skipRemaining(idx + 1, 'no_new_info')`（保留 `placeholder: true` 与 `（本轮提前收束：no_new_info）` 占位语义）并返回 `stopReason: 'no_new_info'`，外层 `runRound` 立即 `emit('turn_end', { reason: 'no_new_info' })` 并 `break` 彻底中止自动接力循环。
- **依赖清理**：移除 `orchestrator.ts` 中不再使用的 `lastAgentMessage` 与 `trigramJaccard` import；`repo.ts` 保留 `lastAgentMessage` 导出，保持既有 API 兼容。

### 3. 专项验收补齐（`scripts/accept-brakes.mjs`，+181 行，24 → 36 项）

- 新增第 ⑧ 节（+12 项），覆盖：
  - `isNoNewInfoRepeat` 40 字与 0.6 相似度边界；
  - 首子轮跨轮短文/长文均不误杀，且不连坐跳过后续成员；
  - 自动接力子轮短表态正常放行；
  - 自动接力子轮长段本轮复读触发收束占位，且外层 `turn_end(reason: 'no_new_info')` 一停到底不再续跑后续子轮。

---

## 二、验收与实测

- **基线变更**：`v1.22.0` 为 **168 套 / 5,220 项**；本版 `accept-brakes.mjs` 由 24 项扩至 **36 项**（+12），全量并发回归 **168/168 套 / 5,232/5,232 项全绿**（465.0s，对账 0）。
- **构建与静态检查**：
  - `npm run typecheck`：0 错；
  - `npm run build`：通过；
  - 路由（164）、全局设置键（53）、设置声明（56）、基础工具基线（21）与 schema（`v16`）均不变。
- **本地 `dist` 实测**：
  - 本机线上服务 `http://127.0.0.1:2333` 已重启并跨命令复验常驻 **`v1.22.1 / schema v16 / pid=115364 / locked=false`**。
- **未手测范围（如实登记）**：
  - 既有待手测项沿用登记：`v1.22.0` 浏览器视频/设置 UI 与真实上游 Gemini 直传、`v1.20.3` 推理活体收敛、`v1.20.2` `CoreLimitsCard`、`v1.20.1` 会话段删段、`v1.20.0` 真实生图、`v1.19.0` 便携首启解锁、`v1.18.0` DSH 宿主重启 B4。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，替换 `dist` 重启即可生效。
- **发布状态**：已打包签名（`backups\release\v1.22.1\`，zip `80,289,751 B / 3342 文件`，SHA256 `782c360da57c70f139682e3cd314853b09ed7c8452d0fc26b0f7184ec7228dbf`，签名与哈希校验通过，便携包验收 33/33）并发布 GitHub Release `v1.22.1`（只挂 zip）。
