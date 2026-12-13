// accept-turn-role —— core/turn.ts 的两处「声明」瑕疵（v1.9.3 · R1.5）
//
// 为什么只有源码断言（没有行为断言）：
//   这两个毛病都是**作用域/生命周期**问题，要真跑一个「text-protocol 模式 + provider 又认原生
//   tool role」的假端点才测得出交互行为；本轮按方案 §8.1 的口径只上源码断言（它要求的就是两条）。
//   剩下的行为护栏由既有套件守着：accept-tool-residue（残渣）、accept-truncation（截断）。
//
// 两件事：
//   A `useNativeToolRole` 在 turn.ts 里被声明了两次 —— 内层那次漏了 `toolsForNative`，
//     于是 text-protocol 模式（本轮没有原生 tool_calls）也走原生回灌分支（伪造 assistant{tool_calls}）。
//   B `turnStart` 是模块级可变 —— 并发两轮时后一轮覆盖前一轮的起点，调试计时互相串。
//
// ★ 断言只匹配**代码行**（沿用 accept-toolcopy 的 codeLines 口径）：
//   注释里写着「以前是 `let turnStart = Date.now()`」是变更记录，不是缺陷残留。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-turn-role.mjs
//
// Created by Zhili
// Executive Produced by June
import { turnSource } from './lib/source.mjs'; // ★ v1.9.4 R2a：turn 拆成目录后读整棵树

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const raw = turnSource();

/**
 * 去掉行注释 / 块注释 / JSDoc 续行，只留代码行。
 * ★ 顺序有讲究：先按行过滤再拼回去，**不能**用「先删 `//` 之后的内容」那一套 ——
 *   模板字符串里也可能出现 `//`，那会切坏正文。
 */
function codeLines(src) {
  return src
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      if (t.startsWith('//')) return false;
      if (t.startsWith('*')) return false;
      if (t.startsWith('/*')) return false;
      if (t.startsWith('*/')) return false;
      return true;
    })
    .join('\n');
}
const code = codeLines(raw);

console.log('\n=== v1.9.3 验收：turn.ts 的声明瑕疵 ===\n');

console.log('--- A. `useNativeToolRole` 只声明一次，且三条件齐全 ---');
const decls = [...code.matchAll(/(?:const|let|var)\s+useNativeToolRole\s*=/g)];
ok('★ 全文件只声明一次（再来一次影子声明就红）', decls.length === 1, `找到 ${decls.length} 处`);

const declLine = code.split('\n').find((l) => /(?:const|let|var)\s+useNativeToolRole\s*=/.test(l)) ?? '';
ok(
  '★★ 那一处声明的右侧含 `toolsForNative`（写回两条件就红）',
  /toolsForNative/.test(declLine),
  declLine.trim().slice(0, 120),
);
ok(
  '★ 三条件的另两条没丢：`caps.nativeToolRole` + `provRowsNativeDisabled`',
  /caps\.nativeToolRole/.test(declLine) && /provRowsNativeDisabled/.test(declLine),
);
ok(
  '★ 没有第二处赋值/重绑定（`useNativeToolRole = …` 只出现一次）',
  [...code.matchAll(/useNativeToolRole\s*=\s*(?!.*==)/g)].length === 1,
  `${[...code.matchAll(/useNativeToolRole\s*=/g)].length} 处赋值`,
);

const declIdx = code.search(/(?:const|let|var)\s+useNativeToolRole\s*=/);
const useNativeIdx = code.search(/if\s*\(useNativeToolRole\)/);
const useTextIdx = code.search(/if\s*\(!useNativeToolRole\)/);
ok('★ 原生 / 文本两条回灌分支都还在（不是把分支删了了事）', useNativeIdx >= 0 && useTextIdx >= 0, `native@${useNativeIdx} text@${useTextIdx}`);
ok('★ 两处使用都在声明之后（先声明后用）', useNativeIdx > declIdx && useTextIdx > declIdx, `decl@${declIdx}`);
ok('★ 原生分支仍然回 role:tool + toolCallId', /role:\s*'tool'/.test(code) && /toolCallId/.test(code));

console.log('\n--- B. `turnStart` 按消息 id 记（Map 三件套）---');
ok(
  '★ 没有模块级 `let turnStart`（退回全局就红）',
  !/^let\s+turnStart\b/m.test(raw),
  /^let\s+turnStart\b/m.test(raw) ? '还有模块级声明' : '已换成 Map',
);
ok(
  '★★ 代码里不再出现 `turnStart` 这个标识符（只剩 `turnStarts`）',
  !/\bturnStart\b/.test(code),
  [...code.matchAll(/\bturnStart\b/g)].length ? '还有残留引用' : '零残留',
);
ok('★ 声明是「消息 id → 起点」的 Map', /const\s+turnStarts\s*=\s*new\s+Map\s*<\s*string,\s*number\s*>/i.test(code));
ok('★ markTurn 读的是**这一轮自己的**起点', /turnStarts\.get\(msgId\)/.test(code));
ok('★ 每轮开始登记起点', /turnStarts\.set\(msgId,\s*Date\.now\(\)\)/.test(code));
ok(
  '★★ 收尾摘掉自己那条（Map 只进不出＝泄漏）',
  /turnStarts\.delete\(msgId\)/.test(code) && code.indexOf('turnStarts.delete(msgId)') > code.indexOf('turnStarts.set(msgId'),
);

const bad = results.filter((r) => !r.pass);
console.log(`\nturn.ts 声明瑕疵：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}
