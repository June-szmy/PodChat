// v1.17.0 web_fetch 本地直连 · 批 1：minRing 强公网护栏验收（11 项）
// 批 2：流式限字节 / MIME 与字符集 / HTML 状态机 / 0 元账本 / 工具就绪 / 围栏 / 失败语义（W12~W22，11 项）
// 批 3：/api/search 抓取方式两字段与就绪口径 / 设置页抓取方式与代理警告 / web_fetch 描述（W23~W26，4 项）
//
// 依据：docs/design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md §A.1 / §5.1 1~3
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-web-fetch-local.mjs
//
// 本批只覆盖护栏（后续批继续往本文件补流式限字节 / 嗅探 / HTML / 0 元记账等）：
//   W1~W3 全形回环 / 内网 / 本地形态字面量前置硬拒（TARGET_RING_BLOCKED，mock 0 命中，0 次 DNS）
//   W4    直连 DNS 守卫（127 / 公网+127 混合数组，任一地址低于 floorRing 即拦）
//   W5    DNS 重绑定（hop-0 公网 → hop-1 127.0.0.1）→ TARGET_RING_BLOCKED
//   W6    302 跳内网字面量 → REDIRECT_TO_LOCAL_BLOCKED；同链跳公网仍放行
//   W7    代理模式：显式私网 / 回环在进代理前硬拒（代理桩 0 命中）；公网 FQDN 仍信任代理
//   W8    forceDirect：配了代理也直连测试桩；字面量私网在 forceDirect 下同样拦
//   W9    公网直连正控（本机分到的公网 IPv6 绑本地桩）＋同路径 127 负控（防一刀切）
//   W10   minRing=RING_PRIVATE(1) 语义：LAN 正控放行、localhost / 127 仍拒
//   W11   forceDirect 下全跳 DNS 守卫：hop-0 公网 → hop-1 127.0.0.1 → TARGET_RING_BLOCKED
//
// 公网正控说明：本机没法定向绑定一个公网 IPv4，因此用 os.networkInterfaces() 找本机分到的
// 公网 IPv6（非 fe80/fc/fd/::1）绑本地 HTTP 桩 —— 不依赖外网、不跳过算绿。
//
// Created by Zhiyu
// Executive Produced by June
import './lib/isolate.mjs';
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `web-fetch-local-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

// 隔离后再动态导入服务端模块，确保 dataDir() 绑定到 tmp/
const {
  RING_PRIVATE,
  RING_PUBLIC,
  OutboundError,
  classifyAddressRing,
  setOutboundTestHooks,
  resetOutboundAgents,
  outboundFetch,
  outboundText,
} = await import('../apps/server/src/core/outbound.ts');
const {
  DEFAULT_SEARCH,
  WEB_TOOLS,
  readSearchConfig,
  writeSearchConfig,
  searchReady,
  webToolsIfReady,
  fetchPage,
  runWebTool,
} = await import('../apps/server/src/core/websearch.ts');
const { recordCost } = await import('../apps/server/src/core/cost.ts');
const { insertProvider, getSetting, setSetting } = await import('../apps/server/src/core/repo.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const { wrapUntrusted, renderWebOutcomeForModel, UNTRUSTED_OPEN, UNTRUSTED_CLOSE } = await import(
  '../apps/server/src/core/turn/tool-loop.ts'
);

const EXPECTED_TOTAL = 26;
/** 批 3：公网 IPv6 正控在并行跑时偶发超时 → 3s 放宽到 8s（只放宽等待，不放宽断言） */
const PUB_V6_TIMEOUT_MS = 8000;
const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(server, host) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    server.once('error', onErr);
    const done = () => {
      server.off('error', onErr);
      resolve(server.address().port);
    };
    if (host === undefined) server.listen(0, done);
    else server.listen(0, host, done);
  });
}

// ---------------------------------------------------------------- DNS 测试钩子（表驱动）

let guardedTable = {};
let directTable = {};
const lookupCalls = { guarded: [], direct: [] };

function makeHookLookup(which) {
  return (hostname, options, callback) => {
    lookupCalls[which].push(hostname);
    const table = which === 'guarded' ? guardedTable : directTable;
    const raw = table[String(hostname).toLowerCase()];
    if (raw === undefined) {
      const err = new Error(`unexpected ${which} lookup: ${hostname}`);
      err.code = 'ENOTFOUND';
      callback(err, '');
      return;
    }
    const list = Array.isArray(raw) ? raw : [raw];
    const entries = list.map((address) => ({ address, family: net.isIP(address) }));
    if (options && options.all) {
      callback(null, entries);
      return;
    }
    callback(null, entries[0].address, entries[0].family);
  };
}

function setTables(guarded, direct = guarded) {
  guardedTable = { ...guarded };
  directTable = { ...direct };
}

function resetLookupCalls() {
  lookupCalls.guarded.length = 0;
  lookupCalls.direct.length = 0;
}

async function expectBlocked(url, ctx, expectedCode, errs, label) {
  try {
    const res = await outboundFetch(
      url,
      { method: 'GET' },
      // 本批全部负控都带 minRing：默认 RING_PUBLIC，W10 以 minRing=RING_PRIVATE 覆盖
      { purpose: 'web_fetch', timeoutMs: 2000, minRing: RING_PUBLIC, ...ctx },
    );
    await res.body?.cancel().catch(() => undefined);
    errs.push(`${label}: 未拦截（status=${res.status}）`);
  } catch (e) {
    if (!(e instanceof OutboundError)) {
      errs.push(`${label}: 非 OutboundError（${e?.name}/${e?.code}）`);
      return;
    }
    if (e.code !== expectedCode) {
      errs.push(`${label}: 期望 ${expectedCode}，得 ${e.code}`);
      return;
    }
    if (e.retryable !== false) errs.push(`${label}: retryable=${e.retryable}`);
  }
}

// ---------------------------------------------------------------- 主测试流程

async function main() {
  console.log('\n=== v1.17.0 web_fetch 本地直连 · 批 1+批 2+批 3 验收（26 项）===\n');

  // ---- 本机公网 IPv6（绑定一个公网直连正控桩；找不到就红，不跳过算绿）
  // ★ 批 3：Windows 上 Deprecated 的 IPv6 绑得上但连不稳（并行跑偶发超时），枚举前先剔掉；
  //   os.networkInterfaces() 不带地址生命周期，所以用一次只读 PowerShell 查询（拿不到就不筛，不影响断言）。
  const deprecatedV6 = new Set();
  if (process.platform === 'win32') {
    try {
      const { execFileSync } = await import('node:child_process');
      const psOut = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue | Where-Object { $_.AddressState -eq "Deprecated" } | ForEach-Object { $_.IPAddress }',
        ],
        { encoding: 'utf8', timeout: 8000, windowsHide: true },
      );
      for (const line of String(psOut).split(/\r?\n/)) {
        const a = line.trim().toLowerCase();
        if (a) deprecatedV6.add(a);
      }
    } catch {
      /* 只是优化：查不到地址状态就按原样枚举 */
    }
  }
  const allGlobalV6Candidates = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family !== 'IPv6' || info.internal) continue;
      const lower = info.address.toLowerCase();
      if (lower === '::1' || lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) continue;
      if (classifyAddressRing(info.address) !== RING_PUBLIC) continue;
      allGlobalV6Candidates.push(info.address);
    }
  }
  const preferredV6 = allGlobalV6Candidates.filter((a) => !deprecatedV6.has(a.toLowerCase()));
  const globalV6Candidates = preferredV6.length ? preferredV6 : allGlobalV6Candidates;
  if (preferredV6.length !== allGlobalV6Candidates.length) {
    console.log(
      `[env] 公网 IPv6 候选跳过 Deprecated ${allGlobalV6Candidates.length - preferredV6.length} 个（剩 ${globalV6Candidates.length} 个）`,
    );
  }

  let trapHits = 0;
  let pubHits = 0;
  let lanHits = 0;
  let proxyHits = 0;
  let trapPort = 0;
  let trapPort6 = 0;
  let pubPort = 0;
  let pubAddr = '';
  let lanPort = 0;
  let lanIp = '';
  let proxyPort = 0;
  let localSrv = null;
  let localPort = 0;
  let pubRoutes = {};

  const trapHandler = (req, res) => {
    trapHits++;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('trap-hit');
  };

  const pubSrv = http.createServer((req, res) => {
    pubHits++;
    const route = pubRoutes[req.url];
    if (route) {
      res.writeHead(route.status, { Location: route.location });
      res.end('redirect');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('pub-ok');
  });

  const lanSrv = http.createServer((_req, res) => {
    lanHits++;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('lan-ok');
  });

  const proxySrv = http.createServer((req, res) => {
    proxyHits++;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('proxy-ok');
  });

  const trapSrv4 = http.createServer(trapHandler);
  const trapSrv6 = http.createServer(trapHandler);

  let cleanupDone = false;
  const savedEnv = {
    PODCHAT_PROXY: process.env.PODCHAT_PROXY,
    PODCHAT_NO_PROXY: process.env.PODCHAT_NO_PROXY,
    PODCHAT_PROXY_DISABLE: process.env.PODCHAT_PROXY_DISABLE,
  };

  async function cleanup() {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      setOutboundTestHooks(null);
    } catch {
      /* ignore */
    }
    await resetOutboundAgents().catch(() => undefined);
    for (const s of [trapSrv4, trapSrv6, pubSrv, lanSrv, proxySrv, localSrv].filter(Boolean)) {
      await new Promise((r) => {
        try {
          s.close(() => r());
          s.closeAllConnections?.();
        } catch {
          r();
        }
      });
    }
    try {
      fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      /* Windows 上偶发目录句柄未释放：不掩盖断言结果，留给 tmp 清理 */
    }
  }

  try {
    // 绑定回环陷阱（127.0.0.1 与 ::1 分开，避免对公网接口暴露 mock）
    trapPort = await listen(trapSrv4, '127.0.0.1');
    trapPort6 = await listen(trapSrv6, '::1');

    for (const candidate of globalV6Candidates) {
      try {
        pubPort = await listen(pubSrv, candidate);
        pubAddr = candidate;
        break;
      } catch {
        /* try next */
      }
    }
    if (!pubAddr) {
      throw new Error('[env] 本机没有可绑定的公网 IPv6 地址，公网直连正控无法运行（不跳过算绿）');
    }
    console.log(`[env] 公网直连正控桩 = http://[${pubAddr}]:${pubPort}`);

    // LAN（RING_PRIVATE）正控桩：先按网卡枚举，再真的 listen 到该地址
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list ?? []) {
        if (lanIp) break;
        if (info.family !== 'IPv4' || info.internal) continue;
        if (info.address.startsWith('169.254.')) continue;
        if (classifyAddressRing(info.address) !== RING_PRIVATE) continue;
        try {
          lanPort = await listen(lanSrv, info.address);
          lanIp = info.address;
        } catch {
          /* try next */
        }
      }
      if (lanIp) break;
    }
    if (!lanIp) throw new Error('[env] 未找到可绑定的本机非回环 IPv4（RING_PRIVATE 正控无法运行，不跳过算绿）');
    console.log(`[env] LAN 正控桩 = http://${lanIp}:${lanPort}`);

    proxyPort = await listen(proxySrv, '127.0.0.1');
    console.log(`[env] 代理桩 = http://127.0.0.1:${proxyPort}`);

    // 直连模式 + 双 lookup 钩子（表驱动：guardedLookup 是新路径，directLookup 是旧路径）
    delete process.env.PODCHAT_PROXY;
    delete process.env.PODCHAT_NO_PROXY;
    delete process.env.PODCHAT_PROXY_DISABLE;
    setOutboundTestHooks({
      guardedLookup: makeHookLookup('guarded'),
      directLookup: makeHookLookup('direct'),
    });
    await resetOutboundAgents();

    // ================================================================ W1
    {
      const errs = [];
      const before = trapHits;
      resetLookupCalls();
      setTables({});
      const cases = [
        ['127.0.0.1', `http://127.0.0.1:${trapPort}/w1`],
        ['[::1]', `http://[::1]:${trapPort6}/w1`],
        ['[::ffff:127.0.0.1]', `http://[::ffff:127.0.0.1]:${trapPort}/w1`],
        ['2130706433', `http://2130706433:${trapPort}/w1`],
        ['0x7f000001', `http://0x7f000001:${trapPort}/w1`],
        ['127.1', `http://127.1:${trapPort}/w1`],
        ['localhost', `http://localhost:${trapPort}/w1`],
      ];
      for (const [label, url] of cases) {
        await expectBlocked(url, {}, 'TARGET_RING_BLOCKED', errs, label);
      }
      if (trapHits !== before) errs.push(`mock 命中 ${trapHits - before} 次（应 0）`);
      if (lookupCalls.guarded.length + lookupCalls.direct.length !== 0) {
        errs.push(`字面量应在 DNS 前拒，实际 lookup=${lookupCalls.guarded.length + lookupCalls.direct.length}`);
      }
      ok('W1 全形回环 IP 字面量（7 形）全部 TARGET_RING_BLOCKED，mock 命中 0，DNS 0 次', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W2
    {
      const errs = [];
      const before = trapHits;
      resetLookupCalls();
      setTables({});
      const cases = [
        ['169.254.169.254', 'http://169.254.169.254:65533/latest/meta-data'],
        ['10.x', 'http://10.255.255.254:65533/w2'],
        ['172.16.x', 'http://172.16.255.254:65533/w2'],
        ['192.168.x', 'http://192.168.255.254:65533/w2'],
        ['100.100.100.200', 'http://100.100.100.200:65533/latest/meta-data'],
        ['100.64.x', 'http://100.64.0.1:65533/w2'],
      ];
      for (const [label, url] of cases) {
        await expectBlocked(url, {}, 'TARGET_RING_BLOCKED', errs, label);
      }
      if (trapHits !== before) errs.push(`mock 命中 ${trapHits - before} 次（应 0）`);
      if (lookupCalls.guarded.length + lookupCalls.direct.length !== 0) {
        errs.push(`字面量应在 DNS 前拒，实际 lookup=${lookupCalls.guarded.length + lookupCalls.direct.length}`);
      }
      ok('W2 元数据/内网 IP 字面量（169.254 / 10.x / 172.16.x / 192.168.x / 100.100.100.200 / 100.64.x）全部 TARGET_RING_BLOCKED', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W3
    {
      const errs = [];
      const before = trapHits;
      resetLookupCalls();
      setTables({
        localhost: '127.0.0.1',
        'intranet-box': '127.0.0.1',
        'printer.local': '127.0.0.1',
        'nas.lan': '127.0.0.1',
        'svc.internal': '127.0.0.1',
      });
      const cases = [
        ['localhost', `http://localhost:${trapPort}/w3`],
        ['单标签', `http://intranet-box:${trapPort}/w3`],
        ['.local', `http://printer.local:${trapPort}/w3`],
        ['.lan', `http://nas.lan:${trapPort}/w3`],
        ['.internal', `http://svc.internal:${trapPort}/w3`],
      ];
      for (const [label, url] of cases) {
        await expectBlocked(url, {}, 'TARGET_RING_BLOCKED', errs, label);
      }
      if (trapHits !== before) errs.push(`mock 命中 ${trapHits - before} 次（应 0）`);
      if (lookupCalls.guarded.length + lookupCalls.direct.length !== 0) {
        errs.push(`本地形态主机应在 DNS 前拒，实际 lookup=${lookupCalls.guarded.length + lookupCalls.direct.length}`);
      }
      ok('W3 本地形态主机（localhost / 单标签 / .local / .lan / .internal）字面量硬拒，DNS 0 次、mock 命中 0', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W4
    {
      const errs = [];
      const before = trapHits;
      resetLookupCalls();
      setTables({
        'dns-local.test': ['127.0.0.1'],
        'dns-mixed.test': [pubAddr, '127.0.0.1'],
      });
      await expectBlocked(`http://dns-local.test:${trapPort}/w4`, {}, 'TARGET_RING_BLOCKED', errs, 'dns→127');
      await expectBlocked(`http://dns-mixed.test:${pubPort}/w4`, {}, 'TARGET_RING_BLOCKED', errs, 'dns→[公网,127]');
      if (trapHits !== before) errs.push(`mock 命中 ${trapHits - before} 次（应 0）`);
      if (lookupCalls.guarded.length !== 2) {
        errs.push(`应经 guardedLookup 各查 1 次（共 2），实际 guarded=${lookupCalls.guarded.length} direct=${lookupCalls.direct.length}`);
      }
      ok('W4 直连 DNS 守卫：lookup 返回 127 或 [公网, 127] 混合数组均 TARGET_RING_BLOCKED', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W5
    {
      const errs = [];
      const beforeTrap = trapHits;
      const beforePub = pubHits;
      resetLookupCalls();
      setTables({
        'rebind-a.test': pubAddr,
        'rebind-b.test': '127.0.0.1',
      });
      pubRoutes = {
        '/w5-rebind': { status: 302, location: `http://rebind-b.test:${trapPort}/w5-landing` },
      };
      await expectBlocked(
        `http://rebind-a.test:${pubPort}/w5-rebind`,
        {},
        'TARGET_RING_BLOCKED',
        errs,
        'rebind',
      );
      if (pubHits !== beforePub + 1) errs.push(`hop-0 公网桩应命中 1，实际 ${pubHits - beforePub}`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (lookupCalls.guarded.length !== 2) {
        errs.push(`应经 guardedLookup 查 2 次（hop0 公网 + hop1 127），实际 ${lookupCalls.guarded.length}`);
      }
      ok('W5 DNS 重绑定（hop-0 公网 IPv6 → hop-1 127.0.0.1）→ TARGET_RING_BLOCKED，陷阱 0 命中', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W6
    {
      const errs = [];
      const beforeTrap = trapHits;
      const beforePub = pubHits;
      resetLookupCalls();
      setTables({
        'redir-lit.test': pubAddr,
        'redir-public-b.test': pubAddr,
      });
      pubRoutes = {
        '/w6-loopback': { status: 302, location: `http://127.0.0.1:${trapPort}/w6-landing` },
        '/w6-private': { status: 302, location: 'http://10.255.255.254:65533/w6-landing' },
        '/w6-public': { status: 302, location: `http://redir-public-b.test:${pubPort}/w6-final` },
      };
      await expectBlocked(
        `http://redir-lit.test:${pubPort}/w6-loopback`,
        {},
        'REDIRECT_TO_LOCAL_BLOCKED',
        errs,
        '302→127.0.0.1',
      );
      await expectBlocked(
        `http://redir-lit.test:${pubPort}/w6-private`,
        {},
        'REDIRECT_TO_LOCAL_BLOCKED',
        errs,
        '302→10.x',
      );
      // 正控：同链 302 跳公网 FQDN 仍放行
      try {
        const r = await outboundText(
          `http://redir-lit.test:${pubPort}/w6-public`,
          { method: 'GET' },
          { purpose: 'web_fetch', minRing: RING_PUBLIC, timeoutMs: PUB_V6_TIMEOUT_MS },
        );
        if (r.status !== 200 || r.text !== 'pub-ok') errs.push(`302→公网 期望 200/pub-ok，得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`302→公网 不应拦：${e?.code}/${e?.message}`);
      }
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (pubHits !== beforePub + 4) errs.push(`公网桩应命中 4（三次 hop0 + 一次 hop1），实际 ${pubHits - beforePub}`);
      if (lookupCalls.guarded.length !== 4) {
        errs.push(`hop0 起全部走 guardedLookup：应 4 次，实际 guarded=${lookupCalls.guarded.length} direct=${lookupCalls.direct.length}`);
      }
      ok('W6 302 跳内网字面量（127.0.0.1 / 10.x）→ REDIRECT_TO_LOCAL_BLOCKED；同链 302 跳公网仍放行', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W7
    {
      const errs = [];
      const beforeProxy = proxyHits;
      const beforeTrap = trapHits;
      resetLookupCalls();
      setTables({});
      process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort}`;
      delete process.env.PODCHAT_NO_PROXY;
      delete process.env.PODCHAT_PROXY_DISABLE;
      await resetOutboundAgents();

      const cases = [
        ['127.0.0.1', `http://127.0.0.1:${trapPort}/w7`],
        ['10.x', 'http://10.255.255.254:65533/w7'],
        ['192.168.x', 'http://192.168.255.254:65533/w7'],
        ['169.254.169.254', 'http://169.254.169.254:65533/latest'],
        ['.internal', 'http://foo.internal/w7'],
      ];
      for (const [label, url] of cases) {
        await expectBlocked(url, {}, 'TARGET_RING_BLOCKED', errs, `proxy+${label}`);
      }
      if (proxyHits !== beforeProxy) errs.push(`代理桩命中 ${proxyHits - beforeProxy} 次（应 0）`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (lookupCalls.guarded.length + lookupCalls.direct.length !== 0) {
        errs.push(`代理模式字面量不应本地 DNS，实际 lookup=${lookupCalls.guarded.length + lookupCalls.direct.length}`);
      }

      // 正控：公网 FQDN 经代理不做本地 DNS 校验（信任边界留给设置页警告）
      try {
        const r = await outboundText(
          'http://proxyok.test/w7-proxy',
          { method: 'GET' },
          { purpose: 'web_fetch', minRing: RING_PUBLIC, timeoutMs: PUB_V6_TIMEOUT_MS },
        );
        if (r.status !== 200 || r.text !== 'proxy-ok') errs.push(`代理 FQDN 正控得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`代理 FQDN 不应拦：${e?.code}/${e?.message}`);
      }
      if (proxyHits !== beforeProxy + 1) errs.push(`代理 FQDN 应命中代理桩 1 次，实际 ${proxyHits - beforeProxy}`);
      if (lookupCalls.guarded.length + lookupCalls.direct.length !== 0) {
        errs.push(`代理 FQDN 正控不应触发本地 DNS，实际 lookup=${lookupCalls.guarded.length + lookupCalls.direct.length}`);
      }
      ok('W7 代理模式显式私网/回环先进代理前硬拒（TARGET_RING_BLOCKED，代理桩 0 命中）；公网 FQDN 经代理仍放行', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W8
    {
      const errs = [];
      const beforeProxy = proxyHits;
      const beforePub = pubHits;
      const beforeTrap = trapHits;
      resetLookupCalls();
      setTables({ 'forcedirect.test': pubAddr });
      // 承接 W7 的 PODCHAT_PROXY
      try {
        const r = await outboundText(
          `http://forcedirect.test:${pubPort}/w8-ok`,
          { method: 'GET' },
          { purpose: 'web_fetch', minRing: RING_PUBLIC, forceDirect: true, timeoutMs: PUB_V6_TIMEOUT_MS },
        );
        if (r.status !== 200 || r.text !== 'pub-ok') errs.push(`forceDirect 公网正控得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`forceDirect 公网正控不应拦：${e?.code}/${e?.message}`);
      }
      await expectBlocked(
        `http://127.0.0.1:${trapPort}/w8`,
        { forceDirect: true },
        'TARGET_RING_BLOCKED',
        errs,
        'forceDirect→127.0.0.1',
      );
      await expectBlocked(
        'http://10.255.255.254:65533/w8',
        { forceDirect: true },
        'TARGET_RING_BLOCKED',
        errs,
        'forceDirect→10.x',
      );
      if (proxyHits !== beforeProxy) errs.push(`forceDirect 命中代理桩 ${proxyHits - beforeProxy} 次（应 0）`);
      if (pubHits !== beforePub + 1) errs.push(`直连测试桩应命中 1，实际 ${pubHits - beforePub}`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (lookupCalls.guarded.length !== 1) {
        errs.push(`forceDirect hop0 应走 guardedLookup 1 次，实际 guarded=${lookupCalls.guarded.length} direct=${lookupCalls.direct.length}`);
      }
      ok('W8 配了代理但 forceDirect=true → 直连测试桩成功（代理 0）；forceDirect 下私网/回环字面量同样 TARGET_RING_BLOCKED', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W9
    {
      const errs = [];
      const beforePub = pubHits;
      const beforeTrap = trapHits;
      const beforeProxy = proxyHits;
      resetLookupCalls();
      setTables({
        'pub-direct.test': pubAddr,
        'pub-127.test': '127.0.0.1',
      });
      delete process.env.PODCHAT_PROXY;
      await resetOutboundAgents();

      // 公网直连正控：必须真的通，且 hop-0 经 guardedLookup
      try {
        const r = await outboundText(
          `http://pub-direct.test:${pubPort}/w9-ok`,
          { method: 'GET' },
          { purpose: 'web_fetch', minRing: RING_PUBLIC, timeoutMs: PUB_V6_TIMEOUT_MS },
        );
        if (r.status !== 200 || r.text !== 'pub-ok') errs.push(`公网直连正控得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`公网直连正控不应拦：${e?.code}/${e?.message}`);
      }
      if (lookupCalls.guarded.length !== 1) {
        errs.push(`公网直连 hop0 应走 guardedLookup 1 次，实际 guarded=${lookupCalls.guarded.length} direct=${lookupCalls.direct.length}`);
      }
      // 同路径负控：返回 127.0.0.1 时必拦
      await expectBlocked(
        `http://pub-127.test:${trapPort}/w9-bad`,
        {},
        'TARGET_RING_BLOCKED',
        errs,
        'pub路径→127',
      );
      if (pubHits !== beforePub + 1) errs.push(`公网桩应命中 1，实际 ${pubHits - beforePub}`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (proxyHits !== beforeProxy) errs.push(`直连正控不应走代理（${proxyHits - beforeProxy}）`);
      ok('W9 公网直连正控能通（200 pub-ok，hop-0 经 guardedLookup）；同路径返回 127 → TARGET_RING_BLOCKED', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W10
    {
      const errs = [];
      const beforeTrap = trapHits;
      const beforeLan = lanHits;
      resetLookupCalls();
      setTables({
        'lanhost.test': lanIp,
        'lan-host-127.test': '127.0.0.1',
        localhost: '127.0.0.1',
      });
      const minRing = RING_PRIVATE;

      try {
        const r = await outboundText(
          `http://${lanIp}:${lanPort}/w10-literal`,
          { method: 'GET' },
          { purpose: 'web_fetch', minRing, timeoutMs: 3000 },
        );
        if (r.status !== 200 || r.text !== 'lan-ok') errs.push(`LAN 字面量正控得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`LAN 字面量正控不应拦：${e?.code}/${e?.message}`);
      }
      try {
        const r = await outboundText(
          `http://lanhost.test:${lanPort}/w10-host`,
          { method: 'GET' },
          { purpose: 'web_fetch', minRing, timeoutMs: 3000 },
        );
        if (r.status !== 200 || r.text !== 'lan-ok') errs.push(`LAN 主机名正控得 ${r.status}/${r.text}`);
      } catch (e) {
        errs.push(`LAN 主机名正控不应拦：${e?.code}/${e?.message}`);
      }
      await expectBlocked(`http://localhost:${trapPort}/w10`, { minRing }, 'TARGET_RING_BLOCKED', errs, 'minRing1→localhost');
      await expectBlocked(
        `http://lan-host-127.test:${trapPort}/w10`,
        { minRing },
        'TARGET_RING_BLOCKED',
        errs,
        'minRing1→DNS 127',
      );
      if (lanHits !== beforeLan + 2) errs.push(`LAN 桩应命中 2，实际 ${lanHits - beforeLan}`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (lookupCalls.guarded.length !== 2) {
        errs.push(`minRing=1 的 DNS 应经 guardedLookup 2 次（lanhost + lan-host-127），实际 ${lookupCalls.guarded.length}`);
      }
      ok('W10 minRing=RING_PRIVATE(1)：LAN 字面量/主机名正控放行，localhost 与 DNS 返 127 仍 TARGET_RING_BLOCKED', errs.length === 0, errs.join('; '));
    }

    // ================================================================ W11
    {
      const errs = [];
      const beforePub = pubHits;
      const beforeTrap = trapHits;
      const beforeProxy = proxyHits;
      resetLookupCalls();
      setTables({
        'force-rebind-a.test': pubAddr,
        'force-rebind-b.test': '127.0.0.1',
      });
      pubRoutes = {
        '/w11-rebind': { status: 302, location: `http://force-rebind-b.test:${trapPort}/w11-landing` },
      };
      process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort}`;
      await resetOutboundAgents();

      await expectBlocked(
        `http://force-rebind-a.test:${pubPort}/w11-rebind`,
        { forceDirect: true },
        'TARGET_RING_BLOCKED',
        errs,
        'forceDirect rebind',
      );
      if (pubHits !== beforePub + 1) errs.push(`hop-0 公网桩应命中 1，实际 ${pubHits - beforePub}`);
      if (trapHits !== beforeTrap) errs.push(`陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      if (proxyHits !== beforeProxy) errs.push(`forceDirect 不应走代理（${proxyHits - beforeProxy}）`);
      if (lookupCalls.guarded.length !== 2) {
        errs.push(`全跳 guardedLookup：应 2 次，实际 guarded=${lookupCalls.guarded.length} direct=${lookupCalls.direct.length}`);
      }
      ok('W11 forceDirect 下全跳 DNS 守卫：hop-0 公网 → hop-1 127.0.0.1 → TARGET_RING_BLOCKED（代理 0）', errs.length === 0, errs.join('; '));
    }

    // ================================================================ 批 2 公共测试桩（W12~W21）
    // 继续用本机分配到的公网 IPv6 绑本地桩：local web_fetch 的 minRing=RING_PUBLIC 按字面量放行公网地址。
    delete process.env.PODCHAT_PROXY;
    delete process.env.PODCHAT_NO_PROXY;
    delete process.env.PODCHAT_PROXY_DISABLE;
    setTables({});
    resetLookupCalls();
    await resetOutboundAgents();

    const localUrl = (p) => `http://[${pubAddr}]:${localPort}${p}`;
    const MAX_BYTES = 2 * 1024 * 1024;
    const cfgLocal = {
      ...DEFAULT_SEARCH,
      enabled: true,
      provider_id: null,
      fetchMode: 'local',
      localFetchForceDirect: false,
      timeoutMs: 15000,
    };

    /** 观测被测 fetchPage 实际送入 TextDecoder 的字节数 / reader.cancel 次数（不改被测代码） */
    async function withStreamSpy(fn) {
      const stats = { decodedBytes: [], readerCancels: 0, streamCancels: 0 };
      const origDecode = TextDecoder.prototype.decode;
      const readerProto = globalThis.ReadableStreamDefaultReader?.prototype;
      const rsProto = globalThis.ReadableStream?.prototype;
      const origReaderCancel = readerProto?.cancel;
      const origStreamCancel = rsProto?.cancel;
      TextDecoder.prototype.decode = function (input, ...rest) {
        try {
          if (input && typeof input.byteLength === 'number') stats.decodedBytes.push(input.byteLength);
          else if (input && typeof input.length === 'number') stats.decodedBytes.push(input.length);
        } catch {
          /* ignore */
        }
        return origDecode.call(this, input, ...rest);
      };
      if (readerProto && origReaderCancel) {
        readerProto.cancel = function (...args) {
          stats.readerCancels++;
          return origReaderCancel.apply(this, args);
        };
      }
      if (rsProto && origStreamCancel) {
        rsProto.cancel = function (...args) {
          stats.streamCancels++;
          return origStreamCancel.apply(this, args);
        };
      }
      try {
        const value = await fn();
        return { value, stats };
      } finally {
        TextDecoder.prototype.decode = origDecode;
        if (readerProto) readerProto.cancel = origReaderCancel;
        if (rsProto) rsProto.cancel = origStreamCancel;
      }
    }

    const gbkBytes = Buffer.from('d6d0cec4d2b3c3e6bde2c2ebd5fdb3a3a3acc3bbd3d0c2d2c2eba1a3', 'hex');
    const gbkText = '中文页面解码正常，没有乱码。';
    const rawBytes = 6 * 1024 * 1024;
    const rawChunk = Buffer.alloc(64 * 1024, 0x41);
    const gzBomb = zlib.gzipSync(
      Buffer.from(`<!doctype html><html><body><p>${'A'.repeat(10 * 1024 * 1024)}</p></body></html>`),
    );
    const streamStats = {
      raw: { sent: 0, aborted: false, finished: false, total: rawBytes },
      gzip: { sent: 0, aborted: false, finished: false, total: gzBomb.length },
    };
    const mimeFixtures = [
      ['/w14/html', 'text/html; charset=utf-8', '<html><head><title>W14 HTML</title></head><body><p>HTML 白名单正文</p></body></html>', 'HTML 白名单正文'],
      ['/w14/xhtml', 'application/xhtml+xml; charset=utf-8', '<html><body><p>XHTML 白名单正文</p></body></html>', 'XHTML 白名单正文'],
      ['/w14/plain', 'text/plain; charset=utf-8', '第一行\r\n第二行\n\n\n第三行', '第一行'],
      ['/w14/json', 'application/json; charset=utf-8', '{"kind":"json","text":"中文 JSON"}', '中文 JSON'],
      ['/w14/xml', 'application/xml; charset=utf-8', '<?xml version="1.0"?><root>XML 白名单正文</root>', 'XML 白名单正文'],
      ['/w14/textxml', 'text/xml; charset=utf-8', '<root>text/xml 白名单正文</root>', 'text/xml 白名单正文'],
      ['/w14/markdown', 'text/markdown; charset=utf-8', '# 标题\n\nMarkdown 白名单正文', 'Markdown 白名单正文'],
    ];
    const mimeByPath = new Map(mimeFixtures.map(([p, ct, body]) => [p, { ct, body }]));

    const w17Article = `<!doctype html><html><body><p>${'站外导航外文字'.repeat(30)}</p><article><h1>文章标题</h1><p>${'主内容段落'.repeat(60)}</p></article></body></html>`;
    const w17Main = `<!doctype html><html><body><p>${'主区之外的文字'.repeat(30)}</p><main><p>${'主区文字段落'.repeat(60)}</p></main></body></html>`;
    const w17Fallback = `<!doctype html><html><body><article><p>短文内容</p></article><p>${'回退完整正文'.repeat(60)}</p></body></html>`;

    async function waitStreamSettled(st, timeout = 3000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        if (st.aborted || st.finished) return;
        await sleep(20);
      }
    }

    localSrv = http.createServer((req, res) => {
      const u = req.url || '';

      if (u === '/w12-raw') {
        const st = { sent: 0, aborted: false, finished: false, total: rawBytes };
        streamStats.raw = st;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.on('close', () => {
          if (!st.finished) st.aborted = true;
        });
        (async () => {
          for (let sent = 0; sent < rawBytes; sent += rawChunk.length) {
            if (res.destroyed || res.writableEnded) break;
            res.write(rawChunk);
            st.sent = sent + rawChunk.length;
            await sleep(2);
          }
          if (!res.destroyed && !res.writableEnded && st.sent >= rawBytes) {
            st.finished = true;
            res.end('</body></html>');
          }
        })().catch(() => {
          st.aborted = true;
        });
        return;
      }

      if (u === '/w13-gzip') {
        const st = { sent: 0, aborted: false, finished: false, total: gzBomb.length };
        streamStats.gzip = st;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
        res.on('close', () => {
          if (!st.finished) st.aborted = true;
        });
        (async () => {
          for (let sent = 0; sent < gzBomb.length; sent += 256) {
            if (res.destroyed || res.writableEnded) break;
            const end = Math.min(gzBomb.length, sent + 256);
            res.write(gzBomb.subarray(sent, end));
            st.sent = end;
            await sleep(3);
          }
          if (!res.destroyed && !res.writableEnded && st.sent >= gzBomb.length) {
            st.finished = true;
            res.end();
          }
        })().catch(() => {
          st.aborted = true;
        });
        return;
      }

      if (u === '/w14/png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        return;
      }
      if (u === '/w14/pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end('%PDF-1.4\n');
        return;
      }
      if (u === '/w14/long') {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end('L'.repeat(7000));
        return;
      }
      const fx = mimeByPath.get(u);
      if (fx) {
        res.writeHead(200, { 'Content-Type': fx.ct });
        res.end(fx.body);
        return;
      }

      if (u.startsWith('/w15/')) {
        const comment = `<!-- ${'A'.repeat(20 * 1024)} -->`;
        let head = '<!doctype html><html><head>';
        let ct = 'text/html';
        if (u === '/w15/meta') {
          head += `${comment}<meta charset="gb18030">`;
        } else if (u === '/w15/http-equiv') {
          head += `${comment}<meta http-equiv="Content-Type" content="text/html; charset=gb18030">`;
        } else if (u === '/w15/header') {
          head += `${comment}<meta charset="utf-8">`;
          ct = 'text/html; charset=gb18030';
        } else if (u === '/w15/badlabel') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            Buffer.from(
              '<!doctype html><html><head><meta charset="podchat-not-a-real-charset"></head><body><p>非法字符集回落 UTF-8 正常</p></body></html>',
              'utf8',
            ),
          );
          return;
        }
        const body = Buffer.concat([
          Buffer.from(`${head}</head><body><p>`, 'latin1'),
          gbkBytes,
          Buffer.from('</p></body></html>', 'latin1'),
        ]);
        res.writeHead(200, { 'Content-Type': ct });
        res.end(body);
        return;
      }

      if (u === '/w16/malformed') {
        const html = [
          '<!doctype html><html><head><title>坏页面 &amp; 标题</title></head><body>',
          '<div title="a>b">正文一</div>',
          '<nav>导航甲<nav>导航乙</nav>导航丙</nav>',
          '<!-- <div>注释里的字</div> -->',
          '<table><tr><td>A</td><td>B</td></tr><tr><th>C</th><th>D</th></tr></table>',
          '<ul><li>条目一</li><li>条目二</li></ul>',
          '<p>实体：&amp; &lt;tag&gt; &#20013;&#x6587; &nbsp; &mdash;</p>',
          '<script>var leaked = "脚本泄漏";',
          '</body></html>',
        ].join('\n');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (u === '/w17/article' || u === '/w17/main' || u === '/w17/fallback') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(u === '/w17/article' ? w17Article : u === '/w17/main' ? w17Main : w17Fallback);
        return;
      }

      if (u === '/w21/fence') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>围栏页</title></head><body><p>围栏测试正文。</p></body></html>');
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    });
    localPort = await listen(localSrv, pubAddr);
    console.log(`[env] 批 2 本地 fetch 测试桩 = http://[${pubAddr}]:${localPort}`);

    // ================================================================ W12
    {
      const errs = [];
      const { value: r, stats } = await withStreamSpy(() => fetchPage(localUrl('/w12-raw'), { cfg: cfgLocal }));
      await waitStreamSettled(streamStats.raw);
      const decodedMax = Math.max(0, ...stats.decodedBytes);
      if (!r.ok) errs.push(`fetchPage 应成功，得 ${r.error ?? '无错误'}`);
      if (decodedMax > MAX_BYTES) errs.push(`解码输入 ${decodedMax} > 2MiB`);
      if (decodedMax !== MAX_BYTES) errs.push(`应截到恰好 2MiB 再解码，实际 ${decodedMax}`);
      if (stats.readerCancels < 1) errs.push('reader.cancel 未调用');
      if (streamStats.raw.sent >= rawBytes) errs.push(`服务端已吐满 ${streamStats.raw.sent} 字节（未提前取消）`);
      if (!streamStats.raw.aborted) errs.push('服务端未观察到提前断开');
      if (r.ok && r.content.length > 6000) errs.push(`content 长度 ${r.content.length} > 6000`);
      ok(
        'W12 解压后 2 MiB 截断：6 MiB 流只读入恰好 2 MiB、reader.cancel 被调、服务端未吐满 6 MiB',
        errs.length === 0,
        errs.join('; ') ||
          `decoded=${decodedMax} serverSent=${streamStats.raw.sent}/${rawBytes} cancels=${stats.readerCancels}`,
      );
    }

    // ================================================================ W13
    {
      const errs = [];
      const { value: r, stats } = await withStreamSpy(() => fetchPage(localUrl('/w13-gzip'), { cfg: cfgLocal }));
      await waitStreamSettled(streamStats.gzip);
      const decodedMax = Math.max(0, ...stats.decodedBytes);
      if (!(gzBomb.length < 64 * 1024)) errs.push(`构造失败：gzip 压缩体 ${gzBomb.length} 字节，不够小`);
      if (!r.ok) errs.push(`fetchPage 应成功，得 ${r.error ?? '无错误'}`);
      if (decodedMax > MAX_BYTES) errs.push(`解压后读入 ${decodedMax} > 2MiB`);
      if (decodedMax !== MAX_BYTES) errs.push(`解压后应截到恰好 2MiB，实际 ${decodedMax}`);
      if (stats.readerCancels < 1) errs.push('reader.cancel 未调用');
      if (!streamStats.gzip.aborted) errs.push('服务端未观察到提前断开');
      if (streamStats.gzip.sent >= gzBomb.length) {
        errs.push(`服务端压缩体已全部吐完（${streamStats.gzip.sent}/${gzBomb.length}）`);
      }
      if (r.ok && r.content.length !== 6000) errs.push(`content 应截到 6000，实际 ${r.content.length}`);
      ok(
        'W13 gzip 炸弹（压缩 ~20KB → 解压 10 MiB）：解压后读入 ≤ 2 MiB、reader.cancel、服务端未吐完',
        errs.length === 0,
        errs.join('; ') ||
          `gzip=${gzBomb.length}B decoded=${decodedMax} serverSent=${streamStats.gzip.sent}/${gzBomb.length} cancels=${stats.readerCancels}`,
      );
    }

    // ================================================================ W14
    {
      const errs = [];
      for (const [p2, label] of [
        ['/w14/png', 'image/png'],
        ['/w14/pdf', 'application/pdf'],
      ]) {
        const { value: r, stats } = await withStreamSpy(() => fetchPage(localUrl(p2), { cfg: cfgLocal }));
        if (r.ok) errs.push(`${label} 应拒收，实际 ok=true`);
        if (!r.error) errs.push(`${label} 拒收无 error 文案`);
        if (stats.streamCancels + stats.readerCancels < 1) errs.push(`${label} 拒收未 cancel body`);
      }
      for (const [p2, ct, , marker] of mimeFixtures) {
        const r = await fetchPage(localUrl(p2), { cfg: cfgLocal });
        if (!r.ok) errs.push(`${ct.split(';')[0]} 应接收，实际 ${r.error}`);
        else if (!r.content.includes(marker)) errs.push(`${ct.split(';')[0]} 正文缺「${marker}」`);
      }
      const plain = await fetchPage(localUrl('/w14/plain'), { cfg: cfgLocal });
      if (
        plain.ok &&
        (plain.content.includes('\r') || plain.content.includes('\n\n\n') || !plain.content.includes('第一行\n第二行'))
      ) {
        errs.push(`text/plain 换行未规范：${JSON.stringify(plain.content.slice(0, 40))}`);
      }
      const long = await fetchPage(localUrl('/w14/long'), { cfg: cfgLocal });
      if (!long.ok || long.content.length !== 6000) errs.push(`长文本应截到 6000，得 ${long.ok ? long.content.length : long.error}`);
      ok(
        'W14 MIME 白名单：image/png 与 application/pdf 拒收并 cancel body，7 种白名单 MIME 全收，text/plain 规范换行、长文截 6000',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W15
    {
      const errs = [];
      for (const [p2, label] of [
        ['/w15/meta', '20KiB 注释后 <meta charset>'],
        ['/w15/http-equiv', 'http-equiv content-type'],
        ['/w15/header', '响应头 charset 优先'],
      ]) {
        const r = await fetchPage(localUrl(p2), { cfg: cfgLocal });
        if (!r.ok) {
          errs.push(`${label}: ${r.error}`);
          continue;
        }
        if (!r.content.includes(gbkText)) errs.push(`${label}: 中文未正确解码（${JSON.stringify(r.content.slice(0, 80))}）`);
        if (r.content.includes('\uFFFD')) errs.push(`${label}: 出现替换字符 U+FFFD`);
      }
      const bad = await fetchPage(localUrl('/w15/badlabel'), { cfg: cfgLocal });
      if (!bad.ok || !bad.content.includes('非法字符集回落 UTF-8 正常')) {
        errs.push(`非法 charset label 应回落 utf-8：${bad.ok ? bad.content.slice(0, 60) : bad.error}`);
      }
      ok(
        'W15 GBK 64 KiB 嗅探：<meta charset="gb18030"> 位于 20 KiB 注释之后 / http-equiv / 响应头优先均零乱码；非法 label 回落 utf-8',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W16
    {
      const errs = [];
      const r = await fetchPage(localUrl('/w16/malformed'), { cfg: cfgLocal });
      if (!r.ok) errs.push(`畸形 HTML 不应失败：${r.error}`);
      else {
        if (r.title !== '坏页面 & 标题') errs.push(`title 实体解码不符：${JSON.stringify(r.title)}`);
        if (!r.content.includes('正文一')) errs.push('属性含 > 后正文丢失');
        if (r.content.includes('a>b')) errs.push('属性值泄漏进正文');
        for (const noise of ['导航甲', '导航乙', '导航丙']) if (r.content.includes(noise)) errs.push(`嵌套 nav 未跳过：${noise}`);
        if (r.content.includes('注释里的字')) errs.push('注释内容泄漏');
        if (!r.content.includes('A | B')) errs.push('表格首行未转成 A | B');
        if (!r.content.includes('C | D')) errs.push('表格 th 行未转成 C | D');
        if (!r.content.includes('- 条目一') || !r.content.includes('- 条目二')) errs.push('li 未转成 - ');
        if (!r.content.includes('实体：& <tag> 中文 —')) errs.push(`实体解码不符：${JSON.stringify(r.content.slice(-80))}`);
        if (r.content.includes('leaked') || r.content.includes('脚本泄漏')) errs.push('未闭合 script 内容泄漏');
        if (r.content.length > 6000) errs.push('超过 6000 字');
      }
      ok(
        'W16 状态机畸形 HTML：属性含 >、嵌套 nav、注释藏标签、td/th/tr、li、实体解码、未闭合 script 不崩溃且无脚本残留',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W17
    {
      const errs = [];
      const a = await fetchPage(localUrl('/w17/article'), { cfg: cfgLocal });
      if (!a.ok) errs.push(`article 页失败：${a.error}`);
      else {
        if (!a.content.includes('主内容段落')) errs.push('article 主内容丢失');
        if (a.content.includes('站外导航外文字')) errs.push('选 article 后仍混入站外正文');
      }
      const m = await fetchPage(localUrl('/w17/main'), { cfg: cfgLocal });
      if (!m.ok) errs.push(`main 页失败：${m.error}`);
      else {
        if (!m.content.includes('主区文字段落')) errs.push('main 主内容丢失');
        if (m.content.includes('主区之外的文字')) errs.push('选 main 后仍混入站外正文');
      }
      const f = await fetchPage(localUrl('/w17/fallback'), { cfg: cfgLocal });
      if (!f.ok) errs.push(`fallback 页失败：${f.error}`);
      else {
        if (!f.content.includes('回退完整正文')) errs.push('article 过短时应回退 body');
        if (!f.content.includes('短文内容')) errs.push('回退 body 时丢了 article 内的文字');
      }
      ok(
        'W17 主内容选择：article/main 有效纯文本 ≥200 字且 ≥25% 时取主内容，不达标时回退 body',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W18
    {
      const errs = [];
      const db = getDb();
      const countRows = () => Number(db.prepare('SELECT COUNT(*) AS n FROM cost_ledger').get().n);

      // 缺省不变：0 元空记账仍不写
      const nBeforeZero = countRows();
      recordCost({ kind: 'search', tokensIn: 0, tokensOut: 0, cost: 0, detail: 'w18 default zero should skip' });
      if (countRows() !== nBeforeZero) errs.push('未传 recordZero 的 0 元记账仍写了行（旧行为被改变）');

      // 显式 recordZero:true 才写
      const nBeforeSwitch = countRows();
      recordCost({ kind: 'search', tokensIn: 0, tokensOut: 0, cost: 0, detail: 'w18 recordZero switch', recordZero: true });
      if (countRows() !== nBeforeSwitch + 1) errs.push('recordZero:true 未写行');

      // 真实 fetchPage 成功写一行 0 元账，detail 带 mode: 'local'
      const before = countRows();
      const r = await fetchPage(localUrl('/w14/plain'), { cfg: cfgLocal });
      const after = countRows();
      if (!r.ok) errs.push(`fetchPage 应成功：${r.error}`);
      if (after !== before + 1) errs.push(`fetchPage 成功应新增 1 行，实际 ${after - before}`);
      const row = db.prepare('SELECT * FROM cost_ledger ORDER BY id DESC LIMIT 1').get();
      if (!row) errs.push('账本里没有行');
      else {
        if (row.kind !== 'search') errs.push(`kind=${row.kind}`);
        if (Number(row.cost) !== 0) errs.push(`cost=${row.cost}`);
        if (Number(row.tokens_in) !== 0 || Number(row.tokens_out) !== 0) {
          errs.push(`tokens_in/out=${row.tokens_in}/${row.tokens_out}`);
        }
        if (!String(row.detail ?? '').includes("mode: 'local'")) errs.push(`detail=${row.detail}`);
      }

      // 失败不记账
      const beforeFail = countRows();
      await fetchPage(localUrl('/w14/png'), { cfg: cfgLocal });
      if (countRows() !== beforeFail) errs.push('失败抓取写了账本行');

      ok(
        'W18 0 元 cost_ledger：成功抓取真实写入一行 kind=search / cost=0 / tokens=0 / detail 含 mode: \'local\'；缺省 recordZero 行为不变',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W19
    {
      const errs = [];
      setSetting('search.config', { plain: null });
      const d = readSearchConfig();
      if (d.fetchMode !== 'api') errs.push(`缺省 fetchMode=${String(d.fetchMode)}`);
      if (d.localFetchForceDirect !== false) errs.push(`缺省 localFetchForceDirect=${String(d.localFetchForceDirect)}`);

      setSetting('search.config', {
        plain: JSON.stringify({ enabled: true, provider_id: null, maxResults: 5, needContent: false, maxCallsPerTurn: 3, timeoutMs: 20000 }),
      });
      const old = readSearchConfig();
      if (old.fetchMode !== 'api' || old.localFetchForceDirect !== false) {
        errs.push(`旧配置缺字段未回落：${JSON.stringify([old.fetchMode, old.localFetchForceDirect])}`);
      }

      setSetting('search.config', {
        plain: JSON.stringify({ enabled: true, provider_id: null, fetchMode: 'weird-mode', localFetchForceDirect: 'yes' }),
      });
      const bad = readSearchConfig();
      if (bad.fetchMode !== 'api' || bad.localFetchForceDirect !== false) {
        errs.push(`非法值未规范化：${JSON.stringify([bad.fetchMode, bad.localFetchForceDirect])}`);
      }

      writeSearchConfig({ enabled: true, provider_id: null, fetchMode: 'local', localFetchForceDirect: true });
      let cur = readSearchConfig();
      if (cur.fetchMode !== 'local' || cur.localFetchForceDirect !== true) errs.push('local/forceDirect 未持久化');
      writeSearchConfig({ maxResults: 8 });
      cur = readSearchConfig();
      if (cur.fetchMode !== 'local' || cur.localFetchForceDirect !== true) {
        errs.push('局部 patch 覆盖了 fetchMode/localFetchForceDirect');
      }
      writeSearchConfig({ fetchMode: 'invalid' });
      if (readSearchConfig().fetchMode !== 'api') errs.push('writeSearchConfig 非法 fetchMode 未回落 api');
      writeSearchConfig({ localFetchForceDirect: 1 });
      if (readSearchConfig().localFetchForceDirect !== false) {
        errs.push('writeSearchConfig 非法 localFetchForceDirect 未规范化 false');
      }
      ok(
        'W19 SearchConfig：旧配置缺字段默认 api/false；非法值规范化；writeSearchConfig 持久化且局部 patch 不丢字段',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W20
    {
      const errs = [];
      const names = () => webToolsIfReady().map((t) => t.name).join(',');
      writeSearchConfig({ enabled: true, provider_id: null, fetchMode: 'local', localFetchForceDirect: false });
      if (names() !== 'web_fetch') errs.push(`local 无 provider 应只给 web_fetch，实际 [${names()}]`);
      if (searchReady(readSearchConfig()) !== false) errs.push('无 provider 时 searchReady 应为 false');
      writeSearchConfig({ enabled: false });
      if (names() !== '') errs.push(`enabled=false 总闸应返回空，实际 [${names()}]`);
      writeSearchConfig({ enabled: true, fetchMode: 'api', provider_id: null });
      if (names() !== '') errs.push(`api 无 provider 老行为应返回空，实际 [${names()}]`);
      const prov = insertProvider({ label: 'w20 fake', kind: 'openai', base_url: 'http://127.0.0.1:1/v1' });
      writeSearchConfig({ provider_id: prov.id });
      if (names() !== 'web_search,web_fetch') errs.push(`api + provider 应给两个工具，实际 [${names()}]`);
      writeSearchConfig({ enabled: false });
      if (names() !== '') errs.push(`enabled=false（有 provider）仍应为空，实际 [${names()}]`);
      writeSearchConfig({ enabled: true, fetchMode: 'local' });
      if (names() !== 'web_search,web_fetch') errs.push(`local + provider 应给两个工具，实际 [${names()}]`);
      ok(
        'W20 工具独立就绪：local 无 Provider 只给 web_fetch；enabled=false 仍空；api 模式依赖 Provider、有 Provider 时两个都开',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W21
    {
      const errs = [];
      writeSearchConfig({ enabled: true, provider_id: null, fetchMode: 'local', localFetchForceDirect: false });
      const outcome = await runWebTool('web_fetch', { url: localUrl('/w21/fence') }, { used: 0, max: 3 });
      if (!outcome.ok) errs.push(`runWebTool 应成功，得 ${JSON.stringify(outcome.result)}`);
      const wrapped = wrapUntrusted(renderWebOutcomeForModel(outcome));
      if (!wrapped.startsWith(UNTRUSTED_OPEN)) errs.push('UNTRUSTED_OPEN 不在最前');
      if (!wrapped.includes(UNTRUSTED_CLOSE)) errs.push('缺 UNTRUSTED_CLOSE');
      if (!wrapped.includes('围栏测试正文')) errs.push('围栏里缺抓取正文');
      if (!wrapped.split('\n').some((l) => l.startsWith('> '))) errs.push('正文未包成引用块');
      const loopSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/turn/tool-loop.ts'), 'utf8');
      if (!/wrapUntrusted\(renderWebOutcomeForModel\(o\)\)/.test(loopSrc)) {
        errs.push('tool-loop 的 wrapUntrusted(renderWebOutcomeForModel(o)) 不在了');
      }
      ok(
        'W21 UNTRUSTED 围栏仍在：tool-loop 仍 wrapUntrusted(renderWebOutcomeForModel(o))，runWebTool 输出->围栏全程通',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W22
    {
      const errs = [];
      // 非 2xx：cancel body 后返回 {ok:false,error}（不抛）
      const { value: nf, stats } = await withStreamSpy(() => fetchPage(localUrl('/w22-not-found'), { cfg: cfgLocal }));
      if (nf.ok) errs.push('404 应返回 ok=false');
      if (!nf.error || !/404/.test(nf.error)) errs.push(`404 error 文案=${nf.error}`);
      if (stats.streamCancels + stats.readerCancels < 1) errs.push('404 body 未 cancel');
      // 本地分支仍带 minRing=RING_PUBLIC：回环字面量被拒、返回 ok:false 而不是抛；陷阱 0 命中
      const beforeTrap = trapHits;
      const { value: blocked } = await withStreamSpy(() => fetchPage(`http://127.0.0.1:${trapPort}/w22-loopback`, { cfg: cfgLocal }));
      if (blocked.ok) errs.push('127.0.0.1 在 local fetch 下应被拒');
      if (!blocked.error || !blocked.error.includes('受限地址段')) errs.push(`127.0.0.1 error=${blocked.error}`);
      if (trapHits !== beforeTrap) errs.push(`127.0.0.1 陷阱命中 ${trapHits - beforeTrap} 次（应 0）`);
      ok(
        'W22 失败语义：local fetch 非 2xx cancel body 并返回 ok:false/404（不抛），回环地址经 fetchPage 也被 minRing 硬拒（E2E，陷阱 0 命中）',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ 批 3：/api/search 就绪口径 + 设置页 + 描述（W23~W26）
    // W23/W24：buildFastify()+registerRoutes() 在隔离端口起一个 in-process app（参考 accept-outbound L763-770）。
    {
      ensureDirs();
      const appPort = await freePort();
      const app = buildFastify(appPort);
      const base = `http://127.0.0.1:${appPort}`;
      const call = async (method, urlPath, body) => {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${base}${urlPath}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        let json = null;
        try {
          json = await res.json();
        } catch {
          /* 非 JSON 响应按 null 记 */
        }
        return { status: res.status, body: json };
      };
      try {
        registerRoutes(app, { version: '1.17.0-test', startedAt: Date.now(), port: appPort, instanceId: 'web-fetch-local-test' });
        await app.listen({ host: '127.0.0.1', port: appPort });

        // 有代理可判：让 fetchViaProxy 的 true/false 真的来自 resolveProxyRoute（而不是恒 false）
        process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort}`;
        delete process.env.PODCHAT_NO_PROXY;
        delete process.env.PODCHAT_PROXY_DISABLE;

        // ---------------------------------------------------------------- W23
        {
          const errs = [];
          const put = await call('PUT', '/api/search', { enabled: true, fetchMode: 'local', localFetchForceDirect: true });
          if (put.status !== 200 || put.body?.ok !== true) errs.push(`PUT status=${put.status} ok=${put.body?.ok}`);
          const raw = JSON.parse(getSetting('search.config')?.plain ?? '{}');
          if (raw.fetchMode !== 'local' || raw.localFetchForceDirect !== true) {
            errs.push(`落盘 raw=${JSON.stringify([raw.fetchMode, raw.localFetchForceDirect])}`);
          }
          const cur = readSearchConfig();
          if (cur.fetchMode !== 'local' || cur.localFetchForceDirect !== true) {
            errs.push(`落盘 read=${JSON.stringify([cur.fetchMode, cur.localFetchForceDirect])}`);
          }

          const g1 = await call('GET', '/api/search');
          const b1 = g1.body ?? {};
          if (g1.status !== 200) errs.push(`GET status=${g1.status}`);
          if (b1.fetchReady !== true) errs.push(`local 无 Provider fetchReady=${b1.fetchReady}`);
          if (b1.searchReady !== false) errs.push(`local 无 Provider searchReady=${b1.searchReady}`);
          if (b1.ready !== false) errs.push(`ready 应保持原口径 false，得 ${b1.ready}`);
          if (b1.fetchViaProxy !== false) errs.push(`local+forceDirect=true fetchViaProxy=${b1.fetchViaProxy}`);
          if (b1.config?.fetchMode !== 'local' || b1.config?.localFetchForceDirect !== true) {
            errs.push(`GET config=${JSON.stringify([b1.config?.fetchMode, b1.config?.localFetchForceDirect])}`);
          }

          // 取消「强制直连」→ 代理已配，fetchViaProxy 应翻成 true
          const put2 = await call('PUT', '/api/search', { localFetchForceDirect: false });
          if (put2.status !== 200 || put2.body?.config?.localFetchForceDirect !== false) errs.push(`PUT false status=${put2.status}`);
          const g2 = await call('GET', '/api/search');
          const b2 = g2.body ?? {};
          if (b2.fetchViaProxy !== true) errs.push(`local+代理+不强直连 fetchViaProxy=${b2.fetchViaProxy}`);
          if (b2.fetchReady !== true || b2.searchReady !== false) errs.push(`local+代理 ready 口径=${b2.fetchReady}/${b2.searchReady}/${b2.ready}`);
          ok(
            'W23 PUT /api/search 收 fetchMode+localFetchForceDirect 并落盘；local 无 Provider：fetchReady=true / searchReady=false / ready=false；强制直连时 fetchViaProxy=false，取消后=true',
            errs.length === 0,
            errs.join('; '),
          );
        }

        // ---------------------------------------------------------------- W24
        {
          const errs = [];
          const put1 = await call('PUT', '/api/search', { enabled: true, fetchMode: 'api', provider_id: null });
          if (put1.status !== 200) errs.push(`PUT api null status=${put1.status}`);
          const g1 = await call('GET', '/api/search');
          const b1 = g1.body ?? {};
          if (b1.config?.fetchMode !== 'api') errs.push(`config.fetchMode=${b1.config?.fetchMode}`);
          if (b1.searchReady !== false) errs.push(`api 无 Provider searchReady=${b1.searchReady}`);
          if (b1.fetchReady !== false) errs.push(`api 无 Provider fetchReady=${b1.fetchReady}`);
          if (b1.ready !== false) errs.push(`api 无 Provider ready=${b1.ready}`);
          if (b1.fetchViaProxy !== false) errs.push(`api 模式 fetchViaProxy=${b1.fetchViaProxy}`);

          const prov = insertProvider({ label: 'w24 fake', kind: 'openai', base_url: 'http://127.0.0.1:1/v1' });
          const put2 = await call('PUT', '/api/search', { provider_id: prov.id, fetchMode: 'api' });
          if (put2.status !== 200 || put2.body?.config?.provider_id !== prov.id) errs.push(`PUT provider status=${put2.status}`);
          const g2 = await call('GET', '/api/search');
          const b2 = g2.body ?? {};
          if (b2.searchReady !== true) errs.push(`api 有 Provider searchReady=${b2.searchReady}`);
          if (b2.fetchReady !== true) errs.push(`api 有 Provider fetchReady=${b2.fetchReady}`);
          if (b2.ready !== true) errs.push(`api 有 Provider ready=${b2.ready}`);
          if (b2.fetchViaProxy !== false) errs.push(`api 有 Provider fetchViaProxy=${b2.fetchViaProxy}`);
          if (b2.provider?.id !== prov.id) errs.push(`provider=${JSON.stringify(b2.provider)}`);
          ok(
            'W24 切回 fetchMode=api：无 Provider → fetchReady=false / searchReady=false / ready=false；有 Provider → 三个都 true；fetchViaProxy 在 api 模式恒 false',
            errs.length === 0,
            errs.join('; '),
          );
        }
      } finally {
        await app.close().catch(() => undefined);
      }
    }

    // ================================================================ W25
    {
      const errs = [];
      const searchTab = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/SearchTab.tsx'), 'utf8');
      const apiTs = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');
      if (!/save\(\{\s*fetchMode:\s*'api'\s*\}\)/.test(searchTab)) errs.push("SearchTab 缺 save({ fetchMode: 'api' })");
      if (!/save\(\{\s*fetchMode:\s*'local'\s*\}\)/.test(searchTab)) errs.push("SearchTab 缺 save({ fetchMode: 'local' })");
      if ((searchTab.match(/name="fetchMode"/g) ?? []).length < 2) errs.push('SearchTab 缺 fetchMode 两档 radio');
      if (!searchTab.includes('本地抓取强制直连')) errs.push('SearchTab 缺「本地抓取强制直连」文案');
      if (!/save\(\{\s*localFetchForceDirect:\s*e\.target\.checked\s*\}\)/.test(searchTab)) errs.push('SearchTab 勾选未保存 localFetchForceDirect');
      if (!searchTab.includes('经代理抓取时，域名防内网依赖代理侧出站规则，本机仍硬拒显式私网 IP。')) errs.push('SearchTab 缺代理信任警告原文');
      if (!searchTab.includes('data?.fetchViaProxy')) errs.push('SearchTab 警告未接 data.fetchViaProxy');
      if (!searchTab.includes('data?.fetchReady')) errs.push('SearchTab 未显示抓取就绪状态');
      if (!searchTab.includes('data?.searchReady') || searchTab.includes('data?.ready')) errs.push('顶部徽章未改成 searchReady（或仍引用 data.ready）');
      if (!apiTs.includes("fetchMode: 'api' | 'local'") || !apiTs.includes('localFetchForceDirect: boolean')) {
        errs.push('api.ts search 类型缺 fetchMode/localFetchForceDirect');
      }
      if (
        !/searchReady:\s*boolean/.test(apiTs) ||
        !/fetchReady:\s*boolean/.test(apiTs) ||
        !/fetchViaProxy:\s*boolean/.test(apiTs)
      ) {
        errs.push('api.ts search 类型缺 searchReady/fetchReady/fetchViaProxy');
      }
      ok(
        'W25 设置页源码：fetchMode 两档 / 强制直连勾选 / 代理信任警告原文 / 抓取就绪状态齐；api.ts search 类型含两字段与三 ready 字段',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // ================================================================ W26
    {
      const errs = [];
      const wf = WEB_TOOLS.find((t) => t.name === 'web_fetch');
      const desc = wf?.description ?? '';
      if (!desc.includes('正文纯文本') || !desc.includes('6000')) errs.push(`web_fetch 描述未写正文纯文本/6000：${desc.slice(0, 80)}`);
      if (desc.includes('返回 Markdown')) errs.push('web_fetch 描述仍写「返回 Markdown」');
      ok(
        'W26 web_fetch 工具描述：不再承诺 Markdown，改为「返回正文纯文本，最多 6000 字」',
        errs.length === 0,
        errs.join('; '),
      );
    }

    // 清理环境后退出
  } catch (err) {
    console.error('[FATAL]', err);
  } finally {
    await cleanup();
  }

  const pass = results.filter((r) => r.pass).length;
  const total = results.length;
  console.log(`\n摘要：${pass}/${total} 通过`);
  process.exit(pass === total && total === EXPECTED_TOTAL ? 0 : 1);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
