// R3a 出站收口验收（31 项：A1~A7 纯函数与策略 / B1~B14 本地双模代理与防 SSRF / O-KA1 & O-RT1~O-RT3 连接池 Keep-Alive 与 CAS 淘汰 / C1~C6 TypeChecker AST 守卫）
//
// 依据：docs/design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md §5.1（v5.1）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-outbound.mjs
//
// Created by Zhiyu
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `outbound-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

// 隔离后再动态导入服务端模块，确保 dataDir() 绑定到 tmp/
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { keyring } = await import('../apps/server/src/crypto/envelope.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { setSetting } = await import('../apps/server/src/core/repo.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { openai: openaiAdapter, ollama: ollamaAdapter } = await import('../apps/server/src/providers/index.ts');
const { callVision, writeVisionConfig } = await import('../apps/server/src/core/vision.ts');
const { searchWeb, fetchPage } = await import('../apps/server/src/core/websearch.ts');
const { suggestStickerLabel } = await import('../apps/server/src/core/stickersuggest.ts');
const {
  RING_SENSITIVE_LOCAL,
  RING_PRIVATE,
  RING_PUBLIC,
  OutboundError,
  isLoopbackHost,
  classifyAddressRing,
  matchesNoProxy,
  sanitizeUrlForLog,
  sanitizeErrorText,
  extractSafeFailureSummary,
  resolveProxyRoute,
  setOutboundProxyResolver,
  logOutboundStartupStatus,
  TCP_KEEP_ALIVE_OPTS,
  retireOutboundProxyForResponse,
  retireOutboundProxyForError,
  getOutboundProxyAgentStats,
  setOutboundTestHooks,
  resetOutboundAgents,
  outboundFetch,
  outboundText,
} = await import('../apps/server/src/core/outbound.ts');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 纯 JS 自签 X.509 v3 证书生成（零外部 openssl 依赖）

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}
function derSeq(items) {
  return derTag(0x30, items);
}
function derSet(items) {
  return derTag(0x31, items);
}
function derInt(bufOrNum) {
  let buf = typeof bufOrNum === 'number' ? Buffer.from([bufOrNum]) : Buffer.from(bufOrNum);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.subarray(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}
function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const tmp = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      tmp.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}
function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}
function derUtf8(s) {
  return derTag(0x0c, Buffer.from(s, 'utf8'));
}
function derUtcTime(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const s =
    pad(d.getUTCFullYear() % 100) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function toPem(label, der) {
  const b64 = der.toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
}

function generateSelfSignedCert({ cn = 'mock.invalid', dnsNames = [], ipAddrs = [] }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const sha256RsaAlg = derSeq([derOid('1.2.840.113549.1.1.11'), derTag(0x05, Buffer.alloc(0))]);
  const name = derSeq([derSet([derSeq([derOid('2.5.4.3'), derUtf8(cn)])])]);
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 7 * 86400_000);

  const sanItems = [];
  for (const d of dnsNames) sanItems.push(derTag(0x82, Buffer.from(d, 'ascii')));
  for (const ip of ipAddrs) {
    const octets = ip.split('.').map((x) => Number(x));
    if (octets.length === 4) sanItems.push(derTag(0x87, Buffer.from(octets)));
  }
  const basicConstraintsExt = derSeq([
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSeq([derTag(0x01, Buffer.from([0xff]))])),
  ]);
  const sanExt = derSeq([derOid('2.5.29.17'), derTag(0x04, derSeq(sanItems))]);
  const extensions = derTag(0xa3, derSeq([basicConstraintsExt, sanExt]));

  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbs = derSeq([
    derTag(0xa0, derInt(2)), // v3
    derInt(serial),
    sha256RsaAlg,
    name,
    derSeq([derUtcTime(now), derUtcTime(later)]),
    name,
    spki,
    extensions,
  ]);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq([tbs, sha256RsaAlg, derBitString(sig)]);
  return { cert: toPem('CERTIFICATE', certDer), key: keyPem };
}

// ---------------------------------------------------------------- 本机非回环 IPv4 预检

async function findReachableNonLoopbackIpv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('127.') && !info.address.startsWith('169.254.')) {
        candidates.push(info.address);
      }
    }
  }
  for (const ip of candidates) {
    const srv = net.createServer((s) => s.end());
    try {
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, ip, resolve);
      });
      const { port } = srv.address();
      const connected = await new Promise((resolve) => {
        const c = net.connect({ host: ip, port });
        c.setTimeout(800);
        c.once('connect', () => {
          c.destroy();
          resolve(true);
        });
        c.once('error', () => resolve(false));
        c.once('timeout', () => {
          c.destroy();
          resolve(false);
        });
      });
      await new Promise((r) => srv.close(r));
      if (connected) return ip;
    } catch {
      try {
        await new Promise((r) => srv.close(r));
      } catch {
        /* ignore */
      }
    }
  }
  throw new Error('[env] 未找到可直达的本机非回环 IPv4，无法运行非回环代理/直连验收（不跳过算绿）');
}

// ---------------------------------------------------------------- 本地双模 Mock 代理（HTTP absolute-form + HTTPS CONNECT）

function createMockProxy({ routeHost }) {
  const stats = {
    httpCount: 0,
    connectCount: 0,
    total: 0,
    lastProxyAuth: null,
    requests: [],
    mode: 'normal', // 'normal' | '407' | '502' | 'slow-header' | 'slow-body'
    slowDelayMs: 1200,
    upstreamAborts: 0,
  };

  const server = http.createServer((req, res) => {
    stats.httpCount++;
    stats.total++;
    stats.lastProxyAuth = req.headers['proxy-authorization'] ?? null;
    stats.requests.push({ kind: 'http', method: req.method, url: req.url, proxyAuth: stats.lastProxyAuth });

    if (stats.mode === '407') {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="mock"' });
      res.end('proxy auth required');
      return;
    }
    if (stats.mode === '502') {
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    if (stats.mode === 'slow-header') {
      const t = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('late');
        }
      }, stats.slowDelayMs);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (stats.mode === 'slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('chunk1');
      const t = setTimeout(() => {
        if (!res.destroyed) res.end('chunk2');
      }, stats.slowDelayMs);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (stats.mode === 'mid-drop') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '1024' });
      res.write('partial-chunk');
      const t = setTimeout(() => {
        if (!req.socket.destroyed) req.socket.destroy();
      }, 25);
      res.on('close', () => clearTimeout(t));
      return;
    }

    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('bad proxy url');
      return;
    }
    const mapped = routeHost(u.hostname, Number(u.port) || 80, false);
    const fwdHeaders = { ...req.headers };
    delete fwdHeaders['proxy-authorization'];
    delete fwdHeaders['proxy-connection'];

    const upReq = http.request(
      {
        host: mapped.host,
        port: mapped.port,
        method: req.method,
        path: `${u.pathname}${u.search}`,
        headers: fwdHeaders,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, upRes.headers);
        upRes.pipe(res);
      },
    );
    upReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      if (!res.destroyed) res.end('upstream error');
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        stats.upstreamAborts++;
        upReq.destroy();
      }
    });
    req.pipe(upReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    stats.connectCount++;
    stats.total++;
    stats.lastProxyAuth = req.headers['proxy-authorization'] ?? null;
    stats.requests.push({ kind: 'connect', target: req.url, proxyAuth: stats.lastProxyAuth });

    if (stats.mode === '407') {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock"\r\n\r\n');
      clientSocket.end();
      return;
    }
    if (stats.mode === '502') {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
      return;
    }

    const [rawHost, rawPort] = String(req.url ?? '').split(':');
    const mapped = routeHost(rawHost, Number(rawPort) || 443, true);
    const upSock = net.connect(mapped.port, mapped.host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upSock.write(head);
      upSock.pipe(clientSocket);
      clientSocket.pipe(upSock);
    });
    upSock.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.destroy();
      }
    });
    clientSocket.on('error', () => upSock.destroy());
    clientSocket.on('close', () => upSock.destroy());
    upSock.on('close', () => clientSocket.destroy());
  });

  return { server, stats };
}

// ---------------------------------------------------------------- 工具：收集请求 body

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// ---------------------------------------------------------------- 主测试流程

async function main() {
  console.log('\n=== R3a 出站收口验收（31 项）===\n');

  const LAN_IP = await findReachableNonLoopbackIpv4();
  console.log(`[env] 本机非回环 IPv4 = ${LAN_IP}`);

  // ================================================================ A 组（A1~A7）
  console.log('\n--- A 组 · 纯函数与策略单元（A1~A7）---');

  // A1: isLoopbackHost & classifyAddressRing 表驱动
  {
    const urlHost = (raw) => new URL(raw).hostname;
    const ring0Cases = [
      'http://127.0.0.1/',
      'http://127.1/',
      'http://2130706433/',
      'http://localhost/',
      'http://sub.localhost./',
      'http://[::1]/',
      'http://[::ffff:7f00:1]/',
      'http://0.0.0.0/',
      'http://0.1.2.3/',
      'http://255.255.255.255/',
      'http://169.254.169.254/',
      'http://[fe80::1]/',
      'http://100.100.100.200/',
      'http://[::ffff:6464:64c8]/',
    ];
    const ring1Cases = [
      'http://100.64.0.1/',
      'http://10.0.0.5/',
      'http://172.16.5.9/',
      'http://192.168.1.50/',
      'http://[fc00::1]/',
      'http://192.0.0.1/',
      'http://224.0.0.1/',
      'http://[ff02::1]/',
      'http://nas/',
      'http://nas.lan/',
      'http://svc.internal/',
      'http://box.home.arpa/',
      'http://gw.local/',
    ];
    const ring2Cases = [
      'http://8.8.8.8/',
      'http://1.1.1.1/',
      'https://api.openai.com/',
      'https://evil.test/',
      'http://[2606:4700:4700::1111]/',
    ];
    const loopbackYes = ['127.0.0.1', '127.1', '2130706433', 'localhost', 'sub.localhost.', '[::1]', '[::ffff:7f00:1]'].map((h) =>
      urlHost(`http://${h}/`),
    );
    const loopbackNo = ['192.168.1.1', '10.0.0.1', '169.254.169.254', '100.100.100.200', '8.8.8.8', 'example.com'].map((h) =>
      urlHost(`http://${h}/`),
    );

    const bad = [];
    for (const u of ring0Cases) {
      const r = classifyAddressRing(urlHost(u));
      if (r !== RING_SENSITIVE_LOCAL) bad.push(`ring0:${u}=${r}`);
    }
    for (const u of ring1Cases) {
      const r = classifyAddressRing(urlHost(u));
      if (r !== RING_PRIVATE) bad.push(`ring1:${u}=${r}`);
    }
    for (const u of ring2Cases) {
      const r = classifyAddressRing(urlHost(u));
      if (r !== RING_PUBLIC) bad.push(`ring2:${u}=${r}`);
    }
    for (const h of loopbackYes) {
      if (!isLoopbackHost(h)) bad.push(`lbYes:${h}`);
    }
    for (const h of loopbackNo) {
      if (isLoopbackHost(h)) bad.push(`lbNo:${h}`);
    }
    ok('A1 isLoopbackHost & classifyAddressRing 三环表驱动', bad.length === 0, bad.join('; '));
  }

  // A2: matchesNoProxy 表驱动
  {
    const checks = [
      [matchesNoProxy(new URL('https://any.example.com/'), '*'), true, '*'],
      [matchesNoProxy(new URL('https://api.example.com/'), 'api.example.com'), true, 'exact'],
      [matchesNoProxy(new URL('https://sub.example.com/'), '.example.com'), true, 'leading dot sub'],
      [matchesNoProxy(new URL('https://example.com/'), '.example.com'), true, 'leading dot apex'],
      [matchesNoProxy(new URL('https://evil-example.com/'), '.example.com'), false, 'negative boundary'],
      [matchesNoProxy(new URL('https://evil-example.com/'), 'example.com'), false, 'negative boundary bare'],
      [matchesNoProxy(new URL('https://api.example.com:443/'), 'api.example.com:443'), true, 'default https port'],
      [matchesNoProxy(new URL('http://api.example.com/'), 'api.example.com:80'), true, 'default http port'],
      [matchesNoProxy(new URL('https://api.example.com:8443/'), 'api.example.com:443'), false, 'port mismatch'],
      [matchesNoProxy(new URL('http://192.168.42.7:8080/'), '192.168.0.0/16'), true, 'ipv4 cidr hit'],
      [matchesNoProxy(new URL('http://192.169.1.1/'), '192.168.0.0/16'), false, 'ipv4 cidr miss'],
      [matchesNoProxy(new URL('http://[2001:db8::1]/'), '2001:db8::/32'), false, 'ipv6 cidr conservative false'],
    ];
    const bad = checks.filter(([got, want]) => got !== want).map(([, , lbl]) => lbl);
    ok('A2 matchesNoProxy 表驱动（含 IPv4 CIDR、负边界与 IPv6 保守不命中）', bad.length === 0, bad.join('; '));
  }

  // A3: 5 层状态机与 Resolver 三态
  {
    const errs = [];
    try {
      // 回环压过自定义代理
      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: 'http://127.0.0.1:9999' }));
      const rLb = resolveProxyRoute('http://127.0.0.1:8080/v1', { purpose: 'llm_stream' }, {});
      if (rLb.mode !== 'direct' || rLb.reason !== 'loopback') errs.push(`loopback=${JSON.stringify(rLb)}`);

      // PODCHAT_PROXY_DISABLE=yes 在 PODCHAT_PROXY=socks5://bad 下短路直连不抛
      const rDis = resolveProxyRoute(
        'https://api.example.com/v1',
        { purpose: 'llm_stream' },
        { PODCHAT_PROXY_DISABLE: 'yes', PODCHAT_PROXY: 'socks5://bad:1080' },
      );
      if (rDis.mode !== 'direct' || rDis.reason !== 'proxy_disabled') errs.push(`disable=${JSON.stringify(rDis)}`);

      // Resolver direct
      setOutboundProxyResolver(() => ({ action: 'direct' }));
      const rDir = resolveProxyRoute('https://api.example.com/v1', { purpose: 'llm_stream' }, { PODCHAT_PROXY: 'http://127.0.0.1:7890' });
      if (rDir.mode !== 'direct' || rDir.reason !== 'custom_direct') errs.push(`resDirect=${JSON.stringify(rDir)}`);

      // Resolver proxy(inherit / clear / replace)
      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: 'http://127.0.0.1:7891', noProxyMode: 'inherit' }));
      const rPInh = resolveProxyRoute(
        'https://skip.example.com/v1',
        { purpose: 'llm_stream' },
        { PODCHAT_NO_PROXY: 'skip.example.com' },
      );
      if (rPInh.mode !== 'direct' || rPInh.reason !== 'no_proxy') errs.push(`resInherit=${JSON.stringify(rPInh)}`);

      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: 'http://127.0.0.1:7891', noProxyMode: 'clear' }));
      const rPClr = resolveProxyRoute(
        'https://skip.example.com/v1',
        { purpose: 'llm_stream' },
        { PODCHAT_NO_PROXY: 'skip.example.com' },
      );
      if (rPClr.mode !== 'proxy' || rPClr.reason !== 'custom_proxy') errs.push(`resClear=${JSON.stringify(rPClr)}`);

      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: 'http://127.0.0.1:7891', noProxyMode: 'replace', noProxy: 'only.example.com' }));
      const rPRep1 = resolveProxyRoute('https://only.example.com/v1', { purpose: 'llm_stream' }, {});
      const rPRep2 = resolveProxyRoute('https://other.example.com/v1', { purpose: 'llm_stream' }, { PODCHAT_NO_PROXY: 'other.example.com' });
      if (rPRep1.mode !== 'direct' || rPRep2.mode !== 'proxy') errs.push(`resReplace=${JSON.stringify([rPRep1, rPRep2])}`);

      // Resolver inherit -> 落到 Layer 5
      setOutboundProxyResolver(() => ({ action: 'inherit' }));
      const rInh = resolveProxyRoute('https://api.example.com/v1', { purpose: 'llm_stream' }, { PODCHAT_PROXY: 'http://127.0.0.1:7892' });
      if (rInh.mode !== 'proxy' || rInh.reason !== 'env_proxy') errs.push(`inherit=${JSON.stringify(rInh)}`);

      // Resolver 抛错返 RESOLVER_ERROR 不降级
      setOutboundProxyResolver(() => {
        throw new Error('boom secret=sk-test1234');
      });
      let resErrCode = '';
      try {
        resolveProxyRoute('https://api.example.com/v1', { purpose: 'llm_stream' }, {});
      } catch (e) {
        if (e instanceof OutboundError && e.retryable === false) resErrCode = e.code;
      }
      if (resErrCode !== 'RESOLVER_ERROR') errs.push(`resThrow=${resErrCode}`);

      // Ollama 默认直连但可被 Resolver 显式 proxy 覆写
      setOutboundProxyResolver(null);
      const rOllDef = resolveProxyRoute(
        'http://192.168.1.10:11434/api/chat',
        { purpose: 'llm_stream', providerKind: 'ollama' },
        { PODCHAT_PROXY: 'http://127.0.0.1:7890' },
      );
      if (rOllDef.mode !== 'direct' || rOllDef.reason !== 'ollama_default') errs.push(`ollamaDef=${JSON.stringify(rOllDef)}`);
      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: 'http://127.0.0.1:7899' }));
      const rOllOv = resolveProxyRoute(
        'http://192.168.1.10:11434/api/chat',
        { purpose: 'llm_stream', providerKind: 'ollama' },
        {},
      );
      if (rOllOv.mode !== 'proxy' || rOllOv.reason !== 'custom_proxy') errs.push(`ollamaOv=${JSON.stringify(rOllOv)}`);
    } finally {
      setOutboundProxyResolver(null);
    }
    ok('A3 5 层状态机与 Resolver 三态（含 DISABLE 短路与 Ollama 覆写）', errs.length === 0, errs.join('; '));
  }

  // A4: 协议白名单与入口拦截
  {
    const bad = [];
    const expectErr = (label, fn, wantCode) => {
      try {
        fn();
        bad.push(`${label}:no-throw`);
      } catch (e) {
        if (!(e instanceof OutboundError) || e.code !== wantCode || e.retryable !== false) {
          bad.push(`${label}:got=${e?.code}/${e?.retryable}`);
        }
      }
    };
    for (const p of ['socks5://127.0.0.1:1080', 'socks5h://127.0.0.1:1080', 'socks4://127.0.0.1:1080', 'socks://127.0.0.1:1080']) {
      expectErr(p, () => resolveProxyRoute('https://api.example.com/', { purpose: 'llm_stream' }, { PODCHAT_PROXY: p }), 'UNSUPPORTED_PROXY_PROTOCOL');
    }
    for (const p of ['localhost:7890', 'http://[bad', '://missing']) {
      expectErr(p, () => resolveProxyRoute('https://api.example.com/', { purpose: 'llm_stream' }, { PODCHAT_PROXY: p }), 'INVALID_PROXY_URL');
    }
    expectErr(
      'userinfo-target',
      () => resolveProxyRoute('https://user:pass@api.example.com/v1', { purpose: 'llm_stream' }, {}),
      'URL_USERINFO_FORBIDDEN',
    );
    ok('A4 协议白名单与入口拦截（socks*/无协议/畸形/userinfo 均 retryable:false）', bad.length === 0, bad.join('; '));
  }

  // A5: 零配置 0 回归策略与启动迁移 WARN
  {
    const fakeEnv = {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
    };
    const r = resolveProxyRoute('https://api.example.com/v1', { purpose: 'llm_stream' }, fakeEnv);
    const st = logOutboundStartupStatus(fakeEnv);
    const pass =
      r.mode === 'direct' &&
      r.reason === 'none' &&
      st.mode === 'direct' &&
      st.warnings.length >= 1 &&
      st.warnings.some((w) => w.includes('PODCHAT_PROXY'));
    ok('A5 零配置 0 回归策略与启动迁移 WARN', pass, JSON.stringify({ r, st }));
  }

  // A6: 脱敏纯函数
  {
    const errs = [];
    const u1 = sanitizeUrlForLog('https://alice:s3cr3t@api.example.com/v1/key/sk-proj-99998888/chat?token=abc#frag', ['sk-proj-99998888']);
    if (u1.includes('alice') || u1.includes('s3cr3t') || u1.includes('token') || u1.includes('frag') || u1.includes('sk-proj-99998888')) {
      errs.push(`u1=${u1}`);
    }
    if (sanitizeUrlForLog('not a url') !== '<invalid-url>') errs.push('invalid-url');

    const rawSecret = 'myS3cr3t@Pass!';
    const encSecret = encodeURIComponent(rawSecret);
    const cleaned = sanitizeErrorText(
      `fail http://u:${encSecret}@p.local Bearer tok_abcdef123456 ${rawSecret} short=ab`,
      [rawSecret, '', 'ab', 'xyz'],
    );
    if (cleaned.includes(rawSecret) || cleaned.includes(encSecret) || cleaned.includes('tok_abcdef123456') || !cleaned.includes('short=ab')) {
      errs.push(`cleaned=${cleaned}`);
    }

    // 递归 cause & AggregateError & PODCHAT_SSRF_BLOCKED & 无 cause/input
    const ssrfLeaf = Object.assign(new Error('blocked http://u:secretpass@127.0.0.1'), { code: 'PODCHAT_SSRF_BLOCKED' });
    const agg = new AggregateError([new Error('inner'), ssrfLeaf], 'outer');
    const wrapped = new Error('top', { cause: agg });
    const sum = extractSafeFailureSummary(wrapped, ['secretpass'], false);
    const outErr = new OutboundError(sum.code, sum.message, { retryable: sum.retryable });
    if (
      sum.code !== 'REDIRECT_TO_LOCAL_BLOCKED' ||
      sum.retryable !== false ||
      sum.message.includes('secretpass') ||
      'cause' in outErr && outErr.cause !== undefined ||
      'input' in outErr
    ) {
      errs.push(`ssrfSum=${JSON.stringify(sum)}`);
    }
    ok('A6 脱敏纯函数（sanitizeUrlForLog / sanitizeErrorText / extractSafeFailureSummary）', errs.length === 0, errs.join('; '));
  }

  // A7: 重定向规则单元（用本地轻量 HTTP 服务实测 3xx 全分支）
  {
    const a7HeadersSeen = [];
    const a7BodiesSeen = [];
    const a7MethodsSeen = [];
    let a7SrvA;
    let a7SrvB;
    try {
      const portA = await freePort(15410);
      const portB = await freePort(15411);
      a7SrvA = http.createServer(async (req, res) => {
        const body = await readBody(req);
        a7MethodsSeen.push(`A:${req.method}:${req.url}`);
        a7BodiesSeen.push(`A:${body}`);
        if (req.url === '/no-loc') {
          res.writeHead(302);
          res.end('no loc');
          return;
        }
        if (req.url === '/to-b-302') {
          res.writeHead(302, { Location: `http://127.0.0.1:${portB}/land` });
          res.end();
          return;
        }
        if (req.url === '/to-b-307') {
          res.writeHead(307, { Location: `http://127.0.0.1:${portB}/land` });
          res.end();
          return;
        }
        if (req.url === '/loop') {
          res.writeHead(302, { Location: `http://127.0.0.1:${portA}/loop` });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('okA');
      });
      a7SrvB = http.createServer(async (req, res) => {
        const body = await readBody(req);
        a7HeadersSeen.push(req.headers);
        a7MethodsSeen.push(`B:${req.method}:${req.url}`);
        a7BodiesSeen.push(`B:${body}`);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`okB:${req.method}:${body}`);
      });
      await new Promise((r) => a7SrvA.listen(portA, '127.0.0.1', r));
      await new Promise((r) => a7SrvB.listen(portB, '127.0.0.1', r));

      const errs = [];
      // 3xx 无 Location 原样返回
      const rNoLoc = await outboundFetch(`http://127.0.0.1:${portA}/no-loc`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      if (rNoLoc.status !== 302) errs.push(`noLoc=${rNoLoc.status}`);
      await rNoLoc.text();

      // llm_stream 遇 302 抛 REDIRECT_NOT_FOLLOWED
      let code302 = '';
      try {
        await outboundFetch(`http://127.0.0.1:${portA}/to-b-302`, { method: 'POST', body: '{}' }, { purpose: 'llm_stream', timeoutMs: 5000 });
      } catch (e) {
        code302 = e?.code ?? '';
      }
      if (code302 !== 'REDIRECT_NOT_FOLLOWED') errs.push(`llm302=${code302}`);

      // web_fetch 302 POST->GET + 跨 origin 严格头白名单
      const r302 = await outboundText(
        `http://127.0.0.1:${portA}/to-b-302`,
        {
          method: 'POST',
          body: 'hello-post',
          headers: {
            Authorization: 'Bearer secret-xyz',
            Cookie: 'sid=123',
            'X-Goog-Api-Key': 'gkey',
            'OpenAI-Organization': 'org-1',
            'Ocp-Apim-Subscription-Key': 'azkey',
            'X-Custom-Secret': 'cust',
            Accept: 'text/plain',
            'Content-Type': 'text/plain',
          },
        },
        { purpose: 'web_fetch', timeoutMs: 5000 },
      );
      const h302 = a7HeadersSeen[a7HeadersSeen.length - 1] ?? {};
      if (
        r302.text !== 'okB:GET:' ||
        h302['authorization'] ||
        h302['cookie'] ||
        h302['x-goog-api-key'] ||
        h302['openai-organization'] ||
        h302['ocp-apim-subscription-key'] ||
        h302['x-custom-secret'] ||
        h302['accept'] !== 'text/plain'
      ) {
        errs.push(`302=${r302.text} h=${JSON.stringify(h302)}`);
      }

      // web_fetch 307 保留方法、可重放 body 与 content-type，仍剥离跨 origin 敏感头
      const r307 = await outboundText(
        `http://127.0.0.1:${portA}/to-b-307`,
        {
          method: 'POST',
          body: 'replay-body',
          headers: {
            Authorization: 'Bearer secret-xyz',
            'X-Custom-Secret': 'cust',
            'Content-Type': 'application/json',
          },
        },
        { purpose: 'web_fetch', timeoutMs: 5000 },
      );
      const h307 = a7HeadersSeen[a7HeadersSeen.length - 1] ?? {};
      if (r307.text !== 'okB:POST:replay-body' || h307['authorization'] || h307['x-custom-secret'] || h307['content-type'] !== 'application/json') {
        errs.push(`307=${r307.text} h=${JSON.stringify(h307)}`);
      }

      // 超 5 跳抛 TOO_MANY_REDIRECTS
      let codeLoop = '';
      try {
        await outboundFetch(`http://127.0.0.1:${portA}/loop`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      } catch (e) {
        codeLoop = e?.code ?? '';
      }
      if (codeLoop !== 'TOO_MANY_REDIRECTS') errs.push(`loop=${codeLoop}`);

      ok('A7 重定向规则单元（无 Location / 302 降级与剥头 / 307 留 body / 5 跳上限）', errs.length === 0, errs.join('; '));
    } finally {
      await new Promise((r) => a7SrvA?.close(r) ?? r());
      await new Promise((r) => a7SrvB?.close(r) ?? r());
    }
  }

  // ================================================================ B 组基础设施初始化
  console.log('\n--- B 组 · 本地 Mock 代理与双侧端到端（B1~B14）---');

  ensureDirs();
  migrate();
  await setPassphrase('test-pass-outbound');

  const appPort = await freePort(15420);
  const app = buildFastify(appPort);
  registerRoutes(app, { version: '1.11.0-test', startedAt: Date.now(), port: appPort, instanceId: 'outbound-test' });
  await app.listen({ host: '127.0.0.1', port: appPort });
  const APP_BASE = `http://127.0.0.1:${appPort}`;

  // 本地模拟目标服务（HTTP 绑定 127.0.0.1、HTTP 绑定 LAN_IP、HTTPS 绑定 127.0.0.1、HTTPS 绑定 LAN_IP）
  const certBundle = generateSelfSignedCert({
    cn: 'api.mock.invalid',
    dnsNames: ['api.mock.invalid', 'a.mock.invalid', 'b.mock.invalid', 'nas.lan', 'nas', 'evil.test', 'localhost'],
    ipAddrs: ['127.0.0.1', LAN_IP],
  });

  const targetLog = [];
  const targetStats = { httpHits: 0, httpsHits: 0, lanHits: 0, lanHttpsHits: 0, loopbackHits: 0 };
  let slowMode = 'none'; // 'none' | 'slow-header' | 'slow-body' | 'slow-stream'
  let redirectTargetUrl = '';

  const handleMockTarget = (tag) => async (req, res) => {
    const body = await readBody(req);
    targetLog.push({ tag, method: req.method, url: req.url, headers: { ...req.headers }, body });
    if (tag === 'http') targetStats.httpHits++;
    if (tag === 'https') targetStats.httpsHits++;
    if (tag === 'lan') targetStats.lanHits++;
    if (tag === 'lan-https') targetStats.lanHttpsHits++;
    if (tag === 'loopback') targetStats.loopbackHits++;

    if (req.url === '/slow-header') {
      const t = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200);
          res.end('late-header');
        }
      }, 1500);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (req.url === '/slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('part1');
      const t = setTimeout(() => {
        if (!res.destroyed) res.end('part2');
      }, 1500);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (req.url === '/slow-lan-final') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('lan-chunk-1:');
      await sleep(180);
      if (!res.destroyed) {
        res.write('lan-chunk-2');
        res.end();
      }
      return;
    }
    if (req.url === '/slow-stream-b14') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('b14-start:');
      await sleep(300);
      if (!res.destroyed) {
        res.write('b14-end');
        res.end();
      }
      return;
    }
    if (req.url === '/rt3-slow-chunks') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('chunk-1:');
      await sleep(200);
      if (!res.destroyed) res.write('chunk-2:');
      await sleep(200);
      if (!res.destroyed) {
        res.write('chunk-3');
        res.end();
      }
      return;
    }
    if (req.url?.startsWith('/redir/302')) {
      res.writeHead(302, { Location: redirectTargetUrl });
      res.end();
      return;
    }
    if (req.url?.startsWith('/redir/307')) {
      res.writeHead(307, { Location: redirectTargetUrl });
      res.end();
      return;
    }
    if (req.url?.startsWith('/redir/308')) {
      res.writeHead(308, { Location: redirectTargetUrl });
      res.end();
      return;
    }
    if (req.url === '/echo-error') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream failed with Bearer sk-leak-99887766 and https://u:pwSecret99@host/path' }));
      return;
    }

    // OpenAI / Vision / Models / Ollama / WebSearch mock endpoints
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body || '{}');
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello-outbound' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        // Vision / Sticker suggest
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '可爱猫猫表情' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      }
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-gpt-1' }, { id: 'mock-gpt-2' }] }));
      return;
    }
    if (req.url === '/v1/tools/search' || req.url === '/tools/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ title: 'PodChat Doc', url: 'https://podchat.invalid/doc', snippet: 'ok' }] }));
      return;
    }
    if (req.url === '/v1/tools/fetch' || req.url === '/tools/fetch') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ title: 'Fetched Page', content: 'page-body-ok' }));
      return;
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ message: { content: 'ollama-hi' }, done: false })}\n`);
      res.write(`${JSON.stringify({ message: { content: '' }, done: true, prompt_eval_count: 4, eval_count: 2 })}\n`);
      res.end();
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:7b' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, tag, url: req.url, headers: req.headers }));
  };

  const httpTargetPort = await freePort(15430);
  const httpsTargetPort = await freePort(15431);
  const lanHttpPort = await freePort(15432);
  const lanHttpsPort = await freePort(15433);
  const loopbackTrapPort = await freePort(15434);
  const proxyPort1 = await freePort(15435);
  const proxyPort2 = await freePort(15436);
  const deadProxyPort = await freePort(15437); // 不监听，保证 ECONNREFUSED

  const httpTargetSrv = http.createServer(handleMockTarget('http'));
  const httpsTargetSrv = https.createServer({ cert: certBundle.cert, key: certBundle.key }, handleMockTarget('https'));
  const lanHttpSrv = http.createServer(handleMockTarget('lan'));
  const lanHttpsSrv = https.createServer({ cert: certBundle.cert, key: certBundle.key }, handleMockTarget('lan-https'));
  const loopbackTrapSrv = http.createServer(handleMockTarget('loopback'));

  await Promise.all([
    new Promise((r) => httpTargetSrv.listen(httpTargetPort, '127.0.0.1', r)),
    new Promise((r) => httpsTargetSrv.listen(httpsTargetPort, '127.0.0.1', r)),
    new Promise((r) => lanHttpSrv.listen(lanHttpPort, LAN_IP, r)),
    new Promise((r) => lanHttpsSrv.listen(lanHttpsPort, LAN_IP, r)),
    new Promise((r) => loopbackTrapSrv.listen(loopbackTrapPort, '127.0.0.1', r)),
  ]);

  const routeHost = (hostname, port, isTls) => {
    if (hostname.endsWith('.invalid')) {
      return { host: '127.0.0.1', port: isTls ? httpsTargetPort : httpTargetPort };
    }
    return { host: hostname, port };
  };
  const proxy1 = createMockProxy({ routeHost });
  const proxy2 = createMockProxy({ routeHost });
  await Promise.all([
    new Promise((r) => proxy1.server.listen(proxyPort1, '127.0.0.1', r)),
    new Promise((r) => proxy2.server.listen(proxyPort2, '127.0.0.1', r)),
  ]);

  const savedEnv = {
    PODCHAT_PROXY: process.env.PODCHAT_PROXY,
    PODCHAT_NO_PROXY: process.env.PODCHAT_NO_PROXY,
    PODCHAT_PROXY_DISABLE: process.env.PODCHAT_PROXY_DISABLE,
  };
  const restoreProxyEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  // 写入一个 1x1 PNG blob 供 Vision 与 Sticker 测试使用
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  );
  const testBlobHash = writeBlob(TINY_PNG, '.png');

  try {
    process.env.PODCHAT_PROXY = `http://proxyuser:proxypass@127.0.0.1:${proxyPort1}`;
    delete process.env.PODCHAT_NO_PROXY;
    delete process.env.PODCHAT_PROXY_DISABLE;
    setOutboundTestHooks({ proxyRequestTls: { ca: certBundle.cert } });

    const createProviderApi = async ({ label, kind, base_url, api_key }) => {
      const r = await fetch(`${APP_BASE}/api/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, kind, base_url, api_key }),
      });
      const j = await r.json();
      if (r.status !== 200 && r.status !== 201) throw new Error(`createProvider ${label} failed: ${r.status} ${JSON.stringify(j)}`);
      return j.id ?? j.provider?.id;
    };

    // B1: openai.stream（HTTP absolute-form + HTTPS CONNECT 双形态）
    {
      const pHttpBefore = proxy1.stats.httpCount;
      const pConnBefore = proxy1.stats.connectCount;
      let textHttp = '';
      for await (const c of openaiAdapter.stream(
        { model: 'mock-gpt-1', messages: [{ role: 'user', content: 'hi' }] },
        { id: 'p-b1-http', kind: 'openai-compat', baseUrl: 'http://api.mock.invalid', apiKey: 'sk-b1-http', extra: {} },
      )) {
        if (c.delta) textHttp += c.delta;
      }
      const reqHttp = targetLog[targetLog.length - 1];

      let textHttps = '';
      for await (const c of openaiAdapter.stream(
        { model: 'mock-gpt-1', messages: [{ role: 'user', content: 'hi' }] },
        { id: 'p-b1-https', kind: 'openai-compat', baseUrl: 'https://api.mock.invalid', apiKey: 'sk-b1-https', extra: {} },
      )) {
        if (c.delta) textHttps += c.delta;
      }
      const reqHttps = targetLog[targetLog.length - 1];

      const pass =
        textHttp === 'hello-outbound' &&
        textHttps === 'hello-outbound' &&
        proxy1.stats.httpCount === pHttpBefore + 1 &&
        proxy1.stats.connectCount === pConnBefore + 1 &&
        reqHttp.headers['authorization'] === 'Bearer sk-b1-http' &&
        !reqHttp.headers['proxy-authorization'] &&
        reqHttps.headers['authorization'] === 'Bearer sk-b1-https' &&
        !reqHttps.headers['proxy-authorization'] &&
        Boolean(proxy1.stats.lastProxyAuth);
      ok('B1 openai.stream（HTTP absolute-form + HTTPS CONNECT 双形态穿透，目标无 Proxy-Authorization）', pass);
    }

    // B2: openai.listModels
    {
      const pBefore = proxy1.stats.total;
      const models = await openaiAdapter.listModels({
        id: 'p-b2',
        kind: 'openai-compat',
        baseUrl: 'http://api.mock.invalid',
        apiKey: 'sk-b2',
        extra: {},
      });
      const last = targetLog[targetLog.length - 1];
      const pass =
        proxy1.stats.total === pBefore + 1 &&
        models.includes('mock-gpt-1') &&
        last.url === '/v1/models' &&
        last.headers['authorization'] === 'Bearer sk-b2' &&
        !last.headers['proxy-authorization'];
      ok('B2 openai.listModels 经代理穿透', pass, JSON.stringify(models));
    }

    // B3: vision.callVision
    let visionProvId = '';
    {
      visionProvId = await createProviderApi({
        label: 'Mock Vision',
        kind: 'openai-compat',
        base_url: 'http://api.mock.invalid',
        api_key: 'sk-b3-vision',
      });
      writeVisionConfig({ provider_id: visionProvId, model_id: 'mock-gpt-1', mode: 'vlm', maxTokens: 100 });
      const pBefore = proxy1.stats.total;
      const vr = await callVision(testBlobHash, { force: true });
      const last = targetLog[targetLog.length - 1];
      const pass =
        vr.ok &&
        vr.text.includes('可爱猫猫') &&
        proxy1.stats.total === pBefore + 1 &&
        last.headers['authorization'] === 'Bearer sk-b3-vision' &&
        !last.headers['proxy-authorization'];
      ok('B3 vision.callVision 经代理穿透', pass, JSON.stringify(vr));
    }

    // B4: websearch.searchWeb
    const searchProvId = await createProviderApi({
      label: 'Mock Search',
      kind: 'openai-compat',
      base_url: 'http://api.mock.invalid',
      api_key: 'sk-b4-search',
    });
    {
      const searchCfg = {
        enabled: true,
        provider_id: searchProvId,
        maxResults: 5,
        needContent: false,
        maxCallsPerTurn: 3,
        timeoutMs: 5000,
      };
      const pBefore = proxy1.stats.total;
      const sr = await searchWeb('podchat', { cfg: searchCfg });
      const last = targetLog[targetLog.length - 1];
      const pass =
        sr.ok &&
        sr.results?.length === 1 &&
        proxy1.stats.total === pBefore + 1 &&
        last.url === '/v1/tools/search' &&
        last.headers['authorization'] === 'Bearer sk-b4-search' &&
        !last.headers['proxy-authorization'];
      ok('B4 websearch.searchWeb 经代理穿透', pass);
    }

    // B5: websearch.fetchPage
    {
      const searchCfg = {
        enabled: true,
        provider_id: searchProvId,
        maxResults: 5,
        needContent: false,
        maxCallsPerTurn: 3,
        timeoutMs: 5000,
      };
      const pBefore = proxy1.stats.total;
      const fr = await fetchPage('https://example.org/a', { cfg: searchCfg });
      const last = targetLog[targetLog.length - 1];
      const pass =
        fr.ok &&
        fr.content === 'page-body-ok' &&
        proxy1.stats.total === pBefore + 1 &&
        last.url === '/v1/tools/fetch' &&
        last.headers['authorization'] === 'Bearer sk-b4-search' &&
        !last.headers['proxy-authorization'];
      ok('B5 websearch.fetchPage 经代理穿透', pass);
    }

    // B6: 间接调用方 POST /api/providers/:id/test + GET /api/providers/:id/models
    {
      const pBefore = proxy1.stats.total;
      const rTest = await fetch(`${APP_BASE}/api/providers/${visionProvId}/test`, { method: 'POST' });
      const bTest = await rTest.json();
      const rModels = await fetch(`${APP_BASE}/api/providers/${visionProvId}/models?refresh=1`);
      const bModels = await rModels.json();
      const pass =
        rTest.status === 200 &&
        bTest.ok === true &&
        rModels.status === 200 &&
        Array.isArray(bModels.models) &&
        bModels.models.includes('mock-gpt-1') &&
        proxy1.stats.total >= pBefore + 2;
      ok('B6 间接调用方 POST /api/providers/:id/test + GET /api/providers/:id/models 穿透代理', pass);
    }

    // B7: suggestStickerLabel 经代理穿透
    {
      const pBefore = proxy1.stats.total;
      const sr = await suggestStickerLabel(testBlobHash);
      const pass = sr.ok && sr.label.length > 0 && proxy1.stats.total === pBefore + 1;
      ok('B7 suggestStickerLabel 经代理穿透', pass, JSON.stringify(sr));
    }

    // B8: Ollama 默认直连（指向本机非回环 IPv4 + 开启代理）
    {
      const lanBase = `http://${LAN_IP}:${lanHttpPort}`;
      const ollProvId = await createProviderApi({
        label: 'LAN Ollama',
        kind: 'ollama',
        base_url: lanBase,
      });
      const pBefore = proxy1.stats.total;
      const lanBefore = targetStats.lanHits;
      let oText = '';
      for await (const c of ollamaAdapter.stream(
        { model: 'qwen2.5:7b', messages: [{ role: 'user', content: 'yo' }] },
        { id: ollProvId, kind: 'ollama', baseUrl: lanBase, apiKey: null, extra: {} },
      )) {
        if (c.delta) oText += c.delta;
      }
      const oModels = await ollamaAdapter.listModels({ id: ollProvId, kind: 'ollama', baseUrl: lanBase, apiKey: null, extra: {} });
      const rStat = await fetch(`${APP_BASE}/api/ollama/status`);
      const bStat = await rStat.json();
      const pass =
        oText === 'ollama-hi' &&
        oModels.includes('qwen2.5:7b') &&
        rStat.status === 200 &&
        bStat.ok === true &&
        proxy1.stats.total === pBefore &&
        targetStats.lanHits === lanBefore + 3;
      ok('B8 Ollama 默认直连（stream + listModels + /api/ollama/status：代理 0 / 非回环目标 3）', pass, JSON.stringify({ proxyDelta: proxy1.stats.total - pBefore, lanDelta: targetStats.lanHits - lanBefore }));
    }

    // B9: 独立子进程环境代理对照正控（先裸 npm undici.fetch 命中代理 >= 1，再 outboundFetch 代理新增 0 / 目标 1）
    {
      const pBefore = proxy1.stats.total;
      const lanBefore = targetStats.lanHits;
      const outboundUrl = pathToFileURL(path.join(ROOT, 'apps', 'server', 'src', 'core', 'outbound.ts')).href;
      const childScript = `
        import { fetch as undiciFetch } from 'undici';
        import { outboundText } from ${JSON.stringify(outboundUrl)};
        const url = process.env.B9_TARGET_URL;
        const r1 = await undiciFetch(url);
        const t1 = await r1.text();
        const r2 = await outboundText(url, { method: 'GET' }, { purpose: 'health', timeoutMs: 5000 });
        console.log(JSON.stringify({ s1: r1.status, l1: t1.length, s2: r2.status, l2: r2.text.length }));
      `;
      const childPath = path.join(DATA, 'b9-child.mjs');
      fs.writeFileSync(childPath, childScript, 'utf8');
      const childRes = await new Promise((resolve) => {
        const proxyUrl = `http://127.0.0.1:${proxyPort1}`;
        const childEnv = {
          ...process.env,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: proxyUrl,
          HTTPS_PROXY: proxyUrl,
          ALL_PROXY: proxyUrl,
          B9_TARGET_URL: `http://${LAN_IP}:${lanHttpPort}/b9-probe`,
        };
        delete childEnv.PODCHAT_PROXY;
        delete childEnv.PODCHAT_NO_PROXY;
        delete childEnv.PODCHAT_PROXY_DISABLE;
        const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), childPath], {
          cwd: ROOT,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d.toString()));
        child.stderr.on('data', (d) => (err += d.toString()));
        child.on('exit', (code) => resolve({ code, out, err }));
      });
      const proxyDelta = proxy1.stats.total - pBefore;
      const lanDelta = targetStats.lanHits - lanBefore;
      // 裸 undici.fetch 命中代理 1 次（转发到 LAN 目标，lan+1，proxy+1）；outboundFetch 走直连（proxy+0，lan+1）
      // 因此 proxyDelta 必须 === 1（证明前置对照真实走代理且被测路径新增 0），lanDelta === 2
      const pass = childRes.code === 0 && proxyDelta === 1 && lanDelta === 2;
      ok(
        'B9 独立子进程 NODE_USE_ENV_PROXY 对照（裸 npm undici.fetch 走代理 1 次 / outboundFetch 直连新增代理 0）',
        pass,
        `code=${childRes.code} proxyDelta=${proxyDelta} lanDelta=${lanDelta} ${childRes.err.slice(0, 120)}`,
      );
    }

    // B10: 死代理（含编码凭据）+ 407/502 变体 -> PROXY_CONNECT_FAILED，目标=0，零凭据泄露
    {
      const errs = [];
      const lanBefore = targetStats.lanHits;
      const secretRaw = 's3cr3t@pw';
      const secretEnc = 's3cr3t%40pw';

      // 死代理 ECONNREFUSED
      process.env.PODCHAT_PROXY = `http://alice:${secretEnc}@127.0.0.1:${deadProxyPort}`;
      await resetOutboundAgents();
      try {
        await outboundFetch(`http://${LAN_IP}:${lanHttpPort}/should-not-hit`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 3000 });
        errs.push('dead-no-throw');
      } catch (e) {
        const serialized = JSON.stringify({ code: e?.code, msg: e?.message, keys: Object.keys(e ?? {}), cause: e?.cause, input: e?.input });
        if (
          !(e instanceof OutboundError) ||
          e.code !== 'PROXY_CONNECT_FAILED' ||
          serialized.includes(secretRaw) ||
          serialized.includes(secretEnc) ||
          e.cause !== undefined ||
          'input' in e
        ) {
          errs.push(`dead=${serialized}`);
        }
      }

      // 407 与 502 变体（通过 CONNECT 隧道触发代理握手失败）
      process.env.PODCHAT_PROXY = `http://alice:${secretEnc}@127.0.0.1:${proxyPort1}`;
      await resetOutboundAgents();
      for (const mode of ['407', '502']) {
        proxy1.stats.mode = mode;
        try {
          await outboundFetch('https://api.mock.invalid/v1/models', { method: 'GET' }, { purpose: 'model_list', timeoutMs: 3000 });
          errs.push(`${mode}-no-throw`);
        } catch (e) {
          const msg = String(e?.message ?? '');
          if (!(e instanceof OutboundError) || e.code !== 'PROXY_CONNECT_FAILED' || msg.includes(secretRaw) || msg.includes(secretEnc) || e.cause !== undefined) {
            errs.push(`${mode}=${e?.code}:${msg}`);
          }
        }
      }
      proxy1.stats.mode = 'normal';
      if (targetStats.lanHits !== lanBefore) errs.push(`lanLeak=${targetStats.lanHits - lanBefore}`);
      ok('B10 死代理与 407/502 返回 PROXY_CONNECT_FAILED、目标=0、零凭据泄露', errs.length === 0, errs.join('; '));
    }

    // B11: 三环棘轮防 SSRF + LAN 三类正控 + DNS rebinding + 跨 origin 白名单
    {
      const errs = [];
      process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort1}`;
      await resetOutboundAgents();

      // 负控 1：代理外网 .invalid -> 127.0.0.1 / 169.254.169.254 / 100.100.100.200
      const lbBefore = targetStats.loopbackHits;
      for (const target of [`http://127.0.0.1:${loopbackTrapPort}/secret`, 'http://169.254.169.254/latest', 'http://100.100.100.200/meta']) {
        redirectTargetUrl = target;
        for (const [purpose, pathUrl] of [
          ['web_fetch', 'http://api.mock.invalid/redir/302'],
          ['llm_stream', 'http://api.mock.invalid/redir/307'],
        ]) {
          try {
            await outboundFetch(pathUrl, { method: 'POST', body: '{}' }, { purpose, timeoutMs: 4000 });
            errs.push(`neg1-no-throw:${purpose}:${target}`);
          } catch (e) {
            if (!(e instanceof OutboundError) || e.code !== 'REDIRECT_TO_LOCAL_BLOCKED' || e.retryable !== false) {
              errs.push(`neg1:${purpose}:${target}:${e?.code}/${e?.retryable}`);
            }
          }
        }
      }
      if (targetStats.loopbackHits !== lbBefore) errs.push(`neg1-lb-hit=${targetStats.loopbackHits - lbBefore}`);

      // llm_stream 302 跳公网 & https->http 307 均抛 REDIRECT_NOT_FOLLOWED
      redirectTargetUrl = 'http://b.mock.invalid/ok';
      try {
        await outboundFetch('http://api.mock.invalid/redir/302', { method: 'POST', body: '{}' }, { purpose: 'llm_stream', timeoutMs: 4000 });
        errs.push('llm302-no-throw');
      } catch (e) {
        if (e?.code !== 'REDIRECT_NOT_FOLLOWED') errs.push(`llm302=${e?.code}`);
      }
      try {
        await outboundFetch('https://api.mock.invalid/redir/307', { method: 'POST', body: '{}' }, { purpose: 'llm_stream', timeoutMs: 4000 });
        errs.push('llm-downgrade-no-throw');
      } catch (e) {
        if (e?.code !== 'REDIRECT_NOT_FOLLOWED') errs.push(`llm-downgrade=${e?.code}`);
      }

      // 负控 2：DNS rebinding（all:true 数组与单地址均拦截，零重试）
      delete process.env.PODCHAT_PROXY;
      await resetOutboundAgents();
      let guardedCalls = 0;
      const rebindCases = [
        { label: 'arr-127', ret: [{ address: '127.0.0.1', family: 4 }] },
        { label: 'arr-192', ret: [{ address: '192.168.1.5', family: 4 }] },
        { label: 'single-meta', ret: '100.100.100.200' },
      ];
      for (const rc of rebindCases) {
        guardedCalls = 0;
        setOutboundTestHooks({
          directLookup: (host, opts, cb) => {
            if (host === 'pub-a.test') {
              if (opts && opts.all) return cb(null, [{ address: LAN_IP, family: 4 }]);
              return cb(null, LAN_IP, 4);
            }
            return cb(new Error(`unexpected direct host ${host}`));
          },
          guardedLookup: (host, opts, cb) => {
            guardedCalls++;
            if (Array.isArray(rc.ret)) return cb(null, rc.ret);
            return cb(null, rc.ret, 4);
          },
        });
        redirectTargetUrl = `http://rebind.test:${loopbackTrapPort}/trap`;
        try {
          await outboundFetch(`http://pub-a.test:${lanHttpPort}/redir/302`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 4000 });
          errs.push(`neg2-no-throw:${rc.label}`);
        } catch (e) {
          if (!(e instanceof OutboundError) || e.code !== 'REDIRECT_TO_LOCAL_BLOCKED' || e.retryable !== false) {
            errs.push(`neg2:${rc.label}:${e?.code}/${e?.retryable}`);
          }
        }
        if (guardedCalls !== 1) errs.push(`neg2-retries:${rc.label}:${guardedCalls}`);
      }
      if (targetStats.loopbackHits !== lbBefore) errs.push(`neg2-lb-hit=${targetStats.loopbackHits - lbBefore}`);

      // 负控 3（X1 防线）：公网 FQDN 首跳 DNS 翻转 — evil.test 固定 RING_PUBLIC，directLookup 仅调用 1 次（不走 advisory）
      let evilLookupCount = 0;
      setOutboundTestHooks({
        directLookup: (host, opts, cb) => {
          if (host === 'evil.test') {
            evilLookupCount++;
            const ip = evilLookupCount === 1 ? LAN_IP : '127.0.0.1';
            if (opts && opts.all) return cb(null, [{ address: ip, family: 4 }]);
            return cb(null, ip, 4);
          }
          return cb(new Error(`unexpected host ${host}`));
        },
        guardedLookup: (_host, opts, cb) => {
          if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
          return cb(null, '127.0.0.1', 4);
        },
      });
      redirectTargetUrl = `http://127.0.0.1:${loopbackTrapPort}/evil-land`;
      try {
        await outboundFetch(`http://evil.test:${lanHttpPort}/redir/307`, { method: 'POST', body: '{}' }, { purpose: 'llm_stream', timeoutMs: 4000 });
        errs.push('neg3-no-throw');
      } catch (e) {
        if (!(e instanceof OutboundError) || e.code !== 'REDIRECT_TO_LOCAL_BLOCKED') {
          errs.push(`neg3-code=${e?.code}`);
        }
      }
      if (evilLookupCount !== 1) errs.push(`neg3-directLookupCount=${evilLookupCount}`);
      if (targetStats.loopbackHits !== lbBefore) errs.push(`neg3-lb-hit=${targetStats.loopbackHits - lbBefore}`);

      // 正控 1：LAN 三条不误杀 + 终跳慢 body + LAN -> 127.0.0.1 / 169.254.169.254 被拦
      const lanLookup = (host, opts, cb) => {
        if (host === 'nas.lan' || host === 'nas') {
          if (opts && opts.all) return cb(null, [{ address: LAN_IP, family: 4 }]);
          return cb(null, LAN_IP, 4);
        }
        return cb(new Error(`unexpected lan host ${host}`));
      };
      setOutboundTestHooks({
        directLookup: lanLookup,
        guardedLookup: lanLookup,
        directTlsCa: certBundle.cert,
      });
      // ① http://nas.lan:<P1> -> 308 https://nas.lan:<P2>/slow-lan-final（升级 HTTPS + 慢 body 完整读完）
      redirectTargetUrl = `https://nas.lan:${lanHttpsPort}/slow-lan-final`;
      const lanR1 = await outboundText(`http://nas.lan:${lanHttpPort}/redir/308`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      if (lanR1.text !== 'lan-chunk-1:lan-chunk-2') errs.push(`lan1=${lanR1.text}`);
      // ② nas:<P1> -> nas:<P2>（同 host 换端口）
      redirectTargetUrl = `https://nas:${lanHttpsPort}/ok-port`;
      const lanR2 = await outboundText(`http://nas:${lanHttpPort}/redir/302`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      if (lanR2.status !== 200) errs.push(`lan2=${lanR2.status}`);
      // ③ nas -> LAN_IP（主机名跳内网 IP）
      redirectTargetUrl = `http://${LAN_IP}:${lanHttpPort}/ok-ip`;
      const lanR3 = await outboundText(`http://nas:${lanHttpPort}/redir/302`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      if (lanR3.status !== 200) errs.push(`lan3=${lanR3.status}`);
      // LAN -> 127.0.0.1 / 169.254.169.254（ring 1 -> 0 仍被拦）
      for (const badTarget of [`http://127.0.0.1:${loopbackTrapPort}/x`, 'http://169.254.169.254/latest']) {
        redirectTargetUrl = badTarget;
        try {
          await outboundFetch(`http://nas:${lanHttpPort}/redir/302`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 4000 });
          errs.push(`lan-to-ring0-no-throw:${badTarget}`);
        } catch (e) {
          if (e?.code !== 'REDIRECT_TO_LOCAL_BLOCKED') errs.push(`lan-to-ring0:${badTarget}:${e?.code}`);
        }
      }

      // 正控 2：外网 A -> 307 外网 B 跨 origin 白名单剥头
      process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort1}`;
      setOutboundTestHooks({ proxyRequestTls: { ca: certBundle.cert } });
      await resetOutboundAgents();
      redirectTargetUrl = 'http://b.mock.invalid/cross-ok';
      const crossRes = await outboundText(
        'http://a.mock.invalid/redir/307',
        {
          method: 'POST',
          body: '{"k":1}',
          headers: {
            Authorization: 'Bearer sk-cross',
            'X-Goog-Api-Key': 'goog-cross',
            'OpenAI-Organization': 'org-cross',
            'X-Custom-Secret': 'secret-cross',
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
        },
        { purpose: 'web_fetch', timeoutMs: 5000 },
      );
      const bParsed = JSON.parse(crossRes.text);
      const bh = bParsed.headers ?? {};
      if (
        bh['authorization'] ||
        bh['x-goog-api-key'] ||
        bh['openai-organization'] ||
        bh['x-custom-secret'] ||
        bh['content-type'] !== 'application/json' ||
        bh['accept'] !== 'application/json'
      ) {
        errs.push(`cross-headers=${JSON.stringify(bh)}`);
      }

      ok('B11 三环棘轮防 SSRF + LAN 三正控 + DNS rebinding + X1 DNS 翻转 + 跨 origin 白名单', errs.length === 0, errs.join('; '));
    }

    // B12: 直连->代理重定向 + 直连与代理双路径 headersTimeout / bodyTimeout 兜底与动态重建
    {
      const errs = [];
      process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort1}`;
      process.env.PODCHAT_NO_PROXY = LAN_IP;
      setOutboundTestHooks({ proxyRequestTls: { ca: certBundle.cert } });
      await resetOutboundAgents();

      const pBefore = proxy1.stats.total;
      const lanBefore = targetStats.lanHits;
      redirectTargetUrl = 'http://b.mock.invalid/from-direct';
      const rD2P = await outboundText(
        `http://${LAN_IP}:${lanHttpPort}/redir/302`,
        { method: 'GET', headers: { Authorization: 'Bearer should-strip' } },
        { purpose: 'web_fetch', timeoutMs: 5000 },
      );
      const d2pHeaders = JSON.parse(rD2P.text).headers ?? {};
      if (targetStats.lanHits !== lanBefore + 1 || proxy1.stats.total !== pBefore + 1 || d2pHeaders['authorization']) {
        errs.push(`d2p:lan=${targetStats.lanHits - lanBefore},proxy=${proxy1.stats.total - pBefore}`);
      }

      // 双路径 undici 超时兜底（fallbackTimeoutMs = 350ms）
      delete process.env.PODCHAT_NO_PROXY;
      setOutboundTestHooks({ fallbackTimeoutMs: 350, proxyRequestTls: { ca: certBundle.cert } });
      for (const [label, url] of [
        ['direct-header', `http://127.0.0.1:${httpTargetPort}/slow-header`],
        ['direct-body', `http://127.0.0.1:${httpTargetPort}/slow-body`],
        ['proxy-header', 'http://api.mock.invalid/slow-header'],
        ['proxy-body', 'http://api.mock.invalid/slow-body'],
      ]) {
        const t0 = performance.now();
        try {
          await outboundText(url, { method: 'GET' }, { purpose: 'web_fetch' });
          errs.push(`${label}:no-timeout`);
        } catch (e) {
          const dt = performance.now() - t0;
          if (!(e instanceof OutboundError) || e.code !== 'TIMEOUT' || dt >= 2000) {
            errs.push(`${label}:${e?.code}:${Math.round(dt)}ms`);
          }
        }
      }
      // 动态切换 fallbackTimeoutMs -> 自动重建并成功读回（1500ms 慢响应在 3000ms 下成功）
      setOutboundTestHooks({ fallbackTimeoutMs: 3000, proxyRequestTls: { ca: certBundle.cert } });
      const rebuilt = await outboundText(`http://127.0.0.1:${httpTargetPort}/slow-header`, { method: 'GET' }, { purpose: 'web_fetch' });
      if (rebuilt.text !== 'late-header') errs.push(`rebuilt=${rebuilt.text}`);

      ok('B12 直连→代理重定向 + 直连/代理双路径 undici 超时兜底与动态重建', errs.length === 0, errs.join('; '));
    }

    // B13: 真实错误出口脱敏（userinfo 目标 URL + 非 2xx 回显假 Bearer 密钥）
    {
      const errs = [];
      delete process.env.PODCHAT_PROXY;
      setOutboundTestHooks(null);
      await resetOutboundAgents();

      // 1) userinfo 目标 URL 经 openaiAdapter.listModels 脱敏拦截
      try {
        await openaiAdapter.listModels({
          id: 'p-b13-u',
          kind: 'openai-compat',
          baseUrl: `http://bob:topSecretPw@127.0.0.1:${httpTargetPort}`,
          apiKey: 'sk-b13-key',
          extra: {},
        });
        errs.push('userinfo-no-throw');
      } catch (e) {
        const msg = String(e?.message ?? '');
        if (msg.includes('topSecretPw') || msg.includes('bob:')) errs.push(`userinfo-leak=${msg}`);
      }

      // 2) 非 2xx 回显 Bearer 密钥经 openaiAdapter.stream 脱敏
      try {
        // 指向 /echo-error（让 openaiAdapter 把 /v1/chat/completions 拼到不存在前先直测 outbound + openai）
        const rErr = await outboundText(`http://127.0.0.1:${httpTargetPort}/echo-error`, { method: 'GET' }, { purpose: 'health', timeoutMs: 4000 });
        const safeErr = sanitizeErrorText(rErr.text, ['sk-leak-99887766', 'pwSecret99']);
        if (safeErr.includes('sk-leak-99887766') || safeErr.includes('pwSecret99')) errs.push(`safeErr=${safeErr}`);
      } catch (e) {
        errs.push(`echo=${e?.message}`);
      }
      // 也用临时 mock server 返回 500 含 Bearer 给 openaiAdapter.stream
      const leakSrvPort = await freePort(15438);
      const leakSrv = http.createServer((_req, res) => {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Upstream error Bearer sk-stream-leak-7777 and http://u:pwStream88@x.test');
      });
      await new Promise((r) => leakSrv.listen(leakSrvPort, '127.0.0.1', r));
      try {
        for await (const _c of openaiAdapter.stream(
          { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
          { id: 'p-b13-s', kind: 'openai-compat', baseUrl: `http://127.0.0.1:${leakSrvPort}`, apiKey: 'sk-stream-leak-7777', extra: {} },
        )) {
          /* no-op */
        }
        errs.push('stream-500-no-throw');
      } catch (e) {
        const msg = String(e?.message ?? '');
        if (msg.includes('sk-stream-leak-7777') || msg.includes('pwStream88')) errs.push(`stream-leak=${msg}`);
      } finally {
        await new Promise((r) => leakSrv.close(r));
      }

      ok('B13 真实错误出口脱敏（userinfo 目标 URL 与非 2xx 回显 Bearer 密钥零泄露）', errs.length === 0, errs.join('; '));
    }

    // B14: Dispatcher 生命周期（活跃慢流中热切 resolver，旧流自然排空，新请求切新代理，resetOutboundAgents 干净收尾）
    {
      const errs = [];
      delete process.env.PODCHAT_PROXY;
      setOutboundTestHooks(null);
      await resetOutboundAgents();

      const p1Before = proxy1.stats.total;
      const p2Before = proxy2.stats.total;

      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: `http://127.0.0.1:${proxyPort1}` }));
      const slowPromise = outboundText('http://api.mock.invalid/slow-stream-b14', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      await sleep(60); // 让旧流已建立并开始传首包

      // 热切到 proxy2
      setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: `http://127.0.0.1:${proxyPort2}` }));
      const fastRes = await outboundText('http://api.mock.invalid/fast-b14', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
      const slowRes = await slowPromise;

      setOutboundProxyResolver(null);
      await resetOutboundAgents({ forceAfterMs: 1000 });

      if (
        slowRes.text !== 'b14-start:b14-end' ||
        fastRes.status !== 200 ||
        proxy1.stats.total !== p1Before + 1 ||
        proxy2.stats.total !== p2Before + 1
      ) {
        errs.push(`slow=${slowRes.text} p1=${proxy1.stats.total - p1Before} p2=${proxy2.stats.total - p2Before}`);
      }
      ok('B14 Dispatcher 生命周期（活跃慢流热切 resolver 旧流排空、新请求切新代理、reset 清空）', errs.length === 0, errs.join('; '));
    }

    // ================================================================ O 组（O-KA1, O-RT1~O-RT3）
    console.log('\n--- O 组 · 连接池 Keep-Alive 与 CAS 淘汰（O-KA1, O-RT1~O-RT3）---');

    // O-KA1: TCP_KEEP_ALIVE_OPTS 常量值 + outbound.ts 三处连接池接线 AST 守卫 + proxyRequestTls 合并兼容
    {
      const errs = [];
      if (
        !TCP_KEEP_ALIVE_OPTS ||
        TCP_KEEP_ALIVE_OPTS.keepAlive !== true ||
        TCP_KEEP_ALIVE_OPTS.keepAliveInitialDelay !== 15_000 ||
        Object.keys(TCP_KEEP_ALIVE_OPTS).length !== 2
      ) {
        errs.push(`const=${JSON.stringify(TCP_KEEP_ALIVE_OPTS)}`);
      }

      const outboundPath = path.join(ROOT, 'apps', 'server', 'src', 'core', 'outbound.ts');
      const outboundSrc = fs.readFileSync(outboundPath, 'utf8');
      const sf = ts.createSourceFile(outboundPath, outboundSrc, ts.ScriptTarget.Latest, true);

      const unwrapExpr = (expr) => {
        let cur = expr;
        while (
          cur &&
          (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur))
        ) {
          cur = cur.expression;
        }
        return cur;
      };
      const getPropName = (nameNode) => {
        if (!nameNode) return '';
        if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text;
        return '';
      };
      const getPropInit = (obj, propName) => {
        if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
        for (const p of obj.properties) {
          if (ts.isPropertyAssignment(p) && getPropName(p.name) === propName) return p.initializer;
          if (ts.isShorthandPropertyAssignment(p) && p.name.text === propName) return p.name;
        }
        return null;
      };
      const objHasSpread = (obj, predicate) => {
        if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
        return obj.properties.some((p) => ts.isSpreadAssignment(p) && predicate(p.expression));
      };
      const isKeepAliveIdent = (expr) => ts.isIdentifier(expr) && expr.text === 'TCP_KEEP_ALIVE_OPTS';

      const findFn = (fnName) => {
        let found = null;
        const walk = (n) => {
          if (found) return;
          if (ts.isFunctionDeclaration(n) && n.name && n.name.text === fnName) {
            found = n;
            return;
          }
          ts.forEachChild(n, walk);
        };
        walk(sf);
        return found;
      };

      // 1) getDirectAgent: connectOpts 展开 TCP_KEEP_ALIVE_OPTS 且 new Agent({ connect: connectOpts })
      const fnDirect = findFn('getDirectAgent');
      if (!fnDirect) {
        errs.push('missing-getDirectAgent');
      } else {
        let hasDirectSpread = false;
        let hasDirectAgentConnect = false;
        const walkDirect = (n) => {
          if (
            ts.isVariableDeclaration(n) &&
            ts.isIdentifier(n.name) &&
            n.name.text === 'connectOpts' &&
            n.initializer &&
            objHasSpread(unwrapExpr(n.initializer), isKeepAliveIdent)
          ) {
            hasDirectSpread = true;
          }
          if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Agent') {
            const optObj = unwrapExpr(n.arguments?.[0]);
            const connInit = unwrapExpr(getPropInit(optObj, 'connect'));
            if (connInit && ts.isIdentifier(connInit) && connInit.text === 'connectOpts') {
              hasDirectAgentConnect = true;
            }
          }
          ts.forEachChild(n, walkDirect);
        };
        walkDirect(fnDirect);
        if (!hasDirectSpread || !hasDirectAgentConnect) {
          errs.push(`direct:spread=${hasDirectSpread},connect=${hasDirectAgentConnect}`);
        }
      }

      // 2) getProxyAgent: new ProxyAgent({ ... }) 禁传顶层 connect，且 proxyTls / requestTls 均接入 TCP_KEEP_ALIVE_OPTS，requestTls 合并 testHooks?.proxyRequestTls
      const fnProxy = findFn('getProxyAgent');
      if (!fnProxy) {
        errs.push('missing-getProxyAgent');
      } else {
        let proxyAgentCalls = 0;
        const walkProxy = (n) => {
          if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'ProxyAgent') {
            proxyAgentCalls++;
            const optObj = unwrapExpr(n.arguments?.[0]);
            if (!optObj || !ts.isObjectLiteralExpression(optObj)) {
              errs.push('proxy:no-opts-obj');
              return;
            }
            if (getPropInit(optObj, 'connect')) {
              errs.push('proxy:forbidden-top-level-connect');
            }
            const proxyTlsObj = unwrapExpr(getPropInit(optObj, 'proxyTls'));
            if (!objHasSpread(proxyTlsObj, isKeepAliveIdent)) {
              errs.push('proxy:proxyTls-missing-keepalive');
            }
            const reqTlsObj = unwrapExpr(getPropInit(optObj, 'requestTls'));
            const reqHasKa = objHasSpread(reqTlsObj, isKeepAliveIdent);
            const reqHasHook = objHasSpread(reqTlsObj, (expr) => expr.getText(sf).includes('proxyRequestTls'));
            if (!reqHasKa || !reqHasHook) {
              errs.push(`proxy:requestTls-ka=${reqHasKa},hook=${reqHasHook}`);
            }
          }
          ts.forEachChild(n, walkProxy);
        };
        walkProxy(fnProxy);
        if (proxyAgentCalls !== 1) errs.push(`proxy:calls=${proxyAgentCalls}`);
      }

      // 3) chainAgent: outboundFetchInternal 中构造 chainAgent = new Agent({ connect: connectOpts }) 且 connectOpts 展开 TCP_KEEP_ALIVE_OPTS
      const fnInternal = findFn('outboundFetchInternal');
      if (!fnInternal) {
        errs.push('missing-outboundFetchInternal');
      } else {
        let hasChainSpread = false;
        let hasChainConnect = false;
        const walkInternal = (n) => {
          if (
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(n.left) &&
            n.left.text === 'chainAgent' &&
            ts.isNewExpression(n.right) &&
            ts.isIdentifier(n.right.expression) &&
            n.right.expression.text === 'Agent'
          ) {
            const optObj = unwrapExpr(n.right.arguments?.[0]);
            const connInit = unwrapExpr(getPropInit(optObj, 'connect'));
            if (connInit && ts.isIdentifier(connInit) && connInit.text === 'connectOpts') {
              hasChainConnect = true;
            }
            // 同块内向上查找 connectOpts 声明
            let block = n.parent;
            while (block && !ts.isBlock(block)) block = block.parent;
            if (block) {
              const walkBlock = (bn) => {
                if (
                  ts.isVariableDeclaration(bn) &&
                  ts.isIdentifier(bn.name) &&
                  bn.name.text === 'connectOpts' &&
                  bn.initializer &&
                  objHasSpread(unwrapExpr(bn.initializer), isKeepAliveIdent)
                ) {
                  hasChainSpread = true;
                }
                ts.forEachChild(bn, walkBlock);
              };
              walkBlock(block);
            }
          }
          ts.forEachChild(n, walkInternal);
        };
        walkInternal(fnInternal);
        if (!hasChainSpread || !hasChainConnect) {
          errs.push(`chain:spread=${hasChainSpread},connect=${hasChainConnect}`);
        }
      }

      // 4) 实测 proxyRequestTls（自签证书 CA）与 TCP_KEEP_ALIVE_OPTS 合并后 HTTPS 代理联通
      try {
        delete process.env.PODCHAT_NO_PROXY;
        delete process.env.PODCHAT_PROXY_DISABLE;
        process.env.PODCHAT_PROXY = `http://127.0.0.1:${proxyPort1}`;
        setOutboundProxyResolver(null);
        setOutboundTestHooks({ proxyRequestTls: { ca: certBundle.cert } });
        const kaHttps = await outboundText('https://api.mock.invalid/v1/models', { method: 'GET' }, { purpose: 'llm_models', timeoutMs: 5000 });
        if (kaHttps.status !== 200 || !kaHttps.text.includes('mock-gpt-1')) {
          errs.push(`ka-https=${kaHttps.status}`);
        }
      } finally {
        delete process.env.PODCHAT_PROXY;
        setOutboundTestHooks(null);
        await resetOutboundAgents({ forceAfterMs: 500 });
      }

      ok('O-KA1 TCP_KEEP_ALIVE_OPTS(15s) 注入 getDirectAgent / getProxyAgent(proxyTls+requestTls, 禁顶层 connect) / chainAgent 且兼容 proxyRequestTls', errs.length === 0, errs.join('; '));
    }

    // O-RT1: 双路径 CAS 淘汰（建连失败 retireOutboundProxyForError + 读流失败 retireOutboundProxyForResponse）、防风暴、不误删他池、不清零 stats、错误对象零泄漏
    {
      const errs = [];
      const proxyCUrl = `http://u1:p1@127.0.0.1:${proxyPort2}`;
      const proxyBUrl = `http://u2:p2@127.0.0.1:${proxyPort2}`;
      const proxyAUrl = `http://rtuser:rtSecret%4099@127.0.0.1:${proxyPort1}`;
      const deadProxyUrl = `http://rtuser:rtSecret%4099@127.0.0.1:${deadProxyPort}`;
      let activeProxyUrl = proxyCUrl;

      try {
        delete process.env.PODCHAT_PROXY;
        delete process.env.PODCHAT_NO_PROXY;
        delete process.env.PODCHAT_PROXY_DISABLE;
        proxy1.stats.mode = 'normal';
        setOutboundTestHooks({ proxyAgentLruMax: 2 });
        setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: activeProxyUrl }));

        // 预热 C -> B -> A，触发 1 次 LRU 淘汰，使 created=3, evicted=1（非零，验证淘汰不清零）
        activeProxyUrl = proxyCUrl;
        await outboundText('http://api.mock.invalid/rt1-c', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        activeProxyUrl = proxyBUrl;
        await outboundText('http://api.mock.invalid/rt1-b', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        activeProxyUrl = proxyAUrl;
        await outboundText('http://api.mock.invalid/rt1-a', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });

        const stInit = getOutboundProxyAgentStats();
        if (stInit.size !== 2 || stInit.created !== 3 || stInit.evicted !== 1) {
          errs.push(`initStats=${JSON.stringify(stInit)}`);
        }

        // 路径 1：响应返回后读流中断 -> retireOutboundProxyForResponse(res) 双次 CAS 淘汰
        proxy1.stats.mode = 'mid-drop';
        activeProxyUrl = proxyAUrl;
        const resDrop = await outboundFetch('http://api.mock.invalid/rt1-stream-drop', { method: 'GET' }, { purpose: 'llm_stream', timeoutMs: 5000 });
        let streamThrew = false;
        try {
          await resDrop.text();
        } catch {
          streamThrew = true;
        }
        if (!streamThrew) errs.push('stream-did-not-fail');

        const stBeforeResRetire = getOutboundProxyAgentStats();
        const rRes1 = retireOutboundProxyForResponse(resDrop);
        const stAfterResRetire = getOutboundProxyAgentStats();
        const rRes2 = retireOutboundProxyForResponse(resDrop);
        if (rRes1.retired !== true || rRes1.reason !== 'retired') errs.push(`rRes1=${JSON.stringify(rRes1)}`);
        if (rRes2.retired !== false || rRes2.reason !== 'already_retired') errs.push(`rRes2=${JSON.stringify(rRes2)}`);
        if (
          stAfterResRetire.size !== stBeforeResRetire.size - 1 ||
          stAfterResRetire.created !== stBeforeResRetire.created ||
          stAfterResRetire.evicted !== stBeforeResRetire.evicted
        ) {
          errs.push(`resStats=${JSON.stringify({ before: stBeforeResRetire, after: stAfterResRetire })}`);
        }

        // 不误删同表其他 proxyBUrl：再次访问 proxyBUrl 命中缓存（created 不增）
        activeProxyUrl = proxyBUrl;
        const rKeepB1 = await outboundText('http://api.mock.invalid/rt1-b-keep1', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        const stKeepB1 = getOutboundProxyAgentStats();
        if (rKeepB1.status !== 200 || stKeepB1.size !== 1 || stKeepB1.created !== stAfterResRetire.created) {
          errs.push(`keepB1=${JSON.stringify(stKeepB1)}`);
        }

        // 重连 proxyAUrl 生成新代理池（created + 1），随后淘汰以便腾位测试 deadProxyUrl
        proxy1.stats.mode = 'normal';
        activeProxyUrl = proxyAUrl;
        const resReconnectA = await outboundFetch('http://api.mock.invalid/rt1-a-reconnect', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resReconnectA.text();
        const stReconnA = getOutboundProxyAgentStats();
        if (stReconnA.size !== 2 || stReconnA.created !== stKeepB1.created + 1) {
          errs.push(`reconnA=${JSON.stringify(stReconnA)}`);
        }
        // 清理 proxyAUrl 保留 proxyBUrl（size=1, created=4, evicted=1）
        const rCleanA = retireOutboundProxyForResponse(resReconnectA);
        if (!rCleanA.retired) errs.push(`cleanA=${JSON.stringify(rCleanA)}`);

        // 路径 2：建连失败 -> retireOutboundProxyForError(err) 双次 CAS 淘汰 + 零泄漏检查
        activeProxyUrl = deadProxyUrl;
        let connErr = null;
        try {
          await outboundFetch('http://api.mock.invalid/rt1-dead', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 3000 });
        } catch (e) {
          connErr = e;
        }
        if (!(connErr instanceof OutboundError) || connErr.code !== 'PROXY_CONNECT_FAILED') {
          errs.push(`connErr=${connErr?.code}`);
        } else {
          const errKeys = Object.keys(connErr);
          const errJson = JSON.stringify(connErr);
          const errMsg = String(connErr.message ?? '');
          if (
            errKeys.includes('retireProxyPool') ||
            errJson.includes('retireProxyPool') ||
            errJson.includes('rtSecret') ||
            errJson.includes('rtuser') ||
            errMsg.includes('rtSecret') ||
            errMsg.includes('rtuser')
          ) {
            errs.push(`errLeak:keys=${JSON.stringify(errKeys)},json=${errJson},msg=${errMsg}`);
          }

          const stBeforeErrRetire = getOutboundProxyAgentStats();
          const rErr1 = retireOutboundProxyForError(connErr);
          const stAfterErrRetire = getOutboundProxyAgentStats();
          const rErr2 = retireOutboundProxyForError(connErr);
          if (rErr1.retired !== true || rErr1.reason !== 'retired') errs.push(`rErr1=${JSON.stringify(rErr1)}`);
          if (rErr2.retired !== false || rErr2.reason !== 'already_retired') errs.push(`rErr2=${JSON.stringify(rErr2)}`);
          if (
            stBeforeErrRetire.size !== 2 ||
            stAfterErrRetire.size !== 1 ||
            stAfterErrRetire.created !== stBeforeErrRetire.created ||
            stAfterErrRetire.evicted !== stBeforeErrRetire.evicted ||
            stAfterErrRetire.evicted < 1
          ) {
            errs.push(`errStats=${JSON.stringify({ before: stBeforeErrRetire, after: stAfterErrRetire })}`);
          }

          // proxyBUrl 仍未被误删
          activeProxyUrl = proxyBUrl;
          await outboundText('http://api.mock.invalid/rt1-b-keep2', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
          const stKeepB2 = getOutboundProxyAgentStats();
          if (stKeepB2.size !== 1 || stKeepB2.created !== stAfterErrRetire.created) {
            errs.push(`keepB2=${JSON.stringify(stKeepB2)}`);
          }

          // deadProxyUrl 重连生成新池（created + 1）
          activeProxyUrl = deadProxyUrl;
          try {
            await outboundFetch('http://api.mock.invalid/rt1-dead-2', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 3000 });
          } catch {
            /* expected */
          }
          const stDeadReconn = getOutboundProxyAgentStats();
          if (stDeadReconn.created !== stKeepB2.created + 1) {
            errs.push(`deadReconn=${JSON.stringify(stDeadReconn)}`);
          }
        }
      } finally {
        proxy1.stats.mode = 'normal';
        setOutboundProxyResolver(null);
        setOutboundTestHooks(null);
        await resetOutboundAgents({ forceAfterMs: 500 });
      }

      ok('O-RT1 双路径 CAS 淘汰（建连失败 + 读流失败防风暴、不误删他池、不清零 stats、错误对象零泄漏）', errs.length === 0, errs.join('; '));
    }

    // O-RT2: 旧池 A 淘汰并新建池 B 后，旧池 A 迟到句柄绝不误杀池 B；池 B 句柄立即生效；直连返回 direct
    {
      const errs = [];
      const proxyAUrl = `http://127.0.0.1:${proxyPort1}`;
      try {
        delete process.env.PODCHAT_PROXY;
        delete process.env.PODCHAT_NO_PROXY;
        delete process.env.PODCHAT_PROXY_DISABLE;
        setOutboundTestHooks(null);
        await resetOutboundAgents({ forceAfterMs: 500 });
        setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: proxyAUrl }));

        // 旧池 A 发出 2 条请求（共享同一 ProxyAgent 实例 A）
        const resA1 = await outboundFetch('http://api.mock.invalid/rt2-a1', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resA1.text();
        const resA2 = await outboundFetch('http://api.mock.invalid/rt2-a2', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resA2.text();
        const stA = getOutboundProxyAgentStats();
        if (stA.size !== 1 || stA.created !== 1) errs.push(`stA=${JSON.stringify(stA)}`);

        // 淘汰旧池 A
        const rRetireA = retireOutboundProxyForResponse(resA1);
        const stAfterA = getOutboundProxyAgentStats();
        if (rRetireA.retired !== true || rRetireA.reason !== 'retired' || stAfterA.size !== 0) {
          errs.push(`retireA=${JSON.stringify({ rRetireA, stAfterA })}`);
        }

        // 同 proxyUrl 新建池 B
        const resB1 = await outboundFetch('http://api.mock.invalid/rt2-b1', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resB1.text();
        const stB = getOutboundProxyAgentStats();
        if (stB.size !== 1 || stB.created !== 2) errs.push(`stB=${JSON.stringify(stB)}`);

        // 旧池 A 迟到句柄调用：返回 already_retired 且绝不误杀池 B
        const rLateA = retireOutboundProxyForResponse(resA2);
        const stAfterLateA = getOutboundProxyAgentStats();
        if (rLateA.retired !== false || rLateA.reason !== 'already_retired' || stAfterLateA.size !== 1) {
          errs.push(`lateA=${JSON.stringify({ rLateA, stAfterLateA })}`);
        }

        // 验证池 B 仍活着（新请求复用池 B，created 仍为 2）
        const resB2 = await outboundFetch('http://api.mock.invalid/rt2-b2', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resB2.text();
        const stBReuse = getOutboundProxyAgentStats();
        if (stBReuse.created !== 2 || stBReuse.size !== 1) errs.push(`bReuse=${JSON.stringify(stBReuse)}`);

        // 池 B 自身句柄立即淘汰生效
        const rRetireB = retireOutboundProxyForResponse(resB1);
        const stAfterB = getOutboundProxyAgentStats();
        if (rRetireB.retired !== true || rRetireB.reason !== 'retired' || stAfterB.size !== 0) {
          errs.push(`retireB=${JSON.stringify({ rRetireB, stAfterB })}`);
        }

        // 直连请求返回 { retired: false, reason: 'direct' }
        setOutboundProxyResolver(null);
        const resDirect = await outboundFetch(`http://127.0.0.1:${httpTargetPort}/rt2-direct`, { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resDirect.text();
        const rDirRes = retireOutboundProxyForResponse(resDirect);
        const rDirErr = retireOutboundProxyForError(new OutboundError('NETWORK_ERROR', 'direct-fail', { retryable: true }));
        if (
          rDirRes.retired !== false ||
          rDirRes.reason !== 'direct' ||
          rDirErr.retired !== false ||
          rDirErr.reason !== 'direct'
        ) {
          errs.push(`direct=${JSON.stringify({ rDirRes, rDirErr })}`);
        }
      } finally {
        setOutboundProxyResolver(null);
        await resetOutboundAgents({ forceAfterMs: 500 });
      }

      ok('O-RT2 旧池迟到句柄不误杀新池 B、新池 B 可立即淘汰、直连返回 direct', errs.length === 0, errs.join('; '));
    }

    // O-RT3: 旧池 A 上存在活跃分块慢流时触发淘汰，优雅排空不被 destroy() 强杀，慢流完整读完
    {
      const errs = [];
      const proxyAUrl = `http://127.0.0.1:${proxyPort1}`;
      try {
        delete process.env.PODCHAT_PROXY;
        delete process.env.PODCHAT_NO_PROXY;
        delete process.env.PODCHAT_PROXY_DISABLE;
        setOutboundTestHooks(null);
        await resetOutboundAgents({ forceAfterMs: 500 });
        setOutboundProxyResolver(() => ({ action: 'proxy', proxyUrl: proxyAUrl }));

        const abortsBefore = proxy1.stats.upstreamAborts;

        // 预热同池句柄 resSibling（池 A）
        const resSibling = await outboundFetch('http://api.mock.invalid/rt3-sibling', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        await resSibling.text();

        // 同池 A 发起活跃分块慢流（chunk-1 -> 200ms -> chunk-2 -> 200ms -> chunk-3）
        const slowRes = await outboundFetch('http://api.mock.invalid/rt3-slow-chunks', { method: 'GET' }, { purpose: 'llm_stream', timeoutMs: 5000 });
        const reader = slowRes.body.getReader();
        const decoder = new TextDecoder();
        const first = await reader.read();
        let fullText = first.value ? decoder.decode(first.value, { stream: true }) : '';
        if (first.done || !fullText.includes('chunk-1:') || fullText.includes('chunk-3')) {
          errs.push(`firstChunk=${JSON.stringify({ done: first.done, fullText })}`);
        }

        // 慢流仍在途时淘汰旧池 A（优雅 close()，绝不 destroy()）
        const rRetire = retireOutboundProxyForResponse(resSibling);
        const stAfterRetire = getOutboundProxyAgentStats();
        if (rRetire.retired !== true || rRetire.reason !== 'retired' || stAfterRetire.size !== 0) {
          errs.push(`retire=${JSON.stringify({ rRetire, stAfterRetire })}`);
        }

        // 淘汰后立即发起新请求应走新建池 B（created=2），不阻塞旧池慢流
        const newPoolRes = await outboundText('http://api.mock.invalid/rt3-new-pool', { method: 'GET' }, { purpose: 'web_fetch', timeoutMs: 5000 });
        const stNewPool = getOutboundProxyAgentStats();

        // 继续读完旧池 A 上的活跃慢流
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) fullText += decoder.decode(value, { stream: true });
        }
        fullText += decoder.decode();

        if (
          fullText !== 'chunk-1:chunk-2:chunk-3' ||
          newPoolRes.status !== 200 ||
          stNewPool.created !== 2 ||
          proxy1.stats.upstreamAborts !== abortsBefore
        ) {
          errs.push(`drain=${JSON.stringify({ fullText, newStatus: newPoolRes.status, created: stNewPool.created, abortsDelta: proxy1.stats.upstreamAborts - abortsBefore })}`);
        }
      } finally {
        setOutboundProxyResolver(null);
        await resetOutboundAgents({ forceAfterMs: 1000 });
      }

      ok('O-RT3 活跃分块慢流在途淘汰旧池 A：优雅排空不被强杀，完整读完收尾', errs.length === 0, errs.join('; '));
    }
  } finally {
    setOutboundProxyResolver(null);
    setOutboundTestHooks(null);
    restoreProxyEnv();
    await resetOutboundAgents({ forceAfterMs: 500 });
    await app.close();
    await Promise.all([
      new Promise((r) => httpTargetSrv.close(r)),
      new Promise((r) => httpsTargetSrv.close(r)),
      new Promise((r) => lanHttpSrv.close(r)),
      new Promise((r) => lanHttpsSrv.close(r)),
      new Promise((r) => loopbackTrapSrv.close(r)),
      new Promise((r) => proxy1.server.close(r)),
      new Promise((r) => proxy2.server.close(r)),
    ]);
    closeDb();
  }

  // ================================================================ C 组 · TypeScript TypeChecker AST 静态守卫（C1~C6）
  console.log('\n--- C 组 · TypeScript TypeChecker AST 静态守卫（C1~C6）---');

  const serverTsconfigPath = path.join(ROOT, 'apps', 'server', 'tsconfig.json');
  const parsedCfg = ts.readConfigFile(serverTsconfigPath, ts.sys.readFile);
  const cmd = ts.parseJsonConfigFileContent(parsedCfg.config, ts.sys, path.dirname(serverTsconfigPath));
  const program = ts.createProgram({ rootNames: cmd.fileNames, options: cmd.options });
  const checker = program.getTypeChecker();

  const relPath = (sf) => path.relative(path.join(ROOT, 'apps', 'server', 'src'), sf.fileName).replace(/\\/g, '/');
  const prodFiles = program.getSourceFiles().filter((sf) => {
    const r = relPath(sf);
    return !sf.isDeclarationFile && !r.startsWith('..') && r.endsWith('.ts');
  });

  const FORBIDDEN_MODULES = new Set(['undici', 'node:http', 'node:https', 'node:net', 'node:tls', 'node:dns', 'http', 'https', 'net', 'tls', 'dns']);

  function checkC1(sf, rel) {
    const hits = [];
    if (rel === 'core/outbound.ts') return hits;
    const allowForFile =
      rel === 'main.ts'
        ? new Set(['node:http', 'node:net'])
        : rel === 'api/ws.ts'
          ? new Set(['node:http'])
          : new Set();
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const mod = node.moduleSpecifier.text;
        if (FORBIDDEN_MODULES.has(mod) && !allowForFile.has(mod)) {
          hits.push(`${rel}:import ${mod}`);
        }
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const isDynImport = expr.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(expr) && expr.text === 'require';
        if ((isDynImport || isRequire) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
          const mod = node.arguments[0].text;
          if (FORBIDDEN_MODULES.has(mod) && !allowForFile.has(mod)) {
            hits.push(`${rel}:${isDynImport ? 'import()' : 'require()'} ${mod}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return hits;
  }

  function isGlobalFetchSymbol(ident, ch) {
    const sym = ch.getSymbolAtLocation(ident);
    if (!sym) return ident.text === 'fetch';
    const decls = sym.getDeclarations() ?? [];
    if (decls.length === 0) return true;
    return decls.every((d) => d.getSourceFile().isDeclarationFile);
  }

  function checkC2(sf, rel, ch) {
    const hits = [];
    if (rel === 'core/outbound.ts') return hits;
    const visit = (node) => {
      // globalThis.fetch / globalThis['fetch']
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'globalThis' && node.name.text === 'fetch') {
        hits.push(`${rel}:globalThis.fetch`);
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'globalThis' &&
        ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === 'fetch'
      ) {
        hits.push(`${rel}:globalThis['fetch']`);
      }
      // const { fetch } = globalThis
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && ts.isIdentifier(node.initializer) && node.initializer.text === 'globalThis') {
        for (const el of node.name.elements) {
          const propName = el.propertyName ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text : '') : ts.isIdentifier(el.name) ? el.name.text : '';
          if (propName === 'fetch') hits.push(`${rel}:destruct globalThis.fetch`);
        }
      }
      // new WebSocket(...)
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'WebSocket') {
        hits.push(`${rel}:new WebSocket`);
      }
      // 裸标识符 fetch（调用或别名引用，排除成员访问 .fetch、属性键、类型位置、声明名）
      if (ts.isIdentifier(node) && node.text === 'fetch') {
        const p = node.parent;
        const isPropName =
          (ts.isPropertyAccessExpression(p) && p.name === node) ||
          (ts.isPropertyAssignment(p) && p.name === node) ||
          (ts.isPropertySignature(p) && p.name === node) ||
          (ts.isMethodDeclaration(p) && p.name === node) ||
          (ts.isBindingElement(p) && p.propertyName === node) ||
          (ts.isImportSpecifier(p) && (p.name === node || p.propertyName === node));
        if (!isPropName && isGlobalFetchSymbol(node, ch)) {
          hits.push(`${rel}:global fetch`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return hits;
  }

  function checkC5BrakeWritePath(sf, rel) {
    const hits = [];
    const insideFn = (node, fnName) => {
      let cur = node.parent;
      while (cur) {
        if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) && cur.name && ts.isIdentifier(cur.name) && cur.name.text === fnName) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };
    const visit = (node) => {
      // 1) setSafeMode(arg0) 且第一参不为字面量 false：仅允许 core/orchestrator.ts 的 engageChatBrake
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'setSafeMode') {
        const arg0 = node.arguments[0];
        const isLiteralFalse = arg0 && arg0.kind === ts.SyntaxKind.FalseKeyword;
        if (!isLiteralFalse && !(rel === 'core/orchestrator.ts' && insideFn(node, 'engageChatBrake'))) {
          hits.push(`${rel}:setSafeMode(!false)`);
        }
      }
      // 2) 对象字面量 safe_mode: true：仅允许 core/safe.ts 与 previewRound（只读预览 DTO）
      if (ts.isPropertyAssignment(node)) {
        const key = ts.isIdentifier(node.name) ? node.name.text : ts.isStringLiteral(node.name) ? node.name.text : '';
        if (key === 'safe_mode' && node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
          const allowed = rel === 'core/safe.ts' || (rel === 'core/orchestrator.ts' && insideFn(node, 'previewRound'));
          if (!allowed) hits.push(`${rel}:safe_mode:true`);
        }
      }
      // 3) updateChat(..., { rules: ... })：仅允许 engageChatBrake 与 api/routes/chats.ts（白名单路由分流处）
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'updateChat') {
        const patchArg = node.arguments[1];
        if (patchArg && ts.isObjectLiteralExpression(patchArg)) {
          const hasRules = patchArg.properties.some((prop) => {
            if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
              const nm = prop.name;
              return (ts.isIdentifier(nm) && nm.text === 'rules') || (ts.isStringLiteral(nm) && nm.text === 'rules');
            }
            return false;
          });
          if (hasRules) {
            const allowed =
              (rel === 'core/orchestrator.ts' && insideFn(node, 'engageChatBrake')) ||
              rel === 'api/routes/chats.ts';
            if (!allowed) hits.push(`${rel}:updateChat({rules})`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return hits;
  }

  // C1: Import / Require / 动态导入守卫
  {
    const hits = [];
    for (const sf of prodFiles) hits.push(...checkC1(sf, relPath(sf)));
    ok('C1 AST Import / Require / 动态导入守卫（仅 outbound.ts + main.ts/ws.ts 入站白名单）', hits.length === 0, hits.join('; '));
  }

  // C2: 符号级全局 fetch / WebSocket 守卫
  {
    const hits = [];
    for (const sf of prodFiles) hits.push(...checkC2(sf, relPath(sf), checker));
    ok('C2 AST 符号级全局 fetch / globalThis.fetch / new WebSocket 守卫', hits.length === 0, hits.join('; '));
  }

  // C3: 守卫正反例自检（合成代码编译验证：违规必红、合法必绿）
  {
    const synthCases = [
      { name: 'bad-alias-fetch', code: 'export function x(u: string) { const f = fetch; return f(u); }', expectBad: true, kind: 'c2' },
      { name: 'bad-globalThis', code: 'export function x(u: string) { return globalThis["fetch"](u); }', expectBad: true, kind: 'c2' },
      { name: 'bad-bypass-brake', code: 'declare function updateChat(id: string, p: any): any; declare function setSafeMode(on: boolean): any; export function x(id: string) { updateChat(id, { rules: setSafeMode(true) }); }', expectBad: true, kind: 'c5' },
      { name: 'good-web-fetch', code: 'declare function web_fetch(u: string): any; export function x(u: string) { /* fetch(u) */ const s = "fetch(u)"; return web_fetch(u) + s; }', expectBad: false, kind: 'c2' },
      { name: 'good-safe-off', code: 'declare function setSafeMode(on: boolean): any; export function x() { return setSafeMode(false); }', expectBad: false, kind: 'c5' },
    ];
    const synthDir = path.join(DATA, 'c3-synth');
    fs.mkdirSync(synthDir, { recursive: true });
    const files = synthCases.map((c) => {
      const p = path.join(synthDir, `${c.name}.ts`);
      fs.writeFileSync(p, c.code, 'utf8');
      return { ...c, filePath: p };
    });
    const synthProg = ts.createProgram({ rootNames: files.map((f) => f.filePath), options: { ...cmd.options, noEmit: true } });
    const synthChecker = synthProg.getTypeChecker();
    const errs = [];
    for (const f of files) {
      const sf = synthProg.getSourceFile(f.filePath);
      const hits = f.kind === 'c2' ? checkC2(sf, `synth/${f.name}.ts`, synthChecker) : checkC5BrakeWritePath(sf, `synth/${f.name}.ts`);
      const isBad = hits.length > 0;
      if (isBad !== f.expectBad) errs.push(`${f.name}:expectedBad=${f.expectBad},got=${hits.join(',')}`);
    }
    ok('C3 AST 守卫正反例自检（合成违规必红、合法/注释/字符串必绿）', errs.length === 0, errs.join('; '));
  }

  // C4: ollama.ts 无裸拼 ${this.base(cfg)} 进报错，且流式 reader.read() 位于 try/catch 内
  {
    const ollSf = prodFiles.find((sf) => relPath(sf) === 'providers/ollama.ts');
    const errs = [];
    if (!ollSf) {
      errs.push('missing providers/ollama.ts');
    } else {
      let readCalls = 0;
      const hasTryAncestor = (n) => {
        let cur = n.parent;
        while (cur) {
          if (ts.isTryStatement(cur)) return true;
          cur = cur.parent;
        }
        return false;
      };
      const visit = (node) => {
        // 检查 new ProviderError / throw 中是否含 this.base(
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'ProviderError') {
          const txt = node.getText(ollSf);
          if (txt.includes('this.base(')) errs.push(`raw-base-in-error:${txt.slice(0, 60)}`);
        }
        // 检查 reader.read() 是否在 try/catch 内
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'read' &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'reader'
        ) {
          readCalls++;
          if (!hasTryAncestor(node)) errs.push('reader.read-outside-try');
        }
        ts.forEachChild(node, visit);
      };
      visit(ollSf);
      if (readCalls === 0) errs.push('no-reader.read-found');
    }
    ok('C4 ollama.ts 无裸拼 base(cfg) 进报错且 reader.read() 位于 try/catch 内', errs.length === 0, errs.join('; '));
  }

  // C5: Dekker 零 await + currentBrakeEpoch 白名单 + 刹车写口封死 + 测试钩子隔离
  {
    const errs = [];

    // 5-1: Dekker 零 await（在包含注册调用的同一 Block 内，注册语句与紧随其后的 isChatBraked( 之间不得出现 AwaitExpression）
    const regTargets = [
      { file: 'core/orchestrator.ts', obj: 'roundControllers', method: 'set' },
      { file: 'core/orchestrator.ts', obj: 'activeEntryVisions', method: 'add' },
      { file: 'core/orchestrator.ts', obj: 'activeGates', method: 'add' },
      { file: 'core/turn.ts', obj: 'activeTurns', method: 'set' },
    ];
    const containsAwait = (node) => {
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (ts.isAwaitExpression(n)) {
          found = true;
          return;
        }
        if (ts.isFunctionLike(n)) return; // 不跨嵌套闭包
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };
    const containsCall = (node, fnName) => {
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === fnName) {
          found = true;
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };
    const containsRegCall = (node, objName, methodName) => {
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (ts.isCallExpression(n)) {
          // 直接调用：activeTurns.set(...) / set.add(...)
          if (
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === methodName &&
            n.expression.expression.getText().includes(objName)
          ) {
            found = true;
            return;
          }
          // 辅助函数调用：addToChatSet(roundControllers, ...)
          if (
            ts.isIdentifier(n.expression) &&
            n.expression.text === 'addToChatSet' &&
            n.arguments.length >= 1 &&
            ts.isIdentifier(n.arguments[0]) &&
            n.arguments[0].text === objName
          ) {
            found = true;
            return;
          }
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };

    for (const t of regTargets) {
      const sf = prodFiles.find((s) => relPath(s) === t.file);
      if (!sf) {
        errs.push(`dekker-missing:${t.file}`);
        continue;
      }
      let checked = 0;
      const visit = (node) => {
        if (ts.isBlock(node)) {
          const stmts = node.statements;
          for (let i = 0; i < stmts.length; i++) {
            if (containsRegCall(stmts[i], t.obj, t.method)) {
              // 跳过辅助函数 register* 自身定义，若紧随语句里有 isChatBraked 或所在块含 isChatBraked
              let foundCheck = false;
              let sawAwait = false;
              for (let j = i + 1; j < stmts.length; j++) {
                if (containsCall(stmts[j], 'isChatBraked')) {
                  foundCheck = true;
                  break;
                }
                if (containsAwait(stmts[j])) {
                  sawAwait = true;
                  break;
                }
              }
              if (sawAwait) errs.push(`dekker-await:${t.file}:${t.obj}.${t.method}`);
              if (foundCheck) checked++;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (checked === 0) errs.push(`dekker-unverified:${t.file}:${t.obj}.${t.method}`);
    }

    // 5-2: currentBrakeEpoch( 白名单
    const allowedEpochFns = new Set(['sendUserMessage', 'retryMessage', 'continueMessage']);
    for (const sf of prodFiles) {
      const rel = relPath(sf);
      const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'currentBrakeEpoch') {
          if (rel === 'api/ext.ts') {
            // 外部通道同步开轮入口白名单
          } else if (rel === 'core/orchestrator.ts') {
            let cur = node.parent;
            let fnName = '';
            while (cur) {
              if (ts.isFunctionDeclaration(cur) && cur.name) {
                fnName = cur.name.text;
                break;
              }
              cur = cur.parent;
            }
            if (!allowedEpochFns.has(fnName)) errs.push(`epoch-call:${rel}:${fnName}`);
          } else {
            errs.push(`epoch-call:${rel}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    // 5-3: 刹车写口封死
    for (const sf of prodFiles) errs.push(...checkC5BrakeWritePath(sf, relPath(sf)));

    // 5-4: 测试钩子隔离
    const testHookNames = new Set(['setOutboundTestHooks', 'setOrchestratorTestHooks', 'mintBrakeEpochForTest', 'setBrakeControlTestHooks']);
    const hookHome = new Map([
      ['setOutboundTestHooks', 'core/outbound.ts'],
      ['setOrchestratorTestHooks', 'core/orchestrator.ts'],
      ['mintBrakeEpochForTest', 'core/brake-control.ts'],
      ['setBrakeControlTestHooks', 'core/brake-control.ts'],
    ]);
    for (const sf of prodFiles) {
      const rel = relPath(sf);
      const visit = (node) => {
        if (ts.isIdentifier(node) && testHookNames.has(node.text) && hookHome.get(node.text) !== rel) {
          errs.push(`test-hook-ref:${rel}:${node.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    ok('C5 AST Dekker 零 await + currentBrakeEpoch 白名单 + 刹车写口封死 + 测试钩子隔离', errs.length === 0, errs.join('; '));
  }

  // C6: 出站超时必填守卫（非 core/outbound.ts 每处 outboundFetch/outboundText/outboundJson 均显式传 signal 或 timeoutMs）
  {
    const errs = [];
    const targetFns = new Set(['outboundFetch', 'outboundFetchWithCleanup', 'outboundText', 'outboundJson']);
    let callCount = 0;
    for (const sf of prodFiles) {
      const rel = relPath(sf);
      if (rel === 'core/outbound.ts') continue;
      const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && targetFns.has(node.expression.text)) {
          callCount++;
          const initArg = node.arguments[1];
          const ctxArg = node.arguments[2];
          const hasProp = (arg, prop) =>
            arg &&
            ts.isObjectLiteralExpression(arg) &&
            arg.properties.some(
              (p) =>
                (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
                ((ts.isIdentifier(p.name) && p.name.text === prop) || (ts.isStringLiteral(p.name) && p.name.text === prop)),
            );
          const hasSignal = hasProp(initArg, 'signal');
          const hasTimeout = hasProp(ctxArg, 'timeoutMs');
          if (!hasSignal && !hasTimeout) {
            errs.push(`${rel}:${node.expression.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    if (callCount < 6) errs.push(`callCount-too-low=${callCount}`);
    ok('C6 AST 出站超时必填守卫（全仓 6 处调用均显式传 signal 或 timeoutMs）', errs.length === 0, `calls=${callCount} ${errs.join('; ')}`);
  }

  const pass = results.filter((r) => r.pass).length;
  const total = results.length;
  console.log(`\n摘要：${pass}/${total} 通过`);
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(pass === total && total === 31 ? 0 : 1);
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
