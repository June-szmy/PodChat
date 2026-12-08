// v1.8 外部读口径 · 未定稿（queued/streaming）与读游标上限（readCap）
//
// 覆盖：DTO 的 status / 终态不带 status / pending / cursorCap / `/read` 按「最早未定稿 - 1」夹 /
//       定稿后同 since 能拿回正文（2026-12-08 小嘎的真事故）/ 未读数与窗口不含占位 /
//       占位滑出窗口后 cap === floor（不钉死游标）/ `/messages` 默认推进用同一 cap /
//       interrupted、aborted 带 status / chatStats 不算占位。
//
// 变异自查（去掉对应实现必须红，已手验）：见文末 `MUTATION` 注释。
//
// 用法：node scripts/accept-ext-pending.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-pending-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14685);
const BASE = `http://127.0.0.1:${PORT}`;
const WINDOW = 50;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const ext = (key, p, method = 'GET', body) =>
  api(p, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** 直连库：确定性造「未定稿」行（真跑到一半的时序测不出来，评审三人要求这条路径） */
let db = null;
function openDb() {
  db = new DatabaseSync(path.join(DATA, 'app.db'));
}
function nextSeq(chatId) {
  const r = db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id=?').get(chatId);
  return Number(r.n) + 1;
}
function insMsg(chat, o = {}) {
  const seq = o.seq ?? nextSeq(chat.id);
  const id = 'm' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  for (let i = 0; i < 40; i++) {
    try {
      db.prepare(
        `INSERT INTO messages (id, chat_id, session_id, seq, sender_kind, sender_id, kind, status, attempt_idx, round_token, body_json, created_at, deleted)
         VALUES (?,?,?,?,?,?,?,?,0,?,?,?,0)`,
      ).run(
        id,
        chat.id,
        o.sessionId ?? chat.sessionId,
        seq,
        o.senderKind ?? 'agent',
        o.senderId ?? hostedIds[0],
        o.kind ?? 'text',
        o.status ?? 'done',
        o.roundToken ?? null,
        JSON.stringify({ text: o.text ?? '' }),
        Date.now(),
      );
      return seq;
    } catch (e) {
      if (String(e?.message ?? e).includes('locked')) {
        // 服务端在写，等一下再来
        const t = Date.now() + 30;
        while (Date.now() < t) {
          /* spin */
        }
        continue;
      }
      throw e;
    }
  }
  throw new Error('insMsg 写不进去（库一直锁着）');
}
function setStatus(chatId, seq, status, text) {
  db.prepare('UPDATE messages SET status=?, body_json=? WHERE chat_id=? AND seq=?').run(status, JSON.stringify({ text: text ?? '' }), chatId, seq);
}

let child = null;
async function startServer() {
  child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let boot = '';
  child.stdout.on('data', (d) => (boot += d));
  child.stderr.on('data', (d) => (boot += d));
  for (let i = 0; i < 150; i++) {
    try {
      const h = await api('/api/health');
      if (h.status === 200) return h.body;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('server 没起来：' + boot.slice(-400));
}

let key = '';
let extAgentId = '';
const hostedIds = [];

async function mkChat(title, extra = {}) {
  const r = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title,
      members: [extAgentId, ...hostedIds.slice(0, 1)],
      rules: { speak_policy: 'pooled', pool_size: 2, agent_can_pass: false, ...(extra.rules ?? {}) },
    }),
  });
  const chat = r.body;
  chat.sessionId = (await api(`/api/chats/${chat.id}/sessions`)).body?.[0]?.id ?? (await api(`/api/chats/${chat.id}`)).body?.sessionId;
  if (!chat.sessionId) {
    const list = (await api(`/api/chats/${chat.id}/messages?limit=1&read=0`)).body;
    chat.sessionId = list?.messages?.[0]?.sessionId ?? null;
  }
  return chat;
}

try {
  const ready = await startServer();
  ok('服务起来（schema 14）', ready?.schema?.version === 14, String(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
  openDb();

  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '未定稿探针', handle: uniqueHandle('pend'), kind: 'external' }) });
  extAgentId = ag.body.id;
  const k = await api('/api/external/keys', { method: 'POST', ...json({ agentId: extAgentId, name: 'k1' }) });
  key = k.body.secret;
  const h1 = await api('/api/agents', {
    method: 'POST',
    ...json({ name: '探针甲', handle: uniqueHandle('pha'), persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  hostedIds.push(h1.body.id);

  // ================================================================ ① DTO 的 status
  console.log('\n--- ① DTO：未定稿带 status，终态不带 ---');
  const chatA = await mkChat('未定稿 A ' + Date.now());
  const s1 = insMsg(chatA, { senderKind: 'user', senderId: null, status: 'done', text: '一' });
  insMsg(chatA, { status: 'done', text: '二' });
  const s3 = insMsg(chatA, { status: 'streaming', text: '' });
  const s4 = insMsg(chatA, { senderKind: 'user', senderId: null, status: 'done', text: '四' });

  const readA = await ext(key, `/api/ext/chats/${chatA.id}/messages?since=0&limit=50`);
  const bySeq = new Map((readA.body?.messages ?? []).map((m) => [m.seq, m]));
  ok('★ 占位（streaming）带 status:', bySeq.get(s3)?.status === 'streaming', JSON.stringify(bySeq.get(s3)?.status));
  ok('★ 占位正文是空串（客户端据 status 判断，不靠猜空串）', bySeq.get(s3)?.text === '', JSON.stringify(bySeq.get(s3)?.text));
  ok('终态消息**不带** status（白名单不给恒 done 的噪音位）', !('status' in (bySeq.get(s1) ?? {})), JSON.stringify(bySeq.get(s1)));
  ok('★ 回执带 pending=1', readA.body?.pending === 1, JSON.stringify(readA.body?.pending));
  ok('★ 回执带 cursorCap=3-1=2', readA.body?.cursorCap === s3 - 1, JSON.stringify({ cursorCap: readA.body?.cursorCap, s3 }));

  // ================================================================ ② 游标不许推过未定稿
  console.log('\n--- ② /read 夹紧（今天的事故本体）---');
  const ackBig = await ext(key, `/api/ext/chats/${chatA.id}/read`, 'POST', { seq: s4 });
  ok('★★ ack 到 #4 被夹到 #2（最早未定稿 - 1）', ackBig.body?.seq === s3 - 1 && ackBig.body?.lastRead === s3 - 1, JSON.stringify({ seq: ackBig.body?.seq, lastRead: ackBig.body?.lastRead }));
  ok('★★ 夹紧原因写的是 pending', ackBig.body?.clampReason === 'pending' && ackBig.body?.clampedTo === s3 - 1, JSON.stringify({ clampedTo: ackBig.body?.clampedTo, reason: ackBig.body?.clampReason }));
  ok('回执带 pending / cursorCap', ackBig.body?.pending === 1 && ackBig.body?.cursorCap === s3 - 1, JSON.stringify({ pending: ackBig.body?.pending, cap: ackBig.body?.cursorCap }));

  const chatsA = await ext(key, '/api/ext/chats');
  const rowA = (chatsA.body?.chats ?? []).find((c) => c.id === chatA.id);
  ok('★ 未读数不含占位（只算 #4 那条用户消息）', rowA?.unread === 1, JSON.stringify({ unread: rowA?.unread, lastRead: rowA?.lastRead }));

  // 定稿 → 同一个 since 能拿回正文（这一条就是小嘎误判两轮的病根）
  setStatus(chatA.id, s3, 'done', '三（终于写完了）');
  const after = await ext(key, `/api/ext/chats/${chatA.id}/messages?since=${ackBig.body?.lastRead}&limit=50`);
  const got3 = (after.body?.messages ?? []).find((m) => m.seq === s3);
  ok('★★ 定稿后同 since 再读**拿到正文**（以前这条永远丢）', got3?.text === '三（终于写完了）' && !('status' in (got3 ?? {})), JSON.stringify(got3?.text));
  ok('★ 定稿后 pending 归零', after.body?.pending === 0, JSON.stringify(after.body?.pending));
  const ackDone = await ext(key, `/api/ext/chats/${chatA.id}/read`, 'POST', { seq: s4 });
  ok('★ 定稿后再 ack #4 就推得过去了（moved=true）', ackDone.body?.moved === true && ackDone.body?.lastRead === s4, JSON.stringify(ackDone.body));

  // ================================================================ ③ 反例：pending 夹在两条 final 之间
  console.log('\n--- ③ 反例：#42 正在写、#43 已到 ---');
  const chatB = await mkChat('未定稿 B ' + Date.now());
  const b1 = insMsg(chatB, { status: 'done', text: '定稿一' });
  const b2 = insMsg(chatB, { status: 'streaming', text: '' });
  const b3 = insMsg(chatB, { senderKind: 'user', senderId: null, status: 'done', text: '插进来的新消息' });
  const ackB = await ext(key, `/api/ext/chats/${chatB.id}/read`, 'POST', { seq: b3 });
  ok('★ 夹到 #42 前一条（不是「最后一条已定稿」的 #43）', ackB.body?.lastRead === b2 - 1, JSON.stringify({ want: b2 - 1, got: ackB.body?.lastRead }));
  setStatus(chatB.id, b2, 'done', '定稿二');
  const readB2 = await ext(key, `/api/ext/chats/${chatB.id}/messages?since=${b2 - 1}&limit=50`);
  const seqsB = (readB2.body?.messages ?? []).map((m) => m.seq);
  ok('#42 写完后从 #41 能读到 #42 和 #43（一个都不丢）', seqsB.includes(b2) && seqsB.includes(b3), JSON.stringify(seqsB));

  // ================================================================ ④ 窗口 / floor 不算占位
  console.log('\n--- ④ floor / 窗口 / 占位滑出 ---');
  const chatC = await mkChat('窗口 C ' + Date.now());
  const seqsC = [];
  for (let i = 0; i < 60; i++) seqsC.push(insMsg(chatC, { status: 'done', text: `f${i}` }));
  const cPending = insMsg(chatC, { status: 'streaming', text: '' });
  const tailC = await ext(key, `/api/ext/chats/${chatC.id}/messages?limit=50`);
  const finalsC = seqsC.slice(-WINDOW); // 最近 50 条 final = seq 11..60
  ok('★ windowStart 按 50 条**final** 算（占位不占名额）', tailC.body?.windowStart === finalsC[0] - 1, JSON.stringify({ windowStart: tailC.body?.windowStart, want: finalsC[0] - 1 }));
  ok('★ 尾部默认推进夹在 cap（60），不是占位 61', tailC.body?.cursor?.lastRead === 60, JSON.stringify(tailC.body?.cursor));

  const chatD = await mkChat('窗口 D ' + Date.now());
  insMsg(chatD, { status: 'done', text: 'f1' });
  insMsg(chatD, { status: 'done', text: 'f2' });
  const dPending = insMsg(chatD, { status: 'streaming', text: '' });
  for (let i = 0; i < 58; i++) insMsg(chatD, { status: 'done', text: `d${i}` });
  const capD = await ext(key, `/api/ext/chats/${chatD.id}/messages?since=0&limit=1`);
  const floorD = capD.body?.windowStart;
  ok('★ 占位滑出窗口后不算 pending（只数 seq>floor）', capD.body?.pending === 0, JSON.stringify({ pending: capD.body?.pending, floor: floorD, dPending }));
  ok('★ 滑出窗口的占位**不挡游标**（cap === latest，不钉在窗口外）', capD.body?.cursorCap === capD.body?.cursor?.latestSeq, JSON.stringify({ cap: capD.body?.cursorCap, latest: capD.body?.cursor?.latestSeq }));

  // 占位**正好**在 floor+1：cap 要取 max(floor, pending-1) = floor，不能低于 floor
  const chatD2 = await mkChat('窗口 D2 ' + Date.now());
  for (let i = 0; i < 10; i++) insMsg(chatD2, { status: 'done', text: `g${i}` });
  const d2Pending = insMsg(chatD2, { status: 'streaming', text: '' });
  for (let i = 0; i < 50; i++) insMsg(chatD2, { status: 'done', text: `h${i}` });
  const capD2 = await ext(key, `/api/ext/chats/${chatD2.id}/messages?since=0&limit=1`);
  ok('★★ 占位正好在 floor+1 时 cap === floor（max 生效，不把游标压到窗口外）', capD2.body?.cursorCap === capD2.body?.windowStart && capD2.body?.pending === 1, JSON.stringify({ cap: capD2.body?.cursorCap, floor: capD2.body?.windowStart, pending: capD2.body?.pending, d2Pending }));

  // ================================================================ ⑤ 终态里的 interrupted / aborted
  console.log('\n--- ⑤ interrupted / aborted 是终态但带 status ---');
  const chatE = await mkChat('终态 E ' + Date.now());
  const e1 = insMsg(chatE, { status: 'interrupted', text: '（被腰斩）' });
  const e2 = insMsg(chatE, { status: 'aborted', text: '（提前收束）' });
  const readE = await ext(key, `/api/ext/chats/${chatE.id}/messages?since=0&limit=50`);
  const byE = new Map((readE.body?.messages ?? []).map((m) => [m.seq, m]));
  ok('interrupted 带 status（客户端能标「被中断」）', byE.get(e1)?.status === 'interrupted', JSON.stringify(byE.get(e1)?.status));
  ok('aborted 带 status（不是「还在写」）', byE.get(e2)?.status === 'aborted', JSON.stringify(byE.get(e2)?.status));
  ok('★ 终态不挡游标（cap === latest）', readE.body?.cursorCap === Math.max(e1, e2) && readE.body?.pending === 0, JSON.stringify({ cap: readE.body?.cursorCap }));

  // ================================================================ ⑥ chatStats 不算占位
  console.log('\n--- ⑥ 聚合统计不算未定稿 ---');
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: true }) });
  const chatF = await mkChat('统计 F ' + Date.now(), { rules: { external_admin: true } });
  insMsg(chatF, { status: 'done', text: '统计一' });
  insMsg(chatF, { status: 'streaming', text: '' });
  const statsF = await ext(key, `/api/ext/chats/${chatF.id}/stats?days=7`);
  ok('★ stats 的消息总数不含占位', statsF.body?.messages?.total === 1, JSON.stringify(statsF.body?.messages));
  ok('★ stats 的 byKind.text 不含占位', statsF.body?.messages?.byKind?.text === 1, JSON.stringify(statsF.body?.messages?.byKind));
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: false }) });
} catch (e) {
  console.error('SUITE ERROR:', e);
  results.push({ name: '整套跑完（无异常）', pass: false });
} finally {
  try {
    db?.close();
  } catch {
    /* ignore */
  }
  child?.kill();
  await sleep(300);
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n外部读口径：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

// MUTATION（手验用，验完恢复）：
//   · 把 readCap 的 `cap` 改成 `latestSeq`            → ② 两条 / ③ 一条 / ④ 一条 红
//   · 把 floorOf / extUnread 的 EXT_FINAL_SQL 去掉     → ② unread 那条、④ windowStart 那条 红
//   · 把 toExtMessageDto 的 status 去掉                → ① 两条、⑤ 两条 红
//   · 把 chatStats 的 FINAL 去掉                       → ⑥ 两条 红
