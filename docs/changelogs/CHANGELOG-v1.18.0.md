# CHANGELOG · v1.18.0

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（原 R5）—— 服务端事件驱动跨群聚合长轮询 + A5 防回声硬闸 + 独立日写限 + 独立插件仓 `dsh-podchat-ext 2.0.0`

---

## 一句话

**按六月拍板落地 PodChat 喊一下就在 DSH 起会话 / DSH 唤醒插件 2.0（DESIGN v5.1 定稿，小克/小白/小嘎 3 轮评审 3/3「能」、阻塞项 0；零 DB schema 变更、零新增 npm 依赖）：服务端新增 `core/atomic-store.ts`、`core/ext-msg-quota.ts`（独立日写限 `data/ext-msg-quota.json` 默认 500 条/日）、`core/ext-events.ts`（进程内外部终态事件总线）、`core/ext-wake.ts`（A5 防回声 4 道硬门、自 `@` 恒压制、外部↔外部默认关双门禁、有锚点群跨轮外部开轮 6 轮硬顶）与跨群聚合长轮询 `GET /api/ext/events/wait`，并将单群 `/wait` 重构为事件驱动且接入 8 并发上限；前端设置页同步补齐 `msgPerDay` 与 `allowExtToExtWake` 控件并标注 `mentionPassthrough` 预留说明；配套独立插件仓 `dsh-podchat-ext` 升至 `2.0.0`（已推送 `773abf8` / tag `v2.0.0`，105/105 selftest 全绿）；PodChat 新增 `accept-ext-events-wait` 28 项，全量 162 套 / 5063 项全绿（468.1s），`dist` 已重启至 `v1.18.0 / schema 15`（`pid=88128`）；已打包签名并发布 GitHub release `v1.18.0`（只挂 zip，便携包 33/33）；DSH 宿主未重启，真实 DSH 运行时 B4 单群联调与热重载卸载时序待六月手动重启 DSH 后手测。**

---

## 六月原话 / 拍板记录

- 需求确认与排期拍板：「远程版先不做，先按之前排的往下做吧，继续1.18」
- A5 跨 Agent `@` 触发与默认值拍板：「外部↔外部互 @ 做出来默认关，自@关闭，其他先按默认吧」
- 设计定稿：[`docs/design/20261220/DESIGN-20261220-dsh-wake-plugin2-draft.md`](../design/20261220/DESIGN-20261220-dsh-wake-plugin2-draft.md)（v5.1 定稿，含 A5 防回声与外部↔外部默认关）
- 评审记录：[`docs/reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md`](../reviews/20261228/REVIEW-20261228-v1.18.0-dsh-wake-plugin2.md)（小克 / 小白 / 小嘎 3 轮评审 3/3「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. 服务端基础模块与事件总线（B1）

- **`apps/server/src/core/atomic-store.ts`**（新增）：
  - 抽出通用 FIFO 串行写队列、原子文件/JSON 写入、`localDateKey`、`retryAfterMidnightSec` 与损坏备份恢复 `loadOrRecoverJson`。
  - 重构 `apps/server/src/core/ext-media.ts` 复用上述原语，避免重复实现原子持久化逻辑。
- **`apps/server/src/core/ext-msg-quota.ts`**（新增）：
  - 独立日写限账本落盘 `data/ext-msg-quota.json`，与发图暂存配额彻底隔离。
  - 配合配置项 `external.msg_per_day`（默认 `500`，范围 `10..5000`），发送落库失败时自动回滚配额；提供双门禁测试重置钩子。
- **`apps/server/src/core/ext-presence.ts`**：
  - 新增跨群/单群长轮询并发上限 `MAX_CONCURRENT_WAITS = 8` 与 `tryEnterExtWait`，超限时返回 `429 EXT_TOO_MANY_WAITS`。
- **`apps/server/src/core/ext-events.ts`**（新增）：
  - 实现进程内外部通道终态事件总线：`notifyExtMessageFinalized`、`notifyExtChatClosed`、`notifyExtRoundSettled`、`onExtEvent`、`getExtEventListenerCount`。
  - 接入 `core/turn.ts`（`pass` 终态、早退 error、长回复文件卡）、`core/turn/tool-loop.ts`、`api/ext.ts`、`api/routes/chats.ts`、`core/orchestrator.ts`。
  - 单群 `GET /api/ext/chats/:id/wait` 重构为事件驱动 + 1000ms 兜底。
- **`apps/server/src/core/turn.ts`**：
  - 移除与 `core/turn/stream-hop.ts` 重复的 `describeStreamDebug` 副本，改由导入复用（保持 1482 行 ≤ 1500 行红线）。

### 2. A5 防回声、跨群聚合长轮询与设置项（B2）

- **`apps/server/src/core/ext-wake.ts`**（新增）：
  - 实现 A5 防回声评估 `evaluateExtWake`，覆盖 4 道硬门：`hasUserAnchor`（段首无人类锚点禁唤醒）、`!chatSafeMode`（群刹车态压制 agent 来源）、`SERVER_MAX_AGENT_HOPS = 3`（按说话人段计跳）、同 `(chatId, viewerId)` 60s 内最多 5 次频控。
  - 自 `@` 恒压制（`suppressReason: 'self'`）；外部↔外部互 `@` 走服务端 `external.allow_ext_to_ext_wake`（默认 `false`）双开关门禁。
  - 新增有锚点群跨轮外部开轮统计 `countExternalRoundsSinceUser`（上限 `SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6`，扫描窗口 64 条）。
- **`apps/server/src/api/ext.ts`**：
  - `toExtMessageDto` 直接复用 `core/strategy.ts` 的 `ownProse` 剥离代码块与引用块，避免引用 `> @外部` 误触发唤醒。
  - 新增跨群聚合长轮询 `GET /api/ext/events/wait`：
    - 强校验 `cursors`（上限 50 群，非法返 `400 EXT_BAD_CURSORS`）；`cursors=init` 仅返回未归档成员群的 `latestCursors`，绝不读写服务端 `cursors` 表。
    - 执行序先挂 `onExtEvent` 监听器再执行 SQLite 初扫，消除漏事件竞态；出队前复查 `deleted === 0` 与非占位。
    - `wakeOnly=1`（默认）时被压制事件不出队但 `nextCursors` 照常推进并累加 `suppressedCount`；`removedChats` 通知删群、归档或退群。
  - 有锚点群在 `externalRoundsSinceUser >= 6` 时：`POST /messages`（`trigger: 'round'`）降级为 `'none'` 正常落库并返回 `downgraded: true`（`trigger.reason = 'ext_round_limit'`）；`POST /round` 返回 `429 EXT_ROUND_LIMIT`。无人类锚点外部评审群与 5 轮多 agent 评审不受影响。
  - `POST /messages` 接入独立日写限 `consumeExtMsgQuota`，超限返回 `429 EXT_DAILY_WRITE_LIMIT`。
- **配置与前端设置（`apps/server/src/core/external.ts`、`apps/web/src/lib/api.ts`、`apps/web/src/components/settings/ExternalTab.tsx`）**：
  - 新增 `msgPerDay`（默认 `500`）与 `allowExtToExtWake`（默认 `false`）配置项及设置页控件，同步 `GET /api/ext/me` 的 `channel` 字段。
  - 保留 `mentionPassthrough` 字段与控件兼容，补充 `@reserved` 注释及界面提示「当前预留，暂未生效」。

### 3. 配套独立插件仓 `dsh-podchat-ext 2.0.0`（B3）

- 本地仓库：`F:\Documents\deepseek-harness\dsh-plugins\dsh-podchat-ext`（已推送 `origin/main`（`773abf8`）与 tag `v2.0.0`）。
- 新增模块：
  - `lib/wake-store.js`：单写者队列、损坏备份恢复、`.wake.lock` 按 token 校验的单实例锁。
  - `lib/wake-outbound.js`：`OUTBOUND_CHAT_TOOLS = ['podchat_say']` 与方案 X 收紧版严格 at-most-once 记账；唤醒回合内对绑定群 `podchat_say` 强制覆写 `trigger='none'` 并拦截 `podchat_round`。
  - `lib/wake-dsh.js`：DSH `ctx.agents` 常驻绑定状态机、`agentDefaultModel.currentSelection()`、`event.data` 嵌套事件解析、预设校验 `invalid_preset`、归档不调 `unarchiveSession` 直接 `generation + 1`、写冲突不抢占、超时 `draining`、连续 3 错 `circuit_open`。
  - `lib/wake-runner.js`：20s 心跳续租、`cursors=init` 对齐 `latestCursors`、`nextCursors` 游标推进、白名单群过滤轮询、2s 去抖、A5 二次硬过滤、两阶段 `pendingIntent` 崩溃恢复。
- 更新 `index.js`（支持 `ctx.inject(['agents', 'agentDefaultModel'], ...)` 与 `ctx.effect` 自动清理，完整保留既有 11 个工具）、`package.json`（`2.0.0`）、`cordis.patch.yml`（唤醒默认全关）、`README.md`。
- 插件自测：`node scripts/selftest.mjs` **105/105 全绿**（原 77 项 + 新增 28 项，含真实 PodChat `latestCursors`/`nextCursors` 与真实 DSH 宿主 `currentSelection()`/`event.data`/`ctx.inject` 契约验证）。

---

## 二、验收与实测

- **基线**：v1.17.7 为 **161 套 / 5035 项**。
- **新增套件**：`scripts/accept-ext-events-wait.mjs`（**28/28**，已登记 `scripts/lib/suites.mjs`）。
- **全量回归与构建**：
  - `npm run typecheck` 0 错、`npm run build` 通过。
  - `node scripts/accept-parallel.mjs`：**162 套 / 5063 项全绿**（468.1s）。
  - `accept-count` 0 漂、`check-promises` 0 新增违规。
  - 插件仓 `node scripts/selftest.mjs`：**105/105 全绿**。
- **运行现场**：
  - `D:\PodChat` 的 `dist` 已重启至 **`v1.18.0` / `schema 15`**（`pid=88128`，vault 已解锁，`msgPerDay=500` / `allowExtToExtWake=false` 跨命令冒烟通过）。
- **未验证边界（不写成已验）**：
  - DSH 宿主未重启，真实 DSH 运行时 B4 单群联调与热重载卸载时序待六月手动重启 DSH 后手测。
  - 已打包签名并发布 GitHub Release `v1.18.0`（只挂 zip，便携包 33/33，sha256 `cd5756269f98ac1094edc094cfc0192feb740a07b4e22eb0c82bc8acf2adc11f`）；未动 `D:\PodChat-remote`（六月指定远程版暂不做）。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接启动；零新增 npm 依赖。
- **默认安全关闭**：服务端 `external.allow_ext_to_ext_wake` 默认 `false`、`external.msg_per_day` 默认 `500`；插件侧 `wake.enabled` 与 `wake.agentMention.enabled` 默认全关，开启前需配置目标 `agentPreset` 与白名单群。
- **发布状态**：已推送 `D:\PodChat`（`main`）与 `dsh-podchat-ext`（`main` + `v2.0.0`），并完成 `v1.18.0` 便携包打包签名（`backups\release\v1.18.0\`，便携包验收 33/33）及 GitHub Release `v1.18.0` 发布（只挂 zip）；待六月手动重启 DSH 完成 B4 单群联调。
