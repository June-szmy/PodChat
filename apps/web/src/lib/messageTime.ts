// 消息展示时间（v1.17.2 起；v1.17.3 的气泡悬停 / 复制 Markdown 继续复用这里）
//
// 口径（PLAN §2.3 / §2.4）：只有 agent 的「回答显示时刻」取 completedAt（没有就回退 createdAt）；
// user / 系统消息只取 createdAt。按天分组不在这里 —— 仍由 MessageList 按 createdAt / seq 做。
import type { Message } from './types.ts';

export function displayedAt(msg: Pick<Message, 'senderKind' | 'createdAt' | 'completedAt'>): number {
  return msg.senderKind === 'agent' ? (msg.completedAt ?? msg.createdAt) : msg.createdAt;
}
