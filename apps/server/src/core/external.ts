// 外部 agent 通道：key、设置、读取窗口（DESIGN v0.20 v2.5 §2.1 / §3.5 / §4.3）
//
// Created by Zhili
// Executive Produced by June
import crypto from 'node:crypto';
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from './repo.js';

/**
 * 外部 agent 能看到的消息 kind（白名单）。
 *
 * ★ 只写一处：读取过滤（§4.5）和未读计数（§5.8）都从这里派生——
 *   两处各写一份就是下一次口径漂移。
 */
export const EXT_READ_KINDS = ['text', 'image', 'file', 'sticker'] as const;

/**
 * 「未定稿」的两个状态（v1.8）。
 *
 * ★ 一轮开始就落 `queued` 占位、轮到它变 `streaming`、`turn.ts` 收尾才变 `done`
 *   （`orchestrator.ts:901` / `turn.ts:483` / `turn.ts:1805`）—— 这中间那条消息**正文是空的**。
 * ★ 外部读口径必须把它当「还没写完」处理：能看见（带 `status`），但**不许**算未读、
 *   不许占窗口名额、更不许让读游标推过去（推过去就等于永久丢）。
 * ★ 只写一处：`readCap()` / `floorOf()` / `extUnread()` / `extCountMessages()` 全读这份。
 */
export const EXT_PENDING_STATUSES = ['queued', 'streaming'] as const;
export const EXT_PENDING_SQL = `status IN (${EXT_PENDING_STATUSES.map((s) => `'${s}'`).join(',')})`;
export const EXT_FINAL_SQL = `status NOT IN (${EXT_PENDING_STATUSES.map((s) => `'${s}'`).join(',')})`;

function kindSql(): string {
  return EXT_READ_KINDS.map((k) => `'${k}'`).join(',');
}

/**
 * 读取窗口的**默认值**（六月 2026-12-02 拍板 50）。
 *
 * ★ v1.5 起可配：`settings.external.read_window`（50..500）。
 *   这个常量只剩两个用途：缺省值、以及给验收当基准。
 *   真正常用的是下面的 `extReadWindow()` —— 只写一处，别在调用点自己读设置。
 */
export const EXT_READ_WINDOW = 50;

/** 读取窗口的上下限（设置页与 DTO 都从这里取，别各写一份）。 */
export const EXT_READ_WINDOW_MIN = 50;
export const EXT_READ_WINDOW_MAX = 500;

/**
 * 当前生效的读取窗口（每次调用现读设置 → 改完下一次读就生效，不用重启）。
 * 脏数据/缺省一律回落 50。
 */
export function extReadWindow(): number {
  const raw = getSetting('external.read_window')?.plain;
  const n = raw == null || raw === '' ? EXT_READ_WINDOW : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return EXT_READ_WINDOW;
  return Math.min(EXT_READ_WINDOW_MAX, Math.max(EXT_READ_WINDOW_MIN, n));
}

/** 外部通道的设置项（全部全局，不按群覆盖）。 */
export interface ExternalSettings {
  /** 总开关，默认关（'0'）。 */
  enabled: boolean;
  /**
   * @reserved 当前预留，暂未在编排层消费
   * @ 外部时其他人闭嘴（'0'，默认）= B 案；'1' = A 案。
   */
  mentionPassthrough: boolean;
  /** 两次成功开轮的最小间隔（秒），默认 30；0 = 关掉这道闸。 */
  cooldownSec: number;
  /** 每 5 分钟最多开几轮，默认 5；0 = 关掉这道闸。 */
  quotaPer5min: number;
  /** 每群最多几个外部成员，默认 1，范围 1..10。 */
  maxPerChat: number;
  /**
   * ★★ v1.1：**L3 辅助管理**总开关（默认关）。
   *
   *   L3 = `stats`（读聚合统计）+ `note`（写一条 system_note）。
   *   ★ 和 L2（开轮）**分开**：开轮已经有三道闸（冷却/配额/刹车），
   *     而 L3 是新能力，默认必须关 —— 六月睡醒看到它开着会不高兴。
   *   ★ 生效条件是 **全局 ∧ 本群**（`rules_json.external_admin`）：两级都为真才放行。
   *     只给全局开关的话，「这个群不想让外部 agent 写笔记」就没法单独关。
   */
  allowAdmin: boolean;
  /**
   * ★★ v1.5：**结构口总开关**（默认关）。
   *
   *   开了之后外部 agent 才能建群（`POST /api/ext/chats`）。
   *   关着时那个口回 403 `EXT_STRUCTURE_OFF`。
   *
   *   ★ 为什么必须默认关：开它等于推翻 v1.0.0 定的「外部 agent 不能改系统结构」那条边界
   *     （KNOWN-ISSUES 二·五 #3）。默认关 = 现状一个字不变，要的人自己去设置页打开。
   *   ★ 它也是这个功能的回滚路径：关掉 = 回到 v1.4.0 的行为。
   */
  structureActions: boolean;
  /** 读取窗口（条），默认 50，范围 50..500；只影响外部读，不影响站内。 */
  readWindow: number;
  /** 每个外部 agent 每天最多建几个群，默认 5；**0 = 不限**（v1.7.4 起；此前 0 = 禁建）。 */
  chatCreatePerDay: number;
  /**
   * ★★ v1.8：**对外显示本机绝对路径**（默认关）。
   *
   *   `GET /api/ext/me` 的 `files.root` / `extraReadOnly[].root` 只有它为真时才返回。
   *   为什么不能只靠「回环地址」判：反向代理/隧道后面 `socket.remoteAddress` 恒为 127.0.0.1，
   *   `root` 会照漏给远程（小克 2026-12-08 指出的）。所以第三道闸交给用户显式开。
   */
  exposePaths: boolean;
  /** ★ v1.16.1（R4b）：外部发图总开关（默认关）。 */
  imageEnabled: boolean;
  /** ★ v1.16.1（R4b）：每个外部 agent 每日最多发图张数（默认 50，范围 0..500，0 = 不限但受 500 硬天花板约束）。 */
  imagePerDay: number;
  /** ★ v1.16.1（R4b）：每个外部 agent 每日最多发图体积 MiB（默认 50，范围 0..500，0 = 不限但受 500 MiB 硬天花板约束）。 */
  imageMbPerDay: number;
  /** ★ v1.18.0（B1）：每个外部 agent 单日写消息硬上限（默认 500，范围 10..5000）。 */
  msgPerDay: number;
  /** ★ v1.18.0（B1）：是否允许其他外部 agent @ 唤醒（默认关，仍受服务端防回声与跳数硬闸约束）。 */
  allowExtToExtWake: boolean;
}

function num(key: string, dflt: number, min: number, max: number): number {
  const raw = getSetting(key)?.plain;
  const n = raw == null || raw === '' ? dflt : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

export function getExternalSettings(): ExternalSettings {
  return {
    enabled: (getSetting('external.enabled')?.plain ?? '0') === '1',
    /** @reserved 当前预留，暂未在编排层消费 */
    mentionPassthrough: (getSetting('external.mention_passthrough')?.plain ?? '0') === '1',
    cooldownSec: num('external.cooldown_sec', 30, 0, 3600),
    quotaPer5min: num('external.quota_per_5min', 5, 0, 1000),
    maxPerChat: num('external.max_per_chat', 1, 1, 10),
    /** ★ v1.1：L3 辅助管理，默认**关** */
    allowAdmin: (getSetting('external.allow_admin')?.plain ?? '0') === '1',
    /** ★ v1.5：结构口（外部建群），默认**关** */
    structureActions: (getSetting('external.structure_actions')?.plain ?? '0') === '1',
    readWindow: extReadWindow(),
    /** ★ v1.7.4：**0 = 不限**（v1.7.4 前是 0 = 禁建）；缺省 5、上限 50。不限时仍有单日硬顶，见 api/ext.ts */
    chatCreatePerDay: num('external.chat_create_per_day', 5, 0, 50),
    /** ★ v1.8：对外显示本机绝对路径，默认**关** */
    exposePaths: (getSetting('external.expose_paths')?.plain ?? '0') === '1',
    /** ★ v1.16.1（R4b）：外部发图总开关，默认**关** */
    imageEnabled: (getSetting('external.image_enabled')?.plain ?? '0') === '1',
    imagePerDay: num('external.image_per_day', 50, 0, 500),
    imageMbPerDay: num('external.image_mb_per_day', 50, 0, 500),
    /** ★ v1.18.0（B1）：单日写消息硬上限（默认 500，范围 10..5000） */
    msgPerDay: num('external.msg_per_day', 500, 10, 5000),
    /** ★ v1.18.0（B1）：允许其他外部 agent @ 唤醒（默认关） */
    allowExtToExtWake: (getSetting('external.allow_ext_to_ext_wake')?.plain ?? '0') === '1',
  };
}

export function setExternalSettings(patch: Partial<ExternalSettings>): ExternalSettings {
  if (patch.enabled !== undefined) setSetting('external.enabled', { plain: patch.enabled ? '1' : '0' });
  if (patch.mentionPassthrough !== undefined) setSetting('external.mention_passthrough', { plain: patch.mentionPassthrough ? '1' : '0' });
  if (patch.cooldownSec !== undefined) setSetting('external.cooldown_sec', { plain: String(clampInt(patch.cooldownSec, 0, 3600)) });
  if (patch.quotaPer5min !== undefined) setSetting('external.quota_per_5min', { plain: String(clampInt(patch.quotaPer5min, 0, 1000)) });
  if (patch.maxPerChat !== undefined) setSetting('external.max_per_chat', { plain: String(clampInt(patch.maxPerChat, 1, 10)) });
  if (patch.allowAdmin !== undefined) setSetting('external.allow_admin', { plain: patch.allowAdmin ? '1' : '0' });
  if (patch.structureActions !== undefined) setSetting('external.structure_actions', { plain: patch.structureActions ? '1' : '0' });
  if (patch.readWindow !== undefined) {
    setSetting('external.read_window', { plain: String(clampInt(patch.readWindow, EXT_READ_WINDOW_MIN, EXT_READ_WINDOW_MAX)) });
  }
  if (patch.chatCreatePerDay !== undefined) setSetting('external.chat_create_per_day', { plain: String(clampInt(patch.chatCreatePerDay, 0, 50)) });
  if (patch.exposePaths !== undefined) setSetting('external.expose_paths', { plain: patch.exposePaths ? '1' : '0' });
  if (patch.imageEnabled !== undefined) setSetting('external.image_enabled', { plain: patch.imageEnabled ? '1' : '0' });
  if (patch.imagePerDay !== undefined) setSetting('external.image_per_day', { plain: String(clampInt(patch.imagePerDay, 0, 500)) });
  if (patch.imageMbPerDay !== undefined) setSetting('external.image_mb_per_day', { plain: String(clampInt(patch.imageMbPerDay, 0, 500)) });
  if (patch.msgPerDay !== undefined) setSetting('external.msg_per_day', { plain: String(clampInt(patch.msgPerDay, 10, 5000)) });
  if (patch.allowExtToExtWake !== undefined) setSetting('external.allow_ext_to_ext_wake', { plain: patch.allowExtToExtWake ? '1' : '0' });
  return getExternalSettings();
}

function clampInt(v: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// ---------------------------------------------------------------- key

export interface GeneratedKey {
  /** 明文，只在创建响应里出现一次；永不落库。 */
  secret: string;
  /** sha256(secret) 的 hex。 */
  hash: string;
  /** `pk_ext_` + 随机段前 6 位，给日志/界面认。 */
  prefix: string;
}

export function generateExternalKey(): GeneratedKey {
  const secret = `pk_ext_${crypto.randomBytes(32).toString('base64url')}`;
  return { secret, hash: hashExternalKey(secret), prefix: secret.slice(0, 13) };
}

export function hashExternalKey(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** 形状校验：不匹配直接 401 `malformed`，不查库。 */
export function looksLikeExternalKey(s: string): boolean {
  return /^pk_ext_[A-Za-z0-9_-]{43}$/.test(s);
}

// ---------------------------------------------------------------- 读取窗口

export interface WindowBounds {
  /** 权限底（排他）：`seq > floor` 才是可见的。 */
  floor: number;
  /** 增量起点（排他）：`max(游标, floor)`。 */
  readStart: number;
  /** 窗口起点 = floor（回执里的 `windowStart`）。 */
  windowStart: number;
  window: number;
}

/**
 * 权限底 `floor`（§4.3.1，v2.5 定稿口径）。
 *
 *   `floor` = 「第 51 近的那条**可读消息**」的 seq（不足 51 条 → `joined_seq`），
 *   再与 `joined_seq` 取大。判断一律 `seq > floor`（排他），所以正好包含最近 50 条可读消息。
 *
 * ★ 别用「50 条里最小 seq」当 floor：配 `seq >` 会少一条（第五轮小克 + 猫猫抓到的 off-by-one）。
 * ★ `scope=session` 时窗口按**该段**算，不是按整个 chat —— 否则读旧段恒空。
 */
export function floorOf(chatId: string, agentId: string, opts: { scope?: 'all' | 'session'; sessionId?: string } = {}): number {
  const db = getDb();
  const joined = (db.prepare('SELECT joined_seq FROM chat_members WHERE chat_id=? AND member_id=?').get(chatId, agentId) as
    | { joined_seq: number }
    | undefined)?.joined_seq ?? 0;

  const kinds = kindSql();
  const sessionFilter = opts.scope === 'session' && opts.sessionId ? 'AND session_id = ?' : '';
  const params: (string | number)[] = opts.scope === 'session' && opts.sessionId ? [chatId, opts.sessionId] : [chatId];
  /** ★ v1.5：窗口现读设置（默认 50，可配到 500） */
  const win = extReadWindow();
  const rows = db
    .prepare(
      `SELECT seq FROM messages
        WHERE chat_id = ? AND deleted = 0 AND kind IN (${kinds}) AND ${EXT_FINAL_SQL} ${sessionFilter}
        ORDER BY seq DESC LIMIT ${win + 1}`,
    )
    .all(...params) as unknown as { seq: number }[];

  const prev = rows.length > win ? rows[win].seq : 0;
  return Math.max(joined, prev);
}

export function windowBounds(
  chatId: string,
  agentId: string,
  cursor: number,
  opts: { scope?: 'all' | 'session'; sessionId?: string } = {},
): WindowBounds {
  const floor = floorOf(chatId, agentId, opts);
  return { floor, readStart: Math.max(cursor, floor), windowStart: floor, window: extReadWindow() };
}

/**
 * 外部口径的未读（§5.8）：和读取口用同一个 `floor`，且**排除自己发的**。
 * ★ 写不推游标，但「先读后写」不能让自己那条变成未读。
 */
export function extUnread(chatId: string, agentId: string, cursor: number): number {
  const floor = floorOf(chatId, agentId);
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE chat_id = ? AND deleted = 0 AND kind IN (${kindSql()}) AND ${EXT_FINAL_SQL}
          AND seq > ? AND (sender_id IS NULL OR sender_id <> ?)`,
    )
    .get(chatId, Math.max(cursor, floor), agentId) as { n: number };
  return row.n;
}

export interface ReadCap {
  /** 权限底（排他）：`seq > floor` 才看得见。 */
  floor: number;
  /** 群里最新 seq（含不可读 kinds）。 */
  latestSeq: number;
  /**
   * ★★ 读游标**最多**能推到哪。
   *
   * `cap = max(floor, 最早一条未定稿的 seq - 1)`。
   *   · 为什么不取「最后一条已定稿的 seq」：#41 定稿、#42 正在写、#43 用户新消息时，
   *     按「最后一条已定稿」能推到 43 → **#42 写完了也永远读不到**（小嘎 2026-12-08 的真事故）。
   *   · 为什么取 `max(floor, …)`：占位滑出 50 条窗口后 `最早-1` 会低于 `floor`，
   *     不夹的话游标会被钉在窗口外永远不动（小克/小嘎/猫猫三人指出的）。
   */
  cap: number;
  /** 此刻**可见**的未定稿条数（`seq > floor`）。 */
  pending: number;
  /** 最早一条未定稿的 seq（没有就 null）。 */
  firstPendingSeq: number | null;
}

/**
 * v1.8：读口径的**唯一**计算点（`/read`、`/messages` 默认推进、`extUnread`、`floorOf`、`/wait` 都从这里派生）。
 *
 * ★ 别在调用点自己算「最早未定稿 - 1」：四处各算一遍就是下一次口径漂移（小嘎第一轮的原话）。
 */
export function readCap(
  chatId: string,
  agentId: string,
  opts: { scope?: 'all' | 'session'; sessionId?: string } = {},
): ReadCap {
  const floor = floorOf(chatId, agentId, opts);
  const sessionFilter = opts.scope === 'session' && opts.sessionId ? 'AND session_id = ?' : '';
  const params: (string | number)[] = [chatId, floor];
  if (opts.scope === 'session' && opts.sessionId) params.push(opts.sessionId);
  const rows = getDb()
    .prepare(
      `SELECT seq FROM messages
        WHERE chat_id = ? AND deleted = 0 AND kind IN (${kindSql()}) AND ${EXT_PENDING_SQL}
          AND seq > ? ${sessionFilter}
        ORDER BY seq ASC`,
    )
    .all(...params) as unknown as { seq: number }[];
  const firstPendingSeq = rows.length ? rows[0]!.seq : null;
  const latestSeq = (getDb().prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id = ?').get(chatId) as { n: number }).n;
  const cap = firstPendingSeq == null ? latestSeq : Math.max(floor, firstPendingSeq - 1);
  return { floor, latestSeq, cap: Math.min(cap, latestSeq), pending: rows.length, firstPendingSeq };
}

/** v1.8：可读消息计数（`/wait` 用）。`status` 选 `final` / `pending` / `interrupted`。 */
export function extCountMessages(
  chatId: string,
  opts: { since?: number; sessionId?: string; status: 'final' | 'pending' | 'interrupted' },
): number {
  const extra = opts.status === 'final' ? EXT_FINAL_SQL : opts.status === 'pending' ? EXT_PENDING_SQL : "status = 'interrupted'";
  const where = ['chat_id=?', 'deleted=0', `kind IN (${kindSql()})`, extra];
  const params: (string | number)[] = [chatId];
  if (opts.since !== undefined) {
    where.push('seq > ?');
    params.push(opts.since);
  }
  if (opts.sessionId) {
    where.push('session_id=?');
    params.push(opts.sessionId);
  }
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where.join(' AND ')}`)
    .get(...params) as { n: number };
  return row.n;
}
