// 预设头像清单：模型厂商拟人形象（原图在 avatar/，缩略图由 scripts/make-avatar-thumbs.py 生成）
// agent.avatar_thumb_blob 存 `preset:<slug>`，前端据此走静态资源
//
// Created by Zhili
// Executive Produced by June
export interface PresetAvatar {
  slug: string;
  label: string;
  /** 与形象相配的主题色，用于气泡区分与遮挡时的底色 */
  accent: string;
}

export const PRESET_AVATARS: PresetAvatar[] = [
  { slug: 'deepseek', label: 'DeepSeek · 鲸鱼娘', accent: '#4D6BFE' },
  { slug: 'qwen', label: 'Qwen · 古风少女', accent: '#615CED' },
  { slug: 'claude', label: 'Claude · 文学少女', accent: '#D97757' },
  { slug: 'chatgpt', label: 'ChatGPT · 龙娘', accent: '#10A37F' },
  { slug: 'gemini', label: 'Gemini · 猫娘', accent: '#8E75F0' },
  { slug: 'grok', label: 'Grok · 小恶魔', accent: '#4A4A4A' },
  { slug: 'glm', label: 'GLM · 狐狸娘', accent: '#5B7FD4' },
  { slug: 'kimi', label: 'Kimi · 夜曲少女', accent: '#3B5BA9' },
  { slug: 'seed', label: 'Seed · 艺术少女', accent: '#8B5CF6' },
];

export function presetBySlug(slug: string): PresetAvatar | undefined {
  return PRESET_AVATARS.find((p) => p.slug === slug);
}

/** avatar_thumb_blob 是否是预设头像 */
export function isPresetAvatar(avatarThumb: string | null | undefined): boolean {
  return !!avatarThumb && avatarThumb.startsWith('preset:');
}

export function presetSlug(avatarThumb: string | null | undefined): string | null {
  return isPresetAvatar(avatarThumb) ? avatarThumb!.slice('preset:'.length) : null;
}
