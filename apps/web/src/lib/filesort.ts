// 文件列表排序（v0.24.0）—— 纯函数，验收直接 import
//
// 六月 2026-11-30：「排序方式能不能自选？参考 Windows 的排序方式」。
//   · 四个键：名称 / 修改日期 / 类型（扩展名）/ 大小；目录**永远在前**（Windows 也是）；
//   · 名称用 `localeCompare(zh-Hans-CN, {numeric:true})` —— `file2` 排在 `file10` 前面；
//   · 目录组内没有「大小」可言，统一按名称排（评审小克要求写进真值表）。
//
// Created by Zhili
// Executive Produced by June
export type SortKey = 'name' | 'mtime' | 'type' | 'size';
export type SortDir = 'asc' | 'desc';

export interface Sortable {
  name: string;
  kind: 'file' | 'dir';
  size?: number;
  mtime?: number;
}

export const SORT_KEYS: { key: SortKey; label: string }[] = [
  { key: 'name', label: '名称' },
  { key: 'mtime', label: '修改日期' },
  { key: 'type', label: '类型' },
  { key: 'size', label: '大小' },
];

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/** `a.tar.gz` → `.gz`；没有扩展名 → ''；点开头的隐藏文件不当扩展名 */
export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  if (i <= 0) return '';
  return name.slice(i).toLowerCase();
}

/** 默认排序：名称升序（Windows 打开一个文件夹也是这个） */
export const DEFAULT_SORT: { key: SortKey; dir: SortDir } = { key: 'name', dir: 'asc' };

export function sortEntries<T extends Sortable>(entries: readonly T[], key: SortKey, dir: SortDir): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  const byName = (a: T, b: T): number => collator.compare(a.name, b.name);
  return [...entries].sort((a, b) => {
    // 目录永远在前；两个都是目录时按下面的键继续比
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    // 目录没有大小，组内按名称（评审小克）
    if (a.kind === 'dir' || key === 'name') return byName(a, b) * sign;
    let r = 0;
    if (key === 'mtime') r = (a.mtime ?? 0) - (b.mtime ?? 0);
    else if (key === 'size') r = (a.size ?? 0) - (b.size ?? 0);
    else if (key === 'type') {
      const ea = extOf(a.name);
      const eb = extOf(b.name);
      r = ea === eb ? 0 : collator.compare(ea, eb);
    }
    // 键相等时用名称兜底，保证顺序稳定（不然每次刷新顺序可能变）
    return r === 0 ? byName(a, b) : r * sign;
  });
}
