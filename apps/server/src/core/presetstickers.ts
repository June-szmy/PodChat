// 首次启动导入「预设表情包」（2026-12-01）
//
// 六月要的：新装 PodChat 打开就有 9 组、几十张表情，不用手动一张张传。
// 数据来自 `assets/preset-stickers/manifest.json` + 同目录 files/（由 scripts/export-preset-stickers.mjs 从
// 现库导出；build-dist 会拷进 dist/assets）。
//
// 规则：
//   · 只导一次（settings['stickers.preset_imported'] 记版本/时间）
//   · 库里已经有表情 → 不注入，直接记旗标（升级用户不被塞一堆预设）
//   · 去重：同 blob 或同 normalizeKey(label) 都跳过
//   · 分组/顺序一并恢复（writeLayout）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appRoot } from '../config.js';
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from './repo.js';
import { aliasIssues, listStickers, normalizeKey, reconcileStickerConflicts, validateLabel } from './stickers.js';
import { bumpStickersVersion } from './stickerwindow.js';
import { writeLayout } from './stickergroups.js';
import { writeBlob } from '../media/blobs.js';
import { ulid } from './ulid.js';

const FLAG = 'stickers.preset_imported';

interface PresetSticker {
  label: string;
  aliases?: string[];
  file: string;
}
interface PresetGroup {
  name: string;
  stickers: PresetSticker[];
}
interface PresetManifest {
  version: number;
  generated_at?: string;
  count?: number;
  groups: PresetGroup[];
}

function presetDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'assets', 'preset-stickers'), // dist：bundle 在 dist/server.js
    path.join(appRoot(), 'assets', 'preset-stickers'), // dev：仓库根
    path.join(appRoot(), 'dist', 'assets', 'preset-stickers'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  }
  return null;
}

export function importPresetStickers(): { imported: number; skipped: number; groups: number; reason?: string } {
  const flagged = getSetting(FLAG);
  if (flagged?.plain) return { imported: 0, skipped: 0, groups: 0, reason: 'already' };

  const existing = listStickers();
  if (existing.length > 0) {
    setSetting(FLAG, { plain: JSON.stringify({ at: Date.now(), reason: 'existing', imported: 0, skipped: existing.length }) });
    return { imported: 0, skipped: existing.length, groups: 0, reason: 'existing' };
  }

  const dir = presetDir();
  if (!dir) return { imported: 0, skipped: 0, groups: 0, reason: 'missing' };

  let manifest: PresetManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as PresetManifest;
  } catch {
    return { imported: 0, skipped: 0, groups: 0, reason: 'bad-manifest' };
  }
  if (!Array.isArray(manifest.groups) || manifest.groups.length === 0) {
    return { imported: 0, skipped: 0, groups: 0, reason: 'empty-manifest' };
  }

  const labelToId = new Map<string, string>();
  let imported = 0;
  let skipped = 0;
  const groups: { id: string; name: string; ids: string[] }[] = [];
  const db = getDb();
  const now = Date.now();
  /**
   * ★ 2026-12-01：**批量直插**，不逐张走 `createSticker()`。
   *   逐张 `createSticker` 会每张都 `reconcileStickerConflicts()` + `unshiftStickerOrder()`，
   *   87 张实测首启 51 秒（验收 40 秒超时直接红）。这里一条事务插完，最后统一重算冲突/版本/布局。
   *   标签与别名在导出时就是合法的；这里仍走 validateLabel / aliasIssues 兜一层。
   */
  db.exec('BEGIN');
  try {
    for (let gi = 0; gi < manifest.groups.length; gi++) {
      const g = manifest.groups[gi]!;
      const ids: string[] = [];
      for (const s of Array.isArray(g.stickers) ? g.stickers : []) {
        const v = validateLabel(String(s.label ?? ''));
        const file = String(s.file ?? '').trim();
        if (v.ok === false || !file || file.includes('..') || file.includes('/') || file.includes('\\')) {
          skipped++;
          continue;
        }
        const full = path.join(dir, 'files', file);
        if (!fs.existsSync(full)) {
          skipped++;
          continue;
        }
        const key = normalizeKey(v.label);
        if (!key || labelToId.has(key)) {
          skipped++;
          continue;
        }
        const data = fs.readFileSync(full);
        const ext = path.extname(file) || '.png';
        const blob = writeBlob(data, ext);
        const dup = listStickers().find((x) => x.blob === blob || normalizeKey(x.label) === key);
        if (dup) {
          labelToId.set(key, dup.id);
          ids.push(dup.id);
          skipped++;
          continue;
        }
        const id = `stk_${ulid()}`;
        const aliases = aliasIssues(s.aliases ?? []).list;
        db.prepare(
          'INSERT INTO stickers (id,blob,thumb,label,aliases_json,scope,owner_id,uses,last_used_at,created_at,normalized_key,conflict) VALUES (?,?,?,?,?,?,?,0,NULL,?,?,0)',
        ).run(id, blob, null, v.label, JSON.stringify(aliases), 'global', null, now, key);
        labelToId.set(key, id);
        ids.push(id);
        imported++;
      }
      if (ids.length) groups.push({ id: `preset-${gi + 1}`, name: g.name || `预设 ${gi + 1}`, ids });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  reconcileStickerConflicts();
  bumpStickersVersion();

  const allIds = listStickers().map((s) => s.id);
  if (groups.length) writeLayout({ groups }, allIds);
  setSetting(FLAG, {
    plain: JSON.stringify({ at: Date.now(), version: manifest.version ?? 1, imported, skipped, groups: groups.length }),
  });
  return { imported, skipped, groups: groups.length };
}
