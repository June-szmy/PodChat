// v0.14.9 验收 · 空闲自动锁是设置项（5 / 10 / 30 / 60 / 从不上锁）
//
// 规则（DESIGN §11.2 补充）：
//   · 设置项 `crypto.autolock_minutes`；默认 30（和 v0.14.8 之前一样）
//   · **只收五档**：5 / 10 / 30 / 60，`0` = 从不上锁；别的值一律 400（写）/ 回落默认（读）
//   · 只对**口令模式**生效；`auto` 模式的 KEK 来自 configHome，空闲不清
//   · 每 60 秒的 tick **现读** → 改完不用重启
//
// ★ 为什么在这里验不到「真的 5 分钟后锁了」：分钟级的端到端要真等 5 分钟。
//   所以把判据抽成纯函数 `shouldAutoLock()` 直接 import（和 timeline / toolcards 同一路子），
//   再把「设置 → 判据」的接线用两条源码断言盯住（**改了设置但没接线的假绿**）。
//   这条边界写在 KNOWN-ISSUES 里，别当成已验。
//
// 用法：node scripts/accept-autolock.mjs（accept-all 会用 tsx 跑）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'autolock-data');
const PORT = await freePort(14831);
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

fs.rmSync(DATA, { recursive: true, force: true });
console.log('\n=== v0.14.9 验收：空闲自动锁可配 ===\n');

// 纯函数要在「没有库」的进程里 import —— 先指到 tmp，别碰 live 数据目录
process.env.DATA_DIR = DATA;
const { AUTOLOCK_OPTIONS, DEFAULT_AUTOLOCK_MINUTES, parseAutolockMinutes, shouldAutoLock } = await import(
  '../apps/server/src/core/autolock.ts'
);

// ================================================================ ① 档位与默认值
console.log('--- ① 档位 / 默认值 ---');
ok('五档就是 5 / 10 / 30 / 60 / 0', JSON.stringify(AUTOLOCK_OPTIONS) === JSON.stringify([5, 10, 30, 60, 0]), JSON.stringify(AUTOLOCK_OPTIONS));
ok('默认值是 30（跟 v0.14.8 之前一致）', DEFAULT_AUTOLOCK_MINUTES === 30, String(DEFAULT_AUTOLOCK_MINUTES));
ok('合法：5', parseAutolockMinutes(5) === 5, String(parseAutolockMinutes(5)));
ok('合法：字符串 "10" 也认', parseAutolockMinutes('10') === 10, String(parseAutolockMinutes('10')));
ok('合法：0 = 从不上锁', parseAutolockMinutes(0) === 0, String(parseAutolockMinutes(0)));
ok('非法：7（不在白名单）', parseAutolockMinutes(7) === null);
ok('非法：-5', parseAutolockMinutes(-5) === null);
ok('非法：30.5（非整数）', parseAutolockMinutes(30.5) === null);
ok('非法：abc / 空串 / null', parseAutolockMinutes('abc') === null && parseAutolockMinutes('') === null && parseAutolockMinutes(null) === null);

// ================================================================ ② 判据（纯函数）
console.log('\n--- ② shouldAutoLock 判据 ---');
const base = { locked: false, mode: 'passphrase', minutes: 5 };
ok('5 分钟 + 超一点点 → 锁', shouldAutoLock({ ...base, idleMs: 5 * 60_000 + 1 }) === true);
ok('正好 5:00 → **不**锁（严格大于）', shouldAutoLock({ ...base, idleMs: 5 * 60_000 }) === false);
ok('4 分 59 秒 → 不锁', shouldAutoLock({ ...base, idleMs: 5 * 60_000 - 1000 }) === false);
ok('★ 从不上锁（0）：空闲 10 小时也不锁', shouldAutoLock({ ...base, minutes: 0, idleMs: 10 * 3600_000 }) === false);
ok('已经锁了 → 不再重复锁', shouldAutoLock({ ...base, locked: true, idleMs: 99 * 60_000 }) === false);
ok('auto 模式 → 不锁（master.key 不该被清）', shouldAutoLock({ ...base, mode: 'auto', idleMs: 99 * 60_000 }) === false);
ok('30 分钟档：29 分钟不锁、31 分钟锁', shouldAutoLock({ ...base, minutes: 30, idleMs: 29 * 60_000 }) === false && shouldAutoLock({ ...base, minutes: 30, idleMs: 31 * 60_000 }) === true);

// ================================================================ ③ 接口
let srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

console.log('\n--- ③ 接口 ---');
const def = await api('/api/autolock');
ok('GET 默认 30', def.status === 200 && def.body.minutes === 30, JSON.stringify(def.body));
ok('GET 带上五档与默认值（前端下拉靠它）', JSON.stringify(def.body.options) === JSON.stringify([5, 10, 30, 60, 0]) && def.body.defaultMinutes === 30, JSON.stringify(def.body));

const bad = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 7 }) });
ok('PUT 7 → 400（白名单外）', bad.status === 400, JSON.stringify(bad.body));
const bad2 = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 'abc' }) });
ok('PUT "abc" → 400', bad2.status === 400, JSON.stringify(bad2.body));
const missing = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({}) });
ok('PUT 不带 minutes → 400（不静默改成默认）', missing.status === 400, JSON.stringify(missing.body));

const set5 = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 5 }) });
ok('PUT 5 → 生效', set5.status === 200 && set5.body.minutes === 5, JSON.stringify(set5.body));
ok('GET 回到 5', (await api('/api/autolock')).body.minutes === 5);
const set0 = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 0 }) });
ok('★ PUT 0 → 从不上锁', set0.status === 200 && set0.body.minutes === 0, JSON.stringify(set0.body));
ok('GET 读到 0', (await api('/api/autolock')).body.minutes === 0);

const set60 = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 60 }) });
ok('PUT 60 → 生效', set60.status === 200 && set60.body.minutes === 60, JSON.stringify(set60.body));

// ================================================================ ④ 重启持久化
console.log('\n--- ④ 重启持久化 ---');
srv.child.kill('SIGTERM');
await sleep(600);
srv = startServer();
if (!(await ready())) {
  console.log('[重启失败]\n' + srv.getOut().slice(-1500));
  process.exit(1);
}
ok('★ 重启后还是 60', (await api('/api/autolock')).body.minutes === 60, JSON.stringify((await api('/api/autolock')).body));

// ================================================================ ⑤ 接线（防「改了设置但没接上」）
console.log('\n--- ⑤ 接线断言 ---');
const mainSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'main.ts'), 'utf8');
ok('main.ts 走 readAutolockMinutes / shouldAutoLock', mainSrc.includes('readAutolockMinutes') && mainSrc.includes('shouldAutoLock'));
ok('★ main.ts 里不再有写死的 30 分钟', !mainSrc.includes('30 * 60 * 1000'), 'grep: 30 * 60 * 1000');
const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'Settings.tsx'), 'utf8');
ok('★ 设置页接了 api.setAutolock（后端有、界面没接 = 用户用不到）', settingsSrc.includes('api.setAutolock'));
ok('设置页有「从不上锁」这一项', settingsSrc.includes('从不上锁'));

// 收尾：恢复默认，别给后面的套件留脏设置
const reset = await api('/api/autolock', { method: 'PUT', body: JSON.stringify({ minutes: 30 }) });
ok('收尾恢复默认 30', reset.status === 200 && reset.body.minutes === 30, JSON.stringify(reset.body));

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n自动锁：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
