//
// Created by Zhili
// Executive Produced by June
//
// by 知鱼 · v1.14.1 从 AgentsTab.tsx 拆出（纯函数：主档保存 payload 组装 + 省电档状态切换）
// 零 DOM 依赖，可供 Node+tsx 验收脚本直接 import 单测。

import { writeTemperature } from '../../../lib/agentParams.ts';

export interface AgentSaveDraft {
  id?: string;
  name: string;
  handle: string;
  persona: string;
  provider_id: string;
  model_id: string;
  temperature: number | undefined;
  max_tokens: number;
  reasoning: string;
  avatar_thumb_blob: string;
  speak_weight: number;
}

export interface AgentSavePayload {
  name: string;
  handle: string | undefined;
  persona: string;
  provider_id: string | null;
  model_id: string | null;
  avatar_thumb_blob: string | undefined;
  avatar_blob: string | undefined;
  params: Record<string, unknown>;
  speak_weight: number;
}

export interface UtilityTierState {
  utility_provider_id: string | null;
  utility_model_id: string | null;
  utility_reasoning: string | null;
  custom: boolean;
}

export interface UtilityTierPatch {
  utility_provider_id?: string | null;
  utility_model_id?: string | null;
  utility_reasoning?: string | null;
  custom?: boolean;
}

const EMPTY_UTILITY_TIER: UtilityTierState = {
  utility_provider_id: null,
  utility_model_id: null,
  utility_reasoning: null,
  custom: false,
};

function normalizeNullableText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * 组装新建/编辑 Agent 主档提交给 POST/PUT /api/agents 的 payload。
 * - `temperature === undefined` 时不写 `temperature` 键；`0` 保留。
 * - `reasoning` 为空串时省略。
 * - 绝不携带任何 `utility_*` 字段。
 */
export function buildAgentSavePayload(draft: AgentSaveDraft): AgentSavePayload {
  const tempParams = writeTemperature({}, { value: draft.temperature });
  const trimmedReasoning = (draft.reasoning ?? '').trim();
  const avatar = (draft.avatar_thumb_blob ?? '').trim() || undefined;
  return {
    name: draft.name.trim(),
    handle: draft.handle.trim() || undefined,
    persona: draft.persona,
    provider_id: draft.provider_id.trim() || null,
    model_id: draft.model_id.trim() || null,
    avatar_thumb_blob: avatar,
    avatar_blob: avatar,
    params: {
      ...tempParams,
      max_tokens: draft.max_tokens,
      ...(trimmedReasoning ? { reasoning: trimmedReasoning } : {}),
    },
    speak_weight: draft.speak_weight,
  };
}

/**
 * 纯函数计算省电档（utility tier）切换与清空后的无残留状态：
 * - 清空 provider 或 model（空串 / null）时，所有字段归 `null` / `custom: false`；
 * - 切换 provider 且未同时传入新 model 时，自动清空旧 model / reasoning / custom，防跨供应商脏残留。
 */
export function applyUtilityTierSelection(
  current: UtilityTierState,
  patch: UtilityTierPatch,
): UtilityTierState {
  const hasProviderPatch = 'utility_provider_id' in patch;
  const hasModelPatch = 'utility_model_id' in patch;
  const hasReasoningPatch = 'utility_reasoning' in patch;
  const hasCustomPatch = 'custom' in patch;

  const nextProvider = hasProviderPatch
    ? normalizeNullableText(patch.utility_provider_id)
    : current.utility_provider_id;

  if (hasProviderPatch && nextProvider === null) {
    return { ...EMPTY_UTILITY_TIER };
  }

  const providerChanged = hasProviderPatch && nextProvider !== current.utility_provider_id;
  if (providerChanged && !hasModelPatch) {
    return {
      utility_provider_id: nextProvider,
      utility_model_id: null,
      utility_reasoning: null,
      custom: false,
    };
  }

  const nextModel = hasModelPatch
    ? normalizeNullableText(patch.utility_model_id)
    : current.utility_model_id;

  if (hasModelPatch && nextModel === null) {
    return { ...EMPTY_UTILITY_TIER };
  }

  const nextReasoning = hasReasoningPatch
    ? normalizeNullableText(patch.utility_reasoning)
    : providerChanged
      ? null
      : current.utility_reasoning;

  const nextCustom = hasCustomPatch
    ? Boolean(patch.custom)
    : providerChanged
      ? false
      : current.custom;

  return {
    utility_provider_id: nextProvider,
    utility_model_id: nextModel,
    utility_reasoning: nextReasoning,
    custom: nextCustom,
  };
}
