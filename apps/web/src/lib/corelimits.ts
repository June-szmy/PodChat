// L3 核心记忆与人设字数上限前端纯函数校验与状态模块（v1.20.2）
//
// 无 DOM 依赖，可供 CoreLimitsCard / AgentsTab / AgentProfileForm 共享，也可直接被 node/tsx 单测。
//
// Created by Zhiyu (知鱼)
// Executive Produced by June

export interface CoreLimits {
  persona: number;
  relation: number;
  rules: number;
}

export const CORE_LIMIT_DEFAULTS: CoreLimits = {
  persona: 800,
  relation: 2500,
  rules: 1500,
};

export const CORE_LIMIT_TOTAL_MAX = 8000;
export const CORE_LIMIT_SINGLE_MAX = 4000;
export const CORE_LIMIT_PERSONA_MIN = 1;

export interface CoreLimitsValidation {
  ok: boolean;
  total: number;
  error?: string;
  fieldErrors?: Partial<Record<keyof CoreLimits, string>>;
}

export interface CoreBlockStatus {
  disabled: boolean;
  overLimit: boolean;
  overBy: number;
}

export interface CanSaveAgentProfileInput {
  nextPersona: string;
  beforePersona?: string | null;
  personaLimit: number;
}

export interface CanSaveAgentProfileResult {
  ok: boolean;
  changed: boolean;
  overLimit: boolean;
  overBy: number;
  reason?: string;
}

/** 仅归一化 \r\n / \r -> \n，不做 .trim()（与服务端 core-limits.ts 100% 对齐） */
export function normEol(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 校验三项字数上限：三项均为整数、persona ∈ [1, 4000]、relation/rules ∈ [0, 4000]、合计 <= 8000 */
export function validateCoreLimits(
  limits: Partial<Record<keyof CoreLimits, unknown>>,
): CoreLimitsValidation {
  const fieldErrors: Partial<Record<keyof CoreLimits, string>> = {};
  const keys: (keyof CoreLimits)[] = ['persona', 'relation', 'rules'];
  const labels: Record<keyof CoreLimits, string> = {
    persona: '人设',
    relation: '关系沉淀（relation）',
    rules: '纠偏守则（rules）',
  };

  let total = 0;
  for (const k of keys) {
    const raw = limits[k];
    const min = k === 'persona' ? CORE_LIMIT_PERSONA_MIN : 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      fieldErrors[k] = `${labels[k]}上限必须为整数`;
      continue;
    }
    total += raw;
    if (raw < min || raw > CORE_LIMIT_SINGLE_MAX) {
      fieldErrors[k] =
        k === 'persona'
          ? `人设上限须在 ${CORE_LIMIT_PERSONA_MIN}~${CORE_LIMIT_SINGLE_MAX} 之间（不能为 0）`
          : `${labels[k]}上限须在 0~${CORE_LIMIT_SINGLE_MAX} 之间（0 表示禁用）`;
    }
  }

  const firstFieldError = fieldErrors.persona ?? fieldErrors.relation ?? fieldErrors.rules;
  if (firstFieldError) {
    return { ok: false, total, error: firstFieldError, fieldErrors };
  }

  if (total > CORE_LIMIT_TOTAL_MAX) {
    return {
      ok: false,
      total,
      error: `三项合计 ${total} 字，超过 ${CORE_LIMIT_TOTAL_MAX} 字硬上限（超限 ${total - CORE_LIMIT_TOTAL_MAX} 字）`,
    };
  }

  return { ok: true, total };
}

/** 计算单个 L3 块的禁用与超限状态 */
export function coreBlockStatus(textLength: number, limit: number): CoreBlockStatus {
  const disabled = limit === 0;
  const overLimit = limit > 0 && textLength > limit;
  return {
    disabled,
    overLimit,
    overBy: overLimit ? textLength - limit : 0,
  };
}

/** 用 normEol 精确比对人设是否发生改动（不做 .trim()） */
export function isPersonaChanged(nextPersona: string, beforePersona: string): boolean {
  return normEol(nextPersona) !== normEol(beforePersona);
}

/**
 * 判定 Agent 档案是否允许保存：
 * - 编辑已有 Agent 且人设未改动（normEol 相等）：放行其他字段保存（即便存量超限）。
 * - 新建或人设已改动：校验非空且 <= personaLimit。
 */
export function canSaveAgentProfile({
  nextPersona,
  beforePersona,
  personaLimit,
}: CanSaveAgentProfileInput): CanSaveAgentProfileResult {
  const changed =
    beforePersona === undefined || beforePersona === null
      ? true
      : isPersonaChanged(nextPersona, beforePersona);
  const overLimit = personaLimit > 0 && nextPersona.length > personaLimit;
  const overBy = overLimit ? nextPersona.length - personaLimit : 0;

  if (!changed) {
    return { ok: true, changed: false, overLimit, overBy };
  }
  if (!nextPersona.trim()) {
    return {
      ok: false,
      changed: true,
      overLimit: false,
      overBy: 0,
      reason: '人设不能为空',
    };
  }
  if (overLimit) {
    return {
      ok: false,
      changed: true,
      overLimit: true,
      overBy,
      reason: `人设超过 ${personaLimit} 字上限（当前 ${nextPersona.length} 字，超限 ${overBy} 字），请压缩后再保存`,
    };
  }
  return { ok: true, changed: true, overLimit: false, overBy: 0 };
}
