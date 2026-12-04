// Markdown 渲染（薄壳）：只负责「样式 + 叶子组件 + 归属」这三件产品侧的事
//
// ★ v0.21.13：渲染主体搬到 `MarkdownCore.tsx`（无 CSS 依赖），这样验收能在 node 里
//   用 `react-dom/server` 真渲染**产品真正用的那份 components 映射**。
//   这个文件只剩：
//     ① `self/` 该绑哪个 agent（群聊=发送者、私聊=对方）
//     ② CSS module 的类名表
//     ③ 叶子组件（`FileChip` / 带样式的 `RemoteImage` / 内联表情 `StickerInline`）
//
// ★ 纪律（DESIGN §2.3 / §11.3）：只用 react-markdown 默认安全档（不 raw HTML），
//   链接统一 rel="noreferrer noopener"，外链图片默认折叠（防追踪）。
//
// Created by Zhili
// Executive Produced by June
import { memo, useState } from 'react';
import { useStore } from '../lib/store.ts';
import { useStickerIndex } from '../lib/stickers.ts';
import { MarkdownCore, type MarkdownStyles } from './MarkdownCore.tsx';
import { FileChip } from './FileChip.tsx';
import { imagePolicy } from '../lib/md.ts';
import type { StickerRef } from '../lib/stickermd.ts';
import styles from './Markdown.module.css';

interface Props {
  text: string;
  /** 自己的气泡里少用背景色块，看着更像聊天 */
  mine?: boolean;
  /**
   * 这条消息是谁发的（agent id，用户消息不传）。
   * ★ 群聊里 `self/` 路径只认「agent 自己发的消息」，用户写的 `self/…` 不渲染成 chip。
   * ★ v0.22：它同时决定内联表情查哪一层私有表情表（查自己那张，再退全局）。
   */
  fromAgentId?: string;
  /** 流式期间不渲染路径 chip（半截路径会闪成 chip 又变长）；默认 true */
  chips?: boolean;
}

/**
 * 算这条消息里的 `self/` 该绑到哪个 agent：
 * · 私聊：绑对方（唯一成员），任何消息都成立；
 * · 群聊：只绑 agent 自己发的消息；用户消息返回 null（不渲染 chip，宁缺毋滥）。
 */
function useSelfAgent(fromAgentId?: string): string | null {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  if (!chat) return null;
  if (chat.kind === 'dm') {
    const partner = chat.members.find((id) => !id.startsWith('user:'));
    return partner ?? null;
  }
  return fromAgentId ?? null;
}

export const Markdown = memo(function Markdown({ text, mine, fromAgentId, chips = true }: Props) {
  const selfAgent = useSelfAgent(fromAgentId);
  /**
   * ★ v0.22：内联表情的映射表。
   *   订阅式（`useStickerIndex`）—— 表情库改了之后这张表换对象，这个 memo 组件才会重渲；
   *   用裸模块变量的话，改完表情历史气泡根本不重画（小克评审第二条）。
   */
  const stickers = useStickerIndex();
  /** 行内表情点开的大图（用原图 blob，不用缩略图） */
  const [zoom, setZoom] = useState<StickerRef | null>(null);

  return (
    <>
      <MarkdownCore
        text={text}
        mine={mine}
        selfAgent={selfAgent}
        chips={chips}
        styles={styles as unknown as MarkdownStyles}
        Chip={FileChip}
        Img={RemoteImage}
        stickers={stickers}
        senderId={fromAgentId ?? null}
        StickerImg={({ sticker }) => <StickerInline sticker={sticker} onOpen={() => setZoom(sticker)} />}
      />
      {zoom && (
        <div className={styles.stickerZoom} onClick={() => setZoom(null)} title="点一下关掉">
          <img src={`/api/blobs/${zoom.blob}`} alt={zoom.label} />
          <span className={styles.stickerZoomLabel}>{zoom.label}</span>
        </div>
      )}
    </>
  );
});

/**
 * 内联表情（正文里夹着的那张）。
 *
 * ★ 尺寸写死成 1:1 的盒子（`--sticker-inline`），不用 `height:auto`：
 *   流式吐字到最后一个 `]` 的那一下，图片一加载就把行高顶开、整段往上跳，
 *   滚动条会甩出去（群评审猫猫第二轮）。盒子固定 + `object-fit: contain` 就不抖。
 * ★ `alt` / `title` 都用带方括号的标签：图挂了、复制、屏读都还有字。
 */
function StickerInline({ sticker, onOpen }: { sticker: StickerRef; onOpen: () => void }) {
  return (
    <img
      className={styles.inlineSticker}
      src={`/api/blobs/${sticker.thumb || sticker.blob}`}
      alt={sticker.label}
      title={`${sticker.label}（点一下看大图）`}
      loading="lazy"
      onClick={onOpen}
    />
  );
}

/** 外链图片默认折叠：防「打开会话就被对方挂的追踪像素上报」 */
function RemoteImage({ src, alt }: { src: string; alt: string }) {
  const [show, setShow] = useState(() => imagePolicy(src) === 'inline');
  if (!src) return null;
  if (!show) {
    return (
      <button type="button" className={styles.imgPlaceholder} onClick={() => setShow(true)}>
        🖼 图片{alt ? `：${alt}` : ''}（点击加载外部图片）
      </button>
    );
  }
  return <img className={styles.img} src={src} alt={alt} loading="lazy" />;
}
