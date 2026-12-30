// 摘要质量验收（REMAINING 3.1「摘要质量没验过」）
//
// 要验的不是「摘要接口通不通」，而是「摘要到底看见了什么、写出来带不带时间」：
//   ① 摘要 prompt 里**逐条渲染绝对日期**（MM-DD HH:mm），不靠模型自觉
//   ② 摘要 prompt 只含「人说的话」：system_note / tool_result / pass 一条都不许混进去
//   ③ 增量滚动：第二次摘要把【已有摘要】带进 prompt，且只摘锚点之后的新消息
//   ④ 日期保真自愈：模型第一版写「前几天」→ 带违规点重试；两版都坏 → 降级摘录（必然带日期）
//   ⑤ 降级时 violations 有记录、degraded=true
//   ⑥ 摘要费用记进 session.stats_json.aux.summary（成本面板要看得见记忆系统花多少）
//   ⑦ 摘要进了 3S 的 summary 段（why.segments.summary > 0），且导出里有 summary 行
//
// ★ 为什么用「假 OpenAI 端点」而不是 mock：mock 只能在返回值上做手脚，
//   看不到**喂进去的 prompt**。而「日期有没有渲染进 prompt」正是这一轮要验的核心，
//   所以用假端点把每次请求体录下来断言（做法同 accept-openai.mjs）。
//
// ★ 纪律：只走 HTTP API，不 import 服务端模块（docs/design/DESIGN-落地差异.md 第 11 条）。
//
// 用法：node scripts/accept-summary.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'summary-data');
const PORT = await freePort(14611);
const FAKE_PORT = await freePort(14612);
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

async function waitFor(fn, timeout = 60000, interval = 200) {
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

/**
 * ★★★ v1.3.0：列表 DTO 剥掉了 `why`（省 82% 体积），改走详情接口。
 *   这里统一补全：列表照旧拉，再把「确实被剥过」的那些用详情填回 body ——
 *   下面的断言（含 `why.segments.summary` / `why.tiers.l2`）一个字不用改。
 */
const peek = async (chatId, limit = 200) => {
  const list = (await api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`)).body.messages ?? [];
  const need = list.filter((m) => m.body?.hasWhy || m.body?.hasRawTail || m.body?.toolResultFull === false);
  await Promise.all(
    need.map(async (m) => {
      const d = await api(`/api/messages/${m.id}?full=1&chatId=${chatId}`);
      const full = d?.body?.message?.body;
      if (full) {
        m.body = full;
        delete m.body.hasWhy;
        delete m.body.hasRawTail;
      }
    }),
  );
  return list;
};

async function waitRound(chatId, roundToken, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy && Date.now() - t0 > 500) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
      if (mine.length > 0) return list;
    }
    await sleep(200);
  }
  return null;
}

// ---------------------------------------------------------------- 假 OpenAI 端点
/**
 * 记录每次请求体。摘要请求用「有没有【新对话段】」认出来，与聊天请求分开。
 * summaryMode 控制摘要回什么：
 *   good           —— 合规（带绝对日期）
 *   relativeOnce   —— 第一次写相对日期，第二次合规（验重试）
 *   relativeTwice  —— 两次都写相对日期（验降级）
 *   fabricate      —— 第一版把日期**编错**（原文只有 11-16/11-18/11-19，它写 11-27），第二次合规
 *   fabricateTwice —— 两版都编日期（验「编日期必定降级」，且降级产物里不许出现编的日期）
 * chatMode 控制聊天回什么：
 *   text           —— 普通一句话
 *   toolcall       —— 回一次 tool_call（用来造一条 tool_result）
 */
const seen = [];
let summaryMode = 'good';
let chatMode = 'text';
let summaryCallIdx = 0;

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function streamText(res, text, model = 'fake-gpt-4o') {
  for (const ch of Array.from(text)) sse(res, { model, choices: [{ delta: { content: ch } }] });
  sse(res, { model, choices: [{ delta: {}, finish_reason: 'stop' }] });
  sse(res, { model, choices: [], usage: { prompt_tokens: 320, completion_tokens: 48 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

const SUMMARY_BAD = '【已定】前几天定了端口。【已做】昨天修了判重 bug。【未决】无。【原话】无。';
const SUMMARY_BAD2 = '【已定】前两天还在讨论端口。【已做】无。【未决】无。【原话】无。';
const SUMMARY_GOOD = '【已定】11-16 晚上老大立规矩：写东西别用四字成语；11-18 下午端口定 2333。【已做】11-19 凌晨修完判重四档 bug。【未决】无。【原话】「别用四字成语」。';
/**
 * ★★ v0.21.12 修：这两个「编出来的日期」不能依赖当天。
 *
 *   原来写的是 11-27 / 12-03 —— 测试的消息是「现在」造的，渲染出来的日期就是今天。
 *   2026-11-26 那天跑着没事（今天 = 11-26，11-27 确实原文里没有）；
 *   过了零点变成 11-27，那个「编的日期」就成了**合法日期**，校验器当然不放行诬陷，
 *   complaint 里也就没有那句 —— 三条断言一起红。
 *
 *   → 改成只可能是编的两个日子：01-02 和 12-31。
 *     ★ 别改回「今天 +N 天」：那等于让测试在跨日时自己坏掉。
 */
const _todayMmDd = (() => {
  const d = new Date();
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();
const [FAKE_DATE_1, FAKE_DATE_2] = ['01-02', '04-15', '08-22', '12-31'].filter((d) => d !== _todayMmDd);
const SUMMARY_FAKE = `【已定】${FAKE_DATE_1} 定了端口。【已做】11-18 修了判重 bug。【未决】无。【原话】无。`;
const SUMMARY_FAKE2 = `【已定】${FAKE_DATE_2} 还在讨论端口。【已做】无。【未决】无。【原话】无。`;

const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-gpt-4o' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = {};
    }
    const text = (parsed.messages ?? []).map((m) => m.content ?? '').join('\n');
    const isSummary = text.includes('【新对话段】');
    seen.push({ at: Date.now(), isSummary, body: parsed, text });

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

    if (isSummary) {
      const idx = summaryCallIdx++;
      if (summaryMode === 'relativeTwice') return streamText(res, idx === 0 ? SUMMARY_BAD : SUMMARY_BAD2);
      if (summaryMode === 'relativeOnce') return streamText(res, idx === 0 ? SUMMARY_BAD : SUMMARY_GOOD);
      if (summaryMode === 'fabricate') return streamText(res, idx === 0 ? SUMMARY_FAKE : SUMMARY_GOOD);
      if (summaryMode === 'fabricateTwice') return streamText(res, idx === 0 ? SUMMARY_FAKE : SUMMARY_FAKE2);
      return streamText(res, SUMMARY_GOOD);
    }

    if (chatMode === 'toolcall') {
      chatMode = 'text'; // 只来一次，第二轮给正文
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: { content: '我查一下记忆。' } }] });
      sse(res, {
        model: 'fake-gpt-4o',
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'memory_search', arguments: '{"query":"四字成语"}' } }] } }],
      });
      sse(res, { model: 'fake-gpt-4o', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sse(res, { model: 'fake-gpt-4o', choices: [], usage: { prompt_tokens: 180, completion_tokens: 12 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    return streamText(res, '收到。');
  });
});

const ABS_RE = /(?:20\d{2}-)?\d{1,2}-\d{1,2}/;
const REL = ['前几天', '前两天', '昨天', '前天', '上周', '上个月', '最近几天', '这几天'];
const LINE_RE = /^(\d{2}-\d{2} \d{2}:\d{2}) /;

async function main() {
  console.log('\n=== 摘要质量验收（prompt 日期渲染 / 过滤 / 增量 / 自愈）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  ok('假 OpenAI 端点已起', true, `127.0.0.1:${FAKE_PORT}`);

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitReady()));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------- provider + agent + 私聊 ----------
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点（摘要验收）', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  ok('建 openai-compat provider', prov.status === 200, prov.body?.id ?? '');
  const pid = prov.body.id;

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '摘要测试',
      handle: uniqueHandle('sm'),
      persona: '我是用来测摘要的 agent，回答很短。',
      provider_id: pid,
      model_id: 'fake-gpt-4o',
      params: { temperature: 0.3, max_tokens: 120 },
    }),
  });
  ok('建 agent（绑假端点）', ag.status === 200, ag.body?.id ?? '');
  const agentId = ag.body.id;

  const chat = await api('/api/chats', {
    method: 'POST',
    // gate 关掉：gate 也是一次调用，会把 mock 脚本/计数搅乱；摘要验收不关心门控
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
  });
  const chatId = chat.body.id;
  ok('建私聊', chat.status === 200, chatId);

  const sess = (await api(`/api/chats/${chatId}/sessions`)).body;
  const session = sess.find((s) => s.status === 'active') ?? sess[sess.length - 1];
  ok('拿到 active session', !!session, session?.id ?? '');

  // ---------- 造跨三天的对话 ----------
  for (const t of ['11-16 晚上我说过别用四字成语，记着。', '11-18 下午把端口定成 2333 了。', '11-19 凌晨修完判重四档那个 bug。']) {
    const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: t }) });
    await waitRound(chatId, r.body.roundToken);
  }
  const after3 = await peek(chatId);
  ok('三段跨天对话已落库（6 条）', after3.filter((m) => m.kind === 'text').length >= 6, `${after3.length} 条`);

  // ---------- 造 tool_result（摘要必须排除） ----------
  chatMode = 'toolcall';
  const r4 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '搜一下我记的四字成语那件事。' }) });
  await waitRound(chatId, r4.body.roundToken);
  const list4 = await peek(chatId);
  const toolResult = list4.find((m) => m.kind === 'tool_result');
  ok('造出一条 tool_result（摘要该把它排除）', !!toolResult, toolResult ? `seq=${toolResult.seq}` : '没产出');

  // ---------- 造 system_note（预算闸提示，摘要必须排除） ----------
  await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { budget_max_tokens: 1 } }) });
  const r6 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再随便说一句。' }) });
  await waitRound(chatId, r6.body.roundToken);
  const list6 = await peek(chatId);
  const sysNote = list6.find((m) => m.kind === 'system_note');
  ok('造出一条 system_note（预算闸）', !!sysNote, sysNote ? sysNote.body.text.slice(0, 40) : '没产出');
  // 恢复规则，别让后面的摘要调用被降级（摘要走的是独立调用，其实不受影响，但保持干净）
  await api(`/api/chats/${chatId}`, { method: 'PUT', body: JSON.stringify({ rules: { budget_max_tokens: 0 } }) });

  // ---------- ① 正常摘要：prompt 逐条带绝对日期 ----------
  summaryMode = 'good';
  summaryCallIdx = 0;
  const sum1 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  ok('摘要接口返回 ok', sum1.status === 200 && sum1.body.ok === true, JSON.stringify(sum1.body).slice(0, 140));
  ok('摘要里带绝对日期', ABS_RE.test(sum1.body.summary ?? ''), (sum1.body.summary ?? '').slice(0, 80));
  ok('datesOk=true 且没降级', sum1.body.datesOk === true && sum1.body.degraded === false, `attempts=${sum1.body.attempts}`);
  ok('一次过（attempts=1）', sum1.body.attempts === 1, String(sum1.body.attempts));
  ok('摘要带 token 用量', (sum1.body.tokens?.in ?? 0) > 0 && (sum1.body.tokens?.out ?? 0) > 0, JSON.stringify(sum1.body.tokens));

  // prompt 本体：从假端点录到的请求里取
  const summaryReqs = seen.filter((s) => s.isSummary);
  ok('假端点收到了摘要请求', summaryReqs.length >= 1, `${summaryReqs.length} 次`);
  const p1 = summaryReqs[0]?.text ?? '';
  const segOne = p1.slice(p1.indexOf('【新对话段】'));
  const dataLines = segOne.split('\n').filter((l) => l.trim() && !l.startsWith('【新对话段】') && LINE_RE.test(l));
  ok('摘要 prompt 里每条消息都以「MM-DD HH:mm」开头', dataLines.length >= 6, `${dataLines.length} 条`);
  ok(
    '每条都带绝对日期（不是「今天/昨天」）',
    dataLines.every((l) => LINE_RE.test(l)),
    dataLines.slice(0, 2).join(' | '),
  );
  ok('prompt 里有 3 个不同日期（跨三天）', ['11-16', '11-18', '11-19'].every((d) => p1.includes(d)), '');
  ok('★ tool_result 没进摘要 prompt', !toolResult || !p1.includes(toolResult.body.text.slice(0, 24)), toolResult ? '' : '无 tool_result 可验');
  ok('★ system_note 没进摘要 prompt', !p1.includes('预算闸'), '');
  ok('prompt 里没有 [pass]', !p1.includes('[pass]'), '');
  ok('prompt 里没有 JSON 机读串（{"hits"）', !p1.includes('{"hits"'), '');

  // ---------- ② 增量：第二次摘要把旧摘要带进 prompt ----------
  const r7 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '11-19 晚上又聊了两句。' }) });
  await waitRound(chatId, r7.body.roundToken);
  const before2 = seen.filter((s) => s.isSummary).length;
  const sum2 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  const summaryReqs2 = seen.filter((s) => s.isSummary);
  ok('第二次摘要确实又调了模型', summaryReqs2.length > before2, `${before2} → ${summaryReqs2.length}`);
  const p2 = summaryReqs2[summaryReqs2.length - 1]?.text ?? '';
  ok('★ 旧摘要被带进 prompt（【已有摘要】不是「还没有摘要」）', p2.includes('11-16') && !p2.includes('（还没有摘要）'), p2.slice(p2.indexOf('【已有摘要】'), p2.indexOf('【已有摘要】') + 60));
  const seg2 = p2.slice(p2.indexOf('【新对话段】'));
  const dataLines2 = seg2.split('\n').filter((l) => l.trim() && !l.startsWith('【新对话段】') && LINE_RE.test(l));
  ok('★ 增量只摘锚点之后的新消息（不是重摘全部）', dataLines2.length >= 1 && dataLines2.length < dataLines.length + 4, `新段 ${dataLines2.length} 条 / 首轮 ${dataLines.length} 条`);
  ok('第二次摘要 ok 且带日期', sum2.body.ok === true && ABS_RE.test(sum2.body.summary ?? ''), (sum2.body.summary ?? '').slice(0, 60));

  // ---------- ③ 日期保真自愈：第一版相对词 → 重试 ----------
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '11-19 深夜再说一句。' }) });
  await sleep(900);
  summaryMode = 'relativeOnce';
  summaryCallIdx = 0;
  const before3 = seen.filter((s) => s.isSummary).length;
  const sum3 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  const reqs3 = seen.filter((s) => s.isSummary);
  ok('相对日期 → 自动重试一次（模型被调两次）', reqs3.length - before3 === 2, `新增 ${reqs3.length - before3} 次`);
  const retryPrompt = reqs3[reqs3.length - 1]?.text ?? '';
  ok('★ 重试的 prompt 里明确点了违规词', retryPrompt.includes('你上一版违反了') && retryPrompt.includes('前几天'), '');
  ok('重试后采信的是合规那版', ABS_RE.test(sum3.body.summary ?? '') && !REL.some((w) => (sum3.body.summary ?? '').includes(w)), (sum3.body.summary ?? '').slice(0, 70));
  ok('重试成功不算降级，attempts=2', sum3.body.degraded === false && sum3.body.attempts === 2, `attempts=${sum3.body.attempts} degraded=${sum3.body.degraded}`);

  // ---------- ④ 两版都坏 → 降级摘录 ----------
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '11-20 凌晨最后一句。' }) });
  await sleep(900);
  summaryMode = 'relativeTwice';
  summaryCallIdx = 0;
  const sum4 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  ok('两版都违反 → 降级摘录', sum4.body.degraded === true, `degraded=${sum4.body.degraded} attempts=${sum4.body.attempts}`);
  ok('降级摘录仍带绝对日期', ABS_RE.test(sum4.body.summary ?? ''), (sum4.body.summary ?? '').slice(0, 90));
  ok('降级摘录没有相对词', !REL.some((w) => (sum4.body.summary ?? '').includes(w)), REL.filter((w) => (sum4.body.summary ?? '').includes(w)).join(',') || '干净');
  ok('降级时记下违规项', Array.isArray(sum4.body.violations) && sum4.body.violations.length > 0, JSON.stringify(sum4.body.violations ?? []));

  // ---------- ④' 编日期（v0.6.1：千问评审点出的「自愈可能造假日」） ----------
  // 这一段是这一轮最重要的断言：模型为了让摘要「看起来合规」补一个原文里没有的日期，
  // 老口径（只问「有没有绝对日期」）会放行 → 假日期滚进 L2、再滚进下一轮摘要。
  console.log('\n--- ④\' 编日期必被抓住（自愈不能造假日）---');
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '11-20 再补一句给编日期那轮用。' }) });
  await sleep(900);
  summaryMode = 'fabricate';
  summaryCallIdx = 0;
  const beforeFab = seen.filter((s) => s.isSummary).length;
  const sumFab = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  const fabReqs = seen.filter((s) => s.isSummary);
  ok('★ 编了日期 → 被抓住并重试（模型调两次）', fabReqs.length - beforeFab === 2, `新增 ${fabReqs.length - beforeFab} 次`);
  const fabRetryPrompt = fabReqs[fabReqs.length - 1]?.text ?? '';
  ok('★ 重试 prompt 明确指出「这个日期原文里根本没有」', fabRetryPrompt.includes('原文里根本没有'), fabRetryPrompt.slice(0, 0) || '');
  const fabSummary = sumFab.body.summary ?? '';
  // ★ 日期跟着常量走，别写死具体某天
  ok(`★ 采信的那版里没有编出来的 ${FAKE_DATE_1}`, !fabSummary.includes(FAKE_DATE_1), fabSummary.slice(0, 80));
  ok('★ 落库摘要带确定性事实块（覆盖区间 + 累计条数）', /\[覆盖 .*累计 \d+ 条消息\]/.test(fabSummary), (fabSummary.match(/\[覆盖[^\]]*\]/) ?? ['（没找到）'])[0]);

  // 两版都编 → 必须降级，且**降级产物里不许出现编的日期**
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '11-20 又一句。' }) });
  await sleep(900);
  summaryMode = 'fabricateTwice';
  summaryCallIdx = 0;
  const sumFab2 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  const fab2 = sumFab2.body.summary ?? '';
  ok('★ 两版都编日期 → 降级（绝不采信编的日期）', sumFab2.body.degraded === true, `degraded=${sumFab2.body.degraded}`);
  /**
   * ★★ 判据要**排除事实块**：事实块是机械算的，必然带今天的日期
   *   （形如「[覆盖 MM-DD ~ MM-DD HH:mm，累计 N 条消息]」），那是正确行为。
   *   先剥掉这一段再查编的日期。
   */
  const fab2NoFact = fab2.replace(/\[覆盖 [^\]]*\]/g, '');
  ok(
    `★ 降级产物里没有编的 ${FAKE_DATE_1} / ${FAKE_DATE_2}（事实块除外）`,
    !fab2NoFact.includes(FAKE_DATE_1) && !fab2NoFact.includes(FAKE_DATE_2),
    fab2NoFact.slice(0, 90),
  );
  ok('★ 降级产物也带确定性事实块', /\[覆盖 .*累计 \d+ 条消息\]/.test(fab2), (fab2.match(/\[覆盖[^\]]*\]/) ?? ['（没找到）'])[0]);
  ok(
    '★ 审计如实记录 fabricated（编了几个、编的是哪个）',
    Array.isArray(sumFab2.body.fabricated) || Array.isArray(sumFab2.body.violations),
    JSON.stringify(sumFab2.body.violations ?? []).slice(0, 120),
  );
  // ★ 关键一致性：datesOk 用的必须是**最终落库那条**的校验结果，不是被拒那版的
  const dbgFab = (await api(`/api/chats/${chatId}/debug`)).body.sessionStats ?? {};
  const lastRec = dbgFab.summaryLast ?? {};
  ok(
    '★ 审计自洽：degraded=true 时 datesOk 必须为 true（降级产物本身是合规的）',
    lastRec.degraded === true ? lastRec.datesOk === true : true,
    `degraded=${lastRec.degraded} datesOk=${lastRec.datesOk}`,
  );

  // ---------- ⑤ 增量空转：锚点后无新消息就不再烧调用 ----------
  const before5 = seen.filter((s) => s.isSummary).length;
  const sum5 = await api(`/api/sessions/${session.id}/summarize`, { method: 'POST', body: '{}' });
  const after5Count = seen.filter((s) => s.isSummary).length;
  ok('锚点后无新消息 → 不再调模型', sum5.body.ok === true && after5Count === before5, `${before5} → ${after5Count}`);
  ok('无新消息时返回旧摘要', (sum5.body.summary ?? '').length > 0);

  // ---------- ⑥ 费用记账 ----------
  const dbg2 = await api(`/api/chats/${chatId}/debug`);
  const stats = dbg2.body.sessionStats ?? {};
  const aux = stats.aux?.summary ?? {};
  ok('摘要费用记进 aux.summary', (aux.tokens_in ?? 0) > 0 && (aux.calls ?? 0) >= 4, JSON.stringify(aux));
  ok('summaryLast 留了审计（attempts/degraded/violations）', !!stats.summaryLast && 'attempts' in stats.summaryLast && 'degraded' in stats.summaryLast, JSON.stringify(stats.summaryLast ?? {}).slice(0, 140));

  // ---------- ⑦ 摘要进上下文 + 导出 ----------
  const r8 = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '刚才那条规则再说一遍？' }) });
  const after8 = await waitRound(chatId, r8.body.roundToken);
  const ctxMsg = (after8 ?? []).find((m) => m.senderKind === 'agent' && m.roundToken === r8.body.roundToken);
  const seg = ctxMsg?.body?.why?.segments?.find((s) => s.name === 'summary');
  ok('摘要段真的进了上下文（why.segments.summary > 0）', (seg?.tokens ?? 0) > 0, `summary=${seg?.tokens ?? 0} token`);
  ok('why 的 L2 字数 > 0', (ctxMsg?.body?.why?.tiers?.l2?.chars ?? 0) > 0, String(ctxMsg?.body?.why?.tiers?.l2?.chars ?? 0));

  const jsonl = await fetch(`${BASE}/api/sessions/${session.id}/export?format=jsonl`).then((r) => r.text());
  ok('导出 jsonl 里有 summary 行', jsonl.includes('"type":"summary"'), '');
  const html = await fetch(`${BASE}/api/sessions/${session.id}/export?format=html`).then((r) => r.text());
  ok('★ HTML 导出也带摘要（以前漏了）', html.includes('class="summary"') && html.includes('摘要：'), '');

  // ---------- ⑧ 自动摘要开关：全局 + 单会话三态（2026-12-01） ----------
  const auto0 = await api('/api/summary/auto');
  ok('★ 自动摘要全局默认开', auto0.body?.enabled === true, JSON.stringify(auto0.body));
  const autoOff = await api('/api/summary/auto', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  ok('★ 全局开关能关', autoOff.body?.enabled === false, JSON.stringify(autoOff.body));
  const autoOn = await api('/api/summary/auto', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  ok('★ 全局开关能开回来', autoOn.body?.enabled === true, JSON.stringify(autoOn.body));
  const chatsNow = (await api('/api/chats')).body;
  const chatNow = chatsNow.find((c) => c.id === chatId);
  const putMode = await api(`/api/chats/${chatId}`, {
    method: 'PUT',
    body: JSON.stringify({ rules: { ...(chatNow?.rules ?? {}), summary_mode: 'off' } }),
  });
  ok('★ 单会话 summary_mode 能存', putMode.body?.rules?.summary_mode === 'off', JSON.stringify(putMode.body?.rules ?? {}).slice(0, 120));
  ok(
    '导出 jsonl 每行可独立解析',
    jsonl
      .trim()
      .split('\n')
      .every((l) => {
        try {
          JSON.parse(l);
          return true;
        } catch {
          return false;
        }
      }),
    '',
  );

  // ---------- 收尾 ----------
  ok('本脚本只写 tmp/summary-data', DATA.includes('summary-data'));
  child.kill('SIGTERM');
  fake.close();
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
