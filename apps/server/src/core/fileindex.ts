// 文件索引：元数据 + 分块 + FTS + 检索（DESIGN v0.14 §8.2 的第二张表）
//
// ★ 为什么索引跟文件生命周期绑得这么紧：
//   v0.14 让长回复落到文件里，如果这些文件搜不到，那就等于把最有信息量的内容
//   移出了「可检索、可沉淀」这套体系 —— 那正是千问第四轮提的架构级风险。
//
// ★ 索引的可见性**继承源文件**（§3.1）：
//   `self/` 的块跟着 `self/` 跨群（不按 chat 过滤）；`shared/` 的块全局可搜。
//   两处答案必须一致，否则路径校验就白做了（第三条侧门）。
//
// ★ 生命周期（§8.2 表）：写覆盖→旧块全删重建；软删→立即摘索引；
//   `.tmp` 与 `.trash` 不索引；`shared/` 里用户原地改文件靠 mtime+size 懒判定。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDb } from '../db/index.js';
import { decodeText, isFileError, TEXT_EXTS, selfRoot, sharedRoot, safeAgentId } from './files.js';
import { PUBLISH_ROOT_NAME, publishConflictOf } from './publish.js';
import { ulid } from './ulid.js';

/** 每块大概多少行 / 多少字节（1~2KB） */
const CHUNK_LINES = 200;
const CHUNK_BYTES = 1800;

interface FileRow {
  id: string;
  agent_id: string;
  path: string;
  display_path: string;
  generation: number;
  size: number;
  mtime: number;
  hash: string | null;
  encoding: string | null;
  deleted: number;
}

function nowMs(): number {
  return Date.now();
}

/**
 * 把一批写入塞进一个事务。
 *
 * ★★ v0.14.6 修的真性能问题：之前每个 chunk 都是**一条独立的隐式事务**
 *   （SQLite 默认每条语句一次 fsync）。实测：`docs/` 59 个文件、161 个 chunk 的
 *   一个大文件 = 4.3 秒，59 个文件合计 **38 秒** —— 而且它是同步的，
 *   整个服务在这 38 秒里**不响应任何请求**（挂个只读区像卡死）。
 *   包进事务之后是毫秒级。
 *
 * ★ 支持嵌套：`rememberFile` 自己开事务，启动扫描也会开一个大事务；
 *   内层看到 txDepth>0 就直接跑，不再 BEGIN（SQLite 不支持嵌套事务）。
 */
let txDepth = 0;

export function withTx<T>(fn: () => T): T {
  if (txDepth > 0) return fn();
  const db = getDb();
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch {
    // 拿不到写锁（另一个连接在写）就别硬套事务，退回原行为
    return fn();
  }
  txDepth += 1;
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    txDepth -= 1;
  }
}

/** 把文本切成带行号范围的块 */
export function chunkText(text: string): { idx: number; lineStart: number; lineEnd: number; text: string }[] {
  const lines = text.split(/\r?\n/);
  const out: { idx: number; lineStart: number; lineEnd: number; text: string }[] = [];
  let cur: string[] = [];
  let start = 1;
  let bytes = 0;
  let idx = 0;
  const flush = (endLine: number): void => {
    if (cur.length === 0) return;
    out.push({ idx, lineStart: start, lineEnd: endLine, text: cur.join('\n') });
    idx += 1;
    cur = [];
    bytes = 0;
    start = endLine + 1;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (cur.length > 0 && (cur.length >= CHUNK_LINES || bytes + lineBytes > CHUNK_BYTES)) flush(i);
    cur.push(line);
    bytes += lineBytes;
  }
  flush(lines.length);
  return out;
}

function liveRow(agentId: string, pathKey: string): FileRow | undefined {
  return getDb()
    .prepare('SELECT * FROM files WHERE agent_id=? AND path=? AND deleted=0 ORDER BY generation DESC LIMIT 1')
    .get(agentId, pathKey) as unknown as FileRow | undefined;
}

function maxGeneration(agentId: string, pathKey: string): number {
  const row = getDb().prepare('SELECT MAX(generation) AS g FROM files WHERE agent_id=? AND path=?').get(agentId, pathKey) as { g?: number | null } | undefined;
  return Number(row?.g ?? 0);
}

function dropChunks(fileId: string): void {
  const db = getDb();
  const ids = db.prepare('SELECT id FROM file_chunks WHERE file_id=?').all(fileId) as unknown as { id: number }[];
  const del = db.prepare('DELETE FROM file_text_fts WHERE rowid=?');
  for (const r of ids) del.run(r.id);
  db.prepare('DELETE FROM file_chunks WHERE file_id=?').run(fileId);
}

function addChunks(fileId: string, text: string): number {
  const db = getDb();
  const chunks = chunkText(text);
  const insChunk = db.prepare('INSERT INTO file_chunks (file_id, chunk_idx, line_start, line_end, text) VALUES (?,?,?,?,?)');
  const insFts = db.prepare('INSERT INTO file_text_fts (rowid, text) VALUES (?, ?)');
  for (const c of chunks) {
    const r = insChunk.run(fileId, c.idx, c.lineStart, c.lineEnd, c.text);
    insFts.run(Number(r.lastInsertRowid), c.text);
  }
  return chunks.length;
}

/**
 * 记住一个文件：更新元数据 + 重建分块索引。
 * ★ `text` 为 null 表示「只记元数据、不索引内容」（二进制 / 非文本扩展名）。
 * ★ v0.14.6：包一层事务 —— 161 个 chunk 一条条 autocommit 的话要 4 秒多（见 withTx 注释）。
 */
export function rememberFile(input: {
  agentId: string;
  pathKey: string;
  display: string;
  text: string | null;
  size: number;
  mtime: number;
  hash: string;
  encoding?: string | null;
}): { fileId: string; generation: number; chunks: number } {
  return withTx(() => {
    const db = getDb();
    const now = nowMs();
    const live = liveRow(input.agentId, input.pathKey);
    if (live) {
      db.prepare('UPDATE files SET size=?, mtime=?, hash=?, encoding=?, deleted=0, updated_at=? WHERE id=?').run(
        input.size,
        input.mtime,
        input.hash,
        input.encoding ?? null,
        now,
        live.id,
      );
      dropChunks(live.id);
      const chunks = input.text === null ? 0 : addChunks(live.id, input.text);
      return { fileId: live.id, generation: live.generation, chunks };
    }
    const generation = maxGeneration(input.agentId, input.pathKey) + 1;
    const id = ulid();
    db.prepare(
      `INSERT INTO files (id, agent_id, path, display_path, generation, size, mtime, hash, encoding, deleted, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(id, input.agentId, input.pathKey, input.display, generation, input.size, input.mtime, input.hash, input.encoding ?? null, now, now);
    const chunks = input.text === null ? 0 : addChunks(id, input.text);
    return { fileId: id, generation, chunks };
  });
}

/** 软删 / 真删之后摘索引（幂等） */
export function forgetFile(agentId: string, pathKey: string): number {
  return withTx(() => {
    const db = getDb();
    const live = liveRow(agentId, pathKey);
    if (!live) return 0;
    dropChunks(live.id);
    db.prepare('UPDATE files SET deleted=1, updated_at=? WHERE id=?').run(nowMs(), live.id);
    return 1;
  });
}

/** 索引里这个 agent 现有多少条活文件 */
export function countIndexed(agentId: string): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM files WHERE agent_id=? AND deleted=0').get(agentId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** 该 agent 最近写/改的文件（给 L1 摘要和 UI 用） */
export function recentFiles(agentId: string, limit = 10): { path: string; display: string; size: number; mtime: number }[] {
  const rows = getDb()
    .prepare("SELECT path, display_path, size, mtime FROM files WHERE agent_id=? AND deleted=0 AND path LIKE 'self/%' ORDER BY mtime DESC LIMIT ?")
    .all(agentId, limit) as unknown as { path: string; display_path: string; size: number; mtime: number }[];
  return rows.map((r) => ({ path: r.path, display: r.display_path, size: r.size, mtime: r.mtime }));
}

// ---------------------------------------------------------------- 检索

export interface FileHit {
  path: string;
  lineStart: number;
  lineEnd: number;
  snippet: string;
  chunkIdx: number;
  score?: number;
}

/**
 * 查文件索引。
 * ★ 可见性：自己的 `self/`（agentId）+ 全局 `shared/`；`scope` 再细分。
 * ★ 二字查询走 LIKE（trigram 对 <3 字返回空，和 messages 检索同一套双路口径）。
 */
export function searchFileIndex(input: {
  agentId: string;
  query: string;
  scope?: 'self' | 'shared' | 'extra' | 'all';
  limit?: number;
}): { ok: true; hits: FileHit[]; total: number } {
  const db = getDb();
  const q = String(input.query ?? '').trim();
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 8)), 30);
  if (!q) return { ok: true, hits: [], total: 0 };
  const scope = input.scope ?? 'all';
  // ★ v0.14.6：`extra` 是用户挂的额外只读区。可见性口径和路径一致：
  //   能读到的（self / shared / extra）就搜得到，一条都不多。
  const agents =
    scope === 'self' ? [input.agentId] : scope === 'shared' ? ['shared'] : scope === 'extra' ? ['extra'] : [input.agentId, 'shared', 'extra'];
  const inPlaceholders = agents.map(() => '?').join(',');

  let rows: { file_id: string; chunk_idx: number; line_start: number; line_end: number; text: string; path: string; display_path: string; score: number }[] = [];
  const scopeFilter = `f.deleted=0 AND f.agent_id IN (${inPlaceholders})`;
  const chars = [...q].length;
  try {
    if (chars >= 3) {
      const term = `"${q.replace(/"/g, '""')}"`;
      rows = db
        .prepare(
          `SELECT c.file_id, c.chunk_idx, c.line_start, c.line_end, c.text, f.path, f.display_path, bm25(file_text_fts) AS score
             FROM file_text_fts t
             JOIN file_chunks c ON c.id = t.rowid
             JOIN files f ON f.id = c.file_id
            WHERE file_text_fts MATCH ? AND ${scopeFilter}
            ORDER BY score LIMIT ?`,
        )
        .all(term, ...agents, limit) as unknown as typeof rows;
    } else {
      rows = db
        .prepare(
          `SELECT c.file_id, c.chunk_idx, c.line_start, c.line_end, c.text, f.path, f.display_path, 0 AS score
             FROM file_chunks c
             JOIN files f ON f.id = c.file_id
            WHERE c.text LIKE ? AND ${scopeFilter}
            ORDER BY f.mtime DESC LIMIT ?`,
        )
        .all(`%${q}%`, ...agents, limit) as unknown as typeof rows;
    }
  } catch {
    rows = [];
  }

  const hits: FileHit[] = rows.map((r) => {
    const flat = r.text.replace(/\s+/g, ' ');
    const at = flat.toLowerCase().indexOf(q.toLowerCase());
    const start = Math.max(0, at - 60);
    const snippet = (at >= 0 ? flat.slice(start, start + 200) : flat.slice(0, 200)).trim();
    return { path: r.path, lineStart: r.line_start, lineEnd: r.line_end, snippet, chunkIdx: r.chunk_idx, score: Number(r.score ?? 0) };
  });
  return { ok: true, hits, total: hits.length };
}

// ---------------------------------------------------------------- 扫描

function walkFiles(root: string, out: { abs: string; rel: string }[], base = '', skipDir?: (name: string, rel: string) => boolean): void {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === '.tmp') continue;
    const abs = path.join(root, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (skipDir && skipDir(e.name, rel)) continue;
      walkFiles(abs, out, rel, skipDir);
    } else if (e.isFile() && !e.name.endsWith('.tmp')) out.push({ abs, rel });
  }
}

/**
 * 给一个已落盘的文件补索引（启动扫描 / 共享区上传共用同一套）。
 *
 * ★ 抽出来的原因：v0.14.5 要求「传进共享区当场就能搜到」，而原来这套逻辑
 *   只活在 `sweepFileIndex` 里面。复制一份必然漂 —— 两处口径不一致的那天，
 *   就是「搜得到但点开 404」的那天。
 */
export function indexOneFile(agentId: string, abs: string, relWithRoot: string): { indexed: boolean; chunks: number } {  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    return { indexed: false, chunks: 0 };
  }
  const ext = path.extname(abs).toLowerCase();
  let text: string | null = null;
  let encoding: string | null = null;
  if (TEXT_EXTS.has(ext) && st.size <= 2 * 1024 * 1024) {
    try {
      const dec = decodeText(fs.readFileSync(abs));
      if (!isFileError(dec)) {
        text = dec.text;
        encoding = dec.encoding;
      }
    } catch {
      /* ignore */
    }
  }
  let hash = '';
  try {
    hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16);
  } catch {
    /* ignore */
  }
  const r = rememberFile({
    agentId,
    pathKey: relWithRoot.toLowerCase(),
    display: relWithRoot,
    text,
    size: st.size,
    mtime: Math.floor(st.mtimeMs),
    hash,
    encoding,
  });
  return { indexed: true, chunks: r.chunks };
}

/**
 * 启动时 / 列表时扫一遍磁盘，把索引补齐。
 *
 * ★ 为什么需要它（千问第四条）：v0.14 唯一的公开路径就是「用户往 shared/ 拖文件」，
 *   没有上传事件、没有 watcher。不扫的话，拖进去的文件**永远搜不到**。
 */
export function sweepFileIndex(agentIds: string[]): { indexed: number; removed: number; scanned: number } {
  let indexed = 0;
  let removed = 0;
  let scanned = 0;

  const sweepOne = (agentId: string, root: string, prefix: 'self' | 'shared'): void => {
    const files: { abs: string; rel: string }[] = [];
    /**
     * ★ v0.15.0：`shared/agents/<dir>/` 里**大小写变体冲突**的目录不索引。
     *   读侧在 `resolvePath` 里也拒（`publish_dir_conflict`）—— 两边必须同一个答案，
     *   否则就是「读得到、搜不到」/「搜得到、读不到」。
     */
    const skip = prefix === 'shared' ? (name: string, rel: string) => {
      const seg = rel.split('/');
      return seg.length === 2 && seg[0]!.toLowerCase() === PUBLISH_ROOT_NAME && publishConflictOf(name) !== null;
    } : undefined;
    walkFiles(root, files, '', skip);
    const seen = new Set<string>();
    for (const f of files) {
      scanned += 1;
      const key = `${prefix}/${f.rel}`.toLowerCase();
      seen.add(key);
      let st: fs.Stats;
      try {
        st = fs.statSync(f.abs);
      } catch {
        continue;
      }
      const live = liveRow(agentId, key);
      if (live && live.size === st.size && live.mtime === Math.floor(st.mtimeMs)) continue; // 没变，跳过
      if (indexOneFile(agentId, f.abs, `${prefix}/${f.rel}`).indexed) indexed += 1;
    }
    // 磁盘上没了的活条目 → 摘索引
    const liveRows = getDb().prepare("SELECT path, id FROM files WHERE agent_id=? AND deleted=0 AND path LIKE ?").all(agentId, `${prefix}/%`) as unknown as { path: string; id: string }[];
    for (const r of liveRows) {
      if (!seen.has(r.path)) {
        forgetFile(agentId, r.path);
        removed += 1;
      }
    }
  };

  for (const id of agentIds) {
    const safe = safeAgentId(id);
    if (!safe) continue;
    fs.mkdirSync(selfRoot(safe), { recursive: true });
    withTx(() => sweepOne(safe, selfRoot(safe), 'self'));
  }
  fs.mkdirSync(sharedRoot(), { recursive: true });
  withTx(() => sweepOne('shared', sharedRoot(), 'shared'));
  return { indexed, removed, scanned };
}

// ---------------------------------------------------------------- 额外只读区（v0.14.6）

/** 扫额外只读区时要跳过的目录名：这些扫进去只会让启动变慢、索引变噪 */
const EXTRA_SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '.trash', '.tmp', '__pycache__', 'dist', 'build']);
/** 单次扫描每个只读区最多看多少文件（大目录靠 read_file 现读，不靠索引） */
const EXTRA_SCAN_MAX_FILES = 5000;
/**
 * 单次扫描最多索引多少字节的文本。
 * ★ 索引是**同步**的（阻塞事件循环）：实测每 MB 文本约 1 秒。
 *   不设上限的话，挂一个 200MB 的文档盘会把服务卡住两分钟。
 *   超了就只索引前一部分，`truncated=true` 让 UI 说清楚。
 */
const EXTRA_SCAN_MAX_TEXT_BYTES = 4 * 1024 * 1024;

function walkExtra(root: string, out: { abs: string; rel: string }[], base = ''): void {
  if (out.length >= EXTRA_SCAN_MAX_FILES) return;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= EXTRA_SCAN_MAX_FILES) return;
    if (e.name.startsWith('.') && e.isDirectory()) continue;
    if (EXTRA_SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(root, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) walkExtra(abs, out, rel);
    else if (e.isFile() && !e.name.endsWith('.tmp')) out.push({ abs, rel });
  }
}

/**
 * 扫额外只读区（用户在设置里挂的本机目录）→ 索引成 `extra/<别名>/...`。
 *
 * ★ 什么时候跑：启动时 + 每次改配置 / 点「重新扫描」。
 *   不挂 watcher：外面目录天天变，监听成本比「点一下」高；`read_file` 永远读实时磁盘。
 * ★ 别名被删掉的那些索引行必须一起摘掉 —— 否则会「搜得到、读不到」，
 *   那正是 v0.14 设计里最忌讳的一类漏洞。
 */
export function sweepExtraRoots(roots: { alias: string; path: string }[]): {
  indexed: number;
  removed: number;
  scanned: number;
  truncated: boolean;
} {
  // ★ 一个事务包全程：不然每个 chunk 一次 autocommit，挂一个文档目录要三十多秒（见 withTx）
  return withTx(() => {
    let indexed = 0;
    let removed = 0;
    let scanned = 0;
    let textBytes = 0;
    let truncated = false;
    const seen = new Set<string>();
    for (const root of roots) {
      const files: { abs: string; rel: string }[] = [];
      walkExtra(root.path, files);
      for (const f of files) {
        scanned += 1;
        const key = `extra/${root.alias}/${f.rel}`.toLowerCase();
        seen.add(key);
        let st: fs.Stats;
        try {
          st = fs.statSync(f.abs);
        } catch {
          continue;
        }
        if (st.size > 2 * 1024 * 1024) continue; // 大文件不进全文索引（read_file 仍可读）
        const live = liveRow('extra', key);
        if (live && live.size === st.size && live.mtime === Math.floor(st.mtimeMs)) continue;
        if (textBytes + st.size > EXTRA_SCAN_MAX_TEXT_BYTES) {
          truncated = true;
          continue;
        }
        if (indexOneFile('extra', f.abs, `extra/${root.alias}/${f.rel}`).indexed) {
          indexed += 1;
          textBytes += st.size;
        }
      }
    }
    const liveRows = getDb().prepare("SELECT path FROM files WHERE agent_id='extra' AND deleted=0").all() as unknown as { path: string }[];
    for (const r of liveRows) {
      if (!seen.has(r.path)) {
        forgetFile('extra', r.path);
        removed += 1;
      }
    }
    return { indexed, removed, scanned, truncated };
  });
}

/**
 * 读之前懒重索引：文件在磁盘上变了（mtime/size 变了）就重建这一条的索引。
 * ★ 只管**一个文件**，不是整目录扫描 —— `read_file` 不该触发全盘 IO。
 */
export function reindexIfChanged(agentId: string, key: string, abs: string, display: string): boolean {
  try {
    const st = fs.statSync(abs);
    const live = liveRow(agentId, key);
    if (live && live.size === st.size && live.mtime === Math.floor(st.mtimeMs)) return false;
    return indexOneFile(agentId, abs, display).indexed;
  } catch {
    return false;
  }
}
