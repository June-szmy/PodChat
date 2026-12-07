// 门控 prompt 里的「谁在说话」（v1.7.4）
//
// 守什么：`runGate` 拼最近 3 条时不许出现 ULID —— 用户标名字、自己标「我」、
//   别的 agent 标名字、外部 agent 标 `【名字·外部】`、查不到标「某人」。
//   病灶（2026-12-07 查证）：`orchestrator.ts` 的 `runGate` 原来直接拼 `m.sender_id`。
//
// 变异自查（去掉对应实现必须红，开工时手验过）：
//   把 `gateSpeaker(m, agent.id)` 换回 `` `${m.sender_id}：` `` → G3–G7 一起红。
//
// 用法：node scripts/accept-gate-speaker.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_PORT = await freePort(14771);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ULID_RE = /01[0-9A-HJKMNP-TV-Z]{24}/;

// ------------------------------------------------------------------ 单元 2 条（临时库）
{
  const UNIT_DATA = path.join(ROOT, 'tmp', 'gate-speaker-unit');
  fs.rmSync(UNIT_DATA, { recursive: true, force: true });
  process.env.DATA_DIR = UNIT_DATA;
  const { gateSpeaker } = await import('../apps/server/src/core/speaker.ts');
  ok('G1 自己那条标「我」', gateSpeaker({ sender_kind: 'agent', sender_id: 'SELF' }, 'SELF') === '我', '');
  ok(
    'G2 查不到的 agent 标「某人」（不回落 ULID）',
    gateSpeaker({ sender_kind: 'agent', sender_id: '01ZZZZZZZZZZZZZZZZZZZZZZZZZZ' }, 'SELF') === '某人',
    '',
  );
}

// ------------------------------------------------------------------ 假端点
let asked = [];
let gatePrompts = [];
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
    if ((req.url || '').includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-gate' }] }));
      return;
    }
    asked.push({ url: req.url, body });
    const isGate = body?.max_tokens === 24; // ★ 门控请求带 24（「8-token 判定」是输出口径，请求上限是 24）
    if (isGate) gatePrompts.push((body?.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : '[non-text]')).join('\n'));
    const content = isGate ? '{"speak":true,"reason":"ok"}' : '收到。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 20, completion_tokens: 8 }, choices: [] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

// ------------------------------------------------------------------ 起服务
const DATA = path.join(ROOT, 'tmp', 'gate-speaker-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14772);
const BASE = `http://127.0.0.1:${PORT}`;
const api = async (p, init) => {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
};
const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

try {
  let ready = null;
  for (let i = 0; i < 150; i++) {
    try {
      const h = await api('/api/health');
      if (h.status === 200) {
        ready = h.body;
        break;
      }
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-400));

  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/settings', { method: 'PUT', ...json({ enabled: true }) });

  const prov = await api('/api/providers', {
    method: 'POST',
    ...json({ kind: 'openai-compat', label: '假门控端点', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  const mkAgent = (name, handle, extra = {}) =>
    api('/api/agents', {
      method: 'POST',
      ...json({ name, handle, persona: '测试。', provider_id: prov.body.id, model_id: 'fake-gate', ...extra }),
    });
  const hA = uniqueHandle('ga');
  const hB = uniqueHandle('gb');
  const hX = uniqueHandle('gx');
  const A = (await mkAgent('门控甲', hA)).body;
  const B = (await mkAgent('门控乙', hB)).body;
  const X = (await mkAgent('外部丙', hX, { kind: 'external' })).body;
  ok('前置：外部 agent 建出来了（kind=external）', X?.kind === 'external', String(X?.kind));

  const chat = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title: '门控说话人探针群',
      members: [A.id, B.id, X.id],
      rules: {
        speak_policy: 'mention',
        pool_size: 3,
        max_speakers_per_round: 3,
        gate_mode: 'llm',
        agent_can_pass: true,
        auto_continue: false,
        cooldown_seconds: 0,
      },
    }),
  });
  const chatId = chat.body.id;
  const userName = (await api('/api/bootstrap')).body?.user?.name ?? '用户';

  /** 跑一轮并等它结束 */
  async function turn(text) {
    const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text }) });
    const round = r.body?.userMessage?.roundToken;
    for (let i = 0; i < 120; i++) {
      const list = (await api(`/api/chats/${chatId}/messages?limit=60&read=0`)).body.messages;
      const mine = list.filter((m) => m.roundToken === round);
      const live = mine.filter((m) => m.status === 'queued' || m.status === 'streaming');
      if (live.length === 0) {
        await sleep(250);
        return mine;
      }
      await sleep(150);
    }
    throw new Error('turn 没结束：' + text.slice(0, 16));
  }

  // ① B 说一句（制造「别人的话」）
  const t1 = await turn(`@${hB} 你好`);
  ok('前置：B 真的说了一句', t1.some((m) => m.senderKind === 'agent' && m.senderId === B.id), JSON.stringify(t1.map((m) => m.senderId).slice(0, 5)));
  // ② 外部 agent 直接插一条（不经轮次）
  const keyResp = await api('/api/external/keys', { method: 'POST', ...json({ agentId: X.id, name: 'gate-probe' }) });
  const extKey = keyResp.body?.secret ?? keyResp.body?.key;
  ok('前置：给外部 agent 发了钥匙', typeof extKey === 'string' && extKey.startsWith('pk_ext_'), String(keyResp.status));
  const extMsg = await fetch(`${BASE}/api/ext/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${extKey}` },
    body: JSON.stringify({ text: '我是群外进程。' }),
  });
  ok('前置：外部消息落进去了', extMsg.status === 200, String(extMsg.status));

  /**
   * ★ 窗口只有 3 条，而且**当轮那条排队占位**已经进库（`我：` 空正文），
   *   所以「B 的话」和「外部的话」不能同时出现在同一份门控 prompt 里 —— 分两轮验。
   */
  // ③ @A：窗口 = [外部丙, 用户, 占位] → 验用户名字 / 外部标签 / 无 ULID / 抓对请求
  gatePrompts = [];
  asked = [];
  await turn(`@${hA} 刚才谁说话了`);
  const p3 = gatePrompts[gatePrompts.length - 1] ?? '';
  ok('G3 用户那条标名字（不是 ULID）', p3.includes(`${userName}：`), p3.slice(0, 60));
  ok('G6 外部 agent 那条标【名字·外部】', p3.includes(`【${X.name}·外部】`), X.name);
  ok('G7 整个门控 prompt 里没有 ULID', !ULID_RE.test(p3), (p3.match(ULID_RE) ?? [])[0] ?? 'none');
  const gateReq = asked.find((a) => a.body?.max_tokens === 24);
  ok('G8 抓到的确实是门控请求（max_tokens=24，单条 user）', !!gateReq && (gateReq.body.messages ?? []).length === 1, String(gateReq?.body?.max_tokens));

  // ④ 让 B 再说一句，然后 @A：窗口 = [B 的话, 用户, 占位] → 验「别人的话标名字」
  await turn(`@${hB} 再补一句`);
  gatePrompts = [];
  await turn(`@${hA} 补充一句`);
  const p4 = gatePrompts[gatePrompts.length - 1] ?? '';
  ok('G4 别的 agent 那条标名字', p4.includes(`${B.name}：`), p4);

  // ⑤ 紧接着再 @A：窗口 = [用户, A 上一条, 占位] → 验「自己的话标我」
  gatePrompts = [];
  await turn(`@${hA} 再说一句`);
  const p5 = gatePrompts[gatePrompts.length - 1] ?? '';
  ok('G5 自己上一条标「我：」（带正文）', p5.includes('我：收到。'), p5);

  // ⑤ 切 local 档：不该再有门控请求
  await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ rules: { speak_policy: 'mention', pool_size: 3, max_speakers_per_round: 3, gate_mode: 'local', agent_can_pass: true, auto_continue: false, cooldown_seconds: 0 } }) });
  asked = [];
  await turn(`@${hA} 本地档还判吗`);
  ok('G9 local 档不调门控模型', asked.every((a) => a.body?.max_tokens !== 24), `requests=${asked.length}`);
} finally {
  child.kill();
  fake.close();
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n门控说话人：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：' + results.filter((r) => !r.pass).map((r) => r.name).join(' / '));
  process.exit(1);
}
