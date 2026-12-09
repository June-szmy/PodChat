# v1.8.1 —— 猫猫版全库审查的修复批（8 条）

> 2026-12-10 · schema 仍 **v14**（不动库）· 验收 **130 套 / 4379 项**（见文末数字）
> 上一版：[v1.8.0](./CHANGELOG-v1.8.0.md)（外部身份当自动化用）
> 施工单：[PLAN-20261209-v1.8.1.md](../plans/20261209/PLAN-20261209-v1.8.1.md)（v5.1 定稿）
> 评审：[REVIEW-20261209-v1.8.1-review-fixes.md](../reviews/20261209/REVIEW-20261209-v1.8.1-review-fixes.md)（小克 / 小嘎 / 猫猫，5 轮全「能」）

## 六月的话

> 「你妹给你的报告你检查一下」→（复核后）「这份是猫猫写的不是小嘎。你要不先整理个修复方案，然后拉个群和小克、小嘎、猫猫讨论一下吧」
> →「拍板的按你建议来就行，先1.8.1吧」

## 一句话

把猫猫那份 v1.8.0 全库审查里**真正够 P0/P1 的 8 条**修掉：越权读历史、占位污染上下文、LAN 令牌轮换、`.js` 打开即执行、mention/权重、改口令事务、子轮异常收尾、回收站与发布区。

## 逐项

### ① 外部 `?before=` 不再越过入群下界（P0-1）

**病灶**：`ext.ts:1667` 把 `before` 抬成 `Math.max(before, floor + 1)`，而 `before` 模式又把 `since` 传成 `undefined`；`repo.ts` 的 SQL 只剩 `seq < ?`，没有 `seq > floor`。新入群的外部 agent 用 `?before=0&limit=200` 能读出最多 200 条入群前历史，同时绕过 `readWindow`。

**改法**：`extReadMessages()` 的 `floor` 改成**必填并永远进 SQL**（`seq > floor` 是查询层防线，不再依赖调用方记得传）；`ext.ts` 删掉那个 `Math.max`，`before` 原样下传；`/wait` 也传 `rc.floor`。`before=0` 时 SQL 自然得到空集，不加早退特判、不加 `atFloor` 字段。

**断言**：`accept-review-fixes` 4 项：`before=0` 空、`before=floor+1` 空、`before=floor+50` 只回窗口内、老成员窗口内翻页仍能读到。

### ② 未定稿与占位不再污染 L1 / 摘要 / 反思（P1-1）

**病灶**：子轮开始前给所有 speaker 插 `queued` 空占位；`visibleMessages` / `lastAgentMessage` 都不排它。后果：刹车 1 的 `prevText` 恒空（永不触发）、L1 拼出空 `assistant`、摘要/反思的水位线越过未定稿后把同轮回复永久吞掉。

**改法**：`visibleMessages` 加 `includeUnfinished`（**默认 false**），默认排 `queued/streaming`；`aborted` 只排**占位**（`body.placeholder:true` 或存量「（本轮提前收束：」文案），用户点停止的半截 aborted 保留；`interrupted` 只在正文为空时排。`lastAgentMessage` 用同一套判据；只有 UI 消息列表显式开 `includeUnfinished`。水位线取「已定稿最后一条」的 seq，`minPendingSeq` 只统计 `queued/streaming`（崩溃后的 `interrupted` 由启动 `reconcileStale()` 转终态）。

**断言**：`accept-review-fixes` 5 项（`lastAgentMessage` 跳过 queued、默认不返回未定稿、开关能看见占位、占位 aborted 排/半截留、空 interrupted 排/半截留）+ `accept-brakes` 回归。

### ③ LAN 令牌轮换真的作废旧令牌（P0-3）

**病灶**：`PUT /api/lan {rotate:true}` 只写库，`refreshActiveToken()` 全仓零调用；旧 Bearer/cookie 重启前一直有效，新令牌换完 cookie 立刻 401。`/api/lan` 还硬编 `process.env.PORT || 2333`。

**改法**：`rotateLanToken()` 内部写库后调 `refreshActiveToken(next)`；`ServerDeps` 加 `port`，`main.ts` 把 `findFreePort` 的实际端口传进路由，`/api/lan` 的 `port/urls` 不再猜。

**断言**：4 项：旧令牌 200 → 轮换后 401、新令牌 200、新 cookie 200、`/api/lan` 端口等于实际监听端口。

### ④ 「打开文件」按解析后的真实后缀判（P0-6）

**病灶**：`/api/files/open` 用未规范化的 `rawPath` 查后缀，而 `absOfVirtual` 会剥末尾 `.`/空格 —— `self/x.ps1.` 直接放行；`HIGH_RISK_EXT` 还不含 `.js`（可写、Windows 默认 `WScript.exe` 打开）；`open-workspace` 只检 `req.ip`，漏反代头。

**改法**：先解析出 `abs`，再 `path.extname(abs)` 查黑名单；黑名单补 `.js/.jse/.wsf/.wsh/.vbe/.url/.msc/.cpl/.jar/.chm`；`reveal` 不做后缀限制（只定位）；`open-workspace` 统一走 `localOnlyReason()`。

**断言**：3 项：`.js` 403、尾点后的 `.ps1` 403、带 `x-forwarded-for` 的 open-workspace 403。

### ⑤ mention 生效 + 权重不再被覆盖（P1-2）

**病灶**：`pickSpeakers` 入参没有 `speak_policy`，全仓只有自动接力的刹车读它；`weightFor` 直接返回字面量 `1/0.3`，把每个 agent 配的 `speak_weight` 丢掉。

**改法**：`noPool` 追加 `respectMention && group && speak_policy === 'mention'`；只有**普通用户发言**传 `respectMention`，外部 `/round`、继续/重试、DM 不受影响。`speak_weight <= 0`（含 NaN / Infinity）在进池前过滤；`weightFor` 改成乘算保留个人权重。

**断言**：4 项：mention 没 @ 不抽人、@ 了只回被点的人、`speak_weight=0` 不被抽中、权重 1:1 与 3:1 的抽样对照。

### ⑥ 改口令走事务 + 擦 KEK（P0-8）

**病灶**：逐条 UPDATE 每条 autocommit，哨兵两条 `setSetting` 也不是原子；中途失败会让部分 provider 的 DEK 与哨兵永久失配。`oldKek/newKek` 不擦，`setKek` 覆盖旧 buffer 前也不擦。

**改法**：scrypt 前置；`BEGIN IMMEDIATE` 包住逐条重包裹 + 哨兵写入 + **事务内用新 KEK 解一遍刚写的哨兵**，通过才 COMMIT；COMMIT 后 `setKek`；`catch` 回滚；`finally` 擦两个 KEK；`setKek` 覆盖前 `this.kek?.fill(0)`。

**断言**：3 项：改口令成功、旧口令 401、新口令能解锁；`accept-passphrase` 12 项回归。

### ⑦ 子轮异常后不再留「排队中」（P1-13b）

**病灶**：`runSubRound` 的 for 循环无 `try/finally`，`skipRemaining` 只在两条正常分支调用；异常会让后面的占位永久 `queued`。`setQueue` 还把已说完的人标回 `queued`。

**改法**：循环包 `try/finally`；正常刹车仍 `skipRemaining`（写「本轮提前收束」人话 + `placeholder:true`），异常路径改走 `abortPending`（只置 `aborted`、不写正文；已有半截正文的保留）；两条路径都幂等，只处理仍 `queued/streaming` 的占位；队列只报未轮到的。

**断言**：2 项：一轮跑完没有 queued/streaming 残留、debug 队列清空。

### ⑧ 回收站配额与发布区所有权（P1-10a/b）

**病灶**：`deleteFileOpAsync` 进回收站前完全不查 `TRASH_QUOTA_BYTES`（agent 的 `delete_file` 正是这条路）；同步删除只判「当前用量 > 50MB」，不计入待删体积、purge 后不复检。`writeFileOp`/`writeFileOpAsync`/`appendFileOp` 写 `shared/` 已存在文件前不查 `publishOwnedBy`，覆盖后反而记一条 `publish_write` 取得删除权。

**改法**：抽 `ensureTrashRoom(agentId, incoming)`（当前用量 + 本次体积 > 50MB → purge → 重算 → 仍超 `trash_full`），同步/异步共用；异步按 agent 串行化。写入口加 `publishTakeover`：发布区已存在且不是自己写的 → `publish_not_owned`，新建自己的仍可写。

**断言**：5 项：异步删 600KB 成功、再删 600KB `trash_full`、同步删也受配额、覆盖用户文件被拒、追加用户文件被拒。

## 行为变化（升级前要看）

`speak_policy=mention` 以前只在自动接力里读；现在**群聊普通发言**也读 —— 默认 `mention` 的群没被 @ 就不再抽人。DESIGN §7.2 写明 mention 是默认策略，这一版把它兑现。

- 「吐槽区 / 摸鱼区 / 狐狐月月」已改成 `pooled`（`rules_mode=custom`），保持原样热闹。
- 其他 `mention` 群升级后会变安静；想保持随机接话的群，去 设置 → 群规则 改 `pooled`。

## 验收

- 新增 `accept-review-fixes` **43 项**（F1 4 / F2 5 / F3 4 / F4 3 / F5 4 / F6 3 / F7 2 / F8 5，另有 setup 与汇总若干）。
- 全量 **130 套 / 4379 项全绿**、对账 0；双端 `tsc --noEmit` 0；`npm run build` + dist 重启冒烟。
- 7 个受「mention 生效 / 刹车 1 恢复」影响的老套件改夹具后全绿：`accept-locked`、`accept-bg-temp`、`accept-inline-sticker`、`accept-memory-rules`、`accept-vision-modes`、`accept-max-speaks`、`accept-model-tier`、`accept-secfix`（普通文案 mock 改成逐条不同，避免误触刹车 1）。

## 边界

- schema 不变（v14）；外部 API 响应字段不变（F1 只改 SQL 下界，不加字段）。
- 不做：P1-4 计费口径、P0-10 性能、P1-7 草稿、`/api/unlock` 限流（登记 v1.9）。
