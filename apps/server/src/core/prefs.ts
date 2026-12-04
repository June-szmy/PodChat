// 界面偏好：跟「用户资料」分开 —— 资料是 agent 眼里的你，偏好只是这个界面怎么摆。
//
// ★ 为什么放服务端而不是 localStorage：
//   这台机器可能同时开两个浏览器（家里电脑 + 手机局域网），
//   偏好只存 localStorage 的话，「私聊自动弹卡」在两台设备上会各说各话。
//   代价是每次改要多一次 PUT，可以忽略。
//
// Created by Zhili
// Executive Produced by June
import { getSetting, setSetting } from './repo.js';

/** 外观：浅色 / 夜间（深灰）/ 跟随系统 */
export type ThemeMode = 'light' | 'dark' | 'auto';
const THEMES: ThemeMode[] = ['light', 'dark', 'auto'];

/** ★ v0.21.9：成本显示单位。**只是显示**，账本永远存人民币。 */
export type CostUnit = 'cny' | 'usd';
const UNITS: CostUnit[] = ['cny', 'usd'];

/**
 * ★ 2026-12-01（六月）：工具卡显示模式。
 *   `all`    = 全部显示（默认，排查/工作模式）
 *   `errors` = 只显示失败项（闲聊模式；成功卡整张不渲染，失败卡照常显示）
 *   ★ 这是**纯视图**偏好，不影响导出/统计/落库。
 */
export type ToolCardsMode = 'all' | 'errors';
const TOOL_CARDS: ToolCardsMode[] = ['all', 'errors'];

export interface Prefs {
  /** 进入私聊时自动打开档案卡浮层。默认关：自动弹窗比看不到更烦。 */
  dmAutoCard: boolean;
  /** 外观（v0.14.3）：默认浅色，和以前一样 */
  theme: ThemeMode;
  /**
   * ★ v0.21.9：金额显示单位（全站跟随）。
   *   美元只在「汇率已设」时真正生效，没设时各处回落人民币并给顶部提示。
   */
  costUnit: CostUnit;
  /** ★ 2026-12-01：工具卡显示模式（纯视图） */
  toolCards: ToolCardsMode;
}

const KEY = 'ui.prefs';

export const DEFAULT_PREFS: Prefs = {
  dmAutoCard: false,
  theme: 'light',
  costUnit: 'cny',
  toolCards: 'all',
};

/** 读偏好：坏数据 / 缺字段都回默认值，绝不因为一个偏好把 bootstrap 弄挂 */
export function readPrefs(): Prefs {
  const row = getSetting(KEY);
  if (!row?.plain) return { ...DEFAULT_PREFS };
  try {
    const parsed = JSON.parse(row.plain) as Partial<Prefs>;
    return {
      dmAutoCard: typeof parsed.dmAutoCard === 'boolean' ? parsed.dmAutoCard : DEFAULT_PREFS.dmAutoCard,
      theme: THEMES.includes(parsed.theme as ThemeMode) ? (parsed.theme as ThemeMode) : DEFAULT_PREFS.theme,
      costUnit: UNITS.includes(parsed.costUnit as CostUnit) ? (parsed.costUnit as CostUnit) : DEFAULT_PREFS.costUnit,
      toolCards: TOOL_CARDS.includes(parsed.toolCards as ToolCardsMode)
        ? (parsed.toolCards as ToolCardsMode)
        : DEFAULT_PREFS.toolCards,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function writePrefs(patch: Partial<Prefs>): Prefs {
  const next: Prefs = { ...readPrefs() };
  if (typeof patch.dmAutoCard === 'boolean') next.dmAutoCard = patch.dmAutoCard;
  if (THEMES.includes(patch.theme as ThemeMode)) next.theme = patch.theme as ThemeMode;
  if (UNITS.includes(patch.costUnit as CostUnit)) next.costUnit = patch.costUnit as CostUnit;
  if (TOOL_CARDS.includes(patch.toolCards as ToolCardsMode)) next.toolCards = patch.toolCards as ToolCardsMode;
  setSetting(KEY, { plain: JSON.stringify(next) });
  return next;
}
