// 清理孤儿数据（v0.21.12）
//
// 用途：清掉「指向一个已经不存在的 chat」的残留行（messages / cursors / reflect_state）。
//
// ★★ 为什么默认 `--dry-run`：
//   这是**删数据**。稿子（PLAN §7.3 D）写死「出报告 → 人确认 → 再真跑」，
//   默认执行等于把「确认」这一步删掉。
//
// ★★ 备份用 `VACUUM INTO`，不裸拷 `.db`：
//   live 库挂着 9.2MB 的 WAL，光拷 `.db` 会丢掉还没 checkpoint 的那部分
//   （实测过：拷出来的副本少一批最新行）。`VACUUM INTO` 会生成一个**完整、紧凑**的副本。
//   ★ 而且 live 库上**永远不跑裸 VACUUM** —— 它会重排隐式 rowid，
//     而所有 `messages_fts` 的删除条件都靠 `rowid=(SELECT rowid …)`（小克点的）。
//
// ★ 清理范围**只有三张表的三类孤儿**，`memories` 一行都不碰：
//   「sender agent 已删但 chat 还在」的消息**不删**（那是历史，不是垃圾）。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/clean-orphans.mjs              # 只出报告（默认）
//   node node_modules/tsx/dist/cli.mjs scripts/clean-orphans.mjs --data <dir> # 指定数据目录
//   node node_modules/tsx/dist/cli.mjs scripts/clean-orphans.mjs --apply      # 真删（会先备份）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n, d = null) => {
  const hit = argv.find((a) => a.startsWith(`${n}=`));
  return hit ? hit.slice(n.length + 1) : d;
};

const APPLY = flag('--apply');
const dataDirArg = val('--data') ?? val('--data-dir');
const DATA = dataDirArg ? path.resolve(ROOT, dataDirArg) : path.join(ROOT, 'data');
const DB_PATH = path.join(DATA, 'app.db');

if (!fs.existsSync(DB_PATH)) {
  console.error(`找不到库：${DB_PATH}`);
  process.exit(2);
}

const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` };

/** 每一类孤儿：怎么数、怎么清 */
const TARGETS = [
  {
    key: 'messages',
    label: 'messages（chat 已不存在）',
    count: 'SELECT COUNT(*) n FROM messages m WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=m.chat_id)',
    /**
     * ★ 顺序：**先 messages_fts 后 messages**。
     *   FTS 的删除条件带 `SELECT rowid FROM messages WHERE chat_id=?`，
     *   反过来的话 messages 已经没了、子查询空 → FTS 行残留。
     */
    del: (db) => {
      const fts = db
        .prepare(
          "DELETE FROM messages_fts WHERE rowid IN (SELECT m.rowid FROM messages m WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=m.chat_id))",
        )
        .run();
      const msg = db.prepare('DELETE FROM messages WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=messages.chat_id)').run();
      return { ftsRemoved: Number(fts.changes), rowsRemoved: Number(msg.changes) };
    },
  },
  {
    key: 'cursors',
    label: 'cursors（chat 已不存在）',
    count: 'SELECT COUNT(*) n FROM cursors t WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=t.chat_id)',
    del: (db) => ({ rowsRemoved: Number(db.prepare('DELETE FROM cursors WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=cursors.chat_id)').run().changes) }),
  },
  {
    key: 'reflect_state',
    label: 'reflect_state（chat 已不存在）',
    count: 'SELECT COUNT(*) n FROM reflect_state t WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=t.chat_id)',
    del: (db) => ({ rowsRemoved: Number(db.prepare('DELETE FROM reflect_state WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=reflect_state.chat_id)').run().changes) }),
  },
];

/** 只报不删的两类（证明清理没误伤） */
const REPORTS = [
  {
    label: 'messages（sender agent 已删，但 chat 还在）← 不删',
    sql: `SELECT COUNT(*) n FROM messages m
           WHERE m.sender_kind='agent' AND m.sender_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id=m.sender_id)
             AND EXISTS (SELECT 1 FROM chats c WHERE c.id=m.chat_id)`,
  },
  {
    label: 'messages_fts 孤儿（FTS 有行、messages 没有）',
    sql: 'SELECT COUNT(*) n FROM messages_fts f WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.rowid=f.rowid)',
  },
  {
    label: 'memories（owner agent 已删）← 本脚本不碰',
    sql: `SELECT COUNT(*) n FROM memories m
           WHERE m.owner_kind='agent' AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id=m.owner_id)`,
  },
];

function humanSize(n) {
  return n > 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${(n / 1024).toFixed(0)}KB`;
}

function backup(db) {
  const dir = path.join(DATA, 'backups', 'clean-orphans');
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `app-${ts}.db`);
  // ★ VACUUM INTO 会生成完整副本（含 WAL 里还没 checkpoint 的内容）
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return { file, size: fs.statSync(file).size };
}

console.log(`\n${C.bold('=== 孤儿数据清理 ===')}`);
console.log(C.dim(`库：${DB_PATH}`));
console.log(C.dim(`模式：${APPLY ? C.red('真删（--apply）') : C.green('只出报告（dry-run，默认）')}`));
const dbSize = fs.statSync(DB_PATH).size;
const walPath = `${DB_PATH}-wal`;
const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
console.log(C.dim(`体积：app.db ${humanSize(dbSize)} + WAL ${humanSize(walSize)}`));

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');

console.log(`\n${C.bold('--- 要清的（三类）---')}`);
const plan = [];
for (const t of TARGETS) {
  const n = db.prepare(t.count).get().n;
  plan.push({ ...t, n });
  console.log(`  ${n > 0 ? C.yellow(String(n).padStart(5)) : C.dim('    0')} 行  ${t.label}`);
}

console.log(`\n${C.bold('--- 只报不删（证明没误伤）---')}`);
for (const r of REPORTS) {
  const n = db.prepare(r.sql).get().n;
  console.log(`  ${String(n).padStart(5)} 行  ${r.label}`);
}

const total = plan.reduce((a, b) => a + b.n, 0);
if (total === 0) {
  console.log(`\n${C.green('没有孤儿，不需要清理。')}`);
  db.close();
  process.exit(0);
}

if (!APPLY) {
  console.log(`\n${C.yellow('这是 dry-run，什么都没删。')}`);
  console.log(`确认要清 ${total} 行的话，加 --apply 重跑（脚本会先用 VACUUM INTO 备份）。`);
  db.close();
  process.exit(0);
}

// ---------------------------------------------------------------- 真删
let bak;
try {
  bak = backup(db);
  console.log(`\n${C.green('已备份：')}${bak.file}（${humanSize(bak.size)}）`);
} catch (e) {
  console.error(`${C.red('备份失败，中止（一行都没删）：')}${e.message}`);
  db.close();
  process.exit(1);
}

db.exec('BEGIN IMMEDIATE');
let removed = 0;
try {
  for (const t of plan) {
    if (t.n === 0) continue;
    const r = t.del(db);
    console.log(`  ${C.green('清掉')} ${String(r.rowsRemoved).padStart(5)} 行  ${t.label}${r.ftsRemoved ? C.dim(`（含 FTS ${r.ftsRemoved} 行）`) : ''}`);
    removed += r.rowsRemoved;
  }
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error(`${C.red('清理失败，已整体回滚（备份仍在）：')}${e.message}`);
  db.close();
  process.exit(1);
}

// 清完再数一遍，确认真干净了
console.log(`\n${C.bold('--- 清完复核 ---')}`);
let leftover = 0;
for (const t of TARGETS) {
  const n = db.prepare(t.count).get().n;
  leftover += n;
  console.log(`  ${n === 0 ? C.green('0') : C.red(String(n))} 行  ${t.label}`);
}
db.close();

console.log(`\n${C.bold('汇总')}：删了 ${removed} 行，剩余孤儿 ${leftover} 行，备份在 ${bak.file}`);
if (leftover > 0) {
  console.log(C.yellow('★ 还有残留 —— 可能清理期间又写进来了（说明断源没完全生效），先查日志。'));
  process.exit(1);
}
process.exit(0);
