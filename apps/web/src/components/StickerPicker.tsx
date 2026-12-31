// 表情选择器（v0.13 → v0.22.2：点格子改成「插进输入框」）
//
// ★★ v0.22.2（六月）：「我点表情也是直接发送出去了，而不是在输入框里弹 [表情描述]」。
//   现在点格子只往输入框的光标处插 `[标签]`，**不发消息** ——
//   可以连着点几张、中间接着打字，最后自己按回车。
//   发出去的正文里就是 `[标签]`：只有 1~3 个 token 时渲染成无气泡大图，夹在字里就是内联小图。
//
// ★ 面板插完**不关**（连插才顺手）；只有 `Esc` 和「点真正的面板外」才关。
//   注意「点输入框」不算点外面 —— 用户是要接着打字，不是要收面板。
//
// ★ 格子宽高永远相同（`aspect-ratio: 1`）：表情基本都是 1:1。
//   面板 560 宽时默认 128 刚好 4 列；「小」96 是 5 列。
//   128 档用**原图 blob**（200px 缩略图在 2× 屏上会糊）。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import type { StickerDto } from '../lib/types.ts';
import styles from './StickerPicker.module.css';

/** 格子档位（px，宽高相同）：96 小（默认） / 160 大（六月：「默认小就行了」） */
const CELL_SIZES = [96, 160] as const;
const DEFAULT_CELL = 96;
const CELL_KEY = 'podchat.sticker.cell';

function readCellSize(): number {
  try {
    const n = Number(localStorage.getItem(CELL_KEY));
    return CELL_SIZES.includes(n as (typeof CELL_SIZES)[number]) ? n : DEFAULT_CELL;
  } catch {
    return DEFAULT_CELL;
  }
}

export function StickerPicker({ onInsert }: { onInsert: (label: string) => void }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<StickerDto[]>([]);
  /** ★ v0.23.0：分组（全部 / 默认 / 自建组） */
  const [groups, setGroups] = useState<{ id: string; name: string; ids: string[] }[]>([]);
  const [tab, setTab] = useState<string>('all');
  const [msg, setMsg] = useState('');
  const [cell, setCell] = useState<number>(() => readCellSize());
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const packRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    void api
      .stickers()
      .then((r) => {
        setList(r.stickers);
        setGroups(r.layout?.groups ?? []);
        setTab((t) => (r.layout?.groups?.some((g) => g.id === t) ? t : (r.layout?.groups?.[0]?.id ?? 'default')));
      })
      .catch(() => setMsg('拉不到表情列表'));
  }, [open]);

  /**
   * 关面板的两条路：`Esc`、点**面板外**。
   * ★ 不能用全屏 backdrop —— 那样点输入框也会关（用户正要去打字），
   *   而「插进输入框」的整个意义就是「插完接着打」。
   */
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Element | null;
      if (!t) return;
      if (panelRef.current?.contains(t) || wrapRef.current?.contains(t)) return;
      // 输入框 / 工具栏（同属 Composer）算「内部」
      if (t.closest?.('[data-composer="1"]')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  /**
   * ★★ v0.23.0：分组（六月：「排版参考 B 站」）。
   *   · 当前组 = `tab`，组不存在就退回第一个组；
   *   · `byId` 用来把组里的 id 映射成贴纸（组里也可能有已删的 id，映射不到就跳过）。
   */
  const byId = useMemo(() => new Map(list.map((s) => [s.id, s])), [list]);
  const currentGroup = useMemo(() => groups.find((g) => g.id === tab) ?? groups[0], [groups, tab]);
  const shown = useMemo(() => {
    if (!currentGroup) return list;
    return currentGroup.ids.map((id) => byId.get(id)).filter((s): s is StickerDto => !!s);
  }, [currentGroup, byId, list]);

  /** 底部封面条：‹ › 的可用状态 + 翻页 */
  const [packAtStart, setPackAtStart] = useState(true);
  const [packAtEnd, setPackAtEnd] = useState(false);
  const syncPackArrows = useCallback(() => {
    const el = packRef.current;
    if (!el) return;
    setPackAtStart(el.scrollLeft <= 2);
    setPackAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 2);
  }, []);
  useEffect(() => {
    syncPackArrows();
  }, [groups.length, open, syncPackArrows]);
  function scrollPack(dir: number): void {
    const el = packRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.7), behavior: 'smooth' });
  }

  /**
   * ★★ v0.22.5（六月）：「『中』的时候右边空了一块，应该一行放 4 个」。
   *   （最后「中」这一档在 v0.23.0 撤掉了：只留小 96 / 大 160，默认小。）
   *
   *   直接按档位写死格子尺寸有个算术问题：560 的面板减掉左右 padding 只剩 540，
   *   4 × 128 + 3 × 10 = 542，差 2px 就只排得下 3 个，右边留一道空白。
   *   而档位是「期望尺寸」，不是「必须 128」。
   *
   *   所以改成**按可用宽度反算**：先按档位算出能放几列（列数只跟档位有关），
   *   再把剩下来的宽度**平均分给这几列** —— 格子始终是正方形，且整行铺满，
   *   不管面板多宽、有没有滚动条，右边都不会再空。
   */
  const [gridW, setGridW] = useState(0);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    setGridW(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setGridW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, cell, shown.length]);

  const GAP = 8;
  const PAD = 10;
  const inner = Math.max(0, gridW - PAD * 2);
  // 先按档位定列数（可用宽度至少要放得下「每格不小于档位的 92%」，不然就少一列）
  const cols = Math.max(1, Math.floor((inner + GAP) / (cell + GAP)) || 1);
  // 再把余量平均分掉 → 正方形、整行铺满（上限 1.25 档位：窄面板只剩 1 列时别把格子撑成巨无霸）
  const cellPx = inner > 0 ? Math.min(Math.round(cell * 1.25), Math.max(48, Math.floor((inner - GAP * (cols - 1)) / cols))) : cell;

  function pickCell(n: number): void {
    setCell(n);
    try {
      localStorage.setItem(CELL_KEY, String(n));
    } catch {
      /* 隐私模式存不了就算了，不影响功能 */
    }
  }

  function handlePick(s: StickerDto): void {
    setMsg('');
    onInsert(s.label);
    /**
     * ★★ v0.22.6（六月）：**插完就把候选框关掉**。
     *
     *   原来按评审意见做成「插完不关、可以连插」，六月试了之后要它关 ——
     *   点一下 = 一次动作，面板还杵在那儿反而不利落。
     *   ★ 焦点不用这里管：格子按钮 `onMouseDown` 已经 preventDefault（textarea 不失焦），
     *     Composer 那边插完会在 `useLayoutEffect` 里把光标放回插入点。
     */
    setOpen(false);
  }

  return (
    <div className={styles.wrap} ref={wrapRef}>
      <button className={styles.trigger} onClick={() => setOpen((v) => !v)} title="插入表情" aria-label="插入表情" aria-expanded={open}>
        😀
      </button>
      {open && (
        <div className={styles.panel} ref={panelRef}>
          <div className={styles.head}>
            <span>我的表情（{list.length}）</span>
            <span className={styles.headRight}>
              {CELL_SIZES.map((n) => (
                <button
                  key={n}
                  className={`${styles.sizeBtn} ${cell === n ? styles.sizeOn : ''}`}
                  onClick={() => pickCell(n)}
                  title={n === 96 ? '小格 96px（默认）' : '大格 160px（用原图，看得最清）'}
                >
                  {n === 96 ? '小' : '大'}
                </button>
              ))}
              <button className={styles.close} onClick={() => setOpen(false)} title="关掉（Esc）">
                ✕
              </button>
            </span>
          </div>
          {list.length === 0 ? (
            <div className={styles.empty}>
              还没有表情。
              <br />
              去「设置 → 会话与表情 → 表情」加几张，每张写一句描述（比如 [鲸鱼娘点头]）——
              <br />
              agent 只看得到这句话，看不到图。
            </div>
          ) : (
            <>
              <div
                ref={gridRef}
                className={styles.grid}
                /**
                 * ★★ v0.22.5：列数与格子边长都是**按实测宽度算出来的**（见上面的注释），
                 *   所以这里用 `repeat(cols, cellPx)`，整行刚好铺满，右边不留空白。
                 *   全部 inline：旧样式表压不住。
                 */
                style={{
                  gridTemplateColumns: `repeat(${cols}, ${cellPx}px)`,
                  gap: GAP,
                  padding: PAD,
                  justifyContent: 'start',
                  flex: '1 1 auto',
                  minHeight: 0,
                  overflowY: 'auto',
                }}
              >
              {shown.map((s) => (
                <button
                  key={s.id}
                  className={styles.cell}
                  title={`${s.label}（插进输入框）`}
                  /**
                   * ★★ v0.22.4（诊断 + 兜底）：尺寸**全部走 inline style**。
                   *
                   *   六月两张截图里格子都是「宽 160 / 高 110、表情被切掉下半截」——
                   *   这正是**老 CSS**（`img { width:100%; height:100% }` + flex 居中）的表现：
                   *   百分比高度在由比例推高度的父盒子里当 auto → 图按原比例撑高 → 被裁。
                   *   也就是说他页面上跑的很可能是旧样式表（JS 是新的，所以小/中/大 按钮在）。
                   *
                   *   把尺寸写成 inline：**优先级高于任何 class 规则**，
                   *   旧样式表在也压不住它 —— 既能立刻修好，也能顺手验证「是不是 CSS 没更新」。
                   */
                  style={{ width: cellPx, height: cellPx, padding: 6, boxSizing: 'border-box', overflow: 'hidden', flex: 'none', background: 'var(--bg-main)' }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handlePick(s)}
                >
                  {/* 大格回源原图：缩略图长边只有 200/320，128 格在 2× 屏上要 256px */}
                  <img
                    src={`/api/blobs/${cell >= 128 ? s.blob : s.thumb || s.blob}`}
                    alt={s.label}
                    loading="lazy"
                    /**
                     * ★★ 尺寸 + contain 也走 inline：老样式表的 `width:100%;height:100%`
                     *   压不住它，无论如何都是「方图、整张、居中」。
                     */
                    style={{ width: cellPx - 12, height: cellPx - 12, objectFit: 'contain', display: 'block' }}
                  />
                </button>
              ))}
              </div>

              {/**
               * ★★ v0.23.0（六月：排版参考 B 站）：
               *   底部一条**分组封面条** —— 每组的封面用组里第一张图，当前组高亮描边；
               *   组多了横向滚动，两端给 ‹ › 翻页按钮。
               *   比顶部文字标签好在：能一眼认出是哪个包，也不用挤占网格的宽度。
               */}
              <div className={styles.packBar}>
                <button
                  className={styles.packArrow}
                  onClick={() => scrollPack(-1)}
                  disabled={packAtStart}
                  title="往左翻"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  ‹
                </button>
                <div className={styles.packStrip} ref={packRef} onScroll={syncPackArrows} onWheel={(e) => {
                  // 竖向滚轮横向翻包（鼠标没侧键时也能翻）
                  if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY;
                }}>
                  {groups.map((g) => {
                    const cover = byId.get(g.ids[0] ?? '');
                    const on = currentGroup.id === g.id;
                    return (
                      <button
                        key={g.id}
                        className={`${styles.pack} ${on ? styles.packOn : ''}`}
                        title={`${g.name}（${g.ids.length}）`}
                        onClick={() => setTab(g.id)}
                        onMouseDown={(e) => e.preventDefault()}
                      >
                        {cover ? (
                          <img
                            src={`/api/blobs/${cover.thumb || cover.blob}`}
                            alt={g.name}
                            style={{ width: 34, height: 34, objectFit: 'contain', display: 'block' }}
                          />
                        ) : (
                          <span className={styles.packEmpty}>＋</span>
                        )}
                        <span className={styles.packName}>{g.name}</span>
                      </button>
                    );
                  })}
                </div>
                <button
                  className={styles.packArrow}
                  onClick={() => scrollPack(1)}
                  disabled={packAtEnd}
                  title="往右翻"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  ›
                </button>
              </div>
            </>
          )}
          {msg && <div className={styles.msg}>{msg}</div>}
        </div>
      )}
    </div>
  );
}
