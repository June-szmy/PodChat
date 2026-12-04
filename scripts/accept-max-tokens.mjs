// 验收：max_tokens 超限自动降档（v0.21.2）
//
// 假端点对「max_tokens > 4096」回 400 + DeepSeek 那句原文；
// 断言：第一次请求是 524288 → 第二次是 4096 → 成功；且只降一次。
//
// 用法：node scripts/accept-max-tokens.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'max-tokens-data');
const PORT = await freePort(14771);
const BASE = `http://127.0.0.1:${PORT}`;
const LIMIT = 4096;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
async function waitFor(fn, timeout = 30000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

let calls = []; // {maxTokens, hasImage}
function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mt-model' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = {};
    }
    const hasImage = (parsed.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
    calls.push({ maxTokens: parsed.max_tokens, hasImage });
    if (typeof parsed.max_tokens === 'number' && parsed.max_tokens > LIMIT) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: { message: `Invalid max_tokens value, the valid range of max_tokens is [1, ${LIMIT}]`, type: 'invalid_request_error', code: 'invalid_request_error' },
        }),
      );
      return;
    }
    const out = '好的，我看到了。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(out)) sse(res, { model: parsed.model, choices: [{ delta: { content: ch } }] });
    sse(res, { model: parsed.model, choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: parsed.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}
async function waitReady() {
  return waitFor(async () => {
    try {
      return (await api('/api/health')).status === 200;
    } catch {
      return false;
    }
  }, 30000);
}

async function main() {
  console.log('\n=== max_tokens 超限自动降档（v0.21.2）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = fake.address().port;
  ok('假端点已起', true, `127.0.0.1:${fakePort}`);

  const srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-1500));
    srv.child.kill('SIGTERM');
    process.exit(1);
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: 'mt 假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  ok('建 provider', !!pid, pid ?? prov.body?.error);

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: 'mt 甲', handle: 'mt-a', persona: '测试。', provider_id: pid, model_id: 'mt-model', params: { temperature: 0.2, max_tokens: 524288 } }),
  });
  const aid = ag.body?.id;
  ok('建 agent（max_tokens 故意设成 524288）', !!aid, aid ?? ag.body?.error);

  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [aid], rules: { speak_policy: 'mention', gate_mode: 'off', auto_continue: false } }),
  });
  const chatId = chat.body?.id;
  ok('建私聊', !!chatId, chatId ?? chat.body?.error);

  calls = [];
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '你好' }) });
  await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=20&read=0`)).body.messages ?? [];
    return !list.some((m) => m.status === 'queued' || m.status === 'streaming');
  }, 20000);
  const list = (await api(`/api/chats/${chatId}/messages?limit=20&read=0`)).body.messages ?? [];
  const reply = list.find((m) => m.senderKind === 'agent' && m.kind === 'text');

  ok('第一次请求带的是 524288（原样发）', calls[0]?.maxTokens === 524288, JSON.stringify(calls[0]));
  ok('★ 被 400 之后自动降到上限重试', calls[1]?.maxTokens === LIMIT, JSON.stringify(calls[1]));
  ok('★ 降档之后成功拿到回复', reply?.status === 'done' && String(reply?.body?.text ?? '').includes('看到了'), `${reply?.status} ${String(reply?.body?.text ?? '').slice(0, 40)}`);
  ok('★ 只降一次（没有循环重试）', calls.length === 2, `calls=${calls.length}`);
  ok('降档不影响图片判定（这轮没图，hasImage=false）', calls.every((c) => c.hasImage === false), JSON.stringify(calls.map((c) => c.hasImage)));
  ok('消息上没有残留 truncated / bad_args', !reply?.body?.truncated && !reply?.body?.bad_args, JSON.stringify({ t: reply?.body?.truncated, b: reply?.body?.bad_args }));
  void r;

  const pass = results.filter((x) => x.pass).length;
  console.log(`\nmax_tokens 降档：${pass}/${results.length} 通过`);
  srv.child.kill('SIGTERM');
  fake.close();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
