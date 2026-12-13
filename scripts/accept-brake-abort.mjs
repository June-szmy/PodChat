// R3a C13 刹车断流验收（21 项：D1~D12 刹车主链路与竞态 / E1~E9 Gate·工具·Ollama·视觉单飞与首因）
//
// 依据：docs/design/20261213/DESIGN-20261213-r3a-outbound-abort-draft.md §5.2（v5.1）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-brake-abort.mjs
//
// Created by Zhiyu
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `brake-abort-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

// 全局未捕获拒绝计数（E4~E7 核心门禁）
let unhandledCount = 0;
const unhandledErrors = [];
process.on('unhandledRejection', (err) => {
  unhandledCount += 1;
  unhandledErrors.push(err instanceof Error ? err.message : String(err));
});

// 隔离后再动态导入服务端模块
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { keyring, encryptSecret } = await import('../apps/server/src/crypto/envelope.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const {
  insertProvider,
  insertAgent,
  insertChat,
  getChat,
  visibleMessages,
  getMessage,
  appendMessage,
  setSetting,
  chatRules,
  activeSession,
} = await import('../apps/server/src/core/repo.ts');
const { enqueue } = await import('../apps/server/src/core/writer.ts');
const setUtilityModels = (m) => {
  const first = m?.gate ?? m?.reflect ?? m?.summarize ?? null;
  setSetting('llm.utility_model', { plain: first ? JSON.stringify(first) : 'null' });
  return { ok: true };
};
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { writeVisionConfig, describeOne, cacheClear, cacheStats } = await import('../apps/server/src/core/vision.ts');
const { writeSearchConfig, searchWeb } = await import('../apps/server/src/core/websearch.ts');
const { ollama: ollamaAdapter } = await import('../apps/server/src/providers/index.ts');
const { onEvent } = await import('../apps/server/src/core/bus.ts');
const { tickReflection } = await import('../apps/server/src/core/reflect.ts');
const {
  mintBrakeEpochForTest,
  dropBrakeEpoch,
} = await import('../apps/server/src/core/brake-control.ts');
const {
  setOrchestratorTestHooks,
  sendUserMessage,
  runGate,
  runForcedSpeaker,
  engageChatBrake,
  retryMessage,
  continueMessage,
} = await import('../apps/server/src/core/orchestrator.ts');
const { runTurn } = await import('../apps/server/src/core/turn.ts');
const {
  setOutboundProxyResolver,
  resetOutboundAgents,
  OutboundError,
} = await import('../apps/server/src/core/outbound.ts');

const ABORT_WINDOW_MS = 1000;
const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return !!(await pred());
}

function findNonLoopbackIpv4() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && a.address && !a.address.startsWith('127.')) {
        return { iface: name, ip: a.address };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- 可控本地 Mock HTTP 服务端 & 轻量代理

function createMockBackend() {
  const state = {
    requests: [],
    abortCloses: [],
    naturalFinishes: 0,
    /** (reqInfo, req, res) => void */
    handler: null,
    activeSockets: new Set(),
  };

  const server = http.createServer((req, res) => {
    state.activeSockets.add(req.socket);
    req.socket.on('close', () => state.activeSockets.delete(req.socket));

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let bodyJson = null;
      try {
        bodyJson = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {
        /* ignore */
      }
      const reqInfo = {
        id: state.requests.length + 1,
        ts: performance.now(),
        method: req.method,
        url: req.url,
        headers: req.headers,
        bodyStr,
        bodyJson,
      };
      state.requests.push(reqInfo);

      let closedRecorded = false;
      res.on('finish', () => {
        state.naturalFinishes += 1;
      });
      res.on('close', () => {
        if (!res.writableFinished && !closedRecorded) {
          closedRecorded = true;
          state.abortCloses.push({
            id: reqInfo.id,
            ts: performance.now(),
            url: req.url,
          });
        }
      });

      if (state.handler) {
        Promise.resolve(state.handler(reqInfo, req, res)).catch((e) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(String(e));
        });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });

  return {
    server,
    state,
    set handler(fn) {
      state.handler = fn;
    },
    resetCounters() {
      state.requests.length = 0;
      state.abortCloses.length = 0;
      state.naturalFinishes = 0;
    },
    sseHeaders(res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
    },
    sendSseDelta(res, content, finishReason = null) {
      const frame = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
      };
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    sendSseToolCall(res, id, name, argsObj) {
      const frame = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: 'function',
                  function: { name, arguments: JSON.stringify(argsObj) },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      };
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.write('data: [DONE]\n\n');
    },
    endSse(res) {
      res.write('data: [DONE]\n\n');
      res.end();
    },
  };
}

function createMockForwardProxy() {
  const stats = { requests: 0, tunnels: 0, upstreamAborts: 0 };
  const server = http.createServer((req, res) => {
    stats.requests += 1;
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end('bad proxy url');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upReq = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: `${u.pathname}${u.search}`,
        method: req.method,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 200, upRes.headers);
        upRes.pipe(res);
      },
    );
    upReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        stats.upstreamAborts += 1;
        upReq.destroy();
      }
    });
    req.pipe(upReq);
  });
  server.on('connect', (req, clientSocket, head) => {
    stats.tunnels += 1;
    const [host, portStr] = String(req.url).split(':');
    const upSocket = net.connect(Number(portStr || 443), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upSocket.write(head);
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    });
    clientSocket.on('close', () => {
      stats.upstreamAborts += 1;
      upSocket.destroy();
    });
    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
  });
  return { server, stats };
}

// ---------------------------------------------------------------- 初始化环境与服务

ensureDirs();
migrate();
await setPassphrase('podchat-smoke');

// 禁用自动总结阈值干扰，除非 D3 显式开启
setSetting('summarize.every_n_turns', { plain: '9999' });
setSetting('reflect.enabled', { plain: '0' });

const mainMock = createMockBackend();
const roomMock = createMockBackend();
const utilMock = createMockBackend();
const vlmMock = createMockBackend();
const searchMock = createMockBackend();
const ollamaMock = createMockBackend();
const proxyMock = createMockForwardProxy();

const mainPort = await freePort();
const roomPort = await freePort();
const utilPort = await freePort();
const vlmPort = await freePort();
const searchPort = await freePort();
const ollamaPort = await freePort();
const proxyPort = await freePort();

const nonLoopback = findNonLoopbackIpv4();
const mainHost = nonLoopback ? nonLoopback.ip : '127.0.0.1';

await new Promise((r) => mainMock.server.listen(mainPort, '0.0.0.0', r));
await new Promise((r) => roomMock.server.listen(roomPort, '127.0.0.1', r));
await new Promise((r) => utilMock.server.listen(utilPort, '127.0.0.1', r));
await new Promise((r) => vlmMock.server.listen(vlmPort, '127.0.0.1', r));
await new Promise((r) => searchMock.server.listen(searchPort, '127.0.0.1', r));
await new Promise((r) => ollamaMock.server.listen(ollamaPort, '127.0.0.1', r));
await new Promise((r) => proxyMock.server.listen(proxyPort, '127.0.0.1', r));

const app = buildFastify();
registerRoutes(app, { version: '1.10.0-test' });
const apiPort = await freePort();
await app.listen({ port: apiPort, host: '127.0.0.1' });
const API_BASE = `http://127.0.0.1:${apiPort}`;

async function apiJson(method, urlPath, body) {
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

const listMessages = (chatId, opts = {}) => visibleMessages(chatId, { includeUnfinished: true, limit: 50, ...opts });
const sessionOf = (chatId) => activeSession(chatId).id;
async function upsertProvider({ id, name, kind, baseUrl, apiKey }) {
  let api_key_enc = null;
  let key_dek_enc = null;
  if (apiKey) {
    const { cipher, wrappedDek } = encryptSecret(keyring.peek(), apiKey, `provider:${id}:api_key`);
    api_key_enc = cipher;
    key_dek_enc = wrappedDek;
  }
  return insertProvider({
    id,
    label: name,
    kind,
    base_url: baseUrl,
    api_key_enc,
    key_dek_enc,
  });
}
function createAgent({ name, providerId, modelId, persona, tools }) {
  return insertAgent({
    name,
    handle: name.toLowerCase(),
    provider_id: providerId,
    model_id: modelId,
    persona,
    ...(tools ? { tools_json: JSON.stringify(tools) } : {}),
  });
}
function createChat({ title, agentIds, rules }) {
  return insertChat({ kind: 'group', title, members: agentIds, rules });
}
// 预置 Providers 与 Agents
const pMain = await upsertProvider({
  id: 'prov-main',
  name: 'Main Mock',
  kind: 'openai-compat',
  baseUrl: `http://${mainHost}:${mainPort}/v1`,
  apiKey: 'sk-main-test',
});
const pRoom = await upsertProvider({
  id: 'prov-room',
  name: 'Room Mock',
  kind: 'openai-compat',
  baseUrl: `http://127.0.0.1:${roomPort}/v1`,
  apiKey: 'sk-room-test',
});
const pUtil = await upsertProvider({
  id: 'prov-util',
  name: 'Util Mock',
  kind: 'openai-compat',
  baseUrl: `http://127.0.0.1:${utilPort}/v1`,
  apiKey: 'sk-util-test',
});
const pVlm = await upsertProvider({
  id: 'prov-vlm',
  name: 'VLM Mock',
  kind: 'openai-compat',
  baseUrl: `http://127.0.0.1:${vlmPort}/v1`,
  apiKey: 'sk-vlm-test',
});
const pSearch = await upsertProvider({
  id: 'prov-search',
  name: 'Search Mock',
  kind: 'bocha',
  baseUrl: `http://127.0.0.1:${searchPort}`,
  apiKey: 'sk-search-test',
});
const pOllama = await upsertProvider({
  id: 'prov-ollama',
  name: 'Ollama Mock',
  kind: 'ollama',
  baseUrl: `http://127.0.0.1:${ollamaPort}`,
  apiKey: null,
});

const agentA = createAgent({
  name: 'Alpha',
  providerId: pMain.id,
  modelId: 'mock-main-1',
  persona: 'Alpha assistant',
});
const agentB = createAgent({
  name: 'Beta',
  providerId: pMain.id,
  modelId: 'mock-main-1',
  persona: 'Beta assistant',
});

// 1x1 合法 PNG 缓冲（用于识图与带图测试）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// ---------------------------------------------------------------- 判据自检：自然完结不误记断流

{
  mainMock.resetCounters();
  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '自然完结');
    setTimeout(() => {
      mainMock.sendSseDelta(res, '', 'stop');
      mainMock.endSse(res);
    }, 80);
  };
  const chat = createChat({
    title: 'selfcheck-natural',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const selfSend = await sendUserMessage({ chatId: chat.id, text: '@Alpha hi' });
  await waitUntil(() => mainMock.state.naturalFinishes >= 1, 3000);
  await sleep(30);
  const selfOk = mainMock.state.naturalFinishes >= 1 && mainMock.state.abortCloses.length === 0;
  console.log(
    `[${selfOk ? 'SELF-OK' : 'SELF-NG'}] 判据自检（自然完结 writableFinished===true 且未误触发断流记录） — natural=${mainMock.state.naturalFinishes} abortCloses=${mainMock.state.abortCloses.length} reqs=${mainMock.state.requests.length} speakers=${selfSend.speakers?.length ?? 0} reason=${selfSend.reason}`,
  );
  if (!selfOk) throw new Error('判据自检失败');
}

// ---------------------------------------------------------------- D 组 · 红按钮主链路、写口收敛、竞态与防复活

// D1: 单 agent 慢流中按红按钮（含不按按钮负控 + 走 PODCHAT_PROXY 代理断流变体）
{
  const timers = new Set();
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '半截内容_');
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        mainMock.sendSseDelta(res, '尾巴', 'stop');
        mainMock.endSse(res);
      }
    }, 5000);
    timers.add(t);
    res.on('close', () => clearTimeout(t));
  };

  // 直连变体
  const chatDirect = createChat({
    title: 'D1-direct',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const sendPromise = sendUserMessage({ chatId: chatDirect.id, text: '@Alpha d1 direct' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(120); // 等半截 chunk 落出并进入流累加器
  const buttonTs = performance.now();
  const resDirect = await apiJson('POST', `/api/chats/${chatDirect.id}/safe-mode`, { on: true, minutes: 5 });
  await sendPromise;
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  await waitUntil(() => listMessages(chatDirect.id, { limit: 20 }).some((m) => m.sender_kind === 'agent' && m.status === 'aborted'));
  const closeTs = mainMock.state.abortCloses[0]?.ts ?? 0;
  const deltaMs = closeTs - buttonTs;
  const msgsDirect = listMessages(chatDirect.id, { limit: 20 });
  const abortedMsg = msgsDirect.find((m) => m.sender_kind === 'agent');
  const reqCountAfter = mainMock.state.requests.length;
  await sleep(300);
  const noNewReq = mainMock.state.requests.length === reqCountAfter;

  // 代理变体（若有非回环 IPv4 则走真代理，否则用 resolver 强制代理到非回环或验证配置）
  let proxyOk = true;
  let proxyDetail = 'skipped-no-nonloopback';
  if (nonLoopback) {
    mainMock.resetCounters();
    proxyMock.stats.requests = 0;
    setOutboundProxyResolver((target) => {
      if (target.hostname === nonLoopback.ip) {
        return { action: 'proxy', proxyUrl: `http://127.0.0.1:${proxyPort}`, allowLocal: true };
      }
      return { action: 'inherit' };
    });
    const chatProxy = createChat({
      title: 'D1-proxy',
      agentIds: [agentA.id],
      rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
    });
    const p2 = sendUserMessage({ chatId: chatProxy.id, text: '@Alpha d1 proxy' });
    await waitUntil(() => mainMock.state.requests.length >= 1);
    await sleep(60);
    const btnTs2 = performance.now();
    const resP = await apiJson('POST', `/api/chats/${chatProxy.id}/safe-mode`, { on: true });
    await p2;
    await waitUntil(() => mainMock.state.abortCloses.length >= 1);
    const closeTs2 = mainMock.state.abortCloses[0]?.ts ?? 0;
    const d2 = closeTs2 - btnTs2;
    proxyOk =
      resP.status === 200 &&
      resP.json?.aborted?.turns === 1 &&
      proxyMock.stats.requests >= 1 &&
      btnTs2 <= closeTs2 &&
      d2 < ABORT_WINDOW_MS;
    proxyDetail = `proxyReq=${proxyMock.stats.requests} dt=${d2.toFixed(1)}ms`;
    setOutboundProxyResolver(null);
    resetOutboundAgents();
  }

  for (const t of timers) clearTimeout(t);

  ok(
    'D1 单 agent 慢流按红按钮断流 <1s、保留半截 aborted 且代理变体同效',
    resDirect.status === 200 &&
      resDirect.json?.aborted?.turns === 1 &&
      buttonTs <= closeTs &&
      deltaMs < ABORT_WINDOW_MS &&
      abortedMsg?.status === 'aborted' &&
      String(abortedMsg?.body?.text ?? '').includes('半截内容_') &&
      noNewReq &&
      proxyOk,
    `dt=${deltaMs.toFixed(1)}ms status=${abortedMsg?.status} text=${JSON.stringify(abortedMsg?.body?.text)} noNew=${noNewReq} ${proxyDetail}`,
  );
}

// D2: 多 agent 同子轮（A 慢流、B queued）→ 按红按钮后 A 断流中止、B 占位清理、mock 总请求 == 1
{
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, 'A发言中_');
    const t = setTimeout(() => {
      if (!res.writableEnded) mainMock.endSse(res);
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chat = createChat({
    title: 'D2-multi',
    agentIds: [agentA.id, agentB.id],
    rules: { gate_mode: 'off', min_speakers: 2, max_speakers: 2, max_rounds: 1 },
  });
  const p = sendUserMessage({ chatId: chat.id, text: '@Alpha @Beta d2' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(60);
  const btnTs = performance.now();
  const res = await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await p;
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  const closeTs = mainMock.state.abortCloses[0]?.ts ?? 0;
  await sleep(150);
  const msgs = listMessages(chat.id, { limit: 20 });
  const agentMsgs = msgs.filter((m) => m.sender_kind === 'agent');
  const stillStreamingOrQueued = agentMsgs.filter((m) => m.status === 'streaming' || m.status === 'queued');

  ok(
    'D2 多 agent 同子轮按红按钮：A 断流 <1s、B 占位清理、mock 总请求 == 1',
    res.status === 200 &&
      btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      mainMock.state.requests.length === 1 &&
      stillStreamingOrQueued.length === 0,
    `reqs=${mainMock.state.requests.length} agentMsgs=${agentMsgs.map((m) => m.status).join(',')}`,
  );
}

// D3: 后台防新派发（先正控确认该群配置确实触发自动 reflect/summarizeSession；再跑慢流按红按钮 → 刹车后 0 新增后台请求）
{
  // 先开启 reflect，并在主回复带高 token usage 以确保达标触发自动反思
  setSetting('reflect.enabled', { plain: '1' });
  setUtilityModels({
    reflect: { provider_id: pUtil.id, model_id: 'util-reflect' },
  });

  utilMock.resetCounters();
  utilMock.handler = (_info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '{"notes":[]}' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    );
  };
  mainMock.resetCounters();
  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '完成一轮');
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 26000, completion_tokens: 6000 },
      })}\n\n`,
    );
    mainMock.endSse(res);
  };

  const chatPos = createChat({
    title: 'D3-pos',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1, max_rounds: 1 },
  });
  const sidPos = sessionOf(chatPos.id);
  for (let i = 0; i < 3; i++) {
    await enqueue(chatPos.id, () =>
      appendMessage({
        chatId: chatPos.id,
        sessionId: sidPos,
        senderKind: i % 2 === 0 ? 'user' : 'agent',
        senderId: i % 2 === 0 ? 'user' : agentA.id,
        kind: 'text',
        status: 'done',
        body: { text: `历史对话 ${i}` },
      }),
    );
  }
  tickReflection(chatPos.id, { tokens: 30001 });
  await sendUserMessage({ chatId: chatPos.id, text: '@Alpha 触发正控后台' });
  const posTriggered = await waitUntil(
    () => utilMock.state.requests.length >= 1 || mainMock.state.requests.length >= 2,
    3000,
  );

  // 负控：慢流按红按钮后 0 新增后台请求
  utilMock.resetCounters();
  mainMock.resetCounters();
  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '慢流中_');
    const t = setTimeout(() => {
      if (!res.writableEnded) mainMock.endSse(res);
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chatNeg = createChat({
    title: 'D3-neg',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1, max_rounds: 1 },
  });
  const sidNeg = sessionOf(chatNeg.id);
  for (let i = 0; i < 3; i++) {
    await enqueue(chatNeg.id, () =>
      appendMessage({
        chatId: chatNeg.id,
        sessionId: sidNeg,
        senderKind: i % 2 === 0 ? 'user' : 'agent',
        senderId: i % 2 === 0 ? 'user' : agentA.id,
        kind: 'text',
        status: 'done',
        body: { text: `历史对话 ${i}` },
      }),
    );
  }
  tickReflection(chatNeg.id, { tokens: 30001 });
  const p = sendUserMessage({ chatId: chatNeg.id, text: '@Alpha 触发后刹车' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(50);
  await apiJson('POST', `/api/chats/${chatNeg.id}/safe-mode`, { on: true });
  await p;
  await sleep(300);

  // 还原全局后台设置以免干扰后续测试
  setSetting('summarize.every_n_turns', { plain: '9999' });
  setSetting('reflect.enabled', { plain: '0' });
  setUtilityModels({ reflect: null, summarize: null });

  ok(
    'D3 后台防新派发（正控确认触发 + 刹车后 0 新增后台 reflect/summarize 请求）',
    posTriggered && utilMock.state.requests.length === 0 && mainMock.state.requests.length === 1,
    `posTriggered=${posTriggered} utilReqs=${utilMock.state.requests.length} mainReqs=${mainMock.state.requests.length}`,
  );
}

// D4: system_note 与幂等（中断在途写 1 条可区分 note；连按两次 on:true 第二次 aborted.turns===0 不重复写；空闲态不写中断 note）
{
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '进行中_');
    const t = setTimeout(() => {
      if (!res.writableEnded) mainMock.endSse(res);
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chat = createChat({
    title: 'D4-idempotent',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const p = sendUserMessage({ chatId: chat.id, text: '@Alpha d4' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(50);
  const r1 = await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  const r2 = await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await p;
  await waitUntil(() =>
    listMessages(chat.id, { limit: 30 }).some(
      (m) => m.kind === 'system_note' && String(m.body?.text ?? '').includes('发送中止信号'),
    ),
  );
  const notes1 = listMessages(chat.id, { limit: 30 }).filter(
    (m) => m.kind === 'system_note' && String(m.body?.text ?? '').includes('发送中止信号'),
  );

  // 空闲态按红按钮不写中断 note
  const chatIdle = createChat({
    title: 'D4-idle',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const rIdle = await apiJson('POST', `/api/chats/${chatIdle.id}/safe-mode`, { on: true });
  const notesIdle = listMessages(chatIdle.id, { limit: 20 }).filter(
    (m) => m.kind === 'system_note' && String(m.body?.text ?? '').includes('发送中止信号'),
  );

  ok(
    'D4 system_note 与幂等（首次写 1 条、连按两次不重复、空闲态不写）',
    r1.json?.aborted?.turns === 1 &&
      r2.json?.aborted?.turns === 0 &&
      notes1.length === 1 &&
      rIdle.json?.aborted?.turns === 0 &&
      notesIdle.length === 0,
    `notes1=${notes1.length} r2Turns=${r2.json?.aborted?.turns} notesIdle=${notesIdle.length}`,
  );
}

// D5: 群隔离（群 A 与群 B 并发慢流，仅群 A 按红按钮 → 群 A 真实断流 <1s，群 B 正常 done）
{
  mainMock.resetCounters();
  mainMock.handler = (info, req, res) => {
    const isB = JSON.stringify(info.bodyJson ?? {}).includes('groupB');
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, isB ? '群B_开始_' : '群A_开始_');
    const t = setTimeout(
      () => {
        if (!res.writableEnded) {
          mainMock.sendSseDelta(res, isB ? '群B_完成' : '群A_尾巴', 'stop');
          mainMock.endSse(res);
        }
      },
      isB ? 220 : 5000,
    );
    res.on('close', () => clearTimeout(t));
  };
  const chatA = createChat({
    title: 'D5-A',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const chatB = createChat({
    title: 'D5-B',
    agentIds: [agentB.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const pA = sendUserMessage({ chatId: chatA.id, text: '@Alpha groupA' });
  const pB = sendUserMessage({ chatId: chatB.id, text: '@Beta groupB' });
  await waitUntil(() => mainMock.state.requests.length >= 2);
  await sleep(50);
  const btnTs = performance.now();
  await apiJson('POST', `/api/chats/${chatA.id}/safe-mode`, { on: true });
  await Promise.all([pA, pB]);
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  await waitUntil(() => listMessages(chatB.id, { limit: 10 }).some((m) => m.sender_kind === 'agent' && m.status === 'done'));
  await waitUntil(() => listMessages(chatA.id, { limit: 10 }).some((m) => m.sender_kind === 'agent' && m.status === 'aborted'));
  const closeTs = mainMock.state.abortCloses[0]?.ts ?? 0;

  const msgA = listMessages(chatA.id, { limit: 10 }).find((m) => m.sender_kind === 'agent');
  const msgB = listMessages(chatB.id, { limit: 10 }).find((m) => m.sender_kind === 'agent');

  ok(
    'D5 群隔离（群 A 断流 <1s、群 B 正常 done）',
    btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      msgA?.status === 'aborted' &&
      msgB?.status === 'done' &&
      String(msgB?.body?.text ?? '').includes('群B_完成'),
    `A=${msgA?.status} B=${msgB?.status}`,
  );
}

// D6: 刹车态下对真实可重试/可续写消息调 retry 与 continue → 均返 409 + code: 'SAFE_MODE'，0 占位创建、0 LLM 调用
{
  mainMock.resetCounters();
  const chat = createChat({
    title: 'D6-retry-continue-409',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const sid = sessionOf(chat.id);
  const errRetryMsg = await enqueue(chat.id, () =>
    appendMessage({
      chatId: chat.id,
      sessionId: sid,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'error',
      roundToken: 'rt-d6-1',
      attemptIdx: 0,
      body: { text: '', turn_outcome: 'empty_completion' },
    }),
  );
  const errContMsg = await enqueue(chat.id, () =>
    appendMessage({
      chatId: chat.id,
      sessionId: sid,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'error',
      roundToken: 'rt-d6-2',
      attemptIdx: 0,
      body: { text: '已经写了一半的断点内容' },
    }),
  );

  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  const beforeCount = listMessages(chat.id, { limit: 50 }).length;
  const rRetry = await apiJson('POST', `/api/messages/${errRetryMsg.id}/retry`);
  const rCont = await apiJson('POST', `/api/messages/${errContMsg.id}/continue`);
  const afterCount = listMessages(chat.id, { limit: 50 }).length;

  ok(
    'D6 刹车态下 retry / continue 均返 409 + code:SAFE_MODE，0 占位与 0 LLM 调用',
    rRetry.status === 409 &&
      rRetry.json?.code === 'SAFE_MODE' &&
      rCont.status === 409 &&
      rCont.json?.code === 'SAFE_MODE' &&
      beforeCount === afterCount &&
      mainMock.state.requests.length === 0,
    `retry=${rRetry.status}/${rRetry.json?.code} cont=${rCont.status}/${rCont.json?.code}`,
  );
}

// D7: 快速 on → off 集成用例（慢流/排队中按 on:true 后 50ms 立刻 on:false → 旧轮绝不复活、0 新增旧代请求、用户消息仍在库）
{
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '第一跳_');
    const t = setTimeout(() => {
      if (!res.writableEnded) mainMock.endSse(res);
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chat = createChat({
    title: 'D7-on-off',
    agentIds: [agentA.id, agentB.id],
    rules: { gate_mode: 'off', min_speakers: 2, max_speakers: 2, max_rounds: 2 },
  });
  const p = sendUserMessage({ chatId: chat.id, text: '@Alpha @Beta d7 user msg' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(40);
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await sleep(50);
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: false });
  await p;
  await sleep(250);

  const msgs = listMessages(chat.id, { limit: 20 });
  const userKept = msgs.some((m) => m.sender_kind === 'user' && String(m.body?.text ?? '').includes('d7 user msg'));
  ok(
    'D7 快速 on→off 旧轮绝不复活派发，用户消息仍在库且不自动补跑',
    mainMock.state.requests.length === 1 && userKept,
    `reqs=${mainMock.state.requests.length} userKept=${userKept}`,
  );
}

// D8: 先注册后校验入口识图竞态（卡在 sendUserMessage 入口可控慢识图时按红按钮并迅速解除 → 识图断流、不建占位、不开轮）
{
  writeVisionConfig({ enabled: true, provider_id: pVlm.id, model_id: 'vlm-1', mode: 'describe' });
  cacheClear();
  vlmMock.resetCounters();
  mainMock.resetCounters();

  vlmMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '慢识图完成' } }] }));
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const blobHash8 = writeBlob(TINY_PNG, '.png');
  const chat = createChat({
    title: 'D8-vision-entry',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const p = sendUserMessage({
    chatId: chat.id,
    text: '看图',
    attachments: [{ kind: 'image', blob: blobHash8, mime: 'image/png', name: 'a.png', size: TINY_PNG.length }],
  });
  await waitUntil(() => vlmMock.state.requests.length >= 1);
  await sleep(40);
  const btnTs = performance.now();
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await sleep(30);
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: false });
  const resSend = await p;
  await waitUntil(() => vlmMock.state.abortCloses.length >= 1);
  const closeTs = vlmMock.state.abortCloses[0]?.ts ?? 0;
  await sleep(150);

  const agentMsgs = listMessages(chat.id, { limit: 20 }).filter((m) => m.sender_kind === 'agent');
  writeVisionConfig({ enabled: false, provider_id: null, model_id: null });

  ok(
    'D8 入口识图竞态（断流 <1s、不建占位、不开轮、0 LLM 请求）',
    btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      agentMsgs.length === 0 &&
      mainMock.state.requests.length === 0 &&
      resSend.speakers.length === 0,
    `dt=${(closeTs - btnTs).toFixed(1)}ms agentMsgs=${agentMsgs.length} llmReqs=${mainMock.state.requests.length}`,
  );
}

// D9: PATCH /api/chats/:id 统一写口闭环（慢流进行中 PATCH rules.safe_mode = true → <1s 真实断流）
{
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, 'PATCH测试_');
    const t = setTimeout(() => {
      if (!res.writableEnded) mainMock.endSse(res);
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chat = createChat({
    title: 'D9-patch',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const p = sendUserMessage({ chatId: chat.id, text: '@Alpha d9' });
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(50);
  const btnTs = performance.now();
  const resPatch = await apiJson('PUT', `/api/chats/${chat.id}`, {
    rules: { ...chatRules(getChat(chat.id)), safe_mode: true },
  });
  await p;
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  const closeTs = mainMock.state.abortCloses[0]?.ts ?? 0;

  ok(
    'D9 PATCH /api/chats/:id 设 safe_mode:true 走统一写口触发 <1s 真实断流',
    resPatch.status === 200 &&
      resPatch.json?.rules?.safe_mode === true &&
      btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS,
    `status=${resPatch.status} dt=${(closeTs - btnTs).toFixed(1)}ms`,
  );
}

// D10: 解除刹车后发新消息，该群完全恢复正常流式回复
{
  mainMock.resetCounters();
  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '恢复正常回复');
    mainMock.sendSseDelta(res, '', 'stop');
    mainMock.endSse(res);
  };
  const chat = createChat({
    title: 'D10-recover',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: false });
  await sendUserMessage({ chatId: chat.id, text: '@Alpha 恢复测试' });
  await waitUntil(() => listMessages(chat.id, { limit: 10 }).some((m) => m.sender_kind === 'agent' && m.status === 'done'));
  const replyMsg = listMessages(chat.id, { limit: 10 }).find((m) => m.sender_kind === 'agent');

  ok(
    'D10 解除刹车后发新消息完全恢复正常流式回复',
    replyMsg?.status === 'done' && replyMsg?.body?.text === '恢复正常回复',
    `status=${replyMsg?.status} text=${replyMsg?.body?.text}`,
  );
}

// D11: BrakeEpoch 全 6 准入点逐一表驱动（暂停点集成 + 单元直调）
{
  mainMock.resetCounters();
  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '不应被调用');
    mainMock.sendSseDelta(res, '', 'stop');
    mainMock.endSse(res);
  };

  const points = ['sendUserMessage', 'visionEntry', 'dequeue', 'runGate', 'runTurn', 'forcedSpeaker'];
  const pointResults = [];

  for (const pt of points) {
    let chatRulesCfg = { gate_mode: 'off', min_speakers: 1, max_speakers: 1, max_rounds: 1 };
    if (pt === 'runGate') {
      chatRulesCfg = { speak_policy: 'pooled', gate_mode: 'llm', agent_can_pass: true, min_speakers: 0, max_speakers: 1, max_rounds: 1 };
    } else if (pt === 'forcedSpeaker') {
      chatRulesCfg = { speak_policy: 'pooled', gate_mode: 'local', agent_can_pass: true, min_speakers: 1, max_speakers: 1, max_rounds: 1 };
    }

    const chat = createChat({
      title: `D11-${pt}`,
      agentIds: [agentA.id],
      rules: chatRulesCfg,
    });
    if (pt === 'visionEntry') {
      writeVisionConfig({ enabled: true, provider_id: pVlm.id, model_id: 'vlm-1', mode: 'describe' });
      cacheClear();
    }

    const reqBefore = mainMock.state.requests.length;
    let fired = false;
    setOrchestratorTestHooks({
      beforeAdmit: async (hitPt, hitChatId) => {
        if (hitPt === pt && hitChatId === chat.id && !fired) {
          fired = true;
          engageChatBrake(chat.id, { reason: `d11-${pt}` });
          await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: false });
        }
      },
    });

    const blobHash11 = pt === 'visionEntry' ? writeBlob(TINY_PNG, '.png') : null;
    const textForPt =
      pt === 'forcedSpeaker' ? 'zzzz_unrelated_token' : pt === 'runGate' ? 'hello d11' : '@Alpha hello d11';
    await sendUserMessage({
      chatId: chat.id,
      text: textForPt,
      attachments: blobHash11
        ? [{ kind: 'image', blob: blobHash11, mime: 'image/png', name: 'x.png', size: TINY_PNG.length }]
        : undefined,
    });
    await waitUntil(() => fired, 2000);
    await sleep(60);
    setOrchestratorTestHooks(null);
    if (pt === 'visionEntry') writeVisionConfig({ enabled: false, provider_id: null, model_id: null });

    const reqAfter = mainMock.state.requests.length;
    const agentMsgs = listMessages(chat.id, { limit: 20 }).filter(
      (m) => m.sender_kind === 'agent' && m.status !== 'aborted',
    );
    const passed = fired && reqAfter === reqBefore && agentMsgs.length === 0;
    pointResults.push({ pt, fired, reqDelta: reqAfter - reqBefore, nonAborted: agentMsgs.length, passed });
  }

  // ② 单元直调：on→off 后携旧 BrakeEpoch 直调 runTurn / runGate / runForcedSpeaker
  const unitChat = createChat({
    title: 'D11-unit',
    agentIds: [agentA.id],
    rules: { gate_mode: 'llm', min_speakers: 1, max_speakers: 1 },
  });
  const staleEpoch = mintBrakeEpochForTest(0);
  engageChatBrake(unitChat.id, { reason: 'unit-stale' });
  await apiJson('POST', `/api/chats/${unitChat.id}/safe-mode`, { on: false });

  const reqBeforeUnit = mainMock.state.requests.length;
  const ctxUnit = {
    chat: getChat(unitChat.id),
    rules: chatRules(getChat(unitChat.id)),
    sessionId: sessionOf(unitChat.id),
    roundToken: 'rt-d11-unit',
    triggerText: 'stale',
    brakeEpoch: staleEpoch,
  };
  const gRes = await runGate(agentA, ctxUnit, 'llm');
  const fRes = await runForcedSpeaker(ctxUnit, agentA.id);
  const unitMsg = await enqueue(unitChat.id, () =>
    appendMessage({
      chatId: unitChat.id,
      sessionId: ctxUnit.sessionId,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'queued',
      roundToken: 'rt-d11-unit-2',
      attemptIdx: 0,
      body: { text: '' },
    }),
  );
  const tRes = await runTurn({
    chat: ctxUnit.chat,
    agent: agentA,
    sessionId: ctxUnit.sessionId,
    roundToken: 'rt-d11-unit-2',
    triggerText: 'stale',
    msgId: unitMsg.id,
    brakeEpoch: staleEpoch,
  });
  const unitOk =
    gRes.aborted === true &&
    gRes.speak === false &&
    fRes === null &&
    tRes.status === 'aborted' &&
    mainMock.state.requests.length === reqBeforeUnit;

  ok(
    'D11 BrakeEpoch 全 6 准入点表驱动 + 三函数单元直调均拦截旧代、0 新增请求',
    pointResults.every((x) => x.passed) && unitOk,
    pointResults.map((x) => `${x.pt}:${x.passed}`).join(' ') + ` unit=${unitOk}`,
  );
}

// D12: 独立单跑 retryMessage / continueMessage 在途断流（击中 abortTurnsForChat 独立链，防 X2）
{
  mainMock.resetCounters();
  mainMock.handler = (_info, req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseDelta(res, '单跑恢复中_');
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        mainMock.sendSseDelta(res, '自然尾', 'stop');
        mainMock.endSse(res);
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };

  // 1) retryMessage 在途断流
  const chatR = createChat({
    title: 'D12-retry',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const sidR = sessionOf(chatR.id);
  const errR = await enqueue(chatR.id, () =>
    appendMessage({
      chatId: chatR.id,
      sessionId: sidR,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'error',
      roundToken: 'rt-d12-r',
      attemptIdx: 0,
      body: { text: '', turn_outcome: 'empty_completion' },
    }),
  );
  const rStart = await retryMessage(errR.id);
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(60);
  const btnR = performance.now();
  const brakeR = await apiJson('POST', `/api/chats/${chatR.id}/safe-mode`, { on: true });
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  const closeR = mainMock.state.abortCloses[0]?.ts ?? 0;
  await waitUntil(() => getMessage(rStart.newMsgId)?.status === 'aborted');

  // 2) continueMessage 在途断流
  mainMock.resetCounters();
  const chatC = createChat({
    title: 'D12-continue',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const sidC = sessionOf(chatC.id);
  const errC = await enqueue(chatC.id, () =>
    appendMessage({
      chatId: chatC.id,
      sessionId: sidC,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'error',
      roundToken: 'rt-d12-c',
      attemptIdx: 0,
      body: { text: '断点前文' },
    }),
  );
  const cStart = await continueMessage(errC.id);
  await waitUntil(() => mainMock.state.requests.length >= 1);
  await sleep(60);
  const btnC = performance.now();
  const brakeC = await apiJson('POST', `/api/chats/${chatC.id}/safe-mode`, { on: true });
  await waitUntil(() => mainMock.state.abortCloses.length >= 1);
  const closeC = mainMock.state.abortCloses[0]?.ts ?? 0;
  await waitUntil(() => getMessage(cStart.newMsgId)?.status === 'aborted');

  ok(
    'D12 独立单跑 retryMessage / continueMessage 在途断流 <1s 且落库 aborted',
    rStart.ok &&
      brakeR.json?.aborted?.turns === 1 &&
      btnR <= closeR &&
      closeR - btnR < ABORT_WINDOW_MS &&
      getMessage(rStart.newMsgId)?.status === 'aborted' &&
      cStart.ok &&
      brakeC.json?.aborted?.turns === 1 &&
      btnC <= closeC &&
      closeC - btnC < ABORT_WINDOW_MS &&
      getMessage(cStart.newMsgId)?.status === 'aborted',
    `retryDt=${(closeR - btnR).toFixed(1)}ms contDt=${(closeC - btnC).toFixed(1)}ms`,
  );
}

// ---------------------------------------------------------------- E 组 · Gate / 工具 / Ollama / 视觉单飞与首因

// E1: runGate 刹车断流与纯行为副作用断言（不熔断用途档、不回退房间档、0 占位）
{
  setUtilityModels({ gate: { provider_id: pUtil.id, model_id: 'util-gate' } });
  utilMock.resetCounters();
  roomMock.resetCounters();

  let utilShouldHang = true;
  utilMock.handler = (_info, req, res) => {
    if (utilShouldHang) {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'YES' } }] }));
        }
      }, 5000);
      res.on('close', () => clearTimeout(t));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'YES' } }] }));
    }
  };
  roomMock.handler = (_info, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'YES' } }] }));
  };

  const agentRoom = createAgent({
    name: 'RoomAgent',
    providerId: pRoom.id,
    modelId: 'room-model',
    persona: 'Room agent',
  });
  const chat = createChat({
    title: 'E1-gate',
    agentIds: [agentRoom.id],
    rules: { gate_mode: 'llm', min_speakers: 0, max_speakers: 1, max_rounds: 1 },
  });

  const epoch1 = mintBrakeEpochForTest(0);
  dropBrakeEpoch(chat.id);
  const ctx1 = {
    chat: getChat(chat.id),
    rules: chatRules(getChat(chat.id)),
    sessionId: sessionOf(chat.id),
    roundToken: 'rt-e1-1',
    triggerText: 'e1',
    brakeEpoch: epoch1,
  };
  const gateP = runGate(agentRoom, ctx1, 'llm');
  await waitUntil(() => utilMock.state.requests.length >= 1);
  await sleep(40);
  const btnTs = performance.now();
  const brakeRes = await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  const g1 = await gateP;
  await waitUntil(() => utilMock.state.abortCloses.length >= 1);
  const closeTs = utilMock.state.abortCloses[0]?.ts ?? 0;

  // 解除刹车后立刻触发下一轮 Gate，验证直接命中用途档且房间档计数始终为 0
  utilShouldHang = false;
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: false });
  const utilReqsBefore = utilMock.state.requests.length;
  const ctx2 = {
    chat: getChat(chat.id),
    rules: chatRules(getChat(chat.id)),
    sessionId: sessionOf(chat.id),
    roundToken: 'rt-e1-2',
    triggerText: 'e1-next',
    brakeEpoch: mintBrakeEpochForTest(1),
  };
  const g2 = await runGate(agentRoom, ctx2, 'llm');
  const agentMsgs = listMessages(chat.id, { limit: 20 }).filter((m) => m.sender_kind === 'agent');
  setUtilityModels({ gate: null });

  ok(
    'E1 runGate 刹车断流 <1s、不 fail-open、不熔断用途档且房间档计数为 0',
    brakeRes.json?.aborted?.gates === 1 &&
      btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      g1.speak === false &&
      g1.aborted === true &&
      g1.reason === 'safe_mode_aborted' &&
      g2.speak === true &&
      utilMock.state.requests.length === utilReqsBefore + 1 &&
      roomMock.state.requests.length === 0 &&
      agentMsgs.length === 0,
    `dt=${(closeTs - btnTs).toFixed(1)}ms utilNext=${utilMock.state.requests.length - utilReqsBefore} room=${roomMock.state.requests.length}`,
  );
}

// E2: 工具循环执行慢 web_search 时按红按钮 → 搜索服务端真实断流 <1s，不报搜索超时、不发下一跳 LLM
{
  writeSearchConfig({ enabled: true, provider_id: pSearch.id, timeoutMs: 4000 });
  mainMock.resetCounters();
  searchMock.resetCounters();

  mainMock.handler = (_info, _req, res) => {
    mainMock.sseHeaders(res);
    mainMock.sendSseToolCall(res, 'call_s1', 'web_search', { query: 'podchat abort test' });
    res.end();
  };
  searchMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [{ title: 't', url: 'https://example.com', snippet: 's' }] }));
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };

  const agentTool = createAgent({
    name: 'Searcher',
    providerId: pMain.id,
    modelId: 'mock-main-1',
    persona: 'uses web_search',
    tools: ['web_search'],
  });
  const chat = createChat({
    title: 'E2-websearch',
    agentIds: [agentTool.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const p = sendUserMessage({ chatId: chat.id, text: '@Searcher 帮我搜一下' });
  await waitUntil(() => searchMock.state.requests.length >= 1);
  await sleep(40);
  const btnTs = performance.now();
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  await p;
  await waitUntil(() => searchMock.state.abortCloses.length >= 1);
  const closeTs = searchMock.state.abortCloses[0]?.ts ?? 0;
  await sleep(100);
  const msg = listMessages(chat.id, { limit: 10 }).find((m) => m.sender_kind === 'agent');
  writeSearchConfig({ enabled: false, provider_id: null });

  ok(
    'E2 工具循环慢 web_search 按红按钮断流 <1s、不报超时、不发下一跳 LLM',
    btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      mainMock.state.requests.length === 1 &&
      msg?.status === 'aborted' &&
      !String(msg?.body?.text ?? '').includes('搜索超时'),
    `dt=${(closeTs - btnTs).toFixed(1)}ms llmReqs=${mainMock.state.requests.length}`,
  );
}

// E3: Ollama 慢 NDJSON 流途中按红按钮 → <1s 断流转 ProviderError('ABORTED')；非取消读流断连 → ProviderError('STREAM')
{
  ollamaMock.resetCounters();
  let dropMode = false;
  ollamaMock.handler = (_info, req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { content: '第一段' }, done: false }) + '\n');
    if (dropMode) {
      setTimeout(() => {
        res.socket?.destroy();
      }, 40);
      return;
    }
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.write(JSON.stringify({ message: { content: '结束' }, done: true }) + '\n');
        res.end();
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };

  const pOllamaCfg = { ...pOllama, baseUrl: pOllama.base_url, apiKey: null, extra: {} };
  // 1) Abort 变体
  const ac = new AbortController();
  let errAbort = null;
  const consumeAbort = (async () => {
    try {
      for await (const _chunk of ollamaAdapter.stream(
        { model: 'qwen2.5:7b', messages: [{ role: 'user', content: 'hi' }], signal: ac.signal },
        pOllamaCfg,
      )) {
        /* consume */
      }
    } catch (e) {
      errAbort = e;
    }
  })();
  await waitUntil(() => ollamaMock.state.requests.length >= 1);
  await sleep(40);
  const btnTs = performance.now();
  ac.abort();
  await consumeAbort;
  await waitUntil(() => ollamaMock.state.abortCloses.length >= 1);
  const closeTs = ollamaMock.state.abortCloses[0]?.ts ?? 0;

  // 2) 非取消读流断连 → ProviderError('STREAM')
  dropMode = true;
  let errDrop = null;
  try {
    for await (const _chunk of ollamaAdapter.stream(
      { model: 'qwen2.5:7b', messages: [{ role: 'user', content: 'hi' }] },
      pOllamaCfg,
    )) {
      /* consume */
    }
  } catch (e) {
    errDrop = e;
  }

  ok(
    'E3 Ollama 慢 NDJSON 断流转 ABORTED (<1s) 且非取消读流断连转 STREAM',
    btnTs <= closeTs &&
      closeTs - btnTs < ABORT_WINDOW_MS &&
      errAbort?.code === 'ABORTED' &&
      errDrop?.code === 'STREAM',
    `dt=${(closeTs - btnTs).toFixed(1)}ms abortCode=${errAbort?.code} dropCode=${errDrop?.code}`,
  );
}

// E4~E7: 视觉单飞引用计数（单等待者 / 双群 A先B后 / 双群 B先A后全退 / 归零立即同键重入），全程 unhandledRejection === 0
{
  writeVisionConfig({ enabled: true, provider_id: pVlm.id, model_id: 'vlm-singleflight', mode: 'describe' });
  cacheClear();
  const unhandledBefore = unhandledCount;

  // E4: 单等待者按红按钮 → <1s 断流，不记账，不写缓存
  vlmMock.resetCounters();
  vlmMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'E4不应该完成' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const chatE4 = createChat({ title: 'E4', agentIds: [agentA.id] });
  const blobHashE4 = writeBlob(Buffer.concat([TINY_PNG, Buffer.from('e4')]), '.png');
  const msgE4 = await enqueue(chatE4.id, () =>
    appendMessage({
      chatId: chatE4.id,
      sessionId: sessionOf(chatE4.id),
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      body: { text: 'e4', attachments: [{ kind: 'image', blob: blobHashE4, mime: 'image/png', name: 'e4.png', size: TINY_PNG.length + 2 }] },
    }),
  );
  const costBefore = Number(getDb().prepare('SELECT COALESCE(SUM(cost),0) as c FROM cost_ledger').get().c);
  const ac4 = new AbortController();
  let err4 = null;
  const p4 = describeOne(msgE4.id, 0, { signal: ac4.signal }).catch((e) => {
    err4 = e;
  });
  await waitUntil(() => vlmMock.state.requests.length >= 1);
  await sleep(30);
  const btn4 = performance.now();
  ac4.abort();
  await p4;
  await waitUntil(() => vlmMock.state.abortCloses.length >= 1);
  const close4 = vlmMock.state.abortCloses[0]?.ts ?? 0;
  const costAfter = Number(getDb().prepare('SELECT COALESCE(SUM(cost),0) as c FROM cost_ledger').get().c);
  ok(
    'E4 视觉单飞单等待者中止 <1s、不记账、不写缓存、零 unhandledRejection',
    btn4 <= close4 &&
      close4 - btn4 < ABORT_WINDOW_MS &&
      err4 instanceof OutboundError &&
      err4.code === 'ABORTED' &&
      costAfter === costBefore &&
      cacheStats().entries === 0 &&
      unhandledCount === unhandledBefore,
    `dt=${(close4 - btn4).toFixed(1)}ms cache=${cacheStats().entries}`,
  );

  // E5: 双群共享 A 先 B 后，A 中止不断流，B 正常完成
  vlmMock.resetCounters();
  let releaseE5 = null;
  vlmMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'E5共享结果' } }] }));
      }
    }, 300);
    releaseE5 = () => {
      clearTimeout(t);
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'E5共享结果' } }] }));
      }
    };
    res.on('close', () => clearTimeout(t));
  };
  const blobHashE5 = writeBlob(Buffer.concat([TINY_PNG, Buffer.from('e5')]), '.png');
  const chat5A = createChat({ title: 'E5-A', agentIds: [agentA.id] });
  const chat5B = createChat({ title: 'E5-B', agentIds: [agentB.id] });
  const msg5A = await enqueue(chat5A.id, () =>
    appendMessage({
      chatId: chat5A.id,
      sessionId: sessionOf(chat5A.id),
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      body: { text: '5a', attachments: [{ kind: 'image', blob: blobHashE5, mime: 'image/png', name: 'e5.png', size: TINY_PNG.length + 2 }] },
    }),
  );
  const msg5B = await enqueue(chat5B.id, () =>
    appendMessage({
      chatId: chat5B.id,
      sessionId: sessionOf(chat5B.id),
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      body: { text: '5b', attachments: [{ kind: 'image', blob: blobHashE5, mime: 'image/png', name: 'e5.png', size: TINY_PNG.length + 2 }] },
    }),
  );
  const ac5A = new AbortController();
  const p5A = describeOne(msg5A.id, 0, { signal: ac5A.signal }).catch((e) => ({ abortedErr: e }));
  const p5B = describeOne(msg5B.id, 0);
  await waitUntil(() => vlmMock.state.requests.length >= 1);
  ac5A.abort();
  const r5A = await p5A;
  releaseE5?.();
  const r5B = await p5B;
  ok(
    'E5 视觉单飞双群共享（A 先退不断流、B 正常完成）',
    vlmMock.state.requests.length === 1 &&
      vlmMock.state.abortCloses.length === 0 &&
      r5A?.abortedErr?.code === 'ABORTED' &&
      r5B?.ok === true &&
      r5B?.text === 'E5共享结果' &&
      unhandledCount === unhandledBefore,
    `vlmReqs=${vlmMock.state.requests.length} bText=${r5B?.text}`,
  );

  // E6: 双群共享 B 先 A 后 + 全退 → 最后一人退出时真实断流 <1s
  vlmMock.resetCounters();
  vlmMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'E6不该完成' } }] }));
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };
  const blobHashE6 = writeBlob(Buffer.concat([TINY_PNG, Buffer.from('e6')]), '.png');
  const msg6B = await enqueue(chat5B.id, () =>
    appendMessage({
      chatId: chat5B.id,
      sessionId: sessionOf(chat5B.id),
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      body: { text: '6b', attachments: [{ kind: 'image', blob: blobHashE6, mime: 'image/png', name: 'e6.png', size: TINY_PNG.length + 2 }] },
    }),
  );
  const msg6A = await enqueue(chat5A.id, () =>
    appendMessage({
      chatId: chat5A.id,
      sessionId: sessionOf(chat5A.id),
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      body: { text: '6a', attachments: [{ kind: 'image', blob: blobHashE6, mime: 'image/png', name: 'e6.png', size: TINY_PNG.length + 2 }] },
    }),
  );
  const ac6B = new AbortController();
  const ac6A = new AbortController();
  const p6B = describeOne(msg6B.id, 0, { signal: ac6B.signal }).catch((e) => e);
  const p6A = describeOne(msg6A.id, 0, { signal: ac6A.signal }).catch((e) => e);
  await waitUntil(() => vlmMock.state.requests.length >= 1);
  ac6B.abort();
  await p6B;
  await sleep(30);
  const midAbortCloses = vlmMock.state.abortCloses.length;
  const btn6 = performance.now();
  ac6A.abort();
  await p6A;
  await waitUntil(() => vlmMock.state.abortCloses.length >= 1);
  const close6 = vlmMock.state.abortCloses[0]?.ts ?? 0;

  // E7: 归零后立即同键重入，新任务正常完成不被旧 finally 误删
  let finishE7 = false;
  vlmMock.handler = (_info, _req, res) => {
    finishE7 = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'E7重入成功' } }] }));
  };
  const r7 = await describeOne(msg6A.id, 0);

  ok(
    'E6 视觉单飞 B 先 A 后全退：最后一人退出才断流 <1s',
    midAbortCloses === 0 &&
      btn6 <= close6 &&
      close6 - btn6 < ABORT_WINDOW_MS &&
      unhandledCount === unhandledBefore,
    `midCloses=${midAbortCloses} dt=${(close6 - btn6).toFixed(1)}ms`,
  );
  ok(
    'E7 视觉单飞归零后立即同键重入正常完成、不被旧任务误删',
    finishE7 && r7.ok && r7.text === 'E7重入成功' && unhandledCount === unhandledBefore,
    `text=${r7.text}`,
  );
  writeVisionConfig({ enabled: false, provider_id: null, model_id: null });
}

// E8: prepareVisionForTurn 阶段按红按钮 → 不发孤立 stream_end，空体占位走 abortPending 清理，不进 L1、不卡摘要水位线
{
  writeVisionConfig({ enabled: true, provider_id: pVlm.id, model_id: 'vlm-prep', mode: 'describe' });
  cacheClear();
  vlmMock.resetCounters();
  mainMock.resetCounters();

  vlmMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '不应完成' } }] }));
      }
    }, 5000);
    res.on('close', () => clearTimeout(t));
  };

  const chat = createChat({
    title: 'E8-prep-vision',
    agentIds: [agentA.id],
    rules: { gate_mode: 'off', min_speakers: 1, max_speakers: 1 },
  });
  const sid = sessionOf(chat.id);
  const blobHashE8 = writeBlob(Buffer.concat([TINY_PNG, Buffer.from('e8')]), '.png');
  // 预先放一条带图历史消息（同 roundToken），让 runTurn 在 prepareVisionForTurn 阶段触发 describeOne
  await enqueue(chat.id, () =>
    appendMessage({
      chatId: chat.id,
      sessionId: sid,
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      roundToken: 'rt-e8',
      body: { text: '历史图', attachments: [{ kind: 'image', blob: blobHashE8, mime: 'image/png', name: 'e8.png', size: TINY_PNG.length + 2 }] },
    }),
  );

  const events = [];
  const unsub = onEvent((ev) => {
    if ('chatId' in ev && ev.chatId === chat.id) events.push(ev);
  });

  const agentMsg = await enqueue(chat.id, () =>
    appendMessage({
      chatId: chat.id,
      sessionId: sid,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'queued',
      roundToken: 'rt-e8',
      attemptIdx: 0,
      body: { text: '' },
    }),
  );

  const pTurn = runTurn({
    chat: getChat(chat.id),
    agent: agentA,
    sessionId: sid,
    roundToken: 'rt-e8',
    triggerText: '看看历史图',
    msgId: agentMsg.id,
    brakeEpoch: mintBrakeEpochForTest(0),
  });
  await waitUntil(() => vlmMock.state.requests.length >= 1);
  await sleep(40);
  await apiJson('POST', `/api/chats/${chat.id}/safe-mode`, { on: true });
  const tRes = await pTurn;
  unsub();
  writeVisionConfig({ enabled: false, provider_id: null, model_id: null });

  const hasStreamEnd = events.some((e) => e.t === 'stream_end');
  const saved = getMessage(agentMsg.id);
  ok(
    'E8 prepareVisionForTurn 阶段按红按钮：无孤立 stream_end、空体占位清理、不进 L1',
    tRes.status === 'aborted' &&
      !hasStreamEnd &&
      saved?.status === 'aborted' &&
      saved?.body?.placeholder === true &&
      mainMock.state.requests.length === 0,
    `status=${saved?.status} placeholder=${saved?.body?.placeholder} streamEnd=${hasStreamEnd}`,
  );
}

// E9: 超时首因区分（先触发内部搜索超时再随后按红按钮 → 仍准确归类为超时，不误判外部取消）
{
  searchMock.resetCounters();
  searchMock.handler = (_info, req, res) => {
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
      }
    }, 3000);
    res.on('close', () => clearTimeout(t));
  };
  const cfg = { enabled: true, provider_id: pSearch.id, maxResults: 3, needContent: false, timeoutMs: 120 };
  const ac = new AbortController();
  // 先让内部 timeoutMs=120ms 到期，200ms 后再触发外部 abort
  setTimeout(() => ac.abort(), 220);
  const r = await searchWeb('timeout first', { cfg, signal: ac.signal });
  ok(
    'E9 超时首因区分（内部搜索超时先于外部 abort → 准确报搜索超时而不误判外部取消）',
    r.ok === false && String(r.error ?? '').includes('搜索超时'),
    `ok=${r.ok} error=${r.error}`,
  );
}

// ---------------------------------------------------------------- 清理与总结

for (const s of [
  mainMock.server,
  roomMock.server,
  utilMock.server,
  vlmMock.server,
  searchMock.server,
  ollamaMock.server,
  proxyMock.server,
]) {
  try {
    s.closeAllConnections?.();
    s.close();
  } catch {
    /* ignore */
  }
}
await app.close();
closeDb();
fs.rmSync(DATA, { recursive: true, force: true });

const passed = results.filter((r) => r.pass).length;
const total = results.length;
console.log(`\n摘要：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
if (unhandledCount > 0) {
  console.error('未捕获拒绝详情：', unhandledErrors);
}
if (passed !== total || unhandledCount > 0) process.exit(1);
process.exit(0);
