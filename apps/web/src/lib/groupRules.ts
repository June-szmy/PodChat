// 群聊节奏与规则共享纯模块（纯 TS，无 React / DOM 依赖，可供前端与 Node 验收脚本直接 import）
//
// Created by Zhili
// Executive Produced by June
import type { Chat, ChatRules } from './types.ts';

export const DISCUSSION_ROUNDS_MIN = 1;
/** 快捷步进器常用上限：>= 8 时禁用 + 按钮，更高轮数请到高级微调 */
export const DISCUSSION_ROUNDS_STEPPER_MAX = 8;
/** 后端 brakes.ts 将 poolBudget 夹在 1..10，故 poolBudget + 1 最大合法可配值为 11 */
export const DISCUSSION_ROUNDS_PATCH_MAX = 11;
export const DISCUSSION_ROUNDS_CONFIG_MAX = DISCUSSION_ROUNDS_PATCH_MAX;
/** 未归一防线（与后端 brakes.ts HARD_MAX_SUBROUNDS = 12 对齐） */
export const DISCUSSION_ROUNDS_HARD_MAX = 12;

// ---------------------------------------------------------------- #5 讨论轮数口径与最小补丁

/**
 * 是否因 max_agent_chain <= 0 阻塞自动接力（不要求 auto_continue === true）：
 * 无论当前 auto_continue 开关与否，只要 pooled 且 max_agent_chain <= 0，
 * 点 + 都会因 chain=0 仍只跑 1 轮且可能误把 inherit 群切 custom，必须在点击前禁用并提示。
 */
export function isChainZeroBlocked(
  r: Pick<ChatRules, 'speak_policy'> & Partial<Pick<ChatRules, 'max_agent_chain'>>,
): boolean {
  return r.speak_policy === 'pooled' && r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0;
}

/**
 * 读回自主讨论轮数（真实生效上限口径，与后端 brakes.ts computeMaxSubRounds 同源，不强夹上限 8）：
 * - speak_policy === 'mention' 或 !auto_continue 或 max_agent_chain <= 0 → 1
 * - 否则 Math.max(1, Math.min(Math.floor(Number(r.maxAutoTurns)) || 1, (Math.floor(Number(r.poolBudget)) || 0) + 1, 12))
 */
export function readDiscussionRounds(
  r: Pick<ChatRules, 'auto_continue' | 'maxAutoTurns' | 'poolBudget'> &
    Partial<Pick<ChatRules, 'speak_policy' | 'max_agent_chain'>>,
): number {
  if (r.speak_policy === 'mention' || !r.auto_continue) return 1;
  if (r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0) return 1;
  const maxTurns = Math.floor(Number(r.maxAutoTurns)) || 1;
  const poolCap = (Math.floor(Number(r.poolBudget)) || 0) + 1;
  return Math.max(DISCUSSION_ROUNDS_MIN, Math.min(maxTurns, poolCap, DISCUSSION_ROUNDS_HARD_MAX));
}

/**
 * 是否为自定义组合：对 pooled + auto_continue=true + chain>0，设 eff = readDiscussionRounds(r)，
 * 当 Number(r.maxAutoTurns) !== eff || Number(r.poolBudget) !== eff - 1 时判 true。
 */
export function isCustomDiscussionCombo(
  r: Pick<ChatRules, 'auto_continue' | 'maxAutoTurns' | 'poolBudget'> &
    Partial<Pick<ChatRules, 'speak_policy' | 'max_agent_chain'>>,
): boolean {
  if (r.speak_policy === 'mention' || !r.auto_continue) return false;
  if (r.max_agent_chain !== undefined && Number(r.max_agent_chain) <= 0) return false;
  const eff = readDiscussionRounds(r);
  return Number(r.maxAutoTurns) !== eff || Number(r.poolBudget) !== eff - 1;
}

/**
 * 构造目标轮数的最小策略补丁（夹取 1..11，无条件携带 rules_mode: 'custom'，
 * 绝不带 safe_mode* / model_tier / summary_mode / round_seed）：
 * - v <= 1 → { rules_mode: 'custom', auto_continue: false }
 * - v >= 2 → { rules_mode: 'custom', auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
 */
export function buildDiscussionRoundsPatch(targetRounds: number): Partial<ChatRules> {
  const v = Math.min(
    DISCUSSION_ROUNDS_PATCH_MAX,
    Math.max(DISCUSSION_ROUNDS_MIN, Math.floor(targetRounds) || 1),
  );
  return v <= 1
    ? { rules_mode: 'custom', auto_continue: false }
    : { rules_mode: 'custom', auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 };
}

/**
 * mention 群点击「切为自动抽人」时的最小策略补丁：
 * 无条件携带 rules_mode: 'custom'，仅兜底 pool_size < 1 → 2、max_speakers_per_round < 1 → 5。
 */
export function buildSwitchToPooledPatch(
  current: Pick<ChatRules, 'pool_size' | 'max_speakers_per_round'>,
): Partial<ChatRules> {
  const patch: Partial<ChatRules> = { rules_mode: 'custom', speak_policy: 'pooled' };
  if (!(Number(current.pool_size) >= 1)) patch.pool_size = 2;
  if (!(Number(current.max_speakers_per_round) >= 1)) patch.max_speakers_per_round = 5;
  return patch;
}

// ---------------------------------------------------------------- 全序版本守卫

/**
 * 规则全序版本比较（Raft term + index 模型）：
 * 先比较 rulesEpoch，再比较 rulesRev；< 0 表示 a 旧于 b，=== 0 表示同版本，> 0 表示 a 新于 b。
 */
export function compareRulesVersion(
  a: { rulesEpoch: number; rulesRev: number },
  b: { rulesEpoch: number; rulesRev: number },
): number {
  return a.rulesEpoch !== b.rulesEpoch ? a.rulesEpoch - b.rulesEpoch : a.rulesRev - b.rulesRev;
}

/**
 * 严格仅合并规则域字段（rules / rulesEpoch / rulesRev），绝不整条替换 chat：
 * 1. 两侧均有 (rulesEpoch, rulesRev)：
 *    - compareRulesVersion(incomingChat, currentChat) <= 0 → 原样返回 currentChat
 *    - compareRulesVersion(incomingChat, currentChat) > 0 → 仅更新 rules / rulesEpoch / rulesRev，
 *      完整保留 currentChat 的 title、avatar、members、archived、pinned、muted 等非规则字段。
 * 2. 任一侧缺失版本（兼容无版本 mock）：退化为仅将 sentPatch 策略键合并进 currentChat.rules。
 */
export function applyIncomingChatRules(
  currentChat: Chat,
  incomingChat: Chat,
  sentPatch?: Partial<ChatRules>,
): Chat {
  if (
    incomingChat.rulesEpoch !== undefined &&
    incomingChat.rulesRev !== undefined &&
    currentChat.rulesEpoch !== undefined &&
    currentChat.rulesRev !== undefined
  ) {
    const cmp = compareRulesVersion(
      { rulesEpoch: incomingChat.rulesEpoch, rulesRev: incomingChat.rulesRev },
      { rulesEpoch: currentChat.rulesEpoch, rulesRev: currentChat.rulesRev },
    );
    if (cmp <= 0) return currentChat;
    return {
      ...currentChat,
      rules: incomingChat.rules,
      rulesEpoch: incomingChat.rulesEpoch,
      rulesRev: incomingChat.rulesRev,
    };
  }
  if (sentPatch) {
    return {
      ...currentChat,
      rules: { ...currentChat.rules, ...sentPatch },
    };
  }
  return currentChat;
}

/**
 * bootstrap 整包全序版本守卫工厂（防跨重启旧实例与同 epoch 慢回包倒退）。
 */
export function createBootstrapGuard() {
  let lastBootstrapEpoch = 0;
  let lastAppliedBootSeq = 0;
  return {
    accept(b: { rulesEpoch?: number }, reqSeq: number): boolean {
      if (typeof b.rulesEpoch === 'number') {
        if (b.rulesEpoch < lastBootstrapEpoch) return false;
        if (b.rulesEpoch > lastBootstrapEpoch) {
          lastBootstrapEpoch = b.rulesEpoch;
          lastAppliedBootSeq = reqSeq;
          return true;
        }
      }
      if (reqSeq < lastAppliedBootSeq) return false;
      lastAppliedBootSeq = reqSeq;
      return true;
    },
    getState() {
      return { lastBootstrapEpoch, lastAppliedBootSeq };
    },
  };
}

/**
 * 合入 bootstrap chats 列表时，取 incomingChat 最新非规则字段，
 * 但对每群 rules / rulesEpoch / rulesRev 单独以 compareRulesVersion 守卫防倒退。
 */
export function mergeBootstrapChats(existingChats: readonly Chat[], incomingChats: Chat[]): Chat[] {
  if (existingChats.length === 0) return incomingChats;
  const existingById = new Map<string, Chat>();
  for (const c of existingChats) existingById.set(c.id, c);
  return incomingChats.map((incomingChat) => {
    const existingChat = existingById.get(incomingChat.id);
    if (
      existingChat &&
      incomingChat.rulesEpoch !== undefined &&
      incomingChat.rulesRev !== undefined &&
      existingChat.rulesEpoch !== undefined &&
      existingChat.rulesRev !== undefined
    ) {
      const cmp = compareRulesVersion(
        { rulesEpoch: incomingChat.rulesEpoch, rulesRev: incomingChat.rulesRev },
        { rulesEpoch: existingChat.rulesEpoch, rulesRev: existingChat.rulesRev },
      );
      if (cmp < 0) {
        return {
          ...incomingChat,
          rules: existingChat.rules,
          rulesEpoch: existingChat.rulesEpoch,
          rulesRev: existingChat.rulesRev,
        };
      }
    }
    return incomingChat;
  });
}

// ---------------------------------------------------------------- 按 chatId 分桶单飞串行队列

export interface RhythmIntent {
  kind: 'rounds' | 'switch_to_pooled';
  targetRounds?: number;
}

export interface RhythmBucketState {
  inFlight: boolean;
  pending: RhythmIntent | null;
  optimisticRounds: number | null;
}

export interface RhythmQueueDeps<TRes = Chat> {
  submit: (chatId: string, intent: RhythmIntent) => Promise<{ res: TRes; sentPatch: Partial<ChatRules> }>;
  onSuccess: (chatId: string, res: TRes, intent: RhythmIntent, sentPatch: Partial<ChatRules>) => void;
  onError: (chatId: string, err: Error, intent: RhythmIntent) => void;
  onStateChange?: (chatId: string) => void;
}

export interface RhythmQueue<TRes = Chat> {
  configure: (deps: RhythmQueueDeps<TRes>) => void;
  enqueue: (chatId: string, intent: RhythmIntent) => void;
  getOptimisticRounds: (chatId: string) => number | null;
  isInFlight: (chatId: string) => boolean;
  hasPending: (chatId: string) => boolean;
  getState: (chatId: string) => Readonly<RhythmBucketState>;
  subscribe: (listener: (chatId: string) => void) => () => void;
  reset: (chatId?: string) => void;
}

const EMPTY_BUCKET: Readonly<RhythmBucketState> = Object.freeze({
  inFlight: false,
  pending: null,
  optimisticRounds: null,
});

/**
 * 按 chatId 分桶的单飞串行队列工厂（纯 TS，可无 UI 单测）：
 * - 每 chatId 独立维护 { inFlight, pending, optimisticRounds }
 * - 首击直发 + in-flight 尾合并（在途期间的新点击覆写 pending，首击回包后补发 1 次最新 pending）
 * - 切群不丢旧群 pending；失败按群回滚 optimisticRounds、清空该群 pending 并触发 onError
 */
export function createRhythmQueue<TRes = Chat>(initialDeps?: RhythmQueueDeps<TRes>): RhythmQueue<TRes> {
  let deps: RhythmQueueDeps<TRes> | undefined = initialDeps;
  const buckets = new Map<string, RhythmBucketState>();
  const listeners = new Set<(chatId: string) => void>();

  const notify = (chatId: string): void => {
    deps?.onStateChange?.(chatId);
    for (const fn of listeners) fn(chatId);
  };

  const getOrCreate = (chatId: string): RhythmBucketState => {
    let b = buckets.get(chatId);
    if (!b) {
      b = { inFlight: false, pending: null, optimisticRounds: null };
      buckets.set(chatId, b);
    }
    return b;
  };

  const drain = (chatId: string): void => {
    const activeDeps = deps;
    const bucket = buckets.get(chatId);
    if (!activeDeps || !bucket || bucket.inFlight || !bucket.pending) return;

    const intent = bucket.pending;
    bucket.pending = null;
    bucket.inFlight = true;
    notify(chatId);

    let reqPromise: Promise<{ res: TRes; sentPatch: Partial<ChatRules> }>;
    try {
      reqPromise = activeDeps.submit(chatId, intent);
    } catch (rawErr) {
      const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
      bucket.inFlight = false;
      bucket.pending = null;
      bucket.optimisticRounds = null;
      activeDeps.onError(chatId, err, intent);
      notify(chatId);
      return;
    }

    reqPromise.then(
      ({ res, sentPatch }) => {
        bucket.inFlight = false;
        activeDeps.onSuccess(chatId, res, intent, sentPatch);
        if (bucket.pending) {
          drain(chatId);
        } else {
          bucket.optimisticRounds = null;
          notify(chatId);
        }
      },
      (rawErr: unknown) => {
        const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
        bucket.inFlight = false;
        bucket.pending = null;
        bucket.optimisticRounds = null;
        activeDeps.onError(chatId, err, intent);
        notify(chatId);
      },
    );
  };

  return {
    configure(nextDeps) {
      deps = nextDeps;
    },
    enqueue(chatId, intent) {
      const bucket = getOrCreate(chatId);
      if (intent.kind === 'rounds' && intent.targetRounds !== undefined) {
        bucket.optimisticRounds = intent.targetRounds;
      }
      bucket.pending = intent;
      notify(chatId);
      if (!bucket.inFlight) {
        drain(chatId);
      }
    },
    getOptimisticRounds(chatId) {
      return buckets.get(chatId)?.optimisticRounds ?? null;
    },
    isInFlight(chatId) {
      return buckets.get(chatId)?.inFlight ?? false;
    },
    hasPending(chatId) {
      return buckets.get(chatId)?.pending !== null && buckets.get(chatId)?.pending !== undefined;
    },
    getState(chatId) {
      return buckets.get(chatId) ?? EMPTY_BUCKET;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset(chatId) {
      if (chatId !== undefined) {
        buckets.delete(chatId);
        notify(chatId);
      } else {
        buckets.clear();
      }
    },
  };
}

/** 模块级默认单例（供前端组件在切群 / 关菜单期间共享按群队列） */
export const rhythmQueue: RhythmQueue<Chat> = createRhythmQueue<Chat>();

// ---------------------------------------------------------------- #7 场景预设与脏键守卫

export type RulePresetId = 'quiet' | 'casual' | 'brainstorm' | 'custom';

export interface RulePresetDef {
  id: RulePresetId;
  label: string;
  description: string;
  patch?: Partial<ChatRules>;
}

export const RULE_PRESETS: readonly RulePresetDef[] = [
  {
    id: 'quiet',
    label: '安静点名',
    description: '只在你 @ 时回应，不自动接力',
    patch: { speak_policy: 'mention', auto_continue: false },
  },
  {
    id: 'casual',
    label: '自然闲聊',
    description: '每次抽 2 人，最多连聊 3 轮，没话可跳过',
    patch: {
      speak_policy: 'pooled',
      pool_size: 2,
      auto_continue: true,
      maxAutoTurns: 3,
      poolBudget: 2,
      agent_can_pass: true,
    },
  },
  {
    id: 'brainstorm',
    label: '群策讨论',
    description: '每次抽 3 人，最多连聊 5 轮，尽量都发言',
    patch: {
      speak_policy: 'pooled',
      pool_size: 3,
      auto_continue: true,
      maxAutoTurns: 5,
      poolBudget: 4,
      agent_can_pass: false,
    },
  },
  {
    id: 'custom',
    label: '自定义',
    description: '已自定义基础参数',
  },
] as const;

export function detectRulePreset(r: ChatRules): RulePresetId {
  if (r.speak_policy === 'mention' && r.auto_continue === false) return 'quiet';
  if (
    r.speak_policy === 'pooled' &&
    r.pool_size === 2 &&
    r.auto_continue === true &&
    r.maxAutoTurns === 3 &&
    r.poolBudget === 2 &&
    r.agent_can_pass === true
  ) {
    return 'casual';
  }
  if (
    r.speak_policy === 'pooled' &&
    r.pool_size === 3 &&
    r.auto_continue === true &&
    r.maxAutoTurns === 5 &&
    r.poolBudget === 4 &&
    r.agent_can_pass === false
  ) {
    return 'brainstorm';
  }
  return 'custom';
}

export function applyRulePreset(
  base: ChatRules,
  preset: Exclude<RulePresetId, 'custom'>,
): { next: ChatRules; changedKeys: (keyof ChatRules)[] } {
  const def = RULE_PRESETS.find((p) => p.id === preset);
  const patch = def?.patch ?? {};
  const changedKeys = Object.keys(patch) as (keyof ChatRules)[];
  return {
    next: { ...base, ...patch },
    changedKeys,
  };
}

export interface DraftReconcileContext {
  /** 当前编辑目标标识：全局为 'global'，单群为 chatId */
  targetKey: string;
  /** 表单草稿代次：每次切 scope / 切群 / 整表切换加载新目标时单调递增 */
  draftGen: number;
}

/**
 * 保存成功回包后收敛脏键与基线（带目标 + 代次守卫）：
 * 1. 若 ctx.targetKey !== submittedCtx.targetKey || ctx.draftGen !== submittedCtx.draftGen，
 *    直接原样返回 dirtyKeys 且 applied: false（绝不跨群 / 跨 scope / 跨代次误清脏键）。
 * 2. 匹配时，对 submittedSnapshot 中每个键 k，仅当 currentRules[k] === sentValue 时才从 dirtyKeys 移除，
 *    并返回 confirmedPatch（仅含这些已确认键，用于同步更新 baseRules）；
 *    在途期间用户刚改的其他字段、或对同一字段再次改出的新值 100% 保留在 nextDirtyKeys 中。
 */
export function reconcileDirtyKeysWithGuard(
  ctx: DraftReconcileContext,
  submittedCtx: DraftReconcileContext,
  dirtyKeys: ReadonlySet<keyof ChatRules>,
  submittedSnapshot: Partial<ChatRules>,
  currentRules: ChatRules,
): { applied: boolean; nextDirtyKeys: Set<keyof ChatRules>; confirmedPatch: Partial<ChatRules> } {
  if (ctx.targetKey !== submittedCtx.targetKey || ctx.draftGen !== submittedCtx.draftGen) {
    return { applied: false, nextDirtyKeys: new Set(dirtyKeys), confirmedPatch: {} };
  }
  const nextDirtyKeys = new Set(dirtyKeys);
  const confirmedPatch: Partial<ChatRules> = {};
  for (const [k, sentValue] of Object.entries(submittedSnapshot) as [keyof ChatRules, ChatRules[keyof ChatRules]][]) {
    if (currentRules[k] === sentValue) {
      nextDirtyKeys.delete(k);
      (confirmedPatch as Record<string, unknown>)[k] = sentValue;
    }
  }
  return { applied: true, nextDirtyKeys, confirmedPatch };
}
