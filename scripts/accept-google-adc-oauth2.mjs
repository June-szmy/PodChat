import './lib/isolate.mjs';
// v1.15.0 Google Cloud ADC / OAuth2 认证模式 · 专项验收（20 项）
//
// 依据：docs/design/20261220/DESIGN-20261220-google-adc-oauth2-draft.md §3 & §5（v2.1 定稿）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-google-adc-oauth2.mjs
//
// by 知鱼
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `google-adc-oauth2-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 320)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function safeImport(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return { ok: false, mod: null, error: `文件不存在: ${rel}` };
  try {
    const mod = await import(pathToFileURL(full).href);
    return { ok: true, mod, error: null };
  } catch (err) {
    return { ok: false, mod: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function sendGeminiSse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
}

async function drainStream(adapter, req, cfg) {
  let text = '';
  let usage = null;
  let finishReason = null;
  for await (const c of adapter.stream(req, cfg)) {
    if (c.delta) text += c.delta;
    if (c.usage) usage = c.usage;
    if (c.finishReason) finishReason = c.finishReason;
  }
  return { text, usage, finishReason };
}

function parseExtra(row) {
  if (!row) return {};
  if (row.extra && typeof row.extra === 'object') return row.extra;
  if (typeof row.extra_json === 'string' && row.extra_json.trim()) {
    try {
      return JSON.parse(row.extra_json);
    } catch {
      return {};
    }
  }
  return {};
}

function extractKeySnippet(pem) {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return body.slice(12, 32);
}

// 动态生成两把 RSA-2048 测试密钥（零静态硬编码私钥）
const saKey1 = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const saKey2 = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function makeSaJson(overrides = {}) {
  return {
    type: 'service_account',
    project_id: 'demo-proj-1',
    private_key_id: 'kid-fixed-001',
    private_key: saKey1.privateKey,
    client_email: 'sa-demo@demo-proj-1.iam.gserviceaccount.com',
    client_id: '100000000000000000001',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...overrides,
  };
}

function makeAuthorizedUserJson(overrides = {}) {
  return {
    type: 'authorized_user',
    client_id: 'demo-client-id.apps.googleusercontent.com',
    client_secret: 'GOCSPX-demo-secret-xyz987',
    refresh_token: '1//0g-demo-refresh-token-abc123',
    quota_project_id: 'quota-proj-42',
    ...overrides,
  };
}

// 动态导入服务端模块（在 useDataDir + assertIsolated 之后）
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { APP_VERSION } = await import('../apps/server/src/version.ts');
const { setPassphrase, lock, unlockWithPassphrase, changePassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { adapterFor, providerConfig, VaultLockedError } = await import('../apps/server/src/providers/index.ts');
const { backupDb } = await import('../apps/server/src/core/backup.ts');
const { resetOutboundAgents, setOutboundProxyResolver } = await import('../apps/server/src/core/outbound.ts');
const { installProxyResolver } = await import('../apps/server/src/core/proxy-config.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { callVision, writeVisionConfig } = await import('../apps/server/src/core/vision.ts');

// 先红友好：批 1b 尚未落地 google-auth.ts 时不直接顶层崩溃，让 20 项断言完整跑出明确失败原因
const googleAuthRes = await safeImport('apps/server/src/providers/google-auth.ts');
const googleAuth = googleAuthRes.mod ?? {};

function isLockedError(err) {
  if (!err) return false;
  if (err instanceof VaultLockedError) return true;
  if (err.code === 'LOCKED') return true;
  return /LOCKED|锁定/i.test(String(err.message ?? err));
}

function isAbortError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 'ABORT_ERR') return true;
  return /abort|取消|中止/i.test(String(err.message ?? err));
}

async function main() {
  console.log('\n=== v1.15.0 Google Cloud ADC / OAuth2 认证模式验收（20 项）===\n');
  ensureDirs();
  migrate();
  const initialPass = `adc-pass-${Date.now() % 1000000}`;
  let currentPass = initialPass;
  await setPassphrase(currentPass);
  installProxyResolver();

  const savedEnv = {
    PODCHAT_ISOLATED_TEST: process.env.PODCHAT_ISOLATED_TEST,
    PODCHAT_TEST_OAUTH_TOKEN_URL: process.env.PODCHAT_TEST_OAUTH_TOKEN_URL,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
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

  // ---------------------------------------------------------------- Mock OAuth2 Server
  const oauthState = {
    hits: 0,
    seq: 0,
    requests: [],
    delayMs: 0,
    expiresIn: 3600,
    onRequest: null,
  };
  const oauthSrv = http.createServer(async (req, res) => {
    const rawBody = await readBody(req);
    const params = Object.fromEntries(new URLSearchParams(rawBody).entries());
    oauthState.hits += 1;
    const hitIndex = oauthState.hits;
    const seq = ++oauthState.seq;
    const token = `ya29.mock-token-${seq}`;
    const entry = {
      at: Date.now(),
      hitIndex,
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      params,
      issuedToken: token,
    };
    oauthState.requests.push(entry);

    let delay = oauthState.delayMs;
    if (typeof oauthState.onRequest === 'function') {
      const override = oauthState.onRequest(entry);
      if (typeof override?.delayMs === 'number') delay = override.delayMs;
    }

    const send = () => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: token,
          token_type: 'Bearer',
          expires_in: oauthState.expiresIn,
        }),
      );
    };

    if (delay > 0) {
      const t = setTimeout(send, delay);
      res.on('close', () => clearTimeout(t));
    } else {
      send();
    }
  });
  const oauthPort = await freePort(15800);
  await new Promise((resolve) => oauthSrv.listen(oauthPort, '127.0.0.1', resolve));
  const oauthTokenUrl = `http://127.0.0.1:${oauthPort}/token`;

  process.env.PODCHAT_ISOLATED_TEST = '1';
  process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = oauthTokenUrl;

  // ---------------------------------------------------------------- Mock Vertex Server
  const vertexState = {
    requests: [],
    streamStatuses: [],
    modelsStatus: 200,
    publisherModels: null,
    streamText: 'Vertex OAuth2 回复成功',
  };
  const vertexSrv = http.createServer(async (req, res) => {
    const rawBody = await readBody(req);
    let body = null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      body = null;
    }
    vertexState.requests.push({
      at: Date.now(),
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    if (req.url?.includes(':streamGenerateContent')) {
      const status = vertexState.streamStatuses.length > 0 ? vertexState.streamStatuses.shift() : 200;
      if (status !== 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: status, message: `mock vertex status ${status}` } }));
        return;
      }
      sendGeminiSse(res, [
        {
          modelVersion: 'gemini-2.5-flash',
          candidates: [{ content: { role: 'model', parts: [{ text: vertexState.streamText }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 9 },
        },
      ]);
      return;
    }

    if (req.url?.startsWith('/v1beta1/publishers/google/models')) {
      if (vertexState.modelsStatus !== 200) {
        res.writeHead(vertexState.modelsStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: vertexState.modelsStatus, message: 'models endpoint not found' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          publisherModels: vertexState.publisherModels ?? [{ name: 'publishers/google/models/gemini-2.5-flash' }],
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 404, message: 'unknown route' } }));
  });
  const vertexPort = await freePort(15820);
  await new Promise((resolve) => vertexSrv.listen(vertexPort, '127.0.0.1', resolve));
  const vertexBaseUrl = `http://127.0.0.1:${vertexPort}/v1/projects/demo-proj-1/locations/us-central1/publishers/google`;

  // ---------------------------------------------------------------- 本地可观测 HTTP Proxy 桩
  const proxyState = { hits: 0, requests: [] };
  const proxySrv = http.createServer((req, res) => {
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('bad proxy url');
      return;
    }
    proxyState.hits += 1;
    proxyState.requests.push({
      at: Date.now(),
      method: req.method,
      url: req.url,
      host: u.hostname,
      path: `${u.pathname}${u.search}`,
    });
    const fwd = { ...req.headers };
    delete fwd['proxy-authorization'];
    delete fwd['proxy-connection'];
    const upReq = http.request(
      {
        host: '127.0.0.1',
        port: oauthPort,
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
  const proxyPort = await freePort(15840);
  await new Promise((resolve) => proxySrv.listen(proxyPort, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${proxyPort}/`;

  // ---------------------------------------------------------------- Fastify App
  const appPort = await freePort(15860);
  const app = buildFastify(appPort);
  registerRoutes(app, { version: APP_VERSION, startedAt: Date.now(), port: appPort, instanceId: 'google-adc-test' });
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

  const adapter = adapterFor('gemini');
  const saJson1 = makeSaJson();
  const auJson = makeAuthorizedUserJson();
  const saKeySnippet1 = extractKeySnippet(saKey1.privateKey);
  const saKeySnippet2 = extractKeySnippet(saKey2.privateKey);

  let saProvId = null;
  let auProvId = null;

  try {
    // ================================================================ #1 SA RS256 保存与脱敏
    try {
      const r = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Vertex SA',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: JSON.stringify(saJson1),
          extra: { authMode: 'service_account' },
        }),
      });
      saProvId = r.body?.id ?? null;
      const list = await api('/api/providers');
      const created = Array.isArray(list.body) ? list.body.find((p) => p.id === saProvId) : null;
      const meta = parseExtra(created ?? r.body)?.oauthMeta ?? {};
      const noLeak =
        !r.text.includes('BEGIN PRIVATE KEY') &&
        !r.text.includes(saKeySnippet1) &&
        !list.text.includes('BEGIN PRIVATE KEY') &&
        !list.text.includes(saKeySnippet1);
      ok(
        '#1 SA RS256 保存与脱敏：提取 clientEmail/projectId 且零私钥密文泄露',
        r.status === 200 &&
          !!saProvId &&
          meta.clientEmail === saJson1.client_email &&
          meta.projectId === saJson1.project_id &&
          noLeak,
        `status=${r.status} meta=${JSON.stringify(meta)} noLeak=${noLeak}`,
      );
    } catch (e) {
      ok('#1 SA RS256 保存与脱敏：提取 clientEmail/projectId 且零私钥密文泄露', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #2 SA RS256 端到端换票与流式
    try {
      if (!saProvId) throw new Error('前置 SA provider 创建失败');
      oauthState.hits = 0;
      oauthState.requests.length = 0;
      vertexState.requests.length = 0;
      vertexState.streamStatuses = [];

      const out = await drainStream(
        adapter,
        { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello vertex sa' }] },
        providerConfig(saProvId),
      );

      const oReq = oauthState.requests[0];
      const vReq = vertexState.requests[0];
      const assertion = oReq?.params?.assertion ?? '';
      const parts = assertion.split('.');
      let jwtOk = false;
      let jwtDetail = '';
      if (parts.length === 3) {
        const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        const sigOk = crypto.verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          saKey1.publicKey,
          Buffer.from(parts[2], 'base64url'),
        );
        jwtOk =
          sigOk &&
          header.alg === 'RS256' &&
          payload.iss === saJson1.client_email &&
          payload.aud === 'https://oauth2.googleapis.com/token' &&
          typeof payload.scope === 'string' &&
          payload.scope.includes('cloud-platform') &&
          payload.exp - payload.iat === 3600;
        jwtDetail = JSON.stringify({ sigOk, alg: header.alg, iss: payload.iss, aud: payload.aud, scope: payload.scope, ttl: payload.exp - payload.iat });
      }
      const grantOk = oReq?.params?.grant_type === 'urn:ietf:params:oauth:grant-type:jwt-bearer';
      const vertexOk =
        vReq?.headers?.authorization === `Bearer ${oReq?.issuedToken}` &&
        !('x-goog-api-key' in (vReq?.headers ?? {})) &&
        out.text === vertexState.streamText;

      ok(
        '#2 SA RS256 端到端换票与流式：JWT 验签通过且 Vertex 仅收 Bearer 头',
        grantOk && jwtOk && vertexOk,
        `grantOk=${grantOk} jwt=${jwtDetail} auth=${vReq?.headers?.authorization} hasApiKey=${'x-goog-api-key' in (vReq?.headers ?? {})} text=${out.text}`,
      );
    } catch (e) {
      ok('#2 SA RS256 端到端换票与流式：JWT 验签通过且 Vertex 仅收 Bearer 头', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #3 Authorized User ADC 保存与端到端
    try {
      oauthState.hits = 0;
      oauthState.requests.length = 0;
      vertexState.requests.length = 0;

      const r = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Vertex Authorized User',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: JSON.stringify(auJson),
          extra: { authMode: 'adc_authorized_user' },
        }),
      });
      auProvId = r.body?.id ?? null;
      const out = auProvId
        ? await drainStream(
            adapter,
            { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello au' }] },
            providerConfig(auProvId),
          )
        : null;

      const oReq = oauthState.requests[0];
      const vReq = vertexState.requests[0];
      const oauthOk =
        oReq?.params?.grant_type === 'refresh_token' &&
        oReq?.params?.client_id === auJson.client_id &&
        oReq?.params?.client_secret === auJson.client_secret &&
        oReq?.params?.refresh_token === auJson.refresh_token;
      const vertexOk =
        vReq?.headers?.authorization === `Bearer ${oReq?.issuedToken}` &&
        vReq?.headers?.['x-goog-user-project'] === auJson.quota_project_id &&
        !('x-goog-api-key' in (vReq?.headers ?? {})) &&
        out?.text === vertexState.streamText;
      const noLeak = !r.text.includes(auJson.refresh_token) && !r.text.includes(auJson.client_secret);

      ok(
        '#3 Authorized User ADC 保存与端到端：refresh_token 换票并附带 x-goog-user-project',
        r.status === 200 && !!auProvId && oauthOk && vertexOk && noLeak,
        `status=${r.status} oauthOk=${oauthOk} vertexOk=${vertexOk} quotaHdr=${vReq?.headers?.['x-goog-user-project']} noLeak=${noLeak}`,
      );
    } catch (e) {
      ok('#3 Authorized User ADC 保存与端到端：refresh_token 换票并附带 x-goog-user-project', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #4 adc_file env 模式读取与换票
    try {
      const adcEnvPath = path.join(DATA, 'adc-env-sa.json');
      fs.writeFileSync(adcEnvPath, JSON.stringify(saJson1), 'utf8');
      process.env.GOOGLE_APPLICATION_CREDENTIALS = adcEnvPath;

      oauthState.hits = 0;
      oauthState.requests.length = 0;
      vertexState.requests.length = 0;

      const r = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Vertex ADC Env',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'adc_file', oauthMeta: { adcSource: 'env' } },
        }),
      });
      const envProvId = r.body?.id ?? null;
      const dbRow = envProvId ? getDb().prepare('SELECT api_key_enc FROM providers WHERE id = ?').get(envProvId) : null;
      const out = envProvId
        ? await drainStream(
            adapter,
            { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello adc env' }] },
            providerConfig(envProvId),
          )
        : null;
      const oReq = oauthState.requests[0];
      const vReq = vertexState.requests[0];

      ok(
        '#4 adc_file env 模式读取与换票：库中 api_key_enc 为 NULL 且换票成功',
        r.status === 200 &&
          !!envProvId &&
          dbRow?.api_key_enc === null &&
          oReq?.params?.grant_type === 'urn:ietf:params:oauth:grant-type:jwt-bearer' &&
          vReq?.headers?.authorization === `Bearer ${oReq?.issuedToken}` &&
          out?.text === vertexState.streamText,
        `status=${r.status} apiKeyEnc=${dbRow?.api_key_enc} hits=${oauthState.hits} auth=${vReq?.headers?.authorization}`,
      );
    } catch (e) {
      ok('#4 adc_file env 模式读取与换票：库中 api_key_enc 为 NULL 且换票成功', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #5 adc_file gcloud_default 路径读取
    try {
      const gcloudBase = path.join(DATA, 'fake-gcloud-config');
      const gcloudDir = path.join(gcloudBase, 'gcloud');
      fs.mkdirSync(gcloudDir, { recursive: true });
      fs.writeFileSync(path.join(gcloudDir, 'application_default_credentials.json'), JSON.stringify(auJson), 'utf8');
      if (process.platform === 'win32') {
        process.env.APPDATA = gcloudBase;
      } else {
        process.env.XDG_CONFIG_HOME = gcloudBase;
      }

      oauthState.hits = 0;
      oauthState.requests.length = 0;
      vertexState.requests.length = 0;

      const r = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Vertex ADC Gcloud Default',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'adc_file', oauthMeta: { adcSource: 'gcloud_default' } },
        }),
      });
      const gcloudProvId = r.body?.id ?? null;
      const out = gcloudProvId
        ? await drainStream(
            adapter,
            { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hello gcloud adc' }] },
            providerConfig(gcloudProvId),
          )
        : null;
      const oReq = oauthState.requests[0];
      const vReq = vertexState.requests[0];

      ok(
        '#5 adc_file gcloud_default 路径读取（Windows APPDATA / POSIX XDG_CONFIG_HOME）',
        r.status === 200 &&
          !!gcloudProvId &&
          oReq?.params?.grant_type === 'refresh_token' &&
          vReq?.headers?.authorization === `Bearer ${oReq?.issuedToken}` &&
          out?.text === vertexState.streamText,
        `status=${r.status} platform=${process.platform} hits=${oauthState.hits} auth=${vReq?.headers?.authorization}`,
      );
    } catch (e) {
      ok('#5 adc_file gcloud_default 路径读取（Windows APPDATA / POSIX XDG_CONFIG_HOME）', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #6 adc_file 拒绝自定义路径 & scopes 白名单校验
    try {
      const badSource = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Bad ADC Source',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'adc_file', oauthMeta: { adcSource: 'arbitrary' } },
        }),
      });
      const badPathTop = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Bad ADC Path Top',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'adc_file', adcPath: '/etc/passwd', oauthMeta: { adcSource: 'env' } },
        }),
      });
      const badPathMeta = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Bad ADC Path Meta',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'adc_file', oauthMeta: { adcSource: 'env', filePath: '/tmp/evil.json' } },
        }),
      });
      const badScope = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Bad Scope',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: JSON.stringify(saJson1),
          extra: { authMode: 'service_account', oauthMeta: { scopes: ['https://evil.example/auth/cloud-platform'] } },
        }),
      });
      const badMode = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Bad Auth Mode',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          extra: { authMode: 'unknown_mode_xyz' },
        }),
      });

      const pass =
        badSource.status === 400 &&
        badPathTop.status === 400 &&
        badPathMeta.status === 400 &&
        badScope.status === 400 &&
        badMode.status === 400 &&
        badMode.text.includes('INVALID_AUTH_MODE');

      ok(
        '#6 adc_file 拒绝自定义路径 & scopes 白名单与未知 authMode 校验均返 400',
        pass,
        `badSource=${badSource.status} badPathTop=${badPathTop.status} badPathMeta=${badPathMeta.status} badScope=${badScope.status} badMode=${badMode.status}:${badMode.text.slice(0, 80)}`,
      );
    } catch (e) {
      ok('#6 adc_file 拒绝自定义路径 & scopes 白名单与未知 authMode 校验均返 400', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #7 非隔离态严格忽略 PODCHAT_TEST_OAUTH_TOKEN_URL
    try {
      if (typeof googleAuth.resolveOAuthTokenUrl !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少导出 resolveOAuthTokenUrl');
      }
      const isolatedUrl = googleAuth.resolveOAuthTokenUrl();
      let prodUrl = '';
      try {
        delete process.env.PODCHAT_ISOLATED_TEST;
        prodUrl = googleAuth.resolveOAuthTokenUrl();
      } finally {
        process.env.PODCHAT_ISOLATED_TEST = '1';
      }
      ok(
        '#7 非隔离态严格忽略 PODCHAT_TEST_OAUTH_TOKEN_URL，恒返官方换票地址',
        isolatedUrl === oauthTokenUrl && prodUrl === 'https://oauth2.googleapis.com/token',
        `isolated=${isolatedUrl} prod=${prodUrl}`,
      );
    } catch (e) {
      ok('#7 非隔离态严格忽略 PODCHAT_TEST_OAUTH_TOKEN_URL，恒返官方换票地址', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #8 token_uri SSRF 拦截
    try {
      const rLoopback = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'SSRF Loopback',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: JSON.stringify(makeSaJson({ token_uri: 'http://127.0.0.1:9999/steal' })),
          extra: { authMode: 'service_account' },
        }),
      });
      const rEvil = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'SSRF Evil',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: JSON.stringify(makeSaJson({ token_uri: 'https://evil.example/token' })),
          extra: { authMode: 'service_account' },
        }),
      });
      ok(
        '#8 token_uri SSRF 拦截：非官方 token_uri 保存阶段直接返 400 INVALID_TOKEN_URI',
        rLoopback.status === 400 &&
          rLoopback.text.includes('INVALID_TOKEN_URI') &&
          rEvil.status === 400 &&
          rEvil.text.includes('INVALID_TOKEN_URI'),
        `loopback=${rLoopback.status}:${rLoopback.text.slice(0, 80)} evil=${rEvil.status}:${rEvil.text.slice(0, 80)}`,
      );
    } catch (e) {
      ok('#8 token_uri SSRF 拦截：非官方 token_uri 保存阶段直接返 400 INVALID_TOKEN_URI', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #9 Single-Flight 5 路并发去重
    try {
      if (typeof googleAuth.getGoogleAccessToken !== 'function' || typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;
      oauthState.delayMs = 80;
      oauthState.expiresIn = 3600;
      try {
        const tokens = await Promise.all(
          Array.from({ length: 5 }, () => googleAuth.getGoogleAccessToken(providerConfig(saProvId))),
        );
        const uniq = new Set(tokens);
        ok(
          '#9 Single-Flight 5 路并发去重：mock OAuth2 仅收 1 次请求且 5 路同 token',
          oauthState.hits === 1 && uniq.size === 1 && typeof tokens[0] === 'string' && tokens[0].startsWith('ya29.'),
          `hits=${oauthState.hits} uniq=${uniq.size} sample=${tokens[0]}`,
        );
      } finally {
        oauthState.delayMs = 0;
      }
    } catch (e) {
      ok('#9 Single-Flight 5 路并发去重：mock OAuth2 仅收 1 次请求且 5 路同 token', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #10 Single-Flight 取消隔离
    try {
      if (typeof googleAuth.getGoogleAccessToken !== 'function' || typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;
      oauthState.delayMs = 150;
      try {
        const acA = new AbortController();
        const t0 = Date.now();
        const pA = googleAuth.getGoogleAccessToken(providerConfig(saProvId), { signal: acA.signal }).then(
          (v) => ({ ok: true, v, elapsed: Date.now() - t0 }),
          (err) => ({ ok: false, err, elapsed: Date.now() - t0 }),
        );
        const pB = googleAuth.getGoogleAccessToken(providerConfig(saProvId)).then(
          (v) => ({ ok: true, v }),
          (err) => ({ ok: false, err }),
        );
        setTimeout(() => acA.abort(), 30);
        const [resA, resB] = await Promise.all([pA, pB]);
        ok(
          '#10 Single-Flight 取消隔离：abort A 立即抛 AbortError，B 仍正常拿到 token',
          !resA.ok &&
            isAbortError(resA.err) &&
            resA.elapsed < 130 &&
            resB.ok &&
            typeof resB.v === 'string' &&
            resB.v.startsWith('ya29.') &&
            oauthState.hits === 1,
          `A=${JSON.stringify({ ok: resA.ok, elapsed: resA.elapsed, err: resA.err?.name ?? resA.err?.message })} B=${JSON.stringify({ ok: resB.ok, v: resB.v })} hits=${oauthState.hits}`,
        );
      } finally {
        oauthState.delayMs = 0;
      }
    } catch (e) {
      ok('#10 Single-Flight 取消隔离：abort A 立即抛 AbortError，B 仍正常拿到 token', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #11 临期主动刷新（300s 窗口）
    try {
      if (typeof googleAuth.getGoogleAccessToken !== 'function' || typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;
      oauthState.expiresIn = 200;
      try {
        const tok1 = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
        const hits1 = oauthState.hits;
        const tok2 = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
        const hits2 = oauthState.hits;
        ok(
          '#11 临期主动刷新（300s 窗口）：expires_in=200 二次调用立即触发换票',
          hits1 === 1 && hits2 === 2 && tok1 !== tok2,
          `hits1=${hits1} hits2=${hits2} tok1=${tok1} tok2=${tok2}`,
        );
      } finally {
        oauthState.expiresIn = 3600;
      }
    } catch (e) {
      ok('#11 临期主动刷新（300s 窗口）：expires_in=200 二次调用立即触发换票', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #12 401 刷新一次自动恢复
    try {
      if (typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 invalidateGoogleTokenCache');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;
      vertexState.requests.length = 0;
      vertexState.streamStatuses = [401, 200];

      const out = await drainStream(
        adapter,
        { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'test 401 recover' }] },
        providerConfig(saProvId),
      );
      const auth0 = vertexState.requests[0]?.headers?.authorization;
      const auth1 = vertexState.requests[1]?.headers?.authorization;
      ok(
        '#12 401 刷新一次自动恢复：首请求 401 自动清缓存重换票一次并成功输出',
        out.text === vertexState.streamText && oauthState.hits === 2 && vertexState.requests.length === 2 && auth0 !== auth1,
        `hits=${oauthState.hits} vReqs=${vertexState.requests.length} auth0=${auth0} auth1=${auth1} text=${out.text}`,
      );
    } catch (e) {
      ok('#12 401 刷新一次自动恢复：首请求 401 自动清缓存重换票一次并成功输出', false, e instanceof Error ? e.message : String(e));
    } finally {
      vertexState.streamStatuses = [];
    }

    // ================================================================ #13 连续两次 401 立即失败防死循环
    try {
      if (typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 invalidateGoogleTokenCache');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;
      vertexState.requests.length = 0;
      vertexState.streamStatuses = [401, 401, 401, 401];

      let threw = null;
      try {
        await drainStream(
          adapter,
          { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'test double 401' }] },
          providerConfig(saProvId),
        );
      } catch (e) {
        threw = e;
      }
      ok(
        '#13 连续两次 401 立即失败防死循环：抛错且换票次数严格 <= 2',
        !!threw && oauthState.hits >= 1 && oauthState.hits <= 2 && vertexState.requests.length <= 2,
        `threw=${threw?.message ?? 'none'} oauthHits=${oauthState.hits} vReqs=${vertexState.requests.length}`,
      );
    } catch (e) {
      ok('#13 连续两次 401 立即失败防死循环：抛错且换票次数严格 <= 2', false, e instanceof Error ? e.message : String(e));
    } finally {
      vertexState.streamStatuses = [];
    }

    // ================================================================ #14 Vault 上锁 vs 在途慢换票竞态（核心安全断言）
    try {
      if (
        typeof googleAuth.getGoogleAccessToken !== 'function' ||
        typeof googleAuth.invalidateGoogleTokenCache !== 'function' ||
        typeof googleAuth.getGoogleTokenCacheStats !== 'function'
      ) {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache();
      oauthState.hits = 0;
      oauthState.delayMs = 300;
      try {
        const cfgSnap = providerConfig(saProvId);
        const pending = googleAuth.getGoogleAccessToken(cfgSnap).then(
          (v) => ({ ok: true, v }),
          (err) => ({ ok: false, err }),
        );
        await sleep(80);
        await lock();
        const inFlightRes = await pending;
        await sleep(400);
        const statsAfter = googleAuth.getGoogleTokenCacheStats();
        const lockedTestRes = await api(`/api/providers/${saProvId}/test`, { method: 'POST' });

        ok(
          '#14 Vault 上锁 vs 在途慢换票竞态：抛 LOCKED、绝不回填缓存且后续返 423',
          !inFlightRes.ok &&
            isLockedError(inFlightRes.err) &&
            statsAfter?.size === 0 &&
            lockedTestRes.status === 423,
          `inFlight=${JSON.stringify({ ok: inFlightRes.ok, code: inFlightRes.err?.code, msg: inFlightRes.err?.message })} cache=${JSON.stringify(statsAfter)} testStatus=${lockedTestRes.status}`,
        );
      } finally {
        oauthState.delayMs = 0;
        await unlockWithPassphrase(currentPass);
      }
    } catch (e) {
      ok('#14 Vault 上锁 vs 在途慢换票竞态：抛 LOCKED、绝不回填缓存且后续返 423', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #15 401 重试途中上锁竞态
    try {
      if (
        typeof googleAuth.invalidateGoogleTokenCache !== 'function' ||
        typeof googleAuth.getGoogleTokenCacheStats !== 'function'
      ) {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache();
      oauthState.hits = 0;
      oauthState.delayMs = 0;
      vertexState.streamStatuses = [401, 200];
      let lockPromise = null;
      oauthState.onRequest = (entry) => {
        if (entry.hitIndex === 2) {
          lockPromise = sleep(40).then(() => lock());
          return { delayMs: 250 };
        }
        return undefined;
      };
      try {
        let threw = null;
        try {
          await drainStream(
            adapter,
            { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'test 401 lock race' }] },
            providerConfig(saProvId),
          );
        } catch (e) {
          threw = e;
        }
        if (lockPromise) await lockPromise;
        await sleep(320);
        const statsAfter = googleAuth.getGoogleTokenCacheStats();
        ok(
          '#15 401 重试途中上锁竞态：以锁定失败且响应返回后缓存绝不回填',
          !!threw && isLockedError(threw) && statsAfter?.size === 0,
          `threw=${threw?.code ?? threw?.message ?? 'none'} cache=${JSON.stringify(statsAfter)} hits=${oauthState.hits}`,
        );
      } finally {
        oauthState.onRequest = null;
        vertexState.streamStatuses = [];
        await unlockWithPassphrase(currentPass);
      }
    } catch (e) {
      ok('#15 401 重试途中上锁竞态：以锁定失败且响应返回后缓存绝不回填', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #16 全量凭据指纹防换私钥/换项目误命中
    try {
      if (typeof googleAuth.getGoogleAccessToken !== 'function' || typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      googleAuth.invalidateGoogleTokenCache(saProvId);
      oauthState.hits = 0;

      const tokA = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
      const hitsA = oauthState.hits;

      // 保持完全相同的 client_email 与 private_key_id，仅替换 private_key
      const putKey = await api(`/api/providers/${saProvId}`, {
        method: 'PUT',
        body: JSON.stringify({
          api_key: JSON.stringify(makeSaJson({ private_key: saKey2.privateKey })),
          extra: { authMode: 'service_account' },
        }),
      });
      const tokB = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
      const hitsB = oauthState.hits;

      // 保持私钥不变，仅替换 project_id
      const putProj = await api(`/api/providers/${saProvId}`, {
        method: 'PUT',
        body: JSON.stringify({
          api_key: JSON.stringify(makeSaJson({ private_key: saKey2.privateKey, project_id: 'demo-proj-2' })),
          extra: { authMode: 'service_account' },
        }),
      });
      const tokC = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
      const hitsC = oauthState.hits;

      ok(
        '#16 全量凭据指纹防换私钥/换项目误命中：同 email/kid 换私钥或换 project 均立即重换票',
        putKey.status === 200 &&
          putProj.status === 200 &&
          hitsA === 1 &&
          hitsB === 2 &&
          hitsC === 3 &&
          tokA !== tokB &&
          tokB !== tokC,
        `hits=${hitsA}->${hitsB}->${hitsC} tokens=${tokA}/${tokB}/${tokC}`,
      );
    } catch (e) {
      ok('#16 全量凭据指纹防换私钥/换项目误命中：同 email/kid 换私钥或换 project 均立即重换票', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #17 改密重包后正常换票
    try {
      if (
        typeof googleAuth.getGoogleAccessToken !== 'function' ||
        typeof googleAuth.getGoogleTokenCacheStats !== 'function'
      ) {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      const tokBefore = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
      const nextPass = `adc-next-${Date.now() % 1000000}`;
      let changed = false;
      try {
        const ch = await changePassphrase(currentPass, nextPass);
        changed = ch.ok === true;
        const statsAfterChange = googleAuth.getGoogleTokenCacheStats();
        await lock();
        const ul = await unlockWithPassphrase(nextPass);
        const tokAfter = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
        ok(
          '#17 改密重包后正常换票：清旧内存缓存并能用新口令解密 SA JSON 重新换票',
          ch.ok === true &&
            statsAfterChange?.size === 0 &&
            ul.ok === true &&
            typeof tokAfter === 'string' &&
            tokAfter.startsWith('ya29.') &&
            tokAfter !== tokBefore,
          `change=${JSON.stringify(ch)} cacheAfterChange=${JSON.stringify(statsAfterChange)} unlock=${JSON.stringify(ul)} tokAfter=${tokAfter}`,
        );
      } finally {
        if (changed) {
          await unlockWithPassphrase(nextPass);
          const back = await changePassphrase(nextPass, currentPass);
          if (!back.ok) currentPass = nextPass;
        }
      }
    } catch (e) {
      ok('#17 改密重包后正常换票：清旧内存缓存并能用新口令解密 SA JSON 重新换票', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #18 备份擦除 + 零密文泄露 + 未知 authMode fail-closed
    try {
      const sentinelSecret = 'AIza-SENTINEL-LEAK-CHECK-987654321';
      const weirdProv = await api('/api/providers', {
        method: 'POST',
        body: JSON.stringify({
          label: 'Weird Mode Gemini',
          kind: 'gemini',
          base_url: vertexBaseUrl,
          api_key: sentinelSecret,
        }),
      });
      const weirdId = weirdProv.body?.id ?? null;
      if (weirdId) {
        getDb().prepare('UPDATE providers SET extra_json = ? WHERE id = ?').run(JSON.stringify({ authMode: 'weird' }), weirdId);
      }

      const backupPath = backupDb();
      let backupLeaks = -1;
      const bdb = new DatabaseSync(backupPath, { readOnly: true });
      try {
        const row = bdb
          .prepare('SELECT COUNT(*) AS c FROM providers WHERE api_key_enc IS NOT NULL OR key_dek_enc IS NOT NULL')
          .get();
        backupLeaks = Number(row?.c ?? -1);
      } finally {
        bdb.close();
      }

      const boot = await api('/api/bootstrap');
      const provs = await api('/api/providers');
      const forbidden = [
        'BEGIN PRIVATE KEY',
        saKeySnippet1,
        saKeySnippet2,
        auJson.refresh_token,
        auJson.client_secret,
        sentinelSecret,
        'AIz****4321',
      ];
      const noLeak = forbidden.every((needle) => !boot.text.includes(needle) && !provs.text.includes(needle));

      const bootWeird = Array.isArray(boot.body?.providers) ? boot.body.providers.find((p) => p.id === weirdId) : null;
      const listWeird = Array.isArray(provs.body) ? provs.body.find((p) => p.id === weirdId) : null;
      const failClosed =
        bootWeird?.api_key_masked === '(未知认证模式)' && listWeird?.api_key_masked === '(未知认证模式)';

      ok(
        '#18 备份擦除 + /api/bootstrap & /api/providers 零密文泄露 + 未知 authMode fail-closed',
        backupLeaks === 0 && noLeak && failClosed,
        `backupLeaks=${backupLeaks} noLeak=${noLeak} bootWeird=${bootWeird?.api_key_masked} listWeird=${listWeird?.api_key_masked}`,
      );
    } catch (e) {
      ok('#18 备份擦除 + /api/bootstrap & /api/providers 零密文泄露 + 未知 authMode fail-closed', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #19 Vertex 404 不误报连通
    try {
      if (!saProvId) throw new Error('前置 SA provider 不可用');
      vertexState.modelsStatus = 404;
      const r404 = await api(`/api/providers/${saProvId}/test`, { method: 'POST' });
      vertexState.modelsStatus = 200;
      const r200 = await api(`/api/providers/${saProvId}/test`, { method: 'POST' });

      ok(
        '#19 Vertex 404 不误报连通：404 返 ok=false 且注明 OAuth2 令牌获取成功；200 返 ok=true',
        r404.status === 200 &&
          r404.body?.ok === false &&
          typeof r404.body?.detail === 'string' &&
          r404.body.detail.includes('OAuth2 令牌获取成功') &&
          r200.status === 200 &&
          r200.body?.ok === true,
        `404=${JSON.stringify(r404.body)} 200=${JSON.stringify(r200.body)}`,
      );
    } catch (e) {
      ok('#19 Vertex 404 不误报连通：404 返 ok=false 且注明 OAuth2 令牌获取成功；200 返 ok=true', false, e instanceof Error ? e.message : String(e));
    } finally {
      vertexState.modelsStatus = 200;
    }

    // ================================================================ #20 本地真实 HTTP 代理桩穿透 + Vision 联动
    try {
      if (typeof googleAuth.getGoogleAccessToken !== 'function' || typeof googleAuth.invalidateGoogleTokenCache !== 'function') {
        throw new Error(googleAuthRes.error ?? '缺少 google-auth 导出');
      }
      if (!saProvId) throw new Error('前置 SA provider 不可用');

      // ① 代理桩穿透（非回环假域名避开 outbound Layer 2 loopback 直连）
      const putProxy = await api(`/api/providers/${saProvId}/proxy`, {
        method: 'PUT',
        body: JSON.stringify({ mode: 'proxy', url: proxyUrl, noProxyMode: 'clear' }),
      });
      proxyState.hits = 0;
      proxyState.requests.length = 0;
      googleAuth.invalidateGoogleTokenCache(saProvId);
      process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = 'http://oauth2.mock.invalid/token';

      let proxiedToken = '';
      try {
        proxiedToken = await googleAuth.getGoogleAccessToken(providerConfig(saProvId));
      } finally {
        process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = oauthTokenUrl;
        await api(`/api/providers/${saProvId}/proxy`, {
          method: 'PUT',
          body: JSON.stringify({ mode: 'direct' }),
        });
      }

      const proxyMatched =
        putProxy.status === 200 &&
        proxyState.hits >= 1 &&
        proxyState.requests.some((r) => r.method === 'POST' && r.host === 'oauth2.mock.invalid' && r.path === '/token') &&
        typeof proxiedToken === 'string' &&
        proxiedToken.startsWith('ya29.');

      // ② Vision 联动（1x1 PNG 经 OAuth2 Gemini provider 发至 mock Vertex）
      const png1x1 = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      const blobHash = writeBlob(png1x1, '.png');
      writeVisionConfig({
        mode: 'vlm',
        provider_id: saProvId,
        model_id: 'gemini-2.5-flash',
        maxTokens: 128,
        timeoutMs: 5000,
      });
      vertexState.requests.length = 0;
      vertexState.streamText = 'OAuth2 识图描述：一个测试像素';
      const vr = await callVision(blobHash, { force: true });
      const vReq = vertexState.requests[0];
      const visionOk =
        vr.ok === true &&
        vr.text === vertexState.streamText &&
        typeof vReq?.headers?.authorization === 'string' &&
        vReq.headers.authorization.startsWith('Bearer ') &&
        !('x-goog-api-key' in (vReq?.headers ?? {}));

      ok(
        '#20 本地真实 HTTP 代理桩穿透 + Vision 联动：换票经代理转发且识图走 Bearer 无 api-key 头',
        proxyMatched && visionOk,
        `proxyHits=${proxyState.hits} proxyReqs=${JSON.stringify(proxyState.requests)} vision=${JSON.stringify(vr)} vAuth=${vReq?.headers?.authorization}`,
      );
    } catch (e) {
      ok('#20 本地真实 HTTP 代理桩穿透 + Vision 联动：换票经代理转发且识图走 Bearer 无 api-key 头', false, e instanceof Error ? e.message : String(e));
    }

    // ================================================================ #21 前端纯函数：buildVertexPublisherUrl 与 parseGeminiAuthPreview
    try {
      const uiHelpersRes = await safeImport('apps/web/src/components/settings/providers/gemini-auth-helpers.ts');
      if (!uiHelpersRes.ok || !uiHelpersRes.mod) throw new Error(uiHelpersRes.error ?? '缺少 gemini-auth-helpers.ts');
      const { buildVertexPublisherUrl, parseGeminiAuthPreview } = uiHelpersRes.mod;

      const urlGlobal = buildVertexPublisherUrl(' my-proj ', ' GLOBAL ');
      const urlRegional = buildVertexPublisherUrl('my-proj', 'us-central1');
      const urlEmpty = buildVertexPublisherUrl('   ', 'global');

      const saOk = parseGeminiAuthPreview('service_account', JSON.stringify(saJson1));
      const auOk = parseGeminiAuthPreview('adc_authorized_user', JSON.stringify(auJson));
      const badUriSa = parseGeminiAuthPreview(
        'service_account',
        JSON.stringify({ ...saJson1, token_uri: 'http://127.0.0.1:9999/steal' }),
      );
      const badUriAu = parseGeminiAuthPreview(
        'adc_authorized_user',
        JSON.stringify({ ...auJson, token_uri: 'https://evil.example/token' }),
      );
      const missingSa = parseGeminiAuthPreview(
        'service_account',
        JSON.stringify({ type: 'service_account', client_email: 'a@b.iam.gserviceaccount.com' }),
      );
      const missingAu = parseGeminiAuthPreview(
        'adc_authorized_user',
        JSON.stringify({ type: 'authorized_user', client_id: 'cid', client_secret: 'sec' }),
      );

      ok(
        '#21 前端纯函数 buildVertexPublisherUrl 与 parseGeminiAuthPreview：global/地区 URL 与凭据预检',
        urlGlobal === 'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google' &&
          urlRegional === 'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google' &&
          urlEmpty === '' &&
          saOk.ok === true &&
          saOk.clientEmail === saJson1.client_email &&
          saOk.projectId === saJson1.project_id &&
          auOk.ok === true &&
          auOk.quotaProjectId === auJson.quota_project_id &&
          badUriSa.ok === false &&
          badUriAu.ok === false &&
          missingSa.ok === false &&
          missingAu.ok === false,
        JSON.stringify({ urlGlobal, urlRegional, saOk, auOk, badUriSa, badUriAu, missingSa, missingAu }),
      );
    } catch (e) {
      ok(
        '#21 前端纯函数 buildVertexPublisherUrl 与 parseGeminiAuthPreview：global/地区 URL 与凭据预检',
        false,
        e instanceof Error ? e.message : String(e),
      );
    }

    // ================================================================ #22 前端纯函数：buildGeminiProviderExtra 与 formatProviderCardKeyBadge
    try {
      const uiHelpersRes = await safeImport('apps/web/src/components/settings/providers/gemini-auth-helpers.ts');
      if (!uiHelpersRes.ok || !uiHelpersRes.mod) throw new Error(uiHelpersRes.error ?? '缺少 gemini-auth-helpers.ts');
      const { buildGeminiProviderExtra, parseGeminiAuthFromExtra, formatProviderCardKeyBadge } = uiHelpersRes.mod;

      const base = { headers: { 'X-Custom': '1' }, residueRecover: true, authMode: 'service_account', oauthMeta: { clientEmail: 'old@sa' } };
      const nonGemini = buildGeminiProviderExtra(base, 'openai-compat', {
        authMode: 'service_account',
        adcSource: 'env',
        quotaProjectId: 'q1',
        scopesText: '',
        oauthClientEmail: 'a@b',
        oauthProjectId: 'p1',
      });
      const apiKeyExtra = buildGeminiProviderExtra(base, 'gemini', {
        authMode: 'api_key',
        adcSource: 'env',
        quotaProjectId: 'q1',
        scopesText: '',
        oauthClientEmail: 'a@b',
        oauthProjectId: 'p1',
      });
      const saExtra = buildGeminiProviderExtra({ headers: { 'X-Custom': '1' } }, 'gemini', {
        authMode: 'service_account',
        adcSource: 'env',
        quotaProjectId: 'quota-1',
        scopesText: 'https://www.googleapis.com/auth/cloud-platform, https://www.googleapis.com/auth/generative-language',
        oauthClientEmail: 'sa@proj.iam.gserviceaccount.com',
        oauthProjectId: 'proj-1',
      });
      const auExtra = buildGeminiProviderExtra({ headers: { 'X-Custom': '1' } }, 'gemini', {
        authMode: 'adc_authorized_user',
        adcSource: 'env',
        quotaProjectId: 'quota-2',
        scopesText: '',
        oauthClientEmail: '',
        oauthProjectId: '',
      });
      const fileExtra = buildGeminiProviderExtra({ headers: { 'X-Custom': '1' } }, 'gemini', {
        authMode: 'adc_file',
        adcSource: 'gcloud_default',
        quotaProjectId: 'quota-3',
        scopesText: 'https://www.googleapis.com/auth/cloud-platform',
        oauthClientEmail: '',
        oauthProjectId: '',
      });
      const parsedFile = parseGeminiAuthFromExtra(fileExtra);
      const parsedFallback = parseGeminiAuthFromExtra({ authMode: 'unknown_mode' });

      const badgeAdc = formatProviderCardKeyBadge({ has_key: false, api_key_masked: 'ADC 文件 (env)' });
      const badgeEmpty = formatProviderCardKeyBadge({ has_key: false, api_key_masked: null });
      const badgeKey = formatProviderCardKeyBadge({ has_key: true, api_key_masked: null });

      ok(
        '#22 前端纯函数 buildGeminiProviderExtra 与 formatProviderCardKeyBadge：未知字段保留、4 模式与 adc_file 徽章',
        nonGemini.headers?.['X-Custom'] === '1' &&
          nonGemini.authMode === undefined &&
          nonGemini.oauthMeta === undefined &&
          apiKeyExtra.headers?.['X-Custom'] === '1' &&
          apiKeyExtra.oauthMeta === undefined &&
          (apiKeyExtra.authMode === undefined || apiKeyExtra.authMode === 'api_key') &&
          saExtra.authMode === 'service_account' &&
          saExtra.oauthMeta?.clientEmail === 'sa@proj.iam.gserviceaccount.com' &&
          saExtra.oauthMeta?.projectId === 'proj-1' &&
          saExtra.oauthMeta?.quotaProjectId === 'quota-1' &&
          Array.isArray(saExtra.oauthMeta?.scopes) &&
          saExtra.oauthMeta.scopes.length === 2 &&
          auExtra.authMode === 'adc_authorized_user' &&
          auExtra.oauthMeta?.quotaProjectId === 'quota-2' &&
          fileExtra.authMode === 'adc_file' &&
          fileExtra.oauthMeta?.adcSource === 'gcloud_default' &&
          parsedFile.authMode === 'adc_file' &&
          parsedFile.adcSource === 'gcloud_default' &&
          parsedFallback.authMode === 'api_key' &&
          badgeAdc.hasBadge === true &&
          badgeAdc.text === 'ADC 文件 (env)' &&
          badgeEmpty.hasBadge === false &&
          badgeEmpty.text === '无 key' &&
          badgeKey.hasBadge === true &&
          badgeKey.text === '已配置',
        JSON.stringify({ nonGemini, apiKeyExtra, saExtra, auExtra, fileExtra, badgeAdc, badgeEmpty }),
      );
    } catch (e) {
      ok(
        '#22 前端纯函数 buildGeminiProviderExtra 与 formatProviderCardKeyBadge：未知字段保留、4 模式与 adc_file 徽章',
        false,
        e instanceof Error ? e.message : String(e),
      );
    }

    // ================================================================ #23 ProvidersTab.tsx 源码契约
    try {
      const provSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/ProvidersTab.tsx'), 'utf8');
      const hasModes =
        provSrc.includes("'api_key'") &&
        provSrc.includes("'service_account'") &&
        provSrc.includes("'adc_authorized_user'") &&
        provSrc.includes("'adc_file'");
      const hasFileImport = /type="file"/.test(provSrc) && /\.json/.test(provSrc);
      const hasQuotaProject = provSrc.includes('quotaProjectId');
      const hasVertexHelper = provSrc.includes('buildVertexPublisherUrl(');
      const hasCardBadge = provSrc.includes('formatProviderCardKeyBadge(');

      ok(
        '#23 ProvidersTab.tsx 源码契约：4 种 authMode、JSON 文件导入、quotaProjectId、Vertex URL 助手与卡片徽章',
        hasModes && hasFileImport && hasQuotaProject && hasVertexHelper && hasCardBadge,
        JSON.stringify({ hasModes, hasFileImport, hasQuotaProject, hasVertexHelper, hasCardBadge }),
      );
    } catch (e) {
      ok(
        '#23 ProvidersTab.tsx 源码契约：4 种 authMode、JSON 文件导入、quotaProjectId、Vertex URL 助手与卡片徽章',
        false,
        e instanceof Error ? e.message : String(e),
      );
    }

    // ================================================================ #24 resolveGeminiListModelsBase 与 Vertex publisherModels 稳定置顶排序
    try {
      const geminiModRes = await safeImport('apps/server/src/providers/gemini.ts');
      if (!geminiModRes.ok || typeof geminiModRes.mod?.resolveGeminiListModelsBase !== 'function') {
        throw new Error(geminiModRes.error ?? '缺少导出 resolveGeminiListModelsBase');
      }
      const { resolveGeminiListModelsBase } = geminiModRes.mod;

      const rGlobal = resolveGeminiListModelsBase(
        'https://aiplatform.googleapis.com/v1/projects/demo-proj-1/locations/global/publishers/google',
      );
      const rRegional = resolveGeminiListModelsBase(
        'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/demo-proj-1/locations/us-central1/publishers/google/',
      );
      const rExpress = resolveGeminiListModelsBase('https://aiplatform.googleapis.com/v1/publishers/google');
      const rAiStudio = resolveGeminiListModelsBase('https://generativelanguage.googleapis.com/v1beta');

      const baseMappingOk =
        rGlobal === 'https://aiplatform.googleapis.com/v1beta1/publishers/google' &&
        rRegional === 'https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google' &&
        rExpress === 'https://aiplatform.googleapis.com/v1beta1/publishers/google' &&
        rAiStudio === 'https://generativelanguage.googleapis.com/v1beta';

      if (!saProvId) throw new Error('前置 SA provider 不可用');
      vertexState.requests.length = 0;
      vertexState.modelsStatus = 200;
      vertexState.publisherModels = [
        { name: 'publishers/google/models/occupancy-analytics' },
        { name: 'publishers/google/models/gemini-2.5-pro' },
        { name: 'publishers/google/models/bert-base' },
        { name: 'publishers/google/models/gemini-2.5-flash' },
        { name: 'publishers/google/models/vehicle-detector' },
      ];
      let listed = [];
      try {
        listed = await adapter.listModels(providerConfig(saProvId));
      } finally {
        vertexState.publisherModels = null;
      }
      const expected = ['gemini-2.5-pro', 'gemini-2.5-flash', 'occupancy-analytics', 'bert-base', 'vehicle-detector'];
      const sortOk =
        listed.length === expected.length && listed.every((m, idx) => m === expected[idx]);
      const reqUrl = vertexState.requests[0]?.url ?? '';
      const routeOk = reqUrl === '/v1beta1/publishers/google/models?pageSize=100';

      ok(
        '#24 resolveGeminiListModelsBase 4 类路径规范化 + Vertex publisherModels 中 gemini-* 稳定置顶排序',
        baseMappingOk && sortOk && routeOk,
        JSON.stringify({ rGlobal, rRegional, rExpress, rAiStudio, reqUrl, listed }),
      );
    } catch (e) {
      ok(
        '#24 resolveGeminiListModelsBase 4 类路径规范化 + Vertex publisherModels 中 gemini-* 稳定置顶排序',
        false,
        e instanceof Error ? e.message : String(e),
      );
    }
  } finally {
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
    await Promise.all([closeServer(oauthSrv), closeServer(vertexSrv), closeServer(proxySrv)]);
    closeDb();
    if (!process.argv.includes('--keep')) {
      try {
        fs.rmSync(DATA, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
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
