// 钥匙列表（v1.5.1）：只画列表，不画勾
//
// ★ 勾（「显示已撤销」）故意放在外面 `RevokedToggle` 里：
//   「已撤销」这几个字只应该出现在勾上之后的行上。混在一个组件里，
//   验收断言「默认渲染里不出现已撤销」就会撞到标签自己。
//
// Created by Zhili
// Executive Produced by June
import styles from './Settings.module.css';
import { visibleKeys } from '../lib/extkeys.ts';

export interface KeyRowView {
  id: string;
  agentId: string;
  prefix: string;
  name: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
}

function when(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function KeyList({
  keys,
  showRevoked = false,
  ownerOf,
  onRevoke,
}: {
  keys: KeyRowView[];
  showRevoked?: boolean;
  ownerOf?: (agentId: string) => string;
  onRevoke?: (id: string) => void;
}) {
  const rows = visibleKeys(keys, showRevoked);
  if (rows.length === 0) {
    return <div className={styles.hint}>{keys.length === 0 ? '还没有钥匙。' : '当前没有可显示的钥匙。'}</div>;
  }
  return (
    <>
      {rows.map((k) => {
        const dead = k.revokedAt != null;
        return (
          <div key={k.id} className={styles.formCard} style={{ marginBottom: 6, padding: '8px 10px', opacity: dead ? 0.55 : 1 }}>
            <code>{k.prefix}…</code> <span className={styles.hint}>{ownerOf ? ownerOf(k.agentId) : k.agentId}</span>
            {k.name ? <span className={styles.hint}> · {k.name}</span> : null}
            <span className={styles.hint}>
              {' '}
              · 建于 {when(k.createdAt)} · 最近 {when(k.lastUsedAt)}
            </span>
            {dead ? (
              <span className={styles.warn}> · 已撤销（{k.revokedReason === 'agent_deleted' ? 'agent 已删' : '手工'}）</span>
            ) : onRevoke ? (
              <button className={styles.smallButton} style={{ marginLeft: 8 }} onClick={() => onRevoke(k.id)}>
                撤销
              </button>
            ) : null}
          </div>
        );
      })}
    </>
  );
}