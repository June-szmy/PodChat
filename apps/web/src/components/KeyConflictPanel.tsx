// 发钥匙撞上 409 时的面板（v1.5.1）
//
// 为什么要有它：加了 409 闸门之后，「同一 agent 已有活钥匙」不再静默通过。
// 只弹一句「已存在」等于把用户堵死——这里把已有哪些钥匙摆出来，再给一条明确的出路
// （「仍要新建」，旧的不动，得他自己点）。
//
// ★ 只显示前缀，不显示明文：明文只在创建成功那一次出现。
//
// Created by Zhili
// Executive Produced by June
import styles from './Settings.module.css';
import type { KeyLite } from '../lib/extkeys.ts';

function when(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function KeyConflictPanel({ existing, onForce }: { existing: KeyLite[]; onForce: () => void }) {
  return (
    <div className={styles.formCard} style={{ marginTop: 10, padding: 10 }}>
      <div className={styles.warn}>这个 agent 已有 {existing.length} 把未撤销的钥匙：</div>
      <ul style={{ margin: '6px 0 8px 18px', padding: 0 }}>
        {existing.map((k, i) => (
          <li key={k.id ?? k.prefix ?? i} className={styles.hint}>
            <code>{k.prefix}…</code>
            {k.name ? ` · ${k.name}` : ''}
            {` · 最近 ${when(k.lastUsedAt)}`}
          </li>
        ))}
      </ul>
      <button className={styles.smallButton} onClick={onForce}>
        仍要新建（旧的不撤销）
      </button>
    </div>
  );
}