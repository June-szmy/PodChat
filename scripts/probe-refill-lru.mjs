/**
 * 探针：LRU 补齐（strategy.ts :304-309）到底会不会把「硬条件」的人补回来？
 * 三位评审都怀疑这里会绕过 冷却 / 本轮已说 / 被 @ / 未启用 —— 逐条实测。
 * 同时验证「once 与 refill 现在完全等价」这个删除前提。
 *
 * 跑：cd projects\podchat && node node_modules\tsx\dist\cli.mjs scripts\probe-refill-lru.mjs
 * 只读、纯函数、不碰库。
 */
import { pickSpeakers } from '../apps/server/src/core/strategy.ts';

const baseRules = {
  speak_policy: 'pooled',
  mention_mode: 'exclusive',
  pool_window: 10,
  pool_size: 2,
  pool_mode: 'once',
  agent_can_pass: false,
  gate_mode: 'off',
  min_speakers: 0,
  max_speakers_per_round: 3,
  max_agent_chain: 2,
  maxAutoTurns: 3,
  poolBudget: 3,
  round_seed: 0,
  auto_continue: false,
  cooldown_seconds: 0,
  cooldown_max: 2,
  cooldown_scope: 'continue',
  budget_max_tokens: 0,
  budget_max_cost: 0,
};

const mk = (id, extra = {}) => ({
  id,
  name: id,
  handle: `h_${id}`,
  persona: '',
  speak_weight: 1,
  last_spoke_at: 0,
  enabled: 1,
  ...extra,
});

const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

// ---- ① 冷却中的人会不会被 LRU 补回来
{
  const r = pickSpeakers({
    text: '随便',
    members: [mk('a'), mk('b'), mk('c')],
    window: [],
    rules: { ...baseRules, pool_mode: 'once', pool_size: 2 },
    roundSeed: 7,
    cooling: ['b', 'c'],
  });
  ok('① 冷却中的人不会被 LRU 补齐补回来', !r.speakers.includes('b') && !r.speakers.includes('c'), `speakers=${JSON.stringify(r.speakers)} reason=${r.reason}`);
}

// ---- ② 本轮已说过的人会不会被补回来
{
  const r = pickSpeakers({
    text: '随便',
    members: [mk('a'), mk('b'), mk('c')],
    window: [],
    rules: { ...baseRules, pool_mode: 'once', pool_size: 2 },
    roundSeed: 7,
    spokenThisRound: ['b', 'c'],
  });
  ok('② 本轮已说过的人不会被补回来（once 就是严格一人一句）', !r.speakers.includes('b') && !r.speakers.includes('c'), `speakers=${JSON.stringify(r.speakers)}`);
}

// ---- ③ 被 @ 排除的人不会在池子里重复出现
{
  const r = pickSpeakers({
    text: '@h_b 你来说',
    members: [mk('a'), mk('b'), mk('c')],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', pool_mode: 'once', pool_size: 2 },
    roundSeed: 7,
  });
  const bCount = r.speakers.filter((x) => x === 'b').length;
  ok('③ 被 @ 的人不会在池子里被重复算一次', bCount === 1, `speakers=${JSON.stringify(r.speakers)}`);
}

// ---- ④ 未启用的人不会被补回来
{
  const r = pickSpeakers({
    text: '随便',
    members: [mk('a'), mk('b', { enabled: 0 }), mk('c', { enabled: 0 })],
    window: [],
    rules: { ...baseRules, pool_mode: 'once', pool_size: 2 },
    roundSeed: 7,
  });
  ok('④ 未启用的人不会被补回来', r.speakers.length === 1 && r.speakers[0] === 'a', `speakers=${JSON.stringify(r.speakers)}`);
}

// ---- ⑤ 软条件（窗口）确实会被放宽 —— 这是 LRU 的设计意图
{
  const r = pickSpeakers({
    text: '随便',
    members: [mk('a', { last_spoke_at: 300 }), mk('b', { last_spoke_at: 100 })],
    window: [
      { sender_kind: 'agent', sender_id: 'a' },
      { sender_kind: 'agent', sender_id: 'b' },
    ],
    rules: { ...baseRules, pool_mode: 'once', pool_size: 2 },
    roundSeed: 7,
  });
  ok(
    '⑤ 窗口里说过话的人会被 LRU 补回来（设计意图，不是 bug）',
    r.speakers.length === 2,
    `speakers=${JSON.stringify(r.speakers)} poolIds=${JSON.stringify(r.poolIds)}`,
  );
}

// ---- ⑥ once 与 refill 在当前实现下完全等价
{
  const run = (mode) =>
    pickSpeakers({
      text: '随便',
      members: [mk('a'), mk('b'), mk('c'), mk('d'), mk('e')],
      window: [],
      rules: { ...baseRules, pool_mode: mode, pool_size: 2 },
      roundSeed: 21,
    });
  const once = run('once');
  const refill = run('refill');
  ok(
    '⑥ once 与 refill 当前完全等价（删除的前提条件仍成立）',
    JSON.stringify({ s: once.speakers, r: once.reason }) === JSON.stringify({ s: refill.speakers, r: refill.reason }),
    `once=${JSON.stringify(once.speakers)} refill=${JSON.stringify(refill.speakers)}`,
  );
}

// ---- ⑦ merge 也守冷却（群里那条异议作废的实证）
{
  const r = pickSpeakers({
    text: '随便',
    members: [mk('a'), mk('b')],
    window: [{ sender_kind: 'agent', sender_id: 'a' }],
    rules: { ...baseRules, pool_mode: 'merge', pool_size: 2 },
    roundSeed: 7,
    cooling: ['a'],
  });
  ok('⑦ merge 也守冷却（「merge 绕过冷却」那条异议不成立）', !r.speakers.includes('a'), `speakers=${JSON.stringify(r.speakers)}`);
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nrefill/LRU 探针：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
