// 消息气泡：引用块 / Markdown / 思考块 / 用量角标 / 双击操作条 / 「为什么这么说」（DESIGN §10.2-10.4, §8.7）
//
// Created by Zhili
// Executive Produced by June
import { useMemo, useRef, useState, useEffect } from 'react';
import { Avatar } from './Avatar.tsx';
import { ContextMenu } from './ContextMenu.tsx';
import {
  FileActionMenu,
  fileActionItems,
  isAttachmentActionPath,
  runFileAction,
  useFileActionsLocal,
  type FileActionContext,
  type FileActionItem,
} from './FileActionMenu.tsx';
import { Markdown } from './Markdown.tsx';
import { WhyPanel } from './WhyPanel.tsx';
import { useStore } from '../lib/store.ts';
import { api } from '../lib/api.ts';
import { useStickerIndex } from '../lib/stickers.ts';
import { stickerOnlyRefs } from '../lib/stickermd.ts';
/** ★ v1.1：按「每跳偏移」切段，画「发言 → 工具 → 再发言」的间隔 */
import { splitByBreaks, describeToolBreak } from '../lib/spoken.ts';
import type { Attachment, Message } from '../lib/types.ts';
import { judgeAttachments, imageHint } from '../lib/attachments.ts';
import { currentVisionMode, modeProducesDescriptions, peekVisionMode, type VisionMode } from '../lib/visionState.ts';
import { estimateContinueTokens, formatTokenEstimate } from '../lib/continuecost.ts';
import { askSelectionPrompt, messageActions, toMarkdown } from '../lib/messageActions.ts';
import { displayedAt, fmtClock, fmtFullTime } from '../lib/messageTime.ts';
import {
  formatSelectionPreview,
  nextBubbleSelectionSnapshot,
  resolveBubbleSelection,
  shouldInterceptBubbleContextMenu,
  type BubbleSelectionSnapshot,
} from '../lib/bubbleTouch.ts';
import styles from './MessageBubble.module.css';

/**
 * ★ v1.17.3（#3）：气泡时间浮层与常驻时间（普通气泡 / kind='sticker' / stickerOnly 三条路径共用）。
 *
 *   - HoverTime：只输出绝对定位的 `.hoverTime` 文本（完整 YYYY-MM-DD HH:MM:SS）。
 *     默认透明、不占布局、pointer-events:none；由 `.row:hover` / `.row:focus-within` 显示。
 *     aria-hidden：屏幕阅读器读下面 `.time` 的 aria-label 即可，避免重复朗读。
 *     ★ v1.17.3 手测修正：`above=true` 时贴在 `.main` 上缘之外 3px（用户气泡 / 没有昵称行的纯表情），
 *       不再压住气泡首行正文或表情图右上角；有昵称行的气泡仍放在昵称行右侧空白处（top:0）。
 *   - MessageTimeText：右下角常驻 `.time`，文本 HH:MM:SS；title / aria-label 为完整时间。
 *     tabIndex=0 让纯表情（没有气泡可聚焦）也能用键盘 focus 触发 focus-within 浮层。
 */
export function HoverTime({ at, above = false }: { at: number; above?: boolean }) {
  return <span className={above ? `${styles.hoverTime} ${styles.hoverTimeAbove}` : styles.hoverTime} aria-hidden="true">{fmtFullTime(at)}</span>;
}

export function MessageTimeText({ msg }: { msg: Message }) {
  const at = displayedAt(msg);
  const full = fmtFullTime(at);
  return (
    <span className={styles.time} title={full} aria-label={full} tabIndex={0}>
      {fmtClock(at)}
    </span>
  );
}

/** ★ v0.21：识图档位的人话标签 */
function visionModeLabel(m: 'off' | 'vlm' | 'self' | 'both'): string {
  return m === 'off' ? '关闭' : m === 'vlm' ? '描述' : m === 'self' ? '自己看' : '共用';
}

/**
 * 附件区：图片按气泡宽度自适应，非图片渲染成文件卡（DESIGN §10.3 拖拽发图）
 *
 * ★ v0.13.4：`descs` 传进来之后，每张图**各自**知道自己有没有被识图 ——
 *   没识别的那张在 title/alt 上直接说「agent 读不到内容」，
 *   而不是整条消息一个「有描述/没描述」的判断（那样一张没识别的图会凭空消失）。
 */
/**
 * 人类可读的文件大小。
 * ★ v0.14.6 修：以前气泡里固定 `(size/1024).toFixed(0) + ' KB'`，12 字节的文件显示成
 *   「0 KB」—— 看着像坏文件，其实是取整取没了。
 */
function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export type AttachmentOpenTarget =
  | { kind: 'preview'; path: string; agent?: string }
  | { kind: 'blob-preview'; messageId: string; index: number; name?: string };

/**
 * ★ v1.17.4（5a）：非图片附件卡的默认点击落点（纯函数，验收直接测）。
 *
 *   有合法虚拟 path（严格 `self/` `shared/` `extra/` 开头）→ 原文件预览：self/ 带发送者 agent，
 *   shared/ extra/ 不传 agent。没有 path / 前缀不合法 → 发送时 blob 快照（绑定 messageId + 下标）。
 *   path 失效时由 PreviewBody 按 A7 直提示「原文件已删除」，这里**不**退回 blob。
 */
export function attachmentOpenTarget(
  path: string | undefined,
  msg: { id: string; senderId: string | null },
  index: number,
  name?: string,
): AttachmentOpenTarget {
  if (isAttachmentActionPath(path)) {
    return { kind: 'preview', path, ...(path.startsWith('self/') && msg.senderId ? { agent: msg.senderId } : {}) };
  }
  return { kind: 'blob-preview', messageId: msg.id, index, ...(name ? { name } : {}) };
}

function Attachments({
  items,
  mine,
  descs,
  videoDescs,
  msg,
}: {
  items: Attachment[];
  mine: boolean;
  descs?: string[];
  videoDescs?: string[];
  msg: Message;
}) {
  const [lightbox, setLightbox] = useState<string | null>(null);
  /** v1.17.4 5b：右键 / 长按 / 键盘三个入口共用这一份菜单（每气泡一份） */
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLElement | null; items: FileActionItem[]; ctx: FileActionContext } | null>(null);
  const [err, setErr] = useState('');
  const isLocal = useFileActionsLocal();
  const touchTimer = useRef<number | null>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const openPreview = useStore((s) => s.openPreview);
  const openBlobPreview = useStore((s) => s.openBlobPreview);

  useEffect(
    () => () => {
      if (touchTimer.current) window.clearTimeout(touchTimer.current);
    },
    [],
  );

  if (!items?.length) return null;
  const slots = judgeAttachments(items as unknown as Parameters<typeof judgeAttachments>[0], descs ?? [], videoDescs ?? []);

  /**
   * 打开附件菜单（鼠标右键 / 触屏 500ms 长按 / 键盘共用）。
   * 坐标之外，把「打开那一刻」的动作表与执行上下文一起快照 —— 与气泡消息菜单同口径（不在渲染时重算）。
   * 有合法 path → path 菜单（无删除）；无 path / 非法前缀 → 只有「预览 / 下载」的 blob 菜单。
   */
  function openMenuAt(clientX: number, clientY: number, index: number, trigger: HTMLElement | null) {
    if (touchTimer.current) {
      window.clearTimeout(touchTimer.current);
      touchTimer.current = null;
    }
    const a = items[index];
    if (!a) return;
    const t = attachmentOpenTarget(a.path, msg, index, a.name);
    const ctx: FileActionContext =
      t.kind === 'preview'
        ? { surface: 'attachment', isLocal, path: t.path, agent: t.agent, name: a.name, onError: setErr }
        : {
            surface: 'attachment',
            isLocal,
            name: a.name,
            blob: { messageId: t.messageId, index: t.index, name: t.name },
            // 旧路由只认 size：下载走同源 /api/blobs/<hash>（<a download>），不拼 download=1
            downloadUrl: `/api/blobs/${a.blob}`,
            onError: setErr,
          };
    setErr('');
    setMenu({
      x: clientX,
      y: clientY,
      trigger,
      items: fileActionItems({ surface: 'attachment', path: t.kind === 'preview' ? t.path : undefined, isLocal }),
      ctx,
    });
  }

  return (
    <>
      <div className={`${styles.attachArea} ${mine ? styles.attachMine : ''}`}>
        {items.map((a, i) => {
          const src = a.image ? `/api/blobs/${a.blob}` : null;
          const hint = imageHint(slots[i]!);
          if (src) {
            const gen = msg.body.generated;
            const genModel = gen ? (gen.modelKey ? `${gen.modelKey} (${gen.modelId})` : gen.modelId) : '';
            const genPrompt = gen?.prompt ? (gen.prompt.length > 120 ? `${gen.prompt.slice(0, 120)}…` : gen.prompt) : '';
            const genTitle = gen ? `AI 生成 · ${genModel}${genPrompt ? `\n${genPrompt}` : ''}` : '';
            return (
              <button key={a.blob} className={styles.attachImageButton} onClick={() => setLightbox(src)} title={genTitle || hint}>
                <img className={styles.attachImage} src={src} alt={hint} loading="lazy" />
                {!slots[i]!.desc && <span className={styles.attachUnread}>?</span>}
                {gen && (
                  <span className={styles.attachGeneratedBadge} title={genTitle}>
                    AI 生成
                  </span>
                )}
              </button>
            );
          }
          if (slots[i]?.kind === 'video') {
            const videoSrc = `/api/blobs/${a.blob}`;
            const poster = a.posterBlob ? `/api/blobs/${a.posterBlob}` : undefined;
            const fileName = a.name ?? a.blob.slice(0, 8);
            const dur = formatDuration(a.durationSec);
            const res = a.width && a.height ? `${a.width}×${a.height}` : '';
            const sizeText = a.size ? humanSize(a.size) : '';
            return (
              <div
                key={a.blob}
                style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: '100%', width: 320 }}
              >
                <video
                  controls
                  preload="metadata"
                  playsInline
                  poster={poster}
                  src={videoSrc}
                  style={{ width: '100%', maxWidth: '100%', maxHeight: 280, borderRadius: 8, background: '#000', display: 'block' }}
                />
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '4px 8px',
                    fontSize: 11,
                    color: 'var(--text-sub)',
                  }}
                >
                  <span
                    title={fileName}
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}
                  >
                    {fileName}
                  </span>
                  {dur && <span>{dur}</span>}
                  {res && <span>{res}</span>}
                  {sizeText && <span>{sizeText}</span>}
                  <a
                    href={videoSrc}
                    download={fileName}
                    style={{ marginLeft: 'auto', color: 'var(--accent)', textDecoration: 'none' }}
                    title="下载原视频"
                  >
                    下载
                  </a>
                </div>
              </div>
            );
          }
          return (
            <button
              key={a.blob}
              type="button"
              className={styles.attachFile}
              onClick={() => {
                const t = attachmentOpenTarget(a.path, msg, i, a.name);
                if (t.kind === 'preview') openPreview(t.path, t.agent);
                else openBlobPreview(t.messageId, t.index, t.name);
              }}
              onContextMenu={(e) => {
                if (e.shiftKey) return; // Shift+右键透传浏览器原生菜单（同气泡口径）
                e.preventDefault();
                e.stopPropagation(); // 别冒泡到气泡的 onContextMenu（否则会叠出消息菜单）
                openMenuAt(e.clientX, e.clientY, i, e.currentTarget);
              }}
              onTouchStart={(e) => {
                const t = e.touches[0];
                if (!t) return;
                e.stopPropagation(); // 别让气泡的 500ms 长按给「消息菜单」计时
                const el = e.currentTarget;
                touchStart.current = { x: t.clientX, y: t.clientY };
                if (touchTimer.current) window.clearTimeout(touchTimer.current);
                touchTimer.current = window.setTimeout(() => {
                  touchTimer.current = null;
                  openMenuAt(t.clientX, t.clientY, i, el);
                }, 500);
              }}
              onTouchMove={(e) => {
                e.stopPropagation();
                const t = e.touches[0];
                const s = touchStart.current;
                if (!t || !s || !touchTimer.current) return;
                if (Math.hypot(t.clientX - s.x, t.clientY - s.y) > 8) {
                  window.clearTimeout(touchTimer.current);
                  touchTimer.current = null;
                }
              }}
              onTouchEnd={(e) => {
                e.stopPropagation();
                if (touchTimer.current) {
                  window.clearTimeout(touchTimer.current);
                  touchTimer.current = null;
                }
                // Android Chrome 长按会原生补一次 contextmenu：菜单已开着就吞掉这次 touchend（同气泡口径）
                if (menu) e.preventDefault();
              }}
              onTouchCancel={(e) => {
                e.stopPropagation();
                if (touchTimer.current) {
                  window.clearTimeout(touchTimer.current);
                  touchTimer.current = null;
                }
              }}
              onKeyDown={(e) => {
                const isMenuKey = (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu';
                if (!isMenuKey) return;
                e.preventDefault();
                e.stopPropagation();
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                openMenuAt(r.left, r.bottom, i, e.currentTarget);
              }}
            >
              <span className={styles.attachFileIcon}>📄</span>
              <span className={styles.attachFileName}>{a.name ?? a.blob.slice(0, 8)}</span>
              {a.size ? <span className={styles.attachFileSize}>{humanSize(a.size)}</span> : null}
            </button>
          );
        })}
      </div>
      {err && <div className={styles.attachError} role="alert">{err}</div>}
      {/* 附件菜单：和气泡消息菜单共用 ContextMenu（portal / 定位夹 / 键盘 / 还焦点） */}
      {menu && (
        <FileActionMenu
          x={menu.x}
          y={menu.y}
          items={menu.items}
          ariaLabel="附件操作"
          returnFocusTo={menu.trigger}
          onClose={() => setMenu(null)}
          onPick={(id) => {
            const m = menu;
            setMenu(null);
            setErr('');
            void runFileAction(id, m.ctx);
          }}
        />
      )}
      {/* 点图看大图：不引库，一个 fixed 遮罩就够 */}
      {lightbox && (
        <div className={styles.lightbox} onClick={() => setLightbox(null)}>
          <img className={styles.lightboxImg} src={lightbox} alt="大图" />
        </div>
      )}
    </>
  );
}

/**
 * 识图描述区（DESIGN §22，v0.7）。
 *
 * 描述由服务端的识图模型异步写回 `body.imageText`，所以它可能**晚于气泡本身**出现
 *   —— 前端靠 WS 的 `message_updated` 刷新，不用轮询。
 *
 * 失败/未配置时那一行是占位（`[图片：未配置识图模型]` 这类），
 * 后面给一个「重试」按钮：`force=true` 跳过缓存，换模型后想重看就走它。
 */
function VisionNotes({ msg }: { msg: Message }) {
  const [busy, setBusy] = useState(false);
  /**
   * ★ v0.21.3：按**当前档位**决定要不要显示「识图中…」和「重试」。
   *
   *   self / off 档本来就不产描述 —— 以前这里只判「有没有 imageText」，
   *   于是用户自己发的图永远停在「识图中…【重试】」，看着像卡住。
   *   ★ 例外：如果这条消息带上 agent 回话里的 `body.vision`（说明这轮确实跑过识图），
   *     那就按老行为显示，别把真的「识别中」吞掉。
   */
  const [mode, setMode] = useState<VisionMode | null>(peekVisionMode());
  useEffect(() => {
    if (mode) return;
    let alive = true;
    void currentVisionMode().then((m) => {
      if (alive) setMode(m);
    });
    return () => {
      alive = false;
    };
  }, [mode]);

  const notes = msg.body.imageText ?? [];
  const hasImage = (msg.body.attachments ?? []).some((a) => (a.mime ?? '').startsWith('image/'));
  if (!hasImage) return null;

  /** 这条消息所属的那轮到底跑没跑识图（agent 消息上的 body.vision 是证据） */
  const ranVision = !!msg.body.vision;
  const expectsDesc = ranVision || modeProducesDescriptions(mode);

  const pending = expectsDesc && notes.length === 0;
  const failed = notes.some((t) => /识别失败|识别超时|未配置识图模型|未识别/.test(t));

  async function retry() {
    setBusy(true);
    try {
      await api.describeMessage(msg.id, true);
    } catch {
      /* 失败的话服务端会把占位写回来，WS 会刷新 */
    } finally {
      setBusy(false);
    }
  }

  // 不产描述的档（self/off）又没有描述 → 什么都不画（不是卡住，是设计）
  if (!notes.length && !expectsDesc) return null;

  return (
    <div className={styles.visionNotes}>
      {pending && <span className={styles.visionPending}>识图中…</span>}
      {notes.map((t, i) => (
        <span key={i} className={failed ? styles.visionFailed : styles.visionText}>
          {t}
        </span>
      ))}
      {(failed || pending) && (
        <button className={styles.visionRetry} onClick={() => void retry()} disabled={busy} title="重新识图（跳过缓存）">
          {busy ? '…' : '重试'}
        </button>
      )}
    </div>
  );
}

/**
 * ★ v1.21.0：视频理解状态条（对称 VisionNotes）。
 *   无视频元信息且无 videoText 时返回 null。
 */
function VideoNotes({ msg }: { msg: Message }) {
  const [expanded, setExpanded] = useState(false);
  const meta = msg.body.video;
  const notes = (msg.body.videoText ?? []).map((t) => String(t ?? '').trim()).filter(Boolean);
  if (!meta && notes.length === 0) return null;

  const badges: string[] = [];
  if (meta?.delivery === 'native') {
    badges.push('原生视频直传');
  } else if (meta?.delivery === 'keyframes') {
    badges.push(typeof meta.keyframes === 'number' ? `关键帧（${meta.keyframes} 帧）` : '关键帧');
  }
  const pending = meta?.status === 'pending';
  if (pending) badges.push('后台 VLM 分析中…');

  const skippedReason =
    meta?.status === 'skipped' || meta?.skippedReason || meta?.reason
      ? String(meta?.skippedReason ?? meta?.reason ?? meta?.error ?? '').trim()
      : '';
  const failedReason = meta?.status === 'error' || (!skippedReason && meta?.error) ? String(meta?.error ?? '分析失败').trim() : '';
  if (skippedReason) {
    badges.push(`已跳过：${skippedReason}`);
  } else if (meta?.status === 'skipped') {
    badges.push('已跳过');
  } else if (failedReason) {
    badges.push(`分析失败：${failedReason}`);
  } else if (meta?.fallback && !meta.delivery && !pending) {
    badges.push(`已跳过：${String(meta.fallback)}`);
  }

  if (badges.length === 0 && notes.length === 0) return null;

  return (
    <div className={styles.visionNotes} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        {badges.map((b, idx) => (
          <span
            key={idx}
            className={pending ? styles.visionPending : failedReason ? styles.visionFailed : styles.visionText}
          >
            {b}
          </span>
        ))}
        {notes.length > 0 && (
          <button
            type="button"
            className={styles.reasonToggle}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '▾ 收起视频转述' : '▸ 已分析（点击展开转述）'}
          </button>
        )}
      </div>
      {expanded && notes.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
          {notes.map((t, i) => (
            <span key={i} className={styles.visionText} style={{ whiteSpace: 'pre-wrap' }}>
              {t}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function usageLine(u: Message['usage'], tier?: Message['body']['tier']): string {
  if (!u) return '';
  const parts: string[] = [];
  if (u.model) parts.push(u.model);
  if (u.tokens_in) parts.push(`in ${(u.tokens_in / 1000).toFixed(1)}k`);
  if (u.tokens_out) parts.push(`out ${u.tokens_out}`);
  if (u.latency_ms) parts.push(`${(u.latency_ms / 1000).toFixed(1)}s`);
  if (u.cost) parts.push(`¥${u.cost.toFixed(4)}`);
  // ★ v0.19：省电档 / 回退要能看见 —— 不然「这轮是谁答的、为什么」只能靠猜
  if (tier?.tier === 'alt') parts.push('省电档');
  if (tier?.fallback) parts.push(`回退:${tier.fallback}`);
  if (tier?.runtime_fallback) parts.push(`回退:${tier.runtime_fallback}`);
  return parts.join(' · ');
}

interface Props {
  msg: Message;
  showName: boolean;
}

export function MessageBubble({ msg, showName }: Props) {
  const agentOf = useStore((s) => s.agentOf);
  const me = useStore((s) => s.me);
  const streaming = useStore((s) => s.streaming[msg.id]);
  const reasoning = useStore((s) => s.reasoning[msg.id]);
  const stop = useStore((s) => s.stop);
  const retry = useStore((s) => s.retry);
  const continueMessage = useStore((s) => s.continueMessage);
  const openPreview = useStore((s) => s.openPreview);
  const recall = useStore((s) => s.recall);
  const messages = useStore((s) => s.messages);
  const setReplyTo = useStore((s) => s.setReplyTo);
  const replyTo = useStore((s) => s.replyTo);
  const hiddenNotices = useStore((s) => s.hiddenNotices);
  const hideNotice = useStore((s) => s.hideNotice);

  const [openReason, setOpenReason] = useState(false);
  const [openWhy, setOpenWhy] = useState(false);
  /** ★ v0.21.5：长回复默认折叠，这里记「用户展开过没有」 */
  const [openTrim, setOpenTrim] = useState(false);
  /** ★ v0.13.4：noop_with_trace 的痕迹是可折叠的（默认收起，别占版面） */
  const [openTrace, setOpenTrace] = useState(false);
  const [hover, setHover] = useState(false);
  const [actions, setActions] = useState(false);
  /**
   * ★★ v0.21.12：右键菜单。
   *
   *   `menu` 存坐标 + 打开那一刻算好的**动作表**（不在每次渲染时重算 ——
   *   菜单开着时别的消息变了不该让它变长变短）。
   *
   *   ★ 铁律②（评审 4:0）：动作表来自 `lib/messageActions.ts`，
   *     **悬停条和右键菜单是同一份**。两处各写一遍必然漂。
   */
  const [menu, setMenu] = useState<{ x: number; y: number; acts: ReturnType<typeof messageActions>; selection: string; sheet: boolean } | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  /** 最近一次触碰气泡的时刻（仅在 pointerType 缺失时作为触摸 contextmenu 兜底） */
  const lastTouchAtRef = useRef<number | null>(null);
  /** 同气泡选区快照（选区保持期永不过期，收起瞬间起算 1500ms 宽限期，防 Android 点 ⋯ 失选） */
  const selectionSnapRef = useRef<BubbleSelectionSnapshot | null>(null);

  useEffect(() => {
    const onSelectionChange = () => {
      const el = bubbleRef.current;
      if (!el) return;
      const sel = window.getSelection();
      const raw = sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.toString() : '';
      const inBubble = !!raw.trim() && !!sel && el.contains(sel.getRangeAt(0).commonAncestorContainer);
      const hasOtherSelection = !!raw.trim() && !inBubble;
      selectionSnapRef.current = nextBubbleSelectionSnapshot(selectionSnapRef.current, {
        inBubble,
        selectedText: inBubble ? raw : '',
        hasOtherSelection,
        now: Date.now(),
      });
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, []);

  const mine = msg.senderKind === 'user';
  const agent = agentOf(msg.senderId);
  const text = streaming !== undefined ? streaming : msg.body.text;
  /**
   * ★ v0.22：内联表情。「正文只有一两个表情、没有别的字」的时候按老样子画成
   *   **没气泡的大图**（跟 QQ/微信发表情一致），而不是一张小图缩在气泡里。
   *   ★ 判据在 `stickerOnlyRefs`：只认 `kind='text'`、无附件、每个 token 都真命中映射 ——
   *     光看方括号形状会把 `[随便]` 这种没命中的也当表情（猫猫评审第二轮）。
   */
  const stickerIndex = useStickerIndex();
  const stickerOnly =
    msg.kind === 'text'
      ? stickerOnlyRefs(text, stickerIndex, msg.senderKind === 'agent' ? (msg.senderId ?? null) : null, {
          hasAttachments: (msg.body.attachments?.length ?? 0) > 0,
        })
      : null;
  const reasoningText = reasoning !== undefined ? reasoning : msg.body.reasoning ?? '';
  /**
   * ★★ v0.21.5：长回复折叠（只折显示）。
   *   `body.text` 是全文；`body.trimmed` 只说「默认显示前多少字」。
   *   ★ 流式期间**不折** —— 正在长的字被折掉会看着像卡住。
   */
  const trimmed = msg.body.trimmed;
  const folded = !openTrim && !!trimmed && streaming === undefined && text.length > (trimmed.charsKept ?? 300);
  const shownText = folded ? text.slice(0, trimmed!.charsKept ?? 300) : text;

  // 引用块：点开的是被引用的那条的摘要（QQ 风格：一条灰条 + 原文首行）
  const quoted = useMemo(() => {
    const id = msg.body.replyTo;
    if (!id) return null;
    const target = messages.find((m) => m.id === id);
    if (!target) return { missing: true as const, id };
    const name = target.senderKind === 'user' ? me.name : (agentOf(target.senderId)?.name ?? '某位');
    return { missing: false as const, id, name, text: target.body.text.slice(0, 80) };
  }, [msg.body.replyTo, messages, agentOf]);

  if (msg.deleted) {
    return <div className={styles.recalled}>（已撤回）</div>;
  }

  /**
   * ★★ v0.13.4（千问第八轮第 1 条）：这一轮到底产出了什么 —— **三态必须长得不一样**。
   *
   *   v0.13.2 只有「有 trace 留一行淡字 / 没有就整行不画」两种表现，
   *   于是「它选择不说」和「它坏了」在界面上完全一样 —— 正是我自己抄进 §27.3 要避免的事。
   *
   *   | 状态 | 长什么样 |
   *   |---|---|
   *   | pass | 淡字「这次没发言」 |
   *   | noop_with_trace | 一行淡字，**可点开**看它干了什么 |
   *   | empty_completion | **可见异常**（不是淡字）+ 重试按钮 |
   */
  if (msg.body?.turn_outcome === 'noop_with_trace') {
    return (
      <div className={styles.passRow}>
        <button className={styles.traceToggle} onClick={() => setOpenTrace((v) => !v)} title="这轮它干了什么">
          {openTrace ? '▾' : '▸'}（{agent?.name ?? '某位'} 这轮没说话）
        </button>
        {openTrace && <div className={styles.traceBody}>{msg.body.trace ?? '（没有痕迹）'}</div>}
      </div>
    );
  }
  if (msg.body?.turn_outcome === 'empty_completion') {
    /**
     * ★ 这是**故障**，不是「它不想说」。
     *   淡字会让用户以为是正常行为；红色提示 + 重试入口才是对的。
     *   文案要给出两种可能（模型空返回 / 工具全失败），否则用户只能干瞪眼。
     *
     * ★ 2026-12-01（六月）：加 X 本地隐藏。提示是**一条消息**，刷新/换端都在，
     *   一直挂着影响观感；按 message id 存 localStorage，不删库、不改 schema。
     *   恢复入口在会话「···」菜单（只恢复本会话）。
     */
    if (hiddenNotices[msg.id]) return null;
    return (
      <div className={styles.passRow}>
        <div className={styles.emptyBox}>
          <span className={styles.emptyText}>⚠ {agent?.name ?? '某位'} 这一轮没有产出内容</span>
          <span className={styles.emptyReason}>{msg.body.trace ?? '模型返回了空内容'}</span>
          <button className={styles.miniButton} onClick={() => void retry(msg.id)}>
            重试
          </button>
          <button
            className={styles.noticeClose}
            onClick={() => hideNotice(msg.id)}
            title="隐藏这条提示（本机，刷新后仍隐藏）"
            aria-label="隐藏这条提示"
          >
            ✕
          </button>
        </div>
      </div>
    );
  }

  // 系统提示（预算闸降级这类）：淡金色一行字，不占气泡
  if (msg.kind === 'system_note') {
    return (
      <div className={styles.sysRow}>
        <span className={styles.sysText}>{text}</span>
      </div>
    );
  }

  // pass：默认折叠成一条淡化小字（DESIGN §7.2 b）
  if (msg.kind === 'pass' || msg.body?.turn_outcome === 'pass') {
    return (
      <div className={styles.passRow}>
        <span className={styles.passText}>
          （{agent?.name ?? '某位'} 这次没发言
          {msg.body?.pass_forced ? ' · 群规则禁止 pass，但模型仍回了 [pass]' : ''}）
        </span>
      </div>
    );
  }

  /**
   * ★ v0.13 表情消息。
   *
   *   画成**一张没有气泡底的图**（跟 QQ/微信的表情消息一样），
   *   `body.text` 那个 label 只在悬浮提示里出现 —— 用户看图就够了，
   *   把 `[deepseek肯定]` 印在图上反而怪。
   *
   *   ★ 但 label 一定要留在 DOM 里（`title` + `alt`）：导出 md、搜屏、无障碍都靠它。
   */
  if (msg.kind === 'sticker') {
    const blob = msg.body.attachments?.[0]?.blob;
    return (
      <div className={`${styles.row} ${mine ? styles.mine : ''}`}>
        {!mine && <Avatar agent={agent} size={28} />}
        <div className={styles.main}>
          <HoverTime at={displayedAt(msg)} above={mine || !showName} />
          {!mine && showName && (
            <div className={styles.nameLine}>
              <span className={styles.name}>{agent?.name ?? msg.senderId}</span>
                {agent?.kind === 'external' && <span className={styles.extBadge}>外部</span>}
            </div>
          )}
          {blob ? (
            <img className={styles.sticker} src={`/api/blobs/${blob}`} alt={text} title={text} loading="lazy" />
          ) : (
            <span className={styles.text} title="表情图丢了">
              {text}
            </span>
          )}
          <div className={styles.footer}>
            <MessageTimeText msg={msg} />
          </div>
        </div>
        {mine && <Avatar size={28} isUser name={me.name} blob={me.avatar ?? null} />}
      </div>
    );
  }

  /**
   * ★★ v0.22：**正文里只有 1~2 个表情、没有别的字** → 画成没气泡的大图。
   *
   *   跟上面 `kind='sticker'` 那条一个样子（那也是「用户从面板直接发的一张」）。
   *   这样删掉 `send_sticker` 之后，「只发一个表情」的视觉跟以前完全一样；
   *   区别只是它现在是一条 `kind='text'` 的消息，`body.text` 里是 `[标签]`。
   */
  if (stickerOnly && stickerOnly.length > 0) {
    return (
      <div className={`${styles.row} ${mine ? styles.mine : ''}`}>
        {!mine && <Avatar agent={agent} size={28} />}
        <div className={styles.main}>
          <HoverTime at={displayedAt(msg)} above={mine || !showName} />
          {!mine && showName && (
            <div className={styles.nameLine}>
              <span className={styles.name}>{agent?.name ?? msg.senderId}</span>
                {agent?.kind === 'external' && <span className={styles.extBadge}>外部</span>}
            </div>
          )}
          <div className={styles.stickerLone}>
            {stickerOnly.map((s) => (
              <img key={s.id} className={styles.sticker} src={`/api/blobs/${s.thumb || s.blob}`} alt={s.label} title={s.label} loading="lazy" />
            ))}
          </div>
          <div className={styles.footer}>
            <MessageTimeText msg={msg} />
          </div>
        </div>
        {mine && <Avatar size={28} isUser name={me.name} blob={me.avatar ?? null} />}
      </div>
    );
  }

  // 空文本 + queued：占位气泡「正在思考…」
  const isWaiting = msg.status === 'queued' || (msg.status === 'streaming' && !text);
  const isError = msg.status === 'error';
  const isInterrupted = msg.status === 'interrupted';
  const isAborted = msg.status === 'aborted';
  const canQuote = !isWaiting;
  const isReplying = replyTo === msg.id;

  /**
   * 取「这条气泡内部」的选中文本。
   *
   * ★ 用 `window.getSelection()` 而不是自己维护选中范围：后者要处理
   *   「选了又点别处」「跨节点」一堆情况，容易和浏览器行为对不上。
   * ★ 只认**气泡内部**的选中：跨消息选一段不算（那是在选正文，不是选这条）。
   */
  function selectedTextIn(el: HTMLElement | null): string {
    if (!el) return '';
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return '';
    const range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return '';
    return sel.toString();
  }

  /** 仅清除落在本气泡内的选区（收起 Android 原生选字浮条与蓝色水滴，不误清输入框等外部选区） */
  function clearSelectionIn(el: HTMLElement | null): void {
    if (!el) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return;
    sel.removeAllRanges();
  }

  const senderName = mine ? me.name : (agent?.name ?? '某位');

  /** 复制（`navigator.clipboard` 在非安全上下文不可用，退回老办法） */
  async function copyText(s: string) {
    try {
      await navigator.clipboard.writeText(s);
    } catch {
      const el = document.createElement('textarea');
      el.value = s;
      document.body.appendChild(el);
      el.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(el);
      }
    }
  }

  /**
   * 打开菜单（鼠标右键 / 长按 / 键盘三个入口共用）。
   *
   * ★ 动作表由 `messageActions()` 生成 —— 悬停条与菜单渲染的是**同一份结果**
   *   （v0.21.12 铁律②，别在这里另拼一套文案）。
   */
  function openMenuAt(clientX: number, clientY: number, selection: string, sheet = false) {
    setMenu({
      x: clientX,
      y: clientY,
      selection,
      sheet,
      acts: messageActions(msg as never, {
        hasSelection: !!selection.trim(),
        selectionText: selection,
        mine,
        pending: isWaiting,
        text,
      }),
    });
    setActions(false);
  }

  /** 键盘触发（Shift+F10 / 菜单键）：没有鼠标坐标，用气泡左下角 */
  function openMenuFromKeyboard() {
    const r = bubbleRef.current?.getBoundingClientRect();
    openMenuAt(r ? r.left + 8 : 100, r ? r.top + 8 : 100, selectedTextIn(bubbleRef.current));
  }

  /** 执行一个动作（右键菜单与悬停条共用同一套实现） */
  async function runAction(id: ReturnType<typeof messageActions>[number]['id'], selection: string) {
    setMenu(null);
    switch (id) {
      case 'copy-text':
        await copyText(text);
        return;
      case 'copy-selection':
        await copyText(selection);
        return;
      case 'copy-markdown':
        await copyText(toMarkdown(msg as never, senderName));
        return;
      case 'ask-selection':
        // ★ 塞进输入框草稿，不直接发出去 —— 用户还要接着写自己的问题
        useStore.getState().injectComposer(askSelectionPrompt(selection, senderName));
        return;
      case 'quote':
        setReplyTo(isReplying ? null : msg.id);
        return;
      case 'fork': {
        const r = await useStore.getState().fork(msg.id);
        if (r.ok) window.alert(`已分叉出新会话：${r.title ?? ''}\n\n源会话还在（切回去能看到），这一条是另一条时间线。`);
        else window.alert(`分叉失败：${r.error ?? '未知原因'}`);
        return;
      }
      case 'recall':
        // ★ 破坏性动作二次确认（评审 4.0 要求）
        if (!window.confirm('撤回这条消息？')) return;
        await recall(msg.id);
        return;
      default:
        return;
    }
  }

  return (
    <div
      className={`${styles.row} ${mine ? styles.mine : ''}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setActions(false);
      }}
      onDoubleClick={() => setActions((v) => !v)}
    >
      {!mine && <Avatar agent={agent} size={28} />}
      <div className={styles.main}>
        <HoverTime at={displayedAt(msg)} above={mine || !showName} />
        {!mine && showName && (
          <div className={styles.nameLine}>
            <span className={styles.name}>{agent?.name ?? msg.senderId}</span>
                {agent?.kind === 'external' && <span className={styles.extBadge}>外部</span>}
            {agent?.model_id && <span className={styles.modelTag}>{agent.model_id}</span>}
          </div>
        )}
        <div
          ref={bubbleRef}
          className={`${styles.bubble} ${mine ? styles.bubbleMine : styles.bubbleOther} ${isError ? styles.bubbleError : ''} ${
            isReplying ? styles.bubbleTarget : ''
          }`}
          /**
           * ★★ v0.21.12：气泡内右键 → 自绘菜单。
           *
           *   ★ **统一拦截**（不再是 v2 那版「有选区就不拦」）——
           *     「复制选中内容」「就选中提问」恰恰依赖选区，不拦就弹不出来（猫猫抓的）。
           *   ★ `Shift + 右键` 透传浏览器原生菜单（Discord / Notion 的习惯）。
           *   ★ 代码块里的复制按钮不受影响（它是独立按钮，click 不经过这里）。
           *
           * ★ v0.21.13 补的三个入口/收口（v0.21.12 漏项，六月实测「左栏右键不生效」时顺出来的）：
           *   · **定位夹**交给 `ContextMenu`（右下角翻转，不飞出屏）
           *   · **键盘入口**：气泡可聚焦，`Shift+F10` / 菜单键开菜单（人工清单 §5.2）
           *   · **触摸端长按**：500ms，移动 > 8px 取消（人工清单 §6.1/6.2）
           */
          tabIndex={0}
          onKeyDown={(e) => {
            const isMenuKey = (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu';
            if (!isMenuKey) return;
            e.preventDefault();
            openMenuFromKeyboard();
          }}
          onTouchStart={() => {
            lastTouchAtRef.current = Date.now();
          }}
          onContextMenu={(e) => {
            const pointerType = (e.nativeEvent as PointerEvent).pointerType ?? null;
            const msSinceTouch = lastTouchAtRef.current !== null ? Date.now() - lastTouchAtRef.current : null;
            if (!shouldInterceptBubbleContextMenu({ shiftKey: e.shiftKey, pointerType, msSinceTouch })) return;
            e.preventDefault();
            const selection = selectedTextIn(bubbleRef.current);
            openMenuAt(e.clientX, e.clientY, selection);
          }}
        >
          {/* 引用块（QQ 那条灰条） */}
          {quoted && (
            <div className={styles.quote}>
              {quoted.missing ? (
                <span className={styles.quoteMissing}>引用的消息已不存在</span>
              ) : (
                <>
                  <span className={styles.quoteName}>{quoted.name}</span>
                  <span className={styles.quoteText}>{quoted.text}</span>
                </>
              )}
            </div>
          )}

          {isWaiting && (
            <div className={styles.thinking}>
              {msg.status === 'queued' ? '正在排队…' : '正在思考…'}
              <span className={styles.dots}>
                <i />
                <i />
                <i />
              </span>
            </div>
          )}

          {reasoningText && (
            <div className={styles.reasonBlock}>
              <button className={styles.reasonToggle} onClick={() => setOpenReason((v) => !v)}>
                {openReason ? '▾ 收起思考' : '▸ 思考过程'}
              </button>
              {openReason && <pre className={styles.reasonText}>{reasoningText}</pre>}
            </div>
          )}

          {text && !isWaiting && (
            <div className={styles.text}>
              {/**
               * ★★ v1.1（六月第 5 条后半）：「发言 → 调工具 → 再发言」要看得出间隔。
               *
               *   数据：`body.spoken_breaks` 是每一跳结束时的字符偏移（UTF-16 code unit）。
               *   ★ 只在**整篇都在显示**时才切段：
               *     · 流式中不切（半截正文的偏移算不准，会闪）；
               *     · 长回复被折叠时不切（`shownText` 是前 300 字，偏移早就越界了）；
               *     · 没 `spoken_breaks` 或切不出多段 → 老样子整篇渲染。
               *   切出来在段与段之间插一条细线，用来交代「中间它去调了工具」。
               */}
              {(() => {
                const canSplit = streaming === undefined && !folded && msg.status === 'done';
                const split = canSplit ? splitByBreaks(shownText, msg.body.spoken_breaks) : { parts: [shownText], cuts: 0 };
                if (split.parts.length <= 1) {
                  return (
                    <Markdown
                      text={shownText}
                      mine={mine}
                      chips={msg.status === 'done'}
                      fromAgentId={msg.senderKind === 'agent' ? (msg.senderId ?? undefined) : undefined}
                    />
                  );
                }
                return split.parts.map((part, idx) => (
                  <div key={idx}>
                    {idx > 0 && (
                      <div
                        className={styles.turnBreak}
                        title={
                          /**
                           * ★ v1.2：hover 说明按三种情况分开（老消息 / 工具没执行 / 调了工具）。
                           *   不写死一句「上一段和这一段之间，它调用了工具」—— 老消息和「没调成」时是假话。
                           */
                          msg.body.tools_after_segment?.[idx - 1] === undefined
                            ? '上一段和这一段之间，它调用了工具'
                            : msg.body.tools_after_segment[idx - 1].length === 0
                              ? '上一段和这一段之间，它想调工具但没调成（本轮额度用尽）'
                              : '上一段和这一段之间，它调用了工具'
                        }
                      >
                        <span className={styles.turnBreakLine} />
                        {/**
                         * ★★ v1.2：间隔线文案带工具名（DESIGN-20261203-v1.2 §3.1）。
                         *   三种值分叉：undefined=老消息→老文案；[]=工具没执行；有值→按次数列名。
                         *   `describeToolBreak` 是纯函数，单测在 accept-spoken-tools 里。
                         */}
                        <span className={styles.turnBreakText}>‹{describeToolBreak(msg.body.tools_after_segment?.[idx - 1])}›</span>
                        <span className={styles.turnBreakLine} />
                      </div>
                    )}
                    <Markdown
                      text={part}
                      mine={mine}
                      chips={msg.status === 'done'}
                      fromAgentId={msg.senderKind === 'agent' ? (msg.senderId ?? undefined) : undefined}
                    />
                  </div>
                ));
              })()}
              {/**
               * ★★ v0.21.5：长回复**只折气泡**，不折数据。
               *   以前服务端把 body.text 换成 300 字残句，于是上下文/摘要/导出/检索全是残的。
               *   现在正文是全文，折叠由这里做 —— 展开就是全文，不用再点开文件。
               */}
              {folded && (
                <div className={styles.trimRow}>
                  <button className={styles.trimToggle} onClick={() => setOpenTrim(true)} title="展开全文">
                    ▾ 展开全文（共 {trimmed!.chars} 字）
                  </button>
                  {trimmed?.filePath && (
                    <button
                      className={styles.miniButton}
                      onClick={() => openPreview(trimmed.filePath, msg.senderKind === 'agent' ? (msg.senderId ?? undefined) : undefined)}
                      title={trimmed.filePath}
                    >
                      打开文件
                    </button>
                  )}
                </div>
              )}
              {openTrim && trimmed && (
                <div className={styles.notice}>全文已展开（{trimmed.chars} 字）· 折叠只是显示，没截断</div>
              )}
            </div>
          )}

          {/* 附件（图片 / 视频 / 文件）：拖拽发图、视频与粘贴图片都落在这里 */}
          <Attachments items={(msg.body.attachments ?? []) as Attachment[]} mine={mine} descs={msg.body.imageText ?? []} videoDescs={msg.body.videoText ?? []} msg={msg} />

          {/* 识图描述（DESIGN §22）：描述是异步回来的，晚于气泡本身出现 */}
          <VisionNotes msg={msg} />

          {/* ★ v1.21.0：视频理解状态条（对称 VisionNotes） */}
          <VideoNotes msg={msg} />

          {isInterrupted && <div className={styles.notice}>已中断（服务重启）</div>}
          {isAborted && <div className={styles.notice}>已停止生成</div>}
          {/**
           * ★ v0.15.1：截断必须看得见。
           *   以前「被输出上限掐断」和「正常说完」在界面上完全一样 ——
           *   实测小克那三轮写到一半断了，用户只看到「路径为空」，查了半天。
           */}
          {/**
           * ★ v0.21：识图生效档必须看得见（配置档 ≠ 生效档）。
           *   没有这一行，「用户以为开了 self、其实一半 agent 在看描述」永远查不出来。
           */}
          {msg.body?.vision && (
            <div className={styles.notice}>
              识图：{visionModeLabel(msg.body.vision.effective)}
              {msg.body.vision.effective !== msg.body.vision.mode ? `（配置是${visionModeLabel(msg.body.vision.mode)}）` : ''}
              {msg.body.vision.images ? ` · 带图 ${msg.body.vision.images} 张` : ''}
              {msg.body.vision.dropped?.length ? ` · ${msg.body.vision.dropped.length} 张未带` : ''}
              {msg.body.vision.error ? ` · 被拒（${msg.body.vision.error}）` : ''}
            </div>
          )}
          {msg.body?.truncated && !hiddenNotices[msg.id] && (
            <div className={styles.notice}>
              ⚠ 这轮被输出上限截断（{msg.body.truncated.finish}
              {msg.body.truncated.tokens_out ? ` · ${msg.body.truncated.tokens_out} tokens` : ''}）
              {msg.body.truncated.broke_tool_args ? '，有工具调用的参数断在半截、没有执行' : ''}
              <button
                className={styles.noticeClose}
                onClick={() => hideNotice(msg.id)}
                title="隐藏这条提示（本机，刷新后仍隐藏）"
                aria-label="隐藏这条提示"
              >
                ✕
              </button>
            </div>
          )}
          {msg.body?.bad_args?.length && !hiddenNotices[msg.id] ? (
            <div className={styles.notice}>
              ⚠ {msg.body.bad_args.map((b) => b.name).join('、')} 的参数不是合法 JSON，这次没执行
              <button
                className={styles.noticeClose}
                onClick={() => hideNotice(msg.id)}
                title="隐藏这条提示（本机，刷新后仍隐藏）"
                aria-label="隐藏这条提示"
              >
                ✕
              </button>
            </div>
          ) : null}
          {isError && (() => {
            /**
             * ★★ v0.21.5：**「生成失败」这四个字什么也没说**。
             *
             *   2026-11-24 凌晨那场评审里 6 条 `STREAM terminated`，其中三条已经吐了 155~315 token。
             *   用户看到的却和「一个字都没出来」一模一样 —— 不知道该重跑还是该等，
             *   也不知道重跑会不会白花钱。
             *
             *   现在分三种说清：**断在半路 / 零输出 / 超时**，并且「断在半路」给续写按钮 + 估价。
             */
            const e = msg.body.error;
            /**
             * ★ 判据同服务端 `realProducedText()`：零输出失败时那句「（生成失败：…）」
             *   是服务端写给**人**看的占位，不是模型写的。算进「第 N 字」会让
             *   「一个字都没出来」显示成「断在第 69 字」。两处必须一致。
             *
             * ★★ v0.21.18：**这句已经搬进 `error.note` 了，不再混在 `body.text` 里**。
             *   这里保留两种老形状的剥离（`startsWith` 是老单跳占位，
             *   段尾剥离是 v0.21.17 合并后的脏数据），新数据两个都命中不了、天然干净。
             */
            const raw = String(text ?? '');
            const legacyPlaceholder = raw.startsWith('（生成失败：') ? '' : raw;
            const tailIdx = legacyPlaceholder.lastIndexOf('\n\n（生成失败：');
            const clean = (tailIdx > 0 ? legacyPlaceholder.slice(0, tailIdx) : legacyPlaceholder).trim();
            const done = clean.length;
            const partial = e ? !!e.partial || done > 0 : done > 0;
            const isTimeout = e?.code === 'TIMEOUT';
            const isDailyBudgetErr =
              (e?.code === 'DAILY_BUDGET_EXCEEDED' || e?.code === 'PROVIDER_DAILY_BUDGET_EXCEEDED') &&
              typeof e.retryAfterMidnightSec === 'number';
            const resetHint = (() => {
              if (!isDailyBudgetErr || typeof e?.retryAfterMidnightSec !== 'number') return '';
              const totalMin = Math.max(1, Math.ceil(e.retryAfterMidnightSec / 60));
              const h = Math.floor(totalMin / 60);
              const m = totalMin % 60;
              if (h > 0 && m > 0) return `约 ${h} 小时 ${m} 分钟后重置`;
              if (h > 0) return `约 ${h} 小时后重置`;
              return `约 ${m} 分钟后重置`;
            })();
            const est = partial ? estimateContinueTokens({ text: clean, tokensIn: msg.usage?.tokens_in ?? null }) : 0;
            return (
              <div className={styles.errorBox}>
                <span className={styles.errorTitle}>
                  {partial
                    ? `⚠ 上游在第 ${done} 字后断开${e?.code ? `（${e.code}）` : ''}`
                    : isTimeout
                      ? '⚠ 这一轮等到超时，一个字都没出来'
                      : `⚠ 这一轮一个字都没出来${e?.code ? `（${e.code}）` : ''}`}
                </span>
                {e?.message && (
                  <span className={styles.errorDetail} title={e.detail ?? ''}>
                    {e.message}
                  </span>
                )}
                {resetHint && <span className={styles.errorDetail}>日预算限制：{resetHint}</span>}
                <span className={styles.errorActions}>
                  {partial && (
                    <button
                      className={styles.miniButton}
                      onClick={() => void continueMessage(msg.id)}
                      title={`让 ${agent?.name ?? '它'} 从断点接着写（不重复已说的内容）`}
                    >
                      续写 · {formatTokenEstimate(est)}
                    </button>
                  )}
                  <button className={styles.miniButton} onClick={() => void retry(msg.id)} title="从头重跑这一条（会再花一遍输入的钱）">
                    重试
                  </button>
                </span>
              </div>
            );
          })()}

          <div className={styles.footer}>
            {msg.status === 'streaming' && (
              <button className={styles.stopButton} onClick={() => void stop(msg.id)}>
                停止生成
              </button>
            )}
            <MessageTimeText msg={msg} />
            {mine && <span className={styles.ticks}>✓✓</span>}
            {!isWaiting && (
              <button
                type="button"
                className={styles.touchMore}
                aria-label="更多操作"
                title="更多操作"
                onPointerDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const sel = resolveBubbleSelection(selectedTextIn(bubbleRef.current), selectionSnapRef.current, Date.now());
                  selectionSnapRef.current = null;
                  clearSelectionIn(bubbleRef.current);
                  openMenuAt(rect.left, rect.bottom, sel, true);
                }}
              >
                ⋯
              </button>
            )}
          </div>
        </div>

        {/* 双击/悬停出来的操作条（DESIGN §10.3）—— ★ 与右键菜单共用同一份动作表 */}
        {(hover || actions) && !isWaiting && (
          <div className={styles.actions}>
            {/**
             * ★★ v0.21.12 铁律①：**菜单可以是入口之一，不能是唯一入口**。
             *
             *   这一段把「复制选中内容 / 就选中提问 / 复制为 Markdown」同时挂到悬停条上 ——
             *   只在右键里的话，触屏用户和不知道能右键的人永远发现不了。
             *   ★ 文案与可用性都取 `messageActions()` 的结果，这里**不另写一份判断**
             *     （否则菜单和悬停条迟早说不一样的话）。
             */}
            {(() => {
              const sel = selectedTextIn(bubbleRef.current);
              const acts = messageActions(msg as never, {
                hasSelection: !!sel.trim(),
                selectionText: sel,
                mine,
                pending: isWaiting,
                text,
              });
              const pick = (id: string) => acts.find((a) => a.id === id);
              const selA = pick('copy-selection');
              const askA = pick('ask-selection');
              const mdA = pick('copy-markdown');
              return (
                <>
                  {selA && (
                    <button className={styles.actionBtn} title={selA.hint} onClick={() => void runAction('copy-selection', sel)}>
                      {selA.label}
                    </button>
                  )}
                  {askA && (
                    <button className={styles.actionBtn} title={askA.hint} onClick={() => void runAction('ask-selection', sel)}>
                      {askA.label}
                    </button>
                  )}
                  {mdA && (
                    <button className={styles.actionBtn} disabled={mdA.disabled} title={mdA.hint} onClick={() => void runAction('copy-markdown', sel)}>
                      {mdA.label}
                    </button>
                  )}
                </>
              );
            })()}
            {canQuote && (
              <button
                className={styles.actionBtn}
                onClick={() => setReplyTo(isReplying ? null : msg.id)}
                title={isReplying ? '取消引用' : '引用这条回复'}
              >
                {isReplying ? '取消引用' : '引用'}
              </button>
            )}
            {msg.body.why && (
              <button className={styles.actionBtn} onClick={() => setOpenWhy((v) => !v)} title="这轮注入了哪些记忆">
                {openWhy ? '收起为什么' : '为什么这么说'}
              </button>
            )}
            {/* 分叉（DESIGN §5.2）：从这条岔出另一条时间线，源头不动 */}
            <button
              className={styles.actionBtn}
              title="从这条消息分叉出一个新会话（源会话不归档）"
              onClick={() => {
                const r = useStore.getState().fork(msg.id);
                void r.then((x) => {
                  if (x.ok) window.alert(`已分叉出新会话：${x.title ?? ''}\n\n源会话还在（切回去能看到），这一条是另一条时间线。`);
                  else window.alert(`分叉失败：${x.error ?? '未知原因'}`);
                });
              }}
            >
              分叉
            </button>
            {/**
             * ★ v0.21.4：以前这里是**两个分支各一个「撤回」按钮**（一样的 onClick），
             *   点下去只发请求、不看回执，所以「点了没反应」。
             *   现在一个按钮、点了就地变「（已撤回）」；失败（超过 2 分钟 / 已经撤回过）由 store 弹错误条。
             */}
            <button
              className={styles.actionBtn}
              title={mine ? '撤回这条（自己发的 2 分钟内）' : '撤回这条 agent 消息'}
              onClick={() => void recall(msg.id)}
            >
              撤回
            </button>
            <span className={styles.usageInline}>{usageLine(msg.usage, msg.body.tier)}</span>
          </div>
        )}

        {openWhy && msg.body.why && <WhyPanel why={msg.body.why} />}
      </div>
      {mine && <Avatar size={28} isUser name={me.name} blob={me.avatar ?? null} />}

      {/**
       * ★★ v0.21.12：右键菜单本体；v0.21.13 抽成共用组件 `ContextMenu`（气泡与左栏共用）。
       *
       *   定位夹（右下翻转）、`createPortal`、挂载只聚焦一次、键盘 ↑↓/Enter/Esc、
       *   关闭后焦点归还 —— 都在组件里，别在这儿又写一遍。
       */}
      {menu && (() => {
        const preview = formatSelectionPreview(menu.selection);
        return (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={menu.acts}
            ariaLabel="消息操作"
            sheet={menu.sheet}
            headerText={menu.sheet && preview ? `已选：“${preview}”` : undefined}
            onPick={(id) => void runAction(id as never, menu.selection)}
            onClose={() => setMenu(null)}
          />
        );
      })()}
    </div>
  );
}
