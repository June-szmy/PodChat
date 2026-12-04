// 反思状态面板（v0.21.12，右栏第三个页签）
//
// ★★ 数据源必须走 `/api/chats/:id/reflect-state`（= 服务端的 `reflectStateOf()`），
//   **不能自己查库**。实测 live 库的两个坑：
//     · 14 行 `daily_budget_used > 5000`（跨天没重置，只有 `readState()` 会归零）
//       → 直接读库会显示「9448/5000」这种爆表数字；
//     · 50 行「有 last_reflect_at 但 reflected_upto_seq=0」（跑过但失败/空跑）
//       → 必须能显示「花了钱没产出」这种状态，不能只显示 0。
//
// ★ 私聊也显示（六月问过）：私聊**确实有 reflect_state 行**（反思产出的是
//   「这个 agent 的长期记忆」，不是「这个群的」）。所以文案要说清这件事。

import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import type { Chat } from '../lib/types.ts';
import styles from './ReflectPanel.module.css';

interface ReflectStateDto {
  chat_id: string;
  reflected_upto_seq: number;
  turns_since: number;
  tokens_since: number;
  importance_since: number;
  last_reflect_at: number | null;
  daily_budget_used: number;
  daily_budget_day: string | null;
  enabled: boolean;
  should: { yes: boolean; reason: string };
}

/** 每日预算常量（和服务端 `REFLECT_RULES.dailyBudget` 对齐；只用于算进度条） */
const DAILY_BUDGET = 5000;

function fmtTime(t: number | null): string {
  if (!t) return '还没跑过';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function ReflectPanel({ chat }: { chat: Chat }) {
  const [st, setSt] = useState<ReflectStateDto | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  async function load() {
    setErr('');
    try {
      setSt((await api.reflectState(chat.id)) as unknown as ReflectStateDto);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  useEffect(() => {
    setSt(null);
    setMsg('');
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.id]);

  async function runNow() {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.reflectNow(chat.id);
      const ok = (r as { ok?: boolean }).ok;
      const skipped = (r as { skipped?: string }).skipped;
      const written = (r as { written?: number }).written;
      setMsg(ok ? `跑完了，写入 ${written ?? 0} 条记忆` : `跳过：${skipped ?? '未知原因'}`);
      await load();
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  if (err) {
    return (
      <div className={styles.wrap}>
        <p className={styles.err}>读不到反思状态：{err}</p>
        <button className={styles.btn} onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }
  if (!st) return <div className={styles.wrap}><p className={styles.dim}>读取中…</p></div>;

  /**
   * 预算进度：**用服务端给的 daily_budget_used**（已按天归零过）。
   * 超过上限时把条画满并标红 —— 不画成 150% 那种溢出条。
   */
  const pct = Math.min(100, Math.round((st.daily_budget_used / DAILY_BUDGET) * 100));
  const over = st.daily_budget_used > DAILY_BUDGET;

  return (
    <div className={styles.wrap}>
      <div className={styles.head}>
        <span className={styles.title}>反思状态</span>
        <button className={styles.btn} onClick={() => void load()} disabled={busy} title="重新读取">
          刷新
        </button>
      </div>

      {!st.enabled && (
        <p className={styles.paused}>
          ⏸ 自动反思已关闭
          {st.should.reason === '反思已关闭' ? '（这个会话不会自动跑，手动仍可用）' : ''}
        </p>
      )}
      {st.enabled && st.should.yes && <p className={styles.ready}>已达标，下一轮会自动跑：{st.should.reason}</p>}
      {st.enabled && !st.should.yes && <p className={styles.dim}>还没到触发条件：{st.should.reason}</p>}

      <div className={styles.kv}>
        <span className={styles.k}>水位线（已反思到第几条）</span>
        <span className={styles.v}>{st.reflected_upto_seq}</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.k}>上次反思</span>
        <span className={styles.v}>{fmtTime(st.last_reflect_at)}</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.k}>距下次触发</span>
        <span className={styles.v}>
          还差 {Math.max(0, 20 - st.turns_since)} 轮 / {Math.max(0, 30000 - st.tokens_since)} token
        </span>
      </div>

      <div className={styles.budgetRow}>
        <span className={styles.k}>今日预算</span>
        <span className={over ? styles.vOver : styles.v}>
          {st.daily_budget_used} / {DAILY_BUDGET}
        </span>
      </div>
      <div className={styles.bar}>
        <div className={`${styles.barFill} ${over ? styles.barOver : ''}`} style={{ width: `${pct}%` }} />
      </div>

      {/**
       * ★★ 这两条是「别让 0 看起来像数据丢了」的核心（千问评审点的）：
       *   · 花了钱但水位线没推进 = 反思跑过但失败/空跑，必须说出来；
       *   · 关闭期间跳过的消息 = 不是丢了，是**故意不补**。
       */}
      {st.last_reflect_at !== null && st.reflected_upto_seq === 0 && (
        <p className={styles.warn}>⚠ 反思跑过，但水位线还是 0（大概率那次失败了/没写出东西）—— 花的钱记在账本里。</p>
      )}
      {!st.enabled && <p className={styles.dim}>关闭期间的消息不会被补反思，重开时从当前水位开始。</p>}

      <p className={styles.note}>
        反思产出的是<strong>这个 agent 的长期记忆</strong>
        （不是一个群的记忆）—— 所以私聊也会跑，内容进对应 agent 的记忆抽屉。
      </p>

      <div className={styles.runRow}>
        <button className={styles.btnPrimary} onClick={() => void runNow()} disabled={busy}>
          {busy ? '跑着呢…' : '手动反思一次'}
        </button>
      </div>
      {msg && <p className={styles.msg}>{msg}</p>}
    </div>
  );
}
