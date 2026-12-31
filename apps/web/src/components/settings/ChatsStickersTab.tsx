//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「会话与表情」页（复用 SubTabs + 惰性首次挂载与隐藏保活）
// ★ v1.22.8 by 知鱼

import { useState } from 'react';
import { StickersTab } from '../StickerTab.tsx';
import styles from '../Settings.module.css';
import { ChatsTab } from './ChatsTab.tsx';
import { SubTabs, type SubTabItem } from './shared.tsx';

export function ChatsStickersTab() {
  const items: readonly SubTabItem<'chats' | 'stickers'>[] = [
    { key: 'chats', label: '会话' },
    { key: 'stickers', label: '表情' },
  ];
  const [sub, setSub] = useState<'chats' | 'stickers'>('chats');
  const [mounted, setMounted] = useState<Set<'chats' | 'stickers'>>(() => new Set(['chats']));

  function onSwitch(next: 'chats' | 'stickers') {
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
      <SubTabs items={items} active={sub} onChange={onSwitch} ariaLabel="会话与表情子页签" />
      {mounted.has('chats') && (
        <div className={sub === 'chats' ? undefined : styles.hiddenPane} hidden={sub !== 'chats'}>
          <ChatsTab />
        </div>
      )}
      {mounted.has('stickers') && (
        <div className={sub === 'stickers' ? undefined : styles.hiddenPane} hidden={sub !== 'stickers'}>
          <StickersTab />
        </div>
      )}
    </div>
  );
}
