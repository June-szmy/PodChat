// v0.17.2 验收 · pdf 文本抽取
//
// 招牌用例是**中文合同**，所以这里的第一条就是「带 CJK CMap 的中文 pdf 能抽出字」——
// 而且夹具是手搓的 UniGB-UCS2-H（cmaps 少了这条就会红，不是靠「碰巧装了字体」）。
//
// 阴性用例三兄弟必须**文案不同**：扫描件（没文本层）/ 加密件（要密码）/ 坏文件（结构坏了）。
// 「都要密码」或者一律「读不了」= 用户不知道该去 OCR 还是去解密。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-pdf.mjs
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { uniqueHandle } from './lib/unique.mjs';
import { freePortPair } from './lib/port.mjs';
import { cjkPdf, pagesPdf, scannedPdf, encryptedPdf, brokenPdf } from './lib/pdf-fixtures.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'pdf-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const files = await import('../apps/server/src/core/files.ts');
const pdftext = await import('../apps/server/src/core/pdftext.ts');
const { indexOneFile, searchFileIndex } = await import('../apps/server/src/core/fileindex.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
getDb();

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agent = 'agent_pdf_test';
const SELF = path.join(DATA, 'files', 'agents', agent);
fs.mkdirSync(SELF, { recursive: true });
const put = (name, buf) => {
  const p = path.join(SELF, name);
  fs.writeFileSync(p, buf);
  return p;
};

console.log('\n=== v0.17.2 验收：pdf 文本抽取 ===\n');
console.log('--- ① 中文合同（招牌用例）---');
const cnAbs = put('cn.pdf', cjkPdf('中文合同测试'));
const cn = await files.readFileOpAsync(agent, 'self/cn.pdf');
ok('★★ 中文 pdf 抽得出字（CJK cmaps 没被裁）', cn.ok && cn.text.includes('中文合同测试'), cn.ok ? JSON.stringify(cn.text) : cn.error);
ok('★ 返回值带页数信息（1/1 页）', cn.ok && cn.pdf?.pages === 1 && cn.pdf?.totalPages === 1, JSON.stringify(cn.pdf));
ok('★ 抽取结果走 read_file 的分页结构（行号 / 总行数 / hash）', cn.ok && cn.totalLines >= 2 && cn.fromLine === 1 && /^[0-9a-f]{64}$/.test(cn.hash), `lines=${cn.totalLines}`);
const cacheDir = path.join(DATA, 'pdfcache');
const cacheNames = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
ok('★★ 缓存键含**抽取器版本 + 页数上限**（版本一改旧缓存就失效）', cacheNames.length === 1 && /-v\d+-p200\.txt$/.test(cacheNames[0]), cacheNames[0] ?? '（没有缓存）');
const again = await files.readFileOpAsync(agent, 'self/cn.pdf');
ok('★ 第二次走缓存（cached=true 且内容一致）', again.ok && again.pdf?.cached === true && again.text === cn.text, JSON.stringify(again.pdf));
const page2 = await files.readFileOpAsync(agent, 'self/cn.pdf', { offset: 2, limit: 1 });
ok('★ offset/limit 作用在**抽取后的文本行号**上', page2.ok && page2.text.includes('中文合同测试') && !page2.text.includes('[第 1 页]'), JSON.stringify(page2.text));

console.log('\n--- ② 页数 / 大小上限 ---');
const big = put('pages201.pdf', pagesPdf(201));
const bp = await files.readFileOpAsync(agent, 'self/pages201.pdf');
ok('★★ 超过 200 页只抽前 200 页（不是拒收），并标 truncatedPages', bp.ok && bp.pdf?.pages === 200 && bp.pdf?.totalPages === 201 && bp.pdf?.truncatedPages === true, JSON.stringify(bp.pdf));
const huge = path.join(SELF, 'huge.pdf');
fs.writeFileSync(huge, Buffer.alloc(21 * 1024 * 1024, 0x20));
const hp = await pdftext.extractPdfText(huge);
ok('★ 超过 20MB 直接拒（pdf_too_large），不去解析', hp.ok === false && hp.code === 'pdf_too_large', hp.ok ? '' : hp.code);

console.log('\n--- ③ 三种「读不出」必须文案不同 ---');
put('scan.pdf', scannedPdf());
const scan2 = await files.readFileOpAsync(agent, 'self/scan.pdf');
ok('★★ 扫描件：说「扫描件 / OCR」，不是「密码」', !scan2.ok && /扫描件/.test(scan2.error) && /OCR/.test(scan2.error) && !/密码/.test(scan2.error), scan2.ok ? '（竟然读出来了）' : scan2.error.slice(0, 50));
put('enc.pdf', encryptedPdf());
const enc = await files.readFileOpAsync(agent, 'self/enc.pdf');
ok('★★ 加密件：说「密码」，不是「扫描件」', !enc.ok && /密码/.test(enc.error) && !/扫描件/.test(enc.error), enc.ok ? '（竟然读出来了）' : enc.error.slice(0, 50));
put('bad.pdf', brokenPdf());
const bad = await files.readFileOpAsync(agent, 'self/bad.pdf');
ok('★ 坏文件：说「结构坏了」，不是「没文本层」', !bad.ok && /结构/.test(bad.error), bad.ok ? '' : bad.error.slice(0, 40));
ok('★ 三种错误码也分开（不是一律 binary）', scan2.ok === false && enc.ok === false && bad.ok === false && new Set([scan2.code, enc.code, bad.code]).size === 3, `${scan2.code}/${enc.code}/${bad.code}`);

console.log('\n--- ④ 不进 FTS / 缓存管理 ---');
ok('★★ pdf 不产可检索正文块（indexOneFile 对 pdf 是 0 块）', (() => {
  const r = indexOneFile(agent, cnAbs, 'self/cn.pdf');
  return r.chunks === 0;
})(), '');
put('note.md', '这里写的是中文合同测试的备注\n');
ok('★ 阳性对照：同目录的 .md 能进索引且**有正文块**（证明索引机制本身是活的）', (() => {
  const r = indexOneFile(agent, path.join(SELF, 'note.md'), 'self/note.md');
  return r.indexed === true && r.chunks > 0;
})(), '');
ok('★ 按 pdf 里的词搜不到（不污染检索）', searchFileIndex({ agentId: agent, query: '中文合同测试' }).hits.every((h) => !h.path.endsWith('.pdf')), '');
// LRU：把缓存时间做成新旧两档，上限设很小 → 删旧的、留新的
const c1 = fs.readdirSync(cacheDir)[0];
const oldPath = path.join(cacheDir, c1);
fs.utimesSync(oldPath, new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
// 再抽一份新的（不同内容 → 不同键）
put('cn2.pdf', cjkPdf('第二份合同'));
await pdftext.extractPdfText(path.join(SELF, 'cn2.pdf'));
const before = fs.readdirSync(cacheDir).length;
const swept = pdftext.sweepPdfCache(1);
ok('★ 缓存超上限 → 按最久没用过的删（LRU）', swept.removed >= 1 && fs.readdirSync(cacheDir).length === before - swept.removed, `删了 ${swept.removed} 个`);
ok('★ 缓存统计报数（界面用）', pdftext.pdfCacheStats().files === fs.readdirSync(cacheDir).length, JSON.stringify(pdftext.pdfCacheStats()).slice(0, 80));
// 先造一份再清，否则 LRU 已经把目录清空了、这条会假绿（第一版就踩了）
await pdftext.extractPdfText(cnAbs);
const beforeClear = fs.readdirSync(cacheDir).length;
const cleared = pdftext.clearPdfCache();
ok('★ 手动清空缓存', beforeClear > 0 && cleared.deleted === beforeClear && fs.readdirSync(cacheDir).length === 0, `清了 ${cleared.deleted}/${beforeClear} 个`);

console.log('\n--- ⑤ stat 也认 pdf ---');
const st = files.statFileOp(agent, 'self/cn.pdf');
ok('stat 对 pdf：kind=binary + pdf.readable（read_file 能抽）', !files.isFileError(st) && st.kind === 'binary' && st.pdf?.readable === true, JSON.stringify(st).slice(0, 120));

// ================================================================ HTTP
console.log('\n--- ⑥ 真服务：上传的合同能读 + 缓存接口 + 接线 ---');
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
async function idle(chatId, timeout = 60000) {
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
const ag = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '合同员', handle: uniqueHandle('pdf'), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }) });
const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
const chatId = chat.body.id;
const agentId = ag.body.id;
const AS = path.join(DATA, 'files', 'agents', agentId);
fs.mkdirSync(AS, { recursive: true });
fs.writeFileSync(path.join(AS, 'contract.pdf'), cjkPdf('甲方乙方合同'));
const send = async (text, plan = []) => {
  acts.length = 0;
  acts.push(...plan);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  return (await idle(chatId)) ?? [];
};

// ① 用户上传 pdf 附件 → agent read_attachment
const pdfBuf = cjkPdf('上传的合同正文');
const up = await fetch(`${BASE}/api/upload?name=${encodeURIComponent('合同.pdf')}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBuf });
const upBody = await up.json();
ok('POST /api/upload 收 pdf（v0.14.1 的白名单真的能传）', up.status === 200 && upBody.ok === true, JSON.stringify(upBody).slice(0, 100));
await api(`/api/chats/${chatId}/messages`, {
  method: 'POST',
  body: JSON.stringify({ text: '看看这份合同', attachments: [{ blob: upBody.blob, name: '合同.pdf', mime: 'application/pdf', size: upBody.size }] }),
});
const list0 = await msgs(chatId);
const userMsg = list0.filter((m) => m.senderKind === 'user' && (m.body?.attachments ?? []).length > 0).pop();
ok('用户消息带上了 pdf 附件', !!userMsg, userMsg?.id ?? '（没有）');
await send('读一下合同', [
  { type: 'tools', calls: [{ name: 'read_attachment', args: { message_id: userMsg.id, index: 0 } }] },
  { type: 'text', text: '读到了' },
]);
const pAtt = (prompts[prompts.length - 1]?.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★★ 上传的 pdf 能抽出中文（招牌用例真的通）', pAtt.includes('上传的合同正文'), '');
  /**
   * ★★ v1.1：**`read_attachment` 的 pdf 分支仍然走 `wrapUntrusted`**（那是真·外部内容：
   *   用户拖进来的附件，不是自己的文件）。所以这条断言**一个字都不用改**。
   *   ★ 保留在这里是为了钉住「附件那条路没被顺手拆掉」——
   *     按根分流只该影响 `read_file`，不该波及 attachment。
   */
  ok('★ 附件结果仍被 UNTRUSTED 围栏包着（附件是真外部内容，这条不该变），并标了 pdf 页数', pAtt.includes('UNTRUSTED') && /pdf 1\/1 页/.test(pAtt), '');

// ② self/ 里的 pdf 走 read_file
await send('读自己目录里的合同', [
  { type: 'tools', calls: [{ name: 'read_file', args: { path: 'self/contract.pdf' } }] },
  { type: 'text', text: '读了' },
]);
const pFile = (prompts[prompts.length - 1]?.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
ok('★ read_file 读 self/*.pdf 也能抽（不是只支持附件）', pFile.includes('甲方乙方合同'), '');
ok('★ 头里写明 pdf 页数 + 缓存标记', /pdf 1\/1 页/.test(pFile), '');

// ③ 缓存接口
const pc = await api('/api/pdf-cache');
ok('GET /api/pdf-cache 报数', pc.status === 200 && typeof pc.body.files === 'number' && pc.body.bytes >= 0, JSON.stringify(pc.body).slice(0, 100));
const pcd = await api('/api/pdf-cache', { method: 'DELETE' });
ok('DELETE /api/pdf-cache 清空', pcd.status === 200 && pcd.body.deleted >= 1 && pcd.body.bytes > 0, JSON.stringify(pcd.body));

// ④ 接线断言
const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'Settings.tsx'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
ok('★★ 界面接线：设置 → 数据 有「pdf 抽取缓存」并调 api.pdfCache', settingsSrc.includes('pdf 抽取缓存') && /api\s*\.\s*pdfCache\s*\(/.test(settingsSrc), '');
ok('★ api.ts 里有 /api/pdf-cache', /\/api\/pdf-cache/.test(apiSrc), '');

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
