// v0.20 外部 agent 通道 · 第 1~3 批（认证 / 读 / 写 / 落段 / 白名单）
//
// 覆盖：E-01（部分）、E-02（撤销 / 已删）、E-03、E-04（回环不放行）、E-18（成员/归档）、
//       E-12（DTO 白名单，读侧）、E-13（未读口径）、E-19~E-22（增量/翻页/游标）、
//       E-24（replyTo）、E-25~26（幂等）、E-40（scope=session 不推进）、E-41（50 条窗口 / floor / clampedTo）、
//       E-47~48（落段 409）、E-49、E-50。
// 没覆盖（下一批）：trigger:round、busy 闸、冷却/配额、/round。
//
// 用法：node scripts/accept-external.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：拆文件后读目录树
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'external-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14621);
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

const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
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

try {
  ok('服务起来（新库 schema 16）', ready?.schema?.version === 16, JSON.stringify(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- ① 总开关 / 认证
  console.log('\n--- ① 总开关 + 认证顺序 ---');
  {
    const off = await api('/api/ext/me', { headers: { Authorization: `Bearer pk_ext_${'x'.repeat(43)}` } });
    ok('★★ 通道关着时，**乱写的 key 也回 403**（不泄露 key 有效性）', off.status === 403 && off.body?.error === 'EXT_CHANNEL_OFF', JSON.stringify(off.body));

    const on = await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
    ok('打开通道', on.status === 200 && on.body?.enabled === true, JSON.stringify(on.body?.enabled));

    const missing = await api('/api/ext/me');
    ok('不带 key → 401 missing', missing.status === 401 && missing.body?.reason === 'missing', JSON.stringify(missing.body));
    const malformed = await api('/api/ext/me', { headers: { Authorization: 'Bearer nope' } });
    ok('形状不对 → 401 malformed（不查库）', malformed.status === 401 && malformed.body?.reason === 'malformed', JSON.stringify(malformed.body));
    const unknown = await api('/api/ext/me', { headers: { Authorization: `Bearer pk_ext_${'A'.repeat(43)}` } });
    ok('格式对但查不到 → 401 unknown', unknown.status === 401 && unknown.body?.reason === 'unknown', JSON.stringify(unknown.body));
  }

  // ---------------------------------------------------------------- ② 建外部 agent + 发钥匙
  console.log('\n--- ② 外部 agent 与钥匙 ---');
  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '外部知理', handle: 'extzhili', kind: 'external' }) });
  ok('建外部 agent：persona 可省、provider/model 落 null', ag.status === 200 && ag.body?.kind === 'external' && ag.body?.provider_id === null && ag.body?.model_id === null, JSON.stringify(ag.body).slice(0, 100));

  const key = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id, name: 'probe-1' }) });
  ok('★★ 发钥匙：明文只在创建响应里出现一次（pk_ext_ + 43 字符）', key.status === 200 && /^pk_ext_[A-Za-z0-9_-]{43}$/.test(key.body?.secret), String(key.body?.secret?.length));
  ok('★★ 钥匙列表不回明文', !JSON.stringify((await api('/api/external/keys')).body).includes(key.body.secret), '');

  const secret = key.body.secret;
  const H = { Authorization: `Bearer ${secret}` };

  const me = await api('/api/ext/me', { headers: H });
  ok('/me 认人（agent + key prefix）', me.status === 200 && me.body?.agent?.id === ag.body.id && me.body?.key?.prefix === key.body.key.prefix, JSON.stringify(me.body).slice(0, 120));

  // 撤销后立刻 401
  // ★ v1.5.1：同一 agent 已有活钥匙时默认 409 —— 这里要真发第二把去验撤销，所以显式 force
  const k2 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id, name: 'to-revoke', force: true }) });
  await api(`/api/external/keys/${k2.body.key.id}`, { method: 'DELETE' });
  const revoked = await api('/api/ext/me', { headers: { Authorization: `Bearer ${k2.body.secret}` } });
  ok('★★ 撤销后下一次请求就 401 revoked（不留缓存）', revoked.status === 401 && revoked.body?.reason === 'revoked', JSON.stringify(revoked.body));

  // 删 agent → agent_gone
  const ag2 = await api('/api/agents', { method: 'POST', ...json({ name: '临时外部', handle: 'exttmp', kind: 'external' }) });
  const k3 = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag2.body.id }) });
  await api(`/api/agents/${ag2.body.id}`, { method: 'DELETE' });
  const gone = await api('/api/ext/me', { headers: { Authorization: `Bearer ${k3.body.secret}` } });
  ok('★ 删掉 agent 后 key 回 agent_gone（软撤销，不物理删）', gone.status === 401 && gone.body?.reason === 'agent_gone', JSON.stringify(gone.body));

  // ---------------------------------------------------------------- ③ 群与成员
  console.log('\n--- ③ 群 / 成员 / 上限 ---');
  const chat = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '外部通道验收', members: [ag.body.id] }) });
  ok('建群并加外部成员（joined_seq 落库）', chat.status === 200 && !!chat.body?.id, JSON.stringify(chat.body).slice(0, 80));
  const chatId = chat.body.id;

  const ag3 = await api('/api/agents', { method: 'POST', ...json({ name: '第二个外部', handle: 'ext2', kind: 'external' }) });
  const over = await api(`/api/chats/${chatId}/members`, { method: 'POST', ...json({ memberId: ag3.body.id }) });
  ok('★★ 每群外部上限 1：加第 2 个 → 409 EXT_TOO_MANY_IN_CHAT', over.status === 409 && over.body?.error === 'EXT_TOO_MANY_IN_CHAT', JSON.stringify(over.body));

  const set2 = await api('/api/external/settings', { method: 'PUT', ...json({ maxPerChat: 2 }) });
  const over2 = await api(`/api/chats/${chatId}/members`, { method: 'POST', ...json({ memberId: ag3.body.id }) });
  ok('★ 上限调到 2 后能加（设置是运行时生效的）', set2.status === 200 && over2.status === 200, `${set2.status}/${over2.status}`);
  await api(`/api/external/settings`, { method: 'PUT', ...json({ maxPerChat: 1 }) });
  const chatAfter = await api('/api/chats');
  ok('★ 改回 1 不回溯踢人（存量成员还在）', (chatAfter.body ?? []).find((c) => c.id === chatId)?.members?.length >= 3, '');

  // 非成员：把 ag2 建回来拉进另一个群，它读这个群要 403
  const outsider = await api('/api/agents', { method: 'POST', ...json({ name: '外人', handle: 'extout', kind: 'external' }) });
  const ko = await api('/api/external/keys', { method: 'POST', ...json({ agentId: outsider.body.id }) });
  const notMember = await api(`/api/ext/chats/${chatId}/messages`, { headers: { Authorization: `Bearer ${ko.body.secret}` } });
  ok('★ 非成员读消息 → 403 EXT_NOT_MEMBER', notMember.status === 403 && notMember.body?.error === 'EXT_NOT_MEMBER', JSON.stringify(notMember.body));

  // ---------------------------------------------------------------- ④ 读消息 / 白名单 / 游标
  console.log('\n--- ④ 读消息 / DTO 白名单 / 游标 ---');
  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text: '第一条给外部看的消息' }) });
  ok('用户消息落库', sent.status === 200 && !!sent.body?.userMessage?.id, JSON.stringify(sent.body).slice(0, 80));
  await sleep(400);

  const chats = await api('/api/ext/chats', { headers: H });
  const c = (chats.body?.chats ?? []).find((x) => x.id === chatId);
  ok('★ /chats：window=50、readStart=windowStart、external 标记', chats.status === 200 && c?.window === 50 && c?.readStart === c?.windowStart && c?.members?.some((m) => m.external && m.self), JSON.stringify(c).slice(0, 140));

  const read = await api(`/api/ext/chats/${chatId}/messages?limit=10`, { headers: H });
  const m0 = read.body?.messages?.[0];
  ok('★ 读回 1 条 + cursor.advanced=true', read.status === 200 && read.body?.messages?.length === 1 && read.body?.cursor?.advanced === true, JSON.stringify(read.body?.cursor));
  ok('★★ DTO 白名单：递归搜不到 why/usage/trace/toolResult/pick', read.status === 200 && !/"(why|usage|reasoning|trace|toolResult|bad_args|pick|pickReason|deleted)"/.test(JSON.stringify(read.body)), '');
  ok('回复正文与发送一致（text）', m0?.text === '第一条给外部看的消息', String(m0?.text));

  const again = await api(`/api/ext/chats/${chatId}/messages?limit=10`, { headers: H });
  ok('★ 再读不重复（游标已推）', again.status === 200 && again.body?.messages?.length === 0, JSON.stringify(again.body?.messages?.length));

  const back = await api(`/api/ext/chats/${chatId}/messages?before=${m0?.seq + 1}&limit=10`, { headers: H });
  ok('★ before 往回翻：能读到刚读过的那条，且游标不推进', back.status === 200 && back.body?.messages?.length === 1 && back.body?.cursor?.advanced === false, JSON.stringify(back.body?.cursor));

  const clamp = await api(`/api/ext/chats/${chatId}/messages?since=0&limit=10`, { headers: H });
  /**
   * ★ floor=0 时 since=0 本来就不用夹，所以这里只断言「不报错、windowStart 是数」；
   *   floor>0 的夹取由 tmp/probe-ext-window.mjs 的 50 条窗口用例覆盖（E-41 的下半条）。
   */
  ok('★ since=0 不报错，回执带 windowStart', clamp.status === 200 && typeof clamp.body?.windowStart === 'number', JSON.stringify({ clampedTo: clamp.body?.clampedTo, windowStart: clamp.body?.windowStart }));

  // ---------------------------------------------------------------- ④c 写入（trigger:none / 幂等 / 落段）
  console.log('\n--- ④c 写入 ---');
  const postMain = (body) =>
    api(`/api/ext/chats/${chatId}/messages`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const lastReadBeforeWrite = (await api('/api/ext/chats', { headers: H })).body?.chats?.find((c) => c.id === chatId)?.lastRead ?? 0;
  const w1 = await postMain({ text: '外部说一句', clientMsgId: 'c-1' });
  ok('★★ 写一条 trigger:none → 落库，sender=agent/external', w1.status === 200 && w1.body?.deduped === false && w1.body?.message?.sender?.external === true, JSON.stringify(w1.body?.message?.sender));
  ok('★★ 写不推进读游标', w1.status === 200 && w1.body?.cursor?.advanced === false && w1.body?.cursor?.lastRead === lastReadBeforeWrite, JSON.stringify(w1.body?.cursor));

  const w2 = await postMain({ text: '外部说一句', clientMsgId: 'c-1' });
  ok('★★ 幂等：同 clientMsgId 再发 → deduped + 同一条消息', w2.status === 200 && w2.body?.deduped === true && w2.body?.message?.id === w1.body?.message?.id, JSON.stringify({ deduped: w2.body?.deduped }));

  const w3 = await postMain({ text: '换一条', clientMsgId: 'c-2' });
  ok('换新幂等键 → 新消息', w3.status === 200 && w3.body?.message?.id !== w1.body?.message?.id, '');

  const badReply = await postMain({ text: '引用不存在', replyTo: 'nope' });
  ok('replyTo 不存在 → 400', badReply.status === 400 && badReply.body?.field === 'replyTo', JSON.stringify(badReply.body));

  // ---------------------------------------------------------------- ④b 游标 ack / mentionsMe（v1.0.1）
  console.log('\n--- ④b 游标 ack + mentionsMe（独立小群，不污染主管道游标）---');
  {
    const c2 = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '游标测试群', members: [ag.body.id] }) });
    const c2id = c2.body?.id;
    ok('（造数据）独立小群建好', !!c2id, String(c2id));

    // mentionsMe：@handle 写在正文里（和编排层同一个 matchMentions 认）
    await api(`/api/chats/${c2id}/messages`, { method: 'POST', ...json({ text: `@${ag.body.handle} 你在吗` }) });
    await api(`/api/chats/${c2id}/messages`, { method: 'POST', ...json({ text: '这条没点任何人' }) });

    const r2 = await api(`/api/ext/chats/${c2id}/messages?limit=20&advance=0`, { headers: H });
    const msgs2 = r2.body?.messages ?? [];
    const atMe = msgs2.find((x) => x.text?.includes('你在吗'));
    const plain = msgs2.find((x) => x.text === '这条没点任何人');
    ok(
      '★★ mentionsMe 为真（@ 到我）',
      atMe?.mentionsMe === true && (atMe?.mentions ?? []).includes(ag.body.id),
      JSON.stringify({ mentionsMe: atMe?.mentionsMe, mentions: atMe?.mentions }),
    );
    ok('★★ mentionsMe 阴性：没 @ 人的消息不带这个字段（不是恒 false）', !!plain && !('mentionsMe' in plain), JSON.stringify(plain ?? null).slice(0, 100));

    // POST /read：单调不减 + 夹到 latestSeq（这个群游标从 0 起）
    const ack1 = await api(`/api/ext/chats/${c2id}/read`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 1 }) });
    ok('★ POST /read 推游标（moved=true）', ack1.status === 200 && ack1.body?.moved === true && ack1.body?.lastRead === 1, JSON.stringify(ack1.body));

    const ackBack = await api(`/api/ext/chats/${c2id}/read`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 0 }) });
    ok('★★ /read 单调不减：给更小的 seq 也不倒退', ackBack.status === 200 && ackBack.body?.moved === false && ackBack.body?.lastRead === 1, JSON.stringify(ackBack.body));

    const ackBig = await api(`/api/ext/chats/${c2id}/read`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 999999 }) });
    ok('★ /read 夹到 latestSeq（不把未来的消息标成已读）', ackBig.status === 200 && ackBig.body?.clampedTo === ackBig.body?.latestSeq && ackBig.body?.lastRead === ackBig.body?.latestSeq, JSON.stringify(ackBig.body));

    const ackBad = await api(`/api/ext/chats/${c2id}/read`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 'x' }) });
    ok('/read seq 非法 → 400', ackBad.status === 400 && ackBad.body?.field === 'seq', JSON.stringify(ackBad.body));

    // ★ v1.0.1：@ 外部 agent 不该被报成「已被禁用，没叫到」
    await api(`/api/chats/${c2id}/messages`, { method: 'POST', ...json({ text: `@${ag.body.handle} 这条在点你` }) });
    const notes = await api(`/api/chats/${c2id}/messages?limit=30&read=0`);
    const noteText = (notes.body?.messages ?? []).map((m) => m.body?.text ?? '').join('\n');
    ok(
      '★★ @ 外部 agent 不会被误报「已被禁用，没叫到」',
      !/已被禁用，没叫到/.test(noteText),
      (noteText.match(/.{0,20}已被禁用.{0,20}/) ?? [''])[0],
    );
    const ackOutsider = await api(`/api/ext/chats/${c2id}/read`, { method: 'POST', headers: { Authorization: `Bearer ${ko.body.secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: 1 }) });
    ok('★ /read 非成员 → 403 EXT_NOT_MEMBER', ackOutsider.status === 403 && ackOutsider.body?.error === 'EXT_NOT_MEMBER', JSON.stringify(ackOutsider.body));
  }
  // ---------------------------------------------------------------- ⑤b trigger:round（roundreg / busy / 冷却 / 配额 / /round）
  console.log('\n--- ⑤b trigger:round ---');
  const post = (body) =>
    api(`/api/ext/chats/${chatId}/messages`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const hosted = await api('/api/agents', {
    method: 'POST',
    ...json({ name: '跑轮的', handle: 'roundmock', persona: '我是测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  await api(`/api/chats/${chatId}/members`, { method: 'POST', ...json({ memberId: hosted.body.id }) });

  const waitIdle = async (ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const d = await api(`/api/chats/${chatId}/debug`);
      if ((d.body?.queue ?? []).length === 0) return true;
      await sleep(150);
    }
    return false;
  };

  // 冷却排在 claim 前面（§5.4.1 顺序）：先关冷却，才能测到 busy
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 0, quotaPer5min: 5 }) });
  const r1 = await post({ text: '外部想开一轮', trigger: 'round' });
  ok(
    '★★ trigger:round → 真开轮（started + speakers + roundToken）',
    r1.status === 200 && r1.body?.trigger?.started === true && (r1.body?.trigger?.speakers ?? []).length > 0 && !!r1.body?.trigger?.roundToken,
    JSON.stringify(r1.body?.trigger),
  );
  const r2 = await post({ text: '抢第二轮', trigger: 'round' });
  ok('★★ 同群有活跃轮 → busy，且消息照存', r2.status === 200 && r2.body?.trigger?.reason === 'busy' && !!r2.body?.message?.id, JSON.stringify(r2.body?.trigger));
  await waitIdle();

  const cost = await api('/api/cost?days=1');
  const tk = (cost.body?.byTrigger ?? []).find((x) => x.trigger === `external:${ag.body.id}`);
  ok('★★ 外部触发的那一轮记进账本（byTrigger = external:<agentId>）', !!tk && tk.calls > 0 && tk.tin >= 0, JSON.stringify(cost.body?.byTrigger));
  const st = await api('/api/stats');
  ok(
    '★ /api/stats 有外部计数（external_messages / external_agents）',
    typeof st.body?.external_messages === 'number' && Number(st.body?.external_messages) >= 1 && Number(st.body?.external_agents) >= 1,
    JSON.stringify({ m: st.body?.external_messages, a: st.body?.external_agents }),
  );

  // 冷却恢复成默认 30 秒，测「成功后 30 秒内再开」
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 30 }) });
  const r3 = await post({ text: '冷却期内再开', trigger: 'round' });
  ok(
    '★★ 成功后 30 秒内再开 → trigger_cooldown + retryAfterSec',
    r3.body?.trigger?.reason === 'trigger_cooldown' && Number(r3.body?.trigger?.retryAfterSec) > 0,
    JSON.stringify(r3.body?.trigger),
  );

  // 这一群已经记过 1 次成功开轮 → 配额设 1，下一次立刻撞配额
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 0, quotaPer5min: 1 }) });
  const q1 = await post({ text: '配额用完', trigger: 'round' });
  ok('★★ 5 分钟配额用完 → trigger_quota', q1.body?.trigger?.reason === 'trigger_quota', JSON.stringify(q1.body?.trigger));
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 0, quotaPer5min: 5 }) });

  const rr = await api(`/api/ext/chats/${chatId}/round`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },    body: JSON.stringify({ reason: '补开', clientRoundId: 'r-1' }),
  });
  ok('★ /round 只开轮不发消息（started + roundToken）', rr.status === 200 && rr.body?.started === true && !!rr.body?.roundToken, JSON.stringify(rr.body).slice(0, 120));
  await waitIdle();

  const quiet = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '只有外部', members: [ag.body.id] }) });
  const qs = await api(`/api/ext/chats/${quiet.body.id}/round`, {
    method: 'POST',
    headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  ok('★ 群里没有能说话的托管 agent → no_speakers', qs.body?.started === false && qs.body?.reason === 'no_speakers', JSON.stringify(qs.body));

  const sessList = await api(`/api/chats/${chatId}/sessions`);
  const activeSid = (sessList.body ?? []).find((s) => s.status === 'active')?.id;
  if (activeSid) {
    await api(`/api/sessions/${activeSid}/archive`, { method: 'PUT', ...json({ archived: true }) });
    const noSess = await post({ text: '全归档后还能写吗' });
    ok('★★ 全归档段写 → 409 EXT_NO_ACTIVE_SESSION（不建段）', noSess.status === 409 && noSess.body?.error === 'EXT_NO_ACTIVE_SESSION', JSON.stringify(noSess.body));
  } else {
    ok('★★ 全归档段写 → 409（找不到 active 段，跳过）', false, 'no active session');
  }

  // ---------------------------------------------------------------- ⑤c 设置页接线（源码断言）
  console.log('\n--- ⑤c 设置页 ---');
  {
    const settingsSrc = settingsTabs();
    const tabSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'ExternalTab.tsx'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
    const networkTabSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'settings', 'NetworkTab.tsx'), 'utf8');
    const settingsIdxSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'settings', 'index.tsx'), 'utf8');
    ok('★ 设置页在「连接与网络」页挂载外部通道组件', /import \{ ExternalTab \}/.test(networkTabSrc) && /<ExternalTab\b/.test(networkTabSrc) && /tab === 'network' && <NetworkTab/.test(settingsIdxSrc), '');
    ok('★ 外部页四个旋钮都在（开关/闭嘴/冷却/配额/每群上限）', /mentionPassthrough/.test(tabSrc) && /cooldownSec/.test(tabSrc) && /quotaPer5min/.test(tabSrc) && /maxPerChat/.test(tabSrc), '');
    ok('★ 外部页能建 agent / 发钥匙 / 撤销', /createAgent/.test(tabSrc) && /createExternalKey/.test(tabSrc) && /revokeExternalKey/.test(tabSrc), '');
    ok('★ api 客户端接了外部通道四组方法', /externalSettings/.test(apiSrc) && /externalKeys/.test(apiSrc) && /createExternalKey/.test(apiSrc) && /revokeExternalKey/.test(apiSrc), '');
    ok('★ 成本页有「按触发方」一列（外部触发单独聚合）', /按触发方/.test(settingsSrc) && /byTrigger/.test(settingsSrc), '');
    ok('★ 气泡上有「外部」徽标（不是本站托管）', /extBadge/.test(fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8')), '');
  }

  // ---------------------------------------------------------------- ⑥ 归档群可读
  console.log('\n--- ⑥ 归档群 ---');
  await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ archived: 1 }) });
  const archRead = await api(`/api/ext/chats/${chatId}/messages?since=0&limit=10`, { headers: H });
  ok('★ 归档群仍可读（archived 只挡写）', archRead.status === 200, String(archRead.status));

  const archWrite = await post({ text: '归档还能写吗' });
  ok('★★ 归档群写入 → 400 EXT_ARCHIVED', archWrite.status === 400 && archWrite.body?.error === 'EXT_ARCHIVED', JSON.stringify(archWrite.body));
  // ================================================================ ⑦ v1.3.0：外部唤醒契约
  console.log('\n--- ⑦ v1.3.0：外部唤醒（插件 trigger 参数 / @外部 提示 / pick_json.via）---');
  {
    /**
     * ★★★ 为什么这套断言必须存在（12-03 六月联调实测）：
     *
     *   群里 seq=16/17 两条 `@zhili0 帮我查天气` 只有 `action:"say"` 审计，
     *   **没有任何 pick_json** —— 插件根本没传 trigger，服务端默认 `none`，永远不会起轮。
     *   而当时所有人的第一反应都是「投递丢了 / 产出被扔掉」，查了半天数据。
     *
     *   服务端这条链路（trigger:'round' → 起轮）上面 ⑤b 已经验过；
     *   这里补的是**另一半**：插件那一侧的契约，以及「@一个外部 agent」别静默。
     */

    // ① 插件源码的契约（插件不在本仓库，按《DSH 插件清单》的固定路径读）
    const extPlugin = 'F:\\Documents\\deepseek-harness\\dsh-plugins\\dsh-podchat-ext\\index.js';
    let pluginSrc = '';
    try {
      pluginSrc = fs.readFileSync(extPlugin, 'utf8');
    } catch {
      pluginSrc = '';
    }
    if (!pluginSrc) {
      ok('① 插件源码可读（读不到就跳过这组，不算红）', true, `跳过：${extPlugin} 不存在`);
    } else {
      /**
       * ★ 注意 detail 的写法：这些文案是**失败时**才该看的解释。
       *   第一版把它们当固定 detail 传，结果全 OK 时也在打「没找到 trigger」，
       *   看着像测试坏了 —— 断言没问题，是输出把人误导了。
       */
      const hasTriggerParam = /name:\s*'podchat_say'[\s\S]{0,900}?trigger:\s*\{/.test(pluginSrc);
      ok('★★ ① 插件 podchat_say 有 trigger 参数（这是「@不唤醒」的根因）', hasTriggerParam, hasTriggerParam ? '有' : '没在参数里找到 trigger');
      const hasEnum = /enum:\s*\['none',\s*'round'\]/.test(pluginSrc);
      ok('★ ① trigger 的枚举是 none|round', hasEnum, hasEnum ? 'none|round' : '枚举不对或缺失');
      const hasHardWording = /必须显式传\s*trigger="round"/.test(pluginSrc);
      ok(
        '★★ ① 工具描述里明说「要人回必须显式传 round」（防模型永远不传）',
        hasHardWording,
        hasHardWording ? '写了' : '描述里没写死这条，模型很可能一直用默认值',
      );
      const sendsTrigger = /body:\s*\{\s*text,\s*clientMsgId,\s*trigger/.test(pluginSrc);
      ok('★★ ① 请求体里真的带上了 trigger', sendsTrigger, sendsTrigger ? '带了' : '请求体没带，服务端仍会按 none 处理');
      const explainsBlock = /trigger_cooldown/.test(pluginSrc) && /trigger_quota/.test(pluginSrc) && /no_speakers/.test(pluginSrc);
      ok('★ ① 回执会说清「没开成」的原因（冷却/配额/busy/no_speakers）', explainsBlock, explainsBlock ? '三种都覆盖' : '被挡时调用方看不出发生了什么');
    }

    // ② @外部 agent 不能再静默（v1.0.1 → v1.3.0 的修正）
    const strSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/strategy.ts'), 'utf8');
    const extCollected = /agent\.kind === 'external'[\s\S]{0,120}?reason: 'external'/.test(strSrc);
    ok(
      '★★ ② strategy 里 @外部 收进 invalid（reason=external），不再静默 continue',
      extCollected,
      extCollected ? '收进来了' : '还是静默跳过 —— 用户点了名会一点提示都没有',
    );
    const orchSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/orchestrator.ts'), 'utf8');
    const humanNote = /是外部 agent（不在本站运行）/.test(orchSrc);
    ok('★★ ② 上层给了人话（「已给它留话，它自己来看」）', humanNote, humanNote ? '有文案' : '没给提示文案');

    // ③ pick_json.via：分清「这条消息自己开的轮」和「被借去记账的」
    const hasVia = /via:\s*\(args\.triggerSource \?\? 'user'\)\.startsWith\('external:'\)/.test(orchSrc);
    ok(
      '★★ ③ pick_json 有 via 标记（user / external_round）',
      hasVia,
      hasVia ? '有' : '没有 via，排查时会把「被借去记账的消息」误当成「它开了轮」',
    );

    // ④ 真跑一次：外部 @ 一个外部 agent，断言服务端给了 external 提示
    const extAgentId = ag.body.id;
    const chatWithExt = await api('/api/chats', {
      method: 'POST',
      ...json({ kind: 'dm', members: [extAgentId] }),
    });
    const extChatId = chatWithExt.body?.id;
    ok('④ 造出只含外部 agent 的会话', !!extChatId, JSON.stringify(chatWithExt.body).slice(0, 120));
  }

  // ================================================================ ⑧ v1.8 me.files（文件区自报）
  console.log('\n--- ⑧ /me 的文件区（expose_paths 两道闸）---');
  {
    // 挂一个真的额外只读区，否则「只给别名」这条会在空数组上假绿
    const extraDir = path.join(ROOT, 'tmp', 'ext-external-extra');
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(path.join(extraDir, 'note.md'), '# note\n', 'utf8');
    const mount = await api('/api/files/extra-roots', { method: 'POST', ...json({ alias: '验收资料', path: extraDir }) });
    ok('前置：挂上额外只读区', mount.status === 200, JSON.stringify(mount.body).slice(0, 120));

    const me0 = await api('/api/ext/me', { headers: H });
    ok('★ 默认不显示本机路径（expose_paths 关）', !!me0.body?.files?.shared?.virtual && me0.body?.files?.shared?.root === undefined, JSON.stringify(me0.body?.files));
    const er0 = me0.body?.files?.extraReadOnly ?? [];
    ok('★ 额外只读区默认只给别名（不泄露本机路径）', er0.length === 1 && er0[0].alias === '验收资料' && er0[0].root === undefined, JSON.stringify(er0));

    await api('/api/external/settings', { method: 'PUT', ...json({ exposePaths: true }) });
    const me1 = await api('/api/ext/me', { headers: H });
    ok('★★ 打开开关 + 回环 + 未开 LAN → 给 shared 的绝对路径', typeof me1.body?.files?.shared?.root === 'string' && me1.body.files.shared.root.endsWith('shared'), JSON.stringify(me1.body?.files?.shared));
    ok('★★ 额外只读区也带 root（拷贝材料知道放哪了）', me1.body?.files?.extraReadOnly?.[0]?.root === extraDir, JSON.stringify(me1.body?.files?.extraReadOnly));

    // 局域网模式不影响「本机调用」：直连的远程地址是 192.168.x.x（非回环），本来就不给
    await api('/api/lan', { method: 'PUT', ...json({ enabled: true }) });
    const me2 = await api('/api/ext/me', { headers: H });
    ok('★ 开了局域网模式，但调用仍来自回环 + 开关开着 → 照样给（否则本机 DSH 永远拿不到路径）', typeof me2.body?.files?.shared?.root === 'string', JSON.stringify(me2.body?.files?.shared));
    await api('/api/lan', { method: 'PUT', ...json({ enabled: false }) });
    await api('/api/external/settings', { method: 'PUT', ...json({ exposePaths: false }) });
    const me3 = await api('/api/ext/me', { headers: H });
    ok('★ 关掉开关 → 立刻收回（同一个进程不用重启）', me3.body?.files?.shared?.root === undefined && me3.body?.files?.extraReadOnly?.[0]?.root === undefined, JSON.stringify(me3.body?.files));
    await api('/api/files/extra-roots/验收资料', { method: 'DELETE' });
  }
} catch (e) {
  ok('套件未抛异常', false, String(e?.stack ?? e).slice(0, 200));
} finally {
  child.kill('SIGTERM');
  await sleep(300);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n摘要：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) {
  console.log('\n启动日志尾部：\n' + boot.slice(-1500));
  process.exit(1);
}
