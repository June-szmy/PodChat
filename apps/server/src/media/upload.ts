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

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 头像/图片 5MB（DESIGN §11.1）
export const MAX_FILE_BYTES = 32 * 1024 * 1024; // 普通附件跟 Fastify bodyLimit 对齐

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
