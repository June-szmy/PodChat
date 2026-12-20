# CHANGELOG · v1.16.1

> 发布日期：2026-12-20 · schema **v14**（不变，零新增 npm 依赖）· by 知鱼
> 定位：R4b 外部 Agent 发图（独立总开关 + 单锁原子配额 + 落库优先防丢图 + 崩溃恢复 + 入场视觉联动）
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md`](../design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md)（§B / §5.2，v4 定稿，3/3「能」，六月 A4 拍板）

---

## 一句话

**落地外部 Agent 发图（R4b，零 DB schema 变更、零新增 npm 依赖）：新增 `apps/server/src/core/ext-media.ts` 实现单锁原子写、以 `data/blobs/.ext-staging/quota.json` 为唯一配额真源、两段式 `'staged' → 'claiming' → 'consumed'` 落库优先防丢图与 `initExtMedia()` 启动崩溃恢复；新增独立开关 `external.image_enabled`（默认 `false`）及 `0 = 不限` 受 500 张 / 500 MiB 单日硬顶约束；开放 `POST /api/ext/uploads/image` 与带图 `POST /api/ext/chats/:id/messages` 并统一接入 `runEntryVision` 入场视觉链路，全量验收 155 套 / 4893 项全绿。**

---

## 六月原话 / 开工确认

- 六月原话：「先准备v1.16.1吧」→ 核定开工前报告后回复「开工吧」。

---

## 一、逐项做法与边界

### 1. 外部媒体暂存、配额与崩溃恢复（`apps/server/src/core/ext-media.ts`）
- **单锁原子写与唯一真源**：所有上传扣额、消费占锁、回滚、定时清扫与启动恢复串行进入进程内 `extMediaMutex`（`withExtMediaLock`），磁盘状态以 `data/blobs/.ext-staging/quota.json` 与 `index.json` 为唯一真源，均经 `.tmp` + `renameSync` 原子替换。
- **两段式落库优先防丢图协议**：`stageExtImage` 校验当日配额并落盘暂存（上传成功即扣当日配额，后续发送失败、回滚或过期均不退）；`claimExtUploads` 在锁内将条目置为 `'claiming'`，锁外执行 `writeBlob` + `appendExtMessage`（附件写入 `extUploadId`），落库成功后调 `finalizeExtUploads` 删暂存文件并移出索引，落库抛错则调 `rollbackExtUploads` 回滚为 `'staged'` 并保留暂存文件供重试。
- **启动崩溃恢复与定时清扫**：`initExtMedia()` 同步兜底损坏的 `quota.json` / `index.json`（备份 `.corrupt` 并重建）、对账遗留 `'claiming'`（查 SQLite 已消费则清理，否则回滚 `'staged'`）、清理无主超期（15 分钟）暂存文件移入 `data/blobs/.ext-trash/` 并执行 `.ext-trash/` 7 天 / 200 MiB FIFO 清理；`startExtMediaSweeper()` 每 10 分钟巡检一次。
- **双门禁测试钩子**：导出 `setExtMediaClockForTest`、`setExtAppendMessageHookForTest`、`resetExtMediaForTest` 供隔离测试注入时间与落库失败。

### 2. 独立开关与配额配置（`apps/server/src/core/external.ts`）
- 新增三项配置键：`external.image_enabled`（默认 `false`）、`external.image_per_day`（默认 `50`，范围 `0..500`）、`external.image_mb_per_day`（默认 `50`，范围 `0..500`）。
- **`0 = 不限制` 语义与硬顶**：将配额设为 `0` 表示取消个人软限，但仍受全局硬天花板 **500 张/天、500 MiB/天**（`IMAGE_HARD_CAP_PER_DAY` / `IMAGE_HARD_CAP_MB_PER_DAY`）约束；触顶返回 `429 EXT_IMAGE_QUOTA_EXCEEDED` 并附次日零点 `retryAfterSec`。

### 3. 外部通道路由、脱敏白名单与自报（`apps/server/src/api/ext.ts`）
- **独立流式上传作用域**：新增 `POST /api/ext/uploads/image`（走写限流 20/min/agent），独立处理原始二进制流，超过 **5 MiB** 流式截断并回 `413 EXT_IMAGE_TOO_LARGE`；按文件头魔数严格校验真实位图（PNG / JPEG / WebP / GIF），硬拒 SVG 与伪装文件回 `400 EXT_UNSUPPORTED_IMAGE`；开关关闭回 `403 EXT_IMAGE_DISABLED`。
- **发送口扩展**：`POST /api/ext/chats/:id/messages` 支持可选 `attachments: { uploadId, name? }[]`（1..4 张），带附件时允许空文本（落 `kind: 'image'`）；禁止传裸 `blob` hash（回 `400 EXT_BAD_REQUEST`）；先查 `clientMsgId` 幂等再校验消费；关开关后即使已持 `uploadId` 仍回 `403 EXT_IMAGE_DISABLED` 即时止血；跨 Agent / 过期 / 不存在回 `404 EXT_UPLOAD_NOT_FOUND`，双消费或并发占用回 `409 EXT_UPLOAD_CONFLICT`。
- **外部附件脱敏白名单与 `/ext/me` 自报**：外部读路径对附件字段做白名单脱敏，仅透出 `{ name, mime, size }`（隐藏内部 `blob` hash 与 `extUploadId`）；`GET /api/ext/me` 与 `/api/external/settings` 同步自报 `imageEnabled`、`imagePerDay`、`imageMbPerDay`。

### 4. 入场视觉联动、对账查询、审计与启动恢复
- **`apps/server/src/core/orchestrator.ts`**：抽出共享 `runEntryVision` 统一承接用户与外部带图消息的入场识图（`visionMode = 'vlm' | 'both'`，受 `activeEntryVisions` 与 `BrakeEpoch` 管辖），导出双门禁钩子 `setVisionHookForTest`。
- **`apps/server/src/core/repo.ts`**：新增 `hasMessageWithExtUploadId(agentId, uploadId)` 供崩溃恢复精准对账 SQLite。
- **`apps/server/src/core/extaudit.ts`**：新增三种审计动作 `upload_image`、`upload_expired`、`media_recovery` 及脱敏字段 `uploadId`、`mime`、`size`、`detail`（不含本机路径与图片字节）。
- **`apps/server/src/main.ts`**：服务启动时调用 `initExtMedia()` 执行崩溃自愈。

### 5. 前端设置面板与契约文档
- **`apps/web/src/lib/api.ts` & `apps/web/src/components/ExternalTab.tsx`**：对接 `imageEnabled`、`imagePerDay`、`imageMbPerDay`，新增「外部 agent 发图（v1.16.1）」配置区（总开关 + 每日张数/MiB 配额，运行时生效无需重启）。
- **`docs/reference/EXTERNAL-API.md` & `docs/reference/CONFIG.md`**：补齐 `/api/ext/uploads/image`、带图发送、错误码、附件脱敏口径及环境变量行号。

---

## 二、验收与手测状态

- **新增专项套件**：[`scripts/accept-ext-image.mjs`](../../scripts/accept-ext-image.mjs) **18 项**（已登记 `scripts/lib/suites.mjs`，先红 0/18 → 批 1 16/18 → 批 2 18/18）。
- **全量并行验收**：`node scripts/accept-parallel.mjs` 实测 **155/155 套 / 4893/4893 项全绿**（用时 562.6s），`accept-count` **0 漂**，`check-promises` **0 新增违规**，`npm run typecheck` **0 错**，`npm run build` 通过。

### 关键回归实测表

| 套件 | 实测结果 | 套件 | 实测结果 |
|---|---|---|---|
| `accept-ext-image` | **18/18** | `accept-vision-context` | **88/88** |
| `accept-ext-presence` | **13/13** | `accept-vision-modes` | **57/57** |
| `accept-external` | **72/72** | `accept-vision` | **41/41** |
| `accept-ext-chats` | **59/59** | `accept-brake-abort` | **21/21** |
| `accept-ext-structure` | **36/36** | `accept-outbound` | **27/27** |
| `accept-ext-wait` | **33/33** | `accept-settings-split` | **24/24** |
| `accept-ext-keys` | **28/28** | `accept-portable` | **33/33** |
| `accept-ext-admin` | **27/27** | `accept-proxy` | **30/30** |
| `accept-ext-pending` | **25/25** | `accept-v113-ui-and-small` | **18/18** |
| `accept-ext-audit` | **23/23** | `accept-config-doc` | **10/10** |

- **本机 `dist` 冒烟**：`dist` 已重建并经 `start.ps1` 独立重启，跨命令复验 `http://127.0.0.1:2333/api/health` 为 **`v1.16.1` / `schema v14` / `pid 86540`**，Vault 已解锁（`locked: False`, `providers: 8`），实测 `GET /api/external/settings` 返回 `enabled: true, imageEnabled: false, imagePerDay: 50, imageMbPerDay: 50`。
- **未手测与待批准项**：
  - 浏览器「设置 → 外部通道 → 外部 agent 发图」面板 UI 视觉与交互标注为 **未手测**；
  - `v1.16.0` + `v1.16.1` 尚未提交/推送 Git、尚未打包签名与发布 GitHub Release（均待六月点头）；
  - `D:\PodChat-remote`（停在 `v1.13.1-remote.1`）合并升级待六月点头；
  - DSH / zcode `wait` 工具层两格实测按既定计划延后至 `v1.18.0` 动 DSH 插件前执行；
  - 工作区 5 个历史未提交文件（2 张预设贴纸 png、`docs/PROCESS.md`、`scripts/make-update-notes.mjs`、`scripts/release-sign.mjs` 及 `.gitignore`、`todo/`、`.mcp-trash/`）继续保持原状。

---

## 三、升级与回滚说明

- **无数据库迁移**：维持 schema **v14**，零新增 npm 依赖，存量配置与外部密钥无需迁移。
- **默认关闭与即时回滚**：`external.image_enabled` 默认 `false`，升级对存量外部通道零影响；开启后如需止血，可在设置页直接关闭开关（上传与带图发送立即返回 `403 EXT_IMAGE_DISABLED`，无需重启服务）。
- **库外暂存目录**：暂存与回收文件位于 `data/blobs/.ext-staging/` 与 `data/blobs/.ext-trash/`，回退版本时可按需清理该隐藏目录，不影响既有 `data/blobs/` 内容寻址文件。
