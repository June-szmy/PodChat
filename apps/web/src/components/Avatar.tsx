// 头像：会话/成员都用同一个组件（40/28/64 三档，DESIGN §16 第 9 条）
//
// Created by Zhili
// Executive Produced by June
import type { Agent, Chat } from '../lib/types.ts';
import styles from './Avatar.module.css';

interface Props {
  agent?: Agent | null;
  chat?: Chat | null;
  size?: number;
  isUser?: boolean;
  name?: string;
  /**
   * 直接给一个缩略图 blob（用户头像走这个）。
   * ★ v0.14.2 之前这里是空的：「我」传了头像也没地方显示 —— 设置页和气泡都只传了 name。
   */
  blob?: string | null;
}

function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  // 中文取最后一个字，英文取首字母
  if (/[\u4e00-\u9fa5]/.test(trimmed)) return trimmed.slice(-1);
  return trimmed.slice(0, 1).toUpperCase();
}

/** 从 id 稳定派生一个色（同一 agent 永远同色） */
function colorOf(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) % 360;
  return `hsl(${h} 62% 52%)`;
}

/** `preset:deepseek` → 静态资源；否则走 /api/blobs */
function resolveAvatarUrl(thumb: string | null | undefined): string | null {
  if (!thumb) return null;
  if (thumb.startsWith('preset:')) return `/preset-avatars/preset-${thumb.slice('preset:'.length)}.thumb.webp`;
  return `/api/blobs/${thumb}?size=thumb`;
}

export function Avatar({ agent, chat, size = 40, isUser, name, blob: blobProp }: Props) {
  const label = isUser ? name ?? '我' : agent?.name ?? chat?.title ?? name ?? '?';
  // ★ 会话自定义头像优先于 agent 头像：DM 里用户换的图以前永远被 agent 的盖掉
  const blob = blobProp ?? chat?.avatar_thumb_blob ?? agent?.avatar_thumb_blob ?? null;
  const url = resolveAvatarUrl(blob);
  const bg = agent?.accent_color ?? (isUser ? '#12B7F5' : colorOf(agent?.id ?? chat?.id ?? label));
  const focus = agent?.avatar_focus ?? '50% 30%';

  return (
    <div
      className={styles.avatar}
      style={{
        width: size,
        height: size,
        background: url ? '#f2f3f5' : bg,
        borderRadius: size >= 64 ? 12 : 8,
        fontSize: Math.round(size * 0.42),
      }}
      title={label}
    >
      {url ? <img src={url} alt={label} style={{ objectPosition: focus }} /> : initials(label)}
    </div>
  );
}
