// v0.14.7 验收 · 单 turn 回复超时是全局设置
//
// 规则（DESIGN §7.6 补充）：
//   · 默认 60 秒；设置项 `llm.turn_timeout_ms`（毫秒）
//   · **0 / 留空 = 不设超时**（用户原话：「有刹车应该不怕耗时过长」）
//   · 每轮开始时现读 → 改完下一轮就生效，不用重启
//   · 到点 abort：这一轮落 status='error'，**已产出的字保留**
//
// 用 mock provider 的 chunkDelayMs 造慢流，不需要假 HTTP 端点。
// 用法：npx tsx scripts/accept-turn-timeout.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'timeout-data');
// ★ v0.16：系统分配端口（写死撞过 Windows 保留段）
const PORT = await freePort(14820);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push(!!cond);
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
async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}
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
const msgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=100&read=0`).then((r) => r.body.messages ?? []);
async function waitTurn(chatId, roundToken, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const mine = list.filter((m) => (roundToken ? m.roundToken === roundToken : true) && m.senderKind === 'agent');
    if (mine.length && !busy) return mine[mine.length - 1];
    await sleep(150);
  }
  return null;
}

const SLOW_TEXT = '慢回答测试。'.repeat(24); // 144 字 → 24 块
const CHUNK_MS = 120; // ≈ 2.9 秒吐完

fs.rmSync(DATA, { recursive: true, force: true });
console.log('\n=== v0.14.7 验收：单 turn 超时 ===\n');

let srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '慢鸟', handle: uniqueHandle('slow'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body.id;

// ================================================================ ① 读默认值
console.log('--- ① 默认值 / 校验 ---');
const def = await api('/api/limits');
ok('默认 60 秒（和 v0.14.6 之前一致）', def.status === 200 && def.body.turnTimeoutMs === 60000, JSON.stringify(def.body));
ok('同时给出默认值与上限（前端不写死数字）', def.body.defaultTurnTimeoutMs === 60000 && def.body.maxTurnTimeoutMs === 3600000, `${def.body.defaultTurnTimeoutMs}/${def.body.maxTurnTimeoutMs}`);
const badNeg = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: -1 }) });
ok('（对照）负数 → 400', badNeg.status === 400, `status=${badNeg.status}`);
const badBig = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: 4_000_000 }) });
ok('（对照）超过 1 小时 → 400', badBig.status === 400, `status=${badBig.status} ${String(badBig.body.error ?? '')}`);
const badMissing = await api('/api/limits', { method: 'PUT', body: JSON.stringify({}) });
ok('（对照）没给字段 → 400', badMissing.status === 400, `status=${badMissing.status}`);

// ================================================================ ② 2 秒超时
console.log('\n--- ② 设 2 秒 → 慢回答被中断、已产出的字保留 ---');
const set2 = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: 2000 }) });
ok('设置 2 秒', set2.status === 200 && set2.body.turnTimeoutMs === 2000, JSON.stringify(set2.body));
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: SLOW_TEXT, chunkDelayMs: CHUNK_MS }) });
const t0 = Date.now();
const sent1 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '慢慢说，让我看看超时' }) });
const turn1 = await waitTurn(chatId, sent1.body.roundToken, 15000);
const elapsed1 = Date.now() - t0;
ok('这一轮真的失败了（status=error）', !!turn1 && turn1.status === 'error', turn1 ? `status=${turn1.status}` : '（没等到）');
ok('★ 2 秒左右就断（不是等 60 秒，也不是跑完 3 秒）', elapsed1 < 3500 && elapsed1 > 1200, `${elapsed1}ms`);
ok('★★ 已产出的部分文字保留下来（不是丢弃）', !!turn1 && String(turn1.body?.text ?? '').length > 0, `${String(turn1.body?.text ?? '').length} 字`);
ok('★ 而且确实没说完（保留 < 全文）', !!turn1 && String(turn1.body?.text ?? '').length < SLOW_TEXT.length, `${String(turn1.body?.text ?? '').length}/${SLOW_TEXT.length}`);

// ================================================================ ③ 0 = 不设超时
console.log('\n--- ③ 0 = 不设超时 → 慢回答能说完 ---');
const set0 = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: 0 }) });
ok('设置 0', set0.status === 200 && set0.body.turnTimeoutMs === 0, JSON.stringify(set0.body));
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: SLOW_TEXT, chunkDelayMs: CHUNK_MS }) });
const t1 = Date.now();
const sent2 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '这次别打断' }) });
const turn2 = await waitTurn(chatId, sent2.body.roundToken, 20000);
const elapsed2 = Date.now() - t1;
ok('★★ 没有超时：跑完（status=done）', !!turn2 && turn2.status === 'done', turn2 ? `status=${turn2.status}` : '（没等到）');
ok('★★ 全文都回来了（不是被截断）', !!turn2 && String(turn2.body?.text ?? '').startsWith(SLOW_TEXT.slice(0, 20)), `${String(turn2.body?.text ?? '').length}/${SLOW_TEXT.length} 字`);
ok('确实跑过了原来的 2 秒线（说明真的没定时器）', elapsed2 > 2200, `${elapsed2}ms`);

// ================================================================ ④ 空 / null / 重启持久化
console.log('\n--- ④ 留空 / null / 重启 ---');
const setNull = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: null }) });
ok('null → 0（不设超时）', setNull.status === 200 && setNull.body.turnTimeoutMs === 0, JSON.stringify(setNull.body));
const setEmpty = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: '' }) });
ok('空字符串 → 0', setEmpty.status === 200 && setEmpty.body.turnTimeoutMs === 0, JSON.stringify(setEmpty.body));
const set5 = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: 5000 }) });
ok('设 5 秒（重启前）', set5.status === 200 && set5.body.turnTimeoutMs === 5000, JSON.stringify(set5.body));
srv.child.kill('SIGTERM');
await sleep(600);
srv = startServer();
if (!(await ready())) {
  console.log('[重启失败]\n' + srv.getOut().slice(-1500));
  process.exit(1);
}
const afterRestart = await api('/api/limits');
ok('★ 重启后设置还在（5000）', afterRestart.body.turnTimeoutMs === 5000, JSON.stringify(afterRestart.body));

// 收尾：恢复默认，别给后面的套件留脏设置
const reset = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ turnTimeoutMs: 60000 }) });
ok('收尾恢复默认 60 秒', reset.status === 200 && reset.body.turnTimeoutMs === 60000, JSON.stringify(reset.body));

// ================================================================ 收尾
srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n回复超时：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
