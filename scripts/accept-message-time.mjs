// v1.17.2 验收 · 消息完成时刻（schema v15）+ 历史消息时间戳进上下文（18 项，#1~#18）
//
// 依据：docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md §2.1 / §2.4 / §5.1
// 口径：
//   · 只在隔离 tmp 库 / 隔离 Fastify 实例里跑，绝不碰 data/app.db
//   · completed_at 由 updateMessageStatus(id, status, at=Date.now()) 在终态 done|error|aborted 时
//     用 COALESCE(completed_at, ?) 写；streaming/queued 不写；reconcileStale 的 interrupted 保持 NULL
//   · 历史行时间戳在说话人前缀**之后**；左列 created_at 按 seq 不下降，agent 终态答句再附完成时刻
//   · 原文窗预算按**实际拼进 prompt 的格式化文本**（含前缀 + 时间戳）计 token
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-message-time.mjs
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'message-time-data');
const DB_DIR = path.join(ROOT, 'apps', 'server', 'src', 'db');

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const config = await import('../apps/server/src/config.ts');
const dbmod = await import('../apps/server/src/db/index.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const dto = await import('../apps/server/src/core/dto.ts');
const ctxmod = await import('../apps/server/src/core/context.ts');
const types = await import('../apps/server/src/providers/types.ts');
const orche = await import('../apps/server/src/core/orchestrator.ts');
const turnmod = await import('../apps/server/src/core/turn.ts');
const brake = await import('../apps/server/src/core/brake-control.ts');
const residue = await import('../apps/server/src/core/residue.ts');
const bus = await import('../apps/server/src/core/bus.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const vault = await import('../apps/server/src/crypto/vault.ts');
const envelope = await import('../apps/server/src/crypto/envelope.ts');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 700)}` : ''}`);
}
async function step(n, label, fn) {
  let pass = false;
  let detail = '';
  try {
    const out = await fn();
    if (out && typeof out === 'object' && 'pass' in out) {
      pass = !!out.pass;
      detail = out.detail ?? '';
    } else {
      pass = !!out;
    }
  } catch (e) {
    detail = 'EXC ' + (e && e.stack ? e.stack : String(e)).split('\n').slice(0, 3).join(' | ');
  }
  ok(`#${n} ${label}`, pass, detail);
  return pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 10000, every = 25) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(every);
  }
}

// 本地时间构造函数：验证「本地时区 + 零填充」时，期望值直接写死为 2026-01-02 03:04:05
const TS = (y, mo, d, h, mi, s, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const U_TS = TS(2026, 1, 2, 3, 4, 5);
const B1_C = TS(2026, 1, 2, 3, 4, 6);
const B1_D = TS(2026, 1, 2, 3, 4, 16);
const X_TS = TS(2026, 1, 2, 3, 4, 7);
const S_C = TS(2026, 1, 2, 3, 4, 10);
const S_D = TS(2026, 1, 2, 3, 4, 25);
const NOOP_C = TS(2026, 1, 2, 3, 4, 11);
const NOOP_D = TS(2026, 1, 2, 3, 4, 26);
const EMPTY_C = TS(2026, 1, 2, 3, 4, 12);
const EMPTY_D = TS(2026, 1, 2, 3, 4, 27);
const OLD_B = TS(2026, 1, 2, 3, 4, 13);
const SLOW_C = TS(2026, 1, 2, 3, 4, 20);
const SLOW_D = TS(2026, 1, 2, 3, 5, 0);
const TOOL_C = TS(2026, 1, 2, 3, 4, 30);
const FILE_C = TS(2026, 1, 2, 3, 4, 31);

// 注入时钟（毫秒，13 位；都晚于建库 now()，可逐值比较 ===）
const T3 = 1800000000111;
const T4 = 1800000000444;
const T5A = 1800000001222;
const T5B = 1800000001333;
const T_D = 1800000002111;
const T_OLD_R = 1800000002555;
const T_OLD_C = 1800000002666;
const T_ERR1 = 1800000002777;
const T_ERR2 = 1800000002888;
const T_BRAKE = 1800000002999;
const T10 = 1800000003100;
const T11A_C = TS(2026, 1, 2, 4, 10, 0);
const T11A_D = TS(2026, 1, 2, 4, 10, 15);
const T11N_C = TS(2026, 1, 2, 4, 11, 0);
const T11U_C = TS(2026, 1, 2, 4, 12, 0);
const T11U_FAKE = TS(2026, 1, 2, 4, 13, 0);

const fmtStamp = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const EXPECT = {
  u: `[${fmtStamp(U_TS)}] 用户第一条`,
  b1: `【乙】[${fmtStamp(B1_C)} → ${fmtStamp(B1_D)}] 乙的答句`,
  x: `【外援·外部】[${fmtStamp(X_TS)}] 外援的话`,
  self: `[${fmtStamp(S_C)} → ${fmtStamp(S_D)}] 自己的答句`,
  oldB: `【乙】[${fmtStamp(OLD_B)}] 旧 agent 消息`,
  slow: `【乙】[${fmtStamp(SLOW_C)} → ${fmtStamp(SLOW_D)}] 乙的慢答句`,
};
const LEGEND = '原文窗每行开头的 [YYYY-MM-DD HH:MM:SS] 是消息时间；agent 的 [开始 → 完成] 后者是回答完成时间。';

console.log('\n=== v1.17.2 验收：completed_at（schema v15）+ 历史消息时间戳进上下文 ===\n');

// ================================================================ #1 / #2：v14 fixture 迁到 v15
let v14db = null;
let v14err = null;
try {
  const dir = path.join(DATA, 'v14-fixture');
  fs.mkdirSync(dir, { recursive: true });
  const fixtureFile = path.join(dir, 'app.db');
  const raw = new DatabaseSync(fixtureFile);
  // 用当前 schema.sql 去掉本批新增的 completed_at 这一行 → v14 形状；其余与 migrate 的新库一致
  const baseSql = fs
    .readFileSync(path.join(DB_DIR, 'schema.sql'), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*completed_at\s+INTEGER\b/.test(line))
    .join('\n');
  raw.exec(baseSql);
  const others = fs
    .readdirSync(DB_DIR)
    .filter((n) => /^schema_v\d+\.sql$/.test(n))
    .sort((a, b) => Number((a.match(/\d+/) ?? ['0'])[0]) - Number((b.match(/\d+/) ?? ['0'])[0]));
  for (const n of others) raw.exec(fs.readFileSync(path.join(DB_DIR, n), 'utf8'));
  raw.prepare('INSERT INTO schema_version(version) VALUES (?)').run(14);
  const ins = raw.prepare(
    'INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0)',
  );
  ins.run('old-user', 'c-v14', 's-v14', 1, 'user', 'user:june', 'text', 'done', 0, null, '{"text":"旧用户消息"}', null, T11N_C);
  ins.run('old-agent', 'c-v14', 's-v14', 2, 'agent', 'old-agent-id', 'text', 'done', 0, null, '{"text":"旧 agent 消息"}', null, T11N_C + 1000);
  raw.close();
  v14db = dbmod.openDb(fixtureFile);
  dbmod.migrate(v14db);
} catch (e) {
  v14err = e;
}

await step(1, 'v14 fixture 迁到 v16：schema_version=16，messages 有 completed_at 列，可读写', () => {
  if (v14err) throw v14err;
  const cols = v14db.prepare('PRAGMA table_info(messages)').all().map((c) => String(c.name));
  const version = v14db.prepare('SELECT version FROM schema_version LIMIT 1').get()?.version;
  let wrote = null;
  if (cols.includes('completed_at')) {
    v14db.prepare('UPDATE messages SET completed_at=? WHERE id=?').run(T3, 'old-user');
    wrote = v14db.prepare('SELECT completed_at FROM messages WHERE id=?').get('old-user')?.completed_at ?? null;
    v14db.prepare('UPDATE messages SET completed_at=NULL WHERE id=?').run('old-user');
  }
  return {
    pass: dbmod.SCHEMA_VERSION === 16 && Number(version) === 16 && cols.includes('completed_at') && wrote === T3,
    detail: `SCHEMA_VERSION=${dbmod.SCHEMA_VERSION} schema_version=${version} hasCol=${cols.includes('completed_at')} wrote=${wrote}`,
  };
});
await step(2, '旧行迁移后 completed_at IS NULL，created_at 原值不变', () => {
  if (v14err) throw v14err;
  const u = v14db.prepare('SELECT * FROM messages WHERE id=?').get('old-user');
  const a = v14db.prepare('SELECT * FROM messages WHERE id=?').get('old-agent');
  const has = (r) => r && Object.prototype.hasOwnProperty.call(r, 'completed_at');
  return {
    pass:
      !!has(u) &&
      u.completed_at === null &&
      u.created_at === T11N_C &&
      !!has(a) &&
      a.completed_at === null &&
      a.created_at === T11N_C + 1000,
    detail: `old-user=${JSON.stringify({ c: u?.created_at, done: u?.completed_at, has: has(u) })} old-agent=${JSON.stringify({ c: a?.created_at, done: a?.completed_at, has: has(a) })}`,
  };
});
try {
  v14db?.close();
} catch {
  /* ignore */
}

// ================================================================ 隔离主库 + 假 provider + 进程内 Fastify
config.ensureDirs();
dbmod.migrate();
await vault.setPassphrase('time-' + crypto.randomBytes(12).toString('hex'));
repo.setSetting('summarize.every_n_turns', { plain: '9999' });
repo.setSetting('reflect.enabled', { plain: '0' });

const fakeState = { holdNext: false, held: [], requests: [], override: null };
function sse(res, obj) {
  res.write('data: ' + JSON.stringify(obj) + '\n\n');
}
function fakeReply(res, text, usage = { prompt_tokens: 100, completion_tokens: 8 }) {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const p of String(text).match(/[\s\S]{1,6}/g) ?? ['']) sse(res, { model: 'fake-time', choices: [{ index: 0, delta: { content: p } }] });
  sse(res, { model: 'fake-time', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sse(res, { model: 'fake-time', choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}
function releaseHeld(text) {
  const h = fakeState.held.shift();
  if (!h) return false;
  fakeReply(h.res, text);
  return true;
}
const fakePort = await freePort();
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (String(req.url) === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-time' }] }));
      return;
    }
    if (!String(req.url).includes('/chat/completions')) {
      res.writeHead(404).end('{}');
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      /* ignore */
    }
    fakeState.requests.push(body);
    const m0 = body.messages?.[0];
    const isGate = body.messages?.length === 1 && typeof m0?.content === 'string' && m0.content.includes('你要不要说话？');
    if (fakeState.override) {
      fakeState.override(res, body);
      return;
    }
    if (fakeState.holdNext) {
      fakeState.holdNext = false;
      fakeState.held.push({ res, body });
      return;
    }
    if (isGate) {
      fakeReply(res, JSON.stringify({ speak: false, reason: '不接话' }), { prompt_tokens: 12, completion_tokens: 3 });
      return;
    }
    fakeReply(res, '假端点回话');
  });
});
await new Promise((r) => fake.listen(fakePort, '127.0.0.1', r));

const { cipher, wrappedDek } = envelope.encryptSecret(envelope.keyring.peek(), 'sk-time-test', 'provider:prov-time:api_key');
repo.insertProvider({
  id: 'prov-time',
  label: '时间假端点',
  kind: 'openai-compat',
  base_url: `http://127.0.0.1:${fakePort}`,
  api_key_enc: cipher,
  key_dek_enc: wrappedDek,
});
const agentA = repo.insertAgent({ id: 'ag-time-a', name: '甲', handle: 'time-a', persona: '测试用。', provider_id: 'prov-time', model_id: 'fake-time' });
const agentB = repo.insertAgent({ id: 'ag-time-b', name: '乙', handle: 'time-b', persona: '测试用。', provider_id: 'prov-time', model_id: 'fake-time' });
const agentExt = repo.insertAgent({ id: 'ag-time-ext', name: '外援', handle: 'time-ext', kind: 'external', persona: '外部。' });

const app = buildFastify();
registerRoutes(app, { version: '1.17.2-test' });
const apiPort = await freePort();
await app.listen({ port: apiPort, host: '127.0.0.1' });
const BASE = `http://127.0.0.1:${apiPort}`;
async function apiCall(p, init = {}) {
  const headers = { ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) };
  const res = await fetch(BASE + p, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

let extSecret = null;
let extSetup = '';
try {
  const ch = await apiCall('/api/external/channel', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  const kr = await apiCall('/api/external/keys', { method: 'POST', body: JSON.stringify({ agentId: agentExt.id }) });
  extSecret = kr.body?.secret ?? null;
  extSetup = `channel=${ch.status} key=${kr.status}`;
} catch (e) {
  extSetup = 'EXC ' + String(e);
}

const normalRules = { gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_max: 0, rules_mode: 'custom' };
function newChat(title, kind, memberIds, rules = normalRules) {
  return repo.insertChat({ kind, title, members: memberIds, rules });
}
let seqCounter = 0;
let rtCounter = 0;
function addMsg(chatId, input) {
  const session = repo.activeSession(chatId);
  return repo.appendMessage({
    id: input.id ?? `mt-${++seqCounter}`,
    chatId,
    sessionId: session.id,
    senderKind: input.senderKind ?? 'agent',
    senderId: input.senderId ?? null,
    kind: input.kind ?? 'text',
    status: input.status ?? 'queued',
    roundToken: input.roundToken ?? null,
    attemptIdx: input.attemptIdx ?? 0,
    body: input.body ?? { text: '' },
  });
}
function queuedAgent(chatId, agentId, opts = {}) {
  return addMsg(chatId, {
    ...opts,
    senderKind: 'agent',
    senderId: agentId,
    kind: opts.kind ?? 'text',
    status: 'queued',
    roundToken: opts.roundToken ?? `rt-${++rtCounter}`,
    attemptIdx: opts.attemptIdx ?? 0,
    body: opts.body ?? { text: '' },
  });
}
function rawRow(id) {
  return dbmod.getDb().prepare('SELECT * FROM messages WHERE id=?').get(id);
}
let hasCompletedColCache = undefined;
function hasCompletedCol() {
  if (hasCompletedColCache === undefined) {
    hasCompletedColCache = dbmod
      .getDb()
      .prepare('PRAGMA table_info(messages)')
      .all()
      .some((c) => String(c.name) === 'completed_at');
  }
  return hasCompletedColCache;
}
function setCols(id, patch) {
  // 红阶段（v14 老结构）没有 completed_at：跳过它，让后面的 18 条断言都能如实报数，而不是脚本中断
  const entries = Object.entries(patch).filter(([k]) => k !== 'completed_at' || hasCompletedCol());
  if (!entries.length) return;
  for (const [k] of entries) if (!/^[a-z_]+$/.test(k)) throw new Error('bad col ' + k);
  const sql = `UPDATE messages SET ${entries.map(([k]) => `${k}=?`).join(',')} WHERE id=?`;
  dbmod.getDb().prepare(sql).run(...entries.map(([, v]) => v), id);
}

// ================================================================ #3~#6：终态写 completed_at
await step(3, 'queued 占位落库 completed_at IS NULL；转终态后非 NULL', () => {
  const chat = newChat('t3-queued', 'dm', [agentA.id]);
  const m = queuedAgent(chat.id, agentA.id);
  const before = rawRow(m.id);
  repo.updateMessageStatus(m.id, 'done', T3);
  const after = rawRow(m.id);
  return {
    pass: before.completed_at === null && typeof after.completed_at === 'number' && after.completed_at === T3 && after.status === 'done',
    detail: `before=${before.completed_at} after=${after.completed_at} expect=${T3}`,
  };
});

await step(4, '注入时钟 t1：completed_at === t1（精确相等），created_at 逐字未变', () => {
  const chat = newChat('t4-inject', 'dm', [agentA.id]);
  const m = queuedAgent(chat.id, agentA.id);
  const created = rawRow(m.id).created_at;
  repo.updateMessageStatus(m.id, 'done', T4);
  const r = rawRow(m.id);
  return { pass: r.completed_at === T4 && r.created_at === created && r.status === 'done', detail: `completed=${r.completed_at}/${T4} created=${r.created_at}/${created}` };
});

await step(5, '同一子轮两人：t1 / t2 分别终态各自精确、不等且按终态顺序', () => {
  const chat = newChat('t5-two', 'group', [agentA.id, agentB.id]);
  const rt = 'rt-t5-two';
  const ma = queuedAgent(chat.id, agentA.id, { roundToken: rt });
  const mb = queuedAgent(chat.id, agentB.id, { roundToken: rt });
  const ca = rawRow(ma.id).created_at;
  const cb = rawRow(mb.id).created_at;
  repo.updateMessageStatus(ma.id, 'done', T5A);
  repo.updateMessageStatus(mb.id, 'done', T5B);
  const ra = rawRow(ma.id);
  const rb = rawRow(mb.id);
  return {
    pass: ra.completed_at === T5A && rb.completed_at === T5B && ra.completed_at !== rb.completed_at && ra.completed_at < rb.completed_at && ra.created_at === ca && rb.created_at === cb,
    detail: `A=${ra.completed_at}/${T5A} B=${rb.completed_at}/${T5B} createdUnchanged=${ra.created_at === ca && rb.created_at === cb}`,
  };
});

await step(6, '重复终态 COALESCE 不改写；streaming / queued 不写 completed_at', () => {
  const chat = newChat('t6-coalesce', 'dm', [agentA.id]);
  const m = queuedAgent(chat.id, agentA.id);
  repo.updateMessageStatus(m.id, 'streaming', T_D - 100);
  let r = rawRow(m.id);
  const noStreaming = r.status === 'streaming' && r.completed_at === null;
  repo.updateMessageStatus(m.id, 'queued', T_D - 50);
  r = rawRow(m.id);
  const noQueued = r.status === 'queued' && r.completed_at === null;
  repo.updateMessageStatus(m.id, 'done', T_D);
  r = rawRow(m.id);
  const firstDone = r.completed_at === T_D && r.status === 'done';
  repo.updateMessageStatus(m.id, 'done', T_D + 10);
  r = rawRow(m.id);
  const repeatDone = r.completed_at === T_D;
  repo.updateMessageStatus(m.id, 'error', T_D + 20);
  r = rawRow(m.id);
  const afterError = r.status === 'error' && r.completed_at === T_D;
  repo.updateMessageStatus(m.id, 'aborted', T_D + 30);
  r = rawRow(m.id);
  const afterAborted = r.status === 'aborted' && r.completed_at === T_D;
  return {
    pass: noStreaming && noQueued && firstDone && repeatDone && afterError && afterAborted,
    detail: `noStreaming=${noStreaming} noQueued=${noQueued} first=${firstDone} repeat=${repeatDone} error=${afterError} aborted=${afterAborted} final=${r.completed_at}`,
  };
});

// ================================================================ #7：retry / continue 新 attempt 行
await step(7, 'retry / continue 各建 attempt+1 新行：旧行 completed_at 保持，新行完结后才各有', async () => {
  const chatR = newChat('t7-retry', 'dm', [agentA.id]);
  const chatC = newChat('t7-continue', 'dm', [agentA.id]);
  const oldR = queuedAgent(chatR.id, agentA.id, { roundToken: 'rt-t7-retry', attemptIdx: 0 });
  repo.updateMessageBody(oldR.id, { text: '', error: { code: 'TESTERR', message: '预置失败' } });
  repo.updateMessageStatus(oldR.id, 'error', T_OLD_R);
  const oldC = queuedAgent(chatC.id, agentA.id, { roundToken: 'rt-t7-cont', attemptIdx: 0 });
  repo.updateMessageBody(oldC.id, { text: '前半句断在这里' });
  repo.updateMessageStatus(oldC.id, 'error', T_OLD_C);

  let rMid = null;
  let cMid = null;
  let detail = '';
  try {
    fakeState.held.length = 0;
    fakeState.holdNext = true;
    const rr = await orche.retryMessage(oldR.id);
    const newRId = rr.newMsgId ?? null;
    const reachedR = await waitFor(() => fakeState.held.length >= 1, 8000);
    rMid = newRId ? rawRow(newRId) : null;
    const oldRMid = rawRow(oldR.id);
    const midR = rr.ok && reachedR && rMid && rMid.attempt_idx === 1 && rMid.round_token === 'rt-t7-retry' && rMid.status === 'streaming' && rMid.completed_at === null && oldRMid.status === 'error' && oldRMid.completed_at === T_OLD_R;
    releaseHeld('重试后的回答');
    const endR = newRId ? await waitFor(() => { const x = rawRow(newRId); return x && x.status === 'done' ? x : null; }, 10000) : null;
    const oldREnd = rawRow(oldR.id);
    const endROK = !!endR && typeof endR.completed_at === 'number' && endR.completed_at > 0 && oldREnd.status === 'error' && oldREnd.completed_at === T_OLD_R && oldREnd.attempt_idx === 0;

    fakeState.held.length = 0;
    fakeState.holdNext = true;
    const cr = await orche.continueMessage(oldC.id);
    const newCId = cr.newMsgId ?? null;
    const reachedC = await waitFor(() => fakeState.held.length >= 1, 8000);
    cMid = newCId ? rawRow(newCId) : null;
    const oldCMid = rawRow(oldC.id);
    const midC = cr.ok && reachedC && cMid && cMid.attempt_idx === 1 && cMid.round_token === 'rt-t7-cont' && cMid.status === 'streaming' && cMid.completed_at === null && oldCMid.status === 'error' && oldCMid.completed_at === T_OLD_C;
    releaseHeld('接着说完。');
    const endC = newCId ? await waitFor(() => { const x = rawRow(newCId); return x && x.status === 'done' ? x : null; }, 10000) : null;
    const oldCEnd = rawRow(oldC.id);
    const endCOK = !!endC && typeof endC.completed_at === 'number' && endC.completed_at > 0 && oldCEnd.status === 'error' && oldCEnd.completed_at === T_OLD_C && String(oldCEnd.body_json).includes('continued_by');
    detail = `retry ok=${rr.ok} att=${rMid?.attempt_idx} midStatus=${rMid?.status} midC=${rMid?.completed_at} endC=${endR?.completed_at} oldC=${oldREnd?.completed_at}/${T_OLD_R}; cont ok=${cr.ok} att=${cMid?.attempt_idx} midStatus=${cMid?.status} midC=${cMid?.completed_at} endC=${endC?.completed_at} oldC=${oldCEnd?.completed_at}/${T_OLD_C}`;
    return { pass: midR && endROK && midC && endCOK, detail };
  } finally {
    while (fakeState.held.length) releaseHeld('finally');
  }
});

// ================================================================ #8：gate-pass 终态路径
await step(8, 'gate-pass 终态路径写 completed_at，body / usage 的 pass 结果保持', async () => {
  const chat = newChat('t8-gate', 'dm', [agentA.id], { gate_mode: 'llm', agent_can_pass: true, auto_continue: false, cooldown_max: 0, rules_mode: 'custom' });
  const beforeReq = fakeState.requests.length;
  const sent = await orche.sendUserMessage({ chatId: chat.id, text: '这一轮你不用说话' });
  const rt = sent.roundToken;
  const gateRow = await waitFor(() => {
    const r = dbmod.getDb().prepare("SELECT * FROM messages WHERE chat_id=? AND round_token=? AND sender_kind='agent'").get(chat.id, rt);
    return r && r.status === 'done' ? r : null;
  }, 10000);
  const body = gateRow?.body_json ? JSON.parse(String(gateRow.body_json)) : null;
  const usage = gateRow?.usage_json ? JSON.parse(String(gateRow.usage_json)) : null;
  const gateReq = fakeState.requests.slice(beforeReq).find((x) => Array.isArray(x.messages) && x.messages.length === 1 && String(x.messages[0].content).includes('你要不要说话？'));
  const pass =
    !!gateRow &&
    gateRow.status === 'done' &&
    gateRow.kind === 'pass' &&
    typeof gateRow.completed_at === 'number' &&
    gateRow.completed_at > 0 &&
    !!body &&
    String(body.text ?? '').startsWith('[pass] ') &&
    String(body.text ?? '').includes('不接话') &&
    usage?.kind === 'gate' &&
    usage?.tokens_in === 12 &&
    usage?.tokens_out === 3 &&
    !!gateReq;
  return {
    pass,
    detail: `speakers=${JSON.stringify(sent.speakers)} reason=${sent.reason} row=${gateRow?.status}/${gateRow?.kind}/${gateRow?.completed_at} body=${JSON.stringify(body)?.slice(0, 90)} usage=${JSON.stringify(usage)} gateReq=${!!gateReq}`,
  };
});

// ================================================================ #9：pre-stream error ×2、brake aborted、reconcileStale
await step(9, 'pre-stream error ×2 + brake-control aborted 写 completed_at；reconcileStale 的 interrupted 保持 NULL', async () => {
  const agN = repo.insertAgent({ id: 'ag-noprov', name: '无模型', handle: 'time-noprov', persona: '测试用。' });
  const agBad = repo.insertAgent({ id: 'ag-badprov', name: '坏配置', handle: 'time-badprov', persona: '测试用。', provider_id: 'prov-missing', model_id: 'ghost-model' });
  const c1 = newChat('t9-noprov', 'dm', [agN.id]);
  const c2 = newChat('t9-badprov', 'dm', [agBad.id]);
  const m1 = queuedAgent(c1.id, agN.id, { roundToken: 'rt-t9a' });
  const m2 = queuedAgent(c2.id, agBad.id, { roundToken: 'rt-t9b' });
  const realNow = Date.now;
  let res1;
  let res2;
  try {
    Date.now = () => T_ERR1;
    res1 = await turnmod.runTurn({
      chat: repo.getChat(c1.id),
      agent: repo.getAgent(agN.id),
      sessionId: repo.activeSession(c1.id).id,
      roundToken: 'rt-t9a',
      triggerText: '',
      msgId: m1.id,
      brakeEpoch: brake.currentBrakeEpoch(c1.id),
    });
  } finally {
    Date.now = realNow;
  }
  try {
    Date.now = () => T_ERR2;
    res2 = await turnmod.runTurn({
      chat: repo.getChat(c2.id),
      agent: repo.getAgent(agBad.id),
      sessionId: repo.activeSession(c2.id).id,
      roundToken: 'rt-t9b',
      triggerText: '',
      msgId: m2.id,
      brakeEpoch: brake.currentBrakeEpoch(c2.id),
    });
  } finally {
    Date.now = realNow;
  }
  const r1 = rawRow(m1.id);
  const r2 = rawRow(m2.id);

  const c3 = newChat('t9-brake', 'dm', [agentA.id]);
  const m3 = queuedAgent(c3.id, agentA.id, { roundToken: 'rt-t9c' });
  try {
    Date.now = () => T_BRAKE;
    brake.abortBeforeStream(c3.id, agentA.id, m3.id);
  } finally {
    Date.now = realNow;
  }
  const r3 = rawRow(m3.id);

  const c4 = newChat('t9-reconcile', 'dm', [agentA.id]);
  const q = queuedAgent(c4.id, agentA.id, { roundToken: 'rt-t9dq' });
  const s = queuedAgent(c4.id, agentA.id, { roundToken: 'rt-t9ds' });
  setCols(s.id, { status: 'streaming' });
  const fixed = repo.reconcileStale();
  const rq = rawRow(q.id);
  const rs = rawRow(s.id);
  const pass =
    res1?.status === 'error' &&
    r1.status === 'error' &&
    r1.completed_at === T_ERR1 &&
    res2?.status === 'error' &&
    r2.status === 'error' &&
    r2.completed_at === T_ERR2 &&
    r3.status === 'aborted' &&
    r3.completed_at === T_BRAKE &&
    rq.status === 'interrupted' &&
    rq.completed_at === null &&
    rs.status === 'interrupted' &&
    rs.completed_at === null &&
    fixed >= 2;
  return {
    pass,
    detail: `r1=${r1.status}/${r1.completed_at} want ${T_ERR1}; r2=${r2.status}/${r2.completed_at} want ${T_ERR2}; r3=${r3.status}/${r3.completed_at} want ${T_BRAKE}; interrupted=${rq.status}/${rq.completed_at},${rs.status}/${rs.completed_at}; fixed=${fixed}`,
  };
});

// ================================================================ #10：DTO / api/ext 透出
await step(10, 'toMessageDto / api/ext 消息输出有 completedAt（user / 旧行 null，agent done 有值）', async () => {
  const chat = newChat('t10-ext', 'group', [agentA.id, agentExt.id]);
  const u = addMsg(chat.id, { senderKind: 'user', senderId: 'user:june', status: 'done', kind: 'text', body: { text: '外部读的用户消息' } });
  const a = queuedAgent(chat.id, agentA.id, { roundToken: 'rt-t10' });
  repo.updateMessageBody(a.id, { text: '外部读的 agent 答句' });
  repo.updateMessageStatus(a.id, 'done', T10);
  const old = addMsg(chat.id, { senderKind: 'agent', senderId: agentA.id, status: 'done', kind: 'text', roundToken: 'rt-t10-old', body: { text: '外部读的旧 agent 消息' } });
  const du = dto.toMessageDto(repo.getMessage(u.id));
  const da = dto.toMessageDto(repo.getMessage(a.id));
  const dold = dto.toMessageDto(repo.getMessage(old.id));
  const dtoOK =
    !!du &&
    Object.prototype.hasOwnProperty.call(du, 'completedAt') &&
    du.completedAt === null &&
    du.createdAt === u.created_at &&
    !!da &&
    da.completedAt === T10 &&
    da.createdAt === a.created_at &&
    !!dold &&
    Object.prototype.hasOwnProperty.call(dold, 'completedAt') &&
    dold.completedAt === null;
  let extOK = false;
  let extDetail = `extSecret=${!!extSecret} ${extSetup}`;
  if (extSecret) {
    const er = await apiCall(`/api/ext/chats/${chat.id}/messages?limit=200&advance=0`, { headers: { Authorization: `Bearer ${extSecret}` } });
    const list = er.body?.messages ?? [];
    const eu = list.find((m) => m.id === u.id);
    const ea = list.find((m) => m.id === a.id);
    const eo = list.find((m) => m.id === old.id);
    extOK =
      er.status === 200 &&
      !!eu &&
      Object.prototype.hasOwnProperty.call(eu, 'completedAt') &&
      eu.completedAt === null &&
      !!ea &&
      ea.completedAt === T10 &&
      ea.createdAt === a.created_at &&
      !!eo &&
      Object.prototype.hasOwnProperty.call(eo, 'completedAt') &&
      eo.completedAt === null;
    extDetail = `http=${er.status} count=${list.length} user=${eu?.completedAt} agent=${ea?.completedAt} old=${eo?.completedAt} keys=${Object.keys(list[0] ?? {}).join(',')}`;
  }
  return { pass: dtoOK && extOK, detail: `dto user=${du?.completedAt} agent=${da?.completedAt} old=${dold?.completedAt}; ext ${extDetail}` };
});

// ================================================================ #11：lastMessagePreview / chatpreview.ts
await step(11, 'lastMessagePreview.at / chatpreview.ts 按 sender_kind=agent 用 completed_at ?? created_at，user 不串列', async () => {
  const cA = newChat('t11-agent', 'dm', [agentA.id]);
  const mA = queuedAgent(cA.id, agentA.id, { roundToken: 'rt-t11a' });
  repo.updateMessageBody(mA.id, { text: '预览 agent 终态' });
  setCols(mA.id, { created_at: T11A_C });
  repo.updateMessageStatus(mA.id, 'done', T11A_D);
  const cN = newChat('t11-old-agent', 'dm', [agentA.id]);
  const mN = addMsg(cN.id, { senderKind: 'agent', senderId: agentA.id, status: 'done', kind: 'text', body: { text: '预览旧 agent' } });
  setCols(mN.id, { created_at: T11N_C, completed_at: null });
  const cU = newChat('t11-user', 'dm', [agentA.id]);
  const mU = addMsg(cU.id, { senderKind: 'user', senderId: 'user:june', status: 'done', kind: 'text', body: { text: '预览用户' } });
  setCols(mU.id, { created_at: T11U_C, completed_at: T11U_FAKE });
  const pA = repo.lastMessagePreview(cA.id);
  const pN = repo.lastMessagePreview(cN.id);
  const pU = repo.lastMessagePreview(cU.id);
  const serverOK = pA?.at === T11A_D && pN?.at === T11N_C && pU?.at === T11U_C && pU?.at !== T11U_FAKE;

  const web = await import('../apps/web/src/lib/chatpreview.ts');
  const shape = (over) => ({ id: 'x', seq: 1, kind: 'text', status: 'done', senderKind: 'agent', senderId: agentA.id, body: { text: '预览' }, createdAt: T11A_C, ...over });
  const wA = web.previewOfMessage(shape({ completedAt: T11A_D }));
  const wN = web.previewOfMessage(shape({ completedAt: null }));
  const wU = web.previewOfMessage(shape({ senderKind: 'user', senderId: 'user:june', createdAt: T11U_C, completedAt: T11U_FAKE }));
  const webOK = wA?.at === T11A_D && wN?.at === T11A_C && wU?.at === T11U_C;
  return {
    pass: serverOK && webOK,
    detail: `server agent=${pA?.at}/${T11A_D} old=${pN?.at}/${T11N_C} user=${pU?.at}/${T11U_C}; web agent=${wA?.at}/${T11A_D} old=${wN?.at} user=${wU?.at}/${T11U_C}`,
  };
});

// ================================================================ #12：displayedAt()
await step(12, 'displayedAt()：agent 取 completedAt，无则回退 createdAt；user 只取 createdAt', async () => {
  let mod = null;
  try {
    mod = await import('../apps/web/src/lib/messageTime.ts');
  } catch {
    mod = null;
  }
  const d = mod?.displayedAt;
  if (typeof d !== 'function') return { pass: false, detail: 'apps/web/src/lib/messageTime.ts / displayedAt 不存在' };
  const a1 = d({ senderKind: 'agent', createdAt: 100, completedAt: 200 });
  const a2 = d({ senderKind: 'agent', createdAt: 100, completedAt: null });
  const a3 = d({ senderKind: 'agent', createdAt: 100 });
  const u1 = d({ senderKind: 'user', createdAt: 100, completedAt: 200 });
  return { pass: a1 === 200 && a2 === 100 && a3 === 100 && u1 === 100, detail: `agent=${a1}/${a2}/${a3} user=${u1}` };
});

// ================================================================ 上下文夹具（#13~#17）
const ctxChat = newChat('时间戳群', 'group', [agentA.id, agentB.id]);
function addCtx(id, senderKind, senderId, kind, body) {
  return addMsg(ctxChat.id, { id, senderKind, senderId, kind, status: 'done', body, roundToken: null, attemptIdx: 0 });
}
const mU1 = addCtx('ctx-u1', 'user', 'user:june', 'text', { text: '用户第一条' });
setCols(mU1.id, { created_at: U_TS });
const mB1 = addCtx('ctx-b1', 'agent', agentB.id, 'text', { text: '乙的答句' });
setCols(mB1.id, { created_at: B1_C, completed_at: B1_D, status: 'done' });
const mX1 = addCtx('ctx-x1', 'agent', agentExt.id, 'text', { text: '外援的话' });
setCols(mX1.id, { created_at: X_TS, completed_at: null, status: 'done' });
const mS1 = addCtx('ctx-s1', 'agent', agentA.id, 'text', { text: '自己的答句' });
setCols(mS1.id, { created_at: S_C, completed_at: S_D, status: 'done' });
const mN1 = addCtx('ctx-n1', 'agent', agentA.id, 'text', { text: '', turn_outcome: 'noop_with_trace', trace: '只调用了工具' });
setCols(mN1.id, { created_at: NOOP_C, completed_at: NOOP_D, status: 'done' });
const mE1 = addCtx('ctx-e1', 'agent', agentA.id, 'text', { text: '', turn_outcome: 'empty_completion', trace: '模型返回空' });
setCols(mE1.id, { created_at: EMPTY_C, completed_at: EMPTY_D, status: 'done' });
const mOB = addCtx('ctx-ob', 'agent', agentB.id, 'text', { text: '旧 agent 消息' });
setCols(mOB.id, { created_at: OLD_B, completed_at: null, status: 'done' });
const mSL = addCtx('ctx-slow', 'agent', agentB.id, 'text', { text: '乙的慢答句' });
setCols(mSL.id, { created_at: SLOW_C, completed_at: SLOW_D, status: 'done' });
const mTL = addCtx('ctx-tool', 'agent', agentB.id, 'tool_result', { text: '工具结果行' });
setCols(mTL.id, { created_at: TOOL_C, completed_at: null, status: 'done' });
const mFL = addCtx('ctx-file', 'user', 'user:june', 'file', { text: '文件行', attachments: [{ blob: 'deadbeef', name: 'a.txt', mime: 'text/plain', size: 3 }] });
setCols(mFL.id, { created_at: FILE_C, completed_at: null, status: 'done' });
// v1.22.4：tool_result 已纳入 L1_QUERY_EXCLUDED_KINDS，mTL 仍插库但不应进入 L1 上下文
const ctxOrder = [mU1, mB1, mX1, mS1, mN1, mE1, mOB, mSL, mFL].map((m) => m.id);

const ctxCaps = { ...types.DEFAULT_CAPS, contextWindow: 200000 };
const ctxAsm = ctxmod.assemble({
  agent: repo.getAgent(agentA.id),
  chat: repo.getChat(ctxChat.id),
  members: [repo.getAgent(agentA.id), repo.getAgent(agentB.id)],
  caps: ctxCaps,
  currentText: '现在说一句',
  sessionId: repo.activeSession(ctxChat.id).id,
});
const hist = ctxAsm.messages.slice(1, -1).map((m) => ({
  role: m.role,
  content: Array.isArray(m.content) ? m.content.map((p) => (p && p.text) || '').join('') : String(m.content ?? ''),
}));
const toolResultExcluded = !ctxAsm.picked.some((m) => m.id === mTL.id);
const ctxOrderOK = toolResultExcluded && ctxAsm.picked.map((m) => m.id).join(',') === ctxOrder.join(',');

// ================================================================ #13~#17：历史时间戳
await step(13, '上下文历史用户消息行首是 [YYYY-MM-DD HH:MM:SS]；零填充、本地时区', () => {
  const c = hist[0];
  const pass =
    ctxOrderOK &&
    c?.role === 'user' &&
    c.content === EXPECT.u &&
    /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /.test(c.content) &&
    fmtStamp(U_TS) === '2026-01-02 03:04:05';
  return { pass, detail: `orderOK=${ctxOrderOK} got=${JSON.stringify(c?.content)} expect=${JSON.stringify(EXPECT.u)}` };
});

await step(14, '其他 agent 保留【名】+ [created_at → completed_at]；外部 agent 保留【名·外部】+ 单时间', () => {
  const b = hist[1];
  const x = hist[2];
  const pass =
    ctxOrderOK &&
    b?.role === 'user' &&
    b.content === EXPECT.b1 &&
    b.content.startsWith('【乙】[') &&
    x?.role === 'user' &&
    x.content === EXPECT.x &&
    x.content.startsWith('【外援·外部】[') &&
    !x.content.includes('→');
  return { pass, detail: `b=${JSON.stringify(b?.content)} x=${JSON.stringify(x?.content)}` };
});

await step(15, '自己的 assistant 历史同样带 [created → completed]；noop_with_trace / empty_completion 有可读时间不漏', () => {
  const s = hist[3];
  const n = hist[4];
  const e = hist[5];
  const okS = s?.role === 'assistant' && s.content === EXPECT.self;
  const okN = n?.role === 'assistant' && n.content.startsWith(`[${fmtStamp(NOOP_C)} → ${fmtStamp(NOOP_D)}] `) && n.content.includes('只调用了工具') && n.content.includes('没有输出正文');
  const okE = e?.role === 'assistant' && e.content.startsWith(`[${fmtStamp(EMPTY_C)} → ${fmtStamp(EMPTY_D)}] `) && e.content.includes('模型返回空') && e.content.includes('没有产出任何内容');
  return { pass: ctxOrderOK && okS && okN && okE, detail: `self=${JSON.stringify(s?.content)} noop=${JSON.stringify(n?.content)} empty=${JSON.stringify(e?.content)}` };
});

await step(16, 'completed_at=NULL 的旧 agent 回退单 [created_at]，不产出 null / NaN / 空时间', () => {
  const o = hist[6];
  const all = hist.map((h) => h.content);
  const noBad = all.every((c) => !/\[\s*(?:null|undefined|NaN)\b/i.test(c)) && all.every((c) => !/Invalid Date/.test(c));
  const pass = ctxOrderOK && o?.role === 'user' && o.content === EXPECT.oldB && o.content.startsWith('【乙】[') && !o.content.includes('→') && noBad;
  return { pass, detail: `old=${JSON.stringify(o?.content)} expect=${JSON.stringify(EXPECT.oldB)} noBad=${noBad}` };
});

await step(17, 'renderMessageText 直接调用无时间戳；左侧 created_at 按 seq 不下降（完成晚于后续行也不倒挂）；静态段含图例', () => {
  const direct = ctxmod.renderMessageText(repo.getMessage(mSL.id));
  const directFile = ctxmod.renderMessageText(repo.getMessage(mFL.id));
  const noStampInRender = direct === '乙的慢答句' && !/\d{4}-\d{2}-\d{2}/.test(direct) && directFile.includes('文件行') && directFile.includes('read_attachment') && !/\d{4}-\d{2}-\d{2}/.test(directFile);
  const stampRe = /\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?: → (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}))?\]/;
  const stamps = [];
  for (const h of hist) {
    const m = h.content.match(stampRe);
    if (!m) {
      stamps.push(null);
      continue;
    }
    stamps.push({ left: m[1], right: m[2] ?? null });
  }
  const monotone = stamps.every((s) => s !== null) && stamps.every((s, i) => i === 0 || String(stamps[i - 1].left) <= s.left);
  const inversion =
    toolResultExcluded &&
    hist[7]?.content.includes(`[${fmtStamp(SLOW_C)} → ${fmtStamp(SLOW_D)}]`) &&
    hist[8]?.content.startsWith(`[${fmtStamp(FILE_C)}] `) &&
    stamps[7]?.left === fmtStamp(SLOW_C) &&
    stamps[7]?.right === fmtStamp(SLOW_D) &&
    stamps[8]?.left === fmtStamp(FILE_C) &&
    stamps[8].left < stamps[7].right;
  const st = String(ctxAsm.staticText ?? '');
  const legendOK = st.includes(LEGEND) && st.includes('开始 → 完成') && st.indexOf(LEGEND) >= 0 && st.indexOf(LEGEND) < st.indexOf('## 人设');
  // segmentHashes.name='identity' 必须覆盖顶部 `## 当前会话` 块里的标题与图例（v1.17.3 起图例紧跟标题）；
  // 同一 chat 再装一次静态段 / hash 不变（没有把挂钟塞进静态段）
  let identityHashOK = false;
  try {
    const segs = ctxmod.staticSegments(repo.getAgent(agentA.id), repo.getChat(ctxChat.id), [repo.getAgent(agentA.id), repo.getAgent(agentB.id)]);
    const idSeg = segs.find((s) => s.name === 'identity');
    const ctxIdentity = ctxAsm.segmentHashes.find((h) => h.name === 'identity');
    const expectedHash = idSeg ? crypto.createHash('sha256').update(idSeg.text, 'utf8').digest('hex').slice(0, 16) : '';
    const headAt = idSeg ? idSeg.text.indexOf('## 当前会话') : -1;
    const legendAt = idSeg ? idSeg.text.indexOf(LEGEND) : -1;
    const personaAt = idSeg ? idSeg.text.indexOf('## 人设') : -1;
    identityHashOK =
      !!idSeg &&
      idSeg.text.startsWith('## 当前会话') &&
      headAt >= 0 &&
      legendAt > headAt &&
      legendAt < personaAt &&
      Array.from(idSeg.text.matchAll(/^## 当前会话$/gm)).length === 1 &&
      !!ctxIdentity &&
      ctxIdentity.hash === expectedHash;
  } catch {
    identityHashOK = false;
  }
  return {
    pass: ctxOrderOK && noStampInRender && monotone && inversion && legendOK && identityHashOK,
    detail: `orderOK=${ctxOrderOK} renderOK=${noStampInRender} monotone=${monotone} inversion=${inversion} legend=${legendOK} identityHash=${identityHashOK} stamps=${stamps.map((s) => (s ? s.left : 'X')).join('|')}`,
  };
});

await step(18, '历史原文窗 usedVerbatim / stats.verbatim 计到格式化后的字符，长消息到边界不越线', () => {
  const fmtFn = ctxmod.formatPromptMessage;
  const mk = (title, text) => {
    const ch = newChat(title, 'dm', [agentA.id]);
    const m = addMsg(ch.id, { senderKind: 'user', senderId: 'user:june', status: 'done', kind: 'text', body: { text } });
    setCols(m.id, { created_at: U_TS });
    const asm = ctxmod.assemble({
      agent: repo.getAgent(agentA.id),
      chat: repo.getChat(ch.id),
      members: [repo.getAgent(agentA.id)],
      caps: { ...types.DEFAULT_CAPS, contextWindow: 267 },
      currentText: '现在',
      sessionId: repo.activeSession(ch.id).id,
    });
    return { m, asm, bodyTokens: ctxmod.estimateTokens(text), text };
  };
  const b1 = mk('t18-boundary', 'a'.repeat(400));
  const b2 = mk('t18-fit', 'b'.repeat(320));
  const budget = Math.floor(Math.floor(267 * 0.75) * 0.5);
  const fmt1 = typeof fmtFn === 'function' ? fmtFn(repo.getMessage(b1.m.id), '', b1.text) : null;
  const fmt2 = typeof fmtFn === 'function' ? fmtFn(repo.getMessage(b2.m.id), '', b2.text) : null;
  const ft1 = fmt1 ? ctxmod.estimateTokens(fmt1) : null;
  const ft2 = fmt2 ? ctxmod.estimateTokens(fmt2) : null;
  const s1 = b1.asm.stats.find((s) => s.name === 'verbatim');
  const s2 = b2.asm.stats.find((s) => s.name === 'verbatim');
  const boundaryOK = b1.bodyTokens === budget && ft1 !== null && ft1 > budget && b1.asm.picked.length === 0 && s1?.tokens === 0 && s1?.dropped === 1;
  const fitOK = ft2 !== null && ft2 > b2.bodyTokens && b2.asm.picked.length === 1 && s2?.tokens === ft2 && b2.asm.tiers?.l1?.tokens === ft2;
  return {
    pass: boundaryOK && fitOK,
    detail: `budget=${budget} boundary body=${b1.bodyTokens} fmt=${ft1} picked=${b1.asm.picked.length} stat=${s1?.tokens} dropped=${s1?.dropped}; fit body=${b2.bodyTokens} fmt=${ft2} picked=${b2.asm.picked.length} stat=${s2?.tokens} l1=${b2.asm.tiers?.l1?.tokens}`,
  };
});

// ================================================================ #19~#23：v1.22.2 时间戳防模仿与剥离
await step(19, 'stripLeadingPromptTimestamp 覆盖全部实测变体与套娃，严守正文中间与非时间戳方括号边界', () => {
  const strip = residue.stripLeadingPromptTimestamp;
  const cases = [
    ['[2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n\n正文', '正文'],
    ['[2026-12-29 11:27:25 → 2026-12-29 11:28:10] 正文', '正文'],
    ['[2026-12-29 11:27:40] 正文', '正文'],
    ['[2026-12-29 02:57:20]\n\n正文', '正文'],
    ['[2026-12-29 08:15:14 → 08:15:58] 正文', '正文'],
    ['[2026-12-27 22:56 → 2026-12-27 22:57:40] 正文', '正文'],
    ['[2026-12-27 22:56 -> 22:57] 正文', '正文'],
    ['  \t[2026-12-30 09:54:50] [2026-12-30 09:54:50 → 2026-12-30 09:54:57]\r\n\r\n双套娃正文', '双套娃正文'],
    ['[2026-12-30 09:54:50]', ''],
    ['[2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n', ''],
    // 阴性对照：正文中间时间戳与非时间戳方括号必须原样放行
    ['正文中间 [2026-12-30 09:54:50] 不剥离', '正文中间 [2026-12-30 09:54:50] 不剥离'],
    ['[猫娘-微笑] 你好', '[猫娘-微笑] 你好'],
    ['[pass]', '[pass]'],
    ['[1] 第一项', '[1] 第一项'],
    ['[TODO] 明天处理', '[TODO] 明天处理'],
    ['[2026年] 年度总结', '[2026年] 年度总结'],
  ];
  const bad = [];
  for (const [input, expect] of cases) {
    const got = strip(input);
    if (got !== expect) bad.push({ input, expect, got });
  }
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad) : `all ${cases.length} cases matched` };
});

await step(20, 'createLeadingTimestampFilter 跨 1/3/7 字切片与 stripLeadingPromptTimestamp 100% 逐字符一致，普通文本 0 缓冲直通', () => {
  const samples = [
    '普通正文立刻直通',
    '[2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n\n正式回复正文',
    '[2026-12-29 11:27:40] 正文',
    '[2026-12-29 08:15:14 → 08:15:58] 右半省略日期',
    '[2026-12-27 22:56 -> 2026-12-27 22:57:40] ASCII箭头',
    '[2026-12-30 09:54:50] [2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n\n双时间戳套娃',
    '[2026-12-30 09:54:50]\n  带缩进正文',
    '[2026-12-30 09:54:50] [猫娘-微笑] 后接表情',
    '[2026-12-30 09:54:50]',
    '[2026-12-30 09:54:50]\r\n',
    '[猫娘-微笑] 开头表情',
    '[pass]',
    '[2026年] 开头年份',
    '[' + 'a'.repeat(80) + '] 超长非时间戳方括号',
    '[2026-12-30 09:54' + ' '.repeat(60) + '未闭合超长',
  ];
  const bad = [];
  for (const s of samples) {
    const expect = residue.stripLeadingPromptTimestamp(s);
    for (const stepSize of [1, 3, 7, s.length || 1]) {
      const f = residue.createLeadingTimestampFilter();
      let acc = '';
      for (let i = 0; i < s.length; i += stepSize) {
        acc += f.feed(s.slice(i, i + stepSize));
      }
      acc += f.flush();
      if (acc !== expect) bad.push({ s: s.slice(0, 30), stepSize, expect, acc });
    }
  }
  // 普通文本首字 0 缓冲直通验证
  const fPlain = residue.createLeadingTimestampFilter();
  const firstOut = fPlain.feed('你');
  const plainZeroDelay = firstOut === '你' && fPlain.feed('好') === '好' && fPlain.flush() === '';
  // 长非时间戳 [2026-12-30 09:54 + 60 空格 不会卡死，超过上限即退回直通
  const fLong = residue.createLeadingTimestampFilter();
  const longFeed1 = fLong.feed('[2026-12-30 09:54' + ' '.repeat(60));
  const longNotStalled = longFeed1.length > 0 && fLong.feed('尾巴') === '尾巴';
  return {
    pass: bad.length === 0 && plainZeroDelay && longNotStalled,
    detail: `mismatches=${bad.length} plainZeroDelay=${plainZeroDelay} longNotStalled=${longNotStalled} ${bad.length ? JSON.stringify(bad[0]) : ''}`,
  };
});

await step(21, 'PROMPT_TIME_LEGEND 保留旧子串且含防模仿声明；formatPromptMessage 剥离旧 agent 历史假时间戳且不改动 user 正文', () => {
  const st = String(ctxAsm.staticText ?? '');
  const legendOK = st.includes(LEGEND) && st.includes('这些时间戳由系统自动标注，回复正文不要自行输出。');
  const pollutedAgent = {
    ...repo.getMessage(mB1.id),
    sender_kind: 'agent',
    status: 'done',
    created_at: B1_C,
    completed_at: B1_D,
  };
  const agentOut = ctxmod.formatPromptMessage(
    pollutedAgent,
    '【乙】',
    '[2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n\n旧被污染回复',
  );
  const expectAgent = `【乙】[${fmtStamp(B1_C)} → ${fmtStamp(B1_D)}] 旧被污染回复`;
  const userMsg = {
    ...repo.getMessage(mU1.id),
    sender_kind: 'user',
    status: 'done',
    created_at: U_TS,
    completed_at: null,
  };
  const userBody = '[2026-12-30 09:54:50] 用户自己贴的时间戳';
  const userOut = ctxmod.formatPromptMessage(userMsg, '', userBody);
  const expectUser = `[${fmtStamp(U_TS)}] ${userBody}`;
  return {
    pass: legendOK && agentOut === expectAgent && userOut === expectUser,
    detail: `legendOK=${legendOK} agentOut=${JSON.stringify(agentOut)} userOut=${JSON.stringify(userOut)}`,
  };
});

await step(22, '端到端 runTurn：流式切片输出假时间戳前缀时 WS stream 全程零泄露，落库 body.text 干净无前缀', async () => {
  const chat = newChat('t22-strip-e2e', 'dm', [agentA.id]);
  const sess = repo.activeSession(chat.id);
  const rt = turnmod.newRoundToken();
  addMsg(chat.id, { senderKind: 'user', senderId: 'user:june', status: 'done', kind: 'text', roundToken: rt, body: { text: '你好' } });
  const m = queuedAgent(chat.id, agentA.id, { roundToken: rt });

  const streamed = [];
  const off = bus.onEvent((ev) => {
    if (ev.t === 'stream' && ev.msgId === m.id && ev.channel === 'text') streamed.push(ev.delta);
  });
  fakeState.override = (res) => {
    const payload = '[2026-12-30 09:54:50 → 2026-12-30 09:54:57]\n\n正式回复正文';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const p of payload.match(/[\s\S]{1,3}/g) ?? []) {
      sse(res, { model: 'fake-time', choices: [{ index: 0, delta: { content: p } }] });
    }
    sse(res, { model: 'fake-time', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: 'fake-time', choices: [], usage: { prompt_tokens: 50, completion_tokens: 15 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };
  try {
    const res = await turnmod.runTurn({
      chat,
      agent: repo.getAgent(agentA.id),
      msgId: m.id,
      sessionId: sess.id,
      roundToken: rt,
      triggerText: '你好',
    });
    const saved = repo.getMessage(m.id);
    const joined = streamed.join('');
    const noLeak = streamed.every((d) => !d.includes('2026-12-30') && !d.includes('→')) && joined === '正式回复正文';
    const savedOK = res.ok && saved?.body?.text === '正式回复正文';
    return {
      pass: noLeak && savedOK,
      detail: `ok=${res.ok} joined=${JSON.stringify(joined)} saved=${JSON.stringify(saved?.body?.text)} chunks=${streamed.length}`,
    };
  } finally {
    fakeState.override = null;
    off();
  }
});

await step(23, '端到端 runTurn 多跳工具：每跳假时间戳均零泄露，落库正文与 spoken_breaks 偏移完全对齐', async () => {
  const chat = newChat('t23-multihop-breaks', 'dm', [agentA.id]);
  const sess = repo.activeSession(chat.id);
  const rt = turnmod.newRoundToken();
  addMsg(chat.id, { senderKind: 'user', senderId: 'user:june', status: 'done', kind: 'text', roundToken: rt, body: { text: '查一下记忆' } });
  const m = queuedAgent(chat.id, agentA.id, { roundToken: rt });

  const streamed = [];
  const off = bus.onEvent((ev) => {
    if (ev.t === 'stream' && ev.msgId === m.id && ev.channel === 'text') streamed.push(ev.delta);
  });
  let hopIdx = 0;
  fakeState.override = (res) => {
    hopIdx += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const emitText = (txt) => {
      for (const p of txt.match(/[\s\S]{1,4}/g) ?? []) {
        sse(res, { model: 'fake-time', choices: [{ index: 0, delta: { content: p } }] });
      }
    };
    if (hopIdx === 1) {
      emitText('[2026-12-30 09:54:50] 第一段');
      sse(res, {
        model: 'fake-time',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_h1', type: 'function', function: { name: 'memory_search', arguments: '{"query":"alpha"}' } }] } }],
      });
      sse(res, { model: 'fake-time', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else if (hopIdx === 2) {
      emitText('[2026-12-30 09:54:51 → 2026-12-30 09:54:53]\n第二段');
      sse(res, {
        model: 'fake-time',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_h2', type: 'function', function: { name: 'memory_search', arguments: '{"query":"beta"}' } }] } }],
      });
      sse(res, { model: 'fake-time', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      emitText('[2026-12-30 09:54:54 → 2026-12-30 09:54:57]\n\n第三段');
      sse(res, { model: 'fake-time', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    }
    sse(res, { model: 'fake-time', choices: [], usage: { prompt_tokens: 60, completion_tokens: 12 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };
  try {
    const res = await turnmod.runTurn({
      chat,
      agent: repo.getAgent(agentA.id),
      msgId: m.id,
      sessionId: sess.id,
      roundToken: rt,
      triggerText: '查一下记忆',
    });
    const saved = repo.getMessage(m.id);
    const savedText = saved?.body?.text ?? '';
    const breaks = saved?.body?.spoken_breaks ?? [];
    const noLeak = streamed.every((d) => !d.includes('2026-12-30') && !d.includes('→')) && streamed.join('') === '第一段第二段第三段';
    const expectText = '第一段\n\n第二段\n\n第三段';
    const breaksOK =
      Array.isArray(breaks) &&
      breaks.length === 2 &&
      savedText === expectText &&
      savedText.slice(0, breaks[0]) === '第一段' &&
      savedText.slice(breaks[0] + 2, breaks[1]) === '第二段' &&
      savedText.slice(breaks[1] + 2) === '第三段';
    return {
      pass: res.ok && noLeak && breaksOK,
      detail: `ok=${res.ok} hops=${hopIdx} text=${JSON.stringify(savedText)} breaks=${JSON.stringify(breaks)} stream=${JSON.stringify(streamed.join(''))}`,
    };
  } finally {
    fakeState.override = null;
    off();
  }
});

// ================================================================ 清理与汇总
try {
  await app.close();
} catch {
  /* ignore */
}
try {
  fake.closeAllConnections?.();
  fake.close();
} catch {
  /* ignore */
}
try {
  dbmod.closeDb();
} catch {
  /* ignore */
}
if (!process.argv.includes('--keep')) {
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
process.exit(passed === results.length && results.length === 23 ? 0 : 1);
