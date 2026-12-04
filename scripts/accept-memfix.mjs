// v0.21.19 验收 · 记忆层越界（评审 §3.1）
//  ① 判重不再把 L3 core 块拉进来：普通 memory_insert 既不能整块覆盖 rules，也不能把它 supersede 掉
//  ② memory_replace 三道闸：空串 / L3 core / 别人家的记忆
//  ③ memory_forget 也补归属
//  ④ 工具 schema 不再广告没接线的 scope / since / until
//  ⑤ 手动补录 API 同口径（它和 agent 那条路共用 dedupe）
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-memfix.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'memfix-data');
const PORT = await freePort(14980);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const listMsgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=200&read=0`).then((r) => r.body.messages ?? []);
async function idle(chatId, timeout = 45000) {
  const t0 = Date.now();
  await sleep(350);
  while (Date.now() - t0 < timeout) {
    const list = await listMsgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(180);
  }
  return null;
}

/** 建 agent + 私聊 */
async function makeAgent(tag) {
  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: tag, handle: uniqueHandle(tag.toLowerCase()), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  return { id: ag.body.id, chatId: chat.body.id };
}
async function script(list) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of list) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
/** 发一句 → 等跑完 → 返回这一轮新产生的 tool_result 与 agent 正文 */
async function callTool(a, toolCall, text = '你调一下工具') {
  const before = new Set((await listMsgs(a.chatId)).map((m) => m.id));
  await script([{ toolCall }, { text: '好' }]);
  await api(`/api/chats/${a.chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  const list = (await idle(a.chatId)) ?? [];
  const fresh = list.filter((m) => !before.has(m.id));
  const tr = fresh.filter((m) => m.kind === 'tool_result').pop();
  const reply = fresh.filter((m) => m.kind === 'text' && m.senderKind === 'agent').pop();
  return { tr, reply, fresh };
}
const coreText = async (a, block = 'rules') => {
  const r = await api(`/api/agents/${a.id}/memories/core`);
  const b = (r.body?.blocks ?? []).find((x) => x.block === block);
  return String(b?.text ?? '');
};
const coreId = async (a, block = 'rules') => {
  const r = await api(`/api/agents/${a.id}/memories?tier=L3_core`);
  return (r.body?.memories ?? []).find((m) => m.block === block)?.id ?? null;
};
const memById = async (a, id) => {
  const r = await api(`/api/agents/${a.id}/memories`);
  return (r.body?.memories ?? []).find((m) => m.id === id) ?? null;
};

console.log('\n=== v0.21.19 验收：记忆层越界 ===\n');
const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
let up = false;
for (let i = 0; i < 200; i++) {
  try {
    if ((await api('/api/health')).status === 200) {
      up = true;
      break;
    }
  } catch {
    /* wait */
  }
  await sleep(200);
}
if (!up) {
  console.log('[启动失败]\n' + out.slice(-2000));
  process.exit(1);
}

const A = await makeAgent('记A');
const B = await makeAgent('记B');
ok('建两个 agent + 私聊', !!A.id && !!B.id, `${A.id.slice(-6)} / ${B.id.slice(-6)}`);

/** 给 A 写一块 rules（40 字左右） */
const RULES = '回话别用四字成语收尾，也别写成对仗句，落到具体的事和数上。';
const w = await api(`/api/agents/${A.id}/memories/core/rules`, { method: 'PUT', body: JSON.stringify({ text: RULES }) });
ok('A 的 rules 块写好', w.status === 200 && (await coreText(A)) === RULES, String(w.status));

// ================================================================ ① 判重不吃 core
console.log('--- ① 普通 memory_insert 不许动 L3 core ---');
{
  // 1a：新文本**包住**整块 rules（extension 的正向触发条件）
  const r = await callTool(A, { name: 'memory_insert', args: { text: `${RULES}另外开会别迟到。`, tags: ['规矩'] } });
  ok('★ 1a 包住 rules 的插入不再命中 core（应写新条）', r.tr?.body?.toolResult?.[0]?.ok !== false, JSON.stringify(r.tr?.body?.text ?? '').slice(0, 60));
  ok('★★ 1a rules 块一个字没变（原来会被整块覆盖）', (await coreText(A)) === RULES, (await coreText(A)).slice(0, 30));
  // 1b：新文本是 rules 的**子串**（cont 也是 ≈1，反方向同样会命中 extension）
  const r2 = await callTool(A, { name: 'memory_insert', args: { text: '别用四字成语收尾' } });
  ok('★ 1b rules 的子串插入也不命中 core', r2.tr?.body?.toolResult?.[0]?.ok !== false, JSON.stringify(r2.tr?.body?.text ?? '').slice(0, 60));
  ok('★★ 1b rules 块仍然完好（没被 supersede 掉）', (await coreText(A)) === RULES);
  const coreList = await api(`/api/agents/${A.id}/memories?tier=L3_core`);
  ok('★ 1c L3 core 行没被作废（superseded_by 仍为空）', (coreList.body?.memories ?? []).some((m) => m.block === 'rules'), `L3 行 ${(coreList.body?.memories ?? []).length} 条`);
}

// ================================================================ ② replace 三道闸
console.log('--- ② memory_replace：空串 / core / 别人家 ---');
{
  const rid = await coreId(A);
  const r = await callTool(A, { name: 'memory_replace', args: { memory_id: rid, new_text: '一句话顶掉整块规矩' } });
  ok('★★ 2a 按 id 改 core 块被拒', r.tr?.body?.toolResult?.[0]?.ok === false, JSON.stringify(r.tr?.body?.toolResult ?? '').slice(0, 80));
  ok('★★ 2a core 文本没变', (await coreText(A)) === RULES);

  // 先造一条普通记忆
  await callTool(A, { name: 'memory_insert', args: { text: '老大喝咖啡不加糖' } });
  const plain = (await api(`/api/agents/${A.id}/memories`)).body.memories.find((m) => m.text.includes('不加糖'));
  ok('2b 普通记忆写进去了', !!plain, plain?.id ?? '');

  const r2 = await callTool(A, { name: 'memory_replace', args: { memory_id: plain.id, new_text: '   ' } });
  ok('★★ 2c 空串改写被拒（原来会把正文清空还不置 superseded）', r2.tr?.body?.toolResult?.[0]?.ok === false, JSON.stringify(r2.tr?.body?.toolResult ?? '').slice(0, 80));
  ok('2c 正文没被清空', (await memById(A, plain.id))?.text === '老大喝咖啡不加糖');

  const r3 = await callTool(B, { name: 'memory_replace', args: { memory_id: plain.id, new_text: 'B 改的' } });
  ok('★★ 2d 别人的记忆改不动', r3.tr?.body?.toolResult?.[0]?.ok === false, JSON.stringify(r3.tr?.body?.toolResult ?? '').slice(0, 80));
  ok('2d 正文没被 B 改掉', (await memById(A, plain.id))?.text === '老大喝咖啡不加糖');

  const r4 = await callTool(B, { name: 'memory_forget', args: { memory_id: plain.id } });
  ok('★ 2e 别人的记忆忘不掉', r4.tr?.body?.toolResult?.[0]?.ok === false, JSON.stringify(r4.tr?.body?.toolResult ?? '').slice(0, 80));
  ok('2e 那条记忆仍然在', !!(await memById(A, plain.id)));
}

// ================================================================ ③ schema 收口
console.log('--- ③ 工具 schema 不再广告假参数 ---');
{
  const { MEMORY_TOOLS } = await import('../apps/server/src/core/tools.ts');
  const search = MEMORY_TOOLS.find((t) => t.name === 'memory_search');
  const insert = MEMORY_TOOLS.find((t) => t.name === 'memory_insert');
  const sp = search?.parameters?.properties ?? {};
  const ip = insert?.parameters?.properties ?? {};
  ok('★ memory_search 不再有 scope / since / until', !sp.scope && !sp.since && !sp.until, Object.keys(sp).join(','));
  ok('★ memory_insert 不再有 scope', !ip.scope, Object.keys(ip).join(','));
}

// ================================================================ ④ 手动补录同口径
console.log('--- ④ 手动补录 API（和 agent 那条路共用 dedupe）---');
{
  const r = await api(`/api/agents/${A.id}/memories`, { method: 'POST', body: JSON.stringify({ text: `${RULES}（手动补录的一份）` }) });
  ok('4a 手动补录成功（action 可以是 created/extended，重点是别动 core）', r.status === 200 && ['created', 'extended', 'bumped'].includes(String(r.body?.action ?? '')), String(r.body?.action ?? ''));
  ok('★★ 4b 手动补录也不会覆盖 core 块', (await coreText(A)) === RULES, (await coreText(A)).slice(0, 30));
}

// ================================================================ 收尾
child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const passed = results.filter(Boolean).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log('\n--- 服务日志尾部 ---');
  console.log(out.split('\n').slice(-25).join('\n'));
}
process.exit(passed === results.length ? 0 : 1);
