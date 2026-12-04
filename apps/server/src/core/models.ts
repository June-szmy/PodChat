// 模型列表缓存（v0.11.2）：拉过一次就存下来，别每次开设置页都联网
//
// ★ 为什么要有这个文件：
//   `GET /api/providers/:id/models` 是**实时打上游**的（DeepSeek 的 /models、ollama 的 /api/tags）。
//   于是「设置 → Agent → 模型 ID」那一栏一直是个裸 input，得自己背模型名。
//   做成下拉吧，每开一次设置页就要打一次上游：慢、要 key、离线时直接空。
//
//   所以：拉成功就存进 settings（按 provider id 分键），下次先给你缓存的那份；
//   显式点「刷新」才重新联网。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

const KEY = 'models.cache';

export interface ModelListCache {
  /** provider_id → { models, at } */
  [providerId: string]: { models: string[]; at: number };
}

/** 缓存多久算过期（只用于 UI 提示「这份是 3 天前的」，不会自动清掉 —— 旧的也比没有强） */
export const STALE_MS = 7 * 24 * 3600 * 1000;

export function readModelCache(): ModelListCache {
  const row = getSetting(KEY);
  if (!row?.plain) return {};
  try {
    const parsed = JSON.parse(row.plain) as ModelListCache;
    // 拷一遍并剔掉脏数据，别把错误的形状传给 UI
    const out: ModelListCache = {};
    for (const [pid, v] of Object.entries(parsed ?? {})) {
      if (!v || !Array.isArray(v.models)) continue;
      out[pid] = { models: v.models.filter((m) => typeof m === 'string' && m), at: Number(v.at) || 0 };
    }
    return out;
  } catch {
    return {};
  }
}

/** 存一个 provider 的模型列表。空列表不覆盖旧的（离线拉空不该把好数据冲掉） */
export function saveModelList(providerId: string, models: string[]): ModelListCache {
  const clean = [...new Set(models.filter((m) => typeof m === 'string' && m.trim()))].sort();
  const cur = readModelCache();
  if (clean.length === 0) return cur;
  const next: ModelListCache = { ...cur, [providerId]: { models: clean, at: Date.now() } };
  setSetting(KEY, { plain: JSON.stringify(next) });
  return next;
}

/** 删掉某个 provider 的缓存（provider 被删时调用，免得缓存里留孤儿） */
export function dropModelList(providerId: string): void {
  const cur = readModelCache();
  if (!cur[providerId]) return;
  const next = { ...cur };
  delete next[providerId];
  setSetting(KEY, { plain: JSON.stringify(next) });
}

/** 所有 provider 的模型合并成一个去重列表（给「自定义」输入框做 datalist 用） */
export function allKnownModels(cache: ModelListCache = readModelCache()): string[] {
  const set = new Set<string>();
  for (const v of Object.values(cache)) for (const m of v.models) set.add(m);
  return [...set].sort();
}
