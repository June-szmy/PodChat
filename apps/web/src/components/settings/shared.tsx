//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 设置页共享：常量、类型、格式函数、store 刷新
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { readTemperature, writeTemperature, parseTemperatureInput, DEFAULT_TEMPERATURE } from '../../lib/agentParams.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import type { GeminiAdcSource, GeminiAuthMode } from './providers/gemini-auth-helpers.ts';
import styles from '../Settings.module.css';

export type Tab =
  | 'profile'
  | 'chats'
  | 'rules'
  | 'agents'
  | 'network'
  | 'plugins'
  | 'data'
  | 'cost'
  | 'security';

export interface SubTabItem<K extends string> {
  key: K;
  label: string;
}

export function SubTabs<K extends string>({
  items,
  active,
  onChange,
  ariaLabel,
}: {
  items: readonly SubTabItem<K>[];
  active: K;
  onChange: (key: K) => void;
  ariaLabel?: string;
}) {
  return (
    <div className={styles.subTabs} role="tablist" aria-label={ariaLabel ?? '二级页签'}>
      {items.map((item) => {
        const selected = item.key === active;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={selected}
            className={`${styles.subTab} ${selected ? styles.subTabActive : ''}`}
            onClick={() => onChange(item.key)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

/** 预设头像（与 apps/server/src/media/presets.ts 一致） */

export const PRESETS = [
  { slug: 'deepseek', label: 'DeepSeek · 鲸鱼娘' },
  { slug: 'qwen', label: 'Qwen · 古风少女' },
  { slug: 'claude', label: 'Claude · 文学少女' },
  { slug: 'chatgpt', label: 'ChatGPT · 龙娘' },
  { slug: 'gemini', label: 'Gemini · 猫娘' },
  { slug: 'grok', label: 'Grok · 小恶魔' },
  { slug: 'glm', label: 'GLM · 狐狸娘' },
  { slug: 'kimi', label: 'Kimi · 夜曲少女' },
  { slug: 'seed', label: 'Seed · 艺术少女' },
];

/** 常见端点的 Base URL 快填（填错 /v1 是最常见的踩坑点） */

export const BASE_URL_PRESETS = [
  { label: 'DeepSeek', kind: 'openai-compat', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'Anthropic（原生）', kind: 'anthropic', url: 'https://api.anthropic.com', model: 'claude-sonnet-4-6' },
  { label: 'Gemini（原生 AI Studio）', kind: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-4-neon' },
  { label: 'Gemini 平台（Google Cloud）', kind: 'gemini', url: 'https://aiplatform.googleapis.com/v1/publishers/google', model: 'gemini-4-hydrogen' },
  { label: 'Gemini（OpenAI 兼容）', kind: 'openai-compat', url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'models/gemini-4-neon' },
  { label: '通义千问（兼容模式）', kind: 'openai-compat', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { label: 'OpenAI', kind: 'openai-compat', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Moonshot / Kimi', kind: 'openai-compat', url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { label: '智谱 GLM', kind: 'openai-compat', url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { label: '硅基流动', kind: 'openai-compat', url: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { label: 'Ollama（本机）', kind: 'ollama', url: 'http://127.0.0.1:11434', model: 'deepseek-r1:7b' },
];


export const PROVIDER_KINDS = [
  { value: 'openai-compat', label: 'openai-compat（绝大多数兼容端点）' },
  { value: 'ollama', label: 'ollama（本机）' },
  { value: 'anthropic', label: 'anthropic（Anthropic 原生 Messages API）' },
  { value: 'gemini', label: 'gemini（Google Gemini 原生 API / Google Cloud）' },
  { value: 'mock', label: 'mock（开发/验收）' },
  { value: 'custom', label: 'custom' },
];

/**
 * ★★ v0.21.8：设置面板改成**可拖大小 + 可最大化**。
 *
 *   六月 2026-11-24：「设置页现在有点小了」「能不能改成可拖动、可最大化？」
 *   以前是写死的 `min(880px, 92vw) × min(680px, 88vh)` —— 在 1440p 上只占半个屏幕，
 *   而 Agent 页那种「左列表 + 右表单」的版式在 880 宽里必然挤。
 *
 *   口径：
 *     · 拖右下角一个把手（**只改大小，不改位置** —— 改成可拖位置会引出「拖出屏幕怎么办」，
 *       而这个面板是模态的，居中就好）
 *     · 双击把手 = 复位到默认大小
 *     · 最大化 = 铺满（留 16px 边），再点回默认大小
 *     · 尺寸存 `localStorage['podchat.settings.size']`，刷新还在
 *     · **夹在 [最小, 视口]**：不夹的话拖到 200 宽会把标签挤成竖排
 */

export const SETTINGS_SIZE_KEY = 'podchat.settings.size';

export const SETTINGS_MIN_W = 720;

export const SETTINGS_MIN_H = 480;


export function readSettingsSize(): { w: number; h: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(SETTINGS_SIZE_KEY) ?? 'null') as { w?: number; h?: number } | null;
    if (!v || !Number.isFinite(v.w) || !Number.isFinite(v.h)) return null;
    return { w: Number(v.w), h: Number(v.h) };
  } catch {
    return null;
  }
}


export async function refreshStore(): Promise<void> {
  // ★ v0.21.18：设置保存后只刷数据。以前这里调 boot()，每存一次设置就多一条 WebSocket
  //   （旧的不关、事件被处理两遍），还会把用户的「将发到 X 段」清掉。
  await useStore.getState().refreshStore();
}

// ---------------------------------------------------------------- 我（用户资料卡）

/**
 * 「我」这个页签（v0.11）。
 *
 * 它回答的是「agent 眼里你是谁」，跟「口令」（解密钥）和「局域网令牌」（鉴权）是三件事。
 * 这段内容会整段进 system prompt 静态段 —— 所以名字和自我介绍都写短一点。
 */

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

// ---------------------------------------------------------------- 供应商



export interface ProviderDraft {
  id?: string;
  label: string;
  kind: string;
  base_url: string;
  api_key: string;
  model_hint?: string;
  /** ★ v1.10.0（R2b）：勾选写入 provider.extra.residueRecover */
  residueRecover: boolean;
  /** 保留 extra_json 中已有的其他键（如 nativeToolRole / headers），避免保存时覆盖丢失 */
  extraBase?: Record<string, unknown>;
  /** ★ v1.15.0：Google Cloud ADC / OAuth2 表单字段（仅 kind==='gemini' 生效） */
  authMode: GeminiAuthMode;
  adcSource: GeminiAdcSource;
  quotaProjectId: string;
  scopesText: string;
  oauthClientEmail: string;
  oauthProjectId: string;
  vertexProject: string;
  vertexRegion: string;
}


export const emptyProvider = (): ProviderDraft => ({
  label: '',
  kind: 'openai-compat',
  base_url: '',
  api_key: '',
  residueRecover: false,
  authMode: 'api_key',
  adcSource: 'env',
  quotaProjectId: '',
  scopesText: '',
  oauthClientEmail: '',
  oauthProjectId: '',
  vertexProject: '',
  vertexRegion: 'global',
});


export interface AgentDraft {
  id?: string;
  name: string;
  handle: string;
  persona: string;
  provider_id: string;
  model_id: string;
  /** ★ v1.4.0：`undefined` = 「不发送」这个参数（不是「没填」）。判据见 `lib/agentParams.ts` */
  temperature: number | undefined;
  max_tokens: number;
  /** ★ v0.19：思考等级（映射到各家 reasoning_effort；空 = 不传，跟模型默认；也允许自定义值） */
  reasoning: string;
  avatar_thumb_blob: string;
  speak_weight: number;
}

/** 思考等级预设：'' = 不传；不在列表里的值走「自定义」输入，原样进 reasoning_effort */

export const REASONING_PRESETS = ['', 'off', 'low', 'medium', 'high'];

export const isReasoningPreset = (v: string) => REASONING_PRESETS.includes(v);

/** ★ v1.4.0：与后端 `repo.ts` 的新建 agent 默认值同一口径（`params_json ?? '{"temperature":0.8,"max_tokens":65536}'`）。
 *  以前这里写 1024，新建表单显示 1024、点保存才变 65536 —— 中途改别的字段保存就会把 1024 写进库。
 *  `accept-max-tokens` 守着这两处不许再漂。 */

export const DEFAULT_AGENT_MAX_TOKENS = 65536;


export function toAgentDraft(a?: Agent | null): AgentDraft {
  /**
   * ★★ v1.4.0：温度走 `readTemperature()`，**不再用 `?? 0.8` 兜底**。
   *   `a?.params?.temperature ?? 0.8` 会把「键不存在」变成 0.8，
   *   而「键不存在」正是用户勾了「不发送」的表达 —— 兜底一写，状态就永远读不回来。
   *   纯函数在 `lib/agentParams.ts`，验收直接 import（`accept-temperature-unset`）。
   */
  const temp = readTemperature(a?.params as Record<string, unknown> | null, { isNew: !a });
  return {
    id: a?.id,
    name: a?.name ?? '',
    handle: a?.handle ?? '',
    persona: a?.persona ?? '',
    provider_id: a?.provider_id ?? '',
    model_id: a?.model_id ?? '',
    temperature: temp.value,
    max_tokens: a?.params?.max_tokens ?? DEFAULT_AGENT_MAX_TOKENS,
    reasoning: ((a?.params?.reasoning as AgentDraft['reasoning']) ?? ''),
    avatar_thumb_blob: a?.avatar_thumb_blob ?? '',
    speak_weight: a?.speak_weight ?? 1,
  };
}

/**
 * ★ v0.19.1：后台用途模型（门控 + 摘要）。
 *   为什么单独一张卡而不是塞进每个 agent：它是**全局**的——一次调用不知道是哪个 agent 触发，
 *   配在 agent 上会变成「谁的回合用谁的」，门控和摘要根本拿不到那个上下文。
 */

export function money(v: number): string {
  if (!v) return '¥0';
  if (v < 0.0001) return `¥${v.toExponential(1)}`;
  if (v < 1) return `¥${v.toFixed(4)}`;
  return `¥${v.toFixed(2)}`;
}


export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}


export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** v0.17.2：pdf 抽取文本缓存（上限 200MB，LRU 淘汰；这里给手动清） */
