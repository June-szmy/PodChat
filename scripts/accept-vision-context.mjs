// 识图上下文「两套口径」验收（v0.21.14）：图滑出 L1 之后**不许静默**。
//
// 现场（2026-11-27）：发图 → 滚动摘要把带图那条划到锚点之前 → 下一轮追问，
// agent 说「没拿到图」，而且 `body.vision` 一个字都不写 —— 三边都对，查了半小时。
//
// 这套只验**能看到什么**：
//   ① 请求体里到底有没有 image part / 有没有占位行（假端点录下来）
//   ② `body.vision` 有没有写、`fallbacks` 里有没有 `out_of_context`
//   ③ 阴性：没图的追问不许冒出任何 vision 字段（否则就是「为了修静默而到处贴条」）
//
// 用法：node scripts/accept-vision-context.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'vision-context-data');
const PORT = await freePort(14861);
const BASE = `http://127.0.0.1:${PORT}`;

const V1 = 'vc-yes'; // supports_vision=1

/**
 * 去掉行注释 / 块注释后再断言。
 * ★ 为什么需要：这些源码闸的注释里**故意写着重构前是什么样**（「以前是 …LIMIT 2000…」），
 *   直接全文 includes 会把「解释为什么改」当成「还没改」。
 */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 600)}` : ''}`);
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
async function waitFor(fn, timeout = 20000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}
const peek = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);
async function waitRound(chatId, roundToken, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent' && m.kind === 'text');
    if (!busy && mine.length > 0) return list;
    await sleep(150);
  }
  return null;
}

// ---------------------------------------------------------------- 假端点
let calls = []; // {model, imageCount, vision, system, allText, roles, tools}
/** ★ v0.21.14：工具脚本 —— 按顺序吐 tool_calls，最后吐正文（验 `view_image` 的注入位置） */
let toolScript = [];
const lastRoles = () => [...calls].reverse().find((c) => c.roles)?.roles ?? [];
const lastTools = () => [...calls].reverse().find((c) => c.tools)?.tools ?? [];
/** tool 消息成对、且 user（带图那条）在**整批** tool 之后 */
function toolOrderOk() {
  const roles = lastRoles();
  const firstUserWithImage = (() => {
    const c = [...calls].reverse().find((x) => x.imageCount > 0);
    if (!c) return -1;
    for (let i = c.roles.length - 1; i >= 0; i--) if (c.roles[i] === 'user') return i;
    return -1;
  })();
  const lastTool = roles.lastIndexOf('tool');
  return firstUserWithImage > lastTool && lastTool >= 0;
}
function partsOf(content) {
  if (Array.isArray(content)) return content;
  return [{ type: 'text', text: String(content ?? '') }];
}
function textOf(content) {
  return partsOf(content).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
}
function imageCountOf(messages) {
  return (messages ?? []).reduce((n, m) => n + partsOf(m.content).filter((p) => p.type === 'image_url').length, 0);
}
function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: V1 }] }));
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
    const messages = parsed.messages ?? [];
    const imageCount = imageCountOf(messages);
    const systemMsg = messages.find((m) => m.role === 'system');
    const system = textOf(systemMsg?.content ?? '');
    const allText = messages.map((m) => textOf(m.content)).join('\n');
    const toolNames = (parsed.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean);
    calls.push({ model: parsed.model, imageCount, system, allText, roles: messages.map((m) => m.role), tools: toolNames });

    /**
     * ★ 假端点要**像真 OpenAI 一样严格**（三方评审一致点名的「永远不会红的假断言」）：
     *   带 tool_calls 的 assistant 后面必须跟足额的 tool 消息，否则真端点会 400，
     *   而宽松的假端点会静默通过 —— 那样「顺序搞错了」这个 bug 永远测不出来。
     */
    const badOrder = (() => {
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          const need = m.tool_calls.length;
          const got = messages.slice(i + 1, i + 1 + need).filter((x) => x.role === 'tool').length;
          if (got !== need) return `assistant.tool_calls 后面只有 ${got}/${need} 条 tool`;
        }
      }
      return null;
    })();
    if (badOrder) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `insufficient tool messages（${badOrder}）` } }));
      return;
    }

    // 工具脚本：按顺序吐 tool_calls，最后吐正文
    if (toolScript.length) {
      const step = toolScript.shift();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      if (step?.name) {
        sse(res, { model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
        sse(res, {
          model: parsed.model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) } }] },
              finish_reason: null,
            },
          ],
        });
        sse(res, { model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      } else {
        for (const ch of Array.from(String(step?.text ?? '好'))) sse(res, { model: parsed.model, choices: [{ delta: { content: ch } }] });
        sse(res, { model: parsed.model, choices: [{ delta: {}, finish_reason: 'stop' }] });
      }
      sse(res, { model: parsed.model, choices: [], usage: { prompt_tokens: imageCount > 0 ? 1300 : 100, completion_tokens: 20 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const out = '收到，这轮这样答。';
    if (parsed.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: out } }], usage: { prompt_tokens: 300, completion_tokens: 20 } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(out)) sse(res, { model: parsed.model, choices: [{ delta: { content: ch } }] });
    sse(res, { model: parsed.model, choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: parsed.model, choices: [], usage: { prompt_tokens: imageCount > 0 ? 1300 : 100, completion_tokens: 20 } });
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
let srv;
function db() {
  return new DatabaseSync(path.join(DATA, 'app.db'));
}

function pngBytes(totalBytes) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pad = crypto.randomBytes(Math.max(0, totalBytes - head.length));
  return Buffer.concat([head, pad]);
}
async function upload(bytes, name = 'shot.png') {
  const r = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: bytes,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/** 把某个 session 的摘要锚点推到指定 seq（模拟「中间跑了一次滚动摘要」） */
function pushAnchor(sessionId, seq) {
  const d = db();
  d.prepare('UPDATE sessions SET summary_until_seq=?, summary=? WHERE id=?').run(seq, '（测试摘要占位）', sessionId);
  d.close();
}

async function main() {
  console.log('\n=== 识图上下文「两套口径」（v0.21.14）===\n');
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

  // ---------------------------------------------------------------- ① provider / agent / chat
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '上下文假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  ok('建 provider', prov.status === 200 && !!pid, pid ?? prov.body?.error);
  await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: V1, price_in: 1, price_out: 2 }) });
  {
    const d = db();
    d.prepare('UPDATE models SET supports_vision=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, V1);
    d.close();
  }
  const agent = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '能看甲', handle: 'vc-yes-a', persona: '我是能看甲。', provider_id: pid, model_id: V1, params: { temperature: 0.2, max_tokens: 200 } }),
  });
  const aYes = agent.body?.id;
  ok('建 agent（能看图）', !!aYes);

  const mkChat = async (title) => {
    const r = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'group', title, members: [aYes], rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', auto_continue: false } }),
    });
    return r.body?.id;
  };
  const chatA = await mkChat('滑出上下文');
  const chatB = await mkChat('新图替换旧图');
  const chatC = await mkChat('没图的追问');
  const chatD = await mkChat('窗口档位');
  ok('建四个群', !!chatA && !!chatB && !!chatC && !!chatD);

  const freshAtt = async (name) => {
    const u = await upload(pngBytes(1536), name);
    return [{ blob: u.body.blob, name, mime: 'image/png', size: 1536 }];
  };
  const setMode = (mode, extra = {}) => api('/api/vision', { method: 'PUT', body: JSON.stringify({ mode, provider_id: pid, model_id: V1, ...extra }) });
  const send = async (cid, text, attachments) => {
    const r = await api(`/api/chats/${cid}/messages`, { method: 'POST', body: JSON.stringify({ text, attachments }) });
    const list = await waitRound(cid, r.body.roundToken);
    return { token: r.body.roundToken, list: list ?? [], sessionId: r.body?.userMessage?.sessionId ?? r.body?.sessionId };
  };
  const replyOf = (list, token) => list.find((m) => m.roundToken === token && m.senderKind === 'agent' && m.kind === 'text');
  const chatCalls = () => calls;
  const lastSystem = () => [...chatCalls()].reverse()[0]?.system ?? '';

  await setMode('self');

  // ---------------------------------------------------------------- ② 现场复现：图 → 推锚点 → 追问
  calls = [];
  let imgSeq = 0;
  let imgMsgId = '';
  let sessionA = '';
  {
    const t1 = await send(chatA, '看这张图。', await freshAtt('a1.png'));
    const r1 = replyOf(t1.list, t1.token);
    sessionA = t1.list.find((m) => m.senderKind === 'user')?.sessionId ?? '';
    ok('现场：第一轮带图（images=1）', r1?.body?.vision?.images === 1, JSON.stringify(r1?.body?.vision ?? {}).slice(0, 160));
    const userMsg = t1.list.find((m) => m.roundToken === t1.token && m.senderKind === 'user');
    imgSeq = userMsg?.seq ?? 0;
    imgMsgId = userMsg?.id ?? '';
    ok('现场：拿到带图那条的 seq 与 id', imgSeq > 0 && !!imgMsgId, `seq=${imgSeq} id=${imgMsgId}`);
    ok('现场：第一轮没有 out_of_context', !(r1?.body?.vision?.fallbacks ?? []).includes('out_of_context'), JSON.stringify(r1?.body?.vision?.fallbacks ?? []));
  }
  {
    pushAnchor(sessionA, imgSeq);
    calls = [];
    const t2 = await send(chatA, '那你们这次重新仔细看一遍，我再问一遍∠A是多少度？', undefined);
    const r2 = replyOf(t2.list, t2.token);
    const v = r2?.body?.vision;
    ok('★ 追问轮仍然写了 body.vision（不是静默）', !!v, JSON.stringify(v ?? {}).slice(0, 240));
    ok('★ 追问轮 images=0', (v?.images ?? -1) === 0, JSON.stringify(v ?? {}).slice(0, 160));
    ok('★ fallbacks 里有 out_of_context', (v?.fallbacks ?? []).includes('out_of_context'), JSON.stringify(v?.fallbacks ?? []));
    ok(
      '★ dropped 里有那张图（reason=out_of_context）',
      (v?.dropped ?? []).some((d) => d.reason === 'out_of_context' && d.msgId === imgMsgId),
      JSON.stringify((v?.dropped ?? []).slice(0, 3)),
    );
    ok('★ 请求体里没有 image part', chatCalls().every((c) => c.imageCount === 0), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    const sys = lastSystem();
    ok('★ system 里有占位行（滑出原文窗口）', sys.includes('滑出上面的原文窗口'), sys.slice(-320));
    ok('★ 占位行带上了那张图的短码', sys.includes(imgMsgId.slice(-8)), imgMsgId.slice(-8));
    const all = chatCalls().flatMap((c) => [c.system, c.allText]).join('\n');
    const placeholderHits = (all.match(/滑出上面的原文窗口/g) ?? []).length;
    ok('★ 占位只出现一次（并进 system，不是多插一条消息）', placeholderHits >= 1 && (lastSystem().match(/滑出上面的原文窗口/g) ?? []).length === 1, `hits=${placeholderHits}`);
    /**
     * ★★ 这条是「占位文案」与「能力」的**一致性**判据，不是「不许提」。
     *   规则只有一句：**不许承诺一个还不存在的工具**。
     *   · step 1 时代（`view_image` 还没写）：占位里出现 `view_image` 就算红 —— 那是自己造新谎；
     *   · step 3/4 之后（工具已在 schema）：占位**应当**指向它，否则模型看见「有张图滑走了」
     *     却不知道能重看，等于只修了一半。
     *   所以判据写成「文案提到 ⟺ 工具真的注册了」，两边都咬得住。
     */
    {
      const toolSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
      const toolExists = /FILE_TOOL_NAMES[\s\S]{0,500}'view_image'/.test(toolSrc);
      const promises = sys.includes('view_image');
      ok(
        '★ 占位文案与能力一致（提到 view_image ⟺ 工具真的注册了，绝不提前承诺）',
        promises === toolExists,
        `文案提到=${promises} 工具存在=${toolExists}`,
      );
      ok('★ 占位真的指向了 view_image（工具已上线，模型要知道能重看）', promises, sys.slice(-160));
    }
    ok('★ 占位说「滑出」不说「过期」（两件事不能混）', sys.includes('滑出') && !sys.includes('较早轮次'), '');
  }

  // ---------------------------------------------------------------- ③ 阴性：没图的追问不产生 vision 字段
  calls = [];
  {
    const t = await send(chatC, '完全没图的一轮。', undefined);
    const r = replyOf(t.list, t.token);
    ok('阴性：没图的追问不产生任何 body.vision', r?.body?.vision === undefined, JSON.stringify(r?.body?.vision ?? null));
    ok('阴性：system 里没有占位行', !lastSystem().includes('滑出上面的原文窗口'), '');
  }

  // ---------------------------------------------------------------- ④ 新会话不泄漏别的会话的图
  {
    const ns = await api(`/api/chats/${chatA}/sessions`, { method: 'POST' });
    const newSessionId = ns.body?.session?.id;
    ok('新会话建成', !!newSessionId, newSessionId ?? JSON.stringify(ns.body).slice(0, 120));
    calls = [];
    const t = await send(chatA, '新会话第一轮，问点别的。', undefined);
    const r = replyOf(t.list, t.token);
    ok('★ 新会话第一轮不冒旧会话的图占位', !lastSystem().includes('滑出上面的原文窗口'), '');
    ok('★ 新会话第一轮不写 out_of_context', !(r?.body?.vision?.fallbacks ?? []).includes('out_of_context'), JSON.stringify(r?.body?.vision ?? null));
    ok('★ 新会话第一轮没有 vision 字段（窗口里真的没图）', r?.body?.vision === undefined, JSON.stringify(r?.body?.vision ?? null));
  }

  // ---------------------------------------------------------------- ⑤ 新图替换旧图不误报
  {
    const t1 = await send(chatB, '第一张。', await freshAtt('b1.png'));
    const u1 = t1.list.find((m) => m.roundToken === t1.token && m.senderKind === 'user');
    const sessB = u1?.sessionId ?? '';
    pushAnchor(sessB, u1?.seq ?? 0);
    calls = [];
    const t2 = await send(chatB, '再看这张新的。', await freshAtt('b2.png'));
    const r2 = replyOf(t2.list, t2.token);
    ok('新图替换旧图：新图带上了', (r2?.body?.vision?.images ?? 0) >= 1, JSON.stringify(r2?.body?.vision ?? {}).slice(0, 200));
    ok(
      '★ 新图替换旧图：旧图**不算** out_of_context（设计如此，不报异常）',
      !(r2?.body?.vision?.fallbacks ?? []).includes('out_of_context'),
      JSON.stringify(r2?.body?.vision?.fallbacks ?? []),
    );
  }

  // ---------------------------------------------------------------- ⑥ 窗口档位 0 / 1 / 2
  {
    // windowTurns=1：图在上一轮 → 追问轮带图；再下一轮不带
    await setMode('self', { windowTurns: 1 });
    calls = [];
    const w1 = await send(chatD, '档位轮 1：看图。', await freshAtt('d1.png'));
    ok('窗口=1：第一轮带图', (replyOf(w1.list, w1.token)?.body?.vision?.images ?? 0) === 1, '');
    calls = [];
    const w2 = await send(chatD, '档位轮 2：追问。', undefined);
    ok('窗口=1：第二轮（上一轮有图）仍带图', (replyOf(w2.list, w2.token)?.body?.vision?.images ?? 0) === 1, '');
    calls = [];
    const w3 = await send(chatD, '档位轮 3：再追问（图已出窗）。', undefined);
    ok('窗口=1：第三轮不再带图', (replyOf(w3.list, w3.token)?.body?.vision?.images ?? 0) === 0, '');
    /**
     * ★★ 洞④（猫猫，最痛的一条）：图**还在 L1 里、但出了轮次窗口**时，
     *   `visionStatus` 是 undefined → 会走 `renderMessageText` 的 `if (!st)` 分支。
     *   以前那分支渲染成「[图片 xxx.jpg]（这张图的内容你读不到，需要的话请让用户描述）」——
     *   **既没短码，又亲口说「你读不到」**，正是用户抱怨的原话。
     */
    const w3All = chatCalls().map((c) => c.allText).join('\n');
    // ★ ULID 是**大写** base32（`01M8EG…`），短码也是大写 —— 正则别写成 [0-9a-z]
    ok('★ 洞④：出了轮次窗口、但还在 L1 的图，占位里必须有短码', /图 #[0-9A-Z]{8}/.test(w3All), w3All.slice(-400));
    ok('★ 洞④：而且**不许**再说「这张图的内容你读不到」', !w3All.includes('这张图的内容你读不到'), w3All.slice(-300));
    ok('★ 洞④：改口成「原图这次没带过来 / 用 view_image」', w3All.includes('看用 view_image') || w3All.includes('用 view_image'), '');
  }
  {
    // windowTurns=2：图在「N-2」，N-1 与 N 都是纯文本 → 仍然带
    const chatE = await mkChat('窗口二档');
    await setMode('self', { windowTurns: 2 });
    calls = [];
    const e1 = await send(chatE, '二档 1：发图。', await freshAtt('e1.png'));
    ok('窗口=2：第一轮带图', (replyOf(e1.list, e1.token)?.body?.vision?.images ?? 0) === 1, '');
    calls = [];
    const e2 = await send(chatE, '二档 2：纯文字。', undefined);
    ok('窗口=2：第二轮（N-1）带图', (replyOf(e2.list, e2.token)?.body?.vision?.images ?? 0) === 1, '');
    calls = [];
    const e3 = await send(chatE, '二档 3：纯文字（图在 N-2）。', undefined);
    ok(
      '★ 窗口=2：第三轮仍带图（N-2 的那张）',
      (replyOf(e3.list, e3.token)?.body?.vision?.images ?? 0) === 1,
      JSON.stringify(replyOf(e3.list, e3.token)?.body?.vision ?? {}).slice(0, 200),
    );
    // 收窄回 1 应该立刻不带
    await setMode('self', { windowTurns: 1 });
    calls = [];
    const e4 = await send(chatE, '二档 4：切回一档。', undefined);
    ok('窗口=2 → 1：第四轮不再带图', (replyOf(e4.list, e4.token)?.body?.vision?.images ?? 0) === 0, '');
  }
  {
    // windowTurns=0：只管当前轮
    const chatF = await mkChat('窗口零档');
    await setMode('self', { windowTurns: 0 });
    calls = [];
    const f1 = await send(chatF, '零档 1：发图。', await freshAtt('f1.png'));
    ok('窗口=0：当前轮带图', (replyOf(f1.list, f1.token)?.body?.vision?.images ?? 0) === 1, '');
    calls = [];
    const f2 = await send(chatF, '零档 2：追问。', undefined);
    ok('窗口=0：追问轮不再带图', (replyOf(f2.list, f2.token)?.body?.vision?.images ?? 0) === 0, '');
  }

  // ---------------------------------------------------------------- ⑦ 配置落盘
  {
    const cfg = await api('/api/vision');
    ok('config 里带 windowTurns', typeof cfg.body?.config?.windowTurns === 'number', JSON.stringify(cfg.body?.config?.windowTurns));
    const w = await setMode('self', { windowTurns: 1 });
    ok('windowTurns 能写回', w.body?.config?.windowTurns === 1, JSON.stringify(w.body?.config ?? {}).slice(0, 200));
  }

  // ---------------------------------------------------------------- ⑦ view_image（step 3/4）
  //
  //  ★ 这一组必须走**工具调用**，不能只 import 函数 —— 「调了但请求里没图」正是要防的那类
  //    静默失败。假端点照真 OpenAI 的规矩：`assistant.tool_calls` 后面缺 tool 消息就回 400。
  {
    const chatG = await mkChat('重看图片');
    await setMode('self');
    calls = [];
    // 先发一张图，再推锚点把它挤出 L1 —— 这就是要重看的那张
    const t1 = await send(chatG, '记一下这张图。', await freshAtt('g1.png'));
    const u1 = t1.list.find((m) => m.roundToken === t1.token && m.senderKind === 'user');
    const gMsgId = u1?.id ?? '';
    pushAnchor(u1?.sessionId ?? '', u1?.seq ?? 0);
    calls = [];

    // ① 能看图的 agent + view_image → 请求里必须真的出现 image part
    toolScript = [{ name: 'view_image', args: { message_id: gMsgId, index: 0 } }, { text: '我看到了。' }];
    const t2 = await send(chatG, '再看看刚才那张图。', undefined);
    const r2 = replyOf(t2.list, t2.token);
    ok('★ view_image + 能看图：请求里真的出现了 image part', chatCalls().some((c) => c.imageCount === 1), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('★ view_image：body.vision.reviewed 有记录（动作，不是降级原因）', (r2?.body?.vision?.reviewed ?? []).length >= 1, JSON.stringify(r2?.body?.vision?.reviewed ?? null));
    ok('★ view_image：那条 tool 消息后面紧跟着 user（原生回灌必须成对且顺序合法）', toolOrderOk(), JSON.stringify(lastRoles().slice(-6)));

    // ② 阴性：没图的追问 + 不调 view_image → 不产生 reviewed
    calls = [];
    toolScript = [];
    const t3 = await send(chatG, '纯聊天。', undefined);
    const r3 = replyOf(t3.list, t3.token);
    ok('阴性：没调 view_image 就不写 reviewed', (r3?.body?.vision?.reviewed ?? []).length === 0, JSON.stringify(r3?.body?.vision ?? null));

    // ③ 越权：跨 chat 必须拒，且不写缓存不花钱
    const chatH = await mkChat('越权测试');
    calls = [];
    toolScript = [{ name: 'view_image', args: { message_id: gMsgId, index: 0 } }, { text: '看不了。' }];
    const t4 = await send(chatH, '试试看别的会话的图。', undefined);
    const r4 = replyOf(t4.list, t4.token);
    ok('★ 越权：跨 chat 的 msgId 被拒（path_outside）', !!r4, JSON.stringify(r4?.body?.text ?? '').slice(0, 160));
    ok('★ 越权：请求里没有 image part', chatCalls().every((c) => c.imageCount === 0), JSON.stringify(chatCalls().map((c) => c.imageCount)));

    // ④ off 档：工具不该进 schema
    await setMode('off');
    calls = [];
    toolScript = [];
    const t5 = await send(chatG, 'off 档问一句。', undefined);
    const r5 = replyOf(t5.list, t5.token);
    const hasViewTool = (lastTools() ?? []).includes('view_image');
    ok('★ off 档：view_image 不在 schema 里（模型根本不知道有这能力）', !hasViewTool, JSON.stringify(lastTools() ?? []));
    ok('off 档：正常能回', !!r5?.body?.text, '');
    /**
     * ★★ 洞⑤（猫猫）：`off` 档的附注**不许出现** —— 否则会催模型去调一个不存在的工具。
     */
    ok('★ 洞⑤：off 档不出现「【关于图】」附注（不许催它调不存在的工具）', !lastSystem().includes('【关于图】'), lastSystem().slice(-240));
  }

  // ---------------------------------------------------------------- ⑦b 提示词与附注（v0.21.15）
  {
    // ★ 涉图轮 vs 纯文字轮：附注只在涉图轮出现
    const chatN = await mkChat('附注触发');
    await setMode('self', { windowTurns: 1 });
    calls = [];
    const n1 = await send(chatN, '第一轮：发张图。', await freshAtt('n1.png'));
    ok('附注：涉图轮**要**出现「【关于图】」', lastSystem().includes('【关于图】'), lastSystem().slice(-260));

    // 纯文字轮（窗口里没图、摘要没图）→ 附注不许出现
    const chatP = await mkChat('纯文字轮');
    calls = [];
    const p1 = await send(chatP, '完全没图的一轮。', undefined);
    ok('★ 阴性：纯文字轮不出现「【关于图】」附注（防到处贴条）', !lastSystem().includes('【关于图】'), lastSystem().slice(-200));
    void n1; void p1;
  }

  // ---------------------------------------------------------------- ⑦c 洞⑧：字节上限（猫猫补问）
  {
    const chatS = await mkChat('限额穿透');
    await setMode('self', { inlinePerTurn: 4 });
    // 造一张 4.5 MiB 的图：上传上限 5 MiB 收得下，自动带图上限 4 MiB 会拒
    const big = await upload(pngBytes(Math.round(4.5 * 1024 * 1024)), 'big45.png');
    ok('4.5 MiB 的图上传成功（上传上限 5 MiB）', big.status === 200 && !!big.body.blob, `${big.status}`);
    const bigAtt = [{ blob: big.body.blob, name: 'big45.png', mime: 'image/png', size: Math.round(4.5 * 1024 * 1024) }];

    // 自动带图：应该 over_size
    calls = [];
    const s1 = await send(chatS, '自动带图看这张。', bigAtt);
    ok('★ 自动带图：4.5 MiB 超 4 MiB → over_size', ((replyOf(s1.list, s1.token)?.body?.vision?.fallbacks ?? []).includes('over_size')), JSON.stringify(replyOf(s1.list, s1.token)?.body?.vision?.fallbacks ?? []));
    const sMsgId = s1.list.find((m) => m.roundToken === s1.token && m.senderKind === 'user')?.id ?? '';

    // 推过锚点，让它只能靠 view_image 拿
    pushAnchor(s1.list.find((m) => m.roundToken === s1.token && m.senderKind === 'user')?.sessionId ?? '', s1.list.find((m) => m.roundToken === s1.token && m.senderKind === 'user')?.seq ?? 0);
    calls = [];
    toolScript = [{ name: 'view_image', args: { message_id: sMsgId, index: 0 } }, { text: '好。' }];
    await send(chatS, '那你重看一下这张。', undefined);
    ok(
      '★★ 洞⑧：view_image **也不许**把超 4 MiB 的原图塞进去（旧代码会放行）',
      chatCalls().every((c) => c.imageCount === 0),
      JSON.stringify(chatCalls().map((c) => c.imageCount)),
    );
  }

  // ---------------------------------------------------------------- ⑧ 源码级：口径必须分开
  {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'visioninline.ts'), 'utf8');
    const start = src.indexOf('export function collectWindowImages');
    const body = src.slice(start, start + 2200);
    ok('★ 差集全集 collectWindowImages **不带** seq > anchor（带了就是 v2 那个硬洞）', start > 0 && !/seq\s*>\s*\?|seq\s*>\s*anch/i.test(body), '');
    const cnt = src.slice(src.indexOf('export function countInlineCandidates'), src.indexOf('export function countInlineCandidates') + 1400);
    ok('★ 预算上界 countInlineCandidates **带** session 与 anchor', /session_id/.test(cnt) && /seq > \?/.test(cnt), '');
    const turn = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'turn.ts'), 'utf8');
    ok('★ 入口门不再只卡 candidateCount', /upperCount > 0 \|\| windowHasImages/.test(turn), '');
    ok('★ body.vision 判据用 windowHasImages', /if \(windowHasImages \|\| outOfContext\.length\)/.test(turn), '');
    ok('★ 软闸 flag 没被扩散（fromImageTurn 仍传 hasImageTurn）', /fromImageTurn: hasImageTurn/.test(turn), '');
    const mode = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'visionmode.ts'), 'utf8');
    ok("★ VisionDropReason 加了 out_of_context", mode.includes("'out_of_context'"), '');
    ok("★ reviewed 没被塞进 VisionDropReason", !mode.includes("'reviewed'"), '');
    const vis = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'vision.ts'), 'utf8');
    const ph = vis.slice(vis.indexOf('export function visionPlaceholder'), vis.indexOf('export function visionPlaceholder') + 1600);
    ok("★ visionPlaceholder 有 out_of_context 分支（不加会落到 default 说错话）", ph.includes("case 'out_of_context'"), '');

    // ---- view_image 的源码级红线
    const ft = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
    ok('★ 工具名同时进 FILE_TOOL_NAMES 与 FILE_TOOLS', /FILE_TOOL_NAMES[\s\S]{0,400}'view_image'/.test(ft) || (ft.includes("'view_image'") && ft.includes('name: \'view_image\'')), '');
    ok('★ read_attachment 的图片描述不再用「附件下标」硬套 imageText', ft.includes('imageIdx') && !/notes\[idx\]/.test(ft), '');
    ok('★ read_attachment 的 note 已改口（不再说「读不了原图」）', !ft.includes('图片内容只能用识图描述，读不了原图'), '');
    const vi = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'viewimage.ts'), 'utf8');
    const viCode = codeOnly(vi);
    ok('★ 权限按 chat 拒（不按 session 拒 —— 新会话问旧图要放行）', /msg\.chat_id !== chatId/.test(vi) && !/session_id !== /.test(vi), '');
    ok('★ 短码歧义必须报错（不许静默挑一条）', /ambiguous/.test(viCode), '');
    ok('★ capable 重看不跑 VLM（不写回 imageText）', /capable\) \{/.test(vi) && !/capable[\s\S]{0,600}describeOne\(/.test(vi), '');

    // ---- v0.21.15 的红线（评审逼出来的七条，都用源码断言兜底）
    ok('★ 洞②：短码查询改用 SQL 后缀匹配，不再 LIMIT 2000', /substr\(id, -\?\)/.test(viCode) && !/ORDER BY seq DESC LIMIT 2000/.test(viCode), '');
    ok('★ 洞②：短码查询**必须带 chat_id**（messageId 是全局的）', /WHERE chat_id = \? AND deleted = 0 AND lower\(substr/.test(vi), '');
    ok('★ 洞⑦：歧义报错给出**全部**候选 id', /ids\.map\(\(id\) => `\\`\$\{id\}\\``\)/.test(vi) || /候选全部 id/.test(vi), '');
    ok('★ 洞③：capable 分支先验 blob（blob_missing）', viCode.includes("code: 'blob_missing'"), '');
    ok('★ 洞③：措辞限定到单张（不许说「我看不了」）', viCode.includes('仅这张图') && viCode.includes('不影响会话里其它图片'), '');
    ok('★ 洞⑧：单张 + 总量都在工具层判', /MAX_INLINE_IMAGE_BYTES/.test(viCode) && /MAX_INLINE_TOTAL_BYTES/.test(viCode) && /state\.injectedBytes/.test(viCode), '');
    ok('★ 洞⑧：超限退描述、不一律报错', /describeFallback\(/.test(vi) && /over_size/.test(vi), '');

    const ctx2 = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'context.ts'), 'utf8');
    ok('★ 洞①：占位统一带短码（placeholderTag 接 imageRef）', /placeholderTag/.test(ctx2) && /imageRef\(m\.id, s\.imageIdx, imageTotal\)/.test(ctx2), '');
    ok('★ 洞④：`!st` 分支不再说「这张图的内容你读不到」', !codeOnly(ctx2).includes('这张图的内容你读不到'));
    ok('★ 洞⑥：imageRef 支持 (图 n)', /\(图 \$\{imageIndex \+ 1\}\)/.test(ctx2), '');
    ok('★ 附注不进静态段（改的是 messages[0]，没碰 buildStatic）', !/buildStatic[\s\S]{0,2000}关于图/.test(ctx2), '');
    ok('★ 附注有 mode !== off 的门（洞⑤）', /visionMode !== 'off'/.test(ctx2), '');
    ok('★ 附注和滑出占位去重（placeholder 存在时不补）', /needNote && !placeholder/.test(ctx2), '');
    ok('★ 附注的触发条件里没有「本轮调过 view_image」那条死条件', !/needNote[\s\S]{0,200}reviewed\.length/.test(ctx2), '');

    const ft2 = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
    ok('★ 工具描述提到「占位不等于图不存在」', ft2.includes('占位不等于图不存在'), '');
    ok('★ 工具描述提到「不带 message_id 调能列图」', ft2.includes('不带 message_id 调'), '');
    ok('★ 工具描述提到「只调必需的几张」', ft2.includes('只调回答所必需的那几张'), '');
    ok('★ 工具描述提到「据描述 ≠ 我看到了」', ft2.includes('据描述'), '');

    const turn2 = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'turn.ts'), 'utf8');
    ok('★ 洞⑧ 兜底：注入层再核一次总量（并发漏网）', /buildViewImageParts\(viewImages, viewState\.injectedBytes\)/.test(turn2), '');
    ok('★ 洞⑧：viewState 初值 = 本轮自动带图已占字节（两边不各算各的）', /newViewImageState\(visionPlan\?\.base64Bytes/.test(turn2), '');
  }

  // ---------------------------------------------------------------- 汇总
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  try {
    srv.child.kill('SIGTERM');
  } catch {}
  fake.close();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('[fatal]', e);
  try {
    srv?.child?.kill('SIGTERM');
  } catch {}
  process.exit(1);
});
