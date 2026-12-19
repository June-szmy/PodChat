# DESIGN：v1.13.0 Provider 原生 Adapter 补全（Gemini / Anthropic）与顺路小项

> 基线：**v1.12.0 / schema v14 / 145 套 4709 项全绿、对账 0**（2026-12-19 15:02 实测；服务 2333 在跑）
> 状态：**v3.1 定稿（2026-12-19 16:03 · 六月已拍板并回「开工」）**（评审记录 → [`REVIEW-20261219-provider-adapters.md`](../../reviews/20261219/REVIEW-20261219-provider-adapters.md)）
> 六月原话：「反正都要改了要不你看看todo把下一步的内容也一块做了？」→ 拍板：「都按推荐来吧，3的话可以一起做了」
> by 知鱼 · 生成于 2026-12-19 15:30 · 更新于 2026-12-19 15:46（v3）

---

## 0. 一句话

补齐 `providers/gemini.ts`（Gemini GenerateContent 原生）与 `providers/anthropic.ts`（Anthropic Messages 原生）两个专用 Adapter，打通多跳思考签名回传与 `tokens_cache_write` 记账（同步修正 `cost.ts` 扣减公式），整合 `openai-compat` 的 `extra_content` 透传修复，并顺路补齐「搜索超时前端配置」与 `EXTERNAL-API.md` 6 处代码对账。

### 0.1 最需要评审的 5 个方向

1. **多跳思考签名回传与失败/重试生命周期（`providerBlocks`）**：`StreamChunk.providerBlock` → `stream-hop.ts` 保序收集 → `ChatMessage.providerBlocks`（仅存单 turn 内存，不落库）。v2 补齐了 `maxTokensLimit` 重试、去图重试（限首跳）、省电档回退、跨 adapter 隔离的完整状态机语义。
2. **思考参数 `params.reasoning` 映射与防 400 护栏**：
   - Gemini 原生按世代分派 `thinkingLevel`（Gemini 3/4）与 `thinkingBudget`（Gemini 2.5）；v2 修正了 `reasoning: 'off'`：仅对明确支持关思考的型号（`gemini-2.5-flash*` 发 `thinkingBudget: 0`、`gemini-3*flash*` 发 `thinkingLevel: 'MINIMAL'`），对 Gemini 2.5 Pro / Gemini 4 等不支持关思考的模型**省略 `thinkingConfig`**，`vision.ts` 亦不传 `reasoning: 'off'`，避免必 400；
   - Anthropic 原生在开启 `thinking` 时省略 `temperature` / `top_p`，且 `max_tokens <= 1024` 或钳位后 `budget < 1024` 时**跳过 `thinking` 并恢复发送 `temperature` / `top_p`**。
3. **`cost.ts` 缓存写入计费公式修正（已查证源码）**：核实 `core/cost.ts:360` 现为 `fullPriceIn = Math.max(0, tokensIn - cached)`（未扣 `cacheWrite`），v2 明确改为 `Math.max(0, tokensIn - cached - cacheWrite)` 并统一 `tokens_in = 总输入（含普通 + cached + cacheWrite）`，避免双计费且让分档阈值对齐 Anthropic 200k 门槛。
4. **VLM 识图（`core/vision.ts`）对原生 `anthropic` / `gemini` 的支持路径**：保留 `openai-compat` 原有 `outboundJson` 路径零回归，对 `anthropic` / `gemini` / `ollama` 复用 `adapterFor(kind).stream(..., { purpose: 'vision', timeoutMs: cfg.timeoutMs })`（避免两套协议转换/鉴权/脱敏双写），并在验收里强断言出站实带 `purpose: 'vision'` 与 `timeoutMs`。
5. **待六月拍板项**：存量 `kind='gemini'` + `/openai` URL 采取 fail-closed（升级即报 `CONFIG` 提示）的 breaking 变更确认；C17 `reflect.ts` 维持 v0.19 主档决定。

### 0.2 关键决定速查

| # | 问题 | 默认决定 | 依据 |
|---|---|---|---|
| D1 | 本轮新增哪些原生 Adapter | 仅 `gemini` + `anthropic`；另保留已落地的 `openai-compat` `extra_content` 透传 | 六月拍板聚焦清单已有占位；不含 OpenAI Responses / Azure / Vertex |
| D2 | Gemini 原生走哪套 API | GenerateContent REST API（`streamGenerateContent?alt=sse`） | PodChat 为无状态自管上下文架构，每跳传全量裁剪后 `messages[]`，契合 GenerateContent 且兼容自定义 `base_url` / 反代 |
| D3 | Gemini 密钥传输方式 | 请求头 `x-goog-api-key` + `redactSecrets`（禁止 `?key=` query） | 符合 R3a 出站脱敏与跨 origin 剥头规范（`accept-outbound.mjs:717,1431` 已含 `x-goog-api-key`） |
| D4 | Gemini 模型 ID `models/` 前缀 | 发请求时自动剥离前导 `models/` 再拼 `/models/{id}:streamGenerateContent`；`listModels()` 返回去掉 `models/` 的短名（过滤 `generateContent`） | AI Studio 兼容端点常返 `models/gemini-4-neon`，剥离后新旧写法皆不 404 |
| D5 | 多跳签名载体与生命周期 | `StreamChunk.providerBlock` → `stream-hop.ts` 保序收集 → `ChatMessage.providerBlocks`（纯内存，不落库）；两家原生 Adapter 流内**所有有序内容块（含 flush 的纯文本/思考块与签名/工具块）均产出 `providerBlock`**；回灌实行**全量独占原则**（本 adapter 块非空即全量重建，绝不与 `content`/`toolCalls` 混拼）；`openai-compat` 忽略；当跳重试只清当跳累加器 | 同时满足 Anthropic `thinking.signature` / `redacted_thinking` 与 Gemini `thought` / `thoughtSignature` 保序完整回传，绝不丢前文、绝不重复或乱序 |
| D6 | `tokens_cache_write` 与 `cost.ts` 记账口径 | 全链路打通 `tokens_cache_write`；**同步修正 `core/cost.ts:360`** 为 `fullPriceIn = Math.max(0, tokensIn - cached - cacheWrite)`；统一 `tokens_in = 普通输入 + cached + cacheWrite`（实查全库既有测试 0 冲突） | 原公式不减 `cacheWrite`，若 `tokens_in` 含写缓存会被双计 2.25×；修正后金额精确且 200k 分档对齐官方口径 |
| D7 | Anthropic Prompt Cache | `capabilities.promptCache = 'explicit'`；在 `system` 末块与 `tools` 末条自动打 `cache_control: { type: 'ephemeral' }`（可用 `extra.promptCache === false` 关） | 降低多跳工具循环与高频对话重复输入费用 |
| D8 | 连续同 role 消息合并与块序 | 两家原生 Adapter 合并相邻同 role 消息；Anthropic 合并 `user` 时**强制 `tool_result` 块排在 `text`/`image` 块之前**，首条为 `assistant` 时补位 `（继续）` 并记进 `StreamDebug.tail` | `context.ts` 必产连续 `user`；Anthropic 要求 `tool_result` 紧接 `tool_use` 置于 `user.content` 最前，否则 400 |
| D9 | 存量 `kind='gemini'` + `/openai` URL | Fail-closed 抛 `ProviderError('CONFIG', ..., { retryable: false })` + 前端实时黄标提示（**需六月确认 breaking 口径**） | 禁止静默猜测改写路径，升级说明写清修改方法 |
| D10 | 顺路小项边界 | 做：① 搜索 `timeoutMs` 前端入口 + 后端上限 `120000` 钳位；② `EXTERNAL-API.md` 6 处同步。不做：`AgentsTab` 拆分；`reflect.ts` 维持主档（见 Q1） | 聚焦低风险收益高的小修，不把 874 行重构混入功能版 |
| D11 | 数据库 Schema 与分批实施 | Schema 保持 **v14 不动**；全部在 `main` 分 4 批落地（每批独立全绿），收尾后再由单独流程 merge 进 `remote` 分支 | 零迁移风险；分批控制复杂度与回归面 |

---

## 1. 目标 / 非目标

### 目标
1. **消除 `openai-compat` 调 Gemini 丢 `thought_signature` 400**（已止血并入本版，16 项断言已绿）。
2. **落地 `GeminiNativeAdapter`（`kind: 'gemini'`）**：原生流式文本/思考摘要、多模态图片、原生工具调用与 `thoughtSignature` 多跳回传、缓存读取统计、`listModels` 与 `test`。
3. **落地 `AnthropicNativeAdapter`（`kind: 'anthropic'`）**：原生 Messages API 流式文本/Extended Thinking（含 `signature` / `redacted_thinking` 多跳回传）、多模态图片、原生 `tool_use`/`tool_result`、Prompt Cache（`cache_control` + `tokens_cache_write` 精确记账）、`listModels` 与 `test`。
4. **补齐下游协作点**：修正 `core/cost.ts` 缓存写入扣减公式并全链路透传 `tokens_cache_write`、`vision.ts` 支持原生 `anthropic` / `gemini` 作为 VLM、`ProvidersTab` & `shared.tsx` 更新预设与类型说明并联动 `kind`。
5. **落地顺路小项**：前端「设置 → 搜索」补齐超时时间配置项；修正 `docs/reference/EXTERNAL-API.md` 6 处与 `api/ext.ts` 代码出入。

### 非目标
- 不新增 OpenAI Responses API、Azure OpenAI、Vertex AI（留作后续独立版本）。
- 不修改 SQLite Schema（保持 `schema v14`），不把 `providerBlocks` / `thoughtSignature` 落库持久化。
- 不拆分 `AgentsTab.tsx`（874 行纯结构重构单独一版做，避免扩大前端回归面）。
- 不改动 `D:\PodChat-remote` 的 `remote` 分支（待 `main` 验收收尾后再 merge）。
- 不自动推翻 v0.19「反思固定主档」的六月拍板（除非本轮明确拍板切换）。

---

## 2. 现状与约束

- **基线版本**：`v1.12.0` / `schema v14` / `145 套 4709 项`（另止血步已新增 `accept-tool-thought-signature.mjs` 16 项，本版收尾时一并对账）。
- **Provider 注册表现状**（`apps/server/src/providers/index.ts:16-23`）：`anthropic`、`gemini`、`custom` 均指向同一个 `OpenAiCompatAdapter` 实例；`capabilitiesFor(kind, model?)` 仅对 `ollama` 动态计算能力。
- **计费公式现状（已实查 `apps/server/src/core/cost.ts:349-362`）**：
  ```ts
  const fullPriceIn = Math.max(0, tokensIn - cached);
  return (fullPriceIn * p.in + cached * cachedPrice + cacheWrite * cacheWritePrice + tokensOut * p.out) / 1_000_000;
  ```
  全库现有 `scripts/accept-*.mjs` 中无任何测试断言 `costFromPrice` 传 `cacheWrite` 的旧公式，可安全收口为 `Math.max(0, tokensIn - cached - cacheWrite)`，且对既有 `cacheWrite === 0` 的所有 provider 逐字节等价。
- **上下文消息形态约束**（`core/context.ts:1048-1177`、`core/turn.ts:1450-1468`、`core/turn/tool-loop.ts:456-481`）：
  - `messages[0]` 为 `system`，其余混排 `user` / `assistant`，**必然出现连续多条 `user`**；
  - 图片为 `ContentPart[]` 中的 `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,...' } }`；
  - 原生工具回灌格式为 1 条 `assistant`（带 `toolCalls`）+ N 条 `role:'tool'`（带 `toolCallId`），若有 `view_image` 紧跟 1 条带图 `user`；
  - 后台调用方：`summarize.ts`（先发 `reasoning: 'off'`，400 去掉重试）、`reflect.ts`（`max_tokens: 900`）、`orchestrator.ts` gate（`max_tokens: 24`）。
- **出站统一收口与 AST 守卫约束**（`core/outbound.ts`、`scripts/accept-outbound.mjs`）：
  - C1 禁止 `undici` / `node:http(s)/net/tls/dns`；
  - C2 禁止全局 `fetch` / `WebSocket`；
  - **C6 红线**：每处 `outboundFetch` / `outboundJson` / `outboundText` 调用的第 2 参对象字面量须显式含 `signal` 键，或第 3 参对象字面量须显式含 `timeoutMs` 键（不可拆进外部变量）；
  - 所有出站必须传 `purpose`、`providerId`、`providerKind`、`redactSecrets`。
- **既有验收静态守卫约束**：
  - `scripts/accept-settings-split.mjs` + `scripts/fixtures/settings-decls.json` 强断言 `apps/web/src/components/settings/*.tsx` 顶层声明总数（当前 53）与旧声明名/kind 不变、单文件 ≤ 900 行、保留文件头；
  - `scripts/accept-mobile-layout.mjs:96-103` 禁止设置页用户可见文本出现版本号沿革；
  - `scripts/accept-proxy.mjs:864` 硬编码 `APP_VERSION === '1.12.0'`（本版升 `1.13.0` 时须改为动态校验 `version.ts`）。

---

## 3. 方案设计

### 3.1 统一契约、多跳签名生命周期与 `cost.ts` 记账收口

**病灶**：
1. `StreamChunk` / `ChatMessage` 缺少厂商原生思考块回传通道，导致 Anthropic `thinking.signature` 与 Gemini 原生 `thoughtSignature` 无法跨跳保序透传。
2. `tokens_cache_write` 上游全链缺失，且 `core/cost.ts:360` 未从 `fullPriceIn` 扣减 `cacheWrite`，会导致 Anthropic 写缓存被按 `p.in + p.cacheWrite` 双重计费。
3. `StreamRequest` 无法透传 `purpose` 与 `timeoutMs`，导致 `vision.ts` 难以复用原生 Adapter。

**改法**：
1. `apps/server/src/providers/types.ts`：
   - 新增类型：
     ```ts
     export type ProviderOpaqueBlock =
       | { provider: 'anthropic'; block: Record<string, unknown> }
       | { provider: 'gemini'; part: Record<string, unknown> };
     ```
   - `ChatMessage` 增加可选字段：`providerBlocks?: ProviderOpaqueBlock[];`（仅在单 turn 内存多跳回灌时写入，绝不落库）。
   - `StreamChunk` 增加可选字段：`providerBlock?: ProviderOpaqueBlock;`；`StreamChunk['usage']` 增加 `tokens_cache_write?: number;`。
   - `StreamRequest` 增加可选字段：`purpose?: 'llm_stream' | 'vision';` 与 `timeoutMs?: number;`（默认 `purpose: 'llm_stream'`）。
2. **`providerBlocks` 状态机与重试/中止边界**（`stream-hop.ts`、`tool-loop.ts`、`providers/openai.ts`）：
   - `HopAccumulator` 增加 `providerBlocks: ProviderOpaqueBlock[]`。每跳开始前**重置当跳累加器** `hopAcc.providerBlocks = []`，消费 `chunk.providerBlock` 时顺序 push；
   - **当跳成功并进入原生回灌**（`tool-loop.ts:458-464`）：把当跳收集的 `providerBlocks` 附在本次 push 进 `ctx.messages` 的 `assistant` 消息上，然后清空当跳累加器；
   - **当跳请求失败触发 `maxTokensLimit` 降档重试**（`tool-loop.ts:193-210`）：仅清空**当跳** `rawToolAcc` 与 `hopAcc.providerBlocks`，**不触碰 `ctx.messages` 中已落盘的前序成功跳 `assistant.providerBlocks`**，下一跳重试时所有前序思考签名完好保留；
   - **带图 4xx 去图重试**（`tool-loop.ts:225-259`）：加守卫 `toolRound === 0`（只在第 1 跳允许重建 `ctx = buildCtx(...)` 去图重试，防止第 2 跳工具回灌 400 被误当图片 400 洗掉刚执行的工具结果与历史 `providerBlocks`）；
   - **省电档 404 回退**（`tool-loop.ts:260-270`）：仅发生在首跳 0 输出时，清空当跳累加器；
   - **断线/用户中止/手动续写**：当前 turn 结束，内存 `ctx.messages` 随 turn 释放；手动续写是新 turn 文本续写，不涉及未完成原生工具链；
   - **跨 Adapter 隔离与全量独占原则**：
     - `OpenAiCompatAdapter.toApiMessages()` 彻底忽略 `m.providerBlocks`（绝不写进 OpenAI 请求体）；
     - `GeminiNativeAdapter` 仅读取 `provider === 'gemini'` 的块，`AnthropicNativeAdapter` 仅读取 `provider === 'anthropic'` 的块；
     - **全量独占规则（v3 硬约束）**：对于某条 `assistant` 消息，若存在属于本 adapter 的非空 `providerBlocks`（`matched.length > 0`），则**100% 独占使用该有序块数组**重建请求体的 `parts` / `content`，**绝不与 `m.content` 或 `m.toolCalls` 混合拼接**（防重复或乱序）；仅当 `matched.length === 0` 时才走 `m.content` + `m.toolCalls` 的兜底构造分支。相应地，两家原生 Adapter 在流式输出时必须确保**所有有序输出块（包括普通文本、思考、隐藏思考、工具调用）全部产出 `providerBlock`**，保证块序列完整无缺。
3. **`tokens_cache_write` 全链路与 `cost.ts:360` 修正**：
   - `core/types.ts` `Usage` 增加 `tokens_cache_write?: number;`；`core/turn/types.ts` `HopUsage` 增加 `tokensCacheWrite?: number;`；
   - `stream-hop.ts`（`roundUsage`、`addUsage`）、`tool-loop.ts`（`hopUsages.push`）、`turn.ts`（`recordCost` / `costOfHops` / `usage_json`）全链路透传 `tokens_cache_write`；
   - **`apps/server/src/core/cost.ts:360` 修正**：
     ```ts
     const fullPriceIn = Math.max(0, tokensIn - cached - cacheWrite);
     return (fullPriceIn * p.in + cached * cachedPrice + cacheWrite * cacheWritePrice + tokensOut * p.out) / 1_000_000;
     ```
   - **手算核验**：设某 Claude 模型单价 `in=20, cached=2, cacheWrite=25, out=100`（元/百万 token）；Anthropic 返回 `input_tokens=1000, cache_read_input_tokens=5000, cache_creation_input_tokens=2000, output_tokens=500`。
     - Adapter 上报：`tokens_in = 1000 + 5000 + 2000 = 8000`、`cached = 5000`、`tokens_cache_write = 2000`、`tokens_out = 500`；
     - `priceOf` 按 `tokensIn = 8000` 判分档（含缓存读写，与官方 200k 门槛一致）；
     - `fullPriceIn = Math.max(0, 8000 - 5000 - 2000) = 1000`；
     - 金额 = `(1000×20 + 5000×2 + 2000×25 + 500×100) / 1e6 = 0.13` 元（精准无双计、无负数）。

---

### 3.2 Gemini 原生 Adapter（`apps/server/src/providers/gemini.ts`）

**病灶**：`kind: 'gemini'` 目前映射到 `openai-compat`，需走 AI Studio 兼容层，丢失原生 `includeThoughts` 思考摘要、`thoughtSignature` 一等支持、原生 `functionResponse` 与 `cachedContentTokenCount` 统计。

**改法**：新建 `GeminiNativeAdapter implements Adapter`（`readonly kind = 'gemini'`），注册至 `providers/index.ts` 的 `registry.gemini`。

1. **能力声明**：
   - `tools: 'native'`, `jsonSchema: true`, `systemRole: true`, `streamUsage: true`, `promptCache: 'auto'`, `contextWindow: 1048576`, `maxOutput: 65536`, `imageParts: true`, `nativeToolRole: true`。
2. **端点与历史配置防护**：
   - 默认 base URL：`https://generativelanguage.googleapis.com/v1beta`。
   - **Fail-closed 检查**：若 `cfg.baseUrl` 去掉尾斜杠后匹配 `/\/openai(\/chat\/completions)?$/i`，在 `stream()` / `listModels()` 发起网络请求前立即抛出 `ProviderError('CONFIG', '检测到 Base URL 指向 OpenAI 兼容路径（/openai）。使用原生 Gemini 请改用 https://generativelanguage.googleapis.com/v1beta，或将供应商类型改为 openai-compat。', { retryable: false })`（零出站）。
   - URL 构造：
     - 若 base 不以 `/v1`、`/v1beta` 或 `/v1alpha` 结尾，自动补 `/v1beta`；
     - 模型名规范化：`bareModel = req.model.replace(/^models\//, '')`；
     - 流式端点：`${apiBase}/models/${encodeURIComponent(bareModel)}:streamGenerateContent?alt=sse`；
     - 模型列表端点：`${apiBase}/models?pageSize=100`（支持 `nextPageToken` 最多翻 3 页，过滤 `supportedGenerationMethods` 含 `'generateContent'` 的项，返回剥离 `models/` 前缀的短 ID）。
3. **鉴权与出站合规**：
   - 请求头：`Content-Type: application/json`，`x-goog-api-key: cfg.apiKey`（若存在），合并 `cfg.extra?.headers`；**绝不在 URL 拼接 `?key=`**。
   - 统一调 `outboundFetch` / `outboundJson`，对象字面量显式写 `signal: req.signal` 与 `timeoutMs: req.timeoutMs ?? 15_000`（`stream` 中有 `signal` 即满足 C6；若传 `req.timeoutMs` 亦透传进第 3 参对象字面量），传 `purpose: req.purpose ?? 'llm_stream'`、`providerId: cfg.id`、`providerKind: 'gemini'`、`redactSecrets`。
4. **消息、多模态与工具格式转换**：
   - **System**：所有 `role === 'system'` 的文本拼合写入顶层 `systemInstruction: { parts: [{ text }] }`。
   - **多模态图片**：解析 `data:<mime>;base64,<data>` 为 `{ inlineData: { mimeType, data } }`（非 `data:` URL 降级为文本占位避免 400）。
   - **原生工具调用回灌（`assistant` → `role: 'model'`）**：
     - 先筛选 `m.providerBlocks` 中 `provider === 'gemini'` 的项；**若非空，则全量且独占使用这些原始 `part`**（按原序包含纯 `text`、`thought`、`functionCall` 以及每个 Part 同级的 `thoughtSignature`，**绝不与 `m.content` 或 `m.toolCalls` 混拼**）；
     - 同时建立 `callId -> name` 映射表（优先从原始 `functionCall` Part 及 `m.toolCalls` 提取）供后续 `role: 'tool'` 查找函数名；
     - 仅当本 adapter 的 `providerBlocks` 为空时，才回退按 `m.content` 文本 + `m.toolCalls` 构造 `{ functionCall: { id, name, args } }`（若 `c.extraContent?.google?.thought_signature` 存在亦顺手恢复为 `thoughtSignature`）。
   - **工具结果回灌（`role: 'tool'` → `role: 'user'`）**：
     - 转为 `{ functionResponse: { ...(id ? { id } : {}), name, response: { result: content } } }`（`response` 必须为 JSON object）；
     - 紧随的 `view_image` `user` 多模态消息与相邻 `user` 消息自动合并进同一个 `role: 'user'` 的 `parts` 数组，保证 `contents` 严格满足 `user` / `model` 交替。
   - **工具声明清洗**：`tools: [{ functionDeclarations }]`；递归清洗参数 schema 中 Gemini 不支持的 JSON Schema 元键（如 `$schema`、`additionalProperties`）。
5. **思考参数 `generationConfig.thinkingConfig`（v2 修正 `off` 策略）**：
   - 温度/topP/maxTokens：`temperature`、`topP`、`maxOutputTokens`（`undefined` 不发）。
   - `params.reasoning` 未传 → 不发 `thinkingConfig`。
   - `params.reasoning === 'off'` / `'none'`：
     - 若模型匹配 `/gemini-2\.5-flash/i` → 发 `{ thinkingBudget: 0 }`（官方支持关思考）；
     - 若模型匹配 `/gemini-3.*flash/i` → 发 `{ thinkingLevel: 'MINIMAL' }`（官方支持近关思考）；
     - 其他模型（含 `gemini-2.5-pro`、`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-helium` 等不支持关思考的模型）→ **省略 `thinkingConfig`**（不赌 400）。
   - `params.reasoning` 为纯数字字符串（如 `'4096'`）→ 发 `{ includeThoughts: true, thinkingBudget: Number(s) }`。
   - `params.reasoning` 为等级名（`minimal`/`low`/`medium`/`high`/`xhigh`）：
     - 若模型匹配 `/gemini-2\.5/i` → 映射 `thinkingBudget`（`minimal:0, low:1024, medium:4096, high:16384, xhigh:24576`）+ `includeThoughts: true`；
     - 否则（Gemini 3 / 4 系列）→ 发 `{ includeThoughts: true, thinkingLevel: level.toUpperCase() }`。
6. **SSE 流式消费与状态快照**：
   - 解析 `data:` JSON，遍历 `candidates[0].content.parts[]`：
     - **分片合并、flush 产出与签名保护规则（v3 明确）**：在 adapter 流循环内维护待刷新的纯文本/纯思考缓冲块（仅当新分片与缓冲块同为纯 `text` 或同为 `thought:true` 文本、且**双方均不含 `thoughtSignature` 与 `functionCall`** 时才拼接文本）；
       - 只要遇到带 `thoughtSignature`、`functionCall` 或类型切换的 Part，立即先 **flush 缓冲块并通过 `yield { providerBlock: { provider: 'gemini', part: bufferedPart } }` 产出**，再将当前 Part 原样深拷贝独立 `yield { providerBlock: { provider: 'gemini', part } }`；
       - 流结束前（`done` 之前）同样必须 **flush 残余缓冲块并 `yield { providerBlock }`**，确保 `providerBlocks` 覆盖本跳全部有序内容（不丢任何前文 `text` 或 `thought`）；
     - `part.thought === true` 且有 `part.text` → `yield { reasoning: part.text }`；
     - 非 `thought` 且有 `part.text` → `yield { delta: part.text }`；
     - `part.functionCall` → 分配自增槽位 `toolIdx++`，`id = part.functionCall.id || 'gemini_call_' + toolIdx`，`yield { toolCallDelta: { index, id, name, argsText: JSON.stringify(args), ...(part.thoughtSignature ? { extraContent: { google: { thought_signature: part.thoughtSignature } } } : {}) } }`。
   - **Usage 提取（覆盖口径，取最后一帧 `usageMetadata`）**：
     - `tokens_in = promptTokenCount`；
     - `tokens_out = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0)`；
     - `cached = cachedContentTokenCount`。
   - **FinishReason 映射**：`MAX_TOKENS` → `'max_tokens'`（命中 `TRUNCATED_FINISH`），`STOP` → `'stop'`，其他（`SAFETY`/`RECITATION`/`MALFORMED_FUNCTION_CALL` 等）转小写并写入 `StreamDebug` 尾部现场。
   - **错误映射**：401→`BAD_KEY`、403→`FORBIDDEN`、404→`NOT_FOUND`、429→`RATE_LIMIT`、5xx→`SERVER`、其余→`HTTP`（提取 `error.message` 脱敏进 `detail`）。

---

### 3.3 Anthropic 原生 Adapter（`apps/server/src/providers/anthropic.ts`）

**病灶**：`kind: 'anthropic'` 目前映射到 `openai-compat`，无法直连官方 `https://api.anthropic.com/v1/messages`，也用不上官方 Extended Thinking 签名回传与 Prompt Caching（`cache_control` + `cache_creation_input_tokens` 记账）。

**改法**：新建 `AnthropicNativeAdapter implements Adapter`（`readonly kind = 'anthropic'`），注册至 `providers/index.ts` 的 `registry.anthropic`。

1. **能力声明**：
   - `tools: 'native'`, `jsonSchema: true`, `systemRole: true`, `streamUsage: true`, `promptCache: 'explicit'`, `contextWindow: 200000`, `maxOutput: 64000`, `imageParts: true`, `nativeToolRole: true`。
2. **端点与请求头**：
   - 默认 base URL：`https://api.anthropic.com`。
   - URL 构造：去掉尾斜杠后，若已以 `/v1/messages` 结尾直接用；若以 `/v1` 结尾拼 `/messages`；否则拼 `/v1/messages`。模型列表同理 `${apiBase}/models`（支持 `GET /v1/models`，解析 `data[].id`）。
   - 请求头：`Content-Type: application/json`、`anthropic-version: 2023-06-01`、`x-api-key: cfg.apiKey`（若存在），合并 `cfg.extra?.headers`。
   - 统一调 `outboundFetch` / `outboundJson`，对象字面量显式写 `signal` / `timeoutMs: req.timeoutMs ?? 15_000`，严格满足 C1/C2/C6 与 `redactSecrets`。
3. **消息、多模态、工具与 Prompt Cache 转换**：
   - **`max_tokens` 必填兜底**：未填时默认 `8192`。
   - **System**：合并所有 `role === 'system'`，以 block 数组发送 `[{ type: 'text', text }]`；若 `cfg.extra?.promptCache !== false` 且 system 非空，在最后一块加 `cache_control: { type: 'ephemeral' }`。
   - **Tools**：映射为 `{ name, description, input_schema: parameters }`；若开启缓存且有 tools，在最后一条 tool 加 `cache_control: { type: 'ephemeral' }`。
   - **Messages 归一化（严格 `user`/`assistant` 交替 + `tool_result` 前置 + 首条为 `user`）**：
     - 普通 `user` 文本/图片：`data:<mime>;base64,<data>` → `{ type: 'image', source: { type: 'base64', media_type: mime, data } }`；
     - `assistant` 带工具调用：筛选 `m.providerBlocks` 中 `provider === 'anthropic'` 的块；**若非空则全量且独占使用该块序列**（保序输出 `thinking` 含 `signature`、`redacted_thinking` 含原始 `data`、`text`、`tool_use`，**绝不与 `m.content`/`m.toolCalls` 混拼**）；仅当为空时才退回从 `m.content` + `m.toolCalls` 构造 `text` + `tool_use` 块；
     - `role: 'tool'`：转为 `{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }`，归入 `role: 'user'` 消息；
     - **连续同 role 合并与块序硬规则**：合并相邻 `user` 消息的 `content` 数组时，**强制稳定排序将所有 `tool_result` 块排在最前，`text` / `image` 块排在其后**（满足 Anthropic 要求 `tool_result` 必须紧接上一条 `assistant.tool_use`、先于普通内容，否则 400）；
     - 若过滤空消息后首条为 `assistant`，前置一条 `{ role: 'user', content: [{ type: 'text', text: '（继续）' }] }` 保底，并**向 `StreamDebug.tail` 写一条 `[normalize] prepended synthetic user turn`** 留痕不静默。
4. **思考参数与防 400 护栏（v2 明确 `budget < 1024` 恢复温度）**：
   - `params.reasoning` 未传或为 `'off'` / `'none'` → 不发 `thinking`，正常发 `temperature` / `top_p`。
   - `params.reasoning` 开启（`minimal`/`low`/`medium`/`high`/`xhigh` 或正整数）：
     - 若 `cfg.extra?.adaptiveThinking === true` → 发 `thinking: { type: 'adaptive' }` + `output_config: { effort }`，省略 `temperature` / `top_p`；
     - 否则走 `enabled + budget_tokens`：预算映射 `minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768`（纯数字直接取整并下限 `1024`）；
     - 计算 `budget = Math.min(rawBudget, max_tokens - 1024)`；
     - **若 `max_tokens <= 1024` 或 `budget < 1024`**（如 `gate` 24 tokens、`reflect` 900 tokens）：**跳过 `thinking` 并照常恢复发送 `temperature` / `top_p`**；
     - **若 `budget >= 1024`**：发 `thinking: { type: 'enabled', budget_tokens: budget }` 并**强制省略 `temperature` 和 `top_p`**。
5. **SSE 事件流状态机**：
   - 按 `event:` / `data:` 帧解析：
     - `message_start`：记录 `message.model` 及初始 `input_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`、`output_tokens`；
     - `content_block_start`：按 `index` 建块状态（`text` / `thinking` / `redacted_thinking` / `tool_use`）；`tool_use` 立刻发首帧 `toolCallDelta`（`index`、`id`、`name`），`redacted_thinking` 直接记录 `data`；
     - `content_block_delta`：
       - `text_delta` → 累积块文本 + `yield { delta }`；
       - `thinking_delta` → 累积块思考 + `yield { reasoning }`；
       - `signature_delta` → 累积块 `signature`；
       - `input_json_delta` → 累积 `partial_json` + `yield { toolCallDelta: { index, argsText: partial_json } }`；
     - `content_block_stop`：将完成的原始块（`thinking` 含完整 `thinking`+`signature`、`redacted_thinking` 含 `data`、`text`、`tool_use` 含解析后的 `input` 对象）通过 `yield { providerBlock: { provider: 'anthropic', block } }` 吐出；
     - `message_delta`：更新 `stop_reason`；**对 `usage` 字段按 Anthropic 规范采取覆盖不累加**（`output_tokens` 及若存在的 `input_tokens` / `cache_*` 均用最新值覆盖，绝不 `+=`）；
     - `error`：记入 `StreamDebug.tail` 并**始终抛错不静默标为完成**——若尚未吐出任何正文/思考/工具，按 `error.type` 映射为对应 `ProviderError`（如 `overloaded_error`→`SERVER`、`rate_limit_error`→`RATE_LIMIT`、`authentication_error`→`BAD_KEY`、`invalid_request_error`→`HTTP`）；若已有部分输出后再收到 `error` 帧，先 `yield { debug }` 再抛 `ProviderError('STREAM', ...)`（由 `tool-loop.ts` `catch` 保留已吐内容并经 `turn.ts` 落为 `interrupted` 可续写）；`ping` 仅计 `frames` 不污染 `tail`。
   - **最终 Usage 汇总（与 `cost.ts:360` 严格对齐）**：
     - `tokens_in = rawInputTokens + cacheRead + cacheWrite`；
     - `cached = cacheRead`；
     - `tokens_cache_write = cacheWrite`；
     - `tokens_out = outputTokens`。
   - **错误映射**：401→`BAD_KEY`、403→`FORBIDDEN`、404→`NOT_FOUND`、429→`RATE_LIMIT`、529/5xx→`SERVER`、其余→`HTTP`；同时解析 `max_tokens: N > M` 400 错误里的上限填充 `maxTokensLimit`。

---

### 3.4 `core/vision.ts` 适配原生 `anthropic` / `gemini`

**病灶**：`apps/server/src/core/vision.ts:341-404` 硬编码 OpenAI `/chat/completions`，用户将 VLM 识图或贴图起名指向原生 `anthropic` 或 `gemini` provider 时必报 404/400。

**改法**：
- 保留 `prov.kind === 'mock'` 快路径；
- 保留 `openai-compat` / `custom` 现有 `outboundJson` 非流式路径（保证既有 `accept-vision.mjs` 100% 零回归）；
- 当 `prov.kind === 'anthropic' || prov.kind === 'gemini' || prov.kind === 'ollama'` 时，复用 `adapterFor(prov.kind).stream(...)`（避免在 `vision.ts` 重复维护第二套协议转换、鉴权头、图片编码与脱敏逻辑）：
  - 构造 `StreamRequest`：`{ model: cfg.model_id, messages: [{ role: 'user', content: [{ type: 'text', text: usePrompt }, { type: 'image_url', image_url: { url: dataUrl } }] }], params: { max_tokens: cfg.maxTokens }, signal: opts.signal, purpose: 'vision', timeoutMs: cfg.timeoutMs }`（**v2：不传 `reasoning: 'off'`，避免对不支持关思考的 Gemini 模型触发 400**）；
  - 拼合 `chunk.delta`、汇总 `usage`，遇到 `ProviderError('ABORTED')` / `OutboundError` / `TIMEOUT` 严格映射到既有 `DescribeResult` 失败形态（`timeout` / `error` / 外部取消重抛）。

---

### 3.5 前端设置页与顺路小项

1. **`apps/web/src/components/settings/shared.tsx`**：
   - 更新 `PROVIDER_KINDS` 文案：
     - `anthropic` → `'anthropic（Anthropic 原生 Messages API）'`
     - `gemini` → `'gemini（Google Gemini 原生 API）'`
   - 扩充 `BASE_URL_PRESETS`（为每项增加可选 `kind` 字段）：
     - 新增 `{ label: 'Anthropic（原生）', kind: 'anthropic', url: 'https://api.anthropic.com', model: 'claude-sonnet-4-6' }`
     - 新增 `{ label: 'Gemini（原生 AI Studio）', kind: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-4-neon' }`
     - 新增 `{ label: 'Gemini（OpenAI 兼容）', kind: 'openai-compat', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'models/gemini-4-neon' }`
     - 既有项补齐 `kind`（`Ollama（本机）` 补 `kind: 'ollama'`，其余 `kind: 'openai-compat'`）。
2. **`apps/web/src/components/settings/ProvidersTab.tsx`**：
   - 点击 `BASE_URL_PRESETS` 芯片时联动更新 `kind`、`base_url`、`model_hint`；
   - `base_url` 和 `api_key` 的 `placeholder` 按 `draft.kind` 动态提示；
   - 当 `draft.kind === 'gemini'` 且 `draft.base_url` 匹配 `/\/openai(\/chat\/completions)?\/?$/i` 时，表单内联显示黄色警示与修正提示；
   - 严守 `accept-settings-split.mjs`（不破坏顶层 53 声明基线，若新增顶层导出同步更新 `settings-decls.json`）与 `accept-mobile-layout.mjs`（文案不含版本号沿革）。
3. **顺路小项 1 · `apps/web/src/components/settings/SearchTab.tsx` & `apps/server/src/core/websearch.ts`**：
   - 后端 `readSearchConfig` / `writeSearchConfig` 对 `timeoutMs` 钳位 `[3000, 120000]`（默认 `20000`）；
   - 前端 `SearchTab.tsx` 在「行为」行新增「单次超时」数字输入框（单位秒 `3 ~ 120`，读写换算 `Math.round(ms / 1000)` ↔ `sec * 1000`）。
4. **顺路小项 2 · `docs/reference/EXTERNAL-API.md` 6 处代码对账**：
   - 同步修正：① 抬头版本；② `/messages` 的 `limit` 上限 `200`；③ `wait` 补第 6 个 `reason: 'closed'`；④ `chat.roundActive` 标注当前恒为 `false`、判轮中用 `/wait`；⑤ `/me` 的 `files.root` 仅需「回环 + `expose_paths`」两道闸；⑥ 注明 `maxChars` 为客户端桥参数、服务端无此 query，并修正 `api/ext.ts` 源码路径。
5. **顺路小项 3 · 文件工具路径前缀报错优化（六月开工时追加，源自小克实踩）**：
   - **病灶**：`apps/server/src/core/files.ts:331`（及 `preview.ts:69`）仅报「路径必须以 self/、shared/ 或 extra/ 开头」，模型漏写前缀（如传 `review-xxx/DESIGN.md` 或 `./shared/...`）时不回显入参也不给示例，容易连续出错。
   - **改法**：保持 `code: 'path_outside'` 沙盒语义不变，报错信息追加回显收到的路径（截断防过长）与合法前缀示例（如 `shared/xxx/file.md`、`self/notes.md`、`extra/docs/...`）；若剥掉前导 `./` 后恰好命中 `shared/` 下存在的文件/目录，附一句「是不是想访问 `shared/...`？」（仅提示不自动放行）。

---

## 4. 迁移 / 回滚与实施分批

- **Schema 迁移**：无（保持 `schema v14`）。
- **分批实施顺序**（每批独立 `typecheck` + 专项验收全绿，不写工时）：
  - **批 1（契约与计费底座）**：`providers/types.ts`、`core/types.ts`、`core/cost.ts`、`core/turn/*`（`providerBlocks` 生命周期 + `tokens_cache_write` 全链路 + `toolRound===0` 去图重试守卫 + `openai-compat` 忽略 `providerBlocks`）→ 验收既有套件 + `cost` 精准数字单测。
  - **批 2（Anthropic 原生 Adapter）**：`providers/anthropic.ts` + `providers/index.ts` 注册 → 验收 `accept-provider-anthropic.mjs` 全绿。
  - **批 3（Gemini 原生 Adapter）**：`providers/gemini.ts` + `providers/index.ts` 注册 → 验收 `accept-provider-gemini.mjs` 全绿。
  - **批 4（Vision + 前端设置 + 顺路小项 + 全量收尾）**：`core/vision.ts`、`ProvidersTab.tsx`、`shared.tsx`、`SearchTab.tsx`、`core/websearch.ts`、`docs/reference/EXTERNAL-API.md`、`accept-proxy.mjs:864` 动态版本修复 → 验收 `accept-v113-ui-and-small.mjs` + 全量回归 + 文档收尾。
- **回滚**：纯代码版本，回退 git commit 重打 `dist` 重启即可。

---

## 5. 验收标准（可执行强断言，含精确数字与阴性对照）

所有新套件须以 `import './lib/isolate.mjs';` 开头并登记进 `scripts/lib/suites.mjs`：

1. **已落地 `scripts/accept-tool-thought-signature.mjs`（16 项，已绿）**：`openai-compat` 两跳 `extra_content.google.thought_signature` 透传、阴性零副作用、并行工具、缺 `index` 聚合、跨帧深合并、源码接线。
2. **新增 `scripts/accept-provider-gemini.mjs`（预计 ≥ 20 项）**：起本地 `127.0.0.1` 假 Gemini REST 端点：
   - URL 规范化（`models/gemini-4-neon` 剥离前缀，请求路径精确为 `/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`）、请求头带 `x-goog-api-key` 且 URL 不含 `key=`；
   - **阴性 fail-closed**：误配 `.../v1beta/openai/` 时零出站请求，抛 `ProviderError('CONFIG')` 且 `retryable === false`；
   - `systemInstruction` 分离、多模态 `inlineData` 转换；
   - **连续同 role 合并 + 阴性对照**：输入 3 条连续 `user`，假端点若收到相邻同 role 直接返 400，断言实际收到合并后 1 条 `user`（3 parts）并 200 通过；
   - 思考参数：`gemini-4-neon` + `xhigh` 发 `thinkingLevel: 'XHIGH'` + `includeThoughts: true`；`gemini-2.5-pro` + `medium` 发 `thinkingBudget: 4096`；`gemini-2.5-flash` + `off` 发 `thinkingBudget: 0`；**`gemini-4-neon` + `off` 与 `gemini-2.5-pro` + `off` 均不发 `thinkingConfig`**（防 400）；
   - **流式消费与精确数字断言**：假端点返 `thought:true` 分片 + 2 段普通 `text` 分片 + 带 `thoughtSignature:'sig_g1'` 的 `functionCall` + `usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 50, cachedContentTokenCount: 40 }` + `finishReason: 'MAX_TOKENS'` → 精确断言 `tokens_in === 120`、`tokens_out === 80`、`cached === 40`、`finishReason === 'max_tokens'`，且相邻纯 `text` 分片已合并而带 `thoughtSignature` 的 `functionCall` Part 未被合并篡改；
   - **两跳工具回灌端到端（含前文保真、全量独占与阴性校验）**：第 1 跳同时返回「先 2 段纯 `text` 前文 + `thought:true` 思考分片 + 带 `thoughtSignature:'sig_g1'` 的 `functionCall`」；第 2 跳假端点严格校验 `contents` 里 `model.parts` **精确包含 3 个有序 Part（合并后的前文 `text`、合并后的 `thought`、带 `thoughtSignature === 'sig_g1'` 的 `functionCall`）且无丢失、无重复混拼**，紧随 `user` 为 `functionResponse`（缺前文或签名或重复均返 400）→ 断言第 2 跳 200；
   - `listModels` 过滤 `generateContent` 并剥离 `models/` 前缀 + `test` 连通；
   - **Vision 端到端强断言**：`vision.ts` 配原生 `gemini` 识图，断言假端点收到 `inlineData` 且不带 `thinkingConfig`（不发 `off`），并验证传入的 `purpose: 'vision'` 与 `timeoutMs` 真正命中（含超短 `timeoutMs` 触发 `failure: 'timeout'` 阴性验证）。
3. **新增 `scripts/accept-provider-anthropic.mjs`（预计 ≥ 22 项）**：起本地 `127.0.0.1` 假 Anthropic Messages 端点：
   - 请求头带 `x-api-key` + `anthropic-version: 2023-06-01` + 合并 `extra.headers`；
   - `max_tokens` 未填兜底 `8192`；`system` 与 `tools` 末项带 `cache_control: { type: 'ephemeral' }`（`extra.promptCache: false` 时无 `cache_control`）；
   - **连续 `user` 合并 + `tool_result` 前置 + 首条补位留痕（含阴性对照）**：假端点若发现 `user.content` 中 `text`/`image` 排在 `tool_result` 前或存在相邻同 role 直接返 400；验证带 `view_image` 图片的工具回灌合并为单条 `user` 且 `tool_result` 严格在最前；验证首条为 `assistant` 时补位 `（继续）` 且 `StreamDebug.tail` 出现 `[normalize]` 标记；
   - **思考防 400 护栏**：`reasoning: 'high'` + `max_tokens: 4096` 时省略 `temperature`/`top_p` 且 `budget_tokens === 3072`（`< 4096`）；`max_tokens: 24`（gate）与 `max_tokens: 900`（reflect）均跳过 `thinking` **且恢复发送 `temperature`**；
   - **SSE 状态机与 `message_delta` 覆盖语义**：假端点在 `message_start` 发 `output_tokens: 5`，在两帧 `message_delta` 分别发 `output_tokens: 20` 与 `output_tokens: 500` → 断言最终 `tokens_out === 500`（覆盖而非 `5+20+500=525`）；
   - **两跳工具回灌 + `redacted_thinking` 字节保真 + 重试保块 + 中途 error 断言 + 跨 adapter 隔离**：第 2 跳假端点严格校验 `assistant.content` 保序带回 `thinking`（完整 `signature`）+ `redacted_thinking`（原始 `data` 字节级精确相等）+ 前文 `text` + `tool_use`（无重复混拼，缺签名或篡改 `data` 返 400）；验证第 2 跳遭遇 `maxTokensLimit` 400 降档重试时，第 1 跳存入 `ctx.messages` 的 `providerBlocks` 完好保留且重试成功；验证流中途已吐部分正文后收到 `event: error` 帧时，先记录 `StreamDebug.tail` 再抛 `ProviderError('STREAM')` 且外层保留已吐文本；验证带 `providerBlocks` 的消息喂给 `OpenAiCompatAdapter` 时请求体零泄漏；
   - **`tokens_cache_write` 与 `cost.ts` 精准数字记账端到端**：单价设 `price_in=20, price_cached=2, price_cache_write=25, price_out=100`，假端点返 `input_tokens=1000, cache_read_input_tokens=5000, cache_creation_input_tokens=2000, output_tokens=500` → 精确断言 `usage.tokens_in === 8000`、`usage.cached === 5000`、`usage.tokens_cache_write === 2000`、`usage.tokens_out === 500`，落入 `cost_ledger` 后 `tokens_cache_write === 2000` 且 `Math.abs(cost - 0.13) < 1e-9`（若不减 `cacheWrite` 会算出 `0.17` 必红）；另加 1 条分档阈值断言验证按 `8000` 总输入命中分档；
   - `listModels` / `test` 与 `vision.ts` 配原生 `anthropic` 识图（强断言 `purpose: 'vision'` 与 `timeoutMs` 生效，含超时阴性用例）。
4. **新增 `scripts/accept-v113-ui-and-small.mjs`（预计 ≥ 12 项）**：
   - `SearchTab.tsx` 含超时配置输入框与秒/毫秒换算，`readSearchConfig` / `writeSearchConfig` 对 `timeoutMs` 钳位 `[3000, 120000]`（含 `<3000`、>120000、NaN 阴性对照）；
   - `ProvidersTab.tsx` / `shared.tsx` 去掉过时「P1 暂按兼容端点走」文案、预设包含 Anthropic/Gemini 原生且点击联动 `kind`、`/openai` 误配警告存在；
   - `EXTERNAL-API.md` 6 处对账断言。
5. **全量与守卫回归**：
   - `npm run typecheck` 0 错；`npm run build` 成功；
   - `accept-outbound.mjs`（AST C1–C6 全绿）、`accept-proxy.mjs`（修复硬编码版本号后全绿）、`accept-settings-split.mjs`、`accept-vision.mjs`、`accept-cost-attribution.mjs`、`accept-price-tiers.mjs` 全绿；
   - 全量 `node scripts/accept-parallel.mjs` 全绿、`accept-count` 0 漂、`check-promises` 0 违规。

---

## 6. 开放问题与待拍板清单

| # | 问题 | 默认建议（不拍板则按此执行） |
|---|---|---|
| Q1 | **C17 `reflect.ts` 是否改接 `pickUtility('summary')`？**（与 v0.19 六月「反思固定主档」拍板冲突） | 默认**维持主档不改**（小克 / 小嘎均同意），在 TODO 移出冲突项并记明依据 |
| Q2 | ~~`cost.ts` 缓存写计费口径~~（**v2 已实查源码定案**） | 见 §3.1：`cost.ts:360` 改为 `Math.max(0, tokensIn - cached - cacheWrite)`，`tokens_in` 统一为含缓存读写总输入，既有测试 0 冲突 |
| Q3 | **Anthropic 思考模式** | 默认 `enabled + budget_tokens`（兼容全系 Claude 3.7/4/5），预留 `extra.adaptiveThinking === true` 走 `adaptive + output_config.effort`（小克同意） |
| Q4 | **`accept-proxy.mjs:864` 硬编码 `APP_VERSION === '1.12.0'`** | 改为动态读取 `version.ts`（小克同意） |
| Q5 | **D9 存量 `kind='gemini'` + `/openai` URL 升级即 fail-closed 报 `CONFIG`** | 保留 fail-closed（防静默错发），在 CHANGELOG 升级提示里醒目写明改法（小嘎提请六月确认 breaking 口径） |

---

## 7. 变更记录

- **v1（2026-12-19 15:30 · by 知鱼）**：初稿完成，基于 `v1.12.0` 实测基线与全仓只读侦察编写。
- **v2（2026-12-19 15:38 · by 知鱼）**：吸收首轮评审（小嘎 / 小克）全部阻塞项与高价值建议，连带同步 `§0.1 / §0.2 / §2 / §3.1 / §3.2 / §3.3 / §3.4 / §4 / §5 / §6 / §7`：
  1. **收（小嘎 + 小克阻塞项 Q2）**：实查 `core/cost.ts:360` 原公式未扣 `cacheWrite`，明确改为 `Math.max(0, tokensIn - cached - cacheWrite)` 并附精确手算 `0.13` 元与分档断言（全库既有测试 0 冲突）。
  2. **收（小嘎阻塞项 `providerBlocks` 生命周期）**：补齐 `maxTokensLimit` 重试保留前序跳块、去图重试限 `toolRound === 0`、断线/续写语义与 `openai-compat` 严格忽略隔离。
  3. **收（小克阻塞项 Gemini `off` 400）**：`reasoning: 'off'` 仅对 `gemini-2.5-flash*` 发 `thinkingBudget: 0`、`gemini-3*flash*` 发 `MINIMAL`，Gemini 2.5 Pro / Gemini 4 等省略 `thinkingConfig`；`vision.ts` 不再对原生 Gemini 传 `reasoning: 'off'`。
  4. **收（小克 + 小嘎多项非阻塞建议）**：Anthropic `message_delta.usage` 覆盖不累加、合并 `user` 时 `tool_result` 强制排最前、`budget < 1024` 恢复发送 `temperature`/`top_p`、`timeoutMs: req.timeoutMs ?? 15_000`、首条补位记进 `StreamDebug.tail`、验收全部换成精确数字预期 + 阴性对照 + `purpose:'vision'`/`timeoutMs` 强断言；补充 4 批落地顺序。
  5. **未收说明**：`vision.ts` 仍复用 `adapter.stream` 而非另写一套非流式协议转换（避免鉴权/脱敏/图片编码双写漂移，通过强断言兜底）；本轮按六月拍板保留 Gemini + Anthropic 双原生，通过 4 批实施控制单批复杂度。
- **v3（2026-12-19 15:46 · by 知鱼）**：吸收第 2 轮小白（@GPT）两条阻塞项与两条建议（小克 / 小嘎已答「能」并同步认同），连带同步 `§0.2(D5) / §3.1 / §3.2.4 / §3.2.6 / §3.3.3 / §3.3.5 / §5 / §7`：
  1. **收（小白阻塞项 1 · Gemini 丢前文/思考块）**：§3.2.6 显式规定缓冲块在切换点与流尾 flush 时均必须 `yield { providerBlock }`，保证纯 `text`、`thought`、`thoughtSignature`、`functionCall` 全量保序进 `providerBlocks`。
  2. **收（小白阻塞项 2 · 混拼重复/乱序）**：§0.2(D5) / §3.1 / §3.2.4 / §3.3.3 统一确立「全量独占规则」——本 adapter 的 `providerBlocks` 非空即 100% 独占重建，绝不与 `m.content` / `m.toolCalls` 混拼；§5 #2 补「前文 `text` + `thought` + 签名 `functionCall` 精确 3 Part 保序无重复」端到端强断言。
  3. **收（小白建议 2 条）**：§3.3.5 明确流中途已有输出后再遇 `event: error` 时写 `StreamDebug.tail` 并抛 `ProviderError('STREAM')` 保留已吐正文；§5 #3 补 `redacted_thinking.data` 字节保真与中途 `error` 状态断言。
- **v3.1（2026-12-19 16:03 · by 知鱼）**：六月拍板定稿（Q1/Q3/Q4/Q5 全按默认）并回「开工」；追加顺路小项 3（`files.ts` / `preview.ts` 路径前缀报错回显入参、正确示例与 `shared/` 命中提示），并入批 4 与 `accept-v113-ui-and-small.mjs`。
