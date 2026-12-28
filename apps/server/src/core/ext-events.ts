// 外部通道显式定稿通知总线（v1.18.0 B1）
//
// 口径（DESIGN-20261220-dsh-wake-plugin2-draft.md v5.1 D8）：
//   · 显式 notifyExtMessageFinalized(msgId)：内部重查 DB 最终行并按 msgId 幂等去重（4096 FIFO）
//   · 严格过滤 deleted=1、非 EXT_READ_KINDS、非终态、body.placeholder===true
//   · 覆盖 chat_closed（deleted / archived）与 round_settled（轮次结束唤醒 untilQuiet）
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import { EXT_READ_KINDS } from './external.js';
import { getMessage } from './repo.js';

export type ExtEvent =
  | { type: 'message_final'; chatId: string; seq: number; msgId: string }
  | { type: 'chat_closed'; chatId: string; reason: 'deleted' | 'archived' }
  | { type: 'round_settled'; chatId: string }
  | { type: 'shutdown' };

const MAX_FINALIZED_DEDUP = 4096;
const FINAL_STATUSES = new Set<string>(['done', 'error', 'aborted']);
const READABLE_KINDS = new Set<string>(EXT_READ_KINDS);

const finalizedIds = new Set<string>();
const listeners = new Set<(ev: ExtEvent) => void>();

function rememberFinalized(msgId: string): boolean {
  if (finalizedIds.has(msgId)) return false;
  finalizedIds.add(msgId);
  if (finalizedIds.size > MAX_FINALIZED_DEDUP) {
    const oldest = finalizedIds.values().next().value;
    if (oldest !== undefined) finalizedIds.delete(oldest);
  }
  return true;
}

function dispatch(ev: ExtEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(ev);
    } catch {
      /* 单个监听器异常隔离，不影响其余订阅者 */
    }
  }
}

export function onExtEvent(fn: (ev: ExtEvent) => void): () => void {
  listeners.add(fn);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    listeners.delete(fn);
  };
}

export function getExtEventListenerCount(): number {
  return listeners.size;
}

export function notifyExtMessageFinalized(msgId: string): boolean {
  const msg = getMessage(msgId);
  if (!msg) return false;
  if (msg.deleted !== 0) return false;
  if (!READABLE_KINDS.has(msg.kind)) return false;
  if (!FINAL_STATUSES.has(msg.status)) return false;
  if (msg.body?.placeholder === true) return false;
  if (!rememberFinalized(msg.id)) return false;

  dispatch({
    type: 'message_final',
    chatId: msg.chat_id,
    seq: msg.seq,
    msgId: msg.id,
  });
  return true;
}

export function notifyExtChatClosed(chatId: string, reason: 'deleted' | 'archived'): void {
  dispatch({ type: 'chat_closed', chatId, reason });
}

export function notifyExtRoundSettled(chatId: string): void {
  dispatch({ type: 'round_settled', chatId });
}

export function notifyExtShutdown(): void {
  dispatch({ type: 'shutdown' });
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

export function resetExtEventsForTest(): void {
  assertIsolatedTestGate();
  finalizedIds.clear();
  listeners.clear();
}
