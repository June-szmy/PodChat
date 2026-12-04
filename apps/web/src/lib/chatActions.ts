// 左栏会话行的动作表（v0.21.13）
//
// ★ 为什么要有这一层，而不是在 ChatList 里直接写 onClick：
//   ① 动作的 **id / 顺序 / 禁用条件** 要能被验收断言（交互层本身只能人工手测，
//      但「菜单里有哪些项、什么顺序、什么时候灰着」是纯逻辑，纯函数就能锁死）；
//   ② 右键菜单和触摸端常驻「⋯」渲染的是**同一份结果** ——
//      以前消息动作表就是这么定的（`lib/messageActions.ts` 的铁律②），这里照抄，别再写第二份。
//
// ★ 口径（v0.21.12 施工单 v9 §3.3 定稿，本轮补做）：
//   置顶 / 取消置顶 → 免打扰 / 取消免打扰 → 标为已读 → 归档
//   ★ **破坏性的排最后**（归档会让它从列表里消失，虽然可恢复）。
//
// Created by Zhili
// Executive Produced by June
import type { Chat } from './types.ts';

export type ChatActionId = 'pin' | 'mute' | 'read' | 'archive';

export interface ChatAction {
  /** 稳定 id（验收断言顺序与存在性用它，不靠文案） */
  id: ChatActionId;
  label: string;
  /** `title`：说清这一项到底干什么 */
  hint: string;
  /** 灰色但仍显示（直接消失会让菜单长度在每次右键时都变） */
  disabled?: boolean;
  /** 不可逆 / 离开列表的动作（归档）：UI 上要区分 */
  destructive?: boolean;
}

export interface ChatActionsContext {
  /** 这个会话当前未读数（0 → 「标为已读」灰掉） */
  unread: number;
}

/**
 * 给定一个会话 + 上下文，返回菜单该显示的动作列表。
 *
 * ★ 顺序（验收锁死）：pin → mute → read → archive
 * ★ 「标为已读」只在真的有未读时可用 —— 灰着比消失好，菜单长度稳定。
 */
export function chatActions(chat: Chat, ctx: ChatActionsContext): ChatAction[] {
  const unread = Math.max(0, Number(ctx.unread) || 0);
  const pinned = chat.pinned === true;
  const muted = chat.muted === true;

  return [
    {
      id: 'pin',
      label: pinned ? '取消置顶' : '置顶',
      hint: pinned ? '回到它按活跃时间该在的位置（置顶项之间也按活跃时间排）' : '钉到列表前面；置顶项之间仍按活跃时间排',
      disabled: false,
    },
    {
      id: 'mute',
      label: muted ? '取消免打扰' : '免打扰',
      hint: muted ? '恢复未读红点' : '未读红点变灰、不再提醒（未读数照常累计）',
      disabled: false,
    },
    {
      id: 'read',
      label: '标为已读',
      hint: unread > 0 ? `把这个会话的 ${unread} 条未读一次清掉` : '没有未读',
      disabled: unread === 0,
    },
    {
      id: 'archive',
      label: '归档',
      hint: '收进「归档文件夹」（左栏底部），随时能恢复',
      disabled: false,
      destructive: false,
    },
  ];
}

/**
 * 未读徽标的色调。
 *
 * ★ 免打扰只改**视觉**，不改**计数**（`unreadByChat` 服务端照算）——
 *   「别提醒我」不等于「当它没来」，否则漏看的消息会彻底没人知道。
 */
export function badgeTone(chat: { muted?: boolean }): 'normal' | 'muted' {
  return chat.muted === true ? 'muted' : 'normal';
}
