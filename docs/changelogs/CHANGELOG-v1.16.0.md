# CHANGELOG · v1.16.0

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 定位：R4a 外部通道在线心跳（统一 35s 短租约制 + API / WS 边沿广播 + 成员栏在线态）
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md`](../design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md)（§A，v4 定稿）

---

## 一句话

**落地外部通道在线心跳（R4a，零 DB schema 变更）：新增 `apps/server/src/core/ext-presence.ts` 以统一 `35s` 短租约制判定外部 Agent 在线态（`/wait` 进入授 35s、`POST /api/ext/heartbeat` 续租、纯 `/wait` 主动断开 `<= 1s` 下线、240s NAT 半开经 5s 巡检于 36s 必翻离线），经 `core/bus.ts` 广播边沿 `ext_presence` 事件，并在 `/api/ext/chats`、`/api/bootstrap` 与前端右侧成员栏透出在线状态与最后活跃时间。**

---

## 六月原话 / 开工确认

- 新会话接续 `HANDOFF-20261220-v1.15.1.md` 进入 `v1.16.0` 开工门，开工前报告确认后回「开工」（明确纯 `/wait` 仅在客户端主动断连 `closed` 且无近 35s 显式 `/heartbeat` 时即时清零租约，正常返回保留剩余 35s 租约防短轮询闪烁）。

---

## 一、逐项做法与边界

### 1. 服务端在线态模块与事件定义
- **新增 `apps/server/src/core/ext-presence.ts`**：
  - 统一租约常数 `ONLINE_LEASE_MS = 35_000`，提供 `ExtPresenceSnapshot`、`getExtPresenceNow`、`isExtOnline`、`getExtPresence`、`touchExtSeen`、`enterExtWait`、`leaveExtWait`、`recordExtHeartbeat`、`sweepExtPresence` 与 `startExtPresenceSweeper`（5s 巡检 + `timer.unref()`，在 `registerExtRoutes` 绑定 `app.addHook('onClose', ...)` 释放定时器）。
  - 经 `core/bus.ts` `emit()` 广播边沿 `ext_presence` 事件（仅状态翻转时触发，避免重复刷屏）。
  - 导出双门禁测试钩子 `setExtPresenceClockForTest` / `resetExtPresenceForTest` 供确定性时钟验收。
- **`apps/server/src/core/types.ts`**：`WsEvent` 追加 `{ t: 'ext_presence'; agentId: string; online: boolean; lastSeenAt: number | null }`。
- **`apps/server/src/core/dto.ts`**：`toAgentDto` 仅针对 `kind === 'external'` 增 `online` / `last_seen_at`（未交互为 `null`，hosted 成员保持不变）。

### 2. 外部通道路由（`apps/server/src/api/ext.ts`）
- `authenticate()` 通过后调用轻量 `touchExtSeen` 更新最后可见时间。
- 新增 `POST /api/ext/heartbeat`：复用读限流（120/min，超限返 429 `EXT_RATE_LIMITED`），刷新 35s 短租约并返回 `{ ok, online, ttlSec, activeWaits, serverTime }`。
- `GET /api/ext/chats`：在同一次 `now` 快照下新增顶层 `me`，并对 `members[]` 外部成员增 `online` / `lastSeenAt`。
- `GET /api/ext/chats/:id/wait`：入口与 `reply.raw.on('close')` / `finally` 幂等挂钩——无近 35s 显式 `/heartbeat` 的纯 `/wait` 主动断开 `<= 1s` 下线，正常返回保留剩余 35s 租约防短轮询闪烁；240s NAT 半开连接经 36s 巡检必翻离线。

### 3. 前端接线与文档同步
- **`apps/web/src/lib/types.ts`**：`Agent` 增可选字段 `online?` / `last_seen_at?`。
- **`apps/web/src/lib/store.ts`**：`handleWs` 新增 `case 'ext_presence'` 局部更新 `agents` 列表，避免整页重拉。
- **`apps/web/src/components/RightPanel.tsx` 与 `RightPanel.module.css`**：外部成员非 `typing` 态显示绿/灰在线圆点及悬停最后活跃时间，`typingDot` 优先级高于在线圆点。
- **文档与生成物**：同步更新 `docs/reference/EXTERNAL-API.md`（保留 `accept-v113-ui-and-small` 全部静态断言），重生成 `docs/reference/CONFIG.md` 对齐 `api/ext.ts` 环境变量行号。

---

## 二、验收与手测状态

- **专项验收**：新增 `scripts/accept-ext-presence.mjs`（**13 项**，已登记 `scripts/lib/suites.mjs`），覆盖无心跳纯 `/wait` 主动断开 `<= 1s` 下线、正常返回保租防闪烁、`POST /api/ext/heartbeat` 35s 续租与读限流 429、`timeoutSec=240` NAT 半开 36s 巡检必翻离线、WS `ext_presence` 边沿去重、`/api/ext/chats` 与 `/api/bootstrap` 字段及前端接线。
- **全量基线**：`node scripts/accept-parallel.mjs` 实测 **154/154 套 / 4875/4875 项全绿**（用时 518.5s，较 `v1.15.1` 的 153 套 / 4862 项新增 13 项），`accept-count` **0 漂**，`check-promises` **0 新增违规**，`npm run typecheck` **0 错**，`npm run build` 通过，`check-closeout` **14/14 通过**。
- **运行态与发布边界**：`dist` 已重建重启并跨命令冒烟通过（`v1.16.0` / `schema v14` / `pid 30920` / vault 已解锁 / `GET /api/bootstrap` 外部成员在线态字段实测可见）；尚未提交/推送 Git、尚未打包/发版（待六月点头）；浏览器 UI 视觉标注「待手测 / 未手测」；DSH / zcode `wait` 工具层两格实测仍延后至 `v1.18.0`。

---

## 三、升级提示

- 无数据库 schema 变更（维持 schema **v14**），存量配置与外部密钥无需迁移。
- 在线状态保存在服务端进程内存，重启后外部 Agent 发起 `/wait` 或 `POST /api/ext/heartbeat` 即可恢复在线态。
