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
import { newestActiveId, resolveWriteSessionId } from '../lib/sendtarget.ts';
import type { SessionMeta } from '../lib/timeline.ts';
import styles from './SessionBar.module.css';

function hhmm(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * ★ 2026-12-02（六月手机端）：`inline` 模式给手机底部「会话段」抽屉用。
 *   同一份列表、同一套「全部 / 切段 / 继续写」，只是不渲染顶部 trigger，菜单也不绝对定位。
 *   `onPick` 让手机抽屉在选定后自己收起。
 */
export function SessionBar({ inline = false, onPick }: { inline?: boolean; onPick?: () => void } = {}) {
  const sessions = useStore((s) => s.sessions);
  const filter = useStore((s) => s.sessionFilter);
  const setFilter = useStore((s) => s.setSessionFilter);
  const messages = useStore((s) => s.messages);
  const writeTarget = useStore((s) => s.writeTarget);
  const activeChatIdNow = useStore((s) => s.activeChatId);
  const setWriteTarget = useStore((s) => s.setWriteTarget);
  const [open, setOpen] = useState(inline);
  const [busyId, setBusyId] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  /** 当前写目标段（不属于本 chat 时自然为 null） */
  const writeId = resolveWriteSessionId(writeTarget, activeChatIdNow);
  /** 最新 active 段 = 默认落点。★ 它不显示「继续」：这样 `writeTarget !== null` 就等价于「非最新段」 */
  const newestId = useMemo(() => newestActiveId(sessions), [sessions]);

  /**
   * 归档 / 取消归档一段（v0.14.11）。
   * ★ 只改状态位，消息一条不动；归档还会触发一次反思（服务端做的）。
   * ★ 调完顺手重拉列表，别等 WS——断线时 WS 收不到，用户会以为按钮没生效。
   * ★★ v0.21.16：**归档掉写目标段时要立刻清写目标**（猫猫第 2 轮）——
   *   不能只等 WS 那条 `session_changed`，断线时等不到，界面会一直写着「将发到 X」。
   */
  async function toggleArchive(s: SessionMeta) {
    const chatId = useStore.getState().activeChatId;
    if (!chatId) return;
    setBusyId(s.id);
    try {
      await api.archiveSession(s.id, s.status === 'active');
      const list = await api.sessions(chatId).catch(() => null);
      if (list) useStore.setState({ sessions: list });
      if (s.status === 'active' && writeId === s.id) setWriteTarget(null);
    } catch {
      /* 失败保持原样；WS 也会推一份新列表 */
    } finally {
      setBusyId(null);
    }
  }

  /**
   * ★★ v0.21.16：**「在这段里继续」= 设写目标**。
   *
   *   · active 段：只设目标，不动归档状态。
   *   · archived 段：**先 unarchive 成功**，再设目标（不许乐观先设 —— unarchive 失败时
   *     界面会写着「将发到 X」而库里那段还是 archived，一发生就是 409 死循环）。
   *   ★ 视图切换与「这段已摘要」提示都在 `store.setWriteTarget()` 里做，
   *     这里只负责把状态改对。
   */
  async function continueHere(s: SessionMeta) {
    const chatId = useStore.getState().activeChatId;
    if (!chatId) return;
    if (s.status !== 'active') {
      setBusyId(s.id);
      try {
        await api.archiveSession(s.id, false);
        const list = await api.sessions(chatId).catch(() => null);
        if (list) useStore.setState({ sessions: list });
      } catch (e) {
        useStore.getState().setError(`取消归档失败：${(e as Error).message}`);
        return;
      } finally {
        setBusyId(null);
      }
    }
    setWriteTarget(s.id);
    onPick?.();
  }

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

  useEffect(() => {
    if (!open || inline) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  if (sessions.length <= 1) return null;

  /**
   * ★ v0.21.11：`sessionFilter` 是三态 —— 这里要把它还原成「选中哪一段」。
   *   `'auto'` 理论上到不了渲染（`loadMessages` 已经解掉了），真到了就临时算一次，
   *   绝不把「没决定」显示成「全部」（那会让下拉文案和实际视图打架）。
   */
  const filterId = filterSessionId(filter === 'auto' ? resolveAutoFilter(sessions) : filter);
  const current = filterId ? sessions.find((s) => s.id === filterId) : null;
  const totalAll = sessions.reduce((sum, s) => sum + (s.message_count ?? 0), 0) || messages.length;

  const closeMenu = () => {
    if (!inline) setOpen(false);
    onPick?.();
  };

  return (
    <div className={`${styles.wrap} ${inline ? styles.wrapInline : ''}`} ref={boxRef}>
      {!inline && (
        <button className={styles.trigger} onClick={() => setOpen((v) => !v)} title="按会话段筛选 / 跳转">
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
          <button
            className={`${styles.item} ${!filterId ? styles.itemActive : ''}`}
            onClick={() => {
              // ★ v0.21.11：`null` 走 store 的三态映射 → `'all'`，不会被自动填回最新段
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
              const isNewest = s.id === newestId;
              const isWrite = s.id === writeId;
              return (
                <div
                  key={s.id}
                  className={`${styles.item} ${filterId === s.id ? styles.itemActive : ''}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                >
                  <button
                    style={{ all: 'unset', cursor: 'pointer', flex: 1, minWidth: 0 }}
                    title={s.status === 'active' ? '切到这一段看看（只看不写）' : '已归档，切过去只读浏览'}
                    onClick={() => {
                      setFilter(s.id);
                      closeMenu();
                    }}
                  >
                    <span className={styles.itemName}>
                      {isActive && <span className={styles.dot} title="当前对话所在段" />}
                      {s.title}
                      {s.forked_from && <span className={styles.tag}>分叉</span>}
                      {s.status !== 'active' && <span className={styles.tagDim}>已归档</span>}
                      {/* ★ v0.21.16：写目标段要一眼看得出来 */}
                      {isWrite && <span className={styles.tagWrite}>正在写</span>}
                    </span>
                    <span className={styles.itemMeta}>
                      {hhmm(s.started_at)} · {cnt} 条
                    </span>
                  </button>
                  {/*
                    ★★ v0.21.16：双入口 —— 这一段是「继续写」的入口。
                    · 归档段：「取消归档并继续」（一次点击 = 复活 + 设写目标）
                    · 最新 active 段：**不给按钮**，标「默认」（它本来就是默认落点）
                    · 其它 active 段：「在这段里继续」
                    · 已是写目标：点了 = 取消
                  */}
                  {s.status !== 'active' ? (
                    <button
                      style={{ border: 0, background: 'transparent', cursor: archiving ? 'default' : 'pointer', fontSize: 12, opacity: archiving ? 0.4 : 0.9, whiteSpace: 'nowrap', color: 'var(--accent)' }}
                      disabled={archiving}
                      title="取消归档，并且新消息写到这一段（消息不删）"
                      onClick={() => void continueHere(s)}
                    >
                      {archiving ? '…' : '取消归档并继续'}
                    </button>
                  ) : isWrite ? (
                    <button
                      style={{ border: 0, background: 'transparent', cursor: 'pointer', fontSize: 12, opacity: 0.9, whiteSpace: 'nowrap', color: 'var(--accent)' }}
                      title="正在往这一段写；点一下取消，回到最新段"
                      onClick={() => setWriteTarget(null)}
                    >
                      正在往这段写
                    </button>
                  ) : isNewest ? (
                    <span style={{ fontSize: 11, opacity: 0.6, whiteSpace: 'nowrap' }} title="默认落点：不设写目标时消息就发到这一段">
                      默认
                    </span>
                  ) : (
                    <button
                      style={{ border: 0, background: 'transparent', cursor: 'pointer', fontSize: 12, opacity: 0.85, whiteSpace: 'nowrap' }}
                      title="新消息写到这一段（只看历史用左边那半，不会改发送去向）"
                      onClick={() => void continueHere(s)}
                    >
                      在这段里继续
                    </button>
                  )}
                  <button
                    style={{ border: 0, background: 'transparent', cursor: archiving ? 'default' : 'pointer', fontSize: 12, opacity: archiving ? 0.4 : 0.8, whiteSpace: 'nowrap' }}
                    disabled={archiving}
                    title={s.status === 'active' ? '归档这一段（消息不删，之后能取消归档）' : '取消归档，接回时间线'}
                    onClick={() => void toggleArchive(s)}
                  >
                    {archiving ? '…' : s.status === 'active' ? '归档' : '取消归档'}
                  </button>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}
