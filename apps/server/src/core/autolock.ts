// 空闲自动锁（v0.14.9）：从写死的 30 分钟改成设置项
//
// ★ 为什么做成设置项：30 分钟是拍脑袋定的。六月要的五档是
//   **5 / 10 / 30 / 60 分钟，以及「从不上锁」**。
// ★ `0` = 从不上锁（不是「立刻锁」）。和 `llm.turn_timeout_ms` 的 0 写法一样，但语义不同：
//   这边是**安全口径**（多久不动就把 KEK 清掉），那边是**运维口径**（等多久算异常）。别照抄。
// ★ 只认白名单里的五个值：不是任意数字，避免「填 7 分钟」这种没人测过的档位。
//   坏数据 / 越界 / 非整数一律**回落默认 30**，不在这里抛错。
// ★ 每次 tick 现读，改完**不用重启**。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

/** 五档（分钟）。`0` = 从不上锁 */
export const AUTOLOCK_OPTIONS = [5, 10, 30, 60, 0] as const;
/** 没配过 / 坏数据的默认值：和 v0.14.8 之前的行为一致 */
export const DEFAULT_AUTOLOCK_MINUTES = 30;

const KEY = 'crypto.autolock_minutes';

/** 白名单校验：不是五档之一就返回 null（调用方决定是回落还是报错） */
export function parseAutolockMinutes(input: unknown): number | null {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  return (AUTOLOCK_OPTIONS as readonly number[]).includes(n) ? n : null;
}

/** 读：没配过 / 坏数据 / 白名单外 → 默认 30；显式 0 → 从不上锁 */
export function readAutolockMinutes(): number {
  const row = getSetting(KEY);
  if (!row || row.plain === null || row.plain === undefined) return DEFAULT_AUTOLOCK_MINUTES;
  const n = parseAutolockMinutes(row.plain);
  return n === null ? DEFAULT_AUTOLOCK_MINUTES : n;
}

/** 写：只收五档之一；返回结果而不是抛错，路由层好翻译成 400 与具体原因 */
export function writeAutolockMinutes(input: unknown): { ok: true; minutes: number } | { ok: false; error: string } {
  const n = parseAutolockMinutes(input);
  if (n === null) {
    const labels = AUTOLOCK_OPTIONS.map((m) => (m === 0 ? '0（从不上锁）' : `${m} 分钟`)).join(' / ');
    return { ok: false, error: `只能是 ${labels}` };
  }
  setSetting(KEY, { plain: String(n) });
  return { ok: true, minutes: n };
}

/**
 * 该不该锁 —— **纯函数**，验收直接 import（和 `timeline` / `toolcards` 同一个路子）。
 *
 * ★ 只对口令模式生效：`auto` 模式的 KEK 来自 configHome 的 master.key，
 *   本来就不该因为「人走开一会儿」被清掉（清掉还得重启才能拿回来）。
 * ★ 已经锁了就不再重复锁，否则每分钟打一条日志。
 * ★ 边界：`idleMs === minutes * 60000` **不算**超时（严格大于才锁），
 *   这样「正好 5 分钟」不会在两个 tick 之间抖。
 */
export function shouldAutoLock(o: { locked: boolean; mode: string; idleMs: number; minutes: number }): boolean {
  if (o.locked) return false;
  if (o.mode !== 'passphrase') return false;
  if (o.minutes <= 0) return false; // 0 = 从不上锁
  return o.idleMs > o.minutes * 60_000;
}
