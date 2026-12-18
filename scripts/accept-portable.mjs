// v0.16 验收 · 便携整包
//
// 这一套不验「代码对不对」，验的是**别人拿到这个 zip 能不能用**：
//   · 解压到「中文 空格 (括号) & 目录」里能不能起来
//   · 机器上不装 Node 也行不行（只用包里的 node.exe）
//   · 数据是不是真的跟着包走、搬完家还在
//   · 双击两次会不会起两个进程抢写同一个库
//   · 停得掉吗、端口放得掉吗
//
// ★ 为什么这些断言值钱：v0.16 之前，`db/index.ts` 用 `new URL(import.meta.url).pathname`
//   取路径 —— 那是**百分号编码**的。仓库路径是纯 ASCII 所以一直没炸；
//   便携包第一次放进「便携 测试 (2)」就 `[fatal] schema.sql 未找到`，服务根本起不来。
//   这条就是被这套验收（当时还是手工脚本）抓出来的。
//
// 用法：node scripts/accept-portable.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SANDBOX = path.join(ROOT, 'tmp', 'portable-sandbox');
/**
 * ★★ v0.23.1：给这一套的实例**钉一个专用端口**，别用默认 2333。
 *
 *   踩过的坑：Windows 上两个进程可以同时 bind `127.0.0.1:2333`（SO_REUSEADDR 语义和 Linux 不同），
 *   于是「我自己起的这个」和「开发机上常驻的那个」同时在 2333 上应答。
 *   打包实例被 taskkill 之后，`health()` 问到的其实是**另一个** PodChat → 看起来「停不掉」，
 *   可实际上它自己死得好好的。以前这条偶尔红、偶尔绿，就是撞运气谁先 bind。
 *   ★ 这里只钉端口，不跳过任何断言 —— 「默认 2333 能用」由真机手测负责，验收不该依赖机器上的常驻实例。
 */
const PACK_PORT = String(await freePort(13000));
const NO_BROWSER = { ...process.env, PODCHAT_NO_BROWSER: '1', PORT: PACK_PORT };

/**
 * ★ v0.16.1：不再写死 `podchat-便携-v0.16.0-win-x64`。
 *   每发一版目录名都会变，写死的话「换了版本这一套就找不到包」——
 *   而它会去重打包（跑一次 pack），于是 CI 里悄悄多花一分钟、还可能拿到旧目录。
 *   现在：挑 tmp/portable 下最新的那个 `podchat-便携-v*-win-x64`。
 *
 * ★★ v1.5.0（2026-12-06）：**只认「当前版本」的组装目录**。
 *   以前挑「最新的那个」，于是发版后 tmp/portable 里躺着上一版的组装目录时，
 *   这一套会拿**旧包**跑完 32 项 —— 断言里「更新日志含当前版本」红，而人以为是自己漏写文档。
 *   现在版本对不上 = 视为没有组装目录 → 重新 pack 一次（多花一分钟，但测的是这一版）。
 */
const CUR_VERSION = (() => {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'apps/server/src/version.ts'), 'utf8');
    return (src.match(/APP_VERSION\s*=\s*['"]([^'"]+)/) ?? [])[1] ?? '';
  } catch {
    return '';
  }
})();

function findStage() {
  const base = path.join(ROOT, 'tmp', 'portable');
  if (!fs.existsSync(base) || !CUR_VERSION) return null;
  const dirs = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^podchat-便携-v.+-win-x64$/.test(e.name))
    // ★ 版本必须对得上：旧版本的组装目录不算「已经有包」
    .filter((e) => e.name.includes(`-v${CUR_VERSION}-`))
    .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(base, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return dirs[0] ? path.join(base, dirs[0].name) : null;
}

let STAGE = findStage();
/** 从目录名里抠版本，用来断言「跑的是这一版」 */
// v1.12.0-remote.1：自用 remote 分支的版本号带 `-remote.N` 后缀，目录名也要完整匹配回来。
const stageVersion = () => (/podchat-便携-(v[\d.]+(?:-remote\.\d+)?)-win-x64/.exec(path.basename(STAGE ?? '')) ?? [])[1] ?? 'v?';

const results = [];
function ok(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 工具

function runtimeOf(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'data', '.runtime.json'), 'utf8'));
  } catch {
    return null;
  }
}
async function health(port, timeout = 3000) {
  try {
    const ctl = AbortSignal.timeout(timeout);
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: ctl });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}
function startPkg(dir) {
  const p = spawn(path.join(dir, 'node.exe'), [path.join(dir, 'launcher.mjs')], {
    cwd: dir,
    env: NO_BROWSER,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  return { p, out: () => out };
}
function runLauncher(dir, extra = []) {
  const r = spawnSync(path.join(dir, 'node.exe'), [path.join(dir, 'launcher.mjs'), ...extra], {
    cwd: dir,
    env: NO_BROWSER,
    encoding: 'utf8',
    timeout: 60000,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
async function waitUp(dir, timeout = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const rt = runtimeOf(dir);
    if (rt?.port) {
      const h = await health(rt.port);
      if (h) return { rt, h };
    }
    await sleep(300);
  }
  return null;
}

// ---------------------------------------------------------------- 0. 包在哪

console.log('\n=== v0.16 验收：便携整包 ===\n');
console.log('--- 0. 产物存在性 ---');

if (!STAGE) {
  console.log('[setup] 还没有组装好的便携包，先跑一次 pack-portable --no-build --keep');
  const pack = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-portable.mjs'), '--no-build', '--keep'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (pack.status !== 0) {
    console.log('[setup] 打包失败：\n' + (pack.stdout ?? '') + (pack.stderr ?? ''));
  }
  STAGE = findStage();
}

ok('组装目录存在', fs.existsSync(STAGE), STAGE.replace(ROOT, '.'));
for (const f of ['node.exe', 'dist/server.js', 'dist/web/index.html', 'launcher.mjs', 'start.cmd', 'stop.cmd', 'README-便携版.txt', 'licenses/THIRD-PARTY.md']) {
  ok(`包里有 ${f}`, fs.existsSync(path.join(STAGE, f)), '');
}
/**
 * ★★ v0.21.16（六月 11-28 定）：**以后每个包都必须带更新日志**。
 *   验两层：文件在，且内容确实是从 `docs/UPDATE-NOTES.md` 拷来的（不是空壳 / 不是旧稿）。
 *   ★ 只断言「文件存在」会被一个 0 字节文件骗过去，所以再比一次关键内容。
 *   ★ 2026-12-04：源换成 UPDATE-NOTES.md（给用户看的那份），所以按「有当前版本号 + 有多版」验，
 *     不再钉死具体旧版本名（钉死会让每次发版都要改这条断言）。
 */
ok('★ 包里有「更新日志.md」', fs.existsSync(path.join(STAGE, '更新日志.md')), '');
const packLog = fs.existsSync(path.join(STAGE, '更新日志.md')) ? fs.readFileSync(path.join(STAGE, '更新日志.md'), 'utf8') : '';
const packVer = fs.existsSync(path.join(ROOT, 'apps/server/src/version.ts'))
  ? (fs.readFileSync(path.join(ROOT, 'apps/server/src/version.ts'), 'utf8').match(/APP_VERSION\s*=\s*['"]([^'"]+)/) || [])[1]
  : null;
ok(
  `★★ 更新日志不是空壳（含当前版本 v${packVer} + 至少前两版）`,
  !!packVer && packLog.includes(`## v${packVer}`) && (packLog.match(/^## v/gm) || []).length >= 2,
  `${packLog.split('\n').length} 行`,
);
ok('包里有生产依赖 node_modules', fs.existsSync(path.join(STAGE, 'node_modules', 'fastify')), '');

/**
 * 白名单终检的**独立复验**：不信任打包脚本自己的扫描，这里再扫一遍。
 * ★ 只扫一次「有没有 data/ 或 *.db」是不够的：`-wal` / `-shm` / `master.key` / 日志都漏过。
 */
{
  const bad = [];
  const walk = (dir, rel = '') => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (/^data$/i.test(ent.name) && rel === '') bad.push(r);
        walk(path.join(dir, ent.name), r);
        continue;
      }
      if (/\.db(-wal|-shm)?$/i.test(ent.name) || /^master\.key$/i.test(ent.name) || /\.log$/i.test(ent.name)) bad.push(r);
    }
  };
  walk(STAGE);
  ok('★★ 包里没有任何 data/、*.db*、master.key、*.log', bad.length === 0, bad.slice(0, 5).join(', ') || '干净');
}

// ---------------------------------------------------------------- 1. 换个刁钻路径

console.log('\n--- 1. 解压到「中文 空格 (括号) & 目录」---');
fs.rmSync(SANDBOX, { recursive: true, force: true });
const WEIRD = path.join(SANDBOX, '便携 测试 (2) & 特殊', 'podchat');
fs.mkdirSync(path.dirname(WEIRD), { recursive: true });
fs.cpSync(STAGE, WEIRD, { recursive: true });
ok('复制成功（含中文/空格/括号/&）', fs.existsSync(path.join(WEIRD, 'node.exe')), WEIRD.replace(ROOT, '.'));

const chk = runLauncher(WEIRD, ['--check']);
ok('--check 通过（这个目录可写）', chk.code === 0, chk.out.trim().split('\n').pop());

/**
 * ★ 「机器上不用装 Node」这句话必须能被证伪：
 *   把 PATH 清空再跑一次体检。如果启动器偷偷去调系统的 `node`，这里会直接失败。
 *   （它用的是 `process.execPath` = 包里那个 node.exe，结构上就不该依赖 PATH。）
 */
{
  const r = spawnSync(path.join(WEIRD, 'node.exe'), [path.join(WEIRD, 'launcher.mjs'), '--check'], {
    cwd: WEIRD,
    env: { ...NO_BROWSER, PATH: '', Path: '' },
    encoding: 'utf8',
    timeout: 60000,
  });
  ok('★★ PATH 清空也能跑（证明确实只用包里的 node.exe）', r.status === 0, `code=${r.status} ${String(r.stdout ?? '').trim().split('\n').pop() ?? ''}`);
}

// 负向：少一个文件就不许启动（「拒绝启动」不是「静默换个地方跑」）
{
  const broken = path.join(SANDBOX, 'broken');
  fs.cpSync(STAGE, broken, { recursive: true });
  fs.rmSync(path.join(broken, 'dist', 'server.js'), { force: true });
  const r = runLauncher(broken, ['--check']);
  ok('★★ 包不完整时明确拒绝（退出码 1，不是硬撑）', r.code === 1 && /包不完整|server\.js/.test(r.out), `code=${r.code}`);
  fs.rmSync(broken, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 2. 起服务

console.log('\n--- 2. 起服务（只用包里的 node.exe）---');
const first = startPkg(WEIRD);
const up = await waitUp(WEIRD);
ok('★★ 45 秒内起来了', !!up, up ? `port=${up.rt.port}` : first.out().slice(-300));
if (!up) {
  console.log(first.out());
  process.exit(1);
}
const { rt, h } = up;
/**
 * ★★ 2026-11-25 修的一条**陈旧断言**（不是功能坏了）：
 *   这里原来硬写 `h.schema?.version === 10`。v0.21.9 把 schema 抬到 11 之后
 *   （`db/index.ts` 的 `SCHEMA_VERSION = 11`），这条就一直是红的 ——
 *   只是这套验收慢（约 4 分钟）、平时不全跑，所以漂了一整天没人发现。
 *
 *   **改成从「被验收的那个包」里读**，不再硬编码：
 *   包里的 `dist/server.js` 是多少，就断言起起来的服务报多少。
 *   这样以后再升 schema，这条不会又变红 —— 它验的是「包内代码和运行时一致」，
 *   而「schema 该是几」由 `db/index.ts` 自己说了算（那才是唯一真源）。
 */
function stagedSchemaVersion(dir) {
  try {
    const src = fs.readFileSync(path.join(dir, 'dist', 'server.js'), 'utf8');
    return Number((/SCHEMA_VERSION = (\d+)/.exec(src) ?? [])[1]);
  } catch {
    return NaN;
  }
}
const expectSchema = stagedSchemaVersion(WEIRD);
ok(
  '★ 包里的 SCHEMA_VERSION 解得出来（解不出来下面那条就没意义）',
  Number.isInteger(expectSchema) && expectSchema > 0,
  String(expectSchema),
);
ok(
  `schema.version = ${expectSchema}（从包内 dist 读，不硬编码）`,
  h.schema?.version === expectSchema,
  `期望 ${expectSchema} / 实际 ${h.schema?.version}`,
);
ok(
  `★★ design = ${stageVersion()}（跑的是这一版的代码，不是旧 dist）`,
  h.schema?.design === stageVersion(),
  `${h.schema?.design} vs ${stageVersion()}`,
);
ok('.runtime.json 里的 pid 是活的', (() => {
  try {
    process.kill(rt.pid, 0);
    return true;
  } catch {
    return false;
  }
})(), `pid=${rt.pid}`);
ok('★★ 数据落在包旁边（data/app.db 就在解压目录里）', fs.existsSync(path.join(WEIRD, 'data', 'app.db')), '');
ok('日志落在 data/logs/', fs.existsSync(path.join(WEIRD, 'data', 'logs')), '');

// ---------------------------------------------------------------- 3. 单实例

console.log('\n--- 3. 再双击一次：不许起第二个进程 ---');
{
  const pidBefore = rt.pid;
  const again = runLauncher(WEIRD);
  const pidAfter = runtimeOf(WEIRD)?.pid;
  ok('★★ 第二次只打开浏览器、不起新进程', /已经在跑/.test(again.out) && pidAfter === pidBefore, `pid ${pidBefore} → ${pidAfter}`);
}

// ---------------------------------------------------------------- 4. 聊一句

console.log('\n--- 4. 聊一句（mock，不花钱）---');
const chats = await (await fetch(`http://127.0.0.1:${rt.port}/api/chats`)).json();
const chat = chats.find((c) => c.kind === 'dm') ?? chats[0];
ok('种子会话在（全新安装也能聊）', !!chat, chat?.title ?? '无');
let msgsBefore = [];
if (chat) {
  await fetch(`http://127.0.0.1:${rt.port}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '便携包搬家测试：记住这句话' }),
  });
  await sleep(3500);
  msgsBefore = (await (await fetch(`http://127.0.0.1:${rt.port}/api/chats/${chat.id}/messages?limit=20&read=0`)).json()).messages;
  ok('能发消息、有回复', msgsBefore.length >= 2 && String(msgsBefore[msgsBefore.length - 1]?.body?.text ?? '').length > 0, `${msgsBefore.length} 条`);
}

// ---------------------------------------------------------------- 5. 停

console.log('\n--- 5. 停止 ---');
{
  const r = runLauncher(WEIRD, ['--stop']);
  await sleep(1500);
  const dead = (await health(rt.port, 1200)) === null;
  ok('★★ stop 之后端口不再响应', dead, r.out.trim().split('\n').pop());
  ok('.runtime.json 已清掉', !fs.existsSync(path.join(WEIRD, 'data', '.runtime.json')), '');
}

// ---------------------------------------------------------------- 6. 搬家

console.log('\n--- 6. 整目录搬到另一个路径，数据还在吗 ---');
const MOVED = path.join(SANDBOX, '搬到这里 的 & 目录 (3)', 'podchat');
fs.mkdirSync(path.dirname(MOVED), { recursive: true });
/**
 * ★★ 2026-11-24（v0.21.7）：**搬家要重试**。
 *
 *   并行跑的时候这一条红过：`EPERM: operation not permitted, rename`。
 *   不是逻辑错 —— `--stop` 已经回「已停止」、端口也真的不响应了，
 *   但 Windows 释放文件句柄比进程退出**晚一拍**：包里的 `node.exe` 还在收尾、
 *   或者 `app.db-wal` 还没关，目录里有任何文件被打开，整个目录就 rename 不动。
 *
 *   串行时这一步前面有 1500ms 静默，够它收尾；并行时 CPU 被别套抢着，
 *   那 1500ms 就不够了 —— 这正是评审稿里「并行把测试搞坏」的第 3 条形态。
 *
 *   ★ 为什么是「重试」而不是「加了 sleep」：sleep 是猜多久够，重试是等到真的能搬。
 *     Windows 的锁是**时序**问题，不是「等固定多少毫秒」能解决的。
 *   ★ 为什么不是把它挪进串行车道：它慢是「等」不是「抢」（真解压、真起两个进程），
 *     挪进车道只会让关键路径变长，而根因（句柄没放）还在。
 */
function moveDirWithRetry(from, to, { tries = 40, gapMs = 250 } = {}) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      fs.renameSync(from, to);
      if (i > 0) console.log(`   [搬家] 第 ${i + 1} 次重试成功（Windows 句柄释放要时间）`);
      return { ok: true, tries: i + 1 };
    } catch (e) {
      lastErr = e;
      // 只重试「文件被占用」这一类；真错了（路径不存在 / 没权限）不该重试 40 次
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) return { ok: false, error: `${e.code}: ${e.message}` };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, gapMs);
    }
  }
  return { ok: false, error: `${lastErr?.code}: ${lastErr?.message}（重试 ${tries} 次仍失败）` };
}
const moved = moveDirWithRetry(WEIRD, MOVED);
ok('★ 目录搬得动（Windows 句柄释放后会重试，不是一把梭）', moved.ok, moved.ok ? `第 ${moved.tries} 次成功` : moved.error);
if (!moved.ok) {
  // 搬不动后面的断言全没意义 —— 明说停在这里，别让它变成一串看不懂的红
  console.log(`\n[中止] 搬家失败，后面几条跳过：${moved.error}`);
}
const second = moved.ok ? startPkg(MOVED) : null;
const up2 = moved.ok ? await waitUp(MOVED) : null;
ok('搬完还能起来', !!up2, up2 ? `port=${up2.rt.port}` : second?.out().slice(-300) ?? '（搬家失败，未尝试）');
if (up2) {
  const after = (await (await fetch(`http://127.0.0.1:${up2.rt.port}/api/chats/${chat.id}/messages?limit=20&read=0`)).json()).messages;
  const same = JSON.stringify(after.map((m) => m.body?.text ?? '')) === JSON.stringify(msgsBefore.map((m) => m.body?.text ?? ''));
  ok('★★ 搬家后旧消息一条不少、内容一致', same, `${msgsBefore.length} → ${after.length}`);
  ok('新路径下的 data 就是刚才那份（没重新建库）', fs.existsSync(path.join(MOVED, 'data', 'app.db')), '');
  runLauncher(MOVED, ['--stop']);
  await sleep(1200);
}

// ---------------------------------------------------------------- 收尾

/**
 * ★ 收尾删沙箱也要重试：同一个「Windows 句柄晚一拍」的问题，
 *   否则跑完会留下一个删不干净的 tmp/portable-sandbox，
 *   下次跑「复制到中文路径」那一步可能撞上残留文件（看起来像另一套坏了）。
 */
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(SANDBOX, { recursive: true, force: true });
    break;
  } catch {
    await sleep(300);
  }
}
await sleep(300);

const pass = results.filter(Boolean).length;
console.log(`\n便携包：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
