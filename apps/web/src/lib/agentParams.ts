// agent 参数的读写口径（v1.4.0）—— **纯函数，验收直接 import**
//
// 为什么要有这一层：`Settings.tsx` 里的 `toAgentDraft()` 长在组件文件里，
// 验收想测「读回时有没有把状态吃掉」只能做静态字符串匹配（弱断言），
// 变异测试也跟着虚。评审（小嘎 / 小咪第 5 轮）两条都要求把它抽出来。
//
// ★ 抽出来守的是一个具体的坑，不是抽象洁癖：
//   `temperature: a?.params?.temperature ?? 0.8`
//   这一行会把「键不存在」（= 用户勾了「不发送」）变成 0.8 —— **正好把要表达的状态吃掉**。
//   和 v1.4.0 #2 那次 `max_tokens ?? 1024` 是同一个形状，同一个文件里第二次。
//
// 口径（写在这里是为了让验收能断言）：
//   · `temperature` 键**不存在** = 不发送（适配器那边 `!== undefined` 天然认这个）
//   · 键存在且是数字 = 发送这个值（包括 0，0 是合法温度，不是「没设」）
//   · 存 null / -1 / 设成 1 都是错的表达：
//       null  → JSON 里会变成 `"temperature":null`，各家处理不一致（有的当 0、有的报错）
//       1     → 把「这家不能设温度」偷换成「这家温度是 1」，语义错，别的模型又坏
//
// Created by Zhili
// Executive Produced by June

/** 新建 agent 的默认温度。与 `repo.ts:197` 的 `{temperature: 0.8, ...}` 同一口径。 */
export const DEFAULT_TEMPERATURE = 0.8;

/** 温度的可选范围（与 `Settings.tsx` 输入框的 min/max 一致） */
export const TEMPERATURE_MIN = 0;
export const TEMPERATURE_MAX = 2;

export interface TemperatureReading {
  /** 要发给上游的值；`undefined` = 不发送 */
  value: number | undefined;
  /** 用户在界面上该看到的「不发送」勾选状态 */
  unset: boolean;
}

/**
 * 从 agent 的 `params` 读温度。
 *
 * ★★ 判据是 `'temperature' in params`，**不是** `params.temperature ?? 0.8`。
 *   后者会把「键不存在」兜成 0.8，让「不发送」这个状态永远读不回来。
 *
 * @param params agent 的 `params`（可以是 null / 残缺，不会抛）
 * @param opts.isNew 新建（没有 agent）时为 true —— 这时给默认值 0.8，而不是「不发送」
 */
export function readTemperature(
  params: Record<string, unknown> | null | undefined,
  opts: { isNew?: boolean } = {},
): TemperatureReading {
  const p = params ?? {};
  if (!('temperature' in p)) {
    // 新建：默认 0.8（六月定的现状值，别默认「不发送」）；
    // 编辑：键不在 = 用户主动选的「不发送」，原样保留。
    return opts.isNew ? { value: DEFAULT_TEMPERATURE, unset: false } : { value: undefined, unset: true };
  }
  const raw = p.temperature;
  // 键在、但值是 null/非数字 = 脏数据。当「不发送」处理（宁可少发一个参数，也别发个错的）。
  if (raw === null || raw === undefined || typeof raw !== 'number' || !Number.isFinite(raw)) {
    return { value: undefined, unset: true };
  }
  return { value: raw, unset: false };
}

/**
 * 存回去：勾了「不发送」就把键**删掉**，不是设 null。
 *
 * ★ 输入是「已有的 params」，输出是「要写回库的新 params」——
 *   其他键（max_tokens / reasoning / top_p）原样带过去，一个不许丢。
 */
export function writeTemperature(
  params: Record<string, unknown> | null | undefined,
  reading: { value: number | undefined },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(params ?? {}) };
  if (reading.value === undefined) {
    delete next.temperature;
  } else {
    next.temperature = reading.value;
  }
  return next;
}

/** 界面上把输入框里的字符串解析成温度；空串 / 非法 = 不发送（undefined） */
export function parseTemperatureInput(raw: string): number | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(TEMPERATURE_MAX, Math.max(TEMPERATURE_MIN, n));
}
