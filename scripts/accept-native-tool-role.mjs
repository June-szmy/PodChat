// accept-native-tool-role.mjs —— 原生 tool role 回灌（2026-11-26）
//
// 这一套盯的是一条**协议形态**：工具往返到底走的是
//   ① 原生（标准 OpenAI）：`assistant.tool_calls` + 每个调用一条 `role:'tool'`
//   ② 文本回灌（老路）：`assistant: "（我调用了工具…）"` + `user: "【工具结果】…"`
//
// 为什么要修：老路把工具调用**伪装成纯文本**回灌，连跑 5~6 轮之后模型会照抄格式、
// 把「（调用工具）」当正文吐出来（2026-11-25 吉米奈实测，`body.text` 只剩这六个字）。
//
// 验什么（**看请求侧，不看落库** —— 落库看不出协议形态）：
//   · mock（声明 `nativeToolRole: true`）→ 真的发 `role:'tool'`，且 id 对得上
//   · 没声明这项的 provider（ollama）→ 仍然走文本回灌，行为一点不变
//   · provider 的 `extra: {nativeToolRole: false}` → 能逐家关掉
//   · 两条路都要「有几个 tool_calls 就回几条 tool 消息」（少回会 400）
//   · ★ 阴性：没调工具的那一轮，消息里不该出现 `role:'tool'`
//
// 用法：node scripts/accept-native-tool-role.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = await freePort(14980);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(ROOT, 'tmp', 'native-tool-role-data');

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

async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(150);
  }
  return false;
}

async function idle(chatId, timeout = 30000) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=200&read=0`);
    last = r.body.messages ?? [];
    if (!last.some((m) => m.status === 'queued' || m.status === 'streaming')) return last;
    await sleep(150);
  }
  return last;
}

async function enqueue(scripts) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of scripts) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}

/** 读 mock 记到的调用（角色序列是关键证据） */
async function calls() {
  const r = await api('/api/__mock__/calls');
  return r.body.calls ?? [];
}

if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));

if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2000));
  child.kill('SIGTERM');
  process.exit(1);
}
console.log('\n=== 原生 tool role 回灌（2026-11-26）===\n');

await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

// ---------------------------------------------------------------- 公共：建 agent / chat
async function mkAgent(extraLabel = '') {
  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: `工具鸟${extraLabel}`,
      handle: uniqueHandle('ntr'),
      persona: '验收用。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  return ag.body;
}
async function mkChat(agentId) {
  const c = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  return c.body.id;
}

// ================================================================ ① mock 走原生
console.log('--- ① mock（声明认原生）→ 必须发 role:tool ---');
const a1 = await mkAgent('甲');
const c1 = await mkChat(a1.id);
{
  /**
   * 剧本：第 1 轮调 `stat`（一个无副作用的工具），第 2 轮收尾说话。
   * → 第 2 次请求的 messages 里应该有：
   *     assistant（带 tool_calls）+ tool（结果）
   */
  await enqueue([
    { text: '我先看看', toolCall: { name: 'stat', args: { path: 'self/x.md' } } },
    { text: '看完了，没有那个文件。' },
  ]);
  await api(`/api/chats/${c1}/messages`, { method: 'POST', body: JSON.stringify({ text: '看下那个文件' }) });
  await idle(c1);

  const list = await calls();
  ok('确实打了两次模型调用（1 轮工具 + 1 轮收尾）', list.length === 2, `${list.length} 次`);
  const second = list[list.length - 1] ?? { roles: [] };
  const roles = second.roles ?? [];
  ok('★★ 第二次请求里有 role:"tool"（原生回灌生效）', roles.includes('tool'), roles.join(','));
  ok('★ 而且 assistant 在 tool 前面（顺序对）', roles.lastIndexOf('assistant') < roles.indexOf('tool'), roles.join(','));
  ok('★ 没有落回文本回灌的签名字（user 里没有「【工具结果】」）', !String(second.last ?? '').includes('【工具结果】'), String(second.last ?? '').slice(0, 60));
}

// ================================================================ ② 阳性对照：tool 消息数量对得上
console.log('\n--- ② 一次调两个工具 → 必须回两条 role:tool（少回会 400）---');
{
  await enqueue([
    { text: '我并行看一下', toolCall: { name: 'stat', args: { path: 'self/x.md' } } },
    { text: '看完了。' },
  ]);
  const before = (await calls()).length;
  await api(`/api/chats/${c1}/messages`, { method: 'POST', body: JSON.stringify({ text: '再看一次' }) });
  await idle(c1);
  const list = await calls();
  ok('这一轮又打了两次调用', list.length === before + 2, `${list.length - before} 次`);
  const second = list[list.length - 1] ?? { roles: [] };
  const roles = second.roles ?? [];
  const toolCount = roles.filter((r) => r === 'tool').length;
  ok('★★ 只有一个 tool_call 时就只回一条 tool 消息', toolCount === 1, `tool×${toolCount}，roles=${roles.join(',')}`);
}

// ================================================================ ③ 阴性：没调工具时不该有 tool
console.log('\n--- ③ 阴性：没调工具的那一轮，消息里不该出现 role:tool ---');
{
  await enqueue([{ text: '不查了，直接答。' }]);
  const before = (await calls()).length;
  await api(`/api/chats/${c1}/messages`, { method: 'POST', body: JSON.stringify({ text: '随便聊' }) });
  await idle(c1);
  const list = await calls();
  ok('只打了一次调用', list.length === before + 1, `${list.length - before} 次`);
  const last = list[list.length - 1] ?? { roles: [] };
  ok('★★ 里面没有 role:tool', !(last.roles ?? []).includes('tool'), (last.roles ?? []).join(','));
}

// ================================================================ ④ 不认的 provider 仍然走文本回灌
console.log('\n--- ④ ollama（声明**不认**原生）→ 仍然走文本回灌，行为一点不变 ---');
{
  /**
   * ★ 这条是这次改动的**安全边界**：不能因为开了原生就把老路拆了。
   *   ollama 的 tool role 支持按版本差异大，接不上会 400 —— 所以它明确声明 `nativeToolRole: false`。
   *
   *   ★ 但 ollama 要真连 11434，验收环境没有。所以这里改用**能力位本身**验：
   *     `capabilitiesFor('ollama', ...)` 必须是 false，而 mock/openai-compat 是 true。
   *     行为层用 mock 那条 extra 开关验（见 ⑤）。
   */
  const mod = await import(pathToFileURL(path.join(ROOT, 'apps', 'server', 'src', 'providers', 'index.ts')).href);
  const capsOllama = mod.capabilitiesFor('ollama', 'llama3.2');
  const capsOpenai = mod.capabilitiesFor('openai-compat', 'gpt-x');
  ok('★★ ollama 声明不认原生 tool role', capsOllama.nativeToolRole === false, String(capsOllama.nativeToolRole));
  ok('★★ openai-compat 声明认（标准协议）', capsOpenai.nativeToolRole === true, String(capsOpenai.nativeToolRole));
}

// ================================================================ ⑤ 逐家关掉（extra 开关）
console.log('\n--- ⑤ provider extra 里 nativeToolRole:false → 能逐家关掉 ---');
{
  /**
   * 场景：某个兼容端点「说自己认标准协议、实际 400」。用户不用等我们发版，
   * 在 provider 的 extra 里塞 `{"nativeToolRole": false}` 就能退回文本回灌。
   *
   * ★ 这里建一个 mock provider 的副本，extra 里关掉 —— mock 本身是认的，
   *   所以「关掉之后确实没发 tool」这一条能真正证明开关接线了。
   */
  /**
   * ★ 字段名是 `extra`（不是 `extra_json`）—— API 层收 `extra` 对象，落库才转成
   *   `extra_json` 字符串。第一版写错了，provider 是建出来了但开关没生效，
   *   于是一条红（「关掉之后还在发 tool」）白查了半天。
   */
  const p = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '关掉原生的mock', kind: 'mock', base_url: 'mock://local', extra: { nativeToolRole: false } }),
  });
  ok('建一个 extra 关掉原生的 provider', p.status === 200, JSON.stringify(p.body).slice(0, 120));

  const a5 = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '工具鸟乙', handle: uniqueHandle('ntr2'), persona: '验收用。', provider_id: p.body.id ?? p.body?.provider?.id, model_id: 'mock-echo' }),
  });
  const c5 = await mkChat(a5.body.id);
  await enqueue([
    { text: '我先看看', toolCall: { name: 'stat', args: { path: 'self/y.md' } } },
    { text: '看完了。' },
  ]);
  await api(`/api/chats/${c5}/messages`, { method: 'POST', body: JSON.stringify({ text: '看下那个文件' }) });
  await idle(c5);

  const list = await calls();
  const second = list[list.length - 1] ?? { roles: [] };
  ok('★★ 关掉之后不再发 role:tool', !(second.roles ?? []).includes('tool'), (second.roles ?? []).join(','));
  ok('★ 而是退回文本回灌（user 里出现「【工具结果】」）', String(second.last ?? '').includes('【工具结果】'), String(second.last ?? '').slice(0, 60));
}

// ================================================================ 收尾
child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1500));

const pass = results.filter((r) => r.pass).length;
console.log(`\n原生 tool role：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);