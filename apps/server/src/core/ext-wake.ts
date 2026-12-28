// 外部通道 A5 防回声计数、评估与频率闸唯一真源（v1.18.0 B2）
//
// 口径（DESIGN-20261220-dsh-wake-plugin2-draft.md v5.1 §3.1.2）：
//   · countAgentHopsSinceUser：沿 idx_messages_session_seq 倒序扫至第一条有效人类消息，按说话人段计跳
//   · countExternalRoundsSinceUser：仅统计有效人类锚点之后的外部开轮次数（DB trigger:'round' + /round 记录）
//   · evaluateExtWake：统一挂在 /api/ext/events/wait 出队口的防回声硬闸
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import { getDb } from '../db/index.js';

export const SERVER_MAX_AGENT_HOPS = 3;
export const SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6;
export const AGENT_WAKE_WINDOW_MS = 60_000;
export const AGENT_WAKE_MAX_PER_WINDOW = 5;
export const DEFAULT_HOP_SCAN_CAP = 64;

const MAX_TRACKED_ROUND_SESSIONS = 1024;
const MAX_TRACKED_ROUND_SEQS_PER_SESSION = 64;

export type ExtWakeSenderScope = 'human' | 'hosted_agent' | 'external_agent';

export type ExtWakeSuppressReason =
  | 'not_mentioned'
  | 'self'
  | 'external_agent_disabled'
  | 'no_user_anchor'
  | 'chat_safe_mode'
  | 'hop_limit'
  | 'agent_rate_limit';

export interface ExtWakeMeta {
  eligible: boolean;
  suppressReason?: ExtWakeSuppressReason;
  senderScope: ExtWakeSenderScope;
  hasUserAnchor: boolean;
  anchorSeq: number | null;
  agentHopsSinceUser: number;
  chatSafeMode: boolean;
}

export interface AgentHopsCount {
  hasUserAnchor: boolean;
  anchorSeq: number | null;
  agentHopsSinceUser: number;
}

export interface ExternalRoundsCount {
  hasUserAnchor: boolean;
  anchorSeq: number | null;
  externalRoundsSinceUser: number;
}

export interface EvaluateExtWakeParams {
  chatId: string;
  sessionId: string;
  seq: number;
  viewerId: string;
  senderKind: 'user' | 'agent' | 'system';
  senderId: string | null;
  senderIsExternal?: boolean;
  mentionsMe: boolean;
  chatSafeMode: boolean;
  allowExtToExtWake: boolean;
  consumeRateLimit?: boolean;
  hopScanCap?: number;
  now?: number;
}

interface ScanRow {
  seq: number;
  sender_kind: string;
  sender_id: string | null;
  kind: string;
  status: string;
  body_json: string;
}

/** `(chatId:viewerId) -> 60s 滑窗内已放行的 agent 来源唤醒时间戳` */
const agentWakeHits = new Map<string, number[]>();

/** `(chatId:sessionId) -> POST /api/ext/chats/:id/round 无消息开轮记录的 seq 列表` */
const externalRoundSeqs = new Map<string, number[]>();

let nowFn: (() => number) | null = null;

function getExtWakeNow(): number {
  return nowFn ? nowFn() : Date.now();
}

function assertIsolatedTestGate(): void {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  const inTmp = !rel.startsWith('..') && !path.isAbsolute(rel);
  if (process.env.PODCHAT_TEST !== '1' || !inTmp) {
    throw new Error('test hooks disabled outside isolated test');
  }
}

export function setExtWakeClockForTest(fn: (() => number) | null): () => void {
  if (fn !== null) {
    assertIsolatedTestGate();
  }
  const prev = nowFn;
  nowFn = fn;
  return () => {
    nowFn = prev;
  };
}

export function resetExtWakeForTest(): void {
  assertIsolatedTestGate();
  agentWakeHits.clear();
  externalRoundSeqs.clear();
}

function parseBodySafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function scanSessionMessagesDesc(chatId: string, sessionId: string, upToSeq: number, cap: number): ScanRow[] {
  const safeCap = Math.max(1, Math.floor(cap));
  return getDb()
    .prepare(
      `SELECT seq, sender_kind, sender_id, kind, status, body_json
         FROM messages
        WHERE chat_id = ? AND session_id = ? AND seq <= ?
          AND deleted = 0
          AND kind IN ('text','image','file','sticker')
          AND status IN ('done','error','aborted')
        ORDER BY seq DESC
        LIMIT ?`,
    )
    .all(chatId, sessionId, upToSeq, safeCap) as unknown as ScanRow[];
}

export function countAgentHopsSinceUser(
  chatId: string,
  sessionId: string,
  upToSeq: number,
  cap = DEFAULT_HOP_SCAN_CAP,
): AgentHopsCount {
  const rows = scanSessionMessagesDesc(chatId, sessionId, upToSeq, cap);
  let anchorSeq: number | null = null;
  const nonHumanSpeakers: string[] = [];

  for (const row of rows) {
    const body = parseBodySafe(row.body_json);
    if (body?.placeholder === true) continue;
    if (row.sender_kind === 'user') {
      anchorSeq = row.seq;
      break;
    }
    nonHumanSpeakers.push(row.sender_id ?? `__${row.sender_kind}__`);
  }

  if (anchorSeq === null) {
    return { hasUserAnchor: false, anchorSeq: null, agentHopsSinceUser: 0 };
  }

  let runs = 0;
  let prevSpeaker: string | null = null;
  for (const speaker of nonHumanSpeakers) {
    if (speaker !== prevSpeaker) {
      runs += 1;
      prevSpeaker = speaker;
    }
  }

  return {
    hasUserAnchor: true,
    anchorSeq,
    agentHopsSinceUser: runs,
  };
}

export function recordExternalRoundTrigger(chatId: string, sessionId: string, seq: number): void {
  const key = `${chatId}:${sessionId}`;
  let list = externalRoundSeqs.get(key);
  if (list) {
    externalRoundSeqs.delete(key);
  } else {
    list = [];
  }
  list.push(seq);
  if (list.length > MAX_TRACKED_ROUND_SEQS_PER_SESSION) {
    list.splice(0, list.length - MAX_TRACKED_ROUND_SEQS_PER_SESSION);
  }
  externalRoundSeqs.set(key, list);
  if (externalRoundSeqs.size > MAX_TRACKED_ROUND_SESSIONS) {
    const oldestKey = externalRoundSeqs.keys().next().value;
    if (oldestKey !== undefined) {
      externalRoundSeqs.delete(oldestKey);
    }
  }
}

export function countExternalRoundsSinceUser(
  chatId: string,
  sessionId: string,
  upToSeq: number,
  cap = DEFAULT_HOP_SCAN_CAP,
): ExternalRoundsCount {
  const rows = scanSessionMessagesDesc(chatId, sessionId, upToSeq, cap);
  let anchorSeq: number | null = null;
  const dbRoundSeqs = new Set<number>();

  for (const row of rows) {
    const body = parseBodySafe(row.body_json);
    if (body?.placeholder === true) continue;
    if (row.sender_kind === 'user') {
      anchorSeq = row.seq;
      break;
    }
    const ext = body?.external;
    if (ext && typeof ext === 'object' && (ext as Record<string, unknown>).trigger === 'round') {
      dbRoundSeqs.add(row.seq);
    }
  }

  if (anchorSeq === null) {
    return { hasUserAnchor: false, anchorSeq: null, externalRoundsSinceUser: 0 };
  }

  let extraRounds = 0;
  const tracked = externalRoundSeqs.get(`${chatId}:${sessionId}`);
  if (tracked && tracked.length > 0) {
    for (const rSeq of tracked) {
      if (rSeq > anchorSeq && rSeq <= upToSeq && !dbRoundSeqs.has(rSeq)) {
        extraRounds += 1;
      }
    }
  }

  return {
    hasUserAnchor: true,
    anchorSeq,
    externalRoundsSinceUser: dbRoundSeqs.size + extraRounds,
  };
}

export function evaluateExtWake(params: EvaluateExtWakeParams): ExtWakeMeta {
  const senderScope: ExtWakeSenderScope =
    params.senderKind === 'user'
      ? 'human'
      : params.senderIsExternal
        ? 'external_agent'
        : 'hosted_agent';

  const hops = countAgentHopsSinceUser(
    params.chatId,
    params.sessionId,
    params.seq,
    params.hopScanCap ?? DEFAULT_HOP_SCAN_CAP,
  );

  const base = {
    senderScope,
    hasUserAnchor: hops.hasUserAnchor,
    anchorSeq: hops.anchorSeq,
    agentHopsSinceUser: hops.agentHopsSinceUser,
    chatSafeMode: params.chatSafeMode,
  };

  if (!params.mentionsMe) {
    return { eligible: false, suppressReason: 'not_mentioned', ...base };
  }

  if (params.senderId && params.senderId === params.viewerId) {
    return { eligible: false, suppressReason: 'self', ...base };
  }

  if (senderScope === 'human') {
    return { eligible: true, ...base };
  }

  if (senderScope === 'external_agent' && !params.allowExtToExtWake) {
    return { eligible: false, suppressReason: 'external_agent_disabled', ...base };
  }

  if (!hops.hasUserAnchor) {
    return { eligible: false, suppressReason: 'no_user_anchor', ...base };
  }

  if (params.chatSafeMode) {
    return { eligible: false, suppressReason: 'chat_safe_mode', ...base };
  }

  if (hops.agentHopsSinceUser > SERVER_MAX_AGENT_HOPS) {
    return { eligible: false, suppressReason: 'hop_limit', ...base };
  }

  const now = params.now ?? getExtWakeNow();
  const rlKey = `${params.chatId}:${params.viewerId}`;
  const prev = agentWakeHits.get(rlKey) ?? [];
  const active = prev.filter((t) => now - t < AGENT_WAKE_WINDOW_MS);
  if (active.length >= AGENT_WAKE_MAX_PER_WINDOW) {
    agentWakeHits.set(rlKey, active);
    return { eligible: false, suppressReason: 'agent_rate_limit', ...base };
  }

  if (params.consumeRateLimit !== false) {
    active.push(now);
    agentWakeHits.set(rlKey, active);
  }

  return { eligible: true, ...base };
}
