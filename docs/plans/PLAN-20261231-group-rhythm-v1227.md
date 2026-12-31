# PLAN：v1.22.7 群聊节奏包（快捷讨论轮数 + 群规则简化 + 讨论轮次进度提示）

> 基线：v1.22.6 / schema v16 / 171 套 5,370 项全绿（0 schema 变更，0 新增 npm 依赖）
> 状态：已评审定稿（v5 · 5 轮 3/3 全员「能」，待六月回「开工」）
> 前置依据：docs/reviews/REVIEW-20261231-ux-polish-and-settings.md（2026-12-31 14:12 六月拍板排期）
> 六月原话：「一开始提需求只需回复 1 轮，接着想让 agent 自主讨论几轮时，直接点右上角 … 改个数字即可，不必打开设置页」；「继续1.22.7吧」
> by 知鱼 · 生成于 2026-12-31

---

## 0. 本轮要解决的 3 件事（与非目标）

目标版本：**v1.22.7**（维持 **schema v16**，**0 schema 变更**，**0 新增 npm 依赖**）。

| # | 事项 | 对应需求 | 核心落点（唯一参数、公式与文案口径集中见 §2） |
|---|---|---|---|
| 1 | 群聊 `…` 菜单快捷改自主讨论轮数 | `#5` | 新建共享纯模块 `apps/web/src/lib/groupRules.ts`（统一真实生效上限口径、无条件带 `rules_mode: 'custom'` 的最小策略补丁、`compareRulesVersion` 全序版本比较与仅合并规则域字段的 `applyIncomingChatRules`——绝不整条替换 `chat`、拒收同实例及跨重启一切乱序旧回包，及按 `chatId` 分桶的 `createRhythmQueue` 单飞串行队列）；后端复用已有 `settings` KV 表 `'runtime.rules_epoch'` 持久化单调 `rulesEpoch`（`main.ts:135` 紧接 `migrate(db)` 后 `initRulesEpoch()` 原子递增 + `repo.ts` 3 处规则写出口递增内存 `rulesRev`），经 `dto.ts` 下发 `(rulesEpoch, rulesRev)`、`/api/bootstrap` 下发顶层 `rulesEpoch`，同时 `updateChat` 原子处理 `inherit→custom` 快照基底、`PUT /api/chats/:id` 非激活刹车分支剥离 `safe_mode*`；前端 `ChatView.tsx` `.moreMenu` 增加仅群聊可见步进器（`>=8` 禁 `+`、`chain=0` 点击前禁 `+`/`−`），`store.ts` 以 `lastBootstrapEpoch` + 同 `epoch` `bootstrapSeq` 拒收过期整包且每群规则域字段防倒退（见 §2.1） |
| 2 | 群规则设置简化降噪 | `#7` | `RulesTab.tsx` 保持单一顶层声明（零触碰 56 声明基线），顶部引入 4 枚场景预设芯片 + 基础区人话控件 + `CollapsibleSection` 折叠高级区 + 按脏字段集合 `dirtyKeys` 增量提交与 `reconcileDirtyKeysWithGuard`（绑定提交时的 `(targetKey, draftGen)` 代次守卫，防保存在途丢改与切群/切 scope 跨目标清脏）+ `inherit` 只读生效镜像与顶栏直达跳转（见 §2.2） |
| 3 | 群聊「第 X / 最多 Y 轮」提示词注入 | `#6` | 在零副作用纯模块 `apps/server/src/core/brakes.ts` 导出 `HARD_MAX_SUBROUNDS` 与 `computeMaxSubRounds`，`orchestrator.ts` 导入复用并透传 `discussionProgress` 经 `turn.ts` 至 `context.ts` 末尾易变 `tail`（零破坏 Prompt Cache），区分常规轮与最终收口轮（见 §2.3） |

### 非目标（本轮不做）

1. **0 schema 变更、0 新增表列、不改 `DEFAULT_RULES` 默认值**：不新增 `discussion_rounds` 或预设字段，继续复用现有 `speak_policy` / `auto_continue` / `maxAutoTurns` / `poolBudget` / `rules_mode`；后端仅做最小加固——`repo.ts` 复用已有 `settings` KV 表 `'runtime.rules_epoch'` 维护持久化单调 `rulesEpoch` + 全规则写入口内存单调 `rulesRev`（随 `toChatDto` 与 `/api/bootstrap` 下发全序版本 `(rulesEpoch, rulesRev)`）、`updateChat` 增加 `inherit→custom` 同步原子快照基底合并，以及 `chats.ts` `PUT /api/chats/:id` 非激活刹车分支剥离客户端误带的 `safe_mode*`，彻底防同字段/跨字段/跨重启乱序覆盖。
2. **不做设置页 9 页重分类（`#8`）与动态 GIF 抽帧（`#3b`）**：按 2026-12-31 14:12 排期分别归属 `v1.22.8` / `v1.22.9`。
3. **不动 `estimateMaxCalls` 的计费上界口径**：避免破坏 `scripts/accept-discussion.mjs` 既有预算上界断言；`#6` 独立封装 `computeMaxSubRounds`。
4. **不改 `buildStatic()` / `systemParts[0..1]` 静态与动态系统段**：不引入任何静态前缀缓存失效风险。
5. **不给私聊（DM）添加自主讨论轮数菜单或进度提示**：DM 无群规则接力语义。

---

## 1. 现象与根因

### 1.1 `#5`：群聊调整自主讨论轮数路径过长，且存在口径悖论与并发覆盖隐患

1. **`ChatView.tsx` 的 `.moreMenu` 没有规则快捷入口**
   - `apps/web/src/components/ChatView.tsx:364-460`：右上角 `···` 菜单当前仅包含移动端折叠动作、`改名字 / 头像 / 成员`、导出（md/html/jsonl）、`归档这个会话`、恢复已隐藏提示。用户想把群聊从「回复 1 轮」切到「自主讨论 3~5 轮」，必须打开全局设置 → 切「群规则」页 → 在下拉框选群 → 滚到中部找「连聊几轮」→ 点「保存」→ 关设置页。
2. **旧版 `readDiscussionRounds` 仅读 `maxAutoTurns`，在老群 `6/3` 与 `max_agent_chain=0` 下存在显示与步进悖论**
   - `apps/web/src/components/settings/RulesTab.tsx:76-108`：`readDiscussionRounds`、`isCustomCombo`、`writeDiscussionRounds` 全部内联在 `RulesTab` 闭包内，无法被 `ChatView.tsx` 复用（且 `scripts/accept-settings-split.mjs:68-92` 强制 `settings/*.tsx` 顶层声明总数 === 56）。
   - 更关键的是，旧读回公式只看 `maxAutoTurns`：老群（`auto_continue=true, maxAutoTurns=6, poolBudget=3`）实际生效上限只有 `min(6, 3+1) = 4` 轮，但界面显示 `6`；用户若在步进器上点「`−`」意图减少，会写入 `5/4` 反而把实际运行上限从 `4` 升到 `5`！同样，当 `speak_policy === 'mention'` 时读回虚高；当 `max_agent_chain <= 0` 时首子轮后必停（仅 1 轮），无论 `auto_continue` 开关与否，点击 `+` 都会因 `chain=0` 仍只跑 1 轮且可能误把 `inherit` 群切 `custom`；而后端 `brakes.ts:31` 将 `poolBudget` 夹在 `1..10`，因此合法可配最大生效上限为 `poolBudget + 1 = 11`（未归一防线 `HARD_MAX_SUBROUNDS = 12`），若 UI 读回强夹到 `8`，极端群 `20/10`（实跑 `11`）会被谎报为 `8` 且点 `+` 反降。
   - **核实 `scripts/accept-discussion.mjs:49-68, 100-167`**：该脚本**并未 `import` 前端源码或正则扫描 `RulesTab.tsx`**，而是脚本内部自带复刻纯函数（`:50-59`），并对后端 `PUT /api/chats/:id` 做「只改群名不偷改 `poolBudget=3`」与 `estimateMaxCalls`（`:167`）断言。因此前端共享模块 `groupRules.ts` 统一改为**真实生效上限口径**（与 `#6` `computeMaxSubRounds` 同源，不强夹上限 `8`，快捷步进器仅在 `displayRounds >= 8` 时禁用 `+` 按钮）与 `scripts/accept-discussion.mjs` **零冲突**。
3. **后端规则合并与并发刹车覆盖风险（精确代码核查）**
   - **核实 `PUT /api/chats/:id` 与 `updateChat`**（`apps/server/src/api/routes/chats.ts:205-274`、`apps/server/src/core/repo.ts:766-791`）：
     - `repo.ts:778` 执行 `JSON.stringify({ ...parseRules(cur.rules_json, cur.id), ...patch.rules })`，传部分 `patch.rules` **安全浅合并**，不会丢失其他键（`scripts/accept-model-tier.mjs:488-490` 已有验证）。
     - 但 `chats.ts:227-256` 在 `!nextWillEngage` 的 `else` 分支（`:247-255`）直接把 `b.rules` 透传给 `updateChat`，**未剥离客户端误带的 `safe_mode*` 字段**（注：`:229-246` 的 `nextWillEngage` 支持 `PUT` 将刹车从关切开并走 `engageChatBrake`，由 `scripts/accept-brake-abort.mjs:983-995` D9 守卫；而解除刹车唯一合法路径是 `POST /api/chats/:id/safe-mode`，见 `chats.ts:352-395`、`on: false` 在 `:369-370` 直接调 `updateChat`）。若前端发包含 `safe_mode: false` 的全量旧快照，在途 `PUT` 会直接覆盖同期按下的刹车！
     - 同时，当群原为 `inherit` 时，`cur.rules_json` 内并未持久化当前全局策略，仅靠前端发 `{ rules_mode: 'custom', ...变更键 }` 若后端直接以 `parseRules(cur.rules_json)` 为基底会丢失全局生效值；而在 `repo.ts:778` 同步 SQLite 写库事务内（`getChat` 到 `UPDATE` 零 `await`，见 `brake-control.ts:3`）直接检测 `cur.kind === 'group' && own.rules_mode === 'inherit' && patch.rules.rules_mode === 'custom'` 并以实时 `chatRules(cur)`（`repo.ts:603-622`，含实时全局策略 + 当前群实时 `safe_mode*`/`model_tier`/`summary_mode`）为基底叠加最小策略补丁，可从根上彻底消灭读后写竞态窗口。
   - **核实 `PUT /api/rules/global`**（`apps/server/src/api/routes/system.ts:325-327`、`apps/server/src/core/repo.ts:591-601`）：`writeGlobalRules` 先 `readGlobalRules()` 再仅覆盖 `GLOBAL_RULE_KEYS` 中 `v !== undefined && v !== null` 的键，同样是**白名单浅合并**，因此按脏字段 diff 提交在全局模式下同样安全。
   - **核实服务端全部规则写入口、`settings` KV 表与 DB 启动/测试重置顺序（第 3~4 轮并发对账核查）**：
     - 全库搜遍 `apps/server/src/`，所有修改单群 `rules_json` 或全局规则 `settings['chat_rules.global']` 的写路径**100% 收口在 `apps/server/src/core/repo.ts` 的 3 个底层出口**（不存在独立 `clearChatBrake` / `setChatModelTier` 或绕过 `repo.ts` 的裸 `UPDATE chats SET rules_json`）：
       1. `repo.ts:766-791` `updateChat`（当 `patch.rules` 存在时写 `rules_json`）：全部规则调用方为 `chats.ts:248-255`（`PUT /api/chats/:id` 非激活刹车分支，覆盖群规则、`model_tier`、`summary_mode`、`rules_mode`）、`orchestrator.ts:271-290` `engageChatBrake`（`:286` 调 `updateChat`，由 `chats.ts:237` 与 `chats.ts:365` 开刹车调用）、`chats.ts:369-370`（`POST /api/chats/:id/safe-mode` `on: false` 解除刹车调用）。
       2. `repo.ts:801-817` `patchChatRulesRaw`（`:815` 原样 merge `rules_json`）：调用方为 `apps/server/src/api/ext.ts:1807`（外部通道 `podchat_set_rules`）。
       3. `repo.ts:591-601` `writeGlobalRules`（`:599` 写 `chat_rules.global`）：调用方为 `apps/server/src/api/routes/system.ts:326`（`PUT /api/rules/global`）。
     - **核实 `settings` KV 表读写、DB 初始化与测试隔离重置（`file:line`）**：
       - `apps/server/src/core/repo.ts:2002-2014` 已提供 `getSetting(key)` / `setSetting(key, { plain })` 读写已有 `settings` 表（0 schema 变更）。
       - `apps/server/src/main.ts:133-135` 进程启动顺序为 `const db = getDb(); migrate(db);`，随后执行 `reconcileStale()`（`:138`）、`seedIfEmpty()`（`:149`）与 `registerRoutes(...)`（`:311`）；因此 **`main.ts:135` 紧接 `migrate(db)` 之后**是挂载 `initRulesEpoch()` 的精确时机。
       - `apps/server/src/db/index.ts:790-858` 中 `getDb()`（`:790-798`）延迟开库并迁移，`closeDb()`（`:800-809`）关库置 `db = null`，单元测试常通过 `freshMemoryDb()`（`:850-854`）+ `setDb(instance)`（`:856-858`）在单进程内切换隔离 DB 且不走 `main.ts`。因此 `repo.ts` 同步记录 `epochBoundDb: DB | null`，在 `getRulesEpoch()` 发现 `currentRulesEpoch === null || epochBoundDb !== getDb()` 时自动按当前 DB handle 触发一次 `initRulesEpoch()`（同时清空内存 `rulesRevSeq` / `globalRulesRev` / `chatRulesRev`），既保证真实进程启动严格递增，又保证单测/隔离 DB 多次启动绝不互相污染。
     - **为何采用持久化单调 `(rulesEpoch, rulesRev)` 全序版本 + 仅合并规则域字段**：
       - 仅靠同实例内存版本号无法防范跨重启旧实例回包或旧 `bootstrap` 晚到（字符串比较会反向误判重启并倒退基准）；而前端合入 PUT 回包时若整条替换 `chat`，同版本或刚递增版本的旧回包所带旧 `title`/`avatar`/`members` 会把同期并发改群名盖回旧名。
       - 改用经典的单调双元全序 `(rulesEpoch, rulesRev)`（持久化 `settings['runtime.rules_epoch']` + 进程内存 `rulesRev`），`/api/bootstrap`（`system.ts:258-305`）下发顶层 `rulesEpoch: getRulesEpoch()`，`store.ts`（`boot()` `:466-481`、`onReconnect` `:511-523`、`refreshStore()` `:570-585`，响应 WS `chats_changed` `:1360` / `safe_mode` `:1383`）维护 `lastBootstrapEpoch` + 同 `epoch` 单调 `bootstrapSeq` 拒收过期整包，且 `applyIncomingChatRules` 严格仅合并规则域字段（`rules / rulesEpoch / rulesRev`），即可从数学上一次性根治同字段、跨字段、跨重启与并发改名四类竞态。
4. **全站不存在非报错全局 toast，`ErrorBar` 是纯红底 `role="alert"` 报错条**
   - 核实 `apps/web/src/components/ErrorBar.tsx:22-66` 与 `apps/web/src/components/ErrorBar.module.css:2-19`：`ErrorBar` 仅订阅 `useStore((s) => s.error)` 与 `errorAt`，样式固定为 `background: var(--danger); color: #fff;` 且带 `role="alert"`，没有任何 `info` / `neutral` 变体。
   - 核实站内现有非报错轻提示做法：`SessionBar.tsx:158-161`（菜单内局部 `menuNotice`，`role="status"`）、`Composer.tsx:122, 856`（组件局部 `notice`）、`RulesTab.tsx:30, 208, 503`（组件局部 `msg` + `styles.saveMsg`）。因此 `#5` 绝不能复用 `setError()` 触发刺红 `ErrorBar`，应采用局部非报错 `role="status"` 轻提示（详见 §2.1.⑤）。

### 1.2 `#7`：群规则设置页将 17+ 底层参数平铺暴露，`inherit` 态看不到当前生效值

1. **所有字段无分层平铺，底层英文键名直出；原 `discussionDirty` 存在漏标与误带缺陷**
   - `apps/web/src/components/settings/RulesTab.tsx:277-489`：在刹车总开关卡下方，直接按 5 排平铺了 18 个表单控件，高频项与低频防跑飞参数混在一起，且大量标签直接以英文键名开头。
   - `apps/web/src/components/settings/RulesTab.tsx:73, 110-140`：原实现用单个布尔 `discussionDirty` 控制 `save()` 提交全表时是否还原 `auto_continue`/`maxAutoTurns`/`poolBudget` 三项，既存在「在高级区单改 `poolBudget` 因 `discussionDirty === false` 被静默还原回原值」的坑，也存在「整表提交把未改字段（含 `safe_mode*` 等并发态）一起回写」的隐患。按 §1.1 核查，后端 `PUT /api/chats/:id` 与 `PUT /api/rules/global` 均为浅合并，改为按脏字段集合 `dirtyKeys` 增量提交，并在保存成功回包后通过 `reconcileDirtyKeysWithGuard` 绑定提交时的 `(targetKey, draftGen)` 代次守卫、仅清掉同目标同代次且未在途再改的已确认键，可一次性根治覆盖、保存在途丢改与切群/切 scope 跨目标清脏问题。
2. **核实 `agent_can_pass` 在 `speak_policy === 'mention'` 下依然生效（关键代码事实）**
   - `apps/server/src/core/orchestrator.ts:1386`：`if (rules.agent_can_pass && rules.gate_mode !== 'off')` 调用 `runGate(agent, ctx, rules.gate_mode)`（`:1579-1645`），**不判断 `rules.speak_policy`**；即使在 `mention` 模式下被 `@` 点名，只要 `agent_can_pass === true` 且 `gate_mode !== 'off'`，门控仍可判 `speak: false` 跳过发言。
   - `apps/server/src/core/context.ts:474, 532`：`const allowPass = chatRules(chat).agent_can_pass !== false;`，同样不区分 `speak_policy`，`true` 时会向 `## 说话约束` 注入 `[pass]` 指令。
   - `apps/server/src/core/turn.ts:879-885`：`passForbidden = chatRules(opts.chat).agent_can_pass === false;` 控制 `[pass]` 是否记录 `pass_forced`。
   - **结论**：`#7` 基础区中的「允许没话时跳过」（`agent_can_pass`）在 `speak_policy === 'mention'` 时**必须保持可编辑可见**，不可随 `pool_size` 和「自主讨论轮数」一起收起或置灰。
3. **`inherit` 态仅显示提示卡片，看不到全局生效规则摘要，且顶栏「跟随全局」徽章跳错入口**
   - `apps/web/src/components/settings/RulesTab.tsx:194-210, 275`：`isInherit` 为真时直接 `return null` 隐藏全部表单，用户不知道当前全局默认到底是 `mention` 还是 `pooled`、连聊几轮。
   - `apps/web/src/components/ChatView.tsx:310-314`：顶栏「跟随全局」轻徽章点击执行 `setEditingChat(true)`，打开的是改群名/头像/成员的 `ChatEditPanel`，而非「设置 → 群规则」页签。
   - **核实 `<Settings>` 挂载方式与 `RulesTab` 初始态**：`apps/web/src/App.tsx:265, 504, 546` 为**条件挂载**（`{settingsOpen && <Settings onClose={...} />}`）；`apps/web/src/components/settings/index.tsx:29-30` 目前固定 `useState<Tab>('profile')`；`apps/web/src/components/settings/RulesTab.tsx:24-29` 初始 `pick = activeChatId`、`scope = 'chat'`，因此跳入 `Settings(initialTab='rules')` 后默认即定位当前群（「这个群」视图）。

### 1.3 `#6`：多轮自主讨论中模型不知道当前处于第几轮及上限，收口节奏失控

1. **编排层已维护子轮计数与多道闸，但未透传至提示词组装层；`ctx.rules` 即预算闸降级后的 `effectiveRules`**
   - **核实预算闸降级流转（精确行号）**：`apps/server/src/core/orchestrator.ts:639-644` 在 `spendGate.downgrade` 为真时构造 `effectiveRules = { ...rules }` 并置 `effectiveRules.auto_continue = false`、`effectiveRules.mention_mode = 'exclusive'`；随后在 `orchestrator.ts:760-768` 调用 `runRound({ ..., rules: effectiveRules, ... })` 将其赋给 `ctx.rules`。因此 `runRound`（`:1064-1109`）中的 **`ctx.rules` 就是已经应用预算闸降级的 `effectiveRules`**，直接传给 `computeMaxSubRounds(ctx.rules)` 即可在降级时自然得出 `1`（不注入进度提示）。
   - `apps/server/src/core/orchestrator.ts:1056` 原定义 `const HARD_MAX_SUBROUNDS = 12;`；`:1086-1109` 在 `while (speakers.length > 0 && subRound < HARD_MAX_SUBROUNDS)` 中递推 `subRound++` 并调用 `runSubRound(ctx, speakers, subRound, spokenTextsInRound)`；`:1136` 全员 pass 且 `min_speakers >= 1` 时调用 `runForcedSpeaker(ctx, forced.id)`。
   - **核实 `brakes.ts` 无副作用**：`apps/server/src/core/brakes.ts:7` 全文件仅有唯一一行 `import type { Agent, ChatRules, Message } from './types.js';`，无任何 DB、定时器或 I/O 副作用，是纯逻辑模块。将 `HARD_MAX_SUBROUNDS = 12` 与 `computeMaxSubRounds()` 归属到 `apps/server/src/core/brakes.ts`（与 `shouldContinueRound` 共处同一文件，`orchestrator.ts` 导入复用），可使验收脚本 T4 直接 `import` 零副作用。
   - `apps/server/src/core/orchestrator.ts:1435-1448` 与 `:1553-1565` 调用 `runTurn(...)`，`apps/server/src/core/turn/types.ts:57-100` 的 `TurnOptions` 与 `apps/server/src/core/context.ts:988-1033` 的 `assemble(...)` 均无轮次进度字段。
   - `apps/server/src/core/context.ts:525` 静态段仅写了一句泛化提醒「发言次数与续轮有上限，别把重点拆成『下轮再补』、别硬接龙」，模型在多轮讨论中无法区分自己处于第 1 轮还是最后一轮，容易在最后一轮仍抛出开放式追问导致话题悬空。
2. **核实 `max_agent_chain` / `poolBudget` / `maxAutoTurns` 的真实交互（关键代码事实）**
   - `apps/server/src/core/brakes.ts:29-31`（`normalizeRules`）：`max_agent_chain` 夹在 **`0..10`**（**允许为 `0`**），`maxAutoTurns` 夹在 `1..50`，`poolBudget` 夹在 `1..10`。
   - `apps/server/src/core/orchestrator.ts:1158-1159`：`ctx.state.chain` 初始为 `0`，**仅在 `runResult.agentMentionedAnother === true`（某发言者正文 `@` 了另一可发言成员）时才 `+1`**；常规 `pooled` 接力若无人互 `@`，`chain` 始终为 `0`。
   - `apps/server/src/core/brakes.ts:265-274`（`shouldContinueRound`）按顺序判定：
     1. `!rules.auto_continue` → 停（最多 1 轮）
     2. `rules.speak_policy !== 'pooled'` → 停（最多 1 轮）
     3. `state.autoTurns >= rules.maxAutoTurns` → 停（最多 `maxAutoTurns` 轮）
     4. **`state.chain >= rules.max_agent_chain`** → 停：**当 `rules.max_agent_chain === 0` 时，第 1 轮结束后即使无人互 `@`、`state.chain === 0 >= 0` 也恒为真，直接终止，最多只能跑 1 轮**；当 `rules.max_agent_chain >= 1` 时，它是「条件早停闸」（仅互 `@` 跳数触顶才早停），**不构成无条件子轮上限**（例如 `max_agent_chain = 2, maxAutoTurns = 5, poolBudget = 4` 且成员不互 `@` 时，实际可以跑满 5 轮）。
     5. `state.poolRounds >= rules.poolBudget` → 停（`poolRounds` 在进第 2 轮前才 `+1`，故最多 `poolBudget + 1` 轮）。
     6. `allPass` / `spoken.length === 0` → 早停。
   - **结论**：计算 `maxSubRounds` 时必须把 `rules.max_agent_chain <= 0` 判为 `1`（避免向模型谎报「最多 N 轮」却在第 1 轮后必停），而当 `rules.max_agent_chain >= 1` 时**不可**用 `max_agent_chain` 去钳位 `maxSubRounds`，命中 `max_agent_chain` 属于文案「可能提前结束」覆盖的条件早停。
3. **核实 `context.ts:1244-1265` 的 `tail` 与 `forcedNotice` 拼接方式（关键代码事实）**
   - `apps/server/src/core/context.ts:1244-1263`：
     - `tail` 是末尾唯一 `role: 'user'` 消息的段落数组，各段以 `'\n\n'` 拼接；`searchText`（若有）占前段，`## 现在（${nowStamp()}）` 块占末段。
     - `triggerInPicked === true`（常规已入 L1 路径）时：`tail.push(\`## 现在（${nowStamp()}）${forcedNotice ? \`\\n${forcedNotice}\` : ''}\`)`。
     - `triggerInPicked === false`（如外部 `/round` 触发）时：`tail.push(\`## 现在（${nowStamp()}）\\n${forcedNotice ? \`${forcedNotice}\\n\` : ''}${currentLabel}${currentText}\`)`。
   - 将讨论轮次进度与 `forcedNotice` 同级拼在 `## 现在（${nowStamp()}）` 块下方，既保持 `messages.length` 与 `systemParts.length` 零变化，又完全处于四家 Prompt Cache 静态前缀断点之后。

---

## 2. 方案

### 2.1 `#5`：群聊 `…` 菜单快捷改自主讨论轮数

#### ① 新建共享纯模块 `apps/web/src/lib/groupRules.ts`

纯 TypeScript 无 React/DOM 依赖（便于 Node 验收脚本直接 `import` 单测，同时避免触碰 `apps/web/src/components/settings/` 的 56 顶层声明基线）。导出以下唯一真源：

```ts
import type { Chat, ChatRules } from './types.ts';

export const DISCUSSION_ROUNDS_MIN = 1;
/** 快捷步进器常用上限：>= 8 时禁用 + 按钮，更高轮数请到高级微调 */
export const DISCUSSION_ROUNDS_STEPPER_MAX = 8;
/** 后端 brakes.ts:31 将 poolBudget 夹在 1..10，故 poolBudget + 1 最大合法可配值为 11 */
export const DISCUSSION_ROUNDS_CONFIG_MAX = 11;
/** 未归一防线（与后端 brakes.ts HARD_MAX_SUBROUNDS = 12 对齐） */
export const DISCUSSION_ROUNDS_HARD_MAX = 12;

/**
 * 是否因 max_agent_chain <= 0 阻塞自动接力（不再要求 auto_continue === true）：
 * 无论当前 auto_continue 开关与否，只要 pooled 且 max_agent_chain <= 0，
 * 点 + 都会因 chain=0 仍只跑 1 轮且可能误把 inherit 群切 custom，必须在点击前禁用并提示。
 */
export function isChainZeroBlocked(
  r: Pick<ChatRules, 'speak_policy'> & Partial<Pick<ChatRules, 'max_agent_chain'>>,
): boolean {
  return r.speak_policy === 'pooled' && r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0;
}

/**
 * 读回自主讨论轮数（真实生效上限口径，与后端 brakes.ts computeMaxSubRounds 同源，不再强夹上限 8）：
 * - speak_policy === 'mention' 或 !auto_continue 或 max_agent_chain <= 0 → 1（消除 mention 虚高）
 * - 否则 Math.max(1, Math.min(Math.floor(Number(r.maxAutoTurns)) || 1, (Math.floor(Number(r.poolBudget)) || 0) + 1, 12))
 * 例：老群 6/3 → 4；极端群 20/10 → 11（如实读回，绝不谎报为 8）；未归一 99/99 → 12
 */
export function readDiscussionRounds(
  r: Pick<ChatRules, 'auto_continue' | 'maxAutoTurns' | 'poolBudget'> &
    Partial<Pick<ChatRules, 'speak_policy' | 'max_agent_chain'>>,
): number {
  if (r.speak_policy === 'mention' || !r.auto_continue) return 1;
  if (r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0) return 1;
  const maxTurns = Math.floor(Number(r.maxAutoTurns)) || 1;
  const poolCap = (Math.floor(Number(r.poolBudget)) || 0) + 1;
  return Math.max(DISCUSSION_ROUNDS_MIN, Math.min(maxTurns, poolCap, DISCUSSION_ROUNDS_HARD_MAX));
}

/**
 * 是否为自定义组合：对 pooled + auto_continue=true + chain>0，设 eff = readDiscussionRounds(r)，
 * 当 Number(r.maxAutoTurns) !== eff || Number(r.poolBudget) !== eff - 1 时判 true
 * 核验：6/3 → eff=4 (true)；20/10 → eff=11 (true)；3/2 → eff=3 (false)
 */
export function isCustomDiscussionCombo(
  r: Pick<ChatRules, 'auto_continue' | 'maxAutoTurns' | 'poolBudget'> &
    Partial<Pick<ChatRules, 'speak_policy' | 'max_agent_chain'>>,
): boolean {
  if (r.speak_policy === 'mention' || !r.auto_continue) return false;
  if (r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0) return false;
  const eff = readDiscussionRounds(r);
  return Number(r.maxAutoTurns) !== eff || Number(r.poolBudget) !== eff - 1;
}

/**
 * 构造目标轮数的最小策略补丁（夹取 1..11，无条件携带 rules_mode: 'custom'，
 * 不依赖可能陈旧的客户端 rules_mode 缓存；绝不带 safe_mode* / model_tier / summary_mode / round_seed）：
 * - v <= 1 → { rules_mode: 'custom', auto_continue: false }
 * - v >= 2 → { rules_mode: 'custom', auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
 * 例：极端群读回 11 时点 − 传 10 → 写 10/9（poolBudget=9 <= 10 合法），实跑 11→10 严格递减
 */
export function buildDiscussionRoundsPatch(targetRounds: number): Partial<ChatRules> {
  const v = Math.min(DISCUSSION_ROUNDS_CONFIG_MAX, Math.max(DISCUSSION_ROUNDS_MIN, Math.floor(targetRounds) || 1));
  return v <= 1
    ? { rules_mode: 'custom', auto_continue: false }
    : { rules_mode: 'custom', auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 };
}

/**
 * mention 群点击「切为自动抽人」时的最小策略补丁：
 * 无条件携带 rules_mode: 'custom'，不丢其他字段，仅兜底 pool_size / max_speakers_per_round
 */
export function buildSwitchToPooledPatch(
  current: Pick<ChatRules, 'pool_size' | 'max_speakers_per_round'>,
): Partial<ChatRules> {
  const patch: Partial<ChatRules> = { rules_mode: 'custom', speak_policy: 'pooled' };
  if (!(Number(current.pool_size) >= 1)) patch.pool_size = 2;
  if (!(Number(current.max_speakers_per_round) >= 1)) patch.max_speakers_per_round = 5;
  return patch;
}

/**
 * 规则全序版本比较（Raft term + index 模型，3 行代码一统同实例与跨重启全序）：
 * 先比较 rulesEpoch，再比较 rulesRev；< 0 表示 a 旧于 b，=== 0 表示同版本，> 0 表示 a 新于 b。
 */
export function compareRulesVersion(
  a: { rulesEpoch: number; rulesRev: number },
  b: { rulesEpoch: number; rulesRev: number },
): number {
  return a.rulesEpoch !== b.rulesEpoch ? a.rulesEpoch - b.rulesEpoch : a.rulesRev - b.rulesRev;
}

/**
 * 严格仅合并规则域字段（rules / rulesEpoch / rulesRev），绝不整条替换 chat：
 * 1. 两侧均有 (rulesEpoch, rulesRev)：
 *    - compareRulesVersion(incomingChat, currentChat) <= 0（小于或等于！）→ 直接原样返回 currentChat
 *      （同时根治同实例/跨重启旧回包覆盖与同版本旧包覆写）。
 *    - compareRulesVersion(incomingChat, currentChat) > 0 → 仅更新 rules / rulesEpoch / rulesRev，
 *      完整保留 currentChat 的 title、avatar、members、archived、pinned、muted、last_message 等全部非规则字段，
 *      绝不把并发改群名盖回旧名。
 * 2. 任一侧缺失版本（兼容无版本 mock）：退化为仅将 sentPatch 策略键合并进 currentChat.rules
 *    （同样不碰 title / avatar / members / safe_mode*）。
 */
export function applyIncomingChatRules(
  currentChat: Chat,
  incomingChat: Chat,
  sentPatch?: Partial<ChatRules>,
): Chat {
  if (
    incomingChat.rulesEpoch !== undefined &&
    incomingChat.rulesRev !== undefined &&
    currentChat.rulesEpoch !== undefined &&
    currentChat.rulesRev !== undefined
  ) {
    const cmp = compareRulesVersion(
      { rulesEpoch: incomingChat.rulesEpoch, rulesRev: incomingChat.rulesRev },
      { rulesEpoch: currentChat.rulesEpoch, rulesRev: currentChat.rulesRev },
    );
    if (cmp <= 0) return currentChat;
    return {
      ...currentChat,
      rules: incomingChat.rules,
      rulesEpoch: incomingChat.rulesEpoch,
      rulesRev: incomingChat.rulesRev,
    };
  }
  if (sentPatch) {
    return {
      ...currentChat,
      rules: { ...currentChat.rules, ...sentPatch },
    };
  }
  return currentChat;
}

/** 按 chatId 分桶的单飞串行队列工厂（纯 TS，可无 UI 单测；默认导出模块级单例 rhythmQueue） */
export interface RhythmIntent {
  kind: 'rounds' | 'switch_to_pooled';
  targetRounds?: number;
}
export function createRhythmQueue<TRes>(deps: {
  submit: (chatId: string, intent: RhythmIntent) => Promise<{ res: TRes; sentPatch: Partial<ChatRules> }>;
  onSuccess: (chatId: string, res: TRes, intent: RhythmIntent, sentPatch: Partial<ChatRules>) => void;
  onError: (chatId: string, err: Error) => void;
  onStateChange?: (chatId: string) => void;
}) { /* 每 chatId 独立维护 { inFlight, pending, optimisticRounds }，首击直发 + in-flight 尾合并，切群不丢旧群尾包 */ }
```

> 说明：`groupRules.ts` 同时承载 `#7` 的场景预设常量、匹配/应用纯函数与 `reconcileDirtyKeysWithGuard`（见 §2.2.①），全前端关于群规则的派生计算、版本守卫合入与按群队列收口在此单文件。

#### ② 后端持久化单调 `rulesEpoch` + 内存单调 `rulesRev`（0 schema 变更，彻底消灭同实例与跨重启乱序）

放弃前端发送全量快照的做法，由前后端协同以最小补丁 + 服务端同步原子合并 + 持久化单调 `(rulesEpoch, rulesRev)` 全序版本彻底堵死所有同字段、跨字段、跨重启与并发改名竞态：

1. **`apps/server/src/core/repo.ts`（持久化 `rulesEpoch` + 内存单调 `rulesRev` + `updateChat` 原子 `inherit→custom`）与 `apps/server/src/main.ts:135`**：
   - 复用已有 `settings` KV 表（`repo.ts:2002-2014` `getSetting` / `setSetting`，**0 schema 变更**），键名 `'runtime.rules_epoch'`（纯整数，缺省 `0`）：
     ```ts
     const RULES_EPOCH_KEY = 'runtime.rules_epoch';
     let currentRulesEpoch: number | null = null;
     let epochBoundDb: DB | null = null;
     let rulesRevSeq = 0;
     const chatRulesRev = new Map<string, number>();
     let globalRulesRev = 0;

     /**
      * 进程启动初始化 DB 后（main.ts:135 紧接 migrate(db) 之后）显式调用；
      * 同步事务内原子读出 settings['runtime.rules_epoch']（缺省 0）、加 1 写回，
      * 绑定当前 DB handle 并重置内存 rulesRevSeq / globalRulesRev / chatRulesRev。
      */
     export function initRulesEpoch(): number {
       const db = getDb();
       db.exec('BEGIN IMMEDIATE');
       let next: number;
       try {
         const raw = getSetting(RULES_EPOCH_KEY)?.plain;
         const prev = Math.max(0, Math.floor(Number(raw)) || 0);
         next = prev + 1;
         setSetting(RULES_EPOCH_KEY, { plain: String(next) });
         db.exec('COMMIT');
       } catch (err) {
         try { db.exec('ROLLBACK'); } catch { /* ignore */ }
         throw err;
       }
       currentRulesEpoch = next;
       epochBoundDb = db;
       rulesRevSeq = 0;
       globalRulesRev = 0;
       chatRulesRev.clear();
       return next;
     }

     /**
      * 返回当前进程单调 rulesEpoch；若单测通过 setDb(freshMemoryDb()) / closeDb()
      * 切换了隔离 DB handle，自动对新库触发一次 initRulesEpoch()，确保测试绝不互相污染。
      */
     export function getRulesEpoch(): number {
       const db = getDb();
       if (currentRulesEpoch === null || epochBoundDb !== db) {
         return initRulesEpoch();
       }
       return currentRulesEpoch;
     }

     export function bumpChatRulesRev(chatId: string): number {
       getRulesEpoch();
       const next = ++rulesRevSeq;
       chatRulesRev.set(chatId, next);
       return next;
     }

     export function getChatRulesRev(c: Chat): number {
       getRulesEpoch();
       const ownRev = chatRulesRev.get(c.id) ?? 0;
       const own = parseRules(c.rules_json, c.id);
       return c.kind === 'group' && own.rules_mode === 'inherit'
         ? Math.max(ownRev, globalRulesRev)
         : ownRev;
     }
     ```
   - **进程启动精确挂载点**：`apps/server/src/main.ts:135` 紧接 `migrate(db)` 之后（`reconcileStale()` 之前、`registerRoutes` 之前）调用 `initRulesEpoch()`。
   - **严格全序单调证明**：① 每次进程重启，`initRulesEpoch()` 将 SQLite 中 `runtime.rules_epoch` 原子 `+1`，因此新实例生成的任意 `(epoch_new, rev)` 必满足 `epoch_new > epoch_old`，严格大于旧实例一切历史回包；② 同一 `epoch` 内单群写与全局写共用 `++rulesRevSeq`：`inherit` 态 `rulesRev = Math.max(ownRev, globalRulesRev)`，`inherit → custom` 或 `custom → inherit` 经 `updateChat` 调 `bumpChatRulesRev(id)` 使新 `ownRev` 严格大于此前任何 `globalRulesRev` 与旧 `ownRev`，绝不回退；③ 单元测试通过 `db/index.ts:850-858` `freshMemoryDb()` + `setDb()` 切换库时，`epochBoundDb !== db` 自动隔离初始化，零跨测污染。
   - **全库 3 个底层规则写出口全覆盖（按 §1.1 精确核查）**：
     - `repo.ts:766-791` `updateChat`（`chats.ts:248-255` `PUT /api/chats/:id`、`orchestrator.ts:286` `engageChatBrake`、`chats.ts:370` 解除刹车均经此落库）：在同步 SQLite 写库逻辑内（`getChat` 到 `UPDATE` 零 `await`），先执行 `inherit→custom` 实时快照基底合并，再在 `patch.rules` 存在时调用 `bumpChatRulesRev(id)`：
       ```ts
       const own = parseRules(cur.rules_json, cur.id);
       const baseRules =
         cur.kind === 'group' && own.rules_mode === 'inherit' && patch.rules?.rules_mode === 'custom'
           ? chatRules(cur)
           : own;
       const rules = patch.rules ? JSON.stringify({ ...baseRules, ...patch.rules }) : cur.rules_json;
       // ... UPDATE chats ...
       if (patch.rules) bumpChatRulesRev(id);
       ```
     - `repo.ts:801-817` `patchChatRulesRaw`（`ext.ts:1807` 外部通道 `podchat_set_rules` 经此落库）：在 `UPDATE chats SET rules_json=?` 后调用 `bumpChatRulesRev(id)`。
     - `repo.ts:591-601` `writeGlobalRules`（`system.ts:326` `PUT /api/rules/global` 经此落库）：在 `setSetting(GLOBAL_RULES_KEY, ...)` 后执行 `getRulesEpoch(); globalRulesRev = ++rulesRevSeq`。
2. **`apps/server/src/core/dto.ts:214-253`（`toChatDto`）与 `apps/web/src/lib/types.ts:345`（`Chat`）**：
   - `toChatDto(c)` 新增只读全序版本字段 `rulesEpoch: getRulesEpoch()` 与 `rulesRev: getChatRulesRev(c)`；前端 `Chat` 接口新增可选只读字段 `rulesEpoch?: number` 与 `rulesRev?: number`。
3. **`apps/server/src/api/routes/system.ts:258-305`（`/api/bootstrap`）与 `apps/web/src/lib/store.ts`（`lastBootstrapEpoch` + 同 `epoch` `bootstrapSeq` 整包守卫 + 每群规则域防倒退）**：
   - `/api/bootstrap` 顶层下发 `rulesEpoch: getRulesEpoch()`（`apps/web/src/lib/types.ts:443-462` `Bootstrap` 新增 `rulesEpoch?: number`）。
   - `store.ts` 维护 `lastBootstrapEpoch`（初始 `0`）、单调递增请求号 `bootstrapSeq` 与 `lastAppliedBootSeq`：在 `boot()`（`:466-481`）、WS `onReconnect`（`:511-523`）与 `refreshStore()`（`:570-585`，响应 WS `chats_changed` / `safe_mode`）发起前取 `const reqSeq = ++bootstrapSeq`，收到 `b` 后：
     - **整包守卫**：
       - 若 `b.rulesEpoch !== undefined && b.rulesEpoch < lastBootstrapEpoch` → **跨重启旧实例 `bootstrap` 晚到，整包直接拒收**（绝不反向误判重启、绝不倒退基准）；
       - 若 `b.rulesEpoch === lastBootstrapEpoch && reqSeq < lastAppliedBootSeq` → 同 `epoch` 慢 `refreshStore` 晚到，整包拒收（防慢回包把群名等非规则元数据覆盖回旧值）；
       - 若 `b.rulesEpoch !== undefined && b.rulesEpoch > lastBootstrapEpoch` → 正常重启新实例到达，自然推进 `lastBootstrapEpoch = b.rulesEpoch`、`lastAppliedBootSeq = reqSeq`（无需任何「清空/重置旧基准」特判分支）；同 `epoch` 且 `reqSeq >= lastAppliedBootSeq` 时更新 `lastAppliedBootSeq = reqSeq`。
     - **每群合入守卫**：遍历 `b.chats` 合入每条 `incomingChat` 时，采用 `incomingChat` 的最新非规则字段（`title`、`avatar`、`members`、`archived`、`pinned`、`muted`、`last_message` 等），但对其 `rules / rulesEpoch / rulesRev` 单独以 `compareRulesVersion(incomingChat, existingChat) < 0` 守卫——若本地已有更新的规则版本则保留本地 `existingChat.rules / existingChat.rulesEpoch / existingChat.rulesRev` 不倒退。
   - **4 种地狱时序全验证**：
     1. 同实例同字段/跨字段乱序：`(5, 10) < (5, 11)` → **拒收**。
     2. 跨重启旧实例 PUT 晚到：前端已有新实例 `(6, 1)`，旧实例晚到 PUT 带 `(5, 10)` → `5 < 6` → **无条件拒收**（新刹车 100% 不被覆盖）。
     3. 跨重启旧实例 `bootstrap` 晚到：`b.rulesEpoch (5) < lastBootstrapEpoch (6)` → **整包直接拒收**；同 `epoch` 内由 `reqSeq < lastAppliedBootSeq` 防慢 `refreshStore` 覆盖快 `refreshStore` 的群名等非规则元数据。
     4. 正常重启新实例 `bootstrap` 到达：`b.rulesEpoch (6) > lastBootstrapEpoch (5)` → 自然推进基准，零特判分支。
4. **`apps/server/src/api/routes/chats.ts:247-255`（`PUT /api/chats/:id` 非 `nextWillEngage` 分支）**：保留 `:229-246` `nextWillEngage`（`!prevActive → active` 走 `engageChatBrake`，守卫 `scripts/accept-brake-abort.mjs:983-995` D9），在 `else` 分支传给 `updateChat` 前剥离 `incomingRules` 中的 `safe_mode` / `safe_mode_until` / `safe_mode_reason` / `safe_mode_at`（解除刹车仍由 `POST /api/chats/:id/safe-mode` 独占修改），确保任何普通规则 `PUT` 绝无可能误关并发开启的刹车。

#### ③ `ChatView.tsx` `.moreMenu` 交互与渲染（`apps/web/src/components/ChatView.tsx:364-395`）

仅当 `chat.kind === 'group'` 时，在 `.moreMenu` 顶部（手机端折叠动作与 `menuSep` 之后、`改名字 / 头像 / 成员` 之前）插入「自主讨论轮数」区块 + 紧跟一条 `menuSep`：

1. **事件隔离**：外层容器 `.rhythmRow` 与内部所有按钮均调用 `e.stopPropagation()`，且**不调用 `setMoreOpen(false)`**，允许用户连续点 `+` / `-` 调到理想轮数后再点外部遮罩关闭菜单。
2. **`speak_policy === 'pooled'` 态**：
   - 主行：左侧标签「自主讨论轮数」，右侧紧凑步进器 `[ − ]` `N 轮` `[ + ]`（`displayRounds = optimisticRounds ?? readDiscussionRounds(chat.rules)`，真实读回 `1..12`）。
     - 快捷步进器常用上限仍为 `DISCUSSION_ROUNDS_STEPPER_MAX = 8`：`displayRounds <= 1` 时禁用 `−`；**`displayRounds >= 8` 时 `+` 按钮直接 `disabled`**（tooltip 提示「快捷上限 8 轮，更高请到高级微调」），彻底消灭极端群 `20/10`（显示 `11`）点 `+` 反降成 `8` 的悖论；点 `−` 传 `displayRounds - 1`（`11→10→9→8→…→1` 严格单调递减，其中 `10` 写 `10/9` 合法）。
     - **点击前防误触**：当 `isChainZeroBlocked(chat.rules)` 为真时（无论当前 `auto_continue` 开关与否），**在点击前即禁用 `+` 与 `−` 按钮**，杜绝点击前无提示却误把 `inherit` 群转 `custom` 但实跑仍为 1 轮。
   - 副行（条件显示，按优先级二选一）：
     - 若 `isChainZeroBlocked(chat.rules)`（`speak_policy === 'pooled' && max_agent_chain <= 0`）：显式提示「`max_agent_chain=0` 禁止自动接力，请先在群规则高级微调修改」（**绝不静默篡改用户的高级项 `max_agent_chain`**）。
     - 否则若满足 `isCustomDiscussionCombo(chat.rules)`（例如老群 `maxAutoTurns=6, poolBudget=3` 主行显示生效上限 **`4 轮`**，或极端群 `20/10` 主行显示 **`11 轮`**）：显示灰字小注 `自定义组合（${maxAutoTurns}/${poolBudget}），调节后自动对齐`；老群 `6/3` 点 `−` 写 `3`（`maxAutoTurns=3, poolBudget=2`，实跑 4→3 真正减少），点 `+` 写 `5`（`maxAutoTurns=5, poolBudget=4`，实跑 4→5 真正增加）；极端群 `20/10`（`11 轮`）`+` 禁用，点 `−` 写 `10/9` 严格递减。
3. **`speak_policy === 'mention'` 态**：
   - **绝不静默切 `pooled`**。
   - 步进器整体置灰禁用（`disabled`），`readDiscussionRounds` 统一返回 `1` 并显示 `1 轮`（消除 `mention` 群虚高读数）。
   - 副行显示小字 `点名模式不自动接力` + 显式小按钮 `切为自动抽人`。
   - 点击 `切为自动抽人`：通过 `rhythmQueue` 发送 `buildSwitchToPooledPatch(chat.rules)` 最小补丁（**无条件携带 `rules_mode: 'custom'`**，仅含 `speak_policy: 'pooled'` 与必要兜底，原样保留 `auto_continue`、`maxAutoTurns`、`poolBudget`、`agent_can_pass` 等所有字段）；提交成功后当前菜单内自动切换为 `pooled` 步进器态。
4. **`rules_mode === 'inherit'` 态与跨标签防陈旧**：
   - 无论是 `pooled` 下点 `−`/`+`，还是 `mention` 下点 `切为自动抽人`，前端均**无条件在最小策略补丁中携带 `rules_mode: 'custom'`**（不依赖可能陈旧的客户端 `rules_mode` 缓存），由后端 `repo.ts:778` `updateChat` 在原为 `inherit` 时同步以实时 `chatRules(cur)` 为基底原子转为独立规则，在原为 `custom` 时完全幂等，杜绝「跨标签改回 `inherit` 后本页快捷 PUT 返回 200 却未生效」。
   - 本地 `wasInherit = (latestChat?.rules.rules_mode === 'inherit')` **仅用于**决定成功回包后是否触发非报错轻提示 `已转为本群独立规则`（详见 ⑤）。

#### ④ 本地乐观状态与按群分桶单飞串行队列（切群不丢尾包 + 回包防覆盖）

在 `groupRules.ts` 中导出 `createRhythmQueue(...)` 与模块级默认实例 `rhythmQueue`，队列生命周期独立于 `.moreMenu` 与 `ChatView` 切群：

- **分桶状态**：每个 `chatId` 独立维护 `{ inFlight: boolean; pending: RhythmIntent | null; optimisticRounds: number | null }`。
- **调度规则**：
  1. 用户在群 A 连点 `+` / `-`（如 `1 → 2 → 3 → 4`）：立即更新群 A 的 `optimisticRounds` 为新目标值，将最新意图覆写进群 A 的 `pending`（合并中间态，只保留最新目标值）。
  2. 首击直发 + in-flight 尾合并：若群 A `!inFlight`，立刻发 `api.updateChat(chatId, { rules: sentPatch })`；在途期间的新点击覆写 `pending`，待首击回包后自动补发 1 次最新 `pending`。
  3. **每次实际发请求前**：从 `useStore.getState().chatOf(chatId)` 读取最新 `latestChat`，仅用 `latestChat?.rules.rules_mode === 'inherit'` 记录 `wasInherit`（供轻提示使用），并按 `pool_size` / `max_speakers_per_round` 构造**无条件携带 `rules_mode: 'custom'`** 的最小策略补丁 `sentPatch`（绝不带 `safe_mode*`、`model_tier`、`summary_mode`、`round_seed`）。
  4. **切群（A → B）不丢群 A 尾包**：切群时**绝不清空群 A 的 `pending` 或中止群 A 的队列**！群 A 的在途与待发尾包继续在后台串行完成落库，并经 `applyIncomingChatRules` 按 `(rulesEpoch, rulesRev)` 守卫仅合入规则域字段至 `useStore` 中群 A 对应项；切群仅清空当前视图的局部 UI 提示（`rhythmNotice`）并切换读取群 B 的 `rhythmQueue.getOptimisticRounds(chatB.id)`。
  5. **成功与失败处理（严格仅合并规则域字段 + 全序版本守卫）**：
     - 成功：调用 `applyIncomingChatRules(currentChat, res, sentPatch)` 仅合并规则域字段至 store：若两侧均有 `(rulesEpoch, rulesRev)` 且 `compareRulesVersion(res, currentChat) <= 0`（小于**或等于**）直接拒收、原样保留 `currentChat`；若 `compareRulesVersion(res, currentChat) > 0` 则仅更新 `rules / rulesEpoch / rulesRev`，**完整保留 `currentChat` 的 `title`、`avatar`、`members`、`archived` 等全部非规则字段**（彻底杜绝同字段/跨字段/跨重启旧回包覆盖，以及旧 PUT 把并发改名盖回旧名）；任一侧无版本时退化到仅合并 `sentPatch` 策略键；仅当该 `chatId` 的 `pending === null` 时清空其 `optimisticRounds`。
     - 失败：清空该 `chatId` 的 `pending`、回滚该 `chatId` 的 `optimisticRounds = null`，并调用 `useStore.getState().setError(\`保存讨论轮数失败：${err.message}\`)`。

#### ⑤ 非报错轻提示方案（D4 默认值升级：双载体防关菜单漏看）

- **默认方案（D4 选项 A）**：菜单内 `.rhythmNotice` + 菜单关闭后可见的 `ChatView` 顶栏下方轻量中性状态条 `.rhythmBanner`（均为 `role="status"`、`aria-live="polite"`，浅灰/主题微 tint 底色 + `var(--text-sub)` 11~12px 文字，3.5 秒自动消失，切群时立即清空）。这样即使用户点完步进器瞬间立刻点外部关掉菜单，依然能看到「已转为本群独立规则」；单位置仅菜单内 `.rhythmNotice` 保留为 D4 备选项 B 供六月拍板。
- `ErrorBar` 保持纯报错语义，仅在 `api.updateChat` 失败回滚时通过 `setError(...)` 触发。

#### ⑥ 样式改动（`apps/web/src/components/ChatView.module.css`）

- 新增 `.rhythmRow`、`.rhythmHead`、`.rhythmStepper`、`.rhythmBtn`、`.rhythmVal`、`.rhythmSub`、`.rhythmSwitchBtn`、`.rhythmNotice`、`.rhythmBanner`。
- 保持 `.moreMenu` 既有 `max-width: calc(100vw - 24px)`（守卫 `scripts/accept-mobile-layout.mjs:72`），手机端步进按钮点击热区 `min-width: 28px; min-height: 28px`。

---

### 2.2 `#7`：群规则设置简化降噪

#### ① 场景预设常量与匹配/应用纯函数（放 `apps/web/src/lib/groupRules.ts`）

`RulesTab.tsx` **维持唯一顶层声明 `export function RulesTab()`**，零新增 `settings/*.tsx` 顶层声明，不动 `scripts/fixtures/settings-decls.json`（56 声明数与 `exported` 属性原样不变）。

预设表（唯一真源）：

| 预设 ID | 芯片文案 | 一句话说明 | 写入的基础字段（**绝不覆盖高级区字段**） |
|---|---|---|---|
| `quiet` | 安静点名 | 只在你 @ 时回应，不自动接力 | `{ speak_policy: 'mention', auto_continue: false }` |
| `casual` | 自然闲聊 | 每次抽 2 人，最多连聊 3 轮，没话可跳过 | `{ speak_policy: 'pooled', pool_size: 2, auto_continue: true, maxAutoTurns: 3, poolBudget: 2, agent_can_pass: true }` |
| `brainstorm` | 群策讨论 | 每次抽 3 人，最多连聊 5 轮，尽量都发言 | `{ speak_policy: 'pooled', pool_size: 3, auto_continue: true, maxAutoTurns: 5, poolBudget: 4, agent_can_pass: false }` |
| `custom` | 自定义 | 基础参数不完全匹配前三者时自动高亮（只读状态芯片，点击无写操作） | — |

匹配纯函数 `detectRulePreset(r: ChatRules): RulePresetId`：
- 若 `r.speak_policy === 'mention' && r.auto_continue === false` → `'quiet'`（注意：`quiet` 不限制 `agent_can_pass` 与 `pool_size`，因此点名群微调「允许没话时跳过」仍属 `quiet`）。
- 否则若 `r.speak_policy === 'pooled' && r.pool_size === 2 && r.auto_continue === true && r.maxAutoTurns === 3 && r.poolBudget === 2 && r.agent_can_pass === true` → `'casual'`。
- 否则若 `r.speak_policy === 'pooled' && r.pool_size === 3 && r.auto_continue === true && r.maxAutoTurns === 5 && r.poolBudget === 4 && r.agent_can_pass === false` → `'brainstorm'`。
- 否则 → `'custom'`。

应用纯函数 `applyRulePreset(base: ChatRules, preset: Exclude<RulePresetId, 'custom'>): { next: ChatRules; changedKeys: (keyof ChatRules)[] }`：
- 仅浅合并上表对应预设字段并返回本次修改的 `changedKeys`，**原样保留** `mention_mode`、`pool_window`、`pool_mode`、`max_speakers_per_round`、`max_speaks_per_agent`、`gate_mode`、`min_speakers`、`max_agent_chain`、`cooldown_*`、`budget_*`、`safe_mode*`、`model_tier`、`summary_mode`、`rules_mode`、`external_admin`、`round_seed`。
- **按脏字段集合 `dirtyKeys: Set<keyof ChatRules>` 增量提交 + `reconcileDirtyKeysWithGuard` 绑定 `(targetKey, draftGen)` 防在途丢改与跨目标清脏（取代原单个 `discussionDirty`）**：
  - 在 `apps/web/src/lib/groupRules.ts` 新增纯函数 `reconcileDirtyKeysWithGuard(ctx, submittedCtx, dirtyKeys, submittedSnapshot, currentRules)`：
    ```ts
    export interface DraftReconcileContext {
      /** 当前编辑目标标识：全局为 'global'，单群为 chatId */
      targetKey: string;
      /** 表单草稿代次：每次切 scope / 切群 / 整表切换加载新目标时单调递增 */
      draftGen: number;
    }

    /**
     * 保存成功回包后收敛脏键与基线（带目标 + 代次守卫）：
     * 1. 若 ctx.targetKey !== submittedCtx.targetKey || ctx.draftGen !== submittedCtx.draftGen，
     *    直接原样返回 dirtyKeys 且 applied: false（绝不跨群/跨 scope/跨代次误清脏键）。
     * 2. 匹配时，对 submittedSnapshot 中每个键 k，仅当 currentRules[k] === sentValue 时才从 dirtyKeys 移除，
     *    并返回 confirmedPatch（仅含这些已确认键，用于同步更新 baseRules）；
     *    在途期间用户刚改的其他字段、或对同一字段再次改出的新值 100% 保留在 nextDirtyKeys 中。
     */
    export function reconcileDirtyKeysWithGuard(
      ctx: DraftReconcileContext,
      submittedCtx: DraftReconcileContext,
      dirtyKeys: ReadonlySet<keyof ChatRules>,
      submittedSnapshot: Partial<ChatRules>,
      currentRules: ChatRules,
    ): { applied: boolean; nextDirtyKeys: Set<keyof ChatRules>; confirmedPatch: Partial<ChatRules> } {
      if (ctx.targetKey !== submittedCtx.targetKey || ctx.draftGen !== submittedCtx.draftGen) {
        return { applied: false, nextDirtyKeys: new Set(dirtyKeys), confirmedPatch: {} };
      }
      const nextDirtyKeys = new Set(dirtyKeys);
      const confirmedPatch: Partial<ChatRules> = {};
      for (const [k, sentValue] of Object.entries(submittedSnapshot) as [keyof ChatRules, ChatRules[keyof ChatRules]][]) {
        if (currentRules[k] === sentValue) {
          nextDirtyKeys.delete(k);
          (confirmedPatch as Record<string, unknown>)[k] = sentValue;
        }
      }
      return { applied: true, nextDirtyKeys, confirmedPatch };
    }
    ```
  - `RulesTab.tsx` 维护 `dirtyKeys: Set<keyof ChatRules>`、`latestRulesRef`、`draftGenRef = useRef(0)` 与 `draftTargetRef = useRef<string>('')`（`targetKey = editingGlobal ? 'global' : (chat?.id ?? pick ?? '')`）：
    - 凡切换 `scope`、切换群下拉 `pick`（`chat?.id`）、或整表切换加载新目标时，递增 `draftGenRef.current += 1`、更新 `draftTargetRef.current = nextTargetKey` 并清空 `dirtyKeys`（**保存成功绝不直接清空全部 `dirtyKeys`**）；
    - 发起 `save()` 前，捕获提交上下文 `{ reqGen: draftGenRef.current, reqTargetKey: targetKey, submittedSnapshot }`（仅摘取 `dirtyKeys` 对应键且永不提交 `safe_mode*`）；
    - 保存请求成功回包后，先校验并调用 `reconcileDirtyKeysWithGuard({ targetKey: draftTargetRef.current, draftGen: draftGenRef.current }, { targetKey: reqTargetKey, draftGen: reqGen }, prevDirtyKeys, submittedSnapshot, latestRulesRef.current)`：若 `applied === false`（回包时已切群、切 scope 或重新加载目标）则**直接忽略本次回包对 `dirtyKeys` 与 `baseRules` 的对账**（防止群 A 提交 `pool_size=3` 后立刻切到群 B 且 B 也改了 `pool_size=3` 时，A 的回包误清 B 的脏键导致静默漏提交）；仅当 `applied === true` 时移除与 `sentValue` 仍相等的键并仅将 `confirmedPatch` 写入 `baseRules`，**绝不覆写用户在途编辑中的草稿字段**；
    - 改基础区「自主讨论轮数」→ 仅标记 `auto_continue`（若 `targetRounds >= 2` 同时标记 `maxAutoTurns`、`poolBudget`）；
    - 点选预设芯片 → 仅标记该预设的 `changedKeys`；
    - 在高级区单改 `poolBudget` → 仅标记 `poolBudget`（绝不覆盖 `maxAutoTurns` / `auto_continue` 或同期并发修改的其他字段）；
    - 未动这三项只改别的字段 → 三项均不在提交 `patch` 中，天然保护老群 `6/3` 组合并通过 `scripts/accept-discussion.mjs`。
  - **全局模式安全性（已核查 `repo.ts:591-601`）**：`PUT /api/rules/global` 底层 `writeGlobalRules` 是白名单浅合并，按 `dirtyKeys` 增量提交在 `'global'` 与 `'chat'` 两种模式下均 100% 安全；若 `dirtyKeys.size === 0` 则无需发空写请求，直接提示「没有需要保存的改动」。
  - `switchMode('custom')` 改为仅发送 `{ rules_mode: 'custom' }`，由后端 `updateChat` 同步以实时 `chatRules(cur)` 原子切独立，避免覆盖并发刹车/其他字段。

#### ② `RulesTab.tsx` 页面分层结构

1. **顶部 Scope 栏（保留既有断言）**：
   - 保留 `群规则` 标题、`这个群` / `全局默认` 切换按钮、群下拉选择器（守卫 `scripts/accept-ui-layout.mjs:207`）。
2. **刹车总开关卡（保留原位、即时生效）**：
   - 非全局态（`!editingGlobal`）保持原样展示在表单最上方（`RulesTab.tsx:217-273`），独立走 `api.setSafeMode(...)` 即时生效，不受「保存」按钮控制。
3. **`inherit` 态卡片 + 只读生效规则镜像（`isInherit === true`）**：
   - 保留原卡片与既有断言文案：`这个群当前跟随全局`、`改为独立配置（复制当前值）`、`去编辑全局默认`、以及源码中的 `rules_mode`（守卫 `scripts/accept-ui-layout.mjs:208`）。
   - 新增 **只读生效规则摘要/镜像块**（数据源为 `globalRules ?? chatRulesState`）：以紧凑只读标签行展示当前生效的场景归属（`detectRulePreset` 中文名）、发言方式、每次抽几人（`pooled` 时）、自主讨论轮数（`readDiscussionRounds`，生效上限口径）、允许没话时跳过，让用户一眼看清「跟随全局」当下实际跑的是什么规则。
4. **场景预设芯片行（非 `inherit` 态最上方）**：
   - 4 枚芯片：`安静点名` / `自然闲聊` / `群策讨论` / `自定义`（当前匹配项高亮；`自定义` 为只读状态标签 `aria-disabled="true"` / 非按钮或禁用态，提示「已自定义基础参数」）。
   - 下方一行小字展示当前选中预设的一句话说明。
5. **基础区（4 个核心人话控件，无英文键名干扰）**：
   - **发言方式**（`speak_policy`）：`只响应 @ 点名`（`mention`） / `自动抽人轮流聊`（`pooled`）。
   - **每次抽几人**（`pool_size`，1..8）：仅 `speak_policy === 'pooled'` 时显示（`mention` 态隐藏或置灰收起，见 §3 Q2，默认推荐 `mention` 态直接隐藏以最大化降噪）。
   - **自主讨论轮数**（复用 `readDiscussionRounds` / `isCustomDiscussionCombo` / `isChainZeroBlocked`，真实读回 `1..12`）：
     - `pooled` 态可调，快捷步进上限仍为 `DISCUSSION_ROUNDS_STEPPER_MAX = 8`：`displayRounds >= 8` 时 `+` 按钮直接 `disabled`（tooltip「快捷上限 8 轮，更高请到高级微调」），点 `−` 传 `displayRounds - 1`（极端群 `20/10` 显 `11` 时 `11→10→9→8→…→1` 严格递减）；展示底层映射小字；老群自定义组合保留既有提示语并按真实生效上限显示；若 `isChainZeroBlocked(rules)` 为真（无论 `auto_continue` 真假），**点击前即禁用 `+`/`−` 按钮**并在下方显式标明「`max_agent_chain=0` 禁止自动接力，请先在群规则高级微调修改」（不静默修改 `max_agent_chain`）。
     - `mention` 态 `readDiscussionRounds` 统一返回 `1`，控件置灰禁用 + 提示「发言策略是点名模式，自主讨论不生效」+ `切为自动抽人` 按钮（应用 `buildSwitchToPooledPatch` 对应基础键并记入 `dirtyKeys`）。
   - **允许没话时跳过**（`agent_can_pass`）：`开（没话时可跳过）` / `关（抽中或被 @ 必须开口）`。按 §1.2 核查结果，**`mention` 态与 `pooled` 态均保持显示且可编辑**。
6. **高级区（复用 `CollapsibleSection`，默认收起）**：
   - 复用 `apps/web/src/components/CollapsibleSection.tsx`（`id="rules-advanced"`，`title="高级微调"`，`meta` 显示非默认高级项数量或「发言池 · 门控 · 防跑飞与冷却」）。
   - **折叠状态默认收起**（`useState(false)`，不污染 `SideRail` 的 `podchat.rail.sections` localStorage 键）。
   - 内部按逻辑分 **3 组**，全部字段采用统一标签格式：**中文人话主标签 + 灰字等宽副标原键名**（`<code className={styles.keyHint}>key_name</code>`），与基础区严格双向同步（共用同一份 `rules` state，任意项改动仅把自身键加入 `dirtyKeys`）：
     - **组 1 · 发言池与 @ 规则**：
       - `有 @ 时是否额外抽人` `mention_mode`
       - `回顾最近消息数` `pool_window`
       - `每轮最多几人开口（人）` `max_speakers_per_round`
       - `每人最多说几句（次/人）` `max_speaks_per_agent`
       - `池空后处理方式` `pool_mode`
     - **组 2 · 门控与兜底发言**：
       - `跳过判定方式` `gate_mode`
       - `全员跳过时至少逼几人开口` `min_speakers`
     - **组 3 · 自动接力底层闸、冷却与预算**：
       - `开启自动接力` `auto_continue`（仅标脏 `auto_continue`）
       - `最多自动接力子轮` `maxAutoTurns`（仅标脏 `maxAutoTurns`）
       - `额外抽人次数上限` `poolBudget`（仅标脏 `poolBudget`）
       - `互 @ 连续接力上限` `max_agent_chain`
       - `冷却时间窗口（秒）` `cooldown_seconds`
       - `冷却窗口内最多发言` `cooldown_max`
       - `冷却生效范围` `cooldown_scope`
       - `单段 Token 预算闸（0 = 关）` `budget_max_tokens`
   - 底部保留原刹车说明 `note` 与「保存 / 保存全局默认」「改回跟随全局」操作栏（保存成功通过 `reconcileDirtyKeysWithGuard` 校验 `(targetKey, draftGen)`，仅在同目标同代次时清已确认且未在途再改的脏键，绝不跨目标清脏或覆写在途草稿）。

#### ③ 顶栏「跟随全局」徽章直达设置页 `rules` 页签（对应 §4 D2，默认开启）

- `apps/web/src/components/settings/index.tsx:29-30`：`Settings({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab })`，初始化 `useState<Tab>(initialTab ?? 'profile')`，并加 `useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab])` 双保险（即使当前 `App.tsx:546` 为条件挂载，也能防后续常驻挂载或已打开态二次跳转失效）。**不改动 `shared.tsx` 的 `Tab` 声明，不动 `Settings.tsx` 的 re-export 壳，零触碰 `settings-decls.json`**。
- `apps/web/src/App.tsx:265, 504, 546`：将 `settingsOpen: boolean` 扩展为 `settingsTab: 'profile' | 'rules' | null`（或保留 `settingsOpen` + `settingsInitialTab`），`ChatView` 的 `onOpenSettings` 支持可选参数 `onOpenSettings: (tab?: 'rules') => void`。
- `apps/web/src/components/ChatView.tsx:310-314`：顶栏「跟随全局」徽章 `onClick` 改为 `() => onOpenSettings('rules')`，`title` 改为 `"点击打开群规则设置"`。核实 `RulesTab.tsx:24-29` 默认 `pick = activeChatId`、`scope = 'chat'`，跳入后自动定位当前群（「这个群」视图）；核实 `scripts/accept-v1141-hygiene.mjs:461` 正则 `/(?:setEditingChat\s*\(\s*true\s*\)|onOpenSettings)/` 原样通过！

---

### 2.3 `#6`：群聊「第 X / 最多 Y 轮」提示词注入

#### ① 精确 `maxSubRounds` 公式（归属纯模块 `apps/server/src/core/brakes.ts`）

核实 `apps/server/src/core/brakes.ts:7` 仅有唯一一行 `import type`，无任何 DB / 定时器副作用。将 `HARD_MAX_SUBROUNDS = 12` 从 `orchestrator.ts:1056` 迁至 `brakes.ts` 并与 `computeMaxSubRounds` 一起导出（与 `shouldContinueRound` 共处同一文件），`orchestrator.ts` 导入复用，T4 可无副作用直接 `import`：

```ts
/** 一轮里最多几个子轮（安全上限，防 rules 被手改成离谱值） */
export const HARD_MAX_SUBROUNDS = 12;

export function computeMaxSubRounds(rules: Required<ChatRules>): number {
  if (!rules.auto_continue || rules.speak_policy !== 'pooled') return 1;
  // ★ brakes.ts:269 在首子轮结束后判定 state.chain >= rules.max_agent_chain；
  //   当 max_agent_chain <= 0 时（0 >= 0 恒真），第 1 子轮结束后必定终止，最多仅 1 轮。
  //   当 max_agent_chain >= 1 时，chain 仅在 agent 互相 @ 时递增，属条件早停闸，不钳位上限。
  if (rules.max_agent_chain <= 0) return 1;
  return Math.max(
    1,
    Math.min(rules.maxAutoTurns, rules.poolBudget + 1, HARD_MAX_SUBROUNDS),
  );
}
```

**公式边界验算表**：

| 规则组合 | `computeMaxSubRounds` | 是否注入进度提示 | 实际运行上限核验（对照 `brakes.ts:265-274` + `orchestrator.ts:639-644, 768, 1088`） |
|---|---:|---|---|
| `speak_policy='mention', auto_continue=true, maxAutoTurns=5, poolBudget=4` | `1` | 否 | `brakes.ts:267` 第 1 轮后必停 → 实际最多 1 轮 |
| `speak_policy='pooled', auto_continue=false, maxAutoTurns=5, poolBudget=4` | `1` | 否 | `brakes.ts:266` 第 1 轮后必停 → 实际最多 1 轮 |
| `speak_policy='pooled', auto_continue=true, maxAutoTurns=5, poolBudget=4, max_agent_chain=0` | `1` | 否 | `brakes.ts:269` `0 >= 0` 第 1 轮后必停 → 实际最多 1 轮 |
| `speak_policy='pooled', auto_continue=true, maxAutoTurns=5, poolBudget=4, max_agent_chain=2` | `5` | 是 | 无互 `@` 时可跑满 5 轮；若互 `@` 达 2 次则提前结束（符合「可能提前结束」） |
| `speak_policy='pooled', auto_continue=true, maxAutoTurns=6, poolBudget=3, max_agent_chain=2`（老群） | `4` | 是 | `min(6, 3+1, 12) = 4`，`poolRounds` 用完 3 次即停 → 实际最多 4 轮 |
| `speak_policy='pooled', auto_continue=true, maxAutoTurns=20, poolBudget=10, max_agent_chain=5` | `11` | 是 | `min(20, 10+1, 12) = 11`（`normalizeRules` 夹 `poolBudget <= 10`） |
| `speak_policy='pooled', auto_continue=true, maxAutoTurns=20, poolBudget=15, max_agent_chain=5`（未归一） | `12` | 是 | `HARD_MAX_SUBROUNDS = 12` 兜底 |
| 预算闸触发降级（`spendGate.downgrade === true`） | `1` | 否 | `orchestrator.ts:639-644` 将 `effectiveRules.auto_continue = false` 并于 `:768` 传入 `runRound` 成为 `ctx.rules`，`computeMaxSubRounds(ctx.rules)` 返回 `1` |

#### ② 数据类型与透传链路

1. **类型定义**（`apps/server/src/core/context.ts` 与 `apps/server/src/core/turn/types.ts`）：
   ```ts
   export interface DiscussionProgress {
     current: number;
     max: number;
   }
   ```
   - `TurnOptions`（`apps/server/src/core/turn/types.ts:66` 下方）新增可选字段：`discussionProgress?: DiscussionProgress;`。
   - `assemble` 参数（`apps/server/src/core/context.ts:993` 下方）新增可选字段：`discussionProgress?: DiscussionProgress;`。
2. **编排层构造与透传**（`apps/server/src/core/orchestrator.ts`）：
   - `orchestrator.ts` 从 `./brakes.js` 导入 `HARD_MAX_SUBROUNDS` 与 `computeMaxSubRounds`；在 `runRound`（`:1086`）循环前计算一次：`const maxSubRounds = chat.kind === 'group' ? computeMaxSubRounds(ctx.rules) : 1;`（核实 `:639-644` 与 `:768`，此处的 `ctx.rules` 已是应用了 `spendGate.downgrade` 降级的 `effectiveRules`）。
   - 仅当 `chat.kind === 'group' && maxSubRounds > 1` 时，构造 `const discussionProgress = { current: subRound, max: maxSubRounds };`，否则为 `undefined`。
   - `runSubRound(ctx, speakers, subRound, spokenTextsInRound, discussionProgress)` → 传入 `runTurn({ ..., discussionProgress })`（`:1435-1448`）。
   - `runForcedSpeaker(ctx, forced.id, discussionProgress)` → 传入 `runTurn({ ..., discussionProgress })`（`:1553-1565`，全员 pass 兜底仍在同一子轮内）。
   - `retryMessage`（`:1977`）与 `continueMessage`（`:2084`）：**不传（`undefined`）**，单条重试/续写不属于多轮接力上下文。
3. **`turn.ts` 透传**（`apps/server/src/core/turn.ts:339`）：
   - 调用 `assemble({ ..., forcedNotice: opts.forcedNotice, discussionProgress: opts.discussionProgress })`。

#### ③ 提示词文案与 `tail` 精确拼接（`apps/server/src/core/context.ts:1244-1265`）

格式化纯函数（导出便于单测）：

```ts
export function formatDiscussionProgress(progress?: DiscussionProgress): string {
  if (!progress || progress.max <= 1 || progress.current < 1) return '';
  if (progress.current >= progress.max) {
    return `本话题讨论进度：第 ${progress.current} / 最多 ${progress.max} 轮（本轮为最后一轮，请自然收口）。`;
  }
  return `本话题讨论进度：第 ${progress.current} / 最多 ${progress.max} 轮（可能提前结束）。`;
}
```

- **文案铁律**：严禁出现「还剩几次发言」字样；不带群名（群名只在静态段出现 1 次，守卫 `scripts/accept-message-ux.mjs:646`）。
- **`tail` 精确拼接**（替换 `apps/server/src/core/context.ts:1246-1262`）：
  ```ts
  const progressNotice = formatDiscussionProgress(args.discussionProgress);
  const triggerInPicked = Boolean(triggerMessageId && picked.some((m) => m.id === triggerMessageId));
  const nowLines: string[] = [`## 现在（${nowStamp()}）`];
  if (progressNotice) nowLines.push(progressNotice);
  if (forcedNotice) nowLines.push(forcedNotice);
  if (!triggerInPicked) {
    let currentLabel = '';
    if (triggerSource?.startsWith('external:')) {
      const extSender = lookupSender(triggerSource.slice('external:'.length));
      if (extSender) currentLabel = `【${extSender.name}·外部】`;
    }
    nowLines.push(`${currentLabel}${currentText}`);
  }
  tail.push(nowLines.join('\n'));
  ```
- **零破坏性核对**：
  - 当 `discussionProgress === undefined` 或 `max <= 1` 时，`progressNotice === ''`，产出字符串与原 `:1247-1262` **逐字节等价**。
  - `buildStatic()`、`segmentHashes`、`messages[0].systemParts`、`messages.length` 全部零变化，四家 Provider（Anthropic / OpenAI / Gemini / DeepSeek）Prompt Cache 100% 零失效。

---

### 2.4 不动什么与既有测试守卫清单

#### 明确不动

- 数据库表结构（`schema.sql` 维持 v16）、`DEFAULT_RULES`、`parseRules`、`normalizeRules`、`estimateMaxCalls`、`shouldContinueRound`、`runGate`。
- `apps/web/src/components/ErrorBar.tsx` / `ErrorBar.module.css`、`apps/web/src/components/Settings.tsx`（7 行出口壳）、`scripts/fixtures/settings-decls.json`（56 声明基线）。
- `apps/server/src/core/context.ts` 的 `buildStatic()` 与 `systemParts[0..1]`。

#### 既有测试守卫清单（施工与收口必检）

| 既有测试脚本 | 守卫内容与关键位置 | 本次方案如何保证 100% 绿 |
|---|---|---|
| `scripts/accept-settings-split.mjs` | `settings/*.tsx` 顶层声明总数 === 56、kind 不变、单文件 <= 900 行、`Settings.tsx` <= 20 行 | 全部预设/纯函数/队列放 `apps/web/src/lib/groupRules.ts`；`RulesTab.tsx` 仅保留唯一顶层声明 `RulesTab`；`index.tsx` 仅扩展 `Settings` 参数 |
| `scripts/accept-discussion.mjs` | 内联旧纯函数 + 老群 `poolBudget=3` 改别项保存不被偷改 + `estimateMaxCalls` 上界 | 脚本未 `import` 前端，改前端生效上限口径零冲突；`RulesTab` 按 `dirtyKeys` 增量提交天然不触碰未改三项；不动 `estimateMaxCalls` |
| `scripts/accept-brake-abort.mjs` | D9（`:983-995`）：`PUT /api/chats/:id` 设 `safe_mode: true` 走 `nextWillEngage` → `engageChatBrake` 真实断流 | 保留 `chats.ts:229-246` `nextWillEngage` 路径，仅在 `:247-255` 非激活刹车分支剥离 `safe_mode*` |
| `scripts/accept-model-tier.mjs` | `:488-490`：`PUT /api/chats/:id` 只传 `{ model_tier }` 不覆盖 `safe_mode` | `updateChat` 保持浅合并语义 |
| `scripts/accept-ui-layout.mjs` | `RulesTab` 含「这个群」「全局默认」「rules_mode」「改为独立配置」；`moreMenu` 含恢复隐藏提示与手机会话段 | `#7` 完整保留四项断言文案；`#5` 增量插入 `.moreMenu` 不删改原项 |
| `scripts/accept-v1141-hygiene.mjs` | 项 7：`ChatView.tsx` 对 `group + inherit` 渲染可点击「跟随全局」按钮调用 `setEditingChat(true)` 或 `onOpenSettings` | 改用 `onOpenSettings('rules')` 命中正则 `/(?:setEditingChat\s*\(\s*true\s*\)|onOpenSettings)/` |
| `scripts/accept-mobile-layout.mjs` | `.moreMenu` 保留 `max-width: calc(100vw - 24px)` | 不破坏原 `.moreMenu` 限宽样式 |
| `scripts/accept-ux-prompt.mjs` | `ChatView` `.moreMenu` 导出菜单项完好 | 新增行在导出行上方，不动导出行 |
| `scripts/accept-v1131-fixes.mjs`、`accept-message-ux.mjs`、`accept-provenance.mjs` | `messages` 末尾独立 `## 现在（`、触发词不重复、群名全 prompt 仅出现 1 次、静态 `segmentHashes` 稳定 | 进度提示仅挂在 `## 现在（` 下方、不含群名、不进静态段、单轮不注入 |
| `scripts/accept-rules-scope.mjs` | `inherit` / `custom` 后端语义与隔离；刹车/模型档/摘要永不被全局覆盖 | `updateChat` 仅在 `inherit→custom` 时以实时 `chatRules(cur)` 作基底，保持隔离且保住单群运行态 |

### 2.5 实施批次顺序、每批出口与可砍线

| 批次 | 范围 | 出口标准 | 可砍线 |
|---|---|---|---|
| **Batch 1（底层纯逻辑 + 后端 `(rulesEpoch, rulesRev)`/防并发与 `#6`）** | 新建 `apps/web/src/lib/groupRules.ts`（含 `compareRulesVersion`、仅合并规则域字段的 `applyIncomingChatRules`、`reconcileDirtyKeysWithGuard`、`createRhythmQueue`）；后端 `repo.ts`（`initRulesEpoch` / `getRulesEpoch` 复用 `settings['runtime.rules_epoch']` + `updateChat` 原子 `inherit→custom` + 全规则写路径单调 `rulesRev`）、`main.ts`（`:135` 紧接 `migrate(db)` 调用 `initRulesEpoch()`）、`dto.ts`（`rulesEpoch` + `rulesRev`）、`system.ts`（`/api/bootstrap` 顶层 `rulesEpoch`）、`chats.ts`（非激活分支剥离 `safe_mode*`）；实现 `#6`（`brakes.ts` / `orchestrator.ts` / `turn/types.ts` / `turn.ts` / `context.ts`） | `tsc --noEmit` 零错；`accept-v1131-fixes` / `accept-message-ux` / `accept-provenance` / `accept-discussion` / `accept-brake-abort` / `accept-rules-scope` 全绿 | 不可砍（全包核心） |
| **Batch 2（`#5` 菜单快捷步进器 + store 全序版本守卫）** | `ChatView.tsx` / `ChatView.module.css` 与 `apps/web/src/lib/store.ts` / `types.ts` 接入 `groupRules.ts`、`rhythmQueue`、`compareRulesVersion`、`applyIncomingChatRules`、`(rulesEpoch, rulesRev)`、`lastBootstrapEpoch` + 同 `epoch` `bootstrapSeq` 整包守卫与每群规则域防倒退、`.rhythmNotice` 与 `.rhythmBanner` | `tsc --noEmit` + `vite build` 零错；`accept-mobile-layout` / `accept-ux-prompt` 全绿 | 无 |
| **Batch 3（`#7` 群规则简化 + 顶栏跳转）** | `RulesTab.tsx`（`dirtyKeys` 增量提交 + `reconcileDirtyKeysWithGuard` + `draftGenRef` / `draftTargetRef` + `latestRulesRef` + 预设 + `CollapsibleSection`）/ `Settings.module.css` + `settings/index.tsx`（含 `useEffect([initialTab])`）& `App.tsx` | `accept-settings-split` / `accept-ui-layout` / `accept-v1141-hygiene` 全绿 | 若工期/风险收紧，可砍顶栏「跟随全局」跳 `rules` 页签（维持现状跳 `ChatEditPanel`），不影响 `#5/#7/#6` 主体 |
| **Batch 4（验收脚本与全量回归）** | 新增 `scripts/accept-v1227-group-rhythm.mjs`（T1~T9）并挂入 `scripts/lib/suites.mjs`，跑 `node scripts/accept-parallel.mjs` 全量回归 | 新套 100% 绿 + 全量 172 套零回归 | 不可砍 |

---

## 3. 要评审的问题

1. **`#5` 连点步进器的请求策略：首击直发 + in-flight 尾合并 vs. 200ms 防抖合并？**
   - **A（默认推荐：首击直发 + in-flight 尾合并）**：第一次点击立刻发 `api.updateChat`，若在途期间用户继续连点 `+`（如 `1→2→3→4`），在途请求结束后只补发 1 次最新目标值 `4`。优点：单次点击零延迟落库，关菜单无需依赖 `unmount flush` 也不丢首击；缺点：快速连点 4 次最多发 2 次 PUT（`2` 和 `4`）。
   - **B（纯 200ms 防抖 + 关菜单/卸载/切群前强制 flush）**：快速连点 4 次仅发 1 次 PUT。缺点：需要严格管理定时器与关闭/卸载 flush 路径，且单次点击多 200ms 延迟。

2. **`#7` 基础区中「每次抽几人」（`pool_size`）在 `speak_policy === 'mention'` 时的呈现方式？**
   - **A（默认推荐：直接隐藏）**：`mention` 模式下不走发言池抽人，隐藏该控件可让「安静点名」场景下基础区只剩 3 项（发言方式、自主讨论轮数置灰提示、允许没话时跳过），降噪最彻底；用户点「切为自动抽人」后立即显现。
   - **B（置灰保留）**：与「自主讨论轮数」一样保持占位并置灰，减少切换策略时的表单高度跳动，但视觉噪音略高。

3. **`#5` `inherit` 群切 `custom` 后的轻提示：菜单内 + 顶栏下方中性状态条双载体 vs. 仅菜单内局部条？**
   - **A（默认推荐：双载体，菜单内 `.rhythmNotice` + 菜单关闭后可见的 `ChatView` 顶栏下方非报错 `role="status"` 中性状态条，3.5s 自动消失）**：即使用户点完步进器瞬间立刻点外部关闭菜单，依然能看到「已转为本群独立规则」，不漏提示。
   - **B（仅菜单内局部 `.rhythmNotice`）**：零额外顶栏条，但若用户在请求回包前已关掉菜单会看不到提示。

4. **`#6` 当 `max_agent_chain >= 1` 且 `< min(maxAutoTurns, poolBudget + 1)` 时，进度提示分母是否按本文方案不以 `max_agent_chain` 钳位？**
   - 按 §1.3 核查，`chain` 仅在 agent 互 `@` 时递增，不互 `@` 时可跑满 `min(maxAutoTurns, poolBudget + 1, 12)`；若错误按 `max_agent_chain`（默认 2）钳位，则 5 轮讨论在第 2 轮就会误报「最后一轮，请自然收口」并破坏第 3~5 轮。本文方案仅在 `max_agent_chain <= 0` 时钳位为 `1`，`>= 1` 时保持不钳位并以「可能提前结束」兜底。请评审确认该口径无歧义。

5. **`#7` 全面改为按脏字段集合 `dirtyKeys` 增量提交（并配 `reconcileDirtyKeysWithGuard` 绑定 `(targetKey, draftGen)` 防保存在途丢改与跨目标清脏），取代原单个 `discussionDirty`？**
   - 核实后端 `PUT /api/chats/:id`（`repo.ts:778`）与 `PUT /api/rules/global`（`repo.ts:591-601`）均为浅合并。改为按 `dirtyKeys` 只提交用户真正改动的键，且保存成功回包后先校验 `(targetKey, draftGen)` 再通过 `reconcileDirtyKeysWithGuard` 仅清掉同目标同代次且与提交快照一致的已确认键后：① 在高级区单改 `poolBudget` 仅写 `poolBudget`，既不会被还原回原值，也不会误带 `maxAutoTurns` / `auto_continue` 或覆盖并发修改的刹车/其他字段；② 保存在途期间用户继续改动的字段 100% 保留在 `dirtyKeys` 中不静默丢失，切群/切 scope 后的旧回包绝不跨目标清脏；③ 未动连聊三项只改别的字段时三项不在 payload 中，天然保护老群 `6/3` 组合。请评审确认。

---

## 4. 待六月拍板

> 以下每条均已给出安全默认值；若六月未单独指定，施工时直接按默认值执行。

| 编号 | 拍板项 | 可选项 | 安全默认值 |
|---|---|---|---|
| **D1** | `#5` 步进器请求节流策略（对应 §3 Q1） | **A**：首击直发 + in-flight 尾合并 / **B**：200ms 防抖 + 关菜单 flush | **A**（首击零延迟，无漏 flush 风险） |
| **D2** | 顶栏「跟随全局」徽章是否改为直达设置页「群规则」页签（对应 §2.2.③） | **A**：改为直达 `Settings(initialTab='rules')` / **B**：保持现状打开 `ChatEditPanel` | **A**（解决点「跟随全局」却跳去改群名的错位，跳入后默认落在当前群「这个群」视图，且不碰 `settings-decls.json`） |
| **D3** | `#7` `mention` 态下基础区「每次抽几人」是否隐藏（对应 §3 Q2） | **A**：`mention` 态隐藏，切 `pooled` 显现 / **B**：置灰保留占位 | **A**（降噪最干净） |
| **D4** | `#5` `inherit → custom` 轻提示载体（对应 §3 Q3） | **A**：菜单内 `.rhythmNotice` + 菜单关闭/顶部轻量中性状态条（`role="status"`，3.5s 自动消失） / **B**：仅菜单内 `.rhythmNotice` | **A**（点完立刻关菜单也能看到「已转为本群独立规则」） |

---

## 5. 验收计划

### 5.1 新增验收脚本：`scripts/accept-v1227-group-rhythm.mjs`

并挂入 `scripts/lib/suites.mjs`（使总套数由 171 升至 172）。全部断言均为**能红的真断言**（纯函数直调 + 行为级可控延迟并发测试 + 真 HTTP/SQLite 编排抓包 + 精准源码结构检查）：

| 编号 | 覆盖项 | 测试方式 | 真断言（改错必红） |
|---|---|---|---|
| **T1** | `#5/#7` 共享轮数纯函数（真实生效上限口径） | 直接 `import` `apps/web/src/lib/groupRules.ts` | `readDiscussionRounds`：`mention` 群（即便 `auto_continue=true, 5/4`）读回 **`1`**、关=1、老群 `true/6/3`→**`4`**（`isCustomDiscussionCombo`→`true`，`−`→`3/2`、`+`→`5/4`；`3/2`→`false`）、极端 `20/10` 读回 **`11`**（绝不虚报 `8`、`isCustomDiscussionCombo`→`true`、`+` 在 `>=8` 禁用、`−` 传 `10`→`10/9` 严格递减；未归一 `99/99`→`12`）、非法 `0/0`→`1`；`max_agent_chain=0` 时无论 `auto_continue` 真假均 **`isChainZeroBlocked === true`** 且读回 **`1`**；`buildDiscussionRoundsPatch` 夹取 `1..11`（`1`→`{ rules_mode: 'custom', auto_continue: false }`、`10`→`10/9`、`15`→`11/10`） |
| **T2** | `#5` 最小策略补丁（无条件 `custom` + 绝不带刹车/非策略键） | 直接 `import` `groupRules.ts` | `buildDiscussionRoundsPatch(4)` 无条件返 `{ rules_mode: 'custom', auto_continue: true, maxAutoTurns: 4, poolBudget: 3 }`；`buildSwitchToPooledPatch({ pool_size: 0, max_speakers_per_round: 0 })` 无条件返 `{ rules_mode: 'custom', speak_policy: 'pooled', pool_size: 2, max_speakers_per_round: 5 }`；不依赖本地 `rules_mode` 缓存；两者均**绝不含** `safe_mode*`、`model_tier`、`summary_mode`、`round_seed` |
| **T3** | `#7` 预设芯片匹配、不污染高级区与 `reconcileDirtyKeysWithGuard` 防在途丢改/跨目标清脏 | 直接 `import` `groupRules.ts` | `applyRulePreset` 对 `quiet` / `casual` / `brainstorm` 后 `detectRulePreset` 精准回指原预设且返回精确 `changedKeys`；`cooldown_seconds=99, max_agent_chain=7, budget_max_tokens=12345, gate_mode='local'` 全部原样保留不被覆盖；改任一基础字段（如 `pool_size=4`）后 `detectRulePreset` 返 `'custom'`；**`reconcileDirtyKeysWithGuard` 行为断言**：① 同目标同代次（`chatA/gen=1`）提交 `{ pool_size: 3 }` 在途期间用户改了 `cooldown_seconds: 60` 并把 `pool_size` 再改为 `4`，回包后 `applied === true`、`nextDirtyKeys` 仍含 `cooldown_seconds` 和 `pool_size` 且 `confirmedPatch` 为空；仅当 `pool_size` 保持 `3` 未再动时才移除 `pool_size`（进 `confirmedPatch`）且仍保留 `cooldown_seconds`；② **跨群/跨 scope/跨代次守卫断言**：群 A（`targetKey='chatA', draftGen=1`）提交 `{ pool_size: 3 }`，回包时当前上下文已切为群 B（`targetKey='chatB', draftGen=2`）且群 B 也改了 `pool_size: 3`，断言返回 **`applied === false`**、`confirmedPatch` 为空且群 B 的 `dirtyKeys` 仍完整保留 `pool_size`（切 `scope='global'` 或同群重载 `draftGen=2` 同样返回 `applied === false`） |
| **T4** | `#6` `computeMaxSubRounds` 全边界公式 | 零副作用直接 `import` `apps/server/src/core/brakes.ts` | `HARD_MAX_SUBROUNDS === 12`；`mention`→1；`auto_continue=false`→1；`max_agent_chain=0`→1；`pooled + true + maxAutoTurns=5 + poolBudget=4 + max_agent_chain=2`→5（不被 `chain=2` 误钳）；老群 `6/3`→4；极端 `20/15`→12 |
| **T5** | `#6` `formatDiscussionProgress` 文案与禁词 | 直接 `import` `apps/server/src/core/context.ts` | `max<=1` 返空串；`1/3` 含「第 1 / 最多 3 轮（可能提前结束）」且不含「还剩几次发言」；`3/3` 含「第 3 / 最多 3 轮（本轮为最后一轮，请自然收口）」 |
| **T6** | `#6` `assemble` 真实拼接与 Prompt Cache 零破坏 | 调真实 `assemble()` 对比有无 `discussionProgress` | `discussionProgress={current:2, max:3}` 时：`messages[0].systemParts` 与 `segmentHashes` 与 `undefined` 时**逐字节相等**；`messages.length` 相等；末尾 `user` 消息以 `## 现在（` 开头且紧跟进度句；与 `forcedNotice` 共存时两者同级分两行且不丢触发文本；群名全 `messages` 仅出现 1 次 |
| **T7** | `#6` 多子轮端到端编排抓包（fake provider） | 起真实本地服务 + mock provider，测 3 轮群、全员 pass 强拉兜底、预算闸降级、DM、1 轮群、`retryMessage` | ① 3 轮群**精确收到恰好 3 个子轮请求**（1/3、2/3、3/3，无第 4 轮），第 1 轮含 `第 1 / 最多 3 轮（可能提前结束）`，第 3 轮含 `第 3 / 最多 3 轮（本轮为最后一轮，请自然收口）`；② 全员 pass + `min_speakers=1` 触发 `runForcedSpeaker` 时，请求尾段同时含进度句与 `forcedNotice`；③ 预算闸触发降级（`spendGate.downgrade`）后请求**不含**进度句；④ DM、`auto_continue=false` 群、`retryMessage` 请求均**不含** `本话题讨论进度` |
| **T8** | `#5` 行为级可控延迟并发（`(rulesEpoch, rulesRev)` 全序拒收同实例/跨重启乱序 + 仅合并规则域不覆盖并发改名）+ 真 SQLite `initRulesEpoch()` 与后端原子切独立 | ① 直接 `import` `createRhythmQueue` / `compareRulesVersion` / `applyIncomingChatRules` + deferred promise；② 真 SQLite `initRulesEpoch()` 两次启动测试 + 真 HTTP 并发测试 `PUT /api/chats/:id`、`POST /api/chats/:id/safe-mode`、`PUT /api/rules/global`、`patchChatRulesRaw` | ① 连点 `1→2→3→4` 首击直发 + in-flight 尾合并最终仅发 2 次且落库 `4`；② 群 A 在途 + 挂起尾包时切到群 B，群 A 尾包不被清空且继续落库成功；③ 请求失败仅回滚对应群乐观态并触发 `onError`；④ **同实例同字段/跨字段乱序旧回包拒收真断言**：快捷 PUT 提交 3 轮（`(epoch=5, rev=10)` 延迟回包），期间设置页更新为 5 轮（`(epoch=5, rev=11)`）写入 store，旧包到达经 `applyIncomingChatRules` 被拒收、store 仍为 5 轮；旧包 `(5, 10, safe_mode=false)` 晚于新刹车 `(5, 11, safe_mode=true)` 到达被拒收；无版本 mock 退化到仅合并 `sentPatch` 保留 `safe_mode` 与非规则字段；⑤ **跨重启旧实例 PUT 晚到真断言**：store 已有 `(epoch=6, rev=1, safe_mode=true)`，旧实例 PUT 回包 `(epoch=5, rev=10, safe_mode=false)` 晚到，断言被无条件拒收且 `safe_mode` 仍为 `true`；⑥ **跨重启旧实例 `bootstrap` 晚到真断言**：store 已有 `lastBootstrapEpoch=6`，旧实例 `bootstrap(rulesEpoch=5)` 晚到，断言整包被拒收且 `lastBootstrapEpoch` 与群状态不回退（同 `epoch` 慢 `reqSeq` 亦被拒收；新 `rulesEpoch=7` 自然推进基准）；⑦ **旧 PUT 不覆盖并发改群名真断言**：当前 store 该群 `(epoch=5, rev=10, title='新群名')`，旧 PUT 回包 `(epoch=5, rev=10, title='旧群名')` 甚至 `(epoch=5, rev=11, title='旧群名')` 到达，断言经 `applyIncomingChatRules` 后 **`title` 仍严格保持 `'新群名'`**，绝不被改回 `'旧群名'`；⑧ **真 SQLite `initRulesEpoch()` 严格递增与真 HTTP 断言**：同一隔离 SQLite 库连续两次启动调用 `initRulesEpoch()` 断言 **`epoch2 === epoch1 + 1`** 且内存 `rulesRev` 归零（隔离内存库切换互不污染）；真 HTTP 验证 `/api/bootstrap` 顶层返回 `rulesEpoch`，且 `PUT /api/chats/:id`、开/关刹车、`PUT /api/rules/global`、`inherit→custom`（不丢全局字段且 `rulesRev` 严格大于此前 `globalRulesRev`、不覆盖并发刹车）、`patchChatRulesRaw` 每次写入均使同 `rulesEpoch` 内 `rulesRev` 严格单调递增，普通 `PUT` 误带 `safe_mode: false` 不解除刹车 |
| **T9** | `#5/#7` 前端源码接线与防回归结构检查 | 源码静态检查 `ChatView.tsx` / `store.ts` / `RulesTab.tsx` / `settings/index.tsx` / `main.ts` | `ChatView.tsx` `.moreMenu` 含 `chat.kind === 'group'` 守卫、`stopPropagation()`、引用 `groupRules.ts`、`rhythmQueue` 与 `applyIncomingChatRules`、`>= 8` 禁 `+`、`isChainZeroBlocked` 点击前禁 `+`/`−`、无 `setError` 误用于 `已转为本群独立规则`；`store.ts` 维护 `lastBootstrapEpoch` 与同 `epoch` `bootstrapSeq` 拒收过期 `bootstrap` 整包并在合入 `chats` 时以 `compareRulesVersion` 守卫每群 `rules / rulesEpoch / rulesRev` 不倒退；`main.ts` 在 `migrate(db)` 后调用 `initRulesEpoch()`；`RulesTab.tsx` 仅 1 个顶层声明、接入 `CollapsibleSection`、按 `dirtyKeys` 增量提交并调用 `reconcileDirtyKeysWithGuard` + `draftGenRef` / `draftTargetRef` + `latestRulesRef`（保存成功不清全部 `dirtyKeys`）、保留 `agent_can_pass` 在 `mention` 态可编辑；`settings/index.tsx` 含 `useEffect` 响应 `initialTab` |

### 5.2 全量回归范围

1. 类型与构建：`npm run typecheck`（或 `tsc --noEmit`）+ `apps/web` `vite build` 零错零告警。
2. 专项守卫快跑：`accept-v1227-group-rhythm`、`accept-settings-split`、`accept-discussion`、`accept-brake-abort`、`accept-model-tier`、`accept-ui-layout`、`accept-v1141-hygiene`、`accept-mobile-layout`、`accept-ux-prompt`、`accept-v1131-fixes`、`accept-message-ux`、`accept-provenance`、`accept-rules-scope`。
3. 全量套件：`node scripts/accept-parallel.mjs` 172 套全绿，0 跳过、0 漂移。

---

## 6. 本版未验证范围

以下交互体验依赖真实浏览器渲染与人眼判断，自动化套件不覆盖，需六月开工验收后手测确认：

1. **桌面端与移动端（390px 窄屏）`.moreMenu` 视觉排布**：步进器行宽度、`自定义组合` / `max_agent_chain=0` 副行换行、`切为自动抽人` 按钮触摸热区与 `.rhythmNotice` / `.rhythmBanner` 轻提示展示是否舒适不拥挤。
2. **连续快速点击 `+` / `-` 的手感**：乐观数字跳变、网络慢回包时是否无闪烁回跳、切群瞬间是否无串群提示且后台不丢旧群尾包。
3. **`RulesTab.tsx` 场景预设与折叠高级区视觉节奏**：4 枚预设芯片在浅色/深色主题下的对比度、基础区与折叠高级区展开后的滚动高度与副标灰字等宽键名可读性。
4. **真实大模型对 `#6` 进度提示的收口响应质量**：在不同厂商模型（DeepSeek / Claude / Gemini / GPT / GLM / Kimi）上，最后一轮「请自然收口」是否能有效减少悬空追问且不显生硬说教。

---

## 7. 变更记录

- **v5（2026-12-31，by 知鱼）**：根据第 4 轮终审对账（小咪已答「能」，小白/小嘎一致提出最后 2 条阻塞项）完成 1 处代码核查与全稿连带同步：① **核实 `settings` KV 表读写与 DB 启动/测试重置顺序**（§1.1、§2.1.②）：`repo.ts:2002-2014` 已有 `getSetting` / `setSetting`（0 schema 变更）；`main.ts:133-135` 为 `getDb()` → `migrate(db)`，`initRulesEpoch()` 精确挂载于 `main.ts:135` 紧接 `migrate(db)` 之后；同时在 `repo.ts` 绑定 `epochBoundDb` 检测 `db/index.ts:800-858` `closeDb()` / `setDb(freshMemoryDb())` 切换，确保单测与隔离 DB 多次启动绝不互相污染；② **终极修复 B1（持久化单调 `rulesEpoch` + 内存单调 `rulesRev` 全序版本）**（§0、§1.1、§2.1.①/②/④、§2.5、T8/T9）：`repo.ts` 原子读写 `settings['runtime.rules_epoch']` 并导出 `initRulesEpoch()` / `getRulesEpoch()`，`dto.ts` 与前端 `Chat` 下发 `(rulesEpoch, rulesRev)`，`/api/bootstrap` 顶层下发 `rulesEpoch`（彻底取代 `instanceId` 字符串判等重置基准）；前端 `groupRules.ts` 新增 3 行 `compareRulesVersion(a, b)` 一统 4 种地狱时序，`store.ts` 维护 `lastBootstrapEpoch` 与同 `epoch` 单调 `bootstrapSeq` 拒收过期整包且自然推进新重启基准；T8 新增跨重启旧 PUT 晚到、跨重启旧 `bootstrap` 晚到及真 SQLite `initRulesEpoch()` 两次启动 `epoch2 === epoch1 + 1` 真断言；③ **终极修复 B2（`applyIncomingChatRules` 严格仅合并规则域字段，绝不整条替换 `chat`）**（§0、§1.1、§2.1.①/②/④、§2.5、T8/T9）：`compareRulesVersion(incoming, current) <= 0` 原样返回 `currentChat`，`> 0` 仅更新 `rules / rulesEpoch / rulesRev` 完整保留 `title` / `avatar` / `members` / `archived` 等非规则字段；`store.ts` 合入 `bootstrap` 每条 `chat` 时取最新非规则字段并对规则域单独以 `compareRulesVersion < 0` 守卫防倒退；T8 新增同版本/递增版本旧 PUT 不把并发改群名盖回旧名真断言。
- **v4（2026-12-31，by 知鱼）**：根据第 3 轮对账评审（小咪、小嘎已答「能」，小白最后 2 条精准并发阻塞项）完成 2 处代码核查与全稿连带同步：① **阻塞 B1（服务端单调 `rulesRev` + `instanceId` 根治同字段与跨字段乱序旧回包）**（§0、§1.1、§2.1.①/②/④、§2.4、§2.5、T8/T9）：核实全库 `rules_json` / 全局规则写入 100% 收口于 `repo.ts` 3 处底层出口（`updateChat`、`patchChatRulesRaw`、`writeGlobalRules`），统一维护纯内存单调 `rulesRevSeq` / `chatRulesRev` / `globalRulesRev` 并经 `dto.ts` `toChatDto` 下发 `rulesRev`；核实 `/api/bootstrap` 尚未下发 `deps.instanceId`，补发 `instanceId` 供 `store.ts` 识别服务重启重置基准；前端 `groupRules.ts` 以 `applyIncomingChatRules(currentChat, incomingChat, sentPatch?)` 取代 `mergeSentRulePatchIntoChat`，快捷 PUT 回包与运行期 WS `chats_changed`/`refreshStore` 统一拒收 `incomingChat.rulesRev < currentChat.rulesRev`，T8 补齐同字段乱序（3 轮 `rev=10` 晚于 5 轮 `rev=11` 到达不被回滚）、跨字段刹车乱序、服务重启与真 HTTP `rulesRev` 严格递增断言；② **阻塞 B2（`RulesTab` 绑定 `(targetKey, draftGen)` 绝不跨目标清脏）**（§0、§1.2、§2.2.①-②、§2.5、§3 Q5、T3/T9）：`reconcileDirtyKeys` 升级为 `reconcileDirtyKeysWithGuard(ctx, submittedCtx, dirtyKeys, submittedSnapshot, currentRules)`，`RulesTab.tsx` 维护 `draftGenRef` 与 `draftTargetRef` 并在切 scope / 切群 / 重载目标时递增代次，回包不匹配则直接忽略对账，T3 新增群 A→群 B 跨目标清脏守卫真断言。
- **v3（2026-12-31，by 知鱼）**：根据第 2 轮对账评审（小白 / 小咪 / 小嘎）精准落地 4 项阻塞项修复并完成全稿连带同步：① **防旧回包覆盖 store UI**（§2.1.①/④、T8/T9）：新增纯函数 `mergeSentRulePatchIntoChat(currentChat, sentPatch)`，快捷 PUT 成功后绝不用整条 `chat` 覆盖 store，仅合并本次提交的 `sentPatch` 策略键，完整保留实时 `safe_mode*`/`model_tier`/`summary_mode`（WS 广播最终对齐 DB），T8 补「回包乱序防 UI 覆盖」真断言；② **防 `RulesTab` 保存在途丢改**（§2.2.①-②、T3/T9）：新增 `reconcileDirtyKeys(dirtyKeys, submittedSnapshot, currentRules)` 并配合 `latestRulesRef`，保存成功绝不清全部 `dirtyKeys`，仅移除与提交快照一致的已确认键并仅同步更新这些键到 `baseRules`，在途新改字段 100% 保留，T3 补 `reconcileDirtyKeys` 行为断言；③ **快捷操作无条件带 `rules_mode: 'custom'`**（§2.1.①/③/④、T2/T8）：`buildDiscussionRoundsPatch` 与 `buildSwitchToPooledPatch` 不再依赖可能陈旧的客户端 `rules_mode` 缓存，本地 `wasInherit` 仅用于轻提示判定，杜绝跨标签改回 `inherit` 后 200 却未生效；④ **消除 `mention` 虚高、`9..11` 点 `+` 反降与 `chain=0` 点击前防误触**（§1.1、§2.1.①/③、§2.2.②、T1）：核实 `brakes.ts:31` `poolBudget` 上限 `10`（最大合法可配值 `11`），`readDiscussionRounds` 对 `mention`/`!auto_continue`/`chain<=0` 返 `1` 且不再强夹 `8`（`20/10` 如实返 `11`）；`buildDiscussionRoundsPatch` 夹取 `1..11`；步进器 `>=8` 直接禁用 `+`、`−` 传 `displayRounds - 1` 严格递减；`isChainZeroBlocked` 不再要求 `auto_continue === true`，在点击前即禁用 `+`/`−` 并显式提示。
- **v2（2026-12-31，by 知鱼）**：根据首轮多 Agent 评审（小白 / 小咪 / 小嘎）完成 5 处代码核实与全稿连带同步：① 放弃「前端发全量 28 键快照」，改为前端最小策略补丁 + 后端 `repo.ts:778` `updateChat` 同步原子 `inherit→custom` 快照基底 + `chats.ts:247-255` 非激活刹车分支剥离 `safe_mode*`（保留 D9 守卫）；② 统一 `readDiscussionRounds` 为生效上限口径（老群 `6/3` 显示 `4`、`max_agent_chain<=0` 显示 `1` 并显式提示不静默改高级项），核实与 `accept-discussion.mjs` 零冲突；③ 队列抽至 `groupRules.ts` `createRhythmQueue` 按 `chatId` 分桶，切群不清空旧群 `pending`；④ `HARD_MAX_SUBROUNDS` / `computeMaxSubRounds` 归属零副作用纯模块 `brakes.ts`，并核实 `orchestrator.ts:639-644, 768` 对齐 `ctx.rules === effectiveRules`；⑤ `RulesTab.tsx` 改为按 `dirtyKeys` 增量提交（核实 `writeGlobalRules` 同为浅合并）；⑥ 升级 D4 为菜单内 + 顶栏中性状态条双载体、`Settings` 补 `useEffect([initialTab])`、验收扩充至 T1~T9（新增行为级并发单测 T8、T7 补精确 3 轮 + `runForcedSpeaker` + 预算闸降级）并修正全量命令为 `node scripts/accept-parallel.mjs`。
- **v1（2026-12-31，by 知鱼）**：初稿完成。核实 `orchestrator.ts`（`agent_can_pass` 在 `mention` 态生效、`max_agent_chain === 0` 必停而 `>= 1` 不钳位上限）、`ErrorBar.tsx`（纯红底报错条无 info 态，选定菜单内局部 `.rhythmNotice`）、`context.ts:1244-1265`（`tail` 与 `forcedNotice` 同级拼接零破缓存）及全部既有测试守卫基线，提交多方评审与六月拍板。
