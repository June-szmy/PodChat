// 消息动作表（v0.21.12）
//
// ★★ 两条铁律（评审时 4:0 定的，写在最前面免得后人拆）：
//
//   ① **菜单可以是入口之一，不能是唯一入口。**
//      「复制为 Markdown」「就选中的一段提问」同时挂在**悬停条**上；
//      如果只在右键菜单里有，触屏/键盘用户的入口就少一半，而且用户根本不知道有这个功能。
//
//   ② **一份动作表，两处渲染。**
//      悬停条和右键菜单渲染的是**同一个 `messageActions()` 的结果**。
//      以前是两处各写一遍（菜单加了、悬停条忘了），必然漂。
//
// ★ 为什么这个文件是纯函数：
//   验收要能直接 `import` 跑（现有 runner 是 SSR / 无 DOM，交互层只能人工手测）。
//   `accept-menu` 只测这一层的 id / 顺序 / disabled；**交互层进人工清单，不冒充自动断言**。
//
// ★ 菜单顺序的口径：**破坏性的排在最后**（撤回永远在末尾）。
//   用户扫菜单时前几项是安全的，最后一项才是不可逆的。

import type { Message } from './types.ts';
import { displayedAt } from './messageTime.ts';

export interface MenuAction {
  /** 稳定 id（验收断言顺序与存在性用它，不靠文案） */
  id:
    | 'copy-text'
    | 'copy-selection'
    | 'copy-markdown'
    | 'ask-selection'
    | 'quote'
    | 'fork'
    | 'recall';
  label: string;
  /** `title`（悬停提示）；说明这一项到底干什么 */
  hint: string;
  /** 不可用（灰着但仍显示 —— 直接消失会让菜单长度在每次右键时都变） */
  disabled?: boolean;
  /** 破坏性动作（撤回）：UI 上要标红 + 二次确认 */
  destructive?: boolean;
}

export interface MessageActionContext {
  /** 当前有没有选中文本（`window.getSelection()` 非空） */
  hasSelection: boolean;
  /** 选中的那一段（用于「就选中提问」拼 prompt） */
  selectionText?: string;
  /** 这条是不是自己发的（用户） */
  mine: boolean;
  /** 已撤回 */
  recalled?: boolean;
  /** 还在流式 / 排队中（这时候没有正文可复制） */
  pending?: boolean;
  /** 消息正文（用于判断"有没有正文可复制"） */
  text?: string;
}

/**
 * 给定一条消息 + 上下文，返回该显示的动作列表。
 *
 * ★ 排序口径（验收会锁死）：
 *   有选区时：复制选中内容 → 就选中提问 → 复制正文 → 复制为 Markdown → 引用 → 分叉 → 撤回
 *   无选区时：                    复制正文 → 复制为 Markdown → 引用 → 分叉 → 撤回
 *
 * ★ 为什么"有选区就把两项塞最前"：用户划了字再右键，**他的意图就是那两件事**。
 *   把「复制正文」放最前等于每次都要往下找（猫猫评审原话：划了字右键弹出来的菜单第一项应该是选区相关的）。
 */
export function messageActions(msg: Message, ctx: MessageActionContext): MenuAction[] {
  const text = ctx.text ?? msg.body?.text ?? '';
  const hasText = !ctx.pending && !!text.trim();
  const hasSel = ctx.hasSelection && !!(ctx.selectionText ?? '').trim();
  const recalled = ctx.recalled === true;

  const out: MenuAction[] = [];

  // ---- 选区相关（只在有选区时出现，且排最前）
  if (hasSel) {
    out.push({
      id: 'copy-selection',
      label: '复制选中内容',
      hint: '只复制你划出来的那一段',
      disabled: false,
    });
    out.push({
      id: 'ask-selection',
      label: '就选中的一段提问',
      hint: '把这段引用进输入框，接着问它',
      disabled: false,
    });
  }

  // ---- 正文相关
  out.push({
    id: 'copy-text',
    label: '复制正文',
    hint: recalled ? '这条已撤回' : hasText ? '复制这条消息的纯文本' : '这条还没有正文',
    disabled: !hasText,
  });
  out.push({
    id: 'copy-markdown',
    label: '复制为 Markdown',
    hint: hasText ? '带上发送人、时间与代码块围栏' : '这条还没有正文',
    disabled: !hasText,
  });

  // ---- 会话动作
  out.push({
    id: 'quote',
    label: '引用',
    hint: '回复时带上这一条',
    disabled: recalled,
  });
  out.push({
    id: 'fork',
    label: '分叉',
    hint: '从这条岔出一条新会话（源会话不归档）',
    disabled: false,
  });

  // ---- 破坏性动作永远在最后
  out.push({
    id: 'recall',
    label: '撤回',
    hint: ctx.mine ? '撤回这条（自己发的 2 分钟内）' : '撤回这条 agent 消息',
    disabled: recalled,
    destructive: true,
  });

  return out;
}

/**
 * 「就选中的一段提问」拼出来的输入框内容。
 *
 * ★ 为什么带引号 + 说话人：不带的后果是 agent 以为那句话是**用户自己说的**
 *   （上下文里引用块和用户原话长得一样）。带 `> 某某说：` 才分得清。
 */
export function askSelectionPrompt(selectionText: string, senderName: string): string {
  const body = selectionText
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  return `${body}\n\n（以上是 ${senderName} 说的，就这段话回答我：）\n`;
}

/**
 * 「复制为 Markdown」的正文。
 *
 * ★ 格式定死（`accept-menu` 会断言）：
 *   ```
 *   **发送人** · 2026-11-27 00:12
 *
 *   正文……
 *   ```
 *   ★ 为什么不带 `#` 标题：粘到别人的文档里会打乱他们的标题层级。
 */
export function toMarkdown(msg: Message, senderName: string): string {
  // ★ v1.17.3（#3）：agent 答句取回答完成时刻（completedAt ?? createdAt），其它消息取 createdAt。
  //   格式保持不变：YYYY-MM-DD HH:MM（本地时区）。
  const d = new Date(displayedAt(msg));
  const p = (n: number) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `**${senderName}** · ${when}\n\n${msg.body?.text ?? ''}`;
}
