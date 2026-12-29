import './lib/isolate.mjs';
// v1.14.0 归档文件夹删除整个已归档会话 · 专项验收（15 项）
//
// 依据：docs/design/20261220/DESIGN-20261220-archive-delete-chat-draft.md §5（v3.1）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-archive-delete-chat.mjs
//
// by 知鱼
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `archive-delete-chat-data-${process.pid}`);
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

// 隔离完成后再动态导入服务端模块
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
  getChat,
  appendMessage,
  activeSession,
  startNewSession,
  archiveSession,
  setCursor,
  setSetting,
  visibleMessages,
} = await import('../apps/server/src/core/repo.ts');
const { insertMemory, replaceMemory } = await import('../apps/server/src/core/memory.ts');
const { recordCost } = await import('../apps/server/src/core/cost.ts');
const { writeBlob, resolveBlob } = await import('../apps/server/src/media/blobs.ts');
const { reflect } = await import('../apps/server/src/core/reflect.ts');
const { summarizeSession } = await import('../apps/server/src/core/summarize.ts');
// 命名空间动态导入：先红阶段若尚未导出 markChatDeleting/unmarkChatDeleting/isChatDeleting 不会在顶层 SyntaxError
const brakeControl = await import('../apps/server/src/core/brake-control.ts');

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
registerRoutes(app, { version: '1.14.0-test' });
attachWs(app.server, []);
const apiPort = await freePort();
await app.listen({ port: apiPort, host: '127.0.0.1' });
const API_BASE = `http://127.0.0.1:${apiPort}`;

async function apiJson(method, urlPath, body, extraHeaders = {}, signal = undefined) {
  const headers = { ...extraHeaders };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

const providerId = 'prov-archive-delete-mock';
const encKey = encryptSecret(keyring.peek(), 'sk-mock-archive-delete', `provider:${providerId}:api_key`);
const provider = insertProvider({
  id: providerId,
  label: 'MockArchiveDel',
  kind: 'openai-compat',
  base_url: `http://127.0.0.1:${mockPort}/v1`,
  api_key_enc: encKey.cipher,
  key_dek_enc: encKey.wrappedDek,
});

const hostedAgent = insertAgent({
  name: '慢流测试员',
  handle: uniqueHandle('archdel'),
  persona: '你是验收测试员，回复简洁。',
  provider_id: provider.id,
  model_id: 'mock-slow',
});

// 开启外部通道并创建外部 agent 与 key（用于项 9 与项 11）
await apiJson('PUT', '/api/external/channel', { enabled: true });
const extAgentRes = await apiJson('POST', '/api/agents', {
  name: '外部探针',
  handle: uniqueHandle('extdel'),
  kind: 'external',
});
const extAgentId = extAgentRes.json.id;
const extKeyRes = await apiJson('POST', '/api/external/keys', { agentId: extAgentId, name: 'k-archdel' });
const extKey = extKeyRes.json.secret;
const extAuth = { Authorization: `Bearer ${extKey}` };

const FAST_RULES = {
  speak_policy: 'pooled',
  pool_size: 1,
  max_speakers_per_round: 1,
  agent_can_pass: false,
  gate_mode: 'off',
  auto_continue: false,
  cooldown_seconds: 0,
};

function createTestChat(title, members = ['user:june', hostedAgent.id]) {
  return insertChat({
    kind: 'group',
    title,
    members,
    rules: FAST_RULES,
  });
}

function countSql(sql, ...params) {
  const row = getDb().prepare(sql).get(...params);
  return Number(row?.n ?? 0);
}

function todayMmDd() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ================================================================ 项 1 & 项 2：正常删已归档整会话 + 删除边界留存保护
let item1RetentionRefs = null;
try {
  const db = getDb();
  const chat1 = createTestChat('已归档整删测试群');
  const s1a = activeSession(chat1.id);
  const uniqueMsgToken = `UNIQUE_ARCHIVE_DEL_MSG_${Date.now()}`;
  appendMessage({
    chatId: chat1.id,
    sessionId: s1a.id,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    body: { text: `第一段消息 ${uniqueMsgToken}` },
  });
  archiveSession(s1a.id);
  const s1b = startNewSession(chat1.id);
  appendMessage({
    chatId: chat1.id,
    sessionId: s1b.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    body: { text: `第二段回复 ${uniqueMsgToken}` },
  });
  setCursor(chat1.id, 'user:june', 2);

  // 写入 reflect_state
  db.prepare(
    `INSERT OR REPLACE INTO reflect_state (chat_id, reflected_upto_seq, reflected_upto_message_id, turns_since, tokens_since, importance_since, last_reflect_at, daily_budget_used, daily_budget_day)
     VALUES (?, 1, NULL, 2, 100, 10, NULL, 0, '2026-12-20')`,
  ).run(chat1.id);

  // 写入群级记忆 + revision + vector
  const uniqueGrpMemToken = `UNIQUE_GROUP_MEM_${Date.now()}`;
  const grpMem = insertMemory({
    ownerKind: 'group',
    ownerId: chat1.id,
    text: `群级初版记忆 ${uniqueGrpMemToken}`,
    tags: ['group-del-test'],
    importance: 0.7,
    sourceKind: 'said',
  });
  replaceMemory(grpMem.id, `群级修订记忆 ${uniqueGrpMemToken}`, '测试修订留痕');
  db.prepare(
    `INSERT INTO memory_vectors (memory_id, embedding_model, dim, content_hash, vec, embedded_at)
     VALUES (?, 'mock-emb', 4, 'hash1', ?, ?)`,
  ).run(grpMem.id, Buffer.alloc(16), Date.now());

  // 构造边界留存对象（项 2 检验）
  const agentMem = insertMemory({
    ownerKind: 'agent',
    ownerId: hostedAgent.id,
    text: 'agent 级持久记忆_删群不许动',
    tags: ['keep-agent'],
  });
  const userMem = insertMemory({
    ownerKind: 'user',
    ownerId: 'user:june',
    text: 'user 级持久记忆_删群不许动',
    tags: ['keep-user'],
  });
  recordCost({
    kind: 'chat',
    chatId: chat1.id,
    sessionId: s1b.id,
    providerId: provider.id,
    modelId: 'mock-slow',
    tokensIn: 120,
    tokensOut: 60,
    detail: 'archive-delete-retention',
  });
  const blobHash = writeBlob(Buffer.from(`shared-blob-${Date.now()}`), '.txt');
  const blobFile = resolveBlob(blobHash, 'full');
  db.prepare(
    `INSERT INTO vision_cache (blob_hash, model_id, provider_id, text, tokens_in, tokens_out, cost, created_at, last_hit_at, hits)
     VALUES (?, 'vlm-keep', ?, '留存识图缓存', 10, 5, 0, ?, ?, 1)`,
  ).run(blobHash, provider.id, Date.now(), Date.now());

  item1RetentionRefs = {
    chatId: chat1.id,
    agentMemId: agentMem.id,
    userMemId: userMem.id,
    blobHash,
    blobPath: blobFile?.path ?? '',
  };

  // 先归档再删除
  await apiJson('PUT', `/api/chats/${chat1.id}`, { archived: 1 });
  const del = await apiJson('DELETE', `/api/chats/${chat1.id}?archivedOnly=1`);

  const chatsLeft = countSql('SELECT COUNT(*) AS n FROM chats WHERE id = ?', chat1.id);
  const sessionsLeft = countSql('SELECT COUNT(*) AS n FROM sessions WHERE chat_id = ?', chat1.id);
  const msgsLeft = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat1.id);
  const msgsFtsLeft = countSql('SELECT COUNT(*) AS n FROM messages_fts WHERE text LIKE ?', `%${uniqueMsgToken}%`);
  const membersLeft = countSql('SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ?', chat1.id);
  const cursorsLeft = countSql('SELECT COUNT(*) AS n FROM cursors WHERE chat_id = ?', chat1.id);
  const reflectLeft = countSql('SELECT COUNT(*) AS n FROM reflect_state WHERE chat_id = ?', chat1.id);
  const grpMemLeft = countSql("SELECT COUNT(*) AS n FROM memories WHERE owner_kind = 'group' AND owner_id = ?", chat1.id);
  const grpFtsLeft = countSql('SELECT COUNT(*) AS n FROM memories_fts WHERE text LIKE ?', `%${uniqueGrpMemToken}%`);
  const grpRevLeft = countSql('SELECT COUNT(*) AS n FROM memory_revisions WHERE memory_id = ?', grpMem.id);
  const grpVecLeft = countSql('SELECT COUNT(*) AS n FROM memory_vectors WHERE memory_id = ?', grpMem.id);

  const statOk =
    del.status === 200 &&
    del.json?.ok === true &&
    del.json?.id === chat1.id &&
    typeof del.json?.deleted?.messages === 'number' &&
    del.json.deleted.messages >= 2 &&
    typeof del.json?.deleted?.sessions === 'number' &&
    del.json.deleted.sessions >= 2 &&
    typeof del.json?.deleted?.groupMemories === 'number' &&
    del.json.deleted.groupMemories >= 1;

  const allZero =
    chatsLeft === 0 &&
    sessionsLeft === 0 &&
    msgsLeft === 0 &&
    msgsFtsLeft === 0 &&
    membersLeft === 0 &&
    cursorsLeft === 0 &&
    reflectLeft === 0 &&
    grpMemLeft === 0 &&
    grpFtsLeft === 0 &&
    grpRevLeft === 0 &&
    grpVecLeft === 0;

  ok(
    '项 1 正常删已归档整会话（7 表 + 群级记忆/FTS/revisions/vectors 全归零 + 返回统计）',
    statOk && allZero,
    `status=${del.status} body=${JSON.stringify(del.json)} left={c:${chatsLeft},s:${sessionsLeft},m:${msgsLeft},mfts:${msgsFtsLeft},mem:${membersLeft},cur:${cursorsLeft},ref:${reflectLeft},gm:${grpMemLeft},gfts:${grpFtsLeft},grev:${grpRevLeft},gvec:${grpVecLeft}}`,
  );
} catch (err) {
  ok('项 1 正常删已归档整会话（7 表 + 群级记忆/FTS/revisions/vectors 全归零 + 返回统计）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// 项 2：删除边界留存保护
try {
  const r = item1RetentionRefs;
  const agentKept = r ? countSql('SELECT COUNT(*) AS n FROM memories WHERE id = ?', r.agentMemId) === 1 : false;
  const userKept = r ? countSql('SELECT COUNT(*) AS n FROM memories WHERE id = ?', r.userMemId) === 1 : false;
  const costKept = r ? countSql('SELECT COUNT(*) AS n FROM cost_ledger WHERE chat_id = ?', r.chatId) >= 1 : false;
  const visionKept = r ? countSql('SELECT COUNT(*) AS n FROM vision_cache WHERE blob_hash = ?', r.blobHash) === 1 : false;
  const blobKept = r && r.blobPath ? fs.existsSync(r.blobPath) : false;

  ok(
    '项 2 删除边界留存保护（agent/user 记忆、cost_ledger、vision_cache、磁盘 blobs 完好无损）',
    agentKept && userKept && costKept && visionKept && blobKept,
    `agent=${agentKept} user=${userKept} cost=${costKept} vision=${visionKept} blob=${blobKept}`,
  );
} catch (err) {
  ok('项 2 删除边界留存保护（agent/user 记忆、cost_ledger、vision_cache、磁盘 blobs 完好无损）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 3：未归档会话拦截
let chat3Id = null;
try {
  const chat3 = createTestChat('未归档拦截测试群');
  chat3Id = chat3.id;
  const s3 = activeSession(chat3.id);
  appendMessage({
    chatId: chat3.id,
    sessionId: s3.id,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    body: { text: '未归档消息不可删' },
  });

  const beforeChats = countSql('SELECT COUNT(*) AS n FROM chats WHERE id = ?', chat3.id);
  const beforeMsgs = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat3.id);
  const beforeSess = countSql('SELECT COUNT(*) AS n FROM sessions WHERE chat_id = ?', chat3.id);

  const res = await apiJson('DELETE', `/api/chats/${chat3.id}?archivedOnly=1`);

  const afterChats = countSql('SELECT COUNT(*) AS n FROM chats WHERE id = ?', chat3.id);
  const afterMsgs = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat3.id);
  const afterSess = countSql('SELECT COUNT(*) AS n FROM sessions WHERE chat_id = ?', chat3.id);

  ok(
    '项 3 未归档会话拦截（archived=0 调 ?archivedOnly=1 返 409 CHAT_NOT_ARCHIVED 且数据一行未少）',
    res.status === 409 &&
      res.json?.error === 'CHAT_NOT_ARCHIVED' &&
      afterChats === beforeChats &&
      afterMsgs === beforeMsgs &&
      afterSess === beforeSess,
    `status=${res.status} body=${JSON.stringify(res.json)} rows=${afterChats}/${afterSess}/${afterMsgs}`,
  );
} catch (err) {
  ok('项 3 未归档会话拦截（archived=0 调 ?archivedOnly=1 返 409 CHAT_NOT_ARCHIVED 且数据一行未少）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 4：不存在会话与重复删除
try {
  const rMissing = await apiJson('DELETE', '/api/chats/nonexistent_chat_id_404?archivedOnly=1');

  const chat4 = createTestChat('重复删除测试群');
  await apiJson('PUT', `/api/chats/${chat4.id}`, { archived: 1 });
  const rFirst = await apiJson('DELETE', `/api/chats/${chat4.id}?archivedOnly=1`);
  const rSecond = await apiJson('DELETE', `/api/chats/${chat4.id}?archivedOnly=1`);

  ok(
    '项 4 不存在会话与重复删除均返 404 NOT_FOUND',
    rMissing.status === 404 &&
      rMissing.json?.error === 'NOT_FOUND' &&
      rFirst.status === 200 &&
      rSecond.status === 404 &&
      rSecond.json?.error === 'NOT_FOUND',
    `missing=${rMissing.status}/${rMissing.json?.error} first=${rFirst.status} second=${rSecond.status}/${rSecond.json?.error}`,
  );
} catch (err) {
  ok('项 4 不存在会话与重复删除均返 404 NOT_FOUND', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 5：未归档活跃会话段不可删且归档段区块不误调 deleteChat
try {
  const chat5 = createTestChat('未归档活跃会话段不可删测试群');
  const s5 = activeSession(chat5.id);
  const delSess = await apiJson('DELETE', `/api/sessions/${s5.id}`);

  const chatListSrc = readSrc('apps/web/src/components/ChatList.tsx');
  const segStart = chatListSrc.indexOf('archivedSessions.length > 0');
  const segEnd = segStart >= 0 ? chatListSrc.indexOf('archiveMsg', segStart) : -1;
  const segBlock = segStart >= 0 && segEnd > segStart ? chatListSrc.slice(segStart, segEnd) : '';
  const segUsesDeleteSessionOnly =
    segBlock.length > 0 && !/deleteChat/.test(segBlock) && /api\.deleteSession/.test(chatListSrc);

  ok(
    '项 5 未归档活跃段不可删（DELETE /api/sessions/:id 返 409 SESSION_NOT_ARCHIVED，且 ChatList.tsx archivedSessions 仅调 deleteSession 不误调 deleteChat）',
    delSess.status === 409 && delSess.json?.error === 'SESSION_NOT_ARCHIVED' && segUsesDeleteSessionOnly,
    `status=${delSess.status} err=${delSess.json?.error} segBlockFound=${segBlock.length > 0} segUsesDeleteSessionOnly=${segUsesDeleteSessionOnly}`,
  );
} catch (err) {
  ok('项 5 未归档活跃段不可删（DELETE /api/sessions/:id 返 409 SESSION_NOT_ARCHIVED，且 ChatList.tsx archivedSessions 仅调 deleteSession 不误调 deleteChat）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 6：真慢 mock 流在途硬中止与 epoch 永不归零
try {
  mock.resetCounters();
  const unhandledBefore = unhandledCount;
  let upstreamAborted = false;
  const streamStarted = deferred();

  mock.handler = (_info, _req, res) => {
    mock.sseHeaders(res);
    mock.sendSseDelta(res, '前半截');
    streamStarted.resolve();
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        mock.sendSseDelta(res, '后半截不该落库', 'stop');
        mock.sendSseUsage(res, 15, 10);
        mock.endSse(res);
      }
    }, 2000);
    res.on('close', () => {
      clearTimeout(t);
      if (!res.writableFinished) upstreamAborted = true;
    });
  };

  const chat6 = createTestChat('慢流删聊硬中止测试群');
  const startEpoch = brakeControl.currentBrakeEpoch(chat6.id);

  await apiJson('POST', `/api/chats/${chat6.id}/messages`, { text: '请慢慢回复' });
  await Promise.race([streamStarted.promise, sleep(3000)]);
  await sleep(50);

  await apiJson('PUT', `/api/chats/${chat6.id}`, { archived: 1 });
  const del6 = await apiJson('DELETE', `/api/chats/${chat6.id}?archivedOnly=1`);

  await waitUntil(() => upstreamAborted || mock.state.abortCloses.length >= 1, 1200, 15);
  await sleep(300);

  const brakedAfter = brakeControl.isChatBraked(chat6.id, startEpoch);
  const epochAfter = brakeControl.currentBrakeEpoch(chat6.id);
  const orphanMsgs = countSql('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', chat6.id);
  const unhandledDelta = unhandledCount - unhandledBefore;

  ok(
    '项 6 真慢 mock 流在途硬中止与 epoch 永不归零（上游 abort + isChatBraked=true + epoch>0 + 300ms 零孤儿）',
    del6.status === 200 &&
      (upstreamAborted || mock.state.abortCloses.length >= 1) &&
      brakedAfter === true &&
      epochAfter > 0 &&
      orphanMsgs === 0 &&
      unhandledDelta === 0,
    `del=${del6.status} aborted=${upstreamAborted} closes=${mock.state.abortCloses.length} braked=${brakedAfter} epoch=${epochAfter} orphans=${orphanMsgs} unhandled=${unhandledDelta}`,
  );
} catch (err) {
  ok('项 6 真慢 mock 流在途硬中止与 epoch 永不归零（上游 abort + isChatBraked=true + epoch>0 + 300ms 零孤儿）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 7：reflect 真实 TOCTOU 并发防孤儿
try {
  mock.resetCounters();
  const unhandledBefore = unhandledCount;
  const chat7 = createTestChat('reflect TOCTOU 防孤儿测试群');
  const s7 = activeSession(chat7.id);
  for (let i = 1; i <= 4; i++) {
    appendMessage({
      chatId: chat7.id,
      sessionId: s7.id,
      senderKind: i % 2 === 1 ? 'user' : 'agent',
      senderId: i % 2 === 1 ? 'user:june' : hostedAgent.id,
      kind: 'text',
      body: { text: `反思素材消息第 ${i} 条：长期偏好测试` },
    });
  }

  const llmEntered = deferred();
  const releaseLlm = deferred();
  mock.handler = async (_info, _req, res) => {
    llmEntered.resolve();
    await Promise.race([releaseLlm.promise, sleep(3000)]);
    mock.sseHeaders(res);
    const payload = JSON.stringify({
      questions: ['长期偏好'],
      insights: [{ text: '用户偏好极简透明的交互反馈', because: [1, 2], importance: 0.8 }],
    });
    mock.sendSseDelta(res, payload, 'stop');
    mock.sendSseUsage(res, 40, 20);
    mock.endSse(res);
  };

  const pReflect = reflect(chat7.id, { source: 'manual', agentId: hostedAgent.id });
  await Promise.race([llmEntered.promise, sleep(3000)]);

  // LLM 等待门栓期间归档并删除会话
  await apiJson('PUT', `/api/chats/${chat7.id}`, { archived: 1 });
  const del7 = await apiJson('DELETE', `/api/chats/${chat7.id}?archivedOnly=1`);

  // 放行门栓让 reflect 写回进入事务
  releaseLlm.resolve();
  await pReflect;

  const refStateLeft = countSql('SELECT COUNT(*) AS n FROM reflect_state WHERE chat_id = ?', chat7.id);
  const grpMemLeft = countSql("SELECT COUNT(*) AS n FROM memories WHERE owner_kind = 'group' AND owner_id = ?", chat7.id);
  const unhandledDelta = unhandledCount - unhandledBefore;

  ok(
    '项 7 reflect 真实 TOCTOU 并发防孤儿（LLM 等待期间删聊 → 放行门栓后 reflect_state=0、群记忆=0、零未捕获异常）',
    del7.status === 200 && refStateLeft === 0 && grpMemLeft === 0 && unhandledDelta === 0,
    `del=${del7.status} reflect_state=${refStateLeft} groupMemories=${grpMemLeft} unhandled=${unhandledDelta}`,
  );
} catch (err) {
  ok('项 7 reflect 真实 TOCTOU 并发防孤儿（LLM 等待期间删聊 → 放行门栓后 reflect_state=0、群记忆=0、零未捕获异常）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 8：summarize 真实 TOCTOU 并发防孤儿
try {
  mock.resetCounters();
  const unhandledBefore = unhandledCount;
  const chat8 = createTestChat('summarize TOCTOU 防孤儿测试群');
  const s8 = activeSession(chat8.id);
  for (let i = 1; i <= 3; i++) {
    appendMessage({
      chatId: chat8.id,
      sessionId: s8.id,
      senderKind: i % 2 === 1 ? 'user' : 'agent',
      senderId: i % 2 === 1 ? 'user:june' : hostedAgent.id,
      kind: 'text',
      body: { text: `摘要素材消息第 ${i} 条` },
    });
  }

  const mmdd = todayMmDd();
  const llmEntered = deferred();
  const releaseLlm = deferred();
  mock.handler = async (_info, _req, res) => {
    llmEntered.resolve();
    await Promise.race([releaseLlm.promise, sleep(3000)]);
    mock.sseHeaders(res);
    const summaryText = `已定：${mmdd} 确定删聊边界。\n已做：完成讨论。\n未决：无。\n原话："摘要素材消息"`;
    mock.sendSseDelta(res, summaryText, 'stop');
    mock.sendSseUsage(res, 30, 25);
    mock.endSse(res);
  };

  const pSum = summarizeSession(s8.id, { agentId: hostedAgent.id });
  await Promise.race([llmEntered.promise, sleep(3000)]);

  // LLM 等待门栓期间归档并删除会话
  await apiJson('PUT', `/api/chats/${chat8.id}`, { archived: 1 });
  const del8 = await apiJson('DELETE', `/api/chats/${chat8.id}?archivedOnly=1`);

  releaseLlm.resolve();
  const sumRes = await pSum;

  const sessByChatLeft = countSql('SELECT COUNT(*) AS n FROM sessions WHERE chat_id = ?', chat8.id);
  const sessByIdLeft = countSql('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', s8.id);
  const unhandledDelta = unhandledCount - unhandledBefore;

  ok(
    '项 8 summarize 真实 TOCTOU 并发防孤儿（LLM 等待期间删聊 → 事务复验放弃写回、sessions=0、零未捕获异常）',
    del8.status === 200 &&
      sumRes?.ok === false &&
      sessByChatLeft === 0 &&
      sessByIdLeft === 0 &&
      unhandledDelta === 0,
    `del=${del8.status} sumRes=${JSON.stringify({ ok: sumRes?.ok, error: sumRes?.error })} sess=${sessByChatLeft}/${sessByIdLeft} unhandled=${unhandledDelta}`,
  );
} catch (err) {
  ok('项 8 summarize 真实 TOCTOU 并发防孤儿（LLM 等待期间删聊 → 事务复验放弃写回、sessions=0、零未捕获异常）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 9：外部 /api/ext/chats/:id/wait 单周期早退
try {
  const chat9 = createTestChat('外部 wait 早退测试群', ['user:june', extAgentId, hostedAgent.id]);
  const waitPromise = apiJson(
    'GET',
    `/api/ext/chats/${chat9.id}/wait?since=0&count=1&untilQuiet=0&timeoutSec=30`,
    undefined,
    extAuth,
    AbortSignal.timeout(2500),
  ).catch((e) => ({ status: 0, json: { error: String(e) }, abortedBySafetyTimeout: true }));

  await sleep(80);
  await apiJson('PUT', `/api/chats/${chat9.id}`, { archived: 1 });
  const tDel = Date.now();
  await apiJson('DELETE', `/api/chats/${chat9.id}?archivedOnly=1`);

  const waitRes = await waitPromise;
  const elapsed = Date.now() - tDel;

  ok(
    '项 9 外部 /api/ext/chats/:id/wait 单周期早退（<=500ms 返 reason=chat_gone 且 messages=[]）',
    !waitRes.abortedBySafetyTimeout &&
      waitRes.status === 200 &&
      waitRes.json?.reason === 'chat_gone' &&
      Array.isArray(waitRes.json?.messages) &&
      waitRes.json.messages.length === 0 &&
      elapsed <= 500,
    `status=${waitRes.status} reason=${waitRes.json?.reason} msgs=${waitRes.json?.messages?.length} elapsed=${elapsed}ms`,
  );
} catch (err) {
  ok('项 9 外部 /api/ext/chats/:id/wait 单周期早退（<=500ms 返 reason=chat_gone 且 messages=[]）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 10：并发双删竞态
try {
  const chat10 = createTestChat('并发双删竞态测试群');
  await apiJson('PUT', `/api/chats/${chat10.id}`, { archived: 1 });

  const [r1, r2] = await Promise.all([
    apiJson('DELETE', `/api/chats/${chat10.id}?archivedOnly=1`),
    apiJson('DELETE', `/api/chats/${chat10.id}?archivedOnly=1`),
  ]);
  const statuses = [r1.status, r2.status];
  const n200 = statuses.filter((s) => s === 200).length;
  const n404or409 = statuses.filter((s) => s === 404 || s === 409).length;
  const has5xx = statuses.some((s) => s >= 500);

  ok(
    '项 10 并发双删竞态（精确 1 个 200、1 个 404 或 409、无 500）',
    n200 === 1 && n404or409 === 1 && !has5xx,
    `statuses=${JSON.stringify(statuses)} bodies=${JSON.stringify([r1.json, r2.json])}`,
  );
} catch (err) {
  ok('项 10 并发双删竞态（精确 1 个 200、1 个 404 或 409、无 500）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 11：删除中全写入入口拒写 409 DELETE_IN_PROGRESS
try {
  if (typeof brakeControl.markChatDeleting !== 'function' || typeof brakeControl.unmarkChatDeleting !== 'function') {
    ok(
      '项 11 删除中全写入入口拒写 409 DELETE_IN_PROGRESS（6 个入口全返 409）',
      false,
      'brake-control.ts 尚未导出 markChatDeleting/unmarkChatDeleting',
    );
  } else {
    const chat11 = createTestChat('删中拒写测试群', ['user:june', extAgentId, hostedAgent.id]);
    const s11 = activeSession(chat11.id);
    appendMessage({
      chatId: chat11.id,
      sessionId: s11.id,
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      body: { text: '触发消息' },
    });
    const failedMsg = appendMessage({
      chatId: chat11.id,
      sessionId: s11.id,
      senderKind: 'agent',
      senderId: hostedAgent.id,
      kind: 'text',
      status: 'error',
      body: { text: '', error: 'mock error' },
    });
    const interruptedMsg = appendMessage({
      chatId: chat11.id,
      sessionId: s11.id,
      senderKind: 'agent',
      senderId: hostedAgent.id,
      kind: 'text',
      status: 'interrupted',
      body: { text: '半截正文' },
    });

    const checks = {};
    brakeControl.markChatDeleting(chat11.id);
    try {
      // 注：核实 apps/server/src/api/routes/chats.ts:522 & 541，重试与续写路由为 /api/messages/:id/retry 与 /api/messages/:id/continue
      checks.postMsg = await apiJson('POST', `/api/chats/${chat11.id}/messages`, { text: '删中发消息' });
      checks.putChat = await apiJson('PUT', `/api/chats/${chat11.id}`, { title: '删中改标题' });
      checks.retry = await apiJson('POST', `/api/messages/${failedMsg.id}/retry`, {});
      checks.cont = await apiJson('POST', `/api/messages/${interruptedMsg.id}/continue`, {});
      checks.extMsg = await apiJson('POST', `/api/ext/chats/${chat11.id}/messages`, { text: '外部删中发消息' }, extAuth);
      checks.extRound = await apiJson('POST', `/api/ext/chats/${chat11.id}/round`, { reason: 'test' }, extAuth);
    } finally {
      brakeControl.unmarkChatDeleting(chat11.id);
    }

    const entries = Object.entries(checks);
    const all409 = entries.every(([, r]) => r.status === 409 && r.json?.error === 'DELETE_IN_PROGRESS');
    const summary = entries.map(([k, r]) => `${k}=${r.status}/${r.json?.error ?? ''}`).join(' ');
    ok('项 11 删除中全写入入口拒写 409 DELETE_IN_PROGRESS（6 个入口全返 409）', all409, summary);
  }
} catch (err) {
  ok('项 11 删除中全写入入口拒写 409 DELETE_IN_PROGRESS（6 个入口全返 409）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 12：归档 0→1（数字 1 与布尔 true）立即中止在途慢流，非法 archived: 'yes' 返 400
try {
  async function testArchiveAbortsSlowStream(archivedVal) {
    mock.resetCounters();
    let aborted = false;
    const started = deferred();
    mock.handler = (_info, _req, res) => {
      mock.sseHeaders(res);
      mock.sendSseDelta(res, '归档前片段');
      started.resolve();
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          mock.sendSseDelta(res, '不应吐完', 'stop');
          mock.sendSseUsage(res, 10, 10);
          mock.endSse(res);
        }
      }, 2000);
      res.on('close', () => {
        clearTimeout(t);
        if (!res.writableFinished) aborted = true;
      });
    };
    const chat = createTestChat(`归档中止测试-${String(archivedVal)}`);
    await apiJson('POST', `/api/chats/${chat.id}/messages`, { text: '触发慢流' });
    await Promise.race([started.promise, sleep(3000)]);
    await sleep(50);
    const putRes = await apiJson('PUT', `/api/chats/${chat.id}`, { archived: archivedVal });
    await waitUntil(() => aborted || mock.state.abortCloses.length >= 1, 1000, 15);
    return { status: putRes.status, aborted: aborted || mock.state.abortCloses.length >= 1 };
  }

  const numRes = await testArchiveAbortsSlowStream(1);
  const boolRes = await testArchiveAbortsSlowStream(true);

  const chat12Bad = createTestChat('非法 archived 校验测试群');
  const badRes = await apiJson('PUT', `/api/chats/${chat12Bad.id}`, { archived: 'yes' });

  ok(
    '项 12 归档 0→1（数字 1 与布尔 true）立即中止在途慢流，且非法 archived: "yes" 返 400',
    numRes.status === 200 && numRes.aborted && boolRes.status === 200 && boolRes.aborted && badRes.status === 400,
    `num=${JSON.stringify(numRes)} bool=${JSON.stringify(boolRes)} bad=${badRes.status}`,
  );
} catch (err) {
  ok('项 12 归档 0→1（数字 1 与布尔 true）立即中止在途慢流，且非法 archived: "yes" 返 400', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 13：活跃慢流中仅修改标题不被误杀，流正常完成落库
try {
  mock.resetCounters();
  let aborted = false;
  let finished = false;
  const started = deferred();

  mock.handler = (_info, _req, res) => {
    mock.sseHeaders(res);
    mock.sendSseDelta(res, '第一段');
    started.resolve();
    const t = setTimeout(() => {
      if (!res.writableEnded) {
        mock.sendSseDelta(res, '第二段', 'stop');
        mock.sendSseUsage(res, 20, 15);
        mock.endSse(res);
        finished = true;
      }
    }, 350);
    res.on('close', () => {
      clearTimeout(t);
      if (!res.writableFinished) aborted = true;
    });
  };

  const chat13 = createTestChat('原标题');
  await apiJson('POST', `/api/chats/${chat13.id}/messages`, { text: '测试改标题不中断' });
  await Promise.race([started.promise, sleep(3000)]);
  await sleep(50);

  const putRes = await apiJson('PUT', `/api/chats/${chat13.id}`, { title: '新名' });
  const doneOk = await waitUntil(() => {
    const msgs = visibleMessages(chat13.id, { limit: 20 });
    return msgs.some((m) => m.sender_kind === 'agent' && m.status === 'done');
  }, 3000, 30);

  const agentMsg = visibleMessages(chat13.id, { limit: 20 }).find((m) => m.sender_kind === 'agent');
  const titleNow = getChat(chat13.id)?.title;

  ok(
    '项 13 活跃慢流中仅改标题 PUT { title: "新名" } 不被误杀，流正常完成落库',
    putRes.status === 200 &&
      !aborted &&
      finished &&
      doneOk &&
      agentMsg?.status === 'done' &&
      String(agentMsg?.body?.text ?? '').includes('第一段第二段') &&
      titleNow === '新名',
    `put=${putRes.status} aborted=${aborted} finished=${finished} status=${agentMsg?.status} text=${JSON.stringify(agentMsg?.body?.text)} title=${titleNow}`,
  );
} catch (err) {
  ok('项 13 活跃慢流中仅改标题 PUT { title: "新名" } 不被误杀，流正常完成落库', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 14：WS 广播必达
try {
  const wsEvents = [];
  const ws = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  ws.on('message', (raw) => {
    try {
      wsEvents.push(JSON.parse(String(raw)));
    } catch {
      /* ignore */
    }
  });

  const chat14 = createTestChat('WS 广播必达测试群');
  await apiJson('PUT', `/api/chats/${chat14.id}`, { archived: 1 });
  await sleep(60);
  wsEvents.length = 0;

  const del14 = await apiJson('DELETE', `/api/chats/${chat14.id}?archivedOnly=1`);
  const gotEvent = await waitUntil(
    () => wsEvents.some((e) => e.t === 'chats_changed' && e.chatId === chat14.id),
    1000,
    15,
  );
  ws.close();

  ok(
    '项 14 WS 广播必达（删除已归档会话后真实 WS 客户端收到 { t: "chats_changed", chatId }）',
    del14.status === 200 && gotEvent,
    `del=${del14.status} gotEvent=${gotEvent} events=${JSON.stringify(wsEvents)}`,
  );
} catch (err) {
  ok('项 14 WS 广播必达（删除已归档会话后真实 WS 客户端收到 { t: "chats_changed", chatId }）', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 15：前端 reconcileActiveChatOnBootstrap 行为单测 + api.ts / ChatList.tsx 接线检查
try {
  let reconcileFn = null;
  let importErr = null;
  try {
    const storeMod = await import('../apps/web/src/lib/store.ts');
    if (typeof storeMod.reconcileActiveChatOnBootstrap === 'function') {
      reconcileFn = storeMod.reconcileActiveChatOnBootstrap;
    }
  } catch (e) {
    importErr = e instanceof Error ? e.message : String(e);
  }
  if (!reconcileFn) {
    try {
      const helperMod = await import('../apps/web/src/lib/chat-reconcile.ts');
      if (typeof helperMod.reconcileActiveChatOnBootstrap === 'function') {
        reconcileFn = helperMod.reconcileActiveChatOnBootstrap;
      }
    } catch {
      /* optional helper module */
    }
  }

  let unitOk = false;
  let unitDetail = '';
  if (!reconcileFn) {
    unitDetail = importErr ? `importErr=${importErr}` : '未导出 reconcileActiveChatOnBootstrap';
  } else {
    const goneState = {
      activeChatId: 'chat_deleted',
      messages: [{ id: 'm1' }],
      sessions: [{ id: 's1' }],
      activeSessionId: 's1',
      writeTarget: { chatId: 'chat_deleted', sessionId: 's1' },
      replyTo: { id: 'm1' },
      streaming: { m1: 'partial' },
      queue: [{ msgId: 'm1', agentId: 'a1', state: 'queued' }],
    };
    const rGone = reconcileFn(goneState, [{ id: 'chat_other' }]);
    const rKeep = reconcileFn({ ...goneState, activeChatId: 'chat_keep' }, [{ id: 'chat_keep' }, { id: 'chat_other' }]);

    const goneCleared =
      rGone?.shouldLoadMessages === false &&
      rGone?.activeChatId === null &&
      Array.isArray(rGone?.messages) &&
      rGone.messages.length === 0 &&
      Array.isArray(rGone?.sessions) &&
      rGone.sessions.length === 0 &&
      rGone?.activeSessionId === null &&
      rGone?.sessionFilter === 'auto' &&
      rGone?.replyTo === null &&
      rGone?.streaming != null &&
      typeof rGone.streaming === 'object' &&
      Object.keys(rGone.streaming).length === 0 &&
      Array.isArray(rGone?.queue) &&
      rGone.queue.length === 0;
    const keepOk = rKeep?.shouldLoadMessages === true;
    unitOk = goneCleared && keepOk;
    unitDetail = `goneCleared=${goneCleared} keepOk=${keepOk}`;
  }

  // 静态接线检查：api.ts 与 ChatList.tsx
  const apiSrc = readSrc('apps/web/src/lib/api.ts');
  const apiHasArchivedOnly = /deleteChat\s*:[^;]*archivedOnly[\s\S]{0,200}archivedOnly=1/.test(apiSrc);

  const chatListSrc = readSrc('apps/web/src/components/ChatList.tsx');
  const rowHasDeleteArchivedOnly = /deleteChat\([^)]*archivedOnly\s*:\s*true/.test(chatListSrc);
  const hasConfirmOverlay = /确认永久删除/.test(chatListSrc);
  const segStart = chatListSrc.indexOf('archivedSessions.length > 0');
  const segEnd = segStart >= 0 ? chatListSrc.indexOf('archiveMsg', segStart) : -1;
  const segBlock = segStart >= 0 && segEnd > segStart ? chatListSrc.slice(segStart, segEnd) : '';
  const segSafe = segBlock.length > 0 && !/deleteChat/.test(segBlock);

  ok(
    '项 15 前端 reconcileActiveChatOnBootstrap 行为单测 + api.ts/ChatList.tsx 接线检查',
    unitOk && apiHasArchivedOnly && rowHasDeleteArchivedOnly && hasConfirmOverlay && segSafe,
    `${unitDetail} api=${apiHasArchivedOnly} row=${rowHasDeleteArchivedOnly} confirm=${hasConfirmOverlay} segSafe=${segSafe}`,
  );
} catch (err) {
  ok('项 15 前端 reconcileActiveChatOnBootstrap 行为单测 + api.ts/ChatList.tsx 接线检查', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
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
console.log(`\n摘要：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
if (unhandledCount > 0) {
  console.error('未捕获拒绝详情：', unhandledErrors);
}
if (passed !== total || unhandledCount > 0) process.exit(1);
process.exit(0);
