// v0.21 识图档位解析：配置档 + 模型视觉 + adapter 能力 + VLM 可用 → 本 turn 生效档
//
// ★ 纯函数，不碰网络/数据库 —— 验收直接 import 跑断言（照 v0.19 resolveModel 的规矩）。
// ★ 「能看」是两件事同时成立：模型勾了 supports_vision=1 **且** adapter 会发 image part。
//   只看模型列会重演「配了不生效」：勾了 1，adapter 不会转 part，图根本没发出去。
//
// Created by Zhili
// Executive Produced by June

export type VisionMode = 'off' | 'vlm' | 'self' | 'both';

/** 模型视觉能力三态：没勾 / 没配对 = 按 no 处理 */
export type ModelVision = 'yes' | 'no' | 'unknown';

/** turn 级回退原因（图级原因在 body.vision.dropped[].reason） */
export type VisionFallback = 'no_vision_vlm' | 'no_vision_off' | 'vlm_unavailable' | 'vlm_failed';

/** ★ 图级命运（占位文案按它分叉；reason 拆细是为了不说谎） */
export type VisionDropReason =
  | 'over_size'
  | 'over_count'
  | 'over_bytes'
  | 'unsupported_format'
  | 'rejected'
  | 'expired'
  /**
   * ★ v0.21.14：**这张图在「有图的轮次窗口」里，但没进 L1 原文窗**。
   *
   *   典型场景（2026-11-27 现场）：发图 → 滚动摘要把带图那条划到锚点之前 →
   *   下一轮追问时图既不在 `picked` 里、也不再有 `expired` 记录（选图压根没遍历到它）。
   *   `expired` 表示「轮次窗口外」；这个值表示「窗口内、但滑出了上下文」—— 两者不能混。
   */
  | 'out_of_context'
  | 'no_vision'
  | 'vlm_failed'
  | 'describe_unavailable'
  | 'no_config'
  | 'off';

export interface VisionDecision {
  /** 本 turn 实际生效档（界面显示它，不显示配置档） */
  effective: VisionMode;
  /** 「这个 agent 能不能看原图」：modelCapable==='yes' && adapterSupportsImage */
  capable: boolean;
  /** 由配置档/能力回退出来的原因；没有就不写 */
  fallback?: VisionFallback;
}

export const VISION_MODES: VisionMode[] = ['off', 'vlm', 'self', 'both'];

export function isVisionMode(v: unknown): v is VisionMode {
  return typeof v === 'string' && (VISION_MODES as string[]).includes(v);
}

/**
 * 解析本 turn 的生效档。
 *
 * | 配置 | 能看 | VLM | 生效 | fallback |
 * |---|---|---|---|---|
 * | off  | * | * | off | — |
 * | vlm  | * | 是 | vlm | — |
 * | vlm  | * | 否 | off | vlm_unavailable |
 * | self | 是 | * | self | — |
 * | self | 否 | 是 | vlm | no_vision_vlm |
 * | self | 否 | 否 | off | no_vision_off |
 * | both | 是 | 是 | both | — |
 * | both | 是 | 否 | self | vlm_unavailable |
 * | both | 否 | 是 | vlm | no_vision_vlm |
 * | both | 否 | 否 | off | no_vision_off |
 */
export function resolveVisionMode(args: {
  mode: VisionMode;
  modelCapable: ModelVision;
  adapterSupportsImage: boolean;
  vlmReady: boolean;
}): VisionDecision {
  const { mode, modelCapable, adapterSupportsImage, vlmReady } = args;
  const capable = modelCapable === 'yes' && adapterSupportsImage;

  switch (mode) {
    case 'off':
      return { effective: 'off', capable };
    case 'vlm':
      return vlmReady ? { effective: 'vlm', capable } : { effective: 'off', capable, fallback: 'vlm_unavailable' };
    case 'self':
      if (capable) return { effective: 'self', capable };
      return vlmReady
        ? { effective: 'vlm', capable, fallback: 'no_vision_vlm' }
        : { effective: 'off', capable, fallback: 'no_vision_off' };
    case 'both':
      if (capable) return vlmReady ? { effective: 'both', capable } : { effective: 'self', capable, fallback: 'vlm_unavailable' };
      return vlmReady
        ? { effective: 'vlm', capable, fallback: 'no_vision_vlm' }
        : { effective: 'off', capable, fallback: 'no_vision_off' };
    default:
      // 非法值（库被手改）一律当 off，和 resolveModel 的 bad_tier 不同：识图关掉最安全
      return { effective: 'off', capable };
  }
}

/** 这个档会带原图吗（self/both 且能看） */
export function modeShipsImages(effective: VisionMode, capable: boolean): boolean {
  return capable && (effective === 'self' || effective === 'both');
}
