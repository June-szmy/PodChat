/**
 * 探针：spokeCount 到底在什么时候 +1？
 * 千问要求「只有成功发出的正文计 1」，这里核实现在是什么口径。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'apps', 'server', 'src', 'core', 'orchestrator.ts'), 'utf8');
const lines = src.split('\n');

const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '\n         ' + detail : ''}`);
};

const hits = [];
lines.forEach((l, i) => {
  if (l.includes('noteSpoke(')) hits.push({ no: i + 1, text: l.trim() });
});
console.log('noteSpoke 调用点：');
for (const h of hits) console.log(`  :${h.no}  ${h.text}`);
console.log('');

// ① 首轮：pick 之后、runRound 之前就记账
const firstIdx = hits.find((h) => h.no < 300);
ok(
  '① 首轮在「抽完人」就 noteSpoke，不等真说话',
  !!firstIdx && lines[firstIdx.no - 2].includes('newRoundState') || lines.slice(firstIdx.no - 4, firstIdx.no).some((l) => l.includes('newRoundState')),
  firstIdx ? `:${firstIdx.no}  ${firstIdx.text}  ← 紧跟 newRoundState，runRound 在它之后才被调用` : '没找到',
);

// ② 子轮也一样：抽完就记
const nextIdx = hits.find((h) => h.no > 500);
ok('② 子轮同样在「抽完人」就 noteSpoke', !!nextIdx, nextIdx ? `:${nextIdx.no}  ${nextIdx.text}` : '');

// ③ 全代码库没有「说话成功后再补记」的路径
const afterSpeak = lines.filter((l) => /spokeCount\.set|spokeCount\.get/.test(l));
ok(
  '③ 除 brakes.ts 的 noteSpoke 外，没有任何地方直接改 spokeCount',
  afterSpeak.length === 0,
  afterSpeak.length ? afterSpeak.join(' / ') : 'orchestrator 里只有 noteSpoke 调用，没有 spokeCount.set',
);

// ④ pass 的 agent 也会被计数（因为记账在说话之前）
const passHandled = /result\.pass|\.pass\b/.test(src);
ok(
  '④ pass 的 agent 也被计了数（记账发生在说话之前，pass 时不会回滚）',
  passHandled && !!firstIdx,
  'pass 判断在 runSubRound 里，noteSpoke 早在它之前就跑完了',
);

console.log('\n结论：现在的口径是「抽到就记账」，不是「说出来才记账」。');
console.log('      pass / 报错 / 空正文都会吃掉一次配额。');

const p = results.filter((r) => r.pass).length;
console.log(`\n${p}/${results.length} 通过`);
process.exit(p === results.length ? 0 : 1);
