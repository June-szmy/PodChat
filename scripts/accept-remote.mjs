// v1.12.0-remote.1 远程访问模式验收（27 项）
// 依据：docs/design/20261218/DESIGN-20261218-remote-access-draft.md（v2.2 定稿）
// 用法：node scripts/accept-remote.mjs
//
// 不连真实云端：起独立数据目录的 tsx 进程，用 node:http 伪造 Host / Origin（fetch 改不了 Host），
// WS 用 ws 客户端带自定义头。真 Caddy / frp / IP 证书链路在实施后手测。
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'accept-remote');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const MAIN = path.join(ROOT, 'apps', 'server', 'src', 'main.ts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`);
}

const active = new Set();
function stop(srv) {
  try {
    srv.child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  active.delete(srv);
}
async function stopWait(srv) {
  stop(srv);
  await Promise.race([once(srv.child, 'exit'), sleep(2500)]);
  try {
    srv.child.kill('SIGKILL');
  } catch {
    /* already exited */
  }
  await sleep(150);
}
process.on('exit', () => {
  for (const s of active) {
    try {
      s.child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
});

async function raw(port, method, p, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  headers.Host = opts.host ?? `127.0.0.1:${port}`;
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.origin !== undefined) headers.Origin = opts.origin;
  let payload = '';
  if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body;
        try {
          body = JSON.parse(data);
        } catch {
          body = data;
        }
        resolve({
          status: res.statusCode ?? 0,
          body,
          setCookie: (res.headers['set-cookie'] ?? []).join('; ') ?? '',
          retryAfter: res.headers['retry-after'] ?? '',
          headers: res.headers,
        });
      });
    });
    req.on('error', (e) => resolve({ status: -1, body: String(e.message), setCookie: '', retryAfter: '', headers: {} }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function boot(dataDir, port, extraEnv = {}) {
  const child = spawn(process.execPath, [TSX, MAIN], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  const srv = { child, port, out: () => out };
  active.add(srv);
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const r = await raw(port, 'GET', '/api/health');
    if (r.status === 200 || r.status === 401) return srv;
    await sleep(150);
  }
  return { ...srv, failed: true };
}

/** 拿到 server 对象但端口顺延时不会发生：每个场景启动前用 freePort() 找空口。 */

function cookiePair(setCookie) {
  return String(setCookie ?? '').split(';')[0] ?? '';
}

/** 打开 / 拒绝一次 WS 握手：返回 101（已打开）、HTTP 状态码、0（网络错）或 -1（超时）。 */
function wsTry(port, { host, origin, cookie, token } = {}) {
  return new Promise((resolve) => {
    const headers = {};
    if (host) headers.Host = host;
    if (origin !== undefined) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    if (token) headers.Authorization = `Bearer ${token}`;
    let done = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    const t = setTimeout(() => finish(-1), 4000);
    ws.on('open', () => finish(101));
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      finish(res.statusCode ?? 0);
    });
    ws.on('error', () => finish(0));
  });
}

/** 打开一个保持连接的 WS，返回 { ws, opened: Promise<boolean>, closed: Promise<number> }。 */
function wsHold(port, { host, origin, cookie, token } = {}) {
  const headers = {};
  if (host) headers.Host = host;
  if (origin !== undefined) headers.Origin = origin;
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = `Bearer ${token}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  const opened = new Promise((resolve) => {
    ws.once('open', () => resolve(true));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(false);
    });
    ws.once('error', () => resolve(false));
  });
  const closed = new Promise((resolve) => {
    ws.once('close', (code) => resolve(code));
    setTimeout(() => resolve(-1), 3000);
  });
  return { ws, opened, closed };
}

function setSettings(dataDir, entries) {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  const put = db.prepare(
    'INSERT INTO settings (key,value_plain,value_enc) VALUES (?,?,NULL) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, value_enc=NULL',
  );
  for (const [k, v] of Object.entries(entries)) put.run(k, v);
  db.close();
}
function readSetting(dataDir, key) {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'), { readOnly: true });
  const row = db.prepare('SELECT value_plain FROM settings WHERE key=?').get(key);
  db.close();
  return row?.value_plain ?? '';
}

const ORIGIN = 'https://podchat.test';
const HOST_REMOTE = 'podchat.test';

async function main() {
  if (fs.existsSync(TMP)) fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const dirA = path.join(TMP, 'main');
  fs.mkdirSync(dirA, { recursive: true });
  let port = await freePort(14731);
  let A = await boot(dirA, port);
  if (A.failed) {
    console.error('主进程没起来\n' + A.out().slice(-3000));
    throw new Error('boot failed');
  }

  // ---------------------------------------------------------------- 前置：解锁 + 取令牌 + 建外部通道 key
  const unlock = await raw(port, 'POST', '/api/unlock', { body: { passphrase: 'podchat-smoke' } });
  if (unlock.status !== 200) console.log('[info] unlock status=' + unlock.status);
  let token = String((await raw(port, 'GET', '/api/lan')).body?.token ?? '');
  {
    await raw(port, 'PUT', '/api/external/channel', { body: { enabled: true } });
    const ag = await raw(port, 'POST', '/api/agents', { body: { name: '远程验收外部', handle: 'remote-probe', kind: 'external' } });
    const key = await raw(port, 'POST', '/api/external/keys', { body: { agentId: ag.body?.id, name: 'remote-key' } });
    await raw(port, 'PUT', '/api/external/settings', { body: { exposePaths: true } });
    var extKey = String(key.body?.secret ?? '');
    var extAgentId = ag.body?.id ?? '';
  }
  let remoteCookie = '';
  async function authCookie(host, tok = token) {
    const r = await raw(port, 'POST', '/api/lan/auth', { host, body: { token: tok } });
    if (r.status === 200) {
      const pair = cookiePair(r.setCookie);
      remoteCookie = pair;
      return pair;
    }
    return '';
  }

  // ================================================================ R01~R20 主进程
  {
    // R01
    const r = await raw(port, 'PUT', '/api/remote', { body: { enabled: true, origin: 'http://podchat.test' } });
    const g = await raw(port, 'GET', '/api/remote');
    ok(
      'R01 http origin 被拒 400 REMOTE_ORIGIN_INVALID，且 active 仍 false / problem 为空',
      r.status === 400 && r.body?.error === 'REMOTE_ORIGIN_INVALID' && g.body?.active === false && g.body?.problem === '',
      `put=${r.status}/${r.body?.error} get=${JSON.stringify(g.body)}`,
    );
  }
  {
    // R02
    const bad = ['https://x.test/a', 'https://x.test?a=1', 'https://x.test#frag', 'https://user:pass@x.test'];
    const badStatuses = [];
    for (const origin of bad) {
      const r = await raw(port, 'PUT', '/api/remote', { body: { enabled: true, origin } });
      badStatuses.push(`${r.status}/${r.body?.error}`);
    }
    const n1 = await raw(port, 'PUT', '/api/remote', { body: { enabled: false, origin: 'https://x.test/' } });
    const n2 = await raw(port, 'PUT', '/api/remote', { body: { enabled: false, origin: 'https://X.TEST:443' } });
    ok(
      'R02 origin 校验：路径/查询/片段/userinfo 全 400；尾斜杠与 :443 归一为 https://x.test 且未激活',
      badStatuses.every((s) => s === '400/REMOTE_ORIGIN_INVALID') && n1.status === 200 && n1.body?.origin === 'https://x.test' && n1.body?.active === false && n2.status === 200 && n2.body?.origin === 'https://x.test' && n2.body?.active === false,
      `bad=${badStatuses.join(',')} norm=${n1.body?.origin}/${n2.body?.origin}`,
    );
  }
  {
    // R03
    const r = await raw(port, 'PUT', '/api/remote', { body: { enabled: true, origin: `${ORIGIN}/` } });
    const probe = await raw(port, 'GET', '/api/lan/required', { host: HOST_REMOTE });
    ok(
      'R03 启用 https://podchat.test → enabled/active true、problem 空；/api/lan/required 仍免令牌且 required+remote',
      r.status === 200 && r.body?.enabled === true && r.body?.active === true && r.body?.origin === ORIGIN && r.body?.problem === '' && probe.status === 200 && probe.body?.required === true && probe.body?.remote === true,
      `put=${r.status}/${JSON.stringify(r.body)} probe=${probe.status}/${JSON.stringify(probe.body)}`,
    );
  }
  {
    // R04
    const noTok = await raw(port, 'GET', '/api/health');
    const withTok = await raw(port, 'GET', '/api/health', { token });
    ok('R04 远程激活后回环 127.0.0.1 不再免令牌：无令牌 401、带正确 Bearer 200', noTok.status === 401 && withTok.status === 200, `noTok=${noTok.status} withTok=${withTok.status}`);
  }
  {
    // R05
    const r = await raw(port, 'GET', '/api/bootstrap', { host: HOST_REMOTE });
    ok('R05 远程 Host 无令牌访问 /api/bootstrap → 401 LAN_UNAUTHORIZED（不是 200）', r.status === 401 && r.body?.error === 'LAN_UNAUTHORIZED', `status=${r.status} err=${r.body?.error}`);
  }
  {
    // R06
    await authCookie(`127.0.0.1:${port}`); // 清桶
    const statuses = [];
    let last = null;
    for (let i = 0; i < 8; i++) {
      const r = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token: 'wrong-token-' + i });
      statuses.push(r.status);
      last = r;
    }
    const validDuringBlock = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token });
    ok(
      'R06 远程桶：前 7 次错令牌 401、第 8 次 429+Retry-After；封禁期正确令牌仍 200（先验凭证）',
      statuses.slice(0, 7).every((s) => s === 401) && statuses[7] === 429 && Number(last?.retryAfter) > 0 && validDuringBlock.status === 200,
      `statuses=${statuses.join(',')} retry=${last?.retryAfter} valid=${validDuringBlock.status}`,
    );
  }
  await authCookie(HOST_REMOTE); // 取 remoteCookie + 清桶
  {
    // R07
    const good = await raw(port, 'GET', '/api/bootstrap', { host: HOST_REMOTE, token });
    const qOnly = await raw(port, 'GET', `/api/bootstrap?token=${encodeURIComponent(token)}`, { host: HOST_REMOTE });
    const withCookie = await raw(port, 'GET', `/api/bootstrap?token=${encodeURIComponent(token)}`, { host: HOST_REMOTE, cookie: remoteCookie });
    ok(
      'R07 远程 Bearer → 200；仅 ?token= 无 header/cookie → 401；带有效 cookie+?token= → 200 且无新 Set-Cookie',
      good.status === 200 && qOnly.status === 401 && withCookie.status === 200 && !withCookie.headers['set-cookie'],
      `good=${good.status} qOnly=${qOnly.status} withCookie=${withCookie.status} setCookie=${!!withCookie.headers['set-cookie']}`,
    );
  }
  {
    // R08
    const r = await raw(port, 'POST', '/api/lan/auth', { host: HOST_REMOTE, body: { token } });
    const sc = r.setCookie;
    remoteCookie = cookiePair(sc);
    ok(
      'R08 远程 Host /api/lan/auth：Set-Cookie 含 HttpOnly、SameSite=Strict、Secure、Max-Age=2592000',
      r.status === 200 && r.body?.ok === true && /HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /;\s*Secure\b/i.test(sc) && /Max-Age=2592000/i.test(sc),
      `status=${r.status} sc=${sc}`,
    );
  }
  {
    // R09
    const r = await raw(port, 'POST', '/api/lan/auth', { host: `127.0.0.1:${port}`, body: { token } });
    ok('R09 本机 Host /api/lan/auth 的 Set-Cookie 不含 Secure（LAN HTTP 不回归）', r.status === 200 && /podchat_lan=/.test(r.setCookie) && !/;\s*Secure\b/i.test(r.setCookie), r.setCookie);
  }
  {
    // R10
    const before = await raw(port, 'GET', '/api/bootstrap', { host: HOST_REMOTE, cookie: remoteCookie });
    const oldToken = token;
    const rot = await raw(port, 'PUT', '/api/lan', { host: HOST_REMOTE, token, body: { rotate: true } });
    const newToken = String(rot.body?.token ?? '');
    const oldCookie = await raw(port, 'GET', '/api/bootstrap', { host: HOST_REMOTE, cookie: remoteCookie });
    const newBear = await raw(port, 'GET', '/api/bootstrap', { host: HOST_REMOTE, token: newToken });
    token = newToken;
    await authCookie(HOST_REMOTE);
    ok(
      'R10 远程 cookie 能通过；轮换令牌后旧 cookie 立即 401，新 token 可用',
      before.status === 200 && rot.status === 200 && newToken.length >= 32 && newToken !== oldToken && oldCookie.status === 401 && newBear.status === 200 && remoteCookie.length > 10,
      `before=${before.status} rot=${rot.status} oldCookie=${oldCookie.status} newBear=${newBear.status}`,
    );
  }
  {
    // R11
    const good = await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN, cookie: remoteCookie });
    const noneCred = await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN });
    const noneOriginNone = await wsTry(port, { host: HOST_REMOTE });
    const noneOriginBear = await wsTry(port, { host: HOST_REMOTE, token });
    const noneOriginWrong = await wsTry(port, { host: HOST_REMOTE, token: 'wrong-ws-token' });
    ok(
      'R11 WS：远程 Host+Origin+cookie 101；无凭证 401；无 Origin 无凭证 401；无 Origin+正确 Bearer 101；无 Origin+错 Bearer 401',
      good === 101 && noneCred === 401 && noneOriginNone === 401 && noneOriginBear === 101 && noneOriginWrong === 401,
      `${good}/${noneCred}/${noneOriginNone}/${noneOriginBear}/${noneOriginWrong}`,
    );
  }
  {
    // R12
    const badOrigins = ['http://podchat.test', 'https://evil.test', 'https://podchat.test:444', 'null', `http://127.0.0.1:${port}`];
    const got = [];
    for (const origin of badOrigins) got.push(await wsTry(port, { host: HOST_REMOTE, origin, cookie: remoteCookie }));
    ok('R12 WS 远程 Host 坏 Origin 全 403：错 scheme / 错 host / 错 port / null / 本地 origin', got.every((s) => s === 403), got.join(','));
  }
  {
    // R13
    const post = (origin) => raw(port, 'POST', '/api/lan/auth', { host: HOST_REMOTE, origin, body: { token } });
    const good1 = await post(ORIGIN);
    const good2 = await post('https://PODCHAT.TEST');
    const badOrigins = ['http://podchat.test', 'https://evil.test', 'https://podchat.test:444', 'null', `http://127.0.0.1:${port}`];
    const bad = [];
    for (const origin of badOrigins) bad.push(await post(origin));
    ok(
      'R13 HTTP 写请求：远程 Host 好 Origin（含大写）非 403；错 scheme/host/port、null、本地 origin 全 403 CSRF',
      good1.status === 200 && good2.status === 200 && bad.every((r) => r.status === 403 && r.body?.error === 'CSRF'),
      `good=${good1.status}/${good2.status} bad=${bad.map((r) => `${r.status}:${r.body?.error}`).join(',')}`,
    );
  }
  {
    // R14
    const suffix = await raw(port, 'GET', '/api/health', { host: 'podchat.test.evil.test', token });
    const prefix = await raw(port, 'GET', '/api/health', { host: 'evil-podchat.test', token });
    const trailing = await raw(port, 'GET', '/api/health', { host: 'podchat.test.', token });
    const upperNoTok = await raw(port, 'GET', '/api/health', { host: 'PODCHAT.TEST' });
    const portNoTok = await raw(port, 'GET', '/api/health', { host: 'podchat.test:443' });
    const xfh = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token, headers: { 'X-Forwarded-Host': 'evil.test' } });
    const plain = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token });
    ok(
      'R14 Host 精确匹配：后缀/前缀/尾点 403；大写与 :443 放行到鉴权（无令牌 401）；X-Forwarded-Host 不改变判定',
      suffix.status === 403 && suffix.body?.error === 'FORBIDDEN_HOST' && prefix.status === 403 && trailing.status === 403 && upperNoTok.status === 401 && portNoTok.status === 401 && xfh.status === 200 && plain.status === 200,
      `suffix=${suffix.status} prefix=${prefix.status} trailing=${trailing.status} upper=${upperNoTok.status} port=${portNoTok.status} xfh=${xfh.status} plain=${plain.status}`,
    );
  }
  {
    // R15
    const activeHealth = await raw(port, 'GET', '/api/health', { token });
    ok('R15 远程激活时 /api/health.local === false（本机 / 本机专属入口一律不算 local）', activeHealth.status === 200 && activeHealth.body?.local === false, `local=${activeHealth.body?.local}`);
  }
  {
    // R16
    const open = await raw(port, 'POST', '/api/files/open', { host: HOST_REMOTE, token, body: { path: 'self/x' } });
    const reveal = await raw(port, 'POST', '/api/files/reveal', { host: HOST_REMOTE, token, body: { path: 'self/x' } });
    ok('R16 远程激活时带令牌 POST /api/files/open、/api/files/reveal → 403（本机专属关闭）', open.status === 403 && reveal.status === 403, `open=${open.status}/${JSON.stringify(open.body).slice(0, 80)} reveal=${reveal.status}`);
  }
  {
    // R17
    const clear = await raw(port, 'POST', '/api/__mock__/clear', { host: HOST_REMOTE, token, body: {} });
    const calls = await raw(port, 'GET', '/api/__mock__/calls', { host: HOST_REMOTE, token });
    const lan = await raw(port, 'GET', '/api/lan', { host: HOST_REMOTE, token });
    ok('R17 远程激活时 /api/__mock__/clear、/api/__mock__/calls → 404，GET /api/lan.mockDisabled === true', clear.status === 404 && calls.status === 404 && lan.status === 200 && lan.body?.mockDisabled === true, `clear=${clear.status} calls=${calls.status} mockDisabled=${lan.body?.mockDisabled}`);
  }
  {
    // R18
    const remoteExt = await raw(port, 'GET', '/api/ext/me', { host: HOST_REMOTE, headers: { Authorization: `Bearer ${extKey}` } });
    const localExt = await raw(port, 'GET', '/api/ext/me', { host: `127.0.0.1:${port}`, headers: { Authorization: `Bearer ${extKey}` } });
    ok(
      'R18 远程激活+expose_paths：远程 Host /api/ext/me（有效 key）403 REMOTE_EXT_DISABLED；本机 Host 同 key 200 但 files.shared.root 不给',
      !!extKey && remoteExt.status === 403 && remoteExt.body?.error === 'REMOTE_EXT_DISABLED' && localExt.status === 200 && localExt.body?.files?.shared?.virtual === 'shared/' && localExt.body?.files?.shared?.root === undefined,
      `remote=${remoteExt.status}/${remoteExt.body?.error} local=${localExt.status} root=${JSON.stringify(localExt.body?.files?.shared ?? null)}`,
    );
  }
  {
    // R19
    const off = await raw(port, 'PUT', '/api/remote', { host: `127.0.0.1:${port}`, token, body: { enabled: false } });
    const remoteHost = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE });
    const local = await raw(port, 'GET', '/api/health');
    const open = await raw(port, 'POST', '/api/files/open', { body: { path: 'self/__remote_accept_missing__' } });
    const ext = await raw(port, 'GET', '/api/ext/me', { headers: { Authorization: `Bearer ${extKey}` } });
    ok(
      'R19 关闭远程：active false；远程 Host 403；回环无令牌 200 且 local true；files/open 不再因 remote 403；本机 ext 重新带 root',
      off.status === 200 && off.body?.active === false && remoteHost.status === 403 && local.status === 200 && local.body?.local === true && open.status !== 403 && ext.status === 200 && typeof ext.body?.files?.shared?.root === 'string',
      `off=${off.status}/${off.body?.active} remote=${remoteHost.status} local=${local.status}/${local.body?.local} open=${open.status} root=${typeof ext.body?.files?.shared?.root}`,
    );
  }
  {
    // R20
    const alt = 'https://alt.test';
    const enable = await raw(port, 'PUT', '/api/remote', { body: { enabled: true, origin: alt } });
    const nowAlt = await raw(port, 'GET', '/api/health', { host: 'alt.test', token });
    const oldBlocked = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token });
    const bad = await raw(port, 'PUT', '/api/remote', { host: 'alt.test', token, body: { enabled: true, origin: 'http://bad.test' } });
    const st1 = await raw(port, 'GET', '/api/remote', { host: 'alt.test', token });
    const restore = await raw(port, 'PUT', '/api/remote', { host: 'alt.test', token, body: { enabled: true, origin: ORIGIN } });
    ok(
      'R20 热生效：启用 alt.test 后下一次请求 alt Host 200、旧 Host 403；非法 PUT 400 不改状态；恢复 podchat.test 成功',
      enable.status === 200 && enable.body?.active === true && nowAlt.status === 200 && oldBlocked.status === 403 && bad.status === 400 && st1.body?.active === true && st1.body?.origin === alt && restore.status === 200 && restore.body?.origin === ORIGIN && restore.body?.active === true,
      `enable=${enable.status} alt=${nowAlt.status} old=${oldBlocked.status} bad=${bad.status} st=${JSON.stringify(st1.body)} restore=${restore.status}/${restore.body?.origin}`,
    );
  }

  // ================================================================ R21 重启持久化
  {
    await stopWait(A);
    port = await freePort(14751);
    A = await boot(dirA, port);
    const noTok = await raw(port, 'GET', '/api/health');
    const withTok = await raw(port, 'GET', '/api/health', { token });
    const state = await raw(port, 'GET', '/api/remote', { token });
    ok(
      'R21 重启持久化：同库冷启动后回环无令牌 401、带令牌 200，/api/remote active 仍 true',
      !A.failed && noTok.status === 401 && withTok.status === 200 && state.status === 200 && state.body?.active === true && state.body?.origin === ORIGIN,
      `boot=${!A.failed} noTok=${noTok.status} withTok=${withTok.status} state=${JSON.stringify(state.body)}`,
    );
    remoteCookie = await authCookie(HOST_REMOTE);
    if (!remoteCookie) remoteCookie = cookiePair((await raw(port, 'POST', '/api/lan/auth', { host: HOST_REMOTE, body: { token } })).setCookie);
  }

  // ================================================================ R22 坏存量降级
  {
    const dirB = path.join(TMP, 'bad');
    fs.mkdirSync(dirB, { recursive: true });
    let pB = await freePort(14761);
    let B = await boot(dirB, pB);
    await stopWait(B);
    setSettings(dirB, { 'remote.access': JSON.stringify({ v: 1, enabled: true, origin: 'ftp://bad' }) });
    B = await boot(dirB, pB);
    const badOriginHealth = await raw(pB, 'GET', '/api/health');
    const badOriginState = await raw(pB, 'GET', '/api/remote');
    const badOriginHost = await raw(pB, 'GET', '/api/health', { host: 'bad.test' });
    const warn1 = B.out();
    await stopWait(B);
    setSettings(dirB, { 'remote.access': '{not json' });
    pB = await freePort(14765);
    B = await boot(dirB, pB);
    const badJsonHealth = await raw(pB, 'GET', '/api/health');
    const badJsonState = await raw(pB, 'GET', '/api/remote');
    const warn2 = B.out();
    await stopWait(B);
    ok(
      'R22 坏存量降级：enabled+坏 origin → enabled true/active false/problem ORIGIN_INVALID + WARN；坏 JSON → enabled false/active false/problem CONFIG_INVALID + WARN；均不崩且回环恢复免令牌',
      badOriginHealth.status === 200 && badOriginState.body?.enabled === true && badOriginState.body?.active === false && badOriginState.body?.problem === 'REMOTE_ORIGIN_INVALID' && badOriginHost.status === 403 && /remote/i.test(warn1) && badJsonHealth.status === 200 && badJsonState.body?.enabled === false && badJsonState.body?.active === false && badJsonState.body?.problem === 'REMOTE_CONFIG_INVALID' && /remote/i.test(warn2) && /配置损坏|地址无效/.test(warn1 + warn2),
      `origin=${JSON.stringify(badOriginState.body)} host=${badOriginHost.status} json=${JSON.stringify(badJsonState.body)} warn=${/remote/i.test(warn1)}/${/remote/i.test(warn2)}`,
    );
  }

  // ================================================================ R23 LAN 并存
  {
    const dirD = path.join(TMP, 'lan');
    fs.mkdirSync(dirD, { recursive: true });
    let pD = await freePort(14771);
    let D = await boot(dirD, pD);
    const tokenD = String((await raw(pD, 'GET', '/api/lan')).body?.token ?? '');
    await stopWait(D);
    setSettings(dirD, { 'lan.enabled': '1' });
    D = await boot(dirD, pD);
    const lanInfo = await raw(pD, 'GET', '/api/lan');
    const en = await raw(pD, 'PUT', '/api/remote', { body: { enabled: true, origin: ORIGIN } });
    const localNo = await raw(pD, 'GET', '/api/health');
    const localYes = await raw(pD, 'GET', '/api/health', { token: tokenD });
    const lanInfo2 = await raw(pD, 'GET', '/api/lan', { token: tokenD });
    const privNo = await raw(pD, 'GET', '/api/health', { host: `192.168.1.10:${pD}` });
    const privYes = await raw(pD, 'GET', '/api/health', { host: `192.168.1.10:${pD}`, token: tokenD });
    const remoteYes = await raw(pD, 'GET', '/api/health', { host: HOST_REMOTE, token: tokenD });
    await stopWait(D);
    ok(
      'R23 LAN 并存：binding 仍 lan；开远程后回环/私网 Host 无令牌都 401、带令牌 200；远程 Host 带令牌 200',
      !D.failed && lanInfo.body?.binding === 'lan' && en.status === 200 && en.body?.active === true && localNo.status === 401 && localYes.status === 200 && lanInfo2.status === 200 && lanInfo2.body?.binding === 'lan' && privNo.status === 401 && privYes.status === 200 && remoteYes.status === 200,
      `info=${lanInfo.body?.binding} en=${en.status} local=${localNo.status}/${localYes.status} priv=${privNo.status}/${privYes.status} remote=${remoteYes.status}`,
    );
  }

  // ================================================================ R24 remote 桶跨 HTTP/WS/auth
  {
    await authCookie(HOST_REMOTE); // 清桶
    const httpFails = [];
    for (let i = 0; i < 4; i++) httpFails.push((await raw(port, 'GET', '/api/health', { host: HOST_REMOTE, token: `bad-http-${i}` })).status);
    const wsFails = [];
    for (let i = 0; i < 3; i++) wsFails.push(await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN, token: `bad-ws-${i}` }));
    const authFail = await raw(port, 'POST', '/api/lan/auth', { host: HOST_REMOTE, body: { token: 'bad-auth-token' } });
    const authOk = await raw(port, 'POST', '/api/lan/auth', { host: HOST_REMOTE, body: { token } });
    ok(
      'R24 共享 remote 桶：HTTP 错 4 + WS 错 3 后，/api/lan/auth 错一次即 429+Retry-After；正确 body token 仍 200',
      httpFails.every((s) => s === 401) && wsFails.every((s) => s === 401) && authFail.status === 429 && Number(authFail.retryAfter) > 0 && authOk.status === 200,
      `http=${httpFails.join(',')} ws=${wsFails.join(',')} authFail=${authFail.status}/${authFail.retryAfter} authOk=${authOk.status}`,
    );
  }

  // ================================================================ R25 旧严格回环模式回归
  {
    const dirS = path.join(TMP, 'strict');
    fs.mkdirSync(dirS, { recursive: true });
    const pS = await freePort(14781);
    const S = await boot(dirS, pS, { PODCHAT_LAN_STRICT_LOOPBACK: '1' });
    const noTok = await raw(pS, 'GET', '/api/health');
    const tokenS = readSetting(dirS, 'lan.token');
    const okTok = await raw(pS, 'GET', '/api/health', { token: tokenS });
    const probe = await raw(pS, 'GET', '/api/lan/required');
    await stopWait(S);
    ok(
      'R25 旧严格回环模式（PODCHAT_LAN_STRICT_LOOPBACK=1）不回归：回环无令牌 401、带令牌 200、required remote=false',
      !S.failed && noTok.status === 401 && okTok.status === 200 && probe.status === 200 && probe.body?.required === true && probe.body?.remote === false,
      `noTok=${noTok.status} ok=${okTok.status} probe=${JSON.stringify(probe.body)}`,
    );
  }

  // ================================================================ R26 WS 立即失效
  {
    // 场景 1：轮换令牌关闭已握手 WS
    remoteCookie = await authCookie(HOST_REMOTE) || remoteCookie;
    const hold1 = wsHold(port, { host: HOST_REMOTE, origin: ORIGIN, cookie: remoteCookie });
    const opened1 = await hold1.opened;
    const rot = await raw(port, 'PUT', '/api/lan', { host: HOST_REMOTE, token, body: { rotate: true } });
    const newToken = String(rot.body?.token ?? '');
    const closeCode1 = opened1 ? await hold1.closed : -1;
    const oldCookieTry = await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN, cookie: remoteCookie });
    token = newToken;
    remoteCookie = await authCookie(HOST_REMOTE);

    // 场景 2：本地 Host WS 已握手 → 关闭远程 → 该 WS 被关，且远程 Host 403、回环恢复免令牌
    const hold2 = wsHold(port, { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, cookie: remoteCookie });
    const opened2 = await hold2.opened;
    const off = await raw(port, 'PUT', '/api/remote', { host: `127.0.0.1:${port}`, token, body: { enabled: false } });
    const closeCode2 = opened2 ? await hold2.closed : -1;
    const remoteHostOff = await raw(port, 'GET', '/api/health', { host: HOST_REMOTE });
    const localFree = await raw(port, 'GET', '/api/health');
    // 重新开启供 R27
    const reEnable = await raw(port, 'PUT', '/api/remote', { body: { enabled: true, origin: ORIGIN } });
    remoteCookie = await authCookie(HOST_REMOTE);
    ok(
      'R26 WS 立即失效：轮换令牌 → 已握手 WS 被关（4001）、旧 cookie 握手 401；关闭远程 → 本地 WS 被关、远程 Host 403、回环无令牌恢复 200',
      opened1 && rot.status === 200 && closeCode1 === 4001 && oldCookieTry === 401 && opened2 && off.status === 200 && closeCode2 === 4001 && remoteHostOff.status === 403 && localFree.status === 200 && reEnable.status === 200 && reEnable.body?.active === true,
      `rot=${rot.status} hold1=${opened1}/${closeCode1} oldCookieTry=${oldCookieTry} off=${off.status} hold2=${opened2}/${closeCode2} remote=${remoteHostOff.status} local=${localFree.status} re=${reEnable.status}`,
    );
  }

  // ================================================================ R27 WS 失败共享桶 + 先验凭证
  {
    await authCookie(HOST_REMOTE); // 清桶
    const statuses = [];
    for (let i = 0; i < 8; i++) statuses.push(await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN, token: `bad-ws-bucket-${i}` }));
    const valid = await wsTry(port, { host: HOST_REMOTE, origin: ORIGIN, cookie: remoteCookie });
    ok(
      'R27 WS 失败计入 remote 桶：前 7 次错凭证 401、第 8 次 429；封禁期有效 cookie 的 WS 仍 101（先验凭证）',
      statuses.slice(0, 7).every((s) => s === 401) && statuses[7] === 429 && valid === 101,
      `statuses=${statuses.join(',')} valid=${valid}`,
    );
  }

  await stopWait(A);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (process.argv.includes('--keep')) console.log(`现场留在 ${TMP}`);
  else {
    try {
      if (fs.existsSync(TMP)) fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  for (const s of [...active]) await stopWait(s);
  console.log(`\n摘要：${results.filter((r) => r.pass).length}/${results.length} 通过（异常中断）`);
  process.exit(1);
});
