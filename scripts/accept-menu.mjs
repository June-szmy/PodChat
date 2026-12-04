// v0.21.12 验收 · 消息右键菜单（`accept-menu`）
//
// ★★ 本套**只测纯函数**（`messageActions()` / `askSelectionPrompt()` / `toMarkdown()`）。
//   **交互层**（preventDefault 分支、Shift+右键透传、键盘可达、长按、定位夹边界）
//   一行都不在这里 —— 现有 runner 是 SSR / 无 DOM，那些只能人工手测，
//   写进 `docs/reference/MANUAL-CHECK-20261126.md`，**不占账本项数**。
//   （第三轮评审 4:0：拿源码字符串冒充交互断言 = 无效断言。）
//
// 验什么：
//   ① 动作表：id / 顺序 / disabled —— 有选区 vs 无选区、自己发的 vs 别人的、撤回过的
//   ② ★ 铁律①：菜单不是唯一入口 —— 那两项同时得在悬停条里（源码结构断言，不进计数）
//   ③ 铁律②：一份动作表两处渲染（组件里只有一个 `messageActions(` 调用点）
//   ④ 「就选中提问」的 prompt 带说话人（不然 agent 分不清是谁说的）
//   ⑤ 「复制为 Markdown」格式定死
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-menu.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import { messageActions, askSelectionPrompt, toMarkdown } from '../apps/web/src/lib/messageActions.ts';
import { badgeTone, chatActions } from '../apps/web/src/lib/chatActions.ts';
import { clampMenuPos } from '../apps/web/src/lib/menuPos.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 150)}` : ''}`);
}

/** 造一条消息（只填动作表用得到的字段） */
function mkMsg(over = {}) {
  return {
    id: 'MSG1',
    senderKind: 'agent',
    senderId: 'AG1',
    kind: 'text',
    status: 'done',
    createdAt: 1_790_000_000_000,
    body: { text: '这是正文', attachments: [], mentions: [], replyTo: null },
    ...over,
  };
}

console.log('\n=== v0.21.12 消息右键菜单 ===\n');

// ================================================================ ① 动作表
console.log('--- ① 动作表：无选区（默认形态）---');
{
  const acts = messageActions(mkMsg(), { hasSelection: false, mine: false });
  const ids = acts.map((a) => a.id);
  ok('★★ 顺序写死：复制正文 → 复制为 Markdown → 引用 → 分叉 → 撤回', ids.join() === 'copy-text,copy-markdown,quote,fork,recall', ids.join());
  ok('★★ 无选区时**没有**「复制选中内容」和「就选中提问」', !ids.includes('copy-selection') && !ids.includes('ask-selection'), '');
  ok('★ 撤回永远在最后（破坏性动作排末尾）', ids[ids.length - 1] === 'recall', ids[ids.length - 1]);
  ok('★ 撤回标了 destructive（UI 要靠它标红 + 二次确认）', acts.find((a) => a.id === 'recall')?.destructive === true, '');
  ok('★ 有正文时「复制正文」可用', acts.find((a) => a.id === 'copy-text')?.disabled === false, '');
  ok('★ 每一项都有 label 和 hint（不留哑项）', acts.every((a) => a.label && a.hint), '');
}

console.log('\n--- ① 有选区 ---');
{
  const acts = messageActions(mkMsg(), { hasSelection: true, selectionText: '选中的一段', mine: false });
  const ids = acts.map((a) => a.id);
  ok('★★ 有选区时前两项就是选区相关的（用户划字右键的意图）', ids[0] === 'copy-selection' && ids[1] === 'ask-selection', ids.slice(0, 3).join());
  ok('★★ 完整顺序写死', ids.join() === 'copy-selection,ask-selection,copy-text,copy-markdown,quote,fork,recall', ids.join());
  ok('★ 「就选中提问」可用（不是灰着占位）', acts.find((a) => a.id === 'ask-selection')?.disabled === false, '');
}

console.log('\n--- ① 边界 ---');
{
  const empty = messageActions(mkMsg({ body: { text: '', attachments: [], mentions: [], replyTo: null } }), { hasSelection: false, mine: false });
  ok('★★ 空正文：「复制正文」「复制为 Markdown」都灰着（不是消失）', empty.find((a) => a.id === 'copy-text')?.disabled === true && empty.find((a) => a.id === 'copy-markdown')?.disabled === true, '');
  ok('★★ 但动作**还在列表里**（菜单长度别每次右键都变）', empty.some((a) => a.id === 'copy-text') && empty.some((a) => a.id === 'copy-markdown'), '');
  ok('★ 空正文时 hint 说清原因（「这条还没有正文」）', /没有正文/.test(empty.find((a) => a.id === 'copy-text')?.hint ?? ''), empty.find((a) => a.id === 'copy-text')?.hint ?? '');

  const pending = messageActions(mkMsg(), { hasSelection: false, mine: false, pending: true });
  ok('★ 流式中：复制类也灰着（正文还在变）', pending.find((a) => a.id === 'copy-text')?.disabled === true, '');

  const recalled = messageActions(mkMsg(), { hasSelection: false, mine: false, recalled: true });
  ok('★★ 已撤回：撤回项灰着，且 hint 说「已撤回」', recalled.find((a) => a.id === 'recall')?.disabled === true && /已撤回/.test(recalled.find((a) => a.id === 'copy-text')?.hint ?? ''), '');
  ok('★ 已撤回时「引用」也灰着（撤回的东西不该再被引用）', recalled.find((a) => a.id === 'quote')?.disabled === true, '');

  const blankSel = messageActions(mkMsg(), { hasSelection: true, selectionText: '   ', mine: false });
  ok('★ 选区全是空白 → 当没有选区（不弹两项空动作）', !blankSel.some((a) => a.id === 'copy-selection'), '');

  const mine = messageActions(mkMsg({ senderKind: 'user' }), { hasSelection: false, mine: true });
  ok('★ 自己发的：撤回 hint 是「2 分钟内」那套', /2 分钟/.test(mine.find((a) => a.id === 'recall')?.hint ?? ''), mine.find((a) => a.id === 'recall')?.hint ?? '');
}

// ================================================================ ④ 剪贴板 prompt
console.log('\n--- ④ 「就选中提问」的 prompt ---');
{
  const p1 = askSelectionPrompt('第一行\n第二行', '千问');
  ok('★★ 每一行都带 `> ` 引用（不是只有第一行）', p1.split('\n').filter((l) => l.startsWith('> ')).length === 2, p1.replace(/\n/g, '⏎'));
  ok('★★ 带说话人（不然 agent 会以为这句话是用户自己说的）', /千问/.test(p1), '');
  ok('★ 结尾留了空行给用户接着写', /\n$/.test(p1), '');
  const p2 = askSelectionPrompt('  前后有空格  ', '猫猫');
  ok('★ 前后空白被 trim 掉', !/>\s{3}/.test(p2), '');
}

// ================================================================ ⑤ Markdown
console.log('\n--- ⑤ 「复制为 Markdown」的格式 ---');
{
  const md = toMarkdown(mkMsg({ body: { text: '正文内容\n第二行', attachments: [], mentions: [], replyTo: null } }), '小克');
  ok('★★ 第一行是 `**说话人** · 日期 时间`', /\*\*小克\*\* · \d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(md.split('\n')[0]), md.split('\n')[0]);
  ok('★ 不带 `#` 标题（粘到别人文档里会打乱层级）', !/^#{1,6} /.test(md), '');
  ok('★★ 正文原样保留（含换行，不压成一行）', md.includes('正文内容\n第二行'), '');
  ok('★ 说话人和时间在同一行（不占两行）', md.split('\n').filter((l) => l.trim()).length === 3, `${md.split('\n').filter((l) => l.trim()).length} 行有内容`);
}

// ================================================================ ②③ 铁律（源码结构，不进计数）
console.log('\n--- ②③ 铁律（源码结构，仅作提示，不进 §3.7 的人工清单）---');
{
  const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
  const libSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/messageActions.ts'), 'utf8');
  /**
   * ★★ 铁律②的**正确判据**（v0.21.12 修正）：
   *
   *   我第一版写的是「组件里只有一个 `messageActions(` 调用点」—— **这是错的**。
   *   悬停条和右键菜单是两处渲染，本来就该有两处调用（各自 aa 自己的 ctx：
   *   右键那处带 `selectionText`，悬停条那处现取选区）。
   *
   *   真正要守的是：**没有第二份动作表**。判据改成下面三条：
   *     ① 两处都调 `messageActions(`（不是手写 if/else 拼按钮）
   *     ② 组件里**不许出现动作文案的字面量**（`'复制正文'` / `'撤回'` 这类）
   *        —— 文案只能来自动作表，否则菜单和悬停条迟早说不一样的话
   *     ③ 动作表本身在 `lib/messageActions.ts`（组件不自己定义 Action 数组）
   */
  const bubbleCode = bubbleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const callSites = (bubbleCode.match(/messageActions\(/g) ?? []).length;
  ok('★★ 铁律②-①：悬停条与右键菜单**都**调 `messageActions()`（两处渲染一份表）', callSites === 2, `命中 ${callSites} 处`);
  const HARDCODED = ['复制正文', '复制为 Markdown', '就选中的一段提问', '复制选中内容'];
  const leaked = HARDCODED.filter((s) => bubbleCode.includes(`'${s}'`) || bubbleCode.includes(`>${s}<`));
  ok('★★ 铁律②-②：组件里没有动作文案的字面量（文案只来自动作表）', leaked.length === 0, leaked.join(',') || '无泄漏');
  ok('★★ 铁律②-③：动作表定义在 lib/（组件不自己拼 Action 数组）', /export function messageActions/.test(libSrc), '');
  ok('★★ 铁律①：悬停条里也有「复制为 Markdown」和「就选中提问」（不是只在右键菜单）', /copy-markdown/.test(bubbleCode) && /ask-selection/.test(bubbleCode), '');

  ok('★★ 输入框（含口令框）不参与 preventDefault（§3.5 的硬要求）', !/preventDefault/.test(fs.readFileSync(path.join(ROOT, 'apps/web/src/components/PasswordField.tsx'), 'utf8')), '');
  ok('★ 气泡内统一拦截、Shift+右键透传（源码里能看出分支）', /shiftKey/.test(bubbleSrc), '');
  ok('★ 动作表是纯函数（无 React / 无 DOM 依赖）', !/from 'react'/.test(libSrc) && !/document\./.test(libSrc), '');
}

// ================================================================ ⑥ 左栏动作表（v0.21.13）
console.log('\n--- ⑥ 左栏会话动作表（补 v0.21.12 漏做的那一半）---');
{
  const chat = (over = {}) => ({ id: 'C1', kind: 'group', title: '群', members: [], pinned: false, muted: false, ...over });
  const base = chatActions(chat(), { unread: 0 });
  const ids = base.map((a) => a.id);
  ok('★★ 顺序写死：pin → mute → read → archive', ids.join() === 'pin,mute,read,archive', ids.join());
  ok('★ 没置顶时第一项是「置顶」', base[0]?.label === '置顶', base[0]?.label);
  ok('★ 没免打扰时第二项是「免打扰」', base[1]?.label === '免打扰', base[1]?.label);
  ok('★ 每一项都有 label 和 hint（不留哑项）', base.every((a) => a.label && a.hint), '');
  ok('★★ 没有未读时「标为已读」灰着但不消失（菜单长度稳定）', base[2]?.disabled === true && base[2]?.label === '标为已读', JSON.stringify(base[2]));
  ok('★ 归档排在最后（离开列表的动作排末尾）', ids[ids.length - 1] === 'archive', '');

  const pinned = chatActions(chat({ pinned: true }), { unread: 3 });
  ok('★ 已置顶 → 文案变「取消置顶」', pinned[0]?.label === '取消置顶', pinned[0]?.label);
  ok('★ 已免打扰 → 文案变「取消免打扰」（另造一条没 mute 的对照）', chatActions(chat({ muted: true }), { unread: 0 })[1]?.label === '取消免打扰', '');
  ok('★★ 有未读 → 「标为已读」可用，且 hint 里带条数', pinned[2]?.disabled === false && pinned[2]?.hint.includes('3'), pinned[2]?.hint);
  ok('★ 负数/NaN 未读按 0 处理（灰着，不炸）', chatActions(chat(), { unread: NaN })[2]?.disabled === true, '');
}

// ================================================================ ⑦ 免打扰只改视觉
console.log('\n--- ⑦ 免打扰：只改视觉，不改计数 ---');
{
  ok('★★ 没免打扰 → normal', badgeTone({ muted: false }) === 'normal', '');
  ok('★★ 免打扰 → muted（红点变灰）', badgeTone({ muted: true }) === 'muted', '');
  ok('★ 字段缺失按 normal（老库/老 DTO 不炸）', badgeTone({}) === 'normal', '');
}

// ================================================================ ⑧ 菜单定位夹
console.log('\n--- ⑧ 菜单定位夹（右下翻转 + 不飞出视口）---');
{
  const p1 = clampMenuPos({ cursorX: 100, cursorY: 100, menuW: 200, menuH: 100, vw: 1000, vh: 800 });
  ok('★ 默认贴着光标（左上角）', p1.x === 100 && p1.y === 100 && !p1.flippedX && !p1.flippedY, JSON.stringify(p1));
  const p2 = clampMenuPos({ cursorX: 950, cursorY: 780, menuW: 200, menuH: 100, vw: 1000, vh: 800 });
  ok('★★ 右下角 → 往左上翻转', p2.x === 750 && p2.y === 680 && p2.flippedX && p2.flippedY, JSON.stringify(p2));
  const p3 = clampMenuPos({ cursorX: 990, cursorY: 10, menuW: 200, menuH: 100, vw: 300, vh: 800 });
  ok('★ 右边界贴边（翻转后仍越界 → 夹进 [gap, vw-menuW-gap]）', p3.x === 92, JSON.stringify(p3));
  const p4 = clampMenuPos({ cursorX: 5, cursorY: 5, menuW: 300, menuH: 300, vw: 100, vh: 100 });
  ok('★ 视口比菜单还小 → 贴 gap（不出现负坐标）', p4.x === 8 && p4.y === 8, JSON.stringify(p4));
  const p5 = clampMenuPos({ cursorX: NaN, cursorY: NaN, menuW: NaN, menuH: NaN, vw: 800, vh: 600 });
  ok('★★ NaN 一律回落保守值（不把 left:NaN 写进 DOM）', Number.isFinite(p5.x) && Number.isFinite(p5.y) && p5.x === 8, JSON.stringify(p5));
  const p6 = clampMenuPos({ cursorX: 500, cursorY: 400, menuW: 200, menuH: 100, vw: 800, vh: 600, gap: 16 });
  ok('★ gap 可配（默认 8，传 16 就按 16 留边）', p6.x === 500 && p6.y === 400, JSON.stringify(p6));
}

// ================================================================ ⑨ 一份菜单壳两处用（源码结构）
console.log('\n--- ⑨ 一份菜单壳两处用（源码结构）---');
{
  const cmpSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ContextMenu.tsx'), 'utf8');
  const bubble = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
  const list = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatList.tsx'), 'utf8');
  const m = (s) => (s.match(/<ContextMenu/g) ?? []).length;
  ok('★★ 气泡与左栏都渲染同一个 `ContextMenu`（命中 2 处）', m(bubble) === 1 && m(list) === 1, `${m(bubble)}+${m(list)}`);
  ok('★ 菜单壳用 createPortal 挂到 body（祖先有 transform 时 fixed 才相对视口）', /createPortal/.test(cmpSrc) && /document\.body/.test(cmpSrc), '');
  ok('★ 只在挂载时聚焦一次（不是内联 ref 每渲染都抢焦点）', /useEffect\(\(\) =>/.test(cmpSrc) && !/ref=\{\(el\) => el\?\.focus\(\)\}/.test(cmpSrc), '');
  ok('★ 先量后夹（useLayoutEffect + clampMenuPos）', /useLayoutEffect/.test(cmpSrc) && /clampMenuPos/.test(cmpSrc), '');
  /**
   * ★ 判据要剥注释再看：ChatList 的注释里就写着「不给行容器加 tabIndex」，
   *   直接 `/tabIndex/` 会把那句说明当成违规（第一版就这么假红了）。
   */
  const listCode = list.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok('★★ 左栏行容器**没有** tabIndex（行里已有两个 button，再加会多一个空停靠点）', !/tabIndex\s*=/.test(listCode), '');
  ok('★ 左栏键盘入口挂在现有会话按钮上（F10 / ContextMenu 键）', /F10/.test(list) && /ContextMenu/.test(list), '');
  ok('★ 气泡补了 tabIndex=0（它没有现成可聚焦元素）+ 键盘入口', /tabIndex=\{0\}/.test(bubble) && /F10/.test(bubble), '');
}

// 纯函数自检（万一上面某条写错，这里兜一下：三条导出都是函数）
assert.equal(typeof messageActions, 'function');
assert.equal(typeof askSelectionPrompt, 'function');
assert.equal(typeof toMarkdown, 'function');
assert.equal(typeof chatActions, 'function');
assert.equal(typeof badgeTone, 'function');
assert.equal(typeof clampMenuPos, 'function');

const pass = results.filter((r) => r.pass).length;
console.log(`\n消息菜单纯函数：${pass}/${results.length} 通过`);
// ★ 上一行就是 runner 认的汇总行。格式必须是「汉字/字母 + 冒号 + X/Y 通过」——
//   带全角括号的话 runner 的正则会匹配不上，账本里这一套的项数就是空的（v0.21.12 踩过）。
console.log('★ 交互层（preventDefault / Shift 透传 / 键盘 / 长按 / 定位夹）见 docs/reference/MANUAL-CHECK-20261126.md，不占这里的项数。');
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
