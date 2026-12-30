// R3a 统一出站模块（DESIGN-20261213-r3a-outbound-abort-draft.md v5.1 §3.1）
//
// 全仓唯一出站 HTTP/HTTPS 入口（同一份 npm undici@8.14.1）：
// - 5 层路由状态机（仅认 PODCHAT_PROXY / PODCHAT_NO_PROXY / PODCHAT_PROXY_DISABLE，默认不继承系统代理）
// - 三环单向棘轮（RING_SENSITIVE_LOCAL < RING_PRIVATE < RING_PUBLIC）+ per-chain 一次性 Agent 原子 lookup 防 SSRF 逐跳重定向
// - 随全局 llm.turn_timeout_ms 动态重建的 undici headersTimeout / bodyTimeout 兜底
// - 信号首因追踪（external vs timeout）与全出口安全脱敏重构（绝不泄漏原 .cause / .input / 凭据）
// - 双门禁测试钩子（仅 PODCHAT_TEST === '1' 且 DATA_DIR 位于 tmp/ 下可用）
//
// Created by Zhiyu
// Executive Produced by June
import dns from 'node:dns';
import path from 'node:path';
import {
  fetch as undiciFetch,
  ProxyAgent,
  Agent,
  Pool,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from 'undici';
import { appRoot, dataDir } from '../config.js';
import { DEFAULT_TURN_TIMEOUT_MS, readTurnTimeoutMs } from './limits.js';

export type { Dispatcher, UndiciRequestInit, UndiciResponse };

// ---------------------------------------------------------------- §3.1.1 类型与错误契约

export type OutboundPurpose =
  | 'llm_stream'
  | 'llm_models'
  | 'vision'
  | 'video_vlm'
  | 'video_upload'
  | 'image_gen'
  | 'web_search'
  | 'web_fetch'
  | 'oauth_token';

export interface OutboundContext {
  purpose: OutboundPurpose;
  providerId?: string;
  providerKind?: string;
  chatId?: string;
  /** 仅用于真正的硬直连豁免（如本地探针）；Ollama 适配器不传此项，改由默认层直连 */
  forceDirect?: boolean;
  /** 可选超时（ms）；与 init.signal 组合并记录首因 */
  timeoutMs?: number;
  /** 仅用于错误出口与日志脱敏的调用方已知敏感串（如 apiKey），绝不传入 resolver */
  redactSecrets?: string[];
  /**
   * v1.17.0 强公网护栏（web_fetch 本地直连）：设定后，发起前按 URL 字面量硬拒低环目标，
   * 直连全跳 DNS 守卫把 floorRing 抬到至少 minRing；缺省 undefined 时与既有行为完全一致。
   */
  minRing?: 0 | 1 | 2;
}

export interface OutboundRouteInput {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: string;
  readonly origin: string;
  readonly purpose: OutboundPurpose;
  readonly providerId?: string;
  readonly providerKind?: string;
}

export type OutboundResolverDecision =
  | { action: 'inherit' }
  | { action: 'direct' }
  | {
      action: 'proxy';
      proxyUrl: string;
      noProxyMode?: 'inherit' | 'clear' | 'replace';
      noProxy?: string;
    };

export type OutboundProxyResolver = (input: OutboundRouteInput) => OutboundResolverDecision;

export type OutboundErrorCode =
  | 'INVALID_URL'
  | 'URL_USERINFO_FORBIDDEN'
  | 'INVALID_PROXY_URL'
  | 'UNSUPPORTED_PROXY_PROTOCOL'
  | 'RESOLVER_ERROR'
  | 'PROXY_AUTH_LOCKED'
  | 'PROXY_CONNECT_FAILED'
  | 'NETWORK_ERROR'
  | 'TARGET_RING_BLOCKED'
  | 'REDIRECT_TO_LOCAL_BLOCKED'
  | 'REDIRECT_NOT_FOLLOWED'
  | 'TOO_MANY_REDIRECTS'
  | 'UNREPLAYABLE_REDIRECT_BODY'
  | 'TIMEOUT'
  | 'ABORTED';

export type ProxyDirectReason =
  | 'loopback'
  | 'force_direct'
  | 'proxy_disabled'
  | 'custom_direct'
  | 'ollama_default'
  | 'no_proxy'
  | 'none';

export type ProxyResolution =
  | { mode: 'direct'; reason: ProxyDirectReason }
  | { mode: 'proxy'; proxyUrl: string; reason: 'custom_proxy' | 'env_proxy' };

export interface OutboundFetchResult {
  response: UndiciResponse;
  cleanup: () => void;
}

export interface OutboundTextResult {
  response: UndiciResponse;
  ok: boolean;
  status: number;
  headers: UndiciResponse['headers'];
  url: string;
  text: string;
}

export interface OutboundJsonResult<T = unknown> {
  response: UndiciResponse;
  ok: boolean;
  status: number;
  headers: UndiciResponse['headers'];
  url: string;
  text: string;
  json: T | undefined;
}

export class OutboundError extends Error {
  readonly code: OutboundErrorCode;
  readonly retryable: boolean;
  readonly abortCause?: 'external' | 'timeout';
  readonly retireProxyPool?: ProxyPoolRetireFn;
  constructor(
    code: OutboundErrorCode,
    message: string,
    opts: { retryable: boolean; abortCause?: 'external' | 'timeout'; retireProxyPool?: ProxyPoolRetireFn },
  ) {
    super(message); // 绝不传 { cause: rawErr }，防未脱敏原始错误/URL.input 泄漏
    this.name = code === 'ABORTED' ? 'AbortError' : code === 'TIMEOUT' ? 'TimeoutError' : 'OutboundError';
    this.code = code;
    this.retryable = opts.retryable;
    if (opts.abortCause !== undefined) this.abortCause = opts.abortCause;
    if (opts.retireProxyPool !== undefined)
      Object.defineProperty(this, 'retireProxyPool', { value: opts.retireProxyPool, enumerable: false, writable: false, configurable: false });
  }
}

/**
 * R3b：DB 代理凭据在 vault 锁着时不可解密。
 * 由 Layer 4 的 resolver 抛出，出站状态机把它转成 PROXY_AUTH_LOCKED（不降级直连）。
 */
export class ProxyAuthLockedError extends Error {
  constructor() {
    super('代理凭据已加密：请到「设置 → 安全」解锁后重试');
    this.name = 'ProxyAuthLockedError';
  }
}

// ---------------------------------------------------------------- §3.1.2 地址三环分类、回环与 NO_PROXY

export const RING_SENSITIVE_LOCAL = 0 as const;
export const RING_PRIVATE = 1 as const;
export const RING_PUBLIC = 2 as const;
export type AddressRing = 0 | 1 | 2;

const PRIVATE_HOSTNAME_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa', '.corp'] as const;
const REDACT_MASK = '***';

function stripHostWrapper(raw: string): string {
  let h = String(raw ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  if (h.endsWith('.')) {
    h = h.slice(0, -1);
  }
  return h;
}

function parseStrictIpv4Bytes(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const p = parts[i];
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv4BytesWithShorthand(host: string): [number, number, number, number] | null {
  const strict = parseStrictIpv4Bytes(host);
  if (strict) return strict;
  // 兼容直接传入 WHATWG 简写 IPv4（如 127.1 / 2130706433 / 0x7f000001）
  if (!/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+)){0,3}$/i.test(host)) {
    return null;
  }
  try {
    const u = new URL(`http://${host}/`);
    return parseStrictIpv4Bytes(u.hostname);
  } catch {
    return null;
  }
}

function ipv4BytesToUint32(bytes: [number, number, number, number]): number {
  return (((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0);
}

function parseIpv6ToBytes(raw: string): Uint8Array | null {
  const pct = raw.indexOf('%');
  const s = pct >= 0 ? raw.slice(0, pct) : raw;
  if (!s.includes(':')) return null;

  let work = s;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseStrictIpv4Bytes(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = work.indexOf('::');
  let groups: string[];
  if (dblIdx >= 0) {
    if (work.indexOf('::', dblIdx + 2) >= 0) return null;
    const leftStr = work.slice(0, dblIdx);
    const rightStr = work.slice(dblIdx + 2);
    const left = leftStr ? leftStr.split(':') : [];
    const right = rightStr ? rightStr.split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing <= 0) return null;
    groups = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    groups = work.split(':');
    if (groups.length !== 8) return null;
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i];
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const val = parseInt(g, 16);
    out[i * 2] = (val >>> 8) & 0xff;
    out[i * 2 + 1] = val & 0xff;
  }
  return out;
}

function extractMappedIpv4FromBytes(bytes: Uint8Array): [number, number, number, number] | null {
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return null;
  }
  if (bytes[10] !== 0xff || bytes[11] !== 0xff) return null;
  return [bytes[12], bytes[13], bytes[14], bytes[15]];
}

function isIpv6LoopbackOrUnspecified(bytes: Uint8Array): boolean {
  for (let i = 0; i < 15; i++) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[15] === 0 || bytes[15] === 1;
}

function classifyIpv4Ring(bytes: [number, number, number, number]): AddressRing {
  const [a, b, c, d] = bytes;
  // Ring 0: 回环、0.0.0.0/8、255.255.255.255、链路本地 169.254.0.0/16、阿里云元数据 100.100.100.200
  if (a === 127) return RING_SENSITIVE_LOCAL;
  if (a === 0) return RING_SENSITIVE_LOCAL;
  if (a === 255 && b === 255 && c === 255 && d === 255) return RING_SENSITIVE_LOCAL;
  if (a === 169 && b === 254) return RING_SENSITIVE_LOCAL;
  if (a === 100 && b === 100 && c === 100 && d === 200) return RING_SENSITIVE_LOCAL;

  // Ring 1: CGNAT 100.64.0.0/10（除 100.100.100.200）、RFC1918、192.0.0.0/24、组播 224.0.0.0/4
  if (a === 100 && b >= 64 && b <= 127) return RING_PRIVATE;
  if (a === 10) return RING_PRIVATE;
  if (a === 172 && b >= 16 && b <= 31) return RING_PRIVATE;
  if (a === 192 && b === 168) return RING_PRIVATE;
  if (a === 192 && b === 0 && c === 0) return RING_PRIVATE;
  if (a >= 224 && a <= 239) return RING_PRIVATE;

  return RING_PUBLIC;
}

function classifyIpv6Ring(bytes: Uint8Array): AddressRing {
  const mapped = extractMappedIpv4FromBytes(bytes);
  if (mapped) return classifyIpv4Ring(mapped);

  // Ring 0: :: / ::1 / 链路本地 fe80::/10
  if (isIpv6LoopbackOrUnspecified(bytes)) return RING_SENSITIVE_LOCAL;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return RING_SENSITIVE_LOCAL;

  // Ring 1: ULA fc00::/7、组播 ff00::/8
  if ((bytes[0] & 0xfe) === 0xfc) return RING_PRIVATE;
  if (bytes[0] === 0xff) return RING_PRIVATE;

  return RING_PUBLIC;
}

/**
 * 将 WHATWG 规范化的 `::ffff:XXXX:XXXX` 与点分 `::ffff:a.b.c.d` 统一还原为标准点分 IPv4。
 */
export function extractMappedIpv4(normalizedHost: string): string | null {
  const h = stripHostWrapper(normalizedHost);
  if (!h) return null;
  const v6 = parseIpv6ToBytes(h);
  if (!v6) return null;
  const mapped = extractMappedIpv4FromBytes(v6);
  if (!mapped) return null;
  return `${mapped[0]}.${mapped[1]}.${mapped[2]}.${mapped[3]}`;
}

/**
 * 判定主机名或 IP 是否为本机回环 / 未指定地址（不把 RFC1918 当回环）。
 */
export function isLoopbackHost(normalizedHostname: string): boolean {
  const h = stripHostWrapper(normalizedHostname);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;

  const v6 = parseIpv6ToBytes(h);
  if (v6) {
    const mapped = extractMappedIpv4FromBytes(v6);
    if (mapped) {
      return mapped[0] === 127 || (mapped[0] === 0 && mapped[1] === 0 && mapped[2] === 0 && mapped[3] === 0);
    }
    return isIpv6LoopbackOrUnspecified(v6);
  }

  const v4 = parseIpv4BytesWithShorthand(h);
  if (v4) {
    return v4[0] === 127 || (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0);
  }

  return false;
}

/**
 * 私网形态主机名：单标签无点主机名及 .local / .lan / .internal / .home.arpa / .corp 后缀。
 * 不含字面 IP 与回环主机名。
 */
export function isPrivateStyleHostname(normalizedHostname: string): boolean {
  const h = stripHostWrapper(normalizedHostname);
  if (!h) return false;
  if (isLoopbackHost(h)) return false;
  if (parseIpv6ToBytes(h) !== null) return false;
  if (parseIpv4BytesWithShorthand(h) !== null) return false;

  if (!h.includes('.') && !h.includes(':')) return true;
  for (const suffix of PRIVATE_HOSTNAME_SUFFIXES) {
    if (h.endsWith(suffix)) return true;
  }
  return false;
}

function isIpOrLoopbackHost(hostname: string): boolean {
  const h = stripHostWrapper(hostname);
  if (!h) return false;
  if (isLoopbackHost(h)) return true;
  if (parseIpv6ToBytes(h) !== null) return true;
  if (parseIpv4BytesWithShorthand(h) !== null) return true;
  return false;
}

/**
 * 三环地址分类：RING_SENSITIVE_LOCAL (0) < RING_PRIVATE (1) < RING_PUBLIC (2)。
 */
export function classifyAddressRing(hostnameOrIp: string): 0 | 1 | 2 {
  const h = stripHostWrapper(hostnameOrIp);
  if (!h) return RING_SENSITIVE_LOCAL;
  if (isLoopbackHost(h)) return RING_SENSITIVE_LOCAL;

  const v6 = parseIpv6ToBytes(h);
  if (v6) return classifyIpv6Ring(v6);

  const v4 = parseIpv4BytesWithShorthand(h);
  if (v4) return classifyIpv4Ring(v4);

  if (isPrivateStyleHostname(h)) return RING_PRIVATE;
  return RING_PUBLIC;
}

export function isRestrictedLocalAddress(h: string): boolean {
  return classifyAddressRing(h) < RING_PUBLIC;
}

let warnedUnsupportedNoProxyCidr = false;

function warnUnsupportedNoProxyCidrOnce(): void {
  if (warnedUnsupportedNoProxyCidr) return;
  warnedUnsupportedNoProxyCidr = true;
  console.warn('[outbound] PODCHAT_NO_PROXY 包含不支持的 CIDR 规则（仅支持 IPv4 CIDR），已保守忽略');
}

function parseNoProxyHostPort(entry: string): { host: string; port?: string } | null {
  if (entry.startsWith('[')) {
    const closeIdx = entry.indexOf(']');
    if (closeIdx < 0) return null;
    const host = entry.slice(1, closeIdx).trim();
    const rest = entry.slice(closeIdx + 1).trim();
    if (!rest) return { host };
    if (rest.startsWith(':')) {
      const port = rest.slice(1).trim();
      return { host, port };
    }
    return null;
  }

  const firstColon = entry.indexOf(':');
  const lastColon = entry.lastIndexOf(':');
  if (firstColon >= 0 && firstColon === lastColon) {
    return {
      host: entry.slice(0, firstColon).trim(),
      port: entry.slice(firstColon + 1).trim(),
    };
  }
  return { host: entry };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 匹配 NO_PROXY 列表：支持 *、精确域名/IP、前导 .suffix、端口与默认端口、IPv4 CIDR。
 * IPv6 CIDR 或非法 / 项保守返回 false 并记一次性无原值 warn。
 */
export function matchesNoProxy(targetUrl: URL, noProxyRaw: string | undefined | null): boolean {
  if (!noProxyRaw || !noProxyRaw.trim()) return false;

  const targetHost = stripHostWrapper(targetUrl.hostname);
  if (!targetHost) return false;
  const targetPort =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : targetUrl.protocol === 'http:' ? '80' : '');

  const targetV6 = parseIpv6ToBytes(targetHost);
  const targetV4 = targetV6 ? extractMappedIpv4FromBytes(targetV6) : parseIpv4BytesWithShorthand(targetHost);

  const items = noProxyRaw.split(',');
  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item === '*') return true;

    if (item.includes('/')) {
      const parts = item.split('/');
      if (parts.length !== 2) {
        warnUnsupportedNoProxyCidrOnce();
        continue;
      }
      const cidrHost = stripHostWrapper(parts[0]);
      const prefixStr = parts[1].trim();
      const cidrV4 = parseStrictIpv4Bytes(cidrHost);
      if (!cidrV4 || !/^\d{1,2}$/.test(prefixStr)) {
        warnUnsupportedNoProxyCidrOnce();
        continue;
      }
      const prefix = Number(prefixStr);
      if (prefix < 0 || prefix > 32) {
        warnUnsupportedNoProxyCidrOnce();
        continue;
      }
      if (targetV4) {
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
        const targetNum = ipv4BytesToUint32(targetV4);
        const cidrNum = ipv4BytesToUint32(cidrV4);
        if (((targetNum & mask) >>> 0) === ((cidrNum & mask) >>> 0)) {
          return true;
        }
      }
      continue;
    }

    const parsed = parseNoProxyHostPort(item);
    if (!parsed || !parsed.host) continue;
    if (parsed.port !== undefined && parsed.port !== '' && parsed.port !== targetPort) {
      continue;
    }

    const normalizedPattern = parsed.host.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
    if (!normalizedPattern) continue;

    // IPv6 精确匹配（按 16 字节归一化比对）
    const patternV6 = parseIpv6ToBytes(normalizedPattern);
    if (patternV6) {
      if (targetV6 && bytesEqual(targetV6, patternV6)) return true;
      continue;
    }

    // IPv4 精确匹配
    const patternV4 = parseStrictIpv4Bytes(normalizedPattern);
    if (patternV4) {
      if (targetV4 && ipv4BytesToUint32(targetV4) === ipv4BytesToUint32(patternV4)) return true;
      continue;
    }

    // 域名精确或 .suffix 匹配（杜绝 evil-example.com 误命中 example.com）
    if (targetHost === normalizedPattern || targetHost.endsWith(`.${normalizedPattern}`)) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------- §3.1.5 全出口安全脱敏

function collectSecretVariants(extraSecrets?: string[]): string[] {
  if (!extraSecrets || extraSecrets.length === 0) return [];
  const set = new Set<string>();
  for (const raw of extraSecrets) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (s.length < 4) continue;
    set.add(s);
    const encoded = encodeURIComponent(s);
    if (encoded.length >= 4) {
      set.add(encoded);
      const lowerHex = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      if (lowerHex.length >= 4) set.add(lowerHex);
    }
    try {
      const decoded = decodeURIComponent(s);
      if (decoded.length >= 4) set.add(decoded);
    } catch {
      // ignore invalid percent-encoding
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length);
}

function redactSecretList(text: string, extraSecrets?: string[]): string {
  const variants = collectSecretVariants(extraSecrets);
  if (variants.length === 0) return text;
  let out = text;
  for (const secret of variants) {
    if (out.includes(secret)) {
      out = out.split(secret).join(REDACT_MASK);
    }
  }
  return out;
}

/**
 * 脱敏 URL：仅保留 origin + pathname，并对 path 中的已知密钥打码；非法 URL 返 '<invalid-url>'。
 */
export function sanitizeUrlForLog(raw: string, extraSecrets?: string[]): string {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    return '<invalid-url>';
  }
  const base = u.origin && u.origin !== 'null' ? u.origin : u.host ? `${u.protocol}//${u.host}` : u.protocol;
  return redactSecretList(`${base}${u.pathname}`, extraSecrets);
}

/**
 * 清洗文本中的 URL userinfo、Bearer/Basic 凭据以及 extraSecrets（含原文/编码/解码形态，过滤 <4 短串）。
 */
export function sanitizeErrorText(text: string, extraSecrets?: string[]): string {
  let out = String(text ?? '');
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, `$1${REDACT_MASK}@`);
  out = out.replace(/\bBearer\s+\S+/gi, `Bearer ${REDACT_MASK}`);
  out = out.replace(/\bBasic\s+\S+/gi, `Basic ${REDACT_MASK}`);
  out = redactSecretList(out, extraSecrets);
  return out;
}

const WHITELISTED_NET_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
]);

function isWhitelistedDiagCode(code: string): boolean {
  return WHITELISTED_NET_CODES.has(code) || code.startsWith('ERR_TLS_');
}

export interface SafeFailureSummary {
  code: OutboundErrorCode;
  message: string;
  retryable: boolean;
  abortCause?: 'external' | 'timeout';
}

/**
 * 沿 cause 与 AggregateError.errors 递归提取安全失败摘要（深度 ≤ 6 + WeakSet 环保护）。
 * 优先识别 PODCHAT_TARGET_RING_BLOCKED -> TARGET_RING_BLOCKED(retryable: false)、
 * PODCHAT_SSRF_BLOCKED -> REDIRECT_TO_LOCAL_BLOCKED(retryable: false)，
 * 仅拼接白名单底层诊断码，绝不暴露原始错误消息/URL.input/凭据。
 */
export function extractSafeFailureSummary(
  err: unknown,
  secrets?: string[],
  isProxy = false,
): SafeFailureSummary {
  if (err instanceof OutboundError) {
    return {
      code: err.code,
      message: sanitizeErrorText(err.message, secrets),
      retryable: err.retryable,
      ...(err.abortCause !== undefined ? { abortCause: err.abortCause } : {}),
    };
  }

  let ssrfBlocked = false;
  let targetRingBlocked = false;
  let undiciTimeout = false;
  const diagCodes = new Set<string>();
  const visited = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (!node || depth > 6) return;
    if (typeof node === 'object') {
      if (visited.has(node)) return;
      visited.add(node);
    } else {
      return;
    }

    const rec = node as {
      code?: unknown;
      errno?: unknown;
      statusCode?: unknown;
      status?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };

    const rawCode = typeof rec.code === 'string' ? rec.code : '';
    if (rawCode === 'PODCHAT_TARGET_RING_BLOCKED') {
      targetRingBlocked = true;
    }
    if (rawCode === 'PODCHAT_SSRF_BLOCKED') {
      ssrfBlocked = true;
    }
    if (rawCode === 'UND_ERR_HEADERS_TIMEOUT' || rawCode === 'UND_ERR_BODY_TIMEOUT') {
      undiciTimeout = true;
    }
    if (rawCode && isWhitelistedDiagCode(rawCode)) {
      diagCodes.add(rawCode);
    }

    const rawErrno = typeof rec.errno === 'string' ? rec.errno : '';
    if (rawErrno && isWhitelistedDiagCode(rawErrno)) {
      diagCodes.add(rawErrno);
    }

    const statusNum =
      typeof rec.statusCode === 'number'
        ? rec.statusCode
        : typeof rec.status === 'number'
          ? rec.status
          : null;
    if (isProxy && (statusNum === 407 || statusNum === 502)) {
      diagCodes.add(`HTTP ${statusNum}`);
    }

    if (typeof rec.message === 'string') {
      if (rec.message.includes('PODCHAT_TARGET_RING_BLOCKED')) {
        targetRingBlocked = true;
      }
      if (rec.message.includes('PODCHAT_SSRF_BLOCKED')) {
        ssrfBlocked = true;
      }
      if (isProxy) {
        if (/\b407\b/.test(rec.message)) diagCodes.add('HTTP 407');
        if (/\b502\b/.test(rec.message)) diagCodes.add('HTTP 502');
      }
      const tlsMatch = rec.message.match(/\bERR_TLS_[A-Z0-9_]+\b/);
      if (tlsMatch) diagCodes.add(tlsMatch[0]);
      for (const known of WHITELISTED_NET_CODES) {
        if (rec.message.includes(known)) diagCodes.add(known);
      }
    }

    if (rec.cause !== undefined) {
      walk(rec.cause, depth + 1);
    }
    if (Array.isArray(rec.errors)) {
      for (const child of rec.errors) {
        walk(child, depth + 1);
      }
    }
  };

  walk(err, 0);

  if (targetRingBlocked) {
    return {
      code: 'TARGET_RING_BLOCKED',
      message: '目标地址位于受限地址段，禁止访问',
      retryable: false,
    };
  }

  if (ssrfBlocked) {
    return {
      code: 'REDIRECT_TO_LOCAL_BLOCKED',
      message: '禁止重定向到更内层本机或内网地址',
      retryable: false,
    };
  }

  if (undiciTimeout) {
    return {
      code: 'TIMEOUT',
      message: '出站响应超时',
      retryable: true,
      abortCause: 'timeout',
    };
  }

  const diagList = Array.from(diagCodes);
  const diagSuffix = diagList.length > 0 ? `（${diagList.join(', ')}）` : '';

  if (isProxy) {
    const isAuthFailure = diagCodes.has('HTTP 407');
    return {
      code: 'PROXY_CONNECT_FAILED',
      message: sanitizeErrorText(`代理连接失败${diagSuffix}`, secrets),
      retryable: !isAuthFailure,
    };
  }

  return {
    code: 'NETWORK_ERROR',
    message: sanitizeErrorText(`网络请求失败${diagSuffix}`, secrets),
    retryable: true,
  };
}

function extractProxySecrets(proxyUrl: string): string[] {
  const out: string[] = [];
  try {
    const u = new URL(proxyUrl);
    if (u.username) out.push(u.username);
    if (u.password) out.push(u.password);
  } catch {
    // ignore
  }
  return out;
}

// ---------------------------------------------------------------- §3.1.3 5 层路由状态机与环境变量

const SYS_PROXY_ENV_KEYS = [
  'NODE_USE_ENV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const;

interface PodchatProxyEnvSnapshot {
  PODCHAT_PROXY?: string;
  PODCHAT_NO_PROXY?: string;
  PODCHAT_PROXY_DISABLE?: string;
}

function snapshotProxyEnv(env?: NodeJS.ProcessEnv): PodchatProxyEnvSnapshot {
  if (env) {
    return {
      PODCHAT_PROXY: env.PODCHAT_PROXY,
      PODCHAT_NO_PROXY: env.PODCHAT_NO_PROXY,
      PODCHAT_PROXY_DISABLE: env.PODCHAT_PROXY_DISABLE,
    };
  }
  return {
    PODCHAT_PROXY: process.env.PODCHAT_PROXY,
    PODCHAT_NO_PROXY: process.env.PODCHAT_NO_PROXY,
    PODCHAT_PROXY_DISABLE: process.env.PODCHAT_PROXY_DISABLE,
  };
}

let customProxyResolver: OutboundProxyResolver | null = null;

export function setOutboundProxyResolver(fn: OutboundProxyResolver | null): void {
  customProxyResolver = fn;
}

function isProxyDisabled(raw: string | undefined): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function parseAndValidateTargetUrl(rawUrl: string | URL): URL {
  let u: URL;
  if (rawUrl instanceof URL) {
    u = new URL(rawUrl.href);
  } else {
    try {
      u = new URL(String(rawUrl));
    } catch {
      throw new OutboundError('INVALID_URL', '目标 URL 格式无效', { retryable: false });
    }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new OutboundError('INVALID_URL', `不支持的目标协议 ${u.protocol}（仅支持 http: / https:）`, {
      retryable: false,
    });
  }
  if (u.username !== '' || u.password !== '') {
    throw new OutboundError('URL_USERINFO_FORBIDDEN', '目标 URL 不允许包含用户名或密码', {
      retryable: false,
    });
  }
  return u;
}

export function validateProxyUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new OutboundError('INVALID_PROXY_URL', '代理地址为空', { retryable: false });
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    throw new OutboundError('INVALID_PROXY_URL', '代理地址缺少协议前缀（仅支持 http:// 或 https://）', {
      retryable: false,
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OutboundError('INVALID_PROXY_URL', '代理地址格式无效', { retryable: false });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OutboundError(
      'UNSUPPORTED_PROXY_PROTOCOL',
      `不支持的代理协议 ${parsed.protocol}（仅支持 http: / https:）`,
      { retryable: false },
    );
  }
  if (!parsed.hostname) {
    throw new OutboundError('INVALID_PROXY_URL', '代理地址缺少主机名', { retryable: false });
  }
  return parsed.href;
}

function resolveProxyRouteWithSnapshot(
  targetUrl: string | URL,
  ctx: OutboundContext,
  envSnap: PodchatProxyEnvSnapshot,
  resolver: OutboundProxyResolver | null,
): ProxyResolution {
  // Layer 1: 目标 URL 规范化与凭据入口拦截
  const url = parseAndValidateTargetUrl(targetUrl);

  // Layer 2: 硬豁免层（不可覆盖）
  if (isLoopbackHost(url.hostname)) {
    return { mode: 'direct', reason: 'loopback' };
  }
  if (ctx.forceDirect === true) {
    return { mode: 'direct', reason: 'force_direct' };
  }

  // Layer 3: 应急直连闸（不可覆盖，在坏代理校验前短路）
  if (isProxyDisabled(envSnap.PODCHAT_PROXY_DISABLE)) {
    return { mode: 'direct', reason: 'proxy_disabled' };
  }

  // Layer 4: 自定义三态 Resolver 层（R3b 挂载点）
  if (resolver !== null) {
    const routeInput: OutboundRouteInput = Object.freeze({
      protocol: url.protocol as 'http:' | 'https:',
      hostname: url.hostname,
      port: url.port,
      origin: url.origin,
      purpose: ctx.purpose,
      ...(ctx.providerId !== undefined ? { providerId: ctx.providerId } : {}),
      ...(ctx.providerKind !== undefined ? { providerKind: ctx.providerKind } : {}),
    });

    let decision: OutboundResolverDecision;
    try {
      decision = resolver(routeInput);
    } catch (e) {
      if (e instanceof ProxyAuthLockedError) {
        throw new OutboundError('PROXY_AUTH_LOCKED', '代理凭据已加密：请到「设置 → 安全」解锁后重试', {
          retryable: false,
        });
      }
      const msg = e instanceof Error ? e.message : String(e ?? 'unknown');
      throw new OutboundError(
        'RESOLVER_ERROR',
        `自定义代理策略解析失败：${sanitizeErrorText(msg, ctx.redactSecrets)}`,
        { retryable: false },
      );
    }

    if (!decision || typeof decision !== 'object') {
      throw new OutboundError('RESOLVER_ERROR', '自定义代理策略返回了无效决策', { retryable: false });
    }

    if (decision.action === 'direct') {
      return { mode: 'direct', reason: 'custom_direct' };
    }
    if (decision.action === 'proxy') {
      const noProxyMode = decision.noProxyMode ?? 'inherit';
      const effectiveNoProxy =
        noProxyMode === 'clear'
          ? undefined
          : noProxyMode === 'replace'
            ? decision.noProxy
            : envSnap.PODCHAT_NO_PROXY;
      if (matchesNoProxy(url, effectiveNoProxy)) {
        return { mode: 'direct', reason: 'no_proxy' };
      }
      const proxyUrl = validateProxyUrl(decision.proxyUrl);
      return { mode: 'proxy', proxyUrl, reason: 'custom_proxy' };
    }
    if (decision.action !== 'inherit') {
      throw new OutboundError('RESOLVER_ERROR', '自定义代理策略返回了未知 action', { retryable: false });
    }
  }

  // Layer 5: 默认策略层（R3a 专属环境变量，默认不继承系统标准变量）
  if (ctx.providerKind === 'ollama') {
    return { mode: 'direct', reason: 'ollama_default' };
  }
  if (matchesNoProxy(url, envSnap.PODCHAT_NO_PROXY)) {
    return { mode: 'direct', reason: 'no_proxy' };
  }

  const rawProxy = (envSnap.PODCHAT_PROXY ?? '').trim();
  if (!rawProxy) {
    return { mode: 'direct', reason: 'none' };
  }
  const proxyUrl = validateProxyUrl(rawProxy);
  return { mode: 'proxy', proxyUrl, reason: 'env_proxy' };
}

/**
 * 5 层路由状态机：按严格顺序返回直连或代理决策；坏代理/非法目标抛 OutboundError（retryable: false）。
 */
export function resolveProxyRoute(
  targetUrl: string | URL,
  ctx: OutboundContext,
  env?: NodeJS.ProcessEnv,
): ProxyResolution {
  return resolveProxyRouteWithSnapshot(targetUrl, ctx, snapshotProxyEnv(env), customProxyResolver);
}

/**
 * 启动期脱敏状态日志与系统代理环境变量迁移 WARN。
 */
export function logOutboundStartupStatus(env?: NodeJS.ProcessEnv): { mode: string; warnings: string[] } {
  const sourceEnv = env ?? process.env;
  const snap = snapshotProxyEnv(env);
  const warnings: string[] = [];

  if (isProxyDisabled(snap.PODCHAT_PROXY_DISABLE)) {
    console.log('[outbound] 出站模式：direct（PODCHAT_PROXY_DISABLE 已启用）');
    return { mode: 'proxy_disabled', warnings };
  }

  const rawProxy = (snap.PODCHAT_PROXY ?? '').trim();
  if (rawProxy) {
    try {
      const valid = validateProxyUrl(rawProxy);
      const safeProxy = sanitizeUrlForLog(valid);
      const noProxyCount = (snap.PODCHAT_NO_PROXY ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean).length;
      console.log(`[outbound] 出站模式：proxy（${safeProxy}，PODCHAT_NO_PROXY 规则 ${noProxyCount} 条）`);
      return { mode: 'proxy', warnings };
    } catch (e) {
      const code = e instanceof OutboundError ? e.code : 'INVALID_PROXY_URL';
      const detail = e instanceof Error ? sanitizeErrorText(e.message) : '代理地址无效';
      const warn = `[outbound] PODCHAT_PROXY 配置无效（${code}）：${detail}`;
      warnings.push(warn);
      console.warn(warn);
      return { mode: 'invalid_proxy', warnings };
    }
  }

  console.log('[outbound] 出站模式：direct（未配置 PODCHAT_PROXY）');
  const detectedSysKeys: string[] = [];
  for (const k of SYS_PROXY_ENV_KEYS) {
    const v = sourceEnv[k];
    if (typeof v === 'string' && v.trim() !== '') {
      detectedSysKeys.push(k);
    }
  }
  if (detectedSysKeys.length > 0) {
    const warn = `[outbound] 检测到系统代理环境变量（${detectedSysKeys.join(', ')}），但 PodChat 默认不继承系统代理；如需走代理请改设 PODCHAT_PROXY`;
    warnings.push(warn);
    console.warn(warn);
  }
  return { mode: 'direct', warnings };
}

// ---------------------------------------------------------------- §3.1.5 双门禁测试钩子与动态 Dispatcher 缓存

export type OutboundLookupFn = (
  hostname: string,
  options: dns.LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
) => void;

export interface OutboundTestHooks {
  fallbackTimeoutMs?: number;
  directLookup?: typeof dns.lookup | OutboundLookupFn;
  guardedLookup?: typeof dns.lookup | OutboundLookupFn;
  directTlsCa?: string | Buffer | Array<string | Buffer>;
  proxyRequestTls?: Record<string, unknown>;
  /** R3b：验收用的小容量 LRU；正常上限固定 16，这里只能往下调。 */
  proxyAgentLruMax?: number;
}

let testHooks: OutboundTestHooks | null = null;

function isInsideRepoTmp(): boolean {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 双门禁测试钩子：仅当 PODCHAT_TEST === '1' 且 DATA_DIR 位于仓库 tmp/ 内部时允许设置。
 * 传 null 允许清理。
 */
export function setOutboundTestHooks(hooks: OutboundTestHooks | null): void {
  if (hooks === null) {
    testHooks = null;
    detachCachedAgents();
    return;
  }
  if (process.env.PODCHAT_TEST !== '1' || !isInsideRepoTmp()) {
    throw new Error('test hooks disabled outside isolated test');
  }
  testHooks = { ...hooks };
  detachCachedAgents();
}

function safeReadTurnTimeoutMs(): number {
  try {
    return readTurnTimeoutMs();
  } catch {
    return DEFAULT_TURN_TIMEOUT_MS;
  }
}

function getDesiredFallbackTimeoutMs(): number {
  if (
    testHooks?.fallbackTimeoutMs !== undefined &&
    Number.isFinite(testHooks.fallbackTimeoutMs) &&
    testHooks.fallbackTimeoutMs > 0
  ) {
    return Math.floor(testHooks.fallbackTimeoutMs);
  }
  return Math.max(300_000, safeReadTurnTimeoutMs() + 30_000);
}

interface CachedDirectAgent {
  agent: Agent;
  fallbackMs: number;
  hooksRef: OutboundTestHooks | null;
}

interface CachedProxyAgent {
  proxyUrl: string;
  agent: ProxyAgent;
  fallbackMs: number;
  hooksRef: OutboundTestHooks | null;
}

export type ProxyPoolRetireResult = {
  retired: boolean;
  reason: 'retired' | 'already_retired' | 'direct';
};
export type ProxyPoolRetireFn = () => ProxyPoolRetireResult;

export const TCP_KEEP_ALIVE_OPTS = {
  keepAlive: true,
  keepAliveInitialDelay: 15_000,
} as const;

let cachedDirectAgent: CachedDirectAgent | null = null;
/** R3b：按最终 proxyUrl（含认证）键控；Map 插入顺序即 LRU 顺序。 */
const proxyAgents = new Map<string, CachedProxyAgent>();
const proxyAgentStats = { created: 0, evicted: 0 };
const MAX_PROXY_AGENTS = 16;
const drainingDispatchers = new Set<Dispatcher>();
const responseProxyRetireMap = new WeakMap<UndiciResponse, ProxyPoolRetireFn>();

function makeProxyPoolRetireFn(proxyUrl: string, capturedAgent: ProxyAgent): ProxyPoolRetireFn {
  return () => {
    const cur = proxyAgents.get(proxyUrl);
    if (!cur || cur.agent !== capturedAgent) {
      return { retired: false, reason: 'already_retired' };
    }
    proxyAgents.delete(proxyUrl);
    retireDispatcher(cur.agent);
    return { retired: true, reason: 'retired' };
  };
}

export function retireOutboundProxyForResponse(res: UndiciResponse): ProxyPoolRetireResult {
  const fn = responseProxyRetireMap.get(res);
  return fn ? fn() : { retired: false, reason: 'direct' };
}

export function retireOutboundProxyForError(err: unknown): ProxyPoolRetireResult {
  if (err instanceof OutboundError && typeof err.retireProxyPool === 'function') {
    return err.retireProxyPool();
  }
  return { retired: false, reason: 'direct' };
}

function retireDispatcher(d: Dispatcher): void {
  drainingDispatchers.add(d);
  void d
    .close()
    .catch(() => undefined)
    .finally(() => {
      drainingDispatchers.delete(d);
    });
}

function detachCachedAgents(): void {
  if (cachedDirectAgent) {
    const old = cachedDirectAgent.agent;
    cachedDirectAgent = null;
    retireDispatcher(old);
  }
  for (const cached of proxyAgents.values()) {
    retireDispatcher(cached.agent);
  }
  proxyAgents.clear();
  proxyAgentStats.created = 0;
  proxyAgentStats.evicted = 0;
}

function getDirectAgent(): Agent {
  const desiredFallbackMs = getDesiredFallbackTimeoutMs();
  if (
    cachedDirectAgent &&
    cachedDirectAgent.fallbackMs === desiredFallbackMs &&
    cachedDirectAgent.hooksRef === testHooks
  ) {
    return cachedDirectAgent.agent;
  }
  if (cachedDirectAgent) {
    const old = cachedDirectAgent.agent;
    cachedDirectAgent = null;
    retireDispatcher(old);
  }
  const connectOpts: Record<string, unknown> = { ...TCP_KEEP_ALIVE_OPTS };
  if (testHooks?.directLookup) {
    connectOpts.lookup = testHooks.directLookup;
  }
  if (testHooks?.directTlsCa) {
    connectOpts.ca = testHooks.directTlsCa;
  }
  const agent = new Agent({
    headersTimeout: desiredFallbackMs,
    bodyTimeout: desiredFallbackMs,
    connect: connectOpts as Agent.Options['connect'],
  });
  cachedDirectAgent = { agent, fallbackMs: desiredFallbackMs, hooksRef: testHooks };
  return agent;
}

function getProxyAgent(proxyUrl: string): ProxyAgent {
  const desiredFallbackMs = getDesiredFallbackTimeoutMs();
  const existing = proxyAgents.get(proxyUrl);
  if (existing && existing.fallbackMs === desiredFallbackMs && existing.hooksRef === testHooks) {
    // 命中即刷新到队尾（Map 的插入顺序就是 LRU 顺序）
    proxyAgents.delete(proxyUrl);
    proxyAgents.set(proxyUrl, existing);
    return existing.agent;
  }
  if (existing) {
    proxyAgents.delete(proxyUrl);
    retireDispatcher(existing.agent);
  }
  const agent = new ProxyAgent({
    uri: proxyUrl,
    headersTimeout: desiredFallbackMs,
    bodyTimeout: desiredFallbackMs,
    proxyTunnel: false,
    // undici@8.14.1 Http1ProxyWrapper 调 factory(proxyUrl, { connect }) 时不透传 headersTimeout/bodyTimeout，
    // 需在 factory 里显式注入以保证 HTTP absolute-form 与 HTTPS CONNECT 双路径均受超时兜底保护。
    factory: (origin, factoryOpts) =>
      new Pool(origin, {
        ...factoryOpts,
        headersTimeout: desiredFallbackMs,
        bodyTimeout: desiredFallbackMs,
      }),
    // 绝不传顶层 connect（undici@8.14.1 ProxyAgent 构造器会覆写顶层 connect）；
    // 经 proxyTls / requestTls 注入 15s TCP Keep-Alive，并合并 testHooks.proxyRequestTls。
    proxyTls: { ...TCP_KEEP_ALIVE_OPTS } as ProxyAgent.Options['proxyTls'],
    requestTls: {
      ...TCP_KEEP_ALIVE_OPTS,
      ...(testHooks?.proxyRequestTls ?? {}),
    } as ProxyAgent.Options['requestTls'],
  });
  proxyAgentStats.created++;
  const rawLimit = testHooks?.proxyAgentLruMax;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_PROXY_AGENTS, Math.floor(rawLimit)))
      : MAX_PROXY_AGENTS;
  while (proxyAgents.size >= limit) {
    const oldest = proxyAgents.entries().next().value;
    if (!oldest) break;
    proxyAgents.delete(oldest[0]);
    retireDispatcher(oldest[1].agent);
    proxyAgentStats.evicted++;
  }
  proxyAgents.set(proxyUrl, { proxyUrl, agent, fallbackMs: desiredFallbackMs, hooksRef: testHooks });
  return agent;
}

/**
 * R3b：保存/上锁时清空所有代理缓存；direct agent 不动。
 * created/evicted 是自上次清空以来的计数（验收只看这个窗口）。
 */
export function resetOutboundProxyAgents(): void {
  for (const cached of proxyAgents.values()) {
    retireDispatcher(cached.agent);
  }
  proxyAgents.clear();
  proxyAgentStats.created = 0;
  proxyAgentStats.evicted = 0;
}

/** 只读统计；非测试环境返回全 0，且永不暴露 URL / 凭据。 */
export function getOutboundProxyAgentStats(): { size: number; created: number; evicted: number } {
  if (process.env.PODCHAT_TEST !== '1') return { size: 0, created: 0, evicted: 0 };
  return { size: proxyAgents.size, created: proxyAgentStats.created, evicted: proxyAgentStats.evicted };
}

/**
 * 优雅排空并销毁所有已缓存和排空中的 Dispatcher（超时后 force destroy）。
 */
export async function resetOutboundAgents(opts?: { forceAfterMs?: number }): Promise<void> {
  const forceAfterMs = Math.max(0, opts?.forceAfterMs ?? 1500);
  const targets = new Set<Dispatcher>();
  if (cachedDirectAgent) {
    targets.add(cachedDirectAgent.agent);
    cachedDirectAgent = null;
  }
  for (const cached of proxyAgents.values()) {
    targets.add(cached.agent);
  }
  proxyAgents.clear();
  proxyAgentStats.created = 0;
  proxyAgentStats.evicted = 0;
  for (const d of drainingDispatchers) {
    targets.add(d);
  }

  await Promise.all(
    Array.from(targets).map(async (d) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      try {
        const closePromise = d.close().catch(() => undefined);
        const timeoutPromise = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, forceAfterMs);
          timer.unref();
        });
        await Promise.race([closePromise, timeoutPromise]);
        if (timedOut) {
          await d.destroy().catch(() => undefined);
        }
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        drainingDispatchers.delete(d);
      }
    }),
  );
}

// ---------------------------------------------------------------- §3.1.5 信号首因组合

export interface CombinedAbortSignal {
  signal: AbortSignal | undefined;
  getCause: () => 'external' | 'timeout' | null;
  clearTimer: () => void;
  cleanup: () => void;
}

/**
 * 组合外部 AbortSignal 与内部 timeoutMs，精确记录首因（'external' | 'timeout' | null），定时器一律 .unref()。
 */
export function combineAbortSignals(
  externalSignal?: AbortSignal | null,
  timeoutMs?: number,
): CombinedAbortSignal {
  const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
  const ext = externalSignal ?? undefined;

  if (!hasTimeout) {
    return {
      signal: ext,
      getCause: () => (ext?.aborted ? 'external' : null),
      clearTimer: () => {},
      cleanup: () => {},
    };
  }

  if (ext?.aborted) {
    return {
      signal: ext,
      getCause: () => 'external',
      clearTimer: () => {},
      cleanup: () => {},
    };
  }

  let cause: 'external' | 'timeout' | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cleaned = false;
  const timeoutCtrl = new AbortController();

  const onExternalAbort = (): void => {
    if (cause === null) {
      cause = 'external';
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (ext) {
    ext.addEventListener('abort', onExternalAbort, { once: true });
  }

  timer = setTimeout(() => {
    timer = null;
    if (cause === null) {
      cause = 'timeout';
    }
    if (!timeoutCtrl.signal.aborted) {
      timeoutCtrl.abort();
    }
  }, Math.floor(timeoutMs));
  timer.unref();

  const combinedSignal = ext ? AbortSignal.any([ext, timeoutCtrl.signal]) : timeoutCtrl.signal;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    clearTimer();
    if (ext) {
      ext.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    signal: combinedSignal,
    getCause: () => {
      if (cause !== null) return cause;
      if (ext?.aborted) return 'external';
      if (timeoutCtrl.signal.aborted) return 'timeout';
      return null;
    },
    clearTimer,
    cleanup,
  };
}

// ---------------------------------------------------------------- §3.1.4 逐跳防 SSRF 三环单向棘轮与 per-chain Agent

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const API_STRICT_PURPOSES = new Set<OutboundPurpose>(['llm_stream', 'llm_models', 'vision', 'video_vlm', 'oauth_token']);
const CROSS_ORIGIN_WHITELIST_HEADERS = new Set(['accept', 'accept-encoding', 'user-agent']);

function makeSsrfBlockedError(): NodeJS.ErrnoException {
  const err = new Error('PODCHAT_SSRF_BLOCKED') as NodeJS.ErrnoException;
  err.code = 'PODCHAT_SSRF_BLOCKED';
  return err;
}

function makeTargetRingBlockedError(): NodeJS.ErrnoException {
  const err = new Error('PODCHAT_TARGET_RING_BLOCKED') as NodeJS.ErrnoException;
  err.code = 'PODCHAT_TARGET_RING_BLOCKED';
  return err;
}

function makeRingGuardedLookup(
  getFloorRing: () => AddressRing,
  advanceFloorRing: (ring: AddressRing) => void,
  makeBlockedError: () => NodeJS.ErrnoException = makeSsrfBlockedError,
): OutboundLookupFn {
  return (hostname, options, callback) => {
    const baseLookup = testHooks?.guardedLookup ?? dns.lookup;
    let opts: dns.LookupOptions = options ?? {};
    let cb = callback;
    if (typeof options === 'function') {
      cb = options as unknown as typeof callback;
      opts = {};
    }

    (baseLookup as OutboundLookupFn)(hostname, opts, (err, address, family) => {
      if (err) {
        cb(err, address, family);
        return;
      }
      const floor = getFloorRing();
      if (Array.isArray(address)) {
        if (address.length === 0) {
          cb(makeBlockedError(), [], family);
          return;
        }
        let maxRing: AddressRing = RING_SENSITIVE_LOCAL;
        for (const item of address) {
          const r = classifyAddressRing(item.address);
          if (r < floor) {
            cb(makeBlockedError(), [], family);
            return;
          }
          if (r > maxRing) maxRing = r;
        }
        advanceFloorRing(maxRing);
        cb(null, address, family);
        return;
      }
      if (typeof address === 'string' && address.length > 0) {
        const r = classifyAddressRing(address);
        if (r < floor) {
          cb(makeBlockedError(), '', family);
          return;
        }
        advanceFloorRing(r);
        cb(null, address, family);
        return;
      }
      cb(makeBlockedError(), '', family);
    });
  };
}

function advisoryLookupAll(hostname: string): Promise<string[]> {
  const baseLookup = testHooks?.directLookup ?? dns.lookup;
  return new Promise((resolve) => {
    try {
      (baseLookup as OutboundLookupFn)(hostname, { all: true }, (err, address) => {
        if (err || !address) {
          resolve([]);
          return;
        }
        if (Array.isArray(address)) {
          resolve(address.map((a) => a.address).filter(Boolean));
        } else if (typeof address === 'string') {
          resolve([address]);
        } else {
          resolve([]);
        }
      });
    } catch {
      resolve([]);
    }
  });
}

function toHeaderEntries(headers: UndiciRequestInit['headers']): Array<[string, string]> {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    const out: Array<[string, string]> = [];
    for (const entry of headers) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out.push([String(entry[0]), String(entry[1])]);
      }
    }
    return out;
  }
  if (typeof (headers as { forEach?: unknown }).forEach === 'function') {
    const out: Array<[string, string]> = [];
    (headers as { forEach: (cb: (value: string, key: string) => void) => void }).forEach((value, key) => {
      out.push([String(key), String(value)]);
    });
    return out;
  }
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) out.push([k, String(item)]);
    } else {
      out.push([k, String(v)]);
    }
  }
  return out;
}

function filterRedirectHeaders(
  entries: Array<[string, string]>,
  opts: { crossOrigin: boolean; keepBody: boolean; allowCrossOriginContentType: boolean },
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'proxy-authorization') {
      continue;
    }
    if (opts.crossOrigin) {
      if (CROSS_ORIGIN_WHITELIST_HEADERS.has(lower)) {
        out.push([k, v]);
      } else if (lower === 'content-type' && opts.allowCrossOriginContentType && opts.keepBody) {
        out.push([k, v]);
      }
    } else {
      if (lower === 'content-type' && !opts.keepBody) {
        continue;
      }
      out.push([k, v]);
    }
  }
  return out;
}

function isReplayableBody(body: UndiciRequestInit['body']): boolean {
  if (body === undefined || body === null) return true;
  if (typeof body === 'string') return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (body instanceof URLSearchParams) return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  // ReadableStream / Node Readable / AsyncIterable 均不可重放
  return false;
}

function mapAbortOrFailure(
  err: unknown,
  combined: CombinedAbortSignal,
  secrets: string[],
  isProxy: boolean,
  retireProxyPool?: ProxyPoolRetireFn,
): OutboundError {
  if (err instanceof OutboundError) return err;
  const cause = combined.getCause();
  if (cause === 'external') {
    return new OutboundError('ABORTED', '出站请求已中止', {
      retryable: false,
      abortCause: 'external',
      ...(retireProxyPool ? { retireProxyPool } : {}),
    });
  }
  if (cause === 'timeout') {
    return new OutboundError('TIMEOUT', '出站请求超时', {
      retryable: true,
      abortCause: 'timeout',
      ...(retireProxyPool ? { retireProxyPool } : {}),
    });
  }
  const summary = extractSafeFailureSummary(err, secrets, isProxy);
  return new OutboundError(summary.code, summary.message, {
    retryable: summary.retryable,
    abortCause: summary.abortCause,
    ...(retireProxyPool ? { retireProxyPool } : {}),
  });
}

interface InternalFetchResult {
  response: UndiciResponse;
  cleanup: () => void;
  combined: CombinedAbortSignal;
  secrets: string[];
  isProxy: boolean;
  retireProxyPool?: ProxyPoolRetireFn;
}

async function outboundFetchInternal(
  url: string | URL,
  init: UndiciRequestInit | undefined,
  ctx: OutboundContext,
  opts: { clearTimerOnResolve: boolean },
): Promise<InternalFetchResult> {
  // 第 0 跳开始前捕获本次请求的配置快照（resolver + env）
  const snapEnv = snapshotProxyEnv();
  const snapResolver = customProxyResolver;

  const initialUrl = parseAndValidateTargetUrl(url);
  // v1.17.0 minRing：代理前/直连前按 URL 字面量硬拦截（代理模式同样在进代理前拒）
  if (ctx.minRing !== undefined && classifyAddressRing(initialUrl.hostname) < ctx.minRing) {
    throw new OutboundError('TARGET_RING_BLOCKED', '目标地址位于受限地址段，禁止访问', {
      retryable: false,
    });
  }
  const initialRoute = resolveProxyRouteWithSnapshot(initialUrl, ctx, snapEnv, snapResolver);

  const combined = combineAbortSignals(init?.signal ?? null, ctx.timeoutMs);
  const baseSecrets = ctx.redactSecrets ? [...ctx.redactSecrets] : [];

  let currentUrl = initialUrl;
  let currentRoute = initialRoute;
  let currentMethod = (init?.method ?? 'GET').toUpperCase();
  let currentHeaders = toHeaderEntries(init?.headers);
  let currentBody = init?.body;

  // 三环单向棘轮：恒有确定初值，绝不 undefined（缺省 minRing 时与既有一样从 RING_PUBLIC 起）
  let floorRing: AddressRing = ctx.minRing !== undefined ? ctx.minRing : RING_PUBLIC;
  let floorRingInitialized = false;
  let chainAgent: Agent | null = null;
  let redirects = 0;

  let lastSecrets = baseSecrets;
  let lastIsProxy = currentRoute.mode === 'proxy';
  let lastRetireProxyPool: ProxyPoolRetireFn | undefined = undefined;

  try {
    while (true) {
      // 发起请求前先检查是否已中止或超时
      const preCause = combined.getCause();
      if (preCause === 'external') {
        throw new OutboundError('ABORTED', '出站请求已中止', { retryable: false, abortCause: 'external' });
      }
      if (preCause === 'timeout') {
        throw new OutboundError('TIMEOUT', '出站请求超时', { retryable: true, abortCause: 'timeout' });
      }

      const hopSecrets =
        currentRoute.mode === 'proxy'
          ? [...baseSecrets, ...extractProxySecrets(currentRoute.proxyUrl)]
          : baseSecrets;
      const hopIsProxy = currentRoute.mode === 'proxy';
      lastSecrets = hopSecrets;
      lastIsProxy = hopIsProxy;

      let dispatcher: Dispatcher;
      let hopRetireProxyPool: ProxyPoolRetireFn | undefined = undefined;
      if (currentRoute.mode === 'proxy') {
        const proxyAgent = getProxyAgent(currentRoute.proxyUrl);
        hopRetireProxyPool = makeProxyPoolRetireFn(currentRoute.proxyUrl, proxyAgent);
        dispatcher = proxyAgent;
      } else if (redirects === 0 && ctx.minRing === undefined) {
        // 第 0 跳直连显式传 getDirectAgent()，绝不传 undefined
        // （缺省 minRing 时保持既有行为：Ollama / 本地模型直连零变化）
        dispatcher = getDirectAgent();
      } else {
        // minRing 直连全跳（含 hop-0）与重定向直连跳：per-chain 一次性 Agent，原子 lookup 强制三环棘轮
        if (!chainAgent) {
          const minRingFloor = ctx.minRing;
          const fallbackMs = getDesiredFallbackTimeoutMs();
          const connectOpts: Record<string, unknown> = {
            ...TCP_KEEP_ALIVE_OPTS,
            lookup: makeRingGuardedLookup(
              () => floorRing,
              (r) => {
                if (r > floorRing) floorRing = r;
              },
              minRingFloor !== undefined ? makeTargetRingBlockedError : makeSsrfBlockedError,
            ),
          };
          if (testHooks?.directTlsCa) {
            connectOpts.ca = testHooks.directTlsCa;
          }
          chainAgent = new Agent({
            headersTimeout: fallbackMs,
            bodyTimeout: fallbackMs,
            connect: connectOpts as Agent.Options['connect'],
          });
        }
        dispatcher = chainAgent;
      }
      lastRetireProxyPool = hopRetireProxyPool;

      const fetchInit: UndiciRequestInit = {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
        dispatcher,
        ...(combined.signal ? { signal: combined.signal } : { signal: undefined }),
      };

      let res: UndiciResponse;
      try {
        res = await undiciFetch(currentUrl.href, fetchInit);
      } catch (err) {
        throw mapAbortOrFailure(err, combined, hopSecrets, hopIsProxy, hopRetireProxyPool);
      }

      // 代理模式下 HTTP absolute-form 收到 407（Proxy Authentication Required）明确归代理建连失败
      if (hopIsProxy && res.status === 407) {
        await res.body?.cancel().catch(() => undefined);
        throw new OutboundError('PROXY_CONNECT_FAILED', '代理连接失败（HTTP 407）', {
          retryable: false,
          ...(hopRetireProxyPool ? { retireProxyPool: hopRetireProxyPool } : {}),
        });
      }

      // 非 3xx 直接返回
      if (!REDIRECT_STATUSES.has(res.status)) {
        if (hopRetireProxyPool) {
          responseProxyRetireMap.set(res, hopRetireProxyPool);
        }
        if (opts.clearTimerOnResolve) {
          combined.cleanup();
        }
        return {
          response: res,
          cleanup: combined.cleanup,
          combined,
          secrets: hopSecrets,
          isProxy: hopIsProxy,
          retireProxyPool: hopRetireProxyPool,
        };
      }

      // 3xx 无 Location 头：原样返回，不报错、不重定向
      const location = res.headers.get('location');
      if (!location) {
        if (hopRetireProxyPool) {
          responseProxyRetireMap.set(res, hopRetireProxyPool);
        }
        if (opts.clearTimerOnResolve) {
          combined.cleanup();
        }
        return {
          response: res,
          cleanup: combined.cleanup,
          combined,
          secrets: hopSecrets,
          isProxy: hopIsProxy,
          retireProxyPool: hopRetireProxyPool,
        };
      }

      // ① 超过 5 跳 → 释放 body 抛 TOO_MANY_REDIRECTS
      if (redirects >= MAX_REDIRECTS) {
        await res.body?.cancel().catch(() => undefined);
        throw new OutboundError('TOO_MANY_REDIRECTS', `重定向次数超过上限（${MAX_REDIRECTS} 次）`, {
          retryable: false,
        });
      }

      // ② 释放前跳 body
      await res.body?.cancel().catch(() => undefined);

      // 首次进入重定向时初始化单向棘轮 floorRing（永不 undefined，默认 RING_PUBLIC）
      if (!floorRingInitialized) {
        floorRingInitialized = true;
        let initialFloor: AddressRing = RING_PUBLIC;
        if (isIpOrLoopbackHost(initialUrl.hostname)) {
          initialFloor = classifyAddressRing(initialUrl.hostname);
        } else if (initialRoute.mode === 'direct' && isPrivateStyleHostname(initialUrl.hostname)) {
          const advisoryIps = await advisoryLookupAll(initialUrl.hostname);
          if (advisoryIps.length > 0) {
            let maxRing: AddressRing = RING_SENSITIVE_LOCAL;
            for (const ip of advisoryIps) {
              const r = classifyAddressRing(ip);
              if (r > maxRing) maxRing = r;
            }
            initialFloor = maxRing;
          }
        }
        // v1.17.0：设了 minRing 时 floorRing 只升不降，并至少抬到 ctx.minRing
        // （hop-0 的 guardedLookup 可能已把棘轮抬到更高环）；缺省时保持既有覆盖语义不变。
        floorRing =
          ctx.minRing !== undefined
            ? (Math.max(floorRing, initialFloor, ctx.minRing) as AddressRing)
            : initialFloor;
        // 所有公网形态 FQDN 与代理模式非字面主机名固定保持 RING_PUBLIC，绝不查 DNS
      }

      // ③ 解析 nextUrl 并校验协议与无 userinfo
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new OutboundError('INVALID_URL', '重定向目标 URL 格式无效', { retryable: false });
      }
      nextUrl = parseAndValidateTargetUrl(nextUrl);

      // ④ 先做三环单向棘轮 SSRF 校验（先于 REDIRECT_NOT_FOLLOWED；NO_PROXY 不放行 SSRF）
      if (isIpOrLoopbackHost(nextUrl.hostname)) {
        const litRing = classifyAddressRing(nextUrl.hostname);
        if (litRing < floorRing) {
          throw new OutboundError('REDIRECT_TO_LOCAL_BLOCKED', '禁止重定向到更内层本机或内网地址', {
            retryable: false,
          });
        }
        if (litRing > floorRing) floorRing = litRing;
      } else if (isPrivateStyleHostname(nextUrl.hostname)) {
        const litRing = RING_PRIVATE;
        if (litRing < floorRing) {
          throw new OutboundError('REDIRECT_TO_LOCAL_BLOCKED', '禁止重定向到更内层本机或内网地址', {
            retryable: false,
          });
        }
        if (litRing > floorRing) floorRing = litRing;
      }

      const nextRoute = resolveProxyRouteWithSnapshot(nextUrl, ctx, snapEnv, snapResolver);
      if (
        nextRoute.mode === 'proxy' &&
        !isIpOrLoopbackHost(nextUrl.hostname) &&
        !isPrivateStyleHostname(nextUrl.hostname)
      ) {
        // 经代理跳至公网 FQDN，棘轮单向升至 RING_PUBLIC
        floorRing = RING_PUBLIC;
      }

      // ⑤ API 目的限制（在 SSRF 校验之后）
      if (API_STRICT_PURPOSES.has(ctx.purpose)) {
        if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
          throw new OutboundError('REDIRECT_NOT_FOLLOWED', '禁止接口从 HTTPS 降级重定向至 HTTP', {
            retryable: false,
          });
        }
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          const safeTarget = sanitizeUrlForLog(nextUrl.href, ctx.redactSecrets);
          throw new OutboundError(
            'REDIRECT_NOT_FOLLOWED',
            `接口返回 ${res.status} 重定向至 ${safeTarget}，请更新供应商 Base URL`,
            { retryable: false },
          );
        }
      }

      // ⑦ 先计算方法与请求体规则，确定是否保留 body
      let nextMethod = currentMethod;
      let nextBody = currentBody;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        nextMethod = 'GET';
        nextBody = undefined;
      } else if (res.status === 307 || res.status === 308) {
        if (currentBody !== undefined && currentBody !== null && !isReplayableBody(currentBody)) {
          throw new OutboundError('UNREPLAYABLE_REDIRECT_BODY', '重定向遇到不可重放的流式请求体', {
            retryable: false,
          });
        }
      } else if (currentBody !== undefined && currentBody !== null && !isReplayableBody(currentBody)) {
        throw new OutboundError('UNREPLAYABLE_REDIRECT_BODY', '重定向遇到不可重放的流式请求体', {
          retryable: false,
        });
      }

      const keepBody = nextBody !== undefined && nextBody !== null;
      const crossOrigin = nextUrl.origin !== currentUrl.origin;

      // ⑥ 跨 origin 严格请求头白名单（仅留 accept / accept-encoding / user-agent，307/308 留 body 时加 content-type）
      const nextHeaders = filterRedirectHeaders(currentHeaders, {
        crossOrigin,
        keepBody,
        allowCrossOriginContentType: res.status === 307 || res.status === 308,
      });

      currentUrl = nextUrl;
      currentRoute = nextRoute;
      currentMethod = nextMethod;
      currentBody = nextBody;
      currentHeaders = nextHeaders;
      redirects += 1;
    }
  } catch (err) {
    combined.cleanup();
    if (err instanceof OutboundError) throw err;
    throw mapAbortOrFailure(err, combined, lastSecrets, lastIsProxy, lastRetireProxyPool);
  } finally {
    // 优雅关闭 per-chain Agent：不打断终跳活跃响应体，待其读完或取消后自动回收连接
    if (chainAgent) {
      retireDispatcher(chainAgent);
    }
  }
}

/**
 * 统一出站 fetch（流式调用直接返回 UndiciResponse；返回后自动清理内部定时器，不中断外部 signal）。
 */
export async function outboundFetch(
  url: string | URL,
  init: UndiciRequestInit | undefined,
  ctx: OutboundContext,
): Promise<UndiciResponse> {
  const { response } = await outboundFetchInternal(url, init, ctx, { clearTimerOnResolve: true });
  return response;
}

/**
 * 统一出站 fetch（保留超时定时器至调用方读完 body 后手动执行 cleanup()）。
 */
export async function outboundFetchWithCleanup(
  url: string | URL,
  init: UndiciRequestInit | undefined,
  ctx: OutboundContext,
): Promise<OutboundFetchResult> {
  const { response, cleanup } = await outboundFetchInternal(url, init, ctx, { clearTimerOnResolve: false });
  return { response, cleanup };
}

/**
 * 非流式文本请求封装：超时覆盖至 response.text() 读完，并在 finally 自动 cleanup()。
 */
export async function outboundText(
  url: string | URL,
  init: UndiciRequestInit | undefined,
  ctx: OutboundContext,
): Promise<OutboundTextResult> {
  const result = await outboundFetchInternal(url, init, ctx, { clearTimerOnResolve: false });
  try {
    const text = await result.response.text();
    return {
      response: result.response,
      ok: result.response.ok,
      status: result.response.status,
      headers: result.response.headers,
      url: result.response.url,
      text,
    };
  } catch (err) {
    throw mapAbortOrFailure(err, result.combined, result.secrets, result.isProxy, result.retireProxyPool);
  } finally {
    result.cleanup();
  }
}

/**
 * 非流式 JSON 请求封装：超时覆盖至响应体读完，并在 finally 自动 cleanup()。
 * 仅在 response.ok 为 true 时严格 JSON.parse；非 2xx 时保留原始 text 并宽松尝试解析 json。
 */
export async function outboundJson<T = unknown>(
  url: string | URL,
  init: UndiciRequestInit | undefined,
  ctx: OutboundContext,
): Promise<OutboundJsonResult<T>> {
  const result = await outboundFetchInternal(url, init, ctx, { clearTimerOnResolve: false });
  try {
    const text = await result.response.text();
    let json: T | undefined;
    if (result.response.ok) {
      json = JSON.parse(text) as T;
    } else if (text.trim()) {
      try {
        json = JSON.parse(text) as T;
      } catch {
        json = undefined;
      }
    }
    return {
      response: result.response,
      ok: result.response.ok,
      status: result.response.status,
      headers: result.response.headers,
      url: result.response.url,
      text,
      json,
    };
  } catch (err) {
    if (err instanceof SyntaxError) throw err;
    throw mapAbortOrFailure(err, result.combined, result.secrets, result.isProxy, result.retireProxyPool);
  } finally {
    result.cleanup();
  }
}
