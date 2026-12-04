// 聊天区头部的模型档位开关（v0.19）
//
// ★ 为什么放在头上而不是「设置 → Agent」里：
//   场合是按**房间**变的（评审群 / 闲聊群），切一次要管整群三个 agent。
//   放设置里就是「改三次设置 + 忘了改回来」，按房间一个开关才符合「场合」。
//
// ★ 只切「用哪一档」，不在这里配模型：省电档模型在 设置 → Agent 里配，
//   因为它是 agent 的属性（同一个 agent 在哪个房间都用同一个省电档）。
//
// Created by Zhili
// Executive Produced by June
import { useState } from 'react';
import { useStore } from '../lib/store.ts';
import { api } from '../lib/api.ts';
import styles from './ModelTierButton.module.css';

export function ModelTierButton() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const [busy, setBusy] = useState(false);

  if (!chat) return null;
  const alt = chat.rules?.model_tier === 'alt';

  async function toggle() {
    if (!chat || busy) return;
    setBusy(true);
    try {
      await api.updateChat(chat.id, { rules: { model_tier: alt ? 'primary' : 'alt' } });
      // ★ 切档是写 rules；重拉一次拿服务端归一化后的规则，别在本地拼
      //   ★ v0.21.18：只刷数据（`refreshStore`）—— 以前走 `boot()` 会重建 WebSocket + 清掉写目标
      await useStore.getState().refreshStore();
    } catch (e) {
      window.alert(`切换模型档位失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      onClick={() => void toggle()}
      disabled={busy}
      title={
        alt
          ? '当前是省电档：本群 agent 的下一轮会用自己的省电模型（没配的仍用主档；反思始终主档）。点一下切回高档。'
          : '当前是高档（主模型）。点一下切到省电档：本群 agent 的下一轮改用各自的省电模型，回退会在消息上标出来。'
      }
      aria-pressed={alt}
      style={{
        border: `1px solid ${alt ? 'var(--accent)' : 'var(--line)'}`,
        background: alt ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : 'transparent',
        color: 'inherit',
        borderRadius: 8,
        padding: '4px 9px',
        fontSize: 12,
        cursor: busy ? 'default' : 'pointer',
        whiteSpace: 'nowrap',
        opacity: busy ? 0.6 : 1,
      }}
    >
      <span className={styles.full}>模型 · </span>
      {busy ? '…' : alt ? '省电' : '高档'}
    </button>
  );
}
