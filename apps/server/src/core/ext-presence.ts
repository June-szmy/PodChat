// 外部 Agent 在线心跳与 35s 短租约状态表（v1.16.0 R4a）
//
// 口径（DESIGN-20261220-ext-heartbeat-and-image-draft.md §A）：
//   · 唯一在线判据：now < entry.leaseUntil（ONLINE_LEASE_MS = 35_000）
//   · /wait 进入与 POST /api/ext/heartbeat 均刷新租约至 max(leaseUntil, now + 35_000)
//   · 纯 /wait 主动断开最后一个活跃 wait（且无新鲜心跳）立刻清零 leaseUntil 并边沿广播离线
//   · 不引入 api/ws.ts，经 ./bus.ts 的 emit 广播，零循环依赖
//
// by 知鱼
// Executive Produced by June
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import { emit } from './bus.js';

export const ONLINE_LEASE_MS = 35_000;
export const MAX_CONCURRENT_WAITS = 8;

export interface ExtPresenceSnapshot {
  online: boolean;
  lastSeenAt: number | null;
  activeWaits: number;
}

interface ExtPresenceEntry {
  activeWaits: Set<string>;
  leaseUntil: number;
  lastHeartbeatAt: number;
  lastSeenAt: number | null;
  wasOnline: boolean;
}

const entries = new Map<string, ExtPresenceEntry>();

let nowFn: (() => number) | null = null;

export function getExtPresenceNow(): number {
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

export function setExtPresenceClockForTest(fn: (() => number) | null): () => void {
  if (fn !== null) {
    assertIsolatedTestGate();
  }
  const prev = nowFn;
  nowFn = fn;
  return () => {
    nowFn = prev;
  };
}

export function resetExtPresenceForTest(): void {
  assertIsolatedTestGate();
  entries.clear();
}

function getOrCreate(agentId: string): ExtPresenceEntry {
  let entry = entries.get(agentId);
  if (!entry) {
    entry = {
      activeWaits: new Set<string>(),
      leaseUntil: 0,
      lastHeartbeatAt: 0,
      lastSeenAt: null,
      wasOnline: false,
    };
    entries.set(agentId, entry);
  }
  return entry;
}

export function isExtOnline(agentId: string, now = getExtPresenceNow()): boolean {
  const e = entries.get(agentId);
  return e ? now < e.leaseUntil : false;
}

export function getExtPresence(agentId: string, now = getExtPresenceNow()): ExtPresenceSnapshot {
  const e = entries.get(agentId);
  if (!e) {
    return { online: false, lastSeenAt: null, activeWaits: 0 };
  }
  return {
    online: now < e.leaseUntil,
    lastSeenAt: e.lastSeenAt,
    activeWaits: e.activeWaits.size,
  };
}

export function touchExtSeen(agentId: string, now = getExtPresenceNow()): void {
  const entry = getOrCreate(agentId);
  entry.lastSeenAt = now;
}

export function tryEnterExtWait(
  agentId: string,
  waitToken: string,
  limit = MAX_CONCURRENT_WAITS,
  now = getExtPresenceNow(),
): { ok: true; activeWaits: number } | { ok: false; activeWaits: number; max: number } {
  const existing = entries.get(agentId);
  const currentCount = existing?.activeWaits.size ?? 0;
  if (!existing?.activeWaits.has(waitToken) && currentCount >= limit) {
    return { ok: false, activeWaits: currentCount, max: limit };
  }
  const entry = getOrCreate(agentId);
  entry.activeWaits.add(waitToken);
  entry.lastSeenAt = now;
  entry.leaseUntil = Math.max(entry.leaseUntil, now + ONLINE_LEASE_MS);
  if (!entry.wasOnline) {
    entry.wasOnline = true;
    emit({ t: 'ext_presence', agentId, online: true, lastSeenAt: entry.lastSeenAt });
  }
  return { ok: true, activeWaits: entry.activeWaits.size };
}

export function enterExtWait(agentId: string, waitToken: string, now = getExtPresenceNow()): void {
  const entry = getOrCreate(agentId);
  entry.activeWaits.add(waitToken);
  entry.lastSeenAt = now;
  entry.leaseUntil = Math.max(entry.leaseUntil, now + ONLINE_LEASE_MS);
  if (!entry.wasOnline) {
    entry.wasOnline = true;
    emit({ t: 'ext_presence', agentId, online: true, lastSeenAt: entry.lastSeenAt });
  }
}

export function leaveExtWait(
  agentId: string,
  waitToken: string,
  opts?: { aborted?: boolean; now?: number },
): void {
  const entry = entries.get(agentId);
  if (!entry || !entry.activeWaits.delete(waitToken)) return;

  const now = opts?.now ?? getExtPresenceNow();
  const hasFreshHeartbeat = entry.lastHeartbeatAt > 0 && now - entry.lastHeartbeatAt < ONLINE_LEASE_MS;
  if (opts?.aborted === true && entry.activeWaits.size === 0 && !hasFreshHeartbeat) {
    entry.leaseUntil = 0;
  }
  if (entry.wasOnline && now >= entry.leaseUntil) {
    entry.wasOnline = false;
    emit({ t: 'ext_presence', agentId, online: false, lastSeenAt: entry.lastSeenAt });
  }
}

export function recordExtHeartbeat(agentId: string, now = getExtPresenceNow()) {
  const entry = getOrCreate(agentId);
  entry.lastHeartbeatAt = now;
  entry.lastSeenAt = now;
  entry.leaseUntil = Math.max(entry.leaseUntil, now + ONLINE_LEASE_MS);
  if (!entry.wasOnline) {
    entry.wasOnline = true;
    emit({ t: 'ext_presence', agentId, online: true, lastSeenAt: entry.lastSeenAt });
  }
  return {
    online: true as const,
    ttlSec: Math.round(ONLINE_LEASE_MS / 1000),
    activeWaits: entry.activeWaits.size,
    serverTime: now,
    lastSeenAt: entry.lastSeenAt,
  };
}

export function sweepExtPresence(now = getExtPresenceNow()): number {
  let flipped = 0;
  for (const [agentId, entry] of entries) {
    if (entry.wasOnline && now >= entry.leaseUntil) {
      entry.wasOnline = false;
      flipped += 1;
      emit({ t: 'ext_presence', agentId, online: false, lastSeenAt: entry.lastSeenAt });
    }
  }
  return flipped;
}

export function startExtPresenceSweeper(intervalMs = 5_000): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    sweepExtPresence();
  }, intervalMs);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
