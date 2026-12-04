/**
 * 核千问在第二轮提的那个洞：cooldown 会不会把「本轮刚说的话」算进去？
 * 如果算，2 人群 cooldown_max=2 时 A 说完 → B 说完 → A 还在冷却里 → 空池，
 * max_speaks_per_agent 配多大都白搭。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcPath = join(here, '..', 'apps', 'server', 'src', 'core', 'brakes.ts');
const mod = await import(pathToFileURL(srcPath).href);
const { cooling, coolingApplies, shouldContinueRound, newRoundState, noteSpoke } = mod;

const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const rules = {
  speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 10, pool_size: 2, pool_mode: 'once',
  agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 3, max_agent_chain: 6,
  maxAutoTurns: 6, poolBudget: 6, round_seed: 0, auto_continue: true, cooldown_seconds: 30, cooldown_max: 2,
  cooldown_scope: 'continue', budget_max_tokens: 0, budget_max_cost: 0,
};

const NOW = 1_800_000_000_000;
const mkMsg = (senderId, agoMs) => ({
  sender_kind: 'agent', sender_id: senderId, kind: 'text', created_at: NOW - agoMs, body: { text: 'x' },
});

// ① 本轮刚说的两条，算不算冷却
{
  const history = [mkMsg('a', 5000), mkMsg('a', 2000)]; // a 两秒前刚说完第二条
  const isCooling = cooling('a', history, rules, NOW);
  ok(
    '① 本轮刚说的消息会被算进冷却（千问说的洞）',
    isCooling === true,
    `cooling(a)=${isCooling}  history=2 条都在 30s 内`,
  );
}

// ② 2 人群连续三轮：第 3 轮 a 是否已被自己的本轮消息锁死
{
  const history = [
    mkMsg('a', 8000), // 第 1 子轮
    mkMsg('b', 5000), // 第 2 子轮
    mkMsg('a', 2000), // 第 3 子轮（若允许重入，a 刚说过）
  ];
  const aCool = cooling('a', history, rules, NOW);
  const bCool = cooling('b', history, rules, NOW);
  ok('② 允许重入后，第 3 轮刚说过的那个人会立刻进冷却', aCool === true, `a=${aCool} b=${bCool}`);
  ok('③ 而另一个人才说 1 条，还没冷却', bCool === false, `b=${bCool}（只说过 1 条，阈值 2）`);
}

// ④ cooldown_max=1 时更早锁死
{
  const r1 = { ...rules, cooldown_max: 1 };
  const history = [mkMsg('a', 3000)];
  ok('④ cooldown_max=1 时，说一条就冷却（2 人群第 2 轮就没池）', cooling('a', history, r1, NOW) === true, '');
}

// ⑤ 对照：cooldown 关掉时不会锁
{
  const off = { ...rules, cooldown_seconds: 0 };
  const history = [mkMsg('a', 1000), mkMsg('a', 2000), mkMsg('a', 3000)];
  ok('⑤ cooldown_seconds=0 时完全不拦（默认值就是 30，所以默认会拦）', cooling('a', history, off, NOW) === false, '');
}

// ⑥ coolingApplies：首轮 scope=continue 不应用，接力轮应用
{
  ok('⑥ 首轮（scope=continue）不应用冷却', coolingApplies(rules, false) === false, '');
  ok('⑦ 接力轮一定应用冷却 ← 正是重入发生的地方', coolingApplies(rules, true) === true, '');
}

// ⑧ shouldContinueRound 里 spokeCount 完全没被读
{
  const src = readFileSync(srcPath, 'utf8');
  ok('⑧ shouldContinueRound 不读 spokeCount（这个闸对「一人吃光配额」无感）', !/spokeCount/.test(src.split('shouldContinueRound')[1] ?? ''), '');
}

const pass = results.filter((r) => r.pass).length;
console.log(`\ncooldown × 重入 探针：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
