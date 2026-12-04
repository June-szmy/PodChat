// 综合页（成员 + 上下文）+ 手机下钻（v0.23.2）
//
// 六月的两条手机反馈 + 一个 bug：
//   · 私聊没有右侧抽屉入口、点「上下文」没反应、成员面板空一大片
//     → 「上下文和成员一页，上方成员、下方上下文，整块叫综合」，桌面也合并，上下文按需加载
//   · 从会话退回列表后，点同一个会话进不去（下钻只挂在 activeChatId 变化上）
//   · 追加要求：综合页里每一项都要可折叠（成员、上下文，以后还会有更多）
//
// 这一套盯：
//   A. 结构：页签改名、SideRail 用可折叠小节、App 没有 debugOpen 分支
//   B. 入口：openCombo 三态、私聊「综合 ›」、列表点击走统一入口
//   C. 下钻：同一个 id 也要进、退回要消费历史、popstate 关抽屉
//   D. 折叠与轮询：折叠即卸载、5 秒 + 后台不拉
//   E. 手机细节：档案卡层级、抽屉 dvh
//
// 用法：node scripts/accept-combo-panel.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const rail = read('apps/web/src/lib/rail.ts');
const sideRail = read('apps/web/src/components/SideRail.tsx');
const app = read('apps/web/src/App.tsx');
const chatView = read('apps/web/src/components/ChatView.tsx');
const chatList = read('apps/web/src/components/ChatList.tsx');
const debug = read('apps/web/src/components/DebugPanel.tsx');
const collapsible = read('apps/web/src/components/CollapsibleSection.tsx');
const appCss = read('apps/web/src/App.module.css');
const rpCss = read('apps/web/src/components/RightPanel.module.css');

console.log('\n=== 综合页 + 手机下钻（v0.23.2）===\n');
console.log('--- ① 结构 ---');

ok('★ RAIL_TABS 里 members 页签改名叫「综合」', /key: 'members', label: '综合'/.test(rail), '');
ok('仍然是三个页签（综合 / 文件 / 反思）', (rail.match(/key: '(members|files|reflect)'/g) ?? []).length === 3, '');
ok('★★ SideRail 的 members 分支同时渲染成员和上下文', /MemberPanel/.test(sideRail) && /ContextBody/.test(sideRail), '');
ok('★ ContextBody 在 SideRail 里只出现一次（不会重复挂载、不会跑两份轮询）', (sideRail.match(/<ContextBody/g) ?? []).length === 1, '');
ok('★★ App 里不再有 debugOpen（旧分支已删）', !app.includes('debugOpen'), '');
ok('★ 右栏恒为 RightPanel，并把「是否真的看得见」传下去', /<RightPanel visible=\{!isNarrow\(width\) && railOpen\} \/>/.test(app), '');
ok('DebugPanel 外壳已删（零调用点）', !/export function DebugPanel/.test(debug), '');

console.log('\n--- ② 入口 ---');
ok('★ openCombo 三态：没开→开、别的页→切页、已在综合→收起', /function openCombo\(\)[\s\S]{0,700}setRailOpen\(false\)/.test(app), '');
ok('★ openCombo 判「开抽屉」用的是 isNarrow（1080），不是 720', /function openCombo\(\)[\s\S]{0,200}isNarrow\(width\)/.test(app), '');
ok('顶栏动作改名「综合」并走 onOpenContext', /label: '综合'/.test(chatView) && chatView.includes('onOpenContext'), '');
ok('★★ 「综合」入口标 mobileOnly（桌面上有常驻侧栏，不该多一个重复按钮）', /label: '综合'[\s\S]{0,80}mobileOnly: true/.test(chatView), '');
ok('★★ 桌面头部那排会过滤掉 mobileOnly', /plainActions\.filter\(\(a\) => !a\.mobileOnly\)/.test(chatView), '');
ok('★ 侧栏开关标 desktopOnly（手机上右栏本来就隐藏）', /id: 'rail',[\s\S]{0,60}desktopOnly: true/.test(chatView), '');
ok('★★ 「···」菜单只在手机上折入会话动作（桌面那排就在旁边）', /compact \? plainActions\.filter\(\(a\) => !a\.desktopOnly\) : \[\]/.test(chatView), '');
ok('App 把 compact（<720）传下去', /compact=\{width < 720\}/.test(app), '');
ok('★ 私聊也有入口（「综合 ›」）', chatView.includes('综合 ›'), '');
ok('群聊「N 位成员 ›」还在', chatView.includes('位成员 ›'), '');
ok('★ 列表点击走 onOpenChat（不是直接 selectChat）', /onOpenChat \? onOpenChat\(chat\.id\) : void selectChat\(chat\.id\)/.test(chatList), '');
ok('App 把 openChatFromList 传给列表', app.includes('onOpenChat={openChatFromList}'), '');

console.log('\n--- ③ 下钻（那个「同一个会话进不去」的 bug）---');
ok('★★ openChatFromList 无条件进详情屏（不看 id 变没变）', /function openChatFromList\(id: string\)[\s\S]{0,200}setMobileChat\(true\)/.test(app), '');
ok('★ 历史条目有守卫（已在 chat 状态就不重复 push）', /openChatFromList[\s\S]{0,400}history\.state\?\.podchat !== 'chat'/.test(app), '');
ok('★ 退回列表会消费那条历史（不然系统返回键直接跳出页面）', /function backToList\(\)[\s\S]{0,300}history\.state\?\.podchat === 'chat'[\s\S]{0,80}history\.back\(\)/.test(app), '');
ok('★ 系统返回时顺手关掉抽屉（不然抽屉悬在列表页上）', /function onPop\(\)[\s\S]{0,160}setMembersOpen\(false\)/.test(app), '');

console.log('\n--- ④ 折叠 + 轮询 ---');
ok('★ 可折叠小节是通用组件（aria-expanded + 折叠时不渲染内容）', collapsible.includes('aria-expanded') && /\{open && /.test(collapsible), '');
ok('★ 折叠状态存 localStorage（按 section id，新增小节不用改结构）', collapsible.includes("'podchat.rail.sections'"), '');
ok('★ 默认展开（老用户升级上来看到的还是完整内容）', /openMap\[id\] !== false/.test(sideRail), '');
ok('★★ 不可见时不挂载：open={visible && isOpen(...)}', /open=\{visible && isOpen\('members'\)\}/.test(sideRail) && /open=\{visible && isOpen\('context'\)\}/.test(sideRail), '');
ok('★★ 上下文轮询降到 5 秒', /pollMs = 5000/.test(debug), '');
ok('★★ 页面在后台时不拉（visibilityState 守卫）', /visibilityState === 'hidden'/.test(debug) && /visibilitychange/.test(debug), '');
ok('切回来先渲染上次那份数据（不闪）', /const LAST: Map<string, DebugData>/.test(debug), '');

console.log('\n--- ⑤ 手机细节 ---');
ok('★ 档案卡在手机上压过抽屉（窄屏 z-index 160）', /@media \(max-width: 1080px\)[\s\S]{0,120}\.cardLayer \{[\s\S]{0,60}z-index: 160/.test(rpCss), '');
ok('★ 档案卡宽度不吃满屏（calc(100vw - 2rem)）', /width: min\(520px, calc\(100vw - 2rem\)\)/.test(rpCss), '');
ok('★ 抽屉高度用 dvh（iOS 地址栏收放不错位）', /height: 100dvh/.test(appCss), '');
ok('成员区限高，别把上下文顶出屏幕', /\.comboMembers \{[\s\S]{0,200}max-height: 40dvh/.test(read('apps/web/src/components/SideRail.module.css')), '');

// ---------------------------------------------------------------- 收尾
const passed = results.filter((x) => x.pass).length;
const total = results.length;
console.log(`\n综合页 + 手机下钻：${passed}/${total} 通过`);
if (passed !== total) {
  console.log('\n失败项：');
  for (const x of results.filter((y) => !y.pass)) console.log(` - ${x.name}`);
}
console.log('\n手测清单（不自动跑）：');
console.log('  1) 手机：私聊点「综合 ›」→ 抽屉里上成员下上下文，两节都能折');
console.log('  2) 手机：退出会话回列表，再点同一个会话 → 能进');
console.log('  3) 手机：抽屉里点成员 → 档案卡在抽屉上面，关抽屉卡也消失');
console.log('  4) 桌面：顶栏「综合」→ 右栏打开并切到综合；再点一次收起');
process.exit(passed === total ? 0 : 1);
