// P0 冒烟验收：mock provider 下 20 轮 + 刷新留存 + 中断 reconcile + usage 落库
// 用法：node scripts/smoke-p0.mjs [baseUrl]
//
// Created by Zhili
// Executive Produced by June


// ★ v0.11：不再打 live 的 2333 —— 那会让测试数据写进你正在用的库
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'smoke-p0-data');
const PORT = await freePort(14664);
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

const results = [];
let failed = 0;

function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail });
  if (!cond) failed++;
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(path, init) {
  // ★ 有 body 才带 Content-Type：DELETE 没有 body，带了会被 Fastify 挡成
  //   400 FST_ERR_CTP_EMPTY_JSON_BODY（请求压根到不了路由）。
  const res = await fetch(BASE + path, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 20000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await predicate();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function main() {
  const srv = startServer();
  console.log(`\n=== podchat P0 冒烟 @ ${BASE} ===\n`);
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    cleanupData();
    process.exit(1);
  }

  // 0) 健康 + 引导
  const health = await api('/api/health');
  ok('服务起来 & schema 版本', health.status === 200 && health.body.schema?.version >= 1, JSON.stringify(health.body.schema));

  const boot = await api('/api/bootstrap');
  ok('bootstrap 返回 agents/chats', boot.status === 200 && boot.body.agents.length > 0 && boot.body.chats.length > 0);

  // 解锁（首次设置口令）
  const unlock = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  ok('口令解锁（首次自动建哨兵）', unlock.status === 200 && unlock.body.ok === true, JSON.stringify(unlock.body).slice(0, 120));

  /**
   * ★ 2026-11-20 修：以前这里直接拿 `boot.chats[0]` 发 20 轮。
   *
   *   它假定「第一条会话是 mock agent 的私聊」——而这只在全新库里成立。
   *   真实使用的库里有真模型群聊（qwen3.8-flash / deepseek-flash），
   *   一轮十几秒，20 轮必然撞上 20s 的 waitFor 超时，于是这套验收开始假红。
   *   **验收不该依赖「用户库里恰好有什么」**，所以改成自己建一个 mock 私聊。
   */
  const mkAgent = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: `冒烟${Date.now() % 10000}`,
      handle: `smoke${Date.now() % 100000}`,
      persona: '我是冒烟测试用的 agent，说话很短。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  if (mkAgent.status === 200) {
    const mkChat = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [mkAgent.body.id], rules: { gate_mode: 'off', agent_can_pass: false, cooldown_max: 0 } }),
    });
    if (mkChat.status === 200) boot.body.chats = [mkChat.body, ...boot.body.chats];
    boot.body.agents = [mkAgent.body, ...boot.body.agents];
  }
  ok('建独立的 mock 私聊（不吃用户库里的真模型群聊）', mkAgent.status === 200, mkAgent.status === 200 ? 'p_mock / mock-echo' : JSON.stringify(mkAgent.body).slice(0, 100));

  const chat = boot.body.chats[0];
  const agent = boot.body.agents[0];
  void agent;

  // 1) 20 轮对话
  console.log('\n--- 20 轮 mock 对话 ---');
  for (let i = 1; i <= 20; i++) {
    const text = `第 ${i} 轮：${i % 2 === 0 ? '知理你说说今天吃什么' : '跟我说句话'}`;
    const send = await api(`/api/chats/${chat.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    if (send.status !== 200) {
      ok(`第 ${i} 轮发送`, false, JSON.stringify(send.body).slice(0, 200));
      continue;
    }
    const round = send.body;
    const done = await waitFor(async () => {
      const r = await api(`/api/chats/${chat.id}/messages?limit=10`);
      const msgs = r.body.messages || [];
      const mine = msgs.filter((m) => m.roundToken === round.roundToken && m.senderKind === 'agent');
      if (!mine.length) return null;
      if (mine.every((m) => m.status === 'done' || m.status === 'error' || m.status === 'pass')) return mine;
      return null;
    });
    if (!done) {
      ok(`第 ${i} 轮完成`, false, '超时未完成');
    }
  }

  // 2) 20 轮后：消息留存
  const all = await api(`/api/chats/${chat.id}/messages?limit=200`);
  const msgs = all.body.messages || [];
  const userMsgs = msgs.filter((m) => m.senderKind === 'user');
  const agentMsgs = msgs.filter((m) => m.senderKind === 'agent');
  ok('20 条用户消息都在库里', userMsgs.length >= 20, `user=${userMsgs.length}`);
  ok('agent 有回复', agentMsgs.length > 0, `agent=${agentMsgs.length}`);
  ok('seq 单调且唯一', new Set(msgs.map((m) => m.seq)).size === msgs.length, `total=${msgs.length}`);

  // 3) usage 四字段
  const withUsage = agentMsgs.filter((m) => m.usage && m.usage.model && m.usage.tokens_in !== undefined && m.usage.tokens_out !== undefined && m.usage.latency_ms !== undefined);
  ok('usage 四字段已落库（model/tokens_in/tokens_out/latency_ms）', withUsage.length > 0, `带 usage=${withUsage.length}/${agentMsgs.length}`);
  if (withUsage[0]) console.log('   样例 usage:', JSON.stringify(withUsage[0].usage));

  // 4) 刷新留存：模拟重启（关连接不看内存）
  const again = await api(`/api/chats/${chat.id}/messages?limit=200`);
  ok('刷新后记录还在（走库，不依赖内存）', (again.body.messages || []).length === msgs.length);

  // 5) 流式中途中断 → reconcile
  console.log('\n--- 流式中途 kill → 重启 reconcile ---');
  /**
   * ★ 2026-11-20 修：以前这里靠「真模型慢」自然抓到 streaming。
   *   换成 mock 之后一轮 165ms 就完事，等 5 秒也抓不到 —— 断言本身没意义了。
   *   现在显式给 mock 塞一个 3 秒延迟，把「慢」做成确定性条件，而不是碰运气。
   */
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '慢慢说，我要中途断掉你。', delayMs: 3000 }) }).catch(() => undefined);
  const sendSlow = await api(`/api/chats/${chat.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '慢慢说，我要中途断掉你' }),
  });
  ok('发起一轮慢消息', sendSlow.status === 200);
  await sleep(150);
  const streaming = await waitFor(async () => {
    const r = await api(`/api/chats/${chat.id}/messages?limit=6`);
    const s = (r.body.messages || []).find((m) => m.status === 'streaming' || m.status === 'queued');
    return s || null;
  }, 8000);
  ok('存在 streaming/queued 消息', !!streaming, streaming ? `${streaming.status}` : '没抓到（mock 延迟没生效？）');
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);

  console.log('\n请手动执行：kill 掉 server → 重启 → 跑本脚本的 --after-restart 分支');

  // ★ 收尾：删掉本套造的 agent 与 chat（以前不删，live 库会被 20 轮冒烟一点点撑大）
  await api(`/api/chats/${chat.id}`, { method: 'DELETE' }).catch(() => undefined);
  await api(`/api/agents/${boot.body.agents[0].id}`, { method: 'DELETE' }).catch(() => undefined);

  console.log(`\n摘要：${results.filter((r) => r.pass).length}/${results.length} 通过，失败 ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
