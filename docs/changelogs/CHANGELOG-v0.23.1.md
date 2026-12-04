# v0.23.1 更新说明：手机上能用了

> 六月 2026-11-30 凌晨用手机（局域网）实测报的三条，加上顺手做的一条文案清理。
> 方案与评审：`docs/plans/PLAN-20261130-移动端三件.md`（猫猫 / 小克 / 小嘎 3/3 回）。
> by 知理 · 2026-11-30

---

## 一句话

**手机不能再换行 → 现在 Enter 换行、Ctrl/Cmd+Enter 发送**；会话列表铺满整屏；头部从 8 个控件收成 4 个
（其余进「···」菜单）；顺带补了 `viewport-fit`、两处 `dvh`、输入框 16px，设置页文案去掉版本沿革。

---

## 改了什么

### 1. 手机没法换行（六月报）

- 以前：`Composer.tsx` 里 `Enter && !shiftKey && !ctrlKey → 发送`。手机键盘没有 Shift，所以 Enter 只会发送。
- 现在：抽了纯函数 `apps/web/src/lib/enterkey.ts` 的 `enterAction()` ——
  **触屏 = Enter 换行、Ctrl/Cmd+Enter 发送；桌面维持 Enter 发送、Shift+Enter 换行**。
- ★ 设备判据**只认 `pointer: coarse`**，不用 `maxTouchPoints`：后者会把所有触屏笔记本（Surface 那类）都算成手机（评审 3/3）。
- ★ 同时补了个真洞：**中文输入法按 Enter 选词会误发**。现在 `isComposing` **和** `keyCode === 229` 都算组字态
  （Safari 的 `compositionend` 先于 keydown，只看 `isComposing` 会漏）。
- 输入框 placeholder 分两套：手机上写「Enter 换行，点右下角『发送』发出」。

### 2. 会话列表不填满（六月报）

- `.side` 的宽度是桌面拖出来的 `--side-w`（默认 268px）。手机断点以前只给 App 外层包装加了 `width:100%`，
  里面这一层还是 268 —— 于是右边空一片，分界那条竖线就是它的 `border-right`。
- 现在 `ChatList.module.css` 的 ≤720 断点：`.side { width: 100%; border-right: none }`。
- 桌面拖过的宽度不受影响（改的是 CSS 断点，没动存进 store 的值）。

### 3. 头部挤爆（六月报）

- 以前 `.actions` 里塞了 8 个控件：刹车、模型档位、SessionBar（`max-width:260px`）、新会话、上下文、设置、···、侧栏开关；
  `.header` 固定 `height:56px` 且没有溢出处理 —— 390px 手机上这排估算 600px，必然挤出屏幕（手机实测「部分按钮看不到」）。
- 现在：把「会话动作」抽成**一份数组**（`plainActions`），桌面渲染成按钮、手机收进「···」菜单 ——
  两处同一真源，不再各写一遍。
- 手机（≤720）头部只剩 **返回 + 刹车 + 模型档位 + ···**；`SessionBar`、新会话、上下文、设置、侧栏开关进菜单。
- 模型档位在手机上缩成「省电 / 高档」（桌面仍是「模型 · 省电」）。
- 触控目标 ≥40px（刹车原来只有 28px 高）。
- ★ **刻意没有加 `.header { overflow: hidden }`**：`···` 菜单是 `position:absolute` 挂在这层里的，一加就被裁掉（评审两人点名）。

### 4. 顺手补的手机基建

| 项 | 改了什么 |
|---|---|
| viewport meta | 补 `viewport-fit=cover` —— **以前没写，`env(safe-area-inset-*)` 在 iPhone 上恒为 0**，`theme.css` 里那四个 `--sa-*` 等于白写，底部横条会压发送键 |
| 同上 | 补 `interactive-widget=resizes-content`（安卓 Chrome 软键盘真缩视口） |
| `100vh` | `Settings.module.css` / `Settings.tsx` 两处改 `100dvh`（`vh` 留一行兜底）；`···` 菜单高度也用 `dvh` |
| 输入框字号 | 手机断点 15px → **16px**（低于 16px，iOS 一聚焦就放大整页，收键盘还不缩回来） |

### 5. 设置页文案去版本沿革（六月随手提）

- 「选「从不上锁」…——v0.14.9 起可配，以前是写死的 30 分钟」→ 「选「从不上锁」就完全靠手动锁定（页面上点「锁定」立即生效）。」
- 「「省钱模式」= v0.14 的 8KB / 64KB / 2 轮」→ 去掉版本号。
- 「拖动排序已下线（v0.21.12），改成…」→ 「会话按「置顶 + 活跃」排，不再支持拖动排序。」
- 代码注释里的版本号保留（那是给维护者看的历史），只清用户看得到的文案。

---

## 验收

新套件 `accept-mobile-layout.mjs` **35 项**：
- `enterAction()` 真值表 12 项（触屏/桌面 × Shift/Ctrl × 组字态 × 非 Enter 键 × 无 `matchMedia` 降级）
- CSS / HTML 源码 12 项（断点写了没、顺序对不对、`.header` 没有 `overflow:hidden`、40px、`viewport-fit`、`dvh`）
- 接线 4 项（Composer 走纯函数、229、placeholder 两套、桌面/菜单同一数组）
- 文案 3 项（不再出现版本沿革）
- 输出里带 3 条手测清单（390×844 列表铺满 / 全面屏发送键不被手势条压 / 中文选词 Enter 不误发）

> 没做 headless Chromium 断言：仓库里没有 Playwright/Puppeteer，为一条断言拉 Chromium 不划算；
> 用「手机可见动作数 == 4」这类源码断言挡回归，真实挤压靠手测（评审小克提过，我认这个取舍并写进了方案）。
