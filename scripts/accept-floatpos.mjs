// v0.21.9 验收 · 浮层可移动（A 段）
//
// 起因（六月 2026-11-24）：档案卡和设置面板都是死的 —— 居中摆着，挡住后面的内容也挪不开。
//   要「能拖到旁边，一边看一边聊」，**不改大小、不记位置**。
//
// 这一套全是纯函数 + 源码接线，不需要起服务（跑得快，也不会因为端口冲突而假红）。
//
// 验什么（重点是「能失败」的那几条）：
//   · 夹边界：四向出界各夹回；**标题栏不许飞出屏幕上沿**（往上拖到底 y 不能为负）
//   · 左右余量**不对称**：往左露 96（✕ 那侧要留抓手空白）、往右露 40
//   · 比视口高/宽的浮层：顶边对齐、x 收紧成 [vw-w, 0]（宽浮层的 ✕ 不能被钉死）
//   · 阈值：位移 <3px 不算拖动（吞误触 click）
//   · `zeroOffset()` 每次返回**新对象**（v1.1 设计稿这里是错的，用常量会带脏值）
//   · 接线：档案卡挂了把手 + pointer-events + z-index 140 < 设置 150 + 设置页吞误触
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-floatpos.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};

const { clampFloatRect, clampFloatPos, isDragMoved, zeroOffset, offsetTransform, FLOAT_HANDLE_MIN, FLOAT_MIN_VISIBLE, FLOAT_MIN_VISIBLE_LEFT } =
  await import(pathToFileURL(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'floatpos.ts')).href);

const VW = 1280;
const VH = 800;
/** 居中位置：左上角 */
const centered = (w, h) => ({ x: (VW - w) / 2, y: (VH - h) / 2 });
const at = (x, y, w = 520, h = 400) => ({ x, y, w, h, vw: VW, vh: VH });

console.log('\n--- ① 夹边界：四向出界 ---');

{
  // 居中 + 往下拖 10000 → 只要求露出把手（FLOAT_HANDLE_MIN），不要求整块可见
  const c = clampFloatRect(at(640, 99999));
  ok('往下拖到底 → 至少露 FLOAT_HANDLE_MIN 在上沿内', c.y <= VH - FLOAT_HANDLE_MIN, `y=${c.y}`);
  ok('往下拖到底 → 不越过下界', c.y === VH - FLOAT_HANDLE_MIN, `y=${c.y} 期望=${VH - FLOAT_HANDLE_MIN}`);
}
{
  const c = clampFloatRect(at(640, -99999));
  ok('★★ 往上拖到底 → 标题栏不飞出屏幕上沿（y >= 0）', c.y >= 0, `y=${c.y}`);
  ok('★★ 往上拖到底 → y 正好压在 0', c.y === 0, `y=${c.y}`);
}
{
  const c = clampFloatRect(at(-99999, 200));
  // 往左拖到底：右边露 FLOAT_MIN_VISIBLE_LEFT（96），左边界 = 96 - w
  ok('★ 往左拖到底 → 露出的宽度 = FLOAT_MIN_VISIBLE_LEFT（96，✕ 侧留抓手）', c.x + 520 === FLOAT_MIN_VISIBLE_LEFT, `右边=${c.x + 520}`);
  ok('★ 左右余量不对称：左边比右边大', FLOAT_MIN_VISIBLE_LEFT > FLOAT_MIN_VISIBLE, `${FLOAT_MIN_VISIBLE_LEFT} > ${FLOAT_MIN_VISIBLE}`);
}
{
  const c = clampFloatRect(at(99999, 200));
  ok('往右拖到底 → 露出的宽度 = FLOAT_MIN_VISIBLE（40，标题文字那侧）', c.x === VW - FLOAT_MIN_VISIBLE, `x=${c.x} 期望=${VW - FLOAT_MIN_VISIBLE}`);
}

console.log('\n--- ② 比视口高 / 宽 ---');
{
  // 820 高的设置页在 800 高的屏上：居中位置 y 是负的
  const c = clampFloatRect(at((VW - 1120) / 2, (VH - 820) / 2, 1120, 820));
  ok('★★ 比视口高的浮层：顶边对齐视口顶（y=0），不是「偏移归零」', c.y === 0, `y=${c.y}`);
}
{
  // 1120 宽在 1100 视口里
  const vw = 1100;
  const r = { x: 500, y: 100, w: 1120, h: 400, vw, vh: VH };
  const c = clampFloatRect(r);
  ok('★★ 比视口宽的浮层：x 夹进 [vw-w, 0]', c.x >= vw - 1120 && c.x <= 0, `x=${c.x}`);
  ok('★★ 宽浮层 x=0（左对齐）时右边缘在视口外 —— 但可拖到右对齐让 ✕ 露出来', clampFloatRect({ ...r, x: -99999 }).x === vw - 1120, `右对齐 x=${clampFloatRect({ ...r, x: -99999 }).x}`);
}
{
  const c = clampFloatRect(at(0, 0, VW, VH));
  ok('浮层正好等于视口 → 位置不变', c.x === 0 && c.y === 0, JSON.stringify(c));
}
{
  const c = clampFloatRect(at(NaN, NaN));
  ok('NaN 输入 → 拿到有限值（不产生 translate(NaN)）', Number.isFinite(c.x) && Number.isFinite(c.y), JSON.stringify(c));
  const c2 = clampFloatRect(at(Infinity, -Infinity));
  ok('Infinity 输入 → 拿到有限值', Number.isFinite(c2.x) && Number.isFinite(c2.y), JSON.stringify(c2));
}

console.log('\n--- ③ 偏移语义 ---');
{
  const origin = centered(520, 400); // 居中位置
  const off0 = clampFloatPos({ ...at(origin.x, origin.y), vw: VW, vh: VH }, origin);
  ok('居中不动 → 偏移 {0,0}', off0.x === 0 && off0.y === 0, JSON.stringify(off0));

  const dragged = clampFloatPos({ ...at(origin.x + 120, origin.y + 80), vw: VW, vh: VH }, origin);
  ok('拖 120/80 → 偏移原样反映', dragged.x === 120 && dragged.y === 80, JSON.stringify(dragged));

  // 拖出界：偏移 = 夹好的位置 - origin
  const far = clampFloatPos({ ...at(origin.x, -99999), vw: VW, vh: VH }, origin);
  ok('★★ 往上拖出界 → 偏移 = -origin.y（正好把顶边压在 0）', far.y === -origin.y, `偏移 y=${far.y} origin.y=${origin.y}`);
}

console.log('\n--- ④ 拖动阈值 ---');
ok('位移 2px → 不算拖过（(-2,0)）', isDragMoved(-2, 0) === false, String(isDragMoved(-2, 0)));
ok('位移 3px → 算拖过', isDragMoved(3, 0) === true, String(isDragMoved(3, 0)));
ok('位移 4px 纵向 → 算拖过', isDragMoved(0, 4) === true, String(isDragMoved(0, 4)));
ok('NaN 位移 → 不算拖过', isDragMoved(NaN, NaN) === false, String(isDragMoved(NaN, NaN)));

console.log('\n--- ⑤ zeroOffset 必须是函数 ---');
{
  const a = zeroOffset();
  const b = zeroOffset();
  ok('★★ 两次调用返回**不同对象**（常量会带脏值）', a !== b, `a===b: ${a === b}`);
  a.x = 999;
  ok('★★ 改一份不影响另一份', b.x === 0, `b.x=${b.x}`);
}

console.log('\n--- ⑥ transform 序列化 ---');
ok('offsetTransform 产出 translate', offsetTransform({ x: 12, y: -8 }) === 'translate(12px, -8px)', offsetTransform({ x: 12, y: -8 }));
ok('offsetTransform 吃掉 NaN', offsetTransform({ x: NaN, y: NaN }) === 'translate(0px, 0px)', offsetTransform({ x: NaN, y: NaN }));

console.log('\n--- ⑦ 源码接线 ---');
const read = (...p) => fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', ...p), 'utf8');
const rp = read('components', 'RightPanel.tsx');
const rpCss = read('components', 'RightPanel.module.css');
const st = settingsTabs();
const stCss = read('components', 'Settings.module.css');
const hook = read('lib', 'useFloatDrag.ts');

ok('档案卡标题栏挂了拖动把手', /cardHead[\s\S]{0,200}onMouseDown=\{drag\.onHandleMouseDown\}/.test(rp), '');
ok('档案卡双击标题栏归位', /onDoubleClick=\{drag\.reset\}/.test(rp), '');
ok('★ 档案卡的 ✕ 阻止冒泡（不然点 ✕ 变成拖起手）', /onMouseDown=\{\(e\) => e\.stopPropagation\(\)\}/.test(rp), '');
ok('★★ 档案卡外层 pointer-events:none、本体 auto（非模态关键）', /\.cardLayer\s*\{[\s\S]*?pointer-events:\s*none/.test(rpCss) && /\.cardFloat\s*\{[\s\S]*?pointer-events:\s*auto/.test(rpCss), '');
ok('★★ 档案卡 z-index 140 < 设置页 150（非模态不能盖住模态）', /\.cardLayer\s*\{[\s\S]*?z-index:\s*140/.test(rpCss) && /\.overlay\s*\{[\s\S]*?z-index:\s*150/.test(stCss), '');
ok('★ 位移挂在外层 wrapper（内层 cardFloat 保留 rise 动画）', /cardDragWrap[\s\S]{0,120}transform:\s*drag\.offsetTransform/.test(rp) && /@keyframes rise/.test(rpCss), '');
ok('档案卡不再有「点遮罩关闭」', !/cardOverlay/.test(rp) && !/cardOverlay/.test(rpCss), '');
ok('★ 底部提示改成 Esc / 拖动（不再说点空白处）', /Esc 关闭/.test(rp) && /拖标题栏/.test(rp), '');

ok('设置页标题栏挂了拖动把手', /<header[\s\S]{0,200}onMouseDown=\{float\.onHandleMouseDown\}/.test(st), '');
ok('★★ 设置页遮罩点空白不再关闭（2026-12-01 六月要求）', /<div className=\{styles\.overlay\}>/.test(st) && !/<div className=\{styles\.overlay\}[^>]*onClick=/.test(st), '');
ok('★★ 最大化时偏移清零（不是只禁用拖动）', /float\.reset\(\);\s*\n\s*setMaxed/.test(st), '');
ok('最大化时 inline transform 写 none', /transform:\s*'none'/.test(st), '');
ok('设置页标题栏 cursor:move', /\.header\s*\{[\s\S]*?cursor:\s*move/.test(stCss), '');
ok('设置页头部按钮阻止冒泡（不然拖起手是点按钮）', /headerBtn[\s\S]{0,300}onMouseDown=\{\(e\) => e\.stopPropagation\(\)\}/.test(st), '');

ok('hook 用全局 mousemove/mouseup（零依赖，和 DataTable 同一套）', /window\.addEventListener\('mousemove'/.test(hook) && /window\.addEventListener\('mouseup'/.test(hook), '');
ok('hook 拖动中 userSelect:none', /userSelect = 'none'/.test(hook), '');
ok('hook 松手恢复 userSelect', /userSelect = ''/.test(hook), '');
ok('hook 在 resize 时重新夹', /addEventListener\('resize'/.test(hook), '');
ok('hook 窄屏不启用拖动（DRAG_MIN_WIDTH）', /innerWidth < DRAG_MIN_WIDTH/.test(hook), '');
ok('★ hook 只在超过阈值后才算「拖过」（吞误触）', /if \(!movedRef\.current && !isDragMoved\(dx, dy\)\) return;/.test(hook), '');

console.log('\n--- ⑧ 不记位置（尺寸可以记，位置不行） ---');
{
  // 设置页本来就把**尺寸**存 localStorage（v0.21.8 的既有行为）；这里禁的是**位置**。
  const keys = ['components/RightPanel.tsx', 'lib/useFloatDrag.ts', 'lib/floatpos.ts'];
  const writes = keys.filter((f) => /localStorage\.(setItem|getItem)/.test(read(...f.split('/'))));
  ok('★ 档案卡 / 拖动 hook 完全不碰 localStorage', writes.length === 0, writes.join(','));

  const st = settingsTabs();
  const onlySize = (st.match(/localStorage\.(setItem|getItem|removeItem)\(([A-Za-z_$]+)/g) ?? []).every((m) => /SETTINGS_SIZE_KEY/.test(m));
  ok('★ 设置页只存尺寸（SETTINGS_SIZE_KEY），不存位置', onlySize, '');

  const all = ['components/RightPanel.tsx', 'components/RightPanel.module.css', 'lib/useFloatDrag.ts', 'lib/floatpos.ts'];
  const badKey = all.filter((f) => /podchat\.(float|cardpos|offset)/i.test(read(...f.split('/'))));
  const badKeyTabs = /podchat\.(float|cardpos|offset)/i.test(settingsTabs());
  ok('★ 全仓没有 podchat.float* / cardpos* 这种位置 key', badKey.length === 0 && !badKeyTabs, [...badKey, ...(badKeyTabs ? ['components/settings/'] : [])].join(','));
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n浮层位置：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
  process.exit(1);
}
