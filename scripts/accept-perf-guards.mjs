// 性能与拒绝服务边界验收（v1.9.0）
//
// 守的是三条「不会报错、但会把主线程拖死」的路径：
//   ① `pickLines` —— 16MiB 单行 + 64KB 预算：旧实现每轮重算整串、只切 200 字符（O(N²)）
//   ② `globMatch` —— `*a*a*a*a*b` 型模式在正则上有指数回溯，而 `name_filter` 是模型直接给的参数
//   ③ `sharedUsage` —— 同步递归全树、跟符号链接、无深度上限，且在 GET 请求路径上
//
// ★ 单元式：`DATA_DIR` 指到 tmp 下的独立目录，**在 import 服务端模块之前**设置（同 accept-files）。
// ★ 断言不卡挂钟绝对值：只钉「远远低于旧实现的量级」和「计数/字节精确」。
//
// 用法：node scripts/accept-perf-guards.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'perf-data');
process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(path.join(DATA, 'files', 'shared'), { recursive: true });
fs.mkdirSync(path.join(DATA, 'files', 'self'), { recursive: true });

const { pickLines, globMatch, listDirOp, isFileError } = await import('../apps/server/src/core/files.ts');
const { sharedUsage } = await import('../apps/server/src/core/shared.ts');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const CAP = 64 * 1024;
const SHARED = path.join(DATA, 'files', 'shared');

console.log('\n=== 性能与拒绝服务边界（v1.9.0）===\n');

// ---------------------------------------------------------------- ① pickLines
{
  const oneLine = 'x'.repeat(2 * 1024 * 1024);
  const t0 = performance.now();
  const r = pickLines([oneLine], 1, 5, CAP);
  const ms = performance.now() - t0;
  ok('★ pickLines 2MiB 单行不卡死（<500ms）', ms < 500, `${Math.round(ms)}ms`);
  ok('★ 截断字节数 ≤ 预算', r.usedBytes <= CAP, `${r.usedBytes} ≤ ${CAP}`);
  ok('★ 超预算行被标记切过（cutLine）', r.cutLine === true && r.picked.length === 1, `cutLine=${r.cutLine}`);
}
{
  // 截断点落在半个汉字上：不能留替换字符，也不能超预算
  const cn = '鲸'.repeat(1024 * 1024);
  const r = pickLines([cn], 1, 5, CAP);
  const text = r.picked[0] ?? '';
  ok('★ 中文单行截断无替换字符', !text.includes('\uFFFD'), `末 3 字=${text.slice(-3)}`);
  ok('★ 中文截断后仍 ≤ 预算', r.usedBytes <= CAP, `${r.usedBytes}`);
}
{
  // 防改过头：普通多行文件的分行/字节口径与预期一致
  const lines = ['a', 'bb', '', '中文四行'];
  const r = pickLines(lines, 1, 4, CAP);
  ok(
    '普通多行文件结果不变（行号前缀 + 空行原样）',
    r.picked.length === 4 && r.picked[0] === '0001| a' && r.picked[2] === '0003| ' && r.picked[3] === '0004| 中文四行' && r.cutLine === false,
    JSON.stringify(r.picked),
  );
}

// ---------------------------------------------------------------- ② globMatch
{
  const t0 = performance.now();
  const hit = globMatch('a'.repeat(64), '*a*a*a*a*a*a*a*a*a*b');
  const ms = performance.now() - t0;
  ok('★ globMatch 指数回溯模式不卡死（<50ms）', ms < 50 && hit === false, `${Math.round(ms)}ms / hit=${hit}`);
}
{
  ok('`?` 不跨目录分隔符', globMatch('a/b', 'a?b') === false, 'a?b vs a/b');
  ok('`*` 不跨目录分隔符', globMatch('a/b', 'a*b') === false, 'a*b vs a/b');
  ok('`*` 不跨反斜杠分隔符', globMatch('a\\b', 'a*b') === false, 'a*b vs a\\b');
  ok('`?` 不跨反斜杠分隔符', globMatch('a\\b', 'a?b') === false, '');
  ok('大小写不敏感', globMatch('README.MD', 'readme.md') === true, '');
  ok('中文与点开头照旧', globMatch('鲸鱼.md', '*.md') === true && globMatch('.hidden', '*') === true, '');
}
{
  // > 128 字符：报参数错误，不静默截断
  const longFilter = '*'.repeat(129);
  fs.mkdirSync(path.join(SHARED, 'filt'), { recursive: true });
  fs.writeFileSync(path.join(SHARED, 'filt', 'a.md'), 'x');
  const r = listDirOp('agent_perf_test', 'shared/filt', { nameFilter: longFilter });
  ok(
    '★ name_filter 超长 → 参数错误（不截断）',
    isFileError(r) && r.code === 'invalid_path' && String(r.error).includes('128'),
    isFileError(r) ? `${r.code} / ${r.error}` : '（没拒）',
  );
  const short = listDirOp('agent_perf_test', 'shared/filt', { nameFilter: '*.md' });
  ok('短 name_filter 照常筛', !isFileError(short) && short.entries.some((e) => e.name === 'a.md'), '');
}

// ---------------------------------------------------------------- ③ sharedUsage
{
  // 正常树：2 层嵌套 + 1 个 .tmp（跳过）
  fs.mkdirSync(path.join(SHARED, 'keeper', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(SHARED, 'keeper', 'a.txt'), 'aaa');
  fs.writeFileSync(path.join(SHARED, 'keeper', 'inner', 'b.txt'), 'bb');
  fs.writeFileSync(path.join(SHARED, 'skipme.tmp'), 'zzzz');
  const t0 = performance.now();
  const u = sharedUsage();
  const ms = performance.now() - t0;
  ok('sharedUsage 正常树计数精确（.tmp 跳过）', u.files === 3 && u.bytes === 3 + 2 + 1, JSON.stringify(u));
  ok('sharedUsage 正常树不慢（<500ms）', ms < 500, `${Math.round(ms)}ms`);
}
{
  // 环：指向自己的 junction。造不出来（某些 FS 不允许）时跳过，但要把原因写出来
  let made = false;
  try {
    fs.symlinkSync(SHARED, path.join(SHARED, 'loop'), 'junction');
    made = true;
  } catch (e) {
    ok('（跳过）本机造不出 junction 环', true, String(e && e.message ? e.message : e).slice(0, 60));
  }
  if (made) {
    const t0 = performance.now();
    const u = sharedUsage();
    const ms = performance.now() - t0;
    ok('★ junction 自环不递归爆炸（计数不膨胀）', u.files === 3, JSON.stringify(u));
    ok('★ junction 自环不卡死（<1s）', ms < 1000, `${Math.round(ms)}ms`);
  }
}

// ---------------------------------------------------------------- 汇总
const passed = results.filter(Boolean).length;
console.log(`\n性能守卫：${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
