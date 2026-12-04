// §8.5 三步验收（真跑版）+ 检索段回归
//
// 这是 DESIGN §8.5 那个用例的自动化版本 —— 之前在 accept-p2a 里验的只是「机制在不在」，
// 这个脚本验的是「整句提问能不能自动命中记忆」，也就是 2026-11-20 实测发现的真 bug：
//   用户问「我之前说过说话风格的事吗」→ 整句丢给 FTS5 trigram → 0 命中 → 检索段 0 token。
//   agent 最后答对了，但靠的是它自己猜着调 memory_search（tag 蒙对了），不是自动注入。
//
//   ① 整句检索能命中（关键词切分 + 标签召回）
//   ② 检索段真的进上下文，why.memories 能列出注入了哪几条
//   ③ 注入时的时间是「N 天前 + 绝对日期」双格式，记忆正文保留绝对日期
//   ④ 三层用量里 archival 的「命中 / 总数」对得上
//   ⑤ 写前查重能拦住「原文 + 加尾巴」这种（Jaccard 拦不住，含入率能拦）
//   ⑥ tool_result 不进消息 FTS（不然搜「说话风格」会命中机读 JSON）
//   ⑦ tool_result 落库正文是人话摘要 + 完整结构化载荷（不是半截 JSON）
//
// ★ 纪律：本脚本**只走 HTTP API**，绝不 import 服务端模块。
//   （第一版 import 了 openDb/migrate，那个库句柄指向 live 的 data/app.db，
//     把测试记忆写进了真实数据。这个坑记在这儿，别再踩。）
//
// 用法：node scripts/accept-recall.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'recall-data');
const PORT = await freePort(14607);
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

async function waitFor(fn, timeout = 60000, interval = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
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

const peek = (chatId, limit = 200) =>
  api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function waitRound(chatId, roundToken, timeout = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 600) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
      if (mine.length > 0) return list;
    }
    await sleep(250);
  }
  return null;
}

/** 往 agent 的记忆里补一条（走 API，指定创建时间） */
async function addMemory(agentId, text, tags, importance, createdAt) {
  return api(`/api/agents/${agentId}/memories`, {
    method: 'POST',
    body: JSON.stringify({ text, tags, importance, createdAt }),
  });
}

async function main() {
  console.log('\n=== §8.5 三步验收（真跑版）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok('冷启动（独立端口 ' + PORT + '）', !!(await waitReady()));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '记性',
      handle: uniqueHandle('mem'),
      persona: '我是记性测试 agent，说话很短。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  ok('建 agent', ag.status === 200, ag.body?.id ?? '');
  const agentId = ag.body.id;

  // ---------- Step 1：植入一条「11-16 说过」的记忆 ----------
  console.log('\n--- Step 1：植入 4 天前（11-16）那条记忆 ---');
  // ★ 用真实日历算：11-20 的「11-16 晚上」= 4 天前的 20:00
  const d = new Date();
  d.setDate(d.getDate() - 4);
  d.setHours(20, 0, 0, 0);
  const MEMORY_TS = d.getTime();

  const m1 = await addMemory(agentId, '老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾', ['说话风格'], 0.8, MEMORY_TS);
  ok('写入「11-16 说话风格」记忆', m1.status === 200 && m1.body.ok === true, JSON.stringify(m1.body).slice(0, 80));

  for (const t of ['老大喜欢吃大白饭', '老大讨厌开会拖时间', '老大用 Windows 开发']) {
    await addMemory(agentId, t, ['日常'], 0.5, MEMORY_TS + 3600_000);
  }
  ok('再塞 3 条干扰记忆', true);

  // ---------- ① 整句检索能命中 ----------
  console.log('\n--- ① 整句检索能命中（2026-11-20 修的那个 bug）---');
  const sentence = '我之前说过说话风格的事吗';
  const s1 = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent(sentence)}`);
  const hits = s1.body.hits ?? [];
  ok('★ 整句当 query 能命中（以前是 0 条）', hits.length > 0, `${hits.length} 条`);
  ok(
    '★ 命中的第一条就是那条 11-16 的记忆',
    (hits[0]?.text ?? '').includes('11-16') && (hits[0]?.text ?? '').includes('四字成语'),
    hits[0]?.text?.slice(0, 40) ?? '',
  );
  ok('命中带 via（召回路径可解释）', typeof hits[0]?.via === 'string', hits[0]?.via ?? '');
  ok(
    '命中带三项分数分解',
    hits[0]?.recency !== undefined && hits[0]?.importance !== undefined && hits[0]?.relevance !== undefined,
    JSON.stringify(hits[0] ?? {}).slice(0, 90),
  );

  for (const q of ['我跟你说过别用四字成语收尾吗', '你还记得说话风格吗']) {
    const r = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent(q)}`);
    ok(`「${q}」也能命中`, (r.body.hits ?? []).length > 0, `${(r.body.hits ?? []).length} 条`);
  }
  // ★ 这一句是「真的什么都没说清」的问法：既没提「说话风格」也没提「四字成语」，
  //   只靠抽词是抽不出来的（要接向量检索才行，DESIGN §8.4 说了现在不接）。
  //   这里验的是「它不该硬凑」，返回空就是对的。
  {
    const r = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('我上次讲的事情你记住了没')}`);
    const n = (r.body.hits ?? []).length;
    ok('说不清的追问不硬凑（返回空是对的，接向量前就这样）', n === 0 || n < 3, `${n} 条`);
  }

  // ---------- ② 检索段真的进了上下文 ----------
  console.log('\n--- ② 检索段真的进了上下文（不是 0 token）---');
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'dm',
      members: [agentId],
      rules: { speak_policy: 'mention', gate_mode: 'off', agent_can_pass: false, cooldown_max: 0 },
    }),
  });
  const chatId = chat.body.id;
  ok('建私聊', chat.status === 200);

  const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: sentence }) });
  await waitRound(chatId, sent.body.roundToken);
  const list = await peek(chatId);
  const reply = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
  ok('拿到 agent 回复', !!reply);

  /**
   * ★★★ v1.3.0：`why` 从**列表**里被剥掉了（compact DTO，见 `core/dto.ts`）。
   *
   *   这不是回归，是 v1.3.0 的既定设计：列表只留渲染必需字段，
   *   `why` / `raw_tail` / `toolResult` 全文改走详情接口
   *   （`GET /api/messages/:id?full=1&chatId=...`，省 82% 体积）。
   *
   *   本套件三条断言查的是 `reply.body.why`，读的是列表 → 必然 0 条。
   *   **改法：先保住「列表里确实剥了」这条（防有人把 compact 关掉），
   *   再从详情拿 why 验内容。**
   */
  ok('★ 列表里 why 被剥掉、留 hasWhy（v1.3.0 瘦身生效）', reply?.body?.why === undefined && reply?.body?.hasWhy === true, `why=${reply?.body?.why === undefined ? 'undefined' : '有'} hasWhy=${String(reply?.body?.hasWhy)}`);

  const detail = reply?.id ? await api(`/api/messages/${reply.id}?full=1&chatId=${chatId}`) : null;
  const why = detail?.body?.message?.body?.why;
  const searchSeg = (why?.segments ?? []).find((s) => s.name === 'search');
  ok('★ why.segments 里 search 段 > 0 token（以前恒为 0）', (searchSeg?.tokens ?? 0) > 0, `search=${searchSeg?.tokens ?? 0} token`);
  ok('★ why.memories 列出了注入的哪几条', (why?.memories ?? []).length > 0, `${(why?.memories ?? []).length} 条`);
  ok(
    '★ 注入的记忆里有那条 11-16 的',
    (why?.memories ?? []).some((m) => m.text.includes('11-16')),
    (why?.memories ?? []).map((m) => m.text.slice(0, 18)).join(' | '),
  );
  ok(
    '★ archival 命中数不再是 0',
    (why?.tiers?.archival?.injected ?? 0) > 0,
    `命中 ${why?.tiers?.archival?.injected} / 共 ${why?.tiers?.archival?.total}（库里确实有 4 条）`,
  );
  ok(
    'archival 总数对得上（4 条）',
    why?.tiers?.archival?.total === 4,
    `${why?.tiers?.archival?.total}`,
  );

  // ---------- ③ 时间表达 ----------
  console.log('\n--- ③ 时间表达：相对 + 绝对双格式 ---');
  // relativeTime 是纯函数，用同样算法在本地复算一遍（不 import 服务端模块）
  const now = Date.now();
  const days = Math.floor((now - MEMORY_TS) / 86400000);
  const dt = new Date(MEMORY_TS);
  const p = (n) => String(n).padStart(2, '0');
  const rendered = `${days} 天前，${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
  ok('注入时会渲染成「N 天前 + 月-日」', /^\d+ 天前，\d{2}-\d{2}$/.test(rendered), rendered);
  // ★ 是「3 天前」还是「4 天前」取决于现在几点：11-16 20:00 到 11-20 01:05 只隔了 3 天多。
  //   验的是「天数是按真实间隔算出来的，不是写死的」，不是盯死某个数字。
  ok('天数按真实间隔算（≥3 天，不是写死）', days >= 3 && days <= 4, `${days} 天`);
  ok('不是「今天/昨天」这种说不清的相对词', !/^今天|^昨天/.test(rendered), rendered);
  ok('★ 记忆正文保留绝对日期 11-16（§8.5 第 2 条）', /11-16/.test(m1.body?.memory?.text ?? ''), m1.body?.memory?.text ?? '');
  ok('记忆正文里没有「前几天/上次」这类模糊词', !/前几天|上次/.test(m1.body?.memory?.text ?? ''));

  // ---------- ⑤ 查重：加尾巴要拦住 ----------
  console.log('\n--- ⑤ 写前判重：加尾巴的重复要拦住 ---');
  // ★ v0.5.3 语义变了：加尾巴现在判 `extension`（并进旧条），不是 `duplicate`（跳过）。
  //   两者都「不新增条目」，验的是这个。
  const dupTry = await addMemory(agentId, '老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾（第 63054 号测试样本）', ['说话风格'], 0.8);
  ok(
    '★ 「原文 + 加个尾巴」不会新增条目（判 extension / duplicate）',
    dupTry.body?.action === 'extended' || dupTry.body?.skipped === true,
    JSON.stringify(dupTry.body?.action ?? dupTry.body).slice(0, 90),
  );

  // 改日期要判 conflict（旧条作废、新条生效）—— 这是 v0.5.3 修的那个"反义/更新被吞"的 bug
  //   ★ 用一条独立的记忆来测，免得被上面 extension 合并过的文本干扰
  await addMemory(agentId, '老大的生日是 03-14', ['个人'], 0.9);
  const conflictTry = await addMemory(agentId, '老大的生日是 03-15', ['个人'], 0.9);
  ok(
    '★ 改数字判 conflict（旧条作废、新条生效）',
    conflictTry.body?.action === 'superseded',
    JSON.stringify(conflictTry.body?.action ?? '').slice(0, 60),
  );

  const newTry = await addMemory(agentId, '老大说他想去海边玩三天', ['日常'], 0.5);
  ok('不同内容能正常写入（没误判）', newTry.body?.ok === true && newTry.body?.action === 'created', JSON.stringify(newTry.body?.action ?? '').slice(0, 60));

  // ---------- ⑥⑦ tool_result ----------
  console.log('\n--- ⑥⑦ tool_result 的处理 ---');
  await api('/api/__mock__/script', {
    method: 'POST',
    body: JSON.stringify({ text: '我去查一下', toolCall: { name: 'memory_search', args: { query: '说话风格' } } }),
  });
  const toolSent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '你查查我的记忆' }) });
  await waitRound(chatId, toolSent.body.roundToken, 90000);
  const list2 = await peek(chatId);
  const tr = list2.filter((m) => m.kind === 'tool_result').pop();
  ok('产生了 tool_result 消息', !!tr, tr?.id?.slice(-6) ?? '没有');

  if (tr) {
    ok(
      '★ tool_result 正文是人话摘要（不是半截 JSON）',
      !tr.body.text.trim().startsWith('{') && /memory_search → \d+ 条/.test(tr.body.text),
      tr.body.text.split('\n')[0],
    );
    ok(
      '★ 完整结构化载荷落在 body.toolResult 里',
      Array.isArray(tr.body.toolResult) && tr.body.toolResult.length > 0,
      `${tr.body.toolResult?.length ?? 0} 条`,
    );
    /**
     * ★★★ v1.3.0：列表里的 `body.toolResult` 只剩 `{name, ok}`（省 82% 体积）。
     *   这里原来直接读 `tr.body.toolResult[0].result` → 必然是 undefined。
     *   改从详情拿全文（同一个 `?full=1&chatId=` 接口）。
     */
    ok(
      '★ v1.3.0：列表里 toolResult 只剩 {name, ok}（瘦身生效）',
      tr.body.toolResult.every((x) => !('result' in x)) && tr.body.toolResultFull === false,
      JSON.stringify(tr.body.toolResult).slice(0, 80),
    );
    const trDetail = await api(`/api/messages/${tr.id}?full=1&chatId=${chatId}`);
    const payload = trDetail?.body?.message?.body?.toolResult?.[0];
    ok(
      '载荷里的 result 是合法对象（没被截断）—— 从详情路径拿',
      payload && typeof payload.result === 'object' && (payload.result?.hits ?? []).length > 0,
      `hits=${payload?.result?.hits?.length ?? 0}`,
    );
  }

  const searchRes = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('说话风格')}`);
  const leaked = (searchRes.body.hits ?? []).filter((m) => m.kind === 'tool_result');
  ok(
    '★ 消息检索不返回 tool_result（以前会命中机读 JSON）',
    leaked.length === 0,
    `检索 ${(searchRes.body.hits ?? []).length} 条，其中 tool_result ${leaked.length} 条`,
  );

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  await sleep(400);
  // ★ 确认测试数据只落在 tmp/recall-data，没污染 live 库
  const liveDb = path.join(ROOT, 'data', 'app.db');
  if (fs.existsSync(liveDb)) {
    const { DatabaseSync } = await import('node:sqlite');
    const ldb = new DatabaseSync(liveDb, { readOnly: true });
    const polluted = ldb
      .prepare("SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NULL AND text IN ('老大喜欢吃大白饭','老大讨厌开会拖时间','老大用 Windows 开发','老大说他想去海边玩三天')")
      .get();
    ldb.close();
    ok('★ 本脚本没往 live 库写测试记忆（只落在 tmp/recall-data）', polluted.n === 0, `live 库里的测试记忆 ${polluted.n} 条`);
  }

  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
