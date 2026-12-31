// 会话列表（左栏）：搜索、分组（私聊/群聊）、未读红点、置顶、右键菜单
//
// Created by Zhili
// Executive Produced by June
import { useMemo, useState } from 'react';
import { Avatar } from './Avatar.tsx';
import { ContextMenu } from './ContextMenu.tsx';
import { DeleteSessionConfirmModal } from './DeleteSessionConfirmModal.tsx';
import { api } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import { deleteConfirmTransition, INITIAL_DELETE_CONFIRM_STATE } from '../lib/sendtarget.ts';
import { buildChatList, initialCollapsed, sortChats, toChatItems } from '../lib/chatgroups.ts';
import { chatDisplayName, dmPartner } from '../lib/chatname.ts';
import { badgeTone, chatActions } from '../lib/chatActions.ts';
import { isViewingLatestSegment, toDocVisibility, visibleUnreadCount } from '../lib/unread.ts';
import type { Chat } from '../lib/types.ts';
import styles from './ChatList.module.css';

function timeLabel(ts: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const p = (n: number) => String(n).padStart(2, '0');
  if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  const yesterday = new Date(now.getTime() - 86400000);
  if (d.toDateString() === yesterday.toDateString()) return '昨天';
  return `${p(d.getMonth() + 1)}/${p(d.getDate())}`;
}

export function ChatList({ onOpenSettings, onOpenChat }: { onOpenSettings: () => void;
  /**
   * ★★ v0.23.2：点会话。桌面上就是 selectChat；手机上 App 还要负责「进详情屏 + 压历史」，
   *   而且**同一个会话也要能再进一次**（只靠 activeChatId 变化触发下钻会漏掉这种情况）。
   */
  onOpenChat?: (id: string) => void }) {
  const chats = useStore((s) => s.chats);
  const agents = useStore((s) => s.agents);
  const activeChatId = useStore((s) => s.activeChatId);
  const selectChat = useStore((s) => s.selectChat);
  const messages = useStore((s) => s.messages);
  const streamings = useStore((s) => s.streaming);
  const unread = useStore((s) => s.unread);
  const mobileInChat = useStore((s) => s.mobileInChat);
  const isAtBottom = useStore((s) => s.isAtBottom);
  const sessionFilter = useStore((s) => s.sessionFilter);
  const sessions = useStore((s) => s.sessions);
  const me = useStore((s) => s.me);

  const [q, setQ] = useState('');
  // ★ v0.11.2：私聊/群聊分组折叠状态。默认全展开（收起来等于每次打开都得点两下）
  const [collapsed, setCollapsed] = useState(initialCollapsed);

  /**
   * 归档文件夹（v0.14.3）。
   *
   * ★★ v0.21.8：这个文件夹以前**只装 chats，不装 sessions** —— 六月问的
   *   「里面只有你作废的会话，而真正归档的会话还在会话里」就是这个。
   *
   *   库里有**两套 archived**：
   *     · `chats.archived`   —— 整个会话被归档（`设置 → 会话与表情 → 归档`、聊天页「···→归档」）。
   *       它的左栏条目本来就该消失，这个文件夹是它唯一的家，之前却没列出来 → 钻不回去。
   *     · `sessions.status`  —— **会话段**被归档（`新会话` / `分叉` 会把旧段归档）。
   *       它**不是**「整个会话归档」：聊天记录还在时间线上（往上滚看得到），左栏条目也该留着。
   *
   *   所以以前列出来的只有 `chats.archived=1` 那少数几个（还带着「（作废）」字样），
   *   而用户真正以为「归档了」的那些**段**，一条都没进来。
   *
   *   现在两个都列，而且**分开两块**说清区别：
   *     ① 已归档的会话（整条）—— 能恢复
   *     ② 已归档的会话段（新会话留下的那一段）—— 只读，告诉你去哪看
   */
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archived, setArchived] = useState<Chat[]>([]);
  /** ★ v0.21.8：各 chat 下已归档的段（status='archived'） */
  const [archivedSessions, setArchivedSessions] = useState<
    { chatId: string; chat: string; id: string; title: string; started_at: number; message_count: number }[]
  >([]);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveMsg, setArchiveMsg] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<Chat | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleteSessionState, setDeleteSessionState] = useState(INITIAL_DELETE_CONFIRM_STATE);

  function closeArchive() {
    setArchiveOpen(false);
    setDeleteTarget(null);
    setDeletingId(null);
    setDeleteError('');
    setDeleteSessionState(INITIAL_DELETE_CONFIRM_STATE);
  }

  async function openArchive() {
    setArchiveOpen(true);
    setArchiveBusy(true);
    setArchiveMsg('');
    setDeleteTarget(null);
    setDeletingId(null);
    setDeleteError('');
    setDeleteSessionState(INITIAL_DELETE_CONFIRM_STATE);
    try {
      const list = await api.chats(true);
      setArchived(list);
      // 段：只对「还在左栏」的会话拉一次（归档整个 chat 的那些已经在上面那块了）
      const live = await api.chats(false);
      const all: { chatId: string; chat: string; id: string; title: string; started_at: number; message_count: number }[] = [];
      for (const c of [...live, ...list]) {
        try {
          const r = await api.sessions(c.id);
          // ★ 注意：`api.sessions()` 直接 resolve 一个**数组**，不是 `{sessions: [...]}`
          for (const s of r ?? []) {
            if (s.status === 'archived') {
              all.push({
                chatId: c.id,
                chat: chatDisplayName(c, agents),
                id: s.id,
                title: s.title,
                started_at: s.started_at,
                message_count: s.message_count ?? 0,
              });
            }
          }
        } catch {
          /* 某个会话拉不到段不该让整个文件夹打不开 */
        }
      }
      all.sort((a, b) => b.started_at - a.started_at);
      setArchivedSessions(all);
    } catch (e) {
      setArchiveMsg(`读取失败：${(e as Error).message}`);
    } finally {
      setArchiveBusy(false);
    }
  }

  async function restoreChat(id: string) {
    setArchiveBusy(true);
    setArchiveMsg('');
    try {
      await api.updateChat(id, { archived: 0 });
      setArchived(await api.chats(true));
      // 恢复后要回到左栏：refreshStore 会重拉 chats（★ v0.21.18：别再走 boot，那会重建 socket 并清掉写目标）
      await useStore.getState().refreshStore();
      setArchiveMsg('已恢复，回到会话列表了');
    } catch (e) {
      setArchiveMsg(`恢复失败：${(e as Error).message}`);
    } finally {
      setArchiveBusy(false);
    }
  }

  async function confirmDeleteArchivedChat() {
    if (!deleteTarget || deletingId) return;
    const target = deleteTarget;
    setDeletingId(target.id);
    setDeleteError('');
    try {
      await api.deleteChat(target.id, { archivedOnly: true });
      setArchived((prev) => prev.filter((c) => c.id !== target.id));
      setArchivedSessions((prev) => prev.filter((s) => s.chatId !== target.id));
      setDeleteTarget(null);
      setDeleteError('');
      await useStore.getState().refreshStore();
      setArchiveMsg('已永久删除该已归档会话');
    } catch (e) {
      setDeleteError(`删除失败：${(e as Error).message}`);
    } finally {
      setDeletingId(null);
    }
  }

  async function confirmDeleteArchivedSession() {
    const target = deleteSessionState.target;
    if (!target || deleteSessionState.busy) return;
    const hit = archivedSessions.find((s) => s.id === target.sessionId);
    setDeleteSessionState((st) => deleteConfirmTransition(st, { type: 'submit' }));
    try {
      await api.deleteSession(target.sessionId);
      setArchivedSessions((prev) => prev.filter((s) => s.id !== target.sessionId));
      setDeleteSessionState((st) => deleteConfirmTransition(st, { type: 'success' }));
      setArchiveMsg('已永久删除该已归档会话段');
      if (hit && useStore.getState().activeChatId === hit.chatId) {
        await useStore.getState().refreshSessionsAndReconcile(hit.chatId, { action: 'deleted' });
      }
    } catch (e) {
      setDeleteSessionState((st) =>
        deleteConfirmTransition(st, { type: 'fail', error: `删除失败：${(e as Error).message}` }),
      );
    }
  }

  /**
   * ★★ v0.21.12：两模式左栏（六月拍板：拖动下线 → 置顶 + 按活跃排）。
   *
   *   结构由 `buildChatList()` 一处算（纯函数，验收直接 import 测）：
   *     · `flat`    → `[置顶块]` ──分隔线── `[其余]`
   *     · `grouped` → 私聊组 / 群聊组，**每组内**置顶在前（默认）
   *
   *   ★ 搜索时不走两模式：搜出来就该平铺一列，用户明确要找的东西不该被分组挡住。
   */
  const layout = useStore((s) => s.chatLayout);
  const groups = useMemo(() => {
    const filtered = q.trim() ? chats.filter((c) => chatDisplayName(c, agents).includes(q.trim())) : chats;
    if (q.trim()) {
      // 搜索：平铺一列，置顶的也照常排在前面（走同一个排序口径）
      const items = toChatItems(sortChats(filtered), agents);
      return [{ key: 'rest' as const, label: '', items, pinnedBlock: false }];
    }
    return buildChatList(filtered, agents, { mode: layout });
  }, [chats, agents, q, layout]);

  /**
   * ★★ v0.21.12：拖动排序整段下线（六月拍板 → 改成「置顶 + 按活跃排」）。
   *
   *   删掉的东西：dragId / overId / dragGroup 三个 state、commitGroupOrder、
   *   reorderChats / resetChatOrder / chatOrderRev 三个 store 成员、拖拽手柄、
   *   顶部那条「顺序：手动排过 · 恢复自动排序」的横条。
   *
   *   ★ 为什么不是「留着代码只是不渲染」：拖拽的 state 一旦留着，
   *     任何一次误触（比如以后有人给 row 加 onDragOver）都会让「顺序变了但库里没变」
   *     这个最难查的 bug 回来。整段删干净，lib/chatorder.ts 的纯函数留着当库。
   */

  const total = groups.reduce((n, g) => n + g.items.length, 0);

  /** 搜索时忽略折叠状态 —— 用户搜了东西就一定要看见结果，不能被「收起来了」挡住 */
  const searching = !!q.trim();

  const lastText = useMemo(() => {
    if (!messages.length) return '';
    const last = messages[messages.length - 1];
    if (!last) return '';
    if (streamings[last.id] !== undefined) return streamings[last.id] || '…';
    return last.body.text.slice(0, 40);
  }, [messages, streamings]);

  /**
   * ★ 2026-12-01：非当前会话用服务端下发的 `last_message`，当前会话继续用本地
   *   `lastText`（流式逐字跟手）。群聊加「说话人：」前缀，DM 不加。
   */
  function previewOfChat(chat: Chat): string {
    if (chat.id === activeChatId) return lastText;
    const lm = chat.last_message;
    if (!lm) return chat.kind === 'group' ? `${chat.members.length} 位成员` : '';
    if (chat.kind !== 'group') return lm.text;
    const who = lm.sender_kind === 'user' ? me.name : (agents.find((a) => a.id === lm.sender_id)?.name ?? '');
    return who ? `${who}：${lm.text}` : lm.text;
  }

  const viewingLatestSegment = useMemo(
    () => isViewingLatestSegment(sessionFilter, sessions),
    [sessionFilter, sessions],
  );
  const docVisibility = toDocVisibility(typeof document === 'undefined' ? 'visible' : document.visibilityState);

  /** 渲染层未读展示计数（当前可见底部态隐藏，切走/离底立即可见恢复） */
  function unreadOf(chatId: string): number {
    return visibleUnreadCount(unread, {
      activeChatId,
      chatId,
      mobileInChat,
      docVisibility,
      viewingLatestSegment,
      isAtBottom,
    });
  }

  /** 一组的未读数（折叠起来也要能看到「里面有 3 条没读」） */
  function groupUnread(items: { chat: Chat }[]): number {
    return items.reduce((n, i) => n + unreadOf(i.chat.id), 0);
  }

  /**
   * ★★ v0.21.12：置顶 / 取消置顶。
   *
   *   ★ 服务端 `setChatFlags()` **不刷 `updated_at`** —— 所以置顶不会让它跳到最前，
   *     它只是在置顶块里按原来的活跃时间站好位（六月定的口径）。
   *   ★ 失败要把本地状态恢复：先乐观改（点了立刻响应），失败再拉一次真列表兜底。
   *     只提示不重拉的话，界面会停在一个「看起来置顶了但库里没有」的假状态。
   */
  async function togglePin(chatId: string, next: boolean) {
    const before = useStore.getState().chats;
    useStore.setState({ chats: before.map((c) => (c.id === chatId ? { ...c, pinned: next } : c)) });
    try {
      await api.setChatFlags(chatId, { pinned: next });
    } catch (e) {
      useStore.setState({ chats: before });
      useStore.getState().setError(`置顶失败：${(e as Error).message}`);
      try {
        const fresh = await api.chats(false);
        useStore.setState({ chats: fresh });
      } catch {
        /* 重拉也失败就停在回滚后的状态，别把原错误盖掉 */
      }
    }
  }

  /**
   * ★★ v0.21.13：左栏会话行的右键菜单（v0.21.12 施工单 v9 §3.3 定稿，但当时只做了气泡那半）。
   *
   *   入口三个，动作表一份：
   *     · 右键（桌面）           → `onContextMenu`，贴鼠标
   *     · 常驻「⋯」（触摸端）     → 贴按钮左下角
   *     · 键盘 `Shift+F10`/菜单键 → 贴会话按钮左下角（`.item` 本来就是 button，天然可聚焦）
   *
   *   ★ **不给行容器加 `tabIndex`**：行里已经有「切会话」和「图钉」两个 button，
   *     再加一个 tabIndex 会给 Tab 多造一个空停靠点（评审三人一致点过，v1 稿写错了）。
   */
  const [chatMenu, setChatMenu] = useState<{ chat: Chat; x: number; y: number } | null>(null);

  function openChatMenuAt(chat: Chat, x: number, y: number) {
    setChatMenu({ chat, x, y });
  }

  /** 键盘 / 「⋯」：用触发元素的左下角当锚点 */
  function openChatMenuFrom(chat: Chat, el: HTMLElement | null) {
    const r = el?.getBoundingClientRect();
    openChatMenuAt(chat, r ? r.left + 8 : 120, r ? r.bottom - 4 : 120);
  }

  async function toggleMute(chat: Chat, next: boolean) {
    const before = useStore.getState().chats;
    useStore.setState({ chats: before.map((c) => (c.id === chat.id ? { ...c, muted: next } : c)) });
    try {
      await api.setChatFlags(chat.id, { muted: next });
    } catch (e) {
      useStore.setState({ chats: before });
      useStore.getState().setError(`免打扰设置失败：${(e as Error).message}`);
      try {
        useStore.setState({ chats: await api.chats(false) });
      } catch {
        /* 重拉也失败就停在回滚后的状态 */
      }
    }
  }

  /**
   * 标为已读：走 `POST /api/chats/:id/read`（服务端把游标推到当前最大 seq）。
   * ★ 不拿 `GET messages?limit=1` 假装 —— 那个会把别人没看过的也一起算已读。
   * ★ 成功之后要 `loadUnread()`，否则红点得等下一次轮询才灭（小克点的）。
   */
  async function markRead(chat: Chat) {
    try {
      await api.markRead(chat.id);
      await useStore.getState().loadUnread();
    } catch (e) {
      useStore.getState().setError(`标为已读失败：${(e as Error).message}`);
    }
  }

  async function archiveChat(chat: Chat) {
    try {
      await api.updateChat(chat.id, { archived: 1 });
      useStore.setState({ chats: useStore.getState().chats.filter((c) => c.id !== chat.id) });
      useStore.getState().setError('已归档。左栏底部「归档文件夹」里能恢复。');
    } catch (e) {
      useStore.getState().setError(`归档失败：${(e as Error).message}`);
    }
  }

  /** 菜单项分发：和 `chatActions()` 的 id 一一对应 */
  async function runChatAction(chat: Chat, id: string) {
    setChatMenu(null);
    switch (id) {
      case 'pin':
        await togglePin(chat.id, !chat.pinned);
        return;
      case 'mute':
        await toggleMute(chat, !chat.muted);
        return;
      case 'read':
        await markRead(chat);
        return;
      case 'archive':
        await archiveChat(chat);
        return;
      default:
        return;
    }
  }

  return (
    <aside className={styles.side}>
      <div className={styles.search}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索会话" aria-label="搜索会话" />
      </div>
      <div className={styles.list}>
        {groups.map((g) => {
          /**
           * ★ v0.21.12：置顶块（flat 模式）的标题是「置顶」，其余块的标题是组名。
           *   置顶块**不可折叠** —— 折起来等于「我的置顶突然不见了」，比噪声更难受。
           */
          const collapsible = g.key === 'dm' || g.key === 'group';
          // ★ 折叠状态只有 dm / group 两个键（置顶块和「其余」块不可折叠）
          const groupKey = g.key === 'dm' || g.key === 'group' ? g.key : null;
          const isOpen = groupKey === null || searching || !collapsed[groupKey];
          const badge = groupUnread(g.items);
          return (
            <div key={g.key} className={styles.group}>
              {g.label ? (
                <button
                  className={`${styles.groupHead} ${g.pinnedBlock ? styles.pinnedHead : ''}`}
                  onClick={() => {
                    if (groupKey) setCollapsed((c) => ({ ...c, [groupKey]: !c[groupKey] }));
                  }}
                  disabled={!collapsible || searching}
                  title={!collapsible ? '置顶' : searching ? '搜索中不折叠' : isOpen ? '收起' : '展开'}
                >
                  <span className={styles.groupLabel}>{g.label}</span>
                  <span className={styles.groupCount}>{g.items.length}</span>
                  {/* 折叠时把未读顶到组标题上，不然红点被藏起来就白做了 */}
                  {!isOpen && badge > 0 && <span className={styles.badge}>{badge > 99 ? '99+' : badge}</span>}
                  {collapsible && <span className={`${styles.groupChev} ${isOpen ? styles.groupChevOpen : ''}`}>⌄</span>}
                </button>
              ) : null}

              {isOpen &&
                g.items.map(({ chat, name, agent }, idxInGroup) => (
                  /**
                   * ★★ v0.21.11：一行 = `<div class=row>` 包住「切会话按钮」+「拖拽手柄」。
                   *   手柄是**兄弟节点**，不能嵌在 `<button>` 里（嵌套 button 是非法 HTML，
                   *   浏览器会把内层提出来，DOM 结构和代码对不上 —— 小克/猫猫都点了这条）。
                   */
                  <div
                    key={chat.id}
                    className={styles.row}
                    data-chat-id={chat.id}
                    /**
                     * ★ v0.21.13：左栏右键 → 自绘菜单（v0.21.12 漏做的那一半）。
                     *   `Shift+右键` 照旧透传浏览器原生菜单（和气泡同一套规矩）。
                     */
                    onContextMenu={(e) => {
                      if (e.shiftKey) return;
                      e.preventDefault();
                      openChatMenuAt(chat, e.clientX, e.clientY);
                    }}
                  >
                    <button
                      className={`${styles.item} ${chat.id === activeChatId ? styles.active : ''}`}
                      onClick={() => (onOpenChat ? onOpenChat(chat.id) : void selectChat(chat.id))}
                      /**
                       * ★ 键盘入口挂在**现有 button** 上（不是行容器）：
                       *   行里已有两个可聚焦的 button，给容器再加 tabIndex 会多一个空停靠点。
                       */
                      onKeyDown={(e) => {
                        const isMenuKey = (e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu';
                        if (!isMenuKey) return;
                        e.preventDefault();
                        openChatMenuFrom(chat, e.currentTarget);
                      }}
                    >
                      <Avatar agent={agent} chat={chat} size={40} />
                      <div className={styles.meta}>
                        <div className={styles.row1}>
                          <span className={styles.name}>{name}</span>
                          <span className={styles.time}>{timeLabel(chat.last_message?.at ?? chat.updated_at)}</span>
                        </div>
                        <div className={styles.row2}>
                          <span className={styles.preview}>{previewOfChat(chat)}</span>
                          {/* 未读红点（DESIGN §10.3）；★ 免打扰 → 灰点，但**计数照旧** */}
                          {(() => {
                            const count = unreadOf(chat.id);
                            return count > 0 ? (
                              <span
                                className={`${styles.badge} ${badgeTone(chat) === 'muted' ? styles.badgeMuted : ''}`}
                                title={badgeTone(chat) === 'muted' ? `已免打扰（${count} 条未读）` : `${count} 条未读`}
                              >
                                {count > 99 ? '99+' : count}
                              </span>
                            ) : null;
                          })()}
                        </div>
                      </div>
                    </button>
                    {/**
                     * ★★ v0.21.12：置顶图钉。
                     *
                     *   · 桌面：hover 才浮出来；**已置顶的常亮**（不用 hover 也知道它钉着）
                     *   · 触摸端（`@media (hover:none)`）：常驻显示 —— 没有 hover 就进不来
                     *   · 键盘可达：它是 `<button>`，Tab 得到、Enter/Space 按得动
                     *
                     *   ★ 为什么图钉是 `.item` 按钮的**兄弟节点**而不是子节点：
                     *     `<button>` 里嵌 `<button>` 是非法 HTML，浏览器会把内层提出来，
                     *     DOM 结构和代码对不上（小克/猫猫在拖动排序那轮就点过这条）。
                     */}
                    <button
                      className={`${styles.pin} ${chat.pinned ? styles.pinOn : ''}`}
                      aria-label={chat.pinned ? `取消置顶「${name}」` : `置顶「${name}」`}
                      aria-pressed={chat.pinned}
                      title={chat.pinned ? '取消置顶' : '置顶'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void togglePin(chat.id, !chat.pinned);
                      }}
                    >
                      📌
                    </button>
                    {/**
                     * ★★ v0.21.13：触摸端的常驻「⋯」（没有 hover 就进不来右键）。
                     *
                     *   · 桌面：hover 才浮出（跟图钉同一套显隐规则）
                     *   · 触摸端：**常驻**（`@media (hover:none), (pointer:coarse)`）
                     *     —— ★ 别只写 `hover:none`：带触屏的笔记本会报 `hover:hover`，那样就没有 ⋯
                     *   · 与图钉一样是 `.item` 的兄弟节点（不能嵌 button 里），`stopPropagation`
                     *   · 移动端把图钉收进菜单（CSS：窄屏隐藏 `.pin`），只留 ⋯，省出标题空间
                     */}
                    <button
                      className={styles.more}
                      aria-label={`「${name}」的更多操作`}
                      title="更多操作（置顶 / 免打扰 / 标为已读 / 归档）"
                      onClick={(e) => {
                        e.stopPropagation();
                        openChatMenuFrom(chat, e.currentTarget);
                      }}
                    >
                      ⋯
                    </button>
                  </div>
                ))}
            </div>
          );
        })}
        {total === 0 && <div className={styles.empty}>{searching ? '没有匹配的会话' : '还没有会话'}</div>}
      </div>
      <div className={styles.footer}>
        <button className={styles.archive} onClick={() => void openArchive()}>
          归档文件夹
        </button>
        <button className={styles.archive} onClick={onOpenSettings}>
          设置
        </button>
      </div>

      {archiveOpen && (
        <div className={styles.modalOverlay} onClick={closeArchive}>
          <div className={styles.modal} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="归档文件夹">
            <div className={styles.modalHead}>
              <span>归档文件夹</span>
              <button className={styles.modalClose} onClick={closeArchive} title="关闭">
                ✕
              </button>
            </div>
            {archiveBusy && <p className={styles.modalNote}>读取中…</p>}
            {!archiveBusy && archived.length === 0 && archivedSessions.length === 0 && (
              <p className={styles.modalNote}>还没有归档的东西。归档入口：聊天页「··· → 归档这个会话」，或 设置 → 会话与表情。</p>
            )}

            {/* ① 整个会话被归档了（左栏里看不到，这里是它唯一的家） */}
            {archived.length > 0 && (
              <>
                <div className={styles.archiveSection}>已归档的会话（{archived.length}）</div>
                <div className={styles.archiveList}>
                  {archived.map((c) => {
                    const agent = dmPartner(c, agents);
                    return (
                      <div key={c.id} className={styles.archiveRow}>
                        <Avatar chat={c} agent={agent} size={32} />
                        <div className={styles.archiveMeta}>
                          <div className={styles.archiveName}>{chatDisplayName(c, agents)}</div>
                          <div className={styles.archiveSub}>
                            {c.kind === 'group' ? '群聊' : '私聊'} · {c.members.length} 人 ·{' '}
                            {c.updated_at ? new Date(c.updated_at).toLocaleDateString() : '没有时间'}
                          </div>
                        </div>
                        <button className={styles.archiveRestore} onClick={() => void restoreChat(c.id)} disabled={archiveBusy || deletingId !== null}>
                          恢复
                        </button>
                        <button
                          className={styles.archiveRestore}
                          style={{ color: 'var(--danger, #d93025)', borderColor: 'var(--danger, #d93025)' }}
                          onClick={() => {
                            setDeleteError('');
                            setDeleteTarget(c);
                          }}
                          disabled={archiveBusy || deletingId !== null}
                        >
                          删除
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/**
             * ② 会话**段**被归档（`新会话` / `分叉` 留下的旧段）。
             *
             * ★★ v0.21.8：这一块以前压根没列 —— 六月问「归档文件夹里只有你作废的会话，
             *   真正归档的会话还在会话里」，说的就是它。库里 `sessions.status='archived'`
             *   有 12 条，而 `chats.archived=1` 只有 1 条。
             *
             * ★ **不叫「恢复」**：段不是整个会话，它的消息一直在时间线上（往上滚看得到）。
             *   这里只告诉你在哪，别让人以为要「恢复」才能看。
             */}
            {archivedSessions.length > 0 && (
              <>
                <div className={styles.archiveSection}>已归档的会话段（{archivedSessions.length}）· 新会话留下的旧段，消息还在时间线上</div>
                <div className={styles.archiveList}>
                  {archivedSessions.slice(0, 40).map((s) => (
                    <div key={s.id} className={styles.archiveRow}>
                      <div className={styles.archiveMeta}>
                        <div className={styles.archiveName}>{s.title}</div>
                        <div className={styles.archiveSub}>
                          {s.chat} · {s.message_count} 条 · {new Date(s.started_at).toLocaleString()}
                        </div>
                      </div>
                      <button
                        className={styles.archiveRestore}
                        style={{ color: 'var(--danger, #d93025)', borderColor: 'var(--danger, #d93025)' }}
                        onClick={() =>
                          setDeleteSessionState((st) =>
                            deleteConfirmTransition(st, {
                              type: 'open',
                              target: {
                                sessionId: s.id,
                                title: s.title,
                                messageCount: s.message_count,
                                chatTitle: s.chat,
                              },
                            }),
                          )
                        }
                        disabled={archiveBusy || deletingId !== null || deleteSessionState.busy}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                  {archivedSessions.length > 40 && (
                    <div className={styles.modalNote}>…还有 {archivedSessions.length - 40} 段，只列最近 40 段</div>
                  )}
                </div>
              </>
            )}
            {archiveMsg && <p className={styles.modalMsg}>{archiveMsg}</p>}
          </div>
        </div>
      )}
      {archiveOpen && deleteTarget && (
        <div
          className={styles.modalOverlay}
          style={{ zIndex: 200 }}
          onClick={() => {
            if (!deletingId) {
              setDeleteTarget(null);
              setDeleteError('');
            }
          }}
        >
          <div
            className={styles.modal}
            onClick={(e) => e.stopPropagation()}
            role="alertdialog"
            aria-modal="true"
            aria-label="确认永久删除已归档会话"
          >
            <div className={styles.modalHead}>
              <span style={{ color: 'var(--danger, #d93025)' }}>确认永久删除</span>
              <button
                className={styles.modalClose}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError('');
                }}
                disabled={deletingId !== null}
                title="关闭"
              >
                ✕
              </button>
            </div>
            <p className={styles.modalNote} style={{ margin: '4px 0 12px', lineHeight: 1.5 }}>
              将永久删除已归档会话「{deleteTarget.title || chatDisplayName(deleteTarget, agents)}」，含全部消息、会话段与该群记忆（不可恢复、无回收站）
            </p>
            {deleteError && (
              <p className={styles.modalMsg} style={{ color: 'var(--danger, #d93025)', margin: '0 0 12px' }}>
                {deleteError}
              </p>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                className={styles.archiveRestore}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeleteError('');
                }}
                disabled={deletingId !== null}
              >
                取消
              </button>
              <button
                className={styles.archiveRestore}
                style={{
                  background: 'var(--danger, #d93025)',
                  color: '#fff',
                  borderColor: 'var(--danger, #d93025)',
                  opacity: deletingId !== null ? 0.6 : 1,
                }}
                onClick={() => void confirmDeleteArchivedChat()}
                disabled={deletingId !== null}
              >
                {deletingId !== null ? '删除中…' : '确认永久删除'}
              </button>
            </div>
          </div>
        </div>
      )}
      {archiveOpen && (
        <DeleteSessionConfirmModal
          target={deleteSessionState.target}
          busy={deleteSessionState.busy}
          error={deleteSessionState.error}
          onConfirm={confirmDeleteArchivedSession}
          onCancel={() => setDeleteSessionState((st) => deleteConfirmTransition(st, { type: 'cancel' }))}
        />
      )}
      {/**
       * ★★ v0.21.13：会话右键菜单（与气泡共用 `ContextMenu`）。
       *   动作表来自 `chatActions()` —— 右键、「⋯」、键盘三个入口渲染的是同一份结果。
       */}
      {chatMenu && (
        <ContextMenu
          x={chatMenu.x}
          y={chatMenu.y}
          items={chatActions(chatMenu.chat, { unread: unread[chatMenu.chat.id] ?? 0 })}
          ariaLabel="会话操作"
          onPick={(id) => void runChatAction(chatMenu.chat, id)}
          onClose={() => setChatMenu(null)}
        />
      )}
    </aside>
  );
}
