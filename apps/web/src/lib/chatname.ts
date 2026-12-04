// 会话显示名（v0.11）：一处算清楚，别在列表/聊天头/导出各拼一套
//
// ★ 为什么抽成纯函数：
//   同一个规则要在三处用（左栏列表、聊天区标题栏、未来的导出/搜索），
//   各写一遍就一定会漂。抽成纯函数还有个好处：验收脚本能直接 import 它跑断言
//   （HANDOFF 第 ⑤ 条那个老办法：界面逻辑抽纯函数，别只打 API）。
//
// Created by Zhili
// Executive Produced by June
import type { Agent, Chat } from './types.ts';

/**
 * DM 标题的规则（六月 2026-11-20 拍板）：
 *
 *   `「agent名 - 自定义标题」`，没自定义就是纯 agent 名。
 *
 * ★ 为什么把 agent 名放**前面**：
 *   DM 列表里第一眼要找的是「和谁聊」，那个信息不能因为用户改了标题就消失。
 *   自定义标题是补充说明（比如「和知理 - 写 podchat 的那个会话」）。
 *
 * ★ 自定义标题等于 agent 名时**不重复显示**（避免「知理 - 知理」）。
 */
export function dmTitle(agentName: string | undefined, custom: string | null | undefined): string {
  const base = (agentName ?? '私聊').trim() || '私聊';
  const extra = (custom ?? '').trim();
  if (!extra || extra === base) return base;
  return `${base} - ${extra}`;
}

/**
 * 任一 chat 的显示名（列表和标题栏都用它）。
 *
 * @param agents 全量 agent（用来把 members 里的 id 翻译成名字）
 */
export function chatDisplayName(chat: Chat, agents: Agent[]): string {
  if (chat.kind === 'dm') {
    const other = agents.find((a) => chat.members.includes(a.id));
    return dmTitle(other?.name, chat.title);
  }
  return (chat.title ?? '').trim() || '群聊';
}

/** 列出对话里的「对方」（DM 用；群聊返回空） */
export function dmPartner(chat: Chat, agents: Agent[]): Agent | undefined {
  if (chat.kind !== 'dm') return undefined;
  return agents.find((a) => chat.members.includes(a.id));
}
