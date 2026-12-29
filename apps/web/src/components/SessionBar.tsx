// 会话段切换器：顶部下拉，能在「全部」和某一段 session 之间切（DESIGN §5.1）
//
// Created by Zhili
// Executive Produced by June
//
// ★ 为什么需要它：后端的 `/api/chats/:id/messages?session=<id>` 一直支持按段拉，
//   但前端从来没传过 session 参数。只有「分隔线」而没有「跳转」，段一多就只能靠滚。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store.ts';
import { api } from '../lib/api.ts';
import { filterSessionId, resolveAutoFilter } from '../lib/timeline.ts';
import {
  deleteConfirmTransition,
  INITIAL_DELETE_CONFIRM_STATE,
  newestActiveId,
  onSelectSessionItem,
} from '../lib/sendtarget.ts';
import type { SessionMeta } from '../lib/timeline.ts';
import { DeleteSessionConfirmModal } from './DeleteSessionConfirmModal.tsx';
import styles from './SessionBar.module.css';

function hhmm(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * ★ 2026-12-02（六月手机端）：`inline` 模式给手机底部「会话段」抽屉用。
 *   同一份列表、同一套「全部 / 切段 / 归档与删除」，只是不渲染顶部 trigger，菜单也不绝对定位。
 *   `onPick` 让手机抽屉在选定后自己收起。
 */
export function SessionBar({ inline = false, onPick }: { inline?: boolean; onPick?: () => void } = {}) {
  const sessions = useStore((s) => s.sessions);
  const filter = useStore((s) => s.sessionFilter);
  const setFilter = useStore((s) => s.setSessionFilter);
  const messages = useStore((s) => s.messages);
  const [open, setOpen] = useState(inline);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menuNotice, setMenuNotice] = useState('');
  const [deleteState, setDeleteState] = useState(INITIAL_DELETE_CONFIRM_STATE);
  const boxRef = useRef<HTMLDivElement>(null);
  /** 最新 active 段 = 「全部」视图下的默认落点 */
  const newestId = useMemo(() => newestActiveId(sessions), [sessions]);

  // 每段有几条消息（下拉里标出来，免得点进一个空段）
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const msg of messages) {
      if (msg.kind === 'tool_result') continue;
      m.set(msg.sessionId, (m.get(msg.sessionId) ?? 0) + 1);
    }
    return m;
  }, [messages]);

  const activeId = useMemo(() => {
    const act = sessions.filter((s) => s.status === 'active');
    if (!act.length) return null;
    return act.reduce((a, b) => (b.started_at > a.started_at ? b : a)).id;
  }, [sessions]);

  const closeMenu = () => {
    setMenuNotice('');
    if (!inline) setOpen(false);
    onPick?.();
  };

  /**
   * 归档 / 取消归档一段（v1.20.1）：
   *   - 归档：走统一 refreshSessionsAndReconcile（若归档当前查看段立刻回落，菜单保持展开）；
   *   - 取消归档：成功后自动切入该段（setSessionFilter(s.id)）、刷新 sessions、清提示并收起菜单。
   */
  async function toggleArchive(s: SessionMeta) {
    const chatId = useStore.getState().activeChatId;
    if (!chatId) return;
    const archiving = s.status === 'active';
    setBusyId(s.id);
    try {
      await api.archiveSession(s.id, archiving);
      await useStore.getState().refreshSessionsAndReconcile(chatId);
      if (!archiving) {
        setMenuNotice('');
        setFilter(s.id);
        closeMenu();
      }
    } catch (e) {
      useStore.getState().setError(`${archiving ? '归档' : '取消归档'}失败：${(e as Error).message}`);
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDeleteSession() {
    const target = deleteState.target;
    const chatId = useStore.getState().activeChatId;
    if (!target || deleteState.busy) return;
    setDeleteState((st) => deleteConfirmTransition(st, { type: 'submit' }));
    try {
      await api.deleteSession(target.sessionId);
      setDeleteState((st) => deleteConfirmTransition(st, { type: 'success' }));
      setMenuNotice('');
      if (chatId) {
        await useStore.getState().refreshSessionsAndReconcile(chatId, { action: 'deleted' });
      }
    } catch (e) {
      setDeleteState((st) =>
        deleteConfirmTransition(st, { type: 'fail', error: `删除失败：${(e as Error).message}` }),
      );
    }
  }

  useEffect(() => {
    if (!open || inline) return;
    const onDoc = (e: MouseEvent) => {
      if (deleteState.target) return;
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setMenuNotice('');
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open, inline, deleteState.target]);

  if (sessions.length <= 1) return null;

  /**
   * ★ v0.21.11：`sessionFilter` 是三态 —— 这里要把它还原成「选中哪一段」。
   *   `'auto'` 理论上到不了渲染（`loadMessages` 已经解掉了），真到了就临时算一次，
   *   绝不把「没决定」显示成「全部」（那会让下拉文案和实际视图打架）。
   */
  const filterId = filterSessionId(filter === 'auto' ? resolveAutoFilter(sessions) : filter);
  const current = filterId ? sessions.find((s) => s.id === filterId) : null;
  const totalAll = sessions.reduce((sum, s) => sum + (s.message_count ?? 0), 0) || messages.length;
  const deletingSessionId = deleteState.busy ? deleteState.target?.sessionId ?? null : null;

  return (
    <div className={`${styles.wrap} ${inline ? styles.wrapInline : ''}`} ref={boxRef}>
      {!inline && (
        <button
          className={styles.trigger}
          onClick={() => {
            setMenuNotice('');
            setOpen((v) => !v);
          }}
          title="按会话段筛选 / 跳转"
        >
          <span className={styles.triggerText}>
            {current
              ? `${current.title}（${current.message_count ?? counts.get(current.id) ?? 0} 条）`
              : `全部 ${sessions.length} 段 · ${totalAll} 条`}
          </span>
          <span className={styles.caret}>{open ? '▴' : '▾'}</span>
        </button>
      )}
      {(inline || open) && (
        <div className={`${styles.menu} ${inline ? styles.menuInline : ''}`}>
          {menuNotice && (
            <div className={styles.notice} role="status">
              {menuNotice}
            </div>
          )}
          <button
            className={`${styles.item} ${!filterId ? styles.itemActive : ''}`}
            onClick={() => {
              // ★ v0.21.11：`null` 走 store 的三态映射 → `'all'`，不会被自动填回最新段
              setMenuNotice('');
              setFilter(null);
              closeMenu();
            }}
          >
            <span className={styles.itemName}>全部（按时间线）</span>
            <span className={styles.itemMeta}>{totalAll} 条</span>
          </button>
          {/**
            * ★★ v0.23.3（六月）：「会话列表按时间倒序排，最近会话在最前」。
            *   以前是升序（老的在上），段一多要往下翻半天才够得着当前这段。
            */}
          {[...sessions]
            .sort((a, b) => b.started_at - a.started_at)
            .map((s) => {
              const isActive = s.id === activeId;
              const cnt = s.message_count ?? counts.get(s.id) ?? 0;
              const archiving = busyId === s.id;
              const rowBusy = archiving || deletingSessionId === s.id;
              const isNewest = s.id === newestId;
              return (
                <div
                  key={s.id}
                  className={`${styles.item} ${filterId === s.id ? styles.itemActive : ''}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                >
                  <button
                    style={{ all: 'unset', cursor: 'pointer', flex: 1, minWidth: 0 }}
                    title={s.status === 'active' ? '切到这一段并在此段发送消息' : '已归档，请取消归档后查看'}
                    onClick={() => {
                      const decision = onSelectSessionItem(s, filter);
                      if (!decision.allowSwitch) {
                        setMenuNotice(decision.notice);
                        return;
                      }
                      setMenuNotice('');
                      setFilter(s.id);
                      if (decision.closeMenu) closeMenu();
                    }}
                  >
                    <span className={styles.itemName}>
                      {isActive && <span className={styles.dot} title="当前对话所在段" />}
                      {s.title}
                      {s.forked_from && <span className={styles.tag}>分叉</span>}
                      {s.status !== 'active' && <span className={styles.tagDim}>已归档</span>}
                    </span>
                    <span className={styles.itemMeta}>
                      {hhmm(s.started_at)} · {cnt} 条
                    </span>
                  </button>
                  {s.status === 'active' && isNewest && (
                    <span style={{ fontSize: 11, opacity: 0.6, whiteSpace: 'nowrap' }} title="「全部」视图下的默认落点">
                      默认
                    </span>
                  )}
                  <button
                    style={{
                      border: 0,
                      background: 'transparent',
                      cursor: rowBusy ? 'default' : 'pointer',
                      fontSize: 12,
                      opacity: rowBusy ? 0.4 : 0.85,
                      whiteSpace: 'nowrap',
                      ...(s.status !== 'active' ? { color: 'var(--accent)' } : {}),
                    }}
                    disabled={rowBusy}
                    title={s.status === 'active' ? '归档这一段（消息不删，之后能取消归档）' : '取消归档并切入这一段'}
                    onClick={() => void toggleArchive(s)}
                  >
                    {archiving ? '…' : s.status === 'active' ? '归档' : '取消归档'}
                  </button>
                  {s.status !== 'active' && (
                    <button
                      style={{
                        border: 0,
                        background: 'transparent',
                        cursor: rowBusy ? 'default' : 'pointer',
                        fontSize: 12,
                        opacity: rowBusy ? 0.4 : 0.85,
                        whiteSpace: 'nowrap',
                        color: 'var(--danger, #d93025)',
                      }}
                      disabled={rowBusy}
                      title="永久删除已归档会话段（需二次确认）"
                      onClick={() =>
                        setDeleteState((st) =>
                          deleteConfirmTransition(st, {
                            type: 'open',
                            target: { sessionId: s.id, title: s.title, messageCount: cnt },
                          }),
                        )
                      }
                    >
                      删除
                    </button>
                  )}
                </div>
              );
            })}
        </div>
      )}
      <DeleteSessionConfirmModal
        target={deleteState.target}
        busy={deleteState.busy}
        error={deleteState.error}
        onConfirm={confirmDeleteSession}
        onCancel={() => setDeleteState((st) => deleteConfirmTransition(st, { type: 'cancel' }))}
      />
    </div>
  );
}
