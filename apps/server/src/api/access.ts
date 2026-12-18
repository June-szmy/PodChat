// 访问门禁的唯一判定点：令牌需求 / 凭证验证 / 限流顺序 / Host 与 Origin
//
// ★ v1.12.0-remote.1 远程访问模式（DESIGN-20261218-remote-access-draft.md v2.2）：
//   - app.ts（HTTP）、ws.ts（WebSocket 握手）、routes/lan.ts（/api/lan/auth）共用这一份
//   - 远程激活时回环不再免令牌；远程不认查询串 ?token=
//   - 远程桶 'remote'：先验凭证（正确凭证即便桶在封禁期也放行），无效才计数/封禁
//   - 非远程（LAN / 严格回环）保持旧顺序与旧桶（按对端 IP）
//
// Created by Zhili
// Executive Produced by June
import { timingSafeEqual } from 'node:crypto';
import {
  COOKIE_NAME,
  activeTokenOf,
  authBlockedFor,
  clearAuthFailures,
  cookieMatches,
  isAllowedHost,
  isLoopbackAddress,
  lanActive,
  noteAuthFailure,
  normalizeAddr,
  strictLoopback,
  tokenCookieValue,
} from '../core/lan.js';
import { isRemoteHostHeader, remoteActive, remoteOrigin } from '../core/remote.js';

/** 不需要令牌的接口：登录本身，以及「我到底要不要令牌」这一个只回一个布尔值的探针 */
const AUTH_EXEMPT = new Set(['/api/lan/auth', '/api/lan/required']);

/** 远程模式激活时所有失败共用的桶（回环 / 对端 IP 在隧道后没有区分意义） */
export const REMOTE_BUCKET = 'remote';

/** `/api/ext/*` 的路径判定。先规范化再判前缀，防 `/api/ext/../chats` 绕过。 */
export function isExtPath(rawUrl: string): boolean {
  try {
    return new URL(rawUrl, 'http://x').pathname.startsWith('/api/ext/');
  } catch {
    return (rawUrl.split('?')[0] ?? '').startsWith('/api/ext/');
  }
}

/** 三种令牌门禁（LAN / 严格回环测试 / 远程）任一开着。 */
export function authModeActive(): boolean {
  return lanActive() || strictLoopback() || remoteActive();
}

/**
 * 这条 URL 要不要访问令牌。
 * 静态壳子、/api/ext/*、两个豁免口都不要；其余 /api/* 在任一认证模式开着时要。
 */
export function needsToken(reqUrl: string): boolean {
  if (!authModeActive()) return false;
  if (isExtPath(reqUrl)) return false;
  const path = reqUrl.split('?')[0] ?? '';
  if (!path.startsWith('/api/')) return false;
  return !AUTH_EXEMPT.has(path);
}

/** 回环免令牌只属于非远程、非严格测试的旧形态。 */
export function loopbackFree(ip: string | undefined | null): boolean {
  return !strictLoopback() && !remoteActive() && isLoopbackAddress(ip);
}

/** Host 白名单：旧名单（LAN 开时含字面私网 IP）或当前远程 host。 */
export function hostAllowed(hostHeader: string | undefined | null): boolean {
  const raw = hostHeader ?? '';
  if (isRemoteHostHeader(raw)) return true;
  const host = normalizeAddr(raw.split(':')[0]);
  return isAllowedHost(host, lanActive());
}

export function tokenCookieHeader(token: string, secure: boolean): string {
  return `${COOKIE_NAME}=${tokenCookieValue(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secure ? '; Secure' : ''}`;
}

/**
 * Origin 校验（HTTP 写请求的 CSRF、WS 握手共用）。
 * - Host 命中当前远程 host：只认与 remote.origin 归一后完全相等的 Origin。
 * - 其余（本地 / LAN）：沿用旧口径——允许名单或 Host 白名单（+端口为空或本端口）。
 *   WS 传入 extraLocalOrigins 时保持旧口径「名单内直接过，或 Host 白名单过」。
 * - 缺 Origin 由调用方决定（旧口径放行）；解析失败（含字面 "null"）一律拒绝。
 */
export function originAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  port: number,
  extraLocalOrigins: string[] = [],
): boolean {
  if (!originHeader) return true;
  let u: URL;
  try {
    u = new URL(originHeader);
  } catch {
    return false;
  }
  if (isRemoteHostHeader(hostHeader)) {
    return u.origin === remoteOrigin();
  }
  if (extraLocalOrigins.includes(originHeader)) return true;
  if (!isAllowedHost(normalizeAddr(u.hostname), lanActive())) return false;
  if (extraLocalOrigins.length > 0) return true;
  return u.port === String(port) || u.port === '';
}

export function tokensEqual(given: string, want: string): boolean {
  if (!given || !want || given.length !== want.length) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function headerString(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v.join('; ') : v;
}

function queryToken(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  const q = rawUrl.indexOf('?');
  if (q < 0) return '';
  const params = new URLSearchParams(rawUrl.slice(q + 1));
  return params.get('token') ?? '';
}

export interface TokenRequest {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

export interface TokenPick {
  token: string;
  via: 'header' | 'cookie' | 'query' | 'none';
}

/**
 * 从请求里取候选令牌：Authorization Bearer → x-podchat-token → cookie →（仅允许时）query。
 * 远程激活时 allowQuery 必须为 false（?token= 会进云端访问日志和浏览器历史）。
 */
export function tokenFromRequest(req: TokenRequest, allowQuery: boolean): TokenPick {
  const headers = req.headers ?? {};
  const auth = headers['authorization'];
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return { token: auth.replace(/^Bearer\s+/i, '').trim(), via: 'header' };
  }
  const custom = headers['x-podchat-token'];
  if (typeof custom === 'string' && custom.trim()) return { token: custom.trim(), via: 'header' };
  const want = activeTokenOf();
  if (cookieMatches(headerString(headers['cookie']), want)) {
    return { token: want, via: 'cookie' };
  }
  if (allowQuery) {
    const qt = queryToken(req.url);
    if (qt) return { token: qt, via: 'query' };
  }
  return { token: '', via: 'none' };
}

export function checkCredential(req: TokenRequest, allowQuery: boolean): { ok: boolean; via: TokenPick['via'] } {
  const pick = tokenFromRequest(req, allowQuery);
  return { ok: tokensEqual(pick.token, activeTokenOf()), via: pick.via };
}

export type VerifyFailure = { ok: false; status: 401 | 429; retryAfterSec?: number; hadAny: boolean };
export type VerifySuccess = { ok: true; via: TokenPick['via'] };
export type VerifyResult = VerifySuccess | VerifyFailure;

/**
 * 验证凭证并套用失败限流。
 * - 非远程：先查桶（封禁期内对的也 429）→ 验证 → 失败计数（旧行为，accept-lan 固定）。
 * - 远程：先验凭证，对的直接清桶放行；错的才看桶 / 记失败（remote 桶共享）。
 */
export function verifyCredentialWithLimit(
  req: TokenRequest,
  ip: string | undefined,
  opts: { allowQuery?: boolean } = {},
): VerifyResult {
  const remote = remoteActive();
  const allowQuery = opts.allowQuery ?? !remote;
  const bucket = remote ? REMOTE_BUCKET : (ip ?? 'unknown');

  if (!remote) {
    const wait = authBlockedFor(ip);
    if (wait > 0) return { ok: false, status: 429, retryAfterSec: Math.ceil(wait / 1000), hadAny: false };
    const c = checkCredential(req, allowQuery);
    if (c.ok) {
      clearAuthFailures(ip);
      return { ok: true, via: c.via };
    }
    const r = noteAuthFailure(ip);
    if (r.blocked) return { ok: false, status: 429, retryAfterSec: Math.ceil(r.retryAfterMs / 1000), hadAny: c.via !== 'none' };
    return { ok: false, status: 401, hadAny: c.via !== 'none' };
  }

  // 远程：先验凭证
  const c = checkCredential(req, false);
  if (c.ok) {
    clearAuthFailures(bucket);
    return { ok: true, via: c.via };
  }
  const wait = authBlockedFor(bucket);
  if (wait > 0) return { ok: false, status: 429, retryAfterSec: Math.ceil(wait / 1000), hadAny: c.via !== 'none' };
  const r = noteAuthFailure(bucket);
  if (r.blocked) return { ok: false, status: 429, retryAfterSec: Math.ceil(r.retryAfterMs / 1000), hadAny: c.via !== 'none' };
  return { ok: false, status: 401, hadAny: c.via !== 'none' };
}

/**
 * `/api/lan/auth` 的 body token 登录校验（与 HTTP/WS 共用 remote 桶）。
 * 非远程：不计失败、不封禁（旧行为）；远程：无效计入 remote 桶，封禁期内 429。
 */
export function verifyBodyToken(
  given: string,
  remote: boolean,
): { ok: true } | { ok: false; status: 401 | 429; retryAfterSec?: number } {
  const valid = tokensEqual(given, activeTokenOf());
  if (!remote) {
    return valid ? { ok: true } : { ok: false, status: 401 };
  }
  if (valid) {
    clearAuthFailures(REMOTE_BUCKET);
    return { ok: true };
  }
  const wait = authBlockedFor(REMOTE_BUCKET);
  if (wait > 0) return { ok: false, status: 429, retryAfterSec: Math.ceil(wait / 1000) };
  const r = noteAuthFailure(REMOTE_BUCKET);
  if (r.blocked) return { ok: false, status: 429, retryAfterSec: Math.ceil(r.retryAfterMs / 1000) };
  return { ok: false, status: 401 };
}
