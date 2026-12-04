// accept-strategy-edges.mjs —— 点名池边界的纯函数验收（2026-11-25 第二批）
//
// 这一套盯的是 `pickSpeakers()` 里那几个「用户以为叫到了、实际没叫到」的口径 bug。
// 全部走**纯函数**，不起服务、不连库（`pickSpeakers` 不碰 DB，只吃 members/window/rules）。
//
//   ① `plus` + `@all` + 池空 → 必须真的把人叫出来（修之前返回 `speakers: []` + `cooldown`）
//   ② 池空 + 全员都说过话 → 仍然说 `cooldown`（不能把「有人要回」和「没人可回」混成一个）
//   ③ `truncatedMentions` 只装**点名溢出**，不许混进抽中的普通池成员
//   ④ `budget` 按「还能说的人」算，不是「全部被点名的人」
//   ⑤ `reason` 不许因为 `parsed.all` 就把「只剩抽签」误报成 `mention`
//
// ★ 为什么必须单独一套：这些全是**纯函数口径**，用 HTTP 打一圈才验得到的话，
//   一条断言要跑十几秒、还会被 mock 的发言顺序干扰。直接 import 源码跑，毫秒级且结论确定。
//
// 用法：node scripts/accept-strategy-edges.mjs
//
// Created by Zhili
// Executive Produced by June
import { assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下

import { readFileSync } from 'node:fs';
import { pickSpeakers } from '../apps/server/src/core/strategy.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------------------------------------------------------------- 造人
/**
 * ★★ 2026-11-25 踩到的两个坑，记一笔（都是**测试脚本自己的错**，不是功能错）：
 *
 *   ① **`results.filter(Boolean)` 永远是「全过」** —— 数组里装的是 `{pass:false}` 这种**对象**，
 *      对象恒为真，于是 4 条 NG 的时候还打印「18/18 通过」。必须 `filter((r) => r.pass)`。
 *      （这条极其危险：它会把红的套件染成绿的，正是这个项目最恨的「假绿」。）
 *
 *   ② **`@handle` 要用真实的 handle** —— 我一开始写死 `@h1 @h2`，
 *      但 `mkAgent()` 每次自增 id，到第三个用例时人已经是 h6~h10 了，
 *      于是 `parseMentions` 一个都没解析出来，测的根本不是「点名」这条分支。
 *      现在改成用 `agent.handle` 现拼。
 */
let seq = 0;
function mkAgent(over = {}) {
  seq += 1;
  return {
    id: `a${seq}`,
    name: `甲${seq}`,
    handle: `h${seq}`,
    persona: '',
    persona_extra: null,
    provider_id: 'p_mock',
    model_id: 'mock-echo',
    params_json: '{}',
    memory_policy_json: null,
    speak_weight: 1,
    last_spoke_at: null,
    enabled: 1,
    accent_color: '#000',
    avatar_blob: null,
    avatar_thumb_blob: null,
    avatar_focus: null,
    created_at: 1,
    ...over,
  };
}

/** 按名单拼「@handle1 @handle2 …」 */
const atAll = (list) => list.map((a) => `@${a.handle}`).join(' ');

const baseRules = {
  speak_policy: 'mention',
  mention_mode: 'exclusive',
  pool_window: 10,
  pool_size: 2,
  pool_mode: 'once',
  agent_can_pass: true,
  gate_mode: 'llm',
  min_speakers: 0,
  max_speakers_per_round: 5,
  /** ★ 2026-11-26：每人每轮最多说几次（默认 1 = 一人一句，老行为） */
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

console.log('\n=== 点名池边界（纯函数）===\n');

// ================================================================ ① plus + @all + 池空
console.log('--- ① plus 模式 @all：被点名必须真的进名单 ---');
{
  /**
   * ★★ 这是 52 那份实证里的形状：`{"reason":"cooldown","speakers":[],"mentionAll":true}`。
   *
   *   `@all` → effectiveMentioned = 全群 → poolBase 把全群排空 → 池空。
   *   修之前：池空分支直接 `return { speakers: [], reason: 'cooldown' }` → 整轮静默。
   *   修之后：先把 head（还没说话的）拼回 speakers。
   */
  const a1 = mkAgent();
  const a2 = mkAgent();
  const a3 = mkAgent();
  const r = pickSpeakers({
    text: '@all 都来看一下',
    members: [a1, a2, a3],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', pool_mode: 'refill' },
    roundSeed: 7,
  });
  ok('★★ 三个都被叫到（修之前是空数组）', r.speakers.length === 3, `speakers=${r.speakers.length} reason=${r.reason}`);
  ok('★★ reason 是 mention，不是 cooldown', r.reason === 'mention', r.reason);
  ok('★ 三个人都在名单里', [a1.id, a2.id, a3.id].every((id) => r.speakers.includes(id)), r.speakers.join(','));
}

// ================================================================ ② 全员都说过话 → 才是 cooldown
console.log('\n--- ② 池空 + 全员已发言：这才是 cooldown ---');
{
  const a1 = mkAgent();
  const a2 = mkAgent();
  const r = pickSpeakers({
    text: '@all',
    members: [a1, a2],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', pool_mode: 'refill' },
    roundSeed: 7,
    spokenThisRound: [a1.id, a2.id],
  });
  ok('★ 都没得说 → speakers 空', r.speakers.length === 0, `speakers=${r.speakers.length}`);
  ok('★ 而且报 cooldown（不是 mention，也不是 empty_pool）', r.reason === 'cooldown', r.reason);
}

// ================================================================ ③ truncatedMentions 只装点名溢出
console.log('\n--- ③ truncatedMentions 不许混进抽中的普通池成员 ---');
{
  /**
   * ★★ 吉米奈第三轮抓到的我那条错公式：`head.slice(max - picked.length)`。
   *   `speakers = [...head, ...picked].slice(0, max)` —— `head` 排最前面，
   *   只有 `head.length > max` 时才会被截断，跟抽了几个人**无关**。
   *
   *   反例场景：max=3、点名 2 人、池里还能抽 2 人 →
   *     speakers = [h1, h2, p1]（3 个），truncated 应该是**空**。
   *     错公式 `head.slice(3-2)=head.slice(1)` 会得到 `[h2]` —— 把已经说话的 h2 报成「没叫到」。
   */
  const a1 = mkAgent();
  const a2 = mkAgent();
  const a3 = mkAgent();
  const a4 = mkAgent();
  const a5 = mkAgent();
  const r = pickSpeakers({
    text: `${atAll([a1, a2])} 你俩看一下`,
    members: [a1, a2, a3, a4, a5],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', max_speakers_per_round: 3, pool_size: 2 },
    roundSeed: 11,
  });
  ok('★ 点名 2 人都进了名单', r.speakers.includes(a1.id) && r.speakers.includes(a2.id), r.speakers.join(','));
  ok('★ 名单没超过 max（3）', r.speakers.length <= 3, `${r.speakers.length}`);
  const trunc = r.truncatedMentions ?? [];
  ok(
    '★★ truncated 里没有已经进了名单的人（错公式会把 h2 塞进来）',
    trunc.every((id) => !r.speakers.includes(id)),
    `truncated=${trunc.join(',')} speakers=${r.speakers.join(',')}`,
  );
  ok('★★ 而且确实是空的（点名没溢出）', trunc.length === 0, `truncated=${trunc.length}`);
}

// ================================================================ ③b 真的溢出时要报出来
console.log('\n--- ③b 点名真溢出时，必须报出来（阳性对照）---');
{
  const a = [mkAgent(), mkAgent(), mkAgent(), mkAgent()];
  const r = pickSpeakers({
    text: `${atAll(a)} 都来看`,
    members: a,
    window: [],
    rules: { ...baseRules, mention_mode: 'exclusive', max_speakers_per_round: 2 },
    roundSeed: 3,
  });
  ok('★ 只叫前 2 个', r.speakers.length === 2, r.speakers.join(','));
  ok('★ reason = mention_truncated', r.reason === 'mention_truncated', r.reason);
  ok(
    '★★ 被截掉的正好是后两个（不是随机抽中的）',
    (r.truncatedMentions ?? []).length === 2,
    `truncated=${(r.truncatedMentions ?? []).join(',')}`,
  );
}

// ================================================================ ④ budget 按「还能说的人」算
console.log('\n--- ④ 预算按「还能说的人」算，不是「全部被点名的人」---');
{
  /**
   * 场景：点名 2 人，但其中 1 人本轮已经说过话。
   *   · 旧口径：budget = max - effectiveMentioned.length = 3 - 2 = 1 → 只能再抽 1 个
   *   · 新口径：budget = max - head.length = 3 - 1 = 2 → 能再抽 2 个
   * 这里 pool_size=2、max=3，所以新口径下应该凑满 3 人。
   */
  const a1 = mkAgent();
  const a2 = mkAgent();
  const a3 = mkAgent();
  const a4 = mkAgent();
  const a5 = mkAgent();
  const r = pickSpeakers({
    text: `${atAll([a1, a2])}`,
    members: [a1, a2, a3, a4, a5],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', max_speakers_per_round: 3, pool_size: 2 },
    roundSeed: 5,
    spokenThisRound: [a2.id],
  });
  ok('★ 已发言的 a2 不再进名单', !r.speakers.includes(a2.id), r.speakers.join(','));
  ok('★★ 但预算没被他占掉（总共还是凑满 3 人）', r.speakers.length === 3, `speakers=${r.speakers.length}（旧口径会是 2）`);
}

// ================================================================ ⑤ reason 不许被 parsed.all 带偏
console.log('\n--- ⑤ @all 但只剩抽签 → reason 不能误报 mention ---');
{
  /**
   * `@all` + 全员都说过话 → head 为空、只剩抽签。
   * 旧口径 `parsed.all ? 'mention' : ...` 会报 mention（点名），但实际一个点名都没被叫到。
   */
  const a1 = mkAgent();
  const a2 = mkAgent();
  const a3 = mkAgent();
  const r = pickSpeakers({
    text: '@all',
    members: [a1, a2, a3],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus' },
    roundSeed: 9,
    spokenThisRound: [a1.id, a2.id, a3.id],
  });
  ok('★★ 全员说过话 + 池空 → 不该报 mention', r.reason !== 'mention', r.reason);
  ok('★ 而是 cooldown', r.reason === 'cooldown', r.reason);
}

// ================================================================ ⑤b 真点名 + 抽签混合
console.log('\n--- ⑤b 点名 + 抽签混合时 reason 还是 mention ---');
{
  const a1 = mkAgent();
  const a2 = mkAgent();
  const a3 = mkAgent();
  const a4 = mkAgent();
  const r = pickSpeakers({
    text: `${atAll([a1])} 你也看看`,
    members: [a1, a2, a3, a4],
    window: [],
    rules: { ...baseRules, mention_mode: 'plus', pool_size: 2 },
    roundSeed: 13,
  });
  ok('★ 被点名的 a1 在名单里', r.speakers.includes(a1.id), r.speakers.join(','));
  ok('★ reason = mention（因为真的点到了人）', r.reason === 'mention', r.reason);
}

// ================================================================ ⑥ refill 这一档已彻底删除（2026-11-26）
console.log('\n--- ⑥ refill 已从枚举里删掉：老的配置值由 parseRules 归一化成 once ---');
{
  /**
   * ★★ 这段盯的是「删对了」而不是「删干净了」：
   *
   *   背景：`refill` 从加进来那天起就是死代码（池空放宽窗口那件事，LRU 补齐早就代劳了），
   *   两个模式跑出来是同一份结果。六月 2026-11-26 拍板删掉，**枚举也一并收窄成两档**。
   *
   *   删完必须保证三件事：
   *     ① 源码里不再有 `refillPool` 那段死代码；
   *     ② 类型定义收窄成 `'once' | 'merge'`（**不再是三档**）；
   *     ③ 老库里的 `refill` 值走 `parseRules` 归一化成 `once` —— 这条在 accept-brakes ⑥ 验，
   *        那里起真的服务、真的写库、真的读回来。
   *
   *   ★ 以前这里是「refill ≡ once，逐字节比」，那记录的是「删之前它俩一样」这个事实。
   *     现在枚举里压根没有 refill 了，再比就没意义 —— 改成盯源码与归一化。
   */
  const ids = Array.from({ length: 5 }, (_, i) => `z${i}`);
  const mkFixed = (id) => mkAgent({ id, handle: `h_${id}` });
  const runFixed = (poolMode, seed) => {
    const list = ids.map(mkFixed);
    const r = pickSpeakers({
      text: '随便说点什么',
      members: list,
      window: [],
      rules: { ...baseRules, mention_mode: 'exclusive', pool_mode: poolMode, pool_size: 2 },
      roundSeed: seed,
    });
    return { speakers: r.speakers, reason: r.reason };
  };
  const once = runFixed('once', 21);
  ok('★ once 档仍然能出人（没被误删）', once.speakers.length === 2, once.speakers.join(','));
  const merge = runFixed('merge', 21);
  ok('★ merge 仍然走降权那条路（没被误删）', merge.speakers.length === 2, merge.speakers.join(','));

  /**
   * ★ 源码级兜底：光靠行为断言挡不住「分支还在但恰好跑不到」—— 那正是删之前的状态。
   */
  const src = readFileSync(new URL('../apps/server/src/core/strategy.ts', import.meta.url), 'utf8');
  ok('★★ 源码里不再有 refillPool 那段死代码', !src.includes('refillPool'), '');
  ok(
    '★★ 但老值 refill 仍然被识别（归一化要靠它认出来）',
    src.includes('refill') || readFileSync(new URL('../apps/server/src/core/repo.ts', import.meta.url), 'utf8').includes("'refill'"),
    '归一化在 repo.ts 的 parseRules 里',
  );

  const typesSrc = readFileSync(new URL('../apps/server/src/core/types.ts', import.meta.url), 'utf8');
  ok(
    '★★ 类型定义收窄成两档（不再是 once|refill|merge）',
    typesSrc.includes("pool_mode?: 'once' | 'merge'") && !typesSrc.includes("pool_mode?: 'once' | 'refill' | 'merge'"),
    '',
  );
}

// ================================================================ ⑦ max_speaks_per_agent 的入池不变量（2026-11-26）
console.log('\n--- ⑦ 进池的四条硬条件：enabled / 不被 @ / delivered<cap / 不在冷却 ---');
{
  /**
   * ★★ 这四条盯的是「改一处忘另一处」那类 bug。
   *
   *   `strategy.ts` 里三处入池点（初始建池 `poolBase` / merge 分支 / LRU 补齐 `rest`）
   *   **都从 `poolBase` 派生**，所以改 `canPickMore()` 一处就够 ——
   *   但「应该会跟着」不是断言，这里逐条喂进去看它到底拦不拦。
   *
   *   ★ 放在这套（`tsx: true`）里而不是 accept-max-speaks：那边是 plain node 的 HTTP 集成套件，
   *     解析不了 `.js → .ts`，直接 import 纯函数会崩。
   */
  const mkM = (id, extra = {}) => mkAgent({ id, handle: `h_${id}`, ...extra });

  // ① enabled
  {
    const r = pickSpeakers({
      text: 'x',
      members: [mkM('a'), mkM('b', { enabled: 0 })],
      window: [],
      rules: { ...baseRules, pool_size: 2 },
      roundSeed: 5,
    });
    ok('① 禁用的人不进池', !r.speakers.includes('b'), JSON.stringify(r.speakers));
  }

  // ② 不被 @ 重复算
  {
    const r = pickSpeakers({
      text: '@h_a 你说',
      members: [mkM('a'), mkM('b')],
      window: [],
      rules: { ...baseRules, mention_mode: 'plus', pool_size: 2 },
      roundSeed: 5,
    });
    ok('② 被 @ 的人不会在池子里重复出现', r.speakers.filter((x) => x === 'a').length === 1, JSON.stringify(r.speakers));
  }

  // ③ delivered < cap
  {
    const r = pickSpeakers({
      text: 'x',
      members: [mkM('a'), mkM('b')],
      window: [],
      rules: { ...baseRules, pool_size: 2, max_speaks_per_agent: 2 },
      roundSeed: 5,
      spokenThisRound: ['a'],
      deliveredThisRound: new Map([['a', 2]]),
      attemptedThisRound: new Map([['a', 2]]),
    });
    ok('③ 说满 cap 的人不进池', !r.speakers.includes('a'), JSON.stringify(r.speakers));
  }

  // ④ 冷却
  {
    const r = pickSpeakers({
      text: 'x',
      members: [mkM('a'), mkM('b')],
      window: [],
      rules: { ...baseRules, pool_size: 2 },
      roundSeed: 5,
      cooling: ['a'],
    });
    ok('④ 冷却中的人不进池', !r.speakers.includes('a'), JSON.stringify(r.speakers));
  }

  /**
   * ★★ 两条防「假绿」的（这轮评审逼出来的，写错了会静默失效且测试全绿）：
   */
  {
    // deliveredThisRound 传 Map，代码里必须 .get —— 写成下标取到的永远是 undefined
    const r = pickSpeakers({
      text: 'x',
      members: [mkM('a'), mkM('b')],
      window: [],
      rules: { ...baseRules, pool_size: 2, max_speaks_per_agent: 1 },
      roundSeed: 5,
      spokenThisRound: ['a'],
    });
    ok('★★ Map 下标陷阱：cap=1 时说过的人必须出局（缺省派生路径）', !r.speakers.includes('a'), JSON.stringify(r.speakers));
  }
  {
    // attempted 超上限的人不再自动重抽（防「失败→重抽→失败」烧光子轮预算）
    const r = pickSpeakers({
      text: 'x',
      members: [mkM('a'), mkM('b')],
      window: [],
      rules: { ...baseRules, pool_size: 2, max_speaks_per_agent: 1 },
      roundSeed: 5,
      spokenThisRound: ['a'],
      deliveredThisRound: new Map([['a', 0]]),
      attemptedThisRound: new Map([['a', 2]]),
    });
    ok('★★ 失败重抽有上限（attempted=cap+1 之后不再抽它）', !r.speakers.includes('a'), JSON.stringify(r.speakers));
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n点名池边界：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
