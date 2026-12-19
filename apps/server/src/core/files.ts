// agent 工作区：路径沙盒 + 读写 + 配额 + 回收站 + 审计（DESIGN v0.14 §3–§7、§11）
//
// ★★ 这个文件是 v0.14 的闸门。所有「agent 摸到磁盘」都从这里过：
//   `self/`       → data/files/agents/<agentId>/    可读写删
//   `shared/`     → data/files/shared/              只读（用户公开区）
//   `data/.trash/<agentId>/`                        软删除，不给 agent 直接访问
//   `data/audit/files.jsonl`                        append-only，物理上在 files/ 之外
//
// ★ 顺序是规格（§4.1）：先**字符串级**拒掉绝对路径/`..`/ADS/保留名，
//   再 realpath 一次防符号链接跳出。两步不能合并 —— 字符串检查便宜且能挡住
//   「路径不存在所以 realpath 抛错」的那一半情况。
//
// ★ 目标不存在时（写新文件）realpath 会抛，必须先 realpath **最近的已存在祖先**，
//   再把剩下的段拼回去。这一步漏了，实现者会在「新建文件」这条最常见的路上卡住。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDirs, dataDir } from '../config.js';
import { findExtraRoot, readExtraRoots } from './extrapaths.js';
import { BUDGET_DEFAULTS } from './budgets.js';
import { extractPdfText } from './pdftext.js';
import {
  PUBLISH_ROOT_NAME,
  publishConflictOf,
  publishDirOf,
  publishDirOfRel,
  publishQuota,
  publishRootIsFile,
  publishUsageOfDir,
  publishOwnedBy,
} from './publish.js';

// ---------------------------------------------------------------- 常量

/**
 * ★ 配额与上限支持环境变量覆盖，**只为验收能测边界**：
 *   100MB / 2000 个文件的真实边界要写 100MB 才撞得到，慢且脏。
 *   生产路径不设环境变量，默认值就是文档里的数。
 */
function envNum(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 自己的区：100MB / 2000 个文件 */
export const SELF_QUOTA_BYTES = envNum('PODCHAT_FILE_QUOTA_BYTES', 100 * 1024 * 1024);
export const SELF_QUOTA_FILES = envNum('PODCHAT_FILE_QUOTA_FILES', 2000);
/** 回收站独立计 50MB（用户实际占用最多 150MB） */
export const TRASH_QUOTA_BYTES = envNum('PODCHAT_FILE_TRASH_BYTES', 50 * 1024 * 1024);
export const TRASH_MAX_AGE_DAYS = 30;
/** empty_trash 的门槛：只能清 7 天前的 */
export const EMPTY_TRASH_MIN_DAYS = 7;
export const EMPTY_TRASH_MAX_FILES = 200;
export const EMPTY_TRASH_MAX_BYTES = 20 * 1024 * 1024;

/**
 * 读（v0.14.10 起三个数都可配，见 `core/budgets.ts`）：
 * - 默认**读到字节预算为止**（不再默认 200 行 —— 200 行挡不住「文档读不完」，也挡不住「一句话行很长」）
 * - 单次硬顶 1MB（配置也不许超这个），单文件可读上限 16MiB
 * - 每 turn 累计额度由 `TurnBudget` 现读设置，不再写死 64KB
 *
 * ★★ 2026-11-25 两处调整（同日群评三人一致 1MB 之后落的）：
 *   ① `READ_HARD_MAX_BYTES` 256KB → **1MB**。
 *      它是**真正卡死单次读**的那个数 —— `files.ts` 的 `readLimits()` 和 `TurnBudget`
 *      都拿它做 `Math.min(设置值, 它)`，所以光改 `budgets.ts` 的 `RANGES.max` 没用。
 *   ② `READ_MAX_LINES` 5000 → **20000**。
 *      不然 1MB 永远用不满：普通代码每行约 40 字节，5000 行才 200KB。
 *      20000 行 × 40 字节 ≈ 800KB，跟 1MB 的字节闸大致配平；
 *      行长特别夸张时仍由 `byteCap` 先截断，两个闸各管各的。
 */
export const READ_MAX_LINES = 20000;
export const READ_HARD_MAX_BYTES = 1024 * 1024;
/** 单文件可读上限：16MiB（= 官方纯文本附件 32MiB 的一半）；索引另有 4MB 上限，是两件事 */
export const READ_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** 写：单次 256KB，单文件 1MB */
export const WRITE_MAX_BYTES = 256 * 1024;
export const FILE_MAX_BYTES = 1024 * 1024;
/** 每 turn 预算：读多少由设置决定（默认 128KB）；写 1MB、20 次操作 */
export const TURN_WRITE_BUDGET = 1024 * 1024;
export const TURN_WRITE_OPS = 20;
/** 列表 */
export const LIST_DEFAULT = 100;
export const LIST_MAX = 500;
export const SEND_FILE_MAX_PER_TURN = 3;
export const DIR_DEPTH_MAX = 3;
/** ★ v1.9.0：`name_filter` 的长度上限（`globMatch` 是 O(n×m)，模型给的参数不该无限长） */
export const NAME_FILTER_MAX = 128;

/** 能写的扩展名（白名单）。二进制一律拒 —— 代码请放 md 代码块。 */
export const TEXT_EXTS = new Set([
  '.md',
  '.txt',
  '.json',
  '.csv',
  '.log',
  '.py',
  '.js',
  '.ts',
  '.ps1',
  '.sql',
  '.yml',
  '.yaml',
  '.html',
]);

/** Windows 保留设备名（写进去会挂起或行为诡异）。导出给共享区的文件名净化复用，别抄第二份。 */
export const RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

// ---------------------------------------------------------------- 错误

export type FileErrorCode =
  | 'path_outside'
  | 'invalid_path'
  | 'shared_readonly'
  | 'extra_readonly'
  /** v0.15.0：写到别人的发布目录 */
  | 'publish_forbidden'
  /** v0.15.0：发布区配额（409） */
  | 'publish_quota'
  /** v0.15.0：删用户拖进发布目录的文件（不是自己写的） */
  | 'publish_not_owned'
  /** v0.15.0：发布目录大小写变体冲突 / agents 根被占成文件 */
  | 'publish_dir_conflict'
  | 'not_found'
  | 'is_dir'
  | 'too_large'
  | 'file_too_big'
  | 'binary'
  | 'file_changed'
  | 'quota_exceeded'
  | 'trash_full'
  | 'write_budget'
  | 'read_budget'
  | 'send_limit'
  | 'encoding_unknown'
  | 'exists'
  /**
   * ★ v0.17.0：`if_match` 的乐观并发冲突。
   *   语义只有一句：「你手上的 hash 不是现在这份」。文件被改过、被删了、还没建，
   *   对调用方来说都是同一件事 —— 先 stat / read 再看一眼。
   */
  | 'conflict'
  /**
   * v0.17.2：pdf 抽取的四种失败**各留各的码**（不要一律 binary）。
   *   用户要能分清「去 OCR」和「去解密」，验收也要能断言三种文案不是同一个来源。
   */
  | 'pdf_encrypted'
  | 'pdf_no_text'
  | 'pdf_broken'
  | 'pdf_too_large'
  | 'pdf_timeout'
  | 'pdf_unavailable'
  /**
   * ★ v0.21.14：`view_image` 的两条专属码。
   *   `ambiguous` —— 短码命中多条，必须让调用方给全 id（**不许静默挑一条**）；
   *   `not_image` —— 那条消息上没有图片。
   *   ★ 另有 `no_config`（识图关着/没配）和 `vlm_failed`（识图跑挂了）走通用码表。
   */
  | 'ambiguous'
  | 'not_image'
  | 'no_config'
  | 'vlm_failed';

export interface FileError {
  ok: false;
  code: FileErrorCode;
  error: string;
}

export function fileError(code: FileErrorCode, error: string): FileError {
  return { ok: false, code, error };
}

export function isFileError(v: unknown): v is FileError {
  return !!v && typeof v === 'object' && (v as FileError).ok === false;
}

/**
 * ★ v0.17.0：全文 sha256（`if_match` 的口径）。
 *
 *   v0.14 的 read/write 只返回前 16 位 —— 那时候 hash 只是给成本/索引做标识，
 *   没人拿它当「版本号」。`if_match` 改变用途之后，截短就是拿 64 bit 去赌版本唯一性，
 *   而这把赌注的风险不高、收益也不高：64 个字符在 prompt 里就一行。
 *   ★ 判据统一在**这里**：stat / read / write / append / if_match 全调它，别各写一份。
 */
export function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 用户/模型传进来的 hash：去空白、去 `sha256:` 前缀、转小写 —— 只做格式归一，不做截断匹配 */
export function normalizeHash(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^sha256[:=]/, '');
}

function conflictError(display: string): FileError {
  return fileError(
    'conflict',
    `${display} 在这次读之后被改过（或已经不存在了）。先 stat（或 read_file）看一眼现在的 hash，再决定怎么改；新文件用 write_file 不带 if_match`,
  );
}

function hashOfFileSync(abs: string): string | null {
  try {
    return sha256Hex(fs.readFileSync(abs));
  } catch {
    return null;
  }
}

async function hashOfFileAsync(abs: string): Promise<string | null> {
  try {
    return sha256Hex(await fs.promises.readFile(abs));
  } catch {
    return null;
  }
}

/**
 * ★ v0.17.0：按路径的进程内串行锁。
 *
 *   `if_match` 的语义是「校验 → 写」。这两步之间只要有一次 await，两个并发写就会
 *   **都读到旧 hash、都通过校验、都写成功** —— 校验等于没有。所以它们必须同处一个临界区。
 *   同步代码天然互斥（Node 单线程），但文件写一旦走 async（v0.17.0 起 write/append/delete
 *   的异步版就是），互斥就必须显式加锁。
 *
 *   粒度是**归一化后的虚拟路径**（小写、带根前缀），不同文件互不阻塞。
 *   ★ 边界：这把锁只管**本进程**。单实例由启动器保证（v0.16），所以桌面场景够用；
 *     同时开两个 PodChat 进程写同一个文件不在保护范围内。
 */
const pathLocks = new Map<string, Promise<unknown>>();

export async function withPathLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  pathLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  }
}

/**
 * 索引的 owner（v0.15.0 §29.13）。
 *
 * ★ 发布区的文件属于 `shared` 根，**不属于写它的 agent**。
 *   拿 agentId 当 owner 会让 `search_files(scope='self')` 返回 shared 路径 —— scope 语义被穿透。
 * ★ 一处算 owner，写索引（filetools）和读时懒重索引都调它，别各写一份。
 */
export function indexOwnerFor(root: 'self' | 'shared' | 'extra', agentId: string): string {
  if (root === 'extra') return 'extra';
  if (root === 'shared') return 'shared';
  return agentId;
}

// ---------------------------------------------------------------- 路径解析

export interface ResolvedPath {
  ok: true;
  root: 'self' | 'shared' | 'extra';
  /** 相对根的 posix 路径（可能是 '' = 根本身） */
  rel: string;
  /** 绝对路径 */
  abs: string;
  /** 归一化键（小写 + 正斜杠，带根前缀）—— 唯一性/索引/审计都用它 */
  key: string;
  /** 展示路径（保留原始大小写） */
  display: string;
  agentId: string;
}

function rootsFor(agentId: string): { self: string; shared: string; trash: string; audit: string } {
  const dirs = ensureDirs();
  return {
    self: path.join(dirs.filesAgents, agentId),
    shared: dirs.filesShared,
    trash: path.join(dirs.filesTrash, agentId),
    audit: dirs.audit,
  };
}

/** agentId 只允许安全字符（它会拼进真实路径；虽然 id 是 ULID，仍然防一手） */
export function safeAgentId(agentId: string): string | null {
  return /^[A-Za-z0-9_-]{1,64}$/.test(agentId) ? agentId : null;
}

/**
 * 字符串级净化：返回正的段数组，或错误。
 * ★ 这里**不碰磁盘**，所以能便宜地挡掉绝大多数坏输入。
 *
 * ★ v0.14.6：新增第三个根 `extra/`（用户在设置里挂的额外只读区）。
 *   `extra` 后面必须跟一个别名 —— 但**根本身**（`extra`）是合法的，用于 `list_dir('extra')`
 *   列出有哪些只读区；所以这里只做段的净化，要不要别名交给 resolvePath 判。
 */
function pathPrefixHint(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s || /[\u0000-\u001f]/.test(s) || s.includes(':') || s.includes('..')) return '';
  const stripped = s.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
  const segs = stripped.split('/').filter((p) => p.length > 0);
  if (segs.length === 0 || segs.some((seg) => seg === '.' || seg === '..')) return '';
  const cleaned = segs.join('/');
  const head = segs[0]!.toLowerCase();
  if (head === 'self' || head === 'shared' || head === 'extra') {
    return `；去掉前导符号后应为 "${cleaned}"`;
  }
  try {
    const root = sharedRoot();
    const candidate = path.resolve(root, cleaned);
    if (isInside(candidate, root) && fs.existsSync(candidate)) {
      return `；是不是想访问 "shared/${cleaned}"？`;
    }
  } catch {
    /* ignore */
  }
  return '';
}

export function formatPathOutsidePrefixError(rawPath: string): FileError {
  const full = String(rawPath ?? '').trim();
  const received = full.length > 120 ? `${full.slice(0, 120)}…` : full;
  const base = `路径必须以 self/、shared/ 或 extra/ 开头（收到 "${received}"；示例：shared/xxx/file.md、self/notes.md、extra/docs/...）`;
  return fileError('path_outside', base + pathPrefixHint(full));
}

export function splitVirtualPath(raw: string): { root: 'self' | 'shared' | 'extra'; segments: string[]; rel: string } | FileError {
  const s0 = String(raw ?? '').trim();
  /**
   * ★ v0.15.1：这句文案以前是复制粘贴错的 —— 写文件失败却教人去读文件
   *   （「要读文件就给 self/xxx.md」），模型看了更不知道该怎么办。
   *   实测小克连着三次传空 path，报的就是这句。
   */
  if (!s0) return fileError('invalid_path', '路径为空：要给 `path`，比如 `self/notes/plan.md`（写文件同时还要给 `content`）');
  // NUL / 控制字符
  if (/[\u0000-\u001f]/.test(s0)) return fileError('invalid_path', '路径里有控制字符，重给一个');
  // 绝对路径 / 盘符 / UNC
  if (/^[\\/]/.test(s0)) {
    const shown = s0.length > 120 ? `${s0.slice(0, 120)}…` : s0;
    return fileError('path_outside', `只能访问 self/、shared/ 和 extra/；你给的是绝对路径（收到 "${shown}"）${pathPrefixHint(s0)}`);
  }
  if (/^[A-Za-z]:/.test(s0)) return fileError('path_outside', '只能访问 self/、shared/ 和 extra/；你给的是盘符路径');
  if (s0.includes(':')) return fileError('invalid_path', '文件名里不能有冒号（Windows 的 ADS 会绕过扩展名检查）');

  const parts = s0.split(/[\\/]+/).filter((p) => p.length > 0);
  if (parts.length === 0) return fileError('invalid_path', '路径为空');
  const head = parts[0]!.toLowerCase();
  if (head !== 'self' && head !== 'shared' && head !== 'extra') {
    return formatPathOutsidePrefixError(raw);
  }
  const segments: string[] = [];
  for (const rawSeg of parts.slice(1)) {
    if (rawSeg === '.' || rawSeg === '..') return fileError('path_outside', '路径里不能有 .. 或 .');
    // Win32 会静默剥掉尾部点和空格 —— 判定和落盘必须用同一个归一值
    const seg = rawSeg.replace(/[. ]+$/, '');
    if (!seg) return fileError('invalid_path', '文件名不能只有点和空格');
    if (/[<>"|?*]/.test(seg)) return fileError('invalid_path', `文件名里不能有这些字符：<>:"|?*（收到 ${seg}）`);
    const base = seg.split('.')[0]!.toLowerCase();
    if (RESERVED_NAMES.has(base)) return fileError('invalid_path', `${seg} 是 Windows 保留设备名，换一个`);
    segments.push(seg);
  }
  if (segments.length > DIR_DEPTH_MAX + 1) {
    return fileError('invalid_path', `目录太深了（最多 ${DIR_DEPTH_MAX} 层，收到 ${segments.length} 层）`);
  }
  return { root: head as 'self' | 'shared' | 'extra', segments, rel: segments.join('/') };
}

/** 最近的已存在祖先 + realpath（目标不存在时用） */
function realpathNearest(abs: string): string {
  let cur = abs;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(cur)) {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs; // 到根了还没找到（理论上不会）
    tail.push(path.basename(cur));
    cur = parent;
  }
  return abs;
}

function isInside(child: string, parent: string): boolean {
  const c = child.toLowerCase();
  const p = parent.toLowerCase();
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/**
 * v0.15.0 发布区：`shared/agents/<自己的发布名>/**` 的写路径。
 *
 * ★ 四种结果全在这一处（§29.13「一处判定」）：
 *   深度不够 / 不是 agents 下 → `shared_readonly`（老不变量照旧）
 *   是别人的目录 → `publish_forbidden`
 *   大小写变体 / agents 根被占成文件 → `publish_dir_conflict`
 *   自己的目录 → 放行（**重建整条规范路径**，段比较两段都转小写）
 */
function resolvePublishWrite(agentId: string, segments: string[]): { rel: string; abs: string } | FileError {
  if (segments.length < 3 || segments[0]!.toLowerCase() !== PUBLISH_ROOT_NAME) {
    return fileError('shared_readonly', '共享区只读；只有 `shared/agents/<你的发布名>/` 下面那一层能写，而且要给到文件');
  }
  const owner = publishDirOf(agentId);
  if (!owner) {
    return fileError('shared_readonly', '你还没有发布目录（`files.publish_dirs` 里没有你的映射）。让用户看一眼设置 → 共享区');
  }
  const asked = segments[1]!;
  if (asked.toLowerCase() !== owner.toLowerCase()) {
    return fileError('publish_forbidden', `shared/agents/${asked}/ 不是你的发布目录（你的是 ${owner}），别人的只能读`);
  }
  if (publishRootIsFile()) {
    return fileError('publish_dir_conflict', '`shared/agents` 被一个同名文件占住了，发布区用不了（去设置 → 共享区 删掉那个文件）');
  }
  const variant = publishConflictOf(owner);
  if (variant) {
    return fileError('publish_dir_conflict', `发布目录名大小写对不上：磁盘上是「${variant}」，你的是「${owner}」（用户手工建的目录我不会改名）`);
  }
  const rest = segments.slice(2);
  // ★ 重建整条规范路径：segments[0] 归一到 agents、segments[1] 改写为冻结名原样
  const rel = [PUBLISH_ROOT_NAME, owner, ...rest].join('/');
  const sharedRootAbs = rootsFor(agentId).shared;
  const dirAbs = path.join(sharedRootAbs, PUBLISH_ROOT_NAME, owner);
  const candidate = path.join(dirAbs, ...rest);
  const real = realpathNearest(candidate);
  const realDir = realpathNearest(dirAbs);
  if (!isInside(real, realDir)) return fileError('path_outside', '这个路径指到了你的发布目录外面（符号链接 / junction？）');
  return { rel, abs: real };
}

/**
 * 解析虚拟路径 → 真实路径。**所有文件操作的唯一入口。**
 *
 * need='write' 时 shared/ 只放行「自己的发布目录」，其余一律拒（§29.13）。
 */
export function resolvePath(agentId: string, raw: string, need: 'read' | 'write' | 'list' = 'read'): ResolvedPath | FileError {
  const safeId = safeAgentId(agentId);
  if (!safeId) return fileError('invalid_path', `agentId 不合法：${String(agentId).slice(0, 40)}`);
  const split = splitVirtualPath(raw);
  if (isFileError(split)) return split;
  /**
   * ★ v0.15.0：`shared/` 从「整根只读」变成「按子路径分权」。
   *   写：只放行 `shared/agents/<自己的发布名>/<至少一段>`；
   *   读/列：大小写变体目录、`agents` 根被占成文件，一律拒
   *   —— 只「不索引」会变成「读得到、搜不到」，违反 §29.2 的可见性不变量。
   */
  if (split.root === 'shared') {
    if (need === 'write') {
      const pub = resolvePublishWrite(safeId, split.segments);
      if (isFileError(pub)) return pub;
      return {
        ok: true,
        root: 'shared',
        rel: pub.rel,
        abs: pub.abs,
        key: `shared/${pub.rel}`.toLowerCase(),
        display: `shared/${pub.rel}`,
        agentId: safeId,
      };
    }
    const head = split.segments[0]?.toLowerCase();
    if (head === PUBLISH_ROOT_NAME) {
      if (publishRootIsFile()) {
        return fileError('publish_dir_conflict', '`shared/agents` 被一个同名文件占住了（去设置 → 共享区 删掉它）');
      }
      if (split.segments.length >= 2) {
        const variant = publishConflictOf(split.segments[1]!);
        if (variant) {
          return fileError('publish_dir_conflict', `发布目录名大小写对不上：磁盘上是「${variant}」，你写的是「${split.segments[1]}」`);
        }
      }
    }
  }
  /**
   * ★ v0.14.6：`extra/` 是用户在设置里挂的本机目录，**永远只读**。
   *   路径解析：别名 → 配置里的绝对路径 → 剩下的段逐段拼；realpath 必须仍在那个目录里。
   *   ★ 别名不存在时给 `not_found` 而不是 `path_outside`：模型需要知道
   *     「这个名字不在列表里，先 list_dir('extra')」，而不是「我不许访问」。
   */
  if (split.root === 'extra') {
    if (need === 'write') {
      return fileError('extra_readonly', '额外只读区只能读（设置 → 共享区 里挂的本机目录）。要写就写 self/，再 send_file 发出来');
    }
    if (split.segments.length === 0) {
      return fileError('invalid_path', '`extra/` 后面要跟一个只读区名字 —— 先 list_dir("extra") 看有哪些');
    }
    const alias = split.segments[0]!;
    const cfg = findExtraRoot(alias);
    if (!cfg) return fileError('not_found', `没有这个额外只读区：extra/${alias}（先 list_dir("extra") 看有哪些）`);
    const rest = split.segments.slice(1);
    /**
     * ★★ v0.21.18（评审复核挖出来的 junction 洞）：**配置里的根必须是它自己**。
     *
     *   `validateExtraPath()` 存的是 realpath，所以正常挂载时 `cfg.path` 就是规范路径。
     *   但如果那个目录**后来**被删掉再换成 junction（指向 `data/` 或别处），
     *   `realpathNearest(cfg.path)` 会解析到链接目标，而两边都用同一个值比对，
     *   `isInside()` 恒真 → `extra/<别名>/…` 能读到链接目标下的任意文件，
     *   配置期的「双向排除 / 不许挂 data 目录」全被绕过。
     *   判据：根解析出来必须**逐字等于**配置值；不等（被换链接 / 已经不在）一律 not_found。
     *
     * ★★ v1.4.1 修正（2026-12-05，评审群三个 agent 同时踩到）：这条**不能逐字比大小写**。
     *   活库里 `files.extra_roots` 存的是 `D:\podchat\docs`（挂载时用户那么写的），
     *   而 `fs.realpathSync.native()` 回的是磁盘真实大小写 `D:\PodChat\docs`。
     *   Windows 路径大小写不敏感，两者是同一个目录，严格比较却不相等
     *   → 所有人 `list_dir('extra/docs')` 都拿到「目录不在了，或者被换成了 junction」。
     *
     *   为什么不能改成「比 inode/一次性 realpath 缓存」：目标是挡住「同一个位置被换成链接」，
     *   而大小写不是位置差异。判据改成**逐字比（大小写归一后）**，防洞职责不变：
     *   真被换成 junction 时 realpath 会指向链接目标，归一后仍然不等，照样 not_found。
     *   `accept-extra-case` 守着两边：旧小写配置能读 + 真 junction 仍然拒。
     */
    if (realpathNearest(cfg.path).toLowerCase() !== path.resolve(cfg.path).toLowerCase()) {
      return fileError('not_found', `额外只读区 extra/${cfg.alias} 的目录不在了，或者被换成了符号链接/junction。去设置 → 共享区 重新挂一次`);
    }
    const candidate = rest.length ? path.join(cfg.path, ...rest) : cfg.path;
    const real = realpathNearest(candidate);
    const realRoot = realpathNearest(cfg.path);
    if (!isInside(real, realRoot)) return fileError('path_outside', '这个路径指到了只读区外面（符号链接？）');
    const relRest = rest.join('/');
    return {
      ok: true,
      root: 'extra',
      rel: relRest,
      abs: real,
      key: `extra/${cfg.alias}/${relRest}`.toLowerCase(),
      display: `extra/${cfg.alias}${relRest ? `/${relRest}` : ''}`,
      agentId: safeId,
    };
  }

  const roots = rootsFor(safeId);
  const rootAbs = split.root === 'self' ? roots.self : roots.shared;
  const candidate = path.join(rootAbs, ...split.segments);
  // realpath 二次判定：防符号链接 / junction 跳出
  // ★ 根目录可能还不存在（第一次用），所以两边都走「最近已存在祖先」的解析，
  //   不然 `realpathSync.native(root)` 在全新安装上直接抛 ENOENT。
  const real = realpathNearest(candidate);
  const realRoot = realpathNearest(rootAbs);
  if (!isInside(real, realRoot)) {
    return fileError('path_outside', '这个路径指到了 self/ 或 shared/ 外面（符号链接？）');
  }
  const key = `${split.root}/${split.rel}`.toLowerCase();
  return {
    ok: true,
    root: split.root,
    rel: split.rel,
    abs: real,
    key,
    display: `${split.root}/${split.rel}`,
    agentId: safeId,
  };
}

// ---------------------------------------------------------------- 配额

export interface Usage {
  bytes: number;
  files: number;
}

/** 扫一个 agent 的 self/ 算占用（配额判断用；文件数上限 2000，扫一遍是毫秒级） */
export function usageOf(agentId: string): Usage {
  const safeId = safeAgentId(agentId);
  if (!safeId) return { bytes: 0, files: 0 };
  const rootDir = rootsFor(safeId).self;
  let bytes = 0;
  let files = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.tmp') continue; // 原子写的中间目录不计
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(rootDir);
  return { bytes, files };
}

/** 回收站占用（独立 50MB） */
export function trashUsageOf(agentId: string): Usage {
  const safeId = safeAgentId(agentId);
  if (!safeId) return { bytes: 0, files: 0 };
  const dir = rootsFor(safeId).trash;
  let bytes = 0;
  let files = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    files += 1;
    try {
      bytes += fs.statSync(path.join(dir, e.name)).size;
    } catch {
      /* ignore */
    }
  }
  return { bytes, files };
}

// ---------------------------------------------------------------- 每 turn 预算

/**
 * 一轮 turn 的读写额度。
 * ★ 单个上限挡不住「连读 20 次」——预算必须按 turn 累计（DESIGN v0.14 §6）。
 */
export class TurnBudget {
  readUsed = 0;
  writeBytes = 0;
  writeOps = 0;
  sendFiles = 0;
  /** 单次读的输出上限（v0.14.10：现读设置，硬顶 256KB） */
  readonly readBytes: number;
  /** 每 turn 累计读的上限（v0.14.10：现读设置） */
  readonly turnReadBytes: number;

  constructor(budget?: { readBytes?: number; turnReadBytes?: number }) {
    this.readBytes = Math.max(1024, Math.min(budget?.readBytes ?? BUDGET_DEFAULTS.readBytes, READ_HARD_MAX_BYTES));
    // ★ 下限只防「0 或负数」；不能拿 256KB 当 floor —— 那会把「省钱模式 64KB」静默抬成 256KB（v0.14.10 踩到）
    this.turnReadBytes = Math.max(8 * 1024, budget?.turnReadBytes ?? BUDGET_DEFAULTS.turnReadBytes);
  }

  takeRead(bytes: number): true | FileError {
    if (this.readUsed + bytes > this.turnReadBytes) {
      return fileError('read_budget', `本轮读取额度已用完（上限 ${Math.round(this.turnReadBytes / 1024)}KB，已用 ${Math.round(this.readUsed / 1024)}KB），下一轮再读`);
    }
    this.readUsed += bytes;
    return true;
  }

  takeWrite(bytes: number): true | FileError {
    if (this.writeOps + 1 > TURN_WRITE_OPS) {
      return fileError('write_budget', `本轮写入次数已用完（上限 ${TURN_WRITE_OPS} 次）`);
    }
    if (this.writeBytes + bytes > TURN_WRITE_BUDGET) {
      return fileError('write_budget', `本轮写入总量已用完（上限 ${TURN_WRITE_BUDGET / 1024}KB）`);
    }
    this.writeOps += 1;
    this.writeBytes += bytes;
    return true;
  }

  takeSend(): true | FileError {
    if (this.sendFiles + 1 > SEND_FILE_MAX_PER_TURN) {
      return fileError('send_limit', `每轮最多发 ${SEND_FILE_MAX_PER_TURN} 个文件`);
    }
    this.sendFiles += 1;
    return true;
  }
}

// ---------------------------------------------------------------- 审计

export interface AuditEntry {
  ts: number;
  agentId: string;
  chatId?: string;
  turnId?: string;
  op:
    | 'read'
    | 'list'
    | 'write'
    | 'delete'
    | 'empty_trash'
    | 'send'
    | 'search'
    | 'index'
    | 'shared_upload'
    | 'shared_delete'
    /** v0.15.0：agent 写自己的发布区（删除权限按它判归属） */
    | 'publish_write'
    /** v0.15.0：agent 真删自己写过的发布区文件 */
    | 'publish_delete'
    /** v0.17.0：追加（和整篇覆盖分开记，事故里要能区分「改了」和「加了」） */
    | 'append'
    /** v0.17.1：正则搜索（只记 pattern 摘要 + 计数，不记正文） */
    | 'grep'
    /** v0.17.2：pdf 文本抽取（首次抽 / 命中缓存都记，缓存命中省时间也省电） */
    | 'pdf'
    /**
     * ★ v0.21.14：`view_image` 按需重看一张历史图片。
     *   和 `read` 分开记：`read` 是文本文件，这个是「把原图重新塞给模型看一眼」，
     *   排查时要能一眼看出「这轮它到底重看了几张、花没花钱」。
     */
    | 'image_view';
  path: string;
  bytes?: number;
  bytesReturned?: number;
  hash?: string;
  encoding?: string;
  truncated?: boolean;
  result: 'ok' | 'error';
  error?: string;
  /** v0.17.1：grep 的 pattern 摘要（截断后，别再存全文） */
  pattern?: string;
  /** v0.17.1：grep 扫了几个文件 / 命中几处 */
  scanned?: number;
  hits?: number;
}

/**
 * 审计日志：append-only，单进程串行写。
 *
 * ★ 不要依赖 `O_APPEND` 的原子性 —— 跨 chat 两个 turn 会同时写同一行。
 * ★ 读也记（`op=read`），因为事故要查的是「谁读了 shared/secret.md」。
 */
let auditQueue: string[] = [];
let auditFlushing = false;

export function logFileOp(entry: AuditEntry): void {
  try {
    auditQueue.push(JSON.stringify(entry));
    if (!auditFlushing) void flushAudit();
  } catch {
    /* 审计失败不能拖垮业务 */
  }
}

async function flushAudit(): Promise<void> {
  auditFlushing = true;
  try {
    while (auditQueue.length) {
      const batch = auditQueue.splice(0, auditQueue.length);
      const dir = path.join(dataDir(), 'audit');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'files.jsonl');
      // 轮转：10MB 换一个文件
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > 10 * 1024 * 1024) {
          fs.renameSync(file, path.join(dir, `files-${new Date().toISOString().slice(0, 10)}-${Date.now()}.jsonl`));
        }
      } catch {
        /* ignore */
      }
      fs.appendFileSync(file, batch.join('\n') + '\n', 'utf8');
    }
  } catch {
    /* ignore */
  } finally {
    auditFlushing = false;
  }
}

// ---------------------------------------------------------------- 编码

export interface DecodedText {
  text: string;
  encoding: 'utf-8' | 'gbk';
  bytes: number;
}

/**
 * 读文本：`utf-8` 严格解码 → 失败试 GBK → 都失败就拒（不返回乱码）。
 *
 * ★ 不用「出现大量 U+FFFD」这种启发式：阈值没定法、合法文件也可能含 U+FFFD、
 *   而且误判成 GBK 会**静默**变乱码。
 */
export function decodeText(buf: Buffer): DecodedText | FileError {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8', bytes: buf.length };
  } catch {
    /* 不是 utf-8，试 gbk */
  }
  try {
    const text = new TextDecoder('gbk').decode(buf);
    // GBK 几乎不会抛错，所以再做一次合理性检查：解出来不能有大量替换字符
    const bad = (text.match(/\uFFFD/g) ?? []).length;
    if (text.length > 0 && bad / text.length > 0.02) {
      return fileError('encoding_unknown', '这个文件我认不出编码（试过 utf-8 / gbk）。让用户转成 UTF-8 再读');
    }
    return { text, encoding: 'gbk', bytes: buf.length };
  } catch {
    return fileError('encoding_unknown', '这个文件我认不出编码（试过 utf-8 / gbk）。让用户转成 UTF-8 再读');
  }
}

function looksBinary(buf: Buffer): boolean {
  const head = buf.subarray(0, 4096);
  for (const b of head) if (b === 0) return true;
  return false;
}

// ---------------------------------------------------------------- 读

export interface ReadResult {
  ok: true;
  path: string;
  text: string;
  encoding: string;
  totalLines: number;
  fromLine: number;
  toLine: number;
  truncated: boolean;
  nextOffset: number | null;
  bytes: number;
  mtime: number;
  hash: string;
  /** v0.17.2：这条是 pdf 抽出来的文本时给页面信息（没抽就没这个字段） */
  pdf?: { pages: number; totalPages: number; cached: boolean; truncatedPages: boolean };
}

/**
 * 取一段行、按字节预算截。
 * ★ 抽出来是因为 v0.17.2 的 pdf 抽取也要走**同一套**分页与预算 ——
 *   两份实现迟早会漂（比如一边按 `\n` 分行、另一边按 `\r\n`）。
 */
export function pickLines(
  allLines: string[],
  offset: number,
  limit: number,
  byteCap: number,
): { picked: string[]; usedBytes: number; cutLine: boolean; offset: number } {
  const totalLines = allLines.length;
  const end = Math.min(totalLines, offset - 1 + limit);
  const picked: string[] = [];
  let usedBytes = 0;
  let cutLine = false;
  for (let i = offset - 1; i < end; i++) {
    const piece = `${String(i + 1).padStart(4, '0')}| ${allLines[i] ?? ''}`;
    const add = Buffer.byteLength(piece, 'utf8') + (picked.length ? 1 : 0);
    if (usedBytes + add > byteCap) {
      // 一行都还没放进去（单行超长）：允许截断这一行，别返回空
      if (!picked.length) {
        /**
         * ★ v1.9.0：一次按字节截断，不再每轮重算整串。
         *   旧实现 `while (... Buffer.byteLength(p) > cap) p = p.slice(0, len-200)`：
         *   16MiB 单行 + 64KB 预算要扫约 8.4 万轮，同步卡住主线程。
         *   按字节切会在半个汉字处留 `\uFFFD`（3 字节，可能反超 cap），这里把尾部替换字符去掉。
         */
        let p = piece;
        if (Buffer.byteLength(p, 'utf8') > byteCap) {
          const buf = Buffer.from(p, 'utf8').subarray(0, byteCap);
          p = buf.toString('utf8');
          while (p.endsWith('\uFFFD')) p = p.slice(0, -1);
        }
        picked.push(p);
        usedBytes += Buffer.byteLength(p, 'utf8');
        cutLine = true;
      }
      break;
    }
    picked.push(piece);
    usedBytes += add;
  }
  return { picked, usedBytes, cutLine, offset };
}

function readLimits(opts: { offset?: number; limit?: number; budget?: TurnBudget }): { offset: number; limit: number; byteCap: number } {
  const offsetRaw = Number(opts.offset);
  const offset = Math.max(1, Number.isFinite(offsetRaw) ? Math.floor(offsetRaw) : 1);
  /**
   * ★ v0.14.10：默认**按字节预算读到底**，不再默认 200 行。
   *   200 行挡不住「447 行的规格读不完」，也挡不住「一行特别长」；真正的闸是「这次能吐多少字节」。
   *   `limit: 0` / 不传 = 读到底（行数硬顶 5000），显式 limit 仍按行数截。
   */
  const byteCap = Math.max(1024, Math.min(opts.budget?.readBytes ?? BUDGET_DEFAULTS.readBytes, READ_HARD_MAX_BYTES));
  const limitRaw = Number(opts.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), READ_MAX_LINES) : READ_MAX_LINES;
  return { offset, limit, byteCap };
}

export function readFileOp(
  agentId: string,
  rawPath: string,
  opts: { offset?: number; limit?: number; budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): ReadResult | FileError {
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}。先 list_dir 看一眼`);
  }
  if (st.isDirectory()) return fileError('is_dir', `${r.display} 是个目录，用 list_dir`);
  if (st.size > READ_FILE_MAX_BYTES) {
    return fileError('too_large', `文件 ${Math.round(st.size / 1024 / 1024)}MB，超过 ${READ_FILE_MAX_BYTES / 1024 / 1024}MB 不给读——先用 search_files 找片段`);
  }
  const buf = fs.readFileSync(r.abs);
  if (looksBinary(buf)) {
    logFileOp({ ts: Date.now(), agentId: r.agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'read', path: r.display, result: 'error', error: 'binary' });
    return fileError('binary', '这是二进制文件，不是文本');
  }
  const dec = decodeText(buf);
  if (isFileError(dec)) return dec;

  const allLines = dec.text.split(/\r?\n/);
  const totalLines = allLines.length;
  const { offset, limit, byteCap } = readLimits(opts);
  const { picked, usedBytes, cutLine } = pickLines(allLines, offset, limit, byteCap);
  const text = picked.join('\n');
  const toLine = offset - 1 + picked.length;
  const truncated = cutLine || toLine < totalLines;
  const nextOffset = truncated ? Math.min(totalLines, toLine + 1) : null;
  const hash = sha256Hex(buf);

  const outBytes = Buffer.byteLength(text, 'utf8');
  if (opts.budget) {
    const take = opts.budget.takeRead(outBytes);
    if (take !== true) return take;
  }
  logFileOp({
    ts: Date.now(),
    agentId: r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'read',
    path: r.display,
    bytes: buf.length,
    bytesReturned: outBytes,
    hash,
    encoding: dec.encoding,
    truncated,
    result: 'ok',
  });
  return {
    ok: true,
    path: r.display,
    text,
    encoding: dec.encoding,
    totalLines,
    fromLine: offset,
    toLine,
    truncated,
    nextOffset,
    bytes: buf.length,
    mtime: st.mtimeMs,
    hash,
  };
}

/**
 * ★ v0.17.2：`read_file` 的异步版 —— 只为了 pdf。
 *
 *   `.pdf` 先抽文本（抽出来的文本缓存到 `data/pdfcache/`），再走**同一套**分页与预算；
 *   非 pdf 直接转同步那条，行为一个字都不变（所以没必要把 readFileOp 整体 async 化，
 *   那会把 20 多个同步调用点全拖下水）。
 */
export async function readFileOpAsync(
  agentId: string,
  rawPath: string,
  opts: { offset?: number; limit?: number; budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): Promise<ReadResult | FileError> {
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  if (path.extname(r.abs).toLowerCase() !== '.pdf') return readFileOp(agentId, rawPath, opts);

  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}。先 list_dir 看一眼`);
  }
  if (st.isDirectory()) return fileError('is_dir', `${r.display} 是个目录，用 list_dir`);
  const ex = await extractPdfText(r.abs);
  if (!ex.ok) {
    logFileOp({
      ts: Date.now(),
      agentId: r.agentId,
      chatId: opts.chatId,
      turnId: opts.turnId,
      op: 'pdf',
      path: r.display,
      result: 'error',
      error: ex.code,
    });
    return fileError(ex.code, ex.error);
  }
  logFileOp({
    ts: Date.now(),
    agentId: r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'pdf',
    path: r.display,
    bytes: ex.bytes,
    hash: ex.hash,
    truncated: ex.truncatedPages,
    result: 'ok',
    error: ex.cached ? 'cache_hit' : undefined,
  });

  const allLines = ex.text.split(/\r?\n/);
  const totalLines = allLines.length;
  const { offset, limit, byteCap } = readLimits(opts);
  const { picked, usedBytes, cutLine } = pickLines(allLines, offset, limit, byteCap);
  const text = picked.join('\n');
  const toLine = offset - 1 + picked.length;
  const truncated = cutLine || toLine < totalLines;
  const nextOffset = truncated ? Math.min(totalLines, toLine + 1) : null;
  const outBytes = Buffer.byteLength(text, 'utf8');
  if (opts.budget) {
    const take = opts.budget.takeRead(outBytes);
    if (take !== true) return take;
  }
  logFileOp({
    ts: Date.now(),
    agentId: r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'read',
    path: r.display,
    bytes: ex.bytes,
    bytesReturned: outBytes,
    hash: ex.hash,
    encoding: 'pdf',
    truncated,
    result: 'ok',
  });
  return {
    ok: true,
    path: r.display,
    text,
    encoding: 'pdf',
    totalLines,
    fromLine: offset,
    toLine,
    truncated,
    nextOffset,
    bytes: ex.bytes,
    mtime: st.mtimeMs,
    hash: ex.hash,
    pdf: { pages: ex.pages, totalPages: ex.totalPages, cached: ex.cached, truncatedPages: ex.truncatedPages },
  };
}

// ---------------------------------------------------------------- stat（v0.17.0）

export interface StatResult {
  ok: true;
  path: string;
  size: number;
  mtime: number;
  /** 文本行数；二进制 / 超过 16MiB 拿不到就是 null */
  lines: number | null;
  /** 全文 sha256；超过 16MiB 不算，给 null */
  hash: string | null;
  kind: 'text' | 'binary';
  encoding: string | null;
  /** v0.17.2：pdf 标记（kind 仍是 binary，因为字节不是文本；但 read_file 能抽） */
  pdf?: { readable: boolean };
  note?: string;
}

/**
 * ★ v0.17.0 `stat`：写之前先看现状。
 *
 *   为什么不用 mtime 当版本号：FAT32 的 mtime 精度是 2 秒，同一秒里连着写两次分辨不出来；
 *   exFAT/NTFS 也不保证「改完 mtime 一定变」（同尺寸覆盖 + 时钟粒度）。
 *   内容是唯一不会撒谎的东西，所以版本 = sha256 全文。
 */
export function statFileOp(
  agentId: string,
  rawPath: string,
  opts: { chatId?: string; turnId?: string } = {},
): StatResult | FileError {
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}。先 list_dir 看一眼`);
  }
  if (st.isDirectory()) return fileError('is_dir', `${r.display} 是个目录，用 list_dir（stat 只能看文件）`);
  const ext = path.extname(r.abs).toLowerCase();
  const isPdf = ext === '.pdf';
  let kind: 'text' | 'binary' = isPdf ? 'binary' : 'text';
  let encoding: string | null = isPdf ? null : 'utf-8';
  let hash: string | null = null;
  let lines: number | null = null;
  let note: string | undefined;

  if (st.size <= READ_FILE_MAX_BYTES) {
    const buf = fs.readFileSync(r.abs);
    hash = sha256Hex(buf);
    if (isPdf) {
      note = '这是 PDF：read_file 能抽文本，write_file / append_file 写不了';
    } else if (looksBinary(buf)) {
      kind = 'binary';
      encoding = null;
      note = '二进制文件，read_file 读不了';
    } else {
      const dec = decodeText(buf);
      if (isFileError(dec)) {
        kind = 'binary';
        encoding = null;
        note = dec.error;
      } else {
        encoding = dec.encoding;
        lines = dec.text.split(/\r?\n/).length;
      }
    }
  } else {
    note = `文件 ${Math.round(st.size / 1024 / 1024)}MB，超过 ${READ_FILE_MAX_BYTES / 1024 / 1024}MB，不算 hash 与行数`;
    kind = isPdf ? 'binary' : 'text';
    encoding = null;
  }

  logFileOp({
    ts: Date.now(),
    agentId: r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'read',
    path: r.display,
    bytes: st.size,
    hash: hash ?? undefined,
    result: 'ok',
    error: 'stat',
  });
  return {
    ok: true,
    path: r.display,
    size: st.size,
    mtime: st.mtimeMs,
    lines,
    hash,
    kind,
    encoding,
    ...(isPdf ? { pdf: { readable: true } } : {}),
    ...(note ? { note } : {}),
  };
}

// ---------------------------------------------------------------- 列表

export interface DirEntryInfo {
  name: string;
  kind: 'file' | 'dir';
  size: number;
  mtime: number;
}

/** 极简 glob（只支持 * 和 ?，不支持 **；不引依赖） */
export function globMatch(name: string, glob: string): boolean {
  /**
   * ★ v1.9.0：改成 O(n×m) 的 DP，不再拼 RegExp。
   *   以前 `*a*a*a*a*b` 这类模式在 `[^/\\]*` 上有指数回溯（64 字符名 + 10 个 `*` 就能卡住主线程），
   *   而 `name_filter` 是模型直接给的参数。
   *   语义与旧实现对齐：忽略大小写、`*` 不跨 `/` 与 `\`；`?` 只匹配一个**非分隔符**字符（旧版 `.` 会跨分隔符）。
   */
  const s = name;
  const p = glob;
  const isSep = (c: string): boolean => c === '/' || c === '\\';
  const n = s.length;
  const m = p.length;
  let prev = new Array<boolean>(m + 1).fill(false);
  prev[0] = true;
  for (let j = 1; j <= m; j++) prev[j] = prev[j - 1] && p[j - 1] === '*';
  for (let i = 1; i <= n; i++) {
    const cur = new Array<boolean>(m + 1).fill(false);
    const ch = s[i - 1];
    for (let j = 1; j <= m; j++) {
      const pc = p[j - 1];
      if (pc === '*') {
        // `*` 消耗一个字符时不能是分隔符；零宽度（cur[j-1]）不受限
        cur[j] = (prev[j] && !isSep(ch)) || cur[j - 1];
      } else if (pc === '?') {
        cur[j] = prev[j - 1] && !isSep(ch);
      } else {
        cur[j] = prev[j - 1] && pc.toLowerCase() === ch.toLowerCase();
      }
    }
    prev = cur;
  }
  return prev[m];
}

export function listDirOp(
  agentId: string,
  rawPath: string,
  opts: { limit?: number; nameFilter?: string; budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): { ok: true; path: string; entries: DirEntryInfo[]; total: number; truncated: boolean; bytes: number } | FileError {
  /**
   * ★ v0.14.6：`list_dir('extra')` 是**合成**的 —— 那些目录不在 PodChat 的 data/ 下面，
   *   而是用户挂的本机目录。`resolvePath` 对空别名会报错（正确：读文件必须给别名），
   *   所以这里先拦一层，把「挂了哪几个只读区」列出来给模型看。
   */
  const rawList = String(rawPath ?? '').trim() || 'self';
  const listSplit = splitVirtualPath(rawList);
  if (!isFileError(listSplit) && listSplit.root === 'extra' && listSplit.segments.length === 0) {
    const entries: DirEntryInfo[] = readExtraRoots().map((r) => {
      let mtime = 0;
      try {
        mtime = fs.statSync(r.path).mtimeMs;
      } catch {
        /* 目录暂时不在也列出来，模型读的时候会拿到具体错误 */
      }
      return { name: r.alias, kind: 'dir' as const, size: 0, mtime };
    });
    const bytes = Buffer.byteLength(JSON.stringify(entries), 'utf8');
    if (opts.budget) {
      const take = opts.budget.takeRead(bytes);
      if (take !== true) return take;
    }
    logFileOp({ ts: Date.now(), agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'list', path: 'extra', bytesReturned: bytes, result: 'ok' });
    return { ok: true, path: 'extra', entries, total: entries.length, truncated: false, bytes };
  }
  const r = resolvePath(agentId, rawPath || 'self', 'list');
  if (isFileError(r)) return r;
  if (!fs.existsSync(r.abs)) return fileError('not_found', `没有这个目录：${r.display}`);
  if (!fs.statSync(r.abs).isDirectory()) {
    // 给文件也能列（当成单条），比报错友好
    const st = fs.statSync(r.abs);
    return { ok: true, path: r.display, entries: [{ name: path.basename(r.abs), kind: 'file', size: st.size, mtime: st.mtimeMs }], total: 1, truncated: false, bytes: st.size };
  }
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? LIST_DEFAULT)), LIST_MAX);
  let names: string[] = [];
  try {
    names = fs.readdirSync(r.abs);
  } catch (e) {
    return fileError('not_found', `读不了这个目录：${(e as Error).message}`);
  }
  if (opts.nameFilter && opts.nameFilter.length > NAME_FILTER_MAX) {
    // ★ v1.9.0：超长直接报错，不截断 —— 截断等于把「你筛的那些名字」静默换成了别的一批
    return fileError('invalid_path', `name_filter 太长了（上限 ${NAME_FILTER_MAX} 字符，收到 ${opts.nameFilter.length}）`);
  }
  if (opts.nameFilter) names = names.filter((n) => globMatch(n, opts.nameFilter!));
  const entries: DirEntryInfo[] = [];
  for (const n of names.sort()) {
    try {
      const st = fs.statSync(path.join(r.abs, n));
      entries.push({ name: n, kind: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size, mtime: st.mtimeMs });
    } catch {
      /* 坏条目跳过 */
    }
  }
  /**
   * ★ v0.18.2：`list_dir('shared/agents')` 按 **mtime 倒序**。
   *   交接 note 会滚出上下文窗口，B 想「最近谁发布了什么」时这是最低成本的兜底。
   */
  if (r.display.replace(/\/+$/, '') === 'shared/agents') entries.sort((a, b) => b.mtime - a.mtime);
  const total = entries.length;
  const truncated = total > limit;
  const shown = entries.slice(0, limit);
  const bytes = Buffer.byteLength(JSON.stringify(shown), 'utf8');
  if (opts.budget) {
    const take = opts.budget.takeRead(bytes);
    if (take !== true) return take;
  }
  logFileOp({ ts: Date.now(), agentId: r.agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'list', path: r.display, bytesReturned: bytes, truncated, result: 'ok' });
  return { ok: true, path: r.display, entries: shown, total, truncated, bytes };
}

// ---------------------------------------------------------------- 写

export interface WriteResult {
  ok: true;
  /** v0.15.0：写的是哪个根（发布区要按 `shared` 入索引） */
  root: 'self' | 'shared';
  path: string;
  bytes: number;
  created: boolean;
  hash: string;
  /**
   * ★★ v1.4.0：落盘后的**磁盘真实 mtime**（`Math.floor(st.mtimeMs)`）。
   *
   *   为什么要有这个字段：写完之后要把文件塞进全文索引，而索引那边判「要不要重建」
   *   看的是 `live.mtime === Math.floor(st.mtimeMs)`。以前调用方传的是 `Date.now()`，
   *   与磁盘 mtime 差 1~2 ms（实测 20 次写里 16 次不等，80%），
   *   于是下一次启动扫描把这些文件全部判成「变了」、整份重建 → FTS 里堆 tombstone。
   *
   *   这里 stat 一次把真实值带回给调用方，**让写路径和扫描路径用同一个口径**。
   *   拿不到时（极端情况：写完立刻被删）退回写入时刻，不至于让调用方崩。
   */
  mtime: number;
  usage: Usage;
}

/** v0.17.0：单次追加上限 1MB（和「每轮写 1MB」同一口径），超了让模型分几次写 */
export const APPEND_MAX_BYTES = 1024 * 1024;

interface WritePlan {
  r: ResolvedPath;
  data: Buffer;
  isPublish: boolean;
}

function planWrite(agentId: string, rawPath: string, content: string): WritePlan | FileError {
  const r = resolvePath(agentId, rawPath, 'write');
  if (isFileError(r)) return r;
  if (!r.rel || r.rel.endsWith('/')) return fileError('invalid_path', '要给一个文件名，不是目录');
  const ext = path.extname(r.abs).toLowerCase();
  if (!TEXT_EXTS.has(ext)) {
    return fileError('binary', `只能写文本文件（${[...TEXT_EXTS].join(' ')}），代码请放 md 代码块`);
  }
  const data = Buffer.from(String(content ?? ''), 'utf8');
  if (data.length > WRITE_MAX_BYTES) {
    return fileError('too_large', `单次最多写 ${WRITE_MAX_BYTES / 1024}KB，这次 ${Math.round(data.length / 1024)}KB`);
  }
  if (data.length > FILE_MAX_BYTES) return fileError('file_too_big', '单文件上限 1MB');
  return { r, data, isPublish: r.root === 'shared' };
}

/**
 * ★★ v1.8.1（F8b）：发布区里「已存在且不是自己写过的」文件，不许覆盖/追加。
 *
 * 旧行为：写路径不查 `publishOwnedBy`，覆盖完却在审计里记一条 `publish_write` ——
 * 覆盖动作反而给自己发了删除权，用户拖进发布目录的参考资料被 agent 静默改掉还能删。
 */
function publishTakeover(p: { r: ResolvedPath; isPublish: boolean }, agentId: string): FileError | null {
  if (!p.isPublish) return null;
  if (!fs.existsSync(p.r.abs)) return null;
  if (publishOwnedBy(agentId, p.r.display)) return null;
  return fileError('publish_not_owned', `${p.r.display} 不是你自己写的（可能是用户放进来的），不能覆盖或追加。要改去 设置 → 共享区`);
}

function sizeOfSync(abs: string): number {
  try {
    return fs.statSync(abs).size;
  } catch {
    return 0;
  }
}

/**
 * 配额判定：覆盖/追加按**增量**算，新建按**文件数**算。
 * ★ v0.15.0：发布区配额按 agent 单算，不占 self 的 100MB；
 *   覆盖写按增量（`delta ≤ 0` 直接放行），否则「已经写满、只想原地改小」会被误杀。
 */
function checkGrowQuota(r: ResolvedPath, deltaBytes: number, created: boolean): FileError | null {
  if (r.root === 'shared') {
    const dirName = publishDirOfRel(r.rel) ?? '';
    const q = publishQuota();
    const used = publishUsageOfDir(dirName);
    const capBytes = q.mb * 1024 * 1024;
    if (deltaBytes > 0 && used.bytes + deltaBytes > capBytes) {
      return fileError(
        'publish_quota',
        `发布区满了（上限 ${q.mb}MB，当前 ${Math.round(used.bytes / 1024 / 1024)}MB）。删几个文件，或去 设置 → 共享区 调大上限`,
      );
    }
    if (created && used.files + 1 > q.files) {
      return fileError('publish_quota', `发布区文件数到顶了（上限 ${q.files} 个，当前 ${used.files} 个）。删几个，或去 设置 → 共享区 调大上限`);
    }
    return null;
  }
  const usage = usageOf(r.agentId);
  if (deltaBytes > 0 && usage.bytes + deltaBytes > SELF_QUOTA_BYTES) {
    return fileError('quota_exceeded', `工作区已满（${Math.round(SELF_QUOTA_BYTES / 1024 / 1024)}MB）。删除文件会立即释放配额（移进回收站，可恢复）`);
  }
  if (created && usage.files + 1 > SELF_QUOTA_FILES) {
    return fileError('quota_exceeded', `文件数到顶了（${SELF_QUOTA_FILES} 个）。删除文件会立即释放配额（移进回收站，可恢复）`);
  }
  return null;
}

function finishWrite(p: WritePlan, bytes: number, created: boolean, opts: { chatId?: string; turnId?: string }): WriteResult {
  const hash = sha256Hex(p.data);
  /**
   * ★★ v1.4.0：这里 stat 一次拿**磁盘真实 mtime**给调用方。
   *
   *   `Date.now()` 是「我写的时候」的墙钟，而 `filesystem` 记的 mtime 是「写完那一刻」，
   *   两者差 1~2 ms 是常态（同一次事件循环里写盘 + 记时间，盘那边通常会晚一点）。
   *   索引的判据是 `live.mtime === Math.floor(st.mtimeMs)`，
   *   所以传 `Date.now()` 等于**每次写都埋一颗「下次扫描判成变了」的雷**。
   *
   *   放在 `finishWrite` 而不是让每个调用方自己 stat：两张写路径（write / append）
   *   都走这里，一处改完就都在同一口径上，不会出现「一处对了另一处还错」。
   */
  let mtime = Date.now();
  try {
    mtime = Math.floor(fs.statSync(p.r.abs).mtimeMs);
  } catch {
    /* 写完立刻被删 / 权限变了：退回墙钟，不让调用方崩 */
  }
  logFileOp({
    ts: Date.now(),
    agentId: p.r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    // ★ 发布区写记 `publish_write`：删除权限要按「谁写过」判（用户的文件删不掉）
    op: p.isPublish ? 'publish_write' : 'write',
    path: p.r.display,
    bytes,
    hash,
    result: 'ok',
  });
  return {
    ok: true,
    root: p.isPublish ? 'shared' : 'self',
    path: p.r.display,
    bytes,
    created,
    hash,
    mtime,
    // ★ 发布区写要回**发布区**的用量，别把 self 的数报给模型看（v0.15.0 review 补）
    usage: p.isPublish ? publishUsageOfDir(publishDirOfRel(p.r.rel) ?? '') : usageOf(p.r.agentId),
  };
}

export function writeFileOp(
  agentId: string,
  rawPath: string,
  content: string,
  opts: { budget?: TurnBudget; chatId?: string; turnId?: string; ifMatch?: string } = {},
): WriteResult | FileError {
  const p = planWrite(agentId, rawPath, content);
  if (isFileError(p)) return p;
  const takeover = publishTakeover(p, agentId);
  if (takeover) return takeover;
  if (opts.ifMatch !== undefined) {
    const cur = hashOfFileSync(p.r.abs);
    if (cur === null || cur !== normalizeHash(opts.ifMatch)) return conflictError(p.r.display);
  }
  const existing = sizeOfSync(p.r.abs);
  const q = checkGrowQuota(p.r, p.data.length - existing, existing === 0);
  if (q) return q;
  if (opts.budget) {
    const take = opts.budget.takeWrite(p.data.length);
    if (take !== true) return take;
  }
  // 原子写：.tmp 同名 + rename
  fs.mkdirSync(path.dirname(p.r.abs), { recursive: true });
  const tmp = p.r.abs + '.tmp';
  fs.writeFileSync(tmp, p.data);
  fs.renameSync(tmp, p.r.abs);
  return finishWrite(p, p.data.length, existing === 0, opts);
}

/**
 * ★ v0.17.0 异步版：文件写入走 `fs.promises`，整段「校验 hash → 配额 → 落盘」在
 *   `withPathLock` 的临界区里。两个并发 `if_match` 写**只有一个能成功**（见验收
 *   `accept-file-edit` 的并发用例）—— 把锁去掉，两个都会读到旧 hash 然后都写成功。
 */
export async function writeFileOpAsync(
  agentId: string,
  rawPath: string,
  content: string,
  opts: { budget?: TurnBudget; chatId?: string; turnId?: string; ifMatch?: string } = {},
): Promise<WriteResult | FileError> {
  const p = planWrite(agentId, rawPath, content);
  if (isFileError(p)) return p;
  return withPathLock(p.r.key, async () => {
    const takeover = publishTakeover(p, agentId);
    if (takeover) return takeover;
    if (opts.ifMatch !== undefined) {
      const cur = await hashOfFileAsync(p.r.abs);
      if (cur === null || cur !== normalizeHash(opts.ifMatch)) return conflictError(p.r.display);
    }
    let existing = 0;
    try {
      existing = (await fs.promises.stat(p.r.abs)).size;
    } catch {
      existing = 0;
    }
    const q = checkGrowQuota(p.r, p.data.length - existing, existing === 0);
    if (q) return q;
    if (opts.budget) {
      const take = opts.budget.takeWrite(p.data.length);
      if (take !== true) return take;
    }
    await fs.promises.mkdir(path.dirname(p.r.abs), { recursive: true });
    const tmp = p.r.abs + '.tmp';
    await fs.promises.writeFile(tmp, p.data);
    await fs.promises.rename(tmp, p.r.abs);
    return finishWrite(p, p.data.length, existing === 0, opts);
  });
}

// ---------------------------------------------------------------- 追加（v0.17.0）

export interface AppendResult {
  ok: true;
  root: 'self' | 'shared';
  path: string;
  /** 实际写进去的字节数（含自动补的那个换行） */
  appended: number;
  /** 追加后的文件大小 */
  bytes: number;
  hash: string;
  /** ★★ v1.4.0：落盘后的磁盘真实 mtime（与 `WriteResult.mtime` 同一口径，理由见那里） */
  mtime: number;
  /** 文件末尾本来不是换行，我们替它补了一个 */
  addedNewline: boolean;
  usage: Usage;
}

interface AppendPlan {
  r: ResolvedPath;
  data: Buffer;
  isPublish: boolean;
}

function planAppend(agentId: string, rawPath: string, content: string): AppendPlan | FileError {
  const r = resolvePath(agentId, rawPath, 'write');
  if (isFileError(r)) return r;
  if (!r.rel || r.rel.endsWith('/')) return fileError('invalid_path', '要给一个文件名，不是目录');
  const ext = path.extname(r.abs).toLowerCase();
  if (!TEXT_EXTS.has(ext)) return fileError('binary', `只能往文本文件里追加（${[...TEXT_EXTS].join(' ')}）`);
  const data = Buffer.from(String(content ?? ''), 'utf8');
  if (data.length === 0) return fileError('invalid_path', 'content 是空的，没有东西可追加');
  if (data.length > APPEND_MAX_BYTES) {
    return fileError('too_large', `单次最多追加 ${APPEND_MAX_BYTES / 1024}KB，这次 ${Math.round(data.length / 1024)}KB —— 分几次写`);
  }
  return { r, data, isPublish: r.root === 'shared' };
}

/** 最后一个字节是不是 `\n`（空文件当「不需要补」） */
function endsWithNewlineSync(abs: string, size: number): boolean {
  if (size <= 0) return true;
  try {
    const fd = fs.openSync(abs, 'r');
    try {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      return b[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true;
  }
}

/**
 * ★ v0.17.0：追加前必须确认「原文件是 UTF-8 文本」。
 *
 *   追加写的是 **UTF-8 字节**。原文件要是 GBK，追加完就是「前一半 GBK + 后一半 UTF-8」，
 *   两边都解不干净 —— 这是**静默损坏**，而不是报错。所以宁可拒绝，让模型改用 write_file
 *   重写整篇（它读的时候已经看到内容了）。
 */
function checkAppendable(abs: string, display: string): FileError | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(abs);
  } catch {
    return fileError('not_found', `没有 ${display}`);
  }
  if (looksBinary(buf)) return fileError('binary', `${display} 是二进制文件，追加不了`);
  const dec = decodeText(buf);
  if (isFileError(dec)) return dec;
  if (dec.encoding !== 'utf-8') {
    return fileError(
      'encoding_unknown',
      `${display} 是 ${dec.encoding.toUpperCase()} 编码，追加 UTF-8 会把文件写坏。要改就 read_file 读出来，再用 write_file 整篇重写`,
    );
  }
  return null;
}

function appendPayload(p: AppendPlan, size: number, raw: boolean): { payload: Buffer; addedNewline: boolean } {
  const addedNewline = !raw && !endsWithNewlineSync(p.r.abs, size);
  return { payload: addedNewline ? Buffer.concat([Buffer.from('\n'), p.data]) : p.data, addedNewline };
}

function finishAppend(p: AppendPlan, payload: Buffer, addedNewline: boolean, opts: { chatId?: string; turnId?: string }): AppendResult | FileError {
  const buf = fs.readFileSync(p.r.abs);
  const hash = sha256Hex(buf);
  logFileOp({
    ts: Date.now(),
    agentId: p.r.agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'append',
    path: p.r.display,
    bytes: payload.length,
    hash,
    result: 'ok',
  });
  return {
    ok: true,
    root: p.isPublish ? 'shared' : 'self',
    path: p.r.display,
    appended: payload.length,
    bytes: buf.length,
    hash,
    // ★★ v1.4.0：与 WriteResult.mtime 同一口径 —— 拿磁盘真实值，不拿墙钟
    mtime: (() => {
      try {
        return Math.floor(fs.statSync(p.r.abs).mtimeMs);
      } catch {
        return Date.now();
      }
    })(),
    addedNewline,
    usage: p.isPublish ? publishUsageOfDir(publishDirOfRel(p.r.rel) ?? '') : usageOf(p.r.agentId),
  };
}

export function appendFileOp(
  agentId: string,
  rawPath: string,
  content: string,
  opts: { ifMatch?: string; raw?: boolean; budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): AppendResult | FileError {
  const p = planAppend(agentId, rawPath, content);
  if (isFileError(p)) return p;
  const takeover = publishTakeover(p, agentId);
  if (takeover) return takeover;
  const cur = hashOfFileSync(p.r.abs);
  if (cur === null) {
    return fileError('not_found', `没有 ${p.r.display}。append_file **不建文件** —— 要新建用 write_file，要改现有文件先 stat 看 hash`);
  }
  if (opts.ifMatch !== undefined && cur !== normalizeHash(opts.ifMatch)) return conflictError(p.r.display);
  const enc = checkAppendable(p.r.abs, p.r.display);
  if (enc) return enc;
  const size = sizeOfSync(p.r.abs);
  const { payload, addedNewline } = appendPayload(p, size, opts.raw === true);
  if (size + payload.length > FILE_MAX_BYTES) {
    return fileError('file_too_big', `追加后会超过单文件上限 1MB（现在 ${size} 字节，这次要加 ${payload.length} 字节）`);
  }
  const q = checkGrowQuota(p.r, payload.length, false);
  if (q) return q;
  if (opts.budget) {
    const take = opts.budget.takeWrite(payload.length);
    if (take !== true) return take;
  }
  fs.appendFileSync(p.r.abs, payload);
  return finishAppend(p, payload, addedNewline, opts);
}

export async function appendFileOpAsync(
  agentId: string,
  rawPath: string,
  content: string,
  opts: { ifMatch?: string; raw?: boolean; budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): Promise<AppendResult | FileError> {
  const p = planAppend(agentId, rawPath, content);
  if (isFileError(p)) return p;
  return withPathLock(p.r.key, async () => {
    const takeover = publishTakeover(p, agentId);
    if (takeover) return takeover;
    const cur = await hashOfFileAsync(p.r.abs);
    if (cur === null) {
      return fileError('not_found', `没有 ${p.r.display}。append_file **不建文件** —— 要新建用 write_file，要改现有文件先 stat 看 hash`);
    }
    if (opts.ifMatch !== undefined && cur !== normalizeHash(opts.ifMatch)) return conflictError(p.r.display);
    const enc = checkAppendable(p.r.abs, p.r.display);
    if (enc) return enc;
    const size = (await fs.promises.stat(p.r.abs)).size;
    const { payload, addedNewline } = appendPayload(p, size, opts.raw === true);
    if (size + payload.length > FILE_MAX_BYTES) {
      return fileError('file_too_big', `追加后会超过单文件上限 1MB（现在 ${size} 字节，这次要加 ${payload.length} 字节）`);
    }
    const q = checkGrowQuota(p.r, payload.length, false);
    if (q) return q;
    if (opts.budget) {
      const take = opts.budget.takeWrite(payload.length);
      if (take !== true) return take;
    }
    await fs.promises.appendFile(p.r.abs, payload);
    return finishAppend(p, payload, addedNewline, opts);
  });
}

// ---------------------------------------------------------------- 删 / 回收站

/**
 * ★★ v1.8.1（F8）：回收站配额闸，同步/异步删除共用。
 *
 * 旧判据是「当前用量 > 50MB」——既没把这次要放进去的体积算进去，
 * 也不在 purge 后复检；异步删除那条路更是完全不查。结果 agent 的
 * `delete_file` 可以无限往回收站里塞，50MB 上限形同虚设。
 */
function ensureTrashRoom(agentId: string, incomingBytes: number): FileError | null {
  let usage = trashUsageOf(agentId);
  if (usage.bytes + incomingBytes <= TRASH_QUOTA_BYTES) return null;
  const purged = purgeOldTrash(agentId, TRASH_MAX_AGE_DAYS);
  if (purged > 0) usage = trashUsageOf(agentId);
  if (usage.bytes + incomingBytes <= TRASH_QUOTA_BYTES) return null;
  return fileError('trash_full', '回收站满了（50MB）且里面都是最近 30 天的文件。让用户在资源管理器里清一下回收站');
}

/** 同一 agent 的异步删除串行化：两个并发删除都读到旧用量会双双过关 */
const trashQueues = new Map<string, Promise<unknown>>();
function withTrashLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = trashQueues.get(agentId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  trashQueues.set(agentId, run.catch(() => undefined));
  return run;
}

function deleteSync(agentId: string, r: ResolvedPath, opts: { chatId?: string; turnId?: string }): { ok: true; path: string; trashedAs: string; publish?: boolean; bytes?: number } | FileError {
  /**
   * ★ v0.15.0 发布区：`publish_delete` 是**真删**（F-03 的第三个例外）。
   *   不进 `.trash/shared` 的理由写在 §29.13：回收站没上限也没清理口，agent 是新高产源，
   *   软删会让「写不进也删不掉」同时成立。
   * ★ 但只有**自己写过的**才能删（按审计 `publish_write` 认）：用户拖进发布目录的参考资料
   *   算它的配额，却不能被它删掉 —— 那不可逆（评审三轮第 2 条）。
   */
  if (r.root === 'shared') {
    if (!publishOwnedBy(agentId, r.display)) {
      return fileError('publish_not_owned', `${r.display} 不是你自己写的（可能是用户放进来的），删不了。要删去 设置 → 共享区`);
    }
    const size = fs.statSync(r.abs).size;
    fs.unlinkSync(r.abs);
    logFileOp({ ts: Date.now(), agentId: r.agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'publish_delete', path: r.display, bytes: size, result: 'ok' });
    return { ok: true, path: r.display, trashedAs: '', publish: true, bytes: size };
  }

  // 回收站配额：把这次要放进去的体积一起算，purge 后复检（★ v1.8.1 F8）
  const size = fs.statSync(r.abs).size;
  const room = ensureTrashRoom(r.agentId, size);
  if (room) return room;
  const trashDir = rootsFor(r.agentId).trash;
  fs.mkdirSync(trashDir, { recursive: true });
  const base = r.rel.replace(/[\\/]+/g, '_');
  const stamp = Date.now();
  const hash6 = crypto.createHash('sha256').update(r.abs + stamp).digest('hex').slice(0, 6);
  const name = `${base}.${stamp}.${hash6}`;
  const dest = path.join(trashDir, name);
  fs.renameSync(r.abs, dest);
  logFileOp({ ts: Date.now(), agentId: r.agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'delete', path: r.display, bytes: size, result: 'ok' });
  return { ok: true, path: r.display, trashedAs: name };
}

export function deleteFileOp(
  agentId: string,
  rawPath: string,
  opts: { chatId?: string; turnId?: string; ifMatch?: string } = {},
): { ok: true; path: string; trashedAs: string; publish?: boolean; bytes?: number } | FileError {
  const r = resolvePath(agentId, rawPath, 'write');
  if (isFileError(r)) return r;
  if (!fs.existsSync(r.abs)) {
    // ★ 带 if_match 时「不存在」也是冲突：你手里的版本和现实对不上
    if (opts.ifMatch !== undefined) return conflictError(r.display);
    return fileError('not_found', `没有 ${r.display}，别删空气`);
  }
  if (fs.statSync(r.abs).isDirectory()) return fileError('is_dir', '目录不能直接删（只支持删单个文件）');
  if (opts.ifMatch !== undefined) {
    const cur = hashOfFileSync(r.abs);
    if (cur === null || cur !== normalizeHash(opts.ifMatch)) return conflictError(r.display);
  }
  return deleteSync(agentId, r, opts);
}

export async function deleteFileOpAsync(
  agentId: string,
  rawPath: string,
  opts: { chatId?: string; turnId?: string; ifMatch?: string } = {},
): Promise<{ ok: true; path: string; trashedAs: string; publish?: boolean; bytes?: number } | FileError> {
  const r = resolvePath(agentId, rawPath, 'write');
  if (isFileError(r)) return r;
  return withPathLock(r.key, async () => {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(r.abs);
    } catch {
      if (opts.ifMatch !== undefined) return conflictError(r.display);
      return fileError('not_found', `没有 ${r.display}，别删空气`);
    }
    if (st.isDirectory()) return fileError('is_dir', '目录不能直接删（只支持删单个文件）');
    if (opts.ifMatch !== undefined) {
      const cur = await hashOfFileAsync(r.abs);
      if (cur === null || cur !== normalizeHash(opts.ifMatch)) return conflictError(r.display);
    }
    if (r.root === 'shared') return deleteSync(agentId, r, opts);
    /**
     * ★★ v1.8.1（F8）：配额闸 + 同一 agent 串行化。
     *   旧异步删除完全不查 `TRASH_QUOTA_BYTES`，而 agent 的 `delete_file` 正是走这条路。
     */
    return withTrashLock(r.agentId, async () => {
      const room = ensureTrashRoom(r.agentId, st.size);
      if (room) return room;
      // 自己区：移进回收站（同步 rename 就够，目录会被 mkdir 建好）
      const trashDir = rootsFor(r.agentId).trash;
      fs.mkdirSync(trashDir, { recursive: true });
      const base = r.rel.replace(/[\\/]+/g, '_');
      const stamp = Date.now();
      const hash6 = crypto.createHash('sha256').update(r.abs + stamp).digest('hex').slice(0, 6);
      const name = `${base}.${stamp}.${hash6}`;
      const dest = path.join(trashDir, name);
      await fs.promises.rename(r.abs, dest);
      logFileOp({ ts: Date.now(), agentId: r.agentId, chatId: opts.chatId, turnId: opts.turnId, op: 'delete', path: r.display, bytes: st.size, result: 'ok' });
      return { ok: true, path: r.display, trashedAs: name };
    });
  });
}

/** FIFO 清掉回收站里超过 N 天的；返回清掉的个数（真删，要审计） */
export function purgeOldTrash(agentId: string, olderThanDays = TRASH_MAX_AGE_DAYS): number {
  const safeId = safeAgentId(agentId);
  if (!safeId) return 0;
  const dir = rootsFor(safeId).trash;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - olderThanDays * 86_400_000;
  const victims: { name: string; mtime: number; size: number }[] = [];
  for (const n of entries) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile() && st.mtimeMs < cutoff) victims.push({ name: n, mtime: st.mtimeMs, size: st.size });
    } catch {
      /* ignore */
    }
  }
  victims.sort((a, b) => a.mtime - b.mtime);
  let purged = 0;
  for (const v of victims) {
    try {
      fs.unlinkSync(path.join(dir, v.name));
      purged += 1;
      logFileOp({ ts: Date.now(), agentId: safeId, op: 'delete', path: `.trash/${v.name}`, bytes: v.size, result: 'ok', error: `purge>${olderThanDays}d` });
    } catch {
      /* ignore */
    }
  }
  return purged;
}

export function emptyTrashOp(
  agentId: string,
  olderThanDays: number,
  opts: { chatId?: string; turnId?: string } = {},
): { ok: true; deleted: number; remaining: number } | FileError {
  const days = Math.floor(Number(olderThanDays));
  if (!Number.isFinite(days) || days < EMPTY_TRASH_MIN_DAYS) {
    return fileError('invalid_path', `只能清 ${EMPTY_TRASH_MIN_DAYS} 天以前的（收到 ${olderThanDays}）。这是唯一不可逆的操作，门槛不能再低`);
  }
  const safeId = safeAgentId(agentId);
  if (!safeId) return fileError('invalid_path', 'agentId 不合法');
  const dir = rootsFor(safeId).trash;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: true, deleted: 0, remaining: 0 };
  }
  const cutoff = Date.now() - days * 86_400_000;
  const candidates: { name: string; mtime: number; size: number }[] = [];
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile() && st.mtimeMs < cutoff) candidates.push({ name: n, mtime: st.mtimeMs, size: st.size });
    } catch {
      /* ignore */
    }
  }
  candidates.sort((a, b) => a.mtime - b.mtime);
  let bytes = 0;
  let deleted = 0;
  for (const c of candidates) {
    if (deleted >= EMPTY_TRASH_MAX_FILES || bytes + c.size > EMPTY_TRASH_MAX_BYTES) break;
    try {
      fs.unlinkSync(path.join(dir, c.name));
      bytes += c.size;
      deleted += 1;
    } catch {
      /* ignore */
    }
  }
  const remaining = Math.max(0, candidates.length - deleted);
  logFileOp({ ts: Date.now(), agentId: safeId, chatId: opts.chatId, turnId: opts.turnId, op: 'empty_trash', path: '.trash', bytes, result: 'ok', error: `olderThan=${days}d deleted=${deleted}` });
  return { ok: true, deleted, remaining };
}

// ---------------------------------------------------------------- 发文件

export interface SendFilePayload {
  ok: true;
  name: string;
  mime: string;
  bytes: number;
  data: Buffer;
  /** 展示路径，落 body.text 用 */
  path: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain',
  '.html': 'text/html',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.sql': 'text/plain',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.ps1': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

/** 读出来准备发（真正落消息由 turn.ts 做，和 send_sticker 同一套） */
export function prepareSendFile(agentId: string, rawPath: string, budget?: TurnBudget): SendFilePayload | FileError {
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}`);
  }
  if (st.isDirectory()) return fileError('is_dir', '目录不能直接发');
  if (st.size > FILE_MAX_BYTES) return fileError('file_too_big', '单文件上限 1MB，发不了');
  if (budget) {
    const take = budget.takeSend();
    if (take !== true) return take;
  }
  const data = fs.readFileSync(r.abs);
  const ext = path.extname(r.abs).toLowerCase();
  return {
    ok: true,
    name: path.basename(r.abs),
    mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    bytes: data.length,
    data,
    path: r.display,
  };
}

// ---------------------------------------------------------------- 启动清理

/** 把遗留的 .tmp 与过期回收站清一遍（启动时跑） */
export function sweepDisk(agentIds: string[]): { tmp: number; purged: number } {
  let tmp = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.tmp')) {
        try {
          fs.unlinkSync(full);
          tmp += 1;
        } catch {
          /* ignore */
        }
      }
    }
  };
  for (const id of agentIds) walk(rootsFor(id).self);
  let purged = 0;
  for (const id of agentIds) purged += purgeOldTrash(id, TRASH_MAX_AGE_DAYS);
  return { tmp, purged };
}

export function selfRoot(agentId: string): string {
  return rootsFor(agentId).self;
}

export function sharedRoot(): string {
  return rootsFor('nobody').shared;
}
