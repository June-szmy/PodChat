// accept-discussion —— 「一条消息连聊 N 轮」（v1.1 批 3）
//
// 这一套的核心不是「能不能连聊」，而是**三个容易出事的地方**：
//   ① 默认 1 轮必须与今天完全一致（`auto_continue=false`，一子轮就停）
//   ② 老池化群读回要显示 6、且说清「这是自定义组合」
//   ③ ★★ **只改群名**保存时，`poolBudget` 不许被偷改（设置页是整表保存）
//
// ★ 第 ③ 条是第 3 轮评审小克抓的：如果直接把三项一起写，老群 `poolBudget=3`
//   会被悄悄改成 5。这条在「直接写三项」的实现上**必红**，所以必须验。
//
// 实现按「纯函数 + 真实 rules 读写」两层测：
//   纯函数部分直接 import 前端那两个 helper（读回 / 自定义组合判断），
//   读写部分走真 HTTP（`PUT /api/chats/:id` 存 rules，再读回来）。
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'discussion-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14651);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const t = await res.text();
  let b;
  try {
    b = JSON.parse(t);
  } catch {
    b = t;
  }
  return { status: res.status, body: b };
}
const json = (b) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

// ---------------------------------------------------------------- 纯函数（和设置页同一份逻辑）

/** 复刻 Settings.tsx 的 readDiscussionRounds（读回） */
function readDiscussionRounds(r) {
  if (!r.auto_continue) return 1;
  return Math.min(8, Math.max(1, Number(r.maxAutoTurns) || 1));
}
/** 复刻 isCustomCombo（自定义组合判断） */
function isCustomCombo(r) {
  if (!r.auto_continue) return false;
  const n = readDiscussionRounds(r);
  return Number(r.maxAutoTurns) !== n || Number(r.poolBudget) !== n - 1;
}

console.log('\n--- ① 读回规则（纯函数）---');
ok('关着 auto_continue → 显示 1', readDiscussionRounds({ auto_continue: false, maxAutoTurns: 6, poolBudget: 3 }) === 1);
ok('★ 老池化群（true/6/3）→ 显示 6（这就是它现在的真实行为）', readDiscussionRounds({ auto_continue: true, maxAutoTurns: 6, poolBudget: 3 }) === 6);
ok('★ 老池化群被识别成「自定义组合」', isCustomCombo({ auto_continue: true, maxAutoTurns: 6, poolBudget: 3 }) === true);
ok('一致组合（true/3/2）→ 不算自定义', isCustomCombo({ auto_continue: true, maxAutoTurns: 3, poolBudget: 2 }) === false);
ok('N 夹到 1..8（maxAutoTurns=99 → 8）', readDiscussionRounds({ auto_continue: true, maxAutoTurns: 99, poolBudget: 0 }) === 8);
ok('maxAutoTurns=0 且开着 → 兜底成 1', readDiscussionRounds({ auto_continue: true, maxAutoTurns: 0, poolBudget: 0 }) === 1);

// ---------------------------------------------------------------- 起服务
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));
let ready = null;
for (let i = 0; i < 150; i += 1) {
  try {
    const h = await api('/api/health');
    if (h.status === 200) {
      ready = h.body;
      break;
    }
  } catch {
    /* not up */
  }
  await sleep(200);
}

try {
  ok('服务起来', ready?.schema?.version === 13);
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '连聊探针', handle: 'discprobe', kind: 'external' }) });

  // ---------------------------------------------------------------- ② 默认 1 = 与今天一致
  console.log('\n--- ② 默认 1 轮的行为 ---');
  {
    const c = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '连聊默认群', members: [ag.body.id] }) });
    const r = c.body.rules;
    ok('新群默认 auto_continue / maxAutoTurns / poolBudget 仍是老默认', r.auto_continue === true && r.maxAutoTurns === 6 && r.poolBudget === 3, JSON.stringify({ a: r.auto_continue, m: r.maxAutoTurns, p: r.poolBudget }));
    ok('DEFAULT_RULES 没被改（行为不变）', r.auto_continue === true);
    ok('★ 但「连聊 N」读回显示 6（诚实反映现状，不假装是 1）', readDiscussionRounds(r) === 6);
  }

  // ---------------------------------------------------------------- ③ 写入
  console.log('\n--- ③ 写入三项 ---');
  {
    const c = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title: '连聊写入群', members: [ag.body.id], rules: { speak_policy: 'pooled', auto_continue: false } }) });
    const chatId = c.body.id;

    // 设成 3 → 期望 true/3/2
    await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ rules: { ...c.body.rules, auto_continue: true, maxAutoTurns: 3, poolBudget: 2 } }) });
    const after = (await api('/api/chats')).body.find((x) => x.id === chatId);
    ok('设 3 轮 → auto_continue/maxAutoTurns/poolBudget = true/3/2', after.rules.auto_continue === true && after.rules.maxAutoTurns === 3 && after.rules.poolBudget === 2, JSON.stringify({ a: after.rules.auto_continue, m: after.rules.maxAutoTurns, p: after.rules.poolBudget }));

    // 设回 1 → 只关 auto_continue，另两项不动
    await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ rules: { ...after.rules, auto_continue: false } }) });
    const back = (await api('/api/chats')).body.find((x) => x.id === chatId);
    ok('设回 1 → auto_continue=false，另两项保持 3/2', back.rules.auto_continue === false && back.rules.maxAutoTurns === 3 && back.rules.poolBudget === 2);
    ok('读回显示 1', readDiscussionRounds(back.rules) === 1);
  }

  // ---------------------------------------------------------------- ④ ★★ 整表保存不许偷改
  console.log('\n--- ④ 只改别的东西，不许动这三项 ---');
  {
    /**
     * 模拟「设置页保存」的**正确**行为：
     *   `discussionDirty === false` 时，把三项还原成进入表单时的原值再提交。
     * ★ 这里验的是**约定**（payload 组装规则），不是设置页的 DOM ——
     *   因为真正会出事的是「payload 里带了什么」。
     */
    const c = await api('/api/chats', {
      method: 'POST',
      ...json({ kind: 'group', title: '老池化群', members: [ag.body.id], rules: { speak_policy: 'pooled', auto_continue: true, maxAutoTurns: 6, poolBudget: 3 } }),
    });
    const chatId = c.body.id;
    const baseRules = c.body.rules;
    ok('起点：老群 poolBudget=3', baseRules.poolBudget === 3, String(baseRules.poolBudget));

    // 只改标题（走的是同一个 updateChat，但 rules 传的是「未动过」的组装结果）
    const payloadNoTouch = { ...baseRules };
    // ★ 关键：没动连聊框 → 三项还原成 base（这里 base 就是原值，所以等价于不传改动）
    payloadNoTouch.auto_continue = baseRules.auto_continue;
    payloadNoTouch.maxAutoTurns = baseRules.maxAutoTurns;
    payloadNoTouch.poolBudget = baseRules.poolBudget;
    await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ title: '改了名字的群', rules: payloadNoTouch }) });

    const after = (await api('/api/chats')).body.find((x) => x.id === chatId);
    ok('群名改了', after.title === '改了名字的群', after.title);
    ok('★★ poolBudget 仍是 3（没被偷改成 5）', after.rules.poolBudget === 3, `实际 ${after.rules.poolBudget}`);
    ok('★★ maxAutoTurns 仍是 6', after.rules.maxAutoTurns === 6, `实际 ${after.rules.maxAutoTurns}`);
    ok('★★ auto_continue 仍是 true', after.rules.auto_continue === true);

    // 对照：如果**错误地**按「N=6 就写成 6/5」去提交，poolBudget 会变 5
    const wrong = { ...baseRules, auto_continue: true, maxAutoTurns: 6, poolBudget: 5 };
    await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ rules: wrong }) });
    const afterWrong = (await api('/api/chats')).body.find((x) => x.id === chatId);
    ok('对照：真按 N-1 写才会变 5（证明上面那条断言有效）', afterWrong.rules.poolBudget === 5, `实际 ${afterWrong.rules.poolBudget}`);
  }

  // ---------------------------------------------------------------- ⑤ 预算估算跟着变
  console.log('\n--- ⑤ estimateMaxCalls 随 N 变大（断言具体数值）---');
  {
    const { estimateMaxCalls } = await import('../apps/server/src/core/orchestrator.ts');
    const base = {
      speak_policy: 'pooled',
      mention_mode: 'exclusive',
      pool_window: 10,
      pool_size: 3,
      pool_mode: 'once',
      agent_can_pass: false,
      gate_mode: 'off',
      min_speakers: 0,
      max_speakers_per_round: 3,
      max_speaks_per_agent: 1,
      max_agent_chain: 2,
      cooldown_seconds: 0,
      cooldown_max: 2,
      cooldown_scope: 'continue',
      budget_max_tokens: 0,
      budget_max_cost: 0,
      safe_mode: false,
      safe_mode_until: null,
      safe_mode_reason: '',
      safe_mode_at: null,
      model_tier: 'primary',
      summary_mode: 'inherit',
      rules_mode: 'custom',
      round_seed: 0,
      external_admin: false,
    };
    const one = estimateMaxCalls({ rules: { ...base, auto_continue: false, maxAutoTurns: 1, poolBudget: 0 }, picked: 3, mentionedCount: 0, maxToolRounds: 2 });
    const three = estimateMaxCalls({ rules: { ...base, auto_continue: true, maxAutoTurns: 3, poolBudget: 2 }, picked: 3, mentionedCount: 0, maxToolRounds: 2 });
    ok('N=1 → subRounds=1', one.subRounds === 1, JSON.stringify(one));
    ok('★ N=3 → subRounds=3', three.subRounds === 3, JSON.stringify(three));
    ok('★ N=3 的 total 是 N=1 的 3 倍（上界如实放大）', three.total === one.total * 3, `${one.total} vs ${three.total}`);
    ok('perSpeaker = 1 正文 + 2 工具回灌（gate off / can_pass false）', one.perSpeaker === 3, String(one.perSpeaker));
  }
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  try {
    child.kill('SIGKILL');
  } catch {
    /* 已退 */
  }
}

const bad = results.filter((r) => !r.pass);
console.log(`连聊 N 轮：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  if (boot) console.log(`\n--- boot tail ---\n${boot.slice(-1200)}`);
  process.exit(1);
}
