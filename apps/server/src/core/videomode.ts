// v1.21.0 视频理解档位解析：配置档 + 模型视频/视觉能力 + adapter 能力 + VLM 可用 → 本 turn 生效档
//
// ★ 纯函数，不碰网络/数据库 —— 验收直接 import 跑断言（对齐 visionmode.ts）。
// ★ 严格遵守 DESIGN-20261229-video-understanding-draft.md §3.3 13 行真值表（方案 A）与 10 行子表（方案 B）。
//
// Created by Zhili
// Executive Produced by June

export type VideoMode = 'off' | 'vlm' | 'self' | 'both';

export type VideoDelivery = 'native' | 'keyframes' | 'none';

export type VideoFallback =
  | 'native_to_keyframes'
  | 'no_video_vlm'
  | 'no_video_off'
  | 'vlm_unavailable'
  | 'vlm_failed';

export type VideoDropReason =
  | 'over_size'
  | 'over_count'
  | 'over_bytes'
  | 'unsupported_format'
  | 'no_keyframes'
  | 'expired'
  | 'out_of_context'
  | 'no_video'
  | 'vlm_failed'
  | 'describe_unavailable'
  | 'no_config'
  | 'vault_locked'
  | 'budget_exceeded'
  | 'off';

export interface ResolveVideoModeInput {
  mode: string;
  supportsVideo: boolean;
  adapterVideoParts: boolean;
  supportsVision: boolean;
  adapterImageParts: boolean;
  vlmReady: boolean;
  /** 方案 A（默认 true）：self/both 优先原生视频直传；方案 B（false）：self/both 仅走关键帧 */
  nativeInSelf?: boolean;
  /** 可选：视频是否已有预抽关键帧（默认 true，供预检与无帧判断复用） */
  hasKeyframes?: boolean;
}

export interface VideoDecision {
  effective: VideoMode;
  delivery: VideoDelivery;
  fallback: VideoFallback | null;
  capable: boolean;
  nativeCapable: boolean;
  keyframeCapable: boolean;
}

export const VIDEO_MODES: VideoMode[] = ['off', 'vlm', 'self', 'both'];

export function isVideoMode(v: unknown): v is VideoMode {
  return typeof v === 'string' && (VIDEO_MODES as string[]).includes(v);
}

/**
 * 解析本 turn 视频理解生效档（DESIGN §3.3 13 行真值表）。
 *
 * | 配置 mode | nativeCapable | keyframeCapable | vlmReady | effective | delivery  | fallback            |
 * |-----------|---------------|-----------------|----------|-----------|-----------|---------------------|
 * | off       | *             | *               | *        | off       | none      | null                |
 * | vlm       | *             | *               | true     | vlm       | none      | null                |
 * | vlm       | *             | *               | false    | off       | none      | vlm_unavailable     |
 * | self      | true          | *               | *        | self      | native    | null                |
 * | self      | false         | true            | *        | self      | keyframes | native_to_keyframes* |
 * | self      | false         | false           | true     | vlm       | none      | no_video_vlm        |
 * | self      | false         | false           | false    | off       | none      | no_video_off        |
 * | both      | true          | *               | true     | both      | native    | null                |
 * | both      | true          | *               | false    | self      | native    | vlm_unavailable     |
 * | both      | false         | true            | true     | both      | keyframes | native_to_keyframes* |
 * | both      | false         | true            | false    | self      | keyframes | vlm_unavailable     |
 * | both      | false         | false           | true     | vlm       | none      | no_video_vlm        |
 * | both      | false         | false           | false    | off       | none      | no_video_off        |
 *
 * * 注：仅当 nativeInSelf === true（方案 A）时标 'native_to_keyframes'；方案 B（nativeInSelf === false）下为 null。
 */
export function resolveVideoMode(input: ResolveVideoModeInput): VideoDecision {
  const nativeInSelf = input.nativeInSelf ?? true;
  const hasKeyframes = input.hasKeyframes ?? true;
  const nativeCapable = Boolean(nativeInSelf && input.supportsVideo && input.adapterVideoParts);
  const keyframeCapable = Boolean(input.supportsVision && input.adapterImageParts && hasKeyframes);
  const capable = nativeCapable || keyframeCapable;
  const vlmReady = Boolean(input.vlmReady);

  if (!isVideoMode(input.mode) || input.mode === 'off') {
    return { effective: 'off', delivery: 'none', fallback: null, capable, nativeCapable, keyframeCapable };
  }

  if (input.mode === 'vlm') {
    return vlmReady
      ? { effective: 'vlm', delivery: 'none', fallback: null, capable, nativeCapable, keyframeCapable }
      : { effective: 'off', delivery: 'none', fallback: 'vlm_unavailable', capable, nativeCapable, keyframeCapable };
  }

  if (input.mode === 'self') {
    if (nativeCapable) {
      return { effective: 'self', delivery: 'native', fallback: null, capable, nativeCapable, keyframeCapable };
    }
    if (keyframeCapable) {
      return {
        effective: 'self',
        delivery: 'keyframes',
        fallback: nativeInSelf ? 'native_to_keyframes' : null,
        capable,
        nativeCapable,
        keyframeCapable,
      };
    }
    return vlmReady
      ? { effective: 'vlm', delivery: 'none', fallback: 'no_video_vlm', capable, nativeCapable, keyframeCapable }
      : { effective: 'off', delivery: 'none', fallback: 'no_video_off', capable, nativeCapable, keyframeCapable };
  }

  // mode === 'both'
  if (nativeCapable) {
    return vlmReady
      ? { effective: 'both', delivery: 'native', fallback: null, capable, nativeCapable, keyframeCapable }
      : { effective: 'self', delivery: 'native', fallback: 'vlm_unavailable', capable, nativeCapable, keyframeCapable };
  }
  if (keyframeCapable) {
    return vlmReady
      ? {
          effective: 'both',
          delivery: 'keyframes',
          fallback: nativeInSelf ? 'native_to_keyframes' : null,
          capable,
          nativeCapable,
          keyframeCapable,
        }
      : { effective: 'self', delivery: 'keyframes', fallback: 'vlm_unavailable', capable, nativeCapable, keyframeCapable };
  }
  return vlmReady
    ? { effective: 'vlm', delivery: 'none', fallback: 'no_video_vlm', capable, nativeCapable, keyframeCapable }
    : { effective: 'off', delivery: 'none', fallback: 'no_video_off', capable, nativeCapable, keyframeCapable };
}

/** 该决策是否向会话模型直接递送视频视觉内容（原生或关键帧） */
export function modeShipsVideo(effective: VideoMode, delivery: VideoDelivery): boolean {
  return (effective === 'self' || effective === 'both') && delivery !== 'none';
}
