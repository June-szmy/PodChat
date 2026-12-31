// 设置页 · 「识图」页子卡片：多模型候选生图配置（v1.20.0 批 3）
//
// Created by Zhili
// Executive Produced by June

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { rateReady } from '../../lib/money.ts';
import type { ImageGenCandidateDto, ImageGenProtocolSetting, ImageGenStateResponse, ImageGenTestResponse } from '../../lib/types.ts';
import styles from '../Settings.module.css';

export function ImageGenCard({ onSaved }: { onSaved?: () => void } = {}) {
  const providers = useStore((s) => s.providers);
  const [state, setState] = useState<ImageGenStateResponse | null>(null);
  const [fxRate, setFxRate] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [testBusyKey, setTestBusyKey] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ImageGenTestResponse | null>(null);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelHint, setModelHint] = useState('');
  const modelReqSeqRef = useRef(0);
  const [draft, setDraft] = useState({
    key: '', note: '', enabled: true, provider_id: '', model_id: '',
    protocol: 'auto' as ImageGenProtocolSetting, defaultSize: '1024x1024',
    aspectRatio: '1:1', quality: 'auto', estimatedCost: '0', unit: 'cny' as 'cny' | 'usd',
  });

  const fetchProviderModels = useCallback(async (providerId: string, refresh: boolean) => {
    const seq = ++modelReqSeqRef.current;
    if (!providerId) { setModelOptions([]); setModelsBusy(false); setModelHint('先选供应商'); return; }
    setModelsBusy(true);
    setModelHint(refresh ? '刷新模型列表中…' : '拉取模型列表中…');
    try {
      const r = await api.providerModels(providerId, refresh);
      if (seq !== modelReqSeqRef.current) return;
      const list = [...new Set(r.models ?? [])].sort((a, b) => a.localeCompare(b));
      setModelOptions(list);
      setModelHint(r.note || (r.unbounded ? '该供应商不提供模型列表，可直接手填' : `${r.cached ? '已加载' : '已拉取'} ${list.length} 个${r.cached ? '缓存' : ''}模型（也可手填）`));
    } catch (e) {
      if (seq !== modelReqSeqRef.current) return;
      setModelOptions([]);
      setModelHint(`拉取模型列表失败：${(e as Error).message.slice(0, 60)}（可点击刷新重试，或直接手填）`);
    } finally {
      if (seq === modelReqSeqRef.current) setModelsBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!showForm || !draft.provider_id) {
      modelReqSeqRef.current += 1; setModelsBusy(false);
      if (showForm) { setModelOptions([]); setModelHint('先选供应商'); }
      return;
    }
    void fetchProviderModels(draft.provider_id, false);
    return () => { modelReqSeqRef.current += 1; };
  }, [showForm, draft.provider_id, fetchProviderModels]);

  const load = useCallback(async () => {
    try {
      const [ig, bg] = await Promise.all([api.getImageGen(), api.getDailyBudget().catch(() => null)]);
      setState(ig); if (bg?.fx?.cnyPerUsd) setFxRate(bg.fx.cnyPerUsd);
    } catch (e) { setMsg(`读取生图配置失败：${(e as Error).message}`); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const cfg = state?.config;
  const canUsd = rateReady(fxRate);
  const protocols = state?.protocols ?? (['auto', 'openai', 'gemini_generate', 'gemini_imagen'] as ImageGenProtocolSetting[]);
  const sizes = state?.sizes ?? ['1024x1024', '1536x1024', '1024x1536', '1792x1024', '1024x1792'];
  const aspectRatios = state?.aspectRatios ?? ['1:1', '16:9', '9:16', '4:3', '3:4'];
  const qualities = state?.qualities ?? ['auto', 'low', 'medium', 'high', 'standard', 'hd'];
  const maxCandidates = state?.limits?.maxCandidates ?? 16;
  const statusOf = (key: string) => state?.candidateStatuses.find((s) => s.key === key);
  const providerLabel = (pid: string) => { const p = providers.find((x) => x.id === pid); return p ? `${p.label}（${p.kind}）` : pid; };

  async function savePatch(patch: Record<string, unknown>, okText = '生图配置已保存') {
    setBusy(true); setMsg('');
    try {
      const res = await api.putImageGen(patch);
      setState((prev) => ({ ...(prev ?? res), ...res }));
      onSaved?.();
      setMsg(okText);
    } catch (e) { setMsg(`保存失败：${(e as Error).message}`); }
    finally { setBusy(false); }
  }

  function openAddForm() {
    setEditingKey(null);
    setDraft({
      key: '', note: '', enabled: true, provider_id: providers[0]?.id ?? '', model_id: '',
      protocol: 'auto', defaultSize: '1024x1024', aspectRatio: '1:1', quality: 'auto', estimatedCost: '0', unit: 'cny',
    });
    setShowForm(true); setMsg('');
  }

  function openEditForm(c: ImageGenCandidateDto) {
    setEditingKey(c.key);
    const useUsd = c.priceCurrency === 'USD' && canUsd;
    setDraft({
      key: c.key, note: c.note, enabled: c.enabled, provider_id: c.provider_id, model_id: c.model_id,
      protocol: c.protocol, defaultSize: c.defaultSize, aspectRatio: c.aspectRatio, quality: c.quality,
      estimatedCost: String(useUsd ? Number((c.estimatedCostCny / fxRate).toFixed(4)) : c.estimatedCostCny),
      unit: useUsd ? 'usd' : 'cny',
    });
    setShowForm(true); setMsg('');
  }

  async function submitCandidate() {
    if (!cfg) return;
    const key = draft.key.trim();
    if (!key || !draft.provider_id || !draft.model_id.trim()) { setMsg('请填写代号 key、供应商与模型 ID'); return; }
    const costNum = Number(draft.estimatedCost || '0');
    if (!Number.isFinite(costNum) || costNum < 0) { setMsg('估算单价必须是非负数字'); return; }
    const nextItem: Record<string, unknown> = {
      key, note: draft.note.trim(), enabled: draft.enabled, provider_id: draft.provider_id,
      model_id: draft.model_id.trim(), protocol: draft.protocol, defaultSize: draft.defaultSize,
      aspectRatio: draft.aspectRatio, quality: draft.quality, estimatedCost: costNum,
      unit: draft.unit, priceCurrency: draft.unit === 'usd' ? 'USD' : 'CNY',
    };
    const nextList = editingKey ? cfg.candidates.map((c) => (c.key === editingKey ? nextItem : c)) : [...cfg.candidates, nextItem];
    const nextDefault = !cfg.defaultModelKey && draft.enabled ? key : editingKey && cfg.defaultModelKey === editingKey ? key : cfg.defaultModelKey;
    setBusy(true); setMsg('');
    try {
      const res = await api.putImageGen({ candidates: nextList, defaultModelKey: nextDefault });
      setState((prev) => ({ ...(prev ?? res), ...res }));
      setShowForm(false); setEditingKey(null);
      onSaved?.();
      setMsg(editingKey ? `已更新候选 ${key}` : `已新增候选 ${key}`);
    } catch (e) { setMsg(`保存候选失败：${(e as Error).message}`); }
    finally { setBusy(false); }
  }

  async function toggleCandidateEnabled(c: ImageGenCandidateDto) {
    if (!cfg) return;
    const nextList = cfg.candidates.map((item) => (item.key === c.key ? { ...item, enabled: !item.enabled } : item));
    const nextDefault = cfg.defaultModelKey === c.key && c.enabled ? (nextList.find((x) => x.enabled)?.key ?? null) : cfg.defaultModelKey;
    await savePatch({ candidates: nextList, defaultModelKey: nextDefault }, c.enabled ? `已停用 ${c.key}` : `已启用 ${c.key}`);
  }

  async function removeCandidate(key: string) {
    if (!cfg) return;
    const nextList = cfg.candidates.filter((c) => c.key !== key);
    const nextDefault = cfg.defaultModelKey === key ? (nextList.find((x) => x.enabled)?.key ?? null) : cfg.defaultModelKey;
    await savePatch({ candidates: nextList, defaultModelKey: nextDefault, ...(nextList.every((x) => !x.enabled) ? { enabled: false } : {}) }, `已删除候选 ${key}`);
  }

  async function runTest(payload: Record<string, unknown>, labelKey: string) {
    setTestBusyKey(labelKey); setTestResult(null); setMsg('');
    try { setTestResult(await api.testImageGen(payload)); await load(); }
    catch (e) { setTestResult({ ok: false, error: (e as Error).message }); }
    finally { setTestBusyKey(null); }
  }

  return (
    <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--line)' }}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>生图模型（generate_image · 多候选）</span>
        <div className={styles.row2} style={{ gap: 6 }}>
          <span className={styles.chip} style={{ color: state?.ready ? 'var(--accent)' : undefined }}>{state?.ready ? '生图已就绪' : state?.vaultLocked ? '凭据库已锁定' : '生图未就绪'}</span>
          <span className={styles.chip}>今日已生图 {state?.todayCount ?? 0} 张</span>
        </div>
      </div>
      <p className={styles.note}>维护最多 {maxCandidates} 个生图候选模型（含默认项）。就绪候选 &gt; 1 时，agent 可按代号自选；仅 1 个就绪候选时省略 <code>model</code> 参数，零额外 token。</p>
      {state?.vaultLocked && <p className={styles.warn}>🔒 凭据库已锁定，非 Mock 候选暂不可调用或测试连通，请先解锁凭据库。</p>}
      {state?.hasUnpriced && <p className={styles.warn}>⚠ 存在未定价（0 元）的已启用候选模型：为防止失控刷图，<code>maxPerDay</code> 必须 ≥ 1。</p>}
      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
        <label className={styles.checkboxRow}><input type="checkbox" checked={Boolean(cfg?.enabled)} disabled={busy} onChange={(e) => void savePatch({ enabled: e.target.checked })} />启用生图工具</label>
        <label className={styles.keyMask}>超时 <input type="number" min={10} max={300} value={Math.round((cfg?.timeoutMs ?? 90_000) / 1000)} disabled={busy} onChange={(e) => void savePatch({ timeoutMs: Number(e.target.value) * 1000 })} className={styles.input} style={{ width: 68 }} /> 秒</label>
        <label className={styles.keyMask}>单轮上限 <input type="number" min={1} max={4} value={cfg?.maxPerTurn ?? 2} disabled={busy} onChange={(e) => void savePatch({ maxPerTurn: Number(e.target.value) })} className={styles.input} style={{ width: 60 }} /> 张</label>
        <label className={styles.keyMask} title="0 = 不限张数（仅全部已启用候选均定价且已设日费用预算闸时允许）">每日上限 <input type="number" min={0} max={500} value={cfg?.maxPerDay ?? 20} disabled={busy} onChange={(e) => void savePatch({ maxPerDay: Number(e.target.value) })} className={styles.input} style={{ width: 70 }} /> 张</label>
      </div>
      <div className={styles.sectionHead} style={{ marginTop: 14 }}>
        <span className={styles.sectionTitle}>候选模型列表（{cfg?.candidates.length ?? 0} / {maxCandidates}）</span>
        <button className={styles.chip} disabled={busy || (cfg?.candidates.length ?? 0) >= maxCandidates} onClick={openAddForm}>+ 新增候选</button>
      </div>
      {(!cfg || cfg.candidates.length === 0) && <p className={styles.note}>尚未添加生图候选模型。点右上角「+ 新增候选」添加第一条。</p>}
      {cfg && cfg.candidates.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
          {cfg.candidates.map((c) => {
            const st = statusOf(c.key);
            const isDefault = cfg.defaultModelKey === c.key;
            return (
              <div key={c.key} style={{ border: '1px solid var(--line)', borderRadius: 10, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6, opacity: c.enabled ? 1 : 0.65 }}>
                <div className={styles.row2} style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <div className={styles.row2} style={{ gap: 6, flexWrap: 'wrap' }}>
                    <b>{c.key}</b>
                    {isDefault && <span className={styles.chip} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}>默认</span>}
                    {!c.enabled && <span className={styles.chip}>已停用</span>}
                    {st?.unpriced && <span className={styles.chip} style={{ borderColor: 'var(--danger, #c33)', color: 'var(--danger, #c33)' }}>未定价</span>}
                    {st?.vaultLocked && <span className={styles.chip} style={{ borderColor: 'var(--danger, #c33)', color: 'var(--danger, #c33)' }}>凭据锁定</span>}
                    {c.note && <span className={styles.hint} style={{ margin: 0 }}>{c.note}</span>}
                  </div>
                  <div className={styles.row2} style={{ gap: 6, flexWrap: 'wrap' }}>
                    {!isDefault && c.enabled && <button className={styles.chip} disabled={busy} onClick={() => void savePatch({ defaultModelKey: c.key }, `已将 ${c.key} 设为默认`)}>设为默认</button>}
                    <button className={styles.chip} disabled={busy || Boolean(st?.vaultLocked) || testBusyKey !== null} title={st?.vaultLocked ? '凭据库已锁定，请先解锁' : '发起一次真实连通测试（计入日预算与日张数）'} onClick={() => void runTest({ modelKey: c.key }, c.key)}>{testBusyKey === c.key ? '测试中…' : '测试连通'}</button>
                    <button className={styles.chip} disabled={busy} onClick={() => openEditForm(c)}>编辑</button>
                    <button className={styles.chip} disabled={busy} onClick={() => void toggleCandidateEnabled(c)}>{c.enabled ? '停用' : '启用'}</button>
                    <button className={`${styles.chip} ${styles.dangerGhost}`} disabled={busy} onClick={() => void removeCandidate(c.key)}>删除</button>
                  </div>
                </div>
                <div className={styles.hint} style={{ margin: 0 }}>{providerLabel(c.provider_id)} · 模型 <code>{c.model_id}</code> · 协议 <code>{c.protocol}</code> · 尺寸 <code>{c.defaultSize}</code> / 比例 <code>{c.aspectRatio}</code> / 质量 <code>{c.quality}</code> · 单价 ¥{c.estimatedCostCny.toFixed(4)}{c.priceCurrency === 'USD' ? '（美元录入）' : ''}</div>
              </div>
            );
          })}
        </div>
      )}

      {showForm && (
        <div className={styles.formCard}>
          <div className={styles.formTitle}>{editingKey ? `编辑候选：${editingKey}` : '新增生图候选模型'}</div>
          <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8 }}>
            <label className={styles.keyMask}>代号 key <input className={styles.input} value={draft.key} disabled={Boolean(editingKey)} placeholder="如 fast / hq" onChange={(e) => setDraft((d) => ({ ...d, key: e.target.value }))} style={{ width: 120 }} /></label>
            <label className={styles.keyMask}>用途说明 <input className={styles.input} value={draft.note} maxLength={80} placeholder="如 草图快出 / 高清精绘" onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))} style={{ width: 180 }} /></label>
            <label className={styles.checkboxRow}><input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))} /> 启用</label>
          </div>
          <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <select className={styles.input} value={draft.provider_id} onChange={(e) => setDraft((d) => ({ ...d, provider_id: e.target.value }))}>
              <option value="">（选择供应商）</option>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}（{p.kind}）</option>)}
            </select>
            <input className={styles.input} value={draft.model_id} list="podchat-imagegen-models" placeholder="模型 ID（如 gpt-image-1 / imagen-3.0-generate-002）" onChange={(e) => setDraft((d) => ({ ...d, model_id: e.target.value }))} style={{ minWidth: 220, flex: 1 }} />
            <datalist id="podchat-imagegen-models">{modelOptions.map((m) => <option key={m} value={m} />)}</datalist>
            <button type="button" className={styles.chip} disabled={busy || modelsBusy || !draft.provider_id} onClick={() => void fetchProviderModels(draft.provider_id, true)} title="强制从供应商拉取最新模型列表">{modelsBusy ? '刷新中…' : '刷新'}</button>
            <select className={styles.input} value={draft.protocol} onChange={(e) => setDraft((d) => ({ ...d, protocol: e.target.value as ImageGenProtocolSetting }))}>{protocols.map((p) => <option key={p} value={p}>协议：{p}</option>)}</select>
          </div>
          {modelHint && <div className={styles.hint} style={{ marginTop: 4 }}>{modelHint}</div>}
          <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <select className={styles.input} value={draft.defaultSize} onChange={(e) => setDraft((d) => ({ ...d, defaultSize: e.target.value }))}>{sizes.map((s) => <option key={s} value={s}>尺寸：{s}</option>)}</select>
            <select className={styles.input} value={draft.aspectRatio} onChange={(e) => setDraft((d) => ({ ...d, aspectRatio: e.target.value }))}>{aspectRatios.map((a) => <option key={a} value={a}>比例：{a}</option>)}</select>
            <select className={styles.input} value={draft.quality} onChange={(e) => setDraft((d) => ({ ...d, quality: e.target.value }))}>{qualities.map((q) => <option key={q} value={q}>质量：{q}</option>)}</select>
            <label className={styles.keyMask}>估算单价 <input className={styles.input} type="number" min={0} step="0.01" value={draft.estimatedCost} onChange={(e) => setDraft((d) => ({ ...d, estimatedCost: e.target.value }))} style={{ width: 90 }} /></label>
            <select className={styles.input} value={draft.unit} onChange={(e) => setDraft((d) => ({ ...d, unit: e.target.value as 'cny' | 'usd' }))}>
              <option value="cny">人民币 ¥</option>
              <option value="usd" disabled={!canUsd}>美元 ${canUsd ? `（1 USD = ¥${fxRate}）` : '（未设汇率）'}</option>
            </select>
          </div>
          <div className={styles.row2} style={{ marginTop: 10, gap: 8 }}>
            <button className={styles.primaryButton} disabled={busy} onClick={() => void submitCandidate()}>保存候选</button>
            <button className={styles.chip} disabled={busy || testBusyKey !== null || !draft.provider_id || !draft.model_id.trim()} onClick={() => void runTest({ ...(editingKey ? { modelKey: editingKey } : {}), provider_id: draft.provider_id, model_id: draft.model_id.trim(), protocol: draft.protocol, defaultSize: draft.defaultSize, aspectRatio: draft.aspectRatio, quality: draft.quality, ...(!editingKey ? { estimatedCostCny: draft.unit === 'usd' && canUsd ? Number(draft.estimatedCost || '0') * fxRate : Number(draft.estimatedCost || '0') } : {}) }, '_form')}>{testBusyKey === '_form' ? '测试中…' : '测试当前参数'}</button>
            <button className={styles.chip} disabled={busy} onClick={() => setShowForm(false)}>取消</button>
          </div>
        </div>
      )}
      {testResult && <p className={styles.saveMsg} style={{ color: testResult.ok ? 'var(--accent)' : 'var(--danger, #c33)' }}>{testResult.ok ? `测试通过：协议 ${testResult.protocol ?? '-'} · ${testResult.mime ?? '-'} · ${testResult.bytes ?? 0} B · 耗时 ${testResult.latencyMs ?? 0} ms · 计价 ¥${Number(testResult.estimatedCostUsedCny ?? 0).toFixed(4)}${testResult.unpriced ? '（未定价）' : ''}` : `测试失败：${testResult.message || testResult.error || '未知错误'}${testResult.retryAfterMidnightSec ? `（约 ${Math.ceil(testResult.retryAfterMidnightSec / 60)} 分钟后重置）` : ''}`}</p>}
      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}
