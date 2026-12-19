# CHANGELOG · v1.13.0

> 发布日期：2026-12-19 · schema **v14**（不变）· by 知鱼
> 六月原话：「反正都要改了要不你看看todo把下一步的内容也一块做了？」→「都按推荐来吧，3的话可以一起做了」→「难得小克也猪咪了呢，要不报错的提示你也顺便改改？其他按默认没问题，开工吧」
> 设计定稿：[`docs/design/20261219/DESIGN-20261219-provider-adapters-draft.md`](../design/20261219/DESIGN-20261219-provider-adapters-draft.md)（v3.1）
> 评审存档：[`docs/reviews/20261219/REVIEW-20261219-provider-adapters.md`](../reviews/20261219/REVIEW-20261219-provider-adapters.md)（小克 / 小嘎 / 小白，3 轮 3/3「能」、阻塞项 0）

---

## 一句话

**补齐 Gemini 与 Anthropic 原生 Provider Adapter，修复 `openai-compat` 工具调用 `thought_signature` 丢失 400 与 `cost.ts` 缓存写入双计费，打通原生多跳签名回传、原生 VLM 识图与 `tokens_cache_write` 记账，并顺路补齐前端搜索超时配置、文件工具路径前缀报错提示与 `EXTERNAL-API.md` 6 处对账。**

---

## 一、核心改动

### 1. OpenAI 兼容层工具调用 `extra_content` / `thought_signature` 透传修复
- **病灶**：直连 Google AI Studio 的 OpenAI 兼容端点（`.../v1beta/openai/`）调用工具时，Gemini 思考模型在流式 `delta.tool_calls[i]` 下发 `extra_content.google.thought_signature`，此前 `providers/openai.ts`、`stream-hop.ts`、`tool-loop.ts` 在流式聚合与原生回灌时将其丢弃，导致第 2 跳返回 HTTP 400（`Function call is missing a thought_signature`）；另 Gemini 兼容流偶发省略 `delta.tool_calls[i].index`，按 `tc.index ?? 0` 聚合会使并行调用互相覆盖。
- **改法**：`ToolCall` 与 `StreamChunk.toolCallDelta` 新增可选 `extraContent`；`openai.ts` 新增导出纯函数 `mergeExtraContent`（过滤原型污染键、两层普通对象深合并）与缺 `index` 按 `id` 安全分槽逻辑；`toApiMessages` 仅在非空时附带 `extra_content`（普通 OpenAI 兼容 provider 请求体保持不变）。

### 2. 统一契约、`providerBlocks` 多跳签名生命周期与 `cost.ts` 扣减修正
- **多跳原生块回传**：`providers/types.ts` 新增 `ProviderOpaqueBlock`（按 `provider: 'anthropic' | 'gemini'` 区分），`StreamChunk.providerBlock` → `stream-hop.ts` 保序收集 → `ChatMessage.providerBlocks`（仅存当前 turn 内存，不落库、不动 schema）。确立「全量独占规则」：本 adapter 匹配块非空即独占重建，不与 `m.content`/`m.toolCalls` 混拼；`openai-compat` 忽略该字段。
- **重试与中断边界**：`tool-loop.ts` 在 `maxTokensLimit` 降档重试、省电档 404 回退等分支只清当跳累加器，不动 `ctx.messages` 已入队的前序成功跳块；带图 4xx 去图重试增加 `toolRound === 0` 守卫，防止第 2 跳工具回灌 400 误洗掉工具结果。
- **`tokens_cache_write` 全链路与 `cost.ts:360` 修正**：核实 `core/cost.ts:360` 原公式为 `tokensIn - cached` 未减 `cacheWrite`；现修正为 `Math.max(0, tokensIn - cached - cacheWrite)`，统一 `tokens_in` 为含缓存读写的总输入，并将 `tokens_cache_write` 从 `StreamChunk.usage` 打通至 `Usage` / `HopUsage` / `turn.ts` / `cost_ledger`。对 `cacheWrite === 0` 的既有 provider 逐字节等价。

### 3. Anthropic 原生 Adapter（`apps/server/src/providers/anthropic.ts`）
- 正式将 `registry.anthropic` 切为 `AnthropicNativeAdapter`（`kind: 'anthropic'`，`promptCache: 'explicit'`，`nativeToolRole: true`，`imageParts: true`）。
- 请求头使用 `x-api-key` + `anthropic-version: 2023-06-01`（合并 `extra.headers`）；`max_tokens` 未填兜底 `8192`；`system` 末块与 `tools` 末条默认附加 `cache_control: { type: 'ephemeral' }`（`extra.promptCache === false` 可关）。
- 消息归一化：合并相邻同 role，合并 `user` 时强制 `tool_result` 块排在 `text`/`image` 之前；首条为 `assistant` 时补位 `（继续）` 并记录进 `StreamDebug.tail`；支持 base64 `image` source。
- 思考参数与防 400 护栏：支持 `enabled + budget_tokens` 与可选 `extra.adaptiveThinking`；开启 `thinking` 时省略 `temperature`/`top_p` 且钳位 `budget_tokens <= max_tokens - 1024`；当 `max_tokens <= 1024`（如门控 24 / 反思 900）或钳位后 `< 1024` 时跳过 `thinking` 并恢复发送 `temperature`/`top_p`。
- 完整 SSE 状态机：消费 `message_start` / `content_block_*`（`thinking`+`signature_delta` / `redacted_thinking` 字节级保留 `data` / `text` / `tool_use`） / `message_delta`（`usage` 覆盖不累加） / `ping` / `error`（0 输出抛映射错误，已有输出写 `StreamDebug` 后抛 `STREAM` 保留已吐正文）；汇总 `tokens_in = input + cache_read + cache_write`、`cached`、`tokens_cache_write`；支持 `listModels` 与 `test`。

### 4. Gemini 原生 Adapter（`apps/server/src/providers/gemini.ts`）
- 正式将 `registry.gemini` 切为 `GeminiNativeAdapter`（`kind: 'gemini'`，`promptCache: 'auto'`，`nativeToolRole: true`，`imageParts: true`），基于 GenerateContent REST API（`:streamGenerateContent?alt=sse`）。
- 鉴权使用 `x-goog-api-key` 请求头与 `redactSecrets`（不拼 `?key=` query）；兼容 Google AI Studio（`generativelanguage.googleapis.com/v1beta`）与 Google Cloud Gemini 平台（`aiplatform.googleapis.com/v1/publishers/google` 及带 `projects/{project}/locations/{location}/publishers/google`、`v1beta1` 路径）API 密钥端点；自动剥离 `models/` 与 `publishers/google/models/` 前缀；`listModels` 翻页（上限 3 页）兼容 `models` / `publisherModels` 并在 Vertex 端点 404 时给出手填模型 ID 提示。
- **历史误配 fail-closed 防护**：若 `baseUrl` 指向 `/openai` 或 `/endpoints/openapi`（含 `/chat/completions`），在发起网络请求前抛出 `ProviderError('CONFIG', ..., { retryable: false })` 提示切回原生地址或改用 `openai-compat`。
- 支持 `systemInstruction` 分离、相邻同 role 合并、`inlineData` 多模态图片、工具 JSON Schema 元键清洗、`functionResponse`（对象包装）回灌，且服务端未下发 `functionCall.id` 时绝不向 Google 回灌合成 `id`（规避 Vertex AI `v1` `Unknown name "id"` 400）。
- 思考参数 `thinkingConfig` 按世代分派：Gemini 3/4 用 `thinkingLevel`（`MINIMAL/LOW/MEDIUM/HIGH/XHIGH`），Gemini 2.5 用 `thinkingBudget`，均开 `includeThoughts: true`；`reasoning: 'off'` 仅对 `gemini-2.5-flash*` 发 `thinkingBudget: 0`、`gemini-3*flash*` 发 `MINIMAL`，对其余不支持关思考的模型省略 `thinkingConfig`。
- SSE 流内合并相邻普通 `text`/`thought` 分片并在切换与流尾 flush 产出 `providerBlock`，带 `thoughtSignature` 或 `functionCall` 的 Part 原样独立保留；`usageMetadata` 汇总 `tokens_in`、`tokens_out = candidates + thoughts`、`cached`。

### 5. VLM 识图适配、前端设置页与顺路小项
- **`core/vision.ts` & `providers/ollama.ts`**：保留 `mock` 与 `openai-compat`/`custom` 原有路径；`anthropic`/`gemini`/`ollama` 当 VLM 时复用 `adapterFor(kind).stream(..., { purpose: 'vision', timeoutMs: cfg.timeoutMs })`（不传 `reasoning: 'off'`）。
- **前端设置页（`ProvidersTab.tsx` / `shared.tsx`）**：更新 `PROVIDER_KINDS` 去掉过时「P1 暂按兼容端点走」文案；`BASE_URL_PRESETS` 新增「Anthropic（原生）」「Gemini（原生 AI Studio）」「Gemini（OpenAI 兼容）」并点击联动 `kind`；`base_url` 与 `api_key` placeholder 按 `kind` 动态切换；`kind === 'gemini'` 填 `/openai` 时显示黄色警示与一键切换。保持 `settings-decls.json` 53 声明基线不变。
- **搜索超时配置（`core/websearch.ts` / `SearchTab.tsx`）**：后端对 `timeoutMs` 补齐 `[3000, 120000]` 钳位（更新 `gen-config-doc.mjs` 与 `docs/reference/CONFIG.md`）；前端「设置 → 搜索」新增「单次超时（3~120 秒）」输入框。
- **文件工具路径前缀报错优化（`core/files.ts` / `core/preview.ts`）**：新增 `formatPathOutsidePrefixError`，保持 `code: 'path_outside'` 沙盒语义，回显收到路径并给合法前缀示例；针对前导 `./`、`/` 或命中 `shared/` 已有文件给出安全提示（不自动放行，越界 `..` 不提示存在性）。
- **`docs/reference/EXTERNAL-API.md` 6 处代码对账**：同步抬头版本、`/messages` `limit` 上限 `200`、`/wait` 第 6 个 `reason: 'closed'`、`chat.roundActive` 硬编码 `false` 说明、`/me` `files.root` 两道闸、`maxChars` 归属客户端桥与 `apps/server/src/api/ext.ts` 路径。
- **工具调用卡片按段归组与省电档自定义模型**：`toolcards.ts` 归属按 `sessionId + senderId` 隔离、`MessageList.tsx` 按当前可见 `view.segments` 逐段归组与渲染游离卡片（消除旧会话 200 条分页截断产生的「找不到归属」跨段冒到新会话底部）；`modeltier.ts` / `agents.ts` / `AgentsTab.tsx` 省电模型新增「自定义…」手输保存入口（传 `custom: true` 放行列表外模型且运行时不回落 `bad_alt`，未标记 `custom` 时维持原 400 校验）。
- **`scripts/accept-proxy.mjs` #29**：将硬编码 `APP_VERSION === '1.12.0'` 改为动态语义版本号校验（仍校验三处版本与 `/api/health` 严格相等）。

---

## 二、验收

- **新增 4 套 / 84 项**（另在 `accept-toolcard` 补 2 项）：
  - [`accept-tool-thought-signature.mjs`](../../scripts/accept-tool-thought-signature.mjs)（16 项）
  - [`accept-provider-anthropic.mjs`](../../scripts/accept-provider-anthropic.mjs)（26 项，含原生 Vision 与 `cost_ledger` 精确 `0.13 / 0.26` 分档记账）
  - [`accept-provider-gemini.mjs`](../../scripts/accept-provider-gemini.mjs)（24 项，含原生 Vision、`/openai` 与 `/endpoints/openapi` fail-closed、两跳 3 Part 全量独占保序及 Google Cloud Gemini 平台无 `id` 回灌兼容）
  - [`accept-v113-ui-and-small.mjs`](../../scripts/accept-v113-ui-and-small.mjs)（18 项，含省电档自定义模型闭环）
- **全量 149 套 / 4795 项全绿**，`accept-count` 0 漂，`check-promises` 新增违规 0，`check-closeout` 14/14；`accept-outbound` 27/27（AST C1–C6 全绿）、`accept-settings-split` 24/24、`accept-config-doc` 10/10、`accept-proxy` 30/30、`accept-portable` 33/33。
- 双端 `npm run typecheck` 0 错，`npm run build` 成功，重启 `dist/server.js` 后 `/api/health` = `version 1.13.0 / schema 14`。

---

## 三、升级提示

- 数据库 schema 保持 **v14** 不变，无迁移。
- **存量 `kind='gemini'` 注意（Breaking）**：此前若建过类型为 `gemini` 但 Base URL 填着 OpenAI 兼容端点（如 `https://generativelanguage.googleapis.com/v1beta/openai/`），升级后将立刻报 `CONFIG` 提示，请在「设置 → 供应商」中将其改用原生地址 `https://generativelanguage.googleapis.com/v1beta`，或把类型切换为 `openai-compat`。
- 存量 `kind='openai-compat'` 连 AI Studio 兼容端点的配置无需修改，本版已自动透传 `extra_content.google.thought_signature`。
- **反思模型策略（C17）**：经评审与六月确认，维持 v0.19「反思固定主档」决定，不自动切至用途档。
