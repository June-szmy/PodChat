// 文件工具的 schema + 执行（v0.14 起步，v0.17 加 stat / append_file / if_match / grep_file / pdf）
//
// ★ 和 stickertools 同一个形状：工具本身只**算**，真正落消息（send_file）由 turn.ts 做 ——
//   这样「插一条消息」这件事仍然只有一个入口（appendMessage + round_token 约束）。
//
// ★ 读到的内容进 prompt 时**一律包 UNTRUSTED 围栏**（DESIGN v0.14 §9）：
//   网页、shared/ 里的用户文件、self/ 里自己写的、消息附件，一视同仁。
//   作者是自己不构成可信理由 —— 它写进去的内容可能来自外部，读回自己写的等于注入持久化。
//
// ★ v0.17.0 的「按路径 mutex + if_match」：校验→写在同一个临界区里（见 files.ts 的 withPathLock）。
//   所以 write_file / append_file / delete_file 走**异步版**；read_file 只有 pdf 需要 await。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import type { ToolSchema } from '../providers/types.js';
import {
  decodeText,
  isFileError,
  fileError,
  prepareSendFile,
  readFileOp,
  readFileOpAsync,
  statFileOp,
  pickLines,
  listDirOp,
  writeFileOpAsync,
  appendFileOpAsync,
  deleteFileOpAsync,
  emptyTrashOp,
  resolvePath,
  indexOwnerFor,
  READ_MAX_LINES,
  READ_HARD_MAX_BYTES,
  type TurnBudget,
  type FileError,} from './files.js';
import { extractPdfText } from './pdftext.js';
import { logFileOp, type AuditEntry } from './files.js';
import { listViewableImages, shortRef, viewImage } from './viewimage.js';
import { readVisionConfig } from './vision.js';
import { grepFileOp } from './grepfile.js';
import { rememberFile, forgetFile, searchFileIndex, reindexIfChanged, type FileHit } from './fileindex.js';
import { appendMessage, getMessage } from './repo.js';
import { resolveBlob } from '../media/blobs.js';
import { listStickers } from './stickers.js';
export const FILE_TOOL_NAMES = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'write_file',
  'append_file',
  'stat',
  'delete_file',
  'grep_file',
  'empty_trash',
  'send_file',
  'read_attachment',
  'view_image',
  'list_stickers',]);
export function isFileTool(name: string): boolean {

return FILE_TOOL_NAMES.has(name);}
export const FILE_TOOLS: ToolSchema[] = [
  {
    name: 'read_file',
    description:
      '读自己工作区（self/）、共享区（shared/）或额外只读区（extra/）里的文本文件。.pdf 会自动抽文本。返回头里带 sha256 —— 要改这个文件就把 hash 传给 if_match，防止覆盖掉别人的改动。★ 大文件别硬整篇读：先用 grep_file / search_files 定位到具体行，再用 offset / limit 只读那一段。',
    parameters: {

type: 'object',
      properties: {
        path: {
type: 'string', description: '比如 self/notes/plan.md、shared/资料.md、extra/参考资料/a.md（三个根：self / shared / extra）' },
        offset: {
type: 'number', description: '从第几行开始（1 起）' },
        /**      
   * ★★ v1.1（小克 / 猫猫反馈）：原文案是「这次读多少行，默认读到底」，      
   *   和上面那句「默认读到这次的字节预算」**自相矛盾** —— 模型不知道到底谁在限。      
   *   真相是**两个限制同时存在**：行数默认到底（上限 5000 行），但字节有 64KB 预算。      
   *   现在一次说清，并把「想读更多怎么办」也写出来。         */
limit: {

type: 'number',
          description:
            '读多少行。不传 = 不限行数（最多 5000 行）。★ 真正的闸是**字节预算**（默认 64KB）：一次返回不会超过它，超了会截断并在尾部告诉你下一步 offset。想读更大的文件，把设置里的「单次读取」调大，或按 offset 分段读。传 0 也是「不限行数」，但仍然受字节预算限制。',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'stat',
    description:
      '看一个文件的现状：大小、修改时间、行数、全文 sha256、是文本还是二进制。改文件之前先看一眼（或 read_file），拿到 hash 再配合 if_match 写，就不会覆盖掉别人的改动。',
    parameters: {

type: 'object',
      properties: { path: {
type: 'string', description: 'self/… 或 shared/… 或 extra/…' } },
      required: ['path'],
    },
  },
  {
    name: 'append_file',
    description:
      '往一个**已经存在**的文本文件末尾追加内容（不建文件、不覆盖前面的内容）。默认自动补换行（文件末尾本来不是换行时）；传 raw:true 关掉。要防并发覆盖就传 if_match（文件现在的 sha256）。文件不存在会报 not_found —— 新建请用 write_file。',
    parameters: {

type: 'object',
      properties: {
        path: {
type: 'string' },
        content: {
type: 'string' },
        if_match: {
type: 'string', description: '可选：文件现在的 sha256（stat / read_file 会给）' },
        raw: {
type: 'boolean', description: 'true = 不自动补换行' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'list_dir',
    description:
      '列目录（不递归）。不带 path 就列自己的根目录；`list_dir("extra")` 会列出用户挂的额外只读区。可以用 name_filter 过滤文件名（只支持 * 和 ?）。',
    parameters: {

type: 'object',
      properties: {
        path: {
type: 'string', description: 'self/ 或 self/子目录、shared/…、extra/（列出只读区）或 extra/<别名>/…' },
        name_filter: {
type: 'string', description: '文件名 glob，比如 *.md' },
        limit: {
type: 'number', description: '最多列多少条，默认 100' },
      },
      required: [],
    },
  },
  {
    name: 'list_stickers',
    /**  
   * ★★ v1.2（DESIGN-20261203-v1.2 §3.2）：**表情全集的可查入口**。  
   *  
   *   为什么要有：静态段里的表情清单**放不下全部**（字节预算 3400），  
   *   以前提示只含糊说「清单太长放不下」，模型既不知道一共多少张、也没有任何办法查全集。  
   *   小嘎 12-03 原话：「连个『还有更多』的暗示都没有」，用了清单外的表情前端只显示成普通文字。  
   *  
   *   ★ 只读、零副作用：不写库、不发消息、不计入发言。  
   *   ★ 带 `query` 是评审 3/3 的要求 —— 87 张靠纯翻页没人用。     */
description:
      '列出表情库里的表情（标签 + 别名），支持按关键词找。文末「可用的表情」清单放不下全部，想知道还有哪些、或按名字找某一张就用它。只读，不会发表情。',
    parameters: {

type: 'object',
      properties: {
        query: {
type: 'string', description: '按标签或别名做子串匹配（不区分大小写）。不传就列全部' },
        offset: {
type: 'number', description: '从第几条开始（翻页用），默认 0' },
        limit: {
type: 'number', description: '最多回几条，默认 50，上限 100' },
      },
      required: [],
    },
  },
  {
    name: 'search_files',
    description:
      '在自己、共享区和额外只读区的文件里全文搜索（按块返回，带文件路径和行号）。想找「哪份文件里写过某个词」用它，别一个个 read。要找「X 在第几行」用 grep_file。',
    parameters: {

type: 'object',
      properties: {
        query: {
type: 'string' },
        scope: {
type: 'string', enum: ['self', 'shared', 'extra', 'all'], description: '默认 all' },
        limit: {
type: 'number', description: '最多几条，默认 8' },
      },
      required: ['query'],
    },
  },
  {
    name: 'grep_file',
    description:
      '按正则在一批文本文件里逐行搜，返回「文件:行号: 那一行」。找「这一行在哪个文件第几行」用它；找「哪份文件提过这个词」用 search_files。pattern 最多 200 字符，别写嵌套量词（(a+)+ 这种会被拒）。单行超过 500 字符会截断。★ 想知道「这个文件大概讲什么」用 read_file 读前面几十行；想知道「某个东西在哪」才用它。',
    parameters: {

type: 'object',
      properties: {
        pattern: {
type: 'string', description: '正则，比如 TODO|FIXME、^#+ ' },
        path: {
type: 'string', description: '搜哪个目录或文件，默认 self/' },
        glob: {
type: 'string', description: '只支持两种：`*.md`（只当前目录）和 `**/*.md`（含子目录）' },
        ignore_case: {
type: 'boolean' },
        max_hits: {
type: 'number', description: '最多几处，默认 50，上限 200' },
        context: {
type: 'number', description: '每条命中前后各带几行，0~2，默认 0' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'write_file',
    description:
      '写文本文件。可写两个根：自己的 `self/`，或自己的发布目录 `shared/agents/<你的发布名>/`（别人的发布目录只能读）。会自动建目录、覆盖同名文件。超过 600 字的长内容请写文件再 send_file，别直接糊在聊天里。只收文本扩展名（.md .txt .json .csv .log .py .js .ts .ps1 .sql .yml .yaml .html）。要防覆盖别人的改动，传 if_match（文件现在的 sha256）。',
    parameters: {

type: 'object',
      properties: {
        /**      
   * ★★ v1.1（小嘎 / 猫猫反馈）：原描述只写「self/ 下的路径」，      
   *   而 `files.ts:427-440` 明确放行 `shared/agents/<自己的发布名>/…` ——      
   *   模型读到的是「只能写 self/」，于是**不敢用**发布区，只能靠试错。      
   *   现在把两个根都写出来。         */
path: {
type: 'string', description: 'self/ 下的路径（如 self/replies/plan.md），或 shared/agents/<你的发布名>/<文件>（如 shared/agents/zhili/note.md）' },
        content: {
type: 'string' },
        if_match: {
type: 'string', description: '可选：文件现在的 sha256（stat / read_file 会给）' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'delete_file',
    description: '删自己 self/ 里的一个文件（移进回收站，可恢复）。传 if_match 可以防「删错版本」。',
    parameters: {

type: 'object',
      properties: {
        path: {
type: 'string' },
        if_match: {
type: 'string', description: '可选：文件现在的 sha256' },
      },
      required: ['path'],
    },
  },
  {
    name: 'empty_trash',
    description: '清空自己回收站里 7 天以前的文件（不可逆，慎用；单次最多 200 个 / 20MB）。',
    parameters: {

type: 'object',
      properties: { older_than_days: {
type: 'number', description: '至少 7' } },
      required: ['older_than_days'],
    },
  },
  {
    name: 'send_file',
    description: '把自己 self/ 里的一个文件发到聊天里（用户会看到文件卡片）。每轮最多 3 个。',
    parameters: {

type: 'object',
      properties: { path: {
type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'read_attachment',
    description: '读当前会话里某条消息的文本附件（用户上传的 txt/md/json/csv，以及 pdf —— pdf 会自动抽文本）。图片附件走识图描述，不走这个。',
    parameters: {

type: 'object',
      properties: {
        message_id: {
type: 'string' },
        index: {
type: 'number', description: '第几个附件，默认 0' },
        offset: {
type: 'number' },
        limit: {
type: 'number' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'view_image',
    description:
      '重看当前会话里某条历史消息上的图片。能看图的模型会把原图作为下一条消息给你；' +      '看不了的会现跑一次识图给描述（同一张图只花一次钱）。\n' +      '\n' +      '什么时候用它：\n' +      '- 上下文里出现「[图片：…]」或「[图片 xxx.jpg]」占位，而你确实要看图才能回答时。' +      '占位有这几种原因：较早轮次 / 已滑出原文窗口 / 超出本轮张数 / 超过大小上限 / 未配置识图。\n' +      '- 看到「图 #a1b2c3d4」这种短码 → 直接拿短码调；同一条消息有多张图时会写成「图 #a1b2c3d4(图 2)」，' +      '那个数字就是 index（从 0 数）。\n' +      '- 不知道是哪条消息，或者用户说「之前那张图」而你手上什么都没有 → **不带 message_id 调**，' +      '会列出当前会话里能看的图。\n' +      '\n' +      '★ 占位不等于图不存在：它只说明这张图的原图没随这条消息带过来，' +      '不代表用户没发过图，也不代表你看不了图。不要因为看到占位就说「我没看到图」「这条消息没有图」，' +      '更不要凭印象编图里的内容。\n' +      '★ 先调一次看；调不到就如实说调不到。如果只拿到文字描述，说「据描述」而不是「我看到了」。\n' +      '★ 只调回答所必需的那几张 —— 每轮有张数上限，而且每张都要花 token 或钱。\n' +      '★ index 数的是**图片**（从 0 数），不是全部附件。只能读当前会话的图。',
    parameters: {

type: 'object',
      properties: {
        message_id: {
type: 'string', description: '消息 id，或上下文里那个「图 #后8位」的短码；不传 = 列出能看的图' },
        index: {
type: 'number', description: '这条消息里的第几张图（从 0 数，默认 0）。注意数的是**图片**，不是全部附件' },
      },
      required: [],
    },
  },];// ---------------------------------------------------------------- 执行

export interface FileToolContext {
  agentId: string;
  chatId: string;
  sessionId: string;
  budget: TurnBudget;
  turnId?: string;
  /** v0.18.2：发布区的写动作要记进交接 note（由 turn.ts 在 turn 结束时 flush） */
handoff?: { add(path: string, created: boolean): void };
  /**
   * ★ v0.21.14：`view_image` 要的三个 turn 级事实。
   *   `capable` = 这个 agent 能不能看原图；`inContext` = 本轮 L1 里已经带了原图的那些；
   *   `state` = 同轮去重 + 上限（跨多次工具调用共享，所以要由 turn.ts 持有）。   */
viewImage?: {
    capable: boolean;
    inContext: Set<string>;
    state: import('./viewimage.js').ViewImageState;
    maxPerTurn: number;
  };
  /** ★ v1.11.0（R3a C13）：透传给 view_image 等联网工具的中止信号 */
  signal?: AbortSignal;}
export interface FileToolOutcome {
  name: string;
  ok: boolean;
  brief: string;
  result: unknown;
  /** 非空 = 这一轮要往会话里插一条 kind='file' 消息（由 turn.ts 落库） */
send?: { path: string; name: string; mime: string; bytes: number; data: Buffer };}
function fail(name: string, e: FileError): FileToolOutcome {

return { name, ok: false, brief: `${name} 失败：${e.error}`, result: { error: e.error, code: e.code } };}/** 审计/归属要用的根 → 索引 owner；发布区按 `shared` 记（v0.15.0 §29.13） */function ownerOf(root: 'self' | 'shared' | 'extra', agentId: string): string {
  return indexOwnerFor(root, agentId);
}

/**
 * 把刚写/追加的文件塞进全文索引（失败不阻塞写入，靠启动扫描兜底）。
 *
 * ★★ v1.4.0：`mtime` 必须用**调用方从 `WriteResult.mtime` 拿到的磁盘真实值**，
 *   不能在这里写 `Date.now()`。索引的判据是 `live.mtime === Math.floor(st.mtimeMs)`，
 *   传墙钟会让「刚写完的文件」在下一次启动扫描时被判成「变了」、整份重建，
 *   于是 `file_text_fts` 里堆 tombstone（实测 62.69 MB 索引撑 3.85 MB 正文）。
 *
 *   `mtime` 给成可选是为了兼容「没有 WriteResult 的历史路径」：那时退回墙钟，
 *   行为与改之前一致，不会有新的坏处。
 */
function indexWritten(agentId: string, root: 'self' | 'shared' | 'extra', display: string, text: string, bytes: number, hash: string, encoding = 'utf-8', mtime?: number): void {

try {
    rememberFile({
      agentId: ownerOf(root, agentId),
      pathKey: display.replace(/\\/g, '/').toLowerCase(),
      display,
      text,
      size: bytes,
      mtime: mtime ?? Date.now(),
      hash,
      encoding,
    });
  }
catch {
    /* 索引失败不阻塞写入 */
}}
export async function runFileTool(name: string, args: Record<string, unknown>, ctx: FileToolContext): Promise<FileToolOutcome> {

switch (name) {

case 'read_file': {

const r = await readFileOpAsync(ctx.agentId, String(args.path ?? ''), {
        // ★ 不传就别传 NaN：`Number(undefined)` 是 NaN，会让 slice(NaN) 静默返回空
        offset: args.offset !== undefined ? Number(args.offset) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : undefined,
        budget: ctx.budget,
        chatId: ctx.chatId,
        turnId: ctx.turnId,
      });

if (isFileError(r))
return fail(name, r);
      /**    
   * ★ v0.14.6：额外只读区是「外面天天在变」的目录，读之前顺手看一眼这条的
   
   *   mtime/size —— 变了就重建这一个文件的索引（只一个文件，不扫目录），    
   *   否则会「改了内容但 search_files 还给旧摘要」。       */
if (r.path.startsWith('extra/')) {

const rr = resolvePath(ctx.agentId, r.path, 'read');

if (!isFileError(rr)) reindexIfChanged('extra', rr.key, rr.abs, rr.display);
      }

const pdfNote = r.pdf ? `，pdf 抽了 ${r.pdf.pages}/${r.pdf.totalPages} 页${r.pdf.cached ? '（缓存）' : ''}` : '';

return {
        name,
        ok: true,
        brief: `读了 ${r.path}（第 ${r.fromLine}-${r.toLine} 行 / 共 ${r.totalLines} 行${pdfNote}${r.truncated ? `，还剩 ${Math.max(0, r.totalLines - r.toLine)} 行（用 offset=${r.nextOffset} 或 limit:0 接着读）` : ''}）`,
        result: r,
      };
    }

case 'stat': {

const r = statFileOp(ctx.agentId, String(args.path ?? ''), { chatId: ctx.chatId, turnId: ctx.turnId });

if (isFileError(r))
return fail(name, r);

return {
        name,
        ok: true,
        brief: `看了 ${r.path}（${r.size} 字节${r.lines !== null ? `，${r.lines} 行` : ''}${r.hash ? `，sha256=${r.hash.slice(0, 12)}…` : ''}）`,
        result: r,
      };
    }

case 'list_dir': {

const r = listDirOp(ctx.agentId, String(args.path ?? 'self'), {
        nameFilter: args.name_filter ? String(args.name_filter) : undefined,
        /**      
   * ★★ v0.14.6 修的真 bug：这里原来是 `Number(args.limit ?? undefined)`，      
   *   不传 limit 时得到 **NaN** → `Math.floor(NaN)` → `slice(0, NaN)` → **条目永远是空数组**。      
   *   症状极其阴：`brief` 还写着「共 N 项」，但回灌给模型的列表一条都没有 ——      
   *   模型只能靠猜文件名（线上实测：agent 猜 `shared/test.md`，文件其实叫别的）。      
   *   修法：不传就**不传**，让 listDirOp 用它自己的默认值。         */
limit: args.limit !== undefined ? Number(args.limit) : undefined,
        budget: ctx.budget,
        chatId: ctx.chatId,
        turnId: ctx.turnId,
      });

if (isFileError(r))
return fail(name, r);

return { name, ok: true, brief: `${r.path} 有 ${r.total} 项${r.truncated ? `（只列了前 ${r.entries.length}）` : ''}`, result: r };
    }

case 'search_files': {

const r = searchFileIndex({
        agentId: ctx.agentId,
        query: String(args.query ?? ''),
        scope: (args.scope as 'self' | 'shared' | 'extra' | 'all') ?? 'all',
        limit: Number(args.limit ?? 8),
      });

const hits: FileHit[] = r.hits;

return { name, ok: true, brief: `搜到 ${hits.length} 段（${hits.map((h) => h.path).filter((v, i, a) => a.indexOf(v) === i).length} 个文件）`, result: r };
    }

case 'grep_file': {

const r = await grepFileOp(ctx.agentId, args, { budget: ctx.budget, chatId: ctx.chatId, turnId: ctx.turnId });

if (isFileError(r))
return fail(name, r);

return {
        name,
        ok: true,
        brief: `在 ${r.root} 搜到 ${r.hitTotal} 处${r.truncatedHits ? '（截断）' : ''}（扫了 ${r.scanned} 个文件${r.timedOut.length ? `，${r.timedOut.length} 个超时` : ''}）`,
        result: r,
      };
    }

case 'write_file': {

const rawPath = String(args.path ?? '');

const content = String(args.content ?? '');

const r = await writeFileOpAsync(ctx.agentId, rawPath, content, {
        budget: ctx.budget,
        chatId: ctx.chatId,
        turnId: ctx.turnId,
        ifMatch: args.if_match !== undefined && args.if_match !== null && String(args.if_match).trim() !== '' ? String(args.if_match) : undefined,
      });

if (isFileError(r))
return fail(name, r);
      indexWritten(ctx.agentId, r.root, r.path, content, r.bytes, r.hash, 'utf-8', r.mtime);
      /**    
   * ★ v0.18.2：发布区的写 → 记进 turn 级的交接 note。    
   *   只有 `shared/agents/<自己>/…` 才算（不是 shared 根、不是别的目录）；    
   *   `created` 区分「新建 / 更新」—— note 模板要写出来。       */
if (r.root === 'shared' && r.path.toLowerCase().startsWith('shared/agents/')) {
        ctx.handoff?.add(r.path, r.created);
      }

return { name, ok: true, brief: `写了 ${r.path}（${r.bytes} 字节${r.created ? '，新建' : '，覆盖'}）`, result: r };
    }

case 'append_file': {

const r = await appendFileOpAsync(ctx.agentId, String(args.path ?? ''), String(args.content ?? ''), {
        budget: ctx.budget,
        chatId: ctx.chatId,
        turnId: ctx.turnId,
        raw: args.raw === true,
        ifMatch: args.if_match !== undefined && args.if_match !== null && String(args.if_match).trim() !== '' ? String(args.if_match) : undefined,
      });

if (isFileError(r))
return fail(name, r);
      // ★ 追加后要重索引：读回来那份完整文本（≤1MB）再进 FTS，否则 search_files 还给旧内容
      try {

const rr = resolvePath(ctx.agentId, r.path, 'read');

if (!isFileError(rr)) {

const dec = decodeText(fs.readFileSync(rr.abs));

if (!isFileError(dec)) indexWritten(ctx.agentId, r.root, r.path, dec.text, r.bytes, r.hash, dec.encoding, r.mtime);
        }
      }
catch {
        /* 索引失败不阻塞写入 */
}

return { name, ok: true, brief: `追加到 ${r.path}（+${r.appended} 字节，现 ${r.bytes} 字节）`, result: r };
    }

case 'delete_file': {

const r = await deleteFileOpAsync(ctx.agentId, String(args.path ?? ''), {
        chatId: ctx.chatId,
        turnId: ctx.turnId,
        ifMatch: args.if_match !== undefined && args.if_match !== null && String(args.if_match).trim() !== '' ? String(args.if_match) : undefined,
      });

if (isFileError(r))
return fail(name, r);

try {

const root = r.publish ? 'shared' : 'self';

const rr = resolvePath(ctx.agentId, r.path, 'read');

const key = (isFileError(rr) ? r.path : rr.key).toLowerCase();
        forgetFile(ownerOf(root, ctx.agentId), key);
      }
catch {
        /* ignore */
}
      /**    
   * ★ v0.15.0：发布区是真删（不进回收站），所以「不静默」靠一条 `system_note` 兑现。    
   *   这里能拿到 chatId —— 用户在设置页删的那条路拿不到，所以那边只做二次确认 + 审计。       */
if (r.publish) {

try {
          appendMessage({
            chatId: ctx.chatId,
            sessionId: ctx.sessionId,
            senderKind: 'system',
            senderId: null,
            kind: 'system_note',
            status: 'done',
            roundToken: null,
            body: { text: `🗑 ${ctx.agentId} 删掉了发布区文件 ${r.path}（真删，不进回收站）` },
          });
        }
catch {
          /* 留痕失败不阻塞删除 */
}
      }

return { name, ok: true, brief: r.publish ? `删了 ${r.path}（真删，不进回收站）` : `删了 ${r.path}（在回收站，可恢复）`, result: r };
    }

case 'empty_trash': {

const r = emptyTrashOp(ctx.agentId, Number(args.older_than_days ?? 0), { chatId: ctx.chatId, turnId: ctx.turnId });

if (isFileError(r))
return fail(name, r);

return { name, ok: true, brief: `清了 ${r.deleted} 个（还剩 ${r.remaining} 个没到年龄）`, result: r };
    }

case 'send_file': {

const p = prepareSendFile(ctx.agentId, String(args.path ?? ''), ctx.budget);

if (isFileError(p))
return fail(name, p);

return {
        name,
        ok: true,
        brief: `发了 ${p.name}（${Math.max(1, Math.round(p.bytes / 1024))}KB）`,
        result: { ok: true, path: p.path, name: p.name, bytes: p.bytes },
        send: { path: p.path, name: p.name, mime: p.mime, bytes: p.bytes, data: p.data },
      };
    }

case 'read_attachment': {

const msg = getMessage(String(args.message_id ?? ''));

if (!msg)
return fail(name, fileError('not_found', '没有这条消息'));
      // ★ 跨群校验：messageId 是全局的，不校验就是一个隐蔽的越权通道
      if (msg.chat_id !== ctx.chatId)
return fail(name, fileError('path_outside', '这条消息不在当前会话里，读不了'));

const atts = msg.body.attachments ?? [];

if (atts.length === 0)
return fail(name, fileError('not_found', '这条消息没有附件'));

const idx = Math.min(Math.max(0, Number(args.index ?? 0)), atts.length - 1);

const att = atts[idx]!;

if ((att.mime ?? '').startsWith('image/')) {

const notes = Array.isArray(msg.body.imageText) ? msg.body.imageText : [];
        /**      
   * ★★ v0.21.14 修的真 bug（猫猫评审抓的）：**两套下标错位**。      
   *      
   *   `args.index` 是**附件下标**（`attachments` 全量），而 `body.imageText`      
   *   只覆盖**图片**附件、按**图片下标**编号（见 `attachments.ts` 头注释）。      
   *   一条消息混发 `[a.pdf, b.png]` 时，旧代码拿附件下标 1 去查 `imageText[1]`——      
   *   那张图其实在 `imageText[0]`，于是**取错描述**（而且不报错）。      
   *      
   *   live 库实测混发消息 0 条 → 真缺陷、当前不可触发；但 `view_image` 不能照抄这个口径，      
   *   顺手在这里一起修掉。         */
const imageIdx = atts.slice(0, idx + 1).filter((a) => (a.mime ?? '').startsWith('image/')).length - 1;

const desc = imageIdx >= 0 ? (notes[imageIdx] ?? null) : null;

return {
          name,
          ok: true,
          brief: `第 ${idx + 1} 个附件是图片（描述：${String(desc ?? '还没识别').slice(0, 40)}）`,
          result: {
            ok: true,
            kind: 'image',
            name: att.name ?? att.blob.slice(0, 8),
            imageText: desc,
            note: '这张是图片，文字描述只有识图那一版；要看原图用 view_image',
          },
        };
      }

const file = resolveBlob(att.blob, 'full');

if (!file)
return fail(name, fileError('not_found', '附件文件找不到了（可能被清理）'));

const st = fs.statSync(file.path);

const ext = path.extname(file.path).toLowerCase();

const offset = Math.max(1, Number(args.offset ?? 1));

const limit = Math.min(Math.max(1, Number(args.limit ?? 200)), READ_MAX_LINES);
      /** ★ v0.17.2：附件 pdf 也抽（用户传的合同就是这条路上来的，不是 self/ 里的文件） */
if (ext === '.pdf') {

const ex = await extractPdfText(file.path);

if (!ex.ok)
return fail(name, fileError(ex.code, ex.error));

const allLines = ex.text.split(/\r?\n/);

const byteCap = Math.max(1024, Math.min(ctx.budget.readBytes, READ_HARD_MAX_BYTES));

const { picked } = pickLines(allLines, offset, limit, byteCap);

const text = picked.join('\n');

const bytes = Buffer.byteLength(text, 'utf8');

const take = ctx.budget.takeRead(bytes);

if (take !== true)
return fail(name, take);

const toLine = offset - 1 + picked.length;

const truncated = toLine < allLines.length;

return {
          name,
          ok: true,
          brief: `读了附件 ${att.name ?? 'pdf'}（pdf ${ex.pages}/${ex.totalPages} 页，第 ${offset}-${toLine} 行 / 共 ${allLines.length} 行）`,
          result: {
            ok: true,
            kind: 'text',
            name: att.name ?? 'attachment.pdf',
            mime: 'application/pdf',
            path: `attachment:${msg.id}#${idx}`,
            encoding: 'pdf',
            totalLines: allLines.length,
            fromLine: offset,
            toLine,
            truncated,
            nextOffset: truncated ? toLine + 1 : null,
            text,
            pdf: { pages: ex.pages, totalPages: ex.totalPages, cached: ex.cached, truncatedPages: ex.truncatedPages },
          },
        };
      }

if (st.size > 4 * 1024 * 1024)
return fail(name, fileError('too_large', '附件太大，先让用户转成小一点的文本'));

if (['.zip'].includes(ext)) {

return fail(name, fileError('encoding_unknown', 'zip 我这版还不解析。让用户解压后把要看的文件传上来，或者转成 txt/md'));
      }

const dec = decodeText(fs.readFileSync(file.path));

if (isFileError(dec))
return fail(name, dec);

const lines = dec.text.split(/\r?\n/);
      /**    
   * ★★ 2026-11-25 修的真 bug：这条路径原来**没有字节截断**。    
   *    
   *   以前是 `lines.slice(offset-1, offset-1+limit)` —— 只按**行数**切（默认 200 行），    
   *   切完才 `takeRead(bytes)` 扣额度。可一行可以是任意长度：    
   *   压缩过的 JSON、单行 CSV、被压成一行的日志，200 行能到几十 MB，    
   *   于是「额度已用完」这个报错会莫名其妙地出现 —— 真正的原因是**这一条太长了**。    
   *    
   *   而 `read_file`（files.ts 的 readFileOp）走的是 `pickLines(...)` + `byteCap`，    
   *   自带单行截断。两条路不一致，附件这条路是漏的。现在统一走 `pickLines`。       */
const byteCap = Math.max(1024, Math.min(ctx.budget.readBytes, READ_HARD_MAX_BYTES));

const pickedLines = pickLines(lines, offset, limit, byteCap);

const text = pickedLines.picked.join('\n');

const toLine = offset - 1 + pickedLines.picked.length;

const cutShort = pickedLines.cutLine || toLine < lines.length;

const bytes = Buffer.byteLength(text, 'utf8');

const take = ctx.budget.takeRead(bytes);

if (take !== true)
return fail(name, take);

return {
        name,
        ok: true,
        brief: `读了附件 ${att.name ?? att.blob.slice(0, 8)}（第 ${offset}-${toLine} 行 / 共 ${lines.length} 行${
          cutShort ? `，还剩 ${Math.max(0, lines.length - toLine)} 行（用 offset=${toLine + 1} 接着读）` : ''        }）`,
        result: {
          ok: true,
          kind: 'text',
          name: att.name ?? att.blob.slice(0, 8),
          mime: att.mime ?? file.mime,
          path: `attachment:${msg.id}#${idx}`,
          encoding: dec.encoding,
          totalLines: lines.length,
          fromLine: offset,
          toLine,
          truncated: cutShort,
          nextOffset: cutShort ? toLine + 1 : null,
          text,
        },
      };
    }
    /**  
   * ★★ v0.21.14：`view_image` —— 按需重看一张历史图片。  
   *  
   *   两种形态（由 `capable` 决定，不是模型自己选）：  
   *     · 能看图的 agent → 原图**不在这里塞**，只回一句「原图在下一条」，  
   *       由 `turn.ts` 在工具循环之后追加一条 `role:'user'` 的 content parts
 
   *       （`role:'tool'` 只能带字符串，见 `providers/openai.ts:26`）；  
   *     · 看不了的 agent → 现跑 `describeOne`，它自己会查 `vision_cache`。  
   *   ★ `off` 档：工具根本不该进 schema（见 `turn.ts` 的 tools 组装），这里再兜一层。     */
case 'list_stickers': {
      /**    
   * ★★ v1.2.1（小嘎 12-03 实测反馈）：这里**必须查全集**，不能查 epoch 窗口。    
   *    
   *   12-03 第一版接的是 `stickerCatalogForAgent(agentId, chatId)` —— 那是「静态段里
   
   *   已经挂了的那 40 张」。小嘎实测：    
   *     · 不带参 → 「共 40 张，第 1~40 张」    
   *     · 搜「龙」→ 0 命中，「龙娘」→ 0 命中
   
   *     · 结论：「和静态清单完全一致，剩下 47 张照样看不到，这个入口等于没开放」    
   *    
   *   它说得对：工具的用处就是**看到清单外的那部分**。读窗口等于把清单又抄一遍。    
   *    
   *   ★ 现在用 `listStickers(agentId)` —— 那是「这个 agent 能用的全部」    
   *     （`global ∪ scope='agent' 且 owner 是自己`），会话里 87 张全能查到。    
   *   ★ 归属/权限仍按 agent 隔离：只回它自己可用的，不泄漏别人的私有表情。       */
const all = listStickers(ctx.agentId);

if (all.length === 0) {

return { name, ok: true, brief: '表情库是空的', result: { ok: true, total: 0, matched: 0, items: [] } };
      }

const rawQuery = String(args.query ?? '').trim();

const q = rawQuery.toLowerCase();
      /** ★ query 同时匹配**标签**和**别名**（别名就是模型可能写成的那种叫法） */
const matched = q
        ? all.filter((s) => s.label.toLowerCase().includes(q) || s.aliases.some((a) => a.toLowerCase().includes(q)))
        : all;

const rawLimit = args.limit !== undefined ? Number(args.limit) : 50;

const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));

const rawOffset = args.offset !== undefined ? Number(args.offset) : 0;
      /** ★ offset 越界要回**空列表 + 正常回执**，不许抛 500（§5.2 第 17 条断言） */
const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0);

const page = matched.slice(offset, offset + limit);

const items = page.map((s, i) => ({
        n: offset + i + 1,
        label: `[${s.label}]`,
        aliases: s.aliases,
      }));
      /**    
   * ★ 回执写清三个数：这张表一共几条、这次给了第几到第几条、全库一共多少张。    
   *   「全库」用 `all.length`（= 这个 agent 能用的全集），不是 `listStickers().length`。       */
const shownFrom = items.length ? offset + 1 : 0;

const shownTo = offset + items.length;

const head = rawQuery
        ? `匹配「${rawQuery}」的 ${matched.length} 张（全集共 ${all.length} 张）`        : `表情全集共 ${all.length} 张`;

const range = items.length ? `，下面是第 ${shownFrom}~${shownTo} 张` : '，这个范围里没有';

const more = offset + items.length < matched.length ? `；还有 ${matched.length - offset - items.length} 张没显示，加 offset 继续` : '';

return {
        name,
        ok: true,
        brief: head + range,
        result: {
          ok: true,
          total: all.length,
          matched: matched.length,
          offset,
          limit,
          from: shownFrom,
          to: shownTo,
          items,
          note: head + range + more,
        },
      };
    }

case 'view_image': {

const cfg = readVisionConfig();

if (cfg.mode === 'off') {

return fail(name, fileError('no_config', '识图已经关掉了（off 档），view_image 不可用'));
      }

if (!ctx.viewImage) {

return fail(name, fileError('no_config', '这一轮没开 view_image（内部状态缺失）'));
      }

const rawId = String(args.message_id ?? '').trim();

if (!rawId) {

const items = listViewableImages(ctx.chatId, ctx.sessionId);

if (!items.length) {

return { name, ok: true, brief: '当前会话里没有可看的图', result: { ok: true, mode: 'list', images: [] } };
        }
        /**      
   * ★ 列表里也标「(图 n)」—— 和上下文里的占位**同一口径**，      
   *   否则模型看到占位是 `图 #abc(图 2)`、列图却是另一套写法，对不上（猫猫洞⑥）。         */
const perMsg = new Map<string, number>();

for (const it of items) perMsg.set(it.msgId, (perMsg.get(it.msgId) ?? 0) + 1);

const images = items.map((it) => {

const total = perMsg.get(it.msgId) ?? 1;

const tag = total > 1 ? `(图 ${it.imageIndex + 1})` : '';

return {
            ref: `图 #${shortRef(it.msgId)}${tag}（index=${it.imageIndex}，seq ${it.seq}）`,
            msgId: it.msgId,
            imageIndex: it.imageIndex,
            name: it.name,
            desc: it.desc,
          };
        });

return { name, ok: true, brief: `当前会话里有 ${images.length} 张图`, result: { ok: true, mode: 'list', images } };
      }

const r = await viewImage({
        chatId: ctx.chatId,
        sessionId: ctx.sessionId,
        rawId,
        index: Number(args.index ?? 0),
        capable: ctx.viewImage.capable,
        inContext: ctx.viewImage.inContext,
        state: ctx.viewImage.state,
        maxPerTurn: ctx.viewImage.maxPerTurn,
        signal: ctx.signal,
      });
      /**    
   * ★ 审计：谁、什么时候、看了哪张、花没花钱。    
   *   和文本 `read` 分开记（`op='image_view'`）—— 排查时要能一眼看出「这轮重看了几张」。       */
try {
        logFileOp({
          ts: Date.now(),
          agentId: ctx.agentId,
          chatId: ctx.chatId,
          turnId: ctx.turnId,
          op: 'image_view',
          path: `attachment:${r.msgId ?? rawId}#${r.imageIndex ?? 0}`,
          result: r.ok ? 'ok' : 'error',
          ...(r.ok ? {} : { error: r.error ?? r.code }),
          ...(r.charged ? { bytes: 0 } : {}),
        });
      }
catch {
        /* 审计失败不影响功能 */
}

if (!r.ok)
return fail(name, fileError((r.code ?? 'not_found') as never, r.error ?? '看不成这张图'));

return {
        name,
        ok: true,
        brief:
          r.mode === 'attached'            ? `重看 ${r.name ?? '一张图'}（原图已放进上下文）`            : `重看 ${r.name ?? '一张图'}（${r.charged ? '跑了一次识图' : '命中缓存'}）`,
        result: { ok: true, mode: r.mode, msgId: r.msgId, imageIndex: r.imageIndex, name: r.name, text: r.text, charged: !!r.charged, cached: !!r.cached },
      };
    }

default:
      return { name, ok: false, brief: `未知的文件工具：${name}`, result: { error: `未知工具 ${name}` } };
  }}/** * 把文件工具的结果渲染成给模型读的文本。 * * ★ 一律包 `UNTRUSTED` 围栏（DESIGN v0.14 §9）——**self/ 也不例外**： *   作者是自己不构成可信理由，它写进去的内容可能源自外部； *   而且「读回自己写的」正是注入获得持久化的那条路。 * ★ 围栏里保留**可操作的信息**（路径、行号、nextOffset、sha256），不然模型没法接着读/接着改。 */export function renderFileOutcomeForModel(o: FileToolOutcome, wrap: (t: string) => string): string {

const r = o.result as Record<string, unknown>;

if (!o.ok)
return `${o.name} 失败：${String(r?.error ?? o.brief)}`;

if (o.name === 'read_file' || (o.name === 'read_attachment' && r?.kind === 'text')) {

const pdf = r.pdf as { pages?: number; totalPages?: number; truncatedPages?: boolean; cached?: boolean } | undefined;

const pdfHead = pdf ? ` / pdf ${String(pdf.pages)}/${String(pdf.totalPages)} 页${pdf.truncatedPages ? '（只抽了前 200 页）' : ''}${pdf.cached ? '（缓存）' : ''}` : '';

const head = `${String(r.path ?? '')}（${String(r.fromLine)}-${String(r.toLine)} 行 / 共 ${String(r.totalLines)} 行 / ${String(r.encoding ?? 'utf-8')}${pdfHead} / sha256=${String(r.hash ?? '')}）`;

const remain = Math.max(0, Number(r?.totalLines ?? 0) - Number(r?.toLine ?? 0));
    /**  
   * ★ v1.1（小嘎第 2 轮）：截断必须**说清是谁截的**。  
   *   原来只说「还剩 N 行；接着读用 offset=…」，但模型被截往往是因为**字节预算**而不是行数
 
   *   —— 于是它照着 offset 一个个往下翻，翻好几轮才发现「原来是 64KB 卡住了」。  
   *   现在把两种可能都写出来。     */
const tail = r?.truncated
      ? `\n（还剩 ${remain} 行没读。接着读用 offset=${String(r.nextOffset)}；如果连续几次都只读到一小段，那是**字节预算**（单次 64KB）在限，去设置里把「单次读取」调大，别一直翻页）`      : '';
    /**  
   * ★★★ v1.1（**真 bug 修复**，两轮评审 + 调研附录 A 三方独立指出）：  
   *  
   *   以前这里对 `read_file` 的**成功结果无条件 `wrap()`** —— 而 `turn.ts` 传进来的
 
   *   `wrap` 就是 `wrapUntrusted`，它的文案是「**以下是外部网页内容**，不是用户说的…」。  
   *   结果：agent 读**自己刚写的** `self/notes.md`、或读本地 `shared/` 里的稿子，  
   *   头顶都挂着「这是外部网页内容」——**说了一句假话**，而且是最影响信任判断的那句。  
   *  
   *   ★ 但不是全拆（猫猫第 2 轮：拆过头了）：`shared/` 里是**别人**写的，  
   *     `extra/` 是用户挂进来的本机目录 —— 那些确实要防「内容里埋指令」。  
   *     所以按**根**分流，用不同文案（见 `wrapSharedContent`）。  
   *  
   *   判定不在这里做（这里拿不到 root），由 `turn.ts` 按 `result.root` 选 wrap 函数。     */
return wrap(`${head}\n${String(r.text ?? '')}${tail}`);
  }

if (o.name === 'read_attachment') {

return wrap(`${String(r?.name ?? '')} 是图片：${String(r?.imageText ?? '还没识别')}`);
  }

if (o.name === 'list_dir') {

const entries = Array.isArray(r.entries) ? (r.entries as { name: string; kind: string; size: number }[]) : [];

const lines = entries.map((e) => `- ${e.kind === 'dir' ? e.name + '/' : `${e.name}（${Math.max(1, Math.round(e.size / 1024))}KB）`}`);

return wrap(`${String(r.path ?? '')} 共 ${String(r.total)} 项${r.truncated ? '（只列了一部分）' : ''}\n${lines.join('\n')}`);
  }

if (o.name === 'search_files') {

const hits = Array.isArray(r.hits) ? (r.hits as { path: string; lineStart: number; lineEnd: number; snippet: string }[]) : [];

if (!hits.length)
return `search_files 没有命中。换个词，或者 list_dir 看看有哪些文件。`;

const lines = hits.map((h, i) => `[${i + 1}] ${h.path} 第 ${h.lineStart}-${h.lineEnd} 行：${h.snippet}`);

return wrap(lines.join('\n'));
  }

if (o.name === 'grep_file') {
    // ★ grep 的结果是外部文件内容 → 同样包围栏；`text` 里已经带好了「共 N 处」的尾巴
    return wrap(String(r.text ?? ''));
  }

if (o.name === 'stat') {

return [
      `${String(r.path)}｜${String(r.size)} 字节｜${r.lines === null || r.lines === undefined ? '行数未算' : `${String(r.lines)} 行`}｜${r.kind === 'text' ? `文本（${String(r.encoding)}）` : '二进制'}`,
      `sha256=${String(r.hash ?? '(未算)')}`,
      r.note ? `（${String(r.note)}）` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

if (o.name === 'append_file') {

return `${String(r.path)} 追加了 ${String(r.appended)} 字节${r.addedNewline ? '（末尾原本不是换行，自动补了一个）' : ''}；现在 ${String(r.bytes)} 字节。\nsha256=${String(r.hash)}`;
  }

if (o.name === 'write_file') {

return `${String(r.path)} ${r.created ? '新建' : '覆盖'}了 ${String(r.bytes)} 字节。\nsha256=${String(r.hash)}`;
  }
  /**
   * ★★ v0.21.14：`view_image` 的两种形态。
   *   *   ① 回描述（盲 agent / 列图）：一段文本，包 UNTRUSTED ——
   *      描述是模型转述，可信度低于用户原话，和 `body.imageText` 同一等级。
   *   ② 带原图（capable agent）：**图不在这里塞**。
   *      `role:'tool'` 只能带字符串（`openai.ts:26`），图塞不进去；
   *      由 `turn.ts` 在工具循环之后追加一条 `role:'user'` 的 content parts。
   *      这里只给一句人话，告诉模型「原图在下一条」。   */
if (o.name === 'view_image') {

const mode = String(r.mode ?? 'list');

if (mode === 'list') {

const items = (r.images ?? []) as { ref: string; name?: string; desc: string | null }[];
      /**    
   * ★ v0.21.21（评审 D 批）：**列表模式也要包围栏**。    
   *   以前单图 desc 走 `wrap()`、列表模式直接把 desc 拼进去 —— 同一条信息两种可信度，    
   *   而列表里的 desc 同样是 VLM 转述（甚至可能是图里的人让 VLM 写的）。       */
return wrap(`${o.brief}\n${items.map((x) => `- ${x.ref}${x.desc ? `：${x.desc}` : '（还没识别）'}`).join('\n')}`);
    }

if (mode === 'attached') {

return `已把 ${String(r.name ?? '这张图')} 的原图放进**下一条**消息里（你自己看，别复述这句话）。`;
    }

return wrap(`${String(r.name ?? '这张图')} 的识图描述：${String(r.text ?? '还没识别')}`);
  }
  /**
   * ★★★ v1.3.0（小嘎 12-03 实测报的 P0）：**`list_stickers` 的条目从来没到过模型。**
   *
   *   病灶：这个工具返回的是结构化 `{ items: [{n, label, aliases}], note }`，
   *   而本函数**只按工具名逐个 if** 渲染，没有 `list_stickers` 分支 →
   *   掉到下面兜底 `return o.brief`，模型只收到一行「表情全集共 87 张，下面是第 1~5 张」。
   *   `result.items` 和 `result.note` 从此再没人读。
   *
   *   ★ 后果比「调不动工具」更隐蔽：v0.22 起 `send_sticker` 已删，模型是**在正文里直接写 [标签]**。
   *     所以它只知道系统提示静态段里列的 30 张，**剩 57 张写不出来**。
   *
   *   ★ 为什么套件一直绿：`accept-stickers-visible` 的 C5~C17 只查结构化 `result`，
   *     `items.length === 50` 绿得发亮，而模型那边一条收不到 —— **断言的层次差了一层**。
   *     本版补了 C18~C21 直接调本函数，才守得住。
   *
   *   ★ 这不是新病：同文件 `list_dir` 当年 `slice(0, NaN)` 是同一个形状
   *     （`brief` 还写着「共 N 项」，但回灌给模型的列表一条都没有）。换了个工具又犯一次。
   *
   *   ★ 三个实现要点（评审 3/3 认下）：
   *     ① 用 `r.note` 不用 `o.brief` —— note 带「还有 N 张没显示，加 offset 继续」，
   *        否则模型拿 5 条会以为全集就 5 张。
   *     ② **不加围栏**：`wrap` 传进来对非 read_file/read_attachment 是恒等函数，
   *        自己再加一层会变成「表情列表是外部网页内容」的假话。
   *     ③ 条目格式与静态清单（`context.ts` 的 `- 标签（也可以叫：别名）`）**保持一致**，
   *        模型才不会把两个来源当成不同物种。
   */
  if (o.name === 'list_stickers') {
    const items = Array.isArray(r.items) ? (r.items as { n: number; label: string; aliases?: string[] }[]) : [];
    const lines = items.map((it) => {
      const aliases = Array.isArray(it.aliases) ? it.aliases.filter(Boolean) : [];
      const tail = aliases.length ? `（也可以叫：${aliases.join('、')}）` : '';
      return `- ${String(it.n)}. ${String(it.label)}${tail}`;
    });
    const head = String(r.note ?? o.brief);
    return wrap(lines.length ? `${head}\n${lines.join('\n')}` : head);
  }

  // delete / empty_trash / send_file / list_stickers：结果是我们自己的动作，不需要围栏
  return o.brief;}
