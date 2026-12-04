// accept-turn-usage.mjs —— P0 三条里两条的验收（2026-11-25 修完）
//
// 这一套专盯两个「钱和文件在悄悄出错、用户看不出来」的 bug：
//
//   ③ `usage` 被覆盖而不是累加 —— 一个 turn 跑 N 轮工具 = N+1 次模型请求，
//      以前落库的 `usage` 只等于**最后一次**，前面全蒸发，成本面板系统性偏低。
//      修法：`roundUsage`（单次 request 内覆盖）+ `usage`（每次 request 结束累加）。
//
//   ② `send_file` 每跑一轮工具就重发一遍 —— 第 1 轮发了 a.md，第 2 轮随便调个工具，
//      a.md 又被发一次（还多写一份 blob）。修法：轮级 `filesToSend` + turn 级 `sentFiles`。
//
// ★ 为什么用 mock provider 而不是假 OpenAI 端点：
//   这一套要验的是「同一个 turn 里跨多轮 request 的账和副作用」，
//   mock 能精确编排「第 1 轮调工具、第 2 轮再调、第 3 轮收尾」，而且不用起第二个进程。
//   mock 的 usage 现在支持 `script.usage` 固定值（2026-11-25 加的），能做硬断言。
//
// 用法：node scripts/accept-turn-usage.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = await freePort(14960);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, 'tmp', 'turn-usage-data');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ pass: !!cond });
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

function startServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not yet */
    }
    await sleep(120);
  }
  return false;
}

/** 等这一轮所有消息落到终态（queued / streaming 都算没完） */
async function settle(chatId, timeout = 30000) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=200&read=0`);
    last = r.body.messages ?? [];
    const busy = last.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) return last;
    await sleep(150);
  }
  return last;
}

async function enqueue(scripts) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of scripts) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}

if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
let srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
console.log('\n=== turn 级 usage 累加 + send_file 去重（2026-11-25）===\n');

// ---------------------------------------------------------------- 公共设施
await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({
    name: '记账鸟',
    handle: uniqueHandle('usage'),
    persona: '验收用。',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  }),
});
const agentId = ag.body.id;
ok('建 agent', !!agentId, agentId ?? JSON.stringify(ag.body));

const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false, mention_mode: 'exclusive' } }),
});
const chatId = chat.body.id;
ok('建私聊', !!chatId, chatId ?? '');

/** 拿到这一轮那条 agent 回复的 body.usage（落库值） */
function usageOf(msgs) {
  const m = [...msgs].reverse().find((x) => x.senderKind === 'agent' && x.kind === 'text');
  return m?.usage ?? null;
}

// ================================================================ ① 多轮工具 → usage 必须累加
console.log('\n--- ① 3 轮工具 = 4 次 request，账必须是 4 份之和 ---');
{
  /**
   * 编排：3 轮都调工具（每轮固定 tokens_in 100 / tokens_out 20），
   * 第 4 轮收尾说话（也固定 100/20）。
   * → 正确的累计是 tokens_in 400 / tokens_out 80。
   * → 修之前只会记最后一份：100 / 20。
   *
   * 每个工具用 `stat`（不产生副作用、不写库、不花额度），比 write_file 干净。
   */
  const toolScript = (n) => ({
    text: `第 ${n} 轮`,
    toolCall: { name: 'stat', args: { path: 'self/nothing.md' } },
    usage: { tokens_in: 100, tokens_out: 20 },
  });
  await enqueue([
    toolScript(1),
    toolScript(2),
    toolScript(3),
    { text: '三轮工具都跑完了，汇总一下结论。', usage: { tokens_in: 100, tokens_out: 20 } },
  ]);

  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '跑三轮工具再回答' }) });
  ok('消息发出去了', sent.status === 200, String(sent.status));
  const msgs = await settle(chatId);
  const toolResults = msgs.filter((m) => m.kind === 'tool_result');
  ok('★★ 真的是 3 轮工具（不是 1 轮）', toolResults.length === 3, `${toolResults.length} 条 tool_result`);

  const u = usageOf(msgs);
  ok('拿得到落库的 usage', !!u, JSON.stringify(u));
  /**
   * ★★ 这一条就是 P0 的核心断言。
   *   `tokens_in` 必须是 400（4 次 request × 100），不是 100。
   */
  ok(
    '★★ tokens_in 是 4 次 request 之和（400），不是最后一次的 100',
    Number(u?.tokens_in) === 400,
    `实际 ${u?.tokens_in}`,
  );
  ok(
    '★★ tokens_out 同理（80）',
    Number(u?.tokens_out) === 80,
    `实际 ${u?.tokens_out}`,
  );
}

// ================================================================ ② 流内重复 usage 帧不能 double
console.log('\n--- ② 同一个流里发 2 帧 usage → 只算一次（按 request 覆盖，不按帧累加）---');
{
  /**
   * 这是吉米奈第三轮指出的坑：有的供应商在同一个流里补发一次完整 usage。
   * 如果直接对 `chunk.usage` 做 `+=`，就会变成 2 倍。
   *
   * 编排：1 轮工具（流里发 2 帧，各 100/20）+ 第 2 轮收尾（2 帧，各 100/20）。
   * → 正确：2 次 request × 100 = 200。错（按帧累加）：4 帧 × 100 = 400。
   */
  await enqueue([
    { text: '第一轮', toolCall: { name: 'stat', args: { path: 'self/x.md' } }, usage: { tokens_in: 100, tokens_out: 20 }, usageFrames: 2 },
    { text: '两轮好了。', usage: { tokens_in: 100, tokens_out: 20 }, usageFrames: 2 },
  ]);
  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再跑一轮' }) });
  ok('消息发出去了', sent.status === 200, String(sent.status));
  const msgs = await settle(chatId);
  const u = usageOf(msgs);
  ok(
    '★★ 2 帧 × 2 轮 = 200（不是 400）',
    Number(u?.tokens_in) === 200,
    `实际 ${u?.tokens_in}`,
  );
}

// ================================================================ ③ send_file 不能重发
console.log('\n--- ③ 第 1 轮发文件、第 2 轮再调工具 → 文件只能出现 1 条 ---');
{
  /**
   * 这是 P0 第二条：`sentFiles` 是 turn 级数组，发送循环以前写在工具轮内部且从不清空，
   * 于是「第 1 轮 send_file、第 2 轮随便调个工具」会把同一份文件再发一遍。
   *
   * 编排：第 1 轮 write_file + send_file；第 2 轮 stat（任意工具）；
   *       第 3 轮收尾说话。
   * → 正确：`kind='file'` 的消息 **1 条**。修之前是 2 条（甚至 3 条）。
   */
  await enqueue([
    {
      text: '写一个文件发给你',
      toolCall: { name: 'write_file', args: { path: 'self/report.md', content: '这是一份验收用的报告。' } },
      usage: { tokens_in: 50, tokens_out: 10 },
    },
    {
      text: '文件写好了，发出去',
      toolCall: { name: 'send_file', args: { path: 'self/report.md' } },
      usage: { tokens_in: 50, tokens_out: 10 },
    },
    {
      text: '再确认一下文件状态',
      toolCall: { name: 'stat', args: { path: 'self/report.md' } },
      usage: { tokens_in: 50, tokens_out: 10 },
    },
    { text: '搞定了，报告发你了。', usage: { tokens_in: 50, tokens_out: 10 } },
  ]);
  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '写份报告发我' }) });
  ok('消息发出去了', sent.status === 200, String(sent.status));
  const msgs = await settle(chatId);

  const files = msgs.filter((m) => m.kind === 'file');
  ok(
    '★★ kind=file 的消息只有 1 条（以前每轮工具都会重发一遍）',
    files.length === 1,
    `实际 ${files.length} 条${files.length > 1 ? '：' + files.map((f) => f.body?.text).join(' | ') : ''}`,
  );
  ok('★ 而且发的是那份报告', String(files[0]?.body?.text ?? '').includes('report.md'), String(files[0]?.body?.text ?? ''));

  /**
   * ★ 只数**这一轮**的工具结果 —— 前面几轮也在同一个 chat 里，不 scope 的话会把它们一起数进来
   *   （第一版就是这么写的，断到 7 条，是断言写错不是功能错）。
   *   判据：seq 大于这一轮那条 user 消息的 seq。
   */
  const lastUser = [...msgs].reverse().find((m) => m.senderKind === 'user');
  const turnResults = msgs.filter((m) => m.kind === 'tool_result' && Number(m.seq) > Number(lastUser?.seq ?? 0));
  ok('★ 这一轮真的跑了 3 轮工具（证明不是「只跑一轮所以没重发」）', turnResults.length === 3, `${turnResults.length} 条`);
}

// ================================================================ ④ 阴性：单轮工具不重复
console.log('\n--- ④ 阴性对照：只调一轮工具时不该有任何重复 ---');
{
  await enqueue([
    { text: '只同步一次', toolCall: { name: 'stat', args: { path: 'self/report.md' } }, usage: { tokens_in: 30, tokens_out: 10 } },
    { text: '看完了。', usage: { tokens_in: 30, tokens_out: 10 } },
  ]);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再看一眼' }) });
  const msgs = await settle(chatId);
  const u = usageOf(msgs);
  ok('★ 单轮工具（2 次 request）账也对', Number(u?.tokens_in) === 60, `实际 ${u?.tokens_in}`);
  const files = msgs.filter((m) => m.kind === 'file');
  ok('（阴性）这一轮没重复发文件', files.length === 1, `${files.length} 条（含前面那轮的）`);
}

// ================================================================ 收尾
srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1500));

const pass = results.filter(Boolean).length;
console.log(`\nturn usage / send_file：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
