// Gemini Files API Resumable Upload + 46h 单飞缓存 + 过期清理（v1.21.0 批 3A）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { Readable } from 'node:stream';
import {
  OutboundError,
  outboundFetchWithCleanup,
  outboundJson,
  sanitizeErrorText,
  type UndiciRequestInit,
} from '../core/outbound.js';
import { keyring } from '../crypto/envelope.js';
import { getDb } from '../db/index.js';
import { providerConfig, VaultLockedError } from './config.js';
import {
  geminiSupportsFilesApi, invalidateGoogleTokenCache,
  normalizeGeminiApiBase,
  resolveGeminiHeaders,
  type GeminiResolvedHeaders,
} from './gemini.js';
import { ProviderError, type ProviderConfig } from './types.js';

const TTL_48H_MS = 48 * 3600 * 1000;
const SAFETY_BUFFER_MS = 7_200_000; // 2h 安全缓冲 → 46h 有效复用窗
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const POLL_BACKOFF_MS = [1000, 2000, 4000, 5000] as const;

export interface UploadedGeminiFile {
  fileUri: string;
  fileName: string;
  mime: string;
  bytes: number;
  expiresAt: number;
  cached: boolean;
}

export interface EnsureGeminiFileUriArgs {
  cfg: ProviderConfig;
  blobHash: string;
  blobPath: string;
  mime: string;
  bytes?: number;
  displayName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface VideoProviderFilesStats {
  total: number;
  active: number;
  expired: number;
}

interface ProviderFileRow {
  blob_hash: string;
  provider_id: string;
  file_uri: string;
  file_name: string;
  mime: string;
  bytes: number;
  state: string;
  uploaded_at: number;
  expires_at: number;
}

interface GeminiFilePayload {
  name?: string;
  uri?: string;
  state?: string;
  expirationTime?: string;
  file?: {
    name?: string;
    uri?: string;
    state?: string;
    expirationTime?: string;
  };
}

interface InFlightMeta {
  controller: AbortController;
  activeCallers: number;
}

const inFlightUploads = new Map<string, Promise<UploadedGeminiFile>>();
const inFlightMeta = new WeakMap<Promise<UploadedGeminiFile>, InFlightMeta>();

export function __inFlightCountForTest(): number {
  return inFlightUploads.size;
}

export function resetInFlightForTest(): void {
  for (const p of inFlightUploads.values()) {
    inFlightMeta.get(p)?.controller.abort();
  }
  inFlightUploads.clear();
}

function httpErrorCode(status: number): string {
  if (status === 401) return 'BAD_KEY';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'HTTP';
}

export function isGeminiFileNotFoundError(err: unknown): boolean {
  if (err instanceof ProviderError) {
    if (err.status === 403 || err.status === 404) return true;
    if (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND') return true;
  }
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (status === 403 || status === 404) return true;
  }
  return false;
}

export function resolveGeminiUploadBase(apiBase: string): string {
  const clean = apiBase.replace(/\/+$/, '');
  if (/\/v1(?:beta\d*|alpha\d*)?$/i.test(clean)) {
    return clean.replace(/(\/v1(?:beta\d*|alpha\d*)?)$/i, '/upload$1/files');
  }
  return `${clean}/upload/v1beta/files`;
}

function normalizeFileName(raw: string): string {
  return String(raw ?? '').trim().replace(/^\/+/, '');
}

function validateUploadUrl(rawUrl: string, requestBaseUrl: string): string {
  let u: URL;
  let base: URL;
  try {
    u = new URL(rawUrl);
    base = new URL(requestBaseUrl);
  } catch {
    throw new ProviderError('VIDEO_UPLOAD_INVALID_URL', 'Gemini Files API 返回了无效的上传地址', { retryable: false });
  }

  if (u.username || u.password) {
    throw new ProviderError('VIDEO_UPLOAD_URL_BLOCKED', '拒绝含凭据的上传地址', { retryable: false });
  }

  const host = u.hostname.toLowerCase();
  const isLocalTestHttp =
    u.protocol === 'http:' &&
    process.env.PODCHAT_TEST === '1' &&
    (host === '127.0.0.1' || host === 'localhost');

  if (u.protocol !== 'https:' && !isLocalTestHttp) {
    throw new ProviderError('VIDEO_UPLOAD_URL_BLOCKED', '拒绝非 HTTPS 的上传地址', { retryable: false });
  }

  const sameOrigin = u.origin === base.origin;
  const isGoogleFilesHost =
    host === 'generativelanguage.googleapis.com' ||
    host.endsWith('.generativelanguage.googleapis.com');

  if (!sameOrigin && !isGoogleFilesHost) {
    throw new ProviderError('VIDEO_UPLOAD_URL_BLOCKED', '拒绝跨源的上传地址', { retryable: false });
  }

  return u.toString();
}

function extractFileFields(payload: GeminiFilePayload | undefined): {
  name: string;
  uri: string;
  state: string;
  expirationTime?: string;
} {
  const f = payload?.file ?? payload;
  return {
    name: normalizeFileName(f?.name ?? ''),
    uri: String(f?.uri ?? '').trim(),
    state: String(f?.state ?? '').trim().toUpperCase(),
    expirationTime: typeof f?.expirationTime === 'string' ? f.expirationTime : undefined,
  };
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ProviderError('ABORTED', '视频上传已中止', { retryable: false }));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderError('ABORTED', '视频上传已中止', { retryable: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithSignal<T>(
  promise: Promise<T>,
  callerSignal: AbortSignal | undefined,
  meta: InFlightMeta | undefined,
): Promise<T> {
  if (!callerSignal) return promise;
  if (callerSignal.aborted) {
    if (meta) {
      meta.activeCallers = Math.max(0, meta.activeCallers - 1);
      if (meta.activeCallers === 0) meta.controller.abort();
    }
    return Promise.reject(new ProviderError('ABORTED', '视频上传已中止', { retryable: false }));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (meta) {
        meta.activeCallers = Math.max(0, meta.activeCallers - 1);
        if (meta.activeCallers === 0) meta.controller.abort();
      }
      reject(new ProviderError('ABORTED', '视频上传已中止', { retryable: false }));
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function mapOutboundError(e: unknown, signal: AbortSignal | undefined, secrets: string[], fallbackPrefix: string): never {
  if (e instanceof VaultLockedError) throw e;
  if (e instanceof ProviderError) throw e;
  if (e instanceof OutboundError) {
    if (e.code === 'ABORTED' || e.abortCause === 'external') {
      throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
    }
    if (e.code === 'TIMEOUT' || e.abortCause === 'timeout') {
      throw new ProviderError('TIMEOUT', `${fallbackPrefix}：${e.message}`, { retryable: true });
    }
    const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
    throw new ProviderError(mappedCode, `${fallbackPrefix}：${e.message}`, { retryable: e.retryable });
  }
  const err = e as Error & { name?: string };
  if (err?.name === 'AbortError' || signal?.aborted) {
    throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
  }
  throw new ProviderError('NETWORK', `${fallbackPrefix}：${sanitizeErrorText(err?.message ?? String(e), secrets)}`);
}

async function resolveHeadersOrThrow(
  cfg: ProviderConfig,
  opts: { signal?: AbortSignal; forceRefresh?: boolean },
  secretsHint: string[],
): Promise<GeminiResolvedHeaders> {
  try {
    return await resolveGeminiHeaders(cfg, opts);
  } catch (e) {
    if (e instanceof VaultLockedError) throw e;
    if (e instanceof ProviderError) throw e;
    const err = e as Error & { name?: string };
    if (err?.name === 'AbortError' || opts.signal?.aborted) {
      throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
    }
    throw new ProviderError('BAD_KEY', `获取 OAuth2 令牌失败：${sanitizeErrorText(err?.message ?? String(e), secretsHint)}`);
  }
}

async function deleteRemoteGeminiFile(
  cfg: ProviderConfig,
  apiBase: string,
  fileName: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<boolean> {
  const cleanName = normalizeFileName(fileName);
  if (!cleanName) return false;
  const url = `${apiBase.replace(/\/+$/, '')}/${cleanName}`;
  const secretsHint = cfg.apiKey ? [cfg.apiKey] : [];

  for (let attempt = 0; attempt < 2; attempt++) {
    let resolved: GeminiResolvedHeaders;
    try {
      resolved = await resolveHeadersOrThrow(cfg, { signal, forceRefresh: attempt > 0 }, secretsHint);
    } catch {
      return false;
    }
    const headers: Record<string, string> = { ...resolved.headers };
    delete headers['Content-Type'];
    try {
      const { response, cleanup } = await outboundFetchWithCleanup(
        url,
        {
          method: 'DELETE',
          headers,
          signal,
        },
        {
          purpose: 'video_upload',
          providerId: cfg.id,
          providerKind: 'gemini',
          timeoutMs,
          redactSecrets: resolved.secrets,
        },
      );
      try {
        if (response.status === 401 && resolved.isOAuth && attempt === 0) {
          await response.body?.cancel().catch(() => undefined);
          if (keyring.locked) return false;
          invalidateGoogleTokenCache(cfg.id);
          continue;
        }
        await response.body?.cancel().catch(() => undefined);
        return response.ok || response.status === 404;
      } finally {
        cleanup();
      }
    } catch {
      return false;
    }
  }
  return false;
}

function readProviderFilesStats(): VideoProviderFilesStats {
  try {
    const now = Date.now();
    const r = getDb()
      .prepare(
        `SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END), 0) AS active
         FROM video_provider_files`,
      )
      .get(now) as { total: number; active: number };
    const total = Number(r.total) || 0;
    const active = Number(r.active) || 0;
    return { total, active, expired: Math.max(0, total - active) };
  } catch {
    return { total: 0, active: 0, expired: 0 };
  }
}

async function runEnsureGeminiFileUri(
  args: EnsureGeminiFileUriArgs,
  innerSignal: AbortSignal,
): Promise<UploadedGeminiFile> {
  const { cfg, blobHash, blobPath, mime } = args;
  if (String(mime ?? '').toLowerCase() === 'image/gif') {
    throw new ProviderError('VIDEO_UPLOAD_FAILED', 'image/gif 不允许通过 Files API 上传', { retryable: false });
  }
  const timeoutMs = Math.max(1000, Math.floor(args.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS));
  const deadline = Date.now() + timeoutMs;
  const remainingMs = (): number => {
    const rem = deadline - Date.now();
    if (rem <= 0) {
      throw new ProviderError('TIMEOUT', 'Gemini 视频上传或处理超时', { retryable: true });
    }
    return rem;
  };

  if (innerSignal.aborted) {
    throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
  }

  // 步 A：单飞内查 46h 有效窗；过期或落入 2h 缓冲窗口先删旧行再上传
  const db = getDb();
  const cachedRow = db
    .prepare(
      'SELECT blob_hash, provider_id, file_uri, file_name, mime, bytes, state, uploaded_at, expires_at FROM video_provider_files WHERE blob_hash = ? AND provider_id = ?',
    )
    .get(blobHash, cfg.id) as ProviderFileRow | undefined;

  if (cachedRow) {
    if (cachedRow.state === 'ACTIVE' && cachedRow.expires_at - SAFETY_BUFFER_MS > Date.now()) {
      return {
        fileUri: cachedRow.file_uri,
        fileName: cachedRow.file_name,
        mime: cachedRow.mime,
        bytes: Number(cachedRow.bytes) || 0,
        expiresAt: Number(cachedRow.expires_at),
        cached: true,
      };
    }
    db.prepare('DELETE FROM video_provider_files WHERE blob_hash = ? AND provider_id = ?').run(blobHash, cfg.id);
  }

  let bytes = args.bytes;
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    try {
      bytes = fs.statSync(blobPath).size;
    } catch {
      throw new ProviderError('VIDEO_UPLOAD_FAILED', '读取本地视频文件失败', { retryable: false });
    }
  }

  const apiBase = normalizeGeminiApiBase(cfg.baseUrl);
  const uploadBase = resolveGeminiUploadBase(apiBase);
  const safeDisplayName = (args.displayName || `video-${blobHash.slice(0, 12)}`).slice(0, 128);
  let secrets: string[] = cfg.apiKey ? [cfg.apiKey] : [];

  // 步 B：Resumable Start
  let uploadUrl = '';
  let resolvedForUpload: GeminiResolvedHeaders | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const resolved = await resolveHeadersOrThrow(cfg, { signal: innerSignal, forceRefresh: attempt > 0 }, secrets);
    secrets = resolved.secrets;
    resolvedForUpload = resolved;
    const startHeaders: Record<string, string> = {
      ...resolved.headers,
      'Content-Type': 'application/json',
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes),
      'X-Goog-Upload-Header-Content-Type': mime,
    };

    let fetchRes: Awaited<ReturnType<typeof outboundFetchWithCleanup>>;
    try {
      fetchRes = await outboundFetchWithCleanup(
        uploadBase,
        {
          method: 'POST',
          headers: startHeaders,
          body: JSON.stringify({ file: { display_name: safeDisplayName } }),
          signal: innerSignal,
        },
        {
          purpose: 'video_upload',
          providerId: cfg.id,
          providerKind: 'gemini',
          timeoutMs: remainingMs(),
          redactSecrets: secrets,
        },
      );
    } catch (e) {
      mapOutboundError(e, innerSignal, secrets, 'Gemini Files API 启动上传失败');
    }

    const { response, cleanup } = fetchRes;
    try {
      if (response.status === 401 && resolved.isOAuth && attempt === 0) {
        await response.body?.cancel().catch(() => undefined);
        if (keyring.locked) throw new VaultLockedError();
        invalidateGoogleTokenCache(cfg.id);
        continue;
      }
      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new ProviderError(httpErrorCode(response.status), `Gemini Files API 启动上传返回 ${response.status}`, {
          status: response.status,
          detail: sanitizeErrorText(errText.slice(0, 600), secrets),
        });
      }
      const rawUrl = response.headers.get('x-goog-upload-url') ?? '';
      await response.body?.cancel().catch(() => undefined);
      if (!rawUrl) {
        throw new ProviderError('VIDEO_UPLOAD_FAILED', 'Gemini Files API 未返回 x-goog-upload-url');
      }
      uploadUrl = validateUploadUrl(rawUrl, uploadBase);
      break;
    } finally {
      cleanup();
    }
  }

  // 步 C：Upload Finalize（流式发送，不整块读入大 Buffer）
  if (innerSignal.aborted) {
    throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
  }

  const rs = fs.createReadStream(blobPath);
  rs.on('error', () => {
    /* 由外层 fetch 拒绝捕获，防止未监听 error 崩溃进程 */
  });
  const onAbortStream = () => {
    if (!rs.destroyed) rs.destroy();
  };
  innerSignal.addEventListener('abort', onAbortStream, { once: true });

  let fileInfo: { name: string; uri: string; state: string; expirationTime?: string };
  try {
    const uploadHeaders: Record<string, string> = {
      ...(resolvedForUpload?.headers ?? {}),
      'Content-Type': mime,
      'Content-Length': String(bytes),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    };

    const webStream = Readable.toWeb(rs) as unknown as UndiciRequestInit['body'];
    let fetchRes: Awaited<ReturnType<typeof outboundFetchWithCleanup>>;
    try {
      fetchRes = await outboundFetchWithCleanup(
        uploadUrl,
        {
          method: 'POST',
          headers: uploadHeaders,
          body: webStream,
          duplex: 'half',
          signal: innerSignal,
        },
        {
          purpose: 'video_upload',
          providerId: cfg.id,
          providerKind: 'gemini',
          timeoutMs: remainingMs(),
          redactSecrets: secrets,
        },
      );
    } catch (e) {
      mapOutboundError(e, innerSignal, secrets, 'Gemini Files API 流式上传失败');
    }

    const { response, cleanup } = fetchRes;
    try {
      const rawText = await response.text().catch(() => '');
      if (!response.ok) {
        throw new ProviderError(httpErrorCode(response.status), `Gemini Files API 上传返回 ${response.status}`, {
          status: response.status,
          detail: sanitizeErrorText(rawText.slice(0, 600), secrets),
        });
      }
      let parsed: GeminiFilePayload | undefined;
      try {
        parsed = rawText ? (JSON.parse(rawText) as GeminiFilePayload) : undefined;
      } catch {
        throw new ProviderError('VIDEO_UPLOAD_FAILED', 'Gemini Files API 上传响应 JSON 无效');
      }
      fileInfo = extractFileFields(parsed);
    } finally {
      cleanup();
    }
  } finally {
    innerSignal.removeEventListener('abort', onAbortStream);
    if (!rs.destroyed) rs.destroy();
  }

  // 步 D：Poll ACTIVE（1000 → 2000 → 4000 → 5000ms 退避轮询）
  let state = fileInfo.state || (fileInfo.uri ? 'ACTIVE' : '');
  let pollStep = 0;

  while (state === 'PROCESSING') {
    const rem = remainingMs();
    const delay = POLL_BACKOFF_MS[Math.min(pollStep, POLL_BACKOFF_MS.length - 1)]!;
    pollStep += 1;
    await sleepWithSignal(Math.min(delay, rem), innerSignal);

    if (!fileInfo.name) {
      throw new ProviderError('VIDEO_FILE_PROCESSING_FAILED', 'Gemini Files API 缺少文件句柄名称，无法轮询状态', {
        retryable: false,
      });
    }

    const pollUrl = `${apiBase.replace(/\/+$/, '')}/${fileInfo.name}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resolved = await resolveHeadersOrThrow(cfg, { signal: innerSignal, forceRefresh: attempt > 0 }, secrets);
      secrets = resolved.secrets;
      const pollHeaders: Record<string, string> = { ...resolved.headers };
      delete pollHeaders['Content-Type'];

      let res: Awaited<ReturnType<typeof outboundJson<GeminiFilePayload>>>;
      try {
        res = await outboundJson<GeminiFilePayload>(
          pollUrl,
          {
            method: 'GET',
            headers: pollHeaders,
            signal: innerSignal,
          },
          {
            purpose: 'video_upload',
            providerId: cfg.id,
            providerKind: 'gemini',
            timeoutMs: remainingMs(),
            redactSecrets: secrets,
          },
        );
      } catch (e) {
        mapOutboundError(e, innerSignal, secrets, 'Gemini Files API 轮询状态失败');
      }

      if (res.status === 401 && resolved.isOAuth && attempt === 0) {
        if (keyring.locked) throw new VaultLockedError();
        invalidateGoogleTokenCache(cfg.id);
        continue;
      }
      if (!res.ok) {
        throw new ProviderError(httpErrorCode(res.status), `Gemini Files API 轮询返回 ${res.status}`, {
          status: res.status,
          detail: sanitizeErrorText(res.text.slice(0, 600), secrets),
        });
      }
      const next = extractFileFields(res.json);
      if (next.name) fileInfo.name = next.name;
      if (next.uri) fileInfo.uri = next.uri;
      if (next.expirationTime) fileInfo.expirationTime = next.expirationTime;
      state = next.state || state;
      break;
    }
  }

  if (innerSignal.aborted) {
    throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
  }

  if (state === 'FAILED') {
    if (fileInfo.name) {
      const cleanupTimeout = Math.min(10_000, Math.max(2_000, deadline - Date.now()));
      await deleteRemoteGeminiFile(cfg, apiBase, fileInfo.name, undefined, cleanupTimeout).catch(() => false);
    }
    throw new ProviderError('VIDEO_FILE_PROCESSING_FAILED', 'Gemini 视频文件处理失败', { retryable: false });
  }

  if (state !== 'ACTIVE' || !fileInfo.uri) {
    throw new ProviderError(
      'VIDEO_FILE_PROCESSING_FAILED',
      `Gemini 视频文件状态异常：${state || 'unknown'}`,
      { retryable: false },
    );
  }

  const now = Date.now();
  const parsedExp = fileInfo.expirationTime ? Date.parse(fileInfo.expirationTime) : NaN;
  const expiresAt =
    Number.isFinite(parsedExp) && parsedExp > now
      ? Math.min(now + TTL_48H_MS, parsedExp)
      : now + TTL_48H_MS;

  db.prepare(
    `INSERT INTO video_provider_files (blob_hash, provider_id, file_uri, file_name, mime, bytes, state, uploaded_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
     ON CONFLICT(blob_hash, provider_id) DO UPDATE SET
       file_uri = excluded.file_uri,
       file_name = excluded.file_name,
       mime = excluded.mime,
       bytes = excluded.bytes,
       state = excluded.state,
       uploaded_at = excluded.uploaded_at,
       expires_at = excluded.expires_at`,
  ).run(blobHash, cfg.id, fileInfo.uri, fileInfo.name || fileInfo.uri, mime, bytes, now, expiresAt);

  return {
    fileUri: fileInfo.uri,
    fileName: fileInfo.name || fileInfo.uri,
    mime,
    bytes,
    expiresAt,
    cached: false,
  };
}

export async function ensureGeminiFileUri(args: EnsureGeminiFileUriArgs): Promise<UploadedGeminiFile> {
  if (args.signal?.aborted) {
    throw new ProviderError('ABORTED', '视频上传已中止', { retryable: false });
  }
  if (!geminiSupportsFilesApi(args.cfg.baseUrl)) {
    throw new ProviderError(
      'FILES_API_UNSUPPORTED',
      'Vertex AI 端点不支持 Gemini Files API，请增大内联阈值或使用关键帧',
      { retryable: false },
    );
  }

  const key = `${args.cfg.id}:${args.blobHash}`;
  const existing = inFlightUploads.get(key);
  if (existing) {
    const meta = inFlightMeta.get(existing);
    if (meta) meta.activeCallers += 1;
    return raceWithSignal(existing, args.signal, meta);
  }

  const controller = new AbortController();
  const meta: InFlightMeta = { controller, activeCallers: 1 };
  const p = runEnsureGeminiFileUri(args, controller.signal);
  inFlightUploads.set(key, p);
  inFlightMeta.set(p, meta);

  // 防止调用方提前竞速中止或单飞失败后，finally 派生 Promise 触发 unhandledRejection
  p.finally(() => {
    if (inFlightUploads.get(key) === p) {
      inFlightUploads.delete(key);
    }
  }).catch(() => undefined);

  return raceWithSignal(p, args.signal, meta);
}

export function invalidateGeminiFileUri(providerId: string, blobHash: string): void {
  try {
    getDb()
      .prepare('DELETE FROM video_provider_files WHERE blob_hash = ? AND provider_id = ?')
      .run(blobHash, providerId);
  } catch {
    /* ignore */
  }
}

export async function pruneExpiredProviderFiles(opts?: {
  all?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{
  pruned: number;
  remoteDeleted: number;
  remoteFailed: number;
  providerFiles: VideoProviderFilesStats;
}> {
  const all = opts?.all === true;
  const now = Date.now();
  const timeoutMs = Math.max(2_000, Math.floor(opts?.timeoutMs ?? 15_000));
  const db = getDb();

  if (!all) {
    const r = db.prepare('DELETE FROM video_provider_files WHERE expires_at <= ?').run(now);
    return {
      pruned: Number(r.changes),
      remoteDeleted: 0,
      remoteFailed: 0,
      providerFiles: readProviderFilesStats(),
    };
  }

  const rows = db
    .prepare('SELECT blob_hash, provider_id, file_name, expires_at FROM video_provider_files')
    .all() as Pick<ProviderFileRow, 'blob_hash' | 'provider_id' | 'file_name' | 'expires_at'>[];

  let remoteDeleted = 0;
  let remoteFailed = 0;

  for (const row of rows) {
    if (Number(row.expires_at) <= now) continue;
    try {
      const cfg = providerConfig(row.provider_id);
      if (cfg.kind !== 'gemini') continue;
      const apiBase = normalizeGeminiApiBase(cfg.baseUrl);
      const ok = await deleteRemoteGeminiFile(cfg, apiBase, row.file_name, opts?.signal, timeoutMs);
      if (ok) remoteDeleted += 1;
      else remoteFailed += 1;
    } catch {
      remoteFailed += 1;
    }
  }

  const r = db.prepare('DELETE FROM video_provider_files').run();
  return {
    pruned: Number(r.changes),
    remoteDeleted,
    remoteFailed,
    providerFiles: readProviderFilesStats(),
  };
}
