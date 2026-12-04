// v0.18.0 验收 · 路径识别（纯函数，秒级）
//
// 这套是 v0.18 的「含金量地基」：识别错了，chip 要么点不开、要么点开是**另一个文件**。
// 所以阴性用例占一半，每条都对应设计稿 §3.1 的一条规则。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-filepaths.mjs
//
// Created by Zhili
// Executive Produced by June
import {
  findVirtualPaths,
  isVirtualPath,
  inlineCodePath,
  wrapVirtualPathsForMarkdown,
  MAX_CHIPS_PER_MESSAGE,
} from '../apps/web/src/lib/filepaths.ts';

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const pathsOf = (t) => findVirtualPaths(t).map((h) => h.path);

console.log('\n=== v0.18.0 验收：路径识别 ===\n');
console.log('--- ① 认得出来的（三个根 / 中文 / 嵌套）---');
ok('self/ 下的文件', pathsOf('看 self/a.md 这个').join() === 'self/a.md', '');
ok('shared/ 中文目录 + 嵌套', pathsOf('在 shared/agents/千问/x.md 里').join() === 'shared/agents/千问/x.md', '');
ok('extra/ 中文 + pdf', pathsOf('extra/资料/合同.pdf').join() === 'extra/资料/合同.pdf', '');
ok('下划线与连字符是文件名的一部分', pathsOf('self/my_notes/plan_v2-final.md').join() === 'self/my_notes/plan_v2-final.md', '');
ok('目录路径（以 / 结尾）→ kind=dir', (() => {
  const h = findVirtualPaths('shared/agents/')[0];
  return h?.path === 'shared/agents/' && h.kind === 'dir';
})(), '');
ok('★ 行内反引号整段是路径 → 认（且允许 :12 行号后缀）', inlineCodePath('self/a.md:12') === 'self/a.md' && inlineCodePath('shared/b.md:3-9') === 'shared/b.md', '');
ok('★ 加粗 **path** 也认（* 是合法左边界）', pathsOf('**self/a.md**').join() === 'self/a.md', '');
ok('全角括号包裹也认', pathsOf('（shared/a.md）').join() === 'shared/a.md', '');
ok('★ 中文紧贴：回退到最后一个扩展名', pathsOf('shared/a.md的内容').join() === 'shared/a.md', '');
ok('★ 英文句号结尾：回退且不把句号算进路径', pathsOf('见 shared/a.md.').join() === 'shared/a.md', '');
ok('★ report.md.bak 认整段（不会退成 report.md 指错文件）', pathsOf('shared/report.md.bak').join() === 'shared/report.md.bak', '');
ok('一条消息里多个路径都认', pathsOf('先看 self/a.md 再看 shared/b.md').join() === 'self/a.md,shared/b.md', '');

console.log('\n--- ② 认不出来的（宁缺毋滥）---');
const negs = [
  ['myself/a.md 不是 self 根', '我自己写的 myself/a.md', 'myself/a.md'],
  ['../self/a.md（相对路径前缀）', '../self/a.md', 'self/a.md'],
  ['URL 里的 /self/', 'https://example.com/self/a.md', 'self/a.md'],
  ['邮箱式前缀 a@self/', 'a@self/b.md', 'self/b.md'],
  ['self/other：两段但没扩展名', 'self/other', 'self/other'],
  ['shared/README：无扩展名不认（明说的取舍）', 'shared/README', 'shared/README'],
  ['self/ 只有根不算路径', 'self/', 'self/'],
  ['带空格的路径不认', 'self/a b.md', 'self/a b.md'],
  ['连字符开头的假根 self-evil/', 'self-evil/a.md', 'self-evil/a.md'],
];
for (const [name, text, want] of negs) {
  ok(`不认：${name}`, !pathsOf(text).includes(want), pathsOf(text).join(','));
}

console.log('\n--- ③ 上限 ---');
const many = Array.from({ length: 30 }, (_, i) => `self/f${i}.md`).join(' ');
ok(`★ 一条消息最多 ${MAX_CHIPS_PER_MESSAGE} 个 chip（防一条日志全长一样）`, findVirtualPaths(many).length === MAX_CHIPS_PER_MESSAGE, `${findVirtualPaths(many).length}`);

console.log('\n--- ④ 渲染前处理（围栏 / 行内代码 / 链接）---');
const wrappedInline = wrapVirtualPathsForMarkdown('看 `self/a.md` 这个');
ok('★ 行内代码里的路径 → chip 链接', wrappedInline.includes('[self/a.md](podchat-file:'), wrappedInline);
const wrappedPlain = wrapVirtualPathsForMarkdown('见 shared/a.md。');
ok('普通文本里的路径 → chip 链接', wrappedPlain.includes('[shared/a.md](podchat-file:'), wrappedPlain);
const fence = '```\nself/a.md\n```';
ok('★★ 围栏代码块里一律不动', wrapVirtualPathsForMarkdown(fence) === fence, '');
const cmd = '`cat shared/a.md`';
const wrappedCmd = wrapVirtualPathsForMarkdown(cmd);
ok('★ 行内代码是命令（cat …）就不认，保持代码', wrappedCmd === cmd, wrappedCmd);
const link = '看 [这个](shared/a.md) 文件';
const wrappedLink = wrapVirtualPathsForMarkdown(link);
ok('★ Markdown 链接目标不重复包（交给 a 组件变 chip）', wrappedLink === link, wrappedLink);
ok('isVirtualPath 认链接目标、否掉假路径', isVirtualPath('shared/a.md') && isVirtualPath('shared/agents/') && !isVirtualPath('self/other') && !isVirtualPath('../self/a.md'), '');
ok('行内代码里的中文路径也认', inlineCodePath('extra/资料/合同.pdf') === 'extra/资料/合同.pdf', '');

console.log('\n--- ⑤ 界面接线（源码断言）---');
const { readFileSync } = await import('node:fs');
const md = readFileSync('apps/web/src/components/Markdown.tsx', 'utf8');
const mb = readFileSync('apps/web/src/components/MessageBubble.tsx', 'utf8');
const chip = readFileSync('apps/web/src/components/FileChip.tsx', 'utf8');
/**
 * ★ v0.21.13：渲染主体搬进了 `MarkdownCore.tsx`，`podchat-file:` 的判据搬进了 `lib/md.ts`。
 *   这条断言的本意是「接线在」——所以要跟着搬家，而不是删掉（删掉就没人守这条线了）。
 */
const core = readFileSync('apps/web/src/components/MarkdownCore.tsx', 'utf8');
const mdlib = readFileSync('apps/web/src/lib/md.ts', 'utf8');
ok('★ Markdown 里接了 chip（podchat-file scheme + FileChip）', (mdlib.includes('podchat-file:') || core.includes('podchat-file:')) && md.includes('FileChip'), '');
ok('★★ 流式期间不渲染 chip（`chips={msg.status === \'done\'}`）', /chips=\{[^}]*status === 'done'/.test(mb), '');
ok('★ FileChip 点目录走抽屉、点文件走预览', chip.includes('focusFiles(') && chip.includes('openPreview('), '');

const pass = results.filter(Boolean).length;
console.log(`\n路径识别：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
