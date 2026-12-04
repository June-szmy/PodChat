// v0.17.0 验收 · 文件编辑（stat / append_file / if_match / 审计）
//
// 三层：
//   · 单元：stat 字段、sha256 口径、append 的换行/编码/配额、if_match 的三种结果、
//           **并发只有一个成功**（这把锁是真能拦的 —— 去掉 withPathLock 这条会红）
//   · 审计：append / write 真写进 files.jsonl
//   · HTTP：模型看到的 read_file 头里有 sha256；过期 hash 写会被拒并给自救文案
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-file-edit.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { uniqueHandle } from './lib/unique.mjs';
import { freePortPair } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'file-edit-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const files = await import('../apps/server/src/core/files.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
getDb();

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

const agent = 'agent_edit_test';
const SELF = path.join(DATA, 'files', 'agents', agent);
fs.mkdirSync(SELF, { recursive: true });

console.log('\n=== v0.17.0 验收：文件编辑 ===\n');
console.log('--- ① stat / sha256 口径 ---');
const w0 = files.writeFileOp(agent, 'self/notes/a.md', '第一行\n第二行');
ok('写文件成功', !files.isFileError(w0), files.isFileError(w0) ? w0.error : `${w0.bytes}B`);
const st0 = files.statFileOp(agent, 'self/notes/a.md');
ok('stat 字段齐全（size/mtime/lines/hash/kind/encoding）', !files.isFileError(st0) && st0.size === w0.bytes && st0.mtime > 0 && st0.lines === 2 && st0.kind === 'text' && st0.encoding === 'utf-8', JSON.stringify(st0).slice(0, 160));
ok('★★ hash 是 sha256 **全文**（64 位十六进制，不再截 16 位）', hex64(st0.hash), String(st0.hash));
const r0 = files.readFileOp(agent, 'self/notes/a.md');
ok('★ stat / write / read 的 hash 三处一致', r0.hash === w0.hash && st0.hash === w0.hash, `${w0.hash.slice(0, 12)} / ${r0.hash.slice(0, 12)} / ${st0.hash.slice(0, 12)}`);
ok('stat 二进制 → kind=binary、不报错', (() => {
  fs.writeFileSync(path.join(SELF, 'x.bin'), Buffer.from([0, 1, 2]));
  const r = files.statFileOp(agent, 'self/x.bin');
  return !files.isFileError(r) && r.kind === 'binary' && r.lines === null;
})(), '');
ok('stat 目录 → is_dir', (() => {
  const r = files.statFileOp(agent, 'self/notes');
  return files.isFileError(r) && r.code === 'is_dir';
})(), '');

console.log('\n--- ② append_file ---');
const a1 = files.appendFileOp(agent, 'self/notes/a.md', '第三行');
ok('追加成功（字节数/新大小）', !files.isFileError(a1) && a1.appended === 10 && a1.bytes === 29, files.isFileError(a1) ? a1.error : `+${a1.appended} → ${a1.bytes}`);
ok('★ 文件末尾不是换行 → 自动补了一个', a1.addedNewline === true, String(a1.addedNewline));
ok('★ 补的换行真的在：读回来是 3 行、第二行结尾没粘连', (() => {
  const r = files.readFileOp(agent, 'self/notes/a.md');
  const lines = r.text.split('\n');
  return r.totalLines === 3 && lines[1].endsWith('第二行') && lines[2].includes('第三行');
})(), '');
const a2 = files.appendFileOp(agent, 'self/notes/a.md', '第四行\n');
ok('★ 上一行末尾没换行 → 还是要补（补在「第四行」前面）', a2.addedNewline === true, String(a2.addedNewline));
const a2b = files.appendFileOp(agent, 'self/notes/a.md', '第五行');
ok('★ 文件末尾已经是换行 → 不再补', a2b.addedNewline === false, String(a2b.addedNewline));
const a3 = files.appendFileOp(agent, 'self/notes/a.md', '半行', { raw: true });
ok('raw:true 不补换行（追加的是「半行」）', a3.addedNewline === false, String(a3.addedNewline));
const a4 = files.appendFileOp(agent, 'self/notes/a.md', 'X', { raw: true });
ok('raw 追加后确实是紧贴着的', (() => {
  const r = fs.readFileSync(path.join(SELF, 'notes', 'a.md'), 'utf8');
  return r.endsWith('半行X');
})(), '');
const missing = files.appendFileOp(agent, 'self/notes/none.md', 'x');
ok('★★ append 不建文件（报 not_found）', files.isFileError(missing) && missing.code === 'not_found', files.isFileError(missing) ? missing.code : '（没报错）');
ok('★ 而且磁盘上真的没有这个文件', !fs.existsSync(path.join(SELF, 'notes', 'none.md')), '');
ok('append 空内容被拒', (() => {
  const r = files.appendFileOp(agent, 'self/notes/a.md', '');
  return files.isFileError(r);
})(), '');
ok('★ 单次 append >1MB 被拒（too_large）', (() => {
  const r = files.appendFileOp(agent, 'self/notes/a.md', 'x'.repeat(1024 * 1024 + 1));
  return files.isFileError(r) && r.code === 'too_large';
})(), '');
ok('★ 追加后超过单文件 1MB 被拒（file_too_big）', (() => {
  const big = path.join(SELF, 'notes', 'big.md');
  fs.writeFileSync(big, 'x'.repeat(1024 * 1024 - 100));
  const r = files.appendFileOp(agent, 'self/notes/big.md', 'y'.repeat(200));
  return files.isFileError(r) && r.code === 'file_too_big';
})(), '');
ok('★ 每轮写预算：append 算进 takeWrite（预算用完报 write_budget）', (() => {
  const b = new files.TurnBudget();
  b.takeWrite(files.TURN_WRITE_BUDGET - 5);
  const r = files.appendFileOp(agent, 'self/notes/a.md', '预算外的字', { budget: b });
  return files.isFileError(r) && r.code === 'write_budget';
})(), '');
ok('★ GBK 文件 append 被拒（否则会写成混合编码、静默损坏）', (() => {
  fs.writeFileSync(path.join(SELF, 'gbk.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3])); // 你好
  const r = files.appendFileOp(agent, 'self/gbk.txt', '追加');
  return files.isFileError(r) && r.code === 'encoding_unknown';
})(), '');
ok('GBK 文件内容没被写坏（还是 4 字节）', fs.statSync(path.join(SELF, 'gbk.txt')).size === 4, '');

console.log('\n--- ③ if_match ---');
const h1 = files.readFileOp(agent, 'self/notes/a.md').hash;
const w1 = files.writeFileOp(agent, 'self/notes/a.md', '版本二', { ifMatch: h1 });
ok('if_match 命中 → 写成功', !files.isFileError(w1), files.isFileError(w1) ? w1.error : '');
ok('写成功了 hash 也变了', w1.hash !== h1, `${h1.slice(0, 8)} → ${w1.hash.slice(0, 8)}`);
const w2 = files.writeFileOp(agent, 'self/notes/a.md', '版本三', { ifMatch: h1 });
ok('★★ 旧 hash 被拒（conflict）+ 提示先 stat/read', files.isFileError(w2) && w2.code === 'conflict' && w2.error.includes('stat'), files.isFileError(w2) ? w2.error.slice(0, 60) : '（没拒）');
ok('★ 被拒之后文件内容没变（不是「报了错还是写了」）', fs.readFileSync(path.join(SELF, 'notes', 'a.md'), 'utf8') === '版本二', '');
const w3 = files.writeFileOp(agent, 'self/notes/a.md', '版本三', { ifMatch: `sha256:${w1.hash}` });
ok('if_match 带 `sha256:` 前缀也认（只做格式归一）', !files.isFileError(w3), files.isFileError(w3) ? w3.error : '');
const w4 = files.writeFileOp(agent, 'self/fresh.md', '新的', { ifMatch: 'whatever' });
ok('★ 文件不存在 + if_match → conflict（不是「悄悄建了」）', files.isFileError(w4) && w4.code === 'conflict', files.isFileError(w4) ? w4.code : '');
const h4 = files.readFileOp(agent, 'self/notes/a.md').hash;
const badDel = files.deleteFileOp(agent, 'self/notes/a.md', { ifMatch: 'deadbeef' });
ok('delete with 旧 hash → conflict 且文件还在', files.isFileError(badDel) && badDel.code === 'conflict' && fs.existsSync(path.join(SELF, 'notes', 'a.md')), '');
const goodDel = files.deleteFileOp(agent, 'self/notes/a.md', { ifMatch: h4 });
ok('delete with 正确 hash → 删掉（进回收站）', !files.isFileError(goodDel) && !fs.existsSync(path.join(SELF, 'notes', 'a.md')), files.isFileError(goodDel) ? goodDel.error : '');

console.log('\n--- ④ 并发（锁是不是真能拦） ---');
files.writeFileOp(agent, 'self/race.md', '初始');
const hRace = files.readFileOp(agent, 'self/race.md').hash;
const [c1, c2] = await Promise.all([
  files.writeFileOpAsync(agent, 'self/race.md', '并发A', { ifMatch: hRace }),
  files.writeFileOpAsync(agent, 'self/race.md', '并发B', { ifMatch: hRace }),
]);
const okCount = [c1, c2].filter((r) => !files.isFileError(r)).length;
ok('★★ 两个并发 if_match 写：只有一个成功', okCount === 1, `成功 ${okCount} 个（${[c1, c2].map((r) => (files.isFileError(r) ? r.code : 'ok')).join(',')}）`);
ok('★ 另一个的拒绝原因是 conflict', [c1, c2].some((r) => files.isFileError(r) && r.code === 'conflict'), '');
const finalRace = fs.readFileSync(path.join(SELF, 'race.md'), 'utf8');
ok('★ 落盘的是赢家那份，没有被覆盖成混合内容', finalRace === '并发A' || finalRace === '并发B', finalRace);
// 无 if_match 的并发 append：两条都要落进去（锁是串行，不是丢弃）
await Promise.all([files.appendFileOpAsync(agent, 'self/race.md', '\n一'), files.appendFileOpAsync(agent, 'self/race.md', '\n二')]);
ok('★ 两个并发 append 都成功且都在（串行不丢写）', (() => {
  const t = fs.readFileSync(path.join(SELF, 'race.md'), 'utf8');
  return t.includes('一') && t.includes('二');
})(), fs.readFileSync(path.join(SELF, 'race.md'), 'utf8'));
ok('★ writeFileOpAsync 的 created 标记对（新建 true / 覆盖 false）', await (async () => {
  const a = await files.writeFileOpAsync(agent, 'self/new-async.md', 'x');
  const b = await files.writeFileOpAsync(agent, 'self/new-async.md', 'y');
  return !files.isFileError(a) && a.created === true && !files.isFileError(b) && b.created === false;
})(), '');

console.log('\n--- ⑤ 审计 ---');
await sleep(400);
const auditPath = path.join(DATA, 'audit', 'files.jsonl');
const auditText = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
ok('★★ 审计里有 append（和 write 分开记）', auditText.includes('"op":"append"') && auditText.includes('"op":"write"'), '');
ok('★ 审计行里有 hash（能对上版本）', /"op":"append"[^\n]*"hash":"[0-9a-f]{64}"/.test(auditText) || /"hash":"[0-9a-f]{64}"[^\n]*"op":"append"/.test(auditText), '');

// ================================================================ HTTP
console.log('\n--- ⑥ 真服务：模型看到什么 ---');
const [PORT, FAKE] = await freePortPair();
const BASE = `http://127.0.0.1:${PORT}`;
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
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2500));
  fake.close();
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const prov = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE}`, api_key: 'sk-x' }) });
const ag = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '编辑员', handle: uniqueHandle('edit'), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }) });
const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
const chatId = chat.body.id;
const agentId = ag.body.id;
const AGENT_SELF = path.join(DATA, 'files', 'agents', agentId);
const send = async (text, plan = []) => {
  acts.length = 0;
  acts.push(...plan);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return (await idle(chatId)) ?? [];
};
const lastPrompt = () => (prompts[prompts.length - 1]?.messages ?? []).map((m) => String(m.content ?? '')).join('\n');

// 先写一个文件，再让模型 read_file（拿 hash）+ 用错 hash 写
await send('准备一个文件', [{ type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/edit/target.md', content: '原文\n第二行' } }] }, { type: 'text', text: '写好了' }]);
const promptAfterWrite = lastPrompt();
ok('★ 模型看到 write 的返回里有 sha256', /sha256=[0-9a-f]{64}/.test(promptAfterWrite), '');
await send('读一下再改', [
  { type: 'tools', calls: [{ name: 'read_file', args: { path: 'self/edit/target.md' } }] },
  { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/edit/target.md', content: '改了', if_match: '0'.repeat(64) } }] },
  { type: 'text', text: '好' },
]);
const promptConflict = lastPrompt();
ok('★★ 过期 hash 写：模型看到「被改过」而不是静默成功', promptConflict.includes('被改过') && promptConflict.includes('stat'), '');
ok('★ 文件内容没被这次写改掉', fs.readFileSync(path.join(AGENT_SELF, 'edit', 'target.md'), 'utf8') === '原文\n第二行', '');
const realHash = files.sha256Hex(fs.readFileSync(path.join(AGENT_SELF, 'edit', 'target.md')));
await send('用正确 hash 改', [
  { type: 'tools', calls: [{ name: 'read_file', args: { path: 'self/edit/target.md' } }] },
  { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/edit/target.md', content: '改对了', if_match: realHash } }] },
  { type: 'text', text: '改好了' },
]);
ok('★ 正确 hash 写真的落盘了', fs.readFileSync(path.join(AGENT_SELF, 'edit', 'target.md'), 'utf8') === '改对了', '');
ok('★★ read_file 头部给模型的是完整 64 位 sha256', new RegExp(`sha256=${realHash}`).test(lastPrompt()), '');

srv.child.kill('SIGTERM');
await sleep(300);
fake.close();
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const pass = results.filter(Boolean).length;
console.log(`\n摘要：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
