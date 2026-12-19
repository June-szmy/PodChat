// 专项验收 · OpenAI 兼容层工具调用 extra_content / thought_signature 透传（`accept-tool-thought-signature`）
//
// 背景：
//   Google AI Studio OpenAI 兼容端点在使用 Gemini 思考模型调用工具时，会在流式帧
//   `choices[0].delta.tool_calls[i]` 中携带 `extra_content: { google: { thought_signature: "..." } }`。
//   下一跳原生工具回灌必须原样带回 `tool_calls[i].extra_content`，否则返回 400
//   `Function call is missing a thought_signature in functionCall parts`。
//   另：Gemini OpenAI 兼容流有时会省略 `delta.tool_calls[i].index`，需安全分槽避免并行调用串台。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-tool-thought-signature.mjs
//
// Created by 知鱼
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const { OpenAiCompatAdapter, mergeExtraContent, parseToolCalls } = await import('../apps/server/src/providers/openai.ts');
const { runStreamHop } = await import('../apps/server/src/core/turn/stream-hop.ts');

const TOOLS = [
  {
    name: 'stat',
    description: 'check file stat',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'read_file',
    description: 'read file content',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
];

function makeAcc() {
  return {
    text: '',
    reasoning: '',
    rawToolAcc: new Map(),
    roundUsage: null,
    lastFinishReason: null,
    streamDebug: null,
  };
}

function sendSse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

const seen = [];
let handler = (_req, res, _body) => sendSse(res, [{ model: 'fake', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]);

const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* ignore */
    }
    seen.push({ url: req.url, body: parsed });
    handler(req, res, parsed);
  });
});

await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const port = fake.address().port;

const adapter = new OpenAiCompatAdapter();
const cfg = {
  id: 'fake-gemini-openai',
  kind: 'openai-compat',
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: 'sk-test',
  extra: {},
};

const runHop = async (messages) => {
  const acc = makeAcc();
  const { toolCalls } = await runStreamHop({
    adapter,
    providerRow: cfg,
    chatId: 'chat_sig_test',
    msgId: 'msg_sig_test',
    model: 'gemini-3-pro',
    messages,
    tools: TOOLS,
    params: {},
    signal: new AbortController().signal,
    toolMode: 'native',
    acc,
  });
  return { acc, toolCalls };
};

const toNativeFeedback = (userText, toolCalls, toolReply = '{"ok":true}') => [
  { role: 'user', content: userText },
  {
    role: 'assistant',
    content: '',
    toolCalls: toolCalls.map((c) => ({
      id: c.id,
      name: c.name,
      args: c.args,
      ...(c.extraContent ? { extraContent: c.extraContent } : {}),
    })),
  },
  ...toolCalls.map((c) => ({ role: 'tool', toolCallId: c.id, content: toolReply })),
];

try {
  // ================================================================ (a) 两跳端到端
  console.log('\n--- (a) 两跳端到端：extra_content.google.thought_signature 捕获与原生回灌 ---');
  {
    seen.length = 0;
    let callNo = 0;
    handler = (_req, res, body) => {
      callNo += 1;
      if (callNo === 1) {
        sendSse(res, [
          {
            model: 'gemini-3-pro',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_sig_1',
                      type: 'function',
                      function: { name: 'stat', arguments: '{"path":' },
                      extra_content: { google: { thought_signature: 'sig_test_xyz' } },
                    },
                  ],
                },
              },
            ],
          },
          {
            model: 'gemini-3-pro',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '"self/note.md"}' } }],
                },
              },
            ],
          },
          {
            model: 'gemini-3-pro',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          },
        ]);
        return;
      }
      const assistantMsg = body?.messages?.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
      const sig = assistantMsg?.tool_calls?.[0]?.extra_content?.google?.thought_signature;
      if (sig !== 'sig_test_xyz') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Function call is missing a thought_signature in functionCall parts' },
          }),
        );
        return;
      }
      sendSse(res, [
        { model: 'gemini-3-pro', choices: [{ index: 0, delta: { content: '文件存在，签名校验通过。' } }] },
        { model: 'gemini-3-pro', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    };

    const hop1 = await runHop([{ role: 'user', content: '查一下 note.md' }]);
    ok('a1 第 1 跳解析出 1 条 toolCall 且参数完整', hop1.toolCalls.length === 1 && hop1.toolCalls[0].argsOk && hop1.toolCalls[0].args.path === 'self/note.md', JSON.stringify(hop1.toolCalls));
    ok(
      'a2 第 1 跳续帧无 extra_content 时，runStreamHop 仍完整保留 thought_signature',
      hop1.toolCalls[0]?.extraContent?.google?.thought_signature === 'sig_test_xyz',
      JSON.stringify(hop1.toolCalls[0]?.extraContent),
    );

    const hop2Messages = toNativeFeedback('查一下 note.md', hop1.toolCalls, '{"exists":true}');
    let hop2Text = '';
    let hop2Err = null;
    try {
      for await (const chunk of adapter.stream({ model: 'gemini-3-pro', messages: hop2Messages, tools: TOOLS }, cfg)) {
        if (chunk.delta) hop2Text += chunk.delta;
      }
    } catch (e) {
      hop2Err = e;
    }

    const req2 = seen[1]?.body;
    const req2Assistant = req2?.messages?.find((m) => m.role === 'assistant');
    ok(
      'a3 第 2 跳请求体中 assistant.tool_calls[0].extra_content.google.thought_signature === sig_test_xyz',
      req2Assistant?.tool_calls?.[0]?.extra_content?.google?.thought_signature === 'sig_test_xyz',
      JSON.stringify(req2Assistant?.tool_calls?.[0]),
    );
    ok('a4 第 2 跳返回 200 并产出正文', !hop2Err && hop2Text === '文件存在，签名校验通过。', hop2Err ? String(hop2Err) : hop2Text);
  }

  // ================================================================ (b) 阴性/零副作用对照
  console.log('\n--- (b) 阴性/零副作用对照：普通工具调用绝不附加 extra_content 键 ---');
  {
    seen.length = 0;
    let callNo = 0;
    handler = (_req, res) => {
      callNo += 1;
      if (callNo === 1) {
        sendSse(res, [
          {
            model: 'gpt-plain',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: 'call_plain_1', type: 'function', function: { name: 'stat', arguments: '{"path":"a.md"}' } }],
                },
              },
            ],
          },
          { model: 'gpt-plain', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]);
        return;
      }
      sendSse(res, [{ model: 'gpt-plain', choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] }]);
    };

    const hop1 = await runHop([{ role: 'user', content: 'plain' }]);
    ok('b1 普通工具调用在 runStreamHop 结果中不含 extraContent 键', hop1.toolCalls.length === 1 && !('extraContent' in hop1.toolCalls[0]), JSON.stringify(hop1.toolCalls[0]));

    const hop2Messages = toNativeFeedback('plain', hop1.toolCalls);
    for await (const _ of adapter.stream({ model: 'gpt-plain', messages: hop2Messages, tools: TOOLS }, cfg)) {
      /* drain */
    }
    const tc0 = seen[1]?.body?.messages?.find((m) => m.role === 'assistant')?.tool_calls?.[0];
    ok('b2 普通工具调用第 2 跳请求体 tool_calls[0] 不包含 extra_content 键', !!tc0 && !('extra_content' in tc0), JSON.stringify(tc0));
  }

  // ================================================================ (c) 并行多工具调用
  console.log('\n--- (c) 并行多工具调用：第 0 个带签名、第 1 个不带 ---');
  {
    seen.length = 0;
    let callNo = 0;
    handler = (_req, res) => {
      callNo += 1;
      if (callNo === 1) {
        sendSse(res, [
          {
            model: 'gemini-3-pro',
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_p0',
                      type: 'function',
                      function: { name: 'stat', arguments: '{"path":"a.md"}' },
                      extra_content: { google: { thought_signature: 'sig_parallel_0' } },
                    },
                    {
                      index: 1,
                      id: 'call_p1',
                      type: 'function',
                      function: { name: 'stat', arguments: '{"path":"b.md"}' },
                    },
                  ],
                },
              },
            ],
          },
          { model: 'gemini-3-pro', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]);
        return;
      }
      sendSse(res, [{ model: 'gemini-3-pro', choices: [{ index: 0, delta: { content: 'parallel ok' }, finish_reason: 'stop' }] }]);
    };

    const hop1 = await runHop([{ role: 'user', content: 'parallel' }]);
    ok('c1 并行产出 2 条 toolCall', hop1.toolCalls.length === 2, JSON.stringify(hop1.toolCalls));

    const hop2Messages = toNativeFeedback('parallel', hop1.toolCalls);
    for await (const _ of adapter.stream({ model: 'gemini-3-pro', messages: hop2Messages, tools: TOOLS }, cfg)) {
      /* drain */
    }
    const tcs = seen[1]?.body?.messages?.find((m) => m.role === 'assistant')?.tool_calls ?? [];
    ok(
      'c2 回灌时第 0 个原样保留 extra_content.google.thought_signature',
      tcs[0]?.extra_content?.google?.thought_signature === 'sig_parallel_0',
      JSON.stringify(tcs[0]),
    );
    ok('c3 回灌时第 1 个不加 extra_content 键', !!tcs[1] && !('extra_content' in tcs[1]), JSON.stringify(tcs[1]));
  }

  // ================================================================ (d) 缺失 index 字段的并行工具调用流
  console.log('\n--- (d) 缺失 index 字段的并行工具调用流（含无 id 无 index 续帧） ---');
  {
    seen.length = 0;
    handler = (_req, res) => {
      sendSse(res, [
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: 'call_noid_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"first.md"}' },
                    extra_content: { google: { thought_signature: 'sig_noid_1' } },
                  },
                ],
              },
            },
          ],
        },
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: 'call_noid_2',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":' },
                    extra_content: { google: { thought_signature: 'sig_noid_2' } },
                  },
                ],
              },
            },
          ],
        },
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ function: { arguments: '"second.md"}' } }],
              },
            },
          ],
        },
        { model: 'gemini-3-pro', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    };

    const hop = await runHop([{ role: 'user', content: 'no index parallel' }]);
    const [tc1, tc2] = hop.toolCalls;
    ok('d1 缺失 index 时正确聚合成 2 条独立 toolCall', hop.toolCalls.length === 2, JSON.stringify(hop.toolCalls));
    ok(
      'd2 第 1 条参数与 extraContent 完整且未受后续续帧污染',
      tc1?.id === 'call_noid_1' && tc1?.argsOk && tc1?.args?.path === 'first.md' && tc1?.extraContent?.google?.thought_signature === 'sig_noid_1',
      JSON.stringify(tc1),
    );
    ok(
      'd3 第 2 条正确承接无 id/index 参数续帧且 extraContent 不串台',
      tc2?.id === 'call_noid_2' && tc2?.argsOk && tc2?.args?.path === 'second.md' && tc2?.extraContent?.google?.thought_signature === 'sig_noid_2',
      JSON.stringify(tc2),
    );
  }

  // ================================================================ (e) extra_content 跨帧合并
  console.log('\n--- (e) extra_content 跨帧深合并与非对象保护 ---');
  {
    seen.length = 0;
    handler = (_req, res) => {
      sendSse(res, [
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_merge_1',
                    type: 'function',
                    function: { name: 'stat', arguments: '{"path":"m.md"}' },
                    extra_content: { google: { thought_signature: 'sig1' } },
                  },
                ],
              },
            },
          ],
        },
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    extra_content: { google: { extra_flag: true }, vendor: { k: 1 } },
                  },
                ],
              },
            },
          ],
        },
        {
          model: 'gemini-3-pro',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, extra_content: null }],
              },
            },
          ],
        },
        { model: 'gemini-3-pro', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    };

    const hop = await runHop([{ role: 'user', content: 'merge extra_content' }]);
    const ec = hop.toolCalls[0]?.extraContent;
    ok(
      'e1 跨帧深合并后保留旧字段 thought_signature 且并入 extra_flag 与 vendor.k',
      ec?.google?.thought_signature === 'sig1' && ec?.google?.extra_flag === true && ec?.vendor?.k === 1,
      JSON.stringify(ec),
    );

    const mNull = mergeExtraContent({ google: { thought_signature: 'keep' } }, null);
    const mArr = mergeExtraContent({ google: { thought_signature: 'keep' } }, ['bad']);
    const mEmpty = mergeExtraContent({ google: { thought_signature: 'keep' } }, {});
    ok(
      'e2 mergeExtraContent 遇到 null / 数组 / 空对象时不破坏 prev',
      mNull?.google?.thought_signature === 'keep' && mArr?.google?.thought_signature === 'keep' && mEmpty?.google?.thought_signature === 'keep',
      JSON.stringify({ mNull, mArr, mEmpty }),
    );
  }

  // ================================================================ (f) 源码接线断言 + parseToolCalls
  console.log('\n--- (f) 源码接线断言：tool-loop.ts 原生回灌透传与 parseToolCalls 保留 ---');
  {
    const loopSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'turn', 'tool-loop.ts'), 'utf8');
    const nativeIdx = loopSrc.indexOf('else if (useNativeToolRole)');
    const nativeSlice = nativeIdx >= 0 ? loopSrc.slice(nativeIdx, nativeIdx + 600) : '';
    ok(
      'f1 tool-loop.ts 原生回灌位置显式透传 extraContent',
      /toolCalls:\s*toolCalls\.map\([\s\S]*?c\.extraContent[\s\S]*?extraContent:\s*c\.extraContent/.test(nativeSlice),
      nativeSlice.slice(0, 220),
    );

    const parsedWith = parseToolCalls(
      new Map([
        [0, { id: 'call_x', name: 'stat', argsText: '{"path":"x.md"}', extraContent: { google: { thought_signature: 'sig_p' } } }],
        [1, { id: 'call_y', name: 'stat', argsText: '{"path":"y.md"}' }],
      ]),
    );
    ok(
      'f2 parseToolCalls 对带 extraContent 的条目原样保留，无 extraContent 的条目不加该键',
      parsedWith[0]?.extraContent?.google?.thought_signature === 'sig_p' && !('extraContent' in (parsedWith[1] ?? {})),
      JSON.stringify(parsedWith),
    );
  }
} finally {
  fake.close();
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n工具签名透传：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log(JSON.stringify(results.filter((r) => !r.ok), null, 1));
  process.exit(1);
}
