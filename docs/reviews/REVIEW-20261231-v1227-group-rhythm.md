# v1.22.7 群聊节奏包（#5 + #7 + #6） · 多 agent 评审

- 群：`v1.22.7 方案评审：群聊节奏包（#5 + #7 + #6）`（`01MB5H21Q1D2H4C83GZ4XAZ47M`）
- 成员：小嘎（`@glm`） / 小白（`@GPT`） / 小咪（`@kimi`） / 知鱼（`@zhiyu`） / 六月
- 轮次：5 轮（首轮独立评审 + 4 轮精简对账，第 5 轮全员答「能」，阻塞项清零）
- 材料：`data/files/shared/review-20261231-v1227-group-rhythm/`（`PLAN.md` v5 / `DIFF-v2.md` ~ `DIFF-v5.md`）
- 最终方案：`docs/plans/PLAN-20261231-group-rhythm-v1227.md`（v5，743 行）
- 整理：by 知鱼 · 2026-12-31 16:30

## 采纳表

| # | 意见 | 来源 | 结论 | 处理与理由 |
|---|---|---|---|---|
| 1 | `#5` 快捷 PUT 若发 28 键全量快照，在途时会把并发刚开的刹车盖回旧值 | 小白 / 小咪 / 小嘎（R1） | 收 | 放弃前端全量快照，改为最小策略补丁（绝不带 `safe_mode*` 等运行态）；后端 `repo.ts` 写库事务内对 `inherit→custom` 以实时 `chatRules(cur)` 作基底合并；`chats.ts` 非激活刹车分支剥离客户端误带 `safe_mode*`（保留 D9 激活刹车分支） |
| 2 | 老群 `6/3` 实跑上限为 4，若显示 6 点「−」写 `5/4` 实跑反升到 5；`chain=0` 仅跑 1 轮 | 小白 / 小咪 / 小嘎（R1） | 收 | `readDiscussionRounds` 统一采用生效上限口径（老群 `6/3`→`4`，点 `−`→`3/2` 严格递减，`+`→`5/4` 严格递增）；新增 `isChainZeroBlocked` 显式提示且不静默篡改高级项 |
| 3 | `#5` 切群清空 `rhythmPendingRef` 会丢未发尾包，队列不应绑菜单生命周期 | 小白 / 小咪 / 小嘎（R1） | 收 | 抽纯 TS `createRhythmQueue` 至 `apps/web/src/lib/groupRules.ts`，按 `chatId` 分桶单飞串行，切群只切当前视图 UI，不丢旧群待发尾包且支持 Node 可控延迟单测 |
| 4 | `#6` 正文 `ctx.rules` 与验算表 `effectiveRules` 措辞矛盾；`computeMaxSubRounds` 放 `orchestrator.ts` 恐带导入副作用 | 小咪 / 小嘎（R1） | 收 | 核实 `orchestrator.ts:639-644, 768` 两者为同一对象并写死行号；将 `HARD_MAX_SUBROUNDS` 与 `computeMaxSubRounds` 归属零副作用纯模块 `apps/server/src/core/brakes.ts` |
| 5 | `#7` 共用单个 `discussionDirty` 改高级一项会回写三项，可能覆盖并发改动 | 小白 / 小咪 / 小嘎（R1） | 收 | `RulesTab.tsx` 改为按脏字段集合 `dirtyKeys` 增量提交（核实单群与 `PUT /api/rules/global` 均为浅合并安全），未动连聊三项天然保老群 `6/3` |
| 6 | `#5` 快捷 PUT 回包整条 `chat` 写回 store 会覆盖并发刹车/同字段新值/并发改群名；跨重启旧实例回包与旧 `bootstrap` 会倒退基准 | 小白（R2/R3/R4） / 小咪（R2） / 小嘎（R2/R4） | 收 | 最终收敛为持久化 `settings['runtime.rules_epoch']`（0 schema 变更）+ 内存单调 `rulesRev` 全序版本 `(rulesEpoch, rulesRev)`；`applyIncomingChatRules` 严格仅合并 `rules / rulesEpoch / rulesRev` 绝不覆写 `title` 等非规则字段；`store.ts` 用 `lastBootstrapEpoch` + 同 `epoch` `bootstrapSeq` 拒收旧整包 |
| 7 | 快捷操作转独立不能依赖可能陈旧的客户端 `rules_mode` 缓存 | 小白（R2） | 收 | 快捷操作属于显式单群写，无条件携带 `rules_mode: 'custom'`（后端 `inherit` 原子切独立、`custom` 幂等），本地 `wasInherit` 仅管轻提示 |
| 8 | `mention` 群读数虚高、`20/10`（实跑 11）强夹 8 导致点 `+` 反降、`chain=0` 须在点击前禁 `+` 防误切独立 | 小白 / 小嘎（R2） | 收 | `readDiscussionRounds` 对 `mention`/`!auto_continue`/`chain<=0` 返 `1`，不再强夹 `8`（真实返 `1..12`）；`buildDiscussionRoundsPatch` 夹 `1..11`（对齐 `poolBudget<=10`）；步进器 `>=8` 直接禁用 `+`；`isChainZeroBlocked` 不要求 `auto_continue===true`，点击前即禁 `+`/`−` 并说明 |
| 9 | `RulesTab` 保存成功不能清空全部 `dirtyKeys`，且回包对账必须绑定 `(targetKey, draftGen)` 防切群误清脏 | 小白 / 小咪 / 小嘎（R2/R3） | 收 | 抽 `reconcileDirtyKeysWithGuard(ctx, submittedCtx, dirtyKeys, submittedSnapshot, currentRules)`，仅在同目标同代次且当前表单值仍等于提交快照时移除对应脏键 |
| 10 | D4 轻提示仅放菜单内会在点完立刻关菜单时漏看；`Settings` 补 `useEffect([initialTab])`；T7/T8 补强断言 | 小白 / 小咪 / 小嘎（R1） | 收 | D4 默认升级为菜单内 `.rhythmNotice` + 顶栏下方 3.5s 中性状态条双载体；`Settings` 补 `useEffect([initialTab])`；T7 精确验 3 轮 + `runForcedSpeaker` + 预算闸降级；T8 升级为全套延迟并发/乱序/跨重启/防盖群名/防盖刹车真断言 |

## 待六月拍板

- **D1**（`#5` 步进器请求节流）：**A（默认）** 首击直发 + in-flight 尾合并 / B 200ms 防抖 + flush
- **D2**（顶栏「跟随全局」徽章跳转）：**A（默认）** 直达 `Settings(initialTab='rules')` 当前群 / B 保持打开 `ChatEditPanel`
- **D3**（`#7` `mention` 态隐藏「每次抽几人」）：**A（默认）** 隐藏降噪 / B 置灰占位
- **D4**（`#5` `inherit→custom` 轻提示载体）：**A（默认）** 菜单内 + 顶栏下方 3.5s 中性条双载体 / B 仅菜单内
- **D5（六月新增需求）**（`…` 菜单加「工具卡显示方式：全部显示 / 仅显示失败」）：**A（默认建议）** 复用全局 `prefs.toolCards`（全站同步，0 后端新增，群聊/私聊 `…` 菜单均有一键切） / **B** 按会话独立覆盖（`chat.rules` JSON 内加 `tool_cards_mode?: 'inherit' | 'all' | 'errors'`，仍 0 schema 变更）

## 我的判断

这 5 轮评审打出了极高含金量：把原本容易在线上潜伏的 4 类真并发 Bug（快捷 PUT 全量快照盖刹车、跨重启旧回包/旧 bootstrap 倒退基准、规则回包覆盖并发改群名、`RulesTab` 保存在途与切群跨目标清脏）和 2 类数学边界悖论（老群 `6/3` 与极端 `20/10` 步进反跳、`poolBudget<=10` 决定最大合法轮数 11、`chain=0` 必停）全部在动一行代码之前消灭干净。最终收敛出的 `(rulesEpoch, rulesRev)` 全序版本 + 规则域定向合并 + 按字段带代次守卫对账方案，代码量小、0 schema 变更、数学完备、零旧测试回归风险，三方评审全员「能」过关。
