// v0.21.12 验收 · 反思开关（`accept-reflect-toggle`）
//
// 这一套盯的是「关掉之后到底哪些路真的停了」：
//   ① **开关本身**：默认开 / 存 settings / 缺键当开 / 非法值当开
//   ② ★★ **三道闸各拦各的**（全关状态下逐个入口验，靠返回形状 + 副作用区分）
//   ③ **手动放行**：关着也能手动跑（六月要的「关掉自动、手动仍能跑」）
//   ④ **source 契约**：必填 + 枚举校验（`'oops'` 要抛 TypeError）
//   ⑤ **基线锚定**：只在「关→开」这一跳做，重复开不锚定，空群不炸
//   ⑥ **接线**：四个调用点各传对 source（打真实路由看账本 detail）
//
// ★★ 为什么要「三处各验一次」而不是只验 reflect()：
//   实测调用顺序是 `tickReflection()` → `shouldReflect()` → `reflect()`（orchestrator.ts:815-819）。
//   只堵 reflect() 的话，前两处照样在涨计数、照样给关灯期间的群建 reflect_state 行
//   —— 界面上看起来「关了」，库里一直在动（小克点的）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-reflect-toggle.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertIsolated } from './lib/isolate.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'reflect-toggle-data');
process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = await freePort(14881);
const BASE = `http://127.0.0.1:${PORT}`;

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
      /* not up */
    }
    await sleep(200);
  }
  return false;
}

console.log('\n=== v0.21.12 反思开关 ===\n');

// ================================================================ ① 开关本身（不起服务，直接测函数）
console.log('--- ① 开关本身（纯函数层）---');
const reflectMod = await import('../apps/server/src/core/reflect.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const db = getDb();

ok('★★ 默认是开的（settings 里没这个键）', reflectMod.readReflectEnabled() === true, String(reflectMod.readReflectEnabled()));
ok('★ 缺键时 raw 是 \'1\'（不是 null —— 决定基线锚定要不要跑）', reflectMod.readReflectEnabledRaw() === '1', reflectMod.readReflectEnabledRaw());
reflectMod.writeReflectEnabled(false);
ok('★ 关掉之后读得到 0', reflectMod.readReflectEnabled() === false, String(reflectMod.readReflectEnabled()));
reflectMod.writeReflectEnabled(true);
ok('★ 再开回来', reflectMod.readReflectEnabled() === true, '');
repo.setSetting('llm.reflect_enabled', { plain: 'oops' });
ok('★ 非法值当开（不炸、不静默关掉）', reflectMod.readReflectEnabled() === true, '');
repo.setSetting('llm.reflect_enabled', { plain: '1' });

// ================================================================ 造数据
const ag = repo.insertAgent({ name: '反思测', handle: `rf${Date.now().toString(36)}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });
const chat = repo.insertChat({ kind: 'group', title: '反思测试群', members: [ag.id] });
const ses = repo.activeSession(chat.id);
for (let i = 0; i < 5; i++) {
  repo.appendMessage({ chatId: chat.id, sessionId: ses.id, senderKind: 'user', senderId: 'user:june', kind: 'text', status: 'done', body: { text: `第 ${i} 句话` } });
}

// ================================================================ ② 三道闸
console.log('\n--- ② 三道闸（全关状态，逐个入口验）---');
reflectMod.writeReflectEnabled(false);
{
  // 闸①：tickReflection —— 新 chat（从没有 reflect_state 行）
  const freshChat = repo.insertChat({ kind: 'group', title: '关灯期间新建', members: [ag.id] });
  const beforeRows = db.prepare('SELECT COUNT(*) n FROM reflect_state').get().n;
  reflectMod.tickReflection(freshChat.id, { tokens: 999, importance: 50 });
  const afterRows = db.prepare('SELECT COUNT(*) n FROM reflect_state').get().n;
  ok('★★ 闸①：关着时 tickReflection 不建 reflect_state 行', afterRows === beforeRows, `${beforeRows} → ${afterRows}`);
  ok('★★ 闸①：而且那个新 chat 的行数仍然是 0（不是「建了但对不上」）', db.prepare('SELECT COUNT(*) n FROM reflect_state WHERE chat_id=?').get(freshChat.id).n === 0, '');

  // 闸②：shouldReflect
  const s = reflectMod.shouldReflect(chat.id);
  ok('★★ 闸②：shouldReflect 返回 false', s.yes === false, String(s.yes));
  ok('★★ 闸②：reason 是「反思已关闭」（不是「未达阈值」——形状要能区分）', s.reason === '反思已关闭', String(s.reason));

  // 闸③：reflect(source=auto)
  const auto = await reflectMod.reflect(chat.id, { source: 'auto' });
  ok('★★ 闸③：source=auto 被拦', auto.ok === false, String(auto.ok));
  ok('★★ 闸③：skipped 全等「反思已关闭」', auto.skipped === '反思已关闭', String(auto.skipped));

  // 闸③：archive（★ 这条最要紧 —— 归档是绕过 shouldReflect() 的那条路）
  const arch = await reflectMod.reflect(chat.id, { source: 'archive' });
  ok('★★ 闸③：source=archive 也被拦（不能漏这条）', arch.ok === false && arch.skipped === '反思已关闭', JSON.stringify(arch).slice(0, 80));

  // 闸③ 放行：manual
  const man = await reflectMod.reflect(chat.id, { source: 'manual' });
  ok('★★ 闸③-放行：source=manual 不被「已关闭」拦（skipped 不等于那句话）', man.skipped !== '反思已关闭', String(man.skipped ?? man.error ?? ''));
  repo.deleteChat(freshChat.id);
}

// ================================================================ ③ source 契约
console.log('\n--- ③ source 契约：必填 + 枚举 ---');
{
  let e1 = null;
  try {
    await reflectMod.reflect(chat.id, undefined);
  } catch (e) {
    e1 = e;
  }
  ok('★★ 不传 opts → 抛 TypeError', e1 instanceof TypeError, e1 ? e1.name : '（没抛）');
  ok('★ 错误信息里列出合法值', /auto\|archive\|manual/.test(String(e1?.message ?? '')), String(e1?.message ?? '').slice(0, 80));

  let e2 = null;
  try {
    await reflectMod.reflect(chat.id, {});
  } catch (e) {
    e2 = e;
  }
  ok('★★ 传了 opts 但没 source → 也抛', e2 instanceof TypeError, e2 ? e2.name : '（没抛）');

  let e3 = null;
  try {
    await reflectMod.reflect(chat.id, { source: 'oops' });
  } catch (e) {
    e3 = e;
  }
  ok('★★ source=\'oops\'（非空非法值）→ 抛 TypeError', e3 instanceof TypeError, e3 ? e3.name : '（没抛 —— 闸被绕过了！）');
}

// ================================================================ ④ 基线锚定
console.log('\n--- ④ 基线锚定（只在「关→开」这一跳）---');
{
  /**
   * 造一个「关闭期间聊了 30 条」的场景：
   * 关灯 → 写 30 条 → 开灯 → 第一次自动反思**不能**包含那 30 条。
   */
  const c2 = repo.insertChat({ kind: 'group', title: '关灯期间聊天', members: [ag.id] });
  const s2 = repo.activeSession(c2.id);
  reflectMod.writeReflectEnabled(false);
  for (let i = 0; i < 30; i++) {
    repo.appendMessage({ chatId: c2.id, sessionId: s2.id, senderKind: 'user', senderId: 'user:june', kind: 'text', status: 'done', body: { text: `关灯期间第 ${i} 条` } });
  }
  const maxSeq = db.prepare('SELECT COALESCE(MAX(seq),0) n FROM messages WHERE chat_id=?').get(c2.id).n;
  const r = reflectMod.writeReflectEnabled(true);
  const row = db.prepare('SELECT reflected_upto_seq FROM reflect_state WHERE chat_id=?').get(c2.id);
  ok('★★ 开灯时把所有 chat 都锚定了一遍（含这期间新建的）', r.anchored >= 2, `anchored=${r.anchored}`);
  ok('★★ 那个群的水位线 = 当前最大 seq（关闭期间那 30 条被跳过了）', row?.reflected_upto_seq === maxSeq, `${row?.reflected_upto_seq} vs ${maxSeq}`);

  // 重复开（幂等）：不能再锚定一次
  for (let i = 0; i < 3; i++) {
    repo.appendMessage({ chatId: c2.id, sessionId: s2.id, senderKind: 'user', senderId: 'user:june', kind: 'text', status: 'done', body: { text: `开灯之后第 ${i} 条` } });
  }
  const before2 = db.prepare('SELECT reflected_upto_seq FROM reflect_state WHERE chat_id=?').get(c2.id).reflected_upto_seq;
  const r2 = reflectMod.writeReflectEnabled(true);
  const after2 = db.prepare('SELECT reflected_upto_seq FROM reflect_state WHERE chat_id=?').get(c2.id).reflected_upto_seq;
  ok('★★ 已经是开的时候再调一次 → 不锚定（anchored=0）', r2.anchored === 0, `anchored=${r2.anchored}`);
  ok('★★ 水位线没被推走（开灯后新写的那 3 条还在待反思区间里）', after2 === before2, `${before2} → ${after2}`);

  // 空群（从来没有消息）
  const empty = repo.insertChat({ kind: 'group', title: '空群', members: [ag.id] });
  reflectMod.writeReflectEnabled(false);
  let threw = null;
  try {
    reflectMod.writeReflectEnabled(true);
  } catch (e) {
    threw = e;
  }
  ok('★ 空群（MAX(seq) 是 NULL）开灯不炸（COALESCE 兜住）', !threw, threw ? threw.message : 'ok');
  const emptyRow = db.prepare('SELECT reflected_upto_seq FROM reflect_state WHERE chat_id=?').get(empty.id);
  ok('★ 空群也被锚成 0', emptyRow?.reflected_upto_seq === 0, String(emptyRow?.reflected_upto_seq));
  repo.deleteChat(c2.id);
  repo.deleteChat(empty.id);
}

// ================================================================ ⑤ 接线（起服务打真实路由）
console.log('\n--- ⑤ 接线：四个调用点各传对 source ---');
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2000));
  child.kill('SIGTERM');
  process.exit(1);
}
{
  const health = await api('/api/health');
  assertIsolated(health.body?.db);

  // GET /api/reflect-enabled
  const st = await api('/api/reflect-enabled');
  ok('★ GET /api/reflect-enabled 有返回', st.status === 200 && typeof st.body.enabled === 'boolean', JSON.stringify(st.body));
  ok('★ 现在是开着（前面锚定那步把它开了）', st.body.enabled === true, '');

  // PUT 关掉
  const off = await api('/api/reflect-enabled', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  ok('★ PUT 关掉成功', off.status === 200 && off.body.enabled === false, JSON.stringify(off.body));
  ok('★★ 关着时 GET 也是 false（不是只有回执说关了）', (await api('/api/reflect-enabled')).body.enabled === false, '');

  // ★ 非法值要拒绝
  const bad = await api('/api/reflect-enabled', { method: 'PUT', body: JSON.stringify({ enabled: 'yes' }) });
  ok('★★ enabled 传非布尔 → 不生效（回 ok:false）', bad.body?.ok === false, JSON.stringify(bad.body));
  ok('★ 而且开关还是关着（没被瞎改）', (await api('/api/reflect-enabled')).body.enabled === false, '');

  // 手动反思：关着也能跑（打真实路由，看 skipped）
  const man = await api(`/api/chats/${chat.id}/reflect`, { method: 'POST', body: '{}' });
  ok('★★ 关着时手动反思路由不被「已关闭」拦', man.status === 200 && man.body?.skipped !== '反思已关闭', JSON.stringify(man.body).slice(0, 100));

  // reflect-state 面板走 reflectStateOf（带 enabled + should）
  const rs = await api(`/api/chats/${chat.id}/reflect-state`);
  ok('★★ 面板数据带 should.reason（说明走的是 reflectStateOf）', typeof rs.body?.should?.reason === 'string', JSON.stringify(rs.body?.should).slice(0, 80));
  ok('★★ 关着时 should.reason 是「反思已关闭」', rs.body?.should?.reason === '反思已关闭', String(rs.body?.should?.reason));
  ok('★ 面板数据带 enabled', rs.body?.enabled === false, String(rs.body?.enabled));
  ok('★ 面板数据带 turns_since / daily_budget（不是只给一个布尔）', typeof rs.body?.turns_since === 'number' && typeof rs.body?.daily_budget_used === 'number', '');

  // 开回来
  await api('/api/reflect-enabled', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  ok('★ 再开回来', (await api('/api/reflect-enabled')).body.enabled === true, '');
}

// ================================================================ ⑥ 源码级接线
console.log('\n--- ⑥ 源码级接线（四个调用点都传了 source）---');
{
  const routesSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/api/routes.ts'), 'utf8');
  const orchSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/orchestrator.ts'), 'utf8');
  ok('★★ 两条归档路由都传了 archive', (routesSrc.match(/source: 'archive'/g) ?? []).length === 2, `命中 ${(routesSrc.match(/source: 'archive'/g) ?? []).length} 处`);
  ok('★★ 手动路由传了 manual', /source: 'manual'/.test(routesSrc), '');
  ok('★★ 自动反思传了 auto', /source: 'auto'/.test(orchSrc), '');
  ok('★ 全库没有「不传第二参数就调 reflect()」的地方', !/reflect\([^,)]+\)(?!\s*\.)/.test(routesSrc.slice(0, 0) + (routesSrc.match(/reflect\([^)]*\)/g) ?? []).join('\n')), '');
  const railSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/rail.ts'), 'utf8');
  ok('★★ RailTab 加了 reflect', /'members' \| 'files' \| 'reflect'/.test(railSrc), '');
  ok('★ 页签取值域有校验函数（坏值回落 members）', /export function normalizeRailTab/.test(railSrc), '');
  ok('★ 三个页签一处定义（RAIL_TABS）', /export const RAIL_TABS/.test(railSrc), '');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Settings.tsx'), 'utf8');
  ok('★★ 全局开关在设置页（不在侧栏）', /api\.setReflectEnabled/.test(settingsSrc), '');
  /**
   * ★ 文案断言要盯**正确的位置**：`indexOf('反思')` 会先命中「长期记忆」那句，
   *   然后截到的是「反思（长期记忆）」标题后的 600 字。这里直接截「关掉之后」那段。
   */
  const reflectCopyStart = settingsSrc.indexOf('关掉之后');
  const reflectCopy = reflectCopyStart >= 0 ? settingsSrc.slice(reflectCopyStart, reflectCopyStart + 400) : '';
  ok('★ 设置页文案说清「这是全局的」', /全局开关/.test(reflectCopy), reflectCopy.slice(0, 60));
}

child.kill('SIGTERM');
await sleep(400);

const pass = results.filter((r) => r.pass).length;
console.log(`\n反思开关：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
db.close();
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(pass === results.length ? 0 : 1);
