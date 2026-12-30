// Google Gemini 原生 GenerateContent REST API adapter（DESIGN-20261219-provider-adapters-draft.md §3.2）
//
// Created by Zhili
// Executive Produced by June
import { ProviderError, classifyStreamReadError, renderSystemText } from './types.js';
import type {
  Adapter,
  Capabilities,
  ContentPart,
  ProviderConfig,
  ProviderOpaqueBlock,
  StreamChunk,
  StreamDebug,
  StreamRequest,
  ToolSchema,
} from './types.js';
import {
  OutboundError,
  outboundFetch,
  outboundJson,
  retireOutboundProxyForResponse,
  sanitizeErrorText,
  type UndiciResponse,
} from '../core/outbound.js';
import { keyring } from '../crypto/envelope.js';
import { VaultLockedError } from './config.js';
import {
  getGoogleAuthContext,
  getGoogleAuthMode,
  invalidateGoogleTokenCache,
  isKnownGoogleAuthMode,
} from './google-auth.js';

export { invalidateGoogleTokenCache };

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const GEMINI_25_BUDGETS: Record<string, number> = {
  minimal: 0,
  low: 1024,
  medium: 4096,
  high: 16384,
  xhigh: 24576,
};

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'additionalProperties',
  '$comment',
]);

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function isVertexAiHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname;
    return /(^|\.)aiplatform\.googleapis\.com$/i.test(host);
  } catch {
    return false;
  }
}

export function isVertexPublisherBase(apiBase: string): boolean {
  return /\/publishers\/[^/]+$/i.test((apiBase || '').trim().replace(/\/+$/, ''));
}

export function geminiSupportsFilesApi(baseUrl: string): boolean {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return true;
  if (isVertexAiHost(trimmed) || isVertexPublisherBase(trimmed)) return false;
  if (/\/projects\/[^/]+\/locations\/[^/]+\/publishers\//i.test(trimmed)) return false;
  return true;
}

/**
 * 历史误配 fail-closed 防护（D9）：
 * 拒绝将 OpenAI 兼容路径（.../openai 或 .../endpoints/openapi）静默改写为原生 Gemini 端点。
 */
export function assertNotOpenAiCompatUrl(baseUrl: string): void {
  const trimmed = (baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/(?:openai|endpoints\/openapi)(?:\/chat\/completions)?$/i.test(trimmed)) {
    throw new ProviderError(
      'CONFIG',
      '检测到 Base URL 指向 OpenAI 兼容路径（/openai 或 /endpoints/openapi）。使用原生 Gemini 请改用 https://generativelanguage.googleapis.com/v1beta 或 Google Cloud Gemini 平台 .../publishers/google 路径，或将供应商类型改为 openai-compat。',
      { retryable: false },
    );
  }
}

export function normalizeGeminiApiBase(baseUrl: string): string {
  assertNotOpenAiCompatUrl(baseUrl);
  const trimmed = (baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
  // 已指向 Google Cloud Gemini 平台 / Vertex AI 的 .../publishers/<publisher> 路径，原样保留不追加 /v1beta
  if (isVertexPublisherBase(trimmed)) return trimmed;
  if (isVertexAiHost(trimmed)) {
    let pathname = '';
    try {
      pathname = new URL(trimmed).pathname.replace(/\/+$/, '');
    } catch {
      pathname = '';
    }
    if (!pathname) return `${trimmed}/v1/publishers/google`;
    if (/\/v1(?:beta\d*|alpha\d*)?$/i.test(pathname) || /\/locations\/[^/]+$/i.test(pathname)) {
      return `${trimmed}/publishers/google`;
    }
    return trimmed;
  }
  if (/\/v1(?:beta\d*|alpha\d*)?$/i.test(trimmed)) return trimmed;
  return `${trimmed}/v1beta`;
}

/**
 * 解析 Gemini / Vertex AI 拉取模型列表（models.list / publishers.models.list）的基址（by 知鱼）：
 * - Vertex AI Model Garden 列表接口不带 /projects/<project>/locations/<location> 前缀且仅在 v1beta1 上可用；
 * - 对话生成（streamGenerateContent）仍继续使用原 normalizeGeminiApiBase 路径，不受此函数影响。
 */
export function resolveGeminiListModelsBase(apiBase: string): string {
  const clean = (apiBase || '').trim().replace(/\/+$/, '');
  const projMatch =
    /^(https?:\/\/[^/]+)\/v1(?:beta\d*|alpha\d*)?\/projects\/[^/]+\/locations\/[^/]+(\/publishers\/[^/]+)$/i.exec(clean);
  if (projMatch) {
    return `${projMatch[1]}/v1beta1${projMatch[2]}`;
  }
  if (isVertexAiHost(clean)) {
    const expressMatch = /^(https?:\/\/[^/]+)\/v1(?:beta\d*|alpha\d*)?(\/publishers\/[^/]+)$/i.exec(clean);
    if (expressMatch) {
      return `${expressMatch[1]}/v1beta1${expressMatch[2]}`;
    }
  }
  return clean;
}

export function stripGeminiModelPrefix(model: string): string {
  const s = String(model ?? '').trim();
  const m = /(?:^|\/)models\/(.+)$/.exec(s);
  return m ? m[1]! : s;
}

export const GEMINI_MULTIMODAL_TOOL_FALLBACK_RESULT =
  '[系统降级] 当前模型或中转不支持在工具响应内回传图片/视频原件，本次未附带媒体，请勿臆测画面内容，仅基于已有文字描述作答或说明无法查看。';

export function supportsMultimodalFunctionResponse(bareModel: string): boolean {
  const clean = stripGeminiModelPrefix(bareModel);
  return !/^gemini-(?:1(?:\.\d+)?|2(?:\.\d+)?)(?:[-.]|$)/i.test(clean);
}

function extForMediaMime(mime: string): string {
  const lower = (mime || '').trim().toLowerCase();
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'jpg';
  if (lower === 'image/png') return 'png';
  if (lower === 'image/webp') return 'webp';
  if (lower === 'image/gif') return 'gif';
  if (lower === 'video/mp4') return 'mp4';
  if (lower === 'video/webm') return 'webm';
  if (lower === 'video/quicktime') return 'mov';
  const sub = lower.split('/')[1]?.replace(/[^a-z0-9]/g, '') ?? '';
  return sub || 'bin';
}

function extractMediaNameHint(prevText: string, mediaNote: string, resultText: string): string {
  const sources = [prevText, mediaNote, resultText];
  for (const s of sources) {
    if (!s) continue;
    const mOrig = /\[原图\s+(?:#[A-Za-z0-9_-]+\s+)?([^\]]+)\]/.exec(s);
    if (mOrig?.[1]?.trim()) return mOrig[1].trim();
    const mQuote = /「([^」]+)」/.exec(s);
    if (mQuote?.[1]?.trim()) return mQuote[1].trim();
    const mJson = /"name"\s*:\s*"([^"]+)"/.exec(s);
    if (mJson?.[1]?.trim()) return mJson[1].trim();
  }
  return '';
}

function buildMediaDisplayName(args: {
  mime: string;
  index: number;
  prevText: string;
  mediaNote: string;
  resultText: string;
  used: Set<string>;
  fallbackPrefix: string;
}): string {
  const ext = extForMediaMime(args.mime);
  const rawHint = extractMediaNameHint(args.prevText, args.mediaNote, args.resultText);
  const sanitized = rawHint
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const tsMatch = /(\d+(?:\.\d+)?s)/i.exec(args.prevText);
  const baseStem = sanitized || `${args.fallbackPrefix}_${args.index + 1}`;
  const dotIdx = baseStem.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx >= baseStem.length - 6;
  const stem = hasExt ? baseStem.slice(0, dotIdx) : baseStem;
  const finalExt = hasExt ? baseStem.slice(dotIdx + 1) : ext;
  let candidate = tsMatch ? `${stem}_${tsMatch[1]}.${ext}` : `${stem}.${finalExt}`;
  if (args.used.has(candidate)) {
    let seq = args.index + 1;
    do {
      candidate = tsMatch ? `${stem}_${tsMatch[1]}_${seq}.${ext}` : `${stem}_${seq}.${finalExt}`;
      seq += 1;
    } while (args.used.has(candidate));
  }
  args.used.add(candidate);
  return candidate;
}

/** 递归清洗工具 JSON Schema 中 Gemini 不支持的元键 */
export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object' };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(k) || v === undefined) continue;
    if (k === 'const') {
      if (out.enum === undefined && src.enum === undefined) {
        out.enum = [v];
      }
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        cleanedProps[pk] = sanitizeGeminiSchema(pv);
      }
      if (Object.keys(cleanedProps).length > 0) {
        out.properties = cleanedProps;
      }
      continue;
    }
    if (k === 'items' && v && typeof v === 'object' && !Array.isArray(v)) {
      out.items = sanitizeGeminiSchema(v);
      continue;
    }
    if ((k === 'anyOf' || k === 'oneOf') && Array.isArray(v)) {
      out[k] = v.map((item) => sanitizeGeminiSchema(item));
      continue;
    }
    out[k] = v;
  }
  return out;
}

function extractTextOnly(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

function convertContentParts(content: string | ContentPart[]): Record<string, unknown>[] {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : [];
  }
  const out: Record<string, unknown>[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) out.push({ text: part.text });
    } else if (part.type === 'image_url') {
      const url = part.image_url?.url ?? '';
      const m = /^data:([^;]+);base64,(.+)$/s.exec(url);
      if (m) {
        out.push({
          inlineData: {
            mimeType: m[1]!.trim(),
            data: m[2]!.trim(),
          },
        });
      } else {
        out.push({ text: '[图片]' });
      }
    } else if (part.type === 'video_inline') {
      out.push({
        inlineData: {
          mimeType: part.mime,
          data: part.data,
        },
      });
    } else if (part.type === 'video_file_uri') {
      out.push({
        fileData: {
          mimeType: part.mime,
          fileUri: part.fileUri,
        },
      });
    }
  }
  return out;
}

function normalizeTools(tools: ToolSchema[] | undefined): Record<string, unknown>[] | undefined {
  if (!tools?.length) return undefined;
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: sanitizeGeminiSchema(t.parameters),
      })),
    },
  ];
}

function buildThinkingConfig(bareModel: string, rawReasoning: string | undefined): Record<string, unknown> | undefined {
  const s = rawReasoning?.trim().toLowerCase();
  if (!s) return undefined;

  if (s === 'off' || s === 'none') {
    if (/gemini-2\.5-flash/i.test(bareModel)) {
      return { thinkingBudget: 0 };
    }
    if (/gemini-3.*flash/i.test(bareModel)) {
      return { thinkingLevel: 'MINIMAL' };
    }
    // Gemini 2.5 Pro / Gemini 4 等不支持关思考的模型省略 thinkingConfig，防 400
    return undefined;
  }

  if (/^\d+$/.test(s)) {
    return {
      includeThoughts: true,
      thinkingBudget: Math.max(0, Math.floor(Number(s))),
    };
  }

  if (s in GEMINI_25_BUDGETS) {
    if (/gemini-2\.5/i.test(bareModel)) {
      return {
        includeThoughts: true,
        thinkingBudget: GEMINI_25_BUDGETS[s],
      };
    }
    return {
      includeThoughts: true,
      thinkingLevel: s.toUpperCase(),
    };
  }

  return undefined;
}

export function buildGeminiBody(req: StreamRequest): Record<string, unknown> {
  const bareModel = stripGeminiModelPrefix(req.model);
  const systemTexts: string[] = [];
  const rawTurns: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [];
  const callIdToName = new Map<string, string>();
  const wireCallIds = new Set<string>();

  for (const m of req.messages) {
    if (m.role === 'system') {
      const t = renderSystemText(m);
      if (t.trim()) systemTexts.push(t);
      continue;
    }

    if (m.role === 'assistant') {
      // 全量独占原则（v3 硬约束）：本 adapter 的 providerBlocks 非空时 100% 独占重建，绝不与 content / toolCalls 混拼
      const matched = (m.providerBlocks ?? []).filter(
        (b): b is Extract<ProviderOpaqueBlock, { provider: 'gemini' }> => b.provider === 'gemini',
      );
      let parts: Record<string, unknown>[];
      if (matched.length > 0) {
        parts = matched.map((b) => cloneJson(b.part));
        for (const p of parts) {
          const fc = p.functionCall as { id?: string; name?: string } | undefined;
          if (fc && typeof fc.id === 'string' && fc.id && typeof fc.name === 'string' && fc.name) {
            callIdToName.set(fc.id, fc.name);
            wireCallIds.add(fc.id);
          }
        }
        if (m.toolCalls?.length) {
          for (const c of m.toolCalls) {
            if (c.id && c.name && !callIdToName.has(c.id)) {
              callIdToName.set(c.id, c.name);
            }
          }
        }
      } else {
        parts = convertContentParts(m.content);
        if (m.toolCalls?.length) {
          for (const c of m.toolCalls) {
            if (c.id && c.name) callIdToName.set(c.id, c.name);
            const hasWireId = Boolean(c.id && !/^gemini_call_\d+$/.test(c.id));
            if (hasWireId && c.id) wireCallIds.add(c.id);
            const sig = (c.extraContent as { google?: { thought_signature?: unknown } } | undefined)?.google?.thought_signature;
            const args = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? c.args : {};
            parts.push({
              functionCall: {
                ...(hasWireId ? { id: c.id } : {}),
                name: c.name,
                args,
              },
              ...(typeof sig === 'string' && sig ? { thoughtSignature: sig } : {}),
            });
          }
        }
      }
      if (parts.length > 0) {
        rawTurns.push({ role: 'model', parts });
      }
      continue;
    }

    if (m.role === 'tool') {
      const name = (m.toolCallId ? callIdToName.get(m.toolCallId) : undefined) ?? m.name ?? 'tool';
      const resultText = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const emitId = Boolean(m.toolCallId && wireCallIds.has(m.toolCallId));
      const mediaParts = Array.isArray(m.mediaParts) && m.mediaParts.length > 0 ? m.mediaParts : null;

      if (mediaParts) {
        const mediaTexts: string[] = [];
        for (const mp of mediaParts) {
          if (mp.type === 'text' && mp.text.trim()) {
            mediaTexts.push(mp.text.trim());
          }
        }
        const mediaNote = mediaTexts.join('\n');
        const hasMediaPayload = mediaParts.some(
          (mp) => mp.type === 'image_url' || mp.type === 'video_inline' || mp.type === 'video_file_uri',
        );
        const allowMediaParts =
          supportsMultimodalFunctionResponse(bareModel) && !req.disableGeminiFunctionResponseParts;

        if (allowMediaParts) {
          const fnParts: Record<string, unknown>[] = [];
          const usedNames = new Set<string>();
          let prevText = '';
          let mediaIdx = 0;
          for (const mp of mediaParts) {
            if (mp.type === 'text') {
              prevText = mp.text;
              continue;
            }
            if (mp.type === 'image_url') {
              const url = mp.image_url?.url ?? '';
              const match = /^data:([^;]+);base64,(.+)$/s.exec(url);
              if (match) {
                const mimeType = match[1]!.trim();
                const displayName = buildMediaDisplayName({
                  mime: mimeType,
                  index: mediaIdx,
                  prevText,
                  mediaNote,
                  resultText,
                  used: usedNames,
                  fallbackPrefix: 'image',
                });
                fnParts.push({
                  inlineData: {
                    mimeType,
                    data: match[2]!.trim(),
                    displayName,
                  },
                });
                mediaIdx += 1;
              }
            } else if (mp.type === 'video_inline') {
              const displayName = buildMediaDisplayName({
                mime: mp.mime,
                index: mediaIdx,
                prevText,
                mediaNote,
                resultText,
                used: usedNames,
                fallbackPrefix: 'video',
              });
              fnParts.push({
                inlineData: {
                  mimeType: mp.mime,
                  data: mp.data,
                  displayName,
                },
              });
              mediaIdx += 1;
            } else if (mp.type === 'video_file_uri') {
              const displayName = buildMediaDisplayName({
                mime: mp.mime,
                index: mediaIdx,
                prevText,
                mediaNote,
                resultText,
                used: usedNames,
                fallbackPrefix: 'video',
              });
              fnParts.push({
                fileData: {
                  mimeType: mp.mime,
                  fileUri: mp.fileUri,
                  displayName,
                },
              });
              mediaIdx += 1;
            }
          }
          const responseObj: Record<string, unknown> = { result: resultText };
          if (mediaNote) responseObj.mediaNote = mediaNote;
          rawTurns.push({
            role: 'user',
            parts: [
              {
                functionResponse: {
                  ...(emitId ? { id: m.toolCallId } : {}),
                  name,
                  response: responseObj,
                  ...(fnParts.length > 0 ? { parts: fnParts } : {}),
                },
              },
            ],
          });
        } else if (hasMediaPayload) {
          const responseObj: Record<string, unknown> = {
            result: GEMINI_MULTIMODAL_TOOL_FALLBACK_RESULT,
            mediaFallbackNote: mediaNote || resultText,
          };
          rawTurns.push({
            role: 'user',
            parts: [
              {
                functionResponse: {
                  ...(emitId ? { id: m.toolCallId } : {}),
                  name,
                  response: responseObj,
                },
              },
            ],
          });
        } else {
          const responseObj: Record<string, unknown> = { result: resultText };
          if (mediaNote) responseObj.mediaNote = mediaNote;
          rawTurns.push({
            role: 'user',
            parts: [
              {
                functionResponse: {
                  ...(emitId ? { id: m.toolCallId } : {}),
                  name,
                  response: responseObj,
                },
              },
            ],
          });
        }
        continue;
      }

      rawTurns.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              ...(emitId ? { id: m.toolCallId } : {}),
              name,
              response: { result: resultText },
            },
          },
        ],
      });
      continue;
    }

    // role === 'user'
    const parts = convertContentParts(m.content);
    if (parts.length > 0) {
      rawTurns.push({ role: 'user', parts });
    }
  }

  // 合并相邻同 role 消息，确保 contents 严格 user / model 交替
  const isNonThoughtTextPart = (p: Record<string, unknown>): boolean =>
    typeof p.text === 'string' && p.thought !== true;
  const isPlainTextPart = (p: Record<string, unknown>): boolean =>
    typeof p.text === 'string' &&
    p.thought !== true &&
    p.thoughtSignature === undefined &&
    Object.keys(p).every((k) => k === 'text');

  const hasFunctionResponse = (t: { parts: Record<string, unknown>[] }): boolean =>
    t.parts.some((p) => p.functionResponse !== undefined);
  const attachSystemNotice = (
    targetParts: Record<string, unknown>[],
    noticeTexts: string[],
    fromEnd: boolean,
  ): void => {
    const joined = noticeTexts.join('\n\n').trim();
    if (!joined) return;
    const start = fromEnd ? targetParts.length - 1 : 0;
    const step = fromEnd ? -1 : 1;
    for (let i = start; fromEnd ? i >= 0 : i < targetParts.length; i += step) {
      const fr = targetParts[i]?.functionResponse as { response?: Record<string, unknown> } | undefined;
      if (fr && typeof fr === 'object') {
        if (!fr.response || typeof fr.response !== 'object') fr.response = {};
        const existing = typeof fr.response.system_notice === 'string' ? fr.response.system_notice : '';
        fr.response.system_notice = existing ? `${existing}\n\n${joined}` : joined;
        return;
      }
    }
  };

  const merged: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[] = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      if (prev.role === 'user' && (hasFunctionResponse(prev) || hasFunctionResponse(turn))) {
        const prevHasFr = hasFunctionResponse(prev);
        const turnHasFr = hasFunctionResponse(turn);
        if (prevHasFr && turnHasFr) {
          prev.parts.push(...turn.parts);
        } else if (prevHasFr && !turnHasFr) {
          const texts = turn.parts
            .map((p) => (typeof p.text === 'string' ? p.text.trim() : ''))
            .filter(Boolean);
          attachSystemNotice(prev.parts, texts, true);
        } else {
          const texts = prev.parts
            .map((p) => (typeof p.text === 'string' ? p.text.trim() : ''))
            .filter(Boolean);
          const nextParts = [...turn.parts];
          attachSystemNotice(nextParts, texts, false);
          prev.parts = nextParts;
        }
        continue;
      }
      const prevLast = prev.parts[prev.parts.length - 1];
      const first = turn.parts[0];
      if (
        prevLast &&
        first &&
        isNonThoughtTextPart(prevLast) &&
        isPlainTextPart(first) &&
        (prevLast.text as string).length > 0 &&
        (first.text as string).length > 0 &&
        !(prevLast.text as string).endsWith('\n') &&
        !(first.text as string).startsWith('\n')
      ) {
        prev.parts.push({ text: '\n\n' + (first.text as string) }, ...turn.parts.slice(1));
      } else {
        prev.parts.push(...turn.parts);
      }
    } else {
      merged.push({ role: turn.role, parts: [...turn.parts] });
    }
  }

  const body: Record<string, unknown> = {
    contents: merged,
  };

  if (systemTexts.length > 0) {
    body.systemInstruction = {
      parts: [{ text: systemTexts.join('\n\n') }],
    };
  }

  const tools = normalizeTools(req.tools);
  if (tools) {
    body.tools = tools;
    if (req.toolChoice === 'none') {
      body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (req.params?.temperature !== undefined) generationConfig.temperature = req.params.temperature;
  if (req.params?.top_p !== undefined) generationConfig.topP = req.params.top_p;
  if (req.params?.max_tokens !== undefined) generationConfig.maxOutputTokens = req.params.max_tokens;
  const thinkingConfig = buildThinkingConfig(bareModel, req.params?.reasoning);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

function isMergeableTextPart(part: Record<string, unknown>): boolean {
  if (typeof part.text !== 'string') return false;
  if (part.thoughtSignature !== undefined || part.functionCall !== undefined) return false;
  for (const k of Object.keys(part)) {
    if (k !== 'text' && k !== 'thought') return false;
  }
  return true;
}

function httpErrorCode(status: number): string {
  if (status === 401) return 'BAD_KEY';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'HTTP';
}

function mapFinishReason(raw: string): string {
  if (raw === 'MAX_TOKENS') return 'max_tokens';
  if (raw === 'STOP') return 'stop';
  return raw.toLowerCase();
}

interface GeminiModelsResponse {
  models?: { name?: string; supportedGenerationMethods?: string[] }[];
  publisherModels?: { name?: string; supportedGenerationMethods?: string[] }[];
  nextPageToken?: string;
}

export interface GeminiResolvedHeaders {
  headers: Record<string, string>;
  secrets: string[];
  isOAuth: boolean;
}

export async function resolveGeminiHeaders(
  cfg: ProviderConfig,
  opts?: { signal?: AbortSignal; forceRefresh?: boolean },
): Promise<GeminiResolvedHeaders> {
  const authMode = getGoogleAuthMode(cfg.extra);
  if (authMode === 'api_key') {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cfg.apiKey) h['x-goog-api-key'] = cfg.apiKey;
    const extraHeaders = cfg.extra?.headers as Record<string, string> | undefined;
    if (extraHeaders && typeof extraHeaders === 'object') Object.assign(h, extraHeaders);
    return { headers: h, secrets: cfg.apiKey ? [cfg.apiKey] : [], isOAuth: false };
  }
  if (!isKnownGoogleAuthMode(authMode)) {
    throw new ProviderError('CONFIG', '未知的 Google 认证模式', { retryable: false });
  }

  const auth = await getGoogleAuthContext(cfg, opts);
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const extraHeaders = cfg.extra?.headers as Record<string, string> | undefined;
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'x-goog-api-key') continue;
      h[k] = v;
    }
  }
  h['Authorization'] = `Bearer ${auth.accessToken}`;
  if (auth.quotaProjectId) {
    h['x-goog-user-project'] = auth.quotaProjectId;
  }
  return { headers: h, secrets: auth.secrets, isOAuth: true };
}

export class GeminiNativeAdapter implements Adapter {
  readonly kind = 'gemini';
  readonly capabilities: Capabilities = {
    tools: 'native',
    jsonSchema: true,
    systemRole: true,
    streamUsage: true,
    promptCache: 'auto',
    contextWindow: 1048576,
    maxOutput: 65536,
    imageParts: true,
    videoParts: true,
    nativeToolRole: true,
  };

  async *stream(req: StreamRequest, cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown> {
    const apiBase = normalizeGeminiApiBase(cfg.baseUrl);
    const bareModel = stripGeminiModelPrefix(req.model);
    const url = `${apiBase}/models/${encodeURIComponent(bareModel)}:streamGenerateContent?alt=sse`;
    const body = buildGeminiBody(req);

    let res!: UndiciResponse;
    let secrets: string[] = cfg.apiKey ? [cfg.apiKey] : [];

    for (let attempt = 0; attempt < 2; attempt++) {
      let resolved: GeminiResolvedHeaders;
      try {
        resolved = await resolveGeminiHeaders(cfg, { signal: req.signal, forceRefresh: attempt > 0 });
      } catch (e) {
        if (e instanceof VaultLockedError) throw e;
        if (e instanceof ProviderError) throw e;
        const err = e as Error & { name?: string };
        if (err.name === 'AbortError' || req.signal?.aborted) throw new ProviderError('ABORTED', '用户中断', { retryable: false });
        throw new ProviderError('BAD_KEY', `获取 OAuth2 令牌失败：${sanitizeErrorText(err.message, secrets)}`);
      }
      secrets = resolved.secrets;

      try {
        res = await outboundFetch(
          url,
          {
            method: 'POST',
            headers: resolved.headers,
            body: JSON.stringify(body),
            signal: req.signal,
          },
          {
            purpose: req.purpose ?? 'llm_stream',
            providerId: cfg.id,
            providerKind: 'gemini',
            redactSecrets: secrets,
            ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
          },
        );
      } catch (e) {
        if (e instanceof OutboundError) {
          if (e.code === 'ABORTED') throw new ProviderError('ABORTED', '用户中断', { retryable: false });
          const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
          throw new ProviderError(mappedCode, `连不上 provider：${e.message}`, {
            retryable: e.retryable,
            ...(e.retireProxyPool ? { retireProxyPool: e.retireProxyPool } : {}),
          });
        }
        const err = e as Error & { name?: string };
        if (err.name === 'AbortError' || req.signal?.aborted) throw new ProviderError('ABORTED', '用户中断', { retryable: false });
        throw new ProviderError('NETWORK', `连不上 provider：${sanitizeErrorText(err.message, secrets)}`);
      }

      if (res.status === 401 && resolved.isOAuth && attempt === 0) {
        await res.body?.cancel().catch(() => undefined);
        if (keyring.locked) throw new VaultLockedError();
        invalidateGoogleTokenCache(cfg.id);
        continue;
      }

      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        const safeDetail = sanitizeErrorText(text.slice(0, 800), secrets);
        throw new ProviderError(httpErrorCode(res.status), `provider 返回 ${res.status}`, {
          status: res.status,
          detail: safeDetail,
        });
      }
      break;
    }

    if (!res.body) {
      throw new ProviderError('STREAM', 'provider 返回空响应流');
    }
    const isHtmlResponse = /\btext\/html\b/i.test(res.headers.get('content-type') ?? '');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finishReason = 'stop';
    let rawFinishReason: string | null = null;
    let usageOut: StreamChunk['usage'];
    let hasOutput = false;
    let hasTextOrReasoning = false;
    let toolIdx = 0;
    let bufferedPart: { text: string; thought?: true } | null = null;

    const debug: StreamDebug = {
      frames: 0,
      usefulFrames: 0,
      firstByteMs: null,
      emptyChoices: 0,
      badJson: 0,
      finishReason: null,
      lastUsage: null,
      tail: '',
    };
    const t0 = Date.now();
    const DEBUG_MAX_CHARS = 8 * 1024;
    let tailTruncated = false;
    const pushTail = (line: string): void => {
      if (debug.tail.length + line.length + 1 <= DEBUG_MAX_CHARS) {
        debug.tail += line + '\n';
        return;
      }
      const keep = debug.tail.slice(-Math.floor(DEBUG_MAX_CHARS / 2));
      debug.tail = keep + line + '\n';
      tailTruncated = true;
    };

    const takeBuffered = (): ProviderOpaqueBlock | null => {
      if (!bufferedPart) return null;
      const flushed: ProviderOpaqueBlock = { provider: 'gemini', part: { ...bufferedPart } };
      bufferedPart = null;
      return flushed;
    };

    let completed = false;
    try {
      while (true) {
        let chunk: { done: boolean; value?: Uint8Array };
        try {
          chunk = await reader.read();
        } catch (e) {
          const errKind = classifyStreamReadError(e, req.signal);
          if (errKind === 'abort') throw new ProviderError('ABORTED', '用户中断', { retryable: false });
          const rawMsg = (e as Error)?.message ?? String(e);
          if (errKind === 'timeout') {
            throw new ProviderError('TIMEOUT', `读流超时：${sanitizeErrorText(rawMsg, secrets).slice(0, 200)}`, {
              retryable: false,
            });
          }
          if (errKind === 'other') {
            throw new ProviderError('STREAM', `读流失败：${sanitizeErrorText(rawMsg, secrets).slice(0, 200)}`, {
              retryable: false,
            });
          }
          if (rawFinishReason === 'STOP' && hasTextOrReasoning && toolIdx === 0 && buf.trim().length === 0) {
            pushTail(`[eof-tolerated] finish=${rawFinishReason} err=${sanitizeErrorText(rawMsg, secrets).slice(0, 160)}`);
            completed = true;
            break;
          }
          throw new ProviderError('STREAM', `读流失败：${sanitizeErrorText(rawMsg, secrets).slice(0, 200)}`, {
            retryable: !isHtmlResponse,
            ...(isHtmlResponse ? {} : { retireProxyPool: () => retireOutboundProxyForResponse(res) }),
          });
        }
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });

        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          debug.frames += 1;
          if (debug.firstByteMs === null) debug.firstByteMs = Date.now() - t0;

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let json: any;
          try {
            json = JSON.parse(payload);
          } catch {
            debug.badJson += 1;
            pushTail(`[坏 JSON] ${payload.slice(0, 200)}`);
            continue;
          }

          if (json.error) {
            debug.usefulFrames += 1;
            const errCodeNum = typeof json.error.code === 'number' ? json.error.code : 500;
            const errMsg = sanitizeErrorText(String(json.error.message ?? JSON.stringify(json.error)).slice(0, 500), secrets);
            pushTail(`[error] ${errMsg}`);
            if (!hasOutput) {
              throw new ProviderError(httpErrorCode(errCodeNum), `Gemini 流错误：${errMsg}`, {
                status: errCodeNum,
                detail: errMsg,
              });
            }
            debug.finishReason = 'error';
            if (tailTruncated) debug.truncated = true;
            yield { debug };
            throw new ProviderError('STREAM', `Gemini 流中途中断：${errMsg}`, { detail: errMsg });
          }

          if (json.usageMetadata && typeof json.usageMetadata === 'object') {
            const u = json.usageMetadata;
            const tokensIn = typeof u.promptTokenCount === 'number' ? u.promptTokenCount : undefined;
            const candOut = typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0;
            const thoughtOut = typeof u.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : 0;
            const hasOutField = typeof u.candidatesTokenCount === 'number' || typeof u.thoughtsTokenCount === 'number';
            const cached = typeof u.cachedContentTokenCount === 'number' ? u.cachedContentTokenCount : undefined;
            usageOut = {
              tokens_in: tokensIn,
              tokens_out: hasOutField ? candOut + thoughtOut : undefined,
              cached,
              model: typeof json.modelVersion === 'string' && json.modelVersion ? json.modelVersion : req.model,
            };
            debug.lastUsage = {
              tokens_in: usageOut.tokens_in,
              tokens_out: usageOut.tokens_out,
              cached: usageOut.cached,
            };
            pushTail(`[usage] ${JSON.stringify(u).slice(0, 300)}`);
          }

          const candidate = json.candidates?.[0];
          if (!candidate) {
            debug.emptyChoices += 1;
            if (!json.usageMetadata) pushTail(`[空 candidates] ${payload.slice(0, 300)}`);
            continue;
          }
          debug.usefulFrames += 1;

          const parts = Array.isArray(candidate.content?.parts) ? (candidate.content.parts as Record<string, unknown>[]) : [];
          for (const part of parts) {
            if (isMergeableTextPart(part)) {
              const isThought = part.thought === true;
              if (bufferedPart && Boolean(bufferedPart.thought) === isThought) {
                bufferedPart.text += part.text as string;
              } else {
                const flushed = takeBuffered();
                if (flushed) yield { providerBlock: flushed };
                bufferedPart = isThought ? { thought: true, text: part.text as string } : { text: part.text as string };
              }
            } else {
              const flushed = takeBuffered();
              if (flushed) yield { providerBlock: flushed };
              yield { providerBlock: { provider: 'gemini', part: cloneJson(part) } };
            }

            if (part.thought === true && typeof part.text === 'string' && part.text) {
              hasOutput = true;
              hasTextOrReasoning = true;
              yield { reasoning: part.text };
            } else if (!part.thought && typeof part.text === 'string' && part.text) {
              hasOutput = true;
              hasTextOrReasoning = true;
              yield { delta: part.text };
            }

            if (part.functionCall && typeof part.functionCall === 'object') {
              const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
              const i = toolIdx++;
              const id = typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${i}`;
              const sig = typeof part.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : undefined;
              const extraContent = sig ? { google: { thought_signature: sig } } : undefined;
              hasOutput = true;
              yield {
                toolCallDelta: {
                  index: i,
                  id,
                  name: fc.name,
                  argsText: JSON.stringify(fc.args ?? {}),
                  ...(extraContent ? { extraContent } : {}),
                },
              };
            }
          }

          if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
            rawFinishReason = candidate.finishReason;
            finishReason = mapFinishReason(candidate.finishReason);
            if (candidate.finishReason !== 'STOP' && candidate.finishReason !== 'MAX_TOKENS') {
              pushTail(`[finishReason] ${candidate.finishReason}`);
            }
          }
        }
      }
      completed = true;
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
    }

    const tailBlock = takeBuffered();
    if (tailBlock) yield { providerBlock: tailBlock };

    if (usageOut) yield { usage: usageOut };
    debug.finishReason = finishReason;
    if (tailTruncated) debug.truncated = true;
    yield { debug };
    yield { done: true, finishReason };
  }

  async test(cfg: ProviderConfig): Promise<{ ok: boolean; detail: string; models?: string[] }> {
    const authMode = getGoogleAuthMode(cfg.extra);
    const isOAuth = isKnownGoogleAuthMode(authMode) && authMode !== 'api_key';
    if (isOAuth) {
      try {
        await resolveGeminiHeaders(cfg);
      } catch (e) {
        if (e instanceof VaultLockedError) throw e;
        const err = e as ProviderError;
        return {
          ok: false,
          detail: `${err.code ?? 'ERROR'}: ${err.message}${err.detail ? ` | ${err.detail.slice(0, 200)}` : ''}`,
        };
      }
    }
    try {
      const models = await this.listModels(cfg);
      return { ok: true, detail: isOAuth ? `OAuth2 连通，${models.length} 个模型` : `连通，${models.length} 个模型`, models };
    } catch (e) {
      if (e instanceof VaultLockedError) throw e;
      const err = e as ProviderError;
      let isVertex = false;
      try {
        isVertex = isVertexPublisherBase(normalizeGeminiApiBase(cfg.baseUrl));
      } catch {
        isVertex = false;
      }
      if (isVertex && err.code === 'NOT_FOUND') {
        if (isOAuth) {
          return {
            ok: false,
            detail: 'OAuth2 令牌获取成功（凭据与代理已验证），但该 Vertex 端点不支持拉取模型列表（404）；请核对 project/location 路径并在 Agent 手填模型 ID 实测',
          };
        }
        return {
          ok: false,
          detail: 'NOT_FOUND: 该 Google Cloud Gemini 平台端点不支持拉取模型列表（404）；保存后可在 Agent 直接手填模型 ID（如 gemini-4-hydrogen / gemini-3.8-flash）发消息实测',
        };
      }
      return {
        ok: false,
        detail: `${err.code ?? 'ERROR'}: ${err.message}${err.detail ? ` | ${err.detail.slice(0, 200)}` : ''}`,
      };
    }
  }

  async listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const apiBase = normalizeGeminiApiBase(cfg.baseUrl);
    const listBase = resolveGeminiListModelsBase(apiBase);
    const maxPages = isVertexPublisherBase(listBase) ? 10 : 3;
    let resolved = await resolveGeminiHeaders(cfg, { signal });
    let secrets = resolved.secrets;
    let retried401 = false;
    const seen = new Set<string>();
    const out: string[] = [];
    let fromPublisherModels = false;
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const pageUrl = `${listBase}/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      let res: Awaited<ReturnType<typeof outboundJson<GeminiModelsResponse>>>;
      try {
        res = await outboundJson<GeminiModelsResponse>(
          pageUrl,
          { headers: resolved.headers, ...(signal ? { signal } : {}) },
          {
            purpose: 'llm_models',
            providerId: cfg.id,
            providerKind: 'gemini',
            timeoutMs: 15_000,
            redactSecrets: secrets,
          },
        );
      } catch (e) {
        if (e instanceof OutboundError) {
          if (e.code === 'ABORTED') throw new ProviderError('ABORTED', '用户中断', { retryable: false });
          const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
          throw new ProviderError(mappedCode, `连不上 provider：${e.message}`, { retryable: e.retryable });
        }
        throw new ProviderError('NETWORK', `连不上 provider：${sanitizeErrorText((e as Error).message, secrets)}`);
      }
      if (res.status === 401 && resolved.isOAuth && !retried401) {
        if (keyring.locked) throw new VaultLockedError();
        invalidateGoogleTokenCache(cfg.id);
        resolved = await resolveGeminiHeaders(cfg, { signal, forceRefresh: true });
        secrets = resolved.secrets;
        retried401 = true;
        page -= 1;
        continue;
      }
      if (!res.ok) {
        throw new ProviderError(httpErrorCode(res.status), `拉模型失败 ${res.status}`, {
          status: res.status,
          detail: sanitizeErrorText(res.text.slice(0, 400), secrets),
        });
      }
      if (!res.json?.models && Array.isArray(res.json?.publisherModels)) {
        fromPublisherModels = true;
      }
      const items = res.json?.models ?? res.json?.publisherModels ?? [];
      for (const item of items) {
        if (
          Array.isArray(item.supportedGenerationMethods) &&
          !item.supportedGenerationMethods.includes('generateContent')
        ) {
          continue;
        }
        const id = stripGeminiModelPrefix(item.name ?? '').trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      pageToken = typeof res.json?.nextPageToken === 'string' && res.json.nextPageToken ? res.json.nextPageToken : undefined;
      if (!pageToken) break;
    }

    if (fromPublisherModels && out.length > 1) {
      const gemini: string[] = [];
      const others: string[] = [];
      for (const id of out) {
        if (/^gemini(?:[-.]|$)/i.test(id)) gemini.push(id);
        else others.push(id);
      }
      if (gemini.length > 0 && others.length > 0) {
        return [...gemini, ...others];
      }
    }

    return out;
  }
}
