// 成本单价快照验收（DESIGN §11.5 / 千问第四轮评审第 1 条）
//
// 为什么单独一套：这条不是「功能」，是**证据链**。
//   账本存的是算好的 `cost`，改了价目不会重算历史 —— 这点本来是对的。
//   但没存「当时用的单价」，改完价目回头查上个月的账，就是一堆没人知道怎么来的数字。
//
// 本套要钉死的三件事：
//   ① 新账带单价快照（改价目前后各写一笔，两笔的快照不同、cost 不互相影响）
//   ② **老账不被回填**（`price_stamped=0`，且 cost 一个数都不变）
//   ③ 面板能把「带快照 / 不带快照」分开报，不混在一起装可信
//
// 用法：node scripts/accept-cost-snapshot.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'costsnap-data');
// ★ v0.16：系统分配端口（写死撞过 Windows 保留段）
const PORT = await freePort(14633);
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
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, raw: text };
}

async function waitFor(fn, timeout = 30000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

function readLedger() {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  const rows = db
    .prepare('SELECT at,kind,model_id,tokens_in,tokens_out,cost,price_in_snapshot,price_out_snapshot,price_stamped FROM cost_ledger ORDER BY id ASC')
    .all();
  db.close();
  return rows;
}

async function main() {
  console.log('\n=== 成本单价快照：改价目之后还解释得清历史吗 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0', PODCHAT_MOCK_DELAY_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  const ready = await waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, 30000);
  ok(`冷启动（独立端口 ${PORT}）`, !!ready);
  ok('schema 已经是 v6（快照列在）', (ready?.schema?.version ?? 0) >= 6, `version=${ready?.schema?.version}`);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);

  // ---------- ① 先造一笔「早期记录」（模拟 v0.9 之前的账）----------
  console.log('\n--- ① 造一笔早期记录（模拟没快照的老账）---');
  {
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    db.prepare(
      "INSERT INTO cost_ledger (at,kind,provider_id,model_id,tokens_in,tokens_out,cost,detail) VALUES (?,?,?,?,?,?,?,?)",
    ).run(Date.now() - 86400000, 'chat', 'p_mock', 'mock-echo', 1000, 100, 0.5, 'legacy 老账');
    db.close();
    const rows = readLedger();
    ok('老账写进去了（1 条）', rows.length === 1, `${rows.length} 条`);
    ok('★ 老账的 price_stamped=0（不是 1）', Number(rows[0].price_stamped) === 0, `stamped=${rows[0].price_stamped}`);
    ok('★ 老账的单价快照是 NULL（没有就是没有，不编）', rows[0].price_in_snapshot === null && rows[0].price_out_snapshot === null, `in=${rows[0].price_in_snapshot}`);
    ok('老账的 cost 还是 0.5（没被回填/重算）', Math.abs(Number(rows[0].cost) - 0.5) < 1e-9, `cost=${rows[0].cost}`);
  }

  // ---------- ② 配第一版价目，写一笔新账 ----------
  console.log('\n--- ② 配价目（10 元/百万）后写一笔 ---');
  let agentId = '';
  let chatId = '';
  {
    const price = await api('/api/prices', {
      method: 'PUT',
      body: JSON.stringify({ provider_id: 'p_mock', model_id: 'mock-echo', price_in: 10, price_out: 30 }),
    });
    ok('价目写入成功', price.status === 200, `in=10 out=30`);

    const ag = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: '成本员', handle: `cs${Date.now() % 100000}`, persona: 'x', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });
    agentId = ag.body.id;
    const ch = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
    });
    chatId = ch.body.id;

    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '第一笔回答。' }) });
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第一笔' }) });
    await waitFor(async () => {
      const r = await api(`/api/chats/${chatId}/messages?limit=20&read=0`);
      return (r.body.messages ?? []).some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 20000);

    const rows = readLedger();
    const fresh = rows.filter((r) => Number(r.price_stamped) === 1);
    ok('★ 新账带快照（price_stamped=1）', fresh.length >= 1, `${fresh.length} 条`);
    ok('★ 快照里存了当时的单价（in=10）', fresh.length > 0 && Math.abs(Number(fresh[0].price_in_snapshot) - 10) < 1e-9, `in_snapshot=${fresh[0]?.price_in_snapshot}`);
    ok('快照里也存了输出价（out=30）', fresh.length > 0 && Math.abs(Number(fresh[0].price_out_snapshot) - 30) < 1e-9, `out_snapshot=${fresh[0]?.price_out_snapshot}`);
  }

  const firstFreshCost = readLedger().filter((r) => Number(r.price_stamped) === 1)[0]?.cost;

  // ---------- ③ 改价目（翻倍），再写一笔 ----------
  console.log('\n--- ③ 改价目（20 元/百万，翻倍）后再写一笔 ---');
  {
    await api('/api/prices', { method: 'PUT', body: JSON.stringify({ provider_id: 'p_mock', model_id: 'mock-echo', price_in: 20, price_out: 60 }) });
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '第二笔回答。' }) });
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第二笔' }) });
    await waitFor(async () => {
      const r = await api(`/api/chats/${chatId}/messages?limit=20&read=0`);
      return (r.body.messages ?? []).some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 20000);

    const rows = readLedger();
    const stamped = rows.filter((r) => Number(r.price_stamped) === 1).sort((a, b) => a.at - b.at);
    ok('★ 两笔新账各自带各自的快照（10 和 20 都在）', stamped.some((r) => Number(r.price_in_snapshot) === 10) && stamped.some((r) => Number(r.price_in_snapshot) === 20), stamped.map((r) => r.price_in_snapshot).join(','));

    /**
     * ★ 最关键的一条：**改价目不能改历史账**。
     *   第一笔（价目 10 时写的）的 cost 必须原封不动 —— 它不是拿现价 20 重算的。
     */
    const first = stamped.find((r) => Number(r.price_in_snapshot) === 10);
    ok('★ 改价目之后，早先那笔账的 cost 一个字没变', Math.abs(Number(first?.cost) - Number(firstFreshCost)) < 1e-9, `原 ${firstFreshCost} → 现在 ${first?.cost}`);
    ok('★ 老账（没快照那条）的 cost 也没被碰', (() => {
      const legacy = readLedger().find((r) => r.detail === 'legacy 老账' || Number(r.price_stamped) === 0);
      return legacy && Math.abs(Number(legacy.cost) - 0.5) < 1e-9;
    })(), '还是 0.5');
  }

  // ---------- ④ 面板能区分「带快照 / 不带快照」----------
  console.log('\n--- ④ 面板要把两种账分开报 ---');
  {
    const cost = await api('/api/cost');
    const mockRow = (cost.body?.byModel ?? []).find((m) => m.modelId === 'mock-echo');
    ok('byModel 里有 stampedCalls 字段', mockRow && typeof mockRow.stampedCalls === 'number', `stampedCalls=${mockRow?.stampedCalls}`);
    ok('★ 带快照的条数 < 总条数（老账没快照，能区分开）', (mockRow?.stampedCalls ?? 0) < (mockRow?.calls ?? 0), `stamped=${mockRow?.stampedCalls} / calls=${mockRow?.calls}`);
    ok('byModel 里有 currentPrice（现值与历史分开）', !!mockRow?.currentPrice, JSON.stringify(mockRow?.currentPrice ?? null));
    ok('currentPrice 是现值（20），不是历史值', mockRow?.currentPrice && Math.abs(Number(mockRow.currentPrice.in) - 20) < 1e-9, `in=${mockRow?.currentPrice?.in}`);
  }

  // ---------- ⑤ 田调：单价快照是真写进库的，不是只在内存里 ----------
  console.log('\n--- ⑤ 直接查库确认（不是信接口）---');
  {
    const rows = readLedger();
    ok('库里 3 条账（1 老 + 2 新）', rows.length === 3, `${rows.length} 条`);
    ok('老的那条 price_in_snapshot 仍是 NULL', rows[0].price_in_snapshot === null, `in=${rows[0].price_in_snapshot}`);
    ok('两条新的都有快照值', rows.slice(1).every((r) => r.price_in_snapshot !== null), rows.slice(1).map((r) => r.price_in_snapshot).join(','));
  }

  child.kill('SIGTERM');
  await sleep(400);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
