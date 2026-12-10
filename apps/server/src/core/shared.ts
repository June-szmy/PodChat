// 共享区（用户侧）：发布 / 直传 / 列表 / 预览 / 软删 + 索引 + 审计（DESIGN v0.14.5 §29.11）
//
// ★ 这个文件只管「用户这一半」：用户把文件放进 shared/、看得见、删得掉。
//   agent 侧仍然只读 —— `files.ts` 的 `resolvePath(..., 'write')` 对 shared/ 一律拒，
//   agent 往共享区发布自己的文件属于 v0.15 的跨 agent 工作区，**不在这里顺手开**。
//
// ★ 路径校验不新写一套：直接复用 `resolvePath`（splitVirtualPath + realpath）。
//   两套路径逻辑必然漂，而漂的那一天就是越权的那一天。
//
// ★ 索引当场写：`rememberFile` / `forgetFile`（agent_id='shared'）。
//   不能等启动扫描 —— 「拖进 shared 要等重启才搜得到」是 v0.14 的已知边界，
//   新入口继承它就会变成「刚传进去的文件 agent 搜不到」。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir, ensureDirs } from '../config.js';
import { decodeText, fileError, isFileError, logFileOp, resolvePath, RESERVED_NAMES, TEXT_EXTS, type DecodedText, type FileError } from './files.js';
import { PUBLISH_ROOT_NAME, publishDirOfRel, publishOwnerOfDir } from './publish.js';
import { forgetFile, indexOneFile } from './fileindex.js';
import { extFor, MAX_FILE_BYTES, MAX_IMAGE_BYTES, mimeOfExt } from '../media/upload.js';

/**
 * 文件名长度上限（按码点算，尽量保留扩展名）
 *
 * ★★ v0.14.6 修：**上传直接落 `shared/` 根，不再套一层 `uploads/`**。
 *   v0.14.5 把它藏在 `shared/uploads/` 里，于是 agent `list_dir('shared')` 只看到
 *   一个 `uploads` 目录、以为「共享区里有 1 项」，然后猜 `shared/test.md` → not found。
 *   用户的心智模型也很清楚：拖进 shared 根的东西就在 shared 根 —— app 上传应该长一样。
 */
export const SHARED_NAME_MAX = 120;
/** 文本预览读多少（再多就让人下载） */
export const SHARED_PREVIEW_BYTES = 64 * 1024;
/** 列表一次最多几条 */
export const SHARED_LIST_MAX = 500;

/**
 * 「经 app 上传的」判定：从审计日志尾部读 `shared_upload` 的路径集合。
 *
 * ★ 为什么不用目录前缀了：文件现在和用户拖进来的一样躺在根上，没有结构可分辨。
 * ★ 为什么读尾部 2MB：审计 10MB 轮转，更早的上传找不到来源就标「磁盘」——
 *   这只是个提示，不是权限判断，宁可靠不住也别为此加表（v0.14.5 明确不动 schema）。
 */
let auditIndex: { mtime: number; paths: Set<string> } | null = null;

function appUploadedPaths(): Set<string> {
  const file = path.join(dataDir(), 'audit', 'files.jsonl');
  try {
    const st = fs.statSync(file);
    if (auditIndex && auditIndex.mtime === st.mtimeMs) return auditIndex.paths;
    const start = Math.max(0, st.size - 2 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const paths = new Set<string>();
    for (const line of text.split('\n')) {
      if (!line.includes('shared_upload')) continue;
      try {
        const e = JSON.parse(line) as { op?: string; path?: string };
        if (e.op === 'shared_upload' && e.path) paths.add(String(e.path).toLowerCase());
      } catch {
        /* 半行 / 坏行跳过 */
      }
    }
    auditIndex = { mtime: st.mtimeMs, paths };
    return paths;
  } catch {
    return auditIndex?.paths ?? new Set<string>();
  }
}

/** 这个相对路径是不是「经 app 上传的」 */
export function sharedSourceOf(rel: string): 'app' | 'disk' {
  return appUploadedPaths().has(`shared/${rel}`.toLowerCase()) ? 'app' : 'disk';
}

/** 扩展名 → 粗分类（UI 上给图标用，不参与任何安全判断） */
export function sharedKindOf(name: string, isDir: boolean): string {
  if (isDir) return 'dir';
  const ext = path.extname(name).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.zip') return 'zip';
  return 'other';
}

/**
 * 净化一个用户上传的文件名。
 *
 * ★ 只净化、不抛错：用户拖进来的名字带冒号/问号是常事，直接 400 只会让人困惑。
 *   净化后的名字再过一遍 `splitVirtualPath`（真正的闸），两道都过才落盘。
 */
export function sanitizeSharedName(raw: string): string {
  let name = String(raw ?? '');
  // 取 basename：两种分隔符都要处理（用户可能从 Windows 路径名里粘过来）
  const parts = name.split(/[\\/]+/).filter((p) => p.length > 0);
  name = parts.length ? parts[parts.length - 1]! : '';
  // 控制字符 / Windows 非法字符
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '_');
  // Win32 会静默剥掉尾部点和空格
  name = name.replace(/[. ]+$/, '');
  name = name.trim();
  if (!name) return `file-${Date.now()}`;
  // 保留设备名加前缀（con.txt 也不行）
  const base = name.split('.')[0]!.toLowerCase();
  if (RESERVED_NAMES.has(base)) name = `_${name}`;
  /**
   * ★ v0.15.0：`agents` 是发布区的保留名。
   *   用户在 shared 根传一个叫 `agents` 的文件，会让所有 agent 的首次
   *   `mkdir shared/agents/<名字>` 直接 ENOTDIR（gemini 评审第 2 条）。
   */
  if (name.toLowerCase() === PUBLISH_ROOT_NAME) name = `${name} (2)`;
  // 截长：尽量保住扩展名
  const cps = [...name];
  if (cps.length > SHARED_NAME_MAX) {
    const ext = path.extname(name);
    const extCps = [...ext];
    if (extCps.length > 0 && extCps.length < 24) {
      name = cps.slice(0, SHARED_NAME_MAX - extCps.length).join('') + ext;
    } else {
      name = cps.slice(0, SHARED_NAME_MAX).join('');
    }
  }
  return name;
}

/** 同名冲突时往后找 `(2)`、`(3)`……；都撞了再加时间戳 */
function uniqueName(dirAbs: string, name: string): string {
  if (!fs.existsSync(path.join(dirAbs, name))) return name;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!fs.existsSync(path.join(dirAbs, candidate))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/** 把一个相对 shared/ 的路径解析成绝对路径（走 agent 那套闸）；'' = 根本身 */
export function resolveShared(rawRel: string, need: 'read' | 'list' = 'read'): { ok: true; rel: string; abs: string; key: string } | FileError {
  const rel = String(rawRel ?? '')
    .replace(/^[\\/]+/, '')
    .replace(/[\\/]+$/, '');
  const virtual = rel ? `shared/${rel}` : 'shared';
  const r = resolvePath('user', virtual, need);
  if (isFileError(r)) return r;
  return { ok: true, rel: r.rel, abs: r.abs, key: r.key };
}

function sha16(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

export interface StoredShared {
  ok: true;
  path: string;
  name: string;
  size: number;
  mime: string;
  deduped: boolean;
  url: string;
}

/**
 * 把一个字节流放进共享区。
 *
 * ★ 去重只在「同名 + 同内容」时生效：不同名的同内容仍然各存一份 ——
 *   用户给两份文件起不同名字是有意义的（比如两份不同用途的说明），
 *   按内容合并会让人「明明传了两个却只看到一个」。
 */
export function storeSharedFile(buf: Buffer, rawName: string, mimeHint?: string): StoredShared | FileError {
  if (buf.length === 0) return fileError('invalid_path', '空内容');
  const image = /^image\//.test(String(mimeHint ?? ''));
  // 双保险：路由已经判过白名单和大小，这里再按类型判一次上限
  if (buf.length > (image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
    return fileError('too_large', `太大：${buf.length} 字节`);
  }
  const dir = resolveShared('', 'list');
  if (isFileError(dir)) return dir;
  fs.mkdirSync(dir.abs, { recursive: true });

  let name = sanitizeSharedName(rawName);
  const mime = String(mimeHint ?? '') || mimeOfExt(path.extname(name));
  // 名字没扩展名 → 用 mime 补一个，否则下载回来没法双击打开
  if (!path.extname(name)) {
    const ext = extFor(mime);
    if (ext) name += ext;
  }

  const target = path.join(dir.abs, name);
  // 同名同内容 → 直接返回已有的那条
  try {
    if (fs.existsSync(target) && fs.statSync(target).size === buf.length) {
      const same = fs.readFileSync(target).equals(buf);
      if (same) {
        const rel = name;
        // 已有的那条可能没索引（用户手工放进去的），补一次
        indexOneFile('shared', target, `shared/${rel}`);
        return { ok: true, path: rel, name, size: buf.length, mime, deduped: true, url: sharedUrl(rel) };
      }
    }
  } catch {
    /* 读不出来就当没重过，照常写 */
  }
  name = uniqueName(dir.abs, name);
  const abs = path.join(dir.abs, name);
  const tmp = abs + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
  const rel = name;
  const hash = sha16(buf);
  logFileOp({ ts: Date.now(), agentId: 'user', op: 'shared_upload', path: `shared/${rel}`, bytes: buf.length, hash, result: 'ok' });
  indexOneFile('shared', abs, `shared/${rel}`);
  return { ok: true, path: rel, name, size: buf.length, mime, deduped: false, url: sharedUrl(rel) };
}

export function sharedUrl(rel: string): string {
  return `/api/files/shared/raw?path=${encodeURIComponent(rel)}`;
}

export interface SharedListEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
  kind: string;
  source: 'app' | 'disk';
  /**
   * v0.15.0：`shared/agents/<dir>/**` 的发布者。
   * 映射里有 → 「agent <dir>」；不在映射里（agent 已删） → 「agent <dir>（已删除）」。
   * ★ 按**路径段 + 映射**判，不靠审计尾部：审计是所有读写混写一个文件，
   *   发布区高频操作会很快把老记录顶出尾部 2MB（gemini 评审第 5 条）。
   */
  publisher?: string;
}

export interface SharedListing {
  ok: true;
  dir: string;
  parent: string | null;
  entries: SharedListEntry[];
  truncated: boolean;
}

/** 列一层（不递归）；目录在前、同类型按名字排 */
export function listSharedDir(rawDir: string): SharedListing | FileError {
  const r = resolveShared(rawDir, 'list');
  if (isFileError(r)) return r;
  if (!fs.existsSync(r.abs)) return fileError('not_found', `没有这个目录：shared/${r.rel}`);
  const st = fs.statSync(r.abs);
  if (!st.isDirectory()) return fileError('is_dir', `shared/${r.rel} 是文件，不是目录`);
  let dirents: fs.Dirent[] = [];
  try {
    dirents = fs.readdirSync(r.abs, { withFileTypes: true });
  } catch {
    return fileError('not_found', '目录读不出来');
  }
  const entries: SharedListEntry[] = [];
  for (const e of dirents) {
    if (e.name === '.tmp' || e.name.endsWith('.tmp')) continue;
    const abs = path.join(r.abs, e.name);
    const rel = r.rel ? `${r.rel}/${e.name}` : e.name;
    let s: fs.Stats;
    try {
      s = fs.statSync(abs);
    } catch {
      continue;
    }
    const pubDir = publishDirOfRel(rel);
    entries.push({
      name: e.name,
      path: rel,
      type: s.isDirectory() ? 'dir' : 'file',
      size: s.isDirectory() ? 0 : s.size,
      mtime: Math.floor(s.mtimeMs),
      kind: sharedKindOf(e.name, s.isDirectory()),
      source: sharedSourceOf(rel),
      ...(pubDir ? { publisher: publishOwnerOfDir(pubDir) ? `agent ${pubDir}` : `agent ${pubDir}（已删除）` } : {}),
    });
    if (entries.length >= SHARED_LIST_MAX) break;
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh');
  });
  return {
    ok: true,
    dir: r.rel,
    parent: r.rel ? r.rel.split('/').slice(0, -1).join('/') : null,
    entries,
    truncated: entries.length >= SHARED_LIST_MAX,
  };
}

export interface SharedFileInfo {
  ok: true;
  abs: string;
  rel: string;
  size: number;
  mtime: number;
  mime: string;
}

/** 解析一个要下载/预览的文件（必须是文件） */
export function sharedFileInfo(rawRel: string): SharedFileInfo | FileError {
  const r = resolveShared(rawRel, 'read');
  if (isFileError(r)) return r;
  if (!r.rel) return fileError('invalid_path', '要给一个文件路径，不是目录');
  if (!fs.existsSync(r.abs)) return fileError('not_found', `没有 shared/${r.rel}`);
  const s = fs.statSync(r.abs);
  if (s.isDirectory()) return fileError('is_dir', '这是目录，不能下载');
  return { ok: true, abs: r.abs, rel: r.rel, size: s.size, mtime: Math.floor(s.mtimeMs), mime: mimeOfExt(path.extname(r.abs)) };
}

/** 文本预览：只读前 64KB，超了标 truncated（别为一个预览把 32MB 读进内存） */
export function previewShared(rawRel: string): { ok: true; path: string; text: string; encoding: string; bytes: number; truncated: boolean } | FileError {
  const info = sharedFileInfo(rawRel);
  if (isFileError(info)) return info;
  const ext = path.extname(info.abs).toLowerCase();
  if (!TEXT_EXTS.has(ext)) return fileError('binary', '这是二进制文件，点下载吧（只有文本能预览）');
  const fd = fs.openSync(info.abs, 'r');
  let buf: Buffer;
  try {
    const len = Math.min(info.size, SHARED_PREVIEW_BYTES);
    buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
  } finally {
    fs.closeSync(fd);
  }
  /**
   * ★ v1.9.0：截断点落在半个汉字上时，不能因此判成 GBK。
   *   以前直接 `decodeText(buf)`：严格 UTF-8 解不开 → 试 GBK（几乎不抛）→ 返回 `gbk` + 一段乱码。
   *   现在先按「去掉尾部 1~3 字节」再严格解一遍 UTF-8，能解开就用它（尾部那半个字丢掉）。
   */
  const dec: DecodedText | FileError = (() => {
    if (info.size > buf.length) {
      for (let cut = 1; cut <= 3 && buf.length > cut; cut++) {
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - cut));
          return { text, encoding: 'utf-8', bytes: buf.length };
        } catch {
          /* 继续试下一个回退字节数 */
        }
      }
    }
    return decodeText(buf);
  })();
  if (isFileError(dec)) return dec;
  const text = dec.text;
  return { ok: true, path: `shared/${info.rel}`, text, encoding: dec.encoding, bytes: buf.length, truncated: info.size > buf.length };
}

/** 软删：移进 data/.trash/shared/；目录只能删空的 */
export function deleteShared(rawRel: string): { ok: true; path: string; trashedAs: string } | FileError {
  const r = resolveShared(rawRel, 'read');
  if (isFileError(r)) return r;
  if (!r.rel) return fileError('invalid_path', '不能删共享区根目录');
  if (!fs.existsSync(r.abs)) return fileError('not_found', `没有 shared/${r.rel}`);
  const s = fs.statSync(r.abs);
  /**
   * ★ v0.15.0：发布区（`shared/agents/<dir>/**`）是 agent 的产出、可再生，
   *   用户删也**真删**。理由：`.trash/shared` 既没上限也没清理口（`empty_trash` 只管 self），
   *   而 agent 是新高产源 —— 软删只会让回收站无限涨。
   * ★ 不写 `system_note`：这条接口没有 chatId，硬写只能猜一个群或往所有群刷屏。
   *   用户侧靠「前端二次确认（明确说永久删除）+ 审计」兑现「不静默」。
   */
  const publishDir = publishDirOfRel(r.rel);
  if (publishDir) {
    if (s.isDirectory()) {
      if (fs.readdirSync(r.abs).length > 0) return fileError('is_dir', '目录里还有文件，先删空再删目录');
      fs.rmdirSync(r.abs);
      forgetFile('shared', r.key);
      logFileOp({ ts: Date.now(), agentId: 'user', op: 'shared_delete', path: `shared/${r.rel}`, bytes: 0, result: 'ok' });
      return { ok: true, path: `shared/${r.rel}`, trashedAs: '' };
    }
    const size = s.size;
    fs.unlinkSync(r.abs);
    forgetFile('shared', r.key);
    logFileOp({ ts: Date.now(), agentId: 'user', op: 'shared_delete', path: `shared/${r.rel}`, bytes: size, result: 'ok' });
    return { ok: true, path: `shared/${r.rel}`, trashedAs: '' };
  }
  const dirs = ensureDirs();
  const trashDir = path.join(dirs.filesTrash, 'shared');
  fs.mkdirSync(trashDir, { recursive: true });
  let size = 0;
  if (s.isDirectory()) {
    if (fs.readdirSync(r.abs).length > 0) {
      return fileError('is_dir', '目录里还有文件，先删空再删目录');
    }
    fs.rmdirSync(r.abs);
    logFileOp({ ts: Date.now(), agentId: 'user', op: 'shared_delete', path: `shared/${r.rel}`, bytes: 0, result: 'ok' });
    return { ok: true, path: `shared/${r.rel}`, trashedAs: '' };
  }
  size = s.size;
  const stamp = Date.now();
  const hash6 = crypto.createHash('sha256').update(r.abs + stamp).digest('hex').slice(0, 6);
  const base = r.rel.replace(/[\\/]+/g, '_');
  const name = `${base}.${stamp}.${hash6}`;
  fs.renameSync(r.abs, path.join(trashDir, name));
  forgetFile('shared', r.key);
  logFileOp({ ts: Date.now(), agentId: 'user', op: 'shared_delete', path: `shared/${r.rel}`, bytes: size, result: 'ok' });
  return { ok: true, path: `shared/${r.rel}`, trashedAs: name };
}

/** 共享区占用（UI 上显示一句「共享区共 N 个文件 / X MB」；不设配额） */
export function sharedUsage(): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  /**
   * ★ v1.9.0：同步全树 walk 的三处收紧（它在 `GET /api/files/shared` / 共享列表的请求路径上）。
   *   ① `statSync` → `lstatSync`，并**显式跳过**符号链接 / junction：
   *      以前跟着链接走，`shared/` 里一个自环 junction 就会递归到栈溢出（RangeError 还被 catch 吞掉）。
   *   ② 加 `visited`（按 realpath 去重）与深度上限 64，环与超深树都在这里收住。
   *   ③ 正常树的口径不变（`.tmp` 仍跳过、不设配额）。
   */
  const MAX_DEPTH = 64;
  const visited = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.endsWith('.tmp')) continue;
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      try {
        const s = fs.lstatSync(abs);
        if (s.isSymbolicLink()) continue;
        if (s.isDirectory()) walk(abs, depth + 1);
        else {
          files += 1;
          bytes += s.size;
        }
      } catch {
        /* ignore */
      }
    }
  };
  const root = resolveShared('', 'list');
  if (!isFileError(root)) walk(root.abs, 0);
  return { files, bytes };
}
