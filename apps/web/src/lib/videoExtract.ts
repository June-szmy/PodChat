// v1.21.0 浏览器零 ffmpeg 离线视频元数据探测与均匀关键帧抽取
//
// Created by Zhili
// Executive Produced by June

export interface ExtractedKeyframe {
  blob: Blob;
  tsSec: number;
  mime: string;
  size: number;
}

export interface VideoExtractOptions {
  keyframeCount?: number;
  keyframeMaxBytes?: number;
  frameTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface VideoExtractResult {
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  keyframes: ExtractedKeyframe[];
  posterBlob?: Blob;
  extractWarning?: string;
}

const DEFAULT_KEYFRAME_COUNT = 6;
const DEFAULT_KEYFRAME_MAX_BYTES = 262_144; // 256 KiB
const DEFAULT_FRAME_TIMEOUT_MS = 2_500;
const MAX_FRAME_EDGE = 1536;
const FALLBACK_FRAME_EDGE = 1024;
const MAX_POSTER_EDGE = 640;
const EXTRACT_WARNING_TEXT = '浏览器无法离线抽帧，将以原视频上传';

export function computeScaledSize(srcW: number, srcH: number, maxEdge: number): { w: number; h: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxEdge) return { w: safeW, h: safeH };
  const scale = maxEdge / longest;
  return {
    w: Math.max(1, Math.round(safeW * scale)),
    h: Math.max(1, Math.round(safeH * scale)),
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

export async function encodeCanvasFrame(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<{ blob: Blob; mime: 'image/webp' | 'image/jpeg' } | null> {
  const webp = await canvasToBlob(canvas, 'image/webp', quality);
  if (webp && webp.size > 0 && webp.type === 'image/webp') {
    return { blob: webp, mime: 'image/webp' };
  }
  const jpeg = await canvasToBlob(canvas, 'image/jpeg', quality);
  if (jpeg && jpeg.size > 0) {
    return { blob: jpeg, mime: 'image/jpeg' };
  }
  return null;
}

function detectHasAudio(video: HTMLVideoElement): boolean | undefined {
  const v = video as HTMLVideoElement & {
    mozHasAudio?: boolean;
    webkitAudioDecodedByteCount?: number;
    audioTracks?: { length: number };
  };
  if (typeof v.mozHasAudio === 'boolean') return v.mozHasAudio;
  if (v.audioTracks && typeof v.audioTracks.length === 'number') {
    return v.audioTracks.length > 0;
  }
  if (typeof v.webkitAudioDecodedByteCount === 'number' && v.webkitAudioDecodedByteCount > 0) {
    return true;
  }
  return undefined;
}

function computeSampleTimestamps(durationSec: number, keyframeCount: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [];
  if (durationSec < 1) return [0.1];
  const k = Math.max(1, Math.min(32, Math.round(keyframeCount)));
  const out: number[] = [];
  let prev = -1;
  for (let i = 0; i < k; i++) {
    const raw = ((i + 0.5) / k) * durationSec;
    const ts = Number(Math.min(Math.max(0, raw), Math.max(0, durationSec - 0.05)).toFixed(1));
    if (ts > prev) {
      out.push(ts);
      prev = ts;
    }
  }
  return out;
}

function waitForEvent(
  video: HTMLVideoElement,
  eventName: 'loadedmetadata' | 'seeked',
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error(`video ${eventName} timeout`));
    }, Math.max(100, timeoutMs));

    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error(`video ${eventName} error`));
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener(eventName, onOk);
      video.removeEventListener('error', onErr);
    };

    video.addEventListener(eventName, onOk, { once: true });
    video.addEventListener('error', onErr, { once: true });
  });
}

export async function extractVideoMetaAndFrames(
  file: File,
  opts?: VideoExtractOptions,
): Promise<VideoExtractResult> {
  const keyframeCount = Math.max(1, Math.min(32, Math.round(opts?.keyframeCount ?? DEFAULT_KEYFRAME_COUNT)));
  const keyframeMaxBytes = Math.max(16_384, Math.round(opts?.keyframeMaxBytes ?? DEFAULT_KEYFRAME_MAX_BYTES));
  const frameTimeoutMs = Math.max(200, Math.round(opts?.frameTimeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS));
  const defaultTotalTimeoutMs = Math.min(60_000, Math.max(15_000, keyframeCount * 2_500));
  const totalTimeoutMs = Math.max(frameTimeoutMs, Math.round(opts?.totalTimeoutMs ?? defaultTotalTimeoutMs));

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const canvas = document.createElement('canvas');
  const posterCanvas = document.createElement('canvas');

  let durationSec: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let hasAudio: boolean | undefined;

  const deadline = Date.now() + totalTimeoutMs;

  try {
    video.src = url;
    const metaTimeout = Math.min(frameTimeoutMs * 2, Math.max(200, deadline - Date.now()));
    await waitForEvent(video, 'loadedmetadata', metaTimeout);

    if (Number.isFinite(video.duration) && video.duration > 0) {
      durationSec = Number(video.duration.toFixed(2));
    }
    if (video.videoWidth > 0) width = video.videoWidth;
    if (video.videoHeight > 0) height = video.videoHeight;
    hasAudio = detectHasAudio(video);

    if (!durationSec || !width || !height) {
      return {
        durationSec,
        width,
        height,
        hasAudio,
        keyframes: [],
        posterBlob: undefined,
        extractWarning: EXTRACT_WARNING_TEXT,
      };
    }

    const timestamps = computeSampleTimestamps(durationSec, keyframeCount);
    const keyframes: ExtractedKeyframe[] = [];
    let posterBlob: Blob | undefined;

    for (const ts of timestamps) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('video frame extract total timeout');
      }
      const perTimeout = Math.min(frameTimeoutMs, remaining);
      const seekPromise = waitForEvent(video, 'seeked', perTimeout);
      video.currentTime = ts;
      await seekPromise;

      if (hasAudio === undefined) {
        hasAudio = detectHasAudio(video);
      }

      const drawAndEncode = async (maxEdge: number, quality: number) => {
        const { w, h } = computeScaledSize(width!, height!, maxEdge);
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(video, 0, 0, w, h);
        return encodeCanvasFrame(canvas, quality);
      };

      let encoded = await drawAndEncode(MAX_FRAME_EDGE, 0.8);
      if (encoded && encoded.blob.size > keyframeMaxBytes) {
        const lowerQ = await encodeCanvasFrame(canvas, 0.6);
        if (lowerQ) encoded = lowerQ;
      }
      if (encoded && encoded.blob.size > keyframeMaxBytes) {
        const smaller = await drawAndEncode(FALLBACK_FRAME_EDGE, 0.6);
        if (smaller) encoded = smaller;
      }

      if (!encoded) continue;

      keyframes.push({
        blob: encoded.blob,
        tsSec: ts,
        mime: encoded.mime,
        size: encoded.blob.size,
      });

      if (!posterBlob) {
        const pSize = computeScaledSize(width, height, MAX_POSTER_EDGE);
        posterCanvas.width = pSize.w;
        posterCanvas.height = pSize.h;
        const pCtx = posterCanvas.getContext('2d');
        if (pCtx) {
          pCtx.drawImage(video, 0, 0, pSize.w, pSize.h);
          const poster = await encodeCanvasFrame(posterCanvas, 0.8);
          if (poster) posterBlob = poster.blob;
        }
      }
    }

    if (keyframes.length === 0) {
      return {
        durationSec,
        width,
        height,
        hasAudio,
        keyframes: [],
        posterBlob: undefined,
        extractWarning: EXTRACT_WARNING_TEXT,
      };
    }

    return {
      durationSec,
      width,
      height,
      hasAudio,
      keyframes,
      posterBlob,
    };
  } catch {
    return {
      durationSec,
      width,
      height,
      hasAudio,
      keyframes: [],
      posterBlob: undefined,
      extractWarning: EXTRACT_WARNING_TEXT,
    };
  } finally {
    URL.revokeObjectURL(url);
    try {
      video.pause();
      video.removeAttribute('src');
      video.src = '';
      video.load();
    } catch {
      /* ignore cleanup errors */
    }
    canvas.width = 0;
    canvas.height = 0;
    posterCanvas.width = 0;
    posterCanvas.height = 0;
  }
}
