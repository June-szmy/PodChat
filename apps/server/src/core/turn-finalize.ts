// turn.ts 终态收束辅助：残渣审计、trace/raw_tail 组装、turnMetaBody 辅助与完结广播（v1.21.0 批 3B）
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import type { StreamDebug } from '../providers/types.js';
import { logResidueAudit } from './audit.js';
import { emit } from './bus.js';
import { emitUnread } from './unread-events.js';
import type { AssembledContext } from './context.js';
import { realProducedText } from './continuepoint.js';
import { costForCall } from './cost.js';
import { toMessageDtoForWire } from './dto.js';
import type { ResolvedModel } from './modeltier.js';
import { getMessage, patchSessionStats } from './repo.js';
import { RESIDUE_ALERT_STREAK, streakAfter } from './residue.js';
import { bumpStickerUse, findStickerRefsInText } from './stickers.js';
import { describeStreamDebug } from './turn/stream-hop.js';
import type {
  BadArgCall,
  ResidueRecoverTrace,
  SentFile,
  TruncationEntry,
  TurnOutcome,
  TurnResult,
} from './turn/types.js';
import type { Agent, Usage } from './types.js';

/**
 * 连续残渣计数（键 = `chatId:agentId`，值 = 连续次数）。
 * 进程内、重启清零；正常回复会把该键删掉。
 */
const residueStreakMap = new Map<string, number>();

export function safeJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {};
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 前 N 个 user turn 的 roundToken —— 图/视频「活几轮」的窗口。
 */
export function findPrevUserRoundTokens(
  chatId: string,
  currentRoundToken: string,
  turns: number,
  sessionId?: string,
): string[] {
  const want = Math.max(0, Math.min(2, Math.floor(turns)));
  if (want === 0) return [];
  try {
    const where = ["chat_id = ?", 'deleted = 0', "sender_kind = 'user'", "kind <> 'pass'"];
    const params: unknown[] = [chatId];
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }
    const rows = getDb()
      .prepare(`SELECT round_token FROM messages WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT 200`)
      .all(...(params as never[])) as { round_token: string | null }[];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const t = r.round_token;
      if (!t || t === currentRoundToken || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
      if (out.length >= want) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** 粗略成本估算（price 在 models 表里；没配价时返回 0 且账本标 unpriced） */
export function estimateCost(
  tokensIn: number,
  tokensOut: number,
  providerId: string | null,
  modelId: string | null,
  cached = 0,
  cacheWrite = 0,
): number {
  const c = costForCall(providerId, modelId, tokensIn, tokensOut, { cached, cacheWrite });
  return c ?? 0;
}

/** 连续残渣计数更新与审计落盘 */
export function recordResidueAudit(args: {
  chatId: string;
  agent: Agent;
  msgId: string;
  model: string;
  residueCut: { marker: string; dropped: number; preview: string } | null | undefined;
  residueRecoverTrace: ResidueRecoverTrace | null;
}): { residueStreak: number } {
  const { chatId, agent, msgId, model, residueCut, residueRecoverTrace } = args;
  const residueKey = `${chatId}:${agent.id}`;
  const residueHit = !!residueCut || !!residueRecoverTrace;
  const residueStreak = streakAfter(residueStreakMap.get(residueKey) ?? 0, residueHit);
  if (residueHit) residueStreakMap.set(residueKey, residueStreak);
  else residueStreakMap.delete(residueKey);

  if (residueStreak === RESIDUE_ALERT_STREAK) {
    // eslint-disable-next-line no-console
    console.warn(
      `[residue] 连续 ${residueStreak} 次把工具调用当正文 chat=${chatId} agent=${agent.name}(${agent.id}) marker=${residueCut?.marker ?? 'recovered'}`,
    );
    logResidueAudit({
      ts: Date.now(),
      op: 'residue_alert',
      chatId,
      agentId: agent.id,
      turnId: msgId,
      providerId: agent.provider_id,
      model,
      streak: residueStreak,
      ...(residueCut?.marker ? { marker: residueCut.marker } : {}),
    });
  }
  if (residueRecoverTrace) {
    logResidueAudit({
      ts: Date.now(),
      op: 'residue_recover',
      chatId,
      agentId: agent.id,
      turnId: msgId,
      providerId: agent.provider_id,
      model,
      streak: residueStreak,
      outcome: residueRecoverTrace.outcome,
      ...(residueRecoverTrace.reason ? { reason: residueRecoverTrace.reason } : {}),
      ...(residueRecoverTrace.httpStatus !== undefined ? { httpStatus: residueRecoverTrace.httpStatus } : {}),
      tools: residueRecoverTrace.tools,
    });
  }
  return { residueStreak };
}

/** 填充 turnMetaBody 的 error / tier / self_healed / truncated / bad_args / sticker_uses */
export function populateTurnMetaAux(
  turnMetaBody: Record<string, unknown>,
  args: {
    text: string;
    agentId: string;
    error?: TurnResult['error'];
    choice: ResolvedModel;
    model: string;
    tierFallback: ResolvedModel['fallback'] | 'no_tools';
    runtimeFallback: 'model_unavailable' | undefined;
    latchedFlag: boolean;
    useAltReasoning: boolean;
    effectiveReasoning: string | undefined;
    selfHealed: string | undefined;
    outcome: TurnOutcome | undefined;
    forcedPass: boolean;
    trimmedInfo: { filePath: string; chars: number; charsKept: number } | null;
    truncations: TruncationEntry[];
    badArgCalls: BadArgCall[];
  },
): void {
  const {
    text,
    agentId,
    error,
    choice,
    model,
    tierFallback,
    runtimeFallback,
    latchedFlag,
    useAltReasoning,
    effectiveReasoning,
    selfHealed,
    outcome,
    forcedPass,
    trimmedInfo,
    truncations,
    badArgCalls,
  } = args;

  if (error) {
    const chars = realProducedText({ text }).trim().length;
    turnMetaBody.error = {
      code: error.code,
      message: error.message,
      ...(error.detail ? { detail: error.detail } : {}),
      ...(error.note ? { note: error.note } : {}),
      chars,
      partial: chars > 0 || undefined,
    };
  }

  if (choice.tier === 'alt' || tierFallback || runtimeFallback) {
    turnMetaBody.tier = {
      tier: choice.tier,
      model,
      ...(tierFallback ? { fallback: tierFallback } : {}),
      ...(runtimeFallback ? { runtime_fallback: runtimeFallback } : {}),
      ...(latchedFlag ? { latched: true } : {}),
      ...(useAltReasoning && effectiveReasoning ? { reasoning: effectiveReasoning } : {}),
    };
  }

  if (selfHealed) turnMetaBody.self_healed = selfHealed;
  if (outcome) turnMetaBody.turn_outcome = outcome;
  if (forcedPass) turnMetaBody.pass_forced = true;
  if (trimmedInfo) turnMetaBody.trimmed = trimmedInfo;

  if (truncations.length > 0) {
    turnMetaBody.truncated = {
      finish: truncations[0]!.finish,
      tokens_out: truncations[truncations.length - 1]!.tokensOut || undefined,
      text_chars: text.length,
      rounds: truncations[0]!.round,
      broke_tool_args: badArgCalls.length > 0 || undefined,
    };
  }
  if (badArgCalls.length > 0) turnMetaBody.bad_args = badArgCalls;

  try {
    const refs = findStickerRefsInText(text, agentId);
    if (refs.length > 0) {
      for (const r of refs) bumpStickerUse(r.id);
      turnMetaBody.sticker_uses = refs.map((r) => r.label);
    }
  } catch {
    /* 表情库坏了不该影响这一轮的正文落库 */
  }
}

/** 组装 noop_with_trace / empty_completion / pass / 残渣降级 / 日预算超限的 trace 与 raw_tail */
export function buildOutcomeTrace(args: {
  outcome: TurnOutcome | undefined;
  forcedPass: boolean;
  sentFiles: SentFile[];
  generatedImages: { msgId: string; blob: string; name: string; modelKey: string }[];
  succeededTools: string[];
  failedTools: string[];
  budgetExhausted: boolean;
  selfHealed: string | undefined;
  latency: number;
  usage: Usage | null;
  truncations: TruncationEntry[];
  streamDebug: StreamDebug | null;
  residueRecoverTrace: ResidueRecoverTrace | null;
  dailyBudgetExceeded: { code: string; message: string; retryAfterMidnightSec: number } | null | undefined;
  status: TurnResult['status'];
}): { trace?: string; raw_tail?: Record<string, unknown> } {
  const {
    outcome,
    forcedPass,
    sentFiles,
    generatedImages,
    succeededTools,
    failedTools,
    budgetExhausted,
    selfHealed,
    latency,
    usage,
    truncations,
    streamDebug,
    residueRecoverTrace,
    dailyBudgetExceeded,
    status,
  } = args;

  let trace: string | undefined;
  let raw_tail: Record<string, unknown> | undefined;

  if (outcome === 'noop_with_trace') {
    const parts: string[] = [];
    if (sentFiles.length) parts.push(`发了 ${sentFiles.map((f) => f.name).join('、')}`);
    if (generatedImages.length) parts.push(`生成了 ${generatedImages.length} 张图片`);
    if (succeededTools.length) parts.push(`调用了 ${succeededTools.join('、')}`);
    trace =
      `这轮没说话，但${parts.join('；')}` +
      `${budgetExhausted ? '（工具轮数用完，模型还想继续调，已提示它直接回答）' : ''}` +
      `${selfHealed ? '（已催过一次要正文，模型仍然没给）' : ''}`;
  } else if (outcome === 'empty_completion') {
    const spent = `${(latency / 1000).toFixed(1)}s`;
    const zeroHint =
      '（等待 ' + spent + '，输出 ' + (usage?.tokens_out ?? 0) + ' token，输入 ' + (usage?.tokens_in ?? 0) + ' token）';
    trace = truncations.length
      ? `这轮没有产出：输出撞到上限被截断（finish=${truncations[0]!.finish}，tokens_out=${truncations[truncations.length - 1]!.tokensOut}）——不是模型不想说话`
      : failedTools.length
        ? `这轮没有产出：工具都失败了（${failedTools.join('、')}）${zeroHint}`
        : `这轮没有产出：模型返回了空内容${zeroHint}`;

    if (streamDebug) {
      raw_tail = {
        ...streamDebug,
        summary: describeStreamDebug(streamDebug),
      };
    }
  } else if (outcome === 'pass') {
    trace = forcedPass
      ? '模型回了 [pass]，但本群 agent_can_pass=false；已按「这轮不说话」折叠。'
      : '这轮选择不说话';
  }

  if (residueRecoverTrace?.outcome === 'downgraded') {
    const downgradeHint = `残渣恢复回灌被网关拒绝（HTTP ${residueRecoverTrace.httpStatus ?? 400}），已切净留痕，未重试`;
    trace = trace ? `${trace}（${downgradeHint}）` : downgradeHint;
  }
  if (dailyBudgetExceeded && status === 'done') {
    const bHint = `日预算已达上限（${dailyBudgetExceeded.message}，约 ${Math.ceil(dailyBudgetExceeded.retryAfterMidnightSec / 60)} 分钟后重置），已保留本轮已产出内容并提前结束`;
    trace = trace ? `${trace}（${bHint}）` : bHint;
  }

  return {
    ...(trace !== undefined ? { trace } : {}),
    ...(raw_tail !== undefined ? { raw_tail } : {}),
  };
}

/** 写入 session.stats_json.ctxLast 并广播 message / message_status / stream_end */
export function emitTurnCompletionAndCtxLast(args: {
  chatId: string;
  sessionId: string;
  msgId: string;
  agentId: string;
  model: string;
  ctx: AssembledContext;
  finalStatus: TurnResult['status'];
  finalUsage: Usage;
  error?: TurnResult['error'];
}): void {
  const { chatId, sessionId, msgId, agentId, model, ctx, finalStatus, finalUsage, error } = args;
  const msg = getMessage(msgId);
  if (msg) {
    const staticText = ctx.staticText ?? '';
    patchSessionStats(sessionId, {
      ctxLast: {
        msgId,
        at: Date.now(),
        segments: ctx.stats,
        budget: ctx.budget,
        agentId,
        model,
        staticText: staticText.slice(0, 6000),
        segmentHashes: ctx.segmentHashes,
        skeletonChars: ctx.skeletonChars ?? 0,
        skeletonDropped: ctx.skeletonDropped ?? 0,
      },
    });
    emit({ t: 'message', chatId, msg: toMessageDtoForWire(msg)! });
  }
  emit({
    t: 'message_status',
    chatId,
    msgId,
    status: finalStatus === 'aborted' ? 'aborted' : finalStatus === 'error' ? 'error' : 'done',
    reason: error?.message,
  });
  emit({ t: 'stream_end', chatId, msgId, usage: finalUsage });
  emitUnread(chatId);
}
