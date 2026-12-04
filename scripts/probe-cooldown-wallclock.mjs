/**
 * 探针：cooldown 是纯挂钟时间（wall clock）判定，所以「快轮」和「慢轮」结果不一样。
 * 这条在 spoken 是硬过滤时无所谓（一人一轮只说一次），
 * 一旦允许重入，它就成了决定性变量 —— 而且取决于模型有多慢。
 *
 * 跑：node --experimental-strip-types scripts\probe-cooldown-wallclock.mjs
 */
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { cooling } = await import(pathToFileURL(join(here, '..', 'apps', 'server', 'src', 'core', 'brakes.ts')).href);

const rules = {
  speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 10, pool_size: 2, pool_mode: 'once',
  agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 3, max_agent_chain: 6,
  maxAutoTurns: 6, poolBudget: 6, round_seed: 0, auto_continue: true,
  cooldown_seconds: 30, cooldown_max: 2, cooldown_scope: 'continue',
  budget_max_tokens: 0, budget_max_cost: 0,
};

const NOW = 1_800_000_000_000;
const msg = (id, ago) => ({ sender_kind: 'agent', sender_id: id, kind: 'text', created_at: NOW - ago, body: { text: 'x' } });

console.log('默认规则：cooldown_seconds=30 / cooldown_max=2\n');

// 场景 A：快轮（每个 agent 2 秒） —— 3 人群，A B C 各说一次，然后准备第 4 波重入 A
{
  const history = [msg('a', 6000), msg('b', 4000), msg('c', 2000)];
  console.log('【快轮】每人 2 秒跑完，现在准备第 4 波：');
  for (const id of ['a', 'b', 'c']) {
    console.log(`  ${id} 冷却=${cooling(id, history, rules, NOW)}  (本轮只说了 1 条，阈值 2)`);
  }
}

// 场景 B：慢轮（每个 agent 20 秒） —— 同样的发言序列，只是间隔拉长
{
  const history = [msg('a', 60000), msg('b', 40000), msg('c', 20000)];
  console.log('\n【慢轮】每人 20 秒跑完，同样准备第 4 波：');
  for (const id of ['a', 'b', 'c']) {
    console.log(`  ${id} 冷却=${cooling(id, history, rules, NOW)}`);
  }
}

// 场景 C：真正触发阈值 —— 同一个 agent 在 30 秒内说满 2 条
{
  const history = [msg('a', 20000), msg('a', 5000), msg('b', 1000)];
  console.log('\n【说满 2 条】a 在 30 秒内说了两条：');
  console.log(`  a 冷却=${cooling('a', history, rules, NOW)}  ← 阈值 2 达到`);
  console.log(`  b 冷却=${cooling('b', history, rules, NOW)}  ← 只 1 条`);
}

// 场景 D：刚说过的那条跨过 30 秒边界 → 立刻解除
{
  for (const ago of [28000, 31000]) {
    const history = [msg('a', ago), msg('a', ago - 2000)];
    console.log(`\n【边界】a 两条分别在 ${ago / 1000}s / ${(ago - 2000) / 1000}s 前：冷却=${cooling('a', history, rules, NOW)}`);
  }
}

console.log('\n结论：冷却只看墙上时钟（created_at），不看「第几轮」。');
console.log('      轮次跑得快 → 本轮自己说过的话还在窗口里 → 重入被拦；');
console.log('      轮次跑得慢（模型慢）→ 窗口自然滑过去 → 重入放行。');
console.log('      同一个配置，行为取决于模型延迟，不可复现。');
