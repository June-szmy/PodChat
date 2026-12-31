# v1.22.8 设置页按 9 页定版重分类（含「插件」主从布局）· 多 agent 评审

- 群：`v1.22.8 方案评审：设置页 9 页重分类与插件主从布局`（`01MB5SZQ6XJQH03VJK6D3ZMQXV`）
- 成员：小嘎（`@glm`） / 小白（`@GPT`） / 小咪（`@kimi`） / 知鱼（`@zhiyu`） / 六月
- 轮次：3 轮（第 1 轮独立评审 → v2 连带同步 → 第 2 轮小咪/小嘎 2/3「能」、小白提 1 条错误态重试阻塞 → v3 补齐 → 第 3 轮 3/3 全员「能」，0 阻塞）
- 定稿：`docs/plans/PLAN-20261231-settings-reorg-v1228.md`（v3，437 行）
- 材料：`data/files/shared/review-20261231-v1228-settings/`（`PLAN.md`、`DIFF-v2.md`、`DIFF-v3.md`）
- 整理：by 知鱼 · 2026-12-31

---

## 采纳表

| # | 意见 | 来源 | 结论 | 处理与理由 |
|---|---|---|---|---|
| 1 | 切插件/切二级子 Tab 条件卸载会丢失未保存草稿（v1 仅护搜索空态） | 小咪 / 小白 / 小嘎 | 收 | 实查 10 个子面板均 **0 `setInterval`、0 全局 listener**，且 `ProvidersTab` 单商代理与全局代理互不干扰；页内二级子 Tab 与插件右侧详情统一改为「惰性首次挂载 + 隐藏保活（`mounted` Set + `hidden`/`.hiddenPane`）」，兼顾首屏 0 多余请求与切换 0 丢草稿（v2 §2.1 / §2.2） |
| 2 | 初始 4 路 `Promise.allSettled` 与保存回传存在慢响应旧盖新竞态；砍掉 `onStatusChange` 穿透 4 个叶组件，改为 `onSaved` + 父层单路重拉 | 小咪 / 小白 / 小嘎 | 收 | 核实 `api.saveVision` 不回 `config`、`api.saveSearch` 不回 `searchReady`/`fetchReady`，原方案根本拼不齐状态；改为 4 叶组件仅接极轻 `onSaved?: () => void`（覆盖已核实 6 处保存调用点），在 `settingsPlugins.ts` 建按 `PluginId` 单调 `reqSeq` 纯状态机，`onSaved` 立刻递增代次作废慢 GET 并单路重拉，同时监听 `store.locked`（v2 §2.2 ⑥） |
| 3 | `derivePluginStatus` 的 `payload` 形状未用判别联合钉死，字段层级混写易误判；`error` 与 `off` 同灰需区分 | 小咪 / 小白 / 小嘎 | 收 | 严格对齐 `api.ts` 定义四路判别联合 `PluginStatusInput`；补齐空 `config`/缺字段/未知 `mode` 确定性兜底 `off`；左栏展示状态副文案 + `title`/`aria-label`，并以独立 `.pluginDotError`（虚线空心灰环）与 `off` 实心灰点区分（v2 §2.2 ⑥） |
| 4 | 插件详情若用组件 Map 动态 `<Active />` 会打红 `accept-image-gen`/`accept-video`/T6；须钉死字面量 JSX 挂载 | 小咪 / 小白 | 收 | 在 §2.2 ⑥ 与 T6 显式禁止组件 Map，钉死 `<VisionTab>`/`<ImageGenCard>`/`<VideoCard>`/`<SearchTab>` 字面量挂载（v2） |
| 5 | `MemoryCards.tsx` 与 T5③ 要求 `AgentsTab` 含两记忆卡矛盾；`LanSection` 落点「二选一」未定 | 小咪 / 小白 / 小嘎 | 收 | 明确 `MemoryCards.tsx` 导出 `AutoSummaryCard`/`ReflectCard`，`AgentsTab.tsx` 导入并显式挂载（稳守 `<= 500` 行）；钉死 `LanSection` 迁入 `NetworkTab.tsx`（不另起文件），精确核算 `settings-decls.json` 新基线 `56 + 10 = 66` 项（v2 §2.1 / §2.2 ④⑤） |
| 6 | 三处二级子 Tab 共用一个轻量 `SubTabs` 组件，避免造三份重复逻辑 | 小咪 / 小白 / 小嘎 | 收 | 在 `settings/shared.tsx` 新增 `SubTabItem` 与 `SubTabs`（含 `tablist`/`tab`/`aria-selected`）供会话与表情、连接与网络、数据三处复用（v2 §2.1） |
| 7 | T6 仅查 `onStatusChange` 静态字面量属弱断言；Q5 去 `accept-video.mjs:2662` 硬编码 `56` 后须保证双向集合相等与唯一性 | 小咪 / 小白 / 小嘎 | 收 | T6 升级为 `settingsPlugins.ts` 运行态竞态单测 + 4 叶组件 6 处保存调用点连线校验；`accept-video.mjs:2662` 改为双向精确集合相等 + 单文件无重名 + 必含 `VideoCard`，并新增 T9 66 项双向相等 + 增删变异自检（v2 §2.3 / §5.2） |
| 8 | 第 2 轮唯一遗留：错误态「点击重试」未定义调用契约、DOM 结构与验收断言 | 小白 | 收 | 钉死 `.pluginItemRow` 外层包裹主按钮 + 同级 `status?.state === 'error'` 小型 `.pluginRetryBtn` 重试按钮（杜绝 `<button>` 嵌套），统一复用 `refreshPlugin(id)`；T6 补运行态错误恢复与晚到旧失败包拒收单测 + 源码非嵌套按钮校验，T7 补样式检查（v3 §2.2 ⑥ / §5.2） |

---

## 待六月拍板（D1~D4 首轮 3/3 评审一致推荐全 A）

- **D1（「Agent 与记忆」页内排列顺序）**：**A**（默认推荐）`Agent 档案区 → 记忆三件套 → 折叠限额区（默认收起）` / **B** 沿用旧顺序全局在上。
- **D2（「连接与网络」页内组织形式）**：**A**（默认推荐）3 枚二级子 Tab（供应商与模型 / 外部通道 / 代理与局域网，惰性保活） / **B** 同页折叠区。
- **D3（「插件」页左栏圆点状态档位）**：**A**（默认推荐）三态色点（绿就绪含 `self` 直传 / 琥珀缺配置或锁库 / 实心灰关闭）+ `.pluginDotError` 虚线灰环与副文案 / **B** 二态色点（绿开 / 灰关）+ `.pluginDotError`。
- **D4（「数据」页内组织形式）**：**A**（默认推荐）2 枚二级子 Tab（备份与审计 / 共享与挂载，惰性保活） / **B** 同页折叠区。

---

## 我的判断

1. **为什么全部采纳了这 8 条意见**：每一条都经代码核实命中真实痛点——特别是第 2 条核实出 `api.saveVision` 不回 `config`、`api.saveSearch` 不回 `searchReady`/`fetchReady`，采纳 `onSaved` + 父层单调 `reqSeq` 单路重拉不仅根治了慢 GET 旧盖新竞态，还大幅简化了 4 个叶组件的改动面；第 1 条经实查 10 个子面板均 0 定时器与 0 全局监听后采用「惰性首次挂载 + 隐藏保活」，以最小代价兼顾首屏 0 多余请求与切页 0 丢草稿；第 8 条小白抓出的错误态重试契约与防 `<button>` 嵌套细节也直接消除了实现期返工可能。
2. **关于顶层 9 页与页内保活的边界**：顶层 9 页之间仍保留原有条件渲染 `{tab === '...' && <... />}`（与 v1.22.7 14 页一致，且保住 `accept-settings-split` 分支形态与切回顶层页时获取最新数据），只对页内二级子 Tab 与插件主从右侧详情做惰性保活，边界清晰无过度设计。
