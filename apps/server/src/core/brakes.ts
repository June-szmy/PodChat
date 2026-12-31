// 群聊硬刹车 + 自动接力（DESIGN §7.5 / §7.2）
// 把「谁该说、还能接着说几轮、什么时候必须闭嘴」全部收敛到这一个文件里，
// 免得刹车散在 orchestrator 里，改一处忘一处。
//
// Created by Zhili
// Executive Produced by June
import type { Agent, ChatRules, Message } from './types.js';

// ---------------------------------------------------------------- 规则归一

/** 把可能来自旧规则 JSON 的非法值夹回安全区间（老库里有 pool_size=9 这种手改过的值） */
export function normalizeRules(r: Required<ChatRules>): Required<ChatRules> {
  return {
    ...r,
    pool_size: clamp(r.pool_size, 1, 8),
    pool_window: clamp(r.pool_window, 1, 200),
    max_speakers_per_round: clamp(r.max_speakers_per_round, 1, 10),
    /**
     * ★★ 2026-11-26：`refill` 已删，这里再兜一次。
     *
     *   `parseRules`（repo.ts）已经做过一次归一化并打了 WARN —— 那是**数据入口**。
     *   这里兜的是另一条路：规则可能从 API 直接写进来、或者在内存里被手改过，
     *   不经过 `parseRules`。两处都要，否则一条路通一条不通（吉米奈评审提的）。
     *
     *   ★ 不打 WARN：报过一次的地方不报第二次，否则日志里一屏都是它。
     */
    pool_mode: r.pool_mode === 'merge' ? 'merge' : 'once',
    max_speaks_per_agent: clamp(r.max_speaks_per_agent, 1, 5),
    max_agent_chain: clamp(r.max_agent_chain, 0, 10),
    maxAutoTurns: clamp(r.maxAutoTurns, 1, 50),
    poolBudget: clamp(r.poolBudget, 1, 10),
    min_speakers: clamp(r.min_speakers, 0, 5),
    cooldown_seconds: clamp(r.cooldown_seconds, 0, 3600),
    cooldown_max: clamp(r.cooldown_max, 0, 50),
    cooldown_scope: r.cooldown_scope === 'all' ? 'all' : 'continue',
    budget_max_tokens: Math.max(0, r.budget_max_tokens || 0),
    budget_max_cost: Math.max(0, r.budget_max_cost || 0),
  };
}

function clamp(n: number, lo: number, hi: number): number {
  const v = Number.isFinite(n) ? Math.floor(n) : lo;
  return Math.min(hi, Math.max(lo, v));
}

// ---------------------------------------------------------------- 轮次状态

/** 一轮（用户一条消息触发）的完整状态。只活在内存里，不入库。 */
export interface RoundState {
  chatId: string;
  roundToken: string;
  /**
   * ★ 2026-11-26：**这一轮的起点**（毫秒）。
   *
   *   冷却要「排除本轮自己说的话」，就得知道本轮从哪儿开始。
   *   ★ 不能等到这里才取 `Date.now()` —— `orchestrator` 判**首轮**冷却时
   *     `state` 还没创建（`:205` 早于 `:285`）。所以由调用方传进来，
   *     和 `cooling()` 用的是同一个值。
   */
  startedAt: number;
  /** 这条用户消息触发的「子轮」序号，从 1 开始；maxAutoTurns 数它 */
  autoTurns: number;
  /** agent→agent 连续触发了几跳（用户发言 = 0）。max_agent_chain 比它 */
  chain: number;
  /** pooled 已经抽过几次（poolBudget 比它） */
  poolRounds: number;
  /**
   * 本轮**被抽中**过的 agent（去重）。★ 语义是「抽中即记」，不是「说出来才记」。
   *
   *   它同时喂三处：`pickSpeakers` 的防重抽、`shouldContinueRound` 的 `spoken.length`、
   *   `min_speakers` 兜底判「全员 pass」。所以**不能**改成「成功才记」——
   *   那样全员 pass 的轮 `spoken.length` 会变成 0，续轮判定跟着变（小克评审提的）。
   */
  spoken: string[];
  /** 每个 agent 最近发言时间戳 */
  lastSpokeAt: Map<string, number>;
  /**
   * ★★ 2026-11-26：**真正发出去了几条**（`max_speaks_per_agent` 数它）。
   *
   *   和 `spoken` 分开是这一轮改动的核心：
   *     spoken    —— 抽中即 +1，管「防重抽 / 续轮 / min_speakers」
   *     delivered —— 成功发出才 +1，只管每人配额
   *
   *   判据复用 `turn.ts` 的 `visibleOutput`（正文 ∪ 表情 ∪ 文件），不另写一份。
   *
   *   ★ 以前那个 `spokeCount` 就是它，但**全库没有一处读它**，等于白记。
   *     现在接上了，名字也改成更直白的 `delivered`。
   */
  delivered: Map<string, number>;
  /**
   * ★★ 2026-11-26：**被抽中过几次**（同一个 Map 语义，但含失败的）。
   *
   *   为什么要它：`delivered` 只在成功时 +1，于是**报错的人下一子轮还是 0 次**
   *   → 又被抽中 → 又报错 → 一路刷到 `HARD_MAX_SUBROUNDS`。
   *   那等于从侧门推翻了 11-24 拍板的「已开始的调用不自动重试」。
   *
   *   所以配额走 `delivered`，**防死循环走 `attempted`**（上限 `cap + 1`）。
   */
  attempted: Map<string, number>;
}

export function newRoundState(chatId: string, roundToken: string, startedAt = Date.now()): RoundState {
  return {
    chatId,
    roundToken,
    startedAt,
    autoTurns: 0,
    chain: 0,
    poolRounds: 0,
    spoken: [],
    lastSpokeAt: new Map(),
    delivered: new Map(),
    attempted: new Map(),
  };
}

/**
 * 抽中就把人记进 `spoken` / `attempted`。
 *
 * ★ 2026-11-26：`delivered` **不在这里 +1** —— 它要等真发出去。
 *   见 `noteDelivered()`。
 */
export function noteSpoke(state: RoundState, agentId: string): void {
  if (!state.spoken.includes(agentId)) state.spoken.push(agentId);
  state.lastSpokeAt.set(agentId, Date.now());
  state.attempted.set(agentId, (state.attempted.get(agentId) ?? 0) + 1);
}

/**
 * ★★ 2026-11-26 新增：真发出去了才 +1（`max_speaks_per_agent` 的口径）。
 *
 *   判据是 `delivered`（正文 ∪ 表情 ∪ 文件），由 `turn.ts` 的 `visibleOutput` 算好透出来。
 *   pass / 报错 / 零输出**都不算**。
 */
export function noteDelivered(state: RoundState, agentId: string): void {
  state.delivered.set(agentId, (state.delivered.get(agentId) ?? 0) + 1);
}

// ---------------------------------------------------------------- 冷却

/**
 * 冷却闸：cooldown_seconds 内同一 agent 已说满 cooldown_max 条 → 这轮不让它说。
 *
 * ★ 默认 scope = 'continue'：只拦「自动接力」抽出来的下一子轮。
 *   用户自己发一句话永远有人回（不然第一次用的人会以为坏了——DESIGN §7.2 ① 那条坑）。
 *   想按 §7.5 字面口径「30s 内同一人最多 2 条（连用户触发也算）」就把 cooldown_scope 设成 'all'。
 *
 * ★ 私聊整个不设冷却：DM 就靠这条路回话，拦了等于对话断了。
 *
 * ★★ 2026-11-26 两处口径修正（六月拍板「本轮消息不计入冷却」）：
 *
 *   ① **排除本轮**：传了 `before` 就只数 `created_at < before` 的消息。
 *      以前它拿的是纯挂钟窗口，于是**本轮刚说的话也在里面** ——
 *      一旦允许同一个人被抽回来（`max_speaks_per_agent >= 2`），
 *      他刚说完就进自己的冷却，配多大都白搭。而冷却当初的用途本来就是「跨轮限速」。
 *
 *   ② **只数真正发出去的发言**：以前条件是 `kind !== 'pass'`，于是
 *      `tool_result` / `file` / `sticker` 全算「说了一条」。实测（live 库）
 *      最坏的 30 秒窗口里同一个 agent 被算成 **6 条**，其中 5 条是工具结果 ——
 *      一个忙的工具回合，能在他说第一句正文之前就把自己冷却掉。
 *      现在改成 `delivered` 判据（正文 ∪ 表情 ∪ 文件）+ `status='done'`，
 *      和 `turn.ts` 的 `visibleOutput` 同一把尺子，不另写一份。
 *
 *      加 `status='done'` 是必须的：`queued` 占位、`aborted` 占位、`error` 残句
 *      的 `kind` 也都是 `'text'`，光按 kind 挡不住（吉米奈 / 小白评审提的）。
 *
 * @param before 本轮开始的时间戳（毫秒）。传了就把这之后的消息排除在外。
 */
export function cooling(
  agentId: string,
  history: Message[],
  rules: Required<ChatRules>,
  now = Date.now(),
  before?: number,
): boolean {
  if (rules.cooldown_seconds <= 0 || rules.cooldown_max <= 0) return false;
  const since = now - rules.cooldown_seconds * 1000;
  const recent = history.filter(
    (m) =>
      m.sender_kind === 'agent' &&
      m.sender_id === agentId &&
      isDeliveredMessage(m) &&
      m.created_at >= since &&
      // ★ 本轮的消息不算冷却证据（本轮由 delivered / attempted 管）
      (before === undefined || m.created_at < before),
  );
  return recent.length >= rules.cooldown_max;
}

/**
 * 一条消息算不算「他真的说了句话」。
 *
 * ★ 判据必须和 `turn.ts` 的 `visibleOutput` 一致 ——
 *   那两处各写一份，就是下一个「两套口径拆台」。
 *
 *   - 正文 / 表情 / 文件：算（用户确实看到了东西）
 *   - `tool_result` / `tool_call` / `memory_op` / `system_note` / `summary_marker` / `pass`：不算
 *   - `status` 不是 `done` 的（queued 占位 / aborted / error）：不算
 */
export function isDeliveredMessage(m: Message): boolean {
  if (m.status !== 'done') return false;
  if (m.kind === 'text') return (m.body.text ?? '').trim().length > 0;
  return m.kind === 'sticker' || m.kind === 'file' || m.kind === 'image';
}

/** 这一轮要不要应用冷却：用户首轮（scope=continue）不应用，自动接力轮永远应用 */
export function coolingApplies(rules: Required<ChatRules>, isContinueRound: boolean): boolean {
  if (rules.cooldown_seconds <= 0 || rules.cooldown_max <= 0) return false;
  if (rules.cooldown_scope === 'all') return true;
  return isContinueRound;
}

// ---------------------------------------------------------------- 预算闸

export interface SessionSpend {
  tokens_in?: number;
  tokens_out?: number;
  cost?: number;
}

/**
 * 预算闸：本 session 累计花费超阈值 → 本轮降级成 exclusive（只回被 @ 的人）。
 * 阈值 0 表示不设闸。返回 { downgrade, reason }。
 */
export function budgetGate(
  rules: Required<ChatRules>,
  spend: SessionSpend | null,
): { downgrade: boolean; reason: string; used: number; limit: number } {
  const tokens = (spend?.tokens_in ?? 0) + (spend?.tokens_out ?? 0);
  const cost = spend?.cost ?? 0;
  if (rules.budget_max_tokens > 0 && tokens > rules.budget_max_tokens) {
    return { downgrade: true, reason: `session token ${tokens} > 阈值 ${rules.budget_max_tokens}，本轮降级 exclusive`, used: tokens, limit: rules.budget_max_tokens };
  }
  if (rules.budget_max_cost > 0 && cost > rules.budget_max_cost) {
    return { downgrade: true, reason: `session 花费 ${cost.toFixed(4)} > 阈值 ${rules.budget_max_cost}，本轮降级 exclusive`, used: cost, limit: rules.budget_max_cost };
  }
  return { downgrade: false, reason: '', used: tokens, limit: rules.budget_max_tokens };
}

// ---------------------------------------------------------------- 自动接力

/** 一轮里最多几个子轮（安全上限，防 rules 被手改成离谱值） */
export const HARD_MAX_SUBROUNDS = 12;

/**
 * 计算本轮允许运行的最多子轮数（#6 讨论进度提示与前端真实生效上限口径同源）：
 * - !auto_continue 或 speak_policy !== 'pooled' → 1
 * - max_agent_chain <= 0 → 1（shouldContinueRound 首子轮后 0 >= 0 必停）
 * - 否则 Math.max(1, Math.min(maxAutoTurns, poolBudget + 1, HARD_MAX_SUBROUNDS))
 *   （max_agent_chain >= 1 为条件早停闸，不钳位上限）
 */
export function computeMaxSubRounds(rules: Required<ChatRules>): number {
  if (!rules.auto_continue || rules.speak_policy !== 'pooled') return 1;
  if (rules.max_agent_chain <= 0) return 1;
  return Math.max(1, Math.min(rules.maxAutoTurns, rules.poolBudget + 1, HARD_MAX_SUBROUNDS));
}

export type ContinueVerdict =
  | { go: true; reason: string }
  | { go: false; reason: string };

/**
 * 这一轮跑完之后，要不要「自动接力再抽一轮」（DESIGN §7.5 的 maxAutoTurns / poolBudget / max_agent_chain）。
 *
 * 判定顺序（先硬后软，任一不满足立刻停）：
 *   1. auto_continue 关 → 停
 *   2. 用户还没说话（autoTurns=0）→ 由调用方决定第一轮，这里只管后续
 *   3. autoTurns >= maxAutoTurns → 停（这条是「不等到天亮」的第一道闸）
 *   4. chain >= max_agent_chain → 停（这条是「两个 agent 互 @ 到天亮」的闸）
 *   5. poolBudget 用完 → 停
 *   6. pooled 之外的策略不接力 → 停
 */
export function shouldContinueRound(args: {
  rules: Required<ChatRules>;
  state: RoundState;
  /** 上一子轮的发言者里，有没有人 @ 了别人（有 = chain+1） */
  agentMentionedAnother: boolean;
  /** 上一子轮是否全员 pass */
  allPass: boolean;
}): ContinueVerdict {
  const { rules, state } = args;
  if (!rules.auto_continue) return { go: false, reason: 'auto_continue=off' };
  if (rules.speak_policy !== 'pooled') return { go: false, reason: 'speak_policy 不是 pooled' };
  if (state.autoTurns >= rules.maxAutoTurns) return { go: false, reason: `maxAutoTurns=${rules.maxAutoTurns} 已到顶` };
  if (state.chain >= rules.max_agent_chain) return { go: false, reason: `max_agent_chain=${rules.max_agent_chain} 已到顶` };
  if (state.poolRounds >= rules.poolBudget) return { go: false, reason: `poolBudget=${rules.poolBudget} 已用完` };
  if (args.allPass) return { go: false, reason: 'all_pass' };
  // 全员都说过一轮了就别再抽（池子会空转）
  if (state.spoken.length === 0) return { go: false, reason: '本轮没人发言' };
  return { go: true, reason: `接力第 ${state.autoTurns + 1} 轮（chain=${state.chain}）` };
}

// ---------------------------------------------------------------- min_speakers

/**
 * min_speakers 兜底：全员 pass 时强制一个人开口（DESIGN §7.2 c）。
 * 选谁：本地相关性打分最高的；分都一样就按 last_spoke_at 最久没说话的。
 * ★ 只在 min_speakers >= 1 时才调用。
 */
export function pickForcedSpeaker(
  candidates: Agent[],
  scoreOf: (a: Agent) => number,
): Agent | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const d = scoreOf(b) - scoreOf(a);
    if (Math.abs(d) > 1e-6) return d;
    return (a.last_spoke_at ?? 0) - (b.last_spoke_at ?? 0);
  });
  return sorted[0] ?? null;
}

// ---------------------------------------------------------------- pool_mode（已收进 strategy.ts）

/**
 * ★★ 2026-11-26：**`applyPoolMode` 已删除**。
 *
 *   它是个从加进来那天起就没被调用过的函数（全库 grep 只有定义处）。
 *   它想做的两件事在 `strategy.ts` 里都有真身：
 *     · refill「放宽窗口」→ `strategy.ts:304-309` 的 LRU 补齐早就代劳了
 *     · merge「0.3 折」    → `strategy.ts` 的 `weightFor()`
 *   是早期重构留下的遗孤，重复不是互补（四方评审逐个核过）。
 *
 *   删 `refill` 时顺手带走，别在这里另起灶炉 —— 抽人逻辑只有一个地方：`strategy.ts`。
 */
