// DTO 映射：REST 与 WS 必须发同一种结构（camelCase），否则前端要么两套解析要么静默丢事件
//
// Created by Zhili
// Executive Produced by June
import { chatFlags, chatRules, getAgent, getChatRulesRev, getRulesEpoch, listMembers } from './repo.js';
import { getExtPresence } from './ext-presence.js';
import type { Agent, Chat, LastMessagePreview, Message, ProviderSafe } from './types.js';

export interface MessageDto {
  id: string;
  chatId: string;
  sessionId: string;
  seq: number;
  senderKind: 'user' | 'agent' | 'system';
  senderId: string | null;
  kind: string;
  status: string;
  attemptIdx: number;
  roundToken: string | null;
  body: {
    text: string;
    reasoning?: string;
    replyTo?: string | null;
    parentMsgId?: string;
    parentAttachSlot?: 'before_tools' | 'after_tools';
    mentions?: string[];
    attachments?: unknown[];
    /** 识图描述（DESIGN §22）：和 text 并列，前端气泡要显示它 */
    imageText?: string[];
    /**
     * ★ v0.13.4：这一轮的产出状态（三态）。`pass` / `noop_with_trace` / `empty_completion`。
     *   ★ 一定要透传：渲染层靠它区分「主动不说」和「坏了」，缺了它前端就只能看见空白。
     */
    turn_outcome?: 'pass' | 'noop_with_trace' | 'empty_completion';
    /** 人话痕迹（三态里后两种才有） */
    trace?: string;
    /**
     * ★★ v0.21.5：长回复折叠信息。**正文本身是全文**，这个字段只告诉渲染层「默认折到第几字」。
     *   以前服务端直接把正文换成 300 字残句，上下文/摘要/导出全吃到残句。
     */
    trimmed?: { filePath: string; chars: number; charsKept: number };
    /** ★ v0.21.5：失败原因（含「已经说到第几字」），断流和零输出要能分开 */
    error?: { code: string; message: string; detail?: string; chars?: number; partial?: boolean };
    /** ★ v0.21.5：输出被上限截断（finish_reason=length） */
    truncated?: Record<string, unknown>;
    /** ★ v0.21.5：工具调用参数坏掉（没执行） */
    bad_args?: { name: string; chars: number }[];
    why?: unknown;
  };
  usage: unknown;
  createdAt: number;
  /** ★ v1.17.2（schema v15）：agent 完成时刻；user / 旧行 = null（createdAt 原义保留） */
  completedAt: number | null;
  deleted: number;
  /**
   * ★ v0.10.1（schema v7）：抽签元数据，只挂在 user 消息上。
   *   「它凭什么说话」的可解释性全靠这个 —— 前端的小浮层读它。
   */
  pick?: {
    seed: number;
    speakers: string[];
    mentioned: string[];
    invalidMentions: { token: string; reason: 'not_member' | 'disabled' }[];
    mentionAll: boolean;
    truncated: string[];
    pool: string[];
    cooling: string[];
    poolWindow: number;
    poolSize: number;
    poolMode: string;
    mentionMode: string;
    gateMode: string;
    maxAutoTurns: number;
    maxAgentChain: number;
    maxSpeakers: number;
    estCallsUpper: number;
    tempPolicy?: { noPool?: boolean };
  } | null;
  /** 抽签理由的短标签（mention / pooled / empty_pool / …），可索引 */
  pickReason: string | null;
}

/**
 * ★★ v1.3.0：**列表 DTO 的瘦身档**（评审 3/3 定的方案 A）。
 *
 * 实测 20 个会话合计 4.65 MB，其中 `toolResult` 占 **3.80 MB（82%）**、
 * `why` 占 0.25 MB（5%）—— 去掉这两项只剩 0.60 MB。
 * 单会话最夸张：v0.20 评审群 1477 KB 里 1413 KB 是 toolResult。
 *
 * ★ 为什么能砍：前端平时只画一行「调用了 N 次工具」的折叠卡
 *   （`toolcards.ts:61` 的 brief 取自 **`body.text`**，不在 toolResult 条目上），
 *   **展开才需要全量**。
 *
 * ★★ 与 `raw_tail` 的关系（这俩必须一起管）：
 *   `raw_tail` 是 v1.3.0 新加的排障快照（最多 8 KB），**在助手消息上，不在 tool_result 上**。
 *   如果不在这里剥掉，§5 刚减掉的 82% 会从另一头长回来（小嘎第 2 轮指出）。
 *
 * ★ 剥掉之后要留**可判定的标记**，否则前端不知道「这是压缩过的」还是「本来就没有」：
 *   · `toolResultFull: false` —— 展开时按需拉
 *   · `hasWhy: true` —— debug 面板才知道有东西可拉
 */
export interface DtoOptions {
  /** 列表档：剥掉 toolResult 全文与 why/raw_tail，只留标记 */
  compact?: boolean;
}

export function toMessageDto(m: Message | null, opts: DtoOptions = {}): MessageDto | null {
  if (!m) return null;
  /**
   * ★★ v0.21.4：撤回过的消息**只回去标识，不回正文**。
   *
   *   以前列表接口直接按 `deleted=0` 过滤，于是「（已撤回）」这个占位永远显示不出来 ——
   *   气泡里那段代码是死的，用户重开会话只看到消息凭空消失。
   *   现在列表会带上撤回行，但正文/附件/why 一律剥掉：撤回就是撤回，不是为了留个后门看内容。
   */
  const recalled = m.deleted === 1;
  const body = recalled ? { text: '' } : compactBody(m.body as unknown as Record<string, unknown>, opts.compact === true);
  return {
    id: m.id,
    chatId: m.chat_id,
    sessionId: m.session_id,
    seq: m.seq,
    senderKind: m.sender_kind,
    senderId: m.sender_id,
    kind: m.kind,
    status: m.status,
    attemptIdx: m.attempt_idx,
    roundToken: m.round_token,
    body: body as MessageDto['body'],
    usage: recalled ? null : m.usage,
    createdAt: m.created_at,
    completedAt: m.completed_at ?? null,
    deleted: m.deleted,
    pick: m.pick_json ? (safeParse(m.pick_json) as MessageDto['pick']) : null,
    pickReason: m.pick_reason ?? null,
  };
}

/**
 * 列表档的 body 处理。
 *
 * ★ 只动「大且非渲染必需」的三样：`toolResult` 全文、`why`、`raw_tail`。
 *   `text` / `attachments` / `imageText` / `turn_outcome` / `trace` / `error` **一个不动** ——
 *   它们都是渲染直接要用的（`toolcards.ts` 的 brief 就读 `body.text`）。
 */
function compactBody(body: Record<string, unknown>, compact: boolean): Record<string, unknown> {
  if (!compact) return body;
  const out: Record<string, unknown> = { ...body };

  // ① toolResult：只留 {name, ok}，另打标记
  if (Array.isArray(out.toolResult)) {
    const full = out.toolResult as { name?: string; ok?: boolean }[];
    out.toolResult = full.map((x) => ({ name: String(x?.name ?? ''), ok: x?.ok !== false }));
    out.toolResultFull = false;
  }

  // ② why（装配明细）：debug 面板才用，列表一律剥
  if (out.why !== undefined && out.why !== null) {
    delete out.why;
    out.hasWhy = true;
  }

  // ③ raw_tail（v1.3.0 新加的排障快照）：★ 在助手消息上，和 tool_result 是两个位置
  if (out.raw_tail !== undefined && out.raw_tail !== null) {
    delete out.raw_tail;
    out.hasRawTail = true;
  }

  return out;
}

/**
 * ★★ v1.3.0：**WS 流的统一出口**（评审：WS 不减等于白减）。
 *
 *   前端建气泡走的是 WS 的 `message` 事件，如果那里还推全量，
 *   列表接口省下的 82% 会在流式期间原样补回来。
 *
 *   ★ 全项目 12 处 `emit({ t: 'message', ..., msg: toMessageDto(x) })` 统一改走这里 ——
 *     **不再各写一遍 `{ compact: true }`**：12 处各写一遍，下一处新加时必漏。
 *     `compact` 是默认值，要全文（详情路径）就显式传 `{ compact: false }`。
 */
export function toMessageDtoForWire(m: Message | null): MessageDto | null {
  return toMessageDto(m, { compact: true });
}

export function toAgentDto(a: Agent) {
  const extPresence = a.kind === 'external' ? getExtPresence(a.id) : null;
  return {
    id: a.id,
    name: a.name,
    handle: a.handle,
    kind: a.kind,
    persona: a.persona,
    persona_extra: a.persona_extra_json ? safeParse(a.persona_extra_json) : null,
    avatar_blob: a.avatar_blob,
    avatar_thumb_blob: a.avatar_thumb_blob,
    avatar_focus: a.avatar_focus,
    accent_color: a.accent_color,
    provider_id: a.provider_id,
    model_id: a.model_id,
    params: a.params_json ? safeParse(a.params_json) : null,
    memory_policy: a.memory_policy_json ? safeParse(a.memory_policy_json) : null,
    speak_weight: a.speak_weight,
    last_spoke_at: a.last_spoke_at,
    enabled: a.enabled,
    ...(extPresence ? { online: extPresence.online, last_seen_at: extPresence.lastSeenAt } : {}),
  };
}

export function formatAgentDisplayName(agent: { name: string; kind?: string | null }): string {
  return agent.kind === 'external' ? `【${agent.name}·外部】` : agent.name;
}

export function toChatDto(c: Chat, lastMessage: LastMessagePreview | null = null) {
  /**
   * ★★ v0.21.12：`pinned` / `muted` 必须进 DTO（六月这一轮的三个必修 bug 之一）。
   *
   *   以前标志位存在 `chats.pinned_json` 里，但 DTO 从来不吐 —— 于是：
   *     · 置顶了界面不知道（图钉要读 `chat.pinned`）；
   *     · 免打扰也一样，红点永远红。
   *   两条都只能靠前端再拉一次「标志位接口」兜，那又是一次 N+1。
   *
   *   ★ 为什么要 `.pinned === true` 而不是直接透传 `flags.pinned`：
   *     数据库里可能是 `undefined` / 缺失 / 老数据是 `0`。
   *     这里统一成**布尔**，前端不用再判三种假值（`undefined` / `0` / `null`）。
   */
  const flags = chatFlags(c);
  const rules = chatRules(c);
  return {
    id: c.id,
    kind: c.kind,
    title: c.title,
    avatar_blob: c.avatar_blob,
    avatar_thumb_blob: c.avatar_thumb_blob,
    rules,
    rulesEpoch: getRulesEpoch(),
    rulesRev: getChatRulesRev(c.id, c.kind === 'group' ? rules.rules_mode : 'custom'),
    archived: c.archived,
    members: listMembers(c.id),
    updated_at: c.updated_at,
    /**
     * ★ 2026-12-01：左栏预览。调用方（`/api/bootstrap`、`/api/chats`）批量查好后传进来；
     *   单 chat 回执没传就是 null，前端会回落到「N 位成员」或不显示。
     */
    last_message: lastMessage,
    pinned: flags.pinned === true,
    muted: flags.muted === true,
    /**
     * ★ v1.7：谁建的（外部 agent 的 id）。NULL = 内部建的或存量。
     *   ★ agent 被删后这个字段仍是 id（不级联清）—— UI 查不到名字时显示「已删除的外部 agent」。
     */
    created_by: c.created_by ?? null,
    /** ★ v1.7：创建者的名字（agent 删了就是 null，前端显示「已删除的外部 agent」） */
    created_by_name: c.created_by ? (getAgent(c.created_by)?.name ?? null) : null,
  };
}

export function toProviderDto(p: ProviderSafe) {
  return {
    id: p.id,
    label: p.label,
    kind: p.kind,
    base_url: p.base_url,
    extra_json: p.extra_json,
    has_key: p.has_key,
    api_key_masked: p.api_key_masked,
  };
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
