// 工具预算（v0.14.10）：单次读多少 / 每 turn 读多少 / 一轮能跑几轮工具
//
// ★ 为什么从常量改成可配：这三条是「实用 vs 成本」的同一根旋钮。
//   v0.14 定的 8KB / 64KB / 2 轮在普通问答上没问题，但**读长文档会卡死**：
//   一份 447 行 / 29KB 的规格，8KB 要 4 次、64KB 只够两次、2 轮根本不给你第三次 ——
//   三个闸任何一层卡住都读不完（11-22 让千问评审设计稿时实测）。
// ★ 默认按「实用」给足：64KB / 128KB / 4 轮；**省钱模式**是一键把三个值写成 8KB / 64KB / 2 轮
//   （= v0.14 的行为）。省不省钱是用户的选择，不是我们替他定死的默认值。
// ★ 只认整数 + 夹在范围内；坏数据回落默认（和 autolock 一个口径）。
// ★ 设置**每轮现读**：改完下一轮生效、不用重启。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

export interface ToolBudget {
  /** 单次 read_file / list_dir / search_files 最多吐多少字节进上下文 */
  readBytes: number;
  /** 一个 turn 里累计能读多少字节 */
  turnReadBytes: number;
  /** 一个 turn 最多几轮工具循环 */
  toolRounds: number;
}

/** 默认（实用优先）：一次能读完绝大多数文档 */
export const BUDGET_DEFAULTS: ToolBudget = { readBytes: 64 * 1024, turnReadBytes: 128 * 1024, toolRounds: 4 };
/** 省钱模式：回到 v0.14 的口径 */
export const BUDGET_FRUGAL: ToolBudget = { readBytes: 8 * 1024, turnReadBytes: 64 * 1024, toolRounds: 2 };

/**
 * ★★ 2026-11-25：三个上限全部抬到 **1MB**。
 *
 *   起因：当天让吉米奈评审 8 个源码文件（约 300KB），它在 128KB/轮的额度上连撞三次
 *   「本轮读取额度已用完」，跑了 6 轮工具、188 秒、正文只剩 5 个字。
 *   定稿轮群里问「硬上限调多高」，千问 / 吉米奈 / 小克**三人一致 1MB**
 *   （完整意见见 `docs/reviews/REVIEW-20261125-工具预算硬上限-三人意见.md`）。
 *
 *   ★ 为什么不是 2MB 或 4MB：真正的天花板是**模型上下文**，不是字节。
 *     1MB 中文 ≈ 24 万 token，1MB 英文代码 ≈ 26 万 token —— 已经超过多数模型的窗口。
 *     再往上调只会「读得进来但塞不进上下文」，白花钱。
 *   ★ 默认值**不动**（还是 64KB / 128KB / 4 轮）：小克那句「硬上限只是保险丝，
 *     不是常规用量」是这个决策的根据。要整份读时才传 `limit:0` 或改设置。
 */
export const BUDGET_RANGES: Record<keyof ToolBudget, { min: number; max: number; label: string }> = {
  readBytes: { min: 8 * 1024, max: 1024 * 1024, label: '单次读取' },
  turnReadBytes: { min: 64 * 1024, max: 1024 * 1024, label: '每轮读取' },
  /**
   * ★★ v0.21.8：基础轮数上限 8 → **64**。
   *
   *   v0.21.0 已经删掉运行时硬顶（`TOOL_ROUND_HARD_MAX`），但**设置范围还卡在 2~8** ——
   *   于是「没有硬上限」这句话只在 8 以内成立：填 10 会被 `clampOne()` 拒掉，
   *   报的还是「只能是 2~8 之间的整数」。用户看到的就是「说好没上限，怎么填不进去」。
   *
   *   现在基础轮数放到 64；真正跑起来的总轮数由 `TOOL_ROUND_CEILING` 兜底。
   */
  toolRounds: { min: 2, max: 64, label: '工具轮数' },
};

/**
 * ★ v0.21.8：运行时天花板 = **64 轮**（含截断补偿）。
 *
 *   为什么还要留一个数：一轮工具 = 一次 LLM 调用，64 轮已经是「一个 turn 里
 *   连续 64 次请求」；真跑满了，用户在成本面板会看到一条离谱的账。
 *   所以「不封顶」的正确说法是「不再在 8 那里悄悄截断，而是有一个说得出口的天花板」。
 *
 *   ★ 它和「设置范围」是**两个数**：范围管「你能填多少」，天花板管「真跑多少」。
 *     合并成一个会让「填 64 却只跑 64」和「填 8 截断补偿到 12」都说不清。
 */
export const TOOL_ROUND_CEILING = 64;

/** 截断补偿：只要有截断信号 → 多给 `ceil(基础轮数 / 2)` 轮（只加一次，不累加） */
export function truncationBonus(base: number): number {
  const b = Math.max(BUDGET_RANGES.toolRounds.min, Math.min(BUDGET_RANGES.toolRounds.max, base));
  return Math.ceil(b / 2);
}
const KEYS: Record<keyof ToolBudget, string> = {
  readBytes: 'files.read_bytes',
  turnReadBytes: 'files.turn_read_bytes',
  toolRounds: 'llm.tool_rounds',
};

function clampOne(key: keyof ToolBudget, raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null;
  const r = BUDGET_RANGES[key];
  if (n < r.min || n > r.max) return null;
  return n;
}

/** 把字节数渲染成人话（1MB / 512KB），错误文案里用 */
function kb(n: number): string {
  if (n >= 1024 * 1024) return `${n / 1024 / 1024} MB`;
  return `${n / 1024} KB`;
}

/**
 * ★★ 2026-11-25：新增「带原因的校验」，给 `writeToolBudget` 用。
 *
 *   `clampOne()` 对「没给值」和「给了但越界」**都返回 null** ——
 *   读侧那是对的（坏数据回落默认），**写侧就是坑**：
 *   六月当天想填 `turnReadBytes = 1024KB`，被 `RANGES.max = 512KB` 挡住，
 *   结果不是报错、是**静默变成 512** ——UI 上写着「保存成功」，跑的是另一个数。
 *
 *   现在写侧改用这个函数：越界给明确的 400 + 说清「上限多少、你填的是多少」。
 */
function checkOne(key: keyof ToolBudget, raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const r = BUDGET_RANGES[key];
  const s = String(raw ?? '').trim();
  if (s === '') return { ok: false, error: `${r.label}不能是空的（留空 = 回默认，请别传这一项）` };
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return { ok: false, error: `${r.label}必须是整数（收到 ${JSON.stringify(String(raw))}）` };
  }
  if (n < r.min || n > r.max) {
    const unit = key === 'toolRounds' ? '轮' : '';
    const show = (x: number) => (key === 'toolRounds' ? `${x} ${unit}` : kb(x));
    return { ok: false, error: `${r.label}只能是 ${show(r.min)} ~ ${show(r.max)}（你填的是 ${show(n)}）` };
  }
  return { ok: true, value: n };
}

/** 读：没配过 / 坏数据 / 越界 → 回落默认 */
export function readToolBudget(): ToolBudget {
  const out = { ...BUDGET_DEFAULTS };
  for (const key of Object.keys(KEYS) as (keyof ToolBudget)[]) {
    const row = getSetting(KEYS[key]);
    if (!row || row.plain === null || row.plain === undefined) continue;
    const n = clampOne(key, row.plain);
    if (n !== null) out[key] = n;
  }
  return out;
}

/**
 * 写：允许只传一部分；每一项都要过范围校验，任何一项不合法就整单拒（不半写）。
 *
 * ★ 2026-11-25 两处收紧：
 *   ① 越界**报错**而不是静默回落默认值（见 `checkOne` 的注释）；
 *   ② 加一条**联动校验** `readBytes <= turnReadBytes` ——
 *      不然能存进「单次 256KB + 整轮 64KB」这种自相矛盾的配置，
 *      实际效果是单次永远读不满（整轮先耗尽），而设置页看着一切正常。
 */
export function writeToolBudget(patch: Record<string, unknown>): { ok: true; budget: ToolBudget } | { ok: false; error: string } {
  const next: Partial<ToolBudget> = {};
  for (const key of Object.keys(KEYS) as (keyof ToolBudget)[]) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      // 显式清空 = 回默认（不是 0）
      next[key] = BUDGET_DEFAULTS[key];
      continue;
    }
    const r = checkOne(key, raw);
    if (!r.ok) return { ok: false, error: r.error };
    next[key] = r.value;
  }
  /**
   * ★ 联动校验要在**合并后**的值上做：patch 可能只改一个，
   *   另一个得从当前生效值里取（否则「只改 readBytes」这条永远查不到冲突）。
   */
  const cur = readToolBudget();
  const merged = { ...cur, ...next };
  if (merged.readBytes > merged.turnReadBytes) {
    return {
      ok: false,
      error: `单次读取（${kb(merged.readBytes)}）不能大于每轮读取（${kb(merged.turnReadBytes)}）—— 那样单次永远读不满，整轮会先耗尽`,
    };
  }
  for (const [key, val] of Object.entries(next)) {
    setSetting(KEYS[key as keyof ToolBudget], { plain: String(val) });
  }
  return { ok: true, budget: readToolBudget() };
}

/**
 * 这一轮实际允许几轮工具：基础轮数 + 截断补偿。
 * ★ 补偿只由「本轮出现过截断信号」触发，且**只加一次**（不累加）——否则无上限 + 反复截断 = 无限轮。
 * ★ 2026-11-23 起**取消运行时硬上限 8**：基础轮数受设置范围约束，补偿按一半给
 *   （base=2→3、4→6、8→12、64→96）。
 * ★ v0.21.8：上限放到 64，但**总轮数仍有 `TOOL_ROUND_CEILING = 64` 兜底** ——
 *   「不封顶」是「不再在 8 那里悄悄截断」，不是「真能跑 96 轮」。
 *   时间由 turn 超时兜底、读取量由 turnReadBytes 兜底。
 */
export function roundsWithBonus(base: number, sawTruncated: boolean): number {
  const b = Math.max(BUDGET_RANGES.toolRounds.min, Math.min(BUDGET_RANGES.toolRounds.max, base));
  const total = sawTruncated ? b + truncationBonus(b) : b;
  return Math.min(total, TOOL_ROUND_CEILING);
}

/** 成本面板的上界要用「最坏情况」：基础轮数 + 补偿 */
export function worstCaseRounds(base: number): number {
  return roundsWithBonus(base, true);
}
