# 变更记录 · v1.9.1（2026-12-10）

> 基线：v1.9.0 / schema v14 / 133 套 4422 项全绿
> 结果：**134 套 / 4446 项全绿**、对账 0；schema **v14 不变**（无迁移）
> 施工单：[`plans/20261210/PLAN-20261210-v1.9.1.md`](../plans/20261210/PLAN-20261210-v1.9.1.md)（v3 定稿）
> 评审：[`reviews/20261210/REVIEW-20261210-v1.9.1.md`](../reviews/20261210/REVIEW-20261210-v1.9.1.md)（小白 / 猫猫 / 小嘎，3 轮 + 六月补问 1 轮，3/3「能」）

一句话：口令口有闸、解锁不卡站、搜索超时不丢命中、成员名单不再被截。

## 1. 口令口（B1）

### 1.1 失败限流

- **病灶**：`/api/unlock`（`api/routes.ts:204`）与 `/api/passphrase`（`:232`）直接调 vault，零失败计数；LAN 令牌那套限流（`lan.ts:246-274`）只管令牌，且 `app.ts:80` 对回环放行 —— 能打 API 的客户端可以一直试口令。
- **改法**：新增 `core/authlimit.ts`（进程内）：**两个口共用一份计数**，按归一化后的客户端地址（`::1` / `::ffff:127.0.0.1` / `127.0.0.1` → `local`）；10 分钟错 8 次 → 锁 5 分钟，锁期一律 `429` + `Retry-After`，**不续期、不累加**；成功清零；排队请求执行前再查一次。
- **边界**：进程内计数（重启清零，写进 KNOWN-ISSUES）；首次设口令（还没口令可猜）不算失败；`/api/lock` 不被闸拦。
- **断言**：前 8 次错回 401、第 9 次 429；锁期正确口令也 429；两次 429 的剩余秒数不增加；到期后正确口令能解；两种源写法合计 8 次就封口。

### 1.2 scrypt 改异步 + 整段单飞

- **病灶**：`crypto/envelope.ts:11/30` 用 `crypto.scryptSync(N=2^17,r=8)` 派生 KEK，峰值约 128MB、同步占主线程；解锁一次、改口令两次、首次设口令一次都卡全站。
- **改法**：`deriveKek` 改成 `crypto.scrypt` 异步（参数与 key 长度不变）；`vault.ts` 的 `setPassphrase` / `unlockWithPassphrase` / `changePassphrase` 改 async，`api/routes.ts` 三处 `await`。新增 `withPassphraseOp` 单飞闸，**覆盖「读哨兵 → 派生 → BEGIN/提交 → setKek」整段，`lock()` 也进同一道闸**。
- **边界**：`autoUnlockCandidates()`（master.key 路径）不动；`changePassphrase` 的 `BEGIN IMMEDIATE` 与「scrypt 在 BEGIN 之前」的口径不动；`setKek` 时机与擦 KEK 不变。
- **断言**：源码无同步 scrypt 调用；解锁期间 `/api/health` 单次 < 500ms；并发两次改口令恰好一次成功、另一次 401，新口令能解、旧口令解不开。

## 2. 检索（B2）

### 2.1 `grep_file` 边搜边回传

- **病灶**：worker 把 hits 攒在本地，只在「文件读完 / 全部扫完」回传；单文件超时 `terminate` 就把该文件已匹配的全丢（`:243` / `:279` / `:321-333`）。
- **改法**：worker 每攒够 20 条命中就 `postMessage({type:'file-hits'})`（只带本批增量），每个文件收尾再带一批；父进程按 `path:line` 去重合并。超时文件**超时前已回传的部分保留**。
- **断言**：造「前半段命中、后半段卡死」的文件 → 超时后 ≥20 条命中仍在、该文件仍被报超时、结果无重复行。

### 2.2 并发槽唤醒复查

- **病灶**：`withSlot` 用 `if` 等槽，唤醒时不复查 —— 多个等待者被同时叫醒会插队超过 `GREP_CONCURRENCY`。
- **改法**：改 `while` + 唤醒后复查；导出供验收直接压。
- **断言**：5 个任务同时排队，峰值并发 ≤ 2。

## 3. 骨架段（B3）

- **病灶**：成员名单拼在 `rules` 段里（`context.ts:379/406-407`），每个成员 25~30 字，7 人 ≈ 1290 顶穿 1280；`truncateSkeleton` 从段尾砍，先砍机制句、人再多会砍到名单。
- **改法**：成员独立成 `members` 段（排在 `rules` 之后），**不吃** `SKELETON_MAX_CHARS` 预算；自家硬顶 `MEMBERS_MAX_CHARS = 400`，超了按人数截并留一行「还有 N 位成员没列出来」。`rules` 段只留一句「成员名单见下面「## 成员」段」。
- **边界**：私聊没有成员段；`segmentHashes` 新增 `members`（prompt cache 前缀会重新预热一次，属预期）；8 人群的 `skeletonDropped` 只来自 memory / rules。
- **断言**：8 人群其他成员全在静态段、有 `## 成员` 段、旧写法「成员：我（」消失、骨架段没被截、私聊没有成员段。

## 4. 卫生（B4，**已删除**：2026-12-10 21:05 六月点头）

- **取证**：`1.cmd` 内容 = `node dist/server.js` + `pause`（双击启动器）；`scripts.bak/` 是旧验收脚本的整份副本（`.gitignore` 忽略，不在库）；引用检索：`pnpm-lock` / `1.cmd` / `scripts.bak` 在 `package.json`、`scripts/`、`start.ps1`、现行 `docs/` 里**没有调用点**（命中的都是历史备份文档与注释）。
- **删除**：`pnpm-lock.yaml`（保留 `package-lock.json`，`npm ci --dry-run` 正常解析 49 个包）、`1.cmd`、`scripts.bak/`。
- **一并说明**：`scripts.bak/accept-ollama.mjs` 是 v1.8.1 已决定删除的旧套件副本（`scripts/` 里早已没有它），不再单独保留。

## 5. 验收

- 新增 1 套：`accept-unlock-limit` 15 项。
- 扩 2 套：`accept-grep` 40 → **44**（4 项：超时前命中保留 / 超时文件仍报出 / 去重 / 并发峰值）；`accept-memory-rules` 48 → **53**（4 项：8 人全名单 / 有 members 段 / 旧写法消失 / 私聊没有成员段 / 骨架段没被截）。
- 全量 **134 套 / 4446 项**全绿、对账 0；双端 `tsc --noEmit` 0；`npm run build` + 重启 dist + `/api/health` = `version 1.9.1 / design v1.9.1 / schema 14`，vault 已用 `podchat-smoke` 解锁。

## 6. 行为变化与升级提示

- 连续错口令 8 次会锁 5 分钟（锁期正确口令也拒）；解锁/改口令请求排队，慢一点点但不再卡站。
- `grep_file` 的返回可能比以前多几条（超时前已匹配的），`timedOut` 仍会列出被掐的文件。
- 8 人以上的群静态段多了「## 成员」段；`segmentHashes` 变了，升级后第一次请求会重新预热 prompt cache。

## 7. 没验过的东西

- 限流只验进程内；多实例不在保护范围（本来就单实例）。
- scrypt 单飞只在并发 2 次的场景验过，没压更高并发。
- `grep_file` 的超时用慢正则造，真实 4MB 文本 + 复杂正则没压。
- 8 人阈值是推算；真实 8 人群没跑过模型。
- B4 的删除未执行（等六月点头）。

by 知理 · 2026-12-10
