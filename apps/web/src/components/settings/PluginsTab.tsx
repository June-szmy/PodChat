//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「插件」页（主从布局 + 请求代次防竞态 + 惰性首次挂载与隐藏保活）
// ★ v1.22.8 by 知鱼：D3=A 三态色点 + .pluginDotError 虚线灰环与同级显式重试按钮。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.ts';
import {
  SETTINGS_PLUGINS,
  applyPluginResponse,
  beginPluginRequest,
  createPluginStatusStore,
  filterPlugins,
  type PluginDotState,
  type PluginId,
  type PluginStatusInput,
  type PluginStatusStore,
} from '../../lib/settingsPlugins.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';
import { ImageGenCard } from './ImageGenCard.tsx';
import { SearchTab } from './SearchTab.tsx';
import { VideoCard } from './VideoCard.tsx';
import { VisionTab } from './VisionTab.tsx';

export function PluginsTab() {
  const locked = useStore((s) => s.locked);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<PluginId>('vision');
  const [mounted, setMounted] = useState<Set<PluginId>>(() => new Set<PluginId>(['vision']));
  const storeRef = useRef<PluginStatusStore>(createPluginStatusStore());
  const aliveRef = useRef(true);
  const [statusStore, setStatusStore] = useState<PluginStatusStore>(() => storeRef.current);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const fetchOneInput = useCallback(async (id: PluginId): Promise<PluginStatusInput> => {
    try {
      if (id === 'vision') {
        const data = await api.vision();
        return { id: 'vision', ok: true, data };
      }
      if (id === 'imagegen') {
        const data = await api.getImageGen();
        return { id: 'imagegen', ok: true, data };
      }
      if (id === 'video') {
        const data = await api.getVideo();
        return { id: 'video', ok: true, data };
      }
      const data = await api.search();
      return { id: 'search', ok: true, data };
    } catch (e) {
      return { id, ok: false, error: (e as Error).message };
    }
  }, []);

  const refreshPlugin = useCallback(
    async (id: PluginId) => {
      const begun = beginPluginRequest(storeRef.current, id);
      storeRef.current = begun.store;
      const input = await fetchOneInput(id);
      if (!aliveRef.current) return;
      const applied = applyPluginResponse(storeRef.current, id, begun.reqId, input);
      if (applied.applied) {
        storeRef.current = applied.store;
        setStatusStore(applied.store);
      }
    },
    [fetchOneInput],
  );

  useEffect(() => {
    let cancelled = false;
    const ids: PluginId[] = ['vision', 'imagegen', 'video', 'search'];
    const reqIds: Record<PluginId, number> = { vision: 0, imagegen: 0, video: 0, search: 0 };
    for (const id of ids) {
      const begun = beginPluginRequest(storeRef.current, id);
      storeRef.current = begun.store;
      reqIds[id] = begun.reqId;
    }

    void Promise.allSettled([api.vision(), api.getImageGen(), api.getVideo(), api.search()]).then((settled) => {
      if (cancelled || !aliveRef.current) return;
      let nextStore = storeRef.current;
      let changed = false;

      const results: PluginStatusInput[] = [
        settled[0].status === 'fulfilled'
          ? { id: 'vision', ok: true, data: settled[0].value }
          : { id: 'vision', ok: false, error: String(settled[0].reason) },
        settled[1].status === 'fulfilled'
          ? { id: 'imagegen', ok: true, data: settled[1].value }
          : { id: 'imagegen', ok: false, error: String(settled[1].reason) },
        settled[2].status === 'fulfilled'
          ? { id: 'video', ok: true, data: settled[2].value }
          : { id: 'video', ok: false, error: String(settled[2].reason) },
        settled[3].status === 'fulfilled'
          ? { id: 'search', ok: true, data: settled[3].value }
          : { id: 'search', ok: false, error: String(settled[3].reason) },
      ];

      for (const item of results) {
        const res = applyPluginResponse(nextStore, item.id, reqIds[item.id], item);
        if (res.applied) {
          nextStore = res.store;
          changed = true;
        }
      }
      if (changed) {
        storeRef.current = nextStore;
        setStatusStore(nextStore);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [locked]);

  const visiblePlugins = useMemo(() => filterPlugins(SETTINGS_PLUGINS, query), [query]);

  function selectPlugin(id: PluginId) {
    setSelectedId(id);
    setMounted((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }

  function dotClass(state?: PluginDotState): string {
    if (state === 'active') return styles.pluginDotActive;
    if (state === 'warning') return styles.pluginDotWarning;
    if (state === 'error') return styles.pluginDotError;
    return styles.pluginDotOff;
  }

  return (
    <div className={styles.pluginLayout}>
      <aside className={styles.pluginSidebar} aria-label="插件列表">
        <input
          type="search"
          className={`${styles.input} ${styles.pluginSearch}`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索插件（如 识图 / 画图 / 抽帧 / 网页）"
          aria-label="搜索插件"
        />

        {visiblePlugins.length === 0 ? (
          <div className={styles.pluginEmpty}>
            <p className={styles.note} style={{ margin: '0 0 8px' }}>
              没有匹配的插件
            </p>
            <button type="button" className={styles.smallButton} onClick={() => setQuery('')}>
              清空搜索
            </button>
          </div>
        ) : (
          <div className={styles.pluginList} role="listbox" aria-label="可用插件">
            {visiblePlugins.map((p) => {
              const status = statusStore.status[p.id];
              const statusLabel = status?.label ?? '读取中…';
              const isSelected = selectedId === p.id;
              return (
                <div key={p.id} className={styles.pluginItemRow}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    aria-label={`${p.name}（${statusLabel}）`}
                    title={`${p.name}：${statusLabel}`}
                    className={`${styles.pluginItem} ${isSelected ? styles.pluginItemActive : ''}`}
                    onClick={() => selectPlugin(p.id)}
                  >
                    <span className={`${styles.pluginDot} ${dotClass(status?.state)}`} aria-hidden />
                    <span className={styles.pluginItemMeta}>
                      <span className={styles.pluginItemName}>{p.name}</span>
                      <span className={styles.pluginItemStatus}>{statusLabel}</span>
                    </span>
                  </button>
                  {status?.state === 'error' && (
                    <button
                      type="button"
                      className={styles.pluginRetryBtn}
                      onClick={() => void refreshPlugin(p.id)}
                      title={`重试获取${p.name}状态`}
                    >
                      重试
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </aside>

      <section className={styles.pluginDetail}>
        {mounted.has('vision') && (
          <div className={selectedId === 'vision' ? undefined : styles.hiddenPane} hidden={selectedId !== 'vision'}>
            <VisionTab onSaved={() => void refreshPlugin('vision')} />
          </div>
        )}
        {mounted.has('imagegen') && (
          <div className={selectedId === 'imagegen' ? undefined : styles.hiddenPane} hidden={selectedId !== 'imagegen'}>
            <ImageGenCard onSaved={() => void refreshPlugin('imagegen')} />
          </div>
        )}
        {mounted.has('video') && (
          <div className={selectedId === 'video' ? undefined : styles.hiddenPane} hidden={selectedId !== 'video'}>
            <VideoCard onSaved={() => void refreshPlugin('video')} />
          </div>
        )}
        {mounted.has('search') && (
          <div className={selectedId === 'search' ? undefined : styles.hiddenPane} hidden={selectedId !== 'search'}>
            <SearchTab onSaved={() => void refreshPlugin('search')} />
          </div>
        )}
      </section>
    </div>
  );
}
