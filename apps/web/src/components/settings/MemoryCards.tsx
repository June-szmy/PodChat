//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「Agent 与记忆」记忆卡片（自动摘要 + 自动反思）
// ★ v1.22.8 by 知鱼：自 DataTab.tsx / SecurityTab.tsx 迁出，归口至「Agent 与记忆」页。

import { useEffect, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';

export function AutoSummaryCard() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId ?? ''));
  const [summaryAuto, setSummaryAuto] = useState<boolean | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryMsg, setSummaryMsg] = useState('');

  useEffect(() => {
    void api
      .summaryAuto()
      .then((r) => setSummaryAuto(r.enabled))
      .catch(() => setSummaryAuto(null));
  }, []);

  async function toggleSummaryAuto(v: boolean): Promise<void> {
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      const r = await api.setSummaryAuto(v);
      setSummaryAuto(r.enabled);
      setSummaryMsg(r.enabled ? '已开启自动摘要' : '已关闭自动摘要（已有摘要继续注入，手动摘要仍可用）');
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function setChatSummaryMode(mode: 'inherit' | 'on' | 'off'): Promise<void> {
    if (!chat) return;
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      await api.updateChat(chat.id, { rules: { ...chat.rules, summary_mode: mode } });
      await useStore.getState().refreshStore();
      setSummaryMsg(
        mode === 'inherit' ? '这个会话改为跟随全局' : mode === 'on' ? '这个会话强制开自动摘要' : '这个会话强制关自动摘要',
      );
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        自动摘要
      </div>
      <div className={styles.formCard}>
        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={summaryAuto ?? true}
            disabled={summaryAuto === null || summaryBusy}
            onChange={(e) => void toggleSummaryAuto(e.target.checked)}
          />
          <span>自动摘要（全局默认）</span>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          锚点后 ≥20 条或约 3 万 token 时后台压一次。关掉后不再自动生成，**已有摘要继续注入**，手动「立即摘要」仍可用。
        </p>
        {chat && (
          <label className={styles.field} style={{ marginTop: 10 }}>
            <span className={styles.label}>这个会话</span>
            <select
              className={styles.input}
              value={chat.rules.summary_mode ?? 'inherit'}
              disabled={summaryBusy}
              onChange={(e) => void setChatSummaryMode(e.target.value as 'inherit' | 'on' | 'off')}
            >
              <option value="inherit">跟随全局</option>
              <option value="on">强制开</option>
              <option value="off">强制关</option>
            </select>
          </label>
        )}
        {summaryMsg && <p className={styles.saveMsg}>{summaryMsg}</p>}
      </div>
    </>
  );
}

export function ReflectCard() {
  const [reflectEnabled, setReflectEnabled] = useState<boolean | null>(null);
  const [reflectMsg, setReflectMsg] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const r = await api.reflectEnabled();
        setReflectEnabled(r.enabled);
      } catch {
        /* 读不到就保持「读取中」，别在设置页弹错误 */
      }
    })();
  }, []);

  async function saveReflectEnabled(next: boolean) {
    setReflectMsg('');
    const before = reflectEnabled;
    setReflectEnabled(next);
    try {
      const r = await api.setReflectEnabled(next);
      setReflectEnabled(r.enabled);
      setReflectMsg(r.enabled ? '已开启自动反思' : '已关闭自动反思（手动仍可用）');
    } catch (e) {
      setReflectEnabled(before);
      setReflectMsg(`保存失败：${(e as Error).message}`);
    }
  }

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 22 }}>
        反思（长期记忆）
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        agent 会定期把聊天里值得长期记住的东西提炼成记忆。关掉之后**自动反思全部暂停**
        （每轮结束的、归档时的都不跑），但你在会话里手动点「反思一下」仍然有效。
        <br />
        <span className={styles.hint}>
          ★ 这是**全局开关**（对所有会话生效）。状态按会话看，在右栏「反思」页签。关掉期间聊的内容不会被补反思：
          重开时会把水位线推到当前，跳过关闭期间的消息。
        </span>
      </p>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>自动反思</span>
          <select
            className={styles.input}
            value={reflectEnabled === null ? '' : reflectEnabled ? '1' : '0'}
            onChange={(e) => void saveReflectEnabled(e.target.value === '1')}
          >
            {reflectEnabled === null && <option value="">读取中…</option>}
            <option value="1">开（默认）</option>
            <option value="0">关</option>
          </select>
        </label>
        {reflectMsg && <span className={styles.saveMsg}>{reflectMsg}</span>}
      </div>
    </>
  );
}
