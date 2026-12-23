// accept-ext-structure —— v1.7 外部结构口第二刀（加成员 / 退自己 / 改规则 / created_by）
//
// 覆盖 DESIGN `external-structure2` §5 的 25 项：
//   门禁（结构口关 / 非成员与不存在同码 / 归档）· 加成员（整包拒 / 幂等 / 两条并发 / 上限 8）
//   退自己（只能退自己 / 最后一个 agent 拦 / 并发恰好一 200 一 400 / 退完 404）
//   改规则（merge / null 删键 / 删键下一轮生效 / 非白名单键不被洗 / {} 400 / 未知键与值域 400 / pool_size 生效）
//   **v1.7.1**：「跟随全局」的群改规则 → 400 EXT_RULES_INHERITED（拒写、不落库、参数错仍先报参数错）
//   created_by（回读 / 带数据的 v13 库升级 + 幂等）
//
// ★ 每个场景用**自己的外部 agent**：外部写接口限流 20 次/分/agent，
//   一个 agent 从头用到尾会在第 4 组场景开始吃 429（第一版就是这么红的）。
// ★ 成员列表走 `GET /api/chats`（没有 `GET /api/chats/:id` 这个口）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-ext-structure.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-structure-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14697);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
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
const json = (b) => ({ body: JSON.stringify(b) });
/**
 * 带 ext key 的请求。
 * ★ DELETE 没有 body 时**不能带 Content-Type** —— 带了 Fastify 会按「JSON body 是空的」
 *   回 400 `FST_ERR_CTP_EMPTY_JSON_BODY`，看起来像「路由参数不对」。
 */
const ext = (key, p, method, body) =>
  api(p, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

let child = null;
async function startServer() {
  child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  for (let i = 0; i < 150; i++) {
    const h = await api('/api/health').catch(() => ({ status: 0 }));
    if (h.status === 200) return h.body;
    await sleep(200);
  }
  throw new Error(`服务没起来：${out.slice(-400)}`);
}
async function stopServer() {
  if (!child) return;
  child.kill();
  child = null;
  for (let i = 0; i < 40; i++) {
    const r = await api('/api/health').catch(() => null);
    if (!r) break;
    await sleep(100);
  }
}

const mkHosted = async (label) =>
  (
    await api('/api/agents', {
      method: 'POST',
      ...json({ name: label, handle: uniqueHandle('st'), persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    })
  ).body.id;
const mkExternal = async (label) =>
  (await api('/api/agents', { method: 'POST', ...json({ name: label, handle: uniqueHandle('xt'), kind: 'external' }) })).body.id;
/** 造一个外部身份（id + 钥匙） */
const mkExtIdentity = async (label) => {
  const id = await mkExternal(label);
  const k = await api('/api/external/keys', { method: 'POST', ...json({ agentId: id }) });
  return { id, key: k.body.secret };
};

/** 成员列表：`GET /api/chats` 直接返回数组（没有单群 GET 口） */
const chatById = async (chatId) => ((await api('/api/chats')).body ?? []).find((c) => c.id === chatId) ?? null;
const membersOf = async (chatId) => (await chatById(chatId))?.members ?? [];

const internalChat = async (kind, members, rules = {}) =>
  (await api('/api/chats', { method: 'POST', ...json({ kind, members, rules }) })).body;
const internalAdd = (chatId, memberId) => api(`/api/chats/${chatId}/members`, { method: 'POST', ...json({ memberId }) });
const internalRemove = (chatId, memberId) => api(`/api/chats/${chatId}/members/${memberId}`, { method: 'DELETE' });

const extChatOf = async (key, chatId) => {
  const r = await ext(key, '/api/ext/chats', 'GET');
  return (r.body.chats ?? []).find((c) => c.id === chatId) ?? null;
};

let ready = null;
try {
  ready = await startServer();
  ok('服务起来（schema 15）', ready?.schema?.version === 15, JSON.stringify(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  // ★ 外部通道总开关默认关：不开的话所有 /api/ext/* 都是 403 EXT_CHANNEL_OFF
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });

  const h = [];
  for (let i = 0; i < 9; i++) h.push(await mkHosted(`结构托管${i}`));
  // 每个场景一个外部身份（写限流 20 次/分/agent）
  const idGate = await mkExtIdentity('门禁兵');
  const idAdd = await mkExtIdentity('加人兵');
  const idMax = await mkExtIdentity('上限兵');
  const idLeave = await mkExtIdentity('退群兵');
  const idRaceA = await mkExtIdentity('并发甲');
  const idRaceB = await mkExtIdentity('并发乙');
  const idRules = await mkExtIdentity('规则兵');
  const idOwner = await mkExtIdentity('建群兵');

  await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: false }) });

  // ---------------------------------------------------------------- ① 门禁
  console.log('\n--- ① 门禁 ---');
  const g0 = await internalChat('group', [h[0]]);
  await internalAdd(g0.id, idGate.id);
  const offs = await Promise.all([
    ext(idGate.key, `/api/ext/chats/${g0.id}/members`, 'POST', { agentIds: [h[1]] }),
    ext(idGate.key, `/api/ext/chats/${g0.id}/members/${idGate.id}`, 'DELETE'),
    ext(idGate.key, `/api/ext/chats/${g0.id}/rules`, 'PUT', { rules: { pool_size: 2 } }),
  ]);
  ok('结构口关 → 三个口各 403 EXT_STRUCTURE_OFF', offs.every((r) => r.status === 403 && r.body?.error === 'EXT_STRUCTURE_OFF'), JSON.stringify(offs.map((r) => r.status)));

  await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: true }) });

  const gStranger = await internalChat('group', [h[2]]);
  const stranger = await ext(idGate.key, `/api/ext/chats/${gStranger.id}/members`, 'POST', { agentIds: [h[3]] });
  const ghost = await ext(idGate.key, '/api/ext/chats/01NOTAREALCHAT0000000000/members', 'POST', { agentIds: [h[3]] });
  ok('★ 非成员 → 404 EXT_NO_CHAT', stranger.status === 404 && stranger.body?.error === 'EXT_NO_CHAT', JSON.stringify(stranger.body));
  ok(
    '★ 「群不存在」与「存在但非成员」响应完全一致（不给探测面）',
    ghost.status === stranger.status && ghost.body?.error === stranger.body?.error,
    JSON.stringify({ ghost: [ghost.status, ghost.body?.error], stranger: [stranger.status, stranger.body?.error] }),
  );

  await api(`/api/chats/${gStranger.id}`, { method: 'PUT', ...json({ archived: 1 }) });
  await internalAdd(gStranger.id, idGate.id);
  const arch = await ext(idGate.key, `/api/ext/chats/${gStranger.id}/rules`, 'PUT', { rules: { pool_size: 2 } });
  ok('成员访问归档群 → 400 EXT_ARCHIVED', arch.status === 400 && arch.body?.error === 'EXT_ARCHIVED', JSON.stringify(arch.body));

  // ---------------------------------------------------------------- ② 加成员
  console.log('\n--- ② 加成员 ---');
  const g1 = await ext(idAdd.key, '/api/ext/chats', 'POST', { kind: 'group', title: '加人测试', members: [h[0]] });
  const chat1 = g1.body.chat.id;
  const before1 = (await membersOf(chat1)).length;

  const add1 = await ext(idAdd.key, `/api/ext/chats/${chat1}/members`, 'POST', { agentIds: [h[1]] });
  ok('加一个成员 → 200 且 added 里有它', add1.status === 200 && (add1.body.added ?? []).includes(h[1]), JSON.stringify(add1.body).slice(0, 120));
  ok('成员数 +1', (await membersOf(chat1)).length === before1 + 1, `${before1} → ${(await membersOf(chat1)).length}`);

  const before6 = (await membersOf(chat1)).length;
  const bad = await ext(idAdd.key, `/api/ext/chats/${chat1}/members`, 'POST', { agentIds: [h[2], idRaceA.id] });
  ok(
    '★ 混一个非 hosted → 400 带 unknown，且成员数一个都没变（整包拒）',
    bad.status === 400 && (bad.body.unknown ?? []).includes(idRaceA.id) && (await membersOf(chat1)).length === before6,
    JSON.stringify(bad.body),
  );

  const again = await ext(idAdd.key, `/api/ext/chats/${chat1}/members`, 'POST', { agentIds: [h[1]] });
  ok('已在群里 → 进 skipped，成员数不变', again.status === 200 && (again.body.skipped ?? []).includes(h[1]), JSON.stringify(again.body).slice(0, 100));

  const race = await Promise.all([
    ext(idAdd.key, `/api/ext/chats/${chat1}/members`, 'POST', { agentIds: [h[3]] }),
    ext(idAdd.key, `/api/ext/chats/${chat1}/members`, 'POST', { agentIds: [h[3]] }),
  ]);
  const afterRace = await membersOf(chat1);
  ok(
    '★ 并发双发同一批 → 只 +1，不重复',
    race.some((r) => r.status === 200) && afterRace.filter((x) => x === h[3]).length === 1,
    JSON.stringify({ statuses: race.map((r) => r.status), times: afterRace.filter((x) => x === h[3]).length }),
  );

  const seen = await extChatOf(idAdd.key, chat1);
  const selfRow = (seen?.members ?? []).find((m) => m.id === idAdd.id);
  ok('GET /api/ext/chats 的 members 里看得见新成员且 self 标记正确', !!seen && !!selfRow?.self && (seen.members ?? []).some((m) => m.id === h[1]), '');

  // 上限 8：建一个 8 个 hosted 的群，再加第 9 个
  const g2 = await ext(idMax.key, '/api/ext/chats', 'POST', { kind: 'group', members: h.slice(0, 8) });
  const chat2 = g2.body.chat.id;
  const over = await ext(idMax.key, `/api/ext/chats/${chat2}/members`, 'POST', { agentIds: [h[8]] });
  ok('★ 已有 8 个 hosted 再加一个 → 400 EXT_TOO_MANY_HOSTED', over.status === 400 && over.body?.error === 'EXT_TOO_MANY_HOSTED', JSON.stringify(over.body));
  // 并发凑满：7 个 hosted 的群，同时加 2 个不同的人
  const g2b = await ext(idMax.key, '/api/ext/chats', 'POST', { kind: 'group', members: h.slice(0, 7) });
  const chat2b = g2b.body.chat.id;
  const race2 = await Promise.all([
    ext(idMax.key, `/api/ext/chats/${chat2b}/members`, 'POST', { agentIds: [h[7]] }),
    ext(idMax.key, `/api/ext/chats/${chat2b}/members`, 'POST', { agentIds: [h[8]] }),
  ]);
  const hostedIn2 = (await membersOf(chat2b)).filter((x) => h.includes(x)).length;
  ok(
    '★ 并发双发凑满 → hosted 最终 ≤ 8，不是 9',
    hostedIn2 <= 8 && race2.some((r) => r.status === 400),
    JSON.stringify({ hostedIn2, statuses: race2.map((r) => r.status) }),
  );

  // ---------------------------------------------------------------- ③ 退自己
  console.log('\n--- ③ 退自己 ---');
  const g3 = await ext(idLeave.key, '/api/ext/chats', 'POST', { kind: 'group', members: [h[0]] });
  const chat3 = g3.body.chat.id;
  const leaveOther = await ext(idLeave.key, `/api/ext/chats/${chat3}/members/${h[0]}`, 'DELETE');
  ok('退别人 → 403 EXT_NOT_SELF', leaveOther.status === 403 && leaveOther.body?.error === 'EXT_NOT_SELF', JSON.stringify(leaveOther.body));

  const g4 = await ext(idLeave.key, '/api/ext/chats', 'POST', { kind: 'group', members: [h[1]] });
  const chat4 = g4.body.chat.id;
  await internalRemove(chat4, h[1]); // 只剩「我 + 六月」
  const last = await ext(idLeave.key, `/api/ext/chats/${chat4}/members/${idLeave.id}`, 'DELETE');
  ok('★ 只剩「我 + 六月」时退自己 → 400 EXT_LAST_AGENT', last.status === 400 && last.body?.error === 'EXT_LAST_AGENT', JSON.stringify(last.body));

  const leaveOk = await ext(idLeave.key, `/api/ext/chats/${chat3}/members/${idLeave.id}`, 'DELETE');
  ok('退自己（群里还有托管 agent）→ 200 且自己不在成员里', leaveOk.status === 200 && !(await membersOf(chat3)).includes(idLeave.id), JSON.stringify(leaveOk.body).slice(0, 90));
  ok('退完之后 /api/ext/chats 里不再有这群', (await extChatOf(idLeave.key, chat3)) === null);
  const leaveAgain = await ext(idLeave.key, `/api/ext/chats/${chat3}/members/${idLeave.id}`, 'DELETE');
  ok('退完再调一次 → 404 EXT_NO_CHAT', leaveAgain.status === 404, JSON.stringify(leaveAgain.body));

  // 并发：两个人各退自己，群里没有托管 agent → 恰好一 200 一 400
  // ★ 每群外部 agent 上限默认 1（`external.max_per_chat`，没有 HTTP 口可改）—— 直接写库抬到 2
  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    db.prepare("INSERT INTO settings(key,value_plain,value_enc) VALUES('external.max_per_chat','2',NULL) ON CONFLICT(key) DO UPDATE SET value_plain='2'").run();
    db.close();
  }
  const g5 = await internalChat('group', [h[0]]);
  await internalAdd(g5.id, idRaceA.id);
  await internalAdd(g5.id, idRaceB.id);
  await internalRemove(g5.id, h[0]);
  const both = await Promise.all([
    ext(idRaceA.key, `/api/ext/chats/${g5.id}/members/${idRaceA.id}`, 'DELETE'),
    ext(idRaceB.key, `/api/ext/chats/${g5.id}/members/${idRaceB.id}`, 'DELETE'),
  ]);
  const codes5 = both.map((r) => r.status).sort();
  ok('★ 并发两人各退自己 → 恰好一个 200、一个 400（不会一个 agent 都不剩）', codes5[0] === 200 && codes5[1] === 400, JSON.stringify(codes5));

  // ---------------------------------------------------------------- ④ 改规则
  console.log('\n--- ④ 改规则 ---');
  const g6 = await ext(idRules.key, '/api/ext/chats', 'POST', {
    kind: 'group',
    members: [h[0], h[1], h[2]],
    rules: { pool_size: 2, gate_mode: 'off', speak_policy: 'pooled' },
  });
  const chat6 = g6.body.chat.id;
  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const row = db.prepare('SELECT rules_json FROM chats WHERE id=?').get(chat6);
    const rules = JSON.parse(row.rules_json);
    rules.legacy_key = { keep: true };
    db.prepare('UPDATE chats SET rules_json=? WHERE id=?').run(JSON.stringify(rules), chat6);
    db.close();
  }

  const merged = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', { rules: { cooldown_seconds: 7 } });
  const afterMerge = merged.body.rules ?? {};
  ok(
    'merge：只传 cooldown 时别的键不变，回显正好 7 键',
    merged.status === 200 && afterMerge.cooldown_seconds === 7 && afterMerge.pool_size === 2 && Object.keys(afterMerge).length === 7,
    JSON.stringify(afterMerge),
  );

  const del = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', { rules: { cooldown_seconds: null } });
  ok('null 删键 → 回显回到默认值', del.status === 200 && del.body.rules?.cooldown_seconds !== 7, JSON.stringify(del.body.rules));

  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
    const row = db.prepare('SELECT rules_json FROM chats WHERE id=?').get(chat6);
    db.close();
    ok('★ 非白名单键一个都没被洗掉（legacy_key 还在）', !!JSON.parse(row.rules_json).legacy_key);
  }

  const empty = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', { rules: {} });
  ok('{} → 400 EXT_BAD_REQUEST（不静默成功）', empty.status === 400 && empty.body?.error === 'EXT_BAD_REQUEST', JSON.stringify(empty.body));

  const unk = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', { rules: { safe_mode: true } });
  const badv = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', { rules: { pool_size: 0 } });
  ok(
    '白名单外键 → 400 EXT_BAD_RULE；值域非法 → 400（两条都覆盖）',
    unk.status === 400 && unk.body?.error === 'EXT_BAD_RULE' && badv.status === 400 && badv.body?.error === 'EXT_BAD_RULE',
    JSON.stringify([unk.body?.error, badv.body?.error]),
  );

  const setPool = await ext(idRules.key, `/api/ext/chats/${chat6}/rules`, 'PUT', {
    // ★ `auto_continue` 默认 true：不清掉的话一轮结束后还会自己接着跑，人数就测不准
    rules: { pool_size: 1, max_speakers_per_round: 1, auto_continue: false },
  });
  const round = await api(`/api/chats/${chat6}/messages`, { method: 'POST', ...json({ text: '改完规则了，说一句。' }) });
  const token = round.body.roundToken;
  let spoke = [];
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    const list = (await api(`/api/chats/${chat6}/messages?limit=50&read=0`)).body.messages ?? [];
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    spoke = list.filter((m) => m.roundToken === token && m.senderKind === 'agent' && m.kind === 'text');
    if (!busy && spoke.length > 0 && i > 2) break;
  }
  ok(
    '★ pool_size 改小后下一轮实际生效（只 1 个 agent 说话）',
    setPool.status === 200 && spoke.length === 1,
    JSON.stringify({ pool: setPool.body.rules?.pool_size, spoke: spoke.length }),
  );

  // ---------------------------------------------------------------- ④b 跟随全局（v1.7.1）
  console.log('\n--- ④b 跟随全局的群不能改规则 ---');
  const idInh = await mkExtIdentity('继承兵');
  const gInh = await internalChat('group', [h[4]]); // ★ 不带 rules → insertChat 写 rules_mode:'inherit'
  await internalAdd(gInh.id, idInh.id);
  const inhSeen = await extChatOf(idInh.key, gInh.id);
  ok('inherit 群在 GET /api/ext/chats 里 rulesMode = "inherit"', inhSeen?.rulesMode === 'inherit', String(inhSeen?.rulesMode));
  ok('带规则建出来的群 rulesMode = "custom"', (await extChatOf(idRules.key, chat6))?.rulesMode === 'custom', '');

  const inhPut = await ext(idInh.key, `/api/ext/chats/${gInh.id}/rules`, 'PUT', { rules: { pool_size: 3 } });
  ok(
    '★★ inherit 群改规则 → 400 EXT_RULES_INHERITED（不再假装成功）',
    inhPut.status === 400 && inhPut.body?.error === 'EXT_RULES_INHERITED',
    JSON.stringify(inhPut.body),
  );

  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
    const row = db.prepare('SELECT rules_json FROM chats WHERE id=?').get(gInh.id);
    db.close();
    ok('★ 被拒之后库里没写进要改的值（默认仍是 2，不是 3）', JSON.parse(row.rules_json ?? '{}').pool_size !== 3, String(JSON.parse(row.rules_json ?? '{}').pool_size));
  }

  const inhEmpty = await ext(idInh.key, `/api/ext/chats/${gInh.id}/rules`, 'PUT', { rules: {} });
  const inhBad = await ext(idInh.key, `/api/ext/chats/${gInh.id}/rules`, 'PUT', { rules: { pool_size: 0 } });
  ok(
    '★ 参数校验在继承闸之前：{} → EXT_BAD_REQUEST、值域非法 → EXT_BAD_RULE',
    inhEmpty.body?.error === 'EXT_BAD_REQUEST' && inhBad.body?.error === 'EXT_BAD_RULE',
    JSON.stringify([inhEmpty.body?.error, inhBad.body?.error]),
  );

  // ---------------------------------------------------------------- ⑤ created_by / 迁移
  console.log('\n--- ⑤ created_by 与迁移 ---');
  const g7 = await ext(idOwner.key, '/api/ext/chats', 'POST', { kind: 'group', title: '归属测试', members: [h[0]] });
  const chat7 = g7.body.chat.id;
  const userChat = await chatById(chat7);
  const extChat = await extChatOf(idOwner.key, chat7);
  ok(
    '★ 外部建的群：/api/chats 与 /api/ext/chats 都回 createdBy = agent id',
    userChat?.created_by === idOwner.id && userChat?.created_by_name === '建群兵' && extChat?.createdBy === idOwner.id,
    JSON.stringify({ dto: userChat?.created_by, name: userChat?.created_by_name, ext: extChat?.createdBy }),
  );
  const internalBuilt = await internalChat('group', [h[0]]);
  ok('内部建的群 created_by 为 NULL', (await chatById(internalBuilt.id))?.created_by === null);

  // 模拟「带数据的 v13 库」升级：停服 → 删列 + 版本改回 13 → 再起
  const msgBefore = (() => {
    const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
    const n = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
    db.close();
    return Number(n.n);
  })();
  await stopServer();
  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    db.exec('ALTER TABLE chats DROP COLUMN created_by');
    db.prepare('UPDATE schema_version SET version=13').run();
    db.close();
  }
  const again2 = await startServer();
  const msgAfter = (() => {
    const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
    const n = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
    db.close();
    return Number(n.n);
  })();
  ok('v13 库升级后 schema = 15', again2?.schema?.version === 15, JSON.stringify(again2?.schema?.version));
  ok('★ 升级后数据一条不少（消息数不变）', msgAfter === msgBefore, `${msgBefore} → ${msgAfter}`);
  ok('★ 老群 created_by 全 NULL（不回填）', (await chatById(chat7))?.created_by === null);
  await stopServer();
  const third = await startServer();
  ok('★ migrate 再跑一遍不报错（幂等），schema 仍是 15', third?.schema?.version === 15, JSON.stringify(third?.schema?.version));
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  await stopServer();
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n外部结构口：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
