// v1.8 外部「等一轮」原语（GET /api/ext/chats/:id/wait）
//
// 覆盖：count 模式 / 超时不是错误 / untilQuiet 有轮时等到轮结束 / 全员 pass 也能出 spoke:0 /
//       极快 pass 轮靠 roundEpoch 抓到（400ms 采样会漏）/ 起轮前不秒退 / roundToken 已失效 →
//       round_gone / 重启留下的旧 interrupted 不秒退 / 等的时候新增 interrupted → interrupted /
//       不推进游标 / since 缺省取游标 / 403·404 / 读频率闸 / since>latest 不挂死 /
//       只回已定稿 / 客户端断开后不写库。
//
// 用法：node scripts/accept-ext-wait.mjs（需要 p_mock + /api/__mock__/script 测试口）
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
const DATA = path.join(ROOT, 'tmp', 'ext-wait-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14686);
const BASE = `http://127.0.0.1:${PORT}`;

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
const ext = (p, method = 'GET', body) =>
  api(p, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let db = null;
function openDb() {
  db = new DatabaseSync(path.join(DATA, 'app.db'));
}
function nextSeq(chatId) {
  return Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id=?').get(chatId).n) + 1;
}
function insMsg(chat, o = {}) {
  const seq = o.seq ?? nextSeq(chat.id);
  const id = 'm' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  for (let i = 0; i < 40; i++) {
    try {
      db.prepare(
        `INSERT INTO messages (id, chat_id, session_id, seq, sender_kind, sender_id, kind, status, attempt_idx, round_token, body_json, created_at, deleted)
         VALUES (?,?,?,?,?,?,?,?,0,?,?,?,0)`,
      ).run(id, chat.id, chat.sessionId, seq, o.senderKind ?? 'agent', o.senderId ?? hostedId, o.kind ?? 'text', o.status ?? 'done', o.roundToken ?? null, JSON.stringify({ text: o.text ?? '' }), Date.now());
      return seq;
    } catch (e) {
      if (String(e?.message ?? e).includes('locked')) {
        const t = Date.now() + 30;
        while (Date.now() < t) {
          /* spin */
        }
        continue;
      }
      throw e;
    }
  }
  throw new Error('insMsg 写不进去');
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
let hostedId = '';

async function mkChat(title, extra = {}) {
  const r = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title,
      members: [extAgentId, hostedId],
      rules: { speak_policy: 'pooled', pool_size: 1, max_speakers_per_round: 1, agent_can_pass: false, gate_mode: 'off', auto_continue: false, cooldown_seconds: 0, ...(extra.rules ?? {}) },
    }),
  });
  const chat = r.body;
  const ss = (await api(`/api/chats/${chat.id}/sessions`)).body;
  const arr = Array.isArray(ss) ? ss : (ss?.sessions ?? []);
  chat.sessionId = (arr.find((s) => s.status === 'active') ?? arr[0])?.id ?? null;
  if (!chat.sessionId) throw new Error('chat 没有会话段：' + JSON.stringify(ss));
  return chat;
}
const mock = (script) => api('/api/__mock__/script', { method: 'POST', ...json(script) });
const lastRead = async (chatId) => ((await ext('/api/ext/chats')).body?.chats ?? []).find((c) => c.id === chatId)?.lastRead ?? 0;

try {
  const ready = await startServer();
  ok('服务起来（schema 14）', ready?.schema?.version === 14, String(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
  openDb();

  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '等待探针', handle: uniqueHandle('wait'), kind: 'external' }) });
  extAgentId = ag.body.id;
  const k = await api('/api/external/keys', { method: 'POST', ...json({ agentId: extAgentId, name: 'k1' }) });
  key = k.body.secret;
  const h = await api('/api/agents', { method: 'POST', ...json({ name: '等待甲', handle: uniqueHandle('wh'), persona: '你是等待甲，说话很短。', provider_id: 'p_mock', model_id: 'mock-echo' }) });
  hostedId = h.body.id;

  // ================================================================ ① count 模式
  console.log('\n--- ① count 模式（untilQuiet=0）---');
  const chatA = await mkChat('等一轮 A ' + Date.now());
  insMsg(chatA, { text: '甲一' });
  insMsg(chatA, { text: '甲二' });
  const w1 = await ext(`/api/ext/chats/${chatA.id}/wait?since=0&count=2&untilQuiet=0&timeoutSec=5`);
  ok('★ count 模式：凑够 2 条就回', w1.body?.reason === 'count' && w1.body?.spoke === 2, JSON.stringify({ reason: w1.body?.reason, spoke: w1.body?.spoke }));
  ok('回执带 timedOut=false / messages 2 条', w1.body?.timedOut === false && w1.body?.messages?.length === 2, JSON.stringify(w1.body?.messages?.length));

  // ================================================================ ② 超时不是错误
  console.log('\n--- ② 超时 ---');
  const chatB = await mkChat('等一轮 B ' + Date.now());
  const w2 = await ext(`/api/ext/chats/${chatB.id}/wait?count=1&untilQuiet=0&timeoutSec=1`);
  ok('★ 空群等 1 秒 → reason=timeout，不是 4xx/5xx', w2.status === 200 && w2.body?.reason === 'timeout' && w2.body?.timedOut === true, JSON.stringify({ status: w2.status, reason: w2.body?.reason }));
  ok('★ waitedMs ≥ 900（真的等了）', (w2.body?.waitedMs ?? 0) >= 900, JSON.stringify(w2.body?.waitedMs));
  ok('超时回执 spoke=0 / messages 空', w2.body?.spoke === 0 && (w2.body?.messages ?? []).length === 0, JSON.stringify(w2.body?.spoke));

  // ================================================================ ③ untilQuiet：有轮时等到轮结束
  console.log('\n--- ③ untilQuiet（慢 mock）---');
  const chatC = await mkChat('等一轮 C ' + Date.now());
  await mock({ delayMs: 1200 });
  const say1 = await ext(`/api/ext/chats/${chatC.id}/messages`, 'POST', { text: '甲，说一句', trigger: 'round' });
  ok('先开一轮（拿到了 roundToken）', say1.body?.trigger?.started === true && !!say1.body?.trigger?.roundToken, JSON.stringify(say1.body?.trigger));
  const t0 = Date.now();
  const w3 = await ext(`/api/ext/chats/${chatC.id}/wait?since=${say1.body?.message?.seq}&untilQuiet=1&roundToken=${say1.body?.trigger?.roundToken}&timeoutSec=10`);
  const took3 = Date.now() - t0;
  ok('★★ untilQuiet：等到轮结束才返回（reason=quiet）', w3.body?.reason === 'quiet' && w3.body?.quiet === true, JSON.stringify({ reason: w3.body?.reason, quiet: w3.body?.quiet }));
  ok('★★ 回执带那一轮的发言（spoke=1）', w3.body?.spoke === 1 && w3.body?.messages?.length === 1, JSON.stringify({ spoke: w3.body?.spoke, n: w3.body?.messages?.length }));
  ok('★ 确实等了（took ≥ 1000ms，比读一次慢）', took3 >= 1000, JSON.stringify(took3));

  // ================================================================ ④ 全员 pass：0 条也能出 quiet
  console.log('\n--- ④ 全员 pass（0 条发言）---');
  const chatD = await mkChat('等一轮 D ' + Date.now());
  await mock({ text: '[pass]', delayMs: 700 });
  const say2 = await ext(`/api/ext/chats/${chatD.id}/messages`, 'POST', { text: '甲，你随便', trigger: 'round' });
  const w4 = await ext(`/api/ext/chats/${chatD.id}/wait?since=${say2.body?.message?.seq}&untilQuiet=1&roundToken=${say2.body?.trigger?.roundToken}&timeoutSec=10`);
  ok('★★ 全员 pass → spoke=0 + reason=quiet（不靠超时）', w4.body?.spoke === 0 && w4.body?.reason === 'quiet' && w4.body?.timedOut === false, JSON.stringify({ spoke: w4.body?.spoke, reason: w4.body?.reason }));
  ok('★★ 这就是「一轮结束了没人说话」的信号（以前只能靠猜）', w4.body?.sawRound === true && (w4.body?.messages ?? []).length === 0, JSON.stringify({ sawRound: w4.body?.sawRound }));

  // ================================================================ ⑤ 极快 pass 轮：靠 roundEpoch 抓到
  console.log('\n--- ⑤ 极快 pass 轮（起落在一拍内）---');
  const chatE = await mkChat('等一轮 E ' + Date.now());
  const beforeE = await lastRead(chatE.id);
  const waitE = ext(`/api/ext/chats/${chatE.id}/wait?since=${beforeE}&untilQuiet=1&timeoutSec=5`);
  await sleep(200);
  await mock({ text: '[pass]' }); // 不延迟：整轮 < 50ms，两次采样中间起落完
  await api(`/api/chats/${chatE.id}/messages`, { method: 'POST', ...json({ text: '催一下' }) });
  const w5 = await waitE;
  ok('★★ 400ms 采样漏得掉的极快轮，被 roundEpoch 抓到（sawRound=true）', w5.body?.sawRound === true, JSON.stringify({ reason: w5.body?.reason, sawRound: w5.body?.sawRound }));
  const agentMsgs5 = (w5.body?.messages ?? []).filter((m) => m.sender?.kind === 'agent' && !m.status);
  ok('★ 返回 reason=quiet，且那一轮没留下 agent 发言（pass 不算）', w5.body?.reason === 'quiet' && agentMsgs5.length === 0, JSON.stringify({ reason: w5.body?.reason, agents: agentMsgs5.length }));

  // ================================================================ ⑥ 起轮前不秒退
  console.log('\n--- ⑥ 起轮前调用 ---');
  const chatF = await mkChat('等一轮 F ' + Date.now());
  const w6 = await ext(`/api/ext/chats/${chatF.id}/wait?untilQuiet=1&timeoutSec=1`);
  ok('★★ 没轮可等 → 走超时，不秒退', w6.body?.reason === 'timeout' && w6.body?.sawRound === false, JSON.stringify({ reason: w6.body?.reason, sawRound: w6.body?.sawRound }));
  ok('★ 不秒退的证据：waitedMs ≥ 900', (w6.body?.waitedMs ?? 0) >= 900, JSON.stringify(w6.body?.waitedMs));

  // ================================================================ ⑦ roundToken 已失效
  console.log('\n--- ⑦ round_gone ---');
  const t7 = Date.now();
  const w7 = await ext(`/api/ext/chats/${chatB.id}/wait?untilQuiet=1&roundToken=01BOGUSTOKEN0000000000000&timeoutSec=5`);
  ok('★ 给了不存在的 roundToken → reason=round_gone 立刻返回', w7.body?.reason === 'round_gone', JSON.stringify(w7.body?.reason));
  ok('★ 不挂满超时（< 600ms）', Date.now() - t7 < 600, JSON.stringify(Date.now() - t7));

  // ================================================================ ⑧ 重启留下的旧 interrupted 不秒退
  console.log('\n--- ⑧ 旧 interrupted 积压 ---');
  const chatH = await mkChat('等一轮 H ' + Date.now());
  insMsg(chatH, { status: 'interrupted', text: '（上次被腰斩）' });
  const w8 = await ext(`/api/ext/chats/${chatH.id}/wait?since=0&untilQuiet=1&timeoutSec=1`);
  ok('★★ 旧 interrupted 积压不触发 interrupted（入口快照）', w8.body?.reason !== 'interrupted', JSON.stringify({ reason: w8.body?.reason, interrupted: w8.body?.interrupted }));
  ok('★ 它走的是超时，不是秒退', w8.body?.reason === 'timeout' && (w8.body?.waitedMs ?? 0) >= 900, JSON.stringify({ reason: w8.body?.reason, waitedMs: w8.body?.waitedMs }));

  // ================================================================ ⑨ 等的时候新增 interrupted → interrupted
  console.log('\n--- ⑨ 等的时候被腰斩 ---');
  const chatI = await mkChat('等一轮 I ' + Date.now());
  const waitI = ext(`/api/ext/chats/${chatI.id}/wait?since=0&untilQuiet=1&timeoutSec=5`);
  await sleep(300);
  insMsg(chatI, { status: 'interrupted', text: '（重启了）' });
  const w9 = await waitI;
  ok('★★ 等的中途新增 interrupted → reason=interrupted（不是 quiet）', w9.body?.reason === 'interrupted', JSON.stringify({ reason: w9.body?.reason }));
  ok('★ 回执带 interrupted 计数', w9.body?.interrupted === 1, JSON.stringify(w9.body?.interrupted));

  // ================================================================ ⑩ 不推进游标
  console.log('\n--- ⑩ 游标 ---');
  const lrBefore = await lastRead(chatA.id);
  const w10 = await ext(`/api/ext/chats/${chatA.id}/wait?since=0&count=1&untilQuiet=0&timeoutSec=3`);
  const lrAfter = await lastRead(chatA.id);
  ok('★★ wait 永不推进游标（等完 lastRead 不变）', lrBefore === lrAfter && w10.body?.cursor?.advanced === false, JSON.stringify({ before: lrBefore, after: lrAfter }));

  // ================================================================ ⑪ since 缺省取游标
  console.log('\n--- ⑪ since 缺省 ---');
  const chatJ = await mkChat('等一轮 J ' + Date.now());
  insMsg(chatJ, { text: '积压一' });
  const w11 = await ext(`/api/ext/chats/${chatJ.id}/wait?count=1&untilQuiet=0&timeoutSec=1`);
  ok('★ 缺省 since 取游标：旧积压立刻满足 count（不白等）', w11.body?.reason === 'count' && w11.body?.spoke === 1 && (w11.body?.waitedMs ?? 9999) < 900, JSON.stringify({ reason: w11.body?.reason, waitedMs: w11.body?.waitedMs }));

  // ================================================================ ⑫ 403 / 404
  console.log('\n--- ⑫ 门禁 ---');
  const alien = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '没我 ' + Date.now(), members: [hostedId] }) });
  const w12 = await ext(`/api/ext/chats/${alien.body.id}/wait?timeoutSec=1`);
  ok('非成员 → 403 EXT_NOT_MEMBER', w12.status === 403 && w12.body?.error === 'EXT_NOT_MEMBER', JSON.stringify(w12.body));
  const w13 = await ext(`/api/ext/chats/01NOSUCHCHAT0000000000000/wait?timeoutSec=1`);
  ok('群不存在 → 404 EXT_NO_CHAT', w13.status === 404 && w13.body?.error === 'EXT_NO_CHAT', JSON.stringify(w13.body));

  // ================================================================ ⑬ 只回已定稿 + pending 计数
  console.log('\n--- ⑬ 只回已定稿 ---');
  const chatK = await mkChat('等一轮 K ' + Date.now());
  insMsg(chatK, { text: '定稿一' });
  insMsg(chatK, { status: 'streaming', text: '' });
  const w14 = await ext(`/api/ext/chats/${chatK.id}/wait?since=0&count=1&untilQuiet=0&timeoutSec=2`);
  const bad = (w14.body?.messages ?? []).filter((m) => m.status === 'queued' || m.status === 'streaming');
  ok('★★ 只回已定稿（半截正文不进来）', bad.length === 0 && (w14.body?.messages ?? []).length === 1, JSON.stringify((w14.body?.messages ?? []).map((m) => m.status ?? 'done')));
  ok('★ 同时如实报 pending=1', w14.body?.pending === 1, JSON.stringify(w14.body?.pending));

  // ================================================================ ⑭ since > latest 不挂死
  console.log('\n--- ⑭ 边界 ---');
  const w15 = await ext(`/api/ext/chats/${chatA.id}/wait?since=999999&count=1&untilQuiet=0&timeoutSec=1`);
  ok('since 比最新还大 → 不挂死，按该 since 超时', w15.status === 200 && w15.body?.reason === 'timeout' && (w15.body?.waitedMs ?? 0) < 2500, JSON.stringify({ reason: w15.body?.reason, waitedMs: w15.body?.waitedMs }));

  // ================================================================ ⑮ 客户端断开
  console.log('\n--- ⑮ 客户端断开 ---');
  const lrB = await lastRead(chatB.id);
  const ac = new AbortController();
  const p15 = fetch(`${BASE}/api/ext/chats/${chatB.id}/wait?untilQuiet=1&timeoutSec=5`, { headers: { Authorization: `Bearer ${key}` }, signal: ac.signal }).catch(() => null);
  await sleep(300);
  ac.abort();
  await p15;
  await sleep(500);
  const health = await api('/api/health');
  ok('★ 客户端断开后服务还活着', health.status === 200, JSON.stringify(health.status));
  ok('★ 断开也没写游标', (await lastRead(chatB.id)) === lrB, JSON.stringify({ before: lrB }));

  // ================================================================ ⑯ 读频率闸（放最后：会把桶打满）
  console.log('\n--- ⑯ 读频率闸 ---');
  let last = null;
  for (let i = 0; i < 130; i++) {
    last = await ext('/api/ext/chats');
    if (last.status === 429) break;
  }
  ok('★ 读桶打满后 wait 也回 429（和读共用一个桶）', last?.status === 429, JSON.stringify(last?.status));
  const w429 = await ext(`/api/ext/chats/${chatB.id}/wait?timeoutSec=1`);
  ok('★ 429 带 retryAfterSec', w429.status === 429 && typeof w429.body?.retryAfterSec === 'number', JSON.stringify(w429.body));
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
  console.log(`\n外部等一轮：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}
