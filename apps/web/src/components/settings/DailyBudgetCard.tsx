// 设置页 · 「成本」页子卡片：按日预算硬闸配置与实时消耗（v1.20.0 批 3）
//
// Created by Zhili
// Executive Produced by June

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { formatMoney, rateReady } from '../../lib/money.ts';
import type { DailyBudgetConfigDto, DailyUsageSnapshotDto } from '../../lib/types.ts';
import styles from '../Settings.module.css';

export function DailyBudgetCard() {
  const providers = useStore((s) => s.providers);
  const prefs = useStore((s) => s.prefs);
  const [cfg, setCfg] = useState<DailyBudgetConfigDto | null>(null);
  const [fxRate, setFxRate] = useState(0);
  const [snap, setSnap] = useState<DailyUsageSnapshotDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  // 表单草稿
  const [enabled, setEnabled] = useState(false);
  const [unit, setUnit] = useState<'CNY' | 'USD'>('CNY');
  const [globalLimit, setGlobalLimit] = useState('0');
  const [includeBg, setIncludeBg] = useState(false);
  const [providerLimits, setProviderLimits] = useState<{ providerId: string; limit: string }[]>([]);
  const [newProvId, setNewProvId] = useState('');
  const [newProvLimit, setNewProvLimit] = useState('');

  const canUsd = rateReady(fxRate);
  const displayUnit = prefs.costUnit ?? 'cny';
  const fmtCny = (v: number) => formatMoney(v, { unit: displayUnit, rate: fxRate });

  const cnyToDraft = useCallback(
    (cny: number, u: 'CNY' | 'USD', rate: number) => {
      if (u === 'USD' && rateReady(rate)) return String(Number((cny / rate).toFixed(4)));
      return String(cny);
    },
    [],
  );

  const load = useCallback(async () => {
    try {
      const [b, d] = await Promise.all([api.getDailyBudget(), api.getDailyUsage()]);
      setCfg(b.config);
      const rate = b.fx?.cnyPerUsd ?? 0;
      setFxRate(rate);
      setSnap(d);
      const u = b.config.unit === 'USD' && rateReady(rate) ? 'USD' : 'CNY';
      setEnabled(b.config.enabled);
      setUnit(u);
      setGlobalLimit(cnyToDraft(b.config.globalDailyCostCny, u, rate));
      setIncludeBg(b.config.includeBackground);
      setProviderLimits(
        Object.entries(b.config.byProviderCny).map(([providerId, cny]) => ({
          providerId,
          limit: cnyToDraft(cny, u, rate),
        })),
      );
    } catch (e) {
      setMsg(`读取按日预算失败：${(e as Error).message}`);
    }
  }, [cnyToDraft]);

  useEffect(() => {
    void load();
  }, [load]);

  function switchUnit(nextUnit: 'CNY' | 'USD') {
    if (nextUnit === unit) return;
    if (nextUnit === 'USD' && !canUsd) return;
    const convert = (raw: string) => {
      const n = Number(raw || '0');
      if (!Number.isFinite(n) || n <= 0) return '0';
      const val = nextUnit === 'USD' ? n / fxRate : n * fxRate;
      return String(Number(val.toFixed(4)));
    };
    setUnit(nextUnit);
    setGlobalLimit((v) => convert(v));
    setProviderLimits((list) => list.map((item) => ({ ...item, limit: convert(item.limit) })));
  }

  function addProviderLimit() {
    if (!newProvId) return;
    const n = Number(newProvLimit || '0');
    if (!Number.isFinite(n) || n < 0) {
      setMsg('供应商日上限必须是非负数字');
      return;
    }
    setProviderLimits((prev) => {
      const exists = prev.some((x) => x.providerId === newProvId);
      if (exists) return prev.map((x) => (x.providerId === newProvId ? { ...x, limit: String(n) } : x));
      return [...prev, { providerId: newProvId, limit: String(n) }];
    });
    setNewProvId('');
    setNewProvLimit('');
  }

  async function saveBudget() {
    setBusy(true);
    setMsg('');
    try {
      const g = Number(globalLimit || '0');
      if (!Number.isFinite(g) || g < 0) {
        setMsg('全局日上限必须是非负数字');
        setBusy(false);
        return;
      }
      const byProvider: Record<string, number> = {};
      for (const row of providerLimits) {
        const val = Number(row.limit || '0');
        if (!Number.isFinite(val) || val < 0) {
          setMsg(`供应商 ${row.providerId} 的日上限必须是合法非负数字`);
          setBusy(false);
          return;
        }
        if (val > 0) byProvider[row.providerId] = val;
      }
      await api.putDailyBudget({
        enabled,
        globalDailyCost: g,
        byProvider,
        includeBackground: includeBg,
        unit: unit.toLowerCase(),
      });
      await load();
      setMsg('按日预算配置已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const providerLabel = (pid: string) => {
    const p = providers.find((x) => x.id === pid);
    return p ? `${p.label}（${p.kind}）` : pid;
  };

  const resetLabel = (() => {
    if (!snap) return '-';
    const totalMin = Math.max(1, Math.ceil(snap.retryAfterMidnightSec / 60));
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h > 0 && m > 0) return `约 ${h} 小时 ${m} 分钟后重置`;
    if (h > 0) return `约 ${h} 小时后重置`;
    return `约 ${m} 分钟后重置`;
  })();

  const usedTotal = (snap?.totalCostCny ?? 0) + (snap?.reservedCostCny ?? 0) + (snap?.stickyDebtCostCny ?? 0);
  const globalLimitCny = cfg?.globalDailyCostCny ?? 0;
  const pct = globalLimitCny > 0 ? Math.min(100, (usedTotal / globalLimitCny) * 100) : 0;

  return (
    <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--line)' }}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>按日预算硬闸（自然日 00:00 自动重置）</span>
        <button className={styles.chip} disabled={busy} onClick={() => void load()}>
          刷新实时消耗
        </button>
      </div>

      {snap && (
        <div
          style={{
            border: '1px solid var(--line)',
            borderRadius: 10,
            padding: '10px 12px',
            marginBottom: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div className={styles.row2} style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <span className={styles.keyMask}>
              今日（{snap.dateKey}）：已用 <b>{fmtCny(snap.totalCostCny)}</b>
              {snap.reservedCostCny > 0 ? ` · 飞行预占 ${fmtCny(snap.reservedCostCny)}` : ''}
              {snap.stickyDebtCostCny > 0 ? ` · 滞留欠账 ${fmtCny(snap.stickyDebtCostCny)}` : ''}
              {globalLimitCny > 0 ? ` / 全局上限 ${fmtCny(globalLimitCny)}` : ' / 全局未设限'}
            </span>
            <span className={styles.hint} style={{ margin: 0 }}>
              {resetLabel}
            </span>
          </div>
          {globalLimitCny > 0 && (
            <div className={styles.dayBarTrack} style={{ height: 8 }}>
              <div
                className={styles.dayBarFill}
                style={{
                  width: `${Math.max(1, pct)}%`,
                  background: pct >= 95 ? 'var(--danger, #c33)' : undefined,
                }}
              />
            </div>
          )}
          <div className={styles.hint} style={{ margin: 0 }}>
            今日生图：{snap.imageGen.count} 张
            {snap.imageGen.reservedCount > 0 ? `（含飞行预占 ${snap.imageGen.reservedCount}）` : ''}
            {snap.imageGen.stickyDebtCount > 0 ? `（含欠账 ${snap.imageGen.stickyDebtCount}）` : ''} / 上限{' '}
            {snap.imageGen.maxPerDay === 0 ? '不限张数' : `${snap.imageGen.maxPerDay} 张`}
          </div>
          <div className={styles.hint} style={{ margin: 0 }}>
            ℹ {snap.unpricedNote}
          </div>
        </div>
      )}

      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 10 }}>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => setEnabled(e.target.checked)} />
          开启按日预算硬闸
        </label>
        <div className={styles.row2} style={{ gap: 6 }}>
          <span className={styles.keyMask}>录入币种</span>
          <button
            type="button"
            className={styles.chip}
            style={unit === 'CNY' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
            onClick={() => switchUnit('CNY')}
          >
            人民币 ¥
          </button>
          <button
            type="button"
            className={styles.chip}
            disabled={!canUsd}
            title={canUsd ? `按 1 USD = ¥${fxRate} 折算存库` : '请先在上方设置汇率'}
            style={unit === 'USD' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
            onClick={() => switchUnit('USD')}
          >
            美元 $
          </button>
        </div>
        <label className={styles.keyMask}>
          全局日上限（{unit === 'USD' ? '$' : '¥'}，0=不限）
          <input
            type="number"
            min={0}
            step="0.1"
            value={globalLimit}
            disabled={busy}
            onChange={(e) => setGlobalLimit(e.target.value)}
            className={styles.input}
            style={{ width: 96 }}
          />
        </label>
      </div>

      <div style={{ marginTop: 10 }}>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={includeBg} disabled={busy} onChange={(e) => setIncludeBg(e.target.checked)} />
          后台任务也受日预算硬闸约束（includeBackground）
        </label>
        <p className={styles.note} style={{ marginTop: 4 }}>
          开启后，命中日预算上限时优雅跳过后台摘要 / 反思 / 识图 / 门控任务并记日志，不抛错、不产生残渣消息。
        </p>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 12 }}>
        按供应商日上限（可选）
      </div>
      {providerLimits.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
          {providerLimits.map((row) => (
            <div key={row.providerId} className={styles.row2} style={{ gap: 8 }}>
              <span className={styles.keyMask} style={{ minWidth: 180 }}>
                {providerLabel(row.providerId)}
              </span>
              <input
                type="number"
                min={0}
                step="0.1"
                value={row.limit}
                disabled={busy}
                onChange={(e) =>
                  setProviderLimits((prev) =>
                    prev.map((x) => (x.providerId === row.providerId ? { ...x, limit: e.target.value } : x)),
                  )
                }
                className={styles.input}
                style={{ width: 96 }}
              />
              <span className={styles.hint} style={{ margin: 0 }}>
                {unit === 'USD' ? 'USD' : 'CNY'}
              </span>
              <button
                type="button"
                className={`${styles.chip} ${styles.dangerGhost}`}
                disabled={busy}
                onClick={() => setProviderLimits((prev) => prev.filter((x) => x.providerId !== row.providerId))}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}

      <div className={styles.row2} style={{ gap: 8, flexWrap: 'wrap' }}>
        <select
          className={styles.input}
          value={newProvId}
          onChange={(e) => setNewProvId(e.target.value)}
        >
          <option value="">（添加供应商日上限）</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}（{p.kind}）
            </option>
          ))}
        </select>
        <input
          type="number"
          min={0}
          step="0.1"
          placeholder={`日上限（${unit}）`}
          value={newProvLimit}
          onChange={(e) => setNewProvLimit(e.target.value)}
          className={styles.input}
          style={{ width: 110 }}
        />
        <button type="button" className={styles.chip} disabled={!newProvId} onClick={addProviderLimit}>
          + 添加
        </button>
      </div>

      <div className={styles.row2} style={{ marginTop: 12, gap: 8 }}>
        <button className={styles.primaryButton} disabled={busy} onClick={() => void saveBudget()}>
          {busy ? '保存中…' : '保存按日预算'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>
    </div>
  );
}
