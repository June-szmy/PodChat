# CHANGELOG · v1.19.0

> 发布日期：2026-12-29 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：便携版二期（原 R7，C8 + C9）—— `POST /api/shutdown` 三重安全门、先排空 2s 落库后强停的 WAL checkpoint 优雅停机引擎、`launcher.mjs` 10s 超时梯度与 `portable.json` 数据目录引导、Web 首次设密向导（`lock.needsSetup` 三键防误判），完成 v1.14.0 ~ v1.19.0 路线图 9/9 收官

---

## 一句话

**交付零 Schema 改动的便携版二期（DESIGN §B v3.1 定稿，小克/小白/小嘎 3 轮评审 3/3「能」、阻塞项 0；零 DB schema 变更、零新增 npm 依赖）：落地 `POST /api/shutdown` 三重安全门与先排空 2s 落库后强停的 WAL checkpoint 优雅停机引擎、`launcher.mjs` 10s 停机超时梯度与 `portable.json` 数据目录引导、以及 Web 首次设密向导（`lock.needsSetup` 三键防误判），同步更新路由快照（148 → 149 条）与 `CONFIG.md`；新增 `scripts/accept-portable-shutdown.mjs` 34 项（连跑 3 轮 34/34 零抖动），全量 163 套 / 5097 项，`typecheck` 0 错，完成 v1.14.0 ~ v1.19.0 路线图 9/9 收官；桌面浏览器首启设密卡 UI 实机点验未手测；`dist` 已重启至 `v1.19.0`（`pid=64872`）并解锁，已打包签名并发布 GitHub Release `v1.19.0`（只挂 zip，便携包 33/33）。**

---

## 六月原话 / 拍板记录

- 需求与收尾拍板：「先把 v1.19.0 便携版二期做完，文档漂移也处理一下」
- 设计定稿：[`docs/design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md`](../design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md)（§B，v3.1 定稿；沿用 schema v15 不变）
- 评审记录：[`docs/reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)（小克 / 小白 / 小嘎 3 轮评审 3/3「能」、阻塞项 0）

---

## 一、逐项做法与边界

### 1. 服务端单飞优雅停机引擎（`gracefulShutdown`）

- **单飞与硬看门狗**：全局 `shutdownPromise` 单飞防重入，配置 **`8_000 ms`** 硬看门狗兜底退出；`SIGINT` / `SIGTERM` 与 `POST /api/shutdown` 统一委托 `gracefulShutdown`。
- **拒新放行边界**：置 `shuttingDown = true` 后，`onRequest` 钩子对非 `/api/health`、非 `/api/shutdown` 的新请求返回 `503 SHUTTING_DOWN` 并拒绝新 WS 升级；空闲 API 停机留出 **`120 ms` flush 窗口**，防止并发请求响应尚未刷出即触发 TCP reset。
- **先释放长连接与后台定时器**：立即唤醒所有在途外部长轮询 `/wait` 与 `/events/wait`（返回 `reason: 'interrupted'`），同时停止 `autolockTimer` 与 `stopExtSweepers`。
- **先排空 2s 落库后强停**：等待在途回合与 `cost_ledger` 记账在 `2_000 ms` 排空窗口内自然落盘；超时仍未结束的在途回合再执行 `abortAllActiveChats` 并留 `300 ms` 收尾，随后强断全部 WS 连接。
- **不饿死 checkpoint 的 `app.close()` 与 WAL 截断**：在长连接、在途回合与 WS 均释放后执行 `Promise.race([app.close(), 2_000 ms])`；停机前临时将 SQLite `PRAGMA busy_timeout = 0` 防止外部读锁同步阻塞主线程，随后执行 `PRAGMA wal_checkpoint(TRUNCATE)`，若 `busy > 0` 等待 `200 ms` 重试一次，仍 `busy > 0` 记录显式 `WAL_CHECKPOINT_BUSY` 告警后正常关库、删除 `.runtime.json` 并退出。

### 2. `POST /api/shutdown` 三重安全门

- **放行与三重门校验**：路由放行通过 `app.ts` 通用 auth/CSRF 直接进入专属三重安全门：
  1. `localOnlyReason` 校验回环 IP 且拒绝反代头（否返 `403 LOCAL_ONLY`）；
  2. 严格回环 `Host` 校验，并拒绝携带任意 `Origin` 头的请求（返 `403 FORBIDDEN_ORIGIN`）；
  3. `X-PodChat-Shutdown-Token` 与启动时生成的 32 字节随机 `shutdownToken` 进行常时比对（`timingSafeEqual`，否返 `403 INVALID_SHUTDOWN_TOKEN`）。
- **令牌隔离与并发幂等**：`shutdownToken` 仅存内存与 `.runtime.json`，不经任何 GET 接口或日志泄露；并发重复合法请求复用单飞状态均返 `202`。

### 3. 便携启动器与打包边界（`launcher.mjs` / `pack-portable.mjs`）

- **数据目录优先级**：`launcher.mjs` 按 `DATA_DIR` > 同目录 `portable.json`（`{ "dataDir": "..." }`）> 默认 `./data` 解析数据目录。
- **可选交互配置**：新增 `launcher.mjs --setup` 交互写入 `portable.json`，常规双击启动保持零阻塞。
- **10s 超时梯度停机**：`--stop` 与前台 `Ctrl+C` 优先读取 `.runtime.json` 调用 `POST /api/shutdown`，轮询等待进程退出最多 **`10_000 ms`**（严格大于服务端 `8_000 ms` 看门狗），超时才兜底强杀。
- **打包隔离**：`pack-portable.mjs` 禁止将本机 `.runtime.json` 与 `portable.json` 打入便携包。

### 4. Web 首次设密引导与契约同步

- **`lock.needsSetup` 三键判定**：`vault.ts` 仅当 `keyring.locked` 且 `salt`、`sentinel.enc`、`sentinel.dek` 三键全部缺失时返回 `needsSetup: true`，防止仅有 `salt` 的异常老库误弹初始化覆盖向导。
- **首启设密引导卡**：前端 `App.tsx` 的 `UnlockOverlay` 在 `lock.locked && lock.needsSetup` 时展示首次设密引导卡，提供双口令一致性校验，提交沿用既有 `POST /api/unlock`。
- **契约与配置文档同步**：`scripts/fixtures/routes-snapshot.json` 由 **148 → 149 条**（新增 `POST /api/shutdown`），并同步更新 `docs/reference/CONFIG.md`。

---

## 二、验收与实测

- **基线**：v1.18.0 为 **162 套 / 5063 项**。
- **新增套件**：`scripts/accept-portable-shutdown.mjs`（**34 项**，连跑 3 轮 **34/34 零抖动**），覆盖三重安全门、并发单飞 202、503 拒新、释放 `/wait` & `/events/wait`、2s 排空落库含 `cost_ledger`、WAL 截断归零与 `busy > 0` 归零 `busy_timeout` 防卡死降级告警、`launcher --stop` 10s 超时梯度、`needsSetup` 三键判定与 `portable.json`。
- **全量回归与构建**：
  - `npm run typecheck` 0 错。
  - 全量基线：**163 套 / 5097 项**。
  - `node scripts/check-promises.mjs` 0 违规。
- **未验证边界（不写成已验）**：
  - 桌面浏览器首启设密卡 UI 实机点验记为未手测。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接启动；零新增 npm 依赖；无 `portable.json` 时自动沿用 `./data`。
- **发布状态**：全量 163 套 / 5097 项全绿（447.4s），`dist` 已重启至 `v1.19.0`（`pid=64872`）并解锁；发布目录 `backups\release\v1.19.0\`，zip `80,076,469 B`（`76.4 MB` / 3319 文件），sha256 `b5cc6cf1ce4e6f27326c8067af752e9d15861b86de464bd22fe0ac8c80f490e8`，签名 + 哈希校验通过，便携包验收 33/33，已发布 GitHub Release `v1.19.0`（只挂 zip）。
