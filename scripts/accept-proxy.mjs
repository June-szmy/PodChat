// R3b 代理配置验收（30 项：路由矩阵 / API 校验与锁态 / 信封生命周期 / 热生效与连接池 / 守卫）
//
// 依据：docs/design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md §5（v2.1 定稿）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-proxy.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `proxy-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb, SCHEMA_VERSION } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { APP_VERSION } = await import('../apps/server/src/version.ts');
const { keyring, decryptSecret } = await import('../apps/server/src/crypto/envelope.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { getSetting } = await import('../apps/server/src/core/repo.ts');
const { backupDb } = await import('../apps/server/src/core/backup.ts');
const {
  OutboundError,
  resolveProxyRoute,
  setOutboundProxyResolver,
  setOutboundTestHooks,
  resetOutboundAgents,
  resetOutboundProxyAgents,
  getOutboundProxyAgentStats,
  outboundText,
} = await import('../apps/server/src/core/outbound.ts');
const {
  buildProxyResolver,
  readProxyConfigSnapshot,
  installProxyResolver,
  readProxyAuthRecord,
  listProxyAuthScopes,
  getProxyPublicView,
  hasProxyAuth,
  proxyAuthAad,
  proxyAuthKeys,
} = await import('../apps/server/src/core/proxy-config.ts');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/** 本地 mock 代理：HTTP absolute-form，转发到 127.0.0.1:targetPort；记录 host+path+Proxy-Authorization。 */
function createMockProxy(tag, targetPort) {
  const stats = { hits: 0, requests: [], lastProxyAuth: null };
  const server = http.createServer((req, res) => {
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('bad proxy url');
      return;
    }
    stats.hits++;
    stats.lastProxyAuth = req.headers['proxy-authorization'] ?? null;
    stats.requests.push({
      at: Date.now(),
      method: req.method,
      host: u.hostname,
      port: u.port || '80',
      path: `${u.pathname}${u.search}`,
      proxyAuth: stats.lastProxyAuth,
    });

    if (u.pathname === '/slow-redirect') {
      const t = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(302, { Location: 'http://api.mock.invalid/after-redirect' });
          res.end();
        }
      }, 320);
      res.on('close', () => clearTimeout(t));
      return;
    }

    const fwd = { ...req.headers };
    delete fwd['proxy-authorization'];
    delete fwd['proxy-connection'];
    fwd['x-mock-proxy'] = tag;
    const upReq = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: `${u.pathname}${u.search}`,
        headers: fwd,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, upRes.headers);
        upRes.pipe(res);
      },
    );
    upReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      if (!res.destroyed) res.end('proxy upstream error');
    });
    res.on('close', () => {
      if (!res.writableFinished) upReq.destroy();
    });
    req.pipe(upReq);
  });
  return { tag, server, stats };
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function waitFor(fn, timeoutMs = 2500, everyMs = 15) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(everyMs);
  }
  return !!fn();
}

function runGuard(label, args, env) {
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  const tail = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim().split(/\r?\n/).slice(-5).join(' | ');
  return { label, ok: r.status === 0, detail: r.status === 0 ? '' : `${label}: exit=${r.status} ${tail}` };
}

async function main() {
  console.log('\n=== R3b 代理配置验收（30 项）===\n');
  ensureDirs();
  migrate();
  let currentPass = `r3b-old-${Date.now() % 1000000}`;
  await setPassphrase(currentPass);
  installProxyResolver();

  const savedEnv = {
    PODCHAT_PROXY: process.env.PODCHAT_PROXY,
    PODCHAT_NO_PROXY: process.env.PODCHAT_NO_PROXY,
    PODCHAT_PROXY_DISABLE: process.env.PODCHAT_PROXY_DISABLE,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  delete process.env.PODCHAT_PROXY;
  delete process.env.PODCHAT_NO_PROXY;
  delete process.env.PODCHAT_PROXY_DISABLE;

  const targetPort = await freePort(15600);
  const targetSrv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://local.invalid');
    if (u.pathname === '/slow-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('part1:');
      setTimeout(() => {
        if (!res.destroyed) {
          res.write('part2');
          res.end();
        }
      }, 700);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        tag: req.headers['x-mock-proxy'] ?? null,
        path: u.pathname,
        method: req.method,
        host: req.headers.host ?? null,
        proxyAuth: req.headers['proxy-authorization'] ?? null,
      }),
    );
  });
  await new Promise((resolve) => targetSrv.listen(targetPort, '127.0.0.1', resolve));

  const proxyDefs = [];
  for (const tag of ['p1', 'p2', 'env', 'p3', 'p4']) {
    const port = await freePort(15610);
    const proxy = createMockProxy(tag, targetPort);
    await new Promise((resolve) => proxy.server.listen(port, '127.0.0.1', resolve));
    proxyDefs.push({ ...proxy, port, url: `http://127.0.0.1:${port}/` });
  }
  const [p1, p2, pEnv, p3, p4] = proxyDefs;
  const proxy1Url = p1.url;
  const proxy2Url = p2.url;
  const proxyEnvUrl = pEnv.url;

  const appPort = await freePort(15620);
  const app = buildFastify(appPort);
  registerRoutes(app, { version: APP_VERSION, startedAt: Date.now(), port: appPort, instanceId: 'proxy-test' });
  await app.listen({ host: '127.0.0.1', port: appPort });
  const BASE = `http://127.0.0.1:${appPort}`;

  async function api(pathname, init = {}) {
    const hasBody = init.body !== undefined && init.body !== null;
    const res = await fetch(BASE + pathname, {
      ...init,
      headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body, text };
  }
  const putGlobal = (input) => api('/api/proxy-config', { method: 'PUT', body: JSON.stringify(input) });
  const putProv = (id, input) => api(`/api/providers/${id}/proxy`, { method: 'PUT', body: JSON.stringify(input) });
  async function makeProvider(label, kind = 'openai-compat', apiKey) {
    const r = await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({
        label,
        kind,
        base_url: 'https://example.invalid/v1',
        ...(apiKey ? { api_key: apiKey } : {}),
      }),
    });
    if (r.status !== 200) throw new Error(`createProvider ${label}: ${r.status} ${r.text}`);
    return r.body.id;
  }
  async function callOut(url, providerId, kind) {
    const ctx = { purpose: 'web_fetch', timeoutMs: 8000, ...(providerId ? { providerId } : {}), ...(kind ? { providerKind: kind } : {}) };
    return outboundText(url, { method: 'GET' }, ctx);
  }
  const bodyTag = (text) => {
    try {
      return JSON.parse(text).tag;
    } catch {
      return null;
    }
  };
  const resetEnv = () => {
    delete process.env.PODCHAT_PROXY;
    delete process.env.PODCHAT_NO_PROXY;
    delete process.env.PODCHAT_PROXY_DISABLE;
  };

  let pMain;
  let pOll;
  let pNoAuth;
  let pKey;
  let pDel;
  let pKeep;
  let pC1;
  let pC2;
  let pA;
  let pB;
  let pC;
  let pD;
  let pConcurrency;
  let closeSpyInstalled = false;
  let undiciMod;
  let originalProxyClose;

  try {
    // #1 零配置：空 snapshot 时 Env 仍按 Layer 5 生效
    {
      resetEnv();
      const noEnv = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, {});
      const envR = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, { PODCHAT_PROXY: proxyEnvUrl });
      const snap = readProxyConfigSnapshot();
      ok(
        '#1 零配置回 Env/none（无 DB 策略）',
        noEnv.mode === 'direct' && noEnv.reason === 'none' && envR.mode === 'proxy' && envR.reason === 'env_proxy' && snap.global.mode === 'inherit',
        JSON.stringify({ noEnv, envR }),
      );
    }

    // #2 global proxy
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const r = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, {});
      ok('#2 global proxy → custom_proxy', r.mode === 'proxy' && r.reason === 'custom_proxy' && r.proxyUrl === proxy1Url, JSON.stringify(r));
    }

    // #3 global direct 压过 Env
    {
      await putGlobal({ mode: 'direct' });
      const r = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, { PODCHAT_PROXY: proxy2Url });
      ok('#3 global direct 压过 PODCHAT_PROXY', r.mode === 'direct' && r.reason === 'custom_direct', JSON.stringify(r));
    }

    // #4 provider direct + global proxy
    {
      pMain = await makeProvider('R3b main');
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      await putProv(pMain, { mode: 'direct' });
      const r = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', providerId: pMain, providerKind: 'openai-compat' }, {});
      ok('#4 provider direct 优先于 global proxy', r.mode === 'direct' && r.reason === 'custom_direct', JSON.stringify(r));
    }

    // #5 provider proxy + global direct
    {
      await putGlobal({ mode: 'direct' });
      await putProv(pMain, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      const r = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', providerId: pMain, providerKind: 'openai-compat' }, {});
      ok('#5 provider proxy 优先于 global direct', r.mode === 'proxy' && r.reason === 'custom_proxy' && r.proxyUrl === proxy2Url, JSON.stringify(r));
    }

    // #6 provider inherit → global；global inherit → Env
    {
      await putProv(pMain, { mode: 'inherit' });
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const r1 = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', providerId: pMain, providerKind: 'openai-compat' }, {});
      await putGlobal({ mode: 'inherit' });
      const r2 = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', providerId: pMain, providerKind: 'openai-compat' }, { PODCHAT_PROXY: proxy2Url });
      ok(
        '#6 provider inherit → global，global inherit → Env',
        r1.mode === 'proxy' && r1.proxyUrl === proxy1Url && r2.mode === 'proxy' && r2.reason === 'env_proxy' && r2.proxyUrl === proxy2Url,
        JSON.stringify([r1, r2]),
      );
    }

    // #7 Ollama 无覆盖不被 global proxy 劫持
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const before = p1.stats.hits;
      const r = resolveProxyRoute('http://ollama.mock.invalid:11434/api/chat', { purpose: 'llm_stream', providerKind: 'ollama' }, {});
      ok(
        '#7 Ollama 无覆盖 → ollama_default，mock proxy 0 连接',
        r.mode === 'direct' && r.reason === 'ollama_default' && p1.stats.hits === before,
        JSON.stringify({ r, hits: p1.stats.hits - before }),
      );
    }

    // #8 Ollama 显式 provider proxy
    {
      pOll = await makeProvider('R3b ollama', 'ollama');
      await putProv(pOll, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      const r = resolveProxyRoute('http://ollama.mock.invalid:11434/api/chat', { purpose: 'llm_stream', providerId: pOll, providerKind: 'ollama' }, {});
      ok('#8 Ollama 显式 provider proxy → custom_proxy', r.mode === 'proxy' && r.reason === 'custom_proxy' && r.proxyUrl === proxy2Url, JSON.stringify(r));
    }

    // #9 PODCHAT_PROXY_DISABLE 最高
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const before = p1.stats.hits;
      const r = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, { PODCHAT_PROXY_DISABLE: '1' });
      ok(
        '#9 PODCHAT_PROXY_DISABLE=1 → proxy_disabled（0 连接）',
        r.mode === 'direct' && r.reason === 'proxy_disabled' && p1.stats.hits === before,
        JSON.stringify(r),
      );
    }

    // #10 loopback / forceDirect 硬豁免
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const rLb = resolveProxyRoute('http://127.0.0.1:8080/v1', { purpose: 'web_fetch' }, {});
      const rFd = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', forceDirect: true }, {});
      ok(
        '#10 回环 / forceDirect 在 global proxy 下仍直连',
        rLb.mode === 'direct' && rLb.reason === 'loopback' && rFd.mode === 'direct' && rFd.reason === 'force_direct',
        JSON.stringify([rLb, rFd]),
      );
    }

    // #11 NO_PROXY 三态
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'inherit' });
      const inh = resolveProxyRoute('http://skip.example.com/', { purpose: 'web_fetch' }, { PODCHAT_NO_PROXY: 'skip.example.com' });
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const clr = resolveProxyRoute('http://skip.example.com/', { purpose: 'web_fetch' }, { PODCHAT_NO_PROXY: 'skip.example.com' });
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'replace', noProxy: 'only.example.com' });
      const repHit = resolveProxyRoute('http://only.example.com/', { purpose: 'web_fetch' }, { PODCHAT_NO_PROXY: 'other.example.com' });
      const repMiss = resolveProxyRoute('http://other.example.com/', { purpose: 'web_fetch' }, { PODCHAT_NO_PROXY: 'other.example.com' });
      ok(
        '#11 NO_PROXY inherit / clear / replace 三态',
        inh.mode === 'direct' && inh.reason === 'no_proxy' && clr.mode === 'proxy' && repHit.mode === 'direct' && repHit.reason === 'no_proxy' && repMiss.mode === 'proxy',
        JSON.stringify({ inh, clr, repHit, repMiss }),
      );
    }

    // #12 socks / 畸形 URL 400，且 settings 不变
    {
      const before = getSetting('outbound.proxy')?.plain ?? null;
      const bad1 = await putGlobal({ mode: 'proxy', url: 'socks5://127.0.0.1:1080', noProxyMode: 'clear' });
      const bad2 = await putGlobal({ mode: 'proxy', url: 'http://[bad', noProxyMode: 'clear' });
      const after = getSetting('outbound.proxy')?.plain ?? null;
      ok(
        '#12 socks5 / 畸形 URL → 400 且 settings 不变',
        bad1.status === 400 && bad2.status === 400 && before === after,
        JSON.stringify({ s1: bad1.status, s2: bad2.status, same: before === after }),
      );
    }

    // #13 userinfo URL 400
    {
      const before = getSetting('outbound.proxy')?.plain ?? null;
      const r = await putGlobal({ mode: 'proxy', url: 'http://u:p@127.0.0.1:7890/', noProxyMode: 'clear' });
      const after = getSetting('outbound.proxy')?.plain ?? null;
      ok('#13 代理 URL 带 userinfo → 400，不落库', r.status === 400 && before === after, JSON.stringify({ status: r.status, same: before === after }));
    }

    // #14 枚举 / 缺 url / 单边凭据
    {
      const a = await putGlobal({ mode: 'bogus' });
      const b = await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'merge' });
      const c = await putGlobal({ mode: 'proxy' });
      const d = await putGlobal({ mode: 'proxy', url: proxy1Url, username: 'only-user' });
      ok(
        '#14 非法 mode/noProxyMode、proxy 缺 url、单边凭据 → 400',
        [a, b, c, d].every((r) => r.status === 400),
        JSON.stringify([a.status, b.status, c.status, d.status]),
      );
    }

    // #15 不存在 provider 404
    {
      const r = await putProv('p_missing_r3b', { mode: 'direct' });
      ok('#15 PUT /api/providers/p_missing_r3b/proxy → 404', r.status === 404, `status=${r.status}`);
    }

    // #16 public 形状 / 不回传敏感值
    {
      const saved = await putGlobal({
        mode: 'proxy',
        url: proxy1Url,
        noProxyMode: 'clear',
        username: 'pubuser',
        password: 'pubpass',
      });
      const g = await api('/api/proxy-config');
      const keys = Object.keys(g.body?.global ?? {}).sort().join(',');
      const want = ['hasAuth', 'mode', 'noProxy', 'noProxyMode', 'url'].join(',');
      const badWords = ['password', 'username', 'value_enc', '****', 'pubuser', 'pubpass'];
      ok(
        '#16 GET /api/proxy-config 只给 5 个公开字段，无用户名/密码/密文/掩码',
        saved.status === 200 && g.status === 200 && keys === want && g.body.global.hasAuth === true && badWords.every((w) => !g.text.includes(w)),
        `keys=${keys}`,
      );
    }

    // #17 vault 锁态：写凭据 423；只改非敏 200
    {
      await api('/api/lock', { method: 'POST', body: '{}' });
      const withCred = await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: 'lockeduser', password: 'lockedpass' });
      const modeOnly = await putGlobal({ mode: 'direct' });
      await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: currentPass }) });
      ok(
        '#17 vault 锁着：带凭据 PUT 423；只改 mode 200',
        withCred.status === 423 && modeOnly.status === 200 && keyring.locked === false,
        JSON.stringify({ withCred: withCred.status, modeOnly: modeOnly.status }),
      );
    }

    // #18 clearAuth
    {
      const saved = await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: 'clearuser', password: 'clearpass' });
      const has1 = getProxyPublicView().global.hasAuth;
      const cleared = await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', clearAuth: true });
      const keys = proxyAuthKeys('global');
      const rowsGone = !getSetting(keys.cipher)?.enc && !getSetting(keys.dek)?.enc;
      p1.stats.lastProxyAuth = 'sentinel-not-cleared';
      const txt = await callOut('http://api.mock.invalid/auth-cleared');
      const noAuth = p1.stats.lastProxyAuth === null;
      const both = await putGlobal({ mode: 'proxy', url: proxy1Url, clearAuth: true, username: 'x', password: 'y' });
      ok(
        '#18 clearAuth 清两行、下一请求无 Proxy-Authorization；clearAuth+凭据 400',
        saved.status === 200 && has1 === true && cleared.status === 200 && cleared.body?.global?.hasAuth === false && rowsGone && noAuth && both.status === 400 && txt.status === 200,
        JSON.stringify({ has1, hasAuth: cleared.body?.global?.hasAuth, rowsGone, noAuth, both: both.status }),
      );
    }

    // #19 锁态运行时：带凭据 PROXY_AUTH_LOCKED 不降级；无凭据代理照用
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: 'lockuser', password: 'lockpass' });
      pNoAuth = await makeProvider('R3b noauth');
      await putProv(pNoAuth, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      process.env.PODCHAT_PROXY = proxyEnvUrl;
      const h1 = p1.stats.hits;
      const he = pEnv.stats.hits;
      const h2 = p2.stats.hits;
      await api('/api/lock', { method: 'POST', body: '{}' });
      let errCode = '';
      let errRetry = null;
      let errMsg = '';
      try {
        await callOut('http://api.mock.invalid/locked');
      } catch (e) {
        errCode = e instanceof OutboundError ? e.code : e?.code ?? '';
        errRetry = e?.retryable ?? null;
        errMsg = e instanceof Error ? e.message : String(e);
      }
      const noAuthText = await callOut('http://api.mock.invalid/locked-noauth', pNoAuth);
      const p1Delta = p1.stats.hits - h1;
      const envDelta = pEnv.stats.hits - he;
      const p2Delta = p2.stats.hits - h2;
      await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: currentPass }) });
      resetEnv();
      ok(
        '#19 锁态带凭据 → PROXY_AUTH_LOCKED/retryable:false，无直连/Env 回退；无凭据代理照用',
        errCode === 'PROXY_AUTH_LOCKED' && errRetry === false && errMsg.includes('解锁后重试') && p1Delta === 0 && envDelta === 0 && p2Delta > 0 && noAuthText.status === 200,
        JSON.stringify({ errCode, errRetry, p1Delta, envDelta, p2Delta, msg: errMsg }),
      );
    }

    // #20 canary 不落盘 / 不进日志 / 不进 API
    {
      const canary = `R3B-PROXY-CANARY-${crypto.randomUUID()}`;
      const logs = [];
      const origLog = console.log;
      const origWarn = console.warn;
      const origError = console.error;
      console.log = (...a) => logs.push(a.map(String).join(' '));
      console.warn = (...a) => logs.push(a.map(String).join(' '));
      console.error = (...a) => logs.push(a.map(String).join(' '));
      let saved;
      let get;
      try {
        saved = await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: canary, password: canary });
        get = await api('/api/proxy-config');
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origError;
      }
      const files = fs.readdirSync(DATA).filter((n) => n === 'app.db' || n.startsWith('app.db-'));
      const bytes = Buffer.concat(files.map((n) => fs.readFileSync(path.join(DATA, n))));
      const inDb = bytes.includes(Buffer.from(canary, 'utf8'));
      const inLogs = logs.join('\n').includes(canary);
      const inApi = get.text.includes(canary);
      ok(
        '#20 canary 在 DB 原始字节 / 日志 / API 响应 0 命中，GET 仅 hasAuth',
        saved.status === 200 && get.body?.global?.hasAuth === true && !inDb && !inLogs && !inApi,
        JSON.stringify({ saved: saved.status, hasAuth: get.body?.global?.hasAuth, inDb, inLogs, inApi }),
      );
    }

    // #21 正确 AAD 可解；错 AAD / 篡改 cipher / 篡改 dek 必失败
    {
      const keys = proxyAuthKeys('global');
      const cipher = getSetting(keys.cipher)?.enc;
      const dek = getSetting(keys.dek)?.enc;
      let correct = '';
      try {
        correct = decryptSecret(keyring.peek(), cipher, dek, proxyAuthAad('global'));
      } catch {
        correct = '';
      }
      let wrongAad = false;
      try {
        decryptSecret(keyring.peek(), cipher, dek, proxyAuthAad('provider:x'));
      } catch {
        wrongAad = true;
      }
      let tamperCipher = false;
      try {
        const c = Buffer.from(cipher);
        c[c.length - 1] ^= 1;
        decryptSecret(keyring.peek(), c, dek, proxyAuthAad('global'));
      } catch {
        tamperCipher = true;
      }
      let tamperDek = false;
      try {
        const d = Buffer.from(dek);
        d[d.length - 1] ^= 1;
        decryptSecret(keyring.peek(), cipher, d, proxyAuthAad('global'));
      } catch {
        tamperDek = true;
      }
      ok(
        '#21 正确 scope 才解出 {username,password}；错 AAD/篡改 cipher/篡改 dek 必失败',
        !!correct && JSON.parse(correct).username.startsWith('R3B-PROXY-CANARY-') && wrongAad && tamperCipher && tamperDek,
        JSON.stringify({ ok: !!correct, wrongAad, tamperCipher, tamperDek }),
      );
    }

    // #22 改口令：重包 provider + proxy；旧口令失败；回滚；并发保存
    {
      pKey = await makeProvider('R3b key', 'openai-compat', `sk-r3b-key-${Date.now()}`);
      const kp = await putProv(pKey, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear', username: 'kpuser', password: 'kppass' });
      const db = getDb();
      const providerCount = Number(
        (db.prepare('SELECT COUNT(*) AS n FROM providers WHERE api_key_enc IS NOT NULL AND key_dek_enc IS NOT NULL').get() ?? {}).n ?? 0,
      );
      const authCount = listProxyAuthScopes().length;
      const expected = providerCount + authCount;
      const newPass = `${currentPass}-new1`;
      const ch = await api('/api/passphrase', {
        method: 'POST',
        body: JSON.stringify({ oldPassphrase: currentPass, newPassphrase: newPass }),
      });
      const providerList = await api('/api/providers');
      const mine = (providerList.body ?? []).find((p) => p.id === pKey);
      const rr = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, {});
      let credsAfter = false;
      if (rr.mode === 'proxy') {
        try {
          const u = new URL(rr.proxyUrl);
          credsAfter = decodeURIComponent(u.username).startsWith('R3B-PROXY-CANARY-');
        } catch {
          credsAfter = false;
        }
      }
      await api('/api/lock', { method: 'POST', body: '{}' });
      const oldTry = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: currentPass }) });
      const newTry = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: newPass }) });
      currentPass = newPass;
      // 回滚：篡改一个代理 .dek，改口令必须整体失败，provider DEK 与哨兵保持原样
      const providerDekBefore = Buffer.from(db.prepare('SELECT key_dek_enc FROM providers WHERE id=?').get(pKey).key_dek_enc);
      const sentinelBefore = Buffer.from(getSetting('crypto.sentinel.dek')?.enc);
      const rec = readProxyAuthRecord('global');
      const originalDek = Buffer.from(rec.wrappedDek);
      const corrupt = Buffer.from(originalDek);
      corrupt[corrupt.length - 1] ^= 1;
      db.prepare('UPDATE settings SET value_enc=? WHERE key=?').run(corrupt, rec.dekKey);
      const roll = await api('/api/passphrase', {
        method: 'POST',
        body: JSON.stringify({ oldPassphrase: currentPass, newPassphrase: `${currentPass}-rollback` }),
      });
      const providerDekAfter = Buffer.from(db.prepare('SELECT key_dek_enc FROM providers WHERE id=?').get(pKey).key_dek_enc);
      const sentinelAfter = Buffer.from(getSetting('crypto.sentinel.dek')?.enc);
      const rollbackOk = roll.status === 401 && roll.body?.ok === false && providerDekAfter.equals(providerDekBefore) && sentinelAfter.equals(sentinelBefore);
      db.prepare('UPDATE settings SET value_enc=? WHERE key=?').run(originalDek, rec.dekKey);
      const rr2 = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, {});
      const rollbackDecrypts = rr2.mode === 'proxy' && !!new URL(rr2.proxyUrl).username;
      // 两个 scope 并发保存 + 改口令交错
      const nextPass = `${currentPass}-next`;
      const [cg, cp, cc] = await Promise.all([
        putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: 'concuser', password: 'concpass' }),
        putProv(pKey, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear', username: 'concuser2', password: 'concpass2' }),
        api('/api/passphrase', { method: 'POST', body: JSON.stringify({ oldPassphrase: currentPass, newPassphrase: nextPass }) }),
      ]);
      currentPass = nextPass;
      const gv = getProxyPublicView();
      const concR = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch', providerId: pKey, providerKind: 'openai-compat' }, {});
      const concCreds = concR.mode === 'proxy' && decodeURIComponent(new URL(concR.proxyUrl).username) === 'concuser2';
      ok(
        '#22 改口令重包 provider+proxy；旧口令失败；篡改回滚；并发保存无丢条目',
        ch.status === 200 && ch.body?.ok === true && ch.body.rewrapped === expected && mine?.api_key_masked?.includes('****') === true && credsAfter && rollbackDecrypts && oldTry.status === 401 && newTry.status === 200 && rollbackOk && cg.status === 200 && cp.status === 200 && cc.status === 200 && gv.global.hasAuth && gv.providers[pKey]?.hasAuth && concCreds,
        JSON.stringify({
          rewrapped: ch.body?.rewrapped,
          expected,
          old: oldTry.status,
          new: newTry.status,
          rollback: roll.status,
          rollbackOk,
          credsAfter,
          rollbackDecrypts,
          conc: [cg.status, cp.status, cc.status],
          concCreds,
        }),
      );
    }

    // #23 backupDb 副本不留代理凭据密文；原库仍可解
    {
      const file = backupDb();
      const bdb = new DatabaseSync(file, { readOnly: true });
      let n = -1;
      try {
        n = Number(bdb.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'outbound.proxy.auth.%'").get().n);
      } finally {
        bdb.close();
      }
      const origRows = !!getSetting(proxyAuthKeys('global').cipher)?.enc;
      const still = getProxyPublicView().global.hasAuth;
      ok(
        '#23 backupDb 副本 outbound.proxy.auth.% 0 行；原库仍 hasAuth 可解',
        fs.existsSync(file) && n === 0 && origRows && still && keyring.locked === false,
        JSON.stringify({ file: path.basename(file), n, origRows, still }),
      );
    }

    // #24 删 provider：同事务清覆盖+凭据；注入失败全回滚
    {
      pDel = await makeProvider('R3b delete');
      pKeep = await makeProvider('R3b keep');
      await putProv(pDel, { mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', username: 'deluser', password: 'delpass' });
      await putProv(pKeep, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear', username: 'keepuser', password: 'keeppass' });
      const dbPath = path.join(DATA, 'app.db');
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`CREATE TRIGGER r3b_fail_delete BEFORE DELETE ON providers WHEN OLD.id='${pDel}' BEGIN SELECT RAISE(ABORT,'inject-delete'); END;`);
      } finally {
        raw.close();
      }
      const failed = await api(`/api/providers/${pDel}`, { method: 'DELETE' });
      const afterFail = getProxyPublicView();
      const failKept = afterFail.providers[pDel]?.hasAuth === true && hasProxyAuth(`provider:${pDel}`);
      const raw2 = new DatabaseSync(dbPath);
      try {
        raw2.exec('DROP TRIGGER IF EXISTS r3b_fail_delete');
      } finally {
        raw2.close();
      }
      const deleted = await api(`/api/providers/${pDel}`, { method: 'DELETE' });
      const after = getProxyPublicView();
      const list = await api('/api/providers');
      const providerGone = !(list.body ?? []).some((p) => p.id === pDel);
      const cfgGone = !(pDel in after.providers) && !hasProxyAuth(`provider:${pDel}`);
      const keepOk = after.providers[pKeep]?.hasAuth === true && hasProxyAuth(`provider:${pKeep}`);
      ok(
        '#24 删 provider 同事务清覆盖+凭据；DELETE 注入失败时 provider/覆盖/凭据全回滚',
        failed.status >= 500 && failKept && deleted.status === 200 && providerGone && cfgGone && keepOk,
        JSON.stringify({ failed: failed.status, failKept, deleted: deleted.status, providerGone, cfgGone, keepOk }),
      );
    }

    // #25 运行中保存 global URL，不重启下一请求切到新 mock
    {
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', clearAuth: true });
      const r1 = await callOut('http://api.mock.invalid/hot-1');
      const tag1 = bodyTag(r1.text);
      const h1 = p1.stats.hits;
      const saved = await putGlobal({ mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      const r2 = await callOut('http://api.mock.invalid/hot-2');
      const tag2 = bodyTag(r2.text);
      const p1After = p1.stats.hits;
      const rr = resolveProxyRoute('http://api.mock.invalid/v1', { purpose: 'web_fetch' }, {});
      ok(
        '#25 保存 global 新 URL 后不重启，下一次请求打到新 mock（旧 0 新增）',
        saved.status === 200 && tag1 === 'p1' && tag2 === 'p2' && p1After === h1 && rr.mode === 'proxy' && rr.proxyUrl === proxy2Url,
        JSON.stringify({ tag1, tag2, p1Delta: p1After - h1, rr }),
      );
    }

    // #26 慢流在途 graceful；重定向下一跳用新 policy；旧 ProxyAgent retire
    {
      undiciMod = await import('undici');
      originalProxyClose = undiciMod.ProxyAgent.prototype.close;
      let closeCalls = 0;
      undiciMod.ProxyAgent.prototype.close = function (...args) {
        closeCalls++;
        return originalProxyClose.apply(this, args);
      };
      closeSpyInstalled = true;
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear', clearAuth: true });
      const slowPromise = callOut('http://api.mock.invalid/slow-stream');
      const sawSlow = await waitFor(() => p1.stats.requests.some((r) => r.path === '/slow-stream'), 3000, 15);
      const save1 = await putGlobal({ mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      const sizeAfterSave = getOutboundProxyAgentStats().size;
      const slow = await slowPromise;
      const slowOk = slow.text === 'part1:part2';
      const closeOk = closeCalls > 0;
      const nextAfter = await callOut('http://api.mock.invalid/after-slow');
      const nextTag = bodyTag(nextAfter.text);
      // 重定向：当前跳由 p1 返回 302，保存新配置后下一跳应走 p2
      await putGlobal({ mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      const redirPromise = callOut('http://api.mock.invalid/slow-redirect');
      const sawRedir = await waitFor(() => p1.stats.requests.some((r) => r.path === '/slow-redirect'), 3000, 15);
      const save2 = await putGlobal({ mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      const redir = await redirPromise;
      const redirTag = bodyTag(redir.text);
      ok(
        '#26 慢流当前跳 graceful 收完；保存后下一跳/新请求走新 policy；旧 ProxyAgent 被 retire',
        sawSlow && save1.status === 200 && sizeAfterSave === 0 && slowOk && closeOk && nextTag === 'p2' && sawRedir && save2.status === 200 && redirTag === 'p2',
        JSON.stringify({ sawSlow, sizeAfterSave, slowOk, closeCalls, nextTag, sawRedir, redirTag }),
      );
      undiciMod.ProxyAgent.prototype.close = originalProxyClose;
      closeSpyInstalled = false;
    }

    // #27 多 provider 并发连接池 + LRU 16 上限（测试钩子降到 2）
    {
      await putGlobal({ mode: 'inherit', clearAuth: true });
      pC1 = await makeProvider('R3b conc 1');
      pC2 = await makeProvider('R3b conc 2');
      await putProv(pC1, { mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      await putProv(pC2, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      setOutboundTestHooks({});
      resetOutboundProxyAgents();
      const jobs = [];
      for (let i = 0; i < 20; i++) {
        const pid = i % 2 ? pC2 : pC1;
        jobs.push(callOut(`http://api.mock.invalid/conc-${i}`, pid));
      }
      const outs = await Promise.all(jobs);
      const tagsOk = outs.every((o, i) => bodyTag(o.text) === (i % 2 ? 'p2' : 'p1'));
      const st1 = getOutboundProxyAgentStats();
      const concOk = tagsOk && st1.created === 2 && st1.evicted === 0 && st1.size === 2;

      pA = await makeProvider('R3b LRU A');
      pB = await makeProvider('R3b LRU B');
      pC = await makeProvider('R3b LRU C');
      pD = await makeProvider('R3b LRU D');
      await putProv(pA, { mode: 'proxy', url: proxy1Url, noProxyMode: 'clear' });
      await putProv(pB, { mode: 'proxy', url: proxy2Url, noProxyMode: 'clear' });
      await putProv(pC, { mode: 'proxy', url: proxyEnvUrl, noProxyMode: 'clear' });
      await putProv(pD, { mode: 'proxy', url: p3.url, noProxyMode: 'clear' });
      setOutboundTestHooks({ proxyAgentLruMax: 2 });
      const bHitsBefore = p2.stats.hits;
      await callOut('http://api.mock.invalid/lru-a', pA);
      await callOut('http://api.mock.invalid/lru-b', pB);
      await callOut('http://api.mock.invalid/lru-a2', pA);
      await callOut('http://api.mock.invalid/lru-c', pC);
      const st2 = getOutboundProxyAgentStats();
      await callOut('http://api.mock.invalid/lru-b2', pB);
      const st3 = getOutboundProxyAgentStats();
      const bHits = p2.stats.hits - bHitsBefore;
      const lruOk = st2.created === 3 && st2.evicted === 1 && st2.size === 2 && st3.created === 4 && st3.evicted === 2 && st3.size === 2 && bHits === 2;
      ok(
        '#27 两个 provider 并发 20 次 created=2/evicted=0；LRU 2 下 A/B/A/C 淘汰 B，再访问 B 新建',
        concOk && lruOk,
        JSON.stringify({ concOk, st1, st2, st3, bHits }),
      );
      setOutboundTestHooks(null);
      resetOutboundProxyAgents();
    }

    // #28 既有套件计数基线未降（全量另跑）
    {
      const doc = fs.readFileSync(path.join(ROOT, 'docs/reference/SUITES.md'), 'utf8');
      const mOut = /出站收口[^\n]*\|\s*(\d+)\s*\|/.exec(doc);
      const mBrake = /刹车断流[^\n]*\|\s*(\d+)\s*\|/.exec(doc);
      const outCount = Number(mOut?.[1] ?? 0);
      ok(
        '#28 accept-outbound >= 27 项 / accept-brake-abort 21 项基线未降（全量另跑）',
        outCount >= 27 && mBrake?.[1] === '21' && fs.existsSync(path.join(ROOT, 'scripts/accept-outbound.mjs')) && fs.existsSync(path.join(ROOT, 'scripts/accept-brake-abort.mjs')),
        JSON.stringify({ outbound: mOut?.[1], brake: mBrake?.[1] }),
      );
    }

    // #29 版本 / schema
    {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
      const health = await api('/api/health');
      ok(
        `#29 版本三处 ${APP_VERSION} / schema 16 / 本进程 health 对得上`,
        typeof APP_VERSION === 'string' &&
          /^\d+\.\d+\.\d+/.test(APP_VERSION) &&
          pkg.version === APP_VERSION &&
          lock.version === APP_VERSION &&
          lock.packages?.['']?.version === APP_VERSION &&
          SCHEMA_VERSION === 16 &&
          health.status === 200 &&
          health.body?.version === APP_VERSION &&
          health.body?.schema?.version === 16,
        JSON.stringify({ APP_VERSION, pkg: pkg.version, health: health.body?.version, schema: health.body?.schema?.version }),
      );
    }

    // #30 静态与配置守卫（注：accept-count / check-closeout 依赖全量跑完后才写出的 tmp/accept-count.json，
    //     放在常规套件内会在每次新增套件时引发鸡生蛋死锁，由收尾门禁 node scripts/check-closeout.mjs 独立执行）
    {
      const env = { ...process.env, PODCHAT_TEST: '0' };
      delete env.DATA_DIR;
      delete env.PODCHAT_PROXY;
      delete env.PODCHAT_NO_PROXY;
      delete env.PODCHAT_PROXY_DISABLE;
      const guards = [
        runGuard('route-split', [path.join(ROOT, 'scripts/accept-route-split.mjs')], env),
        runGuard('settings-split', [path.join(ROOT, 'scripts/accept-settings-split.mjs')], env),
        runGuard('config-doc', [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'scripts/accept-config-doc.mjs')], env),
        runGuard('check-promises', [path.join(ROOT, 'scripts/check-promises.mjs')], env),
      ];
      const failed = guards.filter((g) => !g.ok);
      ok(
        '#30 路由/设置/配置守卫与 check-promises 均通过',
        failed.length === 0,
        failed.map((g) => g.detail).join(' || '),
      );
    }
  } finally {
    if (closeSpyInstalled && undiciMod && originalProxyClose) {
      undiciMod.ProxyAgent.prototype.close = originalProxyClose;
    }
    try {
      setOutboundTestHooks(null);
    } catch {
      /* ignore */
    }
    try {
      await resetOutboundAgents({ forceAfterMs: 200 });
    } catch {
      /* ignore */
    }
    try {
      setOutboundProxyResolver(null);
    } catch {
      /* ignore */
    }
    restoreEnv();
    await new Promise((resolve) => app.close(resolve));
    await Promise.all([closeServer(targetSrv), ...proxyDefs.map((p) => closeServer(p.server))]);
    closeDb();
    if (!process.argv.includes('--keep')) {
      try {
        fs.rmSync(DATA, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else {
      console.log(`现场留在 ${DATA}`);
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('失败项：');
    for (const r of results) if (!r.pass) console.log('  - ' + r.name);
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
