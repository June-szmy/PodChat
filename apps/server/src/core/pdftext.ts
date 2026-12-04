// pdf 文本抽取（v0.17.2）
//
// 为什么单开一个文件：
//   · 它要引 pdfjs-dist（一个纯 JS 的解析器），把重依赖关在一个模块里，别的地方不用知道；
//   · 它跑在 worker 里 —— 主线程只发一条消息、等结果或超时 terminate，
//     这样「200 页的中文合同」不会把整个服务卡住（/api/health 仍要能回）。
//
// 三条定死的口径（评审敲的）：
//   ① 解析放 worker：pdf 解析同样吃 CPU，主线程不能等；
//   ② CJK cmaps 必须带全：招牌用例就是中文合同，砍掉 cmaps 等于招牌砸了；
//   ③ 缓存键含抽取器版本 + 页数上限：这两个一改，旧缓存就是**错的**，不能复用。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ensureDirs } from '../config.js';

/** 抽取器版本：worker 逻辑/拼接方式一变就 +1，缓存键跟着变 */
export const PDF_EXTRACTOR_VERSION = 1;
/** 单文件上限 20MB（比 read_file 的 16MiB 松一点：pdf 是招牌用例，别卡在门口） */
export const PDF_MAX_BYTES = 20 * 1024 * 1024;
/** 只抽前 200 页（不是拒收）：300 页的合同前 200 页通常够用，且**明说要更多** */
export const PDF_MAX_PAGES = 200;
/** 缓存上限 200MB，LRU（按 mtime 淘汰） */
export const PDF_CACHE_BYTES = 200 * 1024 * 1024;
/** 单次抽取超时：超了就 terminate worker，报「解析超时」 */
export const PDF_TIMEOUT_MS = Number(process.env.PODCHAT_PDF_TIMEOUT_MS) > 0 ? Number(process.env.PODCHAT_PDF_TIMEOUT_MS) : 30_000;

export type PdfErrorCode = 'pdf_encrypted' | 'pdf_no_text' | 'pdf_broken' | 'pdf_too_large' | 'pdf_timeout' | 'pdf_unavailable';

export interface PdfTextOk {
  ok: true;
  text: string;
  /** 实际抽出来的页数 */
  pages: number;
  /** 文件总页数 */
  totalPages: number;
  /** 页数超上限，只抽了前 PDF_MAX_PAGES 页 */
  truncatedPages: boolean;
  cached: boolean;
  bytes: number;
  hash: string;
}

export interface PdfTextErr {
  ok: false;
  code: PdfErrorCode;
  error: string;
}

/**
 * ★ 这里**不能**静态 `import 'pdfjs-dist'`。
 *   服务端会被 esbuild 打成一个 dist/server.js，静态 import 会把 9MB 的 pdfjs 塞进 bundle；
 *   而且 pdfjs 的 worker 文件路径在打包后会失效。改成「运行时用 require.resolve 找绝对路径，
 *   再交给 worker 动态 import」——开发（tsx）和打包（dist）两条路都能找到 node_modules。
 */
function pdfjsPaths(): { moduleUrl: string; cMapUrl: string; standardFontDataUrl: string } | null {
  try {
    const req = createRequire(import.meta.url);
    const file = req.resolve('pdfjs-dist/legacy/build/pdf.mjs');
    const pkgRoot = path.resolve(path.dirname(file), '..', '..');
    return {
      moduleUrl: pathToFileURL(file).href,
      // ★ pdfjs 6 要求这个 URL 以 `/` 结尾，否则直接抛「must include trailing slash」
      cMapUrl: path.join(pkgRoot, 'cmaps').replace(/\\/g, '/') + '/',
      standardFontDataUrl: path.join(pkgRoot, 'standard_fonts').replace(/\\/g, '/') + '/',
    };
  } catch {
    return null;
  }
}

/**
 * worker 的源码。故意用 `eval: true`：
 *   · 不用管「开发是 .ts / 打包是 .js」两套路径；
 *   · 里面只有一段纯 JS，唯一的 import 是通过绝对 file URL 动态加载 pdfjs。
 */
const WORKER_CODE = String.raw`
(async () => {
  const { parentPort, workerData } = await import('node:worker_threads');
  const fs = await import('node:fs');
  try {
    const pdfjs = await import(workerData.moduleUrl);
    const data = new Uint8Array(fs.readFileSync(workerData.file));
    const task = pdfjs.getDocument({
      data,
      cMapUrl: workerData.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: workerData.standardFontDataUrl,
      useSystemFonts: false,
      isEvalSupported: false,
    });
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const pages = Math.min(totalPages, workerData.maxPages);
    const out = [];
    let hasText = false;
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const pageLines = [];
      let line = '';
      for (const it of tc.items) {
        if (typeof it.str === 'string') line += it.str;
        if (it.hasEOL) { pageLines.push(line); line = ''; }
      }
      if (line) pageLines.push(line);
      // ★ 空白页不输出页码行：否则「扫描件」会被页码行伪装成「有文本」（v0.17.2 踩到）
      if (pageLines.some((l) => l.trim())) {
        out.push('[第 ' + i + ' 页]');
        out.push(...pageLines);
        out.push('');
        hasText = true;
      }
      page.cleanup();
    }
    await task.destroy();
    parentPort.postMessage({ ok: true, text: out.join('\n'), pages, totalPages, hasText });
  } catch (e) {
    parentPort.postMessage({
      ok: false,
      name: (e && e.name) || '',
      code: (e && e.code) || null,
      message: String((e && e.message) || e),
    });
  }
})();
`;

interface RawExtract {
  ok: boolean;
  text?: string;
  pages?: number;
  totalPages?: number;
  hasText?: boolean;
  name?: string;
  code?: string | number | null;
  message?: string;
}

/**
 * 串行队列：pdf 抽取一个接一个跑。
 * ★ 三个 agent 同时发一份 pdf = 三个 200 页的解析同时跑，CPU 打满、`/api/health` 那条断言会翻车
 *   （评审时千问专门点了这条）。串行的代价是排队，但这是本地桌面应用，够用。
 */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function runWorker(file: string): Promise<RawExtract> {
  const paths = pdfjsPaths();
  if (!paths) {
    return Promise.resolve({ ok: false, code: 'unavailable', message: 'pdfjs-dist 没装上' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { file, maxPages: PDF_MAX_PAGES, ...paths },
      stdout: true,
      stderr: true,
    });
    const done = (r: RawExtract): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false, code: 'timeout', message: `解析超过 ${Math.round(PDF_TIMEOUT_MS / 1000)} 秒` }), PDF_TIMEOUT_MS);
    worker.once('message', (m: RawExtract) => done(m));
    worker.once('error', (e) => done({ ok: false, code: 'worker_error', message: String(e?.message ?? e) }));
    worker.once('exit', (code) => {
      if (!settled) done({ ok: false, code: 'worker_exit', message: `解析进程退出（${code}）` });
    });
  });
}

const ERROR_TEXT: Record<string, string> = {
  pdf_encrypted: '这个 PDF 有密码（加密件），打不开。让用户在别的软件里去掉密码再传，或者把关键段落贴给你。',
  pdf_no_text: '这是扫描件/图片型 PDF —— 能打开，但里面没有文本层（不是加密、不是坏文件）。要读内容得先 OCR，或者让用户把文字贴给你。',
  pdf_broken: '这个 PDF 结构坏了，解析器读不下去。让用户重新导出一份。',
  pdf_too_large: `PDF 超过 ${PDF_MAX_BYTES / 1024 / 1024}MB，太大了，先让用户拆成几份。`,
  pdf_timeout: 'PDF 解析超时（多半是文件太大或结构太绕）。让用户拆小一点，或者只把要用的那几页发你。',
  pdf_unavailable: '这台机器上缺 pdfjs-dist（少装了依赖），pdf 解析用不了。让老大重新装一次依赖。',
};

function mapError(r: RawExtract): PdfTextErr {
  const name = String(r.name ?? '');
  const msg = String(r.message ?? '');
  if (r.code === 'timeout') return { ok: false, code: 'pdf_timeout', error: ERROR_TEXT.pdf_timeout! };
  if (r.code === 'unavailable') return { ok: false, code: 'pdf_unavailable', error: ERROR_TEXT.pdf_unavailable! };
  if (name === 'PasswordException' || /password/i.test(msg)) return { ok: false, code: 'pdf_encrypted', error: ERROR_TEXT.pdf_encrypted! };
  if (name === 'InvalidPDFException' || name === 'MissingPDFException' || /invalid pdf|structure/i.test(msg)) {
    return { ok: false, code: 'pdf_broken', error: `${ERROR_TEXT.pdf_broken!}（解析器：${msg.slice(0, 120)}）` };
  }
  return { ok: false, code: 'pdf_broken', error: `${ERROR_TEXT.pdf_broken!}（${name || '错误'}：${msg.slice(0, 120)}）` };
}

function cacheDir(): string {
  return ensureDirs().pdfCache;
}

function cacheKey(hash: string): string {
  return `${hash.slice(0, 16)}-v${PDF_EXTRACTOR_VERSION}-p${PDF_MAX_PAGES}.txt`;
}

function readCache(file: string): { pages: number; totalPages: number; text: string } | null {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const nl = raw.indexOf('\n');
    if (nl < 0) return null;
    const head = raw.slice(0, nl);
    const m = /^#pdf pages=(\d+) total=(\d+) v=(\d+)$/.exec(head);
    if (!m || Number(m[3]) !== PDF_EXTRACTOR_VERSION) return null;
    return { pages: Number(m[1]), totalPages: Number(m[2]), text: raw.slice(nl + 1) };
  } catch {
    return null;
  }
}

function writeCache(file: string, pages: number, totalPages: number, text: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#pdf pages=${pages} total=${totalPages} v=${PDF_EXTRACTOR_VERSION}\n${text}`, 'utf8');
  } catch {
    /* 缓存写失败不影响这次读（下次再抽一遍） */
  }
}

/** 缓存体积统计（设置页用） */
export function pdfCacheStats(): { files: number; bytes: number; dir: string; maxBytes: number } {
  const dir = cacheDir();
  let files = 0;
  let bytes = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { files: 0, bytes: 0, dir, maxBytes: PDF_CACHE_BYTES };
  }
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile()) {
        files += 1;
        bytes += st.size;
      }
    } catch {
      /* ignore */
    }
  }
  return { files, bytes, dir, maxBytes: PDF_CACHE_BYTES };
}

/** 手动清空（设置 → 数据）；返回删掉多少 */
export function clearPdfCache(): { deleted: number; bytes: number } {
  const dir = cacheDir();
  let deleted = 0;
  let bytes = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { deleted: 0, bytes: 0 };
  }
  for (const n of names) {
    const p = path.join(dir, n);
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      fs.unlinkSync(p);
      deleted += 1;
      bytes += st.size;
    } catch {
      /* ignore */
    }
  }
  return { deleted, bytes };
}

/**
 * LRU：超 200MB 就按 mtime 从旧往新删。
 * ★ 只增不减会吃满磁盘（千问提的）——本地应用没人盯着 data 目录。
 */
export function sweepPdfCache(maxBytes = PDF_CACHE_BYTES): { removed: number; bytes: number } {
  const dir = cacheDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const rows: { p: string; mtime: number; size: number }[] = [];
  let total = 0;
  for (const n of names) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (!st.isFile()) continue;
      rows.push({ p: path.join(dir, n), mtime: st.mtimeMs, size: st.size });
      total += st.size;
    } catch {
      /* ignore */
    }
  }
  if (total <= maxBytes) return { removed: 0, bytes: 0 };
  rows.sort((a, b) => a.mtime - b.mtime);
  let removed = 0;
  let bytes = 0;
  for (const r of rows) {
    if (total - bytes <= maxBytes) break;
    try {
      fs.unlinkSync(r.p);
      removed += 1;
      bytes += r.size;
    } catch {
      /* ignore */
    }
  }
  return { removed, bytes };
}

/** 文件内容 sha256（流式；20MB 也不会把内存顶起来） */
function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 抽文本（带缓存）。**串行执行**，同一时间只有一个 pdf 在解。
 * 返回值里的 hash 是文件内容的 sha256（和 read_file 的 hash 同一口径，if_match 也认）。
 */
export async function extractPdfText(absFile: string): Promise<PdfTextOk | PdfTextErr> {
  let size = 0;
  try {
    size = fs.statSync(absFile).size;
  } catch {
    return { ok: false, code: 'pdf_broken', error: '文件不见了' };
  }
  if (size > PDF_MAX_BYTES) return { ok: false, code: 'pdf_too_large', error: ERROR_TEXT.pdf_too_large! };
  const hash = await hashFile(absFile);
  const dir = cacheDir();
  const file = path.join(dir, cacheKey(hash));
  const hit = readCache(file);
  if (hit) {
    return {
      ok: true,
      text: hit.text,
      pages: hit.pages,
      totalPages: hit.totalPages,
      truncatedPages: hit.totalPages > hit.pages,
      cached: true,
      bytes: size,
      hash,
    };
  }
  return serial(async () => {
    // 排队期间别人可能已经抽好了
    const again = readCache(file);
    if (again) {
      return {
        ok: true,
        text: again.text,
        pages: again.pages,
        totalPages: again.totalPages,
        truncatedPages: again.totalPages > again.pages,
        cached: true,
        bytes: size,
        hash,
      } as PdfTextOk;
    }
    const raw = await runWorker(absFile);
    if (!raw.ok) return mapError(raw);
    const text = String(raw.text ?? '');
    const pages = Number(raw.pages ?? 0);
    const totalPages = Number(raw.totalPages ?? pages);
    if (raw.hasText === false || !text.trim()) return { ok: false, code: 'pdf_no_text', error: ERROR_TEXT.pdf_no_text! };
    writeCache(file, pages, totalPages, text);
    sweepPdfCache();
    return { ok: true, text, pages, totalPages, truncatedPages: totalPages > pages, cached: false, bytes: size, hash };
  });
}
