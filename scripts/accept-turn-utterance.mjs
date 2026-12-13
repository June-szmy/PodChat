// v0.21.17 验收 · 多轮工具时「中途说的话」不再被抹掉
//
// 这一套来自六月 11-26 的实测 + 三人评审（第 3 轮）：
//   现象：模型「我先看看」→ 调 read_file → 「这是我的判断」
//         用户看到两句，库里只有后一句。
//   上游：docs/design/PLAN-20261128-中途说的话被抹掉-修复方案.md
//        + docs/reviews/REVIEW-20261128-修复方案-三人意见.md
//
// 验六层（缺一层就会「改对了但没接线」或「改出新回归」）：
//   A. 累加本身（段数 / 顺序 / 分隔符）
//   B. 占位与 `[pass]` 不进正文
//   C. `[pass]` 判据（★ 三人都指到我原稿写反了 —— 先 pass 后说话，合并后会误判成 pass）
//   D. 异常 / 中止出口也要合并（千问的 A 条）
//   E. 三态判据不再误判（说过话就不是 noop）
//   F. 源码闸（两条回灌路径共用同一个累加点；合并点在 catch 之后）
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-turn-utterance.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { turnSource } from './lib/source.mjs'; // ★ v1.9.4 R2a：turn 拆成目录后读整棵树
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'utterance-data');
const PORT = await freePort(14960);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}),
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
const listMsgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=200&read=0`).then((r) => r.body.messages ?? []);
async function idle(chatId, timeout = 45000) {
  const t0 = Date.now();
  await sleep(400);
  while (Date.now() - t0 < timeout) {
    const list = await listMsgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(200);
  }
  return null;
}

console.log('\n=== v0.21.17 验收：中途说的话不再被抹掉 ===\n');
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({
    name: '说话测',
    handle: uniqueHandle('utt'),
    persona: '测试用。',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  }),
});
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body.id;
ok('建 agent + 私聊', !!ag.body?.id && !!chatId, chatId);

/** 塞 mock 脚本（全局队列，按调用顺序取）——注意门控关掉了，不会多吃一条 */
async function script(list) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of list) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
/** 发一句，等这一轮跑完，返回 agent 的正文消息 */
async function say(text) {
  const before = new Set((await listMsgs(chatId)).map((m) => m.id));
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  const list = (await idle(chatId)) ?? [];
  const fresh = list.filter((m) => m.senderKind === 'agent' && !before.has(m.id));
  return { list, msg: fresh.filter((m) => m.kind === 'text').pop() ?? fresh.pop() };
}

/**
 * ★ 用 `write_file` 而不是 `list_dir`：`list_dir {}` 在空工作区里可能回 not_found（ok=false），
 *   那样「工具成功 → noop_with_trace」的阴性对照就变成 empty_completion，假红。
 *   `write_file` 会顺手把 `self/` 建出来，必然 ok。
 */
const TOOL = { name: 'write_file', args: { path: 'self/utt-probe.md', text: 'hi' } };

// ================================================================ A 累加
console.log('--- A 累加：说话 → 调工具 → 再说 ---');
await script([
  { text: '【第一跳】我先看看目录', toolCall: TOOL },
  { text: '【第二跳】看完了，结论是这样' },
]);
let r = await say('看看目录');
const body = String(r.msg?.body?.text ?? '');
ok('★★ 两段都在正文里', body.includes('【第一跳】') && body.includes('【第二跳】'), `${body.length} 字`);
ok('★ 顺序正确（先说的在前）', body.indexOf('【第一跳】') < body.indexOf('【第二跳】'), '');
ok('★ 段间是空行（不是一个空串粘起来）', body.includes('【第一跳】我先看看目录\n\n【第二跳】'), JSON.stringify(body.slice(0, 60)));
ok('★ 状态仍是 done、三态没被误判', r.msg?.status === 'done' && !r.msg?.body?.turn_outcome, `${r.msg?.status} / ${r.msg?.body?.turn_outcome}`);

console.log('--- A2 阴性对照：只有一段时不许冒出多余空行 ---');
await script([{ text: '一句话说完' }]);
r = await say('就一句');
const one = String(r.msg?.body?.text ?? '');
ok('单段正文不带空行', one === '一句话说完' && !one.includes('\n\n'), JSON.stringify(one));

// ================================================================ B 占位与 [pass]
console.log('--- B 占位 / [pass] 不进正文 ---');
await script([{ text: '', toolCall: TOOL }, { text: '只有结论' }]);
r = await say('只调工具');
const noPlaceholder = String(r.msg?.body?.text ?? '');
ok('★ 正文里没有「（我调用了工具…）」占位', noPlaceholder === '只有结论', JSON.stringify(noPlaceholder));

// ================================================================ C [pass] 判据
console.log('--- C [pass]：三处语义 ---');
await script([{ text: '我先说一句', toolCall: TOOL }, { pass: true }]);
r = await say('说一句再 pass');
const sp = String(r.msg?.body?.text ?? '');
ok('★ 先说话再 [pass] → 不判 pass（说过话了）', r.msg?.body?.turn_outcome !== 'pass' && !!sp, `${r.msg?.body?.turn_outcome} / ${JSON.stringify(sp)}`);
ok('★★ 正文里不许露出 [pass] 字面量（猫猫那条）', !/\[pass\]/i.test(sp), JSON.stringify(sp));

/**
 * ★★ 这条是**回归测试**：合并之后如果还用 `startsWithPass(text)` 判 pass，
 *    「先 [pass] → 调工具 → 再说真话」会因为正文以 `[pass]` 开头而被整轮吞掉（判成 pass）。
 *    小克和千问各自独立抓到我原稿这里写反了。
 */
await script([{ text: '[pass]', toolCall: TOOL }, { text: '这才是真话' }]);
r = await say('先 pass 再说话');
ok(
  '★★ 先 [pass] 后说话 → 不判 pass、真话不被吞（回归）',
  r.msg?.body?.turn_outcome !== 'pass' && String(r.msg?.body?.text ?? '').includes('这才是真话'),
  `${r.msg?.body?.turn_outcome} / ${JSON.stringify(String(r.msg?.body?.text ?? '').slice(0, 40))}`,
);

await script([{ pass: true }]);
r = await say('直接 pass');
/**
 * ★ pass 的那条消息**不会出现在列表里**（`visibleMessages` 默认 `excludePass`），
 *   所以「拿不到 agent 消息」本身就是「这轮被判成 pass」的证据 ——
 *   真空回复（empty_completion）会落一条带 trace 的可见消息，不会消失。
 */
ok('★ 纯 [pass] → 仍判 pass（列表里看不到这条，老行为不变）', !r.msg, `拿到 ${r.msg ? '一条' : '零条'} agent 消息`);

// ================================================================ D 异常出口
console.log('--- D 断流：说过的话也要落库 ---');
await script([{ text: '【断前】我先说一句', toolCall: TOOL }, { error: { code: 'STREAM', message: 'upstream boom' } }]);
r = await say('断流测试');
const cut = String(r.msg?.body?.text ?? '');
ok('★ 断流后正文保留了断前那句', cut.includes('【断前】'), JSON.stringify(cut.slice(0, 40)));
ok('★ 状态是 error', r.msg?.status === 'error', String(r.msg?.status));
ok('★ body.error.chars 数到那句（>0，不再是 0）', Number(r.msg?.body?.error?.chars ?? 0) >= 4, String(r.msg?.body?.error?.chars));

// ================================================================ E 三态
console.log('--- E 三态：说过话就不是 noop ---');
await script([{ text: '', toolCall: TOOL }, { text: '' }, { text: '' }]);
r = await say('全程不说话只调工具');
ok(
  '★ 真没说话 + 工具成功 → 仍是 noop_with_trace（阴性对照）',
  r.msg?.body?.turn_outcome === 'noop_with_trace',
  String(r.msg?.body?.turn_outcome),
);

// ================================================================ E2 进索引
console.log('--- E2 中途那句话要能被搜到（FTS 读的就是 body.text）---');
await script([{ text: '喙嘴鲸的呼吸孔在头顶', toolCall: TOOL }, { text: '结论见上' }]);
r = await say('搜到才算数');
const hit = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('呼吸孔')}`);
ok('★ 中途那句话进了搜索索引', (hit.body?.hits ?? []).length > 0, `${(hit.body?.hits ?? []).length} 条命中`);

// ================================================================ F 源码闸
console.log('--- F 源码闸 ---');
const turnSrc = turnSource();
const codeOnly = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const code = codeOnly(turnSrc);
/**
 * ★ 别用 `indexOf('try {')` 判「声明在 try 之前」—— 这个文件前面还有别的 `try {`，
 *   那样写第一次就假红了。要验的真实性质是两条：
 *     ① 声明在使用之前；
 *     ② 合并点在 `catch` **之后**（异常/中止出口也要合并）。
 */
ok(
  '有 spoken 累加器，且声明在累加点之前',
  /const spoken: string\[\] = \[\]/.test(code) && code.indexOf('const spoken') < code.indexOf('spoken.push(text.trim())'),
);
ok('★ 累加点覆盖两条回灌路径（在 if/else 汇合之后、clear 之前）', (code.match(/spoken\.push\(text\.trim\(\)\)/g) ?? []).length >= 2);
ok('★★ 合并点在 catch 之后（断流/中止也要合并）', code.indexOf('} catch (e)') > 0 && code.indexOf('} catch (e)') < code.indexOf("join('\\n\\n')"));
ok('★★ 合并点用空行连接', code.includes("join('\\n\\n')"));
ok('★ pass 判据带 spoken 为空的条件（防新引入的误判）', /spoken\.length === 0 && passLast/.test(code));
ok('★ 重试路径不累加（400 请求级拒绝，一个字都没收到）', !/maxTokensLimit[\s\S]{0,400}spoken\.push/.test(code));

const passed = results.filter(Boolean).length;
console.log(`\n中途说的话：${passed}/${results.length} 通过`);

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(passed === results.length ? 0 : 1);
