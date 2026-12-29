// 发送目标解析、视图对账、归档拦截与删段确认弹窗状态机的纯函数（v1.20.1 单一状态机）
//
// Created by Zhili
// Executive Produced by June
//
// ★ 为什么单独一个文件、而不是塞进 store.ts：
//   验收脚本要直接 import 这几个判据跑行为级断言（不依赖浏览器），
//   和 `lib/timeline.ts` / `lib/rail.ts` 同一个理由。

import { filterSessionId, resolveAutoFilter } from './timeline.ts';
import type { SessionFilter, SessionMeta } from './timeline.ts';

/**
 * 显式三态发送目标解析结果：
 *   - `default`: 'auto' / 'all' / null / undefined → 不传 sessionId，由后端回落最新 active 段或自动建新段
 *   - `explicit`: 显式指向当前活跃段 → 透传 sessionId
 *   - `blocked`: 显式指向的段已归档或已删除/不存在 → 必须硬阻断，绝不折叠成 null 静默串段
 */
export type SendTargetResolution =
  | { kind: 'default' }
  | { kind: 'explicit'; sessionId: string }
  | { kind: 'blocked'; sessionId: string; reason: 'archived' | 'missing' };

export function resolveSendSessionId(
  filter: SessionFilter | null | undefined,
  sessions: readonly { id: string; status: string }[],
): SendTargetResolution {
  const sid = filterSessionId(filter);
  if (!sid) return { kind: 'default' };
  const meta = sessions.find((s) => s.id === sid);
  if (!meta) return { kind: 'blocked', sessionId: sid, reason: 'missing' };
  if (meta.status !== 'active') return { kind: 'blocked', sessionId: sid, reason: 'archived' };
  return { kind: 'explicit', sessionId: sid };
}

export function blockedSendReasonText(reason: 'archived' | 'missing'): string {
  return reason === 'archived'
    ? '当前会话段已归档，请取消归档或切换其他会话段后再发'
    : '当前会话段已删除，已自动切换视图';
}

export interface ReconcileSessionFilterResult {
  nextFilter: SessionFilter;
  changed: boolean;
  clearAnchorHint: boolean;
}

/**
 * 统一视图对账纯函数（供 HTTP 归档/删段降级路径与 WS session_changed 路径共用）：
 *   - `'auto'` → 消费为 `resolveAutoFilter(sessions)`
 *   - `'all'` → 保持 `'all'`
 *   - `{ sessionId }` → 仅当该段仍在列表且 `status === 'active'` 时保留，否则回落 `resolveAutoFilter(sessions)` 并清 `anchorHint`
 */
export function reconcileSessionFilter(
  currentFilter: SessionFilter,
  sessions: SessionMeta[],
): ReconcileSessionFilterResult {
  if (currentFilter === 'auto') {
    return { nextFilter: resolveAutoFilter(sessions), changed: true, clearAnchorHint: false };
  }
  if (currentFilter === 'all') {
    return { nextFilter: 'all', changed: false, clearAnchorHint: false };
  }
  const meta = sessions.find((s) => s.id === currentFilter.sessionId);
  if (meta && meta.status === 'active') {
    return { nextFilter: currentFilter, changed: false, clearAnchorHint: false };
  }
  return {
    nextFilter: resolveAutoFilter(sessions),
    changed: true,
    clearAnchorHint: true,
  };
}

export const ARCHIVED_VIEW_BLOCKED_NOTICE = '已归档对话暂时无法查看，请取消归档后查看。';

export interface SelectSessionItemDecision {
  allowSwitch: boolean;
  closeMenu: boolean;
  notice: string;
  nextFilter: SessionFilter;
}

/**
 * SessionBar 点击会话段条目时的纯决策函数：
 *   - 已归档段：不切视图、保持菜单展开、给出精确提示文案
 *   - 活跃段：允许切入、收起菜单、清空提示
 */
export function onSelectSessionItem(
  session: { id: string; status: string },
  currentFilter: SessionFilter = 'all',
): SelectSessionItemDecision {
  if (session.status !== 'active') {
    return {
      allowSwitch: false,
      closeMenu: false,
      notice: ARCHIVED_VIEW_BLOCKED_NOTICE,
      nextFilter: currentFilter,
    };
  }
  return {
    allowSwitch: true,
    closeMenu: true,
    notice: '',
    nextFilter: { sessionId: session.id },
  };
}

export interface DeleteSessionTarget {
  sessionId: string;
  title: string;
  messageCount: number;
  chatTitle?: string;
}

export interface DeleteConfirmState {
  target: DeleteSessionTarget | null;
  busy: boolean;
  error: string | null;
}

export const INITIAL_DELETE_CONFIRM_STATE: DeleteConfirmState = {
  target: null,
  busy: false,
  error: null,
};

export type DeleteConfirmAction =
  | { type: 'open'; target: DeleteSessionTarget }
  | { type: 'submit' }
  | { type: 'fail'; error: string }
  | { type: 'success' }
  | { type: 'cancel' };

/**
 * 删除已归档会话段二次确认弹窗纯函数状态机：
 *   - `open`: 载入目标并复位 busy/error
 *   - `submit`: 若已 busy 或无目标则拒绝重入返回原 state；否则置 busy=true、清 error
 *   - `fail`: 保持弹窗打开、置 busy=false、写入 error
 *   - `success`: 关闭弹窗并重置状态
 *   - `cancel`: busy=true 时锁定拒绝关闭，否则重置状态
 */
export function deleteConfirmTransition(
  state: DeleteConfirmState,
  action: DeleteConfirmAction,
): DeleteConfirmState {
  switch (action.type) {
    case 'open':
      return { target: action.target, busy: false, error: null };
    case 'submit':
      if (state.busy || !state.target) return state;
      return { ...state, busy: true, error: null };
    case 'fail':
      if (!state.target) return state;
      return { ...state, busy: false, error: action.error };
    case 'success':
      return INITIAL_DELETE_CONFIRM_STATE;
    case 'cancel':
      if (state.busy) return state;
      return INITIAL_DELETE_CONFIRM_STATE;
  }
}

/** 会话段里这一段「摘要锚点之后还剩几条原文」（服务端 `listSessions()` 给的 `after_anchor`） */
export interface AnchorStats {
  summary?: string | null;
  after_anchor?: number | null;
}

/**
 * 这一段的摘要是不是已经把原文吃得差不多了 —— 点「在这段里继续」时该提醒一次。
 *
 * ★★ 判据用**绝对值**，不用比例：
 *   L1 的预算是 `floor(window × 0.75 × 0.5)`（200k 窗口约 75k token），
 *   `after_anchor = 20` 条短消息照样全装得下，**根本没退化**。
 *   真信号是它接近 0 —— 实测 live 库 14 个归档段就是 0。
 *
 * ★ 阈值 2 是拍的，但验收把 0 / 2 / 3 的边界钉死了（`accept-send-target` 第 2 条）。
 * ★ 不用 token 估算：那要再写一份预算计算，就是「同一个数字两个来源」。
 */
export function shouldWarnAnchorTail(s: AnchorStats): boolean {
  if (!s.summary) return false;
  return (s.after_anchor ?? 0) <= 2;
}

/** 提示文案（n=0 单独一句，别让人觉得「只剩 0 条」是故障） */
export function anchorTailHint(s: AnchorStats): string {
  const n = s.after_anchor ?? 0;
  if (n <= 0) return '这段已有摘要，接着写时模型主要依据摘要（原文已全进摘要）';
  return `这段已有摘要，接着写时模型主要依据摘要（原文只剩 ${n} 条）`;
}

/**
 * 「将发到：xxx」那一行里显示的段名。
 * ★ 找不到就回一个能让人看懂的说法，别显示空字符串（那行会变成「将发到：」）。
 */
export function writeTargetLabel(target: { sessionId: string; title?: string | null } | null): string {
  if (!target) return '';
  const t = (target.title ?? '').trim();
  return t || '（这段没有标题）';
}

/** 最新 active 段 id（和后端 `activeSession()` 同口径：`started_at` 最大，同值用 id 兜底） */
export function newestActiveId(sessions: { id: string; status: string; started_at: number }[]): string | null {
  let best: { id: string; started_at: number } | null = null;
  for (const s of sessions) {
    if (s.status !== 'active') continue;
    if (!best || s.started_at > best.started_at || (s.started_at === best.started_at && s.id > best.id)) {
      best = { id: s.id, started_at: s.started_at };
    }
  }
  return best?.id ?? null;
}
