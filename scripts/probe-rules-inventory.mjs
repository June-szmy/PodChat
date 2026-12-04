import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIVE = new URL('../data/app.db', import.meta.url).pathname.replace(/^\//, '');
const dir = mkdtempSync(join(tmpdir(), 'podchat-rules-'));
const copy = join(dir, 'app.db');
copyFileSync(LIVE, copy);
try { copyFileSync(LIVE + '-wal', copy + '-wal'); } catch {}
try { copyFileSync(LIVE + '-shm', copy + '-shm'); } catch {}

const db = new DatabaseSync(copy, { readOnly: true });

console.log('=== live 库里各群的 pool_mode / cooldown 现状 ===\n');
const rows = db.prepare(`SELECT id, title, kind, rules_json FROM chats WHERE archived = 0 ORDER BY updated_at DESC`).all();
const tally = {};
for (const r of rows) {
  let rules = {};
  try { rules = JSON.parse(r.rules_json ?? '{}'); } catch {}
  const mode = rules.pool_mode ?? '(缺省→默认 once)';
  tally[mode] = (tally[mode] ?? 0) + 1;
  const label = r.title ?? `${r.kind}:${r.id.slice(-6)}`;
  console.log(
    `${String(label).slice(0, 24).padEnd(26)} mode=${String(mode).padEnd(8)} ` +
    `cd=${rules.cooldown_seconds ?? '缺'}/${rules.cooldown_max ?? '缺'} scope=${rules.cooldown_scope ?? '缺'} ` +
    `cap=${rules.max_speaks_per_agent ?? '(无此字段)'}`,
  );
}
console.log('\n统计：', JSON.stringify(tally));
