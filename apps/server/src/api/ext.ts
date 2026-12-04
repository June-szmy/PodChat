// 外部 agent 通道：数据面 + 管理面（DESIGN v0.20 v2.5 §3 / §4）
//
// 口径（别改回去）：
//   · 认证：Bearer pk_ext_…，只认 sha256 查表；总开关排在 key 校验之前（403 不可探测）
//   · 读：最近 50 条**可读消息**（floor/readStart 分开，§4.3.1）；写不推游标
//   · 白名单 DTO：只写进去的字段才出得来（§4.5）
//
// Created by Zhili
// Executive Produced by June
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  advanceCursor,
  appendMessage,
  chatRules,
  extReadMessages,
  findDedupedExternalMessage,
  getAgent,
  getChat,
  getCursor,
  getExternalKeyByHash,
  getMessage,
  insertExternalKey,
  lastAgentMessage,
  latestSession,
  listChats,
  listExternalKeys,
  listMembers,
  maxSeq,
  resolveExtSendSession,
  revokeExternalKey,
  setCursor,
  setMessageRoundToken,
  touchExternalKey,
} from '../core/repo.js';
import { toMessageDtoForWire } from '../core/dto.js';
import { noteSystem, startRoundFromMessage } from '../core/orchestrator.js';
import { matchMentions } from '../core/strategy.js';
import { sweepStaleRounds, tryClaimExternalRound, unregisterRound } from '../core/roundreg.js';
import { ulid } from '../core/ulid.js';
import { logExtAdmin, payloadFingerprint } from '../core/extaudit.js';
import { adminGate, chatStats, findExternalNote } from '../core/extadmin.js';
import { broadcast } from './ws.js';
import { EXT_READ_KINDS, extUnread, generateExternalKey, getExternalSettings, hashExternalKey, looksLikeExternalKey, setExternalSettings, windowBounds } from '../core/external.js';
import type { Agent, Message } from '../core/types.js';

const READ_PER_MIN = 120;
const WRITE_PER_MIN = 20;
/**
 * ★ v1.1：L3 辅助管理（`stats` / `note`）的独立桶。
 *   ★ 不复用 read/write：那两个桶的口径是「读消息 / 说话」，1 分钟 120/20 次；
 *     管理动作的频率完全不同（读统计可能一分钟好几次，写笔记应该很少）。
 *     混用一个桶会让「读统计」把「说话」的配额吃光。
 */
const ADMIN_PER_5MIN = 30;

/** 进程内滑动窗口（§3.5）：读 120/分、写 20/分，按 **agent id** 计。 */
const hits = new Map<string, { read: number[]; write: number[]; admin: number[] }>();
function rateLimited(agentId: string, kind: 'read' | 'write' | 'admin'): boolean {
  const now = Date.now();
  const rec = hits.get(agentId) ?? { read: [], write: [], admin: [] };
  const arr = kind === 'read' ? rec.read : kind === 'write' ? rec.write : rec.admin;
  // ★ admin 的窗口是 5 分钟，另两个是 1 分钟
  const windowMs = kind === 'admin' ? 5 * 60_000 : 60_000;
  while (arr.length && now - arr[0]! > windowMs) arr.shift();
  const max = kind === 'read' ? READ_PER_MIN : kind === 'write' ? WRITE_PER_MIN : ADMIN_PER_5MIN;
  if (arr.length >= max) return true;
  arr.push(now);
  hits.set(agentId, rec);
  return false;
}

/** last_used_at 节流：每把 key 最多 60 秒写一次（§3.1） */
const lastUsedAt = new Map<string, number>();

interface ExtAuth {
  agent: Agent;
  keyId: string;
  keyPrefix: string;
}

type AuthFail = { status: number; body: Record<string, unknown> };

/**
 * 校验顺序（§3.2，填空不要调）：
 *   总开关 → 形状 → 查 hash（unknown / revoked）→ agent 在不在（agent_gone）→ kind（not_external）→ enabled（agent_disabled）
 */
function authenticate(req: FastifyRequest): { ok: true; auth: ExtAuth } | { ok: false; fail: AuthFail } {
  const settings = getExternalSettings();
  if (!settings.enabled) {
    return { ok: false, fail: { status: 403, body: { error: 'EXT_CHANNEL_OFF', message: '外部通道未开启' } } };
  }
  const auth = String(req.headers.authorization ?? '');
  if (!/^Bearer\s+/i.test(auth)) {
    return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'missing' } } };
  }
  const secret = auth.replace(/^Bearer\s+/i, '').trim();
  if (!secret || !looksLikeExternalKey(secret)) {
    return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'malformed' } } };
  }
  const row = getExternalKeyByHash(hashExternalKey(secret));
  if (!row) return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'unknown' } } };
  /**
   * ★ 顺序：先判 agent 在不在，再判 revoked —— 否则 gent_gone 永远不可达。
   *   删 agent 时 key 会被软撤销（revoked_reason='agent_deleted'），
   *   若 revoked 排在前面，外部只会看到 'revoked'，而 §2.1.1 要的就是能区分
   *   「钥匙被撤」和「人被删了」。两条都对时按更根本的那条报。
   */
  const agent = getAgent(row.agent_id);
  if (!agent) return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'agent_gone' } } };
  if (row.revoked_at != null) return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'revoked' } } };
  if (agent.kind !== 'external') return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'not_external' } } };
  if (agent.enabled !== 1) return { ok: false, fail: { status: 401, body: { error: 'EXT_UNAUTHORIZED', reason: 'agent_disabled' } } };

  const last = lastUsedAt.get(row.id) ?? 0;
  if (Date.now() - last > 60_000) {
    lastUsedAt.set(row.id, Date.now());
    touchExternalKey(row.id);
  }
  return { ok: true, auth: { agent, keyId: row.id, keyPrefix: row.key_prefix } };
}

function fail(reply: FastifyReply, f: AuthFail) {
  reply.code(f.status).send(f.body);
}

function memberOf(chatId: string, agentId: string): boolean {
  // ★ 用 listMembers（只算 left_at IS NULL 的活成员）——被移出群之后立刻 403
  return listMembers(chatId).includes(agentId);
}

function extError(reply: FastifyReply, status: number, error: string, extra: Record<string, unknown> = {}) {
  reply.code(status).send({ error, ...extra });
}

// ---------------------------------------------------------------- DTO

function senderOf(m: Message, agents: Map<string, Agent>): Record<string, unknown> {
  if (m.sender_kind === 'system') return { kind: 'system', id: null, name: '系统', handle: null, external: false };
  const a = m.sender_id ? agents.get(m.sender_id) : undefined;
  return {
    kind: m.sender_kind === 'user' ? 'user' : 'agent',
    id: m.sender_id,
    name: m.sender_kind === 'user' ? '六月' : (a?.name ?? '未知'),
    handle: a?.handle ?? null,
    external: a?.kind === 'external',
  };
}

/**
 * §4.5 白名单：正面列表，只写进去的字段才出得来。
 *
 * ★ v1.0.1：`mentions` / `mentionsMe` 是**现算**的 —— 用 `matchMentions()` 按 @handle 从正文里认，
 *   和编排层选人用的是同一个函数。
 *
 *   ★★ 为什么不去读 `body.mentions`：那个字段**从来没被写过**（用户消息恒 `[]`，agent 消息根本没有），
 *   真正的「点了谁」在 `pick_json.mentioned` 里，而那是「这一轮叫到谁」不是「这条消息 @ 了谁」。
 *   读一个恒空的字段，等于给外部插件一个永远 false 的信号（评审三人一致要求这条必须真有值）。
 *   ★ 用 `matchMentions` 而不是自己写正则：`@handle` 的边界规则（不能粘汉字/连字符）已经有单测，
 *   两处各写一份迟早漂。
 */
function toExtMessageDto(m: Message, agents: Map<string, Agent>, viewerId?: string): Record<string, unknown> {
  const body = m.body ?? { text: '' };
  const attachments = (body.attachments ?? []).map((x) => ({ name: x.name, mime: x.mime, size: x.size }));
  const members = [...agents.values()];
  const mentions = body.text ? matchMentions(body.text, members, m.sender_id ?? undefined) : [];
  return {
    id: m.id,
    seq: m.seq,
    sessionId: m.session_id,
    kind: m.kind,
    sender: senderOf(m, agents),
    text: body.text ?? '',
    ...(body.imageText?.length ? { imageText: body.imageText } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(mentions.length ? { mentions, mentionsMe: !!viewerId && mentions.includes(viewerId) } : {}),
    ...(body.replyTo ? { replyTo: body.replyTo } : {}),
    ...(body.turn_outcome ? { turnOutcome: body.turn_outcome } : {}),
    ...(body.truncated ? { truncated: true } : {}),
    createdAt: m.created_at,
  };
}

function agentMapFor(chatId: string): Map<string, Agent> {
  const map = new Map<string, Agent>();
  for (const id of listMembers(chatId)) {
    const a = getAgent(id);
    if (a) map.set(id, a);
  }
  return map;
}


/** 每个 chat 的上次成功开轮时间 + 5 分钟窗口内的开轮时间戳（进程内，重启清零，§3.5.1）。
 *  ★ 存「上次成功触发的时间戳」而不是 deadline —— 设置改小后下一次判闸立刻生效（猫猫）。
 */
const triggerLog = new Map<string, { lastAt: number; hits: number[] }>();

function triggerGate(
  chatId: string,
  s: { cooldownSec: number; quotaPer5min: number },
  now = Date.now(),
): { ok: true } | { ok: false; reason: 'trigger_cooldown' | 'trigger_quota'; retryAfterSec: number } {
  const rec = triggerLog.get(chatId);
  if (!rec) return { ok: true };
  if (s.cooldownSec > 0 && now - rec.lastAt < s.cooldownSec * 1000) {
    return { ok: false, reason: 'trigger_cooldown', retryAfterSec: Math.max(1, Math.ceil((s.cooldownSec * 1000 - (now - rec.lastAt)) / 1000)) };
  }
  if (s.quotaPer5min > 0) {
    const hits = rec.hits.filter((t) => now - t < 300_000);
    if (hits.length >= s.quotaPer5min) {
      const oldest = hits[0] ?? now;
      return { ok: false, reason: 'trigger_quota', retryAfterSec: Math.max(1, Math.ceil((oldest + 300_000 - now) / 1000)) };
    }
  }
  return { ok: true };
}

function recordTrigger(chatId: string, now = Date.now()): void {
  const rec = triggerLog.get(chatId) ?? { lastAt: 0, hits: [] };
  rec.lastAt = now;
  rec.hits = [...rec.hits.filter((t) => now - t < 300_000), now];
  triggerLog.set(chatId, rec);
}
// ---------------------------------------------------------------- routes

export function registerExtRoutes(app: FastifyInstance, deps: { version: string }): void {
  // ---------- 管理面（普通会话鉴权，不用 ext key） ----------
  app.get('/api/external/channel', async () => ({ enabled: getExternalSettings().enabled }));

  app.put<{ Body: { enabled?: boolean } }>('/api/external/channel', async (req) => {
    setExternalSettings({ enabled: !!req.body?.enabled });
    return { ok: true, ...getExternalSettings() };
  });

  app.get('/api/external/settings', async () => getExternalSettings());

  app.put<{ Body: Partial<{ enabled: boolean; mentionPassthrough: boolean; cooldownSec: number; quotaPer5min: number; maxPerChat: number }> }>(
    '/api/external/settings',
    async (req) => ({ ok: true, ...setExternalSettings(req.body ?? {}) }),
  );

  app.get('/api/external/keys', async () => ({
    keys: listExternalKeys().map((k) => ({
      id: k.id,
      agentId: k.agent_id,
      name: k.name,
      prefix: k.key_prefix,
      createdAt: k.created_at,
      lastUsedAt: k.last_used_at,
      revokedAt: k.revoked_at,
      revokedReason: k.revoked_reason,
    })),
  }));

  app.post<{ Body: { agentId?: string; name?: string } }>('/api/external/keys', async (req, reply) => {
    const agentId = req.body?.agentId;
    const agent = agentId ? getAgent(agentId) : null;
    if (!agent || agent.kind !== 'external') {
      reply.code(400);
      return { error: 'EXT_BAD_REQUEST', field: 'agentId' };
    }
    const g = generateExternalKey();
    const row = insertExternalKey({ agent_id: agent.id, name: req.body?.name ?? null, key_hash: g.hash, key_prefix: g.prefix });
    // 明文只出现这一次
    return { key: { id: row.id, agentId: agent.id, name: row.name, prefix: row.key_prefix, createdAt: row.created_at }, secret: g.secret };
  });

  app.delete<{ Params: { id: string } }>('/api/external/keys/:id', async (req, reply) => {
    const ok = revokeExternalKey(req.params.id);
    if (!ok) {
      reply.code(404);
      return { error: 'EXT_NO_KEY' };
    }
    return { ok: true };
  });

  /**
   * POST /api/ext/chats/:id/messages —— 外部写入（§4.4 / §5.4.1）。
   *
   * ★ 顺序写死：**落库 → 判闸（safe_mode → 冷却 → 配额 → claim）→ 补写 round_token → 广播 → 起轮**。
   *   除 dedupe 命中，每一条新落库都必须广播（none / busy / 冷却 也一样）。
   */
  app.post<{
    Params: { id: string };
    Body: { text?: string; replyTo?: string | null; trigger?: 'none' | 'round'; clientMsgId?: string };
  }>('/api/ext/chats/:id/messages', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyId, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'write')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });
    if (chat.archived) return extError(reply, 400, 'EXT_ARCHIVED', { chatId: chat.id });

    const b = req.body ?? {};
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text || text.length > 4000) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'text' });
    const trigger = b.trigger ?? 'none';
    if (trigger !== 'none' && trigger !== 'round') return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'trigger' });
    if (b.clientMsgId !== undefined && (typeof b.clientMsgId !== 'string' || b.clientMsgId.length < 1 || b.clientMsgId.length > 64)) {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'clientMsgId' });
    }
    if (b.replyTo) {
      const quoted = getMessage(b.replyTo);
      if (!quoted || quoted.chat_id !== chat.id || quoted.deleted === 1) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'replyTo' });
    }

    // 落段：只落最新 active 段；零 active → 409，不静默建段（§4.4.0）
    const session = resolveExtSendSession(chat.id);
    if (!session) return extError(reply, 409, 'EXT_NO_ACTIVE_SESSION', { chatId: chat.id });

    // ② enqueue：幂等查重 + 落库（同一个同步段）
    if (b.clientMsgId) {
      const old = findDedupedExternalMessage(chat.id, agent.id, b.clientMsgId);
      if (old) {
        const oldAgents = agentMapFor(chat.id);
        return {
          message: toExtMessageDto(old, oldAgents, agent.id),
          sessionId: old.session_id,
          deduped: true,
          trigger: { requested: trigger, started: false, reason: 'deduped', roundToken: null, speakers: [], retryAfterSec: null },
          cursor: { lastRead: getCursor(chat.id, agent.id), latestSeq: maxSeq(chat.id), advanced: false },
        };
      }
    }

    const msg = appendMessage({
      chatId: chat.id,
      sessionId: session.id,
      senderKind: 'agent',
      senderId: agent.id,
      kind: 'text',
      body: {
        text,
        ...(b.replyTo ? { replyTo: b.replyTo } : {}),
        ...(b.clientMsgId ? { clientMsgId: b.clientMsgId } : {}),
        external: { keyId, agentId: agent.id, trigger },
      },
    });

    // ③ 判闸：顺序写死（刹车优先于钱），只有 trigger:round 才走
    let reason: 'none' | 'safe_mode' | 'trigger_cooldown' | 'trigger_quota' | 'busy' | 'internal' | 'no_speakers' | 'started' = 'none';
    let retryAfterSec: number | null = null;
    let speakers: string[] = [];
    let roundToken: string | null = null;
    let claim: string | null = null;
    const rules = chatRules(chat);
    const settings = getExternalSettings();
    if (trigger === 'round') {
      if (rules.safe_mode) {
        reason = 'safe_mode';
      } else {
        const gate = triggerGate(chat.id, settings);
        if (!gate.ok) {
          reason = gate.reason;
          retryAfterSec = gate.retryAfterSec;
        } else {
          const swept = sweepStaleRounds();
          for (const s of swept) {
            // eslint-disable-next-line no-console
            console.warn('[ext] sweep 清掉僵尸轮 ' + JSON.stringify(s));
            void noteSystem(chat.id, session.id, s.token, '⚠️ 清掉一个 10 分钟没有进展的轮次（外部通道恢复可用）');
          }
          claim = tryClaimExternalRound(chat.id);
          if (!claim) reason = 'busy';
          else {
            roundToken = ulid();
            try {
              setMessageRoundToken(msg.id, roundToken);
            } catch (e) {
              unregisterRound(chat.id, claim);
              claim = null;
              roundToken = null;
              reason = 'internal';
              // eslint-disable-next-line no-console
              console.error('[ext] 补写 round_token 失败', e);
            }
            // ★ 扣账时机：claim 真拿到了才记账（busy / 冷却 / 配额 / 刹车一律不记）
            if (claim) recordTrigger(chat.id);
          }
        }
      }
    }

    // ④ 广播：补写之后（其他端收到的 message 事件带 token）
    const fresh = getMessage(msg.id)!;
    const agents = agentMapFor(chat.id);
    broadcast({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
    broadcast({ t: 'chats_changed' });

    // ⑤ 起轮（claim 的所有权交给 startRoundFromMessage → runRound 的 finally）
    if (claim && roundToken) {
      try {
        const started = startRoundFromMessage({
          chat,
          session,
          rules,
          roundToken,
          roundStartedAt: Date.now(),
          triggerText: text,
          textForPick: text,
          sourceMessage: fresh,
          regToken: claim,
          triggerSource: 'external:' + agent.id,
        });
        speakers = started.speakers;
        if (speakers.length === 0) {
          unregisterRound(chat.id, claim);
          reason = 'no_speakers';
        } else {
          reason = 'started';
        }
      } catch (e) {
        unregisterRound(chat.id, claim);
        reason = 'internal';
        // eslint-disable-next-line no-console
        console.error('[ext] startRoundFromMessage failed', e);
      }
    }

    /**
     * ★★ v1.1：**审计（含失败）**。
     *
     *   ★ 为什么 `trigger:'round'` 也要记：这是与 `POST /round` **并列的第二条开轮路径**。
     *     v1.0.1 只想了 `/round`，从 `POST /messages` 带 `trigger` 进来的触发完全没有痕迹
     *     —— 猫猫第 1 轮抓到的旁路。两条路必须都落审计，「谁开了轮」才有唯一答案。
     *   ★ 纯发言（`trigger:none`）也记：它同样是外部对群的影响。
     *   ★ **不记正文**，只记 sha256 前 12 位指纹（正文已经在消息表里）。
     *
     *   ★★ `ok` 的口径（这里踩过一次，写死）：**`ok` = 这次「动作」成没成**，不是「请求通没通」。
     *     对 `say_round` 来说动作是「开一轮」，所以 `no_speakers` / `busy` / 冷却都算 **ok:false**
     *     —— 和 `/round` 那条路径**同一个口径**。
     *     （第一版这里写的是 `ok:true` + `reason:'no_speakers'`，输出长成 `ok=true no_speakers`
     *       自相矛盾，而且和 `/round` 的口径对不上 —— 审计里最忌讳这种「看字段猜意思」。）
     *     消息本身有没有落库不进审计（要查去消息表），审计只回答「它有没有开出这一轮」。
     */
    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: trigger === 'round' ? 'say_round' : 'say',
      payloadHash: payloadFingerprint({ text, trigger, replyTo: b.replyTo ?? null }),
      ok: trigger === 'round' ? reason === 'started' : true,
      ...(reason !== 'started' && reason !== 'none' ? { reason } : {}),
    });

    return {
      message: toExtMessageDto(fresh, agents, agent.id),
      sessionId: session.id,
      deduped: false,
      trigger: {
        requested: trigger,
        started: reason === 'started',
        reason,
        roundToken: reason === 'started' ? roundToken : null,
        speakers,
        retryAfterSec,
      },
      // 写不推进读游标（§4.4）：先说话再看消息不能吞 backlog
      cursor: { lastRead: getCursor(chat.id, agent.id), latestSeq: maxSeq(chat.id), advanced: false },
    };
  });

  /**
   * POST /api/ext/chats/:id/round —— 只开轮、不发消息（§4.4.2）。
   * ★ 幂等友好：busy 就是没开成，重试即可；clientRoundId 只进 pick_json 审计，不做去重。
   */
  app.post<{ Params: { id: string }; Body: { reason?: string; clientRoundId?: string } }>('/api/ext/chats/:id/round', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'write')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });
    if (chat.archived) return extError(reply, 400, 'EXT_ARCHIVED', { chatId: chat.id });

    const session = resolveExtSendSession(chat.id);
    if (!session) return extError(reply, 409, 'EXT_NO_ACTIVE_SESSION', { chatId: chat.id });

    /**
     * ★★ v1.1：`/round` 的审计（**含失败**）。
     *
     *   ★ 这是「两条开轮路径」里的第一条；另一条是 `POST /messages {trigger:'round'}`。
     *     两条都要记，「谁开了轮」才有唯一答案（猫猫第 1 轮抓的旁路）。
     *   ★ 三种「没开成」也记：`safe_mode` / 冷却 / 配额 / `busy` / `no_speakers`。
     *     「谁在敲门」比「谁进来了」更重要 —— 一个被冷却拦了 20 次的外部 key
     *     在事故复盘里必须看得见，否则只会看到「它什么都没做」。
     *   ★ `rounds` 记这一轮实际跑了几子轮（小克第 1 轮指出的配额口径）：
     *     `/round` 的配额按**调用次数**算，但一次调用在 `maxAutoTurns` 大时会放大成 N 个子轮。
     *     记录不等于改语义 —— 配额仍按次数，但账上看得出放大倍数。
     */
    const audit = (ok: boolean, reason?: string, rounds?: number): void => {
      logExtAdmin({
        ts: Date.now(),
        agentId: agent.id,
        keyPrefix,
        chatId: chat.id,
        action: 'round',
        payloadHash: payloadFingerprint({ reason: req.body?.reason ?? null, clientRoundId: req.body?.clientRoundId ?? null }),
        ok,
        ...(reason ? { reason } : {}),
        ...(rounds !== undefined ? { rounds } : {}),
      });
    };

    const rules = chatRules(chat);
    const settings = getExternalSettings();
    if (rules.safe_mode) {
      audit(false, 'safe_mode');
      return { started: false, reason: 'safe_mode' };
    }
    const gate = triggerGate(chat.id, settings);
    if (!gate.ok) {
      audit(false, gate.reason);
      return { started: false, reason: gate.reason, retryAfterSec: gate.retryAfterSec };
    }

    const swept = sweepStaleRounds();
    for (const s of swept) {
      // eslint-disable-next-line no-console
      console.warn('[ext] sweep 清掉僵尸轮 ' + JSON.stringify(s));
      void noteSystem(chat.id, session.id, s.token, '⚠️ 清掉一个 10 分钟没有进展的轮次（外部通道恢复可用）');
    }
    const claim = tryClaimExternalRound(chat.id);
    if (!claim) {
      audit(false, 'busy');
      return { started: false, reason: 'busy' };
    }
    recordTrigger(chat.id);
    const roundToken = ulid();

    /**
     * pick_json 挂哪条：优先这个外部 agent 最近一条消息；
     * 它已经有 pick_json（是别的轮的证据）或还没说过话 → 新建 system_note 承载，绝不覆盖旧证据。
     */
    let source = lastAgentMessage(chat.id, agent.id);
    if (!source || source.pick_json) {
      source = appendMessage({
        chatId: chat.id,
        sessionId: session.id,
        senderKind: 'agent',
        senderId: agent.id,
        kind: 'system_note',
        body: { text: '（外部 agent 要求开一轮）', systemKind: 'external_round' } as never,
      });
      setMessageRoundToken(source.id, roundToken);
    }

    try {
      const started = startRoundFromMessage({
        chat,
        session,
        rules,
        roundToken,
        roundStartedAt: Date.now(),
        triggerText: '（外部 agent 要求开一轮）',
        textForPick: '（外部 agent 要求开一轮）',
        sourceMessage: source,
        regToken: claim,
        triggerSource: 'external:' + agent.id,
      });
      if (started.speakers.length === 0) {
        unregisterRound(chat.id, claim);
        audit(false, 'no_speakers');
        return { started: false, reason: 'no_speakers' };
      }
      audit(true, undefined, started.speakers.length);
      return { started: true, reason: 'started', roundToken, speakers: started.speakers };
    } catch (e) {
      unregisterRound(chat.id, claim);
      // eslint-disable-next-line no-console
      console.error('[ext] /round failed', e);
      audit(false, 'internal');
      return { started: false, reason: 'internal' };
    }
  });

  /**
   * POST /api/ext/chats/:id/read { seq } —— 只推游标，不读消息（v1.0.1）。
   *
   * ★ 为什么需要它：客户端拿到消息**之后**才能确认「这批我看见了」。
   *   `GET /messages` 默认那种「读的时候就推」在 fetch 成功、回执没进上下文时会吞掉那批。
   *   拆成两个动作后，客户端可以「先读、拿到内容、再 ack」；ack 丢了最多重读一遍。
   * ★ 单调不减（`advanceCursor`）：往回翻页 / 多个客户端并发都不会让游标倒退。
   * ★ `seq` 夹到 `latestSeq`：不然一个手滑的大数字会把以后所有消息标成已读。
   */
  app.post<{ Params: { id: string }; Body: { seq?: number } }>('/api/ext/chats/:id/read', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });

    const raw = req.body?.seq;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'seq' });

    const latest = maxSeq(chat.id);
    const wanted = Math.min(Math.floor(raw), latest);
    const r = advanceCursor(chat.id, agent.id, wanted);
    return {
      ok: true,
      seq: wanted,
      lastRead: r.lastRead,
      moved: r.moved,
      ...(wanted !== Math.floor(raw) ? { clampedTo: latest } : {}),
      unread: extUnread(chat.id, agent.id, r.lastRead),
      latestSeq: latest,
    };
  });

  // ---------- 数据面 ----------
  app.get('/api/ext/me', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyId, keyPrefix } = a.auth;
    return {
      agent: { id: agent.id, name: agent.name, handle: agent.handle, kind: agent.kind },
      key: { id: keyId, prefix: keyPrefix },
      /**
       * ★ v1.1：`admin` 是这个 agent **在当前这个 key 上**能用的辅助管理能力。
       *   ★ 全局开关关着 → 空数组（它自己就能判断「我能不能写笔记」，不用试探着调一次再收 403）。
       */
      channel: { enabled: getExternalSettings().enabled, admin: getExternalSettings().allowAdmin },
      server: { version: deps.version },
    };
  });

  /**
   * ★★ v1.1（L3）：读本群**聚合统计**。
   *
   *   六月要的「外部 agent 起辅助管理作用」里最实际的一件：让它知道自己插话值不值。
   *   ★ 只回**聚合数**，不回任何原文 —— 原文它能通过 `/messages` 读（受 50 条窗口限制），
   *     这条接口不该变成绕过窗口的后门。
   *   ★ `unpriced` 照旧透出：没配价就明说「算不出钱」，别把 0 显示成「免费」。
   */
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/api/ext/chats/:id/stats', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'admin')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 300 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });

    const gate = adminGate(chat.id);
    if (!gate.ok) {
      logExtAdmin({
        ts: Date.now(),
        agentId: agent.id,
        keyPrefix,
        chatId: chat.id,
        action: 'stats',
        ok: false,
        reason: gate.reason,
      });
      return extError(reply, 403, gate.reason === 'admin_off_global' ? 'EXT_ADMIN_OFF' : 'EXT_ADMIN_OFF_CHAT', { chatId: chat.id });
    }

    const days = Math.min(90, Math.max(1, Math.floor(Number(req.query?.days ?? 7) || 7)));
    const stats = chatStats(chat.id, days);
    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: 'stats',
      payloadHash: payloadFingerprint({ days }),
      ok: true,
    });
    return { chatId: chat.id, days, ...stats };
  });

  /**
   * ★★ v1.1（L3）：写一条**笔记**（落成 `system_note`）。
   *
   *   ★ **不进 L1 上下文**：`capHandoffNotes()` 会把非 handoff 的 `system_note` 丢掉。
   *     这是刻意的 —— 让外部 agent 能留痕，但不能往托管 agent 的 prompt 里塞字
   *     （那等于外部 key 能间接指挥别的 agent）。第 1 轮评审三人一致同意默认关。
   *   ★ 时间线上**看得见**、进导出：它是给人看的记录，不是给模型看的输入。
   *   ★ **幂等窗口独立**：只在 `systemKind='external_note'` 的消息里查 `clientMsgId`。
   *     和 `/messages` 共用 200 条窗口的话，高频发言会把笔记顶出去、导致重试写重。
   */
  app.post<{
    Params: { id: string };
    Body: { text?: string; kind?: 'todo' | 'decision' | 'reminder'; clientMsgId?: string };
  }>('/api/ext/chats/:id/note', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'admin')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 300 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });
    if (chat.archived) return extError(reply, 400, 'EXT_ARCHIVED', { chatId: chat.id });

    /**
     * ★★ 双检（第 2 轮小克 B3）：`adminGate` 要**同时**重读全局和本群。
     *   只读全局的话，「全局开着、这个群刚被关掉」的在途请求还会落笔记。
     *   ★ 放在写之前（`appendMessage` 之前）再判一次，把窗口压到最小。
     */
    const gate = adminGate(chat.id);
    if (!gate.ok) {
      logExtAdmin({
        ts: Date.now(),
        agentId: agent.id,
        keyPrefix,
        chatId: chat.id,
        action: 'note',
        ok: false,
        reason: gate.reason,
      });
      return extError(reply, 403, gate.reason === 'admin_off_global' ? 'EXT_ADMIN_OFF' : 'EXT_ADMIN_OFF_CHAT', { chatId: chat.id });
    }

    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 500) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'text' });
    const kind = req.body?.kind ?? 'todo';
    if (kind !== 'todo' && kind !== 'decision' && kind !== 'reminder') return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'kind' });
    const clientMsgId = req.body?.clientMsgId;
    if (clientMsgId !== undefined && (typeof clientMsgId !== 'string' || clientMsgId.length < 1 || clientMsgId.length > 64)) {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'clientMsgId' });
    }

    const session = resolveExtSendSession(chat.id);
    if (!session) return extError(reply, 409, 'EXT_NO_ACTIVE_SESSION', { chatId: chat.id });

    // 幂等：只在「外部笔记」这一类里查（独立窗口，见上面注释）
    if (clientMsgId) {
      const old = findExternalNote(chat.id, agent.id, clientMsgId);
      if (old) {
        return { ok: true, messageId: old.id, sessionId: old.session_id, deduped: true };
      }
    }

    const msg = appendMessage({
      chatId: chat.id,
      sessionId: session.id,
      senderKind: 'agent',
      senderId: agent.id,
      kind: 'system_note',
      status: 'done',
      roundToken: null,
      body: {
        text,
        systemKind: 'external_note',
        external: { keyId: agent.id, agentId: agent.id, trigger: 'none' },
        ...(clientMsgId ? { clientMsgId } : {}),
        noteKind: kind,
      } as never,
    });

    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: 'note',
      payloadHash: payloadFingerprint({ text, kind, clientMsgId: clientMsgId ?? null }),
      ok: true,
    });

    const fresh = getMessage(msg.id);
    if (fresh) broadcast({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
    return { ok: true, messageId: msg.id, sessionId: session.id, deduped: false };
  });

  app.get('/api/ext/chats', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const settings = getExternalSettings();
    const chats = listChats(true).filter((c) => memberOf(c.id, agent.id));
    return {
      chats: chats.map((c) => {
        const latest = maxSeq(c.id);
        const cursor = getCursor(c.id, agent.id);
        const wb = windowBounds(c.id, agent.id, cursor);
        const session = resolveExtSendSession(c.id) ?? latestSession(c.id);
        const members = listMembers(c.id).map((id) => {
          const ag = getAgent(id);
          return {
            id,
            name: ag?.name ?? (id === 'user:june' ? '六月' : id),
            handle: ag?.handle ?? null,
            kind: id.startsWith('user:') ? 'user' : ag?.kind === 'external' ? 'external' : 'hosted',
            external: ag?.kind === 'external',
            self: id === agent.id,
          };
        });
        return {
          id: c.id,
          kind: c.kind,
          title: c.title,
          archived: !!c.archived,
          latestSeq: latest,
          lastRead: cursor,
          unread: extUnread(c.id, agent.id, cursor),
          sessionId: session?.id ?? null,
          readStart: wb.readStart,
          windowStart: wb.windowStart,
          window: wb.window,
          chat: { safeMode: chatRules(c).safe_mode === true, roundActive: false, triggerCooldownSec: 0, triggerQuotaLeft: settings.quotaPer5min, visionPending: 0 },
          members,
        };
      }),
    };
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string; before?: string; limit?: string; scope?: string; advance?: string } }>(
    '/api/ext/chats/:id/messages',
    async (req, reply) => {
      const a = authenticate(req);
      if (!a.ok) return fail(reply, a.fail);
      const { agent } = a.auth;
      if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

      const chat = getChat(req.params.id);
      if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
      if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });

      const q = req.query ?? {};
      const scope = q.scope === 'session' ? 'session' : 'all';
      const tryN = (v: string | undefined): number | undefined => {
        if (v === undefined || v === '') return undefined;
        const n = Number(v);
        return Number.isInteger(n) && n >= 0 ? n : Number.NaN;
      };
      const since = tryN(q.since);
      const before = tryN(q.before);
      if (Number.isNaN(since as number) || Number.isNaN(before as number)) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'since/before' });
      if (since !== undefined && before !== undefined) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'since+before' });
      const limitRaw = tryN(q.limit);
      if (Number.isNaN(limitRaw as number)) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'limit' });
      const limit = Math.min(200, Math.max(1, limitRaw ?? 50));

      // 段：写路径只认 active；读路径零 active 时读最新一段（§4.3.2）。all 口径也给 sessionId 供对账。
      const session = resolveExtSendSession(chat.id) ?? latestSession(chat.id);
      if (scope === 'session' && !session) return extError(reply, 409, 'EXT_NO_ACTIVE_SESSION', { chatId: chat.id });

      const cursor = getCursor(chat.id, agent.id);
      const wb = windowBounds(chat.id, agent.id, cursor, { scope, sessionId: scope === 'session' ? session?.id : undefined });
      const floor = wb.floor;

      // since 缺省 → readStart；显式更小 → 夹到 floor
      const start = since === undefined ? wb.readStart : Math.max(since, floor);
      const beforeSeq = before === undefined ? undefined : Math.max(before, floor + 1);

      const rows = extReadMessages(chat.id, {
        kinds: EXT_READ_KINDS,
        since: beforeSeq === undefined ? start : undefined,
        before: beforeSeq,
        limit,
        sessionId: scope === 'session' ? session?.id : undefined,
      });
      const agents = agentMapFor(chat.id);
      const messages = rows.map((m) => toExtMessageDto(m, agents, agent.id));

      // 只在尾部模式（没给 since/before）推进游标；before 永不推进
      const advanced = q.advance !== '0' && since === undefined && before === undefined && rows.length > 0;
      const lastSeq = rows.length ? rows[rows.length - 1]!.seq : null;
      if (advanced && lastSeq != null) setCursor(chat.id, agent.id, lastSeq);

      return {
        messages,
        sessionId: session?.id ?? null,
        ...(scope === 'session' ? { sessionStatus: session?.status ?? null, note: 'scope_session_no_advance' } : {}),
        window: wb.window,
        windowStart: floor,
        ...(since !== undefined && since < floor ? { clampedTo: floor } : {}),
        cursor: { lastRead: advanced && lastSeq != null ? lastSeq : cursor, latestSeq: maxSeq(chat.id), advanced: !!advanced },
        hasMore: rows.length >= limit,
      };
    },
  );
}

/** `/api/ext/*` 的路径判定（app.ts 用它跳过局域网令牌 / CSRF）。★ 必须先规范化再判前缀。 */
export function isExtPath(rawUrl: string): boolean {
  try {
    return new URL(rawUrl, 'http://x').pathname.startsWith('/api/ext/');
  } catch {
    return (rawUrl.split('?')[0] ?? '').startsWith('/api/ext/');
  }
}
