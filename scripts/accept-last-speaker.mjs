// v1.17.3 批 2 验收 · #6 抽签首槽避让（14 项，#1~#14）
//
// 依据：docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md §2.6 / §5.4
// 口径：
//   · lastSpeaker = 最近一条真正交付的 hosted agent 可见消息的发送者（seq DESC，复用 isDeliveredMessage）
//   · 只约束自动选人的第一个槽位；候选池 / eligible / 权重 / want 不减员；显式 @ 优先不受限
//   · 唯一合格候选就是上一位交付者时才回退（lastSpeakerFallback=true）
//   · preview 只是 advisory；实发时必须按当时 DB 再取
//   · 纯函数 + 真实 DB helper + 隔离 DB 集成（真实 runRound / runSubRound）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-last-speaker.mjs
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // 必须在任何服务端模块之前

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'last-speaker-data');

fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();
process.env.PODCHAT_MOCK_CHUNK_MS = '0';

const config = await import('../apps/server/src/config.ts');
const dbmod = await import('../apps/server/src/db/index.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const orche = await import('../apps/server/src/core/orchestrator.ts');
const strategy = await import('../apps/server/src/core/strategy.ts');
const mock = await import('../apps/server/src/providers/mock.ts');
const bus = await import('../apps/server/src/core/bus.ts');
const { currentBrakeEpoch } = await import('../apps/server/src/core/brake-control.ts');
const vault = await import('../apps/server/src/crypto/vault.ts');

const pickSpeakers = strategy.pickSpeakers;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 1100)}` : ''}`);
}
async function step(n, label, fn) {
  let pass = false;
  let detail = '';
  try {
    const out = await fn();
    if (out && typeof out === 'object' && 'pass' in out) {
      pass = !!out.pass;
      detail = out.detail ?? '';
    } else {
      pass = !!out;
    }
  } catch (e) {
    detail = 'EXC ' + (e && e.stack ? e.stack : String(e)).split('\n').slice(0, 4).join(' | ');
  }
  ok(`#${n} ${label}`, pass, detail);
  return pass;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n=== v1.17.3 批 2 验收：#6 抽签首槽避让（14 项）===\n');

config.ensureDirs();
dbmod.migrate();
await vault.setPassphrase('last-speaker-' + Math.random().toString(36).slice(2));
repo.setSetting('summarize.every_n_turns', { plain: '9999' });
repo.setSetting('reflect.enabled', { plain: '0' });

const provMock = repo.insertProvider({ id: 'prov-ls-mock', label: 'mock-ls', kind: 'mock', base_url: 'mock://ls' });
function mkDbAgent(id, name, handle, extra = {}) {
  return repo.insertAgent({
    id,
    name,
    handle,
    persona: '抽签验收测试用。',
    provider_id: provMock.id,
    model_id: 'mock-echo',
    ...extra,
  });
}

// ---------------------------------------------------------------- 纯函数夹具
let pureSeq = 0;
function mkPureAgent(over = {}) {
  pureSeq += 1;
  return {
    id: `pure${pureSeq}`,
    name: `纯${pureSeq}`,
    handle: `ph${pureSeq}`,
    persona: '',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
    params_json: '{}',
    memory_policy_json: null,
    speak_weight: 1,
    last_spoke_at: null,
    enabled: 1,
    created_at: 1,
    ...over,
  };
}
// 固定 id/handle，seed 快照才能逐项对齐
const A = mkPureAgent({ id: 'A', handle: 'hA' });
const B = mkPureAgent({ id: 'B', handle: 'hB' });
const C = mkPureAgent({ id: 'C', handle: 'hC' });
const D = mkPureAgent({ id: 'D', handle: 'hD' });

const baseRules = {
  speak_policy: 'pooled',
  mention_mode: 'exclusive',
  pool_window: 10,
  pool_size: 2,
  pool_mode: 'once',
  agent_can_pass: true,
  gate_mode: 'llm',
  min_speakers: 0,
  max_speakers_per_round: 5,
  max_speaks_per_agent: 1,
  max_agent_chain: 2,
  maxAutoTurns: 6,
  poolBudget: 3,
  round_seed: 0,
  auto_continue: true,
  cooldown_seconds: 30,
  cooldown_max: 2,
  cooldown_scope: 'continue',
  budget_max_tokens: 0,
  budget_max_cost: 0,
  safe_mode: false,
  safe_mode_until: null,
  safe_mode_reason: '',
  safe_mode_at: null,
  model_tier: 'primary',
};
const R = (over = {}) => ({ ...baseRules, ...over });

const winA = { sender_kind: 'agent', sender_id: 'A', body: { text: 'xa' } };
const winB = { sender_kind: 'agent', sender_id: 'B', body: { text: 'xb' } };
const winC = { sender_kind: 'agent', sender_id: 'C', body: { text: 'xc' } };

/** 改完前（v1.17.2）实测的旧结果快照：不传 lastSpeakerId 时必须逐项一致 */
const LEGACY_ONCE3 = {
  1: 'A,C,B', 2: 'A,B,C', 3: 'A,C,B', 4: 'A,B,C', 5: 'B,A,C',
  6: 'C,A,B', 7: 'C,B,A', 8: 'B,C,A', 9: 'B,A,C', 10: 'B,C,A',
  11: 'C,B,A', 12: 'C,A,B', 13: 'A,B,C', 14: 'C,A,B', 15: 'B,C,A',
};
const LEGACY_MERGE4 = {
  1: 'D,A', 2: 'A,D', 3: 'A,D', 4: 'A,B', 5: 'B,A', 6: 'A,C',
  7: 'C,D', 8: 'D,B', 9: 'B,D', 10: 'B,D', 11: 'D,B', 12: 'D,A',
};
const LEGACY_LIVE2 = {
  1: 'A,B', 2: 'A,B', 3: 'A,B', 4: 'A,B', 5: 'B,A', 6: 'A,B', 7: 'B,A', 8: 'B,A',
  9: 'B,A', 10: 'B,A', 11: 'B,A', 12: 'A,B', 13: 'A,B', 14: 'A,B', 15: 'B,A', 16: 'A,B',
  17: 'A,B', 18: 'B,A', 19: 'B,A', 20: 'A,B', 21: 'B,A', 22: 'A,B', 23: 'A,B', 24: 'B,A',
};

// ================================================================ #1 旧行为不变
await step(1, '旧行为不变：不传 lastSpeakerId 时既有形状的 seed→speakers 快照逐项一致、旧结果不多新键', () => {
  const snapOnce = {};
  for (let seed = 1; seed <= 15; seed++) {
    snapOnce[seed] = pickSpeakers({
      text: '出来聊聊', members: [A, B, C], window: [], rules: R({ pool_size: 3, max_speakers_per_round: 3 }), roundSeed: seed,
    }).speakers.join(',');
  }
  const snapMerge = {};
  for (let seed = 1; seed <= 12; seed++) {
    snapMerge[seed] = pickSpeakers({
      text: '出来聊聊', members: [A, B, C, D], window: [winC],
      rules: R({ pool_mode: 'merge', pool_size: 2, max_speakers_per_round: 2 }), roundSeed: seed,
    }).speakers.join(',');
  }
  const snapLive = {};
  for (let seed = 1; seed <= 24; seed++) {
    snapLive[seed] = pickSpeakers({
      text: '继续', members: [A, B], window: [winA, winB],
      rules: R({ pool_mode: 'once', pool_size: 4, max_speakers_per_round: 9, max_speaks_per_agent: 2 }),
      roundSeed: seed, spokenThisRound: ['A', 'B'],
      deliveredThisRound: new Map([['A', 1], ['B', 1]]),
      attemptedThisRound: new Map([['A', 1], ['B', 1]]),
    }).speakers.join(',');
  }
  const args = {
    text: '出来聊聊', members: [A, B, C], window: [], rules: R({ pool_size: 3, max_speakers_per_round: 3 }), roundSeed: 5,
  };
  const omitted = pickSpeakers(args);
  const explicitUndefined = pickSpeakers({ ...args, lastSpeakerId: undefined });
  const cleanKeys =
    !('lastSpeakerId' in omitted) &&
    !('lastSpeakerFallback' in omitted) &&
    JSON.stringify(omitted) === JSON.stringify(explicitUndefined);
  const onceEq = JSON.stringify(snapOnce) === JSON.stringify(LEGACY_ONCE3);
  const mergeEq = JSON.stringify(snapMerge) === JSON.stringify(LEGACY_MERGE4);
  const liveEq = JSON.stringify(snapLive) === JSON.stringify(LEGACY_LIVE2);
  return {
    pass: onceEq && mergeEq && liveEq && cleanKeys,
    detail: `once3=${onceEq} merge4=${mergeEq} live2=${liveEq} cleanKeys=${cleanKeys}` +
      (onceEq ? '' : ` snapOnce=${JSON.stringify(snapOnce).slice(0, 250)}`) +
      (mergeEq ? '' : ` snapMerge=${JSON.stringify(snapMerge).slice(0, 250)}`) +
      (liveEq ? '' : ` snapLive=${JSON.stringify(snapLive).slice(0, 250)}`),
  };
});

// ================================================================ #2 once：3 候选 + B 在池 → 首槽不是 B、池仍含 B
await step(2, 'once 3 候选 + lastSpeakerId=B 在池/eligible：首槽非 B，B 仍可在第 2 位后（pool 含 B，不整池排除）', () => {
  const bad = [];
  for (let seed = 1; seed <= 15; seed++) {
    const r = pickSpeakers({
      text: '出来聊聊', members: [A, B, C], window: [], rules: R({ pool_size: 3, max_speakers_per_round: 3 }),
      roundSeed: seed, lastSpeakerId: B.id,
    });
    const allIn = [A.id, B.id, C.id].every((id) => r.speakers.includes(id));
    const cond =
      r.speakers[0] !== B.id && r.speakers.length === 3 && new Set(r.speakers).size === 3 && allIn &&
      Array.isArray(r.poolIds) && r.poolIds.length === 3 && r.poolIds.includes(B.id) &&
      r.lastSpeakerId === B.id && !r.lastSpeakerFallback;
    if (!cond) bad.push({ seed, speakers: r.speakers, poolIds: r.poolIds, ls: r.lastSpeakerId, fb: r.lastSpeakerFallback });
  }
  // 旧基线反例：seed 5 原本是 B 打头（lastSpeakerId 生效后必须变）
  const seed5 = pickSpeakers({
    text: '出来聊聊', members: [A, B, C], window: [], rules: R({ pool_size: 3, max_speakers_per_round: 3 }),
    roundSeed: 5, lastSpeakerId: B.id,
  });
  return {
    pass: bad.length === 0 && LEGACY_ONCE3[5].startsWith('B,') && seed5.speakers[0] !== B.id,
    detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : `seeds=1..15 全过；旧 seed5=${LEGACY_ONCE3[5]} → 新 seed5=${seed5.speakers.join(',')}；pool=${JSON.stringify(seed5.poolIds)}`,
  };
});

// ================================================================ #3 merge：同样只改首槽，池/权重语义不减员
await step(3, 'merge 模式同样首槽非 B：候选数/池不缩水（spokeRecently 不是 B 也不凭空少人），B 可再入后位', () => {
  const bad = [];
  let laterB = 0;
  const seeds = Array.from({ length: 40 }, (_, i) => i + 1);
  for (const seed of seeds) {
    const rules = R({ pool_mode: 'merge', pool_size: 2, max_speakers_per_round: 2 });
    const r = pickSpeakers({
      text: '出来聊聊', members: [A, B, C, D], window: [winC], rules, roundSeed: seed, lastSpeakerId: B.id,
    });
    const base = pickSpeakers({
      text: '出来聊聊', members: [A, B, C, D], window: [winC], rules, roundSeed: seed,
    });
    const poolSame = JSON.stringify([...(r.poolIds ?? [])].sort()) === JSON.stringify([...(base.poolIds ?? [])].sort());
    const poolFull = Array.isArray(r.poolIds) && r.poolIds.length === 4 && [A.id, B.id, C.id, D.id].every((id) => r.poolIds.includes(id));
    const cond =
      r.speakers[0] !== B.id && poolFull && poolSame && r.lastSpeakerId === B.id && !r.lastSpeakerFallback &&
      r.speakers.length === 2 && new Set(r.speakers).size === 2;
    if (!cond) bad.push({ seed, speakers: r.speakers, poolIds: r.poolIds, basePool: base.poolIds });
    if (r.speakers.slice(1).includes(B.id)) laterB += 1;
  }
  // 旧基线里 merge seed 5 / 9 / 10 是 B 打头
  const old5 = pickSpeakers({
    text: '出来聊聊', members: [A, B, C, D], window: [winC],
    rules: R({ pool_mode: 'merge', pool_size: 2, max_speakers_per_round: 2 }), roundSeed: 5,
  });
  return {
    pass: bad.length === 0 && laterB > 0 && old5.speakers.join(',') === LEGACY_MERGE4[5],
    detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : `seeds=1..40 首槽全非 B，B 在后位出现 ${laterB} 次，pool 恒 4 人；旧 seed5=${old5.speakers.join(',')}`,
  };
});

// ================================================================ #4 现场形状：2 hosted + pool_size=4 + cap=2 不减员
await step(4, '两 hosted + pool_size=4 + cap=2 的现场形状：下一子轮仍选 2 人（不减员），首槽非 B', () => {
  const bad = [];
  for (let seed = 1; seed <= 20; seed++) {
    const r = pickSpeakers({
      text: '继续', members: [A, B], window: [], rules: R({ pool_size: 4, max_speakers_per_round: 9, max_speaks_per_agent: 2 }),
      roundSeed: seed, lastSpeakerId: B.id,
    });
    const cond =
      r.speakers.length === 2 && new Set(r.speakers).size === 2 &&
      r.speakers[0] !== B.id && r.speakers.includes(B.id) && r.speakers.includes(A.id) &&
      r.poolIds?.length === 2 && r.poolIds.includes(B.id) && !r.lastSpeakerFallback;
    if (!cond) bad.push({ seed, speakers: r.speakers, poolIds: r.poolIds, fb: r.lastSpeakerFallback });
  }
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : 'seeds=1..20 均为 2 人（A,B），首槽恒非 B；pool 两人含 B' };
});

// ================================================================ #5 want=1：同样能避开 B（旧逻辑会同 seed 选 B）
await step(5, 'want=1（pool_size=1 或 max_speakers_per_round=1）仍能避开 B；旧逻辑同 seed 选 B 的反例变绿', () => {
  const bad = [];
  // (a) pool_size=1
  for (let seed = 1; seed <= 20; seed++) {
    const r = pickSpeakers({
      text: '出来', members: [A, B], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 5 }),
      roundSeed: seed, lastSpeakerId: B.id,
    });
    if (!(r.speakers.length === 1 && r.speakers[0] === A.id && !r.lastSpeakerFallback)) {
      bad.push({ kind: 'pool_size=1', seed, speakers: r.speakers });
    }
  }
  const old5 = pickSpeakers({
    text: '出来', members: [A, B], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 5 }), roundSeed: 5,
  });
  const new5 = pickSpeakers({
    text: '出来', members: [A, B], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 5 }),
    roundSeed: 5, lastSpeakerId: B.id,
  });
  // (b) max_speakers_per_round=1（want = min(pool_size=3, budget=1) = 1）
  for (let seed = 1; seed <= 20; seed++) {
    const r = pickSpeakers({
      text: '出来', members: [A, B, C], window: [], rules: R({ pool_size: 3, max_speakers_per_round: 1 }),
      roundSeed: seed, lastSpeakerId: B.id,
    });
    if (!(r.speakers.length === 1 && r.speakers[0] !== B.id && !r.lastSpeakerFallback)) {
      bad.push({ kind: 'max=1', seed, speakers: r.speakers });
    }
  }
  return {
    pass: bad.length === 0 && old5.speakers.join(',') === 'B' && new5.speakers.join(',') === 'A',
    detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : `want=1×2 形状 seeds=1..20 全过；旧 seed5=${old5.speakers.join(',')} → 新=${new5.speakers.join(',')}`,
  };
});

// ================================================================ #6 唯一候选回退
await step(6, '唯一合格候选就是 B：回退 eligible 选中 B，lastSpeakerFallback=true，不空转', () => {
  const bad = [];
  // 单 hosted
  for (let seed = 1; seed <= 5; seed++) {
    const r = pickSpeakers({
      text: '出来', members: [B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2 }),
      roundSeed: seed, lastSpeakerId: B.id,
    });
    if (!(r.speakers.length === 1 && r.speakers[0] === B.id && r.reason === 'pooled' && r.lastSpeakerFallback === true && r.lastSpeakerId === B.id)) {
      bad.push({ kind: 'single', seed, speakers: r.speakers, reason: r.reason, fb: r.lastSpeakerFallback });
    }
  }
  // 另一人 disabled → 仍只有 B 合格
  const r2 = pickSpeakers({
    text: '出来', members: [{ ...A, enabled: 0 }, B], window: [],
    rules: R({ pool_size: 2, max_speakers_per_round: 2 }), roundSeed: 1, lastSpeakerId: B.id,
  });
  if (!(r2.speakers.length === 1 && r2.speakers[0] === B.id && r2.lastSpeakerFallback === true)) {
    bad.push({ kind: 'disabled-other', speakers: r2.speakers, fb: r2.lastSpeakerFallback });
  }
  // 阳性对照：firstPool 非空时没有 fallback
  const r3 = pickSpeakers({
    text: '出来', members: [A, B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2 }),
    roundSeed: 1, lastSpeakerId: B.id,
  });
  if (r3.lastSpeakerFallback) bad.push({ kind: 'control', fb: r3.lastSpeakerFallback });
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad) : `single seeds=1..5 全 fallback；disabled-other 也 fallback；双人对照无 fallback（${r3.speakers.join(',')}）` };
});

// ================================================================ #7 被自身阻挡 / noPool 不开后门
await step(7, '权重 0 / cooling / cap / attempted / 窗口 / noPool：B 被自身规则挡住时不因是 lastSpeaker 获选；eligible 空仍原 reason', () => {
  const bad = [];
  const check = (label, r, wantSpeakers, wantReason) => {
    const okShape = JSON.stringify(r.speakers) === JSON.stringify(wantSpeakers) && (!wantReason || r.reason === wantReason) && !r.lastSpeakerFallback;
    if (!okShape) bad.push({ label, speakers: r.speakers, reason: r.reason, fb: r.lastSpeakerFallback });
  };
  // 权重 0，仅 B：eligible 为空 → empty_pool
  check(
    'weight0-only',
    pickSpeakers({ text: '出来', members: [{ ...B, speak_weight: 0 }], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 1 }), roundSeed: 1, lastSpeakerId: B.id }),
    [], 'empty_pool',
  );
  // 权重 0 B + 正常 A → 只选 A
  check(
    'weight0-with-A',
    pickSpeakers({ text: '出来', members: [A, { ...B, speak_weight: 0 }], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2 }), roundSeed: 1, lastSpeakerId: B.id }),
    [A.id],
  );
  // cooling B + A → 只 A
  check(
    'cooling-B-with-A',
    pickSpeakers({ text: '出来', members: [A, B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2 }), roundSeed: 1, cooling: [B.id], lastSpeakerId: B.id }),
    [A.id],
  );
  // cooling B，仅 B → empty_pool
  check(
    'cooling-only-B',
    pickSpeakers({ text: '出来', members: [B], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 1 }), roundSeed: 1, cooling: [B.id], lastSpeakerId: B.id }),
    [], 'empty_pool',
  );
  // cap 用尽，仅 B → empty_pool
  check(
    'cap-only-B',
    pickSpeakers({
      text: '出来', members: [B], window: [], rules: R({ pool_size: 1, max_speakers_per_round: 1, max_speaks_per_agent: 1 }), roundSeed: 1,
      spokenThisRound: ['B'], deliveredThisRound: new Map([['B', 1]]), attemptedThisRound: new Map([['B', 1]]), lastSpeakerId: B.id,
    }),
    [], 'empty_pool',
  );
  // cap 用尽 B + A → 只 A
  check(
    'cap-B-with-A',
    pickSpeakers({
      text: '出来', members: [A, B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2, max_speaks_per_agent: 1 }), roundSeed: 1,
      spokenThisRound: ['B'], deliveredThisRound: new Map([['B', 1]]), attemptedThisRound: new Map([['B', 1]]), lastSpeakerId: B.id,
    }),
    [A.id],
  );
  // attempted 超上限（delivered 还是 0）→ B 仍出局
  check(
    'attempted-B-with-A',
    pickSpeakers({
      text: '出来', members: [A, B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2, max_speaks_per_agent: 1 }), roundSeed: 1,
      spokenThisRound: ['B'], deliveredThisRound: new Map([['B', 0]]), attemptedThisRound: new Map([['B', 2]]), lastSpeakerId: B.id,
    }),
    [A.id],
  );
  // noPool → pooled_off
  check(
    'noPool',
    pickSpeakers({ text: '出来', members: [A, B], window: [], rules: R({ pool_size: 2, max_speakers_per_round: 2 }), roundSeed: 1, noPool: true, lastSpeakerId: B.id }),
    [], 'pooled_off',
  );
  // 窗口已把 B 排除（pool_size=2、3 人里只进 A/C）→ lastSpeaker 不在 eligible，完全走旧逻辑（与不传逐项相同）
  for (let seed = 1; seed <= 10; seed++) {
    const rules = R({ pool_size: 2, max_speakers_per_round: 2, pool_mode: 'once' });
    const r = pickSpeakers({ text: '出来', members: [A, B, C], window: [winB], rules, roundSeed: seed, lastSpeakerId: B.id });
    const base = pickSpeakers({ text: '出来', members: [A, B, C], window: [winB], rules, roundSeed: seed });
    if (!(JSON.stringify(r.speakers) === JSON.stringify(base.speakers) && !r.speakers.includes(B.id) && r.lastSpeakerFallback !== true)) {
      bad.push({ label: 'window-not-eligible', seed, speakers: r.speakers, base: base.speakers, fb: r.lastSpeakerFallback });
    }
  }
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : 'weight0/cooling/cap/attempted/noPool/窗口 全过：没有开后门，reason 保持原值' };
});

// ================================================================ #8 显式 @B（exclusive）
await step(8, '显式 @B（exclusive）：B 仍第一位、reason=mention，不触发避让、不加随机池', () => {
  const bad = [];
  for (let seed = 1; seed <= 6; seed++) {
    const r = pickSpeakers({
      text: `@${B.handle} 请说`, members: [A, B, C], window: [],
      rules: R({ mention_mode: 'exclusive', pool_size: 2, max_speakers_per_round: 2 }), roundSeed: seed, lastSpeakerId: B.id,
    });
    const cond =
      r.speakers.length === 1 && r.speakers[0] === B.id && r.reason === 'mention' &&
      r.mentioned.includes(B.id) && !r.lastSpeakerFallback;
    if (!cond) bad.push({ seed, speakers: r.speakers, reason: r.reason, mentioned: r.mentioned });
  }
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad) : 'seeds=1..6 均为 [B] / mention（没有随机池成员混入）' };
});

// ================================================================ #9 plus + @B
await step(9, 'plus 下 @B + 其他候选：B 只走 mention，随机槽不再让 B 多一次；显式 @ 与随机抽分离', () => {
  const bad = [];
  for (let seed = 1; seed <= 12; seed++) {
    const rules = R({ mention_mode: 'plus', pool_size: 2, max_speakers_per_round: 3 });
    const r = pickSpeakers({
      text: `@${B.handle} 请说`, members: [A, B, C, D], window: [], rules, roundSeed: seed, lastSpeakerId: B.id,
    });
    const base = pickSpeakers({
      text: `@${B.handle} 请说`, members: [A, B, C, D], window: [], rules, roundSeed: seed,
    });
    const bCount = r.speakers.filter((x) => x === B.id).length;
    const cond =
      r.speakers[0] === B.id && bCount === 1 && r.speakers.length === 3 && new Set(r.speakers).size === 3 &&
      r.speakers.slice(1).every((x) => [A.id, C.id, D.id].includes(x)) && r.reason === 'mention' &&
      !r.lastSpeakerFallback && JSON.stringify(r.speakers) === JSON.stringify(base.speakers);
    if (!cond) bad.push({ seed, speakers: r.speakers, base: base.speakers, bCount, reason: r.reason });
  }
  return { pass: bad.length === 0, detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : 'seeds=1..12 全过：B 恰好 1 次且在第 1 位，随机 2 人来自 A/C/D' };
});

// ================================================================ #10 @别人（head 非空）时随机槽照样能选 B
await step(10, '显式 @别人使 head 非空：点名排前、随机槽照旧（可以选 B），head 非空不改变旧抽法', () => {
  const bad = [];
  let bInRandom = 0;
  for (let seed = 1; seed <= 16; seed++) {
    const rules = R({ mention_mode: 'plus', pool_size: 2, max_speakers_per_round: 3 });
    const r = pickSpeakers({
      text: `@${A.handle} 请说`, members: [A, B, C, D], window: [], rules, roundSeed: seed, lastSpeakerId: B.id,
    });
    const base = pickSpeakers({
      text: `@${A.handle} 请说`, members: [A, B, C, D], window: [], rules, roundSeed: seed,
    });
    const cond =
      r.speakers[0] === A.id && r.speakers.length === 3 && new Set(r.speakers).size === 3 &&
      JSON.stringify(r.speakers) === JSON.stringify(base.speakers) && r.reason === 'mention' && !r.lastSpeakerFallback;
    if (!cond) bad.push({ seed, speakers: r.speakers, base: base.speakers });
    if (r.speakers.includes(B.id)) bInRandom += 1;
  }
  return { pass: bad.length === 0 && bInRandom > 0, detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : `seeds=1..16 与不传 lastSpeakerId 逐项相同；B 进入随机槽 ${bInRandom} 次` };
});

// ================================================================ #11 复现实测坑：cap=2、两人都 delivered=1
await step(11, '复现实测坑：2 hosted/cap=2/两者 delivered=1/上轮末位 B → 下一子轮首槽≠B；同 seed 旧实现 [B,A] 反例变绿', () => {
  const rules = R({ pool_size: 4, max_speakers_per_round: 9, max_speaks_per_agent: 2 });
  const common = {
    text: '继续', members: [A, B], window: [winA, winB], rules, spokenThisRound: ['A', 'B'],
    deliveredThisRound: new Map([['A', 1], ['B', 1]]),
    attemptedThisRound: new Map([['A', 1], ['B', 1]]),
  };
  const bad = [];
  for (let seed = 1; seed <= 24; seed++) {
    const r = pickSpeakers({ ...common, roundSeed: seed, lastSpeakerId: B.id });
    const cond =
      r.speakers.length === 2 && new Set(r.speakers).size === 2 && r.speakers[0] !== B.id &&
      r.speakers.includes(A.id) && r.speakers.includes(B.id) && !r.lastSpeakerFallback;
    if (!cond) bad.push({ seed, speakers: r.speakers, fb: r.lastSpeakerFallback });
  }
  const old5 = pickSpeakers({ ...common, roundSeed: 5 });
  const new5 = pickSpeakers({ ...common, roundSeed: 5, lastSpeakerId: B.id });
  return {
    pass: bad.length === 0 && old5.speakers.join(',') === 'B,A' && new5.speakers.join(',') === 'A,B',
    detail: bad.length ? JSON.stringify(bad.slice(0, 3)) : `seeds=1..24 首槽全非 B、恒 2 人；seed5 旧=${old5.speakers.join(',')} 新=${new5.speakers.join(',')}`,
  };
});

// ================================================================ 隔离 DB 夹具（后续三组共用）
const hA = mkDbAgent('ls-h-a', '助甲', 'ls-ha');
const hB = mkDbAgent('ls-h-b', '助乙', 'ls-hb');
const hC = mkDbAgent('ls-h-c', '助丙', 'ls-hc');
const hExt = repo.insertAgent({ id: 'ls-ext', name: '外援', handle: 'ls-ext', kind: 'external', persona: '外部 agent。' });

const dbRules = { ...baseRules, rules_mode: 'custom' };
function newChat(title, members, rules) {
  return repo.insertChat({ kind: 'group', title, members, rules });
}
function sessionOf(chatId) {
  return repo.activeSession(chatId);
}
function addDbMsg(chatId, opts = {}) {
  return repo.appendMessage({
    id: opts.id,
    chatId,
    sessionId: sessionOf(chatId).id,
    senderKind: opts.senderKind ?? 'agent',
    senderId: opts.senderId ?? null,
    kind: opts.kind ?? 'text',
    status: opts.status ?? 'done',
    body: opts.body ?? { text: '' },
    attemptIdx: opts.attemptIdx ?? 0,
  });
}
function isDelivered(m) {
  if (m.status !== 'done') return false;
  if (m.kind === 'text') return (m.body?.text ?? '').trim().length > 0;
  return m.kind === 'sticker' || m.kind === 'file' || m.kind === 'image';
}
async function waitIdle(chatId, minDelivered = 0, timeout = 20000) {
  const t0 = Date.now();
  let stable = 0;
  while (Date.now() - t0 < timeout) {
    const list = repo.lastN(chatId, 300, { includeUnfinished: true, excludePass: false });
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const delivered = list.filter(isDelivered).length;
    if (!busy && delivered >= minDelivered) stable += 1;
    else stable = 0;
    if (stable >= 3 && Date.now() - t0 > 300) return list;
    await sleep(80);
  }
  return repo.lastN(chatId, 300, { includeUnfinished: true, excludePass: false });
}
const pickJsonOf = (m) => {
  try {
    return m?.pick_json ? JSON.parse(m.pick_json) : null;
  } catch {
    return null;
  }
};

// ================================================================ #12 真实 DB helper
await step(12, '真实 DB helper：按 seq DESC 取最近 done+isDeliveredMessage 的 hosted 消息；忽略 user/external/pass/tool_result/system_note/queued/streaming/error/aborted/撤回/空正文；空会话 undefined；尾部 gate-pass 不回退', () => {
  if (typeof repo.lastDeliveredSpeakerId !== 'function') throw new Error('repo.lastDeliveredSpeakerId 未导出（当前还没实现）');
  const chat = newChat('helper12', [hA.id, hB.id, hC.id, hExt.id], dbRules);
  const checks = [];
  const expect = (label, want) => {
    const got = repo.lastDeliveredSpeakerId(chat.id);
    checks.push({ label, want: want ?? 'undefined', got: got ?? 'undefined', ok: got === want });
  };
  expect('空会话', undefined);
  addDbMsg(chat.id, { senderKind: 'user', senderId: 'user:june', body: { text: '用户说的不算' } });
  expect('忽略 user', undefined);
  addDbMsg(chat.id, { senderId: hA.id, body: { text: '甲真正交付的发言' } });
  expect('取 hosted 交付甲', hA.id);
  addDbMsg(chat.id, { senderId: hExt.id, body: { text: '外部 agent 的话不算 hosted' } });
  expect('忽略 external', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, kind: 'pass', body: { text: '[pass] 不接话' } });
  expect('忽略 pass', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, kind: 'tool_result', body: { text: '工具结果不是发言' } });
  expect('忽略 tool_result', hA.id);
  addDbMsg(chat.id, { senderKind: 'system', senderId: null, kind: 'system_note', body: { text: '系统提示' } });
  expect('忽略 system_note', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, status: 'queued', body: { text: '' } });
  expect('忽略 queued', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, status: 'streaming', body: { text: '半截流式' } });
  expect('忽略 streaming', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, status: 'error', body: { text: 'error 残句' } });
  expect('忽略 error', hA.id);
  addDbMsg(chat.id, { senderId: hB.id, status: 'aborted', body: { text: 'aborted 残句' } });
  expect('忽略 aborted', hA.id);
  const recalled = addDbMsg(chat.id, { senderId: hC.id, body: { text: '撤回的话不算' } });
  expect('撤回前是丙', hC.id);
  repo.recallMessage(recalled.id);
  expect('忽略撤回', hA.id);
  addDbMsg(chat.id, { senderId: hC.id, body: { text: '   ' } });
  expect('忽略空白正文 done', hA.id);
  addDbMsg(chat.id, { senderId: hC.id, kind: 'sticker', body: { text: '[表情]' } });
  expect('表情算交付', hC.id);
  addDbMsg(chat.id, { senderId: hB.id, kind: 'file', body: { text: '[文件]' } });
  expect('文件算交付', hB.id);
  addDbMsg(chat.id, { senderId: hC.id, kind: 'image', body: { text: '[图]' } });
  expect('图片算交付', hC.id);
  addDbMsg(chat.id, { senderId: hA.id, kind: 'pass', body: { text: '[pass] gate 拒绝' } });
  expect('尾部 gate-pass 仍返回此前交付者', hC.id);
  addDbMsg(chat.id, { senderId: hExt.id, body: { text: '尾部 external 不算' } });
  expect('尾部 external 不算', hC.id);

  const otherChat = newChat('helper12-empty', [hA.id], dbRules);
  const other = repo.lastDeliveredSpeakerId(otherChat.id);
  const bad = checks.filter((c) => !c.ok);
  const repoSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'repo.ts'), 'utf8');
  const reuses = /export function lastDeliveredSpeakerId[\s\S]{0,2600}isDeliveredMessage\(/.test(repoSrc);
  return {
    pass: bad.length === 0 && other === undefined && reuses,
    detail: bad.length ? JSON.stringify(bad.slice(0, 4)) : `checks=${checks.length}/${checks.length}；空会话=${other === undefined ? 'undefined' : other}；复用 isDeliveredMessage=${reuses}`,
  };
});

// ================================================================ #13 preview → 实发窗口
await step(13, 'preview→实发时间窗：preview 用旧 lastSpeaker，期间插入一条已交付 agent 消息，startRoundFromMessage 按新 DB lastSpeaker 重算，不沿用旧预览；preview 仍 advisory', async () => {
  const pA = mkDbAgent('ls-p-a', '预甲', 'ls-pa');
  const pB = mkDbAgent('ls-p-b', '预乙', 'ls-pb');
  const pC = mkDbAgent('ls-p-c', '预丙', 'ls-pc');
  // LRU 排序想让 pool = [丙, 乙]：last_spoke_at 丙 100 < 乙 200 < 甲 300
  const raw = dbmod.getDb();
  raw.prepare('UPDATE agents SET last_spoke_at=? WHERE id=?').run(300, pA.id);
  raw.prepare('UPDATE agents SET last_spoke_at=? WHERE id=?').run(200, pB.id);
  raw.prepare('UPDATE agents SET last_spoke_at=? WHERE id=?').run(100, pC.id);

  const rules13 = {
    speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 20, pool_size: 2, pool_mode: 'once',
    agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 2, max_speaks_per_agent: 1,
    max_agent_chain: 10, maxAutoTurns: 10, poolBudget: 10, round_seed: 31337, auto_continue: false,
    cooldown_seconds: 0, cooldown_max: 0, cooldown_scope: 'continue', budget_max_tokens: 0, budget_max_cost: 0,
    safe_mode: false, rules_mode: 'custom',
  };
  const chat = newChat('preview13', [pA.id, pB.id, pC.id], rules13);
  addDbMsg(chat.id, { senderId: pA.id, body: { text: '旧发言：甲先开个头。' } });
  addDbMsg(chat.id, { senderId: pC.id, body: { text: '旧发言：丙接着说。' } });
  addDbMsg(chat.id, { senderId: pB.id, body: { text: '旧发言：乙收尾。' } }); // 旧 lastSpeaker = 乙

  const beforePreviewCount = repo.lastN(chat.id, 100, { includeUnfinished: true, excludePass: false }).length;
  const preview = orche.previewRound(chat.id, '该谁先来');
  const previewIds = (preview.speakers ?? []).map((s) => s.id);
  const afterPreviewCount = repo.lastN(chat.id, 100, { includeUnfinished: true, excludePass: false }).length;

  // preview→实发之间：丙新交付一条，lastSpeaker 从乙变丙
  addDbMsg(chat.id, { senderId: pC.id, body: { text: '新一轮：丙刚刚交付的新话。' } });

  const userMsg = addDbMsg(chat.id, { senderKind: 'user', senderId: 'user:june', body: { text: '该谁先来' } });
  const preStartPickJson = repo.getMessage(userMsg.id)?.pick_json ?? null;

  mock.clearMockScripts();
  mock.enqueueMockScript({ text: '先核对模型档位与省电档的差别。' });
  mock.enqueueMockScript({ text: '窗外下雨了，适合把日志翻一翻。' });
  mock.enqueueMockScript({ text: '把验收数字对一遍再收工。' });

  const chatFresh = repo.getChat(chat.id);
  const rulesFull = repo.chatRules(chatFresh);
  const session = sessionOf(chat.id);
  const started = orche.startRoundFromMessage({
    chat: chatFresh, session, rules: rulesFull, roundToken: 'rt-ls-13', roundStartedAt: Date.now(),
    triggerText: '该谁先来', textForPick: '该谁先来', sourceMessage: userMsg, sourceIsTrigger: true,
    brakeEpoch: currentBrakeEpoch(chat.id),
  });

  const afterStart = repo.getMessage(userMsg.id);
  const pj = pickJsonOf(afterStart);
  // 同输入对比纯函数（lastSpeaker 取旧乙 vs 新丙）
  const members = [pA, pB, pC].map((x) => repo.getAgent(x.id)).filter(Boolean);
  const win = repo.lastN(chat.id, rulesFull.pool_window, { excludePass: true });
  const pureOld = pickSpeakers({
    text: '该谁先来', members, window: win, rules: rulesFull, roundSeed: rulesFull.round_seed || 1,
    cooling: [], noPool: false, allAgents: repo.listAgents(), lastSpeakerId: pB.id,
  });
  const pureNew = pickSpeakers({
    text: '该谁先来', members, window: win, rules: rulesFull, roundSeed: rulesFull.round_seed || 1,
    cooling: [], noPool: false, allAgents: repo.listAgents(), lastSpeakerId: pC.id,
  });

  // 等真实 runRound 跑完（auto_continue=false，应该只有一子轮 2 人）
  const afterRun = await waitIdle(chat.id, 3 + 1 + 2);
  const runDelivered = afterRun.filter((m) => isDelivered(m) && m.sender_kind === 'agent' && (m.sender_id === pB.id || m.sender_id === pC.id));
  // 注意：pB/pC 之前已有旧消息，这里只数 sourceMessage.seq 之后的
  const freshDelivered = afterRun.filter((m) => isDelivered(m) && m.sender_kind === 'agent' && m.seq > userMsg.seq);

  const cond =
    previewIds.join(',') === `${pC.id},${pB.id}` && // 旧 lastSpeaker=乙 → 首槽避让到丙
    beforePreviewCount === afterPreviewCount && preStartPickJson === null && // preview 不落库
    started.speakers.join(',') === `${pB.id},${pC.id}` && // 新 lastSpeaker=丙 → 首槽避让到乙
    previewIds.join(',') !== started.speakers.join(',') &&
    pj && pj.speakers?.join(',') === started.speakers.join(',') && pj.lastSpeakerId === pC.id && !pj.lastSpeakerFallback &&
    pureOld.speakers.join(',') === previewIds.join(',') &&
    pureNew.speakers.join(',') === started.speakers.join(',') &&
    freshDelivered.length === 2;
  return {
    pass: !!cond,
    detail: `preview=${previewIds.join(',')} actual=${started.speakers.join(',')} pureOld=${pureOld.speakers.join(',')} pureNew=${pureNew.speakers.join(',')} pickJson=${JSON.stringify({ ls: pj?.lastSpeakerId, fb: pj?.lastSpeakerFallback, sp: pj?.speakers })} count ${beforePreviewCount}→${afterPreviewCount} prePickJson=${preStartPickJson} freshDelivered=${freshDelivered.length} runDelivered=${runDelivered.length}`,
  };
});

// ================================================================ #14 隔离 DB 自动接力集成
await step(14, '隔离 DB 自动接力集成（真实 runRound/runSubRound）：连续 turn_continue 的上轮末位≠下轮首位；pick_json 能读回 lastSpeakerId / lastSpeakerFallback', async () => {
  if (typeof repo.lastDeliveredSpeakerId !== 'function') throw new Error('repo.lastDeliveredSpeakerId 未导出（当前还没实现）');
  const qA = mkDbAgent('ls-q-a', '接甲', 'ls-qa');
  const qB = mkDbAgent('ls-q-b', '接乙', 'ls-qb');
  const rules14 = {
    speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 20, pool_size: 3, pool_mode: 'once',
    agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 2, max_speaks_per_agent: 3,
    max_agent_chain: 10, maxAutoTurns: 10, poolBudget: 10, round_seed: 1, auto_continue: true,
    cooldown_seconds: 0, cooldown_max: 0, cooldown_scope: 'continue', budget_max_tokens: 0, budget_max_cost: 0,
    safe_mode: false, rules_mode: 'custom',
  };
  const chat = newChat('auto14', [qA.id, qB.id], rules14);
  addDbMsg(chat.id, { senderId: qB.id, body: { text: '上一轮末位接乙说过的那句旧话。' } }); // 旧 lastSpeaker=qB

  const lines = [
    '先核对模型档位与省电档的差别。',
    '晚饭想吃热汤面，加一个卤蛋。',
    '这段代码的边界条件还得再看一遍。',
    '窗外下雨了，适合把日志翻一翻。',
    '刚才那条结论我保留意见。',
    '把验收数字对一遍再收工。',
    '这个接口的错误码需要重新编号。',
    '明天再跑一次全量套件。',
  ];
  mock.clearMockScripts();
  for (const t of lines) mock.enqueueMockScript({ text: t });

  const cont = [];
  const off = bus.onEvent((ev) => {
    if (ev.t !== 'turn_continue' || ev.chatId !== chat.id) return;
    let lastAtPick = null;
    try {
      lastAtPick = repo.lastDeliveredSpeakerId(chat.id) ?? null;
    } catch (e) {
      lastAtPick = 'ERR:' + String(e.message ?? e);
    }
    cont.push({ round: ev.round, speakers: ev.speakers, lastAtPick });
  });

  let sendResult;
  try {
    sendResult = await orche.sendUserMessage({ chatId: chat.id, text: '大家接着聊' });
  } finally {
    // 等这一轮彻底结束再核对
  }
  const list = await waitIdle(chat.id, 1 + 6);
  off();

  const delivered = list.filter(isDelivered);
  const trigger = list.find((m) => m.sender_kind === 'user');
  const pj = pickJsonOf(trigger);
  const newDelivered = list.filter((m) => isDelivered(m) && m.sender_kind === 'agent' && m.seq > trigger.seq);

  // 每个 turn_continue：它发出时 DB 里最后一条交付者（= 上一子轮末位）必须不等于下一子轮第一位
  const contBad = cont.filter((e) => !(Array.isArray(e.speakers) && e.speakers.length === 2 && e.lastAtPick && e.speakers[0] !== e.lastAtPick));
  const perAgent = {};
  for (const m of newDelivered) perAgent[m.sender_id] = (perAgent[m.sender_id] ?? 0) + 1;

  // 回退场景的 pick_json 回读：单 hosted 只有 B 一个合格候选
  const qC = mkDbAgent('ls-q-c', '落单丙', 'ls-qc');
  const rulesFallback = { ...rules14, auto_continue: false, max_speaks_per_agent: 1, pool_size: 1 };
  const chatFb = newChat('fallback14', [qC.id], rulesFallback);
  addDbMsg(chatFb.id, { senderId: qC.id, body: { text: '落单丙上一次交付的话。' } });
  mock.clearMockScripts();
  mock.enqueueMockScript({ text: '只有我一个人，也只能由我接这一句了。' });
  mock.enqueueMockScript({ text: '备用脚本，防万一。' });
  const fbSend = await orche.sendUserMessage({ chatId: chatFb.id, text: '你来说一句' });
  const fbList = await waitIdle(chatFb.id, 1 + 1);
  const fbTrigger = fbList.find((m) => m.sender_kind === 'user');
  const fbPj = pickJsonOf(fbTrigger);

  const cond =
    cont.length >= 2 && contBad.length === 0 &&
    sendResult.speakers.length === 2 && sendResult.speakers[0] !== qB.id &&
    newDelivered.length === 6 && perAgent[qA.id] === 3 && perAgent[qB.id] === 3 &&
    pj && pj.speakers?.join(',') === sendResult.speakers.join(',') && pj.lastSpeakerId === qB.id && pj.lastSpeakerFallback !== true &&
    fbSend.speakers.length === 1 && fbSend.speakers[0] === qC.id &&
    fbPj && fbPj.speakers?.join(',') === qC.id && fbPj.lastSpeakerId === qC.id && fbPj.lastSpeakerFallback === true;
  return {
    pass: !!cond,
    detail: `initial=${sendResult.speakers.join(',')} cont=${JSON.stringify(cont.map((e) => ({ r: e.round, sp: e.speakers, last: e.lastAtPick })))} newDelivered=${newDelivered.length} (${JSON.stringify(perAgent)}) pickJson=${JSON.stringify({ ls: pj?.lastSpeakerId, fb: pj?.lastSpeakerFallback, sp: pj?.speakers })} fb=${fbSend.speakers.join(',')} fbJson=${JSON.stringify({ ls: fbPj?.lastSpeakerId, fb: fbPj?.lastSpeakerFallback, sp: fbPj?.speakers })}`,
  };
});

// ================================================================ 清理与汇总
try {
  dbmod.closeDb();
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
const passed = results.filter((r) => r.pass).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
process.exit(passed === results.length && results.length === 14 ? 0 : 1);
