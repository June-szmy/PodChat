// 表情分组 + 手动顺序（v0.23.0）
//
// ★★ 为什么不做成 `stickers.group_id` 列 / 新建 `sticker_groups` 表：
//   那要动 schema（v12 已经被 v0.20 外部 agent 通道预定了），而分组+排序本来就是
//   **一个单用户的、几十条的小配置** —— 一份 JSON 文档足够，零 DDL。
//   代价是并发写会整篇覆盖，所以带一个 `rev` 做乐观并发（两个标签页同时拖会 409）。
//
// ★ 数据形状：`settings['stickers.layout'] = { rev, groups: [{ id, name, ids: [...] }] }`
//   · 组顺序 = 数组顺序；组内顺序 = ids 顺序；
//   · `default` 组永远存在、永远第一、不可删不可改名、不受每组条数上限约束；
//   · 一张贴纸只能在一个组里（写入时后面的组里重复 id 剔除）；
//   · **读的时候过滤悬空 id**（删表情时已经摘过一次，但老库/并发仍可能残留）。
//
// ★ 迁移：老的 `settings['stickers.order']`（v0.22.1）在**读**的时候合成到默认组里，
//   **不在读路径写库**（两个标签页同时首读会竞写，评审小克点的）。
//   真正落库要等第一次写操作（PUT layout / 新建 / 删除 / 老 /order）。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';
import { ulid } from './ulid.js';

export const DEFAULT_GROUP_ID = 'default';
export const DEFAULT_GROUP_NAME = '默认';
/** 组数上限（防坏数据，也防面板标签多到没法点） */
export const MAX_GROUPS = 20;
/** 组名字符数上限（**字符不是字节**：中文 3 字节一个字，按字节 7 个字就超了） */
export const MAX_GROUP_NAME_CHARS = 20;
/** 每组贴纸上限（默认组豁免：迁老库/删大组回填都会一次性超过它） */
export const MAX_PER_GROUP = 200;

const KEY = 'stickers.layout';
/** v0.22.1 的老键，只用来做一次性迁移 */
const LEGACY_ORDER_KEY = 'stickers.order';

export interface StickerGroup {
  id: string;
  name: string;
  ids: string[];
}

export interface StickerLayout {
  /** 每次写 +1；PUT 要带上来做乐观并发 */
  rev: number;
  groups: StickerGroup[];
}

function readLegacyOrder(): string[] {
  try {
    const row = getSetting(LEGACY_ORDER_KEY);
    if (!row?.plain) return [];
    const parsed = JSON.parse(row.plain) as { ids?: unknown } | unknown[];
    const arr = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { ids?: unknown }).ids) ? (parsed as { ids: unknown[] }).ids : [];
    return arr.filter((x): x is string => typeof x === 'string' && !!x);
  } catch {
    return [];
  }
}

function readRaw(): StickerLayout | null {
  try {
    const row = getSetting(KEY);
    if (!row?.plain) return null;
    const p = JSON.parse(row.plain) as { rev?: unknown; groups?: unknown };
    if (!Array.isArray(p.groups)) return null;
    return { rev: Number(p.rev) || 0, groups: p.groups as StickerGroup[] };
  } catch {
    return null;
  }
}

/** 当前落库的版本号（没落过库 = 0；迁移合成也算 0） */
export function readLayoutRev(): number {
  return readRaw()?.rev ?? 0;
}

/**
 * 读布局（**只读路径：绝不写库**）。
 *
 * @param allIds 库里现在真实存在的贴纸 id；给了就过滤悬空 id 并补上没归组的。
 */
export function readLayout(allIds?: string[]): StickerLayout {
  const raw = readRaw();
  const groupsIn = raw ? raw.groups : [{ id: DEFAULT_GROUP_ID, name: DEFAULT_GROUP_NAME, ids: readLegacyOrder() }];
  const rev = raw?.rev ?? 0;
  const known = allIds ? new Set(allIds) : null;
  const used = new Set<string>();
  const groups: StickerGroup[] = [];
  for (const g of groupsIn) {
    const id = typeof g?.id === 'string' ? g.id : '';
    const name = typeof g?.name === 'string' ? g.name : '';
    if (!id) continue;
    const ids: string[] = [];
    for (const sid of Array.isArray(g.ids) ? g.ids : []) {
      if (typeof sid !== 'string' || !sid) continue;
      if (known && !known.has(sid)) continue; // 悬空 id
      if (used.has(sid)) continue; // 一张只能在一个组
      used.add(sid);
      ids.push(sid);
    }
    groups.push({ id, name: name || DEFAULT_GROUP_NAME, ids });
  }
  // 默认组永远存在、永远第一
  const defIdx = groups.findIndex((g) => g.id === DEFAULT_GROUP_ID);
  let def: StickerGroup;
  if (defIdx >= 0) {
    def = groups.splice(defIdx, 1)[0]!;
    def = { ...def, name: DEFAULT_GROUP_NAME };
  } else {
    def = { id: DEFAULT_GROUP_ID, name: DEFAULT_GROUP_NAME, ids: [] };
  }
  // 没归组的补到默认组尾巴（按传入顺序 —— 调用方一般给 already-sorted 的列表）
  if (allIds) for (const sid of allIds) if (!used.has(sid)) def.ids.push(sid);
  return { rev, groups: [def, ...groups.filter((g) => g.id !== DEFAULT_GROUP_ID)] };
}

/**
 * 写布局（整文档覆盖 + 归一化）。
 *
 * @param allIds 库里全部贴纸 id（用来把没提到的补进默认组尾巴）
 * @param expectedRev 客户端带来的 rev；不匹配抛 `LayoutConflictError`
 */
export function writeLayout(input: { groups: StickerGroup[] }, allIds: string[], expectedRev?: number): StickerLayout {
  const cur = readLayout(allIds);
  if (typeof expectedRev === 'number' && expectedRev !== cur.rev) {
    throw new LayoutConflictError(cur);
  }
  const known = new Set(allIds);
  const used = new Set<string>();
  const groups: StickerGroup[] = [];
  for (const g of Array.isArray(input.groups) ? input.groups : []) {
    const id = typeof g?.id === 'string' ? g.id.trim() : '';
    if (!id || id === DEFAULT_GROUP_ID) continue; // 默认组单独处理
    if (groups.length >= MAX_GROUPS - 1) break;
    const chars = Array.from(String(g?.name ?? '').trim()).filter((c) => c !== '\n' && c !== '\r');
    const name = chars.slice(0, MAX_GROUP_NAME_CHARS).join('') || DEFAULT_GROUP_NAME;
    const ids: string[] = [];
    for (const sid of Array.isArray(g.ids) ? g.ids : []) {
      if (typeof sid !== 'string' || !sid) continue;
      if (!known.has(sid) || used.has(sid)) continue;
      used.add(sid);
      ids.push(sid);
      if (ids.length >= MAX_PER_GROUP) break;
    }
    groups.push({ id, name, ids });
  }
  // 默认组：保留客户端给的顺序，再补上没提到的
  const rawDefault = Array.isArray(input.groups) ? input.groups.find((g) => g?.id === DEFAULT_GROUP_ID) : null;
  const defIds: string[] = [];
  for (const sid of Array.isArray(rawDefault?.ids) ? rawDefault!.ids : []) {
    if (typeof sid !== 'string' || !sid) continue;
    if (!known.has(sid) || used.has(sid)) continue;
    used.add(sid);
    defIds.push(sid);
  }
  for (const sid of allIds) if (!used.has(sid)) defIds.push(sid);
  const next: StickerLayout = { rev: cur.rev + 1, groups: [{ id: DEFAULT_GROUP_ID, name: DEFAULT_GROUP_NAME, ids: defIds }, ...groups] };
  setSetting(KEY, { plain: JSON.stringify(next) });
  return next;
}

/** 乐观并发失败（路由映射成 409，把最新布局一起带回去让客户端重试） */
export class LayoutConflictError extends Error {
  constructor(public current: StickerLayout) {
    super('表情分组已被另一个窗口改过');
    this.name = 'LayoutConflictError';
  }
}

/** 拍平成 id 数组（选窗 / 渲染顺序都吃这个） */
export function flattenLayout(layout: StickerLayout): string[] {
  const out: string[] = [];
  for (const g of layout.groups) for (const id of g.ids) if (!out.includes(id)) out.push(id);
  return out;
}

/** 某张贴纸在哪个组（不在任何组 → 默认组） */
export function groupOf(layout: StickerLayout, stickerId: string): string {
  for (const g of layout.groups) if (g.ids.includes(stickerId)) return g.id;
  return DEFAULT_GROUP_ID;
}

/** 新建分组（返回新组 id） */
export function newGroupId(): string {
  return `grp_${ulid()}`;
}
