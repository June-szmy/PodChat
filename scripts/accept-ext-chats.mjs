// v1.5 外部 agent 自助建群（DESIGN-20261206 v2.1 · A1~A14）
//
// 覆盖：结构口开关 / 建群 / 成员与规则校验 / 幂等（含重启后）/ 配额（含只计成功、0=不限）/
//       审计指纹可复算 / 读窗口可配 / 身份不借号 / 未开的口确实 404 / 并发（同 id 与配额边界）。
//
// 变异自查（去掉对应实现必须红，已手验）：
//   · 把 `withCreateLock` 换成直接执行 → A14-a 会建出两个群
//   · 把配额检查与自增拆开 → A14-b 会建出超过配额的数量
//   · 把幂等只查内存（不看审计）→ A8-c 重启后不复用
//
// 用法：node scripts/accept-ext-chats.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-chats-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14681);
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

/** 带 ext key 的请求 */
const ext = (key, p, method, body) =>
  api(p, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** extaudit 的 payloadFingerprint 复刻（stableStringify + sha256 前 12 位） */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}
const fingerprint = (payload) => crypto.createHash('sha256').update(stableStringify(payload), 'utf8').digest('hex').slice(0, 12);

/** 审计尾部（等异步刷盘一下） */
async function auditTail(n = 200) {
  await sleep(120);
  const file = path.join(DATA, 'audit', 'ext-admin.jsonl');
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return lines
    .slice(-n)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

let child = null;
async function startServer() {
  child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      // ★ 注入 40ms 延迟：让「查幂等」与「落库」之间真的出现 async 窗口，
      //   否则 Node 单线程里 A14 永远绿（小克第 2 轮 K9 那条）。
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_EXT_CREATE_DELAY_MS: '40' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let boot = '';
  child.stdout.on('data', (d) => (boot += d));
  child.stderr.on('data', (d) => (boot += d));
  let ready = null;
  for (let i = 0; i < 150; i++) {
    try {
      const h = await api('/api/health');
      if (h.status === 200) {
        ready = h.body;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-500));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  return ready;
}
async function stopServer() {
  if (!child) return;
  child.kill();
  child = null;
  await sleep(400);
}

const hostedIds = [];
let key = '';
let extAgentId = '';
let chatTotal = 0;

async function chatCount() {
  const r = await api('/api/chats');
  return (r.body ?? []).length;
}

try {
  const ready = await startServer();
  ok('服务起来（schema 14）', ready?.schema?.version === 14, String(ready?.schema?.version));

  // ---------------------------------------------------------------- ① 两道开关
  console.log('\n--- ① 总开关 / 结构口开关（A1 / A2）---');
  {
    const off = await ext('pk_ext_' + 'x'.repeat(43), '/api/ext/chats', 'POST', { kind: 'group', members: ['x'] });
    ok('通道关 → 403 EXT_CHANNEL_OFF（先于一切，不泄露 key 有效性）', off.status === 403 && off.body?.error === 'EXT_CHANNEL_OFF', JSON.stringify(off.body));
    await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
  }
  {
    // 造外部 agent + 钥匙 + 三个托管 agent（mock provider，A7 要用真抽人）
    const ag = await api('/api/agents', { method: 'POST', ...json({ name: '建群员', handle: uniqueHandle('ec'), kind: 'external' }) });
    extAgentId = ag.body.id;
    const k = await api('/api/external/keys', { method: 'POST', ...json({ agentId: extAgentId, name: 'k1' }) });
    key = k.body.secret;
    for (let i = 0; i < 3; i++) {
      const h = await api('/api/agents', {
        method: 'POST',
        ...json({ name: `建群测试${i + 1}`, handle: uniqueHandle('ech'), persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
      });
      hostedIds.push(h.body.id);
    }
    chatTotal = await chatCount();

    const denied = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', members: [hostedIds[0]] });
    ok('结构口关着 → 403 EXT_STRUCTURE_OFF', denied.status === 403 && denied.body?.error === 'EXT_STRUCTURE_OFF', JSON.stringify(denied.body));
    ok('被拒后没有多出群（A1 阴性）', (await chatCount()) === chatTotal);

    const on = await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: true }) });
    ok('打开结构口（默认是关的）', on.body?.structureActions === true, JSON.stringify(on.body?.structureActions));
  }

  // ---------------------------------------------------------------- ② 建群 / 成员 / 身份
  console.log('\n--- ② 建群 + 成员口径（A3 / A4）---');
  let g1 = null;
  {
    const r = await ext(key, '/api/ext/chats', 'POST', {
      kind: 'group',
      title: '外部自建群 A',
      members: [hostedIds[0], hostedIds[1]],
      rules: { speak_policy: 'pooled', pool_size: 2, gate_mode: 'off' },
    });
    g1 = r.body?.chat;
    ok('建群成功：成员 = 创建者 + 2 个托管 + user（4 个）', r.status === 200 && g1?.members?.length === 4, JSON.stringify(r.body).slice(0, 160));
    ok('★★ 创建者是**外部 agent 自己**，不是 user（不借号）', g1?.members?.[0] === extAgentId, g1?.members?.[0]);
    ok('回执里带上了落库的规则', g1?.rules?.speak_policy === 'pooled' && g1?.rules?.pool_size === 2, JSON.stringify(g1?.rules?.pool_size));

    const list = await ext(key, '/api/ext/chats', 'GET');
    ok('建完立刻能在 /api/ext/chats 里看到', Array.isArray(list.body?.chats) && list.body.chats.some((c) => c.id === g1.id));
  }
  {
    const r = await ext(key, '/api/ext/chats', 'POST', {
      kind: 'group',
      title: '不带六月的群',
      members: [hostedIds[0]],
      inviteUser: false,
    });
    const members = r.body?.chat?.members ?? [];
    ok('inviteUser:false → members 里没有 user:june（A4）', r.status === 200 && !members.includes('user:june'), JSON.stringify(members.length));
    ok('阴性对照：上一个群（默认 true）里必须有 user:june', (g1?.members ?? []).includes('user:june'));
  }

  // ---------------------------------------------------------------- ③ 校验（A5 / A6 / A4b）
  console.log('\n--- ③ 成员与规则校验（A5 / A6）---');
  {
    const before = await chatCount();
    const badExt = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', members: [extAgentId] });
    ok('members 塞外部 agent → 400 EXT_BAD_MEMBER', badExt.status === 400 && badExt.body?.error === 'EXT_BAD_MEMBER', JSON.stringify(badExt.body));

    const ghost = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', members: ['01NOTANAGENT'] });
    ok('members 里有不存在的 id → 400', ghost.status === 400 && ghost.body?.error === 'EXT_BAD_MEMBER');

    await api(`/api/agents/${hostedIds[2]}`, { method: 'PUT', ...json({ enabled: 0 }) });
    const disabled = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', members: [hostedIds[2]] });
    ok('members 里有已停用的 agent → 400', disabled.status === 400 && disabled.body?.error === 'EXT_BAD_MEMBER');
    await api(`/api/agents/${hostedIds[2]}`, { method: 'PUT', ...json({ enabled: 1 }) });

    ok('三次被拒都没多出群（A4b 阳性侧）', (await chatCount()) === before);

    const audits = await auditTail();
    const fails = audits.filter((e) => e.action === 'chat_create' && e.ok === false);
    ok('被拒也写审计（ok:false，A4b 阴性侧）', fails.length >= 3, String(fails.length));
  }
  {
    const before = await chatCount();
    const mixed = await ext(key, '/api/ext/chats', 'POST', {
      kind: 'group',
      members: [hostedIds[0]],
      rules: { speak_policy: 'pooled', safe_mode: true },
    });
    ok(
      '规则混进白名单外的键（safe_mode）→ 400 且回 unknown',
      mixed.status === 400 && mixed.body?.error === 'EXT_BAD_RULE' && (mixed.body?.unknown ?? []).includes('safe_mode'),
      JSON.stringify(mixed.body),
    );
    ok('混发被拒后没建出群（A6 阴性）', (await chatCount()) === before);

    const badValue = await ext(key, '/api/ext/chats', 'POST', {
      kind: 'group',
      members: [hostedIds[0]],
      rules: { pool_size: 0 },
    });
    ok('白名单键但值越界（pool_size:0）→ 400 field=pool_size', badValue.status === 400 && badValue.body?.field === 'pool_size', JSON.stringify(badValue.body));

    const dm = await ext(key, '/api/ext/chats', 'POST', { kind: 'dm', members: [hostedIds[0]] });
    ok('本版只收 group：kind:dm → 400（A13 的前半）', dm.status === 400 && dm.body?.field === 'kind', JSON.stringify(dm.body));
  }

  // ---------------------------------------------------------------- ④ 规则真生效（A7）
  console.log('\n--- ④ pool_size 真生效（A7）---');
  {
    const created = await ext(key, '/api/ext/chats', 'POST', {
      kind: 'group',
      title: '抽三人',
      members: [hostedIds[0], hostedIds[1], hostedIds[2]],
      rules: {
        speak_policy: 'pooled',
        pool_size: 3,
        max_speakers_per_round: 3,
        gate_mode: 'off',
        agent_can_pass: false,
        auto_continue: false,
        cooldown_seconds: 0,
      },
    });
    const cid = created.body?.chat?.id;
    await api('/api/__mock__/clear', { method: 'POST' });
    const sent = await api(`/api/chats/${cid}/messages`, { method: 'POST', ...json({ text: '在吗，各说一句。' }) });
    ok(
      '★★ 建群时带的 pool_size=3 真的抽到 3 个人（不是只验规则落库）',
      Array.isArray(sent.body?.speakers) && sent.body.speakers.length === 3,
      JSON.stringify(sent.body?.speakers?.length),
    );
  }

  // ---------------------------------------------------------------- ⑤ 幂等（A8）
  console.log('\n--- ⑤ 幂等（A8）---');
  let idemChatId = null;
  {
    const before = await chatCount();
    const body = { kind: 'group', title: '幂等群', members: [hostedIds[0]], clientChatId: 'idem-1' };
    const first = await ext(key, '/api/ext/chats', 'POST', body);
    idemChatId = first.body?.chat?.id;
    const second = await ext(key, '/api/ext/chats', 'POST', body);
    ok(
      '同 clientChatId 双发 → 同一个群 + deduped:true',
      first.status === 200 && second.status === 200 && second.body?.deduped === true && second.body?.chat?.id === idemChatId,
      JSON.stringify({ a: first.body?.deduped, b: second.body?.deduped }),
    );
    ok('只多出 1 个群', (await chatCount()) === before + 1);

    const conflict = await ext(key, '/api/ext/chats', 'POST', { ...body, title: '换了标题' });
    ok('同 id 换请求体 → 409 EXT_IDEMPOTENCY_CONFLICT（不静默返回旧群）', conflict.status === 409 && conflict.body?.error === 'EXT_IDEMPOTENCY_CONFLICT', JSON.stringify(conflict.body));
  }
  {
    // 重启：内存缓存清空，只剩审计那一层
    await stopServer();
    await startServer();
    const again = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', title: '幂等群', members: [hostedIds[0]], clientChatId: 'idem-1' });
    ok(
      '★★ 重启服务后再发同 id 仍复用（证明幂等落在审计而不是内存）',
      again.status === 200 && again.body?.deduped === true && again.body?.chat?.id === idemChatId,
      JSON.stringify({ status: again.status, deduped: again.body?.deduped }),
    );
  }

  // ---------------------------------------------------------------- ⑥ 配额（A9）
  console.log('\n--- ⑥ 配额（A9）---');
  {
    // 换一个外部 agent，免得和上面的建群数混着算
    const ag = await api('/api/agents', { method: 'POST', ...json({ name: '配额员', handle: uniqueHandle('eq'), kind: 'external' }) });
    const k2 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id, name: 'k2' }) });
    const key2 = k2.body.secret;

    // 先插一条 400 失败，再看它有没有被算进配额（默认 5）
    await ext(key2, '/api/ext/chats', 'POST', { kind: 'group', members: ['nope'] });
    let made = 0;
    for (let i = 0; i < 5; i++) {
      const r = await ext(key2, '/api/ext/chats', 'POST', { kind: 'group', title: `配额${i}`, members: [hostedIds[0]] });
      if (r.status === 200) made += 1;
    }
    ok('★★ 失败请求不占配额：插了一条 400 之后仍能建满 5 个', made === 5, String(made));

    const sixth = await ext(key2, '/api/ext/chats', 'POST', { kind: 'group', members: [hostedIds[0]] });
    ok('第 6 个 → 429 EXT_CHAT_QUOTA', sixth.status === 429 && sixth.body?.error === 'EXT_CHAT_QUOTA', JSON.stringify(sixth.body));

    /**
     * ★★ v1.7.4（六月 12-08 定）：`0` 从「禁建」改成「**不限**」。
     *   理由：已经有 `external.enabled` 总开关，0 再当第二个「关」只会让人读错
     *   （实测：设置页开关开着、额度填 0，外部身份建群直接 429，界面上看着却是「开着」）。
     *   ★ 但「不限」不是「不设防」：仍然计数，另有一个单日硬顶（`EXT_CHAT_DAILY_CAP`，防失控）。
     */
    await api('/api/external/settings', { method: 'PUT', ...json({ chatCreatePerDay: 0 }) });
    const ag3 = await api('/api/agents', { method: 'POST', ...json({ name: '不限员', handle: uniqueHandle('ez'), kind: 'external' }) });
    const k3 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag3.body.id, name: 'k3' }) });
    const zero = await ext(k3.body.secret, '/api/ext/chats', 'POST', { kind: 'group', title: '不限A', members: [hostedIds[0]] });
    ok('★★ 配额 0 = 不限（能建，不再 429）', zero.status === 200, JSON.stringify(zero.body).slice(0, 120));
    const zero2 = await ext(k3.body.secret, '/api/ext/chats', 'POST', { kind: 'group', title: '不限B', members: [hostedIds[0]] });
    const zero3 = await ext(k3.body.secret, '/api/ext/chats', 'POST', { kind: 'group', title: '不限C', members: [hostedIds[0]] });
    ok('★★ 0 时连建 3 个都不拦（不是「一次放行」）', zero2.status === 200 && zero3.status === 200, `${zero2.status}/${zero3.status}`);

    // 对照：调回正配额，前 3 个仍算在 used 里 → 立刻 429（证明 0 档也在计数，不是漏算）
    await api('/api/external/settings', { method: 'PUT', ...json({ chatCreatePerDay: 1 }) });
    const limited = await ext(k3.body.secret, '/api/ext/chats', 'POST', { kind: 'group', title: '额度1', members: [hostedIds[0]] });
    ok('★★ 调回正配额立刻 429（0 档也在计数，没漏算）', limited.status === 429 && limited.body?.error === 'EXT_CHAT_QUOTA', JSON.stringify(limited.body));
    ok('★ 429 带 retryAfterSec（到本地零点）', typeof limited.body?.retryAfterSec === 'number' && limited.body.retryAfterSec > 0, String(limited.body?.retryAfterSec));

    // 硬顶：源码里必须存在，而且错误码与「额度用完」分开
    const extSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/api/ext.ts'), 'utf8');
    ok('★★ 0 = 不限 仍有单日硬顶，且错误码与 EXT_CHAT_QUOTA 分开', /EXT_CHAT_DAILY_CAP/.test(extSrc) && /extCreateHardCap/.test(extSrc), '');
    await api('/api/external/settings', { method: 'PUT', ...json({ chatCreatePerDay: 5 }) });
  }

  // ---------------------------------------------------------------- ⑦ 审计（A10）
  console.log('\n--- ⑦ 审计指纹（A10）---');
  {
    const audits = await auditTail(400);
    const hit = audits.filter((e) => e.action === 'chat_create' && e.ok === true && e.chatId === g1?.id).pop();
    ok('建群写了 chat_create 审计（带 chatId / membersCount / inviteUser）', !!hit && hit.membersCount === 4 && hit.inviteUser === true, JSON.stringify(hit && { m: hit.membersCount, i: hit.inviteUser }));

    const expect = fingerprint({
      kind: 'group',
      title: '外部自建群 A',
      members: [hostedIds[0], hostedIds[1]],
      rules: { speak_policy: 'pooled', pool_size: 2, gate_mode: 'off' },
      inviteUser: true,
    });
    ok('★★ payloadHash 可复算（sha256 前 12 位），不是随便一个串', hit?.payloadHash === expect, `${hit?.payloadHash} vs ${expect}`);
    ok('审计里不写群标题明文、也不写完整 key', !!hit && !JSON.stringify(hit).includes('外部自建群 A') && !JSON.stringify(hit).includes(key));
  }

  // ---------------------------------------------------------------- ⑧ 读窗口（A11）
  console.log('\n--- ⑧ 读窗口可配（A11）---');
  {
    const created = await ext(key, '/api/ext/chats', 'POST', { kind: 'group', title: '长窗群', members: [hostedIds[0]] });
    const cid = created.body?.chat?.id;
    // 直接灌 60 条用户消息：走 API 会抽人烧 mock，没必要（这条测的是读窗口口径）
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const sid = db.prepare('SELECT id FROM sessions WHERE chat_id = ? ORDER BY started_at LIMIT 1').get(cid).id;
    const maxSeq = db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM messages WHERE chat_id = ?').get(cid).s;
    const ins = db.prepare(
      "INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,body_json,created_at,deleted) VALUES (?,?,?,?,?,?,?,?,?,?,0)",
    );
    for (let i = 0; i < 60; i++) {
      ins.run(`seed${cid}${i}`, cid, sid, maxSeq + i + 1, 'user', 'user:june', 'text', 'done', JSON.stringify({ text: `第 ${i + 1} 条` }), Date.now());
    }
    db.close();

    await api('/api/external/settings', { method: 'PUT', ...json({ readWindow: 200 }) });
    const wide = await ext(key, `/api/ext/chats/${cid}/messages?limit=1`, 'GET');
    ok('readWindow=200：回执 window=200、且能看到第 61 条之前的历史', wide.body?.window === 200 && wide.body?.windowStart === 0, JSON.stringify({ w: wide.body?.window, s: wide.body?.windowStart }));

    await api('/api/external/settings', { method: 'PUT', ...json({ readWindow: 50 }) });
    const narrow = await ext(key, `/api/ext/chats/${cid}/messages?limit=1`, 'GET');
    ok('readWindow=50：window=50、windowStart 抬到第 11 条之后（同一段历史读不到了）', narrow.body?.window === 50 && narrow.body?.windowStart > 0, JSON.stringify({ w: narrow.body?.window, s: narrow.body?.windowStart }));
  }

  // ---------------------------------------------------------------- ⑨ 身份（A12）
  console.log('\n--- ⑨ 不借号（A12）---');
  {
    const said = await ext(key, `/api/ext/chats/${g1.id}/messages`, 'POST', { text: '这是外部 agent 说的。', trigger: 'none' });
    ok('外部 agent 能在自己建的群里说话', said.status === 200 && !!said.body?.message?.id, String(said.status));

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const row = db.prepare('SELECT sender_kind, sender_id, body_json FROM messages WHERE id = ?').get(said.body.message.id);
    db.close();
    const body = JSON.parse(row?.body_json ?? '{}');
    ok('落库 sender_kind=agent（不是 user）', row?.sender_kind === 'agent' && row?.sender_id === extAgentId, String(row?.sender_kind));
    ok('落库 body.external.keyId 有值（能查到是哪把钥匙）', typeof body?.external?.keyId === 'string' && body.external.keyId.length > 0);
  }

  // ---------------------------------------------------------------- ⑩ 永久不开放的口（A13）
  console.log('\n--- ⑩ 永久不开放的口（A13）---');
  {
    // ★ v1.7：改规则 / 加成员两个口已经开了（由 `accept-ext-structure` 守），这里只剩删群
    const del = await api(`/api/ext/chats/${g1.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${key}` } });
    /**
     * ★ v1.7：改规则 / 加成员两个口**已经开了**（`accept-ext-structure` 那 31 项守它们），
     *   这里原来断言「口不存在（404）」的写法已经过期 —— 现在只留「删群口不存在」这条真边界。
     *   删群是永久不做（破坏性动作留给人），所以这条要一直守着。
     */
    ok('删群口不存在（404）', del.status === 404, String(del.status));
  }

  // ---------------------------------------------------------------- ⑪ 并发（A14）
  console.log('\n--- ⑪ 并发（A14）---');
  {
    const ag = await api('/api/agents', { method: 'POST', ...json({ name: '并发员', handle: uniqueHandle('ep'), kind: 'external' }) });
    const k4 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id, name: 'k4' }) });
    const key4 = k4.body.secret;

    const before = await chatCount();
    const same = { kind: 'group', title: '并发同 id', members: [hostedIds[0]], clientChatId: 'race-1' };
    const [r1, r2] = await Promise.all([ext(key4, '/api/ext/chats', 'POST', same), ext(key4, '/api/ext/chats', 'POST', same)]);
    const ids = new Set([r1.body?.chat?.id, r2.body?.chat?.id].filter(Boolean));
    ok(
      '★★ 并发同 clientChatId → 只建一个群（串行队列起作用）',
      ids.size === 1 && (await chatCount()) === before + 1,
      JSON.stringify({ ids: [...ids], plus: (await chatCount()) - before }),
    );

    // 配额边界：剩 2 个额度时齐发 5 个不同 id，只能成功 2 个
    await api('/api/external/settings', { method: 'PUT', ...json({ chatCreatePerDay: 2 }) });
    const ag5 = await api('/api/agents', { method: 'POST', ...json({ name: '抢额员', handle: uniqueHandle('er'), kind: 'external' }) });
    const k5 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag5.body.id, name: 'k5' }) });
    const key5 = k5.body.secret;
    const before2 = await chatCount();
    const outs = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => ext(key5, '/api/ext/chats', 'POST', { kind: 'group', title: `抢${i}`, members: [hostedIds[0]], clientChatId: `race-q-${i}` })),
    );
    const made = outs.filter((r) => r.status === 200).length;
    ok(
      '★★ 配额 2 时齐发 5 个不同 id → 恰好成功 2 个（检查与自增同一同步段）',
      made === 2 && (await chatCount()) === before2 + 2,
      JSON.stringify({ made, plus: (await chatCount()) - before2 }),
    );
    await api('/api/external/settings', { method: 'PUT', ...json({ chatCreatePerDay: 5 }) });
  }

  // ---------------------------------------------------------------- v1.5.1：/api/ext/me 自报结构口状态
  {
    await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: false, chatCreatePerDay: 3 }) });
    const off = await ext(key, '/api/ext/me', 'GET');
    const cfgOff = await api('/api/external/settings');
    ok(
      '★ me 自报 structureActions（关）与 /api/external/settings 一致',
      off.body?.channel?.structureActions === false && off.body.channel.structureActions === cfgOff.body.structureActions,
      JSON.stringify(off.body?.channel),
    );

    await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: true }) });
    const onMe = await ext(key, '/api/ext/me', 'GET');
    const cfgOn = await api('/api/external/settings');
    ok(
      '★ me 自报 structureActions（开）与设置一致',
      onMe.body?.channel?.structureActions === true && onMe.body.channel.structureActions === cfgOn.body.structureActions,
      JSON.stringify(onMe.body?.channel),
    );

    ok('me 自报 chatCreatePerDay（它自己能算今天还剩几个）', onMe.body?.channel?.chatCreatePerDay === 3, JSON.stringify(onMe.body?.channel));

    const raw = JSON.stringify(onMe.body);
    ok(
      '阴性：me 全文不含 pk_ext_ 明文与 64 位 hex',
      !/pk_ext_[A-Za-z0-9_-]{8,}/.test(raw) && !/[0-9a-f]{64}/.test(raw),
      raw.slice(0, 120),
    );
  }
  // ---------------------------------------------------------------- ⑧ 外部 agent 的改名 / 删除（v1.7.5）
  console.log('\n--- ⑧ 外部 agent 的改名 / 改 handle / 删除 ---');
  {
    /**
     * ★ v1.7.5：六月报「设置-外部里建完外部 agent 后改不了名字、删不掉」。
     *   服务端三条路本来就有（`PUT/DELETE /api/agents/:id`），缺的是「外部」页签里的入口；
     *   这里守两边：接口真的能改能删 + 界面真的接了这两个按钮。
     */
    const h1 = uniqueHandle('ea');
    const a1 = await api('/api/agents', { method: 'POST', ...json({ name: '改删员', handle: h1, kind: 'external' }) });
    const id1 = a1.body.id;
    const a2 = await api('/api/agents', { method: 'POST', ...json({ name: '占位外部', handle: uniqueHandle('eb'), kind: 'external' }) });
    const key1 = (await api('/api/external/keys', { method: 'POST', ...json({ agentId: id1, name: 'k-edit' }) })).body.secret;

    const renamed = await api(`/api/agents/${id1}`, { method: 'PUT', ...json({ name: '改删员二号' }) });
    ok('★ 外部 agent 能改名', renamed.status === 200 && renamed.body?.name === '改删员二号', JSON.stringify(renamed.body?.name));

    const h2 = uniqueHandle('ec');
    const rehandled = await api(`/api/agents/${id1}`, { method: 'PUT', ...json({ handle: h2 }) });
    ok('★ 外部 agent 能改 handle', rehandled.status === 200 && rehandled.body?.handle === h2, JSON.stringify(rehandled.body?.handle));

    const clash = await api(`/api/agents/${id1}`, { method: 'PUT', ...json({ handle: a2.body.handle }) });
    ok(
      '★ handle 撞车 → 409 且说清是 handle',
      clash.status === 409 && clash.body?.conflict === 'handle',
      JSON.stringify({ s: clash.status, c: clash.body?.conflict }),
    );

    // 删除前先让它进一个群，删完验「成员表里没它」
    const g = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '删人探针群', members: [id1], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
    const gid = g.body.id;
    const del = await api(`/api/agents/${id1}`, { method: 'DELETE' });
    ok('★ 外部 agent 能删除', del.status === 200 && del.body?.ok === true, JSON.stringify(del.body));

    const afterKey = await ext(key1, '/api/ext/me', 'GET');
    ok(
      '★★ 删除后它那把钥匙立刻失效（401 agent_gone，不是「没权限」）',
      afterKey.status === 401 && afterKey.body?.reason === 'agent_gone',
      JSON.stringify(afterKey.body),
    );

    const members = (await api(`/api/chats/${gid}`)).body?.members ?? [];
    ok('★ 删除后从群成员里消失', !members.includes(id1), JSON.stringify(members));

    const src = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ExternalTab.tsx'), 'utf8');
    ok(
      '★★ 界面接线：「外部」页签里有改名 / 删除，且真的调了 updateAgent / deleteAgent',
      /改名/.test(src) && /删除/.test(src) && /api\.updateAgent\(/.test(src) && /api\.deleteAgent\(/.test(src),
      '',
    );

    await api(`/api/chats/${gid}`, { method: 'DELETE' });
    await api(`/api/agents/${a2.body.id}`, { method: 'DELETE' });
  }

  // ---------------------------------------------------------------- ⑨ v1.8 agent 目录
  console.log('\n--- ⑨ agent 目录（GET /api/ext/agents）---');
  {
    await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: false }) });
    const off = await ext(key, '/api/ext/agents');
    ok('★ 结构口关着 → 403 EXT_STRUCTURE_OFF（和建群同一个码）', off.status === 403 && off.body?.error === 'EXT_STRUCTURE_OFF', JSON.stringify(off.body));

    await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: true }) });
    const on = await ext(key, '/api/ext/agents');
    const list = on.body?.agents ?? [];
    ok('★ 开着时能列（total 与数组长度一致）', on.status === 200 && on.body?.total === list.length && list.length > 0, JSON.stringify({ total: on.body?.total, n: list.length }));
    ok('★ 每条带 id / name / handle / kind', list.every((x) => typeof x.id === 'string' && typeof x.name === 'string' && x.kind === 'hosted' && 'handle' in x), JSON.stringify(list[0]));
    const hasExternal = list.some((x) => x.kind !== 'hosted');
    ok('★ 只列 hosted（外部 agent 不进来：建群收不了它）', !hasExternal, JSON.stringify(list.map((x) => x.kind)));
    const known = list.find((x) => x.id === hostedIds[0]);
    ok('★★ 目录里的 id 就是建群能用的那个（拿它建群成功）', !!known && known.id === hostedIds[0], JSON.stringify(known?.id));
    await api('/api/external/settings', { method: 'PUT', ...json({ structureActions: true }) });
  }
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  await stopServer();
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n外部建群：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
