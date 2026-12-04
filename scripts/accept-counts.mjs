// v0.21.13 验收 · 验收计数对账本身（`accept-count.mjs`）
//
// 为什么值得单独一套：
//   「N 套 / M 项」是每年都要重新相信一次的数字，而它以前**只对总分**。
//   这一版加了账本自检、逐套对账、生成物 SUITES.md，所以**这套要能证明它们会红**。
//   ★ 全部在 tmp 副本里跑（`--root`），绝不改真文件 —— 评审明确要求。
//
// 用法：node scripts/accept-counts.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SUITES } from './lib/suites.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, 'tmp', 'accept-counts');
const CMD = path.join(ROOT, 'scripts', 'accept-count.mjs');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** 跑一次 accept-count（带 --root），返回 { code, out } */
function run(args, root = TMP) {
  const r = spawnSync(process.execPath, [CMD, '--root', root, ...args], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

/**
 * 造一份**合成账本**（每套 1 项）。
 *
 * ★ 为什么不用真账本：本套验的是 `accept-count` 的**判据**，不是「这一轮真跑了多少项」。
 *   读真账本会和跑批顺序耦合 —— 并行跑时账本还没写、或写的是上一轮的，
 *   本套就会因为一个跟它无关的原因假红（第一次并行跑就是这么红的）。
 */
function synthLedger() {
  return {
    suites: SUITES.length,
    totalSuites: SUITES.length,
    cases: SUITES.length,
    at: Date.now(),
    missing: [],
    details: SUITES.map((s) => ({ name: s.name, pass: 1, total: 1 })),
  };
}

/** 造一个 root：假文档 + 合成账本 + 已生成的 SUITES.md */
function makeRoot(name = 'base') {
  const root = path.join(TMP, name);
  rmrf(root);
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs', 'reference'), { recursive: true });
  const ledger = synthLedger();
  fs.writeFileSync(path.join(root, 'tmp', 'accept-count.json'), JSON.stringify(ledger, null, 2), 'utf8');
  const doc = `# 假文档\n\n当前 ${ledger.suites} 套 / ${ledger.cases} 项全绿。\n`;
  fs.writeFileSync(path.join(root, 'docs', 'HANDOFF.md'), doc, 'utf8');
  fs.writeFileSync(path.join(root, 'docs', 'KNOWN-ISSUES.md'), doc, 'utf8');
  fs.writeFileSync(path.join(root, 'docs', 'reference', 'REMAINING.md'), doc, 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), doc, 'utf8');
  const w = run(['--write'], root); // 生成 SUITES.md
  if (w.code !== 0) throw new Error(`造 root 失败（--write 退出 ${w.code}）：\n${w.out}`);
  return root;
}

function readLedger(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'tmp', 'accept-count.json'), 'utf8'));
}
function writeLedger(root, obj) {
  fs.writeFileSync(path.join(root, 'tmp', 'accept-count.json'), JSON.stringify(obj, null, 2), 'utf8');
}
function hashDir(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(dir, p)}:${fs.statSync(p).size}:${fs.readFileSync(p, 'utf8').length}`);
    }
  };
  walk(dir);
  return out.sort().join('\n');
}

function main() {
  console.log('\n=== v0.21.13 验收计数对账（accept-count 自身）===\n');
  rmrf(TMP);
  fs.mkdirSync(TMP, { recursive: true });

  // ---------- ① 正常
  const base = makeRoot('base');
  const r1 = run([], base);
  ok('正常账本 + 正常文档 → 绿', r1.code === 0, `退出 ${r1.code}`);
  ok('自检那行有打出来', /账本自检：逐套齐全/.test(r1.out), '');
  ok('SUITES.md 对账那行有打出来', /SUITES\.md.*与账本一致/.test(r1.out), '');

  // ---------- ② details 少一条
  const r2root = makeRoot('missing-one');
  const l2 = readLedger(r2root);
  l2.details = l2.details.slice(0, -1);
  writeLedger(r2root, l2);
  const r2 = run([], r2root);
  ok('★ details 少一条 → 红，且点名「条数」', r2.code === 1 && /details 条数/.test(r2.out), `退出 ${r2.code}`);
  ok('★ 少的那套被点名（清单里有、账本里没有）', /清单里有、账本里没有/.test(r2.out), '');

  // ---------- ③ 同名两条
  const r3root = makeRoot('dup-name');
  const l3 = readLedger(r3root);
  l3.details.push({ ...l3.details[0] });
  writeLedger(r3root, l3);
  const r3 = run([], r3root);
  ok('★ 同名出现两次 → 红', r3.code === 1 && /同名出现两次/.test(r3.out), `退出 ${r3.code}`);

  // ---------- ④ 某套没跑平
  const r4root = makeRoot('not-total');
  const l4 = readLedger(r4root);
  l4.details[0].pass = l4.details[0].total - 1;
  writeLedger(r4root, l4);
  const r4 = run([], r4root);
  ok('★ 某套 pass ≠ total → 红，点名到套', r4.code === 1 && /没跑平/.test(r4.out) && r4.out.includes(l4.details[0].name), `退出 ${r4.code}`);

  // ---------- ⑤ 名字集合对不上（改名只改一半）
  const r5root = makeRoot('rename-half');
  const l5 = readLedger(r5root);
  l5.details[0].name = `${l5.details[0].name}（改名了）`;
  writeLedger(r5root, l5);
  const r5 = run([], r5root);
  ok('★ 清单/账本名字集合不一致 → 红（改名只改一半）', r5.code === 1 && /账本里有、清单里没有/.test(r5.out), `退出 ${r5.code}`);

  // ---------- ⑥ 手改 SUITES.md
  const r6root = makeRoot('md-drift');
  const mdPath = path.join(r6root, 'docs', 'reference', 'SUITES.md');
  const md = fs.readFileSync(mdPath, 'utf8');
  fs.writeFileSync(mdPath, md.replace(/\| (\d+) \| `scripts\/accept-lineage\.mjs`/, (m, n) => `| ${Number(n) + 1} | \`scripts/accept-lineage.mjs\``), 'utf8');
  const r6 = run([], r6root);
  ok('★ 手改 SUITES.md 里一个数 → 红，并报出第几行', r6.code === 1 && /SUITES\.md 与账本不一致/.test(r6.out), `退出 ${r6.code}`);
  const w6 = run(['--write'], r6root);
  const r6b = run([], r6root);
  ok('★ --write 之后重跑 → 绿', w6.code === 0 && r6b.code === 0, `write=${w6.code} 复核=${r6b.code}`);

  // ---------- ⑦ missing 非空
  const r7root = makeRoot('missing-list');
  const l7 = readLedger(r7root);
  l7.missing = ['某套没打汇总行'];
  writeLedger(r7root, l7);
  const r7 = run([], r7root);
  ok('★ 账本 missing 非空 → 红', r7.code === 1 && /没打出「X\/Y 通过」/.test(r7.out), `退出 ${r7.code}`);

  // ---------- ⑧ 账本不存在
  const r8root = makeRoot('no-ledger');
  fs.rmSync(path.join(r8root, 'tmp', 'accept-count.json'));
  const r8 = run([], r8root);
  ok('★ 没有账本 → 红并提示先跑验收', r8.code === 1 && /没有账本/.test(r8.out), `退出 ${r8.code}`);

  // ---------- ⑨ 总分漂移 + --write 修
  const r9root = makeRoot('total-drift');
  const handPath = path.join(r9root, 'docs', 'HANDOFF.md');
  fs.writeFileSync(handPath, '# 假文档\n\n当前 80 套 / 2800 项全绿。\n', 'utf8');
  const r9 = run([], r9root);
  ok('★ 总分漂移 → 红', r9.code === 1 && /HANDOFF\.md：1\/1 处对不上/.test(r9.out), `退出 ${r9.code}`);
  run(['--write'], r9root);
  const l9 = readLedger(r9root);
  const handFixed = fs.readFileSync(handPath, 'utf8');
  ok('★ --write 按账本改回总分', handFixed.includes(`${l9.suites} 套 / ${l9.cases} 项`), handFixed.trim().slice(-30));

  // ---------- ⑩ --table 只打印、不写文件
  const r10root = makeRoot('table-only');
  const before = hashDir(r10root);
  const r10 = run(['--table'], r10root);
  const after = hashDir(r10root);
  const l10 = readLedger(r10root);
  const tableLines = (r10.out.match(/^\s+\d+\/\d+\s+/gm) ?? []).length;
  ok('--table 打出逐套表（条数 = 套数）', r10.code === 0 && tableLines === l10.suites, `${tableLines} 行 / ${l10.suites} 套`);
  ok('★ --table 一个文件都没写', before === after, '');

  // ---------- ⑪ --write 的写入面：一致的时候一个字节都不许动
  const r11root = makeRoot('write-idempotent');
  const before11 = hashDir(r11root);
  const r11 = run(['--write'], r11root);
  const after11 = hashDir(r11root);
  ok('★ --write 在一致状态下不写任何文件（幂等）', r11.code === 0 && before11 === after11, `退出 ${r11.code}`);

  // ---------- 收尾（保留 TMP 供排查？不，清掉）
  try {
    rmrf(TMP);
  } catch {
    /* ignore */
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n验收计数对账：${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

main();
