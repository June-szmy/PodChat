# 施工单 B（v1 待评审）：Markdown 第二轮

> 触发：六月 2026-11-27 交办「然后做 Markdown 第二轮」；v0.21.12 收工时把它整轮移出
> （`CHANGELOG-v0.21.12.md` §9：`accept-markdown` / `remark-gfm` / chip 修复 / `expected-fail` 基建）。
> 基线：**v0.21.12 / 83 套 2900 项**。
> by 知理 · 2026-11-27 03:0x

---

## 0. 一句话

修**三个真 bug**（我已在 node 里真渲染复现）：
① `podchat-file:` 被 react-markdown 的 `defaultUrlTransform` 清成空 href → **裸路径与行内代码的 chip 全是坏链接**；
② `remark-gfm` 没装 → **表格永远是纯文本**（`Markdown.tsx` 里那套表格样式是死代码）；
③ 链接文字里出现路径时，`wrapPlain` 把它包成 chip → **嵌套链接非法，外层链接整条不解析**。
再补工具卡片里的路径 chip，新套 `accept-markdown`（约 34 项）。
**runner 不动**——`expected-fail` 我的判断是先不做（§5，请评审明确拍）。

---

## 1. 取证

### 1.1 bug A：`podchat-file:` 被清空（真渲染复现）

`lib/filepaths.ts:187` 把裸路径与行内代码包成 `[label](podchat-file:<encoded>)`。但：

```js
// node tmp/probe-md.mjs 的真实输出（react-markdown@9 + renderToStaticMarkup）
IN : "[裸路径](podchat-file:self%2Fa.md)"
OUT: <p><a href="">裸路径</a></p>        ← href 被清成空串
IN : "[相对](shared/a.md)"
OUT: <p><a href="shared/a.md">相对</a></p>  ← 相对地址放行
```

react-markdown v9 默认走 `defaultUrlTransform`（只放行 http/https/mailto/tel/xmpp + 相对地址），
**未知 scheme 一律变空串**。`Markdown.tsx` 的 `a` 组件只认 `href.startsWith('podchat-file:')`，
拿到的却是 `''` → 落到普通 `<a>` 分支。

**所以后果不是「不渲染 chip」这么轻**：裸路径会渲染成一个**看起来像链接、点不动的文字**
（`.link` 样式），比纯文本更误导。显式写的 `[看这](shared/a.md)` 反而是好的 —— 这正好对上
v0.21.12 计划里那句「4 条能工作的正常绿 + 4 条坏掉的 expected-fail」。

### 1.2 bug B：没有 `remark-gfm`

同一个探针：

```
IN : "| a | b |\n| --- | --- |\n| 1 | 2 |"
OUT: <p>| a | b |
     | --- | --- |
     | 1 | 2 |</p>          ← 表格没解析，连 <table> 都没有
IN : "~~删~~ 和 <b>html</b>"
OUT: <p>~~删~~ 和 &lt;b&gt;html&lt;/b&gt;</p>   ← 删除线没渲染；HTML 被转义（这是对的，别动）
```

`Markdown.tsx:109-113` 给 `table` 写了 `styles.tableWrap` + `styles.table`，
但 `remarkPlugins` 没配——**那两行样式从来没被用上**。

### 1.3 bug C：**链接文字里的路径会把外层链接弄坏**（探针顺带挖出来的）

```
IN : "[看 self/a.md 说](https://example.com)"
OUT: <p>[看 <span data-chip="self/a.md">self/a.md</span> 说](https://example.com)</p>
      ↑ 外层链接整条没解析，方括号和 URL 直接漏成正文
```

`wrapPlain` 只跳「路径紧跟 `](` 的链接目标」这一种（`filepaths.ts:238-240`），
**没处理链接文字（label）里的路径**：包成 chip 链接后变成 `[看 [self/a.md](podchat-file:…) 说](https://…)`
—— 嵌套链接是非法 Markdown，解析器直接放弃外层。

改法（小）：`wrapPlain` 先扫出所有 `[...]` 标签区间与 `![...]` 图片标签区间，
落在区间内的路径**不包**（保持纯文本，外层链接正常）。要能断言，所以仍放在纯函数里。

### 1.4 第三个缺口：工具卡片里的路径不是 chip

`ToolCallCard.tsx:37` 把 `it.brief` 塞进 `<pre>{it.brief}</pre>`；KNOWN-ISSUES 第一节第 3 条
（「工具卡片里的路径还不是 chip」）从 v0.18.0 挂到现在。

### 1.5 现状里**不要顺手改**的四条

| 现状 | 为什么保留 |
|---|---|
| 不开 `rehype-raw` | HTML 一律转义（上面 `<b>` 那条）；v0.21.12 真渲染探过 9 个 payload，XSS 面干净 |
| 外链图片默认折叠 | 防「打开会话就被追踪像素上报」 |
| 流式期间不渲染 chip | 半截路径会闪成 chip 又变长 |
| 识别是语法层面、不 stat | 打错字也变 chip，点开 404 再说（v0.18.0 的取舍） |

★ 另有一条**已知怪相、本轮不改**：行内写三个反引号（```` ```self/d.md``` ```` 且不在行首）
会让 `wrapLine` 的反引号切分错位，把 markdown 源码漏进 `<code>`。行首围栏是正确的（跳过），
行内三反引号本来也不是合法语法 —— 记进 KNOWN-ISSUES，不为它加解析。

---

## 2. 设计

### 2.1 抽 `lib/md.ts`（纯模块，验收直接 import）

把「渲染判据」从组件里搬出来，组件只负责「判据 → JSX」。导出：

| 导出 | 内容 | 谁用 |
|---|---|---|
| `MD_REMARK_PLUGINS` | `[remarkGfm]` | `Markdown.tsx` / 验收 |
| `mdUrlTransform(url)` | `podchat-file:` 原样返回；其余 `defaultUrlTransform(url)` | `Markdown.tsx` |
| `linkKind(href)` | `'chip' \| 'external' \| 'text'`（chip 的判据；`self/` 无归属时是 `text`） | `Markdown.tsx:54-83` |
| `imagePolicy(src)` | `'inline' \| 'collapsed'` | `RemoteImage` |
| `inlineCodeTarget(inner)` | 复用 `filepaths.ts` 的 `inlineCodePath` | `Markdown.tsx:89` |

★ 两个理由都成立才抽：① 验收要能 `import` 真判据（不然只能验 `filepaths` 那半）；
② 验收要在 **node 里真渲染**，而组件文件 import 了 `*.module.css`（tsx/node 都加载不了）——
判据一旦在纯模块里，验收就能用 `react-dom/server` 真渲染 + 真断言。

★ 我已经验证过这条路能跑：`tmp/probe-md3.mts` 用 tsx 直接 import 了真实的
`apps/web/src/lib/filepaths.ts` + `react-markdown` + `renderToStaticMarkup`，正常出 HTML。

### 2.2 安全口径（只放行一个 scheme，别放松别的）

```ts
export function mdUrlTransform(url: string): string {
  return url.startsWith('podchat-file:') ? url : defaultUrlTransform(url);
}
```

- `podchat-file:` **不会出现在真 DOM 的 href 里**：`a` 组件命中 `linkKind === 'chip'` 就渲染
  `<FileChip>`（`<button>`），不是 `<a>`。它只是我们在 markdown 层的私有协议。
- `javascript:` / `data:` / 其它未知 scheme 继续被 `defaultUrlTransform` 清空（探针已验证）。
- 不开 raw、不改 `rel`/`target`。

### 2.3 工具卡片

- `it.brief` 改成 `<Markdown text={brief} chips />`（Markdown 组件的 chip 模式已支持），
  外层保留等宽 + 小字号；`brief` 里的换行按 Markdown 段落处理。
- **`rawBody`（JSON）不做 chip**：JSON 里全是路径，全变 chip 会吃掉 20 个额度且不可读。
- ★ 一个取舍：`brief` 里可能出现 `**`、`_` 这类字符被我当 Markdown 解析（比如路径带下划线）。
  缓解：`brief` 是工具层自己拼的摘要（格式受控），先观察；真出问题再给 `chipsOnly` 模式
  （只做 chip 替换、不解析 Markdown）。这条写进 §7 风险。

### 2.4 GFM 的边界

| 语法 | 做什么 | 注意 |
|---|---|---|
| 表格 | 允许；套 `styles.tableWrap` 横向滚动 | 窄屏会横滚，这是现有样式 |
| `~~删除线~~` | 允许 | — |
| 任务列表 | 只渲染复选框（`disabled`，不可点） | 别让人以为能勾 |
| 自动链接 | 允许（手写 URL 变链接） | 仍走 `defaultUrlTransform` |
| 表格里的 chip | `wrapLine` 在解析前就换成 `[x](podchat-file:…)`，GFM 解析后是单元格里的链接 | 要真渲染断言 |

### 2.5 顺带确认（不改代码，只加断言）

- `**self/a.md**` 里 chip 仍然成立（`*` 是左边界）。
- `__self/a.md__` **不识别**（下划线是文件名的一部分，v0.18.0 的既定取舍）—— 写进验收，别让后人当 bug 修。
- 代码块里的路径**不识别**（`wrapVirtualPathsForMarkdown` 有围栏跳过）。

### 2.6 bug C 的修法（`lib/filepaths.ts` 的 `wrapPlain`）

```ts
// 伪代码：先算「不许包的区间」= 所有 [label] 与 ![alt] 的内部，再统一包
function linkLabelRanges(text: string): Array<[number, number]> { … }   // 括号配对、跳过转义 \[ \]
```

- 落在区间内的路径**保持纯文本**（外层链接照常解析、chip 少一个，宁缺毋滥）。
- 区间扫描要处理：转义 `\[`、图片 `![alt](src)`、行内代码（已经有切分，不会进来）、嵌套 `[a [b] c]`（按配对栈取最外层）。
- 验收用真渲染：`[看 self/a.md 说](https://example.com)` 必须渲染成 `<a href="https://example.com">看 self/a.md 说</a>`，
  且里面**没有** chip。

---

## 3. 验收（新套 `accept-markdown`，约 34 项）

运行方式：**node 里 `react-dom/server` 真渲染**（不装 jsdom，理由见 §4）：

| 组 | 项数 | 验什么 |
|---|---|---|
| XSS | 12 | `<script>` / `<img onerror>` / `<a href="javascript:">` / `<iframe>` / `<svg onload>` / `<object>` / `<embed>` / `<base>` / `<style>` / `data:text/html` 链接 / HTML 注释 / 混合 payload —— 断言输出里没有可执行面、`href` 不是 `javascript:`、`<img>` 外链被占位组件替换 |
| 护栏 | 5 | 不开 raw（`<b>` 仍转义）、外链 `rel="noreferrer noopener"` + `target=_blank`、图片默认折叠、流式中 `chips={false}` 不产出 chip、一条消息最多 20 个 chip |
| chip | 9 | 裸路径 / 行内代码 / 显式链接 / 目录 / `:12-30` 行号 / 中文紧贴 / 代码块内不识别 / `__bold__` 不识别 / **链接文字里的路径不包（外层链接仍能解析）** |
| GFM | 6 | 表格 → `<table>`（含 wrap 容器）/ 删除线 → `<del>` / 任务列表复选框 / 自动链接 / 表格单元格里的 chip / 表格不误吃普通文本 |
| 工具卡 | 2 | `brief` 里路径变 chip；`rawBody` 保持纯文本 |

★ 关键断言写法（避免「符号断言」）：
- 断言 **渲染后的 HTML 字符串**（真 DOM 结构），不是「文件里有 `remarkGfm` 这个词」；
- 断言 **`href` 的实际值**（bug A 只有在真渲染里才暴露成 `href=""`）；
- 至少两条阴性：`javascript:` 必须**没有** href、代码块里的路径必须**没有** chip。

---

## 4. 关于 jsdom：不装

- 我们要断言的是「Markdown → 安全的 DOM 结构」，`react-dom/server` 的 `renderToStaticMarkup`
  在 node 里就能跑（上面几个探针就是这么做的），不需要 DOM。
- jsdom 的成本：一个新 dev 依赖 + 环境初始化；而且 `*.module.css` 仍要 mock —— 换来的只有
  「事件层可测」，而事件层（点击 chip 开预览）本来就在人工清单里。
- 结论：**抽 `lib/md.ts` 代替 jsdom**。这也是 §2.1 的第二个理由。

---

## 5. `expected-fail`：我的判断是**这一轮不做**（请评审重点拍）

### 5.1 背景

v0.21.12 时的计划是：`accept-markdown` 的 chip 断言分两组 ——
4 条锁「现在能工作的」正常绿、4 条锁「现在坏掉的」标 `expected-fail`；
语义是**不计通过数、不阻塞、一变绿就报警**。当时猫猫把这件事移出本轮的理由是
「改公共 runner 不算零风险」，我核过：`scripts/` 全仓 `xfail|expected-fail` **0 命中**，确实要新造。

### 5.2 现在的变化

三个 bug 这一轮全修 → **没有已知坏行为需要挂 xfail**。
为「零订阅者」的基建去动 83 套的计数口径（账本 details、并行对账、退出码），
风险和收益不成比例。上一轮我已经因为「为凑需求动了不该动的东西」吃过教训（v0.21.12 教训②）。

### 5.3 如果评审坚持要做，最小实现（我按这个写，约 +1 套 8 项）

- `scripts/lib/ok.mjs` 加 `xf(cond, name)`：失败记 **xfail**（不计入 `pass`/`total`），
  通过记 **XPASS** 并打 `⚠⚠` 一行；**套件退出码不变**（不阻塞）。
- `accept-parallel` / `accept-all` 的 `X/Y 通过` 行后面加 `（xfail N / xpass M）`，账本 details 加两个可选字段。
- `accept-xfail`（新套，8 项）：用一个假套件脚本验 xfail 失败 / XPASS 通过 / 计数不串三种形态。
- ★ 风险点：`X/Y` 那一行的**格式**是所有 83 套共用的解析契约（`accept-count` 靠正则抓）。
  改格式必须同时改解析，且**负向用例**（格式变了要红，不能静默算成 0）。

### 5.4 我为什么倾向不做

「宁可少一个基建，也不要一个没人用的基建」——没人用的基建不会在半年后还保持正确，
而下一次真需要时它已经和 runner 漂开了。等**真的有**已知坏行为要锁的时候再做，
那时才有真实用例可以验它。

---

## 6. 排期（每步能停）

| 步 | 内容 | 验收 | 可停 |
|---|---|---|---|
| 1 | `lib/md.ts` + `Markdown.tsx` 接线（bug A） | 手测：裸路径能点开预览 | ✅ |
| 2 | 装 `remark-gfm` + 插件（bug B） | 手测：表格/删除线/任务列表 | ✅ |
| 3 | `wrapPlain` 链接文字区间（bug C） | 手测：`[看 self/a.md 说](网址)` 链接正常 | ✅ |
| 4 | 工具卡片 `brief` 变 chip | 手测一张工具卡 | ✅ |
| 5 | `accept-markdown` 34 项 | 全绿 | ✅ |
| 6 | 人工清单补 Markdown 段（GFM 在窄屏、工具卡 chip、代码块不识别） | 六月点 | — |
| 7 | 全量回归 + 账本 + `SUITES.md` | 83 → 84 套 | — |

## 7. 风险

| 风险 | 缓解 |
|---|---|
| `remark-gfm` 会把「形如 `\| a \| b \|` + 分隔行」的普通文本变表格 → 误伤 | 只影响含 `---` 分隔行的块；先扫一遍 live 消息看有没有这种写法 |
| chip 修好后「坏链接」变「能点」→ 点开可能 404（识别是语法层面） | 已知取舍；验收里写一条「打错字也变 chip」的断言，别让后人当 bug |
| `brief` 当 Markdown 解析可能吃掉 `**`/`_` | 先观察；必要时加 `chipsOnly` 模式（只替换 chip、不解析） |
| 表格在手机窄屏溢出 | 已有 `tableWrap` 横向滚动；人工清单验一条 |
| 装依赖动 lockfile 双份（npm + pnpm 并存） | 两边一起改，`npm ls remark-gfm` + build 双验 |
| bug C 的区间扫描写错会连累正常 chip | 纯函数 + 真渲染双验：正常路径仍要出 chip（阴性与阳性各 2 条） |

## 8. 请评审回答（4 条）

1. **§1.1 的根因判断**：`defaultUrlTransform` 清空 `podchat-file:` —— 有没有比「加 urlTransform」更稳的修法？
   （比如改成相对地址 `?f=self/a.md`、或不用链接而用占位符后替换）
2. **§4 不装 jsdom**：用 `react-dom/server` 真渲染够不够？有没有哪类风险只有 jsdom 能覆盖？
3. **§5 `expected-fail`**：我主张这轮不做（零订阅者）。你同意还是有必须做的理由？
4. **§2.3 工具卡**：`brief` 直接当 Markdown 渲染，还是只做「chip 替换、不解析 Markdown」的 `chipsOnly` 模式？

> 本单不含小活批（另一份 `PLAN-20261127-A-小活批与左栏菜单-v1.md`）。
