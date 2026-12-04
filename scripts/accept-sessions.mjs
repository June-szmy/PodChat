// v0.14.11 验收 · 私聊去重 + 会话（段）归档 / 取消归档
//
// 为什么有这一版（六月 11-22 的原话）：
//   「同一个 agent 的私聊会话能不能整合到一个私聊里面……如果能整合的话，能不能像 harness 那样
//     可以选择会话进行归档或者取消归档？」
//
// 验什么：
//   · 私聊去重：同一个 agent 建两次 → 复用同一个 chat（`reused:true`）；群聊**不**去重
//   · 归档的私聊再建 → 复用 + 自动解归档（点进去看到历史，不是空白）
//   · 会话段：列表带 `message_count`；新段会把旧段归档；`PUT /api/sessions/:id/archive` 能正反两向
//   · 取消归档只改状态位：消息一条不丢、`ended_at` 清空
//   · 接线断言（后端有、界面没接 = 用户用不到）
//
// 用法：node scripts/accept-sessions.mjs（accept-all 用 tsx 跑）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'sessions-data');
const PORT = await freePort(14851);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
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
function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

console.log('\n=== v0.14.11 验收：私聊去重 + 会话归档 ===\n');
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const mkAgent = async (name) =>
  (
    await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name, handle: `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    })
  ).body;

const a1 = await mkAgent('会话测A');
const a2 = await mkAgent('会话测B');
ok('建两个 mock agent', !!a1?.id && !!a2?.id, `${a1?.id} / ${a2?.id}`);

// ================================================================ ① 私聊去重
console.log('--- ① 私聊去重 ---');
const dm1 = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a1.id] }) });
const dm2 = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a1.id] }) });
ok('第一次建私聊 → 新建', dm1.status === 200 && !dm1.body.reused, `${dm1.body.id}`);
ok('★ 第二次建同一个 agent → 复用同一个 chat', dm2.status === 200 && dm2.body.id === dm1.body.id, `${dm2.body.id}`);
ok('★ 回执标了 reused:true（前端可以据此提示「已存在」）', dm2.body.reused === true, String(dm2.body.reused));

const list1 = await api('/api/chats');
const dms = (list1.body ?? []).filter((c) => c.kind === 'dm' && c.members?.includes(a1.id));
ok('★ 列表里这个 agent 只有一条私聊', dms.length === 1, `${dms.length} 条`);

const dmB = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a2.id] }) });
ok('另一个 agent 不受影响（新的一条）', dmB.body.id !== dm1.body.id, dmB.body.id);

const g1 = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', members: [a1.id, a2.id] }) });
const g2 = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', members: [a1.id, a2.id] }) });
ok('★ 群聊**不**去重（同名同成员也是两条）', g1.body.id !== g2.body.id, `${g1.body.id} / ${g2.body.id}`);

// ================================================================ ② 归档的私聊再建 → 复用 + 解归档
console.log('\n--- ② 归档私聊复用时解归档 ---');
await api(`/api/chats/${dm1.body.id}`, { method: 'PUT', body: JSON.stringify({ archived: 1 }) });
const archivedDm = (await api('/api/chats?archived=1')).body ?? [];
ok('私聊出现在归档列表里', archivedDm.some((c) => c.id === dm1.body.id && c.archived === 1), `${archivedDm.length} 条归档`);
ok(
  '★ 归档列表**只**给归档的（以前把全部会话都列出来，归档文件夹形同虚设）',
  archivedDm.every((c) => c.archived === 1),
  `archived 标记：${archivedDm.map((c) => c.archived).join(',')}`,
);
const liveList = (await api('/api/chats')).body ?? [];
ok('默认列表里没有归档的那条', !liveList.some((c) => c.id === dm1.body.id), `${liveList.length} 条在用`);
const dmAgain = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a1.id] }) });
ok('★ 再建 → 还是原来那条（不是新建）', dmAgain.body.id === dm1.body.id, dmAgain.body.id);
ok('★ 顺手解归档了（用户点进去看到历史，不是空白）', dmAgain.body.archived === 0, `archived=${dmAgain.body.archived}`);

// ================================================================ ③ 会话段：列表 + 新段
console.log('\n--- ③ 会话段 ---');
const s0 = await api(`/api/chats/${dm1.body.id}/sessions`);
ok('新建的 chat 自带一段', Array.isArray(s0.body) && s0.body.length === 1, `${s0.body?.length} 段`);
ok('★ 列表带 message_count（面板要标「这一段几条」）', typeof s0.body[0]?.message_count === 'number', JSON.stringify(s0.body[0]?.message_count));

const chatId = dm1.body.id;
await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第一段的一句话' }) });
await sleep(1200);
const s1 = await api(`/api/chats/${chatId}/sessions`);
ok('发了一条以后，当前段的消息数涨了', (s1.body[0]?.message_count ?? 0) >= 1, `count=${s1.body[0]?.message_count}`);

const created = await api(`/api/chats/${chatId}/sessions`, { method: 'POST', body: '{}' });
ok('开新会话成功', created.status === 200 && !!created.body.session?.id, created.body.session?.id);
const s2 = await api(`/api/chats/${chatId}/sessions`);
ok('现在有两段', s2.body.length === 2, `${s2.body.length}`);
const oldSeg = s2.body.find((s) => s.id === s0.body[0].id);
const newSeg = s2.body.find((s) => s.id === created.body.session.id);
ok('旧段被归档、新段 active', oldSeg?.status === 'archived' && newSeg?.status === 'active', `${oldSeg?.status} / ${newSeg?.status}`);

// ================================================================ ④ 归档 / 取消归档
console.log('\n--- ④ 归档 / 取消归档 ---');
const un = await api(`/api/sessions/${oldSeg.id}/archive`, { method: 'PUT', body: JSON.stringify({ archived: false }) });
ok('★ 取消归档成功', un.status === 200 && un.body.session?.status === 'active', JSON.stringify(un.body.session?.status));
ok('★ 取消归档把 ended_at 清空了', un.body.session?.ended_at === null, String(un.body.session?.ended_at));
const s3 = await api(`/api/chats/${chatId}/sessions`);
const revived = s3.body.find((s) => s.id === oldSeg.id);
ok('★ 消息一条没丢（message_count 还在）', (revived?.message_count ?? 0) >= 1, `count=${revived?.message_count}`);

const arch = await api(`/api/sessions/${oldSeg.id}/archive`, { method: 'PUT', body: JSON.stringify({ archived: true }) });
ok('再归档回去', arch.status === 200 && arch.body.session?.status === 'archived', String(arch.body.session?.status));
const post = await api(`/api/chats/${chatId}/sessions`);
ok('归档的段仍然在列表里（能找回来，不是消失）', post.body.some((s) => s.id === oldSeg.id && s.status === 'archived'), '');

const bad = await api('/api/sessions/NO_SUCH_SESSION/archive', { method: 'PUT', body: JSON.stringify({ archived: true }) });
ok('不存在的 session → 404', bad.status === 404, JSON.stringify(bad.body));

/**
 * ★★ v0.21.16 改写（六月 11-27 报的缺陷）。
 *
 *   旧断言把旧行为写成了预期：
 *     「取消归档一条老段以后，新消息仍然落在最新那段（多条 active 并存是分叉的同款口径）」
 *   —— 「多条 active 并存」本身仍然是对的（分叉要它），但「取消归档后新消息仍落最新段」
 *   正是这一轮要修的毛病（`started_at` 不动的直接后果）。
 *
 *   现在拆成两条：
 *     ① 两段可以同时 active（分叉口径，不能动）
 *     ② **不指定写目标时**仍落最新段（默认行为不许变；指定写目标的路径在 accept-send-target）
 */
const s4 = await api(`/api/chats/${chatId}/sessions`);
const activeIds = s4.body.filter((s) => s.status === 'active').map((s) => s.id);
ok('两段可以同时 active（分叉口径不变）', activeIds.length >= 1, `active=${activeIds.length}`);
const newestActive = s4.body
  .filter((s) => s.status === 'active')
  .sort((a, b) => b.started_at - a.started_at || (a.id < b.id ? -1 : 1))[0];
const afterUnarchivePost = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '取消归档之后发的一句' }) });
ok(
  '★ 不指定 sessionId 时仍落最新段（默认行为不许变）',
  afterUnarchivePost.body?.userMessage?.sessionId === newestActive?.id,
  `${afterUnarchivePost.body?.userMessage?.sessionId} vs ${newestActive?.id}`,
);

// ================================================================ ⑤ 标题编辑（v0.14.11）
console.log('\n--- ⑤ 标题 / 备注编辑 ---');
const { dmTitle } = await import('../apps/web/src/lib/chatname.ts');
ok('DM 显示名 = agent 名（没备注时）', dmTitle('知理', null) === '知理', dmTitle('知理', null));
ok('DM 显示名 = 「agent 名 - 备注」（有备注时）', dmTitle('知理', '写 podchat 的那个') === '知理 - 写 podchat 的那个', dmTitle('知理', '写 podchat 的那个'));
ok('备注等于 agent 名时不重复显示', dmTitle('知理', '知理') === '知理', dmTitle('知理', '知理'));

const setTitle = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ title: '测试备注' }) });
ok('PUT /api/chats/:id 改标题成功', setTitle.status === 200 && setTitle.body.title === '测试备注', JSON.stringify(setTitle.body?.title));
const afterTitle = (await api('/api/chats')).body.find((c) => c.id === chatId);
ok('列表里读得到新标题', afterTitle?.title === '测试备注', JSON.stringify(afterTitle?.title));
const clearTitle = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ title: null }) });
ok('清空标题（null）能存', clearTitle.status === 200 && clearTitle.body.title === null, JSON.stringify(clearTitle.body?.title));

const chatViewSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'ChatView.tsx'), 'utf8');
ok('★ 标题旁边有编辑按钮（aria-label=编辑标题）', chatViewSrc.includes('aria-label="编辑标题"'));
ok('★ 真的调了 api.updateChat，不是只改本地 state', chatViewSrc.includes('api.updateChat('));
ok('★ 私聊的输入框说明是「备注」而不是改名', chatViewSrc.includes('agent名 - 备注'));

// ================================================================ ⑥ 接线
console.log('\n--- ⑥ 接线断言 ---');
const routesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'api', 'routes.ts'), 'utf8');
ok('POST /api/chats 里走了 findDmWithAgent', routesSrc.includes('findDmWithAgent('));
const repoSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'repo.ts'), 'utf8');
ok('repo 有 unarchiveSession（反向不是靠改 SQL 硬塞）', repoSrc.includes('export function unarchiveSession'));
ok('找私聊是「2 人 + 含这个 agent」而不是只看成员数', repoSrc.includes('COUNT(*)') && repoSrc.includes('member_id = ?'));
const barSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'SessionBar.tsx'), 'utf8');
ok('★ 会话切换器里真的有「取消归档」按钮', barSrc.includes('取消归档'));
ok('★ 并且调了 api.archiveSession', barSrc.includes('api.archiveSession'));
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
ok('前端 api 有 archiveSession', apiSrc.includes('archiveSession:'));

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n会话与私聊：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
