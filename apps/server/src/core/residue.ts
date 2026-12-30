// 工具调用残渣：把「网关没解析成 tool_calls、当正文吐出来」的模板串挡在落库之前。
//
// 为什么要有这个文件（2026-12-07 现场）：
//   走 open-design 中转的 `glm-5.3-flash`，网关没把 GLM 的原生调用解析成 `tool_calls`，
//   把 GLM 自己的模板当正文返回，PodChat 只认 `tool_calls`，于是这 35 token 原样进了群：
//     body.text = memory_search<arg_key>query</arg_key><arg_value>…</arg_value></tool_call>
//   证据：消息 01M98DRWS000BRZSXDAR5BTG62（吐槽区 seq 25，usage.tokens_out = 35）。
//
// 口径（PLAN-20261208-v1.7.4 §2.1，两轮评审改过的）：
//   ① 取最早出现的 marker；代码围栏与行内代码里的命中**不算**（模型讲解这类模板很常见）
//   ② 切点前的正文，先剥掉尾部裸工具名（`memory_search` 这种）和空白 ——
//      只从标签切会把工具名孤零零留在正文里，既不是空正文、也进不了 empty_completion（猫猫第一轮）
//   ③ 剥完必须以句末标点收尾才保留前缀，否则整条丢 —— 半句前缀（「我先查一下」）和残渣一样难看（小嘎第一轮）
//   ④ 不重试：同一网关同一请求会得到同一坨，重发是白烧钱；重试交给界面按钮
//
// ★ 这层只挡「别看」的那一步，不解析回 tool_calls（那要接工具执行 / 预算 / 上下文回灌，另出设计稿）。
//
// Created by Zhili
// Executive Produced by June

/** 会被当正文吐出来的模板开闭标签（GLM 那一套为主；顺序无关，取最早出现的那个） */
export const RESIDUE_MARKERS: readonly string[] = [
  '<tool_call>',
  '</tool_call>',
  '<arg_key>',
  '</arg_key>',
  '<arg_value>',
  '</arg_value>',
];

/** 句末标点：全角主用，半角补英文（小嘎第一轮要求；英文半句也要挡住） */
const SENT_END = new Set(['。', '！', '？', '…', '~', '」', '』', '）', ')', '.', '!', '?']);

/**
 * ★★ v1.9.2：连续第几次吐残渣才算「系统性」。
 *
 * 一次残渣可能只是网关偶发；同一 chat + 同一 agent 连到 3 次，基本可以断定
 * 「这条链路/这个模型把工具调用当正文吐」，界面上就不该再让人逐条猜。
 */
export const RESIDUE_ALERT_STREAK = 3;

/**
 * ★★ v1.9.2：连续残渣计数（纯函数，进程内状态由调用方存）。
 *
 * 命中 → 上一次 + 1；没命中 → 归零。**不做上限**：第 4、5 次比第 3 次更值得看，
 * 只是告警只在跨过阈值那一响打一次（见 `turn.ts` 的接线）。
 */
export function streakAfter(prev: number, hit: boolean): number {
  return hit ? Math.max(0, prev) + 1 : 0;
}

export type ResidueCut = {
  /** 命中的标记 */
  marker: string;
  /** 切点在**原正文**里的下标 */
  at: number;
  /** 丢掉的字数（原正文长度 − 保留长度） */
  dropped: number;
  /** 切点前的正文是否被保留（false = 整条丢） */
  keptPrefix: boolean;
  /** 保留下来的前缀（keptPrefix=false 时是空串） */
  prefix: string;
  /** 切点附近最多 120 字，只给排查看 */
  preview: string;
};

export type StripResult = { text: string; cut: ResidueCut | null };

/**
 * 标出哪些下标落在「代码」里：``` 围栏整段，以及同一行里的成对反引号。
 *
 * ★ 未闭合的反引号**不**当代码（宁可把它当正文，也别因为少一个 ` 就把后面的真残渣放过去）。
 * ★ v1.10.0（R2b）：导出为 `buildCodeMask`，供 `stripToolResidue` 与 `parseToolResidue` 共用（零漂移）。
 */
export function buildCodeMask(input: string): Uint8Array {
  const mask = new Uint8Array(input.length);
  let inFence = false;
  let lineStart = 0;
  for (let i = 0; i <= input.length; i++) {
    const atEnd = i === input.length;
    if (!atEnd && input[i] !== '\n') continue;
    const line = input.slice(lineStart, i);
    const isFenceLine = line.trimStart().startsWith('```');
    if (isFenceLine) {
      // 围栏这一行整行算代码，并翻转状态
      for (let j = lineStart; j < i; j++) mask[j] = 1;
      inFence = !inFence;
    } else if (inFence) {
      for (let j = lineStart; j < i; j++) mask[j] = 1;
    } else {
      // 行内代码：成对反引号之间算代码
      let open = -1;
      for (let j = lineStart; j < i; j++) {
        if (input[j] !== '`') continue;
        if (open < 0) open = j;
        else {
          for (let k = open; k <= j; k++) mask[k] = 1;
          open = -1;
        }
      }
    }
    lineStart = i + 1;
  }
  return mask;
}

/** 最早的、且不在代码里的 marker 下标；没有就返回 null（供 `stripToolResidue` 与 `parseToolResidue` 共用） */
export function findFirstMarker(input: string, mask: Uint8Array): { at: number; marker: string } | null {
  let best: { at: number; marker: string } | null = null;
  for (const marker of RESIDUE_MARKERS) {
    let from = 0;
    for (;;) {
      const idx = input.indexOf(marker, from);
      if (idx < 0) break;
      if (!mask[idx]) {
        if (!best || idx < best.at) best = { at: idx, marker };
        break; // 同一个 marker 只需要最早的那一处
      }
      from = idx + 1;
    }
  }
  return best;
}

function isIdentCharCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95;
}

function isIdentStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/**
 * ★★ v1.10.0（R2b）：从切点 `markerAt` 往前提取安全前缀与紧贴切点的尾部裸工具名（严格 O(N) 线性）。
 *
 *   与 `stripToolResidue` 100% 同口径：
 *     1) 对 `input.slice(0, markerAt)` 先剥尾部空白；
 *     2) 线性匹配尾部裸工具名 `[A-Za-z_][A-Za-z0-9_]*$`，记录 `trailingToolName` 与原串起始下标 `toolNameStart`；
 *     3) 剥掉工具名后再剥尾部空白，仅末字符落在 `SENT_END` 内才保留 `safePrefix`。
 */
export function splitResiduePrefix(
  input: string,
  markerAt: number,
): { safePrefix: string; keptPrefix: boolean; trailingToolName: string; toolNameStart: number } {
  const trimmed = input.slice(0, markerAt).trimEnd();
  const end = trimmed.length;
  let scan = end;
  while (scan > 0 && isIdentCharCode(trimmed.charCodeAt(scan - 1))) {
    scan--;
  }
  while (scan < end && !isIdentStartCode(trimmed.charCodeAt(scan))) {
    scan++;
  }
  const hasTool = scan < end;
  const trailingToolName = hasTool ? trimmed.slice(scan, end) : '';
  const toolNameStart = hasTool ? scan : markerAt;
  const prefix = (hasTool ? trimmed.slice(0, scan) : trimmed).trimEnd();
  const keptPrefix = prefix.length > 0 && SENT_END.has(prefix.slice(-1));
  const safePrefix = keptPrefix ? prefix : '';
  return { safePrefix, keptPrefix, trailingToolName, toolNameStart };
}

export interface StreamResidueGuard {
  /** 喂入下一段流式 delta；返回 true 表示目前安全可推给前端，false 表示已命中残渣、后续不再推送 */
  feed(delta: string): boolean;
  /** 当前跳是否已经命中残渣 */
  readonly hit: boolean;
  /** 重置状态，供下一跳复用 */
  reset(): void;
}

const MAX_MARKER_LEN = Math.max(...RESIDUE_MARKERS.map((m) => m.length));

function endsWithResidueMarker(buf: string): boolean {
  for (const m of RESIDUE_MARKERS) {
    if (buf.endsWith(m)) return true;
  }
  return false;
}

/**
 * ★★ v1.9.4（R2a）：流式残渣增量守卫 —— 把每 chunk 全文重扫的 O(N²) 收口成严格 O(N)。
 *
 * 与 `stripToolResidue` 保持同一口径：
 *   · ``` 代码围栏整段豁免（跨 chunk 的开闭围栏也认）
 *   · 同行成对反引号 `` `…` `` 豁免；未闭合的反引号到行尾时失效（里面的 marker 在换行处触发）
 *   · 跨 chunk 切开的 marker（例如 `<arg_` + `key>`）靠 12 字滑动尾巴检出
 *   · 一旦命中，后续所有 chunk 均 O(1) 返回 false，直到 `reset()`
 */
export function createStreamResidueGuard(): StreamResidueGuard {
  let hit = false;
  let inFence = false;
  let atLineStart = true;
  let fenceTicks = 0;
  let isFenceLine = false;
  let inInline = false;
  let tail = '';
  let inlineTail = '';
  let inlineHasMarker = false;

  const reset = (): void => {
    hit = false;
    inFence = false;
    atLineStart = true;
    fenceTicks = 0;
    isFenceLine = false;
    inInline = false;
    tail = '';
    inlineTail = '';
    inlineHasMarker = false;
  };

  const pushPlainChar = (ch: string): void => {
    tail = tail.length >= MAX_MARKER_LEN ? tail.slice(-(MAX_MARKER_LEN - 1)) + ch : tail + ch;
    if (ch === '>' && endsWithResidueMarker(tail)) hit = true;
  };

  const pushInlineChar = (ch: string): void => {
    if (inlineHasMarker) return;
    inlineTail = inlineTail.length >= MAX_MARKER_LEN ? inlineTail.slice(-(MAX_MARKER_LEN - 1)) + ch : inlineTail + ch;
    if (ch === '>' && endsWithResidueMarker(inlineTail)) inlineHasMarker = true;
  };

  const flushLeadingTicks = (): void => {
    const ticks = fenceTicks;
    fenceTicks = 0;
    if (ticks === 0 || inFence) return;
    // 1 个反引号 = 打开行内代码；2 个反引号 = 空行内代码（一开一闭）
    if (ticks === 1) {
      inInline = true;
      inlineTail = '';
      inlineHasMarker = false;
      tail = '';
    }
  };

  const feed = (delta: string): boolean => {
    if (hit) return false;
    if (!delta) return true;

    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i]!;

      if (ch === '\n') {
        if (atLineStart && fenceTicks > 0) flushLeadingTicks();
        // 行尾仍处于未闭合反引号内：按 codeMask 口径不算代码，补判刚才攒到的 marker
        if (!inFence && !isFenceLine && inInline && inlineHasMarker) {
          hit = true;
          return false;
        }
        atLineStart = true;
        fenceTicks = 0;
        isFenceLine = false;
        inInline = false;
        inlineTail = '';
        inlineHasMarker = false;
        if (!inFence) pushPlainChar('\n');
        continue;
      }

      if (isFenceLine) continue;

      if (atLineStart) {
        if (fenceTicks === 0 && (ch === ' ' || ch === '\t' || ch === '\r')) {
          if (!inFence) pushPlainChar(ch);
          continue;
        }
        if (ch === '`') {
          fenceTicks++;
          if (fenceTicks === 3) {
            isFenceLine = true;
            inFence = !inFence;
            atLineStart = false;
            fenceTicks = 0;
            inInline = false;
            tail = '';
            inlineTail = '';
            inlineHasMarker = false;
          }
          continue;
        }
        atLineStart = false;
        if (fenceTicks > 0) flushLeadingTicks();
      }

      if (inFence) continue;

      if (ch === '`') {
        if (inInline) {
          inInline = false;
          inlineTail = '';
          inlineHasMarker = false;
          tail = '';
        } else {
          inInline = true;
          inlineTail = '';
          inlineHasMarker = false;
          tail = '';
        }
        continue;
      }

      if (inInline) {
        pushInlineChar(ch);
      } else {
        pushPlainChar(ch);
        if (hit) return false;
      }
    }

    return !hit;
  };

  return {
    feed,
    get hit() {
      return hit;
    },
    reset,
  };
}

/**
 * 切掉正文里的工具调用残渣。
 *
 * 返回 `{ text, cut }`：`cut === null` 表示没命中（正文原样返回，连空白都不动）。
 */
export function stripToolResidue(input: string): StripResult {
  if (!input || !input.includes('<')) return { text: input, cut: null };
  const hit = findFirstMarker(input, buildCodeMask(input));
  if (!hit) return { text: input, cut: null };

  // ②③ 与 parseToolResidue 共用同一套前缀裁切逻辑（零漂移）
  const { safePrefix: text, keptPrefix } = splitResiduePrefix(input, hit.at);

  const from = Math.max(0, hit.at - 40);
  const preview = input.slice(from, hit.at + 80).trim().slice(0, 120);

  return {
    text,
    cut: {
      marker: hit.marker,
      at: hit.at,
      dropped: input.length - text.length,
      keptPrefix,
      prefix: text,
      preview,
    },
  };
}

// ================================================================
// v1.22.2：剥离模型在正文开头仿冒的上下文历史时间戳（及流式零闪现过滤器）
// ================================================================

const LEADING_PROMPT_TS_UNIT =
  '[ \\t]*\\[\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}(?::\\d{2})?(?:\\s*(?:→|->)\\s*(?:\\d{4}-\\d{2}-\\d{2}[ T])?\\d{2}:\\d{2}(?::\\d{2})?)?\\][ \\t]*(?:\\r?\\n)*';
const LEADING_PROMPT_TS_RE = new RegExp(`^(?:${LEADING_PROMPT_TS_UNIT})+`);
const TS_BRACKET_RE =
  /^\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*(?:→|->)\s*(?:\d{4}-\d{2}-\d{2}[ T])?\d{2}:\d{2}(?::\d{2})?)?\]$/;
const MAX_LEAD_WS = 64;
const MAX_TS_BODY_LEN = 64;

/**
 * 精准剥离文本开头（`^` 锚定）由模型仿冒的系统时间戳前缀。
 * 支持多层连续套娃、前置水平空白与尾随空格/换行；绝不误伤正文中间时间戳或非时间戳方括号。
 */
export function stripLeadingPromptTimestamp(text: string): string {
  if (!text) return text;
  return text.replace(LEADING_PROMPT_TS_RE, '');
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function canBeTimestampBodyPrefix(body: string): boolean {
  if (body.length > MAX_TS_BODY_LEN) return false;
  const headLen = Math.min(body.length, 16);
  for (let i = 0; i < headLen; i++) {
    const ch = body[i]!;
    if (i === 4 || i === 7) {
      if (ch !== '-') return false;
    } else if (i === 10) {
      if (ch !== ' ' && ch !== 'T') return false;
    } else if (i === 13) {
      if (ch !== ':') return false;
    } else if (!isAsciiDigit(body.charCodeAt(i))) {
      return false;
    }
  }
  if (body.length > 16) {
    for (let i = 16; i < body.length; i++) {
      const ch = body[i]!;
      const code = body.charCodeAt(i);
      if (
        !isAsciiDigit(code) &&
        ch !== '-' &&
        ch !== ':' &&
        ch !== 'T' &&
        ch !== '→' &&
        ch !== '>' &&
        ch !== ' ' &&
        ch !== '\t' &&
        ch !== '\r' &&
        ch !== '\n'
      ) {
        return false;
      }
    }
  }
  return true;
}

export interface LeadingTimestampFilter {
  feed(delta: string): string;
  flush(): string;
}

/**
 * 流式零闪现前置时间戳过滤器（严格 O(1) 空间，普通正文 0 延迟直通）。
 * 任意切片粒度下的 `feed + flush` 拼接结果与 `stripLeadingPromptTimestamp(fullText)` 逐字符一致。
 */
export function createLeadingTimestampFilter(): LeadingTimestampFilter {
  type State = 'lead_ws' | 'in_bracket' | 'after_ts_ws' | 'after_ts_nl' | 'after_ts_cr' | 'done';
  let state: State = 'lead_ws';
  let buf = '';
  let bracketStart = 0;

  const feed = (delta: string): string => {
    if (!delta) return '';
    if (state === 'done') return delta;

    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i]!;

      if (state === 'lead_ws') {
        if (ch === ' ' || ch === '\t') {
          buf += ch;
          if (buf.length >= MAX_LEAD_WS) {
            const out = buf + delta.slice(i + 1);
            buf = '';
            state = 'done';
            return out;
          }
          continue;
        }
        if (ch === '[') {
          bracketStart = buf.length;
          buf += '[';
          state = 'in_bracket';
          continue;
        }
        const out = buf + delta.slice(i);
        buf = '';
        state = 'done';
        return out;
      }

      if (state === 'in_bracket') {
        if (ch === ']') {
          buf += ']';
          if (TS_BRACKET_RE.test(buf.slice(bracketStart))) {
            buf = '';
            bracketStart = 0;
            state = 'after_ts_ws';
            continue;
          }
          const out = buf + delta.slice(i + 1);
          buf = '';
          state = 'done';
          return out;
        }
        buf += ch;
        const body = buf.slice(bracketStart + 1);
        if (!canBeTimestampBodyPrefix(body)) {
          const out = buf + delta.slice(i + 1);
          buf = '';
          state = 'done';
          return out;
        }
        continue;
      }

      if (state === 'after_ts_ws') {
        if (ch === ' ' || ch === '\t') continue;
        if (ch === '\n') {
          state = 'after_ts_nl';
          continue;
        }
        if (ch === '\r') {
          buf = '\r';
          state = 'after_ts_cr';
          continue;
        }
        if (ch === '[') {
          buf = '[';
          bracketStart = 0;
          state = 'in_bracket';
          continue;
        }
        state = 'done';
        return delta.slice(i);
      }

      if (state === 'after_ts_nl') {
        if (ch === '\n') continue;
        if (ch === '\r') {
          buf = '\r';
          state = 'after_ts_cr';
          continue;
        }
        if (ch === ' ' || ch === '\t') {
          buf = ch;
          state = 'lead_ws';
          continue;
        }
        if (ch === '[') {
          buf = '[';
          bracketStart = 0;
          state = 'in_bracket';
          continue;
        }
        state = 'done';
        return delta.slice(i);
      }

      if (state === 'after_ts_cr') {
        if (ch === '\n') {
          buf = '';
          state = 'after_ts_nl';
          continue;
        }
        const out = buf + delta.slice(i);
        buf = '';
        state = 'done';
        return out;
      }
    }

    return '';
  };

  const flush = (): string => {
    if (state === 'done') return '';
    const out = buf ? stripLeadingPromptTimestamp(buf) : '';
    buf = '';
    state = 'done';
    return out;
  };

  return { feed, flush };
}
