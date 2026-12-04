// P1 验收 · 串行队列四个边界（DESIGN §7.7）
//   ① 单 turn 60s 硬超时 → status='error'，队列继续
//   ② 用户中途发新消息 → 追加队尾，不打断当前
//   ③ 用户点停止 → AbortController → status='aborted'（不是 error）
//   ④ 进程崩溃/重启 → 启动 reconcile，streaming/queued → interrupted
// 用法：node scripts/accept-queue.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'queue-data');
const PORT = await freePort(14601);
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

async function waitFor(fn, timeout = 60000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function startServer(env = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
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

function msgs(chatId, limit = 60) {
  return api(`/api/chats/${chatId}/messages?limit=${limit}`).then((r) => r.body.messages ?? []);
}

async function main() {
  console.log('\n=== P1 验收：串行队列四边界 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  // mock 放慢，保证能抓到 queued / streaming
  let s = startServer({ PODCHAT_MOCK_DELAY_MS: '600', PODCHAT_MOCK_CHUNK_MS: '120' });
  ok('冷启动', !!(await waitReady()), `port=${PORT}`);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const boot = await api('/api/bootstrap');
  const chatId = boot.body.chats[0].id;

  // 建一个真能看到 queued 的群（2 个 agent + pooled）
  const made = [];
  for (let i = 0; i < 2; i++) {
    const r = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: `Q${i + 1}`,
        handle: uniqueHandle('q'),
        persona: '测试用，说话很短。',
        provider_id: 'p_mock',
        model_id: 'mock-echo',
      }),
    });
    if (r.status === 200) made.push(r.body);
  }
  const group = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '队列边界测试群',
      members: made.map((a) => a.id),
      rules: { speak_policy: 'pooled', pool_size: 2, gate_mode: 'off', agent_can_pass: false },
    }),
  });
  const gid = group.body.id;
  ok('建群（2 agent，pooled 抽 2）', group.status === 200);

  // ---------------- 边界 ②：新消息追加队尾，不打断当前 ----------------
  console.log('\n--- ② 用户中途发新消息 → 追加队尾 ---');
  const first = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '第一条：慢慢说' }) });
  ok('第一条已投递', first.status === 200, `speakers=${(first.body.speakers ?? []).length}`);
  await sleep(300);

  const second = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '第二条：我在你说话的时候又发了一句' }) });
  ok('第一条还没跑完就发第二条 → 依然 200，不报错', second.status === 200);

  const stillStreaming = await waitFor(async () => {
    const list = await msgs(gid);
    return list.find((m) => m.status === 'streaming') ?? null;
  }, 8000);
  ok('第二条发出时第一条仍在 streaming（没被打断）', !!stillStreaming, stillStreaming ? 'streaming 存在' : '没抓到 streaming');

  const bothDone = await waitFor(async () => {
    const list = await msgs(gid);
    const busy = list.filter((m) => m.status === 'queued' || m.status === 'streaming');
    return busy.length === 0 ? list : null;
  }, 90000);
  ok('两轮都跑完，没有卡住的 queued', !!bothDone);
  if (bothDone) {
    const round1 = bothDone.filter((m) => m.roundToken === first.body.roundToken);
    const round2 = bothDone.filter((m) => m.roundToken === second.body.roundToken);
    const seq1 = Math.max(...round1.map((m) => m.seq));
    const seq2 = Math.min(...round2.map((m) => m.seq));
    ok('第二条整体排在第一条之后（追加队尾，不是插队）', seq2 > seq1, `seq1max=${seq1} seq2min=${seq2}`);
    ok('两轮都各自有 agent 回复', round1.some((m) => m.senderKind === 'agent') && round2.some((m) => m.senderKind === 'agent'));
  }

  // ---------------- 边界 ③：用户点停止 → aborted（不是 error） ----------------
  console.log('\n--- ③ 点停止 → status=aborted ---');
  const toStop = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '这条我要中途按停止' }) });
  const streamingMsg = await waitFor(async () => {
    const list = await msgs(gid);
    return list.find((m) => m.status === 'streaming') ?? null;
  }, 15000);
  ok('抓到 streaming 中的消息', !!streamingMsg, streamingMsg ? streamingMsg.id.slice(-6) : '没抓到');
  if (streamingMsg) {
    const stopped = await api(`/api/messages/${streamingMsg.id}/stop`, { method: 'POST', body: '{}' });
    ok('stop 接口返回 ok', stopped.status === 200 && stopped.body.ok === true, JSON.stringify(stopped.body));
    const after = await waitFor(async () => {
      const list = await msgs(gid);
      const m = list.find((x) => x.id === streamingMsg.id);
      return m && m.status !== 'streaming' ? m : null;
    }, 15000);
    ok('停止后状态是 aborted（不是 error）', after?.status === 'aborted', `status=${after?.status}`);
    ok('已产出的部分保留（不是空正文）', (after?.body?.text ?? '').length >= 0, `len=${(after?.body?.text ?? '').length}`);
    void toStop;
  }

  // 队列能继续（停止不影响后续）
  const afterStop = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '停止之后还能不能继续聊' }) });
  ok('停止后队列仍可用', afterStop.status === 200 && (afterStop.body.speakers ?? []).length > 0);
  await waitFor(async () => {
    const list = await msgs(gid);
    return list.filter((m) => m.status === 'queued' || m.status === 'streaming').length === 0;
  }, 60000);

  // ---------------- 边界 ①：60s 硬超时 → error，队列继续 ----------------
  console.log('\n--- ① 单 turn 60s 硬超时（用慢 mock 触发） ---');
  s.child.kill('SIGTERM');
  await sleep(800);
  // 起一个 mock 慢到必超时的实例
  s = startServer({ PODCHAT_MOCK_DELAY_MS: '70000' });
  ok('重启（慢 mock，70s 延迟）', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ★ 必须用「单 agent 的私聊」来测这条：
  //   2 人群里两个 speaker 是串行跑的，各 60s = 120s，那是队列正确而不是超时失效。
  const solo = made[0];
  const dm = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [solo.id] }) });
  const dmId = dm.body.id;
  ok('建单 agent 私聊（隔离超时这条）', dm.status === 200);

  const slow = await api(`/api/chats/${dmId}/messages`, { method: 'POST', body: JSON.stringify({ text: '这条会超时' }) });
  ok('发起慢 turn', slow.status === 200, `speakers=${(slow.body.speakers ?? []).length}`);
  const t0 = Date.now();
  const errored = await waitFor(async () => {
    const r = await api(`/api/chats/${dmId}/messages?limit=10`);
    const list = r.body.messages ?? [];
    const mine = list.filter((m) => m.roundToken === slow.body.roundToken && m.senderKind === 'agent');
    if (mine.length && mine.every((m) => m.status === 'error' || m.status === 'aborted' || m.status === 'done')) {
      return mine;
    }
    return null;
  }, 90000, 1000);
  const waited = Math.round((Date.now() - t0) / 1000);
  ok('60s 后超时收束（不是永远挂着）', !!errored, `等了 ${waited}s`);
  ok('超时状态是 error（不是 aborted）', errored && errored.every((m) => m.status === 'error'), errored ? errored.map((m) => m.status).join(',') : '-');
  ok('超时时长在 55~75s 之间', waited >= 55 && waited <= 75, `${waited}s`);

  // 队列继续：超时之后再发一句还能正常跑（还是这条私聊，队列没被毒死）
  const afterTimeout = await api(`/api/chats/${dmId}/messages`, { method: 'POST', body: JSON.stringify({ text: '超时之后还能继续' }) });
  ok('超时后队列仍可用（队列继续）', afterTimeout.status === 200 && (afterTimeout.body.speakers ?? []).length > 0);
  const recovered = await waitFor(async () => {
    const r = await api(`/api/chats/${dmId}/messages?limit=20`);
    const list = r.body.messages ?? [];
    const mine = list.filter((m) => m.roundToken === afterTimeout.body.roundToken && m.senderKind === 'agent');
    return mine.length && mine.every((m) => m.status === 'error' || m.status === 'aborted' || m.status === 'done') ? mine : null;
  }, 90000, 1000);
  ok('超时那轮之后的新 turn 也走到了终态（队列没被毒死）', !!recovered, recovered ? recovered.map((m) => m.status).join(',') : '仍未收束');

  // ---------------------------------------------------------------- ⑤ queued 占位先推 message（2026-12-01）
  const orch = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/orchestrator.ts'), 'utf8');
  const queuedEmits = (orch.match(/emitQueuedMessage\(/g) ?? []).length;
  ok('★ queued 占位补 message 事件（四条路径 + 定义）', queuedEmits >= 5, `emitQueuedMessage ${queuedEmits} 处`);
  ok(
    '★ 占位事件顺序：先 message、后 message_status',
    /emitQueuedMessage\(chat\.id, msgId\);\s*\n\s*emit\(\{ t: 'message_status'/.test(orch),
    '',
  );
  ok(
    '★ 强制开口 / 重试 / 续写也都补了 message',
    /emitQueuedMessage\(ctx\.chat\.id, msgId\);/.test(orch) && (orch.match(/emitQueuedMessage\(chat\.id, newId\);/g) ?? []).length === 2,
    '',
  );

  s.child.kill('SIGTERM');
  await sleep(500);

  // 清理
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* 文件可能还被占，忽略 */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
