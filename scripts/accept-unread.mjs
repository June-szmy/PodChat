import './lib/isolate.mjs';
// v1.22.5 验收 · 红点未读全链路修复（后端 U-01 ~ U-10, U-13 + 前端 U-11 ~ U-12）
//
// 依据：docs/plans/PLAN-20261231-l3-prompt-and-unread.md §2.2 & §5（v5.1 定稿，D4=A, D5=A, D6=A）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-unread.mjs
//
// Created by Zhili
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `unread-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.PODCHAT_TEST = '1';
process.env.PODCHAT_MOCK_CHUNK_MS = '0';
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 260)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await sleep(stepMs);
  }
  return await pred();
}

const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, getDb, closeDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { seedIfEmpty } = await import('../apps/server/src/core/seed.ts');
const { emitUnread } = await import('../apps/server/src/core/unread-events.ts');
const { writeFileOp } = await import('../apps/server/src/core/files.ts');
const { enqueueMockScript } = await import('../apps/server/src/providers/mock.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const unreadMod = await import('../apps/web/src/lib/unread.ts');

const USER_ID = 'user:june';

ensureDirs();
migrate();
await setPassphrase('unread-accept-pass');
await seedIfEmpty();

const db = getDb();
const apiPort = await freePort(15210);
const BASE = `http://127.0.0.1:${apiPort}`;

const app = await buildFastify();
registerRoutes(app, { port: apiPort, version: '1.22.5-test' });
attachWs(app.server, []);
await app.listen({ port: apiPort, host: '127.0.0.1' });

async function api(p, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (init.body !== undefined && !('Content-Type' in headers)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(BASE + p, { ...init, headers });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function apiUnreadOf(chatId) {
  const r = await api('/api/unread');
  if (r.status !== 200 || !Array.isArray(r.body?.chats)) return -1;
  return r.body.chats.find((c) => c.chatId === chatId)?.count ?? 0;
}

const wsEvents = [];
const ws = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
  ws.once('open', () => {
    clearTimeout(timer);
    resolve();
  });
  ws.once('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
});
ws.on('message', (raw) => {
  try {
    wsEvents.push(JSON.parse(String(raw)));
  } catch {
    /* ignore */
  }
});

console.log('\n=== v1.22.5 验收：红点未读全链路（后端 U-01 ~ U-10, U-13 + 前端 U-11 ~ U-12） ===\n');

try {
  const hostedAgent = repo.insertAgent({
    name: '未读测A',
    handle: uniqueHandle('unra'),
    persona: '未读专项测试托管角色。',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  });

  // ---------------------------------------------------------------- U-01
  console.log('--- U-01 过滤口径：内部消息不算未读 + video 计 1 ---');
  const c1 = repo.insertChat({ kind: 'group', title: 'U01-内部与视频', members: [USER_ID, hostedAgent.id] });
  const s1 = repo.activeSession(c1.id);
  for (const kind of ['tool_result', 'tool_call', 'memory_op', 'summary_marker', 'pass']) {
    repo.appendMessage({
      chatId: c1.id,
      sessionId: s1.id,
      senderKind: 'agent',
      senderId: hostedAgent.id,
      kind,
      status: 'done',
      body: { text: `internal:${kind}` },
    });
  }
  repo.appendMessage({
    chatId: c1.id,
    sessionId: s1.id,
    senderKind: 'system',
    senderId: null,
    kind: 'system_note',
    status: 'done',
    body: { text: '系统提示不应计未读' },
  });
  ok('U-01a 内部消息（含 sender_id=NULL 的 system_note）unreadCount === 0', repo.unreadCount(c1.id, USER_ID) === 0, `count=${repo.unreadCount(c1.id, USER_ID)}`);
  ok('U-01b 内部消息 /api/unread === 0', (await apiUnreadOf(c1.id)) === 0, `api=${await apiUnreadOf(c1.id)}`);

  repo.appendMessage({
    chatId: c1.id,
    sessionId: s1.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'video',
    status: 'done',
    body: { text: '一段视频' },
  });
  ok('U-01c 插入 kind=video status=done 后未读精确变为 1', repo.unreadCount(c1.id, USER_ID) === 1 && (await apiUnreadOf(c1.id)) === 1, `repo=${repo.unreadCount(c1.id, USER_ID)} api=${await apiUnreadOf(c1.id)}`);

  // ---------------------------------------------------------------- U-02
  console.log('\n--- U-02 过滤口径：未定稿/占位/零 NULL 传播/畸形 JSON 容错 ---');
  const c2 = repo.insertChat({ kind: 'group', title: 'U02-未定稿与占位', members: [USER_ID, hostedAgent.id] });
  const s2 = repo.activeSession(c2.id);
  const queuedMsg = repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'queued',
    body: { text: '' },
  });
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'streaming',
    body: { text: '正在输出' },
  });
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'aborted',
    body: { text: '占位', placeholder: true },
  });
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'aborted',
    body: { text: '（本轮提前收束：刹车）' },
  });
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'interrupted',
    body: { text: '' },
  });
  // 插入畸形 body_json 行（aborted 历史提前收束截断 + queued 坏 JSON），验证 json_valid 容错不抛错
  const badSeq1 = repo.maxSeq(c2.id) + 1;
  db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,body_json,status,deleted,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?)`,
  ).run(`bad_json_1_${Date.now()}`, c2.id, s2.id, badSeq1, 'agent', hostedAgent.id, 'text', '{"text":"（本轮提前收束：截断', 'aborted', Date.now());
  const badSeq2 = badSeq1 + 1;
  db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,body_json,status,deleted,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?)`,
  ).run(`bad_json_2_${Date.now()}`, c2.id, s2.id, badSeq2, 'agent', hostedAgent.id, 'text', '{not-valid-json', 'queued', Date.now());

  let noThrow = true;
  let u2Before = -1;
  try {
    u2Before = repo.unreadCount(c2.id, USER_ID);
  } catch {
    noThrow = false;
  }
  const u2ApiBefore = await apiUnreadOf(c2.id);
  ok('U-02a 未定稿/占位/畸形 JSON 查询不抛错且未读为 0', noThrow && u2Before === 0 && u2ApiBefore === 0, `noThrow=${noThrow} repo=${u2Before} api=${u2ApiBefore}`);

  db.prepare("UPDATE messages SET status='done', body_json=? WHERE id=?").run(JSON.stringify({ text: '已定稿正文' }), queuedMsg.id);
  const u2Done = repo.unreadCount(c2.id, USER_ID);
  ok('U-02b 改为 status=done 且有正文后未读立即变为 1', u2Done === 1 && (await apiUnreadOf(c2.id)) === 1, `repo=${u2Done}`);

  // 零 NULL 传播防误滤：无 placeholder 的正常 aborted 半截正文 + 非空 interrupted 正文，必须精确 +2
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'aborted',
    body: { text: '半截正文' },
  });
  repo.appendMessage({
    chatId: c2.id,
    sessionId: s2.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    status: 'interrupted',
    body: { text: '半截中断' },
  });
  const u2After = repo.unreadCount(c2.id, USER_ID);
  const u2ApiAfter = await apiUnreadOf(c2.id);
  ok('U-02c 无 placeholder 的 aborted 半截正文与非空 interrupted 不被误滤（精确 +2）', u2After === 3 && u2ApiAfter === 3, `repo=${u2After} api=${u2ApiAfter}`);

  // ---------------------------------------------------------------- U-03
  console.log('\n--- U-03 过滤口径：用户本人消息不算未读 ---');
  const c3 = repo.insertChat({ kind: 'group', title: 'U03-用户自发', members: [USER_ID, hostedAgent.id] });
  const s3 = repo.activeSession(c3.id);
  for (const kind of ['text', 'image', 'video']) {
    repo.appendMessage({
      chatId: c3.id,
      sessionId: s3.id,
      senderKind: 'user',
      senderId: USER_ID,
      kind,
      status: 'done',
      body: { text: `user:${kind}` },
    });
  }
  // 额外验证 sender_kind='user' 且 sender_id=NULL 也不计人类未读
  repo.appendMessage({
    chatId: c3.id,
    sessionId: s3.id,
    senderKind: 'user',
    senderId: null,
    kind: 'text',
    status: 'done',
    body: { text: 'user-null-id' },
  });
  ok('U-03 用户自发 text/image/video 均不增加 USER_ID 未读', repo.unreadCount(c3.id, USER_ID) === 0 && (await apiUnreadOf(c3.id)) === 0, `repo=${repo.unreadCount(c3.id, USER_ID)}`);

  // ---------------------------------------------------------------- U-04
  console.log('\n--- U-04 GET /messages 纯只读 + readSnapshotSeq + POST /read 单调与 400 校验 ---');
  const c4 = repo.insertChat({ kind: 'group', title: 'U04-只读与单调', members: [USER_ID, hostedAgent.id] });
  const s4Old = repo.activeSession(c4.id);
  for (let i = 1; i <= 10; i++) {
    repo.appendMessage({
      chatId: c4.id,
      sessionId: s4Old.id,
      senderKind: 'agent',
      senderId: hostedAgent.id,
      kind: 'text',
      status: 'done',
      body: { text: `msg#${i}` },
    });
  }
  const s4New = repo.startNewSession(c4.id);
  const r4Init = await api(`/api/chats/${c4.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 10 }) });
  ok('U-04a 初始推进游标到 #10', r4Init.status === 200 && r4Init.body.lastReadSeq === 10 && r4Init.body.unread === 0, JSON.stringify(r4Init.body));

  // 再插入 #11, #12 留作未读
  for (let i = 11; i <= 12; i++) {
    repo.appendMessage({
      chatId: c4.id,
      sessionId: s4New.id,
      senderKind: 'agent',
      senderId: hostedAgent.id,
      kind: 'text',
      status: 'done',
      body: { text: `msg#${i}` },
    });
  }
  const g1 = await api(`/api/chats/${c4.id}/messages`);
  const g2 = await api(`/api/chats/${c4.id}/messages?before=6&limit=5`);
  const g3 = await api(`/api/chats/${c4.id}/messages?session=${s4Old.id}`);
  const curAfterGets = repo.getCursor(c4.id, USER_ID);
  const expectedSnap = repo.humanReadCapSeq(c4.id);
  ok(
    'U-04b GET /messages（无参 / before / session）绝不修改游标且返回同 tick readSnapshotSeq',
    curAfterGets === 10 && g1.body.readSnapshotSeq === expectedSnap && g2.body.readSnapshotSeq === expectedSnap && g3.body.readSnapshotSeq === expectedSnap,
    `cursor=${curAfterGets} snap=${g1.body.readSnapshotSeq}/${expectedSnap}`,
  );

  const r4Back = await api(`/api/chats/${c4.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 6 }) });
  ok(
    'U-04c POST /read 传较小 { seq: 6 } 单调不倒退（仍为 10）',
    r4Back.status === 200 && r4Back.body.ok === true && r4Back.body.lastReadSeq === 10 && r4Back.body.unread === 2 && repo.getCursor(c4.id, USER_ID) === 10,
    JSON.stringify(r4Back.body),
  );

  const badNeg = await api(`/api/chats/${c4.id}/read`, { method: 'POST', body: JSON.stringify({ seq: -1 }) });
  const badFloat = await api(`/api/chats/${c4.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 1.5 }) });
  const badStr = await api(`/api/chats/${c4.id}/read`, { method: 'POST', body: JSON.stringify({ seq: '5' }) });
  ok('U-04d POST /read 非法 seq 返回 400', badNeg.status === 400 && badFloat.status === 400 && badStr.status === 400, `statuses=${badNeg.status},${badFloat.status},${badStr.status}`);

  const r4All = await api(`/api/chats/${c4.id}/read`, { method: 'POST' });
  ok(
    'U-04e POST /read 省略 seq 推进到 readCap(12) 并返回真实 lastReadSeq=12, unread=0',
    r4All.status === 200 && r4All.body.ok === true && r4All.body.lastReadSeq === 12 && r4All.body.unread === 0,
    JSON.stringify(r4All.body),
  );

  // ---------------------------------------------------------------- U-05
  console.log('\n--- U-05 未定稿夹紧（#5 done/#6 streaming/#7 done → 1 → 2）与 { seq: 5 } 不吞 #7 ---');
  const c5 = repo.insertChat({ kind: 'group', title: 'U05-夹紧', members: [USER_ID, hostedAgent.id] });
  const s5 = repo.activeSession(c5.id);
  for (let i = 1; i <= 5; i++) {
    repo.appendMessage({ chatId: c5.id, sessionId: s5.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: `m${i}` } });
  }
  const m6 = repo.appendMessage({ chatId: c5.id, sessionId: s5.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'streaming', body: { text: '流式中' } });
  repo.appendMessage({ chatId: c5.id, sessionId: s5.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: 'm7' } });

  const r5Seq7 = await api(`/api/chats/${c5.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 7 }) });
  const r5NoArg = await api(`/api/chats/${c5.id}/read`, { method: 'POST' });
  const u5Step1 = await apiUnreadOf(c5.id);
  ok(
    'U-05a #5 done/#6 streaming/#7 done 时 POST /read（传 7 或无参）均夹紧到 5 且未读精确为 1',
    r5Seq7.body.lastReadSeq === 5 && r5Seq7.body.unread === 1 && r5NoArg.body.lastReadSeq === 5 && r5NoArg.body.unread === 1 && u5Step1 === 1,
    `seq7=${JSON.stringify(r5Seq7.body)} noArg=${JSON.stringify(r5NoArg.body)} api=${u5Step1}`,
  );

  wsEvents.length = 0;
  db.prepare("UPDATE messages SET status='done', body_json=? WHERE id=?").run(JSON.stringify({ text: 'm6定稿' }), m6.id);
  emitUnread(c5.id);
  const wsU5 = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c5.id && e.count === 2), 2000);
  const u5Step2 = await apiUnreadOf(c5.id);
  ok('U-05b #6 定稿后未读精确变为 2 且 WS 推送 count=2', !!wsU5 && u5Step2 === 2, `ws=${JSON.stringify(wsU5)} api=${u5Step2}`);

  const r5Clear = await api(`/api/chats/${c5.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 7 }) });
  ok('U-05c 定稿后再传 { seq: 7 } 推进到 7 且未读清零', r5Clear.body.lastReadSeq === 7 && r5Clear.body.unread === 0, JSON.stringify(r5Clear.body));

  // 另建会话有 #5 done, #7 done（无流式，#6 为用户消息），传 { seq: 5 } 不误吞 #7
  const c5b = repo.insertChat({ kind: 'group', title: 'U05b-不吞后续', members: [USER_ID, hostedAgent.id] });
  const s5b = repo.activeSession(c5b.id);
  for (let i = 1; i <= 5; i++) {
    repo.appendMessage({ chatId: c5b.id, sessionId: s5b.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: `b${i}` } });
  }
  repo.appendMessage({ chatId: c5b.id, sessionId: s5b.id, senderKind: 'user', senderId: USER_ID, kind: 'text', status: 'done', body: { text: 'u6' } });
  repo.appendMessage({ chatId: c5b.id, sessionId: s5b.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: 'b7' } });
  const r5b = await api(`/api/chats/${c5b.id}/read`, { method: 'POST', body: JSON.stringify({ seq: 5 }) });
  ok('U-05d 无流式会话传 { seq: 5 } 游标仅推到 5、不误吞 #7（unread=1）', r5b.body.lastReadSeq === 5 && r5b.body.unread === 1 && (await apiUnreadOf(c5b.id)) === 1, JSON.stringify(r5b.body));

  // ---------------------------------------------------------------- U-06
  console.log('\n--- U-06 实时推送：托管 mock agent 定稿推 t:unread 且与 /api/unread 一致 ---');
  const c6 = repo.insertChat({ kind: 'group', title: 'U06-托管定稿', members: [USER_ID, hostedAgent.id], rules: { speak_policy: 'all', gate_mode: 'off', agent_can_pass: false, auto_continue: false } });
  await api(`/api/chats/${c6.id}/read`, { method: 'POST' });
  wsEvents.length = 0;
  enqueueMockScript({ text: '托管定稿实时推送测试' });
  await api(`/api/chats/${c6.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '请回复一句' }) });
  const wsU6 = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c6.id && e.count === 1), 6000);
  const apiU6 = await apiUnreadOf(c6.id);
  ok('U-06 托管 mock agent 定稿 WS 推送 { t: unread, count: 1 } 且立刻查 /api/unread 一致', !!wsU6 && apiU6 === 1, `ws=${JSON.stringify(wsU6)} api=${apiU6}`);

  // ---------------------------------------------------------------- U-07
  console.log('\n--- U-07 实时推送：文件卡片（send_file）与生图出口 ---');
  const c7 = repo.insertChat({ kind: 'group', title: 'U07-文件与生图', members: [USER_ID, hostedAgent.id], rules: { speak_policy: 'all', gate_mode: 'off', agent_can_pass: false, auto_continue: false } });
  writeFileOp(hostedAgent.id, 'self/notes/u07-unread.txt', 'hello unread file card');
  await api(`/api/chats/${c7.id}/read`, { method: 'POST' });
  wsEvents.length = 0;
  enqueueMockScript({ toolCall: { name: 'send_file', args: { path: 'self/notes/u07-unread.txt' } } });
  enqueueMockScript({ text: '文件已发出' });
  await api(`/api/chats/${c7.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '发一下文件' }) });
  const wsU7File = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c7.id && e.count >= 1), 6000);
  const wsU7Done = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c7.id && e.count >= 2), 6000);
  const hasFileMsg = wsEvents.some((e) => e.t === 'message' && e.chatId === c7.id && e.msg?.kind === 'file');
  ok('U-07a send_file 落库后 WS 推送 t:unread（文件卡 + 回复正文）', !!wsU7File && !!wsU7Done && hasFileMsg, `file=${JSON.stringify(wsU7File)} done=${JSON.stringify(wsU7Done)}`);
  const imagegenSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/imagegen.ts'), 'utf8');
  ok('U-07b imagegen.ts 图片消息落库后调用 emitUnread(ctx.chatId)', imagegenSrc.includes('emitUnread(ctx.chatId)'), '');

  // ---------------------------------------------------------------- U-08 & U-09
  console.log('\n--- U-08 外部 agent 发言推 t:unread & U-09 撤回消息推 count=0 ---');
  await api('/api/external/settings', { method: 'PUT', body: JSON.stringify({ enabled: true, maxPerChat: 4 }) });
  const extAgRes = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '外部未读A', handle: uniqueHandle('extu'), persona: '外部未读测试', kind: 'external' }),
  });
  const extAgentId = extAgRes.body.id;
  const keyRes = await api('/api/external/keys', { method: 'POST', body: JSON.stringify({ agentId: extAgentId, name: 'u08-key' }) });
  const extKey = keyRes.body.secret;
  const c8 = repo.insertChat({ kind: 'group', title: 'U08-外部发言', members: [USER_ID, extAgentId] });
  await api(`/api/chats/${c8.id}/read`, { method: 'POST' });
  wsEvents.length = 0;

  const extPost = await api(`/api/ext/chats/${c8.id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${extKey}` },
    body: JSON.stringify({ text: '外部 agent 发言', trigger: 'none' }),
  });
  const wsU8 = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c8.id && e.count === 1), 3000);
  const apiU8 = await apiUnreadOf(c8.id);
  ok('U-08 外部 agent 发言 WS 推送 { t: unread, count: 1 } 且 /api/unread === 1', extPost.status === 200 && !!wsU8 && apiU8 === 1, `status=${extPost.status} ws=${JSON.stringify(wsU8)} api=${apiU8}`);

  const extMsgId = extPost.body.message?.id ?? extPost.body.messageId;
  wsEvents.length = 0;
  const recallRes = await api(`/api/messages/${extMsgId}/recall`, { method: 'POST' });
  const wsU9 = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c8.id && e.count === 0), 3000);
  const apiU9 = await apiUnreadOf(c8.id);
  ok('U-09 撤回唯一未读消息后 WS 推送 { t: unread, count: 0 } 且 /api/unread 清零', recallRes.status === 200 && !!wsU9 && apiU9 === 0, `recall=${recallRes.status} ws=${JSON.stringify(wsU9)} api=${apiU9}`);

  // ---------------------------------------------------------------- U-10
  console.log('\n--- U-10 跨标签标已读同步（D5=A：推 unread=0 且不发 chats_changed） ---');
  const c10 = repo.insertChat({ kind: 'group', title: 'U10-标已读同步', members: [USER_ID, hostedAgent.id] });
  const s10 = repo.activeSession(c10.id);
  repo.appendMessage({ chatId: c10.id, sessionId: s10.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: '未读1' } });
  wsEvents.length = 0;
  const r10 = await api(`/api/chats/${c10.id}/read`, { method: 'POST' });
  const wsU10 = await waitUntil(() => wsEvents.find((e) => e.t === 'unread' && e.chatId === c10.id && e.count === 0), 3000);
  await sleep(100);
  const leakedChatsChanged = wsEvents.some((e) => e.t === 'chats_changed' && (!e.chatId || e.chatId === c10.id));
  ok('U-10 POST /read 推送 { t: unread, count: 0 } 且不发冗余 chats_changed（D5=A）', r10.status === 200 && !!wsU10 && !leakedChatsChanged, `ws=${JSON.stringify(wsU10)} chatsChanged=${leakedChatsChanged}`);

  // ---------------------------------------------------------------- U-13
  console.log('\n--- U-13 unreadCount 与 unreadByChat 多会话混合脏数据严格一致 ---');
  const cArch = repo.insertChat({ kind: 'group', title: 'U13-归档会话', members: [USER_ID, hostedAgent.id] });
  const sArch = repo.activeSession(cArch.id);
  repo.appendMessage({ chatId: cArch.id, sessionId: sArch.id, senderKind: 'agent', senderId: hostedAgent.id, kind: 'text', status: 'done', body: { text: '归档未读' } });
  repo.updateChat(cArch.id, { archived: 1 });

  const cEmpty = repo.insertChat({ kind: 'group', title: 'U13-空会话', members: [USER_ID, hostedAgent.id] });
  const byChat = repo.unreadByChat(USER_ID);
  const byChatMap = new Map(byChat.map((r) => [r.chatId, r.count]));
  const activeChats = repo.listChats(false);
  const mismatches = [];
  for (const ch of activeChats) {
    const single = repo.unreadCount(ch.id, USER_ID);
    const batch = byChatMap.get(ch.id) ?? 0;
    if (single !== batch) mismatches.push(`${ch.id}:single=${single},batch=${batch}`);
  }
  const archExcluded = !byChatMap.has(cArch.id);
  const emptyZero = repo.unreadCount(cEmpty.id, USER_ID) === 0 && !byChatMap.has(cEmpty.id);
  ok('U-13 多会话混合脏数据下 unreadCount 与 unreadByChat 逐会话严格相等且排除归档/零未读', mismatches.length === 0 && archExcluded && emptyZero, `checked=${activeChats.length} mismatches=${mismatches.join('; ')}`);

  // ---------------------------------------------------------------- U-11
  console.log('\n--- U-11 前端纯函数：isChatActivelyViewed 6 态 ---');
  const {
    isChatActivelyViewed,
    visibleUnreadCount,
    isViewingLatestSegment,
    isDeliveredUnreadMessage,
    maxDeliveredSeq,
    resolveLoadReadTargetSeq,
    createUnreadController,
  } = unreadMod;

  const sampleSessions = [
    { id: 's_arch', title: '归档段', status: 'archived', started_at: 1000, ended_at: 2000 },
    { id: 's_old', title: '旧活跃段', status: 'active', started_at: 2000, ended_at: null },
    { id: 's_latest', title: '最新活跃段', status: 'active', started_at: 3000, ended_at: null },
  ];
  const baseCtx = {
    activeChatId: 'chat_a',
    chatId: 'chat_a',
    mobileInChat: true,
    docVisibility: 'visible',
    viewingLatestSegment: isViewingLatestSegment({ sessionId: 's_latest' }, sampleSessions),
    isAtBottom: true,
  };
  const u11_desktopLatestBottom = isChatActivelyViewed(baseCtx) === true;
  const u11_archivedSeg = isChatActivelyViewed({
    ...baseCtx,
    viewingLatestSegment: isViewingLatestSegment({ sessionId: 's_arch' }, sampleSessions),
  }) === false;
  const u11_oldActiveSeg = isChatActivelyViewed({
    ...baseCtx,
    viewingLatestSegment: isViewingLatestSegment({ sessionId: 's_old' }, sampleSessions),
  }) === false;
  const u11_scrolledUp = isChatActivelyViewed({ ...baseCtx, isAtBottom: false }) === false;
  const u11_mobileList = isChatActivelyViewed({ ...baseCtx, mobileInChat: false }) === false;
  const u11_hiddenTab = isChatActivelyViewed({ ...baseCtx, docVisibility: 'hidden' }) === false;
  const u11_allFilterLatest = isViewingLatestSegment('all', sampleSessions) === true && isViewingLatestSegment('auto', sampleSessions) === true;
  ok(
    'U-11 isChatActivelyViewed 6 态（桌面最新底部/归档段/旧活跃段/非底部/移动端列表/后台标签页）全覆盖',
    u11_desktopLatestBottom && u11_archivedSeg && u11_oldActiveSeg && u11_scrolledUp && u11_mobileList && u11_hiddenTab && u11_allFilterLatest,
    `states=${[u11_desktopLatestBottom, u11_archivedSeg, u11_oldActiveSeg, u11_scrolledUp, u11_mobileList, u11_hiddenTab, u11_allFilterLatest].join(',')}`,
  );

  // ---------------------------------------------------------------- U-12
  console.log('\n--- U-12 前端纯状态机：12 场景行为单测 + 最小接线检查 ---');
  function createFakeTimers() {
    let nextId = 1;
    const map = new Map();
    return {
      setTimer(fn, ms) {
        const id = nextId++;
        map.set(id, { fn, ms });
        return id;
      },
      clearTimer(id) {
        map.delete(id);
      },
      flushAll() {
        const entries = [...map.entries()];
        map.clear();
        for (const [, item] of entries) item.fn();
      },
      size() {
        return map.size;
      },
    };
  }

  // ① 自动标已读 100% 传 { seq } 不吞未渲染新消息
  {
    const timers = createFakeTimers();
    const sent = [];
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    const renderedMsgs = [
      { seq: 1, senderKind: 'user', kind: 'text', status: 'done', deleted: 0, body: { text: 'hi' } },
      { seq: 2, senderKind: 'agent', kind: 'text', status: 'done', deleted: 0, body: { text: 'ok' } },
      { seq: 3, senderKind: 'agent', kind: 'text', status: 'streaming', deleted: 0, body: { text: '...' } },
      { seq: 4, senderKind: 'agent', kind: 'tool_result', status: 'done', deleted: 0, body: { text: '{}' } },
      { seq: 5, senderKind: 'agent', kind: 'text', status: 'aborted', deleted: 0, body: { text: '占位', placeholder: true } },
      { seq: 6, senderKind: 'agent', kind: 'text', status: 'interrupted', deleted: 0, body: { text: '' } },
    ];
    const seq = maxDeliveredSeq(renderedMsgs);
    ctrl.scheduleAutoMarkRead('cA', seq, 300);
    timers.flushAll();
    await Promise.resolve();
    const abortedPartialOk = isDeliveredUnreadMessage({ seq: 8, senderKind: 'agent', kind: 'text', status: 'aborted', deleted: 0, body: { text: '半截正文' } });
    ok(
      'U-12① 自动标已读 100% 显式传精确 seq 且不吞未定稿/占位/未渲染消息',
      seq === 2 && sent.length === 1 && sent[0].chatId === 'cA' && sent[0].seq === 2 && abortedPartialOk,
      `seq=${seq} sent=${JSON.stringify(sent)}`,
    );
  }

  // ② 切走/隐藏一律 cancel 不补发
  {
    const timers = createFakeTimers();
    const sent = [];
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    ctrl.scheduleAutoMarkRead('cA', 10, 300);
    const hadTimer = ctrl.hasPendingTimer('cA');
    ctrl.cancelPendingMarkRead();
    timers.flushAll();
    await Promise.resolve();
    ok(
      'U-12② 切走/隐藏一律 cancel 挂起防抖且绝不补发 POST /read',
      hadTimer && !ctrl.hasPendingTimer() && sent.length === 0,
      `hadTimer=${hadTimer} sent=${sent.length}`,
    );
  }

  // ③ POST /read 失败不推进 ackedSeq 且下次触发可恢复
  {
    let attempt = 0;
    const ctrl = createUnreadController({
      sendMarkRead: async (_chatId, seq) => {
        attempt++;
        if (attempt === 1) throw new Error('503 Service Unavailable');
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    await ctrl.scheduleAutoMarkRead('cA', 12, 0);
    const ackAfterFail = ctrl.getAckedSeq('cA');
    const epochAfterFail = ctrl.getEpoch('cA');
    await ctrl.scheduleAutoMarkRead('cA', 12, 0);
    const ackAfterRetry = ctrl.getAckedSeq('cA');
    ok(
      'U-12③ POST /read 失败不推进 ackedSeq、不改 unreadEpoch 且下次触发可恢复',
      attempt === 2 && ackAfterFail === 0 && epochAfterFail === 0 && ackAfterRetry === 12,
      `attempt=${attempt} ackFail=${ackAfterFail} ackRetry=${ackAfterRetry}`,
    );
  }

  // ④ loadUnread() 旧快照（epochSnapshot 落后于 WS）不覆盖较新 WS unread
  {
    const ctrl = createUnreadController({
      sendMarkRead: async (_c, seq) => ({ ok: true, lastReadSeq: seq, unread: 0 }),
      getViewCtx: (chatId) => ({
        activeChatId: 'cOther',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    const token = ctrl.beginLoadUnread();
    ctrl.onWsUnread('cA', 3);
    const applied = ctrl.applyLoadUnreadSnapshot(token, [
      { chatId: 'cA', count: 0 },
      { chatId: 'cB', count: 2 },
    ]);
    const u = ctrl.getUnread();
    ok(
      'U-12④ loadUnread() 旧快照（epochSnapshot 落后）跳过覆盖较新 WS 未读，其余会话正常合并',
      applied === true && u.cA === 3 && u.cB === 2,
      JSON.stringify(u),
    );
  }

  // ⑤ case 'unread' 收到正数始终保存计数且绝不反向触发 markRead
  {
    const sent = [];
    const ctxA = {
      activeChatId: 'cA',
      chatId: 'cA',
      mobileInChat: true,
      docVisibility: 'visible',
      viewingLatestSegment: true,
      isAtBottom: true,
    };
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: () => ctxA,
    });
    ctrl.onWsUnread('cA', 4);
    const dataCount = ctrl.getUnread().cA;
    const renderCount = visibleUnreadCount(ctrl.getUnread(), ctxA);
    ok(
      'U-12⑤ case unread 收到正数恒存数据层、渲染层对当前可见底部隐藏、绝不反向触发 markRead',
      dataCount === 4 && renderCount === 0 && sent.length === 0,
      `data=${dataCount} render=${renderCount} sent=${sent.length}`,
    );
  }

  // ⑥ count <= 0 执行删键
  {
    const ctrl = createUnreadController({
      sendMarkRead: async (_c, seq) => ({ ok: true, lastReadSeq: seq, unread: 0 }),
      getViewCtx: (chatId) => ({
        activeChatId: null,
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    ctrl.onWsUnread('cA', 2);
    ctrl.onWsUnread('cA', 0);
    const u = ctrl.getUnread();
    ok('U-12⑥ onWsUnread count <= 0 执行删键（不残留 0）', !Object.prototype.hasOwnProperty.call(u, 'cA'), JSON.stringify(u));
  }

  // ⑦ 空活跃段 readSnapshotSeq 不吞新消息
  {
    const sent = [];
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 1 };
      },
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    const targetSeq = resolveLoadReadTargetSeq([], 49);
    await ctrl.scheduleAutoMarkRead('cA', targetSeq, 0);
    ok(
      'U-12⑦ 空活跃段使用同 tick readSnapshotSeq=49 显式标读，不吞加载期间新落库的 #50',
      targetSeq === 49 && sent.length === 1 && sent[0].seq === 49 && ctrl.getAckedSeq('cA') === 49,
      `target=${targetSeq} sent=${JSON.stringify(sent)}`,
    );
  }

  // ⑧ 加载异步返回前切走/隐藏/退回列表/切归档段，发送前实时校验 isChatActivelyViewed 为 false，跳过不发
  {
    const sent = [];
    const view = {
      activeChatId: 'cA',
      mobileInChat: true,
      docVisibility: 'visible',
      viewingLatestSegment: true,
      isAtBottom: true,
    };
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: (chatId) => ({ ...view, chatId }),
    });
    // 模拟异步返回前 4 种离场态
    view.activeChatId = 'cB';
    await ctrl.scheduleAutoMarkRead('cA', 10, 0);
    view.activeChatId = 'cA';
    view.docVisibility = 'hidden';
    await ctrl.scheduleAutoMarkRead('cA', 10, 0);
    view.docVisibility = 'visible';
    view.mobileInChat = false;
    await ctrl.scheduleAutoMarkRead('cA', 10, 0);
    view.mobileInChat = true;
    view.viewingLatestSegment = false;
    await ctrl.scheduleAutoMarkRead('cA', 10, 0);
    ok(
      'U-12⑧ 异步返回前切走/隐藏/退回列表/切归档段，发送前实时守卫一律跳过不发',
      sent.length === 0 && ctrl.getAckedSeq('cA') === 0,
      `sent=${sent.length}`,
    );
  }

  // ⑨ 流式夹紧重试收敛
  {
    const sent = [];
    let clamped = true;
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return clamped ? { ok: true, lastReadSeq: 5, unread: 1 } : { ok: true, lastReadSeq: 7, unread: 0 };
      },
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    const msgsStreaming = [
      { seq: 5, senderKind: 'agent', kind: 'text', status: 'done', deleted: 0, body: { text: 'm5' } },
      { seq: 6, senderKind: 'agent', kind: 'text', status: 'streaming', deleted: 0, body: { text: 'm6...' } },
      { seq: 7, senderKind: 'agent', kind: 'text', status: 'done', deleted: 0, body: { text: 'm7' } },
    ];
    await ctrl.scheduleAutoMarkRead('cA', maxDeliveredSeq(msgsStreaming), 0);
    const ackClamped = ctrl.getAckedSeq('cA');
    // #6 定稿后，maxDeliveredSeq 仍为 7 > ackedSeq(5)，自动再发 { seq: 7 } 收敛
    clamped = false;
    const msgsDone = msgsStreaming.map((m) => (m.seq === 6 ? { ...m, status: 'done', body: { text: 'm6' } } : m));
    await ctrl.scheduleAutoMarkRead('cA', maxDeliveredSeq(msgsDone), 0);
    const ackFinal = ctrl.getAckedSeq('cA');
    ok(
      'U-12⑨ 流式夹紧：ackedSeq 仅信服务端 lastReadSeq=5，#6 定稿后因 7 > 5 自动重发 { seq: 7 } 收敛',
      ackClamped === 5 && ackFinal === 7 && sent.length === 2 && sent[0].seq === 7 && sent[1].seq === 7,
      `ackClamped=${ackClamped} ackFinal=${ackFinal} sent=${JSON.stringify(sent)}`,
    );
  }

  // ⑩ 收到正数 → 300ms 防抖到期前切走 cancel → visibleUnreadCount 立即恢复 1，绝不吞红点
  {
    const timers = createFakeTimers();
    const sent = [];
    let currentActive = 'cA';
    const getCtx = (chatId) => ({
      activeChatId: currentActive,
      chatId,
      mobileInChat: true,
      docVisibility: 'visible',
      viewingLatestSegment: true,
      isAtBottom: true,
    });
    const ctrl = createUnreadController({
      sendMarkRead: async (chatId, seq) => {
        sent.push({ chatId, seq });
        return { ok: true, lastReadSeq: seq, unread: 0 };
      },
      getViewCtx: getCtx,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    ctrl.onWsUnread('cA', 1);
    const visWhileViewing = visibleUnreadCount(ctrl.getUnread(), getCtx('cA'));
    ctrl.scheduleAutoMarkRead('cA', 20, 300);
    // 300ms 到期前切去会话 B 并 cancel
    currentActive = 'cB';
    ctrl.cancelPendingMarkRead();
    timers.flushAll();
    const visAfterSwitch = visibleUnreadCount(ctrl.getUnread(), getCtx('cA'));
    ok(
      'U-12⑩ 收到正数 → 300ms 到期前切走 cancel → visibleUnreadCount 立即恢复 1，绝不吞红点',
      visWhileViewing === 0 && visAfterSwitch === 1 && sent.length === 0,
      `before=${visWhileViewing} after=${visAfterSwitch} sent=${sent.length}`,
    );
  }

  // ⑪ HTTP 回包晚于新 WS 推送不抹红点
  {
    let resolveMarkRead;
    const ctrl = createUnreadController({
      sendMarkRead: () =>
        new Promise((resolve) => {
          resolveMarkRead = resolve;
        }),
      getViewCtx: (chatId) => ({
        activeChatId: 'cA',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    const p = ctrl.scheduleAutoMarkRead('cA', 5, 0);
    // 旧 HTTP 未回包前，WS 先推来新未读 count=1
    ctrl.onWsUnread('cA', 1);
    const epochBeforeHttp = ctrl.getEpoch('cA');
    resolveMarkRead({ ok: true, lastReadSeq: 5, unread: 0 });
    await p;
    ok(
      'U-12⑪ POST /read 旧响应晚于新 WS count=1 到达：仅推 ackedSeq=5，不抹 unread[cA]=1 且不碰 epoch',
      ctrl.getAckedSeq('cA') === 5 && ctrl.getUnread().cA === 1 && ctrl.getEpoch('cA') === epochBeforeHttp,
      `ack=${ctrl.getAckedSeq('cA')} unread=${ctrl.getUnread().cA} epoch=${ctrl.getEpoch('cA')}/${epochBeforeHttp}`,
    );
  }

  // ⑫ loadUnread() 双请求倒序返回不抹红点
  {
    const ctrl = createUnreadController({
      sendMarkRead: async (_c, seq) => ({ ok: true, lastReadSeq: seq, unread: 0 }),
      getViewCtx: (chatId) => ({
        activeChatId: 'cOther',
        chatId,
        mobileInChat: true,
        docVisibility: 'visible',
        viewingLatestSegment: true,
        isAtBottom: true,
      }),
    });
    const tok1 = ctrl.beginLoadUnread(); // gen=1（旧快照将返回 0）
    const tok2 = ctrl.beginLoadUnread(); // gen=2（新快照先返回 1）
    const applied2 = ctrl.applyLoadUnreadSnapshot(tok2, [{ chatId: 'cA', count: 1 }]);
    const applied1 = ctrl.applyLoadUnreadSnapshot(tok1, []);
    ok(
      'U-12⑫ loadUnread() 双请求倒序返回：gen=1 晚于 gen=2 到达被整包丢弃，unread[cA] 保持 1',
      tok1.gen === 1 && tok2.gen === 2 && applied2 === true && applied1 === false && ctrl.getUnread().cA === 1,
      `applied2=${applied2} applied1=${applied1} unread=${JSON.stringify(ctrl.getUnread())}`,
    );
  }

  // U-12 最小接线检查（1 项）
  {
    const apiSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');
    const storeSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/store.ts'), 'utf8');
    const msgListSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageList.tsx'), 'utf8');
    const chatListSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatList.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/App.tsx'), 'utf8');
    const wiredApi = apiSrc.includes('readSnapshotSeq?: number') && apiSrc.includes('markRead: (chatId: string, opts?: { seq?: number })');
    const wiredStore = storeSrc.includes("from './unread.ts'") && storeSrc.includes('createUnreadController') && storeSrc.includes('scheduleAutoMarkRead') && storeSrc.includes('applyLoadUnreadSnapshot');
    const wiredMsgList = msgListSrc.includes("from '../lib/unread.ts'") && msgListSrc.includes('setIsAtBottom');
    const wiredChatList = chatListSrc.includes("from '../lib/unread.ts'") && chatListSrc.includes('visibleUnreadCount');
    const wiredApp = appSrc.includes("from './lib/unread.ts'") && appSrc.includes('setMobileInChat') && appSrc.includes('visibilitychange');
    ok(
      'U-12 最小接线检查：api.ts / store.ts / MessageList.tsx / ChatList.tsx / App.tsx 均已接入 unread.ts',
      wiredApi && wiredStore && wiredMsgList && wiredChatList && wiredApp,
      `api=${wiredApi} store=${wiredStore} msgList=${wiredMsgList} chatList=${wiredChatList} app=${wiredApp}`,
    );
  }
} finally {
  try {
    ws.close();
  } catch {
    /* ignore */
  }
  closeWs();
  await app.close();
  closeDb();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n未读全链路：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
