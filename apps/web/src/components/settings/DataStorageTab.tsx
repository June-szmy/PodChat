//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「数据」页（复用 SubTabs + 惰性首次挂载与隐藏保活）
// ★ v1.22.8 by 知鱼：D4=A 二级子 Tab「备份与审计」/「共享与挂载」。

import { useState } from 'react';
import { SharedTab } from '../SharedTab.tsx';
import styles from '../Settings.module.css';
import { DataTab } from './DataTab.tsx';
import { SubTabs, type SubTabItem } from './shared.tsx';

export function DataStorageTab() {
  const items: readonly SubTabItem<'backup' | 'shared'>[] = [
    { key: 'backup', label: '备份与审计' },
    { key: 'shared', label: '共享与挂载' },
  ];
  const [sub, setSub] = useState<'backup' | 'shared'>('backup');
  const [mounted, setMounted] = useState<Set<'backup' | 'shared'>>(() => new Set(['backup']));

  function onSwitch(next: 'backup' | 'shared') {
    setSub(next);
    setMounted((prev) => {
      if (prev.has(next)) return prev;
      const copy = new Set(prev);
      copy.add(next);
      return copy;
    });
  }

  return (
    <div>
      <SubTabs items={items} active={sub} onChange={onSwitch} ariaLabel="数据子页签" />
      {mounted.has('backup') && (
        <div className={sub === 'backup' ? undefined : styles.hiddenPane} hidden={sub !== 'backup'}>
          <DataTab />
        </div>
      )}
      {mounted.has('shared') && (
        <div className={sub === 'shared' ? undefined : styles.hiddenPane} hidden={sub !== 'shared'}>
          <SharedTab />
        </div>
      )}
    </div>
  );
}
