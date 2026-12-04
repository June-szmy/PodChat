// v0.21.4 验收 · 撤回（本地软删 + 「已撤回」占位）+ vault 钥匙不匹配不再冒充「锁定」
//
// 起因（2026-11-23 六月报的两句原话）：
//   「现在供应商测试连通423，provider 配置不可用看看什么问题」
//   「撤回按钮点了也没撤回」
//
// 第一条的真因不在锁：库里的 `crypto.mode` 被写成 `auto`，而 provider 的 DEK 是用**口令**包的。
// 启动时「拿到 master.key 就直接 setKek」，一步校验都没有 → keyring 说已解锁、
// 真用 key 时每条都 GCM 失败 → 路由一律 423 Locked。用户去解锁也解不开，因为问题不在锁。
//
// 第二条：路由在、`recallMessage()` 也真置了 deleted=1，但
//   ① 前端不看回执、不改本地状态；② 列表按 deleted=0 滤掉（「（已撤回）」是死代码）；
//   ③ 广播里 status 还是 done（别的窗口看不出撤回）。
//
// 验什么（阳性 + 阴性都要）：
//   · canRecall 纯函数四边界（存在 / 已撤回 / 自己的超时 / agent 的随时可撤）
//   · 撤回后：库里 deleted=1、DTO 正文被剥空、**时间线上还在（tombstone）**
//   · ★★ 阴性对照：撤回后检索搜不到、库里没有「未撤回但带原文」的行
//   · 窗口：自己发的超 2 分钟 → 409 too_late，库里**没变**（不能「先删了再报错」）
//   · 重复撤回 → 409 already_recalled
//   · WS 广播带 deleted:1（前端靠它就地改，而不是等刷新）
//   · vault：伪造 auto 模式 + 错 master.key → 启动后**不假装已解锁**，退回口令模式并说清楚
//   · vault：auto 模式 + 正确 master.key → 真的能自动解锁，且 provider key 解得开（阳性对照）
//   · 接线断言：store 的 recall 改本地状态、MessageBubble 只有一个撤回按钮、api 带 deleted
//
// 用法：node scripts/accept-revoke.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'revoke-data');
/** 隔离 configHome：auto 模式读 `<APPDATA>/podchat/master.key`，
 *  不隔离就会去动本机 %APPDATA%\podchat\master.key（活库的钥匙）。 */
const CFG_HOME = path.join(ROOT, 'tmp', 'revoke-appdata');
const PORT = await freePort(14860);
const BASE = `http://127.0.0.1:${PORT}`;
const PASS = 'podchat-smoke';
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
async function waitFor(fn, timeout = 30000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, APPDATA: CFG_HOME, PODCHAT_KEY_IN_DATA: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}
async function waitReady(timeout = 45000) {
  return waitFor(async () => {
    try {
      return (await api('/api/health')).status === 200;
    } catch {
      return false;
    }
  }, timeout);
}
async function stop(srv) {
  srv.child.kill('SIGTERM');
  await waitFor(() => srv.child.exitCode !== null || srv.child.killed, 6000);
  await sleep(300);
}

function withDb(fn, opts = { readOnly: true }) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), opts);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const sqlGet = (sql, ...args) => withDb((db) => db.prepare(sql).get(...args));
const sqlRun = (sql, ...args) => withDb((db) => db.prepare(sql).run(...args), { readOnly: false });

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(CFG_HOME, { recursive: true, force: true });
fs.mkdirSync(CFG_HOME, { recursive: true });

console.log('\n=== v0.21.4 验收：撤回 + vault 钥匙不匹配 ===\n');

// ================================================================ ① 起服务、建 agent / 私聊
let srv = startServer();
if (!(await waitReady())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASS }) });

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '撤回测', handle: uniqueHandle('rvk'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body?.id;
ok('建 agent', !!agentId, agentId ?? JSON.stringify(ag.body).slice(0, 120));

const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', auto_continue: false, agent_can_pass: false } }),
});
const chatId = chat.body?.id;
ok('建私聊', !!chatId, chatId ?? JSON.stringify(chat.body).slice(0, 120));

const msgs = () => api(`/api/chats/${chatId}/messages?limit=200&read=0`).then((r) => r.body.messages ?? []);
async function waitIdle() {
  await waitFor(async () => {
    const list = await msgs();
    return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
  }, 25000);
}

// ================================================================ ② 纯函数四边界
console.log('\n--- ② canRecall 纯函数（不连服务）---');
const { canRecall, RECALL_WINDOW_MS } = await import(new URL('../apps/server/src/core/recall.ts', import.meta.url).href);
const T0 = 1_700_000_000_000;
ok('窗口常量 = 2 分钟', RECALL_WINDOW_MS === 120_000, String(RECALL_WINDOW_MS));
ok('（阳性）自己的、窗口内 → 能撤', canRecall({ exists: true, deleted: false, mine: true, createdAt: T0, now: T0 + 1000 }).ok === true);
ok('（阴性）自己的、超窗口 → too_late', canRecall({ exists: true, deleted: false, mine: true, createdAt: T0, now: T0 + 120_001 }).reason === 'too_late');
ok('边界：正好 2 分钟仍可撤（严格大于才拒）', canRecall({ exists: true, deleted: false, mine: true, createdAt: T0, now: T0 + 120_000 }).ok === true);
ok('（阳性）agent 的消息多久都能撤', canRecall({ exists: true, deleted: false, mine: false, createdAt: T0, now: T0 + 999_999_999 }).ok === true);
ok('（阴性）已经撤回过的 → already_recalled', canRecall({ exists: true, deleted: true, mine: false, createdAt: T0 }).reason === 'already_recalled');
ok('（阴性）不存在 → not_found', canRecall({ exists: false, deleted: false, mine: false, createdAt: 0 }).reason === 'not_found');

// ================================================================ ③ 撤回自己发的：界面要看到占位
console.log('\n--- ③ 撤回自己发的消息（占位 / 正文剥离 / 库里真删）---');
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '这条会先留着。' }) });
const sent = await api(`/api/chats/${chatId}/messages`, {
  method: 'POST',
  body: JSON.stringify({ text: '一句待撤回的话-7f3a' }),
});
const userMsgId = sent.body?.userMessage?.id;
ok('发出一句（拿到 id）', !!userMsgId, userMsgId ?? '');
await waitIdle();

const wsEvts = [];
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
await new Promise((res) => {
  ws.on('open', res);
  ws.on('error', res);
  setTimeout(res, 4000);
});
ws.on('message', (raw) => {
  try {
    const ev = JSON.parse(String(raw));
    if (ev.t === 'message_status' && ev.msgId === userMsgId) wsEvts.push(ev);
  } catch {
    /* 非 JSON 忽略 */
  }
});
await sleep(300);

const rc = await api(`/api/messages/${userMsgId}/recall`, { method: 'POST' });
ok('★ 撤回返回 200 + deleted=1（以前只回 ok:true，前端没法用它）', rc.status === 200 && rc.body?.deleted === 1, JSON.stringify(rc.body));
ok('★ 库里 deleted 真的是 1', sqlGet('SELECT deleted FROM messages WHERE id=?', userMsgId)?.deleted === 1, '');

const afterList = await msgs();
const tomb = afterList.find((m) => m.id === userMsgId);
ok('★★ 时间线上还留着这条（tombstone，以前整条消失）', !!tomb, `列表 ${afterList.length} 条里${tomb ? '有' : '没有'}它`);
ok('★★ DTO 里 deleted=1（界面据此渲染「（已撤回）」）', tomb?.deleted === 1, String(tomb?.deleted));
ok('★★ 正文被剥空（撤回不是为了留后门看内容）', tomb?.body?.text === '' && !tomb?.body?.replyTo, JSON.stringify(tomb?.body ?? {}).slice(0, 120));

const evt = await waitFor(() => (wsEvts.length ? wsEvts[0] : null), 5000);
ok('★ WS 广播带 deleted:1（别的窗口不用刷新就能变「已撤回」）', !!evt && evt.deleted === 1, evt ? JSON.stringify(evt) : '没收到广播');
ws.close();

// ================================================================ ④ 阴性对照：撤回后检索/库里都读不到
console.log('\n--- ④ 阴性对照：撤回的内容检索不到、库里也没有「未撤回还带原文」的行 ---');
const leak = sqlGet("SELECT COUNT(*) AS n FROM messages WHERE chat_id=? AND deleted=0 AND body_json LIKE '%一句待撤回的话-7f3a%'", chatId);
ok('★★ 库里没有「未撤回但还带这句原文」的行', leak?.n === 0, `命中 ${leak?.n} 行`);
const hit = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('待撤回的话-7f3a')}`);
ok('★★ 检索搜不到它（FTS 里摘干净了）', (hit.body?.hits ?? []).length === 0, `hits=${(hit.body?.hits ?? []).length}`);
// ★ 反向：没撤回的那句**要能**搜到 —— 否则上面那条可能只是因为检索本身坏了（阴性对照的对照）
const hit2 = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('这条会先留着')}`);
ok('★★（正向对照）没撤回的回复仍能搜到：证明检索没坏', (hit2.body?.hits ?? []).length > 0, `hits=${(hit2.body?.hits ?? []).length}`);

// ================================================================ ④b 真正喂进去的 prompt 里也不能有它
//
// ★ 这是本套最关键的一条，也是「库里没有 ≠ 上下文里没有」那个教训的正面用法：
//   前面查的是库和检索，这一条查**模型实际收到的那串 messages**。
console.log('\n--- ④b 抓真实请求体：撤回的话不能出现在 prompt 里 ---');
const seen = [];
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'revoke-fake' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    try {
      seen.push(JSON.parse(raw));
    } catch {
      seen.push({});
    }
    const out = '我看到了。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ch of Array.from(out)) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 6 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakePort = fake.address().port;

const fakeProv = await api('/api/providers', {
  method: 'POST',
  body: JSON.stringify({ label: '撤回假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${fakePort}/v1`, api_key: 'sk-fake' }),
});
const fakeAgent = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({
    name: '看门狗',
    handle: uniqueHandle('rvk2'),
    persona: '测试用。',
    provider_id: fakeProv.body?.id,
    model_id: 'revoke-fake',
  }),
});
const fakeChat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [fakeAgent.body?.id], rules: { gate_mode: 'off', auto_continue: false, agent_can_pass: false } }),
});
const fakeChatId = fakeChat.body?.id;
ok('假端点 / provider / agent / 私聊都建好（前置条件）', !!fakePort && !!fakeProv.body?.id && !!fakeAgent.body?.id && !!fakeChatId, `port=${fakePort}`);

const SECRET = '绝不能出现在上下文里的暗号-9b2e';
await api(`/api/chats/${fakeChatId}/messages`, { method: 'POST', body: JSON.stringify({ text: SECRET }) });
await waitFor(async () => {
  const list = await api(`/api/chats/${fakeChatId}/messages?limit=50&read=0`).then((r) => r.body.messages ?? []);
  return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
}, 25000);
const firstReq = seen.length;
ok('★ 前置条件：第一轮把暗号**喂进去了**（否则下面的阴性断言毫无意义）',
  JSON.stringify(seen[0] ?? {}).includes(SECRET),
  `第 1 次请求里${JSON.stringify(seen[0] ?? {}).includes(SECRET) ? '有' : '没有'}暗号（共 ${firstReq} 次请求）`);

const secretMsg = (await api(`/api/chats/${fakeChatId}/messages?limit=50&read=0`)).body.messages?.find((m) => String(m.body?.text ?? '').includes(SECRET));
const sr = await api(`/api/messages/${secretMsg?.id}/recall`, { method: 'POST' });
ok('★ 撤掉那条带暗号的消息', sr.status === 200 && sr.body?.deleted === 1, JSON.stringify(sr.body).slice(0, 120));

seen.length = 0;
await api(`/api/chats/${fakeChatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '现在再说一句' }) });
await waitFor(async () => {
  const list = await api(`/api/chats/${fakeChatId}/messages?limit=50&read=0`).then((r) => r.body.messages ?? []);
  return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
}, 25000);
const secondBodies = JSON.stringify(seen);
ok('★ 撤回之后确实又发了一轮（有请求体可查）', seen.length > 0, `请求 ${seen.length} 次`);
ok('★★ 撤回的那句**没进 prompt**（模型读不到了，不只是库里标了一下）', !secondBodies.includes(SECRET), `请求体里${secondBodies.includes(SECRET) ? '还有' : '没有了'}暗号`);
ok('★ 但新发的那句在（证明这一轮上下文本身是通的）', secondBodies.includes('现在再说一句'), '');
fake.close();

// ================================================================ ⑤ 拒绝的三条路：库不能变
console.log('\n--- ⑤ 拒绝时要给原因，且**库里不动**（阴性）---');
const again = await api(`/api/messages/${userMsgId}/recall`, { method: 'POST' });
ok('★ 重复撤回 → 409 + already_recalled', again.status === 409 && again.body?.reason === 'already_recalled', `${again.status} ${JSON.stringify(again.body).slice(0, 120)}`);

await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '老消息的回复。' }) });
const old = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '三分钟前那句' }) });
const oldId = old.body?.userMessage?.id;
await waitIdle();
sqlRun('UPDATE messages SET created_at=? WHERE id=?', Date.now() - 3 * 60_000, oldId);
const late = await api(`/api/messages/${oldId}/recall`, { method: 'POST' });
ok('★ 自己发的超 2 分钟 → 409 + too_late', late.status === 409 && late.body?.reason === 'too_late', `${late.status} ${JSON.stringify(late.body).slice(0, 160)}`);
ok('★★ 被拒之后库里 deleted 还是 0（不能「先删了再报错」）', sqlGet('SELECT deleted FROM messages WHERE id=?', oldId)?.deleted === 0, '');

const missing = await api('/api/messages/msg_does_not_exist/recall', { method: 'POST' });
ok('★ 不存在的消息 → 404', missing.status === 404, String(missing.status));

// ================================================================ ⑥ agent 消息：随时可撤
console.log('\n--- ⑥ agent 的消息可以随时撤回（不受 2 分钟窗口限制）---');
const listNow = await msgs();
const agentMsg = listNow.filter((m) => m.senderKind === 'agent' && m.status === 'done').pop();
if (agentMsg) {
  const ar = await api(`/api/messages/${agentMsg.id}/recall`, { method: 'POST' });
  ok('★ agent 消息撤回成功', ar.status === 200 && ar.body?.deleted === 1, JSON.stringify(ar.body));
  const l2 = await msgs();
  const at = l2.find((m) => m.id === agentMsg.id);
  ok('★ agent 的占位也在、正文也剥空了', at?.deleted === 1 && at?.body?.text === '', JSON.stringify(at?.body ?? {}).slice(0, 80));
} else {
  ok('★ agent 消息撤回（前置条件：得有一条 agent 消息）', false, '这一轮没产出 agent 消息');
}

// ================================================================ ⑦ 接线断言
console.log('\n--- ⑦ 界面接线（源码断言）---');
const storeSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'store.ts'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8');
ok('★★ store.recall 会改本地 messages（不是「发完请求就当完了」）', /async recall\([\s\S]{0,900}?deleted:\s*1/.test(storeSrc), '');
ok('★ api.recall 的返回类型带 deleted', /recall:[\s\S]{0,240}?deleted\?: number/.test(apiSrc), '');
ok('★ WS 事件里有 deleted 分支', /case 'message_status'[\s\S]{0,800}?ev\.deleted/.test(storeSrc), '');
const recallBtns = (bubbleSrc.match(/>\s*撤回\s*</g) ?? []).length;
ok('★ MessageBubble 只剩一个「撤回」按钮（以前两个分支各一个）', recallBtns === 1, `找到 ${recallBtns} 个`);
ok('★ 「（已撤回）」占位还在渲染路径上', bubbleSrc.includes('（已撤回）'), '');

// ================================================================ ⑧ vault：错钥匙不许假装解锁
console.log('\n--- ⑧ vault：伪造 auto 模式 + 错 master.key ---');
await stop(srv);

const salt = sqlGet("SELECT value_plain AS v FROM settings WHERE key='crypto.salt'")?.v;
ok('库里有 crypto.salt（后面要用它造钥匙）', !!salt, String(salt).slice(0, 8));

sqlRun("UPDATE settings SET value_plain='auto' WHERE key='crypto.mode'");
const mkDir = path.join(CFG_HOME, 'podchat');
fs.mkdirSync(mkDir, { recursive: true });
fs.writeFileSync(path.join(mkDir, 'master.key'), Buffer.alloc(32, 7));

srv = startServer();
if (!(await waitReady())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
const locks = await api('/api/lock-state');
ok('★★ 错钥匙启动后**不假装已解锁**（locked=true）', locks.body?.locked === true, JSON.stringify(locks.body));
ok('★★ 模式被纠正回 passphrase（不是继续留 auto 每轮静默失败）', locks.body?.mode === 'passphrase', String(locks.body?.mode));
const cryptoLines = srv.getOut()
  .split('\n')
  .filter((l) => l.includes('[crypto]'))
  .join(' | ');
ok('★★ 启动日志说清原因（不是「好像不太对」）', /master\.key 与库里的哨兵不匹配/.test(cryptoLines), cryptoLines.slice(0, 190));

const lockedTest = await api('/api/providers/p_mock/test', { method: 'POST', body: '{}' });
ok('★ 锁定状态下 mock provider 不需要 key，仍能测（阳性对照：不是所有 provider 都挂）', lockedTest.status === 200 && lockedTest.body?.ok !== false, `${lockedTest.status}`);
const probe = await api('/api/providers', {
  method: 'POST',
  body: JSON.stringify({ label: 'key-check', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: 'sk-should-not-decrypt' }),
});
ok('★ 锁着时不许写 key（423）', probe.status === 423, String(probe.status));

const u2 = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASS }) });
ok('★ 口令能解锁', u2.status === 200 && u2.body?.ok === true, JSON.stringify(u2.body).slice(0, 120));
ok('★ 解锁后模式写回 passphrase（模式是结果，不是配置）', u2.body?.mode === 'passphrase', String(u2.body?.mode));

await stop(srv);
sqlRun("UPDATE settings SET value_plain='auto' WHERE key='crypto.mode'");
srv = startServer();
if (!(await waitReady())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
const locks2 = await api('/api/lock-state');
ok('★★ 重启后仍然不冒充解锁（幂等）', locks2.body?.locked === true && locks2.body?.mode === 'passphrase', JSON.stringify(locks2.body));

// ================================================================ ⑨ 阳性对照：钥匙对了就真能自动解锁
console.log('\n--- ⑨ 阳性对照：master.key 对了 → auto 真的能解（且 provider key 解得开）---');
await stop(srv);
const rightKek = crypto.scryptSync(PASS, Buffer.from(salt, 'base64'), 32, SCRYPT);
fs.writeFileSync(path.join(mkDir, 'master.key'), rightKek);
sqlRun("UPDATE settings SET value_plain='auto' WHERE key='crypto.mode'");

srv = startServer();
if (!(await waitReady())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
const locks3 = await api('/api/lock-state');
ok('★★ 钥匙对了：自动解锁成功（locked=false）', locks3.body?.locked === false, JSON.stringify(locks3.body));
ok('★ 模式是 auto（这次真的用对了钥匙）', locks3.body?.mode === 'auto', String(locks3.body?.mode));
ok('★ 启动日志说「自动模式已解锁」', /自动模式已解锁/.test(srv.getOut()), '');
// ★ 真正证明「钥匙对」的是 provider key 解得开：给某家填一条 key 再测试连通（假 base_url，只看有没有 423/409）
const withKey = await api('/api/providers', {
  method: 'POST',
  body: JSON.stringify({ label: 'auto-key', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: 'sk-auto-mode-ok' }),
});
ok('★ auto 模式下能写 key（不是 423）', withKey.status === 200, `${withKey.status} ${JSON.stringify(withKey.body).slice(0, 100)}`);
const listed = await api('/api/providers');
const mineP = (listed.body ?? []).find((p) => p.id === withKey.body?.id);
ok('★★ provider key 真解得开（打码显示正常，不是 423/409）', !!mineP?.api_key_masked && String(mineP.api_key_masked).includes('****'), String(mineP?.api_key_masked));

// 再把钥匙换错：应该退回口令模式（不是崩）
await stop(srv);
fs.writeFileSync(path.join(mkDir, 'master.key'), Buffer.alloc(32, 9));
srv = startServer();
if (!(await waitReady())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
const locks4 = await api('/api/lock-state');
ok('★★ 钥匙换成错的 → 又退回口令模式（可重复）', locks4.body?.locked === true && locks4.body?.mode === 'passphrase', JSON.stringify(locks4.body));

// ================================================================ 收尾
await stop(srv);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(CFG_HOME, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1500));

const pass = results.filter((r) => r.pass).length;
console.log(`\n撤回与钥匙：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
