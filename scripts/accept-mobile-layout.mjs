// 移动端三件（v0.23.1）
//
// 六月 2026-11-30 凌晨手机实测报的三条：
//   ① 会话列表没填满页面（`--side-w` 268px 没被手机断点覆盖）
//   ② 顶部挤爆、按钮看不到（.actions 8 个控件、header 固定 56px、整个 ChatView 没有 @media）
//   ③ 手机没法换行（Enter 只会发送，且没有 isComposing 护栏）
//
// 这一套盯四层：
//   A. 纯函数 `enterAction()` 的真值表（触屏/桌面 × Shift/Ctrl × 组字态）
//   B. CSS / HTML 源码：断点真的写了、顺序对、没把评审驳回的 `overflow:hidden` 加回来
//   C. 接线：Composer 走纯函数、组字态含 keyCode 229、placeholder 分两套
//   D. 文案：设置页不再出现「v0.x 起可配，以前是写死的」这种版本沿革
//
// 用法：node scripts/accept-mobile-layout.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import path from 'node:path';
import { enterAction, isCoarsePointer } from '../apps/web/src/lib/enterkey.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n=== 移动端三件（v0.23.1）===\n');
console.log('--- ① enterAction 真值表 ---');

// 触屏：Enter = 换行（这是六月要的那条）
ok('★ 触屏 + Enter → 换行', enterAction({ key: 'Enter', touch: true }) === 'newline', enterAction({ key: 'Enter', touch: true }));
ok('★ 触屏 + Ctrl+Enter → 发送（外接键盘的退路）', enterAction({ key: 'Enter', touch: true, ctrl: true }) === 'send', '');
ok('触屏 + Cmd+Enter → 发送', enterAction({ key: 'Enter', touch: true, meta: true }) === 'send', '');
ok('触屏 + Shift+Enter 仍是换行', enterAction({ key: 'Enter', touch: true, shift: true }) === 'newline', '');
// 桌面：维持原样
ok('★ 桌面 + Enter → 发送（不许改掉老习惯）', enterAction({ key: 'Enter', touch: false }) === 'send', '');
ok('桌面 + Shift+Enter → 换行', enterAction({ key: 'Enter', touch: false, shift: true }) === 'newline', '');
ok('桌面 + Ctrl+Enter 也是发送（不多一种行为）', enterAction({ key: 'Enter', touch: false, ctrl: true }) === 'send', '');
// 组字态：中文输入法按 Enter 选词不能发送
ok('★★ 组字中（isComposing）→ 不发送也不拦默认', enterAction({ key: 'Enter', touch: true, composing: true }) === 'none', '');
ok('★★ 组字中 + 桌面 → 一样是 none', enterAction({ key: 'Enter', touch: false, composing: true }) === 'none', '');
// 其它键
ok('非 Enter 键一律 none', enterAction({ key: 'a', touch: true }) === 'none', '');
ok('Escape / Tab 不归它管', enterAction({ key: 'Escape' }) === 'none' && enterAction({ key: 'Tab' }) === 'none', '');
// 设备探测降级
ok('★ 没有 matchMedia 的环境不炸（返回 false，按桌面走）', isCoarsePointer() === false, String(isCoarsePointer()));

console.log('\n--- ② CSS / HTML 断点 ---');
const listCss = read('apps/web/src/components/ChatList.module.css');
const viewCss = read('apps/web/src/components/ChatView.module.css');
const composerCss = read('apps/web/src/components/Composer.module.css');
const settingsCss = read('apps/web/src/components/Settings.module.css');
const html = read('apps/web/index.html');

const sideBase = listCss.indexOf('.side {');
const sideMobile = listCss.search(/@media \(max-width: 720px\) \{[\s\S]{0,200}?\.side \{/);
ok('★ 列表的手机断点里真的写了 `.side { width: 100% }`', /@media \(max-width: 720px\)[\s\S]{0,300}\.side \{\s*width: 100%/.test(listCss), '');
ok('★ 断点排在 `.side` 基础规则之后（同特异性靠顺序赢）', sideBase >= 0 && sideMobile > sideBase, `${sideBase} < ${sideMobile}`);
ok('★ 手机上不留右边框（那条竖线的来源）', /@media \(max-width: 720px\)[\s\S]{0,300}\.side \{[\s\S]{0,120}border-right: none/.test(listCss), '');

const headerRule = viewCss.slice(viewCss.indexOf('.header {'), viewCss.indexOf('}', viewCss.indexOf('.header {')));
ok('★★ `.header` 不再写死 height（改 min-height）', /min-height: 56px/.test(headerRule) && !/^\s*height: 56px/m.test(headerRule), headerRule.replace(/\s+/g, ' ').slice(0, 60));
ok('★★ `.header` 没有 `overflow: hidden`（加了会把 ··· 菜单裁没）', !/overflow:\s*hidden/.test(headerRule), '');
ok('★ `.actions` 有 `flex: none`（不被标题挤扁）', /\.actions \{[\s\S]{0,120}flex: none/.test(viewCss), '');
ok('★ 手机断点里有 `.desktopOnly { display: none }`', /@media \(max-width: 720px\)[\s\S]{0,200}\.desktopOnly \{\s*display: none/.test(viewCss), '');
ok('★ 手机断点把按钮抬到 40px（手指不是鼠标）', /@media \(max-width: 720px\)[\s\S]{0,400}\.actionButton \{[\s\S]{0,80}min-height: 40px/.test(viewCss), '');
ok('★ 菜单限宽限高（别被视口裁掉）', /\.moreMenu \{[\s\S]{0,400}max-width: calc\(100vw - 24px\)/.test(viewCss), '');
ok('★ 手机输入框 16px（低于 16 iOS 会放大整页）', /@media \(max-width: 720px\)[\s\S]{0,300}\.textarea \{[\s\S]{0,200}font-size: 16px/.test(composerCss), '');
ok('★ viewport meta 有 viewport-fit=cover（不然 safe-area 恒为 0）', /viewport-fit=cover/.test(html), '');
ok('★ viewport meta 有 interactive-widget=resizes-content（安卓软键盘缩视口）', /interactive-widget=resizes-content/.test(html), '');
const vhCount = (read('apps/web/src/components/Settings.module.css').match(/100vh/g) ?? []).length + (settingsTabs().match(/100vh/g) ?? []).length;
ok('★ 设置面板不再用裸 100vh（dvh 为主，vh 只作兜底）', /100dvh/.test(settingsCss) && vhCount <= 2, `100vh 出现 ${vhCount} 次`);

console.log('\n--- ③ 接线 ---');
const composer = read('apps/web/src/components/Composer.tsx');
const view = read('apps/web/src/components/ChatView.tsx');
ok('★★ Composer 走 `enterAction(`，而且老判据已经删掉', composer.includes('enterAction({') && !composer.includes('!e.shiftKey && !e.ctrlKey'), '');
ok('★★ 组字态把 `keyCode === 229` 也算进去（Safari 的 compositionend 先于 keydown）', /isComposing \|\| e\.keyCode === 229/.test(composer), '');
ok('★ placeholder 分两套文案（触屏说「Enter 换行」）', composer.includes('isCoarsePointer()') && /Enter 换行，点右下角/.test(composer), '');
ok('★ 换行/发送的判定只在 `enterAction` 里（@ 补全里那个 Enter 选人算例外）', !/e\.key === 'Enter' && !/.test(composer), '');

/**
 * ★ v0.23.3：两处不再都是 `plainActions.map` —— 桌面那排过滤掉 mobileOnly、
 *   「···」菜单只在手机折叠进来（且过滤 desktopOnly）。所以数的是「从 plainActions 派生」的次数。
 */
const actionMapCount = (view.match(/plainActions\.filter/g) ?? []).length;
ok('★★ 桌面按钮和「···」菜单都从 `plainActions` 派生（一份数组两处用）', actionMapCount === 2, `派生 ${actionMapCount} 次`);
ok('★ 头部只剩：刹车 + 模型 + .desktopOnly 那排 + ···', /<SafeModeButton \/>[\s\S]{0,3000}<ModelTierButton \/>[\s\S]{0,4000}styles\.desktopOnly[\s\S]{0,4000}···/.test(view), '');
ok('★ SessionBar 收进 `.desktopOnly`（手机不在头部占位）', /styles\.desktopOnly[\s\S]{0,200}<SessionBar \/>/.test(view), '');

console.log('\n--- ④ 设置页文案（去掉版本沿革）---');
const settings = settingsTabs();
// ★ 只查**用户看得到的行**：* / // 开头的注释里保留版本号是给维护者看的，不算违规
const settingsUserText = settings.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
ok('★ 不再有「v0.14.9 起可配，以前是写死的」', !settings.includes('起可配，以前是写死的'), '');
ok('★ 不再有「v0.14 的 8KB / 64KB / 2 轮」这种版本引用（注释里留着没事）', !/v0\.\d+ 的 \d+KB/.test(settingsUserText), '');
ok('★ 不再有「拖动排序已下线（v0.21.12）」', !/已下线（v0\.\d+\.\d+）/.test(settingsUserText), '');

// ---------------------------------------------------------------- 收尾
const passed = results.filter((x) => x.pass).length;
const total = results.length;
console.log(`\n移动端三件：${passed}/${total} 通过`);
if (passed !== total) {
  console.log('\n失败项：');
  for (const x of results.filter((y) => !y.pass)) console.log(` - ${x.name}`);
}
console.log('\n手测清单（不自动跑）：');
console.log('  1) 390×844 竖屏：列表铺满整屏、头部 4 个控件不压消息区');
console.log('  2) 全面屏：发送按钮不被底部手势条压住');
console.log('  3) 中文输入法选词按 Enter：不发消息、不吞字');
process.exit(passed === total ? 0 : 1);
