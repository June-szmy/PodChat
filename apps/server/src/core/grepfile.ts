// 正文搜索 `grep_file`（v0.17.1）
//
// 为什么不是「再给 read_file 加个参数」：
//   · `read_file` 分页找一行要读全篇（489 行的文档要 4 轮）；
//   · `search_files`（FTS5 trigram）给的是「哪 1~2KB 块」，不是行号，而且只覆盖 ≤4MB。
//   **FTS 解决「有没有提过 X」，grep 解决「X 在第几行」。**
//
// ReDoS 三层（缺一不可，措辞按评审修正过）：
//   ① 长度闸：pattern ≤ 200 字符
//   ② 静态检查：只拒**最明显的嵌套量词** `(a+)+` / `(a*)*`，其余放行（误杀比漏杀更难解释）
//   ③ 可中断执行：正则在 worker_threads 里跑，主线程计时，超时 `terminate()` 并重建 worker
//      ——「主线程不能中断正在跑的正则」是对的，但**主线程可以 terminate 整个 worker**。
//
// ★ 路径解析与越权校验**留在主线程**；worker 只收到已校验的绝对路径列表 + pattern。
//   别让 worker 自己解析虚拟路径：阴性用例会多一个漏洞面（小克提的）。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import picomatch from 'picomatch';
import { fileError, isFileError, logFileOp, resolvePath, TEXT_EXTS, type FileError, type TurnBudget } from './files.js';

export const GREP_MAX_PATTERN = 200;
export const GREP_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const GREP_MAX_FILES = 2000;
export const GREP_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const GREP_HITS_DEFAULT = 50;
export const GREP_HITS_MAX = 200;
export const GREP_LINE_MAX = 500;
/** 单文件超时：800ms 还没搜完 = 这个正则在这个文件上炸了，跳过它继续 */
export const GREP_FILE_TIMEOUT_MS = Number(process.env.PODCHAT_GREP_TIMEOUT_MS) > 0 ? Number(process.env.PODCHAT_GREP_TIMEOUT_MS) : 800;
/** 整次搜索的墙钟上限：挡住「2000 个文件每个 800ms」这种极端情况 */
export const GREP_TOTAL_TIMEOUT_MS = Number(process.env.PODCHAT_GREP_TOTAL_MS) > 0 ? Number(process.env.PODCHAT_GREP_TOTAL_MS) : 20_000;
/** 同时最多 2 个 grep 在跑，其余排队（三个 agent 同时搜 = CPU 尖峰） */
export const GREP_CONCURRENCY = 2;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__']);
const MAX_WALK_DEPTH = 12;

export interface GrepHit {
  path: string;
  line: number;
  text: string;
  /** 上下文行（context > 0 时给） */
  before?: { line: number; text: string }[];
  after?: { line: number; text: string }[];
}

export interface GrepResult {
  ok: true;
  pattern: string;
  root: string;
  hits: GrepHit[];
  /** 命中总数（可能大于 hits.length，当超过上限时） */
  hitTotal: number;
  truncatedHits: boolean;
  scanned: number;
  skippedNonText: number;
  skippedLarge: number;
  skippedBinary: number;
  /** 超时的文件（设计里专门要求「报路径」：只说 N 个超时，模型没法缩小 glob 重试） */
  timedOut: string[];
  truncatedScan: boolean;
  elapsedMs: number;
  /** 渲染好的、给模型看的文本（不含 UNTRUSTED 围栏，围栏由 filetools 加） */
  text: string;
}

export type GrepOutcome = GrepResult | FileError;

// ---------------------------------------------------------------- ① + ② 静态检查

/**
 * 只挡最明显的嵌套量词：一个组里带量词、组本身又被量词修饰（`(a+)+`、`(a*)*`、`(\d+)*`）。
 * ★ 反向引用、`(a|ab)*` 这类**放行** —— 有 ③ 兜底，② 只是省一次超时；
 *   静态检查越聪明，误杀越难解释（小克的原话）。
 */
export function checkGrepPattern(pattern: string): string | null {
  const p = String(pattern ?? '');
  if (!p) return 'pattern 是空的';
  if (p.length > GREP_MAX_PATTERN) return `pattern 太长（${p.length} 字符，上限 ${GREP_MAX_PATTERN}）——把正则拆小，或者改用 search_files 查关键词`;
  // 组里最后一个字符是量词，并且组后面还跟着量词
  const nested = /\((?:\\.|[^()\\])*[+*]\)\s*[+*]/.test(p);
  if (nested) return '这个正则里有嵌套量词（形如 (a+)+），会把 CPU 卡死，换一种写法';
  return null;
}

// ---------------------------------------------------------------- 文件收集（主线程）

export interface GrepFile {
  abs: string;
  display: string;
  rel: string;
  size: number;
}

interface CollectResult {
  files: GrepFile[];
  root: string;
  skippedNonText: number;
  skippedLarge: number;
  truncatedScan: boolean;
}

/**
 * 走目录、按 glob 收文件。**不碰正则**，所以不会被坏 pattern 拖住。
 * 三条上限都在这里：2000 个文件 / 64MB / 4MB 单文件。
 */
function collectFiles(
  agentId: string,
  rawPath: string,
  glob: string | undefined,
  chatId: string | undefined,
  turnId: string | undefined,
): CollectResult | FileError {
  const r = resolvePath(agentId, rawPath, 'read');
  if (isFileError(r)) return r;
  let st: fs.Stats;
  try {
    st = fs.statSync(r.abs);
  } catch {
    return fileError('not_found', `没有 ${r.display}。先 list_dir 看一眼`);
  }
  const isGlob = (rel: string): boolean => {
    if (!glob) return true;
    try {
      /**
       * ★ 两种语义必须**可区分**（否则两个 pattern 等价，等于只支持一种）：
       *   不带 `**` 的 `*.md` → 只匹配当前目录（picomatch 里 `*` 不跨斜杠）
       *   带 `**` 的 → 含子目录；它**也命中根目录文件**（`**` 可以匹配零段），
       *   这条是库的语义、不是直觉 —— 验收里钉死。
       */
      return picomatch(glob, { dot: false })(rel);
    } catch {
      return false;
    }
  };

  const files: GrepFile[] = [];
  let skippedNonText = 0;
  let skippedLarge = 0;
  let totalBytes = 0;
  let truncatedScan = false;
  /** 展示用的根（去掉尾部斜杠：`self/` → `self`） */
  const rootDisplay = r.display.replace(/\/+$/, '');

  const push = (abs: string, display: string, size: number, rel: string): void => {
    if (files.length >= GREP_MAX_FILES || totalBytes >= GREP_MAX_TOTAL_BYTES) {
      truncatedScan = true;
      return;
    }
    files.push({ abs, display, rel, size });
    totalBytes += size;
  };

  if (!st.isDirectory()) {
    const ext = path.extname(r.abs).toLowerCase();
    if (!TEXT_EXTS.has(ext)) return fileError('binary', `${r.display} 不是文本扩展名（grep 只搜文本：${[...TEXT_EXTS].join(' ')}）`);
    if (st.size > GREP_MAX_FILE_BYTES) return fileError('too_large', `${r.display} 超过 ${GREP_MAX_FILE_BYTES / 1024 / 1024}MB`);
    // ★ 给了 path 又给了不匹配的 glob：老实返回「没搜到」，别绕过 glob 硬搜
    if (!isGlob(path.basename(r.abs))) return { files, root: r.display, skippedNonText, skippedLarge, truncatedScan };
    push(r.abs, r.display, st.size, path.basename(r.abs));
    return { files, root: r.display, skippedNonText, skippedLarge, truncatedScan };
  }

  const walk = (dir: string, depth: number): void => {
    if (truncatedScan || depth > MAX_WALK_DEPTH) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncatedScan) return;
      if (e.name === '.tmp') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) {
        skippedNonText += 1;
        continue;
      }
      let fst: fs.Stats;
      try {
        fst = fs.statSync(full);
      } catch {
        continue;
      }
      if (fst.size > GREP_MAX_FILE_BYTES) {
        skippedLarge += 1;
        continue;
      }
      const relFs = path.relative(r.abs, full).replace(/\\/g, '/');
      const display = `${rootDisplay}/${relFs}`.replace(/\/+/g, '/');
      if (!isGlob(relFs)) continue;
      push(full, display, fst.size, relFs);
    }
  };
  walk(r.abs, 0);
  return { files, root: r.display, skippedNonText, skippedLarge, truncatedScan };
}

// ---------------------------------------------------------------- worker

const WORKER_CODE = String.raw`
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  const fs = await import('node:fs');
  const { files, startIndex, pattern, flags, maxHits, lineMax, context } = workerData;
  let re;
  try {
    re = new RegExp(pattern, flags);
  } catch (e) {
    parentPort.postMessage({ type: 'bad_regex', message: String((e && e.message) || e) });
    return;
  }
  function decodeText(buf) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {}
    try {
      const t = new TextDecoder('gbk').decode(buf);
      const bad = (t.match(/\uFFFD/g) || []).length;
      if (t.length > 0 && bad / t.length > 0.02) return null;
      return t;
    } catch { return null; }
  }
  function looksBinary(buf) {
    const head = buf.subarray(0, 4096);
    for (const b of head) if (b === 0) return true;
    return false;
  }
  const hits = [];
  let fileBatch = [];
  for (let i = startIndex; i < files.length; i++) {
    if (hits.length >= maxHits) {
      parentPort.postMessage({ type: 'result', hits, done: true, nextIndex: i });
      return;
    }
    const f = files[i];
    parentPort.postMessage({ type: 'file-start', index: i });
    let buf;
    try { buf = fs.readFileSync(f.abs); } catch (e) {
      parentPort.postMessage({ type: 'file-done', index: i, binary: false, error: true });
      continue;
    }
    if (looksBinary(buf)) {
      parentPort.postMessage({ type: 'file-done', index: i, binary: true });
      continue;
    }
    const text = decodeText(buf);
    if (text === null) {
      parentPort.postMessage({ type: 'file-done', index: i, binary: true });
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let ln = 0; ln < lines.length; ln++) {
      const line = lines[ln];
      if (!re.test(line)) continue;
      const cut = line.length > lineMax ? line.slice(0, lineMax) + '…(截断)' : line;
      const hit = { path: f.display, line: ln + 1, text: cut };
      if (context > 0) {
        hit.before = [];
        hit.after = [];
        for (let k = Math.max(0, ln - context); k < ln; k++) hit.before.push({ line: k + 1, text: lines[k].slice(0, lineMax) });
        for (let k = ln + 1; k <= Math.min(lines.length - 1, ln + context); k++) hit.after.push({ line: k + 1, text: lines[k].slice(0, lineMax) });
      }
      hits.push(hit);
      fileBatch.push(hit);
      if (fileBatch.length >= 20) {
        parentPort.postMessage({ type: 'file-hits', index: i, hits: fileBatch });
        fileBatch = [];
      }
      if (hits.length >= maxHits) break;
    }
    parentPort.postMessage({ type: 'file-done', index: i, binary: false, hitCount: hits.length, hits: fileBatch });
    fileBatch = [];
  }
  parentPort.postMessage({ type: 'result', hits, done: true, nextIndex: files.length });
})();
`;

interface WorkerOut {
  hits: GrepHit[];
  done: boolean;
  timedOut: string[];
  skippedBinary: number;
  badRegex?: string;
}

/** 跑一段 worker；单文件超时就 terminate 并记下路径，从下一个文件接着搜 */
function runScan(files: GrepFile[], pattern: string, flags: string, maxHits: number, context: number): Promise<WorkerOut> {
  return new Promise((resolve) => {
    const out: WorkerOut = { hits: [], done: false, timedOut: [], skippedBinary: 0 };
    let startIndex = 0;
    let current: number | null = null;
    let worker: Worker | null = null;
    let perFileTimer: NodeJS.Timeout | null = null;
    let finished = false;
    /**
     * ★ 每个 worker 一个代号。超时后我们会 terminate 旧的、再 spawn 新的；
     *   旧 worker 的 `exit` 事件会晚到一步 —— 如果不认代号，它会把**新一轮**直接判死
     *   （验收里就踩到：超时后同目录的其它文件再也搜不到，hits 是空的）。
     */
    let generation = 0;
    /**
     * ★ v1.9.1：worker 会**分批**回传命中（每 20 条一批 + 每个文件收尾一批）。
     *   以前只在「文件读完 / 全部扫完」回传，单文件超时 terminate 就把该文件已匹配到的全丢。
     *   这里按 `path:line` 去重，超时前已经到的部分留在 `out.hits` 里。
     */
    const seen = new Set<string>();
    const merge = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (const h of list as GrepHit[]) {
        const key = `${h.path}:${h.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.hits.push(h);
      }
    };

    const finish = (done: boolean): void => {
      if (finished) return;
      finished = true;
      if (perFileTimer) clearTimeout(perFileTimer);
      clearTimeout(totalTimer);
      void worker?.terminate();
      out.done = done;
      resolve(out);
    };

    const totalTimer = setTimeout(() => finish(false), GREP_TOTAL_TIMEOUT_MS);

    const arm = (): void => {
      if (perFileTimer) clearTimeout(perFileTimer);
      perFileTimer = setTimeout(() => {
        // 这个文件炸了：记下来、terminate、换一个 worker 从下一个文件继续
        if (current !== null && files[current]) out.timedOut.push(files[current]!.display);
        const next = current === null ? startIndex : current + 1;
        void worker?.terminate();
        worker = null;
        startIndex = next;
        if (startIndex >= files.length || out.hits.length >= maxHits) {
          finish(true);
          return;
        }
        spawn();
      }, GREP_FILE_TIMEOUT_MS);
    };

    const spawn = (): void => {
      if (startIndex >= files.length || out.hits.length >= maxHits) {
        finish(true);
        return;
      }
      const start = startIndex;
      const gen = ++generation;
      const w = new Worker(WORKER_CODE, {
        eval: true,
        workerData: { files, startIndex: start, pattern, flags, maxHits: maxHits - out.hits.length, lineMax: GREP_LINE_MAX, context },
      });
      worker = w;
      w.on('message', (m: Record<string, unknown>) => {
        if (finished || gen !== generation) return;
        const type = String(m.type ?? '');
        if (type === 'file-start') {
          current = Number(m.index ?? start);
          arm();
          return;
        }
        if (type === 'file-hits') {
          merge(m.hits);
          return;
        }
        if (type === 'file-done') {
          if (m.binary === true) out.skippedBinary += 1;
          merge(m.hits);
          current = null;
          if (perFileTimer) clearTimeout(perFileTimer);
          return;
        }
        if (type === 'bad_regex') {
          out.badRegex = String(m.message ?? '正则写错了');
          finish(false);
          return;
        }
        if (type === 'result') {
          merge(m.hits);
          startIndex = Number(m.nextIndex ?? files.length);
          finish(m.done === true);
        }
      });
      w.on('error', () => {
        if (finished || gen !== generation) return;
        finish(false);
      });
      w.on('exit', () => {
        if (finished || gen !== generation) return;
        finish(false);
      });
    };
    spawn();
  });
}

// ---------------------------------------------------------------- 并发闸

let active = 0;
const waiters: (() => void)[] = [];

/**
 * ★ v1.9.1：`while` + 唤醒后复查。
 *   以前是 `if (active >= N) await ...`：三个等待者被同一个「退出」叫醒时会同时过去，
 *   在狭小窗口里让实际并发超过 `GREP_CONCURRENCY`。
 */
export async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (active >= GREP_CONCURRENCY) await new Promise<void>((r) => waiters.push(r));
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}

// ---------------------------------------------------------------- 渲染

export function renderGrepText(r: Omit<GrepResult, 'text'>): string {
  const lines: string[] = [];
  for (const h of r.hits) {
    for (const b of h.before ?? []) lines.push(`${h.path}:${b.line}- ${b.text}`);
    lines.push(`${h.path}:${h.line}: ${h.text}`);
    for (const a of h.after ?? []) lines.push(`${h.path}:${a.line}- ${a.text}`);
  }
  const bits: string[] = [`共 ${r.hitTotal} 处${r.truncatedHits ? `（只列前 ${r.hits.length} 处）` : ''}`];
  bits.push(`扫了 ${r.scanned} 个文件`);
  if (r.skippedNonText) bits.push(`跳过 ${r.skippedNonText} 个非文本`);
  if (r.skippedLarge) bits.push(`${r.skippedLarge} 个超过 4MB`);
  if (r.skippedBinary) bits.push(`${r.skippedBinary} 个二进制`);
  if (r.timedOut.length) bits.push(`${r.timedOut.length} 个超时：${r.timedOut.join(', ')}`);
  if (r.truncatedScan) bits.push('文件数/总字节到上限，只扫了一部分（缩小 path 或 glob 再搜）');
  const head = lines.length ? `${lines.join('\n')}\n\n` : '';
  return `${head}（${bits.join('；')}）`;
}

// ---------------------------------------------------------------- 入口

export async function grepFileOp(
  agentId: string,
  args: Record<string, unknown>,
  opts: { budget?: TurnBudget; chatId?: string; turnId?: string } = {},
): Promise<GrepOutcome> {
  const pattern = String(args.pattern ?? '');
  const bad = checkGrepPattern(pattern);
  if (bad) return fileError('invalid_path', bad);
  const rawPath = String(args.path ?? '').trim() || 'self';
  const globRaw = args.glob === undefined || args.glob === null || String(args.glob).trim() === '' ? undefined : String(args.glob).trim();
  if (globRaw) {
    // ★ 只支持两种：`*.md`（按文件名）和 `**/*.md`（按相对路径）
    const ok = /^[^/\\*?[\]]*\*?\.[^/\\*?[\]]+$/.test(globRaw) || /^\*\*\/[^/\\]+$/.test(globRaw);
    if (!ok) return fileError('invalid_path', `glob 只支持 \`*.md\` 和 \`**/*.md\` 这两种，收到「${globRaw}」`);
  }
  const maxHitsRaw = Number(args.max_hits);
  const maxHits = Number.isFinite(maxHitsRaw) && maxHitsRaw > 0 ? Math.min(Math.floor(maxHitsRaw), GREP_HITS_MAX) : GREP_HITS_DEFAULT;
  const contextRaw = Number(args.context);
  const context = Number.isFinite(contextRaw) ? Math.max(0, Math.min(2, Math.floor(contextRaw))) : 0;
  const flags = args.ignore_case ? 'i' : '';

  const t0 = Date.now();
  const col = collectFiles(agentId, rawPath, globRaw, opts.chatId, opts.turnId);
  if (isFileError(col)) return col;

  const scan = await withSlot(() => runScan(col.files, pattern, flags, maxHits, context));
  if (scan.badRegex) return fileError('invalid_path', `正则写错了：${scan.badRegex}`);
  const hitTotal = scan.hits.length;
  const base: Omit<GrepResult, 'text'> = {
    ok: true,
    pattern,
    root: col.root,
    hits: scan.hits,
    hitTotal,
    truncatedHits: scan.hits.length >= maxHits,
    scanned: col.files.length,
    skippedNonText: col.skippedNonText,
    skippedLarge: col.skippedLarge,
    skippedBinary: scan.skippedBinary,
    timedOut: scan.timedOut,
    truncatedScan: col.truncatedScan || !scan.done,
    elapsedMs: Date.now() - t0,
  };
  const text = renderGrepText(base);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (opts.budget) {
    const take = opts.budget.takeRead(bytes);
    if (take !== true) return take;
  }
  // ★ 审计只记 pattern 摘要（可能带敏感词）+ 计数，不记正文
  logFileOp({
    ts: Date.now(),
    agentId,
    chatId: opts.chatId,
    turnId: opts.turnId,
    op: 'grep',
    path: col.root,
    pattern: pattern.slice(0, 60),
    scanned: col.files.length,
    hits: hitTotal,
    bytesReturned: bytes,
    result: 'ok',
  });
  return { ...base, text };
}
