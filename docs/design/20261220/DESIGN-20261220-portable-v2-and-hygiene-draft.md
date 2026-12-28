# DESIGN：v1.14.1 卫生插空批 & v1.19.0 便携版二期（不动 Schema）

> 基线：**v1.13.1 / schema v14 / 150 套 4811 项全绿、对账 0**（2026-12-20 03:48 实测）
> 状态：**§A `v1.14.1` 与 §B `v1.19.0` 均已全部落地验收（163 套 / 5097 项）**（原 v3.1 定稿于 2026-12-20 12:55，小克/小白/小嘎 3/3「能」、阻塞项 0；评审记录 → [`REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)；同步于 2026-12-29 by 知鱼）
> 来源：`todo/TODO.md:33-35,78-79`、`PLAN-20261211-remaining-roadmap.md`（R7 / B1 / B3 / B4 / B5 / C6 / C7）、`docs/KNOWN-ISSUES.md:50,240,246`
> by 知鱼 · 生成于 2026-12-20 04:28 · 更新于 2026-12-20 05:29（v3）

---

## 0. 一句话

本稿承载两块零 DB schema 改动（原定维持 v14；注：`v1.19.0` 实际沿用 schema v15 不变）的交付：**§A `v1.14.1` 卫生与结构插空批**（抢在 `AgentsTab.tsx` 896/900 行炸红线前拆模块 + 补齐冲突表情组 UI + 收口全套外部体验 E1 顶栏跟随全局 & E2 摘要/反思 `【名字·外部】` + 文档与 `RISK-ASSERTIONS` 核销 + `wait` 两格实测）与 **§B `v1.19.0` 便携版二期**（经首轮共识砍掉更新检查与托盘，纯聚焦 `POST /api/shutdown` 三重安全门 + 先排空落库后 abort 的 WAL checkpoint 优雅停机 + 便携首次引导），并在 §C 明确动 schema 远期项（C7/C10）的隔离门槛。

### 0.1 最需要评审的 5 个方向（v2 已按首轮阻塞项加固）

1. **`POST /api/shutdown` 三重安全门（补齐 Origin/Host 防跨站）**：单靠自定义 token 不替代浏览器边界检查——三重门收口为：① `localOnlyReason(req)`（回环 IP + 禁反代头）；② **`Host` 必为回环且强制拒绝任何携带 `Origin` 头的请求（返 `403 FORBIDDEN_ORIGIN`）**（该口专供本机 CLI/`launcher.mjs` 调，浏览器零入口）；③ `X-PodChat-Shutdown-Token` 与 `.runtime.json` 32 字节随机令牌 `timingSafeEqual` 匹配。
2. **修正优雅停机顺序防阻塞排空与防丢已计费落库 + 对齐超时层级（解决核心阻塞）**：
   - **绝不把 `await app.close()` 放在排空之前**（Fastify `app.close()` 会等待活跃长 HTTP/SSE/wait 连接结束，导致 2s 排空无法启动而被 8s 看门狗硬杀！）；
   - **正确顺序**：`shuttingDown = true`（`onRequest` 钩子拒新请求返 `503`，停接新 WS）→ 主动释放在途外部长轮询 `/wait` & `/events/wait`（`reason: 'interrupted'`）并停后台定时器 → **限时 `DRAIN_MS = 2_000 ms` 排空在途回合落库与 `cost_ledger` 记账** → 超 2s 仍未结束的在途回合才调 `abortChatActivity` 强停 → `closeWs()` → **`await Promise.race([app.close(), delay(2_000)])`**（此时长连接与 WS 均已释放，`app.close()` 毫秒级收口监听端口且带 2s 兜底上限绝不饿死 checkpoint）→ `PRAGMA wal_checkpoint(TRUNCATE)`（若 `busy > 0` 重试 1 次，仍 `busy > 0` 记 `WAL_CHECKPOINT_BUSY` 告警）→ `db.close()` → 删 `.runtime.json` → `process.exit(0)`；
   - **对齐超时梯度**：服务端总看门狗 **`8_000 ms`**，`launcher.mjs --stop` 轮询等待超时 **`10_000 ms`**（严格大于服务端 8s 看门狗，绝不再在 6s 提前 `taskkill` 截断 WAL checkpoint！）。
3. **砍掉更新检查与托盘 + 修正 `needsSetup` 老库误判**：按三方共识砍掉联网更新检查（移入后置，坚持零后台外连）与托盘；`needsSetup` 改为严格判 **`keyring.locked && !salt && !sentinelEnc && !sentinelDek`**（三键全无才弹首次设密向导，避免仅有 `salt` 的异常老库被误弹覆盖！）。
4. **`v1.14.1` 统一 `AgentsTab` 行数守卫口径 + 接管 E1/E2 全套**：统一守卫红线为 **`<= 900` 行**（覆盖 `settings/*.tsx` 与 `settings/agents/*.tsx`，拆分后预期各文件 `<= 450` 行，消除原 600 vs 900 双口径冲突），并补拆分后行为级回归测试；统一承接 **E1（群顶栏跟随全局提示）+ E2（摘要/反思 `【名字·外部】` 标注）**，不再与 `v1.16` 重复挂账。
5. **调度灵活性**：`v1.14.1` 仅硬约束「在任何动 Agent 设置页之前完成」，**不阻塞 `v1.15.0`**；`v1.19.0` 优雅停机与首启向导可按需再拆两小版。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | Schema 是否升级 | **不变（原定维持 v14；注：`v1.19.0` 实际沿用 schema v15 不变）** | `v1.14.1` 与 `v1.19.0` 全部零改表 |
| D2 | `AgentsTab.tsx` 拆分与守卫统一口径 | 拆出 `settings/agents/AgentProfileForm.tsx` 与 `settings/agents/AgentModelTierCards.tsx`；`accept-settings-split.mjs` 统一守卫 `settings/*.tsx` 与 `settings/agents/*.tsx` **均 `<= 900` 行**（预期实测各 `<= 450` 行），同步更新 `accept-v113-ui-and-small.mjs` 并补行为级回归 | 消除原 600 vs 900 口径打架，同时不削弱 900 行红线巡检 |
| D3 | E1 / E2 外部体验归属 | 统一归入 `v1.14.1`：E1（`ChatView.tsx` 顶栏 `rules_mode === 'inherit'` 提示）+ E2（`summarize.ts:636` / `reflect.ts:286` 复用 `formatAgentDisplayName` 标 `【名字·外部】`） | 解决 B6 双义并让 `v1.16.0` R4a 极简纯粹 |
| D4 | `POST /api/shutdown` 三重安全门 | ① `localOnlyReason(req)`（回环 + 禁反代头）；② `Host` 必为回环且**拒绝任何含 `Origin` 头的请求（403 `FORBIDDEN_ORIGIN`）**；③ `X-PodChat-Shutdown-Token` 常时比对 | 彻底防浏览器恶意网页 CSRF 与远端关停 |
| D5 | 停机顺序与 10s / 8s 超时梯度 | 拒新请求(503) & 释长轮询 → **2s 限时排空已计费落库** → 超时再 `abortChatActivity` → `closeWs()` → **`await Promise.race([app.close(), delay(2_000)])`** → `PRAGMA wal_checkpoint(TRUNCATE)`（`busy>0` 重试 1 次，仍 busy 记告警）→ `db.close()` → 删 `.runtime.json`；**服务端看门狗 `8s`，`launcher --stop` 等 `10s` 再兜底 `taskkill`** | 既防先 abort 丢已计费落库，又防 `app.close()` 等待长 HTTP/SSE 阻塞排空与 WAL checkpoint |
| D6 | 便携首次引导与更新检查 | 保留 `portable.json`（可选 `--setup`）+ Web `needsSetup`（`locked && !salt && !sentinelEnc && !sentinelDek`）；**砍掉更新检查与系统托盘**（移入后置观察） | 符合首轮共识：一期聚焦最核心的 WAL 安全停机与首启体验，零静默外连 |

---

## §A. `v1.14.1` 卫生与结构插空批（仅约束动 Agent 设置页之前，不阻塞 `v1.15.0`）

### A.1 拆 `AgentsTab.tsx`（B1，紧迫：896 / 900 行）

- **病灶**：`apps/web/src/components/settings/AgentsTab.tsx` 共 896 行（L890-896 含遗留废弃注释），距 900 行红线仅差 4 行。
- **改法（纯结构拆解，零行为变化）**：
  1. `AgentsTab.tsx`（预期 ~360 行）：保留 state / effects / `save()` / `remove()` / 顶部全局卡与左侧列表布局，删 L890-896 废弃注释；
  2. `apps/web/src/components/settings/agents/AgentProfileForm.tsx`（预期 ~260 行）：头像上传/移除/AvatarPicker、昵称/`@handle`/人设与底部共用参数（温度/`max_tokens`/说话权重/保存删除）；
  3. `apps/web/src/components/settings/agents/AgentModelTierCards.tsx`（预期 ~320 行）：左栏「高档（主档）」卡（原 L527-674）与右栏「省电档」卡（原 L676-803）；
  4. 守卫同步：扩展 `scripts/accept-settings-split.mjs` 同时巡检 `settings/agents/*.tsx` 的文件头与 **`<= 900` 行**统一红线，保持 `settings/` 顶层 `settings-decls.json` 47 项精确对账；同步更新 `scripts/accept-v113-ui-and-small.mjs:206-215` 指向 `AgentModelTierCards.tsx`；并把省电档/表单 payload 组装逻辑抽纯 helper 供行为单测直接验证，消除「只测行数测不出拆分回归」问题。

### A.2 设置页冲突表情组主动展示（B5）

- 在 `apps/web/src/components/StickerTab.tsx`（533 行）读取后端 `GET /api/stickers` 已返回的 `s.conflict` 字段：
  - `conflictCount > 0` 时顶部显示告警条 +「仅看冲突 / 查看全部」筛选切换；
  - 冲突卡片加红色「重名冲突」徽章 +「去改名」一键聚焦标签编辑框。

### A.3 外部通道两处小体验收口（E1 + E2）

- **E1（顶栏「跟随全局」提示）**：在 `apps/web/src/components/ChatView.tsx:253-277` 群聊标题区成员数旁，当 `chat.kind === 'group' && chat.rules_mode === 'inherit'` 时展示可点击轻徽章 `跟随全局`（点击跳转该群规则设置）。
- **E2（摘要与反思外部 agent 标识）**：在 `core/dto.ts` 抽出共用 `formatAgentDisplayName(agent)`（`agent.kind === 'external' ? '【' + agent.name + '·外部】' : agent.name`），由 `context.ts:1136-1140`、`summarize.ts:636-640` 与 `reflect.ts:286` 统一调用。

### A.4 文档核销与 `wait` 两格实测（B3 / B4 / B9）

- 合并 `docs/reference/RISK-ASSERTIONS-v0.21.12.md` #52-#59 至主表 `docs/reference/RISK-ASSERTIONS.md`；
- 删 `todo/TODO.md:46-51` 过时代理条，修正 `docs/HANDOFF.md` 与 `docs/KNOWN-ISSUES.md:310` 过时快照；
- 配合六月在 DSH / zcode 实测 `podchat_wait(timeoutSec=60/120/240)` 回写结论（供 `v1.17.0` 参考）。

---

## §B. `v1.19.0` 便携版二期（C8 + C9，不动 Schema）

### B.1 优雅停机引擎与 `POST /api/shutdown`（C9）

1. **运行态令牌（`apps/server/src/main.ts`）**：启动生成 32 字节随机 `shutdownToken` 存内存并写 `.runtime.json`（绝不通过任何 GET 接口或日志暴露）。
2. **`POST /api/shutdown`（`apps/server/src/api/routes/system.ts`）三重门**：
   - ① `localOnlyReason(req)`（`routes/shared.ts:136-145`：回环 IP + 禁反代头，否返 `403 LOCAL_ONLY`）；
   - ② 校验 `Host` 属于回环（`127.0.0.1` / `localhost` / `[::1]`）且**存在任意 `Origin` 头一律拒绝返 `403 FORBIDDEN_ORIGIN`**（浏览器跨站/网页诱导零入口）；
   - ③ `x-podchat-shutdown-token` 经 `crypto.timingSafeEqual` 精确匹配 `shutdownToken`（否返 `403 INVALID_SHUTDOWN_TOKEN`）；
   - 通过即返 `202 { ok: true, shuttingDown: true }` 并在 `setImmediate` 调单飞 `gracefulShutdown('api_shutdown')`（并发重复请求复用单飞状态均返 `202`，绝不重复执行停机）。
3. **先排空后 abort 的单飞优雅停机 `gracefulShutdown(reason)`（`main.ts:280-297` & `db/index.ts:772-781`）**：
   - 全局 `shutdownPromise` 单飞 + **`8_000 ms`** 硬看门狗兜底退出；
   - 严格顺序（**`app.close()` 必须位于排空、abort 与 `closeWs()` 之后，绝不阻塞 2s 排空窗口**）：
     1. 置 `shuttingDown = true`，`onRequest` 钩子对非 `/api/health` 新请求立返 `503 SHUTTING_DOWN` 并拒接新 WS 升级；
     2. 立即唤醒释放所有在途外部长轮询 `/wait` & `/events/wait`（`reason: 'interrupted'`）并停止全部后台定时器；
     3. **限时排空在途回合（`DRAIN_MS = 2_000 ms`）**：向在途回合发柔和停机信号，优先等待接近完成的 turn 与 `cost_ledger` 写盘自然收尾；超过 `2_000 ms` 仍未退出的在途流/工具才调 `abortChatActivity(chatId)` 强中断（保住已计费落库，不误杀刚写完的回合）；
     4. `closeWs()`（主动关闭全部前端 WS 连接）；
     5. **`await Promise.race([app.close(), delay(2_000)])`**（此时长轮询、在途回合与 WS 均已释放，`app.close()` 毫秒级关闭监听端口并收尾短响应；附 2s 兜底上限防止个别异常半开 TCP 饿死后续 WAL checkpoint）；
     6. **`closeDb({ checkpoint: true })`**：执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并检查 `{ busy, log, checkpointed }`；若 `busy > 0` 短等 200ms 重试 1 次；若仍 `busy > 0` 记显式告警日志 `WAL_CHECKPOINT_BUSY`（不吞错也不死等），随后 `db.close()`；
     7. 删除 `.runtime.json` → `process.exit(0)`。
   - `SIGINT` / `SIGTERM` 统一委托 `gracefulShutdown`。
4. **便携启动器超时对齐（`scripts/portable/launcher.mjs:206-218, 421-434`）**：
   - `--stop` 与 Windows 前台 `Ctrl+C` 均先读 `.runtime.json` 调 `POST http://127.0.0.1:${port}/api/shutdown`（带 `X-PodChat-Shutdown-Token`，不带 `Origin`），轮询等 PID 退出最多 **`10_000 ms`**（严格大于服务端 `8_000 ms` 看门狗！），超时才兜底 `taskkill /PID ... /T /F`。

### B.2 便携包首次启动引导（C8）

1. **目录选择（`launcher.mjs`）**：优先级 `process.env.DATA_DIR` > 同目录 `portable.json`（`{ "dataDir": "..." }`）> 默认 `./data`；提供可选命令行 `launcher.mjs --setup` 交互选目录写 `portable.json`，双击启动零阻塞。
2. **Web 首屏首次口令向导**：
   - `GET /api/bootstrap` 在 `lock` 增只读布尔 `needsSetup`：仅当 **`keyring.locked && !getSetting(SALT_KEY)?.plain && !getSetting(SENTINEL_KEY)?.enc && !getSetting(SENTINEL_KEY + '.dek')?.enc`**（三键全缺失）时为 `true`（仅有 `salt` 缺 `sentinel` 的异常老库不误弹全新初始化！）；
   - 前端检测 `lock.locked && lock.needsSetup` 展示首次设密引导卡（含数据目录提示与两遍确认口令），提交走既有 `POST /api/unlock`。

---

## §C. 动 Schema 远期项隔离门槛（不进 v1.14~v1.19）

| 项 | 现状与隔离理由 | 未来立项门槛 |
|---|---|---|
| **C7 连聊断点续跑** | 实测 `orchestrator.ts`/`roundreg.ts` 接龙轮次态全在内存，持久化必须升 schema v15 且带重启误烧钱风险 | 单开 schema v15 DESIGN + 推荐重启仅显「手动恢复未完接龙」按钮而非自动续跑 |
| **C10 发布箱未读游标** | 实测 `files.ts:1266` 仅按 `mtime` 倒序，需新增游标表升 schema | 确认 `system_note` + `mtime` 不够用后再单开 schema 版 |

---

## 4. 迁移 / 回滚

- **迁移**：两版均零迁移（`v1.14.1` 维持 schema v14，`v1.19.0` 实际沿用 schema v15 不变）；无 `portable.json` 自动沿用 `./data`。
- **回滚**：纯代码回退即可；WAL checkpoint 仅将标准日志合入主库，100% 向后兼容。

---

## 5. 验收标准

### 5.1 `v1.14.1` 卫生批验收（新增 `scripts/accept-v1141-hygiene.mjs`，预计 12 项）

1. `scripts/accept-settings-split.mjs` 全绿，覆盖 `settings/*.tsx` 与 `settings/agents/*.tsx` 统一 **`<= 900` 行**红线（并核实 `AgentsTab.tsx` 实测已远低于红线）。
2. `scripts/accept-v113-ui-and-small.mjs` 同步更新后全绿 + 抽出的 Agent 表单/省电档 payload 组装纯函数行为单测通过（覆盖拆分后保存、省电档切换、头像变更不回归）。
3. 表情冲突（B5）：2 个同标签表情 `GET /api/stickers` 均带 `conflict: true`，改名其一后均归 `false`；验证 `StickerTab.tsx` 渲染冲突条、筛选与徽章。
4. E1 & E2：`ChatView.tsx` 对 `rules_mode === 'inherit'` 渲染「跟随全局」；构造含外部 agent 发言的会话，触发 `summarize` 与 `reflect` 构造均输出 `【<name>·外部】`。
5. `docs/reference/RISK-ASSERTIONS.md` 包含原 `#52`~`#59`。

### 5.2 `v1.19.0` 便携二期验收（新增 `scripts/accept-portable-shutdown.mjs`，预计 14 项）

1. **三重安全门**：① 带 `X-Forwarded-For` 返 `403 LOCAL_ONLY`；② 带跨站 `Origin: https://evil.example`（即使 token 正确！）必返 `403 FORBIDDEN_ORIGIN`；③ 无 token / 错 token 返 `403 INVALID_SHUTDOWN_TOKEN`；④ `/api/health` 与 `/api/bootstrap` 全文绝不含 `shutdownToken`。
2. **并发 shutdown 单飞**：并发 3 路合法 `POST /api/shutdown` → 全部返 `202`、仅执行 1 次停机、退出码 `0`。
3. **先排空落库后 abort & 不被长连接阻塞（核心行为断言）**：同时挂起一条长 `/wait`（`timeoutSec=30`）与一个 500ms 写库回合 → 立刻发 `POST /api/shutdown` → 断言新请求立即返 `503`、长 `/wait` 立即以 `interrupted` 退出不卡 `app.close()`、500ms 回合在 2s 排空期内完整写库（含 `cost_ledger`）不丢失、随后 WAL 截断归零且总退出耗时 `< 4s`（远早于 8s 看门狗）。
4. **空闲停机 WAL 截断归零**：隔离子进程写入 20 条确认 `app.db-wal > 0` → 调 `POST /api/shutdown` → 在 `<= 8s` 看门狗内以退出码 `0` 退出、`.runtime.json` 已删、`app.db-wal` 不存在或 0 字节、单拷主库 `app.db` 20 条全可读。
5. **WAL `busy > 0` 降级断言**：另开独立 SQLite 读事务故意持锁阻止 `TRUNCATE` → 触发 shutdown → 断言记录 `WAL_CHECKPOINT_BUSY` 告警日志且服务仍在看门狗内干净退出不挂死。
6. **`launcher.mjs --stop` 10s 超时梯度验证**：验证先走 `/api/shutdown`（且配置等待上限 `10_000 ms > 8_000 ms`），退出后 WAL 归零。
7. **首次引导 `needsSetup` 边界**：① 全新空库 `needsSetup === true` → 首密解锁后 `false`；② 构造仅有 `crypto.salt` 缺 `sentinel` 的异常老库 → **`needsSetup === false`**（绝不误弹覆盖向导！）；③ `portable.json` 自定义 `dataDir` 生效。

---

## 6. 开放问题（待评审 & 六月拍板）

1. **Q1（与总纲 Q7 联动）**：确认砍掉便携版联网更新检查与系统托盘，一期只做「优雅停机 WAL checkpoint + 首启引导」，并确认停机时序（先排空 2s 落库 → 超时再 abort → 服务端看门狗 8s / `launcher` 兜底 10s）？
   - **默认建议**：全部按此执行。
2. **Q2**：`v1.14.1` 卫生批紧跟 `v1.14.0` 插空做（不阻塞 `v1.15.0`，但硬约束在动任何 Agent 设置页前必须做完）？
   - **默认建议**：是。
3. **Q3**：`.runtime.json` 存放 `shutdownToken` 与 `.ext-key` 同级用户目录权限，停机即删、绝不进 `backupDb()`？
   - **默认建议**：是。

---

## 7. 变更记录

- **v1（2026-12-20 04:28 · by 知鱼）**：初稿。
- **v2（2026-12-20 05:16 · by 知鱼）**：按首轮三方评审全部阻塞项修订，**§0.1 / §0.2 / §A / §B / §5 / §6 同步**：① 砍掉更新检查与系统托盘；② 合并全套 E1/E2 外部体验进 `v1.14.1` 并统一 `AgentsTab` `<= 900` 行守卫口径 + 增行为级回归；③ `POST /api/shutdown` 补齐 `Host` + 拒绝任意 `Origin`（`403 FORBIDDEN_ORIGIN`）三重门；④ 尝试先排空后 abort 停机序；⑤ `launcher --stop` 兜底等待由 6s 调至 `10s`（严格大于 8s 看门狗）；⑥ 修正 `needsSetup` 仅在三键全无时为 `true`，防老库误弹。
- **v3（2026-12-20 05:29 · by 知鱼）**：按第二轮对账唯一阻塞项修订，**§0.1 / §0.2 / §B.1 / §5.2 / §7 同步**：将 `await Promise.race([app.close(), delay(2_000)])` 移至「拒新请求 503 → 释放长轮询 `/wait` → 2s 排空落库 → 超时 `abortChatActivity` → `closeWs()`」之后、WAL checkpoint 之前，彻底消除 Fastify `app.close()` 等待长 HTTP/SSE 阻塞排空窗口导致看门狗截断落库的隐患，并同步升级验收 #3（同测长 `/wait` + 500ms 写库并行）。
