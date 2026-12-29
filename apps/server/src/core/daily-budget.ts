// 零 Schema 最小形态按日预算硬闸（v1.20.0 批 1）
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import { dataDir } from '../config.js';
import { getDb } from '../db/index.js';
import {
  createSerialQueue,
  loadOrRecoverJson,
  localDateKey,
  retryAfterMidnightSec,
  writeJsonAtomic,
} from './atomic-store.js';
import { costOf, readFx, toStored, type CostUnit } from './cost.js';
import { getSetting, setSetting } from './repo.js';

const DAILY_BUDGET_KEY = 'budget.daily';
const STICKY_DEBT_FILENAME = 'budget-sticky-debt.json';
const MAX_DAILY_COST_CNY = 100_000;
const MAX_PROVIDERS_LIMIT = 64;

export interface DailyBudgetConfig {
  enabled: boolean;
  globalDailyCostCny: number;
  byProviderCny: Record<string, number>;
  includeBackground: boolean;
  unit: 'CNY' | 'USD';
}

export const DEFAULT_DAILY_BUDGET: DailyBudgetConfig = {
  enabled: false,
  globalDailyCostCny: 0,
  byProviderCny: {},
  includeBackground: false,
  unit: 'CNY',
};

export interface DailyUsageResult {
  dateKey: string;
  localDayStartMs: number;
  totalCostCny: number;
  byProvider: Record<string, { costCny: number; imageCount: number }>;
  imageCount: number;
}

export interface BudgetLease {
  leaseId: string;
  dateKey: string;
  commitAndRelease: (recordFn: (atMs: number) => void | Promise<void>) => Promise<void>;
  updateCost: (actualCostCny: number) => Promise<void>;
  release: () => Promise<void>;
}

export type AcquireBudgetResult =
  | { ok: true; lease: BudgetLease }
  | {
      ok: false;
      code: 'IMAGE_DAILY_LIMIT' | 'PROVIDER_DAILY_BUDGET_EXCEEDED' | 'DAILY_BUDGET_EXCEEDED';
      message: string;
      retryAfterMidnightSec: number;
      usedCny?: number;
      limitCny?: number;
      usedImages?: number;
      limitImages?: number;
      providerId?: string;
    };

interface LeaseRecord {
  leaseId: string;
  dateKey: string;
  providerId: string | null;
  costCny: number;
  imageCount: number;
  kind: 'chat' | 'image_gen' | 'video_vlm';
}

interface StickyDebtState {
  dateKey: string;
  totalCostCny: number;
  byProvider: Record<string, number>;
  imageCount: number;
}

// ---------------------------------------------------------------- 双门禁可注入时钟与测试钩子

let budgetClockOverride: (() => number) | null = null;
let stickyDebtPersistFailForTest = false;

function assertTestEnv(fnName: string): void {
  if (process.env.PODCHAT_TEST !== '1') {
    throw new Error(`${fnName} 仅允许在 PODCHAT_TEST=1 测试环境下调用`);
  }
}

export function budgetNowMs(): number {
  return budgetClockOverride ? budgetClockOverride() : Date.now();
}

export function setBudgetClockForTest(fn: (() => number) | null): void {
  assertTestEnv('setBudgetClockForTest');
  budgetClockOverride = fn;
}

export function setStickyDebtPersistErrorForTest(shouldFail: boolean): void {
  assertTestEnv('setStickyDebtPersistErrorForTest');
  stickyDebtPersistFailForTest = shouldFail;
}

// ---------------------------------------------------------------- 配置读写与原子校验

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clampCost(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(MAX_DAILY_COST_CNY, n);
}

export function readDailyBudgetConfig(): DailyBudgetConfig {
  const row = getSetting(DAILY_BUDGET_KEY);
  if (!row?.plain) return { ...DEFAULT_DAILY_BUDGET, byProviderCny: {} };
  try {
    const parsed = JSON.parse(row.plain) as Partial<DailyBudgetConfig>;
    const byProv: Record<string, number> = {};
    if (isPlainObject(parsed.byProviderCny)) {
      let count = 0;
      for (const [k, v] of Object.entries(parsed.byProviderCny)) {
        if (count >= MAX_PROVIDERS_LIMIT) break;
        const pid = String(k ?? '').trim();
        const num = Number(v);
        if (pid && Number.isFinite(num) && num >= 0) {
          byProv[pid] = clampCost(num);
          count++;
        }
      }
    }
    return {
      enabled: Boolean(parsed.enabled),
      globalDailyCostCny: clampCost(Number(parsed.globalDailyCostCny ?? 0)),
      byProviderCny: byProv,
      includeBackground: Boolean(parsed.includeBackground),
      unit: parsed.unit === 'USD' ? 'USD' : 'CNY',
    };
  } catch {
    return { ...DEFAULT_DAILY_BUDGET, byProviderCny: {} };
  }
}

export function saveDailyBudgetConfig(
  patch: Record<string, unknown>,
): { ok: true; config: DailyBudgetConfig } | { ok: false; error: string } {
  if (!isPlainObject(patch)) {
    return { ok: false, error: '配置格式无效' };
  }
  const cur = readDailyBudgetConfig();

  let inputUnit: CostUnit = 'cny';
  let storedUnit: 'CNY' | 'USD' = cur.unit;
  if (patch.unit !== undefined) {
    const u = String(patch.unit).trim().toLowerCase();
    if (u !== 'cny' && u !== 'usd') {
      return { ok: false, error: 'unit 只能是 cny 或 usd' };
    }
    inputUnit = u;
    storedUnit = u === 'usd' ? 'USD' : 'CNY';
  }

  const fx = readFx().cnyPerUsd;
  const convert = (rawVal: unknown, fieldLabel: string): { ok: true; cny: number } | { ok: false; error: string } => {
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `${fieldLabel} 必须是非负有限数字` };
    }
    const cny = toStored(n, inputUnit, fx);
    if (cny === null) {
      return { ok: false, error: '汇率未设置，无法按美元折算日预算（请先在成本面板设置汇率）' };
    }
    if (!Number.isFinite(cny) || cny < 0 || cny > MAX_DAILY_COST_CNY) {
      return { ok: false, error: `${fieldLabel} 折算人民币后超出范围（0 ~ ${MAX_DAILY_COST_CNY}）` };
    }
    return { ok: true, cny };
  };

  let enabled = cur.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      return { ok: false, error: 'enabled 必须是布尔值' };
    }
    enabled = patch.enabled;
  }

  let includeBackground = cur.includeBackground;
  if (patch.includeBackground !== undefined) {
    if (typeof patch.includeBackground !== 'boolean') {
      return { ok: false, error: 'includeBackground 必须是布尔值' };
    }
    includeBackground = patch.includeBackground;
  }

  let globalDailyCostCny = cur.globalDailyCostCny;
  const rawGlobal = patch.globalDailyCostCny !== undefined ? patch.globalDailyCostCny : patch.globalDailyCost;
  if (rawGlobal !== undefined) {
    const r = convert(rawGlobal, 'globalDailyCostCny');
    if (!r.ok) return r;
    globalDailyCostCny = r.cny;
  }

  let byProviderCny: Record<string, number> = { ...cur.byProviderCny };
  const rawByProv = patch.byProviderCny !== undefined ? patch.byProviderCny : patch.byProvider;
  if (rawByProv !== undefined) {
    if (!isPlainObject(rawByProv)) {
      return { ok: false, error: 'byProviderCny 必须是对象' };
    }
    const entries = Object.entries(rawByProv);
    if (entries.length > MAX_PROVIDERS_LIMIT) {
      return { ok: false, error: `byProviderCny 最多支持 ${MAX_PROVIDERS_LIMIT} 项` };
    }
    const nextMap: Record<string, number> = {};
    for (const [k, v] of entries) {
      const pid = String(k ?? '').trim();
      if (!pid) return { ok: false, error: 'byProviderCny 的 provider_id 不能为空' };
      const r = convert(v, `byProviderCny[${pid}]`);
      if (!r.ok) return r;
      if (r.cny > 0) nextMap[pid] = r.cny;
    }
    byProviderCny = nextMap;
  }

  const next: DailyBudgetConfig = {
    enabled,
    globalDailyCostCny,
    byProviderCny,
    includeBackground,
    unit: storedUnit,
  };
  setSetting(DAILY_BUDGET_KEY, { plain: JSON.stringify(next) });
  return { ok: true, config: next };
}

// ---------------------------------------------------------------- 自然日账本聚合查询

export function localDayStartMs(ms = budgetNowMs()): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function queryDailyUsage(nowMs = budgetNowMs()): DailyUsageResult {
  const dayStart = localDayStartMs(nowMs);
  const dateKey = localDateKey(nowMs);
  const rows = getDb()
    .prepare(
      `SELECT
        COALESCE(SUM(cost), 0) AS total_cost,
        provider_id,
        SUM(CASE WHEN kind = 'other' AND detail GLOB 'image_gen:*' THEN 1 ELSE 0 END) AS image_count
       FROM cost_ledger
       WHERE at >= ? AND kind <> 'manual'
       GROUP BY provider_id`,
    )
    .all(dayStart) as unknown as {
    total_cost: number | null;
    provider_id: string | null;
    image_count: number | null;
  }[];

  let totalCostCny = 0;
  let imageCount = 0;
  const byProvider: Record<string, { costCny: number; imageCount: number }> = {};

  for (const r of rows) {
    const cost = Number(r.total_cost ?? 0) || 0;
    const imgs = Number(r.image_count ?? 0) || 0;
    totalCostCny += cost;
    imageCount += imgs;
    if (r.provider_id) {
      byProvider[r.provider_id] = { costCny: cost, imageCount: imgs };
    }
  }

  return {
    dateKey,
    localDayStartMs: dayStart,
    totalCostCny,
    byProvider,
    imageCount,
  };
}

/** 别名：供验收与外部调用方使用 */
export const dailySpend = queryDailyUsage;

// ---------------------------------------------------------------- 对话侧保守估算预占

export function estimateTurnReserveCny(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  promptChars: number,
  maxTokens: number,
): { reserveCny: number; unpriced: boolean } {
  const estInputTokens = Math.ceil(Math.max(0, promptChars) / 3);
  const estOutputTokens = Math.min(Math.max(0, Number(maxTokens) || 512), 512);
  const c = costOf(providerId, modelId, estInputTokens, estOutputTokens);
  if (c === null) {
    return { reserveCny: 0, unpriced: true };
  }
  return { reserveCny: Math.max(0, c), unpriced: false };
}

// ---------------------------------------------------------------- 串行预占与 stickyDebt 原子持久化

const withBudgetLock = createSerialQueue();
const inFlightLeases = new Map<string, LeaseRecord>();
let leaseSeq = 0;

let stickyDebtLoaded = false;
let stickyDebtState: StickyDebtState = {
  dateKey: '',
  totalCostCny: 0,
  byProvider: {},
  imageCount: 0,
};

function stickyDebtFilePath(): string {
  return path.join(dataDir(), STICKY_DEBT_FILENAME);
}

function emptyStickyDebt(dateKey: string): StickyDebtState {
  return { dateKey, totalCostCny: 0, byProvider: {}, imageCount: 0 };
}

function loadStickyDebtFromDisk(todayKey: string): StickyDebtState {
  const filePath = stickyDebtFilePath();
  const raw = loadOrRecoverJson<unknown>(filePath, () => emptyStickyDebt(todayKey));
  if (!isPlainObject(raw) || typeof raw.dateKey !== 'string' || raw.dateKey !== todayKey) {
    return emptyStickyDebt(todayKey);
  }
  const byProvider: Record<string, number> = {};
  if (isPlainObject(raw.byProvider)) {
    for (const [k, v] of Object.entries(raw.byProvider)) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0) byProvider[k] = n;
    }
  }
  const totalCostCny = Number(raw.totalCostCny);
  const imageCount = Number(raw.imageCount);
  return {
    dateKey: todayKey,
    totalCostCny: Number.isFinite(totalCostCny) && totalCostCny > 0 ? totalCostCny : 0,
    byProvider,
    imageCount: Number.isFinite(imageCount) && imageCount > 0 ? Math.floor(imageCount) : 0,
  };
}

function ensureStickyDebt(todayKey: string): StickyDebtState {
  if (!stickyDebtLoaded) {
    stickyDebtState = loadStickyDebtFromDisk(todayKey);
    stickyDebtLoaded = true;
    return stickyDebtState;
  }
  if (stickyDebtState.dateKey !== todayKey) {
    stickyDebtState = emptyStickyDebt(todayKey);
  }
  return stickyDebtState;
}

export function reloadStickyDebtForTest(): void {
  assertTestEnv('reloadStickyDebtForTest');
  stickyDebtLoaded = false;
  stickyDebtState = emptyStickyDebt('');
  ensureStickyDebt(localDateKey(budgetNowMs()));
}

export function resetDailyBudgetStateForTest(): void {
  assertTestEnv('resetDailyBudgetStateForTest');
  inFlightLeases.clear();
  stickyDebtLoaded = false;
  stickyDebtState = emptyStickyDebt('');
  stickyDebtPersistFailForTest = false;
}

function aggregateInFlight(todayKey: string): {
  totalCostCny: number;
  byProvider: Record<string, number>;
  imageCount: number;
} {
  let totalCostCny = 0;
  let imageCount = 0;
  const byProvider: Record<string, number> = {};
  for (const lease of inFlightLeases.values()) {
    if (lease.dateKey !== todayKey) continue;
    totalCostCny += lease.costCny;
    imageCount += lease.imageCount;
    if (lease.providerId) {
      byProvider[lease.providerId] = (byProvider[lease.providerId] ?? 0) + lease.costCny;
    }
  }
  return { totalCostCny, byProvider, imageCount };
}

function addStickyDebtLocked(
  todayKey: string,
  providerId: string | null,
  costCny: number,
  imageCount: number,
): void {
  const debt = ensureStickyDebt(todayKey);
  debt.totalCostCny += Math.max(0, costCny);
  debt.imageCount += Math.max(0, imageCount);
  if (providerId && costCny > 0) {
    debt.byProvider[providerId] = (debt.byProvider[providerId] ?? 0) + costCny;
  }
  try {
    if (stickyDebtPersistFailForTest) {
      throw new Error('simulated disk write failure');
    }
    writeJsonAtomic(stickyDebtFilePath(), debt);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[budget] STICKY_DEBT_PERSIST_FAILED: ${(err as Error)?.message ?? String(err)}`);
  }
}

export interface AcquireBudgetRequest {
  providerId?: string | null;
  reserveCny: number;
  imageCount?: number;
  maxImagesPerDay?: number;
  kind?: 'chat' | 'image_gen' | 'video_vlm';
}

export async function acquireDailyBudget(req: AcquireBudgetRequest): Promise<AcquireBudgetResult> {
  return withBudgetLock(() => {
    const now = budgetNowMs();
    const todayKey = localDateKey(now);
    const retrySec = retryAfterMidnightSec(now);
    const cfg = readDailyBudgetConfig();
    const db = queryDailyUsage(now);
    const res = aggregateInFlight(todayKey);
    const debt = ensureStickyDebt(todayKey);

    const reqImages = Math.max(0, Math.floor(req.imageCount ?? 0));
    const maxImages = Math.max(0, Math.floor(req.maxImagesPerDay ?? 0));
    const reqCost = Math.max(0, Number(req.reserveCny) || 0);
    const providerId = req.providerId ?? null;

    const usedImages = db.imageCount + res.imageCount + debt.imageCount;
    const usedTotal = db.totalCostCny + res.totalCostCny + debt.totalCostCny;
    const usedProv = providerId
      ? (db.byProvider[providerId]?.costCny ?? 0) + (res.byProvider[providerId] ?? 0) + (debt.byProvider[providerId] ?? 0)
      : 0;

    // 1) 生图日张数闸
    if (reqImages > 0 && maxImages > 0 && usedImages + reqImages > maxImages) {
      return {
        ok: false as const,
        code: 'IMAGE_DAILY_LIMIT' as const,
        message: `今日生图张数已达上限（${usedImages}/${maxImages}），次日 00:00 重置`,
        retryAfterMidnightSec: retrySec,
        usedImages,
        limitImages: maxImages,
      };
    }

    const enforceCostGate = cfg.enabled && (req.kind !== 'video_vlm' || cfg.includeBackground);

    // 2) 按 provider 日费用闸
    if (enforceCostGate && providerId) {
      const provLimit = cfg.byProviderCny[providerId] ?? 0;
      if (provLimit > 0) {
        const exceeded = reqCost > 0 ? usedProv + reqCost > provLimit + 1e-9 : usedProv >= provLimit - 1e-9;
        if (exceeded) {
          return {
            ok: false as const,
            code: 'PROVIDER_DAILY_BUDGET_EXCEEDED' as const,
            message: `供应商 ${providerId} 今日费用已达日预算上限（已用 ¥${usedProv.toFixed(4)} / 上限 ¥${provLimit.toFixed(4)}）`,
            retryAfterMidnightSec: retrySec,
            usedCny: usedProv,
            limitCny: provLimit,
            providerId,
          };
        }
      }
    }

    // 3) 全局日费用闸
    if (enforceCostGate && cfg.globalDailyCostCny > 0) {
      const globalLimit = cfg.globalDailyCostCny;
      const exceeded = reqCost > 0 ? usedTotal + reqCost > globalLimit + 1e-9 : usedTotal >= globalLimit - 1e-9;
      if (exceeded) {
        return {
          ok: false as const,
          code: 'DAILY_BUDGET_EXCEEDED' as const,
          message: `今日全局费用已达日预算上限（已用 ¥${usedTotal.toFixed(4)} / 上限 ¥${globalLimit.toFixed(4)}）`,
          retryAfterMidnightSec: retrySec,
          usedCny: usedTotal,
          limitCny: globalLimit,
        };
      }
    }

    leaseSeq += 1;
    const leaseId = `lease_${todayKey}_${leaseSeq}`;
    const record: LeaseRecord = {
      leaseId,
      dateKey: todayKey,
      providerId,
      costCny: reqCost,
      imageCount: reqImages,
      kind: req.kind ?? (reqImages > 0 ? 'image_gen' : 'chat'),
    };
    inFlightLeases.set(leaseId, record);

    let released = false;
    const lease: BudgetLease = {
      leaseId,
      dateKey: todayKey,
      async commitAndRelease(recordFn) {
        if (released) return;
        released = true;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await recordFn(budgetNowMs());
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 20));
            }
          }
        }
        await withBudgetLock(() => {
          if (lastErr) {
            const commitDayKey = localDateKey(budgetNowMs());
            // eslint-disable-next-line no-console
            console.error(
              `[budget] LEDGER_WRITE_FAILED_STICKY_DEBT: lease=${leaseId} provider=${providerId ?? 'none'} cost=${reqCost} images=${reqImages} err=${(lastErr as Error)?.message ?? String(lastErr)}`,
            );
            addStickyDebtLocked(commitDayKey, providerId, reqCost, reqImages);
          }
          inFlightLeases.delete(leaseId);
        });
      },
      async updateCost(actualCostCny: number) {
        if (released) return;
        const nextCost = Math.max(0, Number(actualCostCny) || 0);
        await withBudgetLock(() => {
          const cur = inFlightLeases.get(leaseId);
          if (cur) cur.costCny = nextCost;
        });
      },
      async release() {
        if (released) return;
        released = true;
        await withBudgetLock(() => {
          inFlightLeases.delete(leaseId);
        });
      },
    };

    return { ok: true as const, lease };
  });
}

export async function acquireImageGenLease(req: {
  providerId: string;
  estimatedCostCny: number;
  imageCount?: number;
  maxImagesPerDay: number;
}): Promise<AcquireBudgetResult> {
  return acquireDailyBudget({
    providerId: req.providerId,
    reserveCny: req.estimatedCostCny,
    imageCount: req.imageCount ?? 1,
    maxImagesPerDay: req.maxImagesPerDay,
    kind: 'image_gen',
  });
}

/** 起轮前全局日预算快速预检（orchestrator 使用） */
export function checkGlobalDailyBudgetFast():
  | { allowed: true }
  | { allowed: false; code: 'DAILY_BUDGET_EXCEEDED'; message: string; retryAfterMidnightSec: number; usedCny: number; limitCny: number } {
  const cfg = readDailyBudgetConfig();
  if (!cfg.enabled || cfg.globalDailyCostCny <= 0) return { allowed: true };
  const now = budgetNowMs();
  const todayKey = localDateKey(now);
  const db = queryDailyUsage(now);
  const res = aggregateInFlight(todayKey);
  const debt = ensureStickyDebt(todayKey);
  const usedTotal = db.totalCostCny + res.totalCostCny + debt.totalCostCny;
  if (usedTotal >= cfg.globalDailyCostCny - 1e-9) {
    return {
      allowed: false,
      code: 'DAILY_BUDGET_EXCEEDED',
      message: `今日全局费用已达日预算上限（已用 ¥${usedTotal.toFixed(4)} / 上限 ¥${cfg.globalDailyCostCny.toFixed(4)}）`,
      retryAfterMidnightSec: retryAfterMidnightSec(now),
      usedCny: usedTotal,
      limitCny: cfg.globalDailyCostCny,
    };
  }
  return { allowed: true };
}

/** 后台辅助调用（summary / reflect / vision / gate）的按日预算检查 */
export function checkBackgroundBudget(
  providerId: string | null | undefined,
  contextLabel: string,
): { allowed: true } | { allowed: false; code: 'DAILY_BUDGET_EXCEEDED' | 'PROVIDER_DAILY_BUDGET_EXCEEDED'; retryAfterMidnightSec: number } {
  const cfg = readDailyBudgetConfig();
  if (!cfg.enabled || !cfg.includeBackground) return { allowed: true };
  const now = budgetNowMs();
  const todayKey = localDateKey(now);
  const db = queryDailyUsage(now);
  const res = aggregateInFlight(todayKey);
  const debt = ensureStickyDebt(todayKey);

  if (providerId) {
    const provLimit = cfg.byProviderCny[providerId] ?? 0;
    if (provLimit > 0) {
      const usedProv =
        (db.byProvider[providerId]?.costCny ?? 0) + (res.byProvider[providerId] ?? 0) + (debt.byProvider[providerId] ?? 0);
      if (usedProv >= provLimit - 1e-9) {
        // eslint-disable-next-line no-console
        console.warn(`[budget] 后台调用跳过（${contextLabel}）：PROVIDER_DAILY_BUDGET_EXCEEDED provider=${providerId}`);
        return { allowed: false, code: 'PROVIDER_DAILY_BUDGET_EXCEEDED', retryAfterMidnightSec: retryAfterMidnightSec(now) };
      }
    }
  }

  if (cfg.globalDailyCostCny > 0) {
    const usedTotal = db.totalCostCny + res.totalCostCny + debt.totalCostCny;
    if (usedTotal >= cfg.globalDailyCostCny - 1e-9) {
      // eslint-disable-next-line no-console
      console.warn(`[budget] 后台调用跳过（${contextLabel}）：DAILY_BUDGET_EXCEEDED`);
      return { allowed: false, code: 'DAILY_BUDGET_EXCEEDED', retryAfterMidnightSec: retryAfterMidnightSec(now) };
    }
  }

  return { allowed: true };
}

export interface DailyBudgetSnapshot {
  dateKey: string;
  localDayStartMs: number;
  retryAfterMidnightSec: number;
  totalCostCny: number;
  reservedCostCny: number;
  stickyDebtCostCny: number;
  byProvider: Record<string, { spentCny: number; reservedCny: number; stickyDebtCny: number; limitCny: number }>;
  imageGen: {
    count: number;
    reservedCount: number;
    stickyDebtCount: number;
    maxPerDay: number;
    hasUnpriced: boolean;
  };
  unpricedNote: string;
}

export function getDailyBudgetSnapshot(imageGenMeta?: { maxPerDay: number; hasUnpriced: boolean }): DailyBudgetSnapshot {
  const now = budgetNowMs();
  const todayKey = localDateKey(now);
  const cfg = readDailyBudgetConfig();
  const db = queryDailyUsage(now);
  const res = aggregateInFlight(todayKey);
  const debt = ensureStickyDebt(todayKey);

  const pids = new Set<string>([
    ...Object.keys(db.byProvider),
    ...Object.keys(res.byProvider),
    ...Object.keys(debt.byProvider),
    ...Object.keys(cfg.byProviderCny),
  ]);
  const byProvider: DailyBudgetSnapshot['byProvider'] = {};
  for (const pid of pids) {
    byProvider[pid] = {
      spentCny: db.byProvider[pid]?.costCny ?? 0,
      reservedCny: res.byProvider[pid] ?? 0,
      stickyDebtCny: debt.byProvider[pid] ?? 0,
      limitCny: cfg.byProviderCny[pid] ?? 0,
    };
  }

  return {
    dateKey: todayKey,
    localDayStartMs: db.localDayStartMs,
    retryAfterMidnightSec: retryAfterMidnightSec(now),
    totalCostCny: db.totalCostCny,
    reservedCostCny: res.totalCostCny,
    stickyDebtCostCny: debt.totalCostCny,
    byProvider,
    imageGen: {
      count: db.imageCount,
      reservedCount: res.imageCount,
      stickyDebtCount: debt.imageCount,
      maxPerDay: imageGenMeta?.maxPerDay ?? 20,
      hasUnpriced: imageGenMeta?.hasUnpriced ?? false,
    },
    unpricedNote: '未定价模型不受费用估算拦截，仅按已落库账本计数',
  };
}
