// 口令口失败限流（v1.9.1）
//
// Created by Zhili
// Executive Produced by June
/**
 * 为什么要单开一套（不复用 LAN 令牌那套）：
 *   - LAN 限流只数「令牌错」，而且 `app.ts` 对回环请求直接放行 —— 本机进程正好是这里要防的；
 *   - 这里数的是「口令错」，`/api/unlock` 与 `/api/passphrase` **共用同一个桶**（否则两边各 8 次 = 16 次）。
 *
 * ★ 进程内计数：重启清零，与冷却/配额同一套口径（KNOWN-ISSUES 里写明）。
 * ★ 锁期：不累加、不续期；请求只拿到剩余秒数。
 */

/** 参数：默认 10 分钟 8 次 → 锁 5 分钟；验收用环境变量缩短锁时长 */
const envNum = (name: string, fallback: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const AUTH_FAIL_WINDOW_MS = envNum('PODCHAT_AUTH_WINDOW_MS', 10 * 60 * 1000);
export const AUTH_FAIL_MAX = envNum('PODCHAT_AUTH_MAX', 8);
export const AUTH_LOCK_MS = envNum('PODCHAT_AUTH_LOCK_MS', 5 * 60 * 1000);

type Bucket = { count: number; firstAt: number };

const failures = new Map<string, Bucket>();
const lockedUntil = new Map<string, number>();

/**
 * 源地址归一：`::1` / `::ffff:127.0.0.1` / `127.0.0.1` 都算「本机同一个桶」。
 * 不归一的话，`::ffff:` 与裸 v4 两种写法会各给 8 次额度。
 */
export function authLimitKey(ip: string | undefined): string {
  const raw = String(ip ?? '').trim().toLowerCase();
  if (!raw) return 'unknown';
  const v4 = raw.replace(/^::ffff:/, '');
  if (v4 === '::1' || v4 === '127.0.0.1' || v4 === 'localhost') return 'local';
  return raw;
}

export interface AuthLimitState {
  blocked: boolean;
  retryAfterSec?: number;
}

/** 执行前查：锁着就直接挡（不续期、不累加） */
export function checkAuthLimit(ip: string | undefined): AuthLimitState {
  const key = authLimitKey(ip);
  const until = lockedUntil.get(key);
  if (!until) return { blocked: false };
  const left = until - Date.now();
  if (left <= 0) {
    lockedUntil.delete(key);
    failures.delete(key);
    return { blocked: false };
  }
  return { blocked: true, retryAfterSec: Math.ceil(left / 1000) };
}

/** 失败一次：到阈值就上锁；锁着时再失败不续期 */
export function noteAuthFailure(ip: string | undefined): AuthLimitState {
  const key = authLimitKey(ip);
  const locked = checkAuthLimit(ip);
  if (locked.blocked) return locked;
  const now = Date.now();
  const b = failures.get(key);
  if (!b || now - b.firstAt > AUTH_FAIL_WINDOW_MS) {
    failures.set(key, { count: 1, firstAt: now });
    return { blocked: false };
  }
  b.count += 1;
  if (b.count >= AUTH_FAIL_MAX) {
    // ★ 这一响仍然按「口令不对」回 401（本次尝试已经发生了）；锁从**下一响**开始算
    lockedUntil.set(key, now + AUTH_LOCK_MS);
    failures.delete(key);
    return { blocked: false };
  }
  return { blocked: false };
}

/** 成功一次：清零（锁着时不会走到这里，调用方先 check） */
export function noteAuthSuccess(ip: string | undefined): void {
  const key = authLimitKey(ip);
  failures.delete(key);
  lockedUntil.delete(key);
}

/** 仅测试用：清空全部计数 */
export function resetAuthLimit(): void {
  failures.clear();
  lockedUntil.clear();
}
