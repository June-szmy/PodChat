// v0.21.8 验收 · 界面布局这一轮（列宽 / 表格 / 设置面板 / 归档文件夹 / 工具轮数上限）
//
// 起因（六月 2026-11-24 连报七条）：
//   ① 设置页偏小 ② Agent 页高档和省电档不在同一边 ③ 数据页「刷新 / 更早的」被压成两行
//   ④ 审计表 grep 的 pattern 撑满操作列 ⑤ 文件审计每列能拉 ⑥ 共享区列表每列能拉 + 10 行滚动
//   ⑦ 「···」是个死按钮（没有 onClick）⑧ 归档文件夹里只有作废会话（真归档的 12 段一条没列）
//   还有 ⑨ 工具轮数：设置范围卡在 2~8，和文案「没有硬上限」自相矛盾
//
// 验什么：
//   · 列宽纯函数：夹边界 / 只动相邻两列（总宽不变）/ 弹性列不吃拖拽 / 长度对不上回默认 / 坏 JSON 不炸
//   · 组件接线：审计表和共享区都用了 DataTable、共享区限 10 行
//   · 设置面板：可最大化 / 可拖 / 默认尺寸变大 / 尺寸持久化
//   · Agent 页：高档和省电档在同一层两栏里（顺序断言，不是「有没有这个词」）
//   · 归档文件夹：**同时列 chats 和 sessions**（这一条是六月报的第八条）
//   · 「···」：有 onClick 且接了会话编辑 + 归档
//   · 工具轮数：范围 64 + 天花板 64
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-ui-layout.mjs
//
// Created by Zhili
// Executive Produced by June
import { assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};

console.log('\n=== v0.21.8 验收：界面布局（列宽 / 表格 / 面板 / 归档 / 轮数）===\n');

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ---------------------------------------------------------------- ① 列宽纯函数
console.log('--- ① 列宽纯函数（可拖的基础）---');

// localStorage 替身（colresize 的持久化部分要用）
const mem = new Map();
globalThis.localStorage = {
  get length() {
    return mem.size;
  },
  key: (i) => [...mem.keys()][i] ?? null,
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
  clear: () => mem.clear(),
};

const R = await import('../apps/web/src/lib/colresize.ts');

const specs = [
  { key: 'a', label: 'A', width: 100 },
  { key: 'b', label: 'B', width: 200 },
  { key: 'c', label: 'C', width: 300, flex: true },
  { key: 'd', label: 'D', width: 80 },
];

ok('★ 默认宽度按规格取（弹性列也给个原值占位）', JSON.stringify(R.defaultWidths(specs)) === JSON.stringify([100, 200, 300, 80]), JSON.stringify(R.defaultWidths(specs)));
ok('★ 夹边界：太小 → min，太大 → max', R.clampWidth(5, specs[0]) === R.MIN_COL && R.clampWidth(99999, specs[0]) === R.MAX_COL, `${R.clampWidth(5, specs[0])} / ${R.clampWidth(99999, specs[0])}`);
ok('★ 非数字回落默认宽度（拖拽中途崩了也不会变成 NaN 列）', R.clampWidth(NaN, specs[0]) === 100 && R.clampWidth(Infinity, specs[0]) === 100, `${R.clampWidth(NaN, specs[0])} / ${R.clampWidth(Infinity, specs[0])}`);

// ★★ 核心：只动相邻两列，总宽不变
const w0 = [100, 200, 300, 80];
const moved = R.applyDelta(w0, specs, 1, 40); // 拖 a | b 之间那条，右移 40
ok('★★ 拖分隔条：左边加、右边减（总宽不变）', moved[0] === 140 && moved[1] === 160 && moved[0] + moved[1] === 300, JSON.stringify(moved));
ok('★ 其它列一格没动', moved[2] === 300 && moved[3] === 80, JSON.stringify(moved));
ok('★ 撞 min 时另一边也停（否则总宽会漂）', (() => {
  const r = R.applyDelta([R.MIN_COL, 200, 300, 80], specs, 1, -100);
  return r[0] === R.MIN_COL && r[1] === 200;
})(), '');
ok('★ 原数组不会被改（纯函数）', JSON.stringify(w0) === JSON.stringify([100, 200, 300, 80]), JSON.stringify(w0));

// 弹性列不参与：它右边那条分隔条只改固定列
const flexRight = R.applyDelta([100, 200, 300, 80], specs, 2, 50);
ok('★★ 弹性列左边那条分隔条：只改左列，弹性列不动', flexRight[1] === 250 && flexRight[2] === 300, JSON.stringify(flexRight));
/**
 * ★ 方向要弄清楚（第一版这条断言自己写反了）：
 *   分隔条夹在「左列 = c（弹性）」和「右列 = d（固定）」之间。
 *   往右拖 30px，弹性列本来就吃剩余宽度、不受控，所以能动的只有 d，而 d 是**变窄** 30。
 *   ★ 断言写的是「分隔条往右 → 右列变窄」，不是「右列变宽」—— 反过来读会把正确的实现判红。
 */
const flexLeft = R.applyDelta([100, 200, 300, 80], specs, 3, 30);
ok('★★ 弹性列右边那条分隔条：只改右列（往右拖 → 右列变窄，弹性列不动）', flexLeft[3] === 50 && flexLeft[2] === 300, JSON.stringify(flexLeft));

// grid 模板
const tpl = R.gridTemplate([100, 200, 300, 80], specs);
ok('★★ 生成 grid 模板：固定列给 px、弹性列给 minmax(0,1fr)', tpl === '100px 200px minmax(0, 1fr) 80px', tpl);

// 持久化
mem.clear();
R.saveWidths('t1', [140, 160, 300, 80]);
ok('★ 存了能读回来', JSON.stringify(R.loadWidths('t1', specs)) === JSON.stringify([140, 160, 300, 80]), JSON.stringify(R.loadWidths('t1', specs)));
ok('★★ 列数变了 → 整份回默认（否则标签和宽度会错位，看着只是「有点怪」）', JSON.stringify(R.parseWidths('[1,2,3]', specs)) === 'null', '');
ok('★★ 坏 JSON / 负数 → 当没有，不抛', R.parseWidths('{坏', specs) === null && R.parseWidths('[100,-5,300,80]', specs) === null, '');
ok('★ resetWidths 清掉缓存', (() => {
  R.resetWidths('t1');
  return R.loadWidths('t1', specs)[0] === 100;
})(), '');
ok('★ 只有 1 列时没有分隔条', R.showResizer([specs[0]], 0) === false, '');

// ---------------------------------------------------------------- ② 表格接线
console.log('\n--- ② 审计表 / 共享区列表都换成可拖列宽 ---');
const dataTabSrc = settingsTabs();
const sharedSrc = read('apps/web/src/components/SharedTab.tsx');
const tableSrc = read('apps/web/src/components/DataTable.tsx');

ok('★★ 审计表用 DataTable（不再是裸 <table>）', dataTabSrc.includes('<DataTable') && dataTabSrc.includes('storageKey="audit"'), '');
ok('★★ 审计表不再有 <table className={styles.auditTable}>', !dataTabSrc.includes('<table className={styles.auditTable}>'), '');
ok('★★ 共享区列表用 DataTable + 10 行上限', sharedSrc.includes('<DataTable') && sharedSrc.includes('maxRows={10}'), '');
ok('★ grep 的 pattern 截断到 40 字（全文进 title）', /pat\.slice\(0, 40\)/.test(dataTabSrc) && /title=\{`\/\$\{pat\}\/`\}/.test(dataTabSrc), '');
ok('★★ 每张表都只有一列弹性（全固定的话窗口变宽右边会留白）', (() => {
  // ★ v0.21.9：成本页四张表共用 DIM_COLS，所以按「每个列定义数组」分别数，
  //   不能再对整个文件的总数 —— 那样加一张表就假红。
  const specBlocks = [...dataTabSrc.matchAll(/const\s+([A-Z_]+):\s*ColSpec\[\]\s*=\s*\[([\s\S]*?)\n\];/g)];
  const perSpec = specBlocks.every(([, , body]) => (body.match(/flex:\s*true/g) ?? []).length === 1);
  const sharedFlex = (sharedSrc.match(/flex: true/g) ?? []).length;
  return specBlocks.length >= 2 && perSpec && sharedFlex === 1;
})(), '');
ok('★ DataTable 的分隔条只出现在列之间（N 列 N-1 条，别让 grid 多出一列）', /i < specs\.length - 1/.test(tableSrc), '');
ok('★ 双击复位（resetWidths）', tableSrc.includes('onDoubleClick={reset}'), '');
ok('★★ 拖拽是全局 mousemove/mouseup（在列外面松手也不会卡住）', tableSrc.includes("window.addEventListener('mousemove'") && tableSrc.includes("window.addEventListener('mouseup'"), '');

// ---------------------------------------------------------------- ③ 设置面板
console.log('\n--- ③ 设置面板：变大 / 可拖 / 可最大化 ---');
const css = read('apps/web/src/components/Settings.module.css');
ok('★★ 默认尺寸放大了（880×680 → 1120×820）', /width: min\(1120px, 94vw\)/.test(css) && /height: min\(820px, 90vh\)/.test(css), '');
ok('★★ 有最大化按钮（⛶ / ❐ 切换）', dataTabSrc.includes("'⛶'") && dataTabSrc.includes("'❐'"), '');
ok('★★ 有右下角拖大小的把手', css.includes('.sizeGrip') && dataTabSrc.includes('styles.sizeGrip'), '');
ok('★ 尺寸存 localStorage，刷新还在', dataTabSrc.includes("podchat.settings.size") && /localStorage\.setItem\(SETTINGS_SIZE_KEY/.test(dataTabSrc), '');
ok('★ 双击把手复位', /onDoubleClick=\{\(\) => \{\s*setSize\(null\)/.test(dataTabSrc), '');
ok('★★ 拖的尺寸夹在 [最小, 视口]（不夹会拖到 200 宽把标签挤成竖排）', dataTabSrc.includes('SETTINGS_MIN_W') && dataTabSrc.includes('window.innerWidth - 32'), '');
ok('★ 最大化时不受存下来的尺寸影响', /maxed\s*\?\s*\{[\s\S]{0,120}width:\s*'calc\(100vw - 16px\)'/.test(dataTabSrc), '');

// ---------------------------------------------------------------- ④ Agent 页两栏
console.log('\n--- ④ Agent 页：高档 / 省电档两栏成对 ---');
ok('★★ 用 modelGrid 两栏包住', dataTabSrc.includes('styles.modelGrid') && css.includes('.modelGrid'), '');
ok('★ 窄屏叠成一列（990px 断点）', /@media \(max-width: 980px\)[\s\S]{0,120}\.modelGrid/.test(css), '');
const mainIdx = dataTabSrc.indexOf('高档（主档）');
const altIdx = dataTabSrc.indexOf('省电档 <span className={styles.hint}>（房间切');
const sharedIdx = dataTabSrc.indexOf('<div className={styles.row3}>');
ok('★★ 高档在前、省电档在后、共用项（温度等）在两栏下面', mainIdx > 0 && altIdx > mainIdx && sharedIdx > altIdx, `main=${mainIdx} alt=${altIdx} shared=${sharedIdx}`);
ok('★★ 主档的「视觉」和「思考等级」都在高档那一栏里（以前被省电三项隔开）', (() => {
  const mainEnd = altIdx;
  const seg = dataTabSrc.slice(mainIdx, mainEnd);
  return seg.includes('视觉（能不能直接看图）') && seg.includes('思考等级');
})(), '');
ok('★★ 省电档的「模型 / 思考 / 视觉」都在省电那一栏里', (() => {
  const seg = dataTabSrc.slice(altIdx, sharedIdx);
  return seg.includes('省电模型') && seg.includes('省电档思考') && seg.includes('省电档视觉');
})(), '');

// ---------------------------------------------------------------- ⑤ 会话页两栏
console.log('\n--- ⑤ 会话页：私聊 / 群聊两栏 ---');
ok('★★ 现有会话分成私聊 / 群聊两栏', dataTabSrc.includes('styles.chatColumns') && /私聊（\{dms\.length\}）/.test(dataTabSrc) && /群聊（\{groups\.length\}）/.test(dataTabSrc), '');
ok('★ 空组也有话说（不画一个空标题）', /还没有私聊/.test(dataTabSrc) && /还没有群聊/.test(dataTabSrc), '');

// ---------------------------------------------------------------- ⑥ 归档文件夹
console.log('\n--- ⑥ 归档文件夹：chats 和 sessions 都要列 ---');
const chatListSrc = read('apps/web/src/components/ChatList.tsx');
ok('★★ 除了 chats(archived=1)，还拉各 chat 的 sessions 并筛 status=archived', chatListSrc.includes('api.chats(true)') && /s\.status === 'archived'/.test(chatListSrc), '');
ok('★★ 两块分开列（整条会话 / 会话段），各带条数', /已归档的会话（\{archived\.length\}）/.test(chatListSrc) && /已归档的会话段（\{archivedSessions\.length\}）/.test(chatListSrc), '');
ok('★★ 段那块说清「消息还在时间线上」（不让人以为要「恢复」）', chatListSrc.includes('消息还在时间线上'), '');
ok('★ 段的列表有上限（只列最近 40 段，否则几百段会把弹窗撑爆）', /archivedSessions\.slice\(0, 40\)/.test(chatListSrc), '');
ok('★ ❗api.sessions() 返回的是数组不是 {sessions}（写错过一次）', /for \(const s of r \?\? \[\]\)/.test(chatListSrc), '');

// ---------------------------------------------------------------- ⑦ 「···」不再是死按钮
console.log('\n--- ⑦ 「···」：从死按钮变成会话菜单 ---');
const chatViewSrc = read('apps/web/src/components/ChatView.tsx');
ok('★★ 「···」有 onClick（以前完全没有）', /onClick=\{\(\) => setMoreOpen\(\(v\) => !v\)\}/.test(chatViewSrc), '');
ok('★★ 菜单里有「改名字 / 头像 / 成员」', chatViewSrc.includes('改名字 / 头像 / 成员'), '');
ok('★★ 菜单里有「归档这个会话」', chatViewSrc.includes('归档这个会话'), '');
ok('★★ 复用设置页的 ChatEditPanel（不抄第二份，否则两处会漂）', chatViewSrc.includes("import { ChatEditPanel } from './Settings.tsx'") && /<ChatEditPanel\b/.test(chatViewSrc), '');
ok('★ 点外面能关掉菜单（透明遮罩）', /position: 'fixed', inset: 0, zIndex: 40/.test(chatViewSrc), '');

// ---------------------------------------------------------------- ⑧ 工具轮数
console.log('\n--- ⑧ 工具轮数：范围 64 + 天花板 64 ---');
const budgets = await import('../apps/server/src/core/budgets.ts');
ok('★★ 设置范围放宽到 64', budgets.BUDGET_RANGES.toolRounds.max === 64, `max=${budgets.BUDGET_RANGES.toolRounds.max}`);
ok('★★ 运行时天花板 64（「不封顶」= 不在 8 那里悄悄截断）', budgets.TOOL_ROUND_CEILING === 64, '');
ok('★ 填 10 就跑 10，填 64 撞天花板不跑 96', budgets.roundsWithBonus(10, false) === 10 && budgets.roundsWithBonus(64, true) === 64, '');
ok('★★ 设置页文案和范围对得上（不再写「没有硬上限」却说 2~8）', /工具轮数可填 <strong>2~64<\/strong>/.test(dataTabSrc), '');

// ---------------------------------------------------------------- ⑨ v0.25 通知 X / 工具卡开关
console.log('\n--- ⑨ 通知 X（本机隐藏） / 工具卡「全部·仅失败」 ---');
const bubbleSrc2 = read('apps/web/src/components/MessageBubble.tsx');
const storeSrc2 = read('apps/web/src/lib/store.ts');
const cardSrc2 = read('apps/web/src/components/ToolCallCard.tsx');
ok('★ 故障卡有 X（empty_completion）', /hideNotice\(msg\.id\)/.test(bubbleSrc2), '');
ok('★ bad_args / truncated 通知也有 X', (bubbleSrc2.match(/hideNotice\(msg\.id\)/g) ?? []).length >= 3, '');
ok('★ 隐藏状态持久化到 localStorage（不是只藏到刷新）', /podchat\.hiddenNotices/.test(storeSrc2), '');
ok('★ 会话「···」菜单能恢复本会话已隐藏的提示', /restoreNotices\(messages\.map/.test(chatViewSrc), '');
ok('★★ 工具卡按调用项过滤（不是按卡一刀切）', /group\.items\.filter\(\(i\) => !i\.ok\)/.test(cardSrc2), '');
ok('★★ 仅失败模式全成功时整卡不渲染', /if \(items\.length === 0\) return null/.test(cardSrc2), '');
ok('★ 工具卡模式是纯视图偏好（toolCards）', /toolCards/.test(storeSrc2) && /toolCards/.test(read('apps/web/src/lib/types.ts')), '');
ok('★ 数据页有自动摘要全局开关', dataTabSrc.includes('summaryAuto') && dataTabSrc.includes('setSummaryAuto'), '');
ok('★ 单会话摘要三态（inherit/on/off）', dataTabSrc.includes('summary_mode') && dataTabSrc.includes("'inherit'"), '');
ok('★ 每个会话有「立即摘要」入口', dataTabSrc.includes('立即摘要') && dataTabSrc.includes('api.summarize'), '');
const settingsSrc3 = settingsTabs();
const apiSrc3 = read('apps/web/src/lib/api.ts');
ok('★ 群规则页有「这个群 / 全局默认」切换', settingsSrc3.includes('这个群') && settingsSrc3.includes('全局默认'), '');
ok('★ 每群可切跟随 / 独立配置', settingsSrc3.includes('rules_mode') && settingsSrc3.includes('改为独立配置'), '');
ok('★ 全局规则走 /api/rules/global', /saveGlobalRules/.test(apiSrc3) && /\/api\/rules\/global/.test(apiSrc3), '');

// ---------------------------------------------------------------- ⑩ 手机端会话段
console.log('\n--- ⑩ 手机端：同一个聊天里切会话段 ---');
const sessionBarSrc = read('apps/web/src/components/SessionBar.tsx');
ok('★ 手机「···」里有「会话段…」入口', chatViewSrc.includes('会话段…') && chatViewSrc.includes('sessionsOpen'), '');
ok('★ 抽屉里挂 inline SessionBar（不抄第二份列表）', /<SessionBar inline/.test(chatViewSrc), '');
ok('★ SessionBar 真支持 inline 形态', /inline\?: boolean/.test(sessionBarSrc) && /menuInline/.test(sessionBarSrc), '');
const chatViewCss = read('apps/web/src/components/ChatView.module.css');
ok('★ 抽屉挂 body（portal）不被 .main 裁掉', /createPortal\(/.test(chatViewSrc) && /document\.body/.test(chatViewSrc), '');
ok('★ 抽屉有明确高度（不是内容自适应只露一条）', /height:\s*min\(68dvh/.test(chatViewCss), '');

// ---------------------------------------------------------------- 收尾
const pass = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).map((r) => r.name);
if (failed.length) {
  console.log('\n未通过：');
  for (const n of failed) console.log(`  - ${n}`);
}
console.log(`\n界面布局：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
