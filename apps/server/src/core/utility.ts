// 后台用途档（v0.19.1）：门控 / 摘要用哪个模型
//
// ★ 为什么单独一个文件：
//   它比聊天档多三件事——**窗口预检**（摘要输入最长）、**熔断**（provider 挂了别每轮白撞）、
//   **跳过时要留原因**（utility_unavailable / utility_too_small / utility_no_window）。
//   这三件放在 gate / summarize 里各写一遍，迟早漂。
//
// ★ 熔断分两种 key：
//   鉴权失败（401/403）是 **provider 级**（key 坏了，该家全坏）；
//   模型 404 是 **模型级**（同一家的别的模型还能用）。
//   做成一个全局布尔，换个用途模型也被误杀 —— 验收里专门盯这条。
//
// Created by Zhili
// Executive Produced by June
import { providerConfig } from '../providers/index.js';
import { getModelMeta, resolveUtilityModel, type ResolvedModel } from './modeltier.js';

export type UtilitySkipReason = 'utility_unavailable' | 'utility_too_small' | 'utility_no_window';

export interface UtilityChoice {
  providerId: string;
  modelId: string;
  choice: ResolvedModel;
}

export type UtilityPick = { picked: UtilityChoice } | { skip: UtilitySkipReason; detail?: string };

/**
 * 熔断时长：默认 10 分钟；测试用 `PODCHAT_UTILITY_CIRCUIT_MS=1000` 注入短值。
 * ★ 进程内状态，重启即清 —— 刻意不做持久化：配置改好了就该立刻重试。
 */
const CIRCUIT_MS = Math.max(1000, Number(process.env.PODCHAT_UTILITY_CIRCUIT_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000);
const providerCircuit = new Map<string, number>();
const modelCircuit = new Map<string, number>();

function circuitOpen(map: Map<string, number>, key: string): boolean {
  const until = map.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    map.delete(key);
    return false;
  }
  return true;
}

/** 配置变更（改用途模型 / 换 provider key）时清掉熔断：别让人换完 key 还白等 10 分钟 */
export function clearUtilityCircuits(): void {
  providerCircuit.clear();
  modelCircuit.clear();
}

/** 记一次失败：鉴权 → provider 级；模型不存在 → 模型级；其它不熔断（每轮重试是预期行为） */
export function markUtilityFailure(providerId: string, modelId: string, code: string | undefined): void {
  const until = Date.now() + CIRCUIT_MS;
  if (code === 'BAD_KEY' || code === 'FORBIDDEN' || code === 'LOCKED') {
    providerCircuit.set(providerId, until);
    return;
  }
  if (code === 'NOT_FOUND') {
    modelCircuit.set(`${providerId}::${modelId}`, until);
  }
}

/**
 * 挑一个可用的用途模型。
 * - 没配 → 返回 null（调用方用房间档，不记 reason）
 * - 跳过 → 返回 reason（调用方记进账本 detail.reason，并且**仍然用房间档跑**）
 */
export function pickUtility(purpose: 'gate' | 'summary', estTokens: number): UtilityPick | null {
  const u = resolveUtilityModel();
  if (!u?.providerId || !u.modelId) return null;
  const pid = u.providerId;
  const mid = u.modelId;

  // 本地可判的不可用：provider 被删 / 锁着 / key 解不开
  let cfgOk = true;
  try {
    providerConfig(pid);
  } catch {
    cfgOk = false;
  }
  if (!cfgOk) return { skip: 'utility_unavailable', detail: 'provider 不可用' };
  if (circuitOpen(providerCircuit, pid)) return { skip: 'utility_unavailable', detail: '鉴权熔断中' };
  if (circuitOpen(modelCircuit, `${pid}::${mid}`)) return { skip: 'utility_unavailable', detail: '模型熔断中' };

  /**
   * 窗口预检：
   * - 摘要的输入最长，窗口未知就别省这一次（否则先超长再重试 = 两次钱）；
   * - 门控输入短，窗口未知也让它上（否则「窗口没登记」的模型永远用不了）。
   */
  const meta = getModelMeta(pid, mid);
  const win = meta?.context_window ?? null;
  if (purpose === 'summary') {
    if (win == null) return { skip: 'utility_no_window', detail: '窗口未登记，摘要不用它' };
    if (estTokens > win * 0.8) return { skip: 'utility_too_small', detail: `输入约 ${estTokens}，超过窗口 80%` };
  }

  return { picked: { providerId: pid, modelId: mid, choice: { providerId: pid, modelId: mid, tier: 'primary' } } };
}
