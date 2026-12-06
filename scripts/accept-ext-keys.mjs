// accept-ext-keys —— v1.5.1 外部钥匙三件（A1 取钥匙脚本 / A2 409 闸门 / A3 冲突面板 / A5 列表过滤）
//
// 为什么单独一套：这三件都落在「同一把钥匙」这件事上，任何一件坏了都表现为
// 「钥匙列表越堆越长」或「拿不到钥匙」，分散在别的套件里测不到。
//
// 覆盖：
//   ① 409 闸门（连发两把 / force / 撤销后 / 不同 agent / 不泄露 / 并发 / 重启后）
//   ② 前端接住（pickKeyConflict + KeyConflictPanel 真渲染）
//   ③ 列表默认隐藏已撤销（visibleKeys / revokedCount / KeyList + RevokedToggle 真渲染）
//   ④ 取钥匙脚本（env 覆盖 / 默认不打明文 / 缺凭据报错 / --help）
//
// ★ 本套件**不读真凭据**：脚本断言全部走临时 env 与临时 homedir，夹具里只有假 key。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-ext-keys.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement as h } from 'react';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-keys-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14691);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const json = (b) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

// ---------------------------------------------------------------- 起服务
let child = null;
async function startServer() {
  child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let boot = '';
  child.stdout.on('data', (d) => (boot += d));
  child.stderr.on('data', (d) => (boot += d));
  for (let i = 0; i < 150; i++) {
    try {
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  throw new Error(`服务没起来：${boot.slice(-400)}`);
}
async function stopServer() {
  if (!child) return;
  child.kill();
  child = null;
  await sleep(250);
}

const mkAgent = async (label) => {
  const r = await api('/api/agents', { method: 'POST', ...json({ name: label, handle: uniqueHandle(label), kind: 'external' }) });
  return r.body.id;
};
const issue = (agentId, extra = {}) => api('/api/external/keys', { method: 'POST', ...json({ agentId, ...extra }) });
const listKeys = async () => (await api('/api/external/keys')).body.keys;

let ready = null;
try {
  ready = await startServer();
  ok('服务起来（schema 14）', ready?.schema?.version === 14, JSON.stringify(ready?.schema?.version));

  // ---------------------------------------------------------------- ① 409 闸门
  console.log('\n--- ① 409 闸门 ---');
  const A = await mkAgent('keyA');
  const B = await mkAgent('keyB');

  const k1 = await issue(A, { name: '第一把' });
  ok('无钥匙的 agent 发第一把 → 200', k1.status === 200 && !!k1.body?.secret, JSON.stringify(k1.status));
  const prefix1 = k1.body?.key?.prefix ?? '';

  const k2 = await issue(A, { name: '第二把' });
  ok(
    '★ 连发第二把 → 409 EXT_KEY_EXISTS，回执带已有前缀',
    k2.status === 409 && k2.body?.error === 'EXT_KEY_EXISTS' && k2.body?.existing?.[0]?.prefix === prefix1,
    JSON.stringify({ status: k2.status, error: k2.body?.error, prefix: k2.body?.existing?.[0]?.prefix }),
  );

  const k3 = await issue(A, { name: '硬发', force: true });
  ok('带 force:true → 200', k3.status === 200 && !!k3.body?.secret, JSON.stringify(k3.status));

  let keys = await listKeys();
  const firstAlive = keys.find((k) => k.id === k1.body.key.id);
  ok('★ force 不会撤销旧钥匙（旧 key 仍活着）', firstAlive && firstAlive.revokedAt == null, JSON.stringify(firstAlive?.revokedAt));

  const conflictText = JSON.stringify(k2.body);
  ok('409 回执不泄露 key_hash / secret', !/key_hash|keyHash|"secret"/.test(conflictText), conflictText.slice(0, 120));

  // 撤销掉 A 的全部活钥匙 → 应该可以再发
  for (const k of (await listKeys()).filter((x) => x.agentId === A && x.revokedAt == null)) {
    await api(`/api/external/keys/${k.id}`, { method: 'DELETE' });
  }
  const k4 = await issue(A);
  ok('撤销后再发 → 200（已撤销的不算「已有」）', k4.status === 200, JSON.stringify(k4.status));

  const kB = await issue(B);
  ok('不同 agent 各发一把 → 都 200', kB.status === 200, JSON.stringify(kB.status));

  // 并发：新 agent 同时发两把 → 恰好一个 200 一个 409
  const C = await mkAgent('keyC');
  const race = await Promise.all([issue(C), issue(C)]);
  const codes = race.map((r) => r.status).sort();
  ok(
    '★★ 并发两把 → 恰好一个 200、一个 409（判重与插入同一同步段）',
    codes[0] === 200 && codes[1] === 409,
    JSON.stringify(codes),
  );

  // 重启后判据仍在（读库，不是进程内内存）
  await stopServer();
  await startServer();
  const afterRestart = await issue(B);
  ok('★ 重启后判据仍生效（同一 agent 再发仍 409）', afterRestart.status === 409, JSON.stringify(afterRestart.status));

  // ---------------------------------------------------------------- ② 前端接住冲突
  console.log('\n--- ② 冲突面板（真渲染）---');
  const dir = fs.mkdtempSync(path.join(ROOT, 'tmp', 'extkeys-ui-'));
  try {
    await build({
      entryPoints: [
        path.join(ROOT, 'apps/web/src/lib/extkeys.ts'),
        path.join(ROOT, 'apps/web/src/components/KeyConflictPanel.tsx'),
        path.join(ROOT, 'apps/web/src/components/KeyList.tsx'),
        path.join(ROOT, 'apps/web/src/components/RevokedToggle.tsx'),
      ],
      outdir: dir,
      // ★ 四个入口分散在 lib/ 与 components/，不写 outbase 时 esbuild 会按公共祖先
      //   （apps/web/src）建子目录，产物变成 lib/extkeys.mjs —— 下面 import 会找不到文件
      outbase: path.join(ROOT, 'apps/web/src'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      loader: { '.module.css': 'local-css' },
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      logLevel: 'silent',
      outExtension: { '.js': '.mjs' },
    });
    const lib = await import(pathToFileURL(path.join(dir, 'lib', 'extkeys.mjs')).href);
    const { KeyConflictPanel } = await import(pathToFileURL(path.join(dir, 'components', 'KeyConflictPanel.mjs')).href);
    const { KeyList } = await import(pathToFileURL(path.join(dir, 'components', 'KeyList.mjs')).href);
    const { RevokedToggle } = await import(pathToFileURL(path.join(dir, 'components', 'RevokedToggle.mjs')).href);

    const hit = lib.pickKeyConflict(409, { error: 'EXT_KEY_EXISTS', existing: [{ id: 'x', prefix: 'pk_ext_ab12cd', name: '旧', createdAt: 1, lastUsedAt: null }] });
    ok('★ pickKeyConflict(409) → conflict 且带出已有钥匙', hit.conflict === true && hit.existing.length === 1, JSON.stringify(hit));
    ok(
      'pickKeyConflict(200) / (400) → 不算冲突',
      lib.pickKeyConflict(200, { key: {} }).conflict === false && lib.pickKeyConflict(400, { error: 'EXT_BAD_REQUEST' }).conflict === false,
    );

    const panelHtml = renderToStaticMarkup(
      h(KeyConflictPanel, { existing: [{ prefix: 'pk_ext_ab12cd', name: '笔记本', lastUsedAt: null }], onForce: () => {} }),
    );
    ok('★ 冲突面板画出前缀与「仍要新建」', panelHtml.includes('pk_ext_ab12cd') && panelHtml.includes('仍要新建'), panelHtml.slice(0, 160));
    ok(
      '★ 冲突面板不放明文（前缀之后无 ≥8 位字符）',
      !/pk_ext_[A-Za-z0-9_-]{8,}/.test(panelHtml),
      panelHtml.match(/pk_ext_[A-Za-z0-9_-]*/)?.[0] ?? '',
    );

    // ---------------------------------------------------------------- ③ 列表默认隐藏已撤销
    console.log('\n--- ③ 列表默认隐藏已撤销 ---');
    const rows = [
      { id: '1', agentId: 'a', prefix: 'pk_ext_aaaaaa', name: null, createdAt: 1, lastUsedAt: null, revokedAt: null, revokedReason: null },
      { id: '2', agentId: 'a', prefix: 'pk_ext_bbbbbb', name: null, createdAt: 2, lastUsedAt: null, revokedAt: 123, revokedReason: 'manual' },
      { id: '3', agentId: 'a', prefix: 'pk_ext_cccccc', name: null, createdAt: 3, lastUsedAt: null, revokedAt: null, revokedReason: null },
    ];
    const vis = lib.visibleKeys(rows, false);
    ok(
      '默认只留活的：2 把活 + 1 把撤销 → 2 行，顺序不变',
      vis.length === 2 && vis[0].id === '1' && vis[1].id === '3',
      JSON.stringify(vis.map((k) => k.id)),
    );
    ok(
      '阴性：全活时一把都不少（3 把活 → 3 把）',
      lib.visibleKeys([rows[0], rows[2], { ...rows[0], id: '4', prefix: 'pk_ext_dddddd' }], false).length === 3,
    );
    ok('★ 阴性：revokedAt === 0 也算已撤销（别写成 falsy 判断）', lib.visibleKeys([{ ...rows[0], revokedAt: 0 }], false).length === 0);
    ok('勾上 → 回全量', lib.visibleKeys(rows, true).length === 3);
    ok('revokedCount 与筛选差一致', lib.revokedCount(rows) === 1 && lib.revokedCount(rows) === rows.length - lib.visibleKeys(rows, false).length);

    const listHtml = renderToStaticMarkup(h(KeyList, { keys: rows, showRevoked: false }));
    const listHtmlAll = renderToStaticMarkup(h(KeyList, { keys: rows, showRevoked: true }));
    ok('★ 默认渲染里不出现「已撤销」字样', !listHtml.includes('已撤销'), listHtml.slice(0, 120));
    ok('勾上后才出现已撤销条目', listHtmlAll.includes('已撤销') && listHtmlAll.includes('pk_ext_bbbbbb'));

    const toggleHtml = renderToStaticMarkup(h(RevokedToggle, { count: 7, checked: false, onChange: () => {} }));
    ok(
      '★ 勾标签默认未勾选，且带计数「显示已撤销（7）」',
      toggleHtml.includes('显示已撤销（7）') && !toggleHtml.includes('checked'),
      toggleHtml.slice(0, 160),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- ④ 取钥匙脚本
  console.log('\n--- ④ 取钥匙脚本 ---');
  const SCRIPT = path.join(ROOT, 'scripts', 'podchat-ext-key.mjs');
  const FAKE = 'pk_ext_FAKE_key_for_acceptance_0123456789ab';
  const emptyHome = fs.mkdtempSync(path.join(ROOT, 'tmp', 'fakehome-'));
  const runScript = (args, env) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [SCRIPT, ...args], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code, out, err }));
    });

  const def = await runScript([], { PODCHAT_EXT_KEY: FAKE });
  const windows = [];
  for (let i = 13; i + 8 <= FAKE.length; i++) windows.push(FAKE.slice(i, i + 8));
  ok(
    '★ 默认模式不打明文（真 key 第 14 位起的 8 字符窗口一个都不出现）',
    def.code === 0 && windows.every((w) => !def.out.includes(w)),
    `code=${def.code}`,
  );
  ok('默认模式打出 13 位前缀', def.out.includes(FAKE.slice(0, 13)), def.out.slice(0, 80));

  const js = await runScript(['--json'], { PODCHAT_EXT_KEY: FAKE });
  let parsed = null;
  try {
    parsed = JSON.parse(js.out.trim());
  } catch {
    parsed = null;
  }
  ok('--json 出 key 与 prefix（prefix === 前 13 位）', !!parsed && parsed.key === FAKE && parsed.prefix === FAKE.slice(0, 13), js.out.slice(0, 90));

  const pr = await runScript(['--print'], { PODCHAT_EXT_KEY: FAKE });
  ok('--print 才出完整明文', pr.code === 0 && pr.out.includes(FAKE));

  const none = await runScript([], { USERPROFILE: emptyHome, HOME: emptyHome });
  ok(
    '★ 没有 env 也没有凭据 → 非 0 退出且指路 PODCHAT_EXT_KEY',
    none.code !== 0 && `${none.out}${none.err}`.includes('PODCHAT_EXT_KEY'),
    `code=${none.code}`,
  );

  const help = await runScript(['--help'], {});
  ok('--help 退出 0 且说明存在哪里', help.code === 0 && /PODCHAT_EXT_KEY/.test(help.out), `code=${help.code}`);

  fs.rmSync(emptyHome, { recursive: true, force: true });
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  await stopServer();
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n外部钥匙：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
