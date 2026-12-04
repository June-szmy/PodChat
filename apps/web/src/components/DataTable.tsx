// 可拖列宽的表格（v0.21.8）
//
// 起因：设置 → 数据 → 文件审计里，「grep 的 pattern」把操作列撑满、路径列被挤成每行一个字；
//   共享区的文件列表同样是路径一长就吃别人的宽度。用户要「每列能自己拉」。
//
// ★ 为什么不用 <table>：`table-layout` 的可控性太差（列宽既受内容影响又受浏览器算法影响），
//   而且拖拽时要频繁改宽度，<table> 每次都会重算整个表格布局。
//   原来那两处本来就是 grid（共享区已经用 `display: grid` + 每列一个 span），
//   这里只是把它做成可复用 + 可拖。
//
// ★ 组件是**哑的**：宽度状态和持久化在外面（`lib/colresize.ts` 是纯函数，验收直接 import 跑）。
// ★ 分隔条**只出现在列与列之间**（N 列 → N-1 条）。
//   不要在想「最右边也来一条」—— 那会变成 grid 的第 N+1 个子元素，
//   自己撑出一列来把布局挤歪（第一版就这么写的，注释留在这儿省得下次再犯）。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { applyDelta, gridTemplate, loadWidths, saveWidths, resetWidths, type ColSpec } from '../lib/colresize.ts';
import styles from './DataTable.module.css';

export interface DataTableProps {
  /** 列定义（至少一列；`flex: true` 的那列吃剩余宽度） */
  specs: ColSpec[];
  /** localStorage 的键（表名） */
  storageKey: string;
  /** 要不要表头 */
  header?: boolean;
  /** 行：每行一个 cells 数组，长度 = specs.length */
  rows: { key: string; cells: ReactNode[]; title?: string }[];
  /** 空数据时显示什么 */
  empty?: ReactNode;
  /** 最多显示几行，超了出纵向滚动条（不传 = 不限） */
  maxRows?: number;
  className?: string;
}

export function DataTable({ specs, storageKey, header = true, rows, empty, maxRows, className }: DataTableProps) {
  const [widths, setWidths] = useState<number[]>(() => loadWidths(storageKey, specs));
  /** 正在拖的分隔条：`index` = 它**右边**那一列的下标 */
  const dragRef = useRef<{ index: number; startX: number; startWidths: number[] } | null>(null);

  // specs 变了（列增减 / 改了 min-max）→ 按规矩重新夹；长度对不上就回默认
  useEffect(() => {
    setWidths(() => loadWidths(storageKey, specs));
  }, [storageKey, specs]);

  const onMove = useCallback(
    (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      setWidths(applyDelta(d.startWidths, specs, d.index, e.clientX - d.startX));
    },
    [specs],
  );

  const onUp = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    setWidths((w) => {
      saveWidths(storageKey, w);
      return w;
    });
  }, [storageKey]);

  useEffect(() => {
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [onMove, onUp]);

  const template = gridTemplate(widths, specs);
  /** 行高约 28px：`maxRows` 是「大概显示几行」，超了出滚动条 */
  const maxHeight = maxRows ? maxRows * 28 + (header ? 30 : 0) : undefined;

  const grab = (index: number) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { index, startX: e.clientX, startWidths: widths };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  };
  const reset = () => {
    resetWidths(storageKey);
    setWidths(loadWidths(storageKey, specs));
  };

  return (
    <div className={`${styles.wrap} ${className ?? ''}`}>
      <div className={styles.scroll} style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}>
        {header && (
          <div className={`${styles.row} ${styles.head}`} style={{ gridTemplateColumns: template }}>
            {specs.map((s, i) => (
              <span key={s.key} className={styles.cell} style={{ textAlign: s.align ?? 'left' }} title={s.label}>
                {s.label}
                {i < specs.length - 1 && (
                  <span className={styles.resizer} title="拖动调列宽（双击复位）" onMouseDown={grab(i + 1)} onDoubleClick={reset} />
                )}
              </span>
            ))}
          </div>
        )}
        {rows.map((r) => (
          <div key={r.key} className={styles.row} style={{ gridTemplateColumns: template }} title={r.title}>
            {r.cells.map((c, i) => (
              <span key={i} className={styles.cell} style={{ textAlign: specs[i]?.align ?? 'left' }}>
                {c}
              </span>
            ))}
          </div>
        ))}
        {rows.length === 0 && empty ? <div className={styles.empty}>{empty}</div> : null}
      </div>
    </div>
  );
}
