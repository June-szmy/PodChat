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
import fs from 'node:fs';
import path from 'node:path';
import { appRoot, dataDir } from '../config.js';
import {
  addMember,
  advanceCursor,
  appendMessage,
  chatRules,
  extReadMessages,
  ExternalMemberLimitError,
  findDedupedExternalMessage,
  getAgent,
  getChat,
  getCursor,
  getExternalKeyByHash,
  getMessage,
  insertChat,
  insertExternalKey,
  lastAgentMessage,
  latestSession,
  listAgents,
  listChats,
  listExternalKeys,
  listMembers,
  maxSeq,
  patchChatRulesRaw,
  removeMember,
  resolveExtSendSession,
  revokeExternalKey,
  setMessageRoundToken,
  touchExternalKey,
} from '../core/repo.js';
import { toMessageDtoForWire } from '../core/dto.js';
import { userName } from '../core/user.js';
import { currentBrakeEpoch, noteSystem, runEntryVision, startRoundFromMessage, type BrakeEpoch } from '../core/orchestrator.js';
import { readVisionConfig } from '../core/vision.js';
import { EXT_MAX_IMAGE_BYTES, sniffImageMime, writeBlob } from '../media/upload.js';
import {
  appendExtMessage,
  claimExtUploads,
  ExtMediaError,
  finalizeExtUploads,
  rollbackExtUploads,
  stageExtImage,
  startExtMediaSweeper,
  type ClaimedExtUpload,
} from '../core/ext-media.js';
import { isChatDeleting } from '../core/brake-control.js';
import { safeModeActive } from '../core/safe.js';
import { matchMentions, ownProse } from '../core/strategy.js';
import { sweepStaleRounds, tryClaimExternalRound, unregisterRound, activeRounds, isRoundActive, roundEpoch } from '../core/roundreg.js';
import { readExtraRoots } from '../core/extrapaths.js';
import { isLoopbackAddress } from '../core/lan.js';
import { ulid } from '../core/ulid.js';
import { logExtAdmin, payloadFingerprint, findRecentChatCreate } from '../core/extaudit.js';
import { adminGate, chatStats, findExternalNote } from '../core/extadmin.js';
import { broadcast } from './ws.js';
import { emitUnread } from '../core/unread-events.js';
import {
  EXT_READ_KINDS,
  extCountMessages,
  extReadWindow,
  extUnread,
  generateExternalKey,
  getExternalSettings,
  hashExternalKey,
  looksLikeExternalKey,
  readCap,
  setExternalSettings,
  windowBounds,
} from '../core/external.js';
import {
  getExtPresence,
  getExtPresenceNow,
  leaveExtWait,
  MAX_CONCURRENT_WAITS,
  recordExtHeartbeat,
  startExtPresenceSweeper,
  touchExtSeen,
  tryEnterExtWait,
} from '../core/ext-presence.js';
import { consumeExtMsgQuota, rollbackExtMsgQuota } from '../core/ext-msg-quota.js';
import { notifyExtMessageFinalized, onExtEvent } from '../core/ext-events.js';
import {
  countExternalRoundsSinceUser,
  evaluateExtWake,
  recordExternalRoundTrigger,
  SERVER_MAX_EXT_ROUNDS_SINCE_USER,
} from '../core/ext-wake.js';
import type { Agent, Chat, ChatRules, Message } from '../core/types.js';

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
  touchExtSeen(agent.id);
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
    name: m.sender_kind === 'user' ? userName() : (a?.name ?? '未知'),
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
  const mentions = body.text ? matchMentions(ownProse(body.text), members, m.sender_id ?? undefined) : [];
  return {
    id: m.id,
    seq: m.seq,
    sessionId: m.session_id,
    kind: m.kind,
    sender: senderOf(m, agents),
    text: body.text ?? '',
    /**
     * ★★ v1.8：**未定稿的才带 `status`**（`queued` / `streaming`），终态不带。
     *
     *   为什么必须带：一轮开始时 orchestrator 就给每个 speaker 落一条 `body.text=''` 的占位
     *   （`orchestrator.ts:901`），一直到 `turn.ts:1805` 才有正文。以前外部读到它只能渲染成「（空）」，
     *   于是「还在写」和「没回」分不开（小嘎 2026-12-08 误判两轮）。
     *   `interrupted / aborted / error` 也带 —— 它们有正文，但客户端能标「被中断 / 提前收束 / 出错」。
     */
    ...(m.status !== 'done' ? { status: m.status } : {}),
    ...(body.imageText?.length ? { imageText: body.imageText } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(mentions.length ? { mentions, mentionsMe: !!viewerId && mentions.includes(viewerId) } : {}),
    ...(body.replyTo ? { replyTo: body.replyTo } : {}),
    ...(body.turn_outcome ? { turnOutcome: body.turn_outcome } : {}),
    ...(body.truncated ? { truncated: true } : {}),
    createdAt: m.created_at, completedAt: m.completed_at ?? null,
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

// ---------------------------------------------------------------- 结构面（v1.5）
//
// 口径（DESIGN-20261206 v2.1 §2.1，别改回去）：
//   · 默认关（`external.structure_actions`），关着 403 EXT_STRUCTURE_OFF
//   · 只收 kind:'group'；私聊 / 加成员 / 改规则 / 删群 全部推 v1.6
//   · 规则白名单 7 键，混进白名单外的键 → 整个请求 400（不静默丢）
//   · 顺序钉死：幂等 → 配额（检查与自增同一同步段）→ 落库。**先幂等后配额**
//   · 建群动作写审计 `chat_create`；幂等的第二层（重启后）也是翻这份审计

/** 用户身份（与 orchestrator.ts:107 同一个常量值）。 */
const USER_ID = 'user:june';

/** 外部 agent 能设的群规则键。加键之前先想清：这是「外部能改系统行为」的边界。 */
export const EXT_RULE_KEYS = [
  'speak_policy',
  'pool_size',
  'max_speakers_per_round',
  'gate_mode',
  'agent_can_pass',
  'auto_continue',
  'cooldown_seconds',
] as const;
type ExtRuleKey = (typeof EXT_RULE_KEYS)[number];

/**
 * 规则值域校验。
 *
 * ★ 不是「复用内部 PUT /api/chats/:id 那套」—— 那个口**没有值域校验**，
 *   `rules` 直接 merge 进 `rules_json`（见逐行的 `updateChat`）。所以这里是新写的一张显式表，
 *   评审 v2 里我写「复用内部那套」是错的，v1.5 落地时按真实情况写。
 */
export function validateExtRules(
  input: Record<string, unknown>,
): { ok: true; rules: Partial<ChatRules> } | { ok: false; field: string } {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(input)) {
    const v = input[k];
    switch (k as ExtRuleKey) {
      case 'speak_policy':
        if (v !== 'mention' && v !== 'pooled') return { ok: false, field: k };
        out[k] = v;
        break;
      case 'gate_mode':
        if (v !== 'off' && v !== 'local' && v !== 'llm') return { ok: false, field: k };
        out[k] = v;
        break;
      case 'agent_can_pass':
      case 'auto_continue':
        if (typeof v !== 'boolean') return { ok: false, field: k };
        out[k] = v;
        break;
      case 'pool_size':
      case 'max_speakers_per_round':
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 20) return { ok: false, field: k };
        out[k] = v;
        break;
      case 'cooldown_seconds':
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 3600) return { ok: false, field: k };
        out[k] = v;
        break;
      default:
        return { ok: false, field: k };
    }
  }
  return { ok: true, rules: out as Partial<ChatRules> };
}

/** 进程内：当天成功建群的时间戳（与冷却同一套口径，重启清零 —— 见 KNOWN-ISSUES）。 */
const createLog = new Map<string, number[]>();
/** 进程内幂等缓存（第一层）；重启后由审计那一层兜（`findRecentChatCreate`）。 */
const recentCreates = new Map<string, { chatId: string; hash: string; ts: number }>();
/** 按 agentId 串行化「幂等查询 → 配额预留 → 落库」。 */
const createChains = new Map<string, Promise<unknown>>();

/**
 * ★★ v1.7.4：外部建群的**单日硬顶**。
 *
 *   它**不是**额度，是防失控的兜底（外部 agent 死循环建群 → 库和磁盘都会被撑爆）。
 *   所以：0 = 不限 之后仍然有它；触顶报 `EXT_CHAT_DAILY_CAP`，和用户设的额度 `EXT_CHAT_QUOTA` 分开。
 *   默认 200/天；`PODCHAT_EXT_CREATE_HARD_CAP` 可覆盖（验收脚本靠它把边界压到 2 来测）。
 */
const EXT_CREATE_HARD_CAP_DEFAULT = 200;
function extCreateHardCap(): number {
  const n = Number(process.env.PODCHAT_EXT_CREATE_HARD_CAP ?? EXT_CREATE_HARD_CAP_DEFAULT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : EXT_CREATE_HARD_CAP_DEFAULT;
}

function startOfToday(now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function usedToday(agentId: string, now = Date.now()): number {
  const arr = (createLog.get(agentId) ?? []).filter((t) => t >= startOfToday(now));
  createLog.set(agentId, arr);
  return arr.length;
}

function reserveCreate(agentId: string, now = Date.now()): void {
  const arr = createLog.get(agentId) ?? [];
  arr.push(now);
  createLog.set(agentId, arr);
}

function releaseCreate(agentId: string): void {
  createLog.get(agentId)?.pop();
}

/**
 * 按 agentId 串行化。
 * ★ 为什么必须有：审计是**异步刷盘**的，第二个请求可能在第一条落盘前就来查 ——
 *   不串行会建出两个群（A14 的变异就是去掉这一层，必须变红）。
 */
function withCreateLock<T>(agentId: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = createChains.get(agentId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  createChains.set(
    agentId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run as Promise<T>;
}
// ---------------------------------------------------------------- routes

let activeStopPresenceSweeper: (() => void) | null = null;
let activeStopMediaSweeper: (() => void) | null = null;

/** ★ v1.19.0：幂等停掉外部通道后台定时器（优雅停机阶段提前调用，onClose 再次调用亦安全） */
export function stopExtSweepers(): void {
  const stopP = activeStopPresenceSweeper;
  activeStopPresenceSweeper = null;
  try {
    stopP?.();
  } catch {
    /* ignore */
  }
  const stopM = activeStopMediaSweeper;
  activeStopMediaSweeper = null;
  try {
    stopM?.();
  } catch {
    /* ignore */
  }
}

export function registerExtRoutes(app: FastifyInstance, deps: { version: string }): void {
  stopExtSweepers();
  activeStopPresenceSweeper = startExtPresenceSweeper();
  activeStopMediaSweeper = startExtMediaSweeper();
  app.addHook('onClose', async () => {
    stopExtSweepers();
  });

  // ---------- 管理面（普通会话鉴权，不用 ext key） ----------
  app.get('/api/external/channel', async () => ({ enabled: getExternalSettings().enabled }));

  app.put<{ Body: { enabled?: boolean } }>('/api/external/channel', async (req) => {
    setExternalSettings({ enabled: !!req.body?.enabled });
    return { ok: true, ...getExternalSettings() };
  });

  app.get('/api/external/settings', async () => getExternalSettings());

  app.put<{
    Body: Partial<{
      enabled: boolean;
      mentionPassthrough: boolean;
      cooldownSec: number;
      quotaPer5min: number;
      maxPerChat: number;
      allowAdmin: boolean;
      structureActions: boolean;
      readWindow: number;
      chatCreatePerDay: number;
      exposePaths: boolean;
      imageEnabled: boolean;
      imagePerDay: number;
      imageMbPerDay: number;
      msgPerDay: number;
      allowExtToExtWake: boolean;
    }>;
  }>('/api/external/settings', async (req) => ({ ok: true, ...setExternalSettings(req.body ?? {}) }));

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

  app.post<{ Body: { agentId?: string; name?: string; force?: boolean } }>('/api/external/keys', async (req, reply) => {
    const agentId = req.body?.agentId;
    const agent = agentId ? getAgent(agentId) : null;
    if (!agent || agent.kind !== 'external') {
      reply.code(400);
      return { error: 'EXT_BAD_REQUEST', field: 'agentId' };
    }
    /**
     * ★★ v1.5.1：409 闸门 —— 同一个 agent 已经有未撤销的钥匙时，不给他再发一把。
     *
     *   为什么（实测）：2026-12-06 的活库里 9 把钥匙 = 2 把活的 + 7 把已撤销，
     *   **全部挂在同一个 agent 上**。根因不是忘了撤销，是「换个会话/换台机器就找不到 key，
     *   于是顺手再发一把」——每次新会话都可能多发一把。
     *
     *   · 不自动撤销旧的：撤销是破坏性动作，得用户自己点（force 只是「再发一把」，不是「换一把」）。
     *   · 只在 `!force` 时判；判与插入之间**不隔 await**，所以同一 agent 的并发请求
     *     会在同一个同步段里依次看到彼此的结果（accept-ext-keys 用并发两把钉住了这一点）。
     *   · 回执只回前缀，不回明文、不回 hash。
     */
    if (!req.body?.force) {
      const live = listExternalKeys(agent.id).filter((k) => k.revoked_at == null);
      if (live.length > 0) {
        reply.code(409);
        return {
          error: 'EXT_KEY_EXISTS',
          message: `这个 agent 已有 ${live.length} 把未撤销的钥匙；确认要再发一把请带 force:true`,
          existing: live.map((k) => ({ id: k.id, prefix: k.key_prefix, name: k.name, createdAt: k.created_at, lastUsedAt: k.last_used_at })),
        };
      }
    }
    const g = generateExternalKey();
    const row = insertExternalKey({ agent_id: agent.id, name: req.body?.name ?? null, key_hash: g.hash, key_prefix: g.prefix });
    // 明文只出现这一次
    return {
      key: { id: row.id, agentId: agent.id, name: row.name, prefix: row.key_prefix, createdAt: row.created_at },
      secret: g.secret,
      ...(req.body?.force ? { forced: true } : {}),
    };
  });

  app.delete<{ Params: { id: string } }>('/api/external/keys/:id', async (req, reply) => {
    const ok = revokeExternalKey(req.params.id);
    if (!ok) {
      reply.code(404);
      return { error: 'EXT_NO_KEY' };
    }
    return { ok: true };
  });

  // ---------- 外部图片上传（独立 Fastify 子作用域隔离流式 parser） ----------
  app.register(async (uploadScope) => {
    uploadScope.removeAllContentTypeParsers();
    uploadScope.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    uploadScope.post<{ Querystring: { name?: string } }>('/api/ext/uploads/image', async (req, reply) => {
      const payload = req.body as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
      const drainStreamSafely = (maxWaitMs = 2000): Promise<void> =>
        new Promise((resolve) => {
          if (!payload || typeof payload.on !== 'function' || payload.readableEnded || payload.destroyed) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, maxWaitMs);
          timer.unref?.();
          payload.on('error', finish);
          payload.once('end', finish);
          payload.once('close', finish);
          payload.resume();
        });

      const a = authenticate(req);
      if (!a.ok) {
        await drainStreamSafely(500);
        return fail(reply, a.fail);
      }
      const { agent, keyPrefix } = a.auth;
      if (rateLimited(agent.id, 'write')) {
        await drainStreamSafely(500);
        return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });
      }
      const cfg = getExternalSettings();
      if (!cfg.imageEnabled) {
        await drainStreamSafely(500);
        return extError(reply, 403, 'EXT_IMAGE_DISABLED', { message: '外部发图未开启（设置 → 外部）' });
      }

      const clRaw = req.headers['content-length'];
      if (clRaw !== undefined) {
        const cl = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw);
        if (Number.isFinite(cl) && cl > EXT_MAX_IMAGE_BYTES) {
          await drainStreamSafely(2000);
          reply.header('Connection', 'close');
          return extError(reply, 413, 'EXT_IMAGE_TOO_LARGE', { maxBytes: EXT_MAX_IMAGE_BYTES });
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let drainTimer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (drainTimer) clearTimeout(drainTimer);
          resolve();
        };
        payload.on('error', (err) => {
          if (tooLarge || settled) {
            done();
          } else {
            settled = true;
            if (drainTimer) clearTimeout(drainTimer);
            reject(err);
          }
        });
        payload.on('data', (chunk: Buffer | string) => {
          if (tooLarge) return;
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += b.length;
          if (total > EXT_MAX_IMAGE_BYTES) {
            tooLarge = true;
            chunks.length = 0;
            // 停止追加缓冲并安全排空剩余流，避免 Windows TCP RST 导致客户端拿不到 413 JSON
            drainTimer = setTimeout(done, 2000);
            drainTimer.unref?.();
            return;
          }
          chunks.push(b);
        });
        payload.once('end', done);
        payload.once('close', done);
      }).catch(() => {
        /* client aborted early */
      });

      if (tooLarge) {
        reply.header('Connection', 'close');
        return extError(reply, 413, 'EXT_IMAGE_TOO_LARGE', { maxBytes: EXT_MAX_IMAGE_BYTES });
      }

      const buf = Buffer.concat(chunks, total);
      const sniffed = sniffImageMime(buf);
      if (!sniffed) {
        return extError(reply, 400, 'EXT_UNSUPPORTED_IMAGE', { message: '仅支持 PNG / JPEG / WebP / GIF 真实图片字节' });
      }

      const rawName = typeof req.query?.name === 'string' ? req.query.name.trim().slice(0, 120) : '';
      const name = rawName || `image${sniffed.ext}`;

      try {
        const staged = await stageExtImage({
          agentId: agent.id,
          buf,
          mime: sniffed.mime,
          ext: sniffed.ext,
          name,
          settings: cfg,
        });
        logExtAdmin({
          ts: Date.now(),
          agentId: agent.id,
          keyPrefix,
          chatId: '',
          action: 'upload_image',
          ok: true,
          uploadId: staged.uploadId,
          mime: staged.mime,
          size: staged.size,
        });
        reply.code(201);
        return {
          ok: true,
          uploadId: staged.uploadId,
          mime: staged.mime,
          size: staged.size,
          sha256: staged.sha256,
          expiresAt: staged.expiresAt,
        };
      } catch (err) {
        if (err instanceof ExtMediaError) {
          return extError(reply, err.status, err.code, err.extra);
        }
        throw err;
      }
    });
  });

  /**
   * POST /api/ext/chats/:id/messages —— 外部写入（§4.4 / §5.4.1）。
   *
   * ★ 顺序写死：**落库 → 判闸（safe_mode → 冷却 → 配额 → claim）→ 补写 round_token → 广播 → 起轮**。
   *   除 dedupe 命中，每一条新落库都必须广播（none / busy / 冷却 也一样）。
   */
  app.post<{
    Params: { id: string };
    Body: {
      text?: string;
      replyTo?: string | null;
      trigger?: 'none' | 'round';
      clientMsgId?: string;
      attachments?: unknown;
    };
  }>('/api/ext/chats/:id/messages', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyId, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'write')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });
    if (isChatDeleting(req.params.id)) return extError(reply, 409, 'DELETE_IN_PROGRESS', { message: '会话正在删除中' });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });
    if (chat.archived) return extError(reply, 400, 'EXT_ARCHIVED', { chatId: chat.id });

    const b = req.body ?? {};
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (text.length > 4000) return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'text' });

    const parsedAttachments: { uploadId: string; name?: string }[] = [];
    if (b.attachments !== undefined) {
      if (!Array.isArray(b.attachments) || b.attachments.length < 1 || b.attachments.length > 4) {
        return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
      }
      const seenUploadIds = new Set<string>();
      for (const rawItem of b.attachments) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
        }
        const item = rawItem as Record<string, unknown>;
        if ('blob' in item) {
          return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
        }
        for (const k of Object.keys(item)) {
          if (k !== 'uploadId' && k !== 'name') {
            return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
          }
        }
        if (typeof item.uploadId !== 'string' || !item.uploadId.trim() || item.uploadId.trim().length > 64) {
          return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
        }
        if (item.name !== undefined && (typeof item.name !== 'string' || item.name.length > 200)) {
          return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
        }
        const uid = item.uploadId.trim();
        if (seenUploadIds.has(uid)) {
          return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'attachments' });
        }
        seenUploadIds.add(uid);
        parsedAttachments.push({
          uploadId: uid,
          ...(typeof item.name === 'string' ? { name: item.name } : {}),
        });
      }
    }

    if (!text && parsedAttachments.length === 0) {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'text' });
    }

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

    // ② enqueue：幂等查重优先（命中直接返 200 不碰 staging）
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

    const settingsAtWrite = getExternalSettings();
    if (parsedAttachments.length > 0 && !settingsAtWrite.imageEnabled) {
      return extError(reply, 403, 'EXT_IMAGE_DISABLED', { message: '外部发图未开启（设置 → 外部）' });
    }

    const quotaRes = await consumeExtMsgQuota(agent.id, settingsAtWrite.msgPerDay);
    if (!quotaRes.ok) {
      return extError(reply, 429, 'EXT_DAILY_WRITE_LIMIT', {
        limit: quotaRes.limit,
        retryAfterSec: quotaRes.retryAfterSec,
      });
    }

    let extRoundDowngraded = false;
    if (trigger === 'round') {
      const rounds = countExternalRoundsSinceUser(chat.id, session.id, maxSeq(chat.id));
      if (rounds.hasUserAnchor && rounds.externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER) {
        extRoundDowngraded = true;
      }
    }
    const effectiveTrigger: 'none' | 'round' = extRoundDowngraded ? 'none' : trigger;

    let msg: Message;
    if (parsedAttachments.length > 0) {
      let claimed: ClaimedExtUpload[];
      try {
        claimed = await claimExtUploads(agent.id, parsedAttachments);
      } catch (err) {
        await rollbackExtMsgQuota(agent.id, quotaRes.dayKey);
        if (err instanceof ExtMediaError) {
          return extError(reply, err.status, err.code, err.extra);
        }
        throw err;
      }
      const claimedIds = claimed.map((c) => c.entry.uploadId);
      try {
        const msgAttachments = claimed.map((c) => {
          const buf = fs.readFileSync(c.filePath);
          const blob = writeBlob(buf, c.entry.ext, 'blobs');
          return {
            blob,
            name: c.name,
            mime: c.entry.mime,
            size: c.entry.size,
            extUploadId: c.entry.uploadId,
          };
        });
        msg = appendExtMessage({
          chatId: chat.id,
          sessionId: session.id,
          senderKind: 'agent',
          senderId: agent.id,
          kind: text ? 'text' : 'image',
          body: {
            text,
            attachments: msgAttachments,
            ...(b.replyTo ? { replyTo: b.replyTo } : {}),
            ...(b.clientMsgId ? { clientMsgId: b.clientMsgId } : {}),
            external: { keyId, agentId: agent.id, trigger: effectiveTrigger },
          },
        });
      } catch (err) {
        await rollbackExtUploads(claimedIds);
        await rollbackExtMsgQuota(agent.id, quotaRes.dayKey);
        throw err;
      }
      await finalizeExtUploads(claimedIds);
    } else {
      try {
        msg = appendExtMessage({
          chatId: chat.id,
          sessionId: session.id,
          senderKind: 'agent',
          senderId: agent.id,
          kind: 'text',
          body: {
            text,
            ...(b.replyTo ? { replyTo: b.replyTo } : {}),
            ...(b.clientMsgId ? { clientMsgId: b.clientMsgId } : {}),
            external: { keyId, agentId: agent.id, trigger: effectiveTrigger },
          },
        });
      } catch (err) {
        await rollbackExtMsgQuota(agent.id, quotaRes.dayKey);
        throw err;
      }
    }

    // ③ 判闸：顺序写死（刹车优先于钱），只有 trigger:round 才走
    let reason:
      | 'none'
      | 'safe_mode'
      | 'trigger_cooldown'
      | 'trigger_quota'
      | 'busy'
      | 'internal'
      | 'no_speakers'
      | 'started'
      | 'ext_round_limit' = 'none';
    let retryAfterSec: number | null = null;
    let speakers: string[] = [];
    let roundToken: string | null = null;
    let claim: string | null = null;
    let extBrakeEpoch: BrakeEpoch | null = null;
    const rules = chatRules(chat);
    const settings = getExternalSettings();
    if (extRoundDowngraded) {
      reason = 'ext_round_limit';
    } else if (effectiveTrigger === 'round') {
      if (safeModeActive(rules)) {
        reason = 'safe_mode';
      } else {
        extBrakeEpoch = currentBrakeEpoch(chat.id);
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
          /**
           * ★★ v1.8：**先用外部回执里那个 `roundToken` 占住注册表**，不再是两个 ULID。
           *
           *   以前 `claim` 和回执里的 `roundToken` 是两个不同的 id（`tryClaimExternalRound` 自己生成一个，
           *   回执又生成一个），于是外部拿着回执里的 token 根本查不到「这一轮还在不在」——
           *   `/wait?roundToken=` 一进门就判成 `round_gone`（验收抓到的）。
           *   现在同一个：注册表 key = 消息上的 `round_token` = 回执里的 `roundToken`。
           */
          roundToken = ulid();
          claim = tryClaimExternalRound(chat.id, Date.now(), roundToken);
          if (!claim) reason = 'busy';
          else {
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
    notifyExtMessageFinalized(msg.id);
    emitUnread(chat.id);

    // ⑤ 入场视觉联动 + 起轮（claim 的所有权交给 startRoundFromMessage → runRound 的 finally）
    const hasImage = (fresh.body?.attachments ?? []).some((att) => (att.mime ?? '').startsWith('image/'));
    const visionMode = readVisionConfig().mode;
    const shouldRunVision = hasImage && (visionMode === 'vlm' || visionMode === 'both');
    let latestMsg = fresh;

    if (claim && roundToken && extBrakeEpoch !== null) {
      let brakedInVision = false;
      if (shouldRunVision) {
        const vRes = await runEntryVision({ chatId: chat.id, messageId: fresh.id, brakeEpoch: extBrakeEpoch });
        if (vRes.message) latestMsg = vRes.message;
        if (vRes.braked) {
          unregisterRound(chat.id, claim);
          reason = 'safe_mode';
          brakedInVision = true;
        }
      }
      if (!brakedInVision) {
        try {
          const started = startRoundFromMessage({
            chat,
            session,
            rules,
            roundToken,
            roundStartedAt: Date.now(),
            triggerText: text,
            textForPick: text,
            sourceMessage: latestMsg,
            sourceIsTrigger: true,
            regToken: claim,
            triggerSource: 'external:' + agent.id,
            brakeEpoch: extBrakeEpoch,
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
    } else if (shouldRunVision) {
      const epoch = currentBrakeEpoch(chat.id);
      void runEntryVision({ chatId: chat.id, messageId: fresh.id, brakeEpoch: epoch }).catch(() => {});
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
        ...(extRoundDowngraded ? { downgraded: true } : {}),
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
    if (isChatDeleting(req.params.id)) return extError(reply, 409, 'DELETE_IN_PROGRESS', { message: '会话正在删除中' });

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

    const latestSeqBeforeRound = maxSeq(chat.id);
    const extRounds = countExternalRoundsSinceUser(chat.id, session.id, latestSeqBeforeRound);
    if (extRounds.hasUserAnchor && extRounds.externalRoundsSinceUser >= SERVER_MAX_EXT_ROUNDS_SINCE_USER) {
      audit(false, 'ext_round_limit');
      return extError(reply, 429, 'EXT_ROUND_LIMIT', { limit: SERVER_MAX_EXT_ROUNDS_SINCE_USER });
    }

    const rules = chatRules(chat);
    const settings = getExternalSettings();
    if (safeModeActive(rules)) {
      audit(false, 'safe_mode');
      return { started: false, reason: 'safe_mode' };
    }
    const extRoundBrakeEpoch = currentBrakeEpoch(chat.id);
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
    /** ★ v1.8：注册表 key 就用回执里这个 `roundToken`（`/wait?roundToken=` 才查得到） */
    const roundToken = ulid();
    const claim = tryClaimExternalRound(chat.id, Date.now(), roundToken);
    if (!claim) {
      audit(false, 'busy');
      return { started: false, reason: 'busy' };
    }
    recordTrigger(chat.id);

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
        sourceIsTrigger: false,
        regToken: claim,
        triggerSource: 'external:' + agent.id,
        brakeEpoch: extRoundBrakeEpoch,
      });
      if (started.speakers.length === 0) {
        unregisterRound(chat.id, claim);
        audit(false, 'no_speakers');
        return { started: false, reason: 'no_speakers' };
      }
      recordExternalRoundTrigger(chat.id, session.id, Math.max(latestSeqBeforeRound, maxSeq(chat.id)));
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
    /**
     * ★★ v1.8：**游标不许推过未定稿**。
     *
     *   只夹 `latestSeq` 是不够的：#42 正在写、#43 已经定稿时，ack 43 会让 #42 写完了也永远读不到
     *   （小嘎 2026-12-08 的真事故：读完默认读只报「没有新消息」）。
     *   上限 = `readCap().cap`（最早一条未定稿 - 1，且不低于 floor）。
     *   ★ 卡住时不放行（等 N 秒就当他定稿）—— 那等于重新丢消息，评审三人明确反对。
     */
    const rc = readCap(chat.id, agent.id);
    const cursor = getCursor(chat.id, agent.id);
    const capped = wanted > rc.cap;
    const target = capped ? Math.max(rc.cap, cursor) : wanted;
    const r = advanceCursor(chat.id, agent.id, target);
    const clampReason = capped ? 'pending' : wanted !== Math.floor(raw) ? 'latest' : null;
    return {
      ok: true,
      seq: target,
      lastRead: r.lastRead,
      moved: r.moved,
      ...(clampReason ? { clampedTo: target, clampReason } : {}),
      /** v1.8：此刻还有几条在写（>0 就别指望「没新消息」== 没人回） */
      pending: rc.pending,
      cursorCap: rc.cap,
      unread: extUnread(chat.id, agent.id, r.lastRead),
      latestSeq: latest,
    };
  });

  // ---------- 数据面 ----------
  app.get('/api/ext/me', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyId, keyPrefix } = a.auth;
    const s = getExternalSettings();
    /**
     * ★★ v1.8：**文件区自报**（§3.4）。
     *
     *   `root` = 本机绝对路径。三道闸同时成立才给：① 回环地址 ② 没开局域网模式 ③ 用户开了
     *   `external.expose_paths`（默认关）。少一道就能从反代/隧道后面漏出去（小克 2026-12-08）。
     *   拿不到 `root` 时只给 `virtual` / `alias` —— 够它读（agent 走 `extra/<别名>/`），不够它拷。
     */
    /**
     * ★★ v1.8：**两道闸** —— 开关（用户显式同意）+ 调用来自回环。
     *
     *   曾加过第三道「没开局域网模式」，验收时发现它把功能在**最常见的配置里关死了**
     *   （本机开着局域网给手机用 → 连本地 DSH 都拿不到路径）。局域网直连的地址本来就是
     *   `192.168.x.x`、天然不是回环；只有反向代理/隧道会让它「看起来是回环」，
     *   而那种部署里 `expose_paths` 就是用户自己的选择 —— 写进 KNOWN-ISSUES 二·十六 #6，不再多加一道。
     */
    const canExposeRoot = s.exposePaths && isLoopbackAddress(req.socket?.remoteAddress);
    const extraRoots = readExtraRoots().map((r) => ({ alias: r.alias, ...(canExposeRoot ? { root: r.path } : {}) }));
    const sharedRoot = path.join(dataDir(), 'files', 'shared');
    return {
      agent: { id: agent.id, name: agent.name, handle: agent.handle, kind: agent.kind },
      key: { id: keyId, prefix: keyPrefix },
      /**
       * ★ v1.1：`admin` 是这个 agent **在当前这个 key 上**能用的辅助管理能力。
       *   ★ 全局开关关着 → 空数组（它自己就能判断「我能不能写笔记」，不用试探着调一次再收 403）。
       * ★ v1.5.1：`structureActions` / `chatCreatePerDay` 同理 —— 外部 agent 查自己能不能建群、
       *   今天还剩几个额度。以前这里没有，它只能试一次吃 403 `EXT_STRUCTURE_OFF`。
       * ★ v1.8：`exposePaths` 是「本机路径给不给」那个开关的当前值（`files` 块据此变化）。
       */
      channel: {
        enabled: s.enabled,
        admin: s.allowAdmin,
        structureActions: s.structureActions,
        chatCreatePerDay: s.chatCreatePerDay,
        exposePaths: s.exposePaths,
        imageEnabled: s.imageEnabled,
        imagePerDay: s.imagePerDay,
        imageMbPerDay: s.imageMbPerDay,
      },
      files: {
        shared: { virtual: 'shared/', ...(canExposeRoot ? { root: sharedRoot } : {}) },
        extraReadOnly: extraRoots,
      },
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
    if (fresh) {
      broadcast({ t: 'message', chatId: chat.id, msg: toMessageDtoForWire(fresh)! });
      emitUnread(chat.id);
    }
    return { ok: true, messageId: msg.id, sessionId: session.id, deduped: false };
  });

  // ---------- 结构面（v1.5）：外部 agent 自助建群 ----------
  app.post<{
    Body?: {
      kind?: string;
      title?: string;
      members?: unknown;
      rules?: Record<string, unknown>;
      inviteUser?: boolean;
      clientChatId?: string;
    };
  }>('/api/ext/chats', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'write')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    /** 失败也记账（「谁在敲门」比「谁进来了」更重要）；chatId 未知时留空串。 */
    const deny = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      logExtAdmin({
        ts: Date.now(),
        agentId: agent.id,
        keyPrefix,
        chatId: '',
        action: 'chat_create',
        ok: false,
        reason: error,
      });
      return extError(reply, status, error, extra);
    };

    const settings = getExternalSettings();
    if (!settings.structureActions) return deny(403, 'EXT_STRUCTURE_OFF', { message: '外部建群未开启（设置 → 外部）' });

    const b = req.body ?? {};
    // ① kind：本版只收 group
    if (b.kind !== undefined && b.kind !== 'group') return deny(400, 'EXT_BAD_REQUEST', { field: 'kind' });
    // ② title
    if (b.title !== undefined && typeof b.title !== 'string') return deny(400, 'EXT_BAD_REQUEST', { field: 'title' });
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (title.length > 80) return deny(400, 'EXT_BAD_REQUEST', { field: 'title' });
    // ③ members：1..8、去重、只收 hosted 且 enabled
    if (!Array.isArray(b.members)) return deny(400, 'EXT_BAD_MEMBER', { field: 'members' });
    const members = [...new Set(b.members.filter((m): m is string => typeof m === 'string' && !!m))];
    if (members.length < 1 || members.length > 8) return deny(400, 'EXT_BAD_MEMBER', { field: 'members', count: members.length });
    const badMembers = members.filter((id) => {
      const ag = getAgent(id);
      return !ag || ag.kind !== 'hosted' || ag.enabled !== 1;
    });
    if (badMembers.length) return deny(400, 'EXT_BAD_MEMBER', { unknown: badMembers });
    // ④ rules：白名单键，混进别的整个拒（不静默丢）
    const rawRules =
      b.rules && typeof b.rules === 'object' && !Array.isArray(b.rules) ? (b.rules as Record<string, unknown>) : {};
    const unknownKeys = Object.keys(rawRules).filter((k) => !(EXT_RULE_KEYS as readonly string[]).includes(k));
    if (unknownKeys.length) return deny(400, 'EXT_BAD_RULE', { unknown: unknownKeys });
    // ⑤ 值域
    const checked = validateExtRules(rawRules);
    if (!checked.ok) return deny(400, 'EXT_BAD_RULE', { field: checked.field });
    // ⑥ inviteUser / clientChatId
    if (b.inviteUser !== undefined && typeof b.inviteUser !== 'boolean') return deny(400, 'EXT_BAD_REQUEST', { field: 'inviteUser' });
    const inviteUser = b.inviteUser !== false;
    if (b.clientChatId !== undefined && (typeof b.clientChatId !== 'string' || b.clientChatId.length < 1 || b.clientChatId.length > 64)) {
      return deny(400, 'EXT_BAD_REQUEST', { field: 'clientChatId' });
    }
    const clientChatId = typeof b.clientChatId === 'string' ? b.clientChatId : '';
    const payloadHash = payloadFingerprint({ kind: 'group', title, members, rules: rawRules, inviteUser });

    const shapeOf = (chat: Chat) => ({
      id: chat.id,
      kind: chat.kind,
      title: chat.title,
      members: listMembers(chat.id),
      rules: chatRules(chat),
      archived: !!chat.archived,
    });

    /** ⑦ 幂等 → 配额 → 落库：同一个串行队列里，顺序不许换。 */
    type CreateOutcome =
      | { kind: 'created'; chat: Chat }
      | { kind: 'deduped'; chat: Chat }
      | { kind: 'conflict' }
      | { kind: 'quota'; limit: number }
      /** ★ v1.7.4：0 = 不限 之后的单日硬顶（防失控，不是用户额度） */
      | { kind: 'hardcap'; limit: number }
      | { kind: 'limit'; max: number };

    const outcome: CreateOutcome = await withCreateLock(agent.id, async (): Promise<CreateOutcome> => {
      if (clientChatId) {
        const memKey = agent.id + '::' + clientChatId;
        const mem = recentCreates.get(memKey);
        const hit =
          mem ??
          (() => {
            const old = findRecentChatCreate(agent.id, clientChatId);
            return old ? { chatId: old.chatId, hash: old.payloadHash ?? '', ts: old.ts } : null;
          })();
        /**
         * ★ 测试注入点（A14）：把延迟放在「查完幂等、还没落库」之间。
         *   没有串行队列时两个并发请求会都走到这里 → 都建一个群；
         *   有队列时第二个请求根本进不来。这条延迟本身不改变生产行为（默认 0）。
         */
        /**
         * ★ 测试注入点（A14）：把延迟放在「幂等查过、配额查过、还没预留」之间。
         *   没有串行队列时：同 id 的两个请求都会走到这里 → 各建一个群；
         *   配额边界那一组五个请求都会看到 used=0 → 建出五个。
         *   有队列时第二个请求根本进不来，两种情况都只按规矩建。
         *   生产环境这个值默认 0，不改变任何行为。
         */
        const inject = Number(process.env.PODCHAT_EXT_CREATE_DELAY_MS ?? 0);
        if (inject > 0) await new Promise((r) => setTimeout(r, inject));
        if (hit) {
          if (hit.hash && hit.hash !== payloadHash) return { kind: 'conflict' };
          const chat = getChat(hit.chatId);
          // 群被删了（或查到的是一条坏账）→ 当成没命中，继续建
          if (chat) return { kind: 'deduped', chat };
        }
      }

      const limit = settings.chatCreatePerDay;
      const used = usedToday(agent.id);
      /**
       * ★★ v1.7.4（六月 12-08 定）：`chatCreatePerDay = 0` 从「禁建」改成「**不限**」。
       *
       *   理由：已经有 `external.enabled` 这个总开关，不需要再用 0 当第二个「关」。
       *   实测踩过：设置页开关是开的，额度那格填 0，外部身份建群直接 429，
       *   而界面上看起来「建群是开的」—— 两个开关表达同一件事，必然有一种读法被误解。
       *
       *   ★ 但「不限」不是「不设防」：仍然 reserve、仍然计数（`used` 要能被 /me 看到，
       *     以后把额度调回正数时不会从 0 漏算），另有一个**单日硬顶**兜死循环。
       *     硬顶默认 200/天，可用 `PODCHAT_EXT_CREATE_HARD_CAP` 覆盖（验收脚本用它测边界）。
       *     触顶给的是 `EXT_CHAT_DAILY_CAP`，和「额度用完」的 `EXT_CHAT_QUOTA` 分开 ——
       *     前者是防失控的保护，后者是用户设的额度，外部 agent 看到的文案不一样。
       */
      if (limit > 0 && used >= limit) return { kind: 'quota', limit };
      const hardCap = extCreateHardCap();
      if (hardCap > 0 && used >= hardCap) return { kind: 'hardcap', limit: hardCap };

      /** ★ 第二处注入点：过了配额检查、还没预留（证明「检查与自增同一同步段」这条不变量）。 */
      const inject2 = Number(process.env.PODCHAT_EXT_CREATE_DELAY_MS ?? 0);
      if (inject2 > 0) await new Promise((r) => setTimeout(r, inject2));

      reserveCreate(agent.id);
      try {
        const chat = insertChat({
          kind: 'group',
          title: title || null,
          members: [agent.id, ...members, ...(inviteUser ? [USER_ID] : [])],
          rules: checked.rules,
          // ★ v1.7：与成员行同一条 INSERT 路径落库，不做「先建群再补写」
          createdBy: agent.id,
        });
        if (clientChatId) {
          recentCreates.set(agent.id + '::' + clientChatId, { chatId: chat.id, hash: payloadHash, ts: Date.now() });
        }
        logExtAdmin({
          ts: Date.now(),
          agentId: agent.id,
          keyPrefix,
          chatId: chat.id,
          action: 'chat_create',
          payloadHash,
          ok: true,
          kind: 'group',
          membersCount: listMembers(chat.id).length,
          inviteUser,
          ...(clientChatId ? { clientChatId } : {}),
        });
        return { kind: 'created', chat };
      } catch (e) {
        // 落库失败 → 把预留的那个名额退回来（只成功才计数）
        releaseCreate(agent.id);
        if (e instanceof ExternalMemberLimitError) return { kind: 'limit', max: e.max };
        throw e;
      }
    });

    if (outcome.kind === 'conflict') {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: '', action: 'chat_create', ok: false, reason: 'idempotency_conflict' });
      return extError(reply, 409, 'EXT_IDEMPOTENCY_CONFLICT', { clientChatId });
    }
    if (outcome.kind === 'quota') {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: '', action: 'chat_create', ok: false, reason: 'chat_quota' });
      return extError(reply, 429, 'EXT_CHAT_QUOTA', {
        limit: outcome.limit,
        retryAfterSec: Math.max(1, Math.ceil((startOfToday() + 24 * 3600_000 - Date.now()) / 1000)),
      });
    }
    if (outcome.kind === 'hardcap') {
      // ★ v1.7.4：0 = 不限 之后的单日硬顶（防失控，不是用户额度）
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: '', action: 'chat_create', ok: false, reason: 'chat_hard_cap' });
      return extError(reply, 429, 'EXT_CHAT_DAILY_CAP', {
        limit: outcome.limit,
        retryAfterSec: Math.max(1, Math.ceil((startOfToday() + 24 * 3600_000 - Date.now()) / 1000)),
      });
    }
    if (outcome.kind === 'limit') {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: '', action: 'chat_create', ok: false, reason: 'external_member_limit' });
      return extError(reply, 409, 'EXT_TOO_MANY_IN_CHAT', { max: outcome.max });
    }

    if (outcome.kind === 'created') broadcast({ t: 'chats_changed' });
    return { chat: shapeOf(outcome.chat), deduped: outcome.kind === 'deduped' };
  });

  // ---------- 结构面（v1.7）：加成员 / 退自己 / 改规则 ----------
  //
  // 三个口共用同一道门禁，顺序见 DESIGN `external-structure2` §3.0：
  //   认证 → 限流 → 结构口开关 → 「不存在或非成员」合并 404 → 归档 400。
  // ★ 404 合并：分开的话，非成员能靠 404/403 的差别探出这个群存不存在。

  /** 成员的对外形状（与 `GET /api/ext/chats` 同一份口径）。 */
  const extMemberShapes = (chatId: string, selfId: string) =>
    listMembers(chatId).map((id) => {
      const ag = getAgent(id);
      return {
        id,
        name: ag?.name ?? (id === USER_ID ? userName() : id),
        handle: ag?.handle ?? null,
        kind: id.startsWith('user:') ? 'user' : ag?.kind === 'external' ? 'external' : 'hosted',
        external: ag?.kind === 'external',
        self: id === selfId,
      };
    });

  type StructAction = 'chat_member_add' | 'chat_member_remove' | 'chat_rules';

  /**
   * 三个结构口共用的门禁。通过 → 返回上下文；不通过 → 已经回过 reply，返回 null。
   * ★ 失败也写审计（「谁在敲门」比「谁进来了」更重要）。
   */
  const structureGate = (
    req: FastifyRequest,
    reply: FastifyReply,
    action: StructAction,
  ): { agent: Agent; keyPrefix: string; chat: Chat } | null => {
    const a = authenticate(req);
    if (!a.ok) {
      fail(reply, a.fail);
      return null;
    }
    const { agent, keyPrefix } = a.auth;
    if (rateLimited(agent.id, 'write')) {
      extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });
      return null;
    }
    const chatId = (req.params as { id?: string } | undefined)?.id ?? '';
    const chat = chatId ? getChat(chatId) : null;
    const deny = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: chat?.id ?? chatId, action, ok: false, reason: error });
      return extError(reply, status, error, extra);
    };
    if (!getExternalSettings().structureActions) {
      deny(403, 'EXT_STRUCTURE_OFF', { message: '外部结构操作未开启（设置 → 外部）' });
      return null;
    }
    // ★ 不存在 与 非成员 返回同一个码：不给探测面
    if (!chat || !memberOf(chat.id, agent.id)) {
      deny(404, 'EXT_NO_CHAT', { chatId });
      return null;
    }
    if (chat.archived) {
      deny(400, 'EXT_ARCHIVED', { chatId: chat.id });
      return null;
    }
    return { agent, keyPrefix, chat };
  };

  app.post<{ Params: { id: string }; Body?: { agentIds?: unknown } }>('/api/ext/chats/:id/members', async (req, reply) => {
    const ctx = structureGate(req, reply, 'chat_member_add');
    if (!ctx) return reply;
    const { agent, keyPrefix, chat } = ctx;
    const deny = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: chat.id, action: 'chat_member_add', ok: false, reason: error });
      return extError(reply, status, error, extra);
    };

    const b = req.body ?? {};
    if (!Array.isArray(b.agentIds)) return deny(400, 'EXT_BAD_MEMBER', { field: 'agentIds' });
    const ids = [...new Set(b.agentIds.filter((x): x is string => typeof x === 'string' && !!x))];
    if (ids.length < 1 || ids.length > 8) return deny(400, 'EXT_BAD_MEMBER', { field: 'agentIds', count: ids.length });
    // ★ 整包拒：混进一个坏的，一个都不加（可预测比「部分成功」好）
    const bad = ids.filter((id) => {
      const ag = getAgent(id);
      return !ag || ag.kind !== 'hosted' || ag.enabled !== 1;
    });
    if (bad.length) return deny(400, 'EXT_BAD_MEMBER', { unknown: bad });

    const current = listMembers(chat.id);
    const skipped = ids.filter((id) => current.includes(id));
    const toAdd = ids.filter((id) => !current.includes(id));
    // 读当前 hosted 数 + 判断 + 插入在同一个同步段（`node:sqlite` 同步 API，中间不隔 await）
    const hostedNow = current.filter((id) => getAgent(id)?.kind === 'hosted').length;
    if (hostedNow + toAdd.length > 8) return deny(400, 'EXT_TOO_MANY_HOSTED', { limit: 8, hostedNow });

    for (const id of toAdd) addMember(chat.id, id, 'member');
    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: 'chat_member_add',
      payloadHash: payloadFingerprint({ agentIds: ids }),
      ok: true,
      added: toAdd.length,
      skipped: skipped.length,
    });
    broadcast({ t: 'chats_changed' });
    return { ok: true, members: extMemberShapes(chat.id, agent.id), added: toAdd, skipped };
  });

  app.delete<{ Params: { id: string; memberId: string } }>('/api/ext/chats/:id/members/:memberId', async (req, reply) => {
    const ctx = structureGate(req, reply, 'chat_member_remove');
    if (!ctx) return reply;
    const { agent, keyPrefix, chat } = ctx;
    const deny = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: chat.id, action: 'chat_member_remove', ok: false, reason: error });
      return extError(reply, status, error, extra);
    };

    if (req.params.memberId !== agent.id) return deny(403, 'EXT_NOT_SELF', { memberId: req.params.memberId });
    /**
     * ★ 内部口那条不变量：群不能一个 agent 都不剩（删空了 `pickSpeakers` 候选池为空，
     *   「发了消息没人回」而且一个提示都没有）。外部退自己同样守这条。
     *   判据是「除我之外还有没有 agent 成员」——hosted 与外部都算（六月不是 agent）。
     */
    const others = listMembers(chat.id).filter((id) => id !== agent.id && id !== USER_ID);
    if (others.length === 0) return deny(400, 'EXT_LAST_AGENT', { chatId: chat.id });

    removeMember(chat.id, agent.id);
    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: 'chat_member_remove',
      payloadHash: payloadFingerprint({ memberId: agent.id }),
      ok: true,
      leftAfter: others.length,
    });
    broadcast({ t: 'chats_changed' });
    return { ok: true, members: extMemberShapes(chat.id, agent.id) };
  });

  app.put<{ Params: { id: string }; Body?: { rules?: unknown } }>('/api/ext/chats/:id/rules', async (req, reply) => {
    const ctx = structureGate(req, reply, 'chat_rules');
    if (!ctx) return reply;
    const { agent, keyPrefix, chat } = ctx;
    const deny = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      logExtAdmin({ ts: Date.now(), agentId: agent.id, keyPrefix, chatId: chat.id, action: 'chat_rules', ok: false, reason: error });
      return extError(reply, status, error, extra);
    };

    const raw = (req.body ?? {}).rules;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny(400, 'EXT_BAD_REQUEST', { field: 'rules' });
    const src = raw as Record<string, unknown>;
    const keys = Object.keys(src);
    // ★ 空对象 400：既能理解成「不改」也能理解成「清空」，静默成功等于把歧义留给调用方
    if (keys.length === 0) return deny(400, 'EXT_BAD_REQUEST', { field: 'rules', message: '要改哪个键就传哪个键；null = 删掉它' });
    const unknownKeys = keys.filter((k) => !(EXT_RULE_KEYS as readonly string[]).includes(k));
    if (unknownKeys.length) return deny(400, 'EXT_BAD_RULE', { unknown: unknownKeys });

    /**
     * ★ `null` 必须在 `validateExtRules()` **之前**放行：它是「删掉这个键」，
     *   不是一个合法值。先验值的话 `null` 会被判非法（或为了放过它把校验绕过去）。
     */
    const toSet = Object.fromEntries(keys.filter((k) => src[k] !== null).map((k) => [k, src[k]]));
    const checked = validateExtRules(toSet);
    if (!checked.ok) return deny(400, 'EXT_BAD_RULE', { field: checked.field });

    /**
     * ★★ v1.7.1：群在「跟随全局」（`rules_mode: 'inherit'`）时，这 7 个键写进去也不生效 ——
     *   `chatRules()` 会整份吃全局，本群 `rules_json` 里的值被盖住。v1.7.0 照样落库 + 回 200，
     *   回显却是全局值，等于「假装成功」（2026-12-07 用真 key 调插件时抓到：写 pool_size=3，
     *   回显 4，查库确实是 3 但行为不变）。
     *   ★ 顺序：放在值域校验之后 —— 参数错的仍然回 `EXT_BAD_RULE`，只有「参数对但改不动」才回这个。
     *   ★ `rules_mode` 本身不进 `EXT_RULE_KEYS`：否则外部 key 就能把群切成独立配置，
     *     那是改群的行为模式，权限比「改几个数值」大一圈。
     */
    if (chatRules(chat).rules_mode === 'inherit') return deny(400, 'EXT_RULES_INHERITED', { chatId: chat.id });

    const patch: Record<string, unknown> = { ...checked.rules };
    for (const k of keys) if (src[k] === null) patch[k] = null;
    // ★ 原样 merge：`rules_json` 里非白名单的键一个都不动（`updateChat` 会洗掉它们）
    const updated = patchChatRulesRaw(chat.id, patch);

    logExtAdmin({
      ts: Date.now(),
      agentId: agent.id,
      keyPrefix,
      chatId: chat.id,
      action: 'chat_rules',
      payloadHash: payloadFingerprint({ rules: src }),
      ok: true,
      keys: keys.length,
    });
    broadcast({ t: 'chats_changed' });
    // 回显只回白名单 7 键（不把内部键透传出去）
    const eff = chatRules(updated ?? chat) as unknown as Record<string, unknown>;
    const shown: Record<string, unknown> = {};
    for (const k of EXT_RULE_KEYS) shown[k] = eff[k];
    return { ok: true, rules: shown };
  });

  app.post('/api/ext/heartbeat', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });
    const res = recordExtHeartbeat(agent.id);
    return {
      ok: true,
      online: res.online,
      ttlSec: res.ttlSec,
      activeWaits: res.activeWaits,
      serverTime: res.serverTime,
    };
  });

  app.get('/api/ext/chats', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const now = getExtPresenceNow();
    const mePresence = getExtPresence(agent.id, now);
    const settings = getExternalSettings();
    const chats = listChats(true).filter((c) => memberOf(c.id, agent.id));
    return {
      me: {
        id: agent.id,
        name: agent.name,
        handle: agent.handle ?? null,
        online: mePresence.online,
        lastSeenAt: mePresence.lastSeenAt,
      },
      chats: chats.map((c) => {
        const latest = maxSeq(c.id);
        const cursor = getCursor(c.id, agent.id);
        const wb = windowBounds(c.id, agent.id, cursor);
        const session = resolveExtSendSession(c.id) ?? latestSession(c.id);
        const members = listMembers(c.id).map((id) => {
          const ag = getAgent(id);
          const presence = ag?.kind === 'external' ? getExtPresence(id, now) : null;
          return {
            id,
            name: ag?.name ?? (id === USER_ID ? userName() : id),
            handle: ag?.handle ?? null,
            kind: id.startsWith('user:') ? 'user' : ag?.kind === 'external' ? 'external' : 'hosted',
            external: ag?.kind === 'external',
            self: id === agent.id,
            ...(presence ? { online: presence.online, lastSeenAt: presence.lastSeenAt } : {}),
          };
        });
        return {
          id: c.id,
          kind: c.kind,
          title: c.title,
          archived: !!c.archived,
          /** ★ v1.7：谁建的（NULL = 内部建的或存量）；agent 删了名字查不到，id 仍在 */
          createdBy: c.created_by ?? null,
          createdByName: c.created_by ? (getAgent(c.created_by)?.name ?? null) : null,
          latestSeq: latest,
          lastRead: cursor,
          unread: extUnread(c.id, agent.id, cursor),
          sessionId: session?.id ?? null,
          /**
           * ★ v1.7.1：策略字段跟不跟全局。`inherit` 时 `PUT /rules` 的 7 个键全部无效
           *   （那个口会回 400 `EXT_RULES_INHERITED`）—— 外部 agent 不用试探一次才知道。
           *   DM 没有「跟随全局」这回事，给 null。
           */
          rulesMode: c.kind === 'group' ? chatRules(c).rules_mode : null,
          readStart: wb.readStart,
          windowStart: wb.windowStart,
          window: wb.window,
          chat: { safeMode: chatRules(c).safe_mode === true, roundActive: false, triggerCooldownSec: 0, triggerQuotaLeft: settings.quotaPer5min, visionPending: 0 },
          members,
        };
      }),
    };
  });

  /**
   * ★★ v1.8：**只读 agent 目录**（§3.3）。
   *
   *   外部身份建群/加人要的是 hosted agent 的**完整 id**，而 `GET /api/ext/chats` 只回「我在里面」
   *   的群的成员表 —— 没同群过的 agent 就查不到（小嘎 2026-12-08 第 3 条）。
   *   ★ 门禁和建群同一道：`structure_actions` 关着回 `EXT_STRUCTURE_OFF`。理由：这些 id 只用来建群，
   *     结构口关着时列出来也没地方用（评审三人一致）。
   *   ★ 只列 `kind='hosted' && enabled`（= 建群能收的那些）；`user` 不是 agent，不列。
   */
  app.get('/api/ext/agents', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });
    const settings = getExternalSettings();
    if (!settings.structureActions) return extError(reply, 403, 'EXT_STRUCTURE_OFF', { chatId: null });

    const all = listAgents().filter((x) => x.kind === 'hosted' && x.enabled);
    return {
      agents: all.map((x) => ({ id: x.id, name: x.name, handle: x.handle, kind: 'hosted', enabled: true })),
      total: all.length,
    };
  });

  /**
   * ★★ v1.8：**等一轮**（§3.2）。外部身份用它替代 sleep 45/60/90/150 秒。
   *
   * 返回条件（先到先得，见 DESIGN-20261208 定稿 v5 §3.2）：
   *   · `round_gone` —— 给了 `roundToken` 但入口时它就不在注册表里（那一轮已经结束/从没开过）
   *   · `interrupted` —— 入口之后**新增**了 `interrupted`（等的时候那一轮被重启/崩溃腰斩）
   *   · `quiet` —— `untilQuiet=1` 且「见过轮」且现在没轮、没有未定稿（**不看 count**，全员 pass 也能出 0 条）
   *   · `count` —— `untilQuiet=0` 时凑够 `count` 条已定稿
   *   · `timeout` —— 到时间（不是错误）
   *
   * ★ 永不推进游标（回执没进上下文也不能丢）；客户端拿 `cursorCap` 自己 ack。
   * ★ 只回**已定稿**消息（半截正文会误导调用方）。
   */
  app.get<{
    Params: { id: string };
    Querystring: { since?: string; count?: string; timeoutSec?: string; untilQuiet?: string; roundToken?: string };
  }>('/api/ext/chats/:id/wait', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const chat = getChat(req.params.id);
    if (!chat) return extError(reply, 404, 'EXT_NO_CHAT', { chatId: req.params.id });
    if (!memberOf(chat.id, agent.id)) return extError(reply, 403, 'EXT_NOT_MEMBER', { chatId: chat.id });

    const q = req.query ?? {};
    const num = (v: string | undefined, dflt: number | undefined): number | undefined => {
      if (v === undefined || v === '') return dflt;
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n) : Number.NaN;
    };
    const sinceRaw = num(q.since, undefined);
    const countRaw = num(q.count, 1);
    const timeoutRaw = num(q.timeoutSec, 60);
    if (Number.isNaN(sinceRaw as number) || Number.isNaN(countRaw as number) || Number.isNaN(timeoutRaw as number) || (sinceRaw !== undefined && sinceRaw < 0)) {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: sinceRaw === undefined || Number.isFinite(sinceRaw) ? 'count/timeoutSec' : 'since' });
    }
    const untilQuiet = q.untilQuiet === '1';
    const roundToken = typeof q.roundToken === 'string' && q.roundToken.trim() ? q.roundToken.trim() : null;
    const countWanted = Math.min(50, Math.max(1, countRaw as number));
    const timeoutMs = Math.min(240, Math.max(1, timeoutRaw as number)) * 1000;

    const cursor = getCursor(chat.id, agent.id);
    const rc0 = readCap(chat.id, agent.id);
    const since = Math.max(sinceRaw ?? cursor, rc0.floor);
    const startedAt = Date.now();
    const epochAtEntry = roundEpoch(chat.id);
    /** ★ 入口快照：旧 `interrupted` 积压（重启当天）不算「等的时候被腰斩」 */
    const interruptedAtEntry = extCountMessages(chat.id, { since, status: 'interrupted' });

    const waitToken = ulid();
    const entered = tryEnterExtWait(agent.id, waitToken);
    if (!entered.ok) {
      return extError(reply, 429, 'EXT_TOO_MANY_WAITS', { max: entered.max });
    }

    let sawRound = false;
    let everActive = false;
    let closed = false;
    let shutdownInterrupted = false;
    let wakeResolve: (() => void) | null = null;
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingWake = false;

    const triggerWake = () => {
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      if (wakeResolve) {
        const fn = wakeResolve;
        wakeResolve = null;
        fn();
      } else {
        pendingWake = true;
      }
    };

    const offExtEvent = onExtEvent((ev) => {
      if (ev.type === 'shutdown') {
        shutdownInterrupted = true;
        triggerWake();
        return;
      }
      if (ev.chatId === chat.id) {
        triggerWake();
      }
    });

    const onClose = () => {
      if (!reply.raw.writableEnded) {
        closed = true;
        leaveExtWait(agent.id, waitToken, { aborted: true });
        triggerWake();
      }
    };
    reply.raw.on('close', onClose);

    try {
      let reason: 'round_gone' | 'interrupted' | 'quiet' | 'count' | 'timeout' | 'closed' | 'chat_gone' = 'timeout';
      for (;;) {
        if (closed) {
          reason = 'closed';
          break;
        }
        if (shutdownInterrupted) {
          reason = 'interrupted';
          break;
        }
        if (!getChat(chat.id) || isChatDeleting(chat.id)) {
          reason = 'chat_gone';
          break;
        }
        const rc = readCap(chat.id, agent.id);
        const finalCount = extCountMessages(chat.id, { since, status: 'final' });
        const interruptedNow = extCountMessages(chat.id, { since, status: 'interrupted' });
        const busy = roundToken ? isRoundActive(chat.id, roundToken) : activeRounds(chat.id) > 0;
        if (roundToken) {
          if (busy) everActive = true;
          else if (!everActive) {
            reason = 'round_gone';
            break;
          }
        }
        if (busy || rc.pending > 0 || roundEpoch(chat.id) > epochAtEntry) sawRound = true;
        if (interruptedNow > interruptedAtEntry) {
          reason = 'interrupted';
          break;
        }
        if (untilQuiet) {
          if (sawRound && !busy && rc.pending === 0) {
            reason = 'quiet';
            break;
          }
        } else if (finalCount >= countWanted) {
          reason = 'count';
          break;
        }
        const remainingMs = timeoutMs - (Date.now() - startedAt);
        if (remainingMs <= 0) {
          reason = 'timeout';
          break;
        }
        if (pendingWake) {
          pendingWake = false;
          continue;
        }
        await new Promise<void>((resolve) => {
          wakeResolve = resolve;
          wakeTimer = setTimeout(() => {
            wakeTimer = null;
            if (wakeResolve === resolve) {
              wakeResolve = null;
              resolve();
            }
          }, Math.min(1000, remainingMs));
          wakeTimer.unref?.();
        });
      }

      if (reason === 'chat_gone') {
        return {
          messages: [],
          spoke: 0,
          pending: 0,
          interrupted: 0,
          quiet: true,
          sawRound,
          reason: 'chat_gone',
          timedOut: false,
          waitedMs: Date.now() - startedAt,
          window: extReadWindow(),
          windowStart: rc0.floor,
          cursorCap: rc0.cap,
          cursor: { lastRead: cursor, latestSeq: rc0.latestSeq, advanced: false },
          ...(sinceRaw !== undefined && sinceRaw < rc0.floor ? { clampedTo: rc0.floor } : {}),
          hasMore: false,
        };
      }

      const rc = readCap(chat.id, agent.id);
      const rows = extReadMessages(chat.id, { kinds: EXT_READ_KINDS, floor: rc.floor, since, limit: 50, finalOnly: true });
      const agents = agentMapFor(chat.id);
      const messages = rows.map((m) => toExtMessageDto(m, agents, agent.id));
      const spoke = extCountMessages(chat.id, { since, status: 'final' });
      return {
        messages,
        /** 这次等到的已定稿条数（可以是 0：一轮跑完没人说话） */
        spoke,
        pending: rc.pending,
        interrupted: extCountMessages(chat.id, { since, status: 'interrupted' }),
        quiet: !(roundToken ? isRoundActive(chat.id, roundToken) : activeRounds(chat.id) > 0),
        sawRound,
        reason,
        timedOut: reason === 'timeout',
        waitedMs: Date.now() - startedAt,
        window: extReadWindow(),
        windowStart: rc.floor,
        /** 客户端该 ack 到哪（永不自动推进） */
        cursorCap: rc.cap,
        cursor: { lastRead: getCursor(chat.id, agent.id), latestSeq: rc.latestSeq, advanced: false },
        ...(sinceRaw !== undefined && sinceRaw < rc.floor ? { clampedTo: rc.floor } : {}),
        hasMore: rows.length >= 50,
      };
    } finally {
      offExtEvent();
      reply.raw.off('close', onClose);
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      wakeResolve = null;
      leaveExtWait(agent.id, waitToken, { aborted: closed });
    }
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
      /** v1.8：权限底与游标上限都从 `readCap()` 来（未定稿不占窗口名额、不许被游标越过） */
      const rc = readCap(chat.id, agent.id, { scope, sessionId: scope === 'session' ? session?.id : undefined });
      const floor = rc.floor;

      // since 缺省 → readStart；before 模式也夹 floor（★ v1.8.1 F1：floor 是硬下界，不是可选项）
      const start = since === undefined ? Math.max(cursor, floor) : Math.max(since, floor);
      const beforeSeq = before;

      const rows = extReadMessages(chat.id, {
        kinds: EXT_READ_KINDS,
        floor,
        since: beforeSeq === undefined ? start : floor,
        before: beforeSeq,
        limit,
        sessionId: scope === 'session' ? session?.id : undefined,
      });
      const agents = agentMapFor(chat.id);
      const messages = rows.map((m) => toExtMessageDto(m, agents, agent.id));

      // 只在尾部模式（没给 since/before）推进游标；before 永不推进
      const wantAdvance = q.advance !== '0' && since === undefined && before === undefined && rows.length > 0;
      const lastSeq = rows.length ? rows[rows.length - 1]!.seq : null;
      /**
       * ★★ v1.8：默认推进也要夹 `rc.cap`（和 `POST /read` 同一个上限）。
       *   不夹的话「默认读」会替客户端把游标推过正在写的那条 —— 那条写完了就再也读不到。
       *   `Math.max(rc.cap, cursor)` 保证只前进不倒退（`advanceCursor` 本身也单调）。
       */
      const advancedTo = wantAdvance && lastSeq != null ? Math.min(lastSeq, Math.max(rc.cap, cursor)) : null;
      if (advancedTo != null && advancedTo > 0) advanceCursor(chat.id, agent.id, advancedTo);
      const advanced = advancedTo != null && advancedTo > cursor;

      return {
        messages,
        sessionId: session?.id ?? null,
        ...(scope === 'session' ? { sessionStatus: session?.status ?? null, note: 'scope_session_no_advance' } : {}),
        window: extReadWindow(),
        windowStart: floor,
        /** v1.8：还有几条在写（>0 = 「没有新消息」不等于「没人回」） */
        pending: rc.pending,
        /** v1.8：客户端该 ack 到哪。别自己按 `messages[last].seq` 推（页里可能看不到更早的未定稿） */
        cursorCap: rc.cap,
        ...(since !== undefined && since < floor ? { clampedTo: floor } : {}),
        cursor: { lastRead: advancedTo ?? cursor, latestSeq: rc.latestSeq, advanced: !!advanced },
        hasMore: rows.length >= limit,
      };
    },
  );

  /**
   * GET /api/ext/events/wait —— 事件驱动跨群聚合长轮询（v1.18.0 B2，DESIGN v5.1 §3.1.2）。
   *
   * 零漏事件执行序：
   *   1. 强校验 cursors（cursors=init 立即返未归档群 latestCursors，绝不读写服务端 cursors 表）
   *   2. tryEnterExtWait 并发准入（上限 8）
   *   3. 先挂 onExtEvent 临时监听器，再执行 SQLite 初扫，按 (chatId, seq) 去重合并
   *   4. 出队前复查 deleted===0 并跑 evaluateExtWake；wakeOnly=1 时被压制不出队但 nextCursors 照常推进
   *   5. 挂起等待：有效群 message_final 50ms 微聚合，chat_closed 立即醒；finally 无条件清理
   */
  app.get<{
    Querystring: { cursors?: string; wakeOnly?: string; timeoutSec?: string; limit?: string };
  }>('/api/ext/events/wait', async (req, reply) => {
    const a = authenticate(req);
    if (!a.ok) return fail(reply, a.fail);
    const { agent } = a.auth;
    if (rateLimited(agent.id, 'read')) return extError(reply, 429, 'EXT_RATE_LIMITED', { retryAfterSec: 60 });

    const q = req.query ?? {};
    const rawCursors = typeof q.cursors === 'string' ? q.cursors.trim() : '';
    if (!rawCursors) {
      return extError(reply, 400, 'EXT_BAD_CURSORS');
    }

    if (rawCursors === 'init') {
      const latestCursors: Record<string, number> = {};
      for (const c of listChats(false)) {
        if (!c.archived && memberOf(c.id, agent.id)) {
          latestCursors[c.id] = readCap(c.id, agent.id).cap;
        }
      }
      return {
        reason: 'init' as const,
        latestCursors,
        serverTime: getExtPresenceNow(),
      };
    }

    const parts = rawCursors.split(',');
    if (parts.length < 1 || parts.length > 50) {
      return extError(reply, 400, 'EXT_BAD_CURSORS');
    }

    const cursorMap = new Map<string, number>();
    for (const part of parts) {
      if (!part) return extError(reply, 400, 'EXT_BAD_CURSORS');
      const idx = part.indexOf(':');
      if (idx <= 0 || part.lastIndexOf(':') !== idx) {
        return extError(reply, 400, 'EXT_BAD_CURSORS');
      }
      const chatId = part.slice(0, idx);
      const seqStr = part.slice(idx + 1);
      if (!chatId || /\s/.test(chatId) || !/^\d+$/.test(seqStr)) {
        return extError(reply, 400, 'EXT_BAD_CURSORS');
      }
      const seq = Number(seqStr);
      if (!Number.isSafeInteger(seq) || seq < 0) {
        return extError(reply, 400, 'EXT_BAD_CURSORS');
      }
      if (cursorMap.has(chatId)) {
        return extError(reply, 400, 'EXT_BAD_CURSORS');
      }
      cursorMap.set(chatId, seq);
    }

    const wakeOnlyRaw = q.wakeOnly === undefined || q.wakeOnly === '' ? '1' : q.wakeOnly;
    if (wakeOnlyRaw !== '1' && wakeOnlyRaw !== '0') {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: 'wakeOnly' });
    }
    const wakeOnly = wakeOnlyRaw === '1';

    const parseOptInt = (v: string | undefined, dflt: number): number => {
      if (v === undefined || v === '') return dflt;
      const n = Number(v);
      return Number.isFinite(n) ? Math.floor(n) : Number.NaN;
    };
    const timeoutRaw = parseOptInt(q.timeoutSec, 55);
    const limitRaw = parseOptInt(q.limit, 20);
    if (Number.isNaN(timeoutRaw) || Number.isNaN(limitRaw)) {
      return extError(reply, 400, 'EXT_BAD_REQUEST', { field: Number.isNaN(timeoutRaw) ? 'timeoutSec' : 'limit' });
    }
    const timeoutSec = Math.min(240, Math.max(1, timeoutRaw));
    const timeoutMs = timeoutSec * 1000;
    const hardTimeoutMs = timeoutMs + 5_000;
    const limit = Math.min(50, Math.max(1, limitRaw));

    const waitToken = ulid();
    const entered = tryEnterExtWait(agent.id, waitToken, MAX_CONCURRENT_WAITS);
    if (!entered.ok) {
      return extError(reply, 429, 'EXT_TOO_MANY_WAITS', { max: entered.max });
    }

    const validChats = new Map<string, number>();
    const removedSet = new Set<string>();
    for (const [cid, seq] of cursorMap) {
      const c = getChat(cid);
      if (!c || c.archived || isChatDeleting(cid) || !memberOf(cid, agent.id)) {
        removedSet.add(cid);
      } else {
        validChats.set(cid, seq);
      }
    }

    const bufferedFinal: { chatId: string; seq: number; msgId: string }[] = [];
    const closedChats = new Set<string>();
    let closed = false;
    let hardTimedOut = false;
    let wakeResolve: (() => void) | null = null;
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingWake = false;

    const triggerWake = (immediate: boolean) => {
      if (immediate) {
        if (batchTimer) {
          clearTimeout(batchTimer);
          batchTimer = null;
        }
        if (wakeTimer) {
          clearTimeout(wakeTimer);
          wakeTimer = null;
        }
        if (wakeResolve) {
          const fn = wakeResolve;
          wakeResolve = null;
          fn();
        } else {
          pendingWake = true;
        }
        return;
      }
      if (!wakeResolve) {
        pendingWake = true;
        return;
      }
      if (!batchTimer) {
        batchTimer = setTimeout(() => {
          batchTimer = null;
          triggerWake(true);
        }, 50);
        batchTimer.unref?.();
      }
    };

    // ① 先注册临时监听器，再做初扫（零漏事件竞态防线）
    let shutdownInterrupted = false;
    const offExtEvent = onExtEvent((ev) => {
      if (ev.type === 'shutdown') {
        shutdownInterrupted = true;
        triggerWake(true);
        return;
      }
      if (ev.type === 'message_final' && validChats.has(ev.chatId)) {
        bufferedFinal.push({ chatId: ev.chatId, seq: ev.seq, msgId: ev.msgId });
        triggerWake(false);
      } else if (ev.type === 'chat_closed' && validChats.has(ev.chatId)) {
        closedChats.add(ev.chatId);
        triggerWake(true);
      }
    });

    const onClose = () => {
      if (!reply.raw.writableEnded) {
        closed = true;
        leaveExtWait(agent.id, waitToken, { aborted: true });
        triggerWake(true);
      }
    };
    reply.raw.on('close', onClose);

    hardTimer = setTimeout(() => {
      hardTimedOut = true;
      leaveExtWait(agent.id, waitToken, { aborted: true });
      triggerWake(true);
    }, hardTimeoutMs);
    hardTimer.unref?.();

    const startedAt = Date.now();
    const readableKinds = new Set<string>(EXT_READ_KINDS);
    const finalStatuses = new Set<string>(['done', 'error', 'aborted']);
    let totalSuppressedCount = 0;

    const buildNextCursors = (): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const [cid, seq] of validChats) {
        out[cid] = seq;
      }
      return out;
    };

    const collectBatch = (): { events: Record<string, unknown>[]; suppressed: number; newlyRemoved: boolean } => {
      let newlyRemoved = false;
      for (const cid of [...closedChats]) {
        closedChats.delete(cid);
        if (validChats.delete(cid)) {
          removedSet.add(cid);
          newlyRemoved = true;
        }
      }

      const drained = bufferedFinal.splice(0, bufferedFinal.length);
      const bufferedByChat = new Map<string, { seq: number; msgId: string }[]>();
      for (const item of drained) {
        let arr = bufferedByChat.get(item.chatId);
        if (!arr) {
          arr = [];
          bufferedByChat.set(item.chatId, arr);
        }
        arr.push({ seq: item.seq, msgId: item.msgId });
      }

      const settings = getExternalSettings();
      const events: Record<string, unknown>[] = [];
      let suppressed = 0;

      for (const [chatId, clientSeq] of [...validChats.entries()]) {
        const chat = getChat(chatId);
        if (!chat || chat.archived || isChatDeleting(chatId) || !memberOf(chatId, agent.id)) {
          validChats.delete(chatId);
          removedSet.add(chatId);
          newlyRemoved = true;
          continue;
        }

        const rc = readCap(chatId, agent.id);
        const safeCap = rc.cap;
        const effectiveFloor = Math.max(clientSeq, rc.floor);

        // SQLite 初扫/复扫（升序，严格限制 seq <= safeCap 防越过未定稿）
        const dbRows = extReadMessages(chatId, {
          kinds: EXT_READ_KINDS,
          floor: rc.floor,
          since: clientSeq,
          limit: 200,
          finalOnly: true,
        }).filter((m) => m.seq <= safeCap);

        // 与监听器缓冲按 (chatId, seq) 去重合并
        const bySeq = new Map<number, Message>();
        for (const m of dbRows) {
          bySeq.set(m.seq, m);
        }
        const bufItems = bufferedByChat.get(chatId);
        if (bufItems) {
          for (const item of bufItems) {
            if (item.seq <= effectiveFloor || item.seq > safeCap) continue;
            if (bySeq.has(item.seq)) continue;
            const live = getMessage(item.msgId);
            if (!live) continue;
            if (live.chat_id !== chatId || live.deleted !== 0) continue;
            if (!readableKinds.has(live.kind) || !finalStatuses.has(live.status)) continue;
            if (live.body?.placeholder === true) continue;
            bySeq.set(live.seq, live);
          }
        }

        const sortedSeqs = [...bySeq.keys()].sort((x, y) => x - y);
        if (sortedSeqs.length === 0) continue;

        const agentsMap = agentMapFor(chatId);
        const memberList = [...agentsMap.values()];
        const chatSafeMode = safeModeActive(chatRules(chat));
        let advancedSeq = clientSeq;

        for (const seq of sortedSeqs) {
          if (events.length >= limit) break;
          const row = bySeq.get(seq)!;
          // 出队前复查 deleted === 0 与 placeholder
          const live = getMessage(row.id);
          if (!live || live.deleted !== 0 || !readableKinds.has(live.kind) || !finalStatuses.has(live.status)) {
            advancedSeq = Math.max(advancedSeq, seq);
            continue;
          }
          if (live.body?.placeholder === true) {
            advancedSeq = Math.max(advancedSeq, seq);
            continue;
          }

          const dto = toExtMessageDto(live, agentsMap, agent.id);
          const prose = live.body?.text ? ownProse(live.body.text) : '';
          const mentionsMeForWake = prose ? matchMentions(prose, memberList).includes(agent.id) : false;
          const senderAgent = live.sender_id ? (agentsMap.get(live.sender_id) ?? getAgent(live.sender_id)) : null;

          const wake = evaluateExtWake({
            chatId,
            sessionId: live.session_id,
            seq: live.seq,
            viewerId: agent.id,
            senderKind: live.sender_kind,
            senderId: live.sender_id,
            senderIsExternal: senderAgent?.kind === 'external',
            mentionsMe: mentionsMeForWake,
            chatSafeMode,
            allowExtToExtWake: settings.allowExtToExtWake,
          });

          if (wakeOnly) {
            if (wake.eligible) {
              events.push({ ...dto, chatId, wake });
            } else {
              suppressed += 1;
            }
          } else {
            events.push({ ...dto, chatId, wake });
          }
          advancedSeq = Math.max(advancedSeq, live.seq);
        }

        validChats.set(chatId, Math.min(Math.max(clientSeq, advancedSeq), Math.max(clientSeq, safeCap)));
      }

      return { events, suppressed, newlyRemoved };
    };

    try {
      // 隔离测试竞态钩子：注册监听器之后、SQLite 初扫之前执行
      if (extEventsBeforeScanHook) {
        await extEventsBeforeScanHook();
      }

      // ② 初扫 + 去重合并
      const first = collectBatch();
      totalSuppressedCount += first.suppressed;
      if (first.events.length > 0 || removedSet.size > 0 || totalSuppressedCount > 0) {
        const reason =
          first.events.length > 0 ? 'messages' : removedSet.size > 0 ? 'removed' : 'suppressed';
        return {
          reason,
          events: first.events,
          nextCursors: buildNextCursors(),
          suppressedCount: totalSuppressedCount,
          removedChats: [...removedSet],
          serverTime: getExtPresenceNow(),
        };
      }

      // ③ 挂起等待：wakeOnly=1 时仅普通无唤醒消息不早退，推进内存游标继续等待
      for (;;) {
        if (shutdownInterrupted) {
          return {
            reason: 'interrupted',
            events: [],
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }
        if (closed || hardTimedOut) {
          return {
            reason: closed ? 'closed' : 'timeout',
            events: [],
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }

        const remainingMs = timeoutMs - (Date.now() - startedAt);
        if (remainingMs <= 0) {
          return {
            reason: 'timeout',
            events: [],
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }

        if (!pendingWake && bufferedFinal.length === 0 && closedChats.size === 0 && !shutdownInterrupted) {
          await new Promise<void>((resolve) => {
            wakeResolve = resolve;
            wakeTimer = setTimeout(() => {
              wakeTimer = null;
              if (wakeResolve === resolve) {
                wakeResolve = null;
                resolve();
              }
            }, Math.min(2000, remainingMs));
            wakeTimer.unref?.();
          });
        }
        pendingWake = false;

        if (shutdownInterrupted) {
          return {
            reason: 'interrupted',
            events: [],
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }

        if (closed || hardTimedOut) {
          return {
            reason: closed ? 'closed' : 'timeout',
            events: [],
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }

        const batch = collectBatch();
        totalSuppressedCount += batch.suppressed;
        if (batch.events.length > 0 || removedSet.size > 0) {
          const reason = batch.events.length > 0 ? 'messages' : 'removed';
          return {
            reason,
            events: batch.events,
            nextCursors: buildNextCursors(),
            suppressedCount: totalSuppressedCount,
            removedChats: [...removedSet],
            serverTime: getExtPresenceNow(),
          };
        }
      }
    } finally {
      offExtEvent();
      reply.raw.off('close', onClose);
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      wakeResolve = null;
      leaveExtWait(agent.id, waitToken, { aborted: closed || hardTimedOut });
    }
  });
}

let extEventsBeforeScanHook: (() => Promise<void> | void) | null = null;

function assertExtIsolatedTestGate(): void {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  const inTmp = !rel.startsWith('..') && !path.isAbsolute(rel);
  if (process.env.PODCHAT_TEST !== '1' || !inTmp) {
    throw new Error('test hooks disabled outside isolated test');
  }
}

export function setExtEventsBeforeScanHookForTest(fn: (() => Promise<void> | void) | null): () => void {
  if (fn !== null) {
    assertExtIsolatedTestGate();
  }
  const prev = extEventsBeforeScanHook;
  extEventsBeforeScanHook = fn;
  return () => {
    extEventsBeforeScanHook = prev;
  };
}

/** `/api/ext/*` 的路径判定（app.ts 用它跳过局域网令牌 / CSRF）。★ 必须先规范化再判前缀。 */
export function isExtPath(rawUrl: string): boolean {
  try {
    return new URL(rawUrl, 'http://x').pathname.startsWith('/api/ext/');
  } catch {
    return (rawUrl.split('?')[0] ?? '').startsWith('/api/ext/');
  }
}
