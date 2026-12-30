// 未读数实时广播：提交后重算并经事件总线推送 { t: 'unread', chatId, count }
//
// Created by Zhili
// Executive Produced by June
import { emit } from './bus.js';
import { unreadCount } from './repo.js';

const USER_ID = 'user:june';

/**
 * 读取人类侧当前真实未读数并广播 `{ t: 'unread', chatId, count }`。
 * ★ 调用铁律：必须在对应 DB 写入提交（commit）之后调用，确保客户端收到推送后立刻查 `/api/unread` 一致。
 */
export function emitUnread(chatId: string): number {
  const count = unreadCount(chatId, USER_ID);
  emit({ t: 'unread', chatId, count });
  return count;
}
