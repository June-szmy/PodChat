// 时间线装配：把一个 chat 的全部消息按 session 切成段（DESIGN §5.1）
//
// ★ 为什么要有这个文件：
//   DESIGN 第 434 行写的是「点开私聊 → 顶部有『新会话』；下面按 session 分组显示，像 QQ 的日期分隔线」。
//   后端一直支持 `GET /api/chats/:id/messages?session=<id>`，但**前端从来没用过** ——
//   `loadMessages()` 只传 chatId，于是点完「新会话」，库里多了一段，屏幕上一条没少。
//   用户看到的就是「我点了新会话，但并没有打开新会话」。
//
//   把分组逻辑抽成纯函数，好处是能被验收脚本直接 import 跑断言（不依赖浏览器）。

import type { Message } from './types.ts';

/** 一段 session 的元数据（来自 GET /api/chats/:id/sessions） */
export interface SessionMeta {
  id: string;
  title: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  summary?: string | null;
  summary_until_seq?: number | null;
  forked_from?: string | null;
  /** ★ v0.14.11：这一段有多少条消息（服务端 GROUP BY 算的，不受前端只拉 200 条限制） */
  message_count?: number;
}

/** 时间线上的一段：一个 session + 它名下的消息 */
export interface Segment {
  sessionId: string;
  title: string;
  status: string;
  startedAt: number;
  forkedFrom: string | null;
  /** session 表里真有这一行吗（消息引用了不存在的 session 时要标出来，别假装正常） */
  known: boolean;
  /** 这段是不是「当前正在聊的那条时间线」 */
  active: boolean;
  messages: Message[];
}

/** 取「当前 active 且最晚开始」的那段（后端 activeSession() 用的是同一个口径） */
export function activeSessionIdOf(sessions: SessionMeta[]): string | null {
  let best: SessionMeta | null = null;
  for (const s of sessions) {
    if (s.status !== 'active') continue;
    // started_at 相同用 id 兜底，保证结果稳定（后端同毫秒会 +1ms，这里只是保险）
    if (!best || s.started_at > best.started_at || (s.started_at === best.started_at && s.id > best.id)) best = s;
  }
  return best?.id ?? null;
}

/**
 * ★★ v0.21.11：会话段过滤器改成**三态**（六月：会话窗口默认显示最新会话）。
 *
 *   以前只有一个 `string | null`，`null` 同时表示两件相反的事：
 *     · 「刚进这个 chat，还没选过」 → 应该自动落到最新段；
 *     · 「用户自己点了『全部』」     → 必须**保持**全部，不能再被自动改。
 *   两个意思是反的，压在一个值里必然有一边坏 —— 自动填就会把用户选的全部弹回去，
 *   不自动填就实现不了这一条。所以把取值域改对，而不是在外面加一个 `filterTouched` 布尔位去追。
 *
 *   - `'auto'`           还没决定，等 sessions 拉回来算一次
 *   - `'all'`            用户明确要看全部（段间画分隔线）
 *   - `{ sessionId }`    只看这一段
 *
 * ★ `'auto'` 只能被**首次加载**消费一次，之后必须换成具体 id 或退化成 `'all'` ——
 *   否则 WS 推 `session_changed` 时它和「不偷偷改用户选择」会互相矛盾。
 */
export type SessionFilter = 'auto' | 'all' | { sessionId: string };

/** 过滤器 → 具体段 id（null = 看全部）。`'auto'` 尚未解析，按「全部」渲染。 */
export function filterSessionId(f: SessionFilter | null | undefined): string | null {
  if (!f || f === 'auto' || f === 'all') return null;
  return f.sessionId;
}

/**
 * 消费 `'auto'`：拿最新 active 段；一段 active 都没有就退化成「全部」。
 * ★ 只在这里判「最新」，口径和后端 `activeSession()` 完全一致（都是 `activeSessionIdOf`）。
 */
export function resolveAutoFilter(sessions: SessionMeta[]): SessionFilter {
  const id = activeSessionIdOf(sessions);
  return id ? { sessionId: id } : 'all';
}

export interface ExportTarget {
  id: string;
  label: string;
  isAggregate: boolean;
}

/**
 * 解析聊天窗顶栏「导出当前会话」的目标会话段（纯函数，无 DOM 依赖）：
 *   - `sessionFilter` 命中指定历史段 → 导出该历史段（`isAggregate: false`）
 *   - `'auto'` 或 `'all'` → 导出 `activeSid` 对应的当前段（`'all'` 时 `isAggregate: true`）
 *   - 找不到有效会话段 ID → 返回 `null`
 */
export function resolveExportTarget(
  sessionFilter: SessionFilter | null | undefined,
  sessions: SessionMeta[],
  activeSid: string | null | undefined,
): ExportTarget | null {
  const filteredId = filterSessionId(sessionFilter);
  if (filteredId) {
    const meta = sessions.find((s) => s.id === filteredId);
    return { id: filteredId, label: meta?.title?.trim() || '当前段', isAggregate: false };
  }
  const targetId = activeSid || activeSessionIdOf(sessions);
  if (!targetId) return null;
  const meta = sessions.find((s) => s.id === targetId);
  return { id: targetId, label: meta?.title?.trim() || '当前段', isAggregate: sessionFilter === 'all' };
}

/**
 * 把消息按 session 切成段，保持显示顺序。
 *
 * 排序口径：**按段内第一条消息的 seq 排**（不是按 session.started_at）。
 * 因为分叉会让两条时间线的 session 时间上交叉，而 seq 是全局单调的，
 * 谁先出现在聊天里就是谁在前 —— 这才是「像 QQ 日期分隔线」要的顺序。
 *
 * 没有消息的 session：只有 active 的那段补到末尾（刚点完「新会话」还没说话的形态）。
 * 已归档且没有消息的段不显示 —— 那是空壳，画出来只占屏幕。
 */
export function buildTimeline(messages: Message[], sessions: SessionMeta[], activeSessionId?: string | null): Segment[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const active = activeSessionId ?? activeSessionIdOf(sessions);
  const out: Segment[] = [];
  const index = new Map<string, Segment>();

  for (const m of messages) {
    let seg = index.get(m.sessionId);
    if (!seg) {
      const meta = byId.get(m.sessionId);
      seg = {
        sessionId: m.sessionId,
        title: meta?.title ?? '（未知会话段）',
        status: meta?.status ?? 'unknown',
        startedAt: meta?.started_at ?? m.createdAt,
        forkedFrom: meta?.forked_from ?? null,
        known: !!meta,
        active: m.sessionId === active,
        messages: [],
      };
      index.set(m.sessionId, seg);
      out.push(seg);
    }
    seg.messages.push(m);
  }

  // 空段：只补 active（新会话刚建、还没发消息）
  for (const s of [...sessions].sort((a, b) => a.started_at - b.started_at)) {
    if (index.has(s.id) || s.id !== active) continue;
    const seg: Segment = {
      sessionId: s.id,
      title: s.title,
      status: s.status,
      startedAt: s.started_at,
      forkedFrom: s.forked_from ?? null,
      known: true,
      active: true,
      messages: [],
    };
    index.set(s.id, seg);
    out.push(seg);
  }

  return out;
}

/**
 * 视图装配（前端真正渲染的那个东西）。
 *
 * `filter` 非空 = 「只看这一段」模式（顶部切换器选了某一段）；
 * 空 = 「全部」模式：全量消息 + 段间分隔线。
 */
export function assembleView(input: {
  messages: Message[];
  sessions: SessionMeta[];
  filter?: SessionFilter | null;
  activeSessionId?: string | null;
}): { segments: Segment[]; total: number; activeSessionId: string | null; filtered: boolean } {
  const active = input.activeSessionId ?? activeSessionIdOf(input.sessions);
  const all = buildTimeline(input.messages, input.sessions, active);
  const filter = filterSessionId(input.filter);
  const segments = filter ? all.filter((s) => s.sessionId === filter) : all;
  return {
    segments,
    total: segments.reduce((n, s) => n + s.messages.length, 0),
    activeSessionId: active,
    filtered: !!filter,
  };
}
