// v0.21.5 数据修复：把「长回复兜底把正文换成 300 字残句」那批存量消息恢复成全文
//
// 为什么必须单独跑一次：
//   v0.14 起，长回复兜底会把 body.text 换成「前 300 字 + （全文 N 字，已存为 path）」，
//   全文只落在 data/files/agents/<id>/replies/*.md。于是这些消息：
//     · 进 L1 上下文是残句（模型以为自己说到一半）
//     · 进摘要 / FTS / 导出 也是残句
//   代码已经改了（v0.21.5 起正文永远是全文），但**库里的旧行还在撒谎**。
//
// 做的事（每行只做一次幂等判断）：
//   ① 有 body.trimmed.filePath 且文件还在 → 用文件全文覆盖 body.text，重写 FTS
//   ② 文件没了 → 不动正文，只在 body.trimmed 上标 `missing: true`（不猜、不假装修好）
//
// 用法：
//   node scripts/fix-trimmed-replies.mjs              # 只看会改什么（dry-run）
//   node scripts/fix-trimmed-replies.mjs --apply      # 真改（会先备份 app.db）
//   node scripts/fix-trimmed-replies.mjs --apply --data-dir=D:\somewhere
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const APPLY = process.argv.includes('--apply');
const dataArg = process.argv.find((a) => a.startsWith('--data-dir='));
const DATA = dataArg ? path.resolve(dataArg.slice('--data-dir='.length)) : path.join(ROOT, 'data');
const DB = path.join(DATA, 'app.db');

if (!fs.existsSync(DB)) {
  console.error(`[fix-trimmed] 找不到库：${DB}`);
  process.exit(1);
}

const db = new DatabaseSync(DB, { readOnly: !APPLY });

/** 一行的「该修成什么」——纯判定，方便断言 */
function repairPlan(row, agentsRoot) {
  const body = JSON.parse(row.body_json);
  const t = body.trimmed;
  if (!t || typeof t.filePath !== 'string') return { skip: 'no-trimmed' };
  const abs = path.join(agentsRoot, String(row.sender_id ?? ''), t.filePath.replace(/^self\//, ''));
  if (!fs.existsSync(abs)) return { skip: 'file-missing', abs };
  const full = fs.readFileSync(abs, 'utf8');
  if (!full.trim()) return { skip: 'file-empty', abs };
  const cur = String(body.text ?? '');
  if (cur === full) return { skip: 'already-full', abs };
  return { next: full, body, abs, was: cur.length };
}

const agentsRoot = path.join(DATA, 'files', 'agents');
const rows = db.prepare("SELECT id, sender_id, body_json FROM messages WHERE body_json LIKE '%\"trimmed\"%'").all();
console.log(`[fix-trimmed] 库：${DB}`);
console.log(`[fix-trimmed] 带 body.trimmed 的消息：${rows.length} 条${APPLY ? '' : '（dry-run）'}`);

if (APPLY) {
  const backup = path.join(DATA, 'backups', `app.db.before-fix-trimmed-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.db`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(DB, backup);
  // WAL 里可能还有没落盘的行，一起拷（和「一键备份」同一口径）
  for (const ext of ['-wal', '-shm']) {
    if (fs.existsSync(DB + ext)) fs.copyFileSync(DB + ext, backup + ext);
  }
  console.log(`[fix-trimmed] 已备份：${path.relative(ROOT, backup)}`);
}

let fixed = 0;
let missing = 0;
let skipped = 0;
const upd = APPLY ? db.prepare('UPDATE messages SET body_json=? WHERE id=?') : null;
const ftsDel = APPLY ? db.prepare('DELETE FROM messages_fts WHERE rowid=(SELECT rowid FROM messages WHERE id=?)') : null;
const ftsIns = APPLY ? db.prepare('INSERT INTO messages_fts (rowid,text) VALUES ((SELECT rowid FROM messages WHERE id=?), ?)') : null;

for (const row of rows) {
  const plan = repairPlan(row, agentsRoot);
  if (plan.skip === 'file-missing') {
    missing += 1;
    console.log(`  ⚠ ${row.id}：全文文件没了（${path.relative(DATA, plan.abs)}）—— 正文保持原样，只标 missing`);
    if (APPLY) {
      const body = JSON.parse(row.body_json);
      body.trimmed = { ...body.trimmed, missing: true };
      upd.run(JSON.stringify(body), row.id);
    }
    continue;
  }
  if (plan.skip) {
    skipped += 1;
    console.log(`  · ${row.id}：${plan.skip}`);
    continue;
  }
  fixed += 1;
  console.log(`  ✓ ${row.id}：${plan.was} 字残句 → ${plan.next.length} 字全文（${path.relative(DATA, plan.abs)}）`);
  if (APPLY) {
    // ① 正文换回全文（trimmed 保留：气泡还要靠它折）
    upd.run(JSON.stringify({ ...plan.body, text: plan.next }), row.id);
    // ② FTS 跟着换（否则「库里是全文、搜不到」）
    ftsDel.run(row.id);
    ftsIns.run(row.id, plan.next);
  }
}

db.close();
console.log(`\n[fix-trimmed] 可修 ${fixed} 条 / 缺文件 ${missing} 条 / 无需处理 ${skipped} 条`);
if (!APPLY) {
  console.log('[fix-trimmed] 这是 dry-run，什么都没改。加 --apply 真改（会先备份 app.db）。');
} else if (fixed > 0) {
  console.log('[fix-trimmed] 已修完。★ 服务在跑的话重启一次，让它别再用旧的内存态；不重启也不影响读库（每次都现查）。');
}
