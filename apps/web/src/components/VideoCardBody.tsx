// 设置页 · 视频理解子卡片正文（由 settings/VideoCard.tsx 挂载，v1.21.0 批 4A）
//
// Created by Zhili
// Executive Produced by June

import { useState } from 'react';
import type {
  VideoConfigDto,
  VideoDelivery,
  VideoFallback,
  VideoMode,
  VideoPrecheckResponse,
  VideoStatusResponse,
  VideoVlmStrategy,
} from '../lib/api.ts';
import type { Provider } from '../lib/types.ts';
import styles from './Settings.module.css';

export interface VideoGuardDraft {
  maxUploadMiB: string;
  inlineMaxMiB: string;
  inlineVideosPerTurn: string;
  windowTurns: number;
  keyframeCount: string;
  keyframeMaxKiB: string;
  maxPerTurn: string;
  timeoutSec: string;
  maxTokens: string;
  cacheLimit: string;
  prompt: string;
}

export function guardDraftFromConfig(cfg: VideoConfigDto): VideoGuardDraft {
  return {
    maxUploadMiB: String(Math.round(cfg.maxUploadBytes / (1024 * 1024))),
    inlineMaxMiB: String(Math.round(cfg.inlineMaxBytes / (1024 * 1024))),
    inlineVideosPerTurn: String(cfg.inlineVideosPerTurn),
    windowTurns: cfg.windowTurns,
    keyframeCount: String(cfg.keyframeCount),
    keyframeMaxKiB: String(Math.round(cfg.keyframeMaxBytes / 1024)),
    maxPerTurn: String(cfg.maxPerTurn),
    timeoutSec: String(Math.round(cfg.timeoutMs / 1000)),
    maxTokens: String(cfg.maxTokens),
    cacheLimit: String(cfg.cacheLimit),
    prompt: cfg.prompt ?? '',
  };
}

export function validateVideoGuardDraft(
  draft: VideoGuardDraft,
  limits?: VideoStatusResponse['limits'],
): { ok: true; patch: Partial<VideoConfigDto> } | { ok: false; error: string } {
  const minUploadMiB = Math.round((limits?.maxUploadBytesMin ?? 10 * 1024 * 1024) / (1024 * 1024));
  const maxUploadMiB = Math.round((limits?.maxUploadBytesMax ?? 500 * 1024 * 1024) / (1024 * 1024));
  const minInlineMiB = Math.round((limits?.inlineMaxBytesMin ?? 2 * 1024 * 1024) / (1024 * 1024));
  const maxInlineMiB = Math.round((limits?.inlineMaxBytesMax ?? 100 * 1024 * 1024) / (1024 * 1024));
  const minInlinePerTurn = limits?.inlineVideosPerTurnMin ?? 1;
  const maxInlinePerTurn = limits?.inlineVideosPerTurnMax ?? 20;
  const minKf = limits?.keyframeCountMin ?? 2;
  const maxKf = limits?.keyframeCountMax ?? 32;
  const minKfKiB = Math.round((limits?.keyframeMaxBytesMin ?? 64 * 1024) / 1024);
  const maxKfKiB = Math.round((limits?.keyframeMaxBytesMax ?? 2048 * 1024) / 1024);
  const minPerTurn = limits?.maxPerTurnMin ?? 1;
  const maxPerTurn = limits?.maxPerTurnMax ?? 30;
  const minTimeoutSec = Math.round((limits?.timeoutMsMin ?? 15_000) / 1000);
  const maxTimeoutSec = Math.round((limits?.timeoutMsMax ?? 600_000) / 1000);
  const minTokens = limits?.maxTokensMin ?? 128;
  const maxTokens = limits?.maxTokensMax ?? 8192;
  const minCache = limits?.cacheLimitMin ?? 10;
  const maxCache = limits?.cacheLimitMax ?? 2000;
  const allowedWindowTurns = limits?.windowTurnsAllowed ?? [0, 1, 2, 3, 4, 5];

  const uploadMiB = Number(draft.maxUploadMiB);
  const inlineMiB = Number(draft.inlineMaxMiB);
  const inlinePerTurn = Number(draft.inlineVideosPerTurn);
  const kfCount = Number(draft.keyframeCount);
  const kfKiB = Number(draft.keyframeMaxKiB);
  const perTurn = Number(draft.maxPerTurn);
  const timeoutSec = Number(draft.timeoutSec);
  const tokensNum = Number(draft.maxTokens);
  const cacheNum = Number(draft.cacheLimit);

  if (!Number.isInteger(uploadMiB) || uploadMiB < minUploadMiB || uploadMiB > maxUploadMiB)
    return { ok: false, error: `单视频上传上限须为 ${minUploadMiB}~${maxUploadMiB} MiB 之间的整数` };
  if (!Number.isInteger(inlineMiB) || inlineMiB < minInlineMiB || inlineMiB > maxInlineMiB)
    return { ok: false, error: `内联直传阈值须为 ${minInlineMiB}~${maxInlineMiB} MiB 之间的整数` };
  if (!Number.isInteger(inlinePerTurn) || inlinePerTurn < minInlinePerTurn || inlinePerTurn > maxInlinePerTurn)
    return { ok: false, error: `单轮直传/关键帧视频数须为 ${minInlinePerTurn}~${maxInlinePerTurn} 之间的整数` };
  if (!allowedWindowTurns.includes(draft.windowTurns))
    return { ok: false, error: `轮次窗口只能是 ${allowedWindowTurns.join(' / ')}` };
  if (!Number.isInteger(kfCount) || kfCount < minKf || kfCount > maxKf)
    return { ok: false, error: `抽帧数须为 ${minKf}~${maxKf} 之间的整数` };
  if (!Number.isInteger(kfKiB) || kfKiB < minKfKiB || kfKiB > maxKfKiB)
    return { ok: false, error: `单帧体积上限须为 ${minKfKiB}~${maxKfKiB} KiB 之间的整数` };
  if (!Number.isInteger(perTurn) || perTurn < minPerTurn || perTurn > maxPerTurn)
    return { ok: false, error: `单轮后台 VLM 分析上限须为 ${minPerTurn}~${maxPerTurn} 之间的整数` };
  if (!Number.isInteger(timeoutSec) || timeoutSec < minTimeoutSec || timeoutSec > maxTimeoutSec)
    return { ok: false, error: `VLM 超时须为 ${minTimeoutSec}~${maxTimeoutSec} 秒之间的整数` };
  if (!Number.isInteger(tokensNum) || tokensNum < minTokens || tokensNum > maxTokens)
    return { ok: false, error: `最大输出 token 须为 ${minTokens}~${maxTokens} 之间的整数` };
  if (!Number.isInteger(cacheNum) || cacheNum < minCache || cacheNum > maxCache)
    return { ok: false, error: `缓存条数上限须为 ${minCache}~${maxCache} 之间的整数` };

  return {
    ok: true,
    patch: {
      maxUploadBytes: uploadMiB * 1024 * 1024,
      inlineMaxBytes: inlineMiB * 1024 * 1024,
      inlineVideosPerTurn: inlinePerTurn,
      windowTurns: draft.windowTurns,
      keyframeCount: kfCount,
      keyframeMaxBytes: kfKiB * 1024,
      maxPerTurn: perTurn,
      timeoutMs: timeoutSec * 1000,
      maxTokens: tokensNum,
      cacheLimit: cacheNum,
      prompt: draft.prompt,
    },
  };
}

const MODES: { value: VideoMode; label: string; hint: string }[] = [
  { value: 'off', label: '关闭', hint: '不跑后台 VLM、也不向模型发送视频/关键帧，仅保留播放器与占位提示' },
  { value: 'vlm', label: 'VLM 描述', hint: '发视频后由后台 VLM 异步生成中文转述写回消息，供所有 agent 阅读' },
  { value: 'self', label: 'agent 自己看', hint: '支持原生视频的模型直传原视频，其余视觉模型走预抽关键帧，均不支持则回退 VLM' },
  { value: 'both', label: '两者共用', hint: '后台 VLM 转述 + agent 自看（原生或关键帧）同时生效；冲突以画面为准' },
];

const STRATEGIES: { value: VideoVlmStrategy; label: string }[] = [
  { value: 'auto', label: '自动（原生优先，否则关键帧）' },
  { value: 'native', label: '仅原生视频（Gemini 等）' },
  { value: 'frames', label: '仅关键帧（兼容任意视觉模型）' },
];

const MODE_LABEL: Record<VideoMode, string> = { off: '关闭', vlm: 'VLM 描述', self: '自看', both: '两者共用' };
const DELIVERY_LABEL: Record<VideoDelivery, string> = { native: '原生直传', keyframes: '关键帧', none: '无直传' };
const FALLBACK_LABEL: Record<VideoFallback, string> = {
  native_to_keyframes: '无原生视频→退关键帧',
  no_video_vlm: '不支持视频/视觉→退 VLM',
  no_video_off: '不支持且 VLM 未就绪→关闭',
  vlm_unavailable: 'VLM 未就绪',
  vlm_failed: 'VLM 调用失败',
};

export interface VideoCardBodyProps {
  providers: Provider[];
  state: VideoStatusResponse | null;
  precheck: VideoPrecheckResponse | null;
  precheckBusy: boolean;
  models: string[];
  guardDraft: VideoGuardDraft;
  setGuardDraft: React.Dispatch<React.SetStateAction<VideoGuardDraft>>;
  busy: boolean;
  cacheBusy: boolean;
  pruneBusy: boolean;
  msg: string;
  errMsg: string;
  formatCost: (n: number) => string;
  onPickMode: (m: VideoMode) => void;
  onRefreshPrecheck: (m: VideoMode) => void;
  onSavePatch: (patch: Partial<VideoConfigDto>, okText?: string) => void;
  onSaveGuardrails: () => void;
  onClearCache: () => void;
  onPruneFiles: (all: boolean) => void;
}

export function VideoCardBody({
  providers,
  state,
  precheck,
  precheckBusy,
  models,
  guardDraft,
  setGuardDraft,
  busy,
  cacheBusy,
  pruneBusy,
  msg,
  errMsg,
  formatCost,
  onPickMode,
  onRefreshPrecheck,
  onSavePatch,
  onSaveGuardrails,
  onClearCache,
  onPruneFiles,
}: VideoCardBodyProps) {
  const [customModelMode, setCustomModelMode] = useState(false);
  const [customModelDraft, setCustomModelDraft] = useState('');
  const [showDefaultPrompt, setShowDefaultPrompt] = useState(false);

  const cfg = state?.config;
  const limits = state?.limits;
  const mode: VideoMode = cfg?.mode ?? 'off';
  const vaultLocked = Boolean(state?.vaultLocked || precheck?.vaultLocked);

  return (
    <div>
      <p className={styles.note}>
        <b>全局四档</b>，控制聊天中 MP4 / MOV / WebM 视频附件的处理方式。开启 <code>self</code> / <code>both</code> 时，
        勾选了 <code>supports_video</code> 且适配器支持原生视频的模型将直接读取视频（≤内联阈值走内联，超出走 Gemini Files API），
        其余支持看图的模型自动回退预抽关键帧。
      </p>

      {vaultLocked && (
        <p className={styles.warn}>
          🔒 凭据库已锁定，非 Mock 供应商暂不可调用视频 VLM 或上传远端文件，请先解锁凭据库。
        </p>
      )}

      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        {MODES.map((m) => (
          <label key={m.value} className={styles.keyMask} title={m.hint}>
            <input type="radio" name="video-mode" checked={mode === m.value} disabled={busy} onChange={() => onPickMode(m.value)} /> {m.label}
          </label>
        ))}
      </div>
      <p className={styles.note}>{MODES.find((m) => m.value === mode)?.hint}</p>

      <div className={styles.sectionHead} style={{ marginTop: 12 }}>
        <span className={styles.sectionTitle}>
          切档预检明细（当前模式：{MODE_LABEL[precheck?.mode ?? mode]} · VLM {precheck?.vlmReady ? '已就绪' : '未就绪'}）
        </span>
        <button type="button" className={styles.chip} disabled={precheckBusy} onClick={() => onRefreshPrecheck(mode)}>
          {precheckBusy ? '预检中…' : '刷新预检'}
        </button>
      </div>
      {precheck && precheck.agents.length > 0 ? (
        <div style={{ overflowX: 'auto', marginBottom: 12 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--line)', textAlign: 'left', color: 'var(--text-sub)' }}>
                <th style={{ padding: '6px 8px' }}>Agent</th>
                <th style={{ padding: '6px 8px' }}>主档模型</th>
                <th style={{ padding: '6px 8px' }}>模型原生视频</th>
                <th style={{ padding: '6px 8px' }}>适配器视频</th>
                <th style={{ padding: '6px 8px' }}>生效档</th>
                <th style={{ padding: '6px 8px' }}>递送方式</th>
                <th style={{ padding: '6px 8px' }}>回退状态</th>
              </tr>
            </thead>
            <tbody>
              {precheck.agents.map((a) => (
                <tr key={a.id} style={{ borderBottom: '1px solid var(--line)' }}>
                  <td style={{ padding: '6px 8px', fontWeight: 500 }}>{a.name}</td>
                  <td style={{ padding: '6px 8px' }}><code>{a.model_id ?? '（未配置）'}</code></td>
                  <td style={{ padding: '6px 8px', color: a.modelSupportsVideo ? 'var(--accent)' : 'var(--text-sub)' }}>
                    {a.modelSupportsVideo ? '支持' : '未勾'}
                  </td>
                  <td style={{ padding: '6px 8px', color: a.adapterSupportsVideo ? 'var(--accent)' : 'var(--text-sub)' }}>
                    {a.adapterSupportsVideo ? '支持' : '不支持'}
                  </td>
                  <td style={{ padding: '6px 8px' }}><span className={styles.chip}>{MODE_LABEL[a.effective]}</span></td>
                  <td style={{ padding: '6px 8px' }}>{DELIVERY_LABEL[a.delivery]}</td>
                  <td style={{ padding: '6px 8px', color: a.fallback ? 'var(--danger, #c33)' : 'var(--accent)' }}>
                    {a.fallback ? FALLBACK_LABEL[a.fallback] : '正常'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className={styles.note}>{precheckBusy ? '正在拉取预检结果…' : '当前暂无托管 Agent，或尚未获取到预检结果。'}</p>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>后台 VLM 模型与策略</div>
      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8 }}>
        <select
          className={styles.input}
          value={cfg?.provider_id ?? ''}
          disabled={busy}
          onChange={(e) => {
            setCustomModelMode(false);
            onSavePatch({ provider_id: e.target.value || null, model_id: null }, 'VLM 供应商已更新');
          }}
        >
          <option value="">（选择 VLM 供应商）</option>
          {providers.map((p) => <option key={p.id} value={p.id}>{p.label}（{p.kind}）</option>)}
        </select>
        <select
          className={styles.input}
          value={customModelMode ? '__custom__' : (cfg?.model_id ?? '')}
          disabled={busy || !cfg?.provider_id}
          onChange={(e) => {
            const v = e.target.value;
            if (v === '__custom__') {
              setCustomModelMode(true);
              setCustomModelDraft(cfg?.model_id ?? '');
            } else {
              setCustomModelMode(false);
              onSavePatch({ model_id: v || null }, 'VLM 模型已更新');
            }
          }}
        >
          <option value="">（选择 VLM 模型）</option>
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
          {cfg?.model_id && !models.includes(cfg.model_id) && !customModelMode && (
            <option value={cfg.model_id}>{cfg.model_id}（手填）</option>
          )}
          <option value="__custom__">自定义模型 ID…</option>
        </select>
        <select
          className={styles.input}
          value={cfg?.vlmStrategy ?? 'auto'}
          disabled={busy}
          onChange={(e) => onSavePatch({ vlmStrategy: e.target.value as VideoVlmStrategy }, 'VLM 策略已更新')}
        >
          {STRATEGIES.map((s) => <option key={s.value} value={s.value}>策略：{s.label}</option>)}
        </select>
      </div>
      {customModelMode && (
        <div className={styles.row2} style={{ gap: 6, marginTop: 6 }}>
          <input className={styles.input} style={{ flex: 1, minWidth: 200 }} value={customModelDraft} placeholder="输入模型 ID，如 gemini-2.5-flash" onChange={(e) => setCustomModelDraft(e.target.value)} />
          <button type="button" className={styles.smallButton} disabled={busy || !customModelDraft.trim()} onClick={() => { setCustomModelMode(false); onSavePatch({ model_id: customModelDraft.trim() }, 'VLM 模型已更新'); }}>确定</button>
          <button type="button" className={styles.smallButton} disabled={busy} onClick={() => setCustomModelMode(false)}>取消</button>
        </div>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>护栏参数与提示词</div>
      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 10 }}>
        <label className={styles.keyMask}>
          上传上限 <input type="number" className={styles.input} style={{ width: 68 }} min={Math.round((limits?.maxUploadBytesMin ?? 10 * 1024 * 1024) / (1024 * 1024))} max={Math.round((limits?.maxUploadBytesMax ?? 500 * 1024 * 1024) / (1024 * 1024))} value={guardDraft.maxUploadMiB} onChange={(e) => setGuardDraft((d) => ({ ...d, maxUploadMiB: e.target.value }))} /> MiB
        </label>
        <label className={styles.keyMask}>
          内联阈值 <input type="number" className={styles.input} style={{ width: 64 }} min={Math.round((limits?.inlineMaxBytesMin ?? 2 * 1024 * 1024) / (1024 * 1024))} max={Math.round((limits?.inlineMaxBytesMax ?? 100 * 1024 * 1024) / (1024 * 1024))} value={guardDraft.inlineMaxMiB} onChange={(e) => setGuardDraft((d) => ({ ...d, inlineMaxMiB: e.target.value }))} /> MiB
        </label>
        <label className={styles.keyMask}>
          单轮直传上限 <input type="number" className={styles.input} style={{ width: 58 }} min={limits?.inlineVideosPerTurnMin ?? 1} max={limits?.inlineVideosPerTurnMax ?? 20} value={guardDraft.inlineVideosPerTurn} onChange={(e) => setGuardDraft((d) => ({ ...d, inlineVideosPerTurn: e.target.value }))} /> 段
        </label>
        <label className={styles.keyMask}>
          视频活几轮{' '}
          <select className={styles.input} style={{ width: 145 }} value={guardDraft.windowTurns} onChange={(e) => setGuardDraft((d) => ({ ...d, windowTurns: Number(e.target.value) }))}>
            <option value={0}>仅当前轮 (0)</option>
            <option value={1}>当前 + 上一轮 (1)</option>
            <option value={2}>当前 + 前 2 轮 (2)</option>
            <option value={3}>当前 + 前 3 轮 (3)</option>
            <option value={4}>当前 + 前 4 轮 (4)</option>
            <option value={5}>当前 + 前 5 轮 (5)</option>
          </select>
        </label>
        <label className={styles.keyMask}>
          抽帧数 <input type="number" className={styles.input} style={{ width: 58 }} min={limits?.keyframeCountMin ?? 2} max={limits?.keyframeCountMax ?? 32} value={guardDraft.keyframeCount} onChange={(e) => setGuardDraft((d) => ({ ...d, keyframeCount: e.target.value }))} /> 帧
        </label>
        <label className={styles.keyMask}>
          单帧上限 <input type="number" className={styles.input} style={{ width: 68 }} min={Math.round((limits?.keyframeMaxBytesMin ?? 64 * 1024) / 1024)} max={Math.round((limits?.keyframeMaxBytesMax ?? 2048 * 1024) / 1024)} value={guardDraft.keyframeMaxKiB} onChange={(e) => setGuardDraft((d) => ({ ...d, keyframeMaxKiB: e.target.value }))} /> KiB
        </label>
        <label className={styles.keyMask}>
          单轮 VLM 上限 <input type="number" className={styles.input} style={{ width: 58 }} min={limits?.maxPerTurnMin ?? 1} max={limits?.maxPerTurnMax ?? 30} value={guardDraft.maxPerTurn} onChange={(e) => setGuardDraft((d) => ({ ...d, maxPerTurn: e.target.value }))} /> 段
        </label>
        <label className={styles.keyMask}>
          超时 <input type="number" className={styles.input} style={{ width: 68 }} min={Math.round((limits?.timeoutMsMin ?? 15_000) / 1000)} max={Math.round((limits?.timeoutMsMax ?? 600_000) / 1000)} value={guardDraft.timeoutSec} onChange={(e) => setGuardDraft((d) => ({ ...d, timeoutSec: e.target.value }))} /> 秒
        </label>
        <label className={styles.keyMask}>
          最大输出 <input type="number" className={styles.input} style={{ width: 74 }} min={limits?.maxTokensMin ?? 128} max={limits?.maxTokensMax ?? 8192} value={guardDraft.maxTokens} onChange={(e) => setGuardDraft((d) => ({ ...d, maxTokens: e.target.value }))} /> tokens
        </label>
        <label className={styles.keyMask}>
          缓存上限 <input type="number" className={styles.input} style={{ width: 74 }} min={limits?.cacheLimitMin ?? 10} max={limits?.cacheLimitMax ?? 2000} value={guardDraft.cacheLimit} onChange={(e) => setGuardDraft((d) => ({ ...d, cacheLimit: e.target.value }))} /> 条
        </label>
      </div>

      <div style={{ marginTop: 10 }}>
        <div className={styles.row2} style={{ justifyContent: 'space-between', marginBottom: 4 }}>
          <span className={styles.hint} style={{ margin: 0 }}>自定义 VLM 提示词（留空则使用默认提示词）</span>
          {state?.defaultPrompt && (
            <button type="button" className={styles.chip} onClick={() => setShowDefaultPrompt((v) => !v)}>
              {showDefaultPrompt ? '隐藏默认提示词' : '查看默认提示词'}
            </button>
          )}
        </div>
        {showDefaultPrompt && state?.defaultPrompt && (
          <pre style={{ margin: '4px 0 8px', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--bg-soft, transparent)', fontSize: 12, whiteSpace: 'pre-wrap' }}>
            {state.defaultPrompt}
          </pre>
        )}
        <textarea className={styles.textarea} rows={4} value={guardDraft.prompt} placeholder={state?.defaultPrompt ?? ''} onChange={(e) => setGuardDraft((d) => ({ ...d, prompt: e.target.value }))} />
        <div className={styles.row2} style={{ marginTop: 8, gap: 8 }}>
          <button type="button" className={styles.primaryButton} disabled={busy} onClick={onSaveGuardrails}>
            {busy ? '保存中…' : '保存护栏与提示词'}
          </button>
          {guardDraft.prompt && (
            <button type="button" className={styles.chip} disabled={busy} onClick={() => setGuardDraft((d) => ({ ...d, prompt: '' }))}>
              恢复默认提示词
            </button>
          )}
        </div>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>缓存与远端文件</div>
      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <span className={styles.keyMask}>
          视频转述缓存：已缓存 {state?.cache.entries ?? 0} 条 · 命中 {state?.cache.hits ?? 0} 次 · 累计 {formatCost(state?.cache.cost ?? 0)}
        </span>
        <button type="button" className={styles.smallButton} disabled={cacheBusy} onClick={onClearCache}>
          {cacheBusy ? '清空中…' : '清空缓存'}
        </button>
      </div>
      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className={styles.keyMask}>
          远端 Files API 句柄：共 {state?.providerFiles.total ?? 0} 个 · 活跃 {state?.providerFiles.active ?? 0} · 已过期 {state?.providerFiles.expired ?? 0}
        </span>
        <button type="button" className={styles.smallButton} disabled={pruneBusy} onClick={() => onPruneFiles(false)}>
          {pruneBusy ? '清理中…' : '清理过期远端文件'}
        </button>
        <button type="button" className={`${styles.smallButton} ${styles.dangerGhost}`} disabled={pruneBusy} onClick={() => onPruneFiles(true)}>
          强制清空全部远端文件
        </button>
      </div>

      {errMsg && <p className={styles.saveMsg} style={{ color: 'var(--danger, #c33)' }}>{errMsg}</p>}
      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}
