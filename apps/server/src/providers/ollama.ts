// ollama adapter：冒烟测试路径（次路径，非产品默认，DESIGN §2.7）
// tools 能力按模型名判定：保守给 text-protocol，只有已知支持的家族给 native
//
// Created by Zhili
// Executive Produced by June
import { ProviderError, renderSystemText } from './types.js';
import type { Adapter, Capabilities, ChatMessage, ProviderConfig, StreamChunk, StreamRequest, ToolSchema } from './types.js';
import { OutboundError, outboundFetch, outboundJson, sanitizeErrorText, sanitizeUrlForLog, type UndiciResponse } from '../core/outbound.js';

const NATIVE_TOOL_FAMILIES = [/qwen2?\.?5/i, /qwen3/i, /llama3\.[123]/i, /mistral/i, /deepseek/i, /devstral/i, /command-r/i];

function toolsFor(model: string): Capabilities['tools'] {
  return NATIVE_TOOL_FAMILIES.some((re) => re.test(model)) ? 'native' : 'text-protocol';
}

export function toOllamaMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'system') {
      return { role: 'system', content: renderSystemText(m) };
    }
    // ★ v0.21：带图的 content part → ollama 的 `images`（纯 base64，不带 data: 前缀）
    if (Array.isArray(m.content)) {
      const texts: string[] = [];
      const images: string[] = [];
      for (const p of m.content) {
        if (p.type === 'text') texts.push(p.text);
        else if (p.type === 'image_url') {
          const url = p.image_url.url;
          images.push(url.startsWith('data:') ? url.slice(url.indexOf(',') + 1) : url);
        } else if (p.type === 'video_inline' || p.type === 'video_file_uri') {
          texts.push('[视频附件：当前协议不支持原生视频直传]');
        }
      }
      return { role: m.role, content: texts.join('\n'), ...(images.length ? { images } : {}) };
    }
    return { role: m.role === 'tool' ? 'tool' : m.role, content: m.content };
  });
}

/** 保守的 num_predict 下限：推理模型光思考就能吃掉 200+ token，给太小会得到空正文 */
const MIN_PREDICT_FOR_REASONING = 600;

/** 是否是需要长思考预算的推理模型 */
function isReasoningModel(model: string): boolean {
  return /deepseek-r1|qwen3|qwq|marco-o1|reasoning|think/i.test(model);
}

function toOllamaTools(tools: ToolSchema[] | undefined): unknown {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export class OllamaAdapter implements Adapter {
  readonly kind = 'ollama';
  readonly capabilities: Capabilities = {
    tools: 'native',
    jsonSchema: true,
    systemRole: true,
    streamUsage: true,
    promptCache: 'none',
    contextWindow: 32768,
    maxOutput: 4096,
    // ★ v0.21：ollama 走 message 上的 images 字段
    imageParts: true,
    /**
     * ★★ 2026-11-26：**ollama 不开原生 tool role**。
     *
     *   ollama 的 `/api/chat` 对 `role:'tool'` 的支持按版本/模型差异很大
     *   （老版本直接忽略 tool 消息、把结果当空气；有的模型会 400）。
     *   而这条路径本来只是「本机冒烟」，不是产品默认 —— **保守优先，继续走文本回灌**。
     *   等哪天 ollama 这条真要用起来，再按版本实测打开。
     */
    nativeToolRole: false,
  };

  /** ★ 按模型名细化能力（DESIGN §2.8） */
  capsFor(model: string): Capabilities {
    return { ...this.capabilities, tools: toolsFor(model) };
  }

  private base(cfg: ProviderConfig): string {
    return (cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  }

  async *stream(req: StreamRequest, cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown> {
    const caps = this.capsFor(req.model);
    // ★ 推理模型必须给足思考预算，否则正文被思考吃光（实测 num_predict=80 时空回复）
    let numPredict = req.params?.max_tokens;
    if (isReasoningModel(req.model)) {
      numPredict = Math.max(numPredict ?? 0, MIN_PREDICT_FOR_REASONING);
    }
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOllamaMessages(req.messages),
      stream: true,
      options: {
        ...(req.params?.temperature !== undefined ? { temperature: req.params.temperature } : {}),
        ...(req.params?.top_p !== undefined ? { top_p: req.params.top_p } : {}),
        ...(numPredict !== undefined ? { num_predict: numPredict } : {}),
      },
    };
    if (caps.tools === 'native' && req.toolChoice !== 'none') {
      const tools = toOllamaTools(req.tools);
      if (tools) body.tools = tools;
    }

    let res: UndiciResponse;
    try {
      res = await outboundFetch(
        `${this.base(cfg)}/api/chat`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: req.signal,
        },
        {
          purpose: req.purpose ?? 'llm_stream',
          providerId: cfg.id,
          providerKind: 'ollama',
          ...(req.timeoutMs ? { timeoutMs: req.timeoutMs } : {}),
        },
      );
    } catch (e) {
      const safeBase = sanitizeUrlForLog(this.base(cfg));
      if (e instanceof OutboundError) {
        if (e.code === 'ABORTED') throw new ProviderError('ABORTED', '用户中断', { retryable: false });
        const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
        throw new ProviderError(mappedCode, `连不上 Ollama（${safeBase}）：${e.message}`, { retryable: e.retryable });
      }
      const err = e as Error & { name?: string };
      if (err.name === 'AbortError' || req.signal?.aborted) throw new ProviderError('ABORTED', '用户中断', { retryable: false });
      throw new ProviderError('NETWORK', `连不上 Ollama（${safeBase}）：${sanitizeErrorText(err.message)}`);
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new ProviderError(res.status === 404 ? 'NO_MODEL' : 'HTTP', `Ollama 返回 ${res.status}`, {
        status: res.status,
        detail: sanitizeErrorText(text.slice(0, 400)),
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let tokensIn = 0;
    let tokensOut = 0;
    let completed = false;

    try {
      while (true) {
        let chunk: { done: boolean; value?: Uint8Array };
        try {
          chunk = await reader.read();
        } catch (e) {
          const err = e as Error & { name?: string };
          if (err.name === 'AbortError' || req.signal?.aborted) throw new ProviderError('ABORTED', '用户中断', { retryable: false });
          throw new ProviderError('STREAM', `读 Ollama 流失败：${sanitizeErrorText(err.message)}`);
        }
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let json: any;
          try {
            json = JSON.parse(line);
          } catch {
            continue;
          }
          const msg = json.message ?? {};
          // ★ 推理模型（deepseek-r1 等）把思维链放在 message.thinking 里，
          //   不收就把「思考完的正文」当成空回复；这里转成 reasoning 通道（DESIGN §10.4 可折叠思考块）
          if (msg.thinking) yield { reasoning: String(msg.thinking) };
          if (msg.content) yield { delta: String(msg.content) };
          if (msg.tool_calls?.length) {
            for (let i = 0; i < msg.tool_calls.length; i++) {
              const tc = msg.tool_calls[i];
              yield {
                toolCallDelta: {
                  index: i,
                  id: `ollama_${Date.now()}_${i}`,
                  name: tc.function?.name,
                  argsText: JSON.stringify(tc.function?.arguments ?? {}),
                },
              };
            }
          }
          if (typeof json.prompt_eval_count === 'number') tokensIn = json.prompt_eval_count;
          if (typeof json.eval_count === 'number') tokensOut = json.eval_count;
          if (json.done) {
            completed = true;
            yield { usage: { tokens_in: tokensIn, tokens_out: tokensOut, model: req.model } };
            yield { done: true, finishReason: json.done_reason || 'stop' };
            return;
          }
        }
      }
      completed = true;
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => undefined);
      }
    }
    yield { usage: { tokens_in: tokensIn, tokens_out: tokensOut, model: req.model } };
    yield { done: true, finishReason: 'stop' };
  }

  async listModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    let res: Awaited<ReturnType<typeof outboundJson<{ models?: { name: string }[] }>>>;
    try {
      res = await outboundJson<{ models?: { name: string }[] }>(
        `${this.base(cfg)}/api/tags`,
        signal ? { signal } : undefined,
        {
          purpose: 'llm_models',
          providerId: cfg.id,
          providerKind: 'ollama',
          timeoutMs: 10_000,
        },
      );
    } catch (e) {
      if (e instanceof OutboundError) {
        if (e.code === 'ABORTED') throw new ProviderError('ABORTED', '用户中断', { retryable: false });
        const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
        throw new ProviderError(mappedCode, `连不上 Ollama：${e.message}`, { retryable: e.retryable });
      }
      throw new ProviderError('NETWORK', `连不上 Ollama：${sanitizeErrorText((e as Error).message)}`);
    }
    if (!res.ok) throw new ProviderError('HTTP', `Ollama 返回 ${res.status}`);
    const json = res.json ?? {};
    return (json.models ?? []).map((m) => m.name).filter(Boolean);
  }

  async test(cfg: ProviderConfig): Promise<{ ok: boolean; detail: string; models?: string[] }> {
    try {
      const models = await this.listModels(cfg);
      if (models.length === 0) return { ok: true, detail: 'Ollama 可达，但一个模型都没 pull', models: [] };
      return { ok: true, detail: `Ollama 可达，${models.length} 个模型：${models.slice(0, 5).join(', ')}`, models };
    } catch (e) {
      const err = e as ProviderError;
      return { ok: false, detail: `${err.code}: ${err.message}` };
    }
  }
}
