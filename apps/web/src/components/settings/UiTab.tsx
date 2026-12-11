//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「界面」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../lib/store.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';

export function UiTab() {
  const prefs = useStore((s) => s.prefs);
  const savePrefs = useStore((s) => s.savePrefs);
  const chatLayout = useStore((s) => s.chatLayout);
  const setChatLayout = useStore((s) => s.setChatLayout);
  const [msg, setMsg] = useState('');

  async function toggleDmAutoCard(v: boolean): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ dmAutoCard: v });
      setMsg(v ? '已开启：进私聊自动弹档案卡' : '已关闭：进私聊只显示成员名单');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function setTheme(v: ThemeMode): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ theme: v });
      setMsg(v === 'dark' ? '已切到夜间模式' : v === 'auto' ? '已跟随系统外观' : '已切回浅色');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function saveChatLayout(mode: 'flat' | 'grouped'): Promise<void> {
    setMsg('');
    try {
      await setChatLayout(mode);
      setMsg(mode === 'flat' ? '左栏改成平铺（置顶块 ── 其余）' : '左栏按私聊 / 群聊分组');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function setToolCards(mode: 'all' | 'errors'): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ toolCards: mode });
      setMsg(mode === 'errors' ? '工具卡：只显示失败项（成功调用不再占行）' : '工具卡：全部显示');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>外观</div>
      <div className={styles.formCard}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className={styles.label} style={{ margin: 0 }}>
            主题
          </span>
          <select className={styles.input} style={{ maxWidth: 200 }} value={prefs.theme} onChange={(e) => void setTheme(e.target.value as ThemeMode)}>
            <option value="light">浅色</option>
            <option value="dark">夜间（深灰）</option>
            <option value="auto">跟随系统</option>
          </select>
        </div>
      </div>

      <div className={styles.sectionTitle}>左栏</div>
      <div className={styles.formCard}>
        <label className={styles.field}>
          <span className={styles.label}>分类方式</span>
          <select className={styles.input} value={chatLayout} onChange={(e) => void saveChatLayout(e.target.value as 'flat' | 'grouped')}>
            <option value="grouped">分私聊 / 群聊（默认）</option>
            <option value="flat">平铺（置顶块 + 其余）</option>
          </select>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          会话按「置顶 + 活跃」排，不支持拖动排序。分组时每组内置顶在前；平铺时是 置顶块 ── 其余。
        </p>
      </div>

      <div className={styles.sectionTitle}>会话</div>
      <div className={styles.formCard}>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={prefs.dmAutoCard} onChange={(e) => void toggleDmAutoCard(e.target.checked)} />
          <span>进入私聊时自动打开档案卡</span>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          关掉后，右栏只显示成员名单；点成员才打开档案卡。
        </p>
      </div>

      <div className={styles.sectionTitle}>工具卡</div>
      <div className={styles.formCard}>
        <label className={styles.field}>
          <span className={styles.label}>
            显示方式 <span className={styles.hint}>闲聊时只留失败卡，工作/排查时全显示</span>
          </span>
          <select
            className={styles.input}
            value={prefs.toolCards}
            onChange={(e) => void setToolCards(e.target.value as 'all' | 'errors')}
          >
            <option value="all">全部显示（默认）</option>
            <option value="errors">仅显示失败</option>
          </select>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          纯视图开关：不影响导出、统计和落库。选「仅显示失败」时，成功调用整张卡不渲染，有失败的卡照常显示（失败项 + 次数）。
        </p>
      </div>

      {msg && (
        <p className={styles.note} style={{ marginTop: 8, color: 'var(--accent)' }}>
          {msg}
        </p>
      )}
    </div>
  );
}

