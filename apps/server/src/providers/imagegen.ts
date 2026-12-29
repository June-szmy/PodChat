// 生图协议适配层（v1.20.0：Mock + OpenAI Images + Gemini 双协议 + 外链 SSRF/OOM/魔数护栏）
//
// Created by Zhili
// Executive Produced by June
import {
  OutboundError,
  RING_PUBLIC,
  outboundFetchWithCleanup,
  outboundJson,
  sanitizeErrorText,
} from '../core/outbound.js';
import { keyring } from '../crypto/envelope.js';
import { MAX_IMAGE_BYTES, sniffImageMime } from '../media/upload.js';
import { VaultLockedError } from './config.js';
import {
  normalizeGeminiApiBase,
  resolveGeminiHeaders,
  stripGeminiModelPrefix,
  type GeminiResolvedHeaders,
} from './gemini.js';
import { invalidateGoogleTokenCache } from './google-auth.js';
import { ProviderError, type ProviderConfig } from './types.js';

export type ImageGenProtocolSetting = 'auto' | 'openai' | 'gemini_generate' | 'gemini_imagen';
export type ResolvedImageProtocol = 'mock' | 'openai' | 'gemini_generate' | 'gemini_imagen';

export interface ImageGenRequest {
  model: string;
  prompt: string;
  protocol: ResolvedImageProtocol;
  size?: string;
  aspectRatio?: string;
  quality?: string;
}

export interface ImageGenOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  chatId?: string;
}

export interface ImageGenResult {
  data: Buffer;
  mime: string;
  ext: string;
  revisedPrompt?: string;
  usage?: { tokensIn?: number; tokensOut?: number };
  protocol: ResolvedImageProtocol;
}

export class ImageGenError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(code: string, message: string, opts: { retryable?: boolean; status?: number } = {}) {
    super(message);
    this.name = 'ImageGenError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
    if (opts.status !== undefined) this.status = opts.status;
  }
}

/** 合法 1×1 透明 PNG，用于 Mock 快路径与自动化验收 */
export const MINIMAL_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export interface MockImageScript {
  delayMs?: number;
  barrier?: Promise<void>;
  data?: Buffer;
  mime?: string;
  ext?: string;
  revisedPrompt?: string;
  error?: { code: string; message: string; retryable?: boolean };
}

const mockImageQueue: MockImageScript[] = [];
export const mockImageCalls: {
  at: number;
  model: string;
  prompt: string;
  size?: string;
  aspectRatio?: string;
  quality?: string;
}[] = [];

export function enqueueMockImageScript(script: MockImageScript): void {
  mockImageQueue.push(script);
}

export function clearMockImageScripts(): void {
  mockImageQueue.length = 0;
  mockImageCalls.length = 0;
}

/**
 * 推导实际生图协议。
 * - `auto`: mock → mock；gemini 且 stripGeminiModelPrefix 匹配 /^imagen-/i → gemini_imagen 否则 gemini_generate；openai → openai；其他抛 UNSUPPORTED_IMAGE_PROVIDER
 * - 显式指定协议时同样校验 provider.kind 兼容性
 */
export function resolveImageProtocol(
  provKind: string,
  modelId: string,
  protocol: ImageGenProtocolSetting = 'auto',
): ResolvedImageProtocol {
  const kind = String(provKind ?? '').trim().toLowerCase();
  if (kind === 'mock') return 'mock';
  if (protocol === 'auto') {
    if (kind === 'gemini') {
      return /^imagen-/i.test(stripGeminiModelPrefix(modelId)) ? 'gemini_imagen' : 'gemini_generate';
    }
    if (kind === 'openai') return 'openai';
    throw new ImageGenError('UNSUPPORTED_IMAGE_PROVIDER', `当前 provider 类型不支持生图：${provKind}`);
  }
  if (protocol === 'openai') {
    if (kind === 'openai') return 'openai';
    throw new ImageGenError('UNSUPPORTED_IMAGE_PROVIDER', `provider 类型 ${provKind} 不支持 openai 生图协议`);
  }
  if (protocol === 'gemini_generate' || protocol === 'gemini_imagen') {
    if (kind === 'gemini') return protocol;
    throw new ImageGenError('UNSUPPORTED_IMAGE_PROVIDER', `provider 类型 ${provKind} 不支持 ${protocol} 生图协议`);
  }
  throw new ImageGenError('UNSUPPORTED_IMAGE_PROVIDER', `不支持的生图协议：${String(protocol)}`);
}

/**
 * OpenAI Images URL 规范化：
 * 去尾斜杠，若以 /chat/completions 结尾则剥离；
 * 若匹配 /\/v\d+(\.\d+)?$/ 拼 /images/generations，否则拼 /v1/images/generations。
 */
export function buildOpenAiImagesUrl(baseUrl: string): string {
  let base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) {
    base = base.replace(/\/chat\/completions$/i, '');
  }
  if (/\/v\d+(\.\d+)?$/i.test(base)) return `${base}/images/generations`;
  return `${base}/v1/images/generations`;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ImageGenError('ABORTED', '生图请求已中止'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ImageGenError('ABORTED', '生图请求已中止'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitBarrierWithSignal(barrier: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return barrier;
  if (signal.aborted) return Promise.reject(new ImageGenError('ABORTED', '生图请求已中止'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new ImageGenError('ABORTED', '生图请求已中止'));
    signal.addEventListener('abort', onAbort, { once: true });
    barrier.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function generateMockImage(req: ImageGenRequest, opts: ImageGenOptions): Promise<ImageGenResult> {
  const script = mockImageQueue.shift() ?? {};
  mockImageCalls.push({
    at: Date.now(),
    model: req.model,
    prompt: req.prompt,
    size: req.size,
    aspectRatio: req.aspectRatio,
    quality: req.quality,
  });

  if (opts.signal?.aborted) {
    throw new ImageGenError('ABORTED', '生图请求已中止');
  }
  if (script.barrier) {
    await awaitBarrierWithSignal(script.barrier, opts.signal);
  }
  if (script.delayMs && script.delayMs > 0) {
    await sleepWithSignal(script.delayMs, opts.signal);
  }
  if (opts.signal?.aborted) {
    throw new ImageGenError('ABORTED', '生图请求已中止');
  }
  if (script.error) {
    throw new ImageGenError(script.error.code, script.error.message, { retryable: script.error.retryable });
  }
  const data = script.data ?? MINIMAL_PNG_1X1;
  if (data.length > MAX_IMAGE_BYTES) {
    throw new ImageGenError('IMAGE_TOO_LARGE', `图片超过大小上限（${MAX_IMAGE_BYTES} 字节）`);
  }
  const sniffed = sniffImageMime(data);
  if (!sniffed) {
    throw new ImageGenError('INVALID_IMAGE_MIME', '返回的图片内容不是受支持的位图格式');
  }
  return {
    data,
    mime: script.mime ?? sniffed.mime,
    ext: script.ext ?? sniffed.ext,
    revisedPrompt: script.revisedPrompt,
    protocol: 'mock',
  };
}

function openAiHeaders(cfg: ProviderConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) h.Authorization = `Bearer ${cfg.apiKey}`;
  const extraHeaders = cfg.extra?.headers as Record<string, string> | undefined;
  if (extraHeaders && typeof extraHeaders === 'object') Object.assign(h, extraHeaders);
  return h;
}

async function downloadExternalImage(
  imageUrl: string,
  cfg: ProviderConfig,
  opts: ImageGenOptions,
  secrets: string[],
): Promise<{ data: Buffer; mime: string; ext: string }> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  let fetched;
  try {
    fetched = await outboundFetchWithCleanup(
      imageUrl,
      { method: 'GET', signal: opts.signal },
      {
        purpose: 'image_gen',
        providerId: cfg.id,
        providerKind: cfg.kind,
        chatId: opts.chatId,
        timeoutMs,
        minRing: RING_PUBLIC,
        redactSecrets: secrets,
      },
    );
  } catch (e) {
    if (e instanceof OutboundError) {
      throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), { retryable: e.retryable });
    }
    throw new ImageGenError('NETWORK_ERROR', sanitizeErrorText((e as Error)?.message ?? String(e), secrets));
  }

  const { response, cleanup } = fetched;
  try {
    if (!response.ok) {
      throw new ImageGenError('UPSTREAM_ERROR', `拉取外链图片失败（HTTP ${response.status}）`, { status: response.status });
    }
    if (!response.body) {
      throw new ImageGenError('INVALID_IMAGE_MIME', '外链图片响应体为空');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new ImageGenError('IMAGE_TOO_LARGE', `外链图片超过 ${MAX_IMAGE_BYTES} 字节上限，已中止下载`);
        }
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }

    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      throw new ImageGenError('INVALID_IMAGE_MIME', '外链返回内容不是受支持的位图格式（已拒收 SVG/HTML 等非位图内容）');
    }
    return { data: buf, mime: sniffed.mime, ext: sniffed.ext };
  } catch (e) {
    if (e instanceof ImageGenError) throw e;
    if (e instanceof OutboundError) {
      throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), { retryable: e.retryable });
    }
    throw new ImageGenError('NETWORK_ERROR', sanitizeErrorText((e as Error)?.message ?? String(e), secrets));
  } finally {
    cleanup();
  }
}

interface OpenAiImageResponse {
  data?: { b64_json?: string; url?: string; revised_prompt?: string }[];
  error?: { message?: string };
}

async function generateOpenAiImage(
  req: ImageGenRequest,
  cfg: ProviderConfig,
  opts: ImageGenOptions,
): Promise<ImageGenResult> {
  const endpoint = buildOpenAiImagesUrl(cfg.baseUrl);
  const secrets = cfg.apiKey ? [cfg.apiKey] : [];
  const timeoutMs = opts.timeoutMs ?? 90_000;

  const baseBody: Record<string, unknown> = {
    model: req.model,
    prompt: req.prompt,
    n: 1,
    size: req.size || '1024x1024',
    ...(req.quality && req.quality !== 'auto' ? { quality: req.quality } : {}),
  };

  const sendReq = async (body: Record<string, unknown>) => {
    try {
      return await outboundJson<OpenAiImageResponse>(
        endpoint,
        {
          method: 'POST',
          headers: openAiHeaders(cfg),
          body: JSON.stringify(body),
          signal: opts.signal,
        },
        {
          purpose: 'image_gen',
          providerId: cfg.id,
          providerKind: cfg.kind,
          chatId: opts.chatId,
          timeoutMs,
          redactSecrets: secrets,
        },
      );
    } catch (e) {
      if (e instanceof OutboundError) {
        throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), { retryable: e.retryable });
      }
      throw new ImageGenError('NETWORK_ERROR', sanitizeErrorText((e as Error)?.message ?? String(e), secrets));
    }
  };

  let res = await sendReq({ ...baseBody, response_format: 'b64_json' });
  if (!res.ok && res.status === 400 && /response_format/i.test(res.text)) {
    res = await sendReq(baseBody);
  }
  if (!res.ok) {
    const errDetail = res.json?.error?.message || res.text || `HTTP ${res.status}`;
    throw new ImageGenError(
      'UPSTREAM_ERROR',
      sanitizeErrorText(`生图接口返回 ${res.status}：${String(errDetail).slice(0, 300)}`, secrets),
      { status: res.status, retryable: res.status >= 500 || res.status === 429 },
    );
  }

  const item = res.json?.data?.[0];
  if (!item) {
    throw new ImageGenError('UPSTREAM_ERROR', '生图接口未返回图片数据');
  }

  if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
    const buf = Buffer.from(item.b64_json, 'base64');
    if (buf.length > MAX_IMAGE_BYTES) {
      throw new ImageGenError('IMAGE_TOO_LARGE', `生成图片超过 ${MAX_IMAGE_BYTES} 字节上限`);
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      throw new ImageGenError('INVALID_IMAGE_MIME', '生成图片不是受支持的位图格式');
    }
    return {
      data: buf,
      mime: sniffed.mime,
      ext: sniffed.ext,
      revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
      protocol: 'openai',
    };
  }

  if (typeof item.url === 'string' && item.url.trim()) {
    const downloaded = await downloadExternalImage(item.url.trim(), cfg, opts, secrets);
    return {
      data: downloaded.data,
      mime: downloaded.mime,
      ext: downloaded.ext,
      revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
      protocol: 'openai',
    };
  }

  throw new ImageGenError('UPSTREAM_ERROR', '生图接口既未返回 b64_json 也未返回 url');
}

interface GeminiInlineData {
  mimeType?: string;
  mime_type?: string;
  data?: string;
}

interface GeminiGeneratePart {
  text?: string;
  thought?: boolean;
  inlineData?: GeminiInlineData;
  inline_data?: GeminiInlineData;
}

interface GeminiGenerateImageResponse {
  candidates?: {
    content?: { parts?: GeminiGeneratePart[] };
    finishReason?: string;
    finishMessage?: string;
  }[];
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: { message?: string };
}

interface GeminiImagenResponse {
  predictions?: {
    bytesBase64Encoded?: string;
    bytesBase64?: string;
    mimeType?: string;
    prompt?: string;
    raiFilteredReason?: string;
  }[];
  error?: { message?: string };
}

async function sendGeminiImageRequest<T extends { error?: { message?: string } }>(
  endpoint: string,
  body: Record<string, unknown>,
  cfg: ProviderConfig,
  opts: ImageGenOptions,
): Promise<{ res: Awaited<ReturnType<typeof outboundJson<T>>>; secrets: string[] }> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const secretSet = new Set<string>(cfg.apiKey ? [cfg.apiKey] : []);
  const collectSecrets = (): string[] => [...secretSet];

  for (let attempt = 0; attempt < 2; attempt++) {
    let resolved: GeminiResolvedHeaders;
    try {
      resolved = await resolveGeminiHeaders(cfg, { forceRefresh: attempt > 0, signal: opts.signal });
    } catch (e) {
      const secrets = collectSecrets();
      if (e instanceof VaultLockedError) throw e;
      if (e instanceof ProviderError) {
        throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), {
          retryable: e.retryable,
          status: e.status,
        });
      }
      const err = e as Error & { name?: string };
      if (err.name === 'AbortError' || opts.signal?.aborted) {
        throw new ImageGenError('ABORTED', '生图请求已中止');
      }
      throw new ImageGenError('BAD_KEY', `获取 OAuth2 令牌失败：${sanitizeErrorText(err.message ?? String(e), secrets)}`);
    }

    for (const s of resolved.secrets) {
      if (s) secretSet.add(s);
    }
    const secrets = collectSecrets();

    let res: Awaited<ReturnType<typeof outboundJson<T>>>;
    try {
      res = await outboundJson<T>(
        endpoint,
        {
          method: 'POST',
          headers: resolved.headers,
          body: JSON.stringify(body),
          signal: opts.signal,
        },
        {
          purpose: 'image_gen',
          providerId: cfg.id,
          providerKind: cfg.kind,
          chatId: opts.chatId,
          timeoutMs,
          redactSecrets: secrets,
        },
      );
    } catch (e) {
      if (e instanceof OutboundError) {
        throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), { retryable: e.retryable });
      }
      const err = e as Error & { name?: string };
      if (err.name === 'AbortError' || opts.signal?.aborted) {
        throw new ImageGenError('ABORTED', '生图请求已中止');
      }
      throw new ImageGenError('NETWORK_ERROR', sanitizeErrorText(err.message ?? String(e), secrets));
    }

    if (res.status === 401 && resolved.isOAuth && attempt === 0) {
      if (keyring.locked) throw new VaultLockedError();
      invalidateGoogleTokenCache(cfg.id);
      continue;
    }

    if (!res.ok) {
      const errDetail = res.json?.error?.message || res.text || `HTTP ${res.status}`;
      throw new ImageGenError(
        res.status === 401 ? 'BAD_KEY' : 'UPSTREAM_ERROR',
        sanitizeErrorText(`生图接口返回 ${res.status}：${String(errDetail).slice(0, 300)}`, secrets),
        { status: res.status, retryable: res.status >= 500 || res.status === 429 },
      );
    }

    return { res, secrets };
  }

  throw new ImageGenError('UPSTREAM_ERROR', '生图请求重试次数已耗尽');
}

function resolveGeminiBase(cfg: ProviderConfig): string {
  const secrets = cfg.apiKey ? [cfg.apiKey] : [];
  try {
    return normalizeGeminiApiBase(cfg.baseUrl);
  } catch (e) {
    if (e instanceof ProviderError) {
      throw new ImageGenError(e.code, sanitizeErrorText(e.message, secrets), {
        retryable: e.retryable,
        status: e.status,
      });
    }
    throw new ImageGenError('CONFIG', sanitizeErrorText((e as Error)?.message ?? String(e), secrets));
  }
}

async function generateGeminiNativeImage(
  req: ImageGenRequest,
  cfg: ProviderConfig,
  opts: ImageGenOptions,
): Promise<ImageGenResult> {
  const apiBase = resolveGeminiBase(cfg);
  const bareModel = stripGeminiModelPrefix(req.model);
  const endpoint = `${apiBase}/models/${encodeURIComponent(bareModel)}:generateContent`;

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(req.aspectRatio ? { imageConfig: { aspectRatio: req.aspectRatio } } : {}),
    },
  };

  const { res, secrets } = await sendGeminiImageRequest<GeminiGenerateImageResponse>(endpoint, body, cfg, opts);
  const candidate = res.json?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];

  let imageB64 = '';
  const textParts: string[] = [];
  for (const part of parts) {
    const inline = part.inlineData ?? part.inline_data;
    if (!imageB64 && inline && typeof inline.data === 'string' && inline.data.trim()) {
      imageB64 = inline.data.trim();
    }
    if (!part.thought && typeof part.text === 'string' && part.text.trim()) {
      textParts.push(part.text.trim());
    }
  }

  if (!imageB64) {
    const blockReason = res.json?.promptFeedback?.blockReason;
    const blockMsg = res.json?.promptFeedback?.blockReasonMessage;
    const finishReason = candidate?.finishReason;
    const finishMsg = candidate?.finishMessage;
    if (blockReason || (finishReason && finishReason !== 'STOP')) {
      const reason = blockReason || finishReason;
      const detail = blockMsg || finishMsg;
      throw new ImageGenError(
        'SAFETY_BLOCKED',
        sanitizeErrorText(`生图被安全过滤拦截（${reason}${detail ? `：${detail}` : ''}），请调整描述后重试`, secrets),
        { retryable: false },
      );
    }
    const hint = textParts.length > 0 ? `（模型返回文本：${textParts.join(' ').slice(0, 160)}）` : '';
    throw new ImageGenError('NO_IMAGE_RETURNED', sanitizeErrorText(`Gemini 未返回图片数据${hint}`, secrets));
  }

  const buf = Buffer.from(imageB64, 'base64');
  if (buf.length === 0) {
    throw new ImageGenError('INVALID_IMAGE_MIME', '生成图片数据为空');
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new ImageGenError('IMAGE_TOO_LARGE', `生成图片超过 ${MAX_IMAGE_BYTES} 字节上限`);
  }
  const sniffed = sniffImageMime(buf);
  if (!sniffed) {
    throw new ImageGenError('INVALID_IMAGE_MIME', '生成图片不是受支持的位图格式');
  }

  const revisedPrompt = textParts.length > 0 ? textParts.join('\n') : undefined;
  const u = res.json?.usageMetadata;
  const usage =
    u && (typeof u.promptTokenCount === 'number' || typeof u.candidatesTokenCount === 'number')
      ? {
          ...(typeof u.promptTokenCount === 'number' ? { tokensIn: u.promptTokenCount } : {}),
          ...(typeof u.candidatesTokenCount === 'number' ? { tokensOut: u.candidatesTokenCount } : {}),
        }
      : undefined;

  return {
    data: buf,
    mime: sniffed.mime,
    ext: sniffed.ext,
    ...(revisedPrompt ? { revisedPrompt } : {}),
    ...(usage ? { usage } : {}),
    protocol: 'gemini_generate',
  };
}

async function generateGeminiImagenImage(
  req: ImageGenRequest,
  cfg: ProviderConfig,
  opts: ImageGenOptions,
): Promise<ImageGenResult> {
  const apiBase = resolveGeminiBase(cfg);
  const bareModel = stripGeminiModelPrefix(req.model);
  const endpoint = `${apiBase}/models/${encodeURIComponent(bareModel)}:predict`;

  const body: Record<string, unknown> = {
    instances: [{ prompt: req.prompt }],
    parameters: {
      sampleCount: 1,
      ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
    },
  };

  const { res, secrets } = await sendGeminiImageRequest<GeminiImagenResponse>(endpoint, body, cfg, opts);
  const pred = res.json?.predictions?.[0];
  if (!pred) {
    throw new ImageGenError('NO_IMAGE_RETURNED', 'Imagen 接口未返回图片数据');
  }

  const b64 =
    typeof pred.bytesBase64Encoded === 'string' && pred.bytesBase64Encoded.trim()
      ? pred.bytesBase64Encoded.trim()
      : typeof pred.bytesBase64 === 'string' && pred.bytesBase64.trim()
        ? pred.bytesBase64.trim()
        : '';

  if (!b64) {
    if (pred.raiFilteredReason) {
      throw new ImageGenError(
        'SAFETY_BLOCKED',
        sanitizeErrorText(`Imagen 生图被安全过滤拦截（${pred.raiFilteredReason}），请调整描述后重试`, secrets),
        { retryable: false },
      );
    }
    throw new ImageGenError('NO_IMAGE_RETURNED', 'Imagen 接口未返回有效的 base64 图片数据');
  }

  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) {
    throw new ImageGenError('INVALID_IMAGE_MIME', '生成图片数据为空');
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new ImageGenError('IMAGE_TOO_LARGE', `生成图片超过 ${MAX_IMAGE_BYTES} 字节上限`);
  }
  const sniffed = sniffImageMime(buf);
  if (!sniffed) {
    throw new ImageGenError('INVALID_IMAGE_MIME', '生成图片不是受支持的位图格式');
  }

  return {
    data: buf,
    mime: sniffed.mime,
    ext: sniffed.ext,
    ...(typeof pred.prompt === 'string' && pred.prompt.trim() ? { revisedPrompt: pred.prompt.trim() } : {}),
    protocol: 'gemini_imagen',
  };
}

export async function generateImage(
  req: ImageGenRequest,
  cfg: ProviderConfig,
  opts: ImageGenOptions = {},
): Promise<ImageGenResult> {
  if (req.protocol === 'mock' || cfg.kind === 'mock') {
    return generateMockImage(req, opts);
  }
  if (req.protocol === 'openai') {
    return generateOpenAiImage(req, cfg, opts);
  }
  if (req.protocol === 'gemini_generate') {
    return generateGeminiNativeImage(req, cfg, opts);
  }
  if (req.protocol === 'gemini_imagen') {
    return generateGeminiImagenImage(req, cfg, opts);
  }
  throw new ImageGenError('UNSUPPORTED_IMAGE_PROVIDER', `未知生图协议：${String(req.protocol)}`);
}
