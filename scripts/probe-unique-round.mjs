import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIVE = new URL('../data/app.db', import.meta.url).pathname.replace(/^\//, '');
const d = mkdtempSync(join(tmpdir(), 'pc-'));
const c = join(d, 'app.db');
copyFileSync(LIVE, c);
try { copyFileSync(LIVE + '-wal', c + '-wal'); } catch {}
try { copyFileSync(LIVE + '-shm', c + '-shm'); } catch {}
const db = new DatabaseSync(c, { readOnly: true });

console.log('=== messages 表上的索引 ===');
for (const r of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='messages'").all()) {
  console.log(`${r.name} :: ${r.sql}`);
}

console.log('\n=== 表定义里的 UNIQUE ===');
const t = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages'").get();
const uniq = (t?.sql ?? '').match(/UNIQUE\s*\([^)]*\)/gi) ?? [];
console.log(uniq.length ? uniq.join('\n') : '（表定义里没有 UNIQUE，只可能在索引里）');

console.log('\n=== 实证：同一 (chat, round, sender) 有没有 attempt_idx > 0 的行 ===');
const rows = db
  .prepare(
    `SELECT chat_id, round_token, sender_id, COUNT(*) n, GROUP_CONCAT(attempt_idx) idxs
     FROM messages WHERE round_token IS NOT NULL
     GROUP BY chat_id, round_token, sender_id HAVING n > 1 LIMIT 10`,
  )
  .all();
if (!rows.length) console.log('没有（说明同一轮同一 agent 目前只会有一条）');
for (const r of rows) console.log(JSON.stringify(r));
