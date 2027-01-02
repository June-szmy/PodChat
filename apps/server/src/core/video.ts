// v1.21.0 视频理解：配置（15 键）+ 四列缓存 + 纯异步后台 VLM 队列 + 原子日预算预占
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { getDb } from '../db/index.js';
import { keyring } from '../crypto/envelope.js';
import { resolveBlob } from '../media/blobs.js';
import { adapterFor, adapterSupportsVideo, providerConfig, VaultLockedError } from '../providers/index.js';
import { geminiSupportsFilesApi } from '../providers/gemini.js';
import {
  ensureGeminiFileUri, invalidateGeminiFileUri, isGeminiFileNotFoundError,
} from '../providers/gemini-files.js';
import { base64BytesOf, maxInlineVideoBase64Bytes } from './videoinline.js';
import { ProviderError, type ContentPart } from '../providers/types.js';
import { isChatBraked, isChatDeleting, isSessionDeleting, type BrakeEpoch } from './brake-control.js';
import { emit } from './bus.js';
import { costOf, recordCost } from './cost.js';
import { acquireDailyBudget } from './daily-budget.js';
import { toMessageDtoForWire, type MessageDto } from './dto.js';
import { OutboundError, outboundJson, sanitizeErrorText } from './outbound.js';
import { getMessage, getProvider, getSetting, patchMessageBody, setSetting } from './repo.js';
import type { Attachment, Message, VideoKeyframe } from './types.js';
import { isVideoMode, VIDEO_MODES, type VideoDropReason, type VideoMode } from './videomode.js';

// ---------------------------------------------------------------- 配置（15 键）

export type VideoVlmStrategy = 'auto' | 'native' | 'frames';
export type VideoCacheStrategy = 'native' | 'frames';

export const VIDEO_VLM_STRATEGIES: VideoVlmStrategy[] = ['auto', 'native', 'frames'];

export interface VideoConfig {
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

export const VIDEO_LIMITS = {
  maxUploadBytesMin: 10 * 1024 * 1024,
  maxUploadBytesMax: 500 * 1024 * 1024,
  inlineMaxBytesMin: 2 * 1024 * 1024,
  inlineMaxBytesMax: 100 * 1024 * 1024,
  inlineVideosPerTurnMin: 1,
  inlineVideosPerTurnMax: 20,
  windowTurnsAllowed: [0, 1, 2, 3, 4, 5] as const,
  keyframeCountMin: 2,
  keyframeCountMax: 32,
  keyframeMaxBytesMin: 64 * 1024,
  keyframeMaxBytesMax: 2048 * 1024,
  maxPerTurnMin: 1,
  maxPerTurnMax: 30,
  timeoutMsMin: 15_000,
  timeoutMsMax: 600_000,
  maxTokensMin: 128,
  maxTokensMax: 8192,
  cacheLimitMin: 10,
  cacheLimitMax: 2000,
} as const;

export const DEFAULT_VIDEO: VideoConfig = {
  mode: 'off',
  provider_id: null,
  model_id: null,
  vlmStrategy: 'auto',
  maxUploadBytes: 52_428_800,
  inlineMaxBytes: 15_728_640,
  inlineVideosPerTurn: 1,
  windowTurns: 1,
  keyframeCount: 6,
  keyframeMaxBytes: 262_144,
  maxPerTurn: 2,
  timeoutMs: 120_000,
  maxTokens: 800,
  prompt: '',
  cacheLimit: 300,
};

export const DEFAULT_VIDEO_PROMPT =
  '用中文概括这段视频的内容与关键变化。规则：\n' +
  '1. 听不到音频或画面看不清的地方请如实说明，不要编造或猜测。\n' +
  '2. 如果画面中出现清晰可见的文字、代码、报错或表格，请原样抄出。\n' +
  '3. 按时间顺序简洁描述关键画面与变化，尽量控制在 200 字以内。';

const SETTING_KEY = 'video.config';

function isVlmStrategy(v: unknown): v is VideoVlmStrategy {
  return typeof v === 'string' && (VIDEO_VLM_STRATEGIES as string[]).includes(v);
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function parseWindowTurns(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  return Number.isInteger(n) && (VIDEO_LIMITS.windowTurnsAllowed as readonly number[]).includes(n) ? n : fallback;
}

export function readVideoConfig(): VideoConfig {
  const row = getSetting(SETTING_KEY);
  if (!row?.plain) return { ...DEFAULT_VIDEO };
  try {
    const parsed = JSON.parse(row.plain) as Partial<VideoConfig>;
    return {
      mode: isVideoMode(parsed.mode) ? parsed.mode : DEFAULT_VIDEO.mode,
      provider_id: typeof parsed.provider_id === 'string' && parsed.provider_id.trim() ? parsed.provider_id.trim() : null,
      model_id: typeof parsed.model_id === 'string' && parsed.model_id.trim() ? parsed.model_id.trim() : null,
      vlmStrategy: isVlmStrategy(parsed.vlmStrategy) ? parsed.vlmStrategy : DEFAULT_VIDEO.vlmStrategy,
      maxUploadBytes: clampInt(parsed.maxUploadBytes, VIDEO_LIMITS.maxUploadBytesMin, VIDEO_LIMITS.maxUploadBytesMax, DEFAULT_VIDEO.maxUploadBytes),
      inlineMaxBytes: clampInt(parsed.inlineMaxBytes, VIDEO_LIMITS.inlineMaxBytesMin, VIDEO_LIMITS.inlineMaxBytesMax, DEFAULT_VIDEO.inlineMaxBytes),
      inlineVideosPerTurn: clampInt(
        parsed.inlineVideosPerTurn,
        VIDEO_LIMITS.inlineVideosPerTurnMin,
        VIDEO_LIMITS.inlineVideosPerTurnMax,
        DEFAULT_VIDEO.inlineVideosPerTurn,
      ),
      // ★ 0 是合法值（仅当前轮），绝不用 || 吞掉
      windowTurns: parseWindowTurns(parsed.windowTurns, DEFAULT_VIDEO.windowTurns),
      keyframeCount: clampInt(parsed.keyframeCount, VIDEO_LIMITS.keyframeCountMin, VIDEO_LIMITS.keyframeCountMax, DEFAULT_VIDEO.keyframeCount),
      keyframeMaxBytes: clampInt(
        parsed.keyframeMaxBytes,
        VIDEO_LIMITS.keyframeMaxBytesMin,
        VIDEO_LIMITS.keyframeMaxBytesMax,
        DEFAULT_VIDEO.keyframeMaxBytes,
      ),
      maxPerTurn: clampInt(parsed.maxPerTurn, VIDEO_LIMITS.maxPerTurnMin, VIDEO_LIMITS.maxPerTurnMax, DEFAULT_VIDEO.maxPerTurn),
      timeoutMs: clampInt(parsed.timeoutMs, VIDEO_LIMITS.timeoutMsMin, VIDEO_LIMITS.timeoutMsMax, DEFAULT_VIDEO.timeoutMs),
      maxTokens: clampInt(parsed.maxTokens, VIDEO_LIMITS.maxTokensMin, VIDEO_LIMITS.maxTokensMax, DEFAULT_VIDEO.maxTokens),
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : DEFAULT_VIDEO.prompt,
      cacheLimit: clampInt(parsed.cacheLimit, VIDEO_LIMITS.cacheLimitMin, VIDEO_LIMITS.cacheLimitMax, DEFAULT_VIDEO.cacheLimit),
    };
  } catch {
    return { ...DEFAULT_VIDEO };
  }
}

export function validateVideoConfigPatch(
  raw: Record<string, unknown>,
): { ok: true; patch: Partial<VideoConfig> } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '配置格式无效，必须为对象' };
  }
  const patch: Partial<VideoConfig> = {};

  if (raw.mode !== undefined) {
    if (!isVideoMode(raw.mode)) {
      return { ok: false, error: `mode 只能是 off / vlm / self / both，收到 ${String(raw.mode)}` };
    }
    patch.mode = raw.mode;
  }

  if (raw.provider_id !== undefined) {
    if (raw.provider_id === null || raw.provider_id === '') {
      patch.provider_id = null;
    } else if (typeof raw.provider_id === 'string') {
      patch.provider_id = raw.provider_id.trim() || null;
    } else {
      return { ok: false, error: 'provider_id 必须为字符串或 null' };
    }
  }

  if (raw.model_id !== undefined) {
    if (raw.model_id === null || raw.model_id === '') {
      patch.model_id = null;
    } else if (typeof raw.model_id === 'string') {
      patch.model_id = raw.model_id.trim() || null;
    } else {
      return { ok: false, error: 'model_id 必须为字符串或 null' };
    }
  }

  if (raw.vlmStrategy !== undefined) {
    if (!isVlmStrategy(raw.vlmStrategy)) {
      return { ok: false, error: `vlmStrategy 只能是 auto / native / frames，收到 ${String(raw.vlmStrategy)}` };
    }
    patch.vlmStrategy = raw.vlmStrategy;
  }

  if (raw.windowTurns !== undefined) {
    const n = typeof raw.windowTurns === 'number' ? raw.windowTurns : Number(raw.windowTurns);
    if (
      typeof raw.windowTurns === 'boolean' ||
      raw.windowTurns === null ||
      raw.windowTurns === '' ||
      !Number.isInteger(n) ||
      !(VIDEO_LIMITS.windowTurnsAllowed as readonly number[]).includes(n)
    ) {
      return { ok: false, error: `windowTurns 只能是 ${VIDEO_LIMITS.windowTurnsAllowed.join(' / ')}，收到 ${String(raw.windowTurns)}` };
    }
    patch.windowTurns = n;
  }

  const intRangeChecks: { key: keyof VideoConfig; min: number; max: number }[] = [
    { key: 'maxUploadBytes', min: VIDEO_LIMITS.maxUploadBytesMin, max: VIDEO_LIMITS.maxUploadBytesMax },
    { key: 'inlineMaxBytes', min: VIDEO_LIMITS.inlineMaxBytesMin, max: VIDEO_LIMITS.inlineMaxBytesMax },
    { key: 'inlineVideosPerTurn', min: VIDEO_LIMITS.inlineVideosPerTurnMin, max: VIDEO_LIMITS.inlineVideosPerTurnMax },
    { key: 'keyframeCount', min: VIDEO_LIMITS.keyframeCountMin, max: VIDEO_LIMITS.keyframeCountMax },
    { key: 'keyframeMaxBytes', min: VIDEO_LIMITS.keyframeMaxBytesMin, max: VIDEO_LIMITS.keyframeMaxBytesMax },
    { key: 'maxPerTurn', min: VIDEO_LIMITS.maxPerTurnMin, max: VIDEO_LIMITS.maxPerTurnMax },
    { key: 'timeoutMs', min: VIDEO_LIMITS.timeoutMsMin, max: VIDEO_LIMITS.timeoutMsMax },
    { key: 'maxTokens', min: VIDEO_LIMITS.maxTokensMin, max: VIDEO_LIMITS.maxTokensMax },
    { key: 'cacheLimit', min: VIDEO_LIMITS.cacheLimitMin, max: VIDEO_LIMITS.cacheLimitMax },
  ];

  for (const { key, min, max } of intRangeChecks) {
    if (raw[key] === undefined) continue;
    const v = raw[key];
    const n = typeof v === 'number' ? v : Number(v);
    if (typeof v === 'boolean' || v === null || v === '' || !Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
      return { ok: false, error: `${key} 必须为 ${min} ~ ${max} 之间的整数，收到 ${String(v)}` };
    }
    (patch as Record<string, unknown>)[key] = n;
  }

  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== 'string') {
      return { ok: false, error: 'prompt 必须为字符串' };
    }
    if (raw.prompt.length > 4000) {
      return { ok: false, error: 'prompt 长度不能超过 4000 字符' };
    }
    patch.prompt = raw.prompt;
  }

  return { ok: true, patch };
}

export function writeVideoConfig(patch: Partial<VideoConfig>): VideoConfig {
  const cur = readVideoConfig();
  const next: VideoConfig = {
    mode: isVideoMode(patch.mode) ? patch.mode : cur.mode,
    provider_id: patch.provider_id !== undefined ? (patch.provider_id ? String(patch.provider_id).trim() || null : null) : cur.provider_id,
    model_id: patch.model_id !== undefined ? (patch.model_id ? String(patch.model_id).trim() || null : null) : cur.model_id,
    vlmStrategy: isVlmStrategy(patch.vlmStrategy) ? patch.vlmStrategy : cur.vlmStrategy,
    maxUploadBytes: clampInt(patch.maxUploadBytes ?? cur.maxUploadBytes, VIDEO_LIMITS.maxUploadBytesMin, VIDEO_LIMITS.maxUploadBytesMax, cur.maxUploadBytes),
    inlineMaxBytes: clampInt(patch.inlineMaxBytes ?? cur.inlineMaxBytes, VIDEO_LIMITS.inlineMaxBytesMin, VIDEO_LIMITS.inlineMaxBytesMax, cur.inlineMaxBytes),
    inlineVideosPerTurn: clampInt(
      patch.inlineVideosPerTurn ?? cur.inlineVideosPerTurn,
      VIDEO_LIMITS.inlineVideosPerTurnMin,
      VIDEO_LIMITS.inlineVideosPerTurnMax,
      cur.inlineVideosPerTurn,
    ),
    windowTurns: patch.windowTurns !== undefined ? parseWindowTurns(patch.windowTurns, cur.windowTurns) : cur.windowTurns,
    keyframeCount: clampInt(patch.keyframeCount ?? cur.keyframeCount, VIDEO_LIMITS.keyframeCountMin, VIDEO_LIMITS.keyframeCountMax, cur.keyframeCount),
    keyframeMaxBytes: clampInt(
      patch.keyframeMaxBytes ?? cur.keyframeMaxBytes,
      VIDEO_LIMITS.keyframeMaxBytesMin,
      VIDEO_LIMITS.keyframeMaxBytesMax,
      cur.keyframeMaxBytes,
    ),
    maxPerTurn: clampInt(patch.maxPerTurn ?? cur.maxPerTurn, VIDEO_LIMITS.maxPerTurnMin, VIDEO_LIMITS.maxPerTurnMax, cur.maxPerTurn),
    timeoutMs: clampInt(patch.timeoutMs ?? cur.timeoutMs, VIDEO_LIMITS.timeoutMsMin, VIDEO_LIMITS.timeoutMsMax, cur.timeoutMs),
    maxTokens: clampInt(patch.maxTokens ?? cur.maxTokens, VIDEO_LIMITS.maxTokensMin, VIDEO_LIMITS.maxTokensMax, cur.maxTokens),
    prompt: patch.prompt !== undefined ? String(patch.prompt) : cur.prompt,
    cacheLimit: clampInt(patch.cacheLimit ?? cur.cacheLimit, VIDEO_LIMITS.cacheLimitMin, VIDEO_LIMITS.cacheLimitMax, cur.cacheLimit),
  };
  setSetting(SETTING_KEY, { plain: JSON.stringify(next) });
  return next;
}

export function saveVideoConfig(
  raw: Record<string, unknown>,
): { ok: true; config: VideoConfig } | { ok: false; error: string } {
  const v = validateVideoConfigPatch(raw);
  if (!v.ok) return v;
  return { ok: true, config: writeVideoConfig(v.patch) };
}

// ---------------------------------------------------------------- 状态检查与统计

export interface VideoVlmStatus {
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
}

export function videoVlmStatus(cfg: VideoConfig = readVideoConfig()): VideoVlmStatus {
  const prov = cfg.provider_id ? getProvider(cfg.provider_id) : null;
  const configured = Boolean(cfg.mode !== 'off' && cfg.provider_id && cfg.model_id && prov);
  const vaultLocked = Boolean(configured && prov!.kind !== 'mock' && keyring.locked);
  const ready = configured && !vaultLocked;
  return { configured, vaultLocked, ready };
}

export function videoReady(cfg: VideoConfig = readVideoConfig()): boolean {
  return videoVlmStatus(cfg).ready;
}

export interface VideoCacheStats {
  entries: number;
  hits: number;
  cost: number;
}

export function videoCacheStats(): VideoCacheStats {
  try {
    const r = getDb()
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hits), 0) AS h, COALESCE(SUM(cost), 0) AS c FROM video_cache')
      .get() as { n: number; h: number; c: number };
    return { entries: Number(r.n) || 0, hits: Number(r.h) || 0, cost: Number(r.c) || 0 };
  } catch {
    return { entries: 0, hits: 0, cost: 0 };
  }
}

export interface VideoProviderFilesStats {
  total: number;
  active: number;
  expired: number;
}

export function videoProviderFilesStats(): VideoProviderFilesStats {
  try {
    const now = Date.now();
    const r = getDb()
      .prepare(
        `SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END), 0) AS active
         FROM video_provider_files`,
      )
      .get(now) as { total: number; active: number };
    const total = Number(r.total) || 0;
    const active = Number(r.active) || 0;
    return { total, active, expired: Math.max(0, total - active) };
  } catch {
    return { total: 0, active: 0, expired: 0 };
  }
}

export function getVideoStatus() {
  const config = readVideoConfig();
  const st = videoVlmStatus(config);
  return {
    config,
    configured: st.configured,
    vaultLocked: st.vaultLocked,
    ready: st.ready,
    cache: videoCacheStats(),
    providerFiles: videoProviderFilesStats(),
    defaultPrompt: DEFAULT_VIDEO_PROMPT,
    limits: VIDEO_LIMITS,
    modes: VIDEO_MODES,
    strategies: VIDEO_VLM_STRATEGIES,
  };
}

// ---------------------------------------------------------------- 四列主键 video_cache CRUD

export interface VideoCacheEntry {
  blob_hash: string;
  provider_id: string;
  model_id: string;
  strategy: VideoCacheStrategy;
  text: string;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  created_at: number;
  last_hit_at: number;
  hits: number;
}

export function videoCacheGet(
  blobHash: string,
  providerId: string,
  modelId: string,
  strategy: VideoCacheStrategy,
): VideoCacheEntry | null {
  try {
    const db = getDb();
    const row = db
      .prepare('SELECT * FROM video_cache WHERE blob_hash = ? AND provider_id = ? AND model_id = ? AND strategy = ?')
      .get(blobHash, providerId, modelId, strategy) as unknown as VideoCacheEntry | undefined;
    if (!row) return null;
    const now = Date.now();
    db.prepare(
      'UPDATE video_cache SET hits = hits + 1, last_hit_at = ? WHERE blob_hash = ? AND provider_id = ? AND model_id = ? AND strategy = ?',
    ).run(now, blobHash, providerId, modelId, strategy);
    return { ...row, hits: (Number(row.hits) || 0) + 1, last_hit_at: now };
  } catch {
    return null;
  }
}

export function videoCachePut(entry: {
  blobHash: string;
  providerId: string;
  modelId: string;
  strategy: VideoCacheStrategy;
  text: string;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  cacheLimit: number;
}): void {
  const db = getDb();
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO video_cache (blob_hash, provider_id, model_id, strategy, text, tokens_in, tokens_out, cost, created_at, last_hit_at, hits)
       VALUES (?,?,?,?,?,?,?,?,?,?,1)
       ON CONFLICT(blob_hash, provider_id, model_id, strategy) DO UPDATE SET
         text=excluded.text,
         tokens_in=excluded.tokens_in,
         tokens_out=excluded.tokens_out,
         cost=excluded.cost,
         created_at=excluded.created_at,
         last_hit_at=excluded.last_hit_at`,
    ).run(
      entry.blobHash,
      entry.providerId,
      entry.modelId,
      entry.strategy,
      entry.text,
      entry.tokensIn,
      entry.tokensOut,
      entry.cost,
      now,
      now,
    );

    const limit = Math.max(1, Math.floor(entry.cacheLimit));
    const n = (db.prepare('SELECT COUNT(*) AS n FROM video_cache').get() as { n: number }).n;
    if (n > limit) {
      db.prepare(
        'DELETE FROM video_cache WHERE rowid IN (SELECT rowid FROM video_cache ORDER BY created_at ASC LIMIT ?)',
      ).run(n - limit);
    }
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

export function clearVideoCache(): number {
  try {
    const r = getDb().prepare('DELETE FROM video_cache').run();
    return Number(r.changes);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- 单视频 VLM 分析与原子日预算

export type VideoDescribeFailure = 'no_config' | 'no_keyframes' | 'read_failed' | 'timeout' | 'error';

export interface VideoVlmRunnerInput {
  blobHash: string;
  providerId: string;
  providerKind: string;
  modelId: string;
  strategy: VideoCacheStrategy;
  prompt: string;
  keyframes: VideoKeyframe[];
  durationSec?: number;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface VideoVlmRunnerResult {
  ok: boolean;
  text?: string;
  tokensIn?: number;
  tokensOut?: number;
  costCny?: number;
  failure?: VideoDescribeFailure;
  detail?: string;
}

export type VideoVlmRunner = (input: VideoVlmRunnerInput) => Promise<VideoVlmRunnerResult>;

let testVlmRunner: VideoVlmRunner | null = null;
let testRecordCostFn: typeof recordCost | null = null;

function assertTestEnv(fnName: string): void {
  if (process.env.PODCHAT_TEST !== '1') {
    throw new Error(`${fnName} 仅允许在 PODCHAT_TEST=1 测试环境下调用`);
  }
}

export function setVideoVlmRunnerForTest(fn: VideoVlmRunner | null): void {
  assertTestEnv('setVideoVlmRunnerForTest');
  testVlmRunner = fn;
}

export function setVideoRecordCostForTest(fn: typeof recordCost | null): void {
  assertTestEnv('setVideoRecordCostForTest');
  testRecordCostFn = fn;
}

export interface DescribeVideoOneOptions {
  blobHash: string;
  keyframes?: VideoKeyframe[];
  durationSec?: number;
  name?: string;
  force?: boolean;
  prompt?: string;
  /** 可选显式策略（用于四列缓存键验证或原生/关键帧分流） */
  strategy?: VideoCacheStrategy;
  providerId?: string;
  modelId?: string;
  signal?: AbortSignal;
  runner?: VideoVlmRunner;
  recordCostFn?: typeof recordCost;
}

export interface DescribeVideoOneResult {
  ok: boolean;
  text?: string;
  cached?: boolean;
  strategy?: VideoCacheStrategy;
  skippedReason?: VideoDropReason;
  aborted?: boolean;
  failure?: VideoDescribeFailure;
  detail?: string;
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
}

function readKeyframeDataUrls(keyframes: VideoKeyframe[]): { url: string; tsSec: number }[] {
  const out: { url: string; tsSec: number }[] = [];
  for (const kf of keyframes) {
    const found = resolveBlob(kf.blob, 'full');
    if (!found) continue;
    try {
      const bytes = fs.readFileSync(found.path);
      out.push({ url: `data:${kf.mime || found.mime};base64,${bytes.toString('base64')}`, tsSec: kf.tsSec });
    } catch {
      /* 单帧读取失败跳过 */
    }
  }
  return out;
}

async function runDefaultVideoVlm(input: VideoVlmRunnerInput): Promise<VideoVlmRunnerResult> {
  if (input.signal?.aborted) {
    throw new OutboundError('ABORTED', '视频 VLM 已中止', { retryable: false, abortCause: 'external' });
  }

  if (input.providerKind === 'mock') {
    const frameCount = input.keyframes.length;
    const dur = typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) ? `${Math.round(input.durationSec)}s` : '未知时长';
    return {
      ok: true,
      text: `mock 视频理解（${input.strategy}，${frameCount} 帧，${dur}）：${input.blobHash.slice(0, 8)}`,
      tokensIn: Math.max(800, frameCount * 600),
      tokensOut: 48,
      costCny: 0,
    };
  }

  const prov = providerConfig(input.providerId);
  const secrets = prov.apiKey ? [prov.apiKey] : [];

  // 原生视频直传路径（Gemini：<= inlineMaxBytes 走 video_inline，更大走 Files API video_file_uri，403/404 单次自愈重传）
  if (input.strategy === 'native' && prov.kind === 'gemini') {
    const found = resolveBlob(input.blobHash, 'full');
    if (!found) {
      return { ok: false, failure: 'read_failed', detail: '视频文件不存在' };
    }
    const foundMime = String(found.mime ?? '').toLowerCase();
    if (foundMime === 'image/gif' || !foundMime.startsWith('video/')) {
      return { ok: false, failure: 'error', detail: `${found.mime || '非视频'} 不允许走原生视频直传` };
    }
    let size = 0;
    try {
      size = fs.statSync(found.path).size;
    } catch {
      return { ok: false, failure: 'read_failed', detail: '读取视频文件失败' };
    }

    const cfg = readVideoConfig();
    if (size > cfg.maxUploadBytes) {
      return { ok: false, failure: 'error', detail: `视频体积超过上限（${size} > ${cfg.maxUploadBytes}）` };
    }

    const base64Bytes = base64BytesOf(size);
    const inlineCap = maxInlineVideoBase64Bytes(cfg);
    const useInline = size <= cfg.inlineMaxBytes && base64Bytes <= inlineCap;

    // Vertex AI 端点不支持 Files API：超出内联阈值时 0 ms 短路退关键帧，不发上传请求
    if (useInline || geminiSupportsFilesApi(prov.baseUrl)) {
      const maxAttempts = useInline ? 1 : 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let parts: ContentPart[];
        try {
          if (useInline) {
            const data = fs.readFileSync(found.path).toString('base64');
            parts = [
              { type: 'text', text: input.prompt },
              { type: 'video_inline', mime: found.mime, data },
            ];
          } else {
            const uploaded = await ensureGeminiFileUri({
              cfg: prov,
              blobHash: input.blobHash,
              blobPath: found.path,
              mime: found.mime,
              bytes: size,
              displayName: input.blobHash.slice(0, 16),
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            });
            parts = [
              { type: 'text', text: input.prompt },
              { type: 'video_file_uri', mime: uploaded.mime, fileUri: uploaded.fileUri },
            ];
          }

          let raw = '';
          let tokensIn = 0;
          let tokensOut = 0;
          const stream = adapterFor('gemini').stream(
            {
              model: input.modelId,
              messages: [{ role: 'user', content: parts }],
              params: { max_tokens: input.maxTokens },
              signal: input.signal,
              purpose: 'video_vlm',
              timeoutMs: input.timeoutMs,
            },
            prov,
          );
          for await (const chunk of stream) {
            if (chunk.delta) raw += chunk.delta;
            if (chunk.usage) {
              tokensIn = chunk.usage.tokens_in ?? 0;
              tokensOut = chunk.usage.tokens_out ?? 0;
            }
          }
          const clean = raw.replace(/\s+/g, ' ').trim();
          if (!clean) return { ok: false, failure: 'error', detail: '模型返回空' };
          return { ok: true, text: clean.slice(0, 1500), tokensIn, tokensOut };
        } catch (e) {
          if (!useInline && attempt === 0 && isGeminiFileNotFoundError(e)) {
            invalidateGeminiFileUri(prov.id, input.blobHash);
            continue;
          }
          if (e instanceof VaultLockedError) throw e;
          if (e instanceof OutboundError) {
            if (e.abortCause === 'external' || e.code === 'ABORTED') throw e;
            if (e.abortCause === 'timeout' || e.code === 'TIMEOUT') {
              return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
            }
            return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
          }
          if (e instanceof ProviderError) {
            if (e.code === 'ABORTED' || input.signal?.aborted) throw e;
            if (e.code === 'TIMEOUT' || /timeout|abort/i.test(e.message)) {
              return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
            }
            return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
          }
          if (input.signal?.aborted) {
            throw new OutboundError('ABORTED', '视频 VLM 已中止', { retryable: false, abortCause: 'external' });
          }
          const msg = (e as Error)?.message ?? String(e);
          const isTimeout = (e as Error)?.name === 'AbortError' || /timeout|abort/i.test(msg);
          return { ok: false, failure: isTimeout ? 'timeout' : 'error', detail: sanitizeErrorText(msg, secrets) };
        }
      }
      return { ok: false, failure: 'error', detail: '原生视频理解失败' };
    }
  }

  const frames = readKeyframeDataUrls(input.keyframes);
  if (!frames.length) {
    return { ok: false, failure: 'no_keyframes', detail: '缺少可读关键帧' };
  }

  const tsList = frames.map((f) => `${f.tsSec.toFixed(1)}s`).join(', ');
  const parts: ContentPart[] = [
    { type: 'text', text: `${input.prompt}\n（以下为视频关键帧，共 ${frames.length} 帧，时间戳：${tsList}）` },
    ...frames.map((f) => ({ type: 'image_url' as const, image_url: { url: f.url } })),
  ];

  if (prov.kind === 'anthropic' || prov.kind === 'gemini' || prov.kind === 'ollama') {
    let raw = '';
    let tokensIn = 0;
    let tokensOut = 0;
    try {
      const stream = adapterFor(prov.kind).stream(
        {
          model: input.modelId,
          messages: [{ role: 'user', content: parts }],
          params: { max_tokens: input.maxTokens },
          signal: input.signal,
          purpose: 'video_vlm',
          timeoutMs: input.timeoutMs,
        },
        prov,
      );
      for await (const chunk of stream) {
        if (chunk.delta) raw += chunk.delta;
        if (chunk.usage) {
          tokensIn = chunk.usage.tokens_in ?? 0;
          tokensOut = chunk.usage.tokens_out ?? 0;
        }
      }
      const clean = raw.replace(/\s+/g, ' ').trim();
      if (!clean) return { ok: false, failure: 'error', detail: '模型返回空' };
      return { ok: true, text: clean.slice(0, 1500), tokensIn, tokensOut };
    } catch (e) {
      if (e instanceof OutboundError) {
        if (e.abortCause === 'external' || e.code === 'ABORTED') throw e;
        if (e.abortCause === 'timeout' || e.code === 'TIMEOUT') {
          return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
        }
        return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
      }
      if (e instanceof ProviderError) {
        if (e.code === 'ABORTED' || input.signal?.aborted) throw e;
        if (e.code === 'TIMEOUT' || /timeout|abort/i.test(e.message)) {
          return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
        }
        return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
      }
      if (input.signal?.aborted) {
        throw new OutboundError('ABORTED', '视频 VLM 已中止', { retryable: false, abortCause: 'external' });
      }
      const msg = (e as Error)?.message ?? String(e);
      const isTimeout = (e as Error)?.name === 'AbortError' || /timeout|abort/i.test(msg);
      return { ok: false, failure: isTimeout ? 'timeout' : 'error', detail: sanitizeErrorText(msg, secrets) };
    }
  }

  const base = prov.baseUrl.replace(/\/+$/, '');
  const url = /\/chat\/completions$/.test(base)
    ? base
    : /\/v\d+(\.\d+)?$/.test(base)
      ? `${base}/chat/completions`
      : `${base}/v1/chat/completions`;

  try {
    const res = await outboundJson<{
      choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }>(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(prov.apiKey ? { Authorization: `Bearer ${prov.apiKey}` } : {}),
          ...((prov.extra.headers as Record<string, string> | undefined) ?? {}),
        },
        body: JSON.stringify({
          model: input.modelId,
          max_tokens: input.maxTokens,
          messages: [{ role: 'user', content: parts }],
        }),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      {
        purpose: 'video_vlm',
        providerId: prov.id,
        providerKind: prov.kind,
        timeoutMs: input.timeoutMs,
        redactSecrets: secrets,
      },
    );
    if (!res.ok) {
      return { ok: false, failure: 'error', detail: `HTTP ${res.status} ${sanitizeErrorText(res.text.slice(0, 160), secrets)}` };
    }
    const json = res.json ?? {};
    const raw = json.choices?.[0]?.message?.content;
    const text =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? raw.map((p) => (typeof p === 'string' ? p : String((p as { text?: string })?.text ?? ''))).join('')
          : '';
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return { ok: false, failure: 'error', detail: '模型返回空' };
    return {
      ok: true,
      text: clean.slice(0, 1500),
      tokensIn: json.usage?.prompt_tokens ?? 0,
      tokensOut: json.usage?.completion_tokens ?? 0,
    };
  } catch (e) {
    if (e instanceof OutboundError) {
      if (e.abortCause === 'external' || e.code === 'ABORTED') throw e;
      if (e.abortCause === 'timeout' || e.code === 'TIMEOUT') {
        return { ok: false, failure: 'timeout', detail: e.message };
      }
      return { ok: false, failure: 'error', detail: e.message };
    }
    if (input.signal?.aborted) {
      throw new OutboundError('ABORTED', '视频 VLM 已中止', { retryable: false, abortCause: 'external' });
    }
    const isTimeout = (e as Error)?.name === 'AbortError' || /timeout|abort/i.test((e as Error)?.message ?? '');
    return { ok: false, failure: isTimeout ? 'timeout' : 'error', detail: sanitizeErrorText((e as Error)?.message ?? String(e), secrets) };
  }
}

export async function describeVideoOne(opts: DescribeVideoOneOptions): Promise<DescribeVideoOneResult> {
  if (opts.signal?.aborted) return { ok: false, aborted: true };

  const cfg = readVideoConfig();
  const providerId = opts.providerId ?? cfg.provider_id;
  const modelId = opts.modelId ?? cfg.model_id;
  if (!providerId || !modelId) {
    return { ok: false, skippedReason: 'no_config', failure: 'no_config' };
  }
  const provRow = getProvider(providerId);
  if (!provRow) {
    return { ok: false, skippedReason: 'no_config', failure: 'no_config' };
  }

  const strategy: VideoCacheStrategy =
    opts.strategy ??
    (cfg.vlmStrategy === 'frames'
      ? 'frames'
      : cfg.vlmStrategy === 'native'
        ? 'native'
        : adapterSupportsVideo(provRow.kind, modelId)
          ? 'native'
          : 'frames');

  const customPrompt = String(opts.prompt ?? '').trim();
  const usePrompt = customPrompt || cfg.prompt.trim() || DEFAULT_VIDEO_PROMPT;

  // 1) 四列主键缓存命中：0 预占、0 上游请求
  if (!opts.force && !customPrompt) {
    const hit = videoCacheGet(opts.blobHash, providerId, modelId, strategy);
    if (hit) {
      return {
        ok: true,
        text: hit.text,
        cached: true,
        strategy,
        tokensIn: hit.tokens_in,
        tokensOut: hit.tokens_out,
        cost: hit.cost,
      };
    }
  }

  // 2) Vault 锁定守卫：非 mock 且锁定时直接跳过（绝不调 acquireDailyBudget、不写账本、不抛崩）
  if (provRow.kind !== 'mock' && keyring.locked) {
    return { ok: false, skippedReason: 'vault_locked', strategy };
  }

  if (opts.signal?.aborted) return { ok: false, aborted: true, strategy };

  // 3) 原子日预算预占（遵循 budget.daily.includeBackground）
  const keyframes = Array.isArray(opts.keyframes) ? opts.keyframes : [];
  const estInTokens = Math.max(1200, (keyframes.length || 1) * 1200);
  const estCost = costOf(providerId, modelId, estInTokens, cfg.maxTokens);
  const reserveCny = estCost === null ? 0 : Math.max(0, estCost);

  const budgetRes = await acquireDailyBudget({
    providerId,
    reserveCny,
    kind: 'video_vlm',
  });
  if (!budgetRes.ok) {
    // eslint-disable-next-line no-console
    console.warn(`[video] skipped due to daily budget: ${budgetRes.code} provider=${providerId}`);
    return { ok: false, skippedReason: 'budget_exceeded', detail: budgetRes.code, strategy };
  }

  const lease = budgetRes.lease;
  try {
    if (opts.signal?.aborted) {
      await lease.release();
      return { ok: false, aborted: true, strategy };
    }

    const runner = opts.runner ?? testVlmRunner ?? runDefaultVideoVlm;
    let res: VideoVlmRunnerResult;
    try {
      res = await runner({
        blobHash: opts.blobHash,
        providerId,
        providerKind: provRow.kind,
        modelId,
        strategy,
        prompt: usePrompt,
        keyframes,
        durationSec: opts.durationSec,
        maxTokens: cfg.maxTokens,
        timeoutMs: cfg.timeoutMs,
        signal: opts.signal,
      });
    } catch (e) {
      if (e instanceof VaultLockedError) {
        await lease.release();
        return { ok: false, skippedReason: 'vault_locked', strategy };
      }
      if (
        opts.signal?.aborted ||
        (e instanceof OutboundError && (e.abortCause === 'external' || e.code === 'ABORTED')) ||
        (e instanceof ProviderError && e.code === 'ABORTED') ||
        (e as Error)?.name === 'AbortError'
      ) {
        await lease.release();
        return { ok: false, aborted: true, strategy };
      }
      await lease.release();
      return { ok: false, failure: 'error', detail: (e as Error)?.message ?? String(e), strategy };
    }

    if (opts.signal?.aborted) {
      await lease.release();
      return { ok: false, aborted: true, strategy };
    }

    if (!res.ok || !res.text) {
      await lease.release();
      return {
        ok: false,
        failure: res.failure ?? 'error',
        detail: res.detail,
        skippedReason: res.failure === 'no_keyframes' ? 'no_keyframes' : 'vlm_failed',
        strategy,
      };
    }

    const durLabel =
      typeof opts.durationSec === 'number' && Number.isFinite(opts.durationSec) ? `${Math.round(opts.durationSec)}s` : 'na';
    const detail = `video_vlm:v1 strategy=${strategy} blob=${opts.blobHash.slice(0, 8)} dur=${durLabel}`;
    const recFn = opts.recordCostFn ?? testRecordCostFn ?? recordCost;
    let recordedCost = res.costCny ?? 0;

    await lease.commitAndRelease((atMs) => {
      const entry = recFn({
        kind: 'other',
        providerId,
        modelId,
        tokensIn: res.tokensIn ?? 0,
        tokensOut: res.tokensOut ?? 0,
        ...(res.costCny !== undefined ? { cost: res.costCny } : {}),
        detail,
        at: atMs,
        recordZero: true,
      });
      recordedCost = entry.cost;
    });

    if (!customPrompt) {
      videoCachePut({
        blobHash: opts.blobHash,
        providerId,
        modelId,
        strategy,
        text: res.text,
        tokensIn: res.tokensIn ?? 0,
        tokensOut: res.tokensOut ?? 0,
        cost: recordedCost,
        cacheLimit: cfg.cacheLimit,
      });
    }

    return {
      ok: true,
      text: res.text,
      cached: false,
      strategy,
      tokensIn: res.tokensIn ?? 0,
      tokensOut: res.tokensOut ?? 0,
      cost: recordedCost,
    };
  } finally {
    await lease.release();
  }
}

// ---------------------------------------------------------------- 纯异步限并发队列（并发上限 2）+ 刹车/删段中止

const VIDEO_QUEUE_CONCURRENCY = 2;

export interface EnqueueVideoDescribeOptions {
  chatId: string;
  sessionId?: string | null;
  messageId: string;
  brakeEpoch?: BrakeEpoch;
  force?: boolean;
  strategy?: VideoCacheStrategy;
  runner?: VideoVlmRunner;
  recordCostFn?: typeof recordCost;
  /** 可选广播回调（默认通过 core/bus emit 发送全仓统一的 message_updated 事件） */
  broadcast?: (ev: { t: 'message_updated'; chatId: string; msg: MessageDto }) => void;
}

interface QueuedVideoTask {
  opts: EnqueueVideoDescribeOptions;
  controller: AbortController;
  aborted: boolean;
}

const pendingQueue: QueuedVideoTask[] = [];
const runningTasks = new Set<QueuedVideoTask>();
const idleWaiters: (() => void)[] = [];

function notifyIdleIfDone(): void {
  if (pendingQueue.length === 0 && runningTasks.size === 0) {
    while (idleWaiters.length) {
      const fn = idleWaiters.shift();
      fn?.();
    }
  }
}

function isTaskCancelled(task: QueuedVideoTask): boolean {
  const { chatId, sessionId, brakeEpoch } = task.opts;
  if (task.aborted || task.controller.signal.aborted) return true;
  if (isChatBraked(chatId, brakeEpoch) || isChatDeleting(chatId)) return true;
  if (sessionId && isSessionDeleting(sessionId)) return true;
  return false;
}

function videoAttachmentsOf(m: Message): Attachment[] {
  return (m.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('video/') || a.video === true);
}

async function runQueuedTask(task: QueuedVideoTask): Promise<void> {
  if (isTaskCancelled(task)) return;

  const { chatId, messageId, force, strategy, runner, recordCostFn, broadcast } = task.opts;
  const msg = getMessage(messageId);
  if (!msg || msg.deleted) return;
  const atts = videoAttachmentsOf(msg);
  if (!atts.length) return;

  const cfg = readVideoConfig();
  const limit = Math.min(atts.length, cfg.maxPerTurn);
  const existingTexts = Array.isArray(msg.body.videoText) ? [...msg.body.videoText] : [];
  while (existingTexts.length < atts.length) existingTexts.push('');

  const items: Record<string, unknown>[] = [];
  let doneCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < atts.length; i++) {
    if (isTaskCancelled(task)) return;
    const att = atts[i]!;
    if (i >= limit) {
      skippedCount += 1;
      items.push({ videoIndex: i, blob: att.blob, status: 'skipped', reason: 'over_count' });
      continue;
    }

    const r = await describeVideoOne({
      blobHash: att.blob,
      keyframes: att.keyframes,
      durationSec: att.durationSec,
      name: att.name,
      force,
      strategy,
      signal: task.controller.signal,
      runner,
      recordCostFn,
    });

    if (r.aborted || isTaskCancelled(task)) return;

    if (r.ok && r.text) {
      doneCount += 1;
      existingTexts[i] = `[视频：${r.text}]`;
      items.push({
        videoIndex: i,
        blob: att.blob,
        status: 'done',
        strategy: r.strategy,
        cached: Boolean(r.cached),
        tokensIn: r.tokensIn ?? 0,
        tokensOut: r.tokensOut ?? 0,
        cost: r.cost ?? 0,
      });
    } else if (r.skippedReason) {
      skippedCount += 1;
      items.push({
        videoIndex: i,
        blob: att.blob,
        status: 'skipped',
        reason: r.skippedReason,
        ...(r.detail ? { detail: r.detail } : {}),
      });
    } else {
      failedCount += 1;
      items.push({
        videoIndex: i,
        blob: att.blob,
        status: 'error',
        reason: r.failure ?? 'vlm_failed',
        ...(r.detail ? { detail: r.detail } : {}),
      });
    }
  }

  // 落库前最终复查刹车 / 删群 / 中止，绝不写脏状态
  if (isTaskCancelled(task)) return;
  const freshCheck = getMessage(messageId);
  if (!freshCheck || freshCheck.deleted) return;

  const overallStatus =
    doneCount > 0 ? 'done' : skippedCount > 0 && failedCount === 0 ? 'skipped' : 'error';

  const patched = patchMessageBody(messageId, {
    videoText: existingTexts,
    video: {
      status: overallStatus,
      done: doneCount,
      skipped: skippedCount,
      failed: failedCount,
      items,
      updatedAt: Date.now(),
    },
  });

  if (patched) {
    const wire = toMessageDtoForWire(patched);
    if (wire) {
      const ev = { t: 'message_updated' as const, chatId, msg: wire };
      if (broadcast) {
        broadcast(ev);
      } else {
        emit(ev);
      }
    }
  }
}

function pumpQueue(): void {
  while (runningTasks.size < VIDEO_QUEUE_CONCURRENCY && pendingQueue.length > 0) {
    const next = pendingQueue.shift()!;
    if (isTaskCancelled(next)) continue;
    runningTasks.add(next);
    void runQueuedTask(next)
      .catch(() => undefined)
      .finally(() => {
        runningTasks.delete(next);
        pumpQueue();
        notifyIdleIfDone();
      });
  }
  notifyIdleIfDone();
}

/**
 * 纯异步入队（立即同步返回，绝不阻塞用户发送与首轮开轮）。
 */
export function enqueueVideoDescribe(opts: EnqueueVideoDescribeOptions): { queued: boolean } {
  if (isChatBraked(opts.chatId, opts.brakeEpoch) || isChatDeleting(opts.chatId)) {
    return { queued: false };
  }
  if (opts.sessionId && isSessionDeleting(opts.sessionId)) {
    return { queued: false };
  }
  const task: QueuedVideoTask = {
    opts,
    controller: new AbortController(),
    aborted: false,
  };
  pendingQueue.push(task);
  queueMicrotask(pumpQueue);
  return { queued: true };
}

/** 中止指定 chat 的全部排队与在途视频 VLM 任务（刹车 / 删群用） */
export function abortVideoTasksForChat(chatId: string): number {
  let count = 0;
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i]!.opts.chatId === chatId) {
      pendingQueue[i]!.aborted = true;
      pendingQueue[i]!.controller.abort();
      pendingQueue.splice(i, 1);
      count += 1;
    }
  }
  for (const task of runningTasks) {
    if (task.opts.chatId === chatId) {
      task.aborted = true;
      task.controller.abort();
      count += 1;
    }
  }
  notifyIdleIfDone();
  return count;
}

/** 中止指定 session 的全部排队与在途视频 VLM 任务（删段 / 删会话用） */
export function abortVideoTasksForSession(sessionId: string): number {
  let count = 0;
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i]!.opts.sessionId === sessionId) {
      pendingQueue[i]!.aborted = true;
      pendingQueue[i]!.controller.abort();
      pendingQueue.splice(i, 1);
      count += 1;
    }
  }
  for (const task of runningTasks) {
    if (task.opts.sessionId === sessionId) {
      task.aborted = true;
      task.controller.abort();
      count += 1;
    }
  }
  notifyIdleIfDone();
  return count;
}

/** 测试辅助：等待后台视频队列清空 */
export function waitForVideoQueueIdle(): Promise<void> {
  if (pendingQueue.length === 0 && runningTasks.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    idleWaiters.push(resolve);
  });
}

export function videoTextOf(m: Message): string[] {
  return Array.isArray(m.body.videoText) ? (m.body.videoText as string[]) : [];
}
