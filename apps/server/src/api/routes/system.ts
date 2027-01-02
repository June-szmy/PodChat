//
// Created by Zhili
// Executive Produced by June
//
// 系统面：健康 / 引导 / 锁与口令 / 偏好 / 规则 / 上限 / 统计 / 备份 / mock
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { mockDisabled, localOnlyReason, toChatDto } from './shared.js';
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
  getRulesEpoch,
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
} from '../../core/repo.js';
import { continueMessage, previewRound, retryMessage, sendUserMessage, USER_ID, activeQueue } from '../../core/orchestrator.js';
import { keyring, encryptSecret, decryptSecret, maskSecret, pack } from '../../crypto/envelope.js';
import { formatGeminiSecretMask } from '../../providers/google-auth.js';
import { lockState, lock, changePassphrase, unlockWithPassphrase, vaultReady } from '../../crypto/vault.js';
// ★ v1.9.1：口令口失败限流（/api/unlock 与 /api/passphrase 共用一份计数）
import { checkAuthLimit, noteAuthFailure, noteAuthSuccess } from '../../core/authlimit.js';
import { migrationStatus, mainDbPath } from '../../db/meta.js';
import { toAgentDto, toChatDto as dtoToChatDto, toMessageDto, toMessageDtoForWire } from '../../core/dto.js';
import { BIO_MAX_BYTES, NAME_MAX_BYTES, readUserProfile, writeUserProfile } from '../../core/user.js';
import { readPrefs, writePrefs, type Prefs } from '../../core/prefs.js';
import { readCoreLimitsRecord } from '../../core/core-limits.js';
import { readVideoConfig } from '../../core/video.js';
import { readVisionConfig } from '../../core/vision.js';
import { readFx as readCostFx } from '../../core/cost.js';
import { backupDb } from '../../core/backup.js';
import {
  getProxyPublicView,
  ProxyConfigError,
  saveGlobalProxyConfig,
} from '../../core/proxy-config.js';
import type { Agent, Chat, ChatRules, Message } from '../../core/types.js';

export function registerSystemRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/health', async (req) => ({
    ok: true,
    version: deps.version,
    startedAt: deps.startedAt,
    uptimeMs: Date.now() - deps.startedAt,
    /**
     * ★★ v1.9.3（C10）：**报身份** —— 端口上应答的到底是哪一个进程。
     *
     *   同端口双实例能并存（A 绑 `0.0.0.0`、B 绑 `127.0.0.1` 都能 bind），
     *   而请求只会打到先绑的那个；`.runtime.json` 却可能被后起的那个覆盖。
     *   启动器（`scripts/portable/launcher.mjs`）靠 `pid` / `instanceId` 与文件比对，
     *   才分得清「我记录的那个实例在跑」还是「端口上回答的是另一个实例」。
     */
    pid: process.pid,
    port: deps.port,
    instanceId: deps.instanceId,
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


  app.post('/api/shutdown', async (req, reply) => {
    // ① 本机回环 IP + 禁反代头
    const localErr = localOnlyReason(req);
    if (localErr) {
      reply.code(403);
      return { error: 'LOCAL_ONLY', message: localErr };
    }

    // ② Host 严格回环 + 拒绝任何携带 Origin 头的请求
    const rawHost = String(req.headers.host ?? '').trim().toLowerCase();
    let hostNoPort = rawHost;
    if (rawHost.startsWith('[')) {
      const end = rawHost.indexOf(']');
      hostNoPort = end >= 0 ? rawHost.slice(0, end + 1) : rawHost;
    } else if (rawHost.includes(':') && rawHost.indexOf(':') === rawHost.lastIndexOf(':')) {
      hostNoPort = rawHost.slice(0, rawHost.indexOf(':'));
    }
    const allowedLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    if (!allowedLoopbackHosts.has(hostNoPort)) {
      reply.code(403);
      return { error: 'LOCAL_ONLY', message: '仅限本机回环 Host' };
    }
    if (req.headers.origin !== undefined) {
      reply.code(403);
      return { error: 'FORBIDDEN_ORIGIN', message: '禁止浏览器跨站或带 Origin 调用关机接口' };
    }

    // ③ 32B 随机关机令牌常时比对
    const rawTok = req.headers['x-podchat-shutdown-token'];
    const got = typeof rawTok === 'string' ? rawTok : '';
    const expected = deps.shutdownToken ?? '';
    const gotBuf = Buffer.from(got, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (!got || !expected || gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) {
      reply.code(403);
      return { error: 'INVALID_SHUTDOWN_TOKEN', message: '关机令牌无效' };
    }

    reply.code(202);
    setImmediate(() => {
      deps.requestShutdown?.('api_shutdown');
    });
    return { ok: true, shuttingDown: true };
  });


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
      const masked = formatGeminiSecretMask(p.kind, p.extra_json, Boolean(p.api_key_enc && p.key_dek_enc), {
        maskApiKey: () => {
          if (!p.api_key_enc || !p.key_dek_enc || keyring.locked) return null;
          try {
            return maskSecret(decryptSecret(keyring.peek(), p.api_key_enc, p.key_dek_enc, `provider:${p.id}:api_key`));
          } catch {
            return '****';
          }
        },
      });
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
      /** ★ v1.22.7：持久化单调规则纪元（与单群 rulesRev 组成全序版本） */
      rulesEpoch: getRulesEpoch(),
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
      chatLayout: (await import('../../core/layout.js')).readChatLayout(),
      /** ★ v1.20.2：L3 核心块与 Agent 人设字数上限全局配置与版本号 */
      ...(() => {
        const rec = readCoreLimitsRecord();
        return {
          coreLimits: { persona: rec.persona, relation: rec.relation, rules: rec.rules },
          coreLimitsVersion: rec.version,
        };
      })(),
      /** ★ v1.22.3：前端视频上传与离线抽帧配置（只读派生，不暴露敏感字段） */
      videoExtract: (() => {
        const vc = readVideoConfig();
        return {
          maxUploadBytes: vc.maxUploadBytes,
          keyframeCount: vc.keyframeCount,
          keyframeMaxBytes: vc.keyframeMaxBytes,
        };
      })(),
      /** ★ v1.22.9：前端动态 GIF 分片雪碧图抽帧配置（只读派生，不暴露敏感字段） */
      gifExtract: {
        maxFrames: readVisionConfig().gifMaxFrames,
      },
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
    const { readChatLayout, DEFAULT_CHAT_LAYOUT } = await import('../../core/layout.js');
    return { layout: readChatLayout(), default: DEFAULT_CHAT_LAYOUT };
  });


  app.put<{ Body: { layout?: string } }>('/api/chat-layout', async (req) => {
    const { writeChatLayout } = await import('../../core/layout.js');
    const layout = writeChatLayout(req.body?.layout);
    const { broadcast } = await import('../../api/ws.js');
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
    const { DEFAULT_TURN_TIMEOUT_MS, MAX_TURN_TIMEOUT_MS, readTurnTimeoutMs, sendBackgroundTemperature } = await import('../../core/limits.js');
    const { BUDGET_DEFAULTS, BUDGET_FRUGAL, BUDGET_RANGES, TOOL_ROUND_CEILING, readToolBudget, truncationBonus } = await import('../../core/budgets.js');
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
      '../../core/limits.js'
    );
    const { BUDGET_DEFAULTS, BUDGET_FRUGAL, readToolBudget, writeToolBudget } = await import('../../core/budgets.js');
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

  // ------------------------------------------------------------ L3 核心块与人设字数上限（v1.20.2）
  app.get('/api/memory/core-limits', async () => {
    const {
      CORE_LIMIT_DEFAULTS,
      CORE_LIMIT_TOTAL_MAX,
      CORE_LIMIT_SINGLE_MAX,
      CORE_LIMIT_PERSONA_MIN,
      readCoreLimitsRecord: readRec,
    } = await import('../../core/core-limits.js');
    const rec = readRec();
    return {
      limits: { persona: rec.persona, relation: rec.relation, rules: rec.rules },
      version: rec.version,
      defaults: CORE_LIMIT_DEFAULTS,
      totalMax: CORE_LIMIT_TOTAL_MAX,
      singleMax: CORE_LIMIT_SINGLE_MAX,
      personaMin: CORE_LIMIT_PERSONA_MIN,
    };
  });

  app.put<{
    Body: { persona?: number; relation?: number; rules?: number; reset?: boolean; expectedVersion?: number };
  }>('/api/memory/core-limits', async (req, reply) => {
    const { updateCoreLimits } = await import('../../core/core-limits.js');
    const b = (req.body ?? {}) as {
      persona?: number;
      relation?: number;
      rules?: number;
      reset?: boolean;
      expectedVersion?: number;
    };
    const opts = b.expectedVersion !== undefined ? { expectedVersion: b.expectedVersion } : undefined;
    const patch =
      b.reset === true
        ? { reset: true as const }
        : {
            ...(b.persona !== undefined ? { persona: b.persona } : {}),
            ...(b.relation !== undefined ? { relation: b.relation } : {}),
            ...(b.rules !== undefined ? { rules: b.rules } : {}),
          };
    const r = updateCoreLimits(patch, opts);
    if (!r.ok) {
      reply.code(r.status);
      if (r.status === 409) {
        return { error: r.error, code: r.code, currentVersion: r.currentVersion, limits: r.limits };
      }
      return { error: r.error };
    }
    return { ok: true, limits: r.limits, version: r.version };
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
    const { AUTOLOCK_OPTIONS, DEFAULT_AUTOLOCK_MINUTES, readAutolockMinutes } = await import('../../core/autolock.js');
    return { minutes: readAutolockMinutes(), options: [...AUTOLOCK_OPTIONS], defaultMinutes: DEFAULT_AUTOLOCK_MINUTES };
  });


  app.put<{ Body: { minutes?: number | null } }>('/api/autolock', async (req, reply) => {
    const { AUTOLOCK_OPTIONS, readAutolockMinutes, writeAutolockMinutes } = await import('../../core/autolock.js');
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

  // ------------------------------------------------------------ 出站代理（R3b，全局）
  app.get('/api/proxy-config', async () => getProxyPublicView());

  app.put<{ Body: Record<string, unknown> }>('/api/proxy-config', async (req, reply) => {
    try {
      const global = saveGlobalProxyConfig(req.body);
      return { ok: true, global };
    } catch (e) {
      if (e instanceof ProxyConfigError) {
        reply.code(e.status);
        return { error: e.code, message: e.message };
      }
      throw e;
    }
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


  // ------------------------------------------------------------ 未读 / 置顶 / 免打扰（P1 补）
  app.get('/api/unread', async () => ({ chats: unreadByChat(USER_ID) }));


  /** 一次性取会话与未读（前端 boot 用），免得每次都是两个请求 */
  app.get('/api/chat-flags', async () => {
    const rows = listChats(false).map((c) => ({ id: c.id, flags: chatFlags(c) }));
    return { chats: rows };
  });


  app.post('/api/backup', async () => {
    const file = backupDb();
    return { ok: true, file };
  });


  // ------------------------------------------------------------ stats
  app.get('/api/stats', async () => {
    const { getDb } = await import('../../db/index.js');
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
    const { costSummary } = await import('../../core/cost.js');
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


  app.post<{ Body: { text?: string; pass?: boolean; delayMs?: number; chunkDelayMs?: number; reasoning?: string; toolCall?: { name: string; args: Record<string, unknown> } } }>(
    '/api/__mock__/script',
    async (req, reply) => {
      if (mockDisabled(reply)) return;
      const { enqueueMockScript } = await import('../../providers/mock.js');
      enqueueMockScript(req.body ?? {});
      return { ok: true, queued: 1 };
    },
  );


  app.post('/api/__mock__/clear', async (_req, reply) => {
    if (mockDisabled(reply)) return;
    const { clearMockScripts } = await import('../../providers/mock.js');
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
    const { mockCalls } = await import('../../providers/mock.js');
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
}
