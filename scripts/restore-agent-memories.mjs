// 把 agent 被标哨兵的记忆挂回一个重建出来的 agent（v0.21.12）
//
// ★★ 它**不恢复 agent 本身**：
//   `deleteAgent()` 是 `DELETE FROM agents`（agents 表**没有软删列**，实测 PRAGMA 确认），
//   所以「同一个 id 恢复 agent」这件事在当前 schema 下做不到。本脚本的定位是：
//   **你先把 agent 重建出来，我把它的记忆挂回去。**
//
// ★★ 为什么按 handle 找新 agent、`--old-id` 找旧记忆：
//   `POST /api/agents` **不接 `id` 字段**（routes.ts 的 insertAgent 调用没传 id），
//   重建出来一定是**新 id** → 按旧 id 找永远找不到。
//   而 `memories` 表**没有 handle 字段**，旧 agent 又从 agents 删了 → 旧 id 只能由人给。
//
// ★ 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/restore-agent-memories.mjs --list
//   node node_modules/tsx/dist/cli.mjs scripts/restore-agent-memories.mjs --handle <新agent的handle> --old-id <旧agent的id>
//   node node_modules/tsx/dist/cli.mjs scripts/restore-agent-memories.mjs --handle <h> --old-id <id> --apply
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

const DATA = val('--data') ? path.resolve(ROOT, val('--data')) : path.join(ROOT, 'data');
const DB_PATH = path.join(DATA, 'app.db');
const APPLY = flag('--apply');
const LIST = flag('--list');
const HANDLE = val('--handle');
const OLD_ID = val('--old-id');

if (!fs.existsSync(DB_PATH)) {
  console.error(`找不到库：${DB_PATH}`);
  process.exit(2);
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');

const fmt = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '?');

/** ① 列出所有「记忆被标了 __agent_deleted__、且 owner 已经不在 agents 表」的批次 */
function listBatches() {
  const rows = db
    .prepare(
      `SELECT owner_id, COUNT(*) n, MIN(updated_at) t0, MAX(updated_at) t1
         FROM memories
        WHERE owner_kind='agent' AND superseded_by='__agent_deleted__'
          AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id=memories.owner_id)
        GROUP BY owner_id
        ORDER BY t1 DESC`,
    )
    .all();
  return rows.map((r) => {
    let who = null;
    const marker = db.prepare('SELECT value_plain FROM settings WHERE key=?').get(`memories.deleted_agent.${r.owner_id}`);
    if (marker?.value_plain) {
      try {
        who = JSON.parse(marker.value_plain);
      } catch {
        /* 坏 JSON 就当没记 */
      }
    }
    return { ...r, who };
  });
}

if (LIST || !HANDLE || !OLD_ID) {
  const batches = listBatches();
  console.log('\n=== 被标「agent 已删」的记忆批次 ===\n');
  if (batches.length === 0) {
    console.log('没有需要恢复的批次。');
    db.close();
    process.exit(LIST ? 0 : 2);
  }
  for (const b of batches) {
    const name = b.who ? `${b.who.name}（${b.who.handle}）` : '（没有留名字）';
    console.log(`  ${b.owner_id}  ${String(b.n).padStart(4)} 条  ${name}`);
    console.log(`      最后一条：${fmt(b.t1)}`);
  }
  if (!LIST) {
    console.log('\n用法：');
    console.log('  --handle <重建后 agent 的 handle>   ← 先建好 agent');
    console.log('  --old-id <上面那个 id>              ← 要挂回去哪一批');
    console.log('  再加 --apply 才真写（不加只预览）');
  }
  db.close();
  process.exit(2);
}

// ---------------------------------------------------------------- 定位新 agent
const newAgent = db.prepare('SELECT id, name, handle FROM agents WHERE handle=?').get(HANDLE);
if (!newAgent) {
  console.error(`★ 找不到 handle=${HANDLE} 的 agent —— 请先把它重建出来（同一个 handle），再跑本脚本。`);
  db.close();
  process.exit(2);
}

const batch = db
  .prepare(
    `SELECT id FROM memories
      WHERE owner_kind='agent' AND owner_id=? AND superseded_by='__agent_deleted__'
      ORDER BY updated_at DESC`,
  )
  .all(OLD_ID);
if (batch.length === 0) {
  console.error(`★ 旧 agent ${OLD_ID} 没有待恢复的记忆（可能已经恢复过了）。`);
  db.close();
  process.exit(2);
}

console.log(`\n=== 恢复记忆 ===`);
console.log(`  旧 agent：${OLD_ID}`);
console.log(`  新 agent：${newAgent.id}（${newAgent.name} / ${newAgent.handle}）`);
console.log(`  待恢复：${batch.length} 条`);
if (!APPLY) {
  console.log(`\n预览模式（没写库）。加 --apply 才真跑。`);
  db.close();
  process.exit(0);
}

// ---------------------------------------------------------------- 真跑（单事务）
db.exec('BEGIN IMMEDIATE');
try {
  const ids = batch.map((r) => r.id);
  const inList = ids.map(() => '?').join(',');
  const rowids = db.prepare(`SELECT rowid FROM memories WHERE id IN (${inList})`).all(...ids).map((r) => r.rowid);

  // ① 先清 FTS 残留（防重复插）
  const delFts = db.prepare('DELETE FROM memories_fts WHERE rowid=?');
  for (const rid of rowids) delFts.run(rid);

  // ② 清哨兵 + **改挂到新 agent 的 id**
  db.prepare(`UPDATE memories SET superseded_by=NULL, owner_id=?, updated_at=? WHERE id IN (${inList})`).run(newAgent.id, Date.now(), ...ids);

  // ③ 逐条重建 FTS（tags 传 JSON.parse(tags_json).join(' ') —— 照 memory.ts 的 insertMemory）
  const pick = db.prepare('SELECT id, text, tags_json FROM memories WHERE id=?');
  const insFts = db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)');
  for (const id of ids) {
    const row = pick.get(id);
    let tags = '';
    try {
      const j = JSON.parse(row.tags_json ?? '[]');
      tags = Array.isArray(j) ? j.join(' ') : '';
    } catch {
      tags = '';
    }
    insFts.run(id, row.text, tags);
  }
  db.exec('COMMIT');
  console.log(`\n✅ 恢复了 ${ids.length} 条记忆，已挂到 ${newAgent.name}（${newAgent.handle}）。`);
} catch (e) {
  db.exec('ROLLBACK');
  console.error(`\n❌ 失败，已整体回滚（一条都没恢复）：${e.message}`);
  db.close();
  process.exit(1);
}
db.close();
process.exit(0);
