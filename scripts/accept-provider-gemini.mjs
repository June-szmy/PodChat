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
const { GeminiNativeAdapter, normalizeGeminiApiBase, stripGeminiModelPrefix } = await import('../apps/server/src/providers/gemini.ts');
const { OpenAiCompatAdapter } = await import('../apps/server/src/providers/openai.ts');
const { runStreamHop } = await import('../apps/server/src/core/turn/stream-hop.ts');
const { insertProvider } = await import('../apps/server/src/core/repo.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { callVision, writeVisionConfig } = await import('../apps/server/src/core/vision.ts');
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
        up[0]?.functionResponse?.name === 'view_image' &&
        up[0]?.functionResponse?.id === 'fc_g1' &&
        typeof up[0]?.functionResponse?.response === 'object' &&
        typeof up[0]?.functionResponse?.response?.result === 'string' &&
        up.some((p) => p.inlineData?.mimeType === 'image/png' && p.inlineData?.data === 'QUJD');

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
      { role: 'tool', toolCallId: 'fc_g1', content: '{"mode":"attached"}' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '（原图在下面）' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ];
    const hop2 = await drainStream(adapter, { model: 'gemini-4-neon', messages: hop2Messages, tools: TOOLS }, baseCfg());
    ok(
      '8.1 第 2 跳全量独占保序回传 3 块（无丢失前文、无重复混拼）+ functionResponse 与 view_image 合并单条 user，200 成功',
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
      if (req.url === '/v1/projects/demo-proj/locations/global/publishers/google/models?pageSize=100') {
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
} finally {
  fake.closeAllConnections?.();
  await new Promise((r) => fake.close(r));
}

const passed = results.filter((r) => r.ok).length;
const total = results.length;
console.log(`\n验收汇总：${passed}/${total} 通过`);
if (passed < total) process.exit(1);
