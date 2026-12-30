// 未读红点纯状态机（零 DOM 强耦合，支持 Node / tsx 直接 import 跑行为单测）
//
// 依据：docs/plans/PLAN-20261231-l3-prompt-and-unread.md §2.2-B（v5.1 定稿，D4=A, D5=A, D6=A）
//
// Created by Zhili
// Executive Produced by June
import { activeSessionIdOf, filterSessionId, type SessionFilter, type SessionMeta } from './timeline.ts';

export type DocVisibility = 'visible' | 'hidden';

export interface ActiveViewCtx {
  activeChatId: string | null;
  chatId: string;
  mobileInChat: boolean;
  docVisibility: DocVisibility;
  viewingLatestSegment: boolean;
  isAtBottom: boolean;
}

export interface DeliveredMessageLike {
  seq: number;
  senderKind: string;
  kind: string;
  status: string;
  deleted?: number;
  body?: {
    text?: string;
    placeholder?: boolean;
  } | null;
}

export interface UnreadRow {
  chatId: string;
  count: number;
}

export interface MarkReadResponse {
  ok: boolean;
  lastReadSeq: number;
  unread?: number;
}

export interface LoadUnreadToken {
  gen: number;
  epochSnapshot: Record<string, number>;
}

export type TimerHandle = unknown;

export interface UnreadControllerDeps {
  sendMarkRead: (chatId: string, seq: number) => Promise<MarkReadResponse>;
  getViewCtx: (chatId: string) => ActiveViewCtx;
  onUnreadChange?: (unread: Record<string, number>) => void;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

export interface UnreadController {
  getUnread: () => Record<string, number>;
  getAckedSeq: (chatId: string) => number;
  getEpoch: (chatId: string) => number;
  getLoadUnreadGen: () => number;
  hasPendingTimer: (chatId?: string) => boolean;
  onWsUnread: (chatId: string, count: number) => Record<string, number>;
  beginLoadUnread: () => LoadUnreadToken;
  applyLoadUnreadSnapshot: (token: LoadUnreadToken, rows: readonly UnreadRow[]) => boolean;
  scheduleAutoMarkRead: (chatId: string, targetSeq: number, delayMs?: number) => Promise<void> | void;
  cancelPendingMarkRead: (chatId?: string) => void;
}

const DELIVERED_UNREAD_KINDS = new Set(['text', 'image', 'video', 'file', 'sticker']);

/** 将浏览器 visibilityState 归一为两态（非 hidden 视为 visible） */
export function toDocVisibility(state?: string | null): DocVisibility {
  return state === 'hidden' ? 'hidden' : 'visible';
}

/** 贴底判定（与 MessageList.tsx 80px 阈值同源） */
export function isScrollAtBottom(scrollHeight: number, scrollTop: number, clientHeight: number, thresholdPx = 80): boolean {
  return scrollHeight - scrollTop - clientHeight < thresholdPx;
}

/** 判定当前会话过滤器是否正在查看最新活跃段（全部 / 未解析 / 命中最新活跃段） */
export function isViewingLatestSegment(
  sessionFilter: SessionFilter | null | undefined,
  sessions: readonly SessionMeta[],
): boolean {
  const filterSid = filterSessionId(sessionFilter);
  if (filterSid === null) return true;
  const latestActiveId = activeSessionIdOf(sessions as SessionMeta[]);
  return latestActiveId !== null && filterSid === latestActiveId;
}

/** 5 维可见态判定：必须全部满足才视为「正在实时查看该会话最新底部」 */
export function isChatActivelyViewed(ctx: ActiveViewCtx): boolean {
  if (!ctx.chatId || ctx.activeChatId !== ctx.chatId) return false;
  if (!ctx.mobileInChat) return false;
  if (ctx.docVisibility !== 'visible') return false;
  if (!ctx.viewingLatestSegment) return false;
  if (!ctx.isAtBottom) return false;
  return true;
}

/**
 * 渲染层未读展示计数：
 * 数据层恒存服务端权威计数，仅在渲染层对当前可见底部态隐藏红点徽标。
 */
export function visibleUnreadCount(unreadMap: Record<string, number>, ctx: ActiveViewCtx): number {
  if (isChatActivelyViewed(ctx)) return 0;
  const count = unreadMap[ctx.chatId] ?? 0;
  return count > 0 ? count : 0;
}

/** 判定一条消息是否属于可计入人类未读的终态交付消息（与后端 UNREAD_DELIVERED_WHERE_SQL 同口径） */
export function isDeliveredUnreadMessage(msg: DeliveredMessageLike | null | undefined): boolean {
  if (!msg) return false;
  if (msg.deleted) return false;
  if (msg.senderKind === 'user') return false;
  if (!DELIVERED_UNREAD_KINDS.has(msg.kind)) return false;
  if (msg.status === 'queued' || msg.status === 'streaming') return false;
  if (msg.status === 'aborted') {
    if (msg.body?.placeholder === true) return false;
    if (typeof msg.body?.text === 'string' && msg.body.text.startsWith('（本轮提前收束')) return false;
  }
  if (msg.status === 'interrupted') {
    if ((msg.body?.text ?? '') === '') return false;
  }
  return true;
}

/** 取消息列表中已呈现的最高终态交付消息 seq（无则 0） */
export function maxDeliveredSeq(messages: readonly DeliveredMessageLike[]): number {
  let max = 0;
  for (const m of messages) {
    if (!isDeliveredUnreadMessage(m)) continue;
    if (Number.isFinite(m.seq) && m.seq > max) max = m.seq;
  }
  return max;
}

/** 计算会话加载完成后的自动标已读目标水位（空活跃段使用同 tick 的 readSnapshotSeq） */
export function resolveLoadReadTargetSeq(
  messages: readonly DeliveredMessageLike[],
  readSnapshotSeq?: number,
): number {
  const delivered = maxDeliveredSeq(messages);
  if (messages.length === 0) {
    const snap = typeof readSnapshotSeq === 'number' && Number.isFinite(readSnapshotSeq) && readSnapshotSeq > 0
      ? Math.floor(readSnapshotSeq)
      : 0;
    return Math.max(delivered, snap);
  }
  return delivered;
}

/**
 * 创建未读红点状态机控制器：
 * - WS 权威实况：正数恒存不丢弃、绝不反向调 markRead；<= 0 删键；
 * - 快照防乱序：全局单调 loadUnreadGen 整包丢弃旧请求 + 逐会话 unreadEpoch 防覆写较新 WS；
 * - 自动标已读：100% 显式传 { seq } + 发送前实时校验 isChatActivelyViewed + ackedSeq 以服务端 res.lastReadSeq 为真源；
 * - 取消守卫：切走/隐藏一律 cancel 不补发。
 */
export function createUnreadController(deps: UnreadControllerDeps): UnreadController {
  const setTimerFn = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimerFn = deps.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let unread: Record<string, number> = {};
  const unreadEpoch: Record<string, number> = {};
  const ackedSeq: Record<string, number> = {};
  let loadUnreadGen = 0;
  const pendingTimers = new Map<string, { handle: TimerHandle; targetSeq: number }>();

  function emitChange(): void {
    deps.onUnreadChange?.({ ...unread });
  }

  async function flushMarkRead(chatId: string, targetSeq: number): Promise<void> {
    if (!chatId || !Number.isFinite(targetSeq) || targetSeq <= 0) return;
    const seq = Math.floor(targetSeq);
    if (seq <= (ackedSeq[chatId] ?? 0)) return;
    // 发送前实时守卫：异步等待期间若已切走/隐藏/离底/切段，直接丢弃不发
    if (!isChatActivelyViewed(deps.getViewCtx(chatId))) return;
    try {
      const res = await deps.sendMarkRead(chatId, seq);
      // 仅以服务端返回的真实 lastReadSeq 推进 ackedSeq，绝不用 targetSeq 覆盖，绝不回写 unread 或修改 unreadEpoch
      if (res && typeof res.lastReadSeq === 'number' && Number.isFinite(res.lastReadSeq)) {
        ackedSeq[chatId] = Math.max(ackedSeq[chatId] ?? 0, Math.floor(res.lastReadSeq));
      }
    } catch {
      // 失败不推进 ackedSeq、不改 unreadEpoch，保留重试机会
    }
  }

  return {
    getUnread: () => ({ ...unread }),
    getAckedSeq: (chatId: string) => ackedSeq[chatId] ?? 0,
    getEpoch: (chatId: string) => unreadEpoch[chatId] ?? 0,
    getLoadUnreadGen: () => loadUnreadGen,
    hasPendingTimer: (chatId?: string) => (chatId !== undefined ? pendingTimers.has(chatId) : pendingTimers.size > 0),

    onWsUnread(chatId: string, count: number): Record<string, number> {
      if (!chatId) return { ...unread };
      unreadEpoch[chatId] = (unreadEpoch[chatId] ?? 0) + 1;
      const next = { ...unread };
      if (count <= 0) {
        delete next[chatId];
      } else {
        next[chatId] = count;
      }
      unread = next;
      emitChange();
      return { ...unread };
    },

    beginLoadUnread(): LoadUnreadToken {
      const gen = ++loadUnreadGen;
      return { gen, epochSnapshot: { ...unreadEpoch } };
    },

    applyLoadUnreadSnapshot(token: LoadUnreadToken, rows: readonly UnreadRow[]): boolean {
      if (token.gen !== loadUnreadGen) return false;
      const rowMap = new Map<string, number>();
      for (const r of rows) {
        if (r && r.chatId && r.count > 0) rowMap.set(r.chatId, r.count);
      }
      const next: Record<string, number> = { ...unread };
      const allChatIds = new Set<string>([...Object.keys(unread), ...rowMap.keys()]);
      for (const cid of allChatIds) {
        const curEpoch = unreadEpoch[cid] ?? 0;
        const snapEpoch = token.epochSnapshot[cid] ?? 0;
        if (curEpoch !== snapEpoch) continue;
        const cnt = rowMap.get(cid) ?? 0;
        if (cnt > 0) next[cid] = cnt;
        else delete next[cid];
      }
      unread = next;
      emitChange();
      return true;
    },

    scheduleAutoMarkRead(chatId: string, targetSeq: number, delayMs = 300): Promise<void> | void {
      if (!chatId || !Number.isFinite(targetSeq) || targetSeq <= 0) return;
      const seq = Math.floor(targetSeq);
      if (seq <= (ackedSeq[chatId] ?? 0)) return;

      const existing = pendingTimers.get(chatId);
      const mergedSeq = existing ? Math.max(existing.targetSeq, seq) : seq;
      if (existing) {
        clearTimerFn(existing.handle);
        pendingTimers.delete(chatId);
      }

      if (delayMs <= 0) {
        return flushMarkRead(chatId, mergedSeq);
      }

      const handle = setTimerFn(() => {
        pendingTimers.delete(chatId);
        void flushMarkRead(chatId, mergedSeq);
      }, delayMs);
      pendingTimers.set(chatId, { handle, targetSeq: mergedSeq });
    },

    cancelPendingMarkRead(chatId?: string): void {
      if (chatId !== undefined) {
        const existing = pendingTimers.get(chatId);
        if (existing) {
          clearTimerFn(existing.handle);
          pendingTimers.delete(chatId);
        }
        return;
      }
      for (const existing of pendingTimers.values()) {
        clearTimerFn(existing.handle);
      }
      pendingTimers.clear();
    },
  };
}
