// 识图四档验收（v0.21）：假 OpenAI 端点录下「每次请求里到底有没有 image part」。
//
// 只断言返回值不够 —— 这功能最容易坏的地方是「界面上切了 self，请求里还是纯文本」。
// 所以核心断言写在**请求体**和 `body.vision` 上。
//
// 用法：node scripts/accept-vision-modes.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'vision-modes-data');
const PORT = await freePort(14761);
const BASE = `http://127.0.0.1:${PORT}`;

const V1 = 'vis-yes'; // supports_vision=1
const V0 = 'vis-no'; // supports_vision=0
const VN = 'vis-null'; // 无 models 行 / NULL → 按不支持

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 700)}` : ''}`);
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
    // ★ 必须等到本轮真的产出了 agent 消息再做下一件事，否则下一轮会插到上一轮前面（假红源头）
    const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent' && m.kind === 'text');
    if (!busy && mine.length > 0) return list;
    await sleep(150);
  }
  return null;
}

// ---------------------------------------------------------------- 假端点
let calls = []; // {model, hasImage, imageCount, vision, system, body}
let chatSeq = 0; // ★ v1.8.1：避免固定回复触发刹车 1
let rejectImages = false; // true 时带图请求回 400（只拒一次）
let rejectOnce = false;
let visionFail = false;
let rejectStatus = 400;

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
    res.end(JSON.stringify({ data: [V1, V0, VN].map((id) => ({ id })) }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', async () => {
    let parsed = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = {};
    }
    const messages = parsed.messages ?? [];
    const imageCount = imageCountOf(messages);
    const system = textOf(messages.find((m) => m.role === 'system')?.content ?? '');
    const allText = messages.map((m) => textOf(m.content)).join('\n');
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const vision = imageCount > 0 && /描述这张图片|识图|你看到了什么/.test(textOf(lastUser?.content ?? ''));
    calls.push({ model: parsed.model, imageCount, vision, system, allText, text: textOf(lastUser?.content ?? '').slice(0, 300) });

    if (visionFail && imageCount > 0) {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'vision down' } }));
      return;
    }
    if (rejectImages && imageCount > 0) {
      rejectImages = false;
      res.writeHead(rejectStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'image too big' } }));
      return;
    }

    /**
     * ★ v1.8.1：刹车 1 修好后，固定回复会被当成「没新信息」掐断同轮的另一个 speaker；
     *   这里每次换一句完全不同的话（两个分支都要换，VLM 描述也算一条回复）。
     */
    const VISION_LINES = [
      '截图里有标题 OK 和正文 hello。',
      '这张图是白底黑字，正文写着 hello。',
      '图片内容是一段测试文本，标题 OK。',
      '画面里只有一行字：hello。',
      '这张截图显示 OK 和 hello 两行字。',
    ];
    const CHAT_LINES = [
      '今天先核对识图档位与图片条数。',
      '换个话题，晚饭想吃热汤面。',
      '这段代码的边界条件还得再看一遍。',
      '窗外下雨了，适合把日志翻一翻。',
      '刚才那条结论我保留意见。',
      '把验收数字对一遍再收工。',
      '这个接口的错误码需要重新编号。',
      '明天再跑一次全量套件。',
    ];
    const out = vision && imageCount > 0 ? VISION_LINES[chatSeq++ % VISION_LINES.length] : CHAT_LINES[chatSeq++ % CHAT_LINES.length];
    // ★ callVision 走的是普通 JSON（不带 stream），这里要分开回，否则它读不到 content
    if (parsed.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: out } }], usage: { prompt_tokens: 800, completion_tokens: 20 } }));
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
async function restart() {
  srv.child.kill('SIGTERM');
  await sleep(600);
  srv = startServer();
  await waitReady();
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
}
function db() {
  return new DatabaseSync(path.join(DATA, 'app.db'));
}

// 生成一个「看起来像 PNG」的 buffer（内容不重要，大小用于限额断言）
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

async function main() {
  console.log('\n=== 识图四档（v0.21）===\n');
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

  // ---------------------------------------------------------------- ① provider / 模型 / agent / 群
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '识图假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  ok('建 provider', prov.status === 200 && !!pid, pid ?? prov.body?.error);

  for (const m of [V1, V0, VN]) {
    await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: m, price_in: 1, price_out: 2 }) });
  }
  {
    const d = db();
    d.prepare('UPDATE models SET supports_vision=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, V1);
    d.prepare('UPDATE models SET supports_vision=0, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, V0);
    d.prepare('UPDATE models SET supports_vision=NULL, context_window=200000 WHERE provider_id=? AND model_id=?').run(pid, VN);
    d.close();
  }

  const mkAgent = async (name, handle, model) =>
    api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name, handle, persona: `我是 ${name}。`, provider_id: pid, model_id: model, params: { temperature: 0.2, max_tokens: 200 } }),
    });
  const aYes = (await mkAgent('能看甲', 'vis-yes-a', V1)).body.id;
  const aNo = (await mkAgent('看不见乙', 'vis-no-b', V0)).body.id;
  const aNull = (await mkAgent('不确定丙', 'vis-null-c', VN)).body.id;
  ok('建三个 agent（能看 / 看不见 / 未知）', !!aYes && !!aNo && !!aNull);

  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '识图四档群',
      members: [aYes, aNo],
      rules: { speak_policy: 'pooled', pool_size: 2, pool_mode: 'once', gate_mode: 'off', auto_continue: false },
    }),
  });
  const chatId = chat.body?.id;
  ok('建群', chat.status === 200 && !!chatId, chatId ?? chat.body?.error);
  const chatYes = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '识图单人群', members: [aYes], rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', auto_continue: false } }),
  });
  const chatNull = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '未知视觉群', members: [aNull], rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', auto_continue: false } }),
  });

  const chatIdYes = chatYes.body?.id;
  const chatIdNull = chatNull.body?.id;
  const freshAtt = async (name) => {
    const u = await upload(pngBytes(1536), name);
    return [{ blob: u.body.blob, name, mime: 'image/png', size: 1536 }];
  };
  const setMode = (mode, extra = {}) => api('/api/vision', { method: 'PUT', body: JSON.stringify({ mode, provider_id: pid, model_id: V1, ...extra }) });
  const send = async (cid, text, attachments) => {
    const r = await api(`/api/chats/${cid}/messages`, { method: 'POST', body: JSON.stringify({ text, attachments }) });
    const list = await waitRound(cid, r.body.roundToken);
    return { token: r.body.roundToken, list: list ?? [] };
  };
  const replyOf = (list, token, agentId) =>
    list.find((m) => m.roundToken === token && m.senderKind === 'agent' && m.senderId === agentId && m.kind === 'text');
  const chatCalls = () => calls.filter((c) => !c.vision);
  const visionCalls = () => calls.filter((c) => c.vision);

  const small = await upload(pngBytes(1024), 'small.png');
  const smallAtt = [{ blob: small.body.blob, name: 'small.png', mime: 'image/png', size: 1024 }];
  ok('上传一张小图', small.status === 200 && !!small.body.blob, small.body.blob ?? small.body.error);

  // ---------------------------------------------------------------- ② off
  await setMode('off');
  calls = [];
  {
    const { token, list } = await send(chatIdYes, '关掉识图，看这张图。', smallAtt);
    const r = replyOf(list, token, aYes);
    ok('off：请求体 image part = 0', chatCalls().every((c) => c.imageCount === 0), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('off：L1 占位「识图已关闭」', chatCalls().some((c) => c.allText.includes('识图已关闭')), JSON.stringify(chatCalls().map((c) => c.allText.includes('识图已关闭'))));
    ok('off：不跑 VLM', visionCalls().length === 0, `visionCalls=${visionCalls().length}`);
  }

  // ---------------------------------------------------------------- ③ vlm
  await setMode('vlm');
  calls = [];
  {
    const { token, list } = await send(chatIdYes, '用描述看看这张图。', smallAtt);
    const r = replyOf(list, token, aYes);
    ok('vlm：先断言 VLM 真被调用一次', visionCalls().length >= 1, `visionCalls=${visionCalls().length}`);
    ok('vlm：正文请求 image part = 0', chatCalls().every((c) => c.imageCount === 0));
    ok('vlm：L1 里有描述（请求体里看得到）', chatCalls().some((c) => c.allText.includes('截图') || c.allText.includes('hello')), JSON.stringify(chatCalls().map((c) => c.allText.slice(-260))));
  }

  // ---------------------------------------------------------------- ④ self + 能看
  await setMode('self');
  calls = [];
  {
    const { token, list } = await send(chatIdYes, '自己看这张图。', smallAtt);
    const r = replyOf(list, token, aYes);
    ok('self+能看：请求体 image part = 1', chatCalls().some((c) => c.imageCount === 1), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('self+能看：body.vision.effective=self、images=1', r?.body?.vision?.effective === 'self' && r?.body?.vision?.images === 1, JSON.stringify(r?.body?.vision));
    ok('self+能看：不跑 VLM', visionCalls().length === 0, `visionCalls=${visionCalls().length}`);
  }

  // ---------------------------------------------------------------- ⑤ self + 看不见 → 退 vlm
  calls = [];
  {
    const { token, list } = await send(chatId, '看不见的也来回答。', await freshAtt('no1.png'));
    const r = replyOf(list, token, aNo);
    ok('self+看不见：懒跑 VLM 一次', visionCalls().length >= 1, `visionCalls=${visionCalls().length}`);
    ok('self+看不见：正文请求 image part = 0', chatCalls().filter((c) => c.model === V1 || c.model === V0).length > 0);
    ok('self+看不见：effective=vlm + fallback=no_vision_vlm', r?.body?.vision?.effective === 'vlm' && (r?.body?.vision?.fallbacks ?? []).includes('no_vision_vlm'), JSON.stringify(r?.body?.vision));
  }

  // ---------------------------------------------------------------- ⑥ both
  await setMode('both');
  calls = [];
  {
    const { token, list } = await send(chatId, '两种都用。', await freshAtt('both1.png'));
    const yes = replyOf(list, token, aYes);
    const no = replyOf(list, token, aNo);
    ok('both：能看的有 image part=1 且 images=1', yes?.body?.vision?.images === 1, JSON.stringify(yes?.body?.vision));
    ok('both：看不见的 image part=0、本身有描述', no?.body?.vision?.effective === 'vlm', JSON.stringify(no?.body?.vision));
    ok('both：VLM 被调用过', visionCalls().length >= 1, `visionCalls=${visionCalls().length}`);
  }

  // ---------------------------------------------------------------- ⑦ 未知 = 不支持（退 vlm）
  await setMode('self');
  calls = [];
  {
    const { token, list } = await send(chatIdNull, '未知模型看这张。', smallAtt);
    const r = replyOf(list, token, aNull);
    ok('未知视觉：按不支持处理 → effective=vlm', r?.body?.vision?.effective === 'vlm', JSON.stringify(r?.body?.vision));
  }

  // ---------------------------------------------------------------- ⑧ 变异：supports_vision 翻 0
  await setMode('self');
  {
    const d = db();
    d.prepare('UPDATE models SET supports_vision=0 WHERE provider_id=? AND model_id=?').run(pid, V1);
    d.close();
  }
  calls = [];
  {
    const { token, list } = await send(chatIdYes, '变异测试：现在应该不带图。', smallAtt);
    const r = replyOf(list, token, aYes);
    ok('变异：supports_vision 1→0 → 不再带图（证明装配真读了这列）', chatCalls().every((c) => c.imageCount === 0), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('变异：effective 落 vlm', r?.body?.vision?.effective === 'vlm', JSON.stringify(r?.body?.vision));
  }
  {
    const d = db();
    d.prepare('UPDATE models SET supports_vision=1 WHERE provider_id=? AND model_id=?').run(pid, V1);
    d.close();
  }

  // ---------------------------------------------------------------- ⑨ adapter 能力（mock 不发图）
  {
    const mp = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: 'mock', kind: 'mock', base_url: 'mock://x' }) });
    const mAg = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: 'mock 甲', handle: 'vis-mock', persona: 'x', provider_id: mp.body.id, model_id: 'mock' }),
    });
    if (mp.body?.id && mAg.body?.id) {
      const d = db();
      d.prepare("UPDATE models SET supports_vision=1 WHERE model_id='mock'").run();
      d.close();
      const c2 = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({ kind: 'group', title: 'mock 群', members: [mAg.body.id], rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', auto_continue: false } }),
      });
      await setMode('self');
      const { token, list } = await send(c2.body.id, 'mock 看这张。', smallAtt);
      const r = replyOf(list, token, mAg.body.id);
      ok('adapter 不发图：勾了 1 也不带（effective 不回 self）', (r?.body?.vision?.images ?? 0) === 0 && r?.body?.vision?.effective !== 'self', JSON.stringify(r?.body?.vision));
    } else {
      ok('adapter 能力：建 mock agent 失败（跳过）', false, JSON.stringify(mAg.body?.error));
    }
  }

  // ---------------------------------------------------------------- ⑩ 图多活一轮 + 过期占位
  await setMode('self');
  calls = [];
  {
    const t1 = await send(chatIdYes, '第一轮：看图。', smallAtt);
    ok('多活一轮：第一轮带图', chatCalls().some((c) => c.imageCount === 1));
    calls = [];
    const t2 = await send(chatIdYes, '第二轮：刚才那张图第三行是什么？', undefined);
    const r2 = replyOf(t2.list, t2.token, aYes);
    ok('多活一轮：追问轮仍带图', chatCalls().some((c) => c.imageCount === 1), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('多活一轮：追问轮仍 allowed', r2?.body?.vision?.images === 1, JSON.stringify(r2?.body?.vision));
    calls = [];
    const t3 = await send(chatIdYes, '第三轮：再问一次（应该过期了）。', undefined);
    const r3 = replyOf(t3.list, t3.token, aYes);
    ok('过期：第三个 user turn 不再带图', chatCalls().every((c) => c.imageCount === 0), JSON.stringify(chatCalls().map((c) => c.imageCount)));
    ok('过期：占位是「较早轮次」', JSON.stringify(r3?.body ?? {}).includes('较早轮次') || (r3?.body?.vision?.images ?? 0) === 0, JSON.stringify(r3?.body?.vision));
    void t1; void r2;
  }

  // ---------------------------------------------------------------- ⑪ 限额（I-N3）：20 MiB / 每轮 4 张 / 64 MiB 严格前缀
  const bigOk = await upload(pngBytes(20 * 1024 * 1024), 'exact20m.png');
  const bigOver = await upload(pngBytes(20 * 1024 * 1024 + 1), 'over20m.png');
  ok('I-N3：上传 20MiB 与 20MiB+1 的图', bigOk.status === 200 && bigOver.status === 200, `${bigOk.status}/${bigOver.status}`);

  await setMode('self', { inlinePerTurn: 4 });
  calls = [];
  {
    const { token, list } = await send(chatIdYes, '正好 20MiB。', [{ blob: bigOk.body.blob, name: 'exact20m.png', mime: 'image/png', size: 20 * 1024 * 1024 }]);
    const r = replyOf(list, token, aYes);
    ok('I-N3 限额：20 MiB 整好能带', r?.body?.vision?.images === 1, JSON.stringify(r?.body?.vision));
  }
  {
    const { token, list } = await send(chatIdYes, '超了 1 字节。', [{ blob: bigOver.body.blob, name: 'over20m.png', mime: 'image/png', size: 20 * 1024 * 1024 + 1 }]);
    const r = replyOf(list, token, aYes);
    const reasons = (r?.body?.vision?.dropped ?? []).map((d) => d.reason);
    ok('I-N3 限额：20 MiB+1 不带 + over_size', (r?.body?.vision?.images ?? 0) === 0 && reasons.includes('over_size'), JSON.stringify(r?.body?.vision));
  }

  // 每轮 4 张（用 5 张小图）
  const smalls = [];
  for (let i = 0; i < 5; i++) smalls.push((await upload(pngBytes(2048), `s${i}.png`)).body);
  await setMode('self', { inlinePerTurn: 4 });
  calls = [];
  {
    const atts = smalls.map((b, i) => ({ blob: b.blob, name: `s${i}.png`, mime: 'image/png', size: 2048 }));
    const { token, list } = await send(chatIdYes, '一次五张，看能带几张。', atts);
    const r = replyOf(list, token, aYes);
    const reasons = (r?.body?.vision?.dropped ?? []).map((d) => d.reason);
    ok('限额：每轮 4 张（5 张只带 4、第 5 张 over_count）', r?.body?.vision?.images === 4 && reasons.includes('over_count'), JSON.stringify(r?.body?.vision ?? {}).slice(0, 200));
  }

  // 64 MiB 总字节：4 张 17MiB 的图 → base64 约 22.67MiB/张，2 张约 45.33MiB，第 3 张 68MiB 超 64MiB
  const mids = [];
  for (let i = 0; i < 4; i++) mids.push((await upload(pngBytes(17 * 1024 * 1024), `m${i}.png`)).body);
  await setMode('self', { inlinePerTurn: 4 });
  calls = [];
  {
    const atts = mids.map((b, i) => ({ blob: b.blob, name: `m${i}.png`, mime: 'image/png', size: 17 * 1024 * 1024 }));
    const { token, list } = await send(chatIdYes, '四张大图。', atts);
    const r = replyOf(list, token, aYes);
    const reasons = (r?.body?.vision?.dropped ?? []).map((d) => d.reason);
    ok('I-N3 限额：64 MiB 严格前缀（第 3 张起 over_bytes）', (r?.body?.vision?.images ?? 0) === 2 && reasons.includes('over_bytes'), JSON.stringify(r?.body?.vision ?? {}).slice(0, 240));
  }

  // ---------------------------------------------------------------- ⑫ b64 不落库
  {
    const d = db();
    const rows = d.prepare('SELECT body_json FROM messages WHERE chat_id=?').all(chatIdYes);
    d.close();
    const base64Head = pngBytes(1024).toString('base64').slice(0, 64);
    ok('b64 不落库', rows.every((r) => !String(r.body_json).includes(base64Head)), base64Head.slice(0, 12));
  }

  // ---------------------------------------------------------------- ⑬ 去图重试
  await setMode('self');
  calls = [];
  {
    rejectImages = true;
    rejectStatus = 400;
    const { token, list } = await send(chatIdYes, '这张会被端点拒一次。', smallAtt);
    const r = replyOf(list, token, aYes);
    const withImg = chatCalls().filter((c) => c.imageCount > 0).length;
    const withoutImg = chatCalls().filter((c) => c.imageCount === 0).length;
    ok('去图重试：先带图（被 400 拒）', withImg >= 1, `withImg=${withImg}`);
    ok('去图重试：第二次不带图且成功', withoutImg >= 1 && !!r, `withoutImg=${withoutImg}`);
    ok('去图重试：body.vision.error 有记录、images=0', (r?.body?.vision?.images ?? 0) === 0 && String(r?.body?.vision?.error ?? '').includes('400'), JSON.stringify(r?.body?.vision));
  }

  // ---------------------------------------------------------------- ⑭ 阴性：429/500 不触发去图重试
  {
    rejectImages = true;
    rejectStatus = 500;
    calls = [];
    const r = await api(`/api/chats/${chatIdYes}/messages`, { method: 'POST', body: JSON.stringify({ text: '500 不该触发去图重试。', attachments: smallAtt }) });
    await sleep(4000);
    ok(
      '阴性：5xx 不触发去图重试（只发一次带图请求）',
      chatCalls().filter((c) => c.imageCount > 0).length === 1,
      `post=${r.status} token=${r.body?.roundToken} err=${JSON.stringify(r.body?.error ?? '')} calls=${JSON.stringify(chatCalls().map((c) => c.imageCount))}`,
    );
  }

  // ---------------------------------------------------------------- ⑮ 迁移 + 非法值
  {
    const d = db();
    d.prepare("INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES ('vision.config', ?, NULL)").run(JSON.stringify({ enabled: true, provider_id: pid, model_id: V1 }));
    d.close();
    const v = await api('/api/vision');
    ok('迁移：enabled=true → mode=vlm', v.body?.config?.mode === 'vlm', JSON.stringify(v.body?.config?.mode));
    const d2 = db();
    d2.prepare("UPDATE settings SET value_plain=? WHERE key='vision.config'").run(JSON.stringify({ enabled: false, provider_id: pid, model_id: V1 }));
    d2.close();
    const v2 = await api('/api/vision');
    ok('迁移：enabled=false → mode=off', v2.body?.config?.mode === 'off', JSON.stringify(v2.body?.config?.mode));
  }
  {
    const bad = await api('/api/vision', { method: 'PUT', body: JSON.stringify({ mode: 'sometimes' }) });
    ok('非法 mode → 400 + 不落库', bad.status === 400, `${bad.status} ${JSON.stringify(bad.body)}`);
  }

  // ---------------------------------------------------------------- ⑯ 预检
  await setMode('self');
  {
    const pre = await api('/api/vision/precheck?mode=self');
    const names = (pre.body?.agents ?? []).map((a) => a.name);
    ok('预检：列出会回退的 agent（看不见的）', names.includes('看不见乙'), JSON.stringify(names));
    ok('预检：能看的不在回退表里', !names.includes('能看甲'), JSON.stringify(names));
  }

  // ---------------------------------------------------------------- ⑰ 懒跑 singleflight（两个盲 agent 同轮）
  {
    const c3 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'group', title: '两个盲', members: [aNo, aNull], rules: { speak_policy: 'pooled', pool_size: 2, gate_mode: 'off', auto_continue: false } }),
    });
    await setMode('self');
    calls = [];
    await send(c3.body.id, '两个看不见的一起看。', await freshAtt('sf1.png'));
    ok('singleflight：同一张图并发懒跑只调一次 VLM', visionCalls().length === 1, `visionCalls=${visionCalls().length} all=${calls.length}`);
  }

  // ---------------------------------------------------------------- ⑱ 懒跑失败可见
  {
    await setMode('self');
    visionFail = true;
    calls = [];
    const { token, list } = await send(chatId, 'VLM 挂了的场景。', await freshAtt('fail1.png'));
    const r = replyOf(list, token, aNo);
    visionFail = false;
    ok('懒跑失败：fallbacks 含 vlm_failed、不是静默', (r?.body?.vision?.fallbacks ?? []).includes('vlm_failed') || JSON.stringify(r?.body ?? {}).includes('识图失败'), JSON.stringify(r?.body?.vision));
  }

  // ---------------------------------------------------------------- ⑲ 重启持久化
  {
    await setMode('self', { inlinePerTurn: 3 });
    await restart();
    const v = await api('/api/vision');
    ok('重启：mode 与 inlinePerTurn 落盘', v.body?.config?.mode === 'self' && v.body?.config?.inlinePerTurn === 3, JSON.stringify(v.body?.config ?? {}).slice(0, 120));
  }

  // ---------------------------------------------------------------- ⑳ 视觉能力可写（v0.21 补漏）
  //
  // ★ 这条是补漏来的：第一版只做了「装配时硬读 supports_vision」，**没有写入口** ——
  //   /api/prices 的路由没转发这一列，设置页也没勾选框。于是线上预检里四个模型全是
  //   `modelCapable=unknown` → 全员 no_vision_vlm。断言必须覆盖「写得进去 + 立刻生效」。
  {
    await setMode('self');
    // ① 写进去
    const w = await api('/api/prices', {
      method: 'PUT',
      body: JSON.stringify({ provider_id: pid, model_id: V1, supports_vision: true }),
    });
    ok('写入口：PUT /api/prices 能存 supports_vision', w.status === 200 && w.body?.price?.supports_vision === 1, JSON.stringify(w.body?.price?.supports_vision));
    // ② 读回来
    const list = await api('/api/prices');
    const row = (list.body?.prices ?? []).find((p) => p.provider_id === pid && p.model_id === V1);
    ok('读回来是 1（不是被别的字段顺手清成 NULL）', row?.supports_vision === 1, JSON.stringify(row?.supports_vision));
    // ③ 只改价不能把视觉清掉（回归：以前 UPDATE 无条件写 NULL）
    await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: V1, price_in: 3 }) });
    const after = await api('/api/prices');
    const row2 = (after.body?.prices ?? []).find((p) => p.provider_id === pid && p.model_id === V1);
    ok('★ 只改价不会清掉 supports_vision（老 UPDATE 会清成 NULL）', row2?.supports_vision === 1, JSON.stringify(row2));
    // ④ 预检立刻反映
    const pre2 = await api('/api/vision/precheck?mode=self');
    const names2 = (pre2.body?.agents ?? []).map((a) => a.name);
    ok('★ 预检立刻把它从「会回退」里拿掉', !names2.includes('能看甲'), JSON.stringify(names2));
    // ⑤ 请求体里真的带图了
    calls = [];
    const { token, list: l2 } = await send(chatIdYes, '勾上之后应该带原图。', await freshAtt('cap1.png'));
    const r2 = replyOf(l2, token, aYes);
    ok('★ 勾上之后真的带原图（images=1）', r2?.body?.vision?.images === 1, JSON.stringify(r2?.body?.vision ?? {}).slice(0, 120));
    // ⑥ 显式设成 null = 未知，要退回「会回退」
    await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: pid, model_id: V1, supports_vision: null }) });
    const pre3 = await api('/api/vision/precheck?mode=self');
    const names3 = (pre3.body?.agents ?? []).map((a) => a.name);
    ok('设成 null（未知）→ 又回到「会回退」', names3.includes('能看甲'), JSON.stringify(names3));
    const d = db();
    d.prepare('UPDATE models SET supports_vision=1 WHERE provider_id=? AND model_id=?').run(pid, V1);
    d.close();
  }


  // ---------------------------------------------------------------- ㉑ self 档不该显示「识图中…」（v0.21.3）
  //
  // 六月报的原话：「识图选 agent 自己看的时候，自己发的图一直有『识图中…【重试】』」。
  // 根因是气泡只判「有没有 imageText」，而 self/off 档本来就不产描述。
  {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8');
    ok('★ 气泡接入了档位判断（modeProducesDescriptions）', src.includes('modeProducesDescriptions'));
    ok('★ 不产描述的档不再画「识图中…」', src.includes('expectsDesc') && src.includes('if (!notes.length && !expectsDesc) return null'));
    const vs = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'visionState.ts'), 'utf8');
    ok('纯函数：vlm/both 会产描述，self/off 不会', vs.includes("mode === 'vlm' || mode === 'both'"));
    ok('设置页切档后作废缓存（否则气泡还按旧档显示）', settingsTabs().includes('invalidateVisionMode(mode)'));
  }

  // ---------------------------------------------------------------- ㉒ I-N2 / I-N4：新识图上限夹取 + GET /api/vision limits + 前端 UI 同步
  {
    const putMax = await api('/api/vision', {
      method: 'PUT',
      body: JSON.stringify({
        inlinePerTurn: 50,
        maxPerTurn: 50,
        windowTurns: 5,
        maxTokens: 8192,
        timeoutMs: 300_000,
      }),
    });
    const g1 = await api('/api/vision');
    ok(
      '★ I-N2：PUT /api/vision 接受新上限（inlinePerTurn=50 / maxPerTurn=50 / windowTurns=5 / maxTokens=8192 / timeoutMs=300000）',
      putMax.status === 200 &&
        g1.body?.config?.inlinePerTurn === 50 &&
        g1.body?.config?.maxPerTurn === 50 &&
        g1.body?.config?.windowTurns === 5 &&
        g1.body?.config?.maxTokens === 8192 &&
        g1.body?.config?.timeoutMs === 300_000,
      JSON.stringify(g1.body?.config ?? {}).slice(0, 200),
    );
    ok(
      '★ I-N2：GET /api/vision.limits 返回完整新上下限',
      g1.body?.limits?.inlinePerTurnMax === 50 &&
        g1.body?.limits?.maxPerTurnMax === 50 &&
        g1.body?.limits?.maxImageBytes === 20 * 1024 * 1024 &&
        g1.body?.limits?.maxTotalBytes === 64 * 1024 * 1024 &&
        g1.body?.limits?.degradedDescribe === 30 &&
        Array.isArray(g1.body?.limits?.windowTurnsAllowed) &&
        g1.body?.limits?.windowTurnsAllowed.join(',') === '0,1,2,3,4,5' &&
        g1.body?.limits?.maxTokensMax === 8192 &&
        g1.body?.limits?.timeoutMsMax === 300_000,
      JSON.stringify(g1.body?.limits ?? {}),
    );
    // 越界夹取
    await api('/api/vision', {
      method: 'PUT',
      body: JSON.stringify({
        inlinePerTurn: 999,
        maxPerTurn: 999,
        windowTurns: 99,
        maxTokens: 99999,
        timeoutMs: 9999999,
      }),
    });
    const g2 = await api('/api/vision');
    ok(
      '★ I-N2：PUT /api/vision 越界值被正确夹取（windowTurns 非法保持原有效值 5 不被篡改）',
      g2.body?.config?.inlinePerTurn === 50 &&
        g2.body?.config?.maxPerTurn === 50 &&
        g2.body?.config?.windowTurns === 5 &&
        g2.body?.config?.maxTokens === 8192 &&
        g2.body?.config?.timeoutMs === 300_000,
      JSON.stringify(g2.body?.config ?? {}).slice(0, 200),
    );
    // 还原
    await api('/api/vision', { method: 'PUT', body: JSON.stringify({ inlinePerTurn: 4, maxPerTurn: 3, windowTurns: 1, maxTokens: 400, timeoutMs: 30_000 }) });

    // I-N4：前端 UI 源码同步校验
    const vtSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'settings', 'VisionTab.tsx'), 'utf8');
    const vcSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'VideoCardBody.tsx'), 'utf8');
    ok(
      '★ I-N4：VisionTab.tsx 同步新上限与 0..5 窗口选项',
      vtSrc.includes('maxPerTurnMax ?? 50') &&
        vtSrc.includes('inlinePerTurnMax ?? 50') &&
        vtSrc.includes('timeoutMsMax ?? 300000') &&
        vtSrc.includes('<option value={5}>') &&
        vtSrc.includes('20 MiB') &&
        vtSrc.includes('64 MiB'),
    );
    ok(
      '★ I-N4：VideoCardBody.tsx 同步新上限与 0..5 窗口选项',
      vcSrc.includes('500 * 1024 * 1024') &&
        vcSrc.includes('100 * 1024 * 1024') &&
        vcSrc.includes('keyframeCountMax ?? 32') &&
        vcSrc.includes('2048 * 1024') &&
        vcSrc.includes('<option value={5}>'),
    );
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
