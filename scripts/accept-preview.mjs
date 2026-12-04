// v0.18.0 验收 · 文件预览（unit + HTTP）
//
// 这套盯的是「**用户读面**」的四条硬规矩（两轮评审定的）：
//   ① self/ 必须带 agent；带 chat 时要校验成员（不然能读别的群的 self）
//   ② 预览 inline + nosniff；`.html` / `.svg` 只给下载（防存储型 XSS）
//   ③ 文本只给前 64KB（按字节，不按 4MB 判大文件）
//   ④ 预览**不写审计**（审计是 agent 行为的账本）；限流被拦时打一行进程日志
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-preview.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';
import { cjkPdf } from './lib/pdf-fixtures.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'preview-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;

const { previewFile, resolveRawFile, PREVIEW_TEXT_BYTES } = await import('../apps/server/src/core/preview.ts');
const { isFileError } = await import('../apps/server/src/core/files.ts');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const agent = 'agent_preview_test';
const SELF = path.join(DATA, 'files', 'agents', agent);
fs.mkdirSync(path.join(SELF, 'docs'), { recursive: true });
const put = (rel, data) => {
  const p = path.join(SELF, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
};

console.log('\n=== v0.18.0 验收：文件预览 ===\n');
console.log('--- ① 文本 / 编码 / 截断 ---');
put('docs/plan.md', '第一行\n第二行\n');
const t1 = await previewFile('self/docs/plan.md', { agent });
ok('文本预览：kind/text + 内容 + 编码', t1.ok && t1.kind === 'text' && t1.text?.includes('第二行') && t1.encoding === 'utf-8', t1.ok ? t1.kind : t1.error);
put('docs/gbk.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
const t2 = await previewFile('self/docs/gbk.txt', { agent });
ok('GBK 文件能预览（不是乱码）', t2.ok && t2.encoding === 'gbk' && t2.text?.includes('你好'), t2.ok ? `${t2.encoding}` : t2.error);
const big = 'x'.repeat(100 * 1024);
put('docs/big.md', big);
const t3 = await previewFile('self/docs/big.md', { agent });
ok('★★ 大文本只回前 64KB（按字节截）+ truncated', t3.ok && Buffer.byteLength(t3.text ?? '', 'utf8') <= PREVIEW_TEXT_BYTES + 16 && t3.truncated === true, t3.ok ? `${t3.text?.length} 字 / ${t3.bytes} 字节` : t3.error);

console.log('\n--- ② 不给预览的类型（防 XSS）---');
put('docs/page.html', '<script>alert(1)</script>');
const h1 = await previewFile('self/docs/page.html', { agent });
ok('★★ .html 不给预览（kind=binary + 明说）', h1.ok && h1.kind === 'binary' && /html/i.test(h1.note ?? ''), h1.ok ? h1.kind : h1.error);
put('docs/pic.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(2)</script></svg>');
const h2 = await previewFile('self/docs/pic.svg', { agent });
ok('★★ .svg 不给预览（不走 image/*）', h2.ok && h2.kind === 'binary', h2.ok ? h2.kind : h2.error);
put('docs/bin.dat', Buffer.from([0, 1, 2, 3]));
const h3 = await previewFile('self/docs/bin.dat', { agent });
ok('未知二进制只给下载', h3.ok && h3.kind === 'binary', h3.ok ? h3.kind : h3.error);

console.log('\n--- ③ 图片 / pdf ---');
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
put('docs/a.png', png);
const im = await previewFile('self/docs/a.png', { agent });
ok('图片：kind=image + downloadUrl', im.ok && im.kind === 'image' && String(im.downloadUrl).startsWith('/api/files/raw?'), im.ok ? im.kind : im.error);
put('docs/cn.pdf', cjkPdf('合同里的中文'));
const pd = await previewFile('self/docs/cn.pdf', { agent });
ok('★ pdf：抽得出中文 + 页数', pd.ok && pd.kind === 'pdf' && pd.text?.includes('合同里的中文') && pd.pages === 1, pd.ok ? `${pd.kind} p=${pd.pages}` : pd.error);

console.log('\n--- ④ 权限与边界 ---');
const noAgent = await previewFile('self/docs/plan.md', {});
ok('self/ 不带 agent → invalid_path（不猜归属）', !noAgent.ok && noAgent.code === 'invalid_path', noAgent.ok ? '' : noAgent.code);
const traversal = await previewFile('self/../app.db', { agent });
ok('★ `..` 越界被拒（同一套沙盒）', !traversal.ok && (traversal.code === 'path_outside' || traversal.code === 'invalid_path'), traversal.ok ? '（没拒）' : traversal.code);
const missing = await previewFile('self/docs/nope.md', { agent });
ok('不存在的文件 → 404 口径（not_found）', !missing.ok && missing.code === 'not_found', missing.ok ? '' : missing.code);
const isDir = await previewFile('self/docs', { agent });
ok('目录 → is_dir（前端该走抽屉）', !isDir.ok && isDir.code === 'is_dir', isDir.ok ? '' : isDir.code);

console.log('\n--- ⑤ 下载口（raw）---');
const rawPng = resolveRawFile('self/docs/a.png', { agent });
ok('图片 raw：image/* + inline', !isFileError(rawPng) && rawPng.mime === 'image/png' && rawPng.inline === true, isFileError(rawPng) ? rawPng.error : rawPng.mime);
const rawHtml = resolveRawFile('self/docs/page.html', { agent });
ok('★ .html raw：回 text/plain（不是 text/html）+ attachment', !isFileError(rawHtml) && rawHtml.mime.startsWith('text/plain') && rawHtml.inline === false, isFileError(rawHtml) ? rawHtml.error : `${rawHtml.mime} inline=${rawHtml.inline}`);

// ================================================================ HTTP
console.log('\n--- ⑥ 真服务：接口 / 成员校验 / 审计不写 / 限流 ---');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), headers: res.headers, text };
  } catch {
    return { status: res.status, body: text, headers: res.headers, text };
  }
}
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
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
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2500));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const prov = await api('/api/providers', { method: 'POST', body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: 'http://127.0.0.1:1', api_key: 'sk-x' }) });
const ag = (await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '预览员', handle: 'previewer', persona: 't', provider_id: prov.body.id, model_id: 'fake' }) })).body;
const ag2 = (await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '旁观者', handle: 'bystander', persona: 't', provider_id: prov.body.id, model_id: 'fake' }) })).body;
const chat = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag.id] }) })).body;
const chat2 = (await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [ag2.id] }) })).body;

const hp = path.join(DATA, 'files', 'agents', ag.id);
fs.mkdirSync(path.join(hp, 'docs'), { recursive: true });
fs.writeFileSync(path.join(hp, 'docs', 'hello.md'), 'hello 预览\n');
fs.writeFileSync(path.join(hp, 'docs', 'cn.pdf'), cjkPdf('接口里的中文合同'));

const p1 = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/hello.md')}&agent=${ag.id}&chat=${chat.id}`);
ok('GET /api/files/preview 200 + 文本', p1.status === 200 && p1.body.kind === 'text' && String(p1.body.text).includes('hello'), `${p1.status}`);
const p2 = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/hello.md')}`);
ok('★★ 不带 agent → 400（不猜归属）', p2.status === 400, `${p2.status}`);
const p3 = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/hello.md')}&agent=nope`);
ok('不存在的 agent → 404', p3.status === 404, `${p3.status}`);
const p4 = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/hello.md')}&agent=${ag.id}&chat=${chat2.id}`);
ok('★★ agent 不在这个 chat 里 → 403（不能跨群读 self）', p4.status === 403, `${p4.status} ${JSON.stringify(p4.body).slice(0, 60)}`);
const p5 = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/cn.pdf')}&agent=${ag.id}`);
ok('pdf 通过接口也能抽（中文）', p5.status === 200 && String(p5.body.text).includes('接口里的中文合同'), `${p5.status}`);
const raw1 = await fetch(`${BASE}/api/files/raw?path=${encodeURIComponent('self/docs/hello.md')}&agent=${ag.id}`);
ok('★ raw 文本：text/plain + nosniff + inline', raw1.status === 200 && String(raw1.headers.get('content-type')).startsWith('text/plain') && raw1.headers.get('x-content-type-options') === 'nosniff' && String(raw1.headers.get('content-disposition')).startsWith('inline'), `${raw1.status} ${raw1.headers.get('content-type')} ${raw1.headers.get('content-disposition')}`);
const raw2 = await fetch(`${BASE}/api/files/raw?path=${encodeURIComponent('self/docs/hello.md')}&agent=${ag.id}&download=1`);
ok('★ download=1 → attachment', String(raw2.headers.get('content-disposition')).startsWith('attachment'), String(raw2.headers.get('content-disposition')));
const raw3 = await fetch(`${BASE}/api/files/raw?path=${encodeURIComponent('self/docs/nope.md')}&agent=${ag.id}`);
ok('raw 不存在 → 404', raw3.status === 404, `${raw3.status}`);

await sleep(400);
const auditFile = path.join(DATA, 'audit', 'files.jsonl');
const auditText = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
ok('★★ 预览 / 浏览**不写审计**（审计是 agent 行为的账本）', !auditText.includes('user:preview') && !/"agentId":"user"/.test(auditText), auditText.length ? auditText.slice(0, 80) : '（审计文件是空的）');

// 限流：快速打 40 次，应该看到 429（放在最后，别影响前面）
let got429 = 0;
for (let i = 0; i < 40; i++) {
  const r = await api(`/api/files/preview?path=${encodeURIComponent('self/docs/hello.md')}&agent=${ag.id}`);
  if (r.status === 429) got429 += 1;
}
ok('★★ 预览限流生效（30 次/10 秒 → 429）', got429 > 0, `429 次数 ${got429}`);
await sleep(200);
ok('★ 限流被拦时打一行进程日志（不进审计）', /\[preview\] rate limited/.test(out), '');

child.kill('SIGTERM');
await sleep(300);

console.log('\n--- ⑦ 界面接线（源码断言）---');
// ★ v0.21.9：预览从「独立浮层」搬进右栏级 1（`PreviewBody`），外壳归 `SideRail`
const fp = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'PreviewBody.tsx'), 'utf8');
const rail = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'SideRail.tsx'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'App.tsx'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
ok('★ 预览挂在侧栏级 1（不再是独立浮层）', rail.includes('PreviewBody') && rail.includes("railContent.kind === 'memory'"), '');
ok('★ App 里不再有 FilePreviewOverlay', !app.includes('FilePreviewOverlay'), '');
ok('★ 预览正文调 api.filePreview（不是自己拼 URL）', /api\s*\.\s*filePreview\s*\(/.test(fp), '');
ok('★ api.ts 里有 /api/files/preview 和 /api/files/raw', /\/api\/files\/preview/.test(apiSrc) && /\/api\/files\/raw/.test(apiSrc), '');

try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const pass = results.filter(Boolean).length;
console.log(`\n文件预览：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
