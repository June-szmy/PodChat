// 耐久验收：长跑 soak（REMAINING「耐久验收」第一条，千问评审建议）
//
// 功能齐了之后该问的不是「能不能」，是「**跑久了会怎样**」。这个脚本跑 N 轮无人值守，
// 每轮记一条采样，最后看四件事：
//   ① 上下文会不会爆（why.budget.ratio 有没有往上爬）
//   ② 摘要链会不会退化（摘要在不在滚、锚点有没有推进、每次摘多少条）
//   ③ DB 会不会失控增长（app.db 字节数 + 消息条数）
//   ④ 有没有内存泄漏（进程 RSS 曲线）
//
// ★ 跑得慢是正常的：mock 有延迟，200 轮跑几分钟。默认 120 轮，`--rounds=N` 可改。
// ★ 只走 HTTP API + 读**自己探针目录**的 db 文件和进程 RSS（不读 live 库）。
//
// 用法：
//   node scripts/accept-soak.mjs                 # 120 轮（约 3~5 分钟）
//   node scripts/accept-soak.mjs --rounds=500    # 长跑
//   node scripts/accept-soak.mjs --rounds=60 --summary-every=10
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'soak-data');
const PORT = await freePort(14633);
const BASE = `http://127.0.0.1:${PORT}`;

const arg = (k, d) => {
  const m = process.argv.find((a) => a.startsWith(`--${k}=`));
  return m ? Number(m.split('=')[1]) : d;
};
const ROUNDS = arg('rounds', 120);
const SUMMARY_EVERY = arg('summary-every', 10);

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

async function waitFor(fn, timeout = 60000, interval = 100) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

const dbSize = () => {
  try {
    return fs.statSync(path.join(DATA, 'app.db')).size;
  } catch {
    return 0;
  }
};

async function main() {
  console.log(`\n=== 长跑 soak：${ROUNDS} 轮（每 ${SUMMARY_EVERY} 轮压一次摘要）===\n`);
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      // ★ mock 延迟压到 0：soak 看的是「跑久了会怎样」，不是「打字机好不好看」
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0', PODCHAT_MOCK_DELAY_MS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '耐跑',
      handle: uniqueHandle('soak'),
      persona: '我是长跑测试 agent，回答很短。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
      params: { temperature: 0.5, max_tokens: 64 },
    }),
  });
  const agentId = ag.body.id;
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, cooldown_max: 0 } }),
  });
  const chatId = chat.body.id;
  const sess = (await api(`/api/chats/${chatId}/sessions`)).body.find((s) => s.status === 'active');
  ok('建 agent + 私聊', !!agentId && !!chatId, chatId);

  const samples = [];
  const t0 = Date.now();
  let rssPeak = 0;
  let summaryCalls = 0;

  for (let i = 1; i <= ROUNDS; i++) {
    // ★ 每轮内容都不重复：重复内容会触发「没新信息就闭嘴」的刹车，soak 就跑不动了
    await api('/api/chats/' + chatId + '/messages', {
      method: 'POST',
      body: JSON.stringify({ text: `第 ${i} 轮：随便聊点不重复的东西，编号 ${i * 7919}。` }),
    });
    // 等这一轮跑完（mock 零延迟，通常几十毫秒）
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=8&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);

    // 采样
    if (i % 10 === 0 || i === 1) {
      const dbg = await api(`/api/chats/${chatId}/debug`);
      const ctx = dbg.body.lastContext;
      const seg = ctx?.segments?.find((s) => s.name === 'verbatim');
      const sumSeg = ctx?.segments?.find((s) => s.name === 'summary');
      const rss = (() => {
        try {
          return Number(child.pid ? fs.readFileSync(`/proc/${child.pid}/statm`, 'utf8').split(' ')[1] : 0) * 4096;
        } catch {
          return 0;
        }
      })();
      // /proc 在 Windows 上没有；退回 tasklist
      let rssBytes = rss;
      if (!rssBytes) {
        try {
          const { execSync } = await import('node:child_process');
          const line = execSync(`tasklist /FI "PID eq ${child.pid}" /FO CSV /NH`, { encoding: 'utf8' }).trim();
          const m = line.match(/"([\d,]+) K"/);
          if (m) rssBytes = Number(m[1].replace(/,/g, '')) * 1024;
        } catch {
          /* ignore */
        }
      }
      rssPeak = Math.max(rssPeak, rssBytes);
      samples.push({
        round: i,
        verbatimItems: seg?.items ?? 0,
        verbatimTokens: seg?.tokens ?? 0,
        summaryTokens: sumSeg?.tokens ?? 0,
        budgetRatio: ctx?.budget?.ratio ?? 0,
        dbBytes: dbSize(),
        rssBytes,
      });
    }

    // 周期性压摘要（模拟真实使用：20 轮触发一次是默认，这里加速）
    if (i % SUMMARY_EVERY === 0) {
      const r = await api(`/api/sessions/${sess.id}/summarize`, { method: 'POST', body: '{}' });
      if (r.body?.ok) summaryCalls++;
      await sleep(50);
    }
  }
  const elapsed = Date.now() - t0;

  // ---------------- 四项断言 ----------------
  console.log(`\n采样（每 10 轮一条）：`);
  for (const s of samples) {
    console.log(
      `  轮 ${String(s.round).padStart(3)} | verbatim ${String(s.verbatimItems).padStart(2)} 条/${String(s.verbatimTokens).padStart(4)} tok | summary ${String(s.summaryTokens).padStart(3)} tok | 预算 ${(s.budgetRatio * 100).toFixed(0)}% | DB ${(s.dbBytes / 1024).toFixed(0)}KB | RSS ${(s.rssBytes / 1024 / 1024).toFixed(0)}MB`,
    );
  }

  // ① 上下文不爆：预算占比不该一路爬上去（verbatim 有 60 条硬顶，摘要会压）
  const firstRatio = samples[0]?.budgetRatio ?? 0;
  const lastRatio = samples[samples.length - 1]?.budgetRatio ?? 0;
  ok('★ ① 预算占比没有一路爬满（< 60%）', lastRatio < 0.6, `${(firstRatio * 100).toFixed(0)}% → ${(lastRatio * 100).toFixed(0)}%`);
  // verbatim 条数有上限（60 条），不该线性涨
  const maxVerbatim = Math.max(...samples.map((s) => s.verbatimItems));
  ok('★ ① L1 原文窗有硬顶（≤ 60 条）', maxVerbatim <= 60, `峰值 ${maxVerbatim} 条`);

  // ② 摘要链在滚：至少压过几次，且锚点推进了
  const sessNow = (await api(`/api/chats/${chatId}/sessions`)).body.find((s) => s.id === sess.id);
  /**
   * ★ 2026-12-02：加了并发锁之后，手动摘要撞上后台自动摘要会返回「正在摘要」，
   *   不能只数手动调用的 ok。以 session.stats_json.aux.summary.calls 为准（自动+手动都记）。
   */
  let autoSummaryCalls = 0;
  try {
    const st = JSON.parse(sessNow?.stats_json || '{}');
    autoSummaryCalls = Number(st?.aux?.summary?.calls ?? 0);
  } catch {
    autoSummaryCalls = 0;
  }
  ok(
    '★ ② 摘要链真的在滚（压过多次）',
    autoSummaryCalls >= Math.floor(ROUNDS / SUMMARY_EVERY / 2) || summaryCalls >= Math.floor(ROUNDS / SUMMARY_EVERY / 2),
    `auto=${autoSummaryCalls} manual=${summaryCalls}`,
  );
  ok('★ ② 摘要锚点推进到很后面（不是一直卡在 0）', (sessNow?.summary_until_seq ?? 0) > 0, `untilSeq=${sessNow?.summary_until_seq ?? 'null'}`);
  ok('★ ② 摘要有正文（不是空的）', (sessNow?.summary ?? '').length > 20, `${(sessNow?.summary ?? '').length} 字`);
  // ★ 摘要带确定性事实块（v0.6.1）
  ok(
    '★ ② 摘要里有确定性事实块（覆盖区间 + 累计条数）',
    /\[覆盖 .*累计 \d+ 条消息\]/.test(sessNow?.summary ?? ''),
    (sessNow?.summary ?? '').match(/\[覆盖[^\]]*\]/)?.[0] ?? '（没找到）',
  );

  // ③ DB 增长可控：**线性增长是正常的**（每条消息都带 body_json + usage + why，约 4KB/条），
  //    要抓的是「超线性」——那才说明有东西在无限累积（索引坏掉、摘要链写回整段历史、日志表漏删）。
  //    ★ 所以不设绝对阈值（绝对值取决于 why 的大小，会随功能变化），而是比前后两段斜率。
  const dbSizeSeries = samples.map((s) => s.dbBytes);
  const mid = Math.floor(dbSizeSeries.length / 2);
  const firstHalfRate = mid > 0 ? (dbSizeSeries[mid] - dbSizeSeries[0]) / Math.max(1, mid) : 0;
  const secondHalfRate = dbSizeSeries.length - mid > 1 ? (dbSizeSeries[dbSizeSeries.length - 1] - dbSizeSeries[mid]) / Math.max(1, dbSizeSeries.length - mid - 1) : 0;
  ok(
    '★ ③ DB 增长是线性的（后段斜率不超过前段的 3 倍）',
    secondHalfRate <= Math.max(firstHalfRate * 3, 4096),
    `前半 ${firstHalfRate.toFixed(0)} B/采样 → 后半 ${secondHalfRate.toFixed(0)} B/采样（${(dbSizeSeries[0] / 1024).toFixed(0)}KB → ${(dbSizeSeries[dbSizeSeries.length - 1] / 1024).toFixed(0)}KB）`,
  );
  const perRound = ((dbSizeSeries[dbSizeSeries.length - 1] ?? 0) - (dbSizeSeries[0] ?? 0)) / Math.max(1, ROUNDS);
  console.log(`     每轮约 ${perRound.toFixed(0)} B（含 body_json + usage + why，属正常）`);

  // ④ 内存：峰值不该随轮数失控（留个宽口径：< 800MB）
  ok('★ ④ 进程 RSS 峰值正常（< 800MB）', rssPeak < 800 * 1024 * 1024, `${(rssPeak / 1024 / 1024).toFixed(0)}MB`);

  // ⑤ 没有僵尸状态：所有消息都该是终态
  const all = (await api(`/api/chats/${chatId}/messages?limit=5000&read=0`)).body.messages ?? [];
  const stuck = all.filter((m) => m.status === 'queued' || m.status === 'streaming');
  ok('★ ⑤ 跑完没有僵尸消息（没有卡在 queued/streaming）', stuck.length === 0, `${stuck.length} 条卡住`);

  const totalMsgs = all.length;
  console.log(`\n总计：${ROUNDS} 轮 / ${totalMsgs} 条消息 / 用时 ${(elapsed / 1000).toFixed(1)}s / 摘要 ${summaryCalls} 次`);

  // ---------------- 收尾 ----------------
  child.kill('SIGTERM');
  await sleep(500);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-2000));

  const passed = results.filter((r) => r.pass).length;
  console.log(`\nsoak：${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
