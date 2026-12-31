import './lib/isolate.mjs';
// v1.22.7 专项验收 · 群聊节奏与规则简化（#5 快捷轮数 / #6 讨论进度提示 / #7 群规则预设与折叠 / D2 / D5）
// 对照 docs/plans/PLAN-20261231-group-rhythm-v1227.md v5 §5.1 T1~T9 + D5
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1227-group-rhythm.mjs

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `v1227-group-rhythm-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.PODCHAT_TEST = '1';
process.env.PODCHAT_MOCK_CHUNK_MS = '0';
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 260)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flushMicrotasks = async (n = 6) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
      .join('\n');
  }
  return '';
}

function countNeedleInMessages(messages, needle) {
  let count = 0;
  for (const m of messages ?? []) {
    const txt = extractMessageText(m?.content);
    let idx = 0;
    while (needle && (idx = txt.indexOf(needle, idx)) !== -1) {
      count++;
      idx += needle.length;
    }
  }
  return count;
}

// ---------------------------------------------------------------- Imports
const {
  readDiscussionRounds,
  isChainZeroBlocked,
  isCustomDiscussionCombo,
  buildDiscussionRoundsPatch,
  buildSwitchToPooledPatch,
  applyRulePreset,
  detectRulePreset,
  reconcileDirtyKeysWithGuard,
  createRhythmQueue,
  compareRulesVersion,
  applyIncomingChatRules,
  createBootstrapGuard,
  mergeBootstrapChats,
} = await import('../apps/web/src/lib/groupRules.ts');

const { computeMaxSubRounds, HARD_MAX_SUBROUNDS, normalizeRules } = await import(
  '../apps/server/src/core/brakes.ts'
);
const { formatDiscussionProgress, assemble } = await import('../apps/server/src/core/context.ts');
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { seedIfEmpty } = await import('../apps/server/src/core/seed.ts');
const repo = await import('../apps/server/src/core/repo.ts');

ensureDirs();
migrate();
repo.initRulesEpoch();
await setPassphrase('v1227-accept-pass');
await seedIfEmpty();

// ---------------------------------------------------------------- Fake OpenAI-compat endpoint
const fakeOaiPort = await freePort(15321);
const capturedPrompts = [];
const plannedReplies = [];

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fakeOai = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o-rhythm' }] }));
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      /* ignore */
    }
    capturedPrompts.push(body);
    const plan = plannedReplies.shift() ?? { text: `回复-${capturedPrompts.length}` };
    if (plan.status && plan.status >= 400) {
      res.writeHead(plan.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: plan.error ?? 'forced test error' } }));
      return;
    }
    const text = String(plan.text ?? '收到');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const part of text.match(/[\s\S]{1,12}/g) ?? ['']) {
      sse(res, { model: body.model ?? 'gpt-4o-rhythm', choices: [{ index: 0, delta: { content: part } }] });
    }
    sse(res, { model: body.model ?? 'gpt-4o-rhythm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: body.model ?? 'gpt-4o-rhythm', choices: [], usage: { prompt_tokens: 80, completion_tokens: 16 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => fakeOai.listen(fakeOaiPort, '127.0.0.1', r));

// ---------------------------------------------------------------- Local Fastify server
const apiPort = await freePort(15320);
const BASE = `http://127.0.0.1:${apiPort}`;
const app = await buildFastify();
registerRoutes(app, { port: apiPort, version: '1.22.7-test' });
await app.listen({ port: apiPort, host: '127.0.0.1' });

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null && !init?.headers
      ? { headers: { 'Content-Type': 'application/json' } }
      : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitIdle(chatId, timeout = 15000) {
  const t0 = Date.now();
  let quietSince = 0;
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=80&read=0`);
    const msgs = r.body?.messages ?? [];
    const busy = msgs.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince >= 250) return msgs;
    } else {
      quietSince = 0;
    }
    await sleep(80);
  }
  return [];
}

function mkBaseRules(overrides = {}) {
  return {
    speak_policy: 'pooled',
    mention_mode: 'exclusive',
    pool_window: 10,
    pool_size: 2,
    pool_mode: 'once',
    max_speakers_per_round: 5,
    max_speaks_per_agent: 1,
    agent_can_pass: true,
    gate_mode: 'llm',
    min_speakers: 0,
    auto_continue: true,
    max_agent_chain: 2,
    maxAutoTurns: 3,
    poolBudget: 2,
    cooldown_seconds: 30,
    cooldown_max: 2,
    cooldown_scope: 'continue',
    budget_max_tokens: 0,
    budget_max_cost: 0,
    rules_mode: 'custom',
    safe_mode: false,
    ...overrides,
  };
}

function mkChat(overrides = {}) {
  return {
    id: overrides.id ?? 'chat-1',
    kind: overrides.kind ?? 'group',
    title: overrides.title ?? '默认群名',
    members: overrides.members ?? ['a1', 'a2'],
    rules: mkBaseRules(overrides.rules),
    rulesEpoch: overrides.rulesEpoch,
    rulesRev: overrides.rulesRev,
    archived: 0,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
    ...(overrides.rules ? { rules: mkBaseRules(overrides.rules) } : {}),
  };
}

console.log('\n=== v1.22.7 专项验收（群聊节奏与规则简化 T1~T9 + D5）===\n');

try {
  // ================================================================ T1
  console.log('--- T1. #5/#7 生效上限与轮数纯函数 ---');
  {
    const rMention = readDiscussionRounds({ speak_policy: 'mention', auto_continue: true, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 2 });
    const rAutoOff = readDiscussionRounds({ speak_policy: 'pooled', auto_continue: false, maxAutoTurns: 6, poolBudget: 3, max_agent_chain: 2 });
    const rChainZero = readDiscussionRounds({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 0 });
    const rLegacy = readDiscussionRounds({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 6, poolBudget: 3, max_agent_chain: 2 });
    const rExtreme = readDiscussionRounds({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 20, poolBudget: 10, max_agent_chain: 2 });
    const rUnnorm = readDiscussionRounds({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 99, poolBudget: 99, max_agent_chain: 2 });

    ok(
      '01. T1 readDiscussionRounds 全边界（mention=1 / auto_continue=false→1 / chain=0→1 / 6·3→4 / 20·10→11 / 99·99→12）',
      rMention === 1 && rAutoOff === 1 && rChainZero === 1 && rLegacy === 4 && rExtreme === 11 && rUnnorm === 12,
      `mention=${rMention} off=${rAutoOff} chain0=${rChainZero} legacy=${rLegacy} extreme=${rExtreme} unnorm=${rUnnorm}`,
    );

    const czPooledTrue = isChainZeroBlocked({ speak_policy: 'pooled', max_agent_chain: 0 });
    const czPooledFalse = isChainZeroBlocked({ speak_policy: 'pooled', auto_continue: false, max_agent_chain: 0 });
    const czMention = isChainZeroBlocked({ speak_policy: 'mention', max_agent_chain: 0 });
    const czChain1 = isChainZeroBlocked({ speak_policy: 'pooled', max_agent_chain: 1 });

    const ccLegacy = isCustomDiscussionCombo({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 6, poolBudget: 3, max_agent_chain: 2 });
    const ccExtreme = isCustomDiscussionCombo({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 20, poolBudget: 10, max_agent_chain: 2 });
    const ccAligned = isCustomDiscussionCombo({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 3, poolBudget: 2, max_agent_chain: 2 });
    const ccAutoOff = isCustomDiscussionCombo({ speak_policy: 'pooled', auto_continue: false, maxAutoTurns: 6, poolBudget: 3, max_agent_chain: 2 });

    ok(
      '02. T1 isChainZeroBlocked 与 isCustomDiscussionCombo 全分支',
      czPooledTrue === true &&
        czPooledFalse === true &&
        czMention === false &&
        czChain1 === false &&
        ccLegacy === true &&
        ccExtreme === true &&
        ccAligned === false &&
        ccAutoOff === false,
      `cz=[${czPooledTrue},${czPooledFalse},${czMention},${czChain1}] cc=[${ccLegacy},${ccExtreme},${ccAligned},${ccAutoOff}]`,
    );

    const p1 = buildDiscussionRoundsPatch(1);
    const p3 = buildDiscussionRoundsPatch(3);
    const p10 = buildDiscussionRoundsPatch(10);
    const p99 = buildDiscussionRoundsPatch(99);
    const forbiddenKeys = ['safe_mode', 'safe_mode_until', 'safe_mode_reason', 'safe_mode_at', 'model_tier', 'summary_mode'];
    const noForbidden = [p1, p3, p10, p99].every((p) => forbiddenKeys.every((k) => !(k in p)));

    ok(
      '03. T1 buildDiscussionRoundsPatch 1/3/10/99 精确最小补丁且零非策略字段',
      p1.rules_mode === 'custom' &&
        p1.auto_continue === false &&
        !('maxAutoTurns' in p1) &&
        !('poolBudget' in p1) &&
        p3.rules_mode === 'custom' &&
        p3.auto_continue === true &&
        p3.maxAutoTurns === 3 &&
        p3.poolBudget === 2 &&
        p10.rules_mode === 'custom' &&
        p10.auto_continue === true &&
        p10.maxAutoTurns === 10 &&
        p10.poolBudget === 9 &&
        p99.rules_mode === 'custom' &&
        p99.auto_continue === true &&
        p99.maxAutoTurns === 11 &&
        p99.poolBudget === 10 &&
        noForbidden,
      `p1=${JSON.stringify(p1)} p10=${JSON.stringify(p10)} p99=${JSON.stringify(p99)}`,
    );
  }

  // ================================================================ T2
  console.log('--- T2. #5 切 pooled 最小补丁 ---');
  {
    const pZero = buildSwitchToPooledPatch({
      speak_policy: 'mention',
      pool_size: 0,
      max_speakers_per_round: 0,
      auto_continue: false,
      agent_can_pass: false,
    });
    const pZeroKeys = Object.keys(pZero).sort();
    const pValid = buildSwitchToPooledPatch({
      speak_policy: 'mention',
      pool_size: 3,
      max_speakers_per_round: 6,
    });
    const pValidKeys = Object.keys(pValid).sort();

    ok(
      '04. T2 buildSwitchToPooledPatch 无条件 custom + 仅兜底非法值 + 绝不篡改其他策略/刹车',
      pZero.rules_mode === 'custom' &&
        pZero.speak_policy === 'pooled' &&
        pZero.pool_size === 2 &&
        pZero.max_speakers_per_round === 5 &&
        !('auto_continue' in pZero) &&
        !('agent_can_pass' in pZero) &&
        !('safe_mode' in pZero) &&
        pZeroKeys.length === 4 &&
        pValid.rules_mode === 'custom' &&
        pValid.speak_policy === 'pooled' &&
        !('pool_size' in pValid) &&
        !('max_speakers_per_round' in pValid) &&
        pValidKeys.length === 2,
      `pZero=${JSON.stringify(pZero)} pValid=${JSON.stringify(pValid)}`,
    );
  }

  // ================================================================ T3
  console.log('--- T3. #7 预设匹配、不污染高级区与跨目标脏键守卫 ---');
  {
    const base = mkBaseRules({
      cooldown_seconds: 99,
      max_agent_chain: 7,
      budget_max_tokens: 12345,
      gate_mode: 'local',
    });
    const advPreserved = (r) =>
      r.cooldown_seconds === 99 &&
      r.max_agent_chain === 7 &&
      r.budget_max_tokens === 12345 &&
      r.gate_mode === 'local';

    const q = applyRulePreset(base, 'quiet');
    const c = applyRulePreset(base, 'casual');
    const b = applyRulePreset(base, 'brainstorm');
    const mutated = { ...c.next, pool_size: 4 };

    ok(
      '05. T3 applyRulePreset 精准回指 quiet/casual/brainstorm、不污染高级区、改基础项变 custom',
      detectRulePreset(q.next) === 'quiet' &&
        detectRulePreset(c.next) === 'casual' &&
        detectRulePreset(b.next) === 'brainstorm' &&
        detectRulePreset(mutated) === 'custom' &&
        advPreserved(q.next) &&
        advPreserved(c.next) &&
        advPreserved(b.next) &&
        q.changedKeys.length > 0 &&
        c.changedKeys.length > 0 &&
        b.changedKeys.length > 0,
      `presets=[${detectRulePreset(q.next)},${detectRulePreset(c.next)},${detectRulePreset(b.next)},${detectRulePreset(mutated)}]`,
    );

    // ① 同目标同代次：在途改其他键
    const dirty1 = new Set(['pool_size', 'cooldown_seconds']);
    const cur1 = mkBaseRules({ pool_size: 3, cooldown_seconds: 60 });
    const rec1 = reconcileDirtyKeysWithGuard(
      { targetKey: 'chatA', draftGen: 1 },
      { targetKey: 'chatA', draftGen: 1 },
      dirty1,
      { pool_size: 3 },
      cur1,
    );

    // ① 同目标同代次：在途再改同一键
    const cur2 = mkBaseRules({ pool_size: 4, cooldown_seconds: 60 });
    const rec2 = reconcileDirtyKeysWithGuard(
      { targetKey: 'chatA', draftGen: 1 },
      { targetKey: 'chatA', draftGen: 1 },
      dirty1,
      { pool_size: 3 },
      cur2,
    );

    // ② 跨目标/跨代次：chatA gen=1 回包时当前已是 chatB gen=2 且 chatB 也把 pool_size 改为 3
    const dirtyB = new Set(['pool_size']);
    const curB = mkBaseRules({ pool_size: 3 });
    const recCross = reconcileDirtyKeysWithGuard(
      { targetKey: 'chatB', draftGen: 2 },
      { targetKey: 'chatA', draftGen: 1 },
      dirtyB,
      { pool_size: 3 },
      curB,
    );

    ok(
      '06. T3 reconcileDirtyKeysWithGuard 同目标部分确认/重改保留 + 跨目标跨代次零误清',
      rec1.applied === true &&
        !rec1.nextDirtyKeys.has('pool_size') &&
        rec1.nextDirtyKeys.has('cooldown_seconds') &&
        rec1.confirmedPatch.pool_size === 3 &&
        rec2.applied === true &&
        rec2.nextDirtyKeys.has('pool_size') &&
        rec2.nextDirtyKeys.has('cooldown_seconds') &&
        Object.keys(rec2.confirmedPatch).length === 0 &&
        recCross.applied === false &&
        recCross.nextDirtyKeys.has('pool_size') &&
        Object.keys(recCross.confirmedPatch).length === 0,
      `rec1=${[...rec1.nextDirtyKeys]} rec2=${[...rec2.nextDirtyKeys]} cross=${recCross.applied}/${[...recCross.nextDirtyKeys]}`,
    );
  }

  // ================================================================ T4
  console.log('--- T4. #6 computeMaxSubRounds 全边界公式 ---');
  {
    const mk = (o) => ({ ...normalizeRules({}), ...o });
    const cMention = computeMaxSubRounds(mk({ speak_policy: 'mention', auto_continue: true, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 2 }));
    const cOff = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: false, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 2 }));
    const cChain0 = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 0 }));
    const cChain2 = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 5, poolBudget: 4, max_agent_chain: 2 }));
    const cLegacy = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 6, poolBudget: 3, max_agent_chain: 2 }));
    const c20_10 = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 20, poolBudget: 10, max_agent_chain: 2 }));
    const c20_15 = computeMaxSubRounds(mk({ speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 20, poolBudget: 15, max_agent_chain: 2 }));

    ok(
      '07. T4 computeMaxSubRounds 全边界（mention=1 / off=1 / chain0=1 / 5·4·chain2=5 / 6·3=4 / 20·10=11 / 20·15=12）',
      HARD_MAX_SUBROUNDS === 12 &&
        cMention === 1 &&
        cOff === 1 &&
        cChain0 === 1 &&
        cChain2 === 5 &&
        cLegacy === 4 &&
        c20_10 === 11 &&
        c20_15 === 12,
      `hard=${HARD_MAX_SUBROUNDS} vals=[${cMention},${cOff},${cChain0},${cChain2},${cLegacy},${c20_10},${c20_15}]`,
    );
  }

  // ================================================================ T5
  console.log('--- T5. #6 formatDiscussionProgress 文案与禁词 ---');
  {
    const fUndef = formatDiscussionProgress(undefined);
    const fMax1 = formatDiscussionProgress({ current: 1, max: 1 });
    const fCur0 = formatDiscussionProgress({ current: 0, max: 3 });
    const fMid = formatDiscussionProgress({ current: 1, max: 3 });
    const fLast = formatDiscussionProgress({ current: 3, max: 3 });

    ok(
      '08. T5 formatDiscussionProgress 边界空串 + 常规轮/收口轮文案 + 不含禁词',
      fUndef === '' &&
        fMax1 === '' &&
        fCur0 === '' &&
        fMid.includes('本话题讨论进度：第 1 / 最多 3 轮（可能提前结束）') &&
        !fMid.includes('还剩几次发言') &&
        fLast.includes('本话题讨论进度：第 3 / 最多 3 轮（本轮为最后一轮，请自然收口）') &&
        !fLast.includes('还剩几次发言'),
      `mid="${fMid}" last="${fLast}"`,
    );
  }

  // ================================================================ T6
  console.log('--- T6. #6 真实 assemble() Prompt Cache 零破坏与 forcedNotice 共存 ---');
  {
    const provRes = await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({
        label: 'fake-oai-v1227',
        kind: 'openai-compat',
        base_url: `http://127.0.0.1:${fakeOaiPort}/v1`,
        api_key: 'sk-test-v1227',
        default_model: 'gpt-4o-rhythm',
      }),
    });
    const provId = provRes.body.id;

    const a1Res = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: '节奏甲',
        handle: uniqueHandle('rhy_a'),
        provider_id: provId,
        model_id: 'gpt-4o-rhythm',
        persona: '你是节奏甲，简短回答。',
      }),
    });
    const a2Res = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: '节奏乙',
        handle: uniqueHandle('rhy_b'),
        provider_id: provId,
        model_id: 'gpt-4o-rhythm',
        persona: '你是节奏乙，简短回答。',
      }),
    });
    const agentA = repo.getAgent(a1Res.body.id);
    const agentB = repo.getAgent(a2Res.body.id);

    const groupTitle = '节奏检验唯一群名-ALPHA';
    const gRes = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: groupTitle,
        members: [agentA.id, agentB.id],
        rules: {
          rules_mode: 'custom',
          speak_policy: 'pooled',
          auto_continue: true,
          maxAutoTurns: 3,
          poolBudget: 2,
          max_agent_chain: 2,
        },
      }),
    });
    const dmRes = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [agentA.id] }),
    });
    const groupChat = repo.getChat(gRes.body.id);
    const dmChat = repo.getChat(dmRes.body.id);
    const caps = { contextWindow: 128000, maxOutput: 4096, vision: false, tools: true, reasoning: false };

    const ctxWithout = assemble({
      agent: agentA,
      chat: groupChat,
      members: [agentA, agentB],
      caps,
      currentText: '聊聊今天的安排',
    });
    const ctxWith = assemble({
      agent: agentA,
      chat: groupChat,
      members: [agentA, agentB],
      caps,
      currentText: '聊聊今天的安排',
      discussionProgress: { current: 2, max: 3 },
    });
    const ctxForced = assemble({
      agent: agentA,
      chat: groupChat,
      members: [agentA, agentB],
      caps,
      currentText: '触发正文-XYZ',
      discussionProgress: { current: 2, max: 3 },
      forcedNotice: '【强制发言测试指令】',
    });
    const ctxDm = assemble({
      agent: agentA,
      chat: dmChat,
      members: [agentA],
      caps,
      currentText: '私聊一句',
      discussionProgress: { current: 2, max: 3 },
    });

    const sysPartsIdentical =
      JSON.stringify(ctxWithout.messages[0]?.systemParts) === JSON.stringify(ctxWith.messages[0]?.systemParts);
    const hashesIdentical = JSON.stringify(ctxWithout.segmentHashes) === JSON.stringify(ctxWith.segmentHashes);
    const sameLen = ctxWithout.messages.length === ctxWith.messages.length;
    const lastWith = ctxWith.messages[ctxWith.messages.length - 1];
    const lastWithText = extractMessageText(lastWith?.content);
    const nowFollowedByProgress = /## 现在（[^\n]+）\n本话题讨论进度：第 2 \/ 最多 3 轮（可能提前结束）。/.test(
      lastWithText,
    );

    const lastForcedText = extractMessageText(ctxForced.messages[ctxForced.messages.length - 1]?.content);
    const forcedCoexist =
      /## 现在（[^\n]+）\n本话题讨论进度：第 2 \/ 最多 3 轮（可能提前结束）。\n【强制发言测试指令】\n触发正文-XYZ/.test(
        lastForcedText,
      );

    const titleCount = countNeedleInMessages(ctxWith.messages, groupTitle);
    const dmLastText = extractMessageText(ctxDm.messages[ctxDm.messages.length - 1]?.content);
    const dmNoProgress = !dmLastText.includes('本话题讨论进度');

    ok(
      '09. T6 assemble() systemParts/segmentHashes 逐字节一致 + tail 紧跟进度句 + forcedNotice 共存 + 群名不泄漏 + DM 零注入',
      sysPartsIdentical &&
        hashesIdentical &&
        sameLen &&
        lastWith?.role === 'user' &&
        nowFollowedByProgress &&
        forcedCoexist &&
        titleCount === 1 &&
        dmNoProgress,
      `sysEq=${sysPartsIdentical} hashEq=${hashesIdentical} lenEq=${sameLen} tail=${nowFollowedByProgress} forced=${forcedCoexist} titleCnt=${titleCount} dmClean=${dmNoProgress}`,
    );

    // ================================================================ T7
    console.log('--- T7. #6 多子轮真实编排抓包（3 轮 / 强拉 / 1 轮 / DM / 预算降级 / retry）---');
    {
      // 7.1: 3 轮群精确 3 个子轮
      const c3Res = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title: '三轮实测群',
          members: [agentA.id, agentB.id],
          rules: {
            rules_mode: 'custom',
            speak_policy: 'pooled',
            pool_size: 1,
            pool_mode: 'merge',
            max_speakers_per_round: 5,
            max_speaks_per_agent: 3,
            auto_continue: true,
            maxAutoTurns: 3,
            poolBudget: 2,
            max_agent_chain: 2,
            agent_can_pass: false,
            gate_mode: 'off',
            cooldown_seconds: 0,
          },
        }),
      });
      const c3Id = c3Res.body.id;

      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push(
        { text: '第一轮观点：先确定目标与范围。' },
        { text: '第二轮补充：加上关键里程碑与风险点。' },
        { text: '第三轮收口：综合以上两点，方案落地可行。' },
      );

      await api(`/api/chats/${c3Id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '大家讨论一下下周迭代方案' }),
      });
      await waitIdle(c3Id);

      const p3Tails = capturedPrompts.map((p) => extractMessageText((p.messages ?? []).slice(-1)[0]?.content));
      const r1Ok = p3Tails[0]?.includes('本话题讨论进度：第 1 / 最多 3 轮（可能提前结束）') ?? false;
      const r2Ok = p3Tails[1]?.includes('本话题讨论进度：第 2 / 最多 3 轮（可能提前结束）') ?? false;
      const r3Ok = p3Tails[2]?.includes('本话题讨论进度：第 3 / 最多 3 轮（本轮为最后一轮，请自然收口）') ?? false;

      ok(
        '10. T7 3 轮 pooled 群精确收到 3 个子轮请求（1/3、2/3、3/3 收口，无第 4 子轮）',
        capturedPrompts.length === 3 && r1Ok && r2Ok && r3Ok,
        `count=${capturedPrompts.length} r1=${r1Ok} r2=${r2Ok} r3=${r3Ok}`,
      );

      // 7.2: 全员 pass + min_speakers=1 触发 runForcedSpeaker
      const cForceRes = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title: '强拉兜底群',
          members: [agentA.id, agentB.id],
          rules: {
            rules_mode: 'custom',
            speak_policy: 'pooled',
            pool_size: 2,
            pool_mode: 'once',
            max_speakers_per_round: 5,
            auto_continue: true,
            maxAutoTurns: 3,
            poolBudget: 2,
            max_agent_chain: 2,
            agent_can_pass: true,
            min_speakers: 1,
            gate_mode: 'off',
            cooldown_seconds: 0,
          },
        }),
      });
      const cForceId = cForceRes.body.id;

      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push(
        { text: '[pass]' },
        { text: '[pass]' },
        { text: '既然大家都不说，我来回应一下。' },
      );

      await api(`/api/chats/${cForceId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '这个问题谁来接一下' }),
      });
      await waitIdle(cForceId);

      const forcedTail = extractMessageText((capturedPrompts[2]?.messages ?? []).slice(-1)[0]?.content);
      const forcedHasProgress = forcedTail.includes('本话题讨论进度：第 1 / 最多 3 轮（可能提前结束）');
      const forcedHasNotice = forcedTail.includes('本轮其他人都选择了不发言，你必须回应这条消息');

      ok(
        '11. T7 全员 pass + min_speakers=1 触发 runForcedSpeaker 同时含进度句与 forcedNotice',
        capturedPrompts.length >= 3 && forcedHasProgress && forcedHasNotice,
        `reqs=${capturedPrompts.length} progress=${forcedHasProgress} notice=${forcedHasNotice}`,
      );

      // 7.3: 1 轮群（auto_continue=false）与 DM 不注入
      const c1Res = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title: '一轮群',
          members: [agentA.id, agentB.id],
          rules: {
            rules_mode: 'custom',
            speak_policy: 'pooled',
            pool_size: 1,
            auto_continue: false,
            agent_can_pass: false,
            gate_mode: 'off',
            cooldown_seconds: 0,
          },
        }),
      });
      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push({ text: '一轮群收到。' });
      await api(`/api/chats/${c1Res.body.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '发一条一轮群消息' }),
      });
      await waitIdle(c1Res.body.id);
      const c1Reqs = capturedPrompts.length;
      const c1NoProgress = capturedPrompts.every(
        (p) => !extractMessageText((p.messages ?? []).slice(-1)[0]?.content).includes('本话题讨论进度'),
      );

      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push({ text: '私聊收到。' });
      await api(`/api/chats/${dmChat.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '发一条私聊消息' }),
      });
      await waitIdle(dmChat.id);
      const dmReqs = capturedPrompts.length;
      const dmRunNoProgress = capturedPrompts.every(
        (p) => !extractMessageText((p.messages ?? []).slice(-1)[0]?.content).includes('本话题讨论进度'),
      );

      ok(
        '12. T7 1 轮群（auto_continue=false）与私聊（DM）请求均不含本话题讨论进度',
        c1Reqs === 1 && c1NoProgress && dmReqs >= 1 && dmRunNoProgress,
        `c1=${c1Reqs}/${c1NoProgress} dm=${dmReqs}/${dmRunNoProgress}`,
      );

      // 7.4: 预算闸降级与 retryMessage 不注入
      const cBudgetRes = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title: '预算降级群',
          members: [agentA.id, agentB.id],
          rules: {
            rules_mode: 'custom',
            speak_policy: 'pooled',
            pool_size: 1,
            auto_continue: true,
            maxAutoTurns: 3,
            poolBudget: 2,
            max_agent_chain: 2,
            agent_can_pass: false,
            gate_mode: 'off',
            budget_max_tokens: 100,
            cooldown_seconds: 0,
          },
        }),
      });
      const cBudgetId = cBudgetRes.body.id;
      const budgetSess = repo.activeSession(cBudgetId);
      getDb()
        .prepare('UPDATE sessions SET stats_json = ? WHERE id = ?')
        .run(JSON.stringify({ tokens_in: 500, tokens_out: 200 }), budgetSess.id);

      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push({ text: '预算降级单轮回应。' });
      await api(`/api/chats/${cBudgetId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: `@${agentA.handle} 预算超限测试` }),
      });
      await waitIdle(cBudgetId);
      const budgetReqs = capturedPrompts.length;
      const budgetNoProgress = capturedPrompts.every(
        (p) => !extractMessageText((p.messages ?? []).slice(-1)[0]?.content).includes('本话题讨论进度'),
      );

      // retryMessage: 在 3 轮群制造一条 error 消息后调 POST /api/messages/:id/retry
      const cRetryRes = await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title: '重试群',
          members: [agentA.id, agentB.id],
          rules: {
            rules_mode: 'custom',
            speak_policy: 'pooled',
            pool_size: 1,
            auto_continue: true,
            maxAutoTurns: 3,
            poolBudget: 2,
            max_agent_chain: 2,
            agent_can_pass: false,
            gate_mode: 'off',
            cooldown_seconds: 0,
          },
        }),
      });
      const cRetryId = cRetryRes.body.id;
      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push({ status: 500, error: 'simulated upstream failure' });
      await api(`/api/chats/${cRetryId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '触发失败用于重试' }),
      });
      const msgsAfterErr = await waitIdle(cRetryId);
      const errMsg = msgsAfterErr.find((m) => m.senderKind === 'agent' && m.status === 'error');

      capturedPrompts.length = 0;
      plannedReplies.length = 0;
      plannedReplies.push({ text: '重试成功回复。' });
      const retryRes = errMsg ? await api(`/api/messages/${errMsg.id}/retry`, { method: 'POST' }) : null;
      await waitIdle(cRetryId);
      const retryReqs = capturedPrompts.length;
      const retryNoProgress = capturedPrompts.every(
        (p) => !extractMessageText((p.messages ?? []).slice(-1)[0]?.content).includes('本话题讨论进度'),
      );

      ok(
        '13. T7 预算闸降级与 retryMessage 请求均不含本话题讨论进度',
        budgetReqs === 1 &&
          budgetNoProgress &&
          Boolean(errMsg) &&
          retryRes?.status === 200 &&
          retryReqs === 1 &&
          retryNoProgress,
        `budget=${budgetReqs}/${budgetNoProgress} errMsg=${Boolean(errMsg)} retryStatus=${retryRes?.status} retry=${retryReqs}/${retryNoProgress}`,
      );
    }
  }

  // ================================================================ T8
  console.log('--- T8. #5 并发队列 + 全序版本跨重启/改名守卫 + 真 SQLite/HTTP 防盖刹车 ---');
  {
    // 8.1: 连点 1→2→3→4 首击直发 + 在途尾合并
    const sent = [];
    const gates = [];
    const persisted = new Map();
    const q1 = createRhythmQueue({
      submit(chatId, intent) {
        const d = deferred();
        sent.push({ chatId, targetRounds: intent.targetRounds });
        gates.push({ chatId, intent, d });
        return d.promise;
      },
      onSuccess(chatId, res) {
        persisted.set(chatId, res);
      },
      onError() {},
    });

    q1.enqueue('chatA', { kind: 'rounds', targetRounds: 2 });
    q1.enqueue('chatA', { kind: 'rounds', targetRounds: 3 });
    q1.enqueue('chatA', { kind: 'rounds', targetRounds: 4 });
    const optDuring = q1.getOptimisticRounds('chatA');
    const inFlightCount1 = sent.length;

    // 放行第一次请求（targetRounds=2），应自动补发尾包 4
    gates[0].d.resolve({ res: { rounds: 2 }, sentPatch: buildDiscussionRoundsPatch(2) });
    await flushMicrotasks();
    const inFlightCount2 = sent.length;

    // 放行第二次请求（targetRounds=4）
    gates[1].d.resolve({ res: { rounds: 4 }, sentPatch: buildDiscussionRoundsPatch(4) });
    await flushMicrotasks();

    // 8.2: 群 A 在途+挂起时切到群 B，群 A 尾包不丢、群 B 独立运作
    const sentAB = [];
    const gatesAB = [];
    const savedAB = new Map();
    const q2 = createRhythmQueue({
      submit(chatId, intent) {
        const d = deferred();
        sentAB.push({ chatId, targetRounds: intent.targetRounds });
        gatesAB.push({ chatId, intent, d });
        return d.promise;
      },
      onSuccess(chatId, res) {
        savedAB.set(chatId, res);
      },
      onError() {},
    });
    q2.enqueue('chatA', { kind: 'rounds', targetRounds: 2 });
    q2.enqueue('chatA', { kind: 'rounds', targetRounds: 5 }); // A 挂起尾包
    q2.enqueue('chatB', { kind: 'rounds', targetRounds: 3 }); // 切群操作 B
    gatesAB[1].d.resolve({ res: { rounds: 3 }, sentPatch: buildDiscussionRoundsPatch(3) }); // 先完成 B
    await flushMicrotasks();
    const bDoneWhileAInFlight = savedAB.get('chatB')?.rounds === 3 && q2.isInFlight('chatA') && q2.hasPending('chatA');
    gatesAB[0].d.resolve({ res: { rounds: 2 }, sentPatch: buildDiscussionRoundsPatch(2) }); // 完成 A 首击，触发 A 尾包 5
    await flushMicrotasks();
    gatesAB[2].d.resolve({ res: { rounds: 5 }, sentPatch: buildDiscussionRoundsPatch(5) }); // 完成 A 尾包
    await flushMicrotasks();

    // 8.3: 请求失败回滚乐观值并触发 onError
    const errors = [];
    const q3 = createRhythmQueue({
      submit() {
        return Promise.reject(new Error('network boom'));
      },
      onSuccess() {},
      onError(chatId, err) {
        errors.push({ chatId, msg: err.message });
      },
    });
    q3.enqueue('chatErr', { kind: 'rounds', targetRounds: 6 });
    await flushMicrotasks();

    ok(
      '14. T8 createRhythmQueue 连点尾合并(仅2次落4) + 切群独立不丢尾包 + 失败回滚与 onError',
      optDuring === 4 &&
        inFlightCount1 === 1 &&
        inFlightCount2 === 2 &&
        sent[0]?.targetRounds === 2 &&
        sent[1]?.targetRounds === 4 &&
        persisted.get('chatA')?.rounds === 4 &&
        q1.getOptimisticRounds('chatA') === null &&
        bDoneWhileAInFlight &&
        savedAB.get('chatA')?.rounds === 5 &&
        savedAB.get('chatB')?.rounds === 3 &&
        q3.getOptimisticRounds('chatErr') === null &&
        !q3.isInFlight('chatErr') &&
        errors.length === 1 &&
        errors[0].msg === 'network boom',
      `sent=${JSON.stringify(sent)} savedAB=${JSON.stringify([...savedAB.entries()])} errs=${errors.length}`,
    );

    // 8.4~8.7: 全序版本守卫（同字段乱序 / 跨重启 PUT / 跨重启 bootstrap / 并发改群名）
    const cur5_11 = mkChat({
      id: 'c-ver',
      title: '群名A',
      rulesEpoch: 5,
      rulesRev: 11,
      rules: { auto_continue: true, maxAutoTurns: 5, poolBudget: 4 },
    });
    const stale5_10 = mkChat({
      id: 'c-ver',
      title: '群名A',
      rulesEpoch: 5,
      rulesRev: 10,
      rules: { auto_continue: true, maxAutoTurns: 3, poolBudget: 2 },
    });
    const afterStaleSame = applyIncomingChatRules(cur5_11, stale5_10);

    const cur6_1 = mkChat({
      id: 'c-ver',
      rulesEpoch: 6,
      rulesRev: 1,
      rules: { safe_mode: true },
    });
    const oldRestart5_10 = mkChat({
      id: 'c-ver',
      rulesEpoch: 5,
      rulesRev: 10,
      rules: { safe_mode: false },
    });
    const afterOldRestartPut = applyIncomingChatRules(cur6_1, oldRestart5_10);

    // 8.6: 跨重启旧实例 bootstrap 晚到
    const bootGuard = createBootstrapGuard();
    const boot6Ok = bootGuard.accept({ rulesEpoch: 6 }, 2);
    const boot5RejectSeq1 = bootGuard.accept({ rulesEpoch: 5 }, 1);
    const boot5RejectSeq3 = bootGuard.accept({ rulesEpoch: 5 }, 3);
    const mergedChats = mergeBootstrapChats([cur6_1], [oldRestart5_10]);

    // 8.7: 并发改群名不覆盖
    const curRenamed = mkChat({
      id: 'c-ren',
      title: '新群名',
      rulesEpoch: 5,
      rulesRev: 10,
      rules: { maxAutoTurns: 3, poolBudget: 2 },
    });
    const oldPutSameVer = mkChat({
      id: 'c-ren',
      title: '旧群名',
      rulesEpoch: 5,
      rulesRev: 10,
      rules: { maxAutoTurns: 2, poolBudget: 1 },
    });
    const newPutNextVer = mkChat({
      id: 'c-ren',
      title: '旧群名',
      rulesEpoch: 5,
      rulesRev: 11,
      rules: { maxAutoTurns: 4, poolBudget: 3 },
    });
    const afterRenOld = applyIncomingChatRules(curRenamed, oldPutSameVer);
    const afterRenNew = applyIncomingChatRules(curRenamed, newPutNextVer);

    ok(
      '15. T8 全序版本守卫（同实例乱序 / 跨重启旧 PUT / 跨重启旧 bootstrap / 并发改群名不覆盖）',
      compareRulesVersion({ rulesEpoch: 6, rulesRev: 1 }, { rulesEpoch: 5, rulesRev: 99 }) > 0 &&
        readDiscussionRounds(afterStaleSame.rules) === 5 &&
        afterStaleSame.rulesRev === 11 &&
        afterOldRestartPut.rules.safe_mode === true &&
        afterOldRestartPut.rulesEpoch === 6 &&
        boot6Ok === true &&
        boot5RejectSeq1 === false &&
        boot5RejectSeq3 === false &&
        bootGuard.getState().lastBootstrapEpoch === 6 &&
        mergedChats[0]?.rules.safe_mode === true &&
        mergedChats[0]?.rulesEpoch === 6 &&
        afterRenOld.title === '新群名' &&
        afterRenOld.rules.maxAutoTurns === 3 &&
        afterRenNew.title === '新群名' &&
        afterRenNew.rules.maxAutoTurns === 4 &&
        afterRenNew.rulesRev === 11,
      `stale=${afterStaleSame.rulesRev} restartSafe=${afterOldRestartPut.rules.safe_mode} boot=[${boot6Ok},${boot5RejectSeq1},${boot5RejectSeq3}] ren=[${afterRenOld.title},${afterRenNew.title}/${afterRenNew.rules.maxAutoTurns}]`,
    );

    // 8.8~8.9: 真 SQLite + 真 HTTP 实测
    const ep1 = repo.initRulesEpoch();
    const ep2 = repo.initRulesEpoch();

    await api('/api/rules/global', {
      method: 'PUT',
      body: JSON.stringify({ rules: { speak_policy: 'pooled', pool_size: 3 } }),
    });
    const anyAgentId = repo.listAgents()[0]?.id;
    const inheritChatRes = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: '继承切独立防盖刹车群',
        members: anyAgentId ? [anyAgentId] : [],
        rules: { rules_mode: 'inherit' },
      }),
    });
    const inhId = inheritChatRes.body.id;

    const brakeRes = await api(`/api/chats/${inhId}/safe-mode`, {
      method: 'POST',
      body: JSON.stringify({ on: true, reason: 't8-brake-check' }),
    });
    const revAfterBrake = brakeRes.body?.chat?.rulesRev ?? (await api('/api/chats')).body.find((c) => c.id === inhId)?.rulesRev ?? 0;

    // 模拟客户端误带旧 safe_mode: false 的最小快捷补丁
    const putRes = await api(`/api/chats/${inhId}`, {
      method: 'PUT',
      body: JSON.stringify({
        rules: {
          rules_mode: 'custom',
          auto_continue: true,
          maxAutoTurns: 4,
          poolBudget: 3,
          safe_mode: false,
        },
      }),
    });
    const updatedChat = putRes.body;
    const bootRes = await api('/api/bootstrap');

    ok(
      '16. T8 真 SQLite initRulesEpoch 严格递增 + 真 HTTP inherit→custom 原子继承全局 pool_size=3 且不覆盖 safe_mode=true + rulesRev 递增 + bootstrap.rulesEpoch>=1',
      ep2 === ep1 + 1 &&
        putRes.status === 200 &&
        updatedChat?.rules?.rules_mode === 'custom' &&
        updatedChat?.rules?.pool_size === 3 &&
        updatedChat?.rules?.maxAutoTurns === 4 &&
        updatedChat?.rules?.poolBudget === 3 &&
        updatedChat?.rules?.safe_mode === true &&
        typeof updatedChat?.rulesRev === 'number' &&
        updatedChat.rulesRev > revAfterBrake &&
        typeof bootRes.body?.rulesEpoch === 'number' &&
        bootRes.body.rulesEpoch >= 1,
      `ep=${ep1}->${ep2} mode=${updatedChat?.rules?.rules_mode} pool=${updatedChat?.rules?.pool_size} turns=${updatedChat?.rules?.maxAutoTurns}/${updatedChat?.rules?.poolBudget} safe=${updatedChat?.rules?.safe_mode} rev=${revAfterBrake}->${updatedChat?.rulesRev} bootEp=${bootRes.body?.rulesEpoch}`,
    );
  }

  // ================================================================ T9
  console.log('--- T9. #5/#7/D2/D5 前端与入口源码接线与守卫 ---');
  {
    const chatViewSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatView.tsx'), 'utf8');
    const rulesTabSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/RulesTab.tsx'), 'utf8');
    const settingsIdxSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/index.tsx'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/main.ts'), 'utf8');

    const moreMenuIdx = chatViewSrc.indexOf('styles.moreMenu');
    const moreMenuEnd = moreMenuIdx >= 0 ? chatViewSrc.indexOf('document.body', moreMenuIdx) : -1;
    const moreMenuSlice =
      moreMenuIdx >= 0 ? chatViewSrc.slice(moreMenuIdx, moreMenuEnd > moreMenuIdx ? moreMenuEnd : moreMenuIdx + 9000) : '';

    const hasGroupGuard = moreMenuSlice.includes("chat.kind === 'group'");
    const hasStopProp = moreMenuSlice.includes('stopPropagation()');
    const importsGroupRules = chatViewSrc.includes("from '../lib/groupRules.ts'");
    const noSetErrorForIndependent = !/setError\([^)]*已转为本群独立规则/.test(chatViewSrc);
    const hasRhythmNoticeStatus =
      /className=\{styles\.rhythmNotice\}[^>]*role="status"/.test(chatViewSrc) &&
      /className=\{styles\.rhythmBanner\}[^>]*role="status"/.test(chatViewSrc);
    const hasD5ToolCards =
      chatViewSrc.includes('savePrefs({ toolCards:') &&
      moreMenuSlice.includes("handleToolCardsMode('all')") &&
      moreMenuSlice.includes("handleToolCardsMode('errors')") &&
      moreMenuSlice.includes('全部') &&
      moreMenuSlice.includes('仅失败');
    const hasD2FollowGlobalJump = /onClick=\{\(\)\s*=>\s*onOpenSettings\('rules'\)\}[^>]*>\s*跟随全局/.test(chatViewSrc);

    ok(
      '17. T9 ChatView.tsx 接线：group 守卫 / stopPropagation / groupRules / 禁 setError 弹独立提示 / D4 双载体 / D5 工具卡切换 / D2 跟随全局直达 rules',
      hasGroupGuard &&
        hasStopProp &&
        importsGroupRules &&
        noSetErrorForIndependent &&
        hasRhythmNoticeStatus &&
        hasD5ToolCards &&
        hasD2FollowGlobalJump,
      `group=${hasGroupGuard} stop=${hasStopProp} imp=${importsGroupRules} noErr=${noSetErrorForIndependent} d4=${hasRhythmNoticeStatus} d5=${hasD5ToolCards} d2=${hasD2FollowGlobalJump}`,
    );

    const hasCollapsible =
      rulesTabSrc.includes("from '../CollapsibleSection.tsx'") && rulesTabSrc.includes('<CollapsibleSection');
    const hasReconcileGuard =
      rulesTabSrc.includes('reconcileDirtyKeysWithGuard') &&
      rulesTabSrc.includes('draftGenRef') &&
      rulesTabSrc.includes('draftTargetRef');
    // agent_can_pass 在基础区且不受 speak_policy === 'pooled' 隐藏
    const agentCanPassIdx = rulesTabSrc.indexOf("set('agent_can_pass'");
    const agentCanPassWindow = agentCanPassIdx >= 0 ? rulesTabSrc.slice(Math.max(0, agentCanPassIdx - 300), agentCanPassIdx + 120) : '';
    const agentCanPassEditableInMention =
      agentCanPassIdx >= 0 &&
      !agentCanPassWindow.includes("rules.speak_policy === 'pooled' &&") &&
      !agentCanPassWindow.includes('disabled={isMention');

    const settingsInitialTabSync =
      settingsIdxSrc.includes('initialTab?: Tab') &&
      /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(initialTab\)\s*setTab\(initialTab\);\s*\},\s*\[initialTab\]\)/.test(
        settingsIdxSrc,
      );
    const mainInitEpoch = mainSrc.includes('initRulesEpoch()');

    ok(
      '18. T9 RulesTab.tsx（CollapsibleSection / mention 态保留 agent_can_pass / 脏键代次守卫）+ settings/index.tsx initialTab 同步 + main.ts initRulesEpoch',
      hasCollapsible &&
        hasReconcileGuard &&
        agentCanPassEditableInMention &&
        settingsInitialTabSync &&
        mainInitEpoch,
      `collapsible=${hasCollapsible} guard=${hasReconcileGuard} passMention=${agentCanPassEditableInMention} initTab=${settingsInitialTabSync} mainEpoch=${mainInitEpoch}`,
    );
  }
} finally {
  await app.close();
  await new Promise((r) => fakeOai.close(r));
  closeDb();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nv1.22.7 群聊节奏专项：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
