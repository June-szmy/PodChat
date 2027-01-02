// 输入区：多行、自动增高、可拖拽调整高度、@ 补全、发送按钮（DESIGN §10.3）
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StickerPicker } from './StickerPicker.tsx';

import { api } from '../lib/api.ts';
import { filesFromClipboard } from '../lib/image.ts';
import { extractVideoMetaAndFrames } from '../lib/videoExtract.ts';
import {
  GIF_PREPARE_TIMEOUT_MS,
  MAX_GIF_SHEET_TARGET_BYTES,
  prepareGifKeyframes,
} from '../lib/gifExtract.ts';
import { useStore } from '../lib/store.ts';
import { clearDraft, loadDraft, saveDraft } from '../lib/draft.ts';
import {
  blockedSendReasonText,
  newestActiveId,
  resolveSendSessionId,
  writeTargetLabel,
} from '../lib/sendtarget.ts';
import { enterAction, isCoarsePointer } from '../lib/enterkey.ts';
import type { Attachment, VideoKeyframe } from '../lib/types.ts';
import styles from './Composer.module.css';

interface PendingVideoTask {
  id: string;
  name: string;
  size: number;
  progress: number;
  durationSec?: number;
  posterUrl?: string;
  frameCount?: number;
  extractDone: boolean;
  extractWarning?: string;
  abortCtrl: AbortController;
}

function isVideoFile(f: File): boolean {
  if (f.type && f.type.startsWith('video/')) return true;
  return /\.(mp4|mov|webm)$/i.test(f.name);
}

function formatDuration(sec?: number): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 输入框高度：自动增高，也可手动拖拽覆盖（存 localStorage） */
const MIN_H = 68;
const DRAG_KEY = 'podchat.composerHeight';
/** 「放共享区」的勾选状态也记住（v0.14.5） */
const SHARE_KEY = 'podchat.shareToShared';
/** 单条消息最多带几个附件（v1.22.3 放宽至 20） */
const MAX_ATTACH = 20;

function maxH(): number {
  // 最多占窗口 55%，再多就没法看对话了
  return Math.max(MIN_H, Math.min(Math.floor(window.innerHeight * 0.55), 560));
}

export function Composer() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const agents = useStore((s) => s.agents);
  const me = useStore((s) => s.me);
  const send = useStore((s) => s.send);
  const replyTo = useStore((s) => s.replyTo);
  const setReplyTo = useStore((s) => s.setReplyTo);
  const messages = useStore((s) => s.messages);
  /** ★ v0.18.1：工作区抽屉里点「插入」——把路径塞进输入框 */
  const composerInject = useStore((s) => s.composerInject);
  const sessions = useStore((s) => s.sessions);
  const sessionFilter = useStore((s) => s.sessionFilter);
  const setSessionFilter = useStore((s) => s.setSessionFilter);
  const anchorHint = useStore((s) => s.anchorHint);
  const clearAnchorHint = useStore((s) => s.clearAnchorHint);
  const videoExtract = useStore((s) => s.videoExtract);
  const newestId = useMemo(() => newestActiveId(sessions), [sessions]);
  const sendTarget = useMemo(() => resolveSendSessionId(sessionFilter, sessions), [sessionFilter, sessions]);
  const explicitSessionId = sendTarget.kind === 'explicit' ? sendTarget.sessionId : null;
  const isNonNewestExplicit = Boolean(explicitSessionId && newestId && explicitSessionId !== newestId);
  const currentSessionLabel = isNonNewestExplicit && explicitSessionId
    ? writeTargetLabel({ sessionId: explicitSessionId, title: sessions.find((s) => s.id === explicitSessionId)?.title })
    : '';

  const [text, setText] = useState('');
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionIndex, setMentionIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [hint, setHint] = useState('');
  /** 待发送的附件（拖进来 / 粘贴 / 选文件）——发送成功后清空 */
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  /** ★ v1.21.0：正在上传/抽帧中的视频任务 */
  const [pendingVideos, setPendingVideos] = useState<PendingVideoTask[]>([]);
  const pendingVideosRef = useRef<PendingVideoTask[]>([]);
  pendingVideosRef.current = pendingVideos;
  const [uploading, setUploading] = useState(0);
  const [uploadErr, setUploadErr] = useState('');
  /** 发送后的一句话反馈（「已放进共享区 N 个文件」）——和提示条分开，别被正文变化冲掉 */
  const [notice, setNotice] = useState('');
  /**
   * 「放共享区」：勾了之后**发送时**才公开（v0.14.5 §29.11）。
   * ★ 挂在发送时而不是选中时：附件从待发区删掉就不该有公开副本；
   *   而且上传是「发给这个群」，公开是另一个动作（F-09）。
   */
  const [shareToShared, setShareToShared] = useState<boolean>(() => localStorage.getItem(SHARE_KEY) === '1');
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 拖过的高度 = 输入框的「地板」，不是天花板；内容变多还能继续往上长 */
  const [dragHeight, setDragHeight] = useState<number>(() => {
    const v = Number(localStorage.getItem(DRAG_KEY) || 0);
    return v >= MIN_H ? v : MIN_H;
  });
  const taRef = useRef<HTMLTextAreaElement>(null);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);
  /**
   * ★★ v0.22.2：表情「插进输入框」的光标状态。
   *
   *   受控 textarea 在 re-render 之后选区会丢，所以不能用 `requestAnimationFrame`
   *   去赌 commit 时机（评审小克/小嘎都点了）。这里维护一个**逻辑光标** `caretRef`：
   *     · 每次插入后 `+= 插入长度`；
   *     · 用户自己打字（onChange）就作废，回到真实选区；
   *     · 插完在 `useLayoutEffect` 里一次性 `setSelectionRange` + `focus`。
   *   这样连点两张也插得对位置。
   *
   *   ★ 中文输入法组字中（composition）**不能改受控值** —— 会把没上屏的拼音吞掉；
   *     这种情况先排队，`compositionend` 之后再插。
   */
  const caretRef = useRef<{ pos: number } | null>(null);
  const composingRef = useRef(false);
  const [caretTick, setCaretTick] = useState(0);
  const [pendingInsert, setPendingInsert] = useState<string | null>(null);

  const members = useMemo(() => {
    if (!chat) return [];
    return chat.members.map((id) => agents.find((a) => a.id === id)).filter((a): a is NonNullable<typeof a> => !!a);
  }, [chat, agents]);

  /**
   * ★ v0.18.1：抽屉「插入」→ 追加到输入框末尾（不覆盖正在打的字）。
   *   用 `n` 计数当触发点：同一段文字连点两次也要各插一次。
   */
  useEffect(() => {
    if (!composerInject) return;
    setText((t) => {
      const base = t.trimEnd();
      return `${base}${base ? ' ' : ''}${composerInject.text}`;
    });
    requestAnimationFrame(() => taRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerInject?.n]);

  /**
   * @ 弹窗里的「所有人」选项（v0.14.6）。
   * ★ 只在群聊出现；插进去的是 `@all` —— 后端 `parseMentions` 早就支持它，
   *   只是 UI 从来没给过入口（用户得手打）。
   * ★ 放在列表**末尾**：默认高亮还是第一个人，`@` 打完直接回车不会手滑 @all。
   */
  const ALL_ID = '__all__';
  const allMention = useMemo(() => ({ id: ALL_ID, name: '所有人', handle: 'all' }), []);

  const candidates = useMemo(() => {
    const q = mentionQuery.toLowerCase().trim();
    const list = members
      .filter((a) => !q || (a.handle ?? '').toLowerCase().includes(q) || a.name.includes(q))
      .map((a) => ({ id: a.id, name: a.name, handle: a.handle as string | null }));
    if (chat?.kind === 'group' && (!q || 'all'.includes(q) || '所有人'.includes(mentionQuery.trim()))) {
      return [...list, allMention];
    }
    return list;
  }, [members, mentionQuery, chat?.kind, allMention]);

  /**
   * 自动增高：先归零再读 scrollHeight，否则只会越涨越高。
   * ★ 拖过的高度当地板用（min），上限才是 maxH()——所以拖大之后内容更多仍会继续长。
   */
  const autoGrow = useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight, dragHeight, MIN_H), maxH());
    el.style.height = `${next}px`;
  }, [dragHeight]);

  useEffect(() => {
    autoGrow();
  }, [text, autoGrow]);

  useEffect(() => {
    // 窗口缩放时重算上限
    const onResize = () => autoGrow();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [autoGrow]);

  /**
   * ★★ v0.21.6：**切会话不再清空输入，草稿按会话各存各的**（学 QQ）。
   *
   *   原来这里明写着 `// 切会话时清空输入` —— 一个没人说得清为什么的默认值，
   *   而它丢的是用户**正在写的东西**，是这套 UI 里最贵的可丢内容。
   *
   *   口径（`lib/draft.ts` 是唯一实现，验收直接 import 跑）：
   *     · 文字 + 引用存 `localStorage['podchat.draft.<chatId>']`，刷新也还在
   *     · **附件不存**（blob 在服务端，但重建预览要多一轮请求、列表会越攒越大）
   *     · 发送成功才清；发送失败必须保留（写了一大段因为 413 丢光，那是最糟的）
   *
   *   ★ 切走时**立刻写**（不能只靠输入防抖）：切会话那一刻最后一个字可能还没进防抖窗口。
   */
  /**
   * ★ v1.9.0：初值给 null，**不是** activeChatId。
   *   以前初值 = activeChatId，首挂时 `prev === activeChatId` 直接 return，跳过下面的 `loadDraft`；
   *   紧接着 300ms 防抖把空草稿落盘（`removeItem`），刷新前打的字被静默删掉。
   *   只影响 boot 自动选中的那个会话（手动切换时 id 变化会正常走 load）。
   */
  const prevChatRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevChatRef.current;
    if (prev === activeChatId) return;
    // ① 走之前把上一份草稿落盘（用当前 state 的真实值）
    if (prev) saveDraft(prev, { text, replyTo: useStore.getState().replyTo });
    // ② 到新会话：把它自己的草稿捞回来
    const d = loadDraft(activeChatId);
    setText(d?.text ?? '');
    setAttachments([]); // 附件跨会话不带（见上）
    for (const v of pendingVideosRef.current) {
      v.abortCtrl.abort();
      if (v.posterUrl) URL.revokeObjectURL(v.posterUrl);
    }
    setPendingVideos([]);
    setReplyTo(d?.replyTo ?? null);
    setHint('');
    setUploadErr('');
    setNotice('');
    prevChatRef.current = activeChatId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId]);

  /** 打字时防抖落盘（300ms）：不防抖的话每敲一个键一次 localStorage 写 */
  useEffect(() => {
    if (!activeChatId) return;
    const t = setTimeout(() => saveDraft(activeChatId, { text, replyTo }), 300);
    return () => clearTimeout(t);
  }, [text, replyTo, activeChatId]);

  /** 关页面前再落一次（防抖窗口里切走/关掉时补上） */
  useEffect(() => {
    const flush = () => {
      if (activeChatId) saveDraft(activeChatId, { text, replyTo });
    };
    window.addEventListener('beforeunload', flush);
    return () => window.removeEventListener('beforeunload', flush);
  }, [text, replyTo, activeChatId]);

  /** 组件卸载时中止未完成的视频上传并释放本地封面 URL */
  useEffect(() => {
    return () => {
      for (const v of pendingVideosRef.current) {
        v.abortCtrl.abort();
        if (v.posterUrl) URL.revokeObjectURL(v.posterUrl);
      }
    };
  }, []);

  // ---------------------------------------------------------------- 附件（拖拽 / 粘贴 / 选文件）
  const cancelPendingVideo = useCallback((taskId: string) => {
    setPendingVideos((list) => {
      const target = list.find((v) => v.id === taskId);
      if (target) {
        target.abortCtrl.abort();
        if (target.posterUrl) URL.revokeObjectURL(target.posterUrl);
      }
      return list.filter((v) => v.id !== taskId);
    });
  }, []);

  /**
   * 上传一批文件。
   * ★ 只上传、不发送：用户可能还要补一句话，所以先进「待发送区」，点发送才一起走。
   * ★ 单文件失败不整批失败：一张太大不该把别的图也废掉。
   */
  const addFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    if (sendTarget.kind === 'blocked') {
      setUploadErr(blockedSendReasonText(sendTarget.reason));
      return;
    }
    const room = MAX_ATTACH - attachments.length - pendingVideosRef.current.length;
    if (room <= 0) {
      setUploadErr(`最多带 ${MAX_ATTACH} 个附件`);
      return;
    }
    const take = files.slice(0, room);
    setUploadErr('');

    const normalFiles: File[] = [];
    const videoFiles: File[] = [];
    for (const f of take) {
      if (isVideoFile(f)) videoFiles.push(f);
      else normalFiles.push(f);
    }

    const normalJob = (async () => {
      if (!normalFiles.length) return;
      setUploading((n) => n + normalFiles.length);
      const added: Attachment[] = [];
      for (const f of normalFiles) {
        try {
          const up = await api.upload(f, f.name);
          const att: Attachment = { blob: up.blob, name: up.name, mime: up.mime, size: up.size, image: up.image };
          if (up.mime === 'image/gif') {
            try {
              const chatId = activeChatId ?? useStore.getState().activeChatId ?? undefined;
              const maxFrames = useStore.getState().gifExtract.maxFrames;
              const gifMeta = await prepareGifKeyframes(f, {
                maxFrames,
                sheetTargetBytes: MAX_GIF_SHEET_TARGET_BYTES,
                timeoutMs: GIF_PREPARE_TIMEOUT_MS,
                uploadSheet: async (sheet, pageIdx, signal): Promise<VideoKeyframe | null> => {
                  if (signal.aborted) return null;
                  const ext = sheet.mime === 'image/jpeg' ? 'jpg' : 'webp';
                  const kfUp = await api.upload(sheet.blob, `${f.name}.sheet${pageIdx}.${ext}`, {
                    kind: 'gif_keyframe',
                    chatId,
                    signal,
                  });
                  return {
                    blob: kfUp.blob,
                    tsSec: sheet.tsSec,
                    tsEndSec: sheet.tsEndSec,
                    gridRows: sheet.gridRows,
                    gridCols: sheet.gridCols,
                    gridFrames: sheet.gridFrames,
                    mime: sheet.mime,
                    size: sheet.size,
                  };
                },
              });
              if (gifMeta.keyframes.length > 0) {
                att.keyframes = gifMeta.keyframes;
                if (gifMeta.durationSec !== undefined) att.durationSec = gifMeta.durationSec;
                if (gifMeta.width !== undefined) att.width = gifMeta.width;
                if (gifMeta.height !== undefined) att.height = gifMeta.height;
              }
            } catch {
              /* 动态 GIF 抽帧/上传失败静默退回单图，绝不弹 uploadErr */
            }
          }
          added.push(att);
        } catch (e) {
          setUploadErr(`${f.name}：${(e as Error).message}`);
        } finally {
          setUploading((n) => Math.max(0, n - 1));
        }
      }
      if (added.length) setAttachments((a) => [...a, ...added].slice(0, MAX_ATTACH));
    })();

    const videoJobs = videoFiles.map(async (f) => {
      const taskId = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const abortCtrl = new AbortController();
      let localPosterUrl: string | undefined;

      setPendingVideos((list) => [
        ...list,
        {
          id: taskId,
          name: f.name,
          size: f.size,
          progress: 0,
          extractDone: false,
          abortCtrl,
        },
      ]);

      try {
        const extractPromise = extractVideoMetaAndFrames(f, {
          keyframeCount: videoExtract.keyframeCount,
          keyframeMaxBytes: videoExtract.keyframeMaxBytes,
        }).then((res) => {
          if (abortCtrl.signal.aborted) return res;
          if (res.posterBlob) {
            localPosterUrl = URL.createObjectURL(res.posterBlob);
          }
          setPendingVideos((list) =>
            list.map((v) =>
              v.id === taskId
                ? {
                    ...v,
                    durationSec: res.durationSec,
                    posterUrl: localPosterUrl ?? v.posterUrl,
                    frameCount: res.keyframes.length,
                    extractDone: true,
                    extractWarning: res.extractWarning,
                  }
                : v,
            ),
          );
          return res;
        });

        const uploadPromise = api.uploadVideo(
          f,
          (pct) => {
            if (abortCtrl.signal.aborted) return;
            setPendingVideos((list) => list.map((v) => (v.id === taskId ? { ...v, progress: pct } : v)));
          },
          abortCtrl.signal,
        );

        const [up, meta] = await Promise.all([uploadPromise, extractPromise]);
        if (abortCtrl.signal.aborted) return;

        // 抽出的封面与关键帧走既有 api.upload，并发上限 3
        let posterBlobHash: string | undefined;
        if (meta.posterBlob && !abortCtrl.signal.aborted) {
          try {
            const pExt = meta.posterBlob.type === 'image/jpeg' ? 'jpg' : 'webp';
            const pUp = await api.upload(meta.posterBlob, `${f.name}.poster.${pExt}`);
            posterBlobHash = pUp.blob;
          } catch {
            /* 封面上传失败不阻断视频发送 */
          }
        }

        const uploadedFramesRaw = await mapLimit(meta.keyframes, 3, async (kf, idx): Promise<VideoKeyframe | null> => {
          if (abortCtrl.signal.aborted) return null;
          try {
            const ext = kf.mime === 'image/jpeg' ? 'jpg' : 'webp';
            const kfUp = await api.upload(kf.blob, `${f.name}.kf${idx}.${ext}`);
            return { blob: kfUp.blob, tsSec: kf.tsSec, mime: kfUp.mime || kf.mime, size: kfUp.size || kf.size };
          } catch {
            return null;
          }
        });
        if (abortCtrl.signal.aborted) return;

        const keyframes = uploadedFramesRaw.filter((x): x is VideoKeyframe => x !== null);
        const att: Attachment = {
          blob: up.blob,
          name: up.name,
          mime: up.mime,
          size: up.size,
          video: true,
          ...(meta.durationSec !== undefined ? { durationSec: meta.durationSec } : {}),
          ...(meta.width !== undefined ? { width: meta.width } : {}),
          ...(meta.height !== undefined ? { height: meta.height } : {}),
          ...(meta.hasAudio !== undefined ? { hasAudio: meta.hasAudio } : {}),
          ...(posterBlobHash ? { posterBlob: posterBlobHash } : {}),
          keyframes,
        };
        setAttachments((a) => [...a, att].slice(0, MAX_ATTACH));
      } catch (e) {
        if ((e as Error)?.name !== 'AbortError' && !abortCtrl.signal.aborted) {
          setUploadErr(`${f.name}：${(e as Error).message}`);
        }
      } finally {
        if (localPosterUrl) URL.revokeObjectURL(localPosterUrl);
        setPendingVideos((list) => list.filter((v) => v.id !== taskId));
      }
    });

    await Promise.all([normalJob, ...videoJobs]);
  }, [attachments.length, sendTarget, videoExtract, activeChatId]);

  /** 拖拽：整个窗口都能接，不只是输入框 —— 拖图进来时人会随手往屏幕中间扔 */
  useEffect(() => {
    const isFileDrag = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      setDragOver(true);
    };
    const onLeave = (e: DragEvent) => {
      // 只有真的离开窗口才收起遮罩（在元素间移动也会触发 dragleave）
      if (e.relatedTarget === null) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      setDragOver(false);
      void addFiles(Array.from(e.dataTransfer?.files ?? []));
    };
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles]);

  /** 粘贴图片：只吃「文件型」粘贴，纯文本照常粘到 textarea */
  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = filesFromClipboard(e.nativeEvent);
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  /** 拖拽调整高度：往上拖变大 */
  function startDrag(e: React.MouseEvent) {
    e.preventDefault();
    const el = taRef.current;
    if (!el) return;
    dragRef.current = { startY: e.clientY, startH: el.offsetHeight };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'ns-resize';

    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const next = Math.min(Math.max(d.startH + (d.startY - ev.clientY), MIN_H), maxH());
      el.style.height = `${next}px`;
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      const final = taRef.current?.offsetHeight ?? MIN_H;
      setDragHeight(final);
      localStorage.setItem(DRAG_KEY, String(final));
      dragRef.current = null;
      // 拖完之后按新地板重算一次（内容更少时会缩回来）
      requestAnimationFrame(autoGrow);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /** 双击分隔条 = 恢复默认高度 */
  function resetHeight() {
    localStorage.removeItem(DRAG_KEY);
    setDragHeight(MIN_H);
    const el = taRef.current;
    if (el) el.style.height = 'auto';
    requestAnimationFrame(autoGrow);
  }

  // 提示：本轮会叫到谁（group 才需要）；目标段 blocked 时不发预览请求直接提示
  useEffect(() => {
    let cancelled = false;
    if (sendTarget.kind === 'blocked') {
      setHint(`⚠ ${blockedSendReasonText(sendTarget.reason)}`);
      return;
    }
    if (!activeChatId || !chat || chat.kind !== 'group' || !text.trim()) {
      setHint('');
      return;
    }
    const timer = setTimeout(() => {
      api
        .previewRound(activeChatId, text, undefined, explicitSessionId ?? undefined)
        .then((r) => {
          if (cancelled) return;
          if (r.sessionError) {
            setHint(
              r.sessionError === 'session_archived'
                ? `⚠ ${blockedSendReasonText('archived')}`
                : `⚠ ${blockedSendReasonText('missing')}`,
            );
            return;
          }
          /**
           * ★ v0.12：刹车开着时，预览要说**真话**。
           *
           *   服务端这时回 `safe_mode: true` / `estCalls: 0`，所以先说「没人会回」，
           *   不要往下拼「会叫到 xx · 最多 12 次调用」—— 那是**没按刹车时的**答案。
           */
          if (r.safe_mode) {
            setHint('🛑 刹车已启用：这条会存下来，但没有 agent 会回复');
            return;
          }
          /**
           * ★ v0.10.1：**显示上界，不显示首轮人数**。
           *
           *   老实现显示 `r.estCalls`（= 首轮几个人），5 人群 pool_size=2 时是「2 次调用」，
           *   真实上界可以到 32 次（接龙 × 门控 × 工具回灌）。差一个数量级的那一侧是低估，
           *   而低估会让用户账单失控 —— 千问第五轮评审这句话我认。
           *
           *   现在：上界 + 拆解（子轮 × 每人调用），宁可高估被吐槽。
           */
          const upper = r.estCallsUpper ?? r.estCalls;
          const parts: string[] = [];
          if (r.speakers.length > 0) parts.push(`会叫到 ${r.speakers.map((s) => s.name).join('、')}`);
          else parts.push('这轮没人被 @ 也不会抽人');
          parts.push(`最多 ${upper} 次调用`);
          if (r.estSubRounds && r.perSpeakerCalls) parts.push(`${r.estSubRounds} 子轮 × 每人 ${r.perSpeakerCalls} 次`);

          // ★ @ 的四类边界都要在发之前就说出来，别等发完了才弹系统提示
          const bad = r.invalidMentions ?? [];
          if (bad.length > 0) {
            const notM = bad.filter((b) => b.reason === 'not_member').map((b) => `@${b.token}`);
            const dis = bad.filter((b) => b.reason === 'disabled').map((b) => `@${b.token}`);
            if (notM.length) parts.push(`⚠ ${notM.join('、')} 不在本群`);
            if (dis.length) parts.push(`⚠ ${dis.join('、')} 已禁用`);
          }
          if ((r.truncated ?? []).length > 0) parts.push(`⚠ 超过上限，${(r.truncated ?? []).map((t) => t.name).join('、')} 叫不到`);
          if (r.mentionAll) parts.push('（@all）');

          setHint(parts.join(' · '));
        })
        .catch(() => setHint(''));
    }, 320);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text, activeChatId, chat, sendTarget, explicitSessionId]);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => Math.min(i + 1, candidates.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && candidates.length)) {
        e.preventDefault();
        // ★ 列表会随输入变短，index 可能越界（v0.14.6：多了「所有人」这一项后更容易碰到）
        const pick = candidates[mentionIndex] ?? candidates[0];
        if (pick) insertMention(pick);
        return;
      }
      if (e.key === 'Escape') {
        setMentionOpen(false);
        return;
      }
    }
    /**
     * ★★ v0.23.1：Enter 归 `enterAction()` 判（纯函数，见 `lib/enterkey.ts`）。
     *
     *   以前是 `Enter && !shiftKey && !ctrlKey → 发送`，手机上没有 Shift，
     *   于是「Enter 只能发送」，用户根本没法换行（六月 2026-11-30 实测）。
     *   现在：触屏 = Enter 换行、Ctrl/Cmd+Enter 发送；桌面维持 Enter 发送、Shift+Enter 换行。
     *
     *   ★ 组字态要一起判：中文输入法按 Enter 选词时不能发送，
     *     而且 Safari 的 `compositionend` 先于 keydown，光看 `isComposing` 会漏，
     *     所以再把 `keyCode === 229` 算进去。
     */
    const action = enterAction({
      key: e.key,
      shift: e.shiftKey,
      ctrl: e.ctrlKey,
      meta: e.metaKey,
      composing: e.nativeEvent.isComposing || e.keyCode === 229,
    });
    if (action === 'send') {
      e.preventDefault();
      void doSend();
    }
  }

  function insertMention(agent: { handle: string | null; name: string }) {
    const handle = agent.handle ?? agent.name;
    const el = taRef.current;
    if (!el) return;
    const pos = el.selectionStart;
    const before = text.slice(0, pos);
    const at = before.lastIndexOf('@');
    const next = `${before.slice(0, at)}@${handle} ${text.slice(pos)}`;
    setText(next);
    setMentionOpen(false);
    setMentionQuery('');
    requestAnimationFrame(() => {
      el.focus();
      const p = at + handle.length + 2;
      el.setSelectionRange(p, p);
    });
  }

  /**
   * ★★ v0.22.2：把一段文字插到**光标处**（表情标签走这条路）。
   *
   *   光标位置的三级来源，顺序不能反：
   *     ① `caretRef`（上一次插入后的逻辑位置 —— 连点两张靠它才对）；
   *     ② textarea 的真实选区（用户点进来的位置）；
   *     ③ 从没聚焦过（selectionStart 为 0）→ **追加到末尾**，绝不插到开头。
   */
  function insertAtCursor(snippet: string): void {
    if (!snippet) return;
    const el = taRef.current;
    const cur = text;
    let start: number;
    if (caretRef.current) start = Math.min(caretRef.current.pos, cur.length);
    else if (el && el.selectionStart > 0) start = el.selectionStart;
    else start = cur.length;
    caretRef.current = { pos: start + snippet.length };
    setText(cur.slice(0, start) + snippet + cur.slice(start));
    setMentionOpen(false);
    setCaretTick((t) => t + 1);
  }

  /** 表情选择器回调：组字中先排队，别把没上屏的拼音冲掉 */
  function insertStickerLabel(label: string): void {
    if (!label) return;
    if (composingRef.current) {
      setPendingInsert(label);
      return;
    }
    insertAtCursor(label);
  }

  /**
   * 插完把光标放回去。
   * ★ 必须是 `useLayoutEffect`（commit 之后、浏览器绘制之前），不能是 rAF ——
   *   受控组件下 rAF 不保证跑在 commit 之后，选区会被下一次渲染冲掉（评审点的）。
   */
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el || !caretRef.current) return;
    el.focus();
    const p = Math.min(caretRef.current.pos, el.value.length);
    el.setSelectionRange(p, p);
  }, [caretTick]);

  function onChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const v = e.target.value;
    setText(v);
    // ★ v0.22.2：用户手动改了正文 → 之前的「逻辑光标」作废，回到真实选区
    caretRef.current = null;
    const pos = e.target.selectionStart;
    const before = v.slice(0, pos);
    const at = before.lastIndexOf('@');
    if (at >= 0 && !/\s/.test(before.slice(at + 1))) {
      setMentionOpen(true);
      setMentionQuery(before.slice(at + 1));
      setMentionIndex(0);
    } else {
      setMentionOpen(false);
    }
  }

  async function doSend() {
    const v = text.trim();
    if ((!v && attachments.length === 0) || sending || uploading > 0 || pendingVideos.length > 0) return;
    if (sendTarget.kind === 'blocked') {
      useStore.getState().setError(blockedSendReasonText(sendTarget.reason));
      if (activeChatId) void useStore.getState().refreshSessionsAndReconcile(activeChatId);
      return;
    }
    setSending(true);
    /**
     * ★★ v0.21.6：**先别清输入框**。
     *
     *   以前是「一进来就 setText('')」，于是发送失败（413 太大 / 网络断 / 服务端 500）
     *   时用户写的那一大段直接没了 —— 而失败恰恰是最需要它还在的时候。
     *   现在：先留着，`send()` 成功回来才清；失败就原地保留，让人能改一改重发。
     *
     *   ★ `send()` 当前是「失败只设 error、不抛」的语义，所以它不会给回执；
     *     这里用「发完之后 store 里有没有报新错」来判断成没成 —— 见下面的 errorAt 快照。
     */
    setNotice('');
    const sendingAtt = attachments;
    const errSnapshot = useStore.getState().errorAt;
    try {
      // ★ 只有附件没有文字也允许发（QQ 就这样），正文留空
      await send(v || ' ', { ...(sendingAtt.length ? { attachments: sendingAtt } : {}) });
      const failed = useStore.getState().errorAt !== errSnapshot;
      if (!failed) {
        // 真的发出去了：清空 + 清草稿（这一步才是「草稿没了」的正确时机）
        setText('');
        setAttachments([]);
        setReplyTo(null);
        clearDraft(activeChatId);
        if (shareToShared && sendingAtt.length > 0) await publishToShared(sendingAtt);
      }
    } finally {
      setSending(false);
      taRef.current?.focus();
    }
  }

  /**
   * 发送成功后把附件公开到共享区。
   * ★ 顺序：先发消息、后公开。发送失败就不该留下公开副本。
   * ★ 单个失败不挡其余的、也不影响已经发出去的消息 —— 只在下面报一句。
   */
  async function publishToShared(list: Attachment[]) {
    let done = 0;
    const errs: string[] = [];
    for (const a of list) {
      try {
        await api.sharedPublish(a.blob, a.name ?? undefined);
        done += 1;
      } catch (e) {
        errs.push(`${a.name ?? a.blob.slice(0, 6)}：${(e as Error).message}`);
      }
    }
    if (done > 0) setNotice(`已放进共享区 ${done} 个文件（agent 现在读得到 shared/）`);
    if (errs.length) setUploadErr(`放共享区失败：${errs.join('；')}`);
  }

  const chars = Array.from(text).length;

  /** 正在引用的那条（composer 顶部那条灰条） */
  const quoting = useMemo(() => {
    if (!replyTo) return null;
    const m = messages.find((x) => x.id === replyTo);
    if (!m) return { name: '', text: '（引用的消息不在了）' };
    const name = m.senderKind === 'user' ? me.name : (agents.find((a) => a.id === m.senderId)?.name ?? '某位');
    return { name, text: m.body.text.slice(0, 60) };
  }, [replyTo, messages, agents]);

  return (
    <div className={styles.wrap} data-composer="1">
      <div className={styles.resizeHandle} onMouseDown={startDrag} onDoubleClick={resetHeight} title="拖动调整输入框高度（双击恢复）" />
      {quoting && (
        <div className={styles.quoteBar}>
          <span className={styles.quoteIcon}>引用</span>
          <span className={styles.quoteWho}>{quoting.name}</span>
          <span className={styles.quotePreview}>{quoting.text}</span>
          <button className={styles.quoteClose} onClick={() => setReplyTo(null)} title="取消引用">
            ×
          </button>
        </div>
      )}
      {isNonNewestExplicit && currentSessionLabel && newestId && (
        <div className={styles.sendTargetBar}>
          <span className={styles.sendTargetLabel}>当前会话段：</span>
          <span className={styles.sendTargetName} title={currentSessionLabel}>
            {currentSessionLabel}
          </span>
          <button
            className={styles.sendTargetClose}
            onClick={() => setSessionFilter(newestId)}
            title="切回最新活跃会话段"
            aria-label="回最新段"
          >
            回最新段
          </button>
        </div>
      )}
      {/*
        ★★ v0.21.16：摘要提示。只在这个段的原文快被摘要吃完时出现一次，
        发完一条 / 点 × 就消失 —— 常驻会让人以为功能坏了。
      */}
      {anchorHint && (
        <div className={styles.anchorHintBar}>
          <span>{anchorHint}</span>
          <button className={styles.anchorHintClose} onClick={clearAnchorHint} title="知道了" aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
      {hint && <div className={styles.hint}>{hint}</div>}
      {mentionOpen && candidates.length > 0 && (
        <div className={styles.mentionList}>
          {candidates.map((a, i) => (
            <button
              key={a.id}
              className={`${styles.mentionItem} ${i === mentionIndex ? styles.mentionActive : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(a);
              }}
            >
              <span className={styles.mentionName}>{a.id === ALL_ID ? '👥 所有人' : a.name}</span>
              <span className={styles.mentionHandle}>@{a.handle}</span>
            </button>
          ))}
        </div>
      )}

      {uploadErr && <div className={styles.uploadErr}>{uploadErr}</div>}
      {notice && <div className={styles.notice}>{notice}</div>}
      {/* 待发送的附件（拖拽发图 / 粘贴图片 / 视频）：发送前能一个个摘掉 */}
      {(attachments.length > 0 || uploading > 0 || pendingVideos.length > 0) && (
        <div className={styles.staged}>
          {attachments.map((a) =>
            a.video ? (
              <div key={a.blob} className={styles.stagedVideoCard} title={a.name}>
                {a.posterBlob ? (
                  <img className={styles.stagedVideoPoster} src={`/api/blobs/${a.posterBlob}`} alt={a.name ?? ''} />
                ) : (
                  <span className={styles.stagedVideoPlaceholder}>🎬</span>
                )}
                <div className={styles.stagedVideoInfo}>
                  <span className={styles.stagedVideoName}>{a.name ?? a.blob.slice(0, 8)}</span>
                  <span className={styles.stagedVideoMeta}>
                    {[formatDuration(a.durationSec), formatFileSize(a.size)].filter(Boolean).join(' · ') || '视频'}
                  </span>
                  <span className={styles.stagedVideoBadge}>
                    {a.keyframes && a.keyframes.length > 0 ? `已抽 ${a.keyframes.length} 帧` : '无预览帧，将原视频上传'}
                  </span>
                </div>
                <button className={styles.stagedRemove} onClick={() => setAttachments((list) => list.filter((x) => x.blob !== a.blob))} title="移除">
                  ×
                </button>
              </div>
            ) : (
              <div key={a.blob} className={styles.stagedItem} title={a.name}>
                {a.image ? (
                  <img className={styles.stagedThumb} src={`/api/blobs/${a.blob}?size=thumb`} alt={a.name ?? ''} />
                ) : (
                  <span className={styles.stagedFile}>📄 {a.name ?? a.blob.slice(0, 6)}</span>
                )}
                <button className={styles.stagedRemove} onClick={() => setAttachments((list) => list.filter((x) => x.blob !== a.blob))} title="移除">
                  ×
                </button>
              </div>
            ),
          )}
          {pendingVideos.map((v) => (
            <div key={v.id} className={styles.stagedVideoCard} title={v.name}>
              {v.posterUrl ? (
                <img className={styles.stagedVideoPoster} src={v.posterUrl} alt={v.name} />
              ) : (
                <span className={styles.stagedVideoPlaceholder}>🎬</span>
              )}
              <div className={styles.stagedVideoInfo}>
                <span className={styles.stagedVideoName}>{v.name}</span>
                <span className={styles.stagedVideoMeta}>
                  {[formatDuration(v.durationSec), formatFileSize(v.size), `${v.progress}%`].filter(Boolean).join(' · ')}
                </span>
                <div className={styles.stagedVideoBar}>
                  <div className={styles.stagedVideoBarFill} style={{ width: `${v.progress}%` }} />
                </div>
                <span className={styles.stagedVideoBadge}>
                  {!v.extractDone
                    ? '抽帧中…'
                    : v.frameCount && v.frameCount > 0
                      ? `已抽 ${v.frameCount} 帧`
                      : '无预览帧，将原视频上传'}
                </span>
              </div>
              <button className={styles.stagedRemove} onClick={() => cancelPendingVideo(v.id)} title="取消上传">
                ×
              </button>
            </div>
          ))}
          {uploading > 0 && <div className={styles.stagedLoading}>上传中 {uploading} 个…</div>}
          {/**
           * ★ v0.22.2（六月）：「附件多了突然不想发了，要一个个点 X」→ 加个一键清空。
           *   ★ N 只算**已挂上**的；上传中的那几张照旧会挂进来，不在这个按钮的语义里。
           */}
          {attachments.length >= 2 && (
            <button className={styles.stagedClear} onClick={() => setAttachments([])} title="清掉已经挂上的附件（上传中的不受影响）">
              清空（{attachments.length}）
            </button>
          )}
        </div>
      )}

      <div className={styles.inputBox}>
        <textarea
          ref={taRef}
          className={styles.textarea}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            if (pendingInsert) {
              const p = pendingInsert;
              setPendingInsert(null);
              insertAtCursor(p);
            }
          }}
          placeholder={
            isCoarsePointer()
              ? '输入消息…  Enter 换行，点右下角「发送」发出'
              : '输入消息…  Enter 发送 / Shift+Enter 换行（图片可直接拖进来或粘贴）'
          }
          rows={1}
          autoFocus
        />
      </div>

      <div className={styles.bottomBar}>
        <div className={styles.toolbar}>
          {/*
            ★ v0.13：这个位置原来是死的「表情」按钮（点了没反应）。
              现在换成真的表情选择器 —— 它发的是 `kind='sticker'` 的消息，
              和 agent 用 `send_sticker` 发出来的是同一条通道。
          */}
          <StickerPicker onInsert={insertStickerLabel} />
          <button className={styles.tool} onClick={() => fileRef.current?.click()} title="选图片（也能直接拖进来 / Ctrl+V 粘贴）">
            图片
          </button>
          <button className={styles.tool} onClick={() => fileRef.current?.click()} title="选文件">
            文件
          </button>
          {/* ★ v0.14.5：上传 ≠ 公开。勾了才在发送时把附件也放进 shared/（agent 只读区） */}
          <label
            className={`${styles.shareToggle} ${shareToShared ? styles.shareOn : ''}`}
            title="勾上：这条消息里的附件在发送时也会放进共享区，所有 agent 都能读（发送失败则不公开）"
          >
            <input
              type="checkbox"
              checked={shareToShared}
              onChange={(e) => {
                setShareToShared(e.target.checked);
                localStorage.setItem(SHARE_KEY, e.target.checked ? '1' : '0');
              }}
            />
            放共享区
          </label>
          <button
            className={styles.tool}
            onClick={() => {
              /**
               * ★ v0.14.6 修：以前这里只 `setText(t + '@')`，而 @ 弹窗是在 `onChange` 里开的 ——
               *   点这个按钮**永远看不到候选**（只能手打）。现在顺手把弹窗打开。
               */
              setText((t) => t + '@');
              setMentionQuery('');
              setMentionIndex(0);
              setMentionOpen(true);
              taRef.current?.focus();
            }}
          >
            @
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,text/plain,application/pdf,application/zip,text/markdown,text/csv,application/json"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void addFiles(files);
            }}
          />
          <span className={styles.charCount}>
            {chars > 0 ? `${chars} 字` : ''}
            {chars > 500 ? ' · 有点长了' : ''}
          </span>
        </div>
        <button
          className={styles.sendButton}
          onClick={() => void doSend()}
          disabled={(!text.trim() && attachments.length === 0) || sending || uploading > 0 || pendingVideos.length > 0 || sendTarget.kind === 'blocked'}
        >
          发送
        </button>
      </div>

      {/* 拖拽遮罩：拖文件到窗口任意位置都能看到「松手就发」 */}
      {dragOver && (
        <div className={styles.dropMask}>
          <div className={styles.dropHint}>松手就加进这条消息（图片 / 视频 / 文件都行）</div>
        </div>
      )}
    </div>
  );
}
