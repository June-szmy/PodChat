// openai-compat adapter（DeepSeek / 通义 / OpenAI / 各类兼容端点都用这个）
//
// Created by Zhili
// Executive Produced by June
import { ProviderError, classifyStreamReadError, renderSystemText } from './types.js';
import type { Adapter, Capabilities, ChatMessage, ProviderConfig, StreamChunk, StreamDebug, StreamRequest, ToolCall, ToolSchema } from './types.js';
import {
  OutboundError,
  outboundFetch,
  outboundJson,
  retireOutboundProxyForResponse,
  sanitizeErrorText,
  type UndiciResponse,
} from '../core/outbound.js';

export interface OpenAiCompatOptions {
  /** 默认模型上下文窗口（可被 models 表覆盖） */
  contextWindow?: number;
  maxOutput?: number;
  promptCache?: Capabilities['promptCache'];
  extraHeaders?: Record<string, string>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function clonePlainObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const v = obj[k];
    if (v === undefined) continue;
    out[k] = isPlainObject(v) ? clonePlainObject(v) : v;
  }
  return out;
}

/**
 * 合并工具调用的厂商扩展元数据（如 Google AI Studio `extra_content.google.thought_signature`）。
 * 只接受普通对象（非 null、非数组），两层均为普通对象时递归深合并，保留已有键不被后续空帧覆盖。
 */
export function mergeExtraContent(
  prev: Record<string, unknown> | undefined,
  next: unknown,
): Record<string, unknown> | undefined {
  const base = isPlainObject(prev) && Object.keys(prev).length > 0 ? prev : undefined;
  if (!isPlainObject(next) || Object.keys(next).length === 0) return base;
  const out: Record<string, unknown> = base ? clonePlainObject(base) : {};
  for (const k of Object.keys(next)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const nv = next[k];
    if (nv === undefined) continue;
    const pv = out[k];
    if (isPlainObject(pv) && isPlainObject(nv)) {
      out[k] = mergeExtraContent(pv, nv) ?? pv;
    } else if (isPlainObject(nv)) {
      out[k] = clonePlainObject(nv);
    } else {
      out[k] = nv;
    }
  }
  return Object.keys(out).length > 0 ? out : base;
}

function sanitizeOpenAiContent(content: ChatMessage['content']): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((p) => {
    if (p.type === 'video_inline' || p.type === 'video_file_uri') {
      return { type: 'text', text: '[视频附件：当前协议不支持原生视频直传]' };
    }
    return p;
  });
}

export function toApiMessages(messages: ChatMessage[]): unknown[] {
  // 跨 adapter 隔离约束：OpenAI 兼容协议严格忽略 m.providerBlocks，绝不写入请求体
  return messages.map((m) => {
    if (m.role === 'system') {
      return { role: 'system', content: renderSystemText(m) };
    }
    if (m.role === 'tool') {
      /**
       * ★★ 2026-11-26：原生工具回灌。
       *   `tool_call_id` **必须**是上一轮 assistant 里那个 id，否则标准端点会
       *   `400 insufficient tool messages` / `tool_call_id not found`。
       *   以前这条路走不到（没有任何调用方发 `role:'tool'`），现在由
       *   `turn.ts` 在 `caps.nativeToolRole` 为真时发。
       */
      return { role: 'tool', tool_call_id: m.toolCallId, content: sanitizeOpenAiContent(m.content) };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: sanitizeOpenAiContent(m.content) || null,
        ...(m.reasoningContent ? { reasoning_content: m.reasoningContent } : {}),
        tool_calls: m.toolCalls.map((c) => {
          const extra = isPlainObject(c.extraContent) && Object.keys(c.extraContent).length > 0 ? c.extraContent : undefined;
          return {
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
            ...(extra ? { extra_content: extra } : {}),
          };
        }),
      };
    }
    // ★ v0.21：content 可能是 part 数组（self/both 带原图），视频 part 降级为文本占位
    return { role: m.role, content: sanitizeOpenAiContent(m.content) };
  });
}

function toApiTools(tools: ToolSchema[] | undefined): unknown {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** 把 reasoning 努力档映射成各家常见字段（不认识的服务端会忽略） */
function reasoningFields(level: StreamRequest['params'] extends undefined ? never : NonNullable<StreamRequest['params']>['reasoning']): Record<string, unknown> {
  if (!level) return {};
  /**
   * ★ 2026-12-01：`off` 以前直接省略，对「默认思考」的模型（gemini）等于没关。
   *   摘要这种 300 token 的调用会因此把 thinking 算进输出（实测 16194 token/次）。
   *   这里显式发 `none`；不认的服务端会 400，摘要那边有一次「去掉该字段」的兜底。
   */
  if (level === 'off') return { reasoning_effort: 'none' };
  return { reasoning_effort: level };
}

export class OpenAiCompatAdapter implements Adapter {
  readonly kind = 'openai-compat';
  readonly capabilities: Capabilities;
  private opts: OpenAiCompatOptions;

  constructor(opts: OpenAiCompatOptions = {}) {
    this.opts = opts;
    this.capabilities = {
      tools: 'native',
      jsonSchema: true,
      systemRole: true,
      streamUsage: true,
      promptCache: opts.promptCache ?? 'auto',
      contextWindow: opts.contextWindow ?? 65536,
      maxOutput: opts.maxOutput ?? 4096,
      // ★ v0.21：openai-compat 走 image_url content part
      imageParts: true,
      /**
       * ★★ 2026-11-26：openai-compat **认**原生 `tool_calls` + `role:'tool'` —— 那是这个协议的标准形态。
       *   默认开。真遇到不认的兼容端点（400），可以在 provider 的 `extra` 里关掉
       *   （`turn.ts` 会读 `extra.nativeToolRole === false` 强制走文本回灌）。
       */
      nativeToolRole: true,
    };
  }

  private headers(cfg: ProviderConfig): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) h.Authorization = `Bearer ${cfg.apiKey}`;
    const extraHeaders = (cfg.extra?.headers as Record<string, string> | undefined) ?? this.opts.extraHeaders;
    if (extraHeaders) Object.assign(h, extraHeaders);
    return h;
  }

  private url(cfg: ProviderConfig, pathname: string): string {
    const base = cfg.baseUrl.replace(/\/+$/, '');
    if (/\/chat\/completions$/.test(base)) return base;
    if (/\/v\d+(\.\d+)?$/.test(base)) return `${base}${pathname}`;
    return `${base}/v1${pathname}`;
  }

  /**
   * models 端点的路径。
   * 用户填的 base_url 可能已经是 `.../v1`（常见写法），这时直接拼 `/models`；
   * 也可能是裸域名，那就补一个 `/v1`。不能无脑 `base + '/v1/models'`，
   * 否则 `https://api.deepseek.com/v1` 会变成 `/v1/v1/models`（这是真踩过的）。
   */
  private modelsUrl(baseUrl: string): string {
    const base = baseUrl.replace(/\/+$/, '');
    if (/\/v\d+(\.\d+)?$/.test(base)) return `${base}/models`;
    return `${base}/v1/models`;
  }

  async *stream(req: StreamRequest, cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toApiMessages(req.messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(req.params?.temperature !== undefined ? { temperature: req.params.temperature } : {}),
      ...(req.params?.top_p !== undefined ? { top_p: req.params.top_p } : {}),
      ...(req.params?.max_tokens !== undefined ? { max_tokens: req.params.max_tokens } : {}),
      ...reasoningFields(req.params?.reasoning),
    };
    const tools = toApiTools(req.tools);
    if (tools) {
      body.tools = tools;
      if (req.toolChoice === 'none') {
        body.tool_choice = 'none';
      } else if (req.toolChoice !== 'omit') {
        body.tool_choice = 'auto';
      }
    }

    const secrets = cfg.apiKey ? [cfg.apiKey] : [];
    let res: UndiciResponse;
    try {
      res = await outboundFetch(
        this.url(cfg, '/chat/completions'),
        {
          method: 'POST',
          headers: this.headers(cfg),
          body: JSON.stringify(body),
          signal: req.signal,
        },
        {
          purpose: req.purpose ?? 'llm_stream',
          providerId: cfg.id,
          providerKind: cfg.kind,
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
        ...parseMaxTokensLimit(text),
      });
    }

    const isHtmlResponse = /\btext\/html\b/i.test(res.headers.get('content-type') ?? '');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const toolAcc = new Map<number, { id?: string; name?: string; argsText: string; extraContent?: Record<string, unknown> }>();
    let usageOut: StreamChunk['usage'];
    let finishReason = 'stop';
    let sawFinishReason: string | null = null;
    let hasTextOrReasoning = false;

    /**
     * ★★ v1.3.0：流的排障快照（评审 3/3 定的方案 C）。
     *
     * 只记「发生了什么」，不存正文。正常轮次这些计数也照记（零成本），
     * 但只有 `empty_completion` 那一侧才决定要不要落库（见 turn.ts）。
     *
     * ★ 关键设计：**滤掉心跳帧再算 tail**。163 秒里上游会发心跳，
     *   按帧数简单淘汰会把 finish_reason / error / usage 挤出去（小克第 2 轮指出）。
     */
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
    /** 只收「有信息量」的帧，且超了就从头部丢（保留离结束最近的现场） */
    const pushTail = (line: string): void => {
      if (debug.tail.length + line.length + 1 <= DEBUG_MAX_CHARS) {
        debug.tail += line + '\n';
        return;
      }
      // 超限：从头部砍掉一半，保证尾巴（最接近出事的时刻）永远在
      const keep = debug.tail.slice(-Math.floor(DEBUG_MAX_CHARS / 2));
      debug.tail = keep + line + '\n';
      tailTruncated = true;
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
          if (sawFinishReason === 'stop' && hasTextOrReasoning && toolAcc.size === 0 && buf.trim().length === 0) {
            pushTail(`[eof-tolerated] finish=${sawFinishReason} err=${sanitizeErrorText(rawMsg, secrets).slice(0, 160)}`);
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
          let json: any;
          try {
            json = JSON.parse(payload);
          } catch {
            debug.badJson += 1;
            pushTail(`[坏 JSON] ${payload.slice(0, 200)}`);
            continue;
          }
          if (json.usage) {
            usageOut = {
              tokens_in: json.usage.prompt_tokens,
              tokens_out: json.usage.completion_tokens,
              cached: json.usage.prompt_tokens_details?.cached_tokens ?? json.usage.cached_tokens,
              model: json.model,
            };
            debug.lastUsage = {
              tokens_in: usageOut.tokens_in,
              tokens_out: usageOut.tokens_out,
              cached: usageOut.cached,
            };
            debug.usefulFrames += 1;
            pushTail(`[usage] ${JSON.stringify(json.usage).slice(0, 300)}`);
          }
          /** ★ 上游的错误帧（有些网关 200 但把 error 塞进 data 里）——必须有现场 */
          if (json.error) {
            debug.usefulFrames += 1;
            pushTail(`[error] ${JSON.stringify(json.error).slice(0, 500)}`);
          }
          const choice = json.choices?.[0];
          if (!choice) {
            /**
             * ★★ 这就是 2026-12-03 21:41 那次「查不出来」的直接原因：
             *   以前这里是 `if (!choice) continue;` —— **一句话不留地跳过**。
             *   如果上游返回了「finish_reason 异常但 choices 为空」，事后完全看不到。
             */
            debug.emptyChoices += 1;
            // 纯 usage 帧（带 usage 没 choices）是正常尾巴，不当作「空 choices」证据
            if (!json.usage) pushTail(`[空 choices] ${payload.slice(0, 300)}`);
            continue;
          }
          debug.usefulFrames += 1;
          const delta = choice.delta ?? {};
          /**
           * ★★ v1.1：**再认一个字段名** `delta.reasoning`。
           *
           *   OpenAI 官方口径是 `reasoning_content`（下面那句），但**很多兼容网关**
           *   （含本项目在用的 open-design）把思考放在 `delta.reasoning` 里。
           *   只认前者的话，那些模型的思考全都进不来 —— 实测最近 60 条 agent 正文只有 5 条带 reasoning，
           *   其中 gemini / glm / gpt / kimi / grok 一个都没有，就是因为它们用这个字段名。
           *
           *   ★ 只加「识别」，**不加请求参数** —— 要不要思考由 `params.reasoning` 决定，这里不掺和。
           *   ★ 两个字段都来了就都吐（极少数网关会重复，重复了也是同一段文本，上层会拼起来；
           *     真出现重复再加去重，现在没有现场证据）。
           */
          const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
          if (reasoningDelta) {
            hasTextOrReasoning = true;
            yield { reasoning: String(reasoningDelta) };
          }
          if (delta.content) {
            hasTextOrReasoning = true;
            yield { delta: String(delta.content) };
          }
          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              let i: number;
              if (typeof tc.index === 'number' && Number.isFinite(tc.index)) {
                i = tc.index;
              } else if (tc.id) {
                let found: number | undefined;
                for (const [slot, existing] of toolAcc) {
                  if (existing.id === tc.id) {
                    found = slot;
                    break;
                  }
                }
                if (found !== undefined) {
                  i = found;
                } else {
                  let next = toolAcc.size;
                  while (toolAcc.has(next)) next += 1;
                  i = next;
                }
              } else {
                i = Math.max(0, toolAcc.size - 1);
              }
              const cur = toolAcc.get(i) ?? { argsText: '' };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.name = tc.function.name;
              if (tc.function?.arguments) cur.argsText += tc.function.arguments;
              const extraContent = mergeExtraContent(undefined, tc.extra_content);
              if (extraContent) {
                cur.extraContent = mergeExtraContent(cur.extraContent, extraContent);
              }
              toolAcc.set(i, cur);
              yield {
                toolCallDelta: {
                  index: i,
                  id: tc.id,
                  name: tc.function?.name,
                  argsText: tc.function?.arguments,
                  ...(extraContent ? { extraContent } : {}),
                },
              };
            }
          }
          if (choice.finish_reason) {
            // ★ 不能在这里 return：开了 stream_options.include_usage 之后，
            //   usage 是在 finish_reason 之后的那一帧（choices 为空）才到的。
            //   早退等于把所有真 provider 的 usage 全丢了（这是实现时踩出来的）。
            finishReason = choice.finish_reason;
            sawFinishReason = String(choice.finish_reason);
          }
        }
      }
      completed = true;
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
    }
    if (usageOut) yield { usage: usageOut };
    /**
     * ★★ v1.3.0：把排障快照交出去。
     *
     * ★ 为什么放在 `done` 之前一个独立帧、而不是塞进 `done`：
     *   turn.ts 里 `done` 的语义是「这一轮 request 结束」，多个地方按它 break；
     *   塞进去就得改所有读 `done` 的地方。单独一帧最不动别人。
     * ★ 空回复**不抛错**（status 是 done），所以这份快照只能走 yield，
     *   不能指望 `ProviderError.detail`（我第一版就写错了，评审小克指出）。
     */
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
      return { ok: false, detail: `${err.code ?? 'ERROR'}: ${err.message}${err.detail ? ` | ${err.detail.slice(0, 200)}` : ''}` };
    }
  }

  async listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const secrets = cfg.apiKey ? [cfg.apiKey] : [];
    let res: Awaited<ReturnType<typeof outboundJson<{ data?: { id: string }[]; models?: { id?: string; name?: string }[] }>>>;
    try {
      res = await outboundJson<{ data?: { id: string }[]; models?: { id?: string; name?: string }[] }>(
        this.modelsUrl(cfg.baseUrl),
        { headers: this.headers(cfg), ...(signal ? { signal } : {}) },
        {
          purpose: 'llm_models',
          providerId: cfg.id,
          providerKind: cfg.kind,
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
    const json = res.json ?? {};
    const list = json.data?.map((d) => d.id) ?? json.models?.map((m) => m.id ?? m.name ?? '') ?? [];
    return list.filter(Boolean);
  }
}

/**
 * ★ v0.21.2：从 400 的错误体里抠出「max_tokens 的合法上限」。
 *
 *  实测 DeepSeek 会回：`Invalid max_tokens value, the valid range of max_tokens is [1, 393216]`。
 *  我们是按 agent 的 `params.max_tokens` 原样发（默认 524288），所以**不带图的轮次也一样 400**——
 *  这个问题以前就存在，只是文字聊天时用户很少把 max_tokens 调那么大；
 *  是「带图就失败」让它暴露出来的。
 *
 *  抓到上限之后由 turn 层自动降档重试一次，别让人去挨个供应商查上限。
 */
export function parseMaxTokensLimit(text: string): { maxTokensLimit?: number } {
  const m = /max_tokens[^\[]{0,60}\[\s*\d+\s*,\s*(\d{2,9})\s*\]/i.exec(String(text ?? ''));
  if (!m) return {};
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? { maxTokensLimit: n } : {};
}

function httpErrorCode(status: number): string {
  if (status === 401) return 'BAD_KEY';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'HTTP';
}

export function parseToolCalls(
  acc: Map<number, { id?: string; name?: string; argsText: string; extraContent?: Record<string, unknown> }>,
): ToolCall[] {
  const out: ToolCall[] = [];
  for (const [i, v] of acc) {
    if (!v.name) continue;
    let args: Record<string, unknown> = {};
    try {
      args = v.argsText ? (JSON.parse(v.argsText) as Record<string, unknown>) : {};
    } catch {
      args = { _raw: v.argsText };
    }
    const extraContent = mergeExtraContent(undefined, v.extraContent);
    out.push({
      id: v.id ?? `call_${i}`,
      name: v.name,
      args,
      ...(extraContent ? { extraContent } : {}),
    });
  }
  return out;
}
