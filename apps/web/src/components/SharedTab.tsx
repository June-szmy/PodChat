// 设置 → 共享区（v0.14.5 §29.11 用户侧）
//
// ★ 这个页签回答三个问题：
//   ① 共享区里有什么（agent 读的 `shared/` 就是这里）
//   ② 怎么把文件放进去（上传按钮 / 聊天里勾「放共享区」）
//   ③ 怎么拿回来、怎么删掉（预览 / 下载 / 软删）
//
// ★ 它**不做**的事：不改 agent 权限（shared/ 对 agent 始终只读）、不做配额（用户自己的资料区）、
//   不展示审计日志（v0.15 的审计列表）。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ExtraRootInfo, type SharedEntry, type SharedListing } from '../lib/api.ts';
import { DataTable } from './DataTable.tsx';
import type { ColSpec } from '../lib/colresize.ts';
import s from './Settings.module.css';
import styles from './SharedTab.module.css';

/**
 * ★ v0.21.8：共享区文件表的列定义。
 *   ★ 只有「名字」是弹性列（吃剩余宽度）—— 其余固定，窗口变宽时名字变长而不是右边留白。
 *   ★ 「操作」160 起步：三个按钮并排要这么宽，窄了它们各自折行、行高忽高忽低。
 */
const SHARED_COLS: ColSpec[] = [
  { key: 'name', label: '名字', width: 320, flex: true, min: 120 },
  { key: 'size', label: '大小', width: 80, min: 56, max: 160, align: 'right' },
  { key: 'time', label: '时间', width: 150, min: 90, max: 240 },
  { key: 'from', label: '来源', width: 90, min: 60, max: 220 },
  { key: 'acts', label: '', width: 170, min: 90, max: 320 },
];

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function timeText(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function iconOf(e: SharedEntry): string {
  if (e.type === 'dir') return '📁';
  switch (e.kind) {
    case 'image':
      return '🖼';
    case 'pdf':
      return '📕';
    case 'zip':
      return '🗜';
    case 'text':
      return '📄';
    default:
      return '📦';
  }
}

export function SharedTab() {
  const [dir, setDir] = useState('');
  const [data, setData] = useState<SharedListing | null>(null);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ path: string; text: string; truncated: boolean; bytes: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // ★ v0.14.6 额外只读区
  const [roots, setRoots] = useState<ExtraRootInfo[]>([]);
  const [rootAlias, setRootAlias] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [rootErr, setRootErr] = useState('');
  const [rootNotice, setRootNotice] = useState('');
  const [rootBusy, setRootBusy] = useState(false);

  // ★ v0.15.0：agent 发布区（shared/agents/<发布名>/）的配额与用量
  const [pubQuota, setPubQuota] = useState<{ mb: number; files: number } | null>(null);
  const [pubUsage, setPubUsage] = useState<{ name: string; bytes: number; files: number; orphan: boolean }[]>([]);
  const [pubMb, setPubMb] = useState('');
  const [pubFiles, setPubFiles] = useState('');
  const [pubMsg, setPubMsg] = useState('');
  const [pubErr, setPubErr] = useState('');

  const load = useCallback(async (d: string) => {
    try {
      const r = await api.sharedList(d);
      setData(r);
      setErr('');
    } catch (e) {
      setData(null);
      setErr(`读不出来：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load(dir);
  }, [dir, load]);

  async function upload(files: File[]) {
    if (!files.length) return;
    setBusy(true);
    setErr('');
    setNotice('');
    let ok = 0;
    let deduped = 0;
    const errs: string[] = [];
    for (const f of files) {
      try {
        const r = await api.sharedUpload(f, f.name);
        ok += 1;
        if (r.deduped) deduped += 1;
      } catch (e) {
        errs.push(`${f.name}：${(e as Error).message}`);
      }
    }
    setBusy(false);
    if (ok > 0) setNotice(`已放进共享区 ${ok} 个文件${deduped > 0 ? `（其中 ${deduped} 个同名同内容，复用了已有的）` : ''}`);
    if (errs.length) setErr(`上传失败：${errs.join('；')}`);
    await load(dir);
  }

  async function remove(e: SharedEntry) {
    const what = e.type === 'dir' ? `目录「${e.name}」（只能删空的）` : `「${e.name}」`;
    /**
     * ★ v0.15.0：发布区（`agents/<dir>/**`）的文件是**真删**（不进回收站），
     *   所以确认文案必须说清「永久」；它自己的接口也没有 system_note 可写。
     */
    const isPublish = e.path.toLowerCase().startsWith('agents/');
    const tip = isPublish
      ? `把 ${what} 永久删掉？发布区文件**不进回收站**，删了就没了（agent 马上搜不到）。`
      : `把 ${what} 删掉？会移进回收站，恢复要手动去 data\\.trash\\shared；\n删掉之后 agent 马上搜不到。`;
    if (!window.confirm(tip)) return;
    try {
      await api.sharedDelete(e.path);
      setNotice(isPublish ? `已永久删除：${e.name}` : `已移进回收站：${e.name}`);
      if (preview && preview.path === e.path) setPreview(null);
      await load(dir);
    } catch (err) {
      setErr(`删不掉：${(err as Error).message}`);
    }
  }

  async function openPreview(e: SharedEntry) {
    setErr('');
    try {
      const r = await api.sharedText(e.path);
      setPreview({ path: e.path, text: r.text, truncated: r.truncated, bytes: r.bytes });
    } catch (err) {
      setPreview(null);
      setErr(`预览不了：${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- 额外只读区（v0.14.6）
  const loadRoots = useCallback(async () => {
    try {
      const r = await api.extraRoots();
      setRoots(r.roots);
    } catch (e) {
      setRootErr(`读不出来：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void loadRoots();
  }, [loadRoots]);

  // ---------------------------------------------------------------- agent 发布区（v0.15.0）
  const loadPublish = useCallback(async () => {
    try {
      const r = await api.publishQuota();
      setPubQuota(r.quota);
      setPubUsage(r.usage);
      setPubMb(String(r.quota.mb));
      setPubFiles(String(r.quota.files));
    } catch (e) {
      setPubErr(`读不出来：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void loadPublish();
  }, [loadPublish]);

  async function savePublish(mb: number | null, files: number | null) {
    setPubErr('');
    setPubMsg('');
    try {
      const r = await api.setPublishQuota({ mb, files });
      setPubQuota(r.quota);
      setPubMb(String(r.quota.mb));
      setPubFiles(String(r.quota.files));
      setPubMsg(`已保存：每个 agent ${r.quota.mb}MB / ${r.quota.files} 个文件（下一次写就生效）`);
      await loadPublish();
    } catch (e) {
      setPubErr(`保存失败：${(e as Error).message}`);
    }
  }

  async function addRoot() {
    setRootErr('');
    setRootNotice('');
    setRootBusy(true);
    try {
      const r = await api.addExtraRoot({ alias: rootAlias.trim() || undefined, path: rootPath.trim() });
      setRoots(r.roots);
      setRootAlias('');
      setRootPath('');
      setRootNotice(`已挂上，索引扫了 ${r.scanned.scanned} 个文件（新索引 ${r.scanned.indexed}）${r.scanned.truncated ? '；目录较大，只索引了前 4MB 文本' : ''}`);
    } catch (e) {
      setRootErr((e as Error).message);
    } finally {
      setRootBusy(false);
    }
  }

  async function removeRoot(r: ExtraRootInfo) {
    if (!window.confirm(`撤掉只读区「${r.alias}」？\n只是取消挂载，不会动那个目录里的文件；索引会一起摘掉。`)) return;
    setRootErr('');
    setRootNotice('');
    setRootBusy(true);
    try {
      const res = await api.removeExtraRoot(r.alias);
      setRoots(res.roots);
      setRootNotice(`已撤掉「${r.alias}」，摘掉 ${res.scanned.removed} 条索引`);
    } catch (e) {
      setRootErr((e as Error).message);
    } finally {
      setRootBusy(false);
    }
  }

  async function rescanRoots() {
    setRootErr('');
    setRootNotice('');
    setRootBusy(true);
    try {
      const r = await api.rescanExtraRoots();
      setRootNotice(`重扫完成：看过 ${r.scanned.scanned} 个，补索引 ${r.scanned.indexed}，摘掉 ${r.scanned.removed}${r.scanned.truncated ? '；目录较大，只索引了前 4MB 文本' : ''}`);
      await loadRoots();
    } catch (e) {
      setRootErr((e as Error).message);
    } finally {
      setRootBusy(false);
    }
  }

  const crumbs = ['共享区', ...(dir ? dir.split('/') : [])];

  return (
    <div>
      <div className={s.sectionHead}>
        <h3 className={s.sectionTitle}>共享区</h3>
        {data && (
          <span className={s.hint}>
            共 {data.usage.files} 个文件 · {humanSize(data.usage.bytes)}
          </span>
        )}
      </div>

      <div className={s.formCard}>
        <div className={s.formTitle}>agent 眼里的 `shared/` 就是这里，而且永远是只读</div>
        <div className={s.hint} style={{ padding: '0 0 8px' }}>
          聊天里上传的附件<strong>不会</strong>自动进这里 —— 那是一轮发给某个群的东西。
          进这里只有两条路：这里的「上传」，或者聊天输入框勾「放共享区」再发送（发送成功才公开）。
          进了共享区，所有 agent 都能 <code>list_dir</code> / <code>read_file</code> /{' '}
          <code>search_files</code> 到它。删掉是移进回收站（<code>data\.trash\shared</code>），不真删。
        </div>

        <div className={styles.bar}>
          <button className={s.smallButton} onClick={() => fileRef.current?.click()} disabled={busy}>
            {busy ? '上传中…' : '上传文件'}
          </button>
          <button className={s.smallButton} onClick={() => void load(dir)} disabled={busy}>
            刷新
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif,text/plain,text/markdown,text/csv,application/json,application/pdf,application/zip"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void upload(files);
            }}
          />
          <span className={styles.crumbs}>
            {crumbs.map((c, i) => (
              <span key={`${c}-${i}`}>
                {i > 0 && <span className={styles.sep}> / </span>}
                {i === 0 ? (
                  <button className={styles.crumb} onClick={() => setDir('')} disabled={!dir}>
                    {c}
                  </button>
                ) : i === crumbs.length - 1 ? (
                  <span className={styles.crumbNow}>{c}</span>
                ) : (
                  <button className={styles.crumb} onClick={() => setDir(dir.split('/').slice(0, i).join('/'))}>
                    {c}
                  </button>
                )}
              </span>
            ))}
          </span>
        </div>

        {notice && <div className={styles.notice}>{notice}</div>}
        {err && <div className={s.testError}>{err}</div>}

        {data && data.entries.length === 0 && (
          <div className={s.hint} style={{ padding: '10px 0' }}>
            这里还空着。传一个 txt / md 试试，然后在任意聊天里让 agent「看看 shared/ 里有什么」。
          </div>
        )}

        {/**
         * ★★ v0.21.8：共享区列表换成可拖列宽 + 最多 10 行滚动。
         *
         *   六月原话：「共享区里面的文件列表能不能也做成每列可以拉伸？显示的文件数量 10 行，
         *   有多的就做一个滚动条？」
         *
         *   ★ 名字列弹性（吃剩余宽度），其余固定 —— 列全固定的话窗口变宽右边会留白。
         *   ★ 「操作」列给 160px 起步：三个按钮（预览/下载/删除）并排要这么宽，
         *     给窄了它们会各自折行，行高就忽高忽低。
         */}
        {data && data.entries.length > 0 && (
          <DataTable
            storageKey="shared"
            specs={SHARED_COLS}
            maxRows={10}
            rows={data.entries.map((e) => ({
              key: e.path,
              title: e.path,
              cells: [
                e.type === 'dir' ? (
                  <button className={styles.nameBtn} onClick={() => setDir(e.path)} title="进入目录">
                    {iconOf(e)} {e.name}
                  </button>
                ) : (
                  <span className={styles.nameText} title={e.path}>
                    {iconOf(e)} {e.name}
                  </span>
                ),
                e.type === 'dir' ? '—' : humanSize(e.size),
                timeText(e.mtime),
                e.publisher ? (
                  <span className={s.badge} title={`发布目录 ${e.path.split('/').slice(0, 2).join('/')}`}>
                    {e.publisher}
                  </span>
                ) : e.source === 'app' ? (
                  <span className={s.badge}>本地上传</span>
                ) : (
                  <span className={s.note}>磁盘</span>
                ),
                <span className={styles.acts}>
                  {e.type === 'file' && (
                    <>
                      {(e.kind === 'text' || e.kind === 'other') && (
                        <button className={s.smallButton} onClick={() => void openPreview(e)}>
                          预览
                        </button>
                      )}
                      <a className={s.smallButton} href={api.sharedRawUrl(e.path)} target="_blank" rel="noreferrer" download>
                        下载
                      </a>
                      <button className={s.dangerGhost} onClick={() => void remove(e)}>
                        删除
                      </button>
                    </>
                  )}
                  {e.type === 'dir' && (
                    <button className={s.dangerGhost} onClick={() => void remove(e)} title="只能删空目录">
                      删除
                    </button>
                  )}
                </span>,
              ],
            }))}
          />
        )}

        {data?.truncated && <div className={s.hint}>文件太多，只列了前 500 个。</div>}

        {preview && (
          <div className={styles.preview}>
            <div className={styles.previewHead}>
              <span className={styles.crumbNow}>{preview.path}</span>
              <span className={s.hint}>
                {preview.bytes} 字节{preview.truncated ? '（只显示前 64KB）' : ''}
              </span>
              <button className={s.smallButton} style={{ marginLeft: 'auto' }} onClick={() => setPreview(null)}>
                关闭
              </button>
            </div>
            <pre className={styles.previewBody}>{preview.text}</pre>
          </div>
        )}
      </div>

      {/* ---------------- agent 发布区（v0.15.0 §29.13）：shared/agents/<发布名>/ ---------------- */}
      <div className={s.formCard} style={{ marginTop: 12 }}>
        <div className={s.formTitle}>
          agent 发布区：<code>shared/agents/&lt;发布名&gt;/</code> 只有它自己能写
        </div>
        <div className={s.hint} style={{ padding: '0 0 8px' }}>
          每个 agent 在建的时候就分到一个发布名（冻结的，改 handle 也不会变）：它只能往自己那一层写，别的 agent 只能读。
          上面列表里的 <code>agents/</code> 目录就是它，行上标了「agent 名字」。删除 agent 发布区里的文件是
          <strong>真删</strong>（不进回收站，删之前会再确认一次）；配额按 agent 单算，不占它的 <code>self/</code>。
        </div>
        <div className={styles.bar}>
          <span className={s.hint}>容量（MB）</span>
          <input className={s.input} style={{ width: 90 }} value={pubMb} onChange={(e) => setPubMb(e.target.value)} />
          <span className={s.hint}>文件数</span>
          <input className={s.input} style={{ width: 100 }} value={pubFiles} onChange={(e) => setPubFiles(e.target.value)} />
          <button className={s.smallButton} onClick={() => void savePublish(Number(pubMb), Number(pubFiles))}>
            保存
          </button>
          <button className={s.smallButton} onClick={() => void savePublish(null, null)}>
            恢复默认
          </button>
          {pubQuota && (
            <span className={s.hint}>
              当前：{pubQuota.mb}MB / {pubQuota.files} 个文件
            </span>
          )}
        </div>
        {pubMsg && <div className={styles.notice}>{pubMsg}</div>}
        {pubErr && <div className={s.testError}>{pubErr}</div>}
        {pubUsage.length > 0 && (
          <div className={styles.table}>
            <div className={`${styles.tr} ${styles.th}`}>
              <span className={styles.name}>发布目录</span>
              <span className={styles.size}>占用</span>
              <span className={styles.time}>文件</span>
              <span className={styles.from}>状态</span>
              <span className={styles.acts} />
            </div>
            {pubUsage.map((u) => (
              <div className={styles.tr} key={u.name}>
                <span className={styles.name} title={`shared/agents/${u.name}`}>
                  📁 agents/{u.name}
                </span>
                <span className={styles.size}>{humanSize(u.bytes)}</span>
                <span className={styles.time}>{u.files} 个</span>
                <span className={styles.from}>
                  {u.orphan ? <span className={s.note}>agent 已删除</span> : <span className={s.badge}>在用</span>}
                </span>
                <span className={styles.acts}>
                  <button className={s.smallButton} onClick={() => setDir(`agents/${u.name}`)}>
                    打开
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ---------------- 额外只读区（v0.14.6）：给 agent 挂一个本机目录 ---------------- */}
      <div className={s.formCard} style={{ marginTop: 12 }}>
        <div className={s.formTitle}>额外只读区：把一个本机目录挂给 agent 读</div>
        <div className={s.hint} style={{ padding: '0 0 8px' }}>
          挂上之后 agent 走 <code>extra/&lt;别名&gt;/...</code> 读（只读：<code>write_file</code> /{' '}
          <code>delete_file</code> 会被拒）。<strong>不复制、不改写</strong>原目录，PodChat 只是给它一个只读视图
          + 全文索引；挂上 / 撤掉都会立刻重建索引。外面目录里的内容变了，点「重新扫描」或让 agent 读一次才会更新索引。
          最多 10 个；不能挂 PodChat 自己的数据目录。
        </div>

        <div className={styles.bar}>
          <input
            className={s.input}
            style={{ width: 150 }}
            placeholder="别名（可留空）"
            value={rootAlias}
            onChange={(e) => setRootAlias(e.target.value)}
          />
          <input
            className={s.input}
            style={{ width: 300 }}
            placeholder="绝对路径，比如 D:\资料"
            value={rootPath}
            onChange={(e) => setRootPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void addRoot();
            }}
          />
          <button className={s.smallButton} onClick={() => void addRoot()} disabled={rootBusy || !rootPath.trim()}>
            {rootBusy ? '处理中…' : '挂载'}
          </button>
          <button className={s.smallButton} onClick={() => void rescanRoots()} disabled={rootBusy || roots.length === 0}>
            重新扫描
          </button>
        </div>

        {rootNotice && <div className={styles.notice}>{rootNotice}</div>}
        {rootErr && <div className={s.testError}>{rootErr}</div>}

        {roots.length === 0 ? (
          <div className={s.hint} style={{ padding: '8px 0' }}>
            还没挂只读区。挂一个试试：agent 就能 <code>list_dir(&quot;extra&quot;)</code> 看到它，也能全文搜到里面的 md / txt。
          </div>
        ) : (
          <div className={styles.table}>
            <div className={`${styles.tr} ${styles.trRoots} ${styles.th}`}>
              <span className={styles.name}>别名</span>
              <span className={styles.path}>路径</span>
              <span className={styles.state}>状态</span>
              <span className={styles.acts} />
            </div>
            {roots.map((r) => (
              <div className={`${styles.tr} ${styles.trRoots}`} key={r.alias}>
                <span className={styles.name} title={r.alias}>
                  📁 extra/{r.alias}
                </span>
                <span className={styles.path} title={r.path}>
                  {r.path}
                </span>
                <span className={styles.state}>
                  {r.exists ? <span className={s.badge}>只读可读</span> : <span className={s.warn}>目录不在</span>}
                </span>
                <span className={styles.acts}>
                  <button className={s.dangerGhost} onClick={() => void removeRoot(r)}>
                    撤掉
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
