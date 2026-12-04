// v0.13.4 验收 · 占位消息三态化（千问第八轮第 1 条）
//
// 这一套只验**改动本身**，不重复 accept-sticker-cache 里那两条老的 noop 断言。
//
//   ① 三态真的分开了：pass / noop_with_trace / empty_completion
//   ② **故障必须看得见**：empty_completion 有 trace、能被重试，且不会静默消失
//   ③ L1 里**留痕**（下一轮模型得知道「这轮它什么也没说」）
//   ④ 重试的三条边界：只对故障开放 / 上限 3 次 / 不算 chain
//   ⑤ 存量迁移：`body.noop:true` 的老行会被转成枚举（起真服务验，不是打桩）
//
// ★ 为什么用**假 OpenAI 端点**而不是 mock provider：
//   要断言「喂进去的东西」（L1 里到底有没有那行标记），mock 只记最后一条 user 正文，
//   看不见整个 messages 数组。这一套按 accept-openai 的套路录请求体。
//
// 用法：node scripts/accept-turn-outcome.mjs [--keep]
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = await freePort(14740);
const FAKE_PORT = await freePort(14741);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const DATA = path.join(ROOT, 'tmp', 'turn-outcome-data');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 假 OpenAI 端点
/** 按顺序消费的剧本 */
const acts = [];
/** 每次请求的 body（用来断言「它到底看到了什么」） */
const prompts = [];
let delayMs = 0;

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function replyText(res, text) {
  const pieces = String(text).match(/[\s\S]{1,6}/g) ?? [''];
  for (const p of pieces) sse(res, { model: 'fake-gpt', choices: [{ delta: { content: p } }] });
  sse(res, { model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'stop' }] });
  sse(res, { model: 'fake-gpt', choices: [], usage: { prompt_tokens: 120, completion_tokens: 8 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

function replyEmpty(res) {
  // ★ 空 completion：有 finish_reason、没有 delta.content
  sse(res, { model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'stop' }] });
  sse(res, { model: 'fake-gpt', choices: [], usage: { prompt_tokens: 90, completion_tokens: 0 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

function replyTools(res, calls) {
  calls.forEach((c, i) => {
    sse(res, {
      model: 'fake-gpt',
      choices: [{ delta: { tool_calls: [{ index: i, id: `call_${i}_${Date.now()}`, function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }],
    });
  });
  sse(res, { model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  sse(res, { model: 'fake-gpt', choices: [], usage: { prompt_tokens: 100, completion_tokens: 12 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-gpt' }] }));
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
    prompts.push(parsed);
    const act = acts.shift() ?? { type: 'text', text: '（默认回声）' };
    setTimeout(() => {
      if (act.type === 'empty') return replyEmpty(res);
      if (act.type === 'tools') return replyTools(res, act.calls);
      if (act.type === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: act.message ?? 'boom' } }));
        return;
      }
      return replyText(res, act.text ?? '好');
    }, delayMs);
  });
});

// ---------------------------------------------------------------- podchat 进程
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

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(APP_PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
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
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return null;
}

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function idle(chatId, timeout = 60000) {
  const t0 = Date.now();
  await sleep(500);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(200);
  }
  return null;
}

const agentsOf = (list) => list.filter((m) => m.senderKind === 'agent');

/**
 * 直接读库的工具。
 *
 * ★ 为什么这里允许读库：`kind='pass'` 的行**不进任何消费路径**（`visibleMessages` 默认排除它），
 *   所以「三态里的 pass 有没有被标上」在 HTTP 面上根本看不到。
 *   读的是**被测服务自己的 DATA/app.db**（不是 main.ts 那个进程的库），
 *   而且只读、只 SELECT —— 不会造成「测试进程查错库」那类假绿。
 */
function readDb(fn) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function main() {
  console.log('\n=== v0.13.4 验收：占位消息三态化 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

  let srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  ok('建假 provider', prov.status === 200, String(pid));

  const agent = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '三态测', handle: uniqueHandle('state'), persona: '测试用，回答一句话。', provider_id: pid, model_id: 'fake-gpt' }),
  });
  const agentId = agent.body?.id;
  ok('建 agent', agent.status === 200, String(agentId));

  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: true, auto_continue: false, cooldown_max: 0 } }),
  });
  const chatId = chat.body?.id;
  ok('建私聊', !!chatId, String(chatId));

  const send = async (text, plan = []) => {
    acts.length = 0;
    acts.push(...plan);
    const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    const list = await idle(chatId);
    return { r, list: list ?? [] };
  };
  const lastAgent = (list) => agentsOf(list).filter((m) => m.kind === 'text').pop();
  const lastPlaceholder = (list) => agentsOf(list).filter((m) => m.kind === 'text' && String(m.body?.text ?? '') === '').pop();

  // ================================================================ ① 正常轮没有 turn_outcome
  console.log('--- ① 正常说话的一轮：不该有 turn_outcome ---');
  const n1 = await send('说句话', [{ type: 'text', text: '这一轮有正文' }]);
  const normal = lastAgent(n1.list);
  ok('正常轮有正文', normal?.body?.text === '这一轮有正文', JSON.stringify(normal?.body?.text));
  ok('★ 正常轮不带 turn_outcome（枚举只描述异常/静默）', normal?.body?.turn_outcome === undefined, String(normal?.body?.turn_outcome));

  // ================================================================ ② 空 completion → empty_completion
  console.log('\n--- ② ★★ 模型返回空 completion：必须是可见异常，不是静默 ---');
  const n2 = await send('说点啥', [{ type: 'empty' }]);
  const empty = lastPlaceholder(n2.list);
  ok('占位行还在库里（不删行）', !!empty, empty ? `seq=${empty.seq}` : '（没找到）');
  ok('★★ 被标成 empty_completion', empty?.body?.turn_outcome === 'empty_completion', String(empty?.body?.turn_outcome));
  ok('★ 而且带人话 trace（说明是「模型返回了空内容」）', String(empty?.body?.trace ?? '').includes('空内容'), String(empty?.body?.trace ?? '（空）'));
  ok('status 是 done 不是 error（模型确实结束了）', empty?.status === 'done', String(empty?.status));
  ok('usage 还在（token 花了就要记）', typeof empty?.usage?.tokens_in === 'number', JSON.stringify(empty?.usage ?? null));
  /**
   * ★★★ v1.3.0：`body.why` 从**列表**里被剥掉了（compact DTO，见 `core/dto.ts`）。
   *
   *   实测 why 只占 0.25 MB / 4.65 MB（5%），但它和 `raw_tail` 同属 debug-only，
   *   所以一起剥、规则才简单（「列表只留渲染必需字段」）。
   *
   *   ★ 断言**意图不变**（「排查要用」），只是换了路径：
   *     列表里查 `hasWhy` 标记，真相去详情接口查。
   *   ★ 这条改动本身也是回归守卫：谁要是哪天把 compact 关了，`why` 会重新出现在列表里，
   *     下面第二条断言就会红。
   */
  ok('★ 列表里 why 被剥掉了（compact），但留下 hasWhy 标记', empty?.body?.why === undefined && empty?.body?.hasWhy === true, `why=${empty?.body?.why === undefined ? 'undefined' : '有'} hasWhy=${String(empty?.body?.hasWhy)}`);
  {
    const detail = await api(`/api/messages/${empty?.id}?full=1&chatId=${empty?.chatId}`);
    const detailWhy = detail?.body?.message?.body?.why;
    ok('★★ 详情路径能拿到 why（排查要用，内容没丢）', !!detailWhy, detailWhy ? '有' : `（没有；status=${detail?.status} keys=${Object.keys(detail?.body?.message?.body ?? {}).join(',')}）`);

    /** ★ 归属校验（小克第 1 轮要求：不能拿一个 id 跨群读） */
    const wrongChat = await api(`/api/messages/${empty?.id}?full=1&chatId=another-chat`);
    ok('★ 带错的 chatId → 403（不是越权读通道）', wrongChat.status === 403, `status=${wrongChat.status}`);

    const noChat = await api(`/api/messages/${empty?.id}?full=1`);
    ok('★ 不带 chatId → 400（不静默放行）', noChat.status === 400, `status=${noChat.status}`);
  }

  /**
   * ★★ v1.3.0：空回复的 trace 必须带「等了多久 / 吐了多少」。
   *
   *   12-03 21:41 那条只写「模型返回了空内容」，而实际等了 163.2 秒、输出 0 token。
   *   「秒回空」和「跑两分半空」是完全不同的两种毛病，不带这两个数就分不出来（评审 3/3）。
   */
  ok(
    '★★ trace 带上了耗时与 token 数（区分「秒回空」和「跑两分半空」）',
    /等待 \d+\.\d+s/.test(String(empty?.body?.trace ?? '')) && /输出 \d+ token/.test(String(empty?.body?.trace ?? '')),
    String(empty?.body?.trace ?? '（空）'),
  );

  /**
   * ★★ v1.3.0：`raw_tail` 只在 `empty_completion` 上出现，且**正轮不许有**（阴性对照）。
   *   这里只验「不存在」这一半 —— 「存在」需要真 provider 的流，假 provider 造不出来，
   *   那半条见 `accept-providers`/手测（已写进 PLAN §10「这版没验过的」）。
   */
  ok('★ 正常回复不带 raw_tail（阴性对照）', normal?.body?.raw_tail === undefined, String(normal?.body?.raw_tail?.summary ?? 'undefined'));
  ok(
    '★ 列表里 raw_tail 被剥掉、留下 hasRawTail 标记（若这轮有的话）',
    empty?.body?.raw_tail === undefined,
    `hasRawTail=${String(empty?.body?.hasRawTail)}`,
  );

  // ================================================================ ③ 工具成功 + 无文本 → noop_with_trace
  console.log('\n--- ③ ★ 工具真的干了事、但没说话 → noop_with_trace ---');
  /**
   * ★★ 2026-11-25：剧本从 2 步改成 **3 步**（补一个 `empty`）。
   *
   *   原因是当天修的那条 P1（`turn.ts` 去掉 `reasoning.trim().length > 0` 判据）：
   *   以前**不返回 reasoning 的模型永远催不到**，工具跑完就静默落 `noop_with_trace`；
   *   现在催得到 —— 于是「工具 + 空正文」会**多打一次模型请求**去催它说话。
   *
   *   如果剧本只给 2 步，第 3 次请求会拿到假端点的默认回声「（默认回声）」，
   *   正文非空 → 判成正常轮 → 这几条断言就红了。
   *   **红的原因不是功能坏了，是剧本少了一步**（这个改动本身证明「催一次」真的生效了）。
   *
   *   补一个 `empty` 之后：请求 1 给工具、请求 2 给空、催促后请求 3 还是空 →
   *   `emptyNudges=1` 不再催 → 老老实实落 `noop_with_trace`。
   *   ★ 这条同时也在验「催了还空不会被伪装成自愈」。
   */
  const n3 = await send('记一下：今天验三态', [
    { type: 'tools', calls: [{ name: 'memory_insert', args: { text: '验收记一条 ' + Date.now(), tags: ['验收'] } }] },
    { type: 'empty' },
    { type: 'empty' },
  ]);
  const memNoop = lastPlaceholder(n3.list);
  ok('★ 标成 noop_with_trace', memNoop?.body?.turn_outcome === 'noop_with_trace', String(memNoop?.body?.turn_outcome));
  ok('★ trace 里点了工具名', String(memNoop?.body?.trace ?? '').includes('memory_insert'), String(memNoop?.body?.trace ?? '（空）'));
  ok('工具调用也留了一条 tool_result（审计）', n3.list.some((m) => m.kind === 'tool_result'), '');

  // ================================================================ ④ 工具失败 + 无文本 → empty_completion
  console.log('\n--- ④ ★★ 工具失败、没文本 → 故障，不是「有痕迹的静默」 ---');
  /** ★ 同上：多给一步 `empty`（现在会催一次）。工具失败 + 催了还空 = 真故障。 */
  const n4 = await send('发个表情', [
    { type: 'tools', calls: [{ name: 'send_sticker', args: { label: '根本不存在的表情' } }] },
    { type: 'empty' },
    { type: 'empty' },
  ]);
  const failPlaceholder = lastPlaceholder(n4.list);
  ok('★★ 标成 empty_completion（v0.13.3 会被当成有 trace 的 noop）', failPlaceholder?.body?.turn_outcome === 'empty_completion', String(failPlaceholder?.body?.turn_outcome));
  ok('★ trace 里点了失败的工具名', String(failPlaceholder?.body?.trace ?? '').includes('send_sticker'), String(failPlaceholder?.body?.trace ?? '（空）'));
  ok('没有产生表情消息（失败就是没发出去）', !n4.list.some((m) => m.kind === 'sticker'), '');

  // ================================================================ ⑤ v0.22：正文只有表情
  console.log('\n--- ⑤ v0.22：正文里只有 [标签] → 那是正常发言，不是 noop ---');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const up = await fetch(`${BASE}/api/upload?name=s.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const upJson = await up.json();
  const st = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[点头]' }) });
  ok('建一张表情', st.status === 200, st.body?.sticker?.label);
  const n5 = await send('点个头', [{ type: 'text', text: '[点头]' }]);
  const stMsg = n5.list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
  ok('★ 正文就是那个标签（不再是单独一条 sticker 消息）', String(stMsg?.body?.text ?? '').trim() === '[点头]', JSON.stringify(stMsg?.body?.text));
  /**
   * ★★ v0.22 的关键口径：表情写进正文之后，「只发表情」= **非空正文**，
   *    所以它既不是 `noop_with_trace` 也不是 `empty_completion` —— 三态判据根本不用特判表情。
   *    （v0.14 到 v0.21 那套 `sentStickers` 并集判据已经删掉了。）
   */
  ok('★★ 没有 turn_outcome（正常发言），不是 noop / empty_completion', stMsg?.body?.turn_outcome === undefined, String(stMsg?.body?.turn_outcome));
  // ================================================================ ⑥ 显式 [pass]
  console.log('\n--- ⑥ 显式 [pass] → pass 态 ---');
  const n6 = await send('这句不用回', [{ type: 'text', text: '[pass]' }]);
  /**
   * ★ pass 行不进任何读路径（DESIGN §7.2 b 的硬规矩），所以只能看库。
   *   顺手把「看不见」本身也断言掉 —— 那是这条硬规矩的证据。
   */
  const passRow = readDb((db) => {
    const r = db.prepare("SELECT id, kind, body_json FROM messages WHERE chat_id=? AND kind='pass' ORDER BY seq DESC LIMIT 1").get(chatId);
    return r ? { id: String(r.id), kind: String(r.kind), body: JSON.parse(String(r.body_json)) } : null;
  });
  ok('库里有一条 kind=pass 的行', !!passRow, passRow?.id ?? '（没有）');
  ok('★★ 而且 turn_outcome=pass（三态在老数据/新数据上口径一致）', passRow?.body?.turn_outcome === 'pass', String(passRow?.body?.turn_outcome));
  ok('★ pass 行不透出到消息列表（硬规矩没被三态化破坏）', !n6.list.some((m) => m.kind === 'pass'), `列表里 ${n6.list.length} 条`);

  // ================================================================ ⑦ L1 留痕
  console.log('\n--- ⑦ ★★ L1 留痕：下一轮模型必须知道「这轮它什么也没说」 ---');
  await send('刚才那两轮你说话了吗', [{ type: 'text', text: '好的' }]);
  const lastPrompt = prompts[prompts.length - 1] ?? {};
  const allContent = (lastPrompt.messages ?? []).map((m) => String(m.content ?? '')).join('\n---\n');
  ok('★★ 空 completion 的痕迹进了 L1（不是空历史）', allContent.includes('这一轮没有产出任何内容'), allContent.includes('这一轮没有产出任何内容') ? '命中' : '（没命中）');
  ok('★ 有 trace 的 noop 也留了极简标记', allContent.includes('这一轮没有输出正文'), allContent.includes('这一轮没有输出正文') ? '命中' : '（没命中）');
  ok('★ 标记是人话，不是枚举值（模型读不懂 empty_completion）', !allContent.includes('turn_outcome'), '');
  ok('（对照）正常轮正文也在 L1 里', allContent.includes('这一轮有正文'), '');

  // ================================================================ ⑧ 导出不含空行
  console.log('\n--- ⑧ 导出 md：三态都不该产生空署名行 ---');
  const sess = (await api(`/api/chats/${chatId}/sessions`)).body[0];
  const expMd = await fetch(`${BASE}/api/sessions/${sess.id}/export?format=md`);
  const mdText = await expMd.text();
  const emptyLines = mdText.split('\n').filter((l) => /^\*\*[^*]+\*\*[：:]?\s*$/.test(l));
  ok('导出里没有「只有署名、没有正文」的行', emptyLines.length === 0, `${emptyLines.length} 行`);

  // ================================================================ ⑨ 重试边界
  console.log('\n--- ⑨ ★★ 重试的三条边界 ---');
  const normalId = normal.id;
  const rNormal = await api(`/api/messages/${normalId}/retry`, { method: 'POST', body: '{}' });
  ok('★ 正常回复不给重试（400）', rNormal.status === 400, `status=${rNormal.status} ${String(rNormal.body?.error ?? '')}`);
  ok('★ 状态码和原因都分得开', rNormal.body?.reason === 'not_retryable', String(rNormal.body?.reason));

  acts.push({ type: 'text', text: '这回说话了' });
  const rEmpty = await api(`/api/messages/${empty.id}/retry`, { method: 'POST', body: '{}' });
  ok('★ empty_completion 可以重试（200 + 新消息 id）', rEmpty.status === 200 && !!rEmpty.body?.newMsgId, `status=${rEmpty.status}`);
  const afterRetry = await idle(chatId);
  const retried = (afterRetry ?? []).find((m) => m.id === rEmpty.body?.newMsgId);
  ok('重试出来的消息说上话了', retried?.body?.text === '这回说话了', JSON.stringify(retried?.body?.text));
  ok('★ 它自己不再被标成 empty_completion', retried?.body?.turn_outcome === undefined, String(retried?.body?.turn_outcome));
  ok('★ 同一 round_token、attempt_idx 递增（幂等键没坏）', retried?.roundToken === empty.roundToken && retried?.attemptIdx === empty.attemptIdx + 1, `attempt ${empty.attemptIdx} → ${retried?.attemptIdx}`);

  console.log('\n--- ⑨b 上限：同一轮最多 3 次 ---');
  acts.length = 0;
  acts.push({ type: 'empty' }); // 让这一跳也失败，才排得到上限那一步
  const r2 = await api(`/api/messages/${empty.id}/retry`, { method: 'POST', body: '{}' });
  ok('★ 对同一条再点一次也不撞幂等键（200，attempt 自动往后排）', r2.status === 200, `status=${r2.status} ${String(r2.body?.error ?? '')}`);
  await idle(chatId);
  // 拿重试链最后一条（attempt_idx 最大）再点一次 → 应该到顶
  const chainLast = (await msgs(chatId)).filter((m) => m.roundToken === empty.roundToken).sort((a, b) => b.attemptIdx - a.attemptIdx)[0];
  ok('★ 重试链确实排到了第 3 次（attempt_idx=2）', chainLast?.attemptIdx === 2, `attempt_idx=${chainLast?.attemptIdx}`);
  const r3 = await api(`/api/messages/${chainLast.id}/retry`, { method: 'POST', body: '{}' });
  ok('★★ 第 3 次被 429 挡住（不然是无上限烧钱）', r3.status === 429, `status=${r3.status} ${String(r3.body?.error ?? '')}`);
  ok('★ 报错文案说清了「试了几次」', String(r3.body?.error ?? '').includes('3'), String(r3.body?.error ?? ''));

  console.log('\n--- ⑨c ★★ 重试不算 chain：不会顺手把别的 agent 叫起来 ---');
  const agent2 = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '旁观者', handle: uniqueHandle('watch'), persona: '测试用。', provider_id: pid, model_id: 'fake-gpt' }),
  });
  const chat2 = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '重试不算chain',
      members: [agentId, agent2.body.id],
      rules: { speak_policy: 'pooled', pool_size: 2, max_speakers_per_round: 2, gate_mode: 'off', agent_can_pass: false, auto_continue: true, max_agent_chain: 3, maxAutoTurns: 4, cooldown_max: 0, pool_mode: 'merge' },
    }),
  });
  const chat2Id = chat2.body?.id;
  acts.length = 0;
  acts.push({ type: 'empty' }, { type: 'empty' }, { type: 'empty' }, { type: 'empty' });
  await api(`/api/chats/${chat2Id}/messages`, { method: 'POST', body: JSON.stringify({ text: '说句话（第一轮全空）' }) });
  const l2a = (await idle(chat2Id)) ?? [];
  const emptyOnes = l2a.filter((m) => m.body?.turn_outcome === 'empty_completion');
  ok('群里两轮都空（造出了两个故障占位）', emptyOnes.length >= 1, `${emptyOnes.length} 条`);
  const before = agentsOf(l2a).length;
  acts.push({ type: 'text', text: '我重试说了' });
  const rr = await api(`/api/messages/${emptyOnes[0].id}/retry`, { method: 'POST', body: '{}' });
  ok('重试请求被接受', rr.status === 200, `status=${rr.status}`);
  await sleep(600);
  const l2b = (await idle(chat2Id)) ?? [];
  const after = agentsOf(l2b).length;
  ok('★★ 只多了重试那一条，没有触发接力（chain 不算）', after - before === 1, `${before} → ${after}`);

  // ================================================================ ⑩ 存量迁移
  console.log('\n--- ⑩ ★★ 存量迁移：老库里的 body.noop:true 会变成枚举 ---');
  srv.child.kill('SIGTERM');
  await sleep(700);
  /**
   * ★ 直接改库文件（不走 HTTP）：这一段要验的正是「服务启动时把老数据转过来」。
   *   造一条 v0.13.3 形状的行（`noop:true` + 无 trace）→ 重启 → 期望 empty_completion。
   */
  let migratedTarget = null;
  try {
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const rows = db.prepare("SELECT id, body_json FROM messages WHERE sender_kind='agent' AND kind='text' ORDER BY seq DESC LIMIT 5").all();
    migratedTarget = rows[0];
    db.prepare('UPDATE messages SET body_json=? WHERE id=?').run(JSON.stringify({ text: '', noop: true }), migratedTarget.id);
    db.close();
    ok('把一条消息改回 v0.13.3 的 `noop:true` 形状', true, migratedTarget.id);
  } catch (e) {
    ok('把一条消息改回老形状', false, String(e?.message ?? e));
  }

  srv = startServer();
  const ready2 = await waitReady();
  ok('服务重启成功', !!ready2, String(ready2?.schema?.design ?? ''));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const afterMigrate = (await msgs(chatId)).find((m) => m.id === migratedTarget?.id);
  ok('★★ 老行转成了 empty_completion', afterMigrate?.body?.turn_outcome === 'empty_completion', String(afterMigrate?.body?.turn_outcome));
  ok('★ 旧的 noop 键被删掉了（不然两个真源）', afterMigrate?.body?.noop === undefined, String(afterMigrate?.body?.noop));
  ok('★ 顺手补了 trace（不然后人看见的还是一行空）', String(afterMigrate?.body?.trace ?? '').includes('空内容'), String(afterMigrate?.body?.trace ?? '（空）'));
  const passAfter = readDb((db) => {
    const r = db.prepare("SELECT body_json FROM messages WHERE chat_id=? AND kind='pass' ORDER BY seq DESC LIMIT 1").get(chatId);
    return r ? JSON.parse(String(r.body_json)) : null;
  });
  ok('★ pass 行也补了枚举（新老数据口径一致）', passAfter?.turn_outcome === 'pass', String(passAfter?.turn_outcome ?? '（没有）'));

  srv.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  try {
    fake.close();
  } catch {
    /* ignore */
  }
  if (!process.argv.includes('--keep')) {
    try {
      if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
