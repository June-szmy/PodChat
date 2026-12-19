//
// Created by Zhili
// Executive Produced by June
//
// 成员面：agent 档案、模型档、头像预设、用户资料
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';
import { rawBodyToBuffer, localOnlyReason } from './shared.js';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDirs, appRoot } from '../../config.js';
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
import { toAgentDto, toChatDto as dtoToChatDto, toMessageDto, toMessageDtoForWire } from '../../core/dto.js';
import { BIO_MAX_BYTES, NAME_MAX_BYTES, readUserProfile, writeUserProfile } from '../../core/user.js';
import { checkAltModel, dropAltModel, readAltModels, readUtilityModel, setAltModel, setUtilityModel, listKnownModels } from '../../core/modeltier.js';
import { clearUtilityCircuits } from '../../core/utility.js';

export function registerAgentsRoutes(app: FastifyInstance, deps: ServerDeps): void {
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
    const { sniffImageMime, writeBlob, MAX_IMAGE_BYTES } = await import('../../media/upload.js');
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
      const { coreLimit } = await import('../../core/memory.js');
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
          const { assignPublishName } = await import('../../core/publish.js');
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
      const { coreLimit } = await import('../../core/memory.js');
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


  app.put<{ Body: { alt_models?: Record<string, { provider_id?: string; model_id?: string; reasoning?: string; custom?: boolean } | null>; utility_model?: { provider_id?: string; model_id?: string } | null } }>(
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
        entry: { provider_id: string; model_id: string; reasoning?: string; custom?: boolean } | null;
      }[] = [];
      if (b.alt_models && typeof b.alt_models === 'object') {
        for (const [agentId, raw] of Object.entries(b.alt_models)) {
          const agent = getAgent(agentId);
          if (!agent) {
            reply.code(400);
            return { error: `agent 不存在：${agentId}` };
          }
          const rs = raw?.reasoning ? String(raw.reasoning).trim().slice(0, 40) : '';
          const custom = raw?.custom === true;
          const entry = raw
            ? {
                provider_id: String(raw.provider_id ?? '').trim(),
                model_id: String(raw.model_id ?? '').trim(),
                ...(rs ? { reasoning: rs } : {}),
                ...(custom ? { custom: true } : {}),
              }
            : null;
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


  // ------------------------------------------------------------ 预设头像（免费素材，走静态资源）
  app.get('/api/avatar-presets', async () => {
    const { PRESET_AVATARS } = await import('../../media/presets.js');
    return { presets: PRESET_AVATARS };
  });

  // ------------------------------------------------------------ 上传（拖拽发图 / 粘贴图片 / 自定义头像）
  /**
   * 原始 body 上传（`Content-Type: image/png` + 文件本体）。
   * ★ 不用 multipart：前端一个 fetch 就够，也不用引解析依赖（DESIGN §2.5 零依赖优先）。
   * 返回的 `blob` 就是内容寻址的 hash，消息附件里存它，读用 GET /api/blobs/:hash。
   */

  app.post<{ Params: { id: string }; Querystring: { thumb?: string }; Body: unknown }>('/api/agents/:id/avatar', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { sniffImageMime, writeBlob, MAX_IMAGE_BYTES } = await import('../../media/upload.js');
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
    const { broadcast } = await import('../../api/ws.js');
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
      const { insertMemory, dedupe, replaceMemory, supersedeMemory, bumpMemory } = await import('../../core/memory.js');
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
        // ★★ v1.9.3（C8）：补录时带的 tags / importance 并进旧条（以前只改正文）
        replaceMemory(verdict.existing.id, text, `扩展：${verdict.reason}`, {
          addTags: tags0,
          importance: typeof req.body?.importance === 'number' ? req.body.importance : undefined,
        });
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
    const { listMemories, countForgotten } = await import('../../core/memory.js');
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
    const { getDb } = await import('../../db/index.js');
    const { forgetMemory } = await import('../../core/memory.js');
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
    const { readCoreBlocks } = await import('../../core/memory.js');
    return { blocks: readCoreBlocks(agent) };
  });


  /** 用户改 core 块（by:'user' —— persona 也能改，因为人设是你的） */
  app.put<{ Params: { id: string; block: string }; Body: { text: string } }>('/api/agents/:id/memories/core/:block', async (req, reply) => {
    const agent = getAgent(req.params.id);
    if (!agent) {
      reply.code(404);
      return { error: 'agent 不存在' };
    }
    const { writeCoreBlock, coreLimit } = await import('../../core/memory.js');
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
    const { rollbackCoreBlock } = await import('../../core/memory.js');
    const r = rollbackCoreBlock(req.params.id, req.params.block as never);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, text: r.text };
  });


  app.get<{ Params: { id: string; block: string } }>('/api/agents/:id/memories/core/:block/history', async (req) => {
    const { coreBlockHistory } = await import('../../core/memory.js');
    return { history: coreBlockHistory(req.params.id, req.params.block as never) };
  });


  /** 检索（调试/记忆抽屉用）：双路召回 + RRF，能看到每条的分数来源 */
  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>('/api/agents/:id/memories/search', async (req) => {
    const { retrieve } = await import('../../core/memory.js');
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
}
