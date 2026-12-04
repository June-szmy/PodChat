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
