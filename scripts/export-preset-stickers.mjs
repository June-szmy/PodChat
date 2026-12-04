// 把当前库里的全局表情导出成「预设表情包」（2026-12-01）
//
// 产出：
//   assets/preset-stickers/manifest.json
//   assets/preset-stickers/files/<sha256>.<ext>
//
// 只读 live 库（DatabaseSync readOnly），不写 data/。build-dist 会把整个目录拷进 dist/assets。
//
// 用法：node scripts/export-preset-stickers.mjs
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'data');
const DB = path.join(DATA, 'app.db');
const OUT = path.join(ROOT, 'assets', 'preset-stickers');
const FILES = path.join(OUT, 'files');

const db = new DatabaseSync(DB, { readOnly: true });
const rows = db
  .prepare("SELECT id, blob, label, aliases_json FROM stickers WHERE scope='global' ORDER BY created_at ASC")
  .all();
const layoutRow = db.prepare("SELECT value_plain FROM settings WHERE key='stickers.layout'").get();
let layout = null;
try {
  layout = layoutRow?.value_plain ? JSON.parse(layoutRow.value_plain) : null;
} catch {
  layout = null;
}

const byId = new Map(rows.map((r) => [r.id, r]));
const groupsIn = Array.isArray(layout?.groups)
  ? layout.groups
  : [{ id: 'default', name: '默认', ids: rows.map((r) => r.id) }];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(FILES, { recursive: true });

const EXT = ['.webp', '.png', '.jpg', '.jpeg', '.gif'];
function blobFile(hash) {
  const safe = String(hash).replace(/[^a-zA-Z0-9._-]/g, '');
  for (const dir of [path.join(DATA, 'blobs', safe.slice(0, 2)), path.join(DATA, 'blobs')]) {
    for (const ext of EXT) {
      const p = path.join(dir, safe + ext);
      if (fs.existsSync(p)) return { p, ext };
    }
  }
  return null;
}

let copied = 0;
const seenFile = new Set();
const groups = [];
for (const g of groupsIn) {
  const stickers = [];
  for (const id of Array.isArray(g.ids) ? g.ids : []) {
    const r = byId.get(id);
    if (!r) continue;
    const f = blobFile(r.blob);
    if (!f) continue;
    const name = r.blob + f.ext;
    if (!seenFile.has(name)) {
      fs.copyFileSync(f.p, path.join(FILES, name));
      seenFile.add(name);
      copied++;
    }
    let aliases = [];
    try {
      const p = JSON.parse(r.aliases_json || '[]');
      if (Array.isArray(p)) aliases = p.filter((x) => typeof x === 'string' && x.trim());
    } catch {
      /* ignore */
    }
    stickers.push({ label: r.label, aliases, file: name });
  }
  if (stickers.length) groups.push({ name: g.name || '默认', stickers });
}

const manifest = {
  version: 1,
  generated_at: new Date().toISOString(),
  count: groups.reduce((n, g) => n + g.stickers.length, 0),
  groups,
};
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

const bytes = fs.readdirSync(FILES).reduce((n, f) => n + fs.statSync(path.join(FILES, f)).size, 0);
db.close();
console.log(`[preset] groups=${groups.length} stickers=${manifest.count} files=${copied} bytes=${(bytes / 1024 / 1024).toFixed(1)}MB`);
for (const g of groups) console.log(`  ${g.name}: ${g.stickers.length}`);
