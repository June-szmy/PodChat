// P1 验收 · 硬刹车七条 + 自动接力（DESIGN §7.5 / §7.2）
//   ① maxAutoTurns：自动接力到顶就停，不会一路抽下去
//   ② max_agent_chain：两个 agent 互相 @ 不会对喷到天亮
//   ③ poolBudget：pooled 抽几轮的上限
//   ④ min_speakers：全员 pass 时强制一个人开口（=0 时静默收束）
//   ⑤ 冷却：同一 agent 30s 内说满 2 条就不再被自动抽中
//   ⑥ pool_mode：refill 已删（老值归一化成 once）/ merge 已发言者降权回池
//   ⑦ 预算闸：session token 超阈值 → 本轮降级 exclusive + 系统提示
// 用法：node scripts/accept-brakes.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import {
  isNoNewInfoRepeat,
  NO_NEW_INFO_JACCARD_THRESHOLD,
  NO_NEW_INFO_MIN_CHARS,
} from '../apps/server/src/core/strategy.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'brake-data');
const PORT = await freePort(14603);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 60000, interval = 200) {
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

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}`).then((r) => r.body.messages ?? []);

/**
 * 等一轮真正跑完。
 * ★ 不能只等「没有 queued/streaming」——send 返回时占位消息还在微任务里没落库，
 *   这时候队列看起来是空的，直接判定「跑完了」会拿到半截结果（这也是一开始 ④⑤ 误判的原因）。
 */
async function waitRound(chatId, roundToken, timeout = 90000) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    last = list.filter((m) => m.roundToken === roundToken);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 600) return list;
    await sleep(250);
  }
  return last.length ? null : null;
}

/** 等到这个 chat 完全没有在跑的东西（且至少过一次轮询，避开占位未落库的窗口） */
async function idle(chatId, timeout = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 600) return list;
    await sleep(250);
  }
  return null;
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

/** 往 mock 队列里塞 n 个「回 pass」的脚本（每个脚本只对一次调用生效，所以必须塞够） */
async function queuePass(n) {
  for (let i = 0; i < n; i++) {
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ pass: true }) });
  }
}

async function clearMock() {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
}

async function main() {
  console.log('\n=== P1 验收：硬刹车七条 + 自动接力 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const s = startServer({ PODCHAT_MOCK_CHUNK_MS: '0' });
  ok('冷启动（独立端口 ' + PORT + '）', !!(await waitReady()));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- ① maxAutoTurns
  console.log('\n--- ① maxAutoTurns：自动接力到顶就停 ---');
  const a1 = await makeAgent('刹1', `b1${Date.now() % 10000}`);
  const a2 = await makeAgent('刹2', `b2${Date.now() % 10000}`);
  const a3 = await makeAgent('刹3', `b3${Date.now() % 10000}`);
  ok('建 3 个 agent', !!a1 && !!a2 && !!a3);

  const g1 = await makeChat('接力上限群', [a1.id, a2.id, a3.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: true,
    maxAutoTurns: 2,
    max_agent_chain: 10,
    poolBudget: 10,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  ok('建群（maxAutoTurns=2）', !!g1);
  const send1 = await api(`/api/chats/${g1.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '接力测试' }) });
  ok('发送成功', send1.status === 200, `speakers=${(send1.body.speakers ?? []).length}`);
  const done1 = await idle(g1.id);
  const round1 = (done1 ?? []).filter((m) => m.roundToken === send1.body.roundToken && m.senderKind === 'agent' && m.kind === 'text');
  ok('★ 自动接力确实发生了（回复数 > 首轮 speakers）', round1.length > (send1.body.speakers ?? []).length, `回复 ${round1.length} 条，首轮 ${(send1.body.speakers ?? []).length} 人`);
  ok('★ 没有超过 maxAutoTurns=2 子轮（pool_size=1 → 最多 2 条发言）', round1.length <= 2, `实际 ${round1.length} 条`);
  ok('自动接力的消息状态都是 done', round1.every((m) => m.status === 'done'), round1.map((m) => m.status).join(','));

  // ---------------------------------------------------------------- ② max_agent_chain
  console.log('\n--- ② max_agent_chain：互相 @ 不会对喷到天亮 ---');
  const g2 = await makeChat('链上限群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: true,
    maxAutoTurns: 99,
    max_agent_chain: 1,
    poolBudget: 99,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  // 让 mock 的回声里带上对方的 @handle，制造「agent 之间互相 @」
  await api('/api/__mock__/script', {
    method: 'POST',
    body: JSON.stringify({ text: `我 @${a2.handle} 你怎么看` }),
  });
  await api('/api/__mock__/script', {
    method: 'POST',
    body: JSON.stringify({ text: `我 @${a1.handle} 我还在说` }),
  });
  const send2 = await api(`/api/chats/${g2.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '你们互相问问' }) });
  const done2 = await idle(g2.id, 90000);
  const round2 = (done2 ?? []).filter((m) => m.roundToken === send2.body.roundToken && m.senderKind === 'agent' && m.kind === 'text');
  ok('★ 有 agent 间 @ 时也不会超过 max_agent_chain+1 个子轮', round2.length <= 3, `实际 ${round2.length} 条回复（chain=1 → 最多 2 子轮，每轮 1 人）`);
  ok('没有一路抽到 99 轮', round2.length < 10, `实际 ${round2.length} 条`);

  // ---------------------------------------------------------------- ③ poolBudget
  console.log('\n--- ③ poolBudget：pooled 抽几轮的上限 ---');
  const g3 = await makeChat('池预算群', [a1.id, a2.id, a3.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: true,
    maxAutoTurns: 99,
    max_agent_chain: 99,
    poolBudget: 1,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  const send3 = await api(`/api/chats/${g3.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '池预算测试' }) });
  const done3 = await idle(g3.id);
  const round3 = (done3 ?? []).filter((m) => m.roundToken === send3.body.roundToken && m.senderKind === 'agent' && m.kind === 'text');
  ok('★ poolBudget=1 时最多 2 个子轮（首轮 + 1 次接力）', round3.length <= 2, `实际 ${round3.length} 条`);

  // ---------------------------------------------------------------- ④ min_speakers
  console.log('\n--- ④ min_speakers：全员 pass 时强制一个人开口 ---');
  const g4 = await makeChat('沉默兜底群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    gate_mode: 'off',
    agent_can_pass: true,
    min_speakers: 1,
    auto_continue: false,
    cooldown_max: 0,
  });
  // 让 mock 全部回 [pass]
  await clearMock();
  /**
   * ★★ v0.21.17：**这条以前是假绿**。
   *
   *   原来只塞 4 个 `pass` 脚本，指望「两个 agent pass → 强制一人开口」那一次拿到真话。
   *   可强制那一次拿到的也是 `{pass:true}` → 正文是字面量 `[pass]`。
   *   旧断言用「`kind==='text'` 且 text 非空」数真回复，于是**那句 `[pass]` 被当成了真回复**。
   *
   *   v0.21.17 把 `[pass]` 从正文里剥掉（它是指令不是内容），这条立刻红了 ——
   *   说明它验的从来不是「逼出了真话」，而是「逼出了一条非空消息」。
   *   现在给它**真话脚本**：两人 pass + 第三跳说一句人话，断言才有意义。
   */
  await queuePass(2);
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '没人说我就我说：这事得有人开口。' }) });
  const send4 = await api(`/api/chats/${g4.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '没人说话怎么办' }) });
  await waitRound(g4.id, send4.body.roundToken, 120000);
  const done4 = await idle(g4.id, 120000);
  const round4 = (done4 ?? []).filter((m) => m.roundToken === send4.body.roundToken && m.senderKind === 'agent');
  const forcedReal = round4.filter((m) => m.kind === 'text' && m.body.text.trim().length > 0);
  ok('★ 全员 pass 时 min_speakers=1 逼出了一条真回复', forcedReal.length >= 1, `pass ${round4.filter((m) => m.kind === 'pass').length} 条 / 真回复 ${forcedReal.length} 条`);

  const g5 = await makeChat('沉默静默群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    gate_mode: 'off',
    agent_can_pass: true,
    min_speakers: 0,
    auto_continue: false,
    cooldown_max: 0,
  });
  await clearMock();
  await queuePass(4);
  const send5 = await api(`/api/chats/${g5.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '这轮大家都可以不说话' }) });
  const done5 = await idle(g5.id, 90000);
  const round5 = (done5 ?? []).filter((m) => m.roundToken === send5.body.roundToken && m.senderKind === 'agent');
  ok('★ min_speakers=0 时全员 pass 静默收束（没硬造回复）', round5.every((m) => m.kind === 'pass'), `共 ${round5.length} 条，kind=${[...new Set(round5.map((m) => m.kind))].join(',')}`);

  // ---------------------------------------------------------------- ⑤ 冷却
  console.log('\n--- ⑤ 冷却：同一 agent 窗口内说满 2 条就不再被自动抽中 ---');
  // ★ 上一节往 mock 队列里塞了 pass 脚本，这里必须先清掉，否则这两轮会被 pass 掉（pass 不进冷却计数）
  await clearMock();
  const a4 = await makeAgent('冷4', `c4${Date.now() % 10000}`);
  ok('建一个专用冷却 agent（避免前几轮的历史污染）', !!a4);

  // ⑤-1 默认 scope=continue：用户这一轮不受冷却限制（用户发一句永远有人回）
  const g6soft = await makeChat('冷却群-软', [a4.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    cooldown_seconds: 60,
    cooldown_max: 2,
    cooldown_scope: 'continue',
  });
  for (let i = 0; i < 2; i++) {
    const r = await api(`/api/chats/${g6soft.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `软冷却前置 ${i + 1}` }) });
    await waitRound(g6soft.id, r.body.roundToken);
  }
  const soft = await api(`/api/chats/${g6soft.id}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '第三句' }) });
  ok(
    '★ scope=continue：用户发消息时冷却不拦（该回还是回）',
    (soft.body.speakers ?? []).length === 1,
    `speakers=${(soft.body.speakers ?? []).length}`,
  );

  // ⑤-2 scope=all：按 §7.5 字面口径，连用户这一轮也拦
  const g6 = await makeChat('冷却群-硬', [a4.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    cooldown_seconds: 60,
    cooldown_max: 2,
    cooldown_scope: 'all',
  });
  // 先让它说 2 条
  for (let i = 0; i < 2; i++) {
    const r = await api(`/api/chats/${g6.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `冷却前置 ${i + 1}` }) });
    await waitRound(g6.id, r.body.roundToken);
  }
  const pre6 = (await msgs(g6.id)).filter((m) => m.senderKind === 'agent' && m.kind === 'text');
  ok('前置：它已经真说了 2 条（不是 pass）', pre6.length === 2, `text 回复 ${pre6.length} 条`);
  const prev6 = await api(`/api/chats/${g6.id}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '第三句' }) });
  ok(
    '★ scope=all：冷却中的 agent 被排除出候选池（speakers 空 + cooling 里有它）',
    (prev6.body.speakers ?? []).length === 0 && (prev6.body.cooling ?? []).includes('冷4'),
    `speakers=${JSON.stringify((prev6.body.speakers ?? []).map((x) => x.name))} cooling=${JSON.stringify(prev6.body.cooling ?? [])}`,
  );
  // 用户手动 @ 它时不受冷却限制
  const at6 = await api(`/api/chats/${g6.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${a4.handle} 你再说一句` }) });
  ok('★ 用户手动 @ 不受冷却限制（@ 优先于刹车）', (at6.body.speakers ?? []).length === 1, `speakers=${(at6.body.speakers ?? []).length}`);
  await idle(g6.id);

  // ---------------------------------------------------------------- ⑥ pool_mode
  console.log('\n--- ⑥ pool_mode：refill 已删（老值归一化）/ merge 仍能出人 ---');
  /**
   * ★★ 2026-11-26：`refill` 这一档删了（六月拍板），枚举只剩 once | merge。
   *
   *   但**老库里还有 `refill` 这个值**（实测 live 库 2 个群在用它），所以这条盯的是：
   *     ① API 直写 `refill` 不报错、能正常建群；
   *     ② 服务端读出来后**归一化成 once**（`parseRules` 做的）；
   *     ③ 行为等同 once（能出人，不会因为读到废弃值就哑掉）。
   *
   *   ★ 断言读的是 `/api/chats` 回来的 rules.pool_mode ——
   *     如果归一化没生效，这里会直接看到 'refill'，红。
   */
  const g7 = await makeChat('老 refill 群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 1,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    pool_mode: 'refill',
    cooldown_max: 0,
  });
  const g7read = await api(`/api/chats`);
  const g7rules = (g7read.body ?? []).find?.((c) => c.id === g7.id)?.rules;
  ok(
    '★★ 老值 refill 写进去能解析，且被归一化成 once',
    g7rules?.pool_mode === 'once',
    `服务端回的是 ${JSON.stringify(g7rules?.pool_mode)}`,
  );
  let refillOk = 0;
  for (let i = 0; i < 3; i++) {
    const r = await api(`/api/chats/${g7.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `老 refill ${i + 1}` }) });
    if ((r.body.speakers ?? []).length > 0) refillOk++;
    await idle(g7.id);
  }
  ok('★ 归一化之后行为等同 once（连续 3 轮都抽到人）', refillOk === 3, `${refillOk}/3`);

  const g8 = await makeChat('merge 群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    pool_mode: 'merge',
    cooldown_max: 0,
  });
  const m8 = await api(`/api/chats/${g8.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'merge 第一次' }) });
  const prev8 = await api(`/api/chats/${g8.id}/preview-round`, { method: 'POST', body: JSON.stringify({ text: 'merge 第二次' }) });
  ok('★ pool_mode=merge 池空不空转（第二轮仍有人）', (m8.body.speakers ?? []).length === 2 && (prev8.body.speakers ?? []).length > 0, `首轮 ${(m8.body.speakers ?? []).length}，二轮 ${(prev8.body.speakers ?? []).length}`);
  ok('preview 里带出了 poolMode', typeof prev8.body.poolMode === 'string', String(prev8.body.poolMode));
  await idle(g8.id);

  // ---------------------------------------------------------------- ⑦ 预算闸
  console.log('\n--- ⑦ 预算闸：session token 超阈值 → 本轮降级 exclusive ---');
  await clearMock();
  const g9 = await makeChat('预算闸群', [a1.id, a2.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    budget_max_tokens: 1, // 1 token 就超，必定触发
    cooldown_max: 0,
  });
  // ★ 预算闸读的是 session.stats_json（只统计真正跑过的 turn），
  //   新会话 tokens_in=0，所以先让它跑一轮把 token 记上，再验证闸生效。
  await api(`/api/chats/${g9.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '先跑一轮把用量记上' }) });
  await idle(g9.id, 90000);
  const send9 = await api(`/api/chats/${g9.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '没 @ 任何人也要被预算闸挡住' }) });
  ok('★ 预算闸触发后本轮不抽人（降级 exclusive）', (send9.body.speakers ?? []).length === 0, `speakers=${(send9.body.speakers ?? []).length} reason=${send9.body.reason}`);
  const done9 = await idle(g9.id);
  const sysNote = (done9 ?? []).find((m) => m.kind === 'system_note' && m.body.text.includes('预算闸'));
  ok('★ 会话里留了一条预算闸系统提示', !!sysNote, sysNote ? sysNote.body.text.slice(0, 40) : '没找到');
  const prev9 = await api(`/api/chats/${g9.id}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '@someone 试试' }) });
  ok('preview 也能看到 downgraded=true', prev9.body.downgraded === true, String(prev9.body.downgraded));

  // ---------------------------------------------------------------- ⑧ 刹车 1：no_new_info
  console.log('\n--- ⑧ 刹车 1（no_new_info）：边界 + 首子轮不跨轮误杀 + 接力复读一停到底 ---');
  await clearMock();

  // ⑧-1 纯函数 isNoNewInfoRepeat 边界
  const shortTpl = '**A.** 全改对\n\n**B.** 无异议\n\n**C.** 能';
  const under40 = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九'; // 39 字
  const longA = '关于这次架构评审的核心结论我们已经逐条核对完毕，接口兼容性、数据库迁移方案与回滚预案均不存在阻塞风险，建议按原定排期推进上线。';
  const longASimilar = '关于这次架构评审的核心结论我们已经逐条核对完毕，接口兼容性、数据库迁移方案与回滚预案均不存在阻塞风险，建议按原定排期直接上线。';
  const longB = '我从前端渲染性能与日志可观测性角度补充两点：首屏加载时间已经压到三百毫秒以内，关键错误指标也全部接入了实时告警看板。';
  ok(
    '★ isNoNewInfoRepeat 常量阈值符合约定（40 / 0.6）',
    NO_NEW_INFO_MIN_CHARS === 40 && NO_NEW_INFO_JACCARD_THRESHOLD === 0.6,
    `min=${NO_NEW_INFO_MIN_CHARS}, threshold=${NO_NEW_INFO_JACCARD_THRESHOLD}`,
  );
  ok('★ 短模板一模一样不判复读', isNoNewInfoRepeat(shortTpl, shortTpl) === false);
  ok('★ 去空白不足 40 字一模一样不判复读', under40.length === 39 && isNoNewInfoRepeat(under40, under40) === false, `len=${under40.length}`);
  ok('★ 去空白 >= 40 字且高度相似判复读', isNoNewInfoRepeat(longA, longASimilar) === true);
  ok('★ 不同长文本（>= 40 字）不判复读', isNoNewInfoRepeat(longA, longB) === false);

  // ⑧-2 真实评审复现：首子轮不跨轮误杀 / 不连坐后续成员（短模板 + 长段正文）
  const nA = await makeAgent('评A', `na${Date.now() % 10000}`);
  const nB = await makeAgent('评B', `nb${Date.now() % 10000}`);
  const nC = await makeAgent('评C', `nc${Date.now() % 10000}`);
  ok('建 3 个评审成员 A/B/C', !!nA && !!nB && !!nC);
  const gReview = await makeChat('评审复现群', [nA.id, nB.id, nC.id], {
    speak_policy: 'pooled',
    mention_mode: 'exclusive',
    pool_size: 3,
    max_speakers_per_round: 3,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: false,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  ok('建 3 人评审群', !!gReview);
  const mentionAll3 = `@${nA.handle} @${nB.handle} @${nC.handle}`;
  // 第 1 轮：A 回复极简短模板
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: shortTpl }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'B 第一轮评审通过。' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'C 第一轮评审通过。' }) });
  const rRev1 = await api(`/api/chats/${gReview.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `${mentionAll3} 第一轮请表态` }) });
  await waitRound(gReview.id, rRev1.body.roundToken);
  // 第 2 轮：A 再次回复完全相同的短模板 → B/C 必须正常完成，0 条 no_new_info 占位
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: shortTpl }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'B 第二轮评审通过。' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'C 第二轮评审通过。' }) });
  const rRev2 = await api(`/api/chats/${gReview.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `${mentionAll3} 第二轮请表态` }) });
  const doneRev2 = await waitRound(gReview.id, rRev2.body.roundToken);
  const rev2Agents = (doneRev2 ?? []).filter((m) => m.roundToken === rRev2.body.roundToken && m.senderKind === 'agent');
  const rev2BC = rev2Agents.filter((m) => m.senderId === nB.id || m.senderId === nC.id);
  const rev2NoNew = rev2Agents.filter((m) => String(m.body?.text ?? '').includes('no_new_info'));
  ok(
    '★★ 首子轮跨轮短模板相同不误杀：B、C 均 done 且 0 条 no_new_info 占位',
    rev2BC.length === 2 && rev2BC.every((m) => m.status === 'done') && rev2NoNew.length === 0,
    `BC=${rev2BC.map((m) => m.status).join(',')} no_new_info=${rev2NoNew.length}`,
  );
  // 第 3 轮与第 4 轮：A 连续两轮发完全相同的长段正文（>= 50 非空白字），首子轮同样不误杀 B、C
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: longA }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'B 第三轮正常补充意见。' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'C 第三轮正常补充意见。' }) });
  const rRev3 = await api(`/api/chats/${gReview.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `${mentionAll3} 第三轮长段讨论` }) });
  await waitRound(gReview.id, rRev3.body.roundToken);

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: longA }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'B 第四轮正常补充意见。' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: 'C 第四轮正常补充意见。' }) });
  const rRev4 = await api(`/api/chats/${gReview.id}/messages`, { method: 'POST', body: JSON.stringify({ text: `${mentionAll3} 第四轮再次确认` }) });
  const doneRev4 = await waitRound(gReview.id, rRev4.body.roundToken);
  const rev4Agents = (doneRev4 ?? []).filter((m) => m.roundToken === rRev4.body.roundToken && m.senderKind === 'agent');
  const rev4BC = rev4Agents.filter((m) => m.senderId === nB.id || m.senderId === nC.id);
  const rev4NoNew = rev4Agents.filter((m) => String(m.body?.text ?? '').includes('no_new_info'));
  ok(
    '★★ 首子轮跨轮长段正文（>=50字）相同不误杀：B、C 均 done 且 0 条 no_new_info 占位',
    longA.replace(/\s+/g, '').length >= 50 && rev4BC.length === 2 && rev4BC.every((m) => m.status === 'done') && rev4NoNew.length === 0,
    `BC=${rev4BC.map((m) => m.status).join(',')} no_new_info=${rev4NoNew.length}`,
  );

  // ⑧-3 自动接力子轮短表态不误触发
  await clearMock();
  const gShortRelay = await makeChat('接力短表态群', [nA.id, nB.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    max_speakers_per_round: 2,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: true,
    max_speaks_per_agent: 2,
    maxAutoTurns: 2,
    max_agent_chain: 10,
    poolBudget: 10,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  for (let i = 0; i < 4; i++) {
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: shortTpl }) });
  }
  const rShortRelay = await api(`/api/chats/${gShortRelay.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '接力短表态测试' }) });
  const doneShortRelay = await waitRound(gShortRelay.id, rShortRelay.body.roundToken);
  const shortRelayAgents = (doneShortRelay ?? []).filter((m) => m.roundToken === rShortRelay.body.roundToken && m.senderKind === 'agent');
  const shortRelayNoNew = shortRelayAgents.filter((m) => String(m.body?.text ?? '').includes('no_new_info'));
  ok(
    '★★ 自动接力 subRound >= 2 短表态（<40字）相同不触发 no_new_info',
    shortRelayAgents.length === 4 && shortRelayAgents.every((m) => m.status === 'done') && shortRelayNoNew.length === 0,
    `count=${shortRelayAgents.length} statuses=${shortRelayAgents.map((m) => m.status).join(',')}`,
  );

  // ⑧-4 自动接力子轮长段本轮复读一停到底（收束同子轮后续占位 + 终止外层循环 + emit turn_end:no_new_info）
  await clearMock();
  const gLongRelay = await makeChat('接力复读刹车群', [nA.id, nB.id], {
    speak_policy: 'pooled',
    pool_size: 2,
    max_speakers_per_round: 2,
    gate_mode: 'off',
    agent_can_pass: false,
    auto_continue: true,
    max_speaks_per_agent: 3,
    maxAutoTurns: 5,
    max_agent_chain: 10,
    poolBudget: 10,
    cooldown_max: 0,
    pool_mode: 'merge',
  });
  const wsEvents = [];
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws`);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS 连接超时')), 5000);
    ws.addEventListener('open', () => {
      clearTimeout(t);
      resolve();
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
  ws.addEventListener('message', (ev) => {
    try {
      const data = JSON.parse(String(ev.data));
      if (data.chatId === gLongRelay.id) wsEvents.push(data);
    } catch {
      /* ignore */
    }
  });
  // subRound 1：先发言者发 longA，后发言者发 longB；
  // 因抽签首槽避让（avoidLast），subRound 2 必由同一先发言者打头、后发言者排在后面：
  // subRound 2 首发言者发 longASimilar（>=50字且与 longA 高度相似）→ 触发 no_new_info 刹车！
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: longA }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: longB }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: longASimilar }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '不应被调用的后排占位' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '不应进入的第三子轮发言' }) });
  const rLongRelay = await api(`/api/chats/${gLongRelay.id}/messages`, { method: 'POST', body: JSON.stringify({ text: '接力长段复读测试' }) });
  const doneLongRelay = await waitRound(gLongRelay.id, rLongRelay.body.roundToken);
  await sleep(200);
  ws.close();

  const longRelayAgents = (doneLongRelay ?? []).filter((m) => m.roundToken === rLongRelay.body.roundToken && m.senderKind === 'agent');
  const abortedPlaceholders = longRelayAgents.filter(
    (m) => m.status === 'aborted' && m.body?.placeholder === true && String(m.body?.text ?? '').includes('（本轮提前收束：no_new_info）'),
  );
  const doneInLongRelay = longRelayAgents.filter((m) => m.status === 'done');
  const turnEndNoNew = wsEvents.find((e) => e.t === 'turn_end' && e.reason === 'no_new_info');
  const subRound3Continues = wsEvents.filter((e) => e.t === 'turn_continue' && e.round >= 3);
  ok(
    '★★ 接力子轮长段复读收束同子轮后续占位（aborted + placeholder:true + 文案）',
    abortedPlaceholders.length === 1 && doneInLongRelay.length === 3,
    `done=${doneInLongRelay.length} abortedPlaceholder=${abortedPlaceholders.length}`,
  );
  ok(
    '★★ 接力子轮复读彻底中止外层 runRound（不进 subRound 3 且收到 turn_end:no_new_info）',
    !!turnEndNoNew && subRound3Continues.length === 0 && longRelayAgents.length === 4,
    `turnEnd=${turnEndNoNew?.reason ?? 'none'} sub3=${subRound3Continues.length} totalMsgs=${longRelayAgents.length}`,
  );

  // ---------------------------------------------------------------- 收尾
  s.child.kill('SIGTERM');
  await sleep(500);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* 文件可能还被占 */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(s.getOut().split('\n').slice(-30).join('\n'));
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
