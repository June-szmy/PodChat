// 探针：`wait` 的 120 秒档会不会被 Node / Fastify / fetch 提前掐断
//
// 为什么单独一支（v1.9.2 收尾后被第三方评审点了名）：
//   快探针 `probe-wait-cap.mjs` 只测 1s / 3s，证明「deadline 逐档生效」，
//   但证明不了「长连接能挂住」—— Node 的 headersTimeout / keepAliveTimeout、
//   Fastify 层、客户端 fetch 任何一层掐了，60 秒以上的 wait 都会静默失败。
//   本探针真挂 120 秒：实测 120273ms / HTTP 200 / reason=timeout。
//
// 运行约 2 分钟，**不在验收清单里**（不当成每轮必跑）。
//
// 用法：node scripts\probe-wait-long.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'wait-long-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14950);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (b) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'],
});
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

const rows = [];
const row = (name, want, got, pass) => { rows.push({ name, want, got, pass }); console.log(`${pass ? '[OK]' : '[NG]'} ${name} — 期望 ${want}，实测 ${got}`); };

try {
  let ready = null;
  for (let i = 0; i < 150; i++) { try { const h = await api('/api/health'); if (h.status === 200) { ready = h.body; break; } } catch { /* */ } await sleep(200); }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-300));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
  const extAg = (await api('/api/agents', { method: 'POST', ...json({ name: '长等探针', handle: uniqueHandle('wl'), kind: 'external' }) })).body;
  const key = (await api('/api/external/keys', { method: 'POST', ...json({ agentId: extAg.id, name: 'long' }) })).body.secret;
  const hostAg = (await api('/api/agents', { method: 'POST', ...json({ name: '长等宿主', handle: uniqueHandle('lh'), persona: '短。', provider_id: 'p_mock', model_id: 'mock-echo' }) })).body;
  const chat = (await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '长等', members: [extAg.id, hostAg.id], rules: { speak_policy: 'pooled', pool_size: 1, max_speakers_per_round: 1, gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_seconds: 0 } }) })).body;

  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/ext/chats/${chat.id}/wait?since=0&untilQuiet=1&timeoutSec=120`, { headers: { Authorization: `Bearer ${key}` } });
  const spent = Date.now() - t0;
  const body = JSON.parse(await res.text());
  row('timeoutSec=120 一直挂着，没在第 60 秒被掐', '≥110000ms 且 200', `${spent}ms / ${res.status} / reason=${body?.reason}`, spent >= 110_000 && res.status === 200 && body?.reason === 'timeout');
  row('回执 timedOut=true（是 deadline 到点，不是断线）', 'true', String(body?.timedOut), body?.timedOut === true);

  fs.writeFileSync(path.join(ROOT, 'tmp', 'probe-wait-long.json'), JSON.stringify({ at: new Date().toISOString(), version: ready.version, rows }, null, 2) + '\n', 'utf8');
  const fail = rows.filter((r) => !r.pass).length;
  console.log(`\n长连接 120 秒：${rows.length - fail}/${rows.length} 通过`);
  process.exitCode = fail ? 1 : 0;
} catch (e) {
  console.log('失败：' + (e?.message ?? e));
  console.log(boot.slice(-400));
  process.exitCode = 1;
} finally {
  child.kill();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* */ }
}
