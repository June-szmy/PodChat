// v1.22.9 浏览器零依赖动态 GIF 分片雪碧图自适应抽帧
//
// Created by Zhili
// Executive Produced by June

import { encodeCanvasFrame } from './videoExtract.ts';
import type { VideoKeyframe } from './types.ts';

export const GIF_MAX_FRAMES_DEFAULT = 36;
export const GIF_MAX_FRAMES_ALLOWED = [12, 24, 36, 48, 60] as const;
export const GIF_GRID_MAX_COLS = 4;
export const GIF_GRID_MAX_ROWS = 3;
export const GIF_FRAMES_PER_SHEET = 12;
export const GIF_MAX_CELLS_PER_SHEET = GIF_FRAMES_PER_SHEET;
export const MAX_GIF_CELL_HEIGHT = 360;
export const MAX_GIF_CELL_WIDTH = 640;
export const GIF_GRID_GAP = 2;
export const GIF_GRID_BG_COLOR = '#E5E7EB';
export const GIF_FRAME_FILL_COLOR = '#FFFFFF';
export const GIF_MAX_SCAN_FRAMES = 120;
export const GIF_DEDUP_MAD_THRESHOLD = 0.015;
export const GIF_ARC_PER_PAGE = 0.35;
export const MAX_GIF_SHEET_TARGET_BYTES = 1_048_576;
export const MAX_GIF_KEYFRAME_BYTES = 2 * 1024 * 1024;
export const GIF_PREPARE_TIMEOUT_MS = 15_000;

export interface GifDecodedImage {
  displayWidth?: number;
  displayHeight?: number;
  codedWidth?: number;
  codedHeight?: number;
  timestamp?: number;
  duration?: number | null;
  close: () => void;
}

export interface GifDecodeResult {
  image: GifDecodedImage;
  complete?: boolean;
}

export interface GifImageDecoderInstance {
  tracks: {
    ready: Promise<void>;
    selectedTrack: { frameCount: number } | null;
  };
  decode: (opts?: { frameIndex?: number; completeFramesOnly?: boolean }) => Promise<GifDecodeResult>;
  close: () => void;
}

export interface GifImageDecoderCtor {
  new (init: { data: BufferSource | ReadableStream<Uint8Array>; type: string; preferAnimation?: boolean }): GifImageDecoderInstance;
  isTypeSupported: (type: string) => Promise<boolean>;
}

export interface ExtractedGifSheet {
  blob: Blob;
  mime: 'image/webp' | 'image/jpeg';
  size: number;
  tsSec: number;
  tsEndSec: number;
  gridRows: number;
  gridCols: number;
  gridFrames: number;
}

export interface GifExtractDeps {
  ImageDecoderCtor?: GifImageDecoderCtor;
  encodeFrame?: (
    src: CanvasImageSource,
    w: number,
    h: number,
    quality: number,
  ) => Promise<{ blob: Blob; mime: 'image/webp' | 'image/jpeg' } | null>;
  createCanvas?: (w: number, h: number) => { canvas: unknown; ctx: CanvasRenderingContext2D };
  onDecoderCreated?: (decoder: GifImageDecoderInstance) => void;
}

export interface GifExtractOptions {
  maxFrames?: number;
  sheetTargetBytes?: number;
  signal?: AbortSignal;
  deps?: GifExtractDeps;
}

export interface GifExtractResult {
  animated: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  sheets: ExtractedGifSheet[];
}

export function computeCompactGrid(count: number): { rows: number; cols: number } {
  const n = Math.max(1, Math.min(GIF_FRAMES_PER_SHEET, Math.floor(count)));
  if (n <= 1) return { rows: 1, cols: 1 };
  if (n === 2) return { rows: 1, cols: 2 };
  if (n === 3) return { rows: 1, cols: 3 };
  if (n === 4) return { rows: 2, cols: 2 };
  if (n <= 6) return { rows: 2, cols: 3 };
  if (n <= 8) return { rows: 2, cols: 4 };
  if (n === 9) return { rows: 3, cols: 3 };
  return { rows: 3, cols: 4 };
}

export function computeGifCellSize(origW: number, origH: number): { cellW: number; cellH: number } {
  const safeW = Math.max(1, Math.round(Number.isFinite(origW) && origW > 0 ? origW : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(origH) && origH > 0 ? origH : 1));
  const scale = Math.min(1, MAX_GIF_CELL_HEIGHT / safeH, MAX_GIF_CELL_WIDTH / safeW);
  return {
    cellW: Math.max(1, Math.round(safeW * scale)),
    cellH: Math.max(1, Math.round(safeH * scale)),
  };
}

export function frameMad(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  if (len <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.abs(a[i]! - b[i]!);
  }
  return sum / (len * 255);
}

function normalizeMaxFrames(val?: number): number {
  if (typeof val === 'number' && Number.isInteger(val) && (GIF_MAX_FRAMES_ALLOWED as readonly number[]).includes(val)) {
    return val;
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    const pages = Math.max(1, Math.min(5, Math.floor(val / GIF_FRAMES_PER_SHEET)));
    return pages * GIF_FRAMES_PER_SHEET;
  }
  return GIF_MAX_FRAMES_DEFAULT;
}

export function selectAdaptiveFrameCount(distinctCount: number, totalArc: number, maxFrames: number): number {
  const E = Math.floor(distinctCount);
  if (!Number.isFinite(E) || E <= 1) return 0;
  const maxPages = Math.max(1, Math.min(5, Math.floor(normalizeMaxFrames(maxFrames) / GIF_FRAMES_PER_SHEET)));
  if (E <= 12) return E;
  if (E <= 17) return 12;
  const safeArc = Number.isFinite(totalArc) && totalArc > 0 ? totalArc : 0;
  const pagesByE = Math.min(maxPages, Math.floor((E + 6) / 12));
  const pagesByArc = Math.max(1, Math.min(maxPages, Math.ceil(safeArc / GIF_ARC_PER_PAGE)));
  const pages = Math.min(pagesByE, pagesByArc);
  return Math.min(E, pages * GIF_FRAMES_PER_SHEET);
}

export function sampleByArcLength(cumArc: readonly number[], targetCount: number): number[] {
  const E = cumArc.length;
  const K = Math.floor(targetCount);
  if (E === 0 || K <= 0) return [];
  if (E <= K) return Array.from({ length: E }, (_, i) => i);
  if (K === 1) return [0];

  const totalArc = cumArc[E - 1] ?? 0;
  const indices: number[] = [0];
  let prevIdx = 0;

  for (let m = 1; m <= K - 2; m++) {
    const target = (m / (K - 1)) * totalArc;
    const lo = prevIdx + 1;
    const hi = E - K + m;
    let bestIdx = lo;
    let bestDist = Math.abs((cumArc[lo] ?? 0) - target);
    for (let j = lo + 1; j <= hi; j++) {
      const dist = Math.abs((cumArc[j] ?? 0) - target);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
    }
    indices.push(bestIdx);
    prevIdx = bestIdx;
  }

  indices.push(E - 1);
  return indices;
}

function makeAbortError(): Error {
  const err = new Error('GIF extraction aborted');
  err.name = 'AbortError';
  return err;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function decodeFrameWithAbort(
  decoder: GifImageDecoderInstance,
  frameIndex: number,
  signal?: AbortSignal,
): Promise<GifDecodeResult> {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const p = decoder.decode({ frameIndex });
  if (!signal) return p;
  return new Promise<GifDecodeResult>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        if (done || signal.aborted) {
          try {
            res?.image?.close?.();
          } catch {
            /* ignore */
          }
          return;
        }
        done = true;
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (done) return;
        done = true;
        reject(err);
      },
    );
  });
}

function defaultCreateCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d canvas context unavailable');
  return { canvas, ctx };
}

async function defaultEncodeFrame(
  src: CanvasImageSource,
  w: number,
  h: number,
  quality: number,
): Promise<{ blob: Blob; mime: 'image/webp' | 'image/jpeg' } | null> {
  if (typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement && src.width === w && src.height === h) {
    return encodeCanvasFrame(src, quality);
  }
  const { canvas, ctx } = defaultCreateCanvas(w, h);
  try {
    ctx.drawImage(src, 0, 0, w, h);
    return await encodeCanvasFrame(canvas, quality);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: count }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function extractGifSheets(file: File | Blob, opts?: GifExtractOptions): Promise<GifExtractResult> {
  const signal = opts?.signal;
  if (signal?.aborted) return { animated: false, sheets: [] };

  const Decoder =
    opts?.deps?.ImageDecoderCtor ??
    (globalThis as unknown as { ImageDecoder?: GifImageDecoderCtor }).ImageDecoder;
  if (!Decoder || typeof Decoder.isTypeSupported !== 'function') {
    return { animated: false, sheets: [] };
  }

  let supported = false;
  try {
    supported = await raceWithAbort(
      Decoder.isTypeSupported('image/gif').catch(() => false),
      signal,
    );
  } catch {
    return { animated: false, sheets: [] };
  }
  if (!supported || signal?.aborted) {
    return { animated: false, sheets: [] };
  }

  const createCanvas = opts?.deps?.createCanvas ?? defaultCreateCanvas;
  const encodeFrame = opts?.deps?.encodeFrame ?? defaultEncodeFrame;
  const maxFrames = normalizeMaxFrames(opts?.maxFrames);
  const sheetTargetBytes = Math.max(
    16_384,
    Math.min(MAX_GIF_KEYFRAME_BYTES, Math.round(opts?.sheetTargetBytes ?? MAX_GIF_SHEET_TARGET_BYTES)),
  );

  let decoder: GifImageDecoderInstance | null = null;
  try {
    const data = await raceWithAbort(file.arrayBuffer(), signal);
    if (signal?.aborted) return { animated: false, sheets: [] };

    decoder = new Decoder({ data, type: 'image/gif', preferAnimation: true });
    opts?.deps?.onDecoderCreated?.(decoder);

    await raceWithAbort(decoder.tracks.ready, signal);
    if (signal?.aborted) return { animated: false, sheets: [] };

    const track = decoder.tracks.selectedTrack;
    const frameCount = track?.frameCount ?? 0;
    if (!track || !Number.isFinite(frameCount) || frameCount <= 1) {
      return { animated: false, sheets: [] };
    }

    const scanIndices: number[] = [];
    if (frameCount > GIF_MAX_SCAN_FRAMES) {
      for (let i = 0; i < GIF_MAX_SCAN_FRAMES; i++) {
        scanIndices.push(Math.round((i * (frameCount - 1)) / (GIF_MAX_SCAN_FRAMES - 1)));
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        scanIndices.push(i);
      }
    }

    interface ScannedFrame {
      frameIndex: number;
      tsSec: number;
      durationSec: number;
      fp: Uint8Array;
    }

    const { ctx: fpCtx } = createCanvas(16, 16);
    const scanned: ScannedFrame[] = [];
    let origW = 0;
    let origH = 0;
    let hasValidTimestamps = false;

    for (const frameIndex of scanIndices) {
      if (signal?.aborted) return { animated: false, sheets: [] };
      const decoded = await decodeFrameWithAbort(decoder, frameIndex, signal);
      const img = decoded.image;
      try {
        if (!origW) origW = img.displayWidth || img.codedWidth || 0;
        if (!origH) origH = img.displayHeight || img.codedHeight || 0;

        const tsUs = typeof img.timestamp === 'number' && Number.isFinite(img.timestamp) && img.timestamp >= 0 ? img.timestamp : undefined;
        const durUs = typeof img.duration === 'number' && Number.isFinite(img.duration) && img.duration > 0 ? img.duration : undefined;
        if (tsUs !== undefined) hasValidTimestamps = true;

        const tsSec = tsUs !== undefined ? tsUs / 1_000_000 : frameIndex * 0.1;
        const durSec = durUs !== undefined ? durUs / 1_000_000 : 0.1;

        fpCtx.fillStyle = GIF_FRAME_FILL_COLOR;
        fpCtx.fillRect(0, 0, 16, 16);
        fpCtx.drawImage(img as unknown as CanvasImageSource, 0, 0, 16, 16);
        const rgba = fpCtx.getImageData(0, 0, 16, 16).data;
        const fp = new Uint8Array(256);
        for (let p = 0; p < 256; p++) {
          const off = p * 4;
          const r = rgba[off] ?? 0;
          const g = rgba[off + 1] ?? 0;
          const b = rgba[off + 2] ?? 0;
          fp[p] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        }

        scanned.push({ frameIndex, tsSec, durationSec: durSec, fp });
      } finally {
        try {
          img.close();
        } catch {
          /* ignore */
        }
      }
    }

    if (scanned.length <= 1 || origW <= 0 || origH <= 0) {
      return { animated: false, sheets: [] };
    }

    const lastScanned = scanned[scanned.length - 1]!;
    const rawDurationSec = hasValidTimestamps
      ? lastScanned.tsSec + lastScanned.durationSec
      : frameCount * 0.1;
    const durationSec = Number((rawDurationSec > 0 ? rawDurationSec : frameCount * 0.1).toFixed(2));

    const distinct: ScannedFrame[] = [scanned[0]!];
    for (let i = 1; i < scanned.length; i++) {
      const cur = scanned[i]!;
      const prev = distinct[distinct.length - 1]!;
      if (frameMad(cur.fp, prev.fp) >= GIF_DEDUP_MAD_THRESHOLD) {
        distinct.push(cur);
      }
    }

    const E = distinct.length;
    if (E <= 1) {
      return { animated: false, durationSec, width: origW, height: origH, sheets: [] };
    }

    const cumArc: number[] = [0];
    for (let j = 1; j < E; j++) {
      cumArc.push(cumArc[j - 1]! + frameMad(distinct[j - 1]!.fp, distinct[j]!.fp));
    }
    const totalArc = cumArc[E - 1] ?? 0;
    const K = selectAdaptiveFrameCount(E, totalArc, maxFrames);
    if (K <= 1) {
      return { animated: false, durationSec, width: origW, height: origH, sheets: [] };
    }

    const pickedIndices = sampleByArcLength(cumArc, K);
    const pickedFrames = pickedIndices.map((j) => distinct[j]!);

    const { cellW, cellH } = computeGifCellSize(origW, origH);
    const sheets: ExtractedGifSheet[] = [];
    let lastSheetTsSec = -1;

    for (let offset = 0; offset < pickedFrames.length; offset += GIF_FRAMES_PER_SHEET) {
      if (signal?.aborted) return { animated: false, sheets: [] };
      const pageFrames = pickedFrames.slice(offset, offset + GIF_FRAMES_PER_SHEET);
      if (pageFrames.length === 0) continue;

      const { rows, cols } = computeCompactGrid(pageFrames.length);
      const canvasW = cols * cellW + (cols - 1) * GIF_GRID_GAP;
      const canvasH = rows * cellH + (rows - 1) * GIF_GRID_GAP;
      const { canvas, ctx } = createCanvas(canvasW, canvasH);

      ctx.fillStyle = GIF_GRID_BG_COLOR;
      ctx.fillRect(0, 0, canvasW, canvasH);

      for (let i = 0; i < pageFrames.length; i++) {
        if (signal?.aborted) return { animated: false, sheets: [] };
        const row = Math.floor(i / cols);
        const col = i % cols;
        const x = col * (cellW + GIF_GRID_GAP);
        const y = row * (cellH + GIF_GRID_GAP);

        const decoded = await decodeFrameWithAbort(decoder, pageFrames[i]!.frameIndex, signal);
        try {
          ctx.fillStyle = GIF_FRAME_FILL_COLOR;
          ctx.fillRect(x, y, cellW, cellH);
          ctx.drawImage(decoded.image as unknown as CanvasImageSource, x, y, cellW, cellH);
        } finally {
          try {
            decoded.image.close();
          } catch {
            /* ignore */
          }
        }
      }

      if (signal?.aborted) return { animated: false, sheets: [] };

      let encoded = await raceWithAbort(encodeFrame(canvas as CanvasImageSource, canvasW, canvasH, 0.82), signal);
      if (encoded && encoded.blob.size > sheetTargetBytes) {
        const lowerQ = await raceWithAbort(encodeFrame(canvas as CanvasImageSource, canvasW, canvasH, 0.65), signal);
        if (lowerQ) encoded = lowerQ;
      }
      if (encoded && encoded.blob.size > sheetTargetBytes) {
        const scaledW = Math.max(1, Math.round(canvasW * 0.75));
        const scaledH = Math.max(1, Math.round(canvasH * 0.75));
        const smaller = await raceWithAbort(encodeFrame(canvas as CanvasImageSource, scaledW, scaledH, 0.65), signal);
        if (smaller) encoded = smaller;
      }

      if (!encoded || encoded.blob.size <= 0 || encoded.blob.size > MAX_GIF_KEYFRAME_BYTES) {
        continue;
      }

      let tsSec = Number(pageFrames[0]!.tsSec.toFixed(2));
      if (tsSec <= lastSheetTsSec) {
        tsSec = Number((lastSheetTsSec + 0.01).toFixed(2));
      }
      lastSheetTsSec = tsSec;

      const rawEnd = Number(pageFrames[pageFrames.length - 1]!.tsSec.toFixed(2));
      const tsEndSec = Math.max(tsSec, rawEnd);

      sheets.push({
        blob: encoded.blob,
        mime: encoded.mime,
        size: encoded.blob.size,
        tsSec,
        tsEndSec,
        gridRows: rows,
        gridCols: cols,
        gridFrames: pageFrames.length,
      });
    }

    return {
      animated: sheets.length > 0,
      durationSec,
      width: origW,
      height: origH,
      sheets,
    };
  } catch {
    return { animated: false, sheets: [] };
  } finally {
    if (decoder) {
      try {
        decoder.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export async function prepareGifKeyframes(
  file: File | Blob,
  opts: GifExtractOptions & {
    timeoutMs?: number;
    uploadSheet: (sheet: ExtractedGifSheet, pageIdx: number, signal: AbortSignal) => Promise<VideoKeyframe | null>;
  },
  externalSignal?: AbortSignal,
): Promise<{ keyframes: VideoKeyframe[]; durationSec?: number; width?: number; height?: number }> {
  if (externalSignal?.aborted || opts.signal?.aborted) {
    return { keyframes: [] };
  }

  const timeoutMs = Math.max(1, Math.round(opts.timeoutMs ?? GIF_PREPARE_TIMEOUT_MS));
  const controller = new AbortController();
  let settled = false;
  let activeDecoder: GifImageDecoderInstance | null = null;

  const closeActiveDecoder = () => {
    if (activeDecoder) {
      const dec = activeDecoder;
      activeDecoder = null;
      try {
        dec.close();
      } catch {
        /* ignore */
      }
    }
  };

  const abortAll = () => {
    settled = true;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
    closeActiveDecoder();
  };

  const onExternalAbort = () => abortAll();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ keyframes: VideoKeyframe[] }>((resolve) => {
    timer = setTimeout(() => {
      if (!settled) {
        abortAll();
        resolve({ keyframes: [] });
      }
    }, timeoutMs);
  });

  const workPromise = (async (): Promise<{ keyframes: VideoKeyframe[]; durationSec?: number; width?: number; height?: number }> => {
    try {
      const extracted = await extractGifSheets(file, {
        maxFrames: opts.maxFrames,
        sheetTargetBytes: opts.sheetTargetBytes,
        signal: controller.signal,
        deps: {
          ...opts.deps,
          onDecoderCreated: (dec) => {
            opts.deps?.onDecoderCreated?.(dec);
            if (settled || controller.signal.aborted) {
              try {
                dec.close();
              } catch {
                /* ignore */
              }
              return;
            }
            activeDecoder = dec;
          },
        },
      });

      if (settled || controller.signal.aborted || !extracted.animated || extracted.sheets.length === 0) {
        return { keyframes: [] };
      }

      const uploadedRaw = await mapLimit(extracted.sheets, 3, async (sheet, pageIdx): Promise<VideoKeyframe | null> => {
        if (settled || controller.signal.aborted) return null;
        try {
          const kf = await raceWithAbort(opts.uploadSheet(sheet, pageIdx, controller.signal), controller.signal);
          if (settled || controller.signal.aborted) return null;
          return kf;
        } catch {
          return null;
        }
      });

      if (settled || controller.signal.aborted) {
        return { keyframes: [] };
      }

      const uploaded = uploadedRaw.filter((x): x is VideoKeyframe => x !== null);
      const totalGridFrames = uploaded.reduce((sum, k) => sum + (k.gridFrames ?? 1), 0);
      if (totalGridFrames < 2) {
        return { keyframes: [] };
      }

      return {
        keyframes: uploaded,
        ...(extracted.durationSec !== undefined ? { durationSec: extracted.durationSec } : {}),
        ...(extracted.width !== undefined ? { width: extracted.width } : {}),
        ...(extracted.height !== undefined ? { height: extracted.height } : {}),
      };
    } catch {
      return { keyframes: [] };
    }
  })();

  // Prevent unhandled rejections if workPromise settles after timeout
  workPromise.catch(() => {});

  try {
    const result = await Promise.race([workPromise, timeoutPromise]);
    return result;
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}
