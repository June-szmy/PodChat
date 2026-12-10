// 轮次编排：落用户消息 → 选人 → 串行跑 turn → 刹车 → 自动接力（DESIGN §3 / §7）
//
// Created by Zhili
// Executive Produced by June
import { emit } from './bus.js';
import { toMessageDtoForWire } from './dto.js';
import { runTurn, startsWithPass, type TurnResult } from './turn.js';
import { BUDGET_DEFAULTS, readToolBudget, worstCaseRounds } from './budgets.js';
import { pickSpeakers, trigramJaccard, localRelevance, matchMentions, isSpeakingAgent, ownProse } from './strategy.js';
import {
  budgetGate,
  cooling,
  coolingApplies,
  newRoundState,
  normalizeRules,
  noteDelivered,
  noteSpoke,
  pickForcedSpeaker,
  shouldContinueRound,
  type RoundState,
} from './brakes.js';
import { enqueue } from './writer.js';
import { safeModePolicy } from './safe.js';
import { gateSpeaker } from './speaker.js';
import { bumpStickerUse, findStickerRefsInText, getSticker, listStickers, readStickerOrder } from './stickers.js';
import { ensureWindow } from './stickerwindow.js';
import { userName } from './user.js';
import { describeAttachments, readVisionConfig } from './vision.js';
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
  SendTargetError,
  getAgent,
  getChat,
  getMessage,
  listAgents,
  listMembers,
  lastN,
  lastAgentMessage,
  nextAttemptIdx,
  updateMessageBody,
  updateMessageStatus,
  updatePickMeta,
} from './repo.js';
import type { Agent, Chat, ChatRules, Message, MessageBody, PickMeta, Session, Usage } from './types.js';
import { ulid } from './ulid.js';
import { registerRound, touchRound, unregisterRound } from './roundreg.js';
import { sendBackgroundTemperature } from './limits.js';
import { estimateContinueTokens, realProducedText } from './continuepoint.js';
import { providerConfig } from '../providers/index.js';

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
  const msgKind = sticker ? ('sticker' as const) : ('text' as const);
  const msgText = sticker ? sticker.label : input.text;
  const msgAtts = sticker
    ? [{ blob: sticker.thumb || sticker.blob, name: `${sticker.label}.webp`, mime: 'image/webp' }]
    : input.attachments;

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
  if (!sticker && msgKind === 'text' && String(msgText ?? '').trim()) {
    try {
      for (const ref of findStickerRefsInText(msgText, undefined, { globalOnly: true })) bumpStickerUse(ref.id);
    } catch {
      /* 表情库坏了不该拖垮发送 */
    }
  }

  emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(userMsg)! });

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
    unregisterRound(chat.id, regToken);
    return { userMessage: userMsg, roundToken, speakers: [], reason: 'safe_mode', sessionId: session.id, budget: spendGate };
  }

  /**
   * ★ v0.7（DESIGN §22.2）：带图的消息，**在选人之前**先把识图跑完。
   *
   *   顺序很关键：
   *     ① 先把用户消息 emit 出去 —— 用户点发送要立刻看到自己的气泡，不能等识图；
   *     ② 再 await 识图（图片多的话也就几秒，callVision 内部有 timeoutMs 兜底）；
   *     ③ 广播一次 `message_updated`，前端把占位刷成描述。
   *
   *   为什么不纯异步 fire-and-forget：那样**第一轮回复是瞎的** ——
   *   用户发张截图问「这啥意思」，agent 只看到 `[图片：识别中]`，
   *   正好是这次要解决的场景。所以这一处宁可等，也不能让它瞎。
   */
  const hasImage = (input.attachments ?? []).some((a) => (a.mime ?? '').startsWith('image/'));
  /**
   * ★ v0.21：只有 `vlm` / `both` 在落盘后统一跑识图；`self` / `off` 不跑
   *   （self 的「看不了才跑」在 turn 的 preflight 里按 agent 懒跑 —— 统一跑等于悄悄变成 vlm）。
   */
  const visionMode = readVisionConfig().mode;
  if (hasImage && (visionMode === 'vlm' || visionMode === 'both')) {
    try {
      await describeAttachments(userMsg.id);
      const fresh = getMessage(userMsg.id);
      if (fresh) emit({ t: 'message_updated', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
      const after = getMessage(userMsg.id);
      if (after) userMsg = after; // 后面选人/轮次用的是同一条，描述要带上
    } catch {
      /* 识图失败不影响主流程：占位已经写进 body.imageText 了 */
    }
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
      tempPolicy: input.tempPolicy,
      respectMention: true,
      regToken,
    });
  } catch (e) {
    unregisterRound(chat.id, regToken);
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
  tempPolicy?: { noPool?: boolean };
  triggerSource?: string;
  /**
   * ★ v1.8.1（F5）：只有「普通用户发言」这一条路吃 `speak_policy=mention`。
   *   外部 `/round`、用户点「继续/重试」是显式开轮命令，不该被 @ 规则拦。
   */
  respectMention?: boolean;
  regToken?: string;
}): { speakers: string[]; reason: string; budget: ReturnType<typeof budgetGate> } {
  const { chat, session, rules, roundToken } = args;
  const spendGate = budgetGate(rules, sessionSpend(session.stats_json));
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
    rules: effectiveRules,
    state,
    members,
    regToken: args.regToken,
    triggerSource: args.triggerSource ?? 'user',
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
  }).finally(() => unregisterRound(chat.id, args.regToken));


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

  const pick = pickSpeakers({
    text,
    members,
    window,
    rules,
    roundSeed: rules.round_seed || 12345,
    cooling: coolingIds,
    noPool,
    allAgents: listAgents(),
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
}

/** 一轮里最多几个子轮（安全上限，防 rules 被手改成离谱值） */
const HARD_MAX_SUBROUNDS = 12;

/**
 * 串行跑本轮所有 speaker，并处理「自动接力」（DESIGN §7.5 / §7.6）。
 *
 * 一个子轮（sub-round）= 一次抽人 + 串行跑完这些人。
 * 子轮之间会被 maxAutoTurns / max_agent_chain / poolBudget 三道闸卡住。
 */
export async function runRound(ctx: RoundContext): Promise<TurnResult[]> {
  const { chat } = ctx;
  /**
   * ★ v0.19：档位在 **user turn 开始时**解析一次，整轮（含子轮/接龙）都用这份快照。
   *   轮中间切档下一轮才生效 —— 否则同一轮会出现两种档位，账和上下文都对不上。
   */
  if (!ctx.tierSnapshot) {
    ctx.tierSnapshot = new Map(ctx.members.map((m) => [m.id, resolveModel(m, ctx.rules)] as const));
  }
  if (!ctx.tierLatch) ctx.tierLatch = new Set();
  const results: TurnResult[] = [];
  let speakers = ctx.speakers;
  let subRound = 0;

  while (speakers.length > 0 && subRound < HARD_MAX_SUBROUNDS) {
    // ★ v0.20：每个子轮开始续租一次（事件边界，§5.5）
    touchRound(chat.id, ctx.regToken);
    /**
     * ★ v0.12 刹车总开关：**在每一子轮开头重新读一遍**，让「正在跑的接龙」也能停下来。
     *
     *   `ctx.rules` 是这一轮开始时快照下来的 —— 用户点了刹车之后它不会自己变。
     *   所以这里重新 `chatRules(getChat(...))` 拿**当下的**规则。
     *
     *   ★ 为什么放在子轮开头而不是中途：一次 LLM 调用中途截断会留下半截消息，
     *     而且用户看到的是「它说到一半突然没了」。停在**两个子轮之间**意味着
     *     最多多发出一条完整消息 —— 这个代价可以接受，半句话不行。
     */
    const liveRules = (() => {
      try {
        const fresh = getChat(chat.id);
        return fresh ? chatRules(fresh) : ctx.rules;
      } catch {
        return ctx.rules;
      }
    })();
    if (!safeModePolicy(liveRules).continue) {
      emit({ t: 'turn_end', chatId: chat.id, reason: 'safe_mode' });
      void noteSystem(chat.id, ctx.sessionId, ctx.roundToken, '🛑 刹车已启用，接龙到此为止。');
      break;
    }

    subRound++;
    ctx.state.autoTurns = subRound;
    const runResult = await runSubRound(ctx, speakers);
    results.push(...runResult.results);

    // ★ 全员 pass 且 min_speakers >= 1 → 强制一个人开口（DESIGN §7.2 c）
    if (runResult.results.length > 0 && runResult.results.every((r) => r.pass) && ctx.rules.min_speakers >= 1) {
      const forced = pickForcedSpeaker(
        speakers.map((id) => getAgent(id)).filter((a): a is Agent => !!a),
        (a) => localRelevance(a, lastN(chat.id, 3, { excludePass: true }).map((m) => m.body.text)),
      );
      if (forced) {
        const forcedResult = await runForcedSpeaker(ctx, forced.id);
        if (forcedResult) results.push(forcedResult);
      }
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
  setQueue(chat.id, []);
  unregisterRound(chat.id, ctx.regToken);
  return results;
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
): Promise<{ results: TurnResult[]; agentMentionedAnother: boolean }> {
  const { chat } = ctx;
  const results: TurnResult[] = [];
  let agentMentionedAnother = false;
  const queueItems: { msgId: string; agentId: string; state: string }[] = [];

  // 先给所有 speaker 各挂一条 queued 占位（排队即显示）
  const placeholders: { agent: Agent; msgId: string }[] = [];
  for (const agentId of speakerIds) {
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
      /**
       * ★ v1.9.0：门控**两支都记账**。
       *   以前只有「没让它说话」才记，放行（含 `gate_fail_open`）那次的 tin/tout 直接丢，
       *   「光门控花了多少」在面板里永远偏低。provider/model 取实际跑的那档（runGate 回传）。
       */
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
        // ★ 顺序要紧：先改 kind/正文，最后才把 status 置 done。
        //   反过来的话前端会先看到「done 但正文还是空」的瞬间，渲染出一条空气泡。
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

    // ★ 必须先取「这个 agent 上一条」再跑 turn：
    //   runTurn 会把本轮消息落库，跑完再取 lastAgentMessage 拿到的就是它自己，
    //   Jaccard 恒为 1.0 → 每轮第 2 个 speaker 之后必然误判「没新信息」，后面的人卡在 queued。
    const prevText = lastAgentMessage(chat.id, agent.id)?.body.text ?? '';

    const result = await runTurn({
      chat,
      agent,
      sessionId: ctx.sessionId,
      roundToken: ctx.roundToken,
      triggerText: ctx.triggerText,
      msgId,
      model: ctx.tierSnapshot?.get(agent.id),
      latched: ctx.tierLatch,
      triggerSource: ctx.triggerSource ?? 'user',
    });
    results.push(result);

    /**
     * ★★ 2026-11-26：**真发出去了才记一次配额**（`max_speaks_per_agent` 数它）。
     *
     *   口径就是 `turn.ts` 算好的 `result.delivered`（正文 ∪ 表情 ∪ 文件 ∪ 折叠的全文）：
     *     · 成功说话 / 只发表情 / 只发文件 → 算
     *     · pass / 零输出报错             → 不算
     *     · 报错但留了半截（11-24 拍板保留的行为）→ **算**，用户确实看到了字
     *
     *   ★ 为什么不能看 `result.text`：只发表情时 text 是空串，按正文判会漏记，
     *     那个人下一子轮又被抽中 —— 和「表情也算发言」的约定自己打自己。
     *
     *   ★ `attempted` 已经在 `noteSpoke` 里记过了（抽中就算），这里只补 `delivered`。
     *     两者分开：配额走 delivered，**防死循环走 attempted**
     *     （否则报错的人 delivered 永远 0，会被无限重抽，直到烧满子轮预算）。
     */
    if (result.delivered) {
      noteDelivered(ctx.state, agent.id);
    }

    // ★ 这个 agent 有没有 @ 别人（max_agent_chain 的计数依据）
    //   ★ v0.10.1：只认**它自己写的正文**（剥掉代码块和引用块）。
    //     以前直接扫全文，于是它引用一段含「@张三」的搜索摘要也会被算成「它点了张三」，
    //     chain+1 → 触发接龙。max_agent_chain 管不住语义层面的劫持，只能从「哪里算数」上关掉。
    /**
     * ★ v0.20（§5.3）：只把**能说话的托管 agent**算进接龙。
     *   外部 agent 不会出现在子轮里，@ 它算「点了另一个人」只会白烧一轮。
     */
    if (result.text && matchMentions(ownProse(result.text), ctx.members.filter(isSpeakingAgent), agent.id).length > 0) agentMentionedAnother = true;

    // ★ 反思计数（P2a）：token 用于双触发，importance 先验按来源给
    const { tickReflection, shouldReflect, reflect } = await import('./reflect.js');
    tickReflection(chat.id, { tokens: (result.usage?.tokens_in ?? 0) + (result.usage?.tokens_out ?? 0), importance: result.pass ? 0 : 4 });
    const ref = shouldReflect(chat.id);
    if (ref.yes) {
      // 异步跑，不阻塞本轮（DESIGN §8.3：反思是后台异步）
      void reflect(chat.id, { source: 'auto', agentId: agent.id })
        .then((r) => {
          if (r.ok) emit({ t: 'memory_op', agentId: agent.id, op: 'reflect', layer: 'L2', brief: `反思写入 ${r.written} 条（${ref.reason}）` });
        })
        .catch(() => undefined);
    }

    // ★ 摘要触发（P2a）：轮数/token 达标就后台压一次
    const { shouldSummarize, summarizeSession } = await import('./summarize.js');
    if (shouldSummarize(ctx.sessionId)) {
      void summarizeSession(ctx.sessionId, { agentId: agent.id }).catch(() => undefined);
    }

    // 刹车 1：连续两条 3-gram Jaccard > 0.6 → 没新信息，直接停本轮
    if (prevText && result.text && trigramJaccard(prevText, result.text) > 0.6) {
      skipRemaining(idx + 1, 'no_new_info');
      return { results, agentMentionedAnother };
    }
    if (result.status === 'error' && result.error?.code === 'TIMEOUT') {
      skipRemaining(idx + 1, 'timeout');
      break;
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
async function runForcedSpeaker(ctx: RoundContext, agentId: string): Promise<TurnResult | null> {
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
  emitQueuedMessage(ctx.chat.id, msgId);
  emit({ t: 'message_status', chatId: ctx.chat.id, msgId, status: 'queued' });
  const forcedPrefix = '【本轮其他人都选择了不发言，你必须回应这条消息，不要说 [pass]】\n';
  const forcedResult = await runTurn({
    chat: ctx.chat,
    agent,
    sessionId: ctx.sessionId,
    roundToken: ctx.roundToken,
    triggerText: forcedPrefix + ctx.triggerText,
    msgId,
    attemptIdx,
    disablePass: true,
    model: ctx.tierSnapshot?.get(agent.id),
    latched: ctx.tierLatch,
    triggerSource: ctx.triggerSource ?? 'user',
  });
  /**
   * ★★ 2026-11-26：**强制开口这条也要记账**。
   *
   *   以前它完全绕过了记账（`noteSpoke` 只在 `pickSpeakers` 之后那两处跑），
   *   于是被 `min_speakers` 逼出来的那一条既不进 `spoken` 也不进 `delivered`／`attempted` ——
   *   同一个人可以在接力里被反复强制开口，无限超过 `max_speaks_per_agent`（吉米奈评审提的）。
   *
   *   ★ 补记 `noteSpoke`：它本来是「抽中即记」，这里被强制抽中，语义一致。
   *   ★ 再按 `delivered` 补配额。
   */
  noteSpoke(ctx.state, agent.id);
  if (forcedResult.delivered) noteDelivered(ctx.state, agent.id);
  return forcedResult;
}

/** 廉价门控的超时：8-token 判定不该拖住整轮。超时按「放行」处理，不静默吞掉发言机会。 */
const GATE_TIMEOUT_MS = 10_000;

/** 廉价门控：只喂 persona 摘要 + 最近 3 条，max_tokens=8（DESIGN §7.2 a） */
async function runGate(
  agent: Agent,
  ctx: RoundContext,
  mode: 'off' | 'local' | 'llm',
): Promise<{ speak: boolean; reason: string; tokens_in: number; tokens_out: number; latency_ms: number; utility?: string; providerId?: string; modelId?: string }> {
  const t0 = Date.now();
  if (mode === 'local') {
    const recent = lastN(ctx.chat.id, 3, { excludePass: true }).map((m) => m.body.text);
    const score = localRelevance(agent, recent);
    return { speak: score >= 0.15, reason: `local relevance ${score.toFixed(2)}`, tokens_in: 0, tokens_out: 0, latency_ms: Date.now() - t0 };
  }
  // llm 档
  /**
   * ★ v0.19：门控也走房间档（整轮快照优先；单跑现解析）。
   * ★ v0.19.1：配了用途档就优先用它；用不了就记 reason 并回落房间档，不硬等。
   */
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
  /** ★ v1.9.0：门控实际用的 provider（用途档优先，失败回落房间档）—— 记账要记这个 */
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
  const { adapterFor } = await import('../providers/index.js');
  const adapter = adapterFor(cfg.kind);

  /** 跑一次门控；抛错由调用方决定「回退房间档」还是「放行」 */
  const callOnce = async (m: string, c: typeof cfg): Promise<{ raw: string; tin: number; tout: number }> => {
    // ★ 门控必须有自己的超时：它再便宜也是一次网络调用，卡住会把整轮拖成僵尸
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GATE_TIMEOUT_MS);
    let raw = '';
    let tin = 0;
    let tout = 0;
    try {
      for await (const ch of adapter.stream(
        {
          model: m,
          messages: [{ role: 'user', content: prompt }],
          params: { max_tokens: 24, ...(sendBackgroundTemperature() ? { temperature: 0 } : {}) },
          signal: controller.signal,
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
    }
  };

  let raw = '';
  let tin = 0;
  let tout = 0;
  try {
    const r = await callOnce(model, cfg);
    raw = r.raw;
    tin = r.tin;
    tout = r.tout;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (usedUtility) {
      /**
       * 用途档失败：记一次熔断，**再用房间档试一次**。
       * 门控不产气泡，这两次调用只能靠账本 detail 看出来（`utility_error`）。
       */
      markUtilityFailure(pick && 'picked' in pick ? pick.picked.providerId : agent.provider_id, model, code);
      utilityNote = 'utility_error';
      try {
        const roomCfg = providerConfig(agent.provider_id);
        providerId = agent.provider_id;
        const r2 = await callOnce(gateModel, roomCfg);
        raw = r2.raw;
        tin = r2.tin;
        tout = r2.tout;
      } catch {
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
): Promise<{ ok: boolean; newMsgId?: string; error?: string; reason?: 'not_found' | 'not_retryable' | 'attempt_limit' | 'chat_gone' }> {
  const msg = getMessage(msgId);
  if (!msg) return { ok: false, reason: 'not_found', error: '消息不存在' };
  if (msg.sender_kind !== 'agent' || !msg.sender_id) return { ok: false, reason: 'not_retryable', error: '只能重试 agent 消息' };
  const chat = getChat(msg.chat_id);
  const agent = getAgent(msg.sender_id);
  if (!chat || !agent) return { ok: false, reason: 'not_found', error: 'chat/agent 不存在' };

  const retryable = msg.status === 'error' || msg.body.turn_outcome === 'empty_completion';
  if (!retryable) {
    return { ok: false, reason: 'not_retryable', error: '这条回复正常，不需要重试' };
  }
  /**
   * ★★ v0.13.4：次序号必须取「这一轮这个人下一个空位」，不能是 `msg.attempt_idx + 1`。
   *
   *   实测踩到：对同一条 empty_completion 连点两次重试，两次都算出 attempt_idx=1 →
   *   撞 `UNIQUE(chat_id, round_token, sender_id, attempt_idx)` → 500（报的是数据库错误，
   *   用户看到的却是「重试失败」）。
   *   上限判据也改成「下一个空位超了没」，所以连点三次会得到 429 而不是撞键。
   */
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
    // ★★ v0.21.12：手动重试 / 续写时会话或 agent 没了 → 给一个说得清的原因，别 500
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'retry/continue', chatId: chat.id, agentId: agent.id });
      return { ok: false, reason: 'chat_gone', error: '这个会话或成员已经被删了' };
    }
    throw e;
  }
  emitQueuedMessage(chat.id, newId);
  emit({ t: 'message_status', chatId: chat.id, msgId: newId, status: 'queued' });

  const prevUser = lastN(chat.id, 6).find((m) => m.sender_kind === 'user');
  void runTurn({
    chat,
    agent,
    sessionId: msg.session_id,
    roundToken: msg.round_token ?? newId,
    triggerText: prevUser?.body.text ?? '',
    msgId: newId,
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
): Promise<{ ok: boolean; newMsgId?: string; est_tokens?: number; error?: string; reason?: 'not_found' | 'not_continuable' | 'attempt_limit' | 'chat_gone' }> {
  const msg = getMessage(msgId);
  if (!msg) return { ok: false, reason: 'not_found', error: '消息不存在' };
  if (msg.sender_kind !== 'agent' || !msg.sender_id) return { ok: false, reason: 'not_continuable', error: '只能续写 agent 消息' };
  const chat = getChat(msg.chat_id);
  const agent = getAgent(msg.sender_id);
  if (!chat || !agent) return { ok: false, reason: 'not_found', error: 'chat/agent 不存在' };

  /**
   * ★ 判据：**说到一半才叫可续写**。
   *
   *   ★★ v0.21.5：必须用 `realProducedText()` 剥掉零输出时那句「（生成失败：…）」占位 ——
   *     它是服务端写给**人**看的，不是模型写的。不剥的话「一个字都没出来」会被当成
   *     「说到一半」，续写按钮误开、续写提示里还会贴一句报错当上下文（第一版就红在这）。
   */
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
    // ★★ v0.21.12：手动重试 / 续写时会话或 agent 没了 → 给一个说得清的原因，别 500
    if (isChatGone(e)) {
      warnChatGone(e, { where: 'retry/continue', chatId: chat.id, agentId: agent.id });
      return { ok: false, reason: 'chat_gone', error: '这个会话或成员已经被删了' };
    }
    throw e;
  }
  emitQueuedMessage(chat.id, newId);
  emit({ t: 'message_status', chatId: chat.id, msgId: newId, status: 'queued' });
  /**
   * ★ v0.21.5：在**被续写的那条**上留一个指针。
   *   不然时间线上会出现「断掉的一条 + 接着写的一条」，看不出它们是同一次发言的两截。
   *   ★ 只加字段不动正文 —— 被续写那条的正文是它真实产出的部分，不能改。
   */
  try {
    updateMessageBody(msg.id, { ...msg.body, continued_by: newId } as never, msg.usage);
    const fresh = getMessage(msg.id);
    if (fresh) emit({ t: 'message_updated', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
  } catch {
    /* 留指针失败不影响续写本身 */
  }

  const prevUser = lastN(chat.id, 6).find((m) => m.sender_kind === 'user');
  void runTurn({
    chat,
    agent,
    sessionId: msg.session_id,
    roundToken: msg.round_token ?? newId,
    triggerText: prevUser?.body.text ?? '',
    msgId: newId,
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
