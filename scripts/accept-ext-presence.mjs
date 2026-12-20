import './lib/isolate.mjs';
// v1.16.0（R4a）外部 Agent 在线心跳 · 专项验收（13 项，后端全契约 + 前端接线与文档）
//
// 依据：docs/design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md §A & §5.1（v4 定稿）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-ext-presence.mjs
//
// by 知鱼
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `ext-presence-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

let unhandledCount = 0;
const unhandledErrors = [];
process.on('unhandledRejection', (err) => {
  unhandledCount += 1;
  unhandledErrors.push(err instanceof Error ? err.message : String(err));
});

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 360)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred, timeoutMs = 1500, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return !!(await pred());
}

async function safeImport(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return { ok: false, mod: null, error: `文件不存在: ${rel}` };
  try {
    const mod = await import(pathToFileURL(full).href);
    return { ok: true, mod, error: null };
  } catch (err) {
    return { ok: false, mod: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// 隔离完成后再动态导入服务端模块
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { insertAgent, insertChat, setSetting } = await import('../apps/server/src/core/repo.ts');

// 先红友好：批 1b 尚未落地 ext-presence.ts 时不顶层崩溃，让各项断言完整跑出明确失败原因
const extPresenceRes = await safeImport('apps/server/src/core/ext-presence.ts');
const extPresence = extPresenceRes.mod ?? {};

const activeControllers = new Set();
function trackController() {
  const ac = new AbortController();
  activeControllers.add(ac);
  return ac;
}
function releaseController(ac) {
  if (!ac) return;
  activeControllers.delete(ac);
}

async function main() {
  console.log('\n=== v1.16.0（R4a）外部 Agent 在线心跳验收（13 项）===\n');

  ensureDirs();
  migrate();
  await setPassphrase('podchat-smoke');
  setSetting('summarize.every_n_turns', { plain: '9999' });
  setSetting('reflect.enabled', { plain: '0' });

  const apiPort = await freePort();
  const app = buildFastify(apiPort);
  registerRoutes(app, { version: '1.16.0-test' });
  attachWs(app.server, []);
  await app.listen({ port: apiPort, host: '127.0.0.1' });
  const API_BASE = `http://127.0.0.1:${apiPort}`;

  let ws = null;
  const wsEvents = [];
  let restoreClock = null;

  async function apiJson(method, urlPath, body, extraHeaders = {}, signal = undefined) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${API_BASE}${urlPath}`, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* ignore */
    }
    return { status: res.status, json };
  }

  function startWait(chatId, authHeaders, timeoutSec = 30) {
    const ac = trackController();
    const promise = apiJson('GET', `/api/ext/chats/${chatId}/wait?timeoutSec=${timeoutSec}`, undefined, authHeaders, ac.signal)
      .then((res) => ({ aborted: false, res, error: null }))
      .catch((err) => ({ aborted: true, res: null, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => releaseController(ac));
    return { ac, promise };
  }

  function presenceEventsFor(agentId, online = undefined) {
    return wsEvents.filter(
      (ev) => ev?.t === 'ext_presence' && ev.agentId === agentId && (online === undefined || ev.online === online),
    );
  }

  function clearPresenceState() {
    wsEvents.length = 0;
    if (typeof restoreClock === 'function') {
      restoreClock();
      restoreClock = null;
    }
    if (typeof extPresence.resetExtPresenceForTest === 'function') {
      extPresence.resetExtPresenceForTest();
    }
  }

  function installFakeClock(initialMs) {
    if (typeof extPresence.setExtPresenceClockForTest !== 'function') {
      throw new Error(`ext-presence.ts 未导出 setExtPresenceClockForTest（${extPresenceRes.error ?? 'missing export'}）`);
    }
    let now = initialMs;
    const restore = extPresence.setExtPresenceClockForTest(() => now);
    restoreClock = () => {
      if (typeof restore === 'function') restore();
      else extPresence.setExtPresenceClockForTest(null);
    };
    return {
      get: () => now,
      advance: (deltaMs) => {
        now += deltaMs;
        return now;
      },
      set: (ms) => {
        now = ms;
        return now;
      },
    };
  }

  async function bootstrapAgent(agentId) {
    const r = await apiJson('GET', '/api/bootstrap');
    const list = Array.isArray(r.json?.agents) ? r.json.agents : [];
    return list.find((a) => a.id === agentId) ?? null;
  }

  try {
    // 连接真实 WebSocket 客户端，验证 emit -> attachWs -> broadcast 整条链路
    ws = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS 连接超时')), 3000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        wsEvents.push(msg);
      } catch {
        /* ignore */
      }
    });

    // 初始化：开启外部通道、创建托管 agent 与 3 个外部 agent（A / B / C）及各自 key
    await apiJson('PUT', '/api/external/settings', { enabled: true, maxPerChat: 4 });

    const hostedAgent = insertAgent({
      name: '托管参照员',
      handle: uniqueHandle('hostedp'),
      persona: '在线心跳验收托管参照成员',
    });

    const createExtAgent = async (name, prefix) => {
      const aRes = await apiJson('POST', '/api/agents', {
        name,
        handle: uniqueHandle(prefix),
        kind: 'external',
      });
      if (aRes.status !== 200 && aRes.status !== 201) {
        throw new Error(`创建外部 agent 失败: status=${aRes.status}`);
      }
      const id = aRes.json.id;
      const kRes = await apiJson('POST', '/api/external/keys', { agentId: id, name: `k-${prefix}` });
      if (kRes.status !== 200 && kRes.status !== 201) {
        throw new Error(`创建外部 key 失败: status=${kRes.status}`);
      }
      return {
        id,
        secret: kRes.json.secret,
        auth: { Authorization: `Bearer ${kRes.json.secret}` },
      };
    };

    const extA = await createExtAgent('外部探针A', 'extpa');
    const extB = await createExtAgent('外部探针B', 'extpb');
    const extC = await createExtAgent('外部探针C', 'extpc');

    const chat = insertChat({
      kind: 'group',
      title: '外部在线心跳验收群',
      members: ['user:june', hostedAgent.id, extA.id, extB.id],
      rules: {
        speak_policy: 'pooled',
        pool_size: 1,
        max_speakers_per_round: 1,
        agent_can_pass: false,
        gate_mode: 'off',
        auto_continue: false,
        cooldown_seconds: 0,
      },
    });

    // ================================================================ 项 1：契约导出与初始态 toAgentDto 边界
    try {
      const exportsOk =
        extPresence.ONLINE_LEASE_MS === 35_000 &&
        typeof extPresence.sweepExtPresence === 'function' &&
        typeof extPresence.setExtPresenceClockForTest === 'function' &&
        typeof extPresence.resetExtPresenceForTest === 'function';

      const aDto = await bootstrapAgent(extA.id);
      const bDto = await bootstrapAgent(extB.id);
      const hDto = await bootstrapAgent(hostedAgent.id);

      const extInitialOk =
        aDto?.online === false &&
        aDto?.last_seen_at === null &&
        bDto?.online === false &&
        bDto?.last_seen_at === null;
      const hostedCleanOk = hDto != null && !('online' in hDto) && !('last_seen_at' in hDto);

      ok(
        '项 1 契约导出与初始态 toAgentDto 边界（外部 online=false/last_seen_at=null，托管不含该字段）',
        exportsOk && extInitialOk && hostedCleanOk,
        `exports=${exportsOk} a=(${aDto?.online},${aDto?.last_seen_at}) b=(${bDto?.online},${bDto?.last_seen_at}) hostedKeys=(online:${'online' in (hDto ?? {})},last_seen_at:${'last_seen_at' in (hDto ?? {})})${extPresenceRes.error ? ` err=${extPresenceRes.error}` : ''}`,
      );
    } catch (err) {
      ok(
        '项 1 契约导出与初始态 toAgentDto 边界（外部 online=false/last_seen_at=null，托管不含该字段）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 2：普通接口 touchExtSeen 仅更新 lastSeenAt 不置在线
    try {
      const r = await apiJson('GET', '/api/ext/chats', undefined, extA.auth);
      const me = r.json?.me;
      const targetChat = (r.json?.chats ?? []).find((c) => c.id === chat.id);
      const selfMember = (targetChat?.members ?? []).find((m) => m.self === true);
      const bMember = (targetChat?.members ?? []).find((m) => m.id === extB.id);

      const meSeenValid = typeof me?.lastSeenAt === 'number' && Number.isInteger(me.lastSeenAt) && me.lastSeenAt > 0;
      const meOfflineOk = me?.online === false && meSeenValid;
      const selfAlignedOk =
        selfMember?.id === extA.id &&
        selfMember?.online === false &&
        selfMember?.online === me?.online &&
        selfMember?.lastSeenAt === me?.lastSeenAt;
      const bUntouchedOk = bMember?.external === true && bMember?.online === false && bMember?.lastSeenAt === null;

      ok(
        '项 2 普通接口 GET /api/ext/chats：touchExtSeen 更新 lastSeenAt 但保持离线，me/members 一致且未交互 B 为 null',
        r.status === 200 && meOfflineOk && selfAlignedOk && bUntouchedOk,
        `status=${r.status} me=${JSON.stringify(me)} self=${JSON.stringify(selfMember ? { online: selfMember.online, lastSeenAt: selfMember.lastSeenAt } : null)} b=${JSON.stringify(bMember ? { online: bMember.online, lastSeenAt: bMember.lastSeenAt } : null)}`,
      );
    } catch (err) {
      ok(
        '项 2 普通接口 GET /api/ext/chats：touchExtSeen 更新 lastSeenAt 但保持离线，me/members 一致且未交互 B 为 null',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 3 & 项 4：无心跳短 /wait 上线 + 主动断开 <=1000ms 下线
    let shortWait = null;
    try {
      clearPresenceState();
      shortWait = startWait(chat.id, extA.auth, 30);

      // 项 3：等待 WS 收到上线边沿事件并核对 bootstrap & /api/ext/chats
      try {
        const gotOnline = await waitUntil(() => presenceEventsFor(extA.id, true).length >= 1, 1500, 15);
        await sleep(80);
        const onlineEvs = presenceEventsFor(extA.id, true);
        const aDto = await bootstrapAgent(extA.id);
        const chatsRes = await apiJson('GET', '/api/ext/chats', undefined, extA.auth);
        const targetChat = (chatsRes.json?.chats ?? []).find((c) => c.id === chat.id);
        const selfMember = (targetChat?.members ?? []).find((m) => m.self === true);

        const ev = onlineEvs[0];
        const evOk = gotOnline && onlineEvs.length === 1 && typeof ev?.lastSeenAt === 'number' && ev.lastSeenAt > 0;
        const dtoOk = aDto?.online === true && typeof aDto?.last_seen_at === 'number' && aDto.last_seen_at > 0;
        const extChatsOk = chatsRes.json?.me?.online === true && selfMember?.online === true;

        ok(
          '项 3 无心跳短 /wait 进入即在线（bootstrap & /api/ext/chats 同步 + WS 恰好 1 条上线事件）',
          evOk && dtoOk && extChatsOk,
          `onlineEvs=${onlineEvs.length} lastSeenAt=${ev?.lastSeenAt} bootstrap=${aDto?.online} extChats=(me:${chatsRes.json?.me?.online},self:${selfMember?.online})`,
        );
      } catch (err) {
        ok(
          '项 3 无心跳短 /wait 进入即在线（bootstrap & /api/ext/chats 同步 + WS 恰好 1 条上线事件）',
          false,
          `异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // 项 4：主动 abort 断开 /wait -> <= 1000ms 内翻离线且无重复下线广播
      try {
        const t0 = Date.now();
        shortWait.ac.abort();
        await shortWait.promise;
        shortWait = null;

        const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1500, 15);
        const elapsedMs = Date.now() - t0;
        await sleep(150);

        const offlineEvs = presenceEventsFor(extA.id, false);
        const aDto = await bootstrapAgent(extA.id);
        const chatsRes = await apiJson('GET', '/api/ext/chats', undefined, extA.auth);
        const targetChat = (chatsRes.json?.chats ?? []).find((c) => c.id === chat.id);
        const selfMember = (targetChat?.members ?? []).find((m) => m.self === true);

        const fastOfflineOk = gotOffline && elapsedMs <= 1000 && offlineEvs.length === 1;
        const stateOfflineOk = aDto?.online === false && chatsRes.json?.me?.online === false && selfMember?.online === false;

        ok(
          '项 4 无心跳短 /wait 主动断开 <= 1000ms 离线（WS 恰好 1 条下线事件 + bootstrap/ext-chats 翻 false）',
          fastOfflineOk && stateOfflineOk,
          `gotOffline=${gotOffline} elapsedMs=${elapsedMs} offlineEvs=${offlineEvs.length} bootstrap=${aDto?.online} extChats=(me:${chatsRes.json?.me?.online},self:${selfMember?.online})`,
        );
      } catch (err) {
        ok(
          '项 4 无心跳短 /wait 主动断开 <= 1000ms 离线（WS 恰好 1 条下线事件 + bootstrap/ext-chats 翻 false）',
          false,
          `异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      if (shortWait) {
        shortWait.ac.abort();
        await shortWait.promise;
        shortWait = null;
      }
    }

    // ================================================================ 项 5：纯 /wait?timeoutSec=1 正常超时返回保留 35s 租约不闪烁
    try {
      clearPresenceState();
      const clock = installFakeClock(1_700_000_000_000);
      const wRes = await apiJson('GET', `/api/ext/chats/${chat.id}/wait?timeoutSec=1`, undefined, extA.auth);
      const stillOnlineDto = await bootstrapAgent(extA.id);
      const offlineBeforeSweep = presenceEventsFor(extA.id, false).length;

      clock.advance(36_000);
      const flipped = extPresence.sweepExtPresence();
      const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1000, 15);
      const afterSweepDto = await bootstrapAgent(extA.id);
      const offlineAfterSweep = presenceEventsFor(extA.id, false).length;

      const timeoutOk = wRes.status === 200 && wRes.json?.reason === 'timeout';
      const keepLeaseOk = stillOnlineDto?.online === true && offlineBeforeSweep === 0;
      const expireOk = flipped >= 1 && gotOffline && afterSweepDto?.online === false && offlineAfterSweep === 1;

      ok(
        '项 5 纯 /wait?timeoutSec=1 正常超时返回保留 35s 租约不闪烁，推进 +36s 巡检翻离线并广播 1 次',
        timeoutOk && keepLeaseOk && expireOk,
        `reason=${wRes.json?.reason} afterReturn=${stillOnlineDto?.online} flipped=${flipped} afterSweep=${afterSweepDto?.online} offlineEvs=${offlineAfterSweep}`,
      );
    } catch (err) {
      ok(
        '项 5 纯 /wait?timeoutSec=1 正常超时返回保留 35s 租约不闪烁，推进 +36s 巡检翻离线并广播 1 次',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearPresenceState();
    }

    // ================================================================ 项 6 & 项 7：POST /api/ext/heartbeat 35s 短租约、20s 续租与 36s 巡检下线
    try {
      clearPresenceState();
      const clock = installFakeClock(1_700_000_000_000);
      let lastRenewAt = clock.get();

      // 项 6：首次 /heartbeat + 20s 续租不重复发上线事件 + 第 40s 巡检仍在线
      try {
        const hb1 = await apiJson('POST', '/api/ext/heartbeat', undefined, extA.auth);
        const gotOnline = await waitUntil(() => presenceEventsFor(extA.id, true).length >= 1, 1000, 15);
        await sleep(50);

        const hb1Ok =
          hb1.status === 200 &&
          hb1.json?.ok === true &&
          hb1.json?.online === true &&
          hb1.json?.ttlSec === 35 &&
          hb1.json?.activeWaits === 0 &&
          hb1.json?.serverTime === 1_700_000_000_000;

        // +20s 续租
        lastRenewAt = clock.advance(20_000);
        const hb2 = await apiJson('POST', '/api/ext/heartbeat', undefined, extA.auth);
        await sleep(80);
        const onlineEvCountAfterRenew = presenceEventsFor(extA.id, true).length;

        // 推进到 +40s（距首次 40s，距续租 20s）巡检
        clock.advance(20_000);
        const sweptAt40 = extPresence.sweepExtPresence();
        const dtoAt40 = await bootstrapAgent(extA.id);

        const renewOk =
          hb2.status === 200 &&
          hb2.json?.serverTime === lastRenewAt &&
          gotOnline &&
          onlineEvCountAfterRenew === 1 &&
          sweptAt40 === 0 &&
          dtoAt40?.online === true;

        ok(
          '项 6 POST /api/ext/heartbeat 35s 短租约响应契约与 +20s 续租（不重复发上线事件，+40s 仍在线）',
          hb1Ok && renewOk,
          `hb1=${JSON.stringify(hb1.json)} onlineEvs=${onlineEvCountAfterRenew} sweptAt40=${sweptAt40} onlineAt40=${dtoAt40?.online}`,
        );
      } catch (err) {
        ok(
          '项 6 POST /api/ext/heartbeat 35s 短租约响应契约与 +20s 续租（不重复发上线事件，+40s 仍在线）',
          false,
          `异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // 项 7：推进至距最后续租 +36s 巡检下线，再次巡检返回 0 且无重复广播
      try {
        clock.set(lastRenewAt + 36_000);
        const swept1 = extPresence.sweepExtPresence();
        const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1000, 15);
        await sleep(80);
        const dtoAfter = await bootstrapAgent(extA.id);

        const swept2 = extPresence.sweepExtPresence();
        await sleep(80);
        const offlineEvCount = presenceEventsFor(extA.id, false).length;

        ok(
          '项 7 POST /api/ext/heartbeat 续租后推进 +36s 巡检翻离线（WS 1 条下线事件，二次巡检返回 0 且不重复广播）',
          swept1 >= 1 && gotOffline && dtoAfter?.online === false && swept2 === 0 && offlineEvCount === 1,
          `swept1=${swept1} swept2=${swept2} online=${dtoAfter?.online} offlineEvs=${offlineEvCount}`,
        );
      } catch (err) {
        ok(
          '项 7 POST /api/ext/heartbeat 续租后推进 +36s 巡检翻离线（WS 1 条下线事件，二次巡检返回 0 且不重复广播）',
          false,
          `异常: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      ok(
        '项 6 POST /api/ext/heartbeat 35s 短租约响应契约与 +20s 续租（不重复发上线事件，+40s 仍在线）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
      ok(
        '项 7 POST /api/ext/heartbeat 续租后推进 +36s 巡检翻离线（WS 1 条下线事件，二次巡检返回 0 且不重复广播）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearPresenceState();
    }

    // ================================================================ 项 8：已显式 /heartbeat 后进 /wait 主动断开不提前清零
    let hbWait = null;
    try {
      clearPresenceState();
      const clock = installFakeClock(1_700_000_100_000);

      const hb = await apiJson('POST', '/api/ext/heartbeat', undefined, extA.auth);
      hbWait = startWait(chat.id, extA.auth, 30);
      await sleep(150);
      hbWait.ac.abort();
      await hbWait.promise;
      hbWait = null;
      await sleep(150);

      const dtoAfterAbort = await bootstrapAgent(extA.id);
      const offlineAfterAbort = presenceEventsFor(extA.id, false).length;

      clock.advance(36_000);
      const swept = extPresence.sweepExtPresence();
      const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1000, 15);
      const dtoAfterSweep = await bootstrapAgent(extA.id);

      ok(
        '项 8 已显式 /heartbeat 后进 /wait 主动断开不提前清零，推进 +36s 巡检后翻离线',
        hb.status === 200 &&
          dtoAfterAbort?.online === true &&
          offlineAfterAbort === 0 &&
          swept >= 1 &&
          gotOffline &&
          dtoAfterSweep?.online === false,
        `hbStatus=${hb.status} afterAbort=${dtoAfterAbort?.online} offlineAfterAbort=${offlineAfterAbort} swept=${swept} afterSweep=${dtoAfterSweep?.online}`,
      );
    } catch (err) {
      ok(
        '项 8 已显式 /heartbeat 后进 /wait 主动断开不提前清零，推进 +36s 巡检后翻离线',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (hbWait) {
        hbWait.ac.abort();
        await hbWait.promise;
        hbWait = null;
      }
      clearPresenceState();
    }

    // ================================================================ 项 9：timeoutSec=240 长 /wait NAT 半开 36s 提前下线（§5.1#3 核心硬断言）
    let longWait = null;
    try {
      clearPresenceState();
      const clock = installFakeClock(1_700_000_200_000);

      // 挂起真实 240s /wait，不发 /heartbeat、不触发 close（模拟 NAT 半开）
      longWait = startWait(chat.id, extA.auth, 240);
      const gotOnline = await waitUntil(() => presenceEventsFor(extA.id, true).length >= 1, 1500, 15);
      const dtoEntered = await bootstrapAgent(extA.id);

      // 时钟推进 +36s（远早于 240s）并触发巡检
      clock.advance(36_000);
      const swept = extPresence.sweepExtPresence();
      const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1500, 15);
      const dtoExpired = await bootstrapAgent(extA.id);
      const chatsExpired = await apiJson('GET', '/api/ext/chats', undefined, extA.auth);
      const targetChat = (chatsExpired.json?.chats ?? []).find((c) => c.id === chat.id);
      const selfExpired = (targetChat?.members ?? []).find((m) => m.self === true);

      // 主动关闭挂起的 240s wait，并断言不产生重复离线广播
      longWait.ac.abort();
      await longWait.promise;
      longWait = null;
      await sleep(150);
      const offlineEvsFinal = presenceEventsFor(extA.id, false).length;

      const enteredOk = gotOnline && dtoEntered?.online === true;
      const expiredOk =
        swept >= 1 &&
        gotOffline &&
        dtoExpired?.online === false &&
        chatsExpired.json?.me?.online === false &&
        selfExpired?.online === false &&
        offlineEvsFinal === 1;

      ok(
        '项 9 timeoutSec=240 长 /wait NAT 半开 36s 提前下线（bootstrap/ext-chats 翻 false + WS 下线 + 收尾无重复广播）',
        enteredOk && expiredOk,
        `entered=(ws:${gotOnline},dto:${dtoEntered?.online}) swept=${swept} expired=(dto:${dtoExpired?.online},me:${chatsExpired.json?.me?.online},self:${selfExpired?.online}) offlineEvs=${offlineEvsFinal}`,
      );
    } catch (err) {
      ok(
        '项 9 timeoutSec=240 长 /wait NAT 半开 36s 提前下线（bootstrap/ext-chats 翻 false + WS 下线 + 收尾无重复广播）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (longWait) {
        longWait.ac.abort();
        await longWait.promise;
        longWait = null;
      }
      clearPresenceState();
    }

    // ================================================================ 项 10：多路并发 /wait 与幂等退出
    let w1 = null;
    let w2 = null;
    try {
      clearPresenceState();
      w1 = startWait(chat.id, extA.auth, 30);
      w2 = startWait(chat.id, extA.auth, 30);

      const gotOnline = await waitUntil(() => presenceEventsFor(extA.id, true).length >= 1, 1500, 15);
      // 稍等确保两路 /wait 均已进入服务端 activeWaits
      await sleep(180);

      // 断开第 1 路：仍应保持 online === true，不发离线事件
      w1.ac.abort();
      await w1.promise;
      w1 = null;
      await sleep(200);
      const dtoAfterW1 = await bootstrapAgent(extA.id);
      const offlineAfterW1 = presenceEventsFor(extA.id, false).length;

      // 断开第 2 路：<= 1000ms 内翻 online === false
      const t0 = Date.now();
      w2.ac.abort();
      await w2.promise;
      w2 = null;

      const gotOffline = await waitUntil(() => presenceEventsFor(extA.id, false).length >= 1, 1500, 15);
      const elapsedMs = Date.now() - t0;
      await sleep(150);

      const dtoAfterW2 = await bootstrapAgent(extA.id);
      const totalOnline = presenceEventsFor(extA.id, true).length;
      const totalOffline = presenceEventsFor(extA.id, false).length;

      const midOk = gotOnline && dtoAfterW1?.online === true && offlineAfterW1 === 0;
      const endOk =
        gotOffline &&
        elapsedMs <= 1000 &&
        dtoAfterW2?.online === false &&
        totalOnline === 1 &&
        totalOffline === 1;

      ok(
        '项 10 多路并发 /wait 与幂等退出（断首路仍在线，断末路 <= 1000ms 离线且仅 1 上线 1 下线）',
        midOk && endOk,
        `afterW1=(online:${dtoAfterW1?.online},offEvs:${offlineAfterW1}) afterW2=(online:${dtoAfterW2?.online},elapsedMs:${elapsedMs}) total=(on:${totalOnline},off:${totalOffline})`,
      );
    } catch (err) {
      ok(
        '项 10 多路并发 /wait 与幂等退出（断首路仍在线，断末路 <= 1000ms 离线且仅 1 上线 1 下线）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (w1) {
        w1.ac.abort();
        await w1.promise;
        w1 = null;
      }
      if (w2) {
        w2.ac.abort();
        await w2.promise;
        w2 = null;
      }
      clearPresenceState();
    }

    // ================================================================ 项 11：POST /api/ext/heartbeat 鉴权（401）与读限流（120/min -> 429）
    try {
      const noAuth = await apiJson('POST', '/api/ext/heartbeat');
      const noAuthOk = noAuth.status === 401;

      let okCount = 0;
      let firstFail = null;
      for (let i = 0; i < 120; i += 1) {
        const r = await apiJson('POST', '/api/ext/heartbeat', undefined, extC.auth);
        if (r.status === 200) {
          okCount += 1;
        } else if (!firstFail) {
          firstFail = { idx: i + 1, status: r.status, error: r.json?.error };
        }
      }
      const r121 = await apiJson('POST', '/api/ext/heartbeat', undefined, extC.auth);
      const rateLimitOk = okCount === 120 && r121.status === 429 && r121.json?.error === 'EXT_RATE_LIMITED';

      ok(
        '项 11 POST /api/ext/heartbeat 鉴权（无 token 401）与读限流（120 次 200，第 121 次 429 EXT_RATE_LIMITED）',
        noAuthOk && rateLimitOk,
        `noAuth=${noAuth.status} okCount=${okCount}/120 firstFail=${JSON.stringify(firstFail)} r121=(${r121.status},${r121.json?.error})`,
      );
    } catch (err) {
      ok(
        '项 11 POST /api/ext/heartbeat 鉴权（无 token 401）与读限流（120 次 200，第 121 次 429 EXT_RATE_LIMITED）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 12：前端类型与 store.ts ext_presence 局部更新接线
    try {
      const typesSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/types.ts'), 'utf8');
      const storeSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/store.ts'), 'utf8');

      const agentBlockMatch = typesSrc.match(/export interface Agent\s*\{[\s\S]*?\n\}/);
      const agentBlock = agentBlockMatch?.[0] ?? '';
      const typesOk =
        /online\?:\s*boolean\b/.test(agentBlock) &&
        /last_seen_at\?:\s*number\s*\|\s*null\b/.test(agentBlock);

      const extPresenceCaseMatch = storeSrc.match(/case\s*'ext_presence'\s*:\s*\{[\s\S]*?\n\s*break;\s*\n\s*\}/);
      const extPresenceCase = extPresenceCaseMatch?.[0] ?? '';
      const storeOk =
        extPresenceCase.length > 0 &&
        /ev\.agentId/.test(extPresenceCase) &&
        /agents\s*:\s*s\.agents\.map/.test(extPresenceCase) &&
        /\bonline\b/.test(extPresenceCase) &&
        /\blast_seen_at\b/.test(extPresenceCase) &&
        /ev\.lastSeenAt/.test(extPresenceCase);

      ok(
        '项 12 前端类型（Agent.online/last_seen_at）与 store.ts ext_presence 局部更新接线',
        typesOk && storeOk,
        `typesOk=${typesOk} storeOk=${storeOk}`,
      );
    } catch (err) {
      ok(
        '项 12 前端类型（Agent.online/last_seen_at）与 store.ts ext_presence 局部更新接线',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 13：RightPanel 外部在线绿点 / typing 优先 / 悬停提示与 EXTERNAL-API.md 心跳契约
    try {
      const rpTsx = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/RightPanel.tsx'), 'utf8');
      const rpCss = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/RightPanel.module.css'), 'utf8');
      const extDoc = fs.readFileSync(path.join(ROOT, 'docs/reference/EXTERNAL-API.md'), 'utf8');

      const typingIdx = rpTsx.indexOf('typing[a.id]');
      const onlineDotIdx = rpTsx.indexOf('styles.onlineDot');
      const offlineDotIdx = rpTsx.indexOf('styles.offlineDot');
      const rightPanelTsxOk =
        typingIdx >= 0 &&
        onlineDotIdx > typingIdx &&
        offlineDotIdx > typingIdx &&
        rpTsx.includes("a.kind === 'external'") &&
        rpTsx.includes('styles.typingDot') &&
        rpTsx.includes('last_seen_at') &&
        /title=/.test(rpTsx) &&
        /aria-label=/.test(rpTsx) &&
        rpTsx.includes('最后活跃') &&
        rpTsx.includes('尚未活跃');

      const rightPanelCssOk =
        /\.onlineDot\b[\s\S]*?#22c55e/i.test(rpCss) &&
        /\.offlineDot\b[\s\S]*?var\(--text-dim\)/.test(rpCss);

      const docOk =
        extDoc.includes('POST /api/ext/heartbeat') &&
        extDoc.includes('35s') &&
        extDoc.includes('ttlSec') &&
        extDoc.includes('activeWaits') &&
        extDoc.includes('serverTime') &&
        extDoc.includes('ext_presence') &&
        extDoc.includes('EXT_RATE_LIMITED') &&
        extDoc.includes('120') &&
        extDoc.includes('lastSeenAt');

      ok(
        '项 13 RightPanel 外部在线绿点/typing 优先/最后活跃提示与 EXTERNAL-API.md 心跳契约同步',
        rightPanelTsxOk && rightPanelCssOk && docOk,
        `rpTsx=${rightPanelTsxOk} rpCss=${rightPanelCssOk} doc=${docOk}`,
      );
    } catch (err) {
      ok(
        '项 13 RightPanel 外部在线绿点/typing 优先/最后活跃提示与 EXTERNAL-API.md 心跳契约同步',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    // 清理全部活动请求、时钟、WS、Fastify、SQLite 与临时目录（零 open handle）
    for (const ac of [...activeControllers]) {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }
    activeControllers.clear();
    if (typeof restoreClock === 'function') {
      try {
        restoreClock();
      } catch {
        /* ignore */
      }
      restoreClock = null;
    }
    if (ws) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      ws = null;
    }
    try {
      closeWs();
    } catch {
      /* ignore */
    }
    try {
      app.server.closeAllConnections?.();
      await app.close();
    } catch {
      /* ignore */
    }
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    if (!process.argv.includes('--keep')) {
      try {
        fs.rmSync(DATA, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  console.log(`\n摘要：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
  if (unhandledCount > 0) {
    console.error('未捕获拒绝详情：', unhandledErrors);
  }
  if (passed !== total || unhandledCount > 0) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
