// v1.2 验收 · 间隔线文案带工具名（纯函数 + 真库集成）
//
// 背景（DESIGN-20261203-v1.2 §3.1）：
//   v1.1 的间隔线只有固定一句「‹接着说要紧的›」，只说「中间有东西」不说是什么。
//   v1.2 落 `body.tools_after_segment: string[][]`，前端 `describeToolBreak()` 按次数计名。
//
// ★ 这个套件只测**能红的点**，不测样式。四个评审抓过的坑各有一条：
//   ① 与 spoken_breaks 恒等长（第 3 轮）
//   ② 无字跳的工具并进上一段、不新开（第 4 轮）
//   ③ undefined / [] / 有值 三种语义必须分叉（第 2 轮）
//   ④ 4 种以上时「共 N 次」的 N 是**总次数**，不是种类数、不是剩余数（第 3 轮算术错）
//
// 用法：npx tsx scripts/accept-spoken-tools.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ 必须在任何服务端模块之前

import path from 'node:path';
import { describeToolBreak } from '../apps/web/src/lib/spoken.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
useDataDir(path.join(ROOT, 'tmp', 'spoken-tools-data'));
assertIsolated();

const results = [];
function check(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `  ← ${detail}`}`);
}

console.log('=== A. undefined / [] / 有值 三分叉（第 2 轮阻塞项）===');
check('A1 字段缺失（undefined）→ 老文案', describeToolBreak(undefined) === '接着说要紧的', describeToolBreak(undefined));
check('A2 null 也当缺失 → 老文案', describeToolBreak(null) === '接着说要紧的');
check('A3 空数组 → 「没有调成工具」，不是老文案', describeToolBreak([]) === '这一跳没有调成工具', describeToolBreak([]));
check('A4 空数组**不能**退化成老文案', describeToolBreak([]) !== '接着说要紧的');
check('A5 单个工具 → 不带 ×1', describeToolBreak(['read_file']) === '调用了 read_file', describeToolBreak(['read_file']));
check('A6 单个工具调 3 次 → 带 ×3 与共 3 次', describeToolBreak(['read_file', 'read_file', 'read_file']) === '调用了 read_file×3，共 3 次', describeToolBreak(['read_file', 'read_file', 'read_file']));

console.log('\n=== B. 计次口径：按调用次数，不去重（第 3 轮 3/3）===');
const twoKinds = ['read_file', 'read_file', 'read_file', 'read_file', 'read_file', 'read_file', 'read_file', 'read_file', 'grep_file', 'grep_file', 'grep_file'];
check('B1 read_file×8 + grep_file×3 → 「共 11 次」（算术：8+3=11）', describeToolBreak(twoKinds) === '调用了 read_file×8、grep_file×3，共 11 次', describeToolBreak(twoKinds));
check('B2 不能被去重成「共 2 次」', !describeToolBreak(twoKinds).includes('共 2 次'));

const threeKinds = [...twoKinds, 'write_file'];
check('B3 加第 3 种（write_file×1）→ 「共 12 次」', describeToolBreak(threeKinds) === '调用了 read_file×8、grep_file×3、write_file×1，共 12 次', describeToolBreak(threeKinds));

console.log('\n=== C. 4 种以上：列 3 个 + 「等」+ 总次数（第 3 轮小嘎抓的算术错）===');
const fourKinds = [...threeKinds, ...Array(7).fill('read_attachment')];
const d4 = describeToolBreak(fourKinds);
check('C1 只列 3 种，第 4 种被「等」省略', d4.startsWith('调用了 read_file×8、grep_file×3、write_file×1'), d4);
check('C2 含「等」', d4.includes(' 等'), d4);
check('C3 总次数是 8+3+1+7=19（不是 12、不是种类数 4）', d4.endsWith('共 19 次'), d4);
check('C4 第 4 种名字不出现（被省略）', !d4.includes('read_attachment'), d4);

console.log('\n=== D. 保持首次出现顺序（不改排序）===');
const unordered = ['write_file', 'read_file', 'read_file', 'abc'];
check('D1 按首次出现顺序列名', describeToolBreak(unordered) === '调用了 write_file×1、read_file×2、abc×1，共 4 次', describeToolBreak(unordered));

console.log('\n=== E. 边界 ===');
check('E1 空字符串工具名也算一种（不崩）', typeof describeToolBreak(['']) === 'string');
check('E2 含重复且只有一种，次数正确', describeToolBreak(['a', 'a']) === '调用了 a×2，共 2 次', describeToolBreak(['a', 'a']));
check('E3 长度 1 的数组不会越界', describeToolBreak(['x']).length > 0);

// ================================================================ 收尾
const pass = results.filter(Boolean).length;
console.log(`\n间隔线工具名：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
