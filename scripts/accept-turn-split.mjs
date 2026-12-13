// v1.9.4（R2a）验收 · turn.ts 结构拆分 + 流式残渣增量守卫（accept-turn-split）
//
// 守两件事：
//   ① 纯结构拆分：`core/turn.ts` 把单跳流式（stream-hop.ts）、多跳工具循环（tool-loop.ts）、
//      共享类型（types.ts）抽到 `core/turn/` 下，对外导出与 `turnSource()` 映射齐全、相对路径不漂；
//   ② 流式残渣守卫：`createStreamResidueGuard()` 把每 chunk 重扫整段正文的 O(N²) 收口为 O(N)，
//      且与 `stripToolResidue` 保持同一口径（跨 chunk marker、围栏/行内代码豁免、未闭合反引号行尾补判、reset）。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-turn-split.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createStreamResidueGuard, RESIDUE_MARKERS, stripToolResidue } from '../apps/server/src/core/residue.ts';
import { turnSource } from './lib/source.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TURN_FILE = 'apps/server/src/core/turn.ts';
const TURN_DIR = 'apps/server/src/core/turn';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ================================================================ ① 目录结构与编排边界
console.log('\n--- ① 目录结构与编排边界 ---');
{
  const subFiles = fs.readdirSync(path.join(ROOT, TURN_DIR)).filter((n) => n.endsWith('.ts')).sort();
  const expect = ['stream-hop.ts', 'tool-loop.ts', 'types.ts'];
  ok('①-1 core/turn/ 目录包含 types.ts / stream-hop.ts / tool-loop.ts', JSON.stringify(subFiles) === JSON.stringify(expect), subFiles.join(', '));

  const turnRaw = read(TURN_FILE);
  const turnLines = turnRaw.split(/\r?\n/).length;
  ok('①-2 core/turn.ts 已从 2431 行瘦身到 ≤ 1500 行', turnLines <= 1500, `${turnLines} 行`);
  ok('①-3 core/turn.ts 委托给 runToolLoop', /await runToolLoop\(/.test(turnRaw));
  ok('①-4 core/turn.ts 不再直接消费 adapter.stream', !/adapter\.stream\(/.test(turnRaw));

  const reexports = ['startsWithPass', 'UNTRUSTED_OPEN', 'UNTRUSTED_CLOSE', 'wrapUntrusted', 'SHARED_OPEN', 'SHARED_CLOSE', 'EXTRA_OPEN', 'EXTRA_CLOSE', 'wrapShared', 'wrapExtra'];
  ok(
    '①-5 core/turn.ts 保留对外 re-export（旧 import 一行不用改）',
    reexports.every((name) => new RegExp(`\\b${name}\\b`).test(turnRaw)) &&
      /export type \{[^}]*TurnOptions[^}]*TurnOutcome[^}]*TurnResult/.test(turnRaw),
    '',
  );

  ok(
    '①-6 每个子模块都带 Created/Produced 文件头',
    subFiles.every((n) => {
      const t = read(`${TURN_DIR}/${n}`);
      return /Created by Zhili/.test(t) && /Executive Produced by June/.test(t);
    }),
  );

  // 相对路径深度检查：core/turn/*.ts 引用 core 同级必须用 ../，引用 providers/media 必须用 ../../
  const badPaths = [];
  for (const n of subFiles) {
    const t = read(`${TURN_DIR}/${n}`);
    for (const m of t.matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)) {
      const p = m[1];
      if (p.startsWith('./')) {
        if (!['./types.js', './stream-hop.js', './tool-loop.js'].includes(p)) badPaths.push(`${n}:${p}`);
      } else if (p.startsWith('../providers/') || p.startsWith('../media/') || p.startsWith('../db/')) {
        badPaths.push(`${n}:${p}`);
      }
    }
  }
  ok('①-7 core/turn/*.ts 相对 import 路径层级全部正确', badPaths.length === 0, badPaths.join(', '));

  const combined = turnSource();
  ok(
    '①-8 source.mjs 的 turnSource() 拼合了 turn.ts 与 core/turn/*.ts（且 turn.ts 在最前）',
    combined.includes('// ==== turn.ts ====') &&
      combined.includes('// ==== stream-hop.ts ====') &&
      combined.includes('// ==== tool-loop.ts ====') &&
      combined.indexOf('// ==== turn.ts ====') < combined.indexOf('// ==== tool-loop.ts ===='),
  );
}

// ================================================================ ② 流式残渣守卫接线（消灭 O(N²)）
console.log('\n--- ② 流式残渣守卫接线（消灭 O(N²)） ---');
{
  const hopSrc = read(`${TURN_DIR}/stream-hop.ts`);
  ok('②-1 stream-hop.ts 接入 createStreamResidueGuard()', /createStreamResidueGuard\(\)/.test(hopSrc) && /residueGuard\.feed\(chunk\.delta\)/.test(hopSrc));
  ok('②-2 stream-hop.ts 的流循环里不再每 chunk 调 stripToolResidue', !/stripToolResidue\(/.test(hopSrc));
  const turnRaw = read(TURN_FILE);
  ok('②-3 定稿处仍由 turn.ts 统一调 stripToolResidue(text)', /const residue = stripToolResidue\(text\)/.test(turnRaw));
}

// ================================================================ ③ createStreamResidueGuard 行为与边界
console.log('\n--- ③ createStreamResidueGuard 行为与边界 ---');
{
  // 正常流式
  const g1 = createStreamResidueGuard();
  const out1 = ['你好，', '今天天气', '不错。'].map((c) => g1.feed(c));
  ok('③-1 正常文本全部放行且 hit=false', out1.every(Boolean) && !g1.hit, JSON.stringify(out1));

  // 跨 chunk 切开的 marker
  const g2 = createStreamResidueGuard();
  const out2 = ['我先查一下。memory_search', '<arg_', 'key>query</arg_key>', '后续内容'].map((c) => g2.feed(c));
  ok(
    '③-2 跨 chunk 的 <arg_ + key> 在拼接完成处命中并熔断后续',
    out2[0] === true && out2[1] === true && out2[2] === false && out2[3] === false && g2.hit === true,
    JSON.stringify(out2),
  );

  // 全部 6 种 marker 逐字符喂入都命中
  let allMarkersHit = true;
  for (const m of RESIDUE_MARKERS) {
    const gm = createStreamResidueGuard();
    for (const ch of `前缀。${m}后缀`) gm.feed(ch);
    if (!gm.hit) allMarkersHit = false;
  }
  ok('③-3 全部 6 种 RESIDUE_MARKERS 逐字符喂入都能检出', allMarkersHit);

  // 代码围栏豁免（围栏标记跨 chunk）
  const g3 = createStreamResidueGuard();
  const out3 = ['示例：\n``', '`\n<tool_call>x</tool_call>\n`', '``\n结束。'].map((c) => g3.feed(c));
  ok('③-4 跨 chunk 的 ``` 围栏内 marker 豁免', out3.every(Boolean) && !g3.hit, JSON.stringify(out3));

  // 围栏闭合之后的真实残渣照样命中
  const g4 = createStreamResidueGuard();
  const out4 = ['示例：\n```\n<tool_call>x</tool_call>\n```\n然后。', 'memory_search<arg_key>q</arg_key>', '尾巴'].map((c) => g4.feed(c));
  ok('③-5 围栏闭合之后的残渣照样命中', out4[0] === true && out4[1] === false && out4[2] === false && g4.hit === true, JSON.stringify(out4));

  // 同行成对反引号豁免
  const g5 = createStreamResidueGuard();
  const out5 = ['写法是 `memory_search', '<arg_key>x</arg_key>`', ' 这个。\n下一行正常。'].map((c) => g5.feed(c));
  ok('③-6 同行成对反引号内的 marker 豁免', out5.every(Boolean) && !g5.hit, JSON.stringify(out5));

  // 未闭合反引号到行尾不算代码 → 换行时补判命中
  const g6 = createStreamResidueGuard();
  const out6 = ['写法是 `memory_search<arg_key>x</arg_key>', '\n后面不该再推'].map((c) => g6.feed(c));
  ok('③-7 未闭合反引号在换行处按正文补判命中', out6[0] === true && out6[1] === false && g6.hit === true, JSON.stringify(out6));

  // reset() 复用
  g2.reset();
  ok('③-8 reset() 后可安全复用', !g2.hit && g2.feed('新一跳正常正文') === true && !g2.hit);

  // 与 stripToolResidue 的终态一致性（带换行终结）
  const samples = [
    '普通中文与 English 123\n',
    '我先查一下。memory_search<arg_key>q</arg_key>\n',
    '写法是 `memory_search<arg_key>x</arg_key>` 这样。\n',
    '例子。\n```\n<tool_call>x</tool_call>\n```\n',
    '例子。\n```\n<tool_call>x</tool_call>\n```\n然后。memory_search<arg_key>q</arg_key>\n',
    '未闭合 `<arg_value>v</arg_value>\n',
  ];
  const mismatches = [];
  for (const s of samples) {
    const expected = !!stripToolResidue(s).cut;
    const gs = createStreamResidueGuard();
    for (let i = 0; i < s.length; i += 3) gs.feed(s.slice(i, i + 3));
    if (gs.hit !== expected) mismatches.push({ s: s.slice(0, 30), expected, got: gs.hit });
  }
  ok('③-9 3 字切片喂入与 stripToolResidue 终态 100% 一致', mismatches.length === 0, JSON.stringify(mismatches));

  // O(N) 性能护栏：2000 个 50 字 chunk = 100KB，应在 500ms 内完成
  const gPerf = createStreamResidueGuard();
  const chunk50 = '这是一段不含残渣的普通流式输出正文，用来验证增量守卫在线性时间内完成扫描。'.padEnd(50, '。');
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) gPerf.feed(chunk50);
  const elapsed = Date.now() - t0;
  ok('③-10 O(N) 性能护栏：2000×50 字（100KB）流式喂入 < 500ms', elapsed < 500 && !gPerf.hit, `${elapsed}ms`);
}

// ================================================================ 汇总
const pass = results.filter((r) => r.pass).length;
console.log(`\nturn.ts 拆分与流式残渣守卫：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
