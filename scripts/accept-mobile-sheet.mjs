// accept-mobile-sheet —— 手机端「会话段」抽屉的双滚动条（v1.1 批 1）
//
// ★ 为什么断言「构建产物」而不是 jsdom：
//   这是个**纯 CSS 层叠**问题，jsdom 不做真实层叠计算（`getComputedStyle` 只回内联样式）。
//   真正决定「哪条规则生效」的是 **选择器特异性 + 源码顺序**，这只有在真实 CSS 文本上才能验。
//
// ★★ 这次要验的**核心**不是「某条声明在不在」，而是「它到底会不会生效」：
//   bug 现场（v1.0.1）：`.menuInline` 的 8 条覆盖全部被 `.menu` 盖回去 ——
//   两个选择器特异性相同（都是单类），而 CSS Modules 按源码顺序输出，`.menuInline` 写在前。
//   于是「写了 position:static」这件事**毫无意义**，真正的问题是它赢不了。
//   所以断言必须查**特异性**，不是查字符串存在。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---------------------------------------------------------------- 读构建产物

const distDir = 'dist/web/assets';
let cssFile = null;
let css = '';
try {
  cssFile = fs.readdirSync(distDir).find((f) => f.endsWith('.css'));
  if (cssFile) css = fs.readFileSync(path.join(distDir, cssFile), 'utf8');
} catch {
  /* 下面报 */
}

console.log(`\n[accept-mobile-sheet] 构建产物：${cssFile ?? '(没找到)'}（${css.length} 字节）`);
ok('dist 里有 CSS 产物', !!cssFile, `看 ${distDir}；先跑 npm run build`);

/**
 * 从 CSS 文本里找出某个类名的**所有**规则块。
 *
 * ★ 必须返回数组而不是第一个：同名类在不同 media query / 不同 chunk 里可能有多条，
 *   「哪条赢」要靠后面比较特异性，不能取第一个就跑。
 *
 * ★★ 类名是被 CSS Modules 哈希过的（源码 `.menuInline` → 产物 `._menuInline_rcbq8_21`），
 *   所以这里按「包含这个名字」匹配，**前面允许带下划线**：
 *   直接找 `.menuInline` 会一条都找不到（v1 就栽在这，第一次跑出来 4 项假红）。
 */
function findRules(text, className) {
  const out = [];
  const re = new RegExp(`[^{}]*\\._?${className}[^{}]*\\{`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    // ★ 规则起点要回退到「这一整条选择器」的开头：`[^{}]*` 可能把上个规则的尾巴也吃进来
    const selStart = Math.max(text.lastIndexOf('}', start) + 1, text.lastIndexOf(';', 0), 0);
    const open = text.indexOf('{', start);
    let depth = 0;
    let i = open;
    for (; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push({ selector: text.slice(selStart, open).trim(), body: text.slice(open + 1, i), at: start });
  }
  return out;
}

/**
 * 选择器特异性：`(id, class, type)` 三元组。
 * ★ 只为这个套件服务 —— 不处理 `:not()` / `:is()` 这些高级选择器（用不到，写了反而引入假阴性）。
 */
function specificity(sel) {
  const ids = (sel.match(/#[\w-]+/g) ?? []).length;
  const classes = (sel.match(/\.[\w-]+/g) ?? []).length + (sel.match(/\[[^\]]+\]/g) ?? []).length;
  const pseudo = (sel.match(/:(?!not)[\w-]+/g) ?? []).length;
  const types = (sel.match(/(^|[\s>+~])([a-zA-Z][\w-]*)/g) ?? []).length;
  return [ids, classes + pseudo, types];
}

/** 比大小：返回 >0 表示 a 赢 */
function cmpSpec(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** 取规则体里某个声明的值（最后一个同名声明为准） */
function declOf(body, prop) {
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'g');
  let m;
  let last = null;
  while ((m = re.exec(body)) !== null) last = m[1].trim();
  return last;
}

// ---------------------------------------------------------------- 断言

const inlineRules = findRules(css, 'menuInline');
/**
 * `.menu` 的匹配要**排除** `menuInline` —— 否则 `_?menu` 会把 `._menuInline_xxx` 也捞进来，
 * 而它的特异性（0,1,0）和 `.menu` 一样，比较就失去意义了。
 */
const menuRules = findRules(css, 'menu').filter((r) => !/menuInline/.test(r.selector));

console.log('\n--- 找到的规则 ---');
for (const r of inlineRules) console.log(`  menuInline: ${r.selector}  spec=${specificity(r.selector).join(',')}`);
for (const r of menuRules) console.log(`  menu      : ${r.selector}  spec=${specificity(r.selector).join(',')}`);

ok('找到 .menuInline 规则', inlineRules.length > 0);
ok('找到 .menu 规则（桌面下拉，必须还在）', menuRules.length > 0);

/**
 * ★★ 核心断言（这就是 bug 现场）：
 *   必须存在一条匹配 menuInline 的规则，它的特异性 **严格大于** `.menu`（0,1,0），
 *   否则不管写什么声明都会被 `.menu` 盖回去。
 */
const menuSpec = [0, 1, 0];
const winning = inlineRules.filter((r) => cmpSpec(specificity(r.selector), menuSpec) > 0);
ok(
  '.menuInline 有规则的特异性 > .menu（否则写了也不生效）',
  winning.length > 0,
  winning.length === 0
    ? `现有特异性：[${inlineRules.map((r) => specificity(r.selector).join(',')).join(' | ')}]，都 ≤ .menu 的 0,1,0`
    : '',
);

/** 赢的那条必须把内层变回静态流、且不自己滚 */
const winner = winning.length > 0 ? winning[winning.length - 1] : null;
if (winner) {
  ok('内联形态 position:static（不再脱离文档流）', declOf(winner.body, 'position') === 'static', `实际 ${declOf(winner.body, 'position')}`);
  const ov = declOf(winner.body, 'overflow') ?? declOf(winner.body, 'overflow-y');
  ok('内联形态 overflow:visible（内层不滚）', ov === 'visible', `实际 ${ov}`);
  const mh = declOf(winner.body, 'max-height');
  ok('内联形态 max-height:none（不被 9 行卡住）', mh === 'none', `实际 ${mh}`);
}

/**
 * 外层才是滚动容器 —— 这条是「只滚一处」的另一半。
 * 只让内层不滚、外层也不滚，那就变成「滚不动」了。
 */
const bodyRules = findRules(css, 'sessionSheetBody');
ok('外层 .sessionSheetBody 仍在滚动', bodyRules.length > 0 && /\bauto\b/.test(declOf(bodyRules[0].body, 'overflow-y') ?? ''), `overflow-y=${bodyRules[0] ? declOf(bodyRules[0].body, 'overflow-y') : '(没找到)'}`);

/**
 * ★ 反向保护：桌面下拉「最多 9 行」不能被误删。
 *   这个套件改的是内联形态，桌面行为必须一个字节都不变。
 */
const desktopMenu = menuRules.find((r) => declOf(r.body, 'max-height'));
ok(
  '桌面下拉仍保留 max-height（没被误删）',
  !!desktopMenu,
  '找不到带 max-height 的 .menu 规则 —— 桌面下拉的「最多 9 行」可能被改掉了',
);

/**
 * ★ 死代码清理：`.sessionSheet` 的 `height` 与 `max-height` 并存且 max-height 永远更大，
 *   它从来没生效过。删掉才是「高度只有一个真源」。
 */
const sheetRules = findRules(css, 'sessionSheet_');
const sheet = sheetRules.find((r) => /height/.test(r.body));
ok(
  '.sessionSheet 不再写无效的 max-height',
  !!sheet && declOf(sheet.body, 'max-height') === null,
  sheet ? `还有 max-height=${declOf(sheet.body, 'max-height')}` : '没找到 .sessionSheet 规则',
);

// ---------------------------------------------------------------- 汇总

console.log(`手机端会话段：${pass}/${pass + fail} 通过`);
if (fail > 0) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
