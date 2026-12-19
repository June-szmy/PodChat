// 整理文件全文索引：optimize → checkpoint → VACUUM → checkpoint
//
// 为什么要有它（`docs/research/FTS-ROOT-CAUSE-20261205.md`）：
//   `file_text_fts` 用 62.69 MB 索引撑 3.85 MB 正文。根因是 churn（同一批 chunk 反复 delete+insert，
//   FTS5 的 DELETE 只写 tombstone 不回收块）。源头已在 v1.4.0 用「统一 mtime 口径」关掉，
//   但**存量那 55 MB 还在**，需要这个脚本回收一次。
//
// ★★ 四道安全闸（三家评审第 4 轮一致要求）：
//   ① `--dry-run` 默认：只报数字，不写库
//   ② 真跑前 `VACUUM INTO` 备份（bump-max-tokens 都做到了，这个没理由更裸奔）
//   ③ 检测到 2333 在跑就**拒跑**（VACUUM 要排他锁，活库上跑属未验事项）
//   ④ `optimize` 后**立刻** `wal_checkpoint(TRUNCATE)`
//      —— 实测不 checkpoint 时 WAL 从 43.10 涨到 59.26 MB，用户看到的是「磁盘没省」
//
// 实测效果（2026-12-05，活库副本 107.41 MB）：
//   索引本体 62.69 → 15.06 MB（-76%，1.2 s）；VACUUM 后文件 → 52.36 MB；
//   行数不变、integrity-check 通过、三字片段 MATCH 命中与 LIKE 真值逐条相同。
//
// 用法：
//   node scripts/compact-index.mjs                # 只报数字（默认）
//   node scripts/compact-index.mjs --apply        # 真跑（先备份）
//   node scripts/compact-index.mjs --apply --force  # 服务在跑也强行跑（不推荐）
//   node scripts/compact-index.mjs --data D:\PodChat-data
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n, d = null) => {
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  if (eq) return eq.slice(n.length + 1);
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return d;
};

const APPLY = flag('--apply');
const FORCE = flag('--force');
const DATA = val('--data') ? path.resolve(ROOT, val('--data')) : path.join(ROOT, 'data');
const DB_PATH = path.join(DATA, 'app.db');
const PORT = Number(val('--port', '22303'));

const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;

if (!fs.existsSync(DB_PATH)) {
  console.error(`找不到库：${DB_PATH}`);
  process.exit(1);
}

/** 服务在不在跑 —— 只用回环 + 短超时，别让它卡住 */
function serviceRunning() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/health', timeout: 1200 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sizes(db) {
  const page = Number(db.prepare('PRAGMA page_size').get().page_size) || 4096;
  const b = (name) => {
    try {
      return Number(db.prepare(`SELECT COALESCE(SUM(pgsize),0) x FROM dbstat WHERE name='${name}'`).get()?.x ?? 0);
    } catch {
      return 0;
    }
  };
  const stat = fs.statSync(DB_PATH);
  const wal = fs.existsSync(DB_PATH + '-wal') ? fs.statSync(DB_PATH + '-wal').size : 0;
  const freelist = Number(db.prepare('PRAGMA freelist_count').get().freelist_count) * page;
  const counts = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(LENGTH(text)),0) chars FROM file_chunks').get();
  return {
    fileBytes: stat.size,
    walBytes: wal,
    ftsDataBytes: b('file_text_fts_data'),
    ftsContentBytes: b('file_text_fts_content'),
    ftsIdxBytes: b('file_text_fts_idx'),
    freelistBytes: freelist,
    chunkRows: Number(counts.n),
    chunkChars: Number(counts.chars),
  };
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(2)}%` : '—');

console.log('\n=== 整理文件全文索引 ===');
console.log(`库：${DB_PATH}`);
console.log(`模式：${APPLY ? '真跑（会先备份）' : '只报数字（dry-run，默认）'}\n`);

const running = await serviceRunning();
/**
 * ★ 只有「目标就是活库」时才拦。`--data` 指到别处（副本 / 便携数据目录）时，
 *   2333 上跑的那个服务跟这个库没关系，拦了反而妨碍验证。
 */
const isLiveDb = path.resolve(DB_PATH) === path.resolve(path.join(ROOT, 'data', 'app.db'));
if (running && isLiveDb) {
  console.log(`⚠ 服务正在 ${PORT} 端口上跑，而目标就是**活库**。`);
  console.log('  VACUUM 要排他锁，活库上跑属未验事项 —— 请先停服务再跑。');
  if (!FORCE) {
    console.log('  （确实要强行跑：加 --force，风险自负）\n');
    process.exit(2);
  }
  console.log('  已指定 --force，继续。\n');
} else if (running) {
  console.log(`（${PORT} 上有服务在跑，但目标是 ${DB_PATH}，不是活库，不拦。）\n`);
}

{
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const s = sizes(db);
  db.close();
  console.log('--- 现在 ---');
  console.log(`  库文件          ${mb(s.fileBytes)}`);
  console.log(`  WAL             ${mb(s.walBytes)}`);
  console.log(`  file_text_fts   ${mb(s.ftsDataBytes)}  （索引本体）`);
  console.log(`  _content        ${mb(s.ftsContentBytes)}`);
  console.log(`  freelist        ${mb(s.freelistBytes)}`);
  console.log(`  chunk 行 / 字数  ${s.chunkRows} / ${s.chunkChars.toLocaleString()}`);
  console.log(`  索引 / 正文      ${pct(s.ftsDataBytes, s.chunkChars)}（messages_fts 同口径约 679%）\n`);
}

if (!APPLY) {
  console.log('dry-run，什么都没写。确认要整理就加 --apply。');
  process.exit(0);
}

// ---------------------------------------------------------------- 真跑
const backupDir = path.join(DATA, 'backups', 'compact-index');
fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const backupPath = path.join(backupDir, `app-${stamp}.db`);

const db = new DatabaseSync(DB_PATH);
const before = sizes(db);

console.log('--- ① 备份 ---');
// ★ VACUUM INTO 比裸拷安全：一致快照，且不会拷到半写状态
if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
console.log(`  ${backupPath}  （${mb(fs.statSync(backupPath).size)}）`);

console.log('\n--- ② optimize（合并 FTS 块，回收 tombstone）---');
let t0 = Date.now();
db.exec("INSERT INTO file_text_fts(file_text_fts) VALUES('optimize')");
console.log(`  完成，${Date.now() - t0} ms`);

console.log('\n--- ③ checkpoint（不挪走这步，WAL 会反涨 16 MB）---');
{
  const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  console.log(`  busy=${r.busy} log=${r.log} checkpointed=${r.checkpointed}`);
}

const afterOpt = sizes(db);
console.log(`  索引本体 ${mb(before.ftsDataBytes)} → ${mb(afterOpt.ftsDataBytes)}`);

console.log('\n--- ④ VACUUM（把 freelist 真正还给磁盘）---');
t0 = Date.now();
db.exec('VACUUM');
console.log(`  完成，${Date.now() - t0} ms`);

console.log('\n--- ⑤ 再 checkpoint 一次 ---');
{
  const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  console.log(`  busy=${r.busy} log=${r.log} checkpointed=${r.checkpointed}`);
}

console.log('\n--- ⑥ 完整性 + 检索自检 ---');
try {
  db.exec("INSERT INTO file_text_fts(file_text_fts) VALUES('integrity-check')");
  console.log('  integrity-check：通过');
} catch (e) {
  console.log(`  integrity-check：失败 —— ${e.message}`);
}

const after = sizes(db);
{
  const row = db.prepare('SELECT COUNT(*) n FROM file_text_fts').get();
  console.log(`  fts 行数 ${row.n}（chunk ${after.chunkRows}，应相等）`);
}
db.close();

console.log('\n=== 结果 ===');
console.log(`  库文件      ${mb(before.fileBytes)} → ${mb(after.fileBytes)}`);
console.log(`  WAL         ${mb(before.walBytes)} → ${mb(after.walBytes)}`);
console.log(`  索引本体    ${mb(before.ftsDataBytes)} → ${mb(after.ftsDataBytes)}`);
console.log(`  freelist    ${mb(before.freelistBytes)} → ${mb(after.freelistBytes)}`);
console.log(`  chunk 行    ${before.chunkRows} → ${after.chunkRows}（应不变）`);
console.log(`\n  备份留在：${backupPath}`);
console.log('  确认没问题后可以删掉它。');
