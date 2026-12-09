// v1.5 · F1：后台三个调用（门控 / 摘要 / 反思）的 temperature 可整体关掉
//
// 做法：起一个假 OpenAI 兼容端点，把收到的请求体记下来；然后**跑两遍完整场景**
//   （默认开 / 关掉），逐条看真发出去的 body 里有没有这个字段。
//   ★ 不验「源码里写了条件」——那只是同一句话换个地方说，验不出接线。
//   ★ 反思有「最小间隔」闸，所以两遍必须各用一份新库（同一个库里第二次会被 skipped）。
//
// 覆盖：
//   B1 默认 = 带（门控 0 / 摘要 0.3 / 反思 0.4），且三种调用**都真的发出去了**
//   B2 关掉之后三处都不带，且三种调用仍然发出去（不是「什么都没跑」的假绿）
//   B3 开关能写能读（GET /api/limits 的 backgroundTemperature）
//   B4 别的参数没被一起删掉（max_tokens 还在）
//
// 变异自查（去掉对应实现必须红，已手验）：把三处的 `...(sendBackgroundTemperature() ? {...} : {})`
//   改回写死，B2 立刻红。
//
// 用法：node scripts/accept-bg-temp.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_PORT = await freePort(14731);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 假端点（录 body）
let seen = [];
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
    seen.push({ url: req.url, body });
    if ((req.url || '').includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-temp' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 12, completion_tokens: 3 }, choices: [] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

/** 跑一遍完整场景；返回这一遍里发往假端点的全部请求体 */
async function scenario(tag, setBgTemperature) {
  const DATA = path.join(ROOT, 'tmp', `bg-temp-data-${tag}`);
  fs.rmSync(DATA, { recursive: true, force: true });
  const PORT = await freePort(14711);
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
  let ready = null;
  for (let i = 0; i < 150; i++) {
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
  if (!ready) throw new Error('server 没起来：' + boot.slice(-400));

  try {
    await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
    if (setBgTemperature !== undefined) {
      const r = await api('/api/limits', { method: 'PUT', ...json({ backgroundTemperature: setBgTemperature }) });
      ok(`[${tag}] 开关写进去了（backgroundTemperature=${setBgTemperature}）`, r.body?.backgroundTemperature === setBgTemperature, JSON.stringify(r.body?.backgroundTemperature));
    }
    const limits = await api('/api/limits');
    ok(`[${tag}] GET /api/limits 如实回报开关`, typeof limits.body?.backgroundTemperature === 'boolean', JSON.stringify(limits.body?.backgroundTemperature));

    const prov = await api('/api/providers', {
      method: 'POST',
      ...json({ kind: 'openai-compat', label: '假温度端点', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
    });
    const agent = await api('/api/agents', {
      method: 'POST',
      ...json({ name: '温度探针', handle: uniqueHandle('bt'), persona: '测试。', provider_id: prov.body.id, model_id: 'fake-temp' }),
    });
    const chat = await api('/api/chats', {
      method: 'POST',
      ...json({
        kind: 'group',
        title: '温度探针群',
        members: [agent.body.id],
        rules: {
          speak_policy: 'pooled',
          pool_size: 1,
          gate_mode: 'llm',
          // ★ 门控要真的被调，必须 agent_can_pass=true（orchestrator:984 的判据）
          agent_can_pass: true,
          auto_continue: false,
          maxAutoTurns: 1,
          cooldown_seconds: 0,
        },
      }),
    });
    const chatId = chat.body.id;

    seen = [];
    for (const t of ['第一句测试内容，聊聊今天的安排。', '第二句测试内容，再多说一点细节。', '第三句，凑够反思的轮数。']) {
      await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text: t }) });
      await sleep(500);
    }
    const sessList = await api(`/api/chats/${chatId}/sessions`);
    const sessId = (sessList.body ?? []).find((s) => s.status === 'active')?.id ?? sessList.body?.[0]?.id;
    await api(`/api/sessions/${sessId}/summarize`, { method: 'POST', ...json({}) });
    await sleep(600);
    const refl = await api(`/api/chats/${chatId}/reflect`, { method: 'POST', ...json({}) });
    await sleep(900);
    if (refl.body?.skipped) console.log(`[${tag}] 反思被跳过：${refl.body.skipped}`);
    return seen.filter((s) => (s.url || '').includes('/chat/completions'));
  } finally {
    child.kill();
    await sleep(300);
  }
}

const hasT = (s) => 'temperature' in (s.body ?? {});
const gate = (list) => list.filter((s) => s.body?.max_tokens === 24);
const refl = (list) => list.filter((s) => s.body?.max_tokens === 900);
/** 摘要：`SUMMARY_MAX_TOKENS` = 300（改这个常量时这里会变成 0 条，B1-c 会直接红，当哨兵用） */
const summ = (list) => list.filter((s) => s.body?.max_tokens === 300);

try {
  const on = await scenario('on', undefined);
  ok('B1-a 门控真的发出去了（max_tokens=24）', gate(on).length > 0, String(gate(on).length));
  ok('B1-b 门控带 temperature=0', gate(on).length > 0 && gate(on).every((s) => s.body.temperature === 0), JSON.stringify(gate(on).map((s) => s.body.temperature)));
  ok('B1-c 摘要真的发出去了', summ(on).length > 0, String(summ(on).length));
  ok('B1-d 摘要带 temperature=0.3', summ(on).some((s) => s.body.temperature === 0.3), JSON.stringify(summ(on).map((s) => s.body.temperature)));
  ok('B1-e 反思真的发出去了（max_tokens=900）', refl(on).length > 0, String(refl(on).length));
  ok('B1-f 反思带 temperature=0.4', refl(on).length > 0 && refl(on).every((s) => s.body.temperature === 0.4), JSON.stringify(refl(on).map((s) => s.body.temperature)));

  const off = await scenario('off', false);
  ok('B2-a 关掉后门控仍然发出去（不是假绿）', gate(off).length > 0, String(gate(off).length));
  ok('B2-b 关掉后摘仍然发出去', summ(off).length > 0, String(summ(off).length));
  ok('B2-c 关掉后反思仍然发出去', refl(off).length > 0, String(refl(off).length));
  ok(
    '★★ B2-d 三处请求体里一个 temperature 都没有',
    gate(off).length + summ(off).length + refl(off).length > 0 && [...gate(off), ...summ(off), ...refl(off)].every((s) => !hasT(s)),
    JSON.stringify([...gate(off), ...summ(off), ...refl(off)].map((s) => ({ mt: s.body?.max_tokens, has: hasT(s) }))),
  );
  ok('B4 别的参数没被一起删掉（max_tokens 还在）', [...gate(off), ...summ(off), ...refl(off)].every((s) => typeof s.body?.max_tokens === 'number'));
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  fake.close();
  await sleep(200);
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n后台温度：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);