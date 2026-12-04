// v0.21.13 验收 · Markdown 第二轮（`accept-markdown`）
//
// ★★ 这一套的核心手法：**在 node 里真渲染**（`react-dom/server` 的 `renderToStaticMarkup`），
//   不是「文件里有 `remarkGfm` 这个词」这种符号断言。
//   验的是**产品真正用的那份 components 映射**（`MarkdownCore`），chip / 图片换成 stub 叶子组件。
//
// ★ 不装 jsdom：要断言的是「Markdown → 安全的 DOM 结构」，SSR 就够；事件层在人工清单里。
//   ★ SSR 的盲区（`useEffect` 不执行、`typeof window` 只走服务端那半）用「静态闸」三条挡住。
//
// ★ 三个真 bug 的对应断言：
//   · bug A：`[裸路径](podchat-file:…)` 的 href 被 defaultUrlTransform 清成空串 → 裸路径/行内代码 chip 全坏
//   · bug B：`remark-gfm` 没装 → 表格永远是纯文本
//   · bug C：链接文字里的路径被包成 chip → 嵌套链接非法，外层链接整条不解析
//   （三条都先用探针在**未修**代码上复现过，见 changelog 里的探针输出）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-markdown.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownCore } from '../apps/web/src/components/MarkdownCore.tsx';
import { imagePolicy, linkTarget, mdUrlTransform } from '../apps/web/src/lib/md.ts';
import { splitPathSegments } from '../apps/web/src/lib/filepaths.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 150)}` : ''}`);
}

/** 叶子组件用 stub：只为断言「映射有没有走到 chip / 图片」，不验样式 */
const Chip = (p) => React.createElement('span', { 'data-chip': p.path, 'data-agent': p.agent ?? '' }, p.label);
const Img = (p) => React.createElement('span', { 'data-img': p.src, 'data-alt': p.alt }, p.alt ?? '');

/**
 * 真渲染一段 markdown → HTML 字符串。
 * ★ 默认带 `selfAgent`：chip 相关断言都是「agent 自己发的消息」那个场景
 *   （`self/` 在群聊里没有归属时按设计**不**渲染 chip，见 ⑦ 的阴性用例）。
 */
function render(text, extra = {}) {
  return renderToStaticMarkup(
    React.createElement(MarkdownCore, { text, styles: {}, selfAgent: 'AG1', Chip, Img, ...extra }),
  );
}

const chipCount = (html) => (html.match(/data-chip=/g) ?? []).length;

console.log('\n=== v0.21.13 Markdown 第二轮 ===\n');

// ================================================================ ① XSS
console.log('--- ① XSS：14 个 payload，渲染结果里不许有可执行面 ---');
{
  const cases = [
    ['script 标签', '<script>alert(1)</script>', (h) => !/<script/i.test(h) && h.includes('&lt;script&gt;')],
    ['img onerror', '<img src=x onerror=alert(1)>', (h) => !/<img[^>]*onerror/i.test(h)],
    ['javascript: 链接', '[点我](javascript:alert(1))', (h) => !/javascript:/i.test(h) && !/<a /i.test(h)],
    ['iframe', '<iframe src="https://e/x"></iframe>', (h) => !/<iframe/i.test(h)],
    ['svg onload', '<svg onload=alert(1)></svg>', (h) => !/<svg/i.test(h)],
    ['object', '<object data="x"></object>', (h) => !/<object/i.test(h)],
    ['embed', '<embed src="x">', (h) => !/<embed/i.test(h)],
    ['base', '<base href="https://evil/">', (h) => !/<base/i.test(h)],
    ['style', '<style>body{display:none}</style>', (h) => !/<style/i.test(h)],
    ['data:text/html 链接', '[x](data:text/html,<script>alert(1)</script>)', (h) => !/data:text\/html/i.test(h)],
    ['HTML 注释', '<!-- <script>alert(1)</script> -->', (h) => !/<script/i.test(h)],
    ['围栏内容注入', '```\n</code></pre><script>alert(1)</script>\n```', (h) => !/<script/i.test(h)],
    ['围栏语言标识注入', '```"><img src=x onerror=alert(1)>\n代码\n```', (h) => !/onerror/i.test(h)],
    ['title/alt 属性注入', '[a](https://e.com "onmouseover=alert(1)") ![x](https://e.com/y.png "onerror=alert(1)")', (h) => !/<[a-z]+[^>]*\s(onerror|onmouseover|onload|onfocus)\s*=/i.test(h)],
  ];
  for (const [name, src, check] of cases) {
    const html = render(src);
    ok(`XSS：${name}`, check(html), html.slice(0, 120));
  }
}

// ================================================================ ② 静态闸（SSR 看不见的两类）
console.log('\n--- ② 静态闸：SSR 看不见的地方 ---');
{
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'apps/web/src'));
  const htmlHits = files.filter((p) => /dangerouslySetInnerHTML|\.innerHTML\b/.test(fs.readFileSync(p, 'utf8')));
  ok('★★ 静态闸：全仓没有 dangerouslySetInnerHTML / innerHTML（白名单为空）', htmlHits.length === 0, htmlHits.map((p) => path.relative(ROOT, p)).join(','));

  const shell = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Markdown.tsx'), 'utf8');
  ok('★★ 接线：`Markdown.tsx` 真的在用 `MarkdownCore`（不是留了一份旧 JSX）', (shell.match(/MarkdownCore/g) ?? []).length >= 2 && !/ReactMarkdown/.test(shell), '');

  const renderPath = ['apps/web/src/lib/md.ts', 'apps/web/src/components/MarkdownCore.tsx', 'apps/web/src/components/Markdown.tsx'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  ok('★★ 渲染路径里没有 `typeof window` 分支（否则 SSR 验的只是服务端那半）', !/typeof window/.test(renderPath), '');
}

// ================================================================ ③ 护栏
console.log('\n--- ③ 护栏：不开 raw / 外链规矩 / 图片折叠 / 流式 / 上限 ---');
{
  ok('★★ 不开 rehype-raw：`<b>x</b>` 仍被转义', render('<b>x</b>').includes('&lt;b&gt;'), render('<b>x</b>'));
  const ext = render('[外链](https://example.com)');
  ok('★ 外链带 target=_blank + rel=noreferrer noopener', /target="_blank"/.test(ext) && /rel="noreferrer noopener"/.test(ext), ext);
  ok('★ 图片策略：外链默认折叠、本地 blob 直接显示', imagePolicy('https://e.com/x.png') === 'collapsed' && imagePolicy('/api/blob/1') === 'inline' && imagePolicy('data:image/png;base64,x') === 'inline' && imagePolicy('') === 'collapsed', '');
  const streamed = render('写好了：self/replies/a.md', { chips: false });
  ok('★ 流式期间（chips=false）不渲染 chip', chipCount(streamed) === 0, streamed);
  const many = render(Array.from({ length: 25 }, (_, i) => `self/a${i}.md`).join(' '));
  ok('★ 一条消息最多 20 个 chip（不是把整段日志全变花）', chipCount(many) === 20, `chip=${chipCount(many)}`);
}

// ================================================================ ④ chip（含 bug A/C）
console.log('\n--- ④ chip：bug A（坏链接）与 bug C（链接文字）---');
{
  const bare = render('写好了：self/replies/a.md');
  ok('★★ bug A：裸路径出 chip（修前是空 href 的假链接）', /data-chip="self\/replies\/a.md"/.test(bare), bare);
  const inline = render('看 `self/a.md`');
  ok('★★ bug A：行内代码整段是路径 → chip', /data-chip="self\/a.md"/.test(inline), inline);
  const explicit = render('[看这](shared/a.md)');
  ok('★ 显式链接 `[看这](shared/a.md)` → chip（v0.18 就好的那条）', /data-chip="shared\/a.md"/.test(explicit), explicit);
  const dir = render('目录 shared/agents/千问/');
  ok('★ 目录 chip（以 / 结尾）', /data-chip="shared\/agents\/千问\/"/.test(dir), dir);
  const lineNo = render('看 `shared/x.md:12-30`');
  ok('★ 行号后缀被剥掉、chip 指向文件本身', /data-chip="shared\/x.md"/.test(lineNo) && !/data-chip="shared\/x.md:12-30"/.test(lineNo), lineNo);
  const zh = render('见self/a.md。');
  ok('★ 中文紧贴：回退到扩展名，句号不吞掉', /data-chip="self\/a.md"/.test(zh), zh);
  const fenced = render('```\nself/in-code.md\n```');
  ok('★ 围栏代码块里的路径不识别', chipCount(fenced) === 0, fenced);
  const boldUnder = render('__self/a.md__');
  ok('★ `__bold__` 包住的不识别（下划线是文件名的一部分，既定取舍）', chipCount(boldUnder) === 0, boldUnder);
  const quiet = render('__self/a.md__ 和 self/b.md');
  ok('★ 上一条的阴性对照：同一行里别的路径照旧出 chip', chipCount(quiet) === 1 && /data-chip="self\/b.md"/.test(quiet), quiet);

  // bug C
  const label = render('[看 self/a.md 说](https://example.com)');
  ok('★★ bug C：链接文字里的路径不包 chip', chipCount(label) === 0, label);
  ok('★★ bug C：外层链接照常渲染（不再是漏出来的方括号 + URL）', /<a [^>]*href="https:\/\/example.com"/.test(label) && !/\]\(https/.test(label), label);
  const plainBracket = render('[self/a.md] 这样标注');
  ok('★ 普通方括号标注（后面没跟 `(`）仍出 chip', /data-chip="self\/a.md"/.test(plainBracket), plainBracket);
  const unclosed = render('[看 self/a.md');
  ok('★ 未闭合的 `[` 不算链接，路径仍出 chip', /data-chip="self\/a.md"/.test(unclosed), unclosed);
  const nested = render('[a [b] c](https://example.com)');
  ok('★ 嵌套方括号取最外层当链接（里面的路径不包）', chipCount(nested) === 0 && /href="https:\/\/example.com"/.test(nested), nested);
  const codeInLabel = render('[看 `self/a.md` 说](https://example.com)');
  ok('★★ 链接文字里的行内代码也不包 chip（反引号先切会拆散链接 —— 猫猫点的那条）', chipCount(codeInLabel) === 0 && /href="https:\/\/example.com"/.test(codeInLabel), codeInLabel);
  const altPath = render('![看 self/a.md](https://e.com/x.png)');
  ok('★ 图片 alt 里的路径不包 chip', chipCount(altPath) === 0, altPath);
}

// ================================================================ ⑤ GFM（bug B）
console.log('\n--- ⑤ GFM：bug B（表格/删除线/任务列表/自动链接）---');
{
  const table = render('| 文件 | 说明 |\n| --- | --- |\n| self/a.md | 甲 |');
  ok('★★ bug B：表格渲染成 <table>（修前是整块纯文本）', /<table/.test(table), table.slice(0, 160));
  ok('★ 表格单元格里的路径仍出 chip', /data-chip="self\/a.md"/.test(table), table);
  const del = render('~~删掉~~');
  ok('★ 删除线 → <del>', /<del>/.test(del), del);
  const task = render('- [x] 做完了\n- [ ] 还没');
  ok('★ 任务列表 → 复选框（且 disabled，不可点）', /type="checkbox"/.test(task) && /disabled/.test(task), task.slice(0, 160));
  const auto = render('看 https://example.com/x 这个');
  ok('★ 自动链接：手写 URL 变 <a>', /<a [^>]*href="https:\/\/example.com\/x"/.test(auto), auto);
  const notTable = render('a | b | c');
  ok('★ 阴性：没有分隔行的一行竖线不当表格', !/<table/.test(notTable), notTable);
}

// ================================================================ ⑥ 工具卡片 chipsOnly
console.log('\n--- ⑥ 工具卡片：只换 chip、不解析 Markdown ---');
{
  const segs = splitPathSegments('写了 self/a.md（1.2 KB）');
  ok('★ 路径切成 chip 段', segs.some((s) => s.t === 'chip' && s.path === 'self/a.md'), JSON.stringify(segs));
  const literal = splitPathSegments('**x** 保持原样');
  ok('★★ `**x**` 保持原样（不走 Markdown，不会被吃掉）', literal.every((s) => s.t === 'text') && literal[0].v.includes('**x**'), JSON.stringify(literal));
  const nl = splitPathSegments('第一行\n  缩进第二行');
  ok('★ 换行与缩进原样保留', nl.every((s) => s.t === 'text') && nl[0].v === '第一行\n  缩进第二行', JSON.stringify(nl));
  const cardSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ToolCallCard.tsx'), 'utf8');
  // ★ 剥注释再判：注释里就写着「别丢给 <Markdown>」，不剥会把说明当成实现（第一版假红）
  const cardCode = cardSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok('★★ 工具卡片用的是 splitPathSegments + <FileChip>，不是 <Markdown>', /splitPathSegments/.test(cardCode) && /<FileChip/.test(cardCode) && !/<Markdown/.test(cardCode), '');
}

// ================================================================ ⑦ 图片 src 不许是私有 scheme
console.log('\n--- ⑦ 私有 scheme 只许出现在 href ---');
{
  ok('★★ 图片的 podchat-file: 被清空（不把私有 scheme 塞进 src）', mdUrlTransform('podchat-file:self%2Fa.md', 'src') === '', mdUrlTransform('podchat-file:self%2Fa.md', 'src'));
  ok('★★ 大写 `PODCHAT-FILE:` 落默认清洗（保守方向）', mdUrlTransform('PODCHAT-FILE:self%2Fa.md', 'href') === '', mdUrlTransform('PODCHAT-FILE:self%2Fa.md', 'href'));
  ok('★★ 畸形百分号不抛（`%zz` 会让 decodeURIComponent 抛，一条坏消息就能白屏）', mdUrlTransform('podchat-file:%zz', 'href') === '', mdUrlTransform('podchat-file:%zz', 'href'));
  ok('★ 解不开的私有 scheme 渲染成纯文本，不回退成 <a href>', linkTarget('podchat-file:%zz', {}).kind === 'text', JSON.stringify(linkTarget('podchat-file:%zz', {})));
  ok('★★ `self/` 在群聊里没有归属 → 纯文本（不生成指向别人工作区的链接）', linkTarget('podchat-file:self%2Fa.md', { selfAgent: null }).kind === 'text', '');
  ok('★ 有归属时才是 chip', linkTarget('podchat-file:self%2Fa.md', { selfAgent: 'AG1' }).kind === 'chip', '');
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nMarkdown 第二轮：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
