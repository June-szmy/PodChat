// 消息流：session 分隔线 + 时间分隔 + 气泡列表 + 自动滚到底
//
// Created by Zhili
// Executive Produced by June
//
// ★ v0.6.3：这一版开始真的按 session 分段渲染（DESIGN §5.1 第 434 行）。
//   以前只按「天」分组 —— 于是点完「新会话」，库里多了一段、屏幕上一条没少，
//   用户看到的就是「我点了新会话，但并没有打开新会话」。
import { useEffect, useMemo, useRef } from 'react';
import { MessageBubble } from './MessageBubble.tsx';
import { ToolCallCard } from './ToolCallCard.tsx';
import { useStore } from '../lib/store.ts';
import { assembleView } from '../lib/timeline.ts';
import { groupOrderedEntriesByDay, orderSegmentForDisplay } from '../lib/messageOrder.ts';
import { groupToolCalls } from '../lib/toolcards.ts';
import { isScrollAtBottom } from '../lib/unread.ts';
import type { Segment } from '../lib/timeline.ts';
import type { Message } from '../lib/types.ts';
import styles from './MessageList.module.css';

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  if (dayKey(ts) === dayKey(now.getTime())) return `今天 ${p(d.getHours())}:${p(d.getMinutes())}`;
  const yesterday = new Date(now.getTime() - 86400000);
  if (dayKey(ts) === dayKey(yesterday.getTime())) return `昨天 ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 段分隔线上那行字：「11-20 新会话 · 14:32 · 进行中」 */
function segmentLabel(seg: Segment): string {
  const bits: string[] = [seg.title];
  if (seg.startedAt) bits.push(hhmm(seg.startedAt));
  if (seg.active) bits.push('进行中');
  if (seg.forkedFrom) bits.push('↘ 分叉');
  if (!seg.known) bits.push('（缺元数据）');
  return bits.join(' · ');
}

export function MessageList() {
  const activeChatId = useStore((s) => s.activeChatId);
  const messages = useStore((s) => s.messages);
  const sessions = useStore((s) => s.sessions);
  const sessionFilter = useStore((s) => s.sessionFilter);
  const focusSessionId = useStore((s) => s.focusSessionId);
  const scrollToBottomSeq = useStore((s) => s.scrollToBottomSeq);
  const streaming = useStore((s) => s.streaming);
  const typing = useStore((s) => s.typing);
  const agents = useStore((s) => s.agents);
  const loading = useStore((s) => s.loading);
  const messagesHasMore = useStore((s) => s.messagesHasMore);
  const loadingMore = useStore((s) => s.loadingMore);
  const loadMoreMessages = useStore((s) => s.loadMoreMessages);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  /** 焦点段的 DOM 锚点：点完「新会话」要滚到它，而不是滚到最底 */
  const focusRef = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<string | null>(null);

  // ★ 分段逻辑在 lib/timeline.ts（纯函数），这里只消费结果 —— 验收脚本能直接 import 跑断言
  // ★ v0.21.11：`sessionFilter` 是三态（'auto' / 'all' / {sessionId}），`assembleView` 内部负责解
  const view = useMemo(
    () => assembleView({ messages, sessions, filter: sessionFilter }),
    [messages, sessions, sessionFilter],
  );

  // ★ v0.11 / v1.13.0：按当前视图可见的每个 session 段各自归组 tool_result，
  //   避免被 sessionFilter 隐藏的旧会话因 200 条分页截断产生 `__orphan__` 跨段冒到新会话底部。
  const segToolGroups = useMemo(
    () => new Map(view.segments.map((seg) => [seg.sessionId, groupToolCalls(seg.messages)])),
    [view],
  );

  // 切换会话时本地贴底 ref 与 store.isAtBottom 同步复位
  useEffect(() => {
    stickToBottom.current = true;
  }, [activeChatId]);

  // 流式期间保持贴底（焦点跳转优先）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, typing]);

  // 点完「新会话」/「分叉」：滚到那一段的分隔线，别滚到最底
  useEffect(() => {
    if (!focusSessionId || focusSessionId === lastFocus.current) return;
    const el = focusRef.current;
    if (!el) return;
    lastFocus.current = focusSessionId;
    stickToBottom.current = false;
    useStore.getState().setIsAtBottom(false);
    el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [focusSessionId, view]);

  // 用户发送消息后自动回到底部并恢复贴底（位于 focusSessionId effect 之后，避免被其覆写回 false）
  useEffect(() => {
    if (scrollToBottomSeq <= 0) return;
    stickToBottom.current = true;
    useStore.getState().setIsAtBottom(true);
    const scrollToEnd = () => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    scrollToEnd();
    const raf = requestAnimationFrame(scrollToEnd);
    return () => cancelAnimationFrame(raf);
  }, [scrollToBottomSeq]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = isScrollAtBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
    stickToBottom.current = atBottom;
    useStore.getState().setIsAtBottom(atBottom);
  }

  const typingNames = Object.entries(typing)
    .filter(([, on]) => on)
    .map(([id]) => agents.find((a) => a.id === id)?.name ?? id);

  return (
    <div className={styles.scroll} ref={scrollRef} onScroll={onScroll}>
      <div className={styles.inner}>
        {messagesHasMore && (
          <div className={styles.loadMoreWrap}>
            <button
              type="button"
              className={styles.loadMoreBtn}
              disabled={loadingMore}
              onClick={() => void loadMoreMessages()}
            >
              {loadingMore ? '加载中…' : '加载更早消息'}
            </button>
          </div>
        )}
        {loading && messages.length === 0 && <div className={styles.loading}>加载中…</div>}

        {/* 片段式渲染：每段前面一条分隔线（就是 DESIGN 说的「像 QQ 的日期分隔线」） */}
        {view.segments.map((seg) => {
          const toolGroups = segToolGroups.get(seg.sessionId);
          return (
            <div key={seg.sessionId} className={styles.segment} ref={seg.sessionId === focusSessionId ? focusRef : null}>
              <div className={`${styles.segSep} ${seg.active ? styles.segSepActive : ''}`}>
                <span className={styles.segLine} />
                <span className={styles.segText}>{segmentLabel(seg)}</span>
                <span className={styles.segLine} />
              </div>
              {seg.messages.length === 0 && (
                <div className={styles.segEmpty}>这一段还没有消息，说点什么吧（上下文已清空）</div>
              )}
              {groupOrderedEntriesByDay(
                orderSegmentForDisplay(seg.messages.filter((m) => m.kind !== 'tool_result')),
                dayKey,
                dayLabel,
              ).map((g) => {
                let prevVisual: Message | null = null;
                const nextShowName = (m: Message): boolean => {
                  const show = !prevVisual || prevVisual.senderId !== m.senderId || prevVisual.senderKind !== m.senderKind;
                  prevVisual = m;
                  return show;
                };
                return (
                  <div key={g.day}>
                    <div className={styles.daySep}>{g.label}</div>
                    {g.entries.map((entry) => {
                      const parentShowName = nextShowName(entry.parent);
                      const beforeShowNames = entry.beforeTools.map((c) => nextShowName(c));
                      const toolGroup = toolGroups?.get(entry.parent.id);
                      const afterShowNames = entry.afterTools.map((c) => nextShowName(c));
                      return (
                        <div key={entry.parent.id}>
                          <div data-msg-id={entry.parent.id}>
                            <MessageBubble msg={entry.parent} showName={parentShowName} />
                          </div>
                          {entry.beforeTools.map((child, ci) => (
                            <div key={child.id} data-msg-id={child.id}>
                              <MessageBubble msg={child} showName={beforeShowNames[ci]!} />
                            </div>
                          ))}
                          {/* 这条回复下面挂的「已调用工具 ⌄」；★ v0.21.13 传 agentId 让 chipsOnly 能绑 self/ */}
                          {toolGroup && (
                            <ToolCallCard
                              group={toolGroup}
                              agentId={entry.parent.senderKind === 'agent' ? (entry.parent.senderId ?? undefined) : undefined}
                            />
                          )}
                          {entry.afterTools.map((child, ci) => (
                            <div key={child.id} data-msg-id={child.id}>
                              <MessageBubble msg={child} showName={afterShowNames[ci]!} />
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
              {/* 段内找不到归属的工具结果只留在本段底部，不跨段泄露到其他会话 */}
              {toolGroups?.get('__orphan__') && <ToolCallCard group={toolGroups.get('__orphan__')!} />}
            </div>
          );
        })}

        {view.total === 0 && !loading && view.filtered && <div className={styles.emptyChat}>这一段还没有消息</div>}
        {view.total === 0 && !loading && !view.filtered && <div className={styles.emptyChat}>还没有消息，说点什么吧</div>}
      </div>
      {typingNames.length > 0 && <div className={styles.typingBar}>{typingNames.join('、')} 正在输入…</div>}
    </div>
  );
}
