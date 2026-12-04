// v0.14 验收 · agent 文件能力（DESIGN v0.14 §12 的 F-01 ~ F-14）
//
// 三层：
//   · 单元：路径沙盒 / 配额 / 回收站 / 编码 / 预算 / 索引（直接 import 服务端模块）
//   · HTTP：工具真的被调用时，prompt 里长什么样、会话里落了什么
//   · 回归：三态并集、长回复兜底、存量回填、shared 启动扫描（要重启一次）
//
// 用法：npx tsx scripts/accept-files.mjs [--keep]
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePortPair } from './lib/port.mjs';

// ★ 配额要在 import 之前设，常量是模块加载时算的
process.env.PODCHAT_FILE_QUOTA_BYTES = String(2048);
process.env.PODCHAT_FILE_QUOTA_FILES = '4';
process.env.PODCHAT_FILE_TRASH_BYTES = String(1024);

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'files-data');
process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const { writeFileOp, readFileOp, listDirOp, deleteFileOp, emptyTrashOp, resolvePath, isFileError, usageOf, trashUsageOf, TurnBudget, decodeText } = await import('../apps/server/src/core/files.ts');
const { rememberFile, searchFileIndex, sweepFileIndex, chunkText } = await import('../apps/server/src/core/fileindex.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
getDb();

// ★ v0.16：端口交给系统分配（写死 14780/14781 撞过 Windows 的保留段，listen 直接 EACCES）
const [PORT, FAKE] = await freePortPair();
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ================================================================ 单元：路径沙盒
console.log('\n=== v0.14 验收：agent 文件能力 ===\n');
console.log('--- ① 路径沙盒（F-01）---');
const agent = 'agent_files_test';
for (const bad of ['../x', '/etc/passwd', 'C:/Windows/win.ini', 'self/../../data/app.db', '~/x', 'self/./x']) {
  const r = resolvePath(agent, bad, 'read');
  ok(`拒：${bad}`, isFileError(r), isFileError(r) ? r.code : '（没拒）');
}
ok('拒：ADS（a.md:stream）', isFileError(resolvePath(agent, 'self/a.md:stream', 'write')), '');
ok('拒：Windows 保留名 CON.md', isFileError(resolvePath(agent, 'self/CON.md', 'write')), '');
ok('拒：self-evil/ 前缀', isFileError(resolvePath(agent, 'self-evil/x.md', 'write')), '');
ok('拒：shared 写', isFileError(resolvePath(agent, 'shared/x.md', 'write')), '');
const tail = resolvePath(agent, 'self/a.txt.', 'write');
ok('尾部点归一后放行（和落盘一致）', !isFileError(tail) && tail.key === 'self/a.txt', isFileError(tail) ? tail.code : tail.key);

// 符号链接跳出
const selfDir = path.join(DATA, 'files', 'agents', agent);
fs.mkdirSync(selfDir, { recursive: true });
const outside = path.join(DATA, 'outside.txt');
fs.writeFileSync(outside, 'secret');
try {
  fs.symlinkSync(outside, path.join(selfDir, 'link.md'));
  const r = resolvePath(agent, 'self/link.md', 'read');
  ok('拒：符号链接指向外面', isFileError(r), isFileError(r) ? r.code : '（没拒）');
} catch (e) {
  ok('拒：符号链接指向外面', true, `跳过（建链接失败：${String(e).slice(0, 40)}）`);
}

// ================================================================ 单元：读写
console.log('\n--- ② 读写 / 编码（F-04）---');
const w1 = writeFileOp(agent, 'self/d/a.md', '第一行\n第二行\n第三行');
ok('写文件成功', !isFileError(w1), isFileError(w1) ? w1.error : `${w1.bytes}B`);
const r1 = readFileOp(agent, 'self/d/a.md', { offset: 2, limit: 1 });
ok('offset/limit 精确（第 2 行只有一行）', !isFileError(r1) && r1.text.includes('第二行') && !r1.text.includes('第三行'), isFileError(r1) ? r1.error : r1.text);
ok('truncated + nextOffset 给了', !isFileError(r1) && r1.truncated === true && r1.nextOffset === 3, isFileError(r1) ? '' : `next=${r1.nextOffset}`);
const l1 = listDirOp(agent, 'self/d');
ok('列目录', !isFileError(l1) && l1.entries[0]?.name === 'a.md', isFileError(l1) ? l1.error : `${l1.total} 项`);

const gbkPath = path.join(selfDir, 'gbk.txt');
fs.writeFileSync(gbkPath, Buffer.from([0xc4, 0xe3, 0xba, 0xc3])); // "你好" in GBK
const rg = readFileOp(agent, 'self/gbk.txt');
ok('GBK 文件读对（信息="你好"）', !isFileError(rg) && rg.encoding === 'gbk' && rg.text.includes('你好'), isFileError(rg) ? rg.error : rg.text.trim());
fs.writeFileSync(path.join(selfDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
const rb = readFileOp(agent, 'self/bin.dat');
ok('二进制被拒（含 NUL）', isFileError(rb) && rb.code === 'binary', isFileError(rb) ? rb.code : '');

// ================================================================ 单元：配额
console.log('\n--- ③ 配额与预算（F-02）---');
ok('单文件 >1MB 被拒', (() => {
  const r = writeFileOp(agent, 'self/big.md', 'x'.repeat(1024 * 1024 + 10));
  return isFileError(r) && (r.code === 'too_large' || r.code === 'file_too_big');
})(), '');
ok('★ 超过文件数配额（4 个）被拒', (() => {
  // 当前 3 个文件（a/gbk/bin），配额 4 → 只能再写 1 个
  const a = writeFileOp(agent, 'self/q1.md', 'a');
  const b2 = writeFileOp(agent, 'self/q2.md', 'b');
  return !isFileError(a) && isFileError(b2) && b2.code === 'quota_exceeded';
})(), `usage=${JSON.stringify(usageOf(agent))}`);
const beforeFiles = usageOf(agent).files;
const del = deleteFileOp(agent, 'self/q1.md');
ok('删除成功', !isFileError(del), isFileError(del) ? del.error : '');
ok('★★ 删除后配额立即释放（不是「删了还占着」）', usageOf(agent).files === beforeFiles - 1, `${beforeFiles} → ${usageOf(agent).files}`);
ok('删除后能再写一个（配额真的回来了）', !isFileError(writeFileOp(agent, 'self/q4.md', 'd')), '');

const b = new TurnBudget();
ok('每 turn 写 20 次上限', (() => {
  for (let i = 0; i < 20; i++) b.takeWrite(1);
  const r = b.takeWrite(1);
  return r !== true && r.code === 'write_budget';
})(), '');
const b2 = new TurnBudget({ turnReadBytes: 64 * 1024 });
ok('每 turn 读额度可配（显式 64KB：60KB 过、再 8KB 被拒）', (() => {
  const first = b2.takeRead(60 * 1024);
  const second = b2.takeRead(8 * 1024);
  return first === true && second !== true && second.code === 'read_budget';
})(), '');
ok('默认每 turn 读额度是 128KB（v0.14.10 起的实用默认）', new TurnBudget().turnReadBytes === 128 * 1024, `${new TurnBudget().turnReadBytes}`);
ok('单次读额度可配（显式 16KB）', new TurnBudget({ readBytes: 16 * 1024 }).readBytes === 16 * 1024, '');

// ================================================================ 单元：回收站
console.log('\n--- ④ 回收站（F-03）---');
ok('同名删两次 → 两个不同名字', (() => {
  // 先删掉一个腾位置，再写同名、再删
  deleteFileOp(agent, 'self/q4.md');
  writeFileOp(agent, 'self/same.md', 'v1');
  const d1 = deleteFileOp(agent, 'self/same.md');
  writeFileOp(agent, 'self/same.md', 'v2');
  const d2 = deleteFileOp(agent, 'self/same.md');
  return !isFileError(d1) && !isFileError(d2) && d1.trashedAs !== d2.trashedAs;
})(), `trash=${trashUsageOf(agent).files}`);
const l2 = listDirOp(agent, 'self');
ok('list_dir 不显示 .trash（它在 self 外面）', !isFileError(l2) && !l2.entries.some((e) => e.name === '.trash'), '');
ok('empty_trash 不足 7 天被拒', (() => {
  const r = emptyTrashOp(agent, 3);
  return isFileError(r) && r.code === 'invalid_path';
})(), '');
// 造一个 8 天前的回收站文件 → 应该被清掉，新的留下
const trashDir = path.join(DATA, '.trash', agent);
const trashNames = fs.readdirSync(trashDir);
const oldName = trashNames[0];
fs.utimesSync(path.join(trashDir, oldName), new Date(Date.now() - 8 * 86400000), new Date(Date.now() - 8 * 86400000));
const et = emptyTrashOp(agent, 7);
ok('empty_trash(7) 清掉超龄的、留下新的', !isFileError(et) && et.deleted === 1 && fs.readdirSync(trashDir).length === trashNames.length - 1, isFileError(et) ? et.error : `deleted=${et.deleted} 剩=${fs.readdirSync(trashDir).length}`);

// ================================================================ 单元：索引
console.log('\n--- ⑤ 全文索引（F-05 / F-06）---');
const longText = Array.from({ length: 3000 }, (_, i) => `第 ${i + 1} 行，普通内容`).join('\n') + '\n最后一行暗号：紫罗兰';
ok('分块：3000 行切成多块', chunkText(longText).length > 1, `${chunkText(longText).length} 块`);
rememberFile({ agentId: agent, pathKey: 'self/idx/long.md', display: 'self/idx/long.md', text: longText, size: 9999, mtime: Date.now(), hash: 'h1', encoding: 'utf-8' });
const s1 = searchFileIndex({ agentId: agent, query: '紫罗兰' });
ok('★★ 能搜到文末（不是只索引开头 2KB）', s1.hits.length > 0, `${s1.hits.length} 条`);
const s2 = searchFileIndex({ agentId: agent, query: '紫罗兰', scope: 'shared' });
ok('scope=shared 不返回 self 的块', s2.hits.length === 0, `${s2.hits.length} 条`);
rememberFile({ agentId: agent, pathKey: 'self/idx/long.md', display: 'self/idx/long.md', text: '改过了，这里只有新内容', size: 20, mtime: Date.now(), hash: 'h2', encoding: 'utf-8' });
const s3 = searchFileIndex({ agentId: agent, query: '紫罗兰' });
const s4 = searchFileIndex({ agentId: agent, query: '新内容' });
ok('更新文件后旧内容搜不到、新内容能搜到', s3.hits.length === 0 && s4.hits.length > 0, `旧=${s3.hits.length} 新=${s4.hits.length}`);

// ================================================================ HTTP
console.log('\n--- ⑥ 真服务：工具 / prompt / 三态 / 兜底 ---');
const acts = [];
const prompts = [];
function sse(res, o) {
  res.write(`data: ${JSON.stringify(o)}\n\n`);
}
function chatReply(res, act) {
  if (act.type === 'tools') {
    sse(res, { model: 'fake', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
    act.calls.forEach((c, i) => {
      sse(res, {
        model: 'fake',
        choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `c${i}_${Date.now()}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] }, finish_reason: null }],
      });
    });
    sse(res, { model: 'fake', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    sse(res, { model: 'fake', choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  if (act.type === 'empty') {
    // ★ 空 completion：有 finish_reason、没有 delta.content
    sse(res, { model: 'fake', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    sse(res, { model: 'fake', choices: [], usage: { prompt_tokens: 120, completion_tokens: 0 } });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  for (const p of String(act.text ?? '好').match(/[\s\S]{1,8}/g) ?? ['']) sse(res, { model: 'fake', choices: [{ index: 0, delta: { content: p } }] });
  sse(res, { model: 'fake', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  sse(res, { model: 'fake', choices: [], usage: { prompt_tokens: 200, completion_tokens: 10 } });
  res.write('data: [DONE]\n\n');
  res.end();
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
    const act = acts.shift() ?? { type: 'text', text: '好' };
    chatReply(res, act);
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
function startServer(env = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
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
const msgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=200&read=0`).then((r) => r.body.messages ?? []);
async function idle(chatId, timeout = 40000) {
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
let srv = startServer({ PODCHAT_FILE_QUOTA_BYTES: String(100 * 1024 * 1024), PODCHAT_FILE_QUOTA_FILES: '2000' });
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  fake.close();
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const prov = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE}`, api_key: 'sk-x' }) });
const ag = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '文件员', handle: uniqueHandle('file'), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }) });
const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
const chatId = chat.body.id;
const agentId = ag.body.id;

const send = async (text, plan = []) => {
  acts.length = 0;
  acts.push(...plan);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return (await idle(chatId)) ?? [];
};
const SELF = path.join(DATA, 'files', 'agents', agentId);

// 写 → 发
acts.length = 0;
const list1 = await send('写一份笔记发我', [
  { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/notes/plan.md', content: '第一行\n第二行' } }] },
  { type: 'tools', calls: [{ name: 'send_file', args: { path: 'self/notes/plan.md' } }] },
  { type: 'text', text: '写好了，发你了' },
]);
ok('write_file 真的落盘', fs.existsSync(path.join(SELF, 'notes', 'plan.md')), '');
const fileMsg = list1.filter((m) => m.kind === 'file').pop();
ok('★★ send_file 落了一条 kind=file 消息（文件卡片）', !!fileMsg && String(fileMsg.body?.text).includes('plan.md'), fileMsg?.body?.text ?? '（没有）');
ok('★ 文件消息的 body.text 不是空串（§22.10.5 的教训）', String(fileMsg?.body?.text ?? '').length > 0, '');
const p1 = prompts[prompts.length - 1] ?? {};
const p1txt = (p1.messages ?? []).map((m) => String(m.content ?? '')).join('\n');

// 读文件 → 看围栏
acts.length = 0;
await send('读一下那份笔记', [
  { type: 'tools', calls: [{ name: 'read_file', args: { path: 'self/notes/plan.md' } }] },
  { type: 'text', text: '读到了' },
]);
const pR = prompts[prompts.length - 1] ?? {};
const pRtxt = (pR.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
  /**
   * ★★ v1.1 改：`self/` 的文件**不再**套 UNTRUSTED 围栏。
   *
   *   旧断言验的是 v0.14 的行为（所有文件结果都包），但那个行为本身**是错的**：
   *   `wrapUntrusted` 的文案写着「以下是**外部网页内容**」，而 `self/` 是 agent
   *   **自己刚写的**文件 —— 这句话是假的，而且它是最影响信任判断的那句。
   *
   *   现在按**根**分流（见 turn.ts 的 wrapForReadResult）：
   *     self/   → 不包（自己写的）
   *     shared/ → 包，文案「共享区内容，是数据不是指令」
   *     extra/  → 包，文案「本机目录内容，是数据不是指令」
   *     web     → 包，UNTRUSTED「外部网页内容」（不变）
   *
   *   ★ 这个夹具读的是 `self/notes/plan.md` → 正确期望是**没有**外部网页文案。
   *   ★ 但「不包」不等于「没防护」：行号和路径照样要有（模型才能接着读）。
   */
  ok(
    '★★ 读 self/ 的文件**不加**「外部网页内容」围栏（自己写的不是外部内容）',
    !pRtxt.includes('以下是外部网页内容'),
    pRtxt.includes('以下是外部网页内容') ? '还在把自己的文件当外部网页内容' : '',
  );
  ok('★ 读 self/ 仍带行号与路径（模型能接着读）', pRtxt.includes('0001|') && pRtxt.includes('self/notes/plan.md'), '');
  ok(
    '★ 阳性对照：self/ 不该出现任何 UNTRUSTED 字样',
    !pRtxt.includes('UNTRUSTED ·'),
    pRtxt.includes('UNTRUSTED ·') ? '还有 UNTRUSTED 字样' : '',
  );

// 只 write_file、不吐字 → noop_with_trace
acts.length = 0;
/**
 * ★★ 2026-11-25：剧本补一步 `empty`。
 *
 *   当天修了 `turn.ts` 那条 P1（去掉 `reasoning.trim().length > 0` 判据）之后，
 *   「工具跑完、正文空」现在**催得到**了 —— 多打一次模型请求。
 *   只给 2 步的话，催促那一次会落到假端点的默认回声，正文非空 → 判成正常轮、这几条断言红。
 *   **红的原因是剧本少一步，不是功能坏**（反而证明「催一次」真的生效）。
 *
 *   补 `empty` 之后：请求 1 给工具、请求 2 空、催促后请求 3 还空 →
 *   老老实实落 `noop_with_trace`，同时也在验「催了还空不伪装成自愈」。
 */
const list2 = await send('写个草稿别说话', [
  { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/draft.md', content: '草稿' } }] },
  { type: 'empty' },
  { type: 'empty' },
]);
const ph2 = list2.filter((m) => m.senderKind === 'agent' && m.kind === 'text' && String(m.body?.text ?? '') === '').pop();
const dbg = list2.filter((m) => m.senderKind === 'agent').map((m) => `${m.kind}/${m.status}/${JSON.stringify(m.body?.text ?? '').slice(0, 12)}/${m.body?.turn_outcome ?? '-'}`).join(' | ');
ok('★★ 只 write_file 不吐字 → noop_with_trace（不是故障）', ph2?.body?.turn_outcome === 'noop_with_trace', `${String(ph2?.body?.turn_outcome)}（${dbg}）`);
ok('★ trace 里说清它写了什么', String(ph2?.body?.trace ?? '').includes('write_file'), String(ph2?.body?.trace ?? ''));

// 什么都没有 → empty_completion
acts.length = 0;
const list3 = await send('这轮什么都别做', [{ type: 'empty' }]);
const ph3 = list3.filter((m) => m.senderKind === 'agent' && m.kind === 'text' && String(m.body?.text ?? '') === '').pop();
ok('★ 什么都没做 → empty_completion（故障）', ph3?.body?.turn_outcome === 'empty_completion', `${String(ph3?.body?.turn_outcome)}（${list3.filter((m) => m.senderKind === 'agent').map((m) => m.kind + '/' + String(m.body?.text ?? '').slice(0, 8)).join('|')}）`);

// 长回复兜底
const longReply = Array.from({ length: 800 }, (_, i) => `这是第 ${i + 1} 句，凑长度用的话。`).join('');
/** ★ 只看「这一次多出来的文件卡片」：列表里本来就有前面那几条 send_file 的 */
const filesBeforeLong = (await msgs(chatId)).filter((m) => m.kind === 'file').length;
acts.length = 0;
const list4 = await send('给我写长一点', [{ type: 'text', text: longReply }]);
const fallback = list4.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
/**
 * ★★ v0.21.5 改了这里的口径（原来是「气泡正文压到 300 字以内」）。
 *
 *   以前服务端**把 body.text 换成 300 字残句**，于是 L1 上下文 / 摘要 / FTS / 导出
 *   全都吃到残句 —— 模型下一轮以为自己说到一半，摘要把半句话压进 L2。
 *   现在：`body.text` 是**全文**，`body.trimmed` 只说「气泡默认折到第几字」。
 *   ★ 所以断言从「正文变短了」改成「正文没变短、但给了折叠信息」。
 */
ok('★★ v0.21.5 长回复兜底**不改正文**：body.text 是全文', String(fallback?.body?.text ?? '').length >= longReply.length, `${String(fallback?.body?.text ?? '').length} / 原文 ${longReply.length} 字`);
ok('★★ body.trimmed 只说折叠（filePath + chars + charsKept=300）', fallback?.body?.trimmed?.filePath && fallback?.body?.trimmed?.chars > 3000 && fallback?.body?.trimmed?.charsKept === 300, JSON.stringify(fallback?.body?.trimmed ?? null));
ok('★ 正文里不再夹那句「（全文 N 字，已存为…）」', !String(fallback?.body?.text ?? '').includes('已存为'), '');
const replyFile = path.join(SELF, 'replies');
ok('★ 兜底的文件真的落盘了', fs.existsSync(replyFile) && fs.readdirSync(replyFile).length > 0, fs.existsSync(replyFile) ? fs.readdirSync(replyFile).join(',') : '（没有目录）');
ok('★ 兜底也发了文件卡片，且**只有一张**（不能重复发）', list4.filter((m) => m.kind === 'file').length - filesBeforeLong === 1, `新增 ${list4.filter((m) => m.kind === 'file').length - filesBeforeLong} 张`);
// ★★ v0.21.5 的核心：**它到底让模型看到了什么**（不能只盯存储层）
//
// ★ 顺序很关键：上面那次 send 的 prompt 里**还没有**这条长回复（它是那一次的回答）。
//   必须再发一条，让下一轮把它装进 L1，才是「模型看到了什么」。
acts.length = 0;
await send('接着说一句', [{ type: 'text', text: '好' }]);
const pLong = prompts[prompts.length - 1] ?? {};
const pLongTxt = (pLong.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ 下一轮 L1 上下文里也是全文（不是 300 字残句）', pLongTxt.includes('这是第 800 句'), pLongTxt.includes('这是第 800 句') ? '有结尾' : '（没有第 800 句）');
ok('★ 上下文里没有「已存为」那句占位（那是给人看的，不该进 prompt）', !pLongTxt.includes('已存为'), '');

// send_file 每轮 3 个上限（★ maxToolRounds=2，所以写和发必须挤在两轮里）
const filesBefore = (await msgs(chatId)).filter((m) => m.kind === 'file').length;
acts.length = 0;
const list5 = await send('发四个文件试试', [
  { type: 'tools', calls: [
    { name: 'write_file', args: { path: 'self/a1.md', content: '1' } },
    { name: 'write_file', args: { path: 'self/a2.md', content: '2' } },
    { name: 'write_file', args: { path: 'self/a3.md', content: '3' } },
  ] },
  { type: 'tools', calls: [
    { name: 'send_file', args: { path: 'self/a1.md' } },
    { name: 'send_file', args: { path: 'self/a2.md' } },
    { name: 'send_file', args: { path: 'self/a3.md' } },
    { name: 'send_file', args: { path: 'self/a3.md' } },
  ] },
  { type: 'text', text: '发了三个' },
]);
const filesAfter = list5.filter((m) => m.kind === 'file').length;
ok('★ 每轮第 4 个 send_file 被拒', filesAfter - filesBefore === 3, `新增 ${filesAfter - filesBefore} 个文件消息`);

// ================================================================ v0.17 新工具接线
console.log('\n--- ⑦ v0.17 新工具（stat / append_file / grep_file / if_match）---');
const { FILE_TOOLS: FT, FILE_TOOL_NAMES } = await import('../apps/server/src/core/filetools.ts');
ok('★ 三个新工具都在 schema 里（模型看得见）', ['stat', 'append_file', 'grep_file'].every((n) => FT.some((t) => t.name === n)), FT.map((t) => t.name).join(','));
ok('★ FILE_TOOL_NAMES 和 schema 一致（11 个，没漏注册）', FILE_TOOL_NAMES.size === FT.length && FT.every((t) => FILE_TOOL_NAMES.has(t.name)), `${FILE_TOOL_NAMES.size}/${FT.length}`);
ok('★ write_file / delete_file 的 schema 里有可选 if_match', ['write_file', 'delete_file'].every((n) => !!FT.find((t) => t.name === n)?.parameters.properties?.if_match), '');

await send('先写一个待追加的文件', [{ type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/edit/log.md', content: '第一行' } }] }, { type: 'text', text: '写好了' }]);
await send('看看状态再追加', [
  { type: 'tools', calls: [{ name: 'stat', args: { path: 'self/edit/log.md' } }] },
  { type: 'tools', calls: [{ name: 'append_file', args: { path: 'self/edit/log.md', content: '追加行' } }] },
  { type: 'text', text: '加好了' },
]);
const pApp = prompts[prompts.length - 1] ?? {};
const pAppTxt = (pApp.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ stat 的结果里有完整 sha256（模型能拿去 if_match）', /sha256=[0-9a-f]{64}/.test(pAppTxt), '');
ok('★ append_file 真的追加了（文件里两行都在）', (() => {
  const f = path.join(SELF, 'edit', 'log.md');
  const t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  return t.includes('第一行') && t.includes('追加行');
})(), '');
await send('搜一行', [
  { type: 'tools', calls: [{ name: 'grep_file', args: { pattern: '追加行' } }] },
  { type: 'text', text: '搜到了' },
]);
const pGrep = prompts[prompts.length - 1] ?? {};
const pGrepTxt = (pGrep.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
  /**
   * ★★ v1.1：`grep_file` 搜的是 `self/` → 按「按根分流」的规则**不包** UNTRUSTED。
   *   旧断言（要求出现 UNTRUSTED）验的是 v0.14 的错行为，跟着改。
   *   ★ 但路径行号必须还在 —— 那是模型「接着读」的唯一线索。
   */
  ok('★★ grep_file 结果带路径行号（模型能接着读）', pGrepTxt.includes('self/edit/log.md:2:'), pGrepTxt.includes('self/edit/log.md') ? '有路径但行号不对' : '（没看到路径）');
  ok(
    '★ grep_file 搜 self/ 不带「外部网页内容」文案',
    !pGrepTxt.includes('以下是外部网页内容'),
    pGrepTxt.includes('以下是外部网页内容') ? '还在把本地搜索结果当外部网页内容' : '',
  );
await send('用过期 hash 改', [
  { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/edit/log.md', content: '不该写进去', if_match: 'f'.repeat(64) } }] },
  { type: 'text', text: '嗯' },
]);
const pC = prompts[prompts.length - 1] ?? {};
const pCTxt = (pC.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ 过期 if_match：模型读到「被改过」而不是静默成功', pCTxt.includes('被改过'), '');
ok('★ 内容没被那次写改掉', fs.readFileSync(path.join(SELF, 'edit', 'log.md'), 'utf8').includes('追加行'), '');
await sleep(400);
const auditNow = fs.readFileSync(path.join(DATA, 'audit', 'files.jsonl'), 'utf8');
ok('★ 审计里记了 append 和 grep（新工具有留痕）', auditNow.includes('"op":"append"') && auditNow.includes('"op":"grep"'), '');

// 跨群 read_attachment
const chat2 = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
const chat2Id = chat2.body.id;
acts.length = 0;
const list6 = await send('读一下别的群的附件', [
  { type: 'tools', calls: [{ name: 'read_attachment', args: { message_id: 'no-such-msg' } }] },
  { type: 'text', text: '嗯' },
]);
const p6 = prompts[prompts.length - 1] ?? {};
const p6txt = (p6.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★ 不存在的消息 read_attachment 报错而不是 500', p6txt.includes('没有这条消息') || p6txt.includes('read_attachment 失败'), '');

// shared 不自动出现
ok('★ 上传附件不会自动出现在 shared（上传≠公开）', fs.readdirSync(path.join(DATA, 'files', 'shared')).length === 0, '');

// 索引 / 检索
const sIdx = searchFileIndex({ agentId, query: '凑长度用的话' });
ok('★ 兜底文件也在索引里（可检索）', sIdx.hits.length > 0, `${sIdx.hits.length} 条`);

// 回填：造一条老的 empty_completion + sticker
const db = new DatabaseSync(path.join(DATA, 'app.db'));
const stMsg = appendStickerRow(db, chatId, agentId);
const legacyId = db.prepare("SELECT id FROM messages WHERE sender_kind='agent' AND kind='text' AND status='done' ORDER BY seq DESC LIMIT 1").get().id;
db.prepare('UPDATE messages SET body_json=?, round_token=? WHERE id=?').run(JSON.stringify({ text: '', turn_outcome: 'empty_completion', trace: '这轮没有产出：模型返回了空内容' }), stMsg.round, legacyId);
db.close();
srv.child.kill('SIGTERM');
await sleep(700);
srv = startServer({ PODCHAT_FILE_QUOTA_BYTES: String(100 * 1024 * 1024), PODCHAT_FILE_QUOTA_FILES: '2000' });
ok('重启（跑一次迁移 + 启动扫描）', await ready());
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const db2 = new DatabaseSync(path.join(DATA, 'app.db'));
const backfilled = db2.prepare('SELECT body_json FROM messages WHERE id=?').get(legacyId);
const bj = JSON.parse(String(backfilled.body_json));
ok('★★ 存量「只发表情」的 empty_completion 被回填成 noop_with_trace', bj.turn_outcome === 'noop_with_trace', String(bj.turn_outcome));
ok('★ 回填留了痕（body.backfilled）', bj.backfilled === 'v0.14-visible-product', String(bj.backfilled));
db2.close();

// shared 拖文件 → 重启扫描 → 能搜到
fs.writeFileSync(path.join(DATA, 'files', 'shared', '拖进来的资料.md'), '这份资料里有个暗号：北极星');
srv.child.kill('SIGTERM');
await sleep(700);
srv = startServer({ PODCHAT_FILE_QUOTA_BYTES: String(100 * 1024 * 1024), PODCHAT_FILE_QUOTA_FILES: '2000' });
ok('再重启一次（验证启动扫描）', await ready());
const s5 = await (async () => {
  const r = searchFileIndex({ agentId, query: '北极星' });
  return r;
})();
ok('★★ 用户直接拖进 shared 的文件，重启后被索引且搜得到', s5.hits.length > 0, `${s5.hits.length} 条`);

srv.child.kill('SIGTERM');
await sleep(300);
fake.close();
const pass = results.filter(Boolean).length;
console.log(`\n摘要：${pass}/${results.length} 通过`);
if (!process.argv.includes('--keep')) {
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exit(pass === results.length ? 0 : 1);

/** 造一条 sticker 消息（同一个 round_token），返回它的 round_token */
function appendStickerRow(db, chatId, agentId) {
  const round = 'r_test_' + Date.now();
  const now = Date.now();
  const id = 'm_sticker_' + now;
  const seqRow = db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS s FROM messages WHERE chat_id=?').get(chatId);
  db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
  ).run(id, chatId, 'sess', Number(seqRow.s), 'agent', agentId, 'sticker', 'done', 1, round, JSON.stringify({ text: '[点头]' }), null, now);
  return { round, id };
}
