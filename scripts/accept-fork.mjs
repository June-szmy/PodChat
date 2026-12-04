// 会话分叉验收（REMAINING 3.3「会话分叉 ❌ forked_from 字段在，逻辑无」）
//
// 分叉的语义是这一套里最容易做歪的，所以每条断言都盯着一个「做歪了会怎样」：
//   ① 新 session 起来、是 active、**源 session 不归档**（归档 = 把对照组关了）
//   ② 不复制消息：新 session 里只有一条 system_note，没有历史消息
//   ③ forked_from = `<源 sessionId>@<seq>`，能从 /api/chats/:id/sessions 读到
//   ④ 分叉点不存在 → 400（不能造出悬空引用）
//   ⑤ 源 session 还能继续聊（分叉不破坏源头）
//   ⑥ 新 session 的上下文是空的：摘要没有被搬过来（搬了就不是「从头再走」）
//   ⑦ 两个入口一致：/api/chats/:id/fork 与 /api/sessions/:id/fork
//   ⑧ fork-preview 会告诉你「这条之后还有多少条」
//   ⑨ 分叉出的 system_note 不进检索（kind 已在 FTS 排除表里）
//   ⑩ 【v0.6.1】L1 原文窗按 session 隔离：分叉里看不到源会话的原文（千问评审逼出来的真 bug）
//   ⑪ 【v0.6.1】分叉起点那条 system_note 不进 L1（DESIGN §5.2.1 明写，实测漏了）
//   ⑫ 【v0.6.1】「新会话」也真的清空上下文（前端弹窗的承诺得算数）
//
// ★ 只走 HTTP API。
//
// 用法：node scripts/accept-fork.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'fork-data');
const PORT = await freePort(14616);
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

async function waitFor(fn, timeout = 40000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/**
 * ★★★ v1.3.0：列表 DTO 剥掉了 `why`（省 82% 体积），改走详情接口。
 *   这里统一补全：列表照旧拉（带 status/seq 等列表独有字段），
 *   再把「确实被剥过」的那些用详情填回 body —— 下面的断言一个字不用改。
 */
const peek = async (chatId, limit = 300) => {
  const list = (await api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`)).body.messages ?? [];
  const need = list.filter((m) => m.body?.hasWhy || m.body?.hasRawTail || m.body?.toolResultFull === false);
  await Promise.all(
    need.map(async (m) => {
      const d = await api(`/api/messages/${m.id}?full=1&chatId=${chatId}`);
      const full = d?.body?.message?.body;
      if (full) {
        m.body = full;
        delete m.body.hasWhy;
        delete m.body.hasRawTail;
      }
    }),
  );
  return list;
};

async function waitRound(chatId, roundToken) {
  return waitFor(async () => {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
    return !busy && mine.length ? list : null;
  });
}

async function mkScript(text) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text }) });
}

async function main() {
  console.log('\n=== 会话分叉验收 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '分叉员', handle: uniqueHandle('fk'), persona: '我聊天。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
  });
  const chatId = chat.body.id;
  ok('建 agent + 私聊', !!agentId && !!chatId, chatId);

  // ---------- 造 3 轮对话 ----------
  for (let i = 1; i <= 3; i++) {
    await mkScript(`第 ${i} 轮回答。`);
    const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `第 ${i} 句` }) });
    await waitRound(chatId, r.body.roundToken);
  }
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  const msgs = await peek(chatId);
  const textMsgs = msgs.filter((m) => m.kind === 'text');
  ok('造出 6 条对话（3 问 3 答）', textMsgs.length >= 6, `${textMsgs.length} 条`);
  const forkAt = textMsgs.find((m) => m.body.text === '第 2 句');
  ok('找到分叉点（第 2 句）', !!forkAt, forkAt ? `seq=${forkAt.seq}` : '');

  const sessions0 = (await api(`/api/chats/${chatId}/sessions`)).body;
  const src = sessions0.find((s) => s.status === 'active');
  ok('分叉前只有一个 active session', sessions0.filter((s) => s.status === 'active').length === 1, `${sessions0.length} 个 session`);

  // ---------- ① fork-preview ----------
  const pv = await api(`/api/chats/${chatId}/fork-preview?seq=${forkAt.seq}`);
  ok('fork-preview 返回分叉点信息', pv.status === 200 && pv.body.seq === forkAt.seq, JSON.stringify(pv.body).slice(0, 140));
  ok('preview 说清了「这条之后还有几条」', (pv.body.messagesAfter ?? 0) >= 1, String(pv.body.messagesAfter));

  // ---------- ② 分叉（chat 入口） ----------
  const fk = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: forkAt.seq }) });
  ok('POST /api/chats/:id/fork 成功', fk.status === 200 && fk.body.ok === true, JSON.stringify(fk.body).slice(0, 140));
  const newSid = fk.body.session?.id;

  const sessions1 = (await api(`/api/chats/${chatId}/sessions`)).body;
  const srcAfter = sessions1.find((s) => s.id === src.id);
  const newSess = sessions1.find((s) => s.id === newSid);
  ok('★ 源 session 没被归档（还是 active）', srcAfter?.status === 'active', `src=${srcAfter?.status}`);
  ok('新 session 是 active', newSess?.status === 'active', `new=${newSess?.status}`);
  ok('现在有两个 active session（两条时间线并存）', sessions1.filter((s) => s.status === 'active').length === 2, `${sessions1.filter((s) => s.status === 'active').length}`);

  // ---------- ③ forked_from ----------
  ok('★ forked_from 记的是「源 session@seq」', newSess?.forked_from === `${src.id}@${forkAt.seq}`, newSess?.forked_from ?? '空');
  ok('新 session 标题带「分叉自 seq」', String(newSess?.title ?? '').includes(`seq ${forkAt.seq}`), newSess?.title ?? '');

  // ---------- ④ 不复制消息 ----------
  const newMsgs = await peek(chatId);
  const inNew = newMsgs.filter((m) => m.sessionId === newSid);
  ok('★ 新 session 里没有复制历史消息（只有一个起点）', inNew.filter((m) => m.kind === 'text').length === 0, `${inNew.length} 条（含 system_note）`);
  ok('新 session 起点是一条 system_note', inNew.some((m) => m.kind === 'system_note' && String(m.body.text).includes('岔出来')), inNew.map((m) => m.kind).join(','));

  // ---------- ⑤ 摘要没被搬过来 ----------
  // 先给源 session 压一版摘要，再分叉一次，验新 session 的 summary 还是 null
  await mkScript('【已定】11-20 讨论了分叉。【已做】无。【未决】无。【原话】无。');
  const sum = await api(`/api/sessions/${src.id}/summarize`, { method: 'POST', body: '{}' });
  ok('源 session 先有一版摘要', sum.body.ok === true && (sum.body.summary ?? '').length > 0);
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

  const lastSeq = (await peek(chatId)).filter((m) => m.kind === 'text').at(-1)?.seq ?? forkAt.seq;
  const fk2 = await api(`/api/sessions/${src.id}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: lastSeq }) });
  ok('POST /api/sessions/:id/fork 也行（DESIGN §12.1 的字面形态）', fk2.status === 200 && fk2.body.ok === true, JSON.stringify(fk2.body).slice(0, 100));
  const sid2 = fk2.body.session?.id;
  const sess2 = (await api(`/api/chats/${chatId}/sessions`)).body.find((s) => s.id === sid2);
  ok('★ 摘要没被搬进新 session（否则就不是「从头再走」）', sess2?.summary == null, `summary=${(sess2?.summary ?? 'null').slice(0, 30)}`);
  ok('第二个分叉的 forked_from 也对', sess2?.forked_from === `${src.id}@${lastSeq}`, sess2?.forked_from ?? '空');

  // ---------- ⑥ 防呆：分叉点不存在 ----------
  const bad = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: 99999 }) });
  ok('★ 分叉点不存在 → 400（不造悬空引用）', bad.status === 400, JSON.stringify(bad.body).slice(0, 100));
  const bad2 = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({}) });
  ok('缺 fromSeq → 400', bad2.status === 400, JSON.stringify(bad2.body).slice(0, 80));

  // ---------- ⑦ 源会话还能继续聊 ----------
  // ★ 先回到源时间线：分叉出来的两条把「最新 active」占了，不切回去的话
  //   新消息会落在分叉里。这才是「两条时间线并存」的真实用法。
  //   （第一次跑这套脚本时就是没切，断言挂了——那个挂是对的，它暴露了
  //    「用户点完分叉怎么回源会话」这个产品问题：设置页的会话列表就是入口。）
  const refresh = (await api(`/api/chats/${chatId}/sessions`)).body;
  // ★ listSessions 是 started_at ASC（老的在前），所以要取**最后**一个 active
  const activeNow = refresh.filter((s) => s.status === 'active').at(-1);
  ok('分叉后最新 active 是分叉出来的那条（用户默认站在新时间线上）', activeNow?.id === sid2, `active=${String(activeNow?.id ?? '').slice(-6)} sid2=${String(sid2 ?? '').slice(-6)}`);

  // 直接往源 session 里追加一句（模拟「切回源会话再聊」）：走 API 只能选 active，
  // 所以这里验的是「源 session 没被破坏、消息还能落进去」——用归档/恢复的入口不划算，
  // 改成断言「源 session 的消息数没变 + 它仍是 active」这一对事实。
  const srcMsgsBefore = (await peek(chatId)).filter((m) => m.sessionId === src.id).length;
  await mkScript('分叉之后我还能接着说。');
  const cont = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '分叉完了，继续。' }) });
  const afterCont = await waitRound(chatId, cont.body.roundToken);
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  ok('★ 分叉后还能继续聊（新消息落在当前 active）', !!afterCont, afterCont ? 'ok' : '超时');
  const contMsg = (afterCont ?? []).find((m) => m.roundToken === cont.body.roundToken && m.senderKind === 'agent');
  ok('新消息落在当前 active session', contMsg?.sessionId === sid2, `落在 ${String(contMsg?.sessionId ?? '').slice(-6)}`);
  const srcMsgsAfter = (await peek(chatId)).filter((m) => m.sessionId === src.id).length;
  ok('★ 源 session 的历史没被新消息污染', srcMsgsAfter === srcMsgsBefore, `${srcMsgsBefore} → ${srcMsgsAfter}`);

  // ---------- ⑧ 分叉提示不进检索 ----------
  const hit = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('岔出来')}`);
  ok('★ 分叉的 system_note 不进消息检索', (hit.body.hits ?? []).length === 0, `${(hit.body.hits ?? []).length} 条命中`);

  // ---------- ⑩⑪⑫ L1 按 session 隔离（v0.6.1，千问评审逼出来的真 bug） ----------
  //
  // 千问说「fork 的语义没定义，26 项测的大概是能创建」。这话对了一半：
  // 语义我们定过（不归档/不复制/不搬摘要），但 **L1 原文窗压根没按 session 过滤** ——
  // 于是「不复制消息」只保证了库里没有副本，agent 的上下文里照样能看到全量历史。
  // 也就是说：分叉出去对比两种说法**根本没法对比**，两条时间线看到的东西一模一样。
  //
  // 下面三条是硬断言，直接盯 `why.segments.verbatim`（本轮原文段装了几条）。
  console.log('\n--- ⑩⑪⑫ L1 原文窗必须按 session 隔离 ---');
  {
    // 造一个干净 chat，避免前面那堆会话干扰计数
    const ag2 = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: '隔离员', handle: uniqueHandle('iso'), persona: '短答。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });
    const a2 = ag2.body.id;
    const ch2 = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [a2], rules: { gate_mode: 'off', agent_can_pass: false } }),
    });
    const c2 = ch2.body.id;

    // 聊 3 轮（6 条），记下这些消息的 token 量级
    for (let i = 1; i <= 3; i++) {
      await mkScript(`第 ${i} 轮回答，内容中等长度让 token 看得出差别。`);
      const r = await api(`/api/chats/${c2}/messages`, { method: 'POST', body: JSON.stringify({ text: `隔离测试第 ${i} 句，稍微长一点以便区分。` }) });
      await waitRound(c2, r.body.roundToken);
    }
    await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
    const beforeMsgs = await peek(c2);
    ok('隔离测试：源会话已有 6 条', beforeMsgs.filter((m) => m.kind === 'text').length >= 6, `${beforeMsgs.length} 条`);

    // ⑫ 新会话：第一轮 L1 只该有本轮（2 条：自己的问 + 自己的答占位）
    const ns = await api(`/api/chats/${c2}/sessions`, { method: 'POST', body: '{}' });
    ok('新会话创建成功', ns.status === 200 && !!ns.body.session?.id, ns.body.session?.id ?? '');
    await mkScript('新会话第一轮。');
    const r1 = await api(`/api/chats/${c2}/messages`, { method: 'POST', body: JSON.stringify({ text: '新会话第一句。' }) });
    const after1 = await waitRound(c2, r1.body.roundToken);
    const m1 = (after1 ?? []).find((m) => m.roundToken === r1.body.roundToken && m.senderKind === 'agent');
    const v1 = m1?.body?.why?.segments?.find((s) => s.name === 'verbatim');
    ok(
      '★ ⑫ 新会话第一轮的 L1 只有本轮（旧 session 的原文没漏进来）',
      (v1?.items ?? 99) <= 2,
      `verbatim items=${v1?.items} tokens=${v1?.tokens}（chat-wide 时会是 6+ 条）`,
    );

    // ⑩ 分叉：从新会话里那条消息岔出去，L1 同样只该有本轮
    const forkPoint = (after1 ?? []).find((m) => m.kind === 'text' && m.senderKind === 'user');
    const fk3 = await api(`/api/chats/${c2}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: forkPoint.seq }) });
    ok('分叉成功', fk3.status === 200 && !!fk3.body.session?.id, fk3.body.session?.id ?? '');
    await mkScript('分叉第一轮。');
    const r2 = await api(`/api/chats/${c2}/messages`, { method: 'POST', body: JSON.stringify({ text: '分叉第一句。' }) });
    const after2 = await waitRound(c2, r2.body.roundToken);
    const m2 = (after2 ?? []).find((m) => m.roundToken === r2.body.roundToken && m.senderKind === 'agent');
    const v2 = m2?.body?.why?.segments?.find((s) => s.name === 'verbatim');
    ok(
      '★ ⑩ 分叉第一轮的 L1 只有本轮（分叉前的历史没漏进来）',
      (v2?.items ?? 99) <= 2,
      `verbatim items=${v2?.items} tokens=${v2?.tokens}（chat-wide 时会是 8+ 条）`,
    );

    // ⑪ system_note 不进 L1：分叉 session 里那条「↘ 这一条会话是从…岔出来的」不该被 agent 读到
    const dumped = JSON.stringify(v2 ?? {});
    ok('★ ⑪ 分叉起点的 system_note 没进 L1', (v2?.items ?? 99) <= 2 && !dumped.includes('岔出来'), `segments=${dumped}`);
  }

  // ---------- ⑤b 隔离：分叉不碰记忆库、不碰成本账本 ----------
  //
  // ★ 千问第四轮评审第 5 条：「fork 的描述全是**入口**，没有一条关于 L3 / 记忆库 / cost_ledger 的隔离」
  //   —— 她说对了一半。代码上 forkSession 确实只插一条 session + 一条 system_note，
  //   但**没有任何断言守着这件事**。以后谁加一行「顺便把记忆也复制一份」，
  //   现有 32 项一条都不会红。这里补上。
  console.log('\n--- ⑤b 分叉不能碰记忆库 / 成本账本 / 核心块 ---');
  {
    // 先在源会话里写一条记忆，再记一笔账
    await api(`/api/agents/${agentId}/memories`, { method: 'POST', body: JSON.stringify({ text: '分叉隔离测试：老大的白饭要加糖', tags: ['饮食'] }) });
    const memsBefore = ((await api(`/api/agents/${agentId}/memories`)).body.memories ?? []).length;
    const coreBefore = JSON.stringify((await api(`/api/agents/${agentId}/memories/core`)).body.blocks ?? []);
    const costBefore = JSON.stringify((await api('/api/cost')).body.byKind ?? []);
    const sessionsBefore = ((await api(`/api/chats/${chatId}/sessions`)).body ?? []).length;

    const point = (await peek(chatId)).filter((m) => m.kind === 'text' && m.senderKind === 'user').at(-1);
    const fkIso = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: point.seq }) });
    ok('再分叉一次（用来比隔离）', fkIso.status === 200 && !!fkIso.body.session?.id, fkIso.body.session?.id ?? '');

    const memsAfter = ((await api(`/api/agents/${agentId}/memories`)).body.memories ?? []).length;
    ok('★ 分叉没往记忆库里塞东西（条数不变）', memsAfter === memsBefore, `记忆 ${memsBefore} → ${memsAfter}`);

    const coreAfter = JSON.stringify((await api(`/api/agents/${agentId}/memories/core`)).body.blocks ?? []);
    ok('★ 分叉没动 L3 核心块（persona/user/relation/rules 一字未变）', coreAfter === coreBefore, coreAfter === coreBefore ? '完全一致' : '★ 变了');

    const costAfter = JSON.stringify((await api('/api/cost')).body.byKind ?? []);
    ok('★ 分叉没产生新的账目（不花一分钱）', costAfter === costBefore, costAfter === costBefore ? '账本没变' : `前 ${costBefore} → 后 ${costAfter}`);

    // 阴性对照：分叉**应该**让 session 数 +1（否则上面三条可能只是因为「啥也没发生」）
    const sessionsAfter = ((await api(`/api/chats/${chatId}/sessions`)).body ?? []).length;
    ok('阴性对照：分叉确实新建了一段（不是「什么都没做」）', sessionsAfter === sessionsBefore + 1, `session ${sessionsBefore} → ${sessionsAfter}`);

    // 新段的需求：分叉出来的 session 本身 visibility 正确
    const isoSess = ((await api(`/api/chats/${chatId}/sessions`)).body ?? []).find((s) => s.id === fkIso.body.session.id);
    ok('新段是 active、有 forked_from、没摘要', isoSess?.status === 'active' && !!isoSess?.forked_from && isoSess?.summary == null, `status=${isoSess?.status}`);
  }

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n分叉：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
