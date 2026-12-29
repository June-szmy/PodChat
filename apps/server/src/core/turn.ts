// 单 turn 状态机 + 串行队列四边界（DESIGN §6.1 / §7.6 / §7.7）
//
// Created by Zhili
// Executive Produced by June
import { adapterFor, adapterSupportsImage, capabilitiesFor, providerConfig } from '../providers/index.js';
import { appendSystemDynamic, updateSystemDynamic } from '../providers/types.js';
import type { ProviderError, StreamChunk, ToolSchema } from '../providers/types.js';
import { emit } from './bus.js';
import { notifyExtMessageFinalized } from './ext-events.js';
import { assemble, outOfContextPlaceholder } from './context.js';
import type { AssembledContext } from './context.js';
import { toMessageDtoForWire } from './dto.js';
import { getAgent, getMessage, getSession, listMembers, appendMessage, updateMessageBody, updateMessageStatus, touchAgentSpoke, bumpSessionStats, changeMessageKind, chatRules } from './repo.js';
import { costForCall, costOfHops, recordCost } from './cost.js';
import { resolveModel, getModelMeta, type ResolvedModel } from './modeltier.js';
import { buildMemoryTools } from './tools.js';
import { readCoreLimits, type CoreLimits } from './core-limits.js';
import { readSearchConfig, webToolsIfReady } from './websearch.js';
import { imageGenToolsIfReady } from './imagegen.js';
import type { BudgetLease } from './daily-budget.js';
import { FILE_TOOLS } from './filetools.js';
import { createHandoff } from './handoff.js';
import { getDb } from '../db/index.js';
import { TurnBudget, writeFileOp, isFileError } from './files.js';
import { rememberFile } from './fileindex.js';
import { estimateTokens } from './context.js';
import { bumpStickerUse, findStickerRefsInText } from './stickers.js';
import type { Agent, Message, Usage, WhyInjected } from './types.js';
import { ulid } from './ulid.js';
import { readTurnTimeoutMs } from './limits.js';
import { realProducedText, CONTINUE_TAIL_CHARS } from './continuepoint.js';
import { RESIDUE_ALERT_STREAK, streakAfter, stripToolResidue } from './residue.js';
import { logResidueAudit } from './audit.js';
import { readToolBudget } from './budgets.js';
import { readVisionConfig, visionReady } from './vision.js';
import { abortBeforeStream, isChatBraked } from './brake-control.js';
import { newViewImageState } from './viewimage.js';
import { resolveVisionMode, type VisionDecision } from './visionmode.js';
import { attachVisionParts, collectWindowImages, countInlineCandidates, diffOutOfContext, planInlineImages, prepareVisionForTurn, type InlinePlan } from './visioninline.js';
import { applyTurnVideo, prepareTurnVideo } from './videoinline.js';
import { describeStreamDebug } from './turn/stream-hop.js';
import { EXTRA_CLOSE, EXTRA_OPEN, runToolLoop, SHARED_CLOSE, SHARED_OPEN, startsWithPass, UNTRUSTED_CLOSE, UNTRUSTED_OPEN, wrapExtra, wrapShared, wrapUntrusted } from './turn/tool-loop.js';
import { REASONING_KEEP_CHARS, type HopUsage, type TurnLoopDeps, type TurnLoopState, type TurnOptions, type TurnOutcome, type TurnResult } from './turn/types.js';

export { startsWithPass, UNTRUSTED_OPEN, UNTRUSTED_CLOSE, wrapUntrusted, SHARED_OPEN, SHARED_CLOSE, EXTRA_OPEN, EXTRA_CLOSE, wrapShared, wrapExtra };
export type { TurnOptions, TurnOutcome, TurnResult };

const TRIMMED_PREVIEW_CHARS = 300;
const OUT_OF_CONTEXT_RESERVE_TOKENS = 120;

const turnStarts = new Map<string, number>();
function markTurn(msgId: string, label: string, extra: Record<string, unknown> = {}): void {
  if (!process.env.PODCHAT_DEBUG_TIMING) return;
  const t0 = turnStarts.get(msgId) ?? Date.now();
  // eslint-disable-next-line no-console
  console.log(`[turn ${msgId.slice(-6)} +${Date.now() - t0}ms] ${label} ${JSON.stringify(extra)}`);
}

const activeTurns = new Map<string, { controller: AbortController; chatId: string }>();

/**
 * ★★ v1.9.2：连续残渣计数（键 = `chatId:agentId`，值 = 连续次数）。
 * 进程内、重启清零；正常回复会把该键删掉（见 `streakAfter` 的接线处）。
 */
const residueStreakMap = new Map<string, number>();

export function abortTurn(msgId: string): boolean {
  const entry = activeTurns.get(msgId);
  if (!entry) return false;
  entry.controller.abort();
  return true;
}

export function abortTurnsForChat(chatId: string): string[] {
  const aborted: string[] = [];
  for (const [msgId, entry] of activeTurns) {
    if (entry.chatId !== chatId || entry.controller.signal.aborted) continue;
    entry.controller.abort();
    aborted.push(msgId);
  }
  return aborted;
}

/** 单轮工具表组装入口（runTurn 真实调用，验收脚本可直接穿透检验） */
export function buildTurnTools(input: {
  agent: Agent;
  toolMode: 'native' | 'text-protocol' | 'none';
  viewImageReady: boolean;
  coreLimits?: CoreLimits;
  webTools?: ToolSchema[];
  imageGenTools?: ToolSchema[];
}): { allTools: ToolSchema[]; toolsForNative: ToolSchema[] | undefined } {
  const memoryDisabled =
    !!input.agent.memory_policy_json && JSON.parse(input.agent.memory_policy_json || '{}')?.enabled === false;
  const memoryTools = memoryDisabled ? [] : buildMemoryTools(input.coreLimits ?? readCoreLimits());
  const webTools = input.webTools ?? webToolsIfReady();
  const fileTools = input.viewImageReady ? FILE_TOOLS : FILE_TOOLS.filter((t) => t.name !== 'view_image');
  const imageGenTools = input.imageGenTools ?? imageGenToolsIfReady();
  const allTools = [...memoryTools, ...webTools, ...fileTools, ...imageGenTools];
  const toolsForNative = input.toolMode === 'native' && allTools.length ? allTools : undefined;
  return { allTools, toolsForNative };
}

export function activeTurnCount(): number {
  return activeTurns.size;
}

export function listActiveTurns(): string[] {
  return [...activeTurns.keys()];
}

export function activeTurnChatIds(): string[] {
  const out = new Set<string>();
  for (const entry of activeTurns.values()) out.add(entry.chatId);
  return [...out];
}

/** 执行一个 turn：assembled → stream → persist */
export async function runTurn(opts: TurnOptions): Promise<TurnResult> {
  const { chat, agent, msgId, roundToken } = opts;
  const t0 = Date.now();
  const sessionId = opts.sessionId;
  const controller = new AbortController();
  activeTurns.set(msgId, { controller, chatId: chat.id });
  if (isChatBraked(chat.id, opts.brakeEpoch)) {
    if (activeTurns.get(msgId)?.controller === controller) activeTurns.delete(msgId);
    return abortBeforeStream(chat.id, agent.id, msgId);
  }
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const releasePreStream = () => {
    opts.signal?.removeEventListener('abort', onOuterAbort);
    if (activeTurns.get(msgId)?.controller === controller) activeTurns.delete(msgId);
  };
  if (opts.signal?.aborted) {
    controller.abort();
    releasePreStream();
    return abortBeforeStream(chat.id, agent.id, msgId);
  }

  const agentProvider = agent.provider_id;
  /**
   * ★ v0.19 模型档位：模型不再直接读 `agent.model_id`，一律走 `resolveModel()`。
   *   orchestrator 传进来的 `opts.model` 是**整轮快照**；没有就现解析（重试 / 兜底这条路）。
   */
  const choice = opts.model ?? resolveModel(agent, chatRules(chat));
  let model = choice.modelId;
  /**
   * ★★ v0.21.9：`folded` = 「这一轮已经折回主档了」的显式标记。
   *
   *   起因：允许省电档和主档同模型之后，`turn.ts:224` 那个
   *   `model !== agent.model_id` 守卫把「同模型省电档」也一起挡掉了 —— 思考等级永远不生效。
   *   但**不能直接删守卫**（吉米奈第一轮抓的最重一条）：删了之后，异模型 alt 在
   *   `no_tools` / 404 / 闩锁 三条路上折回主档时，`choice.tier` 仍是 'alt'、
   *   `choice.reasoning` 仍是 'low'（choice 是配置快照，不随 model 变），
   *   于是**主档请求体里会带着省电档的 reasoning** —— 违反 §30.5「回退就是回退，不夹带」。
   *
   *   所以改成：守卫换成 `!folded`，三条折回路径各自置 `folded = true`。
   *   · 同模型 alt：根本不进那三条路 → `folded` 恒 false → 省电档的思考值正常生效 ✅
   *   · 异模型 alt 折回：`folded = true` → 用主档自己的设置 ✅
   */
  let folded = false;
  /**
   * ★ v0.19.1：这个省电模型本轮已经被判死（别的 agent / 前一个子轮撞过 404）？
   *   闩锁按 `{provider}::{model}` 记：只拦同一个挂掉的模型，不误杀别的省电档。
   *
   *   ★ v0.21.9：同模型（`choice.modelId === agent.model_id`）时**不参与闩锁**：
   *     否则别的 agent 撞了 `P::M` 的 404，主档恰好是 M 的 agent 会被错判成「省电档挂了」，
   *     写出一个假的 `runtime_fallback` 痕迹。
   */
  const altSameAsMain = !!choice.modelId && choice.modelId === agent.model_id;
  const altKey = choice.tier === 'alt' && agentProvider && choice.modelId && !altSameAsMain ? `${agentProvider}::${choice.modelId}` : '';
  let latchedFlag = !!altKey && !!opts.latched?.has(altKey);
  let runtimeFallback: 'model_unavailable' | undefined;
  /**
   * ★★ 第五处（千问两轮对着找的那个漏点）：**闩锁消费**这条路。
   *   第三处（`altKey` 置空）只防「自己往闩锁里种」，
   *   防不住「别的 agent 种进去、自己读到」—— 所以这里必须也判一次同模型。
   */
  if (latchedFlag && agent.model_id && choice.modelId !== agent.model_id) {
    model = agent.model_id;
    runtimeFallback = 'model_unavailable';
    folded = true;
  }
  if (!agentProvider || !model) {
    releasePreStream();
    updateMessageStatus(msgId, 'error');
    emit({ t: 'message_status', chatId: chat.id, msgId, status: 'error', reason: '该 agent 未配置 provider/model' });
    notifyExtMessageFinalized(msgId);
    return { ok: false, status: 'error', text: '', usage: null, pass: false, error: { code: 'NO_PROVIDER', message: '未配置 provider/model' } };
  }

  const providerRow = (() => {
    try {
      return providerConfig(agentProvider);
    } catch (e) {
      const msg = (e as Error).message;
      /**
       * ★ v0.16：**锁着的时候必须看得见**。
       *
       *   以前这条路只 set status=error 就 return 了：消息体是空的、气泡上什么都不显示、
       *   `podchat.err.log` 也一行没有（错误只在 stdout 的 `[crypto]` 里）。用户看到的就是
       *   「模型不说话了」。便携包里自动锁默认开着，这条会天天被踩，所以这轮补掉。
       */
      const locked = /LOCKED|锁定/.test(msg);
      /**
       * ★★ v0.21.4：「钥匙不对」跟「锁着」是两回事，别让人去解锁解半天。
       *   `providerConfig` 现在会抛 KEY_MISMATCH（master.key 与库里的哨兵/DEK 不是同一套）。
       */
      const mismatch = /KEY_MISMATCH/.test(msg);
      const why = locked
        ? 'vault 已锁定，provider key 解不开：去 设置 → 安全 输入口令解锁，再点这条的重试'
        : mismatch
          ? 'provider key 解不开（密钥与当前解锁用的钥匙不是同一套）：用当初设的口令解锁，或给这家供应商重填一次 API key'
          : `provider 配置不可用：${msg}`;
      updateMessageStatus(msgId, 'error');
      updateMessageBody(msgId, { text: `（这轮没跑起来：${why}）`, trace: why } as never, null);
      emit({ t: 'message_status', chatId: chat.id, msgId, status: 'error', reason: why });
      notifyExtMessageFinalized(msgId);
      return null;
    }
  })();
  if (!providerRow) {
    releasePreStream();
    return { ok: false, status: 'error', text: '', usage: null, pass: false, error: { code: 'NO_CONFIG', message: 'provider 配置不可用' } };
  }

  const memberIds = listMembers(chat.id);
  const members = memberIds
    .map((id) => getAgent(id))
    .filter((a): a is Agent => !!a && a.kind === 'hosted');
  let caps = capabilitiesFor(providerRow.kind, model);
  /**
   * ★ v0.19：省电档不支持工具、而主档支持 → 本轮回退主档。
   *   ★ 为什么不是「禁用工具继续用省电档」：读文件/联网整轮失效，比多花一次钱严重。
   *   ★ 只在「本轮真的会挂工具」时回退：文件/记忆工具是常量注入的，所以主档支持工具
   *     ≈ 本轮会挂工具；纯闲聊场景不会走到这里。
   */
  let tierFallback: ResolvedModel['fallback'] | 'no_tools' = choice.fallback;
  /**
   * ★ 工具能力从**两张表**看：
   *   ① provider adapter 的 caps（协议层，比如 ollama 某些模型没有 native tools）
   *   ② `models.supports_tools`（用户在目录里登记的模型能力）
   *   只看 ① 会有一个洞：openai-compat 的 adapter 对所有模型都报 native，
   *   于是「目录里标了不支持工具」的省电档永远触发不了回退。
   */
  const altLacksTools = caps.tools === 'none' || (choice.tier === 'alt' && getModelMeta(agentProvider, model)?.supports_tools === 0);
  if (choice.tier === 'alt' && altLacksTools && agent.model_id && model !== agent.model_id) {
    const mainMeta = getModelMeta(agentProvider, agent.model_id);
    const mainCaps = capabilitiesFor(providerRow.kind, agent.model_id);
    if (mainCaps.tools !== 'none' && mainMeta?.supports_tools !== 0) {
      model = agent.model_id;
      caps = mainCaps;
      tierFallback = 'no_tools';
      /** ★ v0.21.9：折回主档了 —— 思考值也不许夹带（见 `folded` 的注释） */
      folded = true;
    }
  }

  const params = safeJson(agent.params_json) as { temperature?: number; top_p?: number; max_tokens?: number; reasoning?: string };
  /**
   * ★ v0.19.0 同日追加：省电档可以带自己的思考等级。
   *   优先级：alt 专属值 > agent 的 params.reasoning。
   *   只在真正用了 alt 时才覆盖；回退主档时用主档的设置（回退就是回退，不夹带）。
   *
   * ★★ v0.21.9：守卫从 `model !== agent.model_id` 换成 `!folded`。
   *   原守卫把「同模型省电档」也挡掉了（思考永远不生效），可它同时承担着
   *   「异模型回退不夹带」的职责 —— 直接删就会把后者击穿。`folded` 把这两件事分开。
   */
  const useAltReasoning = choice.tier === 'alt' && !folded && !!choice.reasoning;
  const effectiveReasoning = useAltReasoning ? choice.reasoning : params.reasoning;
  let requestParams = { ...params, ...(effectiveReasoning ? { reasoning: effectiveReasoning } : {}) };

  /**
   * ★ v0.21：识图四档。
   *
   * 顺序（设计稿 §4.2，最容易写反的地方）：
   *   ① 先算「能看吗 / 生效档」+ L1 预算预留（用消息表数合格图，不依赖 picked）；
   *   ② 第一遍 assemble 只为拿 picked；
   *   ③ 选图 → 懒跑描述 → 第二遍 assemble（正文按图的状态渲染）；
   *   ④ 把带上的图拼成 content parts。
   */
  const visionCfg = readVisionConfig();
  const modelMeta = agent.provider_id ? getModelMeta(agent.provider_id, model) : null;
  const modelCapable = modelMeta?.supports_vision === 1 ? 'yes' : modelMeta?.supports_vision === 0 ? 'no' : 'unknown';
  const visionDecision: VisionDecision = resolveVisionMode({
    mode: visionCfg.mode,
    modelCapable,
    adapterSupportsImage: adapterSupportsImage(providerRow.kind, model),
    vlmReady: visionReady(visionCfg),
  });
  /**
   * ★★ v0.21.14：识图的**三个口径**，一个都不能混。这是本轮最贵的一课。
   *
   *   ① `roundTokens`  —— 轮次窗口（当前 turn + 往前 `windowTurns` 个 user turn）
   *   ② `upperCount`   —— **预算上界**：同 session **且** `seq > 锚点`
   *   ③ `windowImages` —— **差集全集**：同 session，**绝不能带锚点**
   *
   *   ★ ②③ 只差一个 `seq > anchor`，但那一个条件决定了这次事故修不修得掉：
   *     「图滑出 L1」**正是**因为锚点推过了它。②带上锚点就会把那张图过滤掉（现场
   *     `seq 30` / 锚点 `43` → 空集），差集恒空，改完照样静默 —— v2 方案就是这么写错的，
   *     第 2 轮被猫猫和小克**各自代入现场数字**独立抓到。
   *   ★ ①以前也不带 session，新会话/分叉会把**别的会话**的图算进来（违背 v0.6.1）。
   */
  const prevUserRoundTokens = findPrevUserRoundTokens(chat.id, opts.roundToken, visionCfg.windowTurns, sessionId);
  const roundTokens = [opts.roundToken, ...prevUserRoundTokens];
  const anchorSeq = getSession(sessionId)?.summary_until_seq ?? 0;
  const upperCount = countInlineCandidates(chat.id, roundTokens, { sessionId, anchorSeq });
  const windowImages = collectWindowImages({ chatId: chat.id, sessionId, roundTokens, agentId: agent.id });
  const windowHasImages = windowImages.length > 0;
  const shipsImages = visionDecision.capable && (visionDecision.effective === 'self' || visionDecision.effective === 'both');
  /**
   * ★ 占位行自己也要几十 token。不预留的话，预算贴边时它会**把带图那条挤出去** ——
   *   于是「为了告诉你图滑走了，反而让图滑走」（猫猫点的）。
   */
  const placeholderReserve = windowHasImages && visionCfg.mode !== 'off' ? OUT_OF_CONTEXT_RESERVE_TOKENS : 0;
  const turnVideo = prepareTurnVideo({ chatId: chat.id, sessionId, roundTokens, agentId: agent.id, providerId: agent.provider_id, modelId: model });
  const reserveTokens = (shipsImages ? Math.min(visionCfg.inlinePerTurn, upperCount) * 1200 : 0) + placeholderReserve + turnVideo.reserveTokens;

  const buildCtx = (visionStatus?: Map<string, unknown>, outOfContext?: { msgId: string; imageIndex: number; name?: string }[]) =>
    assemble({
      agent,
      chat,
      members,
      caps,
      currentText: opts.triggerText,
      triggerMessageId: opts.triggerMessageId,
      forcedNotice: opts.forcedNotice,
      /** ★ v1.7.2：把触发者传下去 —— 「## 现在」块要据此标【名字·外部】 */
      triggerSource: opts.triggerSource,
      // ★ v0.6.1：显式把本轮 session 传进去，别让 assemble 自己猜 activeSession
      sessionId,
      reserveTokens,
      visionStatus: visionStatus as never,
      outOfContext,
    });

  let ctx = buildCtx();
  let visionPlan: InlinePlan | null = null;
  let visionPrepareFailed = 0;
  /** 差集结果（有图、但没进最终 L1 的那些）—— `body.vision` 与占位都用它 */
  let outOfContext: { msgId: string; imageIndex: number; name?: string }[] = [];
  /**
   * ★★ 入口门：以前是 `if (candidateCount > 0)`。
   *   锚点推过图之后 `upperCount` 归零，但差集**反而非空** —— 只卡上界会把
   *   唯一能报出这件事的那条路挡掉。所以改成「上界非空 **或** 窗口里确实有图」。
   */
  if (upperCount > 0 || windowHasImages) {
    const attach = (c: AssembledContext) => {
      if (visionPlan?.hasCandidates) attachVisionParts(c, visionPlan);
    };
    visionPlan = planInlineImages({ picked: ctx.picked, roundTokens, agentId: agent.id, decision: visionDecision, cfg: visionCfg });
    if (visionPlan.hasCandidates) {
      try {
        const prep = await prepareVisionForTurn({ picked: ctx.picked, plan: visionPlan, decision: visionDecision, effective: visionDecision.effective, signal: controller.signal });
        visionPrepareFailed += prep.failed;
      } catch (e) {
        const err = e as { name?: string; code?: string };
        if (controller.signal.aborted || err.name === 'AbortError' || err.code === 'ABORTED') {
          releasePreStream();
          return abortBeforeStream(chat.id, agent.id, msgId);
        }
        throw e;
      }
      if (controller.signal.aborted || isChatBraked(chat.id, opts.brakeEpoch)) { releasePreStream(); return abortBeforeStream(chat.id, agent.id, msgId); }
      ctx = buildCtx(new Map(visionPlan.status));
      attach(ctx);
    }
    /**
     * ★ 差集用**这一遍装配的 picked** 算（不是第一遍的 ctx.picked）。
     *   `off` 档不留占位：识图关掉了就不该冒出一句图相关的话。
     */
    let ooc =
      visionCfg.mode === 'off'
        ? []
        : diffOutOfContext({ windowImages, picked: ctx.picked, currentToken: opts.roundToken, agentId: agent.id });
    if (ooc.length) {
      ctx = buildCtx(visionPlan.hasCandidates ? new Map(visionPlan.status) : undefined, ooc);
      attach(ctx);
      /**
       * ★★ 占位自己占了那几十 token，可能又把一条带图消息挤出 `picked` ——
       *   那 `ooc` 就旧了，`body.vision` 会跟真实上下文对不上（**方案内部又长出两套口径**，
       *   千问抓的）。所以用**最终 picked** 再算一次：不一致就**原地改 system 里那段占位**，
       *   **不做第三次 build**（那会无限逼近预算边界）。
       */
      const after = diffOutOfContext({ windowImages, picked: ctx.picked, currentToken: opts.roundToken, agentId: agent.id });
      const same =
        after.length === ooc.length &&
        after.every((x, i) => x.msgId === ooc[i]!.msgId && x.imageIndex === ooc[i]!.imageIndex);
      if (!same) {
        const oldText = outOfContextPlaceholder(ooc);
        const newText = outOfContextPlaceholder(after);
        if (oldText) {
          updateSystemDynamic(ctx.messages[0]!, (cur) => {
            if (newText) return cur.replace(oldText, newText);
            return cur.replace(`\n\n${oldText}`, '').replace(`${oldText}\n\n`, '').replace(oldText, '');
          });
        }
        ooc = after;
      }
    }
    outOfContext = ooc;
  }
  const videoAudit = applyTurnVideo(ctx, turnVideo, visionPlan?.base64Bytes ?? 0);
  /**
   * 这一轮「真的带上了候选」—— **软闸与 `memory_rethink` 用的还是它**，语义一个字都不改。
   * ★ 别把 `out_of_context` 混进来：那会让「图早就滑出上下文、这轮只留了个占位」的轮次
   *   **静默禁止写 L3 核心记忆**（猫猫抓的），功能被悄悄关掉还不报错。
   */
  const hasImageTurn = !!visionPlan?.hasCandidates;

  /**
   * ★★ v0.21.14：`view_image` 的 turn 级状态。
   *
   *   · `injected`：本轮已经给你/已经重看过的 `msgId#index` —— 同轮去重，防重复计费；
   *   · `inContext`：本轮 L1 里**已经带了原图**的那些 —— 再调直接说「已经在上面」；
   *   · `injectedCount` 按 `inlinePerTurn` 收口，别让模型一轮把历史图全捞进来；
   *   · `injectedBytes` 初值 = **本轮自动带图已经占掉的 base64 字节**（猫猫补问：两边各算各的
   *     就等于两套口径，加起来照样能超 12 MiB）。
   *   · `reviewed`：给审计和 `body.vision.reviewed[]` 用的流水（动作，不是降级原因）。
   */
  const viewState = newViewImageState(visionPlan?.base64Bytes ? visionPlan.base64Bytes + turnVideo.base64Bytes : turnVideo.base64Bytes);
  const inContextImages = new Set<string>((visionPlan?.images ?? []).map((x) => `${x.msgId}#${x.imageIndex}`));
  const reviewed: { msgId: string; imageIndex: number; mode: string; charged: boolean; at: number }[] = [];

  /**
   * ★★ v0.21.5：手动续写的提示（接在上下文最末尾，紧跟「## 现在」）。
   *
   *   为什么要重复贴一截原文：L1 原文窗里那条消息是**全文**（v0.21.5 起），
   *   模型本来就看得见。但断流那条消息的状态是 error，用户点续写时，
   *   它可能已经被截断处理/折叠过，或者干脆滚出了窗口 —— 把尾巴再贴一遍最稳。
   *   ★ 只说「从这里接着写」，不说「继续」：说「继续」它会从头复述一遍（实测小克那种）。
   */
  if (opts.continueFrom && opts.continueFrom.text.trim()) {
    const tail = opts.continueFrom.text.slice(-CONTINUE_TAIL_CHARS);
    ctx.messages.push({
      role: 'user',
      content:
        `【续写】你上一条回复在 ${opts.continueFrom.chars} 字处被上游中断了，用户要你接着写完。\n` +
        '要求：\n' +
        '1. **直接从断点往下写**，不要重复已经说过的任何内容，不要写「好的，我继续」，也不要重述开头；\n' +
        '2. 如果上一条其实已经说完、只是被掐了尾巴，就用一句话收尾；\n' +
        '3. 需要工具就照常调用。\n\n' +
        '你上一条的结尾是：\n' +
        '```\n' +
        tail +
        '\n```',
    });
  }

  if (controller.signal.aborted || isChatBraked(chat.id, opts.brakeEpoch)) {
    releasePreStream();
    return abortBeforeStream(chat.id, agent.id, msgId);
  }

  turnStarts.set(msgId, Date.now());
  let timer: NodeJS.Timeout | null = null;
  let timedOut = false;
  /** 本轮的超时（毫秒）；0 = 不设。每轮现读，改设置不用重启。 */
  const timeoutMs = readTurnTimeoutMs();
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      markTurn(msgId, 'TIMEOUT fired -> abort', { timeoutMs });
      controller.abort();
    }, timeoutMs);
  } else {
    markTurn(msgId, 'no turn timeout (0 = unlimited)');
  }
  markTurn(msgId, 'turn start', { model, toolMode: caps.tools });

  updateMessageStatus(msgId, 'streaming');
  emit({ t: 'message_status', chatId: chat.id, msgId, status: 'streaming' });
  emit({ t: 'typing', chatId: chat.id, agentId: agent.id, on: true });
  emit({ t: 'presence', agentId: agent.id, state: 'thinking' });
  markTurn(msgId, 'status=streaming emitted');

  let text = '';
  /**
   * ★★ v0.21.17：**这一整轮已经说过的正文**，一段一条。
   *
   *   为什么要它（六月 11-26 实测的真 bug）：`text` 只活**一跳**，
   *   工具轮回灌前会把 `text` 清空（`:1078` / `:1119`），那一段已经 push 进
   *   `ctx.messages`（模型自己看得到），**但没进 `body.text`** ——
   *   于是「我先看看 → 调 read_file → 这是我的判断」这种轮次，
   *   用户看到过前一句、库里从来没有，L1 / 摘要 / FTS / 导出也都没有。
   *
   *   ★ 声明在 `try` **外面**：断流 / 中止 / 用户点停止都会跳进 `catch`，
   *     那些出口同样要把已经说过的话落库（否则「断在第 N 字」只数最后一跳）。
   *   ★ 累加判据是**语义**不是行号：「接着说」要累加，「重来」不累加（见 `:707` 的注释）。
   */
  const spoken: string[] = [];
  /**
   * ★★ v1.1：**每一跳说过的位置**（拼接后的 UTF-16 偏移），给前端画「发言 → 工具 → 再发言」的间隔。
   *
   *   ★ 为什么记「偏移」而不是「段数」：前端要用 `String.prototype.slice` 切段，
   *     而 `slice` 按 **UTF-16 code unit** 计数。所以这里记的必须是**同一个单位**的偏移 ——
   *     用字节偏移会让含 emoji 的中文正文全线错位（一个 emoji = 2 code unit = 4 字节）。
   *     `text.length` 就是 code unit 数，和前端天然同口径。
   *   ★ `spoken` 那边拼的是 `join('\n\n')`，所以偏移要把那 2 个分隔符也算进去。
   */
  const spokenBreaks: number[] = [];
  /**
   * ★★ v1.2（DESIGN-20261203-v1.2 §3.1）：**每一刀之后调了哪些工具**，给间隔线写人话用。
   *
   *   和 `spokenBreaks` **恒等长**：每 push 一次 breaks 必 push 一次这里（三处同步）。
   *   `[i]` 的语义是「第 i 段说完之后、第 i+1 段开始之前」那一批工具，**按调用顺序、含重复**
   *   （重复要留着 —— 「read_file 连读 8 次」和「读了 1 次」是两件事）。
   *
   *   ★★ **无正文的跳怎么归属**（第 4 轮评审抓的真洞）：
   *     三处 push 全被 `text.trim()` 守着，所以「只调工具、不说话」那一跳（连调工具时最常见）
   *     既不 push `spoken` 也不 push `spokenBreaks`。这时它的工具**追加进上一个已落的条目**，
   *     **不新开**——新开会让后面所有段和切点错位一格。
   *     开头就无字（前面还没有任何段）时先攒在 `pendingToolsBeforeFirst`，等第一段落库时并进 `[0]`。
   */
  const toolsAfterSegment: string[][] = [];
  /** 还没落过任何段时调用的工具（开头无字跳），第一段落库时并进 `toolsAfterSegment[0]` */
  let pendingToolsBeforeFirst: string[] = [];
  let reasoning = '';
  /**
   * ★★ v1.1：**这一整轮想过的内容**（多跳累计）。
   *
   *   以前每跳结束时 `reasoning = ''` 直接把思考丢掉（三处：工具回灌 / 预算提示 / 催正文），
   *   于是「它想了什么」在带工具的轮里永远看不到。现在累计到这里，落库进 `body.reasoning`。
   *   ★ 上限 `REASONING_KEEP_CHARS`，**每次累加后立刻截**（后跳继续 `+=` 不封顶会无限涨）。
   */
  let thoughtAll = '';
  /**
   * ★ v0.13.4：这一轮调过哪些工具、**成没成**。
   *
   *   v0.13.2 只记了名字，于是「工具失败 + 无文本」被当成「有痕迹的 noop」藏起来了 ——
   *   那正是千问第八轮指出的静默故障。判断「这轮算不算有产出」必须看 `ok`。
   */
  const toolEffects: { name: string; ok: boolean }[] = [];
  /**
   * ★★ 2026-11-25 修的 P0 真 bug：`usage` 从「覆盖」改成「**按 request 累计**」。
   *
   *   原来的写法是每收到一个 `chunk.usage` 就整块覆盖 `usage`。而 `while(true)` 的
   *   工具循环里，**每跑一轮工具就再请求一次模型** —— 一轮跑 6 轮工具 = 7 次请求，
   *   最终 `usage` 只等于**第 7 次**那一次的量，前面 6 次的钱全部蒸发。
   *   `recordCost()` 和 `bumpSessionStats()` 读的都是它 → 成本面板系统性偏低。
   *
   *   ★★ 但不能无脑 `+=`（吉米奈 2026-11-25 第三轮指出的）：
   *     ① 有的供应商在**同一个流里**发多次 usage 帧，逐帧累加会 double；
   *     ② `truncations` 要记的是「**被掐断那一轮**输出了多少」，累加之后会读到累计值。
   *
   *   所以拆成两层：
   *     · `roundUsage` —— **单次 request 内覆盖**（同一流的重复帧以后到的为准）
   *     · `usage`      —— **每次 request 结束累加一次**（这才是整个 turn 的真实消耗）
   */
  let usage: Usage | null = null;
  const hopUsages: HopUsage[] = [];
  let streamDebug: import('../providers/types.js').StreamDebug | null = null;
  let status: TurnResult['status'] = 'done';
  let error: TurnResult['error'];
  let selfHealed: string | undefined;
  const truncations: { finish: string; tokensOut: number; round: number }[] = [];
  const badArgCalls: { name: string; chars: number }[] = [];

  const adapter = adapterFor(providerRow.kind);
  const toolBudget = readToolBudget();
  const baseToolRounds = opts.maxToolRounds ?? toolBudget.toolRounds;
  let budgetExhausted = false;
  let visionRejectDetail: string | undefined;
  let toolRound = 0;

  // ★ 记忆工具：按 capability 三档决定给不给（DESIGN §2.8）
  //   native → function calling；text-protocol → prompt 里教它输出 <tool>；
  //   none → 一个都不给，只当纯聊天（L3 注入/摘要/检索都是服务端做的）
  const toolMode = caps.tools;
  const viewImageReady = visionCfg.mode !== 'off';
  const fileBudget = new TurnBudget(toolBudget);
  /**
   * ★ v0.18.2：跨 agent 交接。A 往发布区写文件 → turn 结束时落一条 `system_note`，
   *   同群的 B 才「知道有东西」。收集在这个 turn 上，flush 在落库之后（只发一条）。
   */
  const handoff = createHandoff(agent.id, chat.id, sessionId);
  /** 这一轮要真正发出去的文件（turn 级：三态判据和落消息都要看它） */
  const sentFiles: { path: string; name: string; mime: string; bytes: number; data: Buffer }[] = [];
  /** ★ v1.20.0：这一轮通过 generate_image 产出的图片（计入 visibleOutput / delivered） */
  const generatedImages: { msgId: string; blob: string; name: string; modelKey: string }[] = [];
  /** ★ v1.20.0：本轮对话各跳的日预算预占 lease（落账后统一释放） */
  const chatLeases: BudgetLease[] = [];
  const { allTools, toolsForNative } = buildTurnTools({ agent, toolMode, viewImageReady });
  /**
   * ★★ 2026-11-26：原生 tool role 回灌是否可用。
   *
   *   三个条件缺一不可：
   *     ① adapter 声明认（`caps.nativeToolRole`）—— 不认的（ollama）继续走文本回灌；
   *     ② 这一轮真的给了原生工具（`toolsForNative`）—— text-protocol 模式没有 tool_calls 可回；
   *     ③ provider 没有在 `extra` 里显式关掉（`nativeToolRole === false`）——
   *        留给「兼容端点说自己认、实际 400」的情况，用户能自己关。
   */
  /**
   * ★ provider 的 `extra` 里塞 `{"nativeToolRole": false}` 可以**逐家关掉**原生回灌。
   *   留给「兼容端点说自己认标准协议、实际 400」的情况 —— 那时用户不用等我们发版。
   */
  const provRowsNativeDisabled = providerRow.extra?.nativeToolRole === false;
  const useNativeToolRole = !!caps.nativeToolRole && !!toolsForNative && !provRowsNativeDisabled;
  /** 本轮搜索预算（DESIGN §23.8：超了返回错误给模型，不许抛） */
  const searchBudget = { used: 0, max: readSearchConfig().maxCallsPerTurn };
  const textProtocolHint =
    toolMode === 'text-protocol' && allTools.length
      ? [
          '',
          '## 工具（文本协议）',
          '你不能调用 function，需要操作时在回复里写：',
          '<tool>{"name":"memory_insert","args":{"text":"…","tags":["…"]}}</tool>',
          '<tool>{"name":"web_search","args":{"query":"…"}}</tool>',
          '可用工具：' + allTools.map((t) => t.name).join('、'),
          '工具调用会被服务端摘掉，用户看不到；请把结果当作已经发生。',
        ].join('\n')
      : '';
  if (textProtocolHint) {
    appendSystemDynamic(ctx.messages[0]!, textProtocolHint);
  }

  const loopDeps: TurnLoopDeps = {
    opts,
    chat,
    agent,
    sessionId,
    roundToken,
    msgId,
    adapter,
    providerRow,
    choice,
    altKey,
    params,
    toolMode,
    toolsForNative,
    useNativeToolRole,
    residueRecover: providerRow.extra?.residueRecover === true,
    baseToolRounds,
    fileBudget,
    handoff,
    searchBudget,
    hasImageTurn,
    visionCfg,
    visionDecision,
    visionPlan,
    viewState,
    inContextImages,
    controller,
    buildCtx,
    markTurn,
  };
  const loopState: TurnLoopState = {
    ctx,
    model,
    caps,
    requestParams,
    folded,
    latchedFlag,
    runtimeFallback,
    visionPrepareFailed,
    visionRejectDetail,
    text,
    spoken,
    spokenBreaks,
    toolsAfterSegment,
    pendingToolsBeforeFirst,
    reasoning,
    thoughtAll,
    toolEffects,
    usage,
    hopUsages,
    streamDebug,
    truncations,
    badArgCalls,
    reviewed,
    sentFiles,
    generatedImages,
    chatLeases,
    dailyBudgetExceeded: null,
    toolRound,
    budgetExhausted,
    selfHealed,
    residueRecoverTrace: null,
  };

  try {
    await runToolLoop(loopDeps, loopState);
  } catch (e) {
    const err = e as ProviderError & { name?: string };
    if (controller.signal.aborted) {
      status = timedOut ? 'error' : 'aborted';
      if (timedOut) error = { code: 'TIMEOUT', message: `单 turn 超时（${Math.round(timeoutMs / 1000)}s）` };
    } else if (err.code === 'ABORTED' || err.name === 'AbortError') {
      status = 'aborted';
    } else {
      status = 'error';
      /**
       * ★ 2026-11-23 修：`ProviderError.detail` 里本来就有供应商的原文（adapter 抓了 800 字），
       *   但以前这里只把 `code + message` 写进气泡，于是用户看到的永远是「provider 返回 400」——
       *   到底 400 是因为不支持图片、参数不合法还是内容被拒，全被吞了。
       *   现在：detail 进 `body.error.detail`（完整 800 字），气泡里也带前 300 字。
       */
      const detail = (e as { detail?: string }).detail;
      const retryAfterMidnightSec = (e as { retryAfterMidnightSec?: number }).retryAfterMidnightSec;
      error = {
        code: err.code ?? 'ERROR',
        message: err.message,
        ...(detail ? { detail: detail.slice(0, 800) } : {}),
        ...(typeof retryAfterMidnightSec === 'number' ? { retryAfterMidnightSec } : {}),
      };
      /**
       * ★★★ v0.21.18（评审 P2-R2）：占位句**不再塞进 `body.text`**，单独落 `error.note`。
       *
       *   以前的形状：这一跳一个字都没吐 → `text='（生成失败：…）'`（让人看见，没错），
       *   但 v0.21.17 加了「把整轮说过的话拼成正文」之后，它会被拼在**中间**：
       *     `body.text = "我说的话\n\n（生成失败：TIMEOUT 单 turn 超时（60s））"`
       *   于是：
       *     · `continuepoint.realProducedText()` 只认 `startsWith`，剥不掉 → `error.chars` 把
       *       40~300 字的服务端文案算成「模型真写出来的字」；
       *     · 续写把这段当「你上一条的结尾」贴回 prompt，模型看到自己「写过」一句假话；
       *     · 摘要/导出/FTS 也把服务端文案当正文收进去。
       *   现在正文只放模型真说的话；给人看的那句在 `error.note`，气泡照旧显示。
       */
      if (!loopState.text) {
        error = {
          ...error,
          note: `（生成失败：${err.code ?? 'ERROR'} ${err.message}${detail ? ` — ${detail.replace(/\s+/g, ' ').slice(0, 300)}` : ''}）`,
        };
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
    /**
     * ★★ v0.21.18：**必须摘掉自己那条**（评审 P1-2）。
     *
     *   以前只 `set` 从不 `delete`，于是每轮泄漏一个 AbortController + msgId：
     *     · 长跑进程的 Map 只进不出（soak 里看不出来，但它是无界的）；
     *     · `abortTurn()` 对**早已完成**的消息也查得到死 controller → 返回 true，
     *       UI 收到「已停止」，实际什么也没停。
     *   带一次身份比对：万一以后有人让重试/续写复用同一个 msgId，
     *   旧 turn 的 finally 就不会把新 turn 的条目删掉（今天两条路都是新建 newId，属保险）。
     */
    if (activeTurns.get(msgId)?.controller === controller) activeTurns.delete(msgId);
    /** ★ v1.9.3：计时起点也摘掉 —— 同上，Map 只进不出就是泄漏；这里不需要身份比对（每轮一个新 msgId） */
    turnStarts.delete(msgId);
    emit({ t: 'typing', chatId: chat.id, agentId: agent.id, on: false });
    emit({ t: 'presence', agentId: agent.id, state: status === 'error' ? 'error' : 'idle' });
  }
  ctx = loopState.ctx;
  model = loopState.model;
  caps = loopState.caps;
  requestParams = loopState.requestParams;
  folded = loopState.folded;
  latchedFlag = loopState.latchedFlag;
  runtimeFallback = loopState.runtimeFallback;
  visionPrepareFailed = loopState.visionPrepareFailed;
  visionRejectDetail = loopState.visionRejectDetail;
  text = loopState.text;
  pendingToolsBeforeFirst = loopState.pendingToolsBeforeFirst;
  reasoning = loopState.reasoning;
  thoughtAll = loopState.thoughtAll;
  usage = loopState.usage;
  streamDebug = loopState.streamDebug;
  toolRound = loopState.toolRound;
  budgetExhausted = loopState.budgetExhausted;
  selfHealed = loopState.selfHealed;
  const residueRecoverTrace = loopState.residueRecoverTrace ?? null;
  const loopGuard = loopState.loopGuard;

  /**
   * ★★ v0.21.17：**把这一整轮说过的话拼成正文**（工具轮之前那几段 + 最后一跳）。
   *
   *   位置是刻意选的 —— 必须在这三处**之前**，它们都该看到「整轮说了什么」：
   *     · `isPass`（下面两行）
   *     · 长回复兜底（`estimateTokens(text) > 900`）—— 判据本来就该看用户实际收到的那条消息
   *     · `textTrim` / `noText` / 三态判据 —— 见过「说了一句 + 工具后零输出」被判成 `noop_with_trace`
   *
   *   ★ 也刻意放在 `catch` **之后**：断流 / 中止 / 用户点停止都从这里落库，
   *     那些出口同样要保留已经说过的话（千问第 3 轮的 A 条）。
   *
   *   ★ `[pass]` 处理（小克 + 千问 + 猫猫三人独立指到，我原来把这句写反了）：
   *     · 最后一跳是 `[pass]` → **不拼进正文**（否则 `[pass]` 字面量会露给用户）；
   *     · 判 pass 的条件是「**spoken 为空** 且 最后一跳 pass」——
   *       先说话再 pass 不算 pass（它说过话了）；先 pass 后说话也不算（`[pass]` 段没进 spoken，
   *       但最后一跳是正文 → 不满足 `passLast`）。
   *     ★ 今天「先 pass 后说话」不判 pass 是因为合并前只剩最后一跳；合并之后如果照旧用
   *       `startsWithPass(text)`，就会因为正文以 `[pass]` 开头而**误判成 pass、把真话整段吞掉** ——
   *       这是这次改动**新引入**的误判，不是「和今天一致」，原稿写错了。
   */
  const lastJump = text;
  const passLast = startsWithPass(lastJump);
  /**
   * ★★★ v0.21.18（评审 P2-R1）：`disablePass` 这条路**不许吞字面量**。
   *
   *   `TurnOptions.disablePass` 的契约（`:84-85`）是「回了 `[pass]` 也当普通文本留档」，
   *   可合并先按 `passLast` 把最后一跳整段丢掉了，`isPass` 再被 disablePass 压成 false ——
   *   字面量没了、`body.text=''`、`turn_outcome='empty_completion'`，
   *   本该「被逼开口至少说一句」的 min_speakers 兜底退化成空气泡 + 一条假故障（delivered=false）。
   *   所以「丢最后一跳」和「判 pass」是两个判据，前者必须看 disablePass。
   */
  const dropLastJump = passLast && !opts.disablePass;
  text = [...spoken, dropLastJump ? '' : lastJump.trim()].filter(Boolean).join('\n\n');

  /**
   * ★★ v1.7.4：**工具调用残渣在这里切掉，一处管所有下游**。
   *
   *   为什么要拦（2026-12-07 现场）：走 open-design 中转的 `glm-5.3-flash`，网关没把原生调用
   *   解析成 `tool_calls`，把 GLM 模板当正文吐回来，PodChat 只认 `tool_calls` → 整段当成正话发进群
   *   （吐槽区 seq 25，`usage.tokens_out = 35`）。那 35 token 同时进了 `body.text` / L1 / 摘要 / FTS / 导出。
   *
   *   为什么放在这个位置：这里已经是「整轮正文」的唯一定稿点，而且必须在下面四件事**之前** ——
   *     · 长回复兜底（`estimateTokens(text) > 900`）：不该因为残渣多出一截就去写文件
   *     · `textTrim` / `noText` / 三态判据：残渣切空之后要能被判成 `empty_completion`
   *     · FTS / 导出 / L1：它们都读 `body.text`
   *     · `body.error.chars`（`:1570` 那处）：要数真写出来的字
   *
   *   ★ 判据与边界全在 `core/residue.ts`；这里只做接线（流那一层还有一处「命中就别再吐」，
   *     `:724` 附近的 emit）。
   *   ★ 命中时 `spoken_breaks` / `tools_after_segment` 一律不写：那两个偏移是切之前算的，
   *     留着会让前端按越界下标切段（详见下面 `turnMetaBody` 的注释）。
   */
  const residue = stripToolResidue(text);
  if (residue.cut) text = residue.text;

  /**
   * ★★ v1.9.2：连续残渣计数（进程内，按 chat + agent 记）。
   *
   * 为什么按 chat+agent：同一个网关可能只对某个模型吐模板；跨群共用一份计数
   * 会把「别的群偶发一次」也算进来，告警就变成噪音。
   * 计数是**进程内**的（重启清零，与冷却/配额同一套口径，已登记 KNOWN-ISSUES）。
   */
  const residueKey = `${opts.chat.id}:${agent.id}`;
  const residueHit = !!residue.cut || !!residueRecoverTrace;
  const residueStreak = streakAfter(residueStreakMap.get(residueKey) ?? 0, residueHit);
  if (residueHit) residueStreakMap.set(residueKey, residueStreak);
  else residueStreakMap.delete(residueKey);
  if (residueStreak === RESIDUE_ALERT_STREAK) {
    console.warn(
      `[residue] 连续 ${residueStreak} 次把工具调用当正文 chat=${opts.chat.id} agent=${agent.name}(${agent.id}) marker=${residue.cut?.marker ?? 'recovered'}`,
    );
    logResidueAudit({
      ts: Date.now(),
      op: 'residue_alert',
      chatId: opts.chat.id,
      agentId: agent.id,
      turnId: msgId,
      providerId: agent.provider_id,
      model,
      streak: residueStreak,
      ...(residue.cut?.marker ? { marker: residue.cut.marker } : {}),
    });
  }
  if (residueRecoverTrace) {
    logResidueAudit({
      ts: Date.now(),
      op: 'residue_recover',
      chatId: opts.chat.id,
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

  // ★ 落库：即使 error/aborted 也保留已产出的部分
  const isPass = !opts.disablePass && spoken.length === 0 && passLast;
  /**
   * ★ 2026-12-01：`agent_can_pass=false` 时 prompt 已经不给 `[pass]` 这一句；
   *   模型硬回时仍按 pass 折叠（不重试、不把字面量露给用户），只留 `pass_forced` 痕。
   */
  const passForbidden = chatRules(opts.chat).agent_can_pass === false;
  const forcedPass = isPass && passForbidden;
  const finalStatus: TurnResult['status'] = status === 'done' && isPass ? 'done' : status;
  const latency = Date.now() - t0;
  const finalUsage: Usage = {
    model,
    tokens_in: usage?.tokens_in ?? 0,
    tokens_out: usage?.tokens_out ?? 0,
    cached: usage?.cached ?? 0,
    ...(usage?.tokens_cache_write !== undefined ? { tokens_cache_write: usage.tokens_cache_write } : {}),
    latency_ms: latency,
    cost: hopUsages.length > 1
      ? costOfHops(hopUsages.map((h) => ({ providerId: agent.provider_id, ...h }))).cost
      : estimateCost(usage?.tokens_in ?? 0, usage?.tokens_out ?? 0, agent.provider_id, model, usage?.cached ?? 0, usage?.tokens_cache_write ?? 0),
  };

  /**
   * ★★ v0.13.2：「这一轮什么都没说」的占位消息怎么处理。
   *
   *   存量 bug（不是表情引入的）：`msgId` 是 orchestrator 预建的 queued 占位，
   *   模型只调工具、不吐文本时 `text` 是空串 → 落一条 `kind='text'` 的**空气泡**。
   *   `memory_insert` 这类也一直有这个问题，表情只是让它变成肉眼可见。
   *
   *   ★ **不删行**：`usage_json`、`body.why`、seq 连续性都挂在这条行上。
   *     删了等于把账和排查线索一起扔了（千问第七轮提醒的那条）。
   *     改成打标记 + 渲染层过滤。
   *
   *   ★★★ v0.13.4（千问第八轮第 1 条）：**布尔不够，要三态**。
   *
   *   v0.13.2 的写法是「有 trace 就留一行淡字，没有就整行不画」，
   *   于是下面两种东西在界面上完全一样：
   *     · 工具跑了、有副作用（`memory_insert`）→ 应该有痕迹
   *     · 模型返回空 completion / 工具全失败（**故障**）→ 必须看得见
   *   我一边写下「静默是多 agent 系统里最贵的体验 bug」，一边在实现里制造静默。
   *
   *   现在拆成 `turn_outcome`：
   *     pass             显式 [pass]                       → 淡字「这轮不说话」
   *     noop_with_trace  无文本 + **至少一个工具成功**       → 可折叠 trace
   *     empty_completion 无文本 + 无成功副作用 / 模型空返回  → 可见异常 + 重试入口
   */
  /**
   * ★★ v0.14（DESIGN v0.14 §8.1）：**长回复兜底**。
   *
   *   为什么不能只靠 prompt 规矩：模型不一定会自己调 `send_file`，几千字照样糊进气泡。
   *   为什么不在流式里截：已经吐给前端的字收不回来（截断/回滚都破坏体验）。
   *   所以判在 **turn 结束之后**：正文估算 > 900 token 且这轮**没有**自己发文件时，
   *   全文落 `self/replies/<ts>-<msgId>.md` + 发一张文件卡片，气泡折叠显示前 300 字。
   *
   *   ★★★ v0.21.5 修的真 bug：**兜底只该影响气泡，不该影响「这条消息是什么」**。
   *
   *   以前这里顺手把 `text` 换成了「前 300 字 + 一句（全文 N 字，已存为 path）」，
   *   于是那个 360 字的残句成了这条消息的**唯一事实来源**：
   *     · L1 上下文里模型看到自己「说到一半就停了」→ 下一轮以为自己没说完，重复说；
   *     · 摘要把它压进 L2，一条被截断的话进了长期记忆；
   *     · FTS / 导出 / 未读预览也全是残句。
   *   更糟的是那个文件链接本来就给了全文 —— 两边口径不一致，谁也不知道该信哪个。
   *
   *   现在：`text` **一个字都不动**（全文进库），只记 `trimmed` 让渲染层折叠。
   *   显示收缩是 UI 的事，不是数据的事。
   */
  let trimmedInfo: { filePath: string; chars: number; charsKept: number } | null = null;
  if (status === 'done' && !isPass && sentFiles.length === 0 && estimateTokens(text) > 900) {
    const full = text;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const rel = `self/replies/${stamp}-${msgId.slice(-6)}.md`;
    const w = writeFileOp(agent.id, rel, full, { chatId: chat.id, turnId: msgId });
    if (!isFileError(w)) {
      try {
        rememberFile({ agentId: agent.id, pathKey: w.path.toLowerCase(), display: w.path, text: full, size: w.bytes, mtime: w.mtime, hash: w.hash, encoding: 'utf-8' });
      } catch {
        /* 索引失败不影响落盘，靠启动扫描兜底 */
      }
      try {
        const { writeBlob } = await import('../media/upload.js');
        const blob = writeBlob(Buffer.from(full, 'utf8'), '.md', 'blobs');
        const fileMsgId = appendMessage({
          chatId: chat.id,
          sessionId,
          senderKind: 'agent',
          senderId: agent.id,
          kind: 'file',
          status: 'done',
          roundToken: null,
          // ★ v1.17.4（5a）：长回复兜底的 file 卡同样带写盘返回的虚拟路径
          body: { text: `${rel.split('/').pop()}`, attachments: [{ blob, name: rel.split('/').pop()!, mime: 'text/markdown', size: w.bytes, path: w.path }] } as never,
        });
        if (fileMsgId) {
          emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(fileMsgId)! });
          notifyExtMessageFinalized(fileMsgId.id);
        }
      } catch {
        /* 发卡片失败不影响「全文已落盘」这件事 */
      }
      /**
       * ★ 只记「折叠多少」，不动 text。
       *   文件卡片上面已经发过了，所以**不进 sentFiles**（否则后面的发送循环会再发一张）。
       *   三态判据那边单独看 `trimmedInfo` 也算「有可见产出」。
       */
      trimmedInfo = { filePath: w.path, chars: full.length, charsKept: TRIMMED_PREVIEW_CHARS };
    }
  }

  const textTrim = String(text ?? '').trim();
  const noText = !textTrim;
  /**
   * ★★ v0.14（DESIGN v0.14 §8.3）：三态判据是**并集**，不是替换。
   *
   *   本轮做了两件事：
   *   ① 补上「可见产出」这一类 —— 只发表情 / 只发文件也是产出，不该判成故障；
   *   ② **但不撤掉「成功副作用」** —— 只 `memory_insert`、只 `write_file`（没发）的轮，
   *      写成功了却报「没返回内容」+ 重试入口，就是「把成功报成故障」。
   *      （千问第四轮抓的就是这个：我 v0.13.4 的文档把判据写成了替换。）
   */
  const visibleOutput = sentFiles.length > 0 || generatedImages.length > 0 || !!trimmedInfo;
  /** 这轮真的干成了事的工具（**包括** send_file：它是可见产出，走并集那一半） */
  const succeededTools = [...new Set(toolEffects.filter((e) => e.ok).map((e) => e.name))];
  const failedTools = [...new Set(toolEffects.filter((e) => !e.ok).map((e) => e.name))];
  let outcome: TurnOutcome | undefined;
  if (isPass) outcome = 'pass';
  else if (status === 'done' && noText) outcome = succeededTools.length > 0 || visibleOutput ? 'noop_with_trace' : 'empty_completion';

  /**
   * ★★ v1.1：**落库前把「末跳」的思考并进来**。
   *
   *   上面三处（工具回灌 / 预算提示 / 催正文）只覆盖**中间跳**。末跳的 `reasoning`
   *   从来没进过 `thoughtAll` —— 而**单跳回复**（一次调用就说话、不经工具）和
   *   **工具后的最后一跳**的思考全在 `reasoning` 里。
   *   不并的话，恰恰是「最该看的那段」被丢了（猫猫 / 小克第 3 轮双双指出）。
   *
   *   ★ 顺序：先并、再截 —— 末跳往往是结论所在的思考，不该被前面的内容挤掉太多；
   *     但截断规则与中间跳一致（硬上限 `REASONING_KEEP_CHARS`）。
   */
  if (reasoning.trim()) {
    thoughtAll = thoughtAll ? `${thoughtAll}\n\n${reasoning}` : reasoning;
  }
  const thoughtKept = thoughtAll.slice(0, REASONING_KEEP_CHARS);
  const thoughtTruncated = thoughtAll.length > REASONING_KEEP_CHARS;

  const turnMetaBody: Record<string, unknown> = {
    text: outcome === 'empty_completion' || outcome === 'noop_with_trace' ? '' : text || '',
    /**
     * ★★ v1.1：思考不再只写「最后一跳」（更不该被清空），而是**整轮累计**。
     *   ★ 空串时写 `undefined`（不是 `''`）—— 前端按「字段不存在」处理，
     *     否则会渲染出一个「点开是空的」按钮。阴性对照断言就靠这个。
     */
    reasoning: thoughtKept ? (thoughtTruncated ? `${thoughtKept}\n…（思考过长，已截断）` : thoughtKept) : undefined,
    /**
     * ★★ v1.1：每一跳结束时的**拼接后字符偏移**（UTF-16 code unit）。
     *   前端用它把正文切段，画「发言 → 工具 → 再发言」之间的间隔线。
     *   ★ 只在**真的多段**（≥ 2 处发言）时写 —— 单段不需要切，写了也是噪音。
     * ★★ v1.7.4：残渣命中时**一律不写** —— 偏移是切之前算的，正文被切短之后这些下标越界，
     *   前端按 `slice` 切段会得到空段 / 错位。宁可这一条不画间隔线，也不画错。
     */
    spoken_breaks: !residue.cut && spokenBreaks.length >= 2 ? spokenBreaks : undefined,
    /**
     * ★★ v1.2（DESIGN-20261203-v1.2 §3.1）：**每一刀之后调了哪些工具**（含重复，按调用顺序）。
     *
     *   ★ 门槛和 `spoken_breaks` **完全一致**（`>= 2`）：没有切点就没有间隔线，
     *     也就不需要工具标注。两字段同进同出，长度恒等（`tools_after_segment.length === spoken_breaks.length`）。
     *   ★ 整轮只有一段（或零段）时一起是 `undefined` —— 前端按 `undefined` 走老文案。
     */
    tools_after_segment: !residue.cut && spokenBreaks.length >= 2 ? toolsAfterSegment : undefined,
    /**
     * ★★ v1.7.4：**残渣留痕**（只在命中时出现）。
     *
     *   给排查看：命中哪个 marker、丢了多少字、切点附近 120 字。
     *   ★ 不进渲染、不进 L1、不进摘要；`dto.ts` 的列表档 `compactBody` 会把它丢掉（只留详情档），
     *     所以消息列表接口的体积不涨。
     *   ★ 这种轮次正文可能是空串 —— 那是**真的**什么都没说，不是静默失败：
     *     `turn_outcome` 会落到 `empty_completion`（有工具成功则 `noop_with_trace`），界面有重试入口。
     */
    tool_residue: residue.cut
      ? {
          marker: residue.cut.marker,
          dropped: residue.cut.dropped,
          preview: residue.cut.preview,
          // ★ v1.9.2：连续第几次（跨阈值那响另带 alert，界面上可以据此给一次提示）
          streak: residueStreak,
          alert: residueStreak >= RESIDUE_ALERT_STREAK ? true : undefined,
          ...(residueRecoverTrace ? { recovered: residueRecoverTrace } : {}),
        }
      : residueRecoverTrace
        ? {
            streak: residueStreak,
            alert: residueStreak >= RESIDUE_ALERT_STREAK ? true : undefined,
            recovered: residueRecoverTrace,
          }
        : undefined,
    ...(loopGuard ? { loop_guard: loopGuard } : {}),
  };
  /**
   * ★★ v0.21.5：失败也要落进 `body`，而且要带「已经说到哪儿了」。
   *
   *   以前失败只在 WS 的 `message_status.reason` 里带一句 message，**没进库**：
   *   刷新一下、换个窗口、重启服务，就只剩气泡上一句「生成失败」——
   *   断流断在 1280 字和断在 0 字，事后完全分不出来，用户也没法判断要不要点恢复。
   */
  if (error) {
    /**
     * ★★ v0.21.5：`chars` 要数**模型真写出来的字**，不是 `body.text` 的长度。
     *   零输出的失败会在 text 里放一句「（生成失败：CODE …）」当给人看的占位，
     *   把那句算进去会让「一个字都没出来」显示成「断在第 69 字」，续写按钮还会误开。
     */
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
  /**
   * ★ v0.19 模型档位留痕：这条回复到底用了哪档、实际哪个模型、为什么回退。
   *   ★ 只有 alt/回退才值得写；primary 且无回退时不写（与 v0.18.2 的消息体保持一致）。
   */
  if (choice.tier === 'alt' || tierFallback || runtimeFallback) {
    turnMetaBody.tier = {
      tier: choice.tier,
      model,
      ...(tierFallback ? { fallback: tierFallback } : {}),
      ...(runtimeFallback ? { runtime_fallback: runtimeFallback } : {}),
      ...(latchedFlag ? { latched: true } : {}),
      /**
       * ★ v0.21.9：**生效的思考档**。
       *   同模型省电档生效时，模型名和主档一模一样 —— 气泡上只有「省电档」三个字，
       *   用户看不出思考到底降没降。所以把真正发出去的那个值写出来。
       *   ★ 折回主档时不写（那就是主档的值，写了反而误导）。
       */
      ...(useAltReasoning && effectiveReasoning ? { reasoning: effectiveReasoning } : {}),
    };
  }
  /** ★ v0.14.8：被「工具跑完但只给思考」催过一次 —— 留痕，方便断言/排查（不是故障标记） */
  if (selfHealed) turnMetaBody.self_healed = selfHealed;
  /**
   * ★★ v0.21.14：这一轮的识图事实 —— **判据从「带过图」改成「窗口里有图」**。
   *
   *   以前是 `if (hasImageTurn && visionPlan)`：图滑出上下文后 `hasImageTurn=false`，
   *   **整块字段一个字都不写**，连 `dropped[].reason` 都没有。于是「用户记得发过、
   *   agent 说没拿到、库里图还在」三边都对，花了半小时才查清 —— 这就是那个静默点。
   *
   *   新判据 `windowHasImages || outOfContext.length`：
   *     · 窗口里有图（哪怕只要一个占位）→ 必须写；
   *     · 本轮发生过重看（`view_image`，§B）→ 也要写：那时 `windowHasImages` 可能是 false。
   *   阴性对照（验收要照这个写）：**没图的追问不产生任何 `vision` 字段**。
   */
  if (windowHasImages || outOfContext.length) {
    const fallbacks = new Set<string>();
    if (visionDecision.fallback) fallbacks.add(visionDecision.fallback);
    for (const d of visionPlan?.dropped ?? []) fallbacks.add(d.reason);
    for (const _ of outOfContext) fallbacks.add('out_of_context');
    if (visionPrepareFailed > 0) fallbacks.add('vlm_failed');
    const seen = new Set<string>();
    let described = 0;
    for (const item of [
      ...(visionPlan?.images ?? []).map((x) => ({ msgId: x.msgId, imageIndex: x.imageIndex })),
      ...(visionPlan?.dropped ?? []),
      ...outOfContext,
    ]) {
      const key = `${item.msgId}#${item.imageIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const desc = (getMessage(item.msgId)?.body.imageText?.[item.imageIndex] ?? '').trim();
      if (desc) described += 1;
    }
    turnMetaBody.vision = {
      mode: visionCfg.mode,
      effective: visionDecision.effective,
      images: visionPlan?.images.length ?? 0,
      /**
       * ★ `out_of_context` 的那些**也进 `dropped`**：它们就是「本轮没带上的图」，
       *   只是原因不是限额、而是滑出了窗口。分开记反而让面板要读两处。
       */
      dropped: [...(visionPlan?.dropped ?? []), ...outOfContext.map((x) => ({ ...x, reason: 'out_of_context' as const }))].slice(0, 20),
      described,
      bytes: visionPlan?.bytes ?? 0,
      base64Bytes: visionPlan?.base64Bytes ?? 0,
      est_tokens: (visionPlan?.images.length ?? 0) * 1200,
      ...(fallbacks.size ? { fallbacks: [...fallbacks] } : {}),
      ...(visionRejectDetail ? { error: visionRejectDetail } : {}),
    };
  }
  /**
   * ★★ v0.21.14：本轮 `view_image` 的重看流水（**动作**，不是降级原因 —— 别塞 `VisionDropReason`）。
   *   ★ 判据要单独加：跨 session 重看时 `windowHasImages` 可能是 false，
   *     上面那块根本不进 —— 那样 `reviewed` 会被整块丢掉（猫猫评审抓的）。
   */
  if (reviewed.length) {
    const base = (turnMetaBody.vision as Record<string, unknown> | undefined) ?? {
      mode: visionCfg.mode,
      effective: visionDecision.effective,
      images: visionPlan?.images.length ?? 0,
      dropped: [],
      described: 0,
    };
    (base as Record<string, unknown>).reviewed = reviewed.slice(0, 10);
    turnMetaBody.vision = base;
  }
  if (videoAudit) turnMetaBody.video = videoAudit;
  if (outcome) turnMetaBody.turn_outcome = outcome;
  if (forcedPass) {
    turnMetaBody.pass_forced = true;
  }
  if (trimmedInfo) turnMetaBody.trimmed = trimmedInfo;
  /**
   * ★ v0.15.1：把「这一轮被截断」写进库，界面上也标出来。
   *   ★ 三种情况都要记：
   *     ① 正文吐到一半被截断（有字但不完整）
   *     ② 截断导致 tool_call 参数断在半截（本轮最坑的那种）
   *     ③ 空正文 + 截断（以前会被判成「模型不想说」）
   */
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
  if (outcome === 'noop_with_trace') {
    const parts: string[] = [];
    if (sentFiles.length) parts.push(`发了 ${sentFiles.map((f) => f.name).join('、')}`);
    if (generatedImages.length) parts.push(`生成了 ${generatedImages.length} 张图片`);
    if (succeededTools.length) parts.push(`调用了 ${succeededTools.join('、')}`);
    // ★ v0.14.8：催过一次仍然空 —— 把「催过」写进痕迹，别让人以为没试过
    turnMetaBody.trace =
      `这轮没说话，但${parts.join('；')}` +
      `${budgetExhausted ? '（工具轮数用完，模型还想继续调，已提示它直接回答）' : ''}` +
      `${selfHealed ? '（已催过一次要正文，模型仍然没给）' : ''}`;
  } else if (outcome === 'empty_completion') {
    /**
     * ★★ v1.3.0：**空回复必须带上「等了多久、吐了多少 token」**。
     *
     * 12-03 21:41 那条只写了「模型返回了空内容」，而实际 `latency_ms=163157`、`tokens_out=0`。
     * 「秒回空」和「跑两分半空」是**完全不同的两种毛病**：
     *   · 秒回空 → 请求/鉴权/参数层面被拒
     *   · 两分半空 → 上游接了、跑完了、但什么都没给
     * 不带这两个数，下次还是分不出来（评审 3/3 要求）。
     */
    const spent = `${(latency / 1000).toFixed(1)}s`;
    const zeroHint = '（等待 ' + spent + '，输出 ' + (usage?.tokens_out ?? 0) + ' token，输入 ' + (usage?.tokens_in ?? 0) + ' token）';
    turnMetaBody.trace = truncations.length
      ? `这轮没有产出：输出撞到上限被截断（finish=${truncations[0]!.finish}，tokens_out=${truncations[truncations.length - 1]!.tokensOut}）——不是模型不想说话`
      : failedTools.length
        ? `这轮没有产出：工具都失败了（${failedTools.join('、')}）${zeroHint}`
        : `这轮没有产出：模型返回了空内容${zeroHint}`;

    /**
     * ★★ v1.3.0：**无闸门，一律写**（评审 3/3 否决了我原来的 30s 闸门）。
     *
     *   理由：超时走 `status=error` 根本不进这个分支；空回复本来就少；
     *   且 compact DTO 会剥掉 `raw_tail`，碰不到 `/messages` 的体积。
     *   留 30s 闸门反而会漏掉最该存的「30~60s 卡死」，和目标自相矛盾。
     *
     * ★ 8 KB 上限在 adapter 侧已经卡死（`DEBUG_MAX_CHARS`），这里不再二次截断。
     */
    if (streamDebug) {
      turnMetaBody.raw_tail = {
        ...streamDebug,
        /** 人话摘要放最前，debug 面板第一眼就能看到结论 */
        summary: describeStreamDebug(streamDebug),
      };
    }
  } else if (outcome === 'pass') {
    turnMetaBody.trace = forcedPass
      ? '模型回了 [pass]，但本群 agent_can_pass=false；已按「这轮不说话」折叠。'
      : '这轮选择不说话';
  }
  if (residueRecoverTrace?.outcome === 'downgraded') {
    const downgradeHint = `残渣恢复回灌被网关拒绝（HTTP ${residueRecoverTrace.httpStatus ?? 400}），已切净留痕，未重试`;
    turnMetaBody.trace = turnMetaBody.trace ? `${turnMetaBody.trace}（${downgradeHint}）` : downgradeHint;
  }
  if (loopState.dailyBudgetExceeded && status === 'done') {
    const bHint = `日预算已达上限（${loopState.dailyBudgetExceeded.message}，约 ${Math.ceil(loopState.dailyBudgetExceeded.retryAfterMidnightSec / 60)} 分钟后重置），已保留本轮已产出内容并提前结束`;
    turnMetaBody.trace = turnMetaBody.trace ? `${turnMetaBody.trace}（${bHint}）` : bHint;
  }

  /**
   * ★★ v0.22：**内联表情的记账**（`send_sticker` 删掉之后，use 数就靠这里）。
   *
   *   为什么要记：`uses` 决定设置页那行「用过 N 次」，也是**没排过序时**模型清单
   *   固定位（`selectWindowParts` 的 pinned）的依据。删了工具没人记，这个数就永远是 0。
   *
   *   ★ 只记 **agent 自己**的正文：用户点面板发的那条走 `/api/stickers/:id/use`，
   *     已经在 `orchestrator` 记过一次，这里再记就是双份。
   *   ★ 记账口径**比渲染层宽**（评审三人认下的）：这里只排除「后面紧跟 `(`」的链接，
   *     代码块里的 `[标签]` 会被多记一次。只影响计数，不影响任何正文或命中。
   *   ★ 失败 / 中断的轮也记：模型可能已经把表情写出来了，图也在气泡上（正文截断但那段在）。
   *   ★ 记账失败绝不能拖垮整轮 —— 包在 try 里，只是这次少记一次。
   */
  try {
    const refs = findStickerRefsInText(text, agent.id);
    if (refs.length > 0) {
      for (const r of refs) bumpStickerUse(r.id);
      turnMetaBody.sticker_uses = refs.map((r) => r.label);
    }
  } catch {
    /* 表情库坏了不该影响这一轮的正文落库 */
  }

  updateMessageBody(msgId, turnMetaBody as never, finalUsage);
  updateMessageStatus(msgId, finalStatus === 'aborted' ? 'aborted' : finalStatus === 'error' ? 'error' : 'done');
  /**
   * ★ v0.18.2：交接 note 在**本轮消息落库之后** flush —— 时间线上「回复 → 系统提示」，
   *   而且整轮只发一条（同 turn 多个发布合并）。失败不拖垮整轮。
   */
  try {
    const flushed = handoff.flush();
    if (flushed.written && flushed.messageId) {
      const nm = getMessage(flushed.messageId);
      if (nm) emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(nm)! });
    }
  } catch {
    /* 交接通知失败不影响这一轮 */
  }
  bumpSessionStats(sessionId, finalUsage);
  // ★ 成本账本（DESIGN §14 P3）：按天/按模型/按种类聚合靠它，session.stats_json 只管「本会话」
  //   ★ 这里**故意不传 cost**：让 recordCost 自己按价目算。
  //     传 estimateCost() 的返回值（没配价时是 0）会被当成「已知花费 0 元」，
  //     于是 unpriced 标记永远不出现，面板会把「算不出来」显示成「免费」——实测踩到。
  try {
    recordCost({
      kind: 'chat',
      chatId: chat.id,
      sessionId,
      providerId: agent.provider_id,
      modelId: model,
      tokensIn: finalUsage.tokens_in,
      tokensOut: finalUsage.tokens_out,
      tokensCached: finalUsage.cached,
      tokensCacheWrite: finalUsage.tokens_cache_write ?? 0,
      detail: isPass
        ? 'pass（gate 未拦，agent 自己放弃）'
        : hopUsages.length > 1
          ? `hops=${hopUsages.length} tin=[${hopUsages.map((h) => h.tokensIn).join(',')}]`
          : null,
      // ★ v1.9.0：多跳按跳定档（不传 cost，保住 unpriced 语义）
      hops: hopUsages.length > 1 ? hopUsages.map((h) => ({ providerId: agent.provider_id, ...h })) : undefined,
      triggerSource: opts.triggerSource ?? 'user',
    });
  } finally {
    for (const lease of chatLeases) {
      await lease.release();
    }
  }
  if (isPass) {
    // pass 是独立 kind（DESIGN §7.2 b）：改 kind 并从 FTS 摘掉
    changeMessageKind(msgId, 'pass');
  } else if (text || sentFiles.length > 0 || generatedImages.length > 0) {
    /**
     * ★ v0.14：算「发言」的判据是 **delivered** = 有正文 ∪ 发了表情 ∪ 发了文件。
     *   以前只有 `text` —— 让它写份报告、它 write_file + send_file 不吐字时，
     *   冷却和 LRU 会当成「这个 agent 没说话」，跟用户实际看到的相反。
     *   （只 write_file 没发的、只 memory_insert 的，不算发言。）
     */
    touchAgentSpoke(agent.id);
  }

  // ★ 「它为什么这么说」（DESIGN §8.7）：把本轮装配的段拆分 / 命中的记忆 / 三层用量挂到这条回复上。
  //   非 pass 才挂（pass 不进记忆管线，挂上去反而污染审计）。
  if (!isPass && ctx.injected.memories.length >= 0) {
    const why: WhyInjected = {
      at: Date.now(),
      sessionId,
      segments: ctx.stats,
      budget: ctx.budget,
      memories: ctx.injected.memories,
      tiers: ctx.tiers,
      /** ★ v0.13.4：表情清单的 epoch 快照（seq / 指纹 / 固定位构成） */
      epoch: ctx.stickerEpoch,
    };
    const cur = getMessage(msgId);
    if (cur) updateMessageBody(msgId, { ...cur.body, why }, cur.usage);
  }
  notifyExtMessageFinalized(msgId);

  const msg = getMessage(msgId);
  if (msg) {
    // ★ 把本轮的上下文统计写进 session.stats_json.ctxLast，debug 面板从那里读
    const { patchSessionStats } = await import('./repo.js');
    /**
     * ★ v0.11：**把静态段的正文也存下来**（截到 6000 字）。
     *
     *   以前这里只存 `segments: [{name, tokens}]` —— 有 token 数、没有内容。
     *   于是「它到底看到了什么」这个问题在 debug 面板里只能看到「static: 312 tokens」，
     *   而验收里想断言「静态段里是不是新名字」也拿不到东西
     *   （第一版验收就因此写了条恒假的断言，见 accept-user-profile 的注释）。
     *
     *   这不只是给测试开的口子：调试 prompt 的时候，
     *   能看见真正的静态段是省时间最多的一件事（人设重复注入那种 bug 就是这么看出来的）。
     */
    const staticText = ctx.staticText ?? '';
    patchSessionStats(sessionId, {
      ctxLast: {
        msgId,
        at: Date.now(),
        segments: ctx.stats,
        budget: ctx.budget,
        agentId: agent.id,
        model,
        staticText: staticText.slice(0, 6000),
        /** ★ v0.13.2：每一块的 hash —— 缓存掉了的时候一眼看出是哪段变的 */
        segmentHashes: ctx.segmentHashes,
        /**
         * ★★ 2026-11-26：骨架段（memory + rules）的字数与被砍条数。
         *   尺子换了对象（只量系统写的提示词），验收要能读到它 —— 见 `context.ts` 的
         *   `SKELETON_MAX_CHARS` 和 `accept-memory-rules` 里那三条断言。
         */
        skeletonChars: ctx.skeletonChars ?? 0,
        skeletonDropped: ctx.skeletonDropped ?? 0,
      },
    });
    emit({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(msg)! });
  }
  emit({
    t: 'message_status',
    chatId: chat.id,
    msgId,
    status: finalStatus === 'aborted' ? 'aborted' : finalStatus === 'error' ? 'error' : 'done',
    reason: error?.message,
  });
  emit({ t: 'stream_end', chatId: chat.id, msgId, usage: finalUsage });

  const pass = isPass;
  /**
   * ★★ 2026-11-26：把「到底发出去了没有」透给调用方（`max_speaks_per_agent` 数它）。
   *
   *   判据和上面 `delivered` 那条注释同一把尺子，**并且**要求这一轮没有把东西判成失败：
   *     · pass            → 不算（它主动不说）
   *     · 报错但留了半截  → **算**（用户真的看到了字，也真的占了发言位）
   *     · 报错且零输出    → 不算
   *
   *   ★ 半截那段是 11-24 拍板保留的行为（断流不重跑、保留已写出来的字），
   *     所以它得算一次发言，否则同一个人会被反复重抽。
   */
  const delivered = !isPass && (!!text.trim() || sentFiles.length > 0 || generatedImages.length > 0 || !!trimmedInfo);
  return {
    ok: status === 'done' && !error,
    status: finalStatus,
    text,
    usage: finalUsage,
    pass,
    error,
    ...(loopState.dailyBudgetExceeded ? { dailyBudgetExceeded: loopState.dailyBudgetExceeded } : {}),
    delivered,
    contextStats: { segments: ctx.stats, budget: ctx.budget },
  };
}

function safeJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {};
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * ★★ v0.21.14：前 N 个 user turn 的 roundToken —— 图「活几轮」的窗口。
 *
 *   两个都改了，都有实测依据：
 *   ① **加 `sessionId`**：以前按 chat 往回找，新会话 / 分叉的第一轮会把**别的会话**
 *      上一个 user turn 的图算成候选（违背 v0.6.1「新会话从空上下文开始」）。
 *      现状是静默；差集上线后会变成「新会话里冒出旧会话的图占位」——那是新 bug，不是修复。
 *   ② **不用 `lastN(chatId, 30)`**：那是按**消息条数**取的，6 人群聊两三轮就顶爆 30 条，
 *      第三个 user turn 直接被挤丢。实测 14 个活跃会话里 **2 个**已经踩到（≥36 条）。
 *      改成用 SQL 直接按 session 取最近的 user 消息，只受 `LIMIT` 影响、不受条数窗口影响。
 *
 *   @param turns `vision.config.windowTurns`：0 = 只当前轮 / 1 = 再往前一个 / 2 = 再往前两个
 */
function findPrevUserRoundTokens(chatId: string, currentRoundToken: string, turns: number, sessionId?: string): string[] {
  const want = Math.max(0, Math.min(2, Math.floor(turns)));
  if (want === 0) return [];
  try {
    const where = ["chat_id = ?", 'deleted = 0', "sender_kind = 'user'", "kind <> 'pass'"];
    const params: unknown[] = [chatId];
    if (sessionId) {
      where.push('session_id = ?');
      params.push(sessionId);
    }
    // ★ 多取一些再按 round_token 去重：同一个 turn 里可能有多条 user 消息（连发）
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

/** 粗略成本估算（price 在 models 表里；没配价时返回 0 且账本标 unpriced，面板会提示「未配价」） */
function estimateCost(
  tokensIn: number,
  tokensOut: number,
  providerId: string | null,
  modelId: string | null,
  cached = 0,
  cacheWrite = 0,
): number {
  // ★ v0.6：接上真实价目（元/百万 token）。以前这里直接 return 0 ——
  //   数据一直在采、面板一直算不出钱，等于「烧不烧钱看不见」。
  //   没配价时返回 0，但账本里会标 unpriced，不假装是免费。
  // ★ v0.6.1：把缓存命中的 token 一起传进去分开计价（3S 就是吃 cache 的，
  //   按普通价算会系统性高估，详见 core/cost.ts 的 costOf 注释）。
  // ★ v0.19：按**实际模型**算（省电档不能按主档单价记账）。
  const c = costForCall(providerId, modelId, tokensIn, tokensOut, { cached, cacheWrite });
  return c ?? 0;
}

export function newRoundToken(): string {
  return ulid();
}

export type { Message, StreamChunk };
