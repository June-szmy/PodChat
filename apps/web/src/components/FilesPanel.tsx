// 工作区抽屉（v0.18.1）：聊天时翻 agent 的 self/、shared/、extra/
//
// ★ 只读：不在这里上传 / 删除 / 编辑（写入口仍是 agent 工具和 设置 → 共享区）。
// ★ 只列**当前会话的成员**的 self/（主人本来能看所有 agent，但一屏十几个 agent 没法用）。
// ★ 单目录最多 500 项（服务端也是这个口径）；过滤 `.trash` / 隐藏项（服务端做）。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type FileTreeEntry } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import type { Agent, Chat } from '../lib/types.ts';
import { DEFAULT_SORT, SORT_KEYS, sortEntries, type SortDir, type SortKey } from '../lib/filesort.ts';
import { FileActionMenu, fileActionItems, runFileAction, useFileActionsLocal } from './FileActionMenu.tsx';
import styles from './FilesPanel.module.css';

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

type Root = 'self' | 'shared' | 'extra';

export function FilesPanel({ chat, agents }: { chat: Chat; agents: Agent[] }) {
  const openPreview = useStore((s) => s.openPreview);
  const injectComposer = useStore((s) => s.injectComposer);
  const focus = useStore((s) => s.filesFocus);
  const members = useMemo(() => chat.members.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a), [chat.members, agents]);
  const [root, setRoot] = useState<Root>('self');
  const [agentId, setAgentId] = useState<string>(members[0]?.id ?? '');
  const [dir, setDir] = useState('');
  /** 列表容器：Backspace 只在它内部有焦点时生效 */
  const wrapRef = useRef<HTMLDivElement>(null);
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [usage, setUsage] = useState<{ bytes: number; files: number } | null>(null);
  const [quota, setQuota] = useState<{ bytes: number; files: number } | null>(null);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  /**
   * ★ v0.24.0：排序偏好存本地 —— 纯视图偏好，不占服务端字段（换台设备重新选一次无所谓）。
   *   四键 + 升降序，目录永远在前（见 lib/filesort.ts）。
   */
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>(() => {
    try {
      const raw = localStorage.getItem('podchat.files.sort');
      if (raw) {
        const p = JSON.parse(raw) as { key?: SortKey; dir?: SortDir };
        if (p.key && SORT_KEYS.some((k) => k.key === p.key)) return { key: p.key, dir: p.dir === 'desc' ? 'desc' : 'asc' };
      }
    } catch {
      /* 隐私模式读不到就用默认 */
    }
    return DEFAULT_SORT;
  });
  const applySort = (key: SortKey, dir: SortDir): void => {
    setSort({ key, dir });
    try {
      localStorage.setItem('podchat.files.sort', JSON.stringify({ key, dir }));
    } catch {
      /* ignore */
    }
  };
  /** 右键菜单 / 手机上的「⋯」共用一份；trigger 用于菜单关闭后还焦点 */
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; entry: FileTreeEntry; trigger: HTMLElement | null } | null>(null);
  /** ★ 评审小嘎：没有这个标记，「打开/定位」没法灰掉，只能点了才 403（v1.17.4 5b：与附件卡共用同一个 hook） */
  const isLocal = useFileActionsLocal();

  // 切会话：agent 跟着换，目录回到根
  useEffect(() => {
    setAgentId(members[0]?.id ?? '');
    setDir('');
  }, [chat.id, members]);

  // chip 点目录 → 定位
  useEffect(() => {
    if (!focus) return;
    setRoot(focus.root);
    if (focus.agent) setAgentId(focus.agent);
    setDir(focus.dir);
  }, [focus]);

  const load = useCallback(() => {
    if (root === 'self' && !agentId) {
      setEntries([]);
      setTotal(0);
      return;
    }
    setBusy(true);
    setErr('');
    api
      .fileTree({ root, agent: root === 'self' ? agentId : undefined, dir, limit: 500 })
      .then((r) => {
        setEntries(r.entries ?? []);
        setTotal(r.total ?? 0);
        setTruncated(!!r.truncated);
        setUsage(r.usage ?? null);
        setQuota(r.quota ?? null);
      })
      .catch((e) => setErr((e as Error).message))
      .finally(() => setBusy(false));
  }, [root, agentId, dir]);

  useEffect(load, [load]);

  /** 当前条目对应的虚拟路径（拼给预览 / 插入用） */
  const virtualOf = (name: string): string => {
    if (root === 'self') return `self/${dir ? `${dir}/` : ''}${name}`;
    if (root === 'shared') return `shared/${dir ? `${dir}/` : ''}${name}`;
    // extra：dir 是「别名/子路径」，根那一层列的是挂载点
    if (!dir) return `extra/${name}/`;
    return `extra/${dir}/${name}`;
  };

  const crumbs = dir ? dir.split('/').filter(Boolean) : [];

  /** 排序后的列表：目录永远在前（纯函数在 lib/filesort.ts，验收直接 import） */
  const sorted = useMemo(() => sortEntries(entries, sort.key, sort.dir), [entries, sort]);
  /** 只有 self/ 才需要 agent 参数（shared/extra 由服务端自己解析） */
  const agentParam = (): string | undefined => (root === 'self' ? agentId : undefined);
  /** 右键菜单里的动作统一兜错，不要静默失败 */
  async function act(fn: () => Promise<unknown>): Promise<void> {
    setErr('');
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  /**
   * 桌面键盘：Backspace 上一级、Alt+↑ 同义。
   * ★ 评审小克/小嘎：只在这个面板**自己**有焦点时生效 —— 在预览里按退格被拽回上一级会想打人。
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (dir === '') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const back = e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp');
      if (!back) return;
      const box = wrapRef.current;
      if (!box || !box.contains(document.activeElement)) return;
      e.preventDefault();
      setDir(dir.split('/').slice(0, -1).join('/'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dir]);

  return (
    <div className={styles.wrap} ref={wrapRef}>
      <div className={styles.roots}>
        {(['self', 'shared', 'extra'] as Root[]).map((r) => (
          <button
            key={r}
            className={`${styles.rootBtn} ${root === r ? styles.rootActive : ''}`}
            onClick={() => {
              setRoot(r);
              setDir('');
            }}
          >
            {r === 'self' ? '工作区' : r === 'shared' ? '共享区' : '只读区'}
          </button>
        ))}
      </div>

      {root === 'self' && members.length > 0 && (
        <select className={styles.select} value={agentId} onChange={(e) => { setAgentId(e.target.value); setDir(''); }}>
          {members.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} 的 self/
            </option>
          ))}
        </select>
      )}

      <div className={styles.crumbs}>
        <button className={styles.crumb} onClick={() => setDir('')}>
          {root === 'self' ? (members.find((a) => a.id === agentId)?.name ?? 'self') : root === 'shared' ? 'shared' : 'extra'}
        </button>
        {crumbs.map((c, i) => (
          <button key={`${c}-${i}`} className={styles.crumb} onClick={() => setDir(crumbs.slice(0, i + 1).join('/'))}>
            / {c}
          </button>
        ))}
      </div>

      {usage && quota && (
        <div className={styles.quota}>
          <div className={styles.quotaBar}>
            <span style={{ width: `${Math.min(100, Math.round((usage.bytes / Math.max(1, quota.bytes)) * 100))}%` }} />
          </div>
          <div className={styles.quotaText}>
            {fmtBytes(usage.bytes)} / {fmtBytes(quota.bytes)} · {usage.files} / {quota.files} 个文件
          </div>
        </div>
      )}
      {root === 'shared' && usage && <div className={styles.quotaText}>共享区共 {usage.files} 个文件 · {fmtBytes(usage.bytes)}</div>}

      {err && <div className={styles.err}>{err}</div>}
      {busy && <div className={styles.hint}>读取中…</div>}
      {!busy && !err && entries.length === 0 && <div className={styles.hint}>这个目录是空的。</div>}

      {/* ★ v0.24.0：排序（客户端做，最多 500 条已经在手里了） */}
      <div className={styles.toolbar}>
        <select
          className={styles.select}
          value={sort.key}
          onChange={(e) => applySort(e.target.value as SortKey, sort.dir)}
          title="排序方式"
        >
          {SORT_KEYS.map((k) => (
            <option key={k.key} value={k.key}>
              按{k.label}
            </option>
          ))}
        </select>
        <button
          className={styles.mini}
          title={sort.dir === 'asc' ? '升序（点一下改降序）' : '降序（点一下改升序）'}
          onClick={() => applySort(sort.key, sort.dir === 'asc' ? 'desc' : 'asc')}
        >
          {sort.dir === 'asc' ? '↑' : '↓'}
        </button>
      </div>

      <div className={styles.list}>
        {/* ★ v0.24.0：WinRAR 式的「..」—— 固定第一行、不参与排序 */}
        {dir !== '' && (
          <button
            className={styles.row}
            title="返回上一级（Backspace）"
            onClick={() => setDir(dir.split('/').slice(0, -1).join('/'))}
          >
            <span className={styles.icon}>↩</span>
            <span className={styles.name}>..</span>
          </button>
        )}
        {sorted.map((e) => {
          const path = virtualOf(e.name) + (e.kind === 'dir' ? '/' : '');
          const canOpen = isLocal;
          const canDelete = root !== 'extra';
          return (
            <div
              key={`${e.kind}-${e.name}`}
              className={styles.row}
              onContextMenu={(ev) => {
                ev.preventDefault();
                setMenu({ x: ev.clientX, y: ev.clientY, path, entry: e, trigger: ev.currentTarget });
              }}
            >
              <button
                className={styles.nameBtn}
                title={path}
                onClick={() => {
                  if (e.kind === 'dir') {
                    if (root === 'extra' && !dir) setDir(e.name);
                    else setDir(dir ? `${dir}/${e.name}` : e.name);
                  } else if (root === 'self') {
                    openPreview(path, agentId);
                  } else {
                    openPreview(path);
                  }
                }}
              >
                <span className={styles.icon}>{e.kind === 'dir' ? '📁' : '📄'}</span>
                <span className={styles.name}>{e.name}</span>
                {e.kind === 'file' && <span className={styles.size}>{fmtBytes(e.size)}</span>}
              </button>
              <div className={styles.rowActions}>
                <button
                  className={styles.mini}
                  title="更多（右键菜单同款）"
                  onClick={(ev) => {
                    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                    setMenu({ x: r.left, y: r.bottom, path, entry: e, trigger: ev.currentTarget });
                  }}
                >
                  ⋯
                </button>
                {canOpen && (
                  <button className={styles.mini} title="用系统默认软件打开" onClick={() => void act(() => api.fileOpen(path, agentParam()))}>
                    打开
                  </button>
                )}
                {/**
                  * ★ v0.24.1（六月）：「把右边的删除换成引用（塞进输入框）」。
                  *   删除没消失 —— 它留在右键 /「⋯」菜单里（那里有二次确认）。
                  */ }
                <button className={styles.mini} title="引用：把这个路径塞进输入框" onClick={() => injectComposer(path)}>
                  引用
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* 右键菜单 / 手机上的「⋯」共用这一份（v1.17.4 5b：与附件卡同一份 FileActionMenu） */}
      {menu && (
        <FileActionMenu
          x={menu.x}
          y={menu.y}
          ariaLabel="文件操作"
          returnFocusTo={menu.trigger}
          items={fileActionItems({
            surface: 'files',
            path: menu.path,
            entryKind: menu.entry.kind,
            allowDelete: root !== 'extra',
            isLocal,
          })}
          onClose={() => setMenu(null)}
          onPick={(id) => {
            const m = menu;
            setMenu(null);
            setErr('');
            if (id === 'delete') setBusy(true);
            void runFileAction(id, {
              surface: 'files',
              isLocal,
              path: m.path,
              name: m.entry.name,
              agent: agentParam(),
              onError: setErr,
              onDeleted: load,
            }).finally(() => {
              if (id === 'delete') setBusy(false);
            });
          }}
        />
      )}
      {truncated && <div className={styles.hint}>只列了前 500 项 —— 进具体目录再看，或者用搜索。</div>}
      <div className={styles.foot}>共 {total} 项{root === 'self' ? ' · 只读浏览' : ''}</div>
    </div>
  );
}
