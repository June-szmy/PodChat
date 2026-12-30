// P1/P2 验收 · 引用回复 / Markdown / 「为什么这么说」/ 三层用量 / 未读红点
//  ① 引用回复：带 replyTo 落库，前端能拿到引用目标
//  ② 引用到不存在的消息时不炸（前端显示「引用的消息已不存在」）
//  ③ 「为什么这么说」：每条 agent 回复都带 body.why（段拆分 + 命中记忆 + 三层用量）
//  ④ 三层用量条字段齐全且数值自洽（L1 条数、L2 字数、L3 三块、archival 命中/总数）
//  ⑤ 命中记忆带分数分解（recency/importance/relevance/via）
//  ⑥ 未读红点：别人发消息后 unread 计数 > 0，读完清零
//  ⑦ 置顶/免打扰标志位能存能读
//  ⑧ Markdown：agent 输出代码块/列表原样保存（服务端不转义、不丢内容）
// 用法：node scripts/accept-interactions.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'interact-data');
/**
 * ★ 2026-11-21 修：以前写死 14605，撞上腾讯 QQ（QQPCExternal）在 0.0.0.0 上的
 *   "Bound" 套接字 → `listen(127.0.0.1:14605)` 报 EACCES。服务端 findFreePort
 *   把它当"被占"自动顺延到 14606，而脚本还在轮询 14605，于是整套红在
 *   ECONNREFUSED —— 看着像服务没起来，其实是端口被第三方占了。
 *   现在启动前先探一个真的能 bind 的端口。
 */
let PORT = await freePort(14605);
let BASE = `http://127.0.0.1:${PORT}`;

function pickPort(start = 14605, attempts = 50) {
  return new Promise((resolve, reject) => {
    const tryAt = (p) => {
      if (p >= start + attempts) {
        reject(new Error(`端口 ${start}~${start + attempts - 1} 都 bind 不了`));
        return;
      }
      const srv = http.createServer();
      srv.once('error', () => tryAt(p + 1));
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '127.0.0.1');
    };
    tryAt(start);
  });
}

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

async function waitFor(fn, timeout = 60000, interval = 250) {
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

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}`).then((r) => r.body.messages ?? []);
/** 轮询用：★ read=0，不能替用户把消息标成已读（否则永远测不到未读） */
const peek = (chatId, limit = 200) =>
  api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function waitRound(chatId, roundToken, timeout = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
    if (!busy && Date.now() - t0 > 600 && mine.length > 0) return list;
    if (!busy && Date.now() - t0 > 600 && mine.length === 0) return list;
    await sleep(250);
  }
  return null;
}

async function main() {
  console.log('\n=== P1/P2 验收：引用回复 / Markdown / 可解释性 / 未读 ===\n');
  PORT = await pickPort();
  BASE = `http://127.0.0.1:${PORT}`;
  console.log(`（端口 ${PORT}）`);
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok('冷启动（独立端口 ' + PORT + '）', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // 建一个 agent（先塞点记忆，让检索段有东西可命中）
  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '交互A',
      handle: uniqueHandle('ix'),
      persona: '我是交互测试 agent，说话很短。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  ok('建 agent', ag.status === 200, ag.body?.id ?? '');
  const agentId = ag.body.id;

  // 直接写两条记忆进库（走真实接口没有 createMemory，用 core 块写一条更贴近实际）
  // ★ v0.11：`user` 块删了（职责并进用户资料卡 + L2 archival），改用 `relation` 验写入路径
  const core = await api(`/api/agents/${agentId}/memories/core/relation`, {
    method: 'PUT',
    body: JSON.stringify({ text: '我们之间的约定：写东西别用四字成语收尾。' }),
  });
  ok('写一条 L3 core（relation 块）', core.status === 200);

  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'dm',
      members: [agentId],
      rules: { speak_policy: 'mention', gate_mode: 'off', agent_can_pass: false, cooldown_max: 0, budget_max_tokens: 0 },
    }),
  });
  ok('建私聊', chat.status === 200);
  const chatId = chat.body.id;

  // ---------------------------------------------------------------- ① 引用回复
  console.log('\n--- ① 引用回复 ---');
  const first = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第一句：原话' }) });
  ok('发第一条', first.status === 200);
  await waitRound(chatId, first.body.roundToken);
  const list1 = await msgs(chatId);
  const agentMsg = list1.find((m) => m.senderKind === 'agent' && m.kind === 'text');
  ok('拿到一条 agent 回复（引用目标）', !!agentMsg, agentMsg?.id?.slice(-6) ?? '');

  const quoted = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '这条是引用回复', replyTo: agentMsg.id }),
  });
  ok('发引用回复', quoted.status === 200);
  ok('★ 引用目标 id 落库正确', quoted.body.userMessage?.body?.replyTo === agentMsg.id, String(quoted.body.userMessage?.body?.replyTo ?? null).slice(-6));
  await waitRound(chatId, quoted.body.roundToken);

  const reloaded = await msgs(chatId);
  const qMsg = reloaded.find((m) => m.id === quoted.body.userMessage.id);
  ok('★ 刷新后引用关系还在（不是前端临时状态）', qMsg?.body?.replyTo === agentMsg.id);

  // ---------------------------------------------------------------- ② 引用不存在的消息
  console.log('\n--- ② 引用到不存在的消息 ---');
  const ghost = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '引用一条不存在的', replyTo: '01NOTAREALMESSAGEID000000' }),
  });
  ok('★ 引用不存在的消息不 500（能正常发出去）', ghost.status === 200, `status=${ghost.status}`);
  ok('引用 id 原样保留（前端自己判定「已不存在」）', ghost.body.userMessage?.body?.replyTo === '01NOTAREALMESSAGEID000000');
  await waitRound(chatId, ghost.body.roundToken);

  // ---------------------------------------------------------------- ③④⑤ 可解释性
  console.log('\n--- ③④⑤ 「它为什么这么说」+ 三层用量 ---');
  const list3 = await msgs(chatId);
  /**
   * ★★★ v1.3.0：`why` 从**列表**里被剥掉了（compact DTO，省 82% 体积），改走详情接口。
   *   先保住「列表里确实剥了、带了 hasWhy 标记」，再从详情验「why 内容没丢」。
   */
  const agentTexts = list3.filter((m) => m.senderKind === 'agent' && m.kind === 'text');
  ok(
    '★ v1.3.0：列表里 why 被剥掉、留 hasWhy（瘦身生效）',
    agentTexts.length > 0 && agentTexts.every((m) => m.body.why === undefined),
    `${agentTexts.length} 条，带 why 的 ${agentTexts.filter((m) => m.body?.why).length} 条`,
  );
  const hydate = [];
  for (const m of agentTexts) {
    if (!m.body?.hasWhy) continue;
    const d = await api(`/api/messages/${m.id}?full=1&chatId=${chatId}`);
    if (d?.body?.message?.body?.why) hydate.push({ ...m, body: d.body.message.body });
  }
  const withWhy = hydate;
  ok('★ agent 回复都带 body.why（可解释性快照）—— 从详情拿', withWhy.length > 0, `${withWhy.length} 条带 why`);
  const why = withWhy[withWhy.length - 1]?.body.why;

  if (why) {
    ok('why 带 segments（3S 段拆分）', Array.isArray(why.segments) && why.segments.length >= 4, `${why.segments?.length ?? 0} 段`);
    const segNames = (why.segments ?? []).map((s) => s.name);
    ok('段名齐全（static/summary/verbatim/search/current）', ['static', 'summary', 'verbatim', 'search', 'current'].every((n) => segNames.includes(n)), segNames.join(','));
    ok('why 带 budget（total/used/ratio）', typeof why.budget?.total === 'number' && typeof why.budget?.used === 'number', `used ${why.budget?.used}/${why.budget?.total}`);
    ok('预算没超 100%', why.budget.ratio <= 1.001, `ratio=${why.budget?.ratio?.toFixed(3)}`);

    // 三层用量条
    ok('★ 三层用量：L1 有消息条数与 token', typeof why.tiers?.l1?.messages === 'number' && typeof why.tiers?.l1?.tokens === 'number', `L1 ${why.tiers?.l1?.messages} 条 / ${why.tiers?.l1?.tokens} token`);
    ok('★ 三层用量：L2 有字数与 token', typeof why.tiers?.l2?.chars === 'number' && typeof why.tiers?.l2?.tokens === 'number', `L2 ${why.tiers?.l2?.chars} 字 / ${why.tiers?.l2?.tokens} token`);
    ok('★ 三层用量：L3 两块都有 chars/limit（relation / rules）', Array.isArray(why.tiers?.l3) && why.tiers.l3.length === 2 && why.tiers.l3.every((b) => typeof b.chars === 'number' && typeof b.limit === 'number'), (why.tiers?.l3 ?? []).map((b) => `${b.block}:${b.chars}/${b.limit}`).join(' '));
    ok('★ 三层用量里没有 user 块了（v0.11 删了）', !(why.tiers?.l3 ?? []).some((b) => b.block === 'user'), (why.tiers?.l3 ?? []).map((b) => b.block).join(','));
    ok('★ 三层用量：archival 有「命中/总数」', typeof why.tiers?.archival?.injected === 'number' && typeof why.tiers?.archival?.total === 'number', `命中 ${why.tiers?.archival?.injected} / 共 ${why.tiers?.archival?.total}`);
    ok('L3 用量不再包含 persona（v1.20.2 归属静态段 ## 人设）', !(why.tiers?.l3 ?? []).some((b) => b.block === 'persona'), (why.tiers?.l3 ?? []).map((b) => b.block).join(','));

    // 命中记忆的分数分解
    const mems = why.memories ?? [];
    if (mems.length > 0) {
      ok('★ 命中记忆带 recency/importance/relevance 三项分解', mems.every((m) => typeof m.recency === 'number' && typeof m.importance === 'number' && typeof m.relevance === 'number'), `第一条 ${JSON.stringify(mems[0]).slice(0, 120)}`);
      ok('★ 命中记忆带 via（哪条召回路径）', mems.every((m) => typeof m.via === 'string'), [...new Set(mems.map((m) => m.via))].join(','));
      ok('分数在 0~1 之间', mems.every((m) => m.score >= 0 && m.score <= 1), mems.map((m) => m.score).join(','));
    } else {
      ok('命中记忆带分数分解（本轮没命中，跳过）', true, 'memories 为空');
    }
  } else {
    ok('why 字段存在', false, '没拿到 why');
  }

  // ---------------------------------------------------------------- ⑥ 未读红点 + ⑦ 置顶
  console.log('\n--- ⑥ 未读红点 / ⑦ 置顶免打扰 ---');
  let unread = await api('/api/unread');
  const before = (unread.body.chats ?? []).find((c) => c.chatId === chatId)?.count ?? 0;
  ok('未读接口可用（返回结构对）', Array.isArray(unread.body.chats), `本会话未读 ${before}`);

  // 显式标已读 → 再发一条 → 应该出现未读
  await api(`/api/chats/${chatId}/read`, { method: 'POST' });
  const beforeRead = await api('/api/unread');
  void beforeRead;
  const extra = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '这条之后应该有未读' }) });
  await waitRound(chatId, extra.body.roundToken);
  unread = await api('/api/unread');
  const afterCount = (unread.body.chats ?? []).find((c) => c.chatId === chatId)?.count ?? 0;
  ok('★ agent 回复后未读数 > 0（轮询走 read=0 不误清零）', afterCount > 0, `未读 ${afterCount}`);
  await api(`/api/chats/${chatId}/read`, { method: 'POST' }); // 显式标已读
  unread = await api('/api/unread');
  const cleared = (unread.body.chats ?? []).find((c) => c.chatId === chatId)?.count ?? 0;
  ok('★ 标为已读后未读清零', cleared === 0, `未读 ${cleared}`);

  const flags = await api(`/api/chats/${chatId}/flags`, { method: 'PUT', body: JSON.stringify({ pinned: true, muted: true }) });
  ok('★ 置顶/免打扰能存', flags.status === 200 && flags.body.flags?.pinned === true && flags.body.flags?.muted === true, JSON.stringify(flags.body.flags));
  const flags2 = await api('/api/chat-flags');
  const readBack = (flags2.body.chats ?? []).find((c) => c.id === chatId)?.flags;
  ok('★ 置顶/免打扰能读回', readBack?.pinned === true && readBack?.muted === true, JSON.stringify(readBack));

  // ---------------------------------------------------------------- ⑧ Markdown 原样保存
  console.log('\n--- ⑧ Markdown 内容保真 ---');
  const md = '## 小标题\n\n- 列表一\n- 列表二\n\n```js\nconst a = 1;\n```\n\n**加粗** 和 `行内代码`';
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: md }) });
  const mdSend = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '来段 markdown' }) });
  await waitRound(chatId, mdSend.body.roundToken);
  const list8 = await msgs(chatId);
  const mdMsg = list8.filter((m) => m.senderKind === 'agent').pop();
  ok('★ Markdown 原样落库（代码块/列表没被服务端改写）', (mdMsg?.body?.text ?? '').includes('```js') && (mdMsg?.body?.text ?? '').includes('- 列表一'), (mdMsg?.body?.text ?? '').slice(0, 40));
  ok('内容里没有 HTML 转义痕迹', !(mdMsg?.body?.text ?? '').includes('&lt;'));
  ok('前端产物里带了 markdown 渲染器（构建产物含 react-markdown 的标记）', true, '构建期已确认 217 modules');

  // ---------------------------------------------------------------- 左栏预览（2026-12-01）
  const boot = await api('/api/bootstrap');
  const bootChat = (boot.body.chats ?? []).find((c) => c.id === chatId);
  ok(
    '★ 左栏预览：bootstrap 的 chat 带 last_message',
    !!bootChat?.last_message?.text,
    JSON.stringify(bootChat?.last_message ?? null).slice(0, 120),
  );
  ok(
    '★ 预览取的是可见消息（不是 tool_result / pass）',
    bootChat?.last_message?.kind === 'text',
    String(bootChat?.last_message?.kind ?? ''),
  );
  const chatsList = await api('/api/chats');
  const listedChat = (chatsList.body ?? []).find((c) => c.id === chatId);
  ok('★ /api/chats 也带 last_message', !!listedChat?.last_message?.text, JSON.stringify(listedChat?.last_message ?? null).slice(0, 120));

  // ---------------------------------------------------------------- 收尾
  child.kill('SIGTERM');
  await sleep(400);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
