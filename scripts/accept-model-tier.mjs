// 模型档位验收（v0.19.0：房间档）
//
// 核心思路：假 OpenAI 端点**录下每次请求的 model**，再按「门控 / 摘要 / 正文」分类。
// 只断言返回值不够 —— 这功能最容易坏的地方是「界面上切了，请求还打主档」。
//
// 用法：node scripts/accept-model-tier.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'model-tier-data');
const PORT = await freePort(14741);
const BASE = `http://127.0.0.1:${PORT}`;

const P = 'tier-primary';
const A = 'tier-alt'; // supports_tools=0：用来验 no_tools 回退
const B = 'tier-alt2'; // 正常省电档
const U = 'tier-utility'; // 用途档（门控/摘要）
const D = 'tier-gone'; // 会 404 的模型（验轮级闩锁）
/** 用途档故障注入：'' | 'error' | 'auth' */
let utilityMode = '';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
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

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

const peek = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);
const getChatRow = (id) => api('/api/chats').then((r) => (r.body ?? []).find((c) => c.id === id));

async function waitRound(chatId, roundToken, timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent' && m.kind === 'text');
      if (mine.length > 0 && Date.now() - t0 > 500) return list;
    }
    await sleep(200);
  }
  return null;
}

// ---------------------------------------------------------------- 假 OpenAI 端点
let calls = []; // {model, kind, tools}
let chatSeq = 0; // ★ v1.8.1：刹车 1 修好后，固定回复会被当成「没新信息」掐断后续 speaker
function classify(text) {
  if (text.includes('你要不要说话') || text.includes('只输出 JSON：{"speak"')) return 'gate';
  if (text.includes('【已有摘要】') || text.includes('【新对话段】') || text.includes('把【已有摘要】')) return 'summary';
  return 'chat';
}
function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [P, A, B].map((id) => ({ id })) }));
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
    const text = (parsed.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n');
    const kind = classify(text);
    calls.push({ model: parsed.model, kind, tools: Array.isArray(parsed.tools) ? parsed.tools.length : 0, reasoning: parsed.reasoning_effort ?? null });
    // 用途档故障注入 / 404 模型
    if (parsed.model === U && utilityMode === 'auth') {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'bad key' } }));
      return;
    }
    if (parsed.model === U && utilityMode === 'error') {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'boom' } }));
      return;
    }
    if (parsed.model === D) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'model not found' } }));
      return;
    }
    const MT_LINES = [
      '今天先核对模型档位与省电档的差别。',
      '换个话题，晚饭想吃热汤面。',
      '这段代码的边界条件还得再看一遍。',
      '窗外下雨了，适合把日志翻一翻。',
      '刚才那条结论我保留意见。',
      '把验收数字对一遍再收工。',
      '这个接口的错误码需要重新编号。',
      '明天再跑一次全量套件。',
    ];
    const out =
      kind === 'gate'
        ? text.includes('别说话')
          ? '{"speak":false,"reason":"不想说"}'
          : '{"speak":true,"reason":"想说"}'
        : kind === 'summary'
          ? '【已定】11-23 测了模型档位。【已做】无。【未决】无。【原话】无。'
          : MT_LINES[chatSeq++ % MT_LINES.length];
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(out)) sse(res, { model: parsed.model, choices: [{ delta: { content: ch } }] });
    sse(res, { model: parsed.model, choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: parsed.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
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
  }, 40000);
}

function db() {
  return new DatabaseSync(path.join(DATA, 'app.db'));
}
function setSetting(key, value) {
  const d = db();
  d.prepare('INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES (?,?,NULL)').run(key, value);
  d.close();
}
function getSetting(key) {
  const d = db();
  const row = d.prepare('SELECT value_plain FROM settings WHERE key=?').get(key);
  d.close();
  return row?.value_plain ?? null;
}

let srv;
async function restart() {
  srv.child.kill('SIGTERM');
  await sleep(600);
  srv = startServer();
  await waitReady();
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
}

async function main() {
  console.log('\n=== 模型档位（v0.19.0 房间档）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = fake.address().port;
  ok('假 OpenAI 端点已起', true, `127.0.0.1:${fakePort}`);

  srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    process.exit(1);
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- ① 建 provider / 模型 / agent / 群
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '档位假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  ok('建 provider', prov.status === 200 && !!pid, String(pid ?? prov.body?.error));

  for (const m of [P, A, B, U, D]) {
    await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: m, price_in: 1, price_out: 2 }) });
  }
  // A 不支持工具（验 no_tools 回退）；B 窗口比主档小（验警告）；U 是用途档；D 专门 404
  {
    const d = db();
    d.prepare('UPDATE models SET supports_tools=0 WHERE provider_id=? AND model_id=?').run(pid, A);
    d.prepare('UPDATE models SET supports_tools=1, context_window=32000 WHERE provider_id=? AND model_id=?').run(pid, B);
    d.prepare('UPDATE models SET supports_tools=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, P);
    d.prepare('UPDATE models SET supports_tools=1, context_window=100000 WHERE provider_id=? AND model_id=?').run(pid, U);
    d.prepare('UPDATE models SET supports_tools=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, D);
    d.close();
  }

  const mkAgent = async (name, handle) =>
    api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name,
        handle,
        persona: `我是 ${name}，说话很短。`,
        provider_id: pid,
        model_id: P,
        params: { temperature: 0.2, max_tokens: 120, reasoning: 'xhigh' },
      }),
    });
  const ag1 = await mkAgent('档位甲', 'tier-a');
  const ag2 = await mkAgent('档位乙', 'tier-b');
  ok('建两个 agent（主档都 = P）', ag1.status === 200 && ag2.status === 200);
  const a1 = ag1.body.id;
  const a2 = ag2.body.id;

  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '档位测试群',
      members: [a1, a2],
      rules: { speak_policy: 'pooled', pool_size: 2, pool_mode: 'once', gate_mode: 'off', auto_continue: false },
    }),
  });
  const chatId = chat.body?.id;
  ok('建群', chat.status === 200 && !!chatId, String(chatId ?? chat.body?.error));

  const send = async (text, chat = chatId) => {
    const r = await api(`/api/chats/${chat}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    const list = await waitRound(chat, r.body.roundToken);
    return { token: r.body.roundToken, list: list ?? [] };
  };
  const replyOf = (list, token, agentId) =>
    list.find((m) => m.roundToken === token && m.senderKind === 'agent' && m.senderId === agentId && m.kind === 'text');
  const lastCall = (kind, model) => [...calls].reverse().find((c) => c.kind === kind && (!model || c.model === model));

  // ---------------------------------------------------------------- ② 默认主档
  calls = [];
  {
    const { token, list } = await send('默认这轮用主档。');
    const r1 = replyOf(list, token, a1);
    ok('默认：请求打到主档 P + 自定义思考值原样传下去', calls.filter((c) => c.kind === 'chat').every((c) => c.model === P && c.reasoning === 'xhigh'), JSON.stringify(calls));
    ok('默认：消息体不写 tier（正常态无痕）', r1?.body?.tier === undefined, JSON.stringify(r1?.body?.tier ?? null));
  }

  // ---------------------------------------------------------------- ③ 保存省电档
  {
    const bad = await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: 'nope', model_id: B } } }),
    });
    ok('省电档 provider 不一致 → 400', bad.status === 400, JSON.stringify(bad.body).slice(0, 100));

    const unknown = await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: 'not-a-model' } } }),
    });
    ok('不在已拉取列表的模型 → 400', unknown.status === 400, JSON.stringify(unknown.body).slice(0, 100));

    /**
     * ★★ v0.21.9：这条**反转**了 —— 以前「省电档 = 主档」是 400，现在允许（只给 warning）。
     *   理由见 DESIGN-v0.21.9 §7.2：那条限制从来没进过设计稿，是实现时顺手加的闸，
     *   而它堵掉的正是「同一模型只降思考强度」这个最干净的省电路径。
     */
    const same = await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: P, reasoning: 'low' } } }),
    });
    ok('★★ 省电档 = 主档 → 200（允许，不再是 400）', same.status === 200 && same.body?.ok === true, JSON.stringify(same.body).slice(0, 140));
    ok('★★ 同模型 + 思考不同 → 不报 same_model_same_reasoning', !(same.body?.warnings ?? []).some((w) => w.code === 'same_model_same_reasoning'), JSON.stringify(same.body?.warnings));
    {
      const back = await api('/api/model-tiers');
      ok('★★ 同模型省电档读得回来（含 reasoning）', back.body?.alt_models?.[a1]?.model_id === P && back.body?.alt_models?.[a1]?.reasoning === 'low', JSON.stringify(back.body?.alt_models?.[a1]));
    }
    {
      // 同模型 + 同思考 → 200 但给 warning（a1 的主档思考是 xhigh）
      const dup = await api('/api/model-tiers', {
        method: 'PUT',
        body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: P, reasoning: 'xhigh' } } }),
      });
      ok('★ 同模型 + 同思考 → 200 且给 same_model_same_reasoning 警告', dup.status === 200 && (dup.body?.warnings ?? []).some((w) => w.code === 'same_model_same_reasoning'), JSON.stringify(dup.body).slice(0, 160));
    }
    {
      // 归一化：主档留空 + 省电档 off → 也算同思考
      await api(`/api/agents/${a1}`, { method: 'PUT', body: JSON.stringify({ params: { temperature: 0.8, max_tokens: 512 } }) });
      const off = await api('/api/model-tiers', {
        method: 'PUT',
        body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: P, reasoning: 'off' } } }),
      });
      ok('★★ 归一化：主档留空 + 省电档 off → 也算同思考（给 warning）', (off.body?.warnings ?? []).some((w) => w.code === 'same_model_same_reasoning'), JSON.stringify(off.body?.warnings));
    }
    {
      // 归一化反向：主档 high + 省电档留空 → 留空继承主档，也该报
      await api(`/api/agents/${a1}`, { method: 'PUT', body: JSON.stringify({ params: { temperature: 0.8, max_tokens: 512, reasoning: 'high' } }) });
      const inherit = await api('/api/model-tiers', {
        method: 'PUT',
        body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: P } } }),
      });
      ok('★★ 归一化：主档 high + 省电档留空（继承主档）→ 也报同思考', (inherit.body?.warnings ?? []).some((w) => w.code === 'same_model_same_reasoning'), JSON.stringify(inherit.body?.warnings));
    }
    /**
     * ★ 归一化那两条把 a1 的主档思考改成了 high —— 后面的「不夹带」断言依赖 xhigh，
     *   所以这里必须**改回去**（否则断言测的是错的前提，看着红其实是夹具脏了）。
     */
    await api(`/api/agents/${a1}`, { method: 'PUT', body: JSON.stringify({ params: { temperature: 0.2, max_tokens: 120, reasoning: 'xhigh' } }) });

    const aSave = await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: A } } }),
    });
    ok('保存省电档 A 成功', aSave.status === 200 && aSave.body?.ok === true, JSON.stringify(aSave.body).slice(0, 120));
    ok('★ 不支持工具的模型保存时给警告（不阻断）', (aSave.body?.warnings ?? []).some((w) => w.code === 'no_tools'), JSON.stringify(aSave.body?.warnings));

    const bSave = await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: B, reasoning: 'minimal' } } }),
    });
    ok('★ 窗口比主档小 → 保存时警告', (bSave.body?.warnings ?? []).some((w) => w.code === 'small_window'), JSON.stringify(bSave.body?.warnings));

    const view = await api('/api/model-tiers');
    ok('GET 能读回省电档（含省电档专属思考值）', view.body?.alt_models?.[a1]?.model_id === B && view.body?.alt_models?.[a1]?.reasoning === 'minimal', JSON.stringify(view.body?.alt_models?.[a1]));
    ok('GET 带每个 agent 的候选模型（UI 下拉用）', (view.body?.agents?.find((x) => x.id === a1)?.models ?? []).includes(B), JSON.stringify(view.body?.agents?.find((x) => x.id === a1)?.models));
  }

  // ---------------------------------------------------------------- ④ 房间切档
  {
    const put = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { model_tier: 'alt' } }) });
    ok('切房间档 → alt', put.status === 200 && put.body?.rules?.model_tier === 'alt', JSON.stringify(put.body?.rules?.model_tier));

    calls = [];
    const { token, list } = await send('省电档这轮用便宜模型。');
    const r1 = replyOf(list, token, a1);
    const r2 = replyOf(list, token, a2);
    ok('★ 配了省电档的 agent：请求打到 B + 用省电档的思考值', calls.some((c) => c.kind === 'chat' && c.model === B && c.reasoning === 'minimal'), JSON.stringify(calls));
    ok('★ 消息体写 tier=alt + 实际模型', r1?.body?.tier?.tier === 'alt' && r1?.body?.tier?.model === B, JSON.stringify(r1?.body?.tier));
    ok('★ 没配省电档的 agent：回落主档并留痕 no_alt', r2?.body?.tier?.fallback === 'no_alt' && r2?.usage?.model === P, JSON.stringify({ tier: r2?.body?.tier, model: r2?.usage?.model }));
    ok('没配省电档的请求确实打 P', calls.some((c) => c.kind === 'chat' && c.model === P), JSON.stringify(calls));
  }

  // ---------------------------------------------------------------- ⑤ no_tools 回退
  {
    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: A } } }) });
    calls = [];
    const { token, list } = await send('这一轮要读文件，工具必须还在。');
    const r1 = replyOf(list, token, a1);
    ok('★ 省电档不支持工具 → 请求回退主档 P（思考值也回主档的）', r1?.usage?.model === P && calls.some((c) => c.kind === 'chat' && c.model === P && c.reasoning === 'xhigh'), JSON.stringify({ model: r1?.usage?.model, calls }));
    ok('★ 回退原因写进 body.tier.fallback=no_tools', r1?.body?.tier?.fallback === 'no_tools', JSON.stringify(r1?.body?.tier));
    const chatCall = [...calls].reverse().find((c) => c.kind === 'chat');
    ok('★ 回退后请求体里真的带着 tools（不是只改了个字）', (chatCall?.tools ?? 0) > 0, `tools=${chatCall?.tools}`);
    /**
     * ★★ v0.21.9：折回主档时**不许夹带省电档的思考值**。
     *   这一条是「删守卫会击穿回退不夹带」的反证 —— 如果 `folded` 没置对，
     *   A 的思考值会跟到主档请求体里。
     */
    ok('★★ 折回主档不夹带省电档思考值（请求体是 xhigh，不是 A 的值）', chatCall?.reasoning === 'xhigh', `reasoning=${chatCall?.reasoning}`);
    ok('★★ 折回时 body.tier 不带 alt 的 reasoning（那会误导「这是省电档答的」）', !r1?.body?.tier?.reasoning, JSON.stringify(r1?.body?.tier));
  }

  // ---------------------------------------------------------------- ⑤b 同模型省电档：思考真的进请求体
  {
    await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: P, reasoning: 'low' } } }),
    });
    // 房间档切到 alt
    const chat3 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: '同模型省电群',
        members: [a1],
        rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', agent_can_pass: false, auto_continue: false, model_tier: 'alt' },
      }),
    });
    const c3 = chat3.body.id;
    calls = [];
    const { token, list } = await send('同模型省电档：思考应该真的降下来。', c3);
    const r1 = replyOf(list, token, a1);
    const chatCall = [...calls].reverse().find((c) => c.kind === 'chat');
    ok('★★ 同模型省电档：请求体 reasoning_effort = low（核心）', chatCall?.reasoning === 'low', `reasoning=${chatCall?.reasoning} calls=${JSON.stringify(calls)}`);
    ok('★★ 同模型省电档：模型确实是主档那个（P）', chatCall?.model === P, `model=${chatCall?.model}`);
    ok('★★ 同模型省电档：body.tier.tier = alt 且 tier.reasoning = low（气泡看得出降了没）', r1?.body?.tier?.tier === 'alt' && r1?.body?.tier?.reasoning === 'low', JSON.stringify(r1?.body?.tier));
    ok('★★ 同模型 alt 不写 runtime_fallback / latched（没有回退这回事）', !r1?.body?.tier?.runtime_fallback && !r1?.body?.tier?.latched, JSON.stringify(r1?.body?.tier));
  }

  // ---------------------------------------------------------------- ⑥ 门控 / 摘要也走房间档
  {
    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: B } } }) });
    const chat2 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: '门控档位群',
        members: [a1],
        rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'llm', agent_can_pass: true, auto_continue: false, model_tier: 'alt' },
      }),
    });
    const c2 = chat2.body.id;
    calls = [];
    await api(`/api/chats/${c2}/messages`, { method: 'POST', body: JSON.stringify({ text: '门控也用省电档。' }) });
    await waitFor(async () => calls.some((c) => c.kind === 'gate'), 20000);
    ok('★ 门控调用走省电档 B', calls.filter((c) => c.kind === 'gate').every((c) => c.model === B), JSON.stringify(calls.filter((c) => c.kind === 'gate')));

    const sess = (await api(`/api/chats/${c2}/sessions`)).body.find((s) => s.status === 'active');
    calls = [];
    const sum = await api(`/api/sessions/${sess.id}/summarize`, { method: 'POST', body: '{}' });
    ok('摘要跑通', sum.body?.ok === true, String(sum.body?.error ?? '').slice(0, 80));
    ok('★ 摘要也走省电档 B', calls.filter((c) => c.kind === 'summary').every((c) => c.model === B), JSON.stringify(calls.filter((c) => c.kind === 'summary')));
  }

  // ---------------------------------------------------------------- ⑦ preview / 账本
  {
    const pv = await api(`/api/chats/${chatId}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '预览这轮用谁' }) });
    const mA = (pv.body?.models ?? []).find((x) => x.id === a1);
    const mB = (pv.body?.models ?? []).find((x) => x.id === a2);
    ok('★ preview 给出真实模型（不是只报人数）', mA?.model === B, JSON.stringify(pv.body?.models));
    ok('★ preview 里没配省电档的人带 no_alt', mB?.fallback === 'no_alt' && mB?.model === P, JSON.stringify(mB));

    const cost = (await api('/api/cost?days=30')).body;
    const byModel = cost.byModel ?? [];
    ok('★ 账本按实际模型分开记（B 有独立一行）', byModel.some((x) => x.modelId === B), JSON.stringify(byModel.map((x) => x.modelId)));
  }

  // ---------------------------------------------------------------- ⑧ 坏配置：bad_alt / bad_tier
  {
    const alts = JSON.parse(getSetting('llm.alt_models') || '{}');
    alts[a1] = { provider_id: 'wrong-provider', model_id: B };
    setSetting('llm.alt_models', JSON.stringify(alts));
    calls = [];
    const { token, list } = await send('provider 对不上的时候怎么办。');
    const r1 = replyOf(list, token, a1);
    ok('★ 省电档 provider 过期 → 回落主档 + bad_alt', r1?.usage?.model === P && r1?.body?.tier?.fallback === 'bad_alt', JSON.stringify({ model: r1?.usage?.model, tier: r1?.body?.tier }));

    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: B } } }) });
    // 直接改库写非法档位（模拟老数据/手改）
    {
      const d = db();
      const row = d.prepare('SELECT rules_json FROM chats WHERE id=?').get(chatId);
      const parsed = JSON.parse(row?.rules_json ?? '{}');
      parsed.model_tier = 'weird';
      d.prepare('UPDATE chats SET rules_json=? WHERE id=?').run(JSON.stringify(parsed), chatId);
      d.close();
    }
    calls = [];
    const r2 = await send('非法档位要回落。');
    const r1b = replyOf(r2.list, r2.token, a1);
    ok('★ 非法 model_tier → 主档 + bad_tier', r1b?.usage?.model === P && r1b?.body?.tier?.fallback === 'bad_tier', JSON.stringify({ model: r1b?.usage?.model, tier: r1b?.body?.tier }));
  }

  // ---------------------------------------------------------------- ⑨ 切档不覆盖其他规则
  {
    await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({ on: true, reason: 'RMW 测试' }) });
    await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { model_tier: 'primary' } }) });
    const got = await getChatRow(chatId);
    ok('★ 只切档位不覆盖 safe_mode（read-modify-write）', got?.rules?.safe_mode === true, JSON.stringify({ safe_mode: got?.rules?.safe_mode, tier: got?.rules?.model_tier }));
    await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({ on: false }) });
  }

  // ---------------------------------------------------------------- ⑩ 重启持久化 + 孤儿清理
  {
    await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { model_tier: 'alt' } }) });
    const alts = JSON.parse(getSetting('llm.alt_models') || '{}');
    alts['agent:ghost'] = { provider_id: pid, model_id: B };
    setSetting('llm.alt_models', JSON.stringify(alts));

    await restart();
    const got = await getChatRow(chatId);
    ok('★ 重启后房间档还在', got?.rules?.model_tier === 'alt', String(got?.rules?.model_tier));
    const after = JSON.parse(getSetting('llm.alt_models') || '{}');
    ok('★ 启动清掉孤儿省电档 key', !('agent:ghost' in after), JSON.stringify(Object.keys(after)));
    ok('★ 非孤儿 key 还在（清理不是把整张表删了）', after[a1]?.model_id === B, JSON.stringify(after[a1]));
  }

  // ---------------------------------------------------------------- ⑪ 用途档（门控 / 摘要 / 窗口 / 失败回退 / 熔断）
  {
    const chat3 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: '用途档群',
        members: [a1],
        rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'llm', agent_can_pass: true, auto_continue: false, model_tier: 'alt' },
      }),
    });
    const c3 = chat3.body.id;
    const setUtility = (clear = false) =>
      api('/api/model-tiers', {
        method: 'PUT',
        body: JSON.stringify({ utility_model: clear ? null : { provider_id: pid, model_id: U } }),
      });
    const send3 = async (text) => {
      const r = await api(`/api/chats/${c3}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
      await waitRound(c3, r.body.roundToken);
      return r.body.roundToken;
    };
    const lastDetail = (kind) => {
      const d = db();
      const row = d.prepare('SELECT detail FROM cost_ledger WHERE kind=? ORDER BY id DESC LIMIT 1').get(kind);
      d.close();
      return row?.detail ?? '';
    };
    const lastGateDetail = () => {
      const d = db();
      const row = d.prepare("SELECT detail FROM cost_ledger WHERE kind='chat' AND detail LIKE 'gate%' ORDER BY id DESC LIMIT 1").get();
      d.close();
      return row?.detail ?? '';
    };
    const setWindow = (win) => {
      const d = db();
      d.prepare('UPDATE models SET context_window=? WHERE provider_id=? AND model_id=?').run(win, pid, U);
      d.close();
    };

    // ① 门控 / 摘要都走用途档；聊天仍走房间档
    await setUtility();
    calls = [];
    await send3('用途档这轮先用一下。');
    ok('★ 门控走用途档 U（不跟聊天抢房间档）', calls.some((c) => c.kind === 'gate' && c.model === U), JSON.stringify(calls));
    ok('聊天仍走省电档 B', calls.some((c) => c.kind === 'chat' && c.model === B), JSON.stringify(calls));
    const s3 = (await api(`/api/chats/${c3}/sessions`)).body.find((s) => s.status === 'active');
    calls = [];
    const sum1 = await api(`/api/sessions/${s3.id}/summarize`, { method: 'POST', body: '{}' });
    ok('★ 摘要走用途档 U', sum1.body?.ok === true && calls.some((c) => c.kind === 'summary' && c.model === U), JSON.stringify({ sum: sum1.body?.error ?? 'ok', calls }));

    // ② 窗口太小 → 摘要自动回房间档，且账本写明原因
    setWindow(1);
    calls = [];
    await send3('窗口很小的时候摘要怎么办。');
    const sum2 = await api(`/api/sessions/${s3.id}/summarize`, { method: 'POST', body: '{}' });
    ok('★ 窗口太小：摘要回房间档 B', sum2.body?.ok === true && calls.some((c) => c.kind === 'summary' && c.model === B), JSON.stringify({ sum: sum2.body?.error ?? 'ok', calls }));
    ok('★ 账本记了 utility_too_small', lastDetail('summary').includes('utility_too_small'), lastDetail('summary'));

    // ③ 窗口未知 → 摘要不用它，门控仍可用
    setWindow(null);
    calls = [];
    await send3('窗口没登记的时候摘要怎么办。');
    const gateCall = calls.find((c) => c.kind === 'gate');
    const sum3 = await api(`/api/sessions/${s3.id}/summarize`, { method: 'POST', body: '{}' });
    ok('★ 窗口未知：门控仍用 U', gateCall?.model === U, JSON.stringify(calls));
    ok('★ 窗口未知：摘要回房间档 + utility_no_window', sum3.body?.ok === true && lastDetail('summary').includes('utility_no_window'), JSON.stringify({ calls, detail: lastDetail('summary') }));

    // ④ 用途档 500 → 回退房间档重试一次，账本写明 utility_error
    setWindow(100000);
    utilityMode = 'error';
    calls = [];
    await api(`/api/chats/${c3}/messages`, { method: 'POST', body: JSON.stringify({ text: '别说话，这轮就测门控回退。' }) });
    await waitFor(async () => calls.some((c) => c.kind === 'gate' && c.model === B), 15000);
    await sleep(500);
    utilityMode = '';
    ok('★ 用途档 500：门控回退房间档 B', calls.some((c) => c.kind === 'gate' && c.model === B), JSON.stringify(calls));
    ok('★ 账本记了 gate:utility_error', lastGateDetail().includes('gate:utility_error'), lastGateDetail());

    // ⑤ 鉴权 401 → 熔断：下一次不再请求 U；改配置立即清熔断
    utilityMode = 'auth';
    calls = [];
    await send3('鉴权坏了应该熔断。');
    ok('★ 首次 401：回退房间档 B', calls.some((c) => c.kind === 'gate' && c.model === B), JSON.stringify(calls));
    calls = [];
    await send3('熔断期间别再撞它。');
    ok('★ 熔断期间不再请求 U（门控直接用 B）', !calls.some((c) => c.kind === 'gate' && c.model === U) && calls.some((c) => c.kind === 'gate' && c.model === B), JSON.stringify(calls));
    utilityMode = '';
    await setUtility(); // 改配置 → 立即清熔断
    calls = [];
    await send3('改完配置应该马上试它。');
    ok('★ 改配置后立即重新请求 U（熔断被清）', calls.some((c) => c.kind === 'gate' && c.model === U), JSON.stringify(calls));
    await setUtility(true);
  }

  // ---------------------------------------------------------------- ⑫ alt 模型 404：主档一次 + 轮级闩锁
  {
    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: D }, [a2]: { provider_id: pid, model_id: D } } }) });
    await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { model_tier: 'alt' } }) });
    calls = [];
    const { token, list } = await send('省电档模型挂了，应该回主档。');
    const r1 = replyOf(list, token, a1);
    const r2 = replyOf(list, token, a2);
    ok('★ 同一个挂掉的 alt 一轮只撞 1 次 404', calls.filter((c) => c.model === D).length === 1, JSON.stringify(calls));
    ok('★ 第一跳回退主档并留痕 runtime_fallback', r1?.usage?.model === P && r1?.body?.tier?.runtime_fallback === 'model_unavailable', JSON.stringify(r1?.body?.tier));
    ok('★ 第二跳被闩锁拦住：直接主档 + latched', r2?.usage?.model === P && r2?.body?.tier?.latched === true, JSON.stringify(r2?.body?.tier));
    /**
     * ★★ v0.21.9（设计稿 §7.12 #9b，小克定稿轮指出这条谁都没测）：
     *   **闩锁折回不夹带** —— 异模型 alt 被闩锁拦下时，请求体必须是主档的思考值。
     *   整个「不夹带」有三条路（no_tools / 404 / 闩锁），前两条上面都测了，这条之前没人管。
     */
    const latchCall = [...calls].reverse().find((c) => c.kind === 'chat' && c.model === P);
    ok('★★ 闩锁折回不夹带省电档思考值（请求体是主档的 xhigh）', latchCall?.reasoning === 'xhigh', `reasoning=${latchCall?.reasoning}`);
    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: B }, [a2]: null } }) });
  }

  // ---------------------------------------------------------------- ⑬ 闩锁串台：主档=挂掉的那个模型的 agent 不该背锅
  {
    /**
     * ★★ v0.21.9（§7.12 #9/#10）：同模型省电档**不参与闩锁**。
     *   场景：A 的省电档是 D（会 404），闩锁里留下 `pid::D`；
     *        另一个 agent 的主档**就是 D**、省电档也是 D（同模型）——
     *        它不该被判成「省电档挂了」，也不该写出假的回退痕。
     */
    const ag3 = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: '串台乙',
        handle: 'tier-c',
        persona: '你是串台乙。',
        provider_id: pid,
        model_id: D, // 主档就是那个会 404 的模型
        params: { temperature: 0.2, max_tokens: 120, reasoning: 'xhigh' },
      }),
    });
    const a3 = ag3.body.id;
    /**
     * ★ 必须让 a1 和 a3 在**同一个群**里、同一轮里都发言：
     *   a1 的省电档撞 D 会种下 `pid::D`，a3 随后读闩锁 —— 这才是「串台」的真实场景。
     *   只断言「a3 没有回退痕」而它根本没有被叫上，那是假绿。
     */
    const chat4 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: '闩锁串台群',
        members: [a1, a3],
        rules: { speak_policy: 'pooled', pool_size: 2, gate_mode: 'off', agent_can_pass: false, auto_continue: false, model_tier: 'alt' },
      }),
    });
    const c4 = chat4.body.id;
    // a1 的省电档 = D（会 404）；a3 主档 = D、省电档也是 D（同模型，应不参与闩锁）
    await api('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: D }, [a3]: { provider_id: pid, model_id: D, reasoning: 'low' } } }),
    });
    calls = [];
    const { token, list } = await send('串台测试。', c4);
    const anyA3 = list.find((m) => m.roundToken === token && m.senderKind === 'agent' && m.senderId === a3);
    ok('★★ 串台 agent 确实被叫上并撞了 404（否则这条永远假绿）', calls.some((c) => c.kind === 'chat' && c.model === D), JSON.stringify(calls));
    /**
     * a3 主档 = D 且 D 会 404 —— 同模型省电档**不许假装回退**（回退目标就是它自己），
     * 所以这一轮它只能是失败态，而且不能有 `runtime_fallback` 痕迹。
     */
    ok(
      '★★ 同模型 alt 撞 404 → 直报错，不假装回退成功',
      !anyA3?.body?.tier?.runtime_fallback && !anyA3?.body?.tier?.latched,
      JSON.stringify({ status: anyA3?.status, tier: anyA3?.body?.tier, err: anyA3?.body?.error }),
    );
    ok('★★ 同模型 alt 不写假的 runtime_fallback / latched（串台）', !anyA3?.body?.tier?.runtime_fallback && !anyA3?.body?.tier?.latched, JSON.stringify(anyA3?.body?.tier));
    await api('/api/model-tiers', { method: 'PUT', body: JSON.stringify({ alt_models: { [a1]: { provider_id: pid, model_id: B } } }) });
  }

  // accept-all 靠这行抓项数：格式必须是 `<词>：X/Y 通过`
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n档位：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('\n[失败项]');
    for (const r of results.filter((x) => !x.pass)) console.log(' - ' + r.name);
  }
  srv.child.kill('SIGTERM');
  fake.close();
  fs.writeFileSync(path.join(ROOT, 'tmp', 'accept-model-tier.json'), JSON.stringify(results, null, 2));
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  srv?.child?.kill('SIGTERM');
  fake.close();
  process.exit(1);
});
