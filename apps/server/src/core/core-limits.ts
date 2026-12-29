// L3 核心块与 Agent 人设字数上限全局配置（v1.20.2）
//
// ★ 唯一校验源与原子事务更新：
//   - 持久化于 settings['memory.core_limits']（JSON 串，零 DDL），含单调递增 version。
//   - 8,000 为配置预算与新建/修改写入硬顶；降限后未压缩存量完整注入为明示例外态。
//   - relation / rules 允许设为 0（禁用态：不注入、不可写/回滚、保留存量）；persona 下限 1。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from './repo.js';

export type CoreBlock = 'relation' | 'rules';
export type CoreLimitKey = 'persona' | CoreBlock;

export interface CoreLimits {
  persona: number;
  relation: number;
  rules: number;
}

export interface CoreLimitsRecord extends CoreLimits {
  version: number;
}

export const CORE_LIMIT_DEFAULTS: CoreLimits = {
  persona: 800,
  relation: 2500,
  rules: 1500,
};

export const CORE_LIMIT_TOTAL_MAX = 8000;
export const CORE_LIMIT_SINGLE_MAX = 4000;
export const CORE_LIMIT_PERSONA_MIN = 1;
export const SETTING_KEY = 'memory.core_limits';

/** 仅将 \r\n / \r 统一为 \n，不做 .trim() */
export function normEol(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function validateCoreLimits(input: unknown): { ok: true; limits: CoreLimits } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '配置对象不能为空' };
  }
  const obj = input as Record<string, unknown>;
  const keys: CoreLimitKey[] = ['persona', 'relation', 'rules'];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
      return { ok: false, error: `${k} 上限必须为非负整数` };
    }
  }
  const persona = obj.persona as number;
  const relation = obj.relation as number;
  const rules = obj.rules as number;

  if (persona < CORE_LIMIT_PERSONA_MIN || persona > CORE_LIMIT_SINGLE_MAX) {
    return {
      ok: false,
      error: `persona 上限须在 ${CORE_LIMIT_PERSONA_MIN}~${CORE_LIMIT_SINGLE_MAX} 字之间（当前 ${persona}）`,
    };
  }
  if (relation < 0 || relation > CORE_LIMIT_SINGLE_MAX) {
    return {
      ok: false,
      error: `relation 上限须在 0~${CORE_LIMIT_SINGLE_MAX} 字之间（当前 ${relation}）`,
    };
  }
  if (rules < 0 || rules > CORE_LIMIT_SINGLE_MAX) {
    return {
      ok: false,
      error: `rules 上限须在 0~${CORE_LIMIT_SINGLE_MAX} 字之间（当前 ${rules}）`,
    };
  }
  const total = persona + relation + rules;
  if (total > CORE_LIMIT_TOTAL_MAX) {
    return {
      ok: false,
      error: `三项字数上限合计 ${total} 字，超过配置预算上限 ${CORE_LIMIT_TOTAL_MAX} 字`,
    };
  }
  return { ok: true, limits: { persona, relation, rules } };
}

function parseRecord(plain: string | null | undefined): CoreLimitsRecord {
  if (!plain) return { ...CORE_LIMIT_DEFAULTS, version: 0 };
  try {
    const parsed = JSON.parse(plain) as Partial<CoreLimitsRecord>;
    const v = validateCoreLimits({
      persona: parsed.persona,
      relation: parsed.relation,
      rules: parsed.rules,
    });
    if (!v.ok) return { ...CORE_LIMIT_DEFAULTS, version: 0 };
    const version =
      typeof parsed.version === 'number' && Number.isInteger(parsed.version) && parsed.version >= 0
        ? parsed.version
        : 0;
    return { ...v.limits, version };
  } catch {
    return { ...CORE_LIMIT_DEFAULTS, version: 0 };
  }
}

export function readCoreLimitsRecord(): CoreLimitsRecord {
  const row = getSetting(SETTING_KEY);
  return parseRecord(row?.plain);
}

export function readCoreLimits(): CoreLimits {
  const { persona, relation, rules } = readCoreLimitsRecord();
  return { persona, relation, rules };
}

export function coreLimit(block: CoreLimitKey): number {
  return readCoreLimits()[block];
}

export type UpdateCoreLimitsResult =
  | { ok: true; limits: CoreLimits; version: number }
  | { ok: false; status: 400; error: string }
  | { ok: false; status: 409; code: 'VERSION_CONFLICT'; error: string; currentVersion: number; limits: CoreLimits };

export function updateCoreLimits(
  patch: Partial<CoreLimits> | { reset: true },
  opts?: { expectedVersion?: number },
): UpdateCoreLimitsResult {
  if (opts?.expectedVersion !== undefined) {
    if (
      typeof opts.expectedVersion !== 'number' ||
      !Number.isFinite(opts.expectedVersion) ||
      !Number.isInteger(opts.expectedVersion) ||
      opts.expectedVersion < 0
    ) {
      return { ok: false, status: 400, error: 'expectedVersion 必须为非负整数' };
    }
  }

  const isReset = 'reset' in patch && patch.reset === true;
  if (!isReset) {
    const p = patch as Partial<CoreLimits>;
    if (p.persona === undefined && p.relation === undefined && p.rules === undefined) {
      return { ok: false, status: 400, error: '至少需要提供 persona / relation / rules 其中一项，或传 reset: true' };
    }
  }

  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readCoreLimitsRecord();
    if (opts?.expectedVersion !== undefined && opts.expectedVersion !== current.version) {
      db.exec('ROLLBACK');
      return {
        ok: false,
        status: 409,
        code: 'VERSION_CONFLICT',
        error: `配置版本冲突（期望 ${opts.expectedVersion}，当前 ${current.version}），请刷新后重试`,
        currentVersion: current.version,
        limits: { persona: current.persona, relation: current.relation, rules: current.rules },
      };
    }

    const candidate = isReset
      ? { ...CORE_LIMIT_DEFAULTS }
      : {
          persona: (patch as Partial<CoreLimits>).persona !== undefined ? (patch as Partial<CoreLimits>).persona : current.persona,
          relation: (patch as Partial<CoreLimits>).relation !== undefined ? (patch as Partial<CoreLimits>).relation : current.relation,
          rules: (patch as Partial<CoreLimits>).rules !== undefined ? (patch as Partial<CoreLimits>).rules : current.rules,
        };

    const checked = validateCoreLimits(candidate);
    if (!checked.ok) {
      db.exec('ROLLBACK');
      return { ok: false, status: 400, error: checked.error };
    }

    const nextVersion = current.version + 1;
    const nextRecord: CoreLimitsRecord = { ...checked.limits, version: nextVersion };
    setSetting(SETTING_KEY, { plain: JSON.stringify(nextRecord) });
    db.exec('COMMIT');
    return { ok: true, limits: checked.limits, version: nextVersion };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback error */
    }
    throw err;
  }
}
