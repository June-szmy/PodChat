// P0 验收 · 流式中途 kill 进程 → 重启后无僵尸 typing 气泡
// 用法：node scripts/accept-reconcile.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'accept-data');
const PORT = await freePort(14599);
const BASE = `http://127.0.0.1:${PORT}`;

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

async function waitFor(fn, timeout = 20000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function startServer(env = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 25000) {
  return waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, timeout);
}

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  console.log('\n=== P0 验收：流式中途 kill → 重启 reconcile ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  // 1) 冷启动（mock 慢一点，保证能抓到 streaming）
  let s = startServer({ PODCHAT_MOCK_DELAY_MS: '1500', PODCHAT_MOCK_CHUNK_MS: '250' });
  ok('冷启动成功', !!(await waitReady()), `port=${PORT}`);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const boot = await api('/api/bootstrap');
  const chatId = boot.body.chats[0].id;

  // 2) 发一条，抓到 streaming 后立即 kill -9
  const send = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '这条我要中途杀掉' }) });
  ok('发起一轮', send.status === 200);

  const streaming = await waitFor(async () => {
    const r = await api(`/api/chats/${chatId}/messages?limit=5`);
    return (r.body.messages || []).find((m) => m.status === 'streaming' || m.status === 'queued') || null;
  }, 15000);
  ok('抓到未完成消息', !!streaming, streaming ? `status=${streaming.status}` : '没抓到');
  const stuckId = streaming?.id;

  s.child.kill('SIGKILL');
  await sleep(600);
  console.log('   [kill] 进程已硬杀');

  // 3) 直接读库确认确实是「僵尸」状态
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  const before = db.prepare('SELECT id, status FROM messages WHERE status IN (\'streaming\',\'queued\')').all();
  ok('库里留有待 reconcile 的消息', before.length > 0, `count=${before.length}`);
  db.close();

  // 4) 重启
  s = startServer();
  const ready = await waitReady();
  ok('重启成功', !!ready);

  // 5) reconcile 生效：无 queued/streaming 残留
  const { DatabaseSync: DS2 } = await import('node:sqlite');
  await sleep(300);
  const db2 = new DS2(path.join(DATA, 'app.db'));
  const after = db2.prepare("SELECT id, status FROM messages WHERE status IN ('streaming','queued')").all();
  const interrupted = db2.prepare("SELECT COUNT(*) AS n FROM messages WHERE status='interrupted'").get();
  db2.close();
  ok('重启后无 queued/streaming 残留', after.length === 0, `残留=${after.length}`);
  ok('这些消息已标 interrupted', interrupted.n > 0, `interrupted=${interrupted.n}`);
  if (stuckId) {
    const r = await api(`/api/chats/${chatId}/messages?limit=50`);
    const m = (r.body.messages || []).find((x) => x.id === stuckId);
    ok('前端拿到的状态是 interrupted（不会一直转圈）', m?.status === 'interrupted', `status=${m?.status}`);
  }

  s.child.kill('SIGTERM');
  await sleep(300);

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
