// 工具调用残渣兜底（v1.7.4）
//
// 守什么：网关把 GLM 模板当正文吐回来时，正文里那截残渣不许落库、不许进 L1/摘要/FTS/导出；
//   命中时留 `body.tool_residue` 痕；不自动重试；流式侧命中后不再往前端推。
//   纯函数判据在 `apps/server/src/core/residue.ts`，这里 15 条纯函数 + 8 条端到端。
//
// 现场（2026-12-07）：吐槽区 seq 25，body.text 整段就是
//   memory_search<arg_key>query</arg_key><arg_value>…</arg_value></tool_call>，usage.tokens_out = 35。
//
// 变异自查（去掉对应实现必须红，开工时手验过）：
//   ① 把 turn.ts 的 `const residue = stripToolResidue(text)` 那三行注释掉 → E1/E2/E3/E5/E6 一起红
//   ② 把 residue.ts 的「剥尾部裸工具名」删掉 → P4/P15 红
//   ③ 把「句末标点才保留」改成一律保留 → P3/E6 红
//
// 用法：node scripts/accept-tool-residue.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';
import { RESIDUE_ALERT_STREAK, streakAfter, stripToolResidue } from '../apps/server/src/core/residue.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_PORT = await freePort(14761);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ 纯函数 15 条
{
  const RESIDUE = 'memory_search<arg_key>query</arg_key><arg_value>排队回复 顺序随机 PodChat</arg_value></tool_call>';

  const r1 = stripToolResidue(RESIDUE);
  ok('P1 纯残渣 → 正文空、命中 <arg_key>', r1.text === '' && r1.cut?.marker === '<arg_key>', JSON.stringify(r1.text));

  const r2 = stripToolResidue(`我先查一下。${RESIDUE}`);
  ok('P2 前缀以句号收尾 → 保留前缀', r2.text === '我先查一下。', JSON.stringify(r2.text));

  const r3 = stripToolResidue(`我先查一下${RESIDUE}`);
  ok('P3 半句前缀（无句末标点）→ 整条丢', r3.text === '' && r3.cut?.keptPrefix === false, JSON.stringify(r3.text));

  const r4 = stripToolResidue('好的。memory_search<arg_key>q</arg_key>');
  ok('P4 连切尾部裸工具名（不留 memory_search）', r4.text === '好的。', JSON.stringify(r4.text));

  const r5 = stripToolResidue('ok. memory_search<arg_key>q</arg_key>');
  ok('P5 半角句点也算句末标点', r5.text === 'ok.', JSON.stringify(r5.text));

  const r6 = stripToolResidue('写法是 `memory_search<arg_key>x</arg_key>` 这个。');
  ok('P6 行内代码里的不算残渣', r6.cut === null && r6.text.startsWith('写法是'), JSON.stringify(r6.text.slice(0, 20)));

  const r7 = stripToolResidue('示例：\n```\n<tool_call>x</tool_call>\n```\n');
  ok('P7 围栏里的不算残渣', r7.cut === null, String(r7.cut));

  const r8 = stripToolResidue('例子。\n```\n<tool_call>x</tool_call>\n```\n然后。memory_search<arg_key>q</arg_key>');
  ok('P8 围栏豁免，围栏之后照样切', r8.text.endsWith('然后。') && r8.cut?.marker === '<arg_key>', JSON.stringify(r8.text.slice(-8)));

  const r9 = stripToolResidue('<arg_value>v</arg_value><arg_key>k</arg_key>');
  ok('P9 多个 marker 取最早那个', r9.cut?.at === 0 && r9.cut?.marker === '<arg_value>', `${r9.cut?.at} ${r9.cut?.marker}`);

  const r10 = stripToolResidue('答完了。<tool_call>{"name":"x"}</tool_call>');
  ok('P10 <tool_call> 命中', r10.text === '答完了。', JSON.stringify(r10.text));

  const r11 = stripToolResidue('答完了。<arg_value>v</arg_value>');
  ok('P11 <arg_value> 单独出现也命中', r11.text === '答完了。', JSON.stringify(r11.text));

  const r12 = stripToolResidue('答完了。</tool_call>');
  ok('P12 </tool_call> 命中', r12.text === '答完了。', JSON.stringify(r12.text));

  const normal = '今天天气不错，我们去吃饭吧。';
  const r13 = stripToolResidue(normal);
  ok('P13 正常文本原样返回（cut=null）', r13.cut === null && r13.text === normal, JSON.stringify(r13.text));

  const r14 = stripToolResidue(`x<arg_key>${'y'.repeat(300)}`);
  ok('P14 preview ≤ 120 字且含 marker', (r14.cut?.preview.length ?? 999) <= 120 && !!r14.cut?.preview.includes('<arg_key>'), String(r14.cut?.preview.length));

  const r15 = stripToolResidue('好的。  memory_insert <arg_key>text</arg_key>');
  ok('P15 工具名前后的空白一起剥', r15.text === '好的。', JSON.stringify(r15.text));
}

// ------------------------------------------------------------------ 假端点
let asked = [];
let replyChunks = ['好。'];
let usageOut = 35;
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
    if ((req.url || '').includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-residue' }] }));
      return;
    }
    asked.push({ url: req.url, body });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const c of replyChunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: usageOut }, choices: [] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

// ------------------------------------------------------------------ 起服务
const DATA = path.join(ROOT, 'tmp', 'residue-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14762);
const BASE = `http://127.0.0.1:${PORT}`;

const api = async (p, init) => {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
};
const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

try {
  let ready = null;
  for (let i = 0; i < 150; i++) {
    try {
      const h = await api('/api/health');
      if (h.status === 200) {
        ready = h.body;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-400));

  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  const prov = await api('/api/providers', {
    method: 'POST',
    ...json({ kind: 'openai-compat', label: '假残渣端点', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  const agent = await api('/api/agents', {
    method: 'POST',
    ...json({ name: '残渣探针', handle: uniqueHandle('rs'), persona: '测试。', provider_id: prov.body.id, model_id: 'fake-residue' }),
  });
  const chat = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title: '残渣探针群',
      members: [agent.body.id],
      rules: {
        speak_policy: 'pooled',
        pool_size: 1,
        max_speakers_per_round: 1,
        gate_mode: 'off',
        agent_can_pass: false,
        auto_continue: false,
        cooldown_seconds: 0,
      },
    }),
  });
  const chatId = chat.body.id;

  /** 跑一轮，返回这一轮的 agent 消息 DTO */
  async function runTurn(text) {
    asked = [];
    const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text }) });
    const round = r.body?.userMessage?.roundToken;
    for (let i = 0; i < 100; i++) {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages;
      const mine = list.filter((m) => m.roundToken === round && m.senderKind === 'agent');
      if (mine.length && mine.every((m) => m.status === 'done' || m.status === 'error')) {
        await sleep(120); // 让落库与异步摘要让开
        return mine[mine.length - 1];
      }
      await sleep(150);
    }
    throw new Error('turn 没结束：' + text.slice(0, 20));
  }

  const RESIDUE = 'memory_search<arg_key>query</arg_key><arg_value>排队回复 顺序随机 PodChat</arg_value></tool_call>';

  // E1–E4：纯残渣
  replyChunks = ['memory_search', '<arg_key>query</arg_key>', '<arg_value>排队回复</arg_value>', '</tool_call>'];
  const m1 = await runTurn('查一下排队机制。');
  ok('E1 纯残渣 → body.text 是空串', m1.body?.text === '', JSON.stringify(m1.body?.text));
  ok('E2 三态落到 empty_completion', m1.body?.turn_outcome === 'empty_completion', String(m1.body?.turn_outcome));
  ok(
    'E3 body.tool_residue 留痕（marker / dropped / preview）',
    m1.body?.tool_residue?.marker === '<arg_key>' && m1.body?.tool_residue?.dropped > 0 && String(m1.body?.tool_residue?.preview).includes('<arg_key>'),
    JSON.stringify(m1.body?.tool_residue),
  );
  ok('E4 只请求了一次 provider（不自动重试）', asked.length === 1, `asked=${asked.length}`);
  ok('E8 切正文不切账（tokens_out 照记）', (m1.usage?.tokens_out ?? 0) > 0, String(m1.usage?.tokens_out));

  // E5：真话 + 残渣 → 只留真话
  replyChunks = ['我先查一下。', RESIDUE];
  const m2 = await runTurn('再查一下。');
  ok('E5 前缀是真话 → 只保留前缀', m2.body?.text === '我先查一下。', JSON.stringify(m2.body?.text));

  // E6：半句前缀 → 整条丢
  replyChunks = ['我先查一下', RESIDUE];
  const m3 = await runTurn('半句那种。');
  ok('E6 半句前缀 → 整条丢（正文空）', m3.body?.text === '', JSON.stringify(m3.body?.text));

  // E7：围栏讲解 → 原样保留（不误杀）
  const codeReply = '写法是 `memory_search<arg_key>x</arg_key>` 这样。';
  replyChunks = [codeReply];
  const m4 = await runTurn('行内代码这种呢。');
  ok('E7 行内代码里的模板不被切', m4.body?.text === codeReply && !m4.body?.tool_residue, JSON.stringify(m4.body?.text));

  // ---------------------------------------------------------------- v1.9.2 连续残渣计数
  // 到 E7 为止已经连过 3 次残渣（E1 / E5 / E6），E7 是正常回复 —— 计数应当在此归零。
  console.log('\n--- 连续残渣计数（v1.9.2） ---');
  ok('S1 第 1 次残渣 streak=1', m1.body?.tool_residue?.streak === 1, String(m1.body?.tool_residue?.streak));
  ok('S2 第 2 次加到 2', m2.body?.tool_residue?.streak === 2, String(m2.body?.tool_residue?.streak));
  ok('S3 第 3 次到阈值，streak=3', m3.body?.tool_residue?.streak === 3, String(m3.body?.tool_residue?.streak));
  ok('S4 阈值那一响带 alert', m3.body?.tool_residue?.alert === true, JSON.stringify(m3.body?.tool_residue?.alert));
  ok('S5 前两次不带 alert（没到阈值不吓人）', !m1.body?.tool_residue?.alert && !m2.body?.tool_residue?.alert, '');
  ok('S6 正常回复不写 tool_residue（也就不会把 streak 带出去）', !m4.body?.tool_residue, JSON.stringify(m4.body?.tool_residue));
  // 正常回复之后再来一次残渣 → 从 1 重新数（证明真的归零，不是一路累加）
  replyChunks = ['memory_search', '<arg_key>query</arg_key>', '<arg_value>再查</arg_value>', '</tool_call>'];
  const m5 = await runTurn('再来一次。');
  ok('S7 正常回复之后重置：再来一次残渣 streak=1', m5.body?.tool_residue?.streak === 1, String(m5.body?.tool_residue?.streak));
  ok('S8 重置之后不带 alert', !m5.body?.tool_residue?.alert, '');
  ok('S9 纯函数 streakAfter：命中 +1 / 不命中归零', streakAfter(0, true) === 1 && streakAfter(2, true) === 3 && streakAfter(3, false) === 0, '');
  ok('S10 streakAfter 不吃负数（脏状态不放大）', streakAfter(-5, true) === 1, String(streakAfter(-5, true)));
  ok('S11 告警阈值常量是 3（改阈值要同改这里）', RESIDUE_ALERT_STREAK === 3, String(RESIDUE_ALERT_STREAK));
} finally {
  child.kill();
  fake.close();
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n工具调用残渣：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：' + results.filter((r) => !r.pass).map((r) => r.name).join(' / '));
  process.exit(1);
}
