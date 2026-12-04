// 浮层位置：夹边界 + 拖动阈值（纯函数，验收直接 import）
//
// 起因（六月 2026-11-24）：档案卡和设置面板都是死的——居中摆着，挡住后面的内容也挪不开。
//   要的是「能拖到旁边，一边看一边聊」，**不改大小、不记位置**（六月已确认）。
//
// 几条口径（写在这里是为了能断言，不是为了好看）：
//   · 位移用 `transform: translate()` 叠加在「原本居中」的位置上，**不用 left/top**。
//     居中交给 flex，窗口 resize 时自动重新居中，偏移量自然叠上去。
//   · **标题栏必须留在视口里**。这是最容易漏的一条：只做「四条边各留 40px」的话，
//     往上拖 560px 时底边还剩 40px「满足条件」，但标题栏和 ✕ 已经飞出屏幕上沿，
//     鼠标再也够不着 —— 只能杀进程。
//   · **左右余量不一样**（左 96 / 右 40）。往左拖到底时露出来的是标题栏右端，
//     那里正好是 ✕（约 32~40px，还带着 stopPropagation）；只留 40px 的话
//     用户看得见 ✕ 却抓不到标题空白区，只能关掉重开。
//   · 坐标语义：入参 `x / y` 一律是**视口坐标**（getBoundingClientRect 那一套），
//     返回的才是**偏移量**。这两个混了的话 `y >= 0` 会完全反掉。
//
// Created by Zhili
// Executive Produced by June

/** 右边界：至少露这么多（往右拖到底时看到的是标题文字，够抓） */
export const FLOAT_MIN_VISIBLE = 40;
/** 左边界：至少露这么多（往左拖到底时看到的是 ✕ 那一侧，要留出抓手的空白） */
export const FLOAT_MIN_VISIBLE_LEFT = 96;
/** 标题栏至少要在视口内留这么多，才抓得住 */
export const FLOAT_HANDLE_MIN = 24;
/** 位移超过这个像素才算「拖动过」，用来吞掉拖动结束那次误触 click */
export const DRAG_THRESHOLD = 3;

export interface FloatRect {
  /** 视口坐标（左） */
  x: number;
  /** 视口坐标（上） */
  y: number;
  w: number;
  h: number;
  vw: number;
  vh: number;
}

export interface Offset {
  x: number;
  y: number;
}

/**
 * 复位值。
 * ★ 必须是**函数**：v1.1 设计稿写的是 `export const ZERO_OFFSET: Offset`，
 *   那做不到「每次返回新对象」——常量引用一旦被下游改了，第二次复位就带着脏值。
 */
export function zeroOffset(): Offset {
  return { x: 0, y: 0 };
}

function finite(n: number, fallback: number): number {
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 把**实际矩形的视口坐标**夹进视口，返回夹好的 `{ x, y }`。
 *
 * 约束（全部按视口坐标，这里没有「偏移」的概念）：
 *   ① `y >= 0`                       标题栏不许飞出屏幕上沿
 *   ② `y <= vh - FLOAT_HANDLE_MIN`   至少留把手高度，别整块沉下去
 *   ③ `x >= -(w - 96)`               往左最多露 96px（✕ 之外还有空白可抓）
 *   ④ `x <= vw - 40`                 往右最多露 40px（露的是标题文字，够抓）
 *   ⑤ 浮层比视口**高**               y 的区间照样是 ①②，居中位置为负时就被推到 0
 *   ⑥ 浮层比视口**宽**               x 收紧成 `[vw - w, 0]`：从右对齐滑到左对齐，
 *                                     再往外滑只会露空白，而且会把 ✕ 推出去
 *   ⑦ NaN / Infinity                 回落「目标视口内可见」的保守值
 */
export function clampFloatRect(rect: FloatRect): { x: number; y: number } {
  const vw = Math.max(0, finite(rect.vw, 0));
  const vh = Math.max(0, finite(rect.vh, 0));
  const w = Math.max(0, finite(rect.w, 0));
  const h = Math.max(0, finite(rect.h, 0));

  // ---- y：上边界是硬条件（标题栏），下边界只要求露个把手
  const yLo = 0;
  let yHi = vh - FLOAT_HANDLE_MIN;
  if (yHi < yLo) yHi = yLo; // 视口比把手还矮：优先保上边界
  let y = finite(rect.y, yLo);
  y = Math.min(Math.max(y, yLo), yHi);
  // 比视口高的浮层：居中位置是负数，夹一下正好顶边对齐视口顶
  if (h > vh) y = yLo;

  // ---- x：宽浮层换一套区间（⑥），否则用 ③④
  let x: number;
  if (w > vw) {
    const lo = vw - w; // 右对齐：✕ 贴在视口右缘
    const hi = 0; // 左对齐
    x = Math.min(Math.max(finite(rect.x, hi), lo), hi);
  } else {
    const lo = Math.min(0, FLOAT_MIN_VISIBLE_LEFT - w); // ③，窄浮层时退化成 0
    const hi = Math.max(0, vw - FLOAT_MIN_VISIBLE); // ④，视口极窄时退化成 0
    x = Math.min(Math.max(finite(rect.x, lo), lo), hi);
  }

  return { x, y };
}

/**
 * 把偏移夹进视口。
 *
 * @param rect   拖动后的**目标矩形**（视口坐标）
 * @param origin 浮层**没有偏移时**的矩形位置（视口坐标）——也就是 flex 居中给的那个位置
 * @returns 要写进 `transform: translate()` 的偏移
 *
 * ★ 返回值是 `夹好的位置 - origin`，不是夹好的位置本身：
 *   居中位置由 CSS 决定，JS 只负责在这个基准上叠一个偏移。
 */
export function clampFloatPos(rect: FloatRect, origin: { x: number; y: number }): Offset {
  const c = clampFloatRect(rect);
  const ox = finite(origin.x, 0);
  const oy = finite(origin.y, 0);
  return { x: c.x - ox, y: c.y - oy };
}

/** 位移是否达到拖动阈值（吞误触 click 用） */
export function isDragMoved(dx: number, dy: number): boolean {
  const x = finite(dx, 0);
  const y = finite(dy, 0);
  return Math.hypot(x, y) >= DRAG_THRESHOLD;
}

/** 写进 style 的 transform 值 */
export function offsetTransform(o: Offset): string {
  return `translate(${finite(o.x, 0)}px, ${finite(o.y, 0)}px)`;
}
