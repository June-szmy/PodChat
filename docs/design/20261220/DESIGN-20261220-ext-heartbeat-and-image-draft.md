# DESIGN：v1.16.0（R4a 在线心跳）& v1.16.1（R4b 外部 Agent 发图）

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**已落地 v1.16.0 / v1.16.1**（原 v4 定稿于 2026-12-20 12:55，六月 A4 拍板：增独立发图总开关 + 配额 `0=不限制`，小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)；同步于 2026-12-29 by 知鱼）
> 来源：`PLAN-20261211-remaining-roadmap.md`（R4 / B4 / B5）、`todo/TODO.md:64-68,75-76`、`docs/KNOWN-ISSUES.md:248`
> by 知鱼 · 生成于 2026-12-20 04:20 · 更新于 2026-12-20 12:55（v4 定稿）

---

## 0. 一句话

按首轮评审共识将外部通道二期拆为两个干净独立版本（均维持 schema v14）：**§A `v1.16.0`（R4a 在线心跳）** 以统一 **35s 短租约制**（`/wait` 进入即授 35s、长等待靠 `/heartbeat` 每 20~25s 续租防 NAT 半开假在线、主动断开 ≤1s 离线）极快交付并解锁 `v1.17.0`；**§B `v1.16.1`（R4b 外部 agent 发图）** 以进程内单锁原子写、唯一配额真源 `quota.json`、两段式 `.ext-staging/` 落库优先协议与启动崩溃恢复契约安全落地发图能力（原摘要/反思 `【名字·外部】` 已编为 E2 迁入 `v1.14.1`）。

### 0.1 最需要评审的 5 个方向（v3 已解决 R4a NAT 半开短租约）

1. **拆版落地（`v1.16.0` R4a + `v1.16.1` R4b）**：R4a 体量极小且 `v1.17.0` 只等它，拆版后可独立验收发版，R4b 外部发图完整打磨崩溃恢复与视觉链路，互不拖累。
2. **R4a 统一 35s 短租约制（根治 240s NAT 半开假在线）**：不再把在线时长绑定到 240s `/wait` 自身生命周期——改为统一 `ONLINE_LEASE_MS = 35_000` 短租约：进入 `/wait` 即刷新 `leaseUntil = now + 35_000`（`timeoutSec <= 30` 的短等待免额外心跳），长等待（`> 30s`）客户端每 20~25s 并发发 `POST /api/ext/heartbeat` 续租 35s；无独立心跳的纯 wait 客户端在主动断开最后一个活跃 wait 时立即清零 `leaseUntil`（保证 ≤1s 下线；曾显式发过 `/heartbeat` 的客户端按 35s 短租约自然到期）；一旦发生 NAT 静默断链，即便 `timeoutSec = 240` 最晚在第 35s 后巡检即翻离线。
3. **R4b 唯一配额事实源 + 进程内单锁原子写**：取消「`quota.json` 或 `ext-admin.jsonl`」双源歧义，唯一事实源定死 `data/blobs/.ext-staging/quota.json`（与暂存索引 `index.json`）；上传、消费、定时清扫三路全部经 `extMediaMutex` 串行化并通过 `tmp + rename` 原子写盘，杜绝丢更新与配额超卖；明确「发送失败不退配额」。
4. **R4b 落库优先防丢图 / 防双消费 + 崩溃恢复契约**：消费 `uploadId` 先加 `'claiming'` 状态防并发双发 → 先 `writeBlob`（内容寻址幂等）→ 再写 SQLite `messages`（`body_json.attachments[].extUploadId` 留溯源判据）→ 落库成功才删 staging 并标 `'consumed'`，落库抛错回滚 `'staged'` 保留文件可重试；服务启动扫描对账 `.ext-staging/`、残留 `'claiming'`（查库判是否已落库）与损坏 `quota.json`。
5. **R4b 独立发图开关 + 入场视觉描述与安全防线**：新增独立布尔总开关 **`external.image_enabled`（默认 `false`）** 控制是否允许外部 agent 发图；继续强校验 `sniffImageMime` 硬拒 SVG、校验 `agentId` 归属防跨会话猜 sha256 偷图；日配额默认 `50 张 / 50 MiB`、**`0 = 不限制`（与既有 `chatCreatePerDay` 风格一致，仍受 500 张 / 500 MiB 硬天花板约束）**；含图 `trigger: 'round'` 时挂接入场 `describeAttachments`（提供可注入 spy 验收点）。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | 版本拆分与 Schema | 拆为 **`v1.16.0`（R4a 心跳）** + **`v1.16.1`（R4b 发图）**；均维持 **schema v14**（R4b 的库外持久态挂完整崩溃恢复硬验收） | 首轮三方共识：R4a 极快先发解锁 `v1.17.0`，R4b 独立收敛并发/崩溃风险 |
| D2 | R4a 统一短租约防 NAT 半开 | 统一 `ONLINE_LEASE_MS = 35_000`：`isExtOnline = now < entry.leaseUntil`；进入 `/wait` 与 `POST /api/ext/heartbeat` 均将 `leaseUntil` 续至 `now + 35_000`；主动断开最后一个活跃 wait（且期间未发心跳）立刻置 `leaseUntil = 0`（≤1s 离线）；长 wait（`>30s`）客户端每 20~25s 续一次心跳 | 彻底消除 240s 长 wait NAT 半开假在线，同时短 wait（≤30s）免额外请求且主动断开秒级下线 |
| D3 | R4b 格式与归属隔离 | 仅 `png/jpeg/webp/gif`（`media/upload.ts:75` `sniffImageMime` 硬拒 SVG）；发消息仅收 `uploadId` 并校验 `agentId` 归属，禁止传裸 `blob` hash | 根治 XSS/非位图注入与跨会话猜 sha256 偷图 |
| D4 | R4b 独立开关、配额唯一真源与 `0` 语义 | 唯一事实源 `data/blobs/.ext-staging/quota.json`（`extMediaMutex` + `tmp/rename`）；**新增独立布尔开关 `external.image_enabled`（默认 `false`，关闭即 `403 EXT_IMAGE_DISABLED`）**；配额默认 `external.image_per_day = 50`、`external.image_mb_per_day = 50`（单张 ≤ 5 MiB，单条 ≤ 4 张），**`0 = 不限制`（但仍受 500 张/天、500 MiB/天硬天花板约束）**；**上传即扣、发送失败不退配额** | 按六月 A4 拍板将「开/关」与「限额数值」解耦，对齐 `chatCreatePerDay` `0=不限+硬天花板` 既有习惯 |
| D5 | R4b 原子消费顺序与崩溃恢复 | `clientMsgId` 幂等先查 → 锁内标 `'claiming'` → 核 SQLite 未重复引用该 `uploadId` → `writeBlob`（幂等）→ `appendMessage`（`attachments[].extUploadId`）→ 成功后再删 staging 标 `'consumed'`；失败则回滚 `'staged'`；启动扫描对账残留 `'claiming'` 与无索引孤儿 | 杜绝并发双消费、落库失败丢图与进程崩溃状态分裂 |
| D6 | B6（原摘要/反思外部标识）去向 | 已重命名为 **E2** 并统一挪入 `v1.14.1` 卫生批，本稿不再重复承载 | 保持每版职责纯粹、避免重复排期 |

---

## 1. 目标 / 非目标

- **目标**：
  1. `v1.16.0`：为人类与外部客户端提供准确、防假在线的外部 agent 在线态信号。
  2. `v1.16.1`：为外部 agent 提供安全、带硬配额与崩溃恢复契约的位图发图链路，托管模型（VLM/非 VLM）均可正常看图。
  3. 同步更新 `docs/reference/EXTERNAL-API.md` 与 `ExternalTab.tsx`。
- **非目标**：
  - 不允许外部 agent 上传非位图任意文件（SVG/PDF/ZIP 等）。
  - 不允许外部 agent 通过裸 `blob` hash 引用他人图片或删改已发消息。

---

## 2. 现状与约束（已核实源码）

1. **R4a 现状**：`api/ext.ts:1438-1489` `/api/ext/chats`、`ext.ts:1528-1635` `/wait`（仅闭包监听 `reply.raw.on('close')` L1568-1571，无活跃表）、`core/dto.ts:180-200` `toAgentDto`、`RightPanel.tsx:58-84` 均无在线字段。
2. **R4b 现状**：`media/upload.ts:20-29, 64-104` 已有 `MAX_IMAGE_BYTES = 5 MiB`、`sniffImageMime`、`writeBlob`（无配额/无回收站）；`ext.ts:478-625` 强要求 `text` 非空、无 `attachments`、跳过 `describeAttachments`（对比 `orchestrator.ts:403-428`）；外部审计在 `core/extaudit.ts:1-140`，外部配置在 `core/external.ts:92-144` 与 `ExternalTab.tsx:42-70, 363-369`。

---

## §A. `v1.16.0` 方案：R4a 外部在线心跳（`apps/server/src/core/ext-presence.ts`）

1. **进程内状态表（统一 35s 短租约，彻底封死 240s NAT 半开假在线）**：
   ```ts
   interface ExtPresenceEntry {
     activeWaits: Set<string>;   // 当前挂起的 waitToken 集合（仅用于主动断开即时清零）
     leaseUntil: number;         // 在线租约截止时间戳（唯一在线判据）
     lastHeartbeatAt: number;    // 最近一次显式 /heartbeat 时间戳
     lastSeenAt: number;         // 最近一次任意有效外部通道交互时间戳
     wasOnline: boolean;         // 边沿广播态
   }
   ```
   - 唯一常量：`ONLINE_LEASE_MS = 35_000`（35 秒短租约，兼顾 20~25s 心跳抖动余量）。
   - 在线判定唯一真源：`isExtOnline(agentId, now = Date.now())` = `now < entry.leaseUntil`（绝不单凭 `activeWaits.size > 0` 无限期判在线！）。
   - 生命周期挂钩：
     - `GET /api/ext/chats/:id/wait`（及 `v1.17.0` `/events/wait`）入口调 `enterExtWait(agent.id, waitToken, now)`：加入 `activeWaits`，并将 `leaseUntil = Math.max(leaseUntil, now + ONLINE_LEASE_MS)`、`lastSeenAt = now`。因此 `timeoutSec <= 30` 的短等待自然全程在线无需额外请求；超过 30s 的长等待（如 `60~240s`）由客户端每 20~25s 并行发一次 `POST /api/ext/heartbeat` 续租；
     - `reply.raw.on('close')` 与 `finally` 幂等调 `leaveExtWait(agent.id, waitToken, now)`：从 `activeWaits` 移除该 token；当 `activeWaits.size === 0` 且最近 35s 内没有独立于本次 wait 的显式 `lastHeartbeatAt`（即纯靠 wait 维持在线的客户端主动断连）时，立即置 `leaseUntil = 0` 并同步触发边沿下线广播（`<= 1s` 离线）；
     - 新增 **`POST /api/ext/heartbeat`**：鉴权后消耗 1 read 配额，更新 `lastHeartbeatAt = lastSeenAt = now`、`leaseUntil = Math.max(leaseUntil, now + ONLINE_LEASE_MS)`，返 `{ ok: true, online: true, ttlSec: 35, activeWaits: entry.activeWaits.size, serverTime: now }`；
     - 5s 巡检定时器检查 `entry.wasOnline && now >= entry.leaseUntil`：一旦短租约到期，无论 `activeWaits` 里是否仍有 NAT 半开未关闭的连接，立即翻转 `wasOnline = false` 并广播 WS `{ t: 'ext_presence', agentId, online: false, lastSeenAt }`。
2. **数据透出与前端 UI**：
   - `GET /api/ext/chats`：`members[]` 中 `external: true` 增 `online: boolean, lastSeenAt: number | null`，顶层 `me` 同带 `online`。
   - `GET /api/bootstrap`：`toAgentDto` 对 `kind === 'external'` 增 `online, last_seen_at`。
   - `store.ts` 局部更新 `ext_presence`；`RightPanel.tsx:58-84` 外部成员显示在线绿点（typing 态优先）与悬停最后活跃时间。

---

## §B. `v1.16.1` 方案：R4b 外部 Agent 发图（`apps/server/src/core/ext-media.ts` + `api/ext.ts`）

### B.1 配置、唯一配额真源与单锁原子写

1. **配置（`core/external.ts` + `ExternalTab.tsx`）**：
   - `external.image_enabled`（布尔，默认 `false`，独立控制是否允许外部 agent 发图；关闭时上传口返 `403 EXT_IMAGE_DISABLED`）
   - `external.image_per_day`（默认 `50`，范围 `0..500`，**`0` = 不限制**，仍受全局硬天花板 `500 张/天` 约束）
   - `external.image_mb_per_day`（默认 `50`，范围 `0..500`，**`0` = 不限制**，仍受全局硬天花板 `500 MiB/天` 约束）
2. **唯一事实源与并发控制**：
   - 配额文件唯一真源：`data/blobs/.ext-staging/quota.json`（按本地自然日 `'YYYY-MM-DD'` + `agentId` 记 `{ count, bytes }`）；
   - 暂存索引唯一真源：`data/blobs/.ext-staging/index.json`；
   - 新增进程内 FIFO 异步互斥锁 `extMediaMutex`：上传登记/扣配额、消费状态切换、定时清扫、启动恢复**全部串行进入 `extMediaMutex`**；写文件统一走 `writeFileSync(path + '.tmp', ...) + renameSync(...)` 原子替换；
   - 明确策略：**上传成功即扣配额，后续发消息失败或过期均不退配额**（防无限上传探测刷盘）。

### B.2 阶段一：`POST /api/ext/uploads/image`

- 限流：走 `WRITE_PER_MIN`（20/min）。
- 流程：
  1. 检查开关：`!cfg.image_enabled` → `403 EXT_IMAGE_DISABLED`。
  2. 读流保护：`Content-Length > MAX_IMAGE_BYTES` 立即 `413 EXT_IMAGE_TOO_LARGE`；流式累积超 `5 MiB` 立即销毁流返 `413`。
  3. 魔数嗅探：`sniffImageMime(buf)`（`media/upload.ts:75-86`）；为 `null`（含 SVG、HTML、伪装头）立即返 `400 EXT_UNSUPPORTED_IMAGE`（不扣配额、不落盘）。
  4. 进入 `extMediaMutex`：
     - 校验当日有效限额：`effectiveMaxCount = cfg.image_per_day === 0 ? 500 : Math.min(cfg.image_per_day, 500)`，`effectiveMaxBytes = (cfg.image_mb_per_day === 0 ? 500 : Math.min(cfg.image_mb_per_day, 500)) * 1024 * 1024`；校验 `count + 1 <= effectiveMaxCount` 且 `bytes + buf.length <= effectiveMaxBytes`，超限返 `429 EXT_IMAGE_QUOTA_EXCEEDED`（附次日零点 `retryAfterSec`）；
     - 写暂存文件 `data/blobs/.ext-staging/<uploadId><ext>`（`uploadId = ulid()`），登记索引 `{ uploadId, agentId, sha256, ext, mime, size, name, status: 'staged', createdAt, expiresAt: now + 15 * 60_000 }`；
     - 扣配额并原子写回 `quota.json` 与 `index.json`。
  5. 记审计 `extaudit.ts`（动作 `'upload_image'`），返 `201 { ok: true, uploadId, mime, size, sha256, expiresAt }`。

### B.3 阶段二：`POST /api/ext/chats/:id/messages` 落库优先协议

- Body 扩展：`attachments?: { uploadId: string; name?: string }[]`（1..4 张，允许 `text` 为空；禁止传入裸 `blob` hash，遇非法字段返 `400`）。
- 严格执行序：
  1. **先查 `clientMsgId` 幂等**（`repo.ts:1645-1656`）：命中直接返 `200 deduped: true`，不碰 staging。
  2. 校验数组长度 `<= 4` 且 `uploadId` 无重复。
  3. **进入 `extMediaMutex` 占锁 `'claiming'`**：校验全部 `uploadId` 存在、未过期、`agentId === auth.agent.id`、`status === 'staged'`（归属不符或不存在统一返 `404 EXT_UPLOAD_NOT_FOUND` 防枚举；已 `'claiming'`/`'consumed'` 返 `409 EXT_UPLOAD_CONFLICT`），同时核对 SQLite 近窗 `messages` 无同 `agentId` 已引用该 `uploadId`（崩溃恢复双保险），批量置为 `'claiming'` 并原子落 `index.json`。
  4. **落盘 + 落库（锁外 I/O，失败可安全回滚）**：
     - 逐个读取 staging 字节，调 `writeBlob(buf, ext, 'blobs')`（内容寻址写入，天然幂等）；
     - 构造 `MessageBody['attachments']`：`{ blob: sha256, name, mime, size, extUploadId: uploadId }`；
     - 调 `appendMessage()` 写 SQLite + 广播。
     - **若此步抛错**：进入 `extMediaMutex` 将所有 `uploadId` 回滚为 `'staged'` 并原子落盘（**staging 文件完整保留，绝不丢图，可安全重试**），透传错误。
  5. **落库成功后收尾**：进入 `extMediaMutex` 标 `'consumed'`、删除 staging 临时文件并从 `index.json` 清除、原子写盘；记审计 `extaudit.ts`。
  6. **入场视觉链路**：含图片且满足 `visionMode === 'vlm' | 'both'` 时：
     - `trigger === 'round'`：在 `startRoundFromMessage()` 前复用与 `sendUserMessage()`（`orchestrator.ts:403-428`）同源的入场 `describeAttachments(msg.id, { signal })`（受 `activeEntryVisions` 与 `BrakeEpoch` 管辖；函数通过可测试依赖/hook 注入便于验收）；
     - `trigger === 'none'`：后台异步触发 `describeAttachments`（不阻塞响应，同样进 `activeEntryVisions` 受刹车保护）。

### B.4 孤儿清理、回收站与启动崩溃恢复契约

1. **定时清理（每 10 分钟，支持时钟注入 `nowFn`）**：在 `extMediaMutex` 内扫描 `index.json`，将 `status === 'staged' && now > expiresAt` 的文件移入 `data/blobs/.ext-trash/<ts>_<uploadId><ext>`（记审计 `'upload_expired'`），按 7 天或 200 MiB 上限 FIFO 清理 `.ext-trash/`。
2. **启动崩溃恢复契约（`initExtMedia()`，服务端启动同步执行）**：
   - 读取 `quota.json`：若 JSON 损坏则改名备份 `quota.json.corrupt.<ts>`，重建当日空配额并写入一条告警审计行；
   - 读取 `index.json`（损坏则重建并依赖目录扫描兜底）：
     - 对所有遗留 `status === 'claiming'` 条目，查 SQLite `messages` 是否已存在含该 `extUploadId` 的消息：**已落库 → 删 staging 临时文件并移除索引；未落库 → 若未过期恢复 `'staged'`，已过期移入 `.ext-trash/`**；
   - 扫描 `.ext-staging/` 磁盘文件：对未在 `index.json` 登记的无主临时文件（排除 `.tmp`/`.json`），按 `mtime` 超过 15 分钟移入 `.ext-trash/`。

---

## 4. 迁移 / 回滚

- **迁移**：两版均维持 schema v14；`.ext-staging/` 与 `.ext-trash/` 首次自动创建；同步更新 `EXTERNAL-API.md`。
- **回滚**：纯代码回退即可；已转正消息中的 `attachments` 与内部发图 100% 同构（额外 `extUploadId` 字段旧版前端自动忽略），零破坏。

---

## 5. 验收标准

### 5.1 `v1.16.0`（R4a）验收（新增 `scripts/accept-ext-presence.mjs`，预计 8 项）

1. **无心跳短 `/wait` 主动断开 `<= 1s` 下线量化**：挂起无显式 `/heartbeat` 的 `/wait` → `/api/ext/chats` 与 `/api/bootstrap` 均 `online=true` 且 WS 收上线 `ext_presence`；主动断开 `/wait` → **`<= 1000ms` 内** 翻 `false` 且 WS 收下线边沿事件（另注：已显式发过 `/heartbeat` 的客户端断开 wait 后按 35s 租约到期下线）。
2. **`/heartbeat` 35s 短租约窗口（注入可控时钟 `nowFn`）**：调 `POST /api/ext/heartbeat` 返 `online=true, ttlSec=35`；时钟推进 36s 触发巡检后翻 `false` 并广播边沿事件；在第 20s 续发 `/heartbeat` 后第 40s 仍保持 `online=true`。
3. **240s 长 `/wait` NAT 半开提前下线（核心硬断言）**：挂起真实 **`timeoutSec=240`** 的 `/wait`（模拟 NAT 静默断链：既不触发 `close` 也不续发 `/heartbeat`）→ 注入时钟推进 **36s**（远早于 240s）并触发巡检 → 断言 `/api/bootstrap` 与 `/api/ext/chats` 均已翻 **`online === false`** 且 WS 收到下线边沿事件。
4. **前端成员栏在线态接线**：核实 `toAgentDto` 输出与 `store.ts` `ext_presence` 局部更新逻辑。

### 5.2 `v1.16.1`（R4b）验收（新增 `scripts/accept-ext-image.mjs`，预计 18 项）

1. **正常发图全链路**：上传 1×1 PNG → `uploadId` 发空文本消息 → 标准 `attachments[0].blob` 落库、`/api/blobs/:hash` 可读、staging 已清、`ext-admin.jsonl` 含 `upload_image` 与 `say` 审计行。
2. **硬拒 SVG 与伪装文件**：SVG / 伪装 PNG 文本返 `400 EXT_UNSUPPORTED_IMAGE`，不扣配额、不落盘。
3. **跨 Agent 偷图 & 裸 hash 拦截**：Agent B 用 Agent A 的 `uploadId` 返 `404 EXT_UPLOAD_NOT_FOUND`；传 `{ blob: '<sha256>' }` 返 `400`。
4. **超大 5 MiB+1 返 `413` & 独立开关关（`image_enabled=false`）返 `403` & `0=不限`（放行至硬天花板 500）& 单条超 4 张/重复 `uploadId` 返 `400`**。
5. **并发配额防超卖（硬断言）**：设 `image_per_day = 3`，并发 10 路上传合法 PNG → 断言**精确 3 路成功、7 路返 `429`**，`quota.json` 计为 `3`；重启实例后第 11 次仍 `429`。
6. **并发双消费同一 `uploadId` 拦截（硬断言）**：并发 2 路以不同 `clientMsgId` 消费同一 `uploadId` → **精确 1 路 200、1 路 409/404**，库内仅落 1 条消息。
7. **`clientMsgId` 幂等不二次消费**：带 `clientMsgId: 'k1'` 发图成功后再重放同 `clientMsgId` + 同 `uploadId` → 返 `200 deduped: true`。
8. **落库失败回滚不丢图 & 不退配额（硬断言）**：注入 `appendMessage` 首次抛错 → 返回 500、staging 文件与 `'staged'` 索引完好保留、配额未退；移除故障后重发同一 `uploadId` → 成功落库！
9. **崩溃重启恢复契约（硬断言）**：① 人工写坏 `quota.json` 为非法文本 → 调 `initExtMedia()` → 备份 `.corrupt` 并重建有效配额；② 人工写入 `'claiming'` 状态条目（一条已落库、一条未落库）→ 重启对账后已落库者删 staging、未落库者恢复 `'staged'`；③ 时钟 `nowFn` 推进 16 分钟 → 超期 staging 移入 `.ext-trash/`，正式 `data/blobs/` 零孤儿。
10. **入场视觉联动（明确 spy 注入点）**：通过 `setVisionHookForTest` / 依赖注入 spy，设 `visionMode = 'vlm'`，外部发图 + `trigger: 'round'` → 断言 `describeAttachments` 被调用且受 `abortChatActivity` 中止。

---

## 6. 拍板结论（2026-12-20 12:52 六月已裁决）

1. **A4 裁决**：认可拆为 `v1.16.0`（R4a）+ `v1.16.1`（R4b）先后发布；**新增独立总开关 `external.image_enabled`（默认 `false`）控制是否允许外部 agent 发图**；配额默认 `50 张 / 50 MiB/天`，**`0 = 不限制`（受 500 张 / 500 MiB 硬天花板约束）**，「失败不退配额」不变。
2. **异步识图默认采纳**：`trigger: 'none'` 时若群开 `vlm`/`both` 后台异步预热 `vision_cache`（不阻塞响应且受刹车管辖）。

---

## 7. 变更记录

- **v1（2026-12-20 04:20 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:08 · by 知鱼）**：按首轮三方评审全部阻塞项修订，**§0.1 / §0.2 / §A / §B / §5 / §6 同步**：① 正式拆版 `v1.16.0`（R4a）+ `v1.16.1`（R4b），B6 迁至 `v1.14.1`（重命名 E2）；② R4a 尝试 `wait` 过期机制；③ R4b 消除配额双源歧义（唯一真源 `quota.json`）、增 `extMediaMutex` 单锁 + `tmp/rename` 原子写、确立「先 `writeBlob` → 再 `appendMessage`（附 `extUploadId`）→ 成功再删 staging，失败回滚 `'staged'`」的防丢图协议与完整启动崩溃恢复契约；④ 强化 `<=1s` 下线量化、可控时钟、视觉 spy 及并发配额/双消费/落库失败/崩溃重启 4 项硬验收。
- **v3（2026-12-20 05:27 · by 知鱼）**：按第二轮对账唯一阻塞项修订，**§0 / §0.1 / §0.2 / §A / §5.1 / §7 同步**：① R4a 废弃与 `timeoutSec` 绑定的空操作过期，改用统一 **`ONLINE_LEASE_MS = 35_000` 短租约制**（`/wait` 进入即授 35s，长等待每 20~25s 并发 `/heartbeat` 续租，主动断开 ≤1s 离线，NAT 半开最晚 35s 必下线）；② 验收 5.1#3 改为固定 `timeoutSec=240` 半开推进 36s 断言远早于 240s 翻 `online === false`。
- **v3.1（2026-12-20 06:00 · by 知鱼）**：采纳第三轮通过后小克/小嘎的非阻塞细节建议，**§0.1 / §5.1 #1 同步**：对齐「无独立心跳的纯 wait 主动断开 ≤1s 下线；曾显式发过 `/heartbeat` 的客户端按 35s 租约自然到期」措辞，消除与 D2/§A 的微差。
- **v4 定稿（2026-12-20 12:55 · by 知鱼）**：按六月 A4 拍板修订，**§0.1 / §0.2 / §B.1 / §B.2 / §5.2 / §6 / §7 全稿连带同步**：新增独立开关 `external.image_enabled`（默认 `false`），并将配额 `0` 语义调整为 `0 = 不限制`（仍受 500 张 / 500 MiB 全局硬天花板约束）。
