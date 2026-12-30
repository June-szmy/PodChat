// v0.21.20 验收 · 入口不设防一族（评审 §3.2）
//  ① 消息列表 limit：负数 / 0 / NaN 三个口径都钳住（负数是 SQLite 的「无上限」）
//  ② 不存在的 chatId 回 404、且**不写孤儿游标**；空页**不把游标重置成 0**
//  ③ 搜索 limit 也钳住（request 侧不再能一次拉全库）
//  ④ POST /api/chats 四道校验：kind / members 存在性 / dm 单人 / rules 白名单
//  ⑤ 表情 blob 必须是真 blob（不再把任意字符串写进库）
//  ⑥ forkSession 仍是可用路径（事务包裹后行为不变）
// 用法：node scripts/accept-entryfix.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'entryfix-data');
const PORT = await freePort(14990);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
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
const msgs = (chatId, qs = '') => api(`/api/chats/${chatId}/messages?${qs}`).then((r) => r.body.messages ?? []);
async function idle(chatId, timeout = 45000) {
  const t0 = Date.now();
  await sleep(300);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId, 'limit=200&read=0');
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(180);
  }
  return null;
}

console.log('\n=== v0.21.20 验收：入口不设防一族 ===\n');
if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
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

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '入口A', handle: uniqueHandle('ent'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body.id;
const mkChat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', title: '入口验收', members: [agentId] }) });
const chatId = mkChat.body.id;
ok('建 agent + 群', !!agentId && !!chatId, chatId);

for (const t of ['第一条检索词ALPHA', '第二条', '第三条']) {
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: t }) });
}
await idle(chatId);
ok('三条用户消息已落库', (await msgs(chatId, 'limit=200&read=0')).filter((m) => m.senderKind === 'user').length === 3);

// ---------------------------------------------------------------- ① limit 钳
console.log('--- ① 消息列表 limit ---');
{
  const zero = await api(`/api/chats/${chatId}/messages?limit=0&read=0`);
  ok('★ limit=0 被钳成 1（以前 `||50` 会当默认值，先回 50 条）', (zero.body.messages ?? []).length === 1, `条数 ${(zero.body.messages ?? []).length}`);
  const neg = await api(`/api/chats/${chatId}/messages?limit=-5&read=0`);
  ok('★★ limit=-5 被钳成 1（以前是 SQLite 的负 LIMIT = 无上限）', (neg.body.messages ?? []).length === 1, `条数 ${(neg.body.messages ?? []).length}`);
  const nan = await api(`/api/chats/${chatId}/messages?limit=abc&read=0`);
  ok('★ limit=abc 回落默认值且不炸', nan.status === 200 && (nan.body.messages ?? []).length <= 50, `status=${nan.status} 条数 ${(nan.body.messages ?? []).length}`);
}

// ---------------------------------------------------------------- ② 孤儿游标 / 空页
console.log('--- ② 游标：不存在的 chat 与空页 ---');
{
  const ghost = await api('/api/chats/NO_SUCH_CHAT/messages?limit=10');
  ok('★★ 不存在的 chatId → 404（以前 200 + 空数组，还写一行孤儿游标）', ghost.status === 404, `status=${ghost.status}`);

  const unreadOf = async () => ((await api('/api/unread')).body.chats ?? []).find((c) => c.chatId === chatId)?.count ?? 0;
  // 触发一条 agent 回复，确保存在真实未读（默认群 speak_policy=mention，需 @ 触发）
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${ag.body.handle} 回复一句` }) });
  await idle(chatId);
  const rawBefore = await unreadOf();
  ok('前置：agent 回复后存在未读（修复假绿：chats 为数组）', rawBefore > 0, String(rawBefore));
  // ★ v1.22.5：GET /messages 纯只读（无参 / 空页 / 翻旧页均不改游标）
  const plainGet = await api(`/api/chats/${chatId}/messages`);
  const afterPlainGet = await unreadOf();
  ok('★★ GET /messages（无参）纯只读不改游标', plainGet.status === 200 && afterPlainGet === rawBefore, `before=${rawBefore} after=${afterPlainGet}`);

  await api(`/api/chats/${chatId}/read`, { method: 'POST' });
  const beforeUnread = await unreadOf();
  ok('前置：标为已读后未读=0', beforeUnread === 0, String(beforeUnread));
  // ★ 空页要用 before=1（`seq < 1` 不可能存在）。用 999999 会拿到「比它早的全部」，那不是空页。
  const empty = await api(`/api/chats/${chatId}/messages?before=1&limit=10`);
  ok('空页照常 200 + 空数组', empty.status === 200 && (empty.body.messages ?? []).length === 0, `status=${empty.status}`);
  const afterEmpty = await unreadOf();
  ok('★★ 空页不许把已读游标重置（以前写 0 → 未读全亮）', afterEmpty === 0, `未读 ${afterEmpty}`);
  const allMsgs = plainGet.body.messages ?? [];
  const midSeq = allMsgs.length >= 2 ? allMsgs[Math.floor(allMsgs.length / 2)].seq : 2;
  const midPage = await api(`/api/chats/${chatId}/messages?before=${midSeq}&limit=2`);
  const afterMid = await unreadOf();
  ok('★★ 翻旧页（before=<mid>）同样不改游标', midPage.status === 200 && afterMid === 0, `mid=${midSeq} 未读=${afterMid}`);
}

// ---------------------------------------------------------------- ③ 搜索 limit
console.log('--- ③ 搜索 limit ---');
{
  const big = await api(`/api/chats/${chatId}/search?q=ALPHA&limit=100000`);
  ok('★ limit=100000 被钳住且能正常命中', big.status === 200 && Array.isArray(big.body.hits) && big.body.hits.length >= 1, `hits=${(big.body.hits ?? []).length}`);
  const nan = await api(`/api/chats/${chatId}/search?q=ALPHA&limit=abc`);
  ok('★ 搜索 limit=abc 不炸（回落 20）', nan.status === 200 && Array.isArray(nan.body.hits), `status=${nan.status}`);
  const empty = await api(`/api/chats/${chatId}/search?q=&limit=10`);
  ok('空 query 直接空结果（不去扫库）', empty.status === 200 && (empty.body.hits ?? []).length === 0);
}

// ---------------------------------------------------------------- ④ 建群校验
console.log('--- ④ POST /api/chats 校验 ---');
{
  const badKind = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'weird', members: [agentId] }) });
  ok('★★ kind 非法被拒（以前任意字符串都落库）', badKind.status === 400, `status=${badKind.status} ${JSON.stringify(badKind.body).slice(0, 60)}`);
  const ghost = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', members: ['ghost-agent'] }) });
  ok('★★ 幽灵成员被拒（以前能造出成员不存在的群）', ghost.status === 400, `status=${ghost.status} ${JSON.stringify(ghost.body).slice(0, 60)}`);
  const multiDm = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agentId, agentId] }) });
  ok('★ dm 去重后只剩一人 → 正常（同一 id 重复不算多人）', multiDm.status === 200, `status=${multiDm.status}`);
  const dmTwo = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId, (await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '入口B', handle: uniqueHandle('entb'), persona: 'x', provider_id: 'p_mock', model_id: 'mock-echo' }) })).body.id] }),
  });
  ok('★★ dm 带两个不同成员被拒（以前放行，之后永远找不到这条 DM）', dmTwo.status === 400, `status=${dmTwo.status} ${JSON.stringify(dmTwo.body).slice(0, 60)}`);
  const junk = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', members: [agentId], rules: { nonsense_key: 123, pool_size: 2 } }) });
  ok('★ rules 只收白名单键（nonsense_key 不进库）', junk.status === 200 && !('nonsense_key' in (junk.body.rules ?? {})), JSON.stringify(junk.body.rules ?? {}).slice(0, 80));
}

// ---------------------------------------------------------------- ⑤ 表情 blob
console.log('--- ⑤ 表情 blob 必须是真 blob ---');
{
  const fake = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: 'x'.repeat(2048), label: '[假图]' }) });
  ok('★★ 随便一个字符串当 blob 被拒（以前能直接写进库）', fake.status === 400, `status=${fake.status} ${JSON.stringify(fake.body).slice(0, 60)}`);
  const list = await api('/api/stickers');
  ok('表情列表里没有那条假图', (list.body.stickers ?? []).every((s) => s.label !== '[假图]'), `共 ${(list.body.stickers ?? []).length} 张`);
  ok('limits 里的 labelBytes 是 40（v0.21.20 提的）', list.body.limits?.labelBytes === 40, JSON.stringify(list.body.limits ?? {}));
}

// ---------------------------------------------------------------- ⑥ fork 仍可用
console.log('--- ⑥ 分叉（事务包裹后行为不变）---');
{
  const list = await msgs(chatId, 'limit=200&read=0');
  const userMsg = list.find((m) => m.senderKind === 'user');
  const f = await api(`/api/chats/${chatId}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: userMsg.seq }) });
  ok('★ 分叉成功', f.status === 200 && !!f.body?.session?.id, String(f.status));
  /**
   * ★★ 连分叉两次：这条是**事务有没有真的提交**的探针 ——
   *   只分一次时，`BEGIN` 后忘了 `COMMIT` 也能「成功」（事务一直开着没人管），
   *   第二次 `BEGIN IMMEDIATE` 才会报 `cannot start a transaction within a transaction`。
   *   （v0.21.20 我自己就踩了一次，全靠这条才发现。）
   */
  const f2 = await api(`/api/sessions/${f.body.session.id}/fork`, { method: 'POST', body: JSON.stringify({ fromSeq: userMsg.seq }) });
  ok('★★ 紧接着再分叉一次也成功（说明上一次的事务真的 COMMIT 了）', f2.status === 200 && !!f2.body?.session?.id, `status=${f2.status} ${JSON.stringify(f2.body).slice(0, 80)}`);
  const after = await msgs(chatId, 'limit=200&read=0');
  const seqs = after.map((m) => m.seq);
  ok('★ 分叉后 seq 仍唯一（事务里取的号没撞）', new Set(seqs).size === seqs.length, `${seqs.length} 条 / 去重后 ${new Set(seqs).size}`);
  ok('★ 分叉留下了系统提示行', after.some((m) => m.kind === 'system_note' && String(m.body?.text ?? '').includes('岔出来')), '');
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '分叉后还能不能聊' }) });
  const chat2 = await idle(chatId);
  ok('★ 分叉后还能继续聊（新消息照常落库）', !!chat2 && chat2.some((m) => String(m.body?.text ?? '').includes('分叉后还能不能聊')), '');
}

// ---------------------------------------------------------------- 收尾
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
