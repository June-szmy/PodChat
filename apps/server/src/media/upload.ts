// 上传：图片 / 文件落 blobs（DESIGN §10.3 拖拽发图、§11.1 头像 5MB）
//
// 两条入口：
//   POST /api/upload            原始 body + Content-Type，返回 { blob, name, mime, size }
//   POST /api/agents/:id/avatar 同上，但会顺手把 agent.avatar_blob/thumb 指向它
//
// 为什么用「原始 body」而不是 multipart：前端只有一个 fetch + File 对象，
// body 直接丢文件本体最省事，也不用引 multipart 解析依赖（DESIGN §2.5 零依赖优先）。
//
// ★ 不需要缩略图服务端生成：DESIGN §16 第 9 条定的是「前端 Canvas 预缩，服务端不装图像库」。
//   所以前端传图时会把 200×200 的 webp 一起传上来（thumb 字段），服务端只管存。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDirs } from '../config.js';

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 人类发图 / 共享区 / AI 生图 25 MiB
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 头像维持 5 MiB（DESIGN §11.1）
export const EXT_MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 外部 Agent 发图维持 5 MiB（防刷盘）
export const MAX_FILE_BYTES = 32 * 1024 * 1024; // 普通附件跟 Fastify bodyLimit 对齐

// ---------------------------------------------------------------- v1.22.9 会话维度 GIF 拼图页登记表（轻量内存 LRU）

export const RECENT_GIF_KEYFRAME_TTL_MS = 15 * 60 * 1000;
export const RECENT_GIF_KEYFRAME_MAX_ENTRIES = 2048;

export interface RecentGifKeyframeEntry {
  mime: 'image/webp' | 'image/jpeg';
  bytes: number;
  uploadedAt: number;
}

const recentGifKeyframes = new Map<string, RecentGifKeyframeEntry>();

function gifKeyframeBindKey(chatId: string, blobHash: string): string {
  return `${chatId}::${blobHash}`;
}

export function registerRecentGifKeyframe(
  chatId: string,
  blobHash: string,
  entry: { mime: 'image/webp' | 'image/jpeg'; bytes: number; uploadedAt?: number },
): void {
  const cid = String(chatId ?? '').trim();
  const hash = String(blobHash ?? '').trim();
  if (!cid || !hash) return;
  const key = gifKeyframeBindKey(cid, hash);
  if (recentGifKeyframes.has(key)) recentGifKeyframes.delete(key);
  recentGifKeyframes.set(key, {
    mime: entry.mime,
    bytes: entry.bytes,
    uploadedAt: entry.uploadedAt ?? Date.now(),
  });
  while (recentGifKeyframes.size > RECENT_GIF_KEYFRAME_MAX_ENTRIES) {
    const oldest = recentGifKeyframes.keys().next().value;
    if (oldest === undefined) break;
    recentGifKeyframes.delete(oldest);
  }
}

export function hasRecentGifKeyframe(chatId: string, blobHash: string, now = Date.now()): boolean {
  const cid = String(chatId ?? '').trim();
  const hash = String(blobHash ?? '').trim();
  if (!cid || !hash) return false;
  const key = gifKeyframeBindKey(cid, hash);
  const entry = recentGifKeyframes.get(key);
  if (!entry) return false;
  if (now - entry.uploadedAt > RECENT_GIF_KEYFRAME_TTL_MS) {
    recentGifKeyframes.delete(key);
    return false;
  }
  return true;
}

export function clearRecentGifKeyframesForTest(): void {
  recentGifKeyframes.clear();
}

/** 允许的图片类型 → 落盘扩展名。白名单，别信客户端给的 mime。 */
const IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const FILE_MIME: Record<string, string> = {
  'text/plain': '.txt',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/json': '.json',
  'text/markdown': '.md',
  'text/csv': '.csv',
};

export function extFor(mime: string): string | null {
  return IMAGE_MIME[mime] ?? FILE_MIME[mime] ?? null;
}

/**
 * 扩展名 → mime（下载 / 预览时给 Content-Type 用）。
 * ★ 表只有一份：从上面两个白名单反查，别在这里再抄一遍 —— 抄的那份迟早漏一个。
 */
export function mimeOfExt(ext: string): string {
  const e = String(ext ?? '').toLowerCase();
  if (e === '.jpeg') return 'image/jpeg';
  for (const [mime, x] of Object.entries(IMAGE_MIME)) if (x === e) return mime;
  for (const [mime, x] of Object.entries(FILE_MIME)) if (x === e) return mime;
  return 'application/octet-stream';
}

export function isImageMime(mime: string): boolean {
  return !!IMAGE_MIME[mime];
}

/**
 * 存一个 blob（内容寻址：sha256 → blobs/<前2位>/<hash><ext>）。
 * 同内容重复上传只留一份 —— 表情包/同一张图被转来转去时很省空间。
 */
export function writeBlob(data: Buffer, ext: string, kind: 'blobs' | 'avatars' = 'blobs'): string {
  const dirs = ensureDirs();
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const dir = path.join(dirs[kind], hash.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, hash + ext);
  if (!fs.existsSync(file)) fs.writeFileSync(file, data);
  return hash;
}

/** 给 resize/mime 嗅探兜底：只听扩展名会被人改名绕过，所以按文件头判一下 */
export function sniffImageMime(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { mime: 'image/png', ext: '.png' };
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  // GIF
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return { mime: 'image/gif', ext: '.gif' };
  // WEBP: RIFF....WEBP
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
  return null;
}

/**
 * 判定上传类型。
 *
 * ★ 规则：**声明是图片就必须真的是图片**。
 *   以前只做「声明 mime 在白名单里就收」，于是把一段文本标成 `Content-Type: image/png`
 *   就能存进 blobs 并被前端当图渲染（安全边界是这台机器，但「存进去读不出来」的脏数据是这个 bug 的另一半）。
 *   现在：声明是图片 + 文件头不像图片 → 拒。
 *   反过来：声明是 application/octet-stream 但文件头是图片 → 收（很多浏览器拖拽会给这个类型）。
 */
export function classifyUpload(buf: Buffer, declaredMime: string): { mime: string; ext: string; image: boolean } | null {
  const sniffed = sniffImageMime(buf);
  if (sniffed) return { ...sniffed, image: true };
  if (isImageMime(declaredMime)) return null;
  const ext = FILE_MIME[declaredMime];
  if (!ext) return null;
  return { mime: declaredMime, ext, image: false };
}

export function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- v1.21.0 视频流式上传魔数状态机与 Range 解析

export const VIDEO_SNIFF_MAX_BYTES = 65536; // 64 KiB

export type VideoSniffResult =
  | { state: 'sniffing' }
  | { state: 'confirmed'; mime: 'video/mp4' | 'video/quicktime' | 'video/webm'; ext: '.mp4' | '.mov' | '.webm' }
  | { state: 'rejected'; reason: string };

const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'M4VH',
  'M4VP',
  'f4v ',
  'dash',
  'mp71',
  'msdh',
  'msix',
]);

function isMp4Brand(brand: string): boolean {
  if (MP4_BRANDS.has(brand)) return true;
  const lower = brand.toLowerCase();
  return lower.startsWith('3gp') || lower.startsWith('3g2');
}

function readEbmlVint(buf: Buffer, offset: number, keepMarker: boolean): { value: number; length: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first === 0) return { value: -1, length: 0 };
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8) return { value: -1, length: 0 };
  if (offset + length > buf.length) return null;
  let value = keepMarker ? first : first & ~mask;
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[offset + i]!;
  }
  return { value, length };
}

function sniffWebm(buf: Buffer, eof: boolean): VideoSniffResult {
  // 已确认前 4 字节为 EBML 头 1A 45 DF A3
  const headerSizeVint = readEbmlVint(buf, 4, false);
  if (!headerSizeVint) {
    return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'webm_incomplete_header' } : { state: 'sniffing' };
  }
  if (headerSizeVint.length === 0 || headerSizeVint.value <= 0) {
    return { state: 'rejected', reason: 'webm_invalid_ebml_size' };
  }
  const headerStart = 4 + headerSizeVint.length;
  const headerEnd = headerStart + headerSizeVint.value;
  let pos = headerStart;
  while (pos < headerEnd) {
    if (pos >= buf.length) {
      return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'webm_incomplete_header' } : { state: 'sniffing' };
    }
    const idVint = readEbmlVint(buf, pos, true);
    if (!idVint) {
      return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'webm_incomplete_header' } : { state: 'sniffing' };
    }
    if (idVint.length === 0 || idVint.length > 4) {
      return { state: 'rejected', reason: 'webm_invalid_element_id' };
    }
    const sizeVint = readEbmlVint(buf, pos + idVint.length, false);
    if (!sizeVint) {
      return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'webm_incomplete_header' } : { state: 'sniffing' };
    }
    if (sizeVint.length === 0 || sizeVint.value < 0) {
      return { state: 'rejected', reason: 'webm_invalid_element_size' };
    }
    const dataStart = pos + idVint.length + sizeVint.length;
    const dataEnd = dataStart + sizeVint.value;
    // DocType 元素 ID: 0x42 0x82
    if (idVint.length === 2 && buf[pos] === 0x42 && buf[pos + 1] === 0x82) {
      if (dataEnd > buf.length) {
        return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'webm_truncated_doctype' } : { state: 'sniffing' };
      }
      const docType = buf.subarray(dataStart, dataEnd).toString('ascii').replace(/\0+$/, '').toLowerCase();
      if (docType === 'webm') {
        return { state: 'confirmed', mime: 'video/webm', ext: '.webm' };
      }
      return { state: 'rejected', reason: `unsupported_ebml_doctype:${docType}` };
    }
    pos = dataEnd;
  }
  return { state: 'rejected', reason: 'webm_missing_doctype' };
}

/**
 * ★ v1.21.0：显式视频魔数嗅探状态机（支持最大 64 KiB 缓冲）。
 *   白名单：MP4（video/mp4, .mp4）/ MOV（video/quicktime, .mov）/ WebM（video/webm, .webm）。
 *   ISOBMFF 支持跳过前置 free / wide / skip box（含 64-bit largesize）并扫描 ftyp 的 major + 全部 compatible brands。
 */
export function feedVideoSniff(buf: Buffer, eof: boolean): VideoSniffResult {
  if (buf.length === 0) {
    return eof ? { state: 'rejected', reason: 'empty' } : { state: 'sniffing' };
  }

  // 1) WebM（EBML 头 1A 45 DF A3）
  const ebmlMagic = [0x1a, 0x45, 0xdf, 0xa3];
  if (buf[0] === 0x1a) {
    if (buf.length < 4) {
      const partialMatch = ebmlMagic.slice(0, buf.length).every((b, i) => buf[i] === b);
      if (partialMatch && !eof) return { state: 'sniffing' };
    } else if (buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      return sniffWebm(buf, eof);
    }
  }

  // 2) ISOBMFF（MP4 / MOV）
  if (buf.length < 8) {
    return eof ? { state: 'rejected', reason: 'too_short' } : { state: 'sniffing' };
  }

  let offset = 0;
  while (true) {
    if (offset + 8 > buf.length) {
      return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'truncated_box_header' } : { state: 'sniffing' };
    }
    const rawSize = buf.readUInt32BE(offset);
    const boxType = buf.subarray(offset + 4, offset + 8).toString('latin1');

    if (boxType !== 'ftyp' && boxType !== 'free' && boxType !== 'wide' && boxType !== 'skip') {
      return { state: 'rejected', reason: 'not_supported_video_container' };
    }

    let headerSize = 8;
    let boxSize = rawSize;
    if (rawSize === 1) {
      if (offset + 16 > buf.length) {
        return eof || buf.length >= VIDEO_SNIFF_MAX_BYTES ? { state: 'rejected', reason: 'truncated_largesize' } : { state: 'sniffing' };
      }
      const hi = buf.readUInt32BE(offset + 8);
      const lo = buf.readUInt32BE(offset + 12);
      boxSize = hi * 0x100000000 + lo;
      headerSize = 16;
      if (!Number.isSafeInteger(boxSize) || boxSize < 16) {
        return { state: 'rejected', reason: 'invalid_box_size' };
      }
    } else if (rawSize === 0) {
      if (boxType !== 'ftyp') {
        return { state: 'rejected', reason: 'skip_box_to_eof' };
      }
    } else if (rawSize < 8) {
      return { state: 'rejected', reason: 'invalid_box_size' };
    }

    if (boxType === 'free' || boxType === 'wide' || boxType === 'skip') {
      const nextOffset = offset + boxSize;
      if (nextOffset > VIDEO_SNIFF_MAX_BYTES) {
        return { state: 'rejected', reason: 'ftyp_beyond_sniff_limit' };
      }
      if (nextOffset > buf.length) {
        return eof ? { state: 'rejected', reason: 'missing_ftyp' } : { state: 'sniffing' };
      }
      offset = nextOffset;
      continue;
    }

    // boxType === 'ftyp'
    const ftypEnd = rawSize === 0 ? buf.length : offset + boxSize;
    const targetEnd = Math.min(ftypEnd, VIDEO_SNIFF_MAX_BYTES);
    if (rawSize !== 0 && buf.length < targetEnd && !eof && buf.length < VIDEO_SNIFF_MAX_BYTES) {
      return { state: 'sniffing' };
    }
    if (buf.length < offset + headerSize + 8) {
      return !eof && buf.length < VIDEO_SNIFF_MAX_BYTES ? { state: 'sniffing' } : { state: 'rejected', reason: 'truncated_ftyp' };
    }

    const majorBrand = buf.subarray(offset + headerSize, offset + headerSize + 4).toString('latin1');
    const brands: string[] = [majorBrand];
    const limit = Math.min(ftypEnd, buf.length);
    for (let p = offset + headerSize + 8; p + 4 <= limit; p += 4) {
      brands.push(buf.subarray(p, p + 4).toString('latin1'));
    }

    if (majorBrand === 'qt  ') {
      return { state: 'confirmed', mime: 'video/quicktime', ext: '.mov' };
    }
    if (brands.some((b) => isMp4Brand(b))) {
      return { state: 'confirmed', mime: 'video/mp4', ext: '.mp4' };
    }
    if (brands.includes('qt  ')) {
      return { state: 'confirmed', mime: 'video/quicktime', ext: '.mov' };
    }
    return { state: 'rejected', reason: `unsupported_ftyp_brand:${majorBrand}` };
  }
}

/**
 * ★ v1.21.0：Windows 安全句柄关闭辅助 —— 先 end()/destroy() 并等底层 'close' 事件完成，
 *   之后调用方再 unlink(.part)，杜绝 Windows EBUSY / EPERM 残留孤儿文件。
 */
export function closeWriteStream(ws: fs.WriteStream, abort = false): Promise<void> {
  return new Promise((resolve) => {
    if (ws.closed) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    ws.once('close', finish);
    ws.once('error', finish);
    if (abort) {
      if (!ws.destroyed) ws.destroy();
    } else if (!ws.destroyed && !ws.writableEnded) {
      ws.end();
    }
  });
}

export type ByteRangeResult =
  | { kind: 'ignore' }
  | { kind: 'unsatisfiable' }
  | { kind: 'range'; start: number; end: number };

/**
 * ★ v1.21.0：单段 HTTP Range 解析纯函数（RFC 9110 §14.1.2）。
 *   - 非 bytes= / 多段（含逗号）/ 语法无效 → { kind: 'ignore' }（回落 200 整文件）
 *   - 越界 / bytes=-0 / start >= totalSize / start > end / 空文件 → { kind: 'unsatisfiable' }（416）
 *   - 合法单段（end 自动夹取 totalSize - 1）→ { kind: 'range', start, end }（206）
 */
export function parseByteRange(rangeHeader: string, totalSize: number): ByteRangeResult {
  const raw = String(rangeHeader ?? '').trim();
  if (!raw.toLowerCase().startsWith('bytes=')) return { kind: 'ignore' };
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(',')) return { kind: 'ignore' };
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m) return { kind: 'ignore' };
  const [, startStr, endStr] = m;
  if (!startStr && !endStr) return { kind: 'ignore' };

  if (!startStr && endStr) {
    // bytes=-suffix
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || totalSize <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'range', start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { kind: 'unsatisfiable' };

  if (!endStr) {
    // bytes=start-
    return { kind: 'range', start, end: totalSize - 1 };
  }

  // bytes=start-end
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || start > rawEnd) return { kind: 'unsatisfiable' };
  return { kind: 'range', start, end: Math.min(rawEnd, totalSize - 1) };
}
