//
// Created by Zhili
// Executive Produced by June
//
// 识图面：识图请求与缓存
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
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
} from '../../core/repo.js';

export function registerVisionRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // ------------------------------------------------------------ 识图（DESIGN §22，v0.7）

  /** 读识图配置 + 缓存概况（设置页那块用它渲染） */
  app.get('/api/vision', async () => {
    const {
      readVisionConfig,
      cacheStats,
      visionReady,
      DEFAULT_VISION_PROMPT,
      MAX_INLINE_IMAGE_BYTES,
      MAX_INLINE_TOTAL_BYTES,
      MAX_DEGRADED_DESCRIBE_PER_TURN,
      INLINE_PER_TURN_MIN,
      INLINE_PER_TURN_MAX,
      VISION_WINDOW_TURNS_ALLOWED,
      VISION_MAX_PER_TURN_MIN,
      VISION_MAX_PER_TURN_MAX,
      VISION_MAX_TOKENS_MIN,
      VISION_MAX_TOKENS_MAX,
      VISION_TIMEOUT_MS_MIN,
      VISION_TIMEOUT_MS_MAX,
      VISION_GIF_MAX_FRAMES_ALLOWED,
    } = await import('../../core/vision.js');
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
        maxPerTurnMin: VISION_MAX_PER_TURN_MIN,
        maxPerTurnMax: VISION_MAX_PER_TURN_MAX,
        windowTurnsAllowed: VISION_WINDOW_TURNS_ALLOWED,
        maxTokensMin: VISION_MAX_TOKENS_MIN,
        maxTokensMax: VISION_MAX_TOKENS_MAX,
        timeoutMsMin: VISION_TIMEOUT_MS_MIN,
        timeoutMsMax: VISION_TIMEOUT_MS_MAX,
        gifMaxFramesAllowed: VISION_GIF_MAX_FRAMES_ALLOWED,
      },
      modes: ['off', 'vlm', 'self', 'both'],
    };
  });


  /** 改识图配置（局部更新：只传要改的键） */
  app.put<{ Body: Record<string, unknown> }>('/api/vision', async (req, reply) => {
    const { writeVisionConfig, visionReady, cacheStats, VISION_GIF_MAX_FRAMES_ALLOWED } = await import('../../core/vision.js');
    const { isVisionMode } = await import('../../core/visionmode.js');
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
    if (b.gifMaxFrames !== undefined) {
      const n = typeof b.gifMaxFrames === 'number' ? b.gifMaxFrames : Number(b.gifMaxFrames);
      if (
        typeof b.gifMaxFrames === 'boolean' ||
        b.gifMaxFrames === null ||
        b.gifMaxFrames === '' ||
        !Number.isInteger(n) ||
        !(VISION_GIF_MAX_FRAMES_ALLOWED as readonly number[]).includes(n)
      ) {
        reply.code(400);
        return { error: `gifMaxFrames 只能是 ${VISION_GIF_MAX_FRAMES_ALLOWED.join(' / ')}，收到 ${String(b.gifMaxFrames)}` };
      }
      patch.gifMaxFrames = n;
    }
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
    const { readVisionConfig, visionReady } = await import('../../core/vision.js');
    const { resolveVisionMode, isVisionMode } = await import('../../core/visionmode.js');
    const { adapterSupportsImage } = await import('../../providers/index.js');
    const { getModelMeta } = await import('../../core/modeltier.js');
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
    const { cacheClear, cacheStats } = await import('../../core/vision.js');
    return { ok: true, cleared: cacheClear(), cache: cacheStats() };
  });


  /** 缓存列表（设置页显示「看过哪些图」，能按命中排序） */
  app.get<{ Querystring: { limit?: string } }>('/api/vision/cache', async (req) => {
    const { getDb } = await import('../../db/index.js');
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

  // ------------------------------------------------------------ 生图配置（v1.20.0 批 1）

  app.get('/api/image-gen', async () => {
    const {
      readImageGenConfig,
      imageGenStatus,
      todayImageGenCount,
      IMAGE_GEN_LIMITS,
      IMAGE_GEN_PROTOCOLS,
      IMAGE_GEN_SIZES,
      IMAGE_GEN_ASPECT_RATIOS,
      IMAGE_GEN_QUALITIES,
    } = await import('../../core/imagegen.js');
    const cfg = readImageGenConfig();
    const st = imageGenStatus(cfg);
    return {
      config: cfg,
      configured: st.configured,
      vaultLocked: st.vaultLocked,
      ready: st.ready,
      hasUnpriced: st.hasUnpriced,
      candidateStatuses: st.candidateStatuses,
      todayCount: todayImageGenCount(),
      limits: IMAGE_GEN_LIMITS,
      protocols: IMAGE_GEN_PROTOCOLS,
      sizes: IMAGE_GEN_SIZES,
      aspectRatios: IMAGE_GEN_ASPECT_RATIOS,
      qualities: IMAGE_GEN_QUALITIES,
    };
  });

  app.put<{ Body: Record<string, unknown> }>('/api/image-gen', async (req, reply) => {
    const { saveImageGenConfig, imageGenStatus, todayImageGenCount } = await import('../../core/imagegen.js');
    const r = saveImageGenConfig(req.body ?? {});
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    const st = imageGenStatus(r.config);
    return {
      ok: true,
      config: r.config,
      configured: st.configured,
      vaultLocked: st.vaultLocked,
      ready: st.ready,
      hasUnpriced: st.hasUnpriced,
      candidateStatuses: st.candidateStatuses,
      todayCount: todayImageGenCount(),
    };
  });

  app.post<{ Body: Record<string, unknown> }>('/api/image-gen/test', async (req, reply) => {
    const { runImageGenTest } = await import('../../core/imagegen.js');
    const r = await runImageGenTest(req.body ?? {});
    if (r.httpStatus !== 200) reply.code(r.httpStatus);
    return r.body;
  });

  // ------------------------------------------------------------ 视频理解（v1.21.0 批 2A-1）

  app.get('/api/video', async () => {
    const { getVideoStatus } = await import('../../core/video.js');
    return getVideoStatus();
  });

  app.put<{ Body: Record<string, unknown> }>('/api/video', async (req, reply) => {
    const { saveVideoConfig, getVideoStatus } = await import('../../core/video.js');
    const r = saveVideoConfig(req.body ?? {});
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, ...getVideoStatus() };
  });

  app.get<{ Querystring: { mode?: string; nativeInSelf?: string } }>('/api/video/precheck', async (req) => {
    const { readVideoConfig, videoVlmStatus } = await import('../../core/video.js');
    const { resolveVideoMode, isVideoMode } = await import('../../core/videomode.js');
    const { adapterSupportsImage, adapterSupportsVideo } = await import('../../providers/index.js');
    const { getModelMeta } = await import('../../core/modeltier.js');
    const cfg = readVideoConfig();
    const mode = isVideoMode(req.query.mode) ? req.query.mode : cfg.mode;
    const nativeInSelf = req.query.nativeInSelf === 'false' || req.query.nativeInSelf === '0' ? false : true;
    const st = videoVlmStatus(cfg);
    const vlmReady = st.ready;
    const agents = listAgents().map((a) => {
      const prov = a.provider_id ? getProvider(a.provider_id) : null;
      const meta = a.provider_id ? getModelMeta(a.provider_id, a.model_id ?? '') : null;
      const supportsVideo = meta?.supports_video === 1;
      const supportsVision = meta?.supports_vision === 1;
      const adapterVideoParts = prov ? adapterSupportsVideo(prov.kind, a.model_id) : false;
      const adapterImageParts = prov ? adapterSupportsImage(prov.kind, a.model_id) : false;
      const d = resolveVideoMode({
        mode,
        supportsVideo,
        adapterVideoParts,
        supportsVision,
        adapterImageParts,
        vlmReady,
        nativeInSelf,
      });
      return {
        id: a.id,
        name: a.name,
        provider_id: a.provider_id,
        model_id: a.model_id,
        modelSupportsVideo: supportsVideo,
        adapterSupportsVideo: adapterVideoParts,
        modelSupportsVision: supportsVision,
        adapterSupportsImage: adapterImageParts,
        effective: d.effective,
        delivery: d.delivery,
        fallback: d.fallback,
        willFallback: d.fallback !== null,
      };
    });
    return { mode, nativeInSelf, vlmReady, vaultLocked: st.vaultLocked, agents };
  });

  app.post('/api/video/cache/clear', async () => {
    const { clearVideoCache, videoCacheStats } = await import('../../core/video.js');
    return { ok: true, cleared: clearVideoCache(), cache: videoCacheStats() };
  });

  app.post<{ Querystring: { all?: string } }>('/api/video/files/prune', async (req) => {
    const { pruneExpiredProviderFiles } = await import('../../providers/gemini-files.js');
    const rawAll = String(req.query?.all ?? '').trim().toLowerCase();
    const all = rawAll === '1' || rawAll === 'true';
    const r = await pruneExpiredProviderFiles({ all });
    return {
      ok: true,
      pruned: r.pruned,
      remoteDeleted: r.remoteDeleted,
      remoteFailed: r.remoteFailed,
      providerFiles: r.providerFiles,
    };
  });
}
