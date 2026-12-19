//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「Agent」页（档案列表 + 编辑）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { readTemperature, writeTemperature, parseTemperatureInput, DEFAULT_TEMPERATURE } from '../../lib/agentParams.ts';
import { AvatarPicker } from '../AvatarPicker.tsx';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';
import { PERSONA_LIMIT, PRESETS, refreshStore, isReasoningPreset, toAgentDraft } from './shared.tsx';
import type { AgentDraft } from './shared.tsx';
import { UtilityModelCard } from './UtilityModelCard.tsx';
import { GlobalLimitsCard, ToolBudgetCard } from './LimitsCards.tsx';

export function AgentsTab() {
  const agents = useStore((s) => s.agents);
  const providers = useStore((s) => s.providers);
  const [sel, setSel] = useState<string | null>(agents[0]?.id ?? null);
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
    const pid = draft?.provider_id;
    const mid = draft?.model_id;
    setVisionMsg('');
    if (!pid || !mid) {
      setVisionCap('unknown');
      return;
    }
    let alive = true;
    void api
      .prices()
      .then((r) => {
        if (!alive) return;
        const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
        setVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [draft?.provider_id, draft?.model_id]);

  /** ★ v0.21：写视觉能力（unknown = 清成 NULL） */
  async function saveVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id;
    const mid = draft?.model_id;
    if (!pid || !mid) {
      setVisionMsg('先选供应商和模型');
      return;
    }
    setVisionBusy(true);
    setVisionMsg('');
    try {
      await api.setPrice({
        provider_id: pid,
        model_id: mid,
        supports_vision: value === 'unknown' ? null : value === 'yes',
      });
      setVisionCap(value);
      setVisionMsg(value === 'unknown' ? '已设为未知（识图时按「看不了」处理）' : value === 'yes' ? '已设为支持（self 档会带原图）' : '已设为不支持（识图会退描述）');
    } catch (e) {
      setVisionMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setVisionBusy(false);
    }
  }

  /**
   * ★★ v0.21.6：读省电档模型的视觉能力。
   *   ★ 跟着 **altModel + provider** 走，不跟着 draft.model_id 走 —— 这是两行不同的 `models`。
   *   ★ 省电档没配（altModel 为空）就什么都不显示：这时候它本来就走主档。
   */
  useEffect(() => {
    const pid = draft?.provider_id;
    const mid = altModel;
    setAltVisionMsg('');
    if (!pid || !mid) {
      setAltVisionCap('unknown');
      return;
    }
    let alive = true;
    void api
      .prices()
      .then((r) => {
        if (!alive) return;
        const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
        setAltVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [draft?.provider_id, altModel]);

  /** ★ v0.21.6：写省电档模型的视觉能力（和主档同一个 `models` 表，只是另一行） */
  async function saveAltVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id;
    const mid = altModel;
    if (!pid || !mid) {
      setAltVisionMsg('先选省电档模型');
      return;
    }
    setAltVisionBusy(true);
    setAltVisionMsg('');
    try {
      await api.setPrice({
        provider_id: pid,
        model_id: mid,
        supports_vision: value === 'unknown' ? null : value === 'yes',
      });
      setAltVisionCap(value);
      setAltVisionMsg(
        value === 'unknown'
          ? '已设为未知（切省电档时识图会退成描述）'
          : value === 'yes'
            ? '已设为支持（切省电档 + self 档时会带原图）'
            : '已设为不支持（切省电档时识图会退描述）',
      );
    } catch (e) {
      setAltVisionMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setAltVisionBusy(false);
    }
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

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setMsg('昵称必填');
      return;
    }
    if (draft.persona.length > PERSONA_LIMIT) {
      setMsg(`人设超过 ${PERSONA_LIMIT} 字上限（当前 ${draft.persona.length} 字），请压缩后再保存`);
      return;
    }
    setSaving(true);
    setMsg('');
    try {
      /**
       * ★★ v1.4.0：勾了「不发送」时**不写 temperature 这个键**（不是写 null、不是写 0）。
       *   适配器那边是 `req.params?.temperature !== undefined`，键不在就不发 ——
       *   这是唯一能被正确识别、又不会误发任何值的表达。
       *   `writeTemperature()` 负责「删键」，纯函数、验收直接 import。
       */
      const tempParams = writeTemperature({}, { value: draft.temperature });
      const payload = {
        name: draft.name.trim(),
        handle: draft.handle.trim() || undefined,
        persona: draft.persona,
        provider_id: draft.provider_id || null,
        model_id: draft.model_id || null,
        avatar_thumb_blob: draft.avatar_thumb_blob || undefined,
        avatar_blob: draft.avatar_thumb_blob || undefined,
        params: {
          ...tempParams,
          max_tokens: draft.max_tokens,
          // 不选就不传 —— 有些供应商不认 reasoning_effort，传空串反而可能 400
          ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
        },
        speak_weight: draft.speak_weight,
      };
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
      {/* ★ v0.14.7：全局回复超时（0 / 留空 = 不设超时） */}
      <GlobalLimitsCard />
      <ToolBudgetCard />
      <UtilityModelCard />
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
          <>
            <div className={styles.row2}>
              <label className={styles.field}>
                <span className={styles.label}>昵称</span>
                <input className={styles.input} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>@handle（群聊里 @ 它用）</span>
                <input
                  className={styles.input}
                  value={draft.handle}
                  placeholder="留空自动生成"
                  onChange={(e) => setDraft({ ...draft, handle: e.target.value })}
                />
              </label>
            </div>

            <div className={styles.field}>
              <span className={styles.label}>
                头像 <span className={styles.hint}>点预设，或者「上传」自己的图（≤5MB，可裁剪成方形）</span>
              </span>
              <div className={styles.avatarGrid}>
                {PRESETS.map((p) => (
                  <button
                    key={p.slug}
                    className={`${styles.avatarPick} ${draft.avatar_thumb_blob === `preset:${p.slug}` ? styles.avatarPicked : ''}`}
                    title={p.label}
                    onClick={() => setDraft({ ...draft, avatar_thumb_blob: `preset:${p.slug}` })}
                  >
                    <img src={`/preset-avatars/preset-${p.slug}.thumb.webp`} alt={p.label} />
                  </button>
                ))}
                {/* ★ v0.11：自定义上传。api.uploadAvatar 早就写好了，一直没人接按钮 */}
                <button
                  className={`${styles.avatarPick} ${draft.avatar_thumb_blob && !draft.avatar_thumb_blob.startsWith('preset:') ? styles.avatarPicked : ''}`}
                  title="上传自己的头像"
                  onClick={() => agentAvatarRef.current?.click()}
                  disabled={uploadingAvatar}
                >
                  {draft.avatar_thumb_blob && !draft.avatar_thumb_blob.startsWith('preset:') ? (
                    <img src={`/api/blobs/${draft.avatar_thumb_blob}?size=thumb`} alt="自定义" />
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--text-sub)' }}>{uploadingAvatar ? '…' : '上传'}</span>
                  )}
                </button>
                <input
                  ref={agentAvatarRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) setPendingAvatar(f);
                    e.target.value = '';
                  }}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
                {avatarMsg && <span className={styles.saveMsg}>{avatarMsg}</span>}
                {agent && draft.avatar_thumb_blob && (
                  <button className={styles.smallButton} onClick={() => void removeAgentAvatar()} disabled={uploadingAvatar}>
                    移除头像
                  </button>
                )}
              </div>
            </div>

            <label className={styles.field}>
              <span className={styles.label}>
                人设（进 system prompt 静态段）{' '}
                <span className={styles.hint}>
                  {draft.persona.length}/{PERSONA_LIMIT} 字（L3 persona 块上限）
                </span>
              </span>
              <textarea
                className={styles.textarea}
                rows={7}
                value={draft.persona}
                placeholder="它是谁、怎么说话、有什么习惯…"
                onChange={(e) => setDraft({ ...draft, persona: e.target.value })}
              />
              {draft.persona.length > PERSONA_LIMIT && (
                <span className={styles.warn}>超了 {draft.persona.length - PERSONA_LIMIT} 字，保存会被服务端拒绝</span>
              )}
            </label>

            {/*
              ★★ v0.21.8：模型配置改成**两栏成对**（六月：「高档和省电模型的设置不在同一边」）。

                改之前的顺序是「供应商+模型 → 省电模型 → 省电档思考 → 省电档视觉 → 主档视觉 →
                温度等 → 主档思考等级」—— 主档的两项被省电档隔开，改个主档思考要滚到最底下。
                现在左栏全是高档、右栏全是省电档，宽度够时并排，窄屏自动叠成一列。
                ★ 共用项（温度 / max_tokens / 说话权重）留在两栏下面，它们不分档。
            */}
            <div className={styles.modelGrid}>
              <div className={styles.modelCard}>
                <div className={styles.modelCardTitle}>高档（主档）</div>
              <div className={styles.row2}>
                <label className={styles.field}>
                  <span className={styles.label}>供应商</span>
                  <select className={styles.input} value={draft.provider_id} onChange={(e) => { setDraft({ ...draft, provider_id: e.target.value }); if (!draft.id) { setAltModel(''); setAltModelCustom(false); setAltModelDraft(''); setAltIsCustom(false); setAltMsg(''); } }}>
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
                  {/*
                    ★ v0.11.2：从裸 input 改成「下拉 + 自定义」。
                      下拉里是**服务端缓存过的**模型列表（拉过一次就不再联网），
                      选「自定义…」才回到手输 —— 有些模型上游不列（比如刚上线的内测名）。
                  */}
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
                      {/* 当前值不在列表里（老配置 / 自定义过）也要能显示出来 */}
                      {!modelOptions.includes(draft.model_id) && !modelCustom && draft.model_id !== '' && (
                        <option value={draft.model_id}>{draft.model_id}（当前值）</option>
                      )}
                      <option value="__custom__">自定义…</option>
                    </select>
                    <button
                      className={styles.smallButton}
                      onClick={() => void loadModels(true)}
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
              {/* ★ v0.19：思考等级（映射到 reasoning_effort；不是所有供应商都认，认不出的会被忽略） */}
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
                        // 从预设切到自定义时，把当前值清掉，让用户从空开始填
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
              {/*
                ★ v0.21：主档模型的视觉能力（存 models.supports_vision）。
                  识图 self/both 档要带原图，判据是「模型勾了 support ∧ adapter 会发 image part」；
                  这里是其中一半。不勾 = 未知 = 按「看不了」处理（退回 vlm 描述），保守方向。
                  勾错成「支持」会让模型编造「我看到了」，所以默认不猜。
              */}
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
                    onChange={(e) => void saveVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}
                  >
                    <option value="unknown">未知（按不支持处理）</option>
                    <option value="yes">支持看图</option>
                    <option value="no">不支持</option>
                  </select>
                  {visionBusy && <span className={styles.hint}>…</span>}
                  {visionMsg && <span className={styles.hint}>{visionMsg}</span>}
                </div>
                <span className={styles.hint}>
                  {draft.provider_id && draft.model_id
                    ? `当前模型：${draft.model_id}（勾「支持」后本群切 self 才会带原图）`
                    : '先选供应商和模型，才能设视觉能力'}
                </span>
              </div>
              </div>

              <div className={styles.modelCard}>
                <div className={styles.modelCardTitle}>
                  省电档 <span className={styles.hint}>（房间切「省电」时用它；留空 = 仍走主档）</span>
                </div>
              {/*
                ★ v0.19：省电档模型。
                  和主档分开放，是故意的 —— 省电档属于「房间用哪一档」的一半，
                  改它是即时生效的配置，不跟 persona/温度 一起攒到「保存」。
              */}
              <div className={styles.field}>
                <span className={styles.label}>
                  省电模型 <span className={styles.hint}>（留空 = 不配；本群切省电档时它仍走主档）</span>
                </span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <select className={styles.input} style={{ flex: 1, minWidth: 0 }} value={altModelCustom ? '__custom__' : altModel} disabled={!draft.provider_id || altBusy} onChange={(e) => {
                    const v = e.target.value;
                    if (v === '__custom__') { setAltModelCustom(true); setAltModelDraft(altModel); }
                    else { setAltModelCustom(false); void saveAltModel(v, altReasoning, false); }
                  }}>
                    <option value="">（不配省电档）</option>
                    {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                    {altModel && !modelOptions.includes(altModel) && !altModelCustom && <option value={altModel}>{altModel}（当前值）</option>}
                    <option value="__custom__">自定义…</option>
                  </select>
                  {altBusy && <span className={styles.hint}>…</span>}
                </div>
                {altModelCustom && (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
                    <input className={styles.input} style={{ flex: 1, minWidth: 0 }} value={altModelDraft} placeholder="输入省电模型 ID，如 gemini-3.8-flash / deepseek-chat" disabled={!draft.provider_id || altBusy} onChange={(e) => setAltModelDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && altModelDraft.trim()) void saveAltModel(altModelDraft, altReasoning, true); }} autoFocus />
                    <button type="button" className={styles.smallButton} disabled={!draft.provider_id || !altModelDraft.trim() || altBusy} onClick={() => void saveAltModel(altModelDraft, altReasoning, true)}>{draft.id ? '保存' : '暂存'}</button>
                  </div>
                )}
                {/*
                  ★ v0.19.1：省电档专属思考等级。
                    留空 = 沿用上面那个「思考等级」；填了只在房间切到省电档时生效。
                */}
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
                        if (draft.id && curAlt) void saveAltModel(curAlt, v);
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
                      onBlur={() => { const curAlt = (altModelCustom ? altModelDraft : altModel).trim(); if (draft.id && curAlt) void saveAltModel(curAlt, altReasoning); }}
                      onKeyDown={(e) => { const curAlt = (altModelCustom ? altModelDraft : altModel).trim(); if (e.key === 'Enter' && draft.id && curAlt) void saveAltModel(curAlt, altReasoning); }}
                    />
                  )}
                </div>
                {altMsg && <span className={styles.hint}>{altMsg}</span>}
                <span className={styles.hint}>必须同一供应商；窗口比主档小、不支持工具的会提示。</span>
              </div>
              {/*
                ★★ v0.21.6：省电档模型的**视觉能力**。
                  这是六月 2026-11-24 实测报的那个 bug 的修法：「切了省电档也看不了图」——
                  它并不是「省电档不支持识图」，而是前端**从来没有地方**给省电模型勾这个。
                  `resolveVisionMode` 拿到 unknown 就按「看不了」处理、静默退描述，
                  于是看着像功能缺失，其实是配置面缺一根线。
                ★ 只在配了省电档时出现：没配就没有「省电模型」这回事。
              */}
              {/**
               * ★★ v0.21.9：同模型时**不渲染**第二个视觉下拉。
               *   「省电档视觉」写的是 `models` 表 `(provider, model_id)` 那一行；
               *   同模型时它和主档视觉**就是同一行**，摆两个下拉会让人以为能分别设。
               */}
              {altModel && altModel === draft.model_id && (
                <p className={styles.note}>
                  省电档和主档是同一个模型 —— 视觉能力共用上面「视觉」那一行，不用单独配。
                  这样配的意义是<b>只降思考强度</b>（同模型 high → low，输出 token 变少）。
                </p>
              )}
              {altModel && altModel !== draft.model_id && (
                <div className={styles.field}>
                  <span className={styles.label}>
                    省电档视觉 <span className={styles.hint}>切到省电档 + 识图选「自己看/共用」时靠它判断</span>
                  </span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      className={styles.input}
                      style={{ flex: 1, minWidth: 160 }}
                      value={altVisionCap}
                      disabled={!draft.provider_id || altVisionBusy}
                      onChange={(e) => void saveAltVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}
                    >
                      <option value="unknown">未知（按不支持处理）</option>
                      <option value="yes">支持看图</option>
                      <option value="no">不支持</option>
                    </select>
                    {altVisionBusy && <span className={styles.hint}>…</span>}
                    {altVisionMsg && <span className={styles.hint}>{altVisionMsg}</span>}
                  </div>
                  <span className={styles.hint}>
                    {`当前省电模型：${altModel}（不勾 = 切省电档时识图会退成 vlm 描述，气泡上会写「配置是自看」）`}
                  </span>
                </div>
              )}
              </div>
            </div>

            <div className={styles.row3} style={{ alignItems: 'flex-start' }}>
              <div className={styles.field}>
                <span className={styles.label}>温度</span>
                <input
                  className={styles.input}
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  /**
                   * ★★ v1.4.0：`draft.temperature === undefined` = 「不发送」。
                   *   输入框这时显示空串（不是 0：清空会变 `Number('') = 0`，
                   *   那等于发一个温度 0 出去，正好是这次要避免的事）。
                   */
                  value={draft.temperature ?? ''}
                  disabled={draft.temperature === undefined}
                  onChange={(e) => setDraft({ ...draft, temperature: parseTemperatureInput(e.target.value) })}
                />
                <label className={styles.inlineCheck} title="有些模型不收 temperature（或只接受 1），传错会 400。勾上就完全不发这个参数">
                  <input
                    type="checkbox"
                    checked={draft.temperature === undefined}
                    onChange={(e) =>
                      setDraft({ ...draft, temperature: e.target.checked ? undefined : DEFAULT_TEMPERATURE })
                    }
                  />
                  不发送
                </label>
              </div>
              <label className={styles.field}>
                <span className={styles.label}>max_tokens</span>
                <input
                  className={styles.input}
                  type="number"
                  value={draft.max_tokens}
                  onChange={(e) => setDraft({ ...draft, max_tokens: Number(e.target.value) })}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>说话权重（pooled 抽签）</span>
                <input
                  className={styles.input}
                  type="number"
                  step="0.1"
                  min="0"
                  value={draft.speak_weight}
                  onChange={(e) => setDraft({ ...draft, speak_weight: Number(e.target.value) })}
                />
              </label>
            </div>

            <div className={styles.row2}>
              <button
                className={styles.primaryButton}
                onClick={() => void save()}
                disabled={saving || draft.persona.length > PERSONA_LIMIT}
                title={draft.persona.length > PERSONA_LIMIT ? `人设超过 ${PERSONA_LIMIT} 字上限` : undefined}
              >
                {saving ? '保存中…' : '保存'}
              </button>
              {draft.id && (
                <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove()}>
                  删除这个 agent
                </button>
              )}
              {msg && <span className={styles.saveMsg}>{msg}</span>}
            </div>
            <p className={styles.note}>人设属于 agent 的只读 persona 块（L3）：agent 自己不可改写，只有你能改。</p>

            {pendingAvatar && (
              <AvatarPicker
                file={pendingAvatar}
                title="裁剪 agent 头像"
                onCancel={() => setPendingAvatar(null)}
                onDone={(full, thumb) => void onCroppedAgentAvatar(full, thumb)}
              />
            )}
          </>
        )}
      </div>
    </div>
    </>
  );
}

/**
 * 全局运行时限卡（v0.14.7）：目前只有「单 turn 回复超时」。
 *
 * ★ 用户的原话：「弄成全局吧，加一条留空或者为0时不设超时，有刹车应该不怕耗时过长」。
 *   所以这里的交互是：留空 = 不设；填秒数 = 到点中断；默认 60。
 * ★ 只提示不拦：硬闸在服务端（`core/limits.ts`，1 小时上限）。
 */
