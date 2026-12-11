# 变更记录 · v1.9.2（2026-12-11）

> 基线：v1.9.1 / schema v14 / 134 套 4446 项全绿
> 结果：**136 套 / 4525 项全绿**、对账 0；schema **v14 不变**（无迁移、无新依赖）
> 方案：[`plans/20261211/PLAN-20261211-remaining-roadmap.md`](../plans/20261211/PLAN-20261211-remaining-roadmap.md)（§2 是这轮的施工单，§8 是落地回填）
> 评审：**无**（六月 2026-12-11 10:29 看完 §5 拍板表直接回「按建议开工吧」，未拉群评审）
> 六月原话：「你把剩下要做的内容都先写方案，包括排期。」→「按建议开工吧」

这一版只有一个主题：**把两个最容易撞车的大文件拆开，顺手补三件卫生**。所有功能行为不变。

## 1. 拆 `api/routes.ts`（3524 → 43 行编排 + 11 域 + 1 共享）

**病灶**：144 条路由、7 个文件级私有函数全挤在一个 `registerRoutes`（`routes.ts:180` 到文件尾）。任何一处改动都落在同一个文件上；15 套验收按路径读源码，7 套直接读这个路径。

**做法**：建 `apps/server/src/api/routes/`：

| 文件 | 行数 | 里面是什么 |
|---|---|---|
| `routes.ts`（原文件） | 43 | 只做编排：`registerExtRoutes` → 11 个域 register |
| `routes/shared.ts` | 235 | `ServerDeps` + 7 个文件级函数 + 7 个原来在函数体内的辅助（限流、错误码、原始 body、`toChatDto`、静态产物表） |
| `routes/system.ts` | 514 | 健康 / 引导 / 锁与口令 / 偏好 / 规则 / 上限 / 统计 / 备份 / `__mock__`（23 条） |
| `routes/chats.ts` | 934 | 群与会话、消息、排序、搜索（37 条） |
| `routes/agents.ts` | 652 | agent 档案、模型档、头像预设、用户资料（20 条） |
| `routes/files.ts` | 591 | 浏览 / 读取 / 上传 / 写入 / 发布 / 回收站 / 额外只读区（22 条） |
| `routes/providers.ts` | 235 | provider 增删、模型清单、ollama（8 条） |
| `routes/stickers.ts` | 255 | 表情（10 条） |
| `routes/cost.ts` | 197 | 账本、价目（8 条） |
| `routes/vision.ts` | 173 | 识图（5 条） |
| `routes/lan.ts` | 77 | 局域网（4 条） |
| `routes/misc.ts` | 106 | 反思开关 / 摘要开关 / 记忆浏览 / 审计尾（6 条） |
| `routes/static.ts` | 70 | `dist/web` 静态兜底（1 条） |

**边界（不变的东西）**：路由 path / method / 状态码 / 响应字段 / handler 逻辑一字未改；域内顺序逐条保持；`/*` 静态兜底仍最后注册；`api/ext.ts` 不动；`main.ts` 的 import 不用改（`routes.ts` 仍是入口，`ServerDeps` 由它 re-export）。

**★ 一处行为差异**：原文里各域是**交错**的（144 条形成 29 段），拆后按「各域首次出现」整块注册。域内顺序没变，跨域先后变了。Fastify 的 find-my-way 静态节点优先于参数节点，这条不影响匹配；由 `accept-route-split` 用 144 条快照（method + path）逐条比对 + 域内顺序 + 「静态兜底最后」三条守着，另加 12 条高频口冒烟由全量套件覆盖。

## 2. 拆 `Settings.tsx`（5029 → 8 行入口壳 + 16 个文件）

**病灶**：47 个顶层声明、11 个页签同文件；`AgentsTab` 单 854 行、`CostTab` 单 769 行。8 套验收按路径读它。

**做法**：建 `apps/web/src/components/settings/`：

- `index.tsx`（198）外壳：页签路由表、尺寸记忆、渲染分发
- `shared.tsx`（209）共享：`Tab`/`ProviderDraft`/`AgentDraft`、`PRESETS`/`BASE_URL_PRESETS`/`PROVIDER_KINDS`、`readSettingsSize`/`refreshStore`/`utf8Bytes`/`isEmptyProvider`/`toAgentDraft`/`money`/`tokens`/`fmtBytes`
- 11 个页签：`ProfileTab`(185) / `ProvidersTab`(236) / `AgentsTab`(874) / `ChatsTab`(195) / `ChatEditPanel`(216) / `UiTab`(130) / `RulesTab`(514) / `CostTab`(853) / `VisionTab`(308) / `SearchTab`(178) / `DataTab`(479) / `SecurityTab`(404)
- 两个被多页复用的部件：`UtilityModelCard`(99) / `LimitsCards`(225：`GlobalLimitsCard` + `ToolBudgetCard`)

**边界**：UI 行为 / 文案 / 布局 / 类名全不变；`Settings.module.css` **留在原位**（6 套断言按那个路径读 CSS）；对外入口 `Settings.tsx` 保留成 8 行壳（`export { Settings }` / `export { ChatEditPanel }`），`App.tsx` 与 `ChatView.tsx` 的 import 一行都没改。

**没做完的**：`AgentsTab`（874 行）仍是一整块。它内部是单个 854 行函数，再拆要动 JSX 结构 —— 本轮定的是「只搬不改」，留到 R1.5 或 R2。

## 3. 残渣连续计数（`accept-tool-residue` 23 → 34）

- `core/residue.ts` 新增纯函数 `streakAfter(prev, hit)` 与常量 `RESIDUE_ALERT_STREAK = 3`。
- `turn.ts` 按 `chatId:agentId` 记进程内 Map：命中 +1、正常回复归零；`body.tool_residue` 多带 `streak` 与 `alert`（只在跨过 3 那一次给 `alert`），跨阈值时打一行 `[residue]` 告警。
- 断言：S1~S4 递增与阈值、S5 前两次不带 alert、S6 正常回复不写该字段、S7 重置回 1、S8 重置后不带 alert、S9~S10 纯函数（含负数不放大）、S11 阈值常量。

## 4. 卫生两件（`wait` 实测 + 发布区锁登记）

- `scripts/probe-wait-cap.mjs`：实测 `timeoutSec=1 → 1218ms`、`timeoutSec=3 → 3250ms` 两档都在 deadline 回 `timeout`（说明它不是「等到某一轮结束才回」），另确认 `ext.ts` 里 240 上限的夹取。**240 跑满要真等 4 分钟，没进快探针**；DSH / zcode 工具层两格仍需人工调一次 `podchat_wait`。
- 发布区跨进程锁 + 配额按目录：**只登记**（`KNOWN-ISSUES` 二·十九 #1），单机单实例是既定前提，不改锁模型。

## 5. 验收

- 全量 **136 套 / 4525 项全绿**，对账 0；双端 `tsc --noEmit` 0。
- 新增 2 套：`accept-route-split`（44 项）/ `accept-settings-split`（24 项）；`accept-tool-residue` 23 → **34**。
- 15 套按路径读源码的断言改读目录树（`scripts/lib/source.mjs`）：7 套读路由、8 套读设置页。
- 变异自查（都手验过会红）：
  - 删一条路由 → `accept-route-split` ②-2 红；
  - 同域两条调换 → ③ 红；
  - 删一条页签渲染分支 → `accept-settings-split` ⑤-3 红；
  - 少一个页签文件 → ③ 红；
  - 残渣不写 `streak` → S1~S7 红。
- dist 冒烟：`version 1.9.2 / design v1.9.2 / schema 14`，vault 已用 `podchat-smoke` 解锁。
- **手测：没做。** 这一轮没有开浏览器点设置页（本会话未获准开浏览器）；界面的「拆了但没变」靠源码级断言覆盖：`accept-settings-split`（47 声明基线 / 11 页签与渲染分支 / 跨文件引用）、`accept-ui-tab`（22/22）、`accept-ui-fixes`（44/44）、`accept-ui-layout`（69/69）、`accept-mobile-layout`（35/35）、`accept-password-field`（29/29）。**渲染层面的真手测留到下次开浏览器时补。**

## 6. 行为变化与升级提示

**没有功能行为变化。** 唯一的可观察差异：

1. 跨域路由注册顺序变了（见 §1「一处行为差异」）。用户侧无感；调 API 的人不受影响。
2. `body.tool_residue` 多了 `streak` / `alert` 两个字段（老数据没有这两个字段，前端按缺省处理即可）。
3. 源码路径变了：`apps/server/src/api/routes.ts` → `apps/server/src/api/routes/*.ts`；`apps/web/src/components/Settings.tsx` → `apps/web/src/components/settings/*.tsx`（`Settings.tsx` 保留为入口壳）。
4. 按路径读源码的脚本要改用 `scripts/lib/source.mjs` 的 `serverRoutes()` / `settingsTabs()`，否则会读到壳或 43 行编排。

**schema 不变（v14）**，老库直接开；无新依赖。

## 7. 没验过的东西

1. **DSH / zcode 两边的工具层长连接上限**没测（本机只能测服务端那一层）。插件默认值这版没动。
2. **跨域注册顺序**的正确性靠「静态优先」原理 + 144 条快照 + 全量套件，没有为「顺序本身」写运行时断言（Fastify 内部路由表不好从外部读）。若以后有人加两条同形路由（如 `/api/x/order` 与 `/api/x/:id`），要在新套件里补一条「静态赢」的运行时断言。
3. **`AgentsTab` 内部结构**没动，仍是 874 行。
4. **便携包**没重打（本轮无功能变化；按六月口径发版打包才打）。验收用的 `tmp/portable` 组装目录已删掉重打一次（只跑 33 项断言，不是发布件）。
5. **界面渲染没手测**（见 §5 末条）。源码级断言能证明「页签都在、分支都在、引用都对」，证明不了「点开之后长得一样」。
