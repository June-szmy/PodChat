// 会话列表：分组（私聊/群聊）+ 置顶块（v0.21.12）
//
// ★ 为什么不用「页签」：
//   页签会把另一边的未读红点藏起来 —— 用户在私聊页签里，群聊来了消息也看不见红点，
//   得手动切过去才发现。折叠分组两边都在屏上，未读一眼能看到。
//
// ★ 为什么抽成纯函数：验收能直接 `import` 跑（HANDOFF 第 ⑤ 条），不用开浏览器。
//
// Created by Zhili
// Executive Produced by June
import type { Agent, Chat } from './types.ts';
import { chatDisplayName, dmPartner } from './chatname.ts';

export interface ChatListItem {
  chat: Chat;
  name: string;
  agent: Agent | undefined;
}

export interface ChatGroup {
  /** `dm` / `group` / `pinned`（平铺模式下的置顶块） */
  key: 'dm' | 'group' | 'pinned' | 'rest';
  label: string;
  items: ChatListItem[];
  /** ★ v0.21.12：这一组是不是「置顶块」（平铺模式用；分组模式恒 false） */
  pinnedBlock?: boolean;
}

/**
 * ★★ v0.21.12：**唯一的排序口径**。
 *
 *   `(updated_at DESC, id DESC)` —— 和服务端 `repo.ts` 的 `listChats()` 一字不差。
 *
 *   ★ 为什么前后端各写一份：服务端那份管 SQL、这份管本地（新建会话后不等重拉就排）。
 *     两处必须一致，所以验收里有一条静态断言拿两边对照（见 accept-pin-layout ⑧）。
 *   ★ 为什么第二键是 `id` 不是 `rowid`：`chats` 是 `id TEXT PRIMARY KEY`，
 *     rowid 隐式、VACUUM 会重排（小克评审点的）。
 *   ★ 只承诺「确定性全序」，不承诺「id 等于时间序」：ULID 溢出时逻辑毫秒会推进。
 */
export function sortChats<T extends { id: string; updated_at: number | null; last_message?: { at: number } | null }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    /**
     * ★ 2026-12-01：显示和排序用同一个时间。
     *   以前排序用 `chats.updated_at`（任何消息都会 bump，含 tool_result），
     *   而左栏预览只认可见消息；F5 后会出现「预览是旧的、位置却顶上去了」。
     *   `last_message.at` 没有时回落 `updated_at`。
     */
    const ta = a.last_message?.at ?? a.updated_at ?? 0;
    const tb = b.last_message?.at ?? b.updated_at ?? 0;
    if (tb !== ta) return tb - ta;
    // 同毫秒：id 大的在前（ULID 字典序 = 后来的更大）
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}

/** 把 chats + agents 变成可渲染的条目（名字走 chatDisplayName，不在组件里各拼一套） */
export function toChatItems(chats: Chat[], agents: Agent[]): ChatListItem[] {
  return chats.map((c) => ({
    chat: c,
    name: chatDisplayName(c, agents),
    agent: dmPartner(c, agents),
  }));
}

/**
 * 分成「私聊 / 群聊」两组。
 *
 * ★ 两条规则值得写清楚：
 *   ① **空组不出**。只有一个私聊的时候不该顶着「群聊 (0)」那行标题 —— 那是噪声。
 *   ② **组内顺序原样保留**。排序只走 `sortChats()` 一处，分组不负责排序。
 */
export function groupChatItems(items: ChatListItem[], order: ('dm' | 'group')[] = ['dm', 'group']): ChatGroup[] {
  const buckets: Record<'dm' | 'group', ChatListItem[]> = { dm: [], group: [] };
  for (const it of items) {
    if (it.chat.kind === 'dm') buckets.dm.push(it);
    else buckets.group.push(it);
  }
  const labels: Record<'dm' | 'group', string> = { dm: '私聊', group: '群聊' };
  return order.filter((k) => buckets[k].length > 0).map((k) => ({ key: k, label: labels[k], items: buckets[k] }));
}

/** 左栏布局：两模式（`settings['ui.chat_layout']`，默认 grouped） */
export type ChatLayout = 'flat' | 'grouped';

/**
 * ★★ v0.21.12：**两个模式的左栏结构**（六月拍板：分类二选一）。
 *
 * | 模式 | 结构 |
 * |---|---|
 * | `flat` | `[置顶块]` ──分隔线── `[其余]`（置顶块只出现一次，不分组） |
 * | `grouped`（默认） | 私聊组、群聊组；**每组内**置顶在前 + 其余在后 |
 *
 * ★ 为什么 grouped 模式不把置顶抽出来单放一块：那等于把「私聊 / 群聊」这个分类
 *   又打散了 —— 用户点「置顶」是想让这条**在本类别里**靠前，不是想让它跨类别。
 *   （千问在评审里点的：分组模式下必须先说「本组」再说「最前」。）
 *
 * ★ 置顶块内部的顺序也走 `sortChats()`（= 活跃时间排），**不需要 `pinned_at`**（六月定）。
 */
export function buildChatList(chats: Chat[], agents: Agent[], opts: { mode?: ChatLayout } = {}): ChatGroup[] {
  const mode: ChatLayout = opts.mode ?? 'grouped';
  const items = toChatItems(sortChats(chats), agents);

  if (mode === 'grouped') {
    const groups = groupChatItems(items);
    // 每组内部：置顶在前，其余在后（各自都保持 sortChats 的相对顺序 —— sort 是稳定的）
    return groups.map((g) => ({
      ...g,
      items: [...g.items.filter((it) => it.chat.pinned), ...g.items.filter((it) => !it.chat.pinned)],
      pinnedBlock: false,
    }));
  }

  // flat：置顶块 + 其余
  const pinned = items.filter((it) => it.chat.pinned);
  const rest = items.filter((it) => !it.chat.pinned);
  const out: ChatGroup[] = [];
  if (pinned.length > 0) out.push({ key: 'pinned', label: '置顶', items: pinned, pinnedBlock: true });
  // ★ 全是置顶时不出「其余」这个空块
  if (rest.length > 0) out.push({ key: 'rest', label: '', items: rest, pinnedBlock: false });
  return out;
}

/**
 * 折叠状态：默认全展开。
 *
 * ★ 为什么默认展开：折叠是「我看到太多想收一收」的动作，不是默认行为。
 *   默认收起来等于每次打开都得点两下才看见自己的会话。
 */
export function initialCollapsed(): Record<'dm' | 'group', boolean> {
  return { dm: false, group: false };
}
