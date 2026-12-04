/**
 * 探针：偏好「说得少的人优先」到底有没有现成实现？
 * 吉米奈主张甲 + 隐式「未发言优先」，这条要核实是不是白捡。
 */
import { pickSpeakers } from '../apps/server/src/core/strategy.ts';

const baseRules = {
  speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 10, pool_size: 2, pool_mode: 'once',
  agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 3, max_agent_chain: 6,
  maxAutoTurns: 6, poolBudget: 6, round_seed: 0, auto_continue: true, cooldown_seconds: 0, cooldown_max: 0,
  cooldown_scope: 'continue', budget_max_tokens: 0, budget_max_cost: 0,
};
const mk = (id, extra = {}) => ({ id, name: id, handle: `h_${id}`, persona: '', speak_weight: 1, last_spoke_at: 0, enabled: 1, ...extra });

// 场景：4 人群，a/b 已经各说过 2 条，c/d 一条没说。
// 现状（若允许重入）会不会「次数少的优先」？
{
  const members = [mk('a'), mk('b'), mk('c'), mk('d')];
  // 模拟「允许重入」：spokenThisRound 只传 [] 不传 a/b，等于他们能进池
  const r = pickSpeakers({ text: '继续', members, window: [], rules: { ...baseRules, pool_size: 3 }, roundSeed: 42 });
  console.log('不传 spokenThisRound（等价于全员可进池）:');
  console.log('  speakers =', JSON.stringify(r.speakers));
  console.log('  poolIds  =', JSON.stringify(r.poolIds));
}

// 对照：last_spoke_at 不同时，LRU 补齐会不会按它排
{
  const members = [
    mk('a', { last_spoke_at: 500 }),
    mk('b', { last_spoke_at: 100 }),
    mk('c', { last_spoke_at: 900 }),
  ];
  const win = [
    { sender_kind: 'agent', sender_id: 'a' },
    { sender_kind: 'agent', sender_id: 'b' },
    { sender_kind: 'agent', sender_id: 'c' },
  ];
  const r = pickSpeakers({ text: '继续', members, window: win, rules: { ...baseRules, pool_size: 2 }, roundSeed: 3 });
  console.log('\n窗口里三人全说过（都要走 LRU 补齐）:');
  console.log('  speakers =', JSON.stringify(r.speakers), '（LRU 应把 last_spoke_at 最早的那个排前面）');
  console.log('  poolIds  =', JSON.stringify(r.poolIds));
}

// 关键：speak_weight 是全群统一的 1，没有任何「说得少 → 权重高」的逻辑
{
  const members = [mk('a'), mk('b')];
  const r1 = pickSpeakers({ text: 'x', members, window: [], rules: { ...baseRules, pool_size: 1 }, roundSeed: 11 });
  const r2 = pickSpeakers({ text: 'x', members, window: [], rules: { ...baseRules, pool_size: 1 }, roundSeed: 11 });
  console.log('\n同一 seed 两次抽取是否一致（可复现性）:', JSON.stringify(r1.speakers) === JSON.stringify(r2.speakers), JSON.stringify(r1.speakers));
}
