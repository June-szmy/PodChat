// API 客户端 + WS 连接
//
// Created by Zhili
// Executive Produced by June
import type {
  Bootstrap,
  Chat,
  ChatRules,
  CoreBlockItem,
  CoreLimits,
  CoreLimitsResponse,
  DailyBudgetResponse,
  DailyUsageSnapshotDto,
  ImageGenStateResponse,
  ImageGenTestResponse,
  LockState,
  Message,
  Prefs,
  StickerDto,
} from './types.ts';

/** 工具预算（v0.14.10）：三个数一起构成「实用 vs 成本」的旋钮 */
export interface ToolBudget {
  /** 单次读最多吐多少字节进上下文 */
  readBytes: number;
  /** 一个 turn 累计能读多少字节 */
  turnReadBytes: number;
  /** 一个 turn 最多几轮工具循环 */
  toolRounds: number;
}

/** R3b 出站代理：GET /api/proxy-config 的公开形状（无用户名/密码） */
export interface ProxyPublicConfig {
  mode: 'inherit' | 'direct' | 'proxy';
  url: string | null;
  noProxyMode: 'inherit' | 'clear' | 'replace';
  noProxy: string;
  hasAuth: boolean;
}

export interface ProxyConfigInput {
  mode: 'inherit' | 'direct' | 'proxy';
  url?: string;
  noProxyMode?: 'inherit' | 'clear' | 'replace';
  noProxy?: string;
  username?: string;
  password?: string;
  clearAuth?: boolean;
}

export interface ProxyConfigView {
  global: ProxyPublicConfig;
  providers: Record<string, ProxyPublicConfig>;
}

/** 共享区条目（v0.14.5） */
export interface SharedEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
  kind: string;
  /** ★ v0.15.0：`shared/agents/<dir>/**` 的发布者（「agent xxx」/「agent xxx（已删除）」） */
  publisher?: string;
  /** app = 经上传口放的；disk = 用户手工拖进 data/files/shared 的 */
  source: 'app' | 'disk';
}
export interface SharedListing {
  ok: boolean;
  dir: string;
  parent: string | null;
  entries: SharedEntry[];
  truncated: boolean;
  usage: { files: number; bytes: number };
}
export interface SharedStored {
  ok: boolean;
  path: string;
  name: string;
  size: number;
  mime: string;
  deduped: boolean;
  url: string;
}

/** 额外只读区（v0.14.6）：用户在设置里挂的本机目录，agent 走 `extra/<别名>/...` 只读访问 */
export interface ExtraRootInfo {
  alias: string;
  path: string;
  exists: boolean;
}

/** 文件审计的一条（v0.17.0，来自 `data/audit/files.jsonl`） */
export interface AuditEntryDto {
  ts: number;
  agentId: string;
  op: string;
  path: string;
  bytes?: number;
  bytesReturned?: number;
  hash?: string;
  encoding?: string;
  truncated?: boolean;
  result: 'ok' | 'error';
  error?: string;
  /** v0.17.1 grep：pattern 摘要 + 计数（不记正文） */
  pattern?: string;
  scanned?: number;
  hits?: number;
}

/** ★ v0.21.9：审计分页锚点（锁死一段字节区间），服务端发、客户端原样带回 */
export type AuditAnchorDto = { startBytes: number; endBytes: number; headHash: string };

export interface AuditQueryResult {
  ok: boolean;
  entries: AuditEntryDto[];
  scanned: number;
  window: { from: number | null; to: number | null; bytes: number; fileBytes: number; truncated: boolean };
  /** ★ 筛的起点早于「只读尾部 4MB」的窗口 = 结果一定不全，界面必须显示 */
  sinceOutOfRange: boolean;
  message?: string;
  /** ★ v0.21.9：真分页（服务端唯一口径，前端不自己算边界） */
  total: number;
  offset: number;
  page: number;
  pageCount: number;
  hasPrev: boolean;
  hasNext: boolean;
  anchor: { startBytes: number; endBytes: number; headHash: string } | null;
  /** 文件被轮转/截断：本次已从第 1 页重来 */
  stale: boolean;
}

/** 文件预览（v0.18.0） */
export interface FilePreviewResult {
  ok: boolean;
  path: string;
  name: string;
  kind: 'text' | 'pdf' | 'image' | 'binary';
  mime: string;
  bytes: number;
  text?: string;
  encoding?: string;
  truncated?: boolean;
  pages?: number;
  totalPages?: number;
  downloadUrl: string;
  note?: string;
}

/** 工作区抽屉（v0.18.1） */
export interface FileTreeEntry {
  name: string;
  kind: 'file' | 'dir';
  size: number;
  mtime: number;
}
export interface FileTreeResult {
  ok: boolean;
  root: 'self' | 'shared' | 'extra';
  agentId?: string;
  dir: string;
  entries: FileTreeEntry[];
  total: number;
  truncated: boolean;
  usage?: { bytes: number; files: number };
  quota?: { bytes: number; files: number };
}

/** 视频理解（v1.21.0）：4 档配置 / 预检 / 缓存 / 远端 Files API 统计 */
export type VideoMode = 'off' | 'vlm' | 'self' | 'both';
export type VideoVlmStrategy = 'auto' | 'native' | 'frames';
export type VideoDelivery = 'native' | 'keyframes' | 'none';
export type VideoFallback =
  | 'native_to_keyframes'
  | 'no_video_vlm'
  | 'no_video_off'
  | 'vlm_unavailable'
  | 'vlm_failed';

export interface VideoConfigDto {
  mode: VideoMode;
  provider_id: string | null;
  model_id: string | null;
  vlmStrategy: VideoVlmStrategy;
  maxUploadBytes: number;
  inlineMaxBytes: number;
  inlineVideosPerTurn: number;
  windowTurns: number;
  keyframeCount: number;
  keyframeMaxBytes: number;
  maxPerTurn: number;
  timeoutMs: number;
  maxTokens: number;
  prompt: string;
  cacheLimit: number;
}

export interface VideoLimitsDto {
  maxUploadBytesMin: number;
  maxUploadBytesMax: number;
  inlineMaxBytesMin: number;
  inlineMaxBytesMax: number;
  inlineVideosPerTurnMin: number;
  inlineVideosPerTurnMax: number;
  windowTurnsAllowed: readonly number[];
  keyframeCountMin: number;
  keyframeCountMax: number;
  keyframeMaxBytesMin: number;
  keyframeMaxBytesMax: number;
  maxPerTurnMin: number;
  maxPerTurnMax: number;
  timeoutMsMin: number;
  timeoutMsMax: number;
  maxTokensMin: number;
  maxTokensMax: number;
  cacheLimitMin: number;
  cacheLimitMax: number;
}

export interface VideoCacheStatsDto {
  entries: number;
  hits: number;
  cost: number;
}

export interface VideoProviderFilesStatsDto {
  total: number;
  active: number;
  expired: number;
}

export interface VideoStatusResponse {
  config: VideoConfigDto;
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
  cache: VideoCacheStatsDto;
  providerFiles: VideoProviderFilesStatsDto;
  defaultPrompt: string;
  limits: VideoLimitsDto;
  modes: VideoMode[];
  strategies: VideoVlmStrategy[];
}

export interface VideoSaveResponse extends VideoStatusResponse {
  ok: boolean;
}

export interface VideoPrecheckAgentDto {
  id: string;
  name: string;
  provider_id: string | null;
  model_id: string | null;
  modelSupportsVideo: boolean;
  adapterSupportsVideo: boolean;
  modelSupportsVision: boolean;
  adapterSupportsImage: boolean;
  effective: VideoMode;
  delivery: VideoDelivery;
  fallback: VideoFallback | null;
  willFallback: boolean;
}

export interface VideoPrecheckResponse {
  mode: VideoMode;
  nativeInSelf: boolean;
  vlmReady: boolean;
  vaultLocked: boolean;
  agents: VideoPrecheckAgentDto[];
}

export interface VideoCacheClearResponse {
  ok: boolean;
  cleared: number;
  cache: VideoCacheStatsDto;
}

export interface VideoFilesPruneResponse {
  ok: boolean;
  pruned: number;
  remoteDeleted: number;
  remoteFailed: number;
  providerFiles: VideoProviderFilesStatsDto;
}

/** 已知原生视频模型提示判定（对齐服务端 core/modeltier.ts，仅作 UI 提示，不覆写用户勾选） */
export function isKnownVideoModel(providerKind: string, modelId: string): boolean {
  if (String(providerKind ?? '').trim().toLowerCase() !== 'gemini') return false;
  const normalized = String(modelId ?? '').trim().replace(/^models\//i, '').toLowerCase();
  if (!normalized) return false;
  if (/(?:^|[-_/])(imagen|embedding|tts|veo)(?:[-_/.]|$)/i.test(normalized)) return false;
  return /^gemini-(?:1\.5|2\.|3\.|4\.)/i.test(normalized);
}

/**
 * 局域网模式下的令牌（DESIGN §11.3 / §25）。
 *
 * ★ 为什么不写死在这里、而是由 lib/lan.ts 管：
 *   令牌要从 URL 片段里取一次、存进 localStorage、再换成 cookie（`<img src>` 带不上自定义头）。
 *   这里只负责「每个请求顺手带上」这一半，免得两处各存一份、漂了没人发现。
 */
let lanToken = '';
export function setLanToken(t: string): void {
  lanToken = t;
}

/**
 * 所有请求的入口。
 *
 * ★ 2026-11-20 修的真 bug：以前这里无条件带 `Content-Type: application/json`。
 *   Fastify 看到这个头就要求 body 是合法 JSON —— 而 DELETE 请求**本来就没有 body**，
 *   于是每一个 DELETE 都被挡在门口：
 *     `400 FST_ERR_CTP_EMPTY_JSON_BODY: Body cannot be empty when content-type is set to 'application/json'`
 *
 *   受影响的是「遗忘一条记忆」这个按钮（`DELETE /api/memories/:id`）：
 *   请求根本没到路由，而调用方 `.catch(() => undefined)` 把错误吞了 ——
 *   用户点一下、看起来没反应、记忆还在。又一处「验收全绿但功能是坏的」。
 *
 *   修法：有 body 才带这个头。顺带把「吞错」那条也改了（见 MemoryDrawer）。
 */
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init.body !== null;
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const err = new Error((body as { message?: string; error?: string })?.message ?? (body as { error?: string })?.error ?? `HTTP ${res.status}`) as Error & {
      status?: number;
      body?: unknown;
    };
    err.status = res.status;
    err.body = body;
    // ★ 401 单独标出来：App 看到它要弹「输入访问令牌」，而不是普通红色错误条
    if (res.status === 401) (err as Error & { lanAuth?: boolean }).lanAuth = true;
    throw err;
  }
  return body as T;
}

export interface DeleteChatResult {
  ok: boolean;
  id?: string;
  deleted?: { messages: number; sessions: number; groupMemories: number };
}

export const api = {
  bootstrap: () => req<Bootstrap>('/api/bootstrap'),
  health: () => req<{ ok: boolean; version: string; uptimeMs: number }>('/api/health'),

  unlock: (passphrase: string) => req<{ ok: boolean }>('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase }) }),
  lock: () => req<{ ok: boolean }>('/api/lock', { method: 'POST', body: '{}' }),
  changePassphrase: (oldPassphrase: string, newPassphrase: string) =>
    req<{ ok: boolean; rewrapped: number }>('/api/passphrase', { method: 'POST', body: JSON.stringify({ oldPassphrase, newPassphrase }) }),
  lockState: () => req<LockState>('/api/lock-state'),

  /** ★ v0.20 外部 agent 通道；★ v1.5 加结构口开关 / 读窗口 / 每日建群数；★ v1.16.1 加发图开关与配额 */
  externalSettings: () =>
    req<{
      enabled: boolean;
      mentionPassthrough: boolean;
      cooldownSec: number;
      quotaPer5min: number;
      maxPerChat: number;
      structureActions: boolean;
      readWindow: number;
      chatCreatePerDay: number;
      exposePaths: boolean;
      imageEnabled: boolean;
      imagePerDay: number;
      imageMbPerDay: number;
      msgPerDay: number;
      allowExtToExtWake: boolean;
    }>('/api/external/settings'),
  setExternalSettings: (
    patch: Partial<{
      enabled: boolean;
      mentionPassthrough: boolean;
      cooldownSec: number;
      quotaPer5min: number;
      maxPerChat: number;
      structureActions: boolean;
      readWindow: number;
      chatCreatePerDay: number;
      exposePaths: boolean;
      imageEnabled: boolean;
      imagePerDay: number;
      imageMbPerDay: number;
      msgPerDay: number;
      allowExtToExtWake: boolean;
    }>,
  ) =>
    req<{
      ok: boolean;
      enabled: boolean;
      mentionPassthrough: boolean;
      cooldownSec: number;
      quotaPer5min: number;
      maxPerChat: number;
      structureActions: boolean;
      readWindow: number;
      chatCreatePerDay: number;
      exposePaths: boolean;
      imageEnabled: boolean;
      imagePerDay: number;
      imageMbPerDay: number;
      msgPerDay: number;
      allowExtToExtWake: boolean;
    }>('/api/external/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  externalKeys: () =>
    req<{
      keys: {
        id: string;
        agentId: string;
        name: string | null;
        prefix: string;
        createdAt: number;
        lastUsedAt: number | null;
        revokedAt: number | null;
        revokedReason: string | null;
      }[];
    }>('/api/external/keys'),
  createExternalKey: (agentId: string, name?: string, force?: boolean) =>
    req<{ key: { id: string; agentId: string; name: string | null; prefix: string; createdAt: number }; secret: string }>(
      '/api/external/keys',
      // ★ v1.5.1：force 只在「这个 agent 已有活钥匙、用户点了仍要新建」时传
      { method: 'POST', body: JSON.stringify(force ? { agentId, name, force: true } : { agentId, name }) },
    ),
  revokeExternalKey: (id: string) => req<{ ok: boolean }>(`/api/external/keys/${id}`, { method: 'DELETE' }),
  /** ★ v0.14.7 全局运行时限：目前只有「单 turn 回复超时」（0 = 不设） */
  limits: () =>
    req<{
      turnTimeoutMs: number;
      defaultTurnTimeoutMs: number;
      maxTurnTimeoutMs: number;
      budget: ToolBudget;
      budgetDefaults: ToolBudget;
      budgetFrugal: ToolBudget;
      /** 截断补偿轮数 = ceil(工具轮数 / 2)，只加一次 */
      truncationBonus: number;
      /**
       * ★ v0.21.8：**运行时天花板**（真跑多少），和 `budgetRanges.toolRounds.max`（能填多少）是两个数。
       *   合并成一个的话，「填 64 却只跑 64」和「填 8 截断补偿到 12」都说不清。
       */
      toolRoundCeiling: number;
      /** ★ v1.5：后台调用（门控 / 摘要 / 反思）要不要带 temperature */
      backgroundTemperature: boolean;
    }>('/api/limits'),
  setTurnTimeout: (turnTimeoutMs: number | null) =>
    req<{ ok: boolean; turnTimeoutMs: number; maxTurnTimeoutMs: number }>('/api/limits', {
      method: 'PUT',
      body: JSON.stringify({ turnTimeoutMs }),
    }),
  /** ★ v1.5：后台调用不带 temperature（有些上游模型不收这个字段，传了直接 400） */
  setBackgroundTemperature: (backgroundTemperature: boolean) =>
    req<{ ok: boolean; backgroundTemperature: boolean }>('/api/limits', {
      method: 'PUT',
      body: JSON.stringify({ backgroundTemperature }),
    }),

  /** ★ v0.14.10 工具预算（单次读 / 每 turn 读 / 工具轮数） */
  setBudget: (budget: Partial<ToolBudget>) =>
    req<{ ok: boolean; budget: ToolBudget }>('/api/limits', { method: 'PUT', body: JSON.stringify({ budget }) }),
  applyBudgetPreset: (preset: 'frugal' | 'default') =>
    req<{ ok: boolean; budget: ToolBudget }>('/api/limits', { method: 'PUT', body: JSON.stringify({ preset }) }),

  /** ★ v1.20.2 人设与 L3 核心记忆字数上限 */
  coreLimits: () => req<CoreLimitsResponse>('/api/memory/core-limits'),
  setCoreLimits: (patch: { persona?: number; relation?: number; rules?: number; reset?: boolean; expectedVersion?: number }) =>
    req<{ ok: boolean; limits: CoreLimits; version: number }>('/api/memory/core-limits', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  /** ★ v0.14.9 空闲自动锁：5 / 10 / 30 / 60 分钟，0 = 从不上锁 */
  autolock: () =>
    req<{ minutes: number; options: number[]; defaultMinutes: number }>('/api/autolock'),
  setAutolock: (minutes: number) =>
    req<{ ok: boolean; minutes: number; options: number[] }>('/api/autolock', {
      method: 'PUT',
      body: JSON.stringify({ minutes }),
    }),

  /** archived=true 只取归档的（左栏「归档文件夹」用）；默认只取在用的 */
  chats: (archived = false) => req<Chat[]>(`/api/chats${archived ? '?archived=1' : ''}`),
  /**
   * 左栏会话顺序（v0.21.11）。
   * ★ 传 `expectedRev` 时服务端做 CAS，不一致回 409（另一个标签页刚拖过）——
   *   409 不是「拖失败」，是「你手里的顺序过期了」，调用方要重拉再拖。
   */
  /**
   * ★★ v0.21.12：拖动排序已下线（改成「置顶 + 按活跃排」）。
   *   这两个方法**保留不删**，只标 deprecated —— 前端 store 里已经不用了，
   *   留着是为了「老代码引用报错时能一眼看到这里写着下线」，比删掉再炸 404 好查。
   *   服务端对应路由恒返 410 + `{ deprecated: true }`。
   *   @deprecated v0.21.12 起无效
   */
  setChatOrder: (ids: string[], expectedRev?: number) =>
    req<{ ok: boolean; rev: number; order: string[] }>('/api/chats/order', {
      method: 'PUT',
      body: JSON.stringify({ ids, expectedRev }),
    }),
  /** @deprecated v0.21.12 起无效（服务端返 410） */
  resetChatOrder: () => req<{ ok: boolean; rev: number }>('/api/chats/order', { method: 'DELETE' }),

  updateChat: (id: string, body: unknown) => req<Chat>(`/api/chats/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  /** ★ 2026-12-01：全局群规则（群聊 rules_mode='inherit' 时读它） */
  globalRules: () => req<{ rules: ChatRules }>('/api/rules/global'),
  saveGlobalRules: (rules: Partial<ChatRules>) =>
    req<{ rules: ChatRules }>('/api/rules/global', { method: 'PUT', body: JSON.stringify({ rules }) }),
  /** 群聊 / DM 自定义头像：前端 Canvas 预缩的缩略图走 `?thumb=`（v0.11） */
  uploadChatAvatar: async (chatId: string, original: Blob, thumb?: Blob) => {
    let thumbHash = '';
    if (thumb) {
      const t = await api.upload(thumb, 'chat-thumb.webp');
      thumbHash = t.blob;
    }
    const res = await fetch(`/api/chats/${chatId}/avatar${thumbHash ? `?thumb=${thumbHash}` : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': original.type || 'application/octet-stream', ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}) },
      body: original,
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 200));
    return (await res.json()) as { ok: boolean; avatar_blob: string; avatar_thumb_blob: string };
  },

  // ★ v0.12 刹车总开关
  setSafeMode: (chatId: string, body: { on: boolean; minutes?: number; reason?: string }) =>
    req<{ ok: boolean; safe_mode: boolean; until: number | null; remainingMs: number | null; rules: ChatRules }>(
      `/api/chats/${chatId}/safe-mode`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  providerModels: (id: string, refresh = false) =>
    req<{ models: string[]; cached?: boolean; at?: number; stale?: boolean; note?: string; unbounded?: boolean }>(
      `/api/providers/${id}/models${refresh ? '?refresh=1' : ''}`,
    ),
  knownModels: () => req<{ models: string[]; byProvider: Record<string, { models: string[]; at: number }> }>('/api/models/known'),

  // ★ v0.19 模型档位：省电档（每 agent）+ 用途档（全局后台）
  modelTiers: () =>
    req<{
      alt_models: Record<string, { provider_id: string; model_id: string; reasoning?: string; custom?: boolean }>;
      utility_model: { provider_id: string; model_id: string } | null;
      agents: {
        id: string;
        name: string;
        provider_id: string | null;
        model_id: string | null;
        alt: { provider_id: string; model_id: string; reasoning?: string } | null;
        models: string[];
      }[];
    }>('/api/model-tiers'),
  setModelTiers: (body: {
    alt_models?: Record<string, { provider_id: string; model_id: string; reasoning?: string; custom?: boolean } | null>;
    utility_model?: { provider_id: string; model_id: string } | null;
  }) =>
    req<{ ok: boolean; warnings: { agentId?: string; code: string; message: string }[] }>('/api/model-tiers', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  // ★ v0.13 表情库
  stickers: () =>
    req<{
      stickers: StickerDto[];
  limits: { labelBytes: number; aliases: number; /** ★ v1.2：LIST_LIMIT 已删，恒为 null；留字段是防老前端崩 */ listLimit: number | null };
      layout: { rev: number; groups: { id: string; name: string; ids: string[] }[] };
    }>('/api/stickers'),
  createSticker: (body: { blob: string; thumb?: string | null; label: string; aliases?: string[]; scope?: 'global' | 'agent'; ownerId?: string; groupId?: string }) =>
    req<{ ok: boolean; sticker: StickerDto; warnings?: string[] }>('/api/stickers', { method: 'POST', body: JSON.stringify(body) }),
  updateSticker: (id: string, body: { label?: string; aliases?: string[]; thumb?: string | null }) =>
    req<{ ok: boolean; sticker: StickerDto; warnings?: string[] }>(`/api/stickers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  /** ★ v0.23.0：分组 + 顺序（整文档覆盖 + rev 乐观并发，409 时把最新布局带回来） */
  saveStickerLayout: (body: { rev: number; groups: { id: string; name: string; ids: string[] }[] }) =>
    req<{ ok: boolean; layout?: { rev: number; groups: { id: string; name: string; ids: string[] }[] }; error?: string }>('/api/stickers/layout', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  /** ★ v0.22.2：让常驻位按现在的 uses 重算一次（window 是冻结的，不会每次发言都变） */
  recalcStickers: () => req<{ ok: boolean; version: number }>('/api/stickers/recalc', { method: 'POST' }),
  /** ★ v0.22.1：手动排序（整表覆盖，服务端会把没提到的补到尾巴） */
  reorderStickers: (ids: string[]) =>
    req<{ ok: boolean; ids: string[] }>('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  deleteSticker: (id: string) => req<{ ok: boolean }>(`/api/stickers/${id}`, { method: 'DELETE' }),
  useSticker: (id: string) => req<{ ok: boolean }>(`/api/stickers/${id}/use`, { method: 'POST' }),
  suggestStickerLabel: (blob: string) =>
    req<{ ok: boolean; label: string; raw: string; truncated: boolean; bytes: number }>('/api/stickers/suggest', {
      method: 'POST',
      body: JSON.stringify({ blob }),
    }),

  // 用户资料卡（v0.11）
  userProfile: () => req<{ profile: { name: string; avatarBlob: string | null; avatarThumbBlob: string | null; bio: string }; limits: { nameBytes: number; bioBytes: number } }>('/api/user-profile'),
  saveUserProfile: (body: Partial<{ name: string; bio: string; avatarBlob: string | null; avatarThumbBlob: string | null }>) =>
    req<{ ok: boolean; profile: { name: string; avatarBlob: string | null; avatarThumbBlob: string | null; bio: string } }>('/api/user-profile', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  // 界面偏好（服务端存，跨浏览器一致）
  prefs: () => req<Prefs>('/api/prefs'),
  savePrefs: (patch: Partial<Prefs>) => req<{ ok: boolean; prefs: Prefs }>('/api/prefs', { method: 'PUT', body: JSON.stringify(patch) }),

  /** 在跑服务那台电脑上打开 agent 工作区（远程调用会被 403） */
  openAgentWorkspace: (agentId: string) =>
    req<{ ok: boolean; path?: string }>(`/api/agents/${agentId}/open-workspace`, { method: 'POST', body: '{}' }),

  uploadUserAvatar: async (original: Blob, thumb?: Blob) => {
    let thumbHash = '';
    if (thumb) {
      const t = await api.upload(thumb, 'user-thumb.webp');
      thumbHash = t.blob;
    }
    const res = await fetch(`/api/user-profile/avatar${thumbHash ? `?thumb=${thumbHash}` : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': original.type || 'application/octet-stream', ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}) },
      body: original,
    });
    if (!res.ok) throw new Error((await res.text()).slice(0, 200));
    return (await res.json()) as { ok: boolean; avatar_blob: string; avatar_thumb_blob: string };
  },

  /** 某 chat 的时间线：支持按 session / before / limit / read=0 查询 */
  messages: (chatId: string, opts: { before?: number; limit?: number; session?: string; read?: 0 } = {}) => {
    const qs = new URLSearchParams();
    if (opts.before) qs.set('before', String(opts.before));
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.session) qs.set('session', opts.session);
    if (opts.read === 0) qs.set('read', '0');
    return req<{ messages: Message[]; hasMore: boolean; readSnapshotSeq?: number }>(`/api/chats/${chatId}/messages?${qs}`);
  },
  /**
   * 发一条消息。
   * ★ v0.21.16：`opts.sessionId` = 写进指定会话段（不传就是最新 active 段）。
   *   回执带 `sessionId`（真的落进了哪段）和 `budget`（本轮预算闸结论）。
   */
  send: (
    chatId: string,
    text: string,
    opts: { replyTo?: string; attachments?: unknown[]; tempPolicy?: unknown; stickerId?: string; sessionId?: string } = {},
  ) =>
    req<{
      userMessage: Message;
      roundToken: string;
      speakers: string[];
      reason: string;
      /** ★ v0.21.16 */
      sessionId?: string;
      budget?: { downgrade: boolean; reason: string; used: number; limit: number };
    }>(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, ...opts }),
    }),
  /**
   * 预览本轮会叫到谁。
   * ★ v0.21.16：第 3 参是 `sessionId`（和发送用同一段，预算才同口径）。
   *   `sessionError` 非空 = 目标段不可用，**前端必须画出来**，别显示成「没人会回」。
   */
  previewRound: (chatId: string, text: string, tempPolicy?: unknown, sessionId?: string) =>
    req<{
      speakers: { id: string; name: string }[];
      reason: string;
      estCalls: number;
      /** ★ v0.10.1：含接龙/门控/工具回灌的**上界**（老字段 estCalls 只是首轮人数） */
      estCallsUpper?: number;
      estSubRounds?: number;
      perSpeakerCalls?: number;
      invalidMentions?: { token: string; reason: 'not_member' | 'disabled' }[];
      mentionAll?: boolean;
      truncated?: { id: string; name: string }[];
      /** ★ v0.12：刹车开着时 true —— 这时 speakers 恒空、estCalls 恒 0 */
      safe_mode?: boolean;
      /** ★ v0.21.16：这次预览是按哪一段算的 */
      sessionId?: string | null;
      budget?: { downgrade: boolean; reason: string; used: number; limit: number } | null;
      sessionError?: 'session_not_found' | 'session_archived';
    }>(`/api/chats/${chatId}/preview-round`, {
      method: 'POST',
      body: JSON.stringify({ text, tempPolicy, ...(sessionId ? { sessionId } : {}) }),
    }),
  retry: (msgId: string) => req<{ ok: boolean; newMsgId?: string }>(`/api/messages/${msgId}/retry`, { method: 'POST' }),
  /**
   * ★ v0.21.5：续写（接在断点上往下写，不是从头重跑）。
   *   回执带 `est_tokens` —— 按钮上标的那个「约再花多少」服务端也算了一份，两边要对得上。
   */
  continueMessage: (msgId: string) =>
    req<{ ok: boolean; newMsgId?: string; est_tokens?: number }>(`/api/messages/${msgId}/continue`, { method: 'POST' }),
  stop: (msgId: string) => req<{ ok: boolean }>(`/api/messages/${msgId}/stop`, { method: 'POST' }),
  /**
   * ★ v0.21.4：撤回的返回值要带 `deleted` —— 前端靠它把这条就地改成「（已撤回）」。
   *   以前签名是 `{ok}`，前端也从来没看返回值，所以「点了没反应」。
   */
  recall: (msgId: string) => req<{ ok: boolean; id?: string; deleted?: number }>(`/api/messages/${msgId}/recall`, { method: 'POST' }),
  unread: () => req<{ chats: { chatId: string; count: number }[] }>('/api/unread'),
  /**
   * ★★ v0.21.12：左栏布局（两模式二选一）。
   *   服务端存 `settings['ui.chat_layout']`，跟着人走（换设备打开也是同一个模式）。
   */
  chatLayout: () => req<{ layout: 'flat' | 'grouped'; default: 'flat' | 'grouped' }>('/api/chat-layout'),
  setChatLayout: (layout: 'flat' | 'grouped') =>
    req<{ ok: boolean; layout: 'flat' | 'grouped' }>('/api/chat-layout', { method: 'PUT', body: JSON.stringify({ layout }) }),

  /**
   * ★★ v0.21.12：反思**全局开关**（六月拍板：全局，不按群）。
   *   `PUT` 的语义是「只在关→开这一跳锚定基线」，所以重复开是幂等的。
   */
  reflectEnabled: () => req<{ enabled: boolean; raw: '1' | '0' }>('/api/reflect-enabled'),
  setReflectEnabled: (enabled: boolean) => req<{ ok: boolean; enabled: boolean; anchored: number }>('/api/reflect-enabled', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  /** 某个会话的反思状态（面板数据源；服务端走 reflectStateOf，不裸查库） */
  reflectState: (chatId: string) =>
    req<{
      chat_id: string;
      reflected_upto_seq: number;
      turns_since: number;
      tokens_since: number;
      importance_since: number;
      last_reflect_at: number | null;
      daily_budget_used: number;
      daily_budget_day: string | null;
      enabled: boolean;
      should: { yes: boolean; reason: string };
    }>(`/api/chats/${chatId}/reflect-state`),

  setChatFlags: (chatId: string, flags: { pinned?: boolean; muted?: boolean }) =>
    req<{ ok: boolean; flags: { pinned?: boolean; muted?: boolean } }>(`/api/chats/${chatId}/flags`, { method: 'PUT', body: JSON.stringify(flags) }),

  /**
   * 标为已读（v0.21.13 左栏菜单用；v1.22.5 升级为全链路唯一写入口）。
   * ★ 自动标已读 100% 显式传 `{ seq }`；无参仅保留给手动右键「标为已读」。
   */
  markRead: (chatId: string, opts?: { seq?: number }) =>
    req<{ ok: boolean; lastReadSeq: number; unread?: number }>(`/api/chats/${chatId}/read`, {
      method: 'POST',
      ...(opts?.seq !== undefined ? { body: JSON.stringify({ seq: opts.seq }) } : {}),
    }),

  agents: () => req<Bootstrap['agents']>('/api/agents'),
  createAgent: (body: unknown) => req<Bootstrap['agents'][number]>('/api/agents', { method: 'POST', body: JSON.stringify(body) }),
  updateAgent: (id: string, body: unknown) => req<Bootstrap['agents'][number]>(`/api/agents/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  providers: () => req<Bootstrap['providers']>('/api/providers'),
  createProvider: (body: { label: string; kind: string; base_url: string; api_key?: string; extra?: unknown }) =>
    req<Bootstrap['providers'][number]>('/api/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateProvider: (id: string, body: unknown) =>
    req<Bootstrap['providers'][number]>(`/api/providers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteProvider: (id: string) => req<{ ok: boolean }>(`/api/providers/${id}`, { method: 'DELETE' }),
  testProvider: (id: string) => req<{ ok: boolean; detail: string; models?: string[] }>(`/api/providers/${id}/test`, { method: 'POST', body: '{}' }),
  getProxyConfig: () => req<ProxyConfigView>('/api/proxy-config'),
  putProxyConfig: (input: ProxyConfigInput) =>
    req<{ ok: boolean; global: ProxyPublicConfig }>('/api/proxy-config', { method: 'PUT', body: JSON.stringify(input) }),
  putProviderProxy: (id: string, input: ProxyConfigInput) =>
    req<{ ok: boolean; providerId: string; config: ProxyPublicConfig }>(`/api/providers/${id}/proxy`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  // ★ v0.11.2：模型列表改到上面统一声明了（带缓存字段），这里不再重复
  ollamaStatus: () => req<{ ok: boolean; detail: string; models?: string[]; baseUrl: string }>('/api/ollama/status'),

  createChat: (body: { kind: 'dm' | 'group'; title?: string; members: string[] }) =>
    req<{ id: string }>('/api/chats', { method: 'POST', body: JSON.stringify(body) }),
  deleteChat: (id: string, opts?: { archivedOnly?: boolean }) =>
    req<DeleteChatResult>(
      `/api/chats/${encodeURIComponent(id)}${opts?.archivedOnly ? '?archivedOnly=1' : ''}`,
      { method: 'DELETE' },
    ),
  addMember: (chatId: string, memberId: string) =>
    req<{ ok: boolean; members: string[] }>(`/api/chats/${chatId}/members`, { method: 'POST', body: JSON.stringify({ memberId }) }),
  removeMember: (chatId: string, memberId: string) =>
    req<{ ok: boolean; members: string[] }>(`/api/chats/${chatId}/members/${memberId}`, { method: 'DELETE' }),
  deleteAgent: (id: string) => req<{ ok: boolean }>(`/api/agents/${id}`, { method: 'DELETE' }),

  backup: () => req<{ ok: boolean; file: string }>('/api/backup', { method: 'POST', body: '{}' }),
  exportSession: (sessionId: string, format: 'md' | 'jsonl' | 'html') => `/api/sessions/${sessionId}/export?format=${format}`,

  stats: () =>
    req<{ perChat: { chat_id: string; messages: number; agent_messages: number }[]; usage: { n: number; tin: number; tout: number; ms: number } }>(
      '/api/stats',
    ),

  // 成本（DESIGN §14 P3）：一次拿全，面板不用打五个请求
  cost: (days = 30) =>
    req<{
      totalCost: number;
      totalTokensIn: number;
      totalTokensOut: number;
      calls: number;
      unpricedCalls: number;
      days: number;
      pricedModels: number;
      byKind: { kind: string; cost: number; tin: number; tout: number; calls: number }[];
      byPurpose: { purpose: string; cost: number; tin: number; tout: number; calls: number }[];
      byDay: { day: string; cost: number; tin: number; tout: number; calls: number }[];
      byModel: {
        providerId: string | null;
        modelId: string;
        cost: number;
        tin: number;
        tout: number;
        calls: number;
        priced: boolean;
        unpricedCalls: number;
        /** v0.9：带单价快照的条数（= 能解释「为什么是这个数」的那些） */
        stampedCalls?: number;
        /** v0.9：当前价目（现值，不是历史） */
        currentPrice?: { in: number; out: number; cached: number | null; cacheWrite: number | null } | null;
      }[];
      byChat: { chatId: string | null; cost: number; tin: number; tout: number; calls: number }[];
      /** ★ v0.20：按触发方（'user' / 'external:<agentId>' / '（未标记）' 旧账） */
      byTrigger?: { trigger: string; cost: number; tin: number; tout: number; calls: number }[];
      /** ★ v0.21.9：汇率（1 美元 = ? 元）；`cnyPerUsd <= 0` = 未设 */
      fx: { cnyPerUsd: number };
      /** ★ v0.21.9：人工补充明细（原值只在这里出现，汇总一律按当前汇率） */
      manual: { id: string; at: number; cost: number; entryAmount: number | null; entryCurrency: string | null; note: string | null }[];
      manualCount: number;
      manualCost: number;
      prices: {
        providerId: string | null;
        modelId: string;
        priceIn: number | null;
        priceOut: number | null;
        priceCached: number | null;
        priceCacheWrite: number | null;
        /** ★ v0.21.9：录入币种（NULL = 老数据，按元） */
        priceCurrency: string | null;
        /** ★ v1.6：分档价（空 = 只有一个基础价） */
        tiers?: { minTokensIn: number; priceIn: number; priceOut: number | null; priceCached: number | null; priceCacheWrite: number | null }[];
      }[];
    }>(`/api/cost?days=${days}`),
  prices: () =>
    req<{
      prices: {
        provider_id: string | null;
        model_id: string;
        display_name?: string | null;
        context_window?: number | null;
        supports_tools?: number | null;
        supports_vision?: number | null;
        supports_video?: boolean | number | null;
        price_in: number | null;
        price_out: number | null;
        price_cached: number | null;
        price_cache_write: number | null;
      }[];
    }>('/api/prices'),
  setPrice: (body: {
    provider_id: string;
    model_id: string;
    price_in?: number | null;
    price_out?: number | null;
    price_cached?: number | null;
    price_cache_write?: number | null;
    display_name?: string | null;
    context_window?: number | null;
    max_output?: number | null;
    /** ★ v0.21：模型能力三态；传 null = 未知，不传 = 不动 */
    supports_tools?: boolean | null;
    supports_vision?: boolean | null;
    supports_video?: boolean | number | null;
    /** ★ v0.21.9：这个单价录入时用的币种（不传 = 不动） */
    price_currency?: string | null;
    /**
     * ★ v1.6：分档价。不传 = 不动；`[]` = 清空；数组 = 整组替换。
     *   值域由服务端校验（重复阈值 / 负价 → 400 TIERS_INVALID）。
     */
    tiers?: { minTokensIn: number; priceIn: number; priceOut?: number | null; priceCached?: number | null; priceCacheWrite?: number | null }[];
  }) => req<{ ok: boolean }>('/api/prices', { method: 'PUT', body: JSON.stringify(body) }),
  deletePrice: (providerId: string, modelId: string) =>
    req<{ ok: boolean }>(`/api/prices/${providerId}/${encodeURIComponent(modelId)}`, { method: 'DELETE' }),
  /** ★ 清空成本账本（只删 cost_ledger，不动消息上的 usage / 会话累计 / 价目 / 识图缓存） */
  resetCost: () => req<{ ok: boolean; removed: number; keptManual: number }>('/api/cost/reset', { method: 'POST', body: JSON.stringify({ confirm: true }) }),

  // ★ v0.21.9：币种 / 汇率 / 人工补充
  setFx: (cnyPerUsd: number) =>
    req<{ ok: boolean; fx: { cnyPerUsd: number } }>('/api/cost/fx', { method: 'PUT', body: JSON.stringify({ cnyPerUsd }) }),
  addManualCost: (body: { amount: number; unit: 'cny' | 'usd'; note?: string; at?: number }) =>
    req<{ ok: boolean; id: string; cost: number }>('/api/cost/manual', { method: 'POST', body: JSON.stringify(body) }),
  deleteManualCost: (id: string) => req<{ ok: boolean }>(`/api/cost/manual/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // 上传：原始 body，不走 multipart
  upload: async (
    file: File | Blob,
    name?: string,
    opts?: { kind?: string; chatId?: string; signal?: AbortSignal },
  ) => {
    /**
     * ★ v0.14.1：把真实 mime 带在查询串上（服务端以 `?mime=` 优先）。
     *   原因：`File.type` 在浏览器里经常是空串或者 `application/octet-stream`
     *   （.md / .pdf 尤其常见），只靠 Content-Type 会把白名单里的类型误判成不支持。
     *   真图片仍然由服务端按文件头判定，这个参数只当提示。
     * ★ 非图片一律用 `application/octet-stream` 发送：`application/json` 会先被 Fastify
     *   的全局 JSON 解析器吃掉（内容不是合法 JSON 时直接 400，路由都进不去）；
     *   octet-stream 不会，真实类型由 `?mime=` 带给路由。
     */
    const mime = file.type || 'application/octet-stream';
    const sendType = /^image\//.test(mime) ? mime : 'application/octet-stream';
    const params = new URLSearchParams({ name: name ?? 'upload', mime });
    if (opts?.kind) params.set('kind', opts.kind);
    if (opts?.chatId) params.set('chatId', opts.chatId);
    const res = await fetch(`/api/upload?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': sendType, ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}) },
      body: file,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
    return body as { ok: boolean; blob: string; url: string; name: string; mime: string; size: number; image: boolean };
  },
  /** ★ v1.21.0：流式视频上传（XMLHttpRequest 进度回调 + AbortSignal 联动服务端清 .part） */
  uploadVideo: (
    file: File,
    onProgress?: (pct: number) => void,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; blob: string; url: string; ext: string; mime: string; size: number; name: string; video: true }> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('已取消视频上传', 'AbortError'));
        return;
      }
      const xhr = new XMLHttpRequest();
      const qs = `name=${encodeURIComponent(file.name || 'video.mp4')}`;
      xhr.open('POST', `/api/upload/video?${qs}`);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      if (lanToken) xhr.setRequestHeader('Authorization', `Bearer ${lanToken}`);

      const onAbortSignal = () => xhr.abort();
      if (signal) signal.addEventListener('abort', onAbortSignal, { once: true });
      const detach = () => {
        if (signal) signal.removeEventListener('abort', onAbortSignal);
      };

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          onProgress?.(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };

      xhr.onload = () => {
        detach();
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
        } catch {
          body = { error: xhr.responseText };
        }
        if (xhr.status === 413) {
          const limit = Number(body.limit ?? body.maxBytes);
          const mb = Number.isFinite(limit) && limit > 0 ? Math.round(limit / (1024 * 1024)) : 0;
          reject(new Error(mb ? `视频体积超过上限（最大 ${mb} MB）` : '视频体积超过上限'));
          return;
        }
        if (xhr.status === 415) {
          reject(new Error('不支持的视频格式，仅支持 MP4 / MOV / WebM'));
          return;
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(String(body.error ?? `HTTP ${xhr.status}`)));
          return;
        }
        onProgress?.(100);
        resolve(
          body as {
            ok: boolean;
            blob: string;
            url: string;
            ext: string;
            mime: string;
            size: number;
            name: string;
            video: true;
          },
        );
      };

      xhr.onerror = () => {
        detach();
        reject(new Error('视频上传网络中断'));
      };

      xhr.onabort = () => {
        detach();
        reject(new DOMException('已取消视频上传', 'AbortError'));
      };

      xhr.send(file);
    }),
  /**
   * 自定义头像：先把前端 Canvas 预缩的 200×200 webp 走 /api/upload 存成 blob，
   * 再带 `?thumb=<那个 hash>` 把原图传上去。服务端一张图都不用处理（DESIGN §16 第 9 条）。
   */  uploadAvatar: async (agentId: string, original: Blob, thumb?: Blob) => {
    let thumbHash = '';
    if (thumb) {
      const t = await api.upload(thumb, 'avatar-thumb.webp');
      thumbHash = t.blob;
    }
    const res = await fetch(`/api/agents/${agentId}/avatar${thumbHash ? `?thumb=${thumbHash}` : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': original.type || 'application/octet-stream', ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}) },
      body: original,
    });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(t.slice(0, 200));
    }
    return (await res.json()) as { ok: boolean; avatar_blob: string; avatar_thumb_blob: string };
  },

  // ★ v0.14.5 共享区（用户侧）：「上传 ≠ 公开」，下面这些是「公开」那一半
  sharedList: (dir = '') => req<SharedListing>(`/api/files/shared${dir ? `?dir=${encodeURIComponent(dir)}` : ''}`),
  /** 把一个已上传的 blob 公开到共享区（聊天里勾了「放共享区」时用；字节不过第二次 HTTP） */
  sharedPublish: (blob: string, name?: string) =>
    req<SharedStored>('/api/files/shared', { method: 'POST', body: JSON.stringify({ blob, name }) }),
  /** 直接传文件进共享区（设置页的上传按钮）。和 api.upload 同一套白名单。 */
  sharedUpload: async (file: Blob, name?: string): Promise<SharedStored> => {
    const mime = file.type || 'application/octet-stream';
    // 非图片一律 octet-stream：application/json 会被全局 JSON 解析器吃掉（同 api.upload 的理由）
    const sendType = /^image\//.test(mime) ? mime : 'application/octet-stream';
    const qs = `name=${encodeURIComponent(name ?? 'upload')}&mime=${encodeURIComponent(mime)}`;
    const res = await fetch(`/api/files/shared/upload?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': sendType, ...(lanToken ? { Authorization: `Bearer ${lanToken}` } : {}) },
      body: file,
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
    return body as SharedStored;
  },
  sharedText: (path: string) =>
    req<{ ok: boolean; path: string; text: string; encoding: string; bytes: number; truncated: boolean }>(
      `/api/files/shared/text?path=${encodeURIComponent(path)}`,
    ),
  sharedDelete: (path: string) =>
    req<{ ok: boolean; path: string; trashedAs: string }>(`/api/files/shared?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),

  /**
   * ★ v0.24.0 文件管理动作（右键菜单）。
   *   open / reveal 只在**跑服务那台机器**上有效：服务端只放行 loopback 且拒绝代理头。
   *   deleteEntry 不锁本机（手机上也要能删），能不能删只看那个根可不可写。
   */
  fileOpen: (path: string, agent?: string) =>
    req<{ ok: boolean; path: string }>('/api/files/open', { method: 'POST', body: JSON.stringify({ path, agent }) }),
  fileReveal: (path: string, agent?: string) =>
    req<{ ok: boolean; path: string }>('/api/files/reveal', { method: 'POST', body: JSON.stringify({ path, agent }) }),
  fileDelete: (path: string, agent?: string) =>
    req<{ ok: boolean; path: string; trashedAs: string }>(
      `/api/files/entry?path=${encodeURIComponent(path)}${agent ? `&agent=${encodeURIComponent(agent)}` : ''}`,
      { method: 'DELETE' },
    ),
  /** 本机标记 + 版本：给「打开/定位」菜单项灰度用 */
  healthLocal: () => req<{ local?: boolean; version: string }>('/api/health'),

  /** 下载 / 预览地址（`<img src>` / `<a href>` 走 cookie，不带头） */
  sharedRawUrl: (path: string) => `/api/files/shared/raw?path=${encodeURIComponent(path)}`,

  // ★ v0.14.6 额外只读区（挂在设置里，agent 只读）
  extraRoots: () => req<{ roots: ExtraRootInfo[] }>('/api/files/extra-roots'),
  addExtraRoot: (body: { alias?: string; path: string }) =>
    req<{ ok: boolean; roots: ExtraRootInfo[]; scanned: { indexed: number; removed: number; scanned: number; truncated: boolean } }>('/api/files/extra-roots', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  removeExtraRoot: (alias: string) =>
    req<{ ok: boolean; roots: ExtraRootInfo[]; scanned: { indexed: number; removed: number; scanned: number; truncated: boolean } }>(
      `/api/files/extra-roots/${encodeURIComponent(alias)}`,
      { method: 'DELETE' },
    ),
  rescanExtraRoots: () =>
    req<{ ok: boolean; scanned: { indexed: number; removed: number; scanned: number; truncated: boolean } }>('/api/files/extra-roots/rescan', {
      method: 'POST',
      body: '{}',
    }),

  /**
   * ★ v0.15.0 agent 发布区：配额 + 各发布目录用量（含孤儿目录）。
   * 发布区就是 `shared/agents/<发布名>/`，agent 能写、别人只读。
   */
  publishQuota: () =>
    req<{
      quota: { mb: number; files: number };
      defaults: { mb: number; files: number };
      ranges: { mb: { min: number; max: number }; files: { min: number; max: number } };
      usage: { agentId: string | null; name: string; bytes: number; files: number; orphan: boolean }[];
      dirs: { agentId: string; name: string }[];
    }>('/api/files/publish-quota'),
  setPublishQuota: (body: { mb?: number | null; files?: number | null }) =>
    req<{ ok: boolean; quota: { mb: number; files: number } }>('/api/files/publish-quota', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  // ★ v0.17.0 文件审计（只读）—— 日志一直在写，这一版才补上看它的界面
  audit: (q: {
    agent?: string;
    op?: string;
    since?: number;
    /** @deprecated 旧游标（会丢同毫秒），新界面用 offset + anchor */
    before?: number;
    offset?: number;
    limit?: number;
    /** ★ v0.21.9：分页锚点（服务端发给我们，原样带回去） */
    anchor?: { startBytes: number; endBytes: number; headHash: string } | null;
  }) => {
    const qs = new URLSearchParams();
    if (q.agent) qs.set('agent', q.agent);
    if (q.op) qs.set('op', q.op);
    if (q.since) qs.set('since', String(q.since));
    if (q.before) qs.set('before', String(q.before));
    if (q.offset) qs.set('offset', String(q.offset));
    if (q.limit) qs.set('limit', String(q.limit));
    if (q.anchor) qs.set('anchor', `${q.anchor.startBytes}-${q.anchor.endBytes}-${q.anchor.headHash}`);
    const tail = qs.toString();
    return req<AuditQueryResult>(`/api/audit${tail ? `?${tail}` : ''}`);
  },
  // ★ v0.17.2 pdf 抽取缓存
  pdfCache: () => req<{ files: number; bytes: number; dir: string; maxBytes: number }>('/api/pdf-cache'),
  clearPdfCache: () => req<{ deleted: number; bytes: number }>('/api/pdf-cache', { method: 'DELETE' }),

  // ★ v0.18 文件预览 / 目录树
  filePreview: (path: string, agent?: string, chat?: string) => {
    const qs = new URLSearchParams({ path });
    if (agent) qs.set('agent', agent);
    if (chat) qs.set('chat', chat);
    return req<FilePreviewResult>(`/api/files/preview?${qs.toString()}`);
  },
  /**
   * ★ v1.17.4（5a）：附件 blob 预览（只读）。
   *   只认 message + index + chat（服务端校验消息归属 / 未撤回 / 下标，再按落盘 blob 判型）；
   *   返回与 `FilePreviewResult` 同形（path 是来源标识 `attachment:<messageId>/<index>`，
   *   downloadUrl 指 `/api/blobs/<hash>`）。不在这里拼裸 hash 查询。
   */
  attachmentPreview: (message: string, index: number, chat?: string) => {
    const qs = new URLSearchParams({ message, index: String(index) });
    if (chat) qs.set('chat', chat);
    return req<FilePreviewResult>(`/api/attachments/preview?${qs.toString()}`);
  },
  /** 原文件地址（图片 src / 下载链接直接用；`<img>` 带不上自定义头，靠 cookie） */
  fileRawUrl: (path: string, agent?: string, download = false) => {
    const qs = new URLSearchParams({ path });
    if (agent) qs.set('agent', agent);
    if (download) qs.set('download', '1');
    return `/api/files/raw?${qs.toString()}`;
  },
  fileTree: (q: { root: 'self' | 'shared' | 'extra'; agent?: string; dir?: string; limit?: number }) => {
    const qs = new URLSearchParams({ root: q.root });
    if (q.agent) qs.set('agent', q.agent);
    if (q.dir) qs.set('dir', q.dir);
    if (q.limit) qs.set('limit', String(q.limit));
    return req<FileTreeResult>(`/api/files/tree?${qs.toString()}`);
  },

  // 分叉（DESIGN §5.2）
  forkPreview: (chatId: string, seq: number) =>
    req<{ ok: boolean; seq: number; at: number; text: string; senderKind: string; senderId: string | null; messagesAfter: number }>(
      `/api/chats/${chatId}/fork-preview?seq=${seq}`,
    ),
  fork: (chatId: string, fromSeq: number) =>
    req<{ ok: boolean; session: { id: string; title: string }; fromSeq: number }>(`/api/chats/${chatId}/fork`, {
      method: 'POST',
      body: JSON.stringify({ fromSeq }),
    }),
  /** DESIGN §12.1 的字面形态（按 session 岔）；和上面那个是同一件事 */
  forkBySession: (sessionId: string, fromSeq: number) =>
    req<{ ok: boolean; session: { id: string; title: string }; fromSeq: number }>(`/api/sessions/${sessionId}/fork`, {
      method: 'POST',
      body: JSON.stringify({ fromSeq }),
    }),

  debug: (chatId: string) => req<Record<string, unknown>>(`/api/chats/${chatId}/debug`),

  // 搜索（DESIGN §23，v0.8）
  search: () =>
    req<{
      config: {
        enabled: boolean;
        provider_id: string | null;
        maxResults: number;
        needContent: boolean;
        maxCallsPerTurn: number;
        timeoutMs: number;
        fetchMode: 'api' | 'local';
        localFetchForceDirect: boolean;
      };
      ready: boolean;
      searchReady: boolean;
      fetchReady: boolean;
      fetchViaProxy: boolean;
      provider: { id: string; label: string; base_url: string } | null;
      isDeepSeek: boolean;
    }>('/api/search'),
  saveSearch: (patch: Record<string, unknown>) =>
    req<{ ok: boolean; config: Record<string, unknown> }>('/api/search', { method: 'PUT', body: JSON.stringify(patch) }),
  testSearch: (query: string) =>
    req<{ ok: boolean; ms: number; cost: number; results: { title?: string; url?: string; date?: string | null; authority?: number; snippet?: string }[] }>(
      '/api/search/test',
      { method: 'POST', body: JSON.stringify({ query }) },
    ),

  // 识图（DESIGN §22，v0.7；v0.21 四档）
  vision: () =>
    req<{
      config: {
        mode: 'off' | 'vlm' | 'self' | 'both';
        inlinePerTurn: number;
        /** ★ v0.21.14：图活几个 user 轮（0 / 1 / 2，默认 1） */
        windowTurns: number;
        enabled: boolean;
        provider_id: string | null;
        model_id: string | null;
        maxPerTurn: number;
        prompt: string;
        maxTokens: number;
        timeoutMs: number;
        cacheLimit: number;
        gifMaxFrames?: number;
      };
      ready: boolean;
      cache: { entries: number; hits: number; cost: number };
      defaultPrompt: string;
      limits: {
        inlinePerTurnMin: number;
        inlinePerTurnMax: number;
        maxImageBytes: number;
        maxTotalBytes: number;
        degradedDescribe: number;
        maxPerTurnMin: number;
        maxPerTurnMax: number;
        windowTurnsAllowed: readonly number[];
        gifMaxFramesAllowed?: readonly number[];
        maxTokensMin: number;
        maxTokensMax: number;
        timeoutMsMin: number;
        timeoutMsMax: number;
      };
      modes: ('off' | 'vlm' | 'self' | 'both')[];
    }>('/api/vision'),
  /** ★ v0.21 切档预检：会回退的 agent 清单 */
  visionPrecheck: (mode: 'off' | 'vlm' | 'self' | 'both') =>
    req<{
      mode: string;
      vlmReady: boolean;
      agents: { id: string; name: string; model_id: string | null; modelCapable: string; adapterSupportsImage: boolean; effective: string; fallback: string | null }[];
    }>(`/api/vision/precheck?mode=${mode}`),
  saveVision: (patch: Record<string, unknown>) =>
    req<{
      ok: boolean;
      ready: boolean;
      config?: { gifMaxFrames?: number; [key: string]: unknown };
      cache: { entries: number; hits: number; cost: number };
    }>('/api/vision', { method: 'PUT', body: JSON.stringify(patch) }),
  clearVisionCache: () => req<{ ok: boolean; cleared: number }>('/api/vision/cache/clear', { method: 'POST', body: '{}' }),
  /** 手动重跑一条消息的识图（气泡上的重试按钮）；force=true 跳过缓存 */
  describeMessage: (msgId: string, force = false) =>
    req<{ ok: boolean; described: number; cached: number; failed: number; imageText: string[] }>(`/api/messages/${msgId}/describe`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),

  // ★ v1.20.0：多模型候选生图与按日预算硬闸
  getImageGen: () => req<ImageGenStateResponse>('/api/image-gen'),
  putImageGen: (patch: Record<string, unknown>) =>
    req<ImageGenStateResponse>('/api/image-gen', { method: 'PUT', body: JSON.stringify(patch) }),
  testImageGen: (body: Record<string, unknown> = {}) =>
    req<ImageGenTestResponse>('/api/image-gen/test', { method: 'POST', body: JSON.stringify(body) }),

  // ★ v1.21.0：视频理解配置 / 切档预检 / 缓存与远端文件管理
  getVideo: () => req<VideoStatusResponse>('/api/video'),
  saveVideo: (patch: Partial<VideoConfigDto>) =>
    req<VideoSaveResponse>('/api/video', { method: 'PUT', body: JSON.stringify(patch) }),
  precheckVideo: (mode?: VideoMode) =>
    req<VideoPrecheckResponse>(`/api/video/precheck${mode ? `?mode=${encodeURIComponent(mode)}` : ''}`),
  clearVideoCache: () => req<VideoCacheClearResponse>('/api/video/cache/clear', { method: 'POST', body: '{}' }),
  pruneVideoFiles: (all = false) =>
    req<VideoFilesPruneResponse>(`/api/video/files/prune${all ? '?all=1' : ''}`, { method: 'POST', body: '{}' }),

  getDailyBudget: () => req<DailyBudgetResponse>('/api/cost/budget'),
  putDailyBudget: (patch: Record<string, unknown>) =>
    req<DailyBudgetResponse>('/api/cost/budget', { method: 'PUT', body: JSON.stringify(patch) }),
  getDailyUsage: () => req<DailyUsageSnapshotDto>('/api/cost/daily'),

  sessions: (chatId: string) =>
    req<
      {
        id: string;
        title: string;
        status: string;
        started_at: number;
        ended_at: number | null;
        summary: string | null;
        summary_until_seq: number | null;
        forked_from: string | null;
        /** ★ v0.14.11：这一段有多少条消息（会话面板里标出来，免得点进空段） */
        message_count: number;
      }[]
    >(`/api/chats/${chatId}/sessions`),
  /** 归档 / 取消归档一段（v0.14.11 补反向）：消息一条不动，只改状态位 */
  archiveSession: (sessionId: string, archived: boolean) =>
    req<{ ok: boolean; session: { id: string; status: string } }>(`/api/sessions/${sessionId}/archive`, {
      method: 'PUT',
      body: JSON.stringify({ archived }),
    }),
  /** 永久删除已归档会话段（v1.20.1）：仅限 archived 段，清理关联消息与 FTS，保留账本与长期记忆 */
  deleteSession: (sessionId: string) =>
    req<{ ok: boolean; id: string; chatId: string; deleted: { messages: number }; seqFloor: number }>(
      `/api/sessions/${sessionId}`,
      { method: 'DELETE' },
    ),
  newSession: (chatId: string) =>
    req<{ session: { id: string; title: string; status: string } }>(`/api/chats/${chatId}/sessions`, { method: 'POST', body: '{}' }),
  summarize: (sessionId: string) => req<Record<string, unknown>>(`/api/sessions/${sessionId}/summarize`, { method: 'POST', body: '{}' }),
  /** ★ 2026-12-01：自动摘要全局开关（默认开；单会话三态在 chat.rules.summary_mode） */
  summaryAuto: () => req<{ enabled: boolean }>('/api/summary/auto'),
  setSummaryAuto: (enabled: boolean) => req<{ enabled: boolean }>('/api/summary/auto', { method: 'PUT', body: JSON.stringify({ enabled }) }),

  // 记忆
  coreBlocks: (agentId: string) =>
    req<{ blocks: CoreBlockItem[] }>(`/api/agents/${agentId}/memories/core`),
  writeCoreBlock: (agentId: string, block: string, text: string) =>
    req<{ ok: boolean }>(`/api/agents/${agentId}/memories/core/${block}`, { method: 'PUT', body: JSON.stringify({ text }) }),
  rollbackCoreBlock: (agentId: string, block: string) =>
    req<{ ok: boolean; text: string }>(`/api/agents/${agentId}/memories/core/${block}/rollback`, { method: 'POST', body: '{}' }),
  coreHistory: (agentId: string, block: string) =>
    req<{ history: { before: string; after: string; reason: string; at: number }[] }>(`/api/agents/${agentId}/memories/core/${block}/history`),
  memories: (agentId: string, tier?: string) =>
    req<{ memories: { id: string; tier: string; block: string | null; text: string; tags: string[]; importance: number; sourceKind: string | null; hits: number; createdAt: number; updatedAt: number }[]; forgotten?: number }>(
      `/api/agents/${agentId}/memories${tier ? `?tier=${tier}` : ''}`,
    ),
  searchMemories: (agentId: string, q: string) =>
    req<{ hits: unknown[] }>(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent(q)}`),
  forgetMemory: (id: string) => req<{ ok: boolean }>(`/api/memories/${id}`, { method: 'DELETE' }),
  /** ★ v0.21.12：这个方法已被上面的强类型版取代（`reflectState`），这里删掉以免重复定义 */
  reflectNow: (chatId: string) => req<Record<string, unknown>>(`/api/chats/${chatId}/reflect`, { method: 'POST', body: '{}' }),

  // 局域网访问（DESIGN §11.3 / §25）
  lan: () =>
    req<{
      enabled: boolean;
      binding: 'loopback' | 'lan';
      needsRestart: boolean;
      token: string;
      urls: string[];
      addresses: string[];
      port: number;
      mockDisabled: boolean;
    }>('/api/lan'),
  setLan: (body: { enabled?: boolean; rotate?: boolean }) =>
    req<{ ok: boolean; enabled: boolean; binding: 'loopback' | 'lan'; needsRestart: boolean; token: string; urls: string[] }>('/api/lan', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
};

export type WsHandler = (ev: Record<string, unknown>) => void;

/**
 * WS 连接（★ v0.10.1：加了自动重连）。
 *
 * ★ 以前这里是 `ws.addEventListener('close', () => { /* 断线：P0 不做自动重连提示 *\/ })`。
 *   桌面有线网看不出问题，但**局域网模式的主要客户端是手机** ——
 *   Wi-Fi 抖一下、锁屏、切后台，socket 就断了，而界面看起来一切正常：
 *   没有新消息、没有报错、发出去的话也没有回复。用户只会觉得「坏了」。
 *
 * 重连策略：0.5s 起、每次 ×2、封顶 15s，无限重试（本地服务，断了多半只是页面在后台）。
 * 每次重连成功都回调 `onReconnect`，让上层重新拉一次 bootstrap（补上断线期间漏掉的消息）。
 */
export function connectWs(
  onEvent: WsHandler,
  opts: { onOpen?: () => void; onReconnect?: () => void } = {},
): { close: () => void; send: (m: unknown) => void; isOpen: () => boolean; ready: Promise<void> } {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/ws`;
  let ws: WebSocket | null = null;
  let closedByUs = false;
  let attempts = 0;
  let everOpened = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  let resolveReady: () => void;
  const ready = new Promise<void>((r) => (resolveReady = r));

  function open(): void {
    ws = new WebSocket(url);
    ws.addEventListener('open', () => {
      attempts = 0;
      if (everOpened) opts.onReconnect?.();
      else {
        everOpened = true;
        opts.onOpen?.();
      }
      resolveReady();
    });
    ws.addEventListener('message', (e) => {
      try {
        onEvent(JSON.parse(String(e.data)) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    });
    ws.addEventListener('close', () => {
      if (closedByUs) return;
      // 0.5s, 1s, 2s, 4s, 8s, 15s, 15s…
      const wait = Math.min(15_000, 500 * 2 ** attempts);
      attempts += 1;
      retryTimer = setTimeout(open, wait);
    });
    // error 之后一定会 close，这里只吞掉，别让它冒到 window.onerror
    ws.addEventListener('error', () => undefined);
  }

  open();

  return {
    close: () => {
      closedByUs = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    },
    send: (m) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    },
    /**
     * ★ v0.21.18：给 `boot()` 判活用。**`CONNECTING` 也算活** ——
     *   只判 `OPEN` 的话，StrictMode 下第一次 boot 还在连（ready 未 resolve），
     *   第二次 boot 就判定「没有 socket」又造一条，正是要修的那个 bug。
     *   `closedByUs` 之后一律算死（否则关了还会被复用）。
     */
    isOpen: () => !closedByUs && !!ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING),
    ready,
  };
}
