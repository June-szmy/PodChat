//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 后台用途模型卡
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';

export function UtilityModelCard() {
  const providers = useStore((s) => s.providers);
  const [pid, setPid] = useState('');
  const [mid, setMid] = useState('');
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api
      .modelTiers()
      .then((t) => {
        if (t.utility_model) {
          setPid(t.utility_model.provider_id);
          setMid(t.utility_model.model_id);
        }
      })
      .catch(() => undefined);
    void api
      .knownModels()
      .then((k) => {
        const map: Record<string, string[]> = {};
        for (const [id, v] of Object.entries(k.byProvider ?? {})) map[id] = v.models ?? [];
        setModels(map);
      })
      .catch(() => undefined);
  }, []);

  async function save(clear = false) {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setModelTiers({
        utility_model: clear || !pid || !mid ? null : { provider_id: pid, model_id: mid },
      });
      if (clear) {
        setPid('');
        setMid('');
      }
      const w = r.warnings?.[0]?.message;
      setMsg(clear ? '已清除（门控/摘要回到房间档）' : w ? `已保存（提示：${w}）` : '已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const options = [...new Set([...(models[pid] ?? []), ...(mid ? [mid] : [])])].sort();

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, marginBottom: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>后台用途模型（可选）</div>
      <div style={{ fontSize: 12, opacity: 0.75, marginBottom: 8, lineHeight: 1.6 }}>
        门控和摘要用这个模型；聊天不受影响，反思也固定用主档。留空 = 跟房间档。
        ★ 窗口未登记的模型只用于门控（摘要会自动回房间档）。
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <select className={styles.input} style={{ width: 180 }} value={pid} onChange={(e) => { setPid(e.target.value); setMid(''); }}>
          <option value="">（不配）</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <select className={styles.input} style={{ width: 220 }} value={mid} onChange={(e) => setMid(e.target.value)} disabled={!pid}>
          <option value="">选模型…</option>
          {options.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <button className={styles.primaryButton} onClick={() => void save()} disabled={busy}>
          {busy ? '…' : '保存'}
        </button>
        <button className={styles.smallButton} onClick={() => void save(true)} disabled={busy}>
          清除
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>
    </div>
  );
}

