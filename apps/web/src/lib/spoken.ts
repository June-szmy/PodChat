// 按「每跳偏移」把整轮正文切成一段一段（v1.1）
//
// ★ 为什么需要这个文件：
//   `turn.ts` 从 v0.21.17 起会把一整轮里**每一跳说过的话**按顺序拼成一条 `body.text`
//   （中间隔着空行）。于是「发言 → 调工具 → 再发言」在数据上是一条消息，
//   用户看到的是连在一起的几段字 —— **看不出中间发生过一次工具调用**。
//
//   服务端现在额外落 `body.spoken_breaks: number[]`，记的是**每一跳结束时**在拼接后正文里的
//   字符偏移。这里按这些偏移切开，渲染层在段间画一条细线。
//
// ★★ 偏移的单位是 **UTF-16 code unit**（= JS `String.length` / `slice` 的口径）。
//   不是字节、不是码点。`'😀好'.length === 3`（emoji 占 2），所以服务端 `text.length`
//   和这里 `text.slice` 天生同源。**用字节偏移会让含 emoji 的中文正文全线错位。**
//
// ★ 为什么抽成纯函数：切段规则有 4 个边界（空数组 / 越界 / 重复 / 段数不符），
//   放在组件里只能用浏览器测；抽出来验收能直接 import 跑断言。
//
// Created by Zhili
// Executive Produced by June

export interface SpokenSplit {
  /** 切出来的段（已去掉首尾空白；空段不返回） */
  parts: string[];
  /**
   * 切了几刀。
   * ★ 和 `parts.length - 1` 不一定相等：相邻空段会被丢掉。
   *   渲染层只关心「有没有真的切成多段」，所以用 `parts.length > 1` 判断。
   */
  cuts: number;
}

/**
 * 按偏移切段。
 *
 * @param text   整轮拼接后的正文
 * @param breaks 服务端给的偏移数组（每跳结束位置，**UTF-16 code unit**）
 *
 * 边界：
 *   · `breaks` 空 / 非数组 → 原样一段
 *   · 偏移越界（< 0 或 > text.length）→ **忽略那一个**，不抛、不吞掉整段
 *   · 偏移重复 / 乱序 → 去重排序后再切
 *   · 切出来空段 → 丢掉（不然会画出「空段之间的线」）
 */
export function splitByBreaks(text: string, breaks: number[] | null | undefined): SpokenSplit {
  const src = String(text ?? '');
  if (!Array.isArray(breaks) || breaks.length === 0) {
    return { parts: src.trim() ? [src] : [], cuts: 0 };
  }

  const n = src.length;
  // 只保留合法偏移，去重排序
  const clean = [...new Set(breaks.filter((b) => Number.isFinite(b)).map((b) => Math.floor(b)))]
    .filter((b) => b > 0 && b < n)
    .sort((a, b) => a - b);

  if (clean.length === 0) {
    return { parts: src.trim() ? [src] : [], cuts: 0 };
  }

  const parts: string[] = [];
  let prev = 0;
  for (const b of clean) {
    /**
     * ★★ 每一刀切出来的段要**去掉前导分隔符**。
     *
     *   服务端拼接用的是 `spoken.join('\n\n')`，所以第 2 段起每段开头都顶着 `\n\n`。
     *   第一版没剥，切出来是 `["A", "\n\nBB", "\n\nC"]` —— 渲染上多两个空行还能忍，
     *   但**断言里比较内容直接不等**，而且 `<Markdown>` 拿到前导空行会多出一个空段落。
     *   这里在切的同时剥掉，段内容就是「那一刻它说的原话」。
     */
    const seg = src.slice(prev, b).replace(/^\n+/, '');
    if (seg.trim()) parts.push(seg);
    prev = b;
  }
  const tail = src.slice(prev).replace(/^\n+/, '');
  if (tail.trim()) parts.push(tail);

  return { parts: parts.length ? parts : [src], cuts: clean.length };
}

/**
 * 间隔线文案（v1.2 · DESIGN-20261203-v1.2 §3.1）
 *
 * ★★ 三种值语义不同，**必须分叉**，不能合并：
 *   · `undefined`（`tools_after_segment` 字段整个缺失）= **老消息**，我们不知道当时调了什么
 *     → 老文案「‹接着说要紧的›」
 *   · `[]`（空数组）= **新消息，但这一跳工具没执行**（预算用尽那条路）
 *     → 「‹这一跳没有调成工具›」——这是「确定没调成」，不是「不知道」
 *   · `['read_file', …]` = 调了工具 → 按名字计次
 *
 * ★ 计次口径（评审 3/3 定）：**按调用次数**，不做去重 ——
 *   「连读 8 次 read_file」和「只读 1 次」是两件事，去重会把 8 缩成 1，丢信息。
 * ★ 列名上限 3 个，多的写「…等」；末尾统一「共 N 次」，N = 这一跳的**总调用次数**
 *   （不是种类数、不是剩余数）。
 *
 * @param names 这一跳调用的工具名（含重复，按调用顺序）
 * @returns 线中间那句话（不含 «‹›» 符号）
 */
export function describeToolBreak(names: string[] | null | undefined): string {
  if (names === undefined || names === null) return '接着说要紧的';
  if (names.length === 0) return '这一跳没有调成工具';

  /** 按名字计次，保留首次出现顺序（Map 的插入序就是首次出现序） */
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);

  const total = names.length;
  const entries = [...counts.entries()];
  const MAX_SHOWN = 3;
  const shown = entries.slice(0, MAX_SHOWN);

  const parts = shown.map(([name, c]) => `${name}×${c}`);
  const body = parts.join('、');
  const more = entries.length > MAX_SHOWN ? ' 等' : '';

  /**
   * ★ 只有 1 种且正好 1 次时省略 `×1` ——「‹调用了 read_file›」比「‹调用了 read_file×1›」自然。
   *   其余情况（多种、或同一种多次）**每种都带数字**，否则「共 N 次」和列出来的对不上。
   */
  if (total === 1 && entries.length === 1) return `调用了 ${shown[0][0]}`;
  return `调用了 ${body}${more}，共 ${total} 次`;
}
