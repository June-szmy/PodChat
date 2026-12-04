# 施工单 B（v2 待确认）：Markdown 第二轮

> 触发：六月 2026-11-27 交办「然后做 Markdown 第二轮」；v0.21.12 收工时整轮移出
> （`CHANGELOG-v0.21.12.md` §9：`accept-markdown` / `remark-gfm` / chip 修复 / `expected-fail` 基建）。
> 基线：**v0.21.12 / 83 套 2900 项**。
> 评审记录：`docs/reviews/REVIEW-20261127-施工单AB-第1轮.md`（猫猫 / 千问 / 小克）
> by 知理 · 2026-11-27 03:4x

---

## 0.1 v1 → v2 改了什么（评审后）

| # | 评审意见 | 谁提 | 处理 |
|---|---|---|---|
| 1 | `urlTransform` 要带 `key === 'href'`，否则图片 `src` 也被放行 | 小克 | 收 |
| 2 | `decodeURIComponent` 会抛 `URIError`（`%zz`）→ 整条消息白屏；transform 与 `linkKind` 双保险 | 千问/小克 | 收 |
| 3 | `linkKind` 不合法必须降级纯文本，**绝不回退成 `<a href="podchat-file:…">`** | 猫猫/千问 | 收 |
| 4 | 验收不能自己拼 `<ReactMarkdown>` 绕开组件本体 → 拆无 CSS 依赖的 `MarkdownCore` | 猫猫/千问 | 收 |
| 5 | `components` 映射搬进 `lib/md.ts` 依赖注入，验收用「真映射 + stub 组件」 | 小克 | 收 |
| 6 | 加符号断言「`Markdown.tsx` 真的用了 `MarkdownCore`」，否则拆壳后漏接线照样全绿 | 千问 | 收 |
| 7 | 工具卡 `brief` 改 `chipsOnly`（`<pre>` 语义 + 外链钓鱼面） | 三人一致 | 收 |
| 8 | bug C 的区间扫描要放到 `wrapLine` 整行做（反引号切分会拆散链接） | 猫猫 | 收 |
| 9 | 只豁免**真链接/图片**（`]` 后跟 `(` 或 `[`），普通方括号与未闭合 `[` 照旧出 chip | 三人一致 | 收 |
| 10 | 补图片 alt 阴性、普通方括号阳性、未闭合方括号阳性、嵌套取最外层 | 千问/猫猫 | 收 |
| 11 | `expected-fail` 不做，但**验收要「先写、先在未修代码上看红、再修再绿」** | 小克 | 收（这条比 xfail 基建硬） |
| 12 | XSS 补：围栏内容注入、围栏语言标识注入、`title`/`alt` 属性注入、`dangerouslySetInnerHTML` 静态闸 | 小克 | 收 |
| 13 | 渲染路径里不能有 `typeof window` 分支（否则 SSR 验的是服务端那半） | 千问 | 收（grep 断言） |

---

## 0. 一句话

修**三个真 bug**（真渲染复现）：
① `podchat-file:` 被 `defaultUrlTransform` 清成空 href → **裸路径与行内代码的 chip 全是坏链接**；
② `remark-gfm` 没装 → **表格永远纯文本**（表格样式是死代码）；
③ 链接文字里出现路径时被包成 chip → **嵌套链接非法，外层链接整条不解析**。
再补工具卡片里路径 chip（`chipsOnly`），新套 `accept-markdown`（约 **47** 项）。
**runner 不动**：`expected-fail` 不做，改用「先红后绿」证明断言有牙（§5）。

---

## 1. 取证

### 1.1 bug A：`podchat-file:` 被清空（真渲染复现）

```
IN : "[裸路径](podchat-file:self%2Fa.md)"      OUT: <p><a href="">裸路径</a></p>
IN : "[相对](shared/a.md)"                     OUT: <p><a href="shared/a.md">相对</a></p>
```

`filepaths.ts:187` 把裸路径/行内代码包成 `[label](podchat-file:…)`；`Markdown.tsx` 的 `a` 组件
只认 `href.startsWith('podchat-file:')`，拿到的却是 `''`（v9 默认 `defaultUrlTransform`
只放行 http/https/mailto/tel/xmpp + 相对地址）。**裸路径会渲染成一个看着像链接、点不动的文字**。

### 1.2 bug B：没有 `remark-gfm`

```
IN : "| a | b |\n| --- | --- |\n| 1 | 2 |"   OUT: <p>| a | b | …（整块当文本）
IN : "~~删~~ 和 <b>html</b>"                OUT: <p>~~删~~ 和 &lt;b&gt;html&lt;/b&gt;</p>
```

`Markdown.tsx:109-113` 有 table 的 `styles.tableWrap`/`styles.table`，但 `remarkPlugins` 没配。
HTML 被转义是**对的**，别动。

### 1.3 bug C：链接文字里的路径把外层链接弄坏

```
IN : "[看 self/a.md 说](https://example.com)"
OUT: <p>[看 <span data-chip="self/a.md">self/a.md</span> 说](https://example.com)</p>
```

`wrapPlain` 只跳「路径紧跟 `](` 的目标」（`filepaths.ts:238-240`），没处理链接文字。

### 1.4 第四个缺口：工具卡片里的路径不是 chip

`ToolCallCard.tsx:37` 把 `it.brief` 塞进 `<pre>`（KNOWN-ISSUES 第一节第 3 条，从 v0.18.0 挂着）。

### 1.5 现状里**不要顺手改**的

| 现状 | 为什么保留 |
|---|---|
| 不开 `rehype-raw` | HTML 一律转义；v0.21.12 真渲染探过 9 个 payload |
| 外链图片默认折叠 | 防追踪像素 |
| 流式期间不渲染 chip | 半截路径会闪 |
| 识别是语法层面、不 stat | 打错字也变 chip，点开 404 再说 |

★ 已知怪相、本轮不改：行内三反引号（不在行首）会让反引号切分错位，把 markdown 源码漏进 `<code>`。
**记 KNOWN-ISSUES（是「不修」不是「待修」），不写 xfail 断言**（把坏行为锁成绿 = 给坏行为发合格证）。

---

## 2. 设计

### 2.1 分层（三层，别搅在一起）

```
filepaths.ts（纯文本层）
  ├─ findVirtualPaths / inlineCodePath / wrapVirtualPathsForMarkdown   ← 已有
  ├─ splitPathSegments(text) → Array<{t:'text',v}|{t:'chip',path,label}>   ← 新（chipsOnly 用）
  └─ linkLabelRanges(line) → 区间数组                                   ← 新（只在 Markdown 层用）

lib/md.ts（渲染判据层，无 CSS、无 DOM）
  ├─ MD_REMARK_PLUGINS = [remarkGfm]
  ├─ mdUrlTransform(url, key)            ← key==='href' 才放行 podchat-file:
  ├─ linkKind(href, { selfAgent })       ← 'chip' | 'external' | 'text'；decode 带 try/catch
  ├─ imagePolicy(src)                    ← 'inline' | 'collapsed'
  └─ buildMdComponents({ Chip, Img, CodeBlock, Table })   ← 依赖注入的 components 映射

components/MarkdownCore.tsx（新，无 CSS module 依赖；styles 走可选 prop）
components/Markdown.tsx（薄壳：传 CSS styles + 真组件）
```

★ 为什么这么拆（评审逼出来的）：
- `lib/md.ts` 纯判据 → 验收能 `import` 真判据；
- `MarkdownCore` 无 CSS → 验收能 **`react-dom/server` 真渲染组件本体**，而不是自己拼一个假映射；
- `buildMdComponents` 依赖注入 → 「href 怎么变 chip」的映射逻辑**只有一份**，验收传 stub 组件也能验到真判据。

### 2.2 安全口径（三处收紧）

```ts
export function mdUrlTransform(url: string, key?: string): string {
  if (key !== 'href') return defaultUrlTransform(url);          // ① 图片 src 不放行
  if (!url.startsWith('podchat-file:')) return defaultUrlTransform(url);
  try { decodeURIComponent(url.slice('podchat-file:'.length)); return url; }
  catch { return ''; }                                          // ② 坏百分号 → 清空，不抛
}
```

- `linkKind` 里再包一层 try/catch（双保险）；判不合法 → `'text'`，渲染纯 `<span>`，
  **绝不回退成 `<a href="podchat-file:…">`**（私有 scheme 零机会落进真 DOM 的 href）。
- 大小写：`startsWith` 区分大小写，`PODCHAT-FILE:` 走默认被清空 —— 保守方向，**不加 `toLowerCase`**。
- 不开 raw、不改 `rel`/`target`。

### 2.3 工具卡片：`chipsOnly`（不经过 Markdown）

- `splitPathSegments(brief)` 在**纯文本层**切；`ToolCallCard` 在 `<pre>` 里逐段渲染：
  text 段原样（换行/缩进/`**`/`|` 一律不动），chip 段渲染 `<FileChip>`。
- 20 个上限沿用。
- ★ **不**套 `linkLabelRanges`：`brief` 是纯文本，没有真链接，套了反而白丢 chip。
- `rawBody`（JSON）**不做** chip。

### 2.4 bug C 的正确修法（`wrapLine` 整行做，不是 `wrapPlain`）

```
wrapLine(line):
  1. 先扫反引号 span（记录位置，只用于第 2 步配对时跳过 span 里的 [ ] ，不在此处替换）
  2. 在不含 span 的字符里扫链接结构，记成**禁包区间**：
     · [label] / ![alt] 后紧跟 (target)          → 区间 = label + target
     · [label][] / [label][ref]                     → 区间 = label（空引用也算）
     · 行首 [ref]: url（引用定义）                  → 区间 = [ref]: + 后面的 url
     · 嵌套 [a [b] c](url) → 按配对栈取**最外层**
  3. 再切段：**禁包区间优先级最高**（区间里的一切原样输出，连反引号也不走 inlineCodePath）
     → 其次 span 内走 inlineCodePath → 其余走 wrapPlain
```

★ 为什么必须在整行做（猫猫）：反引号切分会把链接拆散 ——
``[看 `self/a.md` 说](url)`` 里行内代码那段照样会被包成 chip，外层链接一样炸；
``[看 `foo` 和 self/a.md](url)`` 连 `[` `]` 都被切到两段里。
★ 为什么只豁免**真链接**（三人一致）：`[self/a.md]`、`[日志] self/a.md` 这种纯方括号标注很常见，
一刀切会把正常 chip 全误杀。
★ 引用定义（`[ref]: url`）要**连后面的 url 一起豁免**，否则 `[ref]: shared/a.md` 的目标会被包坏（猫猫补）。

### 2.5 GFM 边界

| 语法 | 做什么 | 注意 |
|---|---|---|
| 表格 | 允许；套 `tableWrap` 横向滚动 | 窄屏横滚 |
| `~~删除线~~` | 允许 | — |
| 任务列表 | 复选框 `disabled`，不可点 | — |
| 自动链接 | 允许，仍走 `defaultUrlTransform` | — |
| 表格内 chip | 解析前已换成链接，GFM 解析后是单元格里的链接 | 真渲染断言 |

### 2.6 顺带确认（只加断言）

`**self/a.md**` 仍出 chip；`__self/a.md__` **不出**（下划线是文件名的一部分）；代码块里的不出。

---

## 3. 验收（新套 `accept-markdown`，约 47 项）

运行：**node 里 `react-dom/server` 真渲染 `MarkdownCore`**（不装 jsdom，§4）。

| 组 | 项数 | 验什么 |
|---|---|---|
| XSS | 14 | `<script>` / `<img onerror>` / `href=javascript:` / `<iframe>` / `<svg onload>` / `<object>` / `<embed>` / `<base>` / `<style>` / `data:text/html` 链接 / HTML 注释 / **围栏内容 `</code></pre><script>`** / **围栏语言标识注入** / **`title`/`alt` 属性注入** |
| 静态闸 | 3 | `apps/web/src` 里 `dangerouslySetInnerHTML\|innerHTML` 只许白名单（shiki 那处）；`Markdown.tsx` import `MarkdownCore` 命中 = 1；渲染路径里没有 `typeof window` |
| 护栏 | 5 | 不开 raw（`<b>` 仍转义）、外链 `rel="noreferrer noopener"`+`target=_blank`、图片默认折叠（`imagePolicy`）、流式 `chips={false}` 不产 chip、一条消息最多 20 个 |
| chip | 11 | 裸路径 / 行内代码 / 显式链接 / 目录 / `:12-30` / 中文紧贴 / 代码块内不出 / `__bold__` 不出 / **链接文字里不出（外层链接仍解析）** / **普通方括号 `[self/a.md]` 仍出** / **未闭合 `[看 self/a.md` 仍出** |
| chip 边界 | 3 | 嵌套 `[a [b] c](url)` 取最外层；``[看 `self/a.md` 说](url)`` 外层链接正常且无 chip；图片 alt 里路径不出 chip |
| GFM | 6 | 表格 → `<table>`（含 wrap）/ 删除线 → `<del>` / 任务列表复选框 / 自动链接 / 表格单元格里的 chip / 表格不误吃普通文本 |
| 工具卡 | 3 | `brief` 里路径变 chip；`**x**` 原样；换行与缩进原样 |
| 图片 src | 2 | `![x](podchat-file:…)` 的 src 被清（不是未知 scheme 进 `src`）；`PODCHAT-FILE:` 大写被清 |

★ 断言写法（防符号断言）：
- 断言**真渲染出来的 HTML**，不是「文件里有 `remarkGfm`」；
- 断言 `href` 的实际值（bug A 只有在真渲染里才暴露成 `href=""`）；
- 阴性至少 4 条：`javascript:` 无 href、代码块内无 chip、链接文字内无 chip、坏百分号不炸且不出 chip。

### 3.1 ★ 先红后绿（替代 expected-fail，小克提的）

排期把**写验收提前到第 1 步**：

1. 先写 `accept-markdown`（对**未修**的代码跑）→ 记录 bug A/B/C 对应的那几条**是红的**（输出贴进 changelog）；
2. 再修 A/B/C；
3. 再跑 → 同一批断言变绿。

这条同时满足「断言要能失败」（项目验收哲学）和「不需要改 runner」。`expected-fail` 基建**不做**（§5）。

---

## 4. 关于 jsdom：不装

- 要断言的是「Markdown → 安全的 DOM 结构」，`renderToStaticMarkup` 就够（已用真模块验证：
  `tmp/probe-md3.mts` 用 tsx 直接 import 了 `filepaths.ts` + `react-markdown` 并真渲染）。
- jsdom 只多覆盖事件层 / effect 层；事件层（点 chip 开预览）在人工清单里。
- ★ 但 SSR 的盲区要写清：`useEffect` 不执行（shiki 高亮就是 effect）、`typeof window` 分支只走服务端那半
  —— 所以补「静态闸」那 3 条断言把这两类挡住。
- `RemoteImage` 的折叠判据抽成纯函数 `imagePolicy()`，SSR 也能断言。

---

## 5. `expected-fail`：不做（三人一致）

- 三个 bug 全修 → 零订阅者；`X/Y 通过` 行是 83 套共用的解析契约，为零收益动它不值。
- 唯一「已知怪相」（行内三反引号）**不该写成断言**：把坏行为锁成绿等于发合格证；记 KNOWN-ISSUES 就够。
- 用 §3.1 的「先红后绿」补上「验收从没红过」这个洞，零基建。
- 决策 + 理由写进 changelog 一句话，防下轮再被翻出来。

---

## 6. 排期（每步能停）

| 步 | 内容 | 验收 | 可停 |
|---|---|---|---|
| 0 | **零行为拆壳**：把 `Markdown.tsx` 拆成 `MarkdownCore` + 薄壳、抽 `lib/md.ts`，**不改任何判据** | 现有 chip/GFM 行为与改前一样（手测 + 现套不红） | ✅ |
| 1 | 先写 `accept-markdown`，对未修代码跑 → 记红 | 红的那几条落在 bug A/B/C（**不是 MODULE_NOT_FOUND** —— 猫猫点的那条） | ✅ |
| 2 | 接 `mdUrlTransform` + `linkKind`（bug A + DI） | 手测裸路径能点开；chip 组转绿 | ✅ |
| 3 | 装 `remark-gfm` + 插件（bug B） | 手测表格/删除线/任务列表 | ✅ |
| 4 | `wrapLine` 整行区间扫描（bug C） | 手测 `[看 self/a.md 说](网址)` | ✅ |
| 5 | 工具卡 `chipsOnly` | 手测一张工具卡（换行/缩进不变） | ✅ |
| 6 | 全绿 + 人工清单补 Markdown 段 | **47** 项绿 | — |
| 7 | 全量回归 + 账本 + `SUITES.md` | 84 → 85 套（A 收工是 84） | — |

## 7. 风险

| 风险 | 缓解 |
|---|---|
| `remark-gfm` 把「`| a | b |` + 分隔行」的普通文本变表格 | 只影响含 `---` 分隔行的块；先扫一遍 live 消息样本 |
| chip 修好后坏链接变能点 → 点开 404 | 已知取舍；验收锁「打错字也变 chip」 |
| `linkLabelRanges` 写错会误杀正常 chip | 纯函数 + 真渲染双验；阳性 3 条（普通方括号/未闭合/嵌套） |
| 拆 `MarkdownCore` 后旧 JSX 残留在 `Markdown.tsx` | 符号断言「import 命中 = 1」+ 真渲染验 Core |
| 装依赖动双 lockfile | 两边一起改，`npm ls remark-gfm` + build 双验 |
| SSR 看不见 effect（shiki 高亮） | 静态闸 + 人工清单各一条 |

## 8. 请确认（v2）

1. v2 的 13 条改动（§0.1）有没有**改错或漏掉**的？
2. §3.1「先红后绿」是否足够替代 `expected-fail` 基建？（我判足够）
3. bug C 的整行区间扫描（§2.4）还有没有漏的语法形态？（例如引用定义 `[ref]: url`、`![alt][ref]`）
