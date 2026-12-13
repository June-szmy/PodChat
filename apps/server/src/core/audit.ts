// 文件审计的读侧（v0.17.0 起；v0.21.9 改真分页）
//
// 背景：`data/audit/files.jsonl` 从 v0.14 起就一直在写（append-only、10MB 轮转），
// 但**只写不读** —— 「它动过哪些文件」只能去翻文件。这一版把读侧补上：
// 设置 → 数据 → 文件审计 能筛、能翻页；agent 自己仍然读不到（审计在 files/ 外面，
// 这是结构上成立的隔离，不是命名约定）。
//
// ★ 只读**尾部 4MB**（和发布区归属判定同一口径，见 publish.ts）：审计 10MB 才轮转，
//   尾部窗口能覆盖最近的大部分记录，又不会为了点一下界面把几十 MB 读进内存。
// ★ 但这带来一个必须**明说**的边界（千问点的）：筛一个早于窗口的日期会「静默不全」。
//   所以返回值里带 `sinceOutOfRange`，界面上要显示「只查了最近 …」，不能装作全都能查。
//
// ★★ v0.21.9：从「更早的」单向游标改成**真分页**，而且分页靠**字节锚点**锁切片。
//
//   旧写法 `if (before !== undefined && e.ts >= before) return false` 有两个真问题：
//     ① 严格排除边界，而 ts 是毫秒、flushAudit 攒批写 → **同一毫秒的多条在翻页边界整段丢**，
//        不报错、只是少了几条；
//     ② 只往后能翻，回不去。
//
//   新写法：
//     · 首次查询记下切片的**左右边界 + 左端那一行的内容指纹**（`AuditAnchor`）；
//     · 之后每次翻页固定读 `[startBytes, endBytes)` 这一段**字节区间** ——
//       翻页期间的新写入根本不在切片里，连过滤都不用；
//     · 每条记录带 `seq` = 它自己那一行的**行首绝对字节偏移**，排序 `ts desc, seq desc`
//       所以同一毫秒也不会乱，也天然不重不漏。
//
//   ★ 为什么不拿 ino / mtime 判断轮转（千问补问戳穿的）：
//     FAT32/exFAT 上 `fs.stat().ino` **常年是 0**，而 10MB 轮转是 rename 换文件、
//     新文件 size 很可能比旧 endBytes 还大 —— 判不出「换了」，就会拿旧偏移去读一份
//     全新文件的字节区间，**翻出来是毫不相干的行**。这不是「有点烦」，是错数据。
//     所以判据改成「**同位置的内容还是不是原来那一行**」（`headHash`），与 ino 无关。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir } from '../config.js';
import type { AuditEntry } from './files.js';

/** 只读尾部这么多字节（和 publish.ts 的归属窗口同一个数） */
export const AUDIT_TAIL_BYTES = 4 * 1024 * 1024;
/** 单文件轮转上限（与 files.ts / extaudit.ts 对齐：10MB） */
export const AUDIT_ROTATE_BYTES = 10 * 1024 * 1024;
/** 每页最多这么多条 */
export const AUDIT_MAX_LIMIT = 500;

export type AuditChannel = 'files' | 'residue';

const AUDIT_CHANNEL_FILES: Record<AuditChannel, string> = {
  files: 'files.jsonl',
  residue: 'residue.jsonl',
};

export function isValidAuditChannel(raw: unknown): raw is AuditChannel {
  return raw === 'files' || raw === 'residue';
}

export interface ResidueAuditEntry {
  ts: number;
  op: 'residue_alert' | 'residue_recover';
  chatId: string;
  agentId: string;
  turnId: string;
  providerId?: string | null;
  model?: string | null;
  streak?: number;
  marker?: string;
  outcome?: 'ok' | 'rejected' | 'downgraded';
  reason?: string;
  httpStatus?: number;
  tools?: { name: string; ok: boolean }[];
}

export interface AuditWriter<T extends { ts: number; op: string }> {
  append(entry: T): void;
  flush(): Promise<void>;
}

/**
 * ★★ v1.10.0（R2b）：通用审计写入器工厂（队列 + 单串行刷盘锁 + 大小轮转 + 内部兜底不抛）。
 *
 *   每次刷盘动态读 `dataDir()`，支持测试隔离切临时数据目录；轮转文件名带毫秒时间戳与递增序号，
 *   避免同一毫秒多次轮转互相覆盖导致行数丢失。
 */
export function createAuditWriter<T extends { ts: number; op: string }>(
  filename: string,
  opts?: { maxBytes?: number },
): AuditWriter<T> {
  const maxBytes = opts?.maxBytes ?? AUDIT_ROTATE_BYTES;
  const stem = filename.replace(/\.jsonl$/i, '');
  let queue: string[] = [];
  let flushing = false;
  let flushPromise: Promise<void> | null = null;
  let rotateSeq = 0;

  const drain = async (): Promise<void> => {
    if (flushing) return;
    flushing = true;
    try {
      while (queue.length > 0) {
        const batch = queue;
        queue = [];
        const dir = path.join(dataDir(), 'audit');
        const file = path.join(dir, filename);
        try {
          await fs.promises.mkdir(dir, { recursive: true });
          // 逐条按需轮转，保证单批超过 maxBytes 也能准确轮转且不丢行
          let curSize = 0;
          try {
            curSize = (await fs.promises.stat(file)).size;
          } catch {
            curSize = 0;
          }
          let pending = '';
          let pendingBytes = 0;
          const flushChunk = async (): Promise<void> => {
            if (!pending) return;
            await fs.promises.appendFile(file, pending, 'utf8');
            curSize += pendingBytes;
            pending = '';
            pendingBytes = 0;
          };
          for (const line of batch) {
            const lineBytes = Buffer.byteLength(line, 'utf8');
            if (curSize + pendingBytes > 0 && curSize + pendingBytes + lineBytes > maxBytes) {
              await flushChunk();
              const day = new Date().toISOString().slice(0, 10);
              const rotated = path.join(dir, `${stem}-${day}-${Date.now()}-${rotateSeq++}.jsonl`);
              try {
                await fs.promises.rename(file, rotated);
              } catch {
                /* 轮转失败不丢当前行，继续追加 */
              }
              curSize = 0;
            }
            pending += line;
            pendingBytes += lineBytes;
          }
          await flushChunk();
        } catch {
          /* 审计写盘失败不拖垮主流程 */
        }
      }
    } finally {
      flushing = false;
    }
  };

  const kick = (): Promise<void> => {
    if (!flushing) {
      flushPromise = drain();
    }
    return flushPromise ?? Promise.resolve();
  };

  return {
    append(entry: T): void {
      try {
        queue.push(JSON.stringify(entry) + '\n');
        void kick();
      } catch {
        /* 序列化失败不抛 */
      }
    },
    async flush(): Promise<void> {
      while (flushing || queue.length > 0) {
        await kick();
      }
    },
  };
}

const residueWriter = createAuditWriter<ResidueAuditEntry>('residue.jsonl');

export function logResidueAudit(entry: ResidueAuditEntry): void {
  residueWriter.append(entry);
}

export function flushResidueAudit(): Promise<void> {
  return residueWriter.flush();
}

export interface AuditWindow {
  /** 窗口里最早/最晚一条的 ts（毫秒） */
  from: number | null;
  to: number | null;
  /** 窗口实际覆盖的字节数 */
  bytes: number;
  /** 文件总字节数 */
  fileBytes: number;
  /** 文件比窗口大 = 更早的记录没读 */
  truncated: boolean;
}

/**
 * 分页锚点：把「我看的是哪一段字节」钉死。
 *
 * ★ `startBytes` 是**第一条完整行的行首**，不是原始切点：
 *   原始切点可能落在行中间，那半行在首次查询时已经丢掉了（`slice(1)`），
 *   记进锚点的必须是丢完之后的第一条完整行 —— 否则翻页时同一行会被再切一次。
 */
export interface AuditAnchor {
  startBytes: number;
  endBytes: number;
  /** 左端那一行的 sha256 前 16 位十六进制 */
  headHash: string;
}

export interface AuditQuery {
  channel?: AuditChannel;
  agent?: string;
  op?: string;
  /** 毫秒时间戳（含） */
  since?: number;
  /** @deprecated 旧游标（严格不含边界，会丢同毫秒）；保留给老调用方，新界面不用 */
  before?: number;
  /** 锚点；带了就锁死切片 */
  anchor?: AuditAnchor;
  /** 页内偏移（0 起） */
  offset?: number;
  limit?: number;
}

export interface AuditQueryResult {
  ok: true;
  entries: (AuditEntry | ResidueAuditEntry)[];
  /** 窗口里解析成功的总条数（过滤前） */
  scanned: number;
  window: AuditWindow;
  /** 筛的起点早于窗口 = 结果一定不全 */
  sinceOutOfRange: boolean;
  message?: string;
  /** 过滤之后的总条数（这一份切片里） */
  total: number;
  /** 实际生效的 offset（越界会被夹回） */
  offset: number;
  page: number;
  pageCount: number;
  hasPrev: boolean;
  hasNext: boolean;
  anchor: AuditAnchor | null;
  /** ★ 文件被轮转 / 截断了：本次已从第 1 页重新开始 */
  stale: boolean;
}

function auditFile(channel: AuditChannel = 'files'): string {
  return path.join(dataDir(), 'audit', AUDIT_CHANNEL_FILES[channel]);
}

/** 行首内容指纹（只取前 16 位：够区分，又不用把整行留在锚点里） */
function hashLine(line: string): string {
  return crypto.createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16);
}

export interface ReadRange {
  /** 已对齐到行首的起点 */
  startBytes: number;
  endBytes: number;
  /** true = 边界已对齐，**不要**再 slice(1) */
  aligned: boolean;
}

interface ReadResult {
  entries: (AuditEntry & { seq: number })[];
  window: AuditWindow;
  /** 文件总字节 */
  fileBytes: number;
  /** 左端第一行完整内容（用来算 headHash）；没有空间时为 null */
  headLine: string | null;
  /** 实际使用的切片起点（已对齐行首；文件不存在时 0） */
  startBytes: number;
  endBytes: number;
}

/**
 * 读一段并解析。
 *
 * @param maxBytes 首次查询读多少（默认 4MB）
 * @param range    传了就读这个字节区间（翻页）
 *
 * ★ 首行可能是半截（从中间切开）→ **丢掉**：
 *   一个半截的 JSON 解析失败不算错，但把它算成「一条坏记录」会让计数看起来像出过事。
 * ★ 但**已对齐的切片不许再丢**（`aligned`）—— 再丢一次就是「每翻一页少一条」。
 */
function readRange(maxBytes: number, range?: ReadRange, channel: AuditChannel = 'files'): ReadResult {
  const file = auditFile(channel);
  const empty = (fileBytes: number, truncated: boolean): ReadResult => ({
    entries: [],
    window: { from: null, to: null, bytes: 0, fileBytes, truncated },
    fileBytes,
    headLine: null,
    startBytes: 0,
    endBytes: fileBytes,
  });

  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return empty(0, false);
  }

  const endBytes = range ? Math.min(range.endBytes, st.size) : st.size;
  const startBytes = range ? Math.max(0, Math.min(range.startBytes, endBytes)) : Math.max(0, st.size - maxBytes);
  if (endBytes <= startBytes) return empty(st.size, startBytes > 0);

  let buf: Buffer;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      buf = Buffer.alloc(endBytes - startBytes);
      fs.readSync(fd, buf, 0, buf.length, startBytes);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return empty(st.size, startBytes > 0);
  }

  /**
   * ★ 逐行切：边切边记**行首绝对字节偏移**（`seq`）。
   *   不能用 `str.length` 累计 —— 中文 UTF-8 是 3 字节，字符串长度会把偏移算小。
   */
  const raw: { line: string; seq: number }[] = [];
  let lineStart = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i === buf.length || buf[i] === 0x0a) {
      if (i > lineStart) {
        const line = buf.subarray(lineStart, i).toString('utf8');
        if (line.trim() !== '') raw.push({ line, seq: startBytes + lineStart });
      }
      lineStart = i + 1;
    }
  }

  /**
   * 首行可能被切开：**只在「切片起点不是文件开头」且「不是已对齐的翻页」时丢**。
   * ★ aligned=true 的切片起点本来就是某个行首，再丢就是丢了一条真记录。
   */
  const dropFirst = !range?.aligned && startBytes > 0;
  if (dropFirst && raw.length > 0) raw.shift();

  const entries: (AuditEntry & { seq: number })[] = [];
  for (const r of raw) {
    try {
      const e = JSON.parse(r.line) as AuditEntry;
      if (e && typeof e.ts === 'number' && typeof e.op === 'string') entries.push({ ...e, seq: r.seq });
    } catch {
      /* 坏行跳过：不能因为一行坏了整页空 */
    }
  }

  // ★ 排序：ts 主序，seq（行首偏移）次序 —— 同一毫秒也不会乱、两次请求逐条一致
  entries.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq));
  const from = entries.length ? entries[entries.length - 1]!.ts : null;
  const to = entries.length ? entries[0]!.ts : null;
  /**
   * ★ 切片里**字节最早**的那一行就是锚点的左端。
   *   注意用 `Math.min(seq)` 而不是「排序后的最后一条」——
   *   排序是 ts 降序，同一毫秒时行的先后和字节先后不一定一致；
   *   而锚点要的是**字节位置**，不是时间位置。
   */
  const firstSeq = entries.length ? Math.min(...entries.map((e) => e.seq)) : startBytes;
  const firstLine = entries.length ? raw.find((r) => r.seq === firstSeq)?.line ?? null : null;
  return {
    entries,
    window: { from, to, bytes: endBytes - startBytes, fileBytes: st.size, truncated: startBytes > 0 },
    fileBytes: st.size,
    headLine: firstLine,
    startBytes: firstSeq,
    endBytes,
  };
}

/**
 * 读尾部并解析（老接口，行为不变）。
 * 现在是 `readRange` 的一层薄壳，老调用方（发布区归属判定等）不受影响。
 */
export function readAuditTail(maxBytes = AUDIT_TAIL_BYTES): { entries: AuditEntry[]; window: AuditWindow } {
  const r = readRange(maxBytes);
  return { entries: r.entries, window: r.window };
}

/** 时间入参：毫秒数字 / ISO 字符串都认（界面上传数字，curl 里方便传 ISO） */
export function parseAuditTs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
  const p = Date.parse(String(raw));
  return Number.isFinite(p) ? p : undefined;
}

/**
 * 判断锚点还成不成立。
 *
 * ★ 判据**只有两条**，都不依赖 ino（便携盘上 ino 恒 0）：
 *   ① 文件被截断/重建：`size < endBytes`
 *   ② 同位置的内容不是原来那一行了：`hashLine(该行) !== headHash`
 *      （轮转后新文件从 0 开始写，同一个 startBytes 处必然是别的内容）
 *   ③ `startBytes >= size`：左端已经在文件外面，连读都不用读
 */
function anchorAlive(a: AuditAnchor, st: fs.Stats | null): boolean {
  if (!st) return false;
  if (a.startBytes >= st.size) return false;
  if (st.size < a.endBytes) return false;
  return true;
}

/** 读某个字节偏移处的整行内容（用来算 headHash） */
function readLineAt(offset: number, channel: AuditChannel = 'files'): string | null {
  const file = auditFile(channel);
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    // 读一小段就够：一行 JSON 不会超过 64KB，超了说明这行异常，按不匹配处理
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, offset);
    if (n <= 0) return null;
    const chunk = buf.subarray(0, n);
    const nl = chunk.indexOf(0x0a);
    return chunk.subarray(0, nl === -1 ? n : nl).toString('utf8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

export function queryAudit(q: AuditQuery = {}): AuditQueryResult {
  /**
   * ★ limit：没传 → 默认 100；传了（含 0 / 负数）→ 夹进 [1, 500]。
   *   不能写 `Number(q.limit) || 100` —— `0 || 100` 是 100，会把「明确要小页」吞掉；
   *   也不能写 `!q.limit` 判空，同理。
   */
  const channel: AuditChannel = q.channel ?? 'files';
  const limit = q.limit === undefined ? 100 : Math.min(Math.max(1, Math.floor(Number(q.limit)) || 1), AUDIT_MAX_LIMIT);
  const agent = String(q.agent ?? '').trim();
  const op = String(q.op ?? '').trim();
  const since = q.since;
  const before = q.before;

  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(auditFile(channel));
  } catch {
    st = null;
  }

  /**
   * 锚点还活着就按它锁的区间读；否则（没有锚点 / 轮转了 / 被截断）从第 1 页重来。
   */
  let stale = false;
  let anchor: AuditAnchor | null = q.anchor ?? null;
  if (anchor) {
    if (!anchorAlive(anchor, st)) {
      stale = true;
      anchor = null;
    } else {
      const line = readLineAt(anchor.startBytes, channel);
      if (line === null || hashLine(line) !== anchor.headHash) {
        stale = true;
        anchor = null;
      }
    }
  }

  const read = readRange(
    AUDIT_TAIL_BYTES,
    anchor ? { startBytes: anchor.startBytes, endBytes: anchor.endBytes, aligned: true } : undefined,
    channel,
  );

  const filtered = read.entries.filter((e) => {
    if (agent && e.agentId !== agent) return false;
    if (op && e.op !== op) return false;
    if (since !== undefined && e.ts < since) return false;
    // 旧游标：保留原语义（严格不含），新界面不用它
    if (before !== undefined && e.ts >= before) return false;
    return true;
  });

  // ★ since 早于窗口起点、而且窗口本身被截断过 → 结果一定不全，必须明说
  const sinceOutOfRange = since !== undefined && read.window.truncated && read.window.from !== null && since < read.window.from;
  const parts: string[] = [];
  if (stale) parts.push('日志轮转或被截断了，已从第 1 页重新开始');
  if (sinceOutOfRange) {
    const fromTxt = new Date(read.window.from!).toLocaleString();
    parts.push(`审计只保留了最近 ${(AUDIT_TAIL_BYTES / 1024 / 1024).toFixed(0)}MB（从 ${fromTxt} 起），更早的记录已经轮转，这次的结果不全`);
  }
  if (read.window.truncated) parts.push(`当前可查范围：${new Date(read.window.from!).toLocaleString()} ~ ${new Date(read.window.to!).toLocaleString()}`);

  const total = filtered.length;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  /**
   * ★ 越界 offset 夹回最后一页（不返回空数组 —— 空数组会让界面显示「没有记录」，那是假话）。
   * ★ `stale` 时**强制回第 1 页**：锚点作废了，offset 是从旧切片算出来的，
   *   拿它去开新切片就是「莫名其妙翻到中间」。
   */
  const rawOffset = stale ? 0 : Math.max(0, Math.floor(Number(q.offset) || 0));
  const offset = Math.min(rawOffset, Math.max(0, (pageCount - 1) * limit));
  const page = Math.floor(offset / limit);

  /**
   * 这次的锚点：首次查询（或 stale 后重建）要**从实际切片**生成。
   * ★ `startBytes` 和 `headHash` 必须来自**同一行**，而且必须是切片里**字节最早**的那行
   *   （不是「时间最老」那条 —— 排序是 ts 降序，两者同一毫秒时会不一致）。
   *   对不上的话下次永远判 stale，翻页会反复被踢回第 1 页。
   */
  let outAnchor: AuditAnchor | null = anchor;
  if (!outAnchor && read.headLine !== null) {
    outAnchor = {
      startBytes: read.startBytes,
      endBytes: read.endBytes,
      headHash: hashLine(read.headLine),
    };
  }

  return {
    ok: true,
    entries: filtered.slice(offset, offset + limit),
    scanned: read.entries.length,
    window: read.window,
    sinceOutOfRange,
    ...(parts.length ? { message: parts.join('；') } : {}),
    total,
    offset,
    page,
    pageCount,
    hasPrev: page > 0,
    hasNext: page < pageCount - 1,
    anchor: outAnchor,
    stale,
  };
}
