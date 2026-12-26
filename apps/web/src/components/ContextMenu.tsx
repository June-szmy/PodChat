// 共用右键菜单（v0.21.13）
//
// 气泡与左栏会话行**共用这一份**（同 `lib/chatActions.ts` / `lib/messageActions.ts` 的口径：
// 一份动作表 + 一份菜单壳，别再各写一遍）。
//
// ★ 五个容易翻车的点（评审逐条点过，都写在这儿免得后人拆掉）：
//   ① **`createPortal(document.body)`**：祖先里有 `transform` / `filter` / `contain` 时，
//      `position: fixed` 不再相对视口 —— 夹边界算得再对也是歪的。
//   ② **只在挂载时聚焦一次**：内联 `ref={el => el?.focus()}` 每次渲染都重跑，
//      消息流式刷新时会把焦点从选中项拽回容器。
//   ③ **先量后夹**：渲染前没有宽高，`clampMenuPos` 无从可夹；所以首帧 `visibility:hidden`，
//      `useLayoutEffect` 里量完再定位。
//   ④ **关闭后把焦点还给触发元素**（键盘用户不能掉进虚空）。
//   ⑤ 键盘：↑↓ 在可用项之间移动、Enter 执行、Esc 关闭、Tab 走正常焦点顺序。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { clampMenuPos } from '../lib/menuPos.ts';
import styles from './ContextMenu.module.css';

export interface ContextMenuItem {
  /** 稳定 id（验收断言它，不靠文案） */
  id: string;
  label: string;
  /** `title`：说清这一项干什么 */
  hint?: string;
  disabled?: boolean;
  /** 破坏性动作：标红 */
  destructive?: boolean;
}

export interface ContextMenuProps {
  /** 视口坐标（鼠标位置；键盘触发时用触发元素的左下角） */
  x: number;
  y: number;
  items: ContextMenuItem[];
  ariaLabel: string;
  onPick: (id: string) => void;
  onClose: () => void;
  /** 关闭后焦点还给谁（默认取打开时的 activeElement） */
  returnFocusTo?: HTMLElement | null;
  /** 触屏底部抽屉模式（跳过 clampMenuPos 与鼠标坐标，固定底部全宽） */
  sheet?: boolean;
  /** 底部抽屉顶部摘要文本（如已选文字预览） */
  headerText?: string;
}

export function ContextMenu({
  x,
  y,
  items,
  ariaLabel,
  onPick,
  onClose,
  returnFocusTo,
  sheet = false,
  headerText,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [active, setActive] = useState(0);
  const beforeOpen = useRef<HTMLElement | null>(null);

  // 打开时记住焦点来源（关闭后还回去）
  useEffect(() => {
    beforeOpen.current = returnFocusTo ?? (document.activeElement as HTMLElement | null);
    return () => {
      const el = beforeOpen.current;
      if (el && typeof el.focus === 'function' && document.contains(el)) {
        el.focus({ preventScroll: true });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ③ 先量后夹（sheet 底部抽屉固定在底边，无需坐标夹紧）
  useLayoutEffect(() => {
    if (sheet) return;
    const el = menuRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const p = clampMenuPos({
      cursorX: x,
      cursorY: y,
      menuW: r.width,
      menuH: r.height,
      vw: window.innerWidth,
      vh: window.innerHeight,
    });
    setPos({ x: p.x, y: p.y });
  }, [x, y, items.length, sheet]);

  // ② 只在挂载时聚焦一次
  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    (first ?? menuRef.current)?.focus({ preventScroll: true });
  }, []);

  const enabled = items.map((it, i) => (it.disabled ? -1 : i)).filter((i) => i >= 0);

  function move(delta: number): void {
    if (enabled.length === 0) return;
    const cur = enabled.indexOf(active);
    const next = enabled[(cur + delta + enabled.length) % enabled.length]!;
    setActive(next);
    const btn = menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')[next];
    btn?.focus({ preventScroll: true });
  }

  return createPortal(
    <>
      <div
        className={sheet ? `${styles.overlay} ${styles.overlaySheet}` : styles.overlay}
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={menuRef}
        className={sheet ? styles.sheet : `${styles.menu} ${pos ? '' : styles.hidden}`}
        style={sheet ? undefined : pos ? { left: pos.x, top: pos.y } : { left: 0, top: 0 }}
        role="menu"
        aria-label={ariaLabel}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            move(1);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            move(-1);
            return;
          }
          if (e.key === 'Enter' || e.key === ' ') {
            const it = items[active];
            if (it && !it.disabled) {
              e.preventDefault();
              onPick(it.id);
            }
          }
        }}
      >
        {sheet && <div className={styles.sheetHandle} aria-hidden="true" />}
        {sheet && headerText && (
          <div className={styles.sheetHeader} title={headerText}>
            {headerText}
          </div>
        )}
        {items.map((it, i) => (
          <button
            key={it.id}
            role="menuitem"
            type="button"
            className={`${styles.item} ${sheet ? styles.sheetItem : ''} ${it.destructive ? styles.danger : ''} ${i === active ? styles.itemActive : ''}`}
            disabled={it.disabled}
            title={it.hint}
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(it.id)}
          >
            {it.label}
          </button>
        ))}
        {sheet && (
          <>
            <div className={styles.sheetDivider} aria-hidden="true" />
            <button type="button" className={styles.sheetCancel} onClick={onClose}>
              取消
            </button>
          </>
        )}
      </div>
    </>,
    document.body,
  );
}
