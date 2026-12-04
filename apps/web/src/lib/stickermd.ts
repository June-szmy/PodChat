// 内联表情的文本变换（v0.22）：把正文里的 `[标签]` 换成 markdown 图片
//
// ★ 为什么在这里（纯模块、无 React）：
//   ① `MarkdownCore` 要在 SSR 验收里被真渲染，变换必须是纯函数；
//   ② 「哪些方括号不能动」的判据（围栏代码块 / 行内代码 / 真链接 / 引用定义）
//      `filepaths.ts` 早就写好了（v0.21.13 那一轮修的 bug C），这里**复用同一份扫描**，
//      绝不另写一套 —— 两套扫描必然漂移，漂移出来就是「代码块里的标签变成了图」。
//
// ★ 设计前提（六月 2026-11-29 定的）：正文**永远留 `[标签]` 原文**，只有界面把它换图。
//   于是导出、搜索、复制、L1 上下文全都不用改；代价是改名字/删表情会让历史气泡跟着变。
//
// ★★ 命中口径必须和后端 `core/stickers.ts` 的 `normalizeKey` 逐字符一致。
//   验收 `accept-inline-sticker` 里有一条逐样本比两边的断言（复制一份规则 + 一条防漂移断言，
//   比制造跨包依赖便宜 —— 和 `db/index.ts` 抄 `normalizeKey` 那次同一个理由）。
//
// Created by Zhili
// Executive Produced by June
import { backtickSpans, linkRanges } from './filepaths.ts';

/** 一条可供渲染的表情（前端视图：比 `StickerDto` 少一些，只留渲染 + 命中要用的） */
export interface StickerRef {
  id: string;
  /** 带方括号的原文，如 `[鲸鱼娘点头]` */
  label: string;
  /** 去方括号的裸词 */
  inner: string;
  aliases: string[];
  blob: string;
  thumb: string | null;
  scope: 'global' | 'agent';
  ownerId: string | null;
  uses: number;
}

/**
 * 两层索引：
 *   · `global`  —— `scope='global'` 的表情，谁都能用；
 *   · `byOwner` —— `scope='agent'` 的私有表情，按 ownerId 分表。
 *
 * ★★ 为什么不是一张扁平表（群评审猫猫 / 小克 / 小嘎三人一致）：两个 agent 各有一张
 *   同名私有表情时，扁平表会把它俩当成「撞车」互相连坐全丢；分表之后只在**同一层**里
 *   才判撞车，A 的消息查 A 那张、B 的消息查 B 那张。
 */
export interface StickerIndex {
  byId: Map<string, StickerRef>;
  global: Map<string, StickerRef>;
  byOwner: Map<string, Map<string, StickerRef>>;
  /** 每次重建 +1（订阅 / memo 用；对象本身也换，双保险） */
  version: number;
}

/** 空索引（首屏映射表还没到时的占位：此时**不做任何转换**，先显示原文） */
export const EMPTY_STICKER_INDEX: StickerIndex = {
  byId: new Map(),
  global: new Map(),
  byOwner: new Map(),
  version: 0,
};

/**
 * 命名空间的比较键（**必须和 `apps/server/src/core/stickers.ts` 的 `normalizeKey` 一致**）：
 * NFKC（全角 → 半角）→ 去首尾方括号 / 空白 → 小写 → 去内部空白。
 */
export function normalizeKey(raw: string): string {
  let s = String(raw ?? '');
  try {
    s = s.normalize('NFKC');
  } catch {
    /* 环境没有 normalize 也不会崩 */
  }
  s = s.replace(/^[\s[［]+|[\s\]］]+$/g, '');
  s = s.toLowerCase();
  s = s.replace(/\s+/g, '');
  return s;
}

/** 去掉首尾方括号（保留内部空白 —— 它进的是 alt） */
export function labelInner(label: string): string {
  return String(label ?? '').replace(/^[\s[［]+|[\s\]］]+$/g, '');
}

/** 存量坏标签：方括号成对、但里面又夹了方括号（v0.22 起新数据存不进来） */
function badInner(inner: string): boolean {
  return /[[\]]/.test(inner);
}

/** 把后端列表建成两层索引 */
export function buildStickerIndex(
  list: readonly { id: string; label: string; aliases: string[]; blob: string; thumb: string | null; scope: 'global' | 'agent'; ownerId: string | null; uses: number; conflict?: boolean }[],
  version = 1,
): StickerIndex {
  const index: StickerIndex = { byId: new Map(), global: new Map(), byOwner: new Map(), version };
  /**
   * 撞了键的那**一层里**、那个 key 直接作废（宁可不渲，不渲错）。
   * ★ 必须按 key 记，不能按表情记 —— 同一个表情有好几个 key（label + 别名），
   *   只有真的撞上的那个才该作废，别的键还要能用。
   */
  const deadGlobal = new Set<string>();
  const deadByOwner = new Map<string, Set<string>>();
  const put = (layer: Map<string, StickerRef>, deadSet: Set<string>, key: string, ref: StickerRef): void => {
    if (!key || deadSet.has(key)) return;
    const cur = layer.get(key);
    if (cur && cur.id !== ref.id) {
      layer.delete(key);
      deadSet.add(key);
      return;
    }
    layer.set(key, ref);
  };

  for (const s of list) {
    if (s.conflict) continue;
    const inner = labelInner(s.label);
    if (!inner || badInner(inner)) continue;
    const ref: StickerRef = {
      id: s.id,
      label: s.label,
      inner,
      aliases: Array.isArray(s.aliases) ? s.aliases : [],
      blob: s.blob,
      thumb: s.thumb,
      scope: s.scope,
      ownerId: s.ownerId,
      uses: Number(s.uses ?? 0),
    };
    index.byId.set(ref.id, ref);
    const keys = new Set<string>([normalizeKey(s.label), ...ref.aliases.map((a) => normalizeKey(a))]);
    const isOwn = s.scope === 'agent' && !!s.ownerId;
    let layer = index.global;
    let deadSet = deadGlobal;
    if (isOwn) {
      const owner = s.ownerId!;
      let m = index.byOwner.get(owner);
      if (!m) {
        m = new Map();
        index.byOwner.set(owner, m);
      }
      let d = deadByOwner.get(owner);
      if (!d) {
        d = new Set();
        deadByOwner.set(owner, d);
      }
      layer = m;
      deadSet = d;
    }
    for (const k of keys) put(layer, deadSet, k, ref);
  }
  return index;
}

/**
 * 查一个键：**先查发送者自己的私有表，再退全局**（自己的赢）。
 * `senderId` 为空（用户消息）时只查全局 —— 用户本来也看不到别人的私有表情。
 */
export function resolveSticker(index: StickerIndex | null | undefined, key: string, senderId?: string | null): StickerRef | null {
  if (!index || !key) return null;
  if (senderId) {
    const own = index.byOwner.get(senderId);
    const hit = own?.get(key);
    if (hit) return hit;
  }
  return index.global.get(key) ?? null;
}

/** markdown 图片的目标：只认我们自己拼出来的形状（`mdUrlTransform` 也按这条校验） */
export function stickerSrc(id: string): string {
  return `sticker:${id}`;
}

/** 从 `sticker:<id>` 里取 id；形状不对返回 null */
export function stickerIdFromSrc(src: string): string | null {
  if (typeof src !== 'string' || !src.startsWith('sticker:')) return null;
  const id = src.slice('sticker:'.length);
  return /^stk_[0-9A-Z]{26}$/.test(id) ? id : null;
}

// ---------------------------------------------------------------- 变换

const FENCE_RE = /^(```|~~~)/;

/**
 * 把正文预处理成「命中的标签变 markdown 图片」，交给 ReactMarkdown 渲染。
 *
 * 位置：**必须在 `wrapVirtualPathsForMarkdown` 之前**跑 —— 先出图片语法，
 * 路径那一步会把 `![alt](src)` 当成 link range 整段跳过（`linkRanges` 已经认这种形态）。
 */
export function wrapStickerTokensForMarkdown(
  text: string,
  index: StickerIndex | null | undefined,
  senderId?: string | null,
): string {
  const src = String(text ?? '');
  if (!src || !src.includes('[') || !index || index.byId.size === 0) return src;
  const lines = src.split('\n');
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (FENCE_RE.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence || !line.includes('[')) {
      out.push(line);
      continue;
    }
    out.push(wrapLine(line, index, senderId));
  }
  return out.join('\n');
}

/** 处理一行：跳过反引号 span / 真链接区间，只替换剩下的普通方括号 */
function wrapLine(line: string, index: StickerIndex, senderId?: string | null): string {
  const spans = backtickSpans(line);
  const ranges = linkRanges(line, spans);
  const blocked = (i: number): boolean =>
    spans.some((s) => i >= s.start && i < s.end) || ranges.some((r) => i >= r.start && i < r.end);

  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '[' || blocked(i)) {
      out += line[i];
      i += 1;
      continue;
    }
    // 配对到最外层 `]`（嵌套按栈算；span / range 里的括号不参与）
    let depth = 0;
    let close = -1;
    for (let j = i; j < line.length; j += 1) {
      if (blocked(j)) continue;
      const ch = line[j];
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close < 0) {
      out += line[i];
      i += 1;
      continue;
    }
    const after = line[close + 1] ?? '';
    /**
     * ★ 后面紧跟 `(` 或 `[` 的一律不动：那是 markdown 链接 / 引用。
     *   `linkRanges` 正常情况下已经把它算进区间了，这里是第二道 —— 少一道就可能
     *   把 `[文字](url)` 的 label 吃掉，变成一张图加一段裸 URL。
     */
    if (after === '(' || after === '[') {
      out += line[i];
      i += 1;
      continue;
    }
    const token = line.slice(i, close + 1);
    const hit = resolveSticker(index, normalizeKey(token), senderId);
    if (!hit) {
      out += line[i];
      i += 1;
      continue;
    }
    /**
     * alt 用带方括号的原文（复制、无障碍、图挂了都还有字）。
     * 不转义方括号：`validateLabel` 早就挡掉了 `\` `` ` `` `<>#|{}`，v0.22 又挡了内部 `[]`,
     * 而 `[标签]` 这对括号是**成对**的 —— markdown 的 link text 允许嵌套成对方括号。
     */
    out += `![${hit.label}](${stickerSrc(hit.id)})`;
    i = close + 1;
  }
  return out;
}

/**
 * 正文是不是「只有 1~2 个表情、没有别的字」（走无气泡大图那条显示分支用）。
 *
 * ★ 判据必须比正则严（猫猫第二轮点出来）：光看形状的话，`[随便]` 这种**没命中**的
 *   方括号也会被当成表情，于是整条消息被排成一堆文字替身；带附件的消息也会被排坏。
 *   所以：只认 `kind='text'`、无附件、每个 token 都真命中映射。
 */
export function stickerOnlyRefs(
  text: string,
  index: StickerIndex | null | undefined,
  senderId?: string | null,
  opts: { hasAttachments?: boolean } = {},
): StickerRef[] | null {
  if (opts.hasAttachments) return null;
  const src = String(text ?? '').trim();
  if (!src || !index || index.byId.size === 0) return null;
  const tokens = src.split(/\s+/);
  if (tokens.length === 0 || tokens.length > 2) return null;
  const out: StickerRef[] = [];
  for (const t of tokens) {
    if (!/^\[[^[\]\n]+\]$/.test(t)) return null;
    const hit = resolveSticker(index, normalizeKey(t), senderId);
    if (!hit) return null;
    out.push(hit);
  }
  return out;
}
