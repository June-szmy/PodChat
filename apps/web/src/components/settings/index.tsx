//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 设置页外壳：页签路由表与尺寸记忆
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFloatDrag } from '../../lib/useFloatDrag.ts';
import { StickersTab } from '../StickerTab.tsx';
import { SharedTab } from '../SharedTab.tsx';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';
import { ExternalTab } from '../ExternalTab.tsx';
import { SETTINGS_SIZE_KEY, SETTINGS_MIN_W, SETTINGS_MIN_H, readSettingsSize } from './shared.tsx';
import type { Tab } from './shared.tsx';
import { ProfileTab } from './ProfileTab.tsx';
import { ProvidersTab } from './ProvidersTab.tsx';
import { AgentsTab } from './AgentsTab.tsx';
import { ChatsTab } from './ChatsTab.tsx';
import { UiTab } from './UiTab.tsx';
import { RulesTab } from './RulesTab.tsx';
import { CostTab } from './CostTab.tsx';
import { VisionTab } from './VisionTab.tsx';
import { SearchTab } from './SearchTab.tsx';
import { DataTab } from './DataTab.tsx';
import { SecurityTab } from './SecurityTab.tsx';

export function Settings({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab ?? 'profile');
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  /** 面板尺寸（null = 跟默认 CSS）；最大化时忽略 */
  const [size, setSize] = useState<{ w: number; h: number } | null>(() => readSettingsSize());
  const [maxed, setMaxed] = useState(false);
  const dragRef = useRef<{ startX: number; startY: number; startW: number; startH: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** ★ v0.21.9：整块面板可拖动（把手 = 标题栏），和「改大小」互不影响 */
  const float = useFloatDrag(panelRef, { disabled: maxed });

  const clamp = (w: number, h: number) => ({
    w: Math.max(SETTINGS_MIN_W, Math.min(window.innerWidth - 32, Math.round(w))),
    h: Math.max(SETTINGS_MIN_H, Math.min(window.innerHeight - 32, Math.round(h))),
  });

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      setSize(clamp(d.startW + (e.clientX - d.startX), d.startH + (e.clientY - d.startY)));
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setSize((s) => {
        if (s) {
          try {
            localStorage.setItem(SETTINGS_SIZE_KEY, JSON.stringify(s));
          } catch {
            /* 记不住就记不住 */
          }
        }
        return s;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const style = maxed
    ? { width: 'calc(100vw - 16px)', height: 'calc(100dvh - 16px)', transform: 'none' }
    : size
      ? { width: size.w, height: size.h, transform: float.offsetTransform }
      : { transform: float.offsetTransform };

  return (
    <div className={styles.overlay}>
      <div className={styles.panel} style={style} onClick={(e) => e.stopPropagation()} ref={panelRef}>
        <header
          className={styles.header}
          onMouseDown={float.onHandleMouseDown}
          onDoubleClick={float.reset}
          title="拖动可移动（最大化时不可拖）"
        >
          <h2 className={styles.title}>设置</h2>
          <div className={styles.headerActions}>
            <button
              className={styles.headerBtn}
              title={maxed ? '还原（回到默认大小）' : '最大化'}
              aria-label={maxed ? '还原' : '最大化'}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => {
                // ★ 最大化时偏移必须清零：100vw 的宽度再叠 dx=300 会飞出右下角
                float.reset();
                setMaxed((v) => !v);
              }}
            >
              {maxed ? '❐' : '⛶'}
            </button>
            <button className={styles.close} onMouseDown={(e) => e.stopPropagation()} onClick={onClose}>
              ✕
            </button>
          </div>
        </header>
        <div className={styles.tabs}>
          {(
            [
              ['profile', '我'],
              ['providers', '供应商'],
              ['agents', 'Agent'],
              ['external', '外部'],
              ['chats', '会话'],
              ['ui', '界面'],
              ['rules', '群规则'],
              ['stickers', '表情'],
              ['shared', '共享区'],
              ['vision', '识图'],
              ['search', '联网搜索'],
              ['cost', '成本'],
              ['data', '数据'],
              ['security', '安全'],
            ] as [Tab, string][]
          ).map(([k, label]) => (
              <button
                key={k}
                className={`${styles.tab} ${tab === k ? styles.tabActive : ''}`}
                onClick={(e) => {
                  /**
                   * ★ v0.23.3：13 个页签靠横滑。点到不在视口里的那个时把它滚到中间 ——
                   *   不然用户不知道自己滚到哪了（评审小克/小嘎都点这条）。
                   */
                  setTab(k);
                  e.currentTarget.scrollIntoView({ inline: 'center', block: 'nearest' });
                }}
              >
              {label}
            </button>
          ))}
        </div>
        <div className={styles.body}>
          {tab === 'profile' && <ProfileTab />}
          {tab === 'providers' && <ProvidersTab />}
          {tab === 'agents' && <AgentsTab />}
          {tab === 'external' && <ExternalTab />}
          {tab === 'chats' && <ChatsTab />}
          {tab === 'ui' && <UiTab />}
          {tab === 'rules' && <RulesTab />}
          {tab === 'stickers' && <StickersTab />}
          {tab === 'shared' && <SharedTab />}
          {tab === 'vision' && <VisionTab />}
          {tab === 'search' && <SearchTab />}
          {tab === 'cost' && <CostTab />}
          {tab === 'data' && <DataTab />}
          {tab === 'security' && <SecurityTab />}
        </div>
        {/* ★ v0.21.8：右下角拖大小（双击复位）。只改大小不改位置 —— 模态面板居中就好 */}
        <span
          className={styles.sizeGrip}
          title="拖动改大小（双击复位）"
          onMouseDown={(e) => {
            e.preventDefault();
            const rect = panelRef.current?.getBoundingClientRect();
            if (!rect) return;
            setMaxed(false);
            dragRef.current = { startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height };
            document.body.style.cursor = 'nwse-resize';
            document.body.style.userSelect = 'none';
          }}
          onDoubleClick={() => {
            setSize(null);
            try {
              localStorage.removeItem(SETTINGS_SIZE_KEY);
            } catch {
              /* ignore */
            }
          }}
        />
      </div>
    </div>
  );
}

