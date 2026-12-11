// v0.21.9 验收 · 审计真分页（D 段）
//
// 为什么单独一套：分页这东西「看着对」和「真的对」差得远。
// 旧写法（`before=last.ts` 单向游标 + 严格排除）有三个真问题：
//   ① 同一毫秒的多条在翻页边界**整段丢**，不报错；
//   ② 只能往后，回不去；
//   ③ 4MB 尾部窗口在翻页期间会滑动，`total` 会变。
//
// 新的做法是**字节锚点**：首次查询锁死 `[startBytes, endBytes)` 这段切片，
// 之后每次翻页读同一段字节、只换 offset。所以这套的重点是：
//   · 同毫秒记录**不丢不重**（并集 = 全量、交集 = 空）
//   · 翻页期间狂写**不影响**已锁定的切片（total 不变、内容不变）
//   · 轮转/截断要**判得出来**（靠 headHash，**不靠 ino** —— 便携盘上 ino 恒 0）
//   · 翻页**不再 slice(1)**（吉米奈定稿轮抓的「二次切行」）
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-paging.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：拆文件后读目录树
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'paging-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;
const AUDIT = path.join(DATA, 'audit');
fs.mkdirSync(AUDIT, { recursive: true });
const FILE = path.join(AUDIT, 'files.jsonl');

const { queryAudit, AUDIT_TAIL_BYTES } = await import('../apps/server/src/core/audit.ts');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};

const entry = (ts, agentId, op, p, extra = {}) => ({ ts, agentId, op, path: p, result: 'ok', ...extra });
const write = (rows) => fs.writeFileSync(FILE, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const reset = () => {
  fs.rmSync(FILE, { force: true });
};

console.log('\n=== v0.21.9 验收：审计真分页 ===\n');

console.log('--- ① 基本分页：页边界与并集 ---');
reset();
const base = Date.now();
const many = Array.from({ length: 25 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/f${i}.md`));
write(many);
{
  const p1 = queryAudit({ limit: 10, offset: 0 });
  const p2 = queryAudit({ limit: 10, offset: 10, anchor: p1.anchor });
  const p3 = queryAudit({ limit: 10, offset: 20, anchor: p1.anchor });
  ok('第 1 页 10 条', p1.entries.length === 10, String(p1.entries.length));
  ok('第 2 页 10 条', p2.entries.length === 10, String(p2.entries.length));
  ok('第 3 页 5 条', p3.entries.length === 5, String(p3.entries.length));
  ok('★★ total = 25', p1.total === 25, String(p1.total));
  ok('★★ pageCount = 3', p1.pageCount === 3, String(p1.pageCount));
  ok('page 从 0 起', p1.page === 0 && p2.page === 1 && p3.page === 2, `${p1.page}/${p2.page}/${p3.page}`);
  ok('hasPrev/hasNext 首末边界', p1.hasPrev === false && p1.hasNext === true && p3.hasPrev === true && p3.hasNext === false, '');

  const key = (e) => `${e.ts}::${e.path}`;
  const all = [...p1.entries, ...p2.entries, ...p3.entries].map(key);
  ok('★★ 三页并集 = 全量 25 条', new Set(all).size === 25, `${new Set(all).size}`);
  ok('★★ 三页之间无重复', all.length === new Set(all).size, `${all.length} vs ${new Set(all).size}`);
  // 全局倒序：第 3 页最老
  ok('页间也保持倒序（第 1 页最新、第 3 页最老）', p1.entries[0].ts > p3.entries[0].ts, '');
}

console.log('\n--- ② 同一毫秒：不丢不重（旧版必丢的那条）---');
reset();
const sameTs = base;
// 12 条**完全同一毫秒**的记录
const dup = Array.from({ length: 12 }, (_, i) => entry(sameTs, 'a1', 'read', `self/s${i}.md`));
write(dup);
{
  const p1 = queryAudit({ limit: 5, offset: 0 });
  const p2 = queryAudit({ limit: 5, offset: 5, anchor: p1.anchor });
  const p3 = queryAudit({ limit: 5, offset: 10, anchor: p1.anchor });
  ok('★★ 同毫秒 12 条：total = 12（旧版会整段丢）', p1.total === 12, String(p1.total));
  const got = [...p1.entries, ...p2.entries, ...p3.entries].map((e) => e.path);
  ok('★★ 同毫秒：三页并集 12 条、无重复', got.length === 12 && new Set(got).size === 12, `${got.length}/${new Set(got).size}`);
  ok('★★ 同毫秒：12 个不同路径一个不少', new Set(got).size === 12 && dup.every((d) => got.includes(d.path)), '');
  // 两次同样请求，顺序必须一致（seq 次序）
  const again = queryAudit({ limit: 5, offset: 0, anchor: p1.anchor });
  ok('★★ 同毫秒：两次请求逐条顺序一致（seq 次序）', JSON.stringify(again.entries.map((e) => e.path)) === JSON.stringify(p1.entries.map((e) => e.path)), '');
}

console.log('\n--- ③ 锚点锁死切片：翻页期间狂写不影响 ---');
reset();
write(Array.from({ length: 20 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/g${i}.md`)));
{
  const p1 = queryAudit({ limit: 10, offset: 0 });
  ok('第 1 页拿到锚点', !!p1.anchor && typeof p1.anchor.headHash === 'string', JSON.stringify(p1.anchor));

  // 翻页期间狂写 50 条新记录
  fs.appendFileSync(FILE, Array.from({ length: 50 }, (_, i) => JSON.stringify(entry(base + 10000 + i, 'a2', 'write', `self/new${i}.md`))).join('\n') + '\n');

  const p2 = queryAudit({ limit: 10, offset: 10, anchor: p1.anchor });
  ok('★★ 狂写 200 条后，同一锚点下 total 不变（仍是 20）', p2.total === 20, String(p2.total));
  ok('★★ 锚点锁死切片：第 2 页里没有新写入的记录', p2.entries.every((e) => e.agentId === 'a1'), '');
  ok('★★ 狂写**不**触发 stale（判据不能过敏，否则永远翻不到第 2 页）', p2.stale === false, String(p2.stale));
  ok('★★ 第 1+2 页仍是无重复的 20 条', new Set([...p1.entries, ...p2.entries].map((e) => e.path)).size === 20, '');

  // 刷新（不带锚点）才看到 70 条
  const fresh = queryAudit({ limit: 10, offset: 0 });
  ok('刷新（不带锚点）→ 看到全部 70 条', fresh.total === 70, String(fresh.total));
}

console.log('\n--- ④ 轮转：必须判得出来（靠 headHash，不靠 ino）---');
reset();
write(Array.from({ length: 10 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/r${i}.md`)));
{
  const p1 = queryAudit({ limit: 5, offset: 0 });
  const anchor = p1.anchor;
  ok('拿到锚点', !!anchor, '');

  /**
   * ★ 模拟**便携盘上的轮转**：rename 换文件，新文件比旧文件**更大**。
   *   这正是 ino=0 时 `size < endBytes` 判不出来、会读出无关行的那种场景。
   */
  fs.renameSync(FILE, `${FILE}.old`);
  write(Array.from({ length: 4000 }, (_, i) => entry(base + 100000 + i, 'a9', 'grep', `self/rotated-${i}.md`)));
  const after = queryAudit({ limit: 5, offset: 5, anchor });
  ok('★★ 轮转（新文件更大）→ stale: true', after.stale === true, `stale=${after.stale}`);
  ok('★★ 轮转后不拿旧偏移读新文件（返回的是重开的第 1 页）', after.offset === 0, `offset=${after.offset}`);
  ok('★★ 轮转后数据是新文件自己的（agentId=a9），不是无关的旧行', after.entries.every((e) => e.agentId === 'a9'), '');
  ok('stale 有明说的 message', typeof after.message === 'string' && after.message.includes('轮转'), after.message ?? '');
  // 复位：把新文件换回去，后面几节从头来
  fs.rmSync(FILE, { force: true });
  fs.renameSync(`${FILE}.old`, FILE);
}

console.log('\n--- ⑤ 截断：size < endBytes ---');
reset();
write(Array.from({ length: 20 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/t${i}.md`)));
{
  const p1 = queryAudit({ limit: 10, offset: 0 });
  const anchor = p1.anchor;
  // 直接砍掉一半（模拟「文件被截断 / 重建」）
  const lines = fs.readFileSync(FILE, 'utf8').trim().split('\n');
  fs.writeFileSync(FILE, lines.slice(0, 3).join('\n') + '\n');
  const after = queryAudit({ limit: 10, offset: 10, anchor });
  ok('★★ 文件被截断 → stale: true', after.stale === true, `stale=${after.stale}`);
  ok('★★ 截断后 offset 被夹回（不返回空页说「没有记录」）', after.offset === 0, `offset=${after.offset}`);
}

console.log('\n--- ⑥ startBytes 已在文件外 ---');
reset();
write(Array.from({ length: 30 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/u${i}.md`)));
{
  const p1 = queryAudit({ limit: 10, offset: 0 });
  const anchor = { ...p1.anchor, startBytes: 999999, endBytes: 9999999 };
  const after = queryAudit({ limit: 10, offset: 10, anchor });
  ok('★★ startBytes >= size → stale: true（不读文件外的字节）', after.stale === true, `stale=${after.stale}`);
}

console.log('\n--- ⑦ 越界 offset 夹回最后一页 ---');
reset();
write(Array.from({ length: 12 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/o${i}.md`)));
{
  const r = queryAudit({ limit: 10, offset: 999 });
  ok('★★ 越界 offset 夹到最后一页（不是空数组）', r.offset === 10 && r.entries.length === 2, `offset=${r.offset} 条数=${r.entries.length}`);
  ok('第 0 页也拿得到', queryAudit({ limit: 10, offset: 0 }).entries.length === 10, '');
  ok('负数 offset 当 0', queryAudit({ limit: 10, offset: -5 }).offset === 0, '');
}

console.log('\n--- ⑧ limit 上限与筛选联动 ---');
reset();
write(Array.from({ length: 700 }, (_, i) => entry(base - i * 10, i % 2 === 0 ? 'a1' : 'a2', 'read', `self/l${i}.md`)));
{
  ok('limit 上限 500', queryAudit({ limit: 9999 }).entries.length === 500, String(queryAudit({ limit: 9999 }).entries.length));
  // ★ limit 传 0 / 负数时按 1 算（不能变空页），所以「至少 1 条、且远小于默认 100」
  ok('limit 下限 1（传 0 不变空页）', queryAudit({ limit: 0 }).entries.length <= 1 && queryAudit({ limit: 0 }).entries.length >= 1, String(queryAudit({ limit: 0 }).entries.length));
  const f = queryAudit({ agent: 'a1', limit: 10, offset: 0 });
  ok('★ total 跟着筛选变（a1 占一半 = 350）', f.total === 350, String(f.total));
  ok('★ pageCount 跟着 total 变', f.pageCount === 35, String(f.pageCount));
}

console.log('\n--- ⑨ 切片边界：不许「每翻一页少一条」---');
reset();
// 造超过 4MB 的数据，逼出「切片左端截断」这条路
{
  const pad = 'x'.repeat(900);
  const big = Array.from({ length: 5000 }, (_, i) => entry(base - i * 1000, 'a1', 'read', `self/b${i}.md`, { note: pad }));
  write(big);
}
{
  const size = fs.statSync(FILE).size;
  ok('★ 造的数据确实超过 4MB 窗口', size > AUDIT_TAIL_BYTES, `${(size / 1024 / 1024).toFixed(1)}MB`);
  const p1 = queryAudit({ limit: 10, offset: 0 });
  const p2 = queryAudit({ limit: 10, offset: 10, anchor: p1.anchor });
  ok('★★ 有锚点翻页不重复切首行（第 2 页仍是 10 条）', p2.entries.length === 10, String(p2.entries.length));
  ok('★★ 第 1 页与第 2 页无交集', !p2.entries.some((b) => p1.entries.some((a) => a.path === b.path && a.ts === b.ts)), '');
  // 逐页走到底，条数必须正好等于 total
  let seen = 0;
  let off = 0;
  let anchor = p1.anchor;
  const PAGE = 500;
  for (let i = 0; i < 100; i++) {
    const r = queryAudit({ limit: PAGE, offset: off, ...(anchor ? { anchor } : {}) });
    seen += r.entries.length;
    anchor = r.anchor;
    if (!r.hasNext) break;
    off += PAGE;
  }
  ok('★★ 逐页走到底：累计条数 = total（不重不漏）', seen === p1.total, `${seen} vs ${p1.total}`);
}

console.log('\n--- ⑩ 旧 before 游标不回归（兼容）---');
reset();
write([entry(base - 3000, 'a1', 'read', 'self/1.md'), entry(base - 2000, 'a1', 'read', 'self/2.md'), entry(base - 1000, 'a1', 'read', 'self/3.md')]);
{
  const r = queryAudit({ before: base - 2000 });
  ok('旧 before 仍是「严格不含边界」（老调用方依赖这个）', r.entries.every((e) => e.ts < base - 2000), '');
  ok('旧 before 与新分页字段共存', typeof r.total === 'number' && Array.isArray(r.entries), '');
}

console.log('\n--- ⑪ 界面接线（源码断言）---');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const st = settingsTabs();
const apiSrc = read('apps', 'web', 'src', 'lib', 'api.ts');
const auditSrc = read('apps', 'server', 'src', 'core', 'audit.ts');

ok('★ 界面有「上一页 / 下一页」', /上一页/.test(st) && /下一页/.test(st), '');
ok('★★ 界面有「第 n 页 / 共 m 页」', /第 \$\{meta\.page \+ 1\} 页 \/ 共 \$\{meta\.pageCount\} 页/.test(st), '');
ok('★★ 界面不再有单向「更早的」按钮', !/更早的<\/button>/.test(st), '');
ok('★ 界面的 total 带「只是最近 4MB」限定', /不是全部历史/.test(st), '');
ok('★ api.ts 会带 offset 与 anchor', /qs\.set\('offset'/.test(apiSrc) && /qs\.set\('anchor'/.test(apiSrc), '');
ok('★★ 服务端 seq 是行首绝对字节偏移（不是切片内序号）', /seq: startBytes \+ lineStart/.test(auditSrc), '');
// ★ 判据里不许出现「拿 ino 当 stale 条件」的**代码**（注释里解释为什么不用它不算违规）
ok('★★ 判据里没有 ino（便携盘上恒 0，靠它必错）', !/st\.ino|\.ino\s*[!=]==/.test(auditSrc) && !/ino:\s*(number|st)/.test(auditSrc), '');
ok('★★ 已对齐的切片不再 slice(1)', /!range\?\.aligned && startBytes > 0/.test(auditSrc), '');
ok('★★ startBytes >= size 先判 stale（不读文件外）', /a\.startBytes >= st\.size/.test(auditSrc), '');
ok('★★ 排序 ts desc, seq desc', /\(b\.ts - a\.ts\) \|\| \(b\.seq - a\.seq\)/.test(auditSrc), '');
ok('★ 锚点用 sha256（headHash）', /createHash\('sha256'\)/.test(auditSrc), '');
ok('★ 越界 offset 夹回最后一页（不返回空数组）', /pageCount - 1\) \* limit/.test(auditSrc), '');

const pass = results.filter((r) => r.pass).length;
console.log(`\n审计分页：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
  process.exit(1);
}
