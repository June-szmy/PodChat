/**
 * 探针：cooldown 的「历史窗口」是怎么取的 —— lastN(chat, 60) 是**按条数**不是按时间。
 * 这条在热群里会出大问题：60 条可能只覆盖 5 分钟，也可能覆盖 3 天。
 *
 * 用真实库（live 库只读）测：拉最近 60 条，看它们的时间跨度。
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIVE = new URL('../data/app.db', import.meta.url).pathname.replace(/^\//, '');
const dir = mkdtempSync(join(tmpdir(), 'podchat-cd-'));
const copy = join(dir, 'app.db');
copyFileSync(LIVE, copy);
// WAL 也拷过去，否则可能读到旧快照
try { copyFileSync(LIVE + '-wal', copy + '-wal'); } catch {}
try { copyFileSync(LIVE + '-shm', copy + '-shm'); } catch {}

const db = new DatabaseSync(copy, { readOnly: true });

console.log('=== 每个群最近 60 条消息的时间跨度（cooldown 的历史窗口） ===\n');

const rows = db
  .prepare(`SELECT chat_id, COUNT(*) AS n FROM messages WHERE deleted = 0 GROUP BY chat_id HAVING n >= 5 ORDER BY n DESC LIMIT 12`)
  .all();

for (const r of rows) {
  const msgs = db
    .prepare(`SELECT created_at, sender_kind FROM messages WHERE chat_id = ? AND deleted = 0 ORDER BY seq DESC LIMIT 60`)
    .all(r.chat_id);
  if (msgs.length === 0) continue;
  const newest = msgs[0].created_at;
  const oldest = msgs[msgs.length - 1].created_at;
  const spanMin = (newest - oldest) / 60000;
  const title = db.prepare(`SELECT title, kind FROM chats WHERE id = ?`).get(r.chat_id);
  const label = title?.title ?? `${title?.kind ?? '?'}:${r.chat_id.slice(-6)}`;
  console.log(
    `${String(label).slice(0, 26).padEnd(28)} 总 ${String(r.n).padStart(5)} 条 | 最近 ${msgs.length} 条跨度 ${spanMin.toFixed(1).padStart(8)} 分钟`,
  );
}

console.log('\n=== 结论（★ 我第一版写反了，这里更正）===');
console.log('cooldown 拿的是 lastN(chat, 60) —— 60 条消息，不是一个时间窗。');
console.log('但它是**超额供给**，不是缺口：30 秒内几乎不可能新增超过 60 条消息，');
console.log('所以「最近 30 秒」永远落在这 60 条里面，按条数取窗口在实践中够用。');
console.log('');
console.log('例外只有一个：30 秒内涌入 > 60 条消息（2 条/秒）的热群，');
console.log('更早那条会在窗口外 → 冷却漏判。本库最快的一个群 60 条跨 35 分钟，离这个阈值很远。');
console.log('');
console.log('→ 按条数取窗口这条**不是 bug，别改**。真要改的是「本轮自己说的话算不算冷却」，见 REVIEW 文档 §4.6。');
