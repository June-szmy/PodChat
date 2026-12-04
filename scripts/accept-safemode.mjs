// 刹车总开关验收（v0.12）
//
// 这一套盯的是「你说停了，它是不是真的停了」——以及**停了之后还剩下什么**。
//
//   ① 纯函数：`safeModeActive` / `setSafeMode` / `safeModeRemaining` 的三档时长语义
//   ② ★ **持久化**：重启之后刹车还在（这是选持久化不要内存态的全部理由）
//   ③ ★ 刹车时用户消息**照存不丢**，但要有一条 system_note 说明
//   ④ ★ 刹车时用户消息**不花钱**：不叫 agent、不跑识图
//   ⑤ ★ 刹车挡住**正在跑的接龙**（子轮开头重读规则）
//   ⑥ preview 说真话（safe_mode: true / 0 调用），不按没刹车时的规则算
//   ⑦ 解除后恢复正常；不会因为刹车期间积压的消息一次性回一堆
//
// 用法：node scripts/accept-safemode.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeModeActive, safeModeRemaining, safeModePolicy, setSafeMode } from '../apps/server/src/core/safe.ts';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'safemode-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14681);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return null;
}

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function idle(chatId, timeout = 60000) {
  const t0 = Date.now();
  await sleep(600);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(250);
  }
  return null;
}

function main() {
  console.log('\n=== 刹车总开关（v0.12）===\n');

  // ================================================================ ① 纯函数
  console.log('--- ① 三档时长语义（纯函数）---');
  const T0 = 1_700_000_000_000;
  ok('没开就是没开', safeModeActive({ safe_mode: false }, T0) === false, '');
  ok('开了没期限 → 一直有效', safeModeActive({ safe_mode: true, safe_mode_until: null }, T0 + 1e9) === true, '');
  ok('有效期未到 → 有效', safeModeActive({ safe_mode: true, safe_mode_until: T0 + 60000 }, T0) === true, '');
  ok('★ 有效期已过 → 自动失效（不用手动解除）', safeModeActive({ safe_mode: true, safe_mode_until: T0 - 1 }, T0) === false, '');
  ok('★ 期限离谱（>1年）当没设，不是当已过期', safeModeActive({ safe_mode: true, safe_mode_until: T0 + 400 * 86400000 }, T0) === true, '');

  const on0 = setSafeMode(true, { now: T0 });
  ok('开：默认不过期（until null）', on0.safe_mode === true && on0.safe_mode_until === null, JSON.stringify(on0));
  ok('开：记下时间与理由', on0.safe_mode_at === T0 && on0.safe_mode_reason === '', '');
  const on10 = setSafeMode(true, { minutes: 10, now: T0 });
  ok('开 10 分钟 → until = now + 600000', on10.safe_mode_until === T0 + 600_000, String(on10.safe_mode_until));
  const onNeg = setSafeMode(true, { minutes: -5, now: T0 });
  ok('★ 负数分钟当「不过期」，不是「马上过期」', onNeg.safe_mode_until === null, String(onNeg.safe_mode_until));
  const onNaN = setSafeMode(true, { minutes: Number.NaN, now: T0 });
  ok('★ NaN 分钟也当「不过期」', onNaN.safe_mode_until === null, String(onNaN.safe_mode_until));

  const off = setSafeMode(false, { now: T0 });
  ok('★★ 关的时候把 until / reason / at 一起清干净', off.safe_mode === false && off.safe_mode_until === null && off.safe_mode_reason === '' && off.safe_mode_at === null, JSON.stringify(off));

  ok('remaining：不过期返回 null', safeModeRemaining({ safe_mode: true, safe_mode_until: null }, T0) === null, '');
  ok('remaining：有期限返回剩余毫秒', safeModeRemaining({ safe_mode: true, safe_mode_until: T0 + 120_000 }, T0) === 120_000, String(safeModeRemaining({ safe_mode: true, safe_mode_until: T0 + 120_000 }, T0)));
  ok('remaining：已过期返回 null', safeModeRemaining({ safe_mode: true, safe_mode_until: T0 - 1 }, T0) === null, '');

  const pol = safeModePolicy({ safe_mode: true, safe_mode_until: null });
  ok('★ 策略：不抽人', pol.pick === false, String(pol.pick));
  ok('★ 策略：不接龙', pol.continue === false, String(pol.continue));
  ok('★★ 策略：用户消息**照存**（不吞用户的话）', pol.storeUserMessage === true, String(pol.storeUserMessage));
  ok('策略：给一条说明（不是静默停止）', typeof pol.note === 'string' && pol.note.includes('刹车'), String(pol.note ?? '').slice(0, 40));
  const polOff = safeModePolicy({ safe_mode: false });
  ok('没刹车时策略全放行', polOff.pick && polOff.continue && polOff.note === null, JSON.stringify(polOff));

  return runServer();
}

async function runServer() {
  console.log('\n--- ② 服务端行为 ---');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  let srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const agent = (await api('/api/agents')).body[0];
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '刹车测试群', members: [agent.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  const chatId = chat.body?.id;
  ok('建群', !!chatId, String(chatId));

  // 开刹车
  const on = await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({ on: true, reason: '验收' }) });
  ok('★ 开刹车返回 200 且 safe_mode=true', on.status === 200 && on.body?.safe_mode === true, `status=${on.status}`);
  ok('★ 理由被记下来（排查用）', on.body?.rules?.safe_mode_reason === '验收', String(on.body?.rules?.safe_mode_reason ?? ''));

  // ---------------------------------------------------------------- ③ 消息照存
  console.log('\n--- ③ 刹车时用户消息照存，但要说明 ---');
  const before = (await msgs(chatId)).length;
  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '刹车期间我说一句' }) });
  ok('发消息本身成功（不拒收）', sent.status === 200, `status=${sent.status}`);
  const list1 = await idle(chatId);
  const after = list1 ?? [];
  const mine = after.find((m) => m.senderKind === 'user' && (m.body?.text ?? '').includes('刹车期间'));
  ok('★★ 用户那条消息**存下来了**（不吞用户的话）', !!mine, mine ? '有' : '（没有）');
  /**
   * ★★ 这条断言要**区分是哪一道闸拦住的**。
   *
   *   刹车有两道闸，各自留的 system_note 措辞不一样：
   *     ① 入口（`sendUserMessage`，用户一发就不叫）→ 「…这条消息已存下但没有 agent 会回复」
   *     ② 接龙（子轮开头重读规则）→ 「接龙到此为止」
   *
   *   第一版只断言「note 里有『刹车』两个字」—— 结果把入口那道闸删掉之后，
   *   接龙那道闸照样拦住了、照样留下一条含「刹车」的 note，**变异测试照样 42/42 全绿**。
   *
   *   所以要断言入口那句特有的话。这是「两道闸管同一件事」时必须付的代价：
   *   **测试得说清是哪一道拦的**，不然删掉一道永远不会被发现。
   */
  const note = after.find((m) => m.kind === 'system_note' && String(m.body?.text ?? '').includes('没有 agent 会回复'));
  ok('★ 入口那道闸的 note（「没有 agent 会回复」，不是接龙那道）', !!note, note ? String(note.body.text).slice(0, 50) : '（没有）');
  ok('★★ 一条 agent 消息都没产生（真的闭嘴了）', !after.some((m) => m.senderKind === 'agent'), `${after.filter((m) => m.senderKind === 'agent').length} 条 agent 消息`);
  ok('消息总数只多了「我 + 说明」两条以内', after.length - before <= 2, `多了 ${after.length - before} 条`);

  // ---------------------------------------------------------------- ④ 不花钱
  console.log('\n--- ④ 刹车时不花钱（usage 为 0）---');
  const usage = after.reduce((n, m) => n + Number(m.usage?.totalTokens ?? 0), 0);
  ok('★ 这段时间总 token 为 0 ', usage === 0, `合计 ${usage}`);

  // ---------------------------------------------------------------- ⑤ preview 说真话
  console.log('\n--- ⑤ 预览要说真话 ---');
  const pv = await api(`/api/chats/${chatId}/preview-round`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 说话` }) });
  ok('★ 预览标明 safe_mode', pv.body?.safe_mode === true, String(pv.body?.safe_mode));
  ok('★ 预览 speakers 为空（不按没刹车时的规则算）', (pv.body?.speakers ?? []).length === 0, JSON.stringify(pv.body?.speakers));
  ok('★ 预览 estCalls 为 0', pv.body?.estCalls === 0, String(pv.body?.estCalls));

  // ---------------------------------------------------------------- ⑥ 持久化（重启）
  console.log('\n--- ⑥ ★ 重启之后刹车还在（这是选持久化不要内存态的理由）---');
  srv.child.kill('SIGTERM');
  await sleep(700);
  srv = startServer();
  ok('重启', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const chatAfterRestart = (await api('/api/chats')).body?.find((c) => c.id === chatId);
  ok('★★ 重启后 safe_mode 依然是 true', chatAfterRestart?.rules?.safe_mode === true, String(chatAfterRestart?.rules?.safe_mode));
  ok('重启后理由也还在', chatAfterRestart?.rules?.safe_mode_reason === '验收', String(chatAfterRestart?.rules?.safe_mode_reason ?? ''));

  const stillMuted = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '重启后再试一句' }) });
  const list2 = await idle(chatId);
  ok('★★ 重启后依然不叫 agent', stillMuted.status === 200 && !(list2 ?? []).slice(-10).some((m) => m.senderKind === 'agent'), '');

  // ---------------------------------------------------------------- ⑦ 解除
  console.log('\n--- ⑦ 解除之后恢复正常 ---');
  const offRes = await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({ on: false }) });
  ok('解除返回 safe_mode=false', offRes.status === 200 && offRes.body?.safe_mode === false, JSON.stringify(offRes.body?.safe_mode));
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  const row = db.prepare('SELECT rules_json FROM chats WHERE id=?').get(chatId);
  db.close();
  const rules = JSON.parse(String(row.rules_json));
  ok('★ 解除后 until / at / reason 都清干净（不留残渣）', rules.safe_mode === false && rules.safe_mode_until === null && rules.safe_mode_at === null && rules.safe_mode_reason === '', JSON.stringify({ u: rules.safe_mode_until, a: rules.safe_mode_at, r: rules.safe_mode_reason }));

  const pv2 = await api(`/api/chats/${chatId}/preview-round`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 说话` }) });
  ok('★ 解除后预览恢复正常（safe_mode=false 且叫得到人）', pv2.body?.safe_mode === false && (pv2.body?.speakers ?? []).length >= 1, JSON.stringify({ safe: pv2.body?.safe_mode, speakers: pv2.body?.speakers?.length }));

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '我收到了' }) }).catch(() => undefined);
  const afterOff = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 现在能说话了吗` }) });
  const list3 = await idle(chatId);
  const replied = (list3 ?? []).slice(-8).some((m) => m.senderKind === 'agent');
  ok('★★ 解除后 agent 正常回复', afterOff.status === 200 && replied, replied ? '有回复' : '（没回复）');
  const agentCount = (list3 ?? []).filter((m) => m.senderKind === 'agent').length;
  ok('★ 没有因为刹车期间积压而一次性回一堆（只回最新那条）', agentCount <= 3, `${agentCount} 条 agent 消息`);

  // ---------------------------------------------------------------- ⑧ 非法输入
  console.log('\n--- ⑧ 边界 ---');
  const bad = await api('/api/chats/no_such_chat/safe-mode', { method: 'POST', body: JSON.stringify({ on: true }) });
  ok('不存在的 chat → 404', bad.status === 404, `status=${bad.status}`);
  const emptyBody = await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({}) });
  ok('★ 空 body 默认「开」（宁可多刹一次，不会误放行）', emptyBody.status === 200 && emptyBody.body?.safe_mode === true, JSON.stringify(emptyBody.body?.safe_mode));
  await api(`/api/chats/${chatId}/safe-mode`, { method: 'POST', body: JSON.stringify({ on: false }) });

  srv.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (!process.argv.includes('--keep')) {
    try {
      if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

const r = main();
if (r && typeof r.then === 'function') r.catch((e) => {
  console.error(e);
  process.exit(1);
});
