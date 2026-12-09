// v1.5 · F2：vault 锁着那一轮必须**看得见原因**（不能静默成「这轮没说话」）
//
// 背景：TODO 里挂着「锁定那一轮仍静默（orchestrator.ts:1222 的 reason:'locked' 没有消费方）」。
//   实测（2026-12-06）发现**用户视角早就不静默了**：真正拦路的是 turn.ts 的 providerConfig 异常，
//   v0.16 就把「vault 已锁定…去设置解锁」写进了气泡正文。orchestrator 那条只是门控的 fail-open 内部信号。
//   所以这一版不新增 UI 行为，只把「可见」这件事**钉成断言** —— 以前它全靠人肉记得。
//
// 覆盖：
//   L1 锁着发一句 → 那条 agent 消息 status=error
//   L2 原因可见：正文或 body.error.message 里必须出现「锁定 / vault」
//   L3 不是 noop/pass 那种「看起来没事」的形状
//   L4 阴性对照：解锁后同一条路 → status=done、有正文、且没有锁定字样
//
// 用法：node scripts/accept-locked.mjs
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
const DATA = path.join(ROOT, 'tmp', 'locked-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14761);
const BASE = `http://127.0.0.1:${PORT}`;
const FAKE_PORT = await freePort(14771);

/** 假端点：锁定场景用不到它（锁着走到 providerConfig 就断了），L4 阴性要用它证明「解锁后真能跑」 */
const fake = http.createServer((req, res) => {
  if ((req.url || '').includes('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '解锁之后正常说话。' } }] }) + '\n\n');
  res.write('data: ' + JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 4 }, choices: [] }) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const t = await res.text();
  try {
    return { status: res.status, body: JSON.parse(t) };
  } catch {
    return { status: res.status, body: t };
  }
}
const json = (b) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

/** 取这个群里最后一条 agent 消息 */
async function lastAgentMsg(chatId) {
  const list = await api(`/api/chats/${chatId}/messages?limit=20&read=0`);
  const agents = (list.body.messages ?? []).filter((m) => m.senderKind === 'agent');
  return agents[agents.length - 1] ?? null;
}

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
      /* not up */
    }
    await sleep(200);
  }
  if (!ready) throw new Error('server 没起来：' + boot.slice(-300));
  ok('服务起来', ready?.schema?.version === 14, String(ready?.schema?.version));

  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  // 假 provider（不联网也能过 providerConfig；锁着时连 key 都解不开，压根走不到请求）
  const prov = await api('/api/providers', {
    method: 'POST',
    ...json({ kind: 'openai-compat', label: '锁探针', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-x' }),
  });
  const ag = await api('/api/agents', {
    method: 'POST',
    ...json({ name: '锁探针', handle: uniqueHandle('lk'), persona: '测试。', provider_id: prov.body.id, model_id: 'fake-model' }),
  });
  const chat = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title: '锁探针群',
      members: [ag.body.id],
      // ★ 故意开 llm 门控：锁着时 orchestration 里的 runGate 也会撞 providerConfig
      rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'llm', agent_can_pass: true, auto_continue: false, maxAutoTurns: 1 },
    }),
  });
  const chatId = chat.body.id;

  // ---------------------------------------------------------------- L1~L3 锁着
  const lock = await api('/api/lock', { method: 'POST', ...json({}) });
  ok('先把 vault 锁上', lock.body?.locked === true, JSON.stringify(lock.body?.locked));

  await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text: '锁着的时候发一句。' }) });
  await sleep(1500);
  const lockedMsg = await lastAgentMsg(chatId);
  const lockedText = String(lockedMsg?.body?.text ?? '');
  const lockedErr = lockedMsg?.body?.error?.message ? String(lockedMsg.body.error.message) : '';

  ok('L1 锁着这一轮：agent 那条消息 status=error（不是 done）', lockedMsg?.status === 'error', String(lockedMsg?.status));
  ok(
    '★★ L2 原因可见：正文或 error.message 里出现「锁定」或 vault',
    /锁定|vault/i.test(lockedText) || /锁定|vault/i.test(lockedErr),
    JSON.stringify((lockedText || lockedErr).slice(0, 80)),
  );
  ok(
    'L3 不是「看起来没事」的形状（turn_outcome 不是 pass，也不是空正文无原因）',
    lockedMsg?.body?.turnOutcome !== 'pass' && (lockedText.length > 0 || lockedErr.length > 0),
    JSON.stringify({ outcome: lockedMsg?.body?.turnOutcome, len: lockedText.length }),
  );

  // ---------------------------------------------------------------- L4 阴性：解锁后同一路
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', ...json({ text: '解锁之后再说一句。' }) });
  await sleep(2500);
  const openMsg = await lastAgentMsg(chatId);
  const openText = String(openMsg?.body?.text ?? '');
  ok('L4 阴性：解锁后这一轮 status=done', openMsg?.status === 'done', String(openMsg?.status));
  ok(
    'L4-b 阴性：解锁后不再出现「锁定」字样（证明 L2 抓的是真原因，不是每轮都有的固定文案）',
    !/锁定|vault/i.test(openText),
    JSON.stringify(openText.slice(0, 80)),
  );
} catch (e) {
  ok('脚本自身没炸', false, String(e?.stack ?? e).slice(0, 400));
} finally {
  child.kill();
  fake.close();
  await sleep(200);
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n锁定可见：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
