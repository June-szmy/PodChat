// 口令口限流与异步 scrypt 验收（v1.9.1）
//
// 守的是两条：
//   ① `/api/unlock` / `/api/passphrase` 连续错口令要被挡住（10 分钟 8 次 → 锁 5 分钟，锁期不续期）
//   ② 口令派生改异步后不再阻塞事件循环，且「解锁 / 改口令 / lock」整段单飞
//
// ★ 锁时长用 `PODCHAT_AUTH_LOCK_MS=1500` 缩短，不然要真等 5 分钟。
// ★ 只走 HTTP API + 一个单元级计数测试（`authlimit` 是纯函数模块，不碰库）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-unlock-limit.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'unlock-limit-data');
const PORT = await freePort(14661);
const BASE = `http://127.0.0.1:${PORT}`;
const LOCK_MS = 1500;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, retryAfter: res.headers.get('retry-after') };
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

const unlock = (passphrase) => api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase }) });
const change = (oldPassphrase, newPassphrase) => api('/api/passphrase', { method: 'POST', body: JSON.stringify({ oldPassphrase, newPassphrase }) });
const locked = async () => (await api('/api/bootstrap')).body.lock.locked;

async function main() {
  console.log('\n=== 口令口限流与异步 scrypt（v1.9.1）===\n');

  // ---------------- ① 单元：源地址归一 + 两种写法共用一份计数
  {
    const m = await import('../apps/server/src/core/authlimit.ts');
    const k1 = m.authLimitKey('::1');
    const k2 = m.authLimitKey('::ffff:127.0.0.1');
    const k3 = m.authLimitKey('127.0.0.1');
    ok('源地址归一：::1 / ::ffff: / 裸 v4 同一个桶', k1 === k2 && k2 === k3 && k1 === 'local', `${k1}|${k2}|${k3}`);
    m.resetAuthLimit();
    // 两种写法各错 4 次 → 合计第 9 次就该被挡（如果各算一份，就还能再试）
    for (let i = 0; i < 4; i++) m.noteAuthFailure('127.0.0.1');
    for (let i = 0; i < 4; i++) m.noteAuthFailure('::ffff:127.0.0.1');
    const st = m.checkAuthLimit('::1');
    ok('unlock / passphrase 共用一份计数（两种写法合计 8 次后封口）', st.blocked === true && st.retryAfterSec > 0, JSON.stringify(st));
    m.resetAuthLimit();
  }

  // ---------------- ② 源码：不再有同步 scrypt
  {
    const envSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'crypto', 'envelope.ts'), 'utf8');
    const vaultSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'crypto', 'vault.ts'), 'utf8');
    ok('源码里已无同步 scrypt 调用（派生改异步）', !envSrc.includes('crypto.scryptSync(') && !vaultSrc.includes('crypto.scryptSync('), '');
    ok('vault 的口令操作都在单飞闸里（withPassphraseOp）', vaultSrc.includes('withPassphraseOp') && vaultSrc.includes('function lock()'), '');
  }

  // ---------------- 起服务
  fs.rmSync(DATA, { recursive: true, force: true });
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_AUTH_LOCK_MS: String(LOCK_MS) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));

  const first = await unlock('first-pass');
  ok('首次解锁即设口令（不受失败计数影响）', first.status === 200 && (await locked()) === false, `${first.status}`);

  // ---------------- ③ 8 次错 → 第 9 次 429
  for (let i = 1; i <= 8; i++) {
    const r = await unlock('wrong-pass');
    if (i === 8) ok('前 8 次错口令都按 401 回（还没封）', r.status === 401, `第 ${i} 次 ${r.status}`);
  }
  const ninth = await unlock('wrong-pass');
  ok('★ 第 9 次 429 + Retry-After', ninth.status === 429 && Number(ninth.retryAfter) > 0, `${ninth.status} / ${ninth.retryAfter}`);

  // 锁期：正确口令也拒；且不续期（剩余秒数只会减）
  const okWhileLocked = await unlock('first-pass');
  ok('★ 锁期连正确口令也 429', okWhileLocked.status === 429, String(okWhileLocked.status));
  await sleep(400);
  const second429 = await unlock('wrong-pass');
  ok(
    '★ 锁期请求不续期（剩余秒数不增加）',
    second429.status === 429 && Number(second429.retryAfter) <= Number(ninth.retryAfter),
    `${ninth.retryAfter} → ${second429.retryAfter}`,
  );

  // 锁到期后能解
  await sleep(LOCK_MS + 400);
  const afterExpiry = await unlock('first-pass');
  ok('锁到期后正确口令能解', afterExpiry.status === 200 && (await locked()) === false, String(afterExpiry.status));

  // ---------------- ④ 异步派生：解锁期间健康检查不被拖住
  {
    const healths = [];
    const t0 = Date.now();
    const unlockP = unlock('first-pass');
    for (let i = 0; i < 6; i++) {
      const s = Date.now();
      healths.push(api('/api/health').then(() => Date.now() - s));
      await sleep(20);
    }
    const lat = await Promise.all(healths);
    await unlockP;
    const max = Math.max(...lat);
    ok('★ 解锁期间 /api/health 不阻塞（单次 < 500ms）', max < 500, `max=${max}ms，总耗时 ${Date.now() - t0}ms`);
  }

  // ---------------- ⑤ 并发改口令：整段单飞，恰好一次成功
  {
    const [a, b] = await Promise.all([change('first-pass', 'second-pass'), change('first-pass', 'second-pass')]);
    const okCount = [a, b].filter((r) => r.status === 200).length;
    ok('★ 并发两次改口令：恰好一次成功、另一次 401（单飞整段）', okCount === 1 && [a, b].some((r) => r.status === 401), `${a.status} / ${b.status}`);
    const newOk = await unlock('second-pass');
    ok('改完后新口令能解锁', newOk.status === 200 && (await locked()) === false, String(newOk.status));
    const oldBad = await unlock('first-pass');
    ok('改完后旧口令解不开（但已接近失败阈值时可能 429，两者都算拒）', oldBad.status === 401 || oldBad.status === 429, String(oldBad.status));
  }

  const passed = results.filter(Boolean).length;
  console.log(`\n口令口限流：${passed}/${results.length} 通过`);
  child.kill();
  process.exit(passed === results.length ? 0 : 1);
}

await main();
