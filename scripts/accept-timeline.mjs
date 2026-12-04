// 会话段（session）时间线验收 —— 「点新会话到底有没有打开新会话」
//
// 这一套是被用户实测打出来的：
//   点「新会话」→ 后端确实多建了一段（sessions 7 → 8），**但屏幕上一模一样**。
//   根因不在后端：`GET /api/chats/:id/messages?session=<id>` 早就支持，
//   是前端 `loadMessages()` 从来没传过 session，也没拉 sessions 列表 ——
//   于是前端根本不知道「有分段这回事」。
//
// 所以这套验两件事：
//   A. 纯函数（apps/web/src/lib/timeline.ts）：分段、过滤、空段、排序、口径
//   B. 服务端契约：按 session 拉取、新建/分叉广播、段元数据能读到
//
// 断言都写在「用户会看到什么」上，不写在「库里存了什么」上（v0.6.1 的教训）。
//
// 用法：node scripts/accept-timeline.mjs   （要 tsx，因为直接 import 前端 .ts）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { activeSessionIdOf, assembleView, buildTimeline, filterSessionId, resolveAutoFilter } from '../apps/web/src/lib/timeline.ts';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'timeline-data');
const PORT = 14617;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function waitReady(timeout = 30000) {
  return waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, timeout);
}

/** 合成一条消息（纯函数部分用，不碰库） */
function msg(id, sessionId, seq, text = `第 ${seq} 条`) {
  return {
    id,
    chatId: 'c1',
    sessionId,
    seq,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    status: 'done',
    attemptIdx: 0,
    roundToken: null,
    body: { text },
    usage: null,
    createdAt: 1795000000000 + seq * 1000,
    deleted: 0,
  };
}

function sess(id, title, startedAt, status = 'active', forked_from = null) {
  return { id, title, status, started_at: startedAt, ended_at: null, summary: null, summary_until_seq: null, forked_from };
}

// ---------------------------------------------------------------- A. 纯函数

function testPure() {
  console.log('\n--- A. 时间线装配（纯函数：这就是「用户看到什么」）---');

  const s1 = sess('s1', '11-19 新会话', 1000, 'archived');
  const s2 = sess('s2', '11-20 新会话', 5000, 'active');
  const msgs = [msg('m1', 's1', 1), msg('m2', 's1', 2), msg('m3', 's2', 3), msg('m4', 's2', 4)];

  // ① 分段：以前前端只按「天」分组，压根没有段的概念 —— 这条以前必然红
  const segs = buildTimeline(msgs, [s1, s2]);
  ok(
    '★ ① 消息按 session 切成两段（以前前端压根不分组）',
    segs.length === 2 && segs[0].sessionId === 's1' && segs[1].sessionId === 's2',
    `segments=${segs.map((s) => `${s.sessionId}:${s.messages.length}`).join(', ')}`,
  );
  ok(
    '★ ① 每段的消息条数对得上（不是把所有消息摊平成一段）',
    segs[0].messages.length === 2 && segs[1].messages.length === 2,
    `${segs.map((s) => s.messages.length).join('/')}`,
  );

  // ② 「当前时间线」口径 = 最新开始的 active（后端 activeSession() 同一口径）
  ok('★ ② active 段 = 最新开始的 active（和后端 activeSession 一个口径）', segs[1].active === true && segs[0].active === false, `s2.active=${segs[1].active}`);
  ok('② activeSessionIdOf 取最新 active', activeSessionIdOf([s1, s2]) === 's2', `${activeSessionIdOf([s1, s2])}`);
  ok('★ ② 两个 active 时取更晚的那个（分叉会让多 active 并存）', activeSessionIdOf([s1, s2, sess('s3', '分叉', 9000)]) === 's3', '');
  ok('② 没有 active 返回 null（不瞎猜）', activeSessionIdOf([s1]) === null, '');

  // ③ 过滤：顶部切换器选某一段
  const only = assembleView({ messages: msgs, sessions: [s1, s2], filter: { sessionId: 's1' } });
  ok(
    '★ ③ 选中某一段 → 只剩那一段的消息（切换器靠这个）',
    only.segments.length === 1 && only.total === 2 && only.filtered,
    `segments=${only.segments.length} total=${only.total}`,
  );
  const all = assembleView({ messages: msgs, sessions: [s1, s2], filter: 'all' });
  ok('③ 不选 = 全部（段间画分隔线）', all.segments.length === 2 && all.total === 4 && !all.filtered, `total=${all.total}`);

  // ④ 空段：刚点完「新会话」还没说话，屏幕上得看见「这一段还没有消息」
  const emptyActive = sess('s9', '11-20 新会话', 9900, 'active');
  const withEmpty = buildTimeline(msgs, [s1, s2, emptyActive]);
  const tail = withEmpty[withEmpty.length - 1];
  ok(
    '★ ④ 刚建的空 active 段要出现在末尾（不然「新会话」看着像没反应）',
    tail?.sessionId === 's9' && tail.messages.length === 0 && tail.active,
    `末尾段=${tail?.sessionId} 条数=${tail?.messages.length}`,
  );
  // 阴性：空的历史段不画（只占屏幕，没有任何信息）
  const emptyOld = sess('s0', '很久以前', 10, 'archived');
  const noGhost = buildTimeline(msgs, [emptyOld, s1, s2]);
  ok('④ 阴性：空的已归档段不出现（不画空壳）', !noGhost.some((s) => s.sessionId === 's0'), `段数=${noGhost.length}`);

  // ⑤ 排序：按段内首条消息的 seq，不是按 session.started_at
  //    分叉会让时间交叉：先聊的那段 seq 小，就排在前面
  const forked = sess('sf', '↘ 从 s1 岔出', 2000, 'active', 's1@2');
  const crossMsgs = [msg('a1', 's1', 1), msg('b1', 'sf', 5), msg('c1', 's2', 9)];
  const cross = buildTimeline(crossMsgs, [s1, forked, s2]);
  ok(
    '★ ⑤ 段的顺序按「段内首条消息的 seq」（分叉交叉时也不乱）',
    cross.map((s) => s.sessionId).join(',') === 's1,sf,s2',
    `顺序=${cross.map((s) => s.sessionId).join(',')}（按 started_at 排会得出 s1,sf,s2 之外的顺序）`,
  );
  ok('⑤ 分叉段能标出「从哪儿岔的」', cross[1].forkedFrom === 's1@2', `forkedFrom=${cross[1].forkedFrom}`);

  // ⑥ 缺元数据的 session：不许假装正常
  const orphan = buildTimeline([msg('z1', 'ghost-session', 1)], [s1]);
  ok(
    '★ ⑥ 消息引用了不存在的 session → 标 unknown（不静默吞掉）',
    orphan.length === 1 && orphan[0].known === false,
    `known=${orphan[0].known} title=${orphan[0].title}`,
  );

  // ⑦ 阴性对照：一段都没有时不许崩，也不许凭空造段
  //    ★ 注意口径：空消息 + 有 active 时，**要**出那一个空段（刚点完「新会话」就是这形态）；
  //      只有「空消息 + 全是已归档段」才该是 0 段。
  ok(
    '⑦ 阴性：空消息 + 全是已归档段 → 0 段（不凭空造）',
    buildTimeline([], [s1, sess('s0', '老的', 100, 'archived')]).length === 0,
    `段数=${buildTimeline([], [s1, sess('s0', '老的', 100, 'archived')]).length}`,
  );
  ok('⑦ 阴性：空消息 + 有 active → 只出那一个空段', buildTimeline([], [s2]).length === 1, '');

  // ================================================================
  // ⑧ ★★ v0.21.11：会话段过滤器改成三态（六月：默认显示最新会话）
  //
  //   以前 `sessionFilter` 是 `string | null`，`null` 同时表示两件相反的事：
  //     「刚进 chat 还没选」 → 该自动落到最新段；
  //     「用户自己点了全部」 → 必须保持，不能再被自动改。
  //   压在一个值里必然有一边坏。改成 `'auto' | 'all' | {sessionId}`。
  // ================================================================
  console.log('\n--- ⑧ v0.21.11 三态过滤器（默认最新段）---');

  ok('filterSessionId(null) = 全部（null 当全部，老调用点不用改）', filterSessionId(null) === null, '');
  ok("filterSessionId('auto') = 全部（还没解析时按全部渲染，不凭空造段）", filterSessionId('auto') === null, '');
  ok("filterSessionId('all') = 全部", filterSessionId('all') === null, '');
  ok('filterSessionId({sessionId}) = 那一段', filterSessionId({ sessionId: 's1' }) === 's1', '');

  ok('★★ resolveAutoFilter：有 active → 最新那段', JSON.stringify(resolveAutoFilter([s1, s2])) === JSON.stringify({ sessionId: 's2' }), JSON.stringify(resolveAutoFilter([s1, s2])));
  ok('★ 没有 active → 退化成 all（不是 null，也不是挑一个归档段）', resolveAutoFilter([sess('old', '老的', 1, 'archived')]) === 'all', '');
  ok('★ 空列表 → all', resolveAutoFilter([]) === 'all', '');
  ok('★ 两个 active 取更晚的那个（分叉同口径）', JSON.stringify(resolveAutoFilter([s1, s2, sess('s3', '分叉', 9000)])) === JSON.stringify({ sessionId: 's3' }), '');

  const vAuto = assembleView({ messages: msgs, sessions: [s1, s2], filter: 'auto' });
  ok("assembleView(filter='auto') 尚未解析 → 全部（不会丢了旧段）", vAuto.segments.length === 2, `${vAuto.segments.length} 段`);
  const vAll = assembleView({ messages: msgs, sessions: [s1, s2], filter: 'all' });
  ok("★ assembleView(filter='all') → 全部（用户明确点的「全部」不能被当成「还没选」）", vAll.segments.length === 2 && !vAll.filtered, `${vAll.segments.length} 段`);
  const vOne = assembleView({ messages: msgs, sessions: [s1, s2], filter: resolveAutoFilter([s1, s2]) });
  ok('★★ assembleView(解出来的最新段) → 只剩最新那段（这就是「默认显示最新会话」）', vOne.segments.length === 1 && vOne.segments[0].sessionId === 's2' && vOne.filtered, `${vOne.segments.map((x) => x.sessionId).join(',')}`);
}

// ---------------------------------------------------------------- B. 服务端契约

async function testServer() {
  console.log('\n--- B. 服务端契约（按段拉取 / 广播 / 段元数据）---');
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '时间线', handle: uniqueHandle('tl'), persona: '短答。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, cooldown_max: 0 } }),
  });
  const chatId = chat.body.id;
  ok('建 chat', chat.status === 200 && !!chatId, chatId ?? '');

  const firstSessions = await api(`/api/chats/${chatId}/sessions`);
  const firstId = firstSessions.body?.[0]?.id;
  ok('新 chat 自带一段 active', firstSessions.body?.length === 1 && firstSessions.body[0].status === 'active', `sessions=${firstSessions.body?.length}`);

  // 发两条（mock 会自动回，走完整轮次）
  for (let i = 1; i <= 2; i++) {
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: `第 ${i} 轮回答。` }) });
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `第一段第 ${i} 句` }) });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 20000);
  }
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

  // ★ 新会话之后必须**再聊一句**，否则「全量 vs 单段」在数学上必然相等（新段还没消息）。
  //   这是最容易写歪的一条断言：不补这一轮，它只能验出「分组没删消息」，验不出「分组真的在分」。

  // WS 监听：新建会话应该广播 session_changed（以前什么都不发）
  const events = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
    setTimeout(res, 4000);
  });
  ws.on('message', (raw) => {
    try {
      const ev = JSON.parse(String(raw));
      if (ev.t === 'session_changed') events.push(ev);
    } catch {
      /* 忽略非 JSON */
    }
  });
  await sleep(300);

  const made = await api(`/api/chats/${chatId}/sessions`, { method: 'POST', body: '{}' });
  const newId = made.body?.session?.id;
  ok('新会话创建成功', made.status === 200 && !!newId, newId ?? '');

  const gotEvt = await waitFor(() => (events.length ? events[0] : null), 4000);
  ok(
    '★ 新建会话会广播 session_changed（以前别的标签页/切换器不知道该重拉）',
    !!gotEvt && gotEvt.chatId === chatId && gotEvt.sessionId === newId && gotEvt.action === 'created',
    gotEvt ? JSON.stringify(gotEvt) : '没收到广播',
  );

  const afterSessions = await api(`/api/chats/${chatId}/sessions`);
  ok('sessions 列表里能看到新段（status=active）', (afterSessions.body ?? []).some((s) => s.id === newId && s.status === 'active'), ``);
  const oldStillThere = (afterSessions.body ?? []).find((s) => s.id === firstId);
  ok('旧段被归档（新会话的语义：该 chat 下所有 active 归档）', oldStillThere?.status === 'archived', `旧段=${oldStillThere?.status}`);
  ok('段元数据带了 forked_from 字段（哪怕是 null）', oldStillThere !== undefined && 'forked_from' in oldStillThere, '');

  // 按段拉取：这就是前端该用的那个参数
  const allMsgs = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
  const oldMsgs = (await api(`/api/chats/${chatId}/messages?limit=200&read=0&session=${firstId}`)).body.messages ?? [];
  const newMsgs = (await api(`/api/chats/${chatId}/messages?limit=200&read=0&session=${newId}`)).body.messages ?? [];
  ok(
    '★ 按 session 过滤拿得到旧段的消息（前端一直没传过这个参数）',
    oldMsgs.length > 0 && oldMsgs.every((m) => m.sessionId === firstId),
    `旧段 ${oldMsgs.length} 条 / 全量 ${allMsgs.length} 条`,
  );
  ok('★ 新段是空的（点完新会话，这一段本来就没有消息）', newMsgs.length === 0, `新段 ${newMsgs.length} 条`);

  // ★ 关键：在新段里说一句，再验「全量 ≠ 单段」。
  //   不在新段里说话时 allMsgs === oldMsgs 是**数学上正确**的（新段本来就没消息），
  //   拿它当断言会变成「验了个恒等式」。补这一轮之后，「分组真的在分」才验得出来。
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '新会话第一轮的回答。' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '新会话里说的第一句' }) });
  await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
  }, 20000);
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

  const allMsgs2 = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
  const oldMsgs2 = (await api(`/api/chats/${chatId}/messages?limit=200&read=0&session=${firstId}`)).body.messages ?? [];
  const newMsgs2 = (await api(`/api/chats/${chatId}/messages?limit=200&read=0&session=${newId}`)).body.messages ?? [];
  ok('★ 新段真的收到了消息（前置条件：不满足这条，下面那条是恒等式）', newMsgs2.length > 0, `新段 ${newMsgs2.length} 条`);
  ok(
    '★ 全量 ≠ 单段，且两段加起来 = 全量（分组真的在分，不是只画了条线）',
    allMsgs2.length > oldMsgs2.length && oldMsgs2.length + newMsgs2.length === allMsgs2.length,
    `全量 ${allMsgs2.length} = 旧段 ${oldMsgs2.length} + 新段 ${newMsgs2.length}`,
  );

  // 用真实数据跑一遍纯函数：模拟「点完新会话 + 说了一句，前端渲染成什么样」
  const view = assembleView({ messages: allMsgs2, sessions: afterSessions.body ?? [] });
  const lastSeg = view.segments[view.segments.length - 1];
  ok(
    '★ 端到端：时间线末尾是「新的 active 段」，且能看见里面的消息',
    lastSeg?.sessionId === newId && lastSeg.active && lastSeg.messages.length > 0,
    `末尾段=${lastSeg?.sessionId} 条数=${lastSeg?.messages.length} 总段数=${view.segments.length}`,
  );
  ok(
    '端到端：旧段消息仍在（往上滚还能看到，不是被删了）',
    view.segments.some((s) => s.sessionId === firstId && s.messages.length > 0),
    `旧段条数=${view.segments.find((s) => s.sessionId === firstId)?.messages.length ?? 0}`,
  );

  // 分叉也要广播 + 也要能被时间线识别
  const anyText = allMsgs2.find((m) => m.kind === 'text');
  const fk = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: anyText.seq }) });
  ok('分叉成功', fk.status === 200 && !!fk.body?.session?.id, fk.body?.session?.id ?? '');
  const forkEvt = await waitFor(() => events.find((e) => e.action === 'forked') ?? null, 4000);
  ok('★ 分叉也广播 session_changed(action=forked)', !!forkEvt && forkEvt.sessionId === fk.body.session.id, forkEvt ? JSON.stringify(forkEvt) : '没收到广播');

  const afterFork = await api(`/api/chats/${chatId}/sessions`);
  const forkSeg = (afterFork.body ?? []).find((s) => s.id === fk.body.session.id);
  ok(
    '分叉段的 forked_from 能在 sessions 里读到（时间线靠它标「↘ 分叉」）',
    typeof forkSeg?.forked_from === 'string' && forkSeg.forked_from.includes('@'),
    `forked_from=${forkSeg?.forked_from}`,
  );

  ws.close();
  await sleep(200);
}

// ---------------------------------------------------------------- C. 前端接线

/**
 * ★★ v0.21.11 接线断言：三态只是「能算对」，还得**真的接上**。
 *   以前的教训（v0.21.4 撤回）：后端修了、界面没接 = 用户用不到，而且测试全绿。
 */
function testWiring() {
  console.log('\n--- C. 前端接线（三态真的接上了才算数）---');
  const storeSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'store.ts'), 'utf8');
  const barSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'SessionBar.tsx'), 'utf8');
  const listSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageList.tsx'), 'utf8');

  ok(
    "★ selectChat 进会话时置 'auto'（不是 null、也不是当场算）",
    /sessionFilter: 'auto'/.test(storeSrc),
    '',
  );
  ok(
    '★★ loadMessages 拉到 sessions 后消费 auto（这里才是「默认显示最新会话」的落点）',
    /sessionFilter === 'auto'[\s\S]{0,120}resolveAutoFilter\(sessions\)/.test(storeSrc),
    '',
  );
  ok(
    '★ 消费前先确认「还是当前那个 chat」（快切 A→B 时 A 的响应不能改 B 的过滤器）',
    /**
     * ★ v0.21.18：判据从「stillCurrent 只护过滤器」收紧成「不是当前 chat 就整段丢弃」——
     *   以前 messages/sessions 是无条件写的，A 的响应晚回来会把 B 的列表覆盖成 A 的。
     *   这里只认新形状；老形状（只护 filter）本来就该红。
     */
    /if \(s\.activeChatId !== chatId\) return \{\};[\s\S]{0,240}resolveAutoFilter\(sessions\)/.test(storeSrc),
    '',
  );
  ok(
    '★ 消费完就换成具体 id / all（auto 不许一直挂着，否则 WS 推送时说不清算不算偷改）',
    /nextFilter: SessionFilter =/.test(storeSrc),
    '',
  );
  ok(
    '★★ 用户点「全部」→ 记成 all（null 走 setSessionFilter 会被映射成 all，不会被自动弹回）',
    /sessionFilter: sessionId \? \{ sessionId \} : 'all'/.test(storeSrc),
    '',
  );
  ok(
    '★★ newSession 之后切到新段 id（不是 null —— 全部视图会把历史全摊在上面）',
    /newSession\(\)[\s\S]{0,700}sessionFilter: \{ sessionId: r\.session\.id \}/.test(storeSrc),
    '',
  );
  ok(
    '★★ fork 之后同样切到新段 id',
    /async fork\(msgId\)[\s\S]{0,700}sessionFilter: \{ sessionId: r\.session\.id \}/.test(storeSrc),
    '',
  );
  ok('★ 源码里不再有 `sessionFilter: null`（三态之后 null 不是合法取值）', !/sessionFilter: null/.test(storeSrc), '');
  ok('★ SessionBar 用 filterSessionId 把三态还原成「选中哪段」', /filterSessionId\(/.test(barSrc), '');
  ok('★ MessageList 把三态原样交给 assembleView（不在组件里各解一遍）', /assembleView\(\{ messages, sessions, filter: sessionFilter \}\)/.test(listSrc), '');
}

// ---------------------------------------------------------------- 主流程

async function main() {
  console.log('\n=== 会话段时间线验收：点新会话到底有没有「打开」新会话 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  // 纯函数部分不需要服务，先跑（快，且失败时的信息最直接）
  testPure();
  testWiring();

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0', PODCHAT_MOCK_DELAY_MS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitReady()));
  try {
    await testServer();
  } catch (e) {
    ok('服务端契约段跑完（没抛异常）', false, String(e));
  }

  child.kill('SIGTERM');
  await sleep(400);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
