// 刹车总开关（v0.12）：顶部一个红按钮，按下去所有 agent 立刻闭嘴
//
// ★ 为什么单独一个文件，不塞进 brakes.ts：
//   `brakes.ts` 管的是**每一轮里**的细粒度刹车（抽几人、接几棒、花多少）。
//   这个管的是**整个会话的全局闸**——语义、生命周期、UI 入口都不一样。
//   混在一起的话，"为什么这条消息没被回复"要翻两个文件才说得清。
//
// ★ 设计上唯一拿不定的那件事（写在这里，不再回头问）：
//   **临时覆盖还是持久化？—— 选持久化。**
//
//   理由：如果只是内存态，服务一重启（崩溃、你手动重启、机器重启）刹车就没了，
//   agent 又开始刷屏。**「刹车在重启后失效」是比「刹车忘了关」严重得多的错** ——
//   前者会让事故在你离开键盘的时候重演，后者只是让你多按一次按钮。
//
//   为了缓解「忘了关」，加了可选的自动失效（`until`）。但**默认不过期**：
//   默认过期等于「你以为刹住了，十分钟后它自己又开始了」，那比忘了关更吓人。
//
// Created by Zhili
// Executive Produced by June
import type { ChatRules } from './types.js';

/** 刹车最多挂多久（1 年）。超过这个数的 `until` 当没设，防手滑填个天文数字 */
const MAX_UNTIL_MS = 365 * 24 * 3600 * 1000;

/**
 * 现在是不是刹车状态。
 *
 * @param now 传进来而不是内部取 `Date.now()` —— 验收要能「拨表」验过期。
 */
export function safeModeActive(rules: Pick<ChatRules, 'safe_mode' | 'safe_mode_until'>, now = Date.now()): boolean {
  if (!rules.safe_mode) return false;
  const until = Number(rules.safe_mode_until ?? 0);
  if (!until || !Number.isFinite(until)) return true; // 没设期限 = 一直刹着
  if (until - now > MAX_UNTIL_MS) return true; // 期限离谱（手滑），当没设
  return now < until;
}

/**
 * 打开/关闭刹车。纯函数，返回要写进 `rules_json` 的那几个键。
 *
 * ★ `minutes` 的三档语义：
 *   - `0` 或省略 → **不过期**（默认；只有你手动解除才恢复）
 *   - `> 0`      → 到点自动恢复
 *   - 负数/NaN   → 当 0（不过期），别因为传错就突然变成「下一秒就恢复」
 *
 * ★ 关掉时**把 `until` 和 `reason` 一起清干净**。
 *   只把 `safe_mode` 设成 false、留着旧的 until，会让 UI 显示一个过去的解除时间，
 *   下次打开还可能带着上次的理由 —— 那些残留是排查时的噪声。
 */
export function setSafeMode(
  on: boolean,
  opts: { minutes?: number; reason?: string; now?: number } = {},
): Pick<ChatRules, 'safe_mode' | 'safe_mode_until' | 'safe_mode_reason' | 'safe_mode_at'> {
  const now = opts.now ?? Date.now();
  if (!on) {
    return { safe_mode: false, safe_mode_until: null, safe_mode_reason: '', safe_mode_at: null };
  }
  const raw = Number(opts.minutes ?? 0);
  const minutes = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  return {
    safe_mode: true,
    safe_mode_until: minutes > 0 ? now + minutes * 60_000 : null,
    safe_mode_reason: String(opts.reason ?? '').slice(0, 200),
    safe_mode_at: now,
  };
}

/** 还剩多久自动恢复（毫秒）。不过期返回 null —— UI 靠它显示「还有 8 分钟」 */
export function safeModeRemaining(rules: Pick<ChatRules, 'safe_mode' | 'safe_mode_until'>, now = Date.now()): number | null {
  if (!safeModeActive(rules, now)) return null;
  const until = Number(rules.safe_mode_until ?? 0);
  if (!until || until - now > MAX_UNTIL_MS) return null;
  return Math.max(0, until - now);
}

/**
 * 刹车状态下，用户发的消息该怎么处理。
 *
 * ★ 这条是**这个功能里最容易被设计错的地方**，说明白：
 *
 *   我选择「**消息照常存下来，但不叫任何人**」，而不是「直接拒收」。
 *
 *   理由：拒收等于用户打了半天字被系统吞了 —— 而且他很可能是在
 *   **事故现场想说「都给我停下」**，那句「停下」如果也被吞了，他会以为界面坏了。
 *   存下来之后他解除刹车还能看到自己发过什么，agent 也能在下一轮读到它
 *   （L1 原文窗里那条消息还在）。
 *
 *   ★ 但这带来一个必须显式处理的问题：**积压**。
 *     刹车期间发了 20 条，解除后该不该一次性回 20 条？**不该** —— 那是 token 炸弹。
 *     所以解除时只触发**最新那一条**的回复，其余当历史上下文。
 */
export interface SafeModePolicy {
  /** 还抽不抽人 */
  pick: boolean;
  /** 还自动接龙吗 */
  continue: boolean;
  /** 用户消息存不存 */
  storeUserMessage: boolean;
  /** 要不要给用户一条 system_note 提示 */
  note: string | null;
}

export function safeModePolicy(rules: ChatRules, now = Date.now()): SafeModePolicy {
  if (!safeModeActive(rules, now)) {
    return { pick: true, continue: true, storeUserMessage: true, note: null };
  }
  const left = safeModeRemaining(rules, now);
  const when = left === null ? '手动解除前一直停着' : `还有约 ${Math.max(1, Math.round(left / 60_000))} 分钟自动恢复`;
  return {
    pick: false,
    continue: false,
    // ★ 存，不叫
    storeUserMessage: true,
    note: `🛑 刹车已启用（${when}），这条消息已存下但没有 agent 会回复。点聊天区顶部的红色按钮解除。`,
  };
}
