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
 */
function codeMask(s: string): Uint8Array {
  const mask = new Uint8Array(s.length);
  let inFence = false;
  let lineStart = 0;
  for (let i = 0; i <= s.length; i++) {
    const atEnd = i === s.length;
    if (!atEnd && s[i] !== '\n') continue;
    const line = s.slice(lineStart, i);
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
        if (s[j] !== '`') continue;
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

/** 最早的、且不在代码里的 marker 下标；没有就 -1 */
function firstMarker(s: string, mask: Uint8Array): { at: number; marker: string } | null {
  let best: { at: number; marker: string } | null = null;
  for (const marker of RESIDUE_MARKERS) {
    let from = 0;
    for (;;) {
      const idx = s.indexOf(marker, from);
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

/**
 * 切掉正文里的工具调用残渣。
 *
 * 返回 `{ text, cut }`：`cut === null` 表示没命中（正文原样返回，连空白都不动）。
 */
export function stripToolResidue(input: string): StripResult {
  if (!input || !input.includes('<')) return { text: input, cut: null };
  const hit = firstMarker(input, codeMask(input));
  if (!hit) return { text: input, cut: null };

  // ② 剥尾部裸工具名 + 空白
  let prefix = input.slice(0, hit.at).replace(/\s+$/, '');
  prefix = prefix.replace(/[A-Za-z_][A-Za-z0-9_]*$/, '').replace(/\s+$/, '');

  // ③ 句末标点才保留，否则整条丢
  const keptPrefix = prefix.length > 0 && SENT_END.has(prefix.slice(-1));
  const text = keptPrefix ? prefix : '';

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
