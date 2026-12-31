# CHANGELOG · v1.22.8

> 发布日期：2026-12-31 · schema **v16**（0 schema 变更，维持 `v16`，0 后端 API 变更，0 新增 npm 依赖）· by 知鱼
> 定位：设置页 9 页重分类（`#8` 顶层 14 页收口为六月定版 9 页 + 共用 `<SubTabs>` 惰性保活 + 可扩展「插件」主从布局与防竞态状态机 + 死代码清理与 7 处旧路径文案同步）

---

## 一句话

**纯前端改造：零 DB schema 变更（维持 `v16`）、零后端 API 变更、零新增 npm 依赖；完成 `#8` 设置页按六月定版 9 页重分类——① 顶层设置页从 14 页收口为 **9 页**（个人与外观 / 会话与表情 / 群聊规则 / Agent 与记忆 / 连接与网络 / 插件 / 数据 / 花费与预算 / 安全），`AgentsTab.tsx`（460 行，守住 `<= 500` 行红线）重组为「Agent 档案 → 记忆三件套（`CoreLimitsCard` + 自 `DataTab`/`SecurityTab` 迁出的 `AutoSummaryCard`/`ReflectCard`）→ 默认收起受控 `<CollapsibleSection id="agent-limits">` 折叠限额区」，`NetworkTab.tsx` 聚合供应商与模型 / 外部通道 / 代理与局域网（含 `OutboundNetworkCard` 与迁自 `SecurityTab` 的 `LanSection`），`DataTab` 收纳备份与审计（保留单段「立即摘要」）与共享与挂载，`SecurityTab` 收口为仅留凭据库锁/空闲锁/改口令，`RulesTab` 与 `initialTab?: Tab` / `useEffect([initialTab])` 原样保留兼容群聊顶栏直达群规则；② 新建零 React/DOM 依赖纯模块 `apps/web/src/lib/settingsPlugins.ts`（声明式注册表 `SETTINGS_PLUGINS`、分词中英别名搜索 `filterPlugins`、四路判别联合 `derivePluginStatus`、按 `PluginId` 单调 `reqSeq` 状态机 `createPluginStatusStore`/`beginPluginRequest`/`applyPluginResponse`）与 `PluginsTab.tsx` 主从布局（`Promise.allSettled` 预加载、`store.locked` 监听、惰性首次挂载 + 隐藏保活、字面量 JSX 挂载、非嵌套按钮 `.pluginItemRow`+`.pluginRetryBtn` 显式错误重试、空搜索保住右侧编辑态、`<= 640px` 窄屏横向芯片条），4 个叶组件（剥离 `<ImageGenCard>`/`<VideoCard>` 后的 `VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab`）6 处保存点接极轻 `onSaved?: () => void`；③ `shared.tsx` 抽取共用 `SubTabItem`/`SubTabs`，页内二级子 Tab 与插件详情统一惰性首次挂载 + 隐藏保活（0 定时器/0 全局监听，切换 0 丢草稿），清理 `SecurityTab.tsx` 未使用的 `chatLayout` 死代码并同步全仓 7 处旧 Tab 路径中文引导文案；④ `scripts/fixtures/settings-decls.json` 精确更新 `56 → 66` 项，同步 5 套历史强耦合脚本（去硬编码 56 改双向集合相等 + 唯一性校验），新增 `scripts/accept-v1228-settings-reorg.mjs`（50 项真断言并登记 `scripts/lib/suites.mjs`），套件总数 **173 套 / 5,438 项**（较 `v1.22.7` 净增 **+1 套 / +50 项**）。**

---

## 评审与拍板记录

- **前置排期与 9 页定版（2026-12-31 14:12 六月拍板，纪要 `docs/reviews/REVIEW-20261231-ux-polish-and-settings.md`）**：
  - 锁定设置页 9 页最终分类（个人与外观 / 会话与表情 / 群聊规则 / Agent 与记忆 / 连接与网络 / 插件[主从布局] / 数据 / 花费与预算 / 安全）及 `v1.22.8` 排期。
- **方案定稿与多 Agent 评审（群 `v1.22.8 方案评审：设置页 9 页重分类与插件主从布局` `01MB5SZQ6XJQH03VJK6D3ZMQXV`，小嘎 / 小白 / 小咪 / 知鱼 3 轮评审 3/3 全员「能」，0 阻塞；定稿方案 `docs/plans/PLAN-20261231-settings-reorg-v1228.md` v3，评审纪要 `docs/reviews/REVIEW-20261231-v1228-settings-reorg.md`）**：
  - 六月拍板按默认 `D1~D4` 全 A 开工：
    - **D1**：Agent 档案在上 → 记忆三件套 → 折叠限额；
    - **D2**：连接与网络采用 3 枚二级子 Tab 惰性保活；
    - **D3**：插件采用三态色点 + `.pluginDotError` 虚线灰环与副文案；
    - **D4**：数据采用 2 枚二级子 Tab 惰性保活。

---

## 一、逐项做法与边界

### 1. 顶层 14 页收口为六月定版 9 页与 4 组融合页重组

- **导航与兼容契约（`apps/web/src/components/settings/shared.tsx`、`index.tsx`）**：
  - `Tab` 联合类型由 14 页收口为 9 页：
    1. **个人与外观**：上下分节挂载 `ProfileTab` + `UiTab`，保留各自独立保存路径；
    2. **会话与表情**：2 枚二级子 Tab（会话 / 表情）惰性保活；
    3. **群聊规则**：原样保留 `v1.22.7` 实现；
    4. **Agent 与记忆**：`AgentsTab.tsx`（460 行，稳守 `<= 500` 行红线）按「Agent 档案 → 记忆三件套（`CoreLimitsCard` + 自 `DataTab`/`SecurityTab` 迁出的 `AutoSummaryCard`/`ReflectCard`）→ 默认收起受控 `<CollapsibleSection id="agent-limits">` 折叠限额区」重组；
    5. **连接与网络**：3 枚二级子 Tab（供应商与模型 / 外部通道 / 代理与局域网），`NetworkTab.tsx` 同文件定义 `OutboundNetworkCard` 与迁自 `SecurityTab` 的 `LanSection`；
    6. **插件**：主从布局（见下节）；
    7. **数据**：2 枚二级子 Tab（备份与审计[保留单段「立即摘要」] / 共享与挂载）；
    8. **花费与预算**：整页改名，原有币种、汇率、账本清空与日预算能力保持不变；
    9. **安全**：迁出反思、全局代理与 LAN 后仅留凭据库锁/空闲锁/改口令。
  - 严格保留 `initialTab?: Tab` 与 `useEffect([initialTab])`，兼容群聊顶栏「跟随全局」徽章直达群聊规则页。

### 2. 可扩展「插件」主从布局与防竞态状态机

- **纯模块（新建 `apps/web/src/lib/settingsPlugins.ts`）**：
  - 零 React/DOM 依赖，导出声明式注册表 `SETTINGS_PLUGINS`、分词中英别名搜索 `filterPlugins`、四路判别联合 `derivePluginStatus`（识图与视频 `mode='self'` 判绿点「模型直传」不误判警告，缺字段/未知 `mode` 兜底 `off`），以及按 `PluginId` 独立维护单调 `reqSeq` 的状态机 `createPluginStatusStore` / `beginPluginRequest` / `applyPluginResponse`，根治初始慢 GET 覆盖新保存的竞态。
- **主从容器与叶组件接入（新建 `PluginsTab.tsx`，更新 `VisionTab.tsx`、`ImageGenCard.tsx`、`VideoCard.tsx`、`SearchTab.tsx`）**：
  - `PluginsTab.tsx` 采用 `Promise.allSettled` 预加载并监听 `store.locked`，右侧详情采用惰性首次挂载 + 隐藏保活与字面量 JSX 挂载；
  - 错误态采用非嵌套按钮 `.pluginItemRow` + `.pluginRetryBtn` 提供显式重试；空搜索保留右侧编辑态；`<= 640px` 窄屏切换横向芯片条；
  - 从 `VisionTab.tsx` 剥离 `<ImageGenCard>` 与 `<VideoCard>`，4 个叶组件（`VisionTab`、`ImageGenCard`、`VideoCard`、`SearchTab`）6 处保存点统一接入极轻 `onSaved?: () => void` 触发父层单路重拉。

### 3. 共用 `<SubTabs>`、惰性保活与附带快修

- **共用子页签与零丢草稿**：`shared.tsx` 抽取共用 `SubTabItem` / `SubTabs` 供「会话与表情」「连接与网络」「数据」三处二级子 Tab 复用；页内二级子 Tab 与插件详情统一采用惰性首次挂载 + 隐藏保活（0 定时器 / 0 全局监听，切换 0 丢草稿）。
- **死代码清理与全仓文案同步**：
  - 清理 `SecurityTab.tsx` 未使用的 `chatLayout` 死代码；
  - 同步全仓 7 处旧 Tab 路径中文引导文案（`App.tsx`×2、`StickerPicker.tsx`、`ChatList.tsx`、`RulesTab.tsx`、`ChatsTab.tsx`、`VisionTab.tsx`）。

### 4. 契约与测试同步

- `scripts/fixtures/settings-decls.json` 精确更新 `56 → 66` 项；
- 同步 5 套历史强耦合脚本（`accept-settings-split`、`accept-ui-tab`、`accept-external`、`accept-image-gen`、`accept-video` 去硬编码 56 改双向集合相等 + 唯一性校验）；
- 新增 `scripts/accept-v1228-settings-reorg.mjs`（50 项真断言），已登记至 `scripts/lib/suites.mjs`。

---

## 二、验收与实测

- **验收基线**：全量 **173 套 / 5,438 项全绿**（较 `v1.22.7` 的 `172 套 / 5,388 项` 净增 **+1 套 / +50 项**）：
  - 新增 `scripts/accept-v1228-settings-reorg.mjs`（**50 项**真断言，已登记 `scripts/lib/suites.mjs`）；
  - `npm run typecheck`、`npm run build`、`node scripts/check-closeout.mjs`（14/14）及本机 `dist` 重启跨命令复验（`v1.22.8 / schema v16`）全部通过。
- **未手测项（如实登记）**：
  - 桌面端（1120×820 与最大化）9 页横向页签与二级子 Tab 观感；
  - 桌面端与 390px 窄屏「插件」主从交互与三态色点 / `.pluginDotError` 浅深主题对比度；
  - 真服务切换 `self` / `vlm` / `off` 与锁库联动 / 重试手感及切页草稿保留；
  - 全仓 7 处更新文案核对（另承接既有历史待手测项列表）。

---

## 三、升级与发布提示

- **平滑升级**：0 schema 变更（维持 `v16`）、0 后端 API 变更、0 新增 npm 依赖，三处版本号 `apps/server/src/version.ts`、`package.json`、`package-lock.json`（顶层两处）已同步至 `1.22.8`，替换 `dist` 重启即可生效。
- **发布状态**：已完成便携包打包签名验收（`backups\release\v1.22.8\podchat-portable-v1.22.8-win-x64.zip`，**80,346,467 B / 76.6 MB / 3344 文件**，sha256 `a187377f644b37ae2bbb28aa3b99f54d2e50610affb5986ab259d04ab9cb389c`，签名 + 哈希校验通过，便携包验收 33/33）与 GitHub Release `v1.22.8` 发布（仅挂 zip）。
