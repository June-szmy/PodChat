// 虚拟路径识别（v0.18.0）—— **纯函数，验收直接 import**
//
// 为什么要有这一层：agent 在消息里写 `self/replies/x.md`、`shared/agents/千问/y.md`，
// 以前那是死文本。现在识别出来渲染成可点的 chip。
//
// ★ 两轮评审把「宁缺毋滥」写成了 12 条规则（见 docs/design/DESIGN-v0.18-draft.md §3.1）：
//   · 只认三个根；至少两段；要有扩展名或以 `/` 结尾；不含空格；
//   · 左边界不能紧贴字母数字下划线点斜杠（防 myself/、../../self/、URL）；
//   · 中文紧贴时回退到最后一个扩展名，但回退后必须紧跟边界（`report.md.bak` 不许退成 `report.md`）；
//   · 行内反引号整段是路径才认（允许 `:12` / `:12-30` 行号后缀）；
//   · 代码块里的**一律不认**；
//   · 只做语法识别，**不 stat**，点开 404 再说。
//
// ★ 一条明确的取舍：`__bold__` 包起来的路径**不识别** —— 下划线本来就是文件名的一部分
//   （`design_v2_final.md`、`__init__.py`），全局剥下划线会把合法路径剥坏（吉米奈第一轮点出来的）。
//   `**bold**` / `~~删除线~~` 不受影响（`*`、`~` 天然是左边界）。
//
// Created by Zhili
// Executive Produced by June

export type VirtualRoot = 'self' | 'shared' | 'extra';

export interface VirtualPathMatch {
  start: number;
  end: number;
  /** 归一化后的路径（去掉了行号后缀、末尾的句号） */
  path: string;
  root: VirtualRoot;
  kind: 'file' | 'dir';
}

const ROOTS: VirtualRoot[] = ['self', 'shared', 'extra'];
/** 路径段允许的字符（**不含空格**） */
const PATH_CHAR = /[A-Za-z0-9_\-.\\/\u4e00-\u9fa5]/;
/** 左边界禁用的字符：紧贴这些说明不是「独立的一个路径」 */
const LEFT_FORBIDDEN = /[A-Za-z0-9_./\\@-]/;
/** 扩展名：1~8 位字母数字 */
const EXT_TAIL = /\.([A-Za-z0-9]{1,8})$/;
/** 行号后缀：`:12` 或 `:12-30` */
const LINE_SUFFIX = /:(\d{1,7})(?:-(\d{1,7}))?$/;

/** 一条消息最多认多少个（防一条长日志全变 chip） */
export const MAX_CHIPS_PER_MESSAGE = 20;

/** 这个字符串整体是不是一个合法虚拟路径（行内反引号用它） */
export function isVirtualPath(s: string): boolean {
  const t = String(s ?? '').trim();
  if (!t || t.length > 300) return false;
  const m = matchAt(t, 0, t.length);
  return !!m && m.start === 0 && m.end === t.length;
}

/**
 * 从 `text[start]` 开始尝试识别一个路径。
 * 返回的 `end` 是**去掉行号后缀/末尾句号之后**的位置。
 */
function matchAt(text: string, start: number, limit: number): VirtualPathMatch | null {
  // 必须是三个根之一，且后面跟 `/`
  let root: VirtualRoot | null = null;
  for (const r of ROOTS) {
    if (text.startsWith(`${r}/`, start)) {
      root = r;
      break;
    }
  }
  if (!root) return null;
  // 左边界：行首 / 非「字母数字下划线点斜杠」
  if (start > 0 && LEFT_FORBIDDEN.test(text[start - 1]!)) return null;

  // 贪婪吃字符
  let end = start + root.length;
  while (end < limit && PATH_CHAR.test(text[end]!)) end += 1;
  let raw = text.slice(start, end);

  // 目录：以 `/` 结尾
  if (raw.endsWith('/')) {
    const path = raw.replace(/\/+$/, '') + '/';
    if (path.split('/').filter(Boolean).length < 2) return null;
    return { start, end, path, root, kind: 'dir' };
  }

  // 处理尾部多余的点（英文句号）
  let trimmed = raw.replace(/\.+$/, '');
  if (trimmed.length < raw.length) {
    raw = trimmed;
    end = start + raw.length;
  }

  // 中文回退：末段必须像 `名字.扩展名`
  if (!EXT_TAIL.test(raw)) {
    // 找最后一个「.扩展名 + 紧跟边界」的位置
    let cut = -1;
    const re = /\.([A-Za-z0-9]{1,8})(?![A-Za-z0-9])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      const after = raw[m.index + m[0].length] ?? '';
      // 后面紧跟 `.` + 字母数字 = 故意放弃（`report.md.bak` 不许退成 `report.md`）
      if (after === '.') continue;
      cut = m.index + m[0].length;
    }
    if (cut < 0) return null;
    raw = raw.slice(0, cut);
    end = start + raw.length;
  } else {
    // 已经以扩展名结尾：检查原文本里紧跟的是什么（`report.md.bak` 已被贪婪吃成 `report.md.bak`，
    // 这里主要处理 `a.md.` 这种被句号截断的）
    const after = text.slice(end, end + 2);
    if (/^\.[A-Za-z0-9]/.test(after)) return null;
  }

  // 至少两段
  const segs = raw.split('/').filter(Boolean);
  if (segs.length < 2) return null;
  // 末段不能为空、不能只是扩展名
  const last = segs[segs.length - 1]!;
  if (!last || last.startsWith('.')) return null;

  // 行号后缀：`self/a.md:12`（贪婪吃不到 `:`，所以这里处理「行内整段」那种字符串）
  const path = raw;
  return { start, end, path, root, kind: 'file' };
}

/** 扫描一段文本里的所有虚拟路径（不看 Markdown 结构） */
export function findVirtualPaths(text: string, max = MAX_CHIPS_PER_MESSAGE): VirtualPathMatch[] {
  const src = String(text ?? '');
  const out: VirtualPathMatch[] = [];
  if (!src) return out;
  let i = 0;
  while (i < src.length && out.length < max) {
    const hit = matchAt(src, i, src.length);
    if (hit) {
      out.push(hit);
      i = hit.end;
      continue;
    }
    i += 1;
  }
  return out;
}

/**
 * 行内反引号里的内容：整段是路径（可带 `:行号` 后缀）就返回归一化路径。
 * ★ `cat shared/a.md` / `ls extra/` 这种带头命令的不算。
 */
export function inlineCodePath(inner: string): string | null {
  const t = String(inner ?? '').trim();
  if (!t) return null;
  const noLine = t.replace(LINE_SUFFIX, '');
  if (noLine !== t) {
    return isVirtualPath(noLine) ? noLine : null;
  }
  return isVirtualPath(t) ? t : null;
}

/**
 * 把消息正文预处理成「路径变链接」的 Markdown，交给 ReactMarkdown 渲染；
 * 链接目标用自定义 scheme `podchat-file:`，由 `Markdown.tsx` 的 `a` 组件接住变 chip。
 *
 * ★ 规则：
 *   · 围栏代码块（```）整段不动；
 *   · 行内反引号：整段是路径 → 换成 chip 链接；否则保持原样；
 *   · 普通文本里识别到的路径 → 换成 chip 链接；
 *   · Markdown 链接目标 `[文字](shared/a.md)` 里的路径**不重复包**（交给 `a` 组件处理）。
 */
export function wrapVirtualPathsForMarkdown(text: string): string {
  const src = String(text ?? '');
  if (!src) return src;
  const lines = src.split('\n');
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    out.push(wrapLine(line));
  }
  return out.join('\n');
}

function chipLink(path: string, label?: string): string {
  return `[${label ?? path}](podchat-file:${encodeURIComponent(path)})`;
}

// ---------------------------------------------------------------- v0.21.13：链接区间

export interface Range {
  start: number;
  end: number;
}

/**
 * 找出这一行里**真正的链接/图片**占用的区间（label + target 都算）。
 *
 * ★ 为什么需要它（v0.21.13 修的第三个 bug）：
 *   `[看 self/a.md 说](https://example.com)` 里的路径以前会被包成 chip →
 *   变成 `[看 [self/a.md](podchat-file:…) 说](https://…)` —— 嵌套链接是非法 Markdown，
 *   解析器直接放弃外层，方括号和 URL 漏成正文。
 *
 * ★ 只豁免**真链接**（评审一致）：`[self/a.md]`、`[日志] self/a.md`、未闭合的 `[` 都照旧出 chip，
 *   一刀切屏蔽所有方括号会把聊天里最常见的标注全误杀。
 *
 * ★ 认三种形态：
 *   · `[label](target)` / `![alt](src)`   ← inline link / image
 *   · `[label][ref]` / `[label][]`         ← reference link（空引用也算）
 *   · 行首 `[ref]: url`                     ← 引用定义（连后面的 url 一起豁免，否则目标会被包坏）
 *   ★ 括号配对按**栈**算，嵌套 `[a [b] c](url)` 取最外层。
 *   ★ 反引号里的 `[` `]` 不参与配对（`spans` 传进来就是干这个的）。
 */
export function linkRanges(line: string, spans: Range[]): Range[] {
  const inSpan = (i: number): boolean => spans.some((s) => i >= s.start && i < s.end);
  const ranges: Range[] = [];
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] !== '[' || inSpan(i)) continue;
    // 图片的 `!` 不改变区间结论（区间从 `[` 开始就够了）
    // 找配对的 `]`（跳过 span，按栈算嵌套）
    let depth = 0;
    let close = -1;
    for (let j = i; j < line.length; j += 1) {
      if (inSpan(j)) continue;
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
    if (close < 0) continue; // 未闭合：不算区间（照旧出 chip）

    const after = line[close + 1] ?? '';
    if (after === '(') {
      // 目标：括号配对（跳过 span 与转义）
      let pd = 0;
      let end = -1;
      for (let j = close + 1; j < line.length; j += 1) {
        if (inSpan(j)) continue;
        const ch = line[j];
        if (ch === '\\') {
          j += 1;
          continue;
        }
        if (ch === '(') pd += 1;
        else if (ch === ')') {
          pd -= 1;
          if (pd === 0) {
            end = j;
            break;
          }
        }
      }
      if (end >= 0) ranges.push({ start: i, end: end + 1 });
      else ranges.push({ start: i, end: close + 1 }); // 目标没闭合：至少护住 label
      continue;
    }
    if (after === '[') {
      // 引用：`[label][ref]` / `[label][]`
      const refClose = line.indexOf(']', close + 2);
      if (refClose > 0) ranges.push({ start: i, end: refClose + 1 });
      else ranges.push({ start: i, end: close + 1 });
      continue;
    }
    if (after === ':' && line.slice(0, i).trim() === '') {
      // 行首引用定义 `[ref]: url` —— 整行都别包（目标本身就是路径）
      ranges.push({ start: i, end: line.length });
      continue;
    }
    // 其余（普通方括号标注）**不算区间** —— 里面的路径照旧出 chip
  }
  return ranges;
}

/** 扫反引号 span（同一行内配对）；只记录位置，替换在 `wrapLine` 里做 */
export function backtickSpans(line: string): Range[] {
  const spans: Range[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const close = line.indexOf('`', i + 1);
    if (close < 0) break;
    spans.push({ start: i, end: close + 1 });
    i = close + 1;
  }
  return spans;
}

/**
 * 处理一行，顺序（评审定的，别调换）：
 *   ① 算反引号 span（只用于配对时跳过 `[` `]`）
 *   ② 算链接区间（真链接 / 图片 / 引用定义）
 *   ③ 切段：**链接区间优先级最高**（区间内原样，连反引号也不动）
 *           → span 内整段是路径就变 chip，否则保持反引号
 *           → 其余交给 `wrapPlain`
 */
function wrapLine(line: string): string {
  if (!line) return line;
  const spans = backtickSpans(line);
  const ranges = linkRanges(line, spans);
  const inRange = (i: number): Range | null => ranges.find((r) => i >= r.start && i < r.end) ?? null;

  let out = '';
  let i = 0;
  let buf = '';
  const flush = (): void => {
    if (buf) {
      out += wrapPlain(buf);
      buf = '';
    }
  };

  while (i < line.length) {
    const r = inRange(i);
    if (r) {
      flush();
      out += line.slice(r.start, r.end);
      i = r.end;
      continue;
    }
    if (line[i] === '`') {
      const close = line.indexOf('`', i + 1);
      if (close < 0) {
        buf += line.slice(i);
        i = line.length;
        break;
      }
      flush();
      const inner = line.slice(i + 1, close);
      const path = inlineCodePath(inner);
      out += path ? chipLink(path, inner.trim()) : '`' + inner + '`';
      i = close + 1;
      continue;
    }
    buf += line[i];
    i += 1;
  }
  flush();
  return out;
}

/** 普通文本里的路径 → chip 链接 */
function wrapPlain(text: string): string {
  const hits = findVirtualPaths(text);
  if (!hits.length) return text;
  let out = '';
  let last = 0;
  for (const h of hits) {
    out += text.slice(last, h.start) + chipLink(h.path);
    last = h.end;
  }
  out += text.slice(last);
  return out;
}

// ---------------------------------------------------------------- v0.21.13：chipsOnly

export type PathSegment = { t: 'text'; v: string } | { t: 'chip'; path: string; label: string };

/**
 * 把纯文本切成「普通文本 / 路径」段（`chipsOnly` 用：工具卡片的 `<pre>` 里只换 chip，
 * **不解析 Markdown** —— 否则 `brief` 里的 `*` `_` `|` 和换行缩进都会被 GFM 改掉）。
 *
 * ★ 不走 `linkRanges`：纯文本里没有真链接，套区间只会白丢 chip（千问点的）。
 * ★ 上限沿用 `MAX_CHIPS_PER_MESSAGE`。
 */
export function splitPathSegments(text: string): PathSegment[] {
  const src = String(text ?? '');
  if (!src) return [];
  const hits = findVirtualPaths(src);
  if (!hits.length) return [{ t: 'text', v: src }];
  const out: PathSegment[] = [];
  let last = 0;
  for (const h of hits) {
    if (h.start > last) out.push({ t: 'text', v: src.slice(last, h.start) });
    out.push({ t: 'chip', path: h.path, label: h.path });
    last = h.end;
  }
  if (last < src.length) out.push({ t: 'text', v: src.slice(last) });
  return out;
}
