// 浮层拖动 hook（不参与纯函数验收，验收只看 lib/floatpos.ts）
//
// 用法：
//   const drag = useFloatDrag(cardRef);
//   <div ref={cardRef} style={{ transform: offsetTransform(drag.offset) }}>
//     <div onMouseDown={drag.onHandleMouseDown} onDoubleClick={drag.reset}>标题栏</div>
//
// 口径：
//   · 把手 = 标题栏；正文不挂（要能选字）。
//   · 全局 mousemove / mouseup（和 DataTable、App 拖双栏同一套，零依赖）。
//   · 拖动中 userSelect:none + cursor:move，松手恢复。
//   · 位移到阈值才动（`movedRef`），用来吞掉拖动结束那次误触 click —— 不吞的话
//     设置页每拖一次就关一次（mouseup 落在遮罩上，click 派发到共同祖先）。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useRef, useState } from 'react';
import { clampFloatPos, isDragMoved, offsetTransform, zeroOffset, type FloatRect, type Offset } from './floatpos.ts';

/** 窄屏不启用拖动（<720 时浮层本来就铺满，拖也没地方放） */
export const DRAG_MIN_WIDTH = 720;

interface DragState {
  startX: number;
  startY: number;
  /** 浮层**没有偏移时**的位置（视口坐标）—— 拖动期间不变 */
  originX: number;
  originY: number;
  /** 起手时的偏移 */
  baseX: number;
  baseY: number;
  w: number;
  h: number;
  vw: number;
  vh: number;
}

function rectOf(el: HTMLElement): { x: number; y: number; w: number; h: number } {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

function viewport(): { vw: number; vh: number } {
  return { vw: window.innerWidth, vh: window.innerHeight };
}

export function useFloatDrag(elRef: React.RefObject<HTMLElement | null>, opts: { disabled?: boolean } = {}) {
  const [offset, setOffset] = useState<Offset>(zeroOffset);
  const offsetRef = useRef<Offset>(offset);
  offsetRef.current = offset;

  /** 这一次按下之后有没有真的拖过（吞误触 click） */
  const movedRef = useRef(false);
  const dragRef = useRef<DragState | null>(null);
  const disabled = !!opts.disabled;

  const clampNow = useCallback(
    (next: Offset) => {
      const el = elRef.current;
      if (!el) return next;
      const r = rectOf(el);
      const { vw, vh } = viewport();
      // 当前矩形 = origin + 当前偏移，所以 origin = 当前矩形 - 当前偏移
      const origin = { x: r.x - offsetRef.current.x, y: r.y - offsetRef.current.y };
      const target: FloatRect = { x: origin.x + next.x, y: origin.y + next.y, w: r.w, h: r.h, vw, vh };
      return clampFloatPos(target, origin);
    },
    [elRef],
  );

  const reset = useCallback(() => {
    movedRef.current = false;
    setOffset(zeroOffset());
  }, []);

  /** 窗口 resize 时重新夹：1920 拖到 dx=500，缩到 1000 会把浮层甩出视口 */
  useEffect(() => {
    if (disabled) return;
    const onResize = () => {
      setOffset((cur) => {
        if (cur.x === 0 && cur.y === 0) return cur;
        const el = elRef.current;
        if (!el) return cur;
        const r = rectOf(el);
        const { vw, vh } = viewport();
        const origin = { x: r.x - cur.x, y: r.y - cur.y };
        const target: FloatRect = { x: origin.x + cur.x, y: origin.y + cur.y, w: r.w, h: r.h, vw, vh };
        const clamped = clampFloatPos(target, origin);
        return clamped.x === cur.x && clamped.y === cur.y ? cur : clamped;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [disabled, elRef]);

  const onHandleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      const el = elRef.current;
      if (disabled || !el) return;
      // 只认左键；右键/中键留给浏览器
      if (e.button !== 0) return;
      if (window.innerWidth < DRAG_MIN_WIDTH) return;
      e.preventDefault();

      const r = rectOf(el);
      const cur = offsetRef.current;
      dragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        originX: r.x - cur.x,
        originY: r.y - cur.y,
        baseX: cur.x,
        baseY: cur.y,
        w: r.w,
        h: r.h,
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
      movedRef.current = false;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'move';
    },
    [disabled, elRef],
  );

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!movedRef.current && !isDragMoved(dx, dy)) return; // 没到阈值：不动，也不算拖过
      movedRef.current = true;
      const target: FloatRect = {
        x: d.originX + d.baseX + dx,
        y: d.originY + d.baseY + dy,
        w: d.w,
        h: d.h,
        vw: d.vw,
        vh: d.vh,
      };
      setOffset(clampFloatPos(target, { x: d.originX, y: d.originY }));
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  return { offset, offsetTransform: offsetTransform(offset), onHandleMouseDown, movedRef, reset, clampNow };
}
