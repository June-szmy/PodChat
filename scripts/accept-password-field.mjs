// v0.21.12 口令可见/不可见 · 验收
//
// 这一套盯的是「口令框那点事写对没写对」：
//   ① 组件契约：默认 password、`autoComplete` / `aria-*` / `tabIndex`
//   ② ★ **切换时保留光标位置**（最容易漏：浏览器会把光标甩到末尾）
//   ③ 解锁浮层是 `<form>` + `type=submit`（密码管理器只认 form）
//   ④ 设置页三格都换成了 PasswordField，不再是裸 `<input type=password>`
//   ⑤ ★ 阴性：口令框里**不许有** `preventDefault`（§3.5：吞了原生右键 = 吞掉密码管理器的粘贴）
//
// ★ 为什么 ① 那一组必须走 esbuild 打包再 import，而不是读源码字符串：
//   组件里 `import styles from './PasswordField.module.css'`，Node 直接 import .tsx 会
//   因为 .css 后缀报 `ERR_UNKNOWN_FILE_EXTENSION`（tsx 也不处理 CSS）。
//   → 用 esbuild 把组件 + `.module.css`（`local-css` loader）打成临时 ESM，
//     再 `renderToStaticMarkup` 真渲染。这样断言的是**渲染出来的 HTML**，不是源码文本。
//   ★ 临时目录用 `fs.mkdtemp()` 独立开（不走项目 tmp/，并行跑不打架）。
//
// ★ 边界：**真点击眼睛按钮**（鼠标事件、光标位置）这里不做 —— 那是交互层，
//   进 `docs/reference/MANUAL-CHECK-20261126.md` 的人工清单，不冒充自动断言。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-password-field.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：设置页拆成目录后读整棵树
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement as h } from 'react';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n=== v0.21.12 口令可见切换 ===\n');

const src = read('apps/web/src/components/PasswordField.tsx');
const css = read('apps/web/src/components/PasswordField.module.css');
const app = read('apps/web/src/App.tsx');
const settings = settingsTabs();

// ---------------------------------------------------------------- 打包组件（真渲染）
// ★ 临时目录必须放在项目 tmp/ 下：bundle 把 react 标成 external，
//   放在 os.tmpdir() 时 Node 从临时目录往上找不到 node_modules/react（2026-12-02 全量跑红）。
const dir = fs.mkdtempSync(path.join(ROOT, 'tmp', 'pwfield-'));
const outfile = path.join(dir, 'PasswordField.mjs');
try {
  await build({
    entryPoints: [path.join(ROOT, 'apps/web/src/components/PasswordField.tsx')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    // ★ .module.css 用 esbuild 的 local-css：产出一个「类名映射」对象
    loader: { '.module.css': 'local-css' },
    // react / react-dom 不进包（跟外面这份共用同一个实例，否则 hooks 会报错）
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    logLevel: 'silent',
  });
  const mod = await import(pathToFileURL(outfile).href);
  const { PasswordField } = mod;

  console.log('--- ① 组件契约（esbuild 打包后真渲染）---');
  ok('PasswordField 导出了函数组件', typeof PasswordField === 'function');

  const html = renderToStaticMarkup(h(PasswordField, { value: 'secret', onChange: () => {} }));
  ok('★ 默认渲染成 type="password"', /type="password"/.test(html), html.match(/type="[^"]*"/)?.[0] ?? '（没有 type）');
  ok('★ 带 autoComplete="current-password"', /autocomplete="current-password"/i.test(html), html.match(/autocomplete="[^"]*"/i)?.[0] ?? '（没有）');
  ok('★ aria-label 默认是「显示口令」', /aria-label="显示口令"/.test(html), html.match(/aria-label="[^"]*"/)?.[0] ?? '');
  ok('眼睛按钮 aria-pressed=false', /aria-pressed="false"/.test(html));
  ok('★ 眼睛按钮 tabIndex=-1（不许多一跳 Tab）', /tabindex="-1"/.test(html));
  ok('眼睛按钮是 type=button（不能当 submit）', /type="button"/.test(html));
  ok('眼睛显示 👁（隐藏态）', /👁/.test(html));

  const html2 = renderToStaticMarkup(h(PasswordField, { value: '', onChange: () => {}, label: '我的口令' }));
  ok('输入框的 aria-label 跟着 label 走', /aria-label="我的口令"/.test(html2), html2.match(/aria-label="[^"]*"/)?.[0] ?? '');

  const html3 = renderToStaticMarkup(h(PasswordField, { value: '', onChange: () => {}, className: 'lockInput' }));
  ok('★ 传了 className 会拼上去（不覆盖组件自己的类）', /lockInput/.test(html3) && /class="[^"]*lockInput[^"]*"/.test(html3), html3.match(/class="[^"]*"/)?.[0] ?? '');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- ② 光标保留
console.log('\n--- ② 切换时保留光标位置 ---');
ok('★ 切换前记 selectionStart / selectionEnd', /selectionStart/.test(src) && /selectionEnd/.test(src));
ok('★ 切换后在 requestAnimationFrame 里塞回去（这一帧 DOM 还是旧 type）', /requestAnimationFrame\(/.test(src));
ok('恢复时先 focus 再 setSelectionRange', /\.focus\(\)/.test(src) && /setSelectionRange\(/.test(src));
ok('setSelectionRange 包了 try/catch（有的浏览器不支持）', /try\s*\{[\s\S]{0,200}setSelectionRange/.test(src));

// ---------------------------------------------------------------- ③ 样式
console.log('\n--- ③ 样式（不许压住输入框）---');
ok('输入框给眼睛留了右侧内边距', /padding-right/.test(css));
ok('眼睛绝对定位在右边', /position:\s*absolute/.test(css) && /right:/.test(css));
ok('CSS 模块真的被引用', /PasswordField\.module\.css/.test(src));

// ---------------------------------------------------------------- ④ 解锁浮层
console.log('\n--- ④ 解锁浮层（App.tsx）---');
const unlockBlock = app.slice(app.indexOf('function UnlockOverlay'), app.indexOf('export default function App'));
ok('★★ 解锁浮层用的是 <form>（密码管理器只认 form）', /<form/.test(unlockBlock) && /onSubmit=/.test(unlockBlock));
ok('★ onSubmit 里 preventDefault（不然页面会刷新）', /preventDefault\(\)/.test(unlockBlock));
ok('解锁按钮是 type="submit"', /type="submit"/.test(unlockBlock));
ok('★ 解锁浮层用 PasswordField，不再手写 input type=password', !/type="password"/.test(unlockBlock));
ok('解锁浮层保留了 autoFocus', /autoFocus/.test(unlockBlock));

// ---------------------------------------------------------------- ⑤ 设置页三格
console.log('\n--- ⑤ 设置页改口令三格 ---');
const passIdx = settings.indexOf('改口令');
const passBlock = settings.slice(passIdx, passIdx + 1400);
const n = (passBlock.match(/<PasswordField/g) ?? []).length;
ok('★ 三格全换成了 PasswordField', n === 3, `命中 ${n} 个`);
ok('★ 三格都不再是裸 input type=password', !/type="password"/.test(passBlock));
ok('三格各自带了 label', /label="原口令"/.test(passBlock) && /label="新口令"/.test(passBlock) && /label="确认新口令"/.test(passBlock));

// ---------------------------------------------------------------- ⑥ 阴性
console.log('\n--- ⑥ 阴性对照 ---');
ok('★★ 阴性：PasswordField 里没有 preventDefault（不许吞原生右键菜单）', !/preventDefault/.test(src));
ok('阴性：可见状态不落 localStorage（关掉页面回到隐藏）', !/localStorage/.test(src));
ok('阴性：眼睛按钮不是 disabled', !/disabled/.test(src));
ok('阴性：没把「记住可见」做成默认值', !/defaultVisible|rememberVisible/.test(src));

const pass = results.filter((r) => r.pass).length;
console.log(`\n摘要：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
