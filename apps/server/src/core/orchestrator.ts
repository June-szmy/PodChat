// 轮次编排：落用户消息 → 选人 → 串行跑 turn → 刹车 → 自动接力（DESIGN §3 / §7）
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import { emit } from './bus.js';
import { toMessageDtoForWire } from './dto.js';
import { abortTurnsForChat, activeTurnChatIds, activeTurnCount, runTurn, startsWithPass, type TurnResult } from './turn.js';
import {
  bumpBrakeEpoch,
  currentBrakeEpoch,
  dropBrakeEpoch,
  isChatBraked,
  isChatDeleting,
  isSessionDeleting,
  type BrakeEpoch,
} from './brake-control.js';
import { BUDGET_DEFAULTS, readToolBudget, worstCaseRounds } from './budgets.js';
import { pickSpeakers, isNoNewInfoRepeat, localRelevance, matchMentions, isSpeakingAgent, ownProse } from './strategy.js';
import {
  budgetGate,
  computeMaxSubRounds,
  cooling,
  coolingApplies,
  HARD_MAX_SUBROUNDS,
  newRoundState,
  normalizeRules,
  noteDelivered,
  noteSpoke,
  pickForcedSpeaker,
  shouldContinueRound,
  type RoundState,
} from './brakes.js';
import type { DiscussionProgress } from './context.js';
import { activeChats, enqueue } from './writer.js';
import { safeModeActive, safeModePolicy, setSafeMode } from './safe.js';
import { gateSpeaker } from './speaker.js';
import { bumpStickerUse, findStickerRefsInText, getSticker, listStickers, readStickerOrder } from './stickers.js';
import { ensureWindow } from './stickerwindow.js';
import { userName } from './user.js';
import { describeAttachments, readVisionConfig, sanitizeGifKeyframes } from './vision.js';
import { abortVideoTasksForChat, enqueueVideoDescribe, readVideoConfig } from './video.js';
import { checkBackgroundBudget, checkGlobalDailyBudgetFast } from './daily-budget.js';
import { resolveModel, type ResolvedModel } from './modeltier.js';
import { pickUtility, markUtilityFailure } from './utility.js';
import {
  activeSession,
  appendMessage,
  changeMessageKind,
  ChatGoneError,
  chatRules,
  findByIdem,
  findSessionForSend,
  findTriggerMessageForReply,
  SendTargetError,
  getAgent,
  getChat,
  getMessage,
  getSession,
  listAgents,
  listMembers,
  lastN,
  lastDeliveredSpeakerId,
  nextAttemptIdx,
  updateChat,
  updateMessageBody,
  updateMessageStatus,
  updatePickMeta,
} from './repo.js';
import type { Agent, Chat, ChatRules, Message, MessageBody, PickMeta, Session, Usage } from './types.js';
import { ulid } from './ulid.js';
import { activeRoundChatIds, registerRound, totalActiveRounds, touchRound, unregisterRound } from './roundreg.js';
import { notifyExtMessageFinalized, notifyExtRoundSettled } from './ext-events.js';
import { sendBackgroundTemperature } from './limits.js';
import { estimateContinueTokens, realProducedText } from './continuepoint.js';
import { adapterFor, providerConfig } from '../providers/index.js';

function releaseRound(chatId: string, token?: string): void {
  unregisterRound(chatId, token);
  notifyExtRoundSettled(chatId);
}

// ---------------------------------------------------------------- ★ v1.11.0（R3a C13）群级刹车控制与活跃表

export type AdmitPoint = 'sendUserMessage' | 'visionEntry' | 'dequeue' | 'runGate' | 'runTurn' | 'forcedSpeaker';

export interface OrchestratorTestHooks {
  beforeAdmit?: (point: AdmitPoint, chatId: string) => void | Promise<void>;
}

let orchTestHooks: OrchestratorTestHooks | null = null;
let visionDescribeFn: typeof describeAttachments = describeAttachments;

function assertOrchTestGate(): void {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  const inTmp = !rel.startsWith('..') && !path.isAbsolute(rel);
  if (process.env.PODCHAT_TEST !== '1' || !inTmp) {
    throw new Error('test hooks disabled outside isolated test');
  }
}

export function setVisionHookForTest(fn: typeof describeAttachments | null): void {
  if (fn === null) {
    visionDescribeFn = describeAttachments;
    return;
  }
  assertOrchTestGate();
  visionDescribeFn = fn;
}

export async function runEntryVision(args: {
  chatId: string;
  messageId: string;
  brakeEpoch: BrakeEpoch;
}): Promise<{ braked: boolean; message: Message | null }> {
  const { chatId, messageId, brakeEpoch } = args;
  await runBeforeAdmitHook('visionEntry', chatId);
  const visionCtrl = new AbortController();
  addToChatSet(activeEntryVisions, chatId, visionCtrl);
  if (isChatBraked(chatId, brakeEpoch)) {
    removeFromChatSet(activeEntryVisions, chatId, visionCtrl);
    return { braked: true, message: getMessage(messageId) };
  }
  let latest: Message | null = null;
  try {
    await visionDescribeFn(messageId, { signal: visionCtrl.signal });
    latest = getMessage(messageId);
    if (latest) emit({ t: 'message_updated', chatId, msg: toMessageDtoForWire(latest)! });
  } catch {
    /* 识图失败或被刹车中止均不影响主流程：若刹车生效会在下面立刻收束 */
  } finally {
    removeFromChatSet(activeEntryVisions, chatId, visionCtrl);
  }
  if (visionCtrl.signal.aborted || isChatBraked(chatId, brakeEpoch)) {
    return { braked: true, message: latest ?? getMessage(messageId) };
  }
  return { braked: false, message: latest ?? getMessage(messageId) };
}

export function setOrchestratorTestHooks(hooks: OrchestratorTestHooks | null): void {
  if (hooks === null) {
    orchTestHooks = null;
    return;
  }
  assertOrchTestGate();
  orchTestHooks = { ...hooks };
}

async function runBeforeAdmitHook(point: AdmitPoint, chatId: string): Promise<void> {
  if (orchTestHooks?.beforeAdmit) {
    await orchTestHooks.beforeAdmit(point, chatId);
  }
}

const roundControllers = new Map<string, Set<AbortController>>();
const activeEntryVisions = new Map<string, Set<AbortController>>();
const activeGates = new Map<string, Set<{ controller: AbortController; onBrake: () => void }>>();
let orchestratorShuttingDown = false;

/** ★ v1.19.0：标记进入停机排空期，阻止当前 turn 结束后继续开下一 speaker 或自动接力 */
export function markOrchestratorShuttingDown(flag = true): void {
  orchestratorShuttingDown = flag;
}

export function hasInflightActivity(): boolean {
  return (
    totalActiveRounds() > 0 ||
    activeTurnCount() > 0 ||
    roundControllers.size > 0 ||
    activeEntryVisions.size > 0 ||
    activeGates.size > 0 ||
    activeChats().length > 0
  );
}

function collectActiveChatIds(): string[] {
  const ids = new Set<string>();
  for (const id of activeRoundChatIds()) ids.add(id);
  for (const id of activeTurnChatIds()) ids.add(id);
  for (const id of roundControllers.keys()) ids.add(id);
  for (const id of activeEntryVisions.keys()) ids.add(id);
  for (const id of activeGates.keys()) ids.add(id);
  for (const id of activeChats()) ids.add(id);
  return [...ids];
}

export async function drainInflightActivity(
  timeoutMs = 2_000,
): Promise<{ drained: boolean; remainingChatIds: string[] }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (hasInflightActivity()) {
    if (Date.now() >= deadline) {
      return { drained: false, remainingChatIds: collectActiveChatIds() };
    }
    await new Promise<void>((r) => setTimeout(r, 50));
  }
  return { drained: true, remainingChatIds: [] };
}

export function abortAllActiveChats(): number {
  const ids = collectActiveChatIds();
  for (const chatId of ids) {
    try {
      abortChatActivity(chatId);
    } catch {
      /* ignore */
    }
  }
  return ids.length;
}

function addToChatSet<T>(map: Map<string, Set<T>>, chatId: string, item: T): void {
  let set = map.get(chatId);
  if (!set) {
    set = new Set();
    map.set(chatId, set);
  }
  set.add(item);
}

function removeFromChatSet<T>(map: Map<string, Set<T>>, chatId: string, item: T): void {
  const set = map.get(chatId);
  if (!set) return;
  set.delete(item);
  if (set.size === 0) map.delete(chatId);
}

/**
 * ★ v1.11.0（R3a C13）：同步中止指定群的全部在途活动（零 await）。
 * 仅计本次首次触发中止的条目，绝不删除已落库的用户消息。
 */
export function abortChatActivity(chatId: string): { turns: number; gates: number; queued: number } {
  // ★ 先中止 activeTurns 并计数，再中止 roundControllers，避免 parent roundSignal 级联抢先 abort 导致 turns 计数归零
  const abortedTurnIds = abortTurnsForChat(chatId);
  abortVideoTasksForChat(chatId);
  const rounds = roundControllers.get(chatId);
  if (rounds) {
    for (const ctrl of rounds) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
  }
  const visions = activeEntryVisions.get(chatId);
  if (visions) {
    for (const ctrl of visions) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
  }
  let gates = 0;
  const gateSet = activeGates.get(chatId);
  if (gateSet) {
    for (const entry of gateSet) {
      if (!entry.controller.signal.aborted) {
        entry.onBrake();
        entry.controller.abort();
        gates += 1;
      }
    }
  }
  const prevQueue = queueSnapshot.get(chatId) ?? [];
  const queued = prevQueue.filter((q) => q.state === 'queued').length;
  if (prevQueue.length > 0) {
    setQueue(chatId, []);
  }
  return { turns: abortedTurnIds.length, gates, queued };
}

/**
 * ★ v1.11.0（R3a C13）：启用群刹车的唯一同步写口（零 await）。
 * 顺序写死：① 同步落库 safe_mode=true → ② 同步推进单调 BrakeEpoch → ③ 同步扫表取消在途活动。
 */
export function engageChatBrake(
  chatId: string,
  opts: {
    minutes?: number;
    reason?: string;
    rulesPatch?: Partial<ChatRules>;
    otherUpdates?: {
      title?: string | null;
      archived?: number;
      avatar_blob?: string | null;
      avatar_thumb_blob?: string | null;
    };
  } = {},
): { chat: Chat | null; aborted: { turns: number; gates: number; queued: number } } {
  const rulesPatch = opts.rulesPatch ?? setSafeMode(true, { minutes: opts.minutes, reason: opts.reason });
  const updated = updateChat(chatId, {
    ...(opts.otherUpdates ?? {}),
    rules: rulesPatch as never,
  });
  if (!updated) {
    return { chat: null, aborted: { turns: 0, gates: 0, queued: 0 } };
  }
  bumpBrakeEpoch(chatId);
  const aborted = abortChatActivity(chatId);
  return { chat: updated, aborted };
}

export { currentBrakeEpoch, dropBrakeEpoch, isChatBraked, type BrakeEpoch };

export interface SendInput {
  chatId: string;
  text: string;
  replyTo?: string | null;
  attachments?: MessageBody['attachments'];
  /** 临时策略覆盖（本轮只生效，不改群规则） */
  tempPolicy?: { noPool?: boolean };
  /**
   * ★★ v0.21.16：**把这条消息写进哪一段**（可选）。
   *
   *   不传 = 今天的行为（`activeSession()` 取最新 active 段），一个字都不改。
   *   传了 = 必须属于本 chat 且是 active；否则抛 `SendTargetError`
   *   （归档 → 409、不属于本 chat / 不存在 → 400）。
   *
   *   ★ 为什么不做成「顺手取消归档」：自动改状态 = 静默替用户做决定，
   *     正是这一轮要修的那类毛病。
   *   ★ 解析走 `findSessionForSend()`（只读）——**绝不能回落 `activeSession()`**，
   *     那个函数在找不到 active 段时会 INSERT 一行新 session。
   */
  sessionId?: string;
  /**
   * ★ v0.13：用户发的是表情。
   *
   *   传了它就不看 `text`/`attachments` —— 服务端按 id 查出 label 和图，
   *   把消息建成 `kind='sticker'`。**用户发和 agent 发走同一条通道**，
   *   所以时间线/导出/未读/L1 上下文全都自动支持。
   */
  stickerId?: string;
}

export interface SendResult {
  userMessage: Message;
  roundToken: string;
  speakers: string[];
  reason: string;
  /**
   * ★ v0.21.16：消息**真的**落进了哪一段。
   *   前端靠它「发完切视图」，验收靠它比对「写目标生效了没」——两边都不许靠猜。
   */
  sessionId: string;
  /**
   * ★ v0.21.16：本轮预算闸的结论（**直接引用 `:budgetGate` 那次判定，不许重算**）。
   *
   *   为什么进回执：`preview-round` 和真实轮次各算一份预算，是全项目最忌的「两套口径」。
   *   验收拿两个 `budget.downgrade` + `budget.reason` 一对一比，才能钉死它们同源。
   *   ★ 组装位置必须在 `budgetGate` **之后** —— 早于它这里就是 undefined。
   */
  budget: { downgrade: boolean; reason: string; used: number; limit: number };
}

const USER_ID = 'user:june';
/**
 * @deprecated v0.11 起显示名走资料卡（`core/user.ts` 的 `userName()`）。
 *   这里保留一个**动态 getter** 只是为了不打断老 import ——
 *   任何地方把它存进变量当常量用，都会拿到过期的名字。
 */
function currentUserName(): string {
  return userName();
}

/**
 * ★★ v0.21.16：**发送目标段的唯一解析点**。
 *
 *   - 没传 `sessionId` → `activeSession()`，**今天的行为一个字不改**（默认落最新段）。
 *   - 传了 → `findSessionForSend()` 只读校验，失败抛 `SendTargetError`。
 *
 *   ★★ 这两条分支**必须是两个函数**，不能写成 `getSession(x) ?? activeSession()`：
 *     `activeSession()` 在找不到 active 段时会 INSERT 一行新 session，
 *     当成兜底就等于「目标段无效 → 悄悄建个新段再把话写进去」。
 *     验收 `accept-send-target` 第 7 条专钉这一点（断言会话行数不变）。
 */
function resolveSendSession(chatId: string, wanted?: string): Session {
  if (!wanted) return activeSession(chatId);
  const r = findSessionForSend(chatId, wanted);
  if (!r.ok) throw new SendTargetError(r.code);
  return r.session;
}

/** 用户发一条消息：落库 + 开一轮（异步跑 turn，不阻塞响应） */
export async function sendUserMessage(input: SendInput): Promise<SendResult> {
  const chat = getChat(input.chatId);
  if (!chat) throw new Error('chat 不存在');
  const session = resolveSendSession(chat.id, input.sessionId);
  const rules = normalizeRules(chatRules(chat));
  // ★ v1.11.0（R3a C13）：唯一同步捕获点（任何 await 之前，与 rules 判定同一同步块）
  const brakeEpoch = currentBrakeEpoch(chat.id);

  const roundToken = ulid();
  /**
   * ★★ 2026-11-26：**本轮的起点**，在这里（user turn 最开始）取一次。
   *
   *   为什么要提前取、而不是等 `newRoundState` 里 `Date.now()`：
   *     `:205` 判**首轮**冷却时 `RoundState` 还没被创建（`:285` 才建），
   *     那边要一个「本轮从什么时候开始」的值，只能从这里传下去。
   *
   *   ★ 单位：`repo.ts` 的 `now()` 就是 `Date.now()`（毫秒），和它同源，可以直接比。
   */
  const roundStartedAt = Date.now();
  /**
   * ★★ v0.13.2：在这里（**user turn 开始、上一轮已结束**）定下这一轮的表情窗口。
   *
   *   为什么必须在这一刻而不是别处：
   *   - **不能是子轮边界**：一次 user turn 内 A→B→C 之间也有空隙，
   *     那里刷新会让 B 和 C 看到不同清单 —— C 想发 A 刚发过的那张，发现没了。
   *   - **不能是定时器 / 按天**：那又变回「清单绑在一个会自己走的时钟上」，
   *     正是 v0.13、v0.13.1 两次踩的坑。
   *   - **不能是每轮都算**：那等于没有快照。
   *
   *   这个方法内部会判「该不该刷新」（全局版本变了 / 超过 7 天 / 首次），
   *   不该刷就原样返回 —— 所以调它一次是便宜的。
   */
  try {
    ensureWindow(chat.id, listStickers(), Date.now(), readStickerOrder());
  } catch {
    /* 表情库坏了不该拖垮整轮对话：退化成「这一轮没有表情清单」 */
  }
  /**
   * ★ v0.13：用户发表情 —— 先查出来，再决定这条消息长什么样。
   *
   *   `body.text` 存 label 而不是空串：L1 原文窗 / 导出 md / 未读预览
   *   全都直接读 `body.text`，空串会在那些地方显示空气泡。
   */
  const sticker = input.stickerId ? getSticker(input.stickerId) : null;
  if (input.stickerId && !sticker) throw new Error('表情不存在（可能刚被删了）');
  const hasVideo = !sticker && (input.attachments ?? []).some((a) => (a.mime ?? '').startsWith('video/') || a.video === true);
  const msgKind = sticker ? ('sticker' as const) : hasVideo ? ('video' as const) : ('text' as const);
  const msgText = sticker ? sticker.label : input.text;
  const msgAtts = sticker
    ? [{ blob: sticker.thumb || sticker.blob, name: `${sticker.label}.webp`, mime: 'image/webp' }]
    : input.attachments?.map((att) => {
        if (att.mime !== 'image/gif' || att.keyframes === undefined) return att;
        const cleaned = sanitizeGifKeyframes(att.keyframes);
        if (cleaned.length === 0) {
          const { keyframes: _drop, ...rest } = att;
          return rest;
        }
        return { ...att, keyframes: cleaned };
      });

  let userMsg = await enqueue(chat.id, async () => {
    return appendMessage({
      chatId: chat.id,
      sessionId: session.id,
      senderKind: 'user',
      senderId: USER_ID,
      kind: msgKind,
      status: 'done',
      roundToken,
      body: { text: msgText, replyTo: input.replyTo ?? null, mentions: [], attachments: msgAtts, ...(sticker ? { stickerId: sticker.id } : {}) } as never,
    });
  });
  /**
   * ★★ v0.20：用户轮也登记（§5.5）——「用户轮跑着时外部不许叠轮」靠它。
   *   所有权：token 交给 `runRound()` 的 finally 注销；早退路径在这之前各自注销。
   */
  const regToken = registerRound(chat.id, { kind: 'user' });
  if (sticker) bumpStickerUse(sticker.id);
  /**
   * ★★ v0.22.2：**用户正文里的 [标签] 也要记账**。
   *
   *   v0.22.1 之前用户从面板发表情走 POST /api/stickers/:id/use；v0.22.2 起面板改成
   *   「插进输入框」，那条路没了 —— 如果这里还不记，用户自己用的表情永远不计数，
   *   而常驻位正是按 uses 排的（会退化成「只有 agent 用的那几张」）。
   *   ★ 只认全局表情（私有表情在用户消息上根本不渲染，记了就是两套口径）。
   *   ★ 记账跟着**新消息落库**走：重试/续写都是新行，天然不会重复计。
   */
  if (!sticker && (msgKind === 'text' || msgKind === 'video') && String(msgText ?? '').trim()) {
    try {
      for (const ref of findStickerRefsInText(msgText, undefined, { globalOnly: true })) bumpStickerUse(ref.id);
    } catch {
      /* 表情库坏了不该拖垮发送 */
    }
  }

  emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(userMsg)! });
  notifyExtMessageFinalized(userMsg.id);

  /**
   * ★ v0.12 刹车总开关：**消息照存，但谁都不叫**。
   *
   *   放在「落库 + emit 之后」而不是函数开头 —— 用户点发送要立刻看见自己的气泡，
   *   不能因为刹着车就让他以为消息没发出去。
   *
   *   ★ 为什么连识图也跳过：刹车的意思是「这一轮什么钱都不花」。
   *     识图是一次 VLM 调用，真花钱。
   */
  const safe = safeModePolicy(rules);
  /**
   * ★★ v0.21.16：预算闸**提到刹车判断之前**算一次。
   *
   *   两个理由，都不是风格问题：
   *   ① 回执要带 `budget`，而刹车的早退在 `:210` —— 闸留在下面的话，刹车这条 return
   *      只能给一个假值或漏字段，验收「preview 与真实同口径」就没法比。
   *   ② `budgetGate()` 是**纯函数**（读 `session.stats_json` 那个快照），提前算不改任何行为；
   *      它不花钱、不发请求。
   *   ★ 下面 `.downgrade` 那几处引用的就是这**同一个变量** —— 回执里的 `budget` 也必须是它，
   *     不许在 return 处再调一次 `budgetGate()`（那会在轮次已经跑起来之后重算，reason 都可能不一样）。
   */
  const spendGate = budgetGate(rules, sessionSpend(session.stats_json));

  if (!safe.pick) {
    if (safe.note) void noteSystem(chat.id, session.id, roundToken, safe.note);
    emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
    releaseRound(chat.id, regToken);
    return { userMessage: userMsg, roundToken, speakers: [], reason: 'safe_mode', sessionId: session.id, budget: spendGate };
  }

  await runBeforeAdmitHook('sendUserMessage', chat.id);
  if (isChatBraked(chat.id, brakeEpoch)) {
    emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
    releaseRound(chat.id, regToken);
    return { userMessage: userMsg, roundToken, speakers: [], reason: 'safe_mode', sessionId: session.id, budget: spendGate };
  }

  /**
   * ★ v0.7（DESIGN §22.2）：带图的消息，**在选人之前**先把识图跑完。
   */
  const hasImage = (input.attachments ?? []).some((a) => (a.mime ?? '').startsWith('image/'));
  const visionMode = readVisionConfig().mode;
  if (hasImage && (visionMode === 'vlm' || visionMode === 'both')) {
    const vRes = await runEntryVision({ chatId: chat.id, messageId: userMsg.id, brakeEpoch });
    if (vRes.message) userMsg = vRes.message; // 后面选人/轮次用的是同一条，描述要带上
    if (vRes.braked) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
      releaseRound(chat.id, regToken);
      return { userMessage: userMsg, roundToken, speakers: [], reason: 'safe_mode', sessionId: session.id, budget: spendGate };
    }
  }

  // ★ v1.21.0：视频后台 VLM 纯异步入队（绝不 await 阻塞首轮开轮；刹车/删段时跳过）
  const videoMode = readVideoConfig().mode;
  if (
    hasVideo &&
    (videoMode === 'vlm' || videoMode === 'both') &&
    !isChatBraked(chat.id, brakeEpoch) &&
    !isSessionDeleting(session.id)
  ) {
    enqueueVideoDescribe({
      chatId: chat.id,
      sessionId: session.id,
      messageId: userMsg.id,
      brakeEpoch,
      broadcast: (ev) => emit(ev),
    });
  }

  /**
   * ★ v0.20：选人 / 落 pick / 起轮全部搬进 `startRoundFromMessage()`，
   *   外部通道和用户发送走同一段编排（§5.4）。这里只剩「用户消息已经落库、确定要开轮」。
   */
  let round: { speakers: string[]; reason: string; budget: ReturnType<typeof startRoundFromMessage>['budget'] };
  try {
    round = startRoundFromMessage({
      chat,
      session,
      rules,
      roundToken,
      roundStartedAt,
      triggerText: input.text,
      textForPick: input.text,
      sourceMessage: userMsg,
      sourceIsTrigger: true,
      tempPolicy: input.tempPolicy,
      respectMention: true,
      regToken,
      brakeEpoch,
    });
  } catch (e) {
    releaseRound(chat.id, regToken);
    throw e;
  }

  return { userMessage: userMsg, roundToken, speakers: round.speakers, reason: round.reason, sessionId: session.id, budget: round.budget };
}

/**
 * ★★ v0.20：从 `sendUserMessage()` 抽出来的「选人 → 落 pick → 起轮」。
 *
 *   外部通道（trigger:round）和用户发送都走这里，不许各写一套选人 ——
 *   两套实现迟早漂，而选人是「凭什么叫到这些人」的唯一解释。
 *
 *   调用方负责：消息先落库、roundToken 先生成、`regToken` 已登记（用户轮）或
 *   已 claim（外部轮）。轮跑完由 `runRound()` 统一注销 regToken。
 */
export function startRoundFromMessage(args: {
  chat: Chat;
  session: Session;
  rules: Required<ChatRules>;
  roundToken: string;
  roundStartedAt: number;
  triggerText: string;
  textForPick: string;
  sourceMessage: Message;
  /** ★ v1.13.1（P1）：显式必传，标明 sourceMessage 是否就是本轮触发消息 */
  sourceIsTrigger: boolean;
  tempPolicy?: { noPool?: boolean };
  triggerSource?: string;
  /**
   * ★ v1.8.1（F5）：只有「普通用户发言」这一条路吃 `speak_policy=mention`。
   *   外部 `/round`、用户点「继续/重试」是显式开轮命令，不该被 @ 规则拦。
   */
  respectMention?: boolean;
  regToken?: string;
  /** ★ v1.11.0（R3a C13）：必填刹车代际 */
  brakeEpoch: BrakeEpoch;
}): { speakers: string[]; reason: string; budget: ReturnType<typeof budgetGate> } {
  const { chat, session, rules, roundToken } = args;
  const spendGate = budgetGate(rules, sessionSpend(session.stats_json));
  if (isChatDeleting(chat.id)) {
    emit({ t: 'turn_end', chatId: chat.id, reason: 'chat_deleting' });
    releaseRound(chat.id, args.regToken);
    return { speakers: [], reason: 'chat_deleting', budget: spendGate };
  }
  if (isChatBraked(chat.id, args.brakeEpoch)) {
    emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
    releaseRound(chat.id, args.regToken);
    return { speakers: [], reason: 'safe_mode', budget: spendGate };
  }
  const dailyFast = checkGlobalDailyBudgetFast();
  if (!dailyFast.allowed) {
    void noteSystem(
      chat.id,
      session.id,
      roundToken,
      `⚠️ 日预算已达上限：${dailyFast.message}（约 ${Math.ceil(dailyFast.retryAfterMidnightSec / 60)} 分钟后重置）`,
    );
    emit({ t: 'turn_end', chatId: chat.id, reason: 'daily_budget_exceeded' });
    releaseRound(chat.id, args.regToken);
    return { speakers: [], reason: 'daily_budget_exceeded', budget: spendGate };
  }
  // 选人
  const memberIds = listMembers(chat.id);
  // ★ 同 previewRound：故意不过滤 enabled，交给 pickSpeakers 和 parseMentions 各自判
  const members = memberIds.map((id) => getAgent(id)).filter((a): a is Agent => !!a);
  const window = lastN(chat.id, rules.pool_window, { excludePass: true });

  // ★ 预算闸：本 session 花超了 → 本轮降级 exclusive（只回被 @ 的人）
  //   ★ v0.21.16：`spendGate` 已在刹车判定之前算过（见上面的注释），这里只是引用，
  //     不再算第二遍 —— 两处各算一次就是「同一个数字两个来源」。
  const noPool =
    spendGate.downgrade ||
    args.tempPolicy?.noPool === true ||
    /**
     * ★ v1.8.1（F5）：mention = 没 @ 就不进池。以前只在 brakes 读，首轮照常抽人扣费。
     *   只作用在「普通用户发言」（`respectMention`）与群聊；DM 与显式开轮命令不受影响。
     */
    (args.respectMention === true && chat.kind === 'group' && rules.speak_policy === 'mention');
  const effectiveRules = { ...rules };
  if (spendGate.downgrade) {
    effectiveRules.auto_continue = false;
    effectiveRules.mention_mode = 'exclusive';
    void noteSystem(chat.id, session.id, roundToken, `⚠️ 预算闸：${spendGate.reason}`);
  }

  // ★ 冷却名单（默认只影响「自动接力」；scope=all 时才连用户这一轮也拦。私聊一律不设冷却）
  /**
   * ★★ 2026-11-26：`before` 传本轮起点，**本轮自己说的话不算冷却证据**。
   *   冷却当初的用途就是「跨轮限速」（DESIGN §7.5 是防对喷的四道闸之一），
   *   本轮由 `delivered` / `attempted` 管，两个系统不该互相拆台。
   */
  const coolingIds =
    chat.kind === 'group' && coolingApplies(rules, false)
      ? members
          .filter((a) => isSpeakingAgent(a) && cooling(a.id, lastN(chat.id, 60, { excludePass: false }), rules, Date.now(), args.roundStartedAt))
          .map((a) => a.id)
      : [];

  // ★ v1.17.3（#6）：每次新开轮都按当时 DB 取上一位真正交付的 hosted 发言者（无历史 → undefined）
  const lastSpeakerId = lastDeliveredSpeakerId(chat.id);
  const pick = pickSpeakers({
    text: args.textForPick,
    members,
    window,
    rules: effectiveRules,
    roundSeed: rules.round_seed || Date.now() % 100000,
    cooling: coolingIds,
    noPool,
    /**
     * ★ 必须传**全库** agent：`parseMentions` 靠它区分
     *   「全库都没这个 handle（是普通文本）」和「这个人存在、但不在本群（无效 @）」。
     *   不传的话 knownByHandle 里只有本群成员，于是 `@一个外群的人` 会被当成普通文本 ——
     *   既不叫到人、也不提示，正是这次要修的静默失败。
     */
    allAgents: listAgents(),
    lastSpeakerId,
  });

  /**
   * ★ v0.10.1（schema v7）：把抽签的全过程落进 user 消息的 pick_json。
   *
   *   千问第五轮评审原话：「多 agent 系统 90% 的 debug 时间都花在『它凭什么说话』上，
   *   这个字段现在不留，后面补要动数据模型」。
   *   她说的对 —— 而且「重放这一轮」也需要同一个 seed。
   *
   *   ★ 为什么挂在 user 消息上：抽签是「一条用户消息触发的那一轮」的属性；
   *     一轮里可能抽 3 个人，也可能一个都没抽到（后者挂在 agent 消息上就无处可记）。
   */
  const pickMeta: PickMeta = {
    seed: pick.seedUsed ?? 0,
    speakers: pick.speakers,
    mentioned: pick.mentioned,
    invalidMentions: pick.invalidMentions ?? [],
    mentionAll: !!pick.mentionAll,
    truncated: pick.truncatedMentions ?? [],
    pool: pick.poolIds ?? [],
    cooling: coolingIds,
    poolWindow: effectiveRules.pool_window,
    poolSize: effectiveRules.pool_size,
    poolMode: effectiveRules.pool_mode,
    mentionMode: effectiveRules.mention_mode,
    gateMode: effectiveRules.gate_mode,
    maxAutoTurns: effectiveRules.maxAutoTurns,
    maxAgentChain: effectiveRules.max_agent_chain,
    maxSpeakers: effectiveRules.max_speakers_per_round,
    estCallsUpper: estimateMaxCalls({ rules: effectiveRules, picked: pick.speakers.length, mentionedCount: 0 }).total,
    tempPolicy: args.tempPolicy,
    ...(pick.lastSpeakerId !== undefined ? { lastSpeakerId: pick.lastSpeakerId } : {}),
    ...(pick.lastSpeakerFallback ? { lastSpeakerFallback: true } : {}),
    /**
     * ★ v1.3.0：标清这一轮是谁开的。
     *   外部 `/round` 借一条**早已发过的**消息当 source 时，`external_round` 能让人一眼分清
     *   「这条消息自己开了轮」和「它只是被借去记账」（实测踩过，见 `types.ts` 的 `via` 注释）。
     */
    via: (args.triggerSource ?? 'user').startsWith('external:') ? 'external_round' : 'user',
  };
  // ★ 落库：这一轮凭什么叫到这些人 —— 事后可解释、可重放
  updatePickMeta(args.sourceMessage.id, pickMeta, pick.reason);

  /**
   * ★ v0.10.1：@ 的四种失败以前全是静默的，现在都往群里说一句。
   *   她说「被 @ 却没回，是用户最不能接受的失败」——对。静默失败比报错糟一个量级：
   *   用户不知道是 bug 还是自己打错了字，只能干瞪眼。
   */
  const mentionNotes: string[] = [];
  if (pick.invalidMentions?.length) {
    const notMember = pick.invalidMentions.filter((m) => m.reason === 'not_member').map((m) => `@${m.token}`);
    const disabled = pick.invalidMentions.filter((m) => m.reason === 'disabled').map((m) => `@${m.token}`);
    /**
     * ★★ v1.3.0：`@外部 agent` 现在是**独立一类**，不再是静默跳过。
     *
     *   以前 `strategy.ts` 直接 `continue`，用户看到的是「我点了名，没人回，也没提示」。
     *   现在给它一句人话，说清「它不会在这里跑，但话已经留给它了」——
     *   这比「已被禁用」准确（它没被禁用），也比沉默好得多。
     */
    const external = pick.invalidMentions.filter((m) => m.reason === 'external').map((m) => `@${m.token}`);
    if (notMember.length) mentionNotes.push(`${notMember.join('、')} 不在本群，没叫到`);
    if (disabled.length) mentionNotes.push(`${disabled.join('、')} 已被禁用，没叫到`);
    if (external.length) {
      mentionNotes.push(`${external.join('、')} 是外部 agent（不在本站运行）——已给它留话，它自己来看`);
    }
  }
  if (pick.truncatedMentions?.length) {
    const names = pick.truncatedMentions.map((id) => `@${getAgent(id)?.name ?? id}`);
    mentionNotes.push(`超过一圈 ${effectiveRules.max_speakers_per_round} 人的上限，${names.join('、')} 这轮没叫到`);
  }
  // ★ v0.10.1：一个都没叫到时，明说「这轮没人会回」——
  //   否则用户盯着界面等，而系统这边已经静悄悄结束了。
  if (pick.speakers.length === 0 && pick.reason === 'mention_invalid') {
    mentionNotes.push('这轮没人会回（你点的人一个都叫不到）');
  }
  if (mentionNotes.length) {
    void noteSystem(chat.id, session.id, roundToken, `⚠️ ${mentionNotes.join('；')}`);
  }

  const state = newRoundState(chat.id, roundToken, args.roundStartedAt);
  for (const id of pick.speakers) noteSpoke(state, id);

  // 异步跑（不 await）
  void runRound({
    chat,
    sessionId: session.id,
    roundToken,
    userText: args.textForPick,
    speakers: pick.speakers,
    triggerText: args.textForPick,
    triggerMessageId: args.sourceIsTrigger ? args.sourceMessage.id : undefined,
    rules: effectiveRules,
    state,
    members,
    regToken: args.regToken,
    triggerSource: args.triggerSource ?? 'user',
    brakeEpoch: args.brakeEpoch,
  }).catch((e) => {
    /**
     * ★★ v0.21.12：**会话 / agent 被删** 不是「轮次失败」，是「这轮没意义了」。
     *
     *   以前这里一律 `console.error('runRound failed')` + emit 一个 `turn_end:error`，
     *   前端弹一条错误条 —— 而真实原因是用户自己刚把会话删了。
     *   现在的处置（和 `ChatGoneError` 的注释一致）：**只打一行 warn，不刷错误条、不重试**。
     */
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'runRound', chatId: chat.id });
      emit({ t: 'turn_end', chatId: chat.id, reason: 'chat_gone' });
      return;
    }
    // eslint-disable-next-line no-console
    console.error('[orchestrator] runRound failed', e);
    emit({ t: 'turn_end', chatId: chat.id, reason: 'error' });
  }).finally(() => releaseRound(chat.id, args.regToken));


  return { speakers: pick.speakers, reason: pick.reason, budget: spendGate };
}

/**
 * 本轮最坏情况要打几次模型调用（给发送前的提示用）。
 *
 * ★ v0.10.1 修的是一个**会直接误导用户花钱**的 bug：
 *   以前 `estCalls: pick.speakers.length`，5 人群 pool_size=2 时面板显示「2 次调用」，
 *   而真实上界是 4 子轮 × 2 人 × (1 gate + 1 正文 + 2 工具回灌) = 32 次。
 *   差一个数量级，属于「低估让用户账单失控」，不是文案问题。
 *
 * 口径（全部取上界，宁可高估）：
 *   子轮数   = auto_continue ? min(maxAutoTurns, poolBudget + 1) : 1
 *              （poolBudget 是「还能再抽几次」，首轮不算在 poolBudget 里）
 *   每部调用 = 1 次正文
 *              + 1 次 gate（agent_can_pass && gate_mode != off）
 *              + maxToolRounds 次工具回灌后的续答（默认 2）
 *   每子轮   = min(max_speakers_per_round, pool_size + 被 @ 的人数)
 *
 * ★ 为什么不把搜索/识图的**按次费用**算进来：它们不产生「调用次数」而是各自记账，
 *   混进来会让「N 次调用」这个数字失去意义。面板另外显示「不含搜索/识图」。
 */
export function estimateMaxCalls(args: {
  rules: Required<ChatRules>;
  picked: number;
  /** 被有效 @ 的人数（这些是必回的，pool_size 之外还要加） */
  mentionedCount: number;
  /** 单 turn 最多几轮工具循环（turn.ts 按设置读，默认 4；这里只做纯函数的上界估算） */
  maxToolRounds?: number;
}): { subRounds: number; perSpeaker: number; maxSpeakers: number; total: number } {
  const r = args.rules;
  const tool = args.maxToolRounds ?? BUDGET_DEFAULTS.toolRounds;
  const subRounds = r.auto_continue ? Math.max(1, Math.min(r.maxAutoTurns, r.poolBudget + 1)) : 1;
  const perSpeaker = 1 + (r.agent_can_pass && r.gate_mode !== 'off' ? 1 : 0) + tool;
  const maxSpeakers = Math.min(r.max_speakers_per_round, Math.max(args.picked, args.picked + args.mentionedCount));
  return { subRounds, perSpeaker, maxSpeakers, total: subRounds * perSpeaker * maxSpeakers };
}

/**
 * 预估本轮会叫到谁（preview-round，不落库）
 *
 * ★★ v0.21.16：加第 4 参 `sessionId` —— **预览和真实轮次必须按同一段算预算**。
 *
 *   不传 = 最新 active 段（今天的行为）；传了就走 `findSessionForSend()`，
 *   ★ **不许在这里另写一遍 `status !== 'active'`**：口径是判定函数，不是调用点的 if。
 *
 *   解析失败（归档 / 不属于本 chat）时**不抛、不 4xx**，回 `sessionError` 让前端把原因画出来：
 *   预览是打字的实时提示，每敲一个字弹一次 409 没法用。真正的拒绝在发送那一步（409 / 400）。
 */
export function previewRound(
  chatId: string,
  text: string,
  tempPolicy?: { noPool?: boolean },
  sessionId?: string,
): {
  speakers: { id: string; name: string }[];
  /** ★ v0.19：这一轮每个人会用哪个模型（预览要和真实 turn 一致，别只报「几次调用」） */
  models: { id: string; name: string; tier: 'primary' | 'alt'; model: string | null; fallback?: string }[];
  reason: string;
  estCalls: number;
  estCallsUpper: number;
  estSubRounds: number;
  perSpeakerCalls: number;
  invalidMentions: { token: string; reason: 'not_member' | 'disabled' | 'external' }[];
  mentionAll: boolean;
  truncated: { id: string; name: string }[];
  cooling: string[];
  poolMode: string;
  downgraded: boolean;
  /** ★ v0.12：刹车开着时前端要显示「这条发出去不会有人回」 */
  safe_mode: boolean;
  /** ★ v0.21.16：这一份预览是**按哪一段**算的（验收拿它和真实回执的 `sessionId` 比） */
  sessionId: string | null;
  /** ★ v0.21.16：预算闸结论 —— 和 `SendResult.budget` 同一份来源、同一条判据 */
  budget: { downgrade: boolean; reason: string; used: number; limit: number } | null;
  /** ★ v0.21.16：目标段不可用（归档 / 不属于本 chat）。前端必须画出来，别显示成「没人会回」 */
  sessionError?: 'session_not_found' | 'session_archived';
} {
  const chat = getChat(chatId);
  if (!chat) throw new Error('chat 不存在');
  const rules = normalizeRules(chatRules(chat));
  /**
   * ★★ v0.21.16：目标段解析。**传了就必须是它，不许回落 `activeSession()`** ——
   *   那个函数会 INSERT 新段（见 `findSessionForSend` 的三条注释）。
   */
  let session: Session | null = null;
  let sessionError: 'session_not_found' | 'session_archived' | undefined;
  if (sessionId) {
    const r = findSessionForSend(chatId, sessionId);
    if (r.ok) session = r.session;
    else sessionError = r.code;
  } else {
    session = activeSession(chatId);
  }
  if (!session) {
    /**
     * ★ 目标段不可用：**不抛、不 4xx**，回一份「空预览 + 原因」。
     *   402/409 打在这里会让输入框每敲一下弹一次错（预览是咨询，不是执行）。
     *   ★ 但也**不许**回成 `speakers: []` 了事 —— 前端会把「没人会回」当成结论，
     *     那才是真误导。`reason` 单独给一个不走常规枚举的值，逼前端显式处理。
     */
    return {
      speakers: [],
      models: [],
      reason: 'session_invalid',
      estCalls: 0,
      estCallsUpper: 0,
      estSubRounds: 0,
      perSpeakerCalls: 0,
      invalidMentions: [],
      mentionAll: false,
      truncated: [],
      cooling: [],
      poolMode: rules.pool_mode,
      downgraded: false,
      safe_mode: false,
      sessionId: null,
      budget: null,
      sessionError,
    };
  }
  const spendGate = budgetGate(rules, sessionSpend(session.stats_json));
  const safe = safeModePolicy(rules);
  /**
   * ★ v0.12：刹车状态下直接回「0 人、0 调用」，不再往下算。
   *
   *   理由：预览的用途是「我发这句要花多少钱 / 谁会回」。
   *   刹着车的时候答案是**没人回、0 块钱** —— 继续按规则算出一个「会抽 2 个人」
   *   才是骗人。前端拿 `safe_mode: true` 和 `estCalls: 0` 就能显示对的提示。
   */
  if (!safe.pick) {
    return {
      speakers: [],
      models: [],
      reason: 'safe_mode',
      estCalls: 0,
      estCallsUpper: 0,
      estSubRounds: 0,
      perSpeakerCalls: 0,
      invalidMentions: [],
      mentionAll: false,
      truncated: [],
      cooling: [],
      poolMode: rules.pool_mode,
      downgraded: false,
      safe_mode: true,
      sessionId: session.id,
      budget: spendGate,
    };
  }
  const memberIds = listMembers(chatId);
  /**
   * ★ 这里**故意不再按 enabled 过滤**：`pickSpeakers` 内部会用 `isSpeakingAgent` 再筛一遍，
   *   而 `parseMentions` 需要看见「这个成员在群里但被禁用了」才能报 `disabled`。
   *   以前提前滤掉，于是「@ 了一个被禁用的 agent」既不在 speakers 里、也不在 invalid 里 ——
   *   静默消失，用户以为坏了。
   */
  const members = memberIds.map((id) => getAgent(id)).filter((a): a is Agent => !!a);
  const window = lastN(chatId, rules.pool_window, { excludePass: true });

  /** ★★ v0.21.16：`session`/`spendGate` 已在函数开头解析过（见上），这里不再取第二遍 */
  const noPool =
    spendGate.downgrade ||
    tempPolicy?.noPool === true ||
    // ★ v1.8.1（F5）：mention 模式首轮也不许进池抽人（只群聊；DM 不受影响）。
    (chat.kind === 'group' && rules.speak_policy === 'mention');
  const coolingIds =
    chat.kind === 'group' && coolingApplies(rules, false)
      ? members.filter((a) => isSpeakingAgent(a) && cooling(a.id, lastN(chatId, 60, { excludePass: false }), rules)).map((a) => a.id)
      : [];

  // ★ v1.17.3（#6）：preview 同样取 lastSpeaker，但它只是 advisory，不写库、也不缓存给实发
  const lastSpeakerId = lastDeliveredSpeakerId(chatId);
  const pick = pickSpeakers({
    text,
    members,
    window,
    rules,
    roundSeed: rules.round_seed || 12345,
    cooling: coolingIds,
    noPool,
    allAgents: listAgents(),
    lastSpeakerId,
  });
  const est = estimateMaxCalls({ rules, picked: pick.speakers.length, mentionedCount: 0, maxToolRounds: worstCaseRounds(readToolBudget().toolRounds) });
  return {
    speakers: pick.speakers.map((id) => ({ id, name: getAgent(id)?.name ?? id })),
    models: pick.speakers.map((id) => {
      const a = getAgent(id);
      const r = a ? resolveModel(a, rules) : { providerId: null, modelId: null, tier: 'primary' as const };
      /**
       * ★ v0.21.9：带上**生效的思考档**。
       *   同模型省电档时 `model` 和主档一模一样，只发 `model` 的预览看不出「降没降」。
       *   真实生效值 = alt 专属值 || 主档值（留空 = 继承主档，和运行期口径一致）。
       */
      let mainReasoning: string | undefined;
      try {
        mainReasoning = (JSON.parse(a?.params_json ?? '{}') as { reasoning?: string }).reasoning;
      } catch {
        mainReasoning = undefined;
      }
      const effReasoning = r.tier === 'alt' ? r.reasoning || mainReasoning : undefined;
      return {
        id,
        name: a?.name ?? id,
        tier: r.tier,
        model: r.modelId,
        ...(r.fallback ? { fallback: r.fallback } : {}),
        ...(r.tier === 'alt' && effReasoning ? { reasoning: effReasoning } : {}),
      };
    }),
    reason: pick.reason,
    // ★ 首轮实际就是这么多人；estCalls 保留老含义（首轮调用数），estCallsUpper 是含接龙的上界
    estCalls: pick.speakers.length,
    estCallsUpper: est.total,
    estSubRounds: est.subRounds,
    perSpeakerCalls: est.perSpeaker,
    invalidMentions: pick.invalidMentions ?? [],
    mentionAll: !!pick.mentionAll,
    truncated: (pick.truncatedMentions ?? []).map((id) => ({ id, name: getAgent(id)?.name ?? id })),
    cooling: coolingIds.map((id) => getAgent(id)?.name ?? id),
    poolMode: rules.pool_mode,
    downgraded: spendGate.downgrade,
    safe_mode: false,
    sessionId: session.id,
    budget: spendGate,
  };
}

export interface RoundContext {
  chat: Chat;
  sessionId: string;
  roundToken: string;
  /** ★ v0.20：活跃轮注册 token（用户轮 / 外部 claim），由 runRound 的 finally 注销 */
  regToken?: string;
  /** ★ v0.20：成本归因（'user' / 'external:<agentId>' / 'system:<用途>'） */
  triggerSource?: string;
  userText: string;
  speakers: string[];
  triggerText: string;
  /** ★ v1.13.1（P1）：本轮触发消息 id（已进 L1 时 tail 不再复读正文） */
  triggerMessageId?: string;
  /** 已归一化的规则（预算闸可能把它降级过） */
  rules: Required<ChatRules>;
  /** 本轮状态（autoTurns / chain / poolRounds / 冷却） */
  state: RoundState;
  members: Agent[];
  /**
   * ★ v0.19：整轮的模型档位快照（user turn 开始时解析一次）。
   *   轮内切档不改变当前轮；子轮 / 接龙都读这份。
   */
  tierSnapshot?: Map<string, ResolvedModel>;
  /**
   * ★ v0.19.1：本轮「已判死的省电模型」闩锁（key = `{provider}::{model}`）。
   *   一轮只撞一次 404，后续跳直接主档并标 latched。
   */
  tierLatch?: Set<string>;
  /** ★ v1.11.0（R3a C13）：必填刹车代际与整轮中止信号 */
  brakeEpoch: BrakeEpoch;
  roundSignal?: AbortSignal;
}

/**
 * 串行跑本轮所有 speaker，并处理「自动接力」（DESIGN §7.5 / §7.6）。
 *
 * 一个子轮（sub-round）= 一次抽人 + 串行跑完这些人。
 * 子轮之间会被 maxAutoTurns / max_agent_chain / poolBudget 三道闸卡住。
 */
export async function runRound(ctx: RoundContext): Promise<TurnResult[]> {
  const { chat } = ctx;
  // ★ v1.11.0（R3a C13）：Dekker 先注册后校验（零 await）
  const roundCtrl = new AbortController();
  addToChatSet(roundControllers, chat.id, roundCtrl);
  if (isChatBraked(chat.id, ctx.brakeEpoch) || isSessionDeleting(ctx.sessionId)) {
    const reason = isSessionDeleting(ctx.sessionId) ? 'chat_gone' : 'safe_mode';
    removeFromChatSet(roundControllers, chat.id, roundCtrl);
    emit({ t: 'turn_end', chatId: chat.id, reason });
    releaseRound(chat.id, ctx.regToken);
    return [];
  }
  ctx.roundSignal = roundCtrl.signal;

  try {
  if (!ctx.tierSnapshot) {
    ctx.tierSnapshot = new Map(ctx.members.map((m) => [m.id, resolveModel(m, ctx.rules)] as const));
  }
  if (!ctx.tierLatch) ctx.tierLatch = new Set();
  const results: TurnResult[] = [];
  const spokenTextsInRound = new Map<string, string[]>();
  const maxSubRounds = chat.kind === 'group' ? computeMaxSubRounds(ctx.rules) : 1;
  let speakers = ctx.speakers;
  let subRound = 0;

  while (speakers.length > 0 && subRound < HARD_MAX_SUBROUNDS) {
    // ★ v0.20：每个子轮开始续租一次（事件边界，§5.5）
    touchRound(chat.id, ctx.regToken);
    if (orchestratorShuttingDown) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'shutting_down' });
      break;
    }
    if (isSessionDeleting(ctx.sessionId)) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'chat_gone' });
      break;
    }
    if (roundCtrl.signal.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
      if (subRound > 0) {
        void noteSystem(chat.id, ctx.sessionId, ctx.roundToken, '🛑 刹车已启用，接龙到此为止。');
      }
      break;
    }

    subRound++;
    ctx.state.autoTurns = subRound;
    const discussionProgress: DiscussionProgress | undefined =
      chat.kind === 'group' && maxSubRounds > 1 ? { current: subRound, max: maxSubRounds } : undefined;
    const runResult = await runSubRound(ctx, speakers, subRound, spokenTextsInRound, discussionProgress);
    results.push(...runResult.results);

    if (orchestratorShuttingDown) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'shutting_down' });
      break;
    }
    if (isSessionDeleting(ctx.sessionId)) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'chat_gone' });
      break;
    }
    if (roundCtrl.signal.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
      break;
    }
    if (runResult.stopReason === 'no_new_info') {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'no_new_info' });
      break;
    }

    // ★ 全员 pass 且 min_speakers >= 1 → 强制一个人开口（DESIGN §7.2 c）
    if (runResult.results.length > 0 && runResult.results.every((r) => r.pass) && ctx.rules.min_speakers >= 1) {
      const forced = pickForcedSpeaker(
        speakers.map((id) => getAgent(id)).filter((a): a is Agent => !!a),
        (a) => localRelevance(a, lastN(chat.id, 3, { excludePass: true }).map((m) => m.body.text)),
      );
      if (forced) {
        const forcedResult = await runForcedSpeaker(ctx, forced.id, discussionProgress);
        if (forcedResult) {
          results.push(forcedResult);
          if (forcedResult.delivered && !forcedResult.pass && forcedResult.text?.trim()) {
            const list = spokenTextsInRound.get(forced.id) ?? [];
            list.push(forcedResult.text);
            spokenTextsInRound.set(forced.id, list);
          }
        }
      }
    }

    if (orchestratorShuttingDown) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'shutting_down' });
      break;
    }
    if (roundCtrl.signal.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
      break;
    }

    // ★ 自动接力判定：agent 之间 @ 了彼此也算一次「链」
    const agentMentionedAnother = runResult.agentMentionedAnother;
    if (agentMentionedAnother) ctx.state.chain += 1;

    const verdict = shouldContinueRound({
      rules: ctx.rules,
      state: ctx.state,
      agentMentionedAnother,
      allPass: runResult.results.length > 0 && runResult.results.every((r) => r.pass),
    });
    if (!verdict.go) {
      emit({ t: 'turn_end', chatId: chat.id, reason: verdict.reason });
      break;
    }

    // 抽下一子轮的人（自动接力：这里永远应用冷却）
    ctx.state.poolRounds += 1;
    /**
     * ★★ 2026-11-26：同样把 `before = ctx.state.startedAt` 传下去 ——
     *   本轮自己说的话不算冷却证据，否则「允许重入」一旦打开，
     *   刚说完的人立刻进自己的冷却，`max_speaks_per_agent` 配多大都白搭。
     */
    const coolingIds =
      chat.kind === 'group' && coolingApplies(ctx.rules, true)
        ? ctx.members
            .filter((a) => cooling(a.id, lastN(chat.id, 60, { excludePass: false }), ctx.rules, Date.now(), ctx.state.startedAt))
            .map((a) => a.id)
        : [];
    // ★ v1.17.3（#6）：自动接力每次再按当时 DB 取（此时能读到同轮刚才交付的消息）
    const lastSpeakerId = lastDeliveredSpeakerId(chat.id);
    const next = pickSpeakers({
      text: ctx.triggerText,
      members: ctx.members,
      window: lastN(chat.id, ctx.rules.pool_window, { excludePass: true }),
      rules: ctx.rules,
      roundSeed: (ctx.rules.round_seed || Date.now() % 100000) + subRound * 7919,
      spokenThisRound: ctx.state.spoken,
      /**
       * ★★ 2026-11-26：这两个 Map 是「每人还能说几句」的真正依据。
       *   只传 `spokenThisRound`（抽中即记的名单）的话，cap 会退化成「一人只能一次」，
       *   新旋钮等于没做。
       */
      deliveredThisRound: ctx.state.delivered,
      attemptedThisRound: ctx.state.attempted,
      cooling: coolingIds,
      lastSpeakerId,
    });
    speakers = next.speakers;
    if (speakers.length === 0) {
      emit({ t: 'turn_end', chatId: chat.id, reason: `接力池空（${next.reason}）` });
      break;
    }
    emit({ t: 'turn_continue', chatId: chat.id, round: subRound + 1, speakers, chain: ctx.state.chain });
    for (const id of speakers) noteSpoke(ctx.state, id);
  }

  if (subRound >= HARD_MAX_SUBROUNDS) {
    emit({ t: 'turn_end', chatId: chat.id, reason: `子轮达到硬上限 ${HARD_MAX_SUBROUNDS}` });
  }
  return results;
  } finally {
    removeFromChatSet(roundControllers, chat.id, roundCtrl);
    setQueue(chat.id, []);
    releaseRound(chat.id, ctx.regToken);
  }
}

/**
 * 占位消息建好后补一条 `message` 事件。
 *
 * ★ 2026-12-01 修（六月报的「正在思考…要 F5 才出现」）：
 *   以前四条建 queued 占位的路径都只 `emit({t:'message_status'})`。
 *   前端 `message_status` 只对**已经在 messages 里**的 id 改状态 —— 它没收到
 *   `message`，列表里压根没有这条 id，于是什么都不画；F5 后 `loadMessages`
 *   从库里拉到才显示。顺序必须是先 `message` 后 `status`，前端按 id upsert。
 */
function emitQueuedMessage(chatId: string, msgId: string): void {
  const m = getMessage(msgId);
  if (m) emit({ t: 'message', chatId, msg: toMessageDtoForWire(m)! });
}

/** 跑一个子轮：给每个 speaker 挂 queued 占位，然后串行跑 */
async function runSubRound(
  ctx: RoundContext,
  speakerIds: string[],
  subRound: number,
  spokenTextsInRound: Map<string, string[]>,
  discussionProgress?: DiscussionProgress,
): Promise<{ results: TurnResult[]; agentMentionedAnother: boolean; stopReason?: 'no_new_info' | 'timeout' }> {
  const { chat } = ctx;
  const results: TurnResult[] = [];
  let agentMentionedAnother = false;
  const queueItems: { msgId: string; agentId: string; state: string }[] = [];

  await runBeforeAdmitHook('dequeue', chat.id);
  if (ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch) || isSessionDeleting(ctx.sessionId)) {
    return { results, agentMentionedAnother };
  }

  // 先给所有 speaker 各挂一条 queued 占位（排队即显示）
  const placeholders: { agent: Agent; msgId: string }[] = [];
  for (const agentId of speakerIds) {
    if (ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch) || isSessionDeleting(ctx.sessionId)) break;
    const agent = getAgent(agentId);
    if (!agent) continue;
    const msgId = ulid();
    try {
      await enqueue(chat.id, async () => {
        appendMessage({
          chatId: chat.id,
          sessionId: ctx.sessionId,
          senderKind: 'agent',
          senderId: agentId,
          kind: 'text',
          status: 'queued',
          roundToken: ctx.roundToken,
          /**
           * ★★ 2026-11-26 修的必炸 bug：**必须传 attemptIdx**。
           *
           *   `messages` 表有 `UNIQUE(chat_id, round_token, sender_id, attempt_idx)`（实测确认），
           *   而 `appendMessage` 不传时默认 `attemptIdx = 0`。
           *   于是「同一轮里同一个人被抽中第二次」（`max_speaks_per_agent >= 2`
           *   或者失败重抽）会 100% 撞唯一键，然后被下面那个
           *   `if (!isUniqueViolation(e)) throw e; continue;` **静默吞掉** ——
           *   消息不出现，界面上什么都不显示，只有日志里一行。
           *
           *   以前不炸是因为 `spoken` 是硬过滤，一人一轮最多被抽中一次。
           *   `max_speaks_per_agent` 一开就必炸，所以这条得先修。
           */
          attemptIdx: nextAttemptIdx(chat.id, ctx.roundToken, agentId),
          body: { text: '' },
          id: msgId,
        });
      });
    } catch (e) {
      // ★★ v0.21.12：会话 / agent 没了 → 这一轮不用再跑了，直接收束（不重试、不刷错误条）
      if (isChatGone(e)) {
        warnChatGone(e, { where: 'runSubRound:占位', chatId: chat.id, agentId });
        continue;
      }
      if (!isUniqueViolation(e)) throw e;
      continue;
    }
    placeholders.push({ agent, msgId });
    queueItems.push({ msgId, agentId, state: 'queued' });
    emitQueuedMessage(chat.id, msgId);
    emit({ t: 'message_status', chatId: chat.id, msgId, status: 'queued' });
  }

  setQueue(chat.id, queueItems);

  /**
   * 提前收束（正常刹车）时必须把「还没轮到的人」处理掉。
   * 否则那些 queued 占位会永远停在 queued —— 前端一直转圈，库里也是脏状态。
   * （这是实现时踩到的真 bug：刹车触发后第三个占位卡死在 queued）
   *
   * ★★ v1.8.1（F7）：幂等 —— 已经 done/aborted/error/interrupted 的一律不动，
   *   避免把用户看过的正文改掉；占位写 `body.placeholder:true`，F2 的
   *   `visibleMessages` 按它把「（本轮提前收束：…）」这种假发言从 L1/摘要排掉。
   */
  const skipRemaining = (fromIndex: number, reason: string): void => {
    for (let i = fromIndex; i < placeholders.length; i++) {
      const p = placeholders[i]!;
      const cur = getMessage(p.msgId);
      if (!cur || (cur.status !== 'queued' && cur.status !== 'streaming')) continue;
      try {
        updateMessageStatus(p.msgId, 'aborted');
        updateMessageBody(p.msgId, { text: `（本轮提前收束：${reason}）`, placeholder: true }, cur.usage);
        emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(getMessage(p.msgId))! });
        emit({ t: 'message_status', chatId: chat.id, msgId: p.msgId, status: 'aborted', reason });
        emit({ t: 'presence', agentId: p.agent.id, state: 'idle' });
      } catch {
        /* 清理失败不该把整个 turn 拖垮 */
      }
    }
    setQueue(chat.id, []);
  };

  /**
   * 异常路径的收尾（F7）：只置 `aborted`，**不写**「提前收束」正文。
   *
   * 正文已有半截的（用户点了停止 / 模型吐了一半）保留原文，只改状态；
   * 空正文的占位打 `placeholder:true`，F2 会把它从 L1 / 摘要 / 反思里排掉。
   */
  const abortPending = (fromIndex: number): void => {
    for (let i = fromIndex; i < placeholders.length; i++) {
      const p = placeholders[i]!;
      const cur = getMessage(p.msgId);
      if (!cur || (cur.status !== 'queued' && cur.status !== 'streaming')) continue;
      try {
        updateMessageStatus(p.msgId, 'aborted');
        if (!String(cur.body.text ?? '').trim()) {
          updateMessageBody(p.msgId, { text: '', placeholder: true }, cur.usage);
        }
        const m = getMessage(p.msgId);
        if (m) emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(m)! });
        emit({ t: 'message_status', chatId: chat.id, msgId: p.msgId, status: 'aborted', reason: 'aborted' });
        emit({ t: 'presence', agentId: p.agent.id, state: 'idle' });
      } catch {
        /* 同上 */
      }
    }
    setQueue(chat.id, []);
  };

  let idx = 0;
  try {
  for (idx = 0; idx < placeholders.length; idx++) {
    if (orchestratorShuttingDown || ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      abortPending(idx);
      break;
    }
    const { agent, msgId } = placeholders[idx]!;
    /**
     * ★ v1.8.1（F7）：队列只报「还没轮到的」，别把已经说完的人标回 `queued`
     *   （旧写法每次重建整张表，已完成者也会被写回 queued，前端会闪回「排队中」）。
     */
    const pendingQueue: { msgId: string; agentId: string; state: string }[] = [];
    for (let i = idx; i < placeholders.length; i++) {
      const q = placeholders[i]!;
      pendingQueue.push({ msgId: q.msgId, agentId: q.agent.id, state: i === idx ? 'streaming' : 'queued' });
    }
    setQueue(chat.id, pendingQueue);

    // gate（廉价门控，DESIGN §7.2 a）：只有 enable + can_pass 才走
    const rules = ctx.rules;
    /** ★ v0.19：门控这次调用实际用的模型（门控 pass 不产正文，但账本要记对） */
    const gateChoice = ctx.tierSnapshot?.get(agent.id) ?? resolveModel(agent, ctx.rules);
    const gateModel = gateChoice.modelId ?? agent.model_id ?? '';
    let gated = false;
    if (rules.agent_can_pass && rules.gate_mode !== 'off') {
      const verdict = await runGate(agent, ctx, rules.gate_mode);
      if (verdict.aborted || ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
        abortPending(idx);
        break;
      }
      if (verdict.tokens_in || verdict.tokens_out) {
        const { recordCost } = await import('./cost.js');
        recordCost({
          kind: 'chat',
          chatId: chat.id,
          sessionId: ctx.sessionId,
          providerId: verdict.providerId ?? agent.provider_id,
          modelId: verdict.modelId ?? gateModel,
          tokensIn: verdict.tokens_in,
          tokensOut: verdict.tokens_out,
          detail: verdict.speak ? `gate:放行${verdict.utility ? `:${verdict.utility}` : ''}` : verdict.utility ? `gate:${verdict.utility}` : 'gate',
          triggerSource: ctx.triggerSource ?? 'user',
        });
      }
      if (!verdict.speak) {
        // 不展开 3S，直接给他一条 pass
        changeMessageKind(msgId, 'pass');
        updateMessageBody(msgId, { text: `[pass] ${verdict.reason}` }, {
          model: gateModel,
          tokens_in: verdict.tokens_in,
          tokens_out: verdict.tokens_out,
          latency_ms: verdict.latency_ms,
          kind: 'gate',
        });
        await enqueue(chat.id, async () => {
          updateMessageStatus(msgId, 'done');
        });
        const m = getMessage(msgId);
        if (m) emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(m)! });
        emit({ t: 'message_status', chatId: chat.id, msgId, status: 'done' });
        gated = true;
        results.push({ ok: true, status: 'done', text: '', usage: null, pass: true });
        emit({ t: 'presence', agentId: agent.id, state: 'idle' });
      }
    }
    if (gated) continue;

    await runBeforeAdmitHook('runTurn', chat.id);
    if (ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      abortPending(idx);
      break;
    }

    const result = await runTurn({
      chat,
      agent,
      sessionId: ctx.sessionId,
      roundToken: ctx.roundToken,
      triggerText: ctx.triggerText,
      triggerMessageId: ctx.triggerMessageId,
      discussionProgress,
      msgId,
      brakeEpoch: ctx.brakeEpoch,
      signal: ctx.roundSignal,
      model: ctx.tierSnapshot?.get(agent.id),
      latched: ctx.tierLatch,
      triggerSource: ctx.triggerSource ?? 'user',
    });
    results.push(result);

    if (result.delivered) {
      noteDelivered(ctx.state, agent.id);
    }

    if (result.text && matchMentions(ownProse(result.text), ctx.members.filter(isSpeakingAgent), agent.id).length > 0) agentMentionedAnother = true;

    // ★ v1.11.0（R3a C13）：刹车激活或代际过期 → 立刻收尾未开始占位、跳过后台 reflect/summarizeSession
    if (ctx.roundSignal?.aborted || isChatBraked(chat.id, ctx.brakeEpoch)) {
      abortPending(idx + 1);
      break;
    }

    // ★ 反思计数（P2a）：token 用于双触发，importance 先验按来源给
    const { tickReflection, shouldReflect, reflect } = await import('./reflect.js');
    tickReflection(chat.id, { tokens: (result.usage?.tokens_in ?? 0) + (result.usage?.tokens_out ?? 0), importance: result.pass ? 0 : 4 });
    const ref = shouldReflect(chat.id);
    if (ref.yes && !isChatBraked(chat.id, ctx.brakeEpoch)) {
      // 异步跑，不阻塞本轮（DESIGN §8.3：反思是后台异步）
      void reflect(chat.id, { source: 'auto', agentId: agent.id })
        .then((r) => {
          if (r.ok) emit({ t: 'memory_op', agentId: agent.id, op: 'reflect', layer: 'L2', brief: `反思写入 ${r.written} 条（${ref.reason}）` });
        })
        .catch(() => undefined);
    }

    // ★ 摘要触发（P2a）：轮数/token 达标就后台压一次
    const { shouldSummarize, summarizeSession } = await import('./summarize.js');
    if (shouldSummarize(ctx.sessionId) && !isChatBraked(chat.id, ctx.brakeEpoch)) {
      void summarizeSession(ctx.sessionId, { agentId: agent.id }).catch(() => undefined);
    }

    // 刹车 1（no_new_info）：仅在自动接力子轮（subRound >= 2）检查本轮内同人长段复读；
    // 首子轮（subRound === 1）绝不跨轮误杀或连坐后续成员，只记录已交付正文。
    if (result.delivered && !result.pass && result.text?.trim()) {
      const prevTexts = spokenTextsInRound.get(agent.id) ?? [];
      if (subRound >= 2 && prevTexts.some((prev) => isNoNewInfoRepeat(prev, result.text!))) {
        skipRemaining(idx + 1, 'no_new_info');
        return { results, agentMentionedAnother, stopReason: 'no_new_info' };
      }
      prevTexts.push(result.text);
      spokenTextsInRound.set(agent.id, prevTexts);
    }
    if (result.status === 'error' && result.error?.code === 'TIMEOUT') {
      skipRemaining(idx + 1, 'timeout');
      return { results, agentMentionedAnother, stopReason: 'timeout' };
    }
  }
    return { results, agentMentionedAnother };
  } finally {
    /**
     * ★ v1.8.1（F7）：无论正常结束、刹车 return 还是异常上抛，都先把
     *   还没定稿的占位收掉、队列清空 —— 进程没被杀的路径不会有僵尸 queued。
     *   （进程被杀的场景由启动时的 `reconcileStale()` 兜底。）
     */
    abortPending(0);
    setQueue(chat.id, []);
  }
}

/** min_speakers 兜底：强行让一个人开口（prompt 里明确要求必须回应，且这条路不判 pass） */
export async function runForcedSpeaker(
  ctx: RoundContext,
  agentId: string,
  discussionProgress?: DiscussionProgress,
): Promise<TurnResult | null> {
  await runBeforeAdmitHook('forcedSpeaker', ctx.chat.id);
  if (ctx.roundSignal?.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) return null;
  const agent = getAgent(agentId);
  if (!agent) return null;
  const msgId = ulid();
  // ★ attempt_idx 必须避开「本轮这个人已经 pass 过」的那条（否则撞幂等键）
  const attemptIdx = nextAttemptIdx(ctx.chat.id, ctx.roundToken, agentId);
  try {
    await enqueue(ctx.chat.id, async () => {
      appendMessage({
        chatId: ctx.chat.id,
        sessionId: ctx.sessionId,
        senderKind: 'agent',
        senderId: agentId,
        kind: 'text',
        status: 'queued',
        roundToken: ctx.roundToken,
        attemptIdx,
        body: { text: '' },
        id: msgId,
      });
    });
  } catch (e) {
    // ★★ v0.21.12：强开口这条也一样 —— 会话/agent 没了就收束，别把整轮炸掉
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'runForcedSpeaker', chatId: ctx.chat.id, agentId });
      return null;
    }
    throw e;
  }
  if (ctx.roundSignal?.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
    try {
      updateMessageStatus(msgId, 'aborted');
      updateMessageBody(msgId, { text: '', placeholder: true }, null);
    } catch {
      /* ignore */
    }
    return null;
  }
  emitQueuedMessage(ctx.chat.id, msgId);
  emit({ t: 'message_status', chatId: ctx.chat.id, msgId, status: 'queued' });
  const forcedResult = await runTurn({
    chat: ctx.chat,
    agent,
    sessionId: ctx.sessionId,
    roundToken: ctx.roundToken,
    triggerText: ctx.triggerText,
    triggerMessageId: ctx.triggerMessageId,
    forcedNotice: '【本轮其他人都选择了不发言，你必须回应这条消息，不要说 [pass]】',
    discussionProgress,
    msgId,
    brakeEpoch: ctx.brakeEpoch,
    signal: ctx.roundSignal,
    attemptIdx,
    disablePass: true,
    model: ctx.tierSnapshot?.get(agent.id),
    latched: ctx.tierLatch,
    triggerSource: ctx.triggerSource ?? 'user',
  });
  noteSpoke(ctx.state, agent.id);
  if (forcedResult.delivered) noteDelivered(ctx.state, agent.id);
  return forcedResult;
}

/** 廉价门控的超时：8-token 判定不该拖住整轮。超时按「放行」处理，不静默吞掉发言机会。 */
const GATE_TIMEOUT_MS = 10_000;

/** 廉价门控：只喂 persona 摘要 + 最近 3 条，max_tokens=8（DESIGN §7.2 a） */
export async function runGate(
  agent: Agent,
  ctx: RoundContext,
  mode: 'off' | 'local' | 'llm',
): Promise<{
  speak: boolean;
  reason: string;
  aborted?: boolean;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  utility?: string;
  providerId?: string;
  modelId?: string;
}> {
  const t0 = Date.now();
  await runBeforeAdmitHook('runGate', ctx.chat.id);
  if (ctx.roundSignal?.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
    return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: 0, tokens_out: 0, latency_ms: Date.now() - t0 };
  }
  if (mode === 'local') {
    const recent = lastN(ctx.chat.id, 3, { excludePass: true }).map((m) => m.body.text);
    const score = localRelevance(agent, recent);
    return { speak: score >= 0.15, reason: `local relevance ${score.toFixed(2)}`, tokens_in: 0, tokens_out: 0, latency_ms: Date.now() - t0 };
  }
  // llm 档
  const gateChoice = ctx.tierSnapshot?.get(agent.id) ?? resolveModel(agent, ctx.rules);
  const gateModel = gateChoice.modelId;
  if (!agent.provider_id || !gateModel) return { speak: true, reason: 'no provider', tokens_in: 0, tokens_out: 0, latency_ms: 0 };
  const recent = lastN(ctx.chat.id, 3, { excludePass: true })
    .map((m) => `${gateSpeaker(m, agent.id)}：${m.body.text.slice(0, 120)}`)
    .join('\n');
  const prompt = [
    `你是「${agent.name}」。人设摘要：${agent.persona.slice(0, 200)}`,
    '下面是群里最近三句：',
    recent,
    '',
    '这一轮轮到你发言了。你要不要说话？只输出 JSON：{"speak":true/false,"reason":"不超过10字"}',
  ].join('\n');

  let cfg;
  let model = gateModel;
  let providerId = agent.provider_id;
  let utilityNote: string | undefined;
  let usedUtility = false;
  const pick = pickUtility('gate', Math.ceil(prompt.length / 3));
  if (pick && 'picked' in pick) {
    try {
      cfg = providerConfig(pick.picked.providerId);
      model = pick.picked.modelId;
      providerId = pick.picked.providerId;
      usedUtility = true;
    } catch {
      utilityNote = 'utility_unavailable';
    }
  } else if (pick) {
    utilityNote = pick.skip;
  }
  if (!cfg) {
    try {
      cfg = providerConfig(agent.provider_id);
    } catch {
      return { speak: true, reason: 'locked', tokens_in: 0, tokens_out: 0, latency_ms: 0, utility: utilityNote };
    }
  }

  const gateBgBudget = checkBackgroundBudget(providerId, 'gate');
  if (!gateBgBudget.allowed) {
    return {
      speak: false,
      reason: 'daily_budget_exceeded',
      tokens_in: 0,
      tokens_out: 0,
      latency_ms: Date.now() - t0,
      utility: utilityNote,
      providerId,
      modelId: model,
    };
  }

  // ★ v1.11.0（R3a C13）：Dekker 先注册进 activeGates 再同步检查 isChatBraked（零 await）
  const gateCtrl = new AbortController();
  let gateAbortCause: 'brake' | 'timeout' | null = null;
  const gateEntry = {
    controller: gateCtrl,
    onBrake: () => {
      if (gateAbortCause === null) gateAbortCause = 'brake';
    },
  };
  addToChatSet(activeGates, ctx.chat.id, gateEntry);
  if (isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
    removeFromChatSet(activeGates, ctx.chat.id, gateEntry);
    return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: 0, tokens_out: 0, latency_ms: Date.now() - t0 };
  }
  const onRoundAbort = () => {
    if (gateAbortCause === null) gateAbortCause = 'brake';
    if (!gateCtrl.signal.aborted) gateCtrl.abort();
  };
  ctx.roundSignal?.addEventListener('abort', onRoundAbort, { once: true });
  if (ctx.roundSignal?.aborted) {
    onRoundAbort();
    ctx.roundSignal.removeEventListener('abort', onRoundAbort);
    removeFromChatSet(activeGates, ctx.chat.id, gateEntry);
    return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: 0, tokens_out: 0, latency_ms: Date.now() - t0 };
  }

  const callOnce = async (m: string, c: typeof cfg): Promise<{ raw: string; tin: number; tout: number }> => {
    const adapter = adapterFor(c.kind);
    const attemptCtrl = new AbortController();
    const onGateAbort = () => attemptCtrl.abort();
    gateCtrl.signal.addEventListener('abort', onGateAbort, { once: true });
    if (gateCtrl.signal.aborted) attemptCtrl.abort();
    const timer = setTimeout(() => {
      if (gateAbortCause === null) gateAbortCause = 'timeout';
      attemptCtrl.abort();
    }, GATE_TIMEOUT_MS);
    timer.unref();
    let raw = '';
    let tin = 0;
    let tout = 0;
    try {
      for await (const ch of adapter.stream(
        {
          model: m,
          messages: [{ role: 'user', content: prompt }],
          params: { max_tokens: 24, ...(sendBackgroundTemperature() ? { temperature: 0 } : {}) },
          signal: attemptCtrl.signal,
        },
        c,
      )) {
        if (ch.delta) raw += ch.delta;
        if (ch.usage) {
          tin = ch.usage.tokens_in ?? 0;
          tout = ch.usage.tokens_out ?? 0;
        }
      }
      return { raw, tin, tout };
    } finally {
      clearTimeout(timer);
      gateCtrl.signal.removeEventListener('abort', onGateAbort);
    }
  };

  let raw = '';
  let tin = 0;
  let tout = 0;
  try {
    try {
      const r = await callOnce(model, cfg);
      raw = r.raw;
      tin = r.tin;
      tout = r.tout;
    } catch (e) {
      // ★ v1.11.0（R3a C13）：刹车/旧代中止绝不调 markUtilityFailure、绝不回退房间档、绝不 fail-open 放行
      if (gateAbortCause === 'brake' || gateCtrl.signal.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
        return {
          speak: false,
          aborted: true,
          reason: 'safe_mode_aborted',
          tokens_in: tin,
          tokens_out: tout,
          latency_ms: Date.now() - t0,
          utility: utilityNote,
          providerId,
          modelId: model,
        };
      }
      const err = e as { code?: string; retryable?: boolean };
      const code = err.code;
      if (usedUtility && err.retryable !== false) {
        markUtilityFailure(pick && 'picked' in pick ? pick.picked.providerId : agent.provider_id, model, code);
        utilityNote = 'utility_error';
        if (gateAbortCause === 'brake' || gateCtrl.signal.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
          return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: tin, tokens_out: tout, latency_ms: Date.now() - t0, utility: utilityNote, providerId, modelId: model };
        }
        try {
          const roomCfg = providerConfig(agent.provider_id);
          providerId = agent.provider_id;
          const r2 = await callOnce(gateModel, roomCfg);
          raw = r2.raw;
          tin = r2.tin;
          tout = r2.tout;
        } catch {
          if (gateAbortCause === 'brake' || gateCtrl.signal.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
            return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: tin, tokens_out: tout, latency_ms: Date.now() - t0, utility: utilityNote, providerId, modelId: gateModel };
          }
          return {
            speak: true,
            reason: 'gate 失败 → 放行',
            tokens_in: tin,
            tokens_out: tout,
            latency_ms: Date.now() - t0,
            utility: 'gate_fail_open',
            providerId,
            modelId: gateModel,
          };
        }
      } else {
        return {
          speak: true,
          reason: (code === 'ABORTED' ? `gate 超时 ${GATE_TIMEOUT_MS / 1000}s → 放行` : 'gate 失败 → 放行') + (utilityNote ? `（${utilityNote}）` : ''),
          tokens_in: tin,
          tokens_out: tout,
          latency_ms: Date.now() - t0,
          utility: utilityNote,
          providerId,
          modelId: model,
        };
      }
    }
    if (gateAbortCause === 'brake' || gateCtrl.signal.aborted || isChatBraked(ctx.chat.id, ctx.brakeEpoch)) {
      return { speak: false, aborted: true, reason: 'safe_mode_aborted', tokens_in: tin, tokens_out: tout, latency_ms: Date.now() - t0, utility: utilityNote, providerId, modelId: model };
    }
  } finally {
    ctx.roundSignal?.removeEventListener('abort', onRoundAbort);
    removeFromChatSet(activeGates, ctx.chat.id, gateEntry);
  }
  const m = raw.match(/\{[\s\S]*\}/);
  let speak = true;
  let reason = raw.slice(0, 20);
  if (m) {
    try {
      const j = JSON.parse(m[0]) as { speak?: boolean; reason?: string };
      speak = j.speak !== false;
      reason = j.reason ?? '';
    } catch {
      /* 解析失败按放行 */
    }
  }
  return { speak, reason, tokens_in: tin, tokens_out: tout, latency_ms: Date.now() - t0, utility: utilityNote, providerId, modelId: model };
}

/** 给会话里插一条系统提示（预算闸降级这类「你得知道」的事） */
export async function noteSystem(chatId: string, sessionId: string, roundToken: string, text: string): Promise<void> {
  try {
    const msg = await enqueue(chatId, async () =>
      appendMessage({
        chatId,
        sessionId,
        senderKind: 'system',
        senderId: null,
        kind: 'system_note',
        status: 'done',
        roundToken: null,
        body: { text, replyTo: roundToken },
      }),
    );
    if (msg) emit({ t: 'message', chatId, msg: toMessageDtoForWire(msg)! });
  } catch {
    /* 系统提示写不进去也不能影响主流程 */
  }
}

/** 从 session.stats_json 里取累计花费（预算闸用） */
function sessionSpend(statsJson: string | null): Usage | null {
  if (!statsJson) return null;
  try {
    const s = JSON.parse(statsJson) as { tokens_in?: number; tokens_out?: number; cost?: number };
    return { tokens_in: s.tokens_in ?? 0, tokens_out: s.tokens_out ?? 0, cost: s.cost ?? 0 };
  } catch {
    return null;
  }
}

function isUniqueViolation(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? '');
  return /UNIQUE constraint failed/i.test(msg);
}

/**
 * ★★ v0.21.12：`appendMessage` 抛的「会话 / agent 已不存在」。
 *
 *   ★ 按**类型**判，不按错误信息字符串判（`ChatGoneError` 就是为这个存在的）：
 *     拿字符串匹配的话，把数据库锁超时、磁盘满这些真故障一起吞掉只是时间问题。
 */
function isChatGone(e: unknown): e is ChatGoneError {
  return e instanceof ChatGoneError;
}

/**
 * 会话/agent 已删时打的那一行日志。
 *
 * ★ **故意只打一行、不进聊天错误条、不重试**：
 *   这不是故障，是「用户把会话删了，还有一轮在路上」的正常收尾。
 *   刷成错误条会让用户以为删会话出了 bug（这正是四月那批孤儿消息给人的错觉）。
 * ★ 带 `chatId` / `agentId` / `where` 是为了**抓现行**：以后再有写入方漏网，
 *   这行日志能直接点名是哪条路（§7.3 B 的探针就是它）。
 */
function warnChatGone(e: ChatGoneError, ctx: { where: string; chatId: string; agentId?: string }): void {
  // eslint-disable-next-line no-console
  console.warn(
    `[orchestrator] ${ctx.where}: ${e.code} — ${e.message}` +
      (ctx.agentId ? `（agent=${ctx.agentId}）` : '') +
      ' → 结束该轮，不重试',
  );
}

export function findExisting(chatId: string, roundToken: string, agentId: string): Message | null {
  return findByIdem(chatId, roundToken, agentId, 0);
}

/** 当前队列快照（debug 面板用，DESIGN §7.7 可观测性） */
const queueSnapshot = new Map<string, { msgId: string; agentId: string; state: string }[]>();

export function activeQueue(chatId: string): { msgId: string; agentId: string; state: string }[] {
  return queueSnapshot.get(chatId) ?? [];
}

function setQueue(chatId: string, items: { msgId: string; agentId: string; state: string }[]): void {
  queueSnapshot.set(chatId, items);
  emit({ t: 'queue', chatId, items });
}

/**
 * ★★ v0.13.4：重试的边界（千问第八轮第 1 条要我定下来的三件事）。
 *
 * | 问题 | 答案 | 为什么 |
 * |---|---|---|
 * | 算不算 chain | **不算** | 重试只重跑「这一个 agent 的这一轮」，不触发 `turn_continue` 接力。算进 chain 会让一次故障吃掉接龙名额，别的 agent 就接不上了 |
 * | 算不算 speaker | **不算** | 不更新 `last_spoke_at`、不写 cooling、不占 `max_speakers`。它没说话，凭什么占坑 |
 * | 上限几次 | **同一 round_token 每人 3 次（首次 + 2 次重试）** | 无上限的重试是另一种静默：模型一直空，用户一直点，账一直烧。到顶就把话说明白 |
 */
export const MAX_ATTEMPTS_PER_ROUND = 3;

/**
 * 重试一条消息：同一 round_token，attempt_idx+1。
 *
 * ★ v0.13.4：**只有「该重试」的才让重试**。
 *   v0.13.3 之前任何 agent 消息都能重试 —— 点一条正常回复的重试会
 *   在库里多一条同轮消息、多发一遍（用户看到双份）。现在只放行两种：
 *     · status='error'（生成失败）
 *     · turn_outcome='empty_completion'（模型空返回 / 工具全失败，属于故障）
 */
export async function retryMessage(
  msgId: string,
): Promise<{ ok: boolean; newMsgId?: string; error?: string; code?: string; reason?: 'not_found' | 'not_retryable' | 'attempt_limit' | 'chat_gone' | 'safe_mode' | 'session_archived' }> {
  const msg = getMessage(msgId);
  if (!msg) return { ok: false, reason: 'not_found', error: '消息不存在' };
  if (msg.sender_kind !== 'agent' || !msg.sender_id) return { ok: false, reason: 'not_retryable', error: '只能重试 agent 消息' };
  const chat = getChat(msg.chat_id);
  const agent = getAgent(msg.sender_id);
  if (!chat || !agent) return { ok: false, reason: 'not_found', error: 'chat/agent 不存在' };
  const sess = getSession(msg.session_id);
  if (!sess) return { ok: false, reason: 'not_found', error: '会话段不存在' };
  if (sess.status !== 'active') {
    return { ok: false, reason: 'session_archived', code: 'SESSION_ARCHIVED', error: '这段会话已归档，请取消归档后再试' };
  }

  // ★ v1.11.0（R3a C13）：在建占位或入队前同步校验刹车并捕获唯一 BrakeEpoch
  if (safeModeActive(chatRules(chat))) {
    return { ok: false, reason: 'safe_mode', code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' };
  }
  const brakeEpoch = currentBrakeEpoch(chat.id);

  const retryable = msg.status === 'error' || msg.body.turn_outcome === 'empty_completion';
  if (!retryable) {
    return { ok: false, reason: 'not_retryable', error: '这条回复正常，不需要重试' };
  }
  const attemptIdx = nextAttemptIdx(msg.chat_id, msg.round_token ?? '', msg.sender_id);
  if (attemptIdx >= MAX_ATTEMPTS_PER_ROUND) {
    return { ok: false, reason: 'attempt_limit', error: `这一轮已经试了 ${MAX_ATTEMPTS_PER_ROUND} 次，别再点了` };
  }
  const newId = ulid();
  try {
    await enqueue(chat.id, async () => {
      appendMessage({
        chatId: chat.id,
        sessionId: msg.session_id,
        senderKind: 'agent',
        senderId: agent.id,
        kind: 'text',
        status: 'queued',
        roundToken: msg.round_token,
        attemptIdx,
        body: { text: '' },
        id: newId,
      });
    });
  } catch (e) {
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'retry/continue', chatId: chat.id, agentId: agent.id });
      return { ok: false, reason: 'chat_gone', error: '这个会话或成员已经被删了' };
    }
    throw e;
  }
  if (isChatBraked(chat.id, brakeEpoch)) {
    try {
      updateMessageStatus(newId, 'aborted');
      updateMessageBody(newId, { text: '', placeholder: true }, null);
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'safe_mode', code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' };
  }
  emitQueuedMessage(chat.id, newId);
  emit({ t: 'message_status', chatId: chat.id, msgId: newId, status: 'queued' });

  const trig = findTriggerMessageForReply(chat.id, msg.session_id, msg.seq, msg.round_token);
  void runTurn({
    chat,
    agent,
    sessionId: msg.session_id,
    roundToken: msg.round_token ?? newId,
    triggerText: trig?.body.text ?? '',
    triggerMessageId: trig?.id,
    ...(trig?.sender_kind === 'agent' && trig.sender_id ? { triggerSource: 'external:' + trig.sender_id } : {}),
    msgId: newId,
    brakeEpoch,
    attemptIdx,
  }).catch((e) => console.error('[retry] failed', e));

  return { ok: true, newMsgId: newId };
}

/**
 * ★★ v0.21.5：**手动续写**（不是重跑，也不是自动重试）。
 *
 * 场景：上游把流掐了（`STREAM terminated`），已经吐出来 1280 字，剩下的话没说。
 * 用户点「续写」→ 同一个 agent、同一条 round、新 attempt，把断点附近的原文再贴一遍让它接着写。
 *
 * | 问题 | 答案 | 为什么 |
 * |---|---|---|
 * | 为什么不做成自动 | 断流重跑要**再付一遍输入的钱**，而且流里可能已经跑过工具，盲重跑会二次执行 | 见 `todo\流中断与自动重试.md` |
 * | 为什么不做 prefill | OpenAI 兼容端点大多不支持 assistant 前缀；接出重复段的风险踩过 | 改成「贴尾巴 + 明确要求别重复」 |
 * | 和「重试」什么关系 | 重试是**重来一遍**（新 round 语义上是同一条，靠 attempt_idx 区分）；续写是**接着写** | 两条路都保留：零输出的走重试，说到一半的走续写 |
 * | 能不能续一条正常的回复 | 不能 | 没有断点就没有「接着写」，那是重新生成 |
 */
export async function continueMessage(
  msgId: string,
): Promise<{ ok: boolean; newMsgId?: string; est_tokens?: number; error?: string; code?: string; reason?: 'not_found' | 'not_continuable' | 'attempt_limit' | 'chat_gone' | 'safe_mode' | 'session_archived' }> {
  const msg = getMessage(msgId);
  if (!msg) return { ok: false, reason: 'not_found', error: '消息不存在' };
  if (msg.sender_kind !== 'agent' || !msg.sender_id) return { ok: false, reason: 'not_continuable', error: '只能续写 agent 消息' };
  const chat = getChat(msg.chat_id);
  const agent = getAgent(msg.sender_id);
  if (!chat || !agent) return { ok: false, reason: 'not_found', error: 'chat/agent 不存在' };
  const sess = getSession(msg.session_id);
  if (!sess) return { ok: false, reason: 'not_found', error: '会话段不存在' };
  if (sess.status !== 'active') {
    return { ok: false, reason: 'session_archived', code: 'SESSION_ARCHIVED', error: '这段会话已归档，请取消归档后再试' };
  }

  // ★ v1.11.0（R3a C13）：在建占位、改原消息指针或入队前同步校验刹车并捕获唯一 BrakeEpoch
  if (safeModeActive(chatRules(chat))) {
    return { ok: false, reason: 'safe_mode', code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' };
  }
  const brakeEpoch = currentBrakeEpoch(chat.id);

  const produced = realProducedText(msg.body).trim();
  const continuable = msg.status === 'error' && produced.length > 0;
  if (!continuable) {
    return {
      ok: false,
      reason: 'not_continuable',
      error: produced.length ? '这条回复是正常结束的，没有断点可续' : '这条一个字都没写出来，点「重试」重跑一遍',
    };
  }

  const attemptIdx = nextAttemptIdx(msg.chat_id, msg.round_token ?? '', msg.sender_id);
  if (attemptIdx >= MAX_ATTEMPTS_PER_ROUND) {
    return { ok: false, reason: 'attempt_limit', error: `这一轮已经试了 ${MAX_ATTEMPTS_PER_ROUND} 次，别再点了` };
  }
  const newId = ulid();
  try {
    await enqueue(chat.id, async () => {
      appendMessage({
        chatId: chat.id,
        sessionId: msg.session_id,
        senderKind: 'agent',
        senderId: agent.id,
        kind: 'text',
        status: 'queued',
        roundToken: msg.round_token,
        attemptIdx,
        body: { text: '' },
        id: newId,
      });
    });
  } catch (e) {
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'retry/continue', chatId: chat.id, agentId: agent.id });
      return { ok: false, reason: 'chat_gone', error: '这个会话或成员已经被删了' };
    }
    throw e;
  }
  if (isChatBraked(chat.id, brakeEpoch)) {
    try {
      updateMessageStatus(newId, 'aborted');
      updateMessageBody(newId, { text: '', placeholder: true }, null);
    } catch {
      /* ignore */
    }
    return { ok: false, reason: 'safe_mode', code: 'SAFE_MODE', error: '刹车已启用，请先解除刹车' };
  }
  emitQueuedMessage(chat.id, newId);
  emit({ t: 'message_status', chatId: chat.id, msgId: newId, status: 'queued' });
  try {
    updateMessageBody(msg.id, { ...msg.body, continued_by: newId } as never, msg.usage);
    const fresh = getMessage(msg.id);
    if (fresh) emit({ t: 'message_updated', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
  } catch {
    /* 留指针失败不影响续写本身 */
  }

  const trig = findTriggerMessageForReply(chat.id, msg.session_id, msg.seq, msg.round_token);
  void runTurn({
    chat,
    agent,
    sessionId: msg.session_id,
    roundToken: msg.round_token ?? newId,
    triggerText: trig?.body.text ?? '',
    triggerMessageId: trig?.id,
    ...(trig?.sender_kind === 'agent' && trig.sender_id ? { triggerSource: 'external:' + trig.sender_id } : {}),
    msgId: newId,
    brakeEpoch,
    attemptIdx,
    continueFrom: { text: produced, chars: produced.length },
  }).catch((e) => console.error('[continue] failed', e));

  return { ok: true, newMsgId: newId, est_tokens: estimateContinueTokens({ text: produced, tokensIn: msg.usage?.tokens_in ?? null }) };
}

/**
 * ★ v0.21.5：续写的两个纯函数搬进了 `continuepoint.ts`（turn.ts 也要用 `realProducedText`，
 *   放在这里会形成 orchestrator ↔ turn 的循环依赖）。这里只做转出，别在别处重新写一份。
 */
export { estimateContinueTokens, realProducedText } from './continuepoint.js';

export { USER_ID, currentUserName as USER_NAME, startsWithPass, isSpeakingAgent };
