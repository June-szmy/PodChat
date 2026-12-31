// Windows 桌面壳（Tauri 薄壳）验收 · 25 项
//
// 对应 docs/design/20261230/DESIGN-20261230-windows-client-draft.md §5.1 的 A/B/C/D 四组：
//   A 1–6   配置与预检（launcher --print-config 严格口径 + PodChat.exe --diagnose config）
//   B 7–14  实例判定（none / stale / external / conflict / unconfirmed；夹具 + 真 server）
//   C 15–19 优雅停机与 Job（夹具抓请求头 / 门禁 / 真 server / 403 / job-selftest）
//   D 20–25 打包与静态守卫（--desktop stage/zip/manifest、tauri/能力/源码、旧入口回归、托盘首项动态切换）
//
// 口径以 docs/design/20261230/DESKTOP-CONTRACT.md 为准（字段名、退出码）。
// 舞台用隔离 tmp 根：不碰 live data，不改真实打包配置；唯一有共享副作用的是 D20/21 会按设计
// 跑一次 `pack-portable --desktop --no-build`（沿用 tmp/portable 与 backups 的正式路径）。
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXE = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'target', 'release', 'PodChat.exe');
const DIST_SERVER = path.join(ROOT, 'dist', 'server.js');
const LAUNCHER_SRC = path.join(ROOT, 'scripts', 'portable', 'launcher.mjs');
const TAURI_DIR = path.join(ROOT, 'apps', 'desktop', 'src-tauri');
const FIXTURE_TOKEN = 'fixture-shutdown-token-0123456789abcdef';
const FIXTURE_TOKEN_B = 'fixture-shutdown-token-b-0123456789abcdef';
const SHELL_VERSION_EXPECTED = '0.1.0';

const ITEMS = [
  'A1 默认配置：无 DATA_DIR、无 portable.json → 单行 JSON / 默认 dataDir',
  'A2 portable.json 相对 dataDir → 按 launcher 所在 root 解析（不是 cwd）',
  'A3 DATA_DIR 相对按 root / 覆盖 portable.json / 空白串按未设回退',
  'A4 坏 portable.json → PORTABLE_CONFIG_INVALID（exit 2，不回落默认）',
  'A5 --diagnose config：与 launcher 一致；缺 dist/server.js 或缺 launcher.mjs → PACKAGE_INCOMPLETE',
  'A6 数据目录不可写（dataDir 指向文件）→ DATA_DIR_UNWRITABLE，无探针残留',
  'B7 空数据目录 → state:none / spawn_own / owned_graceful',
  'B8 夹具 health 同 pid/port/instanceId → external / adopt_external / external_none',
  'B9 夹具 health pid 与 runtime 不符 → conflict / refuse_conflict / refuse',
  'B10 任一边缺 instanceId（或不等）→ conflict / refuse_conflict',
  'B11 runtime pid 为活的 node.exe，health >2s 不应答 → unconfirmed，耗时 ≤8s',
  'B12 runtime pid 已死 → stale / spawn_own；诊断前后 .runtime.json 逐字节不变',
  'B13 runtime pid 为活的非 node 进程（powershell/cmd）→ stale / spawn_own；不杀、不改文件',
  'B14 真 server → runtime 8 字段 + health 一致；state external，stdout 无 token',
  'C15 夹具 202：POST /api/shutdown，header token/Host/CL zero/无 Origin/无代理头，accepted:true',
  'C16 shutdown 门禁：无/非正/错 expect-pid、错 expect-instance → exit 2 且零请求',
  'C17 真 server：正确 expect → accepted/exited，waitMs≤10500，exit 0，runtime 删、WAL 0',
  'C18 夹具 403：accepted:false / exited:false，不等待不杀，夹具仍活',
  'C19 job-selftest：解析 childPid，壳退出后 ≤3s 该 child 不再是活进程',
  'D20 pack-portable --desktop --no-build：stage 内容/排除项/manifest shell sha256 与实际一致',
  'D21 桌面 zip 存在、文件名 ASCII、ZipFile 可读，顶层含 PodChat.exe/node.exe/launcher/dist/server/manifest',
  'D22 tauri.conf 与窗口/退出守卫静态检查（WebviewUrl::External 等 + app.exit(0)/ExitRequested）',
  'D23 能力/安全静态守卫（仅 core:default、无 remote/withGlobalTauri；无 taskkill/--stop/令牌泄露头）',
  'D24 旧入口回归：--check 可写隔离根退 0；--print-config 不建 dataDir、不写文件',
  'D25 托盘首项动态文案与双向切换静态守卫（toggle_menu_label / 后台 set_text / 可见时 hide）',
];

const VERSION_SRC = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'version.ts'), 'utf8');
const APP_VERSION = VERSION_SRC.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? '';

let passed = 0;
let failed = 0;
let emitted = 0;

function ok(name, cond, detail = '') {
  emitted++;
  if (cond) {
    passed++;
    console.log(`[OK] ${name}`);
  } else {
    failed++;
    console.error(`[NG] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function expect(bad, cond, msg) {
  if (!cond) bad.push(msg);
}
function result(bad) {
  return { pass: bad.length === 0, detail: bad.slice(0, 8).join('；').slice(0, 900) };
}

async function guard(label, fn) {
  let res;
  try {
    res = await fn();
  } catch (e) {
    res = { pass: false, detail: `异常：${e?.message ?? String(e)}` };
  }
  ok(label, !!res?.pass, res?.detail || '');
}

// ---------------------------------------------------------------- 缺件：不跳过，直接 0/24
// DESKTOP-CONTRACT §4：若被测 exe 不存在，套件立即输出指定 [NG] 并以 0/24 退出 1。
// 另按 accept-parallel 的对账口径，OK+NG 行数必须等于汇总总数，所以其余 23 项也逐条报「未执行」。

if (!fs.existsSync(EXE)) {
  console.error('[NG] PodChat.exe 未构建（先 npm run shell:build）');
  for (let i = 1; i < ITEMS.length; i++) console.error(`[NG] ${ITEMS[i]}（未执行：缺少 PodChat.exe）`);
  console.log(`Windows 桌面壳：0/${ITEMS.length} 通过`);
  process.exit(1);
}
if (!fs.existsSync(DIST_SERVER) || !fs.existsSync(LAUNCHER_SRC)) {
  console.error('[NG] dist/server.js 或 scripts/portable/launcher.mjs 不存在（先 npm run build）');
  for (let i = 1; i < ITEMS.length; i++) console.error(`[NG] ${ITEMS[i]}（未执行：缺少构建产物）`);
  console.log(`Windows 桌面壳：0/${ITEMS.length} 通过`);
  process.exit(1);
}

// ---------------------------------------------------------------- 基础工具

const RUN_DIR = path.join(ROOT, 'tmp', `accept-desktop-shell-${Date.now()}-${process.pid}`);
const FIX = path.join(RUN_DIR, 'fixture');
const CASES_DIR = path.join(RUN_DIR, 'cases');
const PORTABLE = path.join(FIX, 'portable.json');
const children = new Set();

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, PODCHAT_TEST: '1', PODCHAT_NO_BROWSER: '1' };
  delete env.DATA_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function pidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function waitForExit(child, timeoutMs = 12_000) {
  if (!child) return Promise.resolve({ code: null, signal: null, timedOut: false });
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode, timedOut: false });
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ code: null, signal: null, timedOut: true }), timeoutMs);
    child.once('exit', (code, signal) => finish({ code, signal, timedOut: false }));
  });
}

function rawHttp({ port, method = 'GET', path: reqPath, headers = {}, body = null, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* non-json */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout ${method} ${reqPath}`)));
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function parseSingleLineJson(stdout) {
  let text = String(stdout ?? '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.endsWith('\r\n')) text = text.slice(0, -2);
  else if (text.endsWith('\n')) text = text.slice(0, -1);
  if (!text) return { ok: false, reason: 'stdout 为空' };
  if (text.includes('\n') || text.includes('\r')) {
    return { ok: false, reason: `stdout 不是纯单行（${text.split(/\r?\n/).length} 行）` };
  }
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch (e) {
    return { ok: false, reason: `JSON 解析失败：${e.message}` };
  }
}

function samePath(a, b) {
  return typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function hasTokenKeyDeep(v) {
  if (!v || typeof v !== 'object') return false;
  for (const k of Object.keys(v)) {
    if (/^shutdown[_-]?token$/i.test(k)) return true;
    if (hasTokenKeyDeep(v[k])) return true;
  }
  return false;
}

function hasKeyDeep(v, key) {
  if (!v || typeof v !== 'object') return false;
  for (const k of Object.keys(v)) {
    if (k === key) return true;
    if (hasKeyDeep(v[k], key)) return true;
  }
  return false;
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function listFilesRecursive(dir, predicate, out = [], rel = '') {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) listFilesRecursive(abs, predicate, out, r);
    else if (predicate(abs, r, ent)) out.push(abs);
  }
  return out;
}

function walkTree(dir, fn, rel = '') {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    fn(abs, r, ent);
    if (ent.isDirectory()) walkTree(abs, fn, r);
  }
}

function snapshotTree(root) {
  const out = [];
  try {
    out.push(`.|d|${Math.trunc(fs.statSync(root).mtimeMs)}`);
  } catch {
    /* root gone */
  }
  walkTree(root, (abs, rel, ent) => {
    if (ent.isDirectory()) out.push(`${rel}|d`);
    else {
      const st = fs.statSync(abs);
      out.push(`${rel}|f|${st.size}|${Math.trunc(st.mtimeMs)}`);
    }
  });
  out.sort();
  return out.join('\n');
}

function findProbeResidue(dir) {
  return listFilesRecursive(dir, (_abs, rel) => /(^|[\\/])\.write-probe-/.test(rel) || /\.write-probe-/.test(path.basename(rel)));
}

// ---------------------------------------------------------------- 夹具舞台

fs.mkdirSync(path.join(FIX, 'dist'), { recursive: true });
fs.mkdirSync(path.join(FIX, 'node_modules'), { recursive: true });
fs.mkdirSync(CASES_DIR, { recursive: true });
fs.copyFileSync(LAUNCHER_SRC, path.join(FIX, 'launcher.mjs'));
try {
  fs.linkSync(process.execPath, path.join(FIX, 'node.exe'));
} catch {
  fs.copyFileSync(process.execPath, path.join(FIX, 'node.exe'));
}
try {
  fs.linkSync(DIST_SERVER, path.join(FIX, 'dist', 'server.js'));
} catch {
  fs.copyFileSync(DIST_SERVER, path.join(FIX, 'dist', 'server.js'));
}
fs.rmSync(PORTABLE, { force: true });

function freshDataDir(name) {
  const dir = path.join(CASES_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

function writePortable(content) {
  if (content === null || content === undefined) fs.rmSync(PORTABLE, { force: true });
  else fs.writeFileSync(PORTABLE, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
}

function useDataDir(name) {
  const dir = freshDataDir(name);
  writePortable({ dataDir: dir });
  return dir;
}

function writeRuntime(dataDir, partial) {
  fs.mkdirSync(dataDir, { recursive: true });
  const rt = {
    port: partial.port,
    pid: partial.pid,
    instanceId: partial.instanceId,
    startedAt: partial.startedAt ?? Date.now(),
    url: partial.url ?? `http://127.0.0.1:${partial.port}`,
    appRoot: partial.appRoot ?? ROOT,
    version: partial.version ?? APP_VERSION,
    shutdownToken: partial.shutdownToken ?? FIXTURE_TOKEN,
  };
  if (partial.instanceId === undefined) delete rt.instanceId;
  const p = path.join(dataDir, '.runtime.json');
  fs.writeFileSync(p, JSON.stringify(rt, null, 2), 'utf8');
  return p;
}

function runLauncher(args, { env = {}, cwd } = {}) {
  const r = spawnSync(process.execPath, [path.join(FIX, 'launcher.mjs'), ...args], {
    cwd: cwd ?? FIX,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

function runExe(args, { env = {}, cwd, timeout = 20_000 } = {}) {
  const r = spawnSync(EXE, args, {
    cwd: cwd ?? ROOT,
    env: cleanEnv(env),
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

// ---------------------------------------------------------------- 夹具 HTTP 服务（独立 node 子进程）
// ★ pid 用夹具 server 自身（子进程）：既满足「夹具 server 自身 pid」的预筛前提，
//   也让「不杀外部进程」的断言不会被误杀本验收进程；请求记录落 JSONL，夹具退出后仍可核对。

const FIXTURE_SERVER = path.join(RUN_DIR, 'fixture-server.mjs');
fs.writeFileSync(
  FIXTURE_SERVER,
  `
import fs from 'node:fs';
import http from 'node:http';

const readyFile = process.argv[2];
const recordFile = process.argv[3];
let cfg = { health: {}, shutdown: {} };
const records = [];

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => resolve(body));
  });
}
const server = http.createServer((req, res) => {
  const pathName = String(req.url || '').split('?')[0];
  if (pathName.startsWith('/__fixture/')) {
    readBody(req).then((body) => {
      if (pathName === '/__fixture/config' && req.method === 'POST') {
        let patch = {};
        try { patch = JSON.parse(body || '{}'); } catch { patch = {}; }
        if (patch.health && typeof patch.health === 'object') cfg.health = patch.health;
        if (patch.shutdown && typeof patch.shutdown === 'object') cfg.shutdown = patch.shutdown;
        if (typeof patch.version === 'string') cfg.version = patch.version;
        if (patch.resetRecords === true) { records.length = 0; try { fs.writeFileSync(recordFile, '', 'utf8'); } catch {} }
        send(res, 200, { ok: true, port: server.address().port, pid: process.pid });
        return;
      }
      if (pathName === '/__fixture/records' && req.method === 'GET') {
        send(res, 200, { records });
        return;
      }
      send(res, 404, { error: 'NOT_FOUND' });
    });
    return;
  }
  readBody(req).then((body) => {
    const rec = { method: req.method, url: req.url, path: pathName, headers: req.headers, body };
    records.push(rec);
    try { fs.appendFileSync(recordFile, JSON.stringify(rec) + '\\n', 'utf8'); } catch {}
    if (pathName === '/api/health' && req.method === 'GET') {
      const h = cfg.health || {};
      if (h.mode === 'hang') return;
      if (h.mode === 'invalid') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('not-json');
        return;
      }
      const payload = {
        ok: h.ok === false ? false : true,
        version: cfg.version || '0.0.0',
        pid: typeof h.pid === 'number' ? h.pid : process.pid,
        port: server.address().port,
      };
      if (h.instanceId !== null && h.instanceId !== undefined) payload.instanceId = h.instanceId;
      send(res, 200, payload);
      return;
    }
    if (pathName === '/api/shutdown' && req.method === 'POST') {
      const s = cfg.shutdown || {};
      const status = typeof s.status === 'number' ? s.status : 202;
      const payload = s.body && typeof s.body === 'object' ? s.body : { ok: true, shuttingDown: true };
      send(res, status, payload);
      if (s.exitAfter) setTimeout(() => process.exit(0), Number(s.exitAfter));
      return;
    }
    send(res, 404, { error: 'NOT_FOUND' });
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  fs.writeFileSync(readyFile, JSON.stringify({ port: addr.port, pid: process.pid }), 'utf8');
});
`,
  'utf8',
);

let fixtureSeq = 0;
const fixtureServers = new Set();

async function fixtureConfig(f, patch) {
  const body = JSON.stringify(patch);
  const r = await rawHttp({
    port: f.port,
    method: 'POST',
    path: '/__fixture/config',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
    body,
    timeoutMs: 5000,
  });
  if (r.status !== 200) throw new Error(`夹具配置失败：${r.status} ${r.text.slice(0, 120)}`);
}

async function startFixture() {
  const id = ++fixtureSeq;
  const readyFile = path.join(RUN_DIR, `fixture-${id}.ready.json`);
  const recordFile = path.join(RUN_DIR, `fixture-${id}.requests.jsonl`);
  fs.rmSync(readyFile, { force: true });
  fs.rmSync(recordFile, { force: true });
  const child = spawn(process.execPath, [FIXTURE_SERVER, readyFile, recordFile], {
    cwd: RUN_DIR,
    env: cleanEnv({ PODCHAT_TEST: '1' }),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  let err = '';
  child.stderr.on('data', (d) => (err += d.toString('utf8')));
  child.once('exit', () => children.delete(child));
  let ready = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`夹具进程提前退出（${child.exitCode}）：${err.slice(-200)}`);
    try {
      const parsed = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
      if (parsed?.port && parsed?.pid) {
        ready = parsed;
        break;
      }
    } catch {
      /* still starting */
    }
    await delay(40);
  }
  if (!ready) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    throw new Error(`夹具未在 8s 内就绪：${err.slice(-200)}`);
  }
  const f = { id, child, port: ready.port, pid: ready.pid, recordFile, readyFile, err: () => err };
  fixtureServers.add(f);
  await fixtureConfig(f, {
    version: APP_VERSION,
    health: { mode: 'ok', instanceId: 'abc' },
    shutdown: { status: 202, body: { ok: true, shuttingDown: true } },
    resetRecords: true,
  });
  return f;
}

function fixtureRecords(f) {
  try {
    return fs
      .readFileSync(f.recordFile, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function stopFixture(f) {
  if (!f) return;
  fixtureServers.delete(f);
  if (f.child.exitCode === null) {
    try {
      f.child.kill();
    } catch {
      /* ignore */
    }
    await waitForExit(f.child, 2000);
  }
  try {
    fs.rmSync(f.recordFile, { force: true });
    fs.rmSync(f.readyFile, { force: true });
  } catch {
    /* read records may still be wanted after stop? 调用方先读；这里只清辅助文件 */
  }
}

// ---------------------------------------------------------------- 真 server（仓库 dist/server.js）

async function startRealServer(name) {
  const dir = path.join(RUN_DIR, 'real', name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort(0);
  const child = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT,
    env: cleanEnv({ DATA_DIR: dir, PORT: String(port), PODCHAT_TEST: '1', NODE_ENV: 'test' }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  const logs = { out: '', err: '' };
  child.stdout.on('data', (d) => (logs.out += d.toString('utf8')));
  child.stderr.on('data', (d) => (logs.err += d.toString('utf8')));
  child.once('exit', () => children.delete(child));
  const runtimePath = path.join(dir, '.runtime.json');
  let rt = null;
  let health = null;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`真 server 提前退出（${child.exitCode}）：${(logs.err || logs.out).slice(-300)}`);
    }
    if (!rt && fs.existsSync(runtimePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
        if (parsed?.port && parsed?.shutdownToken) {
          const h = await rawHttp({ port: parsed.port, path: '/api/health', timeoutMs: 1500 }).catch(() => null);
          if (h?.status === 200 && h.json?.ok === true) {
            rt = parsed;
            health = h;
            break;
          }
        }
      } catch {
        /* still writing */
      }
    }
    await delay(120);
  }
  if (!rt) throw new Error(`真 server 25s 内未就绪：${(logs.err || logs.out).slice(-300)}`);
  return { child, dir, port: rt.port, rt, runtimePath, health, logs };
}

async function stopRealServer(srv) {
  if (!srv) return;
  if (srv.child.exitCode === null) {
    try {
      await rawHttp({
        port: srv.rt.port,
        method: 'POST',
        path: '/api/shutdown',
        headers: { 'X-PodChat-Shutdown-Token': srv.rt.shutdownToken, 'Content-Length': '0' },
        timeoutMs: 3000,
      });
    } catch {
      /* fallthrough to kill */
    }
    const ex = await waitForExit(srv.child, 10_000);
    if (ex.timedOut) {
      try {
        srv.child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      await waitForExit(srv.child, 2000);
    }
  }
}

function walSize(dir) {
  const wal = path.join(dir, 'app.db-wal');
  if (!fs.existsSync(wal)) return 0;
  try {
    return fs.statSync(wal).size;
  } catch {
    return 0;
  }
}

async function deadPid() {
  for (let i = 0; i < 5; i++) {
    const r = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 5000, windowsHide: true });
    if (r.pid && !pidAlive(r.pid)) return r.pid;
  }
  throw new Error('拿不到已退出进程的 pid');
}

function startForeignProcess() {
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 30'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  ps.on('error', () => {});
  return ps;
}

async function ensureForeignAlive() {
  let child = startForeignProcess();
  await delay(400);
  if (child.pid && pidAlive(child.pid)) return child;
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  // 回退：cmd.exe + ping（仍是活的非 node.exe 进程）
  child = spawn('cmd.exe', ['/c', 'ping', '-n', '31', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  await delay(300);
  if (child.pid && pidAlive(child.pid)) return child;
  throw new Error('起不到非 node 的活进程（powershell/cmd 都失败）');
}

// ---------------------------------------------------------------- 静态检查工具

function stripRustComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    // raw string: r"..." / r#"..."# / br#"..."# / cr#"..."#
    if (ch === 'r' || ch === 'b' || ch === 'c') {
      const m = /^(?:b|c)?r(#*)"/.exec(src.slice(i, i + 24));
      if (m) {
        const close = '"' + m[1];
        const end = src.indexOf(close, i + m[0].length);
        const stop = end === -1 ? n : end + close.length;
        out += src.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === '/' && src[i + 1] === '/') {
      let j = i + 2;
      while (j < n && src[j] !== '\n' && src[j] !== '\r') j++;
      out += ' '.repeat(j - i);
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (src[j] === '*' && src[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      for (let k = i; k < j; k++) out += src[k] === '\n' || src[k] === '\r' ? src[k] : ' ';
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      if (src[i + 1] === '\\') {
        let j = i + 2;
        while (j < n && j < i + 20 && src[j] !== "'") {
          if (src[j] === '\\') j++;
          j++;
        }
        if (src[j] === "'") {
          out += src.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      } else if (i + 2 < n && src[i + 2] === "'") {
        out += src.slice(i, i + 3);
        i += 3;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findMatchingBrace(code, openIdx) {
  let depth = 0;
  let i = openIdx;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    if (ch === 'r' || ch === 'b' || ch === 'c') {
      const m = /^(?:b|c)?r(#*)"/.exec(code.slice(i, i + 24));
      if (m) {
        const close = '"' + m[1];
        const end = code.indexOf(close, i + m[0].length);
        i = end === -1 ? n : end + close.length;
        continue;
      }
    }
    if (ch === '"') {
      i++;
      while (i < n) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      if (code[i + 1] === '\\') {
        let j = i + 2;
        while (j < n && j < i + 20 && code[j] !== "'") {
          if (code[j] === '\\') j++;
          j++;
        }
        if (code[j] === "'") {
          i = j + 1;
          continue;
        }
      } else if (i + 2 < n && code[i + 2] === "'") {
        i += 3;
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** 去掉 #[cfg(...test...)] 标注的整个条目（通常是 mod tests { ... }），静态守卫只看生产代码 */
function stripCfgTestItems(code) {
  let out = '';
  let i = 0;
  const re = /#\[cfg\([^\]]*?\btest\b[^\]]*?\)\]/g;
  while (i < code.length) {
    re.lastIndex = i;
    const m = re.exec(code);
    if (!m) {
      out += code.slice(i);
      break;
    }
    const idx = m.index;
    out += code.slice(i, idx);
    let j = idx + m[0].length;
    while (j < code.length && /\s/.test(code[j])) j++;
    const brace = code.indexOf('{', j);
    const semi = code.indexOf(';', j);
    if (semi !== -1 && (brace === -1 || semi < brace)) {
      i = semi + 1;
      continue;
    }
    if (brace === -1) {
      i = j;
      continue;
    }
    const end = findMatchingBrace(code, brace);
    if (end === -1) {
      i = code.length;
      break;
    }
    i = end + 1;
  }
  return out;
}

function readRustFiles() {
  return listFilesRecursive(path.join(TAURI_DIR, 'src'), (abs) => abs.toLowerCase().endsWith('.rs'));
}

// ---------------------------------------------------------------- 24 项

async function runAll() {
  // ============================================================ A. 配置与预检（1–6）
  const CWD_ELSE = path.join(RUN_DIR, 'cwd-elsewhere');
  fs.mkdirSync(CWD_ELSE, { recursive: true });

  await guard(ITEMS[0], async () => {
    writePortable(null);
    fs.rmSync(path.join(FIX, 'data'), { recursive: true, force: true });
    const r = runLauncher(['--print-config'], { cwd: CWD_ELSE });
    const bad = [];
    expect(bad, r.status === 0, `exit=${r.status}`);
    const p = parseSingleLineJson(r.stdout);
    expect(bad, p.ok, p.reason ?? 'stdout 不是单行 JSON');
    const j = p.json ?? {};
    const dataDir = path.join(FIX, 'data');
    expect(bad, j.ok === true, 'ok!==true');
    expect(bad, samePath(j.root, FIX), `root=${j.root}`);
    expect(bad, samePath(j.node, path.join(FIX, 'node.exe')), `node=${j.node}`);
    expect(bad, samePath(j.server, path.join(FIX, 'dist', 'server.js')), `server=${j.server}`);
    expect(bad, samePath(j.dataDir, dataDir), `dataDir=${j.dataDir}`);
    expect(bad, samePath(j.runtimeFile, path.join(dataDir, '.runtime.json')), `runtimeFile=${j.runtimeFile}`);
    expect(bad, samePath(j.logDir, path.join(dataDir, 'logs')), `logDir=${j.logDir}`);
    expect(bad, j.configSource === 'default', `configSource=${j.configSource}`);
    expect(bad, r.stderr.trim() === '', `stderr 非空：${r.stderr.trim().slice(0, 120)}`);
    expect(bad, !fs.existsSync(dataDir), '--print-config 创建了 dataDir');
    return result(bad);
  });

  await guard(ITEMS[1], async () => {
    writePortable({ dataDir: 'portable-rel-data' });
    const r = runLauncher(['--print-config'], { cwd: CWD_ELSE });
    const bad = [];
    expect(bad, r.status === 0, `exit=${r.status}`);
    const p = parseSingleLineJson(r.stdout);
    expect(bad, p.ok, p.reason ?? 'stdout 不是单行 JSON');
    const j = p.json ?? {};
    const expected = path.resolve(FIX, 'portable-rel-data');
    expect(bad, j.ok === true, 'ok!==true');
    expect(bad, samePath(j.dataDir, expected), `dataDir=${j.dataDir}`);
    expect(bad, !samePath(j.dataDir, path.resolve(CWD_ELSE, 'portable-rel-data')), 'dataDir 错按 cwd 解析');
    expect(bad, path.isAbsolute(String(j.dataDir ?? '')), 'dataDir 不是绝对路径');
    expect(bad, j.configSource === 'portable', `configSource=${j.configSource}`);
    expect(bad, samePath(j.runtimeFile, path.join(expected, '.runtime.json')), `runtimeFile=${j.runtimeFile}`);
    expect(bad, samePath(j.logDir, path.join(expected, 'logs')), `logDir=${j.logDir}`);
    return result(bad);
  });

  await guard(ITEMS[2], async () => {
    const bad = [];
    // a) 无 portable.json：DATA_DIR 相对 → 按 root
    writePortable(null);
    let r = runLauncher(['--print-config'], { cwd: CWD_ELSE, env: { DATA_DIR: 'env-rel-data' } });
    let p = parseSingleLineJson(r.stdout);
    let j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, 'a: 运行/解析失败');
    expect(bad, j.configSource === 'env', `a: configSource=${j.configSource}`);
    expect(bad, samePath(j.dataDir, path.resolve(FIX, 'env-rel-data')), `a: dataDir=${j.dataDir}`);
    // b) portable.json 存在：DATA_DIR 相对覆盖它
    writePortable({ dataDir: 'portable-rel-data' });
    r = runLauncher(['--print-config'], { cwd: CWD_ELSE, env: { DATA_DIR: 'env-overrides-rel' } });
    p = parseSingleLineJson(r.stdout);
    j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, 'b: 运行/解析失败');
    expect(bad, j.configSource === 'env', `b: configSource=${j.configSource}`);
    expect(bad, samePath(j.dataDir, path.resolve(FIX, 'env-overrides-rel')), `b: dataDir=${j.dataDir}`);
    // c) DATA_DIR 纯空白 → 视为未设，回 portable.json
    r = runLauncher(['--print-config'], { cwd: CWD_ELSE, env: { DATA_DIR: '   ' } });
    p = parseSingleLineJson(r.stdout);
    j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, 'c: 运行/解析失败');
    expect(bad, j.configSource === 'portable', `c: configSource=${j.configSource}`);
    expect(bad, samePath(j.dataDir, path.resolve(FIX, 'portable-rel-data')), `c: dataDir=${j.dataDir}`);
    // d) DATA_DIR 纯空白且无 portable.json → 默认
    writePortable(null);
    r = runLauncher(['--print-config'], { cwd: CWD_ELSE, env: { DATA_DIR: '  \t ' } });
    p = parseSingleLineJson(r.stdout);
    j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, 'd: 运行/解析失败');
    expect(bad, j.configSource === 'default', `d: configSource=${j.configSource}`);
    expect(bad, samePath(j.dataDir, path.join(FIX, 'data')), `d: dataDir=${j.dataDir}`);
    return result(bad);
  });

  await guard(ITEMS[3], async () => {
    const bad = [];
    const cases = [
      ['非 JSON', '{not-json'],
      ['dataDir 非字符串', JSON.stringify({ dataDir: 123 })],
      ['dataDir 空串', JSON.stringify({ dataDir: '' })],
      ['顶层非对象（数组）', '[]'],
    ];
    for (const [name, raw] of cases) {
      writePortable(raw);
      const r = runLauncher(['--print-config'], { cwd: CWD_ELSE });
      const p = parseSingleLineJson(r.stdout);
      const j = p.json ?? {};
      expect(bad, r.status === 2, `${name}: exit=${r.status}`);
      expect(bad, p.ok, `${name}: stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.ok === false, `${name}: ok!==false`);
      expect(bad, j.error === 'PORTABLE_CONFIG_INVALID', `${name}: error=${j.error}`);
      expect(bad, typeof j.message === 'string' && j.message.trim() !== '', `${name}: message 为空`);
      expect(bad, !('dataDir' in j), `${name}: 失败结果不应带 dataDir`);
    }
    expect(bad, !fs.existsSync(path.join(FIX, 'data')), '坏配置时回落默认并创建了 data');
    writePortable(null);
    return result(bad);
  });

  await guard(ITEMS[4], async () => {
    const bad = [];
    const dataDir = freshDataDir('a5');
    fs.mkdirSync(dataDir, { recursive: true });
    writePortable({ dataDir });
    // launcher 基准
    const lr = runLauncher(['--print-config'], { cwd: CWD_ELSE });
    const lp = parseSingleLineJson(lr.stdout);
    const lj = lp.json ?? {};
    expect(bad, lr.status === 0 && lp.ok, 'launcher --print-config 失败');
    // 正常 fixture：config 与预检
    let r = runExe(['--diagnose', 'config', '--root', FIX]);
    let p = parseSingleLineJson(r.stdout);
    let j = p.json ?? {};
    expect(bad, r.status === 0, `config valid: exit=${r.status}`);
    expect(bad, p.ok, `config valid: stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'config', `config valid: mode=${j.mode}`);
    expect(bad, j.ok === true, `config valid: ok=${j.ok}`);
    expect(bad, j.config?.ok === true, 'config valid: config.ok!==true');
    expect(bad, samePath(j.config?.root, FIX), `config valid: config.root=${j.config?.root}`);
    expect(bad, samePath(j.config?.node, lj.node), 'config valid: node 不一致');
    expect(bad, samePath(j.config?.server, lj.server), 'config valid: server 不一致');
    expect(bad, samePath(j.config?.dataDir, lj.dataDir), `config valid: dataDir=${j.config?.dataDir}`);
    expect(bad, samePath(j.config?.runtimeFile, lj.runtimeFile), 'config valid: runtimeFile 不一致');
    expect(bad, samePath(j.config?.logDir, lj.logDir), 'config valid: logDir 不一致');
    expect(bad, j.config?.configSource === 'portable', `config valid: configSource=${j.config?.configSource}`);
    for (const k of ['nodeExe', 'server', 'launcher', 'nodeModules', 'dataDirWritable', 'notUnc']) {
      expect(bad, j.preflight?.[k] === true, `config valid: preflight.${k}=${j.preflight?.[k]}`);
    }
    expect(bad, j.decision === 'spawn_own', `config valid: decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'owned_graceful', `config valid: exitPolicy=${j.exitPolicy}`);
    expect(bad, j.state === null, `config valid: state=${JSON.stringify(j.state)}`);

    // 缺 dist/server.js → fail_preflight / PACKAGE_INCOMPLETE（exit 仍 0）
    const distPath = path.join(FIX, 'dist', 'server.js');
    const launcherPath = path.join(FIX, 'launcher.mjs');
    const distBak = distPath + '.bak';
    fs.renameSync(distPath, distBak);
    try {
      r = runExe(['--diagnose', 'config', '--root', FIX]);
      p = parseSingleLineJson(r.stdout);
      j = p.json ?? {};
      expect(bad, r.status === 0, `缺 dist: exit=${r.status}`);
      expect(bad, p.ok, `缺 dist: stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.ok === false, `缺 dist: ok=${j.ok}`);
      expect(bad, j.mode === 'config', `缺 dist: mode=${j.mode}`);
      expect(bad, j.decision === 'fail_preflight', `缺 dist: decision=${j.decision}`);
      expect(bad, j.error === 'PACKAGE_INCOMPLETE', `缺 dist: error=${j.error}`);
      expect(bad, j.preflight?.server === false, `缺 dist: preflight.server=${j.preflight?.server}`);
    } finally {
      fs.renameSync(distBak, distPath);
    }

    // 缺 launcher.mjs → fail_preflight / PACKAGE_INCOMPLETE（正常诊断退出 0）
    const launcherBak = launcherPath + '.bak';
    fs.renameSync(launcherPath, launcherBak);
    try {
      r = runExe(['--diagnose', 'config', '--root', FIX]);
      p = parseSingleLineJson(r.stdout);
      j = p.json ?? {};
      expect(bad, r.status === 0, `缺 launcher: exit=${r.status}`);
      expect(bad, p.ok, `缺 launcher: stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.ok === false, `缺 launcher: ok=${j.ok}`);
      expect(bad, j.mode === 'config', `缺 launcher: mode=${j.mode}`);
      expect(bad, j.decision === 'fail_preflight', `缺 launcher: decision=${j.decision}`);
      expect(bad, j.error === 'PACKAGE_INCOMPLETE', `缺 launcher: error=${j.error}`);
    } finally {
      fs.renameSync(launcherBak, launcherPath);
    }
    return result(bad);
  });

  await guard(ITEMS[5], async () => {
    const bad = [];
    const blocked = path.join(CASES_DIR, 'a6-blocked-data');
    fs.rmSync(blocked, { recursive: true, force: true });
    fs.writeFileSync(blocked, 'not a directory', 'utf8');
    writePortable({ dataDir: blocked });
    const r = runExe(['--diagnose', 'config', '--root', FIX]);
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'config', `mode=${j.mode}`);
    expect(bad, j.ok === false, `ok=${j.ok}`);
    expect(bad, j.decision === 'fail_preflight', `decision=${j.decision}`);
    expect(bad, j.error === 'DATA_DIR_UNWRITABLE', `error=${j.error}`);
    expect(bad, j.preflight?.dataDirWritable === false, `preflight.dataDirWritable=${j.preflight?.dataDirWritable}`);
    expect(bad, !fs.existsSync(path.join(FIX, 'data')), '创建了默认 data 目录');
    const probes = findProbeResidue(RUN_DIR);
    expect(bad, probes.length === 0, `探针残留：${probes.slice(0, 3).join(', ')}`);
    return result(bad);
  });

  // ============================================================ B. 实例判定（7–14）
  let fixtureA = null;
  const getA = async () => (fixtureA ??= await startFixture());

  await guard(ITEMS[6], async () => {
    const bad = [];
    const dir = useDataDir('b7');
    fs.mkdirSync(dir, { recursive: true });
    const r = runExe(['--diagnose', 'state', '--root', FIX]);
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'state', `mode=${j.mode}`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.state === 'none', `state=${j.state}`);
    expect(bad, j.decision === 'spawn_own', `decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'owned_graceful', `exitPolicy=${j.exitPolicy}`);
    expect(bad, !fs.existsSync(path.join(dir, '.runtime.json')), '空目录诊断后多出 .runtime.json');
    return result(bad);
  });

  await guard(ITEMS[7], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, resetRecords: true });
    const dir = useDataDir('b8');
    const rtPath = writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    const r = runExe(['--diagnose', 'state', '--root', FIX]);
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'state', `mode=${j.mode}`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.state === 'external', `state=${j.state}`);
    expect(bad, j.decision === 'adopt_external', `decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'external_none', `exitPolicy=${j.exitPolicy}`);
    expect(bad, j.url === `http://127.0.0.1:${f.port}`, `url=${j.url}`);
    expect(bad, j.runtime?.port === f.port, `runtime.port=${j.runtime?.port}`);
    expect(bad, j.runtime?.pid === f.pid, `runtime.pid=${j.runtime?.pid}`);
    expect(bad, j.runtime?.instanceId === 'abc', `runtime.instanceId=${j.runtime?.instanceId}`);
    expect(bad, j.runtime?.version === APP_VERSION, `runtime.version=${j.runtime?.version}`);
    expect(bad, !r.stdout.includes(FIXTURE_TOKEN), 'stdout 泄露 shutdownToken');
    expect(bad, !hasTokenKeyDeep(j), '输出 JSON 含 shutdownToken 字段');
    expect(bad, fs.existsSync(rtPath), 'state 诊断删了 .runtime.json');
    return result(bad);
  });

  await guard(ITEMS[8], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, { health: { mode: 'ok', pid: f.pid + 1, instanceId: 'abc' } });
    const dir = useDataDir('b9');
    writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    const r = runExe(['--diagnose', 'state', '--root', FIX]);
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.state === 'conflict', `state=${j.state}`);
    expect(bad, j.decision === 'refuse_conflict', `decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'refuse', `exitPolicy=${j.exitPolicy}`);
    expect(bad, j.runtime?.pid === f.pid, `runtime.pid=${j.runtime?.pid}`);
    expect(bad, j.runtime?.port === f.port, `runtime.port=${j.runtime?.port}`);
    expect(bad, !hasTokenKeyDeep(j), '输出 JSON 含 shutdownToken 字段');
    return result(bad);
  });

  await guard(ITEMS[9], async () => {
    const bad = [];
    const f = await getA();
    // a) runtime 缺 instanceId
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' } });
    let dir = useDataDir('b10a');
    writeRuntime(dir, { port: f.port, pid: f.pid, startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    let r = runExe(['--diagnose', 'state', '--root', FIX]);
    let p = parseSingleLineJson(r.stdout);
    let j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, `a: 运行/解析失败 exit=${r.status} ${p.reason ?? ''}`);
    expect(bad, j.ok === true, `a: ok=${j.ok}`);
    expect(bad, j.state === 'conflict', `a(runtime 缺 instanceId): state=${j.state}`);
    expect(bad, j.decision === 'refuse_conflict', `a: decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'refuse', `a: exitPolicy=${j.exitPolicy}`);

    // b) health 缺 instanceId
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: null } });
    dir = useDataDir('b10b');
    writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    r = runExe(['--diagnose', 'state', '--root', FIX]);
    p = parseSingleLineJson(r.stdout);
    j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, `b: 运行/解析失败 exit=${r.status} ${p.reason ?? ''}`);
    expect(bad, j.ok === true, `b: ok=${j.ok}`);
    expect(bad, j.state === 'conflict', `b(health 缺 instanceId): state=${j.state}`);
    expect(bad, j.decision === 'refuse_conflict', `b: decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'refuse', `b: exitPolicy=${j.exitPolicy}`);

    // c) 两边 instanceId 不等
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'other-instance' } });
    dir = useDataDir('b10c');
    writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    r = runExe(['--diagnose', 'state', '--root', FIX]);
    p = parseSingleLineJson(r.stdout);
    j = p.json ?? {};
    expect(bad, r.status === 0 && p.ok, `c: 运行/解析失败 exit=${r.status} ${p.reason ?? ''}`);
    expect(bad, j.ok === true, `c: ok=${j.ok}`);
    expect(bad, j.state === 'conflict', `c(instanceId 不等): state=${j.state}`);
    expect(bad, j.decision === 'refuse_conflict', `c: decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'refuse', `c: exitPolicy=${j.exitPolicy}`);
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' } });
    return result(bad);
  });

  await guard(ITEMS[10], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, { health: { mode: 'hang' }, resetRecords: true });
    const dir = useDataDir('b11');
    writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    const t0 = Date.now();
    const r = runExe(['--diagnose', 'state', '--root', FIX], { timeout: 15_000 });
    const elapsed = Date.now() - t0;
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.state === 'unconfirmed', `state=${j.state}`);
    expect(bad, j.decision === 'refuse_unconfirmed', `decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'refuse', `exitPolicy=${j.exitPolicy}`);
    expect(bad, elapsed <= 8000, `耗时 ${elapsed}ms > 8000ms`);
    const healthReqs = fixtureRecords(f).filter((x) => x.method === 'GET' && x.path === '/api/health').length;
    expect(bad, healthReqs >= 1 && healthReqs <= 3, `health 请求数=${healthReqs}（应为 1..3）`);
    expect(bad, fs.existsSync(path.join(dir, '.runtime.json')), 'unconfirmed 时删了 .runtime.json');
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, resetRecords: true });
    return result(bad);
  });

  await guard(ITEMS[11], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, resetRecords: true });
    const dead = await deadPid();
    const dir = useDataDir('b12');
    const rtPath = writeRuntime(dir, { port: f.port, pid: dead, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    const before = fs.readFileSync(rtPath);
    const r = runExe(['--diagnose', 'state', '--root', FIX]);
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.state === 'stale', `state=${j.state}`);
    expect(bad, j.decision === 'spawn_own', `decision=${j.decision}`);
    expect(bad, j.exitPolicy === 'owned_graceful', `exitPolicy=${j.exitPolicy}`);
    expect(bad, fs.existsSync(rtPath), '.runtime.json 被删除');
    if (fs.existsSync(rtPath)) {
      const after = fs.readFileSync(rtPath);
      expect(bad, before.equals(after), '.runtime.json 内容被改动');
    }
    return result(bad);
  });

  await guard(ITEMS[12], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, resetRecords: true });
    const foreign = await ensureForeignAlive();
    children.add(foreign);
    foreign.once('exit', () => children.delete(foreign));
    try {
      const dir = useDataDir('b13');
      const rtPath = writeRuntime(dir, {
        port: f.port,
        pid: foreign.pid,
        instanceId: 'abc',
        startedAt: Date.now(),
        shutdownToken: FIXTURE_TOKEN,
      });
      const before = fs.readFileSync(rtPath);
      const r = runExe(['--diagnose', 'state', '--root', FIX]);
      const p = parseSingleLineJson(r.stdout);
      const j = p.json ?? {};
      expect(bad, r.status === 0, `exit=${r.status}`);
      expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.ok === true, `ok=${j.ok}`);
      expect(bad, j.state === 'stale', `state=${j.state}`);
      expect(bad, j.decision === 'spawn_own', `decision=${j.decision}`);
      expect(bad, j.exitPolicy === 'owned_graceful', `exitPolicy=${j.exitPolicy}`);
      expect(bad, pidAlive(foreign.pid), '诊断杀掉了非 node 的外部进程');
      expect(bad, fs.existsSync(rtPath), '.runtime.json 被删除');
      if (fs.existsSync(rtPath)) {
        const after = fs.readFileSync(rtPath);
        expect(bad, before.equals(after), '.runtime.json 内容被改动');
      }
    } finally {
      try {
        foreign.kill();
      } catch {
        /* ignore */
      }
      const ex = await waitForExit(foreign, 2000);
      if (ex.timedOut) {
        try {
          spawnSync('taskkill', ['/PID', String(foreign.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
        } catch {
          /* ignore */
        }
      }
    }
    return result(bad);
  });

  await guard(ITEMS[13], async () => {
    const bad = [];
    const srv = await startRealServer('b14');
    try {
      // 真实 runtime 8 字段
      for (const k of ['port', 'pid', 'instanceId', 'startedAt', 'url', 'appRoot', 'version', 'shutdownToken']) {
        const v = srv.rt[k];
        expect(bad, v !== undefined && v !== null && v !== '', `runtime 缺 ${k}`);
      }
      expect(bad, srv.rt.pid === srv.child.pid, `runtime.pid=${srv.rt.pid} != child.pid=${srv.child.pid}`);
      expect(bad, typeof srv.rt.port === 'number', 'runtime.port 非数字');
      expect(bad, typeof srv.rt.instanceId === 'string' && srv.rt.instanceId.length > 0, 'runtime.instanceId 为空');
      expect(bad, typeof srv.rt.startedAt === 'number', 'runtime.startedAt 非数字');
      expect(bad, typeof srv.rt.shutdownToken === 'string' && srv.rt.shutdownToken.length > 0, 'runtime.shutdownToken 为空');
      // health 与 runtime 一致
      const h = srv.health.json ?? {};
      expect(bad, srv.health.status === 200, `health status=${srv.health.status}`);
      expect(bad, h.ok === true, `health.ok=${h.ok}`);
      expect(bad, h.pid === srv.rt.pid, `health.pid=${h.pid} != runtime.pid=${srv.rt.pid}`);
      expect(bad, h.port === srv.rt.port, `health.port=${h.port} != runtime.port=${srv.rt.port}`);
      expect(bad, h.instanceId === srv.rt.instanceId, `health.instanceId=${h.instanceId} != runtime.instanceId=${srv.rt.instanceId}`);

      writePortable({ dataDir: srv.dir });
      const rtBefore = fs.readFileSync(srv.runtimePath);
      const r = runExe(['--diagnose', 'state', '--root', FIX]);
      const p = parseSingleLineJson(r.stdout);
      const j = p.json ?? {};
      expect(bad, r.status === 0, `exit=${r.status}`);
      expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.mode === 'state', `mode=${j.mode}`);
      expect(bad, j.ok === true, `ok=${j.ok}`);
      expect(bad, j.state === 'external', `state=${j.state}`);
      expect(bad, j.decision === 'adopt_external', `decision=${j.decision}`);
      expect(bad, j.exitPolicy === 'external_none', `exitPolicy=${j.exitPolicy}`);
      expect(bad, j.url === `http://127.0.0.1:${srv.rt.port}`, `url=${j.url}`);
      expect(bad, j.runtime?.pid === srv.rt.pid, `runtime.pid=${j.runtime?.pid}`);
      expect(bad, j.runtime?.port === srv.rt.port, `runtime.port=${j.runtime?.port}`);
      expect(bad, j.runtime?.instanceId === srv.rt.instanceId, `runtime.instanceId=${j.runtime?.instanceId}`);
      expect(bad, j.runtime?.version === srv.rt.version, `runtime.version=${j.runtime?.version}`);
      expect(bad, samePath(j.config?.dataDir, srv.dir), `config.dataDir=${j.config?.dataDir}`);
      expect(bad, !r.stdout.includes(srv.rt.shutdownToken), 'stdout 泄露 shutdownToken');
      expect(bad, !hasTokenKeyDeep(j), '输出 JSON 含 shutdownToken 字段');
      expect(bad, fs.readFileSync(srv.runtimePath).equals(rtBefore), 'state 诊断改动了 .runtime.json');
    } finally {
      await stopRealServer(srv);
    }
    return result(bad);
  });

  // ============================================================ C. 优雅停机与 Job（15–19）

  await guard(ITEMS[14], async () => {
    const bad = [];
    const f = await getA();
    await fixtureConfig(f, {
      health: { mode: 'ok', instanceId: 'abc' },
      shutdown: { status: 202, body: { ok: true, shuttingDown: true }, exitAfter: 80 },
      resetRecords: true,
    });
    const dir = useDataDir('c15');
    writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN });
    const r = runExe(
      ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', String(f.pid), '--expect-instance', 'abc'],
      { timeout: 25_000 },
    );
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'shutdown', `mode=${j.mode}`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.requested === true, `requested=${j.requested}`);
    expect(bad, j.status === 202, `status=${j.status}`);
    expect(bad, j.accepted === true, `accepted=${j.accepted}`);
    expect(bad, j.exited === true, `exited=${j.exited}`);
    expect(bad, j.forced === false, `forced=${j.forced}`);
    expect(bad, typeof j.waitMs === 'number', `waitMs=${j.waitMs}`);
    expect(bad, !r.stdout.includes(FIXTURE_TOKEN), 'stdout 泄露 token');

    const recs = fixtureRecords(f);
    const posts = recs.filter((x) => x.method === 'POST' && x.path === '/api/shutdown');
    expect(bad, posts.length === 1, `POST /api/shutdown 次数=${posts.length}`);
    const post = posts[0] ?? { headers: {} };
    const h = post.headers ?? {};
    const lowerHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
    expect(bad, post.method === 'POST', `method=${post.method}`);
    expect(bad, post.path === '/api/shutdown', `path=${post.path}`);
    expect(bad, lowerHeaders['x-podchat-shutdown-token'] === FIXTURE_TOKEN, 'token header 不等于 runtime 的值');
    expect(bad, lowerHeaders.host === `127.0.0.1:${f.port}`, `Host=${lowerHeaders.host}`);
    expect(bad, lowerHeaders.origin === undefined, `带 Origin=${lowerHeaders.origin}`);
    expect(bad, lowerHeaders['content-type'] === undefined, `带 Content-Type=${lowerHeaders['content-type']}`);
    expect(bad, lowerHeaders['content-length'] === '0', `Content-Length=${lowerHeaders['content-length']}`);
    expect(bad, lowerHeaders['x-forwarded-for'] === undefined, '带 X-Forwarded-For');
    expect(bad, lowerHeaders['x-real-ip'] === undefined, '带 X-Real-IP');
    expect(bad, !Object.keys(lowerHeaders).some((k) => k.startsWith('x-forwarded-')), '带 X-Forwarded-*');
    expect(bad, String(post.body ?? '') === '', `body 非空=${String(post.body ?? '').slice(0, 80)}`);

    // 夹具按配置在 202 后退出；等它退出（并让下一次用例使用新夹具）
    await waitForExit(f.child, 3000);
    fixtureA = null;
    return result(bad);
  });

  let fixtureB = null;
  const getB = async () => (fixtureB ??= await startFixture());

  await guard(ITEMS[15], async () => {
    const bad = [];
    const f = await getB();
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, shutdown: { status: 202, body: { ok: true, shuttingDown: true } }, resetRecords: true });
    const dir = useDataDir('c16');
    const rtPath = writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN_B });
    const rtBefore = fs.readFileSync(rtPath);
    const cases = [
      ['缺 --expect-pid', ['--diagnose', 'shutdown', '--root', FIX, '--expect-instance', 'abc'], 'EXPECT_PID_REQUIRED'],
      ['--expect-pid 0', ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', '0', '--expect-instance', 'abc'], 'EXPECT_PID_REQUIRED'],
      ['错 pid', ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', String(f.pid + 1), '--expect-instance', 'abc'], 'EXPECT_MISMATCH'],
      ['错 instance', ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', String(f.pid), '--expect-instance', 'wrong-instance'], 'EXPECT_MISMATCH'],
    ];
    for (const [name, args, expectedError] of cases) {
      const r = runExe(args, { timeout: 12_000 });
      const p = parseSingleLineJson(r.stdout);
      const j = p.json ?? {};
      expect(bad, r.status === 2, `${name}: exit=${r.status}`);
      expect(bad, p.ok, `${name}: stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.mode === 'shutdown', `${name}: mode=${j.mode}`);
      expect(bad, j.ok === false, `${name}: ok=${j.ok}`);
      expect(bad, j.error === expectedError, `${name}: error=${j.error}`);
    }
    const recs = fixtureRecords(f);
    expect(bad, recs.length === 0, `门禁拒绝时仍请求了夹具 ${recs.length} 次：${recs.slice(0, 3).map((x) => `${x.method} ${x.path}`).join(', ')}`);
    expect(bad, pidAlive(f.pid), '夹具进程被门禁路径杀掉');
    expect(bad, fs.existsSync(rtPath), '门禁路径删了 .runtime.json');
    if (fs.existsSync(rtPath)) expect(bad, fs.readFileSync(rtPath).equals(rtBefore), '门禁路径改了 .runtime.json');
    return result(bad);
  });

  await guard(ITEMS[16], async () => {
    const bad = [];
    const srv = await startRealServer('c17');
    try {
      writePortable({ dataDir: srv.dir });
      const r = runExe(
        ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', String(srv.rt.pid), '--expect-instance', String(srv.rt.instanceId)],
        { timeout: 25_000 },
      );
      const p = parseSingleLineJson(r.stdout);
      const j = p.json ?? {};
      expect(bad, r.status === 0, `exit=${r.status}`);
      expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
      expect(bad, j.mode === 'shutdown', `mode=${j.mode}`);
      expect(bad, j.ok === true, `ok=${j.ok}`);
      expect(bad, j.requested === true, `requested=${j.requested}`);
      expect(bad, j.status === 202, `status=${j.status}`);
      expect(bad, j.accepted === true, `accepted=${j.accepted}`);
      expect(bad, j.exited === true, `exited=${j.exited}`);
      expect(bad, j.forced === false, `forced=${j.forced}`);
      expect(bad, typeof j.waitMs === 'number' && j.waitMs <= 10_500, `waitMs=${j.waitMs}`);
      expect(bad, !r.stdout.includes(srv.rt.shutdownToken), 'stdout 泄露 shutdownToken');
      expect(bad, !hasTokenKeyDeep(j), '输出 JSON 含 shutdownToken 字段');

      const ex = await waitForExit(srv.child, 5_000);
      expect(bad, !ex.timedOut, '真 server 在诊断返回后 5s 仍未退出');
      expect(bad, ex.code === 0, `server exit code=${ex.code}`);
      expect(bad, !fs.existsSync(srv.runtimePath), '.runtime.json 未删除');
      const wal = walSize(srv.dir);
      expect(bad, wal === 0, `app.db-wal 大小=${wal}`);
    } finally {
      await stopRealServer(srv);
    }
    return result(bad);
  });

  await guard(ITEMS[17], async () => {
    const bad = [];
    const f = await getB();
    await fixtureConfig(f, {
      health: { mode: 'ok', instanceId: 'abc' },
      shutdown: { status: 403, body: { error: 'INVALID_SHUTDOWN_TOKEN' } },
      resetRecords: true,
    });
    const dir = useDataDir('c18');
    const rtPath = writeRuntime(dir, { port: f.port, pid: f.pid, instanceId: 'abc', startedAt: Date.now(), shutdownToken: FIXTURE_TOKEN_B });
    const rtBefore = fs.readFileSync(rtPath);
    const r = runExe(
      ['--diagnose', 'shutdown', '--root', FIX, '--expect-pid', String(f.pid), '--expect-instance', 'abc'],
      { timeout: 15_000 },
    );
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'shutdown', `mode=${j.mode}`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, j.requested === true, `requested=${j.requested}`);
    expect(bad, j.status === 403, `status=${j.status}`);
    expect(bad, j.accepted === false, `accepted=${j.accepted}`);
    expect(bad, j.exited === false, `exited=${j.exited}`);
    expect(bad, j.forced === false, `forced=${j.forced}`);
    expect(bad, typeof j.waitMs === 'number' && j.waitMs < 6000, `waitMs=${j.waitMs}`);
    expect(bad, !r.stdout.includes(FIXTURE_TOKEN_B), 'stdout 泄露 token');
    const posts = fixtureRecords(f).filter((x) => x.method === 'POST' && x.path === '/api/shutdown');
    expect(bad, posts.length >= 1 && posts.length <= 3, `403 时 POST 次数=${posts.length}（应为 1..3）`);
    expect(bad, pidAlive(f.pid), '403 后夹具进程被强杀');
    const h = await rawHttp({ port: f.port, path: '/api/health', timeoutMs: 2000 }).catch(() => null);
    expect(bad, h?.status === 200 && h.json?.ok === true, `403 后夹具不再健康（status=${h?.status}）`);
    expect(bad, fs.existsSync(rtPath), '403 路径删了 .runtime.json');
    if (fs.existsSync(rtPath)) expect(bad, fs.readFileSync(rtPath).equals(rtBefore), '403 路径改了 .runtime.json');
    await fixtureConfig(f, { health: { mode: 'ok', instanceId: 'abc' }, shutdown: { status: 202, body: { ok: true, shuttingDown: true } } });
    return result(bad);
  });

  await guard(ITEMS[18], async () => {
    const bad = [];
    const r = runExe(['--diagnose', 'job-selftest', '--root', FIX], { timeout: 15_000 });
    const p = parseSingleLineJson(r.stdout);
    const j = p.json ?? {};
    expect(bad, r.status === 0, `exit=${r.status}`);
    expect(bad, p.ok, `stdout 非单行 JSON（${p.reason ?? ''}）`);
    expect(bad, j.mode === 'job-selftest', `mode=${j.mode}`);
    expect(bad, j.ok === true, `ok=${j.ok}`);
    expect(bad, Number.isInteger(j.childPid) && j.childPid > 0, `childPid=${j.childPid}`);
    if (Number.isInteger(j.childPid) && j.childPid > 0) {
      const childPid = j.childPid;
      const deadline = Date.now() + 3000;
      let dead = !pidAlive(childPid);
      while (!dead && Date.now() < deadline) {
        await delay(100);
        dead = !pidAlive(childPid);
      }
      expect(bad, dead, `壳退出 3s 后 childPid=${childPid} 仍存活（Job KILL_ON_JOB_CLOSE 未生效）`);
      if (!dead) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          try {
            spawnSync('taskkill', ['/PID', String(childPid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
          } catch {
            /* ignore */
          }
        }
      }
    }
    return result(bad);
  });

  // ============================================================ D. 打包与静态守卫（20–24）

  let packRun = null;
  const ensurePack = () => {
    if (!packRun) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-portable.mjs'), '--desktop', '--no-build'], {
        cwd: ROOT,
        env: cleanEnv({ TMP: path.join(ROOT, 'tmp', 'esbuild-tmp'), TEMP: path.join(ROOT, 'tmp', 'esbuild-tmp') }),
        encoding: 'utf8',
        timeout: 600_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      packRun = {
        status: r.status,
        stdout: r.stdout ?? '',
        stderr: r.stderr ?? '',
        error: r.error,
      };
    }
    return packRun;
  };
  const stageDir = path.join(ROOT, 'tmp', 'portable', `podchat-便携-v${APP_VERSION}-win-x64`);

  await guard(ITEMS[19], async () => {
    const bad = [];
    const pack = ensurePack();
    expect(bad, pack.status === 0, `pack exit=${pack.status}，${String(pack.stderr || pack.stdout).trim().slice(-300)}`);
    if (pack.status !== 0) return result(bad);
    for (const f of ['PodChat.exe', 'node.exe', 'dist/server.js', 'dist/web/index.html', 'launcher.mjs', 'start.cmd', 'stop.cmd', 'README-便携版.txt', 'PORTABLE-MANIFEST.json']) {
      expect(bad, fs.existsSync(path.join(stageDir, f)), `stage 缺 ${f}`);
    }
    if (!fs.existsSync(stageDir)) return result(bad);
    const top = fs.readdirSync(stageDir, { withFileTypes: true });
    expect(bad, !top.some((e) => /^data$/i.test(e.name) && e.isDirectory()), 'stage 顶层含 data/');
    expect(bad, !top.some((e) => /^portable\.json$/i.test(e.name)), 'stage 顶层含 portable.json');
    expect(bad, !top.some((e) => /^\.env/i.test(e.name)), 'stage 顶层含 .env');
    const badFiles = [];
    walkTree(stageDir, (abs, rel, ent) => {
      if (ent.isDirectory()) return;
      const base = path.basename(rel);
      if (/\.runtime\.json$/i.test(base)) badFiles.push(`${rel}（.runtime.json）`);
      if (/^portable\.json$/i.test(base)) badFiles.push(`${rel}（portable.json）`);
      if (/\.db(?:-wal|-shm)?$/i.test(base)) badFiles.push(`${rel}（数据库）`);
      if (/\.key$/i.test(base)) badFiles.push(`${rel}（key）`);
      if (/\.log$/i.test(base)) badFiles.push(`${rel}（log）`);
    });
    expect(bad, badFiles.length === 0, `stage 命中禁带文件：${badFiles.slice(0, 5).join(', ')}`);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(stageDir, 'PORTABLE-MANIFEST.json'), 'utf8'));
      expect(bad, manifest.app === 'podchat', `manifest.app=${manifest.app}`);
      expect(bad, manifest.design === `v${APP_VERSION}`, `manifest.design=${manifest.design} != v${APP_VERSION}`);
      expect(bad, manifest.desktop === true, `manifest.desktop=${manifest.desktop}`);
      expect(bad, manifest.shell?.file === 'PodChat.exe', `manifest.shell.file=${manifest.shell?.file}`);
      expect(bad, manifest.shell?.version === SHELL_VERSION_EXPECTED, `manifest.shell.version=${manifest.shell?.version}`);
      const actual = fs.existsSync(path.join(stageDir, 'PodChat.exe')) ? sha256File(path.join(stageDir, 'PodChat.exe')) : '';
      expect(bad, typeof manifest.shell?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(manifest.shell.sha256), 'manifest.shell.sha256 非 64 hex');
      expect(bad, manifest.shell?.sha256 === actual, `manifest.shell.sha256=${manifest.shell?.sha256} 与实际 ${actual} 不一致`);
    } catch (e) {
      expect(bad, false, `PORTABLE-MANIFEST.json 读取/解析失败：${e.message}`);
    }
    const readme = fs.readFileSync(path.join(stageDir, 'README-便携版.txt'), 'utf8');
    expect(bad, readme.includes('PodChat.exe'), 'README 未提 PodChat.exe');
    expect(bad, readme.includes('WebView2'), 'README 未提 WebView2');
    expect(bad, readme.includes('start.cmd'), 'README 未提 start.cmd 兜底');
    expect(bad, readme.includes('DATA_DIR'), 'README 未提 DATA_DIR');
    return result(bad);
  });

  await guard(ITEMS[20], async () => {
    const bad = [];
    const pack = ensurePack();
    expect(bad, pack.status === 0, `pack exit=${pack.status}，${String(pack.stderr || pack.stdout).trim().slice(-300)}`);
    if (pack.status !== 0) return result(bad);
    const zipPath = path.join(ROOT, 'backups', `podchat-desktop-v${APP_VERSION}-win-x64.zip`);
    expect(bad, fs.existsSync(zipPath), `zip 不存在：${path.relative(ROOT, zipPath)}`);
    if (!fs.existsSync(zipPath)) return result(bad);
    expect(bad, /^[\x20-\x7E]+$/.test(path.basename(zipPath)), `zip 文件名不是 ASCII：${path.basename(zipPath)}`);
    expect(bad, fs.statSync(zipPath).size > 1024 * 1024, `zip 大小异常：${fs.statSync(zipPath).size}`);
    const psPath = zipPath.replace(/'/g, "''");
    const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead('${psPath}'); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`;
    const zr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(bad, zr.status === 0, `ZipFile 读取失败 exit=${zr.status} ${String(zr.stderr ?? '').trim().slice(-200)}`);
    const entries = String(zr.stdout ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
      .filter(Boolean);
    expect(bad, entries.length > 0, 'zip 条目为空');
    for (const need of ['PodChat.exe', 'node.exe', 'launcher.mjs', 'dist/server.js', 'PORTABLE-MANIFEST.json']) {
      expect(bad, entries.includes(need), `zip 缺条目 ${need}`);
    }
    return result(bad);
  });

  await guard(ITEMS[21], async () => {
    const bad = [];
    const confPath = path.join(TAURI_DIR, 'tauri.conf.json');
    expect(bad, fs.existsSync(confPath), '缺 apps/desktop/src-tauri/tauri.conf.json');
    let conf = null;
    if (fs.existsSync(confPath)) {
      try {
        conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
      } catch (e) {
        expect(bad, false, `tauri.conf.json 不是合法 JSON：${e.message}`);
      }
    }
    if (conf) {
      expect(bad, conf.productName === 'PodChat', `productName=${conf.productName}`);
      expect(bad, typeof conf.identifier === 'string' && conf.identifier.trim() !== '', `identifier=${conf.identifier}`);
      expect(bad, conf.bundle?.active === false, `bundle.active=${conf.bundle?.active}`);
      const cargoPath = path.join(TAURI_DIR, 'Cargo.toml');
      const cargoText = fs.existsSync(cargoPath) ? fs.readFileSync(cargoPath, 'utf8') : '';
      const noUpdater = !(conf.plugins && Object.prototype.hasOwnProperty.call(conf.plugins, 'updater')) && !/tauri-plugin-updater/.test(cargoText);
      expect(bad, noUpdater, '配置或 Cargo.toml 含 updater 插件');
    }
    const rustFiles = readRustFiles();
    expect(bad, rustFiles.length > 0, 'apps/desktop/src-tauri/src 下没有 .rs 源码');
    const raw = rustFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
    const code = stripCfgTestItems(stripRustComments(raw));
    const required = [
      'WebviewUrl::External',
      '.data_directory(',
      '.disable_drag_drop_handler(',
      '.devtools(false)',
      'show_menu_on_left_click(false)',
      'app.exit(0)',
      'RunEvent::ExitRequested',
      'prevent_exit',
    ];
    const missing = required.filter((t) => !code.includes(t));
    expect(bad, missing.length === 0, `壳源码缺：${missing.join(', ')}`);
    // PE 子系统必须是 Windows GUI（2）；3 = 控制台子系统，双击会弹黑框（2026-12-30 实机抓到并修）
    try {
      const pe = fs.readFileSync(EXE);
      const peOff = pe.readUInt32LE(0x3c);
      const peSig = pe.toString('latin1', peOff, peOff + 4);
      const subsystem = pe.readUInt16LE(peOff + 24 + 68);
      expect(bad, peSig === 'PE\0\0' && subsystem === 2, `PodChat.exe PE 子系统=${subsystem}（应为 2 Windows GUI；3=CUI 会弹黑框）`);
    } catch (e) {
      expect(bad, false, `读取 PodChat.exe PE 头失败：${e?.message ?? String(e)}`);
    }
    return result(bad);
  });

  await guard(ITEMS[22], async () => {
    const bad = [];
    const capDir = path.join(TAURI_DIR, 'capabilities');
    const capFiles = fs.existsSync(capDir) ? fs.readdirSync(capDir).filter((f) => f.toLowerCase().endsWith('.json')) : [];
    expect(bad, capFiles.length > 0, 'capabilities/ 下没有 JSON');
    let capsOk = true;
    for (const f of capFiles) {
      let cap;
      try {
        cap = JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf8'));
      } catch (e) {
        expect(bad, false, `${f} 不是合法 JSON：${e.message}`);
        capsOk = false;
        continue;
      }
      const perms = Array.isArray(cap.permissions) ? cap.permissions : [];
      const onlyCore = perms.length > 0 && perms.every((p) => p === 'core:default' || (p && typeof p === 'object' && p.identifier === 'core:default'));
      expect(bad, onlyCore, `${f}: permissions=${JSON.stringify(cap.permissions)}`);
      expect(bad, !Object.prototype.hasOwnProperty.call(cap, 'remote'), `${f}: 含 remote 域块`);
      expect(bad, !hasKeyDeep(cap, 'dangerousRemoteDomainIpcAccess'), `${f}: 含 dangerousRemoteDomainIpcAccess`);
      if (!onlyCore || Object.prototype.hasOwnProperty.call(cap, 'remote')) capsOk = false;
    }
    const confPath = path.join(TAURI_DIR, 'tauri.conf.json');
    if (fs.existsSync(confPath)) {
      let conf = null;
      try {
        conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
      } catch {
        /* #22 已报；这里只做安全面断言 */
      }
      if (conf) {
        expect(bad, conf.app?.withGlobalTauri !== true && conf.withGlobalTauri !== true, 'withGlobalTauri 被启用');
        expect(bad, !hasKeyDeep(conf, 'dangerousRemoteDomainIpcAccess'), 'tauri.conf 含 dangerousRemoteDomainIpcAccess');
      }
    } else {
      expect(bad, false, '缺 tauri.conf.json（无法核对 withGlobalTauri/dangerousRemoteDomainIpcAccess）');
    }
    const rustFiles = readRustFiles();
    expect(bad, rustFiles.length > 0, '没有壳源码（无法做安全静态检查）');
    const raw = rustFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
    const code = stripCfgTestItems(stripRustComments(raw));
    expect(bad, !/taskkill/i.test(code), '壳源码含 taskkill');
    expect(bad, !code.includes('--stop'), '壳源码含 --stop');
    const tokenLines = code.split(/\r?\n/).filter((l) => /shutdown_?token/i.test(l));
    const leakLines = tokenLines.filter((l) =>
      /(println!|eprintln!|print!|log::|dbg!|tracing::|WebviewUrl|Url::parse|\.navigate\(|\.eval\(|html!)/i.test(l),
    );
    expect(bad, leakLines.length === 0, `shutdownToken 进入日志/URL/页面的调用：${leakLines.slice(0, 2).map((s) => s.trim()).join(' | ')}`);
    expect(bad, /x-podchat-shutdown-token/i.test(code), '壳源码未出现 X-PodChat-Shutdown-Token 头');
    expect(bad, !/"(?:origin|content-type|forwarded|x-forwarded-for|x-real-ip)"/i.test(code), 'shell 请求代码设置了 Origin/Content-Type/代理头');
    // 「GUI 退出路径无 std::process::exit」：诊断 CLI（通常在 main 顶部）允许退出码返回；
    // ExitRequested 守卫附近（同一段退出处理）不允许。
    const exitIdx = code.indexOf('RunEvent::ExitRequested');
    if (exitIdx >= 0) {
      const windowText = code.slice(Math.max(0, exitIdx - 400), exitIdx + 1600);
      expect(bad, !windowText.includes('std::process::exit'), 'ExitRequested 退出守卫附近出现 std::process::exit');
    } else {
      expect(bad, false, '未见 RunEvent::ExitRequested（无法核对退出路径）');
    }
    return result(bad);
  });

  await guard(ITEMS[23], async () => {
    const bad = [];
    const pristine = path.join(CASES_DIR, 'd24-pristine');
    fs.rmSync(pristine, { recursive: true, force: true });
    writePortable({ dataDir: pristine });
    const before = snapshotTree(FIX);
    const r1 = runLauncher(['--print-config'], { cwd: CWD_ELSE });
    const p1 = parseSingleLineJson(r1.stdout);
    const j1 = p1.json ?? {};
    expect(bad, r1.status === 0, `print-config exit=${r1.status}`);
    expect(bad, p1.ok, `print-config stdout 非单行 JSON（${p1.reason ?? ''}）`);
    expect(bad, samePath(j1.dataDir, pristine), `print-config dataDir=${j1.dataDir}`);
    expect(bad, !fs.existsSync(pristine), '--print-config 创建了 dataDir');
    const after = snapshotTree(FIX);
    expect(bad, before === after, '--print-config 前后 fixture 目录有变化（有文件写出）');

    const checkDir = path.join(CASES_DIR, 'd24-check');
    fs.rmSync(checkDir, { recursive: true, force: true });
    writePortable({ dataDir: checkDir });
    const r2 = runLauncher(['--check'], { cwd: CWD_ELSE });
    expect(bad, r2.status === 0, `--check exit=${r2.status}：${(r2.stderr || r2.stdout).trim().slice(-200)}`);
    expect(bad, fs.existsSync(checkDir), '--check 未创建可写测试目录');
    const probes = findProbeResidue(checkDir);
    expect(bad, probes.length === 0, `--check 留下探针：${probes.join(', ')}`);
    // 旧三套（accept-portable 33 / accept-portable-shutdown 34 / accept-instance-id 18）由根全量回归覆盖，这里不跑。
    return result(bad);
  });

  await guard(ITEMS[24], async () => {
    const bad = [];
    const statePath = path.join(TAURI_DIR, 'src', 'state.rs');
    const guiPath = path.join(TAURI_DIR, 'src', 'gui.rs');
    expect(bad, fs.existsSync(statePath), '缺 apps/desktop/src-tauri/src/state.rs');
    expect(bad, fs.existsSync(guiPath), '缺 apps/desktop/src-tauri/src/gui.rs');
    if (fs.existsSync(statePath)) {
      const stateCode = stripCfgTestItems(stripRustComments(fs.readFileSync(statePath, 'utf8')));
      expect(bad, /pub\s+fn\s+toggle_menu_label\b/.test(stateCode), 'state.rs 缺 pub fn toggle_menu_label');
      expect(bad, stateCode.includes('"隐藏 PodChat"'), 'state.rs 缺 "隐藏 PodChat" 文案');
      expect(bad, stateCode.includes('"显示 PodChat"'), 'state.rs 缺 "显示 PodChat" 文案');
    }
    if (fs.existsSync(guiPath)) {
      const guiCode = stripCfgTestItems(stripRustComments(fs.readFileSync(guiPath, 'utf8')));
      expect(bad, /\btoggle_item\s*:\s*Option\s*<\s*MenuItem\s*<\s*Wry\s*>\s*>/.test(guiCode), 'gui.rs ShellState 缺 toggle_item 字段');
      expect(bad, /toggle_item\s*=\s*Some\s*\(/.test(guiCode), 'gui.rs 未在 setup_shell 保存 toggle_item');
      const syncIdx = guiCode.indexOf('fn sync_toggle_item_async');
      if (syncIdx >= 0) {
        const syncBrace = guiCode.indexOf('{', syncIdx);
        const syncEnd = syncBrace >= 0 ? findMatchingBrace(guiCode, syncBrace) : -1;
        const syncBody = syncEnd >= 0 ? guiCode.slice(syncBrace, syncEnd + 1) : '';
        expect(bad, syncBody.includes('std::thread::spawn'), 'sync_toggle_item_async 未使用 std::thread::spawn 后台线程');
        expect(bad, /\.set_text\s*\(\s*toggle_menu_label\s*\(/.test(syncBody), 'sync_toggle_item_async 未调用 item.set_text(toggle_menu_label(...))');
      } else {
        expect(bad, false, 'gui.rs 缺 sync_toggle_item_async');
      }
      const menuIdx = guiCode.indexOf('fn handle_menu');
      if (menuIdx >= 0) {
        const menuBrace = guiCode.indexOf('{', menuIdx);
        const menuEnd = menuBrace >= 0 ? findMatchingBrace(guiCode, menuBrace) : -1;
        const menuBody = menuEnd >= 0 ? guiCode.slice(menuBrace, menuEnd + 1) : '';
        expect(bad, /"show"\s*=>\s*handle_toggle_window\s*\(/.test(menuBody), 'handle_menu 中 "show" 未路由到 handle_toggle_window');
      } else {
        expect(bad, false, 'gui.rs 缺 handle_menu');
      }
      const toggleIdx = guiCode.indexOf('fn handle_toggle_window');
      if (toggleIdx >= 0) {
        const toggleBrace = guiCode.indexOf('{', toggleIdx);
        const toggleEnd = toggleBrace >= 0 ? findMatchingBrace(guiCode, toggleBrace) : -1;
        const toggleBody = toggleEnd >= 0 ? guiCode.slice(toggleBrace, toggleEnd + 1) : '';
        expect(bad, toggleBody.includes('is_visible'), 'handle_toggle_window 未检查 window.is_visible');
        expect(bad, toggleBody.includes('window.hide()'), 'handle_toggle_window 未在可见时调用 window.hide()');
        expect(bad, toggleBody.includes('handle_wake'), 'handle_toggle_window 未在隐藏/未建窗时回落 handle_wake');
      } else {
        expect(bad, false, 'gui.rs 缺 handle_toggle_window');
      }
    }
    return result(bad);
  });
}

// ---------------------------------------------------------------- 收尾

try {
  await runAll();
} catch (e) {
  while (emitted < ITEMS.length) {
    ok(ITEMS[emitted], false, `套件异常：${e?.message ?? String(e)}`);
  }
} finally {
  for (const child of [...children]) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  for (const f of fixtureServers) {
    try {
      f.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  await delay(200);
  try {
    fs.rmSync(RUN_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

while (emitted < ITEMS.length) {
  ok(ITEMS[emitted], false, '未执行（套件提前结束）');
}

console.log(`Windows 桌面壳：${passed}/${ITEMS.length} 通过`);
if (failed > 0) process.exit(1);
