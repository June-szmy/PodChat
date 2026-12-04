// 一次跑完所有验收（串行 runner / 67 套）
// 用法：node scripts/accept-all.mjs
//       node scripts/accept-all.mjs --no-count   # 不写计数账本
//
// ★ 2026-11-20：除了汇总「套过没过」，还会从每套的收尾行
//   （`摘要：X/Y 通过` / `soak：…` / `黄金集：…` / `导出：…` / `血统：…`）
//   里把 **项数** 抓出来，写进 tmp/accept-count.json。
//   文档里那些「N 套 / M 项」由 scripts/accept-count.mjs 读账本去对账，
//   不用再靠人记得改（KNOWN-ISSUES 第一节第 1 条置了半年的那件事）。
//
// ★★ 2026-11-24（v0.21.7）：三件事
//   ① **套件清单搬进 `scripts/lib/suites.mjs`** —— 并行 runner 也要读同一份。
//      以前并行是照抄一份清单，表现是「两个 runner 都绿、但套数不一样」，
//      那种漂没有断言能抓（两份实现迟早漂，这是老毛病）。
//   ② 每套**计时**写 `tmp/suite-timings.json`：并行 runner 靠它判「慢一倍 = 隐性锁争抢」。
//      以前那个文件谁跑谁扔，于是那条告警永远是「没有基线，跳过」——永远不执行的检查等于没有。
//   ③ 账本多 `runner:'serial'` 字段，和并行 runner 的 `runner:'parallel'` 分得开。
//
// 想快就 `node scripts/accept-parallel.mjs`（实测 416 秒，约 7 分钟 vs 串行 12.6 分钟）。
//
// Created by Zhili
// Executive Produced by June
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SUITES, assertSuitesSane, TSX as TSX_REL } from './lib/suites.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TSX = path.join(ROOT, TSX_REL);
const WRITE_COUNT = !process.argv.includes('--no-count');

// ★ v0.21.7：清单的唯一真源在 scripts/lib/suites.mjs（并行 runner 读同一份）
const suites = (() => {
  const n = assertSuitesSane();
  if (n !== SUITES.length) throw new Error('[accept-all] 清单自检异常');
  return SUITES;
})();

/**
 * 每套的收尾行。格式统一是 `<词>：X/Y 通过`，但「词」各样都有：
 * 摘要 / 成本 / 附件 / 分叉 / 黄金集 / 血统 / 导出 / soak —— 所以不枚举词，只认形状。
 * ★ 第一版把词写死成 (摘要|导出|黄金集|血统|soak)，结果成本/附件/分叉三套静默没算进项数，
 *   总项数少了 100 多。**这类「少算」不会红**，只会让文档里的数字悄悄变小。
 * ★ 用 /g + 取最后一个匹配：万一某套中途打过一次「摘要：…通过」（比如子场景小结），
 *   拿第一个就会偏小。
 */
const SUMMARY_RE = /([\u4e00-\u9fa5A-Za-z]+)：(\d+)\/(\d+) 通过/g;

function lastSummary(out) {
  let last = null;
  for (const m of out.matchAll(SUMMARY_RE)) last = m;
  return last ? { pass: Number(last[2]), total: Number(last[3]) } : null;
}

let failed = 0;
const summary = [];
const details = [];
const missing = [];
/** ★ v0.21.7：逐套计时——并行 runner 拿它当「单套耗时基线」，慢一倍就是隐性锁争抢的信号 */
const timings = [];

for (const s of suites) {
  console.log(`\n${'='.repeat(70)}\n▶ ${s.name}\n${'='.repeat(70)}`);
  const args = s.tsx ? [TSX, path.join(ROOT, s.file)] : [path.join(ROOT, s.file)];
  const startedAt = Date.now();
  // ★ 一直用 inherit 把输出直接接到终端；要抓项数就得同时收一份，所以改成 pipe 再手动转印
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 20 * 60 * 1000 });
  const ms = Date.now() - startedAt;
  timings.push({ file: s.file, ms });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (out) process.stdout.write(out);
  const pass = r.status === 0;
  if (!pass) failed++;
  summary.push({ name: s.name, pass });

  const m = lastSummary(out);
  if (m) details.push({ name: s.name, pass: m.pass, total: m.total });
  else {
    missing.push(s.file);
    details.push({ name: s.name, pass: -1, total: -1 });
  }
}

console.log(`\n${'='.repeat(70)}\n汇总\n${'='.repeat(70)}`);
for (const s of summary) console.log(`${s.pass ? '✅' : '❌'} ${s.name}`);
console.log(`\n${summary.filter((s) => s.pass).length}/${summary.length} 套通过`);

if (WRITE_COUNT) {
  const cases = details.reduce((n, d) => n + (d.total > 0 ? d.total : 0), 0);
  const ledger = {
    suites: details.filter((d) => d.total > 0).length,
    totalSuites: details.length,
    cases,
    at: Date.now(),
    missing,
    details,
    /** ★ v0.21.7：标注这是串行 runner 写的（并行 runner 会写 runner:'parallel'） */
    runner: 'serial',
    wallMs: timings.reduce((n, t) => n + t.ms, 0),
  };
  const dir = path.join(ROOT, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accept-count.json'), JSON.stringify(ledger, null, 2), 'utf8');
  /**
   * ★ v0.21.7：写「串行耗时基线」。
   *
   *   并行 runner 靠它判「这套并行下慢了一倍以上 = 隐性锁争抢」。
   *   以前这份数据是手工统计的（`tmp/suite-timings.json` 谁跑谁扔），
   *   于是那条告警永远是「没有基线，跳过」——一条永远不执行的检查等于没有。
   */
  const timingFile = path.join(dir, 'suite-timings.json');
  fs.writeFileSync(timingFile, JSON.stringify(timings.sort((a, b) => b.ms - a.ms), null, 2), 'utf8');
  console.log(`项数：${cases} 项（${details.filter((d) => d.total > 0).length} 套报了项数）`);
  if (missing.length > 0) console.log(`⚠ 这些套没打出「X/Y 通过」：${missing.join('、')}`);
  console.log(`账本已写：tmp/accept-count.json`);
  console.log(`耗时基线已写：tmp/suite-timings.json（并行 runner 拿它判锁争抢）`);
  console.log(`对账/改文档：node scripts/accept-count.mjs${missing.length ? '  ' : ''}`);
}

process.exit(failed ? 1 : 0);
