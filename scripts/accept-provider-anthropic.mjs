// 专项验收 · Anthropic 原生 Messages API Adapter（`accept-provider-anthropic`）
//
// 覆盖 DESIGN-20261219-provider-adapters-draft.md §3.3 & §5 #3：
//   - 注册表与能力位（promptCache='explicit' / nativeToolRole / imageParts）
//   - 请求头（x-api-key / anthropic-version / extra.headers，无 Authorization）
//   - max_tokens 兜底 8192、system & tools 末项 cache_control（可关）
//   - 连续 user 合并 + tool_result 严格前置（含 view_image 图片）+ 首条 assistant 补位留痕
//   - 多模态 base64 image 块转换
//   - 思考防 400 护栏（budget 钳位、<=1024/budget<1024 跳过并恢复 temperature、adaptiveThinking）
//   - SSE message_delta.usage 覆盖不累加、stop_reason='max_tokens'、ping 不污染 tail
//   - 两跳工具回灌 + redacted_thinking 字节保真 + 全量独占无重复
//   - runToolLoop 级 maxTokensLimit 降档重试保留前序 providerBlocks
//   - 中途 event: error（先吐 debug 再抛 STREAM）与 0 输出 overloaded_error（抛 SERVER）
//   - 跨 Adapter 隔离（OpenAiCompatAdapter 忽略 providerBlocks）
//   - tokens_cache_write 与 cost.ts 精准数字记账（0.13 元 vs 旧公式 0.17 元，含分档阈值）
//   - listModels / test / 401 BAD_KEY
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-provider-anthropic.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const { adapterFor } = await import('../apps/server/src/providers/index.ts');
const { AnthropicNativeAdapter, buildAnthropicBody, parseAnthropicMaxTokensLimit } = await import('../apps/server/src/providers/anthropic.ts');
const { makeSystemMessage } = await import('../apps/server/src/providers/types.ts');
const { OpenAiCompatAdapter } = await import('../apps/server/src/providers/openai.ts');
const { runStreamHop } = await import('../apps/server/src/core/turn/stream-hop.ts');
const { runToolLoop } = await import('../apps/server/src/core/turn/tool-loop.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const { upsertPrice, recordCost } = await import('../apps/server/src/core/cost.ts');
const { insertAgent, insertChat, insertProvider, activeSession } = await import('../apps/server/src/core/repo.ts');
const { TurnBudget } = await import('../apps/server/src/core/files.ts');
const { createHandoff } = await import('../apps/server/src/core/handoff.ts');
const { newViewImageState } = await import('../apps/server/src/core/viewimage.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { callVision, writeVisionConfig } = await import('../apps/server/src/core/vision.ts');
const { keyring, encryptSecret } = await import('../apps/server/src/crypto/envelope.ts');

function sendAnthropicSse(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const ev of events) {
    if (ev.event) res.write(`event: ${ev.event}\n`);
    res.write(`data: ${JSON.stringify(ev.data)}\n\n`);
  }
  res.end();
}

const seen = [];
let handler = (_req, res, _body) => {
  sendAnthropicSse(res, [
    { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 1 } } } },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } } },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
};

const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      /* ignore */
    }
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
    handler(req, res, parsed);
  });
});

await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const port = fake.address().port;

const baseCfg = (extra = {}) => ({
  id: 'fake-anthropic',
  kind: 'anthropic',
  baseUrl: `http://127.0.0.1:${port}`,
  apiKey: 'sk-ant-test-secret',
  extra,
});

const TOOLS = [
  {
    name: 'memory_search',
    description: 'search memory',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'view_image',
    description: 'view image',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
];

async function drainStream(adapter, req, cfg) {
  const chunks = [];
  let text = '';
  let reasoning = '';
  let usage = null;
  let debug = null;
  let finishReason = null;
  const providerBlocks = [];
  for await (const c of adapter.stream(req, cfg)) {
    chunks.push(c);
    if (c.delta) text += c.delta;
    if (c.reasoning) reasoning += c.reasoning;
    if (c.usage) usage = c.usage;
    if (c.debug) debug = c.debug;
    if (c.finishReason) finishReason = c.finishReason;
    if (c.providerBlock) providerBlocks.push(c.providerBlock);
  }
  return { chunks, text, reasoning, usage, debug, finishReason, providerBlocks };
}

try {
  // ================================================================ 1. 注册表与能力位
  console.log('\n--- 1. 注册表与能力位 ---');
  const adapter = adapterFor('anthropic');
  ok(
    '1.1 adapterFor("anthropic") 返回 AnthropicNativeAdapter 且能力位完整',
    adapter instanceof AnthropicNativeAdapter &&
      adapter.kind === 'anthropic' &&
      adapter.capabilities.promptCache === 'explicit' &&
      adapter.capabilities.nativeToolRole === true &&
      adapter.capabilities.imageParts === true,
    JSON.stringify(adapter.capabilities),
  );

  // ================================================================ 2. 请求头 + 3. max_tokens & cache_control
  console.log('\n--- 2-3. 请求头、max_tokens 兜底与 cache_control ---');
  {
    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'system', content: '你是测试助手' },
          { role: 'user', content: 'hello' },
        ],
        tools: TOOLS,
      },
      baseCfg({ headers: { 'x-custom-trace': 'trace-123' } }),
    );
    const req1 = seen[0];
    ok(
      '2.1 请求头含 x-api-key + anthropic-version: 2023-06-01 + extra.headers，且无 Authorization',
      req1.url === '/v1/messages' &&
        req1.headers['x-api-key'] === 'sk-ant-test-secret' &&
        req1.headers['anthropic-version'] === '2023-06-01' &&
        req1.headers['x-custom-trace'] === 'trace-123' &&
        !('authorization' in req1.headers),
      JSON.stringify({ url: req1.url, headers: req1.headers }),
    );
    ok(
      '3.1 max_tokens 未填兜底 8192，system 与 tools 末项带 cache_control: ephemeral',
      req1.body.max_tokens === 8192 &&
        req1.body.system?.[0]?.cache_control?.type === 'ephemeral' &&
        !req1.body.tools?.[0]?.cache_control &&
        req1.body.tools?.[1]?.cache_control?.type === 'ephemeral',
      JSON.stringify({ max_tokens: req1.body.max_tokens, system: req1.body.system, tools: req1.body.tools }),
    );

    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'system', content: '你是测试助手' },
          { role: 'user', content: 'no cache' },
        ],
        tools: TOOLS,
      },
      baseCfg({ promptCache: false }),
    );
    const req2 = seen[0];
    ok(
      '3.2 extra.promptCache=false 时 system 与 tools 均不带 cache_control',
      !req2.body.system?.[0]?.cache_control && !req2.body.tools?.some((t) => 'cache_control' in t),
      JSON.stringify({ system: req2.body.system, tools: req2.body.tools }),
    );

    // 3.3–3.5 v1.17.6：systemParts 静/动态分块 cache_control 精确控制与空块过滤
    const splitSysMsg = makeSystemMessage('静态规则前缀', '动态会话摘要');
    const builtSplit = buildAnthropicBody(
      {
        model: 'claude-sonnet-4-6',
        messages: [splitSysMsg, { role: 'user', content: 'split cache' }],
        tools: TOOLS,
      },
      baseCfg(),
    ).body;
    const countBreakpoints = (b) => {
      let n = 0;
      for (const s of b.system ?? []) if (s?.cache_control) n += 1;
      for (const t of b.tools ?? []) if (t?.cache_control) n += 1;
      for (const m of b.messages ?? []) {
        if (Array.isArray(m?.content)) {
          for (const blk of m.content) if (blk?.cache_control) n += 1;
        }
      }
      return n;
    };
    const bpCount = countBreakpoints(builtSplit);
    ok(
      '3.3 systemParts 拆 2 块时仅 system[0] 带 cache_control: ephemeral，system[1] 不带，总断点数 <= 4',
      Array.isArray(builtSplit.system) &&
        builtSplit.system.length === 2 &&
        builtSplit.system[0]?.text === '静态规则前缀' &&
        builtSplit.system[0]?.cache_control?.type === 'ephemeral' &&
        builtSplit.system[1]?.text === '动态会话摘要' &&
        !('cache_control' in builtSplit.system[1]) &&
        bpCount <= 4,
      JSON.stringify({ system: builtSplit.system, bpCount }),
    );

    const builtSplitOff = buildAnthropicBody(
      {
        model: 'claude-sonnet-4-6',
        messages: [splitSysMsg, { role: 'user', content: 'split cache off' }],
        tools: TOOLS,
      },
      baseCfg({ promptCache: false }),
    ).body;
    ok(
      '3.4 systemParts 在 promptCache=false 时 system[0]/[1] 与 tools 均不带 cache_control',
      Array.isArray(builtSplitOff.system) &&
        builtSplitOff.system.length === 2 &&
        !('cache_control' in builtSplitOff.system[0]) &&
        !('cache_control' in builtSplitOff.system[1]) &&
        countBreakpoints(builtSplitOff) === 0,
      JSON.stringify({ system: builtSplitOff.system }),
    );

    const builtBlankDyn = buildAnthropicBody(
      {
        model: 'claude-sonnet-4-6',
        messages: [
          {
            role: 'system',
            content: '静态规则前缀',
            systemParts: [
              { text: '静态规则前缀', cache: true },
              { text: '   \n\t  ', cache: false },
            ],
          },
          { role: 'user', content: 'blank dynamic' },
        ],
        tools: TOOLS,
      },
      baseCfg(),
    ).body;
    ok(
      '3.5 systemParts 中的空白动态块被自动过滤，不向 Anthropic 发空 text block',
      Array.isArray(builtBlankDyn.system) &&
        builtBlankDyn.system.length === 1 &&
        builtBlankDyn.system[0]?.text === '静态规则前缀' &&
        builtBlankDyn.system[0]?.cache_control?.type === 'ephemeral',
      JSON.stringify({ system: builtBlankDyn.system }),
    );
  }

  // ================================================================ 4. 连续 user 合并 + tool_result 前置 + 6. 多模态图片
  console.log('\n--- 4 & 6. 连续 user 合并、tool_result 强制前置与多模态 base64 图片 ---');
  {
    seen.length = 0;
    handler = (_req, res, body) => {
      const msgs = body?.messages ?? [];
      for (let i = 1; i < msgs.length; i++) {
        if (msgs[i].role === msgs[i - 1].role) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'adjacent same role' } }));
          return;
        }
      }
      for (const m of msgs) {
        if (m.role === 'user' && Array.isArray(m.content)) {
          let seenNonToolResult = false;
          for (const b of m.content) {
            if (b.type === 'tool_result' && seenNonToolResult) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'tool_result after non-tool block' } }));
              return;
            }
            if (b.type !== 'tool_result') seenNonToolResult = true;
          }
        }
      }
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 20, output_tokens: 5 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'merged ok' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };

    const res4 = await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'user', content: '第一句' },
          { role: 'user', content: '第二句' },
          {
            role: 'assistant',
            content: '我看看图',
            toolCalls: [{ id: 'toolu_img_1', name: 'view_image', args: { id: 'm1#0' } }],
          },
          // 故意先放带图 user 再放 tool，验证强制把 tool_result 排到 index 0
          {
            role: 'user',
            content: [
              { type: 'text', text: '（你要重看的原图）' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            ],
          },
          { role: 'tool', toolCallId: 'toolu_img_1', content: '{"mode":"attached"}' },
        ],
      },
      baseCfg(),
    );
    const body4 = seen[0].body;
    const mergedUserAfterTool = body4.messages[2];
    ok(
      '4.1 连续 user 合并且 tool_result 严格排在 index 0（text/image 在后），假端点严格校验 200',
      res4.text === 'merged ok' &&
        body4.messages.length === 3 &&
        body4.messages[0].role === 'user' &&
        body4.messages[0].content.length === 2 &&
        mergedUserAfterTool.role === 'user' &&
        mergedUserAfterTool.content[0].type === 'tool_result' &&
        mergedUserAfterTool.content[0].tool_use_id === 'toolu_img_1' &&
        mergedUserAfterTool.content[1].type === 'text' &&
        mergedUserAfterTool.content[2].type === 'image',
      JSON.stringify(body4.messages),
    );
    ok(
      '6.1 data:image/png;base64,... 精准转为 Anthropic image base64 块',
      mergedUserAfterTool.content[2]?.source?.type === 'base64' &&
        mergedUserAfterTool.content[2]?.source?.media_type === 'image/png' &&
        mergedUserAfterTool.content[2]?.source?.data === 'iVBORw0KGgo=',
      JSON.stringify(mergedUserAfterTool.content[2]),
    );
  }

  // ================================================================ 5. 首条 assistant 补位留痕
  console.log('\n--- 5. 首条 assistant 补位留痕 ---');
  {
    seen.length = 0;
    const res5 = await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'assistant', content: '前文' }],
      },
      baseCfg(),
    );
    const body5 = seen[0].body;
    ok(
      '5.1 首条为 assistant 时前置 user「（继续）」且 StreamDebug.tail 含 [normalize]',
      body5.messages[0]?.role === 'user' &&
        body5.messages[0]?.content?.[0]?.text === '（继续）' &&
        body5.messages[1]?.role === 'assistant' &&
        typeof res5.debug?.tail === 'string' &&
        res5.debug.tail.includes('[normalize]'),
      JSON.stringify({ first: body5.messages[0], tail: res5.debug?.tail }),
    );
  }

  // ================================================================ 7. 思考防 400 护栏
  console.log('\n--- 7. 思考参数与防 400 护栏 ---');
  {
    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'think high' }],
        params: { reasoning: 'high', max_tokens: 4096, temperature: 0.8, top_p: 0.9 },
      },
      baseCfg(),
    );
    const bHigh = seen[0].body;
    ok(
      '7.1 reasoning=high + max_tokens=4096 → budget_tokens=3072 且省略 temperature/top_p',
      bHigh.thinking?.type === 'enabled' &&
        bHigh.thinking?.budget_tokens === 3072 &&
        !('temperature' in bHigh) &&
        !('top_p' in bHigh),
      JSON.stringify(bHigh),
    );

    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'gate' }],
        params: { reasoning: 'high', max_tokens: 24, temperature: 0.2 },
      },
      baseCfg(),
    );
    await drainStream(
      adapter,
      {
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'reflect' }],
        params: { reasoning: 'medium', max_tokens: 900, temperature: 0.4 },
      },
      baseCfg(),
    );
    const bGate = seen[0].body;
    const bReflect = seen[1].body;
    ok(
      '7.2 max_tokens=24 (gate) 与 900 (reflect) 均跳过 thinking 且恢复发送 temperature',
      !('thinking' in bGate) &&
        bGate.temperature === 0.2 &&
        !('thinking' in bReflect) &&
        bReflect.temperature === 0.4,
      JSON.stringify({ bGate, bReflect }),
    );

    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'claude-opus-4-6',
        messages: [{ role: 'user', content: 'adaptive' }],
        params: { reasoning: 'high', max_tokens: 4096, temperature: 0.7 },
      },
      baseCfg({ adaptiveThinking: true }),
    );
    const bAdapt = seen[0].body;
    ok(
      '7.3 extra.adaptiveThinking=true 发送 adaptive + output_config.effort 且省略 temperature',
      bAdapt.thinking?.type === 'adaptive' &&
        bAdapt.output_config?.effort === 'high' &&
        !('temperature' in bAdapt),
      JSON.stringify(bAdapt),
    );
  }

  // ================================================================ 8. SSE usage 覆盖语义 & stop_reason & ping
  console.log('\n--- 8. SSE message_delta.usage 覆盖语义、stop_reason 与 ping 过滤 ---');
  {
    seen.length = 0;
    handler = (_req, res) => {
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 5 } } } },
        { event: 'ping', data: { type: 'ping' } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '半截回答' } } },
        { event: 'ping', data: { type: 'ping' } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 20 } } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 500 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };
    const res8 = await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'long' }] }, baseCfg());
    ok(
      '8.1 message_delta.usage 严格覆盖：tokens_out === 500（非 5+20+500=525）',
      res8.usage?.tokens_out === 500 && res8.usage?.tokens_in === 100,
      JSON.stringify(res8.usage),
    );
    ok(
      '8.2 stop_reason=max_tokens 原样透出，且 ping 仅计 frames 不污染 debug.tail',
      res8.finishReason === 'max_tokens' &&
        res8.debug?.frames === 9 &&
        !res8.debug?.tail.includes('ping'),
      JSON.stringify({ finishReason: res8.finishReason, frames: res8.debug?.frames, tail: res8.debug?.tail }),
    );
  }

  // ================================================================ 9. 两跳工具回灌 + redacted_thinking 字节保真 + 全量独占
  console.log('\n--- 9. 两跳工具回灌、redacted_thinking 字节保真与全量独占 ---');
  {
    seen.length = 0;
    let callNo = 0;
    const REDACTED_DATA = 'enc_blob_==/+';
    const FULL_SIG = 'sig_part_1_sig_part_2';

    handler = (_req, res, body) => {
      callNo += 1;
      if (callNo === 1) {
        sendAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 50, output_tokens: 10 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先查记忆' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_part_1_' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_part_2' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: REDACTED_DATA } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '我查一下' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 2 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_1', name: 'memory_search', input: {} } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"query":' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '"偏好"}' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 3 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      const asst = body?.messages?.find((m) => m.role === 'assistant');
      const c = asst?.content ?? [];
      const valid =
        c.length === 4 &&
        c[0]?.type === 'thinking' &&
        c[0]?.thinking === '先查记忆' &&
        c[0]?.signature === FULL_SIG &&
        c[1]?.type === 'redacted_thinking' &&
        c[1]?.data === REDACTED_DATA &&
        c[2]?.type === 'text' &&
        c[2]?.text === '我查一下' &&
        c[3]?.type === 'tool_use' &&
        c[3]?.id === 'toolu_1' &&
        c[3]?.name === 'memory_search' &&
        c[3]?.input?.query === '偏好';

      if (!valid) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `invalid assistant blocks: ${JSON.stringify(c)}` } }));
        return;
      }
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 80, output_tokens: 15 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '查到了！' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };

    const acc = { text: '', reasoning: '', rawToolAcc: new Map(), providerBlocks: [], roundUsage: null, lastFinishReason: null, streamDebug: null };
    const hop1 = await runStreamHop({
      adapter,
      providerRow: baseCfg(),
      chatId: 'c_ant_1',
      msgId: 'm_ant_1',
      model: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: '查查我的偏好' }],
      tools: TOOLS,
      params: { reasoning: 'medium', max_tokens: 8192 },
      signal: new AbortController().signal,
      toolMode: 'native',
      acc,
    });

    ok(
      '9.1 第 1 跳 runStreamHop 收集 4 个保序 providerBlocks 且 toolCalls 解析完整',
      hop1.providerBlocks.length === 4 &&
        hop1.toolCalls.length === 1 &&
        hop1.toolCalls[0].argsOk &&
        hop1.toolCalls[0].args.query === '偏好' &&
        hop1.providerBlocks[0].block.signature === FULL_SIG &&
        hop1.providerBlocks[1].block.data === REDACTED_DATA,
      JSON.stringify({ blocks: hop1.providerBlocks, toolCalls: hop1.toolCalls }),
    );

    const hop2Messages = [
      { role: 'user', content: '查查我的偏好' },
      {
        role: 'assistant',
        content: acc.text,
        toolCalls: hop1.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
        providerBlocks: hop1.providerBlocks,
      },
      { role: 'tool', toolCallId: 'toolu_1', content: '{"hits":[{"text":"喜欢绿茶"}]}' },
    ];
    const hop2 = await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: hop2Messages, tools: TOOLS }, baseCfg());
    const asstSent = seen[1]?.body?.messages?.find((m) => m.role === 'assistant');
    ok(
      '9.2 第 2 跳全量独占保序带回 4 块（无重复混拼、redacted_thinking 字节保真）且 200 返回正文',
      hop2.text === '查到了！' &&
        asstSent?.content?.length === 4 &&
        asstSent?.content?.[1]?.data === REDACTED_DATA,
      JSON.stringify({ text: hop2.text, asstSent }),
    );
  }

  // ================================================================ 10. runToolLoop 级 maxTokensLimit 重试保块
  console.log('\n--- 10. runToolLoop 级 maxTokensLimit 降档重试保留前序 providerBlocks ---');
  {
    ok(
      '10.0 parseAnthropicMaxTokensLimit 正确提取 max_tokens: 100000 > 64000 → 64000',
      parseAnthropicMaxTokensLimit('max_tokens: 100000 > 64000').maxTokensLimit === 64000,
      JSON.stringify(parseAnthropicMaxTokensLimit('max_tokens: 100000 > 64000')),
    );

    const agent = insertAgent({ name: 'AnthropicTester', persona: 'tester' });
    const chat = insertChat({ kind: 'dm', title: 'ant-retry-test', members: [agent.id] });
    const sess = activeSession(chat.id);

    seen.length = 0;
    let attempt = 0;
    handler = (_req, res, body) => {
      attempt += 1;
      if (attempt === 1) {
        sendAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 30, output_tokens: 10 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '思考第1跳', signature: 'sig_retry_keep' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_r1', name: 'memory_search', input: { query: 'test' } } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }
      if (attempt === 2) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'max_tokens: 100000 > 64000' } }));
        return;
      }
      const asst = body?.messages?.find((m) => m.role === 'assistant');
      const sigOk = asst?.content?.[0]?.type === 'thinking' && asst?.content?.[0]?.signature === 'sig_retry_keep';
      if (body?.max_tokens !== 64000 || !sigOk) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'retry lost signature or max_tokens' } }));
        return;
      }
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 60, output_tokens: 10 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '降档重试成功' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };

    const controller = new AbortController();
    const initCtx = {
      messages: [{ role: 'user', content: '查一下记忆' }],
      picked: [],
      stats: [],
      budget: { total: 200000, used: 100, ratio: 0.0005 },
    };
    const state = {
      ctx: initCtx,
      model: 'claude-sonnet-4-6',
      caps: adapter.capabilities,
      requestParams: { max_tokens: 100000, reasoning: 'medium' },
      folded: false,
      latchedFlag: false,
      runtimeFallback: undefined,
      visionPrepareFailed: 0,
      visionRejectDetail: undefined,
      text: '',
      spoken: [],
      spokenBreaks: [],
      toolsAfterSegment: [],
      pendingToolsBeforeFirst: [],
      reasoning: '',
      thoughtAll: '',
      toolEffects: [],
      usage: null,
      hopUsages: [],
      streamDebug: null,
      truncations: [],
      badArgCalls: [],
      reviewed: [],
      sentFiles: [],
      toolRound: 0,
      budgetExhausted: false,
      selfHealed: undefined,
      residueRecoverTrace: null,
    };

    await runToolLoop(
      {
        opts: { chat, agent, sessionId: sess.id, roundToken: 'rt_ant_1', triggerText: '查一下记忆', msgId: 'msg_ant_r1', brakeEpoch: 0 },
        chat,
        agent,
        sessionId: sess.id,
        roundToken: 'rt_ant_1',
        msgId: 'msg_ant_r1',
        adapter,
        providerRow: baseCfg(),
        choice: { tier: 'main', modelId: 'claude-sonnet-4-6', fallback: null },
        altKey: '',
        params: { max_tokens: 100000, reasoning: 'medium' },
        toolMode: 'native',
        toolsForNative: TOOLS,
        useNativeToolRole: true,
        baseToolRounds: 4,
        fileBudget: new TurnBudget({ readChars: 10000, totalChars: 20000 }),
        handoff: createHandoff(chat.id, sess.id, agent.id),
        searchBudget: { used: 0, max: 0 },
        hasImageTurn: false,
        visionCfg: { mode: 'off', inlinePerTurn: 0, windowTurns: 0, maxBytes: 0, maxTotalBytes: 0, timeoutMs: 5000, maxTokens: 300, model_id: '', provider_id: '' },
        visionDecision: { capable: false, effective: 'off', reason: 'off' },
        visionPlan: null,
        viewState: newViewImageState(0),
        inContextImages: new Set(),
        controller,
        buildCtx: () => initCtx,
        markTurn: () => undefined,
      },
      state,
    );

    ok(
      '10.1 第 2 跳遇 maxTokensLimit 降档到 64000 重试时，第 1 跳 thinking.signature 完好保留并 200 成功',
      attempt === 3 &&
        state.text === '降档重试成功' &&
        seen[2]?.body?.max_tokens === 64000 &&
        seen[2]?.body?.messages?.find((m) => m.role === 'assistant')?.content?.[0]?.signature === 'sig_retry_keep',
      JSON.stringify({ attempt, text: state.text, req3Max: seen[2]?.body?.max_tokens }),
    );
  }

  // ================================================================ 11. 中途 event: error & 0 输出 overloaded_error
  console.log('\n--- 11. SSE error 帧处理（中途中断 vs 0 输出） ---');
  {
    handler = (_req, res) => {
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '已吐出的半截正文' } } },
        { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded mid-stream' } } },
      ]);
    };
    let partialText = '';
    let gotDebug = null;
    let err11a = null;
    try {
      for await (const c of adapter.stream({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'mid err' }] }, baseCfg())) {
        if (c.delta) partialText += c.delta;
        if (c.debug) gotDebug = c.debug;
      }
    } catch (e) {
      err11a = e;
    }
    ok(
      '11.1 已有部分输出后遇 event: error → 先吐含 [error] 的 debug 再抛 ProviderError(STREAM)，外层保留半截正文',
      partialText === '已吐出的半截正文' &&
        gotDebug?.finishReason === 'error' &&
        gotDebug?.tail.includes('[error]') &&
        err11a?.code === 'STREAM',
      JSON.stringify({ partialText, gotDebug, errCode: err11a?.code }),
    );

    handler = (_req, res) => {
      sendAnthropicSse(res, [
        { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded at start' } } },
      ]);
    };
    let err11b = null;
    try {
      await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'start err' }] }, baseCfg());
    } catch (e) {
      err11b = e;
    }
    ok(
      '11.2 0 输出即遇 overloaded_error → 直接抛 ProviderError(SERVER)',
      err11b?.code === 'SERVER',
      JSON.stringify({ errCode: err11b?.code, msg: err11b?.message }),
    );
  }

  // ================================================================ 12. 跨 Adapter 隔离
  console.log('\n--- 12. 跨 Adapter 隔离（OpenAiCompatAdapter 忽略 providerBlocks） ---');
  {
    seen.length = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ model: 'gpt-4o', choices: [{ index: 0, delta: { content: 'isolated' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    };
    const openaiAdapter = new OpenAiCompatAdapter();
    await drainStream(
      openaiAdapter,
      {
        model: 'gpt-4o',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: 'ok',
            providerBlocks: [
              { provider: 'anthropic', block: { type: 'thinking', thinking: 'secret thought', signature: 'sig_never_leak' } },
            ],
          },
          { role: 'user', content: 'next' },
        ],
      },
      { id: 'fake-oai', kind: 'openai-compat', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-oai', extra: {} },
    );
    const rawReq = JSON.stringify(seen[0]?.body ?? {});
    ok(
      '12.1 OpenAiCompatAdapter 请求体绝不泄漏 providerBlocks / thinking / signature',
      !rawReq.includes('providerBlocks') && !rawReq.includes('sig_never_leak') && !rawReq.includes('secret thought'),
      rawReq,
    );
  }

  // ================================================================ 13. tokens_cache_write & cost.ts 精准数字记账
  console.log('\n--- 13. tokens_cache_write 与 cost.ts 精准数字记账（含分档阈值） ---');
  {
    handler = (_req, res) => {
      sendAnthropicSse(res, [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              model: 'claude-sonnet-4-6',
              usage: {
                input_tokens: 1000,
                cache_read_input_tokens: 5000,
                cache_creation_input_tokens: 2000,
                output_tokens: 10,
              },
            },
          },
        },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'priced' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };

    const res13 = await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'cost test' }] }, baseCfg());
    ok(
      '13.1 usage 汇总精确：tokens_in=8000, cached=5000, tokens_cache_write=2000, tokens_out=500',
      res13.usage?.tokens_in === 8000 &&
        res13.usage?.cached === 5000 &&
        res13.usage?.tokens_cache_write === 2000 &&
        res13.usage?.tokens_out === 500,
      JSON.stringify(res13.usage),
    );

    const db = getDb();
    insertProvider({
      id: 'fake-anthropic',
      label: 'Fake Anthropic',
      kind: 'anthropic',
      base_url: `http://127.0.0.1:${port}`,
    });
    upsertPrice({
      provider_id: 'fake-anthropic',
      model_id: 'claude-sonnet-4-6',
      price_in: 20,
      price_cached: 2,
      price_cache_write: 25,
      price_out: 100,
      tiers: [],
    });

    const rec1 = recordCost({
      kind: 'chat',
      providerId: 'fake-anthropic',
      modelId: 'claude-sonnet-4-6',
      tokensIn: res13.usage.tokens_in,
      tokensOut: res13.usage.tokens_out,
      tokensCached: res13.usage.cached,
      tokensCacheWrite: res13.usage.tokens_cache_write,
    });
    const row1 = db.prepare('SELECT tokens_in, tokens_out, tokens_cached, tokens_cache_write, cost FROM cost_ledger ORDER BY id DESC LIMIT 1').get();
    // 精准核验：(1000*20 + 5000*2 + 2000*25 + 500*100) / 1e6 = 0.13（旧未扣 cacheWrite 公式为 0.17）
    ok(
      '13.2 无分档记账精准等于 0.13 元（非旧公式 0.17）且 cost_ledger.tokens_cache_write === 2000',
      rec1.priced &&
        row1.tokens_cache_write === 2000 &&
        Math.abs(rec1.cost - 0.13) < 1e-9 &&
        Math.abs(row1.cost - 0.13) < 1e-9,
      JSON.stringify({ rec1, row1 }),
    );

    // 加一条 min_tokens_in: 7000 的 2 倍档，校验按总输入 8000 命中该档 → 0.26 元
    upsertPrice({
      provider_id: 'fake-anthropic',
      model_id: 'claude-sonnet-4-6',
      price_in: 20,
      price_cached: 2,
      price_cache_write: 25,
      price_out: 100,
      tiers: [{ minTokensIn: 7000, priceIn: 40, priceCached: 4, priceCacheWrite: 50, priceOut: 200 }],
    });
    const rec2 = recordCost({
      kind: 'chat',
      providerId: 'fake-anthropic',
      modelId: 'claude-sonnet-4-6',
      tokensIn: res13.usage.tokens_in,
      tokensOut: res13.usage.tokens_out,
      tokensCached: res13.usage.cached,
      tokensCacheWrite: res13.usage.tokens_cache_write,
    });
    ok(
      '13.3 配 min_tokens_in=7000 分档时，按总输入 8000 命中该档，费用精确 0.26 元',
      rec2.priced && Math.abs(rec2.cost - 0.26) < 1e-9,
      JSON.stringify(rec2),
    );
  }

  // ================================================================ 14. listModels / test / 401 BAD_KEY
  console.log('\n--- 14. listModels / test 与 401 BAD_KEY ---');
  {
    seen.length = 0;
    handler = (req, res) => {
      if (req.url === '/v1/models' && req.headers['x-api-key'] === 'sk-ant-test-secret') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-6' }] }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    };

    const models = await adapter.listModels(baseCfg());
    const testOk = await adapter.test(baseCfg());
    ok(
      '14.1 listModels 返回模型列表且 test() 连通成功',
      models.length === 2 && models[0] === 'claude-sonnet-4-6' && testOk.ok === true && testOk.models?.length === 2,
      JSON.stringify({ models, testOk }),
    );

    let err401 = null;
    try {
      await adapter.listModels({ ...baseCfg(), apiKey: 'sk-bad' });
    } catch (e) {
      err401 = e;
    }
    ok(
      '14.2 401 错误精准映射为 ProviderError(BAD_KEY)',
      err401?.code === 'BAD_KEY' && err401?.status === 401,
      JSON.stringify({ code: err401?.code, status: err401?.status }),
    );
  }

  // ================================================================ 15. vision.ts 原生 Anthropic 端到端识图与超时阴性对照
  console.log('\n--- 15. vision.ts 原生 Anthropic 识图与超时映射 ---');
  {
    seen.length = 0;
    const kek = Buffer.alloc(32, 7);
    keyring.setKek(kek);
    const provId = 'fake-anthropic-vision';
    const enc = encryptSecret(kek, 'sk-ant-vision-secret', `provider:${provId}:api_key`);
    insertProvider({
      id: provId,
      label: 'Fake Anthropic Vision',
      kind: 'anthropic',
      base_url: `http://127.0.0.1:${port}`,
      api_key_enc: enc.cipher,
      key_dek_enc: enc.wrappedDek,
    });
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const blobHash = writeBlob(png1x1, '.png');
    writeVisionConfig({
      mode: 'vlm',
      provider_id: provId,
      model_id: 'claude-sonnet-4-6',
      maxTokens: 256,
      timeoutMs: 5000,
    });

    handler = (_req, res) => {
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 320, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '一张红色像素测试图' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 18 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    };

    const vr = await callVision(blobHash, { force: true });
    const req0 = seen[0];
    const parts0 = req0?.body?.messages?.[0]?.content ?? [];
    const imgBlock = parts0.find((p) => p?.type === 'image');
    ok(
      '15.1 vision.ts 原生 Anthropic 实收 x-api-key + base64 image 块，返回识别文本与精确用量',
      vr.ok === true &&
        vr.text === '一张红色像素测试图' &&
        vr.tokensIn === 320 &&
        vr.tokensOut === 18 &&
        req0?.headers?.['x-api-key'] === 'sk-ant-vision-secret' &&
        imgBlock?.source?.type === 'base64' &&
        imgBlock?.source?.media_type === 'image/png' &&
        typeof imgBlock?.source?.data === 'string' &&
        imgBlock.source.data.length > 10,
      JSON.stringify({ vr, headers: req0?.headers?.['x-api-key'], imgBlock: imgBlock?.source?.media_type }),
    );

    // 阴性对照：超短 timeoutMs（下限 3000ms）下挂起端点必须返回 failure === 'timeout'
    writeVisionConfig({ timeoutMs: 3000 });
    handler = (req, _res) => {
      // 故意不回包，等待客户端超时中止
      req.on('close', () => {});
    };
    const vt = await callVision(blobHash, { force: true });
    const visionSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'apps/server/src/core/vision.ts'), 'utf8');
    ok(
      '15.2 vision.ts 超短 timeoutMs 命中 failure==="timeout" 且源码显式传 purpose: "vision"',
      vt.ok === false && vt.failure === 'timeout' && /purpose:\s*'vision'/.test(visionSrc),
      JSON.stringify({ vt }),
    );
  }

  // ================================================================ 16. 流尾 EOF 宽容与读流四分类（A-EOF1..A-EOF3）
  console.log('\n--- 16. 流尾 EOF 宽容与读流四分类（A-EOF1..A-EOF3） ---');
  {
    const sendAnthropicSseAndDestroy = (res, events, trailingRaw = '') => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload =
        events.map((ev) => `${ev.event ? `event: ${ev.event}\n` : ''}data: ${JSON.stringify(ev.data)}\n\n`).join('') + trailingRaw;
      res.write(payload, () => {
        setTimeout(() => res.socket?.destroy(), 30);
      });
    };

    // A-EOF1: content_block_stop 闭合 + hasTextOrReasoning + end_turn / stop_sequence 后断连 → 正常 done 收尾并保留 usage
    {
      const passReasons = ['end_turn', 'stop_sequence'];
      const outs = [];
      for (const sr of passReasons) {
        handler = (_req, res) => {
          sendAnthropicSseAndDestroy(res, [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 30, output_tokens: 1 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `正常完成-${sr}` } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: sr }, usage: { output_tokens: 9 } } },
          ]);
        };
        const r = await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
        outs.push({
          sr,
          text: r.text,
          finishReason: r.finishReason,
          tokensIn: r.usage?.tokens_in,
          tokensOut: r.usage?.tokens_out,
          hasTolerated: String(r.debug?.tail ?? '').includes('[eof-tolerated]'),
        });
      }
      ok(
        'A-EOF1 content_block_stop 闭合 + end_turn/stop_sequence 后断连正常 done 收尾、保留 usage 且含 [eof-tolerated]',
        outs.every((o) => o.text === `正常完成-${o.sr}` && o.finishReason === o.sr && o.tokensIn === 30 && o.tokensOut === 9 && o.hasTolerated),
        JSON.stringify(outs),
      );
    }

    // A-EOF2: 组合反例 max_tokens + message_stop，以及 refusal / tool_use / blocks.size > 0 / hasTextOrReasoning === false → 均严格抛 STREAM
    {
      const negCases = [
        {
          label: 'max_tokens_plus_message_stop',
          events: [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 1 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '被截断' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ],
        },
        {
          label: 'refusal',
          events: [
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '拒绝' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'refusal' } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ],
        },
        {
          label: 'tool_use',
          events: [
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'memory_search', input: {} } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ],
        },
        {
          label: 'unclosed_block',
          events: [
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '未闭合' } } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
          ],
        },
        {
          label: 'no_text_or_reasoning',
          events: [
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'opaque' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
          ],
        },
      ];
      const errs = [];
      for (const c of negCases) {
        handler = (_req, res) => sendAnthropicSseAndDestroy(res, c.events);
        let caught = null;
        try {
          await drainStream(adapter, { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
        } catch (e) {
          caught = e;
        }
        errs.push({ label: c.label, code: caught?.code, retryable: caught?.retryable, hasRetire: typeof caught?.retireProxyPool === 'function' });
      }
      ok(
        'A-EOF2 max_tokens+message_stop / refusal / tool_use / 未闭合块 / 无正文思考 断连均严格抛 STREAM',
        errs.every((e) => e.code === 'STREAM' && e.retryable === true && e.hasRetire === true),
        JSON.stringify(errs),
      );
    }

    // A-EOF3: req.signal 中止仍严格抛 ABORTED
    {
      let hangRes = null;
      handler = (_req, res) => {
        hangRes = res;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const events = [
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '准备中止' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
        ];
        res.write(events.map((ev) => `event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`).join(''));
      };
      const ac = new AbortController();
      let caught = null;
      try {
        for await (const chunk of adapter.stream(
          { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal },
          baseCfg(),
        )) {
          if (chunk.delta) setTimeout(() => ac.abort(), 30);
        }
      } catch (e) {
        caught = e;
      } finally {
        hangRes?.destroy();
      }
      ok(
        'A-EOF3 收到 end_turn 后 req.signal 中止仍严格抛 ABORTED(retryable:false)',
        caught?.code === 'ABORTED' && caught?.retryable === false,
        JSON.stringify({ code: caught?.code, retryable: caught?.retryable }),
      );
    }
  }
} finally {
  fake.closeAllConnections?.();
  await new Promise((r) => fake.close(r));
}

const passed = results.filter((r) => r.ok).length;
const total = results.length;
console.log(`\n验收汇总：${passed}/${total} 通过`);
if (passed < total) process.exit(1);
