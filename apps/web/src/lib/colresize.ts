// 表格列宽：可拖拽 + 记住 + 归一化（纯函数，验收直接 import）
//
// 起因（六月 2026-11-24）：设置 → 数据 → 文件审计表里，「grep 的 pattern 把操作列撑满」，
//   而路径列被挤成每行一个字；共享区的文件列表也一样，路径一长就把别的列吃掉。
//   要的是「每列能自己拉」。
//
// 几条口径（写在这里是为了能断言，不是实现细节）：
//   · **只有一列是弹性列**（吃剩余宽度）：没有它的话，窗口变宽时右边会留一条空白，
//     而用户拖过的那几列永远不动 —— 那就不像表格了。
//   · 拖拽**只改相邻两列**：左边加多少、右边减多少，总宽不变（不然表格会溢出）。
//   · 每列有 min/max：min 防拖没（22px 只剩个省略号），max 防一列吃满屏幕。
//   · 存 localStorage，坏数据一律回落默认（会和旧版本写脏的格式打架）。
//
// Created by Zhili
// Executive Produced by June

export interface ColSpec {
  key: string;
  label: string;
  /** 初始宽度（px）。弹性列忽略这个值 */
  width: number;
  /** 最小宽度，默认 44 */
  min?: number;
  /** 最大宽度，默认 640 */
  max?: number;
  /** 是不是弹性列（吃剩余宽度）。**最多一个**，没有就都在拖 */
  flex?: boolean;
  /** 对齐（数字列右对齐） */
  align?: 'left' | 'right' | 'center';
}

export const MIN_COL = 44;
export const MAX_COL = 640;

export function colMin(spec: ColSpec): number {
  return spec.min ?? MIN_COL;
}

export function colMax(spec: ColSpec): number {
  return spec.max ?? MAX_COL;
}

/** 夹进 [min, max]；NaN / Infinity / 非数字回落默认宽度 */
export function clampWidth(w: number, spec: ColSpec): number {
  const n = Number(w);
  if (!Number.isFinite(n)) return spec.width;
  return Math.max(colMin(spec), Math.min(colMax(spec), Math.round(n)));
}

/** 从规格拿一份默认宽度（弹性列给原值，渲染时不看它） */
export function defaultWidths(specs: ColSpec[]): number[] {
  return specs.map((s) => clampWidth(s.width, s));
}

/**
 * 拖第 `index` 个分隔条（它右边的列是 index，左边是 index-1），位移 dx。
 *
 * ★ 为什么只动相邻两列：不动的话总宽会变，表格要么溢出要么右边空一块。
 *   弹性列**不参与**拖拽（它本来就是「剩下的都归我」），所以它左边那条分隔条拖动时，
 *   改的是它右边那一列 —— 见 `resizerFor()`。
 */
export function applyDelta(widths: number[], specs: ColSpec[], index: number, dx: number): number[] {
  const next = [...widths];
  const left = index - 1;
  const right = index;
  if (left < 0 || right >= specs.length) return next;
  const ls = specs[left]!;
  const rs = specs[right]!;
  /**
   * 弹性列不参与拖拽（它本来就是「剩下的都归我」）。
   * ★ 哪一边是弹性列，就只改**另一边** ——
   *   分隔条 `index` 右边是 `right` 列、左边是 `left` 列：
   *     · `left` 是弹性列 → 动右列，dx 正向**变窄**（分隔条往右推 = 右列变窄）
   *     · `right` 是弹性列 → 动左列，dx 正向**变宽**
   *   ★ 第一版把这两个方向写反了（`right` 弹性时用了 `-dx`），
   *     于是「拖右边界让固定列变宽」实际是变窄，验收里那条对不上才抓到。
   */
  if (ls.flex) {
    next[right] = clampWidth(next[right]! - dx, rs);
    return next;
  }
  if (rs.flex) {
    next[left] = clampWidth(next[left]! + dx, ls);
    return next;
  }
  // 两边都固定：左边加、右边减，总和不变
  let l = clampWidth(next[left]! + dx, ls);
  let r = clampWidth(next[right]! - dx, rs);
  // 有一边撞墙时，另一边也不要再动（否则总宽会漂）
  const realDx = l - next[left]!;
  if (l === colMin(ls) || l === colMax(ls)) r = clampWidth(next[right]! - realDx, rs);
  next[left] = l;
  next[right] = r;
  return next;
}

/** 生成 CSS grid-template-columns：固定列给 px，弹性列给 minmax(0, 1fr) */
export function gridTemplate(widths: number[], specs: ColSpec[]): string {
  return specs
    .map((s, i) => (s.flex ? 'minmax(0, 1fr)' : `${clampWidth(widths[i] ?? s.width, s)}px`))
    .join(' ');
}

/** 第 index 个分隔条该不该出现（第一列左边没有） */
export function showResizer(specs: ColSpec[], index: number): boolean {
  return index > 0 && index < specs.length;
}

// ---------------------------------------------------------------- 持久化

export function colWidthKey(storageKey: string): string {
  return `podchat.colw.${storageKey}`;
}

/** 序列化：只存数字数组，别把 label 也存进去（改文案不该让宽度失效） */
export function serializeWidths(widths: number[]): string {
  return JSON.stringify(widths.map((w) => Math.round(Number(w) || 0)));
}

/**
 * 反序列化：**长度对不上就整份丢弃**回落默认。
 *   ★ 为什么不做「能对几个对几个」：列变了还套旧宽度，会出现「标签和宽度错位」——
 *     那种错看起来只是「有点怪」，没人会想到是缓存。
 */
export function parseWidths(raw: string | null, specs: ColSpec[]): number[] | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v) || v.length !== specs.length) return null;
    const nums = v.map((x) => Number(x));
    if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
    return nums.map((n, i) => clampWidth(n, specs[i]!));
  } catch {
    return null;
  }
}

export function loadWidths(storageKey: string, specs: ColSpec[]): number[] {
  try {
    return parseWidths(localStorage.getItem(colWidthKey(storageKey)), specs) ?? defaultWidths(specs);
  } catch {
    return defaultWidths(specs);
  }
}

export function saveWidths(storageKey: string, widths: number[]): void {
  try {
    localStorage.setItem(colWidthKey(storageKey), serializeWidths(widths));
  } catch {
    /* 隐私模式 / 配额满：记不住就记不住，不能影响拖拽本身 */
  }
}

export function resetWidths(storageKey: string): void {
  try {
    localStorage.removeItem(colWidthKey(storageKey));
  } catch {
    /* ignore */
  }
}
