// v0.15.1 验收 · 「被截断」必须看得见
//
// 线上原案（2026-11-22 22:20，小克私聊）：连续三轮 tokens_out 正好 8192（供应商输出上限，
// 不是我们请求的 524288），tool_call 的 arguments JSON 断在半截 → JSON.parse 失败 →
// 以前静默降级成 `{}` → write_file 报「路径为空。**要读文件**就给 self/xxx.md」→
// 模型以为是自己的错，原样重试三次，用户只看到一句误导性的错。
//
// 这一套盯四件事：
//   ① finish_reason='length' 要落进 body.truncated（以前 adapter 带出来了，turn.ts 直接丢掉）
//   ② 空正文 + 截断 → trace 说「截断」，不是「模型返回了空内容」
//   ③ 参数不是合法 JSON → **不执行**工具，回模型一条能自救的提示，并在 body.bad_args 留痕
//   ④ 阴性对照：正常结束不许出现 truncated / bad_args（判据不能宽到人人中）
//
// 用法：npx tsx scripts/accept-truncation.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';
import { turnSource } from './lib/source.mjs'; // ★ v1.9.4 R2a：turn 拆成目录后读整棵树

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'truncation-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14833);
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
      /* not up yet */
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
console.log('\n=== v0.15.1 验收：截断可见 + 坏参数不静默 ===\n');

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
  body: JSON.stringify({ name: '截断鸟', handle: uniqueHandle('trunc'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body.id;
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body.id;

async function enqueue(scripts) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of scripts) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}
async function sendAndWait(text, scripts) {
  await enqueue(scripts);
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return waitTurn(chatId, r.body.roundToken);
}

// ================================================================ ① 有正文但被截断
console.log('--- ① 正文吐到一半撞上限 → body.truncated 记下来，正文照样保留 ---');
{
  const HALF = '这个方案我写到一半，后面被截断了。';
  const { turn } = await sendAndWait('写点东西', [{ text: HALF, finishReason: 'length' }]);
  ok('正文保留（截断不等于丢内容）', String(turn?.body?.text ?? '') === HALF, JSON.stringify(String(turn?.body?.text ?? '').slice(0, 30)));
  ok('★★ body.truncated 存在（以前 adapter 带出来、turn.ts 直接丢了）', !!turn?.body?.truncated, JSON.stringify(turn?.body?.truncated ?? null));
  ok('truncated.finish 记的是供应商原文 length', turn?.body?.truncated?.finish === 'length', String(turn?.body?.truncated?.finish ?? ''));
  ok('truncated.text_chars 有数（能看出断在多长）', Number(turn?.body?.truncated?.text_chars ?? 0) > 0, String(turn?.body?.truncated?.text_chars ?? ''));
  ok('（阴性）有正文时不算 empty_completion', turn?.body?.turn_outcome !== 'empty_completion', String(turn?.body?.turn_outcome ?? '无'));
}

// ================================================================ ② 空正文 + 截断
console.log('\n--- ② 空正文 + 截断 → trace 必须说「截断」，不能让用户以为模型不想说 ---');
{
  const { turn } = await sendAndWait('再来一次', [{ text: '', finishReason: 'length' }]);
  ok('还是判 empty_completion（确实没产出）', turn?.body?.turn_outcome === 'empty_completion', String(turn?.body?.turn_outcome ?? ''));
  ok('★★ trace 里写明「截断」', /截断/.test(String(turn?.body?.trace ?? '')), String(turn?.body?.trace ?? '').slice(0, 70));
  ok('★★ trace 不再是那句「模型返回了空内容」', !/模型返回了空内容/.test(String(turn?.body?.trace ?? '')), String(turn?.body?.trace ?? '').slice(0, 70));
  ok('truncated 也落了（空正文那种最容易被当成故障）', turn?.body?.truncated?.finish === 'length', String(turn?.body?.truncated?.finish ?? ''));
}

// ================================================================ ③ 半截 JSON 的工具参数
console.log('\n--- ③ 参数不是合法 JSON → 不执行、回一条能自救的提示 ---');
{
  const HALF_ARGS = '{"path":"self/reviews/x.md","content":"我写到一半就'; // 故意断掉
  const { turn, list } = await sendAndWait('把评审写成文件', [
    { toolCallRaw: { name: 'write_file', argsText: HALF_ARGS }, text: '我写个文件。', finishReason: 'length' },
    { text: '好，我改成直接在气泡里回答。' },
  ]);
  const toolMsg = [...list].reverse().find((m) => m.kind === 'tool_result');
  /**
   * ★★★ v1.3.0：列表里的 `toolResult` 只剩 `{name, ok}`（省 82% 体积），
   *   详细载荷（含 `result.code`）改走详情接口。
   */
  const toolDetail = toolMsg?.id ? await api(`/api/messages/${toolMsg.id}?full=1&chatId=${chatId}`) : null;
  const payload = (toolDetail?.body?.message?.body?.toolResult ?? [])[0] ?? {};
  ok('工具结果里 code=bad_arguments', payload?.result?.code === 'bad_arguments', JSON.stringify(payload?.result ?? {}).slice(0, 90));
  ok('★★ 没执行（失败原因不再是误导性的「路径为空」）', !/路径为空/.test(String(toolMsg?.body?.text ?? '')), String(toolMsg?.body?.text ?? '').slice(0, 60));
  ok('body.bad_args 留痕（哪个工具、参数多长）', Array.isArray(turn?.body?.bad_args) && turn.body.bad_args[0]?.name === 'write_file', JSON.stringify(turn?.body?.bad_args ?? null));
  ok('truncated.broke_tool_args = true（把两个现象串起来）', turn?.body?.truncated?.broke_tool_args === true, JSON.stringify(turn?.body?.truncated ?? null));
  ok('模型收到提示后还能继续答（不是整轮报废）', String(turn?.body?.text ?? '').includes('气泡'), JSON.stringify(String(turn?.body?.text ?? '').slice(0, 30)));
  ok(
    '★★ 结论里给了「拆成两三次写」这种自救指令（模型照着这句才有救，不是只回一个 code）',
    /拆成两三次|截断/.test(JSON.stringify(payload?.result ?? {})),
    JSON.stringify(payload?.result ?? {}).slice(0, 120),
  );
  ok('文件真的没落盘', !fs.existsSync(path.join(DATA, 'files', 'agents', agentId, 'reviews', 'x.md')), '');
}

// ================================================================ ④ 正常结束的阴性对照
console.log('\n--- ④ （阴性对照）正常结束不该出现 truncated / bad_args ---');
{
  const { turn } = await sendAndWait('正常说一句', [{ text: '一切正常。' }]);
  ok('正文正常', turn?.body?.text === '一切正常。', JSON.stringify(turn?.body?.text ?? ''));
  ok('没有 truncated 字段', !turn?.body?.truncated, JSON.stringify(turn?.body?.truncated ?? null));
  ok('没有 bad_args 字段', !turn?.body?.bad_args, JSON.stringify(turn?.body?.bad_args ?? null));
}

// ================================================================ ⑤ 工具正常时不许被误伤
console.log('\n--- ⑤ （阴性对照）合法工具参数照常执行 ---');
{
  const { turn, list } = await sendAndWait('存一条记忆', [
    { toolCall: { name: 'memory_search', args: { query: '不存在' } }, text: '我查一下。' },
    { text: '查完了，没有相关记忆。' },
  ]);
  // ★ 取**这一轮**的工具结果，不是全聊天里第一条（以前取 list.find 会拿到上一段的旧记录，假红）
  const toolMsg = [...list].reverse().find((m) => m.kind === 'tool_result');
  // ★ v1.3.0：列表里 `toolResult` 只剩 {name, ok}，`result` 要走详情
  const toolDetail2 = toolMsg?.id ? await api(`/api/messages/${toolMsg.id}?full=1&chatId=${chatId}`) : null;
  const payloadFull = (toolDetail2?.body?.message?.body?.toolResult ?? [])[0] ?? {};
  const payload = (toolMsg?.body?.toolResult ?? [])[0] ?? {};
  ok('工具真的执行了（ok=true）', payload?.ok === true, JSON.stringify(payload).slice(0, 80));
  ok('没有 bad_arguments', payloadFull?.result?.code !== 'bad_arguments', '');
  ok('没有 truncated', !turn?.body?.truncated, '');
}

// ================================================================ ⑥ 报错文案
console.log('\n--- ⑥ 写入空路径的文案改对了（以前教人去读文件）---');
{
  const { splitVirtualPath } = await import('../apps/server/src/core/files.ts');
  const r = splitVirtualPath('');
  ok('空路径仍然拒绝（invalid_path）', r?.code === 'invalid_path', JSON.stringify(r).slice(0, 80));
  ok('★★ 文案说的是「要给 path」而不是「要读文件」', /path/.test(String(r?.error)) && !/要读文件/.test(String(r?.error)), String(r?.error ?? ''));
  ok('文案带了个能照抄的完整例子（path）', /self\/.*\.md/.test(String(r?.error)), String(r?.error ?? ''));
}

// ================================================================ ⑦ 接线：后端写了，界面得真的用
console.log('\n--- ⑦ 接线断言（「后端支持」≠「用户能看见」）---');
{
  const bubble = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
  ok('气泡读了 body.truncated', /body\?\.truncated/.test(bubble), '');
  ok('气泡读了 body.bad_args', /body\?\.bad_args/.test(bubble), '');
  ok('气泡上写的是「截断」两个字（不是只有一个 ⚠ 图标）', /截断/.test(bubble), '');
  const turnSrc = turnSource();
  ok('turn.ts 真的接了 finishReason（不是只改了类型）', /chunk\.finishReason/.test(turnSrc) && /TRUNCATED_FINISH/.test(turnSrc), '');
  ok('turn.ts 不再用 safeJson 兜工具参数（旧路径已断）', !/args:\s*safeJson\(/.test(turnSrc), '');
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
console.log(`\n截断：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
