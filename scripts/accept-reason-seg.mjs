// accept-reason-seg —— 思考保留 + 发言间隔（v1.1 批 2）
//
// 验两件事，都有**方向相反的阴性对照**：
//   ① 思考：多跳累计 / 末跳并入 / 超长截断 / 全程无思考时不写空串
//   ② 间隔：`splitByBreaks` 的四个边界 + **UTF-16 单位**（emoji 夹具）
//
// ★ 为什么要 emoji 夹具：前端用 `String.prototype.slice` 切段，它按 **UTF-16 code unit**
//   计数。一个 emoji 占 2 个 code unit、4 个字节。服务端如果记的是**字节偏移**，
//   含 emoji 的中文正文就会**从错误的位置切开** —— 而且不报错，只是切错。
//   这种错只有专门造一个含 emoji 的夹具才测得出来。
//
// Created by Zhili
// Executive Produced by June
import { splitByBreaks } from '../apps/web/src/lib/spoken.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n=== ① splitByBreaks（发言间隔切段）===');

// --- 基本：三跳 ---
{
  const text = 'A\n\nBB\n\nC';
  const r = splitByBreaks(text, [1, 5]);
  ok('三跳切成 3 段', r.parts.length === 3, JSON.stringify(r.parts));
  ok('三跳内容对', r.parts[0] === 'A' && r.parts[1] === 'BB' && r.parts[2] === 'C', JSON.stringify(r.parts));
}

// --- ★ 两跳、每跳多段（小克指定的夹具）---
{
  // 跳1 说了 "x\n\ny"（4 个字符），跳2 说了 "z"
  const jump1 = 'x\n\ny';
  const jump2 = 'z';
  const text = `${jump1}\n\n${jump2}`; // "x\n\ny\n\nz"
  const r = splitByBreaks(text, [jump1.length]);
  ok(
    '★ 两跳每跳多段：切口落在**跳界**上，不是内部的 \\n\\n',
    r.parts.length === 2 && r.parts[0] === jump1 && r.parts[1] === jump2,
    JSON.stringify(r.parts),
  );
}

// --- ★★ emoji：UTF-16 code unit（不是字节、不是码点）---
{
  const jump1 = '😀好'; // length = 3（emoji 占 2），字节 = 7
  const jump2 = '然后';
  const text = `${jump1}\n\n${jump2}`;
  const r = splitByBreaks(text, [jump1.length]);
  ok(
    '★★ emoji 按 UTF-16 切（偏移 3 而非字节 7）',
    r.parts.length === 2 && r.parts[0] === jump1 && r.parts[1] === jump2,
    `parts=${JSON.stringify(r.parts)} len=${jump1.length} bytes=${Buffer.byteLength(jump1, 'utf8')}`,
  );
  // 反向：如果按字节算，会切成什么样
  const bytesBased = splitByBreaks(text, [Buffer.byteLength(jump1, 'utf8')]);
  ok(
    '★ 对照：喂字节偏移会切错（证明必须用 code unit）',
    bytesBased.parts[0] !== jump1,
    `按字节切出来=${JSON.stringify(bytesBased.parts)}`,
  );
}

// --- 边界 ---
{
  ok('breaks 为空 → 整篇一段', splitByBreaks('只有一段', []).parts.length === 1);
  ok('breaks 为 null → 整篇一段', splitByBreaks('只有一段', null).parts.length === 1);
  ok('breaks 越界（> 长度）→ 忽略，不抛', splitByBreaks('abc', [999]).parts.length === 1);
  ok('breaks 负数 → 忽略', splitByBreaks('abc', [-5]).parts.length === 1);
  ok('breaks 重复 → 去重不多切', splitByBreaks('A\n\nB', [1, 1]).parts.length === 2, JSON.stringify(splitByBreaks('A\n\nB', [1, 1]).parts));
  ok('breaks 乱序 → 排序后照切', splitByBreaks('A\n\nBB\n\nC', [5, 1]).parts.length === 3);
  ok('空正文 → 0 段', splitByBreaks('', [1]).parts.length === 0);
  /**
   * ★ 这条我原来写成了「全是空白段 → 丢空段」，**断言本身写错了**：
   *   `'   \n\n  '` 切一刀得到 `'   '` 和 `'  '`，两段都只有空格 → `trim()` 都是空 → 全丢 → `parts.length === 0`。
   *   但实现里最后有一句兜底 `return { parts: parts.length ? parts : [src] }`，
   *   于是在「全被丢掉」时会回退成**整篇一段**（宁可画一段，也不画空白）。
   *   这两种行为都能自圆其说，但**必须选一个写清**：这里选「兜底成一段」，
   *   因为返 0 段会让调用方以为「这条消息没内容」，而实际它是有内容的（只是全是空白）。
   */
  ok('全是空白段 → 兜底成一段（不返回 0 段）', splitByBreaks('   \n\n  ', [3]).parts.length === 1, JSON.stringify(splitByBreaks('   \n\n  ', [3]).parts));
}

// --- 真实形状：三跳、带工具的单轮 ---
{
  const j1 = '我先看一下这个文件。';
  const j2 = '看完了，问题在权限判断。';
  const j3 = '所以我改成了后缀匹配。';
  const text = [j1, j2, j3].join('\n\n');
  const breaks = [j1.length, j1.length + 2 + j2.length];
  const r = splitByBreaks(text, breaks);
  ok(
    '真实三跳（带工具的单轮）切成 3 段且内容对',
    r.parts.length === 3 && r.parts[0] === j1 && r.parts[1] === j2 && r.parts[2] === j3,
    JSON.stringify(r.parts),
  );
}

// --- 服务端计算的等价性（复刻 turn.ts 的算法）---
{
  // turn.ts: spokenBreaks.push(spoken.reduce((n,s)=>n+s.length,0) + 2*(spoken.length-1))
  const spokenArr = [];
  const breaks = [];
  const pushJump = (t) => {
    spokenArr.push(t);
    breaks.push(spokenArr.reduce((n, s) => n + s.length, 0) + 2 * (spokenArr.length - 1));
  };
  pushJump('第一跳');
  pushJump('第二跳');
  pushJump('第三跳');
  const text = spokenArr.join('\n\n');
  const r = splitByBreaks(text, breaks);
  ok(
    '★ 服务端算法算出的偏移 → 前端切回原文（闭环）',
    r.parts.length === 3 && r.parts.join('|') === '第一跳|第二跳|第三跳',
    JSON.stringify({ breaks, parts: r.parts }),
  );
}

console.log('\n=== ② 思考保留（静态断言源码规则）===');
/**
 * 思考这件事没法在纯前端套件里跑真模型，所以断言**源码里的三条规则**：
 *   · 三处清空都要先累加（不能直接丢）
 *   · 落库前要把末跳 `reasoning` 并进来
 *   · 空串写 `undefined`（不是 `''`，否则前端会画一个空按钮）
 * ★ 这种「读源码断规则」的写法在这个项目里已有先例（accept-promises / accept-settings-ui）。
 */
{
  const fs = await import('node:fs');
  const { turnSource } = await import('./lib/source.mjs'); // ★ v1.9.4 R2a：turn 拆成目录后读整棵树
  const turn = turnSource();

  const clears = (turn.match(/if \(reasoning\.trim\(\)\) \{/g) ?? []).length;
  ok('思考清空处都先累加（≥4 处：三处工具跳 + 落库前末跳）', clears >= 4, `找到 ${clears} 处`);

  ok('累加后立刻截断（防越滚越长）', /thoughtAll = thoughtAll\.slice\(0, REASONING_KEEP_CHARS\)/.test(turn));

  ok(
    '★ 落库前把末跳 reasoning 并进来',
    /if \(reasoning\.trim\(\)\) \{\s*\n\s*thoughtAll = thoughtAll \? `\$\{thoughtAll\}\\n\\n\$\{reasoning\}` : reasoning;/.test(turn.replace(/\r\n/g, '\n')),
  );

  ok(
    '★ 空思考写 undefined（不写空串，否则前端画空按钮）',
    /reasoning: thoughtKept \?/.test(turn),
  );

  ok('超长截断有尾注（让人知道不完整）', turn.includes('思考过长，已截断'));

  ok(
    '★ spoken_breaks 只在多段时写（单段是噪音；v1.7.4 起还要求没命中残渣）',
    /spoken_breaks: !residue\.cut && spokenBreaks\.length >= 2 \? spokenBreaks : undefined/.test(turn),
  );

  const openai = fs.readFileSync('apps/server/src/providers/openai.ts', 'utf8');
  ok('适配器多认 delta.reasoning（兼容网关用它）', /delta\.reasoning_content \?\? delta\.reasoning/.test(openai));
}

const bad = results.filter((r) => !r.pass);
console.log(`思考与间隔：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}
