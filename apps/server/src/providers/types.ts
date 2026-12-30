// Provider adapter 契约 + 能力矩阵（DESIGN §2.8）
//
// Created by Zhili
// Executive Produced by June
import type { ProxyPoolRetireFn } from '../core/outbound.js';

export type ToolCapability = 'native' | 'text-protocol' | 'none';
export type PromptCache = 'explicit' | 'auto' | 'none';

export interface Capabilities {
  tools: ToolCapability;
  jsonSchema: boolean;
  systemRole: boolean;
  /** 流式最后一帧是否给 usage（记账要用） */
  streamUsage: boolean;
  promptCache: PromptCache;
  contextWindow: number;
  maxOutput: number;
  /**
   * ★ v0.21：这个 adapter 会不会把图片 content part 真的发出去。
   *   self/both 档要带原图，光看模型 `supports_vision` 不够 —— adapter 不会转就是「配了不生效」。
   */
  imageParts: boolean;
  /** ★ v1.21.0：这个 adapter 是否支持原生视频 content part（一期仅测试/支持原生协议的 adapter 为 true） */
  videoParts?: boolean;
  /**
   * ★★ 2026-11-26：会不会接受**原生工具回灌** —— `assistant.tool_calls` + 一条 `role:'tool'`。
   *
   *   以前（v0.21.9 及之前）所有 provider 都走「把工具调用伪装成纯文本」那条路：
   *   `assistant: "（调用工具）"` + `user: "【工具结果】…"`。后果是连跑 5~6 轮之后，
   *   模型会**照抄这个格式**、把「（调用工具）」当正文吐出来（六月 11-25 实测）。
   *
   *   ★ 为什么做成能力位而不是全局开关：标准 OpenAI 协议认这套，但**不是每家都认**
   *     （ollama 的 tool role 版本差异大，接不上会 400）。所以逐 provider 声明，
   *     不认的继续走文本回灌，行为一点不变。
   */
  nativeToolRole: boolean;
}

export const DEFAULT_CAPS: Capabilities = {
  tools: 'native',
  jsonSchema: true,
  systemRole: true,
  streamUsage: true,
  promptCache: 'none',
  contextWindow: 32768,
  maxOutput: 4096,
  imageParts: false,
  videoParts: false,
  /** ★ 默认**不开**：没声明的 provider 一律走文本回灌（保守） */
  nativeToolRole: false,
};

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** 厂商扩展元数据（如 Google AI Studio OpenAI 兼容层的 `extra_content.google.thought_signature`） */
  extraContent?: Record<string, unknown>;
}

/**
 * ★ v0.21 多模态 content part。
 *   openai-compat 用 `{type:'image_url',image_url:{url:'data:...'}}`；
 *   ollama 不用 part，走 message 上的 `images: [b64]`（在 ollama adapter 里转换）。
 */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'video_inline'; mime: string; data: string }
  | { type: 'video_file_uri'; mime: string; fileUri: string };

/** 厂商原生多跳内容块（如 Anthropic thinking.signature / redacted_thinking、Gemini thoughtSignature），仅用于当前 turn 内存回灌，绝不落库 */
export type ProviderOpaqueBlock =
  | { provider: 'anthropic'; block: Record<string, unknown> }
  | { provider: 'gemini'; part: Record<string, unknown> };

/** ★ v1.17.6：system 消息的静/动态分块（[0] 静态可缓存，[1] 动态不缓存） */
export interface SystemPart {
  text: string;
  cache?: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** 纯文本是常态；self/both 档带图时是 part 数组 */
  content: string | ContentPart[];
  /** ★ v1.17.6：system 消息分块唯一真源；改动须经由 makeSystemMessage / appendSystemDynamic / updateSystemDynamic */
  systemParts?: SystemPart[];
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  /** 仅用于当前 turn 内存多跳回灌，绝不落库 */
  providerBlocks?: ProviderOpaqueBlock[];
  /** ★ v1.20.3：openai-compat 同轮多跳思考回传缓冲，仅用于当前 turn 内存，绝不落库 */
  reasoningContent?: string;
  /** ★ v1.22.3：单条 role:'tool' 关联的多模态媒体回灌部件，仅用于当前 turn 内存，绝不落库 */
  mediaParts?: ContentPart[];
}

function extractPlainText(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

/** 统一读取 system 消息纯文本：优先由 systemParts 派生，保证各 Provider 出站逐字节等价 */
export function renderSystemText(msg: ChatMessage): string {
  if (msg.systemParts?.length) {
    return msg.systemParts
      .map((p) => p.text)
      .filter((t) => t.trim().length > 0)
      .join('\n\n');
  }
  return extractPlainText(msg.content);
}

/** 以 systemParts 为唯一真源构建单条 role:'system' 消息，并派生同步 content */
export function makeSystemMessage(staticText: string, dynamicText?: string): ChatMessage {
  const parts: SystemPart[] = [{ text: staticText, cache: true }];
  const dyn = dynamicText?.trim() ?? '';
  if (dyn) {
    parts.push({ text: dyn, cache: false });
  }
  const msg: ChatMessage = {
    role: 'system',
    content: '',
    systemParts: parts,
  };
  msg.content = renderSystemText(msg);
  return msg;
}

/** 向 system 消息的动态块（systemParts[1]）追加内容；无动态块时按需新建，绝不落进静态块 [0] */
export function appendSystemDynamic(msg: ChatMessage, extra: string): void {
  const trimmed = extra.trim();
  if (!trimmed) return;
  if (!msg.systemParts?.length) {
    const base = extractPlainText(msg.content);
    msg.systemParts = [{ text: base, cache: true }];
  }
  if (msg.systemParts.length < 2) {
    msg.systemParts.push({ text: trimmed, cache: false });
  } else {
    const cur = msg.systemParts[1]!.text.trim();
    msg.systemParts[1] = { text: cur ? `${cur}\n\n${trimmed}` : trimmed, cache: false };
  }
  msg.content = renderSystemText(msg);
}

/** 原地改写 system 消息的动态块（systemParts[1]）；结果为空时删除 [1] 避免发空 block，绝不触碰静态块 [0] */
export function updateSystemDynamic(msg: ChatMessage, updater: (cur: string) => string): void {
  if (!msg.systemParts?.length) {
    const base = extractPlainText(msg.content);
    msg.systemParts = [{ text: base, cache: true }];
  }
  const cur = msg.systemParts[1]?.text ?? '';
  const next = updater(cur).trim();
  if (next) {
    msg.systemParts[1] = { text: next, cache: false };
  } else if (msg.systemParts.length > 1) {
    msg.systemParts.splice(1, 1);
  }
  msg.content = renderSystemText(msg);
}

export interface GenerateParams {
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  /**
   * 思考等级：映射到各家 reasoning 参数；不支持的忽略。
   * ★ v0.19.1：从枚举放宽成字符串，允许用户填自定义值（如 `minimal` / `xhigh`）。
   *   各家认不认是供应商的事，适配器只负责把原文塞进 `reasoning_effort`。
   */
  reasoning?: string;
}

export interface StreamRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  params?: GenerateParams;
  signal?: AbortSignal;
  /** 出站用途标记（默认 'llm_stream'；识图/视频 VLM 复用原生 adapter 时传 'vision' / 'video_vlm'） */
  purpose?: 'llm_stream' | 'vision' | 'video_vlm';
  /** 可选单次出站超时覆盖（ms） */
  timeoutMs?: number;
  /** ★ v1.20.3：单跳工具调用策略（'omit' 专供 400 降级后彻底省略 tool_choice 字段） */
  toolChoice?: 'auto' | 'none' | 'omit';
  /** ★ v1.22.3：Gemini 400 Unknown name "parts" 单次降级开关（剥离 functionResponse.parts 并改写降级回执） */
  disableGeminiFunctionResponseParts?: boolean;
}

export interface StreamChunk {
  delta?: string;
  reasoning?: string;
  toolCallDelta?: { index: number; id?: string; name?: string; argsText?: string; extraContent?: Record<string, unknown> };
  providerBlock?: ProviderOpaqueBlock;
  usage?: { tokens_in?: number; tokens_out?: number; cached?: number; tokens_cache_write?: number; model?: string };
  done?: boolean;
  finishReason?: string;
  /**
   * ★★ v1.3.0（评审 3/3 定的方案 C）：**流结束时的排障快照**，只在异常轮次落库。
   *
   * 为什么需要它（2026-12-03 21:41 那次真事故）：
   * 猫猫那条 `empty_completion` 记的是 `latency_ms=163157`、`tokens_in=0`、`tokens_out=0`，
   * 而供应商账单确实扣了钱。**库里没有任何现场**，只能确定「等了两分半、上游返回空」，
   * 分不清是安全拦截 / 空 choices / 连接被切。
   *
   * 根因：200 响应是流式消费的，`openai.ts` 读完一块解析完就丢，
   * 且 `if (!choice) continue` 对空 choices 帧**一句话不留**。
   *
   * ★ 为什么不是「把整个 SSE 存下来」：正常轮次几百帧，全留会把库撑爆
   *   （`messages` 现在才 15 MB）。所以只留**关键帧 + 计数**，且有 8 KB 硬上限。
   *
   * ★ 为什么要滤心跳：163 秒里上游会发心跳帧，按帧数简单淘汰会把
   *   `finish_reason` / `error` / `usage` 这些**真正有用的帧挤出去**（小克第 2 轮指出）。
   */
  debug?: StreamDebug;
}

/** 流的排障快照（只描述「发生了什么」，不存正文） */
export interface StreamDebug {
  /** 总帧数（含心跳、含空 choices） */
  frames: number;
  /** 非心跳、非空 choices 的有效帧数 */
  usefulFrames: number;
  /** 首个有效字节的耗时（ms）；一帧都没有就是 null —— 这条最能区分「连上了但没内容」和「没连上」 */
  firstByteMs: number | null;
  /** 空 choices 的帧数 —— ★ 最可能的一种病因，单独计数 */
  emptyChoices: number;
  /** 解析失败的帧数 */
  badJson: number;
  /** 最后看到的 finish_reason */
  finishReason: string | null;
  /** 上游最后一次给的 usage（哪怕上层没用上） */
  lastUsage: { tokens_in?: number; tokens_out?: number; cached?: number } | null;
  /** 关键帧原文（最多 8 KB，滤掉心跳） */
  tail: string;
  /** tail 是否被截断过 */
  truncated?: boolean;
}

export interface ProviderConfig {
  id: string;
  kind: string;
  baseUrl: string;
  apiKey: string | null;
  extra: Record<string, unknown>;
}

export interface Adapter {
  readonly kind: string;
  readonly capabilities: Capabilities;
  /** 单轮流式生成（异步迭代） */
  stream(req: StreamRequest, cfg: ProviderConfig): AsyncGenerator<StreamChunk, void, unknown>;
  /** 连通性测试 */
  test(cfg: ProviderConfig): Promise<{ ok: boolean; detail: string; models?: string[] }>;
  /** 拉模型列表 */
  listModels?(cfg: ProviderConfig, signal?: AbortSignal): Promise<string[]>;
}

/**
 * provider 侧的统一错误。
 *
 * ★ 2026-11-27（v0.21.13）：**删掉了 `retriable` 字段**。
 *   它从 v0.15 起只有赋值、全库零读取，而 `shouldAutoRetry()` 压根不存在 ——
 *   v0.21.5 只做到「错误可见 + 手动续写/重试」。留着它等于骗下一个读代码的人
 *   「这里已经有自动重试了」。
 *   真要自动重试时，判据要收在 `shouldAutoRetry()` 里，配「可注入的失败测试」+
 *   重试次数 / 退避 / 可见性设计，到那时再把字段加回来。
 */
export class ProviderError extends Error {
  code: string;
  status?: number;
  detail?: string;
  /**
   * ★ v0.21.2：供应商在 400 里报的 `max_tokens` 上限（`valid range is [1, N]`）。
   *   adapter 解析出来塞这儿，turn 层据此自动降档重试一次 —— 不用人肉去猜每家上限。
   */
  maxTokensLimit?: number;
  /** ★ v1.11.0（R3a）：来自 OutboundError 的不可重试配置/策略错误（false 时禁止用途档回退或重试） */
  retryable?: boolean;
  /** ★ v1.22.4：请求级 CAS 代理池淘汰句柄（只读、不可枚举，不进序列化/日志） */
  readonly retireProxyPool?: ProxyPoolRetireFn;
  constructor(
    code: string,
    message: string,
    opts: {
      status?: number;
      detail?: string;
      maxTokensLimit?: number;
      retryable?: boolean;
      retireProxyPool?: ProxyPoolRetireFn;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.status = opts.status;
    this.detail = opts.detail;
    this.maxTokensLimit = opts.maxTokensLimit;
    this.retryable = opts.retryable;
    if (opts.retireProxyPool !== undefined) {
      Object.defineProperty(this, 'retireProxyPool', {
        value: opts.retireProxyPool,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
  }
}

export type StreamReadErrorKind = 'abort' | 'timeout' | 'transport' | 'other';

const STREAM_TIMEOUT_CODES = new Set([
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ETIMEDOUT',
]);
const STREAM_TIMEOUT_NAMES = new Set([
  'BodyTimeoutError',
  'HeadersTimeoutError',
  'ConnectTimeoutError',
  'TimeoutError',
]);
const STREAM_TRANSPORT_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_HTTP2_GOAWAY_SESSION',
]);
const STREAM_TRANSPORT_NAMES = new Set([
  'SocketError',
  'ClientClosedError',
  'ClientDestroyedError',
]);

/**
 * 读流错误四分类纯函数（v1.22.4）：
 * 沿 err 及最多 5 层 cause 链（Set 防循环引用）收集每层 name 与 code，
 * 全局按严格优先级 abort > timeout > transport > other 裁决。
 */
export function classifyStreamReadError(err: unknown, signal?: AbortSignal): StreamReadErrorKind {
  if (signal?.aborted) return 'abort';

  let sawTimeout = false;
  let sawTransport = false;
  const visited = new Set<unknown>();
  let cur: unknown = err;

  for (let depth = 0; depth <= 5 && cur != null; depth++) {
    if (typeof cur !== 'object') break;
    if (visited.has(cur)) break;
    visited.add(cur);

    const rec = cur as { name?: unknown; code?: unknown; cause?: unknown };
    const name = typeof rec.name === 'string' ? rec.name : '';
    const code = typeof rec.code === 'string' ? rec.code : '';

    if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED') {
      return 'abort';
    }
    if (STREAM_TIMEOUT_CODES.has(code) || STREAM_TIMEOUT_NAMES.has(name)) {
      sawTimeout = true;
    }
    if (STREAM_TRANSPORT_CODES.has(code) || STREAM_TRANSPORT_NAMES.has(name)) {
      sawTransport = true;
    }

    cur = rec.cause;
  }

  if (sawTimeout) return 'timeout';
  if (sawTransport) return 'transport';
  return 'other';
}
