// 全局运行时限：单 turn 回复超时（v0.14.7）
//
// ★ 为什么从常量改成设置项：60 秒是拍脑袋定的，长回复/慢模型经常撞上；
//   而刹车（§26）已经是「出事先止损」的那道闸，所以「不设超时」是可以接受的选项。
// ★ 0 = 不设超时（不是「立刻超时」）。空/undefined 写进来也归 0。
// ★ 每次 turn 开始时现读，改完**不用重启**。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

/** 没配过的默认值：和 v0.14.6 之前的行为一致 */
export const DEFAULT_TURN_TIMEOUT_MS = 60_000;
/** 上限 1 小时：再长就不是「超时」而是「忘了」 */
export const MAX_TURN_TIMEOUT_MS = 3_600_000;

const KEY = 'llm.turn_timeout_ms';

/** 读：没配过 / 坏数据 → 默认 60s；显式 0 → 0（不设超时） */
export function readTurnTimeoutMs(): number {
  const row = getSetting(KEY);
  if (!row?.plain) return DEFAULT_TURN_TIMEOUT_MS;
  const raw = String(row.plain).trim();
  if (raw === '') return 0; // 留空 = 不设
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TURN_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_TURN_TIMEOUT_MS);
}

/**
 * 写：`null` / `''` / `0` → 0（不设超时）；其余必须是 0~1 小时的毫秒数。
 * ★ 返回结果而不是抛错，路由层好翻译成 400 与具体原因。
 */
export function writeTurnTimeoutMs(input: number | null | undefined): { ok: true; ms: number } | { ok: false; error: string } {
  if (input === null || input === undefined) {
    setSetting(KEY, { plain: '0' });
    return { ok: true, ms: 0 };
  }
  const n = Number(input);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: '超时必须是 ≥0 的毫秒数（0 或留空 = 不设超时）' };
  }
  const ms = Math.floor(n);
  if (ms > MAX_TURN_TIMEOUT_MS) {
    return { ok: false, error: `最多 ${MAX_TURN_TIMEOUT_MS / 1000} 秒（你用的是 ${Math.round(ms / 1000)} 秒）` };
  }
  setSetting(KEY, { plain: String(ms) });
  return { ok: true, ms };
}

// ---------------------------------------------------------------- 后台调用的 temperature（v1.5）
//
// 背景：v1.4.0 给 agent 轮次做了「键不存在 = 不发送」（有些上游模型不收 temperature，传了就 400，
//   而且不计用量）。但**三个后台调用**还写死着：门控 0 / 摘要 0.3 / 反思 0.4。
//   它们撞上严格模型时是**悄悄失败**的 —— 门控失败退安全值、摘要失败退原文，页面上看不出来。
//
// ★ 做成「一个勾」而不是自动重试（2026-12-06 三人评审一致）：
//   自动重试要在三处各写一遍 400 判据，而且重试会让门控多花一次钱；
//   勾掉就等于「这家模型不收温度」这件事由用户告诉系统一次。
// ★ 默认 **发送**（true）—— 与 v1.4.0 之前的行为一致，不偷偷改口径。

const BG_TEMP_KEY = 'llm.background_temperature';

/** 后台调用要不要带 temperature（默认 true = 带）。 */
export function sendBackgroundTemperature(): boolean {
  return (getSetting(BG_TEMP_KEY)?.plain ?? '1') === '1';
}

/** 写：只有明确的假值才关掉，其余一律当成开（路由层不再另做校验）。 */
export function writeSendBackgroundTemperature(input: unknown): boolean {
  const on = !(input === false || input === 0 || input === '0' || input === 'false');
  setSetting(BG_TEMP_KEY, { plain: on ? '1' : '0' });
  return on;
}
