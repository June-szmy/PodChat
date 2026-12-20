# CHANGELOG · v1.14.1

> 发布日期：2026-12-20 · schema **v14**（不变）· by 知鱼
> 设计定稿：[`docs/design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md`](../design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md)（§A v3.1，六月 2026-12-20 A7 拍板）
> 评审存档：[`docs/reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)（小克 / 小白 / 小嘎，3 轮 3/3「能」、阻塞项 0）

---

## 一句话

**完成 v1.14.1 卫生与结构插空批：拆解 `AgentsTab.tsx`（瘦身至 482 行并抽离两个子组件与纯函数层）、设置页补齐冲突表情组告警与筛选改名、群聊顶栏补充「跟随全局」可点击轻徽章、摘要/反思与上下文统一复用 `formatAgentDisplayName` 标注外部 Agent，并核销 `RISK-ASSERTIONS` 与过时文档快照。**

---

## 一、核心改动

### 1. B1：拆解 `AgentsTab.tsx` 与守卫同步
- `apps/web/src/components/settings/AgentsTab.tsx`：由 896 行瘦身为 **482 行**，并清理末尾遗留废弃注释；保留状态编排、保存/删除逻辑、顶部全局卡与左侧列表布局。
- 拆出独立子组件与零 DOM 依赖纯函数：
  - `apps/web/src/components/settings/agents/AgentProfileForm.tsx`（213 行）：头像上传/移除、昵称/`@handle`/人设与共用参数。
  - `apps/web/src/components/settings/agents/AgentModelTierCards.tsx`（416 行）：主档（高档）与省电档双栏模型配置卡。
  - `apps/web/src/components/settings/agents/agent-form-helpers.ts`：导出 `buildAgentSavePayload` 与 `applyUtilityTierSelection`，供单测直接校验空值边界与省电档切换清空行为。
- 守卫与定向验收同步：更新 `scripts/accept-settings-split.mjs`（覆盖 `settings/agents/*.tsx` 文件头与统一 `<= 900` 行红线，`settings-decls.json` 47 项声明零漂）及 `scripts/accept-v113-ui-and-small.mjs` 指向 `AgentModelTierCards.tsx`。

### 2. B5：设置页冲突表情组主动展示
- `apps/web/src/components/StickerTab.tsx`：读取 `GET /api/stickers` 返回的 `conflict` 字段；存在重名冲突时顶部显示告警条与「仅看冲突 / 查看全部」筛选切换（仅看冲突时跨组汇总并禁用拖拽防止误排，冲突清零自动退回）。
- 冲突卡片增加红色「重名冲突」徽章与「去改名」按钮，点击一键聚焦标签编辑框。

### 3. E1：群聊顶栏「跟随全局」轻徽章
- `apps/web/src/components/ChatView.tsx`：群聊标题区成员数旁，对 `kind === 'group' && rules_mode === 'inherit'` 展示可点击轻徽章「跟随全局」，点击直接打开该群规则设置。

### 4. E2：外部 Agent 名称统一格式化
- `apps/server/src/core/dto.ts`：抽出共用函数 `formatAgentDisplayName(agent)`（外部 agent 返回 `【<name>·外部】`，其余返回 `<name>`）。
- `apps/server/src/core/context.ts`、`apps/server/src/core/summarize.ts`、`apps/server/src/core/reflect.ts` 三处统一调用该函数，消除摘要与反思中外部/内部同名成员无法区分的问题。

### 5. B3 / B4：风险表合并与文档核销
- 将 `docs/reference/RISK-ASSERTIONS-v0.21.12.md` 的 `#52~#59` 合并至主表 `docs/reference/RISK-ASSERTIONS.md`（总计 59 条）。
- 清理 `todo/TODO.md` 过时代理项与旧 `AgentsTab` 拆分项，修正 `docs/HANDOFF.md` 与 `docs/KNOWN-ISSUES.md` 中的过时快照与已收口边界。

---

## 二、验收与同步

- 新增专项验收套件 [`scripts/accept-v1141-hygiene.mjs`](../../scripts/accept-v1141-hygiene.mjs) **12 项**（登记进 `scripts/lib/suites.mjs`），覆盖 `AgentsTab` 拆分与行数、守卫同步、`buildAgentSavePayload` / `applyUtilityTierSelection` 行为单测、B5 冲突表情组 UI、E1 顶栏徽章、E2 `formatAgentDisplayName` 与 `summarize`/`reflect` 真实输出验证、`RISK-ASSERTIONS` `#52~#59` 合并及文档核销检查。
- 关联专项实测：`accept-v1141-hygiene` 12/12、`accept-settings-split` 24/24、`accept-v113-ui-and-small` 18/18、`accept-config-doc` 10/10、`check-promises` 新增 0 违规。
- 验收总数：**152 套 / 4838 项**（较 v1.14.0 `151 套 / 4826 项` 新增 1 套 12 项）。
- 手测与发版状态：**待实机 UI 手测**；`wait` 工具层 DSH / zcode 两格实测经六月确认默认不阻塞本版，延后至动 DSH 插件前实测；打包发版 / GitHub Release / `remote` 分支同步均待六月单独确认。

---

## 三、升级提示

- 无数据库 schema 变更（维持 schema v14），可直接覆盖更新。
- 若之前在设置页存在重名冲突表情，升级后打开「设置 → 表情」顶部会直接展示冲突告警条与筛选按钮，可一键跳转改名解冻。
