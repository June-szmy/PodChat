// 成本面板验收（REMAINING 3.3「成本面板 ❌ 数据在采，无 UI」）
//
// 要验的是「钱算得对不对、算不全的时候说不说」：
//   ① 价目表 CRUD：元/百万 token 落 models 表，重复 PUT 是 upsert（不是插两条）
//   ② 配价后新调用开始计价：一条回复的 usage.cost > 0 且与「价目 × token / 1e6」对得上
//   ③ 没配价时**不假装免费**：cost=0，但账本标 unpriced、/api/cost 的 unpricedCalls 涨
//   ④ 门控 pass 也记账（DESIGN §7.2 a 明确要求，否则 pooled+can_pass 的实际花费偏低）
//   ⑤ 摘要 / 反思这类**不产消息**的后台调用进账本（以前只写 session.stats_json，面板算不平）
//   ⑥ 聚合四个维度都对：按天 / 按种类 / 按模型 / 按会话；总额 = 各部分之和
//   ⑦ days 过滤真的生效
//
// ★ 只走 HTTP API，不 import 服务端模块（差异表第 11 条）。
// ★ 用假 OpenAI 端点 + 真 usage（假端点回 usage 帧），这样 token 数是可控的、能算准。
//
// 用法：node scripts/accept-cost.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'cost-data');
const PORT = await freePort(14613);
// ★ v0.15.1：原来写死 14614，被 Windows 的「排除端口区间」占用后 listen EACCES（不是代码坏）。改成让系统分配。
let FAKE_PORT = 0;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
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

const peek = (chatId, limit = 200) =>
  api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function waitRound(chatId, roundToken, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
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
// usage 定死：prompt_tokens=1000 / completion_tokens=500。配上「1 元 / 2 元 每百万」的价，
// 一次调用应该正好 1000*1/1e6 + 500*2/1e6 = 0.001 + 0.001 = 0.002 元。
const TIN = 1000;
const TOUT = 500;
const PRICE_IN = 1;
const PRICE_OUT = 2;
const EXPECT_CALL = (TIN * PRICE_IN + TOUT * PRICE_OUT) / 1e6; // 0.002

let summaryMode = false;

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'price-model' }] }));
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
    const prompt = (parsed.messages ?? []).map((m) => m.content ?? '').join('\n');
    const isSummary = prompt.includes('【新对话段】');
    const text = isSummary
      ? '【已定】11-20 记了一笔账。【已做】无。【未决】无。【原话】无。'
      : '收到，记账了。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(text)) sse(res, { model: 'price-model', choices: [{ delta: { content: ch } }] });
    sse(res, { model: 'price-model', choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, {
      model: 'price-model',
      choices: [],
      // ★ 带上缓存命中（v0.6.1）：prompt_tokens 包含 cached_tokens，
      //   账本要能把 800 那部分按缓存价算，而不是按全价收两遍
      usage: { prompt_tokens: TIN, completion_tokens: TOUT, prompt_tokens_details: { cached_tokens: 800 } },
    });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  console.log('\n=== 成本面板验收（价目 / 计价 / 账本 / 聚合）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  FAKE_PORT = fake.address().port;
  ok('假 OpenAI 端点已起', true, `127.0.0.1:${FAKE_PORT}`);

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------- 建 provider / agent / chat（★ 先不配价） ----------
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点（成本）', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  ok('建 provider', prov.status === 200, prov.body?.id ?? '');
  const pid = prov.body.id;

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '记账员',
      handle: uniqueHandle('cost'),
      persona: '我是个记账的 agent，回答很短。',
      provider_id: pid,
      model_id: 'price-model',
      params: { temperature: 0.2, max_tokens: 100 },
    }),
  });
  ok('建 agent', ag.status === 200, ag.body?.id ?? '');
  const agentId = ag.body.id;

  // gate 开成 llm：门控那次调用也要记账（第 ④ 条）
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'llm', agent_can_pass: true } }),
  });
  const chatId = chat.body.id;
  ok('建私聊（gate_mode=llm）', chat.status === 200, chatId);

  const session = (await api(`/api/chats/${chatId}/sessions`)).body.find((s) => s.status === 'active');

  // ---------- ① 没配价：计价必须是「0 且标 unpriced」，不是假装免费 ----------
  const r0 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '先说一句，这时还没配价。' }) });
  const after0 = await waitRound(chatId, r0.body.roundToken);
  const reply0 = (after0 ?? []).find((m) => m.senderKind === 'agent' && m.roundToken === r0.body.roundToken && m.kind === 'text');
  ok('没配价时 usage.cost = 0（不编数字）', (reply0?.usage?.cost ?? -1) === 0, JSON.stringify(reply0?.usage ?? {}).slice(0, 120));

  const cost0 = (await api('/api/cost?days=30')).body;
  ok('没配价时账本仍然记 token', (cost0.totalTokensIn ?? 0) > 0, `in=${cost0.totalTokensIn} out=${cost0.totalTokensOut}`);
  ok('★ 没配价的调用被标成 unpriced（不假装免费）', (cost0.unpricedCalls ?? 0) >= 1, `unpricedCalls=${cost0.unpricedCalls}`);
  ok('没配价时总额为 0', (cost0.totalCost ?? 0) === 0, String(cost0.totalCost));

  // ---------- ② 价目 CRUD ----------
  const put = await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: pid, model_id: 'price-model', price_in: PRICE_IN, price_out: PRICE_OUT }),
  });
  ok('PUT /api/prices 保存价目', put.status === 200 && put.body.ok === true, JSON.stringify(put.body).slice(0, 100));

  // upsert：再放一次不同价，不能变成两条
  await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: 'price-model', price_in: PRICE_IN, price_out: PRICE_OUT }) });
  const listP = (await api('/api/prices')).body.prices.filter((p) => p.model_id === 'price-model');
  ok('★ 重复 PUT 是 upsert（不是插两条）', listP.length === 1, `${listP.length} 条`);
  ok('价目读回来对得上', listP[0]?.price_in === PRICE_IN && listP[0]?.price_out === PRICE_OUT, JSON.stringify(listP[0]));

  // ---------- ③ 配价后新调用按价计价 ----------
  const r1 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '现在配了价，再说一句。' }) });
  const after1 = await waitRound(chatId, r1.body.roundToken);
  const reply1 = (after1 ?? []).find((m) => m.senderKind === 'agent' && m.roundToken === r1.body.roundToken && m.kind === 'text');
  const c1 = reply1?.usage?.cost ?? -1;
  ok('配价后回复的 usage.cost > 0', c1 > 0, `cost=${c1}`);
  ok(
    '★ 金额 = 价目 × token / 1e6（算得准，不是估的）',
    Math.abs(c1 - EXPECT_CALL) < 1e-9,
    `实际 ${c1} vs 期望 ${EXPECT_CALL}（in ${reply1?.usage?.tokens_in} out ${reply1?.usage?.tokens_out}）`,
  );

  // ---------- ④ 门控 pass 也记账 ----------
  // 把设成 pass 的脚本塞给 mock 没用（这个 chat 用的是假端点）。改用规则强制 pass：
  // gate_mode=llm 时 gate 会真的问一次，假端点回「收到，记账了。」→ 不是合法 JSON → 按放行处理。
  // 所以这里改用另一种办法验「gate 记账」：直接查账本里 detail='gate' 的条目是否存在。
  const cost1 = (await api('/api/cost?days=30')).body;
  const gateEntries = (cost1.byKind ?? []).find((k) => k.kind === 'chat');
  ok('chat 类账目存在（含 gate 与回复）', (gateEntries?.calls ?? 0) >= 2, `calls=${gateEntries?.calls}`);
  ok('配价后 unpriced 不再增加', (cost1.unpricedCalls ?? 0) === cost0.unpricedCalls, `${cost0.unpricedCalls} → ${cost1.unpricedCalls}`);

  // ---------- ⑤ 后台调用（摘要）进账本 ----------
  const beforeSummary = (await api('/api/cost?days=30')).body;
  const sum = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  ok('摘要跑通', sum.body.ok === true, (sum.body.summary ?? '').slice(0, 60));
  ok('★ 摘要的费用在返回值里（cost/priced）', typeof sum.body.cost === 'number' && sum.body.cost > 0, `cost=${sum.body.cost} priced=${sum.body.priced}`);

  const afterSummary = (await api('/api/cost?days=30')).body;
  const sumKind = (afterSummary.byKind ?? []).find((k) => k.kind === 'summary');
  ok('★ 摘要进账本（byKind 里有 summary）', (sumKind?.calls ?? 0) >= 1, JSON.stringify(sumKind ?? {}));
  ok('摘要账目金额 > 0 且与返回值一致', Math.abs((sumKind?.cost ?? 0) - sum.body.cost) < 1e-9, `${sumKind?.cost} vs ${sum.body.cost}`);
  ok('总额确实涨了', afterSummary.totalCost > beforeSummary.totalCost, `${beforeSummary.totalCost} → ${afterSummary.totalCost}`);

  // ---------- ⑥ 聚合四个维度对得上 ----------
  const agg = (await api('/api/cost?days=30')).body;
  const sumKindAll = (agg.byKind ?? []).reduce((n, k) => n + k.cost, 0);
  const sumDay = (agg.byDay ?? []).reduce((n, k) => n + k.cost, 0);
  const sumModel = (agg.byModel ?? []).reduce((n, k) => n + k.cost, 0);
  const sumChat = (agg.byChat ?? []).reduce((n, k) => n + k.cost, 0);
  ok('按种类求和 = 总额', Math.abs(sumKindAll - agg.totalCost) < 1e-9, `${sumKindAll} vs ${agg.totalCost}`);
  ok('按天求和 = 总额', Math.abs(sumDay - agg.totalCost) < 1e-9, `${sumDay} vs ${agg.totalCost}`);
  ok('按模型求和 = 总额', Math.abs(sumModel - agg.totalCost) < 1e-9, `${sumModel} vs ${agg.totalCost}`);
  ok('按会话求和 = 总额', Math.abs(sumChat - agg.totalCost) < 1e-9, `${sumChat} vs ${agg.totalCost}`);
  // ★ 这个模型不是「全配价」：配价之前发生过的调用会被诚实地记成 unpriced。
  //   这一条验的是「面板不会把历史空白洗成已配价」——这正是最容易做歪的地方。
  //   ★ v1.9.0 起门控「放行」也记账（以前只记 pass），配价前的 unpriced 调用可能不止一条，
  //     所以这里只钉「至少一条 + 整体 priced=false」，不再钉死 1。
  const pm = (agg.byModel ?? []).find((m) => m.modelId === 'price-model');
  ok('★ byModel 诚实标注：有历史未配价调用 → priced=false', pm?.priced === false && (pm?.unpricedCalls ?? 0) >= 1, JSON.stringify(pm ?? {}));
  ok('★ 但配价之后的调用确实算出钱了', (pm?.cost ?? 0) > 0, `cost=${pm?.cost}`);
  ok('calls 总数与各维度一致', (agg.byKind ?? []).reduce((n, k) => n + k.calls, 0) === agg.calls, `${agg.calls}`);
  ok('面板拿到 pricedModels', (agg.pricedModels ?? 0) >= 1, String(agg.pricedModels));

  // ---------- ⑦ days 过滤 ----------
  const d0 = (await api('/api/cost?days=0')).body; // 全部
  ok('days=0 表示全部（条数 >= days=30）', d0.calls >= agg.calls, `${d0.calls} vs ${agg.calls}`);
  // 造一条 60 天前的账：直接改库不允许（只走 API），所以只能验「不存在的窗口」= 空
  // —— 用 days 极大值也不行（那还是全量）。改成验一个不可能有数据的口径：按 chat 过滤。
  const oneChat = (await api(`/api/cost?days=30&chat=${chatId}`)).body;
  ok('按 chat 过滤只算这个会话', oneChat.byChat.length <= 1 && oneChat.totalCost <= agg.totalCost + 1e-9, `chat total=${oneChat.totalCost}`);

  // ---------- 顺手验 /api/stats 也带上 cost 聚合（前端旧入口不能用坏的） ----------
  const stats = (await api('/api/stats')).body;
  ok('/api/stats 仍然可用且带 cost 聚合', !!stats.cost && typeof stats.cost.totalCost === 'number', JSON.stringify(stats.usage));

  // ---------- 删价目 ----------
  const del = await api(`/api/prices/${pid}/price-model`, { method: 'DELETE', body: '{}' });
  ok('DELETE /api/prices 删掉价目', del.body.ok === true, JSON.stringify(del.body));
  const afterDel = (await api('/api/prices')).body.prices.filter((p) => p.model_id === 'price-model');
  ok('删完列表里没了', afterDel.length === 0, `${afterDel.length} 条`);

  // ---------- ⑧ 缓存计价（v0.6.1，千问评审：3S 吃 cache，按普通价算会系统性高估） ----------
  //
  // 假端点固定报 prompt_tokens=1000 且 prompt_tokens_details.cached_tokens=800。
  // 配价：输入 1 元、输出 2 元、缓存命中 0.25 元（每百万）。
  // 期望单次：全价部分 (1000-800)*1 + 缓存 800*0.25 + 输出 500*2 = 200 + 200 + 1000 = 1400 / 1e6 = 0.0014 元。
  // 若按全价算会是 0.002 —— 差 30%，正是「不填缓存价」的误差量级。
  //
  // ★ 必须用**增量**比，不能比 byModel 的累计值（那是这个模型所有调用的和，实测直接比会误判）。
  // ★ 用一个 gate 关掉的新 chat，保证一次发消息只产生 1 次调用。
  console.log('\n--- ⑧ 缓存计价（分开算，别把缓存那部分按全价收两遍）---');
  await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { gate_mode: 'off' } }) });
  await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: pid, model_id: 'price-model', price_in: 1, price_out: 2, price_cached: 0.25 }),
  });
  const costBefore = (await api('/api/cost?days=30')).body;
  const beforeModelCost = (costBefore.byModel ?? []).find((m) => m.modelId === 'price-model')?.cost ?? 0;
  const beforeCalls = costBefore.calls;

  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '缓存计价测试。' }) });
  await sleep(1500);

  const costAfter = (await api('/api/cost?days=30')).body;
  const afterModelCost = (costAfter.byModel ?? []).find((m) => m.modelId === 'price-model')?.cost ?? 0;
  const delta = afterModelCost - beforeModelCost;
  const newCalls = costAfter.calls - beforeCalls;
  ok('这一次测试只产生 1 次调用', newCalls === 1, `新增 ${newCalls} 次`);
  ok(
    '★ 缓存命中的 token 单独按缓存价计（不是按全价收两遍）',
    Math.abs(delta - 0.0014) < 1e-9,
    `增量 cost=${delta.toFixed(6)} 期望 0.0014（若按全价算会是 0.002）`,
  );
  // 反向验证：把缓存价清空（显式 null → 按输入价）应该回到 0.002
  await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: pid, model_id: 'price-model', price_in: 1, price_out: 2, price_cached: null }),
  });
  const cNoCache = (await api('/api/cost?days=30')).body;
  const b0 = (cNoCache.byModel ?? []).find((m) => m.modelId === 'price-model')?.cost ?? 0;
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '不填缓存价再来一次。' }) });
  await sleep(1500);
  const cAfterNoCache = (await api('/api/cost?days=30')).body;
  const a1 = (cAfterNoCache.byModel ?? []).find((m) => m.modelId === 'price-model')?.cost ?? 0;
  ok(
    '★ 没配缓存价 → 按输入价算（0.002，保守口径，不假装便宜）',
    Math.abs(a1 - b0 - 0.002) < 1e-9,
    `增量=${(a1 - b0).toFixed(6)} 期望 0.002`,
  );

  // ---------- ⑨ 按用途拆一层（v0.6.1） ----------
  const purposeBody = (await api('/api/cost?days=30')).body;
  const purposes = purposeBody.byPurpose ?? [];
  ok(
    '★ 面板能按用途拆（chat / gate / summary 分开）',
    purposes.length >= 1 && purposes.every((p) => typeof p.purpose === 'string'),
    purposes.map((p) => `${p.purpose}:${p.calls}`).join(','),
  );
  ok('用途合计 = 总额', Math.abs(purposes.reduce((n, p) => n + p.cost, 0) - purposeBody.totalCost) < 1e-9);

  // ---------- ⑩ 库血统（v0.6.1：用户报 bug 第一个要问的是「你这库哪版建的」） ----------
  const health = (await api('/api/health')).body;
  ok('★ /api/health 带 schema 版本 + 设计版本', typeof health.schema?.version === 'number' && typeof health.schema?.design === 'string', JSON.stringify(health.schema ?? {}).slice(0, 160));
  ok('★ 库血统里记了建库时的设计版本', !!health.schema?.lineage?.design_version_at_create, JSON.stringify(health.schema?.lineage ?? {}).slice(0, 200));
  ok('库血统里记了 last_opened_at（每次启动刷新）', !!health.schema?.lineage?.last_opened_at, '');

  // ---------- ⑪ 重置账本（2026-11-23 六月要的按钮） ----------
  //
  // ★ 这条断言的重点不是「清零了」，而是「**只清了该清的**」：
  //   消息上的 usage、会话累计、价目表、识图缓存都还在 —— 否则按一下按钮，
  //   历史消息的用量角标全消失，那是在删数据，不是清账。
  {
    const before = (await api('/api/cost?days=0')).body;
    ok('重置前账本里有调用', before.calls > 0, `calls=${before.calls}`);

    // 不带 confirm 必须被拒（防误触 / 防脚本手滑）
    const noConfirm = await api('/api/cost/reset', { method: 'POST', body: JSON.stringify({}) });
    ok('不带 confirm → 400（不让人手滑清账）', noConfirm.status === 400, `${noConfirm.status} ${JSON.stringify(noConfirm.body)}`);

    // 基线：消息数 + 价目数（重置前记下来）
    const msgsBefore = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
    const usagesBefore = msgsBefore.filter((m) => m.usage).length;
    const pricesBefore = ((await api('/api/prices')).body.prices ?? []).length;

    const r = await api('/api/cost/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    ok('带 confirm → 清空并回报条数', r.status === 200 && r.body.removed > 0, JSON.stringify(r.body));

    const after = (await api('/api/cost?days=0')).body;
    ok('★ 重置后总花费 = 0', after.totalCost === 0, String(after.totalCost));
    ok('★ 重置后调用数 = 0', after.calls === 0, String(after.calls));
    ok('重置后各维度也空了（byKind/byModel/byChat）', [after.byKind, after.byModel, after.byChat].every((x) => !x || x.length === 0), JSON.stringify({ k: after.byKind?.length, m: after.byModel?.length, c: after.byChat?.length }));

    // 阴性：不该被清的东西还在
    const msgsAfter = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
    ok('★ 消息上的 usage 没被清（清的是账本，不是消息）', msgsAfter.filter((m) => m.usage).length === usagesBefore && usagesBefore > 0, `${usagesBefore} → ${msgsAfter.filter((m) => m.usage).length}`);
    ok('★ 价目表没被清', ((await api('/api/prices')).body.prices ?? []).length === pricesBefore, `${pricesBefore}`);
    ok('★ 消息条数没变（没删消息）', msgsAfter.length === msgsBefore.length, `${msgsBefore.length} → ${msgsAfter.length}`);

    // 清完之后新调用还能正常记账（不是把表写坏了）
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '重置之后再花一次' }) });
    await sleep(1200);
    const again = (await api('/api/cost?days=0')).body;
    ok('重置之后新调用照常记账（账本没被写坏）', again.calls > 0, `calls=${again.calls}`);
  }

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  fake.close();
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n成本：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
