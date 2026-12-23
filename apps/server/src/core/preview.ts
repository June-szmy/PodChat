// 文件预览 / 原文件下载（v0.18.0）
//
// 为什么单独一个文件：预览是**新的用户读面**（以前用户只能看共享区），
// 三个根都要过同一套沙盒判定，所以把「虚拟路径 → 能看什么」收在一处。
//
// ★ 几条定死的口径（v0.18 两轮评审）：
//   ① `self/` 必须带 agent（不猜归属）；shared/extra 不需要；
//   ② 预览一律 `inline` + `nosniff`，**不渲染 HTML / SVG**（`.html` / `.svg` 只给下载）；
//   ③ 文本只取前 64KB（按字节判，不按 4MB 判大文件）；pdf 走 v0.17.2 的抽取与缓存；
//   ④ 用户浏览**不写审计**（审计是「agent 动过什么」的账本）—— 只有限流被拦时打一行进程日志。
//
// ★ v1.17.4（5a）：附件 blob 预览与虚拟路径预览共用同一份判型 / 文本头 / PDF 抽取（`previewTarget`）。
//   附件源没有虚拟路径：响应 `path` 只是来源标识 `attachment:<messageId>/<index>`，下载走 `/api/blobs/<hash>`。
//   类型只看落盘文件的实际扩展名，**不采信前端附件 name / mime**。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { formatPathOutsidePrefixError, isFileError, resolvePath, TEXT_EXTS, fileError, type FileError, type ResolvedPath } from './files.js';
import { extractPdfText } from './pdftext.js';
import { resolveBlob, resolveBlobAny } from '../media/blobs.js';

/** 文本预览上限：64KB（够看一屏多的正文，又不至于把浏览器卡住） */
export const PREVIEW_TEXT_BYTES = 64 * 1024;
/** 图片预览上限：10MB（再大只给下载） */
export const PREVIEW_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface PreviewOk {
  ok: true;
  path: string;
  name: string;
  kind: 'text' | 'pdf' | 'image' | 'binary';
  /** 给前端的 MIME（binary 一律 application/octet-stream） */
  mime: string;
  bytes: number;
  /** 文本 / pdf 预览正文（前 64KB） */
  text?: string;
  encoding?: string;
  truncated?: boolean;
  /** pdf 页数信息 */
  pages?: number;
  totalPages?: number;
  /** 原文件地址（图片 src / 下载都用这个） */
  downloadUrl: string;
  /** 一句话告诉前端「为什么不给预览」 */
  note?: string;
}

export type PreviewResult = PreviewOk | FileError;

/** `self/...` 必须带 agent；shared/extra 用这个占位 id（resolvePath 只拿它拼 self 的根） */
const NO_AGENT = 'user';

function rootOf(virtual: string): 'self' | 'shared' | 'extra' | null {
  const head = String(virtual ?? '')
    .trim()
    .split(/[\\/]+/)[0]
    ?.toLowerCase();
  if (head === 'self' || head === 'shared' || head === 'extra') return head;
  return null;
}

function resolveForUser(rawPath: string, opts: { agent?: string }): { r: ResolvedPath; root: 'self' | 'shared' | 'extra'; agentId: string } | FileError {
  const root = rootOf(rawPath);
  if (!root) return formatPathOutsidePrefixError(rawPath);
  if (root === 'self' && !opts.agent) {
    return fileError('invalid_path', '看 self/ 里的文件要带 agent（不猜归属 —— 每个 agent 都有自己的 self/）');
  }
  const agentId = root === 'self' ? String(opts.agent) : NO_AGENT;
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  return { r, root, agentId };
}

function downloadUrlOf(r: ResolvedPath, root: string, agentId: string): string {
  return `/api/files/raw?path=${encodeURIComponent(r.display)}${root === 'self' ? `&agent=${encodeURIComponent(agentId)}` : ''}`;
}

/** 落盘文件 → 预览的共用输入；path 是响应里的来源标识（虚拟路径或 attachment:<id>/<index>） */
interface PreviewTarget {
  path: string;
  name: string;
  abs: string;
  bytes: number;
  downloadUrl: string;
}

/**
 * ★ v1.17.4（5a）：虚拟路径与附件 blob 两个来源**共用这一份判型与渲染数据**。
 *   - 扩展名只从**落盘文件**取（`path.extname(t.abs)`），不看 name / mime；
 *   - `.html` / `.svg` / 无后缀 / 未知扩展一律 `binary` + 只给下载；
 *   - 文本前 64KiB（UTF-8 截断边界由 readHeadText 收在不完整字符之前）；图片 ≤10MB；PDF 抽文本。
 */
async function previewTarget(t: PreviewTarget): Promise<PreviewResult> {
  const ext = path.extname(t.abs).toLowerCase();
  if (ext === '.pdf') {
    const ex = await extractPdfText(t.abs);
    if (!ex.ok) return fileError(ex.code, ex.error);
    const text = ex.text.length > PREVIEW_TEXT_BYTES ? ex.text.slice(0, PREVIEW_TEXT_BYTES) : ex.text;
    return {
      ok: true,
      path: t.path,
      name: t.name,
      kind: 'pdf',
      mime: 'application/pdf',
      bytes: t.bytes,
      text,
      encoding: 'pdf',
      truncated: ex.text.length > PREVIEW_TEXT_BYTES,
      pages: ex.pages,
      totalPages: ex.totalPages,
      downloadUrl: t.downloadUrl,
    };
  }
  if (IMAGE_EXT[ext]) {
    if (t.bytes > PREVIEW_IMAGE_BYTES) {
      return {
        ok: true,
        path: t.path,
        name: t.name,
        kind: 'binary',
        mime: 'application/octet-stream',
        bytes: t.bytes,
        downloadUrl: t.downloadUrl,
        note: `图片 ${(t.bytes / 1024 / 1024).toFixed(1)}MB，超过 10MB，只给下载`,
      };
    }
    return { ok: true, path: t.path, name: t.name, kind: 'image', mime: IMAGE_EXT[ext]!, bytes: t.bytes, downloadUrl: t.downloadUrl };
  }
  // ★ `.html` / `.svg` 一律不给内容预览（只给下载）—— 即使它们能当文本读。
  //   理由：预览是「一个新的渲染面」，今天渲染成 <pre>，明天有人加个 innerHTML 就是 XSS。
  if (ext === '.html' || ext === '.svg') {
    return {
      ok: true,
      path: t.path,
      name: t.name,
      kind: 'binary',
      mime: 'application/octet-stream',
      bytes: t.bytes,
      downloadUrl: t.downloadUrl,
      note: `${ext} 不给预览（防存储型 XSS），只给下载`,
    };
  }
  if (TEXT_EXTS.has(ext)) {
    const head = readHeadText(t.abs, t.bytes);
    if (isFileError(head)) return head;
    return {
      ok: true,
      path: t.path,
      name: t.name,
      kind: 'text',
      mime: 'text/plain; charset=utf-8',
      bytes: t.bytes,
      text: head.text,
      encoding: head.encoding,
      truncated: head.truncated,
      downloadUrl: t.downloadUrl,
    };
  }
  return {
    ok: true,
    path: t.path,
    name: t.name,
    kind: 'binary',
    mime: 'application/octet-stream',
    bytes: t.bytes,
    downloadUrl: t.downloadUrl,
    note: ext === '.html' || ext === '.svg' ? `${ext} 不给预览（防存储型 XSS），只给下载` : '这个类型不支持预览，只给下载',
  };
}

/** 预览（异步：pdf 要进 worker 抽文本） */
export async function previewFile(rawPath: string, opts: { agent?: string } = {}): Promise<PreviewResult> {
  const res = resolveForUser(rawPath, opts);
  if (isFileError(res)) return res;
  const { r, root, agentId } = res;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}`);
  }
  if (st.isDirectory()) return fileError('is_dir', `${r.display} 是目录，用目录树看`);
  return previewTarget({ path: r.display, name: path.basename(r.abs), abs: r.abs, bytes: st.size, downloadUrl: downloadUrlOf(r, root, agentId) });
}

/**
 * ★ v1.17.4（5a）：附件 blob 预览（只读；路由已先验 message/index/chat）。
 *
 *   找落盘：先 `resolveBlob(hash,'full')`（既有行为）；null 再 `resolveBlobAny(hash)` 兜底那些
 *   resolveBlob 后缀白名单之外的落盘 blob（`.html` / `.svg` / 无后缀 / 未知扩展，send_file 会写出来）。
 *   仍找不到（或不是普通文件）→ null，调用方回 404。
 *   响应 `path` 用来源标识 `attachment:<messageId>/<index>`，**不是**可给 `/api/files/*` 用的虚拟路径。
 */
export async function previewAttachmentBlob(src: { hash: string; path: string; name?: string }): Promise<PreviewResult | null> {
  const file = resolveBlob(src.hash, 'full') ?? resolveBlobAny(src.hash);
  if (!file) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(file.path);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const given = typeof src.name === 'string' ? src.name : '';
  const name = given.trim() ? given : path.basename(file.path);
  const downloadUrl = `/api/blobs/${encodeURIComponent(src.hash)}`;
  return previewTarget({ path: src.path, name, abs: file.path, bytes: st.size, downloadUrl });
}

/** 给 `/api/files/raw` 用：只回「能不能读 + 真实路径 + MIME」，内容由路由流式回 */
export function resolveRawFile(rawPath: string, opts: { agent?: string } = {}): { ok: true; abs: string; name: string; mime: string; size: number; inline: boolean } | FileError {
  const res = resolveForUser(rawPath, opts);
  if (isFileError(res)) return res;
  const { r } = res;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}`);
  }
  if (st.isDirectory()) return fileError('is_dir', `${r.display} 是目录`);
  const ext = path.extname(r.abs).toLowerCase();
  /**
   * ★ 四条 MIME 口径：
   *   · 四种图片 → image/*，inline；
   *   · `.html` / `.svg` → **text/plain + attachment**（下载口也防 XSS）；
   *   · 其它文本扩展名 → text/plain，inline；
   *   · 其余 → octet-stream + attachment。
   */
  const isImage = !!IMAGE_EXT[ext] && st.size <= PREVIEW_IMAGE_BYTES;
  const isHtmlLike = ext === '.html' || ext === '.svg';
  const isText = TEXT_EXTS.has(ext) && !isHtmlLike;
  const mime = isImage
    ? IMAGE_EXT[ext]!
    : isHtmlLike || isText
      ? 'text/plain; charset=utf-8'
      : ext === '.pdf'
        ? 'application/pdf'
        : 'application/octet-stream';
  return { ok: true, abs: r.abs, name: path.basename(r.abs), mime, size: st.size, inline: (isImage || isText || ext === '.pdf') && !isHtmlLike };
}

/**
 * 截断头部末尾最多 3 个字节若落在 UTF-8 多字节序列中间，就丢掉这半个字符（不产出 U+FFFD）。
 * ★ v1.17.4（5a）#7「UTF-8/中文边界不碎字」：只在 truncated 时调用；完整文件不动。
 */
function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  for (let back = 1; back <= 3 && back <= buf.length; back++) {
    const b = buf[buf.length - back]!;
    if ((b & 0xc0) === 0x80) continue; // 续字节：继续往前找首字节
    let need = 0;
    if ((b & 0xe0) === 0xc0) need = 2;
    else if ((b & 0xf0) === 0xe0) need = 3;
    else if ((b & 0xf8) === 0xf0) need = 4;
    else return buf; // ASCII / 非法首字节：不动
    return need > back ? buf.subarray(0, buf.length - back) : buf;
  }
  return buf;
}

/** 读文件头部的文本（≤64KB）；截断时用宽松解码，避免把边界上的半个汉字解成乱码 */
function readHeadText(abs: string, size: number): { text: string; encoding: string; truncated: boolean } | FileError {
  const take = Math.min(size, PREVIEW_TEXT_BYTES);
  let buf: Buffer;
  try {
    if (take >= size) buf = fs.readFileSync(abs);
    else {
      const fd = fs.openSync(abs, 'r');
      try {
        buf = Buffer.alloc(take);
        fs.readSync(fd, buf, 0, take, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return fileError('not_found', '文件读不到了');
  }
  if (buf.subarray(0, 4096).includes(0)) return fileError('binary', '这是二进制文件，不是文本');
  const truncated = size > take;
  const decodeBuf = truncated ? trimIncompleteUtf8Tail(buf) : buf;
  try {
    const text = new TextDecoder('utf-8', { fatal: !truncated }).decode(decodeBuf);
    return { text, encoding: 'utf-8', truncated };
  } catch {
    /* 不是 utf-8，试 gbk */
  }
  try {
    const text = new TextDecoder('gbk').decode(decodeBuf);
    return { text, encoding: 'gbk', truncated };
  } catch {
    return fileError('encoding_unknown', '这个文件认不出编码（试过 utf-8 / gbk），只能下载');
  }
}
