// Anthropic 原生 Messages API adapter（DESIGN-20261219-provider-adapters-draft.md §3.3）
//
// Created by Zhili
// Executive Produced by June
import { ProviderError, classifyStreamReadError } from './types.js';
import type {
  Adapter,
  Capabilities,
  ChatMessage,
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

const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 8192;

const THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
};

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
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
    return content ? [{ type: 'text', text: content }] : [];
  }
  const out: Record<string, unknown>[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text) out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = part.image_url?.url ?? '';
      const m = /^data:([^;]+);base64,(.+)$/s.exec(url);
      if (m) {
        out.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: m[1]!.trim(),
            data: m[2]!.trim(),
          },
        });
      } else {
        out.push({ type: 'text', text: '[图片]' });
      }
    } else if (part.type === 'video_inline' || part.type === 'video_file_uri') {
      out.push({ type: 'text', text: '[视频附件：当前协议不支持原生视频直传]' });
    }
  }
  return out;
}

function normalizeTools(tools: ToolSchema[] | undefined, promptCache: boolean): Record<string, unknown>[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(promptCache && idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));
}

export function buildAnthropicBody(
  req: StreamRequest,
  cfg: ProviderConfig,
): { body: Record<string, unknown>; prependedSyntheticUser: boolean } {
  const promptCache = cfg.extra?.promptCache !== false;
  const rawMax = req.params?.max_tokens;
  const maxTokens =
    typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : DEFAULT_MAX_TOKENS;

  // 1. 聚合 system 消息（★ v1.17.6：保留 systemParts 静/动态分块，过滤空白块；兼容无 systemParts 的普通 system 消息）
  const systemBlocks: { text: string; cache: boolean; fromParts: boolean }[] = [];
  const rawTurns: { role: 'user' | 'assistant'; blocks: Record<string, unknown>[] }[] = [];

  for (const m of req.messages) {
    if (m.role === 'system') {
      if (m.systemParts?.length) {
        for (const p of m.systemParts) {
          if (p.text.trim()) {
            systemBlocks.push({ text: p.text, cache: p.cache === true, fromParts: true });
          }
        }
      } else {
        const t = extractTextOnly(m.content).trim();
        if (t) {
          const prev = systemBlocks[systemBlocks.length - 1];
          if (prev && !prev.fromParts) {
            prev.text = `${prev.text}\n\n${t}`;
          } else {
            systemBlocks.push({ text: t, cache: true, fromParts: false });
          }
        }
      }
      continue;
    }

    if (m.role === 'tool') {
      const toolContent = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      rawTurns.push({
        role: 'user',
        blocks: [
          {
            type: 'tool_result',
            tool_use_id: m.toolCallId ?? '',
            content: toolContent,
          },
        ],
      });
      continue;
    }

    if (m.role === 'assistant') {
      // 全量独占原则：本 adapter 的 providerBlocks 非空时 100% 独占重建，绝不与 content / toolCalls 混拼
      const matched = (m.providerBlocks ?? []).filter(
        (b): b is Extract<ProviderOpaqueBlock, { provider: 'anthropic' }> => b.provider === 'anthropic',
      );
      let blocks: Record<string, unknown>[];
      if (matched.length > 0) {
        blocks = matched.map((b) => cloneJson(b.block));
      } else {
        blocks = convertContentParts(m.content);
        if (m.toolCalls?.length) {
          for (const c of m.toolCalls) {
            const input = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? c.args : {};
            blocks.push({
              type: 'tool_use',
              id: c.id,
              name: c.name,
              input,
            });
          }
        }
      }
      if (blocks.length > 0) {
        rawTurns.push({ role: 'assistant', blocks });
      }
      continue;
    }

    // role === 'user'
    const blocks = convertContentParts(m.content);
    if (blocks.length > 0) {
      rawTurns.push({ role: 'user', blocks });
    }
  }

  // 2. 合并相邻同 role 消息；合并 user 时强制 tool_result 排最前（保持各自相对顺序）
  const merged: { role: 'user' | 'assistant'; blocks: Record<string, unknown>[] }[] = [];
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      prev.blocks.push(...turn.blocks);
    } else {
      merged.push({ role: turn.role, blocks: [...turn.blocks] });
    }
  }
  for (const turn of merged) {
    if (turn.role === 'user' && turn.blocks.length > 1) {
      const toolResults = turn.blocks.filter((b) => b.type === 'tool_result');
      if (toolResults.length > 0 && toolResults.length < turn.blocks.length) {
        const others = turn.blocks.filter((b) => b.type !== 'tool_result');
        turn.blocks = [...toolResults, ...others];
      }
    }
  }
  const isPlainTextBlock = (b: Record<string, unknown>): boolean =>
    b.type === 'text' &&
    typeof b.text === 'string' &&
    !('cache_control' in b) &&
    Object.keys(b).every((k) => k === 'type' || k === 'text');
  for (const turn of merged) {
    for (let i = 1; i < turn.blocks.length; i++) {
      const prevB = turn.blocks[i - 1]!;
      const curB = turn.blocks[i]!;
      if (
        prevB.type === 'text' &&
        typeof prevB.text === 'string' &&
        isPlainTextBlock(curB) &&
        prevB.text.length > 0 &&
        (curB.text as string).length > 0 &&
        !prevB.text.endsWith('\n') &&
        !(curB.text as string).startsWith('\n')
      ) {
        turn.blocks[i] = { type: 'text', text: '\n\n' + (curB.text as string) };
      }
    }
  }

  // 3. 首条必须为 user；若首条为 assistant（或空），前置兜底 user 并标留痕
  let prependedSyntheticUser = false;
  if (merged.length === 0 || merged[0]!.role !== 'user') {
    merged.unshift({ role: 'user', blocks: [{ type: 'text', text: '（继续）' }] });
    prependedSyntheticUser = true;
  }

  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: maxTokens,
    stream: true,
    messages: merged.map((t) => ({ role: t.role, content: t.blocks })),
  };

  if (systemBlocks.length > 0) {
    body.system = systemBlocks.map((b) => ({
      type: 'text',
      text: b.text,
      ...(promptCache && b.cache ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }

  const tools = normalizeTools(req.tools, promptCache);
  if (tools) {
    body.tools = tools;
    if (req.toolChoice === 'none') {
      body.tool_choice = { type: 'none' };
    }
  }

  // 4. 思考参数与防 400 护栏
  const rawReasoning = req.params?.reasoning?.trim().toLowerCase();
  let thinkingApplied = false;
  if (rawReasoning && rawReasoning !== 'off' && rawReasoning !== 'none') {
    if (cfg.extra?.adaptiveThinking === true) {
      body.thinking = { type: 'adaptive' };
      body.output_config = { effort: rawReasoning };
      thinkingApplied = true;
    } else {
      let rawBudget: number | undefined;
      if (/^\d+$/.test(rawReasoning)) {
        rawBudget = Math.max(1024, Math.floor(Number(rawReasoning)));
      } else if (rawReasoning in THINKING_BUDGETS) {
        rawBudget = THINKING_BUDGETS[rawReasoning];
      }
      if (rawBudget !== undefined && maxTokens > 1024) {
        const budget = Math.min(rawBudget, maxTokens - 1024);
        if (budget >= 1024) {
          body.thinking = { type: 'enabled', budget_tokens: budget };
          thinkingApplied = true;
        }
      }
    }
  }

  if (!thinkingApplied) {
    if (req.params?.temperature !== undefined) body.temperature = req.params.temperature;
    if (req.params?.top_p !== undefined) body.top_p = req.params.top_p;
  }

  return { body, prependedSyntheticUser };
}

/** 解析 Anthropic 400 错误中的 max_tokens 上限（如 `max_tokens: 100000 > 64000` 或 `valid range [1, N]`） */
export function parseAnthropicMaxTokensLimit(text: string): { maxTokensLimit?: number } {
  const s = String(text ?? '');
  const gt = /max_tokens\s*:\s*\d+\s*>\s*(\d{2,9})/i.exec(s);
  if (gt) {
    const n = Number(gt[1]);
    if (Number.isFinite(n) && n > 0) return { maxTokensLimit: n };
  }
  const range = /max_tokens[^\[]{0,60}\[\s*\d+\s*,\s*(\d{2,9})\s*\]/i.exec(s);
  if (range) {
    const n = Number(range[1]);
    if (Number.isFinite(n) && n > 0) return { maxTokensLimit: n };
  }
  return {};
}

function httpErrorCode(status: number): string {
  if (status === 401) return 'BAD_KEY';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status === 529 || status >= 500) return 'SERVER';
  return 'HTTP';
}

function sseErrorCode(errType: string): string {
  if (errType === 'overloaded_error') return 'SERVER';
  if (errType === 'rate_limit_error') return 'RATE_LIMIT';
  if (errType === 'authentication_error') return 'BAD_KEY';
  if (errType === 'permission_error') return 'FORBIDDEN';
  if (errType === 'not_found_error') return 'NOT_FOUND';
  return 'HTTP';
}

type BlockState =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; toolSlot: number; id: string; name: string; argsText: string; initInput?: Record<string, unknown> };

export class AnthropicNativeAdapter implements Adapter {
  readonly kind = 'anthropic';
  readonly capabilities: Capabilities = {
    tools: 'native',
    jsonSchema: true,
    systemRole: true,
    streamUsage: true,
    promptCache: 'explicit',
    contextWindow: 200000,
    maxOutput: 64000,
    imageParts: true,
    nativeToolRole: true,
  };

  private messagesUrl(baseUrl: string): string {
    const base = (baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
    if (/\/v1\/messages$/i.test(base)) return base;
    if (/\/v1$/i.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
  }

  private modelsUrl(baseUrl: string): string {
    const base = (baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
    if (/\/v1\/messages$/i.test(base)) return base.replace(/\/v1\/messages$/i, '/v1/models');
    if (/\/v1$/i.test(base)) return `${base}/models`;
    return `${base}/v1/models`;
  }

  private headers(cfg: ProviderConfig): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
    };
    if (cfg.apiKey) h['x-api-key'] = cfg.apiKey;
    const extraHeaders = cfg.extra?.headers as Record<string, string> | undefined;
    if (extraHeaders && typeof extraHeaders === 'object') Object.assign(h, extraHeaders);
    return h;
  }

  async *stream(req: StreamRequest, cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown> {
    const { body, prependedSyntheticUser } = buildAnthropicBody(req, cfg);
    const secrets = cfg.apiKey ? [cfg.apiKey] : [];

    let res: UndiciResponse;
    try {
      res = await outboundFetch(
        this.messagesUrl(cfg.baseUrl),
        {
          method: 'POST',
          headers: this.headers(cfg),
          body: JSON.stringify(body),
          signal: req.signal,
        },
        {
          purpose: req.purpose ?? 'llm_stream',
          providerId: cfg.id,
          providerKind: 'anthropic',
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

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      const safeDetail = sanitizeErrorText(text.slice(0, 800), secrets);
      throw new ProviderError(httpErrorCode(res.status), `provider 返回 ${res.status}`, {
        status: res.status,
        detail: safeDetail,
        ...parseAnthropicMaxTokensLimit(text),
      });
    }

    const isHtmlResponse = /\btext\/html\b/i.test(res.headers.get('content-type') ?? '');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let currentEvent: string | null = null;
    let finishReason = 'stop';
    let sawStopReason: string | null = null;
    let usageModel = req.model;
    let hasUsage = false;
    let rawInputTokens = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let outputTokens = 0;
    let hasOutput = false;
    let hasTextOrReasoning = false;
    let nextToolSlot = 0;
    const blocks = new Map<number, BlockState>();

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

    if (prependedSyntheticUser) {
      pushTail('[normalize] prepended synthetic user turn');
    }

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
          if (
            (sawStopReason === 'end_turn' || sawStopReason === 'stop_sequence') &&
            hasTextOrReasoning &&
            blocks.size === 0 &&
            nextToolSlot === 0 &&
            buf.trim().length === 0
          ) {
            pushTail(`[eof-tolerated] finish=${sawStopReason} err=${sanitizeErrorText(rawMsg, secrets).slice(0, 160)}`);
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
          if (line === '') {
            currentEvent = null;
            continue;
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
          }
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

          const evType = typeof json?.type === 'string' ? json.type : (currentEvent ?? '');

          if (evType === 'ping') {
            // 心跳帧仅计 frames，不污染 tail
            continue;
          }

          if (evType === 'message_start') {
            debug.usefulFrames += 1;
            const msg = json.message ?? {};
            if (typeof msg.model === 'string' && msg.model) usageModel = msg.model;
            if (msg.usage && typeof msg.usage === 'object') {
              hasUsage = true;
              if (typeof msg.usage.input_tokens === 'number') rawInputTokens = msg.usage.input_tokens;
              if (typeof msg.usage.cache_read_input_tokens === 'number') cacheRead = msg.usage.cache_read_input_tokens;
              if (typeof msg.usage.cache_creation_input_tokens === 'number') cacheWrite = msg.usage.cache_creation_input_tokens;
              if (typeof msg.usage.output_tokens === 'number') outputTokens = msg.usage.output_tokens;
              pushTail(`[message_start] ${JSON.stringify(msg.usage).slice(0, 300)}`);
            }
            continue;
          }

          if (evType === 'content_block_start') {
            debug.usefulFrames += 1;
            const blockIdx = typeof json.index === 'number' ? json.index : blocks.size;
            const cb = json.content_block ?? {};
            const btype = String(cb.type ?? '');
            if (btype === 'text') {
              const initText = typeof cb.text === 'string' ? cb.text : '';
              blocks.set(blockIdx, { type: 'text', text: initText });
              if (initText) {
                hasOutput = true;
                hasTextOrReasoning = true;
                yield { delta: initText };
              }
            } else if (btype === 'thinking') {
              const initThinking = typeof cb.thinking === 'string' ? cb.thinking : '';
              const initSig = typeof cb.signature === 'string' ? cb.signature : '';
              blocks.set(blockIdx, { type: 'thinking', thinking: initThinking, signature: initSig });
              if (initThinking) {
                hasOutput = true;
                hasTextOrReasoning = true;
                yield { reasoning: initThinking };
              }
            } else if (btype === 'redacted_thinking') {
              const data = typeof cb.data === 'string' ? cb.data : '';
              blocks.set(blockIdx, { type: 'redacted_thinking', data });
            } else if (btype === 'tool_use') {
              const toolSlot = nextToolSlot++;
              const id = typeof cb.id === 'string' && cb.id ? cb.id : `toolu_${toolSlot}`;
              const name = typeof cb.name === 'string' ? cb.name : '';
              const initInput =
                cb.input && typeof cb.input === 'object' && !Array.isArray(cb.input) && Object.keys(cb.input).length > 0
                  ? (cb.input as Record<string, unknown>)
                  : undefined;
              blocks.set(blockIdx, { type: 'tool_use', toolSlot, id, name, argsText: '', initInput });
              hasOutput = true;
              yield {
                toolCallDelta: {
                  index: toolSlot,
                  id,
                  name,
                  ...(initInput ? { argsText: JSON.stringify(initInput) } : {}),
                },
              };
            }
            continue;
          }

          if (evType === 'content_block_delta') {
            debug.usefulFrames += 1;
            const blockIdx = typeof json.index === 'number' ? json.index : blocks.size - 1;
            const state = blocks.get(blockIdx);
            const d = json.delta ?? {};
            const dtype = String(d.type ?? '');
            if (dtype === 'text_delta' && typeof d.text === 'string') {
              if (state && state.type === 'text') state.text += d.text;
              if (d.text) {
                hasOutput = true;
                hasTextOrReasoning = true;
                yield { delta: d.text };
              }
            } else if (dtype === 'thinking_delta' && typeof d.thinking === 'string') {
              if (state && state.type === 'thinking') state.thinking += d.thinking;
              if (d.thinking) {
                hasOutput = true;
                hasTextOrReasoning = true;
                yield { reasoning: d.thinking };
              }
            } else if (dtype === 'signature_delta' && typeof d.signature === 'string') {
              if (state && state.type === 'thinking') state.signature += d.signature;
            } else if (dtype === 'input_json_delta' && typeof d.partial_json === 'string') {
              if (state && state.type === 'tool_use') {
                state.argsText += d.partial_json;
                hasOutput = true;
                yield { toolCallDelta: { index: state.toolSlot, argsText: d.partial_json } };
              }
            }
            continue;
          }

          if (evType === 'content_block_stop') {
            debug.usefulFrames += 1;
            const blockIdx = typeof json.index === 'number' ? json.index : blocks.size - 1;
            const state = blocks.get(blockIdx);
            if (state) {
              let block: Record<string, unknown>;
              if (state.type === 'thinking') {
                block = {
                  type: 'thinking',
                  thinking: state.thinking,
                  ...(state.signature ? { signature: state.signature } : {}),
                };
              } else if (state.type === 'redacted_thinking') {
                block = {
                  type: 'redacted_thinking',
                  data: state.data,
                };
              } else if (state.type === 'text') {
                block = {
                  type: 'text',
                  text: state.text,
                };
              } else {
                let parsedInput: Record<string, unknown> = state.initInput ? cloneJson(state.initInput) : {};
                if (state.argsText.trim()) {
                  try {
                    const v = JSON.parse(state.argsText);
                    if (v && typeof v === 'object' && !Array.isArray(v)) {
                      parsedInput = v as Record<string, unknown>;
                    }
                  } catch {
                    /* 保留空对象或初始输入，参数解析错误由上层 stream-hop 统一处理 */
                  }
                }
                block = {
                  type: 'tool_use',
                  id: state.id,
                  name: state.name,
                  input: parsedInput,
                };
              }
              yield { providerBlock: { provider: 'anthropic', block } };
              blocks.delete(blockIdx);
            }
            continue;
          }

          if (evType === 'message_delta') {
            debug.usefulFrames += 1;
            const d = json.delta ?? {};
            if (typeof d.stop_reason === 'string' && d.stop_reason) {
              finishReason = d.stop_reason;
              sawStopReason = d.stop_reason;
            }
            const u = json.usage ?? d.usage;
            if (u && typeof u === 'object') {
              hasUsage = true;
              // 按 Anthropic 规范覆盖而非累加
              if (typeof u.output_tokens === 'number') outputTokens = u.output_tokens;
              if (typeof u.input_tokens === 'number') rawInputTokens = u.input_tokens;
              if (typeof u.cache_read_input_tokens === 'number') cacheRead = u.cache_read_input_tokens;
              if (typeof u.cache_creation_input_tokens === 'number') cacheWrite = u.cache_creation_input_tokens;
              pushTail(`[message_delta] ${JSON.stringify(u).slice(0, 300)}`);
            }
            continue;
          }

          if (evType === 'error') {
            debug.usefulFrames += 1;
            const errObj = json.error ?? json;
            const errType = String(errObj?.type ?? 'error');
            const errMsg = sanitizeErrorText(String(errObj?.message ?? JSON.stringify(errObj)).slice(0, 500), secrets);
            pushTail(`[error] ${errType}: ${errMsg}`);
            if (!hasOutput) {
              throw new ProviderError(sseErrorCode(errType), `Anthropic 流错误 (${errType})：${errMsg}`, { detail: errMsg });
            }
            debug.finishReason = 'error';
            if (tailTruncated) debug.truncated = true;
            yield { debug };
            throw new ProviderError('STREAM', `Anthropic 流中途中断 (${errType})：${errMsg}`, { detail: errMsg });
          }

          if (evType === 'message_stop') {
            debug.usefulFrames += 1;
            continue;
          }
        }
      }
      completed = true;
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
    }

    if (hasUsage) {
      const totalIn = rawInputTokens + cacheRead + cacheWrite;
      const usageOut: NonNullable<StreamChunk['usage']> = {
        tokens_in: totalIn,
        tokens_out: outputTokens,
        cached: cacheRead,
        tokens_cache_write: cacheWrite,
        model: usageModel,
      };
      debug.lastUsage = {
        tokens_in: totalIn,
        tokens_out: outputTokens,
        cached: cacheRead,
      };
      yield { usage: usageOut };
    }

    debug.finishReason = finishReason;
    if (tailTruncated) debug.truncated = true;
    yield { debug };
    yield { done: true, finishReason };
  }

  async test(cfg: ProviderConfig): Promise<{ ok: boolean; detail: string; models?: string[] }> {
    try {
      const models = await this.listModels(cfg);
      return { ok: true, detail: `连通，${models.length} 个模型`, models };
    } catch (e) {
      const err = e as ProviderError;
      return {
        ok: false,
        detail: `${err.code ?? 'ERROR'}: ${err.message}${err.detail ? ` | ${err.detail.slice(0, 200)}` : ''}`,
      };
    }
  }

  async listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const secrets = cfg.apiKey ? [cfg.apiKey] : [];
    let res: Awaited<ReturnType<typeof outboundJson<{ data?: { id: string }[] }>>>;
    try {
      res = await outboundJson<{ data?: { id: string }[] }>(
        this.modelsUrl(cfg.baseUrl),
        { headers: this.headers(cfg), ...(signal ? { signal } : {}) },
        {
          purpose: 'llm_models',
          providerId: cfg.id,
          providerKind: 'anthropic',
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
    if (!res.ok) {
      throw new ProviderError(httpErrorCode(res.status), `拉模型失败 ${res.status}`, {
        status: res.status,
        detail: sanitizeErrorText(res.text.slice(0, 400), secrets),
      });
    }
    return (res.json?.data ?? []).map((d) => d.id).filter(Boolean);
  }
}
