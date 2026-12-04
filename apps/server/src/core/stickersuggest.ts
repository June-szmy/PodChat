// 让 VLM 给一张图起个表情名（v0.13）
//
// ★ 为什么单开一个 prompt、不复用识图那个：
//   `DEFAULT_VISION_PROMPT` 是「用中文描述这张图片的内容…不超过 100 字」，
//   它会返回一整句话，而这里要的是一个**能当标签用的短词**。
//   复用同一个配置项还有个隐患：用户调识图 prompt 会把表情起名带坏。
//
// ★ 为什么结果**永不自动落库**：VLM 会犯两种静默的错 ——
//     起得太泛（一堆都叫 `[表情]`）→ send_sticker 永远命中第一个
//     起得太长（`[蓝发鲸鱼娘女仆微笑摆手]` 35 字节）→ 模型不会用、还挤上下文
//   两种用户都不会知道为什么。所以只回建议，前端填进输入框让用户改。
//
// Created by Zhili
// Executive Produced by June
import { callVision, visionReady, readVisionConfig } from './vision.js';
import { LABEL_MAX_BYTES, labelBytes, normalizeLabel, unsafeCharIn, validateLabel } from './stickers.js';

/**
 * 起名用的 prompt。
 *
 * ★ 三个规则都是有来由的：
 *   ① 「只要标签不要解释」—— VLM 默认爱写「这张图显示…」，得多说一句拦住；
 *   ② 给两个格式样例 —— 六月给的就是这个口径：[人物+动作] 或 [物品]；
 *   ③ 「不超过 13 个汉字」写成汉字而不是字节 —— 模型不懂 UTF-8 字节，
 *      跟它说「20 字节」它只会瞎猜。**字节校验由代码做**，prompt 里只说人类能理解的口径。
 */
export const STICKER_NAMING_PROMPT =
  '给这张图起一个「表情名」，只要一个标签，不要任何解释。\n' +
  '格式二选一：\n' +
  '- [人物+动作]，例：[鲸鱼娘点头]、[猫捂脸]、[人举手]\n' +
  '- [物品]，例：[鲜花]、[咖啡]、[红包]\n' +
  '规则：\n' +
  '1. 不超过 13 个汉字（连方括号一起）。\n' +
  '2. 只输出标签本身：不要引号、不要句号、不要英文解释、不要换行。\n' +
  '3. 如果这图明显是一个表情包/梗图，优先用 [人物+动作]。\n' +
  '4. 想象不出就只输出 [未知]。';

export interface SuggestResult {
  ok: boolean;
  label: string;
  raw: string;
  /** 模型给的东西被截断/改写过（UI 要提示用户看一眼） */
  truncated: boolean;
  error?: string;
  code?: number;
}

/**
 * 把模型返回的原文洗成一个可用的标签。
 *
 * ★ 这是**防御性**的，不是可选的：模型经常不听话。
 *   实测常见形态：
 *     `[鲸鱼娘点头]`               ← 理想
 *     `标签：[鲸鱼娘点头]`           ← 前面带说明
 *     `[鲸鱼娘点头]。[鲸鱼娘挥手]`    ← 一次给了两个
 *     `[蓝发鲸鱼娘女仆微笑着点点头]`   ← 超长
 */
export function cleanSuggestedLabel(raw: string): { label: string; truncated: boolean } {
  let s = String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();

  // ① 有方括号就取第一个完整的 [ ... ]，把前后的解释扔掉
  const m = /\[[^\]]{1,40}\]/.exec(s);
  if (m) s = m[0];
  else {
    // ② 没方括号：剥掉常见的解释性前后缀
    s = s
      .replace(/^(标签|表情名|名称|答案)[:：]\s*/i, '')
      .replace(/[。．.！!？?，,、；;：:]+$/g, '')
      .trim();
    // 取第一段（模型常写「鲸鱼娘点头，表示同意」）
    s = s.split(/[，,、；;\s]/)[0] ?? s;
  }

  let truncated = false;
  let label = normalizeLabel(s);
  /**
   * ★ v0.13.1：模型返回的东西也要过**同一套结构字符检查**。
   *
   *   以前的顺序是「清洗 → 校验 → 不行就报错」，而校验现在会拒 `#` `<` 这类字符 ——
   *   于是用户看到的是一个「点确认就报错」的建议。既然知道要拒，
   *   不如在这里就剥掉，给人一个能直接用的草稿。
   */
  for (let i = 0; i < 6 && unsafeCharIn(label); i++) {
    const bad = unsafeCharIn(label)!;
    label = label.split(bad).join('');
    truncated = true;
  }
  // ③ 超字节就砍到最后一个完整的汉字（不能在 UTF-8 序列中间截）
  while (labelBytes(label) > LABEL_MAX_BYTES) {
    const inner = label.replace(/^\[|\]$/g, '');
    if (inner.length <= 1) break;
    label = `[${inner.slice(0, inner.length - 1)}]`;
    truncated = true;
  }
  return { label, truncated };
}

/**
 * 真正的起名流程。
 *
 * ★ 失败要**说清楚是哪一种失败**，因为对应三种不同的用户动作：
 *   没配 VLM → 去设置页配
 *   读图失败 → 换个格式重传
 *   模型回了空  → 重试一次或者自己写
 */
export async function suggestStickerLabel(blobHash: string): Promise<SuggestResult> {
  const cfg = readVisionConfig();
  if (!visionReady(cfg)) {
    return { ok: false, label: '', raw: '', truncated: false, code: 400, error: '没配识图模型（设置 → 识图）。配了之后这里能自动起名。' };
  }
  /**
   * ★ 借用 `callVision` 的**取图 + 调模型 + 解析**那条链路，但换 prompt。
   *
   *   `callVision` 读的是全局 `cfg.prompt`，改它会影响并发的识图请求 ——
   *   所以这里用一个临时覆盖：`readVisionConfig()` 是每次读库的，
   *   我们不去改库，而是复用 `callVision` 之后**再起名**？
   *
   *   不行，那要调两次模型。正确做法是 `callVision` 支持传 prompt 覆盖 ——
   *   但它现在的签名没有。所以这里直接走一次独立的请求。
   */
  const r = await callVisionWithPrompt(blobHash, STICKER_NAMING_PROMPT);
  if (!r.ok) {
    return { ok: false, label: '', raw: '', truncated: false, code: 400, error: `识图失败：${r.detail ?? r.failure ?? '未知原因'}` };
  }
  const raw = String(r.text ?? '').trim();
  if (!raw) {
    return { ok: false, label: '', raw, truncated: false, code: 400, error: '模型返回了空内容' };
  }
  const { label, truncated } = cleanSuggestedLabel(raw);
  const v = validateLabel(label);
  if (v.ok === false) {
    // ★ 校验没过也**把原文回给前端**，让用户自己看着改 —— 比只回一个错误有用
    return { ok: false, label, raw, truncated, code: 400, error: `AI 起的名字不能用：${v.error}` };
  }
  return { ok: true, label: v.label, raw, truncated };
}

/** 用自定义 prompt 调一次识图（`callVision` 的 `opts.prompt` 会绕过缓存，不影响并发的识图请求） */
async function callVisionWithPrompt(blobHash: string, prompt: string): Promise<{ ok: boolean; text?: string; detail?: string; failure?: string }> {
  const r = await callVision(blobHash, { prompt });
  return { ok: r.ok, text: r.text, detail: r.detail, failure: r.failure };
}
