//
// Created by Zhili
// Executive Produced by June
//
// 供应商面：provider 增删、模型清单、ollama 状态
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import { safeParse, type ServerDeps } from './shared.js';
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
import { adapterFor, capabilitiesFor, providerConfig, VaultLockedError } from '../../providers/index.js';
import {
  formatGeminiSecretMask,
  invalidateGoogleTokenCache,
  validateAndPrepareGeminiAuth,
} from '../../providers/google-auth.js';
import { keyring, encryptSecret, decryptSecret, maskSecret, pack } from '../../crypto/envelope.js';
import { allKnownModels, readModelCache, saveModelList, STALE_MS } from '../../core/models.js';
import { clearUtilityCircuits } from '../../core/utility.js';
import { getDb } from '../../db/index.js';
import {
  applyProxyConfigChange,
  clearProviderProxyConfig,
  ProxyConfigError,
  saveProviderProxyConfig,
} from '../../core/proxy-config.js';
import type { Agent, Chat, ChatRules, Message } from '../../core/types.js';

export function registerProvidersRoutes(app: FastifyInstance, deps: ServerDeps): void {
  // ------------------------------------------------------------ providers
  app.get('/api/providers', async () =>
    listProviders().map((p) =>
      toProviderSafe(
        p,
        formatGeminiSecretMask(p.kind, p.extra_json, Boolean(p.api_key_enc), {
          maskApiKey: () => (!keyring.locked ? '****' : null),
        }),
      ),
    ),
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

    if (kind === 'gemini') {
      const prepared = validateAndPrepareGeminiAuth({
        extra: (b.extra as Record<string, unknown> | null | undefined) ?? null,
        apiKeyInput: b.api_key ? String(b.api_key) : null,
      });
      if (!prepared.ok) {
        reply.code(400);
        return { error: prepared.code, message: prepared.message };
      }
      const extraJson = Object.keys(prepared.extra).length > 0 ? JSON.stringify(prepared.extra) : null;
      if (prepared.secretToEncrypt !== null) {
        if (keyring.locked) {
          reply.code(423);
          return { error: 'LOCKED', message: '先解锁才能保存密钥' };
        }
        const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const { cipher, wrappedDek } = encryptSecret(keyring.peek(), prepared.secretToEncrypt, `provider:${id}:api_key`);
        const row = insertProvider({
          id,
          label,
          kind,
          base_url: baseUrl,
          api_key_enc: cipher,
          key_dek_enc: wrappedDek,
          extra_json: extraJson,
        });
        return toProviderSafe(
          row,
          formatGeminiSecretMask(row.kind, row.extra_json, true, {
            maskApiKey: () => maskSecret(prepared.secretToEncrypt!),
          }),
        );
      }
      const row = insertProvider({
        label,
        kind,
        base_url: baseUrl,
        api_key_enc: null,
        key_dek_enc: null,
        extra_json: extraJson,
      });
      return toProviderSafe(row, formatGeminiSecretMask(row.kind, row.extra_json, false));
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
    const nextKind = b.kind !== undefined ? String(b.kind) : cur.kind;

    if (nextKind === 'gemini') {
      const existingExtra = cur.extra_json ? ((safeParse(cur.extra_json) as Record<string, unknown> | null) ?? null) : null;
      const prepared = validateAndPrepareGeminiAuth({
        extra: b.extra !== undefined ? ((b.extra as Record<string, unknown> | null) ?? {}) : undefined,
        apiKeyInput: b.api_key !== undefined && b.api_key !== null ? String(b.api_key) : null,
        existingExtra,
        existingHasKey: Boolean(cur.api_key_enc && cur.key_dek_enc),
      });
      if (!prepared.ok) {
        reply.code(400);
        return { error: prepared.code, message: prepared.message };
      }
      patch.extra_json = Object.keys(prepared.extra).length > 0 ? JSON.stringify(prepared.extra) : null;
      if (prepared.clearSecret) {
        patch.api_key_enc = null;
        patch.key_dek_enc = null;
      } else if (prepared.secretToEncrypt !== null) {
        if (keyring.locked) {
          reply.code(423);
          return { error: 'LOCKED', message: '先解锁才能保存密钥' };
        }
        const { cipher, wrappedDek } = encryptSecret(keyring.peek(), prepared.secretToEncrypt, `provider:${cur.id}:api_key`);
        patch.api_key_enc = cipher;
        patch.key_dek_enc = wrappedDek;
      }
      const row = updateProvider(cur.id, patch as never);
      invalidateGoogleTokenCache(cur.id);
      clearUtilityCircuits();
      return toProviderSafe(
        row!,
        formatGeminiSecretMask(row!.kind, row!.extra_json, Boolean(row!.api_key_enc), {
          maskApiKey: () => (prepared.secretToEncrypt ? maskSecret(prepared.secretToEncrypt) : null),
        }),
      );
    }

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
    invalidateGoogleTokenCache(cur.id);
    // 换了 key / 地址 → 可能之前熔断过，立刻允许重试
    clearUtilityCircuits();
    return toProviderSafe(row!, b.api_key ? maskSecret(String(b.api_key)) : null);
  });


  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (req) => {
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      clearProviderProxyConfig(req.params.id);
      deleteProvider(req.params.id);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 回滚失败也别掩盖原始错误 */
      }
      throw e;
    }
    invalidateGoogleTokenCache(req.params.id);
    applyProxyConfigChange();
    return { ok: true };
  });

  // ------------------------------------------------------------ 出站代理覆盖（R3b，按 provider）
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/providers/:id/proxy', async (req, reply) => {
    try {
      const config = saveProviderProxyConfig(req.params.id, req.body);
      return { ok: true, providerId: req.params.id, config };
    } catch (e) {
      if (e instanceof ProxyConfigError) {
        reply.code(e.status);
        return { error: e.code, message: e.message };
      }
      throw e;
    }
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
    try {
      return await adapter.test(cfg);
    } catch (e) {
      const err = e as Error & { code?: string };
      if (e instanceof VaultLockedError || err.code === 'LOCKED') {
        reply.code(423);
        return { ok: false, error: 'LOCKED', code: 'LOCKED', message: err.message, detail: err.message };
      }
      throw e;
    }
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
      const err = e as Error & { code?: string };
      if (e instanceof VaultLockedError || err.code === 'LOCKED') {
        reply.code(423);
        return { error: 'LOCKED', code: 'LOCKED', message: err.message };
      }
      /**
       * ★ 拉失败了**别把缓存冲掉**，把它当降级返回。
       *   这是「离线也能配 agent」的关键：上游挂了不代表以前知道的模型名就不存在了。
       */
      if (cached) return { models: cached.models, cached: true, at: cached.at, stale: true, note: `上游拉取失败（${err.message.slice(0, 80)}），用的是缓存` };
      reply.code(400);
      return { error: err.message };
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
    const probe = await adapter.test({
      id: row?.id ?? 'probe',
      kind: 'ollama',
      baseUrl,
      apiKey: null,
      extra: row?.extra_json ? ((safeParse(row.extra_json) as Record<string, unknown>) ?? {}) : {},
    });
    return { ...probe, baseUrl, configured: !!row };
  });

  // ------------------------------------------------------------ chats
  /**
   * 会话列表。
   * ★ v0.14.11 修：`?archived=1` 以前走的是 `listChats(true)`，而那个参数的意思是「**包含**归档」，
   *   于是「归档文件夹」里会列出**全部**会话（还能对任意一条点「恢复」）。现在两个方向都显式过滤：
   *   默认只给未归档，`?archived=1` 只给已归档。
   */
}
