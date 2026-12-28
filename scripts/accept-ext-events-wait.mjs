import './lib/isolate.mjs';
// v1.18.0（B2）PodChat 服务端 A5 防回声与 GET /api/ext/events/wait 专项验收（28 项）
//
// 依据：docs/design/20261220/DESIGN-20261220-dsh-wake-plugin2-draft.md（v5.1 定稿 §3.1 / §5.1）
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-ext-events-wait.mjs

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `ext-events-wait-data-${process.pid}`);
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

async function waitUntil(pred, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return !!(await pred());
}

// 隔离完成后再动态导入服务端模块
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const {
  appendMessage,
  changeMessageKind,
  getCursor,
  insertAgent,
  insertChat,
  maxSeq,
  recallMessage,
  resolveExtSendSession,
  setSetting,
  updateMessageBody,
  updateMessageStatus,
} = await import('../apps/server/src/core/repo.ts');
const { readCap } = await import('../apps/server/src/core/external.ts');
const {
  getExtPresence,
  resetExtPresenceForTest,
  setExtPresenceClockForTest,
  sweepExtPresence,
} = await import('../apps/server/src/core/ext-presence.ts');
const {
  getExtEventListenerCount,
  notifyExtMessageFinalized,
  onExtEvent,
  resetExtEventsForTest,
} = await import('../apps/server/src/core/ext-events.ts');
const {
  consumeExtMsgQuota,
  getExtMsgQuotaUsed,
  resetExtMsgQuotaForTest,
} = await import('../apps/server/src/core/ext-msg-quota.ts');
const {
  countAgentHopsSinceUser,
  evaluateExtWake,
  resetExtWakeForTest,
  SERVER_MAX_EXT_ROUNDS_SINCE_USER,
  setExtWakeClockForTest,
} = await import('../apps/server/src/core/ext-wake.ts');
const { setExtEventsBeforeScanHookForTest } = await import('../apps/server/src/api/ext.ts');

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
  console.log('\n=== v1.18.0（B2）A5 防回声与 GET /api/ext/events/wait 专项验收（28 项）===\n');

  ensureDirs();
  migrate();
  await setPassphrase('podchat-smoke');
  setSetting('summarize.every_n_turns', { plain: '9999' });
  setSetting('reflect.enabled', { plain: '0' });

  const apiPort = await freePort();
  const app = buildFastify(apiPort);
  registerRoutes(app, { version: '1.18.0-test' });
  attachWs(app.server, []);
  await app.listen({ port: apiPort, host: '127.0.0.1' });
  const API_BASE = `http://127.0.0.1:${apiPort}`;

  let restorePresenceClock = null;
  let restoreWakeClock = null;
  let restoreBeforeScan = null;
  let extraApp = null;

  async function apiJson(method, urlPath, body, extraHeaders = {}, signal = undefined, base = API_BASE) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${urlPath}`, {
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

  function startEventsWait(qs, authHeaders) {
    const ac = trackController();
    const promise = apiJson('GET', `/api/ext/events/wait?${qs}`, undefined, authHeaders, ac.signal)
      .then((res) => ({ aborted: false, res, error: null }))
      .catch((err) => ({ aborted: true, res: null, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => releaseController(ac));
    return { ac, promise };
  }

  function startSingleWait(chatId, authHeaders, timeoutSec = 30) {
    const ac = trackController();
    const promise = apiJson('GET', `/api/ext/chats/${chatId}/wait?timeoutSec=${timeoutSec}`, undefined, authHeaders, ac.signal)
      .then((res) => ({ aborted: false, res, error: null }))
      .catch((err) => ({ aborted: true, res: null, error: err instanceof Error ? err.message : String(err) }))
      .finally(() => releaseController(ac));
    return { ac, promise };
  }

  function baseGroupRules(overrides = {}) {
    return {
      speak_policy: 'mention',
      pool_size: 1,
      max_speakers_per_round: 1,
      agent_can_pass: false,
      gate_mode: 'off',
      auto_continue: false,
      cooldown_seconds: 0,
      ...overrides,
    };
  }

  function postHuman(chatId, text) {
    const session = resolveExtSendSession(chatId);
    const m = appendMessage({
      chatId,
      sessionId: session.id,
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      body: { text },
    });
    notifyExtMessageFinalized(m.id);
    return m;
  }

  function postHosted(chatId, agentId, text, kind = 'text', extraBody = {}) {
    const session = resolveExtSendSession(chatId);
    const m = appendMessage({
      chatId,
      sessionId: session.id,
      senderKind: 'agent',
      senderId: agentId,
      kind,
      body: { text, ...extraBody },
    });
    notifyExtMessageFinalized(m.id);
    return m;
  }

  function postExtDirect(chatId, agentId, text, trigger = 'none') {
    const session = resolveExtSendSession(chatId);
    const m = appendMessage({
      chatId,
      sessionId: session.id,
      senderKind: 'agent',
      senderId: agentId,
      kind: 'text',
      body: { text, external: { keyId: 'k-test', agentId, trigger } },
    });
    notifyExtMessageFinalized(m.id);
    return m;
  }

  try {
    await apiJson('PUT', '/api/external/settings', {
      enabled: true,
      maxPerChat: 4,
      cooldownSec: 0,
      quotaPer5min: 0,
      msgPerDay: 500,
      allowExtToExtWake: false,
    });

    const hostedA = insertAgent({
      name: '托管A',
      handle: uniqueHandle('hosta'),
      persona: 'B2 验收托管A',
      provider_id: 'mock',
      model_id: 'mock-fast',
    });
    const hostedB = insertAgent({
      name: '托管B',
      handle: uniqueHandle('hostb'),
      persona: 'B2 验收托管B',
      provider_id: 'mock',
      model_id: 'mock-fast',
    });

    const createExtAgent = async (name, prefix) => {
      const handle = uniqueHandle(prefix);
      const aRes = await apiJson('POST', '/api/agents', { name, handle, kind: 'external' });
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
        handle,
        secret: kRes.json.secret,
        auth: { Authorization: `Bearer ${kRes.json.secret}` },
      };
    };

    const extA = await createExtAgent('外部DSH', 'exta');
    const extB = await createExtAgent('外部同伴B', 'extb');
    const extQuota = await createExtAgent('配额探针', 'extq');
    const extRound = await createExtAgent('跨轮探针', 'extr');

    const mainChat = insertChat({
      kind: 'group',
      title: 'B2 主验收群',
      members: ['user:june', hostedA.id, hostedB.id, extA.id, extB.id],
      rules: baseGroupRules(),
    });
    const archivedChat = insertChat({
      kind: 'group',
      title: 'B2 已归档群',
      members: ['user:june', extA.id],
      rules: baseGroupRules(),
    });
    await apiJson('PUT', `/api/chats/${archivedChat.id}`, { archived: true });
    const outsiderChat = insertChat({
      kind: 'group',
      title: 'B2 非成员群',
      members: ['user:june', hostedA.id],
      rules: baseGroupRules(),
    });

    // ================================================================ 1. cursors 参数强校验
    {
      const rMissing = await apiJson('GET', '/api/ext/events/wait', undefined, extA.auth);
      const rEmpty = await apiJson('GET', '/api/ext/events/wait?cursors=', undefined, extA.auth);
      const rNoColon = await apiJson('GET', `/api/ext/events/wait?cursors=${mainChat.id}`, undefined, extA.auth);
      const rNeg = await apiJson('GET', `/api/ext/events/wait?cursors=${mainChat.id}:-1`, undefined, extA.auth);
      const rNan = await apiJson('GET', `/api/ext/events/wait?cursors=${mainChat.id}:abc`, undefined, extA.auth);
      const rDup = await apiJson('GET', `/api/ext/events/wait?cursors=${mainChat.id}:0,${mainChat.id}:1`, undefined, extA.auth);
      const over50 = Array.from({ length: 51 }, (_, i) => `chat_${i}:0`).join(',');
      const rOver = await apiJson('GET', `/api/ext/events/wait?cursors=${over50}`, undefined, extA.auth);

      const all400 = [rMissing, rEmpty, rNoColon, rNeg, rNan, rDup, rOver].every(
        (r) => r.status === 400 && r.json?.error === 'EXT_BAD_CURSORS',
      );
      ok('1. 缺 cursors / 非法 cursors / 重复 / 超 50 群均返 400 EXT_BAD_CURSORS', all400, JSON.stringify({
        statuses: [rMissing, rEmpty, rNoColon, rNeg, rNan, rDup, rOver].map((r) => `${r.status}:${r.json?.error}`),
      }));
    }

    // ================================================================ 2. cursors=init 不改服务端 cursors 表
    {
      postHuman(mainChat.id, 'init 基准消息');
      const cursorBefore = getCursor(mainChat.id, extA.id);
      const rInit = await apiJson('GET', '/api/ext/events/wait?cursors=init', undefined, extA.auth);
      const cursorAfter = getCursor(mainChat.id, extA.id);
      const lc = rInit.json?.latestCursors ?? {};
      const pass =
        rInit.status === 200 &&
        rInit.json?.reason === 'init' &&
        lc[mainChat.id] === maxSeq(mainChat.id) &&
        !(archivedChat.id in lc) &&
        !(outsiderChat.id in lc) &&
        cursorBefore === 0 &&
        cursorAfter === 0 &&
        typeof rInit.json?.serverTime === 'number';
      ok('2. cursors=init 立即返未归档群 latestCursors 且绝不修改服务端 cursors 表', pass, JSON.stringify({
        status: rInit.status,
        reason: rInit.json?.reason,
        mainSeq: lc[mainChat.id],
        hasArchived: archivedChat.id in lc,
        hasOutsider: outsiderChat.id in lc,
        cursorBefore,
        cursorAfter,
      }));
    }

    // ================================================================ 3. 初扫/订阅竞态钩子不漏且去重仅返 1 次
    {
      const startSeq = maxSeq(mainChat.id);
      let injectedMsg = null;
      restoreBeforeScan = setExtEventsBeforeScanHookForTest(async () => {
        if (!injectedMsg) {
          injectedMsg = postHuman(mainChat.id, `@${extA.handle} 竞态窗口注入消息`);
        }
      });
      const rRace = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${mainChat.id}:${startSeq}&wakeOnly=1&timeoutSec=5`,
        undefined,
        extA.auth,
      );
      restoreBeforeScan();
      restoreBeforeScan = null;
      const evs = rRace.json?.events ?? [];
      const matching = evs.filter((e) => e.chatId === mainChat.id && e.seq === injectedMsg?.seq);
      const pass =
        rRace.status === 200 &&
        rRace.json?.reason === 'messages' &&
        evs.length === 1 &&
        matching.length === 1 &&
        rRace.json?.nextCursors?.[mainChat.id] === injectedMsg?.seq;
      ok('3. 初扫/订阅竞态钩子不漏消息且按 (chatId, seq) 去重仅返 1 次', pass, JSON.stringify({
        reason: rRace.json?.reason,
        count: evs.length,
        injectedSeq: injectedMsg?.seq,
        nextCursor: rRace.json?.nextCursors?.[mainChat.id],
      }));
    }

    // ================================================================ 4. 未定稿 streaming 不早漏且 nextCursors 不越过 readCap
    {
      const streamChat = insertChat({
        kind: 'group',
        title: 'B2 流式边界群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      const session = resolveExtSendSession(streamChat.id);
      const m1 = postHuman(streamChat.id, `@${extA.handle} 第一条定稿`);
      const streamingMsg = appendMessage({
        chatId: streamChat.id,
        sessionId: session.id,
        senderKind: 'agent',
        senderId: hostedA.id,
        kind: 'text',
        status: 'streaming',
        body: { text: `@${extA.handle} 正在流式输出中` },
      });
      const m3 = postHuman(streamChat.id, `@${extA.handle} 流式之后的定稿`);
      const rc = readCap(streamChat.id, extA.id);
      const r = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${streamChat.id}:0&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const seqs = (r.json?.events ?? []).map((e) => e.seq);
      const pass =
        r.status === 200 &&
        seqs.includes(m1.seq) &&
        !seqs.includes(streamingMsg.seq) &&
        !seqs.includes(m3.seq) &&
        r.json?.nextCursors?.[streamChat.id] === rc.cap &&
        rc.cap < streamingMsg.seq;
      ok('4. 未定稿 streaming 消息不早漏且 nextCursors 绝不越过 readCap', pass, JSON.stringify({
        seqs,
        streamingSeq: streamingMsg.seq,
        m3Seq: m3.seq,
        rcCap: rc.cap,
        nextCursor: r.json?.nextCursors?.[streamChat.id],
      }));
    }

    // ================================================================ 5. 50 群并发建群，1 条 /events/wait?wakeOnly=1 在 #42 收到人类 @ 立即返回，普通无 @ 不早退
    {
      const ext50 = await createExtAgent('50群监听器', 'ext50');
      const chats50 = [];
      for (let i = 0; i < 50; i++) {
        chats50.push(
          insertChat({
            kind: 'group',
            title: `B2-50群-#${i + 1}`,
            members: ['user:june', ext50.id],
            rules: baseGroupRules(),
          }),
        );
      }
      const cursors50 = chats50.map((c) => `${c.id}:0`).join(',');
      const w = startEventsWait(`cursors=${cursors50}&wakeOnly=1&timeoutSec=15`, ext50.auth);
      await waitUntil(() => getExtPresence(ext50.id).activeWaits === 1, 1500);

      let settledEarly = false;
      w.promise.then(() => {
        settledEarly = true;
      });
      // 向群 #10 发普通无 @ 消息，不得早退
      const plainMsg = postHuman(chats50[9].id, '群10普通闲聊无艾特');
      await sleep(200);
      const stayedOpenAfterPlain = !settledEarly;

      // 向群 #42 发人类 @ 消息，应立即返回
      const t0 = Date.now();
      const targetChat = chats50[41];
      const mentionMsg = postHuman(targetChat.id, `@${ext50.handle} 群42喊你开工`);
      const out = await w.promise;
      const elapsedMs = Date.now() - t0;
      const evs = out.res?.json?.events ?? [];
      const pass =
        stayedOpenAfterPlain &&
        !out.aborted &&
        out.res?.status === 200 &&
        out.res?.json?.reason === 'messages' &&
        evs.length === 1 &&
        evs[0].chatId === targetChat.id &&
        evs[0].seq === mentionMsg.seq &&
        evs[0].wake?.eligible === true &&
        out.res?.json?.nextCursors?.[chats50[9].id] === plainMsg.seq &&
        out.res?.json?.suppressedCount >= 1 &&
        elapsedMs < 2000;
      ok('5. 50 群单连接 /events/wait?wakeOnly=1 普通无 @ 不早退、群 #42 人类 @ 立即返回', pass, JSON.stringify({
        stayedOpenAfterPlain,
        reason: out.res?.json?.reason,
        evCount: evs.length,
        evChat: evs[0]?.chatId === targetChat.id,
        suppressedCount: out.res?.json?.suppressedCount,
        elapsedMs,
      }));
    }

    // ================================================================ 6. 并发挂满 8 条 /wait + /events/wait，第 9 条返 429 EXT_TOO_MANY_WAITS
    {
      const extConc = await createExtAgent('并发探针', 'extc');
      const concChat = insertChat({
        kind: 'group',
        title: 'B2 并发限额群',
        members: ['user:june', extConc.id],
        rules: baseGroupRules(),
      });
      const held = [];
      for (let i = 0; i < 4; i++) {
        held.push(startSingleWait(concChat.id, extConc.auth, 30));
      }
      for (let i = 0; i < 4; i++) {
        held.push(startEventsWait(`cursors=${concChat.id}:0&wakeOnly=1&timeoutSec=30`, extConc.auth));
      }
      const reached8 = await waitUntil(() => getExtPresence(extConc.id).activeWaits === 8, 2000);
      const r9 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${concChat.id}:0&wakeOnly=1&timeoutSec=5`,
        undefined,
        extConc.auth,
      );
      for (const h of held) h.ac.abort();
      await Promise.all(held.map((h) => h.promise));
      const drained0 = await waitUntil(() => getExtPresence(extConc.id).activeWaits === 0, 2000);
      const pass =
        reached8 &&
        r9.status === 429 &&
        r9.json?.error === 'EXT_TOO_MANY_WAITS' &&
        r9.json?.max === 8 &&
        drained0;
      ok('6. 并发挂满 8 条 /wait + /events/wait 成功、第 9 条返 429 EXT_TOO_MANY_WAITS', pass, JSON.stringify({
        reached8,
        r9Status: r9.status,
        r9Body: r9.json,
        drained0,
      }));
    }

    // ================================================================ 7. 连续建立并中途 abort 20 条 /events/wait 后零监听器泄漏且 activeWaits===0
    {
      const extLeak = await createExtAgent('泄漏探针', 'extl');
      const leakChat = insertChat({
        kind: 'group',
        title: 'B2 监听器泄漏验证群',
        members: ['user:june', extLeak.id],
        rules: baseGroupRules(),
      });
      for (let i = 0; i < 20; i++) {
        const w = startEventsWait(`cursors=${leakChat.id}:0&wakeOnly=1&timeoutSec=30`, extLeak.auth);
        await waitUntil(() => getExtPresence(extLeak.id).activeWaits >= 1, 1000);
        w.ac.abort();
        await w.promise;
      }
      const zeroListeners = await waitUntil(() => getExtEventListenerCount() === 0, 2000);
      const zeroWaits = await waitUntil(() => getExtPresence(extLeak.id).activeWaits === 0, 2000);
      ok('7. 连续建立并中途 abort 20 条 /events/wait 后零监听器泄漏且 activeWaits===0', zeroListeners && zeroWaits, JSON.stringify({
        listeners: getExtEventListenerCount(),
        activeWaits: getExtPresence(extLeak.id).activeWaits,
      }));
    }

    // ================================================================ 8. 挂起 timeoutSec=240 期间 online===true；NAT 半开停心跳推进 36s 翻 online===false
    {
      const extNat = await createExtAgent('NAT探针', 'extn');
      const natChat = insertChat({
        kind: 'group',
        title: 'B2 NAT 半开群',
        members: ['user:june', extNat.id],
        rules: baseGroupRules(),
      });
      let fakeNow = Date.now();
      restorePresenceClock = setExtPresenceClockForTest(() => fakeNow);

      const w = startEventsWait(`cursors=${natChat.id}:0&wakeOnly=1&timeoutSec=240`, extNat.auth);
      await waitUntil(() => getExtPresence(extNat.id).activeWaits === 1, 1500);
      const onlineWhileHanging = getExtPresence(extNat.id).online === true;

      // 模拟 NAT 半开：停发 /heartbeat 且不触发 close，时钟推进 36s 巡检
      fakeNow += 36_000;
      const flipped = sweepExtPresence(fakeNow);
      const offlineAfter36s = getExtPresence(extNat.id).online === false;

      w.ac.abort();
      await w.promise;
      await waitUntil(() => getExtPresence(extNat.id).activeWaits === 0, 1500);
      restorePresenceClock();
      restorePresenceClock = null;

      ok('8. timeoutSec=240 期间 online===true；NAT 半开推进 36s 巡检翻 online===false', onlineWhileHanging && flipped >= 1 && offlineAfter36s, JSON.stringify({
        onlineWhileHanging,
        flipped,
        offlineAfter36s,
      }));
    }

    // ================================================================ 9. 连接中止/超时后并发槽位自动释放，新连接可再次准入
    {
      const extSlot = await createExtAgent('槽位探针', 'exts');
      const slotChat = insertChat({
        kind: 'group',
        title: 'B2 槽位释放群',
        members: ['user:june', extSlot.id],
        rules: baseGroupRules(),
      });
      const rTimeout = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${slotChat.id}:0&wakeOnly=1&timeoutSec=1`,
        undefined,
        extSlot.auth,
      );
      const afterTimeoutWaits = getExtPresence(extSlot.id).activeWaits;
      const wAbort = startEventsWait(`cursors=${slotChat.id}:0&wakeOnly=1&timeoutSec=30`, extSlot.auth);
      await waitUntil(() => getExtPresence(extSlot.id).activeWaits === 1, 1500);
      wAbort.ac.abort();
      await wAbort.promise;
      const afterAbortZero = await waitUntil(() => getExtPresence(extSlot.id).activeWaits === 0, 1500);
      const rReenter = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${slotChat.id}:0&wakeOnly=1&timeoutSec=1`,
        undefined,
        extSlot.auth,
      );
      const pass =
        rTimeout.status === 200 &&
        rTimeout.json?.reason === 'timeout' &&
        afterTimeoutWaits === 0 &&
        afterAbortZero &&
        rReenter.status === 200 &&
        getExtPresence(extSlot.id).activeWaits === 0;
      ok('9. 连接中止/超时后并发槽位自动释放，新连接可再次准入', pass, JSON.stringify({
        timeoutReason: rTimeout.json?.reason,
        afterTimeoutWaits,
        afterAbortZero,
        reenterStatus: rReenter.status,
      }));
    }

    // ================================================================ 10, 11, 12. 服务端日写限独立落盘、幂等优先于扣额、跨重启持久
    {
      resetExtMsgQuotaForTest();
      const quotaChat = insertChat({
        kind: 'group',
        title: 'B2 日写限验证群',
        members: ['user:june', extQuota.id],
        rules: baseGroupRules(),
      });
      // 先验证核心函数 consumeExtMsgQuota(limit=3)：3 次成功，第 4 次拒绝
      const qUnitAgent = 'unit-quota-agent';
      const u1 = await consumeExtMsgQuota(qUnitAgent, 3);
      const u2 = await consumeExtMsgQuota(qUnitAgent, 3);
      const u3 = await consumeExtMsgQuota(qUnitAgent, 3);
      const u4 = await consumeExtMsgQuota(qUnitAgent, 3);

      // HTTP 链路：external.msg_per_day 最小配置值为 10，写入 10 条成功、第 11 条返 429 EXT_DAILY_WRITE_LIMIT
      await apiJson('PUT', '/api/external/settings', { msgPerDay: 10 });
      const writeStatuses = [];
      for (let i = 1; i <= 10; i++) {
        const wr = await apiJson(
          'POST',
          `/api/ext/chats/${quotaChat.id}/messages`,
          { text: `日写限消息 #${i}`, trigger: 'none', clientMsgId: `quota-idem-${i}` },
          extQuota.auth,
        );
        writeStatuses.push(wr.status);
      }
      const overRes = await apiJson(
        'POST',
        `/api/ext/chats/${quotaChat.id}/messages`,
        { text: '第11条超限消息', trigger: 'none', clientMsgId: 'quota-idem-11' },
        extQuota.auth,
      );
      const quotaPath = path.join(DATA, 'ext-msg-quota.json');
      const stagingQuotaPath = path.join(DATA, '.ext-staging', 'quota.json');
      const quotaFileExists = fs.existsSync(quotaPath);
      const stagingNotPolluted = !fs.existsSync(stagingQuotaPath);
      const pass10 =
        u1.ok &&
        u2.ok &&
        u3.ok &&
        !u4.ok &&
        u4.limit === 3 &&
        writeStatuses.every((s) => s === 200) &&
        overRes.status === 429 &&
        overRes.json?.error === 'EXT_DAILY_WRITE_LIMIT' &&
        overRes.json?.limit === 10 &&
        quotaFileExists &&
        stagingNotPolluted;
      ok('10. external.msg_per_day 独立落 data/ext-msg-quota.json（不污染 staging）超限返 429 EXT_DAILY_WRITE_LIMIT', pass10, JSON.stringify({
        unitLimit3: [u1.ok, u2.ok, u3.ok, u4.ok],
        httpOver: `${overRes.status}:${overRes.json?.error}`,
        quotaFileExists,
        stagingNotPolluted,
      }));

      // 11. 额度用尽后，同 clientMsgId 幂等重放先于扣额返回 200
      const replayRes = await apiJson(
        'POST',
        `/api/ext/chats/${quotaChat.id}/messages`,
        { text: '日写限消息 #10', trigger: 'none', clientMsgId: 'quota-idem-10' },
        extQuota.auth,
      );
      const usedAfterReplay = getExtMsgQuotaUsed(extQuota.id);
      const pass11 =
        replayRes.status === 200 &&
        replayRes.json?.deduped === true &&
        usedAfterReplay === 10;
      ok('11. 同 clientMsgId 幂等重放先于扣额返回 200（额度用尽后仍可幂等回放）', pass11, JSON.stringify({
        status: replayRes.status,
        deduped: replayRes.json?.deduped,
        usedAfterReplay,
      }));

      // 12. 跨重启持久性：新建独立 Fastify 实例重读磁盘配额文件后仍返 429 EXT_DAILY_WRITE_LIMIT
      const extraPort = await freePort();
      extraApp = buildFastify(extraPort);
      registerRoutes(extraApp, { version: '1.18.0-restart-test' });
      await extraApp.listen({ port: extraPort, host: '127.0.0.1' });
      const restartOver = await apiJson(
        'POST',
        `/api/ext/chats/${quotaChat.id}/messages`,
        { text: '重启后超限消息', trigger: 'none', clientMsgId: 'quota-idem-after-restart' },
        extQuota.auth,
        undefined,
        `http://127.0.0.1:${extraPort}`,
      );
      await extraApp.close();
      extraApp = null;
      const pass12 =
        restartOver.status === 429 &&
        restartOver.json?.error === 'EXT_DAILY_WRITE_LIMIT' &&
        restartOver.json?.limit === 10;
      ok('12. 跨重启持久性：重读磁盘配额文件后新写入仍返 429 EXT_DAILY_WRITE_LIMIT', pass12, JSON.stringify({
        status: restartOver.status,
        body: restartOver.json,
      }));

      // 恢复日写限默认 500
      await apiJson('PUT', '/api/external/settings', { msgPerDay: 500 });
    }

    // ================================================================ 13 & 14. ownProse 剥离引用块/代码块 & 正文阴性对照
    {
      const proseChat = insertChat({
        kind: 'group',
        title: 'B2 ownProse 验收群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      const mQuote = postHuman(proseChat.id, `> @${extA.handle} 这是引用内容\n普通正文不含艾特`);
      const mCode = postHuman(proseChat.id, `\`\`\`\n@${extA.handle} 代码块内艾特\n\`\`\`\n正文不含艾特`);
      const rSup = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${proseChat.id}:0&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evQuote = (rSup.json?.events ?? []).find((e) => e.seq === mQuote.seq);
      const evCode = (rSup.json?.events ?? []).find((e) => e.seq === mCode.seq);
      const pass13 =
        rSup.status === 200 &&
        evQuote?.mentionsMe !== true &&
        evQuote?.wake?.eligible === false &&
        evQuote?.wake?.suppressReason === 'not_mentioned' &&
        evCode?.mentionsMe !== true &&
        evCode?.wake?.eligible === false &&
        evCode?.wake?.suppressReason === 'not_mentioned';
      ok('13. ownProse 剥离 > @外部 引用块与围栏代码块（mentionsMe!==true 且不唤醒）', pass13, JSON.stringify({
        quote: { mentionsMe: evQuote?.mentionsMe, wake: evQuote?.wake },
        code: { mentionsMe: evCode?.mentionsMe, wake: evCode?.wake },
      }));

      const seqBeforeReal = maxSeq(proseChat.id);
      const mReal = postHuman(proseChat.id, `> 引用行\n正文区正式 @${extA.handle} 请处理`);
      const rReal = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${proseChat.id}:${seqBeforeReal}&wakeOnly=1&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evReal = (rReal.json?.events ?? []).find((e) => e.seq === mReal.seq);
      const pass14 =
        rReal.status === 200 &&
        rReal.json?.reason === 'messages' &&
        evReal?.mentionsMe === true &&
        evReal?.wake?.eligible === true;
      ok('14. 阴性对照：正文区 @外部 返回 mentionsMe===true 并正常唤醒', pass14, JSON.stringify({
        reason: rReal.json?.reason,
        mentionsMe: evReal?.mentionsMe,
        wake: evReal?.wake,
      }));
    }

    // ================================================================ 15, 16, 17. countAgentHopsSinceUser 说话人段计数
    {
      // 15. 人类 -> A(正文) + A(send_file) 计 1
      const c15 = insertChat({
        kind: 'group',
        title: 'B2 跳数15',
        members: ['user:june', hostedA.id, hostedB.id, extA.id],
        rules: baseGroupRules(),
      });
      const s15 = resolveExtSendSession(c15.id);
      const u15 = postHuman(c15.id, '帮我处理文件');
      postHosted(c15.id, hostedA.id, '我先说一段正文');
      const f15 = postHosted(c15.id, hostedA.id, `@${extA.handle} 附件已发`, 'file');
      const h15 = countAgentHopsSinceUser(c15.id, s15.id, f15.seq);
      ok('15. countAgentHopsSinceUser：人类 → A(正文) + A(send_file) 计 1', h15.hasUserAnchor === true && h15.anchorSeq === u15.seq && h15.agentHopsSinceUser === 1, JSON.stringify(h15));

      // 16. 人类 -> A -> B 计 2
      const c16 = insertChat({
        kind: 'group',
        title: 'B2 跳数16',
        members: ['user:june', hostedA.id, hostedB.id, extA.id],
        rules: baseGroupRules(),
      });
      const s16 = resolveExtSendSession(c16.id);
      const u16 = postHuman(c16.id, '请讨论');
      postHosted(c16.id, hostedA.id, 'A 的意见');
      const b16 = postHosted(c16.id, hostedB.id, `@${extA.handle} B 的意见`);
      const h16 = countAgentHopsSinceUser(c16.id, s16.id, b16.seq);
      ok('16. countAgentHopsSinceUser：人类 → A → B 计 2', h16.hasUserAnchor === true && h16.anchorSeq === u16.seq && h16.agentHopsSinceUser === 2, JSON.stringify(h16));

      // 17. 人类 -> A -> DSH -> A 计 3
      const c17 = insertChat({
        kind: 'group',
        title: 'B2 跳数17',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      const s17 = resolveExtSendSession(c17.id);
      const u17 = postHuman(c17.id, '开始三跳');
      postHosted(c17.id, hostedA.id, `@${extA.handle} 第1跳`);
      postExtDirect(c17.id, extA.id, 'DSH 第2跳');
      const a2 = postHosted(c17.id, hostedA.id, `@${extA.handle} 第3跳`);
      const h17 = countAgentHopsSinceUser(c17.id, s17.id, a2.seq);
      ok('17. countAgentHopsSinceUser：人类 → A → DSH → A 计 3', h17.hasUserAnchor === true && h17.anchorSeq === u17.seq && h17.agentHopsSinceUser === 3, JSON.stringify(h17));
    }

    // ================================================================ 18. 无人类锚点新建群内托管 @外部 返 no_user_anchor
    {
      const noAnchorChat = insertChat({
        kind: 'group',
        title: 'B2 无锚点群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      const m = postHosted(noAnchorChat.id, hostedA.id, `@${extA.handle} 无人类锚点测试`);
      const r = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${noAnchorChat.id}:0&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev = (r.json?.events ?? []).find((e) => e.seq === m.seq);
      const pass =
        ev?.wake?.hasUserAnchor === false &&
        ev?.wake?.eligible === false &&
        ev?.wake?.suppressReason === 'no_user_anchor';
      ok('18. 无人类锚点新建群内托管 @外部 返 hasUserAnchor=false, suppressReason=no_user_anchor', pass, JSON.stringify(ev?.wake));
    }

    // ================================================================ 19. 自 @ 恒返 eligible=false, suppressReason='self'
    {
      const selfChat = insertChat({
        kind: 'group',
        title: 'B2 自艾特群',
        members: ['user:june', extA.id],
        rules: baseGroupRules(),
      });
      postHuman(selfChat.id, '人类锚点');
      const cur = maxSeq(selfChat.id);
      const mSelf = postExtDirect(selfChat.id, extA.id, `@${extA.handle} 我艾特我自己`);
      const r = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${selfChat.id}:${cur}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev = (r.json?.events ?? []).find((e) => e.seq === mSelf.seq);
      const pass = ev?.wake?.eligible === false && ev?.wake?.suppressReason === 'self';
      ok('19. 自 @ 恒返 eligible=false, suppressReason=self', pass, JSON.stringify(ev?.wake));
    }

    // ================================================================ 20, 21, 22. 外部↔外部互 @ 双闸默认关 / 开启放行 / 开启后仍受硬闸压制
    {
      // 20. 默认 allow_ext_to_ext_wake=false
      await apiJson('PUT', '/api/external/settings', { allowExtToExtWake: false });
      const e2eChat = insertChat({
        kind: 'group',
        title: 'B2 外部互艾特群',
        members: ['user:june', extA.id, extB.id],
        rules: baseGroupRules(),
      });
      postHuman(e2eChat.id, '人类锚点');
      const cur20 = maxSeq(e2eChat.id);
      const m20 = postExtDirect(e2eChat.id, extB.id, `@${extA.handle} 外部B喊外部A（默认关）`);
      const r20 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${e2eChat.id}:${cur20}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev20 = (r20.json?.events ?? []).find((e) => e.seq === m20.seq);
      ok(
        '20. 默认 external.allow_ext_to_ext_wake=false 时外部↔外部互 @ 返 external_agent_disabled',
        ev20?.wake?.eligible === false && ev20?.wake?.suppressReason === 'external_agent_disabled' && ev20?.wake?.senderScope === 'external_agent',
        JSON.stringify(ev20?.wake),
      );

      // 21. 开启 allow_ext_to_ext_wake=true 后有人类锚点且 hops<=3 放行
      await apiJson('PUT', '/api/external/settings', { allowExtToExtWake: true });
      const cur21 = maxSeq(e2eChat.id);
      const m21 = postExtDirect(e2eChat.id, extB.id, `@${extA.handle} 外部B喊外部A（已开闸）`);
      const r21 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${e2eChat.id}:${cur21}&wakeOnly=1&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev21 = (r21.json?.events ?? []).find((e) => e.seq === m21.seq);
      ok(
        '21. 开启 allow_ext_to_ext_wake=true 后有人类锚点且 hops<=3 的外部↔外部 @ 放行 eligible=true',
        ev21?.wake?.eligible === true && ev21?.wake?.senderScope === 'external_agent',
        JSON.stringify(ev21?.wake),
      );

      // 22. 开启 allow_ext_to_ext_wake=true 后无人类锚点 / hops>3 / chatSafeMode 仍被硬闸压制
      // (a) 无人类锚点
      const e2eNoAnchor = insertChat({
        kind: 'group',
        title: 'B2 外部互艾特无锚点',
        members: ['user:june', extA.id, extB.id],
        rules: baseGroupRules(),
      });
      const m22a = postExtDirect(e2eNoAnchor.id, extB.id, `@${extA.handle} 无锚点外部互艾特`);
      const r22a = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${e2eNoAnchor.id}:0&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev22a = (r22a.json?.events ?? []).find((e) => e.seq === m22a.seq);

      // (b) hops > 3
      const e2eHops = insertChat({
        kind: 'group',
        title: 'B2 外部互艾特超跳',
        members: ['user:june', hostedA.id, extA.id, extB.id],
        rules: baseGroupRules(),
      });
      postHuman(e2eHops.id, '锚点');
      postHosted(e2eHops.id, hostedA.id, 'hop1');
      postExtDirect(e2eHops.id, extA.id, 'hop2');
      postHosted(e2eHops.id, hostedA.id, 'hop3');
      const cur22b = maxSeq(e2eHops.id);
      const m22b = postExtDirect(e2eHops.id, extB.id, `@${extA.handle} hop4 超限`);
      const r22b = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${e2eHops.id}:${cur22b}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev22b = (r22b.json?.events ?? []).find((e) => e.seq === m22b.seq);

      // (c) chatSafeMode
      const e2eSafe = insertChat({
        kind: 'group',
        title: 'B2 外部互艾特安全模式',
        members: ['user:june', extA.id, extB.id],
        rules: baseGroupRules({ safe_mode: true }),
      });
      postHuman(e2eSafe.id, '锚点');
      const cur22c = maxSeq(e2eSafe.id);
      const m22c = postExtDirect(e2eSafe.id, extB.id, `@${extA.handle} 安全模式外部互艾特`);
      const r22c = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${e2eSafe.id}:${cur22c}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev22c = (r22c.json?.events ?? []).find((e) => e.seq === m22c.seq);

      const pass22 =
        ev22a?.wake?.eligible === false &&
        ev22a?.wake?.suppressReason === 'no_user_anchor' &&
        ev22b?.wake?.eligible === false &&
        ev22b?.wake?.suppressReason === 'hop_limit' &&
        ev22c?.wake?.eligible === false &&
        ev22c?.wake?.suppressReason === 'chat_safe_mode';
      ok('22. 开启 allow_ext_to_ext_wake=true 后无人类锚点 / hops>3 / chatSafeMode 仍被硬闸压制', pass22, JSON.stringify({
        noAnchor: ev22a?.wake?.suppressReason,
        hopLimit: ev22b?.wake?.suppressReason,
        safeMode: ev22c?.wake?.suppressReason,
      }));
      await apiJson('PUT', '/api/external/settings', { allowExtToExtWake: false });
    }

    // ================================================================ 23. chatSafeMode=true 压制托管 @ 但放行人类 @
    {
      const safeChat = insertChat({
        kind: 'group',
        title: 'B2 安全模式差异化群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules({ safe_mode: true }),
      });
      const mHuman = postHuman(safeChat.id, `@${extA.handle} 人类在安全模式下喊你`);
      const mHosted = postHosted(safeChat.id, hostedA.id, `@${extA.handle} 托管在安全模式下喊你`);
      const r = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${safeChat.id}:0&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evHuman = (r.json?.events ?? []).find((e) => e.seq === mHuman.seq);
      const evHosted = (r.json?.events ?? []).find((e) => e.seq === mHosted.seq);
      const pass =
        evHuman?.wake?.eligible === true &&
        evHuman?.wake?.chatSafeMode === true &&
        evHosted?.wake?.eligible === false &&
        evHosted?.wake?.suppressReason === 'chat_safe_mode';
      ok('23. chatSafeMode=true 压制托管 @（chat_safe_mode）但放行人类 @', pass, JSON.stringify({
        human: evHuman?.wake,
        hosted: evHosted?.wake,
      }));
    }

    // ================================================================ 24. 跨轮 trigger:'round' 连续 ping-pong 在 agentHopsSinceUser > 3 必被 hop_limit 截停
    {
      const ppChat = insertChat({
        kind: 'group',
        title: 'B2 Ping-Pong 熔断群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      postHuman(ppChat.id, '人类起点');
      // 1: A -> 2: DSH(trigger:round) -> 3: A(@DSH, eligible) -> 4: DSH(trigger:round) -> 5: A(@DSH, hop_limit)
      postHosted(ppChat.id, hostedA.id, `@${extA.handle} 回合1`);
      postExtDirect(ppChat.id, extA.id, 'DSH 回写1', 'round');
      const curBeforeHop3 = maxSeq(ppChat.id);
      const mHop3 = postHosted(ppChat.id, hostedA.id, `@${extA.handle} 回合2（第3跳）`);
      const rHop3 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${ppChat.id}:${curBeforeHop3}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evHop3 = (rHop3.json?.events ?? []).find((e) => e.seq === mHop3.seq);

      postExtDirect(ppChat.id, extA.id, 'DSH 回写2', 'round');
      const curBeforeHop5 = maxSeq(ppChat.id);
      const mHop5 = postHosted(ppChat.id, hostedA.id, `@${extA.handle} 回合3（第5跳应截停）`);
      const rHop5 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${ppChat.id}:${curBeforeHop5}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evHop5 = (rHop5.json?.events ?? []).find((e) => e.seq === mHop5.seq);
      const pass =
        evHop3?.wake?.eligible === true &&
        evHop3?.wake?.agentHopsSinceUser === 3 &&
        evHop5?.wake?.eligible === false &&
        evHop5?.wake?.agentHopsSinceUser === 5 &&
        evHop5?.wake?.suppressReason === 'hop_limit';
      ok('24. 跨轮 trigger:round 连续 ping-pong 在 agentHopsSinceUser > 3 必被 hop_limit 截停', pass, JSON.stringify({
        hop3: evHop3?.wake,
        hop5: evHop5?.wake,
      }));
    }

    // ================================================================ 25 & 26. 有锚点跨轮硬闸（6 轮降级/429）与 5 轮/无锚点评审群零误伤
    {
      // 25. 有锚点群 6 轮之后：POST /messages(trigger:'round') 降级 'none'（正常落库），POST /round 返 429 EXT_ROUND_LIMIT
      const roundChat = insertChat({
        kind: 'group',
        title: 'B2 有锚点跨轮硬闸群',
        members: ['user:june', hostedA.id, extRound.id],
        rules: baseGroupRules({ speak_policy: 'pooled' }),
      });
      postHuman(roundChat.id, '人类锚点：开启评审');
      // 构造 6 条已有 trigger:'round' 外部记录（达到 SERVER_MAX_EXT_ROUNDS_SINCE_USER = 6）
      for (let i = 1; i <= SERVER_MAX_EXT_ROUNDS_SINCE_USER; i++) {
        postExtDirect(roundChat.id, extRound.id, `评审第${i}轮`, 'round');
      }
      const seqBefore7 = maxSeq(roundChat.id);
      const rMsg7 = await apiJson(
        'POST',
        `/api/ext/chats/${roundChat.id}/messages`,
        { text: '第7轮尝试拉轮（应降级 none 但正常落库）', trigger: 'round' },
        extRound.auth,
      );
      const rRound7 = await apiJson(
        'POST',
        `/api/ext/chats/${roundChat.id}/round`,
        { reason: '第7轮尝试 /round' },
        extRound.auth,
      );
      const savedRow = getDb()
        .prepare('SELECT body_json FROM messages WHERE id = ?')
        .get(rMsg7.json?.message?.id);
      const savedBody = savedRow ? JSON.parse(savedRow.body_json) : null;
      const pass25 =
        rMsg7.status === 200 &&
        rMsg7.json?.message?.seq > seqBefore7 &&
        rMsg7.json?.message?.text === '第7轮尝试拉轮（应降级 none 但正常落库）' &&
        savedBody?.external?.trigger === 'none' &&
        rMsg7.json?.trigger?.started === false &&
        rMsg7.json?.trigger?.downgraded === true &&
        rMsg7.json?.trigger?.reason === 'ext_round_limit' &&
        rRound7.status === 429 &&
        rRound7.json?.error === 'EXT_ROUND_LIMIT' &&
        rRound7.json?.limit === SERVER_MAX_EXT_ROUNDS_SINCE_USER;
      ok('25. 有锚点群 externalRoundsSinceUser>=6 时 POST /messages 降级 none（正常落库）且 POST /round 返 429 EXT_ROUND_LIMIT', pass25, JSON.stringify({
        msgStatus: rMsg7.status,
        msgTrigger: rMsg7.json?.trigger,
        savedExtTrigger: savedBody?.external?.trigger,
        roundStatus: rRound7.status,
        roundBody: rRound7.json,
      }));

      // 26. 有锚点 5 轮评审（<6）与无人类锚点新建群（即使 >=6 轮）均不被误伤
      const review5Chat = insertChat({
        kind: 'group',
        title: 'B2 有锚点5轮评审群',
        members: ['user:june', hostedA.id, extRound.id],
        rules: baseGroupRules({ speak_policy: 'mention' }),
      });
      postHuman(review5Chat.id, '人类锚点');
      for (let i = 1; i <= 5; i++) {
        postExtDirect(review5Chat.id, extRound.id, `前5轮 #${i}`, 'round');
      }
      // 第 6 次（externalRoundsSinceUser === 5 < 6）不应被 ext_round_limit 拦截
      const r5Msg = await apiJson(
        'POST',
        `/api/ext/chats/${review5Chat.id}/messages`,
        { text: '第6次开轮（当前仅5轮，不触发降级）', trigger: 'round' },
        extRound.auth,
      );

      // 无人类锚点群：即使已有 7 条 trigger:'round'，POST /messages(trigger:'round') 与 POST /round 均不被拦截
      const noAnchorRoundChat = insertChat({
        kind: 'group',
        title: 'B2 无锚点评审群',
        members: ['user:june', hostedA.id, extRound.id],
        rules: baseGroupRules({ speak_policy: 'mention' }),
      });
      for (let i = 1; i <= 7; i++) {
        postExtDirect(noAnchorRoundChat.id, extRound.id, `无锚点第${i}轮`, 'round');
      }
      const rNoAnchorMsg = await apiJson(
        'POST',
        `/api/ext/chats/${noAnchorRoundChat.id}/messages`,
        { text: '无锚点第8轮消息', trigger: 'round' },
        extRound.auth,
      );
      const rNoAnchorRound = await apiJson(
        'POST',
        `/api/ext/chats/${noAnchorRoundChat.id}/round`,
        { reason: '无锚点 /round' },
        extRound.auth,
      );
      const pass26 =
        r5Msg.status === 200 &&
        r5Msg.json?.trigger?.reason !== 'ext_round_limit' &&
        r5Msg.json?.trigger?.downgraded !== true &&
        rNoAnchorMsg.status === 200 &&
        rNoAnchorMsg.json?.trigger?.reason !== 'ext_round_limit' &&
        rNoAnchorMsg.json?.trigger?.downgraded !== true &&
        rNoAnchorRound.status === 200 &&
        rNoAnchorRound.json?.error !== 'EXT_ROUND_LIMIT';
      ok('26. 有锚点 5 轮评审与无人类锚点新建群 POST /messages(round) 与 POST /round 均不被误伤', pass26, JSON.stringify({
        r5Reason: r5Msg.json?.trigger?.reason,
        noAnchorMsgReason: rNoAnchorMsg.json?.trigger?.reason,
        noAnchorRoundStatus: rNoAnchorRound.status,
        noAnchorRoundReason: rNoAnchorRound.json?.reason,
      }));
    }

    // ================================================================ 27. 同 (chatId, viewerId) 60s 内第 6 次 agent 来源唤醒触发 agent_rate_limit
    {
      resetExtWakeForTest();
      let wakeNow = 1_700_000_000_000;
      restoreWakeClock = setExtWakeClockForTest(() => wakeNow);

      const rlChat = insertChat({
        kind: 'group',
        title: 'B2 60s 频率闸群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      postHuman(rlChat.id, '锚点');
      const curStart = maxSeq(rlChat.id);
      const hostedMsgs = [];
      for (let i = 1; i <= 6; i++) {
        hostedMsgs.push(postHosted(rlChat.id, hostedA.id, `@${extA.handle} 频率测试 #${i}`));
      }
      const r6 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${rlChat.id}:${curStart}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evs = (r6.json?.events ?? []).filter((e) => hostedMsgs.some((m) => m.seq === e.seq));
      const first5Ok = evs.slice(0, 5).every((e) => e.wake?.eligible === true);
      const sixthLimited = evs[5]?.wake?.eligible === false && evs[5]?.wake?.suppressReason === 'agent_rate_limit';

      // 时钟推进 61s 后恢复放行
      wakeNow += 61_000;
      const curAfter = maxSeq(rlChat.id);
      const m7 = postHosted(rlChat.id, hostedA.id, `@${extA.handle} 61秒后恢复`);
      const r7 = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${rlChat.id}:${curAfter}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const ev7 = (r7.json?.events ?? []).find((e) => e.seq === m7.seq);

      restoreWakeClock();
      restoreWakeClock = null;
      ok('27. 同 (chatId, viewerId) 60s 内第 6 次 agent 唤醒触发 agent_rate_limit，过窗恢复', first5Ok && sixthLimited && ev7?.wake?.eligible === true, JSON.stringify({
        first5Ok,
        sixth: evs[5]?.wake,
        afterWindow: ev7?.wake,
      }));
    }

    // ================================================================ 28. wakeOnly=1 压制推游标 + [pass] / 早退 error / 撤回 deleted=1 / 幂等不重推 / 删群归档 removedChats
    {
      const edgeChat = insertChat({
        kind: 'group',
        title: 'B2 综合边界群',
        members: ['user:june', hostedA.id, extA.id],
        rules: baseGroupRules(),
      });
      const session = resolveExtSendSession(edgeChat.id);

      // (a) wakeOnly=1 压制事件不出队但 nextCursors 越过 seq 且返回 suppressedCount > 0
      const mSup = postHuman(edgeChat.id, '无艾特压制消息');
      const rSup = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${edgeChat.id}:0&wakeOnly=1&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const okSup =
        rSup.status === 200 &&
        rSup.json?.reason === 'suppressed' &&
        (rSup.json?.events ?? []).length === 0 &&
        rSup.json?.nextCursors?.[edgeChat.id] === mSup.seq &&
        rSup.json?.suppressedCount === 1;

      // (b) [pass] 不误推
      const passEvents = [];
      const offPass = onExtEvent((ev) => {
        if (ev.type === 'message_final' && ev.chatId === edgeChat.id) passEvents.push(ev);
      });
      const passMsg = appendMessage({
        chatId: edgeChat.id,
        sessionId: session.id,
        senderKind: 'agent',
        senderId: hostedA.id,
        kind: 'text',
        status: 'done',
        body: { text: '[pass]' },
      });
      changeMessageKind(passMsg.id, 'pass');
      const passNotified = notifyExtMessageFinalized(passMsg.id);
      offPass();
      const okPass = passNotified === false && !passEvents.some((e) => e.msgId === passMsg.id);

      // (c) 早退 error 在 updateMessageBody 后定稿
      const curBeforeErr = maxSeq(edgeChat.id);
      const errMsg = appendMessage({
        chatId: edgeChat.id,
        sessionId: session.id,
        senderKind: 'agent',
        senderId: hostedA.id,
        kind: 'text',
        status: 'queued',
        body: { text: '' },
      });
      updateMessageStatus(errMsg.id, 'error');
      updateMessageBody(errMsg.id, { text: `（这轮没跑起来：@${extA.handle} 缺少 key）` }, null);
      const errNotified = notifyExtMessageFinalized(errMsg.id);
      const rErr = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${edgeChat.id}:${curBeforeErr}&wakeOnly=0&timeoutSec=2`,
        undefined,
        extA.auth,
      );
      const evErr = (rErr.json?.events ?? []).find((e) => e.id === errMsg.id);
      const okErr = errNotified === true && evErr?.status === 'error' && String(evErr?.text ?? '').includes('缺少 key');

      // (d) 等待窗内撤回 deleted=1 不出队
      const curBeforeDel = maxSeq(edgeChat.id);
      let deletedMsg = null;
      restoreBeforeScan = setExtEventsBeforeScanHookForTest(async () => {
        if (!deletedMsg) {
          deletedMsg = postHuman(edgeChat.id, `@${extA.handle} 马上被撤回`);
          recallMessage(deletedMsg.id);
        }
      });
      const rDel = await apiJson(
        'GET',
        `/api/ext/events/wait?cursors=${edgeChat.id}:${curBeforeDel}&wakeOnly=0&timeoutSec=1`,
        undefined,
        extA.auth,
      );
      restoreBeforeScan();
      restoreBeforeScan = null;
      const okDel = !(rDel.json?.events ?? []).some((e) => e.id === deletedMsg?.id);

      // (e) 外部幂等重放不重推 message_final
      let extPushCount = 0;
      const offIdem = onExtEvent((ev) => {
        if (ev.type === 'message_final' && ev.chatId === edgeChat.id) extPushCount += 1;
      });
      const w1 = await apiJson(
        'POST',
        `/api/ext/chats/${edgeChat.id}/messages`,
        { text: '幂等首次发送', trigger: 'none', clientMsgId: 'edge-idem-1' },
        extA.auth,
      );
      const w2 = await apiJson(
        'POST',
        `/api/ext/chats/${edgeChat.id}/messages`,
        { text: '幂等首次发送', trigger: 'none', clientMsgId: 'edge-idem-1' },
        extA.auth,
      );
      offIdem();
      const okIdem = w1.status === 200 && w2.status === 200 && w2.json?.deduped === true && extPushCount === 1;

      // (f) 删群 / 归档返回 removedChats
      const chatToArchive = insertChat({
        kind: 'group',
        title: 'B2 归档唤醒群',
        members: ['user:june', extA.id],
        rules: baseGroupRules(),
      });
      const chatToDelete = insertChat({
        kind: 'group',
        title: 'B2 删群唤醒群',
        members: ['user:june', extA.id],
        rules: baseGroupRules(),
      });
      const wArch = startEventsWait(`cursors=${chatToArchive.id}:0&wakeOnly=1&timeoutSec=10`, extA.auth);
      await waitUntil(() => getExtPresence(extA.id).activeWaits >= 1, 1500);
      await apiJson('PUT', `/api/chats/${chatToArchive.id}`, { archived: true });
      const resArch = await wArch.promise;

      const wDelChat = startEventsWait(`cursors=${chatToDelete.id}:0&wakeOnly=1&timeoutSec=10`, extA.auth);
      await waitUntil(() => getExtPresence(extA.id).activeWaits >= 1, 1500);
      await apiJson('DELETE', `/api/chats/${chatToDelete.id}`);
      const resDelChat = await wDelChat.promise;

      const okRemoved =
        resArch.res?.status === 200 &&
        resArch.res?.json?.reason === 'removed' &&
        (resArch.res?.json?.removedChats ?? []).includes(chatToArchive.id) &&
        resDelChat.res?.status === 200 &&
        resDelChat.res?.json?.reason === 'removed' &&
        (resDelChat.res?.json?.removedChats ?? []).includes(chatToDelete.id);

      const pass28 = okSup && okPass && okErr && okDel && okIdem && okRemoved;
      ok('28. wakeOnly=1 压制推游标 + [pass] 不误推 / 早退 error / 撤回不出队 / 幂等不重推 / 删群归档 removedChats', pass28, JSON.stringify({
        okSup,
        okPass,
        okErr,
        okDel,
        okIdem,
        okRemoved,
      }));
    }
  } finally {
    if (typeof restoreBeforeScan === 'function') restoreBeforeScan();
    if (typeof restorePresenceClock === 'function') restorePresenceClock();
    if (typeof restoreWakeClock === 'function') restoreWakeClock();
    for (const ac of [...activeControllers]) {
      try {
        ac.abort();
      } catch {
        /* ignore */
      }
    }
    try {
      resetExtEventsForTest();
      resetExtPresenceForTest();
      resetExtWakeForTest();
      resetExtMsgQuotaForTest();
    } catch {
      /* ignore */
    }
    if (extraApp) {
      try {
        extraApp.server.closeAllConnections?.();
        await extraApp.close();
      } catch {
        /* ignore */
      }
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
