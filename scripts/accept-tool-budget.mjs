// v0.14.10 验收 · 工具预算（单次读 / 每 turn 读 / 工具轮数 + 截断补偿）
//
// 为什么有这一版（DESIGN §29.4 补充）：
//   v0.14 把三个数写死成 8KB / 64KB / 2 轮，普通问答没事，**读长文档会卡死**：
//   一份 447 行 / 29KB 的规格，单次 8KB 要 4 次、每轮 64KB 只够两次、2 轮不给第三次 ——
//   三个闸任何一层卡住都读不完（11-22 让千问评审设计稿时实测踩到）。
//
// 验什么：
//   · 默认值 / 省钱模式 / 范围校验（纯函数 + HTTP）
//   · read_file 的「默认读到字节预算为止」、limit:0 的语义、nextOffset、16MiB 上限、超长单行
//   · 轮数：roundsWithBonus（纯函数：4+截断=6、封顶 8）+ 接线断言
//   · 成本面板的上界要跟着变（worstCaseRounds），否则又变成低估
//
// 用法：node scripts/accept-tool-budget.mjs（accept-all 用 tsx 跑）
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'budget-data');
const PORT = await freePort(14841);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const budgets = await import('../apps/server/src/core/budgets.ts');
const files = await import('../apps/server/src/core/files.ts');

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
async function ready(timeout = 40000) {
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
function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

console.log('\n=== v0.14.10 验收：工具预算 ===\n');

// ================================================================ ① 纯函数：默认值 / 范围 / 补偿
console.log('--- ① 默认值与补偿轮数 ---');
ok(
  '默认 64KB / 128KB / 4 轮（实用优先）',
  budgets.BUDGET_DEFAULTS.readBytes === 64 * 1024 &&
    budgets.BUDGET_DEFAULTS.turnReadBytes === 128 * 1024 &&
    budgets.BUDGET_DEFAULTS.toolRounds === 4,
  JSON.stringify(budgets.BUDGET_DEFAULTS),
);
ok(
  '省钱模式 = v0.14 口径（8KB / 64KB / 2 轮）',
  budgets.BUDGET_FRUGAL.readBytes === 8 * 1024 &&
    budgets.BUDGET_FRUGAL.turnReadBytes === 64 * 1024 &&
    budgets.BUDGET_FRUGAL.toolRounds === 2,
  JSON.stringify(budgets.BUDGET_FRUGAL),
);
/**
 * ★★ 2026-11-25：上限从 256KB/512KB 抬到 1MB（三人一致）。
 *   这两条单独立在这里，是因为「改了上限但忘了改范围」和「范围改了但硬顶没改」
 *   在 HTTP 层看起来都可能正常 —— 前者是填不进去，后者是填进去也不生效。
 */
ok('★★ 单次读范围上限 = 1MB（原 256KB）', budgets.BUDGET_RANGES.readBytes.max === 1024 * 1024, String(budgets.BUDGET_RANGES.readBytes.max));
ok('★★ 每轮读范围上限 = 1MB（原 512KB）', budgets.BUDGET_RANGES.turnReadBytes.max === 1024 * 1024, String(budgets.BUDGET_RANGES.turnReadBytes.max));
ok('默认值没跟着抬（还是 64KB/128KB，1MB 只是保险丝）', budgets.BUDGET_DEFAULTS.readBytes === 64 * 1024 && budgets.BUDGET_DEFAULTS.turnReadBytes === 128 * 1024, '');
ok('没有截断 → 不给补偿（4 轮就是 4 轮）', budgets.roundsWithBonus(4, false) === 4, String(budgets.roundsWithBonus(4, false)));
ok('★ 有截断 → 多给 2 轮（4 → 6）', budgets.roundsWithBonus(4, true) === 6, String(budgets.roundsWithBonus(4, true)));
ok('★ 没有硬上限：8 + ceil(8/2) = 12', budgets.roundsWithBonus(8, true) === 12, String(budgets.roundsWithBonus(8, true)));
/**
 * ★★ v0.21.8：设置范围 8 → 64，且**「能填多少」与「真跑多少」是两个数**。
 *   之前 `budgetRanges.toolRounds.max === 8` 和文案里的「没有硬上限」自相矛盾：
 *   用户填 10 会被拒，报的却是「只能是 2~8 之间的整数」。
 */
ok('★★ 基础轮数可填到 64（设置范围放宽，文案才对得上）', budgets.BUDGET_RANGES.toolRounds.max === 64, `max=${budgets.BUDGET_RANGES.toolRounds.max}`);
ok('★★ 运行时天花板是 64，不是「真能跑 96」', budgets.TOOL_ROUND_CEILING === 64, `ceiling=${budgets.TOOL_ROUND_CEILING}`);
ok('★ 填 10 就跑 10（不再被 8 悄悄截断）', budgets.roundsWithBonus(10, false) === 10, String(budgets.roundsWithBonus(10, false)));
ok('★ 填 10 + 截断 → 15（一半补偿，仍在天花板下）', budgets.roundsWithBonus(10, true) === 15, String(budgets.roundsWithBonus(10, true)));
ok('★★ 撞天花板：填 64 + 截断**不会**跑到 96，封在 64', budgets.roundsWithBonus(64, true) === 64, String(budgets.roundsWithBonus(64, true)));
ok('★ 6 + ceil(6/2) = 9', budgets.roundsWithBonus(6, true) === 9, String(budgets.roundsWithBonus(6, true)));
ok('★ 3 + ceil(3/2) = 5', budgets.roundsWithBonus(3, true) === 5, String(budgets.roundsWithBonus(3, true)));
ok('省钱模式 + 截断 → 3 轮（2 + 1）', budgets.roundsWithBonus(2, true) === 3, String(budgets.roundsWithBonus(2, true)));
ok('成本面板上界 = 最坏情况（4 → 6）', budgets.worstCaseRounds(4) === 6, String(budgets.worstCaseRounds(4)));
ok('硬上限常量已移除（TOOL_ROUND_HARD_MAX 不存在）', budgets.TOOL_ROUND_HARD_MAX === undefined, String(budgets.TOOL_ROUND_HARD_MAX));

// ================================================================ ② 单元：read_file 的字节预算
console.log('\n--- ② read_file：读到预算为止 ---');
const agent = '01BUDGETTESTAGENT0001';
// ★ `self/` 在宿主上的根是 data/files/agents/<id>/ 本身（不是 .../<id>/self/）
const selfDir = path.join(DATA, 'files', 'agents', agent);
fs.mkdirSync(selfDir, { recursive: true });

const lineText = (n) => Array.from({ length: n }, (_, i) => `第 ${i + 1} 行：${'内容'.repeat(8)}`).join('\n');
const big = lineText(500); // ≈ 30KB
const w1 = files.writeFileOp(agent, 'self/big.md', big);
ok('写一个 500 行 / 约 30KB 的文档', !files.isFileError(w1), files.isFileError(w1) ? w1.error : `${w1.bytes}B`);

const dflt = files.readFileOp(agent, 'self/big.md', { budget: new files.TurnBudget() });
ok(
  '★ 默认一次读完 500 行（不再默认 200 行）',
  !files.isFileError(dflt) && dflt.totalLines === 500 && dflt.toLine === 500 && dflt.truncated === false,
  files.isFileError(dflt) ? dflt.error : `${dflt.fromLine}-${dflt.toLine}/${dflt.totalLines} truncated=${dflt.truncated}`,
);

const small = files.readFileOp(agent, 'self/big.md', { budget: new files.TurnBudget({ readBytes: 8 * 1024 }) });
ok(
  '★ 预算 8KB 时被截断，且 line 数对得上',
  !files.isFileError(small) && small.truncated === true && small.toLine < 500,
  files.isFileError(small) ? small.error : `${small.toLine}/${small.totalLines}`,
);
ok(
  'nextOffset 指向下一行（不是从头再来）',
  !files.isFileError(small) && small.nextOffset === small.toLine + 1,
  files.isFileError(small) ? '' : `next=${small.nextOffset}`,
);
ok(
  '截断时 text 的字节数不超过预算',
  !files.isFileError(small) && Buffer.byteLength(small.text, 'utf8') <= 8 * 1024,
  files.isFileError(small) ? '' : `${Buffer.byteLength(small.text, 'utf8')}B`,
);

const zero = files.readFileOp(agent, 'self/big.md', { limit: 0, budget: new files.TurnBudget({ readBytes: 8 * 1024 }) });
ok(
  '★ limit:0 也受字节预算约束（不是无限读）',
  !files.isFileError(zero) && zero.truncated === true,
  files.isFileError(zero) ? zero.error : `truncated=${zero.truncated}`,
);
const explicit = files.readFileOp(agent, 'self/big.md', { limit: 5, budget: new files.TurnBudget({ readBytes: 8 * 1024 }) });
ok(
  '显式 limit 仍按行数生效（5 行）',
  !files.isFileError(explicit) && explicit.toLine === 5 && explicit.truncated === true,
  files.isFileError(explicit) ? explicit.error : `${explicit.toLine}`,
);

// 超长单行：一行就超过预算 → 必须返回点东西，不能空
const longLine = 'x'.repeat(20 * 1024);
files.writeFileOp(agent, 'self/longline.md', longLine);
const ll = files.readFileOp(agent, 'self/longline.md', { budget: new files.TurnBudget({ readBytes: 8 * 1024 }) });
ok(
  '★ 单行超长时截断这一行，不返回空',
  !files.isFileError(ll) && ll.text.length > 0 && ll.truncated === true,
  files.isFileError(ll) ? ll.error : `${ll.text.length} 字`,
);

// 16MiB 上限（以前 4MB）
const fiveMbPath = path.join(selfDir, 'five.txt');
fs.writeFileSync(fiveMbPath, 'y'.repeat(5 * 1024 * 1024));
const five = files.readFileOp(agent, 'self/five.txt', { budget: new files.TurnBudget() });
ok(
  '★ 5MB 文件能读（v0.14 的 4MB 上限已提到 16MiB）',
  !files.isFileError(five) && five.bytes === 5 * 1024 * 1024,
  files.isFileError(five) ? five.code : `bytes=${five.bytes}`,
);
ok('16MiB 上限是常量', files.READ_FILE_MAX_BYTES === 16 * 1024 * 1024, String(files.READ_FILE_MAX_BYTES));

// ================================================================ ③ HTTP：设置链路
let srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

console.log('\n--- ③ 设置链路（/api/limits）---');
const g0 = await api('/api/limits');
ok(
  'GET 带 budget / 默认值 / 范围 / 天花板（硬上限已废）',
  g0.status === 200 &&
    g0.body.budget?.readBytes === 64 * 1024 &&
    g0.body.budgetDefaults?.toolRounds === 4 &&
    // ★ v0.21.8：设置范围 8 → 64；`toolRoundHardMax` 仍然是 undefined（那个硬顶在 v0.21.0 就删了）
    g0.body.budgetRanges?.toolRounds?.max === 64 &&
    g0.body.toolRoundCeiling === 64 &&
    g0.body.truncationBonus === 2 &&
    g0.body.toolRoundHardMax === undefined,
  JSON.stringify(g0.body?.budget ?? {}),
);

const setSmall = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { readBytes: 8 * 1024 } }) });
ok('PUT 只改单次读（8KB），其余不动', setSmall.status === 200 && setSmall.body.budget.readBytes === 8 * 1024 && setSmall.body.budget.toolRounds === 4, JSON.stringify(setSmall.body?.budget ?? {}));

const tooSmall = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { readBytes: 4096 } }) });
ok('PUT 4096B → 400（低于 8KB 下限）', tooSmall.status === 400, JSON.stringify(tooSmall.body));
/**
 * ★ v0.21.8：边界从「9 轮被拒」改成「65 轮被拒、64 轮能存」。
 *   上限放开到 64 之后，9 轮是**合法值**了 —— 这条断言原先红是因为它钉死了旧边界，
 *   不是功能坏了。★ 改边界类断言时一定要同时补一条「新边界内仍然能存」，
 *   否则「把上限调成 ∞」也能让它绿。
 */
const tooManyRounds = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { toolRounds: 65 } }) });
ok('PUT 65 轮 → 400（高于上限 64）', tooManyRounds.status === 400, JSON.stringify(tooManyRounds.body).slice(0, 120));
const okRounds = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { toolRounds: 64 } }) });
ok('★★ 新边界内 64 轮能存（防「把上限调成无限」也能骗过上面那条）', okRounds.status === 200 && okRounds.body?.budget?.toolRounds === 64, JSON.stringify(okRounds.body?.budget ?? {}).slice(0, 120));
// 存完恢复默认，别把后面的断言带偏
await api('/api/limits', { method: 'PUT', body: JSON.stringify({ preset: 'default' }) });
const badTurn = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { turnReadBytes: 1024 } }) });
ok('PUT 每轮读 1KB → 400（低于 64KB 下限）', badTurn.status === 400, JSON.stringify(badTurn.body));
const emptyBody = await api('/api/limits', { method: 'PUT', body: JSON.stringify({}) });
ok('PUT 空 body → 400（不静默成功）', emptyBody.status === 400, JSON.stringify(emptyBody.body));

// ================================================================ ③b 1MB 上限 + 越界报错（2026-11-25）
console.log('\n--- ③b 1MB 上限与「越界要报错」---');
/**
 * ★★ 这一组盯的是当天真踩到的两件事：
 *   ① 六月填 1024KB 被 `RANGES.max = 512KB` 挡住，**不是报错、是静默变成 512**；
 *   ② 真正卡死单次读的是 `files.ts` 的 `READ_HARD_MAX_BYTES`，光改 budgets 没用。
 */
const ranges = g0.body.budgetRanges;
ok('★★ 单次读上限已抬到 1MB', ranges?.readBytes?.max === 1024 * 1024, String(ranges?.readBytes?.max));
ok('★★ 每轮读上限已抬到 1MB', ranges?.turnReadBytes?.max === 1024 * 1024, String(ranges?.turnReadBytes?.max));

const fit1m = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { turnReadBytes: 1024 * 1024, readBytes: 1024 * 1024 } }) });
ok(
  '★★ 填 1MB 能真存进去（不是被夹到 512KB）',
  fit1m.status === 200 && fit1m.body.budget.turnReadBytes === 1024 * 1024 && fit1m.body.budget.readBytes === 1024 * 1024,
  JSON.stringify(fit1m.body?.budget ?? {}),
);

const over = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { turnReadBytes: 2 * 1024 * 1024 } }) });
ok(
  '★★ 填 2MB → 400 且说清「上限 1 MB、你填的是 2 MB」（以前是静默夹到 512）',
  over.status === 400 && /1 MB/.test(String(over.body?.error ?? '')) && /2 MB/.test(String(over.body?.error ?? '')),
  JSON.stringify(over.body).slice(0, 200),
);
const stillThere = await api('/api/limits');
ok('★ 被拒之后库里还是上一次的值（没被半写）', stillThere.body.budget.turnReadBytes === 1024 * 1024, String(stillThere.body.budget.turnReadBytes));

/**
 * ★ 联动校验：单次不能大于整轮。
 *   不做这条的话「单次 1MB + 整轮 64KB」能存进去 —— 设置页看着一切正常，实际单次永远读不满。
 */
const badPair = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { readBytes: 256 * 1024, turnReadBytes: 64 * 1024 } }) });
ok('★★ 单次 > 每轮 → 400（联动校验）', badPair.status === 400, JSON.stringify(badPair.body).slice(0, 200));

// ================================================================ ③c 静态硬顶也得跟上
console.log('\n--- ③c 两个硬顶常量（光改设置没用）---');
const filesSrcForHardMax = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'files.ts'), 'utf8');
ok('★★ READ_HARD_MAX_BYTES 已是 1MB（它才是单次读的真闸）', /READ_HARD_MAX_BYTES = 1024 \* 1024/.test(filesSrcForHardMax), '');
/**
 * ★ 1MB 配 5000 行会永远用不满：普通代码每行约 40 字节，5000 行才 200KB。
 *   所以行数上限必须跟着抬，否则这次改动对「读长文件」几乎无感。
 */
ok('★ READ_MAX_LINES 跟着抬到 20000（否则 1MB 用不满）', /READ_MAX_LINES = 20000/.test(filesSrcForHardMax), '');

/**
 * ★★ 附件那条路以前只按行切、没有字节闸（压缩 JSON / 单行日志会直接撞爆额度），
 *   现在必须走 pickLines。这条是源码级断言 —— 因为那条路径要造附件才跑得到，太重。
 */
const ftSrc2 = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
ok('★★ 附件文本走 pickLines（有字节闸，不再只按行切）', /pickLines\(lines, offset, limit, byteCap\)/.test(ftSrc2), '');

const frugal = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ preset: 'frugal' }) });
ok('★ 省钱模式一键：8KB / 64KB / 2 轮', frugal.status === 200 && frugal.body.budget.readBytes === 8 * 1024 && frugal.body.budget.turnReadBytes === 64 * 1024 && frugal.body.budget.toolRounds === 2, JSON.stringify(frugal.body?.budget ?? {}));

const back = await api('/api/limits', { method: 'PUT', body: JSON.stringify({ preset: 'default' }) });
ok('恢复默认：64KB / 128KB / 4 轮', back.status === 200 && back.body.budget.readBytes === 64 * 1024 && back.body.budget.toolRounds === 4, JSON.stringify(back.body?.budget ?? {}));

// ================================================================ ④ 重启持久化
console.log('\n--- ④ 重启持久化 ---');
await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { toolRounds: 6, turnReadBytes: 256 * 1024 } }) });
srv.child.kill('SIGTERM');
await sleep(600);
srv = startServer();
if (!(await ready())) {
  console.log('[重启失败]\n' + srv.getOut().slice(-1500));
  process.exit(1);
}
const after = await api('/api/limits');
ok('★ 重启后仍是 6 轮 / 256KB', after.body.budget.toolRounds === 6 && after.body.budget.turnReadBytes === 256 * 1024, JSON.stringify(after.body?.budget ?? {}));
await api('/api/limits', { method: 'PUT', body: JSON.stringify({ preset: 'default' }) });

// ================================================================ ⑤ 接线（防「改了设置没接上」）
console.log('\n--- ⑤ 接线断言 ---');
const turnSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'turn.ts'), 'utf8');
ok('turn.ts 现读设置（readToolBudget）', turnSrc.includes('readToolBudget()'));
ok('★ turn.ts 走 allowRounds()（截断补偿真的接上了）', turnSrc.includes('allowRounds()') && turnSrc.includes('sawTruncated'));
ok('turn.ts 不再写死 2 轮', !turnSrc.includes('opts.maxToolRounds ?? 2'), '');
const orchSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'orchestrator.ts'), 'utf8');
ok('★ 成本上界用 worstCaseRounds（否则 estCalls 又低估）', orchSrc.includes('worstCaseRounds('), '');
const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'Settings.tsx'), 'utf8');
ok('设置页接了 api.setBudget', settingsSrc.includes('api.setBudget'));
ok('设置页有「省钱模式」按钮', settingsSrc.includes('省钱模式'));
const ftSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
/**
 * ★ 2026-11-25：原文断言的是 `limit 传 0` 那句话。当天把提示词改成
 *   「大文件先 grep 定位、再读片段」之后，那句话的**口径变了**（从「鼓励整篇读」变成「确实要整篇才传 0」），
 *   所以断言跟着改成盯**新的那段话**——否则它会因为「句子被改好了」而红，属于假红。
 */
ok('工具描述教了「先 grep 定位、再读片段」', ftSrc.includes('grep_file / search_files 定位'), '');
  /**
   * ★★ v1.1 改写：旧断言找的是「limit 传 0」这个字面量 —— 那是 v1.0.1 的描述文案。
   *   v1.1 把 `limit` 描述重写成「行数 vs 字节预算」两个限制，措辞变了（第 1 轮评审小克/猫猫
   *   指出旧文案自相矛盾），所以这**不是回归，是文案改了**。
   *   ★ 但这条断言的**意图**是对的、必须留着：模型得知道「想一次读完要怎么办」。
   *     新文案里那句话是「传 0 也是『不限行数』，但仍然受字节预算限制」。
   *   ★ 顺带断言它**不再**承诺「limit:0 能突破字节预算」—— 那是假承诺（预算照样卡）。
   */
  ok(
    '★ 而且说清了「limit 传 0 = 不限行数（但仍受字节预算限制）」',
    ftSrc.includes('传 0 也是') && ftSrc.includes('仍然受字节预算限制'),
    ftSrc.includes('limit 传 0') ? '还是旧文案' : '',
  );
  ok('★ 没有假承诺「limit:0 就能整篇读完、绕过预算」', !ftSrc.includes('想一次读完就传 limit:0'), '');

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n工具预算：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
