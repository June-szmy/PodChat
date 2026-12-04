// 数据库元信息：路径、迁移版本
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import { dataDir } from '../config.js';
import { DESIGN_VERSION, SCHEMA_VERSION, getDb } from './index.js';

export function mainDbPath(): string {
  return path.join(dataDir(), 'app.db');
}

/**
 * `/api/health` 的 `schema` 块。
 *
 * ★ v0.21.13：新增 `ahead` / `warn` —— **库比程序新**（或版本号本身坏了）要让用户看得见。
 *
 *   ★ 状态**现场算**，不缓存：一次进程可能反复开关库（`accept-lineage` 就是），
 *     模块级变量忘了重置就会串到下一个库（评审一致要求）。
 *   ★ 为什么必须进 `/api/health` 而不只打日志：v0.15 那次「vault 锁着时日志一行没有」
 *     的教训 —— **日志看不见等于没提示**（`SCHEMA-REGISTRY.md` 已定过这个口径）。
 *   ★ `version` 字段保持「库里读出来是多少就报多少」，不替坏值兜底成 0 以外的数；
 *     坏值时报 0 并给 `warn`，让人一眼看出「这不是一个正常版本号」。
 */
export function migrationStatus(): {
  /**
   * 库里读出来的 schema 版本。
   * ★ 读不出合法整数时是 **null**（不是 0、也不是 NaN）—— `NaN` 经 JSON 会变成 `null`，
   *   与其让它「意外」变成 null，不如类型上就写明「可能是 null = 不知道」。
   */
  version: number | null;
  design: string;
  lineage?: Record<string, string>;
  /** 库比程序新时才有：`found` = 库版本，`known` = 本程序认识的版本 */
  ahead?: { found: number; known: number };
  /** 人话提示（`newer` / `corrupt` 两种）。没有异常时不出现 */
  warn?: string;
} {
  const row = getDb().prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: unknown } | undefined;
  let lineage: Record<string, string> = {};
  try {
    const rows = getDb().prepare('SELECT key, value FROM db_lineage').all() as unknown as { key: string; value: string }[];
    lineage = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  } catch {
    lineage = {};
  }

  const raw = row?.version;
  const v = Number(raw);
  const valid = Number.isInteger(v) && v > 0;
  const out: ReturnType<typeof migrationStatus> = {
    version: valid ? v : null,
    design: DESIGN_VERSION,
    lineage,
  };

  if (!Number.isInteger(v) || v < 1) {
    out.warn = `schema_version 读不出合法整数（原值：${JSON.stringify(raw ?? null)}）。不改写，按「版本未知」处理。`;
  } else if (v > SCHEMA_VERSION) {
    out.ahead = { found: v, known: SCHEMA_VERSION };
    out.warn = `这个库是更新的版本建的（库 schema v${v}，本程序只到 v${SCHEMA_VERSION}）。不改写版本号；新表/新枚举值本程序不认识，别用旧版往里写。`;
  }
  return out;
}
