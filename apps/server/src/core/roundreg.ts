// 活跃轮注册表（DESIGN v0.20 v2.5 §5.5）——纯进程内状态机，不碰库
//
// 为什么需要它：`busy` 闸不能只判「有没有一轮」，也不能用布尔锁：
//   · 用户连发两条是两条合法的轮，布尔锁会被第一条的释放清空（小克第一轮抓的）；
//   · 用户路径不登记的话，用户轮跑着时外部 trigger 会直接叠上来（千问/小克都抓了）。
//
// 口径：
//   · **登记不互斥**：用户轮来一个登记一个；只有外部 `tryClaimExternalRound` 要求计数为 0。
//   · **心跳续租**：`touchRound` 刷新 lastTouchAt；僵尸判据是「10 分钟没有进展」，不是固定 TTL。
//   · **绝对寿命**：30 分钟，心跳一直续也清（防「每 9 分钟吐一个空 delta」的僵尸占闸）。
//   · 清理不静默：`sweepStaleRounds()` 返回被清列表，调用方打 WARN + 落 system_note。
//
// Created by Zhili
// Executive Produced by June
import { ulid } from './ulid.js';

export type RoundKind = 'user' | 'external';

export interface RoundEntry {
  token: string;
  kind: RoundKind;
  startedAt: number;
  lastTouchAt: number;
}

/** 心跳停了 10 分钟 = 僵尸（§5.5 第 5 条）。 */
export const ROUND_STALE_MS = 10 * 60_000;
/** 绝对寿命 30 分钟：心跳一直续也清。 */
export const ROUND_MAX_LIFETIME_MS = 30 * 60_000;

export interface SweptRound {
  chatId: string;
  token: string;
  kind: RoundKind;
  reason: 'stale' | 'lifetime';
  idleMs: number;
  lifetimeMs: number;
}

const registry = new Map<string, Map<string, RoundEntry>>();

/**
 * ★ v1.8：每个 chat **起过几轮**的单调计数（只增不减，不跟注册表一起清）。
 *
 * 为什么需要它：外部 `wait` 要判断「这一轮真的存在过」。只靠 400ms 采样 `activeRounds>0`
 * 会漏掉「起落都在一拍内」的极快 pass 轮（小克/小嘎/猫猫 2026-12-08 一起指出的）；
 * 而计数是单调的，入口取个快照、之后只比大小就对时序免疫。
 *
 * ★ 进程内、重启归零 —— 和上面那张表同一个寿命。
 */
const epochs = new Map<string, number>();

/** 这个 chat 起过多少轮（单调）。 */
export function roundEpoch(chatId: string): number {
  return epochs.get(chatId) ?? 0;
}

/** 某个 token 现在还在注册表里吗（外部 `/wait` 的 `roundToken` 判据）。 */
export function isRoundActive(chatId: string, token: string): boolean {
  return registry.get(chatId)?.has(token) ?? false;
}

function bucket(chatId: string): Map<string, RoundEntry> {
  let m = registry.get(chatId);
  if (!m) {
    m = new Map();
    registry.set(chatId, m);
  }
  return m;
}

/** 登记一个活跃轮，返回 token。**不互斥** —— 用户连发两条就登记两个。 */
export function registerRound(chatId: string, opts: { kind: RoundKind; now?: number; token?: string }): string {
  const now = opts.now ?? Date.now();
  const token = opts.token ?? ulid();
  bucket(chatId).set(token, { token, kind: opts.kind, startedAt: now, lastTouchAt: now });
  epochs.set(chatId, roundEpoch(chatId) + 1);
  return token;
}

/** 注销；token 不匹配不动（防 A 释放 B 的轮）。 */
export function unregisterRound(chatId: string, token: string | null | undefined): boolean {
  if (!token) return false;
  const m = registry.get(chatId);
  if (!m) return false;
  const ok = m.delete(token);
  if (m.size === 0) registry.delete(chatId);
  return ok;
}

/** 续租（心跳）：刷新最后进展时间。 */
export function touchRound(chatId: string, token: string | null | undefined, now = Date.now()): boolean {
  if (!token) return false;
  const e = registry.get(chatId)?.get(token);
  if (!e) return false;
  e.lastTouchAt = now;
  return true;
}

/** 当前活跃轮数（含用户轮与外部 claim）。 */
export function activeRounds(chatId: string): number {
  return registry.get(chatId)?.size ?? 0;
}

export function totalActiveRounds(): number {
  let n = 0;
  for (const m of registry.values()) n += m.size;
  return n;
}

export function activeRoundChatIds(): string[] {
  return [...registry.keys()];
}

export function roundEntries(chatId: string): RoundEntry[] {
  return [...(registry.get(chatId)?.values() ?? [])];
}

/** 这个 chat 有没有外部 claim（调试/状态位用）。 */
export function hasExternalClaim(chatId: string): boolean {
  return roundEntries(chatId).some((e) => e.kind === 'external');
}

/**
 * 清理僵尸轮：先 sweep，再判「计数 = 0 且没有别的外部 claim」。
 * ★ 同步函数（进程内 Map，无 await），所以不需要 epoch 二次判定。
 */
export function tryClaimExternalRound(chatId: string, now = Date.now(), token?: string): string | null {
  sweepStaleRounds(now);
  if (activeRounds(chatId) > 0) return null;
  return registerRound(chatId, { kind: 'external', now, token });
}

/** 清僵尸：心跳停 10 分钟，或总时长超 30 分钟。返回被清的项（调用方负责留痕）。 */
export function sweepStaleRounds(now = Date.now()): SweptRound[] {
  const swept: SweptRound[] = [];
  for (const [chatId, m] of registry) {
    for (const [token, e] of m) {
      const idleMs = now - e.lastTouchAt;
      const lifetimeMs = now - e.startedAt;
      const lifetime = lifetimeMs > ROUND_MAX_LIFETIME_MS;
      const stale = idleMs > ROUND_STALE_MS;
      if (!lifetime && !stale) continue;
      m.delete(token);
      swept.push({ chatId, token, kind: e.kind, reason: lifetime ? 'lifetime' : 'stale', idleMs, lifetimeMs });
    }
    if (m.size === 0) registry.delete(chatId);
  }
  return swept;
}

/** 验收用：清空整个注册表（生产代码不要调）。 */
export function __resetRoundReg(): void {
  registry.clear();
  epochs.clear();
}
