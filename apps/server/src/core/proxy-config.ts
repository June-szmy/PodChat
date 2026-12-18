// R3b：出站代理配置（settings 落库）与 Layer 4 resolver
//
// 非敏策略存 settings.value_plain 的 outbound.proxy 一条 JSON；
// 凭据用现有信封加密，存 settings.value_enc 的成对键（.auth / .dek）。
// schema 保持 v14，无 DDL。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { getProvider, getSetting, setSetting } from './repo.js';
import { decryptSecret, encryptSecret, keyring } from '../crypto/envelope.js';
import {
  OutboundError,
  ProxyAuthLockedError,
  resetOutboundProxyAgents,
  setOutboundProxyResolver,
  validateProxyUrl,
  type OutboundProxyResolver,
  type OutboundResolverDecision,
  type OutboundRouteInput,
} from './outbound.js';
import { clearUtilityCircuits } from './utility.js';

export type ProxyMode = 'inherit' | 'direct' | 'proxy';
export type ProxyNoProxyMode = 'inherit' | 'clear' | 'replace';

export interface ProxyConfigEntry {
  mode: ProxyMode;
  url?: string;
  noProxyMode?: ProxyNoProxyMode;
  noProxy?: string;
}

export interface ProxyConfigSnapshot {
  v: 1;
  global: ProxyConfigEntry;
  providers: Record<string, ProxyConfigEntry>;
}

export interface PublicProxyConfig {
  mode: ProxyMode;
  url: string | null;
  noProxyMode: ProxyNoProxyMode;
  noProxy: string;
  hasAuth: boolean;
}

export interface ProxyConfigInput {
  mode: ProxyMode;
  url?: string;
  noProxyMode?: ProxyNoProxyMode;
  noProxy?: string;
  username?: string;
  password?: string;
  clearAuth?: boolean;
}

export type ProxyAuthScope = 'global' | `provider:${string}`;

export class ProxyConfigError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProxyConfigError';
    this.status = status;
    this.code = code;
  }
}

const SETTINGS_KEY = 'outbound.proxy';
const AUTH_PREFIX = 'outbound.proxy.auth.';
const MODES: readonly ProxyMode[] = ['inherit', 'direct', 'proxy'];
const NO_PROXY_MODES: readonly ProxyNoProxyMode[] = ['inherit', 'clear', 'replace'];
const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

function emptySnapshot(): ProxyConfigSnapshot {
  return { v: 1, global: { mode: 'inherit' }, providers: {} };
}

export function proxyAuthAad(scope: ProxyAuthScope): string {
  return `outbound.proxy:auth:${scope}`;
}

export function proxyAuthKeys(scope: ProxyAuthScope): { cipher: string; dek: string } {
  const base =
    scope === 'global' ? `${AUTH_PREFIX}global` : `${AUTH_PREFIX}provider.${scope.slice('provider:'.length)}`;
  return { cipher: base, dek: `${base}.dek` };
}

function parseAuthScope(base: string): ProxyAuthScope | null {
  const rest = base.slice(AUTH_PREFIX.length);
  if (rest === 'global') return 'global';
  if (rest.startsWith('provider.') && rest.length > 'provider.'.length) {
    return `provider:${rest.slice('provider.'.length)}` as ProxyAuthScope;
  }
  return null;
}

export interface ProxyAuthRecord {
  cipherKey: string;
  dekKey: string;
  cipher: Uint8Array;
  wrappedDek: Uint8Array;
}

/** 读一对代理凭据密文；缺半行按未配置处理并 warn 一次。 */
export function readProxyAuthRecord(scope: ProxyAuthScope): ProxyAuthRecord | null {
  const keys = proxyAuthKeys(scope);
  const cipher = getSetting(keys.cipher)?.enc ?? null;
  const wrappedDek = getSetting(keys.dek)?.enc ?? null;
  const hasCipher = !!cipher && cipher.length > 0;
  const hasDek = !!wrappedDek && wrappedDek.length > 0;
  if (!hasCipher && !hasDek) return null;
  if (!hasCipher || !hasDek) {
    warnOnce(`partial:${scope}`, `[outbound] 代理凭据缺少成对行（${scope}），按未配置处理`);
    return null;
  }
  return { cipherKey: keys.cipher, dekKey: keys.dek, cipher: cipher!, wrappedDek: wrappedDek! };
}

export function hasProxyAuth(scope: ProxyAuthScope): boolean {
  return readProxyAuthRecord(scope) !== null;
}

/** 列出完整（两行都非空）的代理凭据 scope；半行跳过并 warn。 */
export function listProxyAuthScopes(): ProxyAuthScope[] {
  const rows = getDb()
    .prepare("SELECT key FROM settings WHERE key LIKE 'outbound.proxy.auth.%'")
    .all() as unknown as { key: string }[];
  const bases = new Set<string>();
  for (const row of rows) {
    const key = String(row.key);
    bases.add(key.endsWith('.dek') ? key.slice(0, -4) : key);
  }
  const scopes: ProxyAuthScope[] = [];
  for (const base of bases) {
    const scope = parseAuthScope(base);
    if (!scope) {
      warnOnce(`badscope:${base}`, '[outbound] 发现未知的代理凭据键，已忽略');
      continue;
    }
    if (readProxyAuthRecord(scope)) scopes.push(scope);
  }
  return scopes;
}

function normalizeEntry(raw: unknown): ProxyConfigEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { mode: 'inherit' };
  const b = raw as Record<string, unknown>;
  const mode = b.mode;
  if (mode !== 'inherit' && mode !== 'direct' && mode !== 'proxy') return { mode: 'inherit' };
  if (mode !== 'proxy') return { mode };

  const rawUrl = typeof b.url === 'string' ? b.url : '';
  if (!rawUrl.trim()) return { mode: 'inherit' };
  let url: string;
  try {
    url = validateProxyUrl(rawUrl);
  } catch {
    return { mode: 'inherit' };
  }
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return { mode: 'inherit' };
  } catch {
    return { mode: 'inherit' };
  }
  const noProxyModeRaw = b.noProxyMode ?? 'inherit';
  if (noProxyModeRaw !== 'inherit' && noProxyModeRaw !== 'clear' && noProxyModeRaw !== 'replace') {
    return { mode: 'inherit' };
  }
  const noProxy = noProxyModeRaw === 'replace' && typeof b.noProxy === 'string' ? b.noProxy : '';
  return { mode: 'proxy', url, noProxyMode: noProxyModeRaw, noProxy };
}

function normalizeSnapshot(raw: unknown): ProxyConfigSnapshot {
  const out = emptySnapshot();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const b = raw as Record<string, unknown>;
  if (b.v !== undefined && b.v !== 1) {
    warnOnce('bad-v', '[outbound] outbound.proxy 的 v 未知，已按 inherit 处理');
    return out;
  }
  out.global = normalizeEntry(b.global);
  if (b.providers && typeof b.providers === 'object' && !Array.isArray(b.providers)) {
    for (const [id, value] of Object.entries(b.providers as Record<string, unknown>)) {
      if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
      const normalized = normalizeEntry(value);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rawMode = (value as Record<string, unknown>).mode;
        if (rawMode !== 'inherit' && normalized.mode === 'inherit') {
          warnOnce(`bad-provider:${id}`, '[outbound] outbound.proxy 中存在无效的 provider 条目，已按 inherit 处理');
        }
      }
      out.providers[id] = normalized;
    }
  }
  return out;
}

/** 从 settings 现读一份归一化快照；坏 JSON / 坏条目归为 inherit，不抛错。 */
export function readProxyConfigSnapshot(): ProxyConfigSnapshot {
  const row = getSetting(SETTINGS_KEY);
  if (!row?.plain) return emptySnapshot();
  let raw: unknown;
  try {
    raw = JSON.parse(row.plain);
  } catch {
    warnOnce('bad-json', '[outbound] outbound.proxy JSON 无法解析，已按 inherit 处理');
    return emptySnapshot();
  }
  const snap = normalizeSnapshot(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnOnce('bad-shape', '[outbound] outbound.proxy 结构无效，已按 inherit 处理');
  }
  return snap;
}

function validateInput(input: unknown): {
  entry: ProxyConfigEntry;
  credentials: { username: string; password: string } | null;
  clearAuth: boolean;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', '代理配置必须是对象');
  }
  const b = input as Record<string, unknown>;
  if (typeof b.mode !== 'string' || !MODES.includes(b.mode as ProxyMode)) {
    throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'mode 必须是 inherit / direct / proxy');
  }
  const mode = b.mode as ProxyMode;

  let entry: ProxyConfigEntry = { mode };
  if (mode === 'proxy') {
    if (typeof b.url !== 'string' || !b.url.trim()) {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', '使用代理时必须填写代理地址');
    }
    let url: string;
    try {
      url = validateProxyUrl(b.url);
    } catch (e) {
      if (e instanceof OutboundError) throw new ProxyConfigError(400, e.code, e.message);
      throw e;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ProxyConfigError(400, 'INVALID_PROXY_URL', '代理地址格式无效');
    }
    if (parsed.username || parsed.password) {
      throw new ProxyConfigError(400, 'URL_USERINFO_FORBIDDEN', '代理地址不允许包含用户名或密码，请分别填写用户名与密码');
    }
    const noProxyModeRaw = b.noProxyMode ?? 'inherit';
    if (typeof noProxyModeRaw !== 'string' || !NO_PROXY_MODES.includes(noProxyModeRaw as ProxyNoProxyMode)) {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'noProxyMode 必须是 inherit / clear / replace');
    }
    if (b.noProxy !== undefined && typeof b.noProxy !== 'string') {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'noProxy 必须是字符串');
    }
    const noProxyMode = noProxyModeRaw as ProxyNoProxyMode;
    entry = {
      mode: 'proxy',
      url,
      noProxyMode,
      noProxy: noProxyMode === 'replace' ? String(b.noProxy ?? '') : '',
    };
  } else if (b.noProxyMode !== undefined) {
    if (typeof b.noProxyMode !== 'string' || !NO_PROXY_MODES.includes(b.noProxyMode as ProxyNoProxyMode)) {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'noProxyMode 必须是 inherit / clear / replace');
    }
  }

  if (b.clearAuth !== undefined && typeof b.clearAuth !== 'boolean') {
    throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'clearAuth 必须是布尔值');
  }
  const clearAuth = b.clearAuth === true;
  const hasUsername = b.username !== undefined;
  const hasPassword = b.password !== undefined;
  if (clearAuth && (hasUsername || hasPassword)) {
    throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'clearAuth 不能与 username/password 同时出现');
  }
  let credentials: { username: string; password: string } | null = null;
  if (hasUsername || hasPassword) {
    if (!hasUsername || !hasPassword) {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'username 与 password 必须同时填写');
    }
    if (typeof b.username !== 'string' || typeof b.password !== 'string' || !b.username || !b.password) {
      throw new ProxyConfigError(400, 'INVALID_PROXY_CONFIG', 'username 与 password 必须是非空字符串');
    }
    credentials = { username: b.username, password: b.password };
  }
  if ((credentials || clearAuth) && keyring.locked) {
    throw new ProxyConfigError(423, 'LOCKED', 'vault 已锁定，先解锁才能保存或清除代理凭据');
  }
  return { entry, credentials, clearAuth };
}

function publicConfig(entry: ProxyConfigEntry, scope: ProxyAuthScope): PublicProxyConfig {
  const isProxy = entry.mode === 'proxy';
  const noProxyMode = isProxy ? entry.noProxyMode ?? 'inherit' : 'inherit';
  return {
    mode: entry.mode,
    url: isProxy ? entry.url ?? null : null,
    noProxyMode,
    noProxy: isProxy && noProxyMode === 'replace' ? entry.noProxy ?? '' : '',
    hasAuth: hasProxyAuth(scope),
  };
}

/** GET /api/proxy-config 的公开形状：永不回传 username/password/cipher。 */
export function getProxyPublicView(): { global: PublicProxyConfig; providers: Record<string, PublicProxyConfig> } {
  const snapshot = readProxyConfigSnapshot();
  const providers: Record<string, PublicProxyConfig> = {};
  for (const [id, entry] of Object.entries(snapshot.providers)) {
    providers[id] = publicConfig(entry, `provider:${id}`);
  }
  return { global: publicConfig(snapshot.global, 'global'), providers };
}

function decryptProxyAuth(scope: ProxyAuthScope): { username: string; password: string } | null {
  const rec = readProxyAuthRecord(scope);
  if (!rec) return null;
  if (keyring.locked) throw new ProxyAuthLockedError();
  let text: string;
  try {
    text = decryptSecret(keyring.peek(), rec.cipher, rec.wrappedDek, proxyAuthAad(scope));
  } catch {
    throw new Error('代理凭据解密失败');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('代理凭据格式无效');
  }
  const b = parsed as Record<string, unknown> | null;
  if (!b || typeof b.username !== 'string' || typeof b.password !== 'string' || !b.username || !b.password) {
    throw new Error('代理凭据格式无效');
  }
  return { username: b.username, password: b.password };
}

function proxyDecision(entry: ProxyConfigEntry, scope: ProxyAuthScope): OutboundResolverDecision {
  let proxyUrl = entry.url!;
  const creds = decryptProxyAuth(scope);
  if (creds) {
    const u = new URL(proxyUrl);
    u.username = creds.username;
    u.password = creds.password;
    proxyUrl = u.href;
  }
  const noProxyMode = entry.noProxyMode ?? 'inherit';
  return {
    action: 'proxy',
    proxyUrl,
    noProxyMode,
    ...(noProxyMode === 'replace' ? { noProxy: entry.noProxy ?? '' } : {}),
  };
}

function decide(snapshot: ProxyConfigSnapshot, input: OutboundRouteInput): OutboundResolverDecision {
  const providerId = input.providerId;
  const p = providerId ? snapshot.providers[providerId] : undefined;
  if (p?.mode === 'direct') return { action: 'direct' };
  if (p?.mode === 'proxy') return proxyDecision(p, `provider:${providerId}` as ProxyAuthScope);
  // 无显式 provider 覆盖的 Ollama 留给 Layer 5 的 ollama_default（不劫持）；显式覆盖已在上面处理。
  if (input.providerKind === 'ollama') return { action: 'inherit' };
  const g = snapshot.global;
  if (g.mode === 'direct') return { action: 'direct' };
  if (g.mode === 'proxy') return proxyDecision(g, 'global');
  return { action: 'inherit' };
}

/** 纯函数工厂：决策只读快照；凭据按 scope 现取，不跨请求缓存。 */
export function buildProxyResolver(snapshot: ProxyConfigSnapshot): OutboundProxyResolver {
  return (input: OutboundRouteInput) => decide(snapshot, input);
}

let currentSnapshot: ProxyConfigSnapshot = emptySnapshot();
const stableResolver: OutboundProxyResolver = (input: OutboundRouteInput) => decide(currentSnapshot, input);

function logProxySnapshot(snapshot: ProxyConfigSnapshot): void {
  const overrides = Object.values(snapshot.providers).filter((e) => e.mode !== 'inherit').length;
  console.log(`[outbound] DB 代理：global=${snapshot.global.mode}, providerOverrides=${overrides}`);
}

/** 重读 DB 并原子替换 current snapshot（不换函数对象）。 */
export function swapProxySnapshot(): ProxyConfigSnapshot {
  currentSnapshot = readProxyConfigSnapshot();
  logProxySnapshot(currentSnapshot);
  return currentSnapshot;
}

/** 启动时安装唯一的稳定 resolver；空快照也装（返回 inherit）。 */
export function installProxyResolver(): ProxyConfigSnapshot {
  currentSnapshot = readProxyConfigSnapshot();
  setOutboundProxyResolver(stableResolver);
  logProxySnapshot(currentSnapshot);
  return currentSnapshot;
}

/** 保存/删除 provider 后：换 snapshot → 清代理缓存 → 清 utility 熔断。 */
export function applyProxyConfigChange(): ProxyConfigSnapshot {
  const snap = swapProxySnapshot();
  resetOutboundProxyAgents();
  clearUtilityCircuits();
  return snap;
}

function writeSnapshot(snapshot: ProxyConfigSnapshot): void {
  setSetting(SETTINGS_KEY, {
    plain: JSON.stringify({ v: 1, global: snapshot.global, providers: snapshot.providers }),
  });
}

function saveScope(
  scope: ProxyAuthScope,
  providerId: string | null,
  input: unknown,
): PublicProxyConfig {
  const validated = validateInput(input);
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot = readProxyConfigSnapshot();
    if (scope === 'global') snapshot.global = validated.entry;
    else snapshot.providers[providerId!] = validated.entry;
    writeSnapshot(snapshot);

    const keys = proxyAuthKeys(scope);
    if (validated.clearAuth) {
      db.prepare('DELETE FROM settings WHERE key IN (?,?)').run(keys.cipher, keys.dek);
    } else if (validated.credentials) {
      const { cipher, wrappedDek } = encryptSecret(
        keyring.peek(),
        JSON.stringify(validated.credentials),
        proxyAuthAad(scope),
      );
      setSetting(keys.cipher, { enc: cipher });
      setSetting(keys.dek, { enc: wrappedDek });
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败也别掩盖原始错误 */
    }
    throw e;
  }
  applyProxyConfigChange();
  return publicConfig(validated.entry, scope);
}

export function saveGlobalProxyConfig(input: unknown): PublicProxyConfig {
  return saveScope('global', null, input);
}

export function saveProviderProxyConfig(providerId: string, input: unknown): PublicProxyConfig {
  if (!getProvider(providerId)) {
    throw new ProxyConfigError(404, 'NOT_FOUND', 'provider 不存在');
  }
  return saveScope(`provider:${providerId}`, providerId, input);
}

/**
 * 删除 provider 的代理覆盖与凭据。调用方必须已在同一个 BEGIN IMMEDIATE 事务内。
 * 不在这里开事务，才能和 DELETE FROM providers 一起提交/回滚。
 */
export function clearProviderProxyConfig(providerId: string): void {
  const snapshot = readProxyConfigSnapshot();
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(snapshot.providers, providerId)) {
    delete snapshot.providers[providerId];
    changed = true;
  }
  if (changed) writeSnapshot(snapshot);
  const keys = proxyAuthKeys(`provider:${providerId}`);
  getDb().prepare('DELETE FROM settings WHERE key IN (?,?)').run(keys.cipher, keys.dek);
}
