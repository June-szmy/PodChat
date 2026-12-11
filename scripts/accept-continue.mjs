// v0.21.5 验收 · 长回复折叠口径 + 断流可见 + 手动续写
//
// 起因（2026-11-24 交接里登记的两条真 bug）：
//   ① 「长回复被截成 300 字」不是 UI 取舍，是**数据坏了**：
//      turn 结束后把 body.text 换成「前 300 字 + （全文 N 字，已存为 path）」，
//      于是 L1 上下文 / 摘要 / FTS / 导出全都吃到残句 —— 模型下一轮以为自己说到一半。
//   ② 断流（`STREAM terminated`）在界面上和「一个字都没出来」长得一样：
//      库里有 6 条 error，其中三条已经吐了 155~315 token，用户看到的只有「生成失败」。
//
// 验什么（阳性 + 阴性 + 能失败）：
//   · 长回复：body.text 是**全文**、body.trimmed 只说折叠、**只发一张文件卡片**
//   · ★★ 它到底看到了什么：下一轮 prompt 里是第 800 句（不是 300 字残句）
//   · 断流：body.error 落库（code/message/chars/partial），零输出与说到一半分得开
//   · 续写：可续 / 不可续（正常结束、零输出）两个方向 + 次数上限
//   · 续写真跑到模型：假端点收到的 prompt 里有【续写】+ 断点尾巴，且没让它从头重写
//   · 估费：服务端 estimateContinueTokens 与前端 continuecost.ts **同输入同输出**
//   · 接线断言：气泡有「续写」按钮、store 调了 api.continueMessage、路由在
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts/accept-continue.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前
import { serverRoutes } from './lib/source.mjs'; // ★ v1.9.2：路由拆成目录后读整棵树

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { freePortPair } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'continue-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
fs.rmSync(DATA, { recursive: true, force: true });

const [PORT, FAKE] = await freePortPair();
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n=== v0.21.5 验收：长回复折叠 / 断流可见 / 手册续写 ===\n');

// ================================================================ 假端点
const acts = [];
const prompts = [];
function sse(res, o) {
  res.write(`data: ${JSON.stringify(o)}\n\n`);
}
function chatReply(res, act) {
  if (act.type === 'text') {
    for (const p of String(act.text ?? '好').match(/[\s\S]{1,8}/g) ?? ['']) sse(res, { model: 'fake', choices: [{ index: 0, delta: { content: p } }] });
    sse(res, { model: 'fake', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: 'fake', choices: [], usage: { prompt_tokens: 200, completion_tokens: 10 } });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (act.type === 'cut') {
    /**
     * ★ 模拟上游掐流：先**真的把半截正文发出去**，再把 socket 掐掉（不发 [DONE]）。
     *   这正是 2026-11-24 凌晨那 6 条 `STREAM terminated` 的形状。
     *
     *   ★ 踩过的坑：第一版是 `for(…) sse(…); res.destroy()` —— 全在同一个 tick 里，
     *     连接可能在写出任何内容之前就被销毁，adapter 拿到的是 `NETWORK fetch failed`
     *     （连响应头都没收到），于是「已吐 40 字」这条断言假红。
     *     现在显式 flushHeaders + 隔一小会儿再掐，让数据真的落到对端。
     */
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.flushHeaders?.();
    for (const p of String(act.text ?? '').match(/[\s\S]{1,8}/g) ?? []) sse(res, { model: 'fake', choices: [{ index: 0, delta: { content: p } }] });
    setTimeout(() => res.destroy(), 80);
    return;
  }
  if (act.type === 'http500') {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'upstream boom' } }));
    return;
  }
}
const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fake-gpt' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    try {
      prompts.push(JSON.parse(raw));
    } catch {
      prompts.push({});
    }
    chatReply(res, acts.shift() ?? { type: 'text', text: '好' });
  });
});

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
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
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}
async function ready(timeout = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}
const msgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=200&read=0`).then((r) => r.body.messages ?? []);
async function idle(chatId, timeout = 45000) {
  const t0 = Date.now();
  await sleep(400);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(200);
  }
  return null;
}

await new Promise((r) => fake.listen(FAKE, '127.0.0.1', r));
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  fake.close();
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const prov = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE}`, api_key: 'sk-x' }) });
const ag = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '续写员', handle: uniqueHandle('cont'), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }) });
const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
const chatId = chat.body.id;
const agentId = ag.body.id;

const send = async (text, plan = []) => {
  acts.length = 0;
  acts.push(...plan);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return (await idle(chatId)) ?? [];
};

// ================================================================ ① 长回复折叠
console.log('--- ① 长回复：正文是全文，折叠只是显示 ---');
const longReply = Array.from({ length: 800 }, (_, i) => `这是第 ${i + 1} 句，凑长度用的话。`).join('');
let list = await send('给我写长一点', [{ type: 'text', text: longReply }]);
const longMsg = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
ok('★★ body.text 是全文（不是 300 字残句）', String(longMsg?.body?.text ?? '').length >= longReply.length, `${String(longMsg?.body?.text ?? '').length} / ${longReply.length} 字`);
ok('★★ body.trimmed 只说折叠参数', longMsg?.body?.trimmed?.charsKept === 300 && longMsg?.body?.trimmed?.chars > 3000 && !!longMsg?.body?.trimmed?.filePath, JSON.stringify(longMsg?.body?.trimmed ?? null));
ok('★ 正文里没有「已存为」占位（那是给人看的）', !String(longMsg?.body?.text ?? '').includes('已存为'), '');
ok('★ 只发了一张文件卡片（不许重复发）', list.filter((m) => m.kind === 'file').length === 1, `${list.filter((m) => m.kind === 'file').length} 张`);

// ★★ 「库里是全文」≠「模型看到了全文」—— 必须看它真的收到了什么
list = await send('接着说一句', [{ type: 'text', text: '好' }]);
const pFull = prompts[prompts.length - 1] ?? {};
const pFullTxt = (pFull.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ 下一轮 L1 里是第 800 句（模型真的看到了全文）', pFullTxt.includes('这是第 800 句'), pFullTxt.includes('这是第 800 句') ? '有结尾' : '（没有）');
ok('★ L1 里没有「（全文 N 字，已存为…）」这种给机器看的占位', !pFullTxt.includes('已存为'), '');

// 阴性对照：**短回复不该有 trimmed**（不然「折叠」就成了人人都有）
list = await send('说一句短的', [{ type: 'text', text: '短' }]);
const shortMsg = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
ok('★ 阴性：短回复不带 body.trimmed', !shortMsg?.body?.trimmed, JSON.stringify(shortMsg?.body?.trimmed ?? null));

// ================================================================ ② 断流可见
console.log('\n--- ② 断流：已吐的半截要留下，「断在第 N 字」要落库 ---');
const partial = '这一段会说到一半就被上游掐断，用来验证断流可见性。'.repeat(6);
list = await send('写点东西然后断掉', [{ type: 'cut', text: partial }]);
const cutMsg = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
ok('★ 断流的消息状态是 error', cutMsg?.status === 'error', `${cutMsg?.status}`);
ok('★★ 已经吐出来的字一条没丢', String(cutMsg?.body?.text ?? '').length > 0 && partial.includes(String(cutMsg?.body?.text ?? '').slice(0, 20)), `${String(cutMsg?.body?.text ?? '').length} 字`);
ok('★★ body.error 落库（code / message / chars / partial）', !!cutMsg?.body?.error?.code && cutMsg?.body?.error?.chars === String(cutMsg?.body?.text ?? '').length && cutMsg?.body?.error?.partial === true, JSON.stringify(cutMsg?.body?.error ?? null).slice(0, 160));

// 零输出的失败（HTTP 500）—— 必须和「说到一半」分得开
list = await send('这次直接 500', [{ type: 'http500' }]);
const zeroMsg = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
const zeroFallback = list.filter((m) => m.senderKind === 'agent' && String(m.body?.text ?? '').includes('生成失败')).pop();
const zeroTarget = zeroMsg ?? zeroFallback;
ok('★ 零输出失败：body.error.chars === 0（不叫 partial）', (zeroTarget?.body?.error?.chars ?? -1) === 0 && !zeroTarget?.body?.error?.partial, JSON.stringify(zeroTarget?.body?.error ?? null).slice(0, 160));

// ================================================================ ③ 手动续写
console.log('\n--- ③ 续写：只对「说到一半」开放 ---');
// 阴性 1：正常结束的回复不许续
const badCont = await api(`/api/messages/${shortMsg?.id}/continue`, { method: 'POST' });
ok('★ 阴性：正常结束的回复续写被拒（400 not_continuable）', badCont.status === 400 && badCont.body?.reason === 'not_continuable', `${badCont.status} ${badCont.body?.reason ?? ''}`);
// 阴性 2：零输出的失败也不许续（该点重试）
const zeroCont = await api(`/api/messages/${zeroTarget?.id}/continue`, { method: 'POST' });
ok('★ 阴性：零输出的失败续写被拒（让它去点重试）', zeroCont.status === 400, `${zeroCont.status} ${zeroCont.body?.error ?? ''}`);
// 阳性：断在半路 → 允许，并且回执带估费
const contRes = await api(`/api/messages/${cutMsg?.id}/continue`, { method: 'POST' });
ok('★★ 断在半路的可以续写', contRes.status === 200 && contRes.body?.ok === true, `${contRes.status} ${JSON.stringify(contRes.body).slice(0, 120)}`);
ok('★ 回执带了 est_tokens（按钮上标「约再花多少」）', Number(contRes.body?.est_tokens) > 0, String(contRes.body?.est_tokens));
const contId = contRes.body?.newMsgId;

// ★★ 续写到底喂了什么给模型（这是「验能失败」的关键：只断言回执 ok 会被「模型这次听话」骗过）
acts.length = 0;
acts.push({ type: 'text', text: '（接着写完的部分）' });
await idle(chatId);
const pCont = prompts[prompts.length - 1] ?? {};
const pContTxt = (pCont.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ prompt 里有【续写】指令（不是普通重跑）', pContTxt.includes('【续写】'), pContTxt.includes('【续写】') ? '有' : '（没有）');
ok('★★ 明确要求「别重复已说过的内容」', pContTxt.includes('不要重复已经说过的任何内容'), '');
ok('★★ 贴了断点前的尾巴（模型接得上）', pContTxt.includes(partial.slice(-80)), '');
ok('★ 续写产出的是一条新消息（不动原回复）', !!contId && contId !== cutMsg?.id, `${contId ?? '-'}`);
const afterCut = (await msgs(chatId)).find((m) => m.id === cutMsg?.id);
ok('★ 被续写那条留了指针 continued_by，正文没被改', afterCut?.body?.continued_by === contId && String(afterCut?.body?.text ?? '').length > 0, `${afterCut?.body?.continued_by ?? '-'}`);

// 次数上限：同一个 round 试满 3 次之后是 429
acts.length = 0;
acts.push({ type: 'cut', text: '再断一次' });
await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再来' }) });
await idle(chatId);
const cut2 = (await msgs(chatId)).filter((m) => m.status === 'error').pop();
let lastStatus = 0;
for (let i = 0; i < 4; i++) {
  const r = await api(`/api/messages/${cut2?.id}/continue`, { method: 'POST' });
  lastStatus = r.status;
  if (r.status !== 200) break;
  await idle(chatId);
}
ok('★ 同一轮试满 3 次后回 429（不是无限续）', lastStatus === 429, `${lastStatus}`);

// ================================================================ ④ 估费两处实现不漂
console.log('\n--- ④ 估费：服务端一份、前端一份，必须给同一个数 ---');
const { estimateContinueTokens: serverEst } = await import('../apps/server/src/core/orchestrator.ts');
const webEst = await import('../apps/web/src/lib/continuecost.ts');
const cases = [
  { text: '短句', tokensIn: null },
  { text: '中文'.repeat(500), tokensIn: null },
  { text: 'abc def '.repeat(300), tokensIn: 12345 },
  { text: '', tokensIn: 99 },
];
let same = true;
for (const c of cases) {
  const a = serverEst({ text: c.text, tokensIn: c.tokensIn });
  const b = webEst.estimateContinueTokens({ text: c.text, tokensIn: c.tokensIn });
  if (a !== b) {
    same = false;
    console.log(`  [diff] ${JSON.stringify(c)} → server=${a} web=${b}`);
  }
}
ok('★★ 两处估费函数同输入同输出（不漂）', same, '');
ok('★ 前端格式化成「约 x.xk tokens」', /约 .*(k )?tokens/.test(webEst.formatTokenEstimate(23400)), webEst.formatTokenEstimate(23400));

// ================================================================ ⑤ 接线断言
console.log('\n--- ⑤ 接线：路由在 / 前端真调了 / 气泡真画了 ---');
const routes = serverRoutes();
ok('★ 路由 POST /api/messages/:id/continue 存在', routes.includes("'/api/messages/:id/continue'"), '');
const bubble = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
ok('★★ 气泡上有「续写」按钮（且带估费）', bubble.includes('续写 · {formatTokenEstimate(est)}'), '');
ok('★ 气泡不再只说「生成失败」', !/\{?isError && \(?\s*<div className=\{styles\.errorBox\}>\s*生成失败/.test(bubble), '');
ok('★★ 气泡按「第 N 字后断开」说话', bubble.includes('上游在第 ${done} 字后断开'), '');
ok('★★ 前端也剥掉了「（生成失败：…）」占位（和服务端同一口径）', bubble.includes('（生成失败：'), '');
const store = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/store.ts'), 'utf8');
ok('★ store 的 continueMessage 真调了 api（不是空实现）', /continueMessage[\s\S]{0,200}api\.continueMessage/.test(store), '');
ok('★ 折叠判定用的是 body.trimmed（不是把正文截了）', bubble.includes('msg.body.trimmed') && bubble.includes('shownText'), '');

// ================================================================ 收尾
fake.close();
srv.child.kill('SIGTERM');
await sleep(400);

const pass = results.filter((r) => r.pass).length;
const failedNames = results.filter((r) => !r.pass).map((r) => r.name);
if (failedNames.length) {
  console.log('\n未通过：');
  for (const n of failedNames) console.log(`  - ${n}`);
}
console.log(`\n续写：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
