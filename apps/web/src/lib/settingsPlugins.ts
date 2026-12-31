// 设置页 · 「插件」纯逻辑模块（注册表 / 搜索过滤 / 判别联合状态判定 / 请求代次防竞态）
// ★ v1.22.8 by 知鱼：零 React / DOM 依赖，Node 验收脚本可直接 import。
//
// Created by Zhili
// Executive Produced by June

export type PluginId = 'vision' | 'imagegen' | 'video' | 'search';
export type PluginDotState = 'active' | 'warning' | 'off' | 'error';

export interface PluginStatusSummary {
  state: PluginDotState;
  label: string;
}

export interface SettingsPluginMeta {
  id: PluginId;
  name: string;
  desc: string;
  keywords: readonly string[];
}

export interface VisionPluginPayload {
  config?: { mode?: string } | null;
  ready?: boolean;
}

export interface ImageGenPluginPayload {
  config?: { enabled?: boolean } | null;
  ready?: boolean;
  vaultLocked?: boolean;
}

export interface VideoPluginPayload {
  config?: { mode?: string } | null;
  ready?: boolean;
  vaultLocked?: boolean;
}

export interface SearchPluginPayload {
  config?: { enabled?: boolean; fetchMode?: string } | null;
  searchReady?: boolean;
  fetchReady?: boolean;
}

export type PluginStatusInput =
  | { id: 'vision'; ok: true; data: VisionPluginPayload }
  | { id: 'imagegen'; ok: true; data: ImageGenPluginPayload }
  | { id: 'video'; ok: true; data: VideoPluginPayload }
  | { id: 'search'; ok: true; data: SearchPluginPayload }
  | { id: PluginId; ok: false; error?: string };

export const SETTINGS_PLUGINS: readonly SettingsPluginMeta[] = [
  {
    id: 'vision',
    name: '识图',
    desc: '让模型看懂图片与截图',
    keywords: ['vision', 'vlm', 'ocr', 'image', '图片', '视觉', '看图', '截图', 'gif'],
  },
  {
    id: 'imagegen',
    name: '生图',
    desc: '对话中调用模型生成图片',
    keywords: ['imagegen', 'image-gen', 'draw', '画图', '绘图', '作图', '生成图片'],
  },
  {
    id: 'video',
    name: '视频理解',
    desc: '关键帧抽帧与视频内容分析',
    keywords: ['video', 'clip', 'keyframe', '视频', '抽帧', '动图', 'gif'],
  },
  {
    id: 'search',
    name: '联网搜索',
    desc: '实时网页搜索与本地页面抓取',
    keywords: ['search', 'web', 'fetch', '联网', '搜索', '网页', '抓取'],
  },
];

export function filterPlugins(
  plugins: readonly SettingsPluginMeta[],
  query: string,
): SettingsPluginMeta[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...plugins];
  const terms = normalized.split(/\s+/).filter(Boolean);
  return plugins.filter((p) => {
    const haystack = [p.id, p.name, p.desc, ...p.keywords].join(' ').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function derivePluginStatus(input: PluginStatusInput): PluginStatusSummary {
  if (!input.ok) {
    return { state: 'error', label: '状态获取失败' };
  }

  switch (input.id) {
    case 'vision': {
      const mode = input.data?.config?.mode;
      if (mode === 'self') {
        return { state: 'active', label: '模型直传' };
      }
      if (mode === 'vlm' || mode === 'both') {
        return input.data?.ready === true
          ? { state: 'active', label: '已就绪' }
          : { state: 'warning', label: '需配识图模型' };
      }
      return { state: 'off', label: '已关闭' };
    }
    case 'imagegen': {
      const cfg = input.data?.config;
      if (!cfg || !cfg.enabled) {
        return { state: 'off', label: '已关闭' };
      }
      if (input.data?.ready === true) {
        return { state: 'active', label: '已就绪' };
      }
      return {
        state: 'warning',
        label: input.data?.vaultLocked ? '凭据库锁定' : '需配可用候选',
      };
    }
    case 'video': {
      const mode = input.data?.config?.mode;
      if (mode === 'self') {
        return { state: 'active', label: '模型直传' };
      }
      if (mode === 'vlm' || mode === 'both') {
        if (input.data?.ready === true) {
          return { state: 'active', label: '已就绪' };
        }
        return {
          state: 'warning',
          label: input.data?.vaultLocked ? '凭据库锁定' : '需配视频模型',
        };
      }
      return { state: 'off', label: '已关闭' };
    }
    case 'search': {
      const cfg = input.data?.config;
      if (!cfg || !cfg.enabled) {
        return { state: 'off', label: '已关闭' };
      }
      if (input.data?.searchReady === true) {
        return { state: 'active', label: '已就绪' };
      }
      if (cfg.fetchMode === 'local' && input.data?.fetchReady === true) {
        return { state: 'warning', label: '仅本地抓取就绪' };
      }
      return { state: 'warning', label: '需配搜索供应商' };
    }
  }
}

export interface PluginStatusStore {
  reqSeq: Record<PluginId, number>;
  status: Partial<Record<PluginId, PluginStatusSummary>>;
}

export function createPluginStatusStore(): PluginStatusStore {
  return {
    reqSeq: {
      vision: 0,
      imagegen: 0,
      video: 0,
      search: 0,
    },
    status: {},
  };
}

export function beginPluginRequest(
  store: PluginStatusStore,
  id: PluginId,
): { store: PluginStatusStore; reqId: number } {
  const reqId = (store.reqSeq[id] ?? 0) + 1;
  return {
    reqId,
    store: {
      reqSeq: {
        ...store.reqSeq,
        [id]: reqId,
      },
      status: { ...store.status },
    },
  };
}

export function applyPluginResponse(
  store: PluginStatusStore,
  id: PluginId,
  reqId: number,
  input: PluginStatusInput,
): { store: PluginStatusStore; applied: boolean } {
  if (reqId !== store.reqSeq[id]) {
    return { store, applied: false };
  }
  const summary = derivePluginStatus(input);
  return {
    applied: true,
    store: {
      reqSeq: { ...store.reqSeq },
      status: {
        ...store.status,
        [id]: summary,
      },
    },
  };
}
