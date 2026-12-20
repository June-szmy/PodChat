// Google Cloud ADC / OAuth2 认证引擎（v1.15.0 · DESIGN-20261220-google-adc-oauth2-draft.md）
//
// 零新增运行时依赖：
// - node:crypto 签发 RS256 Service Account JWT assertion
// - Authorized User ADC refresh_token 换票
// - 受控本机 adc_file（仅 env / gcloud_default，禁止任意路径）
// - 全量凭据指纹 + 单调代际号 + 单飞取消隔离 + Vault 上锁零回填防线
// - 全部换票请求经 core/outbound.ts 走统一出站与代理路由
//
// by 知鱼
// Executive Produced by June
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OutboundError, outboundJson, sanitizeErrorText } from '../core/outbound.js';
import { getProvider } from '../core/repo.js';
import { keyring } from '../crypto/envelope.js';
import { providerConfig, VaultLockedError } from './config.js';
import { ProviderError, type ProviderConfig } from './types.js';

export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_GOOGLE_SCOPES = ['https://www.googleapis.com/auth/cloud-platform'] as const;
export const GOOGLE_AUTH_MODES = ['api_key', 'service_account', 'adc_authorized_user', 'adc_file'] as const;
export const GOOGLE_ADC_SOURCES = ['env', 'gcloud_default'] as const;

export type GoogleAuthMode = (typeof GOOGLE_AUTH_MODES)[number];
export type GoogleAdcSource = (typeof GOOGLE_ADC_SOURCES)[number];

export interface GoogleOAuthMeta {
  type?: 'service_account' | 'authorized_user';
  clientEmail?: string;
  projectId?: string;
  quotaProjectId?: string;
  scopes?: string[];
  adcSource?: GoogleAdcSource;
}

export interface ValidateGeminiAuthInput {
  extra?: Record<string, unknown> | null;
  apiKeyInput?: string | null;
  existingExtra?: Record<string, unknown> | null;
  existingHasKey?: boolean;
}

export type ValidateGeminiAuthResult =
  | {
      ok: true;
      authMode: GoogleAuthMode;
      extra: Record<string, unknown>;
      secretToEncrypt: string | null;
      clearSecret: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export interface GoogleAuthContext {
  accessToken: string;
  quotaProjectId: string | null;
  secrets: string[];
}

interface ServiceAccountCredential {
  type: 'service_account';
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
  token_uri?: string;
}

interface AuthorizedUserCredential {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
  token_uri?: string;
}

type ParsedGoogleCredential = ServiceAccountCredential | AuthorizedUserCredential;

interface GoogleTokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface TokenCacheEntry {
  accessToken: string;
  expiresAt: number;
  fp: string;
  gen: number;
}

interface InFlightEntry {
  promise: Promise<string>;
  controller: AbortController;
  fp: string;
  gen: number;
}

const SCOPE_PREFIX = 'https://www.googleapis.com/auth/';
const REFRESH_BUFFER_MS = 300_000;
const FORBIDDEN_ADC_PATH_KEYS = [
  'adcPath',
  'filePath',
  'path',
  'credentialsPath',
  'adc_path',
  'file_path',
  'credentials_path',
] as const;

let cacheGeneration = 0;
const tokenCache = new Map<string, TokenCacheEntry>();
const inFlightMap = new Map<string, InFlightEntry>();

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseExtraObject(extra: Record<string, unknown> | string | null | undefined): Record<string, unknown> {
  if (!extra) return {};
  if (typeof extra === 'string') {
    try {
      return asRecord(JSON.parse(extra));
    } catch {
      return {};
    }
  }
  return asRecord(extra);
}

export function isKnownGoogleAuthMode(mode: unknown): mode is GoogleAuthMode {
  return typeof mode === 'string' && (GOOGLE_AUTH_MODES as readonly string[]).includes(mode);
}

export function getGoogleAuthMode(extra: Record<string, unknown> | string | null | undefined): GoogleAuthMode | 'unknown' {
  const obj = parseExtraObject(extra);
  const raw = obj.authMode;
  if (raw === undefined || raw === null || raw === '') return 'api_key';
  if (isKnownGoogleAuthMode(raw)) return raw;
  return 'unknown';
}

function validateScopes(rawScopes: unknown): { ok: true; scopes?: string[] } | { ok: false; code: string; message: string } {
  if (rawScopes === undefined || rawScopes === null) return { ok: true };
  if (!Array.isArray(rawScopes)) {
    return { ok: false, code: 'INVALID_SCOPES', message: 'scopes 必须为字符串数组' };
  }
  const normalized: string[] = [];
  for (const item of rawScopes) {
    if (typeof item !== 'string') {
      return { ok: false, code: 'INVALID_SCOPES', message: 'scopes 元素必须为字符串' };
    }
    const s = item.trim();
    if (!s || !s.startsWith(SCOPE_PREFIX) || s.length <= SCOPE_PREFIX.length || /\s/.test(s)) {
      return { ok: false, code: 'INVALID_SCOPES', message: `scopes 仅允许 ${SCOPE_PREFIX} 前缀` };
    }
    if (!normalized.includes(s)) normalized.push(s);
  }
  return { ok: true, scopes: normalized.length > 0 ? normalized : undefined };
}

function validateTokenUri(rawUri: unknown): { ok: true; tokenUri?: string } | { ok: false; code: string; message: string } {
  if (rawUri === undefined || rawUri === null) return { ok: true };
  if (typeof rawUri !== 'string') {
    return { ok: false, code: 'INVALID_TOKEN_URI', message: `非法 token_uri：仅允许 ${GOOGLE_OAUTH_TOKEN_URL}` };
  }
  const trimmed = rawUri.trim();
  if (!trimmed) return { ok: true };
  if (trimmed !== GOOGLE_OAUTH_TOKEN_URL) {
    return { ok: false, code: 'INVALID_TOKEN_URI', message: `非法 token_uri：仅允许 ${GOOGLE_OAUTH_TOKEN_URL}` };
  }
  return { ok: true, tokenUri: trimmed };
}

function parseAndValidateServiceAccount(rawJson: string): { ok: true; cred: ServiceAccountCredential } | { ok: false; code: string; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Service Account 凭据不是合法 JSON' };
  }
  const obj = asRecord(parsed);
  if (obj.type !== 'service_account') {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Service Account JSON 必须包含 type="service_account"' };
  }
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  const privateKey = typeof obj.private_key === 'string' ? obj.private_key : '';
  if (!clientEmail || !privateKey.trim()) {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Service Account JSON 缺少 client_email 或 private_key' };
  }
  const uriRes = validateTokenUri(obj.token_uri);
  if (!uriRes.ok) return uriRes;

  try {
    crypto.createPrivateKey(privateKey);
  } catch {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Service Account private_key 无法解析为合法私钥' };
  }

  const cred: ServiceAccountCredential = {
    type: 'service_account',
    client_email: clientEmail,
    private_key: privateKey,
  };
  if (typeof obj.private_key_id === 'string' && obj.private_key_id.trim()) {
    cred.private_key_id = obj.private_key_id.trim();
  }
  if (typeof obj.project_id === 'string' && obj.project_id.trim()) {
    cred.project_id = obj.project_id.trim();
  }
  if (uriRes.tokenUri) {
    cred.token_uri = uriRes.tokenUri;
  }
  return { ok: true, cred };
}

function parseAndValidateAuthorizedUser(rawJson: string): { ok: true; cred: AuthorizedUserCredential } | { ok: false; code: string; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Authorized User ADC 凭据不是合法 JSON' };
  }
  const obj = asRecord(parsed);
  if (obj.type !== 'authorized_user') {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Authorized User ADC JSON 必须包含 type="authorized_user"' };
  }
  const clientId = typeof obj.client_id === 'string' ? obj.client_id.trim() : '';
  const clientSecret = typeof obj.client_secret === 'string' ? obj.client_secret.trim() : '';
  const refreshToken = typeof obj.refresh_token === 'string' ? obj.refresh_token.trim() : '';
  if (!clientId || !clientSecret || !refreshToken) {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Authorized User ADC JSON 缺少 client_id / client_secret / refresh_token' };
  }
  const uriRes = validateTokenUri(obj.token_uri);
  if (!uriRes.ok) return uriRes;

  const cred: AuthorizedUserCredential = {
    type: 'authorized_user',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  };
  if (typeof obj.quota_project_id === 'string' && obj.quota_project_id.trim()) {
    cred.quota_project_id = obj.quota_project_id.trim();
  }
  if (uriRes.tokenUri) {
    cred.token_uri = uriRes.tokenUri;
  }
  return { ok: true, cred };
}

function parseAndValidateAdcJson(rawJson: string): { ok: true; cred: ParsedGoogleCredential } | { ok: false; code: string; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, code: 'INVALID_CREDENTIALS', message: 'ADC 文件内容不是合法 JSON' };
  }
  const obj = asRecord(parsed);
  if (obj.type === 'service_account') return parseAndValidateServiceAccount(rawJson);
  if (obj.type === 'authorized_user') return parseAndValidateAuthorizedUser(rawJson);
  return { ok: false, code: 'INVALID_CREDENTIALS', message: `不支持的 ADC 凭据类型：${String(obj.type ?? '未知')}` };
}

export function validateAndPrepareGeminiAuth(input: ValidateGeminiAuthInput): ValidateGeminiAuthResult {
  const existingExtra = parseExtraObject(input.existingExtra);
  const rawExtra = input.extra !== undefined ? parseExtraObject(input.extra) : { ...existingExtra };
  const rawAuthMode = rawExtra.authMode;
  const authMode: GoogleAuthMode | 'unknown' =
    rawAuthMode === undefined || rawAuthMode === null || rawAuthMode === ''
      ? 'api_key'
      : isKnownGoogleAuthMode(rawAuthMode)
        ? rawAuthMode
        : 'unknown';

  if (authMode === 'unknown') {
    return {
      ok: false,
      code: 'INVALID_AUTH_MODE',
      message: `不支持的 Google 认证模式：${String(rawAuthMode)}`,
    };
  }

  const prevAuthMode = getGoogleAuthMode(existingExtra);
  const rawMeta = asRecord(rawExtra.oauthMeta);
  const prevMeta = asRecord(existingExtra.oauthMeta);

  const scopesRes = validateScopes(rawMeta.scopes);
  if (!scopesRes.ok) return scopesRes;

  const apiKeyStr = typeof input.apiKeyInput === 'string' ? input.apiKeyInput.trim() : '';
  const explicitQuotaProject =
    typeof rawMeta.quotaProjectId === 'string' && rawMeta.quotaProjectId.trim() ? rawMeta.quotaProjectId.trim() : undefined;

  if (authMode === 'api_key') {
    const nextExtra: Record<string, unknown> = { ...rawExtra };
    delete nextExtra.oauthMeta;
    if (nextExtra.authMode !== undefined) {
      nextExtra.authMode = 'api_key';
    }
    const switchedFromOAuth = prevAuthMode !== 'api_key';
    if (apiKeyStr) {
      return { ok: true, authMode: 'api_key', extra: nextExtra, secretToEncrypt: apiKeyStr, clearSecret: false };
    }
    return { ok: true, authMode: 'api_key', extra: nextExtra, secretToEncrypt: null, clearSecret: switchedFromOAuth };
  }

  if (authMode === 'service_account') {
    if (!apiKeyStr) {
      if (prevAuthMode === 'service_account' && input.existingHasKey) {
        const oauthMeta: GoogleOAuthMeta = {
          type: 'service_account',
          ...(typeof prevMeta.clientEmail === 'string' && prevMeta.clientEmail ? { clientEmail: prevMeta.clientEmail } : {}),
          ...(typeof prevMeta.projectId === 'string' && prevMeta.projectId ? { projectId: prevMeta.projectId } : {}),
          ...(explicitQuotaProject
            ? { quotaProjectId: explicitQuotaProject }
            : typeof prevMeta.quotaProjectId === 'string' && prevMeta.quotaProjectId
              ? { quotaProjectId: prevMeta.quotaProjectId }
              : {}),
          ...(scopesRes.scopes ? { scopes: scopesRes.scopes } : {}),
        };
        return {
          ok: true,
          authMode: 'service_account',
          extra: { ...rawExtra, authMode: 'service_account', oauthMeta },
          secretToEncrypt: null,
          clearSecret: false,
        };
      }
      return { ok: false, code: 'INVALID_CREDENTIALS', message: '请提供 Service Account JSON 凭据' };
    }

    const parsed = parseAndValidateServiceAccount(apiKeyStr);
    if (!parsed.ok) return parsed;
    const oauthMeta: GoogleOAuthMeta = {
      type: 'service_account',
      clientEmail: parsed.cred.client_email,
      ...(parsed.cred.project_id ? { projectId: parsed.cred.project_id } : {}),
      ...(explicitQuotaProject ? { quotaProjectId: explicitQuotaProject } : {}),
      ...(scopesRes.scopes ? { scopes: scopesRes.scopes } : {}),
    };
    return {
      ok: true,
      authMode: 'service_account',
      extra: { ...rawExtra, authMode: 'service_account', oauthMeta },
      secretToEncrypt: JSON.stringify(parsed.cred),
      clearSecret: false,
    };
  }

  if (authMode === 'adc_authorized_user') {
    if (!apiKeyStr) {
      if (prevAuthMode === 'adc_authorized_user' && input.existingHasKey) {
        const quotaProjectId =
          explicitQuotaProject ??
          (typeof prevMeta.quotaProjectId === 'string' && prevMeta.quotaProjectId.trim() ? prevMeta.quotaProjectId.trim() : undefined);
        const oauthMeta: GoogleOAuthMeta = {
          type: 'authorized_user',
          ...(quotaProjectId ? { quotaProjectId } : {}),
          ...(scopesRes.scopes ? { scopes: scopesRes.scopes } : {}),
        };
        return {
          ok: true,
          authMode: 'adc_authorized_user',
          extra: { ...rawExtra, authMode: 'adc_authorized_user', oauthMeta },
          secretToEncrypt: null,
          clearSecret: false,
        };
      }
      return { ok: false, code: 'INVALID_CREDENTIALS', message: '请提供 Authorized User ADC JSON 凭据' };
    }

    const parsed = parseAndValidateAuthorizedUser(apiKeyStr);
    if (!parsed.ok) return parsed;
    const quotaProjectId = explicitQuotaProject ?? parsed.cred.quota_project_id;
    const oauthMeta: GoogleOAuthMeta = {
      type: 'authorized_user',
      ...(quotaProjectId ? { quotaProjectId } : {}),
      ...(scopesRes.scopes ? { scopes: scopesRes.scopes } : {}),
    };
    return {
      ok: true,
      authMode: 'adc_authorized_user',
      extra: { ...rawExtra, authMode: 'adc_authorized_user', oauthMeta },
      secretToEncrypt: JSON.stringify(parsed.cred),
      clearSecret: false,
    };
  }

  // authMode === 'adc_file'
  for (const key of FORBIDDEN_ADC_PATH_KEYS) {
    if (rawExtra[key] !== undefined || rawMeta[key] !== undefined) {
      return {
        ok: false,
        code: 'INVALID_ADC_SOURCE',
        message: 'adc_file 模式禁止自定义文件路径，仅允许 env 或 gcloud_default',
      };
    }
  }
  const adcSource = rawMeta.adcSource;
  if (typeof adcSource !== 'string' || !(GOOGLE_ADC_SOURCES as readonly string[]).includes(adcSource)) {
    return {
      ok: false,
      code: 'INVALID_ADC_SOURCE',
      message: 'adcSource 仅允许 env 或 gcloud_default',
    };
  }
  const oauthMeta: GoogleOAuthMeta = {
    adcSource: adcSource as GoogleAdcSource,
    ...(explicitQuotaProject ? { quotaProjectId: explicitQuotaProject } : {}),
    ...(scopesRes.scopes ? { scopes: scopesRes.scopes } : {}),
  };
  return {
    ok: true,
    authMode: 'adc_file',
    extra: { ...rawExtra, authMode: 'adc_file', oauthMeta },
    secretToEncrypt: null,
    clearSecret: true,
  };
}

export function formatGeminiSecretMask(
  kind: string,
  extra: Record<string, unknown> | string | null | undefined,
  hasKey: boolean,
  opts?: { maskApiKey?: () => string | null },
): string | null {
  if (kind !== 'gemini') {
    return hasKey ? (opts?.maskApiKey ? opts.maskApiKey() : '****') : null;
  }
  const obj = parseExtraObject(extra);
  const mode = getGoogleAuthMode(obj);
  if (mode === 'api_key') {
    return hasKey ? (opts?.maskApiKey ? opts.maskApiKey() : '****') : null;
  }
  const meta = asRecord(obj.oauthMeta);
  if (mode === 'service_account') {
    const email = typeof meta.clientEmail === 'string' && meta.clientEmail.trim() ? meta.clientEmail.trim() : null;
    return `SA: ${email ?? '已配置'}`;
  }
  if (mode === 'adc_authorized_user') {
    const qp = typeof meta.quotaProjectId === 'string' && meta.quotaProjectId.trim() ? meta.quotaProjectId.trim() : null;
    return qp ? `ADC: authorized_user (${qp})` : 'ADC: authorized_user';
  }
  if (mode === 'adc_file') {
    const src = typeof meta.adcSource === 'string' && meta.adcSource.trim() ? meta.adcSource.trim() : '未知';
    return `ADC 文件 (${src})`;
  }
  // 任何未知 authMode 严格 fail-closed，绝不调用解密或 maskApiKey
  return '(未知认证模式)';
}

export function resolveOAuthTokenUrl(): string {
  if (process.env.PODCHAT_ISOLATED_TEST === '1') {
    const override = process.env.PODCHAT_TEST_OAUTH_TOKEN_URL?.trim();
    if (override) return override;
  }
  return GOOGLE_OAUTH_TOKEN_URL;
}

export function resolveAdcFilePath(adcSource: GoogleAdcSource): string {
  if (adcSource === 'env') {
    const envPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    if (!envPath) {
      throw new ProviderError('CONFIG', '未设置环境变量 GOOGLE_APPLICATION_CREDENTIALS', { retryable: false });
    }
    return envPath;
  }
  if (adcSource === 'gcloud_default') {
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
      return path.join(appData, 'gcloud', 'application_default_credentials.json');
    }
    const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
    return path.join(xdg, 'gcloud', 'application_default_credentials.json');
  }
  throw new ProviderError('CONFIG', `不支持的 ADC 来源：${String(adcSource)}`, { retryable: false });
}

interface ResolvedCredentialMaterial {
  authMode: Exclude<GoogleAuthMode, 'api_key'>;
  cred: ParsedGoogleCredential;
  secretPayload: string;
  scopes: string[];
  quotaProjectId: string | null;
  adcSource: GoogleAdcSource | null;
  fp: string;
  redactSecrets: string[];
}

function loadCredentialMaterial(cfg: ProviderConfig): ResolvedCredentialMaterial {
  const extra = parseExtraObject(cfg.extra);
  const authMode = getGoogleAuthMode(extra);
  if (authMode === 'unknown' || authMode === 'api_key') {
    throw new ProviderError('CONFIG', `当前 Provider 不是 OAuth2/ADC 认证模式：${authMode}`, { retryable: false });
  }
  const meta = asRecord(extra.oauthMeta);
  const scopesRes = validateScopes(meta.scopes);
  if (!scopesRes.ok) {
    throw new ProviderError('CONFIG', scopesRes.message, { retryable: false });
  }
  const scopes = scopesRes.scopes ?? [...DEFAULT_GOOGLE_SCOPES];
  const explicitQuota =
    typeof meta.quotaProjectId === 'string' && meta.quotaProjectId.trim() ? meta.quotaProjectId.trim() : null;

  let secretPayload = '';
  let adcSource: GoogleAdcSource | null = null;
  let cred: ParsedGoogleCredential;

  if (authMode === 'adc_file') {
    const rawSrc = meta.adcSource;
    if (typeof rawSrc !== 'string' || !(GOOGLE_ADC_SOURCES as readonly string[]).includes(rawSrc)) {
      throw new ProviderError('CONFIG', 'adc_file 模式缺少有效的 adcSource（env 或 gcloud_default）', { retryable: false });
    }
    adcSource = rawSrc as GoogleAdcSource;
    const filePath = resolveAdcFilePath(adcSource);
    try {
      secretPayload = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      throw new ProviderError('CONFIG', `无法读取 ADC 凭据文件（${adcSource}）：${(e as Error).message}`, { retryable: false });
    }
    const parsed = parseAndValidateAdcJson(secretPayload);
    if (!parsed.ok) {
      throw new ProviderError('CONFIG', parsed.message, { retryable: false });
    }
    cred = parsed.cred;
  } else if (authMode === 'service_account') {
    if (!cfg.apiKey) {
      throw new ProviderError('CONFIG', '未配置 Service Account 凭据', { retryable: false });
    }
    secretPayload = cfg.apiKey;
    const parsed = parseAndValidateServiceAccount(secretPayload);
    if (!parsed.ok) {
      throw new ProviderError('CONFIG', parsed.message, { retryable: false });
    }
    cred = parsed.cred;
  } else {
    // adc_authorized_user
    if (!cfg.apiKey) {
      throw new ProviderError('CONFIG', '未配置 Authorized User ADC 凭据', { retryable: false });
    }
    secretPayload = cfg.apiKey;
    const parsed = parseAndValidateAuthorizedUser(secretPayload);
    if (!parsed.ok) {
      throw new ProviderError('CONFIG', parsed.message, { retryable: false });
    }
    cred = parsed.cred;
  }

  const quotaProjectId =
    explicitQuota ?? (cred.type === 'authorized_user' && cred.quota_project_id ? cred.quota_project_id : null);

  const fp = crypto
    .createHash('sha256')
    .update(JSON.stringify({ authMode, secretPayload, scopes, quotaProjectId, adcSource }))
    .digest('hex');

  const redactSecrets: string[] = [secretPayload];
  if (cred.type === 'service_account') {
    redactSecrets.push(cred.private_key);
  } else {
    redactSecrets.push(cred.refresh_token, cred.client_secret);
  }

  return { authMode, cred, secretPayload, scopes, quotaProjectId, adcSource, fp, redactSecrets };
}

function buildJwtAssertion(cred: ServiceAccountCredential, scopes: string[]): string {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header: Record<string, string> = {
    alg: 'RS256',
    typ: 'JWT',
    ...(cred.private_key_id ? { kid: cred.private_key_id } : {}),
  };
  const payload = {
    iss: cred.client_email,
    scope: scopes.join(' '),
    aud: GOOGLE_OAUTH_TOKEN_URL,
    iat,
    exp,
  };
  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), cred.private_key);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function makeAbortError(): Error {
  const err = new Error('用户中断');
  err.name = 'AbortError';
  return err;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function verifyFreshFingerprint(cfg: ProviderConfig, expectedFp: string): boolean {
  try {
    const row = getProvider(cfg.id);
    if (!row) return true;
    const freshCfg = providerConfig(cfg.id);
    const freshMat = loadCredentialMaterial(freshCfg);
    return freshMat.fp === expectedFp;
  } catch (e) {
    if (e instanceof VaultLockedError) throw e;
    return false;
  }
}

async function exchangeToken(
  cfg: ProviderConfig,
  mat: ResolvedCredentialMaterial,
  startGen: number,
  inFlightController: AbortController,
): Promise<string> {
  const formBody = new URLSearchParams();
  if (mat.cred.type === 'service_account') {
    const assertion = buildJwtAssertion(mat.cred, mat.scopes);
    formBody.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    formBody.set('assertion', assertion);
  } else {
    formBody.set('grant_type', 'refresh_token');
    formBody.set('client_id', mat.cred.client_id);
    formBody.set('client_secret', mat.cred.client_secret);
    formBody.set('refresh_token', mat.cred.refresh_token);
  }

  const redactSecrets = [...mat.redactSecrets];
  const tokenUrl = resolveOAuthTokenUrl();

  let res: Awaited<ReturnType<typeof outboundJson<GoogleTokenResponse>>>;
  try {
    res = await outboundJson<GoogleTokenResponse>(
      tokenUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formBody.toString(),
        signal: inFlightController.signal,
      },
      {
        purpose: 'oauth_token',
        providerId: cfg.id,
        providerKind: 'gemini',
        timeoutMs: 15_000,
        redactSecrets,
      },
    );
  } catch (e) {
    if (keyring.locked) throw new VaultLockedError();
    if (e instanceof OutboundError) {
      if (e.code === 'ABORTED') throw makeAbortError();
      const mappedCode = e.code === 'NETWORK_ERROR' ? 'NETWORK' : e.code;
      throw new ProviderError(mappedCode, `OAuth2 换票网络失败：${e.message}`, { retryable: e.retryable });
    }
    throw new ProviderError('NETWORK', `OAuth2 换票失败：${sanitizeErrorText((e as Error).message, redactSecrets)}`);
  }

  // 换票返回后同步复验：绝不让锁库前在途换票把 token 写回缓存
  if (keyring.locked) throw new VaultLockedError();

  const accessToken = typeof res.json?.access_token === 'string' ? res.json.access_token.trim() : '';
  if (accessToken) redactSecrets.push(accessToken);

  if (!res.ok || !accessToken) {
    const rawDetail = res.json?.error_description || res.json?.error || res.text.slice(0, 400);
    const safeDetail = sanitizeErrorText(String(rawDetail || `HTTP ${res.status}`), redactSecrets);
    throw new ProviderError('BAD_KEY', `OAuth2 换票失败 (${res.status})：${safeDetail}`, {
      status: res.status,
      detail: safeDetail,
      retryable: false,
    });
  }

  if (keyring.locked) throw new VaultLockedError();
  if (cacheGeneration !== startGen) {
    throw new ProviderError('AUTH', '凭据缓存代际已变更，旧令牌已丢弃', { retryable: true });
  }
  if (!verifyFreshFingerprint(cfg, mat.fp)) {
    throw new ProviderError('AUTH', '凭据指纹已变更，旧令牌已丢弃', { retryable: true });
  }

  const expiresInSec = typeof res.json?.expires_in === 'number' && Number.isFinite(res.json.expires_in) && res.json.expires_in > 0
    ? res.json.expires_in
    : 3600;
  const expiresAt = Date.now() + expiresInSec * 1000;

  tokenCache.set(cfg.id, {
    accessToken,
    expiresAt,
    fp: mat.fp,
    gen: startGen,
  });

  return accessToken;
}

export async function getGoogleAuthContext(
  cfg: ProviderConfig,
  opts?: { signal?: AbortSignal; forceRefresh?: boolean },
): Promise<GoogleAuthContext> {
  if (keyring.locked) throw new VaultLockedError();
  if (opts?.signal?.aborted) throw makeAbortError();

  const startGen = cacheGeneration;
  const mat = loadCredentialMaterial(cfg);

  const cached = tokenCache.get(cfg.id);
  if (
    !opts?.forceRefresh &&
    !keyring.locked &&
    cached &&
    cached.fp === mat.fp &&
    cached.gen === startGen &&
    cached.expiresAt - Date.now() > REFRESH_BUFFER_MS
  ) {
    return {
      accessToken: cached.accessToken,
      quotaProjectId: mat.quotaProjectId,
      secrets: [...mat.redactSecrets, cached.accessToken],
    };
  }

  let entry = inFlightMap.get(cfg.id);
  if (!entry || opts?.forceRefresh || entry.gen !== startGen || entry.fp !== mat.fp) {
    const controller = new AbortController();
    const nextEntry: InFlightEntry = {
      promise: Promise.resolve(''),
      controller,
      fp: mat.fp,
      gen: startGen,
    };
    const promise = exchangeToken(cfg, mat, startGen, controller).finally(() => {
      if (inFlightMap.get(cfg.id) === nextEntry) {
        inFlightMap.delete(cfg.id);
      }
    });
    // 防止单飞调用方提前 abort 后底层 promise 拒绝触发未捕获拒绝
    promise.catch(() => undefined);
    nextEntry.promise = promise;
    inFlightMap.set(cfg.id, nextEntry);
    entry = nextEntry;
  }

  const accessToken = await raceWithSignal(entry.promise, opts?.signal);
  if (keyring.locked) throw new VaultLockedError();

  return {
    accessToken,
    quotaProjectId: mat.quotaProjectId,
    secrets: [...mat.redactSecrets, accessToken],
  };
}

export async function getGoogleAccessToken(
  cfg: ProviderConfig,
  opts?: { signal?: AbortSignal; forceRefresh?: boolean },
): Promise<string> {
  const ctx = await getGoogleAuthContext(cfg, opts);
  return ctx.accessToken;
}

export function invalidateGoogleTokenCache(providerId?: string): void {
  cacheGeneration += 1;
  if (providerId) {
    tokenCache.delete(providerId);
    const flight = inFlightMap.get(providerId);
    if (flight) {
      inFlightMap.delete(providerId);
      flight.controller.abort();
    }
    return;
  }
  tokenCache.clear();
  const flights = [...inFlightMap.values()];
  inFlightMap.clear();
  for (const flight of flights) {
    flight.controller.abort();
  }
}

export function getGoogleTokenCacheStats(): { size: number; inFlight: number; generation: number } {
  return {
    size: tokenCache.size,
    inFlight: inFlightMap.size,
    generation: cacheGeneration,
  };
}
