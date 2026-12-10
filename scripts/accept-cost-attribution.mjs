// 计费口径验收（v1.9.0）
//
// 守的是三条「钱算错但不报错」的口径：
//   ① 门控**放行**那一次也要记账（以前只有 pass 才记，放行的 token 直接丢）
//   ② 账本行的 provider/model 必须是**实际跑的那档**（用途档优先，回落房间档）
//   ③ 一轮多次请求（工具轮）按**每跳各自定档求和**，不再把合并后的 tin 按高价档整单重算
//      —— 同时 `usage.cost`（预算闸吃的那个数）必须与账本行**同值**
//
// 验法：假 OpenAI 端点控制每次请求的 usage（600/100），配一个 1000 tokens 起跳的 2 倍档。
//   单跳：0.0006 + 0.0002 = 0.0008
//   双跳逐跳求和：2 × 0.0008 = 0.0016（旧实现会把 1200 当一单 → 0.0032）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-cost-attribution.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'cost-attr-data');
const PORT = await freePort(14641);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => Math.abs(a - b) < 1e-9;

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

async function waitFor(fn, timeout = 60000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function waitRound(chatId, roundToken, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 500) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
      if (mine.length > 0) return list;
    }
    await sleep(200);
  }
  return null;
}

// ---------------------------------------------------------------- 假 OpenAI 端点
const TIN = 600;
const TOUT = 100;
/** 这一轮要按什么顺序回：'tools' → 先要工具，下一跳再吐正文 */
let turnPlan = [];

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'attr-model' }, { id: 'util-model' }] }));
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
    const isGate = (parsed.max_tokens ?? 0) === 24;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    if (isGate) {
      // 门控：放行（speak=true）。usage 30/8 方便断言「放行也记了」
      for (const ch of Array.from('{"speak":true,"reason":"还行"}')) sse(res, { model: 'attr-model', choices: [{ index: 0, delta: { content: ch } }] });
      sse(res, { model: 'attr-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      sse(res, { model: 'attr-model', choices: [], usage: { prompt_tokens: 30, completion_tokens: 8 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const act = turnPlan.length ? turnPlan.shift() : { type: 'text' };
    if (act.type === 'tools') {
      sse(res, { model: 'attr-model', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
      act.calls.forEach((c, i) => {
        sse(res, {
          model: 'attr-model',
          choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `c${i}_${Date.now()}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] }, finish_reason: null }],
        });
      });
      sse(res, { model: 'attr-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      sse(res, { model: 'attr-model', choices: [], usage: { prompt_tokens: TIN, completion_tokens: TOUT } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    for (const p of Array.from(String(act.text ?? '好'))) sse(res, { model: 'attr-model', choices: [{ index: 0, delta: { content: p } }] });
    sse(res, { model: 'attr-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: 'attr-model', choices: [], usage: { prompt_tokens: TIN, completion_tokens: TOUT } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

/** 读账本最后几行（只读连接，服务是另一个进程） */
function ledgerRows(limit = 20) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  try {
    return db
      .prepare('SELECT kind, detail, tokens_in, tokens_out, cost, provider_id, model_id, price_stamped FROM cost_ledger ORDER BY rowid DESC LIMIT ?')
      .all(limit);
  } finally {
    db.close();
  }
}

async function main() {
  console.log('\n=== 计费口径（门控放行 / 实际档 / 逐跳定档）===\n');
  fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = fake.address().port;
  ok('假 OpenAI 端点已起', true, `127.0.0.1:${fakePort}`);

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点（口径）', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body.id;
  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '口径员', handle: uniqueHandle('attr'), persona: '回答很短。', provider_id: pid, model_id: 'attr-model' }),
  });
  const agentId = ag.body.id;
  ok('建 provider / agent', prov.status === 200 && ag.status === 200, `${pid} / ${agentId}`);

  // 基础价 + 1000 tokens 起跳的 2 倍档
  const put = await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: pid, model_id: 'attr-model', price_in: 1, price_out: 2, tiers: [{ minTokensIn: 1000, priceIn: 2, priceOut: 4 }] }),
  });
  ok('配价（1/2 + 1000 起 2 倍档）', put.status === 200, JSON.stringify(put.body).slice(0, 80));

  const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'llm', agent_can_pass: true } }) });
  const chatId = chat.body.id;

  // ---------------------------------------------------------------- ① 门控放行也记账
  turnPlan = [{ type: 'text', text: '好' }];
  const r1 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '门控放行这一轮。' }) });
  await waitRound(chatId, r1.body.roundToken);
  await sleep(300);
  const rows1 = ledgerRows(30);
  const gateRow = rows1.find((r) => r.detail && String(r.detail).startsWith('gate'));
  ok('★ 门控放行也记了一行账', !!gateRow, gateRow ? JSON.stringify(gateRow) : '（没有 gate 行）');
  ok(
    '★ 放行那行的 token 是门控真实的 30/8',
    !!gateRow && gateRow.tokens_in === 30 && gateRow.tokens_out === 8,
    gateRow ? `${gateRow.tokens_in}/${gateRow.tokens_out}` : '',
  );
  ok(
    '★ 放行那行记的是实际 provider/model（不是房间档硬编）',
    !!gateRow && gateRow.provider_id === pid && gateRow.model_id === 'attr-model',
    gateRow ? `${gateRow.provider_id}/${gateRow.model_id}` : '',
  );

  // ---------------------------------------------------------------- ② 单跳：带快照、按跳价
  const chatRow1 = rows1.find((r) => r.kind === 'chat' && !(r.detail && String(r.detail).startsWith('gate')));
  ok('★ 单跳轮金额 = 0.0008（基础价）', !!chatRow1 && near(chatRow1.cost, 0.0008), chatRow1 ? String(chatRow1.cost) : '');
  ok('★ 单跳轮带单价快照（price_stamped=1）', !!chatRow1 && chatRow1.price_stamped === 1, chatRow1 ? String(chatRow1.price_stamped) : '');

  // ---------------------------------------------------------------- ③ 双跳：逐跳求和，不整单换档
  await api('/api/cost/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
  turnPlan = [
    { type: 'tools', calls: [{ name: 'list_dir', args: { path: 'self' } }] },
    { type: 'text', text: '看完目录，回答。' },
  ];
  const r2 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '先看看目录再答。' }) });
  const after2 = await waitRound(chatId, r2.body.roundToken);
  await sleep(300);
  const reply2 = (after2 ?? []).find((m) => m.roundToken === r2.body.roundToken && m.senderKind === 'agent' && m.kind === 'text');
  const rows2 = ledgerRows(30);
  const hopRow = rows2.find((r) => r.kind === 'chat' && !(r.detail && String(r.detail).startsWith('gate')));
  ok('★★ 多跳轮只有一行账（不按请求拆行）', rows2.filter((r) => r.kind === 'chat' && !(r.detail && String(r.detail).startsWith('gate'))).length === 1, `rows=${rows2.length}`);
  ok('★★ 多跳行 detail 带 hops=2', !!hopRow && String(hopRow.detail).includes('hops=2'), hopRow ? String(hopRow.detail) : '');
  ok('★★ 多跳金额 = 2 × 0.0008 = 0.0016（逐跳定档，不是 0.0032）', !!hopRow && near(hopRow.cost, 0.0016), hopRow ? String(hopRow.cost) : '');
  ok('★★ 多跳行不带单档快照（price_stamped=0）', !!hopRow && hopRow.price_stamped === 0, hopRow ? String(hopRow.price_stamped) : '');
  ok(
    '★★ usage.cost（预算闸吃的数）与账本同值',
    !!reply2 && !!hopRow && near(reply2.usage?.cost ?? -1, hopRow.cost),
    `msg=${reply2?.usage?.cost} / ledger=${hopRow?.cost}`,
  );

  // ---------------------------------------------------------------- ④ 汇总行数
  const passed = results.filter(Boolean).length;
  console.log(`\n计费口径：${passed}/${results.length} 通过`);
  child.kill();
  fake.close();
  process.exit(passed === results.length ? 0 : 1);
}

await main();
