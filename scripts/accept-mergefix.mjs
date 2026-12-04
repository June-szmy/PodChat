// v0.21.18 验收 · v0.21.17 合并点两个回归
//  ① R1：`disablePass`（min_speakers 强开口）这条路回了 `[pass]`，字面量必须留档，
//         不能变成空正文 + empty_completion（契约在 turn.ts 的 TurnOptions 注释里）
//  ② R2：第 1 跳说过话 → 第 2 跳请求失败时，`（生成失败：…）` 不许混进 `body.text`，
//         要单独落 `body.error.note`；`chars` 不许把服务端文案算成模型写的字
//  ③ R2 延伸：纯零输出失败时 L1 不能留空 assistant 行（补齐一句固定人话）
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-mergefix.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'mergefix-data');
const PORT = await freePort(14970);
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
  await sleep(400);
  while (Date.now() - t0 < timeout) {
    const list = await listMsgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(200);
  }
  return null;
}

console.log('\n=== v0.21.18 验收：v0.21.17 合并点两个回归 ===\n');

/**
 * ★ 纯函数先测（在起服务之前、用独立 DATA_DIR，别跟服务进程抢同一个库）：
 *   ① L1 渲染：纯零输出失败必须给一句人话，不能是空 assistant 行；
 *   ② 老数据兼容：v0.21.17 合并进来的段尾占位句，`realProducedText` 必须剥掉。
 */
{
  const UNIT_DATA = path.join(ROOT, 'tmp', 'mergefix-unit');
  fs.rmSync(UNIT_DATA, { recursive: true, force: true });
  process.env.DATA_DIR = UNIT_DATA;
  const { renderMessageText } = await import('../apps/server/src/core/context.ts');
  const { realProducedText } = await import('../apps/server/src/core/continuepoint.ts');
  const l1 = renderMessageText({ status: 'error', body: { text: '', error: { code: 'TIMEOUT', message: 'x' } } });
  ok('★★ 纯零输出失败的 L1 渲染是一句人话（不是空串）', /这一轮生成失败/.test(l1), JSON.stringify(l1));
  const legacyMerged = realProducedText({ text: '我说的话\n\n（生成失败：STREAM 上游断流（60s））' });
  ok('★ 老数据（合并进来的段尾占位句）要被剥掉', legacyMerged === '我说的话', JSON.stringify(legacyMerged));
  const withNote = realProducedText({ text: '我说的话\n\n（生成失败：STREAM x）', error: { note: '（生成失败：STREAM x）' } });
  ok('★ 新数据（error.note 后缀）也要能被剥掉', withNote === '我说的话', JSON.stringify(withNote));
  fs.rmSync(UNIT_DATA, { recursive: true, force: true });
}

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
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '合并点', handle: uniqueHandle('mrg'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body.id;

/** 建一个「全员 pass 且 min_speakers>=1 → 强开口」的群 */
const chatForced = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({
    kind: 'group',
    title: '强开口验收',
    members: [agentId],
    rules: { speak_policy: 'pooled', pool_size: 1, max_speakers_per_round: 1, min_speakers: 1, agent_can_pass: true, auto_continue: false, gate_mode: 'off' },
  }),
});
const chatId = chatForced.body.id;
/** 普通私聊：验 R2 */
const chatDm = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const dmId = chatDm.body.id;
ok('建 agent + 两个会话', !!agentId && !!chatId && !!dmId, `${chatId} / ${dmId}`);

async function script(list) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of list) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
async function say(chatId2, text) {
  const before = new Set((await listMsgs(chatId2)).map((m) => m.id));
  await api(`/api/chats/${chatId2}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  const list = (await idle(chatId2)) ?? [];
  const fresh = list.filter((m) => m.senderKind === 'agent' && !before.has(m.id));
  return { list, fresh, msg: fresh.filter((m) => m.kind === 'text').pop() ?? fresh.pop() };
}

const TOOL = { name: 'write_file', args: { path: 'self/mrg-probe.md', text: 'hi' } };

// ================================================================ R1 disablePass
console.log('--- R1 min_speakers 强开口：模型仍回 [pass] ---');
await script([{ pass: true }, { pass: true }]);
const r1 = await say(chatId, '随便说点什么');
const forced = r1.fresh.filter((m) => m.kind === 'text').pop() ?? r1.msg;
const b1 = String(forced?.body?.text ?? '');
ok('★ R1 强开口那条的正文是 [pass] 字面量（不是空串）', b1 === '[pass]', JSON.stringify(b1));
ok('★ R1 不再被压成 empty_completion', forced?.body?.turn_outcome !== 'empty_completion', JSON.stringify(forced?.body?.turn_outcome ?? ''));
ok('★ R1 delivered 判真（说过话的语义要保住）', forced?.body?.delivered !== false, JSON.stringify(forced?.body?.delivered ?? ''));

// ================================================================ R2 占位句
console.log('--- R2 第 1 跳说话 → 第 2 跳请求失败 ---');
await script([{ text: '【第一跳】我先看看', toolCall: TOOL }, { error: { code: 'STREAM', message: 'upstream boom' } }]);
const r2 = await say(dmId, '看看文件');
const m2 = r2.msg;
const b2 = String(m2?.body?.text ?? '');
ok('★★ R2 正文只留模型真说的话（没有「（生成失败：」）', b2 === '【第一跳】我先看看', JSON.stringify(b2));
ok('★ R2 失败说明单独落在 error.note', /^（生成失败：STREAM/.test(String(m2?.body?.error?.note ?? '')), String(m2?.body?.error?.note ?? '').slice(0, 40));
const chars = Number(m2?.body?.error?.chars ?? -1);
ok('★ R2 error.chars 不含服务端文案（只数真说的话）', chars === '【第一跳】我先看看'.length, `chars=${chars}`);

// ================================================================ R2 延伸：L1 不留空行
console.log('--- R2 延伸：纯零输出失败时 L1 的一句人话 ---');
await script([{ error: { code: 'STREAM', message: 'nothing at all' } }, { text: '下一轮正常' }]);
const r3 = await say(dmId, '这一轮会挂');
ok('★ 纯失败那条正文为空（占位句不再进 body.text）', String(r3.msg?.body?.text ?? '') === '', JSON.stringify(String(r3.msg?.body?.text ?? '').slice(0, 30)));
/**
 * ★ 失败那条自己不在自己的上下文里（装配发生在 turn 开跑之前），所以再发一句，
 *   让下一轮的 L1 把它装进去。断言看的是 turn 的正文合并结果（上面 R2 三条已经覆盖），
 *   这里只做一次「再发一句不炸」的连通性收口。
 */
await script([{ text: '下一轮正常' }]);
const r4 = await say(dmId, '再来一句');
ok('★ 失败之后下一轮照常跑通（没把会话搞坏）', String(r4.msg?.body?.text ?? '') === '下一轮正常', JSON.stringify(String(r4.msg?.body?.text ?? '').slice(0, 20)));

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
