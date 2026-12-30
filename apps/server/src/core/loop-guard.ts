// v1.20.3 多跳工具循环防抽风纯函数守卫：正文归一化、同参签名、出站消息投影与 400/422 错误分类
//
// 纯函数模块，零副作用

export const LOOP_REPEAT_TEXT_MIN_CHARS = 24;
export const LOOP_FINAL_DEDUP_MIN_CHARS = 8;
export const REPEAT_TOOL_CALL_LIMIT = 3;
export const HOP_REASONING_REPLAY_MAX_CHARS = 4_096;
export const TURN_REASONING_REPLAY_BUDGET_CHARS = 12_000;

/**
 * 归一化单跳正文用于循环判重：
 * 统一 \r\n / \r 为 \n、将连续空白折叠为单空格、trim，并去除尾部标点前的多余空白，保留实质字符与 Markdown 标记。
 */
export function normalizeSpokenForLoop(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+([。！？!?.,，；;：:…]+)$/u, '$1');
}

/**
 * 仅比对紧邻上一段 spoken[spoken.length - 1] 是否为重复正文。
 */
export function isAdjacentRepeatSpoken(
  text: string,
  spoken: readonly string[],
  minChars = LOOP_REPEAT_TEXT_MIN_CHARS,
): boolean {
  if (spoken.length === 0) return false;
  const norm = normalizeSpokenForLoop(text);
  return norm.length >= minChars && norm === normalizeSpokenForLoop(spoken[spoken.length - 1]!);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      const keys = Object.keys(value as Record<string, unknown>).sort();
      for (const k of keys) {
        const v = (value as Record<string, unknown>)[k];
        if (v !== undefined) {
          out[k] = canonicalizeValue(v);
        }
      }
      return out;
    }
  }
  return value;
}

/**
 * 为本跳工具调用生成顺序无关、键序稳定的规范签名；
 * 空调用或任意调用参数解析失败（argsOk === false）时返回 null。
 */
export function canonicalToolSignature(
  calls: ReadonlyArray<{ name: string; args?: unknown; argsOk?: boolean }>,
): string | null {
  if (calls.length === 0) return null;
  const parts: string[] = [];
  for (const c of calls) {
    if (c.argsOk === false) return null;
    const canonicalArgs = c.args === undefined ? '{}' : (JSON.stringify(canonicalizeValue(c.args)) ?? 'null');
    parts.push(`${c.name}:${canonicalArgs}`);
  }
  parts.sort();
  return parts.join('\n');
}

/**
 * 出站消息投影：stripReasoning 为 false 时零拷贝原样返回；
 * 为 true 时返回浅拷贝数组并剥离含 reasoningContent 元素的该字段，绝不修改原数组或原对象。
 */
export function projectMessagesForHop<T extends { reasoningContent?: string }>(
  messages: T[],
  stripReasoning: boolean,
): T[] {
  if (!stripReasoning) return messages;
  return messages.map((m) => {
    if (m.reasoningContent === undefined) return m;
    const { reasoningContent: _rc, ...rest } = m;
    return rest as T;
  });
}

export function isContextLengthError(text: string): boolean {
  return /context_length|maximum context|too many tokens|prompt.*too long|input.*too long|exceeds.*context/i.test(text);
}

export function isToolChoiceRejectError(text: string): boolean {
  return !isContextLengthError(text) && /tool_choice|function_call|functionCallingConfig|unsupported.*none|invalid.*tool/i.test(text);
}

export function isReasoningReplayRejectError(text: string): boolean {
  return !isContextLengthError(text) && /reasoning_content/i.test(text);
}

export function isGeminiFunctionResponsePartsRejectError(text: string): boolean {
  return (
    !isContextLengthError(text) &&
    /Unknown name \\?["']parts\\?["']|function_response\.parts|functionResponse\.parts|invalid.*functionResponse.*parts/i.test(text)
  );
}

export function isPayloadTooLargeError(status: number | undefined, text: string): boolean {
  if (status === 413) return true;
  return (
    status === 400 &&
    !isContextLengthError(text) &&
    /payload.*size|request.*too large|exceeds.*limit|entity too large|body.*too large|too large/i.test(text)
  );
}

export function isGenericSchemaRejectError(text: string): boolean {
  return (
    !isContextLengthError(text) &&
    /extra_forbidden|unrecognized|unknown (field|property|parameter)|additional properties/i.test(text)
  );
}

export interface Downgrade400Input {
  errText: string;
  reasoningReplayDisabled: boolean;
  toolChoiceNoneDisabled: boolean;
  hopSentReasoning: boolean;
  sentToolChoiceNone: boolean;
}

export interface Downgrade400Decision {
  flipReason: boolean;
  flipTool: boolean;
}

/**
 * 双单调粘滞开关 400/422 降级状态转移判定。
 */
export function decide400Downgrade(input: Downgrade400Input): Downgrade400Decision {
  if (isContextLengthError(input.errText)) {
    return { flipReason: false, flipTool: false };
  }
  const specificTool = isToolChoiceRejectError(input.errText);
  const specificReason = isReasoningReplayRejectError(input.errText);
  const genericSchema = isGenericSchemaRejectError(input.errText) && !specificTool && !specificReason;
  const flipReason = !input.reasoningReplayDisabled && input.hopSentReasoning && (specificReason || genericSchema);
  const flipTool = !input.toolChoiceNoneDisabled && input.sentToolChoiceNone && (specificTool || genericSchema);
  return { flipReason, flipTool };
}
