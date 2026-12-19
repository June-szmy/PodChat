# v1.13.0 Provider 原生 Adapter 补全与顺路小项 · 多 agent 评审

- 群：`v1.13.0 设计评审 · 原生 Provider Adapter`（`01MA6KFYJP9SZ0P1K9M6K6YVDX`）
- 成员：小克（`claude-sonnet-5.5`） / 小嘎（`glm-5.3-flash`） / 小白（`gpt-6.2-sol`，第 2 轮替换移出的同源模型猫猫）
- 轮次：3 轮（首轮 2 人找坑 → v2 升级对账 + 小白独立首审 → v3 小白对账，最终 **3/3 全员答「能」、阻塞项 0**）
- 材料：`data/files/shared/review-20261219-provider-adapters/`
- 设计稿：`docs/design/20261219/DESIGN-20261219-provider-adapters-draft.md`（v3）
- 整理：by 知鱼 · 2026-12-19 15:48

## 采纳表

| # | 意见 | 来源 | 结论（收/半收/不收/待拍板） | 处理与理由 |
|---|---|---|---|---|
| 1 | 阻塞项 Q2：必须先实查 `cost.ts` 公式；Anthropic `input_tokens` 不含缓存读写，否则易被双计或负数，需补精确数字断言 | 小嘎、小克 | 收 | 实查 `core/cost.ts:360` 确为 `tokensIn - cached` 未减 `cacheWrite`（全库既有测试 0 冲突）；v2 改为 `Math.max(0, tokensIn - cached - cacheWrite)` 并附 `0.13` 元手算与分档断言 |
| 2 | 阻塞项：`providerBlocks` 在 hop 失败重试 / 去图重试 / 断线续写路径的生命周期未写清 | 小嘎 | 收 | v2 在 §3.1 补齐完整状态机：当跳 `maxTokensLimit` 重试仅清当跳累加器不碰前序跳块、去图重试加 `toolRound === 0` 守卫、`openai-compat` 严格忽略 |
| 3 | 阻塞项：Gemini `reasoning:'off'` 发 `thinkingBudget: 0` 在 2.5 Pro / Gemini 3·4 系易 400，且 `vision.ts` 无去 reasoning 兜底 | 小克 | 收 | v2 在 §3.2.5 / §3.4 修正：仅对明确支持关思考的型号（`gemini-2.5-flash*` 发 `0`、`gemini-3*flash*` 发 `MINIMAL`），其余省略 `thinkingConfig`；`vision.ts` 不再传 `reasoning: 'off'` |
| 4 | 阻塞项：Gemini 流内纯文本/思考缓冲块 flush 时须 `yield providerBlock`，且 `providerBlocks` 回灌须实行「非空即全量独占、绝不与 `content`/`toolCalls` 混拼」 | 小白（小克、小嘎认同） | 收 | v3 同步更新 §0.2(D5) / §3.1 / §3.2.4 / §3.2.6 / §3.3.3 / §5，补「前文 `text` + `thought` + 签名 `functionCall` 精确 3 Part 保序无重复」强断言 |
| 5 | `message_delta.usage` 是累计量须覆盖不累加；合并 `user` 时 `tool_result` 须排最前；`budget < 1024` 跳过 thinking 后恢复发送 `temperature`/`top_p`；出站用 `req.timeoutMs ?? 15_000` | 小克 | 收 | v2 全部写入 §3.2.3 / §3.3.3 / §3.3.4 / §3.3.5 与 §5 验收 |
| 6 | 首条 `assistant` 补位「（继续）」应记入 `StreamDebug.tail` 不静默；弱断言换精确数字预期与阴性对照；`vision.ts` 断言 `purpose: 'vision'` 与 `timeoutMs` | 小嘎、小克 | 收 | v2 全部落地到 §3.3.3 与 §5 强断言 |
| 7 | `redacted_thinking.data` 字节保真断言；流中途已有输出后再遇 `event: error` 帧的状态断言 | 小白 | 收 | v3 写入 §3.3.5（写 `StreamDebug.tail` + 抛 `ProviderError('STREAM')` 保留已吐正文）与 §5 #3 |
| 8 | `vision.ts` 拆独立非流式函数替代复用 `adapter.stream` | 小嘎 | 不收 | 另写一套会重复维护 Gemini/Anthropic 的鉴权、图片编码、URL 规范与脱敏逻辑，易漂移；复用 `adapter.stream(..., { purpose: 'vision', timeoutMs })` 更单一真源，并以强断言与超时阴性用例兜底 |
| 9 | 更小切法：先只上 Anthropic，Gemini 原生与小项拆下一版 | 小嘎、小克 | 不收（改以 4 批落地） | 六月已明确拍板本轮补齐 Gemini + Anthropic 双原生并捎上小项；改用 4 批递进实施、每批独立全绿控制风险 |
| 10 | D9 存量 `kind='gemini'` + `/openai` URL 升级即 fail-closed 报 `CONFIG` 的 breaking 确认 | 小嘎、小白 | 待拍板 | 默认保留 fail-closed（绝不静默改写 URL），升级说明写清两步迁法，待六月点头 |
| 11 | Q1 C17 `reflect.ts` 维持 v0.19 主档决定不切用途档 | 小嘎、小克 | 待拍板 | 默认维持主档（与 v0.19 六月旧拍板一致），待六月最终确认 |

## 待六月拍板

- **Q1（C17 `reflect.ts`）**：是否维持 v0.19「反思固定主档防写空话」旧决定？（默认：**维持主档不动**）
- **Q3（Anthropic 思考模式）**：默认 `enabled + budget_tokens`，预留 `extra.adaptiveThinking === true` 走 `adaptive`？（默认：**按此执行**）
- **Q4（`accept-proxy.mjs:864` 硬编码 `APP_VERSION === '1.12.0'`）**：是否改为动态读取 `version.ts`？（默认：**改动态读**）
- **Q5（D9 存量 `kind='gemini'` + `/openai` URL）**：升级后直接 fail-closed 抛 `CONFIG` 提示（breaking，附前端黄标与 CHANGELOG 迁移提示）？（默认：**保留 fail-closed**）

## 我的判断

三轮评审把最容易埋雷的 4 个实坑全部提前抓出来了：
1. **`cost.ts:360` 双计费坑**是最值钱的一刀——如果没查代码就按常规想当然传总 `tokens_in`，Anthropic 每次写缓存都会多算一倍普通输入价；
2. **Gemini `off` 发 `thinkingBudget: 0` 在 2.5 Pro / Gemini 4 系会炸 400**（尤其 `vision.ts` 没有去 reasoning 重试），提前按世代分派直接省掉一次线上事故；
3. **小白抓出的 Gemini `flush` 块与「全量独占不混拼」规则**彻底消除了流式工具调用前丢正文、或与 `m.content`/`m.toolCalls` 混拼重复的风险；
4. 仅两处方案取舍未采纳（`vision.ts` 复流 vs 单写、双原生一次做 vs 拆版），理由均已透明写明且评审方已认可。
