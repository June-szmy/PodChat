// Debug 面板：本轮上下文塞了什么、各占多少 token、队列状态（DESIGN §14 P1 / §16 第 11 条）
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import styles from './DebugPanel.module.css';

interface SegmentStat {
  name: string;
  tokens: number;
  items?: number;
  dropped?: number;
}

interface DebugData {
  chatId: string;
  sessionId: string;
  rules: Record<string, unknown>;
  lastContext: {
    msgId: string;
    at: number;
    agentId: string;
    model: string;
    segments: SegmentStat[];
    budget: { total: number; used: number; ratio: number };
  } | null;
  sessionStats: { tokens_in?: number; tokens_out?: number; turns?: number; cost?: number };
  queue: { msgId: string; agentId: string; state: string }[];
  agents: { id: string; name: string; model: string | null; last_spoke_at: number | null; enabled: number }[];
}

const SEG_LABEL: Record<string, string> = {
  static: '静态段（人设 + L3，吃 cache）',
  summary: '摘要段（L2 会话摘要）',
  verbatim: '原文段（L1 最近对话）',
  search: '检索段（按需）',
  current: '当前消息',
};

const SEG_COLOR: Record<string, string> = {
  static: '#12b7f5',
  summary: '#7c5cff',
  verbatim: '#3ecf8e',
  search: '#ff9f0a',
  current: '#f5455c',
};

/**
 * 上一份数据（按 chatId 缓存）。
 * ★ 评审猫猫：切走再切回来会重新首拉、闪一下 —— 先用上次的数据填上，请求回来再覆盖。
 */
const LAST: Map<string, DebugData> = new Map();

export function ContextBody({ pollMs = 5000 }: { pollMs?: number } = {}) {
  const activeChatId = useStore((s) => s.activeChatId);
  const [data, setData] = useState<DebugData | null>(() => (activeChatId ? (LAST.get(activeChatId) ?? null) : null));
  const [err, setErr] = useState('');

  /**
   * ★★ v0.23.2：5 秒一次，且**页面在后台时不拉**（评审 3/3）。
   *   以前是 2 秒一次、无条件 —— 合并进综合页之后面板开着的时长变长，手机耗电/流量都吃不消。
   *   ★ 重新可见时立刻补一次，别让人盯着 5 秒前的数。
   */
  useEffect(() => {
    if (!activeChatId) return;
    let alive = true;
    const load = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      api
        .debug(activeChatId)
        .then((d) => {
          if (!alive) return;
          const next = d as unknown as DebugData;
          LAST.set(activeChatId, next);
          setData(next);
          setErr('');
        })
        .catch((e) => alive && setErr((e as Error).message));
    };
    load();
    const timer = setInterval(load, pollMs);
    const onVis = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [activeChatId, pollMs]);

  const ctx = data?.lastContext;
  const total = ctx?.segments.reduce((n, s) => n + s.tokens, 0) ?? 0;

  return (
    <div className={styles.body}>
      {err && <div className={styles.error}>{err}</div>}
      {!ctx && <div className={styles.empty}>还没有跑过一轮（发一条消息后这里会显示实际装配结果）</div>}

      {ctx && (
        <>
          <div className={styles.section}>
            <div className={styles.sectionTitle}>
              本轮：{data?.agents.find((a) => a.id === ctx.agentId)?.name ?? ctx.agentId} · {ctx.model}
            </div>
            <div className={styles.bar}>
              {ctx.segments.map((s) => (
                <div
                  key={s.name}
                  className={styles.barSeg}
                  style={{ width: `${total ? (s.tokens / total) * 100 : 0}%`, background: SEG_COLOR[s.name] ?? '#999' }}
                  title={`${s.name} ${s.tokens}`}
                />
              ))}
            </div>
            <div className={styles.budget}>
              预算 {ctx.budget.used} / {ctx.budget.total} token（{Math.round(ctx.budget.ratio * 100)}%）
            </div>
          </div>

          <div className={styles.section}>
            {ctx.segments.map((s) => (
              <div key={s.name} className={styles.segRow}>
                <span className={styles.dot} style={{ background: SEG_COLOR[s.name] ?? '#999' }} />
                <span className={styles.segName}>{SEG_LABEL[s.name] ?? s.name}</span>
                <span className={styles.segTokens}>{s.tokens}</span>
                {s.items !== undefined && <span className={styles.segNote}>{s.items} 条{s.dropped ? `（丢 ${s.dropped}）` : ''}</span>}
              </div>
            ))}
          </div>
        </>
      )}

      <div className={styles.section}>
        <div className={styles.sectionTitle}>当前队列</div>
        {data && data.queue.length > 0 ? (
          data.queue.map((q) => (
            <div key={q.msgId} className={styles.queueRow}>
              <span className={styles.queueAgent}>{data.agents.find((a) => a.id === q.agentId)?.name ?? q.agentId}</span>
              <span className={`${styles.queueState} ${q.state === 'streaming' ? styles.streaming : ''}`}>{q.state}</span>
            </div>
          ))
        ) : (
          <div className={styles.empty}>队列空（没有 agent 在生成）</div>
        )}
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>本会话累计</div>
        <div className={styles.kv}>
          <span>轮次</span>
          <b>{data?.sessionStats.turns ?? 0}</b>
        </div>
        <div className={styles.kv}>
          <span>输入 token</span>
          <b>{data?.sessionStats.tokens_in ?? 0}</b>
        </div>
        <div className={styles.kv}>
          <span>输出 token</span>
          <b>{data?.sessionStats.tokens_out ?? 0}</b>
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>成员发言时间</div>
        {data?.agents.map((a) => (
          <div key={a.id} className={styles.kv}>
            <span>{a.name}</span>
            <b>{a.last_spoke_at ? new Date(a.last_spoke_at).toLocaleTimeString() : '没说过'}</b>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * ★★ v0.23.2：上下文不再是「右栏的另一种内容」，而是**综合页的下半部分**。
 *
 *   以前 App 里是 {debugOpen ? <DebugPanel/> : <RightPanel/>}，而 .right
 *   在 ≤1080 时被 display:none —— 手机上点「上下文」只是改了个 state，界面上什么都没有。
 *   现在：整块内容由 ContextBody 提供，SideRail 的综合页在成员列表下面渲染它。
 *   ★ 保留 DebugPanel 这个外壳给「浮层」场景（测试/将来做独立窗口），逻辑只有一份。
 */
