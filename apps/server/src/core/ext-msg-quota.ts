// 外部 Agent 服务端单日写消息硬上限独立落盘计数器（v1.18.0 B1）
//
// 口径（DESIGN-20261220-dsh-wake-plugin2-draft.md v5.1）：
//   · 独立落盘 `data/ext-msg-quota.json`（与 `.ext-staging/quota.json` 隔离）
//   · JSON 结构：{ schema: 1, days: Record<YYYY-MM-DD, Record<agentId, number>> }
//   · 每次落盘自动裁剪仅保留最近 7 天 key
import fs from 'node:fs';
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import {
  createSerialQueue,
  loadOrRecoverJson,
  localDateKey,
  retryAfterMidnightSec,
  writeJsonAtomic,
} from './atomic-store.js';

const KEEP_DAYS = 7;

interface ExtMsgQuotaStore {
  schema: 1;
  days: Record<string, Record<string, number>>;
}

let withQuotaLock = createSerialQueue();

function quotaFilePath(): string {
  return path.join(dataDir(), 'ext-msg-quota.json');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function emptyStore(): ExtMsgQuotaStore {
  return { schema: 1, days: {} };
}

function loadStore(filePath: string): ExtMsgQuotaStore {
  const raw = loadOrRecoverJson<unknown>(filePath, () => emptyStore());
  if (!isPlainObject(raw) || raw.schema !== 1 || !isPlainObject(raw.days)) {
    return emptyStore();
  }
  const days: Record<string, Record<string, number>> = {};
  for (const [dayKey, dayVal] of Object.entries(raw.days)) {
    if (!isPlainObject(dayVal)) continue;
    const perAgent: Record<string, number> = {};
    for (const [agentId, count] of Object.entries(dayVal)) {
      if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
        perAgent[agentId] = Math.floor(count);
      }
    }
    days[dayKey] = perAgent;
  }
  return { schema: 1, days };
}

function pruneDays(store: ExtMsgQuotaStore): void {
  const keys = Object.keys(store.days).sort();
  if (keys.length <= KEEP_DAYS) return;
  for (const oldKey of keys.slice(0, keys.length - KEEP_DAYS)) {
    delete store.days[oldKey];
  }
}

export function consumeExtMsgQuota(
  agentId: string,
  limit: number,
  now?: number,
): Promise<
  | { ok: true; used: number; limit: number; dayKey: string }
  | { ok: false; used: number; limit: number; retryAfterSec: number; dayKey: string }
> {
  return withQuotaLock(() => {
    const ts = now ?? Date.now();
    const dayKey = localDateKey(ts);
    const filePath = quotaFilePath();
    const store = loadStore(filePath);
    const dayMap = store.days[dayKey] ?? {};
    const used = dayMap[agentId] ?? 0;

    if (used >= limit) {
      return {
        ok: false as const,
        used,
        limit,
        retryAfterSec: retryAfterMidnightSec(ts),
        dayKey,
      };
    }

    const nextUsed = used + 1;
    store.days[dayKey] = {
      ...dayMap,
      [agentId]: nextUsed,
    };
    pruneDays(store);
    writeJsonAtomic(filePath, store);
    return {
      ok: true as const,
      used: nextUsed,
      limit,
      dayKey,
    };
  });
}

export function rollbackExtMsgQuota(agentId: string, dayKey: string): Promise<void> {
  return withQuotaLock(() => {
    const filePath = quotaFilePath();
    if (!fs.existsSync(filePath)) return;
    const store = loadStore(filePath);
    const dayMap = store.days[dayKey];
    if (!dayMap || dayMap[agentId] === undefined) return;
    dayMap[agentId] = Math.max(0, dayMap[agentId] - 1);
    pruneDays(store);
    writeJsonAtomic(filePath, store);
  });
}

export function getExtMsgQuotaUsed(agentId: string, now?: number): number {
  const ts = now ?? Date.now();
  const dayKey = localDateKey(ts);
  const store = loadStore(quotaFilePath());
  return store.days[dayKey]?.[agentId] ?? 0;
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

export function resetExtMsgQuotaForTest(): void {
  assertIsolatedTestGate();
  withQuotaLock = createSerialQueue();
  try {
    fs.rmSync(quotaFilePath(), { force: true });
  } catch {
    /* ignore */
  }
}
