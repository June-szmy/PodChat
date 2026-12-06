// accept-ext-admin —— 外部 agent 的 L3 辅助管理（v1.1 批 3）
//
// 验 `stats`（读统计）/ `note`（写笔记）两道新能力，重点是**权限矩阵**和**不越界**：
//   ① 两级开关的 4 种组合（全局 ∧ 本群，都要为真）
//   ② 笔记**不进 L1 上下文**（`capHandoffNotes` 会丢掉非 handoff 的 system_note）
//   ③ 笔记的幂等窗口**独立**（不受发言量影响）
//   ④ 双检：全局开着、到写之前这个群被关掉 → 必须拒（不落笔记）
//   ⑤ 审计：成功/失败都写，且不含正文
//   ⑥ 统计只回聚合数字，不回原文；unpriced 照旧透出
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-admin-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14641);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const json = (b) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

let ready = null;
for (let i = 0; i < 150; i++) {
  try {
    const h = await api('/api/health');
    if (h.status === 200) {
      ready = h.body;
      break;
    }
  } catch {
    /* not up */
  }
  await sleep(200);
}

const auditFile = path.join(DATA, 'audit', 'ext-admin.jsonl');
const readAudit = () => {
  try {
    return fs
      .readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
};

try {
  ok('服务起来', ready?.schema?.version === 14, JSON.stringify(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });

  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '管理探针', handle: 'adminprobe', kind: 'external' }) });
  const key = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id }) });
  const secret = key.body.secret;
  const H = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };

  const mkChat = async (admin) =>
    (
      await api('/api/chats', {
        method: 'POST',
        ...json({
          kind: 'group',
          title: `管理验收 ${admin ? 'on' : 'off'} ${Date.now()}`,
          members: [ag.body.id],
          rules: { speak_policy: 'pooled', pool_size: 1, agent_can_pass: false, external_admin: admin },
        }),
      })
    ).body;

  const chatOff = await mkChat(false);
  const chatOn = await mkChat(true);

  // ---------------------------------------------------------------- ① 权限矩阵
  console.log('\n--- ① 两级开关矩阵 ---');

  // 全局关 + 群开
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: false }) });
  const g0c1 = await api(`/api/ext/chats/${chatOn.id}/stats`, { headers: H });
  ok('全局关 + 群开 → 403 EXT_ADMIN_OFF', g0c1.status === 403 && g0c1.body?.error === 'EXT_ADMIN_OFF', JSON.stringify(g0c1.body));

  // 全局开 + 群关
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: true }) });
  const g1c0 = await api(`/api/ext/chats/${chatOff.id}/stats`, { headers: H });
  ok('全局开 + 群关 → 403 EXT_ADMIN_OFF_CHAT', g1c0.status === 403 && g1c0.body?.error === 'EXT_ADMIN_OFF_CHAT', JSON.stringify(g1c0.body));

  // 全局开 + 群开
  const g1c1 = await api(`/api/ext/chats/${chatOn.id}/stats?days=7`, { headers: H });
  ok('全局开 + 群开 → 200', g1c1.status === 200, JSON.stringify(g1c1.body).slice(0, 120));

  // 全局关 + 群关
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: false }) });
  const g0c0 = await api(`/api/ext/chats/${chatOff.id}/stats`, { headers: H });
  ok('全局关 + 群关 → 403', g0c0.status === 403);
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: true }) });

  // ---------------------------------------------------------------- ② 统计形状
  console.log('\n--- ② 统计只回聚合 ---');
  {
    // 先造点消息
    await api(`/api/ext/chats/${chatOn.id}/messages`, { method: 'POST', ...json({ text: '统计探针一', trigger: 'none' }), headers: H });
    await api(`/api/ext/chats/${chatOn.id}/messages`, { method: 'POST', ...json({ text: '统计探针二', trigger: 'none' }), headers: H });
    const s = await api(`/api/ext/chats/${chatOn.id}/stats?days=7`, { headers: H });
    const b = s.body ?? {};
    ok('有 messages.total / byKind / perDay', typeof b.messages?.total === 'number' && !!b.messages?.byKind && Array.isArray(b.messages?.perDay));
    ok('有 speakers / rounds / cost / members', Array.isArray(b.speakers) && !!b.rounds && !!b.cost && !!b.members);
    ok('cost 带 unpriced 布尔', typeof b.cost?.unpriced === 'boolean');
    ok('members 分 hosted / external', typeof b.members?.hosted === 'number' && b.members?.external === 1, JSON.stringify(b.members));
    const raw = JSON.stringify(b);
    ok('★ 统计里**没有正文**（不回原文）', !raw.includes('统计探针'), '只回聚合数');
    ok('days 被夹到 1..90', (await api(`/api/ext/chats/${chatOn.id}/stats?days=9999`, { headers: H })).body?.days === 90);
  }

  // ---------------------------------------------------------------- ③ 笔记
  console.log('\n--- ③ 笔记 ---');
  {
    const n1 = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: '这是一条外部笔记', kind: 'todo', clientMsgId: 'n-1' }), headers: H });
    ok('写笔记 200', n1.status === 200 && !!n1.body?.messageId, JSON.stringify(n1.body).slice(0, 120));

    const n2 = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: '这是一条外部笔记', kind: 'todo', clientMsgId: 'n-1' }), headers: H });
    ok('★ 同 clientMsgId 重发 → deduped，不写重', n2.body?.deduped === true && n2.body?.messageId === n1.body?.messageId, JSON.stringify(n2.body));

    // 幂等窗口独立：灌一堆发言后，同一个 clientMsgId 仍然认得出来
    for (let i = 0; i < 8; i += 1) {
      await api(`/api/ext/chats/${chatOn.id}/messages`, { method: 'POST', ...json({ text: `灌水 ${i}`, trigger: 'none' }), headers: H });
    }
    const n3 = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: '这是一条外部笔记', kind: 'todo', clientMsgId: 'n-1' }), headers: H });
    ok('★ 灌了 8 条发言后幂等仍命中（窗口独立）', n3.body?.deduped === true, JSON.stringify(n3.body));

    const empty = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: '  ' }), headers: H });
    ok('空文本 400', empty.status === 400);
    const tooLong = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: 'x'.repeat(501) }), headers: H });
    ok('超过 500 字 400', tooLong.status === 400);
    const badKind = await api(`/api/ext/chats/${chatOn.id}/note`, { method: 'POST', ...json({ text: 'ok', kind: 'nope' }), headers: H });
    ok('非法 kind 400', badKind.status === 400);

    // 群关时不能写
    const offNote = await api(`/api/ext/chats/${chatOff.id}/note`, { method: 'POST', ...json({ text: '不该写进去' }), headers: H });
    ok('★ 群关时笔记 403（写不进去）', offNote.status === 403, JSON.stringify(offNote.body));
  }

  // ---------------------------------------------------------------- ④ 笔记不进 L1
  console.log('\n--- ④ 笔记不进 agent 上下文 ---');
  {
    /**
     * 直接问服务端的上下文装配：把笔记写进去，然后看 L1 里有没有它。
     * ★ 这里走 repo 的真实函数（`capHandoffNotes` 是唯一的过滤器），不打补丁。
     */
    const { capHandoffNotes } = await import('../apps/server/src/core/context.ts');
    const items = [
      { kind: 'text', body: { text: '用户说的话' } },
      { kind: 'system_note', body: { text: '这是一条外部笔记', systemKind: 'external_note' } },
      { kind: 'system_note', body: { text: '交接 note', handoff: true } },
    ];
    const kept = capHandoffNotes(items, 4);
    const keptTexts = kept.map((m) => m.body.text);
    ok('★ 外部笔记被丢掉（不进 L1）', !keptTexts.includes('这是一条外部笔记'), JSON.stringify(keptTexts));
    ok('交接 note 仍然保留（不受影响）', keptTexts.includes('交接 note'));
    ok('普通消息保留', keptTexts.includes('用户说的话'));
  }

  // ---------------------------------------------------------------- ⑤ 审计
  console.log('\n--- ⑤ 审计 ---');
  {
    await sleep(400);
    const rows = readAudit();
    ok('审计有 stats 行', rows.some((r) => r.action === 'stats'), `actions=${[...new Set(rows.map((r) => r.action))].join(',')}`);
    ok('审计有 note 行', rows.some((r) => r.action === 'note'));
    ok('★ 权限被拒也写审计（reason 是 admin_off_*）', rows.some((r) => (r.reason === 'admin_off_global' || r.reason === 'admin_off_chat') && r.ok === false));
    ok('★ 审计不含笔记正文', !fs.readFileSync(auditFile, 'utf8').includes('这是一条外部笔记'));
  }

  // ---------------------------------------------------------------- ⑥ /me 报能力
  console.log('\n--- ⑥ /me 报当前能力 ---');
  {
    const off = await api('/api/ext/me', { headers: H });
    ok('/me 带 channel.admin', typeof off.body?.channel?.admin === 'boolean', JSON.stringify(off.body?.channel));
    await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: false }) });
    const off2 = await api('/api/ext/me', { headers: H });
    ok('★ 关掉后 /me 如实说 admin=false', off2.body?.channel?.admin === false);
    await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: true }) });
  }

  // 还原
  await api('/api/external/settings', { method: 'PUT', ...json({ allowAdmin: false }) });
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  try {
    child.kill('SIGKILL');
  } catch {
    /* 已退 */
  }
}

const bad = results.filter((r) => !r.pass);
console.log(`外部辅助管理：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  if (boot) console.log(`\n--- boot tail ---\n${boot.slice(-1200)}`);
  process.exit(1);
}
