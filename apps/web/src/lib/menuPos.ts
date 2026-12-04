// 右键菜单的定位（v0.21.13）
//
// ★ 为什么不复用 `lib/floatpos.ts` 的 `clampFloatRect`：
//   那套的语义是**可拖动的浮层**（`y >= 0` 硬保标题栏、左边最多露 96px、右边露 40px），
//   而菜单要的是「**整块**留在视口内 + 贴鼠标 + 靠边时翻转」。
//   两套判据混在一起，以后谁都说不清某条边界归谁 —— 所以单独一个纯函数。
//
// ★ 纯函数：验收可以直接 import 跑，不用真起浏览器。
//
// Created by Zhili
// Executive Produced by June

export interface MenuPosInput {
  /** 鼠标（或键盘触发的元素左下角）视口坐标 */
  cursorX: number;
  cursorY: number;
  /** 菜单渲染后的实测尺寸 */
  menuW: number;
  menuH: number;
  /** 视口尺寸 */
  vw: number;
  vh: number;
  /** 距视口边缘至少留多少（默认 8） */
  gap?: number;
}

export interface MenuPos {
  x: number;
  y: number;
  /** 右下靠边时翻到鼠标左侧 / 上侧 */
  flippedX: boolean;
  flippedY: boolean;
}

function num(n: unknown, fallback: number): number {
  const v = Number(n);
  return Number.isFinite(v) ? v : fallback;
}

/**
 * 把菜单夹进视口。
 *
 * 规则顺序：
 *  ① 默认把菜单**左上角**放在光标处；
 *  ② 右边放不下 → 翻到光标左侧；下面放不下 → 翻到光标上方；
 *  ③ 翻转后仍越界（菜单比"光标到边界的距离"还长、或菜单比视口还大）→ 夹进 `[gap, vw - menuW - gap]`；
 *  ④ 菜单比视口还大 → 贴住 `gap`（露左上，右侧自然溢出，总比整块飞到屏外好）。
 *
 * ★ 各种 NaN / Infinity 一律回落保守值（`gap`），不让 `left: NaN` 进 DOM。
 */
export function clampMenuPos(input: MenuPosInput): MenuPos {
  const gap = Math.max(0, num(input.gap, 8));
  const vw = Math.max(0, num(input.vw, 0));
  const vh = Math.max(0, num(input.vh, 0));
  const menuW = Math.max(0, num(input.menuW, 0));
  const menuH = Math.max(0, num(input.menuH, 0));
  const cx = num(input.cursorX, gap);
  const cy = num(input.cursorY, gap);

  let x = cx;
  let flippedX = false;
  if (x + menuW > vw - gap) {
    x = cx - menuW;
    flippedX = true;
  }
  const xLo = gap;
  const xHi = vw - menuW - gap;
  x = xHi < xLo ? xLo : Math.min(Math.max(x, xLo), xHi);

  let y = cy;
  let flippedY = false;
  if (y + menuH > vh - gap) {
    y = cy - menuH;
    flippedY = true;
  }
  const yLo = gap;
  const yHi = vh - menuH - gap;
  y = yHi < yLo ? yLo : Math.min(Math.max(y, yLo), yHi);

  return { x, y, flippedX, flippedY };
}
