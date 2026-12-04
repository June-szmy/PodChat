// v0.21.5：续写的花费估算（**纯函数**，服务端一份、前端一份，两边必须给同一个数）
//
// 为什么单独一个文件：
//   ① 按钮上要标「约再花 N tokens」，这个数得在前端算（不能让点一下才知道多少钱）；
//   ② 服务端也要在回执里给同一个数 —— 两边各写一遍就会漂，所以规则写成一份纯函数 + 一条比对断言
//      （accept-continue 里同时喂同一组输入，两边算出来必须相等）。
//
// 口径（和 server 的 estimateContinueTokens 一致）：
//   · 输入：优先用上一条实际报回来的 tokens_in（同一份上下文要重发一遍）；没有就按正文长度估
//   · 输出：按「把已经写过的再写一遍」估 —— 断流多半断在半路，剩下的不会更多
//
// Created by Zhili
// Executive Produced by June

/** 中文按 0.7 token/字、其余按 4 字符 1 token（和 context.estimateTokens 同一套系数） */
export function roughTokens(text: string): number {
  const t = text ?? '';
  if (!t) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of t) {
    if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.7 + other / 4);
}

export function estimateContinueTokens(input: { text: string; tokensIn?: number | null }): number {
  const rough = roughTokens(input.text ?? '');
  const estIn = input.tokensIn && input.tokensIn > 0 ? input.tokensIn : rough;
  const estOut = Math.max(1, rough);
  return estIn + estOut;
}

/** 按钮上的「约 1.2k tokens」这种写法（不显示精确值：这是个估的数，越精确越骗人） */
export function formatTokenEstimate(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '约 ? tokens';
  if (n < 1000) return `约 ${Math.round(n / 50) * 50} tokens`;
  return `约 ${(n / 1000).toFixed(1)}k tokens`;
}
