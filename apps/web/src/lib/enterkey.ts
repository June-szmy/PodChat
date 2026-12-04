// 输入框里「按 Enter 该干嘛」的判定（v0.23.1）
//
// ★ 为什么要一个纯函数：手机上没有 Shift，以前那条 `Enter && !shiftKey && !ctrlKey → 发送`
//   在手机上等于「Enter 只会发送」，用户没法换行（六月 2026-11-30 实测报的）。
//   判据写成纯函数，就能用真值表测，不用开浏览器。
//
// ★ 设备判据只认 `pointer: coarse`：
//   `maxTouchPoints > 0` 会把所有带触摸屏的笔记本（Surface 那类）都算成手机 ——
//   它们主指针还是鼠标，按桌面逻辑走才对（评审 3/3 一致）。
//   查询要**在按键那一刻现算**，别在模块加载时算一次：平板接键盘、折叠屏切换都会变。
//
// Created by Zhili
// Executive Produced by June

export type EnterAction = 'send' | 'newline' | 'none';

/**
 * 主指针是不是「粗指针」（手指）。
 * ★ 环境没有 `matchMedia`（老浏览器 / SSR / 测试）时返回 false —— 走桌面逻辑，不抛。
 */
export function isCoarsePointer(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/**
 * 一次 Enter 该产出什么。
 *
 * | 场景 | 结果 |
 * |---|---|
 * | 输入法组字中（`isComposing` 或 `keyCode === 229`） | `none`（交给输入法） |
 * | 触屏 + Enter | `newline` |
 * | 触屏 + Ctrl/Cmd+Enter | `send`（外接键盘的退路） |
 * | 桌面 + Enter | `send` |
 * | 桌面 + Shift+Enter | `newline` |
 * | 非 Enter 键 | `none` |
 *
 * ★ `composing` 要由调用方算好：Safari 里 `compositionend` 先于 keydown 触发，
 *   那时 `isComposing` 已经回 false，所以还得看 `keyCode === 229`（评审小克/猫猫点的）。
 */
export function enterAction(o: {
  key?: string;
  shift?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  composing?: boolean;
  /** 不传就现查 `isCoarsePointer()` */
  touch?: boolean;
}): EnterAction {
  if (o.composing) return 'none';
  if (o.key !== 'Enter') return 'none';
  const touch = o.touch ?? isCoarsePointer();
  const mod = !!(o.ctrl || o.meta);
  if (touch) return mod ? 'send' : 'newline';
  if (o.shift) return 'newline';
  return 'send';
}
