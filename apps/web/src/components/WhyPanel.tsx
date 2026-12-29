// 「它为什么这么说」面板（DESIGN §8.7 的可解释性四件套里剩下那两件）
//   · 点某条回复 → 列出本轮注入了哪些记忆、各命中多少分（recency/importance/relevance 三项分解）
//   · 三层用量条：L1 原文窗 / L2 摘要 + archival / L3 core 四块各剩多少字
//
// Created by Zhili
// Executive Produced by June
import type { WhyInjected } from '../lib/types.ts';
import styles from './WhyPanel.module.css';
function pct(n: number, total: number): number {
  if (!total) return 0;
  return Math.max(0, Math.min(100, (n / total) * 100));
}

const SEG_LABEL: Record<string, string> = {
  static: '静态段（人设 + L3）',
  summary: '摘要段（L2）',
  verbatim: '原文段（L1）',
  search: '检索段（记忆命中）',
  current: '当前消息',
};

/** ★ v0.13.4：表情清单的三种选窗模式（说人话，别把枚举值直接印给用户） */
const EPOCH_MODE: Record<string, string> = {
  all: '库里的表情不多，全都列出来',
  pinned: '只有固定位，没有轮换',
  rotating: '固定位 + 轮换位',
};

export function WhyPanel({ why }: { why: WhyInjected }) {
  return (
    <div className={styles.wrap}>
      <div className={styles.hint}>
        这是这条回复生成时实际塞进模型的东西（{new Date(why.at).toLocaleTimeString('zh-CN', { hour12: false })} 装配）。
        预算用掉 {why.budget.used} / {why.budget.total} token（{(why.budget.ratio * 100).toFixed(0)}%）。
      </div>

      {/* ---- 3S 段拆分 ---- */}
      <div className={styles.section}>
        <div className={styles.sectionTitle}>上下文段（3S 装配）</div>
        {why.segments.map((s) => (
          <div key={s.name} className={styles.barRow}>
            <span className={styles.barLabel}>{SEG_LABEL[s.name] ?? s.name}</span>
            <div className={styles.barTrack}>
              <div className={styles.barFill} style={{ width: `${pct(s.tokens, why.budget.total)}%` }} />
            </div>
            <span className={styles.barValue}>
              {s.tokens}
              {s.items !== undefined ? ` · ${s.items} 条` : ''}
              {s.dropped ? ` · 丢 ${s.dropped}` : ''}
            </span>
          </div>
        ))}
      </div>

      {/* ---- 三层记忆用量条 ---- */}
      <div className={styles.section}>
        <div className={styles.sectionTitle}>三层记忆用量</div>
        <div className={styles.tierRow}>
          <span className={styles.tierName}>L1 原文窗</span>
          <span className={styles.tierValue}>
            {why.tiers.l1.messages} 条 · {why.tiers.l1.tokens} token
          </span>
        </div>
        <div className={styles.tierRow}>
          <span className={styles.tierName}>L2 摘要</span>
          <span className={styles.tierValue}>
            {why.tiers.l2.chars} 字 · {why.tiers.l2.tokens} token
          </span>
        </div>
        <div className={styles.tierRow}>
          <span className={styles.tierName}>L2 archival</span>
          <span className={styles.tierValue}>
            命中 {why.tiers.archival.injected} / 共 {why.tiers.archival.total} 条
          </span>
        </div>
        <div className={styles.coreBlocks}>
          {why.tiers.l3.map((b) => {
            const disabled = b.limit === 0;
            const overLimit = !disabled && b.chars > b.limit;
            return (
              <div key={b.block} className={styles.coreBlock}>
                <span className={styles.coreName}>L3 {b.block}</span>
                <div className={styles.coreTrack}>
                  <div
                    className={`${styles.coreFill} ${!disabled && (overLimit || b.chars > b.limit * 0.85) ? styles.coreWarn : ''}`}
                    style={{ width: disabled ? '0%' : `${pct(b.chars, b.limit)}%` }}
                  />
                </div>
                <span className={styles.coreValue} style={overLimit ? { color: 'var(--warn)' } : undefined}>
                  {disabled ? '已禁用' : overLimit ? `${b.chars}/${b.limit} 超限` : `${b.chars}/${b.limit}`}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* ---- 检索命中了哪几条 ---- */}
      <div className={styles.section}>
        <div className={styles.sectionTitle}>
          检索引擎注入了 {why.memories.length} 条记忆
          <span className={styles.sectionNote}>（分数 = recency·0.34 + importance·0.33 + relevance·0.33）</span>
        </div>
        {why.memories.length === 0 && <div className={styles.empty}>这轮没有检索命中（或预算把检索段砍掉了）。</div>}
        {why.memories.map((m, i) => (
          <div key={m.id} className={styles.memItem}>
            <div className={styles.memHead}>
              <span className={styles.memIndex}>[{i + 1}]</span>
              <span className={styles.memTier}>{m.tier}</span>
              {m.via && <span className={styles.memVia}>{m.via}</span>}
              <span className={styles.memScore}>{m.score.toFixed(4)}</span>
            </div>
            <div className={styles.memText}>{m.text}</div>
            <div className={styles.memBreak}>
              {m.recency !== undefined && <span>recency {m.recency.toFixed(3)}</span>}
              {m.importance !== undefined && <span>importance {m.importance.toFixed(3)}</span>}
              {m.relevance !== undefined && <span>relevance {m.relevance.toFixed(4)}</span>}
            </div>
          </div>
        ))}
      </div>

      {/* ---- 表情清单的 epoch 快照（v0.13.4） ---- */}
      {why.epoch && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            可用的表情：第 {why.epoch.seq} 代清单
            <span className={styles.sectionNote}>（{EPOCH_MODE[why.epoch.mode] ?? why.epoch.mode}）</span>
          </div>
          <div className={styles.tierRow}>
            <span className={styles.tierName}>进了 prompt</span>
            <span className={styles.tierValue}>
              {why.epoch.shown} 条
              {why.epoch.omitted > 0 ? ` · 预算截掉 ${why.epoch.omitted} 条` : ''}
            </span>
          </div>
          <div className={styles.tierRow}>
            <span className={styles.tierName}>固定位 / 轮换位</span>
            <span className={styles.tierValue}>
              {why.epoch.pinned} / {why.epoch.rotated}
            </span>
          </div>
          <div className={styles.tierRow}>
            <span className={styles.tierName}>清单指纹</span>
            <span className={styles.tierValue}>
              {why.epoch.hash}（库里共 {why.epoch.total} 张）
            </span>
          </div>
          <div className={styles.sectionNote}>
            ★ 「为什么它没用那张表情」查这里：看这一代清单里有没有、指纹是不是你以为的那份。
          </div>
        </div>
      )}

      <div className={styles.footer}>这一条是 {why.memories.length ? '静态段 + 摘要段 + 原文段 + 检索段' : '静态段 + 摘要段 + 原文段'} 拼出来的。</div>
    </div>
  );
}
