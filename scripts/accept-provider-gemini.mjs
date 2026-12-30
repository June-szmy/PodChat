// 专项验收 · Google Gemini 原生 GenerateContent REST API Adapter（`accept-provider-gemini`）
//
// 覆盖 DESIGN-20261219-provider-adapters-draft.md §3.2 & §5 #2：
//   - 注册表与能力位（nativeToolRole / imageParts / promptCache='auto'）
//   - URL 规范化（剥离 models/ 前缀）、x-goog-api-key 请求头且 URL 无 key=
//   - 阴性 fail-closed：/openai 与 /openai/ 零出站抛 CONFIG（retryable=false）
//   - systemInstruction 分离、多模态 inlineData 转换、工具 schema 清洗 $schema/additionalProperties
//   - 连续同 role 合并（阴性 400 校验）
//   - 思考参数世代分派（Gemini 2.5 budget vs Gemini 3/4 level）与 off 防 400
//   - 流式分片合并、flush 产出 providerBlock、usageMetadata 精确数字与 finishReason=max_tokens
//   - 两跳工具回灌（前文保真 + 全量独占无重复 + functionResponse 与 view_image inlineData 合并）
//   - 跨 Adapter 隔离（OpenAiCompatAdapter 忽略 Gemini providerBlocks）
//   - listModels 翻页 + 过滤 generateContent + 去 models/ 前缀 + test + 403 FORBIDDEN
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-provider-gemini.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import http from 'node:http';

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const { adapterFor } = await import('../apps/server/src/providers/index.ts');
const {
  GeminiNativeAdapter,
  buildGeminiBody,
  geminiSupportsFilesApi,
  normalizeGeminiApiBase,
  stripGeminiModelPrefix,
  supportsMultimodalFunctionResponse,
} = await import('../apps/server/src/providers/gemini.ts');
const { classifyStreamReadError } = await import('../apps/server/src/providers/types.ts');
const { setOutboundTestHooks } = await import('../apps/server/src/core/outbound.ts');
const { OpenAiCompatAdapter } = await import('../apps/server/src/providers/openai.ts');
const { runStreamHop } = await import('../apps/server/src/core/turn/stream-hop.ts');
const { runToolLoop } = await import('../apps/server/src/core/turn/tool-loop.ts');
const { insertProvider, insertAgent, insertChat, activeSession, appendMessage } = await import('../apps/server/src/core/repo.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { callVision, readVisionConfig, writeVisionConfig } = await import('../apps/server/src/core/vision.ts');
const { TurnBudget } = await import('../apps/server/src/core/files.ts');
const { newViewImageState } = await import('../apps/server/src/core/viewimage.ts');
const { newViewVideoState } = await import('../apps/server/src/core/viewvideo.ts');
const { currentBrakeEpoch } = await import('../apps/server/src/core/brake-control.ts');
const { keyring, encryptSecret } = await import('../apps/server/src/crypto/envelope.ts');

function sendGeminiSse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
}

const seen = [];
let handler = (_req, res, _body) => {
  sendGeminiSse(res, [
    {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
    },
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

const baseCfg = (extra = {}, baseUrl = `http://127.0.0.1:${port}`) => ({
  id: 'fake-gemini',
  kind: 'gemini',
  baseUrl,
  apiKey: 'AIza-test-key',
  extra,
});

const TOOLS = [
  {
    name: 'view_image',
    description: 'inspect an image',
    parameters: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'image id' },
      },
      required: ['id'],
    },
  },
];

async function drainStream(adapter, req, cfg) {
  let text = '';
  let reasoning = '';
  let usage = null;
  let debug = null;
  let finishReason = null;
  const providerBlocks = [];
  for await (const c of adapter.stream(req, cfg)) {
    if (c.delta) text += c.delta;
    if (c.reasoning) reasoning += c.reasoning;
    if (c.usage) usage = c.usage;
    if (c.debug) debug = c.debug;
    if (c.finishReason) finishReason = c.finishReason;
    if (c.providerBlock) providerBlocks.push(c.providerBlock);
  }
  return { text, reasoning, usage, debug, finishReason, providerBlocks };
}

try {
  // ================================================================ 1. 注册表与能力位
  console.log('\n--- 1. 注册表与能力位 ---');
  const adapter = adapterFor('gemini');
  ok(
    '1.1 adapterFor("gemini") 返回 GeminiNativeAdapter 且能力位完整',
    adapter instanceof GeminiNativeAdapter &&
      adapter.kind === 'gemini' &&
      adapter.capabilities.nativeToolRole === true &&
      adapter.capabilities.imageParts === true &&
      adapter.capabilities.promptCache === 'auto',
    JSON.stringify(adapter.capabilities),
  );

  // ================================================================ 2. URL 规范化与鉴权头
  console.log('\n--- 2. URL 规范化与 x-goog-api-key 请求头 ---');
  {
    seen.length = 0;
    await drainStream(
      adapter,
      { model: 'models/gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
      baseCfg(),
    );
    const r = seen[0];
    ok(
      '2.1 models/gemini-4-neon 剥离前缀，路径精确为 /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
      r.url === '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
      r.url,
    );
    ok(
      '2.2 请求头带 x-goog-api-key 且 URL 绝不含 key=',
      r.headers['x-goog-api-key'] === 'AIza-test-key' && !r.url.includes('key='),
      JSON.stringify({ url: r.url, keyHeader: r.headers['x-goog-api-key'] }),
    );
  }

  // ================================================================ 3. 阴性 fail-closed
  console.log('\n--- 3. 阴性 fail-closed：/openai 路径零出站报错 ---');
  {
    seen.length = 0;
    let errSlash = null;
    try {
      await drainStream(
        adapter,
        { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
        baseCfg({}, 'https://generativelanguage.googleapis.com/v1beta/openai/'),
      );
    } catch (e) {
      errSlash = e;
    }
    let errNoSlash = null;
    try {
      await drainStream(
        adapter,
        { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
        baseCfg({}, `http://127.0.0.1:${port}/v1beta/openai`),
      );
    } catch (e) {
      errNoSlash = e;
    }
    let errModels = null;
    try {
      await adapter.listModels(baseCfg({}, `http://127.0.0.1:${port}/v1beta/openai/`));
    } catch (e) {
      errModels = e;
    }
    ok(
      '3.1 stream() 对 /openai/ 与 /openai 均零出站抛 ProviderError(CONFIG, retryable=false)',
      seen.length === 0 &&
        errSlash?.code === 'CONFIG' &&
        errSlash?.retryable === false &&
        errNoSlash?.code === 'CONFIG' &&
        errNoSlash?.retryable === false,
      JSON.stringify({ seen: seen.length, errSlash: errSlash?.code, errNoSlash: errNoSlash?.code }),
    );
    ok(
      '3.2 listModels() 对 /openai/ 零出站抛 ProviderError(CONFIG, retryable=false)',
      seen.length === 0 && errModels?.code === 'CONFIG' && errModels?.retryable === false,
      JSON.stringify({ seen: seen.length, errModels: errModels?.code, retryable: errModels?.retryable }),
    );
  }

  // ================================================================ 4. systemInstruction + inlineData + schema 清洗
  console.log('\n--- 4. systemInstruction、多模态 inlineData 与工具 schema 清洗 ---');
  {
    seen.length = 0;
    await drainStream(
      adapter,
      {
        model: 'gemini-4-neon',
        messages: [
          { role: 'system', content: '系统指令A' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '看这张图' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            ],
          },
        ],
        tools: TOOLS,
      },
      baseCfg(),
    );
    const body = seen[0].body;
    const declParams = body.tools?.[0]?.functionDeclarations?.[0]?.parameters;
    ok(
      '4.1 systemInstruction 分离且多模态转为 inlineData(mimeType=image/png, data)',
      body.systemInstruction?.parts?.[0]?.text === '系统指令A' &&
        body.contents?.[0]?.parts?.[1]?.inlineData?.mimeType === 'image/png' &&
        body.contents?.[0]?.parts?.[1]?.inlineData?.data === 'iVBORw0KGgo=',
      JSON.stringify({ sys: body.systemInstruction, parts: body.contents?.[0]?.parts }),
    );
    ok(
      '4.2 工具声明参数已清洗掉 $schema 与 additionalProperties',
      !!declParams && !('$schema' in declParams) && !('additionalProperties' in declParams) && declParams.properties?.id?.type === 'string',
      JSON.stringify(declParams),
    );
  }

  // ================================================================ 5. 连续同 role 合并 + 阴性对照
  console.log('\n--- 5. 连续同 role 合并（假端点严格拒收相邻同 role） ---');
  {
    seen.length = 0;
    handler = (_req, res, body) => {
      const contents = body?.contents ?? [];
      for (let i = 1; i < contents.length; i++) {
        if (contents[i].role === contents[i - 1].role) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 400, message: 'adjacent same role' } }));
          return;
        }
      }
      sendGeminiSse(res, [
        { candidates: [{ content: { role: 'model', parts: [{ text: 'merged 3 users' }] }, finishReason: 'STOP' }] },
      ]);
    };
    const res5 = await drainStream(
      adapter,
      {
        model: 'gemini-4-neon',
        messages: [
          { role: 'user', content: '一' },
          { role: 'user', content: '二' },
          { role: 'user', content: '三' },
        ],
      },
      baseCfg(),
    );
    const contents = seen[0].body.contents;
    ok(
      '5.1 3 条连续 user 合并为 1 条 role=user（3 parts）并 200 通过',
      res5.text === 'merged 3 users' &&
        contents.length === 1 &&
        contents[0].role === 'user' &&
        contents[0].parts.length === 3 &&
        contents[0].parts.map((p) => p.text).join('') === '一\n\n二\n\n三',
      JSON.stringify(contents),
    );
  }

  // ================================================================ 6. 思考参数世代分派与 off 防 400
  console.log('\n--- 6. 思考参数世代分派与 off 防 400 ---');
  {
    seen.length = 0;
    const cases = [
      { model: 'gemini-4-neon', reasoning: 'xhigh' },
      { model: 'gemini-2.5-pro', reasoning: 'medium' },
      { model: 'gemini-2.5-flash', reasoning: 'off' },
      { model: 'gemini-3.6-flash', reasoning: 'off' },
      { model: 'gemini-4-neon', reasoning: 'off' },
      { model: 'gemini-2.5-pro', reasoning: 'off' },
      { model: 'gemini-4-neon', reasoning: undefined },
      { model: 'gemini-2.5-pro', reasoning: '8192' },
    ];
    for (const c of cases) {
      await drainStream(
        adapter,
        {
          model: c.model,
          messages: [{ role: 'user', content: 'think' }],
          params: c.reasoning !== undefined ? { reasoning: c.reasoning } : {},
        },
        baseCfg(),
      );
    }
    const tcs = seen.map((s) => s.body.generationConfig?.thinkingConfig);
    ok(
      '6.1 gemini-4-neon + xhigh → thinkingLevel=XHIGH + includeThoughts=true',
      tcs[0]?.includeThoughts === true && tcs[0]?.thinkingLevel === 'XHIGH',
      JSON.stringify(tcs[0]),
    );
    ok(
      '6.2 gemini-2.5-pro + medium → thinkingBudget=4096 + includeThoughts=true',
      tcs[1]?.includeThoughts === true && tcs[1]?.thinkingBudget === 4096,
      JSON.stringify(tcs[1]),
    );
    ok(
      '6.3 gemini-2.5-flash + off → thinkingBudget=0；gemini-3.6-flash + off → thinkingLevel=MINIMAL',
      tcs[2]?.thinkingBudget === 0 && tcs[3]?.thinkingLevel === 'MINIMAL',
      JSON.stringify({ f25: tcs[2], f36: tcs[3] }),
    );
    ok(
      '6.4 gemini-4-neon/gemini-2.5-pro + off 及未设 reasoning 均省略 thinkingConfig（防 400）',
      tcs[4] === undefined && tcs[5] === undefined && tcs[6] === undefined,
      JSON.stringify({ g4off: tcs[4], p25off: tcs[5], unset: tcs[6] }),
    );
    ok(
      '6.5 纯整数 reasoning="8192" → thinkingBudget=8192 + includeThoughts=true',
      tcs[7]?.includeThoughts === true && tcs[7]?.thinkingBudget === 8192,
      JSON.stringify(tcs[7]),
    );
  }

  // ================================================================ 7 & 8. 流式分片合并、精确数字与两跳工具回灌
  console.log('\n--- 7 & 8. 流式分片合并、精确 usage 与两跳工具回灌（前文保真 + 全量独占） ---');
  {
    seen.length = 0;
    let callNo = 0;
    handler = (_req, res, body) => {
      callNo += 1;
      if (callNo === 1) {
        sendGeminiSse(res, [
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ text: '前半' }] } }],
          },
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ text: '后半' }] } }],
          },
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ thought: true, text: '思考1' }] } }],
          },
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ thought: true, text: '思考2' }] } }],
          },
          {
            modelVersion: 'gemini-4-neon',
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: { id: 'fc_g1', name: 'view_image', args: { id: 'img#0' } },
                      thoughtSignature: 'sig_g1',
                    },
                  ],
                },
                finishReason: 'MAX_TOKENS',
              },
            ],
            usageMetadata: {
              promptTokenCount: 120,
              candidatesTokenCount: 30,
              thoughtsTokenCount: 50,
              cachedContentTokenCount: 40,
            },
          },
        ]);
        return;
      }

      // 第 2 跳严格校验：model.parts 精确 3 块有序无重复，紧随单条 user 含 functionResponse + inlineData
      const contents = body?.contents ?? [];
      const modelTurn = contents[1];
      const userTurn2 = contents[2];
      const mp = modelTurn?.parts ?? [];
      const up = userTurn2?.parts ?? [];

      const modelValid =
        modelTurn?.role === 'model' &&
        mp.length === 3 &&
        mp[0]?.text === '前半后半' &&
        !mp[0]?.thought &&
        mp[1]?.thought === true &&
        mp[1]?.text === '思考1思考2' &&
        mp[2]?.functionCall?.name === 'view_image' &&
        mp[2]?.functionCall?.args?.id === 'img#0' &&
        mp[2]?.thoughtSignature === 'sig_g1';

      const user2Valid =
        contents.length === 3 &&
        userTurn2?.role === 'user' &&
        up.length === 1 &&
        up.every((p) => p.functionResponse !== undefined && !('text' in p) && !('inlineData' in p) && !('fileData' in p)) &&
        up[0]?.functionResponse?.name === 'view_image' &&
        up[0]?.functionResponse?.id === 'fc_g1' &&
        typeof up[0]?.functionResponse?.response === 'object' &&
        typeof up[0]?.functionResponse?.response?.result === 'string' &&
        up[0]?.functionResponse?.parts?.some((p) => p.inlineData?.mimeType === 'image/png' && p.inlineData?.data === 'QUJD');

      if (!modelValid || !user2Valid) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: `hop2 mismatch: ${JSON.stringify(contents)}` } }));
        return;
      }

      sendGeminiSse(res, [
        {
          modelVersion: 'gemini-4-neon',
          candidates: [{ content: { role: 'model', parts: [{ text: '两跳验证通过！' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 12 },
        },
      ]);
    };

    const acc = { text: '', reasoning: '', rawToolAcc: new Map(), providerBlocks: [], roundUsage: null, lastFinishReason: null, streamDebug: null };
    const hop1 = await runStreamHop({
      adapter,
      providerRow: baseCfg(),
      chatId: 'c_gem_1',
      msgId: 'm_gem_1',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: '看图分析' }],
      tools: TOOLS,
      params: { reasoning: 'high' },
      signal: new AbortController().signal,
      toolMode: 'native',
      acc,
    });

    ok(
      '7.1 精确 usage：tokens_in=120, tokens_out=80(30+50), cached=40, finishReason=max_tokens',
      acc.roundUsage?.tokens_in === 120 &&
        acc.roundUsage?.tokens_out === 80 &&
        acc.roundUsage?.cached === 40 &&
        acc.lastFinishReason === 'max_tokens',
      JSON.stringify({ usage: acc.roundUsage, finish: acc.lastFinishReason }),
    );
    ok(
      '7.2 实时输出与分片合并准确：delta="前半后半"、reasoning="思考1思考2"、providerBlocks 精确 3 块且签名未篡改',
      acc.text === '前半后半' &&
        acc.reasoning === '思考1思考2' &&
        hop1.providerBlocks.length === 3 &&
        hop1.providerBlocks[0].part.text === '前半后半' &&
        hop1.providerBlocks[1].part.thought === true &&
        hop1.providerBlocks[1].part.text === '思考1思考2' &&
        hop1.providerBlocks[2].part.thoughtSignature === 'sig_g1',
      JSON.stringify({ text: acc.text, reasoning: acc.reasoning, blocks: hop1.providerBlocks }),
    );

    const hop2Messages = [
      { role: 'user', content: '看图分析' },
      {
        role: 'assistant',
        content: acc.text,
        toolCalls: hop1.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args, ...(c.extraContent ? { extraContent: c.extraContent } : {}) })),
        providerBlocks: hop1.providerBlocks,
      },
      {
        role: 'tool',
        toolCallId: 'fc_g1',
        content: '{"mode":"attached"}',
        mediaParts: [
          { type: 'text', text: '（原图在下面）\n[原图 #001 sample.png]' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ];
    const hop2 = await drainStream(adapter, { model: 'gemini-4-neon', messages: hop2Messages, tools: TOOLS }, baseCfg());
    ok(
      '8.1 第 2 跳全量独占保序回传 3 块（无丢失前文、无重复混拼）+ functionResponse.parts 挂载 view_image，200 成功',
      hop2.text === '两跳验证通过！' && seen[1]?.body?.contents?.[1]?.parts?.length === 3,
      JSON.stringify({ text: hop2.text, hop2Contents: seen[1]?.body?.contents }),
    );
  }

  // ================================================================ 9. 跨 Adapter 隔离
  console.log('\n--- 9. 跨 Adapter 隔离（OpenAiCompatAdapter 忽略 Gemini providerBlocks） ---');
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
            providerBlocks: [{ provider: 'gemini', part: { thought: true, text: 'gem secret', thoughtSignature: 'sig_gem_secret' } }],
          },
          { role: 'user', content: 'next' },
        ],
      },
      { id: 'fake-oai', kind: 'openai-compat', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-oai', extra: {} },
    );
    const rawReq = JSON.stringify(seen[0]?.body ?? {});
    ok(
      '9.1 OpenAiCompatAdapter 请求体零泄漏 Gemini providerBlocks / thoughtSignature',
      !rawReq.includes('providerBlocks') && !rawReq.includes('sig_gem_secret') && !rawReq.includes('gem secret'),
      rawReq,
    );
  }

  // ================================================================ 10. listModels 翻页过滤 + test + 403 FORBIDDEN
  console.log('\n--- 10. listModels 翻页过滤、test 连通与 403 FORBIDDEN ---');
  {
    seen.length = 0;
    handler = (req, res) => {
      if (req.headers['x-goog-api-key'] !== 'AIza-test-key') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, message: 'API key forbidden' } }));
        return;
      }
      if (req.url === '/v1beta/models?pageSize=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent', 'countTokens'] },
              { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            ],
            nextPageToken: 'page2_tok',
          }),
        );
        return;
      }
      if (req.url === '/v1beta/models?pageSize=100&pageToken=page2_tok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    };

    const models = await adapter.listModels(baseCfg());
    const testRes = await adapter.test(baseCfg());
    ok(
      '10.1 listModels 自动翻页、过滤仅保留 generateContent、剥离 models/ 前缀，且 test() 连通成功',
      models.length === 2 &&
        models[0] === 'gemini-4-neon' &&
        models[1] === 'gemini-2.5-flash' &&
        !models.includes('text-embedding-004') &&
        testRes.ok === true &&
        testRes.models?.length === 2,
      JSON.stringify({ models, testRes }),
    );

    let err403 = null;
    try {
      await adapter.listModels({ ...baseCfg(), apiKey: 'bad-key' });
    } catch (e) {
      err403 = e;
    }
    ok(
      '10.2 403 精准映射为 ProviderError(FORBIDDEN)',
      err403?.code === 'FORBIDDEN' && err403?.status === 403,
      JSON.stringify({ code: err403?.code, status: err403?.status }),
    );
  }

  // ================================================================ 11. vision.ts 原生 Gemini 端到端识图与超时阴性对照
  console.log('\n--- 11. vision.ts 原生 Gemini 识图（无 thinkingConfig）与超时映射 ---');
  {
    seen.length = 0;
    const kek = Buffer.alloc(32, 9);
    keyring.setKek(kek);
    const provId = 'fake-gemini-vision';
    const enc = encryptSecret(kek, 'AIza-vision-secret', `provider:${provId}:api_key`);
    insertProvider({
      id: provId,
      label: 'Fake Gemini Vision',
      kind: 'gemini',
      base_url: `http://127.0.0.1:${port}/v1beta`,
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
      model_id: 'gemini-4-neon',
      maxTokens: 256,
      timeoutMs: 5000,
    });

    handler = (_req, res) => {
      sendGeminiSse(res, [
        {
          modelVersion: 'gemini-4-neon',
          candidates: [{ content: { role: 'model', parts: [{ text: '一张蓝色像素图' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 258, candidatesTokenCount: 15 },
        },
      ]);
    };

    const vr = await callVision(blobHash, { force: true });
    const req0 = seen[0];
    const parts0 = req0?.body?.contents?.[0]?.parts ?? [];
    const inlinePart = parts0.find((p) => p?.inlineData);
    ok(
      '11.1 vision.ts 原生 Gemini 实收 x-goog-api-key + inlineData 且不带 thinkingConfig，返回识别文本与用量',
      vr.ok === true &&
        vr.text === '一张蓝色像素图' &&
        vr.tokensIn === 258 &&
        vr.tokensOut === 15 &&
        req0?.headers?.['x-goog-api-key'] === 'AIza-vision-secret' &&
        inlinePart?.inlineData?.mimeType === 'image/png' &&
        typeof inlinePart?.inlineData?.data === 'string' &&
        inlinePart.inlineData.data.length > 10 &&
        req0?.body?.generationConfig?.thinkingConfig === undefined,
      JSON.stringify({ vr, key: req0?.headers?.['x-goog-api-key'], tc: req0?.body?.generationConfig?.thinkingConfig }),
    );

    writeVisionConfig({ timeoutMs: 3000 });
    handler = (req, _res) => {
      req.on('close', () => {});
    };
    const vt = await callVision(blobHash, { force: true });
    ok(
      '11.2 vision.ts 超短 timeoutMs 命中 failure==="timeout"',
      vt.ok === false && vt.failure === 'timeout',
      JSON.stringify({ vt }),
    );
  }

  // ================================================================ 12. Google Cloud Gemini 平台（Vertex AI API Key）兼容
  console.log('\n--- 12. Google Cloud Gemini 平台（Vertex AI / publishers/google）兼容与无 id 工具回灌 ---');
  {
    const normExpress = normalizeGeminiApiBase('https://aiplatform.googleapis.com/v1/publishers/google/');
    const normBeta1 = normalizeGeminiApiBase('https://aiplatform.googleapis.com/v1beta1/publishers/google');
    const normBare = normalizeGeminiApiBase('https://aiplatform.googleapis.com');
    const normLoc = normalizeGeminiApiBase('https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global');
    const normProjFull = normalizeGeminiApiBase('https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/publishers/google');
    let errOpenApi = null;
    try {
      normalizeGeminiApiBase('https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/endpoints/openapi');
    } catch (e) {
      errOpenApi = e;
    }
    ok(
      '12.1 normalizeGeminiApiBase 正确保留/补全 Google Cloud publishers/google 路径，且 fail-closed 拦截 /endpoints/openapi',
      normExpress === 'https://aiplatform.googleapis.com/v1/publishers/google' &&
        normBeta1 === 'https://aiplatform.googleapis.com/v1beta1/publishers/google' &&
        normBare === 'https://aiplatform.googleapis.com/v1/publishers/google' &&
        normLoc === 'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/publishers/google' &&
        normProjFull === 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj/locations/us-central1/publishers/google' &&
        errOpenApi?.code === 'CONFIG' &&
        errOpenApi?.retryable === false &&
        stripGeminiModelPrefix('publishers/google/models/gemini-4-hydrogen') === 'gemini-4-hydrogen',
      JSON.stringify({ normExpress, normBeta1, normBare, normLoc, normProjFull, errOpenApi: errOpenApi?.code }),
    );

    seen.length = 0;
    const vertexBase = `http://127.0.0.1:${port}/v1/projects/demo-proj/locations/global/publishers/google`;
    const vertexCfg = baseCfg({}, vertexBase);
    let vertexCallNo = 0;
    handler = (_req, res, body) => {
      vertexCallNo += 1;
      if (vertexCallNo === 1) {
        sendGeminiSse(res, [
          {
            modelVersion: 'gemini-4-hydrogen',
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: { name: 'view_image', args: { id: 'img#v1' } },
                      thoughtSignature: 'sig_vertex_1',
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
          },
        ]);
        return;
      }
      // 模拟 Vertex AI v1 严格校验：functionCall 与 functionResponse 均不允许出现合成 id 字段
      const contents = body?.contents ?? [];
      const hasSyntheticId = contents.some((c) =>
        (c.parts ?? []).some(
          (p) => (p.functionCall && 'id' in p.functionCall) || (p.functionResponse && 'id' in p.functionResponse),
        ),
      );
      if (hasSyntheticId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'Unknown name "id" at function_response' } }));
        return;
      }
      sendGeminiSse(res, [
        {
          modelVersion: 'gemini-4-hydrogen',
          candidates: [{ content: { role: 'model', parts: [{ text: 'Vertex 无 id 两跳通过' }] }, finishReason: 'STOP' }],
        },
      ]);
    };

    const vacc = { text: '', reasoning: '', rawToolAcc: new Map(), providerBlocks: [], roundUsage: null, lastFinishReason: null, streamDebug: null };
    const vHop1 = await runStreamHop({
      adapter,
      providerRow: vertexCfg,
      chatId: 'c_vertex_1',
      msgId: 'm_vertex_1',
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: '查图' }],
      tools: TOOLS,
      params: {},
      signal: new AbortController().signal,
      toolMode: 'native',
      acc: vacc,
    });
    const vHop2 = await drainStream(
      adapter,
      {
        model: 'gemini-4-hydrogen',
        messages: [
          { role: 'user', content: '查图' },
          {
            role: 'assistant',
            content: '',
            toolCalls: vHop1.toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args, ...(c.extraContent ? { extraContent: c.extraContent } : {}) })),
            providerBlocks: vHop1.providerBlocks,
          },
          { role: 'tool', toolCallId: vHop1.toolCalls[0].id, content: '{"ok":true}' },
        ],
        tools: TOOLS,
      },
      vertexCfg,
    );
    const vHop2RespPart = seen[1]?.body?.contents?.[2]?.parts?.[0]?.functionResponse;
    ok(
      '12.2 publishers/google 实发正确 URL 且无 id functionCall 两跳回灌不附带合成 id，200 通过',
      seen[0]?.url === '/v1/projects/demo-proj/locations/global/publishers/google/models/gemini-4-hydrogen:streamGenerateContent?alt=sse' &&
        seen[0]?.headers?.['x-goog-api-key'] === 'AIza-test-key' &&
        vHop2.text === 'Vertex 无 id 两跳通过' &&
        vHop2RespPart?.name === 'view_image' &&
        !('id' in (vHop2RespPart ?? {})),
      JSON.stringify({ url: seen[0]?.url, text: vHop2.text, respPart: vHop2RespPart }),
    );

    handler = (req, res) => {
      if (req.url === '/v1beta1/publishers/google/models?pageSize=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            publisherModels: [{ name: 'publishers/google/models/gemini-4-hydrogen' }],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 404, message: 'not found' } }));
    };
    const vModels = await adapter.listModels(vertexCfg);
    const vTest404 = await adapter.test(baseCfg({}, `http://127.0.0.1:${port}/v1/publishers/google`));
    ok(
      '12.3 listModels 兼容 publisherModels 前缀剥离；Vertex 端点 404 时 test() 不假绿并提示手填模型 ID',
      vModels.length === 1 &&
        vModels[0] === 'gemini-4-hydrogen' &&
        vTest404.ok === false &&
        vTest404.detail.includes('手填模型 ID'),
      JSON.stringify({ vModels, vTest404 }),
    );
  }

  // ================================================================ 13. 批 1：多模态 functionResponse.parts 与 400 修复（G-M1..G-M6）
  console.log('\n--- 13. 多模态 functionResponse.parts、旧模型降级、D1 自愈与端到端 400 防护（G-M1..G-M6） ---');
  {
    const isPureFunctionResponseTurn = (turn) =>
      turn?.role === 'user' &&
      Array.isArray(turn.parts) &&
      turn.parts.length > 0 &&
      turn.parts.every((p) => p.functionResponse !== undefined && !('text' in p) && !('inlineData' in p) && !('fileData' in p));

    // G-M1: buildGeminiBody 对 Gemini 3/4 模型处理带 mediaParts 的 role:'tool'（覆盖 image_url / 多帧关键帧 / video_inline / video_file_uri）
    const bodyGM1 = buildGeminiBody({
      model: 'gemini-4-neon',
      messages: [
        { role: 'user', content: '检查所有媒体' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'fc_img', name: 'view_image', args: { message_id: 'm1' } },
            { id: 'fc_kf', name: 'view_video', args: { message_id: 'm2' } },
            { id: 'fc_vin', name: 'view_video', args: { message_id: 'm3' } },
            { id: 'fc_vuri', name: 'view_video', args: { message_id: 'm4' } },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'fc_img',
          content: '{"ok":true,"mode":"attached","name":"err.png"}',
          mediaParts: [
            { type: 'text', text: '（你要重看的原图在下面）\n[原图 #IMG1 err.png]' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'fc_kf',
          content: '{"ok":true,"mode":"keyframes","usedFrames":2}',
          mediaParts: [
            { type: 'text', text: '（以下为视频「demo.mp4」均匀抽取的关键帧）' },
            { type: 'text', text: '帧 1（1.5s）' },
            { type: 'image_url', image_url: { url: 'data:image/webp;base64,UklGRg==' } },
            { type: 'text', text: '帧 2（4.5s）' },
            { type: 'image_url', image_url: { url: 'data:image/webp;base64,UklGRh==' } },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'fc_vin',
          content: '{"ok":true,"mode":"native_inline","name":"clip.mp4"}',
          mediaParts: [
            { type: 'text', text: '（以下是用户上传的视频「clip.mp4」）' },
            { type: 'video_inline', mime: 'video/mp4', data: 'AAAAIGZ0eXA=' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'fc_vuri',
          content: '{"ok":true,"mode":"native_file_uri","name":"long.mp4"}',
          mediaParts: [
            { type: 'text', text: '（以下是用户上传的视频「long.mp4」）' },
            { type: 'video_file_uri', mime: 'video/mp4', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' },
          ],
        },
      ],
    });
    const gm1Turn = bodyGM1.contents?.[2];
    const gm1Frs = (gm1Turn?.parts ?? []).map((p) => p.functionResponse);
    const gm1ImgFr = gm1Frs[0];
    const gm1KfFr = gm1Frs[1];
    const gm1VinFr = gm1Frs[2];
    const gm1VuriFr = gm1Frs[3];
    const kfNames = (gm1KfFr?.parts ?? []).map((p) => p.inlineData?.displayName).filter(Boolean);
    ok(
      'G-M1 buildGeminiBody(Gemini 4) 将 image_url/关键帧/video_inline/video_file_uri 全部装入 functionResponse.parts 且顶层零非 functionResponse',
      isPureFunctionResponseTurn(gm1Turn) &&
        gm1Frs.length === 4 &&
        gm1ImgFr?.parts?.length === 1 &&
        gm1ImgFr.parts[0]?.inlineData?.mimeType === 'image/png' &&
        Boolean(gm1ImgFr.parts[0]?.inlineData?.displayName) &&
        typeof gm1ImgFr?.response?.mediaNote === 'string' &&
        gm1ImgFr.response.mediaNote.includes('err.png') &&
        gm1KfFr?.parts?.length === 2 &&
        kfNames.length === 2 &&
        new Set(kfNames).size === 2 &&
        gm1VinFr?.parts?.[0]?.inlineData?.mimeType === 'video/mp4' &&
        Boolean(gm1VinFr?.parts?.[0]?.inlineData?.displayName) &&
        gm1VuriFr?.parts?.[0]?.fileData?.fileUri === 'https://generativelanguage.googleapis.com/v1beta/files/abc123' &&
        Boolean(gm1VuriFr?.parts?.[0]?.fileData?.displayName),
      JSON.stringify(gm1Turn),
    );

    // G-M2: 旧模型（gemini-2.5-flash / gemini-1.5-pro）不输出 functionResponse.parts、不混拼顶层，且改写回执防编图
    const bodyGM2a = buildGeminiBody({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'user', content: '看图' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'fc_old_1', name: 'view_image', args: { message_id: 'm1' } }] },
        {
          role: 'tool',
          toolCallId: 'fc_old_1',
          content: '{"ok":true,"mode":"attached"}',
          mediaParts: [
            { type: 'text', text: '[原图 err.png]' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ],
    });
    const bodyGM2b = buildGeminiBody({
      model: 'gemini-1.5-pro',
      messages: [
        { role: 'user', content: '看视频' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'fc_old_2', name: 'view_video', args: { message_id: 'm2' } }] },
        {
          role: 'tool',
          toolCallId: 'fc_old_2',
          content: '{"ok":true,"mode":"native_inline"}',
          mediaParts: [
            { type: 'text', text: '（视频 clip.mp4）' },
            { type: 'video_inline', mime: 'video/mp4', data: 'AAAA' },
          ],
        },
      ],
    });
    const gm2TurnA = bodyGM2a.contents?.[2];
    const gm2FrA = gm2TurnA?.parts?.[0]?.functionResponse;
    const gm2TurnB = bodyGM2b.contents?.[2];
    const gm2FrB = gm2TurnB?.parts?.[0]?.functionResponse;
    ok(
      'G-M2 旧模型（gemini-2.5-flash / gemini-1.5-pro）剥离 functionResponse.parts、不混拼顶层并改写降级回执防编图',
      supportsMultimodalFunctionResponse('gemini-1.5-pro') === false &&
        supportsMultimodalFunctionResponse('gemini-2.0-flash') === false &&
        supportsMultimodalFunctionResponse('gemini-2.5-flash') === false &&
        supportsMultimodalFunctionResponse('gemini-3-pro') === true &&
        supportsMultimodalFunctionResponse('gemini-4-neon') === true &&
        isPureFunctionResponseTurn(gm2TurnA) &&
        gm2FrA?.parts === undefined &&
        String(gm2FrA?.response?.result ?? '').includes('未附带媒体') &&
        String(gm2FrA?.response?.mediaFallbackNote ?? '').includes('err.png') &&
        isPureFunctionResponseTurn(gm2TurnB) &&
        gm2FrB?.parts === undefined &&
        String(gm2FrB?.response?.result ?? '').includes('请勿臆测'),
      JSON.stringify({ gm2TurnA, gm2TurnB }),
    );

    // G-M3: role:'tool' 紧跟 role:'user' 纯文本（模拟 emptyNudges / budgetNoticeSent）合并加固
    const bodyGM3 = buildGeminiBody({
      model: 'gemini-4-neon',
      messages: [
        { role: 'user', content: '查一下' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'fc_nudge', name: 'view_image', args: { message_id: 'm1' } }] },
        { role: 'tool', toolCallId: 'fc_nudge', content: '{"ok":true,"original":"keep"}' },
        { role: 'user', content: '【系统提示】你上一轮调用了工具，但正文是空的，请直接回答用户。' },
      ],
    });
    const gm3Turn = bodyGM3.contents?.[2];
    const gm3Fr = gm3Turn?.parts?.[0]?.functionResponse;
    ok(
      'G-M3 role:tool 紧跟 role:user 纯文本（emptyNudges）绝不混拼顶层 text，安全写入 functionResponse.response.system_notice 且不篡改 result',
      bodyGM3.contents?.length === 3 &&
        isPureFunctionResponseTurn(gm3Turn) &&
        gm3Turn.parts.length === 1 &&
        gm3Fr?.response?.result === '{"ok":true,"original":"keep"}' &&
        String(gm3Fr?.response?.system_notice ?? '').includes('正文是空的'),
      JSON.stringify(gm3Turn),
    );

    // G-M6: geminiSupportsFilesApi 矩阵断言
    ok(
      'G-M6 geminiSupportsFilesApi 精准区分 AI Studio 与 Vertex AI / publishers 端点',
      geminiSupportsFilesApi('') === true &&
        geminiSupportsFilesApi('https://generativelanguage.googleapis.com/v1beta') === true &&
        geminiSupportsFilesApi('https://aiplatform.googleapis.com') === false &&
        geminiSupportsFilesApi('https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google') === false &&
        geminiSupportsFilesApi('https://proxy.example.com/v1/projects/p/locations/us-central1/publishers/google') === false,
      JSON.stringify({
        empty: geminiSupportsFilesApi(''),
        aistudio: geminiSupportsFilesApi('https://generativelanguage.googleapis.com/v1beta'),
        vertexHost: geminiSupportsFilesApi('https://aiplatform.googleapis.com'),
        vertexProj: geminiSupportsFilesApi('https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google'),
      }),
    );

    // 为 G-M4 / G-M2b / G-M5 准备真实 DB 会话、图片消息与带关键帧的视频消息
    const gmAgent = insertAgent({
      handle: `gm_agent_${Date.now()}`,
      name: 'GM Agent',
      persona: 'test',
      provider_id: 'fake-gemini-vision',
      model_id: 'gemini-4-neon',
    });
    const gmChat = insertChat({ title: 'GM Media Tool Test', kind: 'dm', members: [gmAgent.id] });
    const gmSession = activeSession(gmChat.id);
    const pngBuf = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const gmImgBlob = writeBlob(pngBuf, '.png');
    const gmKf1Blob = writeBlob(pngBuf, '.webp');
    const gmKf2Blob = writeBlob(pngBuf, '.webp');
    const gmVidBlob = writeBlob(Buffer.from('00000018667479706d703432', 'hex'), '.mp4');

    const gmImgMsg = appendMessage({
      chatId: gmChat.id,
      sessionId: gmSession.id,
      senderKind: 'user',
      senderId: 'u1',
      kind: 'chat',
      status: 'done',
      roundToken: 'rt_img',
      body: {
        text: '请看这张图',
        attachments: [{ blob: gmImgBlob, name: 'screen.png', mime: 'image/png', size: pngBuf.length }],
      },
    });
    const gmVidMsg = appendMessage({
      chatId: gmChat.id,
      sessionId: gmSession.id,
      senderKind: 'user',
      senderId: 'u1',
      kind: 'chat',
      status: 'done',
      roundToken: 'rt_vid',
      body: {
        text: '请看这段视频',
        attachments: [
          {
            blob: gmVidBlob,
            name: 'demo.mp4',
            mime: 'video/mp4',
            size: 12,
            video: true,
            durationSec: 6.0,
            keyframes: [
              { blob: gmKf1Blob, tsSec: 1.5, mime: 'image/webp', size: pngBuf.length },
              { blob: gmKf2Blob, tsSec: 4.5, mime: 'image/webp', size: pngBuf.length },
            ],
          },
        ],
      },
    });

    const makeLoopState = (messages, model, caps) => ({
      ctx: { picked: [], messages, stats: { segments: [], budget: { total: 32000, used: 100, ratio: 0.01 } } },
      model,
      caps,
      requestParams: {},
      folded: false,
      latchedFlag: false,
      runtimeFallback: undefined,
      visionPrepareFailed: 0,
      visionRejectDetail: undefined,
      text: '',
      pendingToolsBeforeFirst: [],
      reasoning: '',
      thoughtAll: '',
      usage: null,
      streamDebug: null,
      toolRound: 0,
      budgetExhausted: false,
      selfHealed: undefined,
      spoken: [],
      spokenBreaks: [],
      toolsAfterSegment: [],
      toolEffects: [],
      hopUsages: [],
      truncations: [],
      badArgCalls: [],
      reviewed: [],
      sentFiles: [],
      generatedImages: [],
      chatLeases: [],
    });

    const makeLoopDeps = ({ loopAdapter, providerRow, msgId, model, videoDecision }) => ({
      opts: {
        chat: gmChat,
        agent: gmAgent,
        sessionId: gmSession.id,
        roundToken: `rt_${msgId}`,
        triggerText: '检查媒体',
        msgId,
        brakeEpoch: currentBrakeEpoch(),
      },
      chat: gmChat,
      agent: gmAgent,
      sessionId: gmSession.id,
      roundToken: `rt_${msgId}`,
      msgId,
      adapter: loopAdapter,
      providerRow,
      choice: { tier: 'main', providerId: providerRow.id, modelId: model },
      altKey: '',
      params: {},
      toolMode: 'native',
      toolsForNative: [
        { name: 'view_image', description: 'view image', parameters: { type: 'object', properties: { message_id: { type: 'string' } } } },
        { name: 'view_video', description: 'view video', parameters: { type: 'object', properties: { message_id: { type: 'string' }, action: { type: 'string' } } } },
      ],
      useNativeToolRole: true,
      baseToolRounds: 4,
      fileBudget: new TurnBudget(),
      handoff: { push: () => {} },
      searchBudget: { used: 0, max: 3 },
      hasImageTurn: false,
      visionCfg: readVisionConfig(),
      visionDecision: { effective: 'self', fallback: null, capable: true },
      visionPlan: null,
      viewState: newViewImageState(0),
      inContextImages: new Set(),
      videoDecision,
      viewVideoState: newViewVideoState({ sharedImageState: newViewImageState(0) }),
      inContextVideos: new Set(),
      controller: new AbortController(),
      buildCtx: () => ({ picked: [], messages: [], stats: { segments: [], budget: { total: 32000, used: 0, ratio: 0 } } }),
      markTurn: () => {},
    });

    // G-M4: 端到端严格假 Gemini 端点（顶层混拼直接 400），跑通 view_image + view_video 两跳闭环
    {
      const strictRejectIfMixed = (res, body) => {
        const contents = body?.contents ?? [];
        for (const c of contents) {
          const parts = c?.parts ?? [];
          const hasFr = parts.some((p) => p.functionResponse !== undefined);
          const hasNonFr = parts.some(
            (p) => p.functionResponse === undefined || 'text' in p || 'inlineData' in p || 'fileData' in p,
          );
          if (hasFr && hasNonFr) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Requests ending with a model turn are not supported.' } }));
            return true;
          }
        }
        return false;
      };

      // G-M4a: view_image 两跳
      seen.length = 0;
      let stepImg = 0;
      handler = (_req, res, body) => {
        if (strictRejectIfMixed(res, body)) return;
        stepImg += 1;
        if (stepImg === 1) {
          sendGeminiSse(res, [
            {
              modelVersion: 'gemini-4-neon',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc_e2e_img', name: 'view_image', args: { message_id: gmImgMsg.id } }, thoughtSignature: 'sig_e2e_img' }],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ]);
          return;
        }
        sendGeminiSse(res, [
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ text: '图片内容已确认' }] }, finishReason: 'STOP' }],
          },
        ]);
      };
      const stImg = makeLoopState([{ role: 'user', content: '看那张历史图' }], 'gemini-4-neon', adapter.capabilities);
      await runToolLoop(
        makeLoopDeps({ loopAdapter: adapter, providerRow: baseCfg(), msgId: 'm_gm4_img', model: 'gemini-4-neon' }),
        stImg,
      );
      const imgHop2Turn = seen[1]?.body?.contents?.[2];

      // G-M4b: view_video 两跳（关键帧）
      seen.length = 0;
      let stepVid = 0;
      handler = (_req, res, body) => {
        if (strictRejectIfMixed(res, body)) return;
        stepVid += 1;
        if (stepVid === 1) {
          sendGeminiSse(res, [
            {
              modelVersion: 'gemini-4-neon',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc_e2e_vid', name: 'view_video', args: { action: 'inspect', message_id: gmVidMsg.id } }, thoughtSignature: 'sig_e2e_vid' }],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ]);
          return;
        }
        sendGeminiSse(res, [
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ text: '视频关键帧已确认' }] }, finishReason: 'STOP' }],
          },
        ]);
      };
      const stVid = makeLoopState([{ role: 'user', content: '看那段历史视频' }], 'gemini-4-neon', adapter.capabilities);
      await runToolLoop(
        makeLoopDeps({
          loopAdapter: adapter,
          providerRow: baseCfg(),
          msgId: 'm_gm4_vid',
          model: 'gemini-4-neon',
          videoDecision: { effective: 'self', delivery: 'keyframes', fallback: null, capable: true, nativeCapable: false, keyframeCapable: true },
        }),
        stVid,
      );
      const vidHop2Turn = seen[1]?.body?.contents?.[2];

      ok(
        'G-M4 严格假 Gemini 端点（顶层混拼即 400）端到端跑通 view_image 与 view_video 两跳闭环',
        stImg.text === '图片内容已确认' &&
          isPureFunctionResponseTurn(imgHop2Turn) &&
          /^image\/(png|webp)$/.test(String(imgHop2Turn.parts[0]?.functionResponse?.parts?.[0]?.inlineData?.mimeType ?? '')) &&
          stVid.text === '视频关键帧已确认' &&
          isPureFunctionResponseTurn(vidHop2Turn) &&
          vidHop2Turn.parts[0]?.functionResponse?.parts?.length === 2,
        JSON.stringify({ imgText: stImg.text, vidText: stVid.text, imgHop2Turn, vidHop2Turn }),
      );
    }

    // G-M2b: 中转改名模型首跳返回 Unknown name "parts" 400 → 单次降级重试（不重跑工具、剥离 parts 并改写回执）
    {
      seen.length = 0;
      let d1ReqNo = 0;
      handler = (_req, res, body) => {
        d1ReqNo += 1;
        if (d1ReqNo === 1) {
          sendGeminiSse(res, [
            {
              modelVersion: 'proxy-gemini-custom',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { id: 'fc_d1_1', name: 'view_image', args: { message_id: gmImgMsg.id } } }],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ]);
          return;
        }
        const fr = body?.contents?.[2]?.parts?.[0]?.functionResponse;
        if (d1ReqNo === 2 && Array.isArray(fr?.parts) && fr.parts.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 400,
                status: 'INVALID_ARGUMENT',
                message: 'Invalid JSON payload received. Unknown name "parts" at \'contents[2].parts[0].function_response\': Cannot find field.',
              },
            }),
          );
          return;
        }
        sendGeminiSse(res, [
          {
            modelVersion: 'proxy-gemini-custom',
            candidates: [{ content: { role: 'model', parts: [{ text: '降级文字作答成功' }] }, finishReason: 'STOP' }],
          },
        ]);
      };
      const stD1 = makeLoopState([{ role: 'user', content: '看图（中转改名）' }], 'proxy-gemini-custom', adapter.capabilities);
      await runToolLoop(
        makeLoopDeps({ loopAdapter: adapter, providerRow: baseCfg(), msgId: 'm_gm2b', model: 'proxy-gemini-custom' }),
        stD1,
      );
      const retryFr = seen[2]?.body?.contents?.[2]?.parts?.[0]?.functionResponse;
      const viewImageCalls = stD1.toolEffects.filter((e) => e.name === 'view_image').length;
      ok(
        'G-M2b 中转改名返回 Unknown name "parts" 400 时单次降级重发：工具仅执行 1 次、第 2 次请求剥离 parts 并改写回执后 200 成功',
        seen.length === 3 &&
          viewImageCalls === 1 &&
          Array.isArray(seen[1]?.body?.contents?.[2]?.parts?.[0]?.functionResponse?.parts) &&
          retryFr?.parts === undefined &&
          String(retryFr?.response?.result ?? '').includes('未附带媒体') &&
          stD1.text === '降级文字作答成功',
        JSON.stringify({ reqCount: seen.length, viewImageCalls, retryFr, text: stD1.text }),
      );
    }

    // G-M5: 阴性对照 — 同一批 view_image 发往 OpenAI 适配器仍维持「整批 tool 后跟一条 user(combinedMediaParts)」
    {
      seen.length = 0;
      let oaiStep = 0;
      handler = (_req, res) => {
        oaiStep += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (oaiStep === 1) {
          res.write(
            `data: ${JSON.stringify({
              model: 'gpt-4o',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_oai_img_1',
                        type: 'function',
                        function: { name: 'view_image', arguments: JSON.stringify({ message_id: gmImgMsg.id }) },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            model: 'gpt-4o',
            choices: [{ index: 0, delta: { content: 'OpenAI 协议保持原样' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      };
      const oaiAdapter = new OpenAiCompatAdapter();
      const oaiCfg = { id: 'fake-oai-gm5', kind: 'openai-compat', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-oai', extra: {} };
      const stOai = makeLoopState([{ role: 'user', content: '看图（OpenAI 对照）' }], 'gpt-4o', oaiAdapter.capabilities);
      await runToolLoop(
        makeLoopDeps({ loopAdapter: oaiAdapter, providerRow: oaiCfg, msgId: 'm_gm5_oai', model: 'gpt-4o' }),
        stOai,
      );
      const oaiMsgs = seen[1]?.body?.messages ?? [];
      const toolIdx = oaiMsgs.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_oai_img_1');
      const nextUser = toolIdx >= 0 ? oaiMsgs[toolIdx + 1] : null;
      ok(
        'G-M5 阴性对照：OpenAI 适配器仍维持「整批 role:tool 后跟一条 role:user(combinedMediaParts)」协议形态',
        stOai.text === 'OpenAI 协议保持原样' &&
          toolIdx >= 0 &&
          nextUser?.role === 'user' &&
          Array.isArray(nextUser.content) &&
          nextUser.content.some((p) => p.type === 'image_url' && /^data:image\/(png|webp);base64,/.test(String(p.image_url?.url ?? ''))),
        JSON.stringify({ text: stOai.text, toolIdx, nextUser }),
      );
    }
  }

  // ================================================================ 14. 流尾 EOF 宽容与读流四分类（G-EOF1..G-EOF5）
  console.log('\n--- 14. 流尾 EOF 宽容与读流四分类（G-EOF1..G-EOF5） ---');
  {
    const sendGeminiSseAndDestroy = (res, frames, trailingRaw = '') => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const payload = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + trailingRaw;
      res.write(payload, () => {
        setTimeout(() => res.socket?.destroy(), 30);
      });
    };

    // G-EOF1: 发完正文 + finishReason: "STOP" 后强制 socket.destroy() → 正常 done 收尾
    {
      handler = (_req, res) => {
        sendGeminiSseAndDestroy(res, [
          {
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { role: 'model', parts: [{ text: '流尾完整正文' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 12 },
          },
        ]);
      };
      const r = await drainStream(adapter, { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
      ok(
        'G-EOF1 正文 + STOP 后 socket.destroy() 按正常 done 收尾且 debug.tail 含 [eof-tolerated]',
        r.text === '流尾完整正文' &&
          r.finishReason === 'stop' &&
          r.usage?.tokens_out === 12 &&
          String(r.debug?.tail ?? '').includes('[eof-tolerated]'),
        JSON.stringify({ text: r.text, finishReason: r.finishReason, usage: r.usage, tail: r.debug?.tail }),
      );
    }

    // G-EOF2: 未收 finishReason 或 MAX_TOKENS / SAFETY / MALFORMED_FUNCTION_CALL 时断连 → 严格抛 STREAM(retryable: true, retireProxyPool)
    {
      const negReasons = [undefined, 'MAX_TOKENS', 'SAFETY', 'MALFORMED_FUNCTION_CALL'];
      const errs = [];
      for (const fr of negReasons) {
        handler = (_req, res) => {
          sendGeminiSseAndDestroy(res, [
            {
              modelVersion: 'gemini-4-neon',
              candidates: [{ content: { role: 'model', parts: [{ text: '半截正文' }] }, ...(fr ? { finishReason: fr } : {}) }],
            },
          ]);
        };
        let caught = null;
        try {
          await drainStream(adapter, { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
        } catch (e) {
          caught = e;
        }
        errs.push({ fr: fr ?? 'NONE', code: caught?.code, retryable: caught?.retryable, hasRetire: typeof caught?.retireProxyPool === 'function' });
      }
      ok(
        'G-EOF2 无 finishReason 或 MAX_TOKENS/SAFETY/MALFORMED_FUNCTION_CALL 断连仍严格抛 STREAM(retryable:true + retireProxyPool)',
        errs.every((e) => e.code === 'STREAM' && e.retryable === true && e.hasRetire === true),
        JSON.stringify(errs),
      );
    }

    // G-EOF3: STOP 但 buf 有残帧 / 仅 functionCall 无正文思考 / 有正文但 toolIdx > 0 断连 → 严格抛 STREAM
    {
      const cases = [
        {
          label: 'residual_buf',
          frames: [{ candidates: [{ content: { role: 'model', parts: [{ text: '正文' }] }, finishReason: 'STOP' }] }],
          trailing: 'data: {"partial":1',
        },
        {
          label: 'only_fc',
          frames: [
            {
              candidates: [
                {
                  content: { role: 'model', parts: [{ functionCall: { id: 'fc_eof_1', name: 'view_image', args: { id: '1' } } }] },
                  finishReason: 'STOP',
                },
              ],
            },
          ],
          trailing: '',
        },
        {
          label: 'text_and_fc',
          frames: [
            {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ text: '调用工具' }, { functionCall: { id: 'fc_eof_2', name: 'view_image', args: { id: '2' } } }],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ],
          trailing: '',
        },
      ];
      const errs = [];
      for (const c of cases) {
        handler = (_req, res) => sendGeminiSseAndDestroy(res, c.frames, c.trailing);
        let caught = null;
        try {
          await drainStream(adapter, { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
        } catch (e) {
          caught = e;
        }
        errs.push({ label: c.label, code: caught?.code });
      }
      ok(
        'G-EOF3 STOP + 残帧 / 仅 functionCall / toolIdx > 0 断连均严格抛 STREAM',
        errs.every((e) => e.code === 'STREAM'),
        JSON.stringify(errs),
      );
    }

    // G-EOF4: 收到 STOP 后 req.signal 中止 → 仍严格抛 ABORTED
    {
      let hangRes = null;
      handler = (_req, res) => {
        hangRes = res;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: '准备中止' }] }, finishReason: 'STOP' }],
          })}\n\n`,
        );
      };
      const ac = new AbortController();
      let caught = null;
      try {
        for await (const chunk of adapter.stream(
          { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal },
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
        'G-EOF4 收到 STOP 后 req.signal 中止仍严格抛 ABORTED(retryable:false)',
        caught?.code === 'ABORTED' && caught?.retryable === false,
        JSON.stringify({ code: caught?.code, retryable: caught?.retryable }),
      );
    }

    // G-EOF5: ① 真实 UND_ERR_BODY_TIMEOUT → TIMEOUT(retryable:false)；② classifyStreamReadError other + 200 text/html 断连
    {
      let timeoutErr = null;
      let hangRes = null;
      setOutboundTestHooks({ fallbackTimeoutMs: 150 });
      try {
        handler = (_req, res) => {
          hangRes = res;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: '超时不宽容' }] }, finishReason: 'STOP' }],
            })}\n\n`,
          );
        };
        try {
          await drainStream(adapter, { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
        } catch (e) {
          timeoutErr = e;
        }
      } finally {
        hangRes?.destroy();
        setOutboundTestHooks(null);
      }

      const otherKind = classifyStreamReadError(new Error('decode boom'));

      handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.flushHeaders();
        setTimeout(() => res.socket?.destroy(), 30);
      };
      let htmlErr = null;
      try {
        await drainStream(adapter, { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, baseCfg());
      } catch (e) {
        htmlErr = e;
      }

      ok(
        'G-EOF5 真实 UND_ERR_BODY_TIMEOUT 抛 TIMEOUT(retryable:false)；other 分类正确；200 text/html 断连标 retryable:false 且无 retireProxyPool',
        timeoutErr?.code === 'TIMEOUT' &&
          timeoutErr?.retryable === false &&
          otherKind === 'other' &&
          htmlErr?.code === 'STREAM' &&
          htmlErr?.retryable === false &&
          htmlErr?.retireProxyPool === undefined,
        JSON.stringify({
          timeoutErr: { code: timeoutErr?.code, retryable: timeoutErr?.retryable },
          otherKind,
          htmlErr: { code: htmlErr?.code, retryable: htmlErr?.retryable, retire: typeof htmlErr?.retireProxyPool },
        }),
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
