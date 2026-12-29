// 模型档位（v0.19）：房间选档 + agent 定义省电档 + 后台用途档
//
// ★ 为什么单独一个文件：
//   「模型从哪来」以前散在 turn / gate / summarize / reflect 四处，各写各的
//   `agent.model_id`。v0.19 要把这条路收成**一个纯函数** `resolveModel()`，
//   别的地方只许调它 —— 否则漏一个调用点，档位就是「部分生效」，最难查。
//
// ★ 为什么省电档存 settings 不升 schema：
//   它是配置不是事实，跟 turn_timeout_ms / autolock_minutes 同类；
//   v10 → v11 要动 migrate、便携包、恢复演练三处，收益只有少一次 JSON 读。
//
// ★ 值里存 provider_id 不是为了支持跨家（解析时会校验必须同 provider），
//   是为了**发现配置过期**：改完 agent 的 provider 之后，旧模型名不能拿去请求新家。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from './repo.js';
import { readModelCache } from './models.js';
import type { Agent, ChatRules } from './types.js';

export interface AltModelEntry {
  provider_id: string;
  model_id: string;
  /**
   * ★ v0.19.0 同日追加：省电档专属的思考等级（不填 = 沿用 agent 的 `params.reasoning`）。
   *   房间切到 alt 时才生效；值原样进 `reasoning_effort`。
   */
  reasoning?: string;
  /**
   * ★ v1.13.0：用户显式手填的自定义模型（用于不支持拉取模型列表的端点或列表外新模型）。
   *   仅 `custom === true` 跳过 `isKnownModel` 校验，未标记时仍保持原有 400 / bad_alt 防呆。
   */
  custom?: boolean;
}

export type TierFallback = 'no_alt' | 'bad_alt' | 'bad_tier';

export interface ResolvedModel {
  providerId: string | null;
  modelId: string | null;
  tier: 'primary' | 'alt';
  /** 静态回退原因（配置类）。`no_tools` / `model_unavailable` 由 turn 层追加 */
  fallback?: TierFallback;
  /** 省电档专属思考等级（只有 tier=alt 且配了才有） */
  reasoning?: string;
}

export interface ModelTiersView {
  alt_models: Record<string, AltModelEntry>;
  utility_model: AltModelEntry | null;
}

const ALT_KEY = 'llm.alt_models';
const UTILITY_KEY = 'llm.utility_model';
/** 自定义思考值的长度上限（只防呆，不做枚举校验 —— 各家认什么值我们不知道） */
export const REASONING_MAX = 40;

function parseEntry(raw: unknown): AltModelEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const pid = typeof o.provider_id === 'string' ? o.provider_id.trim() : '';
  const mid = typeof o.model_id === 'string' ? o.model_id.trim() : '';
  if (!pid || !mid) return null;
  const rs = typeof o.reasoning === 'string' ? o.reasoning.trim().slice(0, REASONING_MAX) : '';
  const custom = o.custom === true;
  return { provider_id: pid, model_id: mid, ...(rs ? { reasoning: rs } : {}), ...(custom ? { custom: true } : {}) };
}

/** 读省电档（脏数据静默剔掉，不把坏形状传给调用方） */
export function readAltModels(): Record<string, AltModelEntry> {
  const row = getSetting(ALT_KEY);
  if (!row?.plain) return {};
  try {
    const parsed = JSON.parse(row.plain) as Record<string, unknown>;
    const out: Record<string, AltModelEntry> = {};
    for (const [agentId, v] of Object.entries(parsed ?? {})) {
      const e = parseEntry(v);
      // ★ 孤儿 key（agent 已删 / 便携恢复后 id 变了）读时忽略：不报错，也不让后面的解析拿到它
      if (e) out[agentId] = e;
    }
    return out;
  } catch {
    return {};
  }
}

export function readUtilityModel(): AltModelEntry | null {
  const row = getSetting(UTILITY_KEY);
  if (!row?.plain) return null;
  try {
    return parseEntry(JSON.parse(row.plain));
  } catch {
    return null;
  }
}

export function readModelTiers(): ModelTiersView {
  return { alt_models: readAltModels(), utility_model: readUtilityModel() };
}

/** 模型目录里的一行（可能没有：models 表只记配过价的，列表缓存里的不一定有行） */
export function getModelMeta(providerId: string, modelId: string): {
  context_window: number | null;
  supports_tools: number | null;
  supports_vision: number | null;
  supports_video: number | null;
} | null {
  try {
    const r = getDb()
      .prepare('SELECT context_window, supports_tools, supports_vision, supports_video FROM models WHERE provider_id = ? AND model_id = ?')
      .get(providerId, modelId) as
      | { context_window: number | null; supports_tools: number | null; supports_vision: number | null; supports_video: number | null }
      | undefined;
    return r ?? null;
  } catch {
    return null;
  }
}

/**
 * ★ v1.21.0：已知原生视频模型默认提示纯函数（仅用于 UI 提示或首次自动填充建议，不覆盖用户手勾的 0/1）。
 *   识别主流 Gemini 1.5 / 2.x / 2.5 / 3.x / 4.x 原生视频模型，排除 imagen* / embedding* / tts* / veo*。
 */
export function isKnownVideoModel(providerKind: string, modelId: string): boolean {
  if (String(providerKind ?? '').trim().toLowerCase() !== 'gemini') return false;
  const normalized = String(modelId ?? '')
    .trim()
    .replace(/^models\//i, '')
    .toLowerCase();
  if (!normalized) return false;
  if (/(?:^|[-_/])(imagen|embedding|tts|veo)(?:[-_/.]|$)/i.test(normalized)) return false;
  return /^gemini-(?:1\.5|2\.|3\.|4\.)/i.test(normalized);
}

/**
 * 「这个模型认不认得」：models 表里有行 **或** 该 provider 的模型列表缓存里出现过。
 * ★ 为什么不只认 models 表：那张表只有配过价 / 手工加过的模型才有行；
 *   只认它的话，用户刚拉完列表、还没配价就来选省电档，会被 400 挡在门外。
 */
export function isKnownModel(providerId: string, modelId: string): boolean {
  if (getModelMeta(providerId, modelId)) return true;
  const cache = readModelCache();
  return Boolean(cache[providerId]?.models?.includes(modelId));
}

export function listKnownModels(providerId: string): string[] {
  const set = new Set<string>(readModelCache()[providerId]?.models ?? []);
  try {
    const rows = getDb().prepare('SELECT model_id FROM models WHERE provider_id = ?').all(providerId) as { model_id: string }[];
    for (const r of rows) set.add(r.model_id);
  } catch {
    /* 表结构没就绪就当只有缓存 */
  }
  return [...set].sort();
}

/**
 * 解析这次调用该用哪个模型。
 *
 * ★ 纯函数：不碰网络、不读「本轮挂没挂工具」。这两类只有到了这一轮才知道的东西
 *   （`no_tools` / `model_unavailable`）由 turn 层追加到 `body.tier`，不从这里出。
 */
export function resolveModel(agent: Agent, rules: ChatRules | null | undefined): ResolvedModel {
  const providerId = agent.provider_id;
  const primary = agent.model_id;
  const tier = rules?.model_tier;

  if (tier === undefined || tier === null) {
    return { providerId, modelId: primary, tier: 'primary' };
  }
  if (tier !== 'primary' && tier !== 'alt') {
    return { providerId, modelId: primary, tier: 'primary', fallback: 'bad_tier' };
  }
  if (tier === 'primary') {
    return { providerId, modelId: primary, tier: 'primary' };
  }

  const alt = readAltModels()[agent.id];
  if (!alt) return { providerId, modelId: primary, tier: 'primary', fallback: 'no_alt' };
  if (!providerId || alt.provider_id !== providerId) {
    return { providerId, modelId: primary, tier: 'primary', fallback: 'bad_alt' };
  }
  if (!alt.custom && !isKnownModel(providerId, alt.model_id)) {
    return { providerId, modelId: primary, tier: 'primary', fallback: 'bad_alt' };
  }
  return { providerId, modelId: alt.model_id, tier: 'alt', ...(alt.reasoning ? { reasoning: alt.reasoning } : {}) };
}

/** 用途档：没配就是 null（调用方回落到房间档） */
export function resolveUtilityModel(): ResolvedModel | null {
  const u = readUtilityModel();
  if (!u) return null;
  return { providerId: u.provider_id, modelId: u.model_id, tier: 'primary' };
}

/**
 * ★ 固定主档：反思专用（六月拍板：省电档不覆盖反思）。
 *   单独一个函数是为了让「这里是故意的，不是漏改」在代码里看得见。
 */
export function resolvePrimaryModel(agent: Agent): ResolvedModel {
  return { providerId: agent.provider_id, modelId: agent.model_id, tier: 'primary' };
}

export interface SaveWarning {
  agentId?: string;
  code: 'no_tools' | 'small_window' | 'unknown_window' | 'unknown_tools' | 'same_model_same_reasoning';
  message: string;
}

export interface SaveResult {
  ok: boolean;
  error?: { code: string; message: string };
  warnings: SaveWarning[];
}

function writeAltMap(map: Record<string, AltModelEntry>): void {
  setSetting(ALT_KEY, { plain: JSON.stringify(map) });
}

/** 清掉某个 agent 的省电档（改 provider / 删 agent 时调；幂等） */
export function dropAltModel(agentId: string): void {
  const cur = readAltModels();
  if (!(agentId in cur)) return;
  const next = { ...cur };
  delete next[agentId];
  writeAltMap(next);
}

/**
 * 只校验、不落盘（给批量保存用：先全部校验，再统一写，避免一半写进去一半 400）。
 * - `entry=null` = 清除，永远合法
 */
export function checkAltModel(agent: Agent, entry: AltModelEntry | null): SaveResult {
  const warnings: SaveWarning[] = [];
  if (!entry) return { ok: true, warnings };
  if (!agent.provider_id) {
    return { ok: false, error: { code: 'no_provider', message: '该 agent 还没配 provider' }, warnings };
  }
  if (entry.provider_id !== agent.provider_id) {
    return {
      ok: false,
      error: { code: 'provider_mismatch', message: '省电档必须和主档同一个 provider（换家要连 key/地址一起换）' },
      warnings,
    };
  }
  if (entry.model_id.length > 200) {
    return { ok: false, error: { code: 'model_too_long', message: '模型 ID 最多 200 个字符' }, warnings };
  }
  if (!entry.custom && !isKnownModel(entry.provider_id, entry.model_id)) {
    return {
      ok: false,
      error: { code: 'unknown_model', message: '模型不在已拉取的列表里：先点「刷新」拉一次模型列表，或选「自定义…」手动输入' },
      warnings,
    };
  }
  /**
   * ★★ v0.21.9：**允许省电档和主档是同一个模型**。
   *
   *   这条限制从来不是设计决定 —— grep 遍 §30 和 v0.19 草案几十条评审，
   *   `same_model` 一次都没出现过，是实现时顺手加的闸。
   *
   *   而它堵掉的正是「同一模型、只降思考强度」这个最干净的省电路径：
   *   思考 token 按输出价计费，同一模型 high → low 单价不变、输出总量降，账单真降；
   *   对只接了一家 provider、又没有便宜模型的用户，这是**唯一能用**的省电路径。
   *
   *   ★ 同模型**且**思考等价时给 warning（不是拒绝）：归一化之后比较 ——
   *     `off` 和「留空」在本系统里等价（openai.ts 对 `off` 直接不发送 reasoning_effort），
   *     而「留空」的运行语义是**继承主档**，所以要先求有效值再比，否则会漏报。
   */
  if (entry.model_id === agent.model_id) {
    const norm = (v?: string) => (v === 'off' ? '' : (v ?? ''));
    /** 主档的思考值在 `params_json` 里（Agent 上没有拍平的 `reasoning` 字段） */
    let mainReasoning: string | undefined;
    try {
      mainReasoning = (JSON.parse(agent.params_json ?? '{}') as { reasoning?: string }).reasoning;
    } catch {
      mainReasoning = undefined;
    }
    const effAlt = entry.reasoning || mainReasoning;
    if (norm(effAlt) === norm(mainReasoning)) {
      warnings.push({
        agentId: agent.id,
        code: 'same_model_same_reasoning',
        message: '省电档和主档是同一个模型、思考强度也一样 —— 这样配了等于没配，一分钱省不下来',
      });
    }
  }
  if (entry.reasoning && entry.reasoning.length > REASONING_MAX) {
    return { ok: false, error: { code: 'reasoning_too_long', message: `思考值最多 ${REASONING_MAX} 个字符` }, warnings };
  }

  const meta = getModelMeta(entry.provider_id, entry.model_id);
  if (!meta) {
    warnings.push({ agentId: agent.id, code: 'unknown_tools', message: '这个模型没有登记能力信息，工具能力只能等实际调用时才知道' });
  } else {
    if (meta.supports_tools === 0) {
      warnings.push({ agentId: agent.id, code: 'no_tools', message: '这个模型不支持工具：省电房间里需要工具的轮次会自动回主档' });
    }
    const mainMeta = agent.model_id ? getModelMeta(entry.provider_id, agent.model_id) : null;
    if (meta.context_window != null && mainMeta?.context_window != null && meta.context_window < mainMeta.context_window) {
      warnings.push({
        agentId: agent.id,
        code: 'small_window',
        message: `窗口比主档小（${meta.context_window} < ${mainMeta.context_window}）：长对话切省电档可能超窗`,
      });
    }
    if (meta.context_window == null) {
      warnings.push({ agentId: agent.id, code: 'unknown_window', message: '这个模型没登记窗口大小：切档时没法预警超窗' });
    }
  }
  return { ok: true, warnings };
}

/**
 * 保存一个 agent 的省电档。
 * - `entry=null` = 清除（不是 400）
 * - provider 必须等于 agent 当前的 provider（不然改完 provider 就成跨家脏配置）
 */
export function setAltModel(agent: Agent, entry: AltModelEntry | null): SaveResult {
  const checked = checkAltModel(agent, entry);
  if (!checked.ok) return checked;
  if (!entry) {
    dropAltModel(agent.id);
    return checked;
  }
  writeAltMap({ ...readAltModels(), [agent.id]: entry });
  return checked;
}

/** 保存用途档；`null` = 清除。模型必须在已拉取列表里。 */
export function setUtilityModel(entry: AltModelEntry | null): SaveResult {
  const warnings: SaveWarning[] = [];
  if (!entry) {
    setSetting(UTILITY_KEY, { plain: 'null' });
    return { ok: true, warnings };
  }
  if (!isKnownModel(entry.provider_id, entry.model_id)) {
    return {
      ok: false,
      error: { code: 'unknown_model', message: '用途档模型不在已拉取的列表里：先刷新模型列表' },
      warnings,
    };
  }
  const meta = getModelMeta(entry.provider_id, entry.model_id);
  if (meta?.context_window == null) {
    warnings.push({ code: 'unknown_window', message: '没登记窗口大小：摘要会回房间档，只给门控用（utility_no_window）' });
  }
  setSetting(UTILITY_KEY, { plain: JSON.stringify(entry) });
  return { ok: true, warnings };
}

/**
 * 启动清理：把指向不存在 agent 的省电档 key 删掉（幂等）。
 * ★ 便携包恢复 / 手工改库之后 agentId 可能变，不清理的话读时虽然会忽略，
 *   但这些 key 会一直躺在 settings 里，越积越多。
 */
export function pruneOrphanAltModels(): number {
  const cur = readAltModels();
  const ids = new Set<string>();
  try {
    const rows = getDb().prepare('SELECT id FROM agents').all() as { id: string }[];
    for (const r of rows) ids.add(r.id);
  } catch {
    return 0;
  }
  const next = { ...cur };
  let removed = 0;
  for (const id of Object.keys(cur)) {
    if (!ids.has(id)) {
      delete next[id];
      removed++;
    }
  }
  if (removed) writeAltMap(next);
  return removed;
}
