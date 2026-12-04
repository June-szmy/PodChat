// 自动摘要总开关 + 单会话三态解析（2026-12-01）
//
// ★ 为什么单独一个模块：`chatRules()` 在 repo，`summarize.ts` 又要读它，
//   把「全局默认」和「单会话覆盖」放在这里，两条路都只认这一个入口，避免各算各的。
//
// ★ 只影响**自动触发**；手动「立即摘要」永远可用（用户明确点的，不该被开关挡住）。
import { chatRules, getChat, getSetting, setSetting } from './repo.js';

const KEY = 'memory.summary_auto';

/** 全局默认：没设过 = 开（和以前行为一致） */
export function readSummaryAuto(): boolean {
  const row = getSetting(KEY);
  if (!row?.plain) return true;
  return row.plain === '1' || row.plain === 'true';
}

export function writeSummaryAuto(enabled: boolean): boolean {
  setSetting(KEY, { plain: enabled ? '1' : '0' });
  return enabled;
}

/**
 * 单会话三态 → 实际开不开。
 *   `on` / `off` 强制；`inherit`（默认）跟全局。
 *   chat 不存在时按「开」处理（不因为查不到就静默关掉后台摘要）。
 */
export function summaryEnabled(chatId: string): boolean {
  const chat = getChat(chatId);
  if (!chat) return true;
  const mode = chatRules(chat).summary_mode;
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return readSummaryAuto();
}
