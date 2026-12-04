# v0.18.0 · 路径可点 + 文件预览（消息里的 `self/…` 终于不是死文本）

> by 知理 · 2026-11-23 · 设计稿 `docs/design/DESIGN-v0.18-draft.md`（两轮三人评审，§8 八条最终决定）
> **无 schema 变更**

## 0. 一句话

v0.14 ~ v0.17 把 agent 的文件能力做齐了，但**人看这些文件的路**只有「设置页」和「猜」。
这一版补第一段：agent 在消息里说的 `self/…` / `shared/…` / `extra/…` 现在能点开预览。

## 1. 识别规则（12 条，两轮评审逐条敲的）

纯函数在 `apps/web/src/lib/filepaths.ts`，验收 `accept-filepaths` 32 项直接 import。

| 规则 | 值 / 做法 |
|---|---|
| 根 | 只认 `self/` `shared/` `extra/`（**没有四个根**） |
| 形态 | 至少两段，且「末段有扩展名」或「以 `/` 结尾（目录）」 |
| 字符 | `[A-Za-z0-9_\-./\u4e00-\u9fa5]`，**不含空格** |
| 左边界 | 前一个字符不能是 `[A-Za-z0-9_./\\@-]`（防 `myself/`、`../self/`、URL、邮箱） |
| 右边界 | 空白 / 半角标点 / 全角标点（`，。；：、（）【】《》「」『』！？`） |
| 中文紧贴 | 贪婪后回退到最后一个扩展名；**回退后必须紧跟边界**（`report.md.bak` 不许退成 `report.md`） |
| 行内反引号 | 整段恰好是路径才认；允许 `:12` / `:12-30` 行号后缀（识别时剥掉） |
| 代码块 | 围栏里**一律不认**；`cat shared/a.md` 这种带命令的不认 |
| Markdown 链接 | `[看这](shared/a.md)` 交给 `a` 组件变 chip，正文不重复包 |
| 流式 | 消息 `status='done'` 之后才渲染（半截路径会闪） |
| 上限 | 一条消息最多 20 个 chip |
| 存在性 | **只做语法**，不 stat；点开 404 再说 |

**明确的取舍**：`__bold__` 包起来的路径不识别（下划线是文件名的一部分，全局剥会剥坏 `design_v2_final.md`）；
`shared/README` 这种无扩展名文件不识别。两条都写进验收。

## 2. 归属规则（谁的 `self/`）

- **私聊**：直接绑对方（唯一成员）；
- **群聊**：只认「agent 自己发的消息」——绑发送者的工作区；**用户正文里的 `self/…` 不渲染 chip**（宁缺毋滥，不猜）；
- `shared/` / `extra/` 不需要 agent，任何消息都能点。

## 3. 预览接口

```
GET /api/files/preview?path=&agent=&chat=   → JSON（文本 / pdf 抽文 / 图片标记 / binary + 备注）
GET /api/files/raw?path=&agent=&download=1  → 流式原文件
```

| 类型 | 预览 | 下载口 |
|---|---|---|
| 文本（`TEXT_EXTS` 除 html/svg） | 前 **64KB**（按字节）+ 编码回退 GBK | `text/plain` + `inline` |
| pdf | v0.17.2 抽出来的文本（命中缓存） | `application/pdf` + `inline` |
| png/jpg/webp/gif ≤10MB | `image/*` | `inline` |
| `.html` / `.svg` | **不给预览**（`kind=binary` + 明说） | `text/plain` + **attachment**（防存储型 XSS） |
| 其它 | 只给下载 | `octet-stream` + attachment |

其它口径：
- `root=self` 时 **agent 必填**；带 `chat` 时校验 agent 是该群成员（403）；
- 路径一律过 `resolvePath` + realpath（`..` / 绝对路径 / 符号链接跳出全拒）；
- **预览不写审计**（审计是 agent 行为的账本；用户看自己的东西不该刷账本）；
- **限流 30 次 / 10 秒**，超了 429 并打一行进程日志（`[preview] rate limited`，不进审计）。

## 4. 界面上

- 消息正文里的路径 → 📄/📁 chip（`FileChip`），点开右侧预览浮层（Esc / 点遮罩关闭）；
- 目录 chip 点开 → 右栏「文件」抽屉并定位（v0.18.1）；
- 文件卡片（聊天里的附件）保持原样：点开 `/api/blobs/<hash>`，图片和 pdf 浏览器自己能预览。

## 5. 验收

- `accept-filepaths` 32 项：12 条识别规则的正反面 + 渲染前处理（围栏/行内代码/链接）+ 接线断言；
- `accept-preview` 28 项：64KB 截断、GBK、`.html`/`.svg` 不给预览、raw 头（inline/nosniff/attachment）、
  `self` 必填 agent、跨群 403、**预览不写审计**、限流 429 + 日志、接线断言。

## 6. 诚实边界

- **工具卡片里的路径还不是 chip**（它们显示的是「写了 self/a.md」这种结果摘要，不是正文 Markdown）；
- 预览只读：不提供「在这里编辑」；
- 限流是**进程内**计数（单实例够用；多进程不在保护范围）；
- 识别是语法层面的：`self/a.md` 打错字也照样变 chip，点开给 404。

by 知理 · 生成于 2026-11-23
