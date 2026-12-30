// 打 PodChat 便携整包（v0.16）
//
// 产物：backups/podchat-portable-v<版本>-win-x64.zip（纯英文名，后续 release-sign 好签）
// 解压后双击 start.cmd 就能跑，机器上**不需要装 Node**。
//
// 三条硬规矩：
//   ① **白名单组装**：只往里放列出来的东西，不靠「排除一堆」；
//   ② **终检扫描**：组装完再扫一遍，命中 data/、*.db*、*.key、.env、*.log 就中止
//      （只盯 app.db 不够 —— -wal/-shm、master.key、日志都漏过一次）；
//   ③ **不打包依赖的 dev 部分**：`npm ci --omit=dev` 装到 staging，不拷现有 node_modules
//      （本仓库那份是 pnpm 装的 425MB 含 dev，拷过去就是 400MB 的垃圾）。
//
// 用法：
//   node scripts/pack-portable.mjs                 # 构建 + 打包 + zip
//   node scripts/pack-portable.mjs --no-build      # 不构建（dist 已经在）
//   node scripts/pack-portable.mjs --keep          # 只组装目录，不 zip
//   node scripts/pack-portable.mjs --desktop --no-build   # 带 Tauri 薄壳的桌面版 zip
//   node scripts/pack-portable.mjs --node <路径>    # 指定 node.exe（默认 process.execPath）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};

const NO_BUILD = flag('--no-build');
const KEEP = flag('--keep');
const DESKTOP = flag('--desktop');
const NODE_EXE = argOf('--node', process.execPath);
const SHELL_EXE = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'target', 'release', 'PodChat.exe');
const SHELL_CONF = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json');
const SHELL_CARGO = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'Cargo.toml');

/** 壳自身版本（不随 PodChat 三处版本走）：优先 tauri.conf.json 的 version，回落 Cargo.toml。 */
function readShellVersion() {
  try {
    const conf = JSON.parse(fs.readFileSync(SHELL_CONF, 'utf8'));
    if (typeof conf.version === 'string' && conf.version.trim()) return conf.version.trim();
  } catch {
    /* fall through to Cargo.toml */
  }
  try {
    const cargo = fs.readFileSync(SHELL_CARGO, 'utf8');
    const m = cargo.match(/^\s*version\s*=\s*"([^"]+)"/m);
    if (m) return m[1];
  } catch {
    /* fall through */
  }
  return '0.1.0';
}

/**
 * README 模板里 {{#if desktop}}…{{else}}…{{endif}} 的两段：
 * 不传 --desktop 必须逐字节保持旧输出（原来的便携版文案在 else 段原样保留）。
 */
function selectReadmeTemplate(tpl, desktop) {
  const m = /^\{\{#if desktop\}\}\r?\n([\s\S]*?)\{\{else\}\}\r?\n([\s\S]*?)\{\{endif\}\}\r?\n?$/.exec(tpl);
  if (!m) return tpl;
  return desktop ? m[1] : m[2];
}

/**
 * 找 npm 的 cli.js 直接跑（
ode npm-cli.js）。
 * ★ 不用 spawnSync('npm', …, {shell:true})：那会触发 DEP0190（参数不转义），
 *   而 shell:false 又执行不了 
pm.cmd。直接用当前 node.exe 跑 cli.js 最稳。
 */
function npmCli() {
  const cand = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cand)) return cand;
  const global = path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(global)) return global;
  throw new Error('找不到 npm-cli.js，无法安装生产依赖');
}
function fail(msg, hint) {
  console.error(`\n[pack] ✗ ${msg}`);
  if (hint) console.error(`       ${hint}`);
  process.exit(1);
}
function step(msg) {
  console.log(`[pack] ${msg}`);
}

// ---------------------------------------------------------------- 版本

/**
 * ★ v0.21.21：版本号从 `apps/server/src/version.ts` 的 `APP_VERSION` 读（**代码里唯一真源**）。
 *
 *   以前读的是 `db/index.ts` 的 `DESIGN_VERSION` 字面量 —— 那个常量 11-28 之后一直停在
 *   `'v0.21.17'`，于是 `pack-portable` 明明打的是新代码，产物却叫 `v0.21.17`，
 *   而且**会覆盖掉上一版同名的发布物**（我这次就踩了：新包顶着 v0.21.17 的名字）。
 *   现在 DESIGN_VERSION = "v" + APP_VERSION，便携包也读 APP_VERSION，三处不会再说三种版本。
 */
const versionSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/version.ts'), 'utf8');
const version = versionSrc.match(/APP_VERSION\s*=\s*'([^']+)'/)?.[1];
if (!version) fail('读不到 APP_VERSION（apps/server/src/version.ts）');
const design = `v${version}`;
step(`版本 ${design}（跟 apps/server/src/version.ts 的 APP_VERSION 走）`);

// ---------------------------------------------------------------- 构建

if (!NO_BUILD) {
  step('构建（tsc + vite + esbuild）…');
  const b = spawnSync(process.execPath, [npmCli(), 'run', 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, TMP: path.join(ROOT, 'tmp', 'esbuild-tmp'), TEMP: path.join(ROOT, 'tmp', 'esbuild-tmp') },
  });
  if (b.status !== 0) fail('构建失败', '先单独跑 npm run build 看错误');
}

if (DESKTOP) {
  if (!NO_BUILD) {
    step('构建桌面壳（cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml）…');
    const c = spawnSync(
      'cargo',
      ['build', '--release', '--manifest-path', path.join('apps', 'desktop', 'src-tauri', 'Cargo.toml')],
      { cwd: ROOT, stdio: 'inherit' },
    );
    if (c.error || c.status !== 0) fail('桌面壳构建失败', c.error?.message ?? '先 npm run shell:build 看错误');
  }
  // --no-build 时不自动编；没 exe 直接失败，不静默产出「没壳的桌面版」
  if (!fs.existsSync(SHELL_EXE)) fail(`找不到桌面壳：${path.relative(ROOT, SHELL_EXE)}`, '先 npm run shell:build');
}

if (!fs.existsSync(path.join(ROOT, 'dist', 'server.js'))) fail('dist/server.js 不存在', '先 npm run build');

// ---------------------------------------------------------------- 组装

const STAGE_ROOT = path.join(ROOT, 'tmp', 'portable');
const STAGE = path.join(STAGE_ROOT, `podchat-便携-v${version}-win-x64`);
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
step(`组装目录：${path.relative(ROOT, STAGE)}`);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else if (ent.isSymbolicLink()) {
      // ★ 便携包最后要打 zip：符号链接在 zip 里会变成一行文本，解压出来是坏的。
      //   出现符号链接说明 node_modules 不是 npm 装的（pnpm 布局），直接报错。
      fail('遇到符号链接，说明依赖不是 npm 装的', `${path.relative(ROOT, s)} —— 用 npm ci --omit=dev 重装`);
    } else fs.copyFileSync(s, d);
  }
}

// 1) 构建产物
copyDir(path.join(ROOT, 'dist'), path.join(STAGE, 'dist'));

// 2) 精简 package.json（ESM 需要 `type: module`；顺便留版本号和依赖清单）
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const slim = {
  name: pkg.name,
  version,
  private: true,
  type: 'module',
  description: pkg.description,
  engines: pkg.engines,
  dependencies: pkg.dependencies,
};
fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify(slim, null, 2), 'utf8');

// 3) 生产依赖（装到 staging，别拷仓库里那份）
/**
 * ★ v0.18.2：加 `--omit=optional`。
 *   pdfjs-dist 把 `@napi-rs/canvas` 当 optionalDependency（渲染用），而**抽文本不需要它** ——
 *   它一个人在包里占 38.6MB，还是平台相关的原生二进制（Windows 包换台机器就不能用）。
 *   ★ 这是「打包口径」不是「功能裁剪」：抽文本走 pdf.mjs 的纯 JS 路径，开发和验收一直没装 canvas 也能跑。
 */
step('安装生产依赖（npm ci --omit=dev --omit=optional）…');
fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(STAGE, 'package-lock.json'));
const envNpm = { ...process.env, TMP: path.join(ROOT, 'tmp', 'esbuild-tmp'), TEMP: path.join(ROOT, 'tmp', 'esbuild-tmp') };

let npmRun = spawnSync(process.execPath, [npmCli(), 'ci', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund'], { cwd: STAGE, stdio: 'inherit', env: envNpm });
if (npmRun.status !== 0) {
  console.log('[pack] npm ci 失败（大概率是 lock 和 package.json 不同步），退回 npm install --omit=dev --omit=optional');
  npmRun = spawnSync(process.execPath, [npmCli(), 'install', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund'], { cwd: STAGE, stdio: 'inherit', env: envNpm });
  if (npmRun.status !== 0) fail('生产依赖装不上', '离线环境需要先把 npm 缓存准备好，或者把 node_modules 放进来');
}
fs.rmSync(path.join(STAGE, 'package-lock.json'), { force: true });

// 4) node.exe
if (!fs.existsSync(NODE_EXE)) fail(`找不到 node.exe：${NODE_EXE}`);
fs.copyFileSync(NODE_EXE, path.join(STAGE, 'node.exe'));
const ver = spawnSync(path.join(STAGE, 'node.exe'), ['-v'], { encoding: 'utf8' });
if (ver.status !== 0) fail('复制过去的 node.exe 跑不起来', String(ver.stderr ?? ''));
const nodeVersion = ver.stdout.trim();
const nodeSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(STAGE, 'node.exe'))).digest('hex');
step(`node.exe ${nodeVersion}  sha256=${nodeSha.slice(0, 16)}…`);

// 5) 启动器 / 快捷方式 / 说明
const PORTABLE = path.join(ROOT, 'scripts', 'portable');
for (const f of ['launcher.mjs', 'start.cmd', 'stop.cmd']) {
  fs.copyFileSync(path.join(PORTABLE, f), path.join(STAGE, f));
}
if (fs.existsSync(path.join(PORTABLE, 'NODE-LICENSE.txt'))) {
  fs.copyFileSync(path.join(PORTABLE, 'NODE-LICENSE.txt'), path.join(STAGE, 'NODE-LICENSE.txt'));
}

// 6) README（从模板填版本）
const readmeTpl = fs.readFileSync(path.join(PORTABLE, 'README-便携版.txt'), 'utf8');
fs.writeFileSync(
  path.join(STAGE, 'README-便携版.txt'),
  selectReadmeTemplate(readmeTpl, DESKTOP)
    .replaceAll('{{VERSION}}', design)
    .replaceAll('{{NODE}}', nodeVersion)
    .replaceAll('{{NODE_SHA}}', nodeSha),
  'utf8',
);

/**
 * 6.5) **更新日志**（★ 2026-11-28 六月定：以后打包都带上）。
 *
 * 拷 `docs/UPDATE-NOTES.md`：那份是**给用户看的**，只说每版多了什么功能、修了什么。
 * ★ 内部的 `docs/CHANGELOG-SUMMARY.md` 不进包 —— 它带评审、断言、根因这类内部视角。
 * ★ 拷过去改名 `更新日志.md`：包里中文名更好认。
 */
const changelogSrc = path.join(ROOT, 'docs', 'UPDATE-NOTES.md');
if (!fs.existsSync(changelogSrc)) {
  throw new Error('docs/UPDATE-NOTES.md 不存在 —— 打包必须带更新日志，别静默跳过');
}
fs.copyFileSync(changelogSrc, path.join(STAGE, '更新日志.md'));
step('更新日志.md（来自 docs/UPDATE-NOTES.md）');

// 7) 第三方许可汇总（node_modules 里每个包的 name/version/license）
step('生成第三方许可汇总…');
const licenses = [];
for (const ent of fs.readdirSync(path.join(STAGE, 'node_modules'), { withFileTypes: true })) {
  if (!ent.isDirectory()) continue;
  if (ent.name.startsWith('.')) continue;
  const readOne = (dir, name) => {
    const p = path.join(dir, name, 'package.json');
    if (!fs.existsSync(p)) return;
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      licenses.push({ name: j.name ?? name, version: j.version ?? '?', license: typeof j.license === 'string' ? j.license : (j.license?.type ?? '见包内 LICENSE') });
    } catch {
      /* 坏包跳过 */
    }
  };
  if (ent.name.startsWith('@')) {
    for (const sub of fs.readdirSync(path.join(STAGE, 'node_modules', ent.name), { withFileTypes: true })) {
      if (sub.isDirectory()) readOne(path.join(STAGE, 'node_modules', ent.name), sub.name);
    }
  } else readOne(path.join(STAGE, 'node_modules'), ent.name);
}
licenses.sort((a, b) => a.name.localeCompare(b.name));
const licText = [
  `# 第三方许可（PodChat ${design} 便携版）`,
  '',
  '本包再分发了下列 npm 包（随 dist/server.js 一起运行）。原件与完整许可文本在各包目录内。',
  '',
  '| 包 | 版本 | 许可 |',
  '|---|---|---|',
  ...licenses.map((l) => `| ${l.name} | ${l.version} | ${l.license} |`),
  '',
  `自带 Node.js ${nodeVersion}（MIT）。完整许可见 NODE-LICENSE.txt 与 https://github.com/nodejs/node/blob/main/LICENSE 。`,
  '',
].join('\n');
fs.mkdirSync(path.join(STAGE, 'licenses'), { recursive: true });
fs.writeFileSync(path.join(STAGE, 'licenses', 'THIRD-PARTY.md'), licText, 'utf8');
step(`许可汇总：${licenses.length} 个包`);

// 8) 更新记录（放进包里，用户解压就能看这版改了什么）
//
// ★ 和 RELEASE-NOTES.txt 分工：那份讲「怎么验包」，这份讲「改了什么」。
// ★ 内容从 docs/changelogs/CHANGELOG-<ver>.md 抽，**不手抄** —— 手抄必漂。
try {
  const notesArgs = [path.join(ROOT, 'scripts', 'make-update-notes.mjs'), '--ver', design, '--out', STAGE];
  const r = spawnSync(process.execPath, notesArgs, { encoding: 'utf8' });
  if (r.status === 0) step(`更新记录：${String(r.stdout).trim()}`);
  else step(`更新记录没生成（不阻塞打包）：${String(r.stderr ?? '').trim().slice(0, 200)}`);
} catch (e) {
  step(`更新记录没生成（不阻塞打包）：${String(e).slice(0, 200)}`);
}

// 8.5) 桌面壳（--desktop）：exe 放 stage 根；sha256/版本进 manifest 与压缩前终检
let shellInfo = null;
if (DESKTOP) {
  step('复制桌面壳 PodChat.exe 到 stage 根…');
  fs.copyFileSync(SHELL_EXE, path.join(STAGE, 'PodChat.exe'));
  const shellSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(STAGE, 'PodChat.exe'))).digest('hex');
  shellInfo = { file: 'PodChat.exe', version: readShellVersion(), sha256: shellSha };
  step(`PodChat.exe ${shellInfo.version}  sha256=${shellSha.slice(0, 16)}…`);
}

// ---------------------------------------------------------------- 终检

step('终检：白名单之外的脏东西一律中止');
const FORBIDDEN = [
  [/^data([\\/]|$)/i, 'data/ 绝不能进包（里面有库、密钥、审计）'],
  [/\.db(-wal|-shm)?$/i, '数据库文件'],
  [/\.key$/i, '密钥文件'],
  [/^\.env/i, '环境变量文件'],
  [/\.log$/i, '日志'],
  [/\.runtime\.json$/i, '运行态令牌文件（含 shutdownToken）'],
  [/budget-sticky-debt\.json$/i, '运行态预算欠账文件'],
  [/^portable\.json$/i, '便携版用户目录配置（避免脏包覆盖）'],
  [/^tmp([\\/]|$)/i, 'tmp/'],
  [/^backups([\\/]|$)/i, 'backups/'],
];
const problems = [];
let fileCount = 0;
let totalBytes = 0;
let maxRel = 0;
let maxRelFile = '';
const walk = (dir, rel = '') => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      walk(abs, r);
      continue;
    }
    fileCount++;
    totalBytes += fs.statSync(abs).size;
    if (r.length > maxRel) {
      maxRel = r.length;
      maxRelFile = r;
    }
    for (const [re, why] of FORBIDDEN) if (re.test(r)) problems.push(`${r} —— ${why}`);
  }
};
walk(STAGE);
if (problems.length) {
  for (const p of problems.slice(0, 20)) console.error('  ✗ ' + p);
  fail(`终检不通过：${problems.length} 个可疑文件`);
}

/**
 * ★ MAX_PATH 检查：Windows 默认 260 字符。用户可能解压到「桌面\新建文件夹 (2)\…」，
 *   再叠上 node_modules 的深层路径就可能建不出来 —— 提前警告，别等用户解压失败。
 */
if (maxRel > 150) {
  console.warn(`[pack] ⚠ 最长相对路径 ${maxRel} 字符：${maxRelFile}`);
  console.warn('[pack]   解压到很深的目录可能撞 Windows 的 260 字符上限，README 里已提醒放浅一点');
}

// 清单（人读）
const manifest = {
  app: 'podchat',
  design,
  builtAt: new Date().toISOString(),
  node: { version: nodeVersion, sha256: nodeSha, source: NODE_EXE },
  // ★ files/bytes 不含清单自己（写完这个文件后脚本会把它们 +1 再报）
  files: fileCount,
  bytes: totalBytes,
};
if (DESKTOP) {
  manifest.desktop = true;
  manifest.shell = shellInfo;
}
manifest.note = DESKTOP
  ? '解压后双击 PodChat.exe；不想用壳时仍可双击 start.cmd。data/ 首启自建；升级时只把旧的 data/ 拷过来。'
  : '解压后双击 start.cmd。data/ 首启自建；升级时只把旧的 data/ 拷过来。';
fs.writeFileSync(
  path.join(STAGE, 'PORTABLE-MANIFEST.json'),
  JSON.stringify(manifest, null, 2),
  'utf8',
);

// ---------------------------------------------------------------- 打包

/**
 * ★ 清单自己也要算进文件数/体积 —— 以前它是在 walk 之后才写的，
 *   于是打印的「2906 个文件」比 zip 里实际少一个（解压出来 2907）。
 *   这种差一不致命，但「数对不上」会让下一轮排查的人先怀疑统计脚本。
 */
{
  const manifestPath = path.join(STAGE, 'PORTABLE-MANIFEST.json');
  fileCount += 1;
  totalBytes += fs.statSync(manifestPath).size;
}
step(`终检通过：${fileCount} 个文件，解压后 ${(totalBytes / 1024 / 1024).toFixed(1)} MB`);

if (KEEP) {
  console.log(`\n[pack] 已组装（未压缩）：${STAGE}`);
  process.exit(0);
}

const outDir = path.join(ROOT, 'backups');
fs.mkdirSync(outDir, { recursive: true });
// ★ 包名用纯英文：发布签名那条链路里 ssh-keygen 处理不了中文参数路径，
//   中文名以前逼得签名脚本把文件拷到 ASCII 临时目录；包名英文就少一层坑。
const zipPath = path.join(outDir, `${DESKTOP ? 'podchat-desktop' : 'podchat-portable'}-${design}-win-x64.zip`);
fs.rmSync(zipPath, { force: true });
step('压缩…');
const zip = spawnSync(
  'powershell',
  ['-NoProfile', '-Command', `Compress-Archive -Path '${STAGE}\\*' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`],
  { encoding: 'utf8' },
);
if (zip.status !== 0) fail('压缩失败', String(zip.stderr ?? '').slice(0, 400));

const zipSize = fs.statSync(zipPath).size;
console.log('');
console.log('='.repeat(56));
console.log(`  ✓ ${path.relative(ROOT, zipPath)}`);
console.log(`    ${(zipSize / 1024 / 1024).toFixed(1)} MB（解压后 ${(totalBytes / 1024 / 1024).toFixed(1)} MB）`);
console.log(`    node ${nodeVersion} · ${fileCount} 个文件 · ${design}`);
console.log('='.repeat(56));
console.log('  下一步：node scripts/release-sign.mjs   （算哈希 + 签 SHA256SUMS + 凑发布目录）');
