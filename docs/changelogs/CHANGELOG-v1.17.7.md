# CHANGELOG · v1.17.7

> 发布日期：2026-12-26 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：快车道小补丁 —— 触屏端气泡「⋯」菜单改用贴底抽屉（Bottom Sheet），避开浏览器原生选字浮条与蓝色水滴遮挡

---

## 一句话

**针对 v1.17.5 / v1.17.6 在 Android Chrome 真机实测中发现的气泡位于屏幕偏下时「⋯」菜单向上翻转被原生选字浮条与蓝色水滴遮挡的问题，按六月拍板的方案 B 将触屏端气泡底栏「⋯」菜单改为固定贴底抽屉（Bottom Sheet）：点击「⋯」前先快照选区并仅清除当前气泡内选区以促使系统收起原生选字条，再以贴底抽屉弹出菜单并展示截断后的已选摘要；桌面端鼠标右键与键盘 `Shift+F10` 浮窗、左栏会话菜单与文件操作菜单保持原样不变；`accept-ux-prompt` 由 33 项扩至 36/36（+3），全量 161 套 / 5035 项全绿（447.1s，含便携包 33/33），schema 仍 v15，已打包签名并发布 GitHub release `v1.17.7`（只挂 zip，便携包 33/33）。**

---

## 六月原话 / 开工确认

- 缘起：v1.17.5 / v1.17.6 实机测试反馈，在 Android Chrome 中当消息气泡位于屏幕偏下位置时，点击气泡 `.footer` 的 `⋯` 按钮触发菜单会因 `clampMenuPos` 向上翻转而被浏览器原生选字浮条及蓝色水滴遮挡顶部选项。
- 拍板：六月选定方案 B（触屏端气泡 `⋯` 改为贴底抽屉 Bottom Sheet）打 `v1.17.7` 快车道小补丁。

---

## 一、逐项做法与边界

### 1. 选区预览纯函数（`apps/web/src/lib/bubbleTouch.ts`）

- 新增纯函数 `formatSelectionPreview(text, maxChars = 48)`：
  - 折叠内部连续空白并去除首尾空白。
  - 按 Unicode 码点截断并补 `…`，避免劈开 emoji 代理对。

### 2. 贴底抽屉模式支持（`apps/web/src/components/ContextMenu.tsx`、`apps/web/src/components/ContextMenu.module.css`）

- 新增可选 props：`sheet?: boolean`（默认 `false`）与 `headerText?: string`。
- `sheet` 模式跳过 `clampMenuPos` 与 inline `left/top` 定位，改为固定贴底抽屉布局：
  - 样式约束：`max-width: 560px`、`border-radius: 16px 16px 0 0`、`max-height: 75dvh`、底部适配安全区 `safe-area-inset-bottom`、160ms `sheetSlideUp` 入场动画并配 `prefers-reduced-motion` 降级。
  - 结构元素：半透明遮罩 `.overlaySheet`、顶部拖动条 `.sheetHandle`、已选摘要 `.sheetHeader`、44px 触控行 `.sheetItem` 与独立底部「取消」按钮 `.sheetCancel`。
- 焦点与键盘处理：挂载聚焦、关闭归还焦点及键盘方向键切项均传 `{ preventScroll: true }`，方向键查询范围限定为 `button[role="menuitem"]`。
- 桌面端右键与键盘浮窗路径（`sheet: false`）保持原样不变，左栏会话菜单与文件操作菜单零回归。

### 3. 气泡内选区收起与抽屉触发（`apps/web/src/components/MessageBubble.tsx`，未触碰 `Attachments`）

- 新增 `clearSelectionIn(el)`，仅清除落在本气泡 DOM 内的选区，绝不误清输入框等外部区域选区。
- 触屏点击 `.footer` 的 `⋯` 按钮时：
  1. 先快照当前选区文本。
  2. 调用 `clearSelectionIn(bubbleRef.current)`，促使浏览器随即收起原生选字浮条与蓝色水滴。
  3. 以 `sheet: true` 打开 `<ContextMenu>`，存在选区快照时在抽屉顶部展示 `已选：“<preview>”` 摘要。
- 桌面端鼠标右键与键盘 `Shift+F10` 仍保持 `sheet: false` 浮窗路径。

### 4. 验收与测试配套（`scripts/accept-ux-prompt.mjs`）

- 新增 3 条 v1.17.7 触屏底部抽屉断言，套件由 33 项扩至 **36 项**。
- 目标全量账本由 **161 套 / 5032 项** 增至 **161 套 / 5035 项**（+3）。

---

## 二、验收与实测

- **基线**：v1.17.6 为 **161 套 / 5032 项**。
- **专项与回归实测**：
  - `npm run typecheck` 0 错、`npm run build` 通过。
  - `accept-ux-prompt` **36/36**（+3）、`accept-menu` 全绿、`accept-file-preview` **18/18**。
  - `dist` 已重启至 `v1.17.7 / schema 15`（`pid=107044`）并解锁。
  - 终验全量 `accept-parallel.mjs` **161/161 套 / 5035/5035 项全绿**（447.1s），便携包验收 **33/33**，`accept-count` 0 漂、`check-promises` 0 新增违规、`check-closeout` 14/14。
- **未验证边界（待真机手测，不写成已验）**：
  - Android Chrome / iOS Safari 真机底部抽屉视觉呈现、安全区边距，以及 `clearSelectionIn` 收起系统选字条与蓝水滴的实际手感待六月真机手测。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接启动；零新增 npm 依赖。
- **兼容性**：桌面端气泡右键 / `Shift+F10`、左栏会话菜单与文件操作菜单行为保持原样；触屏端仅改变气泡底栏 `⋯` 菜单的弹出形态与选区收起时机。
- **发布状态**：**已打包签名并发布 GitHub release `v1.17.7`（只挂 zip，便携包 33/33）**；下一待排仍为 `v1.18.0`（DSH 唤醒插件 2.0）。
