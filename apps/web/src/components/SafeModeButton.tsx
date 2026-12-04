// 刹车总开关的红按钮（v0.12）
//
// ★ 位置：聊天区头部最左边第一个。
//   为什么不是「设置里一个开关」：事故现场没人有耐心点四个菜单。
//   为什么不是「···」菜单里：多一次点击就是多三秒的刷屏。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { useStore } from '../lib/store.ts';
import { api } from '../lib/api.ts';
import styles from './SafeModeButton.module.css';

/** 还差多久自动恢复（给人话） */
function humanLeft(ms: number | null): string {
  if (ms === null) return '手动解除';
  const min = Math.ceil(ms / 60000);
  if (min <= 1) return '不到 1 分钟';
  return `还有 ${min} 分钟`;
}

export function SafeModeButton() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  const rules = chat?.rules;
  const on = !!rules?.safe_mode;
  const until = (rules?.safe_mode_until as number | null | undefined) ?? null;

  /**
   * 倒计时：只在开着且有 until 的时候每秒刷一次。
   *
   * ★ 为什么要走本地 tick 而不是等 WS：`safe_mode_until` 到点后服务端**不会主动推事件**
   *   （没人触发的时候没有循环在跑）。所以「到点了按钮该自己灭」这件事只能前端算。
   */
  useEffect(() => {
    if (!on || !until) return;
    const t = setInterval(() => setTick((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [on, until]);

  if (!chat) return null;

  const remain = until && on ? Math.max(0, until - Date.now()) : null;
  // ★ 前端自己判过期：服务端 `safeModeActive` 用的是同一个口径（now < until）
  const expired = on && until !== null && remain === 0;

  async function toggle() {
    if (!chat) return;
    setBusy(true);
    try {
      await api.setSafeMode(chat.id, { on: !on, reason: !on ? '手动按下刹车按钮' : '' });
      // ★ v0.21.18：刹车是写 rules，只需要重拉数据；以前走 boot() 会把「将发到」清掉
      await useStore.getState().refreshStore();
    } catch (e) {
      window.alert(`操作失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  // 到点了：视觉上已经不亮，但库里还留着 safe_mode=true（服务端按 until 判，行为是对的）
  const visuallyOn = on && !expired;

  return (
    <button
      className={`${styles.button} ${visuallyOn ? styles.on : ''}`}
      onClick={() => void toggle()}
      disabled={busy}
      title={
        visuallyOn
          ? `刹车已启用（${humanLeft(remain)}）。点一下解除，之后的对话恢复正常。`
          : '紧急刹车：让这个会话里所有 agent 立刻停止说话。用户消息照常保存，解除后仍能看到。'
      }
      aria-pressed={visuallyOn}
    >
      <span className={styles.dot} />
      <span className={styles.label}>{busy ? '…' : visuallyOn ? '已刹车' : '刹车'}</span>
      {visuallyOn && until && <span className={styles.left}>{humanLeft(remain)}</span>}
    </button>
  );
}

/** 刹车开着时，聊天区顶上那条醒目提示（不然用户会以为「没人理我是坏了」） */
export function SafeModeBanner() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const [tick, setTick] = useState(0);

  const rules = chat?.rules;
  const on = !!rules?.safe_mode;
  const until = (rules?.safe_mode_until as number | null | undefined) ?? null;

  useEffect(() => {
    if (!on || !until) return;
    const t = setInterval(() => setTick((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [on, until]);

  if (!chat || !on) return null;
  const remain = until ? Math.max(0, until - Date.now()) : null;
  if (until !== null && remain === 0) return null;

  return (
    <div className={styles.banner}>
      <span className={styles.bannerIcon}>🛑</span>
      <span>
        刹车已启用 —— 这个会话里所有 agent 都不会说话，你发的消息会存下来但没人回。
        {remain !== null ? `（${humanLeft(remain)}自动恢复）` : '（手动解除前一直停着）'}
      </span>
    </div>
  );
}
