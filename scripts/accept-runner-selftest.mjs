// v0.21.7 验收 · 并行 runner 自身（**先证明它会红，再信它会绿**）
//
// 为什么需要这一套：
//   并行 runner 是「测试的测试」——它绿不代表代码对，只代表「该跑的都跑了、没被静默跳过」。
//   而这类东西最容易出的问题是**它永远绿**（清单抄错、对账逻辑瞎了、日志截断了还判通过）。
//   所以本套件的重点是**阴性用例**：故意造几种「该红」的情况，看 runner 会不会红、会不会点名。
//
// 验什么：
//   ① 清单自检：`scripts/lib/suites.mjs` 是唯一真源，重复/缺字段必须炸
//   ② 两个 runner 读同一份清单（套数、串行划法一致）—— 防「照抄一份、然后漂」
//   ③ ★ 断言行数口径：`[OK]/[NG]` 和 `✅/❌` 两种格式都要认
//      （66 套用前者，smoke-p0 / accept-reconcile 用后者；只认一种会假红）
//   ④ ★★ 注入失败必须红且点名（`--inject-fail`）
//   ⑤ ★★ 只跑一套时不得声称「全跑完了」（`--only` 必须跳过对账，不能假绿）
//   ⑥ 串行车道真的是 4 套、且是真的那 4 套（v1.22.2 未发版桌面壳 PoC 新增 desktop-shell）
//   ⑦ 账本字段：并行写 `runner:'parallel'` + `jobs`，串行写 `runner:'serial'`；`accept-count` 都认
//   ⑧ 每套日志落盘（`tmp/parallel-logs/<suite>.log`），红了能翻
//
// 用法：node scripts/accept-runner-selftest.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
};

console.log('\n=== v0.21.7 验收：并行 runner 自身 ===\n');

// ---------------------------------------------------------------- ① 清单自检
console.log('--- ① 清单是唯一真源，且能自证 ---');
const suitesMod = await import('./lib/suites.mjs');
const { SUITES, SERIAL_FILES, assertSuitesSane } = suitesMod;

let saneOk = true;
try {
  sanity: {
    assertSuitesSane();
  }
} catch {
  saneOk = false;
}
ok('★ 清单自检通过（无重复、无缺字段）', saneOk && SUITES.length > 60, `${SUITES.length} 套`);
ok('★ 自检真会炸：重复的文件名会被抓到', (() => {
  // 不能真改 SUITES（会影响后面的断言），所以照抄一份逻辑验判据
  const seen = new Map();
  const fake = [...SUITES, { name: '重复的假套件', file: SUITES[0].file, tsx: false }];
  try {
    for (const s of fake) {
      if (seen.has(s.file)) throw new Error('dup');
      seen.set(s.file, s.name);
    }
    return false;
  } catch {
    return true;
  }
})(), '');

// ---------------------------------------------------------------- ② 两个 runner 读同一份
console.log('\n--- ② 两个 runner 读同一份清单（防「照抄一份然后漂」）---');
const allSrc = fs.readFileSync(path.join(ROOT, 'scripts/accept-all.mjs'), 'utf8');
const parSrc = fs.readFileSync(path.join(ROOT, 'scripts/accept-parallel.mjs'), 'utf8');
ok('★★ accept-all.mjs 从 lib/suites.mjs 引清单（不再内联一份）', /from '\.\/lib\/suites\.mjs'/.test(allSrc) && !/const suites = \[\s*\{ name:/.test(allSrc), '');
ok('★★ accept-parallel.mjs 也从同一份引', /from '\.\/lib\/suites\.mjs'/.test(parSrc), '');
ok('★ 两边都调了 assertSuitesSane（重复的清单直接炸，不静默跑两遍）', /assertSuitesSane/.test(allSrc) && /assertSuitesSane/.test(parSrc), '');

// ---------------------------------------------------------------- ③ 断言行数口径
console.log('\n--- ③ 断言计数要认两种格式（踩过的假红）---');
const parallelRunnerSrc = parSrc;
ok('★★ 数 [OK] / [NG]', /match\(\/\^\\\[OK\\\]\/gm\)/.test(parallelRunnerSrc), '');
ok('★★ 也数 ✅ / ❌（smoke-p0 / accept-reconcile 是这格式，只认一种会假红）', /match\(\/\^✅\/gm\)/.test(parallelRunnerSrc) && /match\(\/\^❌\/gm\)/.test(parallelRunnerSrc), '');
/** 用同一段文本，照 runner 的口径算一遍，确认「两种格式混着也数得对」 */
function countLikeRunner(out) {
  const okN = (out.match(/^\[OK\]/gm) ?? []).length + (out.match(/^✅/gm) ?? []).length;
  const ng = (out.match(/^\[NG\]/gm) ?? []).length + (out.match(/^❌/gm) ?? []).length;
  return { ok: okN, ng };
}
const mixed = ['[OK] a', '✅ b', '[NG] c', '❌ d', '摘要：2/4 通过'].join('\n');
const counted = countLikeRunner(mixed);
ok('★ 混合格式也数得对（2 OK + 2 NG = 4）', counted.ok === 2 && counted.ng === 2, JSON.stringify(counted));

// ---------------------------------------------------------------- ④ 注入失败必须红
console.log('\n--- ④ ★★ 阴性用例：注入失败必须红且点名 ---');
function runNode(args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    let out = '';
    const c = spawn(process.execPath, args, { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const t = setTimeout(() => c.kill('SIGKILL'), timeoutMs);
    c.stdout.on('data', (d) => (out += d.toString()));
    c.stderr.on('data', (d) => (out += d.toString()));
    c.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

const injected = await runNode([path.join(ROOT, 'scripts/accept-parallel.mjs'), '--inject-fail=scripts/accept-export.mjs', '--only=export', '--no-count']);
ok('★★ 注入失败 → 退出码非 0（runner 会红）', injected.code !== 0, `exit=${injected.code}`);
ok('★★ 而且点名到套（日志里出现被注入的那套）', /accept-export\.mjs/.test(injected.out), '');
ok('★ 报错写明「runner 不会红，绿色的结果不可信」这类话，不只是扔个码', /不可信|不会红|被判红/.test(injected.out), '');
ok('★ 调试模式跳过「与账本比项数」（否则注入的假失败会被当成真的漂移）', /调试模式/.test(injected.out), '');

// ---------------------------------------------------------------- ⑤ --only 不得假绿
console.log('\n--- ⑤ --only 不许自称「全跑完了」---');
ok('★★ --only 时不写账本（拿 1 套的账本去对账会毁掉 67 套的数字）', /if \(WRITE_COUNT && !ONLY\)/.test(parSrc), '');
ok('★ --only 时跳过「全部跑到」这条对账', /else if \(!ONLY\) pass\(/.test(parSrc), '');
ok('★ 对账里保留「有套件压根没跑」这条硬断言（缺套即红）', /有套件压根没跑/.test(parSrc), '');

// ---------------------------------------------------------------- ⑥ 串行车道
console.log('\n--- ⑥ 串行车道：4 套（3 套绝对时序 + 桌面壳打包舞台），而且就是那 4 套 ---');
ok('★ 串行车道正好 4 套', SERIAL_FILES.size === 4, `${SERIAL_FILES.size} 套`);
ok('★★ 是 queue / turn-timeout / grep / desktop-shell（绝对毫秒三套 + 共享打包舞台一套）', ['scripts/accept-queue.mjs', 'scripts/accept-turn-timeout.mjs', 'scripts/accept-grep.mjs', 'scripts/accept-desktop-shell.mjs'].every((f) => SERIAL_FILES.has(f)), [...SERIAL_FILES].join(', '));
ok('★ 划法写成了注释（为什么钉这四套，下一个人不用重新推）', /绝对毫秒|154 秒|2 秒断/.test(fs.readFileSync(path.join(ROOT, 'scripts/lib/suites.mjs'), 'utf8')), '');

// ---------------------------------------------------------------- ⑦ 账本字段
console.log('\n--- ⑦ 账本：两个 runner 写的要能分开 ---');
ok('★ 串行写 runner:\'serial\'', /runner: 'serial'/.test(allSrc), '');
ok('★ 并行写 runner:\'parallel\' + jobs + overlap', /runner: 'parallel'/.test(parSrc) && /jobs: JOBS/.test(parSrc) && /overlap: OVERLAP/.test(parSrc), '');
ok('★ 两边都写 at + details + cases（人看的那几列）', /details,/.test(allSrc) && /details,/.test(parSrc) && /cases,/.test(allSrc) && /cases,/.test(parSrc), '');
/**
 * ★ 这里第一版写错过：我断言 accept-count 认 `details`，可它**根本不读**那一段
 *   （`accept-count.mjs:51` 只解构 `suites / cases / at / missing`）。
 *   断言要对准**消费方真正读的字段**，不能按「我觉得它该读什么」写 ——
 *   这和 v0.11 那次「数 ## 人设 出现几次挡不住 persona 重复注入」是同一个错。
 */
const countSrc = fs.readFileSync(path.join(ROOT, 'scripts/accept-count.mjs'), 'utf8');
const consumed = (countSrc.match(/const \{ ([^}]+) \} = ledger/) ?? [])[1]?.split(',').map((s) => s.trim()) ?? [];
ok('★ accept-count 真读的四个字段：suites / cases / at / missing', consumed.length === 4 && ['suites', 'cases', 'at', 'missing'].every((k) => consumed.includes(k)), consumed.join(', '));
ok('★★ 两个 runner 写的账本都带这四个字段（并行账本不会让对账炸）', ['suites', 'cases', 'at', 'missing'].every((k) => new RegExp(`\\b${k}[,:]`).test(allSrc) && new RegExp(`\\b${k}[,:]`).test(parSrc)), '');

// ---------------------------------------------------------------- ⑧ 日志落盘 + 耗时基线
console.log('\n--- ⑧ 红了要能翻日志 / 慢一倍要能预警 ---');
ok('★★ 每套日志落盘到 tmp/parallel-logs/', /parallel-logs/.test(parSrc) && /saveLog/.test(parSrc), '');
ok('★ 日志头写明 exit / tsx / serial（一眼看出是怎么跑的）', /exit=\$\{code\}/.test(parSrc), '');
ok('★★ 串行 runner 写耗时基线 tmp/suite-timings.json', /suite-timings\.json/.test(allSrc), '');
ok('★★ 并行 runner 读它并判「慢一倍」', /suite-timings\.json/.test(parSrc) && /\* 2/.test(parSrc), '');

// ---------------------------------------------------------------- ⑨ 启动超时重试（2026-11-24 抓到的）
console.log('\n--- ⑨ 「起不来」≠「断言红」---');
/**
 * 起因：`accept-shared` 并行下 40.5 秒红，日志是 `[启动失败]`，但紧接着的 boot 日志
 * 显示服务其实起来了 —— 只是比脚本自己的 `ready(40000)` 晚了一点点。
 * 单独跑同一套：49/49 绿。
 *
 * ★ 判据必须**只认启动阶段失败**：日志里有 `[启动失败]` 且一条断言都没跑出来。
 *   真·断言红绝不能被重试 —— 那会把「代码坏了」伪装成「偶发」。
 */
function isStartupFailure(r) {
  return r.code !== 0 && /\[启动失败\]/.test(r.out) && r.assertLines.ok === 0 && r.assertLines.ng === 0;
}
const fakeResults = [
  { name: '启动超时', code: 1, out: '[启动失败]\n[boot] data dir: …', assertLines: { ok: 0, ng: 0 } },
  { name: '真·断言红', code: 1, out: '[OK] 一条\n[NG] 真失败\n摘要：1/2 通过', assertLines: { ok: 1, ng: 1 } },
  { name: '跑了一半崩', code: 1, out: '[OK] a\n[OK] b\nError: boom', assertLines: { ok: 2, ng: 0 } },
  { name: '正常绿', code: 0, out: '[OK] a\n摘要：1/1 通过', assertLines: { ok: 1, ng: 0 } },
];
const verdicts = fakeResults.map((r) => isStartupFailure(r));
ok('★★ 只有「启动失败 + 零断言」才判成可重试', verdicts[0] === true && verdicts[1] === false && verdicts[2] === false && verdicts[3] === false, verdicts.map((v, i) => `${fakeResults[i].name}=${v}`).join(' '));
ok('★★ 真·断言红**绝不**重试（会把「代码坏了」伪装成「偶发」）', verdicts[1] === false && verdicts[2] === false, '');
ok('★ runner 里真的用了这个判据（不是只写了函数）', /runWithStartupRetry/.test(parSrc) && /isStartupFailure/.test(parSrc), '');
ok('★ 只重试一次（不是无限重试糊过去）', (parSrc.match(/await runOne\(s\)/g) ?? []).length === 2, `${(parSrc.match(/await runOne\(s\)/g) ?? []).length} 处调用`);
ok('★★ 重试过要在汇总里标出来 + 单独统计次数（藏起来下次就有人靠「跑两遍就绿」糊过去）', /启动超时后重试/.test(parSrc) && /retriedCount/.test(parSrc) && /retried: retriedCount/.test(parSrc), '');

// ---------------------------------------------------------------- ⑩ 端口：绑得上 ≠ fetch 得了
console.log('\n--- ⑩ 端口必须「能 fetch」，不只是「能 bind」---');
/**
 * ★★ 2026-11-24 抓到的第二个「并行才红」：
 *   `accept-recall` 拿到 **4045**，`fetch('http://127.0.0.1:4045')` 直接抛
 *   `TypeError: fetch failed [cause]: Error: bad port` —— **根本不是网络问题**。
 *   WHATWG fetch 规范有一张「绝对不能连」的端口表（1719/1720/1723/2049/3659/4045/4190/5060/6000/6665~…），
 *   undici 照单拒；而 `net.Server.listen` 不管这张表。
 *
 *   → 「绑得上」和「能 fetch」是两个判据。`freePort` 两件都验过才算数。
 *   ★ 这个 bug 一直都在（串行也会中），只是串行时抽中那几个号的概率低。
 */
const portMod = await import('./lib/port.mjs');
const { isFetchablePort, FORBIDDEN_PORTS } = portMod;
ok('★ forbidden 表收录了那几个真踩到的（1719 / 1720 / 4045 / 6000）', [1719, 1720, 4045, 6000].every((p) => FORBIDDEN_PORTS.has(p)), `${FORBIDDEN_PORTS.size} 个`);
ok('★★ 55760 / 14607 这类正常端口不被误杀', isFetchablePort(55760) && isFetchablePort(14607) && !isFetchablePort(4045), '');
ok('★ 越界值当不可用（0 / 负数 / 65536）', !isFetchablePort(0) && !isFetchablePort(-1) && !isFetchablePort(65536), '');

// 真抽 30 个：一个都不能落进 forbidden
const drawn = [];
for (let i = 0; i < 30; i++) drawn.push(await portMod.freePort(0));
const drawnBad = drawn.filter((p) => !isFetchablePort(p));
ok('★★ 真抽 30 个端口，一个都不在 forbidden 里', drawnBad.length === 0, drawnBad.length ? `坏的：${drawnBad.join(',')}` : `样例 ${drawn.slice(0, 6).join(', ')}`);

// pair 也要两个都合法
const pairs = [];
for (let i = 0; i < 8; i++) pairs.push(await portMod.freePortPair());
const badPairs = pairs.filter(([a, b]) => !isFetchablePort(a) || !isFetchablePort(b) || a === b);
ok('★★ freePortPair 两个都合法且不同', badPairs.length === 0, badPairs.length ? JSON.stringify(badPairs) : `样例 ${pairs.slice(0, 3).map((p) => p.join('/')).join('  ')}`);

// ---------------------------------------------------------------- 收尾
const pass = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).map((r) => r.name);
if (failed.length) {
  console.log('\n未通过：');
  for (const n of failed) console.log(`  - ${n}`);
}
console.log(`\n并行 runner：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
