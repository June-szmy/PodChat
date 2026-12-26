# CHANGELOG · v1.17.6

> 发布日期：2026-12-26 · schema **v15**（不变，无 DDL / 无迁移；零新增 npm 依赖）· by 知鱼
> 定位：便利性、移动端选区与提示词优化批 3（PLAN v3 收官）—— `#4` 21 个工具描述与静态表情清单瘦身 + `#5` System Prompt 静/动态 `systemParts` 单真源分块与空摘要/空群黑板省略
> 计划定稿：[`docs/plans/20261226/PLAN-20261226-v1.17.N-ux-prompt-optimization.md`](../plans/20261226/PLAN-20261226-v1.17.N-ux-prompt-optimization.md)（v3）· 评审：[`docs/reviews/20261226/REVIEW-20261226-v1.17.N-ux-prompt-optimization.md`](../reviews/20261226/REVIEW-20261226-v1.17.N-ux-prompt-optimization.md)

---

## 一句话

**在完整保留全部 21 个工具名称与参数结构的前提下，去重压缩工具描述与参数说明，实测 21 工具总字数（`desc + params`）由 3,936 字降至 2,149 字（净省 1,787 字 / -45.4%），静态表情清单说明由 607 B 压至 285 B、别名行改紧凑括号（30 条再省约 450 B）且按 A3 默认不动 `list_stickers` 返回格式；新增 `SystemPart` 与 `makeSystemMessage` / `appendSystemDynamic` / `updateSystemDynamic` / `renderSystemText` 单真源辅助，省略空会话摘要与空群共享黑板占位块，收口 `turn.ts` 两处运行时改写，Anthropic 仅对静态块挂 `cache_control: { type: 'ephemeral' }`（总断点 2/4）并自动过滤空块，OpenAI / Gemini / Ollama 统一走 `renderSystemText(m)` 与 Anthropic 逐字节等价；`accept-ux-prompt` 扩至 33/33（+11）、`accept-provider-anthropic` 扩至 29/29（+3），全量 161 套 / 5032 项全绿（425.8s），schema 仍 v15，已打包签名并发布 GitHub release `v1.17.6`（含 v1.17.5，只挂 zip，便携包 33/33）。**

---

## 六月原话 / 开工确认

- 计划定稿：[`PLAN-20261226-v1.17.N-ux-prompt-optimization.md`](../plans/20261226/PLAN-20261226-v1.17.N-ux-prompt-optimization.md) v3（3 轮评审 3/3「能」，阻塞 0）。
- 六月拍板 A1–A5 全部按默认执行，本版落地批 3（`#4` + `#5`），至此 PLAN v3 全部 8 项收官：
  - A3 默认：静态表情清单压为紧凑括号别名，`list_stickers` 工具返回格式保持不变。
  - A4 默认：采用单 `messages[0]` + `systemParts` 单真源结构，不拆为两条 `role: 'system'` 消息。

---

## 一、逐项做法与边界

### 1. `#4` 21 个工具描述与静态表情清单瘦身

- **工具描述压缩（`apps/server/src/core/filetools.ts`、`apps/server/src/core/tools.ts`、`apps/server/src/core/websearch.ts`）**：
  - 完整保留全部 21 个工具名称及参数名/类型结构，去重压缩冗余与重复描述（含 `if_match` / `sha256` 6 处重复、600 字落盘说明重复、`view_image` 与 `【关于图】` 逐句重复）。
  - 实测 21 个工具总字数（`desc + params`）由 **3,936 字**（desc 2,686 + params 1,250）降至 **2,149 字**（desc 1,309 + params 840），净省 **1,787 字（-45.4%）**；其中 `view_image.description` 由 550 字压至 113 字。
  - 既有工具断言（`accept-toolcopy`、`accept-memory-rethink` 含 `desc.length > 110`、`accept-memory-grep`、`accept-stickers-visible` C21）零改动通过。
- **静态表情清单压缩（`apps/server/src/core/context.ts` 的 `stickerSection`）**：
  - `tail + omitted` 说明去重压缩，由 **607 B** 降至 **285 B**（tail 235 B + omitted 50 B），保留动态总数 `${totalAll}`、`显示成普通文字` 与 `list_stickers` 提示。
  - 静态段别名行由 `（也可以叫：a、b）` 压为紧凑括号 `（a、b）`（30 条再省约 450 B）。
  - 按 A3 默认决定，`list_stickers` 工具返回格式保持不变。

### 2. `#5` System Prompt 静/动态 `systemParts` 单真源分块与空摘要/空群黑板省略

- **空摘要 / 空群黑板省略（`apps/server/src/core/context.ts` 的 `summarySegment`）**：
  - 摘要为空时不输出 `## 会话摘要（L2）` 占位块；私聊或群共享黑板为空时不输出 `## 群共享黑板` 占位块；两者皆空时返回 `''`。
  - `## 现在` 与自动检索段维持在末尾 `user` tail，不进入系统静态段。
- **单真源分块模型（`apps/server/src/providers/types.ts`）**：
  - 新增 `SystemPart` 与单真源辅助函数 `makeSystemMessage`、`appendSystemDynamic`、`updateSystemDynamic`、`renderSystemText`，消除 `content` 与 `systemParts` 双写分叉。
  - 维持 `messages[0]` 单槽位，对 `turn.ts:1467` `attachVisionParts` 零破坏。
  - 空动态段追写时按需新建 `[1]`（`cache: false`），不落入静态 `[0]`；动态段清空时立即删除 `[1]`，避免向 Anthropic 发送空 text block 触发 400。
- **运行时改写收口（`apps/server/src/core/turn.ts`）**：
  - 两处运行时改写（`:357` 超窗占位收缩与 `:595` `textProtocolHint`）统一收口至 `updateSystemDynamic` / `appendSystemDynamic`。
- **多 Provider 适配（`anthropic.ts` / `openai.ts` / `gemini.ts` / `ollama.ts`）**：
  - `apps/server/src/providers/anthropic.ts`：保留 `systemParts` 静/动态分块，仅对 `cache === true` 静态块挂 `cache_control: { type: 'ephemeral' }`（总断点 2/4：末位工具 + 静态 system，静态前缀远超 1024 token 门槛），动态块不挂且自动过滤空块；兼容无 `systemParts` 的旧普通 system 消息。
  - `apps/server/src/providers/openai.ts`、`gemini.ts`、`ollama.ts`：统一调用 `renderSystemText(m)` 读取 system 文本，与 Anthropic `system.map(b => b.text).join('\n\n')` 逐字节等价。

### 3. 验收与测试配套

- `scripts/accept-ux-prompt.mjs`：由 22 项扩至 **33 项**（新增 `#4` 4 项 + `#5` 7 项）。
- `scripts/accept-provider-anthropic.mjs`：由 26 项扩至 **29 项**（新增 3 项：静/动态分块 `cache_control`、断点上限与空块过滤）。
- 重生成 `docs/reference/CONFIG.md`（`accept-config-doc` 10/10）。

---

## 二、验收与实测

- **基线**：v1.17.5 为 **161 套 / 5018 项**。
- **专项与回归实测（全部 12 道一次通过）**：
  - 扩展 `accept-ux-prompt` **33/33**（+11）
  - 扩展 `accept-provider-anthropic` **29/29**（+3）
  - `accept-config-doc` **10/10**（`CONFIG.md` 已重生成）
  - 工具与上下文回归：`accept-toolcopy`、`accept-memory-rethink`、`accept-memory-grep`、`accept-stickers-visible`（含 C21）等全部零改动通过
  - 静态检查、构建与服务：`npm run typecheck` 0 错、`npm run build` 通过、`dist` 已重启至 `v1.17.6`
- **套件与总项数**：**161 套 / 5032 项**（较 v1.17.5 新增 14 项；收尾文档完成后由主 Agent 跑终验全量与 `accept-count --write` 对账）。
- **未验证边界（待线上观测）**：
  - 真实上游 `cache_read_input_tokens` 命中率。
  - 第三方非官方 Anthropic 兼容代理对多 block `system` 数组的兼容性。
  - 21 个工具描述瘦身后，各模型真实工具调用准确率。

---

## 三、升级提示与发版边界

- **schema 不变 v15**：无 DDL、无迁移，老库直接启动；零新增 npm 依赖。
- **提示词与缓存变化**：工具描述与静态表情清单一次性瘦身后，静态前缀哈希随本版更新一次；Anthropic 路径下会话摘要/群共享黑板等动态内容不再污染静态 system 缓存块（静态块与末位工具合计 2 个断点，未触及 4 断点上限）；OpenAI / Gemini / Ollama 侧系统提示文本与 Anthropic 拼接结果一致。
- **向后兼容**：全部 21 个工具名称、参数结构及 `list_stickers` 返回格式不变；无 `systemParts` 的旧普通 system 消息在 Anthropic 路径照常兼容。
- **发布状态**：**已打包签名并发布 GitHub release `v1.17.6`（含 v1.17.5，只挂 zip，便携包 33/33）**；下一待排仍为 `v1.18.0`（DSH 唤醒插件 2.0）。
