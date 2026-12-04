// 写目标（「这条消息发到哪一段」）的纯函数（v0.21.16）
//
// Created by Zhili
// Executive Produced by June
//
// ★ 为什么单独一个文件、而不是塞进 store.ts：
//   验收脚本要直接 import 这几个判据跑断言（不依赖浏览器），
//   和 `lib/timeline.ts` / `lib/rail.ts` 同一个理由。
//
// ★★ 为什么写目标**不能**复用 `sessionFilter`：
//   「看哪一段」和「写进哪一段」是两件事。压在一个值里，翻一眼旧段历史就会把下一句话写错地方
//   —— 而屏幕上还看不出来。v0.21.11 把 `null` 拆成三态那次是同一课：
//   **一个值背两个意思时，只改默认值必然有一边坏。**

/** 当前写目标。★ 带 `chatId`：切会话之后残留的段 id 自然失效，不用逐处清 */
export type WriteTarget = { chatId: string; sessionId: string } | null;

/**
 * 取出「这一条消息该带上的 sessionId」。
 *
 * ★ 只有 target 属于**当前 chat** 才算数 —— 拿 A chat 的段 id 发 B chat，服务端会回 400。
 *   这里提前拦住，比让用户看到一个英文错误码强。
 */
export function resolveWriteSessionId(target: WriteTarget, chatId: string | null | undefined): string | null {
  if (!target || !chatId) return null;
  if (target.chatId !== chatId) return null;
  return target.sessionId;
}

/** 会话段里这一段「摘要锚点之后还剩几条原文」（服务端 `listSessions()` 给的 `after_anchor`） */
export interface AnchorStats {
  summary?: string | null;
  after_anchor?: number | null;
}

/**
 * 这一段的摘要是不是已经把原文吃得差不多了 —— 点「在这段里继续」时该提醒一次。
 *
 * ★★ 判据用**绝对值**，不用比例：
 *   L1 的预算是 `floor(window × 0.75 × 0.5)`（200k 窗口约 75k token），
 *   `after_anchor = 20` 条短消息照样全装得下，**根本没退化**。
 *   真信号是它接近 0 —— 实测 live 库 14 个归档段就是 0。
 *
 * ★ 阈值 2 是拍的，但验收把 0 / 2 / 3 的边界钉死了（`accept-send-target` 第 2 条）。
 * ★ 不用 token 估算：那要再写一份预算计算，就是「同一个数字两个来源」。
 */
export function shouldWarnAnchorTail(s: AnchorStats): boolean {
  if (!s.summary) return false;
  return (s.after_anchor ?? 0) <= 2;
}

/** 提示文案（n=0 单独一句，别让人觉得「只剩 0 条」是故障） */
export function anchorTailHint(s: AnchorStats): string {
  const n = s.after_anchor ?? 0;
  if (n <= 0) return '这段已有摘要，接着写时模型主要依据摘要（原文已全进摘要）';
  return `这段已有摘要，接着写时模型主要依据摘要（原文只剩 ${n} 条）`;
}

/**
 * 「将发到：xxx」那一行里显示的段名。
 * ★ 找不到就回一个能让人看懂的说法，别显示空字符串（那行会变成「将发到：」）。
 */
export function writeTargetLabel(target: { sessionId: string; title?: string | null } | null): string {
  if (!target) return '';
  const t = (target.title ?? '').trim();
  return t || '（这段没有标题）';
}

/** 最新 active 段 id（和后端 `activeSession()` 同口径：`started_at` 最大，同值用 id 兜底） */
export function newestActiveId(sessions: { id: string; status: string; started_at: number }[]): string | null {
  let best: { id: string; started_at: number } | null = null;
  for (const s of sessions) {
    if (s.status !== 'active') continue;
    if (!best || s.started_at > best.started_at || (s.started_at === best.started_at && s.id > best.id)) {
      best = { id: s.id, started_at: s.started_at };
    }
  }
  return best?.id ?? null;
}
