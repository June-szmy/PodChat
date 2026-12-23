// accept-price-tiers —— v1.6 分档计价（schema v13）
//
// 覆盖（PLAN 批次 B §3.1 的 23 条）：
//   ① 无档 = 旧行为一个字不变       ② 恰等阈值含等号、差一走基础价
//   ③ 多档取最大命中                ④ 档内 NULL 回落 models
//   ⑤ 缓存命中仍按**总输入**命中档   ⑥ 快照写 tier_min_tokens 与档价
//   ⑦ 老账 price_stamped=0 不回填   ⑧ 改档价不改历史账
//   ⑨ tiers 三态：缺省=不动 / []=清空 / 数组=整组替换
//   ⑩ 值域：重复阈值 400、负价 400、price_in=0 放行
//   ⑪ 删模型 → 档位级联删           ⑫ 迁移：health 报 13、重启后档还在
//
// ★ 走真 HTTP：假 OpenAI 端点按 **model id** 回不同 usage，这样同一个 agent 也能造出
//   跨档 / 恰等 / 缓存命中三种输入。账本行直读 sqlite（同 accept-cost-snapshot 的做法）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-price-tiers.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'price-tiers-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14695);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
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
const json = (b) => ({ body: JSON.stringify(b) });

// ---------------------------------------------------------------- 假 OpenAI 端点
// usage 只由 model id 决定：同一个端点能同时造出「跨档」「恰等」「缓存命中」三种输入。
const USAGE = {
  'm-plain': { prompt: 1000, cached: 0 },
  'm-exact': { prompt: 32000, cached: 0 },
  'm-hit': { prompt: 40000, cached: 0 },
  'm-hit2': { prompt: 200000, cached: 0 },
  'm-cached': { prompt: 40000, cached: 20000 },
};
const TOUT = 500;

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: Object.keys(USAGE).map((id) => ({ id })) }));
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
    const model = String(parsed.model ?? 'm-hit');
    const u = USAGE[model] ?? USAGE['m-hit'];
    const text = '收到。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(text)) sse(res, { model, choices: [{ delta: { content: ch } }] });
    sse(res, { model, choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, {
      model,
      choices: [],
      usage: {
        prompt_tokens: u.prompt,
        completion_tokens: TOUT,
        prompt_tokens_details: { cached_tokens: u.cached },
      },
    });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

let FAKE_PORT = 0;
let child = null;

async function startServer() {
  child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  for (let i = 0; i < 150; i++) {
    const h = await api('/api/health').catch(() => ({ status: 0 }));
    if (h.status === 200) return h.body;
    await sleep(200);
  }
  throw new Error(`服务没起来：${out.slice(-400)}`);
}
async function stopServer() {
  if (!child) return;
  child.kill();
  child = null;
  for (let i = 0; i < 40; i++) {
    const r = await api('/api/health').catch(() => null);
    if (!r) break;
    await sleep(100);
  }
}

const peek = (chatId) => api(`/api/chats/${chatId}/messages?limit=50&read=0`).then((r) => r.body.messages ?? []);
async function waitRound(chatId, roundToken, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 300) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
      if (mine.length > 0) return mine;
    }
    await sleep(150);
  }
  return [];
}

/** 发一句话并等回复，返回那条回复的 usage.cost */
async function ask(chatId, text) {
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text }) });
  const mine = await waitRound(chatId, r.body.roundToken);
  const reply = mine.find((m) => m.kind === 'text');
  return reply?.usage?.cost ?? null;
}

const ledgerRows = () => {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  try {
    return db
      .prepare('SELECT id, model_id, tokens_in, cost, price_in_snapshot, price_stamped, tier_min_tokens FROM cost_ledger ORDER BY id ASC')
      .all();
  } finally {
    db.close();
  }
};

const nearly = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) < tol;

try {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  FAKE_PORT = fake.address().port;
  const ready = await startServer();
  ok('服务起来（schema 15）', ready?.schema?.version === 15, JSON.stringify(ready?.schema?.version));

  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

  const prov = await api('/api/providers', {
    method: 'POST',
    ...json({ label: '假端点（分档）', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body.id;

  // 每个 model 一个 agent + 一个私聊
  const chatOf = {};
  for (const modelId of Object.keys(USAGE)) {
    const ag = await api('/api/agents', {
      method: 'POST',
      ...json({ name: `分档${modelId}`, handle: uniqueHandle('tier'), persona: '短答。', provider_id: pid, model_id: modelId }),
    });
    const chat = await api('/api/chats', { method: 'POST', ...json({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off' } }) });
    chatOf[modelId] = chat.body.id;
  }
  ok('建好 5 个 agent 与私聊', Object.keys(chatOf).length === 5);

  // 基础价：in=1 / out=2；m-cached 多一个缓存价 0.5（用来验「档内 NULL 回落基础缓存价」）
  for (const modelId of Object.keys(USAGE)) {
    await api('/api/prices', {
      method: 'PUT',
      ...json({
        provider_id: pid,
        model_id: modelId,
        price_in: 1,
        price_out: 2,
        ...(modelId === 'm-cached' ? { price_cached: 0.5 } : {}),
      }),
    });
  }

  // ---------------------------------------------------------------- ① 无档 = 旧行为
  console.log('\n--- ① 无档时行为与 v1.5.1 一致 ---');
  const cPlain = await ask(chatOf['m-plain'], '没档的模型，说一句。');
  ok('无档模型按基础价算准（1000 in × 1 + 500 out × 2）', nearly(cPlain, (1000 * 1 + 500 * 2) / 1e6), `cost=${cPlain}`);

  // ---------------------------------------------------------------- ②③④ 档位命中
  console.log('\n--- ② 边界与多档 ---');
  await api('/api/prices', {
    method: 'PUT',
    ...json({
      provider_id: pid,
      model_id: 'm-exact',
      price_in: 1,
      price_out: 2,
      tiers: [
        { minTokensIn: 32000, priceIn: 10 },
        { minTokensIn: 128000, priceIn: 100 },
      ],
    }),
  });
  for (const modelId of ['m-hit', 'm-hit2']) {
    await api('/api/prices', {
      method: 'PUT',
      ...json({
        provider_id: pid,
        model_id: modelId,
        price_in: 1,
        price_out: 2,
        tiers: [
          { minTokensIn: 32000, priceIn: 10 },
          { minTokensIn: 128000, priceIn: 100 },
        ],
      }),
    });
  }

  const cExact = await ask(chatOf['m-exact'], '刚好 32000。');
  ok('★ 恰等于阈值 → 命中档（含等号）', nearly(cExact, (32000 * 10 + 500 * 2) / 1e6), `cost=${cExact}`);

  const cHit = await ask(chatOf['m-hit'], '40000。');
  ok('40000 → 命中 32K 档', nearly(cHit, (40000 * 10 + 500 * 2) / 1e6), `cost=${cHit}`);
  ok('★ 档内 price_out 没填 → 回落基础价 out=2（不是 0）', nearly(cHit, (40000 * 10 + 500 * 2) / 1e6), `cost=${cHit}`);

  const cHit2 = await ask(chatOf['m-hit2'], '200000。');
  ok('★ 多档取最大命中：200000 → 128K 档（不是 32K）', nearly(cHit2, (200000 * 100 + 500 * 2) / 1e6), `cost=${cHit2}`);

  // ---------------------------------------------------------------- ⑤ 缓存按总输入命中
  console.log('\n--- ⑤ 缓存命中仍按总输入命中档 ---');
  await api('/api/prices', {
    method: 'PUT',
    ...json({
      provider_id: pid,
      model_id: 'm-cached',
      price_in: 1,
      price_out: 2,
      price_cached: 0.5,
      tiers: [{ minTokensIn: 32000, priceIn: 10 }],
    }),
  });
  const cCached = await ask(chatOf['m-cached'], '40000 里 20000 命中缓存。');
  // 总 40000 命中 32K 档（in=10）；缓存 20000 走**回落的基础缓存价** 0.5
  ok(
    '★ cached=20000 仍按总输入命中档；档内 cached 未填 → 回落基础缓存价',
    nearly(cCached, (20000 * 10 + 20000 * 0.5 + 500 * 2) / 1e6),
    `cost=${cCached}`,
  );

  // ---------------------------------------------------------------- ⑥⑦ 账本快照
  console.log('\n--- ⑥ 账本快照 ---');
  const rows = ledgerRows();
  const hitRow = rows.find((r) => r.model_id === 'm-hit' && r.tokens_in === 40000);
  ok('★ 命中档时记 tier_min_tokens 与档价', Number(hitRow?.tier_min_tokens) === 32000 && Number(hitRow?.price_in_snapshot) === 10, JSON.stringify(hitRow));
  const plainRow = rows.find((r) => r.model_id === 'm-plain');
  ok(
    '★ 没命中档（基础价）时 tier_min_tokens 为 NULL 且 price_stamped=1',
    plainRow && plainRow.tier_min_tokens == null && Number(plainRow.price_stamped) === 1,
    JSON.stringify(plainRow),
  );

  // 老账（升级前写入）不该被回填
  const wdb = new DatabaseSync(path.join(DATA, 'app.db'));
  wdb
    .prepare('INSERT INTO cost_ledger (at,kind,provider_id,model_id,tokens_in,tokens_out,cost,detail) VALUES (?,?,?,?,?,?,?,?)')
    .run(Date.now(), 'chat', pid, 'm-hit', 40000, 500, 0.4, 'legacy-row');
  wdb.close();
  const legacy = ledgerRows().find((r) => r.tokens_in === 40000 && Number(r.price_stamped) === 0);
  ok('★ 老账 price_stamped=0 且 tier_min_tokens 为 NULL（不回填）', !!legacy && legacy.tier_min_tokens == null, JSON.stringify(legacy));
  ok('老账的 cost 一个数没动', nearly(Number(legacy?.cost), 0.4), String(legacy?.cost));

  // 改档价 → 历史账不变
  const before = ledgerRows().find((r) => r.model_id === 'm-hit2');
  await api('/api/prices', {
    method: 'PUT',
    ...json({
      provider_id: pid,
      model_id: 'm-hit2',
      price_in: 1,
      price_out: 2,
      tiers: [
        { minTokensIn: 32000, priceIn: 999 },
        { minTokensIn: 128000, priceIn: 999 },
      ],
    }),
  });
  const after = ledgerRows().find((r) => r.id === before.id);
  ok('★ 改档价后历史账不变', nearly(Number(after.cost), Number(before.cost)), `${before.cost} → ${after.cost}`);

  // ---------------------------------------------------------------- ⑧ tiers 三态
  console.log('\n--- ⑦ tiers 三态 ---');
  const pricesOf = async (modelId) => (await api(`/api/prices?model=${modelId}`)).body.prices.find((p) => p.model_id === modelId);
  const tiersOf = async (modelId) => (await pricesOf(modelId))?.tiers ?? [];

  const before13 = (await tiersOf('m-hit')).length;
  await api('/api/prices', { method: 'PUT', ...json({ provider_id: pid, model_id: 'm-hit', price_in: 3, price_out: 4 }) });
  ok('★ 只改基础价（不带 tiers）→ 档位一把不丢', (await tiersOf('m-hit')).length === before13, `${before13} 把`);
  ok('改基础价后基础价确实变了', (await pricesOf('m-hit'))?.price_in === 3);

  await api('/api/prices', { method: 'PUT', ...json({ provider_id: pid, model_id: 'm-hit', price_in: 3, price_out: 4, tiers: [] }) });
  ok('★ tiers: [] → 清空', (await tiersOf('m-hit')).length === 0);

  await api('/api/prices', {
    method: 'PUT',
    ...json({ provider_id: pid, model_id: 'm-hit', price_in: 3, price_out: 4, tiers: [{ minTokensIn: 50000, priceIn: 7 }] }),
  });
  const replaced = await tiersOf('m-hit');
  ok('★ 整组替换：给一档就只剩一档', replaced.length === 1 && replaced[0].minTokensIn === 50000, JSON.stringify(replaced));

  // ---------------------------------------------------------------- ⑨ 值域
  console.log('\n--- ⑧ 值域校验 ---');
  const dup = await api('/api/prices', {
    method: 'PUT',
    ...json({
      provider_id: pid,
      model_id: 'm-hit',
      price_in: 3,
      price_out: 4,
      tiers: [
        { minTokensIn: 1000, priceIn: 2 },
        { minTokensIn: 1000, priceIn: 3 },
      ],
    }),
  });
  ok('★ 重复阈值 → 400 且指出哪一档', dup.status === 400 && dup.body?.error === 'TIERS_INVALID' && dup.body?.details?.[0]?.index === 1, JSON.stringify(dup.body).slice(0, 160));

  const negs = await Promise.all(
    ['priceIn', 'priceOut', 'priceCached', 'priceCacheWrite'].map((field, i) =>
      api('/api/prices', {
        method: 'PUT',
        ...json({
          provider_id: pid,
          model_id: 'm-hit',
          price_in: 3,
          price_out: 4,
          tiers: [{ minTokensIn: 1000 + i, priceIn: 2, [field]: -1 }],
        }),
      }),
    ),
  );
  ok('★ 四个价字段任一为负 → 400', negs.every((r) => r.status === 400), JSON.stringify(negs.map((r) => r.status)));

  const free = await api('/api/prices', {
    method: 'PUT',
    ...json({ provider_id: pid, model_id: 'm-hit', price_in: 3, price_out: 4, tiers: [{ minTokensIn: 9000, priceIn: 0 }] }),
  });
  ok('★ price_in=0 放行（免费档是合法配置）', free.status === 200 && (await tiersOf('m-hit'))[0]?.priceIn === 0, JSON.stringify(free.body).slice(0, 120));

  // ---------------------------------------------------------------- ⑩ 级联删
  console.log('\n--- ⑨ 删模型 → 档位级联删 ---');
  await api(`/api/prices/${pid}/${'m-exact'}`, { method: 'DELETE' });
  const gone = (await api('/api/prices?model=m-exact')).body.prices.length;
  const wdb2 = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  const leftover = wdb2.prepare('SELECT COUNT(*) AS n FROM model_price_tiers t LEFT JOIN models m ON m.id = t.model_pk WHERE m.id IS NULL').get();
  wdb2.close();
  ok('删模型后价目行没了', gone === 0);
  ok('★ 档位被级联删（没有孤儿档）', Number(leftover.n) === 0, JSON.stringify(leftover));

  // ---------------------------------------------------------------- ⑩ 聚合面板
  console.log('\n--- ⑩ 成本面板字段 ---');
  const summary = (await api('/api/cost?days=30')).body;
  const byModel = (summary.byModel ?? []).find((m) => m.modelId === 'm-hit2');
  ok('★ 面板 currentPrice 用基础价（不是档价）', byModel?.currentPrice?.in === 1, JSON.stringify(byModel?.currentPrice));
  ok('★ 有分档的模型被标出来（hasTiers）', byModel?.hasTiers === true, String(byModel?.hasTiers));

  // ---------------------------------------------------------------- ⑪ 迁移
  console.log('\n--- ⑪ 迁移与重启 ---');
  const beforeRestart = (await tiersOf('m-hit2')).length;
  await stopServer();
  const again = await startServer();
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  ok('重启后 schema 仍是 15', again?.schema?.version === 15, JSON.stringify(again?.schema?.version));
  ok('★ 重启后档位还在（只建表不重建数据）', (await tiersOf('m-hit2')).length === beforeRestart, `${beforeRestart} 把`);
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  await stopServer();
  await new Promise((r) => fake.close(r));
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n分档计价：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
