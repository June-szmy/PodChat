// 多候选生图编排与 generate_image 工具（v1.20.0 批 1）
//
// Created by Zhili
// Executive Produced by June
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDirs } from '../config.js';
import { keyring } from '../crypto/envelope.js';
import { writeBlob } from '../media/upload.js';
import { providerConfig, VaultLockedError } from '../providers/config.js';
import {
  generateImage,
  ImageGenError,
  resolveImageProtocol,
  type ImageGenProtocolSetting,
} from '../providers/imagegen.js';
import type { ToolSchema } from '../providers/types.js';
import { isChatBraked, isChatDeleting, type BrakeEpoch } from './brake-control.js';
import { emit } from './bus.js';
import { emitUnread } from './unread-events.js';
import { readFx, recordCost, toStored, type LedgerEntry } from './cost.js';
import { acquireImageGenLease, budgetNowMs, queryDailyUsage, readDailyBudgetConfig } from './daily-budget.js';
import { toMessageDtoForWire } from './dto.js';
import { notifyExtMessageFinalized } from './ext-events.js';
import { appendMessage, getChat, getProvider, getSetting, nextAttemptIdx, setSetting } from './repo.js';
import { shortRef } from './viewimage.js';

const SETTING_KEY = 'imagegen.config';

export const IMAGE_GEN_PROTOCOLS = ['auto', 'openai', 'gemini_generate', 'gemini_imagen'] as const;
export const IMAGE_GEN_SIZES = ['1024x1024', '1536x1024', '1024x1536', '1792x1024', '1024x1792'] as const;
export const IMAGE_GEN_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export const IMAGE_GEN_QUALITIES = ['auto', 'low', 'medium', 'high', 'standard', 'hd'] as const;

export type ImageGenSize = (typeof IMAGE_GEN_SIZES)[number];
export type ImageGenAspectRatio = (typeof IMAGE_GEN_ASPECT_RATIOS)[number];
export type ImageGenQuality = (typeof IMAGE_GEN_QUALITIES)[number];

export const IMAGE_GEN_LIMITS = {
  maxCandidates: 16,
  timeoutMsMin: 10_000,
  timeoutMsMax: 300_000,
  maxPerTurnMin: 1,
  maxPerTurnMax: 4,
  maxPerDayMin: 0,
  maxPerDayMax: 500,
  maxCostCny: 1000,
  maxPromptChars: 2000,
  maxNoteChars: 80,
} as const;

const CANDIDATE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface ImageGenCandidate {
  key: string;
  note: string;
  enabled: boolean;
  provider_id: string;
  model_id: string;
  protocol: ImageGenProtocolSetting;
  defaultSize: ImageGenSize;
  aspectRatio: ImageGenAspectRatio;
  quality: ImageGenQuality;
  estimatedCostCny: number;
  priceCurrency: 'CNY' | 'USD' | null;
}

export interface ImageGenConfig {
  enabled: boolean;
  defaultModelKey: string | null;
  timeoutMs: number;
  maxPerTurn: number;
  maxPerDay: number;
  candidates: ImageGenCandidate[];
}

export const DEFAULT_IMAGEGEN: ImageGenConfig = {
  enabled: false,
  defaultModelKey: null,
  timeoutMs: 90_000,
  maxPerTurn: 2,
  maxPerDay: 20,
  candidates: [],
};

export interface ImageGenCandidateStatus {
  key: string;
  enabled: boolean;
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
  unpriced: boolean;
}

export interface ImageGenGlobalStatus {
  configured: boolean;
  vaultLocked: boolean;
  ready: boolean;
  hasUnpriced: boolean;
  readyCandidateKeys: string[];
  candidateStatuses: ImageGenCandidateStatus[];
}

// ---------------------------------------------------------------- 双门禁测试钩子

interface ImageGenTestHooks {
  recordCost?: (entry: LedgerEntry) => { cost: number; priced: boolean };
  beforePersist?: () => void | Promise<void>;
}

let testHooks: ImageGenTestHooks | null = null;

export function setImageGenTestHooksForTest(hooks: ImageGenTestHooks | null): void {
  if (process.env.PODCHAT_TEST !== '1') {
    throw new Error('setImageGenTestHooksForTest 仅在 PODCHAT_TEST=1 下可用');
  }
  testHooks = hooks;
}

// ---------------------------------------------------------------- 静态工具基础定义与动态 Schema

export const IMAGE_GEN_TOOLS: ToolSchema[] = [
  {
    name: 'generate_image',
    description: '调用生图模型生成一张图片并直接发到当前对话。仅在用户明确需要配图/画图时使用。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述（主体、构图、风格、光线等），必填，上限 2000 字' },
        size: {
          type: 'string',
          enum: [...IMAGE_GEN_SIZES],
          description: '可选分辨率（OpenAI 协议生效）',
        },
        aspect_ratio: {
          type: 'string',
          enum: [...IMAGE_GEN_ASPECT_RATIOS],
          description: '可选画幅比例（Gemini/Imagen 协议生效）',
        },
      },
      required: ['prompt'],
    },
  },
];

export function isImageGenTool(name: string): boolean {
  return name === 'generate_image';
}

// ---------------------------------------------------------------- 配置读写与原子校验

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clampInt(n: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeNote(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, IMAGE_GEN_LIMITS.maxNoteChars);
}

function isOneOf<T extends string>(val: unknown, list: readonly T[]): val is T {
  return typeof val === 'string' && (list as readonly string[]).includes(val);
}

function normalizeCandidateRead(raw: unknown): ImageGenCandidate | null {
  if (!isPlainObject(raw)) return null;
  const key = String(raw.key ?? '').trim();
  const provider_id = String(raw.provider_id ?? '').trim();
  const model_id = String(raw.model_id ?? '').trim().slice(0, 128);
  if (!CANDIDATE_KEY_RE.test(key) || !provider_id || !model_id) return null;
  const cost = Number(raw.estimatedCostCny ?? 0);
  return {
    key,
    note: sanitizeNote(raw.note),
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    provider_id,
    model_id,
    protocol: isOneOf(raw.protocol, IMAGE_GEN_PROTOCOLS) ? raw.protocol : 'auto',
    defaultSize: isOneOf(raw.defaultSize, IMAGE_GEN_SIZES) ? raw.defaultSize : '1024x1024',
    aspectRatio: isOneOf(raw.aspectRatio, IMAGE_GEN_ASPECT_RATIOS) ? raw.aspectRatio : '1:1',
    quality: isOneOf(raw.quality, IMAGE_GEN_QUALITIES) ? raw.quality : 'auto',
    estimatedCostCny: Number.isFinite(cost) && cost >= 0 ? Math.min(IMAGE_GEN_LIMITS.maxCostCny, cost) : 0,
    priceCurrency: raw.priceCurrency === 'USD' ? 'USD' : raw.priceCurrency === 'CNY' ? 'CNY' : null,
  };
}

export function readImageGenConfig(): ImageGenConfig {
  const row = getSetting(SETTING_KEY);
  if (!row?.plain) return { ...DEFAULT_IMAGEGEN, candidates: [] };
  try {
    const parsed = JSON.parse(row.plain) as Partial<ImageGenConfig>;
    const candidates: ImageGenCandidate[] = [];
    const seen = new Set<string>();
    if (Array.isArray(parsed.candidates)) {
      for (const item of parsed.candidates) {
        if (candidates.length >= IMAGE_GEN_LIMITS.maxCandidates) break;
        const c = normalizeCandidateRead(item);
        if (!c || seen.has(c.key)) continue;
        seen.add(c.key);
        candidates.push(c);
      }
    }
    const defaultModelKey =
      typeof parsed.defaultModelKey === 'string' && parsed.defaultModelKey.trim()
        ? parsed.defaultModelKey.trim()
        : null;
    return {
      enabled: Boolean(parsed.enabled),
      defaultModelKey,
      timeoutMs: clampInt(Number(parsed.timeoutMs), IMAGE_GEN_LIMITS.timeoutMsMin, IMAGE_GEN_LIMITS.timeoutMsMax, DEFAULT_IMAGEGEN.timeoutMs),
      maxPerTurn: clampInt(Number(parsed.maxPerTurn), IMAGE_GEN_LIMITS.maxPerTurnMin, IMAGE_GEN_LIMITS.maxPerTurnMax, DEFAULT_IMAGEGEN.maxPerTurn),
      maxPerDay: clampInt(Number(parsed.maxPerDay), IMAGE_GEN_LIMITS.maxPerDayMin, IMAGE_GEN_LIMITS.maxPerDayMax, DEFAULT_IMAGEGEN.maxPerDay),
      candidates,
    };
  } catch {
    return { ...DEFAULT_IMAGEGEN, candidates: [] };
  }
}

export function saveImageGenConfig(
  patch: Record<string, unknown>,
): { ok: true; config: ImageGenConfig } | { ok: false; error: string } {
  if (!isPlainObject(patch)) return { ok: false, error: '配置格式无效' };
  const cur = readImageGenConfig();

  let enabled = cur.enabled;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, error: 'enabled 必须是布尔值' };
    enabled = patch.enabled;
  }

  let timeoutMs = cur.timeoutMs;
  if (patch.timeoutMs !== undefined) {
    const n = Number(patch.timeoutMs);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < IMAGE_GEN_LIMITS.timeoutMsMin || n > IMAGE_GEN_LIMITS.timeoutMsMax) {
      return { ok: false, error: `timeoutMs 必须在 ${IMAGE_GEN_LIMITS.timeoutMsMin} ~ ${IMAGE_GEN_LIMITS.timeoutMsMax} 之间` };
    }
    timeoutMs = n;
  }

  let maxPerTurn = cur.maxPerTurn;
  if (patch.maxPerTurn !== undefined) {
    const n = Number(patch.maxPerTurn);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < IMAGE_GEN_LIMITS.maxPerTurnMin || n > IMAGE_GEN_LIMITS.maxPerTurnMax) {
      return { ok: false, error: `maxPerTurn 必须在 ${IMAGE_GEN_LIMITS.maxPerTurnMin} ~ ${IMAGE_GEN_LIMITS.maxPerTurnMax} 之间` };
    }
    maxPerTurn = n;
  }

  let maxPerDay = cur.maxPerDay;
  if (patch.maxPerDay !== undefined) {
    const n = Number(patch.maxPerDay);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < IMAGE_GEN_LIMITS.maxPerDayMin || n > IMAGE_GEN_LIMITS.maxPerDayMax) {
      return { ok: false, error: `maxPerDay 必须在 ${IMAGE_GEN_LIMITS.maxPerDayMin} ~ ${IMAGE_GEN_LIMITS.maxPerDayMax} 之间` };
    }
    maxPerDay = n;
  }

  const fx = readFx().cnyPerUsd;
  let candidates = cur.candidates;
  if (patch.candidates !== undefined) {
    if (!Array.isArray(patch.candidates)) return { ok: false, error: 'candidates 必须是数组' };
    if (patch.candidates.length > IMAGE_GEN_LIMITS.maxCandidates) {
      return { ok: false, error: `candidates 数量不能超过 ${IMAGE_GEN_LIMITS.maxCandidates} 条` };
    }
    const nextList: ImageGenCandidate[] = [];
    const seenKeys = new Set<string>();
    for (let i = 0; i < patch.candidates.length; i++) {
      const raw = patch.candidates[i];
      if (!isPlainObject(raw)) return { ok: false, error: `candidates[${i}] 必须是对象` };
      const key = String(raw.key ?? '').trim();
      if (!CANDIDATE_KEY_RE.test(key)) {
        return { ok: false, error: `candidates[${i}].key 不合法（须匹配 /^[a-z0-9][a-z0-9_-]{0,31}$/）` };
      }
      if (seenKeys.has(key)) {
        return { ok: false, error: `候选 key 重复：${key}` };
      }
      seenKeys.add(key);

      const provider_id = String(raw.provider_id ?? '').trim();
      if (!provider_id) return { ok: false, error: `候选 ${key} 缺少 provider_id` };
      const prov = getProvider(provider_id);
      if (!prov) return { ok: false, error: `候选 ${key} 的 provider_id 不存在：${provider_id}` };

      const model_id = String(raw.model_id ?? '').trim();
      if (!model_id || model_id.length > 128) {
        return { ok: false, error: `候选 ${key} 的 model_id 长度须在 1 ~ 128 字符` };
      }

      const protocol: ImageGenProtocolSetting =
        raw.protocol === undefined ? 'auto' : (raw.protocol as ImageGenProtocolSetting);
      if (!isOneOf(protocol, IMAGE_GEN_PROTOCOLS)) {
        return { ok: false, error: `候选 ${key} 的 protocol 不合法：${String(raw.protocol)}` };
      }
      try {
        resolveImageProtocol(prov.kind, model_id, protocol);
      } catch (e) {
        return { ok: false, error: `候选 ${key} 协议解析失败：${(e as Error).message}` };
      }

      const defaultSize: ImageGenSize =
        raw.defaultSize === undefined ? '1024x1024' : (raw.defaultSize as ImageGenSize);
      if (!isOneOf(defaultSize, IMAGE_GEN_SIZES)) {
        return { ok: false, error: `候选 ${key} 的 defaultSize 不在白名单内` };
      }

      const aspectRatio: ImageGenAspectRatio =
        raw.aspectRatio === undefined ? '1:1' : (raw.aspectRatio as ImageGenAspectRatio);
      if (!isOneOf(aspectRatio, IMAGE_GEN_ASPECT_RATIOS)) {
        return { ok: false, error: `候选 ${key} 的 aspectRatio 不在白名单内` };
      }

      const quality: ImageGenQuality =
        raw.quality === undefined ? 'auto' : (raw.quality as ImageGenQuality);
      if (!isOneOf(quality, IMAGE_GEN_QUALITIES)) {
        return { ok: false, error: `候选 ${key} 的 quality 不在白名单内` };
      }

      const candEnabled = raw.enabled === undefined ? true : raw.enabled;
      if (typeof candEnabled !== 'boolean') {
        return { ok: false, error: `候选 ${key} 的 enabled 必须是布尔值` };
      }

      let priceCurrency: 'CNY' | 'USD' | null = null;
      if (raw.priceCurrency !== undefined && raw.priceCurrency !== null) {
        const pc = String(raw.priceCurrency).toUpperCase();
        if (pc !== 'CNY' && pc !== 'USD') {
          return { ok: false, error: `候选 ${key} 的 priceCurrency 只能是 CNY / USD / null` };
        }
        priceCurrency = pc;
      }
      const rawUnit = typeof raw.unit === 'string' ? raw.unit.trim().toLowerCase() : null;
      if (rawUnit && rawUnit !== 'cny' && rawUnit !== 'usd') {
        return { ok: false, error: `候选 ${key} 的 unit 只能是 cny / usd` };
      }
      const useUsd = rawUnit === 'usd' || (rawUnit === null && priceCurrency === 'USD');
      if (useUsd && priceCurrency === null) priceCurrency = 'USD';

      const rawAmount = raw.estimatedCost !== undefined ? raw.estimatedCost : (raw.estimatedCostCny ?? 0);
      const amountNum = Number(rawAmount);
      if (!Number.isFinite(amountNum) || amountNum < 0) {
        return { ok: false, error: `候选 ${key} 的 estimatedCostCny 必须是非负有限数字` };
      }
      let estimatedCostCny: number;
      if (useUsd) {
        const converted = toStored(amountNum, 'usd', fx);
        if (converted === null) {
          return { ok: false, error: `候选 ${key} 使用美元单价但未设置汇率（请先设置汇率）` };
        }
        estimatedCostCny = converted;
      } else {
        estimatedCostCny = amountNum;
      }
      if (!Number.isFinite(estimatedCostCny) || estimatedCostCny < 0 || estimatedCostCny > IMAGE_GEN_LIMITS.maxCostCny) {
        return { ok: false, error: `候选 ${key} 的单价折算后超出范围（0 ~ ${IMAGE_GEN_LIMITS.maxCostCny} CNY）` };
      }

      nextList.push({
        key,
        note: sanitizeNote(raw.note),
        enabled: candEnabled,
        provider_id,
        model_id,
        protocol,
        defaultSize,
        aspectRatio,
        quality,
        estimatedCostCny,
        priceCurrency,
      });
    }
    candidates = nextList;
  }

  let defaultModelKey: string | null = cur.defaultModelKey;
  if (patch.defaultModelKey !== undefined) {
    defaultModelKey =
      patch.defaultModelKey === null || String(patch.defaultModelKey).trim() === ''
        ? null
        : String(patch.defaultModelKey).trim();
  }

  const enabledCandidates = candidates.filter((c) => c.enabled);
  if (enabled) {
    if (enabledCandidates.length === 0) {
      return { ok: false, error: '启用生图时至少需要 1 条已启用的候选模型' };
    }
    if (!defaultModelKey || !enabledCandidates.some((c) => c.key === defaultModelKey)) {
      return { ok: false, error: 'defaultModelKey 必须指向一条已启用的候选模型' };
    }
  } else if (defaultModelKey !== null) {
    if (!enabledCandidates.some((c) => c.key === defaultModelKey)) {
      return { ok: false, error: 'defaultModelKey 若非空，必须指向一条已启用的候选模型' };
    }
  }

  // 多候选未定价安全绑定
  if (maxPerDay === 0) {
    const hasUnpriced = enabledCandidates.some((c) => c.estimatedCostCny === 0);
    if (hasUnpriced) {
      return { ok: false, error: '存在未定价（0 元）的已启用候选模型，maxPerDay 必须 >= 1' };
    }
    const budgetCfg = readDailyBudgetConfig();
    const hasGlobalGate = budgetCfg.enabled && budgetCfg.globalDailyCostCny > 0;
    const allProvidersGated =
      budgetCfg.enabled &&
      enabledCandidates.length > 0 &&
      enabledCandidates.every((c) => (budgetCfg.byProviderCny[c.provider_id] ?? 0) > 0);
    if (!hasGlobalGate && !allProvidersGated) {
      return {
        ok: false,
        error: '仅当全部已启用候选均已定价且已开启日预算（全局上限或全部候选供应商均设日上限）时，才允许 maxPerDay = 0',
      };
    }
  }

  const next: ImageGenConfig = {
    enabled,
    defaultModelKey,
    timeoutMs,
    maxPerTurn,
    maxPerDay,
    candidates,
  };
  setSetting(SETTING_KEY, { plain: JSON.stringify(next) });
  return { ok: true, config: next };
}

// ---------------------------------------------------------------- 状态判定与动态 Tool Schema

export function imageGenStatus(cfg: ImageGenConfig = readImageGenConfig()): ImageGenGlobalStatus {
  const locked = keyring.locked;
  const candidateStatuses: ImageGenCandidateStatus[] = cfg.candidates.map((cand) => {
    const prov = getProvider(cand.provider_id);
    let configured = false;
    if (prov) {
      try {
        resolveImageProtocol(prov.kind, cand.model_id, cand.protocol);
        configured = true;
      } catch {
        configured = false;
      }
    }
    const vaultLocked = configured && prov!.kind !== 'mock' && locked;
    const ready = cand.enabled && configured && !vaultLocked;
    const unpriced = cand.estimatedCostCny === 0;
    return {
      key: cand.key,
      enabled: cand.enabled,
      configured,
      vaultLocked,
      ready,
      unpriced,
    };
  });

  const defaultStatus = cfg.defaultModelKey
    ? candidateStatuses.find((s) => s.key === cfg.defaultModelKey)
    : undefined;
  const configured = Boolean(cfg.enabled && defaultStatus && defaultStatus.enabled && defaultStatus.configured);
  const vaultLocked = Boolean(configured && defaultStatus!.vaultLocked);
  const ready = configured && !vaultLocked;
  const readyCandidateKeys = candidateStatuses.filter((s) => s.ready).map((s) => s.key);
  const hasUnpriced = cfg.candidates.some((c) => c.enabled && c.estimatedCostCny === 0);

  return {
    configured,
    vaultLocked,
    ready,
    hasUnpriced,
    readyCandidateKeys,
    candidateStatuses,
  };
}

export function imageGenReady(cfg: ImageGenConfig = readImageGenConfig()): boolean {
  return imageGenStatus(cfg).ready;
}

export function buildImageGenToolSchema(cfg: ImageGenConfig = readImageGenConfig()): ToolSchema {
  const status = imageGenStatus(cfg);
  const readySet = new Set(status.readyCandidateKeys);
  const readyCandidates = cfg.candidates.filter((c) => readySet.has(c.key));

  const properties: Record<string, unknown> = {
    prompt: { type: 'string', description: '画面描述（主体、构图、风格、光线等），必填，上限 2000 字' },
  };

  if (readyCandidates.length > 1) {
    const itemsDesc = readyCandidates
      .map((c) => (c.note ? `${c.key}(${c.note})` : c.key))
      .join(', ')
      .slice(0, 600);
    properties.model = {
      type: 'string',
      enum: readyCandidates.map((c) => c.key),
      description: `可选生图模型代号（不传默认使用 ${cfg.defaultModelKey ?? readyCandidates[0]!.key}）。可用：${itemsDesc}`,
    };
  }

  properties.size = {
    type: 'string',
    enum: [...IMAGE_GEN_SIZES],
    description: '可选分辨率（OpenAI 协议生效）',
  };
  properties.aspect_ratio = {
    type: 'string',
    enum: [...IMAGE_GEN_ASPECT_RATIOS],
    description: '可选画幅比例（Gemini/Imagen 协议生效）',
  };

  return {
    name: 'generate_image',
    description: '调用生图模型生成一张图片并直接发到当前对话。仅在用户明确需要配图/画图时使用。',
    parameters: {
      type: 'object',
      properties,
      required: ['prompt'],
    },
  };
}

export function imageGenToolsIfReady(): ToolSchema[] {
  const cfg = readImageGenConfig();
  if (!imageGenReady(cfg)) return [];
  return [buildImageGenToolSchema(cfg)];
}

export function todayImageGenCount(): number {
  return queryDailyUsage().imageCount;
}

// ---------------------------------------------------------------- 四阶段不可逆生图工具执行

export interface GeneratedImageRecord {
  msgId: string;
  blob: string;
  name: string;
  modelKey: string;
}

export interface RunImageGenToolContext {
  chatId: string;
  sessionId: string;
  agentId: string;
  roundToken: string;
  parentMsgId?: string;
  brakeEpoch: BrakeEpoch;
  triggerSource?: string;
  generatedImages: GeneratedImageRecord[];
  signal?: AbortSignal;
}

export interface RunImageGenToolOutcome {
  name: 'generate_image';
  ok: boolean;
  brief: string;
  result: Record<string, unknown>;
  generated?: GeneratedImageRecord;
}

export async function runImageGenTool(
  args: Record<string, unknown>,
  ctx: RunImageGenToolContext,
): Promise<RunImageGenToolOutcome> {
  // 前置校验 0：刹车 / 中止
  if (ctx.signal?.aborted || isChatBraked(ctx.chatId, ctx.brakeEpoch)) {
    return {
      name: 'generate_image',
      ok: false,
      brief: '生图已中止',
      result: { ok: false, code: 'ABORTED', error: '当前对话已中止或处于刹车状态' },
    };
  }

  const cfg = readImageGenConfig();
  if (!cfg.enabled) {
    return {
      name: 'generate_image',
      ok: false,
      brief: '生图未启用',
      result: { ok: false, code: 'IMAGE_GEN_DISABLED', error: '生图功能未启用' },
    };
  }

  // 前置校验 1：prompt / size / aspect_ratio
  const prompt = String(args.prompt ?? '').trim();
  if (!prompt || prompt.length > IMAGE_GEN_LIMITS.maxPromptChars) {
    return {
      name: 'generate_image',
      ok: false,
      brief: '生图参数不合法',
      result: {
        ok: false,
        code: 'INVALID_ARGS',
        error: !prompt ? 'prompt 不能为空' : `prompt 超过 ${IMAGE_GEN_LIMITS.maxPromptChars} 字上限`,
      },
    };
  }

  const rawSize = args.size !== undefined && args.size !== null && String(args.size).trim() !== '' ? String(args.size).trim() : undefined;
  if (rawSize !== undefined && !isOneOf(rawSize, IMAGE_GEN_SIZES)) {
    return {
      name: 'generate_image',
      ok: false,
      brief: 'size 参数不在白名单',
      result: { ok: false, code: 'INVALID_ARGS', error: `不支持的 size：${rawSize}` },
    };
  }

  const rawAr =
    args.aspect_ratio !== undefined && args.aspect_ratio !== null && String(args.aspect_ratio).trim() !== ''
      ? String(args.aspect_ratio).trim()
      : undefined;
  if (rawAr !== undefined && !isOneOf(rawAr, IMAGE_GEN_ASPECT_RATIOS)) {
    return {
      name: 'generate_image',
      ok: false,
      brief: 'aspect_ratio 参数不在白名单',
      result: { ok: false, code: 'INVALID_ARGS', error: `不支持的 aspect_ratio：${rawAr}` },
    };
  }

  // 前置校验 2：白名单候选解析
  const status = imageGenStatus(cfg);
  const requestedModel = typeof args.model === 'string' ? args.model.trim() : '';
  const targetKey = requestedModel || cfg.defaultModelKey || '';
  const cand = cfg.candidates.find((c) => c.key === targetKey);
  if (!cand || !cand.enabled) {
    return {
      name: 'generate_image',
      ok: false,
      brief: `未知生图模型：${targetKey || '(空)'}`,
      result: {
        ok: false,
        code: 'UNKNOWN_IMAGE_MODEL',
        error: `未知或未启用的生图模型，可用：${status.readyCandidateKeys.join(', ') || '（无）'}`,
      },
    };
  }

  const candStatus = status.candidateStatuses.find((s) => s.key === cand.key);
  if (!candStatus?.configured) {
    return {
      name: 'generate_image',
      ok: false,
      brief: `生图模型不可用：${cand.key}`,
      result: {
        ok: false,
        code: 'IMAGE_MODEL_UNAVAILABLE',
        error: '该生图模型的 provider 不可用或协议失效，请检查配置',
      },
    };
  }

  // 前置校验 3：Vault 锁定检查（不预占、不记账）
  const provRow = getProvider(cand.provider_id);
  if (!provRow) {
    return {
      name: 'generate_image',
      ok: false,
      brief: `生图模型不可用：${cand.key}`,
      result: {
        ok: false,
        code: 'IMAGE_MODEL_UNAVAILABLE',
        error: '该生图模型的 provider 不可用或协议失效，请检查配置',
      },
    };
  }
  if (provRow.kind !== 'mock' && keyring.locked) {
    return {
      name: 'generate_image',
      ok: false,
      brief: '凭据库已锁定',
      result: {
        ok: false,
        code: 'VAULT_LOCKED',
        error: '凭据库已锁定，请先解锁后再调用生图',
      },
    };
  }
  let provCfg;
  try {
    provCfg = providerConfig(cand.provider_id);
  } catch (e) {
    if (e instanceof VaultLockedError) {
      return {
        name: 'generate_image',
        ok: false,
        brief: '凭据库已锁定',
        result: {
          ok: false,
          code: 'VAULT_LOCKED',
          error: '凭据库已锁定，请先解锁后再调用生图',
        },
      };
    }
    return {
      name: 'generate_image',
      ok: false,
      brief: `生图模型不可用：${cand.key}`,
      result: {
        ok: false,
        code: 'IMAGE_MODEL_UNAVAILABLE',
        error: (e as Error).message,
      },
    };
  }

  // 前置校验 4：单轮张数上限
  if (ctx.generatedImages.length >= cfg.maxPerTurn) {
    return {
      name: 'generate_image',
      ok: false,
      brief: `本轮生图已达上限（${cfg.maxPerTurn}）`,
      result: {
        ok: false,
        code: 'IMAGE_TURN_LIMIT',
        error: `本轮生图已达上限（最多 ${cfg.maxPerTurn} 张）`,
      },
    };
  }

  let resolvedProtocol;
  try {
    resolvedProtocol = resolveImageProtocol(provCfg.kind, cand.model_id, cand.protocol);
  } catch (e) {
    return {
      name: 'generate_image',
      ok: false,
      brief: `生图协议不可用`,
      result: { ok: false, code: 'IMAGE_MODEL_UNAVAILABLE', error: (e as Error).message },
    };
  }

  const size = rawSize ?? cand.defaultSize;
  const aspectRatio = rawAr ?? cand.aspectRatio;
  const quality = cand.quality;

  // 阶段 1：预占日预算 / 日张数硬闸
  const acquired = await acquireImageGenLease({
    providerId: cand.provider_id,
    estimatedCostCny: cand.estimatedCostCny,
    imageCount: 1,
    maxImagesPerDay: cfg.maxPerDay,
  });
  if (!acquired.ok) {
    return {
      name: 'generate_image',
      ok: false,
      brief: acquired.message,
      result: {
        ok: false,
        code: acquired.code,
        error: acquired.message,
        retryAfterMidnightSec: acquired.retryAfterMidnightSec,
      },
    };
  }

  const lease = acquired.lease;
  let committed = false;

  // 阶段 2：上游调用（失败 / 中止释放 lease，0 记账 0 落盘）
  let genRes;
  try {
    genRes = await generateImage(
      {
        model: cand.model_id,
        prompt,
        protocol: resolvedProtocol,
        size,
        aspectRatio,
        quality,
      },
      provCfg,
      {
        signal: ctx.signal,
        timeoutMs: cfg.timeoutMs,
        chatId: ctx.chatId,
      },
    );
  } catch (e) {
    await lease.release();
    const code = e instanceof ImageGenError ? e.code : 'UPSTREAM_ERROR';
    const message = (e as Error)?.message ?? String(e);
    return {
      name: 'generate_image',
      ok: false,
      brief: `生图失败（${code}）`,
      result: { ok: false, code, error: message },
    };
  }

  // 阶段 3：上游已成功返图且过魔数验真 → 先记账（含 1 次短重试与 stickyDebt 兜底）
  const sizeLabel = resolvedProtocol === 'gemini_generate' || resolvedProtocol === 'gemini_imagen' ? aspectRatio : size;
  const detailParts = [
    'image_gen:v1',
    `key=${cand.key}`,
    `protocol=${genRes.protocol}`,
    `size=${sizeLabel}`,
    'source=tool',
    ...(cand.estimatedCostCny === 0 ? ['unpriced=1'] : []),
  ];
  const detail = detailParts.join(' ');

  const doRecord = testHooks?.recordCost ?? recordCost;
  await lease.commitAndRelease((atMs) => {
    doRecord({
      kind: 'other',
      at: atMs,
      chatId: ctx.chatId,
      sessionId: ctx.sessionId,
      providerId: cand.provider_id,
      modelId: cand.model_id,
      cost: cand.estimatedCostCny,
      recordZero: true,
      detail,
      triggerSource: ctx.triggerSource ?? 'user',
    });
  });
  committed = true;

  if (testHooks?.beforePersist) {
    await testHooks.beforePersist();
  }

  // 阶段 3 落盘前复查刹车 / 删群（保留已落实费账单，0 孤儿 Blob，0 新消息）
  if (ctx.signal?.aborted || isChatBraked(ctx.chatId, ctx.brakeEpoch) || isChatDeleting(ctx.chatId) || !getChat(ctx.chatId)) {
    return {
      name: 'generate_image',
      ok: false,
      brief: '生图在落盘前中止',
      result: { ok: false, code: 'ABORTED', error: '对话已刹车或删除，跳过图片落盘（上游实费已记账）', billed: committed },
    };
  }

  // 阶段 4：写 Blob + 落盘消息（失败清理本次新建孤儿 Blob）
  const hash = crypto.createHash('sha256').update(genRes.data).digest('hex');
  const dirs = ensureDirs();
  const expectedPath = path.join(dirs.blobs, hash.slice(0, 2), hash + genRes.ext);
  const existedBefore = fs.existsSync(expectedPath);
  const blob = writeBlob(genRes.data, genRes.ext, 'blobs');
  const fileName = `gen-${hash.slice(0, 8)}${genRes.ext}`;
  const imageText = [`AI 生成图片：${prompt.slice(0, 120)}`];

  let imgMsg;
  try {
    imgMsg = appendMessage({
      chatId: ctx.chatId,
      sessionId: ctx.sessionId,
      senderKind: 'agent',
      senderId: ctx.agentId,
      kind: 'image',
      status: 'done',
      attemptIdx: ctx.roundToken ? nextAttemptIdx(ctx.chatId, ctx.roundToken, ctx.agentId) : 0,
      roundToken: ctx.roundToken,
      body: {
        text: '',
        imageText,
        attachments: [
          {
            blob,
            name: fileName,
            mime: genRes.mime,
            size: genRes.data.length,
            image: true,
          },
        ],
        generated: {
          modelKey: cand.key,
          providerId: cand.provider_id,
          modelId: cand.model_id,
          protocol: genRes.protocol,
          prompt: prompt.slice(0, 500),
          ...(genRes.revisedPrompt ? { revisedPrompt: genRes.revisedPrompt.slice(0, 500) } : {}),
        },
        ...(ctx.parentMsgId ? { parentMsgId: ctx.parentMsgId, parentAttachSlot: 'after_tools' as const } : {}),
      },
    });
  } catch (err) {
    if (!existedBefore) {
      try {
        fs.rmSync(expectedPath, { force: true });
      } catch {
        /* ignore */
      }
    }
    return {
      name: 'generate_image',
      ok: false,
      brief: '生图消息落库失败',
      result: { ok: false, code: 'PERSIST_FAILED', error: (err as Error)?.message ?? String(err) },
    };
  }

  emit({ t: 'message', chatId: ctx.chatId, msg: toMessageDtoForWire(imgMsg)! });
  notifyExtMessageFinalized(imgMsg.id);
  emitUnread(ctx.chatId);

  const rec: GeneratedImageRecord = {
    msgId: imgMsg.id,
    blob,
    name: fileName,
    modelKey: cand.key,
  };
  ctx.generatedImages.push(rec);

  return {
    name: 'generate_image',
    ok: true,
    brief: `generate_image(${cand.key}) → ${fileName} (#${shortRef(imgMsg.id)})`,
    result: {
      ok: true,
      msgId: imgMsg.id,
      shortRef: shortRef(imgMsg.id),
      blob,
      name: fileName,
      modelKey: cand.key,
      ...(genRes.revisedPrompt ? { revisedPrompt: genRes.revisedPrompt } : {}),
    },
    generated: rec,
  };
}

// ---------------------------------------------------------------- POST /api/image-gen/test 连通性测试（v1.20.0 批 3）

const TEST_RATE_LIMIT_WINDOW_MS = 60_000;
const TEST_RATE_LIMIT_MAX = 5;
const TEST_FIXED_PROMPT = 'A simple minimal blue geometric circle on white background';

let testRateTimestamps: number[] = [];

export function resetImageGenTestRateLimitForTest(): void {
  if (process.env.PODCHAT_TEST !== '1') {
    throw new Error('resetImageGenTestRateLimitForTest 仅在 PODCHAT_TEST=1 下可用');
  }
  testRateTimestamps = [];
}

export interface ImageGenTestOutcome {
  httpStatus: number;
  body: Record<string, unknown>;
}

export async function runImageGenTest(rawBody: Record<string, unknown>): Promise<ImageGenTestOutcome> {
  const b = isPlainObject(rawBody) ? rawBody : {};

  // 1. 单进程频率限流：滑动 60s 窗口最多 5 次（超限不预占、不记账）
  const now = budgetNowMs();
  testRateTimestamps = testRateTimestamps.filter((ts) => ts > now - TEST_RATE_LIMIT_WINDOW_MS);
  if (testRateTimestamps.length >= TEST_RATE_LIMIT_MAX) {
    return {
      httpStatus: 429,
      body: {
        ok: false,
        error: 'RATE_LIMITED',
        message: '生图连通测试过于频繁（每分钟最多 5 次），请稍后再试',
      },
    };
  }
  testRateTimestamps.push(now);

  const cfg = readImageGenConfig();
  const defaultCand = cfg.defaultModelKey
    ? cfg.candidates.find((c) => c.key === cfg.defaultModelKey) ?? null
    : null;

  const rawModelKey = typeof b.modelKey === 'string' ? b.modelKey.trim() : '';
  const hasModelKey = rawModelKey.length > 0;
  const overrideProviderId = typeof b.provider_id === 'string' ? b.provider_id.trim() : '';
  const overrideModelId = typeof b.model_id === 'string' ? b.model_id.trim() : '';
  const overrideProtocolRaw = typeof b.protocol === 'string' ? b.protocol.trim() : '';
  const hasOverride = overrideProviderId.length > 0 || overrideModelId.length > 0 || overrideProtocolRaw.length > 0;

  // 可选尺寸 / 比例 / 质量参数校验
  const rawSize = b.defaultSize ?? b.size;
  let sizeOverride: ImageGenSize | undefined;
  if (rawSize !== undefined && rawSize !== null && String(rawSize).trim() !== '') {
    const s = String(rawSize).trim();
    if (!isOneOf(s, IMAGE_GEN_SIZES)) {
      return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: `不支持的 size：${s}` } };
    }
    sizeOverride = s;
  }
  const rawAr = b.aspectRatio ?? b.aspect_ratio;
  let arOverride: ImageGenAspectRatio | undefined;
  if (rawAr !== undefined && rawAr !== null && String(rawAr).trim() !== '') {
    const a = String(rawAr).trim();
    if (!isOneOf(a, IMAGE_GEN_ASPECT_RATIOS)) {
      return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: `不支持的 aspectRatio：${a}` } };
    }
    arOverride = a;
  }
  let qualityOverride: ImageGenQuality | undefined;
  if (b.quality !== undefined && b.quality !== null && String(b.quality).trim() !== '') {
    const q = String(b.quality).trim();
    if (!isOneOf(q, IMAGE_GEN_QUALITIES)) {
      return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: `不支持的 quality：${q}` } };
    }
    qualityOverride = q;
  }

  let providerId = '';
  let modelId = '';
  let protocolSetting: ImageGenProtocolSetting = 'auto';
  let size: ImageGenSize = '1024x1024';
  let aspectRatio: ImageGenAspectRatio = '1:1';
  let quality: ImageGenQuality = 'auto';
  let effectiveCost = 0;
  let usedModelKey: string | null = null;
  let detailKey = '_override';

  if (hasModelKey) {
    // 路径 1：传 modelKey（含同时传临时覆盖字段）→ 查已保存候选，强制沿用该已保存候选单价
    const cand = cfg.candidates.find((c) => c.key === rawModelKey);
    if (!cand) {
      return {
        httpStatus: 400,
        body: { ok: false, error: 'INVALID_MODEL_KEY', message: `未找到生图候选模型：${rawModelKey}` },
      };
    }
    providerId = overrideProviderId || cand.provider_id;
    modelId = overrideModelId || cand.model_id;
    if (overrideProtocolRaw) {
      if (!isOneOf(overrideProtocolRaw, IMAGE_GEN_PROTOCOLS)) {
        return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: `不支持的 protocol：${overrideProtocolRaw}` } };
      }
      protocolSetting = overrideProtocolRaw;
    } else {
      protocolSetting = cand.protocol;
    }
    size = sizeOverride ?? cand.defaultSize;
    aspectRatio = arOverride ?? cand.aspectRatio;
    quality = qualityOverride ?? cand.quality;
    effectiveCost = cand.estimatedCostCny;
    usedModelKey = cand.key;
    detailKey = cand.key;
  } else if (!hasOverride) {
    // 路径 2：未传 modelKey 且未传覆盖字段 → 测试默认候选 defaultModelKey
    if (!defaultCand) {
      return {
        httpStatus: 400,
        body: { ok: false, error: 'NO_DEFAULT_CANDIDATE', message: '未配置默认生图候选模型，请先选择默认候选或传入测试参数' },
      };
    }
    providerId = defaultCand.provider_id;
    modelId = defaultCand.model_id;
    protocolSetting = defaultCand.protocol;
    size = sizeOverride ?? defaultCand.defaultSize;
    aspectRatio = arOverride ?? defaultCand.aspectRatio;
    quality = qualityOverride ?? defaultCand.quality;
    effectiveCost = defaultCand.estimatedCostCny;
    usedModelKey = defaultCand.key;
    detailKey = defaultCand.key;
  } else {
    // 路径 3：未传 modelKey 且传临时覆盖字段（未保存表单内测）
    providerId = overrideProviderId || defaultCand?.provider_id || '';
    modelId = overrideModelId || defaultCand?.model_id || '';
    if (!providerId || !modelId) {
      return {
        httpStatus: 400,
        body: { ok: false, error: 'INVALID_ARGS', message: '临时覆盖测试须提供 provider_id 与 model_id' },
      };
    }
    if (overrideProtocolRaw) {
      if (!isOneOf(overrideProtocolRaw, IMAGE_GEN_PROTOCOLS)) {
        return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: `不支持的 protocol：${overrideProtocolRaw}` } };
      }
      protocolSetting = overrideProtocolRaw;
    } else {
      protocolSetting = defaultCand?.protocol ?? 'auto';
    }
    size = sizeOverride ?? defaultCand?.defaultSize ?? '1024x1024';
    aspectRatio = arOverride ?? defaultCand?.aspectRatio ?? '1:1';
    quality = qualityOverride ?? defaultCand?.quality ?? 'auto';
    if (b.estimatedCostCny !== undefined && b.estimatedCostCny !== null && b.estimatedCostCny !== '') {
      const parsed = Number(b.estimatedCostCny);
      if (!Number.isFinite(parsed)) {
        return { httpStatus: 400, body: { ok: false, error: 'INVALID_ARGS', message: 'estimatedCostCny 必须是有限数字' } };
      }
      effectiveCost = Math.max(0, Math.min(IMAGE_GEN_LIMITS.maxCostCny, parsed));
    } else {
      effectiveCost = defaultCand ? defaultCand.estimatedCostCny : 0;
    }
    usedModelKey = null;
    detailKey = '_override';
  }

  const provRow = getProvider(providerId);
  if (!provRow) {
    return {
      httpStatus: 400,
      body: { ok: false, error: 'PROVIDER_NOT_FOUND', message: `供应商不存在：${providerId}` },
    };
  }

  let resolvedProtocol;
  try {
    resolvedProtocol = resolveImageProtocol(provRow.kind, modelId, protocolSetting);
  } catch (e) {
    return {
      httpStatus: 400,
      body: { ok: false, error: 'UNSUPPORTED_IMAGE_PROVIDER', message: (e as Error).message },
    };
  }

  // 2. 零价绕闸硬门禁（v5 阻塞项）：非 mock 且最终单价为 0 且 maxPerDay === 0 → 400，0 上游、0 预占、0 记账
  if (effectiveCost === 0 && provRow.kind !== 'mock' && cfg.maxPerDay === 0) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: 'UNPRICED_TEST_REQUIRES_DAILY_LIMIT',
        message: '未定价的临时覆盖测试须先设置 maxPerDay >= 1 或提供大于 0 的 estimatedCostCny',
      },
    };
  }

  // 3. Vault 锁定语义：非 mock 且 keyring.locked（或解凭据抛 VaultLockedError）→ 423，0 预占、0 记账
  if (provRow.kind !== 'mock' && keyring.locked) {
    return {
      httpStatus: 423,
      body: {
        ok: false,
        error: 'VAULT_LOCKED',
        message: '凭据库已锁定，请先解锁',
      },
    };
  }
  let provCfg;
  try {
    provCfg = providerConfig(providerId);
  } catch (e) {
    if (e instanceof VaultLockedError) {
      return {
        httpStatus: 423,
        body: {
          ok: false,
          error: 'VAULT_LOCKED',
          message: '凭据库已锁定，请先解锁',
        },
      };
    }
    return {
      httpStatus: 400,
      body: { ok: false, error: 'PROVIDER_CONFIG_ERROR', message: (e as Error).message },
    };
  }

  // 4. 同源预算与张数硬闸
  const acquired = await acquireImageGenLease({
    providerId,
    estimatedCostCny: effectiveCost,
    imageCount: 1,
    maxImagesPerDay: cfg.maxPerDay,
  });
  if (!acquired.ok) {
    return {
      httpStatus: 429,
      body: {
        ok: false,
        error: acquired.code,
        code: acquired.code,
        message: acquired.message,
        retryAfterMidnightSec: acquired.retryAfterMidnightSec,
      },
    };
  }

  const lease = acquired.lease;
  const startedAt = Date.now();
  let genRes;
  try {
    genRes = await generateImage(
      {
        model: modelId,
        prompt: TEST_FIXED_PROMPT,
        protocol: resolvedProtocol,
        size,
        aspectRatio,
        quality,
      },
      provCfg,
      {
        timeoutMs: cfg.timeoutMs,
      },
    );
  } catch (e) {
    await lease.release();
    const code = e instanceof ImageGenError ? e.code : 'UPSTREAM_ERROR';
    const message = (e as Error)?.message ?? String(e);
    return {
      httpStatus: 200,
      body: {
        ok: false,
        ...(usedModelKey ? { modelKey: usedModelKey } : {}),
        protocol: resolvedProtocol,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsedCny: effectiveCost,
        unpriced: effectiveCost === 0,
        code,
        error: message,
      },
    };
  }

  const latencyMs = Date.now() - startedAt;
  const sizeLabel = resolvedProtocol === 'gemini_generate' || resolvedProtocol === 'gemini_imagen' ? aspectRatio : size;
  const detailParts = [
    'image_gen:v1',
    `key=${detailKey}`,
    `protocol=${genRes.protocol}`,
    `size=${sizeLabel}`,
    'source=test',
    ...(effectiveCost === 0 ? ['unpriced=1'] : []),
  ];
  const detail = detailParts.join(' ');

  const doRecord = testHooks?.recordCost ?? recordCost;
  await lease.commitAndRelease((atMs) => {
    doRecord({
      kind: 'other',
      at: atMs,
      providerId,
      modelId,
      cost: effectiveCost,
      recordZero: true,
      detail,
      triggerSource: 'test',
    });
  });

  return {
    httpStatus: 200,
    body: {
      ok: true,
      ...(usedModelKey ? { modelKey: usedModelKey } : {}),
      protocol: genRes.protocol,
      mime: genRes.mime,
      bytes: genRes.data.length,
      latencyMs,
      estimatedCostUsedCny: effectiveCost,
      unpriced: effectiveCost === 0,
    },
  };
}
