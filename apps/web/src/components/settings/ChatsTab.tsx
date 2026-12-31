//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「会话」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { chatDisplayName, dmPartner } from '../../lib/chatname.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';
import { refreshStore } from './shared.tsx';
import { ChatEditPanel } from './ChatEditPanel.tsx';

export function ChatsTab() {
  const chats = useStore((s) => s.chats);
  const agents = useStore((s) => s.agents);
  const [kind, setKind] = useState<'dm' | 'group'>('dm');
  const [title, setTitle] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const selectable = useMemo(() => agents.filter((a) => a.enabled === 1), [agents]);

  async function create() {
    if (picked.length === 0) {
      setMsg('至少选一个 agent');
      return;
    }
    if (kind === 'dm' && picked.length !== 1) {
      setMsg('私聊只能选一个 agent');
      return;
    }
    setMsg('');
    try {
      await api.createChat({ kind, title: kind === 'group' ? title.trim() || '新群聊' : undefined, members: picked });
      setPicked([]);
      setTitle('');
      await refreshStore();
      setMsg('已创建');
    } catch (e) {
      setMsg(`创建失败：${(e as Error).message}`);
    }
  }

  async function remove(c: Chat) {
    if (!window.confirm(`删除会话「${c.title ?? '私聊'}」？里面的消息会一起删掉（不可恢复）。`)) return;
    try {
      await api.deleteChat(c.id);
      await refreshStore();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  /**
   * 归档（v0.14.3）：不删消息，只是从左栏挪进「归档文件夹」。
   * ★ 以前左栏那个按钮是死的；现在两边打通——这里归档，左栏恢复。
   */
  async function archive(c: Chat) {
    setMsg('');
    try {
      await api.updateChat(c.id, { archived: 1 });
      await refreshStore();
      setMsg(`已归档「${chatDisplayName(c, agents)}」，可以从左栏「归档文件夹」恢复`);
    } catch (e) {
      setMsg(`归档失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>新建会话</div>
      <div className={styles.formCard}>
        <div className={styles.row2}>
          <label className={styles.field}>
            <span className={styles.label}>类型</span>
            <select className={styles.input} value={kind} onChange={(e) => setKind(e.target.value as 'dm' | 'group')}>
              <option value="dm">私聊（1 个 agent）</option>
              <option value="group">群聊（多个 agent）</option>
            </select>
          </label>
          {kind === 'group' && (
            <label className={styles.field}>
              <span className={styles.label}>群名</span>
              <input className={styles.input} value={title} placeholder="比如：方案评审群" onChange={(e) => setTitle(e.target.value)} />
            </label>
          )}
        </div>
        <div className={styles.field}>
          <span className={styles.label}>成员（{kind === 'dm' ? '单选' : '可多选'}）</span>
          <div className={styles.pickList}>
            {selectable.map((a) => {
              const on = picked.includes(a.id);
              return (
                <button
                  key={a.id}
                  className={`${styles.pickItem} ${on ? styles.pickItemOn : ''}`}
                  onClick={() => setPicked(kind === 'dm' ? [a.id] : on ? picked.filter((x) => x !== a.id) : [...picked, a.id])}
                >
                  {a.avatar_thumb_blob?.startsWith('preset:') && (
                    <img src={`/preset-avatars/preset-${a.avatar_thumb_blob.slice(7)}.sm.webp`} alt="" />
                  )}
                  <span>{a.name}</span>
                  <span className={styles.pickHandle}>@{a.handle}</span>
                </button>
              );
            })}
            {selectable.length === 0 && <p className={styles.note}>还没有 agent，先去「Agent 与记忆」页建一个。</p>}
          </div>
        </div>
        <div className={styles.row2}>
          <button className={styles.primaryButton} onClick={() => void create()}>
            创建
          </button>
          {msg && <span className={styles.saveMsg}>{msg}</span>}
        </div>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        现有会话（{chats.length}）
      </div>
      {/*
        ★★ v0.21.8：现有会话改成**两栏**（六月：「如果设置页增加大小，现有会话应该可以做成两栏，
        私聊一栏、群聊一栏」）。面板从 880 放大到 1120 之后，单列长列表就浪费了一半宽度。
        ★ 分组顺序：私聊在前（数量多、常用），群聊在后；空组不画标题。
      */}
      {(() => {
        const dms = chats.filter((c) => c.kind === 'dm');
        const groups = chats.filter((c) => c.kind === 'group');
        const card = (c: Chat) => {
          const other = dmPartner(c, agents);
          return (
            <div key={c.id} className={styles.providerCard}>
              <div className={styles.providerHead}>
                <span className={styles.providerName}>{chatDisplayName(c, agents)}</span>
                <span className={styles.badge}>{c.kind === 'dm' ? '私聊' : '群聊'}</span>
                <span className={styles.keyMask}>{c.members.length} 位成员</span>
              </div>
              <div className={styles.providerUrl}>
                {c.rules.speak_policy} · {c.rules.mention_mode} · pool_size={c.rules.pool_size}
              </div>
              <div className={styles.providerActions}>
                <button className={styles.smallButton} onClick={() => setEditing(editing === c.id ? null : c.id)}>
                  {editing === c.id ? '收起' : '编辑'}
                </button>
                <button className={styles.smallButton} onClick={() => void archive(c)}>
                  归档
                </button>
                <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove(c)}>
                  删除
                </button>
              </div>
              {editing === c.id && <ChatEditPanel chat={c} agents={agents} other={other} onDone={() => setMsg('已保存')} />}
            </div>
          );
        };
        return (
          <div className={styles.chatColumns}>
            {/* ★ v0.21.9（DESIGN §4.2）：每栏各自限高，超了自己滚（不设 contain，滚到底要接力） */}
            <div className={`${styles.chatColumn} ${styles.chatColScroll}`}>
              <div className={styles.chatColumnTitle}>私聊（{dms.length}）</div>
              {dms.length === 0 ? <p className={styles.note}>还没有私聊。</p> : dms.map(card)}
            </div>
            <div className={`${styles.chatColumn} ${styles.chatColScroll}`}>
              <div className={styles.chatColumnTitle}>群聊（{groups.length}）</div>
              {groups.length === 0 ? <p className={styles.note}>还没有群聊。</p> : groups.map(card)}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

/**
 * 编辑一个已有会话（v0.11）：名字 / 头像 / 成员。
 *
 * ★ DM 的名字规则和群不一样：DM 显示的是「agent 名 - 自定义标题」，
 *   所以这里的输入框叫「会话备注」，placeholder 也照着说 ——
 *   别让用户以为能把 agent 名字改掉（他改的是备注，agent 名还是那个）。
 */
/**
 * ★ v0.21.8：`ChatEditPanel` **导出**出去，给聊天页的「···」菜单用。
 *
 *   六月的原话：「群聊改头像、拉新 agent 进群还要打开设置页才能做，能不能放进会话里的『···』」。
 *   ★ 为什么是「导出同一个组件」而不是「在 ChatView 里再写一遍」：
 *     头像裁剪 / 改群名 / 加删成员 / DM 备注这四件事各有一套口径
 *     （DM 改的是备注不是 agent 名、加成员要避开已在群的、删成员要确认…），
 *     抄一份出去就是两份会漂的实现 —— 而这轮修的全是「两份实现漂了」的账。
 */
