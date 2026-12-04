// 表情分组 + 顺序（v0.23.0）
//
// 六月 2026-11-29：「想学 QQ 做分组」「排版参考 B 站那样」。
// 数据是 `settings['stickers.layout'] = { rev, groups: [{id,name,ids}] }`（零 DDL，带乐观并发）。
//
// 这一套盯：
//   A. 纯函数：归一化（去重 / 过滤悬空 / 补默认组 / 默认组永远第一）、rev 递增、冲突异常、组名限长
//   B. 迁移：老 `stickers.order` 能合成默认组，而且**读路径不落库**
//   C. 接口：GET 带 layout、PUT layout 生效、rev 不匹配 409 并回最新、/order 只重排默认组、
//      新建带 groupId 落在那个组、删表情从所有组摘掉
//   D. 源码断言：只有拍平顺序变了才 bump（别为改个组名让全站缓存重来）
//
// 用法：node scripts/accept-sticker-groups.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { readLayout, writeLayout, flattenLayout, groupOf, LayoutConflictError, DEFAULT_GROUP_ID } from '../apps/server/src/core/stickergroups.ts';
import { setSetting, getSetting } from '../apps/server/src/core/repo.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
// ★ 每次跑用独立目录：repo 一被 import 就可能打开库，Windows 上删不掉（EPERM）
const DATA = path.join(ROOT, 'tmp', 'sticker-groups-data-' + process.pid);
const SRV_DATA = path.join(ROOT, 'tmp', 'sticker-groups-srv-' + process.pid);
useDataDir(DATA);
assertIsolated();
const PORT = await freePort(14721);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: SRV_DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return null;
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// ---------------------------------------------------------------- 纯函数
console.log('\n=== 表情分组（v0.23.0）===\n');
console.log('--- ① 纯函数：归一化与迁移 ---');

const empty = readLayout();
ok('★ 空库：只有默认组、rev=0、名字是「默认」', empty.groups.length === 1 && empty.groups[0].id === DEFAULT_GROUP_ID && empty.rev === 0, JSON.stringify(empty));
ok('拍平空布局 = []', flattenLayout(empty).length === 0, '');

// 老版本的手动顺序（v0.22.1 的 stickers.order）应该被合成进默认组
setSetting('stickers.order', { plain: JSON.stringify({ ids: ['a', 'b', 'c'] }) });
const migrated = readLayout(['a', 'b', 'c', 'd']);
ok('★★ 老 `stickers.order` 迁移成默认组（按原顺序）', JSON.stringify(migrated.groups[0].ids) === JSON.stringify(['a', 'b', 'c', 'd']), JSON.stringify(migrated.groups[0].ids));
ok('★★ 迁移是**读路径**做的，没落库（getSetting 里还没有 layout）', !getSetting('stickers.layout')?.plain, String(getSetting('stickers.layout')?.plain ?? 'null'));

const written = writeLayout(
  { groups: [{ id: DEFAULT_GROUP_ID, name: '默认', ids: ['b'] }, { id: 'g1', name: '猫猫', ids: ['a', 'a', 'x'] }] },
  ['a', 'b', 'c', 'd'],
);
ok('★ 写入后默认组永远排第一', written.groups[0].id === DEFAULT_GROUP_ID, written.groups.map((g) => g.id).join(','));
ok('★ 同一张只能在一个组（重复 id 去掉）', JSON.stringify(written.groups[1].ids) === JSON.stringify(['a']), JSON.stringify(written.groups[1].ids));
ok('★ 不存在的 id 被过滤（悬空 id 不进库）', !JSON.stringify(written).includes('"x"'), '');
ok('★ 没提到的贴纸补进默认组尾巴', JSON.stringify(written.groups[0].ids) === JSON.stringify(['b', 'c', 'd']), JSON.stringify(written.groups[0].ids));
ok('★ rev 每次写 +1', written.rev === 1, String(written.rev));

let conflict = null;
try {
  writeLayout({ groups: [{ id: DEFAULT_GROUP_ID, name: '默认', ids: ['a'] }] }, ['a', 'b'], 0);
} catch (e) {
  conflict = e;
}
ok('★★ rev 不匹配抛 LayoutConflictError（路由映射成 409）', conflict instanceof LayoutConflictError && conflict.current.rev === 1, String(conflict?.name));

const longName = writeLayout({ groups: [{ id: 'g2', name: '这是一个特别特别长的分组名字超过二十个字了吧', ids: [] }] }, ['a']);
ok('★ 组名按**字符**截到 20（中文别按字节算）', Array.from(longName.groups[1].name).length === 20, longName.groups[1].name);

ok('groupOf：在组里就返回组 id', groupOf(written, 'a') === 'g1', groupOf(written, 'a'));
ok('groupOf：不在任何组 → 默认组', groupOf(written, 'zzz') === DEFAULT_GROUP_ID, groupOf(written, 'zzz'));

const many = Array.from({ length: 30 }, (_, i) => `s${i}`);
const capped = writeLayout({ groups: many.map((id, i) => ({ id: `g${i}`, name: `组${i}`, ids: [] })) }, many);
ok('★ 组数上限 20（默认组 + 19 个自建）', capped.groups.length === 20, String(capped.groups.length));

// 删除后再读：悬空 id 不再出现
const afterDelete = readLayout(['a', 'b']);
ok('★ 读的时候过滤悬空 id（删掉的贴纸不会留在组里）', !flattenLayout(afterDelete).includes('c'), JSON.stringify(flattenLayout(afterDelete)));

// ---------------------------------------------------------------- 服务端
fs.mkdirSync(SRV_DATA, { recursive: true });
const srv = startServer();
const health = await waitReady();
ok('服务起来了', !!health, health ? `v${health.version}` : srv.getOut().slice(-300));
if (!health) {
  srv.child.kill();
  process.exit(1);
}

async function uploadSticker(label, groupId) {
  const up = await api('/api/upload', { method: 'POST', body: JSON.stringify({ data: PNG.toString('base64'), name: 'x.png' }) });
  const blob = up.body?.blob ?? up.body?.files?.[0]?.blob;
  return api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob, label, groupId }) });
}

console.log('\n--- ② 接口：默认组 + 分组增删 ---');
const s1 = await uploadSticker('[甲]');
const s2 = await uploadSticker('[乙]');
const s3 = await uploadSticker('[丙]');
ok('三张表情都建好了', s1.body?.ok && s2.body?.ok && s3.body?.ok, JSON.stringify([s1.status, s2.status, s3.status]));

let g = await api('/api/stickers');
ok('★ GET /api/stickers 带 layout（rev + groups）', typeof g.body?.layout?.rev === 'number' && Array.isArray(g.body.layout.groups), '');
ok('★ 新建的都在默认组里，且**新加的插最前**', g.body.layout.groups[0].ids[0] === s3.body.sticker.id, JSON.stringify(g.body.layout.groups[0].ids.length));

const id1 = s1.body.sticker.id;
const id2 = s2.body.sticker.id;
const id3 = s3.body.sticker.id;

// 建一个自建组并把 id1 挪进去
const mk = (groups, rev) => api('/api/stickers/layout', { method: 'PUT', body: JSON.stringify({ rev: rev ?? g.body.layout.rev, groups }) });
let r = await mk([{ id: DEFAULT_GROUP_ID, name: '默认', ids: [id3, id2] }, { id: 'g1', name: '猫猫', ids: [id1] }]);
ok('★ PUT layout 生效', r.status === 200 && r.body.ok, `${r.status}`);
g = await api('/api/stickers');
ok('★ 组和组内顺序都存住了', JSON.stringify(g.body.layout.groups.map((x) => [x.id, x.ids])) === JSON.stringify([[DEFAULT_GROUP_ID, [id3, id2]], ['g1', [id1]]]), JSON.stringify(g.body.layout.groups));

// ★ 用**过期**的 rev 再写一次：必须 409，而且把最新布局带回来（客户端好重拉重试）
r = await mk([{ id: DEFAULT_GROUP_ID, name: '默认', ids: [id3, id2] }], g.body.layout.rev - 1);
ok('★★ 旧 rev 再写 → 409，并把最新布局带回来', r.status === 409 && !!r.body?.layout, `${r.status}`);
g = await api('/api/stickers');

// 新建时指定 groupId
const s4 = await uploadSticker('[丁]', 'g1');
g = await api('/api/stickers');
const g1 = g.body.layout.groups.find((x) => x.id === 'g1');
ok('★ 新建带 groupId → 落进那个组的最前', g1.ids[0] === s4.body.sticker.id, JSON.stringify(g1.ids));

// 删除：从所有组摘掉
await api(`/api/stickers/${s4.body.sticker.id}`, { method: 'DELETE' });
g = await api('/api/stickers');
ok('★ 删表情后所有组里都没有它了', !JSON.stringify(g.body.layout.groups).includes(s4.body.sticker.id), '');

// 老的 /order 只重排默认组
const beforeG1 = g.body.layout.groups.find((x) => x.id === 'g1');
r = await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: [id2, id3, id1] }) });
ok('★ 老 /order 接口还能用（v0.22.1 客户端）', r.status === 200 && r.body.ok, `${r.status}`);
g = await api('/api/stickers');
ok('★★ /order 只重排默认组，自建组一动不动', JSON.stringify(g.body.layout.groups.find((x) => x.id === 'g1').ids) === JSON.stringify(beforeG1.ids), JSON.stringify(beforeG1.ids));
ok('★ 默认组按传进来的顺序排好了（不在默认组的 id1 不算）', JSON.stringify(g.body.layout.groups[0].ids) === JSON.stringify([id2, id3]), JSON.stringify(g.body.layout.groups[0].ids));

// 删组：图挪回默认组（客户端做的是「把 ids 搬到默认组再删组」）
const cur = g.body.layout;
const moved = cur.groups.map((x) => (x.id === 'g1' ? { ...x, ids: [] } : x));
const di = moved.findIndex((x) => x.id === DEFAULT_GROUP_ID);
moved[di] = { ...moved[di], ids: [...moved[di].ids, ...cur.groups.find((x) => x.id === 'g1').ids] };
r = await api('/api/stickers/layout', { method: 'PUT', body: JSON.stringify({ rev: cur.rev, groups: moved.filter((x) => x.id !== 'g1') }) });
ok('★ 删组后图还在（挪回默认组尾巴）', r.status === 200 && r.body.layout.groups.length === 1 && r.body.layout.groups[0].ids.length === 3, JSON.stringify(r.body.layout.groups[0].ids));

// ---------------------------------------------------------------- 源码断言
console.log('\n--- ③ 源码断言（防止以后又改成「写一次就全站失效」） ---');
const routesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'api', 'routes.ts'), 'utf8');
ok(
  '★★ 只有拍平顺序变了才 bumpStickersVersion（改个组名不该让全站缓存重来）',
  /if \(JSON\.stringify\(before\) !== JSON\.stringify\(after\)\) bumpStickersVersion\(\)/.test(routesSrc),
  '',
);
ok('★ 但 stickers_changed 广播每次都发（别的标签页要重拉组名）', /broadcast\(\{ t: 'stickers_changed' \}\)/.test(routesSrc), '');
const groupsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'stickergroups.ts'), 'utf8');
ok('★ 读路径不写库（readLayout 里没有 setSetting）', !groupsSrc.slice(groupsSrc.indexOf('export function readLayout'), groupsSrc.indexOf('export function writeLayout')).includes('setSetting'), '');
ok('★ 分组的真源只有一处（writing 都走 writeLayout）', (routesSrc.match(/writeLayout\(/g) ?? []).length === 1, '');

// ---------------------------------------------------------------- 收尾
srv.child.kill();
await sleep(300);

const passed = results.filter((x) => x.pass).length;
const total = results.length;
console.log(`\n表情分组：${passed}/${total} 通过`);
if (passed !== total) {
  console.log('\n失败项：');
  for (const x of results.filter((y) => !y.pass)) console.log(` - ${x.name}`);
}
process.exit(passed === total ? 0 : 1);
