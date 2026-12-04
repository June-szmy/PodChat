// 库血统回归：新建库 vs 老库，写进去的「出生版本」必须不同
//
// 为什么单独一个脚本：这条逻辑只在「老库补跑迁移」时才出问题，
// 而正常启动永远是新建库那条路——**不单独造一个老库就永远测不到**。
// （v0.6.1 第一版真踩到了：老库启动后 design_version_at_create 被写成当前版本，
//   等于报 bug 时给出的「出生信息」是假的。）
//
// 做法：
//   ① 旧代码路径验不了，所以直接造一个「schema_version=3、没有 db_lineage 表」的库文件，
//      用当前 dist 打开它，看 lineage 怎么写
//   ② 再建一个全新库，看 lineage 是不是当前版本
//
// 用法：node scripts/accept-lineage.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, 'tmp');
const OLD_DATA = path.join(TMP, 'lineage-old-data');
const NEW_DATA = path.join(TMP, 'lineage-new-data');
const OLD_PORT = await freePort(14641);
const NEW_PORT = await freePort(14642);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function bootAndReadHealth(dataDir, port) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  const body = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      return res.status === 200 ? await res.json() : null;
    } catch {
      return null;
    }
  }, 30000);
  child.kill('SIGTERM');
  await sleep(400);
  return { body, out };
}

/**
 * 造一个「带血统之前的库」。
 *
 * ★ 不能只建一张 schema_version 表当老库（第一版就这么干的，结果 migrate 直接挂了：
 *   真正的 schema.sql 全是 `CREATE TABLE IF NOT EXISTS`，表一旦存在就不会被补全列，
 *   于是后面的 `CREATE INDEX ... ON messages(chat_id, seq)` 报 no such column。
 *   真老库是**完整 schema 但没有 db_lineage**，所以这里用「完整建库 → 删掉 db_lineage → 版本改回 3」来造。
 */
function makeOldDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  const dbDir = path.join(ROOT, 'apps', 'server', 'src', 'db');
  for (const f of ['schema.sql', 'schema_v2.sql', 'schema_v3.sql', 'schema_v4.sql']) {
    const p = path.join(dbDir, f);
    if (fs.existsSync(p)) db.exec(fs.readFileSync(p, 'utf8'));
  }
  // 塞一条「老数据」，证明迁移不丢东西
  db.exec("INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,body_json,created_at,deleted) VALUES ('old-msg-1','c1','s1',1,'user','u1','text','done',0,'{\"text\":\"老数据\"}',1,0)");
  // ★ 老库的定义 = 「没有 db_lineage 这张表」。要先确认它真被建出来了再删，
  //   不然 DROP 一个不存在的表会直接抛（第一版就这么炸的）
  const hasLineage = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='db_lineage'").get();
  if (hasLineage) db.exec('DROP TABLE db_lineage');
  // ★ schema.sql 只建表不写版本行（写版本是 migrate 干的），所以这里要自己补一行
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
  if (row) db.exec('UPDATE schema_version SET version = 3');
  else db.exec('INSERT INTO schema_version (version) VALUES (3)');
  db.close();
  const check = new DatabaseSync(dbPath, { readOnly: true });
  const v = check.prepare('SELECT version FROM schema_version LIMIT 1').get();
  check.close();
  if (v?.version !== 3) throw new Error(`造老库失败：读回来 version=${v?.version}`);
  return dbPath;
}

/**
 * 造一个「完整 schema、版本号随便写」的库（v0.21.13 的两条新用例用它）：
 *   · `AHEAD_VERSION`（12）→ 模拟「用旧程序打开新库」
 *   · `'abc'`            → 模拟「版本号本身是坏的」
 *
 * ★ 用**完整**的 schema 而不是最小表：`schema.sql` 全是 `CREATE TABLE IF NOT EXISTS`，
 *   表一旦存在就不会补列（makeOldDb 那段注释里的坑）。这里要的是「库看起来是完整的」，
 *   只把版本号做手脚。
 */
function makeVersionDb(dir, versionValue) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'app.db');
  const db = new DatabaseSync(dbPath);
  const dbDir = path.join(ROOT, 'apps', 'server', 'src', 'db');
  const files = ['schema.sql', 'schema_v2.sql', 'schema_v3.sql', 'schema_v4.sql', 'schema_v5.sql', 'schema_v6.sql', 'schema_v7.sql', 'schema_v8.sql', 'schema_v9.sql', 'schema_v10.sql'];
  for (const f of files) {
    const p = path.join(dbDir, f);
    if (fs.existsSync(p)) db.exec(fs.readFileSync(p, 'utf8'));
  }
  db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(versionValue);
  db.close();
  return dbPath;
}

/**
 * ★ 2026-11-20 修：这两个值以前写死在脚本里（`=== 4` / `'v0.6.1'`），
 *   于是每升一次 schema 或设计版本，这套验收就会假红一次 ——
 *   而它验的明明是「出生版本别撒谎」，跟具体是第几版没关系。
 *   现在从源码常量里读，版本一升它自动跟上。
 */
function readConst(name) {
  const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'db', 'index.ts'), 'utf8');
  const m = src.match(new RegExp(`(?:const|export const)\\s+${name}\\s*=\\s*['"]?([^'";\\n]+)['"]?`));
  if (!m) throw new Error(`读不到 ${name}（apps/server/src/db/index.ts 改了？）`);
  return m[1].trim();
}

const EXPECT_SCHEMA = Number(readConst('SCHEMA_VERSION'));
/**
 * ★ v0.21.21：`DESIGN_VERSION` 不再是字面量（改成了 `"v" + APP_VERSION`），从版本模块读。
 *   改这个的起因就是这条断言先红了 —— 版本号以前有三个来源，现在 `version.ts` 是唯一真源。
 */
function readAppVersion() {
  const src = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'version.ts'), 'utf8');
  const m = src.match(/APP_VERSION\s*=\s*'([^']+)'/);
  if (!m) throw new Error('读不到 APP_VERSION（apps/server/src/version.ts 改了？）');
  return `v${m[1]}`;
}
const EXPECT_DESIGN = readAppVersion();

async function main() {
  console.log('\n=== 库血统回归（新建库 vs 老库）===\n');
  console.log(`（期望：schema v${EXPECT_SCHEMA} / design ${EXPECT_DESIGN}，从源码常量读的）`);
  for (const d of [OLD_DATA, NEW_DATA]) if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });

  // ---------- A. 老库 ----------
  const oldPath = makeOldDb(OLD_DATA);
  ok('造出一个 v3 时代的老库（schema_version=3，无 db_lineage）', fs.existsSync(oldPath), oldPath);
  const oldRun = await bootAndReadHealth(OLD_DATA, OLD_PORT);
  if (!oldRun.body) console.log('\n[老库启动失败，服务端输出]\n' + oldRun.out.slice(-2000));
  const oldLin = oldRun.body?.schema?.lineage ?? {};
  ok(
    '老库能被当前代码打开并迁移到最新版本',
    oldRun.body?.schema?.version === EXPECT_SCHEMA,
    `version=${oldRun.body?.schema?.version}（期望 ${EXPECT_SCHEMA}）`,
  );
  ok(
    '★ 老库的「出生版本」不撒谎（不是当前版本）',
    String(oldLin.design_version_at_create ?? '').startsWith('unknown'),
    String(oldLin.design_version_at_create ?? '（没这条）'),
  );
  ok('★ 老库记下了迁过来之前的 schema 版本', oldLin.schema_version_seen_before_upgrade === '3', String(oldLin.schema_version_seen_before_upgrade ?? '（没记）'));
  ok('老库里的老数据还在（迁移不丢数据）', (() => {
    const db = new DatabaseSync(oldPath, { readOnly: true });
    const r = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id='old-msg-1'").get();
    db.close();
    return r?.n === 1;
  })(), '');

  // ---------- B. 新库 ----------
  const newRun = await bootAndReadHealth(NEW_DATA, NEW_PORT);
  const newLin = newRun.body?.schema?.lineage ?? {};
  ok(
    '新库 schema 版本是最新的',
    newRun.body?.schema?.version === EXPECT_SCHEMA,
    `${newRun.body?.schema?.version}（期望 ${EXPECT_SCHEMA}）`,
  );
  ok(
    '★ 新库的「出生版本」= 当前设计版本',
    newLin.design_version_at_create === EXPECT_DESIGN,
    `${newLin.design_version_at_create ?? '（空）'}（期望 ${EXPECT_DESIGN}）`,
  );
  ok('新库记了 created_at', !!newLin.created_at, String(newLin.created_at ?? ''));
  ok('新库不该有「迁过来之前」那条（它没迁过）', !newLin.schema_version_seen_before_upgrade, String(newLin.schema_version_seen_before_upgrade ?? '（没有，对）'));
  ok('★ 阴性：正常库没有 ahead / warn（别把正常库也标成异常）', !newRun.body?.schema?.ahead && !newRun.body?.schema?.warn, JSON.stringify({ ahead: newRun.body?.schema?.ahead ?? null, warn: newRun.body?.schema?.warn ?? null }));
  ok('★ 阴性：老库升上来之后也没有 ahead（它是「旧」，不是「新」）', !oldRun.body?.schema?.ahead, JSON.stringify(oldRun.body?.schema?.ahead ?? null));

  // ---------- C. 库比程序新（v0.21.13） ----------
  /**
   * ★ 造一个「schema 比程序新」的库：完整 schema + `schema_version = EXPECT_SCHEMA + 1`。
   *   以前 `db/index.ts` 会无条件把版本号改小成当前版本 —— 版本号会撒谎。
   *   现在必须：不回写、`/api/health` 看得见、日志里有 WARN。
   */
  const AHEAD_DATA = path.join(TMP, 'lineage-ahead-data');
  const AHEAD_PORT = await freePort(14643);
  const DIRTY_DATA = path.join(TMP, 'lineage-dirty-data');
  const DIRTY_PORT = await freePort(14644);
  const AHEAD_VERSION = EXPECT_SCHEMA + 1;

  const aheadPath = makeVersionDb(AHEAD_DATA, AHEAD_VERSION);
  const aheadRun = await bootAndReadHealth(AHEAD_DATA, AHEAD_PORT);
  const ahead = aheadRun.body?.schema ?? {};
  ok('★ 库比程序新：health 报出 ahead.found / ahead.known', ahead.ahead?.found === AHEAD_VERSION && ahead.ahead?.known === EXPECT_SCHEMA, JSON.stringify(ahead.ahead ?? null));
  ok('★★ 库比程序新：启动后 `schema_version` 没被改小（仍是 ' + AHEAD_VERSION + '）', (() => {
    const db = new DatabaseSync(aheadPath, { readOnly: true });
    const r = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
    db.close();
    return Number(r?.version) === AHEAD_VERSION;
  })(), '');
  ok('★ 库比程序新：子进程输出里有 WARN（不是只写 /api/health）', /更新的版本建的/.test(aheadRun.out), aheadRun.out.split('\n').filter((l) => l.includes('更新的版本')).slice(-1)[0] ?? '（没找到）');
  ok('★ 库比程序新：health.schema.warn 是人话', typeof ahead.warn === 'string' && ahead.warn.includes('更新'), String(ahead.warn ?? ''));

  // ---------- D. 版本值本身坏了（不是「新」也不是「旧」） ----------
  /**
   * ★ `version` 是 NULL / 字符串 / 0 时，`>` 和 `<` 全是 false ——
   *   没有这个分支就会「既不回写也不报警」，比旧实现还差。
   *   定成：不猜、不担保、不回写，warn 说清读不出整数。
   */
  const dirtyPath = makeVersionDb(DIRTY_DATA, 'abc');
  const dirtyRun = await bootAndReadHealth(DIRTY_DATA, DIRTY_PORT);
  const dirty = dirtyRun.body?.schema ?? {};
  ok('★ 脏版本号：health.warn 说清「读不出合法整数」', typeof dirty.warn === 'string' && dirty.warn.includes('读不出合法整数'), String(dirty.warn ?? ''));
  ok('★ 脏版本号：没有 ahead（它不是「新」，是「坏」）', !dirty.ahead, JSON.stringify(dirty.ahead ?? null));
  ok('★ 脏版本号：health.schema.version 是 null（不谎报成 0/11）', dirty.version === null, JSON.stringify(dirty.version));
  ok('★ 脏版本号：启动后库里的值**没被改写**（不回写）', (() => {
    const db = new DatabaseSync(dirtyPath, { readOnly: true });
    const r = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
    db.close();
    return String(r?.version) === 'abc';
  })(), '');

  // ---------- 收尾 ----------
  for (const d of [OLD_DATA, NEW_DATA, AHEAD_DATA, DIRTY_DATA]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n血统：${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
