// Markdown 渲染判据（v0.21.13）
//
// ★ 为什么要把判据从组件里搬出来：
//   ① 验收要能 `import` **真判据**（而不是在测试里抄一份分支）；
//   ② 验收要在 node 里**真渲染**，而 `Markdown.tsx` import 了 `*.module.css`
//      （tsx / node 都加载不了 CSS module）—— 判据一旦在纯模块里，
//      `MarkdownCore` 就能带 style 依赖注入被 SSR 渲染。
//
// ★ 三个真 bug 的修复点都在这：
//   ① `mdUrlTransform` 放行 `podchat-file:`（否则 v9 的 defaultUrlTransform 会把它清成空串
//      → 裸路径/行内代码的 chip 全变成「看着像链接、点不动」的文字）；
//   ② `MD_REMARK_PLUGINS` 加 remark-gfm（否则表格永远是纯文本）；
//   ③ 链接文字的豁免在 `filepaths.ts` 的 `wrapLine`（这里只负责判据）。
//
// Created by Zhili
// Executive Produced by June
import { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isVirtualPath } from './filepaths.ts';
import { stickerIdFromSrc } from './stickermd.ts';

/** 传给 `ReactMarkdown` 的插件表（GFM：表格 / 删除线 / 任务列表 / 自动链接） */
export const MD_REMARK_PLUGINS = [remarkGfm];

/**
 * 链接地址清洗。
 *
 * ★ 只放行**一个**私有 scheme，而且是**只对 href**：
 *   - `key !== 'href'`（图片 `src`）一律走默认清洗 —— 否则 `![x](podchat-file:…)`
 *     会把这个私有 scheme 塞进 `<img src>`；
 *   - `podchat-file:` 里的编码是 `encodeURIComponent` 的逆，畸形百分号（`%zz`）会让
 *     `decodeURIComponent` **抛 URIError**，一条坏消息就能把整条消息的渲染炸掉。
 *     所以这里先试解码，解不开就交给默认清洗（结果为空串，渲染成纯文本/空链接）。
 *   - 大小写：`startsWith` 区分大小写，`PODCHAT-FILE:` 落默认清洗 —— 保守方向，别 toLowerCase。
 */
export function mdUrlTransform(url: string, key?: string): string {
  /**
   * ★ v0.22：内联表情的图片目标是私有 scheme `sticker:<id>`，**只对 src**。
   *
   *   `defaultUrlTransform` 会把不认识的 scheme 清成空串 —— 不清的话 `sticker:` 根本进不了 `<img>`；
   *   但也不能无脑放行：手写的 `![x](sticker:../../etc)` 必须被清掉。所以只认我们拼出来的
   *   `stk_` + 26 位 ULID 大写字母数字，别的一律清洗（清成空串之后由 `MarkdownCore` 退回 alt 文字，
   *   不是静默吞掉 —— 群评审猫猫/小克第二轮点出来的那一截）。
   */
  if (key === 'src' && typeof url === 'string' && url.startsWith('sticker:')) {
    return stickerIdFromSrc(url) ? url : '';
  }
  if (key !== 'href') return defaultUrlTransform(url);
  if (typeof url !== 'string' || !url.startsWith('podchat-file:')) return defaultUrlTransform(url);
  try {
    decodeURIComponent(url.slice('podchat-file:'.length));
    return url;
  } catch {
    return '';
  }
}

export type LinkTarget =
  | { kind: 'chip'; path: string }
  | { kind: 'external' }
  /** 私有 scheme 解不开、或 `self/` 在群聊里没有归属 —— 降级纯文本，**绝不回退成 `<a href>`** */
  | { kind: 'text' };

/**
 * 一个链接该渲染成什么。
 *
 * ★ 判据顺序：私有 scheme → 虚拟路径 → 外链。
 * ★ `self/` 的归属：群聊里只有「agent 自己发的消息」才绑它的工作区；
 *   用户正文里的 `self/…` 没有归属 → 纯文本（宁缺毋滥，源规则见 `filepaths.ts` 头注释）。
 */
export function linkTarget(href: string | null | undefined, opts: { selfAgent?: string | null } = {}): LinkTarget {
  if (typeof href !== 'string' || !href) return { kind: 'text' };

  if (href.startsWith('podchat-file:')) {
    let path = '';
    try {
      path = decodeURIComponent(href.slice('podchat-file:'.length));
    } catch {
      return { kind: 'text' };
    }
    if (!path) return { kind: 'text' };
    const root = path.split('/')[0];
    if (root !== 'self' && root !== 'shared' && root !== 'extra') return { kind: 'text' };
    if (root === 'self' && !opts.selfAgent) return { kind: 'text' };
    return { kind: 'chip', path };
  }

  if (isVirtualPath(href)) {
    const root = href.split('/')[0];
    if (root === 'self' && !opts.selfAgent) return { kind: 'text' };
    return { kind: 'chip', path: href };
  }

  // 空串（清洗掉了）不算外链
  return href.trim() ? { kind: 'external' } : { kind: 'text' };
}

/**
 * 外链图片策略：`data:` / `/api/`（本地 blob）直接显示，其余**默认折叠**（点一下才加载）。
 * ★ 防「打开会话就被对方挂的追踪像素上报」。
 * ★ 抽成纯函数是为了 SSR 也能断言（`useState` 的初始值本来就等于它）。
 */
export function imagePolicy(src: string | null | undefined): 'inline' | 'collapsed' {
  const s = typeof src === 'string' ? src : '';
  if (!s) return 'collapsed';
  return s.startsWith('/api/') || s.startsWith('data:') ? 'inline' : 'collapsed';
}
