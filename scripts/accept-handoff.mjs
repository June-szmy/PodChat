// v0.18.2 验收 · 跨 agent 交接（发布即 note）
//
// 两轮评审把这条从「只发新建」改成「新建 + 覆盖都发、同路径 10 分钟节流」，这套盯的就是这些口径：
//   ① 一个 turn 里发多个文件 → **只一条** note（合并）；note 由服务端生成，A 只能贡献路径；
//   ② 覆盖写也发，但同一路径 10 分钟内只发一次；**append 不发**；
//   ③ 跨群不通知；没有别的 agent 的群不发；
//   ④ note 进 B 的 L1（能吃），但**不触发新轮次**、**不写 L2**；
//   ⑤ 上下文只保留最近 4 条 note（防连续发布挤满原文窗）；
//   ⑥ `list_dir('shared/agents')` 按 mtime 倒序。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-handoff.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'handoff-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}
const msgs = async (chatId) => (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages ?? [];
async function idle(chatId, timeout = 40000) {
  const t0 = Date.now();
  await sleep(300);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(150);
  }
  return null;
}
async function scripts(list) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of list) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
const notes = (list) => list.filter((m) => m.kind === 'system_note' && m.body?.handoff === true);

console.log('\n=== v0.18.2 验收：跨 agent 交接 ===\n');
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2500));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const provs = (await api('/api/providers')).body ?? [];
const mock = provs.find((p) => p.kind === 'mock') ?? (await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: 'Mock', kind: 'mock', base_url: 'mock://', api_key: 'x' }) })).body;
const mk = async (name, handle) => (await api('/api/agents', { method: 'POST', body: JSON.stringify({ name, handle, persona: 't', provider_id: mock.id, model_id: 'mock-1' }) })).body;
const A = await mk('甲', 'alice');
const B = await mk('乙', 'bob');
const C = await mk('丙', 'carol');
const group = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', title: '交接测试群', members: [A.id, B.id, C.id], rules: { speak_policy: 'mention', mention_mode: 'exclusive', gate_mode: 'off', agent_can_pass: false, auto_continue: false, max_agent_chain: 1 } }) })).body;
const pq = (await api('/api/files/publish-quota')).body;
const dirA = (pq.dirs ?? []).find((d) => d.agentId === A.id)?.name;
const dirB = (pq.dirs ?? []).find((d) => d.agentId === B.id)?.name;
ok('两个 agent 都有冻结发布名（v0.15 的能力仍在）', !!dirA && !!dirB, `${dirA}/${dirB}`);
const A_MS = `shared/agents/${dirA}`;
const B_MS = `shared/agents/${dirB}`;

console.log('--- ① 一个 turn 发两个文件 → 合并成一条 note ---');
await scripts([
  { toolCall: { name: 'write_file', args: { path: `${A_MS}/a.md`, content: '第一份' } } },
  { toolCall: { name: 'write_file', args: { path: `${A_MS}/b.md`, content: '第二份' } } },
  { text: '发好了' },
]);
await api(`/api/chats/${group.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `@alice 发两份文件` }) });
let list = (await idle(group.id)) ?? [];
let ns = notes(list);
ok('★★ 一个 turn 多个发布只发**一条** note', ns.length === 1, `${ns.length} 条`);
const noteText = String(ns[0]?.body?.text ?? '');
ok('★ note 里两个路径都在（合并）', noteText.includes(`${A_MS}/a.md`) && noteText.includes(`${A_MS}/b.md`), noteText.replace(/\n/g, ' | ').slice(0, 120));
ok('★ note 标了「新建」', /（新建）/.test(noteText), '');
ok('★★ note 是服务端模板：没有 A 写的任何句子', !/发好了|请帮|帮我看/.test(noteText), '');
ok('★ note 带 handoff 标记（会进 L1）', ns[0]?.body?.handoff === true, '');
ok('★ note 不触发新轮次（agent 正文只有 A 那一条）', list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').length === 1, `${list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').length}`);

console.log('--- ② 节流：覆盖写 10 分钟内不发；追加不发 ---');
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await scripts([{ toolCall: { name: 'write_file', args: { path: `${A_MS}/a.md`, content: '改一版' } } }, { text: '改了' }]);
await api(`/api/chats/${group.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '@alice 再改一下 a.md' }) });
list = (await idle(group.id)) ?? [];
ok('★★ 同一路径 10 分钟内的覆盖写**不再发** note（节流）', notes(list).length === 1, `${notes(list).length}`);
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await scripts([{ toolCall: { name: 'append_file', args: { path: `${A_MS}/a.md`, content: '追加一行' } } }, { text: '加好了' }]);
await api(`/api/chats/${group.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '@alice 追加一行' }) });
list = (await idle(group.id)) ?? [];
ok('★★ 追加（append）不发 note', notes(list).length === 1, `${notes(list).length}`);
ok('★ 但文件确实被追加了（不是没执行）', fs.readFileSync(path.join(DATA, 'files', 'shared', 'agents', dirA, 'a.md'), 'utf8').includes('追加一行'), '');

console.log('--- ③ 跨群 / 没别的 agent 的群不发 ---');
const solo = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', title: '只有甲', members: [A.id], rules: { speak_policy: 'mention', gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) })).body;
await scripts([{ toolCall: { name: 'write_file', args: { path: `${A_MS}/solo.md`, content: '单人' } } }, { text: '好' }]);
await api(`/api/chats/${solo.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '@alice 写一个' }) });
const soloList = (await idle(solo.id)) ?? [];
ok('★★ 群里没有别的 agent → 不发 note（DM 同理）', notes(soloList).length === 0, `${notes(soloList).length}`);
ok('★ 文件照样写了', fs.existsSync(path.join(DATA, 'files', 'shared', 'agents', dirA, 'solo.md')), '');

console.log('--- ④ B 能看到 note、但不写记忆 ---');
const memCount = async () => ((await api(`/api/agents/${B.id}/memories?tier=L2`)).body?.memories ?? []).length;
const memBefore = await memCount();
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await scripts([{ text: '看到了' }]);
const before = (await msgs(group.id)).length;
await api(`/api/chats/${group.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '@bob 你知道甲发了什么吗' }) });
list = (await idle(group.id)) ?? [];
const after = list.length;
ok('★ B 正常回了一轮（note 不打断队列）', after > before, `${before} → ${after}`);
ok('★★ note 不新增记忆（不写 L2）', (await memCount()) === memBefore, `before=${memBefore} after=${await memCount()}`);

console.log('--- ⑤ 上下文只保留最近 4 条 note ---');
for (let i = 0; i < 5; i++) {
  await scripts([{ toolCall: { name: 'write_file', args: { path: `${A_MS}/n${i}.md`, content: `第 ${i} 份` } } }, { text: 'ok' }]);
  await api(`/api/chats/${group.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '@alice 再发一份' }) });
  await idle(group.id);
}
{
  /**
   * ★ 上限逻辑抽成了纯函数 `capHandoffNotes`（context.ts）。这里直接喂它 6 条 note 验：
   *   · 普通 system_note（分叉标记那种）不进；
   *   · handoff note 只留最近 4 条。
   *   （不在 HTTP 层数「发布了」出现几次：debug 只存静态段，拿不到原文窗。）
   */
  const { capHandoffNotes } = await import('../apps/server/src/core/context.ts');
  const items = [];
  for (let i = 0; i < 6; i++) items.push({ kind: 'system_note', body: { text: `note-${i}`, handoff: true } });
  items.splice(2, 0, { kind: 'system_note', body: { text: '分叉标记' } });
  items.push({ kind: 'text', body: { text: '普通消息' } });
  const capped = capHandoffNotes(items, 4);
  const keptNotes = capped.filter((m) => m.kind === 'system_note');
  ok('★★ handoff note 在原文窗里最多 4 条', keptNotes.length === 4, `${keptNotes.length}`);
  ok('★ 留下的是**最近** 4 条（最老的被丢）', keptNotes.map((m) => m.body.text).join(',') === 'note-2,note-3,note-4,note-5', keptNotes.map((m) => m.body.text).join(','));
  ok('★ 普通 system_note（分叉标记）不混进 L1', !capped.some((m) => m.body.text === '分叉标记'), '');
  ok('★ 普通聊天消息不受影响', capped.some((m) => m.kind === 'text'), '');
  const ctxSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'context.ts'), 'utf8');
  ok('★★ 装配真的用了这个纯函数（不是只有函数没人调）', /capHandoffNotes\(\s*lastN\(/.test(ctxSrc.replace(/\n\s*/g, ' ')), '');
}

console.log('--- ⑥ list_dir(shared/agents) 按 mtime 倒序 ---');
{
  // 直接用单元层验排序（HTTP 层同一个 listDirOp）
  const { listDirOp } = await import('../apps/server/src/core/files.ts');
  const agentsRoot = path.join(DATA, 'files', 'shared', 'agents');
  // B 的发布目录可能还没建（它没发布过）—— 建一个空的再比 mtime
  fs.mkdirSync(path.join(agentsRoot, dirB), { recursive: true });
  fs.utimesSync(path.join(agentsRoot, dirA), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  fs.utimesSync(path.join(agentsRoot, dirB), new Date(), new Date());
  const r = listDirOp('user', 'shared/agents', {});
  const names = r.entries.map((e) => e.name);
  ok('★★ 最近发布/改动的目录排前面（B 不知道有东西时的兜底）', names[0] === dirB, names.join(','));
}

child.kill('SIGTERM');
await sleep(300);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const pass = results.filter(Boolean).length;
console.log(`\n跨 agent 交接：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
