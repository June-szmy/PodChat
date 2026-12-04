// 金额格式化：账本永远是人民币，美元只是显示层换算（纯函数，验收直接 import）
//
// 起因（六月 2026-11-24）：成本页只能看人民币，而用户手上的价目表很多是美元标价。
//
// 三条口径（写在这里是为了能断言）：
//   · **`cost_ledger.cost` 永远是人民币**，这里的换算只影响显示，绝不回写。
//   · **汇率没设就不给切美元**：不假装能换算。回落人民币 + 面板顶部一行提示，
//     **不往每个单元格里拼「（未设汇率）」** —— 那会把数字列撑到换行（吉米奈第一轮提的）。
//   · **静态参考价不跟随**：比如「每 1000 次 ¥5」那种供应商口径的文案，
//     跟着本地人工汇率漂成 `$0.69` 既没意义也不准确，保留人民币原文。
//
// Created by Zhili
// Executive Produced by June

export type CostUnit = 'cny' | 'usd';

export interface MoneyCtx {
  unit: CostUnit;
  /** 1 美元 = 多少人民币；<= 0 = 未设 */
  rate: number;
}

/** 汇率可用吗 */
export function rateReady(rate: number): boolean {
  return Number.isFinite(rate) && rate > 0 && rate <= 1000;
}

/** 人民币 → 显示单位的数值（不格式化） */
export function fromStored(cny: number, unit: CostUnit, rate: number): number {
  const v = Number(cny);
  if (!Number.isFinite(v)) return 0;
  if (unit === 'cny' || !rateReady(rate)) return v;
  return v / rate;
}

/**
 * 把「用户填的金额」折成人民币入库。
 * @returns null = 汇率未设（调用方必须拦住，不能静默按 0 存）
 */
export function toStored(amount: number, unit: CostUnit, rate: number): number | null {
  const a = Number(amount);
  if (!Number.isFinite(a)) return null;
  if (unit === 'cny') return a;
  if (!rateReady(rate)) return null;
  return a * rate;
}

/** 数字格式化：小数位按量级自适应（小额给 4 位，太小的走科学计数） */
export function formatAmount(n: number): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (v === 0) return '0';
  const abs = Math.abs(v);
  if (abs < 0.0001) return v.toExponential(2);
  if (abs < 1) return v.toFixed(4);
  if (abs < 100) return v.toFixed(2);
  return v.toFixed(1);
}

/**
 * 格式化金额。
 *
 * ★ 未设汇率时**安静回落人民币** —— 不拼后缀（后缀会把数字列撑爆）。
 *   提示由面板顶部统一给一行。
 */
export function formatMoney(cny: number, ctx: MoneyCtx): string {
  const unit: CostUnit = ctx.unit === 'usd' && rateReady(ctx.rate) ? 'usd' : 'cny';
  const v = fromStored(cny, unit, ctx.rate);
  return `${unit === 'usd' ? '$' : '¥'}${formatAmount(v)}`;
}

/** 这条账该用哪个单位（拿不到汇率就当人民币） */
export function effectiveUnit(unit: CostUnit, rate: number): CostUnit {
  return unit === 'usd' && rateReady(rate) ? 'usd' : 'cny';
}
