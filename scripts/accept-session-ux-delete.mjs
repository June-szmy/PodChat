import './lib/isolate.mjs';
// v1.20.1 会话段交互精简、已归档段查看拦截与安全删除 · 专项验收（18 项）
//
// 依据：docs/design/20261229/DESIGN-20261229-session-ux-and-delete-draft.md §5（v2 定稿）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-session-ux-delete.mjs
//
// Created by Zhili
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `session-ux-delete-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

let unhandledCount = 0;
const unhandledErrors = [];
process.on('unhandledRejection', (err) => {
  unhandledCount += 1;
  unhandledErrors.push(err instanceof Error ? err.message : String(err));
});

// 隔离完成后再动态导入服务端与前端纯函数模块
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { keyring, encryptSecret } = await import('../apps/server/src/crypto/envelope.ts');
const {
  insertProvider,
  insertAgent,
  insertChat,
  appendMessage,
  activeSession,
  startNewSession,
  archiveSession,
  unarchiveSession,
  listSessions,
  maxSeq,
  seqWatermark,
  setCursor,
  getCursor,
  setSetting,
  getSetting,
  ChatGoneError,
} = await import('../apps/server/src/core/repo.ts');
const { insertMemory } = await import('../apps/server/src/core/memory.ts');
const { recordCost } = await import('../apps/server/src/core/cost.ts');
const { writeBlob, resolveBlob } = await import('../apps/server/src/media/blobs.ts');
const { summarizeSession } = await import('../apps/server/src/core/summarize.ts');
const brakeControl = await import('../apps/server/src/core/brake-control.ts');

const {
  ARCHIVED_VIEW_BLOCKED_NOTICE,
  INITIAL_DELETE_CONFIRM_STATE,
  deleteConfirmTransition,
  onSelectSessionItem,
  reconcileSessionFilter,
  resolveSendSessionId,
} = await import('../apps/web/src/lib/sendtarget.ts');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return !!(await pred());
}

// ---------------------------------------------------------------- 可控本地 Mock OpenAI-Compat 后端

function createMockBackend() {
  const state = {
    requests: [],
    abortCloses: [],
    naturalFinishes: 0,
    handler: null,
  };

  const server = http.createServer((req, res) => {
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
          state.abortCloses.push({ id: reqInfo.id, ts: performance.now(), url: req.url });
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
    sendSseUsage(res, promptTokens = 20, completionTokens = 10) {
      const frame = {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
      };
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    endSse(res) {
      res.write('data: [DONE]\n\n');
      res.end();
    },
  };
}

// ---------------------------------------------------------------- 初始化环境与服务

ensureDirs();
migrate();
await setPassphrase('podchat-smoke');
setSetting('summarize.every_n_turns', { plain: '9999' });
setSetting('reflect.enabled', { plain: '0' });

const mock = createMockBackend();
const mockPort = await freePort();
await new Promise((r) => mock.server.listen(mockPort, '127.0.0.1', r));

const app = buildFastify();
registerRoutes(app, { version: '1.20.1-test' });
attachWs(app.server, []);
const apiPort = await freePort();
await app.listen({ host: '127.0.0.1', port: apiPort });
const BASE = `http://127.0.0.1:${apiPort}`;

async function apiJson(method, urlPath, body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

function countSql(sql, ...params) {
  const row = getDb().prepare(sql).get(...params);
  return Number(row?.n ?? 0);
}

// 注册本地 mock provider & hosted agent
const providerId = 'prov-session-ux-mock';
const encKey = encryptSecret(keyring.peek(), 'mock-key', `provider:${providerId}:api_key`);
const prov = insertProvider({
  id: providerId,
  label: 'session-ux-mock',
  kind: 'openai-compat',
  base_url: `http://127.0.0.1:${mockPort}/v1`,
  api_key_enc: encKey.cipher,
  key_dek_enc: encKey.wrappedDek,
});

const agent = insertAgent({
  name: '段测助手',
  handle: uniqueHandle('sux'),
  persona: '测试用助手。',
  provider_id: prov.id,
  model_id: 'mock-model',
  params: { temperature: 0.2 },
});

function createTestChat(title, rules = {}) {
  return insertChat({
    kind: 'group',
    title,
    members: [agent.id],
    rules: {
      safe_mode: true,
      max_agents_per_turn: 1,
      max_subrounds: 1,
      ...rules,
    },
  });
}

console.log('\n=== v1.20.1 专项验收：会话段交互精简、已归档段查看拦截与安全删除（18 项）===\n');

// ================================================================ 项 1：resolveSendSessionId 三态与显式失效硬拒
try {
  const list = [
    { id: 's_act', status: 'active' },
    { id: 's_arc', status: 'archived' },
  ];
  const rAuto = resolveSendSessionId('auto', list);
  const rAll = resolveSendSessionId('all', list);
  const rNull = resolveSendSessionId(null, list);
  const rExp = resolveSendSessionId({ sessionId: 's_act' }, list);
  const rArc = resolveSendSessionId({ sessionId: 's_arc' }, list);
  const rMiss = resolveSendSessionId({ sessionId: 's_gone' }, list);

  const pureOk =
    rAuto.kind === 'default' &&
    rAll.kind === 'default' &&
    rNull.kind === 'default' &&
    rExp.kind === 'explicit' &&
    rExp.sessionId === 's_act' &&
    rArc.kind === 'blocked' &&
    rArc.reason === 'archived' &&
    rMiss.kind === 'blocked' &&
    rMiss.reason === 'missing';

  const chat1 = createTestChat('三态硬拒测试群');
  const s1a = activeSession(chat1.id);
  const s1b = startNewSession(chat1.id); // archives s1a
  const beforeLatestCount = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND session_id = ?', chat1.id, s1b.id);

  const sendArc = await apiJson('POST', `/api/chats/${chat1.id}/messages`, { text: '发给归档段', sessionId: s1a.id });
  const sendMiss = await apiJson('POST', `/api/chats/${chat1.id}/messages`, { text: '发给不存在段', sessionId: 'NO_SUCH_SESS_01' });
  const afterLatestCount = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND session_id = ?', chat1.id, s1b.id);

  ok(
    '项 1 resolveSendSessionId 三态与显式失效硬拒',
    pureOk &&
      sendArc.status === 409 &&
      sendArc.json?.code === 'session_archived' &&
      sendMiss.status === 400 &&
      sendMiss.json?.code === 'session_not_found' &&
      afterLatestCount === beforeLatestCount,
    `pure=${pureOk} arc=${sendArc.status}/${sendArc.json?.code} miss=${sendMiss.status}/${sendMiss.json?.code} latest=${beforeLatestCount}->${afterLatestCount}`,
  );
} catch (err) {
  ok('项 1 resolveSendSessionId 三态与显式失效硬拒', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 2：非最新活跃段直发与 preview-round 同源及归档校验
try {
  const chat2 = createTestChat('非最新段与预览校验群', { budget_max_tokens: 1 });
  const s2a = activeSession(chat2.id);
  const s2b = startNewSession(chat2.id);
  unarchiveSession(s2a.id);

  getDb()
    .prepare('UPDATE sessions SET stats_json = ? WHERE id = ?')
    .run(JSON.stringify({ tokens_in: 600, tokens_out: 400, cost: 0, turns: 2 }), s2a.id);
  getDb()
    .prepare('UPDATE sessions SET stats_json = ? WHERE id = ?')
    .run(JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0 }), s2b.id);

  const pvOld = await apiJson('POST', `/api/chats/${chat2.id}/preview-round`, { text: '预览旧段', sessionId: s2a.id });
  const sendOld = await apiJson('POST', `/api/chats/${chat2.id}/messages`, { text: '直发旧段', sessionId: s2a.id });

  const sameBudget =
    pvOld.status === 200 &&
    sendOld.status === 200 &&
    pvOld.json?.sessionId === s2a.id &&
    sendOld.json?.sessionId === s2a.id &&
    sendOld.json?.userMessage?.sessionId === s2a.id &&
    pvOld.json?.budget?.downgrade === true &&
    sendOld.json?.budget?.downgrade === true &&
    pvOld.json?.budget?.reason === sendOld.json?.budget?.reason;

  archiveSession(s2a.id);
  const pvArc = await apiJson('POST', `/api/chats/${chat2.id}/preview-round`, { text: '预览归档段', sessionId: s2a.id });
  const pvMiss = await apiJson('POST', `/api/chats/${chat2.id}/preview-round`, { text: '预览不存在段', sessionId: 'NO_SUCH_SESS_02' });

  const invalidPreviewOk =
    pvArc.status === 200 &&
    pvArc.json?.reason === 'session_invalid' &&
    pvArc.json?.sessionId === null &&
    pvArc.json?.sessionError === 'session_archived' &&
    pvMiss.status === 200 &&
    pvMiss.json?.reason === 'session_invalid' &&
    pvMiss.json?.sessionId === null &&
    pvMiss.json?.sessionError === 'session_not_found';

  ok(
    '项 2 非最新活跃段直发与 preview-round 同源及归档校验',
    sameBudget && invalidPreviewOk,
    `sameBudget=${sameBudget} arc=${pvArc.status}/${pvArc.json?.reason}/${pvArc.json?.sessionError} miss=${pvMiss.status}/${pvMiss.json?.reason}/${pvMiss.json?.sessionError}`,
  );
} catch (err) {
  ok('项 2 非最新活跃段直发与 preview-round 同源及归档校验', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 3：全归档下发消息自动建新段
try {
  const chat3 = createTestChat('全归档自动建段群');
  const s3a = activeSession(chat3.id);
  archiveSession(s3a.id);

  const res = await apiJson('POST', `/api/chats/${chat3.id}/messages`, { text: '全归档后发消息' });
  const landed = res.json?.sessionId;
  const sessions = listSessions(chat3.id);
  const newSess = sessions.find((s) => s.id === landed);

  ok(
    '项 3 全归档下发消息自动建新段',
    res.status === 200 && Boolean(landed) && landed !== s3a.id && newSess?.status === 'active',
    `status=${res.status} old=${s3a.id} new=${landed} newStatus=${newSess?.status}`,
  );
} catch (err) {
  ok('项 3 全归档下发消息自动建新段', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 4：retryMessage / continueMessage 归档与已删拦截
try {
  const chat4 = createTestChat('重试续写拦截群', { safe_mode: false });
  const s4 = activeSession(chat4.id);
  const mRetry = appendMessage({
    chatId: chat4.id,
    sessionId: s4.id,
    senderKind: 'agent',
    senderId: agent.id,
    kind: 'text',
    status: 'error',
    body: { text: '失败消息' },
  });
  const mCont = appendMessage({
    chatId: chat4.id,
    sessionId: s4.id,
    senderKind: 'agent',
    senderId: agent.id,
    kind: 'text',
    status: 'error',
    body: { text: '半截消息', truncated: true },
  });
  archiveSession(s4.id);

  const countBefore = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat4.id);
  const rArcRetry = await apiJson('POST', `/api/messages/${mRetry.id}/retry`);
  const rArcCont = await apiJson('POST', `/api/messages/${mCont.id}/continue`);
  const countAfterArc = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat4.id);

  const del4 = await apiJson('DELETE', `/api/sessions/${s4.id}`);
  const rDelRetry = await apiJson('POST', `/api/messages/${mRetry.id}/retry`);
  const rDelCont = await apiJson('POST', `/api/messages/${mCont.id}/continue`);
  const countAfterDel = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat4.id);

  ok(
    '项 4 retryMessage / continueMessage 归档与已删拦截',
    rArcRetry.status === 409 &&
      rArcRetry.json?.code === 'SESSION_ARCHIVED' &&
      rArcCont.status === 409 &&
      rArcCont.json?.code === 'SESSION_ARCHIVED' &&
      countAfterArc === countBefore &&
      del4.status === 200 &&
      rDelRetry.status === 404 &&
      rDelCont.status === 404 &&
      countAfterDel === 0,
    `arcRetry=${rArcRetry.status}/${rArcRetry.json?.code} arcCont=${rArcCont.status}/${rArcCont.json?.code} delRetry=${rDelRetry.status} delCont=${rDelCont.status}`,
  );
} catch (err) {
  ok('项 4 retryMessage / continueMessage 归档与已删拦截', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 5：正常删除已归档段与事务清理
let item5DeletedSessionId = null;
try {
  const chat5 = createTestChat('正常删段事务清理群');
  const s5a = activeSession(chat5.id);
  const tokA = `DEL_SEG_TOKEN_${Date.now()}`;
  appendMessage({ chatId: chat5.id, sessionId: s5a.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: `归档段消息一 ${tokA}` } });
  appendMessage({ chatId: chat5.id, sessionId: s5a.id, senderKind: 'agent', senderId: agent.id, kind: 'text', body: { text: `归档段消息二 ${tokA}` } });

  const s5b = startNewSession(chat5.id); // archives s5a
  const tokB = `KEEP_SEG_TOKEN_${Date.now()}`;
  appendMessage({ chatId: chat5.id, sessionId: s5b.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: `保留段消息 ${tokB}` } });

  const del5 = await apiJson('DELETE', `/api/sessions/${s5a.id}`);
  item5DeletedSessionId = s5a.id;

  const sessACount = countSql('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', s5a.id);
  const msgACount = countSql('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', s5a.id);
  const ftsACount = countSql('SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?', tokA);
  const msgBCount = countSql('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', s5b.id);
  const ftsBCount = countSql('SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?', tokB);

  ok(
    '项 5 正常删除已归档段与事务清理',
    del5.status === 200 &&
      del5.json?.ok === true &&
      del5.json?.deleted?.messages === 2 &&
      Number(del5.json?.seqFloor) >= 2 &&
      sessACount === 0 &&
      msgACount === 0 &&
      ftsACount === 0 &&
      msgBCount === 1 &&
      ftsBCount === 1,
    `status=${del5.status} body=${JSON.stringify(del5.json)} A=${sessACount}/${msgACount}/${ftsACount} B=${msgBCount}/${ftsBCount}`,
  );
} catch (err) {
  ok('项 5 正常删除已归档段与事务清理', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 6：删除边界留存保护
try {
  const chat6 = createTestChat('删除边界留存群');
  const s6a = activeSession(chat6.id);
  appendMessage({ chatId: chat6.id, sessionId: s6a.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: '留存测试消息' } });
  archiveSession(s6a.id);

  recordCost({
    chatId: chat6.id,
    agentId: agent.id,
    providerId: prov.id,
    modelId: 'mock-model',
    kind: 'chat',
    tokensIn: 100,
    tokensOut: 50,
    cost: 0.01,
  });
  const memGroup = insertMemory({ ownerKind: 'chat', ownerId: chat6.id, tier: 'archival', text: '群级长期记忆留存' });
  const memAgent = insertMemory({ ownerKind: 'agent', ownerId: agent.id, tier: 'archival', text: 'agent级长期记忆留存' });
  const memUser = insertMemory({ ownerKind: 'user', ownerId: 'user:june', tier: 'archival', text: 'user级长期记忆留存' });
  const blobHash = writeBlob(Buffer.from('session-delete-keep-blob'), '.txt');
  getDb()
    .prepare('INSERT OR REPLACE INTO vision_cache (blob_hash, model_id, text, created_at) VALUES (?,?,?,?)')
    .run(blobHash, 'mock-vlm', '测试图片描述', Date.now());
  setCursor(chat6.id, 'user:june', 1);
  getDb()
    .prepare('INSERT OR REPLACE INTO reflect_state (chat_id, reflected_upto_seq, last_reflect_at) VALUES (?,?,?)')
    .run(chat6.id, 1, Date.now());

  const del6 = await apiJson('DELETE', `/api/sessions/${s6a.id}`);

  const costKept = countSql('SELECT COUNT(*) AS n FROM cost_ledger WHERE chat_id = ?', chat6.id) >= 1;
  const memKept =
    countSql('SELECT COUNT(*) AS n FROM memories WHERE id = ?', memGroup.id) === 1 &&
    countSql('SELECT COUNT(*) AS n FROM memories WHERE id = ?', memAgent.id) === 1 &&
    countSql('SELECT COUNT(*) AS n FROM memories WHERE id = ?', memUser.id) === 1;
  const visionKept = countSql('SELECT COUNT(*) AS n FROM vision_cache WHERE blob_hash = ?', blobHash) === 1;
  const blobResolved = resolveBlob(blobHash, 'full');
  const blobKept = Boolean(blobResolved && fs.existsSync(blobResolved.path));
  const cursorKept = getCursor(chat6.id, 'user:june') === 1;
  const memberKept = countSql('SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ?', chat6.id) >= 1;
  const reflectKept = countSql('SELECT COUNT(*) AS n FROM reflect_state WHERE chat_id = ?', chat6.id) === 1;

  ok(
    '项 6 删除边界留存保护',
    del6.status === 200 && costKept && memKept && visionKept && blobKept && cursorKept && memberKept && reflectKept,
    `del=${del6.status} cost=${costKept} mem=${memKept} vision=${visionKept} blob=${blobKept} cursor=${cursorKept} member=${memberKept} reflect=${reflectKept}`,
  );
} catch (err) {
  ok('项 6 删除边界留存保护', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 7：未归档段、不存在/重复删与重入拦截
try {
  const chat7 = createTestChat('状态与重入拦截群');
  const s7a = activeSession(chat7.id);
  const rActive = await apiJson('DELETE', `/api/sessions/${s7a.id}`);
  const rMissing = await apiJson('DELETE', '/api/sessions/nonexistent_session_404');
  const rRepeat = item5DeletedSessionId
    ? await apiJson('DELETE', `/api/sessions/${item5DeletedSessionId}`)
    : { status: 0, json: null };

  archiveSession(s7a.id);
  brakeControl.markSessionDeleting(s7a.id);
  let rInProgress;
  try {
    rInProgress = await apiJson('DELETE', `/api/sessions/${s7a.id}`);
  } finally {
    brakeControl.unmarkSessionDeleting(s7a.id);
  }

  ok(
    '项 7 未归档段、不存在/重复删与重入拦截',
    rActive.status === 409 &&
      rActive.json?.error === 'SESSION_NOT_ARCHIVED' &&
      rMissing.status === 404 &&
      rMissing.json?.error === 'NOT_FOUND' &&
      rRepeat.status === 404 &&
      rRepeat.json?.error === 'NOT_FOUND' &&
      rInProgress.status === 409 &&
      rInProgress.json?.error === 'DELETE_IN_PROGRESS',
    `active=${rActive.status}/${rActive.json?.error} missing=${rMissing.status}/${rMissing.json?.error} repeat=${rRepeat.status}/${rRepeat.json?.error} busy=${rInProgress.status}/${rInProgress.json?.error}`,
  );
} catch (err) {
  ok('项 7 未归档段、不存在/重复删与重入拦截', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 8：seq_floor 防回退、maxSeq 纯净与下游游标/since 实测
let chat8Id = null;
try {
  const chat8 = createTestChat('seq_floor单调与纯净群');
  chat8Id = chat8.id;
  const s8a = activeSession(chat8.id);
  for (let i = 1; i <= 5; i++) {
    appendMessage({ chatId: chat8.id, sessionId: s8a.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: `尾部消息 ${i}` } });
  }
  setCursor(chat8.id, 'user:june', 5);
  archiveSession(s8a.id);

  const del8 = await apiJson('DELETE', `/api/sessions/${s8a.id}`);
  const floorSetting = getSetting(`chat.seq_floor.${chat8.id}`)?.plain;
  const wmAfterDel = seqWatermark(chat8.id);
  const maxAfterDel = maxSeq(chat8.id);

  // 未读应为 0（无虚假未读）
  const unreadBeforeSend = countSql(
    'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND seq > ? AND deleted = 0',
    chat8.id,
    getCursor(chat8.id, 'user:june'),
  );

  const sent = await apiJson('POST', `/api/chats/${chat8.id}/messages`, { text: '删尾段后的新消息' });
  const newSeq = sent.json?.userMessage?.seq;
  const maxAfterSend = maxSeq(chat8.id);
  const sinceRows = getDb()
    .prepare("SELECT seq FROM messages WHERE chat_id = ? AND seq > ? AND kind = 'text' ORDER BY seq ASC")
    .all(chat8.id, 5);

  ok(
    '项 8 seq_floor 防回退、maxSeq 纯净与下游游标/since 实测',
    del8.status === 200 &&
      floorSetting === '5' &&
      wmAfterDel === 5 &&
      maxAfterDel === 0 &&
      unreadBeforeSend === 0 &&
      sent.status === 200 &&
      newSeq === 6 &&
      maxAfterSend >= 6 &&
      sinceRows.some((r) => Number(r.seq) === 6),
    `floor=${floorSetting} wm=${wmAfterDel} maxAfterDel=${maxAfterDel} unread=${unreadBeforeSend} newSeq=${newSeq} since=${JSON.stringify(sinceRows)}`,
  );
} catch (err) {
  ok('项 8 seq_floor 防回退、maxSeq 纯净与下游游标/since 实测', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 9：整群删除同步清理 seq_floor 键
try {
  const beforeKey = chat8Id ? countSql('SELECT COUNT(*) AS n FROM settings WHERE key = ?', `chat.seq_floor.${chat8Id}`) : 0;
  await apiJson('PUT', `/api/chats/${chat8Id}`, { archived: 1 });
  const delChat = await apiJson('DELETE', `/api/chats/${chat8Id}?archivedOnly=1`);
  const afterKey = chat8Id ? countSql('SELECT COUNT(*) AS n FROM settings WHERE key = ?', `chat.seq_floor.${chat8Id}`) : -1;

  ok(
    '项 9 整群删除同步清理 seq_floor 键',
    beforeKey === 1 && delChat.status === 200 && afterKey === 0,
    `before=${beforeKey} delChat=${delChat.status} after=${afterKey}`,
  );
} catch (err) {
  ok('项 9 整群删除同步清理 seq_floor 键', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 10：同群零误刹隔离与排队出队 isSessionDeleting 拦截
try {
  mock.resetCounters();
  const streamStarted = deferred();
  const releaseStream = deferred();
  mock.handler = async (_info, _req, res) => {
    mock.sseHeaders(res);
    mock.sendSseDelta(res, '活跃段前半');
    streamStarted.resolve();
    await Promise.race([releaseStream.promise, sleep(3000)]);
    if (!res.writableEnded) {
      mock.sendSseDelta(res, '活跃段后半', 'stop');
      mock.sendSseUsage(res, 20, 12);
      mock.endSse(res);
    }
  };

  const chat10 = createTestChat('零误刹隔离测试群', { safe_mode: false });
  const s10Arch = activeSession(chat10.id);
  appendMessage({ chatId: chat10.id, sessionId: s10Arch.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: '旧归档段' } });
  const s10Act = startNewSession(chat10.id); // archives s10Arch
  const epochBefore = brakeControl.currentBrakeEpoch(chat10.id);

  await apiJson('POST', `/api/chats/${chat10.id}/messages`, { text: `@${agent.handle} 请慢慢回复`, sessionId: s10Act.id });
  await Promise.race([streamStarted.promise, sleep(3000)]);

  // 流式运行中删同群已归档段 B
  const delB = await apiJson('DELETE', `/api/sessions/${s10Arch.id}`);
  const epochAfter = brakeControl.currentBrakeEpoch(chat10.id);
  releaseStream.resolve();

  const agentFinished = await waitUntil(() => {
    const row = getDb()
      .prepare("SELECT status, body_json FROM messages WHERE chat_id = ? AND session_id = ? AND sender_kind = 'agent' ORDER BY seq DESC LIMIT 1")
      .get(chat10.id, s10Act.id);
    if (!row || row.status !== 'done') return false;
    const body = JSON.parse(row.body_json);
    return typeof body.text === 'string' && body.text.includes('活跃段前半') && body.text.includes('活跃段后半');
  }, 4000);

  // 排队/出队 isSessionDeleting 拦截：标记删除中后触发新轮，不落 queued 占位
  const chat10b = createTestChat('出队拦截测试群', { safe_mode: false });
  const s10c = activeSession(chat10b.id);
  brakeControl.markSessionDeleting(s10c.id);
  let queuedAgentCount = -1;
  try {
    await apiJson('POST', `/api/chats/${chat10b.id}/messages`, { text: `@${agent.handle} 应被出队拦截`, sessionId: s10c.id });
    await sleep(250);
    queuedAgentCount = countSql(
      "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND session_id = ? AND sender_kind = 'agent'",
      chat10b.id,
      s10c.id,
    );
  } finally {
    brakeControl.unmarkSessionDeleting(s10c.id);
  }

  ok(
    '项 10 同群零误刹隔离与排队出队 isSessionDeleting 拦截',
    delB.status === 200 && epochAfter === epochBefore && agentFinished && queuedAgentCount === 0,
    `delB=${delB.status} epoch=${epochBefore}->${epochAfter} finished=${agentFinished} queuedAgent=${queuedAgentCount}`,
  );
} catch (err) {
  ok('项 10 同群零误刹隔离与排队出队 isSessionDeleting 拦截', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 11：在途摘要与删段竞态防孤儿
try {
  mock.resetCounters();
  const unhandledBefore = unhandledCount;
  const llmEntered = deferred();
  const releaseLlm = deferred();
  mock.handler = async (_info, _req, res) => {
    llmEntered.resolve();
    await Promise.race([releaseLlm.promise, sleep(3000)]);
    mock.sseHeaders(res);
    mock.sendSseDelta(res, '这是一份在途摘要内容，不应落入已删会话段。', 'stop');
    mock.sendSseUsage(res, 30, 15);
    mock.endSse(res);
  };

  const chat11 = createTestChat('在途摘要竞态群');
  const s11 = activeSession(chat11.id);
  for (let i = 1; i <= 4; i++) {
    appendMessage({
      chatId: chat11.id,
      sessionId: s11.id,
      senderKind: i % 2 === 1 ? 'user' : 'agent',
      senderId: i % 2 === 1 ? 'user:june' : agent.id,
      kind: 'text',
      body: { text: `摘要素材消息 ${i}` },
    });
  }
  archiveSession(s11.id);

  const sumPromise = summarizeSession(s11.id, { force: true });
  await Promise.race([llmEntered.promise, sleep(3000)]);
  const del11 = await apiJson('DELETE', `/api/sessions/${s11.id}`);
  releaseLlm.resolve();
  const sumRes = await sumPromise;

  const orphanSess = countSql('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', s11.id);
  const orphanMsgs = countSql('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', s11.id);
  const unhandledDelta = unhandledCount - unhandledBefore;

  ok(
    '项 11 在途摘要与删段竞态防孤儿',
    del11.status === 200 &&
      sumRes?.ok === false &&
      sumRes?.reason === 'chat_gone' &&
      orphanSess === 0 &&
      orphanMsgs === 0 &&
      unhandledDelta === 0,
    `del=${del11.status} sum=${JSON.stringify(sumRes)} orphans=${orphanSess}/${orphanMsgs} unhandled=${unhandledDelta}`,
  );
} catch (err) {
  ok('项 11 在途摘要与删段竞态防孤儿', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 12：appendMessage 事务级 sessions 存活校验
try {
  const chat12 = createTestChat('appendMessage存活校验群');
  const s12 = activeSession(chat12.id);
  archiveSession(s12.id);
  await apiJson('DELETE', `/api/sessions/${s12.id}`);

  let threwChatGone = false;
  const tok12 = `ORPHAN_APPEND_${Date.now()}`;
  try {
    appendMessage({
      chatId: chat12.id,
      sessionId: s12.id,
      senderKind: 'agent',
      senderId: agent.id,
      kind: 'text',
      body: { text: tok12 },
    });
  } catch (e) {
    threwChatGone = e instanceof ChatGoneError || e?.code === 'CHAT_GONE';
  }
  const msgCnt = countSql('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', s12.id);
  const ftsCnt = countSql('SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH ?', tok12);

  ok(
    '项 12 appendMessage 事务级 sessions 存活校验',
    threwChatGone && msgCnt === 0 && ftsCnt === 0,
    `threwChatGone=${threwChatGone} msgCnt=${msgCnt} ftsCnt=${ftsCnt}`,
  );
} catch (err) {
  ok('项 12 appendMessage 事务级 sessions 存活校验', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 13：WS session_changed(action='deleted') 广播
try {
  const chat13 = createTestChat('WS删段广播群');
  const s13 = activeSession(chat13.id);
  archiveSession(s13.id);

  const ws = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
  const events = [];
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    try {
      events.push(JSON.parse(String(raw)));
    } catch {
      /* ignore */
    }
  });

  const del13 = await apiJson('DELETE', `/api/sessions/${s13.id}`);
  const gotEvent = await waitUntil(
    () => events.some((e) => e.t === 'session_changed' && e.chatId === chat13.id && e.sessionId === s13.id && e.action === 'deleted'),
    2500,
  );
  ws.close();

  ok(
    '项 13 WS session_changed(action="deleted") 广播',
    del13.status === 200 && gotEvent,
    `del=${del13.status} gotEvent=${gotEvent} events=${events.length}`,
  );
} catch (err) {
  ok('项 13 WS session_changed(action="deleted") 广播', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 14：行为级实测 reconcileSessionFilter 与 sessionsReqSeq 竞态乱序丢弃
try {
  const sOld = { id: 's_old', title: '旧段', status: 'archived', started_at: 100, ended_at: 200 };
  const sNew = { id: 's_new', title: '新段', status: 'active', started_at: 300, ended_at: null };

  const rKeep = reconcileSessionFilter({ sessionId: 's_new' }, [sOld, sNew]);
  const rArchived = reconcileSessionFilter({ sessionId: 's_old' }, [sOld, sNew]);
  const rDeleted = reconcileSessionFilter({ sessionId: 's_gone' }, [sNew]);
  const rAllGone = reconcileSessionFilter({ sessionId: 's_gone' }, [sOld]);
  const rAllStay = reconcileSessionFilter('all', [sOld, sNew]);
  const rIdempotent = reconcileSessionFilter(rArchived.nextFilter, [sOld, sNew]);

  const reconcileOk =
    rKeep.changed === false &&
    rArchived.changed === true &&
    rArchived.clearAnchorHint === true &&
    typeof rArchived.nextFilter === 'object' &&
    rArchived.nextFilter.sessionId === 's_new' &&
    rDeleted.changed === true &&
    rDeleted.clearAnchorHint === true &&
    typeof rDeleted.nextFilter === 'object' &&
    rDeleted.nextFilter.sessionId === 's_new' &&
    rAllGone.changed === true &&
    rAllGone.nextFilter === 'all' &&
    rAllStay.changed === false &&
    rAllStay.nextFilter === 'all' &&
    rIdempotent.changed === false;

  // 真实测试 store.ts 的 sessionsReqSeq 竞态乱序丢弃
  const { useStore } = await import('../apps/web/src/lib/store.ts');
  const origFetch = globalThis.fetch;
  const req1Gate = deferred();
  const req2Gate = deferred();
  let sessionsCallIdx = 0;
  const staleList = [{ id: 's_stale', title: '过期旧列表', status: 'active', started_at: 100, ended_at: null, message_count: 1 }];
  const freshList = [{ id: 's_fresh', title: '最新列表', status: 'active', started_at: 200, ended_at: null, message_count: 2 }];

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/sessions')) {
      sessionsCallIdx += 1;
      if (sessionsCallIdx === 1) {
        await req1Gate.promise;
        return new Response(JSON.stringify(staleList), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      await req2Gate.promise;
      return new Response(JSON.stringify(freshList), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ messages: [], hasMore: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  let outOfOrderDiscarded = false;
  try {
    useStore.setState({
      activeChatId: 'chat_race_14',
      sessions: staleList,
      sessionFilter: { sessionId: 's_stale' },
      anchorHint: '旧摘要提示',
    });
    const p1 = useStore.getState().refreshSessionsAndReconcile('chat_race_14');
    const p2 = useStore.getState().refreshSessionsAndReconcile('chat_race_14');
    // req2 先返回，req1 后返回
    req2Gate.resolve();
    await p2;
    const afterP2Ids = useStore.getState().sessions.map((s) => s.id).join(',');
    req1Gate.resolve();
    await p1;
    const afterP1Ids = useStore.getState().sessions.map((s) => s.id).join(',');
    const filterAfter = useStore.getState().sessionFilter;
    const hintAfter = useStore.getState().anchorHint;
    outOfOrderDiscarded =
      afterP2Ids === 's_fresh' &&
      afterP1Ids === 's_fresh' &&
      typeof filterAfter === 'object' &&
      filterAfter.sessionId === 's_fresh' &&
      hintAfter === '';
  } finally {
    globalThis.fetch = origFetch;
  }

  ok(
    '项 14 行为级实测：reconcileSessionFilter 与 sessionsReqSeq 竞态乱序丢弃',
    reconcileOk && outOfOrderDiscarded,
    `reconcile=${reconcileOk} outOfOrderDiscarded=${outOfOrderDiscarded}`,
  );
} catch (err) {
  ok('项 14 行为级实测：reconcileSessionFilter 与 sessionsReqSeq 竞态乱序丢弃', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 15：行为级实测 已归档段点击拦截 onSelectSessionItem 与取消归档直入
try {
  const prevFilter = { sessionId: 's_cur' };
  const dArc = onSelectSessionItem({ id: 's_arc', status: 'archived' }, prevFilter);
  const dAct = onSelectSessionItem({ id: 's_act', status: 'active' }, prevFilter);
  const barSrc = readSrc('apps/web/src/components/SessionBar.tsx');
  const unarchiveDirectEnter =
    barSrc.includes('api.archiveSession(s.id, archiving)') &&
    barSrc.includes('if (!archiving)') &&
    barSrc.includes('setFilter(s.id)') &&
    barSrc.includes('closeMenu()');

  ok(
    '项 15 行为级实测：已归档段点击拦截 onSelectSessionItem 与取消归档直入',
    dArc.allowSwitch === false &&
      dArc.closeMenu === false &&
      dArc.notice === ARCHIVED_VIEW_BLOCKED_NOTICE &&
      dArc.notice === '已归档对话暂时无法查看，请取消归档后查看。' &&
      dArc.nextFilter === prevFilter &&
      dAct.allowSwitch === true &&
      dAct.closeMenu === true &&
      dAct.notice === '' &&
      typeof dAct.nextFilter === 'object' &&
      dAct.nextFilter.sessionId === 's_act' &&
      unarchiveDirectEnter,
    `arc=${JSON.stringify(dArc)} act=${JSON.stringify(dAct)} unarchiveDirect=${unarchiveDirectEnter}`,
  );
} catch (err) {
  ok('项 15 行为级实测：已归档段点击拦截 onSelectSessionItem 与取消归档直入', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 16：行为级实测 确认弹窗状态机 deleteConfirmTransition 防重入
try {
  const target = { sessionId: 's_del', title: '归档旧段', messageCount: 7, chatTitle: '测试群' };
  const sOpen = deleteConfirmTransition(INITIAL_DELETE_CONFIRM_STATE, { type: 'open', target });
  const sSub1 = deleteConfirmTransition(sOpen, { type: 'submit' });
  const sSub2 = deleteConfirmTransition(sSub1, { type: 'submit' }); // 重入拒绝
  const sCancelBusy = deleteConfirmTransition(sSub1, { type: 'cancel' }); // busy 锁定
  const sFail = deleteConfirmTransition(sSub1, { type: 'fail', error: '网络超时' });
  const sRetry = deleteConfirmTransition(sFail, { type: 'submit' });
  const sSuccess = deleteConfirmTransition(sRetry, { type: 'success' });
  const sCancelIdle = deleteConfirmTransition(sFail, { type: 'cancel' });

  ok(
    '项 16 行为级实测：确认弹窗状态机 deleteConfirmTransition 防重入',
    sOpen.target === target &&
      sOpen.busy === false &&
      sOpen.error === null &&
      sSub1.busy === true &&
      sSub2 === sSub1 &&
      sCancelBusy === sSub1 &&
      sFail.target === target &&
      sFail.busy === false &&
      sFail.error === '网络超时' &&
      sRetry.busy === true &&
      sRetry.error === null &&
      sSuccess.target === null &&
      sSuccess.busy === false &&
      sSuccess.error === null &&
      sCancelIdle.target === null,
    `reentryBlocked=${sSub2 === sSub1} busyCancelLocked=${sCancelBusy === sSub1} failKept=${sFail.target === target && sFail.error === '网络超时'}`,
  );
} catch (err) {
  ok('项 16 行为级实测：确认弹窗状态机 deleteConfirmTransition 防重入', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 17：前端 SessionBar / Composer / store 接线验证
try {
  const storeSrc = readSrc('apps/web/src/lib/store.ts');
  const barSrc = readSrc('apps/web/src/components/SessionBar.tsx');
  const compSrc = readSrc('apps/web/src/components/Composer.tsx');

  const storeOk =
    !storeSrc.includes('writeTarget') &&
    !storeSrc.includes('setWriteTarget') &&
    storeSrc.includes('resolveSendSessionId') &&
    storeSrc.includes('reconcileSessionFilter') &&
    storeSrc.includes('sessionsReqSeq');
  const barOk =
    !barSrc.includes('取消归档并继续') &&
    !barSrc.includes('正在往这段写') &&
    !barSrc.includes('在这段里继续') &&
    !barSrc.includes('正在写') &&
    barSrc.includes('onSelectSessionItem') &&
    barSrc.includes('DeleteSessionConfirmModal') &&
    barSrc.includes('api.deleteSession');
  const compOk =
    !/\bwriteTarget\b/.test(compSrc) &&
    !compSrc.includes('setWriteTarget') &&
    compSrc.includes('resolveSendSessionId') &&
    compSrc.includes("sendTarget.kind === 'blocked'") &&
    compSrc.includes('当前会话段：') &&
    compSrc.includes('回最新段');

  ok(
    '项 17 前端 SessionBar / Composer / store 接线验证',
    storeOk && barOk && compOk,
    `store=${storeOk} bar=${barOk} composer=${compOk}`,
  );
} catch (err) {
  ok('项 17 前端 SessionBar / Composer / store 接线验证', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 18：前端 ChatList 归档文件夹删段接线验证
try {
  const chatListSrc = readSrc('apps/web/src/components/ChatList.tsx');
  const modalSrc = readSrc('apps/web/src/components/DeleteSessionConfirmModal.tsx');

  const oldNoteRemoved = !chatListSrc.includes('单个归档段不支持单独删除');
  const hasCount = chatListSrc.includes('message_count: s.message_count ?? 0');
  const hasDeleteSession = chatListSrc.includes('api.deleteSession(') && chatListSrc.includes('DeleteSessionConfirmModal');
  const modalOk =
    modalSrc.includes('role="alertdialog"') &&
    modalSrc.includes('aria-modal="true"') &&
    modalSrc.includes('确认永久删除已归档会话段') &&
    modalSrc.includes('已记录的成本账本统计与长期记忆将保留');

  ok(
    '项 18 前端 ChatList 归档文件夹删段接线验证',
    oldNoteRemoved && hasCount && hasDeleteSession && modalOk,
    `oldNoteRemoved=${oldNoteRemoved} hasCount=${hasCount} hasDeleteSession=${hasDeleteSession} modal=${modalOk}`,
  );
} catch (err) {
  ok('项 18 前端 ChatList 归档文件夹删段接线验证', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ---------------------------------------------------------------- 清理与总结

try {
  mock.server.closeAllConnections?.();
  mock.server.close();
} catch {
  /* ignore */
}
closeWs();
await app.close();
closeDb();
fs.rmSync(DATA, { recursive: true, force: true });

const passed = results.filter((r) => r.pass).length;
const total = results.length;
console.log(`\n会话段交互与删段：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
if (unhandledCount > 0) {
  console.error('未捕获拒绝详情：', unhandledErrors);
}
if (passed !== total || unhandledCount > 0) process.exit(1);
process.exit(0);
