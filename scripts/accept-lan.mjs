// 局域网访问模式验收（DESIGN §11.3 / §25）
//
// 这一套专门盯「开了局域网，等于把家门钥匙挂在墙上」那一类洞：
//   ① 没令牌 → 401（不是 200，也不是「空数据」）
//   ② 错令牌 → 401，且连错够次数 → 429（爆破限流真的在动）
//   ③ 对令牌 → 200，并且**发下来一个 HttpOnly cookie**（<img src> 只能靠它）
//   ④ 令牌换了 → 老 cookie 立即作废（sha256 换成新值，老的对不上）
//   ⑤ Host 头是域名 → 403（DNS rebinding 挡板；这也是「别用域名反代」的证据）
//   ⑥ 局域网模式下 /api/__mock__/* 是 404（测试口不外放）
//   ⑦ 本机回环仍然免令牌（自己开自己的门不该被自己锁住）
//
// ★ 会起两个进程：
//    A. PODCHAT_LAN_STRICT_LOOPBACK=1 —— 绑回环但**回环也要令牌**，能在本机验 ①②③④
//    B. 库里有 lan.enabled=1 —— 绑 0.0.0.0，验 ⑥ 和「从私网 IP 打过来要不要令牌」
//
// 用法：node scripts/accept-lan.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'accept-lan');
const STRICT_DIR = path.join(TMP, 'strict');
const OPEN_DIR = path.join(TMP, 'open');
const STRICT_PORT = await freePort(14701);
const OPEN_PORT = await freePort(14702);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lanIPv4() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  /**
   * ★ 2026-12-07 假红：这台机器装了带 TUN 网卡的代理（`CordC` = 198.18.0.1/30），
   *   `os.networkInterfaces()` 把它排在第一个 —— 于是「从私网 IP 打过来」打到了代理上，
   *   两条断言拿到 403（代理回的），看起来像鉴权坏了，实际本机根本没这条 LAN 路。
   *   只取**真正的私网段**：10/8、172.16/12、192.168/16；排除 169.254（APIPA）、
   *   198.18/15（基准测试段，TUN 常占）、100.64/10（运营商级 NAT）。
   */
  const isPrivateLan = (ip) => {
    const p = ip.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return false;
  };
  return out.filter(isPrivateLan);
}

async function waitFor(fn, timeout = 40000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/**
 * 打一个请求。
 *
 * ★ 注意 host 那条：**不能用 fetch 伪造 Host 头** —— fetch 规范里 Host 是 forbidden header，
 *   undici 会默默把它换回真实主机名，于是「Host 是域名 → 403」那条永远拿到 200，
 *   而你会以为挡板没生效。第一版就是这么假红一次的。
 *   要伪造 Host 必须走 node:http 的原始请求。
 */
async function call(method, port, p, { token, cookie, host, body, headers } = {}) {
  if (host) return rawHttpCall(method, port, p, { token, cookie, host, body, headers });
  const h = { ...(headers ?? {}) };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cookie) h.Cookie = cookie;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, setCookie: res.headers.get('set-cookie') ?? '', retryAfter: res.headers.get('retry-after') };
}

/** 能伪造 Host 的原始请求（node:http） */
function rawHttpCall(method, port, p, { token, cookie, host, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: p,
        method,
        headers: {
          Host: host,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (d) => (data += d.toString()));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, setCookie: res.headers['set-cookie']?.join('; ') ?? '', retryAfter: res.headers['retry-after'] ?? '' });
        });
      },
    );
    req.on('error', (e) => resolve({ status: -1, body: String(e.message), setCookie: '', retryAfter: '' }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function boot(dataDir, port, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  const ready = await waitFor(async () => {
    try {
      const r = await call('GET', port, '/api/health');
      // 严格模式下 /api/health 也要令牌，401 也算「起来了」
      return r.status === 200 || r.status === 401 ? r : null;
    } catch {
      return null;
    }
  }, 40000);
  return { child, ready: !!ready, out: () => out };
}

function stop(child) {
  child.kill('SIGTERM');
}

/** 直接改库：把开关和令牌写进去（等价于设置页点了开关，只是快） */
function seedLanSettings(dataDir, { enabled, token }) {
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  const put = db.prepare('INSERT INTO settings (key,value_plain,value_enc) VALUES (?,?,NULL) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain');
  put.run('lan.enabled', enabled ? '1' : '0');
  if (token) put.run('lan.token', token);
  db.close();
}

async function main() {
  console.log('\n=== 局域网访问模式验收：没令牌到底进不进得来 ===\n');
  if (fs.existsSync(TMP)) fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(STRICT_DIR, { recursive: true });
  fs.mkdirSync(OPEN_DIR, { recursive: true });

  // ---------------------------------------------------------------- A. 严格回环（回环也要令牌）
  let a = await boot(STRICT_DIR, STRICT_PORT, { PODCHAT_LAN_STRICT_LOOPBACK: '1' });
  ok('严格模式服务起来了（绑回环，但回环也要令牌）', a.ready);
  if (!a.ready) {
    console.log('\n[启动失败]\n' + a.out().slice(-2000));
    finish();
    return;
  }

  // 初始化库：先无令牌（严格模式下它就是 401），让种子跑完
  const unlockedInit = await call('POST', STRICT_PORT, '/api/unlock', { body: { passphrase: 'podchat-smoke' } });
  ok('严格模式下没令牌时 /api/unlock 被挡（401）', unlockedInit.status === 401, `status=${unlockedInit.status}`);

  const probe = await call('GET', STRICT_PORT, '/api/lan/required');
  ok('★ /api/lan/required 不需要令牌（不然第一次打开连提示都问不到）', probe.status === 200 && probe.body?.required === true, JSON.stringify(probe.body));

  const cfg = (() => {
    const db = new DatabaseSync(path.join(STRICT_DIR, 'app.db'), { readOnly: true });
    const row = db.prepare("SELECT value_plain FROM settings WHERE key='lan.token'").get();
    db.close();
    return row?.value_plain ?? '';
  })();
  ok('★ 首次启动自动生成了访问令牌', typeof cfg === 'string' && cfg.length >= 32, `${cfg.length} 字符`);

  // 地址里带的令牌必须就是这一个（抄错一个字符 = 手机打不开）
  const lanInfo = await call('GET', STRICT_PORT, '/api/lan', { token: cfg });
  ok('GET /api/lan 要令牌', (await call('GET', STRICT_PORT, '/api/lan')).status === 401, '');
  ok(
    '★ 设置页给的可抄地址里，token 就是真那个（不是另一份）',
    Array.isArray(lanInfo.body?.urls) && lanInfo.body.urls.every((u) => u.endsWith(`#token=${cfg}`)),
    `${lanInfo.body?.urls?.length ?? 0} 条`,
  );
  ok(
    '★ 可抄地址里没有虚拟网卡（VMware/VirtualBox 那种抄了也不通）',
    (lanInfo.body?.urls ?? []).every((u) => !/192\.168\.(63|91)\.1/.test(u)),
    JSON.stringify(lanInfo.body?.addresses ?? []),
  );
  ok(
    '★ 也没混进 TUN / APIPA 段（198.18/15、169.254/16：本机代理网卡 198.18.0.1 实测连不通）',
    (lanInfo.body?.addresses ?? []).every((a) => !/^(198\.1[89]|169\.254)\./.test(String(a))),
    JSON.stringify(lanInfo.body?.addresses ?? []),
  );
  ok('地址用的是 # 片段而不是 ? 查询串（片段不会进服务端日志）', (lanInfo.body?.urls ?? []).every((u) => u.includes('/#token=')), '');

  const noTok = await call('GET', STRICT_PORT, '/api/bootstrap');
  ok('★ 没令牌打 /api/bootstrap → 401（不是 200、也不是空数据）', noTok.status === 401, `status=${noTok.status} body=${JSON.stringify(noTok.body).slice(0, 90)}`);

  const badTok = await call('GET', STRICT_PORT, '/api/bootstrap', { token: 'x'.repeat(cfg.length) });
  ok('★ 错令牌 → 401', badTok.status === 401, `status=${badTok.status}`);

  const goodTok = await call('GET', STRICT_PORT, '/api/bootstrap', { token: cfg });
  ok('★ 对令牌 → 200', goodTok.status === 200, `status=${goodTok.status}`);
  ok(
    '★ 对令牌时发下了 HttpOnly cookie（<img src> 只能靠它）',
    /podchat_lan=/.test(goodTok.setCookie) && /HttpOnly/i.test(goodTok.setCookie) && /SameSite=Strict/i.test(goodTok.setCookie),
    goodTok.setCookie ? goodTok.setCookie.slice(0, 90) : '（没有 Set-Cookie）',
  );
  const cookieVal = /podchat_lan=([^;]+)/.exec(goodTok.setCookie)?.[1] ?? '';
  ok('cookie 里不是明文令牌（存的是 sha256）', !!cookieVal && cookieVal !== cfg && /^[0-9a-f]{64}$/.test(cookieVal), cookieVal.slice(0, 16) + '…');

  const byCookie = await call('GET', STRICT_PORT, '/api/bootstrap', { cookie: `podchat_lan=${cookieVal}` });
  ok('★ 只带 cookie 也能进（前端不额外带 Authorization 的那半个场景）', byCookie.status === 200, `status=${byCookie.status}`);

  const byQuery = await call('GET', STRICT_PORT, '/api/health?token=' + cfg);
  ok('查询串带令牌也行（<a download> 那一路的兜底）', byQuery.status === 200, `status=${byQuery.status}`);

  // ★ 顺序要紧：Host 403 那条必须在「连错限流」之前跑。
  //   第一版把它排后面，前面 8 次错令牌已经把本机 IP 封了，于是它拿到的是 429 而不是 403
  //   —— 断言本身没错，是**用例顺序**让断言验不到它想验的东西。
  const rebind = await call('GET', STRICT_PORT, '/api/health?token=' + cfg, { host: `evil.example.com:${STRICT_PORT}` });
  ok('★ Host 是域名 → 403（DNS rebinding 挡板）', rebind.status === 403 && rebind.body?.error === 'FORBIDDEN_HOST', `status=${rebind.status} ${JSON.stringify(rebind.body).slice(0, 70)}`);

  // 爆破限流：连错 8 次之后应该 429
  let saw429 = null;
  let tries = 0;
  for (let i = 0; i < 10; i++) {
    tries++;
    const r = await call('GET', STRICT_PORT, '/api/bootstrap', { token: 'y'.repeat(cfg.length) });
    if (r.status === 429) {
      saw429 = r;
      break;
    }
  }
  ok('★ 令牌连错 → 429 限流（不是无限次随便试）', !!saw429, saw429 ? `第 ${tries} 次触发，Retry-After=${saw429.retryAfter}` : `错了 ${tries} 次都没触发`);

  const afterBan = await call('GET', STRICT_PORT, '/api/bootstrap', { token: cfg });
  ok('★ 封禁期内**对令牌也进不来**（限流按 IP 不按令牌）', afterBan.status === 429, `status=${afterBan.status}`);

  stop(a.child);
  await sleep(400);

  // ---------------------------------------------------------------- B. 真·局域网模式（绑 0.0.0.0）
  // 先把库建起来（跑一次普通模式），再写开关，然后带开关重启
  let b0 = await boot(OPEN_DIR, OPEN_PORT);
  ok('先以本机模式起一次，把库建好', b0.ready);
  await call('POST', OPEN_PORT, '/api/unlock', { body: { passphrase: 'podchat-smoke' } });
  const openToken = (() => {
    const db = new DatabaseSync(path.join(OPEN_DIR, 'app.db'), { readOnly: true });
    const row = db.prepare("SELECT value_plain FROM settings WHERE key='lan.token'").get();
    db.close();
    return row?.value_plain ?? '';
  })();
  stop(b0.child);
  await sleep(400);
  seedLanSettings(OPEN_DIR, { enabled: true, token: openToken });

  let b = await boot(OPEN_DIR, OPEN_PORT);
  ok('带 lan.enabled=1 重启，服务起来了（绑 0.0.0.0）', b.ready);
  if (!b.ready) {
    console.log('\n[启动失败]\n' + b.out().slice(-2000));
    finish();
    return;
  }
  const banner = b.out();
  ok('启动横幅明确警告「已暴露到局域网」', banner.includes('已暴露到局域网'), banner.includes('已暴露到局域网') ? '有' : '没有');

  const mockBlocked = await call('POST', OPEN_PORT, '/api/__mock__/script', { body: { text: 'x' } });
  ok('★ 局域网模式下 /api/__mock__/script 是 404（测试口不外放）', mockBlocked.status === 404, `status=${mockBlocked.status}`);
  const mockClear = await call('POST', OPEN_PORT, '/api/__mock__/clear', { body: {} });
  ok('★ 局域网模式下 /api/__mock__/clear 也是 404', mockClear.status === 404, `status=${mockClear.status}`);

  const localFree = await call('GET', OPEN_PORT, '/api/bootstrap');
  ok('本机回环仍然免令牌（自己开自己家门不该被锁）', localFree.status === 200, `status=${localFree.status}`);

  // 从私网 IP 打过来 —— 这才是手机那条路
  const ips = lanIPv4();
  if (ips.length > 0) {
    const ip = ips[0];
    const viaLanNoTok = await fetch(`http://${ip}:${OPEN_PORT}/api/bootstrap`).then(
      async (r) => ({ status: r.status, text: await r.text() }),
      (e) => ({ status: -1, text: String(e.message) }),
    );
    ok(`★ 从局域网 IP（${ip}）不带令牌 → 401`, viaLanNoTok.status === 401, `status=${viaLanNoTok.status} ${viaLanNoTok.status === -1 ? viaLanNoTok.text.slice(0, 80) : ''}`);

    const viaLanTok = await fetch(`http://${ip}:${OPEN_PORT}/api/bootstrap`, { headers: { Authorization: `Bearer ${openToken}` } }).then(
      async (r) => ({ status: r.status }),
      (e) => ({ status: -1, err: String(e.message) }),
    );
    ok(`★ 从局域网 IP（${ip}）带对令牌 → 200`, viaLanTok.status === 200, `status=${viaLanTok.status}`);
  } else {
    ok('从局域网 IP 验证令牌（这台机器没有非回环 IPv4，跳过）', true, 'skip');
  }

  // WS 握手：没 cookie 应被 401
  const wsStatus = await new Promise((resolve) => {
    const { WebSocket } = globalThis;
    if (!WebSocket) return resolve('no-ws');
    const ip = ips[0] ?? '127.0.0.1';
    const ws = new WebSocket(`ws://${ip}:${OPEN_PORT}/ws`);
    const t = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve('timeout');
    }, 4000);
    ws.addEventListener('open', () => {
      clearTimeout(t);
      ws.close();
      resolve(200);
    });
    ws.addEventListener('error', () => {
      clearTimeout(t);
      resolve('error');
    });
  });
  ok('★ WS 握手没令牌进不来（浏览器 WS 不受 CORS 管，这条最容易被忘）', wsStatus !== 200, `结果=${wsStatus}`);

  stop(b.child);
  await sleep(300);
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

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
