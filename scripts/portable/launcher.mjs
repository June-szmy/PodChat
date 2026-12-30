// PodChat 便携版启动器（v0.16）
//
// 只干四件事，而且都只用 Node 内置模块（包里本来就有 node.exe）：
//   ① 这个目录能不能写（真写一个文件再删，不看 ACL）
//   ② 是不是已经有一个在跑（读 data/.runtime.json + 打 /api/health 确认，然后只开浏览器）
//   ③ 起服务（DATA_DIR 显式给绝对路径、日志落 data/logs/）
//   ④ 等它真的起来了，按 .runtime.json 里的端口开浏览器
//
// 用法：
//   node.exe launcher.mjs           起服务（前台，Ctrl+C 停）
//   node.exe launcher.mjs --stop    收尸（按 .runtime.json 的 pid，先确认是我们）
//   node.exe launcher.mjs --check   只做体检，不起服务
//
// 设计上的两条硬规矩（评审提的，别改回去）：
//   · **不能静默回落到别的数据目录**。写不了就明说、退出，不替用户换地方 ——
//     「整包拷走」是便携版的承诺，偷偷把 data 挪到 %APPDATA% 等于骗人。
//   · **不能只看 .runtime.json 就信**。端口会被别的程序占，文件也可能是崩溃留下的旧货；
//     读到端口后必须再打一次 /api/health，才算「真的有人在」。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

/**
 * ★ 必须用 fileURLToPath，不能 `new URL(import.meta.url).pathname` ——
 *   后者在中文/空格路径上会给出 `%E4%BE%BF%E6%90%BA%20...` 这种百分号编码，
 *   于是 fs.existsSync 全部判「不存在」，启动器一口咬定「包不完整」。
 *   （第一次自测就撞上了：路径是 `tmp\便携 测试 (2)\`。）
 */
const BASE = path.dirname(fileURLToPath(import.meta.url));
const PORTABLE_CONFIG = path.join(BASE, 'portable.json');
/** ★ v1.19.0：等待服务端优雅停机的上限（严格大于服务端 8_000 ms 硬看门狗，绝不提前 taskkill 截断 WAL checkpoint） */
const SHUTDOWN_WAIT_MS = 10_000;

const argv = process.argv.slice(2);
const args = new Set(argv);
const isPrintConfig = args.has('--print-config');

// ---------------------------------------------------------------- --print-config（只读）
//
// 给桌面壳与验收用的**唯一配置解析口径**：stdout 只有一行 JSON，无 banner。
// 与旧入口（--stop / --check / 主流程）不同：这里对 portable.json **严格**，
// 坏文件不静默回落默认 —— 否则壳会把「用户写了坏配置」误当成「默认目录」。
// 只读：不预检、不起服务、不开浏览器、不写文件、不删 .runtime.json。

function resolvePrintConfig() {
  const envRaw = process.env.DATA_DIR;
  if (typeof envRaw === 'string' && envRaw.trim()) {
    return { ok: true, dataDir: path.resolve(BASE, envRaw.trim()), configSource: 'env' };
  }

  let raw;
  try {
    raw = fs.readFileSync(PORTABLE_CONFIG, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { ok: true, dataDir: path.join(BASE, 'data'), configSource: 'default' };
    }
    return { ok: false, message: `读取 portable.json 失败：${e?.message ?? String(e)}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, message: `portable.json 不是合法 JSON：${e?.message ?? String(e)}` };
  }
  // ★ 顶层必须是非数组对象；`[]` / `null` / 字符串都是坏配置，不回落默认。
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'portable.json 顶层必须是对象' };
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'dataDir')) {
    if (typeof parsed.dataDir !== 'string' || !parsed.dataDir.trim()) {
      return { ok: false, message: 'portable.json 的 dataDir 必须是非空字符串' };
    }
    return { ok: true, dataDir: path.resolve(BASE, parsed.dataDir.trim()), configSource: 'portable' };
  }
  return { ok: true, dataDir: path.join(BASE, 'data'), configSource: 'default' };
}

function emitPrintConfig() {
  const resolved = resolvePrintConfig();
  if (!resolved.ok) {
    const line = JSON.stringify({ ok: false, error: 'PORTABLE_CONFIG_INVALID', message: resolved.message });
    fs.writeSync(1, line + '\n');
    process.exit(2);
  }
  const dataDir = resolved.dataDir;
  const line = JSON.stringify({
    ok: true,
    root: BASE,
    node: path.join(BASE, 'node.exe'),
    server: path.join(BASE, 'dist', 'server.js'),
    dataDir,
    runtimeFile: path.join(dataDir, '.runtime.json'),
    logDir: path.join(dataDir, 'logs'),
    configSource: resolved.configSource,
  });
  fs.writeSync(1, line + '\n');
  process.exit(0);
}

function readPortableConfig() {
  try {
    const raw = fs.readFileSync(PORTABLE_CONFIG, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 目录解析优先级：process.env.DATA_DIR > 同目录 portable.json(dataDir) > 默认 ./data */
function resolveDataDir() {
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
    const envDir = process.env.DATA_DIR.trim();
    return path.isAbsolute(envDir) ? envDir : path.resolve(BASE, envDir);
  }
  const cfg = readPortableConfig();
  if (cfg && typeof cfg.dataDir === 'string' && cfg.dataDir.trim()) {
    const raw = cfg.dataDir.trim();
    return path.isAbsolute(raw) ? raw : path.resolve(BASE, raw);
  }
  return path.join(BASE, 'data');
}

if (isPrintConfig) emitPrintConfig();

const DATA = resolveDataDir();
const LOGS = path.join(DATA, 'logs');
const RUNTIME = path.join(DATA, '.runtime.json');
const SERVER = path.join(BASE, 'dist', 'server.js');

const isStop = args.has('--stop');
const isCheck = args.has('--check');
const setupIdx = argv.indexOf('--setup');
const isSetup = setupIdx >= 0;

/** 控制台统一 UTF-8：中文在 GBK 终端里会变成「宸插惎鍔?」这种 */
try {
  if (process.stdout.isTTY) process.stdout.write('');
} catch {
  /* ignore */
}

function say(line = '') {
  process.stdout.write(line + '\n');
}
function bar() {
  say('='.repeat(56));
}
function fatal(title, lines = [], code = 1) {
  bar();
  say('  ✗ ' + title);
  for (const l of lines) say('    ' + l);
  bar();
  process.exit(code);
}

// ---------------------------------------------------------------- ① 可写检测

/**
 * 真写一个临时文件再删。
 * ★ 为什么不用 `fs.access(W_OK)`：Windows 上 ACL 允许 ≠ 真能写
 *   （只读属性、杀软拦截、盘满、OneDrive 占位文件都会让 access 说谎）。
 */
function canWrite(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.rmSync(probe, { force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------- ② 单实例

/** 服务活着吗？只信 HTTP，不信文件 */
function healthAt(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          resolve(j?.ok === true ? j : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function pidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程在，只是不归我们管；也算活着
    return e.code === 'EPERM';
  }
}

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME, 'utf8'));
  } catch {
    return null;
  }
}

/** 已经在跑的话返回地址；否则 null（顺手把陈旧的 .runtime.json 清掉） */
async function alreadyRunning() {
  const rt = readRuntime();
  if (!rt) return null;
  const healthy = rt.port ? await healthAt(rt.port) : null;
  if (healthy && pidAlive(rt.pid)) {
    /**
     * ★★ v1.9.3（C10）：**比身份**，不只比「端口上有应答」。
     *
     *   实测（`tmp/probe-dualbind-wild.mjs`）：A 绑 `0.0.0.0:2333`、B 再绑 `127.0.0.1:2333`
     *   两个都 bind 成功，而请求 127.0.0.1 只会打到 A —— 后起的 B 收不到请求，
     *   却已经把 `.runtime.json` 覆盖成自己的 pid。老判据（文件里的 pid 活着 + 端口有应答）
     *   于是「以为在跑」，`--stop` 杀的也是 B。
     *   `/api/health` 现在回 `pid` / `instanceId`，可以直接问「回答我的是哪一个」。
     */
    const answeredBy = typeof healthy.pid === 'number' ? healthy.pid : null;
    const sameInstance =
      answeredBy === null
        ? true // ★ 老版本服务端不报 pid：退回老口径（否则升级前的老包会被判成双实例）
        : answeredBy === rt.pid && (!healthy.instanceId || !rt.instanceId || healthy.instanceId === rt.instanceId);
    return {
      url: rt.url ?? `http://127.0.0.1:${rt.port}`,
      port: rt.port,
      pid: rt.pid,
      answeredBy,
      instanceId: healthy.instanceId ?? rt.instanceId ?? null,
      instanceMismatch: !sameInstance,
      version: healthy.version,
      design: healthy.schema?.design,
    };
  }
  // 文件在、人不在 → 陈旧标记
  try {
    fs.rmSync(RUNTIME, { force: true });
  } catch {
    /* ignore */
  }
  return null;
}

function openBrowser(url) {
  // ★ 验收/无人值守用：PODCHAT_NO_BROWSER=1 时不真的开浏览器
  if (process.env.PODCHAT_NO_BROWSER === '1') {
    say(`  （PODCHAT_NO_BROWSER=1，没有打开浏览器）`);
    return true;
  }
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 体检

function preflight() {
  const problems = [];
  if (!fs.existsSync(path.join(BASE, 'node.exe')) && process.platform === 'win32') {
    problems.push('包里没有 node.exe —— 这不是完整的便携包');
  }
  if (!fs.existsSync(SERVER)) problems.push('包里没有 dist/server.js —— 先跑 npm run build 再打包');
  if (!fs.existsSync(path.join(BASE, 'node_modules'))) {
    problems.push('包里没有 node_modules —— 便携包必须自带生产依赖');
  }
  return problems;
}

// ---------------------------------------------------------------- --stop

/** ★ v1.19.0：向本机服务端发优雅关机请求（带 X-PodChat-Shutdown-Token，绝不带 Origin） */
function requestApiShutdown(rt, timeoutMs = 3_000) {
  if (!rt?.port || !rt?.shutdownToken) return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: rt.port,
        path: '/api/shutdown',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'X-PodChat-Shutdown-Token': String(rt.shutdownToken),
          'Content-Length': '0',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 202 || res.statusCode === 200));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function waitPidExit(pid, timeoutMs = SHUTDOWN_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !pidAlive(pid);
}

async function setup() {
  bar();
  say('  PodChat 便携版 · 数据目录配置（portable.json）');
  bar();
  const nextArg = argv[setupIdx + 1];
  let chosen = nextArg && !nextArg.startsWith('--') ? nextArg.trim() : '';
  if (!chosen) {
    const cur = readPortableConfig()?.dataDir ?? './data';
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(`  请输入数据目录路径（回车沿用 ${cur}）：`);
      chosen = answer.trim() || cur;
    } finally {
      rl.close();
    }
  }
  const resolved = path.isAbsolute(chosen) ? chosen : path.resolve(BASE, chosen);
  const w = canWrite(resolved);
  if (!w.ok) {
    fatal('目标数据目录不可写', [`路径：${resolved}`, `错误：${w.error}`]);
  }
  fs.writeFileSync(PORTABLE_CONFIG, JSON.stringify({ dataDir: chosen }, null, 2) + '\n', 'utf8');
  say(`  ✓ 已写入 ${PORTABLE_CONFIG}`);
  say(`    dataDir = ${chosen}`);
  say(`    解析路径 = ${resolved}`);
  process.exit(0);
}

/**
 * 收尸一个 pid（先确认活着，再 taskkill /T /F；非 Windows 走 SIGTERM）。
 * 返回 true = 命令发出去了（不保证已经死透）。
 */
function killPid(pid) {
  if (!pidAlive(pid)) return false;
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) return true;
  }
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

async function stop() {
  const rt = readRuntime();
  if (!rt) {
    say('没有 .runtime.json，看起来没在跑。');
    process.exit(0);
  }
  const healthy = await healthAt(rt.port);
  if (!healthy) {
    try {
      fs.rmSync(RUNTIME, { force: true });
    } catch {
      /* ignore */
    }
    say('端口上没有 PodChat 在响应，已清掉陈旧的 .runtime.json。');
    process.exit(0);
  }
  /**
   * ★ 只按端口杀会误伤（端口可能是别的程序占的）。
   *   这里先确认这个端口上真的是 PodChat，再按 **pid** 杀，并校验 pid 还活着。
   *
   * ★★ v1.9.3（C10）：**只收这个数据目录记的那个实例**（`rt.pid`），不按「谁在应答」杀。
   *
   *   同端口并存时（`0.0.0.0` 一个、`127.0.0.1` 另一个），**新连接会打到后绑的那个、
   *   老连接留在先绑的那个** —— 于是「端口上应答的」可能是**另一个包**的实例。
   *   拿这个包的 `stop.cmd` 去杀它，等于把别人家的实例杀了（那边可能正在服务用户）。
   *   所以只收自己的，并把「端口上还有谁」如实报出来，让用户自己决定。
   */
  const answeredBy = typeof healthy.pid === 'number' ? healthy.pid : null;
  if (answeredBy !== null && answeredBy !== rt.pid) {
    say(`  ⚠ 端口 ${rt.port} 上应答的是 pid ${answeredBy}，不是这个实例记的 pid ${rt.pid}`);
    say('    两个实例同时开着时，它们的**数据目录不是同一个**；我只收这个目录里的实例。');
  }
  if (!pidAlive(rt.pid)) {
    say(`端口 ${rt.port} 上有服务，但 pid ${rt.pid} 不在了 —— 可能有别的进程占着这个端口，我没动它。`);
    process.exit(1);
  }
  say(`正在优雅停止 PodChat（pid ${rt.pid}，端口 ${rt.port}）…`);
  if (rt.port && rt.shutdownToken && (answeredBy === null || answeredBy === rt.pid)) {
    const accepted = await requestApiShutdown(rt);
    if (accepted) {
      const dead = await waitPidExit(rt.pid, SHUTDOWN_WAIT_MS);
      if (dead) {
        try {
          fs.rmSync(RUNTIME, { force: true });
        } catch {
          /* ignore */
        }
        say('已优雅停止。');
        process.exit(0);
      }
      say(`  ⚠ 等待优雅停机超过 ${SHUTDOWN_WAIT_MS}ms，转入强制停止…`);
    }
  }
  killPid(rt.pid);
  // 等端口真的释放
  for (let i = 0; i < 20; i++) {
    await new Promise((r2) => setTimeout(r2, 250));
    if (!pidAlive(rt.pid) || !(await healthAt(rt.port, 300))) {
      try {
        fs.rmSync(RUNTIME, { force: true });
      } catch {
        /* ignore */
      }
      say('已停止。');
      process.exit(0);
    }
  }
  /**
   * ★ 还在响：多半是端口被**另一个实例**接着（不是我们这个）。只报名字，不动它 ——
   *   那不是这个数据目录的实例，杀了会误伤。用户想收那个，得去它自己的包里执行 stop。
   */
  const left = await healthAt(rt.port, 400);
  const leftPid = typeof left?.pid === 'number' ? left.pid : null;
  if (leftPid && leftPid !== rt.pid) {
    say(`这个目录里的实例已收掉，但端口 ${rt.port} 还在响应 —— 应答的是 pid ${leftPid}，不是这个包起的，我没动它。`);
    say('  要收它，请到它自己的包里执行 stop.cmd；只想用这个包的话，换个端口起也行（端口被占会自动顺延）。');
  } else {
    say('发过停止信号，但端口还在响应 —— 可能没死透，再执行一次 stop.cmd。');
  }
  process.exit(1);
}

// ---------------------------------------------------------------- 主流程

async function main() {
  bar();
  say('  PodChat 便携版');
  say('  ' + BASE);
  bar();

  const problems = preflight();
  if (problems.length) fatal('包不完整', problems);

  if (isCheck) {
    const w = canWrite(DATA);
    say(`  可写检测：${w.ok ? '通过' : '失败 — ' + w.error}`);
    const running = await alreadyRunning();
    if (!running) say('  运行状态：没在跑');
    else if (running.instanceMismatch) {
      say(`  运行状态：⚠ 双实例 —— 端口 ${running.port} 上应答的是 pid ${running.answeredBy}，`);
      say(`            .runtime.json 记的是 pid ${running.pid}（两个进程都在，数据会被两边写）`);
    } else say(`  运行状态：在跑（端口 ${running.port}，pid ${running.pid}）`);
    process.exit(w.ok ? 0 : 1);
  }

  // ② 已经在跑就只开浏览器（防止双开抢写 SQLite）
  const running = await alreadyRunning();
  if (running) {
    /**
     * ★★ v1.9.3（C10）：端口上应答的不是 `.runtime.json` 记的那个进程 → **两个实例并存**。
     *   这时既不能当「在跑」开浏览器（用户会以为是同一个），也不能再起第三个进程。
     *   （实测形态：0.0.0.0 模式的那个先绑，127.0.0.1 模式的后绑也成功，但收不到请求。）
     */
    if (running.instanceMismatch) {
      bar();
      say('  ✗ 检测到两个 PodChat 实例同时开着');
      say(`    端口 ${running.port} 上应答的是 pid ${running.answeredBy}`);
      say(`    而 .runtime.json 记的是 pid ${running.pid}`);
      say('');
      say('    同一个数据目录被两个进程写，SQLite 会出问题。先把它们收掉再起：');
      say('      node.exe launcher.mjs --stop');
      bar();
      process.exit(1);
    }
    say(`  已经在跑了（端口 ${running.port}，pid ${running.pid}，${running.design ?? ''}）`);
    say('  这次只把浏览器打开，不会再起一个进程。');
    openBrowser(running.url);
    process.exit(0);
  }

  // ① 可写
  const w = canWrite(DATA);
  if (!w.ok) {
    fatal('这个目录不能写', [
      `路径：${BASE}`,
      `错误：${w.error}`,
      '',
      '便携版**不会**偷偷把数据挪到别处（那样你拷走这个文件夹时数据就丢了）。',
      '请把整个 podchat 文件夹移到这些位置再双击 start.cmd：',
      '  · 桌面 / D 盘 / U 盘根目录',
      '  · 别放在 C:\\Program Files、别放在只读盘、别放在 OneDrive 同步目录',
    ]);
  }
  if (/onedrive/i.test(BASE)) {
    say('  ⚠ 这个目录在 OneDrive 同步范围里。');
    say('    运行中的 SQLite 被同步会让数据库出现「冲突副本」，可能损坏。建议挪到非同步目录。');
    say('');
  }

  try {
    fs.mkdirSync(LOGS, { recursive: true });
  } catch {
    /* 日志目录建不出来不该拖垮启动 */
  }
  const outLog = path.join(LOGS, 'podchat.out.log');
  const errLog = path.join(LOGS, 'podchat.err.log');

  /**
   * ③ 起服务。
   *   · DATA_DIR 传**绝对路径**（服务端也兜了相对路径，但启动器不该依赖那个兜底）
   *   · 日志落 data/logs/，不落临时目录 —— 出问题时日志要跟着包走
   */
  const child = spawn(process.execPath, [SERVER], {
    cwd: BASE,
    env: { ...process.env, DATA_DIR: DATA },
    stdio: ['ignore', fs.openSync(outLog, 'a'), fs.openSync(errLog, 'a')],
    windowsHide: true,
  });

  let exited = false;
  child.on('exit', (code) => {
    exited = true;
    if (code !== 0 && code !== null) {
      say('');
      bar();
      say(`  ✗ 服务退出了（code ${code}）`);
      say(`    看日志：${errLog}`);
      bar();
    }
  });

  // ④ 等它起来：读 .runtime.json（服务写），再打 health 确认
  const deadline = Date.now() + 45_000;
  let info = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    if (exited) break;
    const rt = readRuntime();
    if (!rt?.port) continue;
    const h = await healthAt(rt.port);
    if (h) {
      info = { port: rt.port, url: rt.url ?? `http://127.0.0.1:${rt.port}`, design: h.schema?.design };
      break;
    }
  }

  if (!info) {
    bar();
    say('  ✗ 服务没能在 45 秒内起来');
    say(`    日志：${errLog}`);
    say('    常见原因：端口全被占 / 数据目录里的库坏了 / 杀软拦了 node.exe');
    bar();
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    process.exit(1);
  }

  bar();
  say(`  ✓ 起来了：${info.url}`);
  say(`    按 Ctrl+C 停止（或者双击 stop.cmd）`);
  say('    ★ 这个窗口别直接点右上角关 —— 关掉服务就停了');
  bar();
  openBrowser(info.url);

  let stopping = false;
  const bye = () => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      say('\n  正在优雅停止…');
      const rt = readRuntime();
      let stopped = false;
      if (rt?.port && rt?.shutdownToken && (!rt.pid || rt.pid === child.pid)) {
        const accepted = await requestApiShutdown(rt);
        if (accepted) {
          stopped = await waitPidExit(child.pid, SHUTDOWN_WAIT_MS);
        }
      }
      if (!stopped && !exited && pidAlive(child.pid)) {
        killPid(child.pid);
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
      try {
        fs.rmSync(RUNTIME, { force: true });
      } catch {
        /* ignore */
      }
      process.exit(0);
    })();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  child.on('exit', () => {
    try {
      fs.rmSync(RUNTIME, { force: true });
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
}

if (isSetup) {
  await setup();
} else if (isStop) {
  await stop();
} else {
  await main();
}
