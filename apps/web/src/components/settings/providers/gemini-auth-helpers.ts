//
// Created by Zhili
// Executive Produced by June
//
// by 知鱼 · v1.15.0 从 ProvidersTab.tsx 拆出（纯函数：Google Cloud ADC / OAuth2 表单解析、预览校验、extra 组装、Vertex URL 与卡片徽章）
// 零 DOM 依赖，可供 Node+tsx 验收脚本直接 import 单测。

export type GeminiAuthMode = 'api_key' | 'service_account' | 'adc_authorized_user' | 'adc_file';
export type GeminiAdcSource = 'env' | 'gcloud_default';

export interface GeminiAuthFormState {
  authMode: GeminiAuthMode;
  adcSource: GeminiAdcSource;
  quotaProjectId: string;
  scopesText: string;
  oauthClientEmail: string;
  oauthProjectId: string;
}

export type GeminiAuthPreviewResult =
  | {
      ok: true;
      type: 'service_account' | 'authorized_user';
      clientEmail?: string;
      projectId?: string;
      quotaProjectId?: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface ProviderCardKeyBadge {
  hasBadge: boolean;
  text: string;
}

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const VALID_AUTH_MODES: readonly GeminiAuthMode[] = [
  'api_key',
  'service_account',
  'adc_authorized_user',
  'adc_file',
];

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseScopesText(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const s = part.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * 从 providers.extra_json 解析对象中安全提取 Gemini OAuth2/ADC 表单状态。
 * 未知或缺省 authMode 一律回落 'api_key'；adcSource 默认 'env'。
 */
export function parseGeminiAuthFromExtra(extra: Record<string, unknown>): GeminiAuthFormState {
  const obj = asRecord(extra);
  const rawMode = obj.authMode;
  const authMode: GeminiAuthMode =
    typeof rawMode === 'string' && (VALID_AUTH_MODES as readonly string[]).includes(rawMode)
      ? (rawMode as GeminiAuthMode)
      : 'api_key';

  const meta = asRecord(obj.oauthMeta);
  const adcSource: GeminiAdcSource = meta.adcSource === 'gcloud_default' ? 'gcloud_default' : 'env';
  const quotaProjectId = typeof meta.quotaProjectId === 'string' ? meta.quotaProjectId.trim() : '';
  const scopesText = Array.isArray(meta.scopes)
    ? meta.scopes
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(', ')
    : '';
  const oauthClientEmail = typeof meta.clientEmail === 'string' ? meta.clientEmail.trim() : '';
  const oauthProjectId = typeof meta.projectId === 'string' ? meta.projectId.trim() : '';

  return {
    authMode,
    adcSource,
    quotaProjectId,
    scopesText,
    oauthClientEmail,
    oauthProjectId,
  };
}

/**
 * 组装 Vertex AI Publisher Base URL（不增双字段，base_url 保持唯一真源）。
 */
export function buildVertexPublisherUrl(projectId: string, region: string): string {
  const project = projectId.trim();
  if (!project) return '';
  const loc = region.trim() || 'global';
  if (loc.toLowerCase() === 'global') {
    return `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google`;
  }
  return `https://${loc}-aiplatform.googleapis.com/v1/projects/${project}/locations/${loc}/publishers/google`;
}

/**
 * 前端实时解析并预检 Service Account / Authorized User ADC JSON 凭据。
 * 仅提取非敏感元信息用于预览，不输出任何私钥或 refresh_token。
 */
export function parseGeminiAuthPreview(authMode: GeminiAuthMode, rawJson: string): GeminiAuthPreviewResult {
  if (authMode !== 'service_account' && authMode !== 'adc_authorized_user') {
    return { ok: false, error: '当前认证模式不需要解析凭据 JSON' };
  }
  if (!rawJson || !rawJson.trim()) {
    return { ok: false, error: '凭据 JSON 不能为空' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: '凭据内容不是合法的 JSON 格式' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '凭据 JSON 顶层必须为对象' };
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.token_uri !== undefined && obj.token_uri !== null) {
    if (typeof obj.token_uri !== 'string') {
      return { ok: false, error: `非法 token_uri：仅允许 ${GOOGLE_OAUTH_TOKEN_URL}` };
    }
    const uri = obj.token_uri.trim();
    if (uri && uri !== GOOGLE_OAUTH_TOKEN_URL) {
      return { ok: false, error: `非法 token_uri：仅允许 ${GOOGLE_OAUTH_TOKEN_URL}` };
    }
  }

  if (authMode === 'service_account') {
    if (obj.type !== 'service_account') {
      return { ok: false, error: 'Service Account JSON 必须包含 type="service_account"' };
    }
    const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
    const privateKey = typeof obj.private_key === 'string' ? obj.private_key.trim() : '';
    if (!clientEmail || !privateKey) {
      return { ok: false, error: 'Service Account JSON 缺少必填字段 client_email 或 private_key' };
    }
    const projectId = typeof obj.project_id === 'string' && obj.project_id.trim() ? obj.project_id.trim() : undefined;
    return {
      ok: true,
      type: 'service_account',
      clientEmail,
      ...(projectId ? { projectId } : {}),
    };
  }

  if (obj.type !== 'authorized_user') {
    return { ok: false, error: 'Authorized User ADC JSON 必须包含 type="authorized_user"' };
  }
  const clientId = typeof obj.client_id === 'string' ? obj.client_id.trim() : '';
  const clientSecret = typeof obj.client_secret === 'string' ? obj.client_secret.trim() : '';
  const refreshToken = typeof obj.refresh_token === 'string' ? obj.refresh_token.trim() : '';
  if (!clientId || !clientSecret || !refreshToken) {
    return { ok: false, error: 'Authorized User ADC JSON 缺少必填字段 client_id、client_secret 或 refresh_token' };
  }
  const quotaProjectId =
    typeof obj.quota_project_id === 'string' && obj.quota_project_id.trim() ? obj.quota_project_id.trim() : undefined;
  return {
    ok: true,
    type: 'authorized_user',
    ...(quotaProjectId ? { quotaProjectId } : {}),
  };
}

/**
 * 构造提交给后端的 providers.extra 对象：
 * - 保留 baseExtra 中与认证无关的键（如 headers、residueRecover）；
 * - 非 gemini 类型清理 authMode / oauthMeta；
 * - gemini + api_key 删去旧 oauthMeta 与 authMode；
 * - OAuth2/ADC 模式写入 authMode 与非敏感 oauthMeta。
 */
export function buildGeminiProviderExtra(
  baseExtra: Record<string, unknown>,
  kind: string,
  state: GeminiAuthFormState,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...asRecord(baseExtra) };

  if (kind !== 'gemini') {
    delete next.authMode;
    delete next.oauthMeta;
    return next;
  }

  if (state.authMode === 'api_key') {
    delete next.authMode;
    delete next.oauthMeta;
    return next;
  }

  const oauthMeta: Record<string, unknown> = {};
  if (state.authMode === 'service_account') {
    oauthMeta.type = 'service_account';
    const email = state.oauthClientEmail.trim();
    const project = state.oauthProjectId.trim();
    if (email) oauthMeta.clientEmail = email;
    if (project) oauthMeta.projectId = project;
  } else if (state.authMode === 'adc_authorized_user') {
    oauthMeta.type = 'authorized_user';
  } else if (state.authMode === 'adc_file') {
    oauthMeta.adcSource = state.adcSource === 'gcloud_default' ? 'gcloud_default' : 'env';
  }

  const quotaProjectId = state.quotaProjectId.trim();
  if (quotaProjectId) {
    oauthMeta.quotaProjectId = quotaProjectId;
  }

  const scopes = parseScopesText(state.scopesText);
  if (scopes.length > 0) {
    oauthMeta.scopes = scopes;
  }

  next.authMode = state.authMode;
  next.oauthMeta = oauthMeta;
  return next;
}

/**
 * Provider 卡片凭据徽章格式化：
 * adc_file 模式 has_key=false 但 api_key_masked='ADC 文件 (env)' 时不应误显「无 key」。
 */
export function formatProviderCardKeyBadge(p: {
  has_key: boolean;
  api_key_masked: string | null;
}): ProviderCardKeyBadge {
  if (p.has_key || Boolean(p.api_key_masked)) {
    return { hasBadge: true, text: p.api_key_masked ?? '已配置' };
  }
  return { hasBadge: false, text: '无 key' };
}
