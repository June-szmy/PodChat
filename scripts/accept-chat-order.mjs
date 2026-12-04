// v0.21.12 验收 · 拖动排序**下线**
//
// 背景：v0.21.11 做过「左栏拖动排序」（`settings['ui.chat_order']` + `PUT|DELETE /api/chats/order`）。
// 2026-11-26 六月拍板改成「置顶 + 按活跃排」，**拖动整体下线**。
// 这套从「验它能用」改成「验它真下线了」，同时**保留**纯函数那一半（库还在，12 条守着）。
//
// 三块：
//   ① **纯函数**（保留）：`moveWithin` / `moveIdBefore` / `shiftBy` / `flattenGroups`
//      —— 代码没删，只是零调用；留着是为了以后想回来随时能接，测试也照跑。
//   ② **接口下线**：`PUT` / `DELETE /api/chats/order` **恒返 410 + `{deprecated:true}`**，
//      而且**库里一个字不写**（阴性：调完 `/api/chats` 顺序不变）。
//   ③ **接线反向**：`/api/chats` 与 `/api/bootstrap` 都不再读顺序表；
//      前端 store / ChatList 里那套东西**全删干净**（源码断言，防「接口下线了界面还在拖」）。
//
// ★ 为什么 ③ 必须是「断言不存在」：拖动下线的失败模式不是「功能坏了」，是
//   「换个名字还在」—— 比如把 `reorderChats` 改名接着用。所以要逐项钉死。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-chat-order.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'chatorder-data');
const PORT = await freePort(14871);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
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
async function ready(timeout = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up yet */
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

// ================================================================ ① 纯函数（保留）
console.log('\n=== v0.21.12 拖动排序下线 ===');
console.log('\n--- ① 纯函数（库保留，零调用）---');
const { moveWithin, moveIdBefore, shiftBy, flattenGroups } = await import('../apps/web/src/lib/chatorder.ts');

ok('moveIdBefore：把 c 挪到 a 前', moveIdBefore([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'c', 'a').map((v) => v.id).join() === 'c,a,b', '');
ok('moveIdBefore：同一个人 → 原序不动', moveIdBefore([{ id: 'a' }, { id: 'b' }], 'a', 'a').map((v) => v.id).join() === 'a,b', '');
ok('moveIdBefore：找不到就原样返回（不炸）', moveIdBefore([{ id: 'a' }], 'x', 'a').map((v) => v.id).join() === 'a', '');
ok('moveWithin：相邻互换', moveWithin(['a', 'b', 'c'], 0, 1).join() === 'b,a,c', '');
ok('shiftBy 上移：中间那个上去了', shiftBy([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'b', -1).map((v) => v.id).join() === 'b,a,c', '');
ok('flattenGroups：按组顺序拼一维', flattenGroups(['dm', 'group'], { dm: ['d1', 'd2'], group: ['g1'] }).join() === 'd1,d2,g1', '');
ok('★ flattenGroups：重复 id 只留第一次', flattenGroups(['dm', 'group'], { dm: ['d1'], group: ['d1', 'g1'] }).join() === 'd1,g1', '');
ok('shiftBy 越界不炸（第一个再上移 = 原样）', shiftBy([{ id: 'a' }, { id: 'b' }], 'a', -1).map((v) => v.id).join() === 'a,b', '');
ok('moveWithin 越界不炸', moveWithin(['a', 'b'], 5, 0).join() === 'a,b', '');

const sortSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/chatsort.ts'), 'utf8');
ok('★ 服务端纯函数文件还在（不是删库，是零调用）', /export function mergeChatOrder/.test(sortSrc), '');
ok('★ `settings[\'ui.chat_order\']` 这个键没被改名', /ui\.chat_order/.test(sortSrc), '');

// ================================================================ 起服务
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

let agentSeq = 0;
async function mkDm() {
  agentSeq += 1;
  const tag = `${Date.now().toString(36)}${agentSeq}`;
  const a = (
    await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: `排序测${agentSeq}`, handle: `o${tag}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    })
  ).body;
  const c = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [a.id] }) });
  return c.body.id;
}

const c1 = await mkDm();
await sleep(12);
const c2 = await mkDm();
await sleep(12);
const c3 = await mkDm();

// ================================================================ ② 接口恒 410
console.log('\n--- ② 接口下线：PUT / DELETE 恒返 410 ---');
const beforeOrder = (await api('/api/chats')).body.map((c) => c.id);

const put = await api('/api/chats/order', { method: 'PUT', body: JSON.stringify({ ids: [c1, c3, c2] }) });
ok('★★ PUT /api/chats/order → 410（不是 404、不是 200）', put.status === 410, `status=${put.status}`);
ok('★ 回执带 deprecated:true（前端一眼看得出这是「不要了」不是「坏了」）', put.body?.deprecated === true, JSON.stringify(put.body).slice(0, 120));
ok('★ 回执有说得清的中文错误（老标签页弹出来不是一句英文）', /下线/.test(String(put.body?.error ?? '')), String(put.body?.error ?? '').slice(0, 60));

const del = await api('/api/chats/order', { method: 'DELETE' });
ok('★★ DELETE /api/chats/order → 410', del.status === 410, `status=${del.status}`);
ok('★ DELETE 回执也带 deprecated:true', del.body?.deprecated === true, JSON.stringify(del.body).slice(0, 120));

console.log('\n--- ③ 阴性：调完库里的顺序一个字没变 ---');
const afterOrder = (await api('/api/chats')).body.map((c) => c.id);
ok('★★ 410 之后列表顺序不变（没有半截写入）', afterOrder.join() === beforeOrder.join(), `${afterOrder.slice(0, 3).join(',')}`);
ok('★ 顺序仍然按 updated_at DESC（新建的 c3 在最前）', afterOrder[0] === c3, afterOrder.slice(0, 3).join(','));

console.log('\n--- ④ `/api/chats` 与 `/api/bootstrap` 都不再读顺序表 ---');
ok('★ bootstrap 的 chatOrderRev 恒为 0（字段保留但不再变）', (await api('/api/bootstrap')).body.chatOrderRev === 0, '');
ok('★ bootstrap 带 chatOrderDeprecated:true（明说这功能没了）', (await api('/api/bootstrap')).body.chatOrderDeprecated === true, '');
{
  // 就算库里塞了顺序表，也不该再被读
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  const payload = JSON.stringify({ rev: 9, order: [c1, c2, c3] });
  db.prepare(
    'INSERT INTO settings (key,value_plain) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain',
  ).run('ui.chat_order', payload);
  db.close();
}
const withTable = (await api('/api/chats')).body.map((c) => c.id);
ok('★★ 库里塞一张顺序表也**不生效**（说明真的不读了，不是「碰巧没写」）', withTable.join() === beforeOrder.join(), withTable.slice(0, 3).join(','));
ok('★ 而且 bootstrap 的 rev 还是 0（没被顺序表带偏）', (await api('/api/bootstrap')).body.chatOrderRev === 0, '');

console.log('\n--- ⑤ 坏 JSON 不再决定任何东西（但也不能 500）---');
{
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  db.prepare("UPDATE settings SET value_plain='{oops' WHERE key='ui.chat_order'").run();
  db.close();
}
const broken = await api('/api/chats');
ok('★ 顺序表是坏 JSON → 列表照常出（不 500）', broken.status === 200 && Array.isArray(broken.body), `${broken.status}`);

console.log('\n--- ⑥ 接线反向（源码断言：真删干净了）---');
const readSrc = (...p) => fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', ...p), 'utf8');
const chatListSrc = readSrc('components', 'ChatList.tsx');
const chatListCss = readSrc('components', 'ChatList.module.css');
const storeSrc = readSrc('lib', 'store.ts');
const apiSrc = readSrc('lib', 'api.ts');
const routesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'api', 'routes.ts'), 'utf8');

/**
 * ★★ 源码断言一律**先剥注释再查**：说明「这功能为什么删了」的注释里必然会写到这些名字
 *   （比如「删掉的东西：dragId / overId / dragGroup」），拿原文去查就是自己把自己的注释判红。
 *   剥注释是件有风险的事（`//` 会出现在字符串里），所以这里两个专用剥法都只处理
 *   本项目里实际存在的形态只有两种：单行 `//` 注释与块注释，CSS 那边只有一种块注释。
 */
const stripJsComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const stripCssComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

const chatListCode = stripJsComments(chatListSrc);
const chatListCssCode = stripCssComments(chatListCss);

ok('★★ ChatList 里没有拖拽手柄了（styles.grip 零命中）', !/styles\.grip/.test(chatListCode), '');
ok('★★ ChatList 里没有 draggable 了', !/\bdraggable\b/.test(chatListCode), '');
ok('★ ChatList 里没有 dragId / overId / dragGroup 了', !/dragId|overId|dragGroup/.test(chatListCode), '');
ok('★ ChatList 里没有 onDragOver / onDrop 了', !/onDragOver|onDrop/.test(chatListCode), '');
ok('★★ CSS 里五个拖拽类全没了（grip / rowDragging / rowOver / sortBar / sortReset）', !/\.grip\b|\.rowDragging|\.rowOver|\.sortBar|\.sortReset/.test(chatListCssCode), '');
ok('★★ store 里 reorderChats / resetChatOrder / chatOrderRev 三个成员全删', !/reorderChats|resetChatOrder|chatOrderRev/.test(storeSrc.replace(/\/\*\*[\s\S]*?\*\//g, '')), '');
ok('★★ store 里不再调 api.setChatOrder', !/api\.setChatOrder|api\.resetChatOrder/.test(storeSrc), '');
ok('★ api.ts 那两个字面上标了 @deprecated（保留但明说无效）', /@deprecated v0\.21\.12/.test(apiSrc), '');
ok('★★ 服务端两个路由都是 410（不是 200 也不是 404）', (routesSrc.match(/reply\.code\(410\)/g) ?? []).length >= 2, `命中 ${(routesSrc.match(/reply\.code\(410\)/g) ?? []).length} 处`);
ok('★ 服务端不再调 mergeChatOrder / readChatOrder（下线了就别再读）', !/mergeChatOrder\(|readChatOrder\(/.test(routesSrc), '');

console.log('\n--- ⑦ 阴性：归档行为不受影响 ---');
const arch = await api(`/api/chats/${c1}`, { method: 'PUT', body: JSON.stringify({ archived: 1 }) });
ok('归档一个会话', arch.status === 200, `${arch.status}`);
const listNoArch = (await api('/api/chats')).body.map((c) => c.id);
ok('★ 归档的不在左栏列表里', !listNoArch.includes(c1), `${listNoArch.length} 个`);
const archList = (await api('/api/chats?archived=1')).body.map((c) => c.id);
ok('★ 归档列表能查到它', archList.includes(c1), archList.join(','));

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter((r) => r.pass).length;
console.log(`\n拖动排序下线：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
