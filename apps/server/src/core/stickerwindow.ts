// 表情清单的 epoch 窗口（v0.13.2）
//
// ★★ 这个文件存在的唯一理由，是把「清单成员什么时候变」从**时钟**手里拿回来。
//
//   历史（同一条 bug 的三种化身）：
//     v0.13  按 `uses DESC, last_used_at DESC` 排 → **每用一次**顺序就变
//     v0.13.1 改成按天轮换 → **每天零点**成员就变（会话跨零点时中途变）
//     现在   按 `epoch_seq` 变 → 只在**明确事件**上变
//
//   千问原话：「根因不是排序键选错，是**清单成员绑定了一个会自己走的时钟**。」
//   这句是这三轮评审里我最服气的一句。
//
// ★ 触发事件（只有这些）：
//   ① 用户增删改表情库（全局 stickers_version 变化）
//   ② 距上次刷新超过 7 天（长会话饿死兜底）
//   ③ 从没有过快照（首次）
//
// ★ 刷新时机：**user turn 开始那一刻**。
//   不是「子轮边界」—— 一次 user turn 内 A→B→C 三个 agent 看必须到同一份清单，
//   否则 C 想发 A 刚发过的那张，发现不在清单里。
//   也不是「定时器」—— 那又变回时钟驱动了。
//
// ★ 群级而不是全局：表情库是全局的，但静态段是**每群一份**。
//   如果 epoch 是全局单值，用户加一张表情 → 所有群的静态段同时失效 → 缓存雪崩。
//   所以：全局只维护版本号，**每个群自己惰性对账**。
//
// Created by Zhili
// Executive Produced by June
import { createHash } from 'node:crypto';
import { getSetting, setSetting } from './repo.js';
import type { Sticker } from './stickers.js';

/**
 * 常驻位：按 `uses` 取前 N 个（v0.22.2 从 10 → 16）。
 * ★ 排序**只在重算那一刻**算一次，然后冻进窗口快照 —— 不能每轮现算，
 *   否则发一张表情清单顺序就变，正是 v0.13.1 修掉的「每轮全价」。
 */
export const PINNED_SLOTS = 16;
/** 清单总长（v0.22.2 从 30 → 40：常驻多了，轮换位也要跟着多，不然冷门表情更难露脸） */
export const WINDOW_SIZE = 40;
/** 超过这么多天没刷新就强制刷一次（长会话兜底，防止冷门表情永久饿死） */
export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** 每群一份，键里带 chatId */
const KEY_PREFIX = 'stickers.window.';
/** 全局版本号（增删改表情时 ++） */
const VERSION_KEY = 'stickers.version';

export interface StickerWindow {
  /** 单调递增。变了 = 静态段的表情段变了 = 一次显式的 cache 失效 */
  seq: number;
  /** 算这份快照时，全局 version 是多少 */
  seenVersion: number;
  /** 算的时间 */
  at: number;
  /** 冻结的 id 列表（**按输出顺序**） */
  ids: string[];
  /**
   * ★ v0.13.4：这批 id 里哪些来自**固定位**（`uses` 前 10）。
   *
   *   为什么要存下来而不是事后算：`uses` 会随着使用变化，
   *   事后算会把「当时是固定位的」算成「当时是轮换的」——
   *   那正是「说做了什么 ≠ 真的做了什么」。
   *   这份快照要能回答「为什么这一轮它没用那张表情」，就不能拿现在的账去还原过去的账。
   *
   *   ★ 老快照没有这个字段 → `shouldRefresh` 会因此重算一次（升级是一次显式事件）。
   */
  pinnedIds?: string[];
  /** ★ v0.13.4：这份快照是「库小不轮换 / 只固定位 / 真轮换」里的哪种（why 里要写） */
  mode?: WindowParts['mode'];
}

/**
 * 选窗的完整分解（v0.13.4 从 `selectWindow` 里拆出来）。
 *
 * ★ 纯函数、无时间来源 —— 这是「清单不许绑在会自己走的时钟上」这条规矩的落点。
 *   拆出来的原因：`why` 要记「固定位几条 / 轮换位几条」，
 *   而这两件事必须和**真正渲染出去的字符串**同源，不能各算一遍。
 */
export interface WindowParts {
  /** 最终输出顺序（= prompt 里的顺序） */
  ids: string[];
  /** 其中来自固定位的 */
  pinned: string[];
  /** 其中来自轮换/剩余位的 */
  rotated: string[];
  /** all = 库太小不轮换；pinned = 只有固定位；rotating = 真在轮换 */
  mode: 'all' | 'pinned' | 'rotating';
  /** 轮换窗口总数（0 = 不轮换） */
  windows: number;
  /** 这一 epoch 落在第几个窗口 */
  slot: number;
}

// ---------------------------------------------------------------- 全局版本

export function readStickersVersion(): number {
  const row = getSetting(VERSION_KEY);
  const n = Number(row?.plain ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** 表情库变了就 ++。★ 由 stickers.ts 的增删改调用 */
export function bumpStickersVersion(): number {
  const next = readStickersVersion() + 1;
  setSetting(VERSION_KEY, { plain: String(next) });
  return next;
}

// ---------------------------------------------------------------- 选窗策略（纯函数）

/**
 * 从一堆表情里挑出这一 epoch 要展示的那 30 个。
 *
 * ★ 纯函数，别在这里读库 —— 验收要能直接 import 跑。
 *
 * 规则：
 *   - **固定位**：`uses DESC, created_at ASC, id ASC` 取前 `pinnedLimit` 个。
 *     ★ 这意味着**新加的表情永远进不了固定位**，只能靠轮换露脸。
 *       这是刻意的（常用度是攒出来的），但必须写出来 —— 别让人以为「常用会自动置顶」。
 *   - **轮换位**：剩下的按 `created_at ASC, id ASC` 稳定排序，按 `seq` 取一段窗口并环绕。
 *   - 数量不足时原样返回，不轮换。
 */
export function selectWindow(input: { stickers: Sticker[]; seq: number; pinnedLimit?: number; size?: number }): string[] {
  return selectWindowParts(input).ids;
}

/** 选窗 + 分解（`selectWindow` 的实现，`why` 的快照也从这里取口径） */
export function selectWindowParts(input: { stickers: Sticker[]; seq: number; pinnedLimit?: number; size?: number; order?: string[] }): WindowParts {
  /**
   * ★ v0.22.1：用户摆过顺序就按**他摆的顺序**选窗（六月：「比起置顶，要能调顺序」）。
   *   语义：前 `pinnedLimit` 条 = 固定位（常驻清单），其余按顺序轮换。
   *   没有顺序时走下面那套老策略（uses 固定位 + createdAt 轮换），升级上来的老库不突变。
   */
  if (input.order && input.order.length > 0) return selectWindowByOrder(input, input.order);
  const pinnedLimit = input.pinnedLimit ?? PINNED_SLOTS;
  const size = input.size ?? WINDOW_SIZE;
  const all = input.stickers;
  if (all.length <= size) {
    const ids = all.map((s) => s.id);
    return { ids, pinned: [], rotated: ids, mode: 'all', windows: 0, slot: 0 };
  }

  const byCreated = [...all].sort((a, b) => {
    const ta = a.createdAt ?? 0;
    const tb = b.createdAt ?? 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const byUses = [...all].sort((a, b) => {
    if (b.uses !== a.uses) return b.uses - a.uses;
    const ta = a.createdAt ?? 0;
    const tb = b.createdAt ?? 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const pinned = byUses.slice(0, pinnedLimit);
  const pinnedIds = new Set(pinned.map((s) => s.id));
  const tail = byCreated.filter((s) => !pinnedIds.has(s.id));

  const tailSlots = size - pinned.length;
  // ★ guard：尾部不够填满轮换位时，不轮换（否则下面的取模会除零 / 出负数）
  if (tailSlots <= 0 || tail.length <= tailSlots) {
    const ids = [...pinned, ...tail].map((s) => s.id).slice(0, size);
    const pinnedSet = new Set(pinned.map((s) => s.id));
    return { ids, pinned: ids.filter((id) => pinnedSet.has(id)), rotated: ids.filter((id) => !pinnedSet.has(id)), mode: 'pinned', windows: 0, slot: 0 };
  }

  // 每个 epoch 往前挪一个窗口的宽度；窗口数是向上取整，保证能覆盖全部
  const windows = Math.max(1, Math.ceil(tail.length / tailSlots));
  const slot = ((input.seq % windows) + windows) % windows; // 负数也安全
  const offset = (slot * tailSlots) % tail.length;
  const rotated = [...tail.slice(offset), ...tail.slice(0, offset)];

  const shownRotated = rotated.slice(0, tailSlots);
  const ids = [...pinned, ...shownRotated].map((s) => s.id);
  return { ids, pinned: pinned.map((s) => s.id), rotated: shownRotated.map((s) => s.id), mode: 'rotating', windows, slot };
}

/**
 * ★ v0.22.1：按**用户摆的顺序**选窗。
 *
 *   顺序来自 `settings['stickers.order']`（`stickers.ts` 的 `readStickerOrder`），
 *   由调用方传进来 —— 本文件不 import `stickers.ts`（那边反过来依赖这里，会成环）。
 *
 *   规则：
 *     · 前 `pinnedLimit` 条 = 固定位（每轮都在清单里）
 *     · 其余按顺序轮换，轮换窗口宽度 = `size - pinnedLimit`
 *     · order 里已经不存在的 id（删了 / 坏数据）直接跳过
 *     · 没进 order 的表情（罕见：老库 + 并发）按 `created_at` 补在最后
 *
 *   ★ 输出顺序、pinned/rotated 的口径跟老策略一致 —— `why.epoch` 的哈希照旧只按 id 顺序算。
 */
function selectWindowByOrder(input: { stickers: Sticker[]; seq: number; pinnedLimit?: number; size?: number }, order: string[]): WindowParts {
  const pinnedLimit = input.pinnedLimit ?? PINNED_SLOTS;
  const size = input.size ?? WINDOW_SIZE;
  const byId = new Map(input.stickers.map((s) => [s.id, s]));
  const ordered: Sticker[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const s = byId.get(id);
    if (!s || seen.has(id)) continue;
    seen.add(id);
    ordered.push(s);
  }
  const rest = input.stickers
    .filter((s) => !seen.has(s.id))
    .sort((a, b) => {
      const ta = a.createdAt ?? 0;
      const tb = b.createdAt ?? 0;
      if (ta !== tb) return ta - tb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  const all = [...ordered, ...rest];
  if (all.length <= size) {
    const ids = all.map((s) => s.id);
    return { ids, pinned: [], rotated: ids, mode: 'all', windows: 0, slot: 0 };
  }

  /**
   * ★★ v0.22.2（六月）：「常驻能不能按使用次数来排？」
   *   能。常驻位 = **`uses` 前 `pinnedLimit` 个**；同分时按用户摆的顺序（order 下标），
   *   再按创建时间 / id 兜底 —— 全是稳定量。
   *   剩下的人按 **order 顺序**轮换（用户的手动顺序仍然决定轮换里谁先露脸）。
   */
  const orderIdx = new Map(all.map((s, i) => [s.id, i]));
  const pinned = [...all]
    .sort((a, b) => {
      if (b.uses !== a.uses) return b.uses - a.uses;
      const ia = orderIdx.get(a.id) ?? 0;
      const ib = orderIdx.get(b.id) ?? 0;
      if (ia !== ib) return ia - ib;
      const ta = a.createdAt ?? 0;
      const tb = b.createdAt ?? 0;
      if (ta !== tb) return ta - tb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .slice(0, Math.min(pinnedLimit, size));
  const pinnedSet = new Set(pinned.map((s) => s.id));
  // 轮换基底保持「用户摆的顺序」
  const tail = all.filter((s) => !pinnedSet.has(s.id));
  const ids = [...pinned, ...tail];
  const tailSlots = size - pinned.length;
  if (tailSlots <= 0 || tail.length <= tailSlots) {
    const out = ids.slice(0, size).map((s) => s.id);
    return { ids: out, pinned: out.filter((id) => pinnedSet.has(id)), rotated: out.filter((id) => !pinnedSet.has(id)), mode: 'pinned', windows: 0, slot: 0 };
  }
  const windows = Math.max(1, Math.ceil(tail.length / tailSlots));
  const slot = ((input.seq % windows) + windows) % windows;
  const offset = (slot * tailSlots) % tail.length;
  const rotated = [...tail.slice(offset), ...tail.slice(0, offset)];
  const shownRotated = rotated.slice(0, tailSlots);
  const outIds = [...pinned, ...shownRotated].map((s) => s.id);
  return { ids: outIds, pinned: pinned.map((s) => s.id), rotated: shownRotated.map((s) => s.id), mode: 'rotating', windows, slot };
}

// ---------------------------------------------------------------- 快照读写
export function readWindow(chatId: string): StickerWindow | null {
  const row = getSetting(KEY_PREFIX + chatId);
  if (!row?.plain) return null;
  try {
    const p = JSON.parse(row.plain) as StickerWindow;
    if (!Array.isArray(p.ids)) return null;
    return {
      seq: Number(p.seq) || 0,
      seenVersion: Number(p.seenVersion) || 0,
      at: Number(p.at) || 0,
      ids: p.ids.filter((x) => typeof x === 'string'),
      pinnedIds: Array.isArray(p.pinnedIds) ? p.pinnedIds.filter((x) => typeof x === 'string') : undefined,
      mode: p.mode === 'all' || p.mode === 'pinned' || p.mode === 'rotating' ? p.mode : undefined,
    };
  } catch {
    return null;
  }
}

function writeWindow(chatId: string, w: StickerWindow): StickerWindow {
  setSetting(KEY_PREFIX + chatId, { plain: JSON.stringify(w) });
  return w;
}

/** 这个窗口该不该重算（纯判断，好测） */
export function shouldRefresh(w: StickerWindow | null, version: number, now = Date.now(), maxAgeMs = MAX_AGE_MS): boolean {
  if (!w) return true;
  if (w.seenVersion !== version) return true;
  /**
   * ★ v0.13.4：老快照没有 `pinnedIds` —— 重算一次把它补上。
   *   这是一次**显式事件**（升级），不是时间驱动；升级后每个群最多刷一次。
   */
  if (!Array.isArray(w.pinnedIds)) return true;
  if (!w.mode) return true;
  if (now - w.at > maxAgeMs) return true;
  return false;
}

/**
 * 纯函数版「算下一个窗口」。
 *
 * ★ 把 `readWindow` / `writeWindow` 从决策里剥出来，验收才能用**假时钟**跑：
 *   跨零点、跨 7 天边界、连续 100 轮，输出哈希该不变就不变。
 *   `ensureWindow` 只剩「读 → 算 → 变了才写」。
 */
export function nextWindow(
  cur: StickerWindow | null,
  version: number,
  now: number,
  allStickers: Sticker[],
  maxAgeMs = MAX_AGE_MS,
  order?: string[],
): StickerWindow {
  if (!shouldRefresh(cur, version, now, maxAgeMs)) return cur!;
  // 重算时 seq 递增 —— 这就是那次「显式的 cache 失效事件」
  const seq = (cur?.seq ?? 0) + 1;
  const parts = selectWindowParts({ stickers: allStickers, seq, order });
  return { seq, seenVersion: version, at: now, ids: parts.ids, pinnedIds: parts.pinned, mode: parts.mode };
}

/**
 * 拿到（必要时新建）这个群的窗口。**只在 user turn 开始时调**。
 *
 * ★ 调用点是 `sendUserMessage` 里、选人之前 —— 那一刻上一轮已经结束，
 *   这一轮还没开始，是唯一的「干净边界」。
 */
export function ensureWindow(chatId: string, allStickers: Sticker[], now = Date.now(), order?: string[]): StickerWindow {
  const version = readStickersVersion();
  const cur = readWindow(chatId);
  if (!shouldRefresh(cur, version, now)) return cur!;
  return writeWindow(chatId, nextWindow(cur, version, now, allStickers, MAX_AGE_MS, order));
}

/** 删群时清掉它的窗口 */
export function dropWindow(chatId: string): void {
  try {
    setSetting(KEY_PREFIX + chatId, { plain: '' });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- why 的快照

/**
 * ★★ v0.13.4（千问第八轮第 5 条）：`body.why` 里记一份表达式快照。
 *
 *   要回答的问题是「**为什么这一轮它没用那张表情**」。现在能查的只有
 *   「静态段里有没有那一行」—— 而那一行是 30 条里挑出来的，
 *   没有 seq / 哈希 / 构成，事后只能靠猜。
 *
 *   `hash` 是对**真正渲染进 prompt 的 id 顺序**算的（不是对窗口算的）：
 *   预算截断会少列几条，如果哈希对窗口算，就会出现「哈希没变但 prompt 变了」。
 */
export interface StickerEpochSnapshot {
  /** 这一轮用的窗口是第几代 */
  seq: number;
  /** 算这份快照时的全局表情库版本 */
  seenVersion: number;
  /** 窗口是什么时候冻结的（ms） */
  at: number;
  /** 渲染进静态段的 id 顺序指纹（sha256 前 16 位） */
  hash: string;
  /** 渲染出去的条数 */
  shown: number;
  /** 因为 2KB 字节预算被截掉的条数 */
  omitted: number;
  /** 其中来自固定位的条数 / 来自轮换位的条数 */
  pinned: number;
  rotated: number;
  /** 库里一共多少张（> shown+omitted 说明还有窗口外的） */
  total: number;
  /** 选窗模式：all（库小不轮换）/ pinned（只固定位）/ rotating（真轮换） */
  mode: WindowParts['mode'];
}

export function epochSnapshot(input: {
  window: StickerWindow | null;
  shownIds: string[];
  omitted: number;
  total: number;
  mode?: WindowParts['mode'];
}): StickerEpochSnapshot | null {
  const w = input.window;
  if (!w) return null;
  const pinnedSet = new Set(w.pinnedIds ?? []);
  const pinned = input.shownIds.filter((id) => pinnedSet.has(id)).length;
  return {
    seq: w.seq,
    seenVersion: w.seenVersion,
    at: w.at,
    hash: hashIds(input.shownIds),
    shown: input.shownIds.length,
    omitted: input.omitted,
    pinned,
    rotated: input.shownIds.length - pinned,
    total: input.total,
    mode: input.mode ?? w.mode ?? 'rotating',
  };
}

/** id 列表的指纹（导出给验收用：断言「两份清单逐字节相同」） */
export function hashIds(ids: string[]): string {
  return createHash('sha256').update(ids.join('\n'), 'utf8').digest('hex').slice(0, 16);
}
