// 识图：VLM describe（DESIGN §22，v0.7）
//
// Created by Zhili
// Executive Produced by June
//
// 一句话：图发进来 → 落盘后异步让识图模型看一眼 → 把描述写回 messages.body.imageText。
// 描述是**普通文本**，所以它能进 L1、能进摘要；但它**不进 FTS、不进 L2/L3**
// （理由是它是模型转述，可信度低于用户原话，详见 DESIGN §22.6）。
//
// 为什么不做「把图片本体塞给会话模型」（segment）：
//   会话模型得支持图片输入、图只活在这一轮、滚出 L1 窗口就等于从记忆里消失、
//   换模型之后历史的图全部失效。describe 把图变成文本，整条记忆链一行都不用改。
import fs from 'node:fs';
import {
  getMessage,
  getProvider,
  getSetting,
  setSetting,
  patchMessageBody,
} from './repo.js';
import type { Message } from './types.js';
import { isVisionMode, type VisionMode, type VisionDropReason } from './visionmode.js';
import { resolveBlob } from '../media/blobs.js';
import { adapterFor, providerConfig } from '../providers/index.js';
import { ProviderError } from '../providers/types.js';
import { recordCost } from './cost.js';
import { checkBackgroundBudget } from './daily-budget.js';
import { OutboundError, outboundJson, sanitizeErrorText } from './outbound.js';
import { getDb } from '../db/index.js';

// ---------------------------------------------------------------- 配置

export interface VisionConfig {
  /**
   * ★ v0.21：全局四档。`enabled` 保留为派生值（mode !== 'off'），兼容老设置页/老调用点。
   */
  mode: VisionMode;
  /** 每 turn 最多带几张原图（self/both 用；4 默认，1~8） */
  inlinePerTurn: number;
  /**
   * ★ v0.21.14：图「活几轮」的窗口档位。
   *   `0` = 只当前轮 / `1` = 当前 + 上一轮（默认，和 v0.21 现状一致） / `2` = 再往前一轮。
   *   ★ 只影响「选图窗口」，不影响摘要锚点 —— 锚点永远由 `summarize.ts` 决定。
   */
  windowTurns: number;
  enabled: boolean;
  provider_id: string | null;
  model_id: string | null;
  /** 每轮最多识几张（默认 3）。超了就给「已达上限」占位，不再花钱 */
  maxPerTurn: number;
  /** 留空用内置 prompt */
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
  /** 缓存条数上限，满了删最旧（照 hub 的口径） */
  cacheLimit: number;
}

export const DEFAULT_VISION: VisionConfig = {
  mode: 'off',
  inlinePerTurn: 4,
  windowTurns: 1,
  enabled: false,
  provider_id: null,
  model_id: null,
  maxPerTurn: 3,
  prompt: '',
  maxTokens: 400,
  timeoutMs: 30000,
  cacheLimit: 500,
};

/** 带原图的张数上限（设置里的范围） */
export const INLINE_PER_TURN_MIN = 1;
export const INLINE_PER_TURN_MAX = 50;
/** 单张原图透传上限（磁盘字节）：20 MiB */
export const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
/** 每 turn 视觉 parts 总字节上限：64 MiB，按 base64 后口径 */
export const MAX_INLINE_TOTAL_BYTES = 64 * 1024 * 1024;
/** 降级描述的 VLM 额度（不占 maxPerTurn） */
export const MAX_DEGRADED_DESCRIBE_PER_TURN = 30;
/** 识图窗口允许档位（0..5，默认 1 守住防重复读） */
export const VISION_WINDOW_TURNS_ALLOWED = [0, 1, 2, 3, 4, 5] as const;
/** 后台 VLM 每轮上限范围 */
export const VISION_MAX_PER_TURN_MIN = 1;
export const VISION_MAX_PER_TURN_MAX = 50;
/** 后台 VLM 最大输出 tokens 范围 */
export const VISION_MAX_TOKENS_MIN = 64;
export const VISION_MAX_TOKENS_MAX = 8192;
/** 后台 VLM 超时范围（毫秒） */
export const VISION_TIMEOUT_MS_MIN = 3_000;
export const VISION_TIMEOUT_MS_MAX = 300_000;
/** 允许透传的图片格式（HEIC 等一律走「格式不支持」占位） */
export const INLINE_MIME_ALLOW = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function parseVisionWindowTurns(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  return Number.isInteger(n) && (VISION_WINDOW_TURNS_ALLOWED as readonly number[]).includes(n) ? n : fallback;
}

const SETTING_KEY = 'vision.config';

/**
 * 内置 prompt —— 只要三件事。
 *
 * ★ 不照搬 hub 的「表情包 / 二次元 / 情绪词」三段结构：那是为它自己的渲染格式定的，
 *   podchat 没有「发表情包」这个概念。
 * ★ 第 3 条是重点：用户发报错截图问「这啥意思」，**抄出报错原文**比描述
 *   「一个黑色窗口里有几行文字」有用得多。
 * ★ 「看不清就说看不清」是全篇最要紧的一句：它是防幻觉的最后一道闸。
 */
export const DEFAULT_VISION_PROMPT =
  '用中文描述这张图片的内容。规则：\n' +
  '1. 看不清的地方就说看不清，不要猜。\n' +
  '2. 尽量简短，一两句话，不超过 100 字。\n' +
  '3. 如果图中有文字（截图、报错、代码、表格），请先原样抄下来，再描述画面。';

export function readVisionConfig(): VisionConfig {
  const row = getSetting(SETTING_KEY);
  if (!row?.plain) return { ...DEFAULT_VISION };
  try {
    const parsed = JSON.parse(row.plain) as Partial<VisionConfig> & { enabled?: boolean };
    /**
     * ★ v0.21 迁移：老配置没有 `mode` 时按 `enabled` 推导（true→vlm，false→off）。
     *   存量消息的渲染不变；新图在 off 档的占位会从「未配置识图模型」变成「识图已关闭」——
     *   这是有意区分「用户主动关」和「没配」，写进 CHANGELOG。
     * ★ 反过来：`mode` 存在时 `enabled` 一律由它派生，避免两级开关打架。
     */
    const mode: VisionMode = isVisionMode(parsed.mode) ? parsed.mode : parsed.enabled ? 'vlm' : 'off';
    const inlinePerTurn = Math.min(
      INLINE_PER_TURN_MAX,
      Math.max(INLINE_PER_TURN_MIN, Number(parsed.inlinePerTurn ?? DEFAULT_VISION.inlinePerTurn) || DEFAULT_VISION.inlinePerTurn),
    );
    return {
      ...DEFAULT_VISION,
      ...parsed,
      mode,
      inlinePerTurn,
      /**
       * ★ v0.21.14：缺省 / 坏值一律回落到 1（= 现状语义）。
       *   `0` 是**合法值**（只当前轮），所以不能用 `|| 默认值` 那种写法 —— 那会把 0 吞掉。
       */
      windowTurns: parseVisionWindowTurns(parsed.windowTurns, DEFAULT_VISION.windowTurns),
      enabled: mode !== 'off',
      maxPerTurn: Math.min(VISION_MAX_PER_TURN_MAX, Math.max(VISION_MAX_PER_TURN_MIN, Number(parsed.maxPerTurn ?? DEFAULT_VISION.maxPerTurn) || 3)),
      maxTokens: Math.min(VISION_MAX_TOKENS_MAX, Math.max(VISION_MAX_TOKENS_MIN, Number(parsed.maxTokens ?? DEFAULT_VISION.maxTokens) || 400)),
      timeoutMs: Math.min(VISION_TIMEOUT_MS_MAX, Math.max(VISION_TIMEOUT_MS_MIN, Number(parsed.timeoutMs ?? DEFAULT_VISION.timeoutMs) || 30000)),
      cacheLimit: Math.max(1, Number(parsed.cacheLimit ?? DEFAULT_VISION.cacheLimit) || 500),
    };
  } catch {
    // 配置坏了不炸主流程：当没配处理
    return { ...DEFAULT_VISION };
  }
}

export function writeVisionConfig(patch: Partial<VisionConfig> & { enabled?: boolean }): VisionConfig {
  const cur = readVisionConfig();
  /**
   * `mode` 是唯一真源：
   *   - 传 mode → 以它为准，enabled 派生；
   *   - 只传 enabled（老设置页/老调用点）→ 映射成 vlm / off。
   */
  let mode: VisionMode = isVisionMode(patch.mode) ? patch.mode : cur.mode;
  if (!isVisionMode(patch.mode) && patch.enabled !== undefined) mode = patch.enabled ? 'vlm' : 'off';
  const next: VisionConfig = {
    ...cur,
    ...patch,
    mode,
    enabled: mode !== 'off',
    inlinePerTurn: Math.min(
      INLINE_PER_TURN_MAX,
      Math.max(INLINE_PER_TURN_MIN, Number(patch.inlinePerTurn ?? cur.inlinePerTurn) || cur.inlinePerTurn),
    ),
    windowTurns: parseVisionWindowTurns(patch.windowTurns, cur.windowTurns),
    // 这几个不能靠 patch 传成 0 / 负数，且受上界夹紧
    maxPerTurn: Math.min(VISION_MAX_PER_TURN_MAX, Math.max(VISION_MAX_PER_TURN_MIN, Number(patch.maxPerTurn ?? cur.maxPerTurn) || cur.maxPerTurn)),
    maxTokens: Math.min(VISION_MAX_TOKENS_MAX, Math.max(VISION_MAX_TOKENS_MIN, Number(patch.maxTokens ?? cur.maxTokens) || cur.maxTokens)),
    timeoutMs: Math.min(VISION_TIMEOUT_MS_MAX, Math.max(VISION_TIMEOUT_MS_MIN, Number(patch.timeoutMs ?? cur.timeoutMs) || cur.timeoutMs)),
    cacheLimit: Math.max(1, Number(patch.cacheLimit ?? cur.cacheLimit) || cur.cacheLimit),
  };
  setSetting(SETTING_KEY, { plain: JSON.stringify(next) });
  return next;
}

/** 配置是否可用（有 provider + model + enabled） */
export function visionReady(cfg: VisionConfig = readVisionConfig()): cfg is VisionConfig & { provider_id: string; model_id: string } {
  return !!(cfg.mode !== 'off' && cfg.provider_id && cfg.model_id && getProvider(cfg.provider_id));
}

// ---------------------------------------------------------------- 缓存

export interface CacheEntry {
  blob_hash: string;
  model_id: string;
  provider_id: string | null;
  text: string;
  tokens_in: number;
  tokens_out: number;
  cost: number;
  created_at: number;
  last_hit_at: number | null;
  hits: number;
}

/**
 * 查缓存。
 * ★ 键是 (blob_hash, model_id) —— 比 hub 多一个 model 维度。
 *   hub 明确写了「切模型也不重看，同一张图换模型仍吃旧描述」；
 *   在 podchat 里换更强的模型时旧描述会永远不更新，所以键里带 model。
 */
export function cacheGet(blobHash: string, modelId: string): CacheEntry | null {
  try {
    const row = getDb()
      .prepare('SELECT * FROM vision_cache WHERE blob_hash = ? AND model_id = ?')
      .get(blobHash, modelId) as unknown as CacheEntry | undefined;
    if (!row) return null;
    // 命中即记分（和记忆那套一个口径）
    getDb().prepare('UPDATE vision_cache SET hits = hits + 1, last_hit_at = ? WHERE blob_hash = ? AND model_id = ?').run(
      Date.now(),
      blobHash,
      modelId,
    );
    return row;
  } catch {
    // 表还没建（schema_v5 没跑）→ 当没缓存，不影响识图本身
    return null;
  }
}

/**
 * 写缓存 + 淘汰。
 *
 * ★ **失败不要调这个函数**（DESIGN §22.4）：识别失败/超时/模型不支持都不入缓存，
 *   否则那张图永远识别不了 —— 这是 hub 明确做对的一条，照抄。
 */
export function cachePut(entry: {
  blobHash: string;
  modelId: string;
  providerId: string | null;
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
      `INSERT INTO vision_cache (blob_hash, model_id, provider_id, text, tokens_in, tokens_out, cost, created_at, last_hit_at, hits)
       VALUES (?,?,?,?,?,?,?,?,NULL,0)
       ON CONFLICT(blob_hash, model_id) DO UPDATE SET
         text=excluded.text, provider_id=excluded.provider_id,
         tokens_in=excluded.tokens_in, tokens_out=excluded.tokens_out,
         cost=excluded.cost, created_at=excluded.created_at`,
    ).run(entry.blobHash, entry.modelId, entry.providerId, entry.text, entry.tokensIn, entry.tokensOut, entry.cost, now);

    // 淘汰：按插入顺序删最旧（hub 的 cacheLimit 口径）
    const n = (db.prepare('SELECT COUNT(*) AS n FROM vision_cache').get() as { n: number }).n;
    if (n > entry.cacheLimit) {
      db.prepare(
        'DELETE FROM vision_cache WHERE rowid IN (SELECT rowid FROM vision_cache ORDER BY created_at ASC LIMIT ?)',
      ).run(n - entry.cacheLimit);
    }
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

export function cacheStats(): { entries: number; hits: number; cost: number } {
  try {
    const r = getDb()
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hits),0) AS h, COALESCE(SUM(cost),0) AS c FROM vision_cache')
      .get() as { n: number; h: number; c: number };
    return { entries: r.n, hits: r.h, cost: r.c };
  } catch {
    return { entries: 0, hits: 0, cost: 0 };
  }
}

export function cacheClear(): number {
  try {
    const r = getDb().prepare('DELETE FROM vision_cache').run();
    return Number(r.changes);
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------- 调模型

export type DescribeFailure = 'no_config' | 'not_image' | 'read_failed' | 'too_many' | 'error' | 'timeout';

export interface DescribeResult {
  ok: boolean;
  text?: string;
  cached?: boolean;
  failure?: DescribeFailure;
  detail?: string;
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
}

/** 从 blob 里读出图片字节 + 实际 mime */
function readImageBytes(blobHash: string): { bytes: Buffer; mime: string } | null {
  const found = resolveBlob(blobHash, 'full');
  if (!found) return null;
  try {
    return { bytes: fs.readFileSync(found.path), mime: found.mime };
  } catch {
    return null;
  }
}

/**
 * 让识图模型看一张图。**不写缓存、不写库** —— 那是调用方的事（这样重试路径可以复用）。
 *
 * ★ v0.13：`opts.prompt` 可以覆盖 prompt（表情起名用）。
 *
 *   **传了 prompt 就绕过缓存**。理由是缓存键只有 `blobHash + modelId` ——
 *   同一个模型、同一张图，识图 prompt 和起名 prompt 会命中同一条缓存，
 *   拿到的是「这张图显示了一个…」而不是 `[鲸鱼娘点头]`。
 *   缓存键里加 prompt 哈希也行，但那样每换一次 prompt 就多一份缓存，
 *   而起名是低频操作（用户点一次「让 AI 起名」），不值得为它扩缓存维度。
 */
export async function callVision(
  blobHash: string,
  opts: { force?: boolean; prompt?: string; signal?: AbortSignal } = {},
): Promise<DescribeResult> {
  const cfg = readVisionConfig();
  if (!visionReady(cfg)) return { ok: false, failure: 'no_config' };

  const customPrompt = String(opts.prompt ?? '').trim();
  const usePrompt = customPrompt || cfg.prompt?.trim() || DEFAULT_VISION_PROMPT;

  if (!opts.force && !customPrompt) {
    const hit = cacheGet(blobHash, cfg.model_id);
    if (hit) return { ok: true, text: hit.text, cached: true, tokensIn: hit.tokens_in, tokensOut: hit.tokens_out, cost: hit.cost };
  }

  const img = readImageBytes(blobHash);
  if (!img) return { ok: false, failure: 'read_failed' };
  if (!img.mime.startsWith('image/')) return { ok: false, failure: 'not_image' };

  let prov;
  try {
    prov = providerConfig(cfg.provider_id);
  } catch (e) {
    return { ok: false, failure: 'error', detail: (e as Error).message };
  }

  const visionBgBudget = checkBackgroundBudget(cfg.provider_id, 'vision');
  if (!visionBgBudget.allowed) {
    return { ok: false, failure: 'error', detail: visionBgBudget.code };
  }

  // mock provider 走一条不联网的快路径（验收不依赖真 key）
  if (prov.kind === 'mock') {
    const text = `mock 识图：${img.mime}，${Math.round(img.bytes.length / 1024)}KB 的图片内容。`;
    return { ok: true, text, cached: false, tokensIn: 850, tokensOut: 24, cost: 0 };
  }

  const dataUrl = `data:${img.mime};base64,${img.bytes.toString('base64')}`;
  const secrets = prov.apiKey ? [prov.apiKey] : [];

  if (prov.kind === 'anthropic' || prov.kind === 'gemini' || prov.kind === 'ollama') {
    let raw = '';
    let tokensIn = 0;
    let tokensOut = 0;
    try {
      const stream = adapterFor(prov.kind).stream(
        {
          model: cfg.model_id,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: usePrompt },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            },
          ],
          params: { max_tokens: cfg.maxTokens }, // 绝不传 reasoning:'off'，防 Gemini 2.5 Pro / 4 报 400
          signal: opts.signal,
          purpose: 'vision',
          timeoutMs: cfg.timeoutMs,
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
      return {
        ok: true,
        text: clean.slice(0, 1000),
        cached: false,
        tokensIn,
        tokensOut,
      };
    } catch (e) {
      if (e instanceof OutboundError) {
        if (e.abortCause === 'external' || e.code === 'ABORTED') throw e;
        if (e.abortCause === 'timeout' || e.code === 'TIMEOUT') {
          return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
        }
        return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
      }
      if (e instanceof ProviderError) {
        if (e.code === 'ABORTED' || opts.signal?.aborted) throw e;
        if (e.code === 'TIMEOUT' || /timeout|abort/i.test(e.message)) {
          return { ok: false, failure: 'timeout', detail: sanitizeErrorText(e.message, secrets) };
        }
        return { ok: false, failure: 'error', detail: sanitizeErrorText(e.message, secrets) };
      }
      if (opts.signal?.aborted) {
        const abortErr = new Error('出站请求已中止');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const msg = (e as Error)?.message ?? String(e);
      const isTimeout = (e as Error)?.name === 'AbortError' || /timeout|abort/i.test(msg);
      return { ok: false, failure: isTimeout ? 'timeout' : 'error', detail: sanitizeErrorText(msg, secrets) };
    }
  }

  const base = prov.baseUrl.replace(/\/+$/, '');
  const url = /\/chat\/completions$/.test(base) ? base : /\/v\d+(\.\d+)?$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;

  const body = {
    model: cfg.model_id,
    max_tokens: cfg.maxTokens,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: usePrompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
  };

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
        body: JSON.stringify(body),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      {
        purpose: 'vision',
        providerId: prov.id,
        providerKind: prov.kind,
        timeoutMs: cfg.timeoutMs,
        redactSecrets: secrets,
      },
    );
    if (!res.ok) {
      return { ok: false, failure: 'error', detail: `HTTP ${res.status} ${sanitizeErrorText(res.text.slice(0, 160), secrets)}` };
    }
    const json = res.json ?? {};
    const raw = json.choices?.[0]?.message?.content;
    // 有的兼容端点会回 content 数组（多模态输出），这里两种都收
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
      text: clean.slice(0, 1000),
      cached: false,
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
    if (opts.signal?.aborted) {
      const abortErr = new Error('出站请求已中止');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const isAbort = (e as Error).name === 'AbortError' || /abort/i.test((e as Error).message ?? '');
    return { ok: false, failure: isAbort ? 'timeout' : 'error', detail: sanitizeErrorText((e as Error).message, secrets) };
  }
}

// ---------------------------------------------------------------- 占位文案

/**
 * 失败形态要长得不一样，否则排查时只能干瞪眼（DESIGN §22.7）。
 */
export function placeholderFor(failure: DescribeFailure, cfg: VisionConfig, detail?: string): string {
  switch (failure) {
    case 'no_config':
      return '[图片：未配置识图模型]';
    case 'too_many':
      return `[图片：本图未识别（本轮已达 ${cfg.maxPerTurn} 张上限）]`;
    case 'not_image':
      return '[附件：不是图片]';
    case 'read_failed':
      return '[图片：读不到文件，可能已被清理]';
    case 'timeout':
      return '[图片：识别超时，可点重试]';
    case 'error':
    default:
      return `[图片：识别失败${detail ? `（${detail.slice(0, 40)}）` : ''}]`;
  }
}

/** 动图要如实说明只看了第一帧（DESIGN §22.8） */
export function isAnimated(mime: string): boolean {
  return mime === 'image/gif' || mime === 'image/webp';
}

// ---------------------------------------------------------------- v0.21 占位文案

/** 这张图真的随本条消息发出去了 */
export const ATTACHED_IMAGE_TEXT = '[图片：原图已随这条消息给你]';

/**
 * ★ v0.21：L1 里「这张图为什么看不到/没带」的统一文案（按**图**的命运，不按档）。
 *   共享产物（导出/摘要）**不走这里**——它们只按 `imageText` 给中性文案，
 *   不能出现「你的模型读不到」这种单 agent 视角。
 */
export function visionPlaceholder(reason?: VisionDropReason): string {
  switch (reason) {
    case 'over_size':
      return '[图片：超过 4 MiB 上限，没带原图]';
    case 'over_count':
      return '[图片：超出本轮带图张数，没带原图]';
    case 'over_bytes':
      return '[图片：超出本轮带图总字节，没带原图]';
    case 'unsupported_format':
      return '[图片：格式不支持（如 HEIC），请让用户转成 PNG/JPEG]';
    case 'rejected':
      return '[图片：原图发送被模型拒了]';
    case 'expired':
      return '[图片：较早轮次的图片，原图已不在当前上下文]';
    /**
     * ★ v0.21.14：**不许写「调 view_image」**—— step 1 上线时这个工具还不存在，
     *   提前承诺能力就是自己造一个新谎（小克评审原话）。
     *   等 §B 的工具落地之后，这一句才改成「要看就调 view_image」。
     */
    case 'out_of_context':
      return '[图片：这张图已经滑出上下文的原文窗口了，原图没带过来]';
    case 'no_vision':
      return '[图片：当前模型读不到图，识图也没开]';
    case 'vlm_failed':
      return '[图片：识图失败，没拿到描述]';
    case 'describe_unavailable':
      return '[图片：没带原图，识图也没开，这张看不到]';
    case 'no_config':
      return '[图片：未配置识图模型]';
    case 'off':
      return '[图片：识图已关闭]';
    default:
      return '[图片]';
  }
}

// ---------------------------------------------------------------- 落盘后触发

/**
 * 给一条消息上的所有图片做识图，把结果写回 `body.imageText`。
 *
 * ★ 调用时机：`appendMessage()` 之后（DESIGN §22.2）。
 *   不在上传时做 —— 那时图片还没挂到任何消息上，失败没有挂载点可以回写状态、也没法重试。
 *
 * ★ 每张图独立判重（同一张图只描述一次，靠缓存），但**每轮最多 N 张**：
 *   一次贴 20 张图会把月度额度打穿，所以超出的直接给「已达上限」占位。
 */
/**
 * ★★ v0.13.1：**这些 kind 不该被识图**。
 *
 *   判断依据不是「有没有图」，而是「**文本是不是已经是权威描述**」。
 *
 *   `sticker`：用户上传表情时已经亲手写过描述（label），那张图是给人看的，
 *   模型只需要 label。再让 VLM 看一遍是三重浪费：
 *     ① 花一次 VLM 的钱；
 *     ② 占用「每轮 3 张」的额度，把真正需要识图的照片挤掉（**这个最坏**）；
 *     ③ VLM 转述会写回 `body.imageText`，而 `renderMessageText` 会把它拼在正文前 ——
 *        agent 于是看到「你说的描述 + 一句模型转述」，两种可信度的东西混在一起。
 *
 *   ★ 这个判断必须放在 `describeAttachments` **里面**，不能只在调用方判。
 *     以前只有 `orchestrator` 用「有没有 image 附件」判，于是：
 *       · 自动路径确实不会碰表情（发表情时前端只传 stickerId，没有 attachments）
 *       · 但**气泡上的「重试识图」按钮**（`POST /api/messages/:id/describe`）不判 kind，
 *         点了就会给表情跑 VLM 并写回 imageText —— 实测复现过。
 */
export const VLM_SKIP_KINDS = new Set(['sticker']);

export async function describeAttachments(
  messageId: string,
  opts: { force?: boolean; budget?: { remaining: number }; signal?: AbortSignal } = {},
): Promise<{ described: number; cached: number; failed: number; placeholders: string[]; skipped?: string }> {
  const msg = getMessage(messageId);
  if (!msg) return { described: 0, cached: 0, failed: 0, placeholders: [] };
  // ★ 按 kind 拦，比按「有没有附件」拦更稳：它挡的是语义，不是数据形状
  if (VLM_SKIP_KINDS.has(msg.kind)) {
    return { described: 0, cached: 0, failed: 0, placeholders: [], skipped: msg.kind };
  }
  const atts = (msg.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/'));
  if (!atts.length) return { described: 0, cached: 0, failed: 0, placeholders: [] };

  const cfg = readVisionConfig();
  const visionBgBudget = checkBackgroundBudget(cfg.provider_id, 'vision');
  if (!visionBgBudget.allowed) {
    return { described: 0, cached: 0, failed: 0, placeholders: [], skipped: 'daily_budget_exceeded' };
  }
  const out: string[] = [];
  let described = 0;
  let cached = 0;
  let failed = 0;
  let spent = 0;

  for (const att of atts) {
    if (opts.signal?.aborted) {
      throw new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' });
    }
    const animated = isAnimated(att.mime ?? '');
    // 本轮预算（不传就按配置的上限）
    const cap = opts.budget?.remaining ?? cfg.maxPerTurn;
    if (!opts.force && spent >= cap) {
      out.push(withAnimated(placeholderFor('too_many', cfg), animated));
      failed++;
      continue;
    }

    const r = await callVision(att.blob, { force: opts.force, signal: opts.signal });
    if (r.ok && r.text) {
      spent++;
      if (r.cached) cached++;
      else described++;
      // 缓存里已经存过的不再写一次（callVision 命中时直接返回，不重复落库）
      if (!r.cached) {
        const cost = recordCost({
          kind: 'vision',
          providerId: cfg.provider_id,
          modelId: cfg.model_id,
          tokensIn: r.tokensIn ?? 0,
          tokensOut: r.tokensOut ?? 0,
          detail: `vision ${att.blob.slice(0, 8)}`,
        }).cost;
        cachePut({
          blobHash: att.blob,
          modelId: cfg.model_id!,
          providerId: cfg.provider_id,
          text: r.text,
          tokensIn: r.tokensIn ?? 0,
          tokensOut: r.tokensOut ?? 0,
          cost,
          cacheLimit: cfg.cacheLimit,
        });
      }
      out.push(withAnimated(`[图片：${r.text}]`, animated));
    } else {
      failed++;
      out.push(withAnimated(placeholderFor(r.failure ?? 'error', cfg, r.detail), animated));
    }
  }

  patchMessageBody(messageId, { imageText: out });
  return { described, cached, failed, placeholders: out };
}

function withAnimated(text: string, animated: boolean): string {
  return animated ? text.replace(/\]$/, '（动图仅识别第一帧）]') : text;
}

/** 从消息上取描述（L1 渲染 / 前端气泡都用它） */
export function imageTextOf(m: Message): string[] {
  return Array.isArray(m.body.imageText) ? (m.body.imageText as string[]) : [];
}

// ---------------------------------------------------------------- 按图懒跑（v0.21 self 档）

/**
 * ★ v1.11.0（R3a）：引用计数单飞表。
 *   - 键 = `blobHash::provider_id::model_id`（隔离不同 provider 配置）
 *   - 底层独立持 `controller`，不绑任一调用方外部信号
 *   - 等待者通过 raceWithAbort 脱身并幂等 waiters--；归零时先置 closed=true 按身份摘表再 abort 底层
 *   - 建好即挂 promise.catch(noop) 杜绝归零 abort 产生 unhandledRejection
 */
interface InflightVision {
  controller: AbortController;
  promise: Promise<DescribeResult>;
  waiters: number;
  closed: boolean;
}

const inflightDescribe = new Map<string, InflightVision>();

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * 给**一张图**跑识图并写回 `body.imageText[imageIndex]`。
 *
 * ★ v0.21：self 档的懒跑要按图补（同一条消息 5 张，可能只补第 5 张），
 *   所以不能再用 `describeAttachments` 那种「整段覆盖」的写法。
 * ★ 空位语义：`imageText[i]` 空串/缺项 = 这张还没描述。
 */
export async function describeOne(
  messageId: string,
  imageIndex: number,
  opts: { force?: boolean; budget?: { remaining: number }; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; text?: string; cached?: boolean; failure?: DescribeFailure; detail?: string }> {
  if (opts.signal?.aborted) {
    throw new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' });
  }
  const msg = getMessage(messageId);
  if (!msg) return { ok: false, failure: 'read_failed' };
  if (VLM_SKIP_KINDS.has(msg.kind)) return { ok: false, failure: 'not_image' };
  const atts = (msg.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/'));
  const att = atts[imageIndex];
  if (!att) return { ok: false, failure: 'not_image' };

  const cfg = readVisionConfig();
  if (!visionReady(cfg)) return { ok: false, failure: 'no_config' };

  const key = `${att.blob}::${cfg.provider_id}::${cfg.model_id}`;
  let joinedExisting = false;
  let entry = inflightDescribe.get(key);
  if (entry && !entry.closed && !opts.force) {
    entry.waiters += 1;
    joinedExisting = true;
  } else {
    const controller = new AbortController();
    const created: InflightVision = {
      controller,
      promise: Promise.resolve({ ok: false, failure: 'error' }),
      waiters: 1,
      closed: false,
    };
    created.promise = (async () => {
      const r = await callVision(att.blob, { force: opts.force, signal: controller.signal });
      if (controller.signal.aborted) {
        throw new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' });
      }
      if (!r.ok || !r.text) return r;
      // 命中缓存的不再记账/落缓存；被中止绝不记账/落缓存
      let cost = r.cost ?? 0;
      if (!r.cached) {
        cost = recordCost({
          kind: 'vision',
          providerId: cfg.provider_id,
          modelId: cfg.model_id,
          tokensIn: r.tokensIn ?? 0,
          tokensOut: r.tokensOut ?? 0,
          detail: `vision ${att.blob.slice(0, 8)}`,
        }).cost;
        cachePut({
          blobHash: att.blob,
          modelId: cfg.model_id!,
          providerId: cfg.provider_id,
          text: r.text,
          tokensIn: r.tokensIn ?? 0,
          tokensOut: r.tokensOut ?? 0,
          cost,
          cacheLimit: cfg.cacheLimit,
        });
      }
      return r;
    })().finally(() => {
      created.closed = true;
      if (inflightDescribe.get(key) === created) inflightDescribe.delete(key);
    });
    // ★ 兜底吞掉归零 abort 产生的拒绝，杜绝 unhandledRejection
    created.promise.catch(() => undefined);
    inflightDescribe.set(key, created);
    entry = created;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry!.waiters = Math.max(0, entry!.waiters - 1);
    if (entry!.waiters === 0 && !entry!.closed) {
      entry!.closed = true;
      if (inflightDescribe.get(key) === entry) inflightDescribe.delete(key);
      entry!.controller.abort();
    }
  };

  try {
    const r = await raceWithAbort(entry.promise, opts.signal);
    if (opts.signal?.aborted) {
      throw new OutboundError('ABORTED', '识图已中止', { retryable: false, abortCause: 'external' });
    }
    if (r.ok && r.text) {
      // ★ 每个未中止等待者各自填空位，不整段覆盖（别的图可能已经描述过）
      const fresh = getMessage(messageId);
      const list = Array.isArray(fresh?.body.imageText) ? [...(fresh!.body.imageText as string[])] : [];
      while (list.length < atts.length) list.push('');
      list[imageIndex] = withAnimated(`[图片：${r.text}]`, isAnimated(att.mime ?? ''));
      patchMessageBody(messageId, { imageText: list });
    }
    return joinedExisting && r.ok ? { ...r, cached: true } : r;
  } finally {
    release();
  }
}

/** 后台异步跑，不阻塞主流程（失败吞掉，占位已经写进去了） */
export function describeInBackground(messageId: string): void {
  const cfg = readVisionConfig();
  if (!visionReady(cfg)) {
    // 没配就别开线程：直接写占位，让用户知道「这张图没被看过」
    const msg = getMessage(messageId);
    const atts = (msg?.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/'));
    if (atts.length) {
      patchMessageBody(
        messageId,
        { imageText: atts.map((a) => withAnimated(placeholderFor('no_config', cfg), isAnimated(a.mime ?? ''))) },
      );
    }
    return;
  }
  void describeAttachments(messageId).catch(() => undefined);
}
