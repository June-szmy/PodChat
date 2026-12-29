// 用户资料卡 + 群编辑 + L3 块调整（v0.11）验收
//
// 这一套盯的是「改名只改了一半」那一类静默失败：
//   ① 资料卡：默认名字是「用户」不是「六月」；字节校验真的拦得住中文
//   ② ★ 改名之后**所有地方**都跟着变（静态段 / 导出 / 摘要 / 反思）——
//      以前「六月」硬编码在 12 处，漏一处就是两套名字并存
//   ③ L3 的 `user` 块删了：core 接口不再回它；存量内容搬进 L2 archival，没丢
//   ④ `persona` 不再被注入两次（以前 staticSegment + renderCoreBlocks 各来一次）
//   ⑤ 群改名 / 换头像；DM 用「agent名 - 备注」的显示规则
//   ⑥ 成员增删的两个边界：DM 不能加人、群不能删空
//
// 用法：node scripts/accept-user-profile.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'user-profile');
const PORT = await freePort(14620);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), raw: text };
  } catch {
    return { status: res.status, body: text, raw: text };
  }
}

async function waitFor(fn, timeout = 40000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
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
  return waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, timeout);
}

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function idle(chatId, timeout = 60000) {
  const t0 = Date.now();
  await sleep(700);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(250);
  }
  return null;
}

async function makeAgent(name, handle) {
  const r = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name, handle, persona: `我是${name}，说话很短。`, provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  return r.status === 200 ? r.body : null;
}

function db() {
  return new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
}

async function main() {
  console.log('\n=== 用户资料卡 + 群编辑 + L3 块调整（v0.11）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const s = startServer();
  const ready = await waitReady();
  ok('冷启动（独立端口 ' + PORT + '）', !!ready);
  if (!ready) {
    console.log('\n[启动失败]\n' + s.getOut().slice(-2000));
    s.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- ① 默认值
  console.log('\n--- ① 资料卡默认值 ---');
  const p0 = await api('/api/user-profile');
  ok('★ 默认名字是「用户」，不是「六月」', p0.body?.profile?.name === '用户', `name=${p0.body?.profile?.name}`);
  ok('默认 bio 为空', p0.body?.profile?.bio === '', JSON.stringify(p0.body?.profile?.bio));
  ok('接口回了 limits（前端要显示 x/20 字节）', p0.body?.limits?.nameBytes === 20 && p0.body?.limits?.bioBytes === 600, JSON.stringify(p0.body?.limits));

  const boot0 = await api('/api/bootstrap');
  ok('★ bootstrap.me 的 name 也来自资料卡（不是硬编码）', boot0.body?.me?.name === '用户', JSON.stringify(boot0.body?.me));
  ok('★ bootstrap.me 的 id 仍是 user:june（**主键不能动**）', boot0.body?.me?.id === 'user:june', String(boot0.body?.me?.id));

  // ---------------------------------------------------------------- ② 字节校验
  console.log('\n--- ② 名字的字节校验（中文 3 字节/字）---');
  const b6 = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '一二三四五六' }) });
  ok('6 个汉字（18 字节）能存', b6.status === 200 && b6.body?.profile?.name === '一二三四五六', `status=${b6.status}`);
  const b7 = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '一二三四五六七' }) });
  ok('★ 7 个汉字（21 字节）被拒（400）', b7.status === 400, `status=${b7.status} ${b7.body?.error ?? ''}`);
  ok(
    '★ 被拒时**没有改动**原名（不是「存了一半」）',
    (await api('/api/user-profile')).body?.profile?.name === '一二三四五六',
    String((await api('/api/user-profile')).body?.profile?.name),
  );
  // 反例：如果用 s.length 判，7 个汉字只有 7 字符，会误判成合规
  ok('（口径说明）7 个汉字 = 7 字符但 21 字节 —— 用 length 判会漏', '一二三四五六七'.length === 7 && Buffer.byteLength('一二三四五六七', 'utf8') === 21, '');

  const empty = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '   ' }) });
  ok('空名字回落到「用户」（不是空字符串）', empty.body?.profile?.name === '用户', String(empty.body?.profile?.name));

  const bioLong = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '用户', bio: '啊'.repeat(201) }) });
  ok('★ bio 超 600 字节被拒（201 个汉字 = 603 字节）', bioLong.status === 400, `status=${bioLong.status}`);

  // ---------------------------------------------------------------- ③ 名字流到各处
  console.log('\n--- ③ 改名之后，所有地方都跟着变 ---');
  await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '阿七', bio: '我是阿七，在测试。' }) });
  const a1 = await makeAgent('知理', `zl${Date.now() % 100000}`);
  const a2 = await makeAgent('千问', `qw${Date.now() % 100000}`);
  ok('建两个 agent', !!a1 && !!a2);

  const ch = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '资料卡测试群', members: [a1.id, a2.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_max: 0 } }),
  });
  const chatId = ch.body?.id;
  ok('建群', !!chatId);

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '收到' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${a1.handle} 说句话` }) });
  await idle(chatId);
  const list1 = await msgs(chatId);
  const agentMsg1 = list1.find((m) => m.senderKind === 'agent' && m.kind === 'text');
  /**
   * ★★★ v1.3.0：`why` 从**列表**里被剥掉了（compact DTO，省 82% 体积），改走详情接口。
   *   这不是回归 —— 见 `core/dto.ts` 的 `compactBody()`。
   *   先保住「列表里确实剥了」，再从详情验「why 还在、内容没丢」。
   */
  ok('★ v1.3.0：列表里 why 被剥掉、留 hasWhy', agentMsg1?.body?.why === undefined && agentMsg1?.body?.hasWhy === true, `hasWhy=${String(agentMsg1?.body?.hasWhy)}`);
  const detail1 = agentMsg1?.id ? await api(`/api/messages/${agentMsg1.id}?full=1&chatId=${chatId}`) : null;
  const why1 = detail1?.body?.message?.body?.why;
  ok('agent 回复带 why（本轮注入了什么）', !!why1, why1 ? '有' : '（没有）');

  // ★ 核心断言要盯「它到底看到了什么」，不能盯 why 里的 token 数。
  //
  //   第一版写的是 `JSON.stringify(why).includes('阿七')` —— 恒假。
  //   因为 `why.segments` 只有 `{ name, tokens }`，**正文根本不进 why**。
  //   这跟 HANDOFF 第 ① 条是同一类错：以为「记了统计」就等于「记了内容」。
  //
  //   所以 v0.11 顺手做了件事：`assemble()` 现在把拼好的静态段正文一并带出来，
  //   turn.ts 写进 `session.stats_json.ctxLast.staticText` —— debug 面板和验收都能读。
  //   （这不只是给测试开的口子：排查「人设注入了两次」那种 bug，能看见真静态段是省时间最多的。）
  const dbg = await api(`/api/chats/${chatId}/debug`);
  const seg = String(dbg.body?.lastContext?.staticText ?? '');
  ok('★ debug 里能读到静态段正文（v0.11 新存的）', seg.length > 0, `${seg.length} 字`);
  ok('★ 静态段里是「阿七」（新名字真的进了 prompt）', seg.includes('阿七'), seg.slice(0, 40).replace(/\n/g, ' / '));
  ok('★★ 静态段里**没有「六月」**（12 处硬编码全改掉了）', seg.length > 0 && !seg.includes('六月'), '');
  ok('★ 静态段里有 bio', seg.includes('我是阿七，在测试'), '');
  ok('★ bio 前面有「本人填的参考信息」的限定（且不含旧的「不是已证实的事实」）', seg.includes('本人填的参考信息') && !seg.includes('不是已证实的事实'), '');
  /**
   * ★ 这条断言第一版写错了：只数 `## 人设` 出现几次。
   *   而重复注入那次的第二份长这样 —— `<persona chars_current="92" chars_limit="600">`，
   *   **完全不含「## 人设」这三个字**，所以变异测试（把过滤去掉）照样 49/49 全绿。
   *
   *   正确验法：`<persona` 这个 XML 标签**一次都不该出现**（persona 只走 `## 人设` 那一段）。
   */
  ok('★★ 静态段里不该有 `<persona>` 块（它只该走 `## 人设` 那一段）', !seg.includes('<persona'), `出现 ${(seg.match(/<persona/g) ?? []).length} 次`);
  ok('★ 静态段里 `## 人设` 标题恰好一次', (seg.match(/^## 人设$/gm) ?? []).length === 1, `出现 ${(seg.match(/^## 人设$/gm) ?? []).length} 次`);
  ok('★ `memory_blocks` 里没有 `<user ` 块了（v0.11 删了）', !seg.includes('<user '), '');

  // 导出 md 里的署名也该是新名字
  const session = (await api(`/api/chats/${chatId}/sessions`)).body?.[0];
  const exp = await api(`/api/sessions/${session.id}/export?format=md`);
  const md = String(exp.body ?? exp.raw ?? '');
  ok('★ 导出的 md 里署名是「阿七」不是「六月」', md.includes('阿七') && !md.includes('六月'), md.slice(0, 60));

  // ---------------------------------------------------------------- ④ persona 不重复
  console.log('\n--- ④ persona 不再被注入两次 ---');
  const coreAPI = await api(`/api/agents/${a1.id}/memories/core`);
  const blocks = coreAPI.body?.blocks ?? [];
  ok('★ core 接口不再回 `user` 块（v0.11 删了）', !blocks.some((b) => b.block === 'user'), blocks.map((b) => b.block).join(','));
  ok('core 接口仅返回 relation / rules 两块（不含 persona）', blocks.length === 2 && !blocks.some((b) => b.block === 'persona'), blocks.map((b) => b.block).join(','));
  const limits = Object.fromEntries(blocks.map((b) => [b.block, b.limit]));
  ok(
    '★ 上限按新口径：relation 2500 / rules 1500（不含 persona）',
    limits.persona === undefined && limits.relation === 2500 && limits.rules === 1500,
    JSON.stringify(limits),
  );

  // 静态段里 persona 只能出现一次 —— 上面那组已经用 staticText 验过了，这里只留一句口径说明
  ok(
    '（口径）persona 原先被注入两次：`## 人设` 一段 + `<persona>` 一块；现在只留前者',
    true,
    '由上面的 staticText 断言兜底',
  );

  // ---------------------------------------------------------------- ⑤ L3 user 块搬迁
  console.log('\n--- ⑤ L3 的 user 块：删了，但内容搬进 L2 archival ---');
  // 手动造一条老库形态的 user 块，重启后看它有没有被搬走
  const dbw = new DatabaseSync(path.join(DATA, 'app.db'));
  const now = Date.now();
  dbw
    .prepare(
      `INSERT INTO memories (id,owner_kind,owner_id,tier,block,text,tags_json,importance,provenance_json,source_kind,hits,last_hit_at,created_at,updated_at,superseded_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL,?,?,NULL)`,
    )
    .run('legacy_user_block', 'agent', a1.id, 'L3_core', 'user', '老大爱吃大白饭', JSON.stringify(['core']), 0.8, null, 'said', now, now);
  dbw.close();

  s.child.kill('SIGTERM');
  await sleep(600);
  const s2 = startServer();
  ok('重启（模拟 migrate 再跑一次）', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const db2 = db();
  const legacy = db2.prepare("SELECT superseded_by FROM memories WHERE id='legacy_user_block'").get();
  const moved = db2.prepare("SELECT tier, block, text, source_kind FROM memories WHERE source_kind='migrated_core' AND owner_id=?").all(a1.id);
  db2.close();
  ok('★ 老的 user 块被标成 superseded（不再当 core 块注入）', String(legacy?.superseded_by ?? '').startsWith('migrated'), String(legacy?.superseded_by ?? '（空）'));
  ok(
    '★★ 内容搬进了 L2 archival，**没丢**',
    moved.some((m) => m.text === '老大爱吃大白饭' && m.tier === 'archival'),
    JSON.stringify(moved),
  );

  const coreAfterRestart = await api(`/api/agents/${a1.id}/memories/core`);
  ok('★ 重启后 core 接口依然不回 user 块（搬迁是幂等的）', !(coreAfterRestart.body?.blocks ?? []).some((b) => b.block === 'user'), '');

  // ---------------------------------------------------------------- ⑥ 群改名 / 头像
  console.log('\n--- ⑥ 群改名 / 换头像 ---');
  const renamed = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ title: '改名后的群' }) });
  ok('改群名', renamed.status === 200 && renamed.body?.title === '改名后的群', String(renamed.body?.title));

  // 造一张 1×1 的 PNG 当头像
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const av = await fetch(`${BASE}/api/chats/${chatId}/avatar`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const avBody = await av.json();
  ok('★ 群头像上传成功', av.status === 200 && !!avBody.avatar_thumb_blob, JSON.stringify(avBody).slice(0, 90));
  const chatAfter = (await api('/api/chats')).body?.find((c) => c.id === chatId);
  ok('★ 头像真的写进了 chat（不是只回了 200）', !!chatAfter?.avatar_thumb_blob, String(chatAfter?.avatar_thumb_blob));

  const notImg = await fetch(`${BASE}/api/chats/${chatId}/avatar`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.from('这不是图') });
  ok('★ 谎报 Content-Type 的非图片被拒（按文件头判）', notImg.status === 415, `status=${notImg.status}`);

  // ---------------------------------------------------------------- ⑦ 成员边界
  console.log('\n--- ⑦ 成员增删的两个边界 ---');
  const dm = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a1.id] }) });
  const dmId = dm.body?.id;
  ok('建一个 DM', !!dmId);
  const dmAdd = await api(`/api/chats/${dmId}/members`, { method: 'POST', body: JSON.stringify({ memberId: a2.id }) });
  ok('★ DM 不能加成员（400，不然私聊就变三人群了）', dmAdd.status === 400, `status=${dmAdd.status}`);

  const a3 = await makeAgent('第三个', `th${Date.now() % 100000}`);
  const addGhost = await api(`/api/chats/${chatId}/members`, { method: 'POST', body: JSON.stringify({ memberId: 'no_such_agent' }) });
  ok('★ 加不存在的 agent 被拒（404）', addGhost.status === 404, `status=${addGhost.status}`);

  // DM 的显示名规则（纯函数，直接 import 前端源码 —— HANDOFF 第 ⑤ 条的老办法）
  const { dmTitle, chatDisplayName } = await import('../apps/web/src/lib/chatname.ts');
  ok('DM 没备注 → 只有 agent 名', dmTitle('知理', null) === '知理', dmTitle('知理', null));
  ok('★ DM 有备注 → 「agent名 - 备注」', dmTitle('知理', '写 podchat 的那个') === '知理 - 写 podchat 的那个', dmTitle('知理', '写 podchat 的那个'));
  ok('备注和 agent 名相同时不重复显示', dmTitle('知理', '知理') === '知理', dmTitle('知理', '知理'));
  ok('备注是空白 → 回落到 agent 名', dmTitle('知理', '   ') === '知理', dmTitle('知理', '   '));
  ok(
    'chatDisplayName 对 DM 走备注规则',
    chatDisplayName({ kind: 'dm', title: '备注A', members: [a1.id] }, [{ id: a1.id, name: '知理' }]) === '知理 - 备注A',
    '',
  );
  ok('chatDisplayName 对群走 title', chatDisplayName({ kind: 'group', title: '群A', members: [] }, []) === '群A', '');

  /**
   * ⑨ 归档（v0.14.3）：左栏「归档文件夹」的接口面。
   * ★ 以前这个按钮没有 onClick；现在补了 UI，这里把「归档 → 不在在用列表 → 恢复」钉住。
   */
  const arc = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ archived: 1 }) });
  const archivedList = (await api('/api/chats?archived=1')).body;
  const activeList = (await api('/api/chats')).body;
  ok(
    '★ 能归档一个会话（出现在 archived=1 列表里）',
    arc.status === 200 && Array.isArray(archivedList) && archivedList.some((c) => c.id === chatId),
    `status=${arc.status}`,
  );
  ok('★ 归档后不在「在用」列表里（左栏不会重复出现）', Array.isArray(activeList) && !activeList.some((c) => c.id === chatId), `在用=${activeList?.length}`);
  const unarc = await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ archived: 0 }) });
  ok('★ 能恢复（归档文件夹 → 恢复）', unarc.status === 200, `status=${unarc.status}`);

  // 删空群成员要被拒
  await api(`/api/chats/${chatId}/members/${a2.id}`, { method: 'DELETE' });
  const lastDel = await api(`/api/chats/${chatId}/members/${a1.id}`, { method: 'DELETE' });
  ok('★ 不能把最后一个 agent 删掉（删空就没人说话了）', lastDel.status === 400, `status=${lastDel.status}`);

  // ---------------------------------------------------------------- ⑧ 用户头像
  console.log('\n--- ⑧ 用户头像 ---');
  const uav = await fetch(`${BASE}/api/user-profile/avatar`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const uavBody = await uav.json();
  ok('★ 用户头像上传成功', uav.status === 200 && !!uavBody.avatar_thumb_blob, JSON.stringify(uavBody).slice(0, 90));
  const pAfter = (await api('/api/user-profile')).body?.profile;
  ok('★ 头像写进了资料卡', !!pAfter?.avatarThumbBlob, String(pAfter?.avatarThumbBlob));
  ok('★ 换了头像名字没被冲掉', pAfter?.name === '阿七', String(pAfter?.name));

  /**
   * ★★ 2026-11-22 补的回归：这一条之前**没有断言**，所以「保存名字把头像冲掉」活了。
   *   根因：PUT /api/user-profile 把 avatarBlob（undefined）也传进 writeUserProfile，
   *   `{...cur, ...patch}` 用 undefined 覆盖了 cur 的头像 → `?? null` 写成 null。
   *   口径：undefined = 这次没动，null = 明确清空。
   */
  const saveName = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: '阿七', bio: '还在' }) });
  const pAfterSave = (await api('/api/user-profile')).body?.profile;
  ok(
    '★★ 保存名字/自我介绍后头像还在（undefined ≠ null）',
    saveName.status === 200 && pAfterSave?.avatarThumbBlob === uavBody.avatar_thumb_blob,
    String(pAfterSave?.avatarThumbBlob),
  );
  const clearAvatar = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ avatarBlob: null, avatarThumbBlob: null }) });
  const pCleared = (await api('/api/user-profile')).body?.profile;
  ok('★ 显式传 null 仍然能移除头像（撤销路径没被误伤）', clearAvatar.status === 200 && pCleared?.avatarThumbBlob === null, String(pCleared?.avatarThumbBlob));

  const uBad = await fetch(`${BASE}/api/user-profile/avatar`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: Buffer.from('nope') });
  ok('用户头像也按文件头判（非图片 415）', uBad.status === 415, `status=${uBad.status}`);

  s2.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (process.argv.includes('--keep')) console.log(`现场留在 ${DATA}`);
  else {
    try {
      if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
