// 表情管理（v0.13 → v0.23.0：分组 + 顺序 + 别名）
//
// ★ 这一页要做的几件事：
//   ① 上传图 + 写描述（支持「让 AI 起名」再改）
//   ② **实时显示「已用 12/40 字节」**（用户不知道中文一个字 3 字节）
//   ③ 一眼看到「agent 看到的到底是什么」
//   ④ 顺序自己排（拖动 / ↑↓），新加的插最前，常驻位按使用次数排
//   ⑤ **分组**（v0.23.0，学 QQ）：左边一列组，右边当前组的网格；
//      组内拖动排序，跨组走「移到…」菜单（拖拽跨组要处理去重和占位，成本高）。
//
// ★ 数据真相在 `settings['stickers.layout']`（零 DDL，带 rev 乐观并发）。
//   这里所有改动都是**整文档覆盖**：先本地乐观更新，失败就重拉。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { shrinkImage } from '../lib/image.ts';
import { refreshStickers } from '../lib/stickers.ts';
import type { StickerDto } from '../lib/types.ts';
import styles from './StickerTab.module.css';

/** 组（和服务端 `stickergroups.ts` 同形） */
interface Group {
  id: string;
  name: string;
  ids: string[];
}

/** UTF-8 字节数（**不能用 s.length**：中文一字 3 字节） */
function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

const DEFAULT_LABEL_MAX = 40;
const DEFAULT_ALIAS_MAX = 8;

/** 结构字符前端也拦一道（真正的闸在服务端 `validateLabel`） */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>#`|{}\\]/u;

function splitAliases(s: string): string[] {
  return s
    .split(/[,，、\s]+/)
    .map((x) => x.trim().replace(/^[[［]+|[\]]+$/g, '').trim())
    .filter(Boolean);
}

const CELL_KEY = 'podchat.sticker.tab.cell';
const TAB_SIZES = [110, 150, 190] as const;
/** 默认组 id（服务端 `DEFAULT_GROUP_ID`，不许改） */
const DEFAULT_GROUP = 'default';

function readTabCell(): number {
  try {
    const n = Number(localStorage.getItem(CELL_KEY));
    return TAB_SIZES.includes(n as (typeof TAB_SIZES)[number]) ? n : 150;
  } catch {
    return 150;
  }
}

export function StickersTab() {
  const [stickers, setStickers] = useState<StickerDto[]>([]);
  const [groups, setGroups] = useState<Group[]>([{ id: DEFAULT_GROUP, name: '默认', ids: [] }]);
  const [rev, setRev] = useState(0);
  const [activeGroup, setActiveGroup] = useState<string>(DEFAULT_GROUP);

  const [blob, setBlob] = useState('');
  const [thumb, setThumb] = useState('');
  const [label, setLabel] = useState('');
  const [aliases, setAliases] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [labelMax, setLabelMax] = useState(DEFAULT_LABEL_MAX);
  const [aliasMax, setAliasMax] = useState(DEFAULT_ALIAS_MAX);
  const [naming, setNaming] = useState(false);
  const [zoom, setZoom] = useState<StickerDto | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editAliases, setEditAliases] = useState('');
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  /** 正在「移到…」的那张 */
  const [moving, setMoving] = useState<string | null>(null);
  const [onlyConflict, setOnlyConflict] = useState(false);
  const [cell, setCell] = useState<number>(() => readTabCell());
  const fileRef = useRef<HTMLInputElement>(null);
  const editLabelRef = useRef<HTMLInputElement>(null);

  const bytes = utf8Bytes(label);
  const over = bytes > labelMax;
  const leftHanzi = Math.max(0, Math.floor((labelMax - bytes) / 3));
  const unsafe = UNSAFE.exec(label)?.[0] ?? null;
  const innerBracket = /[[\]]/.test(label.replace(/^[[［]+|[\]]+$/g, '')) ? '方括号' : null;

  async function load() {
    try {
      const r = await api.stickers();
      setStickers(r.stickers);
      const layout = r.layout ?? { rev: 0, groups: [{ id: DEFAULT_GROUP, name: '默认', ids: r.stickers.map((s) => s.id) }] };
      setGroups(layout.groups);
      setRev(layout.rev);
      setLabelMax(r.limits.labelBytes);
      setAliasMax(r.limits.aliases);
      if (!layout.groups.some((g) => g.id === activeGroup)) setActiveGroup(DEFAULT_GROUP);
    } catch (e) {
      setMsg(`拉不到表情：${(e as Error).message}`);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const byId = useMemo(() => new Map(stickers.map((s) => [s.id, s])), [stickers]);
  const conflictCount = useMemo(() => stickers.filter((s) => s.conflict).length, [stickers]);
  useEffect(() => {
    if (conflictCount === 0 && onlyConflict) setOnlyConflict(false);
  }, [conflictCount, onlyConflict]);
  const group = groups.find((g) => g.id === activeGroup) ?? groups[0] ?? { id: DEFAULT_GROUP, name: '默认', ids: [] };
  /** 当前组要显示的贴纸（按组内顺序；勾选「仅看冲突」时跨组汇总冲突表情） */
  const view = onlyConflict
    ? stickers.filter((s) => s.conflict)
    : group.ids.map((id) => byId.get(id)).filter((s): s is StickerDto => !!s);

  function pickCell(n: number): void {
    setCell(n);
    try {
      localStorage.setItem(CELL_KEY, String(n));
    } catch {
      /* ignore */
    }
  }

  /**
   * 整文档覆盖存布局（乐观更新 + 失败重拉）。
   * ★ 409 = 另一个窗口先改了：重拉一份，让用户在当前视图上重做一次，别偷偷合并。
   */
  async function saveLayout(next: Group[]) {
    setGroups(next);
    try {
      const r = await api.saveStickerLayout({ rev, groups: next });
      if (r.layout) {
        setGroups(r.layout.groups);
        setRev(r.layout.rev);
      }
      setStickers((await api.stickers()).stickers);
      void refreshStickers();
    } catch (e) {
      setMsg(`保存分组失败：${(e as Error).message}`);
      await load();
    }
  }

  async function onPickFile(f: File) {
    setBusy(true);
    setMsg('');
    try {
      const t = await shrinkImage(f, 320, 0.86);
      const up = await api.upload(f, 'sticker.png');
      setBlob(up.blob);
      if (t) {
        const tu = await api.upload(t.blob, 'sticker-thumb.webp');
        setThumb(tu.blob);
      } else {
        setThumb('');
      }
    } catch (e) {
      setMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onAiName() {
    if (!blob) {
      setMsg('先传一张图');
      return;
    }
    setNaming(true);
    setMsg('');
    try {
      const r = await api.suggestStickerLabel(blob);
      setLabel(r.label);
      setMsg(r.truncated ? `AI 起的名字太长，截断成「${r.label}」，建议再改改` : `AI 建议：${r.label}（可以改）`);
    } catch (e) {
      setMsg(`AI 起名失败：${(e as Error).message}`);
    } finally {
      setNaming(false);
    }
  }

  async function save() {
    if (!blob) {
      setMsg('先传一张图');
      return;
    }
    if (!label.trim()) {
      setMsg('写一句描述（就是 agent 会看到的那句话）');
      return;
    }
    if (over) {
      setMsg(`描述超过 ${labelMax} 字节（约 ${Math.floor((labelMax - 2) / 3)} 个汉字）`);
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const r = await api.createSticker({ blob, thumb: thumb || null, label, aliases: splitAliases(aliases), groupId: group.id });
      setBlob('');
      setThumb('');
      setLabel('');
      setAliases('');
      await load();
      void refreshStickers();
      setMsg(r.warnings?.length ? `加好了，但${r.warnings.join('；')}` : `加好了（插在「${group.name}」最前）`);
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function remove(s: StickerDto) {
    if (!window.confirm(`删掉「${s.label}」？已经发出去的那条消息里的图不会删；历史正文会退回文字。`)) return;
    try {
      await api.deleteSticker(s.id);
      await load();
      void refreshStickers();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  function openEditor(s: StickerDto) {
    setEditing(s.id);
    setEditLabel(s.label);
    setEditAliases(s.aliases.join(', '));
    setMsg('');
    requestAnimationFrame(() => editLabelRef.current?.focus());
  }

  async function saveEdit(s: StickerDto) {
    if (utf8Bytes(editLabel) > labelMax) {
      setMsg(`「${editLabel}」超过 ${labelMax} 字节`);
      return;
    }
    try {
      const r = await api.updateSticker(s.id, { label: editLabel, aliases: splitAliases(editAliases) });
      setEditing(null);
      await load();
      void refreshStickers();
      setMsg(r.warnings?.length ? `改好了，但${r.warnings.join('；')}` : '改好了');
    } catch (e) {
      setMsg(`改失败：${(e as Error).message}`);
    }
  }

  /** 组内排序（拖动 / ↑↓） */
  function moveWithin(from: number, to: number) {
    if (from === to || from < 0 || to < 0 || to >= group.ids.length) return;
    const ids = [...group.ids];
    const [it] = ids.splice(from, 1);
    if (!it) return;
    ids.splice(to, 0, it);
    void saveLayout(groups.map((g) => (g.id === group.id ? { ...g, ids } : g)));
  }

  /** 移到别的组（列表最前） */
  function moveToGroup(stickerId: string, targetId: string) {
    setMoving(null);
    const next = groups.map((g) => ({ ...g, ids: g.ids.filter((x) => x !== stickerId) }));
    const ti = next.findIndex((g) => g.id === targetId);
    if (ti < 0) return;
    next[ti] = { ...next[ti]!, ids: [stickerId, ...next[ti]!.ids] };
    void saveLayout(next);
  }

  async function newGroup() {
    const name = window.prompt('新分组叫什么？（20 字以内）', '');
    if (!name?.trim()) return;
    if (groups.some((g) => g.name === name.trim())) {
      setMsg('已经有同名分组了');
      return;
    }
    const id = `grp_${Date.now().toString(36)}`;
    await saveLayout([...groups, { id, name: name.trim().slice(0, 20), ids: [] }]);
    setActiveGroup(id);
  }

  async function renameGroup(g: Group) {
    if (g.id === DEFAULT_GROUP) {
      setMsg('默认分组不能改名');
      return;
    }
    const name = window.prompt('改成什么名字？', g.name);
    if (!name?.trim() || name.trim() === g.name) return;
    await saveLayout(groups.map((x) => (x.id === g.id ? { ...x, name: name.trim().slice(0, 20) } : x)));
  }

  async function deleteGroup(g: Group) {
    if (g.id === DEFAULT_GROUP) {
      setMsg('默认分组不能删');
      return;
    }
    if (!window.confirm(`删掉分组「${g.name}」？里面的表情会挪回默认组，不会被删。`)) return;
    const moved = groups.map((x) => (x.id === g.id ? { ...x, ids: [] } : x));
    const di = moved.findIndex((x) => x.id === DEFAULT_GROUP);
    moved[di] = { ...moved[di]!, ids: [...moved[di]!.ids, ...g.ids] };
    await saveLayout(moved.filter((x) => x.id !== g.id));
    setActiveGroup(DEFAULT_GROUP);
    setMsg(`「${g.name}」的 ${g.ids.length} 张已挪回默认组`);
  }

  async function recalc() {
    setBusy(true);
    setMsg('');
    try {
      await api.recalcStickers();
      await load();
      setMsg('清单已按当前使用次数重算（下一轮生效）');
    } catch (e) {
      setMsg(`重算失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>表情</div>
      <p className={styles.note}>
        加一张图 + 一句描述。<strong>agent 只看得到你那句描述，看不到图</strong> —— 所以描述要写到「它一读就知道什么时候该用」。
        例：一张鲸鱼娘点头的图，描述写 <code>[鲸鱼娘点头]</code>。现在也可以让 agent 在正文里直接写这个标签，它会变成图。
      </p>

      {/* ---------------- 新增 ---------------- */}
      <div className={styles.form}>
        <div className={styles.preview}>
          {thumb || blob ? (
            <img src={`/api/blobs/${thumb || blob}`} alt="预览" />
          ) : (
            <button className={styles.pickBox} onClick={() => fileRef.current?.click()} disabled={busy}>
              {busy ? '…' : '+ 选图'}
            </button>
          )}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onPickFile(f);
            e.target.value = '';
          }}
        />

        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.label}>
              描述 <span className={styles.hint}>agent 看到的就是这句话</span>
            </span>
            <div className={styles.inputRow}>
              <input className={styles.input} value={label} placeholder="[鲸鱼娘点头]" onChange={(e) => setLabel(e.target.value)} />
              <button className={styles.smallButton} onClick={() => void onAiName()} disabled={naming || !blob} title="让识图模型看一眼，起个名字填进来（不会直接保存）">
                {naming ? '…' : 'AI 起名'}
              </button>
            </div>
            <span className={`${styles.counter} ${over || unsafe || innerBracket ? styles.counterOver : ''}`}>
              已用 {bytes}/{labelMax} 字节
              {over ? '（超了：中文一个字 3 字节）' : ` · 还能写 ${leftHanzi} 个汉字`}
              {unsafe ? ` · 不能有「${unsafe}」（会破坏 prompt 结构）` : ''}
              {innerBracket ? ' · 里面不能再有方括号' : ''}
            </span>
          </label>

          <label className={styles.field}>
            <span className={styles.label}>
              别名 <span className={styles.hint}>可选。模型说这些词也能命中，逗号分隔（最多 {aliasMax} 个）</span>
            </span>
            <input className={styles.input} value={aliases} placeholder="肯定, 点头, 同意" onChange={(e) => setAliases(e.target.value)} />
          </label>

          <div className={styles.actions}>
            <button className={styles.primaryButton} onClick={() => void save()} disabled={busy || over || !!unsafe || !!innerBracket || !blob}>
              {busy ? '保存中…' : `加进「${group.name}」`}
            </button>
            {blob && (
              <button
                className={styles.smallButton}
                onClick={() => {
                  setBlob('');
                  setThumb('');
                }}
              >
                换一张
              </button>
            )}
            {msg && <span className={styles.msg}>{msg}</span>}
          </div>
        </div>
      </div>

      {/* ---------------- 分组 + 列表 ---------------- */}
      <div className={styles.listHead}>
        <span className={styles.sectionTitle} style={{ margin: 0 }}>
          已有表情（{stickers.length}）
        </span>
        <span className={styles.listTools}>
          <button className={styles.smallButton} onClick={() => void recalc()} disabled={busy} title="按现在的「用过几次」重排一次常驻位（清单只在你改表情库、隔 7 天、开新群时才会自动重算）">
            重算清单
          </button>
          {TAB_SIZES.map((n) => (
            <button key={n} className={`${styles.sizeBtn} ${cell === n ? styles.sizeOn : ''}`} onClick={() => pickCell(n)} title={`卡片 ${n}px`}>
              {n === 110 ? '小' : n === 150 ? '中' : '大'}
            </button>
          ))}
        </span>
      </div>

      {conflictCount > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            marginBottom: 10,
            borderRadius: 8,
            border: '1px solid rgba(220, 38, 38, 0.35)',
            background: 'rgba(220, 38, 38, 0.08)',
            color: '#b91c1c',
            fontSize: 13,
          }}
        >
          <span>有 {conflictCount} 张表情存在重名冲突，暂无法被触发，请改名消除冲突。</span>
          <button
            type="button"
            className={styles.smallButton}
            onClick={() => setOnlyConflict((v) => !v)}
          >
            {onlyConflict ? '查看全部' : '仅看冲突'}
          </button>
        </div>
      )}

      <div className={styles.groupWrap}>
        {/* 左：组 */}
        <div className={styles.groupCol}>
          {groups.map((g) => (
            <button
              key={g.id}
              className={`${styles.groupItem} ${g.id === activeGroup ? styles.groupOn : ''}`}
              onClick={() => setActiveGroup(g.id)}
              onDoubleClick={() => void renameGroup(g)}
              title={g.id === DEFAULT_GROUP ? '默认分组（不能删、不能改名）' : '双击改名'}
            >
              <span className={styles.groupName}>{g.name}</span>
              <span className={styles.groupCount}>{g.ids.length}</span>
            </button>
          ))}
          <button className={styles.groupAdd} onClick={() => void newGroup()}>
            + 新分组
          </button>
          {group.id !== DEFAULT_GROUP && (
            <div className={styles.groupOps}>
              <button className={styles.smallButton} onClick={() => void renameGroup(group)}>
                改名
              </button>
              <button className={styles.dangerLink} onClick={() => void deleteGroup(group)}>
                删组
              </button>
            </div>
          )}
        </div>

        {/* 右：当前组 */}
        <div className={styles.groupMain}>
          {view.length === 0 ? (
            <p className={styles.note}>{group.id === DEFAULT_GROUP ? '这个分组还是空的。上面加一张试试。' : '这个分组还是空的。在别的分组里用「移到…」搬几张过来。'}</p>
          ) : (
            <div className={styles.grid} style={{ ['--cell' as string]: `${cell}px` }}>
              {view.map((s, i) => (
                <div
                  key={s.id}
                  className={`${styles.card} ${dragFrom === i ? styles.cardDrag : ''}`}
                  draggable={!onlyConflict && editing !== s.id}
                  onDragStart={() => setDragFrom(i)}
                  onDragEnd={() => setDragFrom(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = dragFrom;
                    setDragFrom(null);
                    if (!onlyConflict && from !== null) moveWithin(from, i);
                  }}
                >
                  <div className={styles.cardImg} onClick={() => setZoom(s)} title="点一下看大图">
                    <img src={`/api/blobs/${s.thumb || s.blob}`} alt={s.label} loading="lazy" />
                  </div>
                  {editing === s.id ? (
                    <div className={styles.cardEdit}>
                      <input ref={editLabelRef} className={styles.input} value={editLabel} autoFocus onChange={(e) => setEditLabel(e.target.value)} placeholder="[描述]" />
                      <input className={styles.input} value={editAliases} onChange={(e) => setEditAliases(e.target.value)} placeholder="别名，逗号分隔" />
                      <div className={styles.cardEditRow}>
                        <button className={styles.primaryButton} onClick={() => void saveEdit(s)}>
                          保存
                        </button>
                        <button className={styles.smallButton} onClick={() => setEditing(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {s.conflict && (
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 4 }}>
                          <span
                            style={{
                              display: 'inline-block',
                              padding: '1px 6px',
                              borderRadius: 4,
                              background: '#dc2626',
                              color: '#fff',
                              fontSize: 11,
                              fontWeight: 600,
                              lineHeight: 1.5,
                            }}
                          >
                            重名冲突
                          </span>
                          <button
                            type="button"
                            className={styles.smallButton}
                            onClick={() => openEditor(s)}
                            title="重名冲突会导致该表情无法触发，点击改名"
                          >
                            去改名
                          </button>
                        </div>
                      )}
                      <button className={styles.cardLabel} onClick={() => openEditor(s)} title="点一下改描述和别名">
                        {s.label}
                      </button>
                      <div className={styles.cardMeta}>
                        <span>用过 {s.uses} 次</span>
                        <span className={styles.cardActions}>
                          <button className={styles.iconBtn} onClick={() => moveWithin(i, i - 1)} disabled={onlyConflict || i === 0} title="组内上移">
                            ↑
                          </button>
                          <button className={styles.iconBtn} onClick={() => moveWithin(i, i + 1)} disabled={onlyConflict || i === view.length - 1} title="组内下移">
                            ↓
                          </button>
                          <button className={styles.smallButton} onClick={() => setMoving(moving === s.id ? null : s.id)} title="移到别的分组">
                            移到…
                          </button>
                          <button className={styles.dangerLink} onClick={() => void remove(s)}>
                            删
                          </button>
                        </span>
                      </div>
                      {moving === s.id && (
                        <div className={styles.moveMenu}>
                          {groups
                            .filter((g) => g.id !== group.id)
                            .map((g) => (
                              <button key={g.id} className={styles.smallButton} onClick={() => moveToGroup(s.id, g.id)}>
                                → {g.name}
                              </button>
                            ))}
                          {groups.length === 1 && <span className={styles.hint}>还没有别的分组</span>}
                        </div>
                      )}
                      {s.aliases.length > 0 && <div className={styles.cardAliases}>也叫：{s.aliases.join('、')}</div>}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {zoom && (
        <div className={styles.zoom} onClick={() => setZoom(null)} title="点一下关掉">
          <img src={`/api/blobs/${zoom.blob}`} alt={zoom.label} />
          <span className={styles.zoomLabel}>{zoom.label}</span>
        </div>
      )}
    </div>
  );
}
