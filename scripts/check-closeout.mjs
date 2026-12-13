// 收尾断言（v1.9.3 起 · 把 skill 里的手写 PowerShell 变成一条命令）
//
// 它替掉的那段脚本有三个毛病：
//   ① 版本号写死在脚本里（`$v = "v1.4.0"`），每次发版都要人工改，忘了就是假绿；
//   ② 「三个必更文件」实际列了 4 个，而且没查 version.ts / package.json / package-lock 三处是否同源；
//   ③ 旧版本号残留靠人肉 grep，Windows 上 `grep` 还不一定能用。
//
// 这个脚本从 `apps/server/src/version.ts` 读版本号（唯一真源），一次把下面这些查完：
//   ① 版本三处一致：version.ts / package.json / package-lock（顶层 version + packages[""].version）
//   ② 必更文档都提到这一版：INDEX / DESIGN / handoff/README / HANDOFF / CHANGELOG-SUMMARY
//   ③ CHANGELOG-v<版本>.md 与 handoff/HANDOFF-*v<版本>.md 存在
//   ④ 脚本目录里每个 `accept-*.mjs` 都登记进 `scripts/lib/suites.mjs`（这几个 runner 除外）
//   ⑤ `docs/reference/SUITES.md` 是 LF（生成物被 PowerShell 写成 CRLF 时 accept-count 会「看起来一致」但字节不同）
//   ⑥ 两道闸真跑一遍：`accept-count`（文档数字对账）与 `check-promises`（承诺 vs 断言）
//
// 用法：node scripts/check-closeout.mjs
// 退出码：0 = 全过；1 = 有 [NG]（输出里会列出来）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const R = (p) => path.join(ROOT, p);
const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- 版本号
const versionSrc = fs.readFileSync(R('apps/server/src/version.ts'), 'utf8');
const m = /export const APP_VERSION = '([^']+)'/.exec(versionSrc);
if (!m) {
  console.error('[NG] 读不到 apps/server/src/version.ts 的 APP_VERSION');
  process.exit(1);
}
const version = m[1];
const tag = `v${version}`;
console.log(`\n=== 收尾断言：${tag} ===\n`);

console.log('--- ① 版本三处一致 ---');
{
  const pkg = JSON.parse(fs.readFileSync(R('package.json'), 'utf8'));
  ok('package.json 的 version 与 version.ts 一致', pkg.version === version, `package=${pkg.version} version.ts=${version}`);
  const lock = JSON.parse(fs.readFileSync(R('package-lock.json'), 'utf8'));
  ok('package-lock 顶层 version 一致', lock.version === version, `lock=${lock.version}`);
  ok('package-lock packages[""].version 一致', lock.packages?.['']?.version === version, `packages[""]=${lock.packages?.['']?.version}`);
}

console.log('\n--- ②③ 文档都提到这一版 ---');
{
  const mustMention = [
    ['docs/INDEX.md', 'INDEX'],
    ['docs/DESIGN.md', 'DESIGN'],
    ['docs/handoff/README.md', 'handoff/README'],
    ['docs/HANDOFF.md', 'HANDOFF'],
    ['docs/CHANGELOG-SUMMARY.md', 'CHANGELOG-SUMMARY'],
  ];
  for (const [file, label] of mustMention) {
    const text = fs.readFileSync(R(file), 'utf8');
    ok(`${label} 里有 ${tag}`, text.includes(tag), text.includes(tag) ? '' : '没找到，补齐或确认版本号');
  }
  const changelog = R(`docs/changelogs/CHANGELOG-${tag}.md`);
  ok('CHANGELOG 文件存在', fs.existsSync(changelog), changelog.replace(ROOT + '\\', ''));
  const handoffDir = R('docs/handoff');
  const handoffs = fs.readdirSync(handoffDir).filter((f) => f.startsWith('HANDOFF-') && f.includes(`${tag}.md`));
  ok('本轮交接文件存在（HANDOFF-*' + tag + '.md）', handoffs.length > 0, handoffs.join(', ') || '没找到');
}

console.log('\n--- ④ 新套件都登记进真源 ---');
{
  const runners = new Set([
    'accept-all.mjs',
    'accept-parallel.mjs',
    'accept-count.mjs',
    'accept-counts.mjs',
    'accept-runner-selftest.mjs',
    'accept-promises.mjs',
  ]);
  const declared = fs
    .readdirSync(R('scripts'))
    .filter((f) => f.startsWith('accept-') && f.endsWith('.mjs') && !runners.has(f));
  const registry = fs.readFileSync(R('scripts/lib/suites.mjs'), 'utf8');
  const missing = declared.filter((f) => !registry.includes(f));
  ok('每个 accept-*.mjs 都在 suites.mjs 里', missing.length === 0, missing.length ? `没登记：${missing.join(', ')}` : `${declared.length} 个脚本`);
}

console.log('\n--- ⑤ 生成物行尾 ---');
{
  const suitesMd = R('docs/reference/SUITES.md');
  const bytes = fs.readFileSync(suitesMd);
  const crlf = bytes.includes('\r');
  ok('SUITES.md 是 LF（没被 PowerShell 写成 CRLF）', !crlf, crlf ? '有 CR —— 转回 LF 再跑 accept-count' : 'LF');
}

console.log('\n--- ⑥ 两道闸 ---');
{
  const run = (script) => spawnSync(process.execPath, [R(script)], { cwd: ROOT, encoding: 'utf8' });
  const count = run('scripts/accept-count.mjs');
  ok('accept-count：文档数字与账本一致', count.status === 0, (count.stdout || '').trim().split('\n').slice(-1)[0] ?? '');
  const promises = run('scripts/check-promises.mjs');
  ok('check-promises：没有新增违规', promises.status === 0, (promises.stdout || '').trim().split('\n').slice(-1)[0] ?? '');
  if (count.status !== 0 || promises.status !== 0) {
    const tail = (s) => (s || '').trim().split('\n').slice(-12).join('\n');
    console.log('\n--- accept-count 末尾 ---\n' + tail(count.stdout));
    console.log('\n--- check-promises 末尾 ---\n' + tail(promises.stdout));
  }
}

const bad = results.filter((r) => !r.pass);
console.log(`\n收尾断言：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n没过：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}
