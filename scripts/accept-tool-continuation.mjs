// v0.14.8 验收 · 工具跑完却只给思考（正文空）时的有界催答
//
// 线上原案（2026-11-22 17:42，qwen4-max）：web_search + web_fetch 都成功、结果也回灌了，
// 模型产出 1704 字 reasoning、0 字正文 → 落成 noop_with_trace，用户看到「这轮没说话」，
// 以为「调用完工具就中断了」。
//
// 规则：
//   · 本轮**跑过工具**、正文为空 → 追加一条「请直接给正文」的系统提示，**只催一次**
//   · 催了还空 → 维持三态（noop_with_trace），trace 里写明「已催过一次」
//   · 普通空回复（没跑工具）**不自动重试** —— 那是故障，留给用户手动「重试」
//
// 用法：npx tsx scripts/accept-tool-continuation.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'continuation-data');
const PORT = await freePort(14830);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push(!!cond);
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
async function ready(timeout = 40000) {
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
const msgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=100&read=0`).then((r) => r.body.messages ?? []);
async function waitTurn(chatId, roundToken) {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const list = await msgs(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    if (!busy) {
      const mine = list.filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
      if (mine.length) return { turn: mine[mine.length - 1], list };
    }
    await sleep(150);
  }
  return { turn: null, list: await msgs(chatId) };
}

fs.rmSync(DATA, { recursive: true, force: true });
console.log('\n=== v0.14.8 验收：工具跑完后的空正文自愈 ===\n');

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '断续鸟', handle: uniqueHandle('cont'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body.id;

/** 塞一份 mock 脚本队列（按调用顺序消费） */
async function enqueue(scripts) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of scripts) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
async function sendAndWait(text, scripts) {
  await enqueue(scripts);
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return waitTurn(chatId, r.body.roundToken);
}

const TOOL_SCRIPT = { toolCall: { name: 'memory_search', args: { query: '不存在的东西' } }, text: '我查一下。' };
/**
 * ★★ v0.21.17：**这一跳一个字都不说**、只调工具的脚本。
 *
 *   以前这套验收用 `TOOL_SCRIPT` 测「催了还空」—— 那时候「我查一下。」会被抹掉，
 *   所以第一跳说了话也等于没说。现在那句话会留在正文里（这正是这一轮修的东西），
 *   想测「工具跑完真的没正文」必须**换一个不说话的脚本**，否则测的是别的东西。
 */
const TOOL_SILENT = { toolCall: { name: 'memory_search', args: { query: '不存在的东西' } }, text: '' };

// ================================================================ ① 工具 → 空 → 正文
console.log('--- ① 工具跑完只给思考 → 催一次，拿到正文 ---');
{
  const ANSWER = '广州未来三天：多云转阵雨，25~31℃。';
  const { turn, list } = await sendAndWait('查一下广州天气', [TOOL_SCRIPT, { text: '', reasoning: '我先想想广州天气…' }, { text: ANSWER }]);
  /**
   * ★★ v0.21.17 改写：以前断言「正文**等于** ANSWER」—— 那等于把「工具前那句被抹掉」写成预期。
   *   现在正文是「我查一下。\n\n<ANSWER>」（两句都在）。这条改成断言「催出来的答案在里面」+
   *   「前面那句也在」，反而比原来更强：它同时钉住了这一轮修的行为。
   */
  ok(
    '最终有正文（催出来的答案在里面）',
    !!turn && turn.status === 'done' && String(turn.body?.text ?? '').includes(ANSWER) && String(turn.body?.text ?? '').startsWith('我查一下。'),
    JSON.stringify(String(turn?.body?.text ?? '').slice(0, 60)),
  );
  ok('★★ 留了自愈痕迹 self_healed=empty_after_tools', turn?.body?.self_healed === 'empty_after_tools', String(turn?.body?.self_healed ?? '（没有）'));
  ok('不是 mock 回声（说明没有第 4 次调用）', !String(turn?.body?.text ?? '').includes('mock 回声'), '');
  ok('工具结果消息仍然在', list.some((m) => m.kind === 'tool_result' && m.senderId === ag.body.id), '');
}

// ================================================================ ② 工具 → 空 → 又空
console.log('\n--- ② 催了还是空 → 维持 noop_with_trace，但痕迹写明「催过」 ---');
{
  // ★ v0.21.17：改用**不说话**的工具脚本 —— 想测「催了还空」，第一跳就不能有正文
  const { turn } = await sendAndWait('再查一次', [TOOL_SILENT, { text: '', reasoning: '我在想怎么答…' }, { text: '', reasoning: '还是没想好' }]);
  ok('仍然没正文（不假装成功）', !!turn && String(turn.body?.text ?? '') === '', JSON.stringify(String(turn?.body?.text ?? '').slice(0, 20)));
  ok('outcome = noop_with_trace（工具成功、无正文）', turn?.body?.turn_outcome === 'noop_with_trace', String(turn?.body?.turn_outcome ?? '（没有）'));
  ok('★★ trace 写明「已催过一次」', String(turn?.body?.trace ?? '').includes('已催过一次'), String(turn?.body?.trace ?? '').slice(0, 60));
  ok('self_healed 仍然留痕（好排查）', turn?.body?.self_healed === 'empty_after_tools', '');
}

// ================================================================ ③ 没有工具的空回复：不自动重试
console.log('\n--- ③ 普通空回复（没跑工具）不自动重试 ---');
{
  const { turn } = await sendAndWait('随便说点', [{ text: '' }]);
  ok('（阴性对照）没正文时是 empty_completion', turn?.body?.turn_outcome === 'empty_completion', String(turn?.body?.turn_outcome ?? '（没有）'));
  ok('（阴性对照）没有 self_healed（没催）', !turn?.body?.self_healed, String(turn?.body?.self_healed ?? ''));
}

// ================================================================ ④ 工具 → 正文：不多催
console.log('\n--- ④ 工具后正常给正文 → 不催（不多花一次调用）---');
{
  const { turn } = await sendAndWait('正常走一遍', [TOOL_SCRIPT, { text: '正常答案。' }]);
  // ★ v0.21.17：正文是「我查一下。\n\n正常答案。」（两句都在），断言改成「答案在里面 + 前面那句也在」
  ok(
    '正常答案在里面（且没把前面那句抹掉）',
    String(turn?.body?.text ?? '').includes('正常答案。') && String(turn?.body?.text ?? '').startsWith('我查一下。'),
    JSON.stringify(String(turn?.body?.text ?? '')),
  );
  ok('没有 self_healed（没触发催答）', !turn?.body?.self_healed, String(turn?.body?.self_healed ?? ''));
}

// ================================================================ ⑤ 工具后真空正文：现在也催（2026-11-25 翻转）
console.log('\n--- ⑤ 工具后真空正文（连思考都没有）→ **现在也会催**（v0.21.9 之后翻转的断言）---');
{
  /**
   * ★★ 2026-11-25 **故意翻转这条断言**（旧：不催 → 新：也催）。
   *
   *   旧行为：`if (toolRound > 0 && !text.trim() && reasoning.trim().length > 0 && …)`
   *     —— 那个 `reasoning` 条件把**不返回 `reasoning_content` 的模型全挡掉了**
   *     （deepseek 这类），它们「读完文件一个字不说」永远催不到，直接落 `noop_with_trace`。
   *     52 那边 seq 66 的实证就是这个形状。
   *
   *   新行为：去掉 `reasoning` 条件，但补两个边界 ——
   *     ① 只调了 `send_sticker` / `send_file`（有可见产出、打算收工）时不催；
   *     ② 提示文案改成中性（不再说「你只输出了思考过程」，对非思考模型是假话）。
   *
   *   ★ 为什么不会「把真空回复伪装成自愈」：`emptyNudges < 1` 仍然只催一次；
   *     催了还空 → 照样落三态判据，`self_healed` / `trace` 都留痕。
   *
   *   ★ 剧本因此要**给两步空**：只给一步的话，催促那一次会落到 mock 的 echo，
   *     正文非空 → 这一轮变正常轮，测不到「催了还空」。
   */
  const { turn } = await sendAndWait('再试一次', [TOOL_SILENT, { text: '' }, { text: '' }]);
  ok('（翻转后）noop_with_trace（工具成功、无正文）', turn?.body?.turn_outcome === 'noop_with_trace', String(turn?.body?.turn_outcome ?? '（没有）'));
  ok(
    '★★（翻转后）真空正文**也会**催一次（self_healed 留痕）—— 旧行为是「非思考模型永远催不到」',
    turn?.body?.self_healed === 'empty_after_tools',
    String(turn?.body?.self_healed ?? ''),
  );
}

// ================================================================ ⑤b v0.22：已删工具的旧调用
console.log('\n--- ⑤b v0.22：老 persona 还在喊 send_sticker → unknown tool，不算可见产出，仍然要催 ---');
{
  /**
   * ★★ v0.22 把 `send_sticker` 删了（表情改成正文里写 `[标签]`）。
   *   这里守的是**旧人格 / 旧 rules 的兼容路径**：某个群的 persona 还写着「用 send_sticker」，
   *   模型就会调一个已经不存在的工具 →
   *     ① 落到 `runMemoryTool` 的默认分支，回一条 `未知工具 / unknown tool` 的观察（不 400、不炸轮）；
   *     ② 它**失败** → 不算可见产出 → 该催正文（催一次，`emptyNudges` 仍然只催一次）。
   *
   *   （原来这条测的是「只发了表情、没正文就不催」。内联之后这个形状不存在了：
   *     写 `[标签]` 就是非空正文。`send_file` 那一半的「可见产出不催」还在文件那套里守着。）
   */
  const STICKER_SCRIPT = { toolCall: { name: 'send_sticker', args: { label: '点头' } }, text: '' };
  const { turn, list } = await sendAndWait('点个头就行', [STICKER_SCRIPT, { text: '' }, { text: '' }]);
  ok('★ 没有表情消息（工具已经不存在，不会凭空发图）', !list.some((m) => m.kind === 'sticker'), '');
  ok(
    '★★ 失败的工具不算可见产出 → 仍然催了一次（self_healed 有痕，别把旧人格静默饿死）',
    turn?.body?.self_healed === 'empty_after_tools',
    String(turn?.body?.self_healed ?? '（没有）'),
  );
  ok('★ 催了还空 → empty_completion（失败工具，不是「不想说话」）', turn?.body?.turn_outcome === 'empty_completion', String(turn?.body?.turn_outcome ?? ''));
  ok('★ 失败观察里点了工具名（模型能自己改口）', String(turn?.body?.trace ?? '').includes('send_sticker'), String(turn?.body?.trace ?? '').slice(0, 60));
}
// ================================================================ 收尾
child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n工具后续：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
