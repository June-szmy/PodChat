// P1 验收 · 每人每轮最多说几句（max_speaks_per_agent）+ 冷却口径修正
//   ① cap=1 全回归：和以前完全一样（3 人群第 3 波散场）
//   ② cap=2 + 3 人群：能跑满 6 句（人真的被抽回来）
//   ③ cap=2 时同一 agent 的**第二条真的落库了**（占位没撞唯一键被我吞掉）
//   ④ merge 档也受 cap 约束（三处入池点从同一个 poolBase 派生）
//   ⑤ 被点名的人不受 cap 限制（点名就是一次）
//   ⑥ pass 不吃配额
//   ⑦ 老配置缺字段 → 静默按 1（不打 WARN）
//   ⑧ 冷却：本轮自己说的话不算证据
//   ⑨ 冷却：tool_result 不算「说了一条」
//   ⑩ 不变量：进池的人必须同时满足 enabled / 不在 @ / delivered<cap / 不在冷却
// 用法：node scripts/accept-max-speaks.mjs（用 tsx 或 --experimental-strip-types 都行）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'maxspeaks-data');
const PORT = await freePort(14703);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function startServer(env = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 30000) {
  return waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, timeout);
}

const msgs = (chatId, limit = 300) => api(`/api/chats/${chatId}/messages?limit=${limit}`).then((r) => r.body.messages ?? []);

/**
 * 等到这个 chat 完全没有在跑的东西。
 *
 * ★★★ 这里踩过的坑（上一版 ⑥ 就是被它坑红的）：
 *   `POST /api/chats/:id/messages` 是**异步**的 —— 它返回时 `runRound` 才刚被扔进队列，
 *   占位消息还没落库。这时候轮询看到的队列是「空的」，会直接判定「跑完了」，
 *   于是拿到一份只有 user 消息的列表，断言全绿（或者假红）。
 *   `accept-brakes.mjs` 的注释里记的是同一件事。
 *
 *   所以判据要三条同时成立：
 *     ① 已经见过至少一条 agent 消息（或者确实一个人都没抽到）
 *     ② 当前没有 queued / streaming
 *     ③ 上面两条稳定持续过一个轮询周期
 */
async function idle(chatId, timeout = 120000, expectAgents = true) {
  const t0 = Date.now();
  let stable = 0;
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const hasAgent = list.some((m) => m.senderKind === 'agent');
    if (!busy && (!expectAgents || hasAgent)) {
      stable += 1;
      // ★ 连续两轮都稳定才算真跑完（单轮会把「还没开始」误判成「已结束」）
      if (stable >= 2 && Date.now() - t0 > 1000) return list;
    } else {
      stable = 0;
    }
    await sleep(300);
  }
  return msgs(chatId);
}

async function makeAgent(name, handle) {
  const r = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name, handle, persona: `我是${name}，说话很短。`, provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  return r.status === 200 ? r.body : null;
}

async function makeChat(title, agentIds, rules) {
  const r = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title, members: agentIds, rules }),
  });
  return r.status === 200 ? r.body : null;
}

/** 往 mock 队列里塞一个脚本（每个脚本只对一次调用生效） */
async function queueScript(script) {
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(script) });
}
async function queueText(n, text = '收到') {
  for (let i = 0; i < n; i++) await queueScript({ text });
}
/**
 * ★ v1.8.1：刹车 1（同一个人连续两条太像就停本轮）修好后，固定文案的 mock
 *   会让 cap=2 的第二句把后面的人全掐掉 —— 这里每次换一句**完全不同**的话。
 */
const VARY_LINES = [
  '今天先核对模型档位与省电档的差别。',
  '换个话题，晚饭想吃热汤面。',
  '这段代码的边界条件还得再看一遍。',
  '窗外下雨了，适合把日志翻一翻。',
  '刚才那条结论我保留意见。',
  '把验收数字对一遍再收工。',
  '这个接口的错误码需要重新编号。',
  '明天再跑一次全量套件。',
];
async function queueVary(n, _prefix = '') {
  for (let i = 0; i < n; i++) await queueScript({ text: VARY_LINES[i % VARY_LINES.length] });
}
async function clearMock() {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
}

const agentMsgs = (list) => list.filter((m) => m.senderKind === 'agent');
/** 「真的发出来了一条」—— 和 brakes.ts 的 isDeliveredMessage 同一把尺子 */
const deliveredMsgs = (list) =>
  agentMsgs(list).filter((m) => {
    if (m.status !== 'done') return false;
    if (m.kind === 'text') return (m.body?.text ?? '').trim().length > 0;
    return m.kind === 'sticker' || m.kind === 'file' || m.kind === 'image';
  });

async function main() {
  console.log('\n=== P1 验收：max_speaks_per_agent（每人每轮最多说几句）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const s = startServer({ PODCHAT_MOCK_CHUNK_MS: '0' });
  ok('冷启动（独立端口 ' + PORT + '）', !!(await waitReady()));
  await clearMock();
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const tag = Date.now() % 100000;
  const a1 = await makeAgent('嘴1', `ms1_${tag}`);
  const a2 = await makeAgent('嘴2', `ms2_${tag}`);
  const a3 = await makeAgent('嘴3', `ms3_${tag}`);
  ok('建 3 个 agent', !!a1 && !!a2 && !!a3);

  // ---------------------------------------------------------------- ① cap=1 全回归
  console.log('\n--- ① cap=1：和以前完全一样（一人一句，第 3 波散场）---');
  {
    const g = await makeChat('cap1 群', [a1.id, a2.id, a3.id], {
      speak_policy: 'pooled',
      pool_size: 3,
      max_speakers_per_round: 3,
      max_speaks_per_agent: 1,
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: true,
      maxAutoTurns: 6,
      max_agent_chain: 10,
      poolBudget: 10,
      cooldown_max: 0,
    });
    await clearMock();
    await queueText(12, '一句');
    const r = await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '大家各说一句' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    ok('★ cap=1：三个人各说一句就不再有人（第 3 波散场）', d.length === 3, `实际 ${d.length} 条`);
    ok('★ 而且没有任何人说了两句', new Set(d.map((m) => m.senderId)).size === d.length, d.map((m) => m.senderId.slice(-4)).join(','));
  }

  // ---------------------------------------------------------------- ②③ cap=2
  console.log('\n--- ②③ cap=2：人能回池，且第二条真的落库（不撞唯一键）---');
  {
    const g = await makeChat('cap2 群', [a1.id, a2.id, a3.id], {
      speak_policy: 'pooled',
      pool_size: 3,
      max_speakers_per_round: 3,
      max_speaks_per_agent: 2,
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: true,
      maxAutoTurns: 10,
      max_agent_chain: 10,
      poolBudget: 10,
      cooldown_max: 0,
    });
    await clearMock();
    await queueVary(20, '再说');
    await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '你们多聊几句' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    const per = new Map();
    for (const m of d) per.set(m.senderId, (per.get(m.senderId) ?? 0) + 1);
    ok('★★ cap=2 + 3 人群：跑满 6 句（3 人 × 2）', d.length === 6, `实际 ${d.length} 条，分布 ${JSON.stringify([...per.values()])}`);
    ok('★★ 每人正好 2 句，没有人被静默吞掉', per.size === 3 && [...per.values()].every((n) => n === 2), JSON.stringify(Object.fromEntries([...per])));

    /**
     * ★ 这条盯的是「占位撞唯一键被吞」那个必炸雷。
     *   同一个人在同一轮的第 2 条必须有 attempt_idx=1 那一行；
     *   如果占位没传 attemptIdx，这一条会被 continue 吞掉，第 2 句永远不出现。
     */
    const a1Msgs = d.filter((m) => m.senderId === a1.id);
    ok(
      '★★ 同一个 agent 的第 2 条真的落库了（attempt_idx 不再撞唯一键）',
      a1Msgs.length === 2 && a1Msgs.some((m) => m.attemptIdx >= 1),
      `a1 有 ${a1Msgs.length} 条，attempt_idx=${JSON.stringify(a1Msgs.map((m) => m.attemptIdx))}`,
    );
  }

  // ---------------------------------------------------------------- ④ merge 档
  console.log('\n--- ④ merge 档也受 cap 约束（三处入池点同一个 poolBase）---');
  {
    const g = await makeChat('merge cap2 群', [a1.id, a2.id, a3.id], {
      speak_policy: 'pooled',
      pool_size: 3,
      max_speakers_per_round: 3,
      max_speaks_per_agent: 2,
      pool_mode: 'merge',
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: true,
      maxAutoTurns: 10,
      max_agent_chain: 10,
      poolBudget: 10,
      cooldown_max: 0,
    });
    await clearMock();
    await queueVary(20, 'merge 里也说');
    await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'merge 档也聊几句' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    const per = new Map();
    for (const m of d) per.set(m.senderId, (per.get(m.senderId) ?? 0) + 1);
    ok('★★ merge 档：同样跑满 6 句，没有第 3 波就死', d.length === 6, `实际 ${d.length} 条`);
    ok('★★ 而且每个人都正好 2 句（没漏改补齐分支）', per.size === 3 && [...per.values()].every((n) => n === 2), JSON.stringify(Object.fromEntries([...per])));
  }

  // ---------------------------------------------------------------- ⑤ 点名不受 cap 限制
  console.log('\n--- ⑤ 被点名的人不受 cap 限制（点名就是一次）---');
  {
    const g = await makeChat('点名 cap 群', [a1.id, a2.id], {
      speak_policy: 'pooled',
      mention_mode: 'exclusive',
      pool_size: 2,
      max_speakers_per_round: 3,
      max_speaks_per_agent: 1,
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: false,
      cooldown_max: 0,
    });
    await clearMock();
    await queueText(4, '被叫到了');
    const r = await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${a1.handle} 你说` }) });
    ok('★ 点名的人进了名单', (r.body.speakers ?? []).includes(a1.id), JSON.stringify(r.body.speakers));
    await idle(g.id);
    // 再来一次，模拟「接力里同一句 @ 复读」的场景：cap=1 也不该把它挡在门外
    await clearMock();
    await queueText(4, '又被叫到了');
    const r2 = await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${a1.handle} 你再说` }) });
    ok('★★ cap=1 也不影响点名（点名优先于所有刹车）', (r2.body.speakers ?? []).includes(a1.id), JSON.stringify(r2.body.speakers));
    await idle(g.id);
  }

  // ---------------------------------------------------------------- ⑥ pass 不吃配额
  console.log('\n--- ⑥ pass 不吃配额（noteSpoke 抽中即记，delivered 成功才记）---');
  {
    /**
     * ★★ 这条怎么设计才不会自欺：
     *
     *   诱饵：如果 `pass` 也算「说了一次」，那个人就只剩 `cap-1` 次真实发言。
     *   做法：2 人群、cap=2，让 a1 **先 pass 一次**再正常说。
     *      · 正确行为（pass 不占配额）→ a1 最终能说满 **2** 句
     *      · 错误行为（pass 占配额）  → a1 只能再说 1 句
     *
     *   ★ 两个坑（第一次写这条时都踩了）：
     *     ① `GET /api/chats/:id/messages` **默认过滤 pass**（`excludePass ?? true`），
     *        所以永远查不到 pass 消息，别拿它当前置断言；
     *     ② 全员 pass 会触发 `shouldContinueRound` 的 `all_pass` 直接停轮，
     *        所以只能让**其中一个人** pass，另一个正常说。
     */
    const g = await makeChat('pass cap2 群', [a1.id, a2.id], {
      speak_policy: 'pooled',
      pool_size: 2,
      max_speakers_per_round: 2,
      max_speaks_per_agent: 2,
      gate_mode: 'off',
      agent_can_pass: true,
      auto_continue: true,
      maxAutoTurns: 8,
      max_agent_chain: 10,
      poolBudget: 8,
      cooldown_max: 0,
    });
    await clearMock();
    // 头两个脚本：第一个是 a1 的 pass，第二个是 a2 的正常发言
    await queueScript({ pass: true });
    await queueVary(20);
    await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '先 pass 也行' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    const a1Delivered = d.filter((m) => m.senderId === a1.id).length;
    ok(
      '★★ pass 没吃掉配额：先 pass 过的 a1 仍然说满了 cap=2 句',
      a1Delivered === 2,
      `a1 delivered=${a1Delivered} 句（错的话会是 1），全轮共 ${d.length} 条`,
    );
  }

  // ---------------------------------------------------------------- ⑦ 老配置缺字段
  console.log('\n--- ⑦ 老配置缺 max_speaks_per_agent → 静默按 1 ---');
  {
    const g = await makeChat('老配置群', [a1.id, a2.id, a3.id], {
      speak_policy: 'pooled',
      pool_size: 3,
      max_speakers_per_round: 3,
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: true,
      maxAutoTurns: 6,
      max_agent_chain: 10,
      poolBudget: 10,
      cooldown_max: 0,
      // ★ 故意不写 max_speaks_per_agent
    });
    const chats = await api('/api/chats');
    const read = (chats.body ?? []).find?.((c) => c.id === g.id)?.rules;
    ok('★ 服务端回出来的默认值是 1', read?.max_speaks_per_agent === 1, JSON.stringify(read?.max_speaks_per_agent));
    await clearMock();
    await queueText(12, '一句');
    await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '老群各说一句' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    ok('★ 行为等同 cap=1（3 人各一句就停）', d.length === 3, `实际 ${d.length} 条`);
  }

  // ---------------------------------------------------------------- ⑧ 冷却排除本轮
  console.log('\n--- ⑧ 冷却：本轮自己说的话不算冷却证据 ---');
  {
    const g = await makeChat('冷却本轮群', [a1.id, a2.id], {
      speak_policy: 'pooled',
      pool_size: 2,
      max_speakers_per_round: 2,
      max_speaks_per_agent: 3,
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: true,
      maxAutoTurns: 8,
      max_agent_chain: 10,
      poolBudget: 8,
      // ★ 故意开一个很紧的冷却：30 秒内 2 条就锁
      cooldown_seconds: 30,
      cooldown_max: 2,
      cooldown_scope: 'continue',
    });
    await clearMock();
    await queueText(20, '接着说');
    await api(`/api/chats/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '你们连着聊' }) });
    const list = await idle(g.id);
    const d = deliveredMsgs(list);
    /**
     * ★ 如果冷却把本轮自己说的话算进去，第 3 句就会被自己挡住（cap=3 但只跑出 2 句）。
     *   排除本轮之后，cap=3 应该能跑出 4~6 句（2 人 × 3）。
     */
    ok(
      '★★ cap=3 + cooldown_max=2 时仍能超过 2 句（本轮不自我冷却）',
      d.length > 2,
      `实际 ${d.length} 条`,
    );
  }

  // ---------------------------------------------------------------- ⑨ tool_result 不算发言
  console.log('\n--- ⑨ 冷却：tool_result 不算「说了一条」 ---');
  {
    /**
     * ★ 这条是静态断言：`cooling()` 用的是 `isDeliveredMessage()`，
     *   而它只认 text / sticker / file / image 且 status='done'。
     *   行为级验证要看「工具调用密集的回合会不会把自己冷却掉」，
     *   那需要一个真的会调工具的 agent（mock 里要写脚本），成本不划算 ——
     *   所以这里直接盯源码判据，另外靠 probe-cooldown-kinds.mjs 在真库上证。
     */
    const src = fs.readFileSync(new URL('../apps/server/src/core/brakes.ts', import.meta.url), 'utf8');
    ok(
      '★★ cooling 用的是 isDeliveredMessage（不是只看 kind !== pass）',
      src.includes('isDeliveredMessage(m)') && !src.includes("m.kind !== 'pass' &&"),
      '',
    );
    ok(
      '★★ 而且它要求 status === done（挡住 queued / aborted 占位）',
      /isDeliveredMessage[\s\S]{0,200}m\.status !== 'done'/.test(src) || /if \(m\.status !== 'done'\) return false;/.test(src),
      '',
    );
    ok(
      '★ tool_result 不在「算发言」的 kind 里',
      /m\.kind === 'text'/.test(src) && !/kind === 'tool_result'/.test(src),
      '',
    );
  }

  // ---------------------------------------------------------------- ⑩ 不变量
  console.log('\n--- ⑩ 不变量（纯函数部分在 accept-strategy-edges ⑦，这里只钉源码口径）---');
  {
    /**
     * ★ 这里是 `tsx: false` 的 HTTP 集成套件，**不能**直接 import `strategy.js`
     *   （plain node 解析不了 .js → .ts 那条路）。所以行为级的四条不变量
     *   （enabled / 不被 @ / delivered<cap / 冷却）放在 `accept-strategy-edges` 的 ⑦ 里，
     *   那边是 `tsx: true`，直接调纯函数。
     *
     *   这里只钉两条**源码级**的、必须能防假绿的：
     */
    const strategySrc = fs.readFileSync(new URL('../apps/server/src/core/strategy.ts', import.meta.url), 'utf8');
    ok(
      '★★ 池子用的是 canPickMore()（不再是 !spoken.has）',
      strategySrc.includes('canPickMore(a.id)') && !/poolBase = enabled\.filter\(\(a\) => [^)]*!spoken\.has/.test(strategySrc),
      '',
    );
    ok(
      '★★ 而且 canPickMore 走的是 deliveredOf（Map.get，不是下标）',
      /const deliveredOf = \(id: string\): number =>\s*\n?\s*args\.deliveredThisRound\?\.get\(id\)/.test(strategySrc),
      '写成 delivered[id] 会静默失效',
    );
    ok(
      '★★ 抽签走分桶（bucketSampleByCount），不是预排序',
      strategySrc.includes('bucketSampleByCount(weighted') && !/weighted\.sort\(/.test(strategySrc),
      '',
    );
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n每人每轮上限：${pass}/${results.length} 通过`);
  s.child.kill();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('验收脚本崩了：', e);
  process.exit(1);
});
