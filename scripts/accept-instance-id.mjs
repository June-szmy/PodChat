// accept-instance-id —— C10：同端口双实例时，`/api/health` 必须报得出「我是谁」（v1.9.3 · R1.5）
//
// 病灶（实测形态，见 PLAN-20261212-R1.5 §1 W3）：
//   · A 绑 `0.0.0.0:PORT`（局域网模式）、B 再绑 `127.0.0.1:PORT`（回环模式）→ **两边都 bind 成功**；
//   · 而 `fetch 127.0.0.1` 只会打到先绑的 A —— 后起的 B 收不到任何请求；
//   · `.runtime.json` 却被 B 覆盖成 B 的 pid。
//   → 启动器（`scripts/portable/launcher.mjs`）的判据「文件里的 pid 活着 + 端口有应答」于是判错：
//     它以为在跑，`--stop` 杀的是 B，杀完端口还在响（老实现报「可能没死透」）。
//
// 修的判据：health 报 `pid` / `port` / `instanceId`，启动器拿它与 `.runtime.json` 比对。
// 这套验收就是**真起两个进程**把上面那条链路走一遍（不是读源码猜）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-instance-id.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir } from './lib/isolate.mjs'; // ★ 第一条（子进程继承 PODCHAT_TEST，数据库只能在 tmp 下开）

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'instance-id-data');
useDataDir(DATA);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}

const PORT = await freePort(21431);
const BASE = `http://127.0.0.1:${PORT}`;
const RUNTIME = path.join(DATA, '.runtime.json');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个服务进程；`host` 决定绑定形态（'0.0.0.0' = 局域网模式，'127.0.0.1' = 回环） */
function startServer(host) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, HOST: host },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, out: () => out };
}

async function healthAt(port, timeoutMs = 1500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: ac.signal });
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function waitUp(childObj, timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const h = await healthAt(PORT, 800);
    if (h) return h;
    if (childObj.child.exitCode !== null) return null;
    await sleep(200);
  }
  return null;
}

/** 等某个子进程的启动输出里出现某段字（W3 的告警是靠日志给人看的） */
async function waitOut(childObj, needle, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (childObj.out().includes(needle)) return true;
    await sleep(150);
  }
  return false;
}

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME, 'utf8'));
  } catch {
    return null;
  }
}

const killed = new Set();
function killAll() {
  for (const c of killed) {
    try {
      c.child.kill();
    } catch {
      /* ignore */
    }
  }
}

console.log('\n=== v1.9.3 验收：双实例的身份（C10）===\n');

console.log('--- ① 单实例：health 报的就是这个进程 ---');
// ★ 用 0.0.0.0：这是「能并存」的那种绑定形态（B 才能再绑 127.0.0.1）
const A = startServer('0.0.0.0');
killed.add(A);
const hA = await waitUp(A);
ok('A 起来了', !!hA, hA ? `pid=${hA.pid}` : A.out().slice(-400));
/**
 * ★ 注意：`A.child.pid` 是 **tsx 包装进程**的 pid（它再起一个内层 node 跑 main.ts），
 *   而 `/api/health` 报的是**服务进程自己** —— 两者必然不同，这不是 bug。
 *   所以这里断言「报出来的 pid 是活的」，再和它自己写的 `.runtime.json` 对齐（下一条）。
 */
const pidA = hA?.pid;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
ok('★★ health 报的 pid 是一个真活着的进程', Number.isInteger(pidA) && alive(pidA), `health.pid=${pidA}`);
ok('★ health 带 `port`，且等于实际监听的端口', !!hA && hA.port === PORT, `health=${hA?.port} 期望=${PORT}`);
ok('★ health 带 `instanceId`（非空、像 UUID）', !!hA && /^[0-9a-f-]{32,40}$/i.test(String(hA.instanceId)), String(hA?.instanceId));
const instA = hA?.instanceId;
{
  const rt = readRuntime();
  ok(
    '★★ `.runtime.json` 与 health 三处一致（pid / port / instanceId）',
    !!rt && rt.pid === pidA && rt.port === hA?.port && rt.instanceId === instA,
    JSON.stringify({ rt: rt && { pid: rt.pid, port: rt.port, instanceId: rt.instanceId }, health: hA && { pid: hA.pid, port: hA.port, instanceId: hA.instanceId } }),
  );
}

console.log('\n--- ② 同端口再起一个：必须**顺延**，不许并存 ---');
/**
 * 实测背景（`tmp/probe-dualbind-third.mjs`、便携包那次真跑）：
 *   只靠「试着 bind」判占用会被 Windows 骗 —— `0.0.0.0:P` 与 `127.0.0.1:P` 都能 bind 成功，
 *   而且**新连接**会打到后绑的那个（具体地址优先）、**老连接**留在原来那个。
 *   修法：`findFreePort()` 先 `portAnswers()`（连一下）再绑 —— 有人应答就跳过这个端口。
 */
const B = startServer('127.0.0.1');
killed.add(B);
const bStarted = await waitOut(B, '已启动');
ok('B 也起来了', bStarted, bStarted ? '' : B.out().slice(-400));
await sleep(400);
{
  const rt = readRuntime();
  ok(
    '★★ 后起的实例**顺延到下一个端口**，不跟先绑的那个并存（连一下判占用才挡得住）',
    !!rt && Number(rt.port) !== PORT && Number(rt.port) > PORT,
    `B 实际端口=${rt?.port}；A 占的=${PORT}`,
  );
  const hNow = await healthAt(PORT);
  ok(
    '★★ 先绑的那个仍然独占 127.0.0.1:PORT（新连接也还是打到它）',
    !!hNow && hNow.pid === pidA,
    `应答 pid=${hNow?.pid}；A=${pidA}`,
  );
  ok(
    '★ 文件记的是后起的那个（pid / instanceId 都换了）',
    !!rt && rt.pid !== pidA && rt.instanceId !== instA,
    JSON.stringify({ rtPid: rt?.pid, aPid: pidA }),
  );
  const hB = rt ? await healthAt(rt.port) : null;
  ok(
    '★★ 顺延之后两边各自自洽（B 的端口上应答的就是 B）—— 启动器比身份不会误判',
    !!hB && hB.pid === rt?.pid,
    `B 端口 ${rt?.port} 应答 pid=${hB?.pid}；文件 pid=${rt?.pid}`,
  );
  try {
    fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'tmp', 'instance-b.out.log'), B.out(), 'utf8');
    fs.writeFileSync(path.join(ROOT, 'tmp', 'instance-a.out.log'), A.out(), 'utf8');
  } catch {
    /* ignore */
  }
  /**
   * ★ 这里**故意不**断言「服务端有没有自探告警」。
   *   实测：进程自己 fetch 127.0.0.1 打回的是**自己**（自己连自己的绑定点），
   *   别的进程去探才拿到真实应答方 —— 「进程内自探」这条路对并存**永远探不出来**，
   *   所以判据放在选端口（连一下）与启动器（比身份）。
   */
  ok('★ 服务端不做「进程内自探」（实测探不出来，判据留给选端口与启动器）', !/probeOwnPort/.test(fs.readFileSync('apps/server/src/main.ts', 'utf8')));
  ok('★★ 选端口前先「连一下」再「试着绑」（只靠 bind 挡不住通配+具体并存）', /if \(await portAnswers\(port\)\) continue;/.test(fs.readFileSync('apps/server/src/main.ts', 'utf8')));
}

console.log('\n--- ③ 启动器：起之前比身份，收只收自己的 ---');
{
  const src = fs.readFileSync('scripts/portable/launcher.mjs', 'utf8');
  const code = src
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/'));
    })
    .join('\n');
  ok(
    '★★ `alreadyRunning` 比了应答方 pid（不是只看「端口有应答」）',
    /answeredBy\s*===\s*rt\.pid/.test(code),
    (code.match(/answeredBy\s*===\s*rt\.pid/) ?? ['没找到'])[0],
  );
  ok(
    '★ 比了 instanceId（两边都有才比，老服务端降级为「就当同一个」）',
    /healthy\.instanceId/.test(code) && /!healthy\.instanceId\s*\|\|\s*!rt\.instanceId/.test(code),
  );
  /**
   * ★★ 收尸的边界（这一条是写错了又改回来的）：
   *   双实例并存时，文件里的 B 与应答的 A 用的是**不同的数据目录** ——
   *   拿这个包的 stop.cmd 去杀 A 等于把别人家的实例杀了。
   *   所以 `--stop` **只收 rt.pid**；应答方只报名字。
   */
  ok(
    '★★ `--stop` 只收这个目录里的实例（`rt.pid`），不按「谁在应答」杀',
    /killPid\(rt\.pid\)/.test(code) && /if \(!pidAlive\(rt\.pid\)\)/.test(code),
    (code.match(/killPid\(rt\.pid\)/) ?? ['没找到'])[0],
  );
  ok(
    '★★ 双实例时**点名应答方**、明确不动它',
    /answeredBy !== rt\.pid/.test(code) && /不是这个包起的，我没动它/.test(code),
  );
  ok(
    '★ 收完之后还在响 → 只报剩余 pid，不再接着杀（误伤别人家实例）',
    /leftPid !== rt\.pid/.test(code) && !/for \(let round = 0; round < 2; round\+\+\)/.test(code),
  );
  ok(
    '★★ 双实例时**拒绝再起一个**（instanceMismatch 在 main 里有出口）',
    (code.match(/instanceMismatch/g) ?? []).length >= 2,
    `${(code.match(/instanceMismatch/g) ?? []).length} 处`,
  );
}

killAll();
await sleep(500);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}

const bad = results.filter((r) => !r.pass);
console.log(`\n双实例身份：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}
