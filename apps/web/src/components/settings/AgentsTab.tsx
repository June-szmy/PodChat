//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「Agent」页（档案列表 + 编辑）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。
// ★ 2026-12-20 v1.14.1（by 知鱼）：拆出 agents/AgentProfileForm.tsx、AgentModelTierCards.tsx 与 agent-form-helpers.ts。

import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { canSaveAgentProfile } from '../../lib/corelimits.ts';
import styles from '../Settings.module.css';
import { CollapsibleSection } from '../CollapsibleSection.tsx';
import { refreshStore, isReasoningPreset, toAgentDraft } from './shared.tsx';
import type { AgentDraft } from './shared.tsx';
import { UtilityModelCard } from './UtilityModelCard.tsx';
import { CoreLimitsCard, GlobalLimitsCard, ToolBudgetCard } from './LimitsCards.tsx';
import { AutoSummaryCard, ReflectCard } from './MemoryCards.tsx';
import { buildAgentSavePayload, type UtilityTierState } from './agents/agent-form-helpers.ts';
import { AgentProfileForm } from './agents/AgentProfileForm.tsx';
import { AgentModelTierCards } from './agents/AgentModelTierCards.tsx';

export function AgentsTab() {
  const agents = useStore((s) => s.agents);
  const providers = useStore((s) => s.providers);
  const coreLimits = useStore((s) => s.coreLimits);
  const [sel, setSel] = useState<string | null>(agents[0]?.id ?? null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [draft, setDraft] = useState<AgentDraft | null>(null);
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  // ★ v0.11：头像自定义上传（api.uploadAvatar 一直在，只是没接按钮）
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [avatarMsg, setAvatarMsg] = useState('');
  /** 选好图还没裁剪 */
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const agentAvatarRef = useRef<HTMLInputElement>(null);

  // ★ v0.11.2：模型下拉（服务端缓存过的列表）+「自定义…」回到手输
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelHint, setModelHint] = useState('');
  /** 用户是不是在「自定义」模式（true 时下面多一个手输框） */
  const [modelCustom, setModelCustom] = useState(false);

  /**
   * ★ v0.19 省电档：每个 agent 一个（存 settings.llm.alt_models）。
   *   和主档分开放：主档跟着 agent 的 PUT 走，省电档单独即时保存（它不属于 agent 行）。
   */
  const [altModel, setAltModel] = useState('');
  const [altModelCustom, setAltModelCustom] = useState(false);
  const [altModelDraft, setAltModelDraft] = useState('');
  const [altIsCustom, setAltIsCustom] = useState(false);
  const [altReasoning, setAltReasoning] = useState('');
  /** 省电档思考值是不是自定义（不在预设里） */
  const [altReasoningCustom, setAltReasoningCustom] = useState(false);
  const [altMsg, setAltMsg] = useState('');
  const [altBusy, setAltBusy] = useState(false);
  /**
   * ★ v0.21：主档模型的视觉能力（三态，存 models.supports_vision）。
   *   识图 self/both 档要靠它；不勾 = unknown = 按「看不了」处理（退 vlm 描述）。
   */
  const [visionCap, setVisionCap] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [visionBusy, setVisionBusy] = useState(false);
  const [visionMsg, setVisionMsg] = useState('');
  const [videoCap, setVideoCap] = useState(false);
  const [videoBusy, setVideoBusy] = useState(false);
  const [videoMsg, setVideoMsg] = useState('');
  /**
   * ★★ v0.21.6：**省电档模型的视觉能力**（和主档分开，各存各的 `models` 行）。
   *
   *   起因（2026-11-24 六月实测）：「切了省电档也看不了图，是不是前端没相应设置项？」
   *   —— 是。上面那个视觉下拉框绑的是 `draft.model_id`（主档），
   *   省电档只有「模型 + 思考等级」两个下拉，**永远没有办法把省电模型的
   *   `supports_vision` 标成 1**。于是 `resolveVisionMode` 拿到 `unknown`，
   *   按「看不了」处理、静默退到 vlm 描述：看着像「省电档不支持识图」，
   *   其实是**没有人告诉系统它能看**。
   *
   *   ★ 这一族问题的形状都一样：字段在、判定在、就差一根线
   *     （v0.19 的 `no_tools`、v0.21.1 的「改价清能力」、v0.15 的 `retriable` 全是它）。
   */
  const [altVisionCap, setAltVisionCap] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [altVisionBusy, setAltVisionBusy] = useState(false);
  const [altVisionMsg, setAltVisionMsg] = useState('');
  const [altVideoCap, setAltVideoCap] = useState(false);
  const [altVideoBusy, setAltVideoBusy] = useState(false);
  const [altVideoMsg, setAltVideoMsg] = useState('');
  /** 主档思考值是不是自定义（选择「自定义…」或存着的值不在预设里） */
  const [reasoningCustom, setReasoningCustom] = useState(false);
  /**
   * 当前 select 的值：自定义模式下固定选 `__custom__`；
   * 否则如果值不在列表里，也当作要选「自定义」—— 不然 select 会显示成空。
   */
  const modelChoice = modelCustom ? '__custom__' : draft?.model_id && modelOptions.includes(draft.model_id) ? draft.model_id : draft?.model_id ? draft.model_id : '__custom__';

  const agent = agents.find((a) => a.id === sel) ?? null;

  /**
   * 传一张自己的头像。
   *
   * ★ 这个按钮是最便宜的一条便利性优化：`api.uploadAvatar()` 从 v0.6 起就写好了
   *   （前端 Canvas 预缩 200×200 webp、原图和缩略图都传），服务端
   *   `/api/agents/:id/avatar` 也在 —— **全仓库就是没有一处调用它**。
   *   9 张预设摆在那儿大半年，用户想换成自己画的鲸鱼娘只能去改库。
   */
  async function onCroppedAgentAvatar(full: Blob, thumb: Blob) {
    setPendingAvatar(null);
    if (!agent) {
      setAvatarMsg('先保存这个 agent，再换头像');
      return;
    }
    setUploadingAvatar(true);
    setAvatarMsg('');
    try {
      const r = await api.uploadAvatar(agent.id, full, thumb);
      setDraft((d) => (d ? { ...d, avatar_thumb_blob: r.avatar_thumb_blob } : d));
      await refreshStore();
      setAvatarMsg('头像已换（已存进库，不用再点保存）');
    } catch (e) {
      setAvatarMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setUploadingAvatar(false);
    }
  }

  /** 移除 agent 自定义头像 → 回到预设色块（预设头像也能再点） */
  async function removeAgentAvatar() {
    if (!agent) return;
    if (!window.confirm('移除自定义头像？会回到首字色块（预设头像还能再点）。')) return;
    setUploadingAvatar(true);
    setAvatarMsg('');
    try {
      await api.updateAgent(agent.id, { avatar_blob: null, avatar_thumb_blob: null });
      setDraft((d) => (d ? { ...d, avatar_thumb_blob: '' } : d));
      await refreshStore();
      setAvatarMsg('头像已移除');
    } catch (e) {
      setAvatarMsg(`移除失败：${(e as Error).message}`);
    } finally {
      setUploadingAvatar(false);
    }
  }

  /**
   * 拉模型列表。
   *
   * ★ `refresh=false` 时**读缓存**（服务端 `core/models.ts`），点了「刷新」才联网。
   *   切换供应商会自动拉一次（缓存没有才真联网）。
   */
  async function loadModels(refresh = false) {
    const pid = draft?.provider_id;
    if (!pid) {
      setModelOptions([]);
      setModelHint('先选供应商');
      return;
    }
    setModelsBusy(true);
    try {
      const r = await api.providerModels(pid, refresh);
      setModelOptions(r.models ?? []);
      if (r.note) setModelHint(r.note);
      else if (r.unbounded) setModelHint('这个供应商不提供模型列表，直接手输');
      else if (r.cached && r.at) {
        const days = Math.max(0, Math.floor((Date.now() - r.at) / 86400000));
        setModelHint(`缓存（${days === 0 ? '今天' : `${days} 天前`}拉的${r.stale ? '，已过期' : ''}）`);
      } else setModelHint(`刚从供应商拉到 ${r.models?.length ?? 0} 个`);
    } catch (e) {
      setModelOptions([]);
      setModelHint(`拉不到：${(e as Error).message.slice(0, 40)}（可以直接手输）`);
    } finally {
      setModelsBusy(false);
    }
  }

  useEffect(() => {
    setDraft(agent ? toAgentDraft(agent) : null);
    setMsg('');
    // ★ v0.19：省电档单独取（不在 agent 行里），换 agent 时重读
    setAltModel('');
    setAltModelCustom(false);
    setAltModelDraft('');
    setAltIsCustom(false);
    setAltReasoning('');
    setAltReasoningCustom(false);
    setAltMsg('');
    setReasoningCustom(!!agent?.params?.reasoning && !isReasoningPreset(agent.params.reasoning));
    if (agent?.id) {
      void api
        .modelTiers()
        .then((r) => {
          const alt = r.alt_models[agent.id];
          setAltModel(alt?.model_id ?? '');
          setAltIsCustom(!!alt?.custom);
          setAltReasoning(alt?.reasoning ?? '');
          setAltReasoningCustom(!!alt?.reasoning && !isReasoningPreset(alt.reasoning));
        })
        .catch(() => setAltModel(''));
    }
  }, [agent?.id]);

  /** ★ v0.19：切 agent / 换供应商时把模型下拉填上（省电档要选同一个 provider 的模型） */
  useEffect(() => {
    if (draft?.provider_id) void loadModels(false);
    else setModelOptions([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.provider_id]);

  /**
   * ★ v0.21：读当前主档模型的视觉能力（models.supports_vision 三态）。
   *   换 agent / 换模型都要重读 —— 它跟着「这个模型」走，不跟着 agent 走。
   */
  useEffect(() => {
    const pid = draft?.provider_id, mid = draft?.model_id;
    setVisionMsg(''); setVideoMsg('');
    if (!pid || !mid) { setVisionCap('unknown'); setVideoCap(false); return; }
    let alive = true;
    void api.prices().then((r) => {
      if (!alive) return;
      const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
      setVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      setVideoCap(row?.supports_video === 1 || row?.supports_video === true);
    }).catch(() => {});
    return () => { alive = false; };
  }, [draft?.provider_id, draft?.model_id]);

  async function saveVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id, mid = draft?.model_id;
    if (!pid || !mid) { setVisionMsg('先选供应商和模型'); return; }
    setVisionBusy(true); setVisionMsg('');
    try {
      await api.setPrice({ provider_id: pid, model_id: mid, supports_vision: value === 'unknown' ? null : value === 'yes' });
      setVisionCap(value);
      setVisionMsg(value === 'unknown' ? '已设为未知（识图时按「看不了」处理）' : value === 'yes' ? '已设为支持（self 档会带原图）' : '已设为不支持（识图会退描述）');
    } catch (e) { setVisionMsg(`保存失败：${(e as Error).message}`); } finally { setVisionBusy(false); }
  }

  async function saveVideoCap(value: boolean) {
    const pid = draft?.provider_id, mid = draft?.model_id;
    if (!pid || !mid) { setVideoMsg('先选供应商和模型'); return; }
    setVideoBusy(true); setVideoMsg('');
    try {
      await api.setPrice({ provider_id: pid, model_id: mid, supports_video: value });
      setVideoCap(value);
      setVideoMsg(value ? '已设为支持原生视频直传' : '已设为不支持原生视频（将回退关键帧或 VLM）');
    } catch (e) { setVideoMsg(`保存失败：${(e as Error).message}`); } finally { setVideoBusy(false); }
  }

  useEffect(() => {
    const pid = draft?.provider_id;
    const mid = altModel;
    setAltVisionMsg(''); setAltVideoMsg('');
    if (!pid || !mid) { setAltVisionCap('unknown'); setAltVideoCap(false); return; }
    let alive = true;
    void api.prices().then((r) => {
      if (!alive) return;
      const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
      setAltVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      setAltVideoCap(row?.supports_video === 1 || row?.supports_video === true);
    }).catch(() => {});
    return () => { alive = false; };
  }, [draft?.provider_id, altModel]);

  async function saveAltVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id, mid = altModel;
    if (!pid || !mid) { setAltVisionMsg('先选省电档模型'); return; }
    setAltVisionBusy(true); setAltVisionMsg('');
    try {
      await api.setPrice({ provider_id: pid, model_id: mid, supports_vision: value === 'unknown' ? null : value === 'yes' });
      setAltVisionCap(value);
      setAltVisionMsg(value === 'unknown' ? '已设为未知（切省电档时识图会退成描述）' : value === 'yes' ? '已设为支持（切省电档 + self 档时会带原图）' : '已设为不支持（切省电档时识图会退描述）');
    } catch (e) { setAltVisionMsg(`保存失败：${(e as Error).message}`); } finally { setAltVisionBusy(false); }
  }

  async function saveAltVideoCap(value: boolean) {
    const pid = draft?.provider_id, mid = altModel;
    if (!pid || !mid) { setAltVideoMsg('先选省电档模型'); return; }
    setAltVideoBusy(true); setAltVideoMsg('');
    try {
      await api.setPrice({ provider_id: pid, model_id: mid, supports_video: value });
      setAltVideoCap(value);
      setAltVideoMsg(value ? '已设为支持原生视频直传（省电档）' : '已设为不支持原生视频（省电档将回退关键帧或 VLM）');
    } catch (e) { setAltVideoMsg(`保存失败：${(e as Error).message}`); } finally { setAltVideoBusy(false); }
  }

  /** ★ v0.19：保存省电档（新建态本地暂存随创建写入；已有 agent 即时落盘） */
  async function saveAltModel(value: string, reasoning = altReasoning, isCustom?: boolean) {
    if (!draft) return;
    const trimmed = value.trim();
    const custom = isCustom ?? (altIsCustom || (!!trimmed && !modelOptions.includes(trimmed)));
    if (!draft.id) {
      setAltModel(trimmed); setAltIsCustom(!!trimmed && custom); setAltModelCustom(false);
      setAltReasoning(trimmed ? reasoning : ''); setAltReasoningCustom(!!reasoning && !isReasoningPreset(reasoning));
      setAltMsg(trimmed ? '已暂存，点底部「保存」时一并写入' : '');
      return;
    }
    setAltBusy(true);
    setAltMsg('');
    try {
      const r = await api.setModelTiers({
        alt_models: {
          [draft.id]: trimmed
            ? { provider_id: draft.provider_id, model_id: trimmed, ...(reasoning ? { reasoning } : {}), ...(custom ? { custom: true } : {}) }
            : null,
        },
      });
      setAltModel(trimmed); setAltIsCustom(!!trimmed && custom); setAltModelCustom(false);
      setAltReasoning(trimmed ? reasoning : ''); setAltReasoningCustom(!!reasoning && !isReasoningPreset(reasoning));
      const w = r.warnings?.[0]?.message;
      setAltMsg(w ? `已保存（提示：${w}）` : '已保存');
    } catch (e) {
      setAltMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setAltBusy(false);
    }
  }

  function syncUtilityTier(next: UtilityTierState) {
    setAltModel(next.utility_model_id ?? '');
    setAltModelCustom(false);
    setAltModelDraft('');
    setAltIsCustom(next.custom);
    const nextReasoning = next.utility_reasoning ?? '';
    setAltReasoning(nextReasoning);
    setAltReasoningCustom(!!nextReasoning && !isReasoningPreset(nextReasoning));
    setAltMsg('');
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setMsg('昵称必填');
      return;
    }
    const personaCheck = canSaveAgentProfile({
      nextPersona: draft.persona,
      beforePersona: agent?.persona,
      personaLimit: coreLimits.persona,
    });
    if (!personaCheck.ok) {
      setMsg(personaCheck.reason ?? `人设超过 ${coreLimits.persona} 字上限（当前 ${draft.persona.length} 字），请压缩后再保存`);
      return;
    }
    setSaving(true);
    setMsg('');
    try {
      const payload = buildAgentSavePayload(draft);
      let saveNote = '已保存';
      if (draft.id) await api.updateAgent(draft.id, payload);
      else {
        const created = await api.createAgent(payload);
        const pendingAlt = (altModelCustom ? altModelDraft : altModel).trim();
        if (pendingAlt && draft.provider_id) {
          const pendingCustom = altModelCustom || altIsCustom || !modelOptions.includes(pendingAlt);
          try {
            const ar = await api.setModelTiers({ alt_models: { [created.id]: { provider_id: draft.provider_id, model_id: pendingAlt, ...(altReasoning ? { reasoning: altReasoning } : {}), ...(pendingCustom ? { custom: true } : {}) } } });
            if (ar.warnings?.[0]?.message) saveNote = `已保存（省电档提示：${ar.warnings[0].message}）`;
          } catch (ae) {
            saveNote = `Agent 已创建，但省电档保存失败：${(ae as Error).message}`;
          }
        }
        setSel(created.id);
      }
      await refreshStore();
      setMsg(saveNote);
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!agent) return;
    if (!window.confirm(`删除 agent「${agent.name}」？它的记忆也会一起消失。`)) return;
    try {
      await api.deleteAgent(agent.id);
      setSel(null);
      await refreshStore();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  return (
    <>
      <div className={styles.agentLayout}>
      <div className={styles.agentList}>
        <button className={styles.newAgentButton} onClick={() => { setSel(null); setDraft(toAgentDraft(null)); setAltModel(''); setAltModelCustom(false); setAltModelDraft(''); setAltIsCustom(false); setAltReasoning(''); setAltReasoningCustom(false); setAltMsg(''); }}>
          + 新建 Agent
        </button>
        {agents.map((a) => (
          <button key={a.id} className={`${styles.agentItem} ${a.id === sel ? styles.agentActive : ''}`} onClick={() => setSel(a.id)}>
            <span>{a.name}</span>
            <span className={styles.agentHandle}>@{a.handle}</span>
          </button>
        ))}
      </div>
      <div className={styles.agentForm}>
        {!draft ? (
          <p className={styles.note}>左边选一个 agent，或者点「+ 新建 Agent」。</p>
        ) : (
          <AgentProfileForm
            draft={draft}
            agent={agent}
            personaLimit={coreLimits.persona}
            setDraft={setDraft}
            uploadingAvatar={uploadingAvatar}
            avatarMsg={avatarMsg}
            pendingAvatar={pendingAvatar}
            setPendingAvatar={setPendingAvatar}
            agentAvatarRef={agentAvatarRef}
            onCroppedAgentAvatar={onCroppedAgentAvatar}
            removeAgentAvatar={removeAgentAvatar}
            saving={saving}
            msg={msg}
            onSave={save}
            onRemove={remove}
          >
            <AgentModelTierCards
              draft={draft}
              setDraft={setDraft}
              providers={providers}
              modelOptions={modelOptions}
              modelsBusy={modelsBusy}
              modelHint={modelHint}
              modelChoice={modelChoice}
              modelCustom={modelCustom}
              setModelCustom={setModelCustom}
              onRefreshModels={() => loadModels(true)}
              reasoningCustom={reasoningCustom}
              setReasoningCustom={setReasoningCustom}
              visionCap={visionCap} visionBusy={visionBusy} visionMsg={visionMsg} onSaveVisionCap={saveVisionCap}
              videoCap={videoCap} videoBusy={videoBusy} videoMsg={videoMsg} onSaveVideoCap={saveVideoCap}
              altModel={altModel} altModelCustom={altModelCustom} setAltModelCustom={setAltModelCustom}
              altModelDraft={altModelDraft} setAltModelDraft={setAltModelDraft} altIsCustom={altIsCustom}
              altReasoning={altReasoning} setAltReasoning={setAltReasoning}
              altReasoningCustom={altReasoningCustom} setAltReasoningCustom={setAltReasoningCustom}
              altMsg={altMsg} altBusy={altBusy} onSaveAltModel={saveAltModel} onSyncUtilityTier={syncUtilityTier}
              altVisionCap={altVisionCap} altVisionBusy={altVisionBusy} altVisionMsg={altVisionMsg} onSaveAltVisionCap={saveAltVisionCap}
              altVideoCap={altVideoCap} altVideoBusy={altVideoBusy} altVideoMsg={altVideoMsg} onSaveAltVideoCap={saveAltVideoCap}
            />
          </AgentProfileForm>
        )}
      </div>
    </div>
      <div className={styles.sectionDivider} />
      <CoreLimitsCard />
      <AutoSummaryCard />
      <ReflectCard />
      <div style={{ marginTop: 18 }}>
        <CollapsibleSection id="agent-limits" title="全局限额与后台模型" open={limitsOpen} onToggle={() => setLimitsOpen((v) => !v)}>
          <GlobalLimitsCard />
          <ToolBudgetCard />
          <UtilityModelCard />
        </CollapsibleSection>
      </div>
    </>
  );
}
