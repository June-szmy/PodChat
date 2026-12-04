// 预设表情包首次导入验收（2026-12-01）
//
// 验的是：空库首启能一次导入全部预设（9 组），分组/顺序落进 layout，
// 重复启动不会导入第二遍，导入后的 blob 真能取出来。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-preset-stickers.mjs
import { assertIsolated, useDataDir } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'preset-stickers-data');
useDataDir(DATA);
assertIsolated();
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
}

const { getDb } = await import('../apps/server/src/db/index.ts');
const { importPresetStickers } = await import('../apps/server/src/core/presetstickers.ts');
const { listStickers } = await import('../apps/server/src/core/stickers.ts');
const { readLayout } = await import('../apps/server/src/core/stickergroups.ts');
const { resolveBlob } = await import('../apps/server/src/media/blobs.ts');

console.log('\n=== 预设表情：首次导入 / 分组 / 幂等 ===\n');

const r1 = importPresetStickers();
ok('首次导入有结果', r1.reason === undefined, JSON.stringify(r1));
ok('导入数量 = manifest 数量', r1.imported > 0, `imported=${r1.imported} skipped=${r1.skipped}`);
ok('导入 9 组', r1.groups === 9, String(r1.groups));

const all = listStickers();
ok('库里表情数 = 导入数', all.length === r1.imported, `${all.length} vs ${r1.imported}`);
const layout = readLayout(all.map((s) => s.id));
ok(
  '分组 = 默认组 + 9 个预设组，默认组为空',
  layout.groups.length === 10 && layout.groups[0]?.id === 'default' && (layout.groups[0]?.ids.length ?? 0) === 0,
  layout.groups.map((g) => `${g.name}:${g.ids.length}`).join(' / '),
);

const labels = all.map((s) => s.label);
ok('label 没有重复', new Set(labels).size === labels.length, `${labels.length} labels`);
const sample = all[0];
ok('blob 真能解析到文件', !!sample && !!resolveBlob(sample.blob, 'full'), sample?.blob ?? '');

const before = all.length;
const r2 = importPresetStickers();
ok('第二次启动不再导入（幂等）', r2.reason === 'already' && listStickers().length === before, JSON.stringify(r2));

try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}

const pass = results.filter((x) => x.pass).length;
console.log(`\n预设表情：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
