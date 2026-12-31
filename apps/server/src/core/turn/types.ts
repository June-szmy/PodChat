// turn 子模块共享类型与常量（R2a 从 core/turn.ts 抽离）
//
// Created by Zhili
// Executive Produced by June
import type { Adapter, Capabilities, ProviderConfig, StreamDebug, ToolCall, ToolSchema } from '../../providers/types.js';
import type { AssembledContext, DiscussionProgress } from '../context.js';
import type { TurnBudget } from '../files.js';
import type { HandoffSink } from '../handoff.js';
import type { ResolvedModel } from '../modeltier.js';
import type { ResidueRecoverReason } from '../residue-recover.js';
import type { Agent, Chat, LoopGuardInfo, MessageBody, Usage } from '../types.js';
import type { BrakeEpoch } from '../brake-control.js';
import type { BudgetLease } from '../daily-budget.js';
import type { GeneratedImageRecord } from '../imagegen.js';

export type { LoopGuardInfo, ResidueRecoverReason };

/** ★ v1.10.0（R2b）：单轮残渣解析恢复执行轨迹 */
export interface ResidueRecoverTrace {
  attempts: number;
  executed: number;
  tools: { name: string; ok: boolean }[];
  outcome: 'ok' | 'rejected' | 'downgraded';
  reason?: ResidueRecoverReason;
  httpStatus?: number;
}
import type { ViewImageState } from '../viewimage.js';
import type { VisionConfig } from '../vision.js';
import type { InlinePlan } from '../visioninline.js';
import type { VisionDecision } from '../visionmode.js';
import type { TurnVideoContext } from '../videoinline.js';
import type { VideoDecision } from '../videomode.js';
import type { ViewVideoState } from '../viewvideo.js';

/** ★ v0.13.4：「这一轮产出了什么」的三态枚举（见 MessageBody.turn_outcome） */
export type TurnOutcome = NonNullable<MessageBody['turn_outcome']>;

/**
 * ★★ v1.1：一轮里最多保留多少字的**思考过程**（`body.reasoning`）。
 *
 *   以前带工具的轮次里，每跳结束都 `reasoning = ''` 直接丢掉 —— 于是「它想了什么」
 *   在真正需要看的那些轮里永远看不到（实测最近 60 条 agent 正文只有 5 条带 reasoning，
 *   而且那 5 条全是不带工具的短轮）。
 *   现在多跳累计、落库，但要有上限：思考是**给人看一眼**的，不是正文，不能无限长。
 *
 *   ★ 2000 字 ≈ 一次中等长度的思考。超过部分截掉并留一句尾注（让人知道不完整）。
 */
export const REASONING_KEEP_CHARS = 2000;

/**
 * ★ v0.15.1：adapter 报上来的 finish_reason 里，哪些算「被输出上限截断」。
 *   `length` 是 OpenAI 规范；`max_tokens` / `max_output_tokens` 是若干供应商的口径。
 *   ★ 只认这个字段，不靠 tokens_out 猜 —— 猜出来的判据换个供应商就假红。
 */
export const TRUNCATED_FINISH = new Set(['length', 'max_tokens', 'max_output_tokens']);

export interface TurnOptions {
  chat: Chat;
  agent: Agent;
  sessionId: string;
  roundToken: string;
  triggerText: string;
  /** ★ v1.13.1（P1）：本轮触发消息 id（用于上下文去重） */
  triggerMessageId?: string;
  /** ★ v1.13.1（P1）：强迫发言等附加到易变 tail 的提示 */
  forcedNotice?: string;
  /** ★ v1.22.7（#6）：群聊多轮讨论进度 */
  discussionProgress?: DiscussionProgress;
  /** 已存在的占位消息 id（orchestrator 预先建好 queued 消息） */
  msgId: string;
  /** ★ v1.11.0（R3a C13）：必填刹车代际，仅由入口同步块捕获并向下透传 */
  brakeEpoch: BrakeEpoch;
  /**
   * ★ v0.20：谁触发的那一轮（'user' / 'external:<agentId>' / 'system:<用途>'）。
   *   只用于给 cost_ledger.trigger_source 归因，不影响任何行为。
   */
  triggerSource?: string;
  attemptIdx?: number;
  signal?: AbortSignal;
  maxToolRounds?: number;
  /** min_speakers 兜底用：这条路不许回 [pass]（回了也当普通文本留档，不折叠） */
  disablePass?: boolean;
  /**
   * ★ v0.19：本轮用哪个模型。orchestrator 在 user turn 开始时解析一次再传进来
   *   （整轮快照，轮内切档不改变当前轮）；单独调用（重试等）不传就现解析。
   */
  model?: ResolvedModel;
  /**
   * ★ v0.19.1：本轮的「模型已判死」闩锁（按 `{provider}::{model}` 记）。
   *   同一个挂掉的省电模型，一轮只撞一次 404；后续跳直接主档并标 latched。
   */
  latched?: Set<string>;
  /**
   * ★★ v0.21.5：手动「续写」—— 上一条回复被上游掐断，让同一个 agent 从断点接着写。
   *
   *   为什么不自动：断流之后重跑要**再付一遍输入的钱**，而且流里可能已经执行过工具，
   *   盲重跑会二次执行（详见 `todo\流中断与自动重试.md`）。所以做成按钮，用户自己决定。
   *   ★ 不做 prefill 续写：OpenAI 兼容端点大多不支持 assistant 前缀，且接出重复段的风险踩过。
   *     这里的做法是把断点附近的原文再喂一遍 + 一句「别重复」，让模型自己接。
   */
  continueFrom?: { text: string; chars: number };
}

export interface TurnResult {
  ok: boolean;
  status: 'done' | 'error' | 'aborted' | 'interrupted';
  text: string;
  usage: Usage | null;
  pass: boolean;
  error?: { code: string; message: string; detail?: string; note?: string; retryAfterMidnightSec?: number };
  /** ★ v1.20.0：多跳中途命中日预算硬闸时记录超限信息（保留已产出可见消息） */
  dailyBudgetExceeded?: { code: string; message: string; retryAfterMidnightSec: number };
  /**
   * ★★ 2026-11-26：这一轮**是不是真的把东西发出去了**（`max_speaks_per_agent` 的口径）。
   *
   *   判据和 `turn.ts` 里那个 `visibleOutput` 同一把尺子：正文 ∪ 表情 ∪ 文件 ∪ 被折叠的全文。
   *
   *   ★ 为什么必须由 `turn.ts` 算好透出来，而不是让调用方看 `text`：
   *     agent 只发表情 / 只发文件时 `result.text === ''`，按正文判会**漏记一次发言**，
   *     于是那个人下一子轮又被抽中 —— 和「表情也算发言」的约定自己打自己（吉米奈评审提的）。
   */
  delivered?: boolean;
  /** ★ debug 面板用：本轮上下文各段占了多少 token（DESIGN §14 P1 提前） */
  contextStats?: {
    segments: { name: string; tokens: number; items?: number; dropped?: number }[];
    budget: { total: number; used: number; ratio: number };
  };
}

/** 带「参数解析成功没有」的工具调用（`args` 只有在 argsOk 时才有意义） */
export type ParsedToolCall = ToolCall & { argsOk: boolean; argsChars: number };

export type ToolOutcome = {
  name: string;
  ok: boolean;
  brief: string;
  result: unknown;
  callId: string;
  modelText: string;
};

export type SentFile = { path: string; name: string; mime: string; bytes: number; data: Buffer };

export type GeneratedImage = GeneratedImageRecord;

export type HopUsage = { modelId: string | null; tokensIn: number; tokensOut: number; tokensCached: number; tokensCacheWrite?: number };

export type TruncationEntry = { finish: string; tokensOut: number; round: number };

export type BadArgCall = { name: string; chars: number };

export type ReviewedImage = { msgId: string; imageIndex: number; mode: string; charged: boolean; at: number };

export type ToolEffect = { name: string; ok: boolean };

export type MarkTurnFn = (msgId: string, label: string, extra?: Record<string, unknown>) => void;

export interface TurnLoopDeps {
  opts: TurnOptions;
  chat: Chat;
  agent: Agent;
  sessionId: string;
  roundToken: string;
  msgId: string;
  adapter: Adapter;
  providerRow: ProviderConfig;
  choice: ResolvedModel;
  altKey: string;
  params: { temperature?: number; top_p?: number; max_tokens?: number; reasoning?: string };
  toolMode: Capabilities['tools'];
  toolsForNative: ToolSchema[] | undefined;
  useNativeToolRole: boolean;
  /** ★ v1.10.0（R2b）：逐 provider 显式开启残渣解析恢复（默认关） */
  residueRecover?: boolean;
  baseToolRounds: number;
  fileBudget: TurnBudget;
  handoff: HandoffSink;
  searchBudget: { used: number; max: number };
  hasImageTurn: boolean;
  visionCfg: VisionConfig;
  visionDecision: VisionDecision;
  visionPlan: InlinePlan | null;
  viewState: ViewImageState;
  inContextImages: Set<string>;
  turnVideo?: TurnVideoContext | null;
  videoDecision?: VideoDecision;
  viewVideoState?: ViewVideoState;
  inContextVideos?: Set<string>;
  controller: AbortController;
  buildCtx: (visionStatus?: Map<string, unknown>, outOfContext?: { msgId: string; imageIndex: number; name?: string }[]) => AssembledContext;
  markTurn: MarkTurnFn;
  /** ★ v1.22.4：仅供单测覆盖 0 输出瞬断退避序列（默认使用 TRANSIENT_RETRY_DELAYS_MS） */
  transientRetryDelaysMs?: readonly number[];
}

export interface TurnLoopState {
  ctx: AssembledContext;
  model: string;
  caps: Capabilities;
  requestParams: { temperature?: number; top_p?: number; max_tokens?: number; reasoning?: string };
  folded: boolean;
  latchedFlag: boolean;
  runtimeFallback: 'model_unavailable' | undefined;
  visionPrepareFailed: number;
  visionRejectDetail: string | undefined;
  text: string;
  spoken: string[];
  spokenBreaks: number[];
  toolsAfterSegment: string[][];
  pendingToolsBeforeFirst: string[];
  reasoning: string;
  thoughtAll: string;
  toolEffects: ToolEffect[];
  usage: Usage | null;
  hopUsages: HopUsage[];
  streamDebug: StreamDebug | null;
  truncations: TruncationEntry[];
  badArgCalls: BadArgCall[];
  reviewed: ReviewedImage[];
  sentFiles: SentFile[];
  generatedImages?: GeneratedImage[];
  chatLeases?: BudgetLease[];
  dailyBudgetExceeded?: { code: string; message: string; retryAfterMidnightSec: number } | null;
  toolRound: number;
  budgetExhausted: boolean;
  selfHealed: string | undefined;
  /** ★ v1.10.0（R2b）：本轮残渣解析恢复轨迹（未触发时为 null） */
  residueRecoverTrace?: ResidueRecoverTrace | null;
  /** ★ v1.20.3：本轮循环守卫熔断/去重留痕 */
  loopGuard?: LoopGuardInfo;
}
