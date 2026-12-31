// 设置「界面」页 + 会话段列表整理（v0.23.3）
//
// 六月 2026-11-30：
//   · 电脑端「···」菜单和顶栏那排重复（→ 已在 accept-combo-panel 里盯）；
//   · 设置里「安全」塞着**左栏布局**、「会话」塞着**界面偏好** —— 单独做一页「界面」；
//   · 会话段列表要**倒序**、**最多显示 8 条**（多出来滚动）。
//
// 这一套盯三件事：
//   A. 「界面」页存在，三样东西搬过来、旧的两处不再有；
//   B. 搬家没改接口（`theme`/`dmAutoCard` 走 savePrefs，`chatLayout` 走 setChatLayout —— 两条路别合并）；
//   C. 会话段：倒序 + 8 条口径（`--row-h` 变量）+ 页签横滑。
//
// 用法：node scripts/accept-ui-tab.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const settings = settingsTabs();
const settingsCss = read('apps/web/src/components/Settings.module.css');
const sessionBar = read('apps/web/src/components/SessionBar.tsx');
const sessionCss = read('apps/web/src/components/SessionBar.module.css');
const store = read('apps/web/src/lib/store.ts');

/**
 * 组件切片：`SecurityTab` 到 `ChatsTab` 之间是安全页；`ChatsTab` 到 `UiTab` 之间是会话页；
 * `UiTab` 到 `RulesTab` 之间是新的界面页。
 * ★ 直接对整文件 `includes('左栏布局')` 是不行的 —— 那词还留在界面页里，测不出「搬走」。
 */
const chunks = new Map();
{
  // ★ v1.9.2：设置页拆成 components/settings/ 后，声明带 `export`（甚至 `export async function`）
  const starts = [...settings.matchAll(/^(?:export )?(?:async )?function (\w+)\(/gm)].map((m) => ({ name: m[1], at: m.index }));
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].at : settings.length;
    chunks.set(starts[i].name, settings.slice(starts[i].at, end));
  }
}
/** 断言前先剥注释：函数的文档注释会提到「界面偏好」这几个字，不剥就会误判成「还在会话页里」 */
const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');
const chatsTab = strip(chunks.get('ChatsTab') ?? '');
const uiTab = strip(chunks.get('UiTab') ?? '');
const securityTab = strip(chunks.get('SecurityTab') ?? '');
const profileAppearanceTab = read('apps/web/src/components/settings/ProfileAppearanceTab.tsx');
const settingsIndex = read('apps/web/src/components/settings/index.tsx');

console.log('\n=== 设置「个人与外观 / 界面」页 + 会话段列表（v0.23.3 / v1.22.8）===\n');
console.log('--- ① 页签 ---');
ok('★ 页签表里有「个人与外观」', /\['profile', '个人与外观'\]/.test(settingsIndex), '');
ok('Tab 联合类型包含 profile', /type Tab =[\s\S]*?'profile'/.test(settings), '');
ok('渲染分支有 ProfileAppearanceTab', /\{tab === 'profile' && <ProfileAppearanceTab \/>\}/.test(settingsIndex), '');
ok('ProfileAppearanceTab 同时挂载 ProfileTab 与 UiTab', /<ProfileTab\b/.test(profileAppearanceTab) && /<UiTab\b/.test(profileAppearanceTab), '');

console.log('\n--- ② 搬家 ---');
ok('★★ 安全页里不再有「左栏布局」', !securityTab.includes('左栏布局'), '');
ok('★★ 会话页里不再有「界面偏好」', !chatsTab.includes('界面偏好'), '');
ok('★ 界面页里有主题（theme）', uiTab.includes('prefs.theme'), '');
ok('★ 界面页里有分类方式（chatLayout）', uiTab.includes('chatLayout') && uiTab.includes('setChatLayout'), '');
ok('★ 界面页里有私聊自动弹卡（dmAutoCard）', uiTab.includes('dmAutoCard'), '');
ok('★ 界面页里有工具卡开关（toolCards）', uiTab.includes('toolCards'), '');
ok('★ 工具卡开关走 savePrefs（不是 localStorage 各写一份）', /savePrefs\(\{ toolCards/.test(uiTab), '');

console.log('\n--- ③ 搬家不改接口（两条保存路径别合并）---');
ok('★★ 主题/弹卡仍走 savePrefs', /savePrefs\(\{ theme/.test(uiTab) && /savePrefs\(\{ dmAutoCard/.test(uiTab), '');
ok('★★ 分类方式仍走 setChatLayout（不是 savePrefs）', /await setChatLayout\(mode\)/.test(uiTab) && !/savePrefs\(\{[^}]*chatLayout/.test(uiTab), '');
ok('store 里 setChatLayout 走 api.setChatLayout', /setChatLayout[\s\S]{0,160}api\.setChatLayout/.test(store), '');

console.log('\n--- ④ 会话段列表 ---');
ok('★★ 排序是倒序（最近的在最前）', /\.sort\(\(a, b\) => b\.started_at - a\.started_at\)/.test(sessionBar), '');
ok('★★ 菜单限高按「8 条 + 全部」算：max-height 用 9 × --row-h', /max-height: min\(calc\(9 \* var\(--row-h\)\), 70dvh\)/.test(sessionCss), '');
ok('★ 行高是变量（--row-h: 44px），手机端覆盖成 48px', /--row-h: 44px/.test(sessionCss) && /--row-h: 48px/.test(sessionCss), '');
ok('多出来的能滚（overflow-y: auto）', /\.menu \{[\s\S]{0,600}overflow-y: auto/.test(sessionCss), '');
ok('菜单在手机上不超出视口', /max-width: calc\(100vw - 24px\)/.test(sessionCss), '');

console.log('\n--- ⑤ 13 个页签横滑 ---');
ok('★★ 页签容器横滑、藏滚动条', /\.tabs \{[\s\S]{0,400}overflow-x: auto/.test(settingsCss) && /scrollbar-width: none/.test(settingsCss), '');
ok('★ 页签不被 flex 压扁（flex: none）', /\.tab \{[\s\S]{0,200}flex: none/.test(settingsCss), '');
ok('★ 点中的页签会滚进视口', /scrollIntoView\(\{ inline: 'center'/.test(settings), '');

const passed = results.filter((x) => x.pass).length;
const total = results.length;
console.log(`\n界面页 + 会话段：${passed}/${total} 通过`);
if (passed !== total) {
  console.log('\n失败项：');
  for (const x of results.filter((y) => !y.pass)) console.log(` - ${x.name}`);
}
console.log('\n手测清单（不自动跑）：');
console.log('  1) 设置 → 界面：主题、分类方式、私聊弹卡三样都在；「安全」「会话」里没有了');
console.log('  2) 切完三种偏好刷新页面，三处状态都还在（分类方式走的是另一条接口）');
console.log('  3) 会话段下拉：最近的段在最上面，超过 8 条能滚');
console.log('  4) 手机：13 个页签一行横滑，点最后一个会滚到中间');
process.exit(passed === total ? 0 : 1);
