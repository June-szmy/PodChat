// P0 验收 · openai-compat adapter（产品默认路径）
// 用一个本地假 OpenAI 端点验证：SSE 逐块解析、usage 最后一帧、tool_calls 增量拼装、错误码映射。
// 这样不用真 key 也能把「real provider」这条链路测穿。
// 用法：node scripts/accept-openai.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { OpenAiCompatAdapter } from '../apps/server/src/providers/openai.ts';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_PORT = await freePort(14677);
const APP_PORT = await freePort(14602);
const APP = `http://127.0.0.1:${APP_PORT}`;
const DATA = path.join(ROOT, 'tmp', 'openai-data');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 假 OpenAI 端点
/** 记录收到的请求体，供断言 */
const seen = [];
let mode = 'normal'; // normal | badkey | ratelimit | toolcall
let customChatHandler = null;

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fake = http.createServer((req, res) => {
  seen.push({ url: req.url, auth: req.headers.authorization });
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-gpt-4o' }, { id: 'fake-gpt-4o-mini' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }

  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = {};
    }
    seen.push({ url: req.url, auth: req.headers.authorization, body: parsed });

    if (customChatHandler) {
      customChatHandler(req, res, parsed);
      return;
    }

    if (mode === 'badkey') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (mode === 'ratelimit') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

    if (mode === 'toolcall') {
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: { content: '我查一下记忆。' } }] });
      sse(res, {
        model: 'fake-gpt-4o',
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', function: { name: 'memory_search', arguments: '{"query":' } }] } }],
      });
      sse(res, {
        model: 'fake-gpt-4o',
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"大白饭"}' } }] } }],
      });
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sse(res, { model: 'fake-gpt-4o', choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 普通流：分块吐「你好，我是假端点。」
    const pieces = ['你好', '，我是', '假端点', '。'];
    for (const p of pieces) {
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: { content: p } }] });
    }
    // reasoning 通道（OpenAI 风格 reasoning_content）
    sse(res, { model: 'fake-gpt-4o', choices: [{ delta: { reasoning_content: '（这是思考）' } }] });
    sse(res, { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: 'fake-gpt-4o', choices: [], usage: { prompt_tokens: 200, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 64 } } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

// ---------------------------------------------------------------- podchat 进程
async function api(p, init) {
  const res = await fetch(APP + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 40000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function startApp() {
  return spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(APP_PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

async function main() {
  console.log('\n=== P0 验收：openai-compat adapter（假端点） ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  ok('假 OpenAI 端点已起', true, `127.0.0.1:${FAKE_PORT}`);

  const app = startApp();
  const ready = await waitFor(async () => {
    try {
      return (await api('/api/health')).status === 200;
    } catch {
      return null;
    }
  }, 30000);
  ok('podchat 起在 14602', !!ready);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------- 建 provider（带 key，走信封加密） ----------
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假 OpenAI', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake-key-for-test' }),
  });
  ok('建 openai-compat provider', prov.status === 200, prov.body?.id ?? '');
  const pid = prov.body.id;

  const models = await api(`/api/providers/${pid}/models`);
  ok('拉模型列表', models.status === 200 && (models.body.models ?? []).includes('fake-gpt-4o'), JSON.stringify(models.body.models));
  // ★ chat/completions 请求里才带 Authorization；/models 用的是同一个 headers()，
  //   但那是另一个请求，检查任意一条即可
  ok('请求带了 Bearer key', seen.some((s) => s.auth === 'Bearer sk-fake-key-for-test'), seen[0]?.auth ?? '');

  const test = await api(`/api/providers/${pid}/test`, { method: 'POST', body: '{}' });
  ok('连通性测试通过', test.status === 200 && test.body.ok === true, test.body.detail ?? '');

  // ---------- 建 agent + 私聊，跑真实流式 ----------
  const agent = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '假端点助手',
      handle: uniqueHandle('fake'),
      persona: '你是一个测试用的助手，回答简短。',
      provider_id: pid,
      model_id: 'fake-gpt-4o',
      params: { temperature: 0.5, max_tokens: 100 },
    }),
  });
  ok('建 agent（绑定 openai-compat）', agent.status === 200);

  const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agent.body.id] }) });
  const chatId = chat.body.id;

  mode = 'normal';
  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '说句话' }) });
  ok('发消息', sent.status === 200);

  const reply = await waitFor(async () => {
    const r = await api(`/api/chats/${chatId}/messages?limit=10`);
    const m = (r.body.messages ?? []).find((x) => x.senderKind === 'agent' && x.status !== 'queued' && x.status !== 'streaming');
    return m ?? null;
  }, 40000);
  ok('收到回复', !!reply, reply ? `status=${reply.status}` : '超时');
  ok('SSE 分块拼成完整正文', reply?.body?.text === '你好，我是假端点。', JSON.stringify(reply?.body?.text));
  ok('reasoning_content 收进思考块（不污染正文）', (reply?.body?.reasoning ?? '').includes('这是思考'), JSON.stringify(reply?.body?.reasoning));
  ok('usage 从最后一帧取到（含缓存命中）', reply?.usage?.tokens_in === 200 && reply?.usage?.tokens_out === 12 && reply?.usage?.cached === 64, JSON.stringify(reply?.usage));
  ok('usage 带 model', reply?.usage?.model === 'fake-gpt-4o');

  const lastReq = seen[seen.length - 1]?.body ?? {};
  ok('请求体带 stream:true + usage 帧开关', lastReq.stream === true && lastReq.stream_options?.include_usage === true, JSON.stringify(lastReq.stream_options));
  ok('请求体带 temperature / max_tokens', lastReq.temperature === 0.5 && lastReq.max_tokens === 100);
  ok('system prompt 在第一条（人设进静态段）', lastReq.messages?.[0]?.role === 'system' && String(lastReq.messages[0].content).includes('假端点助手'));

  // ---------- tool_calls 增量拼装 ----------
  mode = 'toolcall';
  const sent2 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '查一下我的记忆里有什么' }) });
  const toolRound = await waitFor(async () => {
    const r = await api(`/api/chats/${chatId}/messages?limit=20`);
    // ★ tool_result 的 round_token 是空的（幂等键冲突），所以按「advance 之后新增的 tool_result」找
    const all = r.body.messages ?? [];
    const idx = all.findIndex((m) => m.id === sent2.body.userMessage.id);
    return idx >= 0 && all.slice(idx).some((m) => m.kind === 'tool_result') ? all.slice(idx) : null;
  }, 40000);
  ok('tool_calls 被解析并真的执行了', !!toolRound, toolRound ? '有 tool_result' : '没触发');
  if (toolRound) {
    const tr = toolRound.find((m) => m.kind === 'tool_result');
    ok('tool_result 里是 memory_search 的结果', String(tr.body.text).includes('memory_search'), String(tr.body.text).slice(0, 80));
    ok('拆成两帧的 arguments 被拼成合法 JSON（没走 _raw 兜底）', !String(tr.body.text).includes('_raw'), String(tr.body.text).slice(0, 100));
  }

  // ---------- 错误码映射 ----------
  const streamOnce = async () => {
    const before = await api(`/api/chats/${chatId}/messages?limit=50`);
    const baseCount = (before.body.messages ?? []).length;
    const s = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `错误码测试 ${Date.now()}` }) });
    const m = await waitFor(async () => {
      const r = await api(`/api/chats/${chatId}/messages?limit=50`);
      const list = (r.body.messages ?? []).filter((x) => x.roundToken === s.body.roundToken && x.senderKind === 'agent');
      return list.length && list.every((x) => x.status === 'error' || x.status === 'done') ? list : null;
    }, 30000);
    void baseCount;
    return m;
  };

  mode = 'badkey';
  const bad = await streamOnce();
  ok('401 → 消息落 error（不是静默成功）', !!bad && bad.every((m) => m.status === 'error'), bad ? bad.map((m) => m.status).join(',') : '超时');

  mode = 'ratelimit';
  const limited = await streamOnce();
  ok('429 → 也是 error（可重试）', !!limited && limited.every((m) => m.status === 'error'));

  // 恢复后还能正常聊（adapter 没被毒住）
  mode = 'normal';
  const recover = await streamOnce();
  ok('错误恢复后还能正常回复', !!recover && recover.some((m) => m.status === 'done' && m.body.text.includes('假端点')));

  // ---------- OA-EOF1..OA-EOF3：流尾 EOF 宽容与读流四分类 ----------
  const oaiAdapter = new OpenAiCompatAdapter();
  const oaiCfg = { id: 'fake-oai-eof', kind: 'openai-compat', baseUrl: `http://127.0.0.1:${FAKE_PORT}/v1`, apiKey: 'sk-eof-test', extra: {} };
  const drainOai = async (req) => {
    let text = '';
    let reasoning = '';
    let debug = null;
    let finishReason = null;
    for await (const c of oaiAdapter.stream(req, oaiCfg)) {
      if (c.delta) text += c.delta;
      if (c.reasoning) reasoning += c.reasoning;
      if (c.debug) debug = c.debug;
      if (c.finishReason) finishReason = c.finishReason;
    }
    return { text, reasoning, debug, finishReason };
  };
  const sendOaiSseAndDestroy = (res, frames, trailingRaw = '') => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const payload = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + trailingRaw;
    res.write(payload, () => {
      setTimeout(() => res.socket?.destroy(), 30);
    });
  };

  // OA-EOF1: include_usage: true 下收到正文 + finish_reason: "stop" 后等 usage/[DONE]/EOF 时断连 → 正常 done 收尾
  {
    customChatHandler = (_req, res) => {
      sendOaiSseAndDestroy(res, [
        { model: 'fake-gpt-4o', choices: [{ delta: { content: '流尾完整正文' } }] },
        { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    };
    const r = await drainOai({ model: 'fake-gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    ok(
      'OA-EOF1 include_usage 下正文 + finish_reason=stop 后等尾帧断连按正常 done 收尾且含 [eof-tolerated]',
      r.text === '流尾完整正文' && r.finishReason === 'stop' && String(r.debug?.tail ?? '').includes('[eof-tolerated]'),
      JSON.stringify({ text: r.text, finishReason: r.finishReason, tail: r.debug?.tail }),
    );
  }

  // OA-EOF2: toolAcc.size > 0 / hasTextOrReasoning === false / length / tool_calls / 无 finish_reason / 残帧 断连 → 严格抛 STREAM
  {
    const negCases = [
      {
        label: 'tool_acc_nonempty',
        frames: [
          { model: 'fake-gpt-4o', choices: [{ delta: { content: '查一下', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'memory_search', arguments: '{}' } }] } }] },
          { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] },
        ],
        trailing: '',
      },
      {
        label: 'no_text_or_reasoning',
        frames: [{ model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] }],
        trailing: '',
      },
      {
        label: 'finish_length',
        frames: [
          { model: 'fake-gpt-4o', choices: [{ delta: { content: '被截断' } }] },
          { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'length' }] },
        ],
        trailing: '',
      },
      {
        label: 'finish_tool_calls',
        frames: [
          { model: 'fake-gpt-4o', choices: [{ delta: { content: '调工具' } }] },
          { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ],
        trailing: '',
      },
      {
        label: 'no_finish_reason',
        frames: [{ model: 'fake-gpt-4o', choices: [{ delta: { content: '半截正文' } }] }],
        trailing: '',
      },
      {
        label: 'residual_buf',
        frames: [
          { model: 'fake-gpt-4o', choices: [{ delta: { content: '有残帧' } }] },
          { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] },
        ],
        trailing: 'data: {"partial":1',
      },
    ];
    const errs = [];
    for (const c of negCases) {
      customChatHandler = (_req, res) => sendOaiSseAndDestroy(res, c.frames, c.trailing);
      let caught = null;
      try {
        await drainOai({ model: 'fake-gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
      } catch (e) {
        caught = e;
      }
      errs.push({ label: c.label, code: caught?.code, retryable: caught?.retryable, hasRetire: typeof caught?.retireProxyPool === 'function' });
    }
    ok(
      'OA-EOF2 toolAcc>0 / 无正文思考 / length / tool_calls / 无 finish_reason / 残帧 断连均严格抛 STREAM',
      errs.every((e) => e.code === 'STREAM' && e.retryable === true && e.hasRetire === true),
      JSON.stringify(errs),
    );
  }

  // OA-EOF3: req.signal 中止仍严格抛 ABORTED
  {
    let hangRes = null;
    customChatHandler = (_req, res) => {
      hangRes = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: { content: '准备中止' }, finish_reason: 'stop' }] });
    };
    const ac = new AbortController();
    let caught = null;
    try {
      for await (const chunk of oaiAdapter.stream(
        { model: 'fake-gpt-4o', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal },
        oaiCfg,
      )) {
        if (chunk.delta) setTimeout(() => ac.abort(), 30);
      }
    } catch (e) {
      caught = e;
    } finally {
      hangRes?.destroy();
    }
    ok(
      'OA-EOF3 收到 finish_reason=stop 后 req.signal 中止仍严格抛 ABORTED(retryable:false)',
      caught?.code === 'ABORTED' && caught?.retryable === false,
      JSON.stringify({ code: caught?.code, retryable: caught?.retryable }),
    );
  }
  customChatHandler = null;

  // 清理
  await api(`/api/chats/${chatId}`, { method: 'DELETE' }).catch(() => undefined);
  app.kill('SIGTERM');
  fake.close();
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
