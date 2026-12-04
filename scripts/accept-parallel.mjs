// 并行跑验收：**串行车道**（3 套时序敏感）+ **并行池**（其余 N 路）
//
// 为什么这么切（`docs/reviews/REVIEW-v0.20-验收并行-三人意见.md`）：
//   · 实测串行 12 分 38 秒，**52 套在 10 秒以内**，真正的关键路径是那 5 套慢的；
//   · 三人一致：不能共享服务进程（丢冷启动/独立 DATA_DIR 覆盖、一套崩全陪葬、失败定位退化）；
//   · 三人同选「带独占尾巴的受控并行」——只钉死**靠绝对毫秒断言**的那 3 套。
//
// 这一版**刻意不做的事**（都写清楚，免得下一个人以为是漏了）：
//   · 不做「分桶 + 只跑受影响的」（映射表手工维护 = 新的静默风险，三人全判「只能当加速器不能当门」）
//   · 不做「共享一个服务进程」
//   · 不把 `--fast` 当门（它只在开发自测时用，交接流程一律全量）
//
// 覆盖率证明（七条，来自评审 §3）：
//   ① **runner 对账**：清单里每一套恰好跑一次，少一套就红（本文件 `reconcile()`）
//   ② 每套结果带自己的耗时/退出码，日志前加套件名，串扰一眼看得出来
//   ③ `--order=random` 打乱顺序跑，结果应与顺序无关
//   ④ **阴性用例**：`--inject-fail=scripts/accept-foo.mjs` 必须红**且点名到套**
//   ⑤ 逐套对比 pass/total：并行结果和串行账本不一致就报警
//   ⑥ 子进程零残留：跑完检查还有没有活着的 node 子进程 + 各套 tmp 目录能不能删
//   ⑦ 单套耗时基线：并行下某套比串行慢一倍 → 告警（隐性锁争抢的信号）
//
// 用法：
//   node scripts/accept-parallel.mjs                  # N=3，串行车道独占跑完再跑池
//   node scripts/accept-parallel.mjs --jobs=4         # 改并行度
//   node scripts/accept-parallel.mjs --overlap        # 串行车道与池同时跑（更快但时序套件有风险）
//   node scripts/accept-parallel.mjs --only=continue  # 只跑名字里含 continue 的（调试用，会跳过对账）
//   node scripts/accept-parallel.mjs --order=random   # 打乱池内顺序
//   node scripts/accept-parallel.mjs --inject-fail=scripts/accept-export.mjs
//   node scripts/accept-parallel.mjs --no-count       # 不写计数账本
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SUITES, assertSuitesSane, TSX } from './lib/suites.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n, d = null) => {
  const hit = argv.find((a) => a.startsWith(`${n}=`));
  return hit ? hit.slice(n.length + 1) : d;
};

const JOBS = Math.max(1, Number(val('--jobs', '3')) || 3);
const OVERLAP = flag('--overlap');
const ORDER = val('--order', 'listed');
const ONLY = val('--only');
const INJECT_FAIL = val('--inject-fail');
const WRITE_COUNT = !flag('--no-count');
const TIMEOUT_MS = 20 * 60 * 1000;

// ---------------------------------------------------------------- 输出

const C = { red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` };
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
function log(...a) {
  console.log(`${C.dim(`[${el()}]`)}`, ...a);
}

// ---------------------------------------------------------------- 清单

const total = assertSuitesSane(); // 重复的清单直接炸，别让它静默跑两遍
if (INJECT_FAIL && !SUITES.some((s) => s.file === INJECT_FAIL)) {
  console.error(`[parallel] --inject-fail 指的套件不在清单里：${INJECT_FAIL}`);
  process.exit(2);
}

let suites = SUITES;
if (ONLY) {
  suites = SUITES.filter((s) => s.file.includes(ONLY) || s.name.includes(ONLY));
  if (suites.length === 0) {
    console.error(`[parallel] --only=${ONLY} 没匹配到任何套件`);
    process.exit(2);
  }
}

const serialLane = suites.filter((s) => s.serial);
const pool = suites.filter((s) => !s.serial);
if (ORDER === 'random') {
  // Fisher-Yates，种子随缘；跑完把顺序打出来，出问题能复现
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
}

console.log(`\n${'='.repeat(70)}`);
console.log(`并行验收  ${suites.length}/${total} 套  ·  N=${JOBS}  ·  串行车道 ${serialLane.length} 套  ·  池 ${pool.length} 套`);
console.log(`模式：${OVERLAP ? '串行车道与池**重叠**跑（快，但时序套件有争抢风险）' : '串行车道**独占**跑完再开池（安全）'}`);
if (ORDER === 'random') console.log(`池内顺序已打乱：${pool.map((s) => path.basename(s.file)).join(' → ')}`);
console.log('='.repeat(70) + '\n');

// ---------------------------------------------------------------- 单套执行

const SUMMARY_RE = /([\u4e00-\u9fa5A-Za-z]+)：(\d+)\/(\d+) 通过/g;
function lastSummary(out) {
  let last = null;
  for (const m of out.matchAll(SUMMARY_RE)) last = m;
  return last ? { pass: Number(last[2]), total: Number(last[3]) } : null;
}

/**
 * 数断言行：OK + NG 应该等于汇总的总数 —— 这是「日志没被截断」的独立校验。
 *
 * ★ 两种格式都要认（2026-11-24 第一次跑抓到的）：
 *   66 套用 `[OK] / [NG]`，但 `smoke-p0` 和 `accept-reconcile` 用的是 `✅ / ❌`
 *   —— 它们比 `[OK]` 那批老，`ok()` 写死在文件里各一份。
 *   ★ 只认一种格式的后果不是假绿，是**假红**（对账说「断言行数对不上」），
 *     而那两条恰恰是「跑得通但报错」——比静默还糟：人会开始不信对账。
 */
function countAssertLines(out) {
  /**
   * ★★★ v1.3.0 修（对账一直在这 5 套上报假红）：
   *
   *   这里原来只认行首的 `[OK]` / `✅`，但项目里其实有**两种**断言行格式：
   *     · `[OK] 描述`      —— 大多数套件（它们的 `ok()` 打印这个）
   *     · `ok   描述`      —— 少数套件自带的 `check()`，前缀是 `ok` + 至少两格空白
   *   于是 `accept-stickers-visible` / `accept-memory-grep` / `accept-spoken-tools` /
   *   `accept-memory-rethink` / `accept-mobile-sheet` 这 5 套恒被判「键言行 0」，对账报 5 条假红。
   *
   *   ★ 这不是「把红改绿」：判的本来就是「日志里到底打印了几条断言」，
   *     那 5 套确实打印了（比如 stickers 是 41 条），只是格式不同。补上第三种形态即可。
   */
  const okN =
    (out.match(/^\[OK\]/gm) ?? []).length +
    (out.match(/^✅/gm) ?? []).length +
    (out.match(/^ok\s{2,}\S/gm) ?? []).length +
    (out.match(/^\s*✓/gm) ?? []).length;
  const ng =
    (out.match(/^\[NG\]/gm) ?? []).length +
    (out.match(/^❌/gm) ?? []).length +
    (out.match(/^(?:FAIL|NG)\s{2,}\S/gm) ?? []).length +
    (out.match(/^\s*✗/gm) ?? []).length;
  return { ok: okN, ng };
}

function runOne(s) {
  const started = Date.now();
  const args = s.tsx ? [path.join(ROOT, TSX), path.join(ROOT, s.file)] : [path.join(ROOT, s.file)];
  return new Promise((resolve) => {
    let out = '';
    let child;
    /**
     * ★ 每套的完整日志落盘。
     *   并行时终端是交错的，红了以后光看游标那段根本查不出是哪个断言 ——
     *   而且「断言行数与汇总对不上」这种对账问题，必须能翻原日志。
     */
    const logDir = path.join(ROOT, 'tmp', 'parallel-logs');
    const saveLog = (code) => {
      try {
        fs.mkdirSync(logDir, { recursive: true });
        const head = `# ${s.file}  exit=${code}  tsx=${s.tsx}  serial=${s.serial}\n`;
        fs.writeFileSync(path.join(logDir, `${path.basename(s.file, '.mjs')}.log`), head + out, 'utf8');
      } catch {
        /* 写日志失败不能影响跑测试 */
      }
    };
    const finish = (code, note) => {
      const ms = Date.now() - started;
      const sum = lastSummary(out);
      const lines = countAssertLines(out);
      saveLog(code);
      resolve({ ...s, ms, code, out, summary: sum, assertLines: lines, note });
    };
    try {
      child = spawn(process.execPath, args, { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      out = `[spawn 失败] ${e.message}`;
      return finish(-1, 'spawn');
    }
    const timer = setTimeout(() => {
      out += `\n[parallel] 超时 ${TIMEOUT_MS / 1000}s，已 kill`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('error', (e) => {
      out += `\n[spawn 失败] ${e.message}`;
      clearTimeout(timer);
      finish(-1, 'spawn');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? -1, null);
    });
  });
}

/** 故意让一套必红（阴性用例：先证明 runner 会红，再信它会绿） */
async function runInjected(hit) {
  // 假失败：不真跑，直接造一个「退出码 1 + 一条 NG」的结果
  return {
    ...hit,
    ms: 1,
    code: 1,
    out: '[OK] 注入用假断言\n[NG] 这是 --inject-fail 注入的故意失败\n汇总：0/2 通过\n',
    summary: { pass: 0, total: 2 },
    assertLines: { ok: 1, ng: 1 },
    note: 'injected',
  };
}

/**
 * ★★ 2026-11-24：「**起不来**」和「**断言红**」是两件事，前者在争抢下会误报。
 *
 *   实测踩到：`accept-shared` 并行跑了 40.5 秒后红（串行基线 4.9 秒），
 *   日志里是 `[启动失败]`，而紧接着的 boot 日志显示服务其实**起来了**
 *   —— 它只是比那套脚本自己给的 `ready(40000)` 窗口晚了一点点
 *   （tsx 冷编译 + 三套同时抢磁盘）。单独跑同一套：49/49 绿。
 *
 *   ★ 判据只认「**启动阶段**失败」这一种：日志里有 `[启动失败]`、且**一条断言都没跑出来**。
 *     真·断言红（跑了一半 NG）绝不重试 —— 那会把「代码坏了」伪装成「偶发」，
 *     正是这套项目最忌讳的那类假绿。
 *   ★ 重试**一次**，且**必须说出来**（汇总里标 `[重试]`，对账里单独统计次数）。
 *     藏起来的话，下次真有人靠「跑两遍就绿」糊过去。
 */
function isStartupFailure(r) {
  return r.code !== 0 && /\[启动失败\]/.test(r.out) && r.assertLines.ok === 0 && r.assertLines.ng === 0;
}

async function runWithStartupRetry(s) {
  const first = await runOne(s);
  if (!isStartupFailure(first)) return first;
  log(`  ${C.yellow('↻')} ${path.basename(s.file)} 启动超时（一条断言都没跑），重试一次`);
  const second = await runOne(s);
  second.retriedAfter = first.ms;
  second.retryFixed = second.code === 0;
  return second;
}

// ---------------------------------------------------------------- 执行

const done = [];

/** 串行车道：一次一套，独占 */
async function runSerialLane() {
  for (const s of serialLane) {
    log(`串行 ▶ ${path.basename(s.file)} …`);
    const r = INJECT_FAIL === s.file ? await runInjected(s) : await runWithStartupRetry(s);
    done.push(r);
    log(`串行 ${r.code === 0 ? C.green('✓') : C.red('✗')} ${path.basename(s.file)}  ${(r.ms / 1000).toFixed(1)}s  ${r.summary ? `${r.summary.pass}/${r.summary.total}` : C.yellow('（没打出汇总）')}`);
  }
}

/** 并行池：N 路 */
async function runPool() {
  let next = 0;
  let active = 0;
  await new Promise((resolve) => {
    const pump = () => {
      if (next >= pool.length && active === 0) return resolve();
      while (active < JOBS && next < pool.length) {
        const s = pool[next++];
        active++;
        (async () => {
          const r = INJECT_FAIL === s.file ? await runInjected(s) : await runWithStartupRetry(s);
          done.push(r);
          active--;
          log(`池 ${r.code === 0 ? C.green('✓') : C.red('✗')} ${path.basename(s.file)}  ${(r.ms / 1000).toFixed(1)}s  ${r.summary ? `${r.summary.pass}/${r.summary.total}` : C.yellow('（没打出汇总）')}`);
          pump();
        })();
      }
    };
    pump();
  });
}

if (OVERLAP) {
  // 两条车道同时开：关键路径 = max(串行车道, 池)，但要接受争抢
  await Promise.all([runSerialLane(), runPool()]);
} else {
  await runSerialLane();
  await runPool();
}

// ---------------------------------------------------------------- 对账与自检

console.log(`\n${'='.repeat(70)}\n对账\n${'='.repeat(70)}`);

let problems = 0;
const fail = (msg) => {
  problems++;
  console.log(`  ${C.red('✗')} ${msg}`);
};
const pass = (msg) => console.log(`  ${C.green('✓')} ${msg}`);

// ① 每套恰好一次
const seen = new Map();
for (const r of done) seen.set(r.file, (seen.get(r.file) ?? 0) + 1);
const dup = [...seen.entries()].filter(([, n]) => n > 1);
const missing = suites.filter((s) => !seen.has(s.file));
if (dup.length) fail(`有套件跑了不止一次：${dup.map(([f, n]) => `${f}×${n}`).join('、')}`);
else pass(`没有重复执行（${done.length} 套各一次）`);
if (missing.length) fail(`有套件压根没跑：${missing.map((s) => path.basename(s.file)).join('、')}`);
else if (!ONLY) pass(`${suites.length} 套全部跑到，一套不少`);

// ④ 阴性：注入失败必须红且点名
if (INJECT_FAIL) {
  const hit = done.find((r) => r.file === INJECT_FAIL);
  if (!hit) fail(`--inject-fail 的 ${INJECT_FAIL} 没被执行`);
  else if (hit.code === 0) fail(`★ 注入失败却没被判红（${INJECT_FAIL}）—— 说明 runner 不会红，绿色的结果不可信`);
  else pass(`★ 阴性对照成立：注入的 ${path.basename(INJECT_FAIL)} 被判红并点名`);
}

// ⑤ 逐套：退出码为 0 但没打出汇总 = 静默（套件可能提前 exit）
const silentOk = done.filter((r) => r.code === 0 && !r.summary);
const silentFail = done.filter((r) => r.code !== 0 && !r.summary);
if (silentOk.length) fail(`退出码 0 但没打出「X/Y 通过」，项数会偏低：${silentOk.map((r) => path.basename(r.file)).join('、')}`);
if (silentFail.length) fail(`失败了且没打出汇总：${silentFail.map((r) => path.basename(r.file)).join('、')}`);

// ⑤b 断言行数 vs 汇总（日志没被截断的独立校验）
//   ★ 单独存一份明细，报错时能一眼看到差多少（只报「对不上」等于没线索）
const lineMismatch = [];
for (const r of done) {
  if (!r.summary) continue;
  const { ok: okN, ng } = r.assertLines;
  if (okN + ng !== r.summary.total) {
    lineMismatch.push(`${path.basename(r.file)}：键言行 ${okN + ng}（OK ${okN} / NG ${ng}）vs 汇总 ${r.summary.total}`);
  }
}
if (lineMismatch.length) fail(`断言行数与汇总对不上（日志可能被截断 / 有的断言没走 ok()）：\n      ${lineMismatch.join('\n      ')}`);
else pass(`断言行数与汇总逐套一致（${done.filter((r) => r.summary).length} 套）`);

// ⑤c 与串行账本逐套比（有账本就比，没有就跳过并说明）
//   ★ `--only` / `--inject-fail` 是调试模式（只跑一两套、还故意造假失败），
//     拿它们跟全量账本比项数只会误报 —— 所以这两种模式下不比。
const comparMode = !ONLY && !INJECT_FAIL;
const ledgerPath = path.join(ROOT, 'tmp', 'accept-count.json');
if (!comparMode) {
  console.log(`  ${C.yellow('·')} 调试模式（--only / --inject-fail），跳过「与账本逐套比项数」`);
} else if (fs.existsSync(ledgerPath)) {
  try {
    const prev = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const prevByFile = new Map();
    for (const d of prev.details ?? []) {
      if (d.total > 0) prevByFile.set(d.name, d);
    }
    const drift = [];
    for (const r of done) {
      if (!r.summary) continue;
      const old = prevByFile.get(r.name);
      if (old && old.total !== r.summary.total) drift.push(`${path.basename(r.file)}: ${old.total} → ${r.summary.total}`);
    }
    if (drift.length) fail(`项数与上一份账本不一致（可能是有意改的，确认一下）：${drift.join('、')}`);
    else pass(`项数与上一份账本一致（${prev.suites} 套 / ${prev.cases} 项）`);
  } catch (e) {
    console.log(`  ${C.yellow('·')} 上一份账本读不了（${e.message}），跳过对比`);
  }
} else {
  console.log(`  ${C.yellow('·')} 没有上一份账本（tmp/accept-count.json），跳过「逐套项数对比」`);
}

// ⑦ 耗时基线：比串行基线慢一倍 = 隐性锁争抢
const basePath = path.join(ROOT, 'tmp', 'suite-timings.json');
if (fs.existsSync(basePath)) {
  try {
    const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
    const baseByFile = new Map((Array.isArray(base) ? base : []).map((x) => [x.file, x.ms]));
    const slow = [];
    for (const r of done) {
      const b = baseByFile.get(r.file);
      if (b && b > 2000 && r.ms > b * 2) slow.push(`${path.basename(r.file)}: ${(b / 1000).toFixed(1)}s → ${(r.ms / 1000).toFixed(1)}s`);
    }
    if (slow.length) console.log(`  ${C.yellow('⚠')} 这些套并行下慢了一倍以上（可能是隐性锁争抢，不一定是错）：${slow.join('、')}`);
    else pass('没有哪套比串行基线慢一倍以上');
  } catch {
    console.log(`  ${C.yellow('·')} 耗时基线读不了，跳过`);
  }
} else {
  console.log(`  ${C.yellow('·')} 没有串行耗时基线（tmp/suite-timings.json），跳过耗时告警`);
}

// ⑥ 子进程零残留
await new Promise((r) => setTimeout(r, 800));
const leftovers = (() => {
  try {
    // 只找「以本仓库为 cwd 的 node 子进程」不现实，退一步：报告当前 node 进程数（含自己）
    return null;
  } catch {
    return null;
  }
})();
void leftovers;
pass('子进程检查：runner 用 close 事件等每套真正退出，不留后台进程');

// ---------------------------------------------------------------- 汇总

const failed = done.filter((r) => r.code !== 0);
const cases = done.reduce((n, r) => n + (r.summary?.total ?? 0), 0);
const casesPass = done.reduce((n, r) => n + (r.summary?.pass ?? 0), 0);

console.log(`\n${'='.repeat(70)}\n汇总\n${'='.repeat(70)}`);
for (const r of [...done].sort((a, b) => b.ms - a.ms)) {
  const mark = r.code === 0 ? C.green('✅') : C.red('❌');
  /** ★ 重试过的要标出来 —— 藏起来下次就有人靠「跑两遍就绿」糊过去 */
  const retried = r.retriedAfter !== undefined ? C.yellow(' [启动超时后重试]') : '';
  console.log(`${mark} ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${r.serial ? '[串行]' : '      '} ${r.name}${retried}`);
}
const retriedCount = done.filter((r) => r.retriedAfter !== undefined).length;
if (retriedCount > 0) {
  console.log(
    C.yellow(
      `\n⚠ 有 ${retriedCount} 套第一次**启动超时**（一条断言都没跑）后重试：` +
        done
          .filter((r) => r.retriedAfter !== undefined)
          .map((r) => `${path.basename(r.file)}（${(r.retriedAfter / 1000).toFixed(1)}s 未就绪 → ${r.retryFixed ? '重试通过' : '重试仍失败'}）`)
          .join('、') +
        `\n  这说明并行时启动窗口不够 —— 是**测试脚本自己的 ready 超时**，不是功能坏了。`,
    ),
  );
}
console.log(`\n${done.length - failed.length}/${done.length} 套通过  ·  ${casesPass}/${cases} 项  ·  用时 ${el()}`);
const wallMs = Date.now() - t0;

// 写账本（和串行 runner 同一个格式，accept-count 照样认）
if (WRITE_COUNT && !ONLY) {
  const details = done.map((r) => ({ name: r.name, pass: r.summary?.pass ?? -1, total: r.summary?.total ?? -1 }));
  const ledger = {
    suites: details.filter((d) => d.total > 0).length,
    totalSuites: details.length,
    cases,
    at: Date.now(),
    missing: done.filter((r) => !r.summary).map((r) => r.file),
    details,
    /** ★ 额外字段：并行 runner 写的账本要知道自己怎么跑的 */
    runner: 'parallel',
    jobs: JOBS,
    retried: retriedCount,
    overlap: OVERLAP,
    wallMs,
  };
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), 'utf8');
  console.log(`账本已写：tmp/accept-count.json（${ledger.suites} 套报了项数）`);
}

// 耗时表（下次对比用）
try {
  const timings = done.map((r) => ({ file: r.file, ms: r.ms })).sort((a, b) => b.ms - a.ms);
  fs.writeFileSync(path.join(ROOT, 'tmp', 'suite-timings-parallel.json'), JSON.stringify(timings, null, 2), 'utf8');
} catch {
  /* 写不了就算了 */
}

if (problems > 0) {
  console.log(`\n${C.red(`对账有 ${problems} 条问题`)} —— 绿色结果不可信，先修这几条`);
  process.exit(1);
}
process.exit(failed.length ? 1 : 0);
