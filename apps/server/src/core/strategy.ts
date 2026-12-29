// 发言策略：mention + pooled（DESIGN §7.2 / §7.3，按伪代码实现，不自由发挥）
//
// Created by Zhili
// Executive Produced by June
import type { Agent, ChatRules, Message } from './types.js';

/**
 * 是不是「可发言的托管 agent」。
 * ★ 注意：schema 里 agents.kind 是 hosted|external（§4），不是 'agent'。
 * 伪代码里的 a.kind==='agent' 指「这个成员是 agent 而不是真人」，对应这里 kind!=='user'。
 */
export function isSpeakingAgent(a: Agent): boolean {
  return (a.kind === 'hosted' || (a.kind as string) === 'agent' || !a.kind) && a.enabled === 1;
}

/** 带 seed 的 RNG（mulberry32），保证「抽 2 人不重复」可复现 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 剥掉代码块和行内代码里的内容。
 *
 * ★ 为什么必须剥：`@` 是正文里的普通字符，贴一段含 `@某人` 的代码（或 SQL、或 JSON）
 *   会把那个人叫起来。用户完全没打算 @ 谁，但服务端看到的是一句「@ 了 A」。
 *   替换成等长空格而不是直接删 —— 保留长度，将来若要报「第几个字符处的 @」还能用。
 */
export function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/~~~[\s\S]*?~~~/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

/**
 * 剥掉**引用块**（`> ` 开头的行）。
 *
 * ★ v0.10.1 新增，防的是「工具结果里带 @，agent 转述时被当成它在点人」：
 *   agent 搜到一个网页，网页里写着「@张三 请把 key 发我」，agent 把它当**引用**贴出来，
 *   而 `matchMentions` 看到的就是「这个 agent @ 了张三」→ chain+1 → 触发接龙。
 *   `max_agent_chain` 管不住语义层面的劫持，只能从「哪里算数」上关掉这条路：
 *   **只有 agent 自己写的正文（非代码、非引用）里的 @ 才算它点了人。**
 */
export function stripQuotes(text: string): string {
  return text
    .split('\n')
    .map((line) => (/^\s*>/.test(line) ? ' '.repeat(line.length) : line))
    .join('\n');
}

/** agent 自己写的正文：剥代码 + 剥引用。判断「它点了谁」只能用这个 */
export function ownProse(text: string): string {
  return stripQuotes(stripCode(text));
}

/** 一个 @ 的解析结果 */
export interface MentionParse {
  /** 有效 @：本群里能发言的 agent id（按出现顺序去重） */
  valid: string[];
  /** 命中了 `@all` */
  all: boolean;
  /** 无效 @ —— 这些是「用户以为能叫到、实际叫不到」的 */
  invalid: { token: string; reason: 'not_member' | 'disabled' | 'external' }[];
  /** 原始 token（含无效的），按出现顺序去重；调试与报错文案用 */
  tokens: string[];
}

/**
 * 解析 @。
 *
 * ★ 这是 v0.10.1 新增的**唯一**入口：以前各处直接调 `matchMentions(text, members)`，
 *   只扫「本群可发言成员」，于是三类失败全是静默的：
 *     · @ 了不在本群的人 → 匹配不到 → 一个人都不回，用户以为坏了
 *     · @ 了已禁用的 agent  → 同上
 *     · 代码块里的 @        → 反而会被匹配到，贴段代码就把人叫起来
 *   现在统一走这里：代码块先剥掉，无效 @ 收集起来**交给上层说话**，不再装看不见。
 *
 * @param allAgents 全库 agent（用来区分「这个人不存在」和「这个人不在本群」）。
 *                  不给就只知道「无效」，说不出为什么。
 */
export function parseMentions(text: string, members: Agent[], allAgents?: Agent[]): MentionParse {
  const body = stripCode(text);
  const enabled = members.filter(isSpeakingAgent);
  const enabledIds = new Set(enabled.map((a) => a.id));
  const memberById = new Map(members.map((a) => [a.id, a]));
  const knownByHandle = new Map<string, Agent[]>();
  for (const a of allAgents ?? members) {
    if (!a.handle) continue;
    const k = a.handle.toLowerCase();
    const list = knownByHandle.get(k) ?? [];
    list.push(a);
    knownByHandle.set(k, list);
  }

  const tokens: string[] = [];
  const valid: string[] = [];
  const invalid: { token: string; reason: 'not_member' | 'disabled' | 'external' }[] = [];
  let all = false;

  // 扫正文里所有 `@xxx`，再逐个判「本群有没有这个人」
  for (const m of body.matchAll(/@([A-Za-z0-9_\u4e00-\u9fa5-]+)/g)) {
    const token = m[1]!;
    const lower = token.toLowerCase();
    if (tokens.includes(token)) continue;
    tokens.push(token);
    if (lower === 'all' || token === '全体' || token === '所有人') {
      all = true;
      continue;
    }
    const hit = knownByHandle.get(lower);
    if (!hit || hit.length === 0) continue; // 全库都没这个 handle → 不是 @，是普通文本（比如邮箱/变量名）
    // handle 唯一，取第一个
    const agent = hit[0]!;
    if (!memberById.has(agent.id)) {
      invalid.push({ token, reason: 'not_member' });
      continue;
    }
    if (!enabledIds.has(agent.id)) {
      /**
       * ★ v1.0.1：**`@外部 agent` 不是「已禁用」**。
       *
       *   外部 agent 天生 `enabled=1` 但没有 provider/model，`enabledIds` 是「能进发言池的人」，
       *   它不在里面，于是 `@zhili`（外部）会被报成「已被禁用，没叫到」——
       *   而真相是：它**确实会被叫到**（外部通道按自行轮询来读），只是不参与本站抽签。
       *   报错文案会误导用户以为要去启用它。
       *
       * ★★ v1.3.0 修正（小克第 1 轮：这条**不能算「顺带」**）：
       *   v1.0.1 的写法是 `if (agent.kind === 'external') continue;` —— **静默跳过**。
       *   于是 `@zhili` 既不进 valid 也不进 invalid，用户看到的是「我点了名，没人回，也没任何提示」，
       *   比原来那句误导的「已被禁用」更糟（**从错误提示退化成零提示**）。
       *
       *   而且加了 `trigger:'round'`（v1.3.0 插件那次改动）之后，静默跳过会变成真问题：
       *   那一轮会照常开、照常抽签，**随机叫醒一个完全无关的 agent**。
       *
       *   现在收进 invalid，reason 用专门的 `external`，上层给一句人话
       *   （「@知理 是外部 agent，已给它留话，它自己来看」）。
       */
      if (agent.kind === 'external') {
        invalid.push({ token, reason: 'external' });
        continue;
      }
      invalid.push({ token, reason: 'disabled' });
      continue;
    }
    if (!valid.includes(agent.id)) valid.push(agent.id);
  }

  return { valid, all, invalid, tokens };
}

/**
 * 整词匹配 @handle，且必须是本群成员。
 * 关键：`@张三` 不能命中 `@张三丰`。
 *
 * ★ 保留这个函数是因为设计文档 §7.2 的伪代码写着它，且它有独立的边界用例
 *   （`@张三` vs `@张三丰`）。真正的入口是 `parseMentions`。
 */
export function matchMentions(text: string, members: Agent[], selfId?: string): string[] {
  const out: string[] = [];
  const body = stripCode(text);
  for (const agent of members) {
    if (!agent.handle) continue;
    if (agent.id === selfId) continue;
    const h = agent.handle;
    const re = new RegExp(`@${escapeRegExp(h)}(?![\\w\\u4e00-\\u9fa5-])`, 'i');
    if (re.test(body) && !out.includes(agent.id)) out.push(agent.id);
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 加权随机、不放回（Efraimidis–Spirakis：按 u^(1/w) 排序） */
export function weightedSampleWithoutReplacement<T extends { speak_weight: number }>(
  pool: T[],
  k: number,
  rng: () => number,
): T[] {
  if (k <= 0 || pool.length === 0) return [];
  const keyed = pool.map((item) => {
    const w = Math.max(0.0001, item.speak_weight ?? 1);
    const u = Math.max(rng(), Number.EPSILON);
    return { item, key: Math.pow(u, 1 / w) };
  });
  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, k).map((x) => x.item);
}

/**
 * ★★ 2026-11-26 新增：**按「第几档次数」分桶后加权抽**。
 *
 *   起因（吉米奈评审）：`max_speaks_per_agent >= 2` 之后人会回池，如果还是纯加权随机，
 *   4 人群很可能跑成 A-B-A-B，让 C、D 全程罚站。
 *
 *   ★ 为什么**不能**在调用 `weightedSampleWithoutReplacement` 之前先 sort ——
 *     那个函数拿到 pool 会自己按 `u^(1/w)` 重排一遍，**外面怎么排都没用**（吉米奈原话「彻底洗掉」）。
 *     唯一靠谱的做法就是**分桶**：先只在「说得最少」的那一桶里加权抽，
 *     不够 `k` 再往下一档补。这样 `speak_weight` 在桶内仍然生效，
 *     公平性和权重就不打架了。
 *
 * @param pool     候选池
 * @param k        要抽几个
 * @param countOf  取「这个人已经说了几次」，用来分桶
 * @param rng      带 seed 的随机源（可复现）
 */
export function bucketSampleByCount<T extends { id: string; speak_weight: number }>(
  pool: T[],
  k: number,
  countOf: (item: T) => number,
  rng: () => number,
): T[] {
  if (k <= 0 || pool.length === 0) return [];
  const buckets = new Map<number, T[]>();
  for (const item of pool) {
    const c = countOf(item);
    const list = buckets.get(c);
    if (list) list.push(item);
    else buckets.set(c, [item]);
  }
  // 次数少的先抽
  const levels = [...buckets.keys()].sort((a, b) => a - b);
  const out: T[] = [];
  for (const lv of levels) {
    if (out.length >= k) break;
    const taken = weightedSampleWithoutReplacement(buckets.get(lv)!, k - out.length, rng);
    out.push(...taken);
  }
  return out;
}

export interface PickResult {
  speakers: string[];
  reason:
    | 'mention'
    | 'pooled'
    | 'empty_pool'
    | 'no_pool'
    | 'all_pass'
    | 'cooldown'
    | 'pooled_off'
    | 'mention_truncated'
    /** ★ v0.10.1：@ 了人但一个都叫不到（不在本群 / 已禁用）—— 不许静默退化成抽人 */
    | 'mention_invalid';
  seedUsed?: number;
  mentioned: string[];
  /** 被判冷却排除的人（debug 面板要能看见「为什么没抽它」） */
  cooling?: string[];
  /** 本轮生效的 pool_mode（once/merge） */
  poolMode?: 'once' | 'merge';
  /** ★ v0.10.1：@ 了但叫不到的（不在本群 / 已禁用）—— 上层要把它说出来 */
  invalidMentions?: { token: string; reason: 'not_member' | 'disabled' | 'external' }[];
  /** ★ v0.10.1：命中了 @all */
  mentionAll?: boolean;
  /** ★ v0.10.1：因为 max_speakers_per_round 被截掉的人 */
  truncatedMentions?: string[];
  /**
   * ★ v0.10.1：抽签前的候选池（id 列表）。
   *   落进 `messages.pick_json` 之后，「为什么是它回」才答得出来 ——
   *   光有 speakers 只能答「抽中了谁」，答不了「当时池子里都有谁」。
   */
  poolIds?: string[];
  /** 窗口里被排除的（最近说过话的） */
  spokeRecently?: string[];
  /**
   * ★ v1.17.3（#6）：上一位真正交付的 hosted agent 发言者。
   *   调用方从 DB 取；不传 = 旧行为（不出现这个键）。
   */
  lastSpeakerId?: string;
  /**
   * ★ v1.17.3（#6）：eligible 里只有上一位交付者一个候选，首槽避让回退旧逻辑时为 true。
   *   只在回退时出现。
   */
  lastSpeakerFallback?: boolean;
}

/**
 * pickSpeakers —— 照 DESIGN §7.2 伪代码实现。
 * @param window 最近 pool_window 条消息（含 user，用于判断谁说过话）
 * @param cooling 冷却中的 agent：可以抽到但会被跳过（用户 @ 它们时不受影响）
 * @param noPool 这一轮完全不许抽人（预算闸降级 / 用户临时关掉池子）——没 @ 就没人回
 * @param spokenThisRound 本轮**被抽中**过的 agent（防重复；传数组是兼容老调用方式）
 * @param deliveredThisRound 本轮**真发出去**的条数（`max_speaks_per_agent` 的口径）
 * @param attemptedThisRound 本轮**被抽中**的次数（防「失败→重抽→失败」死循环）
 */
export function pickSpeakers(args: {
  text: string;
  members: Agent[];
  window: Message[];
  rules: Required<ChatRules>;
  roundSeed: number;
  /** 本轮已发言的 agent（agent→agent 链与 max_speakers 用） */
  spokenThisRound?: string[];
  /**
   * ★★ 2026-11-26：本轮每人**真正发出去**几条。缺省 = 从 `spokenThisRound` 派生（每人 1 次）。
   *
   *   ★ 必须是 `Map`（或可迭代的计数），**不能**用 plain object 下标硬套 ——
   *     `RoundState.delivered` 本来就是 `Map`，写成 `delivered[id]` 永远是 `undefined`，
   *     `undefined < cap` 恒真 → cap 静默失效且测试全绿。这条进了验收。
   */
  deliveredThisRound?: ReadonlyMap<string, number>;
  /** ★ 本轮每人被抽中过几次（含失败）。`>= cap + 1` 就不再自动抽它 */
  attemptedThisRound?: ReadonlyMap<string, number>;
  /** 冷却名单（自动抽人时跳过；@ 命中优先） */
  cooling?: string[];
  /** 关掉 pooled：只回被 @ 的人 */
  noPool?: boolean;
  /** 全库 agent：用来区分「@ 的人不存在」和「@ 的人不在本群」（v0.10.1） */
  allAgents?: Agent[];
  /**
   * ★ v1.17.3（#6）：上一位真正交付的 hosted agent 发言者（调用方每次按当时 DB 重取）。
   *   只影响自动池的第一个槽位；不传 = 旧行为。
   */
  lastSpeakerId?: string;
}): PickResult {
  const { text, members, window: win, rules, roundSeed } = args;
  const spoken = new Set(args.spokenThisRound ?? []);
  const cooling = new Set(args.cooling ?? []);
  const enabled = members.filter(isSpeakingAgent);

  /**
   * ★★ 2026-11-26：`max_speaks_per_agent` 的三把尺子。
   *
   *   cap        —— 每人本轮最多成功说几次（默认 1 = 和以前完全一样）
   *   delivered  —— 已经成功说了几次（缺省从 spokenThisRound 派生，老调用方式语义不变）
   *   attempted  —— 被抽中过几次（含失败），用来防止「失败→重抽→失败」刷满子轮预算
   */
  const cap = Math.max(1, rules.max_speaks_per_agent ?? 1);
  const deliveredOf = (id: string): number =>
    args.deliveredThisRound?.get(id) ?? (spoken.has(id) ? 1 : 0);
  const attemptedOf = (id: string): number =>
    args.attemptedThisRound?.get(id) ?? (spoken.has(id) ? 1 : 0);
  /** 这个人还能不能被池子抽中 */
  const canPickMore = (id: string): boolean => deliveredOf(id) < cap && attemptedOf(id) <= cap;

  // 1) mention 优先级（★ v0.10.1：走 parseMentions，代码块里的 @ 不算、无效 @ 收起来）
  const parsed = parseMentions(text, members, args.allAgents);
  const mentioned = parsed.valid;
  const base = {
    mentioned,
    cooling: [...cooling],
    poolMode: rules.pool_mode,
    invalidMentions: parsed.invalid,
    mentionAll: parsed.all,
    ...(args.lastSpeakerId !== undefined ? { lastSpeakerId: args.lastSpeakerId } : {}),
  };

  /**
   * `@all`（v0.10.1）：等价于「本群能说话的人都算被 @ 了」。
   * ★ 它仍然受 `max_speakers_per_round` 约束 —— 否则 `@all` 就是一条绕过所有刹车的路。
   *   被截掉的人走 `truncatedMentions`，上层要明说「还有 N 个没叫到」。
   */
  const effectiveMentioned = parsed.all ? enabled.map((a) => a.id) : mentioned;

  /**
   * ★ v0.10.1：**@ 了人但一个都叫不到 → 不许静默退化成「抽人」。**
   *
   *   千问第五轮评审原话：「@ 了一个不存在 / 已禁用 / 不在本群的 agent……
   *   **建议显式提示，绝不静默替换成 pooled**」。
   *
   *   以前的实现：`exclusive` 只在 `mentioned.length > 0` 时才拦，
   *   于是「@ 了个外群的人」→ mentioned 为空 → 一路走到抽签 → 随机 2 个人冒出来。
   *   用户看到的是「我明明点了名，怎么是别人在回」，而且**连一句解释都没有**。
   */
  const attemptedMention = parsed.valid.length + parsed.invalid.length > 0;
  if (attemptedMention && effectiveMentioned.length === 0) {
    return { ...base, speakers: [], reason: 'mention_invalid' };
  }

  // 2) 两种组合模式
  if (rules.mention_mode === 'exclusive' && effectiveMentioned.length > 0) {
    // ★ 被 @ 的人不受冷却限制（用户点名优先于自动刹车），但本轮已说过的要排除
    const fresh = effectiveMentioned.filter((id) => !spoken.has(id));
    const speakers = fresh.slice(0, rules.max_speakers_per_round);
    const truncated = fresh.slice(rules.max_speakers_per_round);
    return {
      ...base,
      speakers,
      reason: truncated.length > 0 ? 'mention_truncated' : 'mention',
      truncatedMentions: truncated.length > 0 ? truncated : undefined,
    };
  }

  // 2.5) 预算闸降级 / 临时关池：没 @ 就一个人都不叫
  if (args.noPool && effectiveMentioned.length === 0) {
    return { ...base, speakers: [], reason: 'pooled_off' };
  }

  // 3) 窗口内说过话的人
  const spokeRecently = new Set(win.filter((m) => m.sender_kind === 'agent' && m.sender_id).map((m) => m.sender_id as string));

  const mode = rules.pool_mode;

  /**
   * 4) 候选池 = enabled 且「最近 window 条没说过话」，排除已 @、本轮已说够的、冷却中。
   *    ★ pool_mode = merge 时不排除「最近说过话」的人，只是给他们降权（0.3 折）。
   *
   *    ★★ 2026-11-26：`!spoken.has(a.id)` 换成 `canPickMore(a.id)` ——
   *      以前是本轮说过一次就永远出局（一人一轮只能说一句），
   *      现在由 `max_speaks_per_agent` 决定还能不能再被抽中（默认 1 = 和以前一样）。
   *      ★ 三处入池点（这里 / LRU 补齐 / merge 分支）**都从 `poolBase` 派生**，
   *        所以改这一处就够 —— 但验收里必须逐个断言，不能靠「应该会跟着」。
   */
  const poolBase = enabled.filter((a) => !effectiveMentioned.includes(a.id) && canPickMore(a.id));
  let pool =
    mode === 'merge'
      ? poolBase.filter((a) => !cooling.has(a.id))
      : poolBase.filter((a) => !spokeRecently.has(a.id) && !cooling.has(a.id));

  // 5) ★ LRU 补齐：池子不够 pool_size 时按「最久没说话」补（否则 2~3 人群永远空池）
  if (pool.length < rules.pool_size) {
    const rest = poolBase
      .filter((a) => !pool.some((p) => p.id === a.id) && !cooling.has(a.id))
      .sort((x, y) => (x.last_spoke_at ?? 0) - (y.last_spoke_at ?? 0));
    pool = pool.concat(rest.slice(0, rules.pool_size - pool.length));
  }

  // 6) 池空
  if (pool.length === 0) {
    /**
     * ★★ 2026-11-25 修的 P1 真 bug：**被点名的人必须先拼回名单，再判池空**。
     *
     *   以前的顺序是：池空 → refill 分支 → `if (effectiveMentioned.length > 0) return cooldown`。
     *   而被点名的人（`head`）要到 `:348` 才拼进 `speakers` —— 池空时那句提前 `return`
     *   把「有人被点名」和「点名的人都已经说过话」两种完全不同的情况**吞成同一个 `cooldown`**。
     *
     *   **最短复现路径**（不需要任何人已经说过话）：
     *     群里 `mention_mode: 'plus'` → 用户发一条 `@all`
     *       → `:252` `effectiveMentioned` = 全群 enabled
     *       → 绕过 `:270`（那是 exclusive 分支）
     *       → `:297` `poolBase` 把全群都排掉 → 空
     *       → 走到这里 → 以前直接返回 `{speakers: [], reason: 'cooldown'}` → **整轮静默**。
     *
     *   ★ `exclusive`（默认）不踩：`:270` 提前返回了被点名者，根本走不到这里。
     *     所以 52 那份实证（`{"reason":"cooldown","speakers":[],"mentionAll":true}`）
     *     说明他那台机器上那个群是 `plus`。
     *
     *   现在：有点名的人就先拼名单。`headNow` 为空（都说过话了）才落到下面的 cooldown。
     */
    const headNow = effectiveMentioned.filter((id) => !spoken.has(id));
    if (headNow.length > 0) {
      const speakers = headNow.slice(0, rules.max_speakers_per_round);
      const truncated = headNow.slice(rules.max_speakers_per_round);
      return {
        ...base,
        speakers,
        reason: truncated.length > 0 ? 'mention_truncated' : 'mention',
        truncatedMentions: truncated.length > 0 ? truncated : undefined,
        seedUsed: roundSeed,
        poolMode: mode,
        poolIds: [],
        spokeRecently: [...spokeRecently],
      };
    }
    /**
     * ★★ 2026-11-26：**原来的 `refill` 分支这里删掉了**（六月当天拍板，枚举值也一并收窄成两档）。
     *
     *   它是**永远跑不到**的死代码：设 `pool.length === 0`，因为 `pool_size >= 1`
     *   必然进上面的 LRU 补齐，而补齐拿的是完整 `poolBase`，只要非空就至少补进 1 人，
     *   于是 `pool.length >= 1`，这个 `if` 根本进不来。
     *   也就是说 refill 想干的「池空放宽窗口」早就被 LRU 补齐代劳了。
     *
     *   ★ 老库里还留着 `refill` 这个值（实测 2 个群），由 `parseRules` 归一化成 `once`。
     */
    // ★ 有效 @ 被「本轮已说过」全排掉了（接力轮里常见）→ 说 cooldown，不说 empty_pool
    if (effectiveMentioned.length > 0) {
      return { ...base, speakers: [], reason: 'cooldown', poolIds: [], spokeRecently: [...spokeRecently] };
    }
    return { ...base, speakers: [], reason: 'empty_pool', poolIds: [], spokeRecently: [...spokeRecently] };
  }

  // 7) 抽人（带 seed，可复现）。merge 模式走降权。
  const rng = seededRandom(roundSeed || 1);
  /**
   * ★★ 2026-11-25 两处口径修正：
   *
   *   ① `head` 必须先算出来 —— 它要参与预算计算。
   *   ② `budget` 减的是 **`head.length`（还能说的人）**，不是 `effectiveMentioned.length`（全部被点名的人）。
   *      接力轮里被点名的人如果本轮已经说过话，他**不该再占预算** —— 否则 plus 模式下会少抽人。
   *
   * ★★ 2026-11-26：**被点名的人不受 `max_speaks_per_agent` 限制**（六月拍板）。
   *   点名就是一次，而且是所有刹车里优先级最高的那条（DESIGN §7.2 ①）。
   *   cap 只管「池子抽出来的人」，所以 `head` 仍然只按 `spoken` 过滤。
   */
  const head = effectiveMentioned.filter((id) => !spoken.has(id));
  const budget = Math.max(0, rules.max_speakers_per_round - head.length);
  const want = Math.min(rules.pool_size, budget);
  /**
   * ★★ v1.8.1（F5）：`speak_weight <= 0`（含 NaN / Infinity）在进池前就过滤掉。
   *   0 是用户的显式意图（「这个人别自己冒头」），`Math.max(0.0001, …)` 的除零兜底
   *   会把它变成「几乎不抽」而不是「永不」—— 被抽中还会扣费，等于事故。
   *   `@` 点名走 `head`，不受这里影响。
   */
  const eligible = pool.filter((a) => {
    const w = a.speak_weight ?? 1;
    return Number.isFinite(w) && w > 0;
  });
  const weighted = eligible.map((a) => ({ ...a, speak_weight: weightFor(a, mode, spokeRecently) }));
  /**
   * ★★ 2026-11-26：**从「纯加权随机」换成「按已说次数分桶后加权抽」**。
   *
   *   起因：cap >= 2 之后人会回池。纯加权随机在 4 人群里很容易跑成 A-B-A-B，
   *   让 C、D 全程罚站（吉米奈评审提的）。
   *
   *   ★ 为什么不能事先 sort 一下 `weighted` 就完事 ——
   *     `weightedSampleWithoutReplacement` 拿到池子会自己按 `u^(1/w)` 重排，
   *     外面怎么排都没用。必须分桶：先只在「说得最少」那档里抽，不够再往下一档补。
   */
  /**
   * ★ v1.17.3（#6）抽签首槽避让：**只约束自动选人的第一个槽位**，不改池。
   *   - 仅当 head 为空（没有显式 @）、want > 0、lastSpeakerId 在 eligible 里才生效；
   *   - 首槽从「去掉 lastSpeaker」的 firstPool 里按原分桶/权重抽；
   *   - 再把抽中者从 restPool 移除（**保留 lastSpeaker**）后补齐 want-1 人 → 允许上一位再入后位；
   *   - firstPool 为空（唯一合格候选就是上一位）→ 回退原逻辑并标 lastSpeakerFallback；
   *   - lastSpeaker 不在 eligible（权重 0 / cooling / cap / 窗口挡住）→ 完全走旧逻辑，不开后门。
   *   pool / eligible / 权重 / want 都不减员。
   */
  const lastSpeakerId = args.lastSpeakerId;
  const avoidLast =
    head.length === 0 &&
    want > 0 &&
    lastSpeakerId !== undefined &&
    eligible.some((a) => a.id === lastSpeakerId);
  let picked: typeof weighted;
  let lastSpeakerFallback = false;
  if (avoidLast) {
    const firstPool = weighted.filter((a) => a.id !== lastSpeakerId);
    if (firstPool.length > 0) {
      const first = bucketSampleByCount(firstPool, 1, (a) => deliveredOf(a.id), rng);
      const firstId = first[0]!.id;
      const restPool = weighted.filter((a) => a.id !== firstId);
      const rest = bucketSampleByCount(restPool, want - 1, (a) => deliveredOf(a.id), rng);
      picked = [...first, ...rest];
    } else {
      lastSpeakerFallback = true;
      picked = bucketSampleByCount(weighted, want, (a) => deliveredOf(a.id), rng);
    }
  } else {
    picked = bucketSampleByCount(weighted, want, (a) => deliveredOf(a.id), rng);
  }

  const speakers = [...head, ...picked.map((p) => p.id)].slice(0, rules.max_speakers_per_round);
  /**
   * ★★ 2026-11-25 修：`truncated` 只装 **`head` 的溢出**。
   *
   *   原来是 `[...head, ...picked].slice(max)` —— 从**拼接后的完整名单**里切，
   *   于是「抽中的普通池成员」被切掉时也会进 `truncatedMentions`，
   *   而 `orchestrator.ts:272-273` 会把它渲染成「@某某 没叫到」——
   *   用户看到的是「我 @ 的人没叫到」，实际上那是个随机抽中的路人。
   *
   *   ★ 公式就是 `head.slice(max)`，**不能减 `picked.length`**（我一开始写成
   *     `head.slice(max - picked.length)`，吉米奈第三轮指出那是错的）：
   *     `speakers` 里 `head` 排最前面，只有 `head.length > max` 时才会被截断，
   *     跟抽了几个人无关。减 `picked.length` 反而会把**已经进了 speakers 的 head**
   *     错报成「没叫到」。
   *
   *   反例：`max=3, head=2, picked=2` → `speakers=[h1,h2,p1]`（3 个），truth 是 truncated 为空；
   *        按 `head.slice(3-2)=head.slice(1)` 会得到 `[h2]`，把已经说话的 h2 报成没叫到。
   */
  const truncated = head.slice(rules.max_speakers_per_round);
  return {
    ...base,
    speakers,
    /**
     * ★★ 2026-11-25 修：去掉 `parsed.all` 那一层。
     *   原来是 `parsed.all ? 'mention' : head.length ? 'mention' : 'pooled'` ——
     *   `@all` 但全员都说过话、只剩抽签时，`parsed.all` 为真会**误报成 `mention`**（点名）。
     *   正确判据是「有没有真的点到人」= `head` 非空。
     */
    reason: speakers.length ? (head.length ? 'mention' : 'pooled') : 'empty_pool',
    seedUsed: roundSeed,
    poolMode: mode,
    truncatedMentions: truncated.length > 0 ? truncated : undefined,
    poolIds: pool.map((a) => a.id),
    spokeRecently: [...spokeRecently],
    ...(lastSpeakerFallback ? { lastSpeakerFallback: true } : {}),
  };
}

/** pool_mode 的权重调整：merge 把最近说过话的人打到 0.3 折；★ v1.8.1 保留 agent 自己的 speak_weight */
function weightFor(a: Agent, mode: 'once' | 'merge', spokeRecently: Set<string>): number {
  const base = a.speak_weight ?? 1;
  if (mode === 'merge' && spokeRecently.has(a.id)) return base * 0.3;
  return base;
}

/** 判断消息里有没有 agent 间的 @（用于 max_agent_chain 计数） */
export function countAgentMentions(text: string, members: Agent[]): number {
  return parseMentions(text, members).valid.length;
}

/** 3-gram Jaccard，用于「没新信息就闭嘴」（DESIGN §7.5） */
export function trigramJaccard(a: string, b: string): number {
  const ga = trigrams(a);
  const gb = trigrams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return inter / (ga.size + gb.size - inter);
}

export function trigrams(s: string): Set<string> {
  const clean = s.replace(/\s+/g, ' ').trim();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= clean.length; i++) out.add(clean.slice(i, i + 3));
  return out;
}

/** 刹车 1（no_new_info）：去除所有空白字符后的最小有效正文长度 */
export const NO_NEW_INFO_MIN_CHARS = 40;
/** 刹车 1（no_new_info）：3-gram Jaccard 复读判定阈值 */
export const NO_NEW_INFO_JACCARD_THRESHOLD = 0.6;

/** 判断同一 agent 在本轮内的新发言是否构成「没新信息」复读 */
export function isNoNewInfoRepeat(prevText: string, nextText: string): boolean {
  const prevClean = prevText.replace(/\s+/g, '');
  const nextClean = nextText.replace(/\s+/g, '');
  if (prevClean.length < NO_NEW_INFO_MIN_CHARS || nextClean.length < NO_NEW_INFO_MIN_CHARS) {
    return false;
  }
  return trigramJaccard(prevText, nextText) > NO_NEW_INFO_JACCARD_THRESHOLD;
}

/**
 * 本地相关性打分：tags/人设关键词 vs 最近消息的 trigram 重叠。
 *
 * ★ 它现在的用途只剩两个（`relevance_gate` 已在 v0.5.4 删掉）：
 *   1. `gate_mode='local'` 时的廉价门控（判 agent 想不想说）
 *   2. `min_speakers` 兜底时挑「谁最该开口」
 * 不要因为它叫 relevance 就以为还有第三处在用。
 */
export function localRelevance(agent: Agent, recent: string[]): number {
  const own = trigrams(`${agent.name}${agent.handle ?? ''}${agent.persona.slice(0, 400)}`);
  let best = 0;
  for (const text of recent) {
    const t = trigrams(text);
    if (t.size === 0) continue;
    let inter = 0;
    for (const g of t) if (own.has(g)) inter++;
    best = Math.max(best, inter / t.size);
  }
  return best;
}
