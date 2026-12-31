# CHANGELOG · v1.22.7

> 发布日期：2026-12-31 · schema **v16**（0 schema 变更，维持 `v16`，0 新增 npm 依赖）· by 知鱼
> 定位：群聊节奏包（`#5` `…` 菜单快捷改自主讨论轮数与并发防乱序底座 + D5 工具卡显示方式快捷切换 + `#7` 群规则设置简化降噪与 D2 顶栏直达 + `#6` 群聊「第 X / 最多 Y 轮」提示词尾段注入）

---

## 一句话

**零 DB schema 变更（维持 `v16`）、零新增 npm 依赖；落地群聊节奏包 4 块改动——① `#5` 群聊 `…` 菜单新增「自主讨论轮数」步进器（新建纯模块 `apps/web/src/lib/groupRules.ts`，覆盖 `pooled` 1..8 步进、`>=8` 禁 `+`、`11→10` 严格递减、`chain=0` 点击前禁 `+`/`−` 并说明、`mention` 置灰 + 显式「切为自动抽人」、D4 双载体 `.rhythmNotice` + 3.5s `.rhythmBanner` 中性轻提示），后端 `repo.ts`/`main.ts`/`chats.ts`/`dto.ts`/`system.ts` 落地持久化 `settings['runtime.rules_epoch']` + 内存单调 `rulesRev` 全序版本与 `inherit→custom` 实时原子基底，前端 `store.ts` 接入全序版本守卫防同字段/跨字段/跨重启乱序及旧包盖群名；② D5 在群聊与私聊 `…` 菜单均新增「工具卡（全站）：全部 / 仅失败」分段切换，直接复用 `prefs.toolCards`（`savePrefs`）与「设置 → 界面」实时双向同步；③ `#7` `RulesTab.tsx` 保持唯一顶层声明（零触碰 `scripts/fixtures/settings-decls.json` 56 声明基线），落地 4 枚场景预设芯片、基础区 4 个人话控件、`CollapsibleSection` 默认收起的高级 3 组、`inherit` 态只读生效规则镜像卡片及按 `(targetKey, draftGen)` 守卫的脏字段增量保存，`settings/index.tsx` + `App.tsx` + `ChatView.tsx` 联动实现 D2 顶栏「跟随全局」徽章直达当前群规则视图；④ `#6` `brakes.ts` 导出零副作用 `HARD_MAX_SUBROUNDS = 12` 与 `computeMaxSubRounds`，`orchestrator.ts → turn/types.ts → turn.ts → context.ts` 透传 `discussionProgress` 并仅在 `chat.kind === 'group' && max > 1` 时拼入末尾 `role: 'user'` 的 `tail`（常规轮写「可能提前结束」、尾轮写「本轮为最后一轮，请自然收口」、禁写「还剩几次发言」），100% 零破坏四家 Prompt Cache（`systemParts` 与 `segmentHashes` 逐字节不变）。全量套件总数 **172 套 / 5,388 项**（净增 **+1 套 / +18 项**：新增 `scripts/accept-v1227-group-rhythm.mjs` 18 项真断言并已登记 `scripts/lib/suites.mjs`），`npm run typecheck` / `npm run build` 全绿。**

---

## 评审与拍板记录

- **前置排期定案（2026-12-31 14:12 六月拍板，纪要 `docs/reviews/REVIEW-20261231-ux-polish-and-settings.md`）**：
  - 锁定 `v1.22.7` 为群聊节奏包（`#5` + `#7` + `#6`），后续依次推进 `v1.22.8`（设置页 9 页重分类）与 `v1.22.9`（`#3b` 动态 GIF 抽帧理解）。
- **方案定稿与多 Agent 评审（群 `01MB5H21Q1D2H4C83GZ4XAZ47M`，小嘎 / 小白 / 小咪 / 知鱼 5 轮评审 3/3 全员「能」，施工单 `docs/plans/PLAN-20261231-group-rhythm-v1227.md` v5，纪要 `docs/reviews/REVIEW-20261231-v1227-group-rhythm.md`）**：
  - 六月拍板按默认 `D1~D5=A` 开工，本轮追加 D5 在 `…` 菜单提供全站同步的「工具卡显示方式」快捷切换（选 A）。

---

## 一、逐项做法与边界

### 1. `#5` 群聊 `…` 菜单快捷改自主讨论轮数 + 并发防乱序底座

- **前端纯模块（新建 `apps/web/src/lib/groupRules.ts`）**：
  - 导出 `readDiscussionRounds`（生效上限 `1..12`）、`isChainZeroBlocked`、`isCustomDiscussionCombo`、`buildDiscussionRoundsPatch`（`1..11` 无条件带 `rules_mode: 'custom'`）、`buildSwitchToPooledPatch`、`compareRulesVersion`、`applyIncomingChatRules`（仅合规则域）、`createBootstrapGuard` / `mergeBootstrapChats` 与 `createRhythmQueue`（按 `chatId` 分桶单飞串行队列）。
- **菜单交互与双载体轻提示（`apps/web/src/components/ChatView.tsx`、`ChatView.module.css`）**：
  - 在群聊 `.moreMenu` 增加「自主讨论轮数」步进器：`pooled` 态支持 1..8 步进、`>=8` 禁用 `+`、`11→10` 严格递减、`chain=0` 点击前禁用 `+`/`−` 并给出原因说明、`mention` 态置灰步进器并提供显式「切为自动抽人」按钮；
  - 步进点击 `stopPropagation` 不关闭菜单；采用 D4 双载体 `.rhythmNotice` 与顶栏下方 3.5s `.rhythmBanner` 中性轻提示，绝不误用 `ErrorBar`。
- **后端全序版本与原子基底（`repo.ts`、`main.ts`、`chats.ts`、`dto.ts`、`system.ts`）**：
  - 落地持久化 `settings['runtime.rules_epoch']`（0 schema 变更）+ 内存单调 `rulesRev` 全序版本，3 处规则写出口统一递增；
  - `updateChat` 对 `inherit→custom` 以实时 `chatRules(cur)` 原子作基底；`chats.ts` 非激活刹车分支剥离客户端误带 `safe_mode*`（保留 D9 激活刹车分支）；`/api/bootstrap` 顶层下发 `rulesEpoch`；
  - 前端 `store.ts` 接入全序版本守卫，防止同字段、跨字段、跨重启乱序及旧包覆盖群名。

### 2. D5 `…` 菜单「工具卡显示方式」快捷切换（全站同步）

- `ChatView.tsx` `.moreMenu` 在群聊与私聊中均提供「工具卡（全站）：全部 / 仅失败」分段切换按钮；
- 直接复用全站偏好 `prefs.toolCards`（`savePrefs`），与「设置 → 界面」实时双向同步，便于在工作与闲聊场景间一键切换。

### 3. `#7` 群规则设置简化降噪 + D2 顶栏直达群规则页

- **规则设置降噪（`RulesTab.tsx`、`Settings.module.css`）**：
  - `RulesTab.tsx` 保持唯一顶层声明，零触碰 `scripts/fixtures/settings-decls.json` 56 声明基线；
  - 顶部新增 4 枚场景预设芯片（安静点名 / 自然闲聊 / 群策讨论 / 自定义），仅修改基础字段，绝不污染高级微调；
  - 基础区收拢为 4 个人话控件：保留非全局态刹车总开关，`mention` 态按 D3 隐藏「每次抽几人」且保留「允许没话时跳过」可编辑；
  - 高级区 3 组通过 `CollapsibleSection` 默认收起，主标采用中文人话并附灰字等宽原键名，与基础区双向同步；
  - `inherit` 态展示只读生效规则镜像卡片；保存路径引入 `reconcileDirtyKeysWithGuard` 按 `(targetKey, draftGen)` 守卫的脏字段增量保存。
- **D2 顶栏直达群规则页（`settings/index.tsx`、`App.tsx`、`ChatView.tsx`）**：
  - `settings/index.tsx` 增加 `initialTab?: Tab` 与 `useEffect` 同步；`App.tsx` 与 `ChatView.tsx` 联动，点击群顶栏「跟随全局」徽章直达「设置 → 群规则」当前群视图。

### 4. `#6` 群聊「第 X / 最多 Y 轮」提示词尾段注入

- `brakes.ts` 导出零副作用 `HARD_MAX_SUBROUNDS = 12` 与 `computeMaxSubRounds`（`max_agent_chain <= 0` 归 1，`>= 1` 不误钳上限）；
- `orchestrator.ts → turn/types.ts → turn.ts → context.ts` 透传 `discussionProgress`，覆盖 `runSubRound` 与 `runForcedSpeaker`；`retryMessage`、`continueMessage`、DM、单轮及预算降级均不注入；
- `context.ts` 导出 `formatDiscussionProgress`，仅在 `chat.kind === 'group' && max > 1` 时拼入末尾 `role: 'user'` 的 `tail`（位于 `## 现在（...）` 下方，与 `forcedNotice` 同级）；常规轮写「可能提前结束」，尾轮写「本轮为最后一轮，请自然收口」，禁写「还剩几次发言」；`systemParts` 与 `segmentHashes` 逐字节不变，100% 零破坏四家 Prompt Cache。

---

## 二、验收与实测

- **验收基线**：全量套件总数 **172 套 / 5,388 项**（较 `v1.22.6` 的 `171 套 / 5,370 项` 净增 **+1 套 / +18 项**）：
  - 新增 `scripts/accept-v1227-group-rhythm.mjs`（**18 项**真断言，覆盖 `#5` / D5 / `#7` / D2 / `#6`，已登记 `scripts/lib/suites.mjs`）；
  - `npm run typecheck` / `npm run build` 全绿，本机 `127.0.0.1:2333` 已重打 `dist` 重启至 `v1.22.7 / schema v16`。
- **未手测项（如实登记）**：
  - 桌面端与 390px 窄屏移动端 `.moreMenu` 步进器 / 工具卡切换 / 双载体轻提示排布与连点手感；
  - `RulesTab` 预设芯片与折叠高级区在浅/深色主题下的视觉观感；
  - 真大模型多轮群聊对「本轮为最后一轮，请自然收口」的遵守度。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 新增 npm 依赖，三处版本号 `apps/server/src/version.ts`、`package.json`、`package-lock.json` 已同步至 `1.22.7`，替换 `dist` 重启即可生效。
- **发布状态**：便携包 `backups\release\v1.22.7\podchat-portable-v1.22.7-win-x64.zip`（**80,340,672 B / 76.6 MB / 3344 文件**，sha256 `c65bd026cba1ca397777711f9933018446ecce6e8862282ee1f359e14ba0e2ed`）已完成签名与哈希校验、便携包验收 33/33，并发布至 GitHub Release `v1.22.7`（仅挂 zip）。
