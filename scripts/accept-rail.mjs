// v0.21.9 验收 · 右侧栏（B 段）
//
// 起因（六月 2026-11-24）：记忆抽屉和文件预览都是「占满右半边」的模态浮层，
//   看记忆时没法接着聊天。改成右栏原地展开：级 0（240）↔ 级 1（520），只有一层。
//
// 验什么（纯函数 + 源码接线，不起服务）：
//   · 三档宽度：关=0 / 级 0=navW / 级 1=contentW
//   · ★ 收视口和左栏：1100 屏 + contentW 820 → 侧栏被压，聊天仍保 280
//   · ★ available 可为负时必须夹 0（否则算出负宽度，CSS 当无效值）
//   · 互斥三向：开记忆→关卡片、开卡片→回级 0、**开预览→关卡片**
//   · ★ 级 1 打开时级 0 用 `class` 隐藏（不是 `hidden` 属性 —— 会被 display:flex 覆盖）
//   · ★ `<1080` 走 sheet；点成员先关 sheet
//   · ★ 进级 1 必须**同时**展开侧栏（吉米奈抓的断链）
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-rail.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};

const R = await import(pathToFileURL(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'rail.ts')).href);
const { railWidth, railLevel, targetWidth, clampRailW, backToNav, railTitle, CHAT_MIN_W, NAV_DEFAULT, CONTENT_DEFAULT } = R;

const memory = { kind: 'memory', agentId: 'a1' };
const preview = { kind: 'preview', path: 'self/x/y.md', agent: 'a1' };

console.log('\n--- ① 三档宽度 ---');
ok('侧栏关 → 0', railWidth(memory, 240, 520, false, 1920, 268) === 0, String(railWidth(memory, 240, 520, false, 1920, 268)));
ok('开 + 级 0 → navW', railWidth(null, 240, 520, true, 1920, 268) === 240, String(railWidth(null, 240, 520, true, 1920, 268)));
ok('开 + 级 1 → contentW', railWidth(memory, 240, 520, true, 1920, 268) === 520, String(railWidth(memory, 240, 520, true, 1920, 268)));
ok('记忆与预览都用 contentW', railWidth(preview, 240, 520, true, 1920, 268) === 520, '');
ok('targetWidth 级 0 = navW', targetWidth(null, 240, 520) === 240, '');
ok('targetWidth 级 1 = contentW', targetWidth(preview, 240, 520) === 520, '');

console.log('\n--- ② 收视口与左栏（DESIGN §3.9）---');
{
  // 1440 屏：268 + 280 = 548，可用 892 > 820，不压
  ok('1440 屏：contentW 820 不被压', railWidth(preview, 240, 820, true, 1440, 268) === 820, String(railWidth(preview, 240, 820, true, 1440, 268)));
  // 1280 屏：可用 732 < 820，压到 732
  ok('★ 1280 屏：contentW 820 被压到 732（聊天仍保 280）', railWidth(preview, 240, 820, true, 1280, 268) === 732, String(railWidth(preview, 240, 820, true, 1280, 268)));
  // 1100 屏：可用 552
  ok('★★ 1100 屏：contentW 820 压到 552（不是 820，否则聊天只剩 12px）', railWidth(preview, 240, 820, true, 1100, 268) === 552, String(railWidth(preview, 240, 820, true, 1100, 268)));
  // 聊天区永远 >= 280
  for (const vw of [900, 1000, 1100, 1280, 1440, 1920]) {
    const w = railWidth(preview, 240, 820, true, vw, 268);
    ok(`视口 ${vw}：聊天区 >= ${CHAT_MIN_W}`, vw - 268 - w >= Math.min(CHAT_MIN_W, vw - 268), `侧栏=${w} 聊天=${vw - 268 - w}`);
  }
}
{
  // available 为负：视口 400 < 268 + 280 = 548
  const w = railWidth(preview, 240, 520, true, 400, 268);
  ok('★★ 视口比「左栏+聊天下限」还窄时 → available 夹 0，不返回负宽度', w === 0 && Number.isFinite(w), String(w));
  const w2 = railWidth(preview, 240, 520, true, 300, 200);
  ok('★★ 更窄的视口也不出负值 / NaN', w2 >= 0 && Number.isFinite(w2), String(w2));
}

console.log('\n--- ③ 层级判据是单一值 ---');
ok('railContent=null → 级 0', railLevel(null) === 0, '');
ok('railContent 有值 → 级 1', railLevel(memory) === 1, '');
ok('backToNav() 返回 null（回级 0，不是关侧栏）', backToNav() === null, '');
ok('标题：记忆带 agent 名', railTitle(memory, '千问') === '千问 的记忆', railTitle(memory, '千问'));
ok('标题：预览取文件名', railTitle(preview, undefined) === 'y.md', railTitle(preview, undefined));

console.log('\n--- ④ 宽度夹取 ---');
ok('clampRailW 坏值回落 default', clampRailW(NaN, 240, 200, 360) === 240, '');
ok('clampRailW 上限', clampRailW(9999, 240, 200, 360) === 360, '');
ok('clampRailW 下限', clampRailW(1, 240, 200, 360) === 200, '');
ok('默认常量合理（内容态比导航态宽）', CONTENT_DEFAULT > NAV_DEFAULT, `${CONTENT_DEFAULT} > ${NAV_DEFAULT}`);

console.log('\n--- ⑤ 源码接线 ---');
const read = (...p) => fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', ...p), 'utf8');
const rail = read('components', 'SideRail.tsx');
const railCss = read('components', 'SideRail.module.css');
const store = read('lib', 'store.ts');
const rp = read('components', 'RightPanel.tsx');
const app = read('App.tsx');

ok('★ SideRail 有 ‹ 返回，且返回只清内容不关侧栏', /backToNav/.test(rail) && /backToNav\(\)/.test(rail), '');
/**
 * ★★ 2026-11-26 傍晚（v0.21.11，六月）：**桌面那个「› 收起」删了** —— 它和顶栏
 *   「侧栏 ›」功能完全重复（同一个 `setRailOpen(false)`，两个入口）。
 *
 *   所以这一组断言整个换向。旧写法是「桌面用 collapse、窄屏用 close」；
 *   现在是「**桌面没有** collapse、窄屏有 close」，而且两者语义不同：
 *     · 窄屏 ✕ = **关**（`setRailOpen(false)`，不是 toggle）
 *     · 顶栏   = **切换**（`setRailOpen(!railOpen)`）
 *   ★ 语义差异才是这条要保护的东西 —— 合述成「两边都调 setRailOpen」的话，
 *     有人把它「统一成 toggle」时测试照样绿（千问评审点的那处）。
 */
ok('★★ 桌面侧栏**没有**「› 收起」（和顶栏重复，六月要求删）', !/styles\.collapse/.test(rail), 'SideRail.tsx 里 styles.collapse 应零命中');
ok('★★ .collapse 的 CSS 也删了（留着的死样式没有任何断言覆盖，名字却暗示可用）', !/\.collapse/.test(railCss), '');
ok('★ 窄屏 sheet 仍然用 ✕ 关闭（浮层语义，不是重复）', /inSheet && \(/.test(rail) && /styles\.close/.test(rail), '');
ok('★★ 窄屏 ✕ 是「关」不是「切换」（`setRailOpen(false)`，写死 false）', /styles\.close[\s\S]{0,160}setRailOpen\(false\)/.test(rail), '');
ok('★★ 顶栏是「切换」（`setRailOpen(!railOpen)`）—— 和 ✕ 的语义必须不同', /setRailOpen\(!railOpen\)/.test(app), '');
ok('★★ 级 1 打开时级 0 用 class 隐藏，不是 hidden 属性', /railHidden/.test(rail) && !/\bhidden=\{/.test(rail), '');
ok('★★ railHidden 带 !important（会被 .wrap{display:flex} 覆盖，见 FilesPanel）', /\.railHidden\s*\{[^}]*display:\s*none\s*!important/.test(railCss), '');
ok('★ 侧栏是满高独立滚动 → overscroll contain', /overscroll-behavior:\s*contain/.test(railCss), '');
ok('★ 窄屏 sheet 宽 = min(84vw, 520)', /min\(84vw,\s*520px\)/.test(railCss), '');
ok('★ SideRail 里记忆与预览互斥（同一个 railContent 分支里二选一）', /railContent\.kind === 'memory'[\s\S]{0,200}<PreviewBody/.test(rail), '');

/**
 * ★★ 2026-11-26：**开关入口必须常驻**，这是这个 bug 的正解。
 *   判据分三层，缺一层都可能「看着修了其实没修」：
 *     ① `ChatView` 有这个 prop 并渲染按钮；
 *     ② `App` 在**桌面**（>1080）把它传下去（窄屏右栏本来就不显示）；
 *     ③ `railOpen` 真的持久化。
 */
console.log('\n--- ⑥ 侧栏开关（2026-11-26 修的真 bug）---');
const chatViewSrc = read('components', 'ChatView.tsx');
ok('★★ ChatView 渲染了侧栏开关按钮', /onToggleRail/.test(chatViewSrc) && /railToggleText/.test(chatViewSrc), '');
/**
 * ★★ v0.21.11：断点收进 `lib/rail.ts` 的 `isNarrow()` / `hasRailToggle()`。
 *
 *   以前 `App.tsx` 里 `width > 1080` / `width <= 1080` 各写一次，CSS 里还有一个
 *   `@media (max-width: 1080px)` —— 三处只要漂 1px，就会出现「临界宽度下桌面零入口、
 *   侧栏关不掉」。这就是删掉侧栏「›」之后**唯一的致命风险**（千问评审点的）。
 *   所以断言从「字面量 1080」改成「两处都从同一个常量算出来」。
 */
ok('★★ 桌面把顶栏开关传下去（用 hasRailToggle，不再写死 1080）', /onToggleRail=\{hasRailToggle\(width\)/.test(app), '');
ok('★ 窄屏走 onOpenMembers 的 drawer（用 isNarrow，同一口径）', /onOpenMembers=\{isNarrow\(width\)/.test(app), '');
ok('★★ App.tsx 里不再有裸的 1080 字面量（断点只有一个真源）', !/\b1080\b/.test(app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), '');
ok('★★ 两个判定严格互补（任何宽度下恰好有一个入口，不会两头都没有）', (() => {
  for (let w = 320; w <= 2560; w += 1) if (R.isNarrow(w) === R.hasRailToggle(w)) return false;
  return true;
})(), '');
ok('★★ CSS 的 max-width 和 RAIL_BREAKPOINT 是同一个数（截图/口径不许漂）', (() => {
  const css = fs.readFileSync(path.join(ROOT, 'apps/web/src/App.module.css'), 'utf8');
  const m = css.match(/@media \(max-width: (\d+)px\)/);
  return !!m && Number(m[1]) === R.RAIL_BREAKPOINT;
})(), `CSS=${(fs.readFileSync(path.join(ROOT, 'apps/web/src/App.module.css'), 'utf8').match(/@media \(max-width: (\d+)px\)/) ?? [])[1]} / TS=${R.RAIL_BREAKPOINT}`);
ok('★★ railOpen 写进 localStorage（不然刷新就丢用户的选择）', /localStorage\.setItem\(RAIL_OPEN_KEY/.test(store), '');
ok('★★ 初始值也从 localStorage 读（以前写死 true）', /railOpen:\s*\(\(\): boolean => \{/.test(store) && /parseRailOpen\(localStorage\.getItem/.test(store), '');
ok('★ 存储解析：读不到当「开」（升上来的人不能突然没侧栏）', R.parseRailOpen(null) === true && R.parseRailOpen('') === true && R.parseRailOpen('0') === false, '');
ok('★ 存储写法：开=1 / 关=0', R.serializeRailOpen(true) === '1' && R.serializeRailOpen(false) === '0', '');
ok('★ 按钮文案写「点了会发生什么」', R.railToggleLabel(true) === '收起侧栏' && R.railToggleLabel(false) === '展开侧栏', '');
ok('★ 按钮短文案跟着状态翻向', R.railToggleText(true) !== R.railToggleText(false), `${R.railToggleText(true)} / ${R.railToggleText(false)}`);

ok('★★ store.openRail 同时设 railContent 与 railOpen（吉米奈抓的断链）', /openRail\(c\)\s*\{[\s\S]{0,400}railContent:\s*c[\s\S]{0,200}railOpen:\s*true/.test(store), '');
ok('store 收起时清掉 railContent（下次展开看到级 0）', /railOpen:\s*false,\s*railContent:\s*null/.test(store), '');
ok('★ store.openPreview 走 railContent（预览不再开独立浮层）', /openPreview\(path, agent\)\s*\{[\s\S]{0,300}railContent:\s*\{\s*kind:\s*'preview'/.test(store), '');
ok('★ 开记忆时关卡片', /setCardId\(null\)[\s\S]{0,120}openRail\(\{\s*kind:\s*'memory'/.test(rp), '');
ok('★ 开卡片时回级 0（不关侧栏）', /setCardId\(a\.id\)[\s\S]{0,160}backToNav\(\)/.test(rp), '');
ok('★ App 用 railWidth 算实际宽度', /railWidth\(railContent, navW, contentW, railOpen, width, sideW\)/.test(app), '');
ok('★ contentW 用独立 key podchat.rightCW', /podchat\.rightCW/.test(app), '');
ok('★ navW 沿用现有 key podchat.rightW', /podchat\.rightW/.test(app), '');
ok('★ 窄屏 drawer 复用的就是 SideRail（一份层级逻辑）', /MobileMembersDrawer[\s\S]*<SideRail inSheet \/>/.test(app), '');
ok('★ 收起时右栏整列和分隔条一起消失', /rightGone/.test(app) && /rightResizerGone/.test(app), '');
ok('★ 预览/记忆正文是独立文件（外壳不掺内容逻辑）', fs.existsSync(path.join(ROOT, 'apps/web/src/components/PreviewBody.tsx')) && fs.existsSync(path.join(ROOT, 'apps/web/src/components/MemoryBody.tsx')), '');
ok('★ 旧的 MemoryDrawer / FilePreview 已删除（不留空壳）', !fs.existsSync(path.join(ROOT, 'apps/web/src/components/MemoryDrawer.tsx')) && !fs.existsSync(path.join(ROOT, 'apps/web/src/components/FilePreview.tsx')), '');

const pass = results.filter((r) => r.pass).length;
console.log(`\n右侧栏：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
  process.exit(1);
}
