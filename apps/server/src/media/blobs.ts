// blob 文件服务：头像原图/缩略图（DESIGN §13）
// 原图走文件系统，不进 SQLite
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDirs } from '../config.js';

const MIME: Record<string, string> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  // ★ v0.14：上传白名单里的非图片类型。以前这里没有它们，
  //   `POST /api/upload` 收得下 txt/md/pdf，`GET /api/blobs/:hash` 却 404 ——
  //   附件卡片点开是空的（验收当时只断言了「能传」，没断言「能取」）。
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  /**
   * ★ v1.9.0：`send_file` 一直能按原名写任意后缀（`turn.ts`），但这里只认图片与文档后缀，
   *   于是 agent 发一个 .py / .log / .sql 给人看，点下载直接 404。
   *   只补**不执行**的文本后缀，统一直出 `text/plain`：
   *   `.html/.htm/.svg/.xml` 故意**不补** —— 它们在同一源上能被当页面/资源执行。
   */
  '.py': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.css': 'text/plain; charset=utf-8',
  // ★ v1.21.0：视频理解首版白名单（MP4 / MOV / WebM）
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

export interface BlobFile {
  path: string;
  mime: string;
}

/**
 * hash 形如 abc123... 或 abc123...thumb
 *
 * ★ 2026-11-20 修的真 bug：writeBlob 把文件写在 `blobs/<hash 前 2 位>/<hash><ext>`（内容寻址分片），
 *   而 resolveBlob 只在 `blobs/` 平铺找 —— 两边对不上，写进去的图永远取不出来。
 *   因为此前只有预设头像（`preset:<slug>` 走静态资源，不进 blobs），所以没人踩到；
 *   这一轮做「拖拽发图」正好撞上。现在两边统一按分片路径找，并且**保留了平铺兜底**
 *   （老数据 / 手工丢进 blobs/ 的文件照样能读）。
 */
export function resolveBlob(hash: string, size: 'thumb' | 'full'): BlobFile | null {
  const dirs = ensureDirs();
  const safe = hash.replace(/[^a-zA-Z0-9._-]/g, '');
  const suffixes =
    size === 'thumb'
      ? ['.thumb.webp', '.sm.webp', '.webp', '.png', '.jpg', '.jpeg', '.gif']
      : ['.webp', '.png', '.jpg', '.jpeg', '.gif', '.orig.png', '.orig.webp', '.txt', '.md', '.json', '.csv', '.pdf', '.zip',
         // ★ v1.9.0：文本/代码后缀（`.html/.htm/.svg/.xml` 不在此列，见上面 MIME 注释）
         '.py', '.js', '.mjs', '.ts', '.tsx', '.sh', '.log', '.sql', '.yml', '.yaml', '.ps1', '.toml', '.css',
         // ★ v1.21.0：视频理解白名单
         '.mp4', '.mov', '.webm'];
  const shard = safe.slice(0, 2);
  for (const dir of [dirs.blobs, dirs.avatars]) {
    // 分片路径优先（writeBlob 写的就在这里），再回落到平铺（兼容旧数据）
    for (const base of [path.join(dir, shard), dir]) {
      for (const suf of suffixes) {
        const p = path.join(base, `${safe}${suf}`);
        if (fs.existsSync(p)) return { path: p, mime: MIME[path.extname(p)] ?? 'application/octet-stream' };
      }
    }
  }
  return null;
}

/**
 * ★ v1.17.4（5a）：附件 blob 的 additive 兜底解析（只用于 full）。
 *
 *   为什么要有：`send_file` 按原文件名后缀写 blob（`.html` / `.svg` / 无后缀 / 未知扩展都能写出来），
 *   但上面 `resolveBlob` 的后缀白名单故意不含它们 → 旧 `/api/blobs/:hash` 与新附件预览都 404。
 *   这里**不改 resolveBlob 的行为**，只在它返回 null 后，到同样的 blobs/avatars 分片 + 平铺目录里
 *   按文件名精确匹配 `safe` 或 `safe + '.' + …`；mime 沿用 MIME 表，未知/无后缀 → octet-stream。
 *   `.html` / `.svg` 不进 MIME 表，绝不会被回成 text/html / image/svg+xml。
 *
 *   路径安全：safe 仍是原 `replace(/[^a-zA-Z0-9._-]/g,'')`；原 hash 带路径分隔符或 `..` 直接拒；
 *   只返回普通文件（目录跳过）。调用方负责把它当**附件下载**（octet-stream + attachment），不能 inline。
 */
export function resolveBlobAny(hash: string): BlobFile | null {
  const hit = resolveBlob(hash, 'full');
  if (hit) return hit;
  const raw = String(hash ?? '');
  if (/[\\/]/.test(raw) || raw.includes('..')) return null;
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe || safe === '.' || safe === '..' || safe.includes('..')) return null;
  const dirs = ensureDirs();
  const shard = safe.slice(0, 2);
  for (const dir of [dirs.blobs, dirs.avatars]) {
    for (const base of [path.join(dir, shard), dir]) {
      let names: string[];
      try {
        names = fs.readdirSync(base);
      } catch {
        continue;
      }
      const exact = names.filter((n) => n === safe);
      const dotted = names.filter((n) => n.startsWith(safe + '.')).sort();
      for (const name of [...exact, ...dotted]) {
        const p = path.join(base, name);
        try {
          if (!fs.statSync(p).isFile()) continue;
        } catch {
          continue;
        }
        const ext = path.extname(p).toLowerCase();
        return { path: p, mime: MIME[ext] ?? 'application/octet-stream' };
      }
    }
  }
  return null;
}

export function blobPath(kind: 'blobs' | 'avatars', name: string): string {
  const dirs = ensureDirs();
  return path.join(dirs[kind], name);
}

/** 存一个 blob（内容寻址：sha256 前 2 位/全 hash） */
export function writeBlob(data: Buffer, ext: string): string {
  const dirs = ensureDirs();
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  const dir = path.join(dirs.blobs, hash.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, hash + ext);
  if (!fs.existsSync(file)) fs.writeFileSync(file, data);
  return hash;
}
