import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIVE = new URL('../data/app.db', import.meta.url).pathname.replace(/^\//, '');
const dir = mkdtempSync(join(tmpdir(), 'podchat-kind-'));
const copy = join(dir, 'app.db');
copyFileSync(LIVE, copy);
try { copyFileSync(LIVE + '-wal', copy + '-wal'); } catch {}
try { copyFileSync(LIVE + '-shm', copy + '-shm'); } catch {}
const db = new DatabaseSync(copy, { readOnly: true });

console.log('=== cooling() 现在的过滤条件：sender_kind=agent && kind != pass && created_at >= now-30s ===');
console.log('→ 也就是说 tool_call / tool_result / memory_op / sticker / file 全都算「说了一条」\n');

const rows = db
  .prepare(`SELECT kind, COUNT(*) n FROM messages WHERE sender_kind='agent' AND deleted=0 GROUP BY kind ORDER BY n DESC`)
  .all();
console.log('全库 agent 消息按 kind 分布：');
for (const r of rows) console.log(`  ${String(r.kind).padEnd(14)} ${String(r.n).padStart(5)}`);

// 找一个工具调用密集的会话，看 30 秒内会被算成几条
const chat = db
  .prepare(
    `SELECT chat_id, COUNT(*) n FROM messages
     WHERE sender_kind='agent' AND kind IN ('tool_call','tool_result','memory_op') AND deleted=0
     GROUP BY chat_id ORDER BY n DESC LIMIT 1`,
  )
  .get();

if (chat) {
  console.log(`\n工具消息最多的会话 ${chat.chat_id}：共 ${chat.n} 条工具类消息`);
  const sample = db
    .prepare(
      `SELECT sender_id, kind, created_at FROM messages
       WHERE chat_id=? AND sender_kind='agent' AND deleted=0 ORDER BY seq ASC LIMIT 400`,
    )
    .all(chat.chat_id);

  // 扫：任意 30 秒窗口内，同一个 agent 被算成几条
  let worst = { id: null, count: 0, at: 0, kinds: [] };
  for (let i = 0; i < sample.length; i++) {
    const a = sample[i];
    if (!a.sender_id || a.kind === 'pass') continue;
    const win = sample.filter((m) => m.sender_id === a.sender_id && m.kind !== 'pass' && m.created_at >= a.created_at && m.created_at < a.created_at + 30000);
    if (win.length > worst.count) worst = { id: a.sender_id, count: win.length, at: a.created_at, kinds: win.map((w) => w.kind) };
  }
  console.log(`  最坏 30 秒窗口：${worst.id} 被算成 ${worst.count} 条（cooldown_max 默认 2）`);
  console.log(`  kinds = ${JSON.stringify(worst.kinds)}`);
  console.log(`  → ${worst.count > 2 ? '★ 单靠工具调用就足以触发冷却，他一句正文都还没说' : '没超阈值'}`);
}
