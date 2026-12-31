// 设置页 · 「识图」页子卡片：视频理解（v1.21.0 批 4A）
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useState } from 'react';
import { api, type VideoConfigDto, type VideoMode, type VideoPrecheckResponse, type VideoStatusResponse } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';
import { VideoCardBody, guardDraftFromConfig, validateVideoGuardDraft, type VideoGuardDraft } from '../VideoCardBody.tsx';
import { money } from './shared.tsx';

export function VideoCard({ onSaved }: { onSaved?: () => void } = {}) {
  const providers = useStore((s) => s.providers);
  const setVideoExtract = useStore((s) => s.setVideoExtract);
  const [expanded, setExpanded] = useState(true);
  const [state, setState] = useState<VideoStatusResponse | null>(null);
  const [precheck, setPrecheck] = useState<VideoPrecheckResponse | null>(null);
  const [precheckBusy, setPrecheckBusy] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [guardDraft, setGuardDraft] = useState<VideoGuardDraft>({
    maxUploadMiB: '50', inlineMaxMiB: '15', inlineVideosPerTurn: '1', windowTurns: 1,
    keyframeCount: '6', keyframeMaxKiB: '256', maxPerTurn: '2', timeoutSec: '120', maxTokens: '800', cacheLimit: '300', prompt: '',
  });
  const loadPrecheck = useCallback(async (mode?: VideoMode) => {
    setPrecheckBusy(true);
    try { setPrecheck(await api.precheckVideo(mode)); } catch { setPrecheck(null); } finally { setPrecheckBusy(false); }
  }, []);
  useEffect(() => {
    void api.getVideo().then((res) => {
      setState(res); setGuardDraft(guardDraftFromConfig(res.config)); setErrMsg(''); void loadPrecheck(res.config.mode);
    }).catch((e) => setErrMsg(`读取视频配置失败：${(e as Error).message}`));
  }, [loadPrecheck]);
  useEffect(() => {
    const pid = state?.config.provider_id;
    if (!pid) { setModels([]); return; }
    let alive = true;
    void api.providerModels(pid).then((r) => { if (alive) setModels(r.models ?? []); }).catch(() => { if (alive) setModels([]); });
    return () => { alive = false; };
  }, [state?.config.provider_id]);
  async function savePatch(patch: Partial<VideoConfigDto>, okText = '视频配置已保存', precheckMode?: VideoMode) {
    setBusy(true); setMsg(''); setErrMsg('');
    try {
      const res = await api.saveVideo(patch);
      setState(res); setGuardDraft(guardDraftFromConfig(res.config)); setMsg(okText);
      setVideoExtract({
        maxUploadBytes: res.config.maxUploadBytes,
        keyframeCount: res.config.keyframeCount,
        keyframeMaxBytes: res.config.keyframeMaxBytes,
      });
      onSaved?.();
      await loadPrecheck(precheckMode ?? res.config.mode);
    } catch (e) { setErrMsg(`保存失败：${(e as Error).message}`); if (precheckMode) await loadPrecheck(precheckMode); }
    finally { setBusy(false); }
  }
  async function saveGuardrails() {
    const v = validateVideoGuardDraft(guardDraft, state?.limits);
    if (!v.ok) { setErrMsg(v.error); return; }
    await savePatch(v.patch, '视频护栏参数与提示词已保存');
  }
  async function onClearCache() {
    setCacheBusy(true); setMsg(''); setErrMsg('');
    try { const r = await api.clearVideoCache(); setState((p) => (p ? { ...p, cache: r.cache } : p)); setMsg(`视频缓存已清空（删除 ${r.cleared} 条）`); }
    catch (e) { setErrMsg(`清空缓存失败：${(e as Error).message}`); } finally { setCacheBusy(false); }
  }
  async function onPruneFiles(all: boolean) {
    if (all && !window.confirm('确定强制清空全部远端文件句柄并尝试删除远端文件吗？')) return;
    setPruneBusy(true); setMsg(''); setErrMsg('');
    try {
      const r = await api.pruneVideoFiles(all);
      setState((p) => (p ? { ...p, providerFiles: r.providerFiles } : p));
      setMsg(`${all ? '已强制清理全部远端文件' : '已清理过期远端文件'}：本地移除 ${r.pruned} 条 · 远端删除 ${r.remoteDeleted} 个${r.remoteFailed > 0 ? ` · 失败 ${r.remoteFailed} 个` : ''}`);
    } catch (e) { setErrMsg(`清理远端文件失败：${(e as Error).message}`); } finally { setPruneBusy(false); }
  }
  const mode = state?.config.mode ?? 'off';
  const vaultLocked = Boolean(state?.vaultLocked || precheck?.vaultLocked);
  const statusText = mode === 'off' ? '视频理解已关闭' : vaultLocked ? '凭据库已锁定' : state?.ready ? 'VLM 已就绪' : 'VLM 未就绪';
  const statusColor = mode !== 'off' && state?.ready ? 'var(--accent)' : vaultLocked ? 'var(--danger, #c33)' : undefined;
  return (
    <div style={{ marginTop: 24, paddingTop: 16, borderTop: '1px solid var(--line)' }}>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>视频理解（四档 · 原生直传 / 关键帧 / VLM）</span>
        <div className={styles.row2} style={{ gap: 6 }}>
          <span className={styles.chip} style={{ color: statusColor }}>{statusText}</span>
          <span className={styles.chip}>缓存 {state?.cache.entries ?? 0} · 远端 {state?.providerFiles.active ?? 0}/{state?.providerFiles.total ?? 0}</span>
          <button type="button" className={styles.chip} onClick={() => setExpanded((v) => !v)}>{expanded ? '收起' : '展开'}</button>
        </div>
      </div>
      {expanded && <VideoCardBody providers={providers} state={state} precheck={precheck} precheckBusy={precheckBusy} models={models} guardDraft={guardDraft} setGuardDraft={setGuardDraft} busy={busy} cacheBusy={cacheBusy} pruneBusy={pruneBusy} msg={msg} errMsg={errMsg} formatCost={money} onPickMode={(m) => void savePatch({ mode: m }, '视频理解模式已保存（下一轮生效）', m)} onRefreshPrecheck={(m) => void loadPrecheck(m)} onSavePatch={(p, t) => void savePatch(p, t)} onSaveGuardrails={() => void saveGuardrails()} onClearCache={() => void onClearCache()} onPruneFiles={(all) => void onPruneFiles(all)} />}
    </div>
  );
}
