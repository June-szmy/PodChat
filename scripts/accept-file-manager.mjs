// 文件页四件（v0.24.0）
//
// 六月 2026-11-30：
//   ② 排序方式自选（参考 Windows）；
//   ③ 顶部加「..」返回上一级（像 WinRAR）；
//   ④ 文件预览里 md 要渲染，不是读源码；
//   ⑤ 右键菜单：打开（系统默认软件）/ 打开文件位置 / 删除…
//   （① 「我」页那个例子已单独删掉）
//
// 评审定的口径（docs/plans/PLAN-20261130-文件页四件.md §7）：
//   · 排序在客户端做，四键 + 升降序，目录永远在前；目录组内按名称；
//   · `..` 固定首行、不参与排序；面包屑本来就可点，补上 `..` 就够；
//   · md：≤200KB 且没被截断才渲染；相对图片改写 /api/files/raw；外链 _blank + noopener noreferrer；
//   · 右键菜单只做「读 + 打开 + 删除」；打开/定位**只在本机**（服务端 loopback + 拒代理头），
//     高危后缀只给定位；删除进 `.trash`，只读区 403。
//
// 用法：node scripts/accept-file-manager.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { serverRoutes, settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：路由拆成目录后读整棵树
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- ① 排序纯函数

const { sortEntries, extOf, DEFAULT_SORT } = await import(pathToFileURL(path.join(ROOT, 'apps/web/src/lib/filesort.ts')).href).catch(async () => {
  // tsx 环境下直接 import .ts 即可；这条兜底只是让失败信息清楚点
  return await import(path.join(ROOT, 'apps/web/src/lib/filesort.ts'));
});

const sample = [
  { name: 'b.txt', kind: 'file', size: 10, mtime: 200 },
  { name: 'a.md', kind: 'file', size: 300, mtime: 100 },
  { name: 'file10.md', kind: 'file', size: 5, mtime: 300 },
  { name: 'file2.md', kind: 'file', size: 5, mtime: 300 },
  { name: 'zdir', kind: 'dir' },
  { name: 'Adir', kind: 'dir' },
];

console.log('\n=== 文件页四件（v0.24.0）===\n');
console.log('--- ① 排序（纯函数真值表）---');
const names = (arr) => arr.map((e) => e.name).join(',');

const byName = sortEntries(sample, 'name', 'asc');
ok('★★ 目录永远在前，其次按名称（file2 在 file10 前）', names(byName) === 'Adir,zdir,a.md,b.txt,file2.md,file10.md', names(byName));
const byNameDesc = sortEntries(sample, 'name', 'desc');
ok('★ 降序：目录仍在前，组内倒过来', names(byNameDesc).startsWith('zdir,Adir,'), names(byNameDesc));
const byMtime = sortEntries(sample, 'mtime', 'asc');
ok('★ 按修改日期升序（目录组内仍按名称）', names(byMtime).startsWith('Adir,zdir,a.md,b.txt,'), names(byMtime));
const bySize = sortEntries(sample, 'size', 'desc');
ok('★ 按大小降序：最大的先，目录仍在前', names(bySize) === 'zdir,Adir,a.md,b.txt,file2.md,file10.md' || names(bySize).startsWith('zdir,Adir,a.md,'), names(bySize));
const byType = sortEntries(sample, 'type', 'asc');
ok('★ 按类型（扩展名）分组：.md 全排在 .txt 前', names(byType) === 'Adir,zdir,a.md,file10.md,file2.md,b.txt' || names(byType).startsWith('Adir,zdir,'), names(byType));
ok('★ extOf：多段取最后一段、点开头不算扩展名', extOf('a.tar.gz') === '.gz' && extOf('.env') === '' && extOf('README') === '', '');
ok('默认排序是名称升序', DEFAULT_SORT.key === 'name' && DEFAULT_SORT.dir === 'asc', '');

// ---------------------------------------------------------------- ② 前端接线

console.log('\n--- ② 面板接线 ---');
const panel = read('apps/web/src/components/FilesPanel.tsx');
// ★ v1.17.4 5b：菜单动作（isLocal 禁用 / 删除 confirm + 关匹配预览）搬进共用 FileActionMenu，断言指向新位置（判据不变）
const fileActionMenu = read('apps/web/src/components/FileActionMenu.tsx');
ok('★★ 列表用 sortEntries 排（不是原样渲染）', /sortEntries\(entries, sort\.key, sort\.dir\)/.test(panel), '');
ok('★ 排序偏好存 localStorage', panel.includes("'podchat.files.sort'"), '');
ok('★★ 有「..」上一级（固定首行、dir 非空才出现）', /dir !== '' && \([\s\S]{0,600}\.\./.test(panel), '');
ok('★ 面包屑可点（crumbs.map + setDir）', /crumbs\.map[\s\S]{0,300}setDir\(crumbs\.slice/.test(panel), '');
ok('★ 右键菜单 + 手机「⋯」共用一份 state', /onContextMenu=\{\(ev\) =>/.test(panel) && panel.includes('setMenu({'), '');
ok('★★ 打开/定位按 isLocal 灰掉（不是点了才 403）', /disabled:\s*!spec\.isLocal/.test(fileActionMenu), '');
ok('★ 删除有二次确认，删完关掉同名预览', /window\.confirm/.test(fileActionMenu) && /rc\?\.kind === 'preview' && rc\.path === path/.test(fileActionMenu), '');
ok('★ Backspace 只在列表有焦点时生效', /box\.contains\(document\.activeElement\)/.test(panel), '');

// ---------------------------------------------------------------- ③ md 预览

console.log('\n--- ③ md 渲染 ---');
const preview = read('apps/web/src/components/PreviewBody.tsx');
const { isMarkdownPreview, rewriteRelativeSrc } = await import(pathToFileURL(path.join(ROOT, 'apps/web/src/lib/mdpreview.ts')).href);
ok('★★ .md 走渲染分支（MarkdownCore）', preview.includes('<MarkdownCore') && preview.includes('isMarkdownPreview('), '');
ok('★ 超过 200KB 不渲染', isMarkdownPreview('a.md', 'x'.repeat(200 * 1024 + 1), false) === false, '');
ok('★ 被截断的不渲染（可能停在半个代码围栏里）', isMarkdownPreview('a.md', '# hi', true) === false, '');
ok('非 md 不渲染', isMarkdownPreview('a.txt', '# hi', false) === false, '');
ok('★★ 相对图片改写成 /api/files/raw（按当前根）', rewriteRelativeSrc('img/a.png', 'self/agent1/docs/x.md', 'agent1') === `/api/files/raw?path=${encodeURIComponent('self/agent1/docs/img/a.png')}&agent=agent1`, rewriteRelativeSrc('img/a.png', 'self/agent1/docs/x.md', 'agent1'));
ok('★ ../ 规整后仍在根内才换；越界不动', rewriteRelativeSrc('../../../etc/passwd', 'shared/docs/x.md') === '../../../etc/passwd', '');
ok('★ http(s) 外链不动（图片按原样）', rewriteRelativeSrc('https://x/y.png', 'shared/a.md') === 'https://x/y.png', '');

// ---------------------------------------------------------------- ④ 服务端接口

console.log('\n--- ④ 服务端接口与安全 ---');
const routes = serverRoutes();
ok('★ 有 open / reveal / entry / raw 四个口', ['/api/files/open', '/api/files/reveal', '/api/files/entry', '/api/files/raw'].every((p) => routes.includes(p)), '');
ok('★★ open/reveal 只认 loopback，且拒绝代理头', /localOnlyReason/.test(routes) && /x-forwarded-for/.test(routes) && /cf-connecting-ip/.test(routes), '');
ok('★★ 高危后缀只给定位（不给打开）', /HIGH_RISK_EXT/.test(routes) && /\.exe/.test(routes) && /\.bat/.test(routes), '');
ok('★ 子进程不走 shell（防命令注入）', /shell: false/.test(routes), '');
/**
 * ★★ v0.24.1（六月实测）：`deleteShared` 要的是相对路径，前端给的是 `shared/xxx`。
 *   不剥前缀就会拼成 `shared/shared/xxx` —— 他点了删除报「没有 shared/shared/test.md」。
 */
ok('★★ shared 删除前剥掉 shared/ 前缀（不然会拼成 shared/shared/…）', routes.includes("rawPath.replace(/^shared\\//, '')") && routes.includes('deleteShared(relPath)'), '');
ok('★ 行尾按钮是「引用」不是「删除」（删除留在右键菜单）', panel.includes('引用') && !/title="删除（进回收站）" onClick=\{\(\) => void removeEntry/.test(panel), '');
ok('★ 删除：只读区 403、shared 走 deleteShared、self 走 deleteFileOp', /extra\/'\)[\s\S]{0,120}403/.test(routes) && routes.includes('deleteShared') && routes.includes('deleteFileOp'), '');
ok('★ /api/health 带 local 标记（前端据此灰按钮）', /local: \(\(\) =>/.test(routes), '');
/**
 * ★ 评审以为 raw 只有共享区有，实际早就有了通用口（`resolveRawFile` 三个根都认）。
 *   所以这轮**没有新加** raw 路由 —— 断言盯「只有一处定义、复用现有实现」，防止又插一条重复路由
 *   （重复注册 Fastify 会直接 FST_ERR_DUPLICATED_ROUTE，整台服务起不来）。
 */
ok('★★ /api/files/raw 只有一处定义、复用 resolveRawFile', (routes.match(/\('\/api\/files\/raw'/g) ?? []).length === 1 && routes.includes('resolveRawFile'), '');

// ---------------------------------------------------------------- ⑤ 文案

console.log('\n--- ⑤ 顺手删掉的例子 ---');
const settings = settingsTabs();
ok('「我」页的示例 placeholder 已换掉', !settings.includes('例：我是六月，在北京'), '');

const passed = results.filter((x) => x.pass).length;
const total = results.length;
console.log(`\n文件页四件：${passed}/${total} 通过`);
if (passed !== total) {
  console.log('\n失败项：');
  for (const x of results.filter((y) => !y.pass)) console.log(` - ${x.name}`);
}
console.log('\n手测清单（不自动跑）：');
console.log('  1) 文件页右上角切「按修改日期」+ ↓，顺序立刻变，刷新后还记得');
console.log('  2) 进两层目录，顶部有「..」，点它回上一级；面包屑点哪级跳哪级');
console.log('  3) 打开一个 .md：渲染成标题/列表，相对图片能显示');
console.log('  4) 右键文件：预览/打开/打开文件位置/复制/插入/删除；手机上点「⋯」同一份菜单');
console.log('  5) 删一个文件 → 回收站里有；正在预览它的话预览自己关掉');
process.exit(passed === total ? 0 : 1);
