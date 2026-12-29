//
// Created by Zhili
// Executive Produced by June
//
// by 知鱼 · v1.14.1 从 AgentsTab.tsx 拆出（档案基础信息、头像裁剪与共用参数区）

import type { ReactNode, RefObject } from 'react';
import { parseTemperatureInput, DEFAULT_TEMPERATURE } from '../../../lib/agentParams.ts';
import { canSaveAgentProfile } from '../../../lib/corelimits.ts';
import { AvatarPicker } from '../../AvatarPicker.tsx';
import type { Agent } from '../../../lib/types.ts';
import styles from '../../Settings.module.css';
import { PRESETS } from '../shared.tsx';
import type { AgentDraft } from '../shared.tsx';

export interface AgentProfileFormProps {
  draft: AgentDraft;
  agent: Agent | null;
  personaLimit: number;
  setDraft: (next: AgentDraft) => void;
  uploadingAvatar: boolean;
  avatarMsg: string;
  pendingAvatar: File | null;
  setPendingAvatar: (file: File | null) => void;
  agentAvatarRef: RefObject<HTMLInputElement | null>;
  onCroppedAgentAvatar: (full: Blob, thumb: Blob) => void | Promise<void>;
  removeAgentAvatar: () => void | Promise<void>;
  saving: boolean;
  msg: string;
  onSave: () => void | Promise<void>;
  onRemove: () => void | Promise<void>;
  children: ReactNode;
}

export function AgentProfileForm({
  draft,
  agent,
  personaLimit,
  setDraft,
  uploadingAvatar,
  avatarMsg,
  pendingAvatar,
  setPendingAvatar,
  agentAvatarRef,
  onCroppedAgentAvatar,
  removeAgentAvatar,
  saving,
  msg,
  onSave,
  onRemove,
  children,
}: AgentProfileFormProps) {
  const personaCheck = canSaveAgentProfile({
    nextPersona: draft.persona,
    beforePersona: agent?.persona,
    personaLimit,
  });
  return (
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
          <span className={personaCheck.overLimit ? styles.warn : styles.hint}>
            {draft.persona.length}/{personaLimit} 字（人设字数上限）
          </span>
        </span>
        <textarea
          className={styles.textarea}
          rows={7}
          value={draft.persona}
          placeholder="它是谁、怎么说话、有什么习惯…"
          onChange={(e) => setDraft({ ...draft, persona: e.target.value })}
        />
        {personaCheck.overLimit && (
          <span className={styles.warn}>
            当前超限 {personaCheck.overBy} 字，编辑人设保存需压缩至上限内
          </span>
        )}
      </label>

      {children}

      <div className={styles.row3} style={{ alignItems: 'flex-start' }}>
        <div className={styles.field}>
          <span className={styles.label}>温度</span>
          <input
            className={styles.input}
            type="number"
            step="0.1"
            min="0"
            max="2"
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
          onClick={() => void onSave()}
          disabled={saving || !personaCheck.ok}
          title={!personaCheck.ok ? personaCheck.reason : undefined}
        >
          {saving ? '保存中…' : '保存'}
        </button>
        {draft.id && (
          <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void onRemove()}>
            删除这个 agent
          </button>
        )}
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>
      <p className={styles.note}>人设属于 agent 的静态设定（进 ## 人设）：agent 自己不可改写，只有你能改。</p>

      {pendingAvatar && (
        <AvatarPicker
          file={pendingAvatar}
          title="裁剪 agent 头像"
          onCancel={() => setPendingAvatar(null)}
          onDone={(full, thumb) => void onCroppedAgentAvatar(full, thumb)}
        />
      )}
    </>
  );
}
