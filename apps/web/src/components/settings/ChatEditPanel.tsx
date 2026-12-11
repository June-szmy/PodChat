//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 会话编辑面板（聊天区也用）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { Avatar } from '../Avatar.tsx';
import { AvatarPicker } from '../AvatarPicker.tsx';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';
import { refreshStore } from './shared.tsx';

export function ChatEditPanel({
  chat,
  agents,
  other,
  onDone,
}: {
  chat: Chat;
  agents: Agent[];
  other: Agent | undefined;
  onDone: () => void;
}) {
  const [title, setTitle] = useState(chat.title ?? '');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** 选好图还没裁剪 */
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isDm = chat.kind === 'dm';

  const agentMembers = chat.members.filter((id) => agents.some((a) => a.id === id));
  const missing = agents.filter((a) => !chat.members.includes(a.id));

  async function saveTitle() {
    setBusy(true);
    setMsg('');
    try {
      await api.updateChat(chat.id, { title: title.trim() || null });
      await refreshStore();
      setMsg('已保存');
      onDone();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onCroppedChatAvatar(full: Blob, thumb: Blob) {
    setPendingAvatar(null);
    setBusy(true);
    setMsg('');
    try {
      await api.uploadChatAvatar(chat.id, full, thumb);
      await refreshStore();
      setMsg('头像已换');
    } catch (e) {
      setMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function removeChatAvatar() {
    if (!window.confirm('移除这个会话的自定义头像？')) return;
    setBusy(true);
    setMsg('');
    try {
      await api.updateChat(chat.id, { avatar_blob: null, avatar_thumb_blob: null });
      await refreshStore();
      setMsg('头像已移除');
    } catch (e) {
      setMsg(`移除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function addMember(agentId: string) {
    setMsg('');
    try {
      await api.addMember(chat.id, agentId);
      await refreshStore();
    } catch (e) {
      setMsg(`加成员失败：${(e as Error).message}`);
    }
  }

  async function dropMember(agentId: string) {
    setMsg('');
    try {
      await api.removeMember(chat.id, agentId);
      await refreshStore();
    } catch (e) {
      setMsg(`删成员失败：${(e as Error).message}`);
    }
  }

  return (
    <div style={{ marginTop: 10, borderTop: '1px dashed var(--line)', paddingTop: 10 }}>
      <div className={styles.row2}>
        <div className={styles.field}>
          <span className={styles.label}>头像</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Avatar chat={chat} agent={other} size={44} />
            <button className={styles.smallButton} onClick={() => fileRef.current?.click()} disabled={busy}>
              上传
            </button>
            {chat.avatar_thumb_blob && (
              <button className={styles.smallButton} onClick={() => void removeChatAvatar()} disabled={busy}>
                移除
              </button>
            )}
            <input
              ref={fileRef}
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
        </div>
        <label className={styles.field}>
          <span className={styles.label}>
            {isDm ? '会话备注' : '群名'} <span className={styles.hint}>{isDm ? '显示成「agent名 - 备注」，留空就只有 agent 名' : ''}</span>
          </span>
          <input
            className={styles.input}
            value={title}
            placeholder={isDm ? '例如：写 podchat 的那个会话' : '群名'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </div>
      <div className={styles.row2}>
        <button className={styles.smallButton} onClick={() => void saveTitle()} disabled={busy}>
          {busy ? '…' : '保存名字'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      {!isDm && (
        <div style={{ marginTop: 10 }}>
          <span className={styles.label}>
            成员 <span className={styles.hint}>{agentMembers.length} 个 agent（至少要留一个，否则没人能说话）</span>
          </span>
          <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
            {agentMembers.map((id) => {
              const a = agents.find((x) => x.id === id);
              if (!a) return null;
              return (
                <span key={id} className={styles.badge} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {a.name}
                  <button
                    className={styles.smallButton}
                    style={{ padding: '0 4px', height: 18, lineHeight: '18px' }}
                    title={`把 ${a.name} 移出本群`}
                    onClick={() => void dropMember(id)}
                  >
                    ✕
                  </button>
                </span>
              );
            })}
          </div>
          {missing.length > 0 && (
            <select
              className={styles.input}
              value=""
              style={{ marginTop: 8 }}
              onChange={(e) => {
                if (e.target.value) void addMember(e.target.value);
              }}
            >
              <option value="">+ 加一个 agent 进来…</option>
              {missing.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}（@{a.handle}）
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {pendingAvatar && (
        <AvatarPicker
          file={pendingAvatar}
          title="裁剪会话头像"
          onCancel={() => setPendingAvatar(null)}
          onDone={(full, thumb) => void onCroppedChatAvatar(full, thumb)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 群规则

/**
 * 「界面」页（v0.23.3，六月）：外观 + 左栏分类方式 + 私聊自动弹卡 —— 都是「界面怎么摆」。
 *
 * ★ 以前这三样分居两处：「左栏布局」塞在「安全」页里（跟口令/自动锁/LAN 完全无关，翻不到），
 *   「界面偏好」塞在「会话」页里（跟新建会话/会话管理混着）。这一页**只搬家、不动接口**：
 *   外观和私聊弹卡走 `savePrefs`，分类方式走 `setChatLayout` —— 这两条路本来就是分开的（小克评审点名要核），
 *   搬的时候别顺手合并。
 */
