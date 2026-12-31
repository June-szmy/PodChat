# PLAN：v1.22.8 设置页按 9 页定版重分类（含「插件」主从布局）

> 基线：v1.22.7 / schema v16 / 172 套 5,388 项全绿（0 schema 变更，0 后端 API 变更，0 新增 npm 依赖）
> 状态：已评审定稿（v3 · 3 轮 3/3 全员「能」，待六月回「开工」）
> 前置依据：docs/reviews/REVIEW-20261231-ux-polish-and-settings.md（2026-12-31 14:12 六月拍板排期与 9 页定版）
> 六月原话：「继续1.22.8吧」（及 2026-12-31 14:12 六月拍板的 9 页重分类定版）
> by 知鱼 · 生成于 2026-12-31

---

## 0. 本轮要解决的事项（与非目标）

目标版本：**v1.22.8**（纯前端改造：**0 schema 变更**、**0 后端 API 变更**、**0 新增 npm 依赖**，后端 `routes-snapshot.json` 零变动）。

| # | 事项 | 类别 | 核心落点（唯一结构、状态口径与契约集中见 §2） |
|---|---|---|---|
| 1 | 顶层导航 14 页收口为 9 页定版 | 核心 `#8` | `settings/shared.tsx` `Tab` 联合类型收敛为 9 个 key、`settings/index.tsx` 更新导航数组与分支渲染；保持 `initialTab?: Tab` 与 `useEffect([initialTab])` 契约，不破坏 `ChatView.tsx:420` `onOpenSettings('rules')` |
| 2 | 4 组融合页重组与惰性保活挂载 | 核心 `#8` | `settings/shared.tsx` 抽取共用轻量 `<SubTabs />`；① 个人与外观（`ProfileTab` + `UiTab` 上下分节）；② 会话与表情（二级子 Tab 惰性首次挂载 + 隐藏保活 `ChatsTab` / `StickersTab`）；④ Agent 与记忆（`AgentsTab` 显式挂载 `CoreLimitsCard` + `MemoryCards.tsx` 导出的 `AutoSummaryCard` / `ReflectCard` + 受控默认收起折叠限额）；⑤ 连接与网络（`NetworkTab.tsx` 含 `ProvidersTab` / `ExternalTab` / 同文件 `OutboundNetworkCard` 与迁入的 `LanSection`）；⑦ 数据（瘦身 `DataTab` + `SharedTab`）；⑨ 安全（瘦身 `SecurityTab`） |
| 3 | 「插件」页主从布局、请求代次防竞态与可扩展注册表 | 核心 `#8` | 新建零 React/DOM 依赖纯模块 `apps/web/src/lib/settingsPlugins.ts`（注册表 `SETTINGS_PLUGINS`、搜索过滤 `filterPlugins`、判别联合契约 `derivePluginStatus`、按 `PluginId` 独立维护单调 `reqSeq` 的请求代次状态机）与容器 `PluginsTab.tsx`；左栏搜索框 + 状态圆点列表（识图 / 生图 / 视频理解 / 联网搜索），右侧采用惰性首次挂载 + 隐藏保活且**字面量 JSX 挂载**；4 个叶组件仅新增 `onSaved?: () => void` 由父层单路重拉并监听 `store.locked`；从 `VisionTab.tsx` 剥离 `<ImageGenCard />` 与 `<VideoCard />` |
| 4 | 既有历史测试契约同步 + 新增 `v1.22.8` 验收套 | 核心 `#8` | 同步 `scripts/fixtures/settings-decls.json`（56 → 66 项精确核算）及 5 套强绑定旧 14 页结构的历史 `accept-*` 脚本（含 `accept-video.mjs:2662` 升级为双向精确集合相等校验）；新增 `scripts/accept-v1228-settings-reorg.mjs`（T1~T9）挂入 `scripts/lib/suites.mjs`（总套数 172 → 173） |
| 5 | 死代码清理与全仓旧 Tab 路径引导文案同步 | 附带快修（免评） | 清理 `SecurityTab.tsx:33-34, 91-93` 未使用的 `chatLayout`/`saveChatLayout`；同步全仓 7 处仍写旧页签路径的中文提示文案（见 §2.4） |

### 非目标（本轮不做）

1. **不动 `v1.22.9` 动态 GIF 抽帧理解（`#3b`）**：按 2026-12-31 14:12 排期归属下一版本。
2. **0 后端代码与接口变更**：不动 `apps/server/` 任何路由、不改 `/api/bootstrap` 返回结构、不碰 `routes-snapshot.json` 与 `schema.sql`。
3. **不改设置弹窗壳行为与持久化键**：不改拖拽、缩放、最大化、遮罩关闭、`SETTINGS_SIZE_KEY`（`podchat.settings.size`），且**不新增任何 `localStorage` 键**（守卫 `accept-floatpos.mjs:161-163`）。
4. **不新增任何插件能力或后端配置项**：插件页仅收纳现有 4 项（识图 / 生图 / 视频理解 / 联网搜索）并预留声明式扩展结构，不造空壳第 5 插件。
5. **不改各设置项的业务逻辑、保存接口与默认值**：所有表单字段的读写 API、校验与保存语义 100% 沿用现状。

---

## 1. 现状、病灶与强耦合红线

### 1.1 现状与核心病灶

1. **顶层页签膨胀至 14 项，导航与认知割裂**
   - `apps/web/src/components/settings/shared.tsx:14` 当前 `Tab` 联合类型含 14 个 key：`'profile' | 'providers' | 'agents' | 'external' | 'chats' | 'ui' | 'rules' | 'stickers' | 'shared' | 'vision' | 'search' | 'cost' | 'data' | 'security'`。
   - 同主题配置被拆散在多个不相邻页签：如「我」与「界面」分离；记忆相关三件套散落在三处——核心记忆上限在 `AgentsTab.tsx`（`<CoreLimitsCard />`）、自动摘要在 `DataTab.tsx:120-144`、反思开关在 `SecurityTab.tsx:28, 77-89`；网络相关散落在三处——供应商/单商代理在 `ProvidersTab.tsx`、外部通道在 `ExternalTab.tsx`、全局出站代理与 LAN 开关/令牌挤在 `SecurityTab.tsx:30-32, 47-75`；多模态/工具能力里，生图（`ImageGenCard`）和视频理解（`VideoCard`）硬塞在 `VisionTab.tsx:303-304`，而联网搜索独立成 `SearchTab.tsx`。
2. **后台限额与工具预算平铺在 `AgentsTab` 顶部，首屏噪点高**
   - `AgentsTab.tsx` 顶部直接挂载 `GlobalLimitsCard`、`ToolBudgetCard`、`UtilityModelCard` 与 `CoreLimitsCard`，其中低频限额与高频 Agent 档案混排；进入即并发拉取多组限额配置。
3. **跨文件硬编码的旧页签路径文案与历史死代码**
   - 全仓 7 处用户可见引导文案仍引用旧页签名称（如 `设置 → 安全` 指引 LAN 令牌、`设置 → 表情`、`设置 → 会话` 等，详列于 §2.4）。
   - `SecurityTab.tsx:33-34, 91-93` 残留未使用的 `chatLayout` / `setChatLayout` / `saveChatLayout` 死代码（实际界面布局设置早已迁至 `UiTab.tsx`）。

### 1.2 现有 14 页 → 9 页完整迁移映射表（100% 落位核对）

| 原 14 页（旧 key / 名称） | 原文件与关键内容 | 新 9 页归属（新 key / 名称） | 迁移方式 |
|---|---|---|---|
| `profile` 我 | `ProfileTab.tsx`（头像/昵称/自述） | `profile` **个人与外观** | 上半节直接挂载 `<ProfileTab />` |
| `ui` 界面 | `UiTab.tsx`（主题/字号/列表布局/工具卡模式等） | `profile` **个人与外观** | 下半节直接挂载 `<UiTab />` |
| `chats` 会话 | `ChatsTab.tsx` + `ChatEditPanel.tsx` | `chats` **会话与表情** | 二级子 Tab「会话」惰性首次挂载 + 隐藏保活 `<ChatsTab />` |
| `stickers` 表情 | `../StickerTab.tsx`（`StickersTab`） | `chats` **会话与表情** | 二级子 Tab「表情」惰性首次挂载 + 隐藏保活 `<StickersTab />` |
| `rules` 群规则 | `RulesTab.tsx` | `rules` **群聊规则** | 整页原样保留（零动 `v1.22.7` 改动） |
| `agents` Agent | `AgentsTab.tsx` + `CoreLimitsCard` + `GlobalLimitsCard` + `ToolBudgetCard` + `UtilityModelCard` | `agents` **Agent 与记忆** | 保留 Agent 档案 + 记忆三件套 + 折叠限额（含原 `DataTab` 自动摘要卡、`SecurityTab` 反思卡） |
| `providers` 供应商 | `ProvidersTab.tsx` + `ProxyFields.tsx` | `network` **连接与网络** | 子区「供应商与模型」 |
| `external` 外部通道 | `../ExternalTab.tsx` | `network` **连接与网络** | 子区「外部通道」 |
| `vision` 识图 | `VisionTab.tsx`（原内嵌 `ImageGenCard` + `VideoCard`） | `plugins` **插件** | 拆分为独立 3 项：识图（剥离后 `VisionTab`）/ 生图（`ImageGenCard`）/ 视频理解（`VideoCard`） |
| `search` 搜索 | `SearchTab.tsx` | `plugins` **插件** | 插件第 4 项：联网搜索（`SearchTab`） |
| `data` 数据 | `DataTab.tsx`（备份/导出+单段立即摘要/PDF 缓存/文件审计；原含自动摘要卡） | `data` **数据** | 迁出自动摘要卡至 `agents`；保留单段「立即摘要」与其余全部数据运维能力 |
| `shared` 共享区 | `../SharedTab.tsx`（共享区/发布区/额外只读挂载区） | `data` **数据** | 合并入「数据」页 |
| `cost` 成本 | `CostTab.tsx` + `DailyBudgetCard.tsx`（含币种 `¥/$`、汇率、2 步清空账本） | `cost` **花费与预算** | 整页原样保留，仅页签改名「花费与预算」 |
| `security` 安全 | `SecurityTab.tsx`（原含凭据锁/空闲锁/改口令 + 反思 + 全局代理 + LAN） | `security` **安全** | 迁出反思至 `agents`、迁出全局代理与 LAN 至 `network`；只留锁状态/立即锁定 + 空闲自动锁 + 改口令 |

### 1.3 漏网附属项逐一确认（核查无遗漏）

1. **`LimitsCards.tsx:99-114` 后台调用 temperature 开关**：属于 `GlobalLimitsCard` 内部控件（「后台调用（门控 / 摘要 / 反思）发送 temperature」，`api.setBackgroundTemperature`），随 `GlobalLimitsCard` 整体迁入 **④ Agent 与记忆** 的折叠限额区，不拆离。
2. **`DataTab.tsx:120-144` 与 `:169-171` 摘要控件的双归属**：
   - 全局「自动摘要」开关（`api.summaryAuto` / `api.setSummaryAuto`）与当前会话三态 `summary_mode`（`inherit` / `on` / `off`）属于记忆策略配置 → 抽为独立卡片迁入 **④ Agent 与记忆** 的记忆三件套。
   - 会话导出卡片内的单段「立即摘要」按钮（`api.summarize(s.id)`，`DataTab.tsx:169-171`）与单段导出（`md/jsonl/html`）强绑定 → **留在 ⑦ 数据**，不拆走（同时自然满足 `accept-ui-layout.mjs:204`）。
3. **`CostTab.tsx:317-360` 币种、汇率与账本清空**：`¥/$` 切换、`api.setFx` 与 2 步清空账本留在 **⑧ 花费与预算**。
4. **`SecurityTab.tsx:33-34, 91-93` 死代码**：`chatLayout` / `setChatLayout` / `saveChatLayout` 未在 JSX 中使用，随本轮附带快修删除。
5. **桌面壳 / 快捷键 / 提示音 / 草稿清理**：经全仓勘察，设置页中无对应既有 UI，本轮不新增。

### 1.4 强耦合红线（12 套既有 `accept-*` 与 `settings-decls.json` 基线）

经全仓检索 `scripts/accept-*.mjs` 与 `scripts/check-*.mjs`（后者 0 命中），共识别 **12 套**对 `settings/` 有直接断言的既有脚本（5 套必改 + 7 套零改动保绿）：

| 类别 | 脚本 / 基线文件 | 关键耦合位置与硬约束 | 本轮处理策略 |
|---|---|---|---|
| **基线清单** | `scripts/fixtures/settings-decls.json` | 仅统计 `apps/web/src/components/settings/*.tsx` 一级直属文件的顶层声明（当前 56 项，不含 `agents/`、`providers/` 子目录） | 按最终新增/迁移声明精确同步至 **66 项**（见 §2.1），并与 4 处引用脚本保持双向一致 |
| **必改（旧 14 页绑定）** | `scripts/accept-settings-split.mjs` | `:45-153` 断言 11 个旧 `*Tab` 名、`branches.length >= 11`、`['ui','界面']` 紧跟 `['chats','会话']`、`index.tsx` 直接渲染 `<ExternalTab`/`<StickersTab`/`<SharedTab`、import `>= 8` 个 `./X.tsx`、删 `{tab === 'ui' && <UiTab />}` 变异测试 | 同步升级为 9 页新结构断言（详见 §2.3） |
| **必改（旧 `ui` 页签）** | `scripts/accept-ui-tab.mjs` | `:58-61` 断言 `['ui', '界面']`、`type Tab` 含 `'ui'`、`index.tsx` 含 `{tab === 'ui' && <UiTab />}` | 同步改为断言 `profile` 个人与外观页挂载 `<UiTab />`（详见 §2.3） |
| **必改（旧 `external` 页签）** | `scripts/accept-external.mjs` | `:326` 断言 `tab === 'external' && <ExternalTab` | 同步改为断言 `NetworkTab`（或 `network` 分支）挂载 `<ExternalTab` |
| **必改（旧 `VisionTab` 内嵌）** | `scripts/accept-image-gen.mjs` | `:1699-1713` 校验 `settings-decls.json`；`:1716, 1721` 断言 `VisionTab.tsx` 内包含 `<ImageGenCard` | 同步改为断言 `PluginsTab.tsx` 字面量挂载 `<ImageGenCard` |
| **必改（旧 `VisionTab` 内嵌 + 硬编码 56）** | `scripts/accept-video.mjs` | `:2639-2640` 断言 `VisionTab.tsx` import/挂载 `<VideoCard`；`:2662` 硬编码 `decls.total === 56` | 同步改为断言 `PluginsTab.tsx` import/字面量挂载 `<VideoCard`，并将 `:2662` 升级为与 `settings-decls.json` **双向精确集合相等 + 单文件无重名校验 + 必含 `VideoCard`** |
| **保绿（零改动）** | `scripts/accept-v1227-group-rhythm.mjs` | `:1142-1146` 正则强检 `settings/index.tsx` 含 `initialTab?: Tab` 与 `useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab]);` | 严格保持原签名与 `useEffect` 写法 |
| **保绿（零改动）** | `scripts/accept-v1141-hygiene.mjs` | `:56-83` 强检 `AgentsTab.tsx <= 500` 行（当前 451 行，仅余 49 行！） | 将记忆三件套/折叠限额封装到独立组件或由外层容器拼装，确保 `AgentsTab.tsx` 始终 `<= 500` 行 |
| **保绿（零改动）** | `scripts/accept-l3-memory-reorg.mjs` | `:836` 断言 `AgentsTab.tsx` 包含 `<CoreLimitsCard`；`:855-860` 校验 `settings-decls.json` | 保持 `<CoreLimitsCard` 在 `AgentsTab.tsx` 中挂载 |
| **保绿（零改动）** | `scripts/accept-floatpos.mjs` | `:161-163` 断言 `settings/` 下 `localStorage.*` 只允许使用 `SETTINGS_SIZE_KEY` | 绝不新增任何 `localStorage` 读写（不持久化上次打开的 Tab / 子 Tab / 插件选中项） |
| **保绿（零改动）** | `scripts/accept-cost-fx.mjs` | `:262-269` 断言 `settings/` 中出现的每个 `styles.<camelCase>` 必须在 `Settings.module.css` 中定义 | 所有新增样式类统一用 `camelCase` 并在 `Settings.module.css` 完整定义，零悬空引用 |
| **保绿（零改动）** | `scripts/accept-mobile-layout.mjs` & `scripts/accept-ui-layout.mjs` | `accept-mobile-layout.mjs:76-77, 99-102` 限制 `100vh` 总数 `<= 2` 且用户可见文案无版本号；`accept-ui-layout.mjs:110-209` 扫 `settingsTabs()` 整棵树检查表格/摘要/群规则/尺寸把手 | 新增高度一律用 `dvh` 不用裸 `100vh`；所有迁移卡片仍保留在 `settings/` 目录树内使 `settingsTabs()` 100% 命中 |

---

## 2. 方案（唯一事实源）

### 2.1 顶层 9 页契约与 Tab 类型

1. **`apps/web/src/components/settings/shared.tsx`（9 页 `Tab` 类型 + 共用轻量 `SubTabs` 组件）**：
   ```ts
   export type Tab =
     | 'profile'   // 1. 个人与外观
     | 'chats'     // 2. 会话与表情
     | 'rules'     // 3. 群聊规则
     | 'agents'    // 4. Agent 与记忆
     | 'network'   // 5. 连接与网络
     | 'plugins'   // 6. 插件
     | 'data'      // 7. 数据
     | 'cost'      // 8. 花费与预算
     | 'security'; // 9. 安全

   export interface SubTabItem<K extends string> {
     key: K;
     label: string;
   }

   export function SubTabs<K extends string>(props: {
     items: readonly SubTabItem<K>[];
     active: K;
     onChange: (key: K) => void;
     ariaLabel?: string;
   }): JSX.Element; // 渲染 role="tablist" + role="tab" + aria-selected
   ```
   - `SubTabs` 供「会话与表情」、「连接与网络」（D2=A）、「数据」（D4=A）三处复用，绝不造三份重复子 Tab 代码。
2. **`apps/web/src/components/settings/index.tsx`**：
   - `TABS` 常量按上述 9 页顺序定义标签文案：
     1. `['profile', '个人与外观']`
     2. `['chats', '会话与表情']`
     3. `['rules', '群聊规则']`
     4. `['agents', 'Agent 与记忆']`
     5. `['network', '连接与网络']`
     6. `['plugins', '插件']`
     7. `['data', '数据']`
     8. `['cost', '花费与预算']`
     9. `['security', '安全']`
   - **严格保留** `initialTab?: Tab` 参数、默认 `useState<Tab>(initialTab ?? 'profile')` 及 `useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab]);`，确保 `ChatView.tsx:420` `onOpenSettings('rules')` 与 `accept-v1227-group-rhythm.mjs:1142-1146` 100% 兼容。
   - **挂载生命周期策略（顶层 vs 页内）**：
     - **顶层 9 页切换**：继续沿用既有条件渲染 `{tab === '...' && <... />}`（与 v1.22.7 14 页一致，保住 `accept-settings-split` 分支结构，且切换顶层大类再回来可重新获取最新服务端数据）。
     - **页内二级子 Tab 与「插件」主从右侧详情**：统一采用 **「惰性首次挂载 + 隐藏保活（Lazy Mount + Keep-Alive）」**——维护 `mounted: Set<K>`（初始仅含默认选中项），未访问过的子面板不挂载（**首屏 0 多余请求**）；已访问但当前未选中的子面板保持挂载，外层容器以 `hidden` / CSS `.hiddenPane` 隐藏，来回切换瞄一眼 **0 丢失未保存草稿**。经代码实查，涉及的 10 个子面板组件（`VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab`、`ChatsTab`、`StickerTab`、`ProvidersTab`、`ExternalTab`、`DataTab`、`SharedTab`）均 **0 `setInterval`、0 全局 `window/document.addEventListener`**，且 `ProvidersTab` 仅读 `getProxyConfig().providers` 与 `OutboundNetworkCard` 编辑的 `global` 互不冲突，保活零副作用。
   - **组件落点、文件头与声明基线（56 → 66 项精确核算）**：
     - 保留现有全部叶组件文件名与导出名（`ProfileTab`、`UiTab`、`ChatsTab`、`RulesTab`、`AgentsTab`、`LimitsCards`、`UtilityModelCard`、`ProvidersTab`、`ProxyFields`、`VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab`、`CostTab`、`DailyBudgetCard`、`DataTab`、`SecurityTab`，以及上级目录 `ExternalTab`、`StickerTab`、`SharedTab`）。
     - 新增/迁移文件全部位于 `apps/web/src/components/settings/`，均带 `Created by Zhili` / `Executive Produced by June` 文件头、单文件 `<= 900` 行（`AgentsTab.tsx <= 500` 行）、新增 CSS 类一律用 `camelCase` 并同步定义于 `Settings.module.css`、不使用裸 `100vh`（改用 `dvh`），且**所有新增 `settings/*.tsx` 禁止出现未登记的非 export 顶层 `const/type/function`**（组件专用常量放函数体内或 `apps/web/src/lib/settingsPlugins.ts`）：
       - `shared.tsx`：新增 `SubTabItem`（interface）、`SubTabs`（function） **[+2]**
       - `ProfileAppearanceTab.tsx`：新增 `ProfileAppearanceTab`（function，组合 `ProfileTab` + `UiTab`） **[+1]**
       - `ChatsStickersTab.tsx`：新增 `ChatsStickersTab`（function，复用 `SubTabs` 惰性保活组合 `ChatsTab` + `StickersTab`） **[+1]**
       - `MemoryCards.tsx`：新增 `AutoSummaryCard`（function，自 `DataTab` 迁出）、`ReflectCard`（function，自 `SecurityTab` 迁出） **[+2]**
       - `NetworkTab.tsx`：新增 `NetworkTab`（function）、`OutboundNetworkCard`（function），并承接自 `SecurityTab.tsx:297-458` 迁入的 `LanSection`（**不另建独立文件**，全文件 3 声明约 ~270 行；`LanSection` 跨文件迁移净增 0） **[+2]**
       - `PluginsTab.tsx`：新增 `PluginsTab`（function，主从布局容器，接入 `apps/web/src/lib/settingsPlugins.ts`） **[+1]**
       - `DataStorageTab.tsx`：新增 `DataStorageTab`（function，组合瘦身后的 `DataTab` + `SharedTab`） **[+1]**
     - 精确同步 `scripts/fixtures/settings-decls.json`：`56（原全部保留，`LanSection` 仅迁至 `NetworkTab.tsx`）+ 10 = 66` 项。

### 2.2 逐页内部布局与组件挂载设计

#### ① 个人与外观（`profile` · `ProfileAppearanceTab.tsx`）
- 上下分节直接渲染 `<ProfileTab />` 与 `<UiTab />`（中间以 `.sectionDivider` 或明确分节标题区隔）。
- **保持既有独立保存路径零改动**：`ProfileTab` 仍走 `api.saveUserProfile` / `api.uploadUserAvatar`（昵称/头像/自述），`UiTab` 仍走两条独立路径——`store.savePrefs`（主题/私聊自动弹卡/工具卡显示方式）与 `store.setChatLayout`（左栏分类方式），绝不合并表单提交（守卫 `accept-ui-tab.mjs:75-78`）。

#### ② 会话与表情（`chats` · `ChatsStickersTab.tsx`）
- 顶部复用 `shared.tsx` 的 `<SubTabs>` 渲染二级子 Tab 条：`会话`（默认） / `表情`。
- **惰性首次挂载 + 隐藏保活**：初始仅挂载 `ChatsTab`，首次切到「表情」后挂载 `StickersTab`，切换时以 `hidden` / `.hiddenPane` 隐藏未选中面板，避免首屏同时拉两份数据且来回切换不丢未保存草稿。

#### ③ 群聊规则（`rules` · `RulesTab.tsx`）
- 整页直接挂载 `<RulesTab />`，**零修改** `v1.22.7` 已落地的预设芯片、基础区、折叠高级区与 `dirtyKeys` 增量提交逻辑。

#### ④ Agent 与记忆（`agents` · `AgentsTab.tsx` + `MemoryCards.tsx`）
- **构成三块**：
  1. **Agent 档案区**：现有左侧 Agent 列表 + 右侧 `AgentProfileForm` + `AgentModelTierCards`（零破坏高档/省电档两栏顺序，守卫 `accept-ui-layout.mjs:142-157`）。
  2. **记忆三件套**（`MemoryCards.tsx` 定义并导出 `AutoSummaryCard`、`ReflectCard`，由 `AgentsTab.tsx` 从 `./MemoryCards.tsx` 导入并在 JSX 中显式挂载）：
     - `<CoreLimitsCard />`（继续直接挂载于 `AgentsTab.tsx`，确保 `accept-l3-memory-reorg.mjs:836` 零改动通过）
     - `<AutoSummaryCard />`（自 `DataTab.tsx:120-144` 迁出，含全局自动摘要开关 `api.summaryAuto/setSummaryAuto` + 当前会话三态 `summary_mode`）
     - `<ReflectCard />`（自 `SecurityTab.tsx:28, 77-89` 迁出，含自动反思全局开关 `api.reflectEnabled/setReflectEnabled`）
  3. **折叠限额区**：使用既有受控 `<CollapsibleSection id="agent-limits" title="全局限额与后台模型" open={limitsOpen} onToggle={() => setLimitsOpen((v) => !v)}>`（初始 `useState(false)`，默认收起）包裹 `<GlobalLimitsCard />`（含后台调用 temperature 开关 `LimitsCards.tsx:99-114`）+ `<ToolBudgetCard />` + `<UtilityModelCard />`。因 `CollapsibleSection.tsx:67` 折叠时卸载子节点，可实现进入「Agent 与记忆」页时**首屏 0 限额/后台模型请求**，点击展开后按需加载。
- **行数红线守卫**：`AgentsTab.tsx` 当前 451 行，仅需导入并显式挂载 `<AutoSummaryCard />`、`<ReflectCard />` 与受控 `<CollapsibleSection id="agent-limits" ...>`，预计总行数 ~465 行，稳守 `<= 500` 行红线（`accept-v1141-hygiene.mjs:56-83`）。
- **页内排列顺序（供拍板 D1）**：
  - **方案 A（默认推荐：高频在上）**：`Agent 档案区` → `记忆三件套（核心记忆上限 / 自动摘要 / 反思）` → `折叠限额区（默认收起）`。日常改人设/换模型一进页即可见，不被顶部长卡片推到屏外。
  - **方案 B（全局在上）**：沿用旧顺序 `记忆三件套` → `折叠限额区` → `Agent 档案区`。

#### ⑤ 连接与网络（`network` · `NetworkTab.tsx`）
- 收纳三块能力：① **供应商与模型**（`<ProvidersTab />`，含 Ollama 与单商代理）；② **外部通道**（`<ExternalTab />`）；③ **出站代理与局域网**（`NetworkTab.tsx` 内同文件定义的 `<OutboundNetworkCard />`，含全局出站代理 `ProxyFields` 与迁入的 `<LanSection />`）。
- **唯一声明落点**：原 `SecurityTab.tsx:297-458` 导出的 `LanSection` 直接迁入 `NetworkTab.tsx`（**不另建独立文件**），`NetworkTab.tsx` 顶层仅导出 `NetworkTab`、`OutboundNetworkCard`、`LanSection` 三个声明（全文件 ~270 行，远低于 900 行红线）。
- **页内组织方式（供拍板 D2）**：
  - **方案 A（默认推荐：复用 `<SubTabs>` 的 3 枚二级子 Tab + 惰性首次挂载与隐藏保活）**：`供应商与模型`（默认） / `外部通道` / `代理与局域网`。优点：① 首屏仅挂载「供应商与模型」，消灭三块同屏挂载导致的 ~6 路并发与重复 `api.getProxyConfig()`；② 切子 Tab 隐藏保活不丢未保存草稿，滚轴焦点最干净。
  - **方案 B（同页分区 + 折叠）**：`供应商与模型` 默认展开，`外部通道` 与 `代理与局域网` 装入受控默认收起的 `<CollapsibleSection>`（初始 `open=false`）。同样避免首屏并发，但三者共享长页纵向滚轴。

#### ⑥ 插件（`plugins` · `PluginsTab.tsx` + `apps/web/src/lib/settingsPlugins.ts`）

##### 1) 声明式纯模块 `apps/web/src/lib/settingsPlugins.ts`（零 React / DOM 依赖，Node 验收脚本可直接 `import`）

```ts
export type PluginId = 'vision' | 'imagegen' | 'video' | 'search';
export type PluginDotState = 'active' | 'warning' | 'off' | 'error';

export interface PluginStatusSummary {
  state: PluginDotState;
  label: string;   // 简短状态文案，供左栏副文案 / aria-label / tooltip
}

export interface SettingsPluginMeta {
  id: PluginId;
  name: string;
  desc: string;
  keywords: readonly string[]; // 支持中英文及常用别名搜索
}

/** 严格对齐 apps/web/src/lib/api.ts 响应形状的判别联合契约 */
export interface VisionPluginPayload {
  config?: { mode?: string } | null;
  ready?: boolean;
}
export interface ImageGenPluginPayload {
  config?: { enabled?: boolean } | null;
  ready?: boolean;
  vaultLocked?: boolean;
}
export interface VideoPluginPayload {
  config?: { mode?: string } | null;
  ready?: boolean;
  vaultLocked?: boolean;
}
export interface SearchPluginPayload {
  config?: { enabled?: boolean; fetchMode?: string } | null;
  searchReady?: boolean;
  fetchReady?: boolean;
}

export type PluginStatusInput =
  | { id: 'vision';   ok: true; data: VisionPluginPayload }
  | { id: 'imagegen'; ok: true; data: ImageGenPluginPayload }
  | { id: 'video';    ok: true; data: VideoPluginPayload }
  | { id: 'search';   ok: true; data: SearchPluginPayload }
  | { id: PluginId;   ok: false; error?: string };

export const SETTINGS_PLUGINS: readonly SettingsPluginMeta[] = [
  { id: 'vision',   name: '识图',     desc: '让模型看懂图片与截图',       keywords: ['vision', 'vlm', 'ocr', 'image', '图片', '视觉', '看图', '截图', 'gif'] },
  { id: 'imagegen', name: '生图',     desc: '对话中调用模型生成图片',     keywords: ['imagegen', 'image-gen', 'draw', '画图', '绘图', '作图', '生成图片'] },
  { id: 'video',    name: '视频理解', desc: '关键帧抽帧与视频内容分析',   keywords: ['video', 'clip', 'keyframe', '视频', '抽帧', '动图', 'gif'] },
  { id: 'search',   name: '联网搜索', desc: '实时网页搜索与本地页面抓取', keywords: ['search', 'web', 'fetch', '联网', '搜索', '网页', '抓取'] },
];

/** 按 PluginId 独立维护单调请求序号的纯状态机（根治初始慢 GET 覆盖新保存） */
export interface PluginStatusStore {
  reqSeq: Record<PluginId, number>;
  status: Partial<Record<PluginId, PluginStatusSummary>>;
}
export function createPluginStatusStore(): PluginStatusStore;
export function beginPluginRequest(store: PluginStatusStore, id: PluginId): { store: PluginStatusStore; reqId: number };
export function applyPluginResponse(
  store: PluginStatusStore,
  id: PluginId,
  reqId: number,
  input: PluginStatusInput,
): { store: PluginStatusStore; applied: boolean };
```

- **搜索过滤纯函数 `filterPlugins(plugins, query)`**：
  - `query.trim().toLowerCase()` 为空时原样返回全部插件；
  - 支持空格分词 AND 匹配（每个词命中 `name` / `desc` / `id` / 任一 `keywords` 的大小写不敏感子串即命中）。
- **四插件真实状态判定纯函数 `derivePluginStatus(input: PluginStatusInput)`（严格对齐已核实后端真值表，禁止误判 `self` 档与缺失字段！）**：

| 插件 | 后端真源（已核实） | `off`（实心灰点） | `active`（绿点） | `warning`（琥珀点） | `error`（虚线/空心灰环） |
|---|---|---|---|---|---|
| **识图** `vision` | `GET /api/vision`（`apps/server/src/core/vision.ts:187` `visionReady`） | `config == null`、`mode === 'off'`、缺 `mode` 或未知 `mode`（「已关闭」） | ① `mode === 'self'`（「模型直传」，**注意后端 `visionReady` 对 `self` 返回 `false`，前端绝不可误判为警告！**）；② `(mode === 'vlm' \|\| mode === 'both') && ready === true`（「已就绪」） | `(mode === 'vlm' \|\| mode === 'both') && !ready`（「需配识图模型」） | `ok === false`（「状态获取失败」） |
| **生图** `imagegen` | `GET /api/image-gen`（`apps/server/src/core/imagegen.ts:439` `imageGenStatus`） | `config == null` 或 `!config.enabled`（「已关闭」） | `config.enabled && ready === true`（「已就绪」） | `config.enabled && !ready`（`vaultLocked ? '凭据库锁定' : '需配可用候选'`） | `ok === false`（「状态获取失败」） |
| **视频理解** `video` | `GET /api/video`（`apps/server/src/core/video.ts:293` `videoVlmStatus`） | `config == null`、`mode === 'off'`、缺 `mode` 或未知 `mode`（「已关闭」） | ① `mode === 'self'`（「模型直传」，**同样后端 `ready` 为 `false`，绝不可误判！**）；② `(mode === 'vlm' \|\| mode === 'both') && ready === true`（「已就绪」） | `(mode === 'vlm' \|\| mode === 'both') && !ready`（`vaultLocked ? '凭据库锁定' : '需配视频模型'`） | `ok === false`（「状态获取失败」） |
| **联网搜索** `search` | `GET /api/search`（`apps/server/src/api/routes/chats.ts:978`） | `config == null` 或 `!config.enabled`（「已关闭」） | `config.enabled && searchReady === true`（「已就绪」） | `config.enabled && !searchReady`：`config.fetchMode === 'local' && fetchReady` →「仅本地抓取就绪」；否则 →「需配搜索供应商」 | `ok === false`（「状态获取失败」） |

- **缺失字段与 `error`/`off` 视觉区分规则**：
  - 任意 `ok: true` 响应若 `data.config` 为空/缺失、或 `mode` 不在 `'off' | 'self' | 'vlm' | 'both'` 集合内，均确定性兜底为 `{ state: 'off', label: '已关闭' }`，绝不误亮绿灯或抛错。
  - 左栏每项直接展示简短状态副文案 `status.label`，同时附 `title={status.label}` 与 `aria-label`；`error` 状态使用独立样式类 `.pluginDotError`（虚线/空心灰环）与 `off` 实心灰点视觉区分，并在同级操作位渲染显式重试按钮（详定于下方 §2.2 ⑥-2）。
- **圆点呈现口径（供拍板 D3）**：
  - **方案 A（默认推荐：三态色点 + `.pluginDotError` 区分）**：绿点 `active`（真正可用）/ 琥珀点 `warning`（已开但缺配置或凭据库锁）/ 实心灰点 `off`（已关）/ 虚线空心灰环 `error`（拉取失败，配合副文案与重试）。一眼识别「开了但没配好」的假开启陷阱。
  - **方案 B（二态色点 + `.pluginDotError` 区分）**：仅绿点（已开启，合并 `active` + `warning`）/ 灰点（`off`）/ 灰环（`error`），缺配置提示保留在右侧详情页内。
  - *注*：无论 D3 选 A 或 B，`derivePluginStatus` 始终输出四态 `PluginDotState` 供单测与扩展，仅由渲染层映射圆点 CSS 类。

##### 2) 主从布局、请求代次防竞态与惰性保活挂载
- **进入插件页并发预加载 + 请求代次状态机**：
  - `PluginsTab` 挂载时通过 `beginPluginRequest` 为 4 个插件分别分配 `reqId`，并发执行 `Promise.allSettled([api.vision(), api.getImageGen(), api.getVideo(), api.search()])`（4 个轻量 GET），单路失败独立落为 `{ ok: false }` → `error`，**绝不阻断其他 3 项状态展示或右侧详情页打开**。
  - 任何回包到达时，必须同时满足 `!cancelled && applyPluginResponse` 校验 `reqId === currentSeq[id]` 才落入状态，否则静默丢弃。
- **极轻 `onSaved?: () => void` + 父层单路重拉（彻底消灭慢 GET 旧盖新）**：
  - 实查 `api.saveVision` 不返回 `config`、`api.saveSearch` 不返回 `searchReady`/`fetchReady`，叶组件无法直接拼出完整状态；因此 4 个叶组件仅新增极轻可选回调 **`onSaved?: () => void`**，在以下 **6 处真实保存成功点**调用 `onSaved?.()`：
    1. `VisionTab.tsx:53`（`api.saveVision(patch)`）与 `VisionTab.tsx:72`（`api.saveVision({ mode })`）
    2. `ImageGenCard.tsx:86`（`api.putImageGen(patch)`）与 `ImageGenCard.tsx:130`（`api.putImageGen({ candidates, defaultModelKey })`）
    3. `VideoCard.tsx:48`（`api.saveVideo(patch)`）
    4. `SearchTab.tsx:34`（`api.saveSearch(patch)`）
  - 任一插件触发 `onSaved(id)` 时，父层**立刻调用 `beginPluginRequest(id)` 递增 `reqSeq[id]`**（瞬间作废仍在途的初始慢 GET！）并仅单路重拉该插件的对应轻 GET 更新左侧圆点（统一收口为 `refreshPlugin(id: PluginId)`）。
  - **错误态显式重试契约（`error` 恢复路径）**：左栏每个插件项采用外层 `<div className={styles.pluginItemRow}>` 包裹主选中按钮 `<button type="button" className={styles.pluginItem}>` 与同级条件按钮（**禁止 `<button>` 内嵌套 `<button>`**）：仅当 `status?.state === 'error'` 时，在同级渲染小型 `<button type="button" className={styles.pluginRetryBtn} onClick={() => void refreshPlugin(p.id)}>重试</button>`，点击直接复用 `refreshPlugin(p.id)` 递增 `reqSeq[p.id]` 单路重拉（在途旧失败包晚到会被新代次拒收）；切入该插件右侧详情保存成功后也会触发 `onSaved` → `refreshPlugin(p.id)` 同步恢复。
  - 同步监听 `useStore((s) => s.locked)` 变化：凭据库锁/解锁切换时，父层递增 4 路 `reqSeq` 并发重拉刷新圆点（实时反映生图/视频的「凭据库锁定」与「已就绪」切换）。
- **右侧惰性首次挂载 + 隐藏保活 + 强制字面量 JSX 挂载**：
  - `PluginsTab.tsx` 维护 `mounted: Set<PluginId>`（初始仅含默认选中的 `'vision'`），首次点选某插件时加入 `mounted`，非当前选中项以 `hidden` / `.hiddenPane` 隐藏保活（来回切插件 0 丢失未保存草稿）。
  - **强制字面量 JSX 挂载**（**严禁**使用组件 Map 动态 `<Active />`），确保 `accept-image-gen`、`accept-video` 与 T6 静态契约稳定命中：
    - `mounted.has('vision')` → `<VisionTab onSaved={() => refreshPlugin('vision')} />`
    - `mounted.has('imagegen')` → `<ImageGenCard onSaved={() => refreshPlugin('imagegen')} />`
    - `mounted.has('video')` → `<VideoCard onSaved={() => refreshPlugin('video')} />`
    - `mounted.has('search')` → `<SearchTab onSaved={() => refreshPlugin('search')} />`
- **剥离原 `VisionTab.tsx` 内嵌卡片**：删除 `VisionTab.tsx:303-304` 处的 `<ImageGenCard />` 与 `<VideoCard />` 挂载及对应 import，使「识图」详情页只负责识图自身配置。
- **搜索空态交互**：当 `filterPlugins` 返回空数组时，左栏列表区显示「没有匹配的插件」+「清空搜索」按钮，**右侧详情区保持当前 `selectedId` 对应插件不跳空**，避免误输入字母导致正在编辑的表单卸载丢数据。
- **响应式断点**：
  - 桌面端（`> 640px`）：两栏网格 `.pluginLayout`（左栏固定 `210px`：顶部搜索框 + 纵向插件列表项[名称 + 状态圆点 + 简短状态副文案]；右栏 `1fr` 独立滚动详情区）。
  - 窄屏（`@media (max-width: 640px)`）：切换为单列堆叠——顶部紧凑搜索框 + 横向可滚圆点芯片条（`.pluginList` `flex-direction: row; overflow-x: auto`）+ 下方详情区，风格与现有 `.agentLayout` / `.agentList`（`Settings.module.css:736-768`）保持一致。

#### ⑦ 数据（`data` · `DataStorageTab.tsx`）
- 收纳两块能力：① **备份与审计**（瘦身后的 `<DataTab />`，已迁出自动摘要卡，**保留**备份导出、会话列表含单段「立即摘要」按钮、PDF 抽取缓存与文件审计表）；② **共享与挂载**（`<SharedTab />`，含共享区、发布区与额外只读挂载区）。
- **页内组织方式（供拍板 D4）**：
  - **方案 A（默认推荐：复用 `<SubTabs>` 的 2 枚二级子 Tab + 惰性首次挂载与隐藏保活）**：`备份与审计`（默认） / `共享与挂载`。理由：两块各自都有大表格（文件审计 `DataTable` 与共享区 10 行 `DataTable`），分二级子 Tab 避免同屏双表过长、首屏仅拉「备份与审计」且切回保活不丢筛选状态。
  - **方案 B（同页上下分节，共享区默认收起折叠）**：同页一滚到底，但展开后页面很长。

#### ⑧ 花费与预算（`cost` · `CostTab.tsx` + `DailyBudgetCard.tsx`）
- 整页原样挂载 `<CostTab />`（内含 `<DailyBudgetCard />`、成本面板、人工补账、价目表、币种/汇率与 2 步清空账本），仅顶层页签文案由「成本」改为「花费与预算」。

#### ⑨ 安全（`security` · `SecurityTab.tsx`）
- 瘦身后的 `<SecurityTab />` 仅保留核心安全三项：**凭据库锁定状态与立即锁定/解锁**、**空闲自动锁**、**修改主口令**。
- 原内嵌的反思开关已迁至 ④ Agent 与记忆，全局出站代理与 LAN 开关/令牌已迁至 ⑤ 连接与网络。

---

### 2.3 既有测试契约同步清单

#### 必须同步的 5 套历史脚本 + 1 份声明基线

| 文件 | 需同步的断言 | 同步后目标（仍保持能红真断言） |
|---|---|---|
| `scripts/fixtures/settings-decls.json` | 56 项旧声明基线 | 按 §2.1 精确核算刷新至 **66 项**（保留原 56 项 + 新增 10 个导出声明，其中 `LanSection` 仅自 `SecurityTab.tsx` 迁至 `NetworkTab.tsx`） |
| `scripts/accept-settings-split.mjs` | `:45-153` 11 个旧 `*Tab`、分支数 `>= 11`、`['ui','界面']`、直接挂载 `<ExternalTab`/`<StickersTab`/`<SharedTab`、变异删 `ui` 分支 | 更新为 9 页新 `Tab` 契约：校验 9 个分支、`index.tsx` 挂载 9 个顶层页组件、`ExternalTab`/`StickersTab`/`SharedTab` 由对应容器组件挂载、变异测试改为删除 `{tab === 'plugins' && <PluginsTab />}` 或 `{tab === 'profile' && <ProfileAppearanceTab />}` |
| `scripts/accept-ui-tab.mjs` | `:58-61` 断言 `['ui','界面']`、`type Tab` 含 `'ui'`、`index.tsx` 含 `{tab === 'ui' && <UiTab />}` | 改为断言 `['profile', '个人与外观']`、`ProfileAppearanceTab.tsx` 同时挂载 `<ProfileTab` 与 `<UiTab`（继续保留对 `UiTab.tsx` 内部控件的全部原有断言） |
| `scripts/accept-external.mjs` | `:326` 断言 `index.tsx` 含 `tab === 'external' && <ExternalTab` | 改为断言 `NetworkTab.tsx` 挂载 `<ExternalTab` 且 `index.tsx` 含 `tab === 'network' && <NetworkTab` |
| `scripts/accept-image-gen.mjs` | `:1716, 1721` 断言 `VisionTab.tsx` 含 `<ImageGenCard` | 改为断言 `PluginsTab.tsx` 字面量挂载 `<ImageGenCard` 且 `VisionTab.tsx` 不再内嵌 `<ImageGenCard` |
| `scripts/accept-video.mjs` | `:2639-2640` 断言 `VisionTab.tsx` import/挂载 `<VideoCard`；`:2662` 硬编码 `=== 56` | 改为断言 `PluginsTab.tsx` import/字面量挂载 `<VideoCard`、`VisionTab.tsx` 不再内嵌 `<VideoCard`；`:2662` 升级为对 `settings/*.tsx` 实际扫描结果与 `settings-decls.json` 做**双向精确集合相等 + 单文件无重名唯一性校验 + 必含 `VideoCard`**（与 `accept-settings-split` / `accept-image-gen` 同等强度） |

#### 零改动必须保绿的 7 套脚本
- `scripts/accept-v1227-group-rhythm.mjs`、`scripts/accept-v1141-hygiene.mjs`、`scripts/accept-l3-memory-reorg.mjs`、`scripts/accept-floatpos.mjs`、`scripts/accept-cost-fx.mjs`、`scripts/accept-mobile-layout.mjs`、`scripts/accept-ui-layout.mjs`。

---

### 2.4 附带快修（免评）

1. **清理 `SecurityTab.tsx:33-34, 91-93` 死代码**：移除未使用的 `chatLayout`、`setChatLayout` 与 `saveChatLayout`（同时若 `useStore` 在瘦身后仍被其他状态使用则保留 import，不再使用则一并清理）。
2. **同步全仓 7 处旧 Tab 路径中文引导文案**（经全仓 `code_search` 核查，所有 `scripts/accept-*.mjs` 对以下 7 处中文路径均 **0 断言**，修改零回归风险）：

| # | 文件与行号 | 原文案（旧路径） | 新文案（9 页定版路径） |
|---|---|---|---|
| 1 | `apps/web/src/App.tsx:103` | `设置 → 安全`（局域网访问令牌引导） | `设置 → 连接与网络` |
| 2 | `apps/web/src/App.tsx:135` | `设置 → 安全`（局域网令牌复制引导） | `设置 → 连接与网络` |
| 3 | `apps/web/src/components/StickerPicker.tsx:200` | `设置 → 表情` | `设置 → 会话与表情 → 表情` |
| 4 | `apps/web/src/components/ChatList.tsx:546` | `设置 → 会话` | `设置 → 会话与表情` |
| 5 | `apps/web/src/components/settings/RulesTab.tsx:76` | `先去「会话」页建一个群` | `先去「会话与表情」页建一个群` |
| 6 | `apps/web/src/components/settings/ChatsTab.tsx:112` | `先去 Agent 页建一个` | `先去「Agent 与记忆」页建一个` |
| 7 | `apps/web/src/components/settings/VisionTab.tsx:165` | `先用「供应商」页的「测试」按钮` | `先用「连接与网络」页的「测试」按钮` |

---

## 3. 要评审的问题

1. **「Agent 与记忆」页内纵向排布：高频 Agent 档案在上 vs. 全局记忆/限额在上？**
   - **A（默认推荐）**：`Agent 档案区` → `记忆三件套` → `折叠限额区（默认收起）`。高频改人设/切模型一进页即可操作；`AgentsTab.tsx` 内仍直接挂载 `<CoreLimitsCard />`，稳守 500 行红线与 `accept-l3-memory-reorg.mjs:836`。
   - **B**：沿用旧顺序 `记忆三件套` → `折叠限额区` → `Agent 档案区`。

2. **「连接与网络」页内 3 块（供应商 / 外部通道 / 代理与局域网）：二级子 Tab（复用 `SubTabs` + 惰性首次挂载与隐藏保活）vs. 同页折叠区？**
   - **A（默认推荐，首轮 3/3 一致支持）**：3 枚二级子 Tab（`供应商与模型` / `外部通道` / `代理与局域网`），惰性首次挂载 + 隐藏保活，既避免首屏 6 路并发与重复 `api.getProxyConfig()`，又在来回切换时零丢失未保存草稿。
   - **B**：供应商默认展开，外部通道与代理/LAN 用受控默认收起的 `<CollapsibleSection>` 同页纵向排布。

3. **「插件」页左栏圆点语义：三态色点（绿 / 琥珀 / 灰，另以 `.pluginDotError` 虚线空心灰环与副文案区分 `error`/`off`）vs. 二态色点（绿 / 灰）？**
   - **A（默认推荐，首轮 3/3 一致支持）**：内部固定四态，渲染层三态色点——绿（`active`，含识图/视频 `self` 模型直传）、琥珀（`warning`，已开但缺模型/供应商/凭据库锁定/仅本地抓取就绪）、实心灰（`off`）与虚线空心灰环（`.pluginDotError` 配合状态副文案与点击重试），直观暴露「开关开了但实际未就绪」的配置缺口。
   - **B**：二态色点——仅区分已开启（绿）与已关闭（灰）/ 拉取失败（灰环），缺配置细节仅在右侧详情页提示。

4. **「数据」页内 2 块（备份与审计 / 共享与挂载）：二级子 Tab（复用 `SubTabs` + 惰性首次挂载与隐藏保活）vs. 同页折叠？**
   - **A（默认推荐，首轮 3/3 一致支持）**：2 枚二级子 Tab（`备份与审计` / `共享与挂载`），避免文件审计表与共享区 10 行表同屏双表过长且切回保活不丢筛选态。
   - **B**：同页上下分节，共享区装入受控默认收起的 `<CollapsibleSection>`。

5. **关于 `scripts/accept-video.mjs:2662` 硬编码 `decls.total === 56` 的重构方式**：
   - 本轮将把 `accept-video.mjs:2662` 从脆弱硬编码 `56` 升级为对 `settings/*.tsx` 实际扫描结果与 `scripts/fixtures/settings-decls.json`（66 项）做**双向精确集合相等 + 单文件无重名唯一性校验 + 必含 `VideoCard`**（与 `accept-settings-split.mjs`、`accept-image-gen.mjs` 同等强度），既消除脆弱常数又不削弱任何守卫力度。请第 2 轮评审对账确认。

---

## 4. 待六月拍板

> 以下每条均已给出安全默认值（**首轮 3/3 评审——小咪 / 小白 / 小嘎——一致推荐全 A**）；若六月未单独指定，施工时直接按默认值执行。

| 编号 | 拍板项 | 可选项 | 安全默认值（首轮 3/3 一致推荐） |
|---|---|---|---|
| **D1** | 「Agent 与记忆」页内排列顺序（对应 §3 Q1） | **A**：Agent 档案在上 → 记忆三件套 → 折叠限额 / **B**：记忆三件套 → 折叠限额 → Agent 档案 | **A**（高频操作首屏直达，不被长卡片挤出视口） |
| **D2** | 「连接与网络」页内组织形式（对应 §3 Q2） | **A**：3 枚二级子 Tab（复用 `SubTabs` + 惰性首次挂载与隐藏保活） / **B**：同页折叠区 | **A**（首屏零多余并发、切换零丢草稿、滚轴最干净） |
| **D3** | 「插件」页左栏圆点状态档位（对应 §3 Q3） | **A**：四态内部值、三态色点（绿就绪 / 琥珀缺配置 / 灰关闭）+ `.pluginDotError` 虚线灰环与副文案区分 `error`/`off` / **B**：二态色点（绿开 / 灰关） | **A**（一眼分辨「真就绪」「已开缺配置/锁库」「已关闭」与「拉取失败」） |
| **D4** | 「数据」页内组织形式（对应 §3 Q4） | **A**：2 枚二级子 Tab（复用 `SubTabs` + 惰性首次挂载与隐藏保活） / **B**：同页折叠区 | **A**（两张大 `DataTable` 互不挤占视野且切回保活） |

---

## 5. 实施批次与验收计划

### 5.1 实施批次顺序、每批出口与可砍线

| 批次 | 范围 | 出口标准 | 可砍线 |
|---|---|---|---|
| **Batch 1（插件纯模块 + 共用 `SubTabs` + 卡片解耦）** | 新建 `apps/web/src/lib/settingsPlugins.ts`（注册表、`filterPlugins`、判别联合 `derivePluginStatus`、按 `PluginId` 单调 `reqSeq` 状态机）；在 `shared.tsx` 新增 `SubTabItem`/`SubTabs`；新建 `MemoryCards.tsx`（迁出 `AutoSummaryCard`、`ReflectCard`）；从 `VisionTab.tsx` 剥离 `<ImageGenCard />` / `<VideoCard />`；给 `VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab` 的 6 处保存成功点补可选 `onSaved?: () => void`；清理 `SecurityTab.tsx` 死代码 | `tsc --noEmit` 零错；`settingsPlugins.ts` 纯函数与竞态状态机单测全绿 | 不可砍（核心基础） |
| **Batch 2（9 页容器、插件主从布局、惰性保活与响应式样式）** | 新建 `ProfileAppearanceTab.tsx`、`ChatsStickersTab.tsx`、`NetworkTab.tsx`（含同文件 `OutboundNetworkCard` 与迁入的 `LanSection`）、`PluginsTab.tsx`（惰性首次挂载 + 隐藏保活 + 字面量 JSX 挂载 + `store.locked` 监听 + 单路重拉）、`DataStorageTab.tsx`；更新 `shared.tsx`（9 key `Tab`）、`index.tsx`（9 页导航与条件分支）、`AgentsTab.tsx`（显式挂载 `CoreLimitsCard` + `AutoSummaryCard` + `ReflectCard` + 受控 `<CollapsibleSection id="agent-limits">`）、`DataTab.tsx` / `SecurityTab.tsx` 瘦身；更新 `Settings.module.css`（`.subTabs`、`.hiddenPane`、`.pluginLayout`、`.pluginDot*` 含 `.pluginDotError` 与 `<= 640px` 窄屏芯片条）；同步全仓 7 处旧 Tab 路径中文文案 | `tsc --noEmit` + `apps/web` `vite build` 零错；`accept-v1141-hygiene` / `accept-v1227-group-rhythm` / `accept-floatpos` / `accept-cost-fx` / `accept-mobile-layout` / `accept-ui-layout` 全绿 | 若需收紧范围，可先砍「`store.locked` 监听自动重拉」（保留 `onSaved` 单路刷新），不建议砍 |
| **Batch 3（既有测试契约同步 + 新增 `v1.22.8` 验收套与全量回归）** | 刷新 `scripts/fixtures/settings-decls.json`（56 → 66 项）；同步 5 套历史脚本（`accept-settings-split`、`accept-ui-tab`、`accept-external`、`accept-image-gen`、`accept-video`）；新增 `scripts/accept-v1228-settings-reorg.mjs`（T1~T9）并挂入 `scripts/lib/suites.mjs`；跑 `node scripts/accept-parallel.mjs` 全量回归 | 新套 100% 绿 + 全量 173 套零回归、0 跳过、0 漂移 | 不可砍 |

### 5.2 新增验收脚本：`scripts/accept-v1228-settings-reorg.mjs`

挂入 `scripts/lib/suites.mjs`（总套数 172 → 173）。全部断言均为**能红的真断言**（纯模块运行态单测 + 竞态状态机行为测试 + 静态结构/变异检查）：

| 编号 | 覆盖项 | 测试方式 | 真断言（改错必红） |
|---|---|---|---|
| **T1** | `SETTINGS_PLUGINS` 注册表完整性与可扩展契约 | 直接 `import` `apps/web/src/lib/settingsPlugins.ts` | 恰好注册 `vision` / `imagegen` / `video` / `search` 4 项、id 唯一、每项具备非空 `name`/`desc`/`keywords` |
| **T2** | `filterPlugins` 搜索过滤（中英文/别名/空格分词/空串） | 直接 `import` `settingsPlugins.ts` | 空串/空白返全量 4 项；`'识图'` / `'VLM'` / `'ocr'` 命中 `vision`；`'画图'` / `'imagegen'` 命中 `imagegen`；`'抽帧'` / `'video'` 命中 `video`；`'fetch'` / `'网页'` 命中 `search`；`'gif'` 同时命中 `vision` 与 `video`；多词 `'本地 抓取'` 仅命中 `search`；无匹配词 `'xyz_none'` 返回空数组 |
| **T3** | `derivePluginStatus` 判别联合全路径与缺字段兜底（含 `self` 防误判） | 直接 `import` `settingsPlugins.ts` | ① `vision`：`mode='off'`→`off`；**`mode='self', ready=false`→`active`（「模型直传」，改错必红）**；`mode='vlm', ready=true`→`active`；`mode='both', ready=false`→`warning`；`config: null` / `{}` / 未知 `mode: 'weird'` 均兜底 `off`（「已关闭」）；② `imagegen`：`enabled=false` / `config: null`→`off`；`enabled=true, ready=true`→`active`；`enabled=true, ready=false, vaultLocked=true`→`warning`（含「凭据库锁定」）；`vaultLocked=false`→`warning`（含「需配可用候选」）；③ `video`：`mode='off'` / `config: null` / 未知 `mode`→`off`；**`mode='self', ready=false`→`active`（「模型直传」）**；`mode='vlm', ready=true`→`active`；`mode='vlm', ready=false, vaultLocked=true`→`warning`；④ `search`：`enabled=false` / `config: null`→`off`；`enabled=true, searchReady=true`→`active`；`enabled=true, searchReady=false, fetchMode='local', fetchReady=true`→`warning`（含「仅本地抓取就绪」）；`fetchReady=false`→`warning`（含「需配搜索供应商」）；⑤ 任一 `{ id, ok: false }`→`error`（「状态获取失败」） |
| **T4** | 顶层 9 页契约与入口兼容 | 静态结构 + 变异检查 `shared.tsx` / `index.tsx` | `Tab` 恰好 9 个 key（顺序与文案完全匹配定版 9 页）；保留 `initialTab?: Tab` 与 `useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab])`；`ChatView.tsx` 仍调用 `onOpenSettings('rules')` |
| **T5** | 融合页接线、共用 `SubTabs`、惰性保活与零遗漏核对 | 静态结构检查 `shared.tsx` / `ProfileAppearanceTab` / `ChatsStickersTab` / `AgentsTab` / `MemoryCards` / `NetworkTab` / `DataStorageTab` / `SecurityTab` | ① `shared.tsx` 导出 `SubTabs`（含 `role="tablist"` / `role="tab"` / `aria-selected`）；② `ProfileAppearanceTab` 挂载 `<ProfileTab` + `<UiTab`；③ `ChatsStickersTab` / `NetworkTab` / `DataStorageTab` 均复用 `<SubTabs` 并采用惰性首次挂载 + 隐藏保活（`mounted` 集合 + `hidden`/`.hiddenPane`），且 `NetworkTab` 同文件定义 `OutboundNetworkCard` 与 `LanSection`；④ `AgentsTab` 从 `./MemoryCards.tsx` 导入并显式挂载 `<CoreLimitsCard`、`<AutoSummaryCard`、`<ReflectCard` 及受控 `<CollapsibleSection id="agent-limits"`（初始 `useState(false)` 包裹 `GlobalLimitsCard`/`ToolBudgetCard`/`UtilityModelCard`）且总行数 `<= 500`；⑤ `DataTab` 不再含 `summaryAuto` 全局开关但保留 `立即摘要` + `api.summarize`；⑥ `SecurityTab` 不再含 `reflectEnabled` / `getProxyConfig` / `LanSection` / `chatLayout` 死代码 |
| **T6** | 「插件」请求代次防竞态单测 + 错误态重试契约 + 6 处保存连线 + 字面量惰性保活与 `VisionTab` 剥离 | ① 运行态直接 `import` `settingsPlugins.ts` 状态机；② 源码结构真断言 `PluginsTab` / `VisionTab` / `ImageGenCard` / `VideoCard` / `SearchTab` | **运行态竞态与重试真断言**：① 初始 4 路并发中某路 `ok: false` 落为 `error`，绝不阻断其余 3 路落盘；② 初始慢 GET `#1` 在途 → 用户保存触发 `beginPluginRequest` 分配 `#2` 并先返回 `off` → 晚到的旧 `#1` 返回 `active` 必须被拒收（`applied === false`），最终状态仍为 `off`；③ 同一插件连续两次保存乱序回包只认最新代次；④ **错误态重试恢复**：先落 `error`（`#1`）→ 重试 `beginPluginRequest` 分配 `#2` 并返回 `active` 后状态恢复为 `active`，且更早的 `#1` 失败包晚到必须被拒收（`applied === false`）不打回 `error`；**源码连线真断言**：⑤ `PluginsTab.tsx` 使用 `Promise.allSettled`、`createPluginStatusStore`/`beginPluginRequest`/`applyPluginResponse`、监听 `locked`、惰性保活（`mounted` 集合 + 隐藏不卸载）、空搜索态含「没有匹配的插件」与清空按钮且保住右侧选中态；⑥ **错误态显式重试 UI 契约**：`PluginsTab.tsx` 采用外层容器 `.pluginItemRow` 包裹主按钮与同级 `status?.state === 'error'` 重试按钮（非 `<button>` 嵌套），且重试按钮显式绑定 `refreshPlugin(...)`；⑦ `PluginsTab.tsx` **字面量挂载** `<VisionTab` / `<ImageGenCard` / `<VideoCard` / `<SearchTab` 且全部传入 `onSaved={` 触发 `refreshPlugin(...)` 单路刷新；⑧ 逐一核查 4 个叶组件全部 6 处保存成功点（`VisionTab` `saveVision`×2、`ImageGenCard` `putImageGen`×2、`VideoCard` `saveVideo`×1、`SearchTab` `saveSearch`×1）均调用 `onSaved?.()`；⑨ `VisionTab.tsx` 不再 import 或渲染 `<ImageGenCard` 与 `<VideoCard` |
| **T7** | 样式与移动端红线 | 静态检查 `Settings.module.css` + `settings/*.tsx` | `Settings.module.css` 定义 `.pluginLayout` / `.pluginItemRow` / `.pluginRetryBtn` / `.subTabs` / `.hiddenPane` / 三态圆点类与 `.pluginDotError` 且在 `@media (max-width: 640px)` 下有窄屏适配；无新增 `100vh`；无新增 `localStorage` 键 |
| **T8** | 旧 Tab 路径中文引导文案清理 | 全仓 `apps/web/src/` 扫描 | `App.tsx` 不再出现 `设置 → 安全` 指向 LAN 令牌；`StickerPicker.tsx` 不再出现旧 `设置 → 表情` 裸路径；`ChatList.tsx` 不再出现旧 `设置 → 会话` 裸路径；`RulesTab` / `ChatsTab` / `VisionTab` 对应引导已更新 |
| **T9** | `settings-decls.json`（66 项）双向集合相等 + 变异自检 | 静态扫描 `apps/web/src/components/settings/*.tsx` 对比 `scripts/fixtures/settings-decls.json` | 实际扫描声明集合与 `settings-decls.json`（66 项）**双向精确集合相等**、单文件无重名；内存态变异自检（删 1 项或增 1 项）均必触发校验失败 |

### 5.3 全量回归范围

1. 类型与构建：`npm run typecheck` + `apps/web` `vite build` 零错零告警。
2. 专项快跑：`accept-v1228-settings-reorg`、`accept-settings-split`、`accept-ui-tab`、`accept-external`、`accept-image-gen`、`accept-video`、`accept-v1227-group-rhythm`、`accept-v1141-hygiene`、`accept-l3-memory-reorg`、`accept-floatpos`、`accept-cost-fx`、`accept-mobile-layout`、`accept-ui-layout`。
3. 全量套件：`node scripts/accept-parallel.mjs` 173 套全绿，0 跳过、0 漂移。

---

## 6. 本版未验证范围

以下体验项依赖真实浏览器渲染与人眼判断，自动化套件无法覆盖，需六月验收时手测确认：

1. **桌面端（1120×820 与最大化）视觉节奏**：顶部 9 页横向页签栏（`.tabs`）间距与滚动手感、二级子 Tab 切换视觉层次、折叠限额展开/收起过渡与「个人与外观」上下分节留白。
2. **「插件」主从布局在桌面端与 390px 窄屏的交互手感**：左栏 210px 宽度下长名称与圆点/副文案是否对齐、窄屏横向芯片条滑动热区与搜索输入体验、三态色点与 `.pluginDotError` 虚线灰环在浅色/深色主题下的对比度。
3. **保存后单路重拉与锁态联动**：在真服务下切换识图/视频为 `self` / `vlm` / `off`、锁/解锁凭据库后观察生图与视频圆点是否瞬时切换；断网或模拟单路 GET 报错时 `.pluginDotError` 与重试/保存恢复是否顺畅；切插件与切二级子 Tab 时未保存草稿是否完整保留。
4. **7 处更新后的中文引导文案**：在对应弹窗/空态中核对路径指引与实际点击路径一致。

---

## 7. 变更记录

- **v3（2026-12-31，by 知鱼）**：采纳第 2 轮小白唯一阻塞项（§2.2 ⑥ / §5.2 T6 & T7 / §7 同步）：钉死「错误态显式重试契约」——`PluginsTab.tsx` 左栏列表项采用外层 `.pluginItemRow` 包裹主选区按钮与同级 `status?.state === 'error'` 重试按钮 `.pluginRetryBtn`（杜绝 `<button>` 嵌套），绑定统一单路重拉入口 `refreshPlugin(id)`（递增 `reqSeq[id]`，防旧失败包晚到打回 `error`）；T6 补齐运行态重试恢复与旧失败包拒收单测及源码非嵌套按钮+绑定校验，T7 补齐 `.pluginItemRow`/`.pluginRetryBtn` 样式定义检查。
- **v2（2026-12-31，by 知鱼）**：根据第 1 轮三方评审（小咪 / 小白 / 小嘎）全部阻塞项与简化建议完成全稿连带同步（§0 / §1 / §2 / §3 / §4 / §5 / §6 / §7）：① **废除 `onStatusChange` 改为极轻 `onSaved?: () => void` + 父层按 `PluginId` 单调 `reqSeq` 单路重拉 + `store.locked` 监听**（采纳三家一致阻塞项，解决 `saveVision`/`saveSearch` 不返回完整状态字段与慢 GET 覆盖新保存的竞态，精确标注 4 叶组件 6 处保存调用行号）；② **钉死 `derivePluginStatus` 判别联合 Payload 契约**（采纳三家阻塞项，严格对齐 `api.ts` 响应形状，补齐空 `config`/未知 `mode` 兜底及 `.pluginDotError` 虚线灰环 + 状态副文案区分 `error`/`off`）；③ **页内二级子 Tab 与插件右侧详情统一改为「惰性首次挂载 + 隐藏保活」且强制字面量 JSX 挂载**（采纳三家阻塞项，核实 10 个子面板 0 定时器/0 全局事件监听，兼顾首屏 0 多余请求与切换 0 丢草稿，并保住 `accept-image-gen`/`accept-video`/T6 字面量命中）；④ **在 `shared.tsx` 抽取共用 `<SubTabs>`、钉死 `MemoryCards.tsx` 与 `AgentsTab.tsx` 显式挂载、钉死 `LanSection` 迁入 `NetworkTab.tsx`（不另建独立文件），并精确核算 `settings-decls.json` 新基线 `56 → 66` 项**；⑤ **升级 `accept-video.mjs:2662` 为双向精确集合相等 + 唯一性校验、升级 T3/T6 为含运行态竞态单测与 6 处保存连线的真断言、新增 T9 基线双向相等与变异自检**；⑥ **§4 标注首轮 3/3 一致推荐全 A，全文清理旧词残留**。
- **v1（2026-12-31，by 知鱼）**：基于 v1.22.8 全量只读勘察完成初稿。落定 14 页 → 9 页完整映射与漏网附属项去向、已核实后端 4 路插件状态真值表（特别防误判识图/视频 `self` 模式）、12 套既有测试红线与 5 套必改清单、附带快修清单、5 条评审问题与 D1~D4 拍板默认值，以及 `accept-v1228-settings-reorg.mjs` T1~T8 验收矩阵。
