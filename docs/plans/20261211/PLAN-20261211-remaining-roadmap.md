# PLAN：剩余工作总方案与排期

> 基线：**v1.9.1 / schema v14 / 134 套 4446 项全绿、对账 0**（2026-12-11 01:50 复核；服务 2333 在跑、vault 已解锁）
> 状态：**v3 定稿（2026-12-12）** —— R1 已落地（v1.9.2）；2 轮群评审（猫猫 / 小嘎：首轮找问题 + 对账轮）**2/2 都答「能」、阻塞项 0**；待六月拍板见 §5
> 评审记录 → [`REVIEW-20261212-roadmap.md`](../../reviews/20261212/REVIEW-20261212-roadmap.md)；下一步交接 → [`HANDOFF-20261212-方案定稿.md`](../../handoff/HANDOFF-20261212-方案定稿.md)
> 六月原话：「你把剩下要做的内容都先写方案，包括排期。」
by 知理 · 生成于 2026-12-11 02:15

## 0. 这份怎么用

- **§1 全量盘点**：41 条，按「能不能现在开工」分 A / B / C / D 四类，每条给现状位置、类型、排到哪轮。
- **§2 v1.9.2 详细方案**：A 类五件，可直接开工，每条「病灶 → 改法 → 边界 → 能红的断言」。
- **§3 设计线七件**：B 类，每件先出 DESIGN + 评审，这里只给现状、要定的决定、断言方向、风险。
- **§4 排期**：R1~R8，给顺序、出口、可砍线，不给工时。
- **§5 待拍板**：每条给我的默认值。
- **§6 这版没验过的**。

一句话结论：结构卫生一轮（R1）先做，让后面每件都便宜；然后是用户能感知的协议修复（R2 残渣解析）、出站网络（R3 代理）、外部通道二期（R4）、跨仓的插件 2.0（R5）；C 类小件按「插空池」在轮次之间拎着做。

## 1. 全量盘点

### 1.1 A 类：结构卫生（v1.9.2，现在就能开工）

| # | 事 | 现状 | 排期 |
|---|---|---|---|
| A1 | 拆 `apps/server/src/api/routes.ts` | **3524 行**，`ServerDeps`（:100）、`registerRoutes`（:180）一个函数到文件尾，**144 个路由**挤在 :184–:3405 | R1·批 1 |
| A2 | 拆 `apps/web/src/components/Settings.tsx` | **5029 行**，`Settings`（:94）+ **11 个页签**（:266–:4868）同文件；`AgentsTab` 单 854 行、`CostTab` 单 769 行 | R1·批 2 |
| A3 | 残渣连续 N 次记告警 | 现在只单条留痕（`turn.ts:1613-1614` 写 `body.tool_residue`），没有计数器与阈值；小嘎提的半收项 | R1·批 3 |
| A4 | `wait` 长连接上限实测 | 服务端允许 240 秒、插件默认只发 60；DSH / zcode 工具层的超时**没实测过**（`KNOWN-ISSUES` 二·十六 #4） | R1·批 3 |
| A5 | 发布区跨进程锁 + 配额按目录 → 登记 | `withPathLock`（`files.ts:245`）是进程内 Map；不同文件并发仍可同时过配额检查。单机单实例是既定前提 | R1·批 3 |

### 1.2 B 类：设计线（先 DESIGN + 评审，R2~R5）

| # | 事 | 现状 | 排期 |
|---|---|---|---|
| B1 | 残渣解析回 `tool_calls` 并执行 | `residue.ts:16` 明写「这层只挡别看，不解析回 tool_calls」；切点接线在 `turn.ts:1438-1439`、流那层 `turn.ts:735-740` | R2 |
| B2 | 代理设置（全局 / 按 provider） | **4 文件 7 处真实出站**（vision×1 / websearch×2 / openai×2 / ollama×2；`core/turn.ts` 里是 `web_fetch` 字符串，不是出站），另有 3 个间接调用方（routes/providers、models、stickersuggest）| R3 |
| B3 | PodChat 里喊一下就在 DSH 起会话（插件 2.0） | `dsh-podchat-ext` 1.2.0 单文件 `index.js`（56 KB）、11 个工具，被调用才动；无唤醒通道 | R5 |
| B4 | 外部 agent 发图 / 发文件 | `POST /api/ext/chats/:id/messages` 只收 `text` + `replyTo`，`ext.ts:185` 只带 attachments 的元数据（name/mime/size），无 blob；上传口是内部口 | R4 |
| B5 | 外部通道「在线」心跳 | `/api/ext/chats` 已有 `lastRead` / `unread` / `windowStart`，缺「有没有人在听」 | R4（与 B4 同批） |
| B6 | 私聊（`kind:'dm'`）独立一刀 | `findDmWithAgent`（`repo.ts:982`）；口径已在评审定死（TODO §三 有全文） | R6 |
| B7 | 外部把群切成「独立规则」 | 现在 `inherit` 群拒写；要开得把 `rules_mode` 加进 `EXT_RULE_KEYS`，等于外部能改群行为模式 | 等真需求 |

### 1.3 C 类：小功能 / 工程质量（插空池，按轮次拎着做）

| # | 事 | 现状 | 落点 |
|---|---|---|---|
| C1 | L3 上限可调 | `CORE_BLOCKS`（`memory.ts:37-41`）800 / 2500 / 1500，`coreLimit()` 已单一真源；要变成设置项 | 插空 |
| C2 | `memory_search` 切词策略 | 2~4 字滑窗（`memory.ts` 的 `extractKeys`），长串碎成一片、真命中被 RRF 稀释 | R6 |
| C3 | 搜索工具结构化返回 | `site:` / 语言 / 镜像去重 / 表格保留都要改搜索后端契约（`websearch.ts` 360 行） | R6 |
| C4 | 发布箱 / 未读游标 | `list_dir('shared/agents')` 的 mtime 排序只是兜底（`publish.ts` 424 行） | R7 |
| C5 | 连聊断点续跑 | 现在重启即停；`continuepoint.ts` 是**手动续写**的两个纯函数，不是自动连聊恢复 | R7 |
| C6 | 便携包首次启动引导 | 选数据目录 / 设口令两步现在靠手改配置 | R7 |
| C7 | 便携版二期 | 退出 WAL checkpoint（要只认回环的 `POST /api/shutdown`）、托盘、更新检查 | R7 |
| C8 | `extension` 合并丢 tags / importance | `replaceMemory()` 只更新 text（`KNOWN-ISSUES` §一 #4） | 插空 |
| C9 | 导出的 html 不带头像 | 头像要内联 base64，体积涨几 MB（`KNOWN-ISSUES` #8） | 插空 |
| C10 | 同端口双实例：health 报身份 | Windows 上两进程都能 bind 2333，靠 `.runtime.json` + `/api/health` 判单实例会判错 | 插空 |
| C11 | 设置页「列冲突组」 | 接口已给 `conflict` 字段，UI 没画「这 N 组名字冲突」 | 插空 |
| C12 | 拆 `label` / `hint`（记忆标签） | 现在只告诉模型「它叫什么」，不告诉「什么时候该用」；要改 schema + UI + 起名 prompt | 插空 |
| C13 | 刹车第三道闸（in-flight abort） | 红按钮只停在两个子轮之间（最多多发一条完整消息）；要动流式循环 | 插空 |
| C14 | 每日 / 每群预算硬闸 | 现在只有 session 级；按天/按群要新表 | 插空 |
| C15 | 配置项唯一真源表 | 默认值散在 `types.ts` 的 `DEFAULT_RULES` / `brakes.ts` 的 clamp / 设计稿 / 设置页四处 | 插空（纯文档） |
| C16 | `trusted_origins` / 反代结论 | 反代能补 HTTP 的洞，但要加配置项，属功能不是文案 | 等需求 |
| C17 | 摘要 / 反思用哪个模型可配 | 现在是「本会话第一个有 provider 的成员」，贵模型当摘要器很贵（`KNOWN-ISSUES` #6） | 插空 |
| C18 | 两条断言欠账 | #14 Windows 路径（数据目录含中文/空格）、#11 前端 Markdown XSS（要 jsdom） | 插空 |
| C19 | 小嘎 zcode MCP 同步 | `G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs` 还停在 v1.7 口径；要同步四处（`podchat_read` 的 `status`、ack `cursorCap`、`maxChars`、`wait`/`agents`/`chats`） | R1 附带（给他的工作区，给 diff 还是直接改要先问） |
| C20 | GitHub release 要不要传 | v1.9.0 / v1.9.1 已定「不传」；v1.8.0 的包在 `backups\release\v1.8.0\`，仍等一句话 | 等拍板 |

### 1.4 D 类：等条件 / 已定不做

| # | 事 | 触发条件 |
|---|---|---|
| D1 | 索引维护自动触发（`optimize` / `VACUUM`） | 明显卡顿，或库/索引膨胀到碍事 |
| D2 | 桌面应用壳（Go+webview / C#+WebView2） | 四个决定定完：数据目录 / 关窗语义 / 单实例唤醒 / 自动更新 |
| D3 | PWA / 向量检索 / HTTPS | 条件没到（向量要 §8.4 四条，现在记忆才十几条） |
| D4 | 消息提示铃声 | 等打成客户端 |
| D5 | 头像偶发没落库 | 复现不出来；再出现就抓日志与 profile |
| D6 | P1-9 / P1-11 / P1-12 剩余子项 | 复核已降为 P2，等真踩到 |
| D7 | 检索权重反馈 | 配合黄金集一起做 |
| D8 | 删「定稿」字样（改 P0 冻结 / P1 待定） | 口径要六月确认 |
| D9 | zip 解析 / `replace_in_file` / pdf 进 FTS / OCR / `fs.watch` / grep 白名单 / 跨 agent 共享 L3 / 供应商上限表 | 按设计不做（`KNOWN-ISSUES` §三） |

## 2. v1.9.2 详细方案（A 类五件）

### 批 1 拆 `api/routes.ts`

- **病灶**：3524 行、144 个路由全在 `registerRoutes` 一个函数里（`:180` 起、到末尾 `}`），中间夹着 7 个文件级私有函数（`previewRateLimited` / `isInternalName` / `fileErrStatus` / `rawBodyToBuffer` / `contentType` / `toChatDto` / `safeParse`）。任何一处改动都落在这个文件上；改冲突面 = 全项目最大。**14 套验收按路径读源码**（7 套读 `routes.ts`：`accept-continue` / `accept-file-manager` / `accept-orphans` / `accept-pin-layout` / `accept-reflect-toggle` / `accept-send-target` / `accept-stickers-visible`）。
- **改法**：建 `apps/server/src/api/routes/`，按域拆 10 个文件，每个导出 `registerXxxRoutes(app, deps)`。

| 文件 | 路由 | 约几条 |
|---|---|---|
| `system.ts` | health / bootstrap / lock-state / lock / unlock / passphrase / prefs / rules / limits / autolock / stats / backup / `__mock__` / chat-layout / chat-flags / unread | 17 |
| `chats.ts` | chats / messages / sessions / search | 30 |
| `agents.ts` | agents / model-tiers / avatar-presets / user-profile | 17 |
| `providers.ts` | providers / models / ollama | 8 |
| `files.ts` | files / upload / blobs / pdf-cache | 22 |
| `stickers.ts` | stickers | 8 |
| `cost.ts` | cost / prices | 8 |
| `vision.ts` | vision | 4 |
| `lan.ts` | lan | 4 |
| `misc.ts` | reflect-enabled / summary / memories / audit | 6 |
| `shared.ts` | `ServerDeps` + 7 个文件级私有函数（不注册路由） | — |

`routes.ts` 只留 `registerRoutes` 编排（≤80 行），按**原首次出现顺序**依次调用各 register —— Fastify 的匹配顺序按注册先后，同一文件内 handler 顺序一字不动。
- **边界**：不改任何 handler 逻辑、路径、状态码、响应字段；`ext.ts`（1717 行）本版不动；WS 与 hooks 不动；`shared.ts` 只搬不改。
- **断言**：
  - 新增 `accept-route-split`：把 10 个文件里的 `app.<method>('<path>'` 抽成表，与 `scripts/fixtures/routes-snapshot.json`（拆之前从 `routes.ts` 导出的 144 条 method+path）**逐条比对**；少一条、多一条、顺序变了都红。
  - 14 套按路径读源码的改成 `scripts/lib/source.mjs` 的 `readDir('apps/server/src/api/routes/')`（拼成一份文本再跑原正则）——**原正则不许放宽**，跑完这 14 套必须全绿。
  - 全量 134 套绿 + `tsc --noEmit` 0（server/web 双端）+ dist 冒烟 `/api/health`。
  - 反向断言：把某个 register 调用注释掉 → 快照断言必须红（证明快照真的在守）。
- **风险**：注册顺序被改 → **域内**相对顺序变（例如同域两条同形参数路由换了先后，快的先命中）。快照因此连「域内顺序」一起比。跨域先后不影响命中：Fastify 的 find-my-way 静态节点优先于参数节点（§8 实测记录）。

### 批 2 拆 `Settings.tsx`

- **病灶**：5029 行，`Settings`（`:94`）挂 11 个页签（`ProfileTab` 170 / `ProvidersTab` 238 / `AgentsTab` **854** / `ChatsTab` 178 / `ChatEditPanel` 200 / `UiTab` 117 / `RulesTab` **523** / `CostTab` **769** / `VisionTab` 293 / `SearchTab` 165 / `DataTab` 200+ / `SecurityTab` 400+），共享的 `PRESETS` / `ProviderDraft` / `money` / `tokens` / `fmtBytes` / `utf8Bytes` 也散在同一个文件里。**8 套验收按路径读它**（`accept-file-manager` / `accept-floatpos` / `accept-mobile-layout` / `accept-password-field` / `accept-reflect-toggle` / `accept-ui-fixes` / `accept-ui-layout` / `accept-ui-tab`）。
- **改法**：建 `apps/web/src/components/settings/`：
  - `index.tsx`：`Settings` 外壳（保存尺寸、页签路由表 `TABS`、渲染分发），≤200 行。
  - `shared.tsx`：`PRESETS`、类型（`ProviderDraft` / `AgentDraft`）、格式函数（`money` / `tokens` / `fmtBytes` / `utf8Bytes` / `readSettingsSize` / `emptyProvider` / `isReasoningPreset` / `toAgentDraft`）。
  - 每个页签一文件：`ProfileTab.tsx` / `ProvidersTab.tsx` / `AgentsTab.tsx`（再拆 `agents/AgentCard` + `agents/AgentForm` + `agents/UtilityModelCard`）/ `ChatsTab.tsx` + `ChatEditPanel.tsx` / `UiTab.tsx` / `RulesTab.tsx`（+ `GlobalLimitsCard` / `ToolBudgetCard`）/ `CostTab.tsx`（+ `DayBars`）/ `VisionTab.tsx` / `SearchTab.tsx` / `DataTab.tsx`（+ `PdfCacheSection` / `FileAuditSection`）/ `SecurityTab.tsx`（+ `LanSection`）。
  - `Settings.module.css` **留在原位**（CSS 是全局类名，跟着搬会牵动 6 套读 CSS 的断言）。
- **边界**：不改任何 UI 行为、文案、布局、类名；`SETTINGS` 尺寸记忆、tab 记忆、水合逻辑照原样。
- **断言**：
  - 新增 `accept-settings-split`：源码级断言 —— `settings/index.tsx` 的 `TABS` 表 11 个 key 与 11 个页签文件一一对应；每个页签文件都 `export function XxxTab`；`Settings.tsx` 里不再有页签实现（只剩 re-export 或外壳）。
  - 8 套按路径读的改 `readDir('apps/web/src/components/settings/')` 合并文本；原正则不放宽，全绿。
  - 双端 `tsc --noEmit` 0；`vite build` 成功；dist 起来点开设置页每一页（手测 11 个页签，记录点了哪几个）。
- **风险**：UI 断言大量是字符串/正则匹配，搬到新文件后如果匹配不上会被当成「行为回归」——所以先改读取方式，再动文件，红灯优先出在读取层。

### 批 3 卫生三件

**批 3-1 残渣连续 N 次记告警**
- **病灶**：`turn.ts:1613-1614` 只记单条的 `body.tool_residue`（marker / dropped / preview），没有跨条计数。同一网关同一模型连续吐残渣时，界面上看不出「这是系统性问题」。
- **改法**：`core/residue.ts` 导出纯计数器（`streakAfter(prev, cut)`：命中 +1、正常回复归零；按 `chat_id + agent_id` 记）；`turn.ts` 落库时写 `body.tool_residue.streak`；`streak >= 3` 时打一条结构化告警（`console.warn`），并把 `body.tool_residue.alert = true`。★ 原写的「`core/audit.ts` 记一行」不成立（那个模块只有读侧、没有写入口，见 §8.1）—— 审计行并入 R2，先加 writer。
- **边界**：计数是进程内（重启清零，与冷却/配额同口径，写进 `KNOWN-ISSUES` 二·十九）；不改「不重试」的口径（`residue.ts:14`）；不改流那一层。
- **断言**：连续 3 条吐残渣 → 第 3 条 `streak=3` 且带 `alert`，审计里有一行；第 2 条与第 1 条 `streak` 递增正确；中间插一条正常回复 → 再吐残渣时 `streak=1`；不吐残渣的普通回复不写 `tool_residue`（旧行为不变）。纯函数直接 import 跑，不依赖 mock。

**批 3-2 `wait` 长连接上限实测**
- **病灶**：服务端 `wait` 最等 240 秒，插件默认只发 60 秒（`KNOWN-ISSUES` 二·十六 #4）；两端的工具层超时都没实测过，所以不敢放宽默认值。
- **改法**：不改 PodChat 代码（除非实测证明 240 可用 → 插件默认提到 120/240，那是 `dsh-podchat-ext` 的改动，另开一条）。写 `scripts/probe-wait-cap.mjs`：造一个慢轮（mock 脚本带延迟），对 `/api/ext/chats/:id/wait` 分别用 60 / 120 / 240 秒各等一次，记录 `status`、`spentMs`、是否 `timeout`；DSH 侧在插件工具层各调一次 `podchat_wait`（`timeoutSec` 60/120/240）、zcode 侧同样，记录被掐的时刻。
- **边界**：实测只在回环做；不改服务端 240 上限。
- **断言**：探针输出三次实测表（不是「看起来没掐」）；任一次在服务端被提前掐断即红；结论写成一行进 `KNOWN-ISSUES`（把 #4 改成「实测结论」）。

**批 3-3 发布区跨进程锁 + 配额按目录 → 只登记**
- **改法**：`KNOWN-ISSUES` 新增「二·十九、v1.9.2 新增的边界」一节，写清：`withPathLock`（`files.ts:245`）是进程内 Map、配额检查在锁外、单机单实例是前提、多实例部署要自己加锁。
- **断言**：无新增代码断言；文档里写明的边界要能被 `accept-count` 对账（改的是文字不是数字）。

### 2.4 本版不做

- 拆 `turn.ts`（2384）/ `orchestrator.ts`（1660）/ `files.ts`（1953）/ `repo.ts`（1817）：同一类活，但 R1 只拆最挡路的两件，剩下的等下一轮（可砍线就是它们）。
- 不动 schema（v14 不变）；不动任何 API 字段；不动 CSS。
- 批 1 / 批 2 只搬不改逻辑——**只要一条断言需要「调整期望值」才能绿，就说明搬错了**。

### 2.5 v1.9.2 验收计划

| 项 | 数字 |
|---|---|
| 新增套件 | `accept-route-split` / `accept-settings-split` |
| 全量基线 | 拆前 134 套 4446 项 → **落地后 136 套 / 4525 项**（新增 `accept-route-split` 44 / `accept-settings-split` 24，`accept-tool-residue` 23→34） |
| 反向断言 | 快照去掉一条路由 → 红；`TABS` 少一个页签 → 红 |
| 冒烟 | dist `/api/health` = 1.9.2 / schema 14；设置页 11 个页签手点 |
| 对账 | `accept-count --write` 后重跑 0 漂 |

## 3. 设计线七件（每件先 DESIGN）

### B1 残渣解析回 `tool_calls` 并执行（R2）

- **现状**：`residue.ts` 只切不解析（`:16` 明写）；切点在 `turn.ts:1438-1439`；流那层 `turn.ts:735-740` 命中即停吐。真正执行工具的主循环在 `turn.ts:900-1270`（`toolEffects`、`budgets` 的 `allowRounds()`、结果回灌消息）。
- **要定的决定**：
  1. **解析范围**：GLM 那 6 个 marker 够不够；要不要同时认文本协议 `<tool>{json}</tool>`。
  2. **执行前的闸**：文本构造的调用等于绕过 provider 的 schema 校验 —— 至少要「工具白名单 + 参数按 schema 严格校验 + 类型/长度上限」三重。
  3. **轮数记账**：恢复出来的调用算不算一轮（算 → 预算闸要能提前拦；不算 → 会无限恢复）。
  4. **结果回灌格式**：**定了走文本回灌**（`assistant: "（我调用了工具…）"` + `user: "【工具结果】…"`）。伪造 `assistant.tool_calls` + `role:'tool'`（配假 callId）在不规范中转上很容易 400，恢复跳不碰原生路径。
  5. **开关粒度**：按 provider / 网关开（open-design 那条链路），还是全局开。默认关更安全，但默认关等于这版白做——建议按网关白名单默认开。
  6. **留痕**：`body.tool_residue.recovered`（恢复了几次、调了谁、成没成）。
- **断言方向**：固定样本文本 → 真调用一次、正文无标记、结果进上下文；参数不合 schema → 不执行并回灌错误；白名单外工具 → 不执行；预算用尽 → 不执行并提示；围栏内/行内代码里的模板 → 不执行；同一轮连续恢复 → 有上限（3 次）；**网关返回畸形 400 / 回灌被拒 → 降级成 `stripToolResidue` 切净留痕，不重试、不连环恢复**，且 `body.tool_residue.recovered` 记下失败原因（这条是小嘎点的：原来断言里没有「中转 400 后怎么退」）。
- **风险**：**误执行**（模型在讲解模板时的正文被当调用）。判据改成三层：`residue.ts` 的 `codeMask` 排除围栏与行内代码 + 参数按 schema 严格校验 + **只自动恢复只读/低危工具**（写删类绝不从残渣盲执行）。原写法「只认正文末尾且前面没有解释性文字」会误杀（GLM 常带「我来帮你查一下」前缀）。
- **★ 2026-12-12 与 Gemini 对齐后的三条硬约束**（她指出我原判据会返工，我认同）：
  1. **触发条件卡死**：只在 `toolMode === 'native'` 且本轮 `toolCalls.length === 0` 且有正文时解析残渣，
     避免和真正的原生工具调用、以及 text-protocol 模式撞车。
  2. **恢复跳不准硬走原生回灌**：网关本来就没解析出 `tool_calls`，下一跳由我们伪造 `assistant.tool_calls` +
     `role:'tool'`（还得配假 callId）很容易被不规范中转直接 400 —— 恢复跳**强制走文本回灌分支**，
     并且进 `spoken` 前必须把残渣和尾部裸工具名剥干净。
  3. **除计入 `toolRound` 外，另设单轮连续恢复次数硬上限（2~3 次）**：参数 schema 或白名单不过时，
     回落到现有 `stripToolResidue` 切净留痕，不许漏进正文。
- 依赖：无 schema 变更（`body` 可扩字段）。

### B2 代理设置（R3）

- **现状**（2026-12-12 与 Gemini 交流后重核，原写「5 处」有误）：**真实出站是 4 个文件 7 处** —— `core/vision.ts:358`（VLM 识图）、`core/websearch.ts:164`（抓网页）与 `:344` 附近（`web_fetch` 正文）、`providers/openai.ts:136`（chat）与 `:324`（拉模型清单）、`providers/ollama.ts:106`（chat）与 `:178`（`/api/tags`）。★ `core/turn.ts` 里那些 `fetch(` 全是 `web_fetch(...)` 字符串拼接，**不是出站** —— 原方案把它算进去是错的。**间接出站**（自己不发请求，但会触发上面 4 个文件）：`api/routes/providers.ts:162-193`（`adapter.test` / `listModels`）、`core/models.ts`（模型清单缓存）、`core/stickersuggest.ts`（起名走 VLM）。无代理口；本机 Node **v26.13.0**，实测 `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY` 对全局 `fetch` 生效（打到 `127.0.0.1:1` 时 ECONNREFUSED 打到代理口）。
- **要定的决定**：
  1. **全局**：启动时注入 `NODE_USE_ENV_PROXY` + `HTTP(S)_PROXY`（零依赖，但重启才生效）vs 设置项热生效（要自建 dispatcher）。
  2. **按 provider 覆盖**：需要 per-request dispatcher（`undici` 包或自建 CONNECT agent）；只在全局做就不加依赖。
  3. `NO_PROXY` 认不认（本机回环必须直连，否则自己打自己）。
  4. **SOCKS**：`undici` 不支持 socks，要额外依赖。
  5. **凭据存哪**：信封加密（`crypto/envelope.ts` 现成）vs 只认环境变量。
  6. 局域网模式下外部请求要不要单独一套。
- **断言方向**：设一个本地 mock 代理并计数 → **7 处出站**全部经过它（外加 3 个间接调用方各打一次）；`NO_PROXY` 命中直连；错代理 → 明确报错且不静默直连；不配置时行为与现在逐字节一致（0 回归）。
- **风险**：**全线断网**。默认关闭 + 一个只认回环的「关掉代理」口 + 环境变量兜底。

### B3 PodChat 里喊一下就在 DSH 起会话（插件 2.0，R5）

- **现状**：`dsh-podchat-ext` 1.2.0 单文件 `index.js`，11 个工具，被调用才动。
- **已定**（六月 2026-12-08）：会话粒度 = 一对一常驻绑定（一个新消息走 `followup` 进同一段，不照 hub 的「每次新建」）；通道先**长轮询**（`/api/ext/chats/:id/messages?since=`，零新接口），跑顺再 webhook；**不走 WS**。
- **要定的决定**：
  1. 「喊」的最小定义（只认 @）。
  2. 合并窗口（2 秒内多条 @ 合成一次唤醒）。
  3. 同群并发（一次只跑一个，其余排队）。
  4. 绑定存哪（插件侧文件 vs PodChat 侧 agent 档案），宿主重启后怎么重建。
  5. 回写 `podchat_say` + `replyTo` 的失败重试与超时。★ **必须有幂等键**（现成的是 `clientMsgId`）：回写超时后重试、或游标落盘慢一拍，都会重复唤醒 + 刷屏烧钱，跨仓还难查（猫猫点的）。
  6. 费用上限（长轮询唤醒 ≠ 无限轮；要有每群每日唤醒上限）。
- **断言方向**：群里 @ 外部 hosted agent → 插件起一轮并回写到同一群；两条 2 秒内的 @ 只唤醒一次；同群第二条排队；PodChat 重启后游标不丢、不重读；上限到了 → 明确 `429`/拒绝回执。
- **风险**：会话风暴 + 费用失控。落地前按六月 12-08 的口径**先拉群聊「怎么实现」**（通道选型 / 绑定 / 唤醒语义），聊出方向再出 DESIGN 草案（小嘎 + 小克）。
- 依赖：跨仓（`dsh-podchat-ext` + PodChat 两侧）；宿主重启只有六月能做。

### B4 外部 agent 发图 / 发文件（R4）

- **现状**：`ext.ts:185` 只收 attachments 元数据；`/api/upload`、`/api/files/shared/upload` 是内部口。
- **要定的决定**：只放图片还是任意文件（建议**只图片**）；外部上传口用同一把 ext key 鉴权；配额算谁的（外部发的图算不算用户磁盘配额）；回收站与审计；发图者能不能看到别人附件的识图描述。
- **断言方向**：外部发 1 张 jpg → 内部消息里能看到附件与元数据；**位图白名单外的类型一律 400**（`image/svg+xml` 挡死 —— 它能带脚本）；**文件头魔数与声明 mime 不一致 → 400**（复用 `media/upload.ts:75` 的 `sniffImageMime`）；超配额 → 429；删群/回收站后 blob 被清；不带附件时行为与现在一致。
- **风险**：外部通道把磁盘配额打爆（配额必须先于上传落地）。

### B5 外部通道「在线」心跳（R4a 先单发，不等 B4）

- **现状**：`/api/ext/chats` 有 `lastRead` / `unread` / `windowStart`，没有「有没有人在听」。
- **改法方向**：**活跃 `wait` 长连接即视为在线并续期**（不额外打心跳）；`POST /api/ext/heartbeat` 只给非长轮询客户端兜底（进程内记最后心跳，按 key 聚合）；`/api/ext/chats` 带 `online`（30 秒内有心跳或活连接）。
- **断言方向**：心跳 30 秒内 → `online:true`；超时 → `false`；重启后清空（进程内口径写进 KNOWN-ISSUES）。

### B6 私聊独立一刀（R6）

- **现状**：`findDmWithAgent`（`repo.ts:982`）；口径已评审定死（去重键 `(created_by, 目标 agent)`、`created_by IS NULL`、只认未归档、配额算 `chatCreatePerDay` 另给 2/天）。
- **断言方向**：同用户同 agent 二次 DM → 不新建；归档后再建 → 新建；两个用户对同一 agent → 两个 DM；配额超限 → 拒。

### B7 外部把群切成「独立规则」（等真需求）

- **现状**：`inherit` 群拒写；`rules_mode` 不在 `EXT_RULE_KEYS`。
- **要定的**：加进去等于外部能改群行为模式，权限比改数值大一圈 —— 单独评审，不跟 B4 混。

## 4. 排期

不给工时，只给**顺序 + 出口 + 可砍线**。每一轮开工前照旧走「开工前报告 → 六月回开工」。

| 轮次 | 版本 | 内容 | 出口（能红的检查） | 依赖 | 可砍线 |
|---|---|---|---|---|---|
| **R1** | v1.9.2 | 批 1 拆路由、批 2 拆设置页、批 3 卫生三件（残渣 streak / `wait` 实测 / 登记 KNOWN-ISSUES） | 136 套全绿、路由快照一致、双端 tsc 0、dist 冒烟 + 设置页 11 页签手点 | 无 | 批 2 可推后；`wait` 实测可只做服务端 |
| **R1.5** | 插空 | C8 `extension` 丢 tags、C10 双实例 health 身份、C15 配置真源表、C19 zcode MCP 同步 | 各自专项 + 全量 | C19 要先问六月（小嘎的工作区） | 全部可砍 |
| **R2** | v1.10 | B1 残渣解析回 `tool_calls`（DESIGN → 评审 → 开工） | 新增 `accept-residue-recover`；固定样本 6 条断言；全量 | DESIGN 定稿 + 六月开工 | 开关默认档可留到下一轮 |
| **R3** | v1.11 | B2 代理设置（DESIGN → 评审 → 开工） | 新增 `accept-proxy`；mock 代理计连接数；0 配置回归 | DESIGN 定稿 | 按 provider 覆盖可推后（先只做全局） |
| **R4** | v1.12 | B4 外部发图 + B5 心跳 | 新增 `accept-ext-media` / `accept-ext-heartbeat`；配额与回收站断言 | 磁盘配额口先落地 | B5 可单独先发 |
| **R5** | v1.13 | B3 插件 2.0（先拉群聊方向 → DESIGN → 评审 → 开工） | 插件 selftest + PodChat 侧 `accept-ext-wake`；合并窗口/并发/上限各一条 | 六月能重启宿主 | 长轮询版可先上，webhook 推后 |
| **R6** | v1.14 | C2 `memory_search` 切词、C3 搜索结构化、B6 私聊 | 黄金集前后各跑一遍；`accept-goldset` 不退；私聊去重四条 | 黄金集基线 | C3 可推后 |
| **R7** | v1.15 | C4 发布箱游标、C5 连聊续跑、C6 便携引导、C7 便携二期 | 便携包验收 33/33 不退；续跑重启恢复一条 | 无 | C7 可推后 |
| **R8+** | 等条件 | D1 索引维护、D2 桌面壳、D3 PWA/向量/HTTPS、D4 铃声、D5 头像复现、D6 P1 剩余、D7 权重反馈、D8 删「定稿」 | — | 触发条件 | 全部等条件 |

**排序理由**：R1 是纯结构、有整套验收当下网，做完之后 R2~R7 每次改动的冲突面都小一圈。R2 是唯一「用户能直接看见的坏」（残渣把工具调用当正文发进群）。R3 影响面最大（所有出站），所以要单独一版。R4~R5 是外部通道，同一个仓/插件群，连着做省上下文。R6 要黄金集，R7 是便利性，放最后。

**换序的代价**（如果你想把 R2 提前）：结构不动，R2 的改动会同时落在 `turn.ts` 和 `routes.ts` 两处，后续 R3 再改 `turn.ts` 时冲突面翻倍。

**2026-12-12 群评审（猫猫 / 小嘎）改的排期**：

- **R2 拆两刀**：先 **R2a 纯结构**（`turn.ts` 抽「流式循环 / 工具回灌」段 + `stripToolResidue` 的 O(N²) 收口 + 按 turn 记 `turnStart`，由快照类断言守着），**R2b** 才开残渣恢复执行。理由：一轮里塞「抽段 + B1 + audit writer」三件事，炸了分不清是谁的锅（小嘎）。
- **R3 拆两刀**：先 **出站收口**（7 处 `fetch` 收敛成一个入口 + 回环/Ollama 强制直连 + C13 的 `abortTurn` 联动），代理 UI 与按 provider 覆盖放后一刀（猫猫）。
- **B5 心跳先单发**：把 B5 从 R4 里摘出来先做（活跃 `wait` 连接即视为在线并续期），它很小，不必等发图（猫猫）。
- **C19 不等了**：zcode MCP 的 diff 现在就给小嘎，他自己改，不用卡到 R4 前（小嘎原话「diff 直接甩我，我当场改」）。

## 5. 待六月拍板

| # | 问题 | 我的建议 | 不拍就按这个跑 |
|---|---|---|---|
| 1 | ~~顺序 R1 还是 R2 先~~ | R1 已落地（v1.9.2，2026-12-11） | 现在只剩 R1.5 / R2 的先后，按 §4 顺序 |
| 2 | 代理：只做全局 env 代理，还是也要按 provider | ~~先只做全局 env~~ → 改成**统一出站 `fetch` + 回环/Ollama 强制直连**（env 代理会打断本机 Ollama 与局域网，凭据还会裸在进程环境里） | 统一出站 `fetch`，`undici` 依赖随之加上 |
| 3 | 残渣解析的默认开关 | **默认关、按网关白名单默认开**（open-design 那条） | 默认关 |
| 4 | 外部发图：只图片还是任意文件 | **只图片** | 只图片 |
| 5 | v1.8.0 的包要不要传 GitHub release | 不传（与 v1.9.0/v1.9.1 同口径） | 不传 |
| 6 | 旧详版 `REMAINING` 六·B 那几条（C12 label/hint、C13 刹车第三道闸、C14 每日预算、C16 trusted_origins）要不要续 | **只续 C13（刹车第三道闸）**，其余挂 C 类池 | 只续 C13 |
| 7 | v1.9.3 插空池先做哪几件（R1.5 那条） | **C8 + C10 + C15**（都是小刀且不碰行为） | 按建议 |

## 6. 这版没验过的 / 风险

1. **拆文件的风险不在代码，在断言**：14 套按路径读源码的断言改成「读目录合并文本」后，**原正则会不会因为合并顺序不同而漏匹配**，只有真跑才知道。R1 的验收要求这 14 套「不放宽正则、必须全绿」，并且抽查 3 条做变异（改坏一处 → 必须红）。
2. **文档里的行号会漂**：`docs/` 有 4 处 `routes.ts:行号` 引用、42 处裸提 `routes.ts`。拆完要一次全局 grep 旧行号，改成「文件 + 函数名」而不是行号。
3. **路由注册顺序**：Fastify 按注册先后匹配，`/api/chats/order` 与 `/api/chats/:id` 谁先注册决定谁命中。快照要连顺序一起比，不能只比集合。
4. **设计线的断言现在只是方向**，不是可执行清单；每件进 DESIGN 时才补成「第 N 项断言……」。本方案不承诺这些断言已经能写出来。
5. **批 3 的 `wait` 实测**需要造一个「慢轮」，mock provider 的延迟能力要先确认；造不出来就只能用真模型 + 长思考，那会烧钱。
6. **没有排期数字**：本方案不给小时数（六月 2026-12-10 定），只给顺序与出口。

## 7. 变更记录

- v1（2026-12-11 02:15）：首稿 —— 41 条全量盘点、v1.9.2 详细方案、7 条设计线、R1~R8 排期、7 条待拍板。
- v2（2026-12-11 11:20）：补 §8「R1 实施记录（落地后回填）」。
- v3（2026-12-12 04:55）：**定稿**。首轮群评审 14 条意见逐条取证（§8.3），正文回写 11 处、排期改 4 项（R2a/R2b、R3a/R3b、B5 单发、C19 立即）；对账轮猫猫 / 小嘎 2/2「能」，阻塞项 0。另：与网页 Gemini 的交流记录见 §8.2。

## 8. R1 实施记录（v1.9.2 落地后回填）

### 8.1 第三方评审（2026-12-12，`G:\Downloads\podchat.md`）核对结论

逐条比对过源码与文档，结论：**结构性问题成立，技术判断基本成立，个别论据半对**。

| 评审意见 | 核对 | 处理 |
|---|---|---|
| §1.2/§1.3 的 R7/R8 与 §4 总表错位 | **成立**（B6/C2/C3 标 R7、C4~C7 标 R8，§4 里分别是 R6/R7） | 已改：§1.2/§1.3 对齐 §4 |
| §5 拍板项 #1 还在问「R1 还是 R2」 | **成立** | 已改：标 R1 已落地，剩余 R1.5 / R2 |
| §2 的「注册顺序变了会错」与 §8「静态优先所以没关系」打架 | **半对**：域内顺序确实影响同形路由，跨域不影响（find-my-way 静态优先） | 已改：§2 风险改成「域内相对顺序」 |
| A4 只测 1s/3s = 假结项 | **成立** | 补测 **120 秒档**（120273ms / HTTP 200 / reason=timeout），脚本 `scripts/probe-wait-long.mjs`；`KNOWN-ISSUES` 二·十九 #4 已更新 |
| A3 残渣告警没写审计行 | **成立**（`turn.ts` 只有 `console.warn`） | 未改代码：`core/audit.ts` 只有读侧（`readAuditTail` / `queryAudit`），没有通用写入口 —— 方案里那句「记一行」本身不成立。审计行并入 R2 残渣线，先加 writer |
| R1 没拆 `turn.ts`，而 R2/R3 都动它 | **成立** | R2 开工批的第一件就是抽 `turn.ts` 的「流式循环 / 工具回灌」段 |
| 15 套正则读源码是隐形债务 | **成立** | 记录在案，按 R2/R6 逐步换成行为级断言 |
| C17 摘要/反思模型可配「可能已部分完成」 | **成立且更具体**：`summarize.ts:374` 已用 `pickUtility('summary')`；**`reflect.ts` 没有** —— 只剩反思未接 | C17 描述改成「只剩 reflect 接 utility」 |
| C13 底层已有 abort 能力，缺「红按钮主动 abort」 | **成立**：`abortTurn` 只被 `/api/messages/:id/stop` 与 WS `stop` 调，`safe.ts` 不遍历 | 采纳：C13 并入 R3 开工批（与出站 `AbortSignal` 一起理） |
| `turn.ts:1123` 重复声明 `useNativeToolRole`、内层漏 `toolsForNative` | **成立**（外层 :695 是三条件，内层是两条件；text-protocol 模式会走错回灌路径） | 已核实；**未提交代码改动**（验完就回滚了）：留到 R1.5 修，连带补 2 条源码断言（全文件只声明一次、声明必须含 `toolsForNative`）—— 改了没断言等于假修 |
| `turn.ts:83` `turnStart` 是模块级可变 | **成立**，但只影响 `PODCHAT_DEBUG_TIMING` 的计时日志 | 并入 R2 的 `turn.ts` 改造（改成按 turn 记 + 收尾清理） |
| R2 残渣挂载点要前移到 `while(true)` 内、紧邻 `parseTextProtocol` | **成立**：`text += chunk.delta`（:737）在累积，`:746` 只是拦 `emit` | 采纳，写进 R2 的 DESIGN 输入 |
| 每 chunk 全量 `stripToolResidue(text)` 是 O(N²) | **成立**（每个 chunk 都扫全量正文） | 采纳：R2 顺手改成「命中后本跳置位，不再重复扫」 |
| R2 防误执行不能靠「正文末尾无解释性文字」 | **成立**（GLM 常带「我来查一下」前缀） | 采纳：改「`codeMask` 豁免 + 参数 schema 校验 + 只自动恢复只读/低危工具」三层 |
| R3 纯 env 代理会打断本机 Ollama / 局域网，凭据可能泄露 | **成立**（`providers/ollama.ts` 也是 `fetch`；`HTTP_PROXY` 在进程 env 与报错日志里都裸着） | 采纳：统一出站 `fetch`（`ProxyAgent`，热生效）+ 回环与 Ollama 强制直连 + 凭据走信封加密 + 日志脱敏 |
| R4 只挡非 `image/*` 挡不住 SVG | **成立**（`image/svg+xml` 可带脚本）；另 `media/upload.ts:75` 的 `sniffImageMime` 魔数判定可复用 | 采纳：位图白名单（png/jpeg/webp/gif）+ 魔数校验 + 孤儿 blob 回收 |
| B5 独立心跳与长轮询割裂 | **成立** | 采纳：活跃 `wait` 连接即视为在线并续期，心跳只做兜底 |
| R5 缺回声风暴保命闸 | **成立**（方案只写了「每日唤醒上限」） | 采纳：默认只认人类 `@`，或 `hop_count` 深度上限 |
| R5 游标/绑定/每日计数必须落盘 | **成立** | 采纳，写进 DESIGN 的硬约束 |
| 拍板 #6 C13 并入 R3、#7 C19 卡在 R4 前 | 同意 | 已写进 §4 备注 |

### 8.2 与网页 Gemini（猫猫）的交流记录（2026-12-12）

用 skill `chrome-gemini-chat` 走桌面路（Chrome 窗口 + wincu）：`+` → 上传文件 → 原生「打开」框填全路径 → Enter → 输入框配话 → Enter → 截图读数。上传链路、坐标换算、回车即发**全部按 skill 走通**。

| 轮次 | 发什么 | 结果 |
|---|---|---|
| 1 | 改后的 `PLAN-20261211-remaining-roadmap.md`（附件）+ 一段说明（改了哪 6 处） | **拒答**：她回了「请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题」 |
| 2 | 换成三个短技术问题（残渣挂载点 / 出站有没有漏 / 发图白名单） | 先出了**实质回答**（截图抓到「① 位置是对的，但三个坑要补」整段 + 「② 方案列的 5 处本身就不准」的开头），十几秒后整条被**替换**成拒答「身为一个语言模型，我没办法提供这方面的帮助」 |
| 3 | 只问 ② 的一小问（除那五处还有哪一处出站） | 正常回答，列出三个「最可能漏」的文件 |

**她的意见 → 我的取证**

| 她的原话 | 取证 | 处理 |
|---|---|---|
| 位置对，但要卡三条：只在 `toolMode === 'native'` 且本轮没有真实 `toolCalls` 且有正文时触发；恢复跳别硬走原生回灌（伪造 `assistant.tool_calls` + `role:'tool'` 容易被中转 400）；除 `toolRound` 外加单轮恢复次数硬上限 | **全部成立**（尤其第 2 条与我原方案「走 `role:'tool'` 还是正文提示块」的开放选项冲突，按她的收口） | 已写进 §3 B1 的「三条硬约束」 |
| 「方案列的 5 处本身就是不准」 | **成立**：真实出站是 **4 文件 7 处**；`core/turn.ts` 里那几处是 `web_fetch(...)` 字符串拼接，不是出站 | 已改 §1.2 B2 行与 §3 B2 现状 |
| 三个「最可能漏」的文件：`core/models.ts` / `api/routes/providers.ts` / `core/stickersuggest.ts` | **半对**：它们自己不发请求，但会**触发**上面 4 个文件的出站（`adapter.test` / `listModels` / VLM 起名） | 记成「间接调用方」，进 §3 B2 现状与 R3 断言（7 处 + 3 个调用方各打一次） |

**这一轮的教训**：长文 + 附件提问，她容易直接拒答；拆成短问题反而出答案，而且**答案是分段吐的**——流式里先出来的那段可能被后置审查整条替换，所以要在吐的时候截图留证，不能等「她说完了」再读。


六月 2026-12-11 10:29 回「按建议开工吧」→ 按 §4 的 R1 开工。**这一轮没拉群评审**（直接口头开工），记录在此备查。

| 项 | 计划 | 实际 | 偏差与原因 |
|---|---|---|---|
| 路由拆分 | 10 个域文件 + shared | **11 个域文件 + shared**（多了 `static.ts`） | 静态兜底 `/*` 自带 `contentType`/`webFiles` 一整套，塞进哪个域都不像；单列后「必须最后注册」这条更好断言 |
| 注册顺序 | 按各域首次出现顺序 | 同左；但**原文里各域是交错的**（29 段），现在整块注册 | 域内顺序逐条保持；跨域先后不动匹配（find-my-way 静态优先），由 `accept-route-split` 的 144 条快照 + 静态兜底最后一条守 |
| 设置页拆分 | 每页签一文件，AgentsTab 再拆 AgentCard/AgentForm | **16 个文件**（index / shared / 11 页签 / UtilityModelCard / LimitsCards / ChatEditPanel）；**AgentsTab 仍整块 874 行** | AgentsTab 内部是单个 854 行函数，再拆要动 JSX 结构 —— 本轮「只搬不改」，留到 R1.5 或 R2 |
| 按路径读源码的断言 | 改成读目录树 | 15 套（7 读路由、8 读设置页）改 `scripts/lib/source.mjs`；其中 `accept-ui-tab` 的分块正则放宽到 `export (async) function` | 声明形式变了（加了 `export`），不是断言变弱 |
| 残渣连续计数 | 计数 + 阈值告警 | `core/residue.ts` 加 `streakAfter` / `RESIDUE_ALERT_STREAK=3`；`turn.ts` 按 `chatId:agentId` 记进程内 Map；`body.tool_residue` 带 `streak` / `alert` | 断言从 23 项扩到 **34 项**（S1~S11），比原计划的多做了「正常回复后重置」与「纯函数不吃负数」 |
| `wait` 实测 | 60/120/240 各测一次 | `scripts/probe-wait-cap.mjs`：实测 **1s→1.2s、3s→3.25s** 回 `timeout`（deadline 逐档生效）+ 源码确认 240 夹取 | 240 跑满要真等 4 分钟，不进快探针；DSH/zcode 工具层两格仍需人工，已写进 KNOWN-ISSUES 二·十九 #4 |
| ★ 评审补测（2026-12-12） | — | 一次性实测 **timeoutSec=120**：挂满 **120273ms**、HTTP 200、`reason=timeout`（没在第 60 秒被掐）；脚本 `scripts/probe-wait-long.mjs` | 由第三方评审「只测到 3 秒 = 假结项」触发；Node 的 `requestTimeout` 默认 300s，240 档在结构上不会被它掐（没跑满 240） |
| 残渣审计行 | 阈值那一响 `console.warn` + `core/audit.ts` 记一行 | 实际**只写了 `console.warn`** | `core/audit.ts` 只有读侧（`readAuditTail` / `queryAudit`），没有通用写入口；「记一行」要先加 writer。改成：本版只留 warn，审计行并入 R2 残渣线一起做 |
| 新增套件 | `accept-route-split` / `accept-settings-split` | 44 项 / 24 项，均已登记 `scripts/lib/suites.mjs` | — |
| 发布区跨进程锁 | 只登记 KNOWN-ISSUES | 已登记（二·十九 #1） | — |
