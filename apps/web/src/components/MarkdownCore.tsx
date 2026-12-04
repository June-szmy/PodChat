// Markdown 渲染主体（v0.21.13 从 `Markdown.tsx` 拆出来）
//
// ★ 拆它的唯一理由：**验收要在 node 里真渲染**。
//   `Markdown.tsx` import 了 `./Markdown.module.css`，而 tsx / node 加载不了 CSS module；
//   把「样式」和「叶子组件（chip / 图片）」改成依赖注入之后，`MarkdownCore` 就能被
//   `react-dom/server` 直接渲染，验收断言的就是**产品真正用的那份 components 映射**，
//   不是在测试里另写一套假映射（评审一致要求）。
//
// ★ 纪律（别拆掉）：
//   · 不启用 `rehype-raw`：agent 输出一律当纯 markdown，HTML 标签原样转义；
//   · 外链图片默认折叠（防追踪像素）；
//   · 流式期间不渲染 chip（半截路径会闪），由 `chips` 控制；
//   · 只在挂载时聚焦一次之类的交互不在这里（这里只管渲染）。
//
// Created by Zhili
// Executive Produced by June
import * as React from 'react';
import { memo, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import ReactMarkdown from 'react-markdown';
import { inlineCodePath, wrapVirtualPathsForMarkdown } from '../lib/filepaths.ts';
import { MD_REMARK_PLUGINS, imagePolicy, linkTarget, mdUrlTransform } from '../lib/md.ts';
import { stickerIdFromSrc, wrapStickerTokensForMarkdown, type StickerIndex, type StickerRef } from '../lib/stickermd.ts';

/** 样式表就是 CSS module 的默认导出（键 → 生成的类名）；验收传空对象即可 */
export type MarkdownStyles = Record<string, string | undefined>;

export interface ChipRendererProps {
  path: string;
  label: string;
  agent?: string;
}

export interface ImgRendererProps {
  src: string;
  alt: string;
}

/** ★ v0.22：内联表情的叶子组件（产品里是带样式 + 点击看大图的 `<img>`） */
export interface StickerRendererProps {
  sticker: StickerRef;
}

export interface MarkdownCoreProps {
  text: string;
  /** 自己的气泡：少用背景色块，看着更像聊天 */
  mine?: boolean;
  /** `self/` 该绑到哪个 agent（群聊里=发送者；私聊=对方；没有就不渲染 chip） */
  selfAgent?: string | null;
  /** 流式期间关掉 chip（默认开） */
  chips?: boolean;
  styles?: MarkdownStyles;
  /** 叶子组件：产品里是 `FileChip`；验收传 stub（可返回 null） */
  Chip?: (p: ChipRendererProps) => ReactElement | null;
  /** 叶子组件：产品里是 `RemoteImage`；验收传 stub（可返回 null） */
  Img?: (p: ImgRendererProps) => ReactElement | null;
  /**
   * ★ v0.22：内联表情。
   *   · `stickers` 为空 = 不做转换（首屏映射表还没到，正文先显示 `[标签]` 原文）；
   *   · `senderId` 决定查哪一层私有表情（用户消息传 null）；
   *   · `StickerImg` 是产品侧的叶子组件（带样式 + 点击大图），验收传 stub。
   */
  stickers?: StickerIndex | null;
  senderId?: string | null;
  StickerImg?: (p: StickerRendererProps) => ReactElement | null;
}

export const MarkdownCore = memo(function MarkdownCore({
  text,
  mine,
  selfAgent,
  chips = true,
  styles = {},
  Chip,
  Img,
  stickers,
  senderId,
  StickerImg,
}: MarkdownCoreProps) {
  /**
   * ★★ v0.22：**先换表情、再包路径**。顺序不能反：
   *   表情那一步产出 `![标签](sticker:id)`，路径那一步的 `linkRanges()` 会把它当成
   *   一整段 link range 跳过（否则 alt 里的字会被当路径再包一次 chip）。
   *   表情那一步**不受 `chips` 影响** —— 流式期间也要把已经闭合的 `[标签]` 渲成图。
   */
  const withStickers = useMemo(
    () => (stickers ? wrapStickerTokensForMarkdown(text, stickers, senderId) : text),
    [text, stickers, senderId],
  );
  const wrapped = useMemo(() => (chips ? wrapVirtualPathsForMarkdown(withStickers) : withStickers), [withStickers, chips]);
  if (!text) return null;

  /** 一个路径能不能渲染成 chip（`self/` 没归属就不渲染） */
  function chipOf(path: string, label: string) {
    if (!Chip) return null;
    const root = path.split('/')[0];
    if (root === 'self' && !selfAgent) return null;
    return <Chip path={path} label={label} agent={root === 'self' ? (selfAgent ?? undefined) : undefined} />;
  }

  return (
    <div className={`${styles.md ?? ''} ${mine ? (styles.mine ?? '') : ''}`}>
      <ReactMarkdown
        remarkPlugins={MD_REMARK_PLUGINS}
        urlTransform={mdUrlTransform}
        components={{
          a: ({ href, children }) => {
            const t = linkTarget(href, { selfAgent });
            if (t.kind === 'chip') {
              const chip = chipOf(t.path, String(children ?? t.path));
              if (chip) return chip;
            }
            if (t.kind === 'text') return <span>{children}</span>;
            return (
              <a href={href} target="_blank" rel="noreferrer noopener" className={styles.link ?? ''}>
                {children}
              </a>
            );
          },
          img: ({ src, alt }) => {
            /**
             * ★★ v0.22 内联表情。
             *
             *   两个分支的顺序有讲究（群评审猫猫/小克第二轮）：
             *   ① `sticker:` 开头 → 查映射表渲染；查不到（表情刚被删）就退回 alt 文字；
             *   ② **`src` 是空串** → 说明 `mdUrlTransform` 把非法 scheme 清洗掉了
             *      （手写的 `![x](sticker:../../x)`）。以前这里会掉进 `RemoteImage` 然后
             *      什么都不画 —— 整段内容凭空消失；现在退回 alt 文字。
             *   ③ 其余交给产品侧的 `Img`（外链图默认折叠）。
             */
            const s = typeof src === 'string' ? src : '';
            if (s.startsWith('sticker:')) {
              const ref = stickers?.byId.get(stickerIdFromSrc(s) ?? '') ?? null;
              if (ref && StickerImg) return <StickerImg sticker={ref} />;
              return <span>{alt ?? s}</span>;
            }
            if (!s) return alt ? <span>{alt}</span> : null;
            return Img ? <Img src={s} alt={alt ?? ''} /> : <span>{alt ?? ''}</span>;
          },
          code: ({ className, children, ...rest }) => {
            const raw = String(children ?? '');
            /**
             * ★ 代码块 vs 行内代码：**不能只看 `language-`**。
             *   没有语言标识的围栏代码块没有 className，只按 className 判会把它当行内代码
             *   （验收里「围栏里的路径不识别」就是这么炸的）。
             *   react-markdown 给围栏块的 children 一定是以 `\n` 结尾的；
             *   ★ 反过来也可能误判（行内代码里带换行），所以只认「以换行结尾」这一条作为补充判据。
             */
            const isBlock = /language-/.test(className ?? '') || /\n$/.test(raw);
            if (!isBlock) {
              /**
               * ★ 行内代码不再在这里变 chip：`wrapVirtualPathsForMarkdown` 已经把
               *   「整段是路径」的行内代码换成了 chip 链接。留在这里的第二道转换会
               *   **连链接文字里的行内代码也一起变 chip** —— 那就是 bug C 的另一种复发形态
               *   （`[看 `self/a.md` 说](url)` 外层链接会被拆掉）。
               */
              return (
                <code className={styles.inlineCode ?? ''} {...rest}>
                  {children}
                </code>
              );
            }
            return <CodeBlock className={className} raw={raw} styles={styles} />;
          },
          pre: ({ children }) => <>{children}</>,
          table: ({ children }) => (
            <div className={styles.tableWrap ?? ''}>
              <table className={styles.table ?? ''}>{children}</table>
            </div>
          ),
        }}
      >
        {wrapped}
      </ReactMarkdown>
    </div>
  );
});

/** 外链图片默认折叠：防「打开会话就被对方挂的追踪像素上报」 */
export function RemoteImage({ src, alt }: ImgRendererProps) {
  const [show, setShow] = useState(() => imagePolicy(src) === 'inline');
  if (!src) return null;
  if (!show) {
    return (
      <button type="button" onClick={() => setShow(true)}>
        🖼 图片{alt ? `：${alt}` : ''}（点击加载外部图片）
      </button>
    );
  }
  return <img src={src} alt={alt} loading="lazy" />;
}

/** 代码块：带复制按钮；不做语法高亮（shiki 走异步，SSR 里根本不执行） */
function CodeBlock({ className, raw, styles }: { className?: string; raw: string; styles: MarkdownStyles }) {
  const [copied, setCopied] = useState(false);
  const lang = /language-([\w-]+)/.exec(className ?? '')?.[1] ?? '';
  async function copy() {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* 剪贴板不可用就算了 */
    }
  }
  return (
    <div className={styles.codeWrap ?? ''}>
      <div className={styles.codeBar ?? ''}>
        <span className={styles.codeLang ?? ''}>{lang || 'text'}</span>
        <button type="button" className={styles.copyBtn ?? ''} onClick={() => void copy()}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className={styles.codeBlock ?? ''}>
        <code>{raw.replace(/\n$/, '')}</code>
      </pre>
    </div>
  );
}
