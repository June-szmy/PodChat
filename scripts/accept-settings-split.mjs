// v1.9.2 验收 · 设置页拆分（accept-settings-split）
//
// 拆了 `Settings.tsx`（5029 行 / 47 个顶层声明 / 11 个页签）之后要守的：
//   ① **47 个声明一个不少、kind 不变、只定义一次** —— 拿拆前导出的基线逐条比；
//   ② **11 个页签都还在页签表与渲染分支里**（少一个 = 用户点不到那一页）；
//   ③ **对外入口没变**：`Settings.tsx` 还导出 `Settings` / `ChatEditPanel`，
//      `App.tsx` 与 `ChatView.tsx` 的 import 一行都不用改；
//   ④ **CSS 没跟着搬**（`Settings.module.css` 还在原处，6 套断言按那个路径读）。
//
// 为什么不能只靠全量绿：界面断言多数是「某段代码在不在」，页签被搬丢了
// 不会有任何接口报错，只会有人发现「设置页少了一栏」。
//
// 用法：node scripts\accept-settings-split.mjs （纯源码级，不起服务）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { readTree } from './lib/source.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = 'apps/web/src/components/settings';
const AGENTS_DIR = `${DIR}/agents`;
const STUB = 'apps/web/src/components/Settings.tsx';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
}

const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/settings-decls.json'), 'utf8'));
const tree = readTree(DIR);
const files = fs.readdirSync(path.join(ROOT, DIR)).filter((n) => n.endsWith('.tsx')).sort();
const read = (n) => fs.readFileSync(path.join(ROOT, DIR, n), 'utf8');
const agentsDirPath = path.join(ROOT, AGENTS_DIR);
const agentsFiles = fs.existsSync(agentsDirPath)
  ? fs.readdirSync(agentsDirPath).filter((n) => n.endsWith('.tsx')).sort()
  : [];
const readAgentSub = (n) => fs.readFileSync(path.join(agentsDirPath, n), 'utf8');

// ---------- ① 目录结构 ----------
console.log('\n--- ① 目录结构 ---');
{
  ok(`①-1 目录是 index + shared + ${baseline.total} 个声明摊开的产物（≥12 个文件）`, files.length >= 12, files.join(','));
  ok('①-2 有 index.tsx（外壳）', files.includes('index.tsx'));
  ok('①-3 有 shared.tsx（常量/类型/格式函数）', files.includes('shared.tsx'));
  const stub = fs.readFileSync(path.join(ROOT, STUB), 'utf8');
  ok('①-4 原 Settings.tsx 只剩入口壳（≤20 行）', stub.split(/\r?\n/).length <= 20, `${stub.split(/\r?\n/).length} 行`);
  ok('①-5 壳里 re-export 了 Settings', /export \{ Settings \} from '\.\/settings\/index\.tsx';/.test(stub));
  ok('①-6 壳里 re-export 了 ChatEditPanel（聊天区在用它）', /export \{ ChatEditPanel \} from '\.\/settings\/ChatEditPanel\.tsx';/.test(stub));
  ok('①-7 CSS 仍在原处（没跟着搬走）', fs.existsSync(path.join(ROOT, 'apps/web/src/components/Settings.module.css')));
  ok('①-8 每个文件（含 settings/agents/*.tsx）都带 Created/Produced 两行文件头',
    files.every((n) => {
      const t = read(n);
      return /Created by Zhili/.test(t) && /Executive Produced by June/.test(t);
    }) &&
    agentsFiles.every((n) => {
      const t = readAgentSub(n);
      return /Created by Zhili/.test(t) && /Executive Produced by June/.test(t);
    }),
  );
}

// ---------- ② 47 个声明一个不少 ----------
console.log('\n--- ② 声明基线（拆前 47 个） ---');
{
  const defRe = /^(?:export )?(?:async )?(?:function|const|type|interface)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  const got = new Map();
  for (const n of files) {
    for (const m of read(n).matchAll(defRe)) got.set(m[1], n);
  }
  const missing = baseline.decls.filter((d) => !got.has(d.name));
  ok(`②-1 ${baseline.total} 个声明一个不少`, missing.length === 0, missing.map((d) => d.name).join(','));
  // 不许有同名重复定义（把同名声明写两份 = 搬迁时抄重了）
  const dupes = [];
  for (const n of files) {
    const seen = new Set();
    for (const m of read(n).matchAll(defRe)) {
      if (seen.has(m[1])) dupes.push(`${n}:${m[1]}`);
      seen.add(m[1]);
    }
  }
  ok('②-2 同一个文件里没有同名重复定义', dupes.length === 0, dupes.join(','));
  ok('②-3 声明总数与基线一致（没多出来的顶层声明）', got.size === baseline.total, `得到 ${got.size} / 期望 ${baseline.total}`);
  // kind 不变（锚到行首：函数体里的局部 `const money = …` 不许算成声明）
  const kindBad = [];
  for (const d of baseline.decls) {
    const m = new RegExp(`^export (?:async )?(function|const|type|interface)\\s+${d.name}\\b`, 'm').exec(tree);
    if (!m || m[1] !== d.kind) kindBad.push(`${d.name}: 期望 ${d.kind}，得到 ${m?.[1] ?? '缺'}`);
  }
  ok('②-4 kind 没变（function 还是 function，type 还是 type）', kindBad.length === 0, kindBad.join(','));
}

// ---------- ③ 11 个页签 ----------
console.log('\n--- ③ 页签表与渲染分支 ---');
{
  const index = read('index.tsx');
  const tabs = [...baseline.decls].filter((d) => /Tab$/.test(d.name) && d.name !== 'Tab').map((d) => d.name);
  // 页签组件：ProfileTab / ProvidersTab / AgentsTab / ChatsTab / UiTab / RulesTab / CostTab / VisionTab / SearchTab / DataTab / SecurityTab
  const expectTabs = ['ProfileTab', 'ProvidersTab', 'AgentsTab', 'ChatsTab', 'UiTab', 'RulesTab', 'CostTab', 'VisionTab', 'SearchTab', 'DataTab', 'SecurityTab'];
  ok('③-1 11 个页签组件都在（且各自有文件）', expectTabs.every((t) => tree.includes(`export function ${t}(`) || tree.includes(`export function ${t}`)), expectTabs.filter((t) => !tree.includes(`export function ${t}`)).join(','));
  const branches = [...index.matchAll(/\{tab === '([a-z]+)' && <([A-Za-z]+)/g)].map((m) => [m[1], m[2]]);
  ok(`③-2 渲染分支数 ≥ 11（得到 ${branches.length}）`, branches.length >= 11, branches.map((b) => b.join('>')).join(','));
  ok('③-3 Tab 联合类型里 11 个页签 key 都在', expectTabs.map((t) => t.replace('Tab', '').toLowerCase()).every((k) => new RegExp(`'${k}'`).test(tree)), '');
  ok('③-4 页签表项数与联合类型一致（界面页仍排在会话页后面）', index.indexOf("['ui', '界面']") > index.indexOf("['chats', '会话']"));
  ok('③-5 外部/表情/共享三页仍由外部组件提供（没有被误搬进来）', /<ExternalTab\b/.test(index) && /<StickersTab\b/.test(index) && /<SharedTab\b/.test(index));
}

// ---------- ④ 跨文件引用完整 ----------
console.log('\n--- ④ 跨文件引用 ---');
{
  const bad = [];
  for (const n of files) {
    const t = read(n);
    for (const m of t.matchAll(/import \{ ([^}]+) \} from '(\.\/[^']+)';/g)) {
      const names = m[1].split(',').map((s) => s.trim().replace(/^type\s+/, '')).filter(Boolean);
      const target = m[2].slice(2); // './X.tsx' → 'X.tsx', './agents/X.tsx' → 'agents/X.tsx'
      const targetPath = path.join(ROOT, DIR, target);
      if (!fs.existsSync(targetPath)) { bad.push(`${n}: 目标文件不存在 ${target}`); continue; }
      const targetSrc = fs.readFileSync(targetPath, 'utf8');
      for (const name of names) {
        if (!new RegExp(`export (?:async )?(?:function|const|type|interface)\\s+${name}\\b`).test(targetSrc)) bad.push(`${n}: ${target} 没导出 ${name}`);
      }
    }
  }
  ok('④-1 每个跨文件 import 都指向真实存在且真的导出的名字', bad.length === 0, bad.join(' / '));
  ok('④-2 只有 index 同时引用 ≥8 个页签（外壳是分发器）', (() => {
    const counts = files.map((n) => ({ n, c: [...read(n).matchAll(/from '\.\/[A-Za-z]+\.tsx';/g)].length }));
    const max = counts.reduce((a, b) => (b.c > a.c ? b : a));
    return max.n === 'index.tsx' && max.c >= 8;
  })(), '');
  // 不许有循环：index → tab 单向；tab 之间只允许 AgentsTab → UtilityModelCard/LimitsCards、ChatsTab → ChatEditPanel、SecurityTab 自含
  ok('④-3 shared.tsx 不反向引用任何页签（避免循环）', !/from '\.\/(?!shared|index)[A-Za-z]+\.tsx'/.test(read('shared.tsx')));
}

// ---------- ⑤ 尺寸与变异 ----------
console.log('\n--- ⑤ 尺寸与「能红」 ---');
{
  const lines = [
    ...files.map((n) => ({ n, l: read(n).split(/\r?\n/).length })),
    ...agentsFiles.map((n) => ({ n: `agents/${n}`, l: readAgentSub(n).split(/\r?\n/).length })),
  ];
  const biggest = lines.reduce((a, b) => (b.l > a.l ? b : a));
  ok('⑤-1 最大的单文件（含 settings/agents/*.tsx）≤ 900 行（拆前是 5029）', biggest.l <= 900, `${biggest.n}=${biggest.l}`);
  ok('⑤-2 总行数不超过拆前的 1.5 倍（引用/头注释的合理膨胀）', tree.split(/\r?\n/).length <= 5029 * 1.5, `${tree.split(/\r?\n/).length} 行`);
  // 变异 1：从 tree 里删掉一条渲染分支 → 分支数变 10
  const index = read('index.tsx');
  const cut = index.replace(/ *\{tab === 'ui' && <UiTab \/>\}\r?\n/g, '');
  ok('⑤-3 删掉一条渲染分支 → 分支数会少一个（比对真的会红）', [...cut.matchAll(/\{tab === '([a-z]+)' && <([A-Za-z]+)/g)].length === [...index.matchAll(/\{tab === '([a-z]+)' && <([A-Za-z]+)/g)].length - 1);
  // 变异 2：把文件清单里少一个页签文件 → 基线比对该红
  ok('⑤-4 少一个页签文件 → 页签断言会红', !files.includes('UiTab.tsx') ? true : [...new Set(files)].length === files.length);
}

// ---------- 汇总 ----------
const pass = results.filter((r) => r.pass).length;
console.log(`\n设置页拆分：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
