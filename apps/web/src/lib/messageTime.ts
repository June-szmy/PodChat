// 消息展示时间（v1.17.2 起；v1.17.3 的气泡悬停 / 复制 Markdown 继续复用这里）
//
// 口径（PLAN §2.3 / §2.4）：只有 agent 的「回答显示时刻」取 completedAt（没有就回退 createdAt）；
// user / 系统消息只取 createdAt。按天分组不在这里 —— 仍由 MessageList 按 createdAt / seq 做。
//
// ★ v1.17.3（#3）：格式化也收在这一份纯函数模块里，供气泡组件 / 复制 Markdown / 验收 import：
//   · fmtClock(ts)     = HH:MM:SS（右下角常驻时间）
//   · fmtFullTime(ts)  = YYYY-MM-DD HH:MM:SS（悬停浮层 / title / aria-label，含年份）
//   本地时区、零填充；不再留第二套「无年份」格式。
import type { Message } from './types.ts';

export function displayedAt(msg: Pick<Message, 'senderKind' | 'createdAt' | 'completedAt'>): number {
  return msg.senderKind === 'agent' ? (msg.completedAt ?? msg.createdAt) : msg.createdAt;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** HH:MM:SS（本地时区、零填充） */
export function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** YYYY-MM-DD HH:MM:SS（本地时区、年份 4 位零填充） */
export function fmtFullTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClock(ts)}`;
}
