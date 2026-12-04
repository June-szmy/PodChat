// 承诺检查（v0.13.2 起，v0.13.4 扩了口径）：文档里每个「绝对化形容词」都必须能指到一个可执行断言
//
// ★ 这个脚本本身就是千问第七轮那条元建议的落地：
//
//   「文档里每一个『立刻 / 几乎 / 只 / 全部 / 永远 / 绝不 / 不花钱』，
//     都必须绑定一个可执行断言编号；绑不上的，把形容词删掉。」
//
//   ★ 而这条规矩**自己也需要被检查** —— 否则它只是又一句形容词。
//     所以有这个东西。
//
// ★ 为什么要有 baseline（baseline 而不是直接全红）：
//   第一次扫全文，几十处命中，其中一大半对应的实现还没修 → CI 全红 →
//   **第三天有人给它加 `|| true`**。制度死于第一次全红，这很常见。
//
//   所以：
//     · baseline 里的条目只**警告**，不阻塞
//     · **只对新增违规 fail**
//     · baseline **只许减不许增**（条目消失时提醒「可以删掉了」）
//
// ★★ v0.13.4（千问第八轮第 2 条）改了两件事，都是她提的、我认的：
//
//   ① **版本沿革表不再整体豁免**。
//      v0.13.2 里 `| **v0.x** |` 开头的行整行跳过 —— 理由是「历史记录不是规格承诺」。
//      但版本表是**新能力对外宣告的地方**，形容词密度最高，跳过它等于
//      把最容易出问题的人口豁免了（她的论据举错了行，结论是对的）。
//      现在：历史行一次性登记进 `versionEntries` baseline（只减不增），**新增行照常扫描**。
//
//   ② **`<!-- promises-ok -->` 必须带理由，且豁免计数单调不增**。
//      她的原话：「否则它会在半年内变成第二个 `|| true`」。
//      没写理由的豁免 → 直接进违规（不是豁免），提示你写成
//      `<!-- promises-ok: 这里在讨论词表本身 -->`。
//      理由长度下限 2 字：`<!-- promises-ok: ok -->` 这种等于没写。
//
// 用法：
//   node scripts/check-promises.mjs                  # CI 模式：只 fail 新增
//   node scripts/check-promises.mjs --all            # 全量盘点（人工复查用）
//   node scripts/check-promises.mjs --update-baseline # 把当前所有违规写进 baseline（含版本表）
//   node scripts/check-promises.mjs --ok-list        # 只列所有豁免标记及理由
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASELINE = path.join(ROOT, 'docs', 'promises-baseline.json');

/**
 * 敏感词表。
 *
 * ★ 可加 —— 这次的教训词是「几乎不花钱」，下次可能是「实时」「零延迟」。
 *   加词的门槛：这个词**在中文技术文档里会让人预期一个可验证的性质**。
 *   「很快」不算（太软，没法验）；「零延迟」算（能验）。
 */
const WORDS = [
  // ★ 只留「描述运行时行为、且能被断言验证」的词。
  //   「全部」「一定」「保证」一开始也在表里，第一次扫出 574 处 ——
  //   绝大多数是「8 个窟窿全部补上」这种描述历史动作的用法，不是运行时承诺。
  //   制度死于第一次全红，所以按「这个词真的会让人预期一个可验证性质」收紧。
  '立刻',
  '几乎不',
  '只回',
  '只对',
  '零延迟',
  '零成本',
  '不花钱',
];

/** 断言 ID：`B-03` / `S-07` / `K-12` / `T-01` 这种 */
const ASSERT_ID = /\b[A-Z]-\d{2}\b/;

/** 豁免标记：`<!-- promises-ok: 理由 -->`（v0.13.4 起理由必填） */
const OK_MARK = 'promises-ok';
const OK_MARK_RE = /<!--\s*promises-ok(?:\s*[:：]\s*([^]*?))?\s*-->/;
/** 理由至少 3 个非空白字符（`ok`、`无`、`算了` 这种等于没写） */
const MIN_REASON = 3;

/** 版本沿革表行：`| **v0.13** | … |` */
const VERSION_ROW = /^\|\s*\*\*v0\./;

/**
 * 扫哪些文件（文档才会出现承诺；代码注释不算）。
 *
 * ★ 只扫**规格**，不扫历史记录和计划：
 *   CHANGELOG / REVIEW / UX-PLAN 里天然会引用旧措辞（「原来写的『立刻闭嘴』」），
 *   把它们算成违规等于让「记录历史」这件事本身违规。
 *   ★ 但版本沿革表在 DESIGN.md 里，所以「历史」是靠 baseline 区分的，不是靠文件区分。
 *
 * ★★ v0.14.5 拆文档之后，规格散在 `docs/design/spec/` 的 8 篇里。
 *   **这里必须逐个列全** —— 漏一篇不是「少扫一点」，是承诺检查对那一整块规格静默失效，
 *   而它看起来仍然是绿的。改文档结构时同步改这个数组（DESIGN.md 入口的维护规矩第 4 条）。
 */
const TARGETS = [
  'docs/DESIGN.md',
  'docs/design/spec/01-目标与架构.md',
  'docs/design/spec/02-数据与会话.md',
  'docs/design/spec/03-群聊与上下文.md',
  'docs/design/spec/04-记忆与检索.md',
  'docs/design/spec/05-识图与联网.md',
  'docs/design/spec/06-运行态与可靠性.md',
  'docs/design/spec/07-文件与共享区.md',
  'docs/design/spec/08-界面与配置.md',
  'docs/design/spec/09-历史与评审.md',
  'README.md',
  'docs/KNOWN-ISSUES.md',
  'docs/reference/TERMS.md',
];

function normalize(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function h(s) {
  return createHash('sha256').update(normalize(s), 'utf8').digest('hex').slice(0, 16);
}

/** 取出这一行的豁免理由（null = 没有标记；'' = 有标记但没理由） */
export function okReason(line) {
  const m = OK_MARK_RE.exec(line);
  if (!m) return null;
  const reason = (m[1] ?? '').trim();
  const solid = reason.replace(/[\s\p{P}\p{S}]/gu, '');
  return solid.length >= MIN_REASON ? reason : '';
}

/**
 * 扫一段文本，返回违规行。
 *
 * ★ 抽成纯函数是为了能被 `accept-promises.mjs` 直接 import 验 ——
 *   「制度自己也要被检查」这句话，落到代码上就是这一行导出。
 *
 * 返回的每条带 `kind`：
 *   · `prose`   —— 正文里的绝对化措辞，没有断言 ID
 *   · `version` —— 版本沿革表里的（历史行靠 baseline 抑制，新增行会红）
 *   · `bare_ok` —— 豁免标记没写理由（这本身是违规，不是豁免）
 */
export function scanText(content, rel = '(inline)') {
  const lines = String(content).split('\n');
  const out = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    // 代码块里的东西不算（那可能是 prompt 示例、日志样例、命令输出）
    if (/^\s*```/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // 表格里的分隔行 / 空行跳过
    const line = raw;
    if (!line.trim()) continue;

    const hitWord = WORDS.find((w) => line.includes(w));
    if (!hitWord) continue;

    // ★ 版本沿革表**不再整行跳过**（v0.13.4）：只换分类，不换扫描
    const isVersion = VERSION_ROW.test(line);

    // 显式豁免：必须带理由（本行或上一行）
    const reasonHere = okReason(line);
    const reasonAbove = i > 0 ? okReason(lines[i - 1]) : null;
    if (reasonHere && reasonHere !== '') continue;
    if (reasonHere === '') {
      out.push({ kind: 'bare_ok', file: rel, line: i + 1, word: hitWord, text: line.trim(), hash: h(line) });
      continue;
    }
    if (reasonAbove && reasonAbove !== '') continue;
    if (reasonAbove === '') {
      // 上一行的裸标记替这一行豁免 —— 同样算没写理由
      out.push({ kind: 'bare_ok', file: rel, line: i + 1, word: hitWord, text: line.trim(), hash: h(line) });
      continue;
    }

    // 本行 ±3 行内有断言 ID 就算绑上了（一段话里断言往往标在段末）
    const near = [lines[i], lines[i - 1], lines[i - 2], lines[i - 3], lines[i + 1], lines[i + 2], lines[i + 3]].filter(Boolean);
    if (near.some((l) => ASSERT_ID.test(l))) continue;
    out.push({ kind: isVersion ? 'version' : 'prose', file: rel, line: i + 1, word: hitWord, text: line.trim(), hash: h(line) });
  }
  return out;
}

/** 数「用了几个豁免」——比上次多就不许（千问第八轮第 2 条） */
export function countOkMarks(content) {
  const lines = String(content).split('\n');
  // 只数真的用上的（标记 + 同一段里出现敏感词），否则「文档里介绍这个语法」也算进去了
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!OK_MARK_RE.test(lines[i])) continue;
    const near = [lines[i], lines[i - 1], lines[i + 1]].filter(Boolean);
    if (near.some((l) => WORDS.some((w) => l.includes(w)))) n += 1;
  }
  return n;
}

/** 扫一个文件 */
function scanFile(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  return scanText(fs.readFileSync(abs, 'utf8'), rel);
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE)) return { entries: [], versionEntries: [], okMarks: 0 };
  try {
    const b = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
    return { ...b, entries: b.entries ?? [], versionEntries: b.versionEntries ?? [], okMarks: Number(b.okMarks ?? 0) };
  } catch {
    return { entries: [], versionEntries: [], okMarks: 0 };
  }
}

function saveBaseline(b) {
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, JSON.stringify(b, null, 2) + '\n', 'utf8');
}

function main() {
  const all = process.argv.includes('--all');
  const update = process.argv.includes('--update-baseline');
  const okList = process.argv.includes('--ok-list');

  const scanned = TARGETS.flatMap((f) => scanFile(f));
  const violations = scanned.filter((v) => v.kind !== 'bare_ok');
  const bareOk = scanned.filter((v) => v.kind === 'bare_ok');
  const prose = violations.filter((v) => v.kind === 'prose');
  const version = violations.filter((v) => v.kind === 'version');
  const baseline = loadBaseline();
  const known = new Set(baseline.entries.map((e) => e.hash));
  const knownVersion = new Set(baseline.versionEntries.map((e) => e.hash));

  if (okList) {
    console.log(`\n[check-promises] 豁免标记（当前 ${baseline.okMarks} 个是登记过的）`);
    for (const f of TARGETS) {
      const abs = path.join(ROOT, f);
      if (!fs.existsSync(abs)) continue;
      fs.readFileSync(abs, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const r = okReason(line);
          if (r !== null) console.log(`  ${f}:${i + 1}  ${r === '' ? '（没写理由 ✗）' : `理由：${r}`}`);
        });
    }
    return;
  }

  const okMarksNow = TARGETS.reduce((n, f) => {
    const abs = path.join(ROOT, f);
    return fs.existsSync(abs) ? n + countOkMarks(fs.readFileSync(abs, 'utf8')) : n;
  }, 0);

  if (update) {
    const entries = [...prose]
      .map((v) => ({ hash: v.hash, file: v.file, text: v.text, addedAt: new Date().toISOString().slice(0, 10) }))
      .filter((e, i, arr) => arr.findIndex((x) => x.hash === e.hash) === i);
    const versionEntries = [...version]
      .map((v) => ({ hash: v.hash, file: v.file, text: v.text, addedAt: new Date().toISOString().slice(0, 10) }))
      .filter((e, i, arr) => arr.findIndex((x) => x.hash === e.hash) === i);
    saveBaseline({
      updatedAt: new Date().toISOString().slice(0, 10),
      owner: '知理',
      target: 'v0.14',
      dueAt: '2026-12-31',
      okMarks: okMarksNow,
      entries,
      versionEntries,
    });
    console.log(`[check-promises] baseline 已写：正文 ${entries.length} 条 / 版本表 ${versionEntries.length} 条 / 豁免 ${okMarksNow} 个`);
    console.log(`  → ${path.relative(ROOT, BASELINE)}`);
    return;
  }

  const fresh = prose.filter((v) => !known.has(v.hash));
  const freshVersion = version.filter((v) => !knownVersion.has(v.hash));
  const stale = baseline.entries.filter((e) => !prose.some((v) => v.hash === e.hash));
  const staleVersion = baseline.versionEntries.filter((e) => !version.some((v) => v.hash === e.hash));

  console.log(`\n[check-promises] 扫了 ${TARGETS.length} 个文件`);
  console.log(`  正文命中且没有断言：${prose.length} 处（baseline ${prose.length - fresh.length} / 新增 ${fresh.length}）`);
  console.log(`  版本沿革表命中：${version.length} 处（历史 ${version.length - freshVersion.length} / 新增 ${freshVersion.length}）`);
  console.log(`  豁免标记：${okMarksNow} 个（登记过 ${baseline.okMarks} 个）`);
  console.log(`  没写理由的豁免（阻塞）：${bareOk.length} 处`);
  if (stale.length + staleVersion.length > 0) console.log(`  baseline 里已失效（可以删掉）：${stale.length + staleVersion.length} 条`);

  if (all || fresh.length > 0 || freshVersion.length > 0) {
    for (const v of all ? violations : [...fresh, ...freshVersion]) {
      console.log(`\n  ${v.file}:${v.line}  「${v.word}」${v.kind === 'version' ? '（版本沿革表）' : ''}`);
      console.log(`    ${v.text.slice(0, 150)}`);
    }
  }
  for (const v of bareOk) {
    console.log(`\n  ✗ ${v.file}:${v.line}  豁免标记没写理由`);
    console.log(`    ${v.text.slice(0, 150)}`);
    console.log('    改成 <!-- promises-ok: 这里在讨论词表本身 -->');
  }

  if (stale.length + staleVersion.length > 0) {
    console.log('\n  可删除的 baseline 条目（实现/措辞已经改好了）：');
    for (const s of [...stale, ...staleVersion].slice(0, 20)) console.log(`    - ${s.file}: ${s.text.slice(0, 90)}`);
    if (stale.length + staleVersion.length > 20) console.log(`    ……还有 ${stale.length + staleVersion.length - 20} 条`);
  }

  const fail =
    fresh.length + freshVersion.length + bareOk.length > 0 || (baseline.okMarks > 0 && okMarksNow > baseline.okMarks);

  if (fail) {
    console.log('\n✗ 承诺检查没通过。三种改法：\n' +
      '   ① 补一个断言 ID（如 B-03），并在 §21.6 的承诺表里登记；\n' +
      '   ② 把形容词删掉，改写成描述实际行为的句子；\n' +
      '   ③ 确实不需要断言的（比如引号里在讨论这个词本身），行内写 <!-- promises-ok: 理由 -->。');
    if (okMarksNow > baseline.okMarks) {
      console.log(`\n  ✗ 豁免多了 ${okMarksNow - baseline.okMarks} 个（${baseline.okMarks} → ${okMarksNow}）。`);
      console.log('    豁免只能减不能增；确实要加，得在 CHANGELOG 里写清为什么，再跑 --update-baseline。');
    }
    process.exit(1);
  }
  console.log('\n✓ 没有新增违规');
}

if (import.meta.filename === process.argv[1]) main();
