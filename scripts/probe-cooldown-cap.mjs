/**
 * 探针：模拟 2 人群真的跑一轮接力，看「cooldown 会不会把 max_speaks 悄悄砍掉」。
 *
 * 这里不跑真 LLM —— 用 cooling() + 手写的抽人规则模拟，只为看清闸的相互作用。
 * 假设：每子轮 A/B 交替（最坏情况，池里永远只有两个人）。
 *
 * 跑：node --experimental-strip-types scripts\probe-cooldown-cap.mjs
 */
import { pathToFileURL } from 'node:url';
import { dirname, join, } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { cooling } = await import(pathToFileURL(join(here, '..', 'apps', 'server', 'src', 'core', 'brakes.ts')).href);

const rules = {
  speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 10, pool_size: 2, pool_mode: 'once',
  agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 3, max_agent_chain: 10,
  maxAutoTurns: 10, poolBudget: 10, round_seed: 0, auto_continue: true,
  cooldown_seconds: 30, cooldown_max: 2, cooldown_scope: 'continue',
  budget_max_tokens: 0, budget_max_cost: 0,
};

const T0 = 1_800_000_000_000;

/**
 * @param cap            每人本轮最多说几次（拟议新旋钮）
 * @param roundMs        每个子轮耗时（模型 + 工具的真实延迟）
 * @param cooldownMax    冷却阈值条数
 */
function simulate({ cap, roundMs, cooldownMax, label }) {
  const r = { ...rules, cooldown_max: cooldownMax };
  const history = []; // { sender, at }
  const spokeCount = { a: 0, b: 0 };
  const log = [];
  let now = T0;

  for (let round = 1; round <= 10; round++) {
    const hist = history.map((h) => ({ sender_kind: 'agent', sender_id: h.sender, kind: 'text', created_at: h.at, body: { text: 'x' } }));
    const pool = ['a', 'b'].filter(
      (id) => spokeCount[id] < cap && !cooling(id, hist, r, now),
    );
    if (pool.length === 0) {
      log.push(`第 ${round} 子轮：空池散场`);
      break;
    }
    // 交替：优先没说过/说得少的那个
    pool.sort((x, y) => spokeCount[x] - spokeCount[y]);
    const pick = pool[0];
    spokeCount[pick] += 1;
    history.push({ sender: pick, at: now });
    log.push(`第 ${round} 子轮：${pick} 发言（累计 ${spokeCount[pick]}）`);
    now += roundMs;
  }

  console.log(`\n【${label}】cap=${cap} roundMs=${roundMs} cooldown_max=${cooldownMax}`);
  for (const l of log) console.log('  ' + l);
  const total = spokeCount.a + spokeCount.b;
  console.log(`  → 实际总发言 ${total} 条（理论 = 2 × ${cap} = ${2 * cap}）${total < 2 * cap ? '  ★ 被冷却提前砍掉' : ''}`);
  return total;
}

console.log('════ 2 人群，模型很快（每子轮 3 秒）════');
simulate({ cap: 2, roundMs: 3000, cooldownMax: 2, label: 'cap=2 快轮' });
simulate({ cap: 3, roundMs: 3000, cooldownMax: 2, label: 'cap=3 快轮' });
simulate({ cap: 5, roundMs: 3000, cooldownMax: 2, label: 'cap=5 快轮' });

console.log('\n════ 2 人群，模型很慢（每子轮 20 秒）════');
simulate({ cap: 3, roundMs: 20000, cooldownMax: 2, label: 'cap=3 慢轮' });

console.log('\n════ 关掉冷却（cooldown_max=0）════');
simulate({ cap: 3, roundMs: 3000, cooldownMax: 0, label: 'cap=3 无冷却' });

console.log('\n结论：');
console.log('  · 冷却阈值 2 条 / 30 秒 → 任何 cap ≥ 3 在快轮里都被悄悄砍成 2。');
console.log('  · 慢轮（每子轮 > 15 秒）时窗口自然滑走，cap 才真的生效。');
console.log('  · 所以「cap 配了不生效」不是必然，而是取决于模型延迟 —— 这才是最坏的情况。');
