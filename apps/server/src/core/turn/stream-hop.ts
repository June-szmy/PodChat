// 单跳流式消费 + 增量残渣守卫 + 工具参数解析（R2a 从 core/turn.ts 抽离）
//
// Created by Zhili
// Executive Produced by June
import { mergeExtraContent } from '../../providers/openai.js';
import type { Adapter, ChatMessage, ProviderConfig, ProviderOpaqueBlock, StreamDebug, ToolSchema } from '../../providers/types.js';
import type { Usage } from '../types.js';
import { emit } from '../bus.js';
import { HOP_REASONING_REPLAY_MAX_CHARS } from '../loop-guard.js';
import { createLeadingTimestampFilter, createStreamResidueGuard, stripLeadingPromptTimestamp } from '../residue.js';
import { parseTextProtocol } from '../tools.js';
import type { ParsedToolCall } from './types.js';

export interface HopAccumulator {
  text: string;
  reasoning: string;
  hopReasoningRaw: string;
  rawToolAcc: Map<number, { id?: string; name?: string; argsText: string; extraContent?: Record<string, unknown> }>;
  providerBlocks: ProviderOpaqueBlock[];
  roundUsage: Usage | null;
  lastFinishReason: string | null;
  streamDebug: StreamDebug | null;
}

export interface StreamHopOptions {
  adapter: Adapter;
  providerRow: ProviderConfig;
  chatId: string;
  msgId: string;
  model: string;
  messages: ChatMessage[] | unknown[];
  tools: ToolSchema[] | undefined;
  toolChoice?: 'auto' | 'none' | 'omit';
  disableGeminiFunctionResponseParts?: boolean;
  params: Record<string, unknown>;
  signal: AbortSignal;
  toolMode: 'native' | 'text-protocol' | 'none';
  /** 由调用方传入的本跳累加器：即使中途断流/超时抛异常，已吐出的部分正文与思考也保留在里面 */
  acc: HopAccumulator;
}

export interface StreamHopResult {
  toolCalls: ParsedToolCall[];
  providerBlocks: ProviderOpaqueBlock[];
}

/**
 * 执行单次模型流式请求：消费 chunk、按增量守卫推送 delta、汇总 usage 与 tool_calls。
 *
 * ★ 残渣守卫走 `createStreamResidueGuard()`（严格 O(N)），不再每 chunk 对整段正文重跑 `stripToolResidue`。
 */
export async function runStreamHop(opts: StreamHopOptions): Promise<StreamHopResult> {
  const {
    adapter,
    providerRow,
    chatId,
    msgId,
    model,
    messages,
    tools,
    toolChoice,
    disableGeminiFunctionResponseParts,
    params,
    signal,
    toolMode,
    acc,
  } = opts;
  acc.lastFinishReason = null;
  acc.roundUsage = null;
  acc.providerBlocks = [];
  acc.hopReasoningRaw = '';
  const residueGuard = createStreamResidueGuard();
  const tsFilter = createLeadingTimestampFilter();
  let residueStopped = false;

  const req = {
    model,
    messages: messages as never,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    ...(disableGeminiFunctionResponseParts ? { disableGeminiFunctionResponseParts: true } : {}),
    params,
    signal,
  };

  for await (const chunk of adapter.stream(req, providerRow)) {
    if (signal.aborted) break;
    if (chunk.delta) {
      acc.text += chunk.delta;
      /**
       * ★★ v1.7.4 / v1.9.4：残渣命中后**不再往前端推**后续 delta。
       *
       *   v1.9.4（R2a）改为增量守卫 `createStreamResidueGuard()`：单跳内 O(N) 扫描，
       *   已经推出去的那一小段（最多到 marker）会在 `message` 事件里被落库正文整条覆盖
       *   （`apps/web/src/lib/store.ts` 的 `case 'message'` 是整条替换）。
       *   ★ 不改 `text` 累积：定稿处统一切，流这一层只管「别再吐」。
       */
      if (residueGuard.feed(chunk.delta)) {
        const out = tsFilter.feed(chunk.delta);
        if (out) emit({ t: 'stream', chatId, msgId, delta: out, channel: 'text' });
      } else {
        residueStopped = true;
      }
    }
    if (chunk.reasoning) {
      acc.reasoning += chunk.reasoning;
      if (acc.hopReasoningRaw.length < HOP_REASONING_REPLAY_MAX_CHARS) {
        acc.hopReasoningRaw += chunk.reasoning.slice(0, HOP_REASONING_REPLAY_MAX_CHARS - acc.hopReasoningRaw.length);
      }
      emit({ t: 'stream', chatId, msgId, delta: chunk.reasoning, channel: 'reasoning' });
    }
    if (chunk.toolCallDelta) {
      const i = chunk.toolCallDelta.index;
      const cur = acc.rawToolAcc.get(i) ?? { argsText: '' };
      if (chunk.toolCallDelta.id) cur.id = chunk.toolCallDelta.id;
      if (chunk.toolCallDelta.name) cur.name = chunk.toolCallDelta.name;
      if (chunk.toolCallDelta.argsText) cur.argsText += chunk.toolCallDelta.argsText;
      if (chunk.toolCallDelta.extraContent) {
        const merged = mergeExtraContent(cur.extraContent, chunk.toolCallDelta.extraContent);
        if (merged) cur.extraContent = merged;
      }
      acc.rawToolAcc.set(i, cur);
    }
    if (chunk.providerBlock) {
      acc.providerBlocks.push(chunk.providerBlock);
    }
    if (chunk.finishReason) acc.lastFinishReason = chunk.finishReason;
    /**
     * ★★ v1.3.0：接住 adapter 交上来的排障快照（评审方案 C）。
     *
     * ★ 为什么是**覆盖**不是累加：一次 request 一份快照，多轮工具循环时
     *   **最后一轮**才是「这一轮到底怎么结束的」的那个现场。
     */
    if (chunk.debug) acc.streamDebug = chunk.debug;
    if (chunk.usage) {
      /**
       * ★★ 2026-11-25：这里是**覆盖本轮**，不是累加。
       *   同一个流里发多次 usage 帧时，后到的覆盖先到的（有些供应商会补发一次完整值）。
       */
      acc.roundUsage = {
        ...(acc.roundUsage ?? {}),
        model: chunk.usage.model ?? model,
        tokens_in: chunk.usage.tokens_in,
        tokens_out: chunk.usage.tokens_out,
        cached: chunk.usage.cached,
        ...(chunk.usage.tokens_cache_write !== undefined ? { tokens_cache_write: chunk.usage.tokens_cache_write } : {}),
      };
    }
  }

  if (!residueStopped && !signal.aborted) {
    const tail = tsFilter.flush();
    if (tail) emit({ t: 'stream', chatId, msgId, delta: tail, channel: 'text' });
  }

  // 工具调用
  let toolCalls: ParsedToolCall[] = [...acc.rawToolAcc.values()]
    .filter((v) => v.name)
    .map((v, i) => {
      const parsed = parseToolArgs(v.argsText);
      return {
        id: v.id ?? `call_${i}`,
        name: v.name as string,
        args: parsed.ok ? parsed.args : {},
        /** ★ v0.15.1：参数没解析出来 ≠ 空参数。以前两者被混成同一个 `{}`，于是报「路径为空」 */
        argsOk: parsed.ok,
        argsChars: v.argsText.length,
        ...(v.extraContent ? { extraContent: v.extraContent } : {}),
      };
    });

  if (acc.text) {
    acc.text = stripLeadingPromptTimestamp(acc.text);
  }

  // text-protocol 降级：从正文里抠 <tool> 块
  if (toolMode === 'text-protocol' && acc.text) {
    const parsed = parseTextProtocol(acc.text);
    if (parsed.calls.length) {
      acc.text = parsed.cleanText;
      toolCalls = parsed.calls.map((c, i) => ({ id: `txt_${i}`, name: c.name, args: c.args, argsOk: true, argsChars: 0 }));
    }
  }

  return { toolCalls, providerBlocks: [...acc.providerBlocks] };
}

/** 把一个 request 的消耗并进 turn 总额（undefined 字段当 0，不动其它字段） */
export function addUsage(base: Usage | null, add: Usage | null): Usage | null {
  if (!add) return base;
  if (!base) return { ...add };
  const hasCacheWrite = base.tokens_cache_write !== undefined || add.tokens_cache_write !== undefined;
  return {
    ...base,
    model: add.model ?? base.model,
    tokens_in: (base.tokens_in ?? 0) + (add.tokens_in ?? 0),
    tokens_out: (base.tokens_out ?? 0) + (add.tokens_out ?? 0),
    cached: (base.cached ?? 0) + (add.cached ?? 0),
    ...(hasCacheWrite ? { tokens_cache_write: (base.tokens_cache_write ?? 0) + (add.tokens_cache_write ?? 0) } : {}),
  };
}

/**
 * ★ v0.15.1：严格解析工具参数。
 *
 *   以前是 `safeJson()` —— 解析失败也返回 `{}`，于是「模型吐坏了」和「模型真的没给参数」
 *   在工具层完全一样，最后报出来的是「路径为空。**要读文件**就给 self/xxx.md」（文案还是复制错的）。
 *   实测小克三轮 `write_file` 全栽在这上面。
 */
export function parseToolArgs(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false } {
  const s = (raw ?? '').trim();
  if (!s) return { ok: true, args: {} };
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object' && !Array.isArray(v)) return { ok: true, args: v as Record<string, unknown> };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * ★★ v1.3.0：把流的排障快照翻成**一句人话**，放在 `raw_tail.summary` 最前面。
 *
 * 为什么要有它：`raw_tail` 里是一堆计数和原文，debug 面板第一眼看不懂。
 * 这段把「最可能的病因」直接说出来，省掉「先读三行数字再自己推」那一步。
 *
 * 判据按可能性排（2026-12-03 那次实测推出来的）：
 *   ① 一帧都没收到 → 上游连上了但什么都没给（或立刻掐了）
 *   ② 收到帧但全是空 choices → 上游接了请求、跑了、但 choices 是空的
 *   ③ 有正常帧但没有 finish_reason → 流被提前切断，没正常收尾
 *   ④ 坏 JSON 多 → 上游回了非 SSE 格式的东西（常见于网关报错页）
 */
export function describeStreamDebug(d: StreamDebug): string {
  if (d.frames === 0) return '一帧都没收到（上游连上了但没吐任何 data: 帧）';
  if (d.usefulFrames === 0 && d.emptyChoices > 0) {
    return `收到 ${d.frames} 帧但全是空 choices（上游接了请求、跑了，但没给内容）`;
  }
  if (!d.finishReason) return `收到 ${d.frames} 帧但流被提前切断（没有 finish_reason）`;
  if (d.badJson > 0 && d.badJson >= d.usefulFrames) {
    return `收到 ${d.frames} 帧但大多不是合法 SSE（解析失败 ${d.badJson} 帧）`;
  }
  return `收到 ${d.frames} 帧（有效 ${d.usefulFrames}），finish=${d.finishReason}，但正文为空`;
}
