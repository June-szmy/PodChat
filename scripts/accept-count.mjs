// 验收计数账本：跑完 accept-all / accept-parallel 之后，把「N 套 / M 项」算出来写进文档，
// 并核对**每一套**的项数（v0.21.13 起）。
//
// 为什么要有这个（KNOWN-ISSUES 第一节「明确的边界」第 1 条一直挂着这件事）：
//   HANDOFF / KNOWN-ISSUES / REMAINING / README 里各写着一句「N 套 / M 项」，**那是人肉改的**。
//   加一套忘改一处就漂了，而没有任何验收会因此变红。
//
// ★ v0.21.13 补的那一半（评审逼出来的）：
//   以前只对账「总分」，单套项数没人管 —— v0.21.10 / v0.21.12 两轮漂了 9 处。
//   现在做四件事：
//     ① **账本自检**：details 条数 = suites、名字唯一、每套 pass === total、missing 为空、
//        **details 的名字集合 === scripts/lib/suites.mjs 的名字集合**（某套改名只改一半 → 红）
//     ② **生成物 `docs/reference/SUITES.md`**：逐套项数的唯一展示页，`--write` 时重写
//     ③ 对账：SUITES.md 与账本不一致 → 红
//     ④ `--table`：把逐套表打到 stdout（不写文件；给 CI / 贴交接用）
//
// ★ 历史 changelog **一律不动**：它记的是当时的数字，跟着改等于篡改历史。
//
// 用法：
//   node scripts/accept-count.mjs                  # 只核对，不一致退出码 1
//   node scripts/accept-count.mjs --write           # 按账本改写文档 + SUITES.md
//   node scripts/accept-count.mjs --table           # 只打印逐套表（不写文件）
//   node scripts/accept-count.mjs --root <dir>      # 指到另一个仓库根（验收自己用）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { SUITES } from './lib/suites.mjs';

const REAL_ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n, d = null) => {
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  if (eq) return eq.slice(n.length + 1);
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return d;
};
const ROOT = val('--root') ? path.resolve(REAL_ROOT, val('--root')) : REAL_ROOT;
const LEDGER = path.join(ROOT, 'tmp', 'accept-count.json');
const SUITES_MD = path.join(ROOT, 'docs', 'reference', 'SUITES.md');
const WRITE = flag('--write');
const TABLE = flag('--table');

/**
 * 文档里维护「N 套 / M 项」的地方。
 * ★ 宁可在这里多写一行配置，也不要让文档里的数字靠「记得改」。
 */
const TARGETS = [
  { file: 'docs/HANDOFF.md', why: '接手清单开头「N 套 / M 项全绿」' },
  { file: 'docs/KNOWN-ISSUES.md', why: '「验收计数是人肉改的」那一行引用' },
  { file: 'docs/reference/REMAINING.md', why: '一句话结论里的「N 套脚本 / M 项断言」' },
  { file: 'README.md', why: 'README 的验收段' },
];

/** 这三种写法都要认：`26 套 / 659 项`、`26 套脚本 / 659 项断言`、`「26 套 / 659 项」` */
const COUNT_RE = /(\d+)\s*套(?:脚本)?\s*\/\s*(\d+)\s*项(?:断言)?/g;

/** 表里不许出现的字符（Markdown 表格分隔符 / 换行） */
function cell(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function expectedNames() {
  return SUITES.map((s) => s.name);
}

/** 按清单顺序生成 SUITES.md 的正文 */
function renderSuitesMd(details) {
  const byName = new Map(details.map((d) => [d.name, d]));
  const lines = [];
  lines.push('# 验收套件清单（生成物）');
  lines.push('');
  lines.push('> **这个文件由 `node scripts/accept-count.mjs --write` 生成，别手改。**');
  lines.push('> 真源 = `tmp/accept-count.json`（跑 `accept-parallel` / `accept-all` 产生）');
  lines.push('>        + `scripts/lib/suites.mjs` 的清单顺序；`accept-count` 会核对两边。');
  lines.push('> 历史 changelog 里的数字是**当时**的，不跟着改（那是历史记录）。');
  lines.push('');
  lines.push('| 套 | 项数 | 脚本 |');
  lines.push('|---|---|---|');
  for (const s of SUITES) {
    const d = byName.get(s.name);
    lines.push(`| ${cell(s.name)} | ${d?.total ?? '—'} | \`${s.file}\`${s.serial ? '（串行）' : ''} |`);
  }
  lines.push('');
  const suites = details.length;
  const cases = details.reduce((n, d) => n + (Number(d.total) || 0), 0);
  lines.push(`**合计：${suites} 套 / ${cases} 项**`);
  lines.push('');
  return lines.join('\n');
}

/** 账本自检：返回问题列表（空 = 没问题） */
function selfCheck(ledger) {
  const issues = [];
  const details = Array.isArray(ledger.details) ? ledger.details : [];
  const suites = Number(ledger.suites);
  const cases = Number(ledger.cases);

  if (!Number.isFinite(suites) || !Number.isFinite(cases) || suites <= 0) {
    issues.push(`账本本身不对（suites=${ledger.suites}, cases=${ledger.cases}）`);
    return issues;
  }
  if (details.length === 0) {
    issues.push('账本没有 details（逐套结果）—— 旧 runner 写的？重跑一次 accept-parallel / accept-all');
    return issues;
  }
  if (details.length !== suites) {
    issues.push(`details 条数 ${details.length} ≠ suites ${suites}（有套没进账本，或进了两次）`);
  }

  const seen = new Map();
  for (const d of details) {
    const n = d?.name;
    if (!n) {
      issues.push('details 里有条目没有 name');
      continue;
    }
    if (seen.has(n)) issues.push(`详情里同名出现两次：「${n}」`);
    seen.set(n, d);
    if (Number(d.pass) !== Number(d.total)) {
      issues.push(`「${n}」没跑平：${d.pass}/${d.total}`);
    }
    if (!Number.isFinite(Number(d.total)) || Number(d.total) <= 0) {
      issues.push(`「${n}」项数是 ${d.total}（0 或非数字 = 没打汇总行）`);
    }
  }

  // ★ name 集合对账：某套改名只改一半时，生成表会静默缺行
  const inLedger = new Set(seen.keys());
  const inManifest = new Set(expectedNames());
  const onlyLedger = [...inLedger].filter((n) => !inManifest.has(n));
  const onlyManifest = [...inManifest].filter((n) => !inLedger.has(n));
  if (onlyLedger.length) issues.push(`账本里有、清单里没有的套：${onlyLedger.slice(0, 5).join(' / ')}${onlyLedger.length > 5 ? ` …（共 ${onlyLedger.length}）` : ''}`);
  if (onlyManifest.length) issues.push(`清单里有、账本里没有的套：${onlyManifest.slice(0, 5).join(' / ')}${onlyManifest.length > 5 ? ` …（共 ${onlyManifest.length}）` : ''}`);

  if (Array.isArray(ledger.missing) && ledger.missing.length > 0) {
    issues.push(`有 ${ledger.missing.length} 套没打出「X/Y 通过」：${ledger.missing.slice(0, 5).join(' / ')}${ledger.missing.length > 5 ? ' …' : ''}`);
  }

  const sum = details.reduce((n, d) => n + (Number(d.total) || 0), 0);
  if (sum !== cases) issues.push(`details 项数之和 ${sum} ≠ cases ${cases}`);

  return issues;
}

function main() {
  if (!fs.existsSync(LEDGER)) {
    console.error(`[accept-count] 没有账本 ${path.relative(process.cwd(), LEDGER) || LEDGER}。先跑一次 node scripts/accept-all.mjs（或 accept-parallel）`);
    process.exit(1);
  }
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  // ★ 这四个字段是「两个 runner 都保证写」的契约（`accept-runner-selftest` 会来核）
  const { suites, cases, at, missing } = ledger;
  const details = Array.isArray(ledger.details) ? ledger.details : [];

  console.log(
    `\n[accept-count] 账本（${new Date(at).toLocaleString()}）：${suites} 套 / ${cases} 项` +
      `${Array.isArray(missing) && missing.length ? `（${missing.length} 套没打汇总行）` : ''}`,
  );

  // ---------------------------------------------------------------- ① 自检
  const issues = selfCheck(ledger);
  if (issues.length) {
    console.log(`\n[accept-count] 账本自检不过（${issues.length} 条）：`);
    for (const i of issues) console.log(`  ✗ ${i}`);
  } else {
    console.log('  ✓ 账本自检：逐套齐全、名字唯一、pass === total、清单名字集合一致');
  }

  // ---------------------------------------------------------------- ④ 逐套表（只打印）
  if (TABLE) {
    console.log('\n[accept-count] 逐套（清单顺序）：');
    const byName = new Map(details.map((d) => [d.name, d]));
    for (const s of SUITES) {
      const d = byName.get(s.name);
      console.log(`  ${String(d?.pass ?? '?').padStart(3)}/${String(d?.total ?? '?').padEnd(4)} ${s.name}`);
    }
  }

  // ---------------------------------------------------------------- ②③ SUITES.md 对账
  let mdDrift = 0;
  const expectedMd = details.length ? renderSuitesMd(details) : '';
  const actualMd = fs.existsSync(SUITES_MD) ? fs.readFileSync(SUITES_MD, 'utf8') : null;
  if (!expectedMd) {
    console.log('  ✗ 没有 details，跳过 SUITES.md 对账');
  } else if (actualMd === null) {
    console.log(`  ✗ docs/reference/SUITES.md 不存在（逐套项数没有展示页）`);
    mdDrift += 1;
  } else if (actualMd !== expectedMd) {
    // 找出第一处不同的行，报出来才有用
    const a = actualMd.split('\n');
    const b = expectedMd.split('\n');
    let where = 0;
    while (where < Math.max(a.length, b.length) && a[where] === b[where]) where += 1;
    console.log(`  ✗ docs/reference/SUITES.md 与账本不一致（第 ${where + 1} 行起）：`);
    console.log(`      文件：${(a[where] ?? '（没有这行）').slice(0, 100)}`);
    console.log(`      账本：${(b[where] ?? '（没有这行）').slice(0, 100)}`);
    mdDrift += 1;
  } else {
    console.log(`  ✓ docs/reference/SUITES.md：${SUITES.length} 套都与账本一致`);
  }

  // ---------------------------------------------------------------- 总分对账
  let drift = issues.length + mdDrift;
  for (const t of TARGETS) {
    const abs = path.join(ROOT, t.file);
    if (!fs.existsSync(abs)) {
      console.log(`  ✗ ${t.file} 不存在`);
      drift += 1;
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    const hits = [...text.matchAll(COUNT_RE)];
    if (hits.length === 0) {
      console.log(`  ✗ ${t.file}：找不到「N 套 / M 项」（${t.why}）—— 文案改过？改完记得同步这里`);
      drift += 1;
      continue;
    }
    const bad = hits.filter((h) => Number(h[1]) !== suites || Number(h[2]) !== cases);
    if (bad.length === 0) {
      console.log(`  ✓ ${t.file}：${hits.length} 处都对得上`);
      continue;
    }
    if (!WRITE) {
      console.log(`  ✗ ${t.file}：${bad.length}/${hits.length} 处对不上 —— 现在是 ${bad.map((b) => `${b[1]}/${b[2]}`).join('、')}`);
      drift += bad.length;
      continue;
    }
    /**
     * ★ 用「按捕获组重建」而不是「在原文里 replace 掉那两个数字」。
     *   后者会在「26 套 / 1260 项」这种串上改错位，而且改完还是对的格式，肉眼看不出来。
     */
    const next = text.replace(COUNT_RE, (whole, a, b) => {
      return whole.replace(new RegExp(`^${a}`), String(suites)).replace(new RegExp(`${b}(?= *项)`), String(cases));
    });
    fs.writeFileSync(abs, next, 'utf8');
    const check = [...fs.readFileSync(abs, 'utf8').matchAll(COUNT_RE)];
    const stillBad = check.filter((h) => Number(h[1]) !== suites || Number(h[2]) !== cases);
    if (stillBad.length > 0) {
      console.log(`  ✗ ${t.file}：改写后仍有 ${stillBad.length} 处不对（${stillBad.map((b) => b[0]).join('、')}）—— 需要手工看一眼`);
      drift += stillBad.length;
    } else {
      console.log(`  ✓ ${t.file}：改了 ${bad.length} 处 → ${suites} 套 / ${cases} 项`);
    }
  }

  // ---------------------------------------------------------------- 写 SUITES.md
  if (WRITE && expectedMd && actualMd !== expectedMd) {
    fs.mkdirSync(path.dirname(SUITES_MD), { recursive: true });
    fs.writeFileSync(SUITES_MD, expectedMd, 'utf8');
    console.log('  ✓ 已按账本重写 docs/reference/SUITES.md');
    drift -= mdDrift;
  }

  if (drift === 0) {
    console.log('\n[accept-count] 文档与账本一致\n');
    process.exit(0);
  }
  if (WRITE) {
    console.log('\n[accept-count] 已按账本改写。再跑一次不带 --write 的，确认对得上。\n');
    process.exit(0);
  }
  console.log('\n[accept-count] 有漂移。跑 node scripts/accept-count.mjs --write 自动修。\n');
  process.exit(1);
}

main();
