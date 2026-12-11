// 探针：`GET /api/ext/chats/:id/wait` 的超时语义（v1.9.2 · 批 3-2）
//
// 要回答的问题（KNOWN-ISSUES 二·十六 #4）：
//   「服务端允许 240 秒、插件默认只发 60」—— 谁先掐？PodChat 侧会不会提前收线？
//
// 本探针只测**服务端这一层能测的部分**（约 12 秒）：
//   ① `timeoutSec` 真的当 deadline 用：给 1 秒就在 ~1 秒回，给 3 秒就在 ~3 秒回
//      （两档能同时钉住「没有隐藏的 60 秒下限」与「不是等到某一轮结束才回」）
//   ② 上限 240 是**源码级**确认（ext.ts 里夹取）；运行时把 240 跑满要等 4 分钟，不进探针
//
// ★ 它**测不到** DSH / zcode 两边的工具层会不会掐 —— 那要在两个工具里各手动调一次
//   `podchat_wait(timeoutSec=60/120/240)`，看回执 `spentMs` 有没有被截（见脚本末尾清单）。
//
// 用法：node scripts/probe-wait-cap.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'wait-cap-data');
fs.rmSync(DATA, { recursive: true, force: true });

const PORT = await freePort(14920);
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
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

const rows = [];
function row(name, want, got, pass, extra = '') {
  rows.push({ name, want, got, pass });
  console.log(`${pass ? '[OK]' : '[NG]'} ${name} — 期望 ${want}，实测 ${got}${extra ? `（${extra}）` : ''}`);
}

let code = 0;
try {
  let ready = null;
  for (let i = 0; i < 150; i++) {
    try { const h = await api('/api/health'); if (h.status === 200) { ready = h.body; break; } } catch { /* 还没起来 */ }
    await sleep(200);
  }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-300));
  console.log('服务起来：version', ready.version, '/ schema', ready.schema?.version);

  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });

  const extAg = (await api('/api/agents', { method: 'POST', ...json({ name: '等待探针', handle: uniqueHandle('wc'), kind: 'external' }) })).body;
  const key = (await api('/api/external/keys', { method: 'POST', ...json({ agentId: extAg.id, name: 'probe' }) })).body.secret;
  const hostAg = (await api('/api/agents', { method: 'POST', ...json({ name: '等待宿主', handle: uniqueHandle('wh'), persona: '说话很短。', provider_id: 'p_mock', model_id: 'mock-echo' }) })).body;
  const chat = (await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group', title: '等待上限探针', members: [extAg.id, hostAg.id],
      rules: { speak_policy: 'pooled', pool_size: 1, max_speakers_per_round: 1, gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_seconds: 0 },
    }),
  })).body;

  const extWait = (qs) => {
    const t0 = Date.now();
    return fetch(`${BASE}/api/ext/chats/${chat.id}/wait?${qs}`, { headers: { Authorization: `Bearer ${key}` } })
      .then(async (r) => ({ status: r.status, body: JSON.parse(await r.text()), spentMs: Date.now() - t0 }));
  };

  // ① deadline 语义：1 秒档与 3 秒档各自按档返回
  const w1 = await extWait('since=0&untilQuiet=1&timeoutSec=1');
  row('① timeoutSec=1 → ~1 秒回 timeout', '700~2500ms', `${w1.spentMs}ms`, w1.spentMs >= 700 && w1.spentMs <= 2500 && w1.body?.reason === 'timeout', `reason=${w1.body?.reason}`);
  const w3 = await extWait('since=0&untilQuiet=1&timeoutSec=3');
  row('① timeoutSec=3 → ~3 秒回（档位真的起作用，没有隐藏下限）', '2000~6000ms', `${w3.spentMs}ms`, w3.spentMs >= 2000 && w3.spentMs <= 6000 && w3.body?.reason === 'timeout', `reason=${w3.body?.reason}`);
  row('① 两档回执都是 timedOut=true', 'true / true', `${w1.body?.timedOut} / ${w3.body?.timedOut}`, w1.body?.timedOut === true && w3.body?.timedOut === true);

  // ② 上限 240：源码级确认（运行时跑满要 4 分钟，不属于快探针）
  {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'api', 'ext.ts'), 'utf8');
    const clamp = /Math\.min\(\s*240/.test(src) || /240\s*:\s*(?:timeoutSec|sec)/.test(src) || /timeoutSec[^\n]{0,80}240/.test(src);
    row('② ext.ts 里把 timeoutSec 夹在 240', '有夹取', clamp ? '有' : '没找到', clamp);
  }

  const out = {
    at: new Date().toISOString(),
    server: { version: ready.version, PORT },
    rows,
    conclusion: 'PodChat 服务端：timeoutSec 作为 deadline 逐档生效（1s→~1s、3s→~3s），上限 240 在 ext.ts 夹取。DSH / zcode 工具层未测。',
  };
  fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'tmp', 'probe-wait-cap.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');

  const fail = rows.filter((r) => !r.pass).length;
  console.log(`\n等待上限探针：${rows.length - fail}/${rows.length} 通过 → tmp/probe-wait-cap.json`);
  if (fail) code = 1;
} catch (e) {
  console.log('探针失败：' + (e?.message ?? e));
  console.log(boot.slice(-400));
  code = 1;
} finally {
  child.kill();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`
仍需人工确认的两格（本探针覆盖不到）：
  1. DSH 侧 podchat_wait(timeoutSec=60 / 120 / 240) → 看回执 spentMs 是否等于预期档
  2. zcode 侧同样三档 → 同上
两格都不被截，才可以把插件默认 60 提到 120（改 dsh-podchat-ext 另开一条）。
`);
process.exit(code);
