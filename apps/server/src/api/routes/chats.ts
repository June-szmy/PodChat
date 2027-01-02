//
// Created by Zhili
// Executive Produced by June
//
// 会话面：群与会话、消息、排序、搜索
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import { notifyExtChatClosed } from '../../core/ext-events.js';
import { emitUnread } from '../../core/unread-events.js';
import type { ServerDeps } from './shared.js';
import { rawBodyToBuffer, toChatDto } from './shared.js';
import {
  addMember,
  activeSession,
  advanceCursor,
  archiveSession,
  appendMessage,
  chatRules,
  chatFlags,
  countMessages,
  deleteAgent,
  deleteArchivedSession,
  deleteChat,
  deleteProvider,
  ExternalMemberLimitError,
  getAgent,
  getAgentByHandle,
  getChat,
  getMessage,
  getProvider,
  getSession,
  humanReadCapSeq,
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
import {
  abortChatActivity,
  continueMessage,
  engageChatBrake,
  noteSystem,
  previewRound,
  retryMessage,
  sendUserMessage,
  USER_ID,
  activeQueue,
} from '../../core/orchestrator.js';
import {
  bumpBrakeEpoch,
  isChatDeleting,
  isSessionDeleting,
  markChatDeleting,
  markSessionDeleting,
  unmarkChatDeleting,
  unmarkSessionDeleting,
} from '../../core/brake-control.js';
import { abortTurn } from '../../core/turn.js';
import { abortVideoTasksForSession } from '../../core/video.js';
import { toAgentDto, toChatDto as dtoToChatDto, toMessageDto, toMessageDtoForWire } from '../../core/dto.js';
import { canRecall } from '../../core/recall.js';
import { safeModeActive, safeModeRemaining, setSafeMode } from '../../core/safe.js';
import { bumpStickersVersion, dropWindow as dropStickerWindow } from '../../core/stickerwindow.js';
import { sanitizeGifKeyframes } from '../../core/vision.js';
import { resolveBlob } from '../../media/blobs.js';
import { hasRecentGifKeyframe } from '../../media/upload.js';

export function registerChatsRoutes(app: FastifyInstance, deps: ServerDeps): void {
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
      const { DEFAULT_RULES } = await import('../../core/types.js');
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
      const { findDmWithAgent, updateChat } = await import('../../core/repo.js');
      const existing = findDmWithAgent(memberIds[0]!);
      if (existing) {
        const revived = existing.archived ? updateChat(existing.id, { archived: 0 }) ?? existing : existing;
        const { broadcast } = await import('../../api/ws.js');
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
    if (isChatDeleting(req.params.id)) {
      reply.code(409);
      return { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' };
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const existing = getChat(req.params.id);
    if (!existing) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    let normalizedArchived: 0 | 1 | undefined;
    if (b.archived === undefined) {
      normalizedArchived = undefined;
    } else if (b.archived === 1 || b.archived === true) {
      normalizedArchived = 1;
    } else if (b.archived === 0 || b.archived === false) {
      normalizedArchived = 0;
    } else {
      reply.code(400);
      return { error: 'INVALID_ARCHIVED', message: 'archived 必须为 0/1 或布尔值' };
    }
    const prevActive = safeModeActive(chatRules(existing));
    const incomingRules = b.rules as Record<string, unknown> | undefined;
    const nextWillEngage =
      !prevActive &&
      incomingRules !== undefined &&
      safeModeActive({ ...chatRules(existing), ...(incomingRules as Partial<ReturnType<typeof chatRules>>) });

    let updated;
    if (nextWillEngage) {
      // ★ v1.11.0（R3a C13）：任何将 safe_mode 从非激活改为激活的路径均走唯一同步写口 engageChatBrake
      const res = engageChatBrake(req.params.id, {
        rulesPatch: incomingRules as never,
        otherUpdates: {
          title: b.title !== undefined ? (b.title as string | null) : undefined,
          archived: normalizedArchived,
          avatar_blob: b.avatar_blob !== undefined ? (b.avatar_blob as string | null) : undefined,
          avatar_thumb_blob: b.avatar_thumb_blob !== undefined ? (b.avatar_thumb_blob as string | null) : undefined,
        },
      });
      updated = res.chat;
    } else {
      let rulesToUpdate: Record<string, unknown> | undefined;
      if (incomingRules && typeof incomingRules === 'object') {
        rulesToUpdate = { ...incomingRules };
        delete rulesToUpdate.safe_mode;
        delete rulesToUpdate.safe_mode_until;
        delete rulesToUpdate.safe_mode_reason;
        delete rulesToUpdate.safe_mode_at;
      }
      updated = updateChat(req.params.id, {
        title: b.title !== undefined ? (b.title as string | null) : undefined,
        rules: rulesToUpdate as never,
        archived: normalizedArchived,
        // ★ v0.11：群聊/DM 能换头像了
        avatar_blob: b.avatar_blob !== undefined ? (b.avatar_blob as string | null) : undefined,
        avatar_thumb_blob: b.avatar_thumb_blob !== undefined ? (b.avatar_thumb_blob as string | null) : undefined,
      });
    }
    if (!updated) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    if (!nextWillEngage && existing.archived === 0 && normalizedArchived === 1) {
      bumpBrakeEpoch(req.params.id);
      abortChatActivity(req.params.id);
    }
    if (existing.archived === 0 && normalizedArchived === 1) {
      notifyExtChatClosed(updated.id, 'archived');
    }
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'chats_changed' });
    if (nextWillEngage) {
      broadcast({ t: 'safe_mode', chatId: updated.id, on: true });
    }
    return toChatDto(updated);
  });


  /** 群聊 / DM 自定义头像上传：和 agent 头像同一套（原始 body + `?thumb=` 缩略图 hash） */
  app.post<{ Params: { id: string }; Querystring: { thumb?: string }; Body: unknown }>('/api/chats/:id/avatar', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const { sniffImageMime, writeBlob, MAX_AVATAR_BYTES } = await import('../../media/upload.js');
    const raw = req.body as Buffer | string | undefined;
    const buf = rawBodyToBuffer(raw);
    if (!buf.length) {
      reply.code(400);
      return { error: '空内容' };
    }
    if (buf.length > MAX_AVATAR_BYTES) {
      reply.code(413);
      return { error: `头像太大：${buf.length} 字节，上限 ${MAX_AVATAR_BYTES}` };
    }
    const sniffed = sniffImageMime(buf);
    if (!sniffed) {
      reply.code(415);
      return { error: '只接受 png / jpeg / webp / gif 原始字节' };
    }
    const hash = writeBlob(buf, sniffed.ext, 'avatars');
    const thumb = req.query.thumb ? String(req.query.thumb).replace(/[^a-f0-9]/g, '') : null;
    const c = updateChat(chat.id, { avatar_blob: hash, avatar_thumb_blob: thumb || hash });
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'chats_changed' });
    return { ok: true, avatar_blob: c?.avatar_blob, avatar_thumb_blob: c?.avatar_thumb_blob };
  });


  app.delete<{ Params: { id: string }; Querystring: { archivedOnly?: string } }>('/api/chats/:id', async (req, reply) => {
    const id = req.params.id;
    if (isChatDeleting(id)) {
      reply.code(409);
      return { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' };
    }
    const chat = getChat(id);
    if (!chat) {
      reply.code(404);
      return { error: 'NOT_FOUND', message: '会话不存在' };
    }
    const archivedOnly = req.query?.archivedOnly === '1' || req.query?.archivedOnly === 'true';
    if (archivedOnly && chat.archived !== 1) {
      reply.code(409);
      return { error: 'CHAT_NOT_ARCHIVED', message: '只能删除已归档的会话' };
    }
    markChatDeleting(id);
    try {
      bumpBrakeEpoch(id);
      abortChatActivity(id);
      const deleted = deleteChat(id);
      // ★ v0.13.2：群没了，它那份表情窗口快照也一起清掉（免得设置里攒一堆孤儿键）
      dropStickerWindow(id);
      notifyExtChatClosed(id, 'deleted');
      const { broadcast } = await import('../../api/ws.js');
      broadcast({ t: 'chats_changed', chatId: id });
      return { ok: true, id, deleted };
    } finally {
      unmarkChatDeleting(id);
    }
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
      let updated;
      let aborted = { turns: 0, gates: 0, queued: 0 };
      if (on) {
        // ★ v1.11.0（R3a C13）：唯一同步写口（同步落库 → epoch++ → 扫表取消在途活动）
        const engaged = engageChatBrake(chat.id, { minutes: req.body?.minutes, reason: req.body?.reason });
        updated = engaged.chat;
        aborted = engaged.aborted;
      } else {
        const patch = setSafeMode(false, { minutes: req.body?.minutes, reason: req.body?.reason });
        updated = updateChat(chat.id, { rules: patch });
      }
      if (!updated) {
        reply.code(500);
        return { error: '写入失败' };
      }
      const rules = chatRules(updated);
      if (on && aborted.turns + aborted.gates > 0) {
        const sess = activeSession(chat.id);
        void noteSystem(
          chat.id,
          sess.id,
          `safe-${Date.now()}`,
          `🛑 刹车已启用，已向 ${aborted.turns} 条进行中的回复与 ${aborted.gates} 个决策发送中止信号。`,
        );
      }
      const { broadcast } = await import('../../api/ws.js');
      broadcast({ t: 'chats_changed' });
      // 按下去要立刻告诉所有人「停了」—— 前端靠这条把红按钮点亮，不用等轮询
      broadcast({ t: 'safe_mode', chatId: chat.id, on: safeModeActive(rules) });
      return {
        ok: true,
        safe_mode: safeModeActive(rules),
        until: rules.safe_mode_until ?? null,
        remainingMs: safeModeRemaining(rules),
        rules,
        aborted,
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
    const { broadcast } = await import('../../api/ws.js');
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
    const { broadcast } = await import('../../api/ws.js');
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
      // ★ v1.22.5：GET /messages 100% 纯只读（不再隐式推游标，兼容忽略 read query 参数）；
      //   同 tick 拍摄只读 readSnapshotSeq，供前端空活跃段显式传 { seq } 标已读。
      const readSnapshotSeq = humanReadCapSeq(req.params.id);
      /**
       * ★★ v1.3.0：列表档走 `compact` —— 剥掉 `toolResult` 全文、`why`、`raw_tail`。
       *   实测这条接口 82% 的体积是这三样，而前端折叠卡只读 `body.text`。
       *   ★ 必须是箭头函数：`msgs.map(toMessageDto)` 会把 **index** 当成第二个参数传进去，
       *     而第二个参数现在是 `DtoOptions`（类型检查抓到的）。
       */
      return { messages: msgs.map((m) => toMessageDto(m, { compact: true })), hasMore: msgs.length === limit, readSnapshotSeq };
    },
  );


  app.post<{
    Params: { id: string };
    Body: { text: string; replyTo?: string; attachments?: unknown[]; tempPolicy?: { noPool?: boolean }; stickerId?: string; sessionId?: string };
  }>(
    '/api/chats/:id/messages',
    async (req, reply) => {
      if (isChatDeleting(req.params.id)) {
        reply.code(409);
        return { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' };
      }
      const b = req.body ?? ({} as never);
      const text = String(b.text ?? '').trim();
      const rawAttachments = Array.isArray(b.attachments) ? b.attachments : undefined;
      // ★ v1.22.9：会话维度 GIF 拼图页登记绑定校验（防跨会话私图泄露与已登记页跨会话重放）
      const attachments = rawAttachments?.map((raw) => {
        if (!raw || typeof raw !== 'object') return raw;
        const att = raw as Record<string, unknown>;
        if (att.mime !== 'image/gif' || !('keyframes' in att) || att.keyframes === undefined) {
          return raw;
        }
        const origBlob = typeof att.blob === 'string' ? att.blob : '';
        const foundOrig = origBlob ? resolveBlob(origBlob, 'full') : null;
        const cleaned = sanitizeGifKeyframes(att.keyframes);
        const allBound =
          !!foundOrig &&
          foundOrig.mime === 'image/gif' &&
          cleaned.length > 0 &&
          cleaned.every((kf) => hasRecentGifKeyframe(req.params.id, kf.blob));
        if (!allBound) {
          const copy = { ...att };
          delete copy.keyframes;
          return copy;
        }
        return { ...att, keyframes: cleaned };
      });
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
    const m = getMessage(req.params.id);
    if (m && isChatDeleting(m.chat_id)) {
      reply.code(409);
      return { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' };
    }
    const r = await retryMessage(req.params.id);
    if (r.reason === 'not_found') reply.code(404);
    else if (r.reason === 'not_retryable') reply.code(400);
    else if (r.reason === 'safe_mode' || r.reason === 'session_archived') reply.code(409);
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
    const m = getMessage(req.params.id);
    if (m && isChatDeleting(m.chat_id)) {
      reply.code(409);
      return { error: 'DELETE_IN_PROGRESS', message: '会话正在删除中' };
    }
    const r = await continueMessage(req.params.id);
    if (r.reason === 'not_found') reply.code(404);
    else if (r.reason === 'not_continuable') reply.code(400);
    else if (r.reason === 'safe_mode' || r.reason === 'session_archived') reply.code(409);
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
    const { broadcast } = await import('../../api/ws.js');
    // ★ 占位要留在时间线上：广播里带 deleted，前端把这条改成「（已撤回）」而不是移除
    broadcast({ t: 'message_status', chatId: m!.chat_id, msgId: m!.id, status: m!.status, deleted: 1, reason: 'recalled' });
    emitUnread(m!.chat_id);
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


  app.put<{ Params: { id: string }; Body: { pinned?: boolean; muted?: boolean } }>('/api/chats/:id/flags', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const flags = setChatFlags(chat.id, req.body ?? {});
    const { broadcast } = await import('../../api/ws.js');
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

  app.post<{ Params: { id: string }; Body?: { seq?: unknown } }>('/api/chats/:id/read', async (req, reply) => {
    const chat = getChat(req.params.id);
    if (!chat) {
      reply.code(404);
      return { error: 'chat 不存在' };
    }
    const rawSeq = req.body && typeof req.body === 'object' ? (req.body as { seq?: unknown }).seq : undefined;
    if (rawSeq !== undefined) {
      if (typeof rawSeq !== 'number' || !Number.isFinite(rawSeq) || !Number.isInteger(rawSeq) || rawSeq < 0) {
        reply.code(400);
        return { error: 'seq 必须是非负整数' };
      }
    }
    const cap = humanReadCapSeq(chat.id);
    const target = rawSeq !== undefined ? Math.min(rawSeq, cap) : cap;
    const r = advanceCursor(chat.id, USER_ID, target);
    const unread = emitUnread(chat.id);
    return { ok: true, lastReadSeq: r.lastRead, unread };
  });


  // ------------------------------------------------------------ sessions
  app.get<{ Params: { id: string } }>('/api/chats/:id/sessions', async (req) => listSessions(req.params.id));


  app.post<{ Params: { id: string } }>('/api/chats/:id/sessions', async (req) => {
    const s = startNewSession(req.params.id);
    // ★ 2026-11-20：广播一句「会话结构变了」。
    //   以前这里什么都不发 —— 别的标签页 / 顶部的段切换器不知道多了一段，
    //   于是「点新会话」只有点的那一侧知道，另一侧看着像没反应。
    const { broadcast } = await import('../../api/ws.js');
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
    const { forkSession } = await import('../../core/repo.js');
    const r = forkSession(src.chat_id, fromSeq, src.id);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    const { broadcast } = await import('../../api/ws.js');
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
    const { archiveSession, unarchiveSession } = await import('../../core/repo.js');
    if (wantArchived) archiveSession(s.id);
    else unarchiveSession(s.id);
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: wantArchived ? 'archived' : 'unarchived' });
    if (wantArchived) {
      const { reflect } = await import('../../core/reflect.js');
      // ★ v0.21.12：归档兜底要标来源（闸只拦 auto/archive，手动放行）
      void reflect(s.chat_id, { source: 'archive' })
        .then(async (r) => {
          if (r.ok) {
            const { broadcast: b2 } = await import('../../api/ws.js');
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
      const { broadcast } = await import('../../api/ws.js');
      broadcast({ t: 'session_changed', chatId: s.chat_id, sessionId: s.id, action: 'archived' });
    }
    // ★ 归档触发反思（DESIGN §8.3 第四条「兜底：session 归档必然执行」）
    //   v0.5.3 才补上：以前归档只是改个状态位，反思一次都不跑，
    //   所以「聊完就归档」的会话永远没有反思产物。
    //   失败不影响归档结果（反思是后台的，归档是用户动作）。
    const { reflect } = await import('../../core/reflect.js');
    // ★ v0.21.12：两条归档路由**都要传** archive（漏一条就漏人）
    void reflect(s.chat_id, { source: 'archive' })
      .then(async (r) => {
        if (r.ok) {
          const { broadcast } = await import('../../api/ws.js');
          broadcast({ t: 'memory_op', agentId: '', op: 'reflect', layer: 'L2', brief: `归档反思写入 ${r.written} 条` });
        }
      })
      .catch(() => undefined);
    return { ok: true, reflectScheduled: true };
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    const s = getSession(req.params.id);
    if (!s) {
      reply.code(404);
      return { error: 'NOT_FOUND', message: '会话段不存在' };
    }
    if (isChatDeleting(s.chat_id) || isSessionDeleting(s.id)) {
      reply.code(409);
      return { error: 'DELETE_IN_PROGRESS', message: '会话或会话段正在删除中' };
    }
    if (s.status !== 'archived') {
      reply.code(409);
      return { error: 'SESSION_NOT_ARCHIVED', message: '只能删除已归档的会话段' };
    }
    markSessionDeleting(s.id);
    abortVideoTasksForSession(s.id);
    let res: ReturnType<typeof deleteArchivedSession>;
    try {
      res = deleteArchivedSession(s.id);
    } finally {
      unmarkSessionDeleting(s.id);
    }
    if (!res.ok) {
      if (res.reason === 'not_found') {
        reply.code(404);
        return { error: 'NOT_FOUND', message: '会话段不存在' };
      }
      reply.code(409);
      return { error: 'SESSION_NOT_ARCHIVED', message: '只能删除已归档的会话段' };
    }
    const { broadcast } = await import('../../api/ws.js');
    broadcast({ t: 'session_changed', chatId: res.chatId, sessionId: res.id, action: 'deleted' });
    return { ok: true, id: res.id, chatId: res.chatId, deleted: res.deleted, seqFloor: res.seqFloor };
  });


  /** 从某条消息分叉出新 session（DESIGN §5.2 / §12.1）。语义见 repo.ts forkSession 的注释。 */
  app.post<{ Params: { id: string }; Body: { fromSeq?: number } }>('/api/chats/:id/fork', async (req, reply) => {
    const fromSeq = Number(req.body?.fromSeq ?? 0);
    if (!fromSeq) {
      reply.code(400);
      return { error: 'fromSeq 必填（从哪一条消息岔出去）' };
    }
    const { forkSession } = await import('../../core/repo.js');
    const r = forkSession(req.params.id, fromSeq);
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    const { broadcast } = await import('../../api/ws.js');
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
    const { exportSession } = await import('../../core/exporter.js');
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


  // ------------------------------------------------------------ 搜索（DESIGN §23，v0.8）

  /** 读搜索配置（设置页那块用它渲染） */
  app.get('/api/search', async () => {
    const { readSearchConfig } = await import('../../core/websearch.js');
    const cfg = readSearchConfig();
    // 顺便报一下这个 provider 是不是 DeepSeek（只有它支持这套 tools API）
    const prov = cfg.provider_id ? getProvider(cfg.provider_id) : null;
    const searchReady = !!(cfg.enabled && cfg.provider_id && prov);
    // v1.17.0：web_fetch 独立就绪（local 模式不需要搜索 Provider）
    const fetchReady = !!(cfg.enabled && (cfg.fetchMode === 'local' || searchReady));
    // v1.17.0：local 且没勾「强制直连」时，这条路由会不会经全局代理出去
    let fetchViaProxy = false;
    if (cfg.enabled && cfg.fetchMode === 'local' && !cfg.localFetchForceDirect) {
      try {
        const { resolveProxyRoute } = await import('../../core/outbound.js');
        fetchViaProxy = resolveProxyRoute('https://example.com/', { purpose: 'web_fetch' }).mode === 'proxy';
      } catch {
        fetchViaProxy = false;
      }
    }
    return {
      config: cfg,
      ready: searchReady,
      searchReady,
      fetchReady,
      fetchViaProxy,
      provider: prov ? { id: prov.id, label: prov.label, base_url: prov.base_url } : null,
      /** 面板要提示「只有 DeepSeek 的兼容端点提供 /v1/tools/search」 */
      isDeepSeek: !!prov && /deepseek\.com/i.test(prov.base_url),
    };
  });


  /** 改搜索配置（局部更新） */
  app.put<{ Body: Record<string, unknown> }>('/api/search', async (req) => {
    const { writeSearchConfig } = await import('../../core/websearch.js');
    const b = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (b.enabled !== undefined) patch.enabled = !!b.enabled;
    if (b.provider_id !== undefined) patch.provider_id = b.provider_id ? String(b.provider_id) : null;
    if (b.needContent !== undefined) patch.needContent = !!b.needContent;
    // v1.17.0：抓取方式两字段也走白名单，交给 writeSearchConfig 做规范化
    if (b.fetchMode !== undefined) patch.fetchMode = b.fetchMode === 'local' ? 'local' : 'api';
    if (b.localFetchForceDirect !== undefined) patch.localFetchForceDirect = b.localFetchForceDirect === true;
    for (const k of ['maxResults', 'maxCallsPerTurn', 'timeoutMs'] as const) {
      if (b[k] !== undefined) patch[k] = Number(b[k]);
    }
    const cfg = writeSearchConfig(patch);
    return { ok: true, config: cfg };
  });


  /** 手动试搜一次（设置页的「测试」按钮）—— 不经过模型，直接打 API */
  app.post<{ Body: { query?: string } }>('/api/search/test', async (req, reply) => {
    const { searchWeb } = await import('../../core/websearch.js');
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
    const { VLM_SKIP_KINDS, describeAttachments } = await import('../../core/vision.js');
    if (VLM_SKIP_KINDS.has(m.kind)) {
      reply.code(400);
      return { error: '这是表情消息，它已经有你写的描述了，不需要识图' };
    }
    const r = await describeAttachments(m.id, { force: !!req.body?.force });
    const fresh = getMessage(m.id);
    const { broadcast } = await import('../../api/ws.js');
    if (fresh) broadcast({ t: 'message_updated', chatId: m.chat_id, msg: toMessageDtoForWire(fresh)! });
    return { ok: r.failed === 0, ...r, imageText: fresh?.body.imageText ?? [] };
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


  /** 手动触发反思 */
  app.post<{ Params: { id: string } }>('/api/chats/:id/reflect', async (req) => {
    const { reflect, reflectStateOf } = await import('../../core/reflect.js');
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
    const { reflectStateOf, reflectEnabledInfo } = await import('../../core/reflect.js');
    return { ...reflectStateOf(req.params.id), enabled: reflectEnabledInfo().enabled };
  });

  /**
   * ★★ v0.21.12：反思**全局开关**（六月拍板：全局，不是按群）。
   *
   *   `PUT` 的语义是「只在关→开这一跳锚定基线」—— 所以重复调 `{enabled:true}`
   *   是**幂等**的（不会把基线又推一次、跳过还没反思的消息）。
   */


  /** 手动触发摘要 */
  app.post<{ Params: { id: string } }>('/api/sessions/:id/summarize', async (req) => {
    const { summarizeSession } = await import('../../core/summarize.js');
    return summarizeSession(req.params.id);
  });

  /**
   * ★ 2026-12-01：自动摘要全局开关。
   *   单会话三态在 `chat.rules.summary_mode`（inherit/on/off）；
   *   这个接口只管全局默认（`settings['memory.summary_auto']`，默认开）。
   */
}
