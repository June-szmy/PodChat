/**
 * 变异验证：把探针 ①/⑦ 里盯的两道冷却过滤各拆掉一次，确认断言能红。
 * 不碰源码 —— 读 strategy.ts 原文，在内存里做替换，写到 tmp 下再动态 import。
 *
 * 跑：cd projects\podchat && node --experimental-strip-types scripts\probe-refill-lru-mutation.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcPath = join(here, '..', 'apps', 'server', 'src', 'core', 'strategy.ts');
const src = readFileSync(srcPath, 'utf8');

const MUTATIONS = [
  {
    name: 'M1 · 拆掉 LRU 补齐里的冷却过滤（:307）',
    from: "      .filter((a) => !pool.some((p) => p.id === a.id) && !cooling.has(a.id))",
    to: "      .filter((a) => !pool.some((p) => p.id === a.id))",
  },
  {
    name: 'M2 · 拆掉候选池里的冷却过滤（:300/:301）',
    from: `  let pool =
    mode === 'merge'
      ? poolBase.filter((a) => !cooling.has(a.id))
      : poolBase.filter((a) => !spokeRecently.has(a.id) && !cooling.has(a.id));`,
    to: `  let pool =
    mode === 'merge'
      ? poolBase
      : poolBase.filter((a) => !spokeRecently.has(a.id));`,
  },
];

const mk = (id, extra = {}) => ({ id, name: id, handle: `h_${id}`, persona: '', speak_weight: 1, last_spoke_at: 0, enabled: 1, ...extra });

const baseRules = {
  speak_policy: 'pooled', mention_mode: 'exclusive', pool_window: 10, pool_size: 2, pool_mode: 'once',
  agent_can_pass: false, gate_mode: 'off', min_speakers: 0, max_speakers_per_round: 3, max_agent_chain: 2,
  maxAutoTurns: 3, poolBudget: 3, round_seed: 0, auto_continue: false, cooldown_seconds: 0, cooldown_max: 2,
  cooldown_scope: 'continue', budget_max_tokens: 0, budget_max_cost: 0,
};

function runChecks(pickSpeakers) {
  const out = [];
  // ① 冷却不被 LRU 补回
  {
    const r = pickSpeakers({ text: '随便', members: [mk('a'), mk('b'), mk('c')], window: [], rules: { ...baseRules, pool_mode: 'once', pool_size: 2 }, roundSeed: 7, cooling: ['b', 'c'] });
    out.push({ key: '① 冷却不被补回', pass: !r.speakers.includes('b') && !r.speakers.includes('c'), detail: JSON.stringify(r.speakers) });
  }
  // ⑦ merge 也守冷却
  {
    const r = pickSpeakers({ text: '随便', members: [mk('a'), mk('b')], window: [{ sender_kind: 'agent', sender_id: 'a' }], rules: { ...baseRules, pool_mode: 'merge', pool_size: 2 }, roundSeed: 7, cooling: ['a'] });
    out.push({ key: '⑦ merge 守冷却', pass: !r.speakers.includes('a'), detail: JSON.stringify(r.speakers) });
  }
  // ② 本轮已说不被补回（对照组，两个变异都不该动它）
  {
    const r = pickSpeakers({ text: '随便', members: [mk('a'), mk('b'), mk('c')], window: [], rules: { ...baseRules, pool_mode: 'once', pool_size: 2 }, roundSeed: 7, spokenThisRound: ['b', 'c'] });
    out.push({ key: '② 本轮已说不被补回（对照）', pass: !r.speakers.includes('b') && !r.speakers.includes('c'), detail: JSON.stringify(r.speakers) });
  }
  return out;
}

const dir = join(here, '..', 'tmp', 'mutate');
mkdirSync(dir, { recursive: true });

// 基线
const base = runChecks((await import(pathToFileURL(srcPath).href)).pickSpeakers);
console.log('基线：');
for (const c of base) console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.key}  ${c.detail}`);

let allGood = base.every((c) => c.pass);
for (const [i, m] of MUTATIONS.entries()) {
  if (!src.includes(m.from)) {
    console.log(`\n${m.name}：★ 没匹配到原文，变异没做成（源码可能改过）`);
    allGood = false;
    continue;
  }
  const mutated = src.replace(m.from, m.to);
  const file = join(dir, `strategy-mut-${i + 1}.ts`);
  writeFileSync(file, mutated, 'utf8');
  const mod = await import(pathToFileURL(file).href + '?v=' + i);
  const res = runChecks(mod.pickSpeakers);
  const reds = res.filter((c) => !c.pass);
  console.log(`\n${m.name}：${reds.length} 条断言变红`);
  for (const c of res) console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.key}  ${c.detail}`);
  if (reds.length === 0) {
    console.log('  ★ 变异存活 —— 这个断言挡不住这次拆除');
    allGood = false;
  }
}

console.log(`\n${allGood ? '变异全部被杀，断言有效' : '有变异存活或基线失败'}`);
process.exit(allGood ? 0 : 1);
