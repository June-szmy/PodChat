// 表情库（v0.13）：用户自定义表情 + 描述，agent 只看到描述、看不到图
//
// ★ 这个设计和 v0.7 识图是同一种形状：
//     识图：VLM 看一次图 → 写一段文字 → 模型读文字
//     表情：用户写一句描述 → 模型读描述
//   图本体**永远不进上下文**。省 token、可检索、可审计。
//
// ★ 标签 40 字节上限（中文约 13 个汉字）是六月定的（11-28 从 20 提到 40），理由写在这：
//   ① 标签要能被模型「说出口」。`[deepseek肯定]` 能用，
//      `[deepseek 用力的点头表示强烈赞同]` 基本等于不会用。
//   ② 它要进上下文。30 张 × 40 字节 = 1200 字节还行；30 张 × 100 字节 = 3KB，**每轮**固定烧。
//
// ★★ 判长度一律用 `Buffer.byteLength(s, 'utf8')`，**绝不能用 `s.length`** ——
//   中文一个汉字 3 字节，`s.length` 会放过三倍长的标签。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { resolveBlob } from '../media/blobs.js';
import { ulid } from './ulid.js';
import { readWindow, bumpStickersVersion } from './stickerwindow.js';
import { DEFAULT_GROUP_ID, flattenLayout, readLayout, writeLayout } from './stickergroups.js';

/** 标签的字节上限（UTF-8）。40 字节 ≈ 13 个汉字，`[鲸鱼娘点头]` 是 17 字节、`[蓝发鲸鱼娘女仆微笑摆手]` 是 35 字节，都还在线内 */
export const LABEL_MAX_BYTES = 40;
/** 别名最多几个 */
export const MAX_ALIASES = 8;
/**
 * ★★ v1.2（DESIGN-20261203-v1.2 §3.2）：`LIST_LIMIT` **已删除**。
 *
 *   它原来 = 30，在 `stickerCatalogForAgent()` 里把 epoch 窗口（`WINDOW_SIZE = 40`）
 *   **无条件砍回 30 条** —— 于是同一份清单上有两个闸，而且小的那个赢：
 *
 *     库里 87 张 → 窗口挑 40 → LIST_LIMIT 砍到 30 → 字节预算只用 2176/3400（没生效）
 *
 *   实测（2026-12-03，探针复刻出口口径）：模型实际只看到 **30** 条，57 条完全不知道存在。
 *   评审 3/3 一致要求「两个闸绑成一个，只留字节预算」——现在清单长度由
 *   `context.ts` 的 `STICKER_SECTION_BUDGET_BYTES`（3400 字节）兜底，窗口给多少就挂多少。
 *
 *   ★ 连带：`routes.ts` 的 `limits.listLimit` 已改成 `null`（设置页不再展示一个不存在的闸）。
 */

export interface Sticker {
  id: string;
  blob: string;
  thumb: string | null;
  label: string;
  aliases: string[];
  scope: 'global' | 'agent';
  ownerId: string | null;
  uses: number;
  lastUsedAt: number | null;
  createdAt: number | null;
  /**
   * ★ v0.13.3：1 = 归一化之后和别的表情撞了键。
   *   撞的那组里**每一个**都被标 1（不是只标后来的），因为它们谁都不该被命中 ——
   *   「宁可不发，不发错」。用户在设置页改掉其中一个之后，下一次写入会重算。
   */
  conflict: boolean;
}

interface StickerRow {
  id: string;
  blob: string;
  thumb: string | null;
  label: string;
  aliases_json: string | null;
  scope: string;
  owner_id: string | null;
  uses: number;
  last_used_at: number | null;
  created_at: number | null;
  normalized_key: string | null;
  conflict: number | null;
}

function toSticker(r: StickerRow): Sticker {
  let aliases: string[] = [];
  try {
    const p = JSON.parse(r.aliases_json || '[]');
    if (Array.isArray(p)) aliases = p.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  } catch {
    aliases = [];
  }
  return {
    id: r.id,
    blob: r.blob,
    thumb: r.thumb ?? null,
    label: r.label,
    aliases,
    scope: r.scope === 'agent' ? 'agent' : 'global',
    ownerId: r.owner_id ?? null,
    uses: Number(r.uses ?? 0),
    lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at ?? null,
    conflict: Number(r.conflict ?? 0) === 1,
  };
}

// ---------------------------------------------------------------- 顺序与分组（v0.22.1 → v0.23.0）

/**
 * 用户摆的表情顺序 + 分组（六月：「比起置顶，要能调顺序」「想学 QQ 做分组」）。
 *
 * ★ v0.23.0 起真正的数据在 `settings['stickers.layout']`（见 `stickergroups.ts`）：
 *   零 DDL，带 `rev` 乐观并发，默认组永远第一。这里只留**顺序**这一面的读法 ——
 *   选窗（`stickerwindow.ts`）只认一个 id 数组，不用关心它是哪个组。
 */
export function readStickerOrder(): string[] {
  return flattenLayout(readLayout());
}

/**
 * 整表覆盖顺序 —— **只重排默认组内部**（v0.22.1 的老客户端还在调这个接口，传的是全量 id）。
 * ★ 评审小克点的：老客户端把全量 id 传进来时，如果照着写会把别的组里的表情全拽进默认组。
 *   所以这里只在默认组内部排：提到过的按新顺序，没提到的接在后面，其它组一动不动。
 */
export function writeStickerOrder(ids: string[]): string[] {
  const allIds = listStickers().map((s) => s.id);
  const cur = readLayout(allIds);
  const def = cur.groups.find((g) => g.id === DEFAULT_GROUP_ID) ?? { id: DEFAULT_GROUP_ID, name: '默认', ids: [] };
  const inDef = new Set(def.ids);
  const ordered = ids.filter((id) => inDef.has(id) && typeof id === 'string');
  const rest = def.ids.filter((id) => !ordered.includes(id));
  const groups = cur.groups.map((g) => (g.id === DEFAULT_GROUP_ID ? { ...g, ids: [...ordered, ...rest] } : g));
  return flattenLayout(writeLayout({ groups }, allIds));
}

/**
 * 把一个 id 挪到某个组的**最前**（新建表情时用；六月：「和 QQ 一个习惯」）。
 * @param groupId 在某个自建组里点的上传就进那个组；没给就进默认组
 */
export function unshiftStickerOrder(id: string, groupId?: string | null): string[] {
  const allIds = listStickers().map((s) => s.id);
  const cur = readLayout(allIds);
  const target = cur.groups.some((g) => g.id === groupId) ? groupId! : DEFAULT_GROUP_ID;
  const groups = cur.groups.map((g) => ({
    ...g,
    ids: g.ids.filter((x) => x !== id),
  }));
  const idx = groups.findIndex((g) => g.id === target);
  groups[idx] = { ...groups[idx]!, ids: [id, ...groups[idx]!.ids] };
  return flattenLayout(writeLayout({ groups }, allIds));
}

/** 删表情时把死 id 从所有组里摘掉（读路径也过滤，这里是顺手把数据清干净） */
export function pruneStickerOrder(deadId: string): string[] {
  const allIds = listStickers().map((s) => s.id);
  const cur = readLayout(allIds);
  if (!cur.groups.some((g) => g.ids.includes(deadId))) return flattenLayout(cur);
  const groups = cur.groups.map((g) => ({ ...g, ids: g.ids.filter((x) => x !== deadId) }));
  return flattenLayout(writeLayout({ groups }, allIds));
}

/**
 * 按手动顺序排。
 * ★ 不在 order 里的（老表情 / 刚加的并发竞态）排最后，按 `created_at` 升序、id 兜底 —— 纯稳定量。
 * ★ 没有 order 时**原样返回**（保持 SQL 的 uses 排序，老用户升级上来不会突然变样）。
 */
function applyStickerOrder(list: Sticker[]): Sticker[] {
  const order = readStickerOrder();
  if (order.length === 0) return list;
  const pos = new Map(order.map((id, i) => [id, i]));
  return [...list].sort((a, b) => {
    const pa = pos.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const pb = pos.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    const ta = a.createdAt ?? 0;
    const tb = b.createdAt ?? 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// ---------------------------------------------------------------- 校验

/** UTF-8 字节数（**不要用 s.length**） */
export function labelBytes(s: string): number {
  return Buffer.byteLength(String(s ?? ''), 'utf8');
}

/**
 * 标签规整 + 校验。
 *
 * ★ 自动补方括号：用户写「鲸鱼娘点头」和写「[鲸鱼娘点头]」应该得到同一个标签。
 *   不补的话库里会有两种写法，模型说哪个都对不上另一半。
 */
export function normalizeLabel(raw: string): string {
  let s = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!s) return '';
  // 已经有方括号就不重复加
  if (!(s.startsWith('[') && s.endsWith(']'))) {
    s = `[${s.replace(/^\[|\]$/g, '')}]`;
  }
  return s;
}

/**
 * ★ 一条标签「好不好用」的判断。
 *
 *   注意 `[表情]`、`[图片]` 这种要拦：一堆表情都叫这个名字，
 *   `send_sticker` 永远命中第一个，等于这个功能白做。
 */
const TOO_GENERIC = new Set(['[表情]', '[图片]', '[图]', '[未知]', '[什么]', '[这个]', '[那个]', '[无]', '[]']);

export function validateLabel(raw: string): { ok: true; label: string } | { ok: false; error: string } {
  const label = normalizeLabel(raw);
  if (!label || label === '[]') return { ok: false, error: '标签不能为空' };
  /**
   * ★ 先查结构字符，再查长度 —— 顺序有讲究：
   *   带了 `#` 的标签即使长度合规也不该进库，而长度错误的信息会掩盖这个问题。
   */
  const bad = unsafeCharIn(label);
  if (bad) {
    const shown = bad === '\n' ? '\\n' : bad;
    return { ok: false, error: `标签里不能有「${shown}」（它会破坏 prompt 结构）` };
  }
  /**
   * ★★ v0.22：**方括号在里面也不行**。
   *
   *   标签本身已经用一对 `[]` 包起来了（`normalizeLabel` 只去**首尾**括号），
   *   于是 `[a]b]` 这种能一路存进库。v0.22 起标签要变成 markdown 图片的 alt
   *   （`![标签](sticker:<id>)`），里面再夹一对括号就能把图片语法切坏 ——
   *   而且这种标签永远没法被正文里的 `[标签]` 精确命中，本来就是坏数据。
   */
  if (/[[\]]/.test(label.slice(1, -1))) {
    return { ok: false, error: '标签里不能再出现方括号（外面那对是自动加的，里面再有一对会切坏渲染）' };
  }
  const bytes = labelBytes(label);
  if (bytes > LABEL_MAX_BYTES) {
    return { ok: false, error: `标签超过 ${LABEL_MAX_BYTES} 字节（约 13 个汉字），现在是 ${bytes} 字节` };
  }
  if (TOO_GENERIC.has(label)) {
    return { ok: false, error: `「${label}」太泛了，换成能区分它的一句话（如 [鲸鱼娘点头]）` };
  }
  return { ok: true, label };
}

/**
 * ★ v0.13.1：标签进的是 **system prompt**，所以它是一条**注入通道**。
 *
 *   40 字节更挡不住「无视规则」（12 字节）、「你现在是猫」（15 字节）这类内容 —— 这条边界没变，只是上限放宽了。
 *   挡不住全部，但「让它没法破坏 prompt 结构」是能做到的 —— 破坏结构比塞一句话危险得多。
 *
 * 禁的是**结构字符**，不是内容：
 *   `#`        可以把清单里的一项变成 markdown 标题，把它后面的东西挤出视觉结构
 *   `` ` ``    可以开代码块，吞掉后面所有内容
 *   `<` `>`    我们自己的 prompt 里用 `<memory_blocks>` / `<persona>` 这种 XML，
 *              标签里带尖括号等于让用户能伪造闭合标签
 *   `|` `{` `}` `\`  同上，会让渲染模板失效
 *   控制字符 / 行分隔符  断行本身就是跳出列表项最直接的办法
 *
 * ★ 不禁 emoji、不禁假名、不禁各种标点 —— 那些是正常内容。
 */
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>#`|{}\\]/u;

export function unsafeCharIn(s: string): string | null {
  const m = UNSAFE_CHARS.exec(String(s ?? ''));
  return m ? m[0] : null;
}

/**
 * ★★ v0.13.3：**命名空间的比较键**。
 *
 *   NFKC（全角 → 半角）→ 去首尾方括号/空白 → 小写 → 去内部空白
 *
 *   于是这些全部算同一个名字：
 *     `[鲜花]` / `鲜花` / `［鲜花］`（全角） / `  鲜花 `
 *     `DeepSeek肯定` / `deepseek肯定`
 *
 *   ★ 规则在 `db/index.ts` 的迁移里**抄了一份**（那边不能 import core，会循环依赖）。
 *     两边必须一致 —— `accept-sticker-norm.mjs` 里有一条断言逐样本比两边的结果。
 *     复制一份规则 + 一条防漂移断言，比制造循环依赖便宜。
 */
export function normalizeKey(raw: string): string {
  let s = String(raw ?? '');
  try {
    s = s.normalize('NFKC');
  } catch {
    /* 没有 normalize 也不会崩 */
  }
  s = s.replace(/^[\s[［]+|[\s\]］]+$/g, '');
  s = s.toLowerCase();
  s = s.replace(/\s+/g, '');
  return s;
}

/** 去掉方括号的裸形式（保留给老的比较路径用） */
export function bareLabel(s: string): string {
  return normalizeLabel(s).replace(/^\[|\]$/g, '');
}

/**
 * ★ v0.13.1：**全局唯一性**。
 *
 *   以前只查 `label` 唯一，别名随便撞。两张表情都可以有别名「点头」，
 *   而 `findByLabel` 遍历返回**第一个** —— 撞了之后模型说「点头」永远命中同一张，
 *   用户完全看不出来。这是「不报错，只是行为和你以为的不一样」那一类。
 *
 * @returns 撞到的那个表情，没撞返回 null
 */
export function findNameConflict(names: string[], excludeId?: string): Sticker | null {
  /**
   * ★ v0.13.3：比较口径改成 `normalizeKey`（NFKC + 小写 + 去括号 + 去空白）。
   *   以前用 `bareLabel`，于是全角括号、大小写差异都漏过去 —— 那就是「归一化缺失」的洞。
   */
  const want = new Set(names.map(normalizeKey).filter(Boolean));
  if (want.size === 0) return null;
  for (const s of listStickers()) {
    if (excludeId && s.id === excludeId) continue;
    const have = [normalizeKey(s.label), ...s.aliases.map(normalizeKey)];
    if (have.some((h) => want.has(h))) return s;
  }
  return null;
}

/**
 * ★ v0.22.1：清洗别名，并且**记下哪些被丢了、为什么**。
 *
 *   以前是纯静默丢弃：用户写一句 20 个字的别名，保存成功、设置页里却没有它，
 *   他只会以为「这功能坏了」。现在把 dropped 带回给界面（`warnings`），
 *   编辑那条路更狠一点：**只要有非法别名就整条 400**（评审三人一致：
 *   「保存成功但少了俩」是最招骂的那种体验）。
 */
export interface AliasDrop {
  value: string;
  reason: 'too_long' | 'unsafe' | 'bracket' | 'too_many';
}

export function aliasIssues(raw: string[] | string | undefined | null): { list: string[]; dropped: AliasDrop[] } {
  const arr = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，、\s]+/);
  const out: string[] = [];
  const dropped: AliasDrop[] = [];
  for (const a of arr) {
    /**
     * ★ v0.22：别名也去掉首尾方括号 —— 用户写「[肯定]」跟写「肯定」应该得到同一个别名
     *   （`normalizeKey` 本来就把它俩算成同一个键，存两种写法只会让设置页显示两行）。
     *   去完首尾之后**里面还有**方括号的直接丢：那种别名既命中不了正文里的 token，
     *   也有可能被当成 markdown 语法用（和 label 同一条理由，见 `validateLabel`）。
     */
    const s = String(a ?? '')
      .trim()
      .replace(/^[[［]+|[\]]+$/g, '')
      .trim();
    if (!s) continue;
    if (/[[\]]/.test(s)) {
      dropped.push({ value: s, reason: 'bracket' });
      continue;
    }
    if (labelBytes(s) > LABEL_MAX_BYTES) {
      dropped.push({ value: s, reason: 'too_long' });
      continue;
    }
    if (unsafeCharIn(s)) {
      dropped.push({ value: s, reason: 'unsafe' });
      continue;
    }
    if (out.includes(s)) continue; // 重复不算错，静默去重
    if (out.length >= MAX_ALIASES) {
      dropped.push({ value: s, reason: 'too_many' });
      continue;
    }
    out.push(s);
  }
  return { list: out, dropped };
}

/** 丢掉原因说成人话（界面直接显示） */
export function describeAliasDrop(d: AliasDrop): string {
  const why =
    d.reason === 'too_long'
      ? `超过 ${LABEL_MAX_BYTES} 字节`
      : d.reason === 'unsafe'
        ? '含「<>#`|{}\\」这类会破坏 prompt 的字符'
        : d.reason === 'bracket'
          ? '里面夹了方括号'
          : `超过 ${MAX_ALIASES} 个别名`;
  return `别名「${d.value}」没存上：${why}`;
}

export function normalizeAliases(raw: string[] | string | undefined | null): string[] {
  return aliasIssues(raw).list;
}

// ---------------------------------------------------------------- 读写

export function listStickers(agentId?: string): Sticker[] {
  const db = getDb();
  /**
   * ★ 可见性：全局的大家都能用；`scope='agent'` 的只有主人能用。
   *
   *   传了 agentId 就按「global ∪ 自己的」取；没传（设置页管理用）取全部。
   */
  const rows = (
    agentId
      ? db
          .prepare("SELECT * FROM stickers WHERE scope='global' OR (scope='agent' AND owner_id=?) ORDER BY uses DESC, last_used_at DESC, created_at DESC")
          .all(agentId)
      : db.prepare('SELECT * FROM stickers ORDER BY uses DESC, last_used_at DESC, created_at DESC').all()
  ) as unknown as StickerRow[];
  // ★ v0.22.1：用户摆过顺序就按顺序来（没摆过保持 SQL 的老排序，升级不突变）
  return applyStickerOrder(rows.map(toSticker));
}

export function getSticker(id: string): Sticker | null {
  const r = getDb().prepare('SELECT * FROM stickers WHERE id=?').get(id) as unknown as StickerRow | undefined;
  return r ? toSticker(r) : null;
}

/**
 * ★★ v0.13.3：查表情 —— **唯一命中才算命中**。
 *
 *   以前是「遍历取第一个」。千问第七轮指出：撞车之后它会**静默返回错的那张**
 *   （不是报错，是发错图），比 cache 问题更直接可见。
 *
 *   现在三种结果：
 *     hit        恰好一个候选 → 命中
 *     ambiguous  多个候选 → 交给上层让模型挑（**绝不取第一个**）
 *     miss       一个都没有
 *
 *   ★ `conflict=1` 的表情**不参与命中** —— 它们是「归一化之后撞车的存量数据」，
 *     在用户改掉之前，谁都不该被发出去。宁可不发，不发错。
 */
export type StickerLookup = { kind: 'hit'; sticker: Sticker } | { kind: 'ambiguous'; candidates: Sticker[] } | { kind: 'miss' };

export function lookupSticker(label: string, agentId?: string): StickerLookup {
  const key = normalizeKey(label);
  if (!key) return { kind: 'miss' };
  const usable = listStickers(agentId).filter((s) => !s.conflict);

  /**
   * 命中顺序（§22.10.13 的工具契约）：
   *   ① label 的归一化键精确相等
   *   ② 别名的归一化键相等
   *   ③ 都没有 → miss（**不做模糊匹配**：模糊会制造「看起来命中但其实不是」，
   *      那比 miss 更坏 —— 上层拿到 miss 还能给候选，模糊命中是直接发错图）
   */
  const byLabel = usable.filter((s) => normalizeKey(s.label) === key);
  if (byLabel.length === 1) return { kind: 'hit', sticker: byLabel[0]! };
  if (byLabel.length > 1) return { kind: 'ambiguous', candidates: byLabel };

  const byAlias = usable.filter((s) => s.aliases.some((a) => normalizeKey(a) === key));
  if (byAlias.length === 1) return { kind: 'hit', sticker: byAlias[0]! };
  if (byAlias.length > 1) return { kind: 'ambiguous', candidates: byAlias };

  return { kind: 'miss' };
}

/** 老接口：只要一个结果。**内部已经不会「取第一个」** —— 歧义时返回 null */
export function findByLabel(label: string, agentId?: string): Sticker | null {
  const r = lookupSticker(label, agentId);
  return r.kind === 'hit' ? r.sticker : null;
}

// ---------------------------------------------------------------- v0.22：正文里的内联表情（记账）

/**
 * 从正文里抽「可能是表情」的 `[...]` 片段。
 *
 * ★★ 这是**记账口径，比渲染层宽**（评审三人一致认下）。
 *   渲染层在 `apps/web/src/lib/stickermd.ts`：它要跳过围栏代码块、行内代码、真链接；
 *   这里只排除「后面紧跟 `(`」的（那是 markdown 链接，`[文字](url)` 的前半截）。
 *   于是代码块里写的 `[鲸鱼娘点头]` 会被多记一次 use —— 只影响「用过 N 次」和一个固定位，
 *   不影响任何正文/命中。**别为了对齐去抄一套 markdown 扫描进后端**：那是两份必然漂移的实现。
 *
 * ★ 括号里 1~40 个字符、不含换行 / 方括号 —— 和 `validateLabel` 的长度上限同量级
 *   （字节上限是 40，字符数放宽一点没关系，后面还要按字节卡）。
 */
export function extractStickerTokens(text: string): string[] {
  const src = String(text ?? '');
  if (!src.includes('[')) return [];
  /**
   * ★ v0.22.2：**跳过围栏代码块**（评审猫猫点的）。
   *
   *   v0.22.0 时记账只是「用过 N 次」的一个计数，宽一点无所谓；
   *   v0.22.2 起 `uses` 决定常驻位，于是一段贴代码的 `[标签]` 被多记几次
   *   就可能把它顶进常驻 —— 那就不再是「无害的宽」了。
   *   ★ 只做行级围栏开关（```/~~~）：行内反引号里的 `[标签]` 仍会记，
   *     这是刻意的取舍 —— 后端抄一套完整的 markdown 扫描必然和前端漂移（评审三人一致反对）。
   */
  const out: string[] = [];
  const re = /\[([^[\]\n]{1,40})\]/g;
  let inFence = false;
  for (const line of src.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line.includes('[')) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) {
      // 链接的 label 不算表情：`[标签](https://…)`
      if (line[re.lastIndex] === '(') continue;
      out.push(`[${m[1]!}]`);
    }
  }
  return out;
}

/**
 * 这一条正文里真的用到了哪几张表情（去重，按出现顺序）。
 *
 * ★ 只查一次库（`listStickers`），别在循环里反复查 —— 一条消息里三五个表情就是三五次全表扫。
 * ★ 命中口径和 `lookupSticker` 一致：**label 优先，别名其次**；`conflict=1` 的不参与。
 * ★ **同一条消息里同一张只算一次**（评审小克/猫猫一致）：`[x][x][x]` 不能把常驻位刷走。
 * ★ v0.22.2：`opts.globalOnly` —— **用户**正文只认全局表情（跟渲染口径一致：
 *   私有表情在用户那条消息上根本不渲染，记它一次会让 uses 和界面说的不是一回事）。
 */
export function findStickerRefsInText(text: string, agentId?: string, opts: { globalOnly?: boolean } = {}): Sticker[] {
  const tokens = extractStickerTokens(text);
  if (tokens.length === 0) return [];
  const usable = listStickers(opts.globalOnly ? undefined : agentId).filter((s) => !s.conflict && (!opts.globalOnly || s.scope === 'global'));
  const seen = new Set<string>();
  const out: Sticker[] = [];
  for (const token of tokens) {
    const key = normalizeKey(token);
    if (!key) continue;
    const hit =
      usable.find((s) => !seen.has(s.id) && normalizeKey(s.label) === key) ??
      usable.find((s) => !seen.has(s.id) && s.aliases.some((a) => normalizeKey(a) === key));
    if (!hit) continue;
    seen.add(hit.id);
    out.push(hit);
  }
  return out;
}

export function createSticker(input: {
  blob: string;
  thumb?: string | null;
  label: string;
  aliases?: string[] | string;
  scope?: 'global' | 'agent';
  ownerId?: string | null;
  /** ★ v0.23.0：在哪个组里点的上传（不给就进默认组） */
  groupId?: string | null;
}): { ok: true; sticker: Sticker; warnings?: string[] } | { ok: false; error: string } {
  const v = validateLabel(input.label);
  if (v.ok === false) return { ok: false, error: v.error };
  if (!input.blob) return { ok: false, error: '缺图（blob 不能为空）' };
  /**
   * ★★ v0.21.20（评审 §3.2）：**blob 必须是真实存在的 blob**，不是一个随便是谁的字符串。
   *
   *   以前只查「非空」，于是 `POST /api/stickers` 可以把 bodyLimit（32MB）以内的任意字符串
   *   直接写进 `stickers.blob`：库里塞 30MB 垃圾、`/api/blobs/<它>` 404、`listStickers` 是
   *   `SELECT *` 还会把这块垃圾每开一次设置页就回传一遍。`blob` 答应的是「内容寻址的 sha256」，
   *   那就只接受真的能解出文件的那种（`resolveBlob` 自己会滤掉 `..`、`/` 这类字符）。
   */
  if (!resolveBlob(input.blob, 'full')) return { ok: false, error: '图不存在（先 POST /api/upload 拿到 blob，再来存表情）' };
  const alias = aliasIssues(input.aliases);
  const aliases = alias.list;
  /**
   * ★ v0.13.1：label 和别名放**同一个命名空间**做唯一性检查。
   *   撞了要说清撞谁 —— 只回一句「冲突」用户没法处理。
   */
  const clash = findNameConflict([v.label, ...aliases]);
  if (clash) {
    return { ok: false, error: `「${clash.label}」已经在用这个名字或别名了（id=${clash.id}），换一个` };
  }
  const db = getDb();
  const id = `stk_${ulid()}`;
  const now = Date.now();
  const scope = input.scope === 'agent' ? 'agent' : 'global';
  db.prepare(
    'INSERT INTO stickers (id,blob,thumb,label,aliases_json,scope,owner_id,uses,last_used_at,created_at,normalized_key,conflict) VALUES (?,?,?,?,?,?,?,0,NULL,?,?,0)',
  ).run(
    id,
    input.blob,
    input.thumb ?? null,
    v.label,
    JSON.stringify(aliases),
    scope,
    scope === 'agent' ? (input.ownerId ?? null) : null,
    now,
    // ★ v0.13.3：写入时就落归一化键，读时才不用每次现算
    normalizeKey(v.label),
  );
  // ★ 表情库变了 → 全局版本 ++ → 各群在自己的安全点惰性重算窗口
  bumpStickersVersion();
  /**
   * ★ v0.22.1：新加的插到**最前**（六月：「和 QQ 一个习惯」）。
   *   这跟 v1 方案评审时说的「插最后」相反 —— 评审当时的理由是「插最前会挤掉 pinned 位」，
   *   但六月明确要 QQ 手感，而且 pinned 位本来就是他摆的顺序（前 10），
   *   新加的自己排第 1、老的后移一位，是可预期的行为。
   */
  unshiftStickerOrder(id, input.groupId ?? null);
  // ★ 冲突表自愈（新建可能让某一组从 1 变 2，也可能填补了之前的空）
  reconcileStickerConflicts();
  return { ok: true, sticker: getSticker(id)!, warnings: alias.dropped.map(describeAliasDrop) };
}

/**
 * 改一条表情。
 *
 * ★ v0.22.1：`strictAliases` —— 设置页的「编辑」走严格模式：**只要有一个别名不合法就整条 400**，
 *   不搞「保存成功但少了两个」（评审三人一致）。上传新建那条路仍然宽容（部分保存 + warnings），
 *   因为那边的别名是顺手打的草稿，不该因为一个超长词把整张图挡在门外。
 */
export function updateSticker(
  id: string,
  patch: { label?: string; aliases?: string[] | string; thumb?: string | null; scope?: 'global' | 'agent'; ownerId?: string | null },
  opts: { strictAliases?: boolean } = {},
): { ok: true; sticker: Sticker; warnings: string[] } | { ok: false; error: string } {
  const cur = getSticker(id);
  if (!cur) return { ok: false, error: '表情不存在' };
  /**
   * ★ v0.21.20：`thumb` 也必须是真 blob（同 createSticker 的理由 —— 以前 `updateSticker` 的 thumb 直接进库）
   */
  if (patch.thumb !== undefined && patch.thumb !== null && patch.thumb !== '' && !resolveBlob(patch.thumb, 'full')) {
    return { ok: false, error: '缩略图不存在（会被浏览器拿去做成空图）' };
  }
  let label = cur.label;
  if (patch.label !== undefined) {
    const v = validateLabel(patch.label);
    if (v.ok === false) return { ok: false, error: v.error };
    label = v.label;
  }
  let aliases = cur.aliases;
  let warnings: string[] = [];
  if (patch.aliases !== undefined) {
    const r = aliasIssues(patch.aliases);
    if (opts.strictAliases && r.dropped.length > 0) {
      return { ok: false, error: r.dropped.map(describeAliasDrop).join('；') };
    }
    aliases = r.list;
    warnings = r.dropped.map(describeAliasDrop);
  }
  // ★ 排除自己之后再查冲突（改名时不改自己那一条）
  const clash = findNameConflict([label, ...aliases], id);
  if (clash) {
    return { ok: false, error: `「${clash.label}」已经在用这个名字或别名了（id=${clash.id}），换一个` };
  }
  const scope = (patch.scope ?? cur.scope) === 'agent' ? 'agent' : 'global';
  getDb()
    .prepare('UPDATE stickers SET label=?, aliases_json=?, thumb=?, scope=?, owner_id=?, normalized_key=?, conflict=0 WHERE id=?')
    // ★ 改名时**顺手把 conflict 清掉** —— 用户改完名字，那条「撞车」的判断就该重来
    .run(
      label,
      JSON.stringify(aliases),
      patch.thumb !== undefined ? patch.thumb : cur.thumb,
      scope,
      scope === 'agent' ? (patch.ownerId ?? cur.ownerId) : null,
      normalizeKey(label),
      id,
    );
  bumpStickersVersion();
  reconcileStickerConflicts();
  return { ok: true, sticker: getSticker(id)!, warnings };
}

/**
 * ★★ v0.13.3：**冲突表的自愈**。
 *
 *   只在写入时标记冲突是不够的 —— 用户改掉其中一个之后，
 *   同一组的另一个就**独自占着那个键**了，不该继续被冻结。
 *
 *   所以每次增删改之后重算一遍：
 *     · 同一个 `normalized_key` 出现 2 行以上 → 整组标 conflict=1
 *     · 只剩 1 行 → 清回 0（它不再冲突了）
 *
 *   ★ 不自动改名 —— 那会让用户认不出自己的表情。冻结只是「暂时不能用」，
 *     改一下就恢复，这个代价可以接受；发错图不行。
 */
export function reconcileStickerConflicts(): void {
  const db = getDb();
  try {
    const dup = db
      .prepare("SELECT normalized_key AS k FROM stickers WHERE normalized_key IS NOT NULL GROUP BY normalized_key HAVING COUNT(*) > 1")
      .all() as unknown as { k: string }[];
    const singleton = db
      .prepare("SELECT normalized_key AS k FROM stickers WHERE normalized_key IS NOT NULL GROUP BY normalized_key HAVING COUNT(*) = 1")
      .all() as unknown as { k: string }[];
    const mark = db.prepare('UPDATE stickers SET conflict=1 WHERE normalized_key=?');
    // ★ 先清再标：如果反过来，刚被标上的会被同一轮清掉
    const clear = db.prepare('UPDATE stickers SET conflict=0 WHERE normalized_key=?');
    for (const s of singleton) clear.run(s.k);
    for (const d of dup) mark.run(d.k);
  } catch {
    /* 表还没建好（极早期）就算了，下次写入再试 */
  }
}

export function deleteSticker(id: string): boolean {
  const r = getDb().prepare('DELETE FROM stickers WHERE id=?').run(id);
  const okDel = Number(r.changes ?? 0) > 0;
  if (okDel) {
    bumpStickersVersion();
    // ★ v0.22.1：把死 id 从手动顺序里摘掉
    pruneStickerOrder(id);
    // ★ 删掉一个之后，同组剩下的那个可能不再冲突 → 自愈回 0
    reconcileStickerConflicts();
  }
  return okDel;
}

/** 记账：用了一次 */
export function bumpStickerUse(id: string): void {
  getDb().prepare('UPDATE stickers SET uses=uses+1, last_used_at=? WHERE id=?').run(Date.now(), id);
}

// ---------------------------------------------------------------- 给模型用的视图

/**
 * 模型能看到的全部信息 —— **只有文字，没有任何 blob**。
 *
 * ★★★ 这里的排序**必须是稳定的**，这是 v0.13.1 修的一个真窟窿。
 *
 *   以前按 `uses DESC, last_used_at DESC` 排 —— 于是**每发一张表情，下一轮顺序就变**。
 *   而这段文字在 system prompt 里，prompt cache 命中的前提是**前缀逐 token 完全一致**。
 *   顺序一变 → 整段 system prompt 失效 → 后面的人设、说话约束、L1 窗口全部跟着重算。
 *   文档里写着「静态段吃 cache，每轮几乎不花钱」，实际变成了「每轮全价」。
 *
 *   ★ 这个 bug 上线后只会表现为「账单有点高」，永远查不出来。所以必须从排序上根除。
 *
 * 现在的排序：`created_at ASC, id ASC` —— 纯稳定量，跟「用没用过」无关。
 *
 * ★ `uses` 现在**只用于设置页的展示**（「用过 N 次」），不参与模型清单的任何决策。
 */
/**
 * 模型能看到的全部信息 —— **只有文字，没有任何 blob**。
 *
 * ★★★ v0.13.2 起，清单成员由 **epoch 快照**决定（`core/stickerwindow.ts`），
 *   不再由「用没用过」或「今天几号」决定。
 *
 *   历史（同一条 bug 的三种化身）：
 *     v0.13   按 `uses DESC, last_used_at DESC` → **每用一次**顺序就变
 *     v0.13.1 按天轮换 → **每天零点**成员就变（会话跨零点时中途变）
 *     v0.13.2 按 `epoch_seq` → 只在「用户改表情库 / 超过 7 天 / 首次」时变
 *
 *   根因不是排序键选错，是**清单成员绑定了一个会自己走的时钟**（千问第七轮原话）。
 *
 * ★ `uses` 现在只用于**选窗时挑固定位**（且只在重算那一刻读一次），
 *   绝不参与输出顺序。这句就是那次 bug 的根因，写在这儿当路标。
 */
export function stickerCatalogForAgent(agentId: string, chatId?: string): { id: string; label: string; aliases: string[] }[] {
  const all = listStickers(agentId);
  if (all.length === 0) return [];
  const byId = new Map(all.map((s) => [s.id, s]));

  /**
   * 有 chatId 就按那个群的 epoch 窗口取；没有（设置页预览、老调用）就退回稳定排序。
   * ★ 窗口里的 id 可能已经对应不到（表情被删了）—— 过滤掉，别渲染空行。
   */
  const w = chatId ? readWindow(chatId) : null;
  const picked = w ? w.ids.map((id) => byId.get(id)).filter((s): s is Sticker => !!s) : [];

  const out =
    picked.length > 0
      ? picked
      : [...all]
          .sort((a, b) => {
            const ta = a.createdAt ?? 0;
            const tb = b.createdAt ?? 0;
            if (ta !== tb) return ta - tb;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });

  /**
   * ★★ v1.2：**这里不再 `slice(0, LIST_LIMIT)`**。
   *   窗口给 40 条就返回 40 条，长度由 `context.ts` 的 3400 字节预算兜底。
   *   原来那层 slice 是「模型只看到 30 张」的唯一原因，删掉它清单才真能挂满窗口。
   */
  return out.map(view);
}


/** ★ v0.13.4：带上 id —— `why` 的 epoch 快照要按**真正渲染出去的 id**算指纹 */
function view(s: Sticker): { id: string; label: string; aliases: string[] } {
  return { id: s.id, label: s.label, aliases: s.aliases };
}
