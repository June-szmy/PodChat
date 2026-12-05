// v1.4.1 验收 · 额外只读区的大小写误判（v0.21.18 junction 闸的副作用）
//
// 现象（2026-12-05 评审群里三个 agent 同时踩到）：
//   list_dir('extra/docs') 全失败，报「目录不在了，或者被换成了符号链接/junction」。
//   但 D:\podchat\docs 明明在（Windows 路径大小写不敏感）。
//
// 根因：files.ts 的 junction 防洞检查是
//     realpathNearest(cfg.path) !== path.resolve(cfg.path)
//   `cfg.path` 存的是挂载时用户填的写法（这里是 D:\podchat\docs，全小写），
//   而 `realpathSync.native()` 回的是**磁盘上的真实大小写**（D:\PodChat\docs）。
//   Windows 上两者指向同一个目录，严格比较却不相等 → 误判成「被换成了 junction」。
//
// ★ 为什么这道闸不能直接删：它防的是真洞（挂载点后来被换成 junction 指向别处，
//   配置期的「不许挂 data 目录」会被绕过）。所以要修的是**比较方式**，不是删掉检查。
//
// 验什么：
//   ① 磁盘真实大小写 == 配置全小写 → 必须能读（现在会误报）
//   ② 磁盘真实大小写 == 配置全大写 → 必须能读
//   ③ 配置本身就是真实大小写 → 必须能读（基线，别修坏了）
//   ④ 挂载点真的被换成 junction → 必须仍然拒（这道闸的核心职责，不能被修软化）
//   ⑤ 静态断言：那一行比较用了大小写归一（防止有人改回去）
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-extra-case.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'extra-case-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

const { getDb } = await import('../apps/server/src/db/index.ts');
getDb();

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? 'Δ OK' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

// 起一个隔离服务（挂载/读都要走真路由）
const env = { ...process.env, DATA_DIR: DATA, PORT: String(PORT) };
const srv = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/main.ts'], {
  cwd: ROOT,
  env,
  stdio: 'ignore',
});
const waitUp = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

const api = async (p, init) => {
  const r = await fetch(`${BASE}${p}`, init);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
};

try {
  if (!(await waitUp())) throw new Error('服务没起来');

  // ★ 每种大小写用**各自的目录** —— 同一个目录挂第二个别名会被「这个目录已经挂过了」挡掉，
  //   那是另一条正确行为，不该混进这套来测。
  const mkCase = (name) => {
    const d = path.join(ROOT, 'tmp', 'ext-case-docs', name, 'CaseDocs');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'hello.md'), '# 大小写测试\n', 'utf8');
    return fs.realpathSync.native(d);
  };
  const realCasedLower = mkCase('a'); // 真实大小写含大写
  const realCasedUpper = mkCase('b');
  const realCasedExact = mkCase('c');
  const lower = realCasedLower.toLowerCase();
  const upper = realCasedUpper.toUpperCase();
  const exact = realCasedExact;


  console.log('\n--- ① 库里存着旧的小写路径（真实场景：D:\\podchat\\docs）---');
  console.log(`  配置: ${lower}\n  磁盘: ${realCasedLower}`);
  {
    // ★★ 关键：新挂载会被 validateExtraPath 归一成 realpath，所以「挂一个全小写」测不出这个 bug。
    //   真实场景是**库里早就存着非规范大小写的旧配置**（D:\podchat\docs 是先挂的，
    //   后来目录改名成 PodChat / 或当初就是那么写的）。这里直接往库里注入那条旧数据，
    //   完全复现活库状态，再走真实的读路径。
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const row = db.prepare("SELECT value_plain FROM settings WHERE key='files.extra_roots'").get();
    const cur = row?.value_plain ? JSON.parse(row.value_plain) : { roots: [] };
    cur.roots = [
      ...(cur.roots ?? []).filter((x) => x.alias !== 'legacy'),
      { alias: 'legacy', path: lower }, // ← 旧写法，非真实大小写
    ];
    if (row) db.prepare("UPDATE settings SET value_plain=? WHERE key='files.extra_roots'").run(JSON.stringify(cur));
    else db.prepare("INSERT INTO settings (key,value_plain) VALUES (?,?)").run('files.extra_roots', JSON.stringify(cur));
    db.close();

    const pv = await api('/api/files/preview?path=' + encodeURIComponent('extra/legacy/hello.md'));
    ok('★★ 旧的小写配置仍能读到文件（现在误报 not_found）', pv.status === 200 && pv.ok !== false, `status=${pv.status} ${pv.error ?? ''}`);

    const ls = await api('/api/files/extra-roots');
    const saved = (ls.roots ?? []).find((r) => r.alias === 'legacy');
    ok('★ exists 报 true（不是「目录不在了」）', saved && saved.exists === true, saved ? String(saved.exists) : '(没找到)');
  }

  console.log('\n--- ② 新挂载时归一（防止再产生旧格式）---');
  {
    const add = await api('/api/files/extra-roots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'upper', path: upper }),
    });
    ok('挂载成功', add.ok === true || add.status === 200, JSON.stringify(add).slice(0, 120));
    const ls = await api('/api/files/extra-roots');
    const saved = (ls.roots ?? []).find((r) => r.alias === 'upper');
    ok('★ 存的是磁盘真实大小写', saved && saved.path === realCasedUpper, saved ? saved.path : '(没找到)');
    const pv = await api('/api/files/preview?path=' + encodeURIComponent('extra/upper/hello.md'));
    ok('大写入参也能读到文件', pv.status === 200 && pv.ok !== false, `status=${pv.status} ${pv.error ?? ''}`);
  }

  console.log('\n--- ③ 基线：配置就是真实大小写 ---');
  {
    const add = await api('/api/files/extra-roots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'exact', path: exact }),
    });
    ok('挂载成功', add.ok === true || add.status === 200, JSON.stringify(add).slice(0, 120));
    const pv = await api('/api/files/preview?path=' + encodeURIComponent('extra/exact/hello.md'));
    ok('读得到（别把基线修坏了）', pv.status === 200 && pv.ok !== false, `status=${pv.status} ${pv.error ?? ''}`);
  }

  console.log('\n--- ④ 核心职责：挂载点真被换成 junction 必须仍然拒 ---');
  {
    const linkDir = path.join(ROOT, 'tmp', 'ext-case-docs', 'mount-link');
    const target = path.join(ROOT, 'tmp', 'ext-case-docs', 'outside-secret');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'secret.txt'), 'TOP SECRET\n', 'utf8');

    const add = await api('/api/files/extra-roots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias: 'hacked', path: target }),
    });
    ok('先正常挂载一个真目录', add.ok === true || add.status === 200, JSON.stringify(add).slice(0, 120));

    // 把它换成指向别处的链接（Windows 用 mklink /J，Node symlink 在 tmp 会 ENOENT）
    let made = false;
    try {
      fs.symlinkSync(linkDir, linkDir + '_x', 'junction');
      fs.rmSync(linkDir + '_x', { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(linkDir, { recursive: true, force: true });
      const r = spawn('cmd', ['/c', 'mklink', '/J', linkDir, target], { stdio: 'ignore' });
      await new Promise((res) => r.on('close', res));
      made = fs.existsSync(linkDir);
    } catch {}

    if (!made) {
      console.log('[SKIP] ④ 本机建不了 junction');
    } else {
      // 把配置指向那个链接（模拟「配置是好的、目录后来被换掉」）
      const rootsFile = path.join(DATA, 'app.db');
      // 直接改库更贴近真实（绕过 validateExtraPath 的归一）
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(rootsFile);
      const row = db.prepare("SELECT value_plain FROM settings WHERE key='files.extra_roots'").get();
      const cur = JSON.parse(row.value_plain);
      cur.roots = cur.roots.map((x) => (x.alias === 'hacked' ? { ...x, path: linkDir } : x));
      db.prepare("UPDATE settings SET value_plain=? WHERE key='files.extra_roots'").run(JSON.stringify(cur));
      db.close();

      const pv = await api('/api/files/preview?path=' + encodeURIComponent('extra/hacked/secret.txt'));
      const rejected = pv.status !== 200 || pv.ok === false;
      ok('★★ 被换成 junction 后读不到（这道闸不能因为修大小写而软化）', rejected, `status=${pv.status} ${pv.error ?? ''}`);
    }
  }

  console.log('\n--- ⑤ 静态断言：比较方式必须是大小写归一 ---');
  {
    const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'files.ts'), 'utf8');
    // ★ 只取**代码行**：注释里也写着 `realpathNearest(cfg.path)`，全文 indexOf 会命中注释。
    const codeLine = src.split(/\r?\n/).find((l) => /^\s*if \(realpathNearest\(cfg\.path\)/.test(l)) ?? '';
    ok('★★ 那道闸所在的行用了 toLowerCase（Windows 路径大小写不敏感）', /toLowerCase\(\)/.test(codeLine), codeLine.trim().slice(0, 110) || '(没找到 if 行)');
    ok('★ 两边都归一了（不是只归一一边）', (codeLine.match(/toLowerCase\(\)/g) ?? []).length >= 2, codeLine.trim().slice(0, 110));
    ok('★ 闸还在（没被整段删掉）', /not_found.*junction|junction.*not_found/.test(src), '');
  }
} catch (e) {
  ok('整套跑完没炸', false, String(e && e.message));
} finally {
  try { srv.kill(); } catch {}
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n额外只读区大小写：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log(JSON.stringify(results.filter((r) => !r.ok), null, 1));
  process.exit(1);
}
