// 导出 podchat 数据库的元数据快照（不含任何密钥/密文正文）
// 用法：node scripts/backup-db-meta.mjs [<db路径>] [<输出json>]
// 原理：先用 VACUUM INTO 把 WAL 库拍成一致的单文件副本，再只读打开复制品取结构 + 计数 + 配置键。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const src = process.argv[2] || path.join(ROOT, 'data', 'app.db');
const outArg = process.argv[3];

if (!existsSync(src)) {
  console.error(`db 不存在: ${src}`);
  process.exit(1);
}

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'podchat-meta-'));
const snap = path.join(tmpDir, 'snap.db');

// 1) 一致性快照
const live = new DatabaseSync(src);
live.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
live.close();

// 2) 只读分析
const db = new DatabaseSync(snap, { readOnly: true });
const q = (sql, ...args) => {
  try {
    return db.prepare(sql).all(...args);
  } catch {
    return null;
  }
};

// FTS5 的影子表（*_data / *_idx / *_content / *_docsize / *_config）是二进制倒排，导出无意义还占几十 MB
const SHADOW = /_fts_(data|idx|content|docsize|config)$/;
const allTables = q(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`) || [];
const tables = allTables.filter((t) => !SHADOW.test(t.name));
const shadowNames = allTables.filter((t) => SHADOW.test(t.name)).map((t) => t.name);
const meta = { source: src, snapshotBytes: statSync(snap).size, takenAt: new Date().toISOString(), tables: {}, ftsShadows: shadowNames, settings: {}, warnings: [] };

// 只按「字段名确实指密钥/凭据」来打码；`archived`、`round_token` 这类假阳性会让备份变得没用
const SENSITIVE_KEY = /(api_?key|key_dek|_enc$|^enc$|secret|salt|passphrase|password|credential|cipher|dek)/i;
const isBlob = (v) => v instanceof Uint8Array;

for (const { name } of tables) {
  const cols = q(`PRAGMA table_info(${name})`) || [];
  let count = null;
  try {
    count = db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get().c;
  } catch {
    count = null;
  }
  meta.tables[name] = { columns: cols.map((c) => c.name), rows: count };

  // 各表里像配置/名称这种非敏感字段，取少量样本便于还原语义
  const sample = q(`SELECT * FROM ${name} LIMIT 5`);
  if (sample && sample.length) {
    meta.tables[name].sample = sample.map((row) => {
      const o = {};
      for (const [k, v] of Object.entries(row)) {
        if (SENSITIVE_KEY.test(k) || isBlob(v)) {
          if (v === null || v === undefined) o[k] = v;
          else if (typeof v === 'string') o[k] = `<redacted ${v.length}B>`;
          else o[k] = `<redacted ${v.length}B binary>`;
        } else if (typeof v === 'string' && v.length > 240) {
          o[k] = `${v.slice(0, 240)}…<${v.length}B>`;
        } else if (k === 'body_json' || k === 'content') {
          o[k] = typeof v === 'string' ? `${v.slice(0, 160)}…<${v.length}B>` : String(v);
        } else {
          o[k] = v;
        }
      }
      return o;
    });
  }
}

// settings/kv 单独拉全量键名（值敏感的一律打码）
for (const t of ['settings', 'kv', 'config', 'app_settings']) {
  if (!meta.tables[t]) continue;
  const rows = q(`SELECT * FROM ${t}`);
  if (!rows) continue;
  for (const row of rows) {
    const key = row.key ?? row.k ?? row.name ?? row.id;
    const val = row.value ?? row.v ?? row.val ?? row.json;
    const k = String(key);
    let v;
    if (SENSITIVE_KEY.test(k) || isBlob(val)) {
      v = typeof val === 'string' ? `<redacted ${val.length}B>` : `<redacted ${val?.length ?? 0}B binary>`;
    } else if (typeof val === 'string' && val.length > 800) {
      v = `${val.slice(0, 800)}…<${val.length}B>`;
    } else {
      v = val;
    }
    meta.settings[k] = v;
  }
}

// 清点 data/ 目录资产（不进库的）
const dataDir = path.dirname(src);
const walkAssets = (dir, base = dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walkAssets(full, base);
    if (!e.isFile()) return [];
    if (dir === dataDir && /\.db(-wal|-shm)?$/.test(e.name)) return [];
    return [{ path: path.relative(base, full).split(path.sep).join('/'), bytes: statSync(full).size }];
  });
meta.assets = existsSync(dataDir) ? walkAssets(dataDir) : [];

db.close();
rmSync(tmpDir, { recursive: true, force: true });

const out = outArg || path.join(ROOT, 'backups', `podchat-dbmeta-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}.json`);
writeFileSync(out, JSON.stringify(meta, null, 2), 'utf8');
console.log(
  JSON.stringify(
    { out, snapshotBytes: meta.snapshotBytes, tables: Object.fromEntries(Object.entries(meta.tables).map(([k, v]) => [k, v.rows])), settings: Object.keys(meta.settings).length, assets: meta.assets.length },
    null,
    2,
  ),
);
