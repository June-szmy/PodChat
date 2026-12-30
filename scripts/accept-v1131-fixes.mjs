// 专项验收 · v1.13.1 排障修补与气泡时间调整（`accept-v1131-fixes`）
//
// 覆盖 docs/plans/20261219/PLAN-20261219-v1.13.1.md §5.1 全部 14 组硬断言：
//   1. P1-私聊单轮去重
//   2. P1-Prompt Cache 两轮前缀逐字节稳定
//   3. P1-群聊 A→B 后手不复读
//   4. P1-带原图与纯图空文本消息不丢图
//   5. P1-runForcedSpeaker 兜底保留强制指令且不复读
//   6. P1-外部 POST /ext/chats/:id/round 兜底不丢提示
//   7. P1-retryMessage 超 6 条消息仍精确回查触发消息（含 findTriggerMessageForReply 单测）
//   8. P1-Gemini 原生相邻同 role 前置 \n\n 与元数据保护
//   9. P1-Anthropic 原生相邻同 role 前置 \n\n 与元数据保护
//  10. P2-纯表情头像与 refreshStore / onReconnect 同步 me
//  11. P3-后端 listSessions 与 visibleMessages 同源计数
//  12. P3-旧归档段超出 200 条仍可按需拉取 + before 翻页 + read=0 不回写游标
//  13. P3-前端按需拉取、在途 WS 护栏、停旧段发消息切回、WS 隔离与计数统一
//  14. P4-气泡时间格式化（正文 HH:MM:SS / 悬停 MM-DD HH:MM:SS 不含年份，不误伤 messageActions.ts）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1131-fixes.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'v1131-fixes-data');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const APP_PORT = await freePort(14940);
const FAKE_OAI_PORT = await freePort(14941);
const BASE = `http://127.0.0.1:${APP_PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail && !cond ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
      .join('\n');
  }
  return '';
}

function countNeedleInMessages(messages, needle) {
  let count = 0;
  for (const m of messages ?? []) {
    const txt = extractMessageText(m?.content);
    let idx = 0;
    while (needle && (idx = txt.indexOf(needle, idx)) !== -1) {
      count++;
      idx += needle.length;
    }
  }
  return count;
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c;
}

function png1x1() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const zlib = Buffer.from([
    0x78, 0x01, 0x01, 0x05, 0x00, 0xfa, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00,
  ]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- Fake OpenAI-compat endpoint
const acts = [];
const prompts = [];

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fakeOai = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
      return;
    }
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      /* ignore */
    }
    const lastText = extractMessageText((body.messages ?? []).slice(-1)[0]?.content);
    if (lastText.includes('你要不要说话')) {
      const gateReply = JSON.stringify({ speak: true, reason: 'ok' });
      if (body.stream === false) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model ?? 'gpt-4o',
            choices: [{ index: 0, message: { role: 'assistant', content: gateReply }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 8 },
          }),
        );
      } else {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sse(res, { model: body.model ?? 'gpt-4o', choices: [{ index: 0, delta: { content: gateReply } }] });
        sse(res, { model: body.model ?? 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        sse(res, { model: body.model ?? 'gpt-4o', choices: [], usage: { prompt_tokens: 20, completion_tokens: 8 } });
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }
    prompts.push(body);
    const act = acts.shift() ?? { text: '收到' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const text = String(act.text ?? '收到');
    for (const part of text.match(/[\s\S]{1,8}/g) ?? ['']) {
      sse(res, { model: body.model ?? 'gpt-4o', choices: [{ index: 0, delta: { content: part } }] });
    }
    sse(res, { model: body.model ?? 'gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: body.model ?? 'gpt-4o', choices: [], usage: { prompt_tokens: 120, completion_tokens: 12 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise((r) => fakeOai.listen(FAKE_OAI_PORT, '127.0.0.1', r));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null && !init?.headers
      ? { headers: { 'Content-Type': 'application/json' } }
      : {}),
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
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* wait */
    }
    await sleep(200);
  }
  return null;
}

async function idle(chatId, timeout = 20000) {
  const t0 = Date.now();
  let quietSince = 0;
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=50&read=0`);
    const msgs = r.body?.messages ?? [];
    const busy = msgs.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince >= 250) return msgs;
    } else {
      quietSince = 0;
    }
    await sleep(120);
  }
  return [];
}

function withDb(fn) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(APP_PORT), DATA_DIR: DATA, PODCHAT_TEST: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

let srv = null;
let fakeGemini = null;
let fakeAnthropic = null;

try {
  console.log('\n=== v1.13.1 专项验收：排障修补与气泡时间调整 ===\n');

  srv = startServer();
  const health = await ready();
  if (!health) {
    console.log('[启动失败]\n' + srv.getOut().slice(-2000));
    process.exit(1);
  }
  assertIsolated(health.db);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const provRes = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({
      label: 'fake-oai-v1131',
      kind: 'openai-compat',
      base_url: `http://127.0.0.1:${FAKE_OAI_PORT}/v1`,
      api_key: 'sk-fake-v1131',
    }),
  });
  const provId = provRes.body?.id;

  // 注册模型视觉能力并启用 inline 视觉模式（供 #4 带图与纯图空文本用例测试）
  await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: provId, model_id: 'gpt-4o', price_in: 1, price_out: 2 }),
  });
  withDb((db) => {
    db.prepare('UPDATE models SET supports_vision=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(provId, 'gpt-4o');
  });
  await api('/api/vision', {
    method: 'PUT',
    body: JSON.stringify({ mode: 'self', provider_id: provId, model_id: 'gpt-4o' }),
  });

  const mkAgent = async (name) =>
    (
      await api('/api/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          handle: uniqueHandle('v1131'),
          persona: '简洁测试助手。',
          provider_id: provId,
          model_id: 'gpt-4o',
        }),
      })
    ).body;

  const agA = await mkAgent('猫猫A');
  const agB = await mkAgent('狗狗B');

  // ================================================================ 1. P1-私聊单轮去重
  console.log('--- 1. P1-私聊单轮去重 ---');
  const dm = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agA.id] }) })).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '收到1' });
  await api(`/api/chats/${dm.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'DUP_CHECK_1' }) });
  await idle(dm.id);
  const p1Msgs = prompts[0]?.messages ?? [];
  const p1Tail = extractMessageText(p1Msgs[p1Msgs.length - 1]?.content);
  ok(
    '1. P1-私聊单轮去重：DUP_CHECK_1 在全 messages 中严格出现 1 次，且末尾存在独立 ## 现在（ 时间条且不含原文',
    prompts.length >= 1 &&
      countNeedleInMessages(p1Msgs, 'DUP_CHECK_1') === 1 &&
      p1Msgs[p1Msgs.length - 1]?.role === 'user' &&
      p1Tail.includes('## 现在（') &&
      !p1Tail.includes('DUP_CHECK_1'),
    `prompts=${prompts.length} count=${countNeedleInMessages(p1Msgs, 'DUP_CHECK_1')} tail=${JSON.stringify(p1Tail.slice(0, 80))}`,
  );

  // ================================================================ 2. P1-Prompt Cache 两轮前缀逐字节稳定
  console.log('--- 2. P1-Prompt Cache 两轮前缀逐字节稳定 ---');
  const dmCache = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agB.id] }) })).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '第一轮答复' }, { text: '第二轮答复' });
  await api(`/api/chats/${dmCache.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CACHE_TURN_1' }) });
  await idle(dmCache.id);
  const turn1Msgs = prompts[0]?.messages ?? [];
  await api(`/api/chats/${dmCache.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'CACHE_TURN_2' }) });
  await idle(dmCache.id);
  const turn2Msgs = prompts[1]?.messages ?? [];
  const turn1TailIdx = turn1Msgs.length - 1;
  ok(
    '2. P1-Prompt Cache 两轮前缀逐字节稳定：第 2 轮 messages[0..turn1TailIdx-1] 与第 1 轮逐字节相等',
    turn1TailIdx >= 2 &&
      turn2Msgs.length > turn1TailIdx &&
      JSON.stringify(turn1Msgs.slice(0, turn1TailIdx)) === JSON.stringify(turn2Msgs.slice(0, turn1TailIdx)),
    `t1Len=${turn1Msgs.length} t2Len=${turn2Msgs.length}`,
  );

  // ================================================================ 3. P1-群聊 A→B 后手不复读
  console.log('--- 3. P1-群聊 A→B 后手不复读 ---');
  const grp = (
    await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: 'v1131-group',
        members: [agA.id, agB.id],
        rules: { max_speakers: 2, pool_budget: 2 },
      }),
    })
  ).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: 'A先回复一句' }, { text: 'B接着回复一句' });
  const grpTrigger = `@${agA.handle} @${agB.handle} GROUP_DUP_CHECK`;
  await api(`/api/chats/${grp.id}/messages`, { method: 'POST', body: JSON.stringify({ text: grpTrigger }) });
  await idle(grp.id);
  const pB = prompts[1]?.messages ?? [];
  const trigIdxInB = pB.findIndex((m) => extractMessageText(m?.content).includes('GROUP_DUP_CHECK'));
  const aReplyIdxInB = pB.findIndex((m) => extractMessageText(m?.content).includes('A先回复一句'));
  const bTail = extractMessageText(pB[pB.length - 1]?.content);
  ok(
    '3. P1-群聊 A→B 后手不复读：触发词仅在 A 回复前出现 1 次，A 回复后不再出现，末尾仍有独立 ## 现在（',
    prompts.length >= 2 &&
      countNeedleInMessages(pB, 'GROUP_DUP_CHECK') === 1 &&
      trigIdxInB >= 0 &&
      aReplyIdxInB > trigIdxInB &&
      bTail.includes('## 现在（') &&
      !bTail.includes('GROUP_DUP_CHECK'),
    `prompts=${prompts.length} count=${countNeedleInMessages(pB, 'GROUP_DUP_CHECK')} trigIdx=${trigIdxInB} aIdx=${aReplyIdxInB}`,
  );

  // ================================================================ 4. P1-带原图与纯图空文本消息不丢图
  console.log('--- 4. P1-带原图与纯图空文本消息不丢图 ---');
  const upRes = await fetch(`${BASE}/api/upload?name=v1131.png`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: png1x1(),
  });
  const up = await upRes.json();
  const imgAtt = { kind: 'image', blob: up.blob, mime: 'image/png', name: 'v1131.png', size: up.size ?? 68 };

  const dmImg = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agA.id] }) })).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '看到图和字了' }, { text: '看到纯图了' });
  await api(`/api/chats/${dmImg.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'IMG_TEXT_CHECK', attachments: [imgAtt] }),
  });
  await idle(dmImg.id);
  const pImgText = prompts[0]?.messages ?? [];
  const pImgTextPickedUser = pImgText
    .slice(0, -1)
    .find(
      (m) =>
        m.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.some((c) => c?.type === 'image_url') &&
        extractMessageText(m.content).includes('IMG_TEXT_CHECK'),
    );
  const pImgTextTail = extractMessageText(pImgText[pImgText.length - 1]?.content);
  ok(
    '4a. P1-带原图+文消息不丢图且文字不重复，末尾有独立 ## 现在（',
    Boolean(pImgTextPickedUser) &&
      countNeedleInMessages(pImgText, 'IMG_TEXT_CHECK') === 1 &&
      pImgTextTail.includes('## 现在（') &&
      !pImgTextTail.includes('IMG_TEXT_CHECK'),
    `foundPickedImg=${!!pImgTextPickedUser} count=${countNeedleInMessages(pImgText, 'IMG_TEXT_CHECK')}`,
  );

  await api(`/api/chats/${dmImg.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '', attachments: [imgAtt] }),
  });
  await idle(dmImg.id);
  const pImgOnly = prompts[1]?.messages ?? [];
  const pImgOnlyPickedUser = pImgOnly
    .slice(0, -1)
    .find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'image_url'));
  const pImgOnlyTail = extractMessageText(pImgOnly[pImgOnly.length - 1]?.content);
  ok(
    '4b. P1-纯图空文本消息在 picked 原位携带 image_url 且末尾有独立 ## 现在（',
    Boolean(pImgOnlyPickedUser) && pImgOnlyTail.includes('## 现在（'),
    `foundImgOnly=${!!pImgOnlyPickedUser} tail=${JSON.stringify(pImgOnlyTail.slice(0, 60))}`,
  );

  // ================================================================ 5. P1-runForcedSpeaker 兜底保留强制指令且不复读
  console.log('--- 5. P1-runForcedSpeaker 兜底保留强制指令且不复读 ---');
  const grpForce = (
    await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title: 'v1131-forced',
        members: [agA.id, agB.id],
        rules: { max_speakers: 2, pool_budget: 2, min_speakers: 1 },
      }),
    })
  ).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '[pass]' }, { text: '[pass]' }, { text: '我来兜底回复' });
  await api(`/api/chats/${grpForce.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: `@${agA.handle} @${agB.handle} FORCED_SPEAKER_CHECK` }),
  });
  await idle(grpForce.id);
  const forcedPrompt = prompts.find((p) => {
    const msgs = p?.messages ?? [];
    return extractMessageText(msgs[msgs.length - 1]?.content).includes('【本轮其他人都选择了不发言');
  });
  const forcedMsgs = forcedPrompt?.messages ?? [];
  ok(
    '5. P1-runForcedSpeaker 末尾 tail 含强制指令且原用户消息在全请求体中严格只出现 1 次',
    Boolean(forcedPrompt) && countNeedleInMessages(forcedMsgs, 'FORCED_SPEAKER_CHECK') === 1,
    `prompts=${prompts.length} foundForced=${!!forcedPrompt} count=${countNeedleInMessages(forcedMsgs, 'FORCED_SPEAKER_CHECK')}`,
  );

  // ================================================================ 6. P1-外部 POST /ext/chats/:id/round 兜底不丢提示
  console.log('--- 6. P1-外部 POST /ext/chats/:id/round 兜底不丢提示 ---');
  const extAg = (
    await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: '外部开轮员', handle: uniqueHandle('ext'), kind: 'external' }),
    })
  ).body;
  const extKey = (await api('/api/external/keys', { method: 'POST', body: JSON.stringify({ agentId: extAg.id }) })).body;
  await api('/api/external/channel', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
  await api(`/api/chats/${grp.id}/members`, { method: 'POST', body: JSON.stringify({ memberId: extAg.id }) });

  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '响应外部开轮' }, { text: '响应外部开轮2' });
  const extRoundRes = await api(`/api/ext/chats/${grp.id}/round`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${extKey.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'v1131-test' }),
  });
  await idle(grp.id);
  const extTail = extractMessageText((prompts[0]?.messages ?? []).slice(-1)[0]?.content);
  ok(
    '6. P1-外部 POST /ext/chats/:id/round 请求体末尾含 ## 现在（ 与 （外部 agent 要求开一轮）',
    extRoundRes.status === 200 &&
      prompts.length >= 1 &&
      extTail.includes('## 现在（') &&
      extTail.includes('（外部 agent 要求开一轮）'),
    `status=${extRoundRes.status} prompts=${prompts.length} tail=${JSON.stringify(extTail.slice(0, 100))}`,
  );

  // ================================================================ 7. P1-retryMessage 超 6 条消息仍精确回查触发消息
  console.log('--- 7. P1-retryMessage 超 6 条消息仍精确回查触发消息 ---');
  const dmRetry = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agA.id] }) })).body;
  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '首条回复' });
  const rTrigRes = await api(`/api/chats/${dmRetry.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: 'RETRY_DEEP_TRIG_99' }),
  });
  await idle(dmRetry.id);
  const retrySessionId = rTrigRes.body?.sessionId ?? rTrigRes.body?.userMessage?.sessionId;
  const retryRoundToken = rTrigRes.body?.roundToken;
  const trigMsgId = rTrigRes.body?.userMessage?.id;

  // 在同一会话内堆入 9 条 agent/tool 消息（round_token=NULL，避免占满重试配额）+ 1 条失败回复（确保距触发消息超过 6 条）
  const failedMsgId = `01RETRYFAIL${Date.now().toString(36).toUpperCase().padEnd(15, 'X').slice(0, 15)}`;
  const failedSeq = withDb((db) => {
    let seq = db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id = ?').get(dmRetry.id).n;
    const ins = db.prepare(
      `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,0)`,
    );
    for (let i = 0; i < 9; i++) {
      seq++;
      const kind = i % 2 === 0 ? 'tool_result' : 'text';
      ins.run(
        `01RETRYMID${i}${Date.now().toString(36).toUpperCase().padEnd(14, 'A').slice(0, 14)}`,
        dmRetry.id,
        retrySessionId,
        seq,
        'agent',
        agA.id,
        kind,
        'done',
        0,
        null,
        JSON.stringify({ text: `中间消息_${i}` }),
        Date.now() + i,
      );
    }
    seq++;
    ins.run(
      failedMsgId,
      dmRetry.id,
      retrySessionId,
      seq,
      'agent',
      agA.id,
      'text',
      'error',
      1,
      retryRoundToken,
      JSON.stringify({ text: '', error: 'simulated failure' }),
      Date.now() + 20,
    );
    return seq;
  });

  // 直接单测 findTriggerMessageForReply
  const { findTriggerMessageForReply } = await import('../apps/server/src/core/repo.ts');
  const foundTrig = findTriggerMessageForReply(dmRetry.id, retrySessionId, failedSeq, retryRoundToken);

  prompts.length = 0;
  acts.length = 0;
  acts.push({ text: '重试成功了' });
  const retryRes = await api(`/api/messages/${failedMsgId}/retry`, { method: 'POST', body: '{}' });
  await idle(dmRetry.id);
  const retryMsgs = prompts[0]?.messages ?? [];
  ok(
    '7. P1-retryMessage 超 6 条消息仍精确回查触发消息：findTriggerMessageForReply 命中且请求体中触发消息严格出现 1 次',
    foundTrig?.id === trigMsgId &&
      retryRes.status === 200 &&
      prompts.length >= 1 &&
      countNeedleInMessages(retryMsgs, 'RETRY_DEEP_TRIG_99') === 1,
    `foundId=${foundTrig?.id} expected=${trigMsgId} retryStatus=${retryRes.status} count=${countNeedleInMessages(retryMsgs, 'RETRY_DEEP_TRIG_99')}`,
  );

  // ================================================================ 8. P1-Gemini 原生相邻同 role 前置 \n\n 与元数据保护
  console.log('--- 8. P1-Gemini 原生相邻同 role 前置 \\n\\n 与元数据保护 ---');
  {
    const { GeminiNativeAdapter } = await import('../apps/server/src/providers/gemini.ts');
    const seenG = [];
    fakeGemini = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seenG.push(JSON.parse(raw || '{}'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })}\n\n`,
        );
        res.end();
      });
    });
    await new Promise((r) => fakeGemini.listen(0, '127.0.0.1', r));
    const gPort = fakeGemini.address().port;
    const gAdapter = new GeminiNativeAdapter();
    const gCfg = { id: 'g-test', kind: 'gemini', baseUrl: `http://127.0.0.1:${gPort}`, apiKey: 'AIza-test', extra: {} };

    // 8a: 3 adjacent plain text user messages
    for await (const _ of gAdapter.stream(
      {
        model: 'gemini-4-neon',
        messages: [
          { role: 'user', content: '一' },
          { role: 'user', content: '二' },
          { role: 'user', content: '三' },
        ],
      },
      gCfg,
    )) {
      /* drain */
    }
    const gContents1 = seenG[0]?.contents ?? [];

    // 8b: metadata protection (thought / thoughtSignature / inlineData / functionCall / functionResponse)
    // 注：v1.22.3 起 Gemini/Vertex 禁止把 inlineData/text 混入 functionResponse 顶层，
    // 因此普通 user 的 inlineData + 相邻 text 放前置 user turn 验证，functionResponse 单独验证不被改写。
    for await (const _ of gAdapter.stream(
      {
        model: 'gemini-4-neon',
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
          },
          { role: 'user', content: '图后说明' },
          {
            role: 'assistant',
            content: '思考前文',
            providerBlocks: [
              { provider: 'gemini', part: { text: '内部思考', thought: true } },
              { provider: 'gemini', part: { text: '带签名正文', thoughtSignature: 'sig_abc' } },
              { provider: 'gemini', part: { functionCall: { id: 'fc_1', name: 'echo', args: { x: 1 } } } },
            ],
          },
          { role: 'assistant', content: '紧接模型正文' },
          { role: 'tool', toolCallId: 'fc_1', name: 'echo', content: '{"ok":true}' },
        ],
      },
      gCfg,
    )) {
      /* drain */
    }
    const gContents2 = seenG[1]?.contents ?? [];
    const firstUserParts = gContents2[0]?.role === 'user' ? gContents2[0].parts : [];
    const modelParts = gContents2.find((c) => c.role === 'model')?.parts ?? [];
    const toolUserParts = gContents2[2]?.role === 'user' ? gContents2[2].parts : [];
    ok(
      '8. P1-Gemini 原生相邻同 role 前置 \\n\\n（3 parts 拼接为一\\n\\n二\\n\\n三）且 thought/thoughtSignature/inlineData/functionCall/functionResponse 不被改写',
      gContents1.length === 1 &&
        gContents1[0].parts.length === 3 &&
        gContents1[0].parts.map((p) => p.text).join('') === '一\n\n二\n\n三' &&
        Boolean(firstUserParts[0]?.inlineData) &&
        firstUserParts[1]?.text === '图后说明' &&
        modelParts[0]?.thought === true &&
        modelParts[0]?.text === '内部思考' &&
        modelParts[1]?.thoughtSignature === 'sig_abc' &&
        modelParts[1]?.text === '带签名正文' &&
        modelParts[2]?.functionCall?.name === 'echo' &&
        modelParts[3]?.text === '紧接模型正文' &&
        toolUserParts[0]?.functionResponse?.name === 'echo',
      JSON.stringify({ g1: gContents1, firstUserParts, modelParts, toolUserParts }),
    );
  }

  // ================================================================ 9. P1-Anthropic 原生相邻同 role 前置 \n\n 与元数据保护
  console.log('--- 9. P1-Anthropic 原生相邻同 role 前置 \\n\\n 与元数据保护 ---');
  {
    const { AnthropicNativeAdapter } = await import('../apps/server/src/providers/anthropic.ts');
    const seenA = [];
    fakeAnthropic = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seenA.push(JSON.parse(raw || '{}'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`);
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      });
    });
    await new Promise((r) => fakeAnthropic.listen(0, '127.0.0.1', r));
    const aPort = fakeAnthropic.address().port;
    const aAdapter = new AnthropicNativeAdapter();
    const aCfg = { id: 'a-test', kind: 'anthropic', baseUrl: `http://127.0.0.1:${aPort}`, apiKey: 'sk-ant-test', extra: {} };

    for await (const _ of aAdapter.stream(
      {
        model: 'claude-sonnet-4-6',
        messages: [
          { role: 'user', content: '第一段' },
          { role: 'user', content: '第二段' },
          { role: 'assistant', content: '查一下', toolCalls: [{ id: 'toolu_1', name: 'ping', args: {} }] },
          { role: 'user', content: '补充说明A' },
          { role: 'tool', toolCallId: 'toolu_1', content: '{"pong":1}' },
          { role: 'user', content: '补充说明B' },
        ],
      },
      aCfg,
    )) {
      /* drain */
    }
    const aMsgs = seenA[0]?.messages ?? [];
    const u0 = aMsgs[0]?.content ?? [];
    const u2 = aMsgs[2]?.content ?? [];
    ok(
      '9. P1-Anthropic 原生相邻同 role 保留块数、tool_result 置顶、普通后块前置 \\n\\n 且 tool_result/cache_control 不被改写',
      aMsgs.length === 3 &&
        u0.length === 2 &&
        u0[0]?.text === '第一段' &&
        u0[1]?.text === '\n\n第二段' &&
        u2.length === 3 &&
        u2[0]?.type === 'tool_result' &&
        u2[0]?.content === '{"pong":1}' &&
        u2[1]?.text === '补充说明A' &&
        u2[2]?.text === '\n\n补充说明B',
      JSON.stringify(aMsgs),
    );
  }

  // ================================================================ 10. P2-纯表情头像与 refreshStore / onReconnect 同步 me
  console.log('--- 10. P2-纯表情头像与 refreshStore / onReconnect 同步 me ---');
  {
    const bubbleSrc = readFile('apps/web/src/components/MessageBubble.tsx');
    const storeSrc = readFile('apps/web/src/lib/store.ts');
    const stickerIdx = bubbleSrc.indexOf("if (msg.kind === 'sticker')");
    const stickerOnlyIdx = bubbleSrc.indexOf('if (stickerOnly && stickerOnly.length > 0)');
    const stickerBranch = bubbleSrc.slice(stickerIdx, stickerOnlyIdx);
    // ★ v1.17.3：stickerOnly 分支新增了 HoverTime / 常驻时间（#3），源码窗口从 900 放宽到 1600，
    //   让下面同一句「右侧用户 Avatar」仍能在分支内找到（不是放宽断言，判据逐字未变）。
    const stickerOnlyBranch = bubbleSrc.slice(stickerOnlyIdx, stickerOnlyIdx + 1600);
    const avatarSnip = '{mine && <Avatar size={28} isUser name={me.name} blob={me.avatar ?? null} />}';
    const onReconnectBlock = storeSrc.slice(storeSrc.indexOf('onReconnect:'), storeSrc.indexOf('onReconnect:') + 400);
    const refreshStoreBlock = storeSrc.slice(storeSrc.indexOf('async refreshStore()'), storeSrc.indexOf('async refreshStore()') + 450);

    ok(
      '10. P2-纯表情双分支渲染右侧用户 Avatar，且 store.ts 的 refreshStore 与 onReconnect 均同步 me: b.me',
      stickerBranch.includes(avatarSnip) &&
        stickerOnlyBranch.includes(avatarSnip) &&
        onReconnectBlock.includes('me: b.me') &&
        refreshStoreBlock.includes('me: b.me'),
      JSON.stringify({
        sticker: stickerBranch.includes(avatarSnip),
        stickerOnly: stickerOnlyBranch.includes(avatarSnip),
        onReconnect: onReconnectBlock.includes('me: b.me'),
        refreshStore: refreshStoreBlock.includes('me: b.me'),
      }),
    );
  }

  // ================================================================ 11. P3-后端 listSessions 与 visibleMessages 同源计数
  console.log('--- 11. P3-后端 listSessions 与 visibleMessages 同源计数 ---');
  {
    const chatCnt = (
      await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({ kind: 'group', title: 'v1131-count', members: [agA.id], rules: { safe_mode: true } }),
      })
    ).body;
    const sessList0 = (await api(`/api/chats/${chatCnt.id}/sessions`)).body;
    const sid = sessList0[0].id;
    withDb((db) => {
      const ins = db.prepare(
        `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
         VALUES (?,?,?,?,?,?,?,'done',0,NULL,?,NULL,?,?)`,
      );
      const t = Date.now();
      ins.run('01CNT000000000000000000001', chatCnt.id, sid, 1, 'user', 'user:june', 'text', JSON.stringify({ text: '正常1' }), t + 1, 0);
      ins.run('01CNT000000000000000000002', chatCnt.id, sid, 2, 'agent', agA.id, 'text', JSON.stringify({ text: '正常2' }), t + 2, 0);
      ins.run('01CNT000000000000000000003', chatCnt.id, sid, 3, 'agent', agA.id, 'pass', JSON.stringify({ text: '[pass]' }), t + 3, 0);
      ins.run('01CNT000000000000000000004', chatCnt.id, sid, 4, 'agent', agA.id, 'tool_result', JSON.stringify({ text: 'tool' }), t + 4, 0);
      ins.run('01CNT000000000000000000005', chatCnt.id, sid, 5, 'system', null, 'system_note', JSON.stringify({ text: '已删系统' }), t + 5, 1);
      ins.run('01CNT000000000000000000006', chatCnt.id, sid, 6, 'user', 'user:june', 'text', JSON.stringify({ text: '撤回墓碑' }), t + 6, 1);
    });
    const sessAfter = (await api(`/api/chats/${chatCnt.id}/sessions`)).body;
    const visAfter = (await api(`/api/chats/${chatCnt.id}/messages?session=${sid}&limit=200&read=0`)).body.messages ?? [];
    const visibleNoTool = visAfter.filter((m) => m.kind !== 'tool_result').length;
    ok(
      '11. P3-listSessions message_count 与时间线可见条数（不含 tool_result）严格相等（=3）',
      sessAfter[0]?.message_count === visibleNoTool && visibleNoTool === 3,
      `message_count=${sessAfter[0]?.message_count} visibleNoTool=${visibleNoTool}`,
    );
  }

  // ================================================================ 12. P3-旧归档段超出 200 条仍可按需拉取 + before 翻页 + read=0 不回写游标
  console.log('--- 12. P3-旧归档段超出 200 条按需拉取 + before 翻页 + read=0 不回写游标 ---');
  {
    const chatArch = (
      await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({ kind: 'group', title: 'v1131-archived-page', members: [agA.id], rules: { safe_mode: true } }),
      })
    ).body;
    const oldSid = (await api(`/api/chats/${chatArch.id}/sessions`)).body[0].id;
    const newSess = (await api(`/api/chats/${chatArch.id}/sessions`, { method: 'POST', body: '{}' })).body.session;
    const newSid = newSess.id;

    withDb((db) => {
      const ins = db.prepare(
        `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
         VALUES (?,?,?,?,'user','user:june','text','done',0,NULL,?,NULL,?,0)`,
      );
      const t = Date.now();
      let seq = 0;
      for (let i = 1; i <= 10; i++) {
        seq++;
        ins.run(`01OLD${String(i).padStart(21, '0')}`, chatArch.id, oldSid, seq, JSON.stringify({ text: `旧段_${i}` }), t + seq);
      }
      for (let i = 1; i <= 210; i++) {
        seq++;
        ins.run(`01NEW${String(i).padStart(21, '0')}`, chatArch.id, newSid, seq, JSON.stringify({ text: `新段_${i}` }), t + seq);
      }
    });

    // 先显式标已读，把游标推到新段最新 seq（220；v1.22.5 起 GET /messages 纯只读不写游标）
    await api(`/api/chats/${chatArch.id}/read`, { method: 'POST' });
    const cursorBefore = withDb(
      (db) => db.prepare("SELECT last_read_seq FROM cursors WHERE chat_id = ? AND member_id = 'user:june'").get(chatArch.id)?.last_read_seq,
    );

    const page1 = (await api(`/api/chats/${chatArch.id}/messages?session=${oldSid}&limit=5&read=0`)).body;
    const minSeq1 = Math.min(...page1.messages.map((m) => m.seq));
    const page2 = (await api(`/api/chats/${chatArch.id}/messages?session=${oldSid}&limit=5&before=${minSeq1}&read=0`)).body;
    const minSeq2 = Math.min(...page2.messages.map((m) => m.seq));
    const page3 = (await api(`/api/chats/${chatArch.id}/messages?session=${oldSid}&limit=5&before=${minSeq2}&read=0`)).body;

    const allIds = new Set([...page1.messages, ...page2.messages, ...page3.messages].map((m) => m.id));
    const allInOld = [...page1.messages, ...page2.messages].every((m) => m.sessionId === oldSid);
    const cursorAfter = withDb(
      (db) => db.prepare("SELECT last_read_seq FROM cursors WHERE chat_id = ? AND member_id = 'user:june'").get(chatArch.id)?.last_read_seq,
    );

    ok(
      '12. P3-旧归档段超出 200 条仍可用 ?session&limit=5&read=0 + before 翻页取回全部 10 条，hasMore 正确且已读游标不回退',
      page1.messages.length === 5 &&
        page1.hasMore === true &&
        page2.messages.length === 5 &&
        page3.messages.length === 0 &&
        page3.hasMore === false &&
        allIds.size === 10 &&
        allInOld &&
        cursorBefore === 220 &&
        cursorAfter === cursorBefore,
      `p1=${page1.messages.length}/${page1.hasMore} p2=${page2.messages.length} p3=${page3.messages.length}/${page3.hasMore} uniq=${allIds.size} cursor=${cursorBefore}->${cursorAfter}`,
    );
  }

  // ================================================================ 13. P3-前端按需拉取、在途 WS 护栏、停旧段发消息切回、WS 隔离与计数统一
  console.log('--- 13. P3-前端按需拉取、在途 WS 护栏、停旧段发消息切回、WS 隔离与计数统一 ---');
  {
    const apiSrc = readFile('apps/web/src/lib/api.ts');
    const storeSrc = readFile('apps/web/src/lib/store.ts');
    const barSrc = readFile('apps/web/src/components/SessionBar.tsx');
    const listSrc = readFile('apps/web/src/components/MessageList.tsx');

    ok(
      '13a. P3-api.ts 与 store.ts 具备 fetchMessagesForView / messagesReqId / inFlightWsMsgs / loadMoreMessages / read: 0 / 停旧段发消息切回 / handleWs 分段隔离',
      apiSrc.includes("if (opts.read === 0) qs.set('read', '0')") &&
        storeSrc.includes('async function fetchMessagesForView') &&
        storeSrc.includes('messagesReqId') &&
        storeSrc.includes('inFlightWsMsgs') &&
        storeSrc.includes('async loadMoreMessages()') &&
        storeSrc.includes('read: 0') &&
        storeSrc.includes('switchToLanded') &&
        storeSrc.includes('sessionFilter: { sessionId: landed }') &&
        storeSrc.includes('matchesView') &&
        storeSrc.includes('countedWsMsgIds'),
      '',
    );
    ok(
      '13b. P3-SessionBar.tsx 顶部按钮与下拉项同源 message_count 及 totalAll，MessageList.tsx 渲染加载更早消息按钮',
      barSrc.includes("if (msg.kind === 'tool_result') continue;") &&
        barSrc.includes('current.message_count ?? counts.get(current.id) ?? 0') &&
        barSrc.includes('totalAll') &&
        listSrc.includes('messagesHasMore') &&
        listSrc.includes('loadMoreMessages') &&
        listSrc.includes('加载更早消息'),
      '',
    );
  }

  // ================================================================ 14. P4-气泡时间格式化
  console.log('--- 14. P4-气泡时间格式化 ---');
  {
    const bubbleSrc = readFile('apps/web/src/components/MessageBubble.tsx');
    const cssSrc = readFile('apps/web/src/components/MessageBubble.module.css');
    const { fmtClock, fmtFullTime } = await import('../apps/web/src/lib/messageTime.ts');
    const { toMarkdown } = await import('../apps/web/src/lib/messageActions.ts');

    const sampleTs = new Date(2026, 0, 5, 3, 4, 9).getTime();
    const earlierTs = new Date(2026, 0, 4, 23, 58, 0).getTime();
    const tMain = fmtClock(sampleTs);
    const tFull = fmtFullTime(sampleTs);
    const mdOut = toMarkdown({ senderKind: 'user', createdAt: sampleTs, body: { text: 'hello' } }, '测试员');
    const mdAgent = toMarkdown(
      { senderKind: 'agent', createdAt: earlierTs, completedAt: sampleTs, body: { text: 'hello' } },
      '测试员',
    );
    const timeCssBlock = cssSrc.slice(cssSrc.indexOf('.time {'), cssSrc.indexOf('.time {') + 160);

    ok(
      '14. P4-v1.17.3 新口径：fmtClock 输出 HH:MM:SS（03:04:09），fmtFullTime 输出 YYYY-MM-DD HH:MM:SS（2026-01-05 03:04:09，含年份）供 title/悬停；旧的 fmtHoverTime 无年份格式已移除；.time 含 white-space: nowrap；复制 Markdown 仍 YYYY-MM-DD HH:MM 且 agent 用 displayedAt(completedAt)',
      tMain === '03:04:09' &&
        tFull === '2026-01-05 03:04:09' &&
        tFull.includes('2026') &&
        bubbleSrc.includes('fmtFullTime') &&
        !bubbleSrc.includes('fmtHoverTime') &&
        timeCssBlock.includes('white-space: nowrap') &&
        timeCssBlock.includes('font-variant-numeric: tabular-nums') &&
        mdOut.includes('2026-01-05 03:04') &&
        !mdOut.includes('03:04:09') &&
        mdAgent.includes('2026-01-05 03:04') &&
        !mdAgent.includes('2026-01-04 23:58'),
      JSON.stringify({ tMain, tFull, mdOut, mdAgent: mdAgent.split('\n')[0] }),
    );
  }
} finally {
  if (srv?.child) {
    try {
      srv.child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await sleep(350);
  }
  for (const s of [fakeOai, fakeGemini, fakeAnthropic]) {
    if (s) {
      try {
        s.close();
      } catch {
        /* ignore */
      }
    }
  }
  try {
    if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
