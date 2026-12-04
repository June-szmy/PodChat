// 头像裁剪器（v0.14.2）：用户 / agent / 会话头像三处共用。
//
// ★ 为什么不用库：项目零依赖（DESIGN §2.5），而「正方形裁剪 + 拖动 + 缩放」
//   就是 canvas 一次 drawImage 的事。多引一个 cropper 库不划算。
//
// ★ 输出两张：
//   full  —— 最长边 512（现在所有头像显示最大 64，512 足够，也不至于把库撑大）
//   thumb —— 200×200（列表/气泡用，和 v0.11 的口径一致）
//
// ★ GIF 不裁剪：canvas 只会画第一帧，裁一次动图就变静图。所以原图直接传，
//   只从第一帧生成一张静态缩略图。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useRef, useState } from 'react';
import styles from './AvatarPicker.module.css';

const FULL_OUT = 512;
const THUMB_OUT = 200;

export interface AvatarPickerProps {
  /** 用户刚选的文件（还没上传） */
  file: File;
  title?: string;
  onCancel: () => void;
  /** 确认时给两张图：原图 + 缩略图（都是 webp；jpeg 兜底） */
  onDone: (full: Blob, thumb: Blob) => void;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

/** canvas → webp；浏览器不支持 webp 时退 jpeg */
function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (b) => {
        if (b && b.type === type) resolve(b);
        else canvas.toBlob((b2) => resolve(b2), 'image/jpeg', quality);
      },
      type,
      quality,
    );
  });
}

/** 把源图的一块正方形区域画到 out×out 的画布上 */
function drawSquare(
  img: HTMLImageElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  out: number,
  quality: number,
): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = out;
  canvas.height = out;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, out, out);
  return toBlob(canvas, 'image/webp', quality);
}

export function AvatarPicker({ file, title, onCancel, onDone }: AvatarPickerProps) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState(1);
  const [dx, setDx] = useState(0);
  const [dy, setDy] = useState(0);
  const [busy, setBusy] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(300);
  const dragRef = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const isGif = file.type === 'image/gif';
  const V = view || 300;

  // 读图：用 <img> 而不是 createImageBitmap —— 前者自动按 EXIF 摆正
  useEffect(() => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => setImg(im);
    im.onerror = () => setErr('这个格式浏览器解不开，先转成 png / jpg / webp 再传');
    im.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // 预览框实际宽度（手机窄屏会小于 300，裁剪数学必须跟着）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setView(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Esc = 取消
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const nw = img?.naturalWidth ?? 0;
  const nh = img?.naturalHeight ?? 0;
  const base = img ? Math.max(V / nw, V / nh) : 1;
  const scale = base * zoom;
  const dispW = nw * scale;
  const dispH = nh * scale;
  const maxDx = Math.max(0, (dispW - V) / 2);
  const maxDy = Math.max(0, (dispH - V) / 2);
  const cx = clamp(dx, -maxDx, maxDx);
  const cy = clamp(dy, -maxDy, maxDy);
  const left = (V - dispW) / 2 + cx;
  const top = (V - dispH) / 2 + cy;

  /** 当前预览框对应的源图区域 */
  function cropRect(): { sx: number; sy: number; sw: number; sh: number } {
    const sw = V / scale;
    const sh = V / scale;
    const sx = clamp(-left / scale, 0, Math.max(0, nw - sw));
    const sy = clamp(-top / scale, 0, Math.max(0, nh - sh));
    return { sx, sy, sw, sh };
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!img) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, dx: cx, dy: cy };
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d) return;
    setDx(clamp(d.dx + (e.clientX - d.x), -maxDx, maxDx));
    setDy(clamp(d.dy + (e.clientY - d.y), -maxDy, maxDy));
  }

  function onPointerUp() {
    dragRef.current = null;
  }

  function onZoom(v: number) {
    setZoom(v);
    const s = base * v;
    const mdX = Math.max(0, (nw * s - V) / 2);
    const mdY = Math.max(0, (nh * s - V) / 2);
    setDx((d) => clamp(d, -mdX, mdX));
    setDy((d) => clamp(d, -mdY, mdY));
  }

  async function confirm() {
    if (!img) return;
    setBusy(true);
    setErr('');
    try {
      let full: Blob | null = null;
      let thumb: Blob | null = null;
      if (isGif) {
        // 动图保留原文件；缩略图取第一帧（居中裁剪成正方形）
        full = file;
        const s0 = Math.max(THUMB_OUT / nw, THUMB_OUT / nh);
        const sw = THUMB_OUT / s0;
        const sh = THUMB_OUT / s0;
        thumb = await drawSquare(img, (nw - sw) / 2, (nh - sh) / 2, sw, sh, THUMB_OUT, 0.86);
      } else {
        const { sx, sy, sw, sh } = cropRect();
        full = await drawSquare(img, sx, sy, sw, sh, FULL_OUT, 0.9);
        thumb = await drawSquare(img, sx, sy, sw, sh, THUMB_OUT, 0.86);
      }
      if (!full || !thumb) {
        setErr('导出图片失败，换个格式再试');
        return;
      }
      onDone(full, thumb);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.overlay} onClick={onCancel}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title ?? '裁剪头像'}>
        <div className={styles.title}>{title ?? '裁剪头像'}</div>

        <div className={styles.stage} ref={stageRef}>
          {img && !isGif && (
            <img
              className={styles.img}
              src={img.src}
              alt=""
              draggable={false}
              style={{ width: dispW, height: dispH, left, top }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            />
          )}
          {img && isGif && <img className={styles.imgStatic} src={img.src} alt="" />}
          {!img && !err && <div className={styles.loading}>读取中…</div>}
          {err && <div className={styles.err}>{err}</div>}
          <div className={styles.frame} />
        </div>

        {isGif ? (
          <p className={styles.note}>动图不裁剪：裁完只剩第一帧。缩略图取第一帧，原图保留动效。</p>
        ) : (
          <div className={styles.zoomRow}>
            <span className={styles.zoomLabel}>缩放</span>
            <input
              className={styles.slider}
              type="range"
              min="1"
              max="3"
              step="0.01"
              value={zoom}
              onChange={(e) => onZoom(Number(e.target.value))}
              disabled={!img}
            />
            <span className={styles.zoomValue}>{zoom.toFixed(1)}×</span>
          </div>
        )}

        <p className={styles.hint}>拖动图片调整位置，预览框里就是最终头像。</p>

        <div className={styles.actions}>
          <button className={styles.ghost} onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className={styles.primary} onClick={() => void confirm()} disabled={!img || busy}>
            {busy ? '处理中…' : '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}
