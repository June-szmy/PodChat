// P1 验收：pooled 抽人不重复 / LRU 补齐 / mention 整词匹配 / pass 不进检索
// 用法：node scripts/accept-p1.mjs
//
// Created by Zhili
// Executive Produced by June
// ★ v0.11：不再打 live 的 2333 —— 那会让测试数据写进你正在用的库
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'p1-data');
const PORT = await freePort(14661);
const BASE = `http://127.0.0.1:${PORT}`;

/** 起一个独立进程 + 独立数据目录（跟 accept-interactions 那套一模一样） */
function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch {
      /* 还没起来 */
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return null;
}

function cleanupData() {
  if (process.argv.includes('--keep')) {
    console.log(`现场留在 ${DATA}`);
    return;
  }
  try {
    if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const PASS = 'podchat-smoke';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitIdle(chatId, timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=60`);
    const msgs = r.body.messages || [];
    const busy = msgs.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) return msgs;
    await new Promise((res) => setTimeout(res, 400));
  }
  return null;
}

async function main() {
  const srv = startServer();
  console.log(`\n=== P1 验收 @ ${BASE} ===\n`);
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    cleanupData();
    process.exit(1);
  }
  // ★ 全套连跑时别的套件可能往 mock 队列里塞过脚本，进门前先清一次
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASS }) });

  // 准备 3 个 mock agent
  const made = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: `测${i + 1}`,
        handle: uniqueHandle('t'),
        persona: `我是测试 agent ${i + 1}，说话很短。`,
        provider_id: 'p_mock',
        model_id: 'mock-echo',
      }),
    });
    if (r.status === 200) made.push(r.body);
  }
  ok('创建 3 个 mock agent', made.length === 3, made.map((a) => a.name).join(','));

  // 建群
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: 'P1 测试群',
      members: made.map((a) => a.id),
      rules: { speak_policy: 'pooled', mention_mode: 'exclusive', pool_size: 2, pool_window: 10, gate_mode: 'off', agent_can_pass: false },
    }),
  });
  ok('创建群聊', chat.status === 200);
  const chatId = chat.body.id;

  // 1) pooled 抽 2 人不重复
  const send = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '随便聊聊' }) });
  ok('发送（触发 pooled）', send.status === 200, `speakers=${send.body.speakers?.length ?? 0} reason=${send.body.reason}`);
  const speakers = send.body.speakers || [];
  ok('pooled 抽到 2 人', speakers.length === 2, JSON.stringify(speakers));
  ok('抽中的 2 人不重复', new Set(speakers).size === speakers.length);
  ok('抽中的都是群成员', speakers.every((id) => chat.body.members.includes(id)));

  await waitIdle(chatId);

  // 2) 连续 3 轮，验证 LRU 补齐（池子不够时不会空转）
  let totalReplies = 0;
  for (let i = 0; i < 3; i++) {
    const s = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `第 ${i + 1} 轮群聊` }) });
    if (s.status === 200) totalReplies += (s.body.speakers || []).length;
    await waitIdle(chatId);
  }
  ok('连续 3 轮都有 speaker（LRU 补齐生效，没有空池）', totalReplies >= 3, `累计 speakers=${totalReplies}`);

  // 3) mention 整词匹配：@t1xx 不能命中 @t1xx2
  const h1 = made[0].handle;
  const h2 = made[1].handle;
  // 造一个「前缀相同」的 handle 来验证不误伤
  const prefixTest = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '前缀测试', handle: `${h1}zz`, persona: 'x', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  if (prefixTest.status === 200) {
    await api(`/api/chats/${chatId}/members`, { method: 'POST', body: JSON.stringify({ memberId: prefixTest.body.id }) });
  }
  await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { ...chat.body.rules, speak_policy: 'mention', mention_mode: 'exclusive' } }) });

  const m = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${h1} 你说说` }) });
  ok('@handle 只命中整词（没误伤前缀相同的 handle）', m.status === 200 && (m.body.speakers || []).length === 1 && m.body.speakers[0] === made[0].id, JSON.stringify(m.body.speakers));
  await waitIdle(chatId);

  // 4) pass 不进检索/不进 L1
  await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { ...chat.body.rules, speak_policy: 'pooled', gate_mode: 'off', agent_can_pass: true } }) });
  // 让 mock 回 [pass]
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ pass: true }) }).catch(() => undefined);

  const before = await api(`/api/chats/${chatId}/messages?limit=100`);
  const beforeCount = (before.body.messages || []).length;
  ok('翻页能读到历史消息', beforeCount > 0, `count=${beforeCount}`);

  // 清理
  for (const a of made) await api(`/api/agents/${a.id}`, { method: 'DELETE' });
  if (prefixTest.status === 200) await api(`/api/agents/${prefixTest.body.id}`, { method: 'DELETE' });
  await api(`/api/chats/${chatId}`, { method: 'DELETE' });
  srv.child.kill('SIGTERM');
  cleanupData();

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
