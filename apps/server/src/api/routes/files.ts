//
// Created by Zhili
// Executive Produced by June
//
// 文件面：浏览 / 读取 / 上传 / 写入 / 发布 / 回收站 / 额外只读区
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { previewRateLimited, isInternalName, fileErrStatus, rawBodyToBuffer, extraList, HIGH_RISK_EXT, localOnlyReason, absOfVirtual, spawnDetached } from './shared.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  addMember,
  activeSession,
  archiveSession,
  appendMessage,
  chatRules,
  chatFlags,
  countMessages,
  deleteAgent,
  deleteChat,
  deleteProvider,
  ExternalMemberLimitError,
  getAgent,
  getAgentByHandle,
  getChat,
  getMessage,
  getProvider,
  getSession,
  insertAgent,
  insertChat,
  insertProvider,
  listAgents,
  listChats,
  listMembers,
  lastMessagePreviews,
  listProviders,
  readGlobalRules,
  writeGlobalRules,
  listSessions,
  maxSeq,
  reconcileStale,
  recallMessage,
  removeMember,
  searchMessages,
  SendTargetError,
  setCursor,
  setChatFlags,
  setSetting,
  startNewSession,
  toProviderSafe,
  touchChat,
  unreadByChat,
  updateAgent,
  updateChat,
  updateProvider,
  visibleMessages,
} from '../../core/repo.js';
import { isFileError, listDirOp, usageOf, SELF_QUOTA_BYTES, SELF_QUOTA_FILES } from '../../core/files.js';
import { previewAttachmentBlob, previewFile, resolveRawFile } from '../../core/preview.js';
import { readExtraRoots } from '../../core/extrapaths.js';
import { sharedUsage } from '../../core/shared.js';
import { pdfCacheStats, clearPdfCache } from '../../core/pdftext.js';

export function registerFilesRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.post<{ Querystring: { name?: string; kind?: string; mime?: string }; Body: unknown }>('/api/upload', async (req, reply) => {
    const { classifyUpload, writeBlob, MAX_IMAGE_BYTES, MAX_FILE_BYTES } = await import('../../media/upload.js');
    const raw = req.body as Buffer | string | Record<string, unknown> | undefined;
    // ★ v0.14.1 的两个坑（text/plain 的 latin1 截坏、application/json 被解析器吃掉）
    //   现在统一在 `rawBodyToBuffer` 里，上传和共享区共用一份，见函数注释。
    const buf = rawBodyToBuffer(raw);
    if (buf.length === 0) {
      reply.code(400);
      return { error: '空内容' };
    }
    /**
     * ★ 类型以**文件头**为准（客户端给的 mime 只当提示）：改扩展名 / 谎报 Content-Type 都过不去。
     * ★ `?mime=` 是给 application/json + octet-stream 留的口子：浏览器的 File.type 有时是空的，
     *   前端会把它带过来；真图片仍然靠文件头判定（sniff 优先）。
     */
    const declared = String(req.query.mime || req.headers['content-type'] || '').split(';')[0]!.trim().toLowerCase();
    const kind = classifyUpload(buf, declared);
    if (!kind) {
      reply.code(415);
      return { error: `不支持的类型：${declared || '（没给 Content-Type）'}（图片必须是真的图片文件头）` };
    }
    const limit = kind.image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (buf.length > limit) {
      reply.code(413);
      return { error: `太大：${buf.length} 字节，上限 ${limit}`, limit };
    }
    const hash = writeBlob(buf, kind.ext, 'blobs');
    return {
      ok: true,
      blob: hash,
      url: `/api/blobs/${hash}`,
      name: String(req.query.name ?? `upload${kind.ext}`),
      mime: kind.mime,
      size: buf.length,
      image: kind.image,
    };
  });

  // ------------------------------------------------------------ agent 发布区（v0.15.0 §29.13）
  /**
   * 发布区配额：读生效值 + 默认值 + 范围 + 各发布目录的用量（含孤儿目录）。
   * ★ 只收白名单范围（mb 1~2048、files 1~100000）；留空回落默认，**不允许 0 = 不限**。
   */

  app.get('/api/files/publish-quota', async () => {
    const { publishQuota, PUBLISH_QUOTA_DEFAULT, PUBLISH_QUOTA_RANGES, publishUsageAll, listPublishDirs } = await import('../../core/publish.js');
    return {
      quota: publishQuota(),
      defaults: PUBLISH_QUOTA_DEFAULT,
      ranges: PUBLISH_QUOTA_RANGES,
      usage: publishUsageAll(),
      dirs: listPublishDirs(),
    };
  });


  app.put<{ Body: { mb?: unknown; files?: unknown } }>('/api/files/publish-quota', async (req, reply) => {
    const { writePublishQuota } = await import('../../core/publish.js');
    const b = (req.body ?? {}) as { mb?: unknown; files?: unknown };
    if (!('mb' in b) && !('files' in b)) {
      reply.code(400);
      return { error: '要给 mb 或 files（留空/ null = 回默认）' };
    }
    const r = writePublishQuota(b);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, quota: r.quota };
  });

  // ------------------------------------------------------------ 共享区（v0.14.5 §29.11，用户侧）
  /**
   * 共享区列表：列一层（不递归），带面包屑和占用统计。
   * ★ 这个口对 agent 不存在 —— agent 走 `list_dir('shared/...')` 工具，两条路都给的是同一份磁盘事实。
   */

  app.get<{ Querystring: { dir?: string } }>('/api/files/shared', async (req, reply) => {
    const { listSharedDir, sharedUsage } = await import('../../core/shared.js');
    const r = listSharedDir(String(req.query.dir ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return { ...r, usage: sharedUsage() };
  });

  /**
   * 下载 / 预览原始字节。
   *
   * ★★ 这里刻意**不按扩展名回真实 Content-Type**：共享区里可能有用户拖进来的 `.html`，
   *   按扩展名回 `text/html` 就等于在本应用的 origin 里执行用户上传的脚本（存储型 XSS）。
   *   规则：图片 / pdf 回真类型并 inline；文本和 json 一律回 `text/plain; charset=utf-8`；
   *   其余回 `application/octet-stream` + attachment（只能下载，不能在页面里跑）。
   */

  app.get<{ Querystring: { path?: string } }>('/api/files/shared/raw', async (req, reply) => {
    const { sharedFileInfo } = await import('../../core/shared.js');
    const info = sharedFileInfo(String(req.query.path ?? ''));
    if (isFileError(info)) {
      reply.code(fileErrStatus(info.code));
      return info;
    }
    const ext = path.extname(info.abs).toLowerCase();
    const image = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
    const pdf = ext === '.pdf';
    const mime = image ? info.mime : pdf ? 'application/pdf' : 'text/plain; charset=utf-8';
    const filename = path.basename(info.abs);
    reply.header('Content-Type', mime);
    reply.header('Content-Length', String(info.size));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header(
      'Content-Disposition',
      `${image || pdf ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    return reply.send(fs.createReadStream(info.abs));
  });


  /** 文本预览：只读前 64KB（别为一个预览把 32MB 读进内存） */
  app.get<{ Querystring: { path?: string } }>('/api/files/shared/text', async (req, reply) => {
    const { previewShared } = await import('../../core/shared.js');
    const r = previewShared(String(req.query.path ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  /**
   * 把一个已经上传过的 blob 复制进共享区（聊天里勾了「放共享区」走这条）。
   * ★ 不重新走 HTTP 传字节：附件已经在 blobs 里了，这里从盘上读回来再写进 shared/。
   * ★ 聊天附件的 blob 仍然只属于那个群（`read_attachment` 的跨群校验不变）——
   *   这条口是「显式公开」，是另一个动作（§29.2 的 F-09）。
   */

  app.post<{ Body: { blob?: string; name?: string } }>('/api/files/shared', async (req, reply) => {
    const { resolveBlob } = await import('../../media/blobs.js');
    const { storeSharedFile } = await import('../../core/shared.js');
    const hash = String(req.body?.blob ?? '');
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      reply.code(400);
      return { error: 'blob 不合法（要 /api/upload 返回的那个 hash）' };
    }
    const blob = resolveBlob(hash, 'full');
    if (!blob) {
      reply.code(404);
      return { error: 'blob 不存在' };
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(blob.path);
    } catch {
      reply.code(404);
      return { error: 'blob 读不出来' };
    }
    const r = storeSharedFile(buf, String(req.body?.name ?? path.basename(blob.path)), blob.mime);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });


  /** 原始 body 直传共享区（设置页上传按钮 / curl）。白名单与 /api/upload 完全一致。 */
  app.post<{ Querystring: { name?: string; mime?: string }; Body: unknown }>('/api/files/shared/upload', async (req, reply) => {
    const { classifyUpload, MAX_IMAGE_BYTES, MAX_FILE_BYTES } = await import('../../media/upload.js');
    const { storeSharedFile } = await import('../../core/shared.js');
    const buf = rawBodyToBuffer(req.body);
    if (buf.length === 0) {
      reply.code(400);
      return { error: '空内容' };
    }
    const declared = String(req.query.mime || req.headers['content-type'] || '').split(';')[0]!.trim().toLowerCase();
    const kind = classifyUpload(buf, declared);
    if (!kind) {
      reply.code(415);
      return { error: `不支持的类型：${declared || '（没给 Content-Type）'}（图片必须是真的图片文件头）` };
    }
    const limit = kind.image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (buf.length > limit) {
      reply.code(413);
      return { error: `太大：${buf.length} 字节，上限 ${limit}`, limit };
    }
    const r = storeSharedFile(buf, String(req.query.name ?? `upload${kind.ext}`), kind.mime);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });


  /** 软删（移进 `data/.trash/shared/`，审计留痕，索引当场摘） */
  app.delete<{ Querystring: { path?: string } }>('/api/files/shared', async (req, reply) => {
    const { deleteShared } = await import('../../core/shared.js');
    const r = deleteShared(String(req.query.path ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  // ------------------------------------------------------------ 额外只读区（v0.14.6）
  /**
   * 老大在设置里挂的本机目录：agent 走 `extra/<别名>/...` 只读访问。
   *
   * ★ 为什么这是「设置」而不是「上传」：目录内容一直在变，PodChat 只是给它一个
   *   只读视图 + 全文索引；不复制、不改写。
   * ★ 可见性口径：能读到的就搜得到（sweepExtraRoots 和 read_file 走同一份配置）。
   */


  app.get('/api/files/extra-roots', async () => extraList());


  /** 添加一个只读区：`{ alias?, path }`；alias 不填就用目录名 */
  app.post<{ Body: { alias?: string; path?: string } }>('/api/files/extra-roots', async (req, reply) => {
    const { EXTRA_MAX, readExtraRoots, sanitizeAlias, validateExtraPath, writeExtraRoots } = await import('../../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../../core/fileindex.js');
    const v = validateExtraPath(String(req.body?.path ?? ''));
    if (!v.ok) {
      reply.code(400);
      return { error: v.error };
    }
    const roots = readExtraRoots();
    if (roots.length >= EXTRA_MAX) {
      reply.code(400);
      return { error: `最多挂 ${EXTRA_MAX} 个只读区，先删一个` };
    }
    if (roots.some((r) => r.path.toLowerCase() === v.path.toLowerCase())) {
      reply.code(400);
      return { error: '这个目录已经挂过了' };
    }
    const wantAlias = String(req.body?.alias ?? '').trim() || path.basename(v.path);
    const alias = sanitizeAlias(wantAlias);
    if (!alias) {
      reply.code(400);
      return { error: '别名净化后为空，换一个（中文也支持）' };
    }
    if (roots.some((r) => r.alias.toLowerCase() === alias.toLowerCase())) {
      reply.code(400);
      return { error: `别名「${alias}」已经被占用了，换一个` };
    }
    writeExtraRoots([...roots, { alias, path: v.path }]);
    const scanned = sweepExtraRoots(readExtraRoots());
    return { ok: true, ...(await extraList()), scanned };
  });


  app.delete<{ Params: { alias: string } }>('/api/files/extra-roots/:alias', async (req, reply) => {
    const { readExtraRoots, writeExtraRoots } = await import('../../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../../core/fileindex.js');
    const key = req.params.alias.toLowerCase();
    const roots = readExtraRoots();
    const kept = roots.filter((r) => r.alias.toLowerCase() !== key);
    if (kept.length === roots.length) {
      reply.code(404);
      return { error: '没有这个只读区' };
    }
    writeExtraRoots(kept);
    // 别名删掉后索引行也要摘（否则「搜得到、读不到」）
    const removed = sweepExtraRoots(kept);
    return { ok: true, ...(await extraList()), scanned: removed };
  });


  /** 重新扫描（外面目录改了内容又不想重启时点它） */
  app.post('/api/files/extra-roots/rescan', async () => {
    const { readExtraRoots } = await import('../../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../../core/fileindex.js');
    return { ok: true, scanned: sweepExtraRoots(readExtraRoots()) };
  });

  /**
   * 自定义头像上传：存图 + 直接把 agent 的 avatar_blob / thumb 指过去（缩略图由前端 Canvas 预缩后随 thumb 一起传）
   */


  app.get('/api/pdf-cache', async () => pdfCacheStats());

  app.delete('/api/pdf-cache', async () => clearPdfCache());

  // ------------------------------------------------------------ 文件预览 / 目录树（v0.18）
  /**
   * ★ 预览是**新的用户读面**（以前用户只能看共享区），所以：
   *   · `self/` 必须带 agent（不猜归属）；带 chat 时校验 agent 是该群成员；
   *   · 限流 30 次 / 10 秒（超了 429 + 一行进程日志，**不进审计**）；
   *   · 不回 HTML/SVG 内容，只给下载。
   */

  app.get<{ Querystring: { path?: string; agent?: string; chat?: string } }>('/api/files/preview', async (req, reply) => {
    if (previewRateLimited(String(req.ip ?? ''))) {
      reply.code(429).header('Retry-After', '10');
      return { error: '预览请求太频繁了，喘口气再点' };
    }
    const q = req.query;
    const pathRaw = String(q.path ?? '').trim();
    if (!pathRaw) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const agentId = String(q.agent ?? '').trim() || undefined;
    if (agentId && !getAgent(agentId)) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    if (agentId && q.chat) {
      const chat = getChat(String(q.chat));
      if (!chat) {
        reply.code(404);
        return { error: 'chat 不存在' };
      }
      if (!listMembers(chat.id).includes(agentId)) {
        reply.code(403);
        return { error: '这个 agent 不在当前会话里' };
      }
    }
    const r = await previewFile(pathRaw, { agent: agentId });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    return r;
  });

  /**
   * ★ v1.17.4（5a）：附件 blob 预览（只读）。
   *
   *   · 只认 message + index + chat：先 getMessage、chat_id 一致、未撤回、下标合法且附件是带 blob 的对象，
   *     再取该附件的 blob 找落盘文件；任一步不满足一律 404（不泄露 hash 是否存在，也不支持裸 hash 查询）。
   *   · 复用 previewRateLimited（与 /api/files/preview 同一个 30 次/10 秒窗口；超限 429 + Retry-After: 10，消息照旧）。
   *   · 判型只认落盘 blob 的实际扩展名（preview.ts previewAttachmentBlob）；不信任前端 name / mime。
   *   · downloadUrl 指 /api/blobs/<hash>；path 只是来源标识 attachment:<messageId>/<index>，不可给 /api/files/* 用。
   */
  app.get<{ Querystring: { message?: string; index?: string; chat?: string } }>('/api/attachments/preview', async (req, reply) => {
    if (previewRateLimited(String(req.ip ?? ''))) {
      reply.code(429).header('Retry-After', '10');
      return { error: '预览请求太频繁了，喘口气再点' };
    }
    const q = req.query;
    const messageId = String(q.message ?? '').trim();
    const chatId = String(q.chat ?? '').trim();
    const idxRaw = String(q.index ?? '').trim();
    const index = /^\d+$/.test(idxRaw) ? Number(idxRaw) : NaN;
    const msg = messageId ? getMessage(messageId) : null;
    const atts = msg && Array.isArray(msg.body?.attachments) ? (msg.body.attachments as unknown[]) : [];
    const att = Number.isSafeInteger(index) && index >= 0 ? atts[index] : undefined;
    const okAtt =
      !!msg &&
      chatId.length > 0 &&
      msg.chat_id === chatId &&
      msg.deleted === 0 &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      !!att &&
      typeof att === 'object' &&
      typeof (att as { blob?: unknown }).blob === 'string' &&
      String((att as { blob: string }).blob).length > 0;
    if (!okAtt) {
      reply.code(404);
      return { error: '附件不存在' };
    }
    const r = await previewAttachmentBlob({
      hash: (att as { blob: string }).blob,
      path: `attachment:${msg!.id}/${index}`,
      name: typeof (att as { name?: unknown }).name === 'string' ? (att as { name: string }).name : undefined,
    });
    if (!r) {
      reply.code(404);
      return { error: '附件不存在' };
    }
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    return r;
  });


  app.get<{ Querystring: { path?: string; agent?: string; download?: string } }>('/api/files/raw', async (req, reply) => {
    const q = req.query;
    const r = resolveRawFile(String(q.path ?? ''), { agent: String(q.agent ?? '').trim() || undefined });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    const inline = r.inline && q.download !== '1';
    reply.header('Content-Type', r.mime);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Length', String(r.size));
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(r.name)}`);
    return fs.createReadStream(r.abs);
  });

  /**
   * 工作区抽屉：列**一层**目录（不递归）。
   * ★ 只读；过滤 `.trash` / `.tmp`；单目录最多 500 项。
   */

  app.get<{ Querystring: { root?: string; agent?: string; dir?: string; limit?: string } }>('/api/files/tree', async (req, reply) => {
    const q = req.query;
    const root = String(q.root ?? 'self');
    if (root !== 'self' && root !== 'shared' && root !== 'extra') {
      reply.code(400);
      return { error: 'root 只能是 self / shared / extra' };
    }
    const dir = String(q.dir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const limit = Math.min(Math.max(1, Number(q.limit ?? 200) || 200), 500);
    if (root === 'self') {
      const agentId = String(q.agent ?? '').trim();
      const agent = agentId ? getAgent(agentId) : null;
      if (!agent) {
        reply.code(400);
        return { error: 'root=self 时要给 agent（不猜归属）' };
      }
      const virtual = `self${dir ? '/' + dir : ''}`;
      const r = listDirOp(agent.id, virtual, { limit });
      if (isFileError(r)) {
        reply.code(fileErrStatus(r.code));
        return { error: r.error, code: r.code };
      }
      const entries = r.entries.filter((e) => !isInternalName(e.name));
      const usage = usageOf(agent.id);
      return { ok: true, root, agentId: agent.id, dir, entries, total: r.total, truncated: r.truncated, usage, quota: { bytes: SELF_QUOTA_BYTES, files: SELF_QUOTA_FILES } };
    }
    if (root === 'shared') {
      const virtual = `shared${dir ? '/' + dir : ''}`;
      const r = listDirOp('user', virtual, { limit });
      if (isFileError(r)) {
        reply.code(fileErrStatus(r.code));
        return { error: r.error, code: r.code };
      }
      const entries = r.entries.filter((e) => !isInternalName(e.name));
      return { ok: true, root, dir, entries, total: r.total, truncated: r.truncated, usage: sharedUsage() };
    }
    // extra：dir 空 = 列出挂载点
    if (!dir) {
      const roots = readExtraRoots();
      return {
        ok: true,
        root,
        dir,
        entries: roots.map((x) => ({ name: x.alias, kind: 'dir' as const, size: 0, mtime: 0 })),
        total: roots.length,
        truncated: false,
      };
    }
    const r = listDirOp('user', `extra/${dir}`, { limit });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    return { ok: true, root, dir, entries: r.entries.filter((e) => !isInternalName(e.name)), total: r.total, truncated: r.truncated };
  });


  // ------------------------------------------------------------ blobs（头像 / 附件）
  app.get<{ Params: { hash: string }; Querystring: { size?: string } }>('/api/blobs/:hash', async (req, reply) => {
    const { resolveBlob, resolveBlobAny } = await import('../../media/blobs.js');
    const wantThumb = req.query.size === 'thumb';
    const file = resolveBlob(req.params.hash, wantThumb ? 'thumb' : 'full');
    if (!file) {
      /**
       * ★ v1.17.4（5a）additive 兜底：只在 full 且 resolveBlob 未命中时启用。
       *   send_file 写出的 .html/.svg/无后缀/未知扩展 blob 以前到这里是 404；现在只给**附件下载**：
       *   application/octet-stream + nosniff + Content-Disposition: attachment，绝不 inline / 不猜 text/html。
       *   size=thumb、已有后缀白名单命中的路径完全不进这里（既有类型行为 / header 零变化）。
       */
      if (!wantThumb) {
        const any = resolveBlobAny(req.params.hash);
        if (any) {
          const dlName = path.basename(any.path).replace(/[^a-zA-Z0-9._-]/g, '_');
          reply.header('Content-Type', 'application/octet-stream');
          reply.header('X-Content-Type-Options', 'nosniff');
          reply.header('Content-Disposition', `attachment; filename="${dlName}"`);
          return fs.createReadStream(any.path);
        }
      }
      reply.code(404);
      return { error: 'blob 不存在' };
    }
    reply.header('Content-Type', file.mime);
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    return fs.createReadStream(file.path);
  });

  // ------------------------------------------------------------ 局域网访问（DESIGN §11.3 / §25）
  /**
   * 「我这次要不要令牌」—— 只回一个布尔值，**故意不需要令牌**。
   * 前端断线重连 / 新设备打开时会先问它一句，不然拿不到任何提示。
   */

  app.post<{ Body: { path?: string; agent?: string } }>('/api/files/open', async (req, reply) => {
    const blocked = localOnlyReason(req as unknown as { ip?: string; headers: Record<string, unknown> });
    if (blocked) {
      reply.code(403);
      return { error: blocked };
    }
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const abs = await absOfVirtual(rawPath, req.body?.agent);
    if (typeof abs !== 'string') {
      reply.code(400);
      return abs;
    }
    /**
     * ★★ v1.8.1（F4）：必须按**解析后的 abs** 判后缀。
     *   以前判 `rawPath`，而 `absOfVirtual` 会剥掉末尾的 `.`/空格 ——
     *   `self/x.ps1.` 正则匹配为空直接放行，解析后却是 `x.ps1`。
     */
    if (HIGH_RISK_EXT.has(path.extname(abs).toLowerCase())) {
      reply.code(403);
      return { error: '这个后缀会被系统直接执行，只允许「打开文件位置」' };
    }
    if (process.platform === 'win32') await spawnDetached('explorer.exe', [abs]);
    else if (process.platform === 'darwin') await spawnDetached('open', [abs]);
    else await spawnDetached('xdg-open', [abs]);
    return { ok: true, path: rawPath };
  });

  app.post<{ Body: { path?: string; agent?: string } }>('/api/files/reveal', async (req, reply) => {
    const blocked = localOnlyReason(req as unknown as { ip?: string; headers: Record<string, unknown> });
    if (blocked) {
      reply.code(403);
      return { error: blocked };
    }
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const abs = await absOfVirtual(rawPath, req.body?.agent);
    if (typeof abs !== 'string') {
      reply.code(400);
      return abs;
    }
    if (process.platform === 'win32') {
      // explorer 的 /select, 只认「一个参数、逗号后不带空格」，路径里有逗号也得原样给它
      await spawnDetached('explorer.exe', ['/select,', abs]);
    } else if (process.platform === 'darwin') await spawnDetached('open', ['-R', abs]);
    else await spawnDetached('xdg-open', [abs.replace(/\/[^/]+$/, '')]);
    return { ok: true, path: rawPath };
  });
  /**
   * 删除（进回收站）。★ 不锁 loopback —— 手机上也要能删；能不能删只看这个根可不可写：
   *   self / shared 可以（都进 .trash），extra 是只读区，403。
   */

  app.delete<{ Querystring: { path?: string; agent?: string } }>('/api/files/entry', async (req, reply) => {
    const rawPath = String(req.query.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    if (rawPath.startsWith('extra/')) {
      reply.code(403);
      return { error: '额外只读区只能读，不能删' };
    }
    if (rawPath.startsWith('shared/')) {
      const { deleteShared } = await import('../../core/shared.js');
      /**
       * ★★ v0.24.1（六月实测「删除不能用」，报错 `没有 shared/shared/test.md`）：
       *   `deleteShared` 吃的是**相对 shared 的路径**，前端给的是虚拟路径（`shared/xxx`）。
       *   直接传进去 → resolveShared 当成 rel=`shared/xxx` → 拼出 `shared/shared/xxx`。
       */
      const relPath = rawPath.replace(/^shared\//, '');
      const del = deleteShared(relPath);
      if (isFileError(del)) {
        reply.code(fileErrStatus(del.code));
        return del;
      }
      return del;
    }

    const { deleteFileOp } = await import('../../core/files.js');
    const agentId = String(req.query.agent ?? '').trim();
    if (!agentId) {
      reply.code(400);
      return { error: 'root=self 时要给 agent（不猜归属）' };
    }
    const r = deleteFileOp(agentId, rawPath);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });
}
