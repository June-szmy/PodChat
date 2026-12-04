// 续写的两个纯函数：**「它到底写出来多少字」** 与 **「再续一次大概花多少」**
//
// Created by Zhili
// Executive Produced by June
import type { MessageBody } from './types.js';

/**
 * ★★ v0.21.5：零输出失败时，turn 会把一句「（生成失败：CODE …）」塞进 `body.text`
 *   当**给人看的占位**。那句话不是模型写的 —— 数「已经说到第几字」时必须把它剥掉，
 *   否则「一个字都没出来」会被算成 40 多字，界面上就会说「上游在第 69 字后断开」，
 *   续写按钮也跟着误开（实测踩到：accept-continue 第一版就红在这）。
 */
export const ERROR_PLACEHOLDER_PREFIX = '（生成失败：';

/**
 * ★ v0.21.5：手动续写时，把上一条回复的**结尾**这么多字再贴一遍。
 *   太长没意义（L1 里本来就有全文），太短接不上（一句话断在半句里，模型得靠猜语气）。
 */
export const CONTINUE_TAIL_CHARS = 1200;

/**
 * v0.21.18：v0.21.17 的「合并整轮正文」会把占位句拼到**中间**，
 *   `startsWith` 只能处理「整条就是占位句」的老形状。这里补两档：
 *     ① 老数据（合并进来、没有 `error.note`）：从最后一个空行后的「（生成失败：」剥到结尾；
 *     ② 新数据：`body.text` 本来就不含占位句，`error.note` 只用来兜「万一有人手动拼回去」。
 */
const LEGACY_PLACEHOLDER_TAIL = '\n\n（生成失败：';

/** 这条消息**真正由模型产出**的正文（剥掉失败的占位句） */
export function realProducedText(
  body: (Pick<MessageBody, 'text'> & { error?: { note?: string } }) | { text?: string; error?: { note?: string } },
): string {
  let t = String(body?.text ?? '');
  if (t.startsWith(ERROR_PLACEHOLDER_PREFIX)) return '';
  const note = body?.error?.note;
  if (note && t.endsWith(note)) t = t.slice(0, t.length - note.length);
  const tail = t.lastIndexOf(LEGACY_PLACEHOLDER_TAIL);
  if (tail > 0) t = t.slice(0, tail);
  return t.replace(/\s+$/, '');
}

/**
 * ★ v0.21.5：续写大概再花多少 token（只用来在按钮上标一个「约」）。
 *
 * 口径：
 *   · **输入**要重发一遍整段上下文 —— 用上一条实际报回来的 `tokens_in` 最准（同一轮、同一份上下文）；
 *     没有 usage（那个 provider 不回 usage）就按正文长度估，宁可说小不说大。
 *   · **输出**按「再写一遍已经写过的长度」估 —— 断流通常断在半路，剩下的不会比已写的更多。
 *   ★ 前端 `apps/web/src/lib/continuecost.ts` 是同一套规则的镜像，
 *     `accept-continue` 里有一条断言同输入同输出（防漂）。
 */
export function estimateContinueTokens(input: { text: string; tokensIn?: number | null }): number {
  const t = input.text ?? '';
  let cjk = 0;
  let other = 0;
  for (const ch of t) {
    if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) cjk++;
    else other++;
  }
  const rough = Math.ceil(cjk * 0.7 + other / 4);
  const estIn = input.tokensIn && input.tokensIn > 0 ? input.tokensIn : rough;
  const estOut = Math.max(1, rough);
  return estIn + estOut;
}
