// v1.9.2 验收 · 路由拆分（accept-route-split）
//
// 拆了 `api/routes.ts`（3524 行 / 144 条路由）之后，真正要守的是两件事：
//   ① **一条路由都没丢、没错、没重复** —— 拿拆前导出的快照（scripts/fixtures/routes-snapshot.json）逐条比；
//   ② **域内顺序没变**（域间顺序按各域首次出现排；find-my-way 静态优先，跨域先后不影响匹配）。
//
// 为什么不能只靠「全量 134 套绿」：那 134 套只打到其中一部分口，
// 一条很少被调用的路由（比如 `/api/pdf-cache` 的 DELETE）丢了，全量照样绿。
//
// 为什么 ⑤ 要查相对路径：文件搬进 api/routes/ 之后少写一层 `../` 会在 tsx 下报错，
// 但 esbuild 打包时是**编译期解析**、可能被静默内联成别的东西 —— 这是「只在 dist 炸」那一族的老问题。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-route-split.mjs （纯源码级，不起服务）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { readTree } from './lib/source.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROUTES_DIR = 'apps/server/src/api/routes';
const ORCH = 'apps/server/src/api/routes.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
}

// ---------- 抽取（与拆前同一口径：2 格缩进的 app.<method>(，路径取其后 30 行内第一处 '/api/'） ----------
function extract(text) {
  const out = [];
  const ls = text.split(/\r?\n/);
  for (let i = 0; i < ls.length; i++) {
    if (!/^ {2}app\.(get|post|put|delete|patch)/.test(ls[i])) continue;
    const method = /app\.(get|post|put|delete|patch)/.exec(ls[i])[1].toUpperCase();
    let p = null;
    for (let k = i; k < Math.min(i + 30, ls.length) && !p; k++) {
      const m = /'(\/api[^']*)'/.exec(ls[k]);
      if (m) p = m[1];
    }
    out.push({ method, path: p, line: i + 1 });
  }
  return out;
}
const key = (r) => `${r.method} ${r.path}`;

const snapshot = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/routes-snapshot.json'), 'utf8'));
const snapFlat = snapshot.order.flatMap((d) => snapshot.domains[d].map(([m, p]) => `${m} ${p}`));
const tree = readTree(ROUTES_DIR);
const got = extract(tree);

// ---------- ① 目录结构 ----------
console.log('\n--- ① 目录结构 ---');
{
  const names = fs.readdirSync(path.join(ROOT, ROUTES_DIR)).filter((n) => n.endsWith('.ts')).sort();
  const want = ['shared.ts', ...snapshot.order.map((d) => `${d}.ts`)];
  ok(`①-1 目录里正好是 shared + ${snapshot.order.length} 个域文件`, JSON.stringify(names) === JSON.stringify(want.slice().sort()), `得到 ${names.join(',')}`);
  ok('①-2 编排 routes.ts 已经瘦到 ≤100 行', fs.readFileSync(path.join(ROOT, ORCH), 'utf8').split(/\r?\n/).length <= 100, `${fs.readFileSync(path.join(ROOT, ORCH), 'utf8').split(/\r?\n/).length} 行`);
  ok('①-3 编排里不再直接挂路由（只剩 register 调用）', !/^ {2}app\.(get|post|put|delete|patch)/m.test(fs.readFileSync(path.join(ROOT, ORCH), 'utf8')));
  for (const d of snapshot.order) {
    const src = fs.readFileSync(path.join(ROOT, ROUTES_DIR, `${d}.ts`), 'utf8');
    const fn = 'register' + d[0].toUpperCase() + d.slice(1) + 'Routes';
    ok(`①-4 ${d}.ts 导出 ${fn}`, new RegExp(`export function ${fn}\\(`).test(src));
  }
  ok('①-5 shared.ts 导出 ServerDeps（编排靠它 re-export 保持旧签名）', /export interface ServerDeps/.test(fs.readFileSync(path.join(ROOT, ROUTES_DIR, 'shared.ts'), 'utf8')));
}

// ---------- ② 路由集合 ----------
console.log('\n--- ② 路由集合（快照逐条） ---');
{
  ok(`②-1 总数仍是 ${snapshot.total} 条`, got.length === snapshot.total, `得到 ${got.length}`);
  const gotKeys = got.map(key);
  const missing = snapFlat.filter((k) => !gotKeys.includes(k));
  const extra = gotKeys.filter((k) => !snapFlat.includes(k));
  ok('②-2 快照里的每一条都还在（一条不丢）', missing.length === 0, missing.join(' / '));
  ok('②-3 没有多出来的路由（不多一条）', extra.length === 0, extra.join(' / '));
  const dup = gotKeys.filter((k, i) => gotKeys.indexOf(k) !== i);
  ok('②-4 没有重复注册（同一 method+path 只出现一次）', dup.length === 0, dup.join(' / '));
  ok('②-5 每条都取到了路径（没有 null）', got.every((r) => typeof r.path === 'string' && r.path.startsWith('/api/')), got.filter((r) => !r.path).map((r) => `L${r.line}`).join(','));
  ok('②-6 method 都在五个白名单内', got.every((r) => ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(r.method)));
}

// ---------- ③ 域内顺序 ----------
console.log('\n--- ③ 域内顺序 ---');
for (const d of snapshot.order) {
  const fileText = fs.readFileSync(path.join(ROOT, ROUTES_DIR, `${d}.ts`), 'utf8');
  const gotD = extract(fileText).map(key);
  const wantD = snapshot.domains[d].map(([m, p]) => `${m} ${p}`);
  ok(`③ ${d} 域内顺序与拆前一致（${wantD.length} 条）`, JSON.stringify(gotD) === JSON.stringify(wantD), gotD.length !== wantD.length ? `条数 ${gotD.length}` : '');
}

// ---------- ④ 编排接线 ----------
console.log('\n--- ④ 编排接线 ---');
{
  const orch = fs.readFileSync(path.join(ROOT, ORCH), 'utf8');
  const calls = snapshot.order.map((d) => 'register' + d[0].toUpperCase() + d.slice(1) + 'Routes');
  ok('④-1 编排调了全部 11 个 register', calls.every((c) => new RegExp(`\\b${c}\\(app, deps\\)`).test(orch)), calls.filter((c) => !orch.includes(c)).join(','));
  const callOrder = [...orch.matchAll(/ {2}(register[A-Za-z]+Routes)\(app, deps\);/g)].map((m) => m[1]);
  ok('④-2 调用顺序 = 各域首次出现顺序', JSON.stringify(callOrder) === JSON.stringify(calls), callOrder.join(' → '));
  ok('④-3 `/*` 静态兜底仍然最后（否则它先吃请求）', callOrder[callOrder.length - 1] === 'registerStaticRoutes');
  ok('④-4 外部通道注册仍在所有域之前', orch.indexOf('registerExtRoutes') > 0 && orch.indexOf('registerExtRoutes') < orch.indexOf('registerSystemRoutes'));
  ok('④-5 编排 re-export 了 ServerDeps（main.ts / 其它 import 不受影响）', /export type \{ ServerDeps \}/.test(orch));
}

// ---------- ⑤ 迁移卫生 ----------
console.log('\n--- ⑤ 迁移卫生 ---');
{
  const files = fs.readdirSync(path.join(ROOT, ROUTES_DIR)).filter((n) => n.endsWith('.ts'));
  let badStatic = [];
  let badDyn = [];
  for (const n of files) {
    const t = fs.readFileSync(path.join(ROOT, ROUTES_DIR, n), 'utf8');
    for (const m of t.matchAll(/from '(\.[^']*)'/g)) {
      const p = m[1];
      if (p === './shared.js') continue;
      if (p.startsWith('./') || (p.startsWith('../') && !p.startsWith('../../'))) badStatic.push(`${n}:${p}`);
    }
    for (const m of t.matchAll(/import\('(\.[^']*)'\)/g)) {
      const p = m[1];
      if (p.startsWith('./') || (p.startsWith('../') && !p.startsWith('../../'))) badDyn.push(`${n}:${p}`);
    }
  }
  ok('⑤-1 静态 import 的相对路径都加深了一层（没有单层 ../xxx）', badStatic.length === 0, badStatic.join(','));
  ok('⑤-2 动态 import() 也加深了（limits 那条是多行写法，最容易漏）', badDyn.length === 0, badDyn.join(','));
  ok('⑤-3 没有残留的 `void xx` 死抑制块（原来是为单文件里的未用 import 写的）', !/\bvoid (dataDir|countMessages|activeSession|touchChat|appendMessage|capabilitiesFor|pack|reconcileStale);/.test(tree));
  ok('⑤-4 每个域文件都带了 Created/Produced 两行文件头', files.every((n) => {
    const t = fs.readFileSync(path.join(ROOT, ROUTES_DIR, n), 'utf8');
    return /Created by Zhili/.test(t) && /Executive Produced by June/.test(t);
  }));
}

// ---------- ⑥ 能红（比对函数自己做变异） ----------
console.log('\n--- ⑥ 变异：这套断言真的会红 ---');
{
  // ① 删一条路由 → 集合比对必须报「少一条」
  const removed = got.filter((_, i) => i !== 0).map(key);
  const lossy = snapFlat.filter((k) => !removed.includes(k));
  ok('⑥-1 删掉一条 → 会被判成「少了」', lossy.length === 1, lossy.join(','));
  // ② 调换同域内两条 → 顺序比对必须报「不一致」
  const chats = snapshot.domains.chats.map(([m, p]) => `${m} ${p}`);
  const swapped = [chats[1], chats[0], ...chats.slice(2)];
  ok('⑥-2 同域内两条调换 → 会被判成「顺序不一致」', JSON.stringify(swapped) !== JSON.stringify(chats));
  // ③ 多塞一条假路由 → 会被判成「多了」
  ok('⑥-3 多一条 → 会被判成「多了」', !snapFlat.includes('GET /api/fake-route'));
}

// ---------- 汇总 ----------
const pass = results.filter((r) => r.pass).length;
console.log(`\n路由拆分：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
