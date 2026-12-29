//
// Created by Zhili
// Executive Produced by June
//
// by 知鱼 · v1.14.1 从 AgentsTab.tsx 拆出（高档主档与省电档双栏配置卡）

import type { Dispatch, SetStateAction } from 'react';
import { isKnownVideoModel } from '../../../lib/api.ts';
import type { Provider } from '../../../lib/types.ts';
import styles from '../../Settings.module.css';
import { isReasoningPreset } from '../shared.tsx';
import type { AgentDraft } from '../shared.tsx';
import { applyUtilityTierSelection, type UtilityTierState } from './agent-form-helpers.ts';

export interface AgentModelTierCardsProps {
  draft: AgentDraft;
  setDraft: Dispatch<SetStateAction<AgentDraft | null>>;
  providers: Provider[];
  modelOptions: string[];
  modelsBusy: boolean;
  modelHint: string;
  modelChoice: string;
  modelCustom: boolean;
  setModelCustom: (v: boolean) => void;
  onRefreshModels: () => void | Promise<void>;
  reasoningCustom: boolean;
  setReasoningCustom: (v: boolean) => void;
  visionCap: 'unknown' | 'yes' | 'no'; visionBusy: boolean; visionMsg: string;
  onSaveVisionCap: (value: 'unknown' | 'yes' | 'no') => void | Promise<void>;
  videoCap: boolean; videoBusy: boolean; videoMsg: string;
  onSaveVideoCap: (value: boolean) => void | Promise<void>;
  altModel: string; altModelCustom: boolean; setAltModelCustom: (v: boolean) => void;
  altModelDraft: string; setAltModelDraft: (v: string) => void; altIsCustom: boolean;
  altReasoning: string; setAltReasoning: (v: string) => void;
  altReasoningCustom: boolean; setAltReasoningCustom: (v: boolean) => void;
  altMsg: string; altBusy: boolean;
  onSaveAltModel: (value: string, reasoning?: string, isCustom?: boolean) => void | Promise<void>;
  onSyncUtilityTier: (next: UtilityTierState) => void;
  altVisionCap: 'unknown' | 'yes' | 'no'; altVisionBusy: boolean; altVisionMsg: string;
  onSaveAltVisionCap: (value: 'unknown' | 'yes' | 'no') => void | Promise<void>;
  altVideoCap: boolean; altVideoBusy: boolean; altVideoMsg: string;
  onSaveAltVideoCap: (value: boolean) => void | Promise<void>;
}

export function AgentModelTierCards({
  draft, setDraft, providers, modelOptions, modelsBusy, modelHint, modelChoice, modelCustom, setModelCustom,
  onRefreshModels, reasoningCustom, setReasoningCustom, visionCap, visionBusy, visionMsg, onSaveVisionCap,
  videoCap, videoBusy, videoMsg, onSaveVideoCap, altModel, altModelCustom, setAltModelCustom, altModelDraft,
  setAltModelDraft, altIsCustom, altReasoning, setAltReasoning, altReasoningCustom, setAltReasoningCustom,
  altMsg, altBusy, onSaveAltModel, onSyncUtilityTier, altVisionCap, altVisionBusy, altVisionMsg,
  onSaveAltVisionCap, altVideoCap, altVideoBusy, altVideoMsg, onSaveAltVideoCap,
}: AgentModelTierCardsProps) {
  const providerKind = providers.find((p) => p.id === draft.provider_id)?.kind ?? '';
  const primaryKnownVideo = isKnownVideoModel(providerKind, draft.model_id);
  const altKnownVideo = isKnownVideoModel(providerKind, altModel);
  const currentUtilityState: UtilityTierState = {
    utility_provider_id: draft.provider_id || null,
    utility_model_id: altModel || null,
    utility_reasoning: altReasoning || null,
    custom: altIsCustom,
  };

  return (
    <div className={styles.modelGrid}>
      <div className={styles.modelCard}>
        <div className={styles.modelCardTitle}>高档（主档）</div>
        <div className={styles.row2}>
          <label className={styles.field}>
            <span className={styles.label}>供应商</span>
            <select
              className={styles.input}
              value={draft.provider_id}
              onChange={(e) => {
                const nextPid = e.target.value;
                setDraft({ ...draft, provider_id: nextPid });
                if (!draft.id) {
                  onSyncUtilityTier(applyUtilityTierSelection(currentUtilityState, { utility_provider_id: nextPid }));
                }
              }}
            >
              <option value="">（未选）</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>
              模型 ID{' '}
              <span className={styles.hint}>
                {modelHint || '点「刷新」从供应商拉一次，之后走缓存'}
              </span>
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                className={styles.input}
                style={{ flex: 1, minWidth: 0 }}
                value={modelChoice}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === '__custom__') {
                    setModelCustom(true);
                  } else {
                    setModelCustom(false);
                    setDraft((d) => (d ? { ...d, model_id: v } : d));
                  }
                }}
              >
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                {!modelOptions.includes(draft.model_id) && !modelCustom && draft.model_id !== '' && (
                  <option value={draft.model_id}>{draft.model_id}（当前值）</option>
                )}
                <option value="__custom__">自定义…</option>
              </select>
              <button
                className={styles.smallButton}
                onClick={() => void onRefreshModels()}
                disabled={!draft.provider_id || modelsBusy}
                title={draft.provider_id ? '从供应商重新拉一次模型列表' : '先选供应商'}
              >
                {modelsBusy ? '…' : '刷新'}
              </button>
            </div>
            {modelCustom && (
              <input
                className={styles.input}
                style={{ marginTop: 6 }}
                value={draft.model_id}
                placeholder="deepseek-chat / qwen-plus / deepseek-r1:7b"
                onChange={(e) => setDraft({ ...draft, model_id: e.target.value })}
                autoFocus
              />
            )}
          </label>
        </div>

        <label className={styles.field}>
          <span className={styles.label}>
            思考等级 <span className={styles.hint}>（不设置 = 跟模型默认；也可以自定义一个值，原样进 reasoning_effort）</span>
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <select
              className={styles.input}
              style={{ flex: 1, minWidth: 0 }}
              value={reasoningCustom ? '__custom__' : draft.reasoning}
              onChange={(e) => {
                const v = e.target.value;
                if (v === '__custom__') {
                  setReasoningCustom(true);
                  if (isReasoningPreset(draft.reasoning)) setDraft({ ...draft, reasoning: '' });
                } else {
                  setReasoningCustom(false);
                  setDraft({ ...draft, reasoning: v });
                }
              }}
            >
              <option value="">不设置（跟模型默认）</option>
              <option value="off">关（off）</option>
              <option value="low">低（low）</option>
              <option value="medium">中（medium）</option>
              <option value="high">高（high）</option>
              <option value="__custom__">自定义…</option>
            </select>
            {reasoningCustom && (
              <input
                className={styles.input}
                style={{ width: 160 }}
                value={draft.reasoning}
                maxLength={40}
                placeholder="如 minimal / xhigh"
                onChange={(e) => setDraft({ ...draft, reasoning: e.target.value })}
                autoFocus
              />
            )}
          </div>
        </label>

        <div className={styles.field}>
          <span className={styles.label}>
            视觉（能不能直接看图） <span className={styles.hint}>识图选「agent 自己看 / 两者共用」时靠这个判断</span>
          </span>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className={styles.input}
              style={{ flex: 1, minWidth: 160 }}
              value={visionCap}
              disabled={!draft.provider_id || !draft.model_id || visionBusy}
              onChange={(e) => void onSaveVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}
            >
              <option value="unknown">未知（按不支持处理）</option>
              <option value="yes">支持看图</option>
              <option value="no">不支持</option>
            </select>
            {visionBusy && <span className={styles.hint}>…</span>}
            {visionMsg && <span className={styles.hint}>{visionMsg}</span>}
          </div>
          <span className={styles.hint}>
            {draft.provider_id && draft.model_id ? `当前模型：${draft.model_id}（勾「支持」后本群切 self 才会带原图）` : '先选供应商和模型，才能设视觉能力'}
          </span>
        </div>

        <div className={styles.field}>
          <span className={styles.label}>
            原生视频（能不能直传原视频） <span className={styles.hint}>视频理解选「agent 自己看 / 两者共用」时靠这个判断</span>
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <label className={styles.checkboxRow}>
              <input type="checkbox" checked={videoCap} disabled={!draft.provider_id || !draft.model_id || videoBusy} onChange={(e) => void onSaveVideoCap(e.target.checked)} />
              支持原生视频直传（supports_video）
            </label>
            {primaryKnownVideo && <span className={styles.chip} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}>已知支持原生视频</span>}
            {videoBusy && <span className={styles.hint}>…</span>}
            {videoMsg && <span className={styles.hint}>{videoMsg}</span>}
          </div>
        </div>
      </div>

      <div className={styles.modelCard}>
        <div className={styles.modelCardTitle}>
          省电档 <span className={styles.hint}>（房间切「省电」时用它；留空 = 仍走主档）</span>
        </div>

        <div className={styles.field}>
          <span className={styles.label}>
            省电模型 <span className={styles.hint}>（留空 = 不配；本群切省电档时它仍走主档）</span>
          </span>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <select
              className={styles.input}
              style={{ flex: 1, minWidth: 0 }}
              value={altModelCustom ? '__custom__' : altModel}
              disabled={!draft.provider_id || altBusy}
              onChange={(e) => {
                const v = e.target.value;
                if (v === '__custom__') {
                  setAltModelCustom(true);
                  setAltModelDraft(altModel);
                } else {
                  setAltModelCustom(false);
                  const next = applyUtilityTierSelection(currentUtilityState, {
                    utility_provider_id: draft.provider_id || null,
                    utility_model_id: v,
                    utility_reasoning: v ? altReasoning || null : null,
                    custom: false,
                  });
                  void onSaveAltModel(next.utility_model_id ?? '', next.utility_reasoning ?? '', next.custom);
                }
              }}
            >
              <option value="">（不配省电档）</option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              {altModel && !modelOptions.includes(altModel) && !altModelCustom && (
                <option value={altModel}>{altModel}（当前值）</option>
              )}
              <option value="__custom__">自定义…</option>
            </select>
            {altBusy && <span className={styles.hint}>…</span>}
          </div>
          {altModelCustom && (
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
              <input
                className={styles.input}
                style={{ flex: 1, minWidth: 0 }}
                value={altModelDraft}
                placeholder="输入省电模型 ID，如 gemini-3.8-flash / deepseek-chat"
                disabled={!draft.provider_id || altBusy}
                onChange={(e) => setAltModelDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && altModelDraft.trim()) {
                    const next = applyUtilityTierSelection(currentUtilityState, {
                      utility_provider_id: draft.provider_id || null,
                      utility_model_id: altModelDraft,
                      utility_reasoning: altReasoning || null,
                      custom: true,
                    });
                    void onSaveAltModel(next.utility_model_id ?? '', next.utility_reasoning ?? '', next.custom);
                  }
                }}
                autoFocus
              />
              <button
                type="button"
                className={styles.smallButton}
                disabled={!draft.provider_id || !altModelDraft.trim() || altBusy}
                onClick={() => {
                  const next = applyUtilityTierSelection(currentUtilityState, {
                    utility_provider_id: draft.provider_id || null,
                    utility_model_id: altModelDraft,
                    utility_reasoning: altReasoning || null,
                    custom: true,
                  });
                  void onSaveAltModel(next.utility_model_id ?? '', next.utility_reasoning ?? '', next.custom);
                }}
              >
                {draft.id ? '保存' : '暂存'}
              </button>
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
            <span className={styles.hint} style={{ width: 64, flex: 'none' }}>
              省电档思考
            </span>
            <select
              className={styles.input}
              style={{ flex: 1, minWidth: 0 }}
              value={altReasoningCustom ? '__custom__' : altReasoning}
              disabled={!draft.provider_id || !(altModelCustom ? altModelDraft.trim() : altModel) || altBusy}
              onChange={(e) => {
                const v = e.target.value;
                if (v === '__custom__') {
                  setAltReasoningCustom(true);
                  if (isReasoningPreset(altReasoning)) setAltReasoning('');
                } else {
                  setAltReasoningCustom(false);
                  setAltReasoning(v);
                  const curAlt = (altModelCustom ? altModelDraft : altModel).trim();
                  if (draft.id && curAlt) void onSaveAltModel(curAlt, v);
                }
              }}
            >
              <option value="">跟 agent 设置</option>
              <option value="off">关（off）</option>
              <option value="low">低（low）</option>
              <option value="medium">中（medium）</option>
              <option value="high">高（high）</option>
              <option value="__custom__">自定义…</option>
            </select>
            {altReasoningCustom && (
              <input
                className={styles.input}
                style={{ width: 140 }}
                value={altReasoning}
                maxLength={40}
                placeholder="如 minimal / xhigh"
                disabled={!draft.provider_id || !(altModelCustom ? altModelDraft.trim() : altModel) || altBusy}
                onChange={(e) => setAltReasoning(e.target.value)}
                onBlur={() => {
                  const curAlt = (altModelCustom ? altModelDraft : altModel).trim();
                  if (draft.id && curAlt) void onSaveAltModel(curAlt, altReasoning);
                }}
                onKeyDown={(e) => {
                  const curAlt = (altModelCustom ? altModelDraft : altModel).trim();
                  if (e.key === 'Enter' && draft.id && curAlt) void onSaveAltModel(curAlt, altReasoning);
                }}
              />
            )}
          </div>
          {altMsg && <span className={styles.hint}>{altMsg}</span>}
          <span className={styles.hint}>必须同一供应商；窗口比主档小、不支持工具的会提示。</span>
        </div>

        {altModel && altModel === draft.model_id && (
          <p className={styles.note}>
            省电档和主档是同一个模型 —— 视觉与原生视频能力共用上面主档设置，不用单独配。这样配的意义是<b>只降思考强度</b>（同模型 high → low，输出 token 变少）。
          </p>
        )}
        {altModel && altModel !== draft.model_id && (
          <>
            <div className={styles.field}>
              <span className={styles.label}>省电档视觉 <span className={styles.hint}>切到省电档 + 识图选「自己看/共用」时靠它判断</span></span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <select className={styles.input} style={{ flex: 1, minWidth: 160 }} value={altVisionCap} disabled={!draft.provider_id || altVisionBusy} onChange={(e) => void onSaveAltVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}>
                  <option value="unknown">未知（按不支持处理）</option>
                  <option value="yes">支持看图</option>
                  <option value="no">不支持</option>
                </select>
                {altVisionBusy && <span className={styles.hint}>…</span>}
                {altVisionMsg && <span className={styles.hint}>{altVisionMsg}</span>}
              </div>
              <span className={styles.hint}>{`当前省电模型：${altModel}（不勾 = 切省电档时识图会退成 vlm 描述，气泡上会写「配置是自看」）`}</span>
            </div>
            <div className={styles.field}>
              <span className={styles.label}>省电档原生视频 <span className={styles.hint}>切到省电档 + 视频选「自己看/共用」时靠它判断</span></span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <label className={styles.checkboxRow}>
                  <input type="checkbox" checked={altVideoCap} disabled={!draft.provider_id || altVideoBusy} onChange={(e) => void onSaveAltVideoCap(e.target.checked)} />
                  支持原生视频直传（supports_video）
                </label>
                {altKnownVideo && <span className={styles.chip} style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}>已知支持原生视频</span>}
                {altVideoBusy && <span className={styles.hint}>…</span>}
                {altVideoMsg && <span className={styles.hint}>{altVideoMsg}</span>}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
