//
// Created by Zhili
// Executive Produced by June
import type { FastifyInstance, FastifyReply } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDirs, appRoot } from '../config.js';
import {
  addMember,
  activeSession,
  archiveSession,
  appendMessage,
  chatRules,
  chatFlags,
  countMessages,
  deleteAgent,
  deleteChat,
  deleteProvider,
  ExternalMemberLimitError,
  getAgent,
  getAgentByHandle,
  getChat,
  getMessage,
  getProvider,
  getSession,
  insertAgent,
  insertChat,
  insertProvider,
  listAgents,
  listChats,
  listMembers,
  lastMessagePreviews,
  listProviders,
  readGlobalRules,
  writeGlobalRules,
  listSessions,
  maxSeq,
  reconcileStale,
  recallMessage,
  removeMember,
  searchMessages,
  SendTargetError,
  setCursor,
  setChatFlags,
  setSetting,
  startNewSession,
  toProviderSafe,
  touchChat,
  unreadByChat,
  updateAgent,
  updateChat,
  updateProvider,
  visibleMessages,
} from '../core/repo.js';
import { adapterFor, capabilitiesFor, providerConfig } from '../providers/index.js';
import { continueMessage, previewRound, retryMessage, sendUserMessage, USER_ID, activeQueue } from '../core/orchestrator.js';
import { abortTurn } from '../core/turn.js';
import { keyring, encryptSecret, decryptSecret, maskSecret, pack } from '../crypto/envelope.js';
import { lockState, lock, changePassphrase, unlockWithPassphrase, vaultReady } from '../crypto/vault.js';
// ★ v1.9.1：口令口失败限流（/api/unlock 与 /api/passphrase 共用一份计数）
import { checkAuthLimit, noteAuthFailure, noteAuthSuccess } from '../core/authlimit.js';
import { migrationStatus, mainDbPath } from '../db/meta.js';
import { registerExtRoutes } from './ext.js';
import { toAgentDto, toChatDto as dtoToChatDto, toMessageDto, toMessageDtoForWire } from '../core/dto.js';
import { canRecall } from '../core/recall.js';
import { BIO_MAX_BYTES, NAME_MAX_BYTES, readUserProfile, writeUserProfile } from '../core/user.js';
import { readPrefs, writePrefs, type Prefs } from '../core/prefs.js';
import { readFx as readCostFx } from '../core/cost.js';
import { allKnownModels, readModelCache, saveModelList, STALE_MS } from '../core/models.js';
import { checkAltModel, dropAltModel, readAltModels, readUtilityModel, setAltModel, setUtilityModel, listKnownModels } from '../core/modeltier.js';
import { clearUtilityCircuits } from '../core/utility.js';
import { safeModeActive, safeModeRemaining, setSafeMode } from '../core/safe.js';
import {
  LABEL_MAX_BYTES,
  MAX_ALIASES,
  bumpStickerUse,
  createSticker,
  deleteSticker,
  getSticker,
  labelBytes,
  listStickers,
  lookupSticker,
  normalizeKey,
  updateSticker,
  writeStickerOrder,
} from '../core/stickers.js';
import { suggestStickerLabel } from '../core/stickersuggest.js';
import { LayoutConflictError, flattenLayout, readLayout, writeLayout } from '../core/stickergroups.js';
import { bumpStickersVersion, dropWindow as dropStickerWindow } from '../core/stickerwindow.js';
import { activeBindingOf, COOKIE_NAME, lanActive, lanUrls, localIPv4, readLanConfig, rotateLanToken, setLanEnabled, tokenCookieValue } from '../core/lan.js';
import { isFileError, listDirOp, usageOf, SELF_QUOTA_BYTES, SELF_QUOTA_FILES } from '../core/files.js';
import { previewFile, resolveRawFile } from '../core/preview.js';
import { readExtraRoots } from '../core/extrapaths.js';
import { sharedUsage } from '../core/shared.js';
import { queryAudit, parseAuditTs } from '../core/audit.js';
import { pdfCacheStats, clearPdfCache } from '../core/pdftext.js';
import { backupDb } from '../core/backup.js';
import type { Agent, Chat, ChatRules, Message } from '../core/types.js';

export interface ServerDeps {
  version: string;
  startedAt: number;
  /** ★ v1.8.1（F3）：`/api/lan` 下发的地址必须用**实际监听端口**（2333 被占时 main 会顺延） */
  port: number;
}

/**
 * 预览限流：30 次 / 10 秒。
 * ★ 被拦时**打一行进程日志**（不进审计）：脚本拖 self 时事后能查，平时不写。
 * ★ 进程内计数：单机应用够用；多进程不在保护范围（单实例由启动器保证）。
 */
const previewHits: number[] = [];
function previewRateLimited(ip: string): boolean {
  const now = Date.now();
  while (previewHits.length && now - previewHits[0]! > 10_000) previewHits.shift();
  if (previewHits.length >= 30) {
    console.log(`[preview] rate limited ip=${ip} hits=${previewHits.length} at=${new Date(now).toISOString()}`);
    return true;
  }
  previewHits.push(now);
  return false;
}

/** 抽屉里不该出现的内部名字（回收站 / 原子写中间文件 / 隐藏项） */
function isInternalName(name: string): boolean {
  return name === '.trash' || name === '.tmp' || name.startsWith('.');
}

/**
 * FileError → HTTP 状态码。
 * ★ 别一律 400：客户端要靠 413 / 415 区分「太大」和「类型不对」，
 *   而「文件不存在」得是 404 —— 用 400 会让人以为请求写错了。
 */
function fileErrStatus(code: string): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'too_large':
    case 'file_too_big':
      return 413;
    case 'binary':
      return 415;
    case 'shared_readonly':
    case 'extra_readonly':
    // v0.15.0：别人的发布目录 / 大小写变体冲突 / 删别人的文件 —— 都是「不许」，403
    case 'publish_forbidden':
    case 'publish_dir_conflict':
    case 'publish_not_owned':
      return 403;
    // v0.15.0：发布区配额（和 413「单个太大」区分开）
    case 'publish_quota':
      return 409;
    default:
      return 400;
  }
}

/**
 * 原始 body → Buffer。
 *
 * ★★ v0.14.1 修的两个 bug 都在这里（v0.14.5 抽成函数，上传 / 共享区共用一份）：
 *
 *   ① `text/plain` 传上来的 body 是**已解码的字符串**，以前用 `Buffer.from(raw,'binary')`
 *      回字节 —— latin1 会把每个非 ASCII 字符截成一个字节，上传一份中文 txt 回来变成乱码
 *      （实测「hello 世界」12 字节 → 8 字节）。这里必须按 utf8 回字节。
 *   ② `application/json` 的 body 已经被全局 JSON 解析器解析成对象了，
 *      以前这里当空 body 处理 → 400「空内容」。现在重新序列化回字节。
 *      代价是格式化丢了（缩进/顺序保持不了），但内容不丢 —— 比传不上来强。
 */
function rawBodyToBuffer(raw: unknown): Buffer {
  return Buffer.isBuffer(raw)
    ? raw
    : typeof raw === 'string'
      ? Buffer.from(raw, 'utf8')
      : raw && typeof raw === 'object'
        ? Buffer.from(JSON.stringify(raw), 'utf8')
        : Buffer.alloc(0);
}

export function registerRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // ★ v0.20：外部 agent 通道（数据面 /api/ext/* + 管理面 /api/external/*）
  registerExtRoutes(app, { version: deps.version });
  // ------------------------------------------------------------ 健康 & 引导
  app.get('/api/health', async (req) => ({
    ok: true,
    version: deps.version,
    startedAt: deps.startedAt,
    uptimeMs: Date.now() - deps.startedAt,
    db: mainDbPath(),
    schema: migrationStatus(),
    /**
     * ★ v0.24.0：这个请求是不是来自「跑 PodChat 的那台机器」。
     *   前端拿它决定右键菜单的「打开 / 打开文件位置」要不要灰掉（评审小嘎：没这标记就没法灰）。
     *   口径和 localOnlyReason() 一致：只认 loopback、且不带任何代理头。
     */
    local: (() => {
      const ip = String(req.ip ?? '');
      const loop = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
      const h = req.headers ?? {};
      return loop && !(h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded'] || h['cf-connecting-ip']);
    })(),
  }));

  app.get('/api/lock-state', async () => lockState());

  app.post<{ Body: { passphrase?: string; mode?: 'passphrase' | 'auto' } }>('/api/unlock', async (req, reply) => {
    const { passphrase } = req.body ?? {};
    if (!passphrase) {
      reply.code(400);
      return { ok: false, reason: '缺少 passphrase' };
    }
    /**
     * ★★ v1.9.1：口令口限流。`/api/unlock` 与 `/api/passphrase` 共用一份计数，
     *   锁期（10 分钟错 8 次 → 锁 5 分钟）一律 429 + `Retry-After`，锁期不续期。
     *   这是**拒绝服务面**的闸：本机进程能直接打这个口，以前可以一直试。
     */
    const limit = checkAuthLimit(req.ip);
    if (limit.blocked) {
      const sec = limit.retryAfterSec ?? 1;
      reply.code(429).header('Retry-After', String(sec));
      return { ok: false, reason: `尝试太频繁，${sec} 秒后再试`, retryAfter: sec };
    }
    const r = await unlockWithPassphrase(passphrase);
    if (!r.ok) {
      if (r.reason === '口令不对') noteAuthFailure(req.ip);
      reply.code(401);
      return { ok: false, reason: r.reason };
    }
    noteAuthSuccess(req.ip);
    keyring.touch();
    /**
     * ★★ v0.21.4：口令解锁成功 = 顺便把模式纠正成 passphrase。
     *
     *   以前 `crypto.mode` 写过 auto 之后就一直留着 auto，哪怕实际每次都是靠口令解的；
     *   下次启动照旧读一把对不上的 master.key 去「自动解锁」，又静默失败一轮。
     *   模式是**结果**，不是配置——谁能解开哨兵，模式就是谁。
     */
    setSetting('crypto.mode', { plain: 'passphrase' });
    return { ok: true, ...lockState() };
  });

  app.post<{ Body: { passphrase: string } }>('/api/lock', async () => {
    await lock();
    return { ok: true, ...lockState() };
  });

  app.post<{ Body: { oldPassphrase?: string; newPassphrase?: string; passphrase?: string } }>('/api/passphrase', async (req, reply) => {
    const b = req.body ?? {};
    const oldP = b.oldPassphrase ?? req.body?.passphrase;
    const newP = b.newPassphrase ?? b.passphrase;
    if (!oldP || !newP) {
      reply.code(400);
      return { ok: false, reason: '需要 oldPassphrase 与 newPassphrase' };
    }
    if (oldP === newP) {
      reply.code(400);
      return { ok: false, reason: '新旧口令相同' };
    }
    const limit = checkAuthLimit(req.ip);
    if (limit.blocked) {
      const sec = limit.retryAfterSec ?? 1;
      reply.code(429).header('Retry-After', String(sec));
      return { ok: false, reason: `尝试太频繁，${sec} 秒后再试`, retryAfter: sec };
    }
    const r = await changePassphrase(oldP, newP);
    if (!r.ok) {
      if (r.reason === '原口令不对') noteAuthFailure(req.ip);
      reply.code(401);
      return { ok: false, reason: r.reason };
    }
    noteAuthSuccess(req.ip);
    return { ok: true, rewrapped: r.rewrapped };
  });

  app.get('/api/bootstrap', async () => {
    const agents = listAgents();
    /**
     * ★★ v0.21.12：拖动排序下线（六月拍板）—— 左栏改成「置顶 + 按活跃排」，
     *   不再有手动顺序表。所以这里**直接按 `(updated_at DESC, id DESC)` 下发**，
     *   不再读 `settings['ui.chat_order']`（`core/chatsort.ts` 保留成纯函数，零调用）。
     */
    const chats = listChats(false);
    /** ★ 2026-12-01：左栏预览批量查一次，别在 toChatDto 里每 chat 查一次（N+1） */
    const chatPreviews = lastMessagePreviews(chats.map((c) => c.id));
    const providers = listProviders().map((p) => {
      let masked: string | null = null;
      if (p.api_key_enc && p.key_dek_enc && !keyring.locked) {
        try {
          masked = maskSecret(decryptSecret(keyring.peek(), p.api_key_enc, p.key_dek_enc, `provider:${p.id}:api_key`));
        } catch {
          masked = '****';
        }
      }
      return toProviderSafe(p, masked);
    });
    const profile = readUserProfile();
    return {
      // ★ v0.11：名字来自资料卡；`id` 永远是 `user:june`（历史消息的 sender_id 主键，不能动）
      me: { id: USER_ID, name: profile.name, avatar: profile.avatarThumbBlob, bio: profile.bio },
      agents: agents.map(toAgentDto),
      chats: chats.map((c) => dtoToChatDto(c, chatPreviews.get(c.id) ?? null)),
      providers,
      lock: lockState(),
      version: deps.version,
      // ★ 界面偏好（不是资料卡）：现在只有「私聊自动弹卡」一项
      prefs: readPrefs(),
      /** ★ 2026-12-01：全局群规则（群聊「跟随全局」时用它） */
      globalRules: readGlobalRules(),
      /**
       * ★ v0.21.9：汇率跟着 bootstrap 一起下发。
       *   理由：气泡用量角标、识图缓存这些地方也要按显示单位算，
       *   它们不该为了一个汇率各自去拉一次 `/api/cost`。
       */
      fx: readCostFx(),
      /**
       * ★ v0.21.12：拖动排序下线 —— 这个字段**保留但恒为 0**。
       *
       *   为什么不直接删：前端 store / api 里还有引用，一次删干净要连着改 4 个文件，
       *   而「拿到 0 就当成自动排序」本来就是它以前没排过时的语义。
       *   标 `deprecated` 比删字段安全 —— 少一次「改了服务端忘了前端」的机会。
       *   （`PUT /api/chats/order` 已返 410，所以这个值不会再变。）
       */
      chatOrderRev: 0,
      chatOrderDeprecated: true,
      /** ★ v0.21.12：左栏布局（'flat' | 'grouped'，默认 grouped），换设备也跟着人走 */
      chatLayout: (await import('../core/layout.js')).readChatLayout(),
    };
  });

  // ------------------------------------------------------------ 界面偏好
  app.get('/api/prefs', async () => readPrefs());

  app.put<{ Body: Partial<Prefs> }>('/api/prefs', async (req) => {
    return { ok: true, prefs: writePrefs(req.body ?? {}) };
  });

  /**
   * ★ 2026-12-01：全局群规则（只存策略字段；`safe_mode*` / `model_tier` / `summary_mode`
   *   永远单群）。`chat.rules_mode='inherit'` 的群读它；`custom` 的群原样用本群。
   */
  app.get('/api/rules/global', async () => ({ rules: readGlobalRules() }));

  app.put<{ Body: { rules?: Partial<ChatRules> } }>('/api/rules/global', async (req) => {
    return { rules: writeGlobalRules(req.body?.rules ?? {}) };
  });

  /**
   * ★★ v0.21.12：左栏布局（两模式二选一，六月拍板）。
   *
   *   为什么单独一对接口、不塞进 `/api/prefs`：见 `core/layout.ts` 头部注释。
   *   `GET` 也做了 —— 设置页要能读到当前值，不该每次都从 bootstrap 里翻。
   */
  app.get('/api/chat-layout', async () => {
    const { readChatLayout, DEFAULT_CHAT_LAYOUT } = await import('../core/layout.js');
    return { layout: readChatLayout(), default: DEFAULT_CHAT_LAYOUT };
  });

  app.put<{ Body: { layout?: string } }>('/api/chat-layout', async (req) => {
    const { writeChatLayout } = await import('../core/layout.js');
    const layout = writeChatLayout(req.body?.layout);
    const { broadcast } = await import('../api/ws.js');
    // 别的标签页也要跟着换（不然一个标签页平铺、另一个分组，用户以为串了）
    broadcast({ t: 'chats_changed' });
    return { ok: true, layout };
  });

  // ------------------------------------------------------------ 全局运行时限（v0.14.7）
  /**
   * 单 turn 回复超时。**0 = 不设超时**（空/缺省也归 0）。
   *
   * ★ 为什么做成全局而不是 per-agent：用户的原话是「有刹车应该不怕耗时过长」——
   *   它是「等多久算异常」的运维口径，不是某个 agent 的性格。
   * ★ 写进去以后**下一轮就生效**（turn 开始时现读），不用重启。
   */
  app.get('/api/limits', async () => {
    const { DEFAULT_TURN_TIMEOUT_MS, MAX_TURN_TIMEOUT_MS, readTurnTimeoutMs, sendBackgroundTemperature } = await import('../core/limits.js');
    const { BUDGET_DEFAULTS, BUDGET_FRUGAL, BUDGET_RANGES, TOOL_ROUND_CEILING, readToolBudget, truncationBonus } = await import('../core/budgets.js');
    const budget = readToolBudget();
    return {
      turnTimeoutMs: readTurnTimeoutMs(),
      defaultTurnTimeoutMs: DEFAULT_TURN_TIMEOUT_MS,
      maxTurnTimeoutMs: MAX_TURN_TIMEOUT_MS,
      // ★ v0.14.10 工具预算：单次读 / 每 turn 读 / 工具轮数（三个数一起构成「实用 vs 成本」的旋钮）
      budget,
      budgetDefaults: BUDGET_DEFAULTS,
      budgetFrugal: BUDGET_FRUGAL,
      budgetRanges: BUDGET_RANGES,
      // ★ 2026-11-23：取消运行时硬上限，截断补偿改成「基础轮数的一半」（只加一次）
      truncationBonus: truncationBonus(budget.toolRounds),
      /**
       * ★ v0.21.8：**设置范围**（能填多少）和**运行时天花板**（真跑多少）是两个数，分开给。
       *   合并成一个的话，「填 64 却只跑 64」和「填 8 截断补偿到 12」都说不清。
       */
      toolRoundCeiling: TOOL_ROUND_CEILING,
      /** ★ v1.5：后台调用（门控 / 摘要 / 反思）要不要带 temperature；false = 这家模型不收这个字段 */
      backgroundTemperature: sendBackgroundTemperature(),
    };
  });

  app.put<{
    Body: { turnTimeoutMs?: number | null; budget?: Record<string, unknown>; preset?: 'frugal' | 'default'; backgroundTemperature?: unknown };
  }>('/api/limits', async (req, reply) => {
    const { MAX_TURN_TIMEOUT_MS, readTurnTimeoutMs, writeTurnTimeoutMs, sendBackgroundTemperature, writeSendBackgroundTemperature } = await import(
      '../core/limits.js'
    );
    const { BUDGET_DEFAULTS, BUDGET_FRUGAL, readToolBudget, writeToolBudget } = await import('../core/budgets.js');
    const body = (req.body ?? {}) as {
      turnTimeoutMs?: number | null;
      budget?: Record<string, unknown>;
      preset?: 'frugal' | 'default';
      backgroundTemperature?: unknown;
    };
    let touched = false;
    if ('backgroundTemperature' in body) {
      writeSendBackgroundTemperature(body.backgroundTemperature);
      touched = true;
    }
    if ('turnTimeoutMs' in body) {
      const r = writeTurnTimeoutMs(body.turnTimeoutMs);
      if (!r.ok) {
        reply.code(400);
        return { error: r.error };
      }
      touched = true;
    }
    if (body.preset === 'frugal' || body.preset === 'default') {
      const r = writeToolBudget({ ...(body.preset === 'frugal' ? BUDGET_FRUGAL : BUDGET_DEFAULTS) });
      if (!r.ok) {
        reply.code(400);
        return { error: r.error };
      }
      touched = true;
    }
    if (body.budget && typeof body.budget === 'object') {
      const r = writeToolBudget(body.budget);
      if (!r.ok) {
        reply.code(400);
        return { error: r.error };
      }
      touched = true;
    }
    if (!touched) {
      reply.code(400);
      return { error: '要给 turnTimeoutMs / budget / preset / backgroundTemperature 其中一个' };
    }
    return {
      ok: true,
      turnTimeoutMs: readTurnTimeoutMs(),
      maxTurnTimeoutMs: MAX_TURN_TIMEOUT_MS,
      budget: readToolBudget(),
      backgroundTemperature: sendBackgroundTemperature(),
    };
  });

  // ------------------------------------------------------------ 空闲自动锁（v0.14.9）
  /**
   * 五档：5 / 10 / 30 / 60 分钟，`0` = 从不上锁。
   *
   * ★ 只对口令模式生效（`auto` 模式的 KEK 来自 configHome，空闲不该被清）；
   * ★ **每 60 秒的 tick 现读**，改完不用重启；
   * ★ 只收白名单里的五个值，别的值 400 —— 别让「填 7 分钟」这种没人测过的档位溜进来。
   */
  app.get('/api/autolock', async () => {
    const { AUTOLOCK_OPTIONS, DEFAULT_AUTOLOCK_MINUTES, readAutolockMinutes } = await import('../core/autolock.js');
    return { minutes: readAutolockMinutes(), options: [...AUTOLOCK_OPTIONS], defaultMinutes: DEFAULT_AUTOLOCK_MINUTES };
  });

  app.put<{ Body: { minutes?: number | null } }>('/api/autolock', async (req, reply) => {
    const { AUTOLOCK_OPTIONS, readAutolockMinutes, writeAutolockMinutes } = await import('../core/autolock.js');
    const body = (req.body ?? {}) as { minutes?: number | null };
    if (!('minutes' in body)) {
      reply.code(400);
      return { error: '要给 minutes（5 / 10 / 30 / 60，0 = 从不上锁）' };
    }
    const r = writeAutolockMinutes(body.minutes);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, minutes: readAutolockMinutes(), options: [...AUTOLOCK_OPTIONS] };
  });

  // ------------------------------------------------------------ 表情库（v0.13）
  /**
   * 表情 CRUD。
   *
   * ★ 三处字节校验（前端输入框 / 这里 / VLM 返回后）**都要有**。
   *   只在前端校验是假装校验 —— 直接打 API 就绕过去了。
   *   跟前端那条「已用 12/40 字节」是同一个硬币的两面：
   *   前端兑现「用户不会误操作」，后端兑现「规则真的存在」。
   */
  app.get('/api/stickers', async () => {
    const stickers = listStickers();
    /**
     * ★ v0.23.0：分组 + 顺序。
     *   ★ 读路径**只合成不落库**（老 `stickers.order` 会被合进默认组，但等第一次写才落盘）——
     *     两个标签页同时首读会竞写，评审小克点的。
     */
    const layout = readLayout(stickers.map((s) => s.id));
    return { stickers, limits: { labelBytes: LABEL_MAX_BYTES, aliases: MAX_ALIASES, listLimit: null }, layout };
  });

  app.post<{ Body: { blob?: string; thumb?: string; label?: string; aliases?: string[] | string; scope?: 'global' | 'agent'; ownerId?: string; groupId?: string } }>(
    '/api/stickers',
    async (req, reply) => {
      const b = req.body ?? {};
      const r = createSticker({
        blob: String(b.blob ?? ''),
        thumb: b.thumb ?? null,
        label: String(b.label ?? ''),
        aliases: b.aliases,
        scope: b.scope,
        ownerId: b.ownerId ?? null,
        // ★ v0.23.0：在某个自建组里点的上传就进那个组（不给 → 默认组）
        groupId: typeof b.groupId === 'string' ? b.groupId : null,
      });
      if (!r.ok) {
        reply.code(400);
        return { ok: false, error: r.error };
      }
      /**
       * ★ v0.22：表情库变了要让**所有**客户端重拉映射表 —— 正文里的 `[标签]` 是前端渲染成图的，
       *   另一个标签页拿着旧表就会一直按旧图/旧名字渲。
       *   （同一标签页自己改的路径前端会直接刷新，这里是跨标签页 / 第二个窗口那条。）
       */
      const { broadcast } = await import('../api/ws.js');
      broadcast({ t: 'stickers_changed' });
      // ★ v0.22.1：新建是宽容模式 —— 不合法别名不会挡整张图，但要把「哪些没存上」说出来
      return { ok: true, sticker: r.sticker, warnings: r.warnings ?? [] };
    },
  );

  app.put<{ Params: { id: string }; Body: { label?: string; aliases?: string[] | string; thumb?: string | null; scope?: 'global' | 'agent'; ownerId?: string | null } }>(
    '/api/stickers/:id',
    async (req, reply) => {
      /**
       * ★ v0.22.1：设置页的「编辑」走**严格别名** —— 有一个不合法就整条 400。
       *   上传新建那条路（POST）仍然宽容：部分保存 + warnings（草稿里顺手打的别名不该挡图）。
       */
      const r = updateSticker(req.params.id, req.body ?? {}, { strictAliases: true });
      if (!r.ok) {
        reply.code(400);
        return { ok: false, error: r.error };
      }
      const { broadcast } = await import('../api/ws.js');
      broadcast({ t: 'stickers_changed' });
      return { ok: true, sticker: r.sticker, warnings: r.warnings };
    },
  );

  /**
   * ★ v0.22.1：手动排序（六月：「比起置顶，要能调顺序」）。
   *
   *   存 `settings['stickers.order']`，零 DDL。这里只做**归一化**：
   *   去掉不存在的 id、去重，再把库里剩下没提到的 id 按创建顺序补到尾巴 ——
   *   这样客户端只传它看到的顺序也不会漏掉谁。
   *   ★ 重排是一次**显式**的清单变化 → `bumpStickersVersion()`，各群下一轮重算窗口
   *     （跟「用户改表情库」同性质，符合 v0.13.2 那条「不许绑时钟」的规矩）。
   */
  app.put<{ Body: { ids?: unknown } }>('/api/stickers/order', async (req, reply) => {
    const raw = req.body?.ids;
    if (!Array.isArray(raw)) {
      reply.code(400);
      return { ok: false, error: 'ids 必须是数组' };
    }
    const all = listStickers();
    const known = new Set(all.map((s) => s.id));
    const ids: string[] = [];
    for (const x of raw) {
      if (typeof x !== 'string' || !known.has(x) || ids.includes(x)) continue;
      ids.push(x);
    }
    if (ids.length === 0) {
      reply.code(400);
      return { ok: false, error: '没给出一条有效的表情 id' };
    }
    // 没提到的补尾巴（按当前顺序 —— 也就是创建顺序 / 老顺序）
    for (const s of all) if (!ids.includes(s.id)) ids.push(s.id);
    const saved = writeStickerOrder(ids);
    bumpStickersVersion();
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, ids: saved };
  });

  /**
   * ★ v0.22.2：「重算清单」—— 让常驻位按**现在的** `uses` 重排一次。
   *
   *   为什么要一个按钮：window 是冻在快照里的（只在 epoch 事件、7 天、首次时重算），
   *   不然每轮现算会让静态段每发一张表情就变一次（v0.13.1 那个坑）。
   *   于是「常驻按使用次数」这个语义默认是**慢半拍**的 —— 这个按钮就是让人手动催一次。
   *   ★ 它是显式的清单变化：`bumpStickersVersion()` → 所有群下一轮重算窗口（会各失效一次缓存，认）。
   */
  app.post('/api/stickers/recalc', async () => {
    const version = bumpStickersVersion();
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, version };
  });

  /**
   * ★★ v0.23.0：分组 + 顺序（整文档覆盖 + `rev` 乐观并发）。
   *
   *   为什么不拆成 create/rename/delete/move 一堆接口：布局是**一份小文档**，
   *   整篇覆盖最不容易出现「两条命令之间读到半截状态」。代价是并发写会互相盖 ——
   *   所以带 `rev`：不匹配回 409 并把最新布局一起带回去，客户端重拉重试。
   *
   *   ★ 只有**拍平后的顺序真的变了**才 `bumpStickersVersion()`（所有群下一轮重算窗口）；
   *     只改组名 / 建空组不该让全站的静态段缓存重来。
   *   ★ 但 `stickers_changed` 广播**每次都要发** —— 别的标签页要重拉组名。
   */
  app.put<{ Body: { rev?: number; groups?: unknown } }>('/api/stickers/layout', async (req, reply) => {
    const b = req.body ?? {};
    const allIds = listStickers().map((s) => s.id);
    const before = flattenLayout(readLayout(allIds));
    let next;
    try {
      next = writeLayout({ groups: (Array.isArray(b.groups) ? b.groups : []) as never }, allIds, typeof b.rev === 'number' ? b.rev : undefined);
    } catch (e) {
      if (e instanceof LayoutConflictError) {
        reply.code(409);
        return { ok: false, error: e.message, layout: e.current };
      }
      throw e;
    }
    const after = flattenLayout(next);
    if (JSON.stringify(before) !== JSON.stringify(after)) bumpStickersVersion();
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true, layout: next };
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/:id', async (req, reply) => {
    if (!deleteSticker(req.params.id)) {
      reply.code(404);
      return { ok: false, error: '表情不存在' };
    }
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'stickers_changed' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/stickers/:id/use', async (req, reply) => {
    const s = getSticker(req.params.id);
    if (!s) {
      reply.code(404);
      return { ok: false, error: '表情不存在' };
    }
    bumpStickerUse(s.id);
    return { ok: true };
  });

  /**
   * 让 VLM 给一张图起个表情名。
   *
   * ★ 它**绝不自动落库** —— 只回一个建议，前端把它填进输入框让用户改。
   *   理由：VLM 会犯两种静默的错（起得太泛、起得太长），
   *   两种都会让 send_sticker 用不起来，而用户不会知道为什么。
   *
   * ★ prompt 跟识图那个**分开**（`STICKER_NAMING_PROMPT`）：
   *   共用 `vision.ts` 的配置项的话，改识图 prompt 会把表情起名带坏。
   */
  app.post<{ Body: { blob?: string } }>('/api/stickers/suggest', async (req, reply) => {
    const blob = String(req.body?.blob ?? '').trim();
    if (!blob) {
      reply.code(400);
      return { error: '缺 blob' };
    }
    const r = await suggestStickerLabel(blob);
    if (!r.ok) {
      reply.code(r.code ?? 400);
      return { error: r.error };
    }
    return { ok: true, label: r.label, raw: r.raw, truncated: r.truncated, bytes: labelBytes(r.label) };
  });

  // ------------------------------------------------------------ 用户资料卡（v0.11）
  /**
   * 查一个标签能不能命中（v0.13.3）。
   *
   * ★ 为什么要有这个端点：命中规则现在有三种结果（hit / ambiguous / miss），
   *   而且是「唯一命中才算」—— 出问题时（「为什么它不发这张」）光看列表看不出来。
   *
   * ★ 它同时给验收用：验收脚本是**独立进程**，直接 import `lookupSticker` 会
   *   查它自己那个空库（不是被测服务的库）。**这类「测试看起来跑了、其实查了错库」
   *   的假绿必须从架构上避免** —— 一切走 HTTP。
   */
  app.get<{ Querystring: { label?: string; agent?: string } }>('/api/stickers/resolve', async (req) => {
    const label = String(req.query.label ?? '');
    const r = lookupSticker(label, req.query.agent || undefined);
    return {
      query: label,
      normalizedKey: normalizeKey(label),
      result: r.kind,
      sticker: r.kind === 'hit' ? { id: r.sticker.id, label: r.sticker.label } : null,
      candidates: r.kind === 'ambiguous' ? r.candidates.map((s) => ({ id: s.id, label: s.label })) : [],
    };
  });

  /**
   * 你是谁：名字 / 头像 / 一段自我介绍。
   *
   * ★ 它跟「口令」「局域网令牌」是三件不同的事，别混：
   *   资料卡 = agent 眼里你是谁（进 prompt）
   *   口令   = provider 密钥解不解得开（加密）
   *   令牌   = 能不能连上这个服务（鉴权）
   */
  app.get('/api/user-profile', async () => ({
    profile: readUserProfile(),
    limits: { nameBytes: NAME_MAX_BYTES, bioBytes: BIO_MAX_BYTES },
  }));

  app.put<{ Body: Partial<{ name: string; bio: string; avatarBlob: string | null; avatarThumbBlob: string | null }> }>(
    '/api/user-profile',
    async (req, reply) => {
      const b = req.body ?? {};
      // ★ 2026-11-22：只传真正带了的字段。以前头像三个键固定传（undefined），
      //   把「保存名字/自我介绍」变成「顺手清空头像」——见 core/user.ts 的注释。
      const patch: Parameters<typeof writeUserProfile>[0] = {};
      if (b.name !== undefined) patch.name = b.name;
      if (b.bio !== undefined) patch.bio = b.bio;
      if (b.avatarBlob !== undefined) patch.avatarBlob = b.avatarBlob;
      if (b.avatarThumbBlob !== undefined) patch.avatarThumbBlob = b.avatarThumbBlob;
      const r = writeUserProfile(patch);
      if (!r.ok) {
        reply.code(400);
        return { ok: false, error: r.error, profile: r.profile };
      }
      return { ok: true, profile: r.profile };
    },
  );

  /**
   * 用户头像上传：和 agent 头像**同一套**（原始 body + `?thumb=` 缩略图 hash）。
   *
   * ★ 为什么复制一份而不是抽公共函数：两者的**落点**不同（一个写 agents 表，
   *   一个写 settings 里的 profile），但读图/校验/存 blob 那三行是一样的。
   *   抽公共函数的收益是省 6 行，代价是多一层间接 —— 这种规模不值得抽。
   *   真要抽，等出现第三个调用方那天。
   */
  app.post<{ Querystring: { thumb?: string }; Body: unknown }>('/api/user-profile/avatar', async (req, reply) => {
    const { sniffImageMime, writeBlob, MAX_IMAGE_BYTES } = await import('../media/upload.js');
    const raw = req.body as Buffer | string | undefined;
    const buf = rawBodyToBuffer(raw);
    if (!buf.length) {
      reply.code(400);
      return { error: '空内容' };
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      reply.code(413);
      return { error: `头像太大：${buf.length} 字节，上限 ${MAX_IMAGE_BYTES}` };
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      reply.code(415);
      return { error: '只接受 png / jpeg / webp / gif 原始字节' };
    }
    const hash = writeBlob(buf, sniffed.ext, 'avatars');
    const thumb = req.query.thumb ? String(req.query.thumb).replace(/[^a-f0-9]/g, '') : null;
    const r = writeUserProfile({ avatarBlob: hash, avatarThumbBlob: thumb || hash });
    if (!r.ok) {
      reply.code(400);
      return { ok: false, error: r.error };
    }
    return { ok: true, avatar_blob: hash, avatar_thumb_blob: thumb || hash };
  });

  // ------------------------------------------------------------ agents
  app.get('/api/agents', async () => listAgents().map(toAgentDto));

  app.post('/api/agents', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    /**
     * ★ v0.20.0：`kind:'external'` 的外部 agent —— persona 可省（它的人设在别的进程里），
     *   provider/model 一律忽略并落 null。
     */
    const ext = b.kind === 'external';
    if (!b.name || (!ext && !b.persona)) {
      reply.code(400);
      return { error: ext ? 'name 必填' : 'name 与 persona 必填' };
    }
    /**
     * ★ v0.14.4：人设是 L3 persona 块，800 字是硬上限。
     *   以前只有 `writeCoreBlock` 拦，创建/编辑 agent 这条主路径反而没拦 ——
     *   写进库后 prompt 用全文、抽屉只显示前 800，一编辑就切尾巴。
     */
    if (!ext) {
      const { coreLimit } = await import('../core/memory.js');
      const persona = String(b.persona);
      if (persona.length > coreLimit('persona')) {
        reply.code(400);
        return { error: `人设超过 ${coreLimit('persona')} 字上限（当前 ${persona.length} 字），请压缩后再保存` };
      }
    }
    /**
     * ★ 2026-11-20 修：handle 撞车以前直接冒成 **500**（SQLite 的 UNIQUE 约束抛到最外层），
     *   响应体是空的、日志里只有一句 UNIQUE constraint failed。
     *
     *   这个 bug 是验收脚本撞出来的：几套打 live 库的脚本用
     *   `handle: \`mm${i+1}${Date.now() % 1000}\`` —— 前缀 + 0~999 尾数，
     *   跑够多轮尾数必然重复（实测库里已堆了 169 个测试 agent），
     *   于是「建 3 个 agent」偶发红，而那套代码单独跑永远是绿的。
     *
     *   修法：先查一次重名，命中就 409 + 说清「是 handle 撞了」，
     *   让调用方（前端 / 脚本）能自己换个 handle 重试，而不是对着 500 干瞪眼。
     */
    const handle = b.handle ? String(b.handle).replace(/^@/, '') : undefined;
    if (handle && getAgentByHandle(handle)) {
      reply.code(409);
      return { error: `handle "@${handle}" 已被占用，换一个`, conflict: 'handle' };
    }
    try {
      const agent = insertAgent({
        name: String(b.name),
        handle,
        kind: ext ? 'external' : 'hosted',
        persona: ext ? '' : String(b.persona),
        provider_id: ext ? null : ((b.provider_id as string) ?? null),
        model_id: ext ? null : ((b.model_id as string) ?? null),
        accent_color: (b.accent_color as string) ?? null,
        /**
         * ★ v1.0.1：**创建时就能选头像**。
         *   以前这里不传，于是前端传 `avatar_thumb_blob` 是白传 ——
         *   建出来永远是 `insertAgent` 按 id 稳定挑的那个预设（看起来像「设置没生效」）。
         *   和 `POST /api/agents/:id/avatar` 同一套取值：`preset:xxx` 或 blob hash。
         */
        ...(typeof b.avatar_thumb_blob === 'string' ? { avatar_thumb_blob: b.avatar_thumb_blob } : {}),
        ...(typeof b.avatar_blob === 'string' ? { avatar_blob: b.avatar_blob } : {}),
        ...(typeof b.avatar_focus === 'string' ? { avatar_focus: b.avatar_focus } : {}),
        persona_extra_json: b.persona_extra ? JSON.stringify(b.persona_extra) : null,
        params_json: b.params ? JSON.stringify(b.params) : undefined,
        memory_policy_json: b.memory_policy ? JSON.stringify(b.memory_policy) : null,
        speak_weight: typeof b.speak_weight === 'number' ? b.speak_weight : 1.0,
      });
      /**
       * ★ v0.15.0：发布名在**创建时**就分配（§29.13）。
       *   静态段必须能渲染出 `<你的发布名>`，而「首次发布才分配」时映射还不存在 ——
       *   实现者只能现算 handle，撞名/空 handle 时 prompt 指的路径和闸放行的路径不是一个。
       *   分配是同步的（无 await），失败也不该让创建失败。
       */
      if (!ext) {
        try {
          const { assignPublishName } = await import('../core/publish.js');
          assignPublishName(agent.id, agent.handle);
        } catch {
          /* 分配失败不阻塞创建：启动回填会补上 */
        }
      }
      return toAgentDto(agent);
    } catch (e) {
      // 兜底：并发场景下「查重」和「插入」之间仍可能被抢（两个请求同时过了查重）
      const msg = String((e as Error).message ?? '');
      if (/UNIQUE|constraint/i.test(msg)) {
        reply.code(409);
        return { error: handle ? `handle "@${handle}" 已被占用，换一个` : '名称冲突，换一个再试', conflict: 'unique' };
      }
      throw e;
    }
  });

  app.put<{ Params: { id: string } }>('/api/agents/:id', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const k of [
      'name',
      'handle',
      'persona',
      'provider_id',
      'model_id',
      'accent_color',
      'speak_weight',
      'enabled',
      'avatar_focus',
      'avatar_blob',
      'avatar_thumb_blob',
    ]) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    if (b.persona_extra !== undefined) patch.persona_extra_json = JSON.stringify(b.persona_extra);
    if (b.params !== undefined) patch.params_json = JSON.stringify(b.params);
    if (b.memory_policy !== undefined) patch.memory_policy_json = JSON.stringify(b.memory_policy);
    // ★ v0.14.4：编辑 agent 也是 persona 的写入路径，800 字上限同样要拦
    if (typeof patch.persona === 'string') {
      const { coreLimit } = await import('../core/memory.js');
      if (patch.persona.length > coreLimit('persona')) {
        reply.code(400);
        return { error: `人设超过 ${coreLimit('persona')} 字上限（当前 ${patch.persona.length} 字），请压缩后再保存` };
      }
    }
    /**
     * ★ 2026-11-20：改名也会撞 UNIQUE(handle)，和创建那条路同一个病 ——
     *   以前这里同样直接冒 500。规则要一条：撞了就 409，说清是 handle。
     */
    if (typeof patch.handle === 'string') {
      const h = (patch.handle as string).replace(/^@/, '');
      patch.handle = h;
      const holder = getAgentByHandle(h);
      if (holder && holder.id !== req.params.id) {
        reply.code(409);
        return { error: `handle "@${h}" 已被占用，换一个`, conflict: 'handle' };
      }
    }
    const beforeAgent = getAgent(req.params.id);
    try {
      const a = updateAgent(req.params.id, patch as never);
      if (!a) {
        reply.code(404);
        return { error: 'agent 不存在' };
      }
      /**
       * ★ v0.19：provider 换了 → 旧省电档作废。
       *   省电档存的是 {provider_id, model_id}，不清理的话下次切档会拿旧家的模型名
       *   去请求新家（解析时虽然会 bad_alt 拦下，但留着一条永远不合法的配置只会让人困惑）。
       */
      if (beforeAgent && a.provider_id !== beforeAgent.provider_id) dropAltModel(a.id);
      return toAgentDto(a);
    } catch (e) {
      const msg = String((e as Error).message ?? '');
      if (/UNIQUE|constraint/i.test(msg)) {
        reply.code(409);
        return { error: 'handle 已被占用，换一个', conflict: 'handle' };
      }
      throw e;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/agents/:id', async (req) => {
    deleteAgent(req.params.id);
    // ★ v0.19：agent 没了，它的省电档也一起摘掉（幂等；启动时还会再清一次孤儿 key）
    dropAltModel(req.params.id);
    return { ok: true };
  });

  /**
   * ★ v0.19 模型档位：省电档 + 用途档的读写。
   *   - `alt_models[agentId] = {provider_id, model_id}`：必须与 agent 同 provider
   *   - `utility_model = {provider_id, model_id} | null`：后台用途档（v0.19.1 接线）
   *   - 空值 = 清除（不是 400）；非空但不在已拉取列表 = 400
   */
  app.get('/api/model-tiers', async () => {
    const alts = readAltModels();
    return {
      alt_models: alts,
      utility_model: readUtilityModel(),
      agents: listAgents().map((a) => ({
        id: a.id,
        name: a.name,
        provider_id: a.provider_id,
        model_id: a.model_id,
        alt: alts[a.id] ?? null,
        models: a.provider_id ? listKnownModels(a.provider_id) : [],
      })),
    };
  });

  app.put<{ Body: { alt_models?: Record<string, { provider_id?: string; model_id?: string; reasoning?: string } | null>; utility_model?: { provider_id?: string; model_id?: string } | null } }>(
    '/api/model-tiers',
    async (req, reply) => {
      const b = req.body ?? {};
      const warnings: unknown[] = [];
      /**
       * 两遍：先把所有 agent 的省电档校验完，再统一落盘。
       * 一遍校验一遍写的话，第二个 agent 出错时第一个已经写进去了 —— 回执还是 400，用户以为全没存。
       */
      const pending: {
        agent: NonNullable<ReturnType<typeof getAgent>>;
        entry: { provider_id: string; model_id: string; reasoning?: string } | null;
      }[] = [];
      if (b.alt_models && typeof b.alt_models === 'object') {
        for (const [agentId, raw] of Object.entries(b.alt_models)) {
          const agent = getAgent(agentId);
          if (!agent) {
            reply.code(400);
            return { error: `agent 不存在：${agentId}` };
          }
          const rs = raw?.reasoning ? String(raw.reasoning).trim().slice(0, 40) : '';
          const entry = raw ? { provider_id: String(raw.provider_id ?? ''), model_id: String(raw.model_id ?? ''), ...(rs ? { reasoning: rs } : {}) } : null;
          if (entry && (!entry.provider_id || !entry.model_id)) {
            reply.code(400);
            return { error: `省电档缺 provider_id / model_id：${agentId}` };
          }
          const r = checkAltModel(agent, entry);
          if (!r.ok) {
            reply.code(400);
            return { error: r.error?.message ?? '保存省电档失败', code: r.error?.code };
          }
          warnings.push(...r.warnings);
          pending.push({ agent, entry });
        }
      }
      for (const p of pending) setAltModel(p.agent!, p.entry);
      if (b.utility_model !== undefined) {
        const entry = b.utility_model ? { provider_id: String(b.utility_model.provider_id ?? ''), model_id: String(b.utility_model.model_id ?? '') } : null;
        if (entry && (!entry.provider_id || !entry.model_id)) {
          reply.code(400);
          return { error: '用途档缺 provider_id / model_id' };
        }
        const r = setUtilityModel(entry);
        if (!r.ok) {
          reply.code(400);
          return { error: r.error?.message ?? '保存用途档失败', code: r.error?.code };
        }
        warnings.push(...r.warnings);
      }
      // 改完用途档 / 省电档就把熔断清掉：配置变了就该立刻重试，别等 10 分钟
      clearUtilityCircuits();
      return { ok: true, warnings, ...({ alt_models: readAltModels(), utility_model: readUtilityModel() } as object) };
    },
  );

  // ------------------------------------------------------------ providers
  app.get('/api/providers', async () =>
    listProviders().map((p) => toProviderSafe(p, p.api_key_enc && !keyring.locked ? '****' : null)),
  );

  app.post('/api/providers', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const label = String(b.label ?? '');
    const kind = String(b.kind ?? 'openai-compat');
    const baseUrl = String(b.base_url ?? '');
    if (!label || !baseUrl) {
      reply.code(400);
      return { error: 'label 与 base_url 必填' };
    }
    let apiKeyEnc: Uint8Array | null = null;
    let keyDekEnc: Uint8Array | null = null;
    if (b.api_key) {
      if (keyring.locked) {
        reply.code(423);
        return { error: 'LOCKED', message: '先解锁才能保存密钥' };
      }
      const id = `p_${Date.now().toString(36)}`;
      const { cipher, wrappedDek } = encryptSecret(keyring.peek(), String(b.api_key), `provider:${id}:api_key`);
      apiKeyEnc = cipher;
      keyDekEnc = wrappedDek;
      const row = insertProvider({
        id,
        label,
        kind,
        base_url: baseUrl,
        api_key_enc: apiKeyEnc,
        key_dek_enc: keyDekEnc,
        extra_json: b.extra ? JSON.stringify(b.extra) : null,
      });
      return toProviderSafe(row, maskSecret(String(b.api_key)));
    }
    const row = insertProvider({ label, kind, base_url: baseUrl, extra_json: b.extra ? JSON.stringify(b.extra) : null });
    return toProviderSafe(row, null);
  });

  app.put<{ Params: { id: string } }>('/api/providers/:id', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cur = getProvider(req.params.id);
    if (!cur) {
      reply.code(404);
      return { error: 'provider 不存在' };
    }
    const patch: Record<string, unknown> = {};
    if (b.label !== undefined) patch.label = String(b.label);
    if (b.kind !== undefined) patch.kind = String(b.kind);
    if (b.base_url !== undefined) patch.base_url = String(b.base_url);
    if (b.extra !== undefined) patch.extra_json = JSON.stringify(b.extra);
    if (b.api_key) {
      if (keyring.locked) {
        reply.code(423);
        return { error: 'LOCKED', message: '先解锁才能保存密钥' };
      }
      const { cipher, wrappedDek } = encryptSecret(keyring.peek(), String(b.api_key), `provider:${cur.id}:api_key`);
      patch.api_key_enc = cipher;
      patch.key_dek_enc = wrappedDek;
    }
    const row = updateProvider(cur.id, patch as never);
    // 换了 key / 地址 → 可能之前熔断过，立刻允许重试
    clearUtilityCircuits();
    return toProviderSafe(row!, b.api_key ? maskSecret(String(b.api_key)) : null);
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (req) => {
    deleteProvider(req.params.id);
    clearUtilityCircuits();
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/test', async (req, reply) => {
    let cfg;
    try {
      cfg = providerConfig(req.params.id);
    } catch (e) {
      /**
       * ★★ v0.21.4：**别把「钥匙不对」也回 423**。
       *
       *   以前这里一律 `reply.code(423)`，于是 master.key 与库不匹配时，
       *   界面上显示「Locked」，用户去解锁也没用 —— 那不是锁的问题。
       *   现在按错误类型分开：真锁着 → 423；钥匙不对 → 409 + 人话怎么修。
       */
      const err = e as Error & { code?: string };
      const mismatch = err.code === 'KEY_MISMATCH';
      reply.code(mismatch ? 409 : 423);
      return {
        ok: false,
        code: mismatch ? 'KEY_MISMATCH' : 'LOCKED',
        detail: mismatch ? `${err.message}\n修法：用当初设的那个口令解锁（设置 → 安全），或给这家供应商重填一次 API key。` : err.message,
      };
    }
    const adapter = adapterFor(cfg.kind);
    return adapter.test(cfg);
  });

  /**
   * 拉一个 provider 的模型列表。
   *
   * ★ v0.11.2：**拉成功就存下来**（`core/models.ts`）。以前这里纯透传，
   *   于是「Agent → 模型 ID」只能是个裸 input —— 要做下拉就得每次开设置页都打上游：
   *   慢、要 key、离线直接空。现在缓存优先，`?refresh=1` 才强制联网。
   */
  app.get<{ Params: { id: string }; Querystring: { refresh?: string } }>('/api/providers/:id/models', async (req, reply) => {
    const force = req.query.refresh === '1';
    const cache = readModelCache();
    const cached = cache[req.params.id];
    if (cached && !force) {
      return { models: cached.models, cached: true, at: cached.at, stale: Date.now() - cached.at > STALE_MS };
    }
    let cfg;
    try {
      cfg = providerConfig(req.params.id);
    } catch (e) {
      // 密钥没解锁（423）：有缓存就先用着，总比给个错误强
      if (cached) return { models: cached.models, cached: true, at: cached.at, stale: false, note: '密钥未解锁，用的是缓存' };
      const err = e as Error & { code?: string };
      const mismatch = err.code === 'KEY_MISMATCH';
      reply.code(mismatch ? 409 : 423);
      return { error: err.message, code: mismatch ? 'KEY_MISMATCH' : 'LOCKED' };
    }
    const adapter = adapterFor(cfg.kind);
    if (!adapter.listModels) return { models: cached?.models ?? [], cached: !!cached, at: cached?.at ?? 0, unbounded: true };
    try {
      const models = await adapter.listModels(cfg);
      saveModelList(req.params.id, models);
      return { models, cached: false, at: Date.now(), stale: false };
    } catch (e) {
      /**
       * ★ 拉失败了**别把缓存冲掉**，把它当降级返回。
       *   这是「离线也能配 agent」的关键：上游挂了不代表以前知道的模型名就不存在了。
       */
      if (cached) return { models: cached.models, cached: true, at: cached.at, stale: true, note: `上游拉取失败（${(e as Error).message.slice(0, 80)}），用的是缓存` };
      reply.code(400);
      return { error: (e as Error).message };
    }
  });

  /** 所有缓存过的模型合并成一个去重列表（前端给「自定义模型」做候选） */
  app.get('/api/models/known', async () => {
    const cache = readModelCache();
    return { models: allKnownModels(cache), byProvider: cache };
  });

  // ------------------------------------------------------------ ollama
  app.get('/api/ollama/status', async () => {
    const rows = listProviders().filter((p) => p.kind === 'ollama');
    const row = rows[0];
    const baseUrl = row?.base_url || 'http://127.0.0.1:11434';
    const adapter = adapterFor('ollama');
    const probe = await adapter.test({ id: 'probe', kind: 'ollama', baseUrl, apiKey: null, extra: {} });
    return { ...probe, baseUrl, configured: !!row };
  });

  // ------------------------------------------------------------ chats
  /**
   * 会话列表。
   * ★ v0.14.11 修：`?archived=1` 以前走的是 `listChats(true)`，而那个参数的意思是「**包含**归档」，
   *   于是「归档文件夹」里会列出**全部**会话（还能对任意一条点「恢复」）。现在两个方向都显式过滤：
   *   默认只给未归档，`?archived=1` 只给已归档。
   */
  app.get<{ Querystring: { archived?: string } }>('/api/chats', async (req) => {
    const all = listChats(true);
    const wantArchived = req.query.archived === '1';
    const picked = all.filter((c) => (wantArchived ? c.archived === 1 : c.archived === 0));
    /**
     * ★★ v0.21.12：拖动排序下线。不再读顺序表，直接按 `listChats()` 的
     *   `(updated_at DESC, id DESC)` 下发；置顶的排序交给前端 `lib/chatgroups.ts`。
     */
    const previews = lastMessagePreviews(picked.map((c) => c.id));
    return picked.map((c) => dtoToChatDto(c, previews.get(c.id) ?? null));
  });

  /**
   * 左栏会话顺序（v0.21.11）—— ★★ v0.21.12 **已下线**，恒返 410。
   *
   * ★ 为什么留 410 而不是删路由：
   *   删掉的话老前端（用户开着没刷新的标签页）会拿到 404，然后 `api.ts` 抛
   *   「接口不存在」这种**看起来像 bug** 的错。410 + `deprecated` 是明说「这功能不要了」。
   * ★ 为什么代码不删：`core/chatsort.ts` 的纯函数留着（有 12 条验收守着，
   *   以后想回来随时能接），只是零调用。
   */
  app.put('/api/chats/order', async (_req, reply) => {
    reply.code(410);
    return { error: '拖动排序已下线（v0.21.12 改成「置顶 + 按活跃排」）', deprecated: true };
  });

  /**
   * 恢复自动排序（v0.21.11）—— ★★ v0.21.12 同样下线，恒返 410。
   *
   * ★ 语义上它现在**永远等于现状**（左栏本来就是活跃排序），所以没有必要保留写口。
   */
  app.delete('/api/chats/order', async (_req, reply) => {
    reply.code(410);
    return { error: '拖动排序已下线，左栏本来就按活跃排', deprecated: true };
  });

  app.post('/api/chats', async (req, reply) => {
    const b = (req.body ?? {}) as { kind?: 'dm' | 'group'; title?: string; members?: string[]; rules?: Record<string, unknown> };
    if (!b.members?.length) {
      reply.code(400);
      return { error: 'kind 与 members 必填' };
    }
    /**
     * ★★ v0.21.20（评审 §3.2）：创建口补四道校验 —— 以前这里只查「非空」，
     *   `kind` 随便什么字符串都落库（类型声明是假的）、`members` 不查存在性
     *   （`chats.kind` 没有 CHECK、`chat_members` 没有 FK，能造出「幽灵成员」的群）、
     *   `kind:'dm'` 带三个人也照收（之后 `findDmWithAgent` 永远找不到它）、
     *   `rules` 原样并入（读侧虽然只认 DEFAULT_RULES 的键，但库里会留脏键）。
     */
    if (b.kind !== 'dm' && b.kind !== 'group') {
      reply.code(400);
      return { error: "kind 只能是 'dm' 或 'group'" };
    }
    const memberIds = [...new Set(b.members.filter((m): m is string => typeof m === 'string' && !!m))];
    if (memberIds.length === 0) {
      reply.code(400);
      return { error: 'members 里没有合法的 agent id' };
    }
    const missing = memberIds.filter((id) => !getAgent(id));
    if (missing.length) {
      reply.code(400);
      return { error: `成员不存在：${missing.join('、')}` };
    }
    if (b.kind === 'dm' && memberIds.length !== 1) {
      reply.code(400);
      return { error: '私聊只能有一个 agent 成员（多人请开群聊）' };
    }
    /** rules 只收 `DEFAULT_RULES` 里有的键（和读侧 `chatRules()` 同一份白名单） */
    let cleanRules: Record<string, unknown> | undefined;
    if (b.rules && typeof b.rules === 'object') {
      const { DEFAULT_RULES } = await import('../core/types.js');
      cleanRules = {};
      for (const key of Object.keys(DEFAULT_RULES)) {
        if (key in b.rules) (cleanRules as Record<string, unknown>)[key] = (b.rules as Record<string, unknown>)[key];
      }
    }
    /**
     * ★ v0.14.11：私聊去重 —— 同一个 agent 只允许一条 DM。
     *   以前这里无脑 INSERT，于是「设置 → 会话」点两次就堆两个私聊（live 库实测 1 个 agent 4 条）。
     *   已有就复用（归档着的顺手解归档，点进去看到的是历史而不是空白），并告诉前端 `reused:true`。
     *   群聊不去重（同一个群名可以有多个）。
     */
    if (b.kind === 'dm') {
      const { findDmWithAgent, updateChat } = await import('../core/repo.js');
      const existing = findDmWithAgent(memberIds[0]!);
      if (existing) {
        const revived = existing.archived ? updateChat(existing.id, { archived: 0 }) ?? existing : existing;
        const { broadcast } = await import('../api/ws.js');
        broadcast({ t: 'chats_changed' });
        return { ...toChatDto(revived), reused: true };
      }
    }
    let chat;
    try {
      chat = insertChat({
        kind: b.kind,
        title: b.title ?? null,
        members: [USER_ID, ...memberIds],
        rules: cleanRules as never,
      });
    } catch (e) {
      if (e instanceof ExternalMemberLimitError) {
        reply.code(409);
        return { error: 'EXT_TOO_MANY_IN_CHAT', max: e.max };
      }
      throw e;
    }
    return toChatDto(chat);
  });

  app.put<{ Params: { id: string } }>('/api/chats/:id', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const updated = updateChat(req.params.id, {
      title: b.title !== undefined ? (b.title as string | null) : undefined,
      rules: b.rules as never,
      archived: b.archived as number | undefined,
      // ★ v0.11：群聊/DM 能换头像了
      avatar_blob: b.avatar_blob !== undefined ? (b.avatar_blob as string | null) : undefined,
      avatar_thumb_blob: b.avatar_thumb_blob !== undefined ? (b.avatar_thumb_blob as string | null) : undefined,
    });
    if (!updated) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return toChatDto(updated);
  });

  /** 群聊 / DM 自定义头像上传：和 agent 头像同一套（原始 body + `?thumb=` 缩略图 hash） */
  app.post<{ Params: { id: string }; Querystring: { thumb?: string }; Body: unknown }>('/api/chats/:id/avatar', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const { sniffImageMime, writeBlob, MAX_IMAGE_BYTES } = await import('../media/upload.js');
    const raw = req.body as Buffer | string | undefined;
    const buf = rawBodyToBuffer(raw);
    if (!buf.length) {
      reply.code(400);
      return { error: '空内容' };
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      reply.code(413);
      return { error: `头像太大：${buf.length} 字节，上限 ${MAX_IMAGE_BYTES}` };
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      reply.code(415);
      return { error: '只接受 png / jpeg / webp / gif 原始字节' };
    }
    const hash = writeBlob(buf, sniffed.ext, 'avatars');
    const thumb = req.query.thumb ? String(req.query.thumb).replace(/[^a-f0-9]/g, '') : null;
    const c = updateChat(chat.id, { avatar_blob: hash, avatar_thumb_blob: thumb || hash });
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, avatar_blob: c?.avatar_blob, avatar_thumb_blob: c?.avatar_thumb_blob };
  });

  app.delete<{ Params: { id: string } }>('/api/chats/:id', async (req) => {
    deleteChat(req.params.id);
    // ★ v0.13.2：群没了，它那份表情窗口快照也一起清掉（免得设置里攒一堆孤儿键）
    dropStickerWindow(req.params.id);
    return { ok: true };
  });

  /**
   * ★ v0.12 刹车总开关。
   *
   *   单独一个端点而不是让前端 `PUT /api/chats/:id { rules: {...} }` ——
   *   两个理由：
   *   ① **语义**：这是「按下去」不是「改配置」，前端不用先拿全量 rules 再合并写回
   *      （那个往返里如果 rules 被别人改了，会把别人的改动覆盖掉）。
   *   ② **可审计**：`safe_mode_at` / `safe_mode_reason` 记下谁在什么时候因为什么按的，
   *      事后复盘比一句「哦我当时关了一下」有用。
   */
  app.post<{ Params: { id: string }; Body: { on?: boolean; minutes?: number; reason?: string } }>(
    '/api/chats/:id/safe-mode',
    async (req, reply) => {
      const chat = getChat(req.params.id);
      if (!chat) {
        reply.code(404);
        return { error: 'chat 不存在' };
      }
      const on = req.body?.on !== false;
      const patch = setSafeMode(on, { minutes: req.body?.minutes, reason: req.body?.reason });
      const updated = updateChat(chat.id, { rules: patch });
      if (!updated) {
        reply.code(500);
        return { error: '写入失败' };
      }
      const rules = chatRules(updated);
      const { broadcast } = await import('../api/ws.js');
      broadcast({ t: 'chats_changed' });
      // 按下去要立刻告诉所有人「停了」—— 前端靠这条把红按钮点亮，不用等轮询
      broadcast({ t: 'safe_mode', chatId: chat.id, on: safeModeActive(rules) });
      return {
        ok: true,
        safe_mode: safeModeActive(rules),
        until: rules.safe_mode_until ?? null,
        remainingMs: safeModeRemaining(rules),
        rules,
      };
    },
  );

  /**
   * 加成员。
   *
   * ★ v0.11 修的两个洞（都是「不报错，但语义坏了」）：
   *   ① **DM 不能加成员**。`POST /api/chats` 建 DM 时限制了「只能一个 agent」，
   *      但这个端点没有 —— 直接打就能把一个私聊变成三人群。
   *   ② **不能加不存在的人**。以前 addMember 会往 chat_members 里塞一个
   *      指向空气的 member_id（SQLite 没外键约束在这个表上）。
   */
  app.post<{ Params: { id: string }; Body: { memberId: string } }>('/api/chats/:id/members', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    if (chat.kind === 'dm') {
      reply.code(400);
      return { error: '私聊不能加成员（想多人聊请建群聊）' };
    }
    const agent = getAgent(req.body?.memberId ?? '');
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    try {
      addMember(req.params.id, agent.id, 'member');
    } catch (e) {
      if (e instanceof ExternalMemberLimitError) {
        reply.code(409);
        return { error: 'EXT_TOO_MANY_IN_CHAT', chatId: req.params.id, max: e.max };
      }
      throw e;
    }
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, members: listMembers(req.params.id) };
  });

  /**
   * 删成员。
   *
   * ★ v0.11：**不能把最后一个 agent 删掉**。
   *   删空了之后 `pickSpeakers` 的候选池是空的，于是「发了消息没人回」——
   *   而且**一个提示都没有**，用户只会以为坏了。宁可在这里 400，也不让它静默降级。
   *   （用户本身不算 agent，`chat_members` 里还有 `user:june`，所以不能只看 members.length。）
   */
  app.delete<{ Params: { id: string; memberId: string } }>('/api/chats/:id/members/:memberId', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const agentsLeft = listMembers(req.params.id).filter((id) => id !== USER_ID);
    if (chat.kind === 'group' && agentsLeft.length <= 1 && agentsLeft.includes(req.params.memberId)) {
      reply.code(400);
      return { error: '至少要留一个 agent（删空了就没人能说话了）' };
    }
    removeMember(req.params.id, req.params.memberId);
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, members: listMembers(req.params.id) };
  });

  // ------------------------------------------------------------ messages
  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string; session?: string; read?: string } }>(
    '/api/chats/:id/messages',
    async (req, reply) => {
      /**
       * ★★ v0.21.20（评审 §3.2）三个入口毛病一起修：
       *   ① `?limit=-5` → SQLite 的负 LIMIT = **无上限**（一次拉全会话）；`?limit=abc` → NaN 让
       *      `if (opts.limit)` 不拼 LIMIT，同样是全量。现在 clamp 到 1..200，NaN 回落 50。
       *   ② 不存在的 chatId 以前回 200 + 空数组，还无条件 `setCursor` 写一行孤儿游标
       *      （`/api/chats/:id/read` 就是为此在 v0.21.12 修过的，这条路漏了）。现在 404，不写游标。
       *   ③ 空页（`before` 越界 / 非法）以前把游标写成 **0**，把「已读」整个重置；现在空页不动游标。
       */
      const chat = getChat(req.params.id);
      if (!chat) {
        reply.code(404);
        return { error: 'chat 不存在' };
      }
      const rawLimit = Number(req.query.limit ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 50;
      const rawBefore = req.query.before !== undefined ? Number(req.query.before) : undefined;
      const before = Number.isFinite(rawBefore) ? Math.max(1, Math.floor(rawBefore as number)) : undefined;
      // ★ v0.21.4：时间线要「（已撤回）」占位 —— 带撤回行回来，正文由 DTO 剥空
      const msgs = visibleMessages(req.params.id, { limit, beforeSeq: before, sessionId: req.query.session, tombstones: true, includeUnfinished: true });
      // 视图里的读游标推进：★ read=0 时不推进（后台轮询 / 第二端预览用，不能替用户「已读」）
      // ★ 空页也不推进：`msgs.length === 0` 时写 0 等于把已读游标重置成「全未读」
      if (req.query.read !== '0' && msgs.length > 0) setCursor(req.params.id, USER_ID, msgs[msgs.length - 1]!.seq);
      /**
       * ★★ v1.3.0：列表档走 `compact` —— 剥掉 `toolResult` 全文、`why`、`raw_tail`。
       *   实测这条接口 82% 的体积是这三样，而前端折叠卡只读 `body.text`。
       *   ★ 必须是箭头函数：`msgs.map(toMessageDto)` 会把 **index** 当成第二个参数传进去，
       *     而第二个参数现在是 `DtoOptions`（类型检查抓到的）。
       */
      return { messages: msgs.map((m) => toMessageDto(m, { compact: true })), hasMore: msgs.length === limit };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { text: string; replyTo?: string; attachments?: unknown[]; tempPolicy?: { noPool?: boolean }; stickerId?: string; sessionId?: string };
  }>(
    '/api/chats/:id/messages',
    async (req, reply) => {
      const b = req.body ?? ({} as never);
      const text = String(b.text ?? '').trim();
      const attachments = Array.isArray(b.attachments) ? b.attachments : undefined;
      /**
       * ★ v0.13：发表情时 `text` 可以空 —— 服务端会用表情的 label 填上。
       *   前端只要传 `stickerId` 就行。
       */
      if (!b.stickerId && !text && !(attachments && attachments.length)) {
        reply.code(400);
        return { error: 'text 必填（或带至少一个附件 / 传 stickerId）' };
      }
      /**
       * ★★ v0.21.16：**发送目标段**（可选）。
       *
       *   不传 = 老行为（落最新 active 段）；传了必须属于本 chat 且 active。
       *   ★ 两个状态码要分开，因为它们要用户做的事不一样：
       *     · 409 已归档 → 教他去点「取消归档并继续」（**不替他改状态**）
       *     · 400 不属于本 chat / 不存在 → 说明目标已经作废了，前端该清掉写目标
       *   ★ 这里只接 `SendTargetError` 一种 —— 库坏了、磁盘满这些真故障不许一起吞。
       */
      let r;
      try {
        r = await sendUserMessage({
          chatId: req.params.id,
          text,
          replyTo: b.replyTo ?? null,
          attachments: attachments as never,
          tempPolicy: b.tempPolicy,
          stickerId: b.stickerId,
          sessionId: typeof b.sessionId === 'string' && b.sessionId ? b.sessionId : undefined,
        });
      } catch (e) {
        if (e instanceof SendTargetError) {
          reply.code(e.code === 'session_archived' ? 409 : 400);
          return { error: e.message, code: e.code };
        }
        throw e;
      }
      return {
        userMessage: toMessageDtoForWire(r.userMessage),
        roundToken: r.roundToken,
        speakers: r.speakers,
        reason: r.reason,
        /** ★ v0.21.16：真的落进了哪一段 + 本轮预算闸结论（前端切视图 / 验收比对口径） */
        sessionId: r.sessionId,
        budget: r.budget,
      };
    },
  );
  app.post<{ Params: { id: string }; Body: { text: string; tempPolicy?: { noPool?: boolean }; sessionId?: string } }>(
    '/api/chats/:id/preview-round',
    async (req, reply) => {
      try {
        return previewRound(
          req.params.id,
          String(req.body?.text ?? ''),
          req.body?.tempPolicy,
          typeof req.body?.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : undefined,
        );
      } catch (e) {
        reply.code(400);
        return { error: (e as Error).message };
      }
    },
  );

  /**
   * ★ v0.13.4：重试的三种拒绝要用**不同状态码** —— 界面上是「这轮没产出，要不要再来一次」，
   *   而 429/409/400 分别对应「次数用完了」「这条不用重试」「参数不对」。
   *   全都回 200 + ok:false 的话，前端只能显示一句「失败」，用户不知道该干什么。
   */
  app.post<{ Params: { id: string } }>('/api/messages/:id/retry', async (req, reply) => {
    const r = await retryMessage(req.params.id);
    if (r.reason === 'not_found') reply.code(404);
    else if (r.reason === 'not_retryable') reply.code(400);
    else if (r.reason === 'attempt_limit') reply.code(429);
    return r;
  });

  /**
   * ★★ v0.21.5：手动**续写**（不是重跑）。
   *
   *   起因：2026-11-24 凌晨那场评审里 6 条 `STREAM terminated`，其中三条是「说到一半断了」
   *   （out=315 / 155 / 207）。用户看到的只有「生成失败 + 重试」，点重试是从头再来 ——
   *   既多花一遍输入的钱，还可能把已经跑过的工具再执行一次。
   *
   *   三种拒绝分三个码，和 retry 一个口径：404 没这条 / 400 这条没有断点 / 429 次数用完。
   */
  app.post<{ Params: { id: string } }>('/api/messages/:id/continue', async (req, reply) => {
    const r = await continueMessage(req.params.id);
    if (r.reason === 'not_found') reply.code(404);
    else if (r.reason === 'not_continuable') reply.code(400);
    else if (r.reason === 'attempt_limit') reply.code(429);
    return r;
  });

  app.post<{ Params: { id: string } }>('/api/messages/:id/stop', async (req) => ({ ok: abortTurn(req.params.id) }));

  /**
   * ★★ v1.3.0：**单条消息详情（全文档）** —— 给紧凑列表「按需拉取」用。
   *
   *   背景：列表 DTO 从 v1.3.0 起剥掉 `toolResult` 全文 / `why` / `raw_tail`（省 82% 体积）。
   *   `tool_result` 展开时、debug 面板看 `why`/`raw_tail` 时，走这一条拿全量。
   *
   *   ★ 三条评审要求（小克第 1 轮 + 第 2 轮）：
   *     ① **用 message id，不用 seq** —— seq 只在 chat 内唯一，拿来寻址会串群。
   *     ② **必须校验 chat 归属** —— `read_attachment` 里已有先例：
   *        「messageId 全局，不校验就是越权通道」。这里要求显式带 `chatId` 并对上。
   *     ③ 返回结构是 `{ message }`，和列表的数组区分开，前端不会误当成列表项合并。
   */
  app.get<{ Params: { id: string }; Querystring: { full?: string; chatId?: string } }>('/api/messages/:id', async (req, reply) => {
    const m = getMessage(req.params.id);
    if (!m) {
      reply.code(404);
      return { error: '消息不存在' };
    }
    /**
     * ★ 归属校验：给了 chatId 就必须一致；不给则**拒绝**（不静默放行）。
     *   显式要求调用方带 chatId，是为了让「越权读」在调用点上就写不出来。
     */
    const claim = String(req.query.chatId ?? '');
    if (!claim) {
      reply.code(400);
      return { error: '必须带 chatId（用于校验归属）', messageId: req.params.id };
    }
    if (claim !== m.chat_id) {
      reply.code(403);
      return { error: '这条消息不属于该会话', messageId: req.params.id };
    }
    // full=1 → 全文；否则与列表同档（保持口径一致，前端拉错也不会意外放大）
    const full = req.query.full === '1';
    return { message: toMessageDto(m, { compact: !full }) };
  });

  /**
   * 撤回：本地软删 + 「已撤回」占位（DESIGN §10.3）。
   *
   * ★★ v0.21.4：以前这条路由**只置了 deleted**，三件事一起漏：
   *   ① 前端不看返回值也不改本地状态（界面没反应）；
   *   ② 消息列表按 `deleted=0` 过滤（重开就整条消失，「（已撤回）」永远出不来）；
   *   ③ 广播的还是 `status:'done'`（前端只认 status，看不出撤回）。
   *   现在：判据抽成纯函数 `canRecall()`，广播带 `deleted:1`，窗口/已撤回都回 409 + 人话。
   */
  app.post<{ Params: { id: string } }>('/api/messages/:id/recall', async (req, reply) => {
    const m = getMessage(req.params.id);
    const verdict = canRecall({
      exists: !!m,
      deleted: !!m?.deleted,
      mine: m?.sender_kind === 'user',
      createdAt: m?.created_at ?? 0,
    });
    if (!verdict.ok) {
      reply.code(verdict.reason === 'not_found' ? 404 : 409);
      return { ok: false, reason: verdict.reason, error: verdict.message };
    }
    recallMessage(req.params.id);
    const { broadcast } = await import('../api/ws.js');
    // ★ 占位要留在时间线上：广播里带 deleted，前端把这条改成「（已撤回）」而不是移除
    broadcast({ t: 'message_status', chatId: m!.chat_id, msgId: m!.id, status: m!.status, deleted: 1, reason: 'recalled' });
    return { ok: true, id: m!.id, deleted: 1 };
  });

  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>('/api/chats/:id/search', async (req, reply) => {
    const q = String(req.query.q ?? '').trim();
    /**
     * ★★ v0.21.20：`limit` 以前直接进 `Math.max(200, limit*20)`（FTS 上限），
     *   `?limit=100000` 会让 LIKE 兜底一次拉 200 万行 `body_json` 进内存逐行 includes()；
     *   `?limit=abc` 的 NaN 会让排序比较全假 → 0 命中。现在 clamp 1..200、NaN 回落 20。
     */
    const rawLimit = Number(req.query.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 200)) : 20;
    if (!q) return { hits: [] };
    if (!getChat(req.params.id)) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    // ★ v1.3.0：搜索结果也是列表档，同样走 compact（同样的箭头函数理由）
    return { hits: searchMessages(req.params.id, q, limit).map((m) => toMessageDto(m, { compact: true })) };
  });

  // ------------------------------------------------------------ 未读 / 置顶 / 免打扰（P1 补）
  app.get('/api/unread', async () => ({ chats: unreadByChat(USER_ID) }));

  /** 一次性取会话与未读（前端 boot 用），免得每次都是两个请求 */
  app.get('/api/chat-flags', async () => {
    const rows = listChats(false).map((c) => ({ id: c.id, flags: chatFlags(c) }));
    return { chats: rows };
  });

  app.put<{ Params: { id: string }; Body: { pinned?: boolean; muted?: boolean } }>('/api/chats/:id/flags', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const flags = setChatFlags(chat.id, req.body ?? {});
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed', chatId: chat.id });
    return { ok: true, flags };
  });

  /**
   * ★★ v0.21.13：「标为已读」（左栏会话菜单用）。
   *
   *   ★ 先校验 chat 存在。不校验的话，传一个已删/不存在的 id 会往 `cursors` 写一条
   *     指向不存在 chat 的行 —— **v0.21.12 刚清完这类孤儿，别转身又造**（猫猫点的）。
   *   ★ 游标 = 当前最大 seq（空会话 0），见 `maxSeq()`。
   *   ★ 广播 `chats_changed`：别的标签页的红点也要灭，不能等下次轮询。
   */
  app.post<{ Params: { id: string } }>('/api/chats/:id/read', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const lastReadSeq = maxSeq(chat.id);
    setCursor(chat.id, USER_ID, lastReadSeq);
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed', chatId: chat.id });
    return { ok: true, lastReadSeq };
  });

  // ------------------------------------------------------------ sessions
  app.get<{ Params: { id: string } }>('/api/chats/:id/sessions', async (req) => listSessions(req.params.id));

  app.post<{ Params: { id: string } }>('/api/chats/:id/sessions', async (req) => {
    const s = startNewSession(req.params.id);
    // ★ 2026-11-20：广播一句「会话结构变了」。
    //   以前这里什么都不发 —— 别的标签页 / 顶部的段切换器不知道多了一段，
    //   于是「点新会话」只有点的那一侧知道，另一侧看着像没反应。
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'session_changed', chatId: req.params.id, sessionId: s.id, action: 'created' });
    return { session: s };
  });

  /**
   * DESIGN §12.1 写的形态：POST /api/sessions/:id/fork {fromSeq}。
   * 和 /api/chats/:id/fork 是同一件事，只是入口按 session 找 chat —— 两种写法都留着，
   * 免得前端为了一条路由去多查一次 chat。
   */
  app.post<{ Params: { id: string }; Body: { fromSeq?: number } }>('/api/sessions/:id/fork', async (req, reply) => {
    const src = getSession(req.params.id);
    if (!src) {
      reply.code(404);
      return { error: 'session 不存在' };
    }
    const fromSeq = Number(req.body?.fromSeq ?? 0);
    if (!fromSeq) {
      reply.code(400);
      return { error: 'fromSeq 必填（从哪一条消息岔出去）' };
    }
    const { forkSession } = await import('../core/repo.js');
    const r = forkSession(src.chat_id, fromSeq, src.id);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed', chatId: src.chat_id });
    broadcast({ t: 'session_changed', chatId: src.chat_id, sessionId: r.session!.id, action: 'forked' });
    return { ok: true, session: r.session, fromSeq: r.fromSeq };
  });

  /**
   * 归档 / 取消归档一个 session（v0.14.11 补了反向）。
   * ★ `archived:false` 只是把状态改回 active、清 `ended_at`，消息一条不动；
   *   如果这个 chat 里还有更新的 active 段，新消息仍然落在最新那段（`activeSession()` 取最新）——
   *   这跟分叉允许「多条 active 并存」是同一个口径，不是 bug。
   * ★ 归档仍然触发反思（DESIGN §8.3 第四条），取消归档不触发（没有新内容可反思）。
   */
  app.put<{ Params: { id: string }; Body: { archived?: boolean } }>('/api/sessions/:id/archive', async (req, reply) => {
    const s = getSession(req.params.id);
    if (!s) {
      reply.code(404);
      return { error: 'session 不存在' };
    }
    const wantArchived = req.body?.archived !== false;
    const { archiveSession, unarchiveSession } = await import('../core/repo.js');
    if (wantArchived) archiveSession(s.id);
    else unarchiveSession(s.id);
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: wantArchived ? 'archived' : 'unarchived' });
    if (wantArchived) {
      const { reflect } = await import('../core/reflect.js');
      // ★ v0.21.12：归档兜底要标来源（闸只拦 auto/archive，手动放行）
      void reflect(s.chat_id, { source: 'archive' })
        .then(async (r) => {
          if (r.ok) {
            const { broadcast: b2 } = await import('../api/ws.js');
            b2({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: 'reflected' });
          }
        })
        .catch(() => undefined);
    }
    return { ok: true, session: getSession(s.id) };
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/archive', async (req, reply) => {
    const s = getSession(req.params.id);
    if (!s) {
      reply.code(404);
      return { error: 'session 不存在' };
    }
    archiveSession(req.params.id);
    {
      const { broadcast } = await import('../api/ws.js');
      broadcast({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: 'archived' });
    }
    // ★ 归档触发反思（DESIGN §8.3 第四条「兜底：session 归档必然执行」）
    //   v0.5.3 才补上：以前归档只是改个状态位，反思一次都不跑，
    //   所以「聊完就归档」的会话永远没有反思产物。
    //   失败不影响归档结果（反思是后台的，归档是用户动作）。
    const { reflect } = await import('../core/reflect.js');
    // ★ v0.21.12：两条归档路由**都要传** archive（漏一条就漏人）
    void reflect(s.chat_id, { source: 'archive' })
      .then(async (r) => {
        if (r.ok) {
          const { broadcast } = await import('../api/ws.js');
          broadcast({ t: 'memory_op', agentId: '', op: 'reflect', layer: 'L2', brief: `归档反思写入 ${r.written} 条` });
        }
      })
      .catch(() => undefined);
    return { ok: true, reflectScheduled: true };
  });

  /** 从某条消息分叉出新 session（DESIGN §5.2 / §12.1）。语义见 repo.ts forkSession 的注释。 */
  app.post<{ Params: { id: string }; Body: { fromSeq?: number } }>('/api/chats/:id/fork', async (req, reply) => {
    const fromSeq = Number(req.body?.fromSeq ?? 0);
    if (!fromSeq) {
      reply.code(400);
      return { error: 'fromSeq 必填（从哪一条消息岔出去）' };
    }
    const { forkSession } = await import('../core/repo.js');
    const r = forkSession(req.params.id, fromSeq);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed', chatId: req.params.id });
    broadcast({ t: 'session_changed', chatId: req.params.id, sessionId: r.session!.id, action: 'forked' });
    return { ok: true, session: r.session, fromSeq: r.fromSeq };
  });

  /** 分叉点的上下文预览：告诉用户「从这条岔出去，另一条时间线上有多少条」 */
  app.get<{ Params: { id: string }; Querystring: { seq?: string } }>('/api/chats/:id/fork-preview', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const seq = Number(req.query.seq ?? 0);
    const msgs = visibleMessages(chat.id, { limit: 5000, includeDeleted: true });
    const target = msgs.find((m) => m.seq === seq);
    if (!target) {
      reply.code(404);
      return { error: '这条消息不存在' };
    }
    const after = msgs.filter((m) => m.seq > seq).length;
    const sessions = listSessions(chat.id);
    return {
      ok: true,
      seq,
      at: target.created_at,
      text: target.body.text.slice(0, 120),
      senderKind: target.sender_kind,
      senderId: target.sender_id,
      messagesAfter: after,
      sourceSessionId: target.session_id,
      hasActiveSession: sessions.some((s) => s.status === 'active'),
    };
  });

  // ------------------------------------------------------------ export / backup
  app.get<{ Params: { id: string }; Querystring: { format?: string } }>('/api/sessions/:id/export', async (req, reply) => {
    const { exportSession } = await import('../core/exporter.js');
    const fmt = (req.query.format ?? 'md') as 'md' | 'jsonl' | 'html';
    const s = getSession(req.params.id);
    if (!s) {
      reply.code(404);
      return { error: 'session 不存在' };
    }
    const body = exportSession(req.params.id, fmt);
    const filename = `${s.title.replace(/[\\/:*?"<>|]/g, '-')}.${fmt}`;
    reply.header('Content-Type', fmt === 'html' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    return body;
  });

  app.post('/api/backup', async () => {
    const file = backupDb();
    return { ok: true, file };
  });

  // ------------------------------------------------------------ stats
  app.get('/api/stats', async () => {
    const { getDb } = await import('../db/index.js');
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT m.chat_id, COUNT(*) AS messages,
                SUM(CASE WHEN m.sender_kind='agent' THEN 1 ELSE 0 END) AS agent_messages
         FROM messages m WHERE m.deleted = 0 GROUP BY m.chat_id`,
      )
      .all() as unknown as { chat_id: string; messages: number; agent_messages: number }[];
    const usage = db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(json_extract(usage_json,'$.tokens_in')),0) AS tin,
                COALESCE(SUM(json_extract(usage_json,'$.tokens_out')),0) AS tout,
                COALESCE(SUM(json_extract(usage_json,'$.latency_ms')),0) AS ms
         FROM messages WHERE usage_json IS NOT NULL`,
      )
      .get() as { n: number; tin: number; tout: number; ms: number };
    const { costSummary } = await import('../core/cost.js');
    /**
     * ★ v0.20：外部通道计数。没有这两个数，面板会显示「今天 0 次调用」，
     *   而群里实际有外部 agent 在说话 —— 容易被误读成坏了。
     */
    const external = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM messages m JOIN agents a ON a.id = m.sender_id
             WHERE m.deleted = 0 AND m.sender_kind = 'agent' AND a.kind = 'external') AS external_messages,
           (SELECT COUNT(*) FROM agents WHERE kind = 'external') AS external_agents`,
      )
      .get() as { external_messages: number; external_agents: number };
    return { perChat: rows, usage, cost: costSummary({ days: 30 }), ...external };
  });

  // ------------------------------------------------------------ 成本面板（DESIGN §14 P3）
  /**
   * 一次把面板要的东西都给了：按天/按模型/按种类/按会话 + 价目表现状。
   * `days` 默认 30（0 = 全部）。
   */
  /**
   * ★ 2026-11-23（六月要的）：清空成本账本。
   *
   *   只删 `cost_ledger`（这台机器的调用账本），**不动**：
   *     · `messages.usage_json` —— 每条消息自己那次调用的用量是消息的一部分；
   *     · `sessions.stats_json` —— 会话累计（预算闸读它）；
   *     · `models` 价目表；
   *     · `vision_cache` —— 缓存统计里的「累计花费」是另一份数。
   *   所以重置之后面板会从 0 开始重新累计，但历史消息上的用量角标还在 —— 这是故意的：
   *   「账本」和「消息上的用量」本来就是两份数据（cost.ts 开头写过）。
   *   ★ 要一起清干净的话得另做接口，别让人以为按一下全没了。
   */
  app.post<{ Body: { confirm?: boolean } }>('/api/cost/reset', async (req, reply) => {
    const { clearLedger } = await import('../core/cost.js');
    if (!req.body?.confirm) {
      reply.code(400);
      return { error: '要清空成本账本，请传 {"confirm":true}' };
    }
    /**
     * ★★ v0.21.9：**只清 API 流水，人工补充保留**（六月 2026-11-24 拍板）。
     *   回执要明说「还有 N 笔人工保留」，否则用户以为全清了。
     */
    const r = clearLedger();
    return { ok: true, removed: r.removed, keptManual: r.keptManual };
  });

  app.get<{ Querystring: { days?: string; chat?: string } }>('/api/cost', async (req) => {
    const { costSummary, listPrices, readFx, listManualCost } = await import('../core/cost.js');
    const days = req.query.days === undefined ? 30 : Math.max(0, Number(req.query.days) || 0);
    const summary = costSummary({ days, chatId: req.query.chat });
    const prices = listPrices();
    return {
      ...summary,
      days,
      // ★ v0.21.9：汇率 + 人工补充明细（面板要显示原值，所以单独给一份）
      fx: readFx(),
      manual: listManualCost(),
      // 价目表覆盖率：面板要能显式说「这几个模型没配价，所以钱是 0」
      prices: prices.map((p) => ({
        providerId: p.provider_id,
        modelId: p.model_id,
        priceIn: p.price_in,
        priceOut: p.price_out,
        priceCached: p.price_cached ?? null,
        priceCacheWrite: p.price_cache_write ?? null,
        /** ★ v0.21.9：这个单价录入时用的币种（NULL = 老数据，按元） */
        priceCurrency: p.price_currency ?? null,
      })),
      pricedModels: prices.filter((p) => p.price_in != null || p.price_out != null).length,
    };
  });

  /**
   * ★★ v0.21.9：汇率（1 美元 = ? 元）。
   *   · 人工填，不联网自动取 —— 本地单人应用，猜出来的汇率比没有更糟；
   *   · 只在**录入**和**显示**时用，**绝不重算历史**（改汇率不改历史人民币）。
   */
  app.put<{ Body: { cnyPerUsd?: number } }>('/api/cost/fx', async (req, reply) => {
    const { writeFx, readFx } = await import('../core/cost.js');
    const r = writeFx(Number(req.body?.cnyPerUsd));
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, fx: readFx() };
  });

  /**
   * 人工补充一笔前期花费。
   * ★ `unit='usd'` 且汇率未设 → **400**（不是静默按 0 存、也不是当人民币）：
   *   静默存 0 会让总额偏小且没人知道为什么；当人民币存则是算错钱。
   */
  app.post<{ Body: { amount?: number; unit?: 'cny' | 'usd'; note?: string; at?: number } }>('/api/cost/manual', async (req, reply) => {
    const { addManualCost } = await import('../core/cost.js');
    const r = addManualCost({
      amount: Number(req.body?.amount),
      unit: (req.body?.unit ?? 'cny') as 'cny' | 'usd',
      note: req.body?.note,
      at: req.body?.at,
    });
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, id: r.id, cost: r.cost };
  });

  /** 删一笔人工补充。**只删 `kind='manual'`** —— 机器账不许从这里删。 */
  app.delete<{ Params: { id: string } }>('/api/cost/manual/:id', async (req, reply) => {
    const { deleteManualCost } = await import('../core/cost.js');
    const removed = deleteManualCost(req.params.id);
    if (!removed) {
      reply.code(404);
      return { error: '没找到这笔人工补充（机器记的账不能从这里删）' };
    }
    return { ok: true };
  });

  /**
   * 价目 CRUD（元 / 百万 token）。设置页的「模型价格」就是打这个。
   * PUT 是 upsert：同一个 (provider, model) 再传一次就更新。
   */
  app.get<{ Querystring: { provider?: string; model?: string } }>('/api/prices', async (req) => {
    const { listPrices } = await import('../core/cost.js');
    return { prices: listPrices({ providerId: req.query.provider, modelId: req.query.model }) };
  });

  app.put<{
    Body: {
      provider_id?: string;
      model_id?: string;
      price_in?: number | null;
      price_out?: number | null;
      price_cached?: number | null;
      price_cache_write?: number | null;
      display_name?: string;
      context_window?: number;
      /**
       * ★ v0.21：模型能力三态（true / false / null=未知）。
       *   以前 `upsertPrice()` 支持这几列、但路由没转发 —— 于是「配了也没用」，
       *   识图的 self 档永远判 unknown → 全员回退 vlm。
       *   ★ 用 undefined 区分「没传」和「显式设成 null（未知）」：只改价的调用不能把已勾的视觉清掉。
       */
      supports_vision?: boolean | null;
      supports_tools?: boolean | null;
      max_output?: number | null;
      /** ★ v0.21.9：这个单价录入时用的币种（`CNY`/`USD`）；不传 = 不改 */
      price_currency?: string | null;
      /**
       * ★ v1.6：分档价。`undefined` = 不动（老客户端只改基础价时不能把档清掉）；
       *   `[]` = 清空；数组 = 整组替换。值域校验见 `validateTiers()`，不合法整单 400。
       */
      tiers?: { minTokensIn: number; priceIn: number; priceOut?: number | null; priceCached?: number | null; priceCacheWrite?: number | null }[];
    };
  }>('/api/prices', async (req, reply) => {
    const b = req.body ?? {};
    if (!b.provider_id || !b.model_id) {
      reply.code(400);
      return { error: 'provider_id 与 model_id 必填' };
    }
    const { upsertPrice, validateTiers } = await import('../core/cost.js');
    /**
     * ★ v1.6：先校验后写。不合法就整单 400 并指出第几档哪个字段 ——
     *   不静默纠正：把「3.0 填成 0.3」悄悄改回去，用户永远不知道自己配错了。
     */
    if (b.tiers !== undefined) {
      if (!Array.isArray(b.tiers)) {
        reply.code(400);
        return { error: 'tiers 必须是数组（[] = 清空）' };
      }
      const errs = validateTiers(b.tiers);
      if (errs.length > 0) {
        reply.code(400);
        return { error: 'TIERS_INVALID', message: '分档配置不合法', details: errs };
      }
    }
    // ★ 缓存价用 undefined 区分「没传」和「显式清空」：
    //   老前端只传 price_in/price_out 时，不能把已填的缓存价悄悄清掉
    const num = (v: number | null | undefined): number | null | undefined => (v === undefined ? undefined : v === null ? null : Number(v));
    const flag = (v: boolean | null | undefined): boolean | null | undefined => (v === undefined ? undefined : v === null ? null : !!v);
    const row = upsertPrice({
      provider_id: String(b.provider_id),
      model_id: String(b.model_id),
      display_name: b.display_name ?? null,
      context_window: typeof b.context_window === 'number' ? b.context_window : null,
      price_in: b.price_in === null || b.price_in === undefined ? null : Number(b.price_in),
      price_out: b.price_out === null || b.price_out === undefined ? null : Number(b.price_out),
      ...(num(b.price_cached) === undefined ? {} : { price_cached: num(b.price_cached) }),
      ...(num(b.price_cache_write) === undefined ? {} : { price_cache_write: num(b.price_cache_write) }),
      ...(flag(b.supports_vision) === undefined ? {} : { supports_vision: flag(b.supports_vision) }),
      ...(flag(b.supports_tools) === undefined ? {} : { supports_tools: flag(b.supports_tools) }),
      ...(num(b.max_output) === undefined ? {} : { max_output: num(b.max_output) }),
      /**
       * ★★ v0.21.9：录入币种。
       *   `price_in/out` 永远是**人民币**（服务端在 core 层折过），这一列只记
       *   「这个人民币价当时是按什么币录的」，好让面板写「· 按美元录入」。
       *   ★ 用 undefined 区分「没传」和「显式清空」——只改价的调用不能把来源抹掉。
       */
      ...(b.price_currency === undefined ? {} : { price_currency: b.price_currency === null ? null : String(b.price_currency).toUpperCase() }),
      // ★ v1.6：undefined = 不动；[] = 清空；数组 = 整组替换（校验已在上方做过）
      ...(b.tiers === undefined ? {} : { tiers: b.tiers }),
    });
    return { ok: true, price: row };
  });

  app.delete<{ Params: { provider: string; model: string } }>('/api/prices/:provider/:model', async (req) => {
    const { deletePrice } = await import('../core/cost.js');
    return { ok: deletePrice(req.params.provider, decodeURIComponent(req.params.model)) };
  });

  // ------------------------------------------------------------ 搜索（DESIGN §23，v0.8）

  /** 读搜索配置（设置页那块用它渲染） */
  app.get('/api/search', async () => {
    const { readSearchConfig } = await import('../core/websearch.js');
    const cfg = readSearchConfig();
    // 顺便报一下这个 provider 是不是 DeepSeek（只有它支持这套 tools API）
    const prov = cfg.provider_id ? getProvider(cfg.provider_id) : null;
    return {
      config: cfg,
      ready: !!(cfg.enabled && cfg.provider_id && prov),
      provider: prov ? { id: prov.id, label: prov.label, base_url: prov.base_url } : null,
      /** 面板要提示「只有 DeepSeek 的兼容端点提供 /v1/tools/search」 */
      isDeepSeek: !!prov && /deepseek\.com/i.test(prov.base_url),
    };
  });

  /** 改搜索配置（局部更新） */
  app.put<{ Body: Record<string, unknown> }>('/api/search', async (req) => {
    const { writeSearchConfig } = await import('../core/websearch.js');
    const b = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.provider_id !== undefined) patch.provider_id = b.provider_id ? String(b.provider_id) : null;
    if (b.needContent !== undefined) patch.needContent = !!b.needContent;
    for (const k of ['maxResults', 'maxCallsPerTurn', 'timeoutMs'] as const) {
      if (b[k] !== undefined) patch[k] = Number(b[k]);
    }
    const cfg = writeSearchConfig(patch);
    return { ok: true, config: cfg };
  });

  /** 手动试搜一次（设置页的「测试」按钮）—— 不经过模型，直接打 API */
  app.post<{ Body: { query?: string } }>('/api/search/test', async (req, reply) => {
    const { searchWeb } = await import('../core/websearch.js');
    const q = String(req.body?.query ?? '').trim();
    if (!q) {
      reply.code(400);
      return { error: 'query 必填' };
    }
    const r = await searchWeb(q);
    if (!r.ok) {
      reply.code(400);
      return { ok: false, error: r.error, ms: r.ms };
    }
    return { ok: true, ms: r.ms, cost: r.cost, results: r.results };
  });

  // ------------------------------------------------------------ 识图（DESIGN §22，v0.7）

  /** 读识图配置 + 缓存概况（设置页那块用它渲染） */
  app.get('/api/vision', async () => {
    const { readVisionConfig, cacheStats, visionReady, DEFAULT_VISION_PROMPT, MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TOTAL_BYTES, MAX_DEGRADED_DESCRIBE_PER_TURN, INLINE_PER_TURN_MIN, INLINE_PER_TURN_MAX } = await import('../core/vision.js');
    const cfg = readVisionConfig();
    return {
      config: cfg,
      ready: visionReady(cfg),
      cache: cacheStats(),
      defaultPrompt: DEFAULT_VISION_PROMPT,
      limits: {
        inlinePerTurnMin: INLINE_PER_TURN_MIN,
        inlinePerTurnMax: INLINE_PER_TURN_MAX,
        maxImageBytes: MAX_INLINE_IMAGE_BYTES,
        maxTotalBytes: MAX_INLINE_TOTAL_BYTES,
        degradedDescribe: MAX_DEGRADED_DESCRIBE_PER_TURN,
      },
      modes: ['off', 'vlm', 'self', 'both'],
    };
  });

  /** 改识图配置（局部更新：只传要改的键） */
  app.put<{ Body: Record<string, unknown> }>('/api/vision', async (req, reply) => {
    const { writeVisionConfig, visionReady, cacheStats } = await import('../core/vision.js');
    const { isVisionMode } = await import('../core/visionmode.js');
    const b = req.body ?? {};
    const patch: Record<string, unknown> = {};
    // ★ v0.21：mode 是唯一真源；老字段 enabled 仍接受（映射成 vlm/off）
    if (b.mode !== undefined) {
      if (!isVisionMode(b.mode)) {
        reply.code(400);
        return { error: `mode 只能是 off / vlm / self / both，收到 ${String(b.mode)}` };
      }
      patch.mode = b.mode;
    }
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.inlinePerTurn !== undefined) patch.inlinePerTurn = Number(b.inlinePerTurn);
    /**
     * ★ v0.21.14：`windowTurns` 只在 0/1/2 里取值。
     *   ★ 必须显式收下这个键 —— 漏在下面那个 `for` 白名单外面时，
     *     设置页「三档下拉」会**静默保存不上**（请求 200、库没变），
     *     和 v0.21.12「左栏右键菜单清单里有、代码没做」是同一类错。
     */
    if (b.windowTurns !== undefined) patch.windowTurns = Number(b.windowTurns);
    if (b.provider_id !== undefined) patch.provider_id = b.provider_id ? String(b.provider_id) : null;
    if (b.model_id !== undefined) patch.model_id = b.model_id ? String(b.model_id) : null;
    if (b.prompt !== undefined) patch.prompt = String(b.prompt ?? '');
    for (const k of ['maxPerTurn', 'maxTokens', 'timeoutMs', 'cacheLimit'] as const) {
      if (b[k] !== undefined) patch[k] = Number(b[k]);
    }
    const cfg = writeVisionConfig(patch as never);
    return { ok: true, config: cfg, ready: visionReady(cfg), cache: cacheStats() };
  });

  /**
   * ★ v0.21 切档预检：切到 self/both 之前，列出「哪些 agent 会回退、回退到哪档」。
   *   这是把「配置档 ≠ 生效档」在保存之前就说清楚。
   */
  app.get<{ Querystring: { mode?: string } }>('/api/vision/precheck', async (req) => {
    const { readVisionConfig, visionReady } = await import('../core/vision.js');
    const { resolveVisionMode, isVisionMode } = await import('../core/visionmode.js');
    const { adapterSupportsImage } = await import('../providers/index.js');
    const { getModelMeta } = await import('../core/modeltier.js');
    const cfg = readVisionConfig();
    const mode = isVisionMode(req.query.mode) ? req.query.mode : cfg.mode;
    const vlmReady = visionReady(cfg);
    const rows = listAgents().map((a) => {
      const meta = a.provider_id ? getModelMeta(a.provider_id, a.model_id ?? '') : null;
      const modelCapable = meta?.supports_vision === 1 ? 'yes' : meta?.supports_vision === 0 ? 'no' : 'unknown';
      const adapterOk = a.provider_id ? adapterSupportsImage(getProvider(a.provider_id)?.kind ?? '', a.model_id) : false;
      const d = resolveVisionMode({ mode, modelCapable, adapterSupportsImage: adapterOk, vlmReady });
      return {
        id: a.id,
        name: a.name,
        provider_id: a.provider_id,
        model_id: a.model_id,
        modelCapable,
        adapterSupportsImage: adapterOk,
        capable: d.capable,
        effective: d.effective,
        fallback: d.fallback ?? null,
        /** 这个 agent 在目标档下会不会回退（预检表只列 true 的） */
        willFallback: !!d.fallback,
      };
    });
    return { mode, vlmReady, agents: rows.filter((r) => r.willFallback) };
  });

  /** 清空识图缓存（换模型 / 想重看时用） */
  app.post('/api/vision/cache/clear', async () => {
    const { cacheClear, cacheStats } = await import('../core/vision.js');
    return { ok: true, cleared: cacheClear(), cache: cacheStats() };
  });

  /** 缓存列表（设置页显示「看过哪些图」，能按命中排序） */
  app.get<{ Querystring: { limit?: string } }>('/api/vision/cache', async (req) => {
    const { getDb } = await import('../db/index.js');
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const rows = getDb()
      .prepare('SELECT blob_hash, model_id, provider_id, text, tokens_in, cost, created_at, last_hit_at, hits FROM vision_cache ORDER BY created_at DESC LIMIT ?')
      .all(limit);
    return { entries: rows };
  });

  /**
   * 手动重跑一条消息的识图（气泡上的「重试」按钮）。
   * `force=true` 跳过缓存 —— 换成更强的模型之后想重看，就得有这条路。
   */
  app.post<{ Params: { id: string }; Body: { force?: boolean } }>('/api/messages/:id/describe', async (req, reply) => {
    const m = getMessage(req.params.id);
    if (!m) {
      reply.code(404);
      return { error: '消息不存在' };
    }
    /**
     * ★ v0.13.1：表情不需要识图 —— 用户已经亲手写过描述，那才是权威。
     *   这里显式回 400 而不是静默 200，不然用户点了没反应会以为坏了。
     */
    const { VLM_SKIP_KINDS, describeAttachments } = await import('../core/vision.js');
    if (VLM_SKIP_KINDS.has(m.kind)) {
      reply.code(400);
      return { error: '这是表情消息，它已经有你写的描述了，不需要识图' };
    }
    const r = await describeAttachments(m.id, { force: !!req.body?.force });
    const fresh = getMessage(m.id);
    const { broadcast } = await import('../api/ws.js');
    if (fresh) broadcast({ t: 'message_updated', chatId: m.chat_id, msg: toMessageDtoForWire(fresh)! });
    return { ok: r.failed === 0, ...r, imageText: fresh?.body.imageText ?? [] };
  });

  // ------------------------------------------------------------ 预设头像（免费素材，走静态资源）
  app.get('/api/avatar-presets', async () => {
    const { PRESET_AVATARS } = await import('../media/presets.js');
    return { presets: PRESET_AVATARS };
  });

  // ------------------------------------------------------------ 上传（拖拽发图 / 粘贴图片 / 自定义头像）
  /**
   * 原始 body 上传（`Content-Type: image/png` + 文件本体）。
   * ★ 不用 multipart：前端一个 fetch 就够，也不用引解析依赖（DESIGN §2.5 零依赖优先）。
   * 返回的 `blob` 就是内容寻址的 hash，消息附件里存它，读用 GET /api/blobs/:hash。
   */
  app.post<{ Querystring: { name?: string; kind?: string; mime?: string }; Body: unknown }>('/api/upload', async (req, reply) => {
    const { classifyUpload, writeBlob, MAX_IMAGE_BYTES, MAX_FILE_BYTES } = await import('../media/upload.js');
    const raw = req.body as Buffer | string | Record<string, unknown> | undefined;
    // ★ v0.14.1 的两个坑（text/plain 的 latin1 截坏、application/json 被解析器吃掉）
    //   现在统一在 `rawBodyToBuffer` 里，上传和共享区共用一份，见函数注释。
    const buf = rawBodyToBuffer(raw);
    if (buf.length === 0) {
      reply.code(400);
      return { error: '空内容' };
    }
    /**
     * ★ 类型以**文件头**为准（客户端给的 mime 只当提示）：改扩展名 / 谎报 Content-Type 都过不去。
     * ★ `?mime=` 是给 application/json + octet-stream 留的口子：浏览器的 File.type 有时是空的，
     *   前端会把它带过来；真图片仍然靠文件头判定（sniff 优先）。
     */
    const declared = String(req.query.mime || req.headers['content-type'] || '').split(';')[0]!.trim().toLowerCase();
    const kind = classifyUpload(buf, declared);
    if (!kind) {
      reply.code(415);
      return { error: `不支持的类型：${declared || '（没给 Content-Type）'}（图片必须是真的图片文件头）` };
    }
    const limit = kind.image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (buf.length > limit) {
      reply.code(413);
      return { error: `太大：${buf.length} 字节，上限 ${limit}`, limit };
    }
    const hash = writeBlob(buf, kind.ext, 'blobs');
    return {
      ok: true,
      blob: hash,
      url: `/api/blobs/${hash}`,
      name: String(req.query.name ?? `upload${kind.ext}`),
      mime: kind.mime,
      size: buf.length,
      image: kind.image,
    };
  });

  // ------------------------------------------------------------ agent 发布区（v0.15.0 §29.13）
  /**
   * 发布区配额：读生效值 + 默认值 + 范围 + 各发布目录的用量（含孤儿目录）。
   * ★ 只收白名单范围（mb 1~2048、files 1~100000）；留空回落默认，**不允许 0 = 不限**。
   */
  app.get('/api/files/publish-quota', async () => {
    const { publishQuota, PUBLISH_QUOTA_DEFAULT, PUBLISH_QUOTA_RANGES, publishUsageAll, listPublishDirs } = await import('../core/publish.js');
    return {
      quota: publishQuota(),
      defaults: PUBLISH_QUOTA_DEFAULT,
      ranges: PUBLISH_QUOTA_RANGES,
      usage: publishUsageAll(),
      dirs: listPublishDirs(),
    };
  });

  app.put<{ Body: { mb?: unknown; files?: unknown } }>('/api/files/publish-quota', async (req, reply) => {
    const { writePublishQuota } = await import('../core/publish.js');
    const b = (req.body ?? {}) as { mb?: unknown; files?: unknown };
    if (!('mb' in b) && !('files' in b)) {
      reply.code(400);
      return { error: '要给 mb 或 files（留空/ null = 回默认）' };
    }
    const r = writePublishQuota(b);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, quota: r.quota };
  });

  // ------------------------------------------------------------ 共享区（v0.14.5 §29.11，用户侧）
  /**
   * 共享区列表：列一层（不递归），带面包屑和占用统计。
   * ★ 这个口对 agent 不存在 —— agent 走 `list_dir('shared/...')` 工具，两条路都给的是同一份磁盘事实。
   */
  app.get<{ Querystring: { dir?: string } }>('/api/files/shared', async (req, reply) => {
    const { listSharedDir, sharedUsage } = await import('../core/shared.js');
    const r = listSharedDir(String(req.query.dir ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return { ...r, usage: sharedUsage() };
  });

  /**
   * 下载 / 预览原始字节。
   *
   * ★★ 这里刻意**不按扩展名回真实 Content-Type**：共享区里可能有用户拖进来的 `.html`，
   *   按扩展名回 `text/html` 就等于在本应用的 origin 里执行用户上传的脚本（存储型 XSS）。
   *   规则：图片 / pdf 回真类型并 inline；文本和 json 一律回 `text/plain; charset=utf-8`；
   *   其余回 `application/octet-stream` + attachment（只能下载，不能在页面里跑）。
   */
  app.get<{ Querystring: { path?: string } }>('/api/files/shared/raw', async (req, reply) => {
    const { sharedFileInfo } = await import('../core/shared.js');
    const info = sharedFileInfo(String(req.query.path ?? ''));
    if (isFileError(info)) {
      reply.code(fileErrStatus(info.code));
      return info;
    }
    const ext = path.extname(info.abs).toLowerCase();
    const image = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
    const pdf = ext === '.pdf';
    const mime = image ? info.mime : pdf ? 'application/pdf' : 'text/plain; charset=utf-8';
    const filename = path.basename(info.abs);
    reply.header('Content-Type', mime);
    reply.header('Content-Length', String(info.size));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header(
      'Content-Disposition',
      `${image || pdf ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    return reply.send(fs.createReadStream(info.abs));
  });

  /** 文本预览：只读前 64KB（别为一个预览把 32MB 读进内存） */
  app.get<{ Querystring: { path?: string } }>('/api/files/shared/text', async (req, reply) => {
    const { previewShared } = await import('../core/shared.js');
    const r = previewShared(String(req.query.path ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  /**
   * 把一个已经上传过的 blob 复制进共享区（聊天里勾了「放共享区」走这条）。
   * ★ 不重新走 HTTP 传字节：附件已经在 blobs 里了，这里从盘上读回来再写进 shared/。
   * ★ 聊天附件的 blob 仍然只属于那个群（`read_attachment` 的跨群校验不变）——
   *   这条口是「显式公开」，是另一个动作（§29.2 的 F-09）。
   */
  app.post<{ Body: { blob?: string; name?: string } }>('/api/files/shared', async (req, reply) => {
    const { resolveBlob } = await import('../media/blobs.js');
    const { storeSharedFile } = await import('../core/shared.js');
    const hash = String(req.body?.blob ?? '');
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      reply.code(400);
      return { error: 'blob 不合法（要 /api/upload 返回的那个 hash）' };
    }
    const blob = resolveBlob(hash, 'full');
    if (!blob) {
      reply.code(404);
      return { error: 'blob 不存在' };
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(blob.path);
    } catch {
      reply.code(404);
      return { error: 'blob 读不出来' };
    }
    const r = storeSharedFile(buf, String(req.body?.name ?? path.basename(blob.path)), blob.mime);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  /** 原始 body 直传共享区（设置页上传按钮 / curl）。白名单与 /api/upload 完全一致。 */
  app.post<{ Querystring: { name?: string; mime?: string }; Body: unknown }>('/api/files/shared/upload', async (req, reply) => {
    const { classifyUpload, MAX_IMAGE_BYTES, MAX_FILE_BYTES } = await import('../media/upload.js');
    const { storeSharedFile } = await import('../core/shared.js');
    const buf = rawBodyToBuffer(req.body);
    if (buf.length === 0) {
      reply.code(400);
      return { error: '空内容' };
    }
    const declared = String(req.query.mime || req.headers['content-type'] || '').split(';')[0]!.trim().toLowerCase();
    const kind = classifyUpload(buf, declared);
    if (!kind) {
      reply.code(415);
      return { error: `不支持的类型：${declared || '（没给 Content-Type）'}（图片必须是真的图片文件头）` };
    }
    const limit = kind.image ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (buf.length > limit) {
      reply.code(413);
      return { error: `太大：${buf.length} 字节，上限 ${limit}`, limit };
    }
    const r = storeSharedFile(buf, String(req.query.name ?? `upload${kind.ext}`), kind.mime);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  /** 软删（移进 `data/.trash/shared/`，审计留痕，索引当场摘） */
  app.delete<{ Querystring: { path?: string } }>('/api/files/shared', async (req, reply) => {
    const { deleteShared } = await import('../core/shared.js');
    const r = deleteShared(String(req.query.path ?? ''));
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  // ------------------------------------------------------------ 额外只读区（v0.14.6）
  /**
   * 老大在设置里挂的本机目录：agent 走 `extra/<别名>/...` 只读访问。
   *
   * ★ 为什么这是「设置」而不是「上传」：目录内容一直在变，PodChat 只是给它一个
   *   只读视图 + 全文索引；不复制、不改写。
   * ★ 可见性口径：能读到的就搜得到（sweepExtraRoots 和 read_file 走同一份配置）。
   */
  const extraList = async (): Promise<{ roots: { alias: string; path: string; exists: boolean }[] }> => {
    const { readExtraRoots } = await import('../core/extrapaths.js');
    const roots = readExtraRoots().map((r) => {
      let exists = false;
      try {
        exists = fs.statSync(r.path).isDirectory();
      } catch {
        exists = false;
      }
      return { alias: r.alias, path: r.path, exists };
    });
    return { roots };
  };

  app.get('/api/files/extra-roots', async () => extraList());

  /** 添加一个只读区：`{ alias?, path }`；alias 不填就用目录名 */
  app.post<{ Body: { alias?: string; path?: string } }>('/api/files/extra-roots', async (req, reply) => {
    const { EXTRA_MAX, readExtraRoots, sanitizeAlias, validateExtraPath, writeExtraRoots } = await import('../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../core/fileindex.js');
    const v = validateExtraPath(String(req.body?.path ?? ''));
    if (!v.ok) {
      reply.code(400);
      return { error: v.error };
    }
    const roots = readExtraRoots();
    if (roots.length >= EXTRA_MAX) {
      reply.code(400);
      return { error: `最多挂 ${EXTRA_MAX} 个只读区，先删一个` };
    }
    if (roots.some((r) => r.path.toLowerCase() === v.path.toLowerCase())) {
      reply.code(400);
      return { error: '这个目录已经挂过了' };
    }
    const wantAlias = String(req.body?.alias ?? '').trim() || path.basename(v.path);
    const alias = sanitizeAlias(wantAlias);
    if (!alias) {
      reply.code(400);
      return { error: '别名净化后为空，换一个（中文也支持）' };
    }
    if (roots.some((r) => r.alias.toLowerCase() === alias.toLowerCase())) {
      reply.code(400);
      return { error: `别名「${alias}」已经被占用了，换一个` };
    }
    writeExtraRoots([...roots, { alias, path: v.path }]);
    const scanned = sweepExtraRoots(readExtraRoots());
    return { ok: true, ...(await extraList()), scanned };
  });

  app.delete<{ Params: { alias: string } }>('/api/files/extra-roots/:alias', async (req, reply) => {
    const { readExtraRoots, writeExtraRoots } = await import('../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../core/fileindex.js');
    const key = req.params.alias.toLowerCase();
    const roots = readExtraRoots();
    const kept = roots.filter((r) => r.alias.toLowerCase() !== key);
    if (kept.length === roots.length) {
      reply.code(404);
      return { error: '没有这个只读区' };
    }
    writeExtraRoots(kept);
    // 别名删掉后索引行也要摘（否则「搜得到、读不到」）
    const removed = sweepExtraRoots(kept);
    return { ok: true, ...(await extraList()), scanned: removed };
  });

  /** 重新扫描（外面目录改了内容又不想重启时点它） */
  app.post('/api/files/extra-roots/rescan', async () => {
    const { readExtraRoots } = await import('../core/extrapaths.js');
    const { sweepExtraRoots } = await import('../core/fileindex.js');
    return { ok: true, scanned: sweepExtraRoots(readExtraRoots()) };
  });

  /**
   * 自定义头像上传：存图 + 直接把 agent 的 avatar_blob / thumb 指过去（缩略图由前端 Canvas 预缩后随 thumb 一起传）
   */
  app.post<{ Params: { id: string }; Querystring: { thumb?: string }; Body: unknown }>('/api/agents/:id/avatar', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { sniffImageMime, writeBlob, MAX_IMAGE_BYTES } = await import('../media/upload.js');
    const raw = req.body as Buffer | string | undefined;
    const buf = rawBodyToBuffer(raw);
    if (!buf.length) {
      reply.code(400);
      return { error: '空内容' };
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      reply.code(413);
      return { error: `头像太大：${buf.length} 字节，上限 ${MAX_IMAGE_BYTES}` };
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      reply.code(415);
      return { error: '只接受 png / jpeg / webp / gif 原始字节' };
    }
    const hash = writeBlob(buf, sniffed.ext, 'avatars');
    const thumb = req.query.thumb ? String(req.query.thumb).replace(/[^a-f0-9]/g, '') : null;
    const a = updateAgent(agent.id, { avatar_blob: hash, avatar_thumb_blob: thumb || hash });
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'agents_changed' });
    return { ok: true, avatar_blob: a?.avatar_blob, avatar_thumb_blob: a?.avatar_thumb_blob };
  });

  /**
   * 在资源管理器里打开某个 agent 的工作区（`data/files/agents/<id>/`）。
   *
   * ★ 为什么只在回环访问时允许：
   *   这个接口是「让跑服务那台电脑弹一个窗口」。局域网里的手机点了，
   *   窗口会开在家里那台电脑上 —— 用户看不到，还以为是坏的。
   *   所以非回环一律 403，并把原因说清楚。
   *
   * ★ 路径不从前端来：只认 agent.id 拼出来的固定目录，
   *   前端就算传个 `../../` 也没有入口可传。
   */
  app.post<{ Params: { id: string } }>('/api/agents/:id/open-workspace', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    /**
     * ★★ v1.8.1（F4）：和 `/api/files/open` 用同一道闸（含反代头拒绝）。
     *   以前只检 `req.ip` —— 反代之后所有请求的 socket 都是 127.0.0.1，等于白送。
     */
    const blocked = localOnlyReason(req as unknown as { ip?: string; headers: Record<string, unknown> });
    if (blocked) {
      reply.code(403);
      return { error: blocked };
    }
    const dir = path.join(ensureDirs().filesAgents, agent.id);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const { spawn } = await import('node:child_process');
      const [cmd, args] =
        process.platform === 'win32'
          ? ['explorer.exe', [dir]]
          : process.platform === 'darwin'
            ? ['open', [dir]]
            : ['xdg-open', [dir]];
      // ★ stdio: 'ignore' —— 沙箱里 pipe stdio 会 EPERM；这里也不需要子进程输出
      spawn(cmd, args as string[], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) {
      reply.code(500);
      return { error: `打不开：${(e as Error).message}` };
    }
    return { ok: true, path: dir };
  });

  // ------------------------------------------------------------ 文件审计 / pdf 缓存（v0.17）
  /**
   * 文件审计列表（只读）。
   * ★ `since` 早于尾部窗口时不是「悄悄少几条」——返回值里带 `sinceOutOfRange` + message，
   *   界面必须把它显示出来（千问提的：筛旧日期静默不全比报错更坏）。
   */
  app.get<{
    Querystring: {
      agent?: string;
      op?: string;
      since?: string;
      before?: string;
      limit?: string;
      offset?: string;
      /** 锚点三段：`?anchor=start-end-hash`（见 core/audit.ts 的 AuditAnchor） */
      anchor?: string;
    };
  }>('/api/audit', async (req) => {
    /**
     * ★ v0.21.9：锚点从查询串解析成 `{startBytes, endBytes, headHash}`。
     *   格式 `"<startBytes>-<endBytes>-<headHash>"`。解析不出来就当没传（退回第 1 页），
     *   **不能报错** —— 锚点是我们自己发出去的，客户端传个坏的不该 500。
     */
    let anchor: { startBytes: number; endBytes: number; headHash: string } | undefined;
    if (req.query.anchor) {
      const m = /^(\d+)-(\d+)-([0-9a-f]{6,64})$/.exec(req.query.anchor);
      if (m) anchor = { startBytes: Number(m[1]), endBytes: Number(m[2]), headHash: m[3]! };
    }
    return queryAudit({
      agent: req.query.agent,
      op: req.query.op,
      since: parseAuditTs(req.query.since),
      before: parseAuditTs(req.query.before),
      offset: Number(req.query.offset ?? 0),
      limit: Number(req.query.limit ?? 100),
      ...(anchor ? { anchor } : {}),
    });
  });

  app.get('/api/pdf-cache', async () => pdfCacheStats());
  app.delete('/api/pdf-cache', async () => clearPdfCache());

  // ------------------------------------------------------------ 文件预览 / 目录树（v0.18）
  /**
   * ★ 预览是**新的用户读面**（以前用户只能看共享区），所以：
   *   · `self/` 必须带 agent（不猜归属）；带 chat 时校验 agent 是该群成员；
   *   · 限流 30 次 / 10 秒（超了 429 + 一行进程日志，**不进审计**）；
   *   · 不回 HTML/SVG 内容，只给下载。
   */
  app.get<{ Querystring: { path?: string; agent?: string; chat?: string } }>('/api/files/preview', async (req, reply) => {
    if (previewRateLimited(String(req.ip ?? ''))) {
      reply.code(429).header('Retry-After', '10');
      return { error: '预览请求太频繁了，喘口气再点' };
    }
    const q = req.query;
    const pathRaw = String(q.path ?? '').trim();
    if (!pathRaw) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const agentId = String(q.agent ?? '').trim() || undefined;
    if (agentId && !getAgent(agentId)) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    if (agentId && q.chat) {
      const chat = getChat(String(q.chat));
      if (!chat) {
        reply.code(404);
        return { error: 'chat 不存在' };
      }
      if (!listMembers(chat.id).includes(agentId)) {
        reply.code(403);
        return { error: '这个 agent 不在当前会话里' };
      }
    }
    const r = await previewFile(pathRaw, { agent: agentId });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    return r;
  });

  app.get<{ Querystring: { path?: string; agent?: string; download?: string } }>('/api/files/raw', async (req, reply) => {
    const q = req.query;
    const r = resolveRawFile(String(q.path ?? ''), { agent: String(q.agent ?? '').trim() || undefined });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    const inline = r.inline && q.download !== '1';
    reply.header('Content-Type', r.mime);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Length', String(r.size));
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(r.name)}`);
    return fs.createReadStream(r.abs);
  });

  /**
   * 工作区抽屉：列**一层**目录（不递归）。
   * ★ 只读；过滤 `.trash` / `.tmp`；单目录最多 500 项。
   */
  app.get<{ Querystring: { root?: string; agent?: string; dir?: string; limit?: string } }>('/api/files/tree', async (req, reply) => {
    const q = req.query;
    const root = String(q.root ?? 'self');
    if (root !== 'self' && root !== 'shared' && root !== 'extra') {
      reply.code(400);
      return { error: 'root 只能是 self / shared / extra' };
    }
    const dir = String(q.dir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const limit = Math.min(Math.max(1, Number(q.limit ?? 200) || 200), 500);
    if (root === 'self') {
      const agentId = String(q.agent ?? '').trim();
      const agent = agentId ? getAgent(agentId) : null;
      if (!agent) {
        reply.code(400);
        return { error: 'root=self 时要给 agent（不猜归属）' };
      }
      const virtual = `self${dir ? '/' + dir : ''}`;
      const r = listDirOp(agent.id, virtual, { limit });
      if (isFileError(r)) {
        reply.code(fileErrStatus(r.code));
        return { error: r.error, code: r.code };
      }
      const entries = r.entries.filter((e) => !isInternalName(e.name));
      const usage = usageOf(agent.id);
      return { ok: true, root, agentId: agent.id, dir, entries, total: r.total, truncated: r.truncated, usage, quota: { bytes: SELF_QUOTA_BYTES, files: SELF_QUOTA_FILES } };
    }
    if (root === 'shared') {
      const virtual = `shared${dir ? '/' + dir : ''}`;
      const r = listDirOp('user', virtual, { limit });
      if (isFileError(r)) {
        reply.code(fileErrStatus(r.code));
        return { error: r.error, code: r.code };
      }
      const entries = r.entries.filter((e) => !isInternalName(e.name));
      return { ok: true, root, dir, entries, total: r.total, truncated: r.truncated, usage: sharedUsage() };
    }
    // extra：dir 空 = 列出挂载点
    if (!dir) {
      const roots = readExtraRoots();
      return {
        ok: true,
        root,
        dir,
        entries: roots.map((x) => ({ name: x.alias, kind: 'dir' as const, size: 0, mtime: 0 })),
        total: roots.length,
        truncated: false,
      };
    }
    const r = listDirOp('user', `extra/${dir}`, { limit });
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return { error: r.error, code: r.code };
    }
    return { ok: true, root, dir, entries: r.entries.filter((e) => !isInternalName(e.name)), total: r.total, truncated: r.truncated };
  });

  // ------------------------------------------------------------ blobs（头像 / 附件）
  app.get<{ Params: { hash: string }; Querystring: { size?: string } }>('/api/blobs/:hash', async (req, reply) => {
    const { resolveBlob } = await import('../media/blobs.js');
    const file = resolveBlob(req.params.hash, req.query.size === 'thumb' ? 'thumb' : 'full');
    if (!file) {
      reply.code(404);
      return { error: 'blob 不存在' };
    }
    reply.header('Content-Type', file.mime);
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    return fs.createReadStream(file.path);
  });

  // ------------------------------------------------------------ 局域网访问（DESIGN §11.3 / §25）
  /**
   * 「我这次要不要令牌」—— 只回一个布尔值，**故意不需要令牌**。
   * 前端断线重连 / 新设备打开时会先问它一句，不然拿不到任何提示。
   */
  app.get('/api/lan/required', async () => ({ required: lanActive() || process.env.PODCHAT_LAN_STRICT_LOOPBACK === '1', binding: activeBindingOf() }));

  /** 用令牌换 cookie（`<img src>` / `<a download>` 带不上自定义请求头，只能靠它） */
  app.post<{ Body: { token?: string } }>('/api/lan/auth', async (req, reply) => {
    const cfg = readLanConfig();
    const given = String(req.body?.token ?? '').trim();
    if (!given || given.length !== cfg.token.length || given !== cfg.token) {
      reply.code(401);
      return { ok: false, reason: '访问令牌不对' };
    }
    reply.header('Set-Cookie', `${COOKIE_NAME}=${tokenCookieValue(given)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
    return { ok: true };
  });

  app.get('/api/lan', async () => {
    const cfg = readLanConfig();
    const binding = activeBindingOf();
    const port = deps.port;
    return {
      /** 库里的期望值（下次启动生效） */
      enabled: cfg.enabled,
      /** 本进程实际绑的（现在就生效） */
      binding,
      /** 改了开关但还没重启 —— 设置页要能把这句话说出来 */
      needsRestart: cfg.enabled !== (binding === 'lan'),
      token: cfg.token,
      urls: lanUrls(port, cfg.token),
      addresses: localIPv4(),
      port,
      /** 局域网模式下 /api/__mock__/* 是关的（测试口不外放） */
      mockDisabled: lanActive(),
    };
  });

  app.put<{ Body: { enabled?: boolean; rotate?: boolean } }>('/api/lan', async (req) => {
    const b = req.body ?? {};
    if (typeof b.enabled === 'boolean') setLanEnabled(b.enabled);
    if (b.rotate === true) rotateLanToken();
    const cfg = readLanConfig();
    const binding = activeBindingOf();
    const port = deps.port;
    return {
      ok: true,
      enabled: cfg.enabled,
      binding,
      needsRestart: cfg.enabled !== (binding === 'lan'),
      token: cfg.token,
      urls: lanUrls(port, cfg.token),
    };
  });

  // ------------------------------------------------------------ mock 编排（仅测试用）
  /**
   * ★ 只影响 p_mock 这个 provider 的下一次调用。
   *
   *   以前这里写着「服务只绑 127.0.0.1，别把这个口暴露出去」——
   *   那是一句**约定**，不是一道**闸**。开了局域网模式之后约定就不成立了：
   *   谁在同一个 Wi-Fi 里都能往队列里塞脚本、或者把别人的脚本清掉。
   *   所以现在局域网模式直接 404（连「这里有个测试口」都不告诉他）。
   */
  const mockDisabled = (reply: FastifyReply): boolean => {
    if (!lanActive()) return false;
    reply.code(404).send({ error: 'not found' });
    return true;
  };

  app.post<{ Body: { text?: string; pass?: boolean; delayMs?: number; chunkDelayMs?: number; reasoning?: string; toolCall?: { name: string; args: Record<string, unknown> } } }>(
    '/api/__mock__/script',
    async (req, reply) => {
      if (mockDisabled(reply)) return;
      const { enqueueMockScript } = await import('../providers/mock.js');
      enqueueMockScript(req.body ?? {});
      return { ok: true, queued: 1 };
    },
  );

  app.post('/api/__mock__/clear', async (_req, reply) => {
    if (mockDisabled(reply)) return;
    const { clearMockScripts } = await import('../providers/mock.js');
    clearMockScripts();
    return { ok: true };
  });

  /**
   * ★★ 2026-11-26：把 mock 记到的调用**读出来**。
   *
   *   以前 `mockCalls` 只活在进程内，验收脚本 import 不到（服务是独立进程）。
   *   而「原生 tool role 回灌有没有真的发出去」这件事，**只能在请求侧看** ——
   *   落库的消息里看不出协议形态。所以开一个只读口。
   *
   *   ★ 和 `/api/__mock__/*` 同一套守卫：局域网模式下自动 404（见 `mockDisabled`）。
   */
  app.get('/api/__mock__/calls', async (_req, reply) => {
    if (mockDisabled(reply)) return;
    const { mockCalls } = await import('../providers/mock.js');
    return { calls: mockCalls.map((c) => ({ at: c.at, model: c.model, messages: c.messages, roles: c.roles ?? [], last: c.last.slice(-200) })) };
  });



  // ------------------------------------------------------------ 文件管理动作（v0.24.0）
  /**
   * 「用系统默认软件打开」「在资源管理器里定位」：**只在本机能做**。
   *
   * ★★ 六月 2026-11-30 要的右键菜单。安全上三条（评审猫猫/小克/小嘎）：
   *   ① 只允许 loopback —— 远程点了会开在跑服务那台机器上；
   *   ② **检测到反向代理头就拒绝** —— cloudflared/nginx 之后所有请求的 socket 地址都是 127.0.0.1，
   *      只信 req.ip 等于把「远程执行」这扇门白送（这是评审里最要紧的一条）；
   *   ③ 高危后缀（.exe/.bat/.cmd/.ps1/.vbs/.scr/.msi/.reg/.lnk）**只给定位、不给打开** ——
   *      系统默认打开一个 .bat 就是执行它。
   */
  const LOCAL_ONLY_MSG = '这个按钮只在跑 PodChat 那台电脑上有效（远程打开会开在那台机器上）';
  /**
   * ★ v1.8.1（F4）：补齐会被系统「默认打开即执行」的后缀。
   *   `.js/.jse` → WScript，`.wsf/.wsh` → Windows Script Host，`.vbe` → VBScript，
   *   `.url` → ShellExecute，`.msc/.cpl` → 控制台/控制面板，`.jar` → JVM，`.chm` → HH。
   */
  const HIGH_RISK_EXT = new Set([
    '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse',
    '.wsf', '.wsh', '.scr', '.msi', '.reg', '.lnk', '.com', '.pif',
    '.hta', '.url', '.msc', '.cpl', '.jar', '.chm',
  ]);
  function localOnlyReason(req: { ip?: string; headers: Record<string, unknown> }): string | null {
    const ip = String(req.ip ?? '');
    const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    if (!loopback) return LOCAL_ONLY_MSG;
    const h = req.headers ?? {};
    if (h['x-forwarded-for'] || h['x-real-ip'] || h['forwarded'] || h['cf-connecting-ip']) {
      return '检测到反向代理，本机专属操作一律拒绝（没法确认请求真的来自这台机器）';
    }
    return null;
  }
  /** 把虚拟路径解析成真实绝对路径；额外只读区/共享区由 resolvePath 自己校验越界与只读 */
  async function absOfVirtual(rawPath: string, agentRaw?: string): Promise<string | { error: string; code?: string }> {
    const { resolvePath } = await import('../core/files.js');
    const { isFileError } = await import('../core/files.js');
    const isSelf = rawPath.startsWith('self/') || rawPath === 'self';
    const agentId = String(agentRaw ?? '').trim() || (isSelf ? '' : 'webui');
    if (isSelf && !agentId) return { error: 'root=self 时要给 agent（不猜归属）' };
    const r = resolvePath(agentId, rawPath, 'read');
    if (isFileError(r)) return { error: r.error, code: r.code };
    return r.abs;
  }
  /** ★ 不给 shell：文件名里能有 & % 引号，拼字符串就是命令注入（评审小克） */
  async function spawnDetached(cmd: string, args: string[]): Promise<void> {
    const { spawn } = await import('node:child_process');
    await new Promise<void>((resolve) => {
      const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: false, shell: false, detached: true });
      child.on('error', () => resolve());
      child.on('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
  app.post<{ Body: { path?: string; agent?: string } }>('/api/files/open', async (req, reply) => {
    const blocked = localOnlyReason(req as unknown as { ip?: string; headers: Record<string, unknown> });
    if (blocked) {
      reply.code(403);
      return { error: blocked };
    }
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const abs = await absOfVirtual(rawPath, req.body?.agent);
    if (typeof abs !== 'string') {
      reply.code(400);
      return abs;
    }
    /**
     * ★★ v1.8.1（F4）：必须按**解析后的 abs** 判后缀。
     *   以前判 `rawPath`，而 `absOfVirtual` 会剥掉末尾的 `.`/空格 ——
     *   `self/x.ps1.` 正则匹配为空直接放行，解析后却是 `x.ps1`。
     */
    if (HIGH_RISK_EXT.has(path.extname(abs).toLowerCase())) {
      reply.code(403);
      return { error: '这个后缀会被系统直接执行，只允许「打开文件位置」' };
    }
    if (process.platform === 'win32') await spawnDetached('explorer.exe', [abs]);
    else if (process.platform === 'darwin') await spawnDetached('open', [abs]);
    else await spawnDetached('xdg-open', [abs]);
    return { ok: true, path: rawPath };
  });
  app.post<{ Body: { path?: string; agent?: string } }>('/api/files/reveal', async (req, reply) => {
    const blocked = localOnlyReason(req as unknown as { ip?: string; headers: Record<string, unknown> });
    if (blocked) {
      reply.code(403);
      return { error: blocked };
    }
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    const abs = await absOfVirtual(rawPath, req.body?.agent);
    if (typeof abs !== 'string') {
      reply.code(400);
      return abs;
    }
    if (process.platform === 'win32') {
      // explorer 的 /select, 只认「一个参数、逗号后不带空格」，路径里有逗号也得原样给它
      await spawnDetached('explorer.exe', ['/select,', abs]);
    } else if (process.platform === 'darwin') await spawnDetached('open', ['-R', abs]);
    else await spawnDetached('xdg-open', [abs.replace(/\/[^/]+$/, '')]);
    return { ok: true, path: rawPath };
  });
  /**
   * 删除（进回收站）。★ 不锁 loopback —— 手机上也要能删；能不能删只看这个根可不可写：
   *   self / shared 可以（都进 .trash），extra 是只读区，403。
   */
  app.delete<{ Querystring: { path?: string; agent?: string } }>('/api/files/entry', async (req, reply) => {
    const rawPath = String(req.query.path ?? '').trim();
    if (!rawPath) {
      reply.code(400);
      return { error: '要给 path' };
    }
    if (rawPath.startsWith('extra/')) {
      reply.code(403);
      return { error: '额外只读区只能读，不能删' };
    }
    if (rawPath.startsWith('shared/')) {
      const { deleteShared } = await import('../core/shared.js');
      /**
       * ★★ v0.24.1（六月实测「删除不能用」，报错 `没有 shared/shared/test.md`）：
       *   `deleteShared` 吃的是**相对 shared 的路径**，前端给的是虚拟路径（`shared/xxx`）。
       *   直接传进去 → resolveShared 当成 rel=`shared/xxx` → 拼出 `shared/shared/xxx`。
       */
      const relPath = rawPath.replace(/^shared\//, '');
      const del = deleteShared(relPath);
      if (isFileError(del)) {
        reply.code(fileErrStatus(del.code));
        return del;
      }
      return del;
    }

    const { deleteFileOp } = await import('../core/files.js');
    const agentId = String(req.query.agent ?? '').trim();
    if (!agentId) {
      reply.code(400);
      return { error: 'root=self 时要给 agent（不猜归属）' };
    }
    const r = deleteFileOp(agentId, rawPath);
    if (isFileError(r)) {
      reply.code(fileErrStatus(r.code));
      return r;
    }
    return r;
  });

  // ------------------------------------------------------------ debug 面板（DESIGN §14 P1）
  app.get<{ Params: { id: string } }>('/api/chats/:id/debug', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const session = activeSession(chat.id);
    let stats: Record<string, unknown> = {};
    try {
      stats = session.stats_json ? (JSON.parse(session.stats_json) as Record<string, unknown>) : {};
    } catch {
      stats = {};
    }
    const queue = activeQueue(chat.id);
    return {
      chatId: chat.id,
      sessionId: session.id,
      rules: chatRules(chat),
      lastContext: stats.ctxLast ?? null,
      sessionStats: stats,
      queue,
      agents: listAgents()
        .filter((a) => listMembers(chat.id).includes(a.id))
        .map((a) => ({ id: a.id, name: a.name, model: a.model_id, last_spoke_at: a.last_spoke_at, enabled: a.enabled })),
    };
  });

  // ------------------------------------------------------------ 记忆（P2a）
  /**
   * 手动加一条 L2 记忆（记忆抽屉里「补一条」用；验收脚本也走这条路）。
   * ★ createdAt 可显式指定：补录历史记忆时用（不传就是现在）。
   */
  app.post<{ Params: { id: string }; Body: { text?: string; tags?: string[]; importance?: number; createdAt?: number; sourceKind?: string } }>(
    '/api/agents/:id/memories',
    async (req, reply) => {
      const agent = getAgent(req.params.id);
      if (!agent) {
        reply.code(404);
        return { error: 'agent 不存在' };
      }
      const text = String(req.body?.text ?? '').trim();
      if (!text) {
        reply.code(400);
        return { error: 'text 必填' };
      }
      const { insertMemory, dedupe, replaceMemory, supersedeMemory, bumpMemory } = await import('../core/memory.js');
      // ★ v0.5.3：判重是四档（new / duplicate / extension / conflict），不是「重复就拒绝」。
      //   以前这里用 isDuplicate，把 conflict 和 extension 也当成「重复」拦了，
      //   于是手动补录一条「改过日期的同一件事」会被静默吞掉。
      const verdict = dedupe('agent', agent.id, text);
      const tags0 = Array.isArray(req.body?.tags) ? req.body!.tags!.map(String) : [];

      if (verdict.kind === 'duplicate') {
        // ★ v0.6.2：以前这里同样只返回 `action:'bumped'`，没调 bumpMemory
        //   （KNOWN-ISSUES 第 5 条）。手动补录和 agent 那条路必须一个口径。
        const bumped = bumpMemory(verdict.existing.id);
        return {
          ok: false,
          skipped: true,
          action: 'bumped',
          reason: verdict.reason,
          existing: { id: verdict.existing.id, text: verdict.existing.text },
          hits: bumped?.hits,
          importance: bumped?.importance,
        };
      }
      if (verdict.kind === 'extension') {
        replaceMemory(verdict.existing.id, text, `扩展：${verdict.reason}`);
        return { ok: true, action: 'extended', existing: { id: verdict.existing.id, text }, reason: verdict.reason };
      }
      const mem = insertMemory({
        ownerKind: 'agent',
        ownerId: agent.id,
        text,
        tags: tags0.length ? tags0 : verdict.kind === 'conflict' ? verdict.existing.tags : [],
        importance: typeof req.body?.importance === 'number' ? req.body.importance : 0.8,
        sourceKind: (req.body?.sourceKind as 'said' | 'inferred' | 'imported') ?? 'said',
        createdAt: typeof req.body?.createdAt === 'number' ? req.body.createdAt : undefined,
      });
      if (verdict.kind === 'conflict') {
        supersedeMemory(verdict.existing.id, mem.id, `被新记忆取代：${verdict.reason}`);
        return {
          ok: true,
          action: 'superseded',
          memory: mem,
          superseded: { id: verdict.existing.id, text: verdict.existing.text },
          reason: verdict.reason,
        };
      }
      return { ok: true, action: 'created', memory: mem, nearMiss: verdict.nearMiss ?? [] };
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tier?: string } }>('/api/agents/:id/memories', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { listMemories, countForgotten } = await import('../core/memory.js');
    const tier = (req.query.tier as never) || undefined;
    // ★ v0.15.2：把「已遗忘多少条」一起给前端 —— 否则「卡片 57 条 / 抽屉 5 条」看着像丢数据
    return { memories: listMemories('agent', agent.id, tier), forgotten: countForgotten('agent', agent.id, tier) };
  });

  /**
   * 清理测试污染的记忆（验收脚本用「第 N 号测试样本」灌进去的那种）。
   * ★ 2026-11-20 加：accept-p2a 每次跑都会写一条带随机后缀的记忆，
   *   跑了几遍之后 live 库里堆了 14 条几乎一样的条目，一检索就是一片。
   *   这个接口把它们软删掉（走 forgetMemory，留审计痕迹，不硬删）。
   */
  app.post<{ Params: { id: string }; Body: { pattern?: string } }>('/api/agents/:id/memories/purge', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { getDb } = await import('../db/index.js');
    const { forgetMemory } = await import('../core/memory.js');
    const pattern = String(req.body?.pattern ?? '%测试样本%');
    const rows = getDb()
      .prepare("SELECT id FROM memories WHERE owner_kind='agent' AND owner_id=? AND superseded_by IS NULL AND text LIKE ?")
      .all(agent.id, pattern) as unknown as { id: string }[];
    for (const r of rows) forgetMemory(r.id, '清理测试污染');
    return { ok: true, purged: rows.length, pattern };
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/memories/core', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { readCoreBlocks } = await import('../core/memory.js');
    return { blocks: readCoreBlocks(agent) };
  });

  /** 用户改 core 块（by:'user' —— persona 也能改，因为人设是你的） */
  app.put<{ Params: { id: string; block: string }; Body: { text: string } }>('/api/agents/:id/memories/core/:block', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { writeCoreBlock, coreLimit } = await import('../core/memory.js');
    const block = req.params.block as never;
    const text = String(req.body?.text ?? '');
    if (block === 'persona') {
      // persona 落在 agents.persona（用户维护的只读块）
      // ★ v0.14.4：这条路径以前直接 updateAgent、完全绕过 writeCoreBlock 的上限校验
      const limit = coreLimit('persona');
      if (text.length > limit) {
        reply.code(400);
        return { error: `超出 ${limit} 字上限（当前 ${text.length} 字），请压缩后再写` };
      }
      updateAgent(agent.id, { persona: text });
      return { ok: true, block: 'persona', text };
    }
    const r = writeCoreBlock(agent.id, block, text, { by: 'user', reason: 'UI 编辑' });
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, block, text };
  });

  /** 回滚 core 块（DESIGN §8.1 护栏 3：唯一的救命绳） */
  app.post<{ Params: { id: string; block: string } }>('/api/agents/:id/memories/core/:block/rollback', async (req, reply) => {
    const { rollbackCoreBlock } = await import('../core/memory.js');
    const r = rollbackCoreBlock(req.params.id, req.params.block as never);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, text: r.text };
  });

  app.get<{ Params: { id: string; block: string } }>('/api/agents/:id/memories/core/:block/history', async (req) => {
    const { coreBlockHistory } = await import('../core/memory.js');
    return { history: coreBlockHistory(req.params.id, req.params.block as never) };
  });

  app.delete<{ Params: { id: string } }>('/api/memories/:id', async (req) => {
    const { forgetMemory } = await import('../core/memory.js');
    return forgetMemory(req.params.id, 'UI 删除');
  });

  /** 检索（调试/记忆抽屉用）：双路召回 + RRF，能看到每条的分数来源 */
  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>('/api/agents/:id/memories/search', async (req) => {
    const { retrieve } = await import('../core/memory.js');
    const hits = retrieve('agent', req.params.id, String(req.query.q ?? ''), { limit: Number(req.query.limit ?? 8) });
    return {
      hits: hits.map((h) => ({
        id: h.memory.id,
        text: h.memory.text,
        tags: h.memory.tags,
        source: h.memory.sourceKind,
        via: h.via,
        score: Number(h.score.toFixed(4)),
        recency: Number(h.recency.toFixed(3)),
        importance: Number(h.importance.toFixed(3)),
        relevance: Number(h.relevance.toFixed(4)),
        hits: h.memory.hits,
        createdAt: h.memory.createdAt,
      })),
    };
  });

  /** 手动触发反思 */
  app.post<{ Params: { id: string } }>('/api/chats/:id/reflect', async (req) => {
    const { reflect, reflectStateOf } = await import('../core/reflect.js');
    const r = await reflect(req.params.id, { source: 'manual' });
    return { ...r, state: reflectStateOf(req.params.id) };
  });

  app.get<{ Params: { id: string } }>('/api/chats/:id/reflect-state', async (req) => {
    /**
     * ★★ v0.21.12：**必须走 `reflectStateOf()`，不能自己查库**（实测依据）：
     *   · 库里有 14 行 `daily_budget_used > 5000`（跨天没重置，只有 readState() 会归零）
     *     → 直接查库会显示「9448/5000」这种爆表数字；
     *   · 库里有 50 行「有 last_reflect_at 但 reflected_upto_seq=0」（跑过但失败/空跑）
     *     → 面板必须能显示这种「花了钱没产出」的状态。
     */
    const { reflectStateOf, reflectEnabledInfo } = await import('../core/reflect.js');
    return { ...reflectStateOf(req.params.id), enabled: reflectEnabledInfo().enabled };
  });

  /**
   * ★★ v0.21.12：反思**全局开关**（六月拍板：全局，不是按群）。
   *
   *   `PUT` 的语义是「只在关→开这一跳锚定基线」—— 所以重复调 `{enabled:true}`
   *   是**幂等**的（不会把基线又推一次、跳过还没反思的消息）。
   */
  app.get('/api/reflect-enabled', async () => {
    const { reflectEnabledInfo } = await import('../core/reflect.js');
    return reflectEnabledInfo();
  });

  app.put<{ Body: { enabled?: unknown } }>('/api/reflect-enabled', async (req) => {
    const { writeReflectEnabled } = await import('../core/reflect.js');
    const want = req.body?.enabled;
    if (typeof want !== 'boolean') {
      return { ok: false, error: 'enabled 必须是布尔' };
    }
    const r = writeReflectEnabled(want);
    const { broadcast } = await import('../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, ...r };
  });

  /** 手动触发摘要 */
  app.post<{ Params: { id: string } }>('/api/sessions/:id/summarize', async (req) => {
    const { summarizeSession } = await import('../core/summarize.js');
    return summarizeSession(req.params.id);
  });

  /**
   * ★ 2026-12-01：自动摘要全局开关。
   *   单会话三态在 `chat.rules.summary_mode`（inherit/on/off）；
   *   这个接口只管全局默认（`settings['memory.summary_auto']`，默认开）。
   */
  app.get('/api/summary/auto', async () => {
    const { readSummaryAuto } = await import('../core/summaryswitch.js');
    return { enabled: readSummaryAuto() };
  });

  app.put<{ Body: { enabled?: boolean } }>('/api/summary/auto', async (req) => {
    const { writeSummaryAuto } = await import('../core/summaryswitch.js');
    return { enabled: writeSummaryAuto(req.body?.enabled !== false) };
  });

  // ------------------------------------------------------------ 静态资源兜底（SPA）
  /**
   * ★★★ v0.21.18：**静态白名单**，不再拿 `req.url` 拼盘路径读盘。
   *
   *   漏子（2026-11-28 评审 P1-1，我实测复现过）：原来是
   *     `path.join(distWeb, url.slice(1))` + `existsSync/isFile` 就发文件，
   *   而 Node 的 HTTP parser 原样保留 `..`（`curl --path-as-is` 就能发），
   *   `path.join` 一归一化就逃出 `dist/web`：
   *     `GET /../../package.json` → 200 原文；
   *     `GET /../../data/app.db` → 200 + 74MB 整库。
   *   更要命的是 `authRequiredFor()` 只对 `/api/` 前缀要令牌（「静态壳子放行」），
   *   这条路走的正是非 `/api/` —— 局域网模式下同网段任意设备**免令牌**能读整库。
   *
   *   现在的做法：
   *     ① 首次请求把 `dist/web` 递归枚举成 `Set<相对路径>`（进程内缓存，重建产物要重启）；
   *     ② 只放行**精确命中** Set 的路径，压根不拿 url 去拼路径；
   *     ③ `..` / `\` / `\0`（decode 之后）一律 404 —— `%5c` 在 Windows 会被 `path.resolve` 当分隔符；
   *     ④ 其余非 `/api/` 的 GET 回 `index.html`（前端深链 `/chat/xxx` 刷新要靠这条）；
   *     ⑤ 命中之后再走一次 realpath 断言（防符号链接把产物指到外面），当第二道网。
   *
   *   为什么不换 `@fastify/static`：本仓没有这个依赖，为一条 20 行的白名单加一个生产依赖
   *   不划算；白名单 + 断言已经把这面收死，断言留着防以后有人加路由。
   */
  const distWeb = path.resolve(appRoot(), 'dist', 'web');
  let webFileSet: Set<string> | null = null;
  const webFiles = (): Set<string> => {
    if (webFileSet) return webFileSet;
    const out = new Set<string>();
    const walk = (dir: string, rel: string): void => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), childRel);
        else if (e.isFile()) out.add(childRel);
      }
    };
    walk(distWeb, '');
    webFileSet = out;
    return out;
  };

  app.get('/*', async (req, reply) => {
    const rawUrl = req.url.split('?')[0] ?? '/';
    if (rawUrl.startsWith('/api/')) {
      reply.code(404);
      return { error: 'not found' };
    }
    let url = rawUrl;
    try {
      url = decodeURIComponent(rawUrl);
    } catch {
      reply.code(404);
      return { error: 'not found' };
    }
    const escapeAttempt = url.includes('\0') || url.includes('\\') || url.split('/').some((s) => s === '..');
    if (!escapeAttempt) {
      const rel = url === '/' ? 'index.html' : url.slice(1);
      if (webFiles().has(rel)) {
        const abs = path.join(distWeb, rel);
        // 第二道：产物文件本身也可能被符号链接指到外面
        let realRel = rel;
        try {
          realRel = path.relative(distWeb, fs.realpathSync(abs));
        } catch {
          realRel = rel;
        }
        if (!realRel.startsWith('..') && !path.isAbsolute(realRel)) {
          reply.header('Content-Type', contentType(path.extname(abs)));
          /**
           * ★★ v0.22.4：缓存头（六月「确定重启了吗？还是原来那样」的半个原因）。
           *
           *   以前这里一个缓存头都不发 —— 浏览器会按 Last-Modified 做**启发式缓存**：
           *   `index.html` 被缓存住，就会一直引用旧 hash 的 JS/CSS，怎么重启都没用。
           *
           *   · `/assets/xxx-<hash>.js|css`：内容哈希命名，永久缓存；
           *   · 其余（尤其 index.html）：**必须回源**。
           */
          reply.header('Cache-Control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
          return fs.createReadStream(abs);
        }
      }
    } else {
      reply.code(404);
      return { error: 'not found' };
    }
    const indexFile = path.join(distWeb, 'index.html');
    if (fs.existsSync(indexFile)) {
      reply.header('Content-Type', 'text/html; charset=utf-8');
      // ★ v0.22.4：深链回退的 HTML 也不许缓存（否则旧 HTML 引旧 hash 的产物）
      reply.header('Cache-Control', 'no-store, must-revalidate');
      return fs.createReadStream(indexFile);
    }
    reply.header('Content-Type', 'text/html; charset=utf-8');
    return `<!doctype html><meta charset="utf-8"><title>PodChat</title><h1>PodChat 服务已启动</h1>
      <p>前端产物未找到（${distWeb}）。开发时请用 <code>pnpm dev</code>；或先 <code>pnpm build</code>。</p>`;
  });

  void dataDir;
  void countMessages;
  void activeSession;
  void touchChat;
  void appendMessage;
  void capabilitiesFor;
  void pack;
  void reconcileStale;
}

function contentType(ext: string): string {
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}


/**
 * ★★ v0.21.12：**这个本地副本必须委托给 `core/dto.ts` 的那一份**。
 *
 *   它以前是 routes.ts 里自己写的一份完整映射 —— 于是给 DTO 加 `pinned` / `muted`
 *   只加在 `core/dto.ts`，REST 这条路（`/api/chats`、`/api/bootstrap`）拿到的还是没有那两个字段。
 *   我第一次冒烟就撞上了：`PUT /flags` 返回 `pinned:true`，但 `/api/chats` 里读不到。
 *
 *   ★ 这就是下面那条注释说过的老毛病（`toMessageDto` 两处各写一份，加字段只加一处）。
 *     现在这里**只做转出**，字段定义只有一处。
 */
function toChatDto(c: Chat) {
  return dtoToChatDto(c);
}

/**
 * ★ v0.10.1：**删掉了本文件里的重复 `toMessageDto`**，统一用 `core/dto.ts` 的。
 *
 *   为什么：两处各写一份 DTO 映射，加个字段就会只加一处 —— 这次给 v7 加 `pick`
 *   就差点只改了 dto.ts、于是 REST 有而 WS 没有（前端一半能看见「为什么是它回」，
 *   另一半看不见）。设计文档 §12.2 早就写着「REST 与 WS 必须发同一种结构」。
 */

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
