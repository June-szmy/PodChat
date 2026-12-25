// v1.17.4 文件卡验收（5a #1~#16 + 5b #17/#18）—— 18 项
//
// 依据：docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md §2.5 / §5.3
//   5a（#1~#16）：path 落库 / 附件只读预览与 fail-closed / 右栏四态 / 点击进右栏 / A7 失效直提示
//   5b（#17~#18）：共用 FileActionMenu 同源动作表（聊天文件卡无删除）/ !isLocal 禁用 / blob-only 只有预览+下载 / FilesPanel 删除回归
// 口径（PLAN v3 / 六月拍板）：
//   · 只有 agent send_file / 长回复兜底产生的附件带 path；用户上传 / 旧附件无 path、不按名字猜
//   · 新只读 GET /api/attachments/preview 只认 message + index + chat，先验消息归属 / 未撤回 / 下标，再取附件 blob
//   · 判型只看落盘 blob 实际扩展名：无后缀 / 未知扩展 / .html / .svg → fail-closed binary + 只给下载；
//     downloadUrl 指 /api/blobs/<hash>，旧 GET /api/blobs/:hash 既有可解析类型行为不变（additive 兜底见 media/blobs.ts）
//   · A7：path 失效（not_found / is_dir / path_outside / invalid_path）直接提示「原文件已删除」，不降级读发送时 blob
//   · 真隔离服务 + 真 DB + 纯函数 + esbuild/react-dom/server 真渲染；不碰 live 库 / 不 build / 不重启 live
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-file-preview.mjs
import './lib/isolate.mjs'; // 第一条 import：隔离守卫，绝不碰 live 库
import { useDataDir, assertIsolated } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { freePortPair } from './lib/port.mjs';
import { cjkPdf } from './lib/pdf-fixtures.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'file-preview-data');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(n, name, cond, detail = '') {
  results.push({ n, name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} #${n} ${name}${detail ? ` — ${String(detail).slice(0, 1200)}` : ''}`);
}
async function step(n, label, fn, batch = '5a') {
  let pass = false;
  let detail = '';
  try {
    const out = await fn();
    if (out && typeof out === 'object' && 'pass' in out) {
      pass = !!out.pass;
      detail = out.detail ?? '';
    } else {
      pass = !!out;
    }
  } catch (e) {
    detail = 'EXC ' + (e && e.stack ? e.stack : String(e)).split('\n').slice(0, 3).join(' | ');
  }
  ok(n, `${batch} · ${label}`, pass, detail);
  return pass;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const [PORT, FAKE_PORT] = await freePortPair();
const BASE = `http://127.0.0.1:${PORT}`;
const FAKE_BASE = `http://127.0.0.1:${FAKE_PORT}`;
const PNG1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
let USER_MSG_ID = '';

let srv = null;
let healthDoc = null;
async function apiOnce(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers, text };
}
/**
 * 常规调用：碰到 preview 限流（30 次/10 秒）就等窗口过去重试一次。
 * 限流本身要断言的那段（#11）用 apiOnce 直接打，别被这里吃掉 429。
 */
async function api(p, init) {
  const r = await apiOnce(p, init);
  if (r.status !== 429) return r;
  await sleep(10200);
  return apiOnce(p, init);
}
function startServer(extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] },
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
      if (r.status === 200 || r.status === 401) return r;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return null;
}
async function stopServer(s) {
  if (!s || s.child.exitCode !== null) return;
  await new Promise((resolve) => {
    s.child.once('exit', resolve);
    s.child.kill('SIGTERM');
    setTimeout(() => {
      try {
        s.child.kill();
      } catch {
        /* ignore */
      }
      resolve();
    }, 4000);
  });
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
function dbRun(sql, ...params) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  try {
    return db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}
function putBlobFile(buf, suffix) {
  const hash = sha256(buf);
  const dir = path.join(DATA, 'blobs', hash.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, hash + suffix), buf);
  return { hash, rel: `${hash.slice(0, 2)}/${hash}${suffix}` };
}
async function upload(name, contentType, buf) {
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: buf,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const attQuery = (q) => `/api/attachments/preview?${new URLSearchParams(q).toString()}`;
const attGet = (message, index, chat) => api(attQuery({ message, index: String(index), chat }));

// ================================================================ 前端打包（SSR 真渲染；.module.css → local-css）
let bundle = null;
let bundleErr = '';
const bundleDir = fs.mkdtempSync(path.join(ROOT, 'tmp', 'file-preview-bundle-'));
try {
  const rel = (p) => path.relative(bundleDir, path.join(ROOT, p)).split(path.sep).join('/');
  const entry = path.join(bundleDir, 'entry.tsx');
  const entrySrc = [
    `import mbStyles from '${rel('apps/web/src/components/MessageBubble.module.css')}';`,
    `import pbStyles from '${rel('apps/web/src/components/PreviewBody.module.css')}';`,
    `export { mbStyles, pbStyles };`,
    `export * from '${rel('apps/web/src/components/PreviewBody.tsx')}';`,
    `export * from '${rel('apps/web/src/components/MessageBubble.tsx')}';`,
    `export * from '${rel('apps/web/src/components/FileActionMenu.tsx')}';`,
    `export { api } from '${rel('apps/web/src/lib/api.ts')}';`,
    `export { useStore } from '${rel('apps/web/src/lib/store.ts')}';`,
    `export { __setStickerIndexForTest } from '${rel('apps/web/src/lib/stickers.ts')}';`,
  ].join('\n');
  fs.writeFileSync(entry, entrySrc, 'utf8');
  const outfile = path.join(bundleDir, 'bundle.mjs');
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.module.css': 'local-css' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
    logLevel: 'silent',
  });
  bundle = await import(pathToFileURL(outfile).href);
} catch (e) {
  bundleErr = e && e.stack ? e.stack : String(e);
}
function needBundle() {
  if (!bundle) throw new Error('bundle failed: ' + bundleErr);
  return bundle;
}
function seedStore(patch) {
  const b = needBundle();
  b.useStore.setState(patch);
  Object.assign(b.useStore.getInitialState(), patch);
}
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function classTag(html, cls) {
  if (!cls) return '';
  const re = new RegExp(`<[a-z0-9]+[^>]*(?:class="(?:[^"]*\\s)?${escRe(cls)}(?:\\s[^"]*)?"|class='(?:[^']*\\s)?${escRe(cls)}(?:\\s[^']*)?')[^>]*>`);
  return (html.match(re) ?? [''])[0];
}
/** 5b：执行器依赖记录器（stub 每个依赖，按调用顺序记 [name, ...args]） */
function actionRecorder(overrides = {}) {
  const calls = [];
  const push = (name) => (...args) => {
    calls.push([name, ...args]);
  };
  const deps = {
    openPreview: push('openPreview'),
    openBlobPreview: push('openBlobPreview'),
    injectComposer: push('injectComposer'),
    fileOpen: push('fileOpen'),
    fileReveal: push('fileReveal'),
    fileDelete: push('fileDelete'),
    copyText: async (...args) => {
      calls.push(['copyText', ...args]);
      return true;
    },
    confirm: (...args) => {
      calls.push(['confirm', ...args]);
      return true;
    },
    startDownload: push('startDownload'),
    railContent: () => null,
    closePreview: push('closePreview'),
    ...overrides,
  };
  return { calls, deps };
}

// ================================================================ 父进程侧的纯读函数（不写库；配 DATA_DIR 隔离）
const filesMod = await import('../apps/server/src/core/files.ts');
const previewMod = await import('../apps/server/src/core/preview.ts');
const blobsMod = await import('../apps/server/src/media/blobs.ts');
const railMod = await import(pathToFileURL(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'rail.ts')).href);

// ================================================================ 假 provider（SSE：tool_calls / text）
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
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: i, id: `c${i}_${Date.now()}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] },
            finish_reason: null,
          },
        ],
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
    const act = acts.shift() ?? { type: 'text', text: '好' };
    chatReply(res, act);
  });
});

try {
  console.log('\n=== v1.17.4 文件卡验收（5a #1~#16 + 5b #17/#18）===\n');
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

  srv = startServer();
  healthDoc = await waitReady();
  if (!healthDoc) {
    console.log('[启动失败]\n' + srv.getOut().slice(-2500));
    process.exit(1);
  }
  assertIsolated(healthDoc.body?.db);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: FAKE_BASE, api_key: 'sk-fake' }),
  });
  if (prov.status !== 200) throw new Error('provider create failed ' + JSON.stringify(prov.body).slice(0, 300));
  const mkAgent = async (name, handle) =>
    (
      await api('/api/agents', {
        method: 'POST',
        body: JSON.stringify({ name, handle: uniqueHandle(handle), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }),
      })
    ).body;
  const agA = await mkAgent('文件员', 'fp');
  const agB = await mkAgent('旁观员', 'fpb');
  const agentId = agA.id;
  const mkChat = async (b) => (await api('/api/chats', { method: 'POST', body: JSON.stringify(b) })).body;
  const chat = await mkChat({ kind: 'dm', members: [agA.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } });
  const chatOther = await mkChat({ kind: 'dm', members: [agB.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } });
  const fixtureChat = await mkChat({
    kind: 'group',
    title: '附件夹具',
    members: [agB.id],
    rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false, safe_mode: true },
  });
  const chatId = chat.id;
  const fixtureChatId = fixtureChat.id;
  const SELF = path.join(DATA, 'files', 'agents', agentId);

  const fixturePost = async (text, attachments) =>
    (
      await api(`/api/chats/${fixtureChatId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text, attachments }),
      })
    ).body?.userMessage ?? null;

  // 跨步骤复用：真实端点结果留作 SSR 夹具
  let fileMsg1 = null;
  let pathTextData = null;
  let textBlobData = null;
  let imageBlobData = null;
  let pdfBlobData = null;
  let binaryBlobData = null;
  let upText = null;
  let upPng = null;

  // ================================================================ #1 send_file
  await step(1, 'send_file 落消息附件带 path（= prepareSendFile 返回），blob/name/mime/size 保留', async () => {
    acts.length = 0;
    acts.push(
      { type: 'tools', calls: [{ name: 'write_file', args: { path: 'self/notes/plan.md', content: '第一版计划\n这是原始内容' } }] },
      { type: 'tools', calls: [{ name: 'send_file', args: { path: 'self/notes/plan.md' } }] },
      { type: 'text', text: '写好了，发你了' },
    );
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '写一份计划发我' }) });
    const list = await idle(chatId);
    fileMsg1 = (list ?? []).filter((m) => m.kind === 'file').pop();
    const att = fileMsg1?.body?.attachments?.[0];
    const p = filesMod.prepareSendFile(agentId, 'self/notes/plan.md');
    const blobFile = att ? (blobsMod.resolveBlob(att.blob, 'full') ?? blobsMod.resolveBlobAny(att.blob)) : null;
    const blobBytes = blobFile && fs.existsSync(blobFile.path) ? fs.readFileSync(blobFile.path) : null;
    const pBytes = p && !filesMod.isFileError(p) ? p.data : null;
    const pass =
      !!att &&
      !filesMod.isFileError(p) &&
      att.path === p.path &&
      p.path === 'self/notes/plan.md' &&
      typeof att.blob === 'string' &&
      att.blob.length === 64 &&
      /^[0-9a-f]{64}$/.test(att.blob) &&
      !!blobBytes &&
      !!pBytes &&
      blobBytes.equals(pBytes) &&
      att.name === p.name &&
      att.mime === p.mime &&
      att.size === p.bytes &&
      att.size === pBytes.length;
    return {
      pass,
      detail: `msg=${fileMsg1?.id} att=${JSON.stringify(att)} prepareSend=${filesMod.isFileError(p) ? JSON.stringify(p) : JSON.stringify({ path: p.path, name: p.name, mime: p.mime, bytes: p.bytes })} blobBytes=${blobBytes?.length} pBytes=${pBytes?.length}`,
    };
  });

  // ================================================================ #2 长回复兜底
  await step(2, '长回复自动兜底 file 卡附件带虚拟路径（与 trimmed.filePath / 落盘 w.path 一致）', async () => {
    const longReply = Array.from({ length: 800 }, (_, i) => `这是第 ${i + 1} 句，凑长度用的话。`).join('');
    acts.length = 0;
    acts.push({ type: 'text', text: longReply });
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '给我写长一点' }) });
    const list = await idle(chatId);
    const fallbackText = (list ?? []).filter((m) => m.senderKind === 'agent' && m.kind === 'text' && m.body?.trimmed?.filePath).pop();
    const fallbackFile = (list ?? []).filter((m) => m.senderKind === 'agent' && m.kind === 'file').pop();
    const att = fallbackFile?.body?.attachments?.[0];
    const fp = fallbackText?.body?.trimmed?.filePath;
    const diskPath = fp ? path.join(SELF, ...fp.replace(/^self\//, '').split('/')) : '';
    const pass =
      !!att &&
      !!fp &&
      att.path === fp &&
      /^self\/replies\/.+\.md$/.test(att.path) &&
      att.name === fp.split('/').pop() &&
      att.mime === 'text/markdown' &&
      att.size === Buffer.byteLength(longReply, 'utf8') &&
      /^[0-9a-f]{64}$/.test(att.blob ?? '') &&
      !!diskPath &&
      fs.existsSync(diskPath) &&
      fs.readFileSync(diskPath, 'utf8').length >= longReply.length;
    return { pass, detail: `att=${JSON.stringify(att)} fp=${fp} disk=${diskPath}` };
  });

  // ================================================================ #3 用户上传无 path
  await step(3, '用户上传（/api/upload + Composer 形状附件）无 path；服务端不补猜', async () => {
    upText = Buffer.from('用户上传的笔记内容\nline2', 'utf8');
    const up = await upload('user-note.txt', 'text/plain', upText);
    upPng = await upload('user-pic.png', 'image/png', PNG1X1);
    const posted = await fixturePost('用户上传附件', [
      { blob: up.body.blob, name: up.body.name, mime: up.body.mime, size: up.body.size },
    ]);
    const list = await msgs(fixtureChatId);
    const saved = list.find((m) => m.id === posted?.id);
    const att = saved?.body?.attachments?.[0];
    const upNoPath = !Object.prototype.hasOwnProperty.call(up.body ?? {}, 'path');
    const attNoPath = !!att && !Object.prototype.hasOwnProperty.call(att, 'path');
    const pass =
      up.status === 200 &&
      up.body?.ok === true &&
      typeof up.body?.blob === 'string' &&
      upNoPath &&
      !!att &&
      attNoPath &&
      att.blob === up.body.blob &&
      att.name === 'user-note.txt' &&
      att.size === upText.length;
    USER_MSG_ID = posted?.id ?? '';
    return { pass, detail: `uploadPathKey=${!upNoPath} att=${JSON.stringify(att)} msg=${USER_MSG_ID}` };
  });

  // ================================================================ #4 旧附件无 path
  await step(4, '旧附件（无 path）仍走 blob 预览；不用 name 反推路径 / 不拿前端 name 判型', async () => {
    const oldMsg = await fixturePost('旧附件', [
      {
        blob: upText ? sha256(upText) : '0'.repeat(64),
        name: 'self/looks-like-a-path.md',
        mime: 'text/markdown',
        size: upText?.length ?? 0,
      },
    ]);
    const saved = (await msgs(fixtureChatId)).find((m) => m.id === oldMsg?.id);
    const att = saved?.body?.attachments?.[0];
    const r = await attGet(oldMsg.id, 0, fixtureChatId);
    const pass =
      !!att &&
      !Object.prototype.hasOwnProperty.call(att, 'path') &&
      r.status === 200 &&
      r.body?.ok === true &&
      r.body?.kind === 'text' &&
      r.body?.text === upText.toString('utf8') &&
      typeof r.body?.path === 'string' &&
      /^(attachment:|blob:)/.test(r.body.path) &&
      !String(r.body.path).startsWith('self/') &&
      r.body?.name === 'self/looks-like-a-path.md';
    return { pass, detail: `msg=${oldMsg?.id} att=${JSON.stringify(att)} r=${r.status} ${JSON.stringify(r.body).slice(0, 200)}` };
  });

  // ================================================================ #5 端点只认证件三件套
  await step(5, '新端点只认 message+index+chat：不存在 / 跨 chat / index 非法 / 撤回 / 无附件 / 非对象或空 blob → 404；裸 hash 读不到', async () => {
    // 阳性对照（旧实现没有这个端点 → 404 → 本项必红）
    const positive = await attGet(USER_MSG_ID, 0, fixtureChatId);
    const deleted = await fixturePost('待撤回的附件', [
      { blob: sha256(upText ?? Buffer.from('x')), name: 'del.txt', mime: 'text/plain', size: upText?.length ?? 1 },
    ]);
    dbRun('UPDATE messages SET deleted = 1 WHERE id = ?', deleted?.id ?? 'none');
    const empty = await fixturePost('没有附件', []);
    const bad = await fixturePost('怪附件', [null, {}, 'str', { blob: '' }]);
    const badReqs = {
      nonexistent: await api(attQuery({ message: 'no-such-message', index: '0', chat: fixtureChatId })),
      wrongChat: await attGet(USER_MSG_ID, 0, chatOther.id),
      wrongChatEmpty: await api(attQuery({ message: USER_MSG_ID, index: '0', chat: '' })),
      neg: await attGet(USER_MSG_ID, '-1', fixtureChatId),
      float: await attGet(USER_MSG_ID, '1.5', fixtureChatId),
      text: await attGet(USER_MSG_ID, 'abc', fixtureChatId),
      emptyIdx: await attGet(USER_MSG_ID, '', fixtureChatId),
      outOfRange: await attGet(USER_MSG_ID, '99', fixtureChatId),
      missingIdx: await api(attQuery({ message: USER_MSG_ID, chat: fixtureChatId })),
      recalled: await attGet(deleted?.id, 0, fixtureChatId),
      noAtts: await attGet(empty?.id, 0, fixtureChatId),
      bareHash: await api(attQuery({ hash: upText ? sha256(upText) : '0'.repeat(64), chat: fixtureChatId })),
      hashAsMessage: await attGet(upText ? sha256(upText) : '0'.repeat(64), 0, fixtureChatId),
    };
    const badAtts = {};
    for (let i = 0; i < 4; i++) badAtts['bad' + i] = await attGet(bad?.id, i, fixtureChatId);
    const all404 = [...Object.values(badReqs), ...Object.values(badAtts)].every((r) => r.status === 404);
    const noLeak = !Object.values(badReqs).some((r) => String(r.text).includes('用户上传的笔记内容'));
    const pass = positive.status === 200 && positive.body?.kind === 'text' && all404 && noLeak;
    return {
      pass,
      detail: `positive=${positive.status} statuses=${JSON.stringify(Object.fromEntries(Object.entries(badReqs).map(([k, v]) => [k, v.status])))} badAtts=${JSON.stringify(Object.fromEntries(Object.entries(badAtts).map(([k, v]) => [k, v.status])))}`,
    };
  });

  // ================================================================ #6 同 chat 合法附件 / 缺 blob / 跨 chat
  await step(6, '同 chat 合法附件 → 找到 blob 可预览；缺 blob → 404；跨 chat 拿别人 messageId 拒', async () => {
    const valid = await attGet(USER_MSG_ID, 0, fixtureChatId);
    const missingHash = sha256('no-such-blob-for-file-preview-accept');
    const missing = await fixturePost('缺 blob', [{ blob: missingHash, name: 'ghost.txt', mime: 'text/plain', size: 1 }]);
    const missingRes = await attGet(missing?.id, 0, fixtureChatId);
    const cross1 = await attGet(USER_MSG_ID, 0, chatOther.id);
    const cross2 = await attGet(missing?.id, 0, chatId);
    const pass =
      valid.status === 200 &&
      valid.body?.kind === 'text' &&
      valid.body?.downloadUrl === `/api/blobs/${upText ? sha256(upText) : ''}` &&
      valid.body?.path === `attachment:${USER_MSG_ID}/0` &&
      missingRes.status === 404 &&
      cross1.status === 404 &&
      cross2.status === 404;
    return { pass, detail: `valid=${valid.status} ${JSON.stringify(valid.body).slice(0, 220)} missing=${missingRes.status} cross=${cross1.status}/${cross2.status}` };
  });

  // ================================================================ #7 文本分支
  await step(7, '文本预览：md/txt/json/csv 都走 text + 同 FilePreviewResult；64KiB 上限；UTF-8 中文边界不碎字', async () => {
    const mk = async (name, mime, buf) => {
      const up = await upload(name, mime, buf);
      if (up.status !== 200) return { up };
      const msg = await fixturePost(name, [{ blob: up.body.blob, name: up.body.name, mime: up.body.mime, size: up.body.size }]);
      return { up, msg };
    };
    const mdBody = '# 标题\n\n正文里的话\n';
    const md = await mk('readme.md', 'text/markdown', Buffer.from(mdBody));
    const mdR = await attGet(md.msg?.id, 0, fixtureChatId);
    const txt = await mk('note.txt', 'text/plain', Buffer.from('纯文本内容'));
    const txtR = await attGet(txt.msg?.id, 0, fixtureChatId);
    const jsonBody = JSON.stringify({ a: 1, list: ['x', '中文'] });
    const js = await mk('data.json', 'application/json', Buffer.from(jsonBody));
    const jsR = await attGet(js.msg?.id, 0, fixtureChatId);
    const csv = await mk('rows.csv', 'text/csv', Buffer.from('a,b\n1,中文\n'));
    const csvR = await attGet(csv.msg?.id, 0, fixtureChatId);

    // 边界 fixture：65535 个 ASCII + '中' 的后半截/下一个字符 → 前 64KiB 落在 '中' 的 3 字节中间
    const cutBody = 'a'.repeat(65535) + '中' + 'b'.repeat(100);
    const cut = await mk('cut-utf8.txt', 'text/plain', Buffer.from(cutBody, 'utf8'));
    const cutR = await attGet(cut.msg?.id, 0, fixtureChatId);
    // 完整 '中' 恰好落在 64KiB 末尾的对照
    const fitBody = 'a'.repeat(65536 - 3) + '中' + 'z'.repeat(20);
    const fit = await mk('fit-utf8.txt', 'text/plain', Buffer.from(fitBody, 'utf8'));
    const fitR = await attGet(fit.msg?.id, 0, fixtureChatId);

    const allTexts = [mdR, txtR, jsR, csvR];
    const textShapeOK = allTexts.every(
      (r) =>
        r.status === 200 &&
        r.body?.ok === true &&
        r.body?.kind === 'text' &&
        r.body?.mime === 'text/plain; charset=utf-8' &&
        r.body?.encoding === 'utf-8' &&
        typeof r.body?.text === 'string' &&
        typeof r.body?.bytes === 'number' &&
        typeof r.body?.path === 'string' &&
        /^(attachment:|blob:)/.test(r.body.path) &&
        String(r.body?.downloadUrl).startsWith('/api/blobs/'),
    );
    const contentsOK =
      mdR.body?.text === mdBody &&
      txtR.body?.text === '纯文本内容' &&
      jsR.body?.text === jsonBody &&
      csvR.body?.text === 'a,b\n1,中文\n';
    const limitOK = cutR.body?.kind === 'text' && cutR.body?.truncated === true && cutR.body?.bytes === Buffer.byteLength(cutBody, 'utf8');
    const noBroken =
      cutR.body?.text === 'a'.repeat(65535) &&
      !String(cutR.body?.text ?? '').includes('\uFFFD') &&
      fitR.body?.text === 'a'.repeat(65536 - 3) + '中' &&
      !String(fitR.body?.text ?? '').includes('\uFFFD');
    const pass = textShapeOK && contentsOK && limitOK && noBroken;
    textBlobData = txtR.body;
    return {
      pass,
      detail: `statuses=${allTexts.map((r) => r.status).join(',')} kinds=${allTexts.map((r) => r.body?.kind).join(',')} cut=${cutR.status}/${cutR.body?.kind}/${cutR.body?.bytes}/${cutR.body?.text?.length}/${String(cutR.body?.text ?? '').slice(-3)} fit=${fitR.status}/${fitR.body?.text?.length}/${String(fitR.body?.text ?? '').slice(-2)}`,
    };
  });

  // ================================================================ #8 图片
  await step(8, '图片：kind=image + raw URL 指原 blob；>10MB 图片走 binary note', async () => {
    const pngUp = await upload('pic.png', 'image/png', PNG1X1);
    const pngMsg = await fixturePost('图', [{ blob: pngUp.body.blob, name: 'pic.png', mime: 'image/png', size: pngUp.body.size }]);
    const im = await attGet(pngMsg?.id, 0, fixtureChatId);
    const raw = await fetch(BASE + im.body?.downloadUrl);
    const rawBuf = Buffer.from(await raw.arrayBuffer());
    // 直接写一个 >10MB 的 .png 落盘 blob（/api/upload 上限 5MB，这里验的是预览分支）
    const big = Buffer.concat([PNG1X1.subarray(0, 8), Buffer.alloc(10 * 1024 * 1024 + 1 - 8, 7)]);
    const bigBlob = putBlobFile(big, '.png');
    const bigMsg = await fixturePost('大图', [{ blob: bigBlob.hash, name: 'huge.png', mime: 'image/png', size: big.length }]);
    const bigR = await attGet(bigMsg?.id, 0, fixtureChatId);
    const pass =
      pngUp.status === 200 &&
      im.status === 200 &&
      im.body?.kind === 'image' &&
      im.body?.mime === 'image/png' &&
      im.body?.bytes === PNG1X1.length &&
      im.body?.text === undefined &&
      im.body?.downloadUrl === `/api/blobs/${pngUp.body.blob}` &&
      raw.status === 200 &&
      String(raw.headers.get('content-type')).startsWith('image/png') &&
      rawBuf.equals(PNG1X1) &&
      bigR.status === 200 &&
      bigR.body?.kind === 'binary' &&
      bigR.body?.mime === 'application/octet-stream' &&
      bigR.body?.text === undefined &&
      /10MB/.test(String(bigR.body?.note ?? '')) &&
      /只给下载/.test(String(bigR.body?.note ?? '')) &&
      bigR.body?.downloadUrl === `/api/blobs/${bigBlob.hash}`;
    imageBlobData = im.body;
    return { pass, detail: `im=${im.status}/${im.body?.kind}/${im.body?.mime}/${im.body?.downloadUrl} raw=${raw.status}/${raw.headers.get('content-type')} big=${bigR.status}/${bigR.body?.kind}/${bigR.body?.note}` };
  });

  // ================================================================ #9 PDF / zip / 其它 binary
  await step(9, 'PDF 走抽文本分支；zip / 其它 binary 走 binary note，不假装能预览', async () => {
    const pdfBuf = cjkPdf('文件卡里的中文合同');
    const pdfUp = await upload('contract.pdf', 'application/pdf', pdfBuf);
    const pdfMsg = await fixturePost('pdf', [{ blob: pdfUp.body.blob, name: 'contract.pdf', mime: 'application/pdf', size: pdfUp.body.size }]);
    const pdfR = await attGet(pdfMsg?.id, 0, fixtureChatId);
    const zipBuf = Buffer.from('PK\u0003\u0004 fake zip payload');
    const zipUp = await upload('bundle.zip', 'application/zip', zipBuf);
    const zipMsg = await fixturePost('zip', [{ blob: zipUp.body.blob, name: 'bundle.zip', mime: 'application/zip', size: zipUp.body.size }]);
    const zipR = await attGet(zipMsg?.id, 0, fixtureChatId);
    const binBuf = Buffer.from([0, 1, 2, 3, 4, 5, 250, 251]);
    const binBlob = putBlobFile(binBuf, '.bin');
    const binMsg = await fixturePost('bin', [{ blob: binBlob.hash, name: 'raw.bin', mime: 'application/octet-stream', size: binBuf.length }]);
    const binR = await attGet(binMsg?.id, 0, fixtureChatId);
    const pass =
      pdfUp.status === 200 &&
      pdfR.status === 200 &&
      pdfR.body?.kind === 'pdf' &&
      pdfR.body?.mime === 'application/pdf' &&
      pdfR.body?.encoding === 'pdf' &&
      String(pdfR.body?.text ?? '').includes('文件卡里的中文合同') &&
      pdfR.body?.pages === 1 &&
      pdfR.body?.totalPages === 1 &&
      String(pdfR.body?.downloadUrl).startsWith('/api/blobs/') &&
      zipR.status === 200 &&
      zipR.body?.kind === 'binary' &&
      zipR.body?.mime === 'application/octet-stream' &&
      zipR.body?.text === undefined &&
      /只给下载/.test(String(zipR.body?.note ?? '')) &&
      binR.status === 200 &&
      binR.body?.kind === 'binary' &&
      binR.body?.text === undefined &&
      /只给下载/.test(String(binR.body?.note ?? ''));
    pdfBlobData = pdfR.body;
    binaryBlobData = zipR.body;
    return { pass, detail: `pdf=${pdfR.status}/${pdfR.body?.kind}/${pdfR.body?.pages}/${String(pdfR.body?.text ?? '').slice(0, 40)} zip=${zipR.status}/${zipR.body?.kind}/${zipR.body?.note} bin=${binR.status}/${binR.body?.kind}` };
  });

  // ================================================================ #10 fail-closed
  let htmlBlob = null;
  let svgBlob = null;
  let noExtBlob = null;
  let unknownBlob = null;
  await step(10, '无后缀 / 未知扩展 / .html / .svg → fail-closed binary + 只给下载；不采信前端 name/mime；无 dangerouslySetInnerHTML', async () => {
    const htmlBuf = Buffer.from('<!doctype html><html><script>alert("fp-html")</script></html>', 'utf8');
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert("fp-svg")</script></svg>', 'utf8');
    const noExtBuf = Buffer.from('没有后缀的 blob', 'utf8');
    const unknownBuf = Buffer.from('未知扩展名的 blob', 'utf8');
    htmlBlob = putBlobFile(htmlBuf, '.html');
    svgBlob = putBlobFile(svgBuf, '.svg');
    noExtBlob = putBlobFile(noExtBuf, '');
    unknownBlob = putBlobFile(unknownBuf, '.xyz');
    // 故意给「像无害类型」的前端 name / mime：判型只认落盘扩展名
    const atts = [
      { blob: htmlBlob.hash, name: 'innocent.txt', mime: 'text/plain', size: htmlBuf.length },
      { blob: svgBlob.hash, name: 'innocent.txt', mime: 'text/plain', size: svgBuf.length },
      { blob: noExtBlob.hash, name: 'fake.md', mime: 'text/markdown', size: noExtBuf.length },
      { blob: unknownBlob.hash, name: 'fake.png', mime: 'image/png', size: unknownBuf.length },
    ];
    const msg = await fixturePost('不信任 name/mime', atts);
    const rows = [];
    for (let i = 0; i < 4; i++) rows.push(await attGet(msg?.id, i, fixtureChatId));
    const allFailClosed = rows.every(
      (r) =>
        r.status === 200 &&
        r.body?.ok === true &&
        r.body?.kind === 'binary' &&
        r.body?.mime === 'application/octet-stream' &&
        r.body?.text === undefined &&
        /只给下载/.test(String(r.body?.note ?? '')) &&
        r.body?.downloadUrl === '/api/blobs/' + atts[rows.indexOf(r)]?.blob,
    );
    const nameEchoed = rows.every((r, i) => r.body?.name === atts[i].name);
    // 下载口：每一类都 200 且是附件式 octet-stream，绝不 inline HTML/SVG
    const downloads = [];
    for (let i = 0; i < 4; i++) {
      const r = await fetch(BASE + `/api/blobs/${atts[i].blob}`);
      const buf = Buffer.from(await r.arrayBuffer());
      downloads.push({
        status: r.status,
        ct: r.headers.get('content-type'),
        nosniff: r.headers.get('x-content-type-options'),
        cd: r.headers.get('content-disposition'),
        buf,
      });
    }
    const expectedBufs = [htmlBuf, svgBuf, noExtBuf, unknownBuf];
    const dlOK = downloads.every(
      (d, i) =>
        d.status === 200 &&
        d.ct === 'application/octet-stream' &&
        d.nosniff === 'nosniff' &&
        String(d.cd ?? '').startsWith('attachment;') &&
        /\bfilename="/.test(String(d.cd ?? '')) &&
        d.buf.equals(expectedBufs[i]),
    );
    const htmlLikeNotes = /html/i.test(String(rows[0].body?.note ?? '')) && /svg/i.test(String(rows[1].body?.note ?? ''));
    const noInner = [...fs.readdirSync(path.join(ROOT, 'apps', 'web', 'src'), { recursive: true })].filter((f) => /\.(tsx?|jsx?)$/.test(String(f))).every((f) => !fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', String(f)), 'utf8').includes('dangerouslySetInnerHTML'));
    const pass = rows.every((r) => r.status === 200) && allFailClosed && nameEchoed && dlOK && htmlLikeNotes && noInner;
    return {
      pass,
      detail: `rows=${rows.map((r) => `${r.status}/${r.body?.kind}/${r.body?.mime}/${r.body?.note ?? ''}`).join(' | ')} dl=${downloads.map((d) => `${d.status}/${d.ct}/${d.nosniff}/${d.cd}`).join(' | ')} innerHTMLfree=${noInner}`,
    };
  });

  // ---------------------------------------------------------------- #12 路径点击（先做，文件还在）
  await step(12, '点有 path 的附件卡：self → openPreview(path, senderId)（带 active chat 成员校验）；shared/extra 不带 agent；不再 target=_blank', async () => {
    const b = needBundle();
    const target = b.attachmentOpenTarget;
    const msgIdentity = { id: fileMsg1?.id ?? 'm', senderId: agentId };
    const selfT = target?.('self/notes/plan.md', msgIdentity, 0, 'plan.md');
    const sharedT = target?.('shared/docs/a.md', msgIdentity, 1, 'a.md');
    const extraT = target?.('extra/docs/b.md', msgIdentity, 2, 'b.md');
    const bads = ['self', 'selfish/x.md', ' self/a.md', 'SELF/a.md', '/self/a.md', 'self\\a.md', '', undefined].map((p) => target?.(p, msgIdentity, 0, 'n.bin'));
    const targetOK =
      same(selfT, { kind: 'preview', path: 'self/notes/plan.md', agent: agentId }) &&
      sharedT?.kind === 'preview' &&
      sharedT?.path === 'shared/docs/a.md' &&
      sharedT?.agent === undefined &&
      extraT?.kind === 'preview' &&
      extraT?.path === 'extra/docs/b.md' &&
      extraT?.agent === undefined &&
      bads.every((t) => t?.kind === 'blob-preview');
    // SSR 真渲染：file 附件卡是 <button type="button">，没有 target=_blank
    const msg = {
      id: fileMsg1?.id ?? 'm-file',
      chatId,
      sessionId: 's',
      seq: 10,
      senderKind: 'agent',
      senderId: agentId,
      kind: 'file',
      status: 'done',
      attemptIdx: 0,
      roundToken: null,
      createdAt: Date.now(),
      completedAt: Date.now(),
      body: { text: 'plan.md', attachments: [{ blob: 'a'.repeat(64), name: 'plan.md', mime: 'text/markdown', size: 12, path: 'self/notes/plan.md' }], mentions: [], replyTo: null },
    };
    seedStore({ me: { id: 'user:june', name: '六月', avatar: null }, agents: [agA, agB], messages: [msg], streaming: {}, reasoning: {}, hiddenNotices: {}, replyTo: null });
    const htmlFile = renderToStaticMarkup(h(b.MessageBubble, { msg, showName: true }));
    const tag = classTag(htmlFile, b.mbStyles?.attachFile);
    const buttonOK = tag.startsWith('<button') && /\btype="button"/.test(tag) && !/\btarget=/.test(tag) && htmlFile.includes('plan.md');
    // 真 HTTP：self 预览带 chat 成员校验（成员 200 / 非成员 403）
    const m1 = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/notes/plan.md', agent: agentId, chat: chatId }).toString()}`);
    const m2 = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/notes/plan.md', agent: agentId, chat: fixtureChatId }).toString()}`);
    const pvSource = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'PreviewBody.tsx'), 'utf8');
    const passSpeakerCheck = m1.status === 200 && m1.body?.kind === 'text' && m2.status === 403;
    const wiring = /api\s*\.\s*filePreview\s*\(/.test(pvSource) && /activeChatId/.test(pvSource);
    pathTextData = m1.body;
    // old path / memory rail previews still work (also #15, here just smoke)
    const memStateOK = b.useStore.getState().openPreview.length <= 2;
    return {
      pass: targetOK && buttonOK && passSpeakerCheck && wiring && memStateOK,
      detail: `self=${JSON.stringify(selfT)} sharedAgent=${sharedT?.agent} bads=${bads.map((x) => x?.kind).join(',')} tag=${tag.slice(0, 140)} member=${m1.status} nonmember=${m2.status} wiring=${wiring}`,
    };
  });

  // ---------------------------------------------------------------- #13 无 path 点击
  await step(13, '点无 path 附件：openBlobPreview(msg.id, index) 进右栏 blob-preview，文本/图片可看可下，不是新标签页', async () => {
    const b = needBundle();
    const target = b.attachmentOpenTarget;
    const msgIdentity = { id: USER_MSG_ID, senderId: agentId };
    const t1 = target?.(undefined, msgIdentity, 0, 'user-note.txt');
    const t2 = target?.('self', msgIdentity, 1, 'x');
    const targetOK =
      same(t1, { kind: 'blob-preview', messageId: USER_MSG_ID, index: 0, name: 'user-note.txt' }) && t2?.kind === 'blob-preview' && t2?.index === 1;
    // store 真状态机：openBlobPreview → railContent blob-preview + preview 仍为空 + 展开 files 页
    const store = b.useStore;
    store.setState({ railContent: null, preview: null, railOpen: false, railTab: 'members' });
    store.getState().openBlobPreview(USER_MSG_ID, 2, 'user-note.txt');
    const s1 = store.getState();
    const railOK =
      s1.railOpen === true &&
      s1.railTab === 'files' &&
      s1.preview === null &&
      s1.railContent?.kind === 'blob-preview' &&
      s1.railContent?.messageId === USER_MSG_ID &&
      s1.railContent?.index === 2 &&
      s1.railContent?.name === 'user-note.txt';
    store.getState().openBlobPreview(USER_MSG_ID, 2);
    const s2 = store.getState();
    const noNameOK = s2.railContent?.kind === 'blob-preview' && s2.railContent?.index === 2 && s2.preview === null;
    // SSR 无 path 附件卡：仍是 button，没有 target=_blank
    const msg = {
      id: USER_MSG_ID,
      chatId: fixtureChatId,
      sessionId: 's',
      seq: 11,
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      status: 'done',
      attemptIdx: 0,
      roundToken: null,
      createdAt: Date.now(),
      completedAt: null,
      body: { text: '用户上传附件', attachments: [{ blob: upText ? sha256(upText) : '0'.repeat(64), name: 'user-note.txt', mime: 'text/plain', size: upText?.length ?? 0 }], mentions: [], replyTo: null },
    };
    seedStore({ me: { id: 'user:june', name: '六月', avatar: null }, agents: [agA, agB], messages: [msg], streaming: {}, reasoning: {}, hiddenNotices: {}, replyTo: null });
    const htmlUser = renderToStaticMarkup(h(b.MessageBubble, { msg, showName: true }));
    const tagU = classTag(htmlUser, b.mbStyles?.attachFile);
    const buttonOK = tagU.startsWith('<button') && /\btype="button"/.test(tagU) && !/\btarget=/.test(tagU);
    // 真 HTTP：无 path 消息走 blob 预览可看 + 下载 URL 指 /api/blobs/<hash>；图片也走 image
    const txtR = await attGet(USER_MSG_ID, 0, fixtureChatId);
    const pngMsg = await fixturePost('无 path 图', [{ blob: upPng?.body?.blob, name: 'user-pic.png', mime: 'image/png', size: upPng?.body?.size ?? 0 }]);
    const imgR = await attGet(pngMsg?.id, 0, fixtureChatId);
    const passHTTP =
      txtR.status === 200 &&
      txtR.body?.kind === 'text' &&
      txtR.body?.downloadUrl === `/api/blobs/${sha256(upText ?? Buffer.from(''))}` &&
      imgR.status === 200 &&
      imgR.body?.kind === 'image' &&
      imgR.body?.downloadUrl === `/api/blobs/${upPng?.body?.blob}`;
    return { pass: targetOK && railOK && noNameOK && buttonOK && passHTTP, detail: `t1=${JSON.stringify(t1)} t2=${JSON.stringify(t2)} rail=${JSON.stringify(s1.railContent)} preview=${JSON.stringify(s1.preview)} tag=${tagU.slice(0, 130)} txt=${txtR.status}/${txtR.body?.kind} img=${imgR.status}/${imgR.body?.kind}` };
  });

  // ---------------------------------------------------------------- #15 RailContent 四态
  await step(15, 'RailContent 四态（memory/preview/blob-preview/null，无 fallback）+ railTitle/railWidth/railLevel；旧 path/memory 不回归', async () => {
    const b = needBundle();
    const R = railMod;
    const memory = { kind: 'memory', agentId: 'a1' };
    const preview = { kind: 'preview', path: 'self/x/y.md', agent: 'a1' };
    const blobNamed = { kind: 'blob-preview', messageId: 'm1', index: 0, name: '合同.txt' };
    const blobUnnamed = { kind: 'blob-preview', messageId: 'm1', index: 1 };
    const pure =
      R.railLevel(null) === 0 &&
      R.railLevel(memory) === 1 &&
      R.railLevel(preview) === 1 &&
      R.railLevel(blobNamed) === 1 &&
      R.railLevel(blobUnnamed) === 1 &&
      R.railWidth(null, 240, 520, true, 1920, 268) === 240 &&
      R.railWidth(memory, 240, 520, true, 1920, 268) === 520 &&
      R.railWidth(preview, 240, 520, true, 1920, 268) === 520 &&
      R.railWidth(blobNamed, 240, 520, true, 1920, 268) === 520 &&
      R.railWidth(blobUnnamed, 240, 520, true, 1920, 268) === 520 &&
      R.railWidth(blobNamed, 240, 520, false, 1920, 268) === 0 &&
      R.railWidth(blobNamed, 240, 820, true, 1100, 268) === 552 &&
      R.targetWidth(blobNamed, 240, 520) === 520 &&
      R.railTitle(null) === '' &&
      R.railTitle(memory, '千问') === '千问 的记忆' &&
      R.railTitle(memory) === 'Agent 的记忆' &&
      R.railTitle(preview) === 'y.md' &&
      R.railTitle(blobNamed) === '合同.txt' &&
      R.railTitle(blobUnnamed) === '文件' &&
      R.railTitle({ kind: 'blob-preview', messageId: 'm1', index: 0, name: '' }) === '文件';
    // store 真状态机
    const store = b.useStore;
    store.setState({ railContent: null, preview: null, railOpen: false, railTab: 'members' });
    store.getState().openPreview('self/x/y.md', 'a1');
    const a = store.getState();
    const previewOK =
      a.railOpen === true &&
      a.railTab === 'files' &&
      a.preview?.path === 'self/x/y.md' &&
      a.preview?.agent === 'a1' &&
      a.railContent?.kind === 'preview' &&
      a.railContent?.path === 'self/x/y.md' &&
      a.railContent?.agent === 'a1' &&
      !Object.prototype.hasOwnProperty.call(a.railContent, 'fallback') &&
      !Object.prototype.hasOwnProperty.call(a.preview, 'fallback');
    store.getState().openBlobPreview('m9', 3, 'n.txt');
    const c = store.getState();
    const blobOK =
      c.railOpen === true &&
      c.railTab === 'files' &&
      c.preview === null &&
      c.railContent?.kind === 'blob-preview' &&
      c.railContent?.messageId === 'm9' &&
      c.railContent?.index === 3 &&
      c.railContent?.name === 'n.txt' &&
      !('path' in c.railContent) &&
      !('fallback' in c.railContent);
    store.getState().openRail({ kind: 'memory', agentId: 'a1' });
    const d = store.getState();
    const memOK = d.railContent?.kind === 'memory' && d.railContent?.agentId === 'a1' && d.preview === null;
    store.getState().openRail({ kind: 'preview', path: 'shared/a.md' });
    const e = store.getState();
    const railPreviewOK = e.railContent?.kind === 'preview' && e.preview?.path === 'shared/a.md' && e.preview?.agent === undefined;
    store.getState().backToNav();
    const n1 = store.getState();
    store.getState().focusFiles({ root: 'files', dir: '' });
    const n2 = store.getState();
    store.getState().setRailTab('members');
    const n3 = store.getState();
    const navOK = n1.railContent === null && n1.preview === null && n2.railContent === null && n2.preview === null && n3.railContent === null && n3.preview === null;
    const storeSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'store.ts'), 'utf8');
    const iface = (storeSrc.match(/type RailContent[\s\S]*?;/) ?? [''])[0];
    const railSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'rail.ts'), 'utf8');
    const railTypeStart = railSrc.indexOf('export type RailContent =');
    const railType = railTypeStart >= 0 ? railSrc.slice(railTypeStart, railSrc.indexOf('\n\n', railTypeStart)) : '';
    const noFallback = !/fallback/i.test(railType) && /blob-preview/.test(railType) && /messageId: string; index: number; name\?: string/.test(railType) && /openPreview: \(path: string, agent\?: string\) => void/.test(storeSrc) && !/openPreview\(path: string, agent\?: string,/.test(storeSrc);
    return { pass: pure && previewOK && blobOK && memOK && railPreviewOK && navOK && noFallback, detail: `pure=${pure} previewOK=${previewOK} blobOK=${blobOK} memOK=${memOK} railPreviewOK=${railPreviewOK} navOK=${navOK} noFallback=${noFallback} type=${railType.slice(0, 100)}` };
  });

  // ---------------------------------------------------------------- #16 PreviewBody 两源共用
  await step(16, 'PreviewBody 两源共用文本/PDF/图片/binary/下载脚；path 失效只提示「原文件已删除」；下载分别 /api/files/raw 与 /api/blobs/:hash', async () => {
    const b = needBundle();
    if (!b.PreviewView) return { pass: false, detail: 'PreviewView 未导出' };
    const PV = b.PreviewView;
    const render = (source, state) => renderToStaticMarkup(h(PV, { source, state }));
    // 给 path 源放齐四种 kind（在 self 里直接放文件，previewFile 只读盘）
    const docsDir = path.join(SELF, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'plain.txt'), '路径源纯文本');
    fs.writeFileSync(path.join(docsDir, 'guide.md'), '# 指南标题\n\n路径源 Markdown 正文');
    fs.writeFileSync(path.join(docsDir, 'contract.pdf'), cjkPdf('路径源 PDF 中文'));
    fs.writeFileSync(path.join(docsDir, 'pic.png'), PNG1X1);
    fs.writeFileSync(path.join(docsDir, 'data.zip'), Buffer.from('PK\u0003\u0004 path zip'));
    const pathOf = async (p) => {
      const r = await api(`/api/files/preview?${new URLSearchParams({ path: p, agent: agentId, chat: chatId }).toString()}`);
      return r.body;
    };
    const pathTxt = await pathOf('self/docs/plain.txt');
    const pathMd = await pathOf('self/docs/guide.md');
    const pathPdf = await pathOf('self/docs/contract.pdf');
    const pathImg = await pathOf('self/docs/pic.png');
    const pathBin = await pathOf('self/docs/data.zip');
    const blobTxt = (await api(attQuery({ message: USER_MSG_ID, index: String(0), chat: fixtureChatId }))).body;
    // blob 源 Markdown 也验一份（上传真正的 .md blob + 附件 name 以 .md 结尾 → isMarkdownPreview 才为真）
    const mdBlobBuf = Buffer.from('# BLOB 标题\n\nblob md 正文');
    const mdBlobUp = await upload('blob-guide.md', 'text/markdown', mdBlobBuf);
    const mdBlobMsg = await fixturePost('blob md', [{ blob: mdBlobUp.body.blob, name: 'blob-guide.md', mime: 'text/markdown', size: mdBlobUp.body.size }]);
    const blobMd = (await api(attQuery({ message: mdBlobMsg?.id, index: String(0), chat: fixtureChatId }))).body;
    const srcPath = (p, agent = agentId) => ({ kind: 'preview', path: p, agent });
    const srcBlob = { kind: 'blob-preview', messageId: USER_MSG_ID, index: 0, name: 'user-note.txt' };
    const S = (data) => ({ loading: false, data, err: '', gone: false });

    const hPathTxt = render(srcPath('self/docs/plain.txt'), S(pathTxt));
    const hPathMd = render(srcPath('self/docs/guide.md'), S(pathMd));
    const hPathPdf = render(srcPath('self/docs/contract.pdf'), S(pathPdf));
    const hPathImg = render(srcPath('self/docs/pic.png'), S(pathImg));
    const hPathBin = render(srcPath('self/docs/data.zip'), S(pathBin));
    const hBlobTxt = render(srcBlob, S(blobTxt));
    const hBlobMd = render({ kind: 'blob-preview', messageId: mdBlobMsg?.id, index: 0, name: 'blob-guide.md' }, S(blobMd));
    const hBlobPdf = render({ kind: 'blob-preview', messageId: 'm', index: 0 }, S(pdfBlobData));
    const hBlobImg = render({ kind: 'blob-preview', messageId: 'm', index: 0 }, S(imageBlobData));
    const hBlobBin = render({ kind: 'blob-preview', messageId: 'm', index: 0 }, S(binaryBlobData));

    const banner = '原文件（可能已更新）';
    const pathBanner = [hPathTxt, hPathMd, hPathPdf, hPathImg, hPathBin].every((x) => x.includes(banner));
    const noBlobBanner = [hBlobTxt, hBlobMd, hBlobPdf, hBlobImg, hBlobBin].every((x) => !x.includes(banner));
    const textOK =
      hPathTxt.includes('<pre') && hPathTxt.includes('路径源纯文本') && hBlobTxt.includes('<pre') && hBlobTxt.includes('用户上传的笔记内容');
    const mdOK =
      /<h1[^>]*>.*指南标题/.test(hPathMd) &&
      hPathMd.includes('路径源 Markdown 正文') &&
      /<h1[^>]*>.*BLOB 标题/.test(hBlobMd) &&
      hBlobMd.includes('blob md 正文');
    const pdfOK = hPathPdf.includes('<pre') && hPathPdf.includes('路径源 PDF 中文') && hPathPdf.includes('pdf 共 1 页') && hBlobPdf.includes('<pre') && hBlobPdf.includes('文件卡里的中文合同');
    // React SSR 会把 src 里的 & 转成 &amp;：path 的 raw 地址带 &agent=，按转义后的前缀判
    const imgOK =
      hPathImg.includes('<img') &&
      hPathImg.includes('src="/api/files/raw?') &&
      hPathImg.includes(encodeURIComponent('self/docs/pic.png')) &&
      hBlobImg.includes('<img') &&
      hBlobImg.includes(`src="${imageBlobData?.downloadUrl}"`);
    const binOK = hPathBin.includes('只给下载') && hBlobBin.includes('只给下载'); // binary 不渲染正文
    const pathDl = hPathTxt.includes('/api/files/raw?') && hPathTxt.includes('download=1');
    const blobDl = hBlobTxt.includes(`href="/api/blobs/${sha256(upText ?? Buffer.from(''))}"`) && hBlobTxt.includes('下载');
    const pathDlAll = [hPathTxt, hPathMd, hPathPdf, hPathImg, hPathBin].every((x) => x.includes('/api/files/raw?'));
    const blobDlAll = [hBlobTxt, hBlobMd, hBlobPdf, hBlobImg, hBlobBin].every((x) => /href="\/api\/blobs\/[0-9a-f]{64}"/.test(x));
    // 失效 state：只留一句
    const hGone = render(srcPath('self/docs/plain.txt'), { loading: false, data: null, err: '', gone: true });
    const goneOK = hGone.includes('原文件已删除') && !hGone.includes(banner) && !hGone.includes('<pre') && !hGone.includes('<img') && !hGone.includes('下载');
    // 非 gone 的限流错误照原样显示
    const h429 = render(srcPath('self/docs/plain.txt'), { loading: false, data: null, err: '预览请求太频繁了，喘口气再点', gone: false });
    const errOK = h429.includes('预览请求太频繁了，喘口气再点') && !h429.includes('原文件已删除');
    // 分支不重复：组件源码里每种 kind 只有一处渲染 / 两个 API 各一处
    const pvSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'PreviewBody.tsx'), 'utf8');
    const counts = {
      text: (pvSrc.match(/data\.kind === 'text'/g) ?? []).length,
      pdf: (pvSrc.match(/data\.kind === 'pdf'/g) ?? []).length,
      image: (pvSrc.match(/data\.kind === 'image'/g) ?? []).length,
      binary: (pvSrc.match(/data\.kind === 'binary'/g) ?? []).length,
      filePreview: (pvSrc.match(/api\s*\.\s*filePreview\s*\(/g) ?? []).length,
      attachmentPreview: (pvSrc.match(/api\s*\.\s*attachmentPreview\s*\(/g) ?? []).length,
    };
    const oneEach = counts.text === 1 && counts.pdf === 1 && counts.image === 1 && counts.binary === 1 && counts.filePreview === 1 && counts.attachmentPreview === 1;
    const pass = pathBanner && noBlobBanner && textOK && mdOK && pdfOK && imgOK && binOK && pathDl && blobDl && pathDlAll && blobDlAll && goneOK && errOK && oneEach;
    return { pass, detail: `pathBanner=${pathBanner} noBlobBanner=${noBlobBanner} text=${textOK} md=${mdOK} pdf=${pdfOK} img=${imgOK} bin=${binOK} pathDl=${pathDl} blobDl=${blobDl} pathDlAll=${pathDlAll} blobDlAll=${blobDlAll} gone=${goneOK} err=${errOK} counts=${JSON.stringify(counts)}` };
  });

  // ---------------------------------------------------------------- #14 A7 path 失效 / 改写（放在最后改/删文件）
  await step(14, 'A7：path 失效（不存在/不可读/变目录/path_outside/删除后旧卡）→ 右栏只「原文件已删除」，不调附件预览不读快照；改写仍在 → 当前文件 +「原文件（可能已更新）」', async () => {
    const b = needBundle();
    if (!b.PreviewView || !b.loadPreview || !b.classifyPreviewError) return { pass: false, detail: '预览导出缺失' };
    const att0 = fileMsg1?.body?.attachments?.[0];
    const src = b.attachmentOpenTarget(att0?.path, { id: fileMsg1?.id, senderId: agentId }, 0, att0?.name);
    const srcPath = { kind: 'preview', path: 'self/notes/plan.md', agent: agentId };
    // 1) 原文件还在但被改写：看当前文件 + 标识；快照还是旧内容
    fs.writeFileSync(path.join(SELF, 'notes', 'plan.md'), '改写后的计划\n新内容', 'utf8');
    const changed = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/notes/plan.md', agent: agentId, chat: chatId }).toString()}`);
    const snapshot = await attGet(fileMsg1?.id, 0, chatId);
    const hChanged = renderToStaticMarkup(h(b.PreviewView, { source: srcPath, state: { loading: false, data: changed.body, err: '', gone: false } }));
    const changedOK =
      changed.status === 200 &&
      changed.body?.kind === 'text' &&
      changed.body.text.includes('改写后的计划') &&
      changed.body.text.includes('新内容') &&
      !String(changed.body.text).includes('这是原始内容') &&
      snapshot.status === 200 &&
      String(snapshot.body?.text).includes('这是原始内容') &&
      !String(snapshot.body?.text).includes('改写后的计划') &&
      hChanged.includes('改写后的计划') &&
      hChanged.includes('原文件（可能已更新）');
    // 2) 删除原文件：真实 HTTP 错误 → 分类 → gone；快照预览仍在（证明「不降级」是客户端行为）
    fs.unlinkSync(path.join(SELF, 'notes', 'plan.md'));
    const goneR = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/notes/plan.md', agent: agentId, chat: chatId }).toString()}`);
    const errObj = (r) => ({ status: r.status, body: r.body, message: r.body?.error ?? r.body?.message ?? `HTTP ${r.status}` });
    const clsGone = b.classifyPreviewError('preview', errObj(goneR));
    const snapAfter = await attGet(fileMsg1?.id, 0, chatId);
    // 3) 其它 FileError：变目录 / 越界（真 HTTP）
    const dirR = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/notes', agent: agentId, chat: chatId }).toString()}`);
    const outsideR = await api(`/api/files/preview?${new URLSearchParams({ path: 'self/../app.db', agent: agentId, chat: chatId }).toString()}`);
    const clsDir = b.classifyPreviewError('preview', errObj(dirR));
    const clsOut = b.classifyPreviewError('preview', errObj(outsideR));
    // 4) 真实 loadPreview（stub client 记录调用）：path 失效只调 filePreview，不调 attachmentPreview，不降级
    const calls = [];
    const stubClient = {
      filePreview: async () => {
        calls.push('filePreview');
        throw errObj(goneR);
      },
      attachmentPreview: async () => {
        calls.push('attachmentPreview');
        return snapshot.body;
      },
    };
    const loaded = await b.loadPreview(srcPath, chatId, stubClient);
    const noFallback = loaded.gone === true && loaded.data === null && loaded.err === '' && same(calls, ['filePreview']);
    // 其它错误不误判为 gone：429/401/403、编码/二进制/PDF 码照常
    const misc = [
      { status: 429, body: { error: '预览请求太频繁了，喘口气再点' } },
      { status: 401, body: { error: 'LAN_UNAUTHORIZED' } },
      { status: 403, body: { error: '这个 agent 不在当前会话里' } },
      { status: 400, body: { ok: false, code: 'encoding_unknown', error: 'encoding' } },
      { status: 415, body: { ok: false, code: 'binary', error: 'binary' } },
      { status: 400, body: { ok: false, code: 'pdf_broken', error: 'pdf' } },
    ].every((e) => b.classifyPreviewError('preview', e).gone === false && b.classifyPreviewError('preview', e).message.length > 0);
    const codesGone = ['not_found', 'is_dir', 'path_outside', 'invalid_path'].every(
      (c) => b.classifyPreviewError('preview', { status: c === 'not_found' ? 404 : 400, body: { ok: false, code: c, error: c } }).gone === true,
    );
    const goneMsg = b.classifyPreviewError('preview', errObj(goneR)).message === '原文件已删除';
    // blob 源永不 gone（即使错误码像 missing）
    const blobNeverGone = b.classifyPreviewError('blob-preview', errObj(goneR)).gone === false;
    const hGone = renderToStaticMarkup(h(b.PreviewView, { source: srcPath, state: { loading: false, data: null, err: '', gone: loaded.gone } }));
    const uiOnlyLine = hGone.includes('原文件已删除') && !hGone.includes('这是原始内容') && !hGone.includes('改写后的计划') && !hGone.includes('/api/blobs/') && !hGone.includes('下载');
    // 点击决策仍是 path（不因失效退回 blob）
    const stillPath = src?.kind === 'preview' && src.path === att0?.path && src.agent === agentId;
    // 5) 同 path 的预览已经开着时再点同一张卡也要重读：openPreview 每次写新 railContent 对象，
    //    PreviewBody 的 effect 依赖含 source / activeChatId（只依赖 key 字符串会在旧内容上卡住 —— 12-23 UI 手测抓到的 bug）
    const store = b.useStore;
    store.setState({ railContent: { kind: 'preview', path: srcPath.path, agent: agentId }, preview: { path: srcPath.path, agent: agentId }, railOpen: true, railTab: 'files' });
    const beforeReopen = store.getState().railContent;
    store.getState().openPreview(srcPath.path, agentId);
    const afterReopen = store.getState().railContent;
    const samePathNewRef = afterReopen !== beforeReopen && afterReopen?.kind === 'preview' && afterReopen.path === srcPath.path && afterReopen.agent === agentId;
    const previewBodySrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'PreviewBody.tsx'), 'utf8');
    const reloadOnSourceRef = previewBodySrc.includes('}, [key, source, activeChatId]);') && /loadPreview\(source, activeChatId\)/.test(previewBodySrc);
    const pass = changedOK && goneR.status === 404 && goneR.body?.code === 'not_found' && clsGone.gone === true && goneMsg && snapAfter.status === 200 && clsDir.gone === true && clsOut.gone === true && dirR.body?.code === 'is_dir' && outsideR.body?.code === 'path_outside' && noFallback && misc && codesGone && blobNeverGone && uiOnlyLine && stillPath && samePathNewRef && reloadOnSourceRef;
    return {
      pass,
      detail: `changed=${changedOK} gone=${goneR.status}/${goneR.body?.code}/${JSON.stringify(clsGone)} dir=${dirR.status}/${dirR.body?.code}/${JSON.stringify(clsDir)} outside=${outsideR.status}/${outsideR.body?.code}/${JSON.stringify(clsOut)} noFallback=${noFallback} calls=${calls.join(',')} misc=${misc} codes=${codesGone} blobNeverGone=${blobNeverGone} ui=${uiOnlyLine} stillPath=${stillPath} samePathNewRef=${samePathNewRef} reloadOnSourceRef=${reloadOnSourceRef}`,
    };
  });

  // ================================================================ #17（5b）共用 FileActionMenu · 同源动作表
  await step(
    17,
    '有 path 的附件右键菜单与 FilesPanel 共用 FileActionMenu 同源动作表：聊天文件卡为 预览/打开/打开文件位置/复制路径/塞进输入框（无删除）；FilesPanel 仍含 删除（confirm 文案沿用）；禁用文案沿用 FilesPanel',
    async () => {
      const b = needBundle();
      const famFile = path.join(ROOT, 'apps', 'web', 'src', 'components', 'FileActionMenu.tsx');
      const famSrc = fs.existsSync(famFile) ? fs.readFileSync(famFile, 'utf8') : '';
      const filesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'FilesPanel.tsx'), 'utf8');
      const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8');
      const builder = b.fileActionItems;
      const runner = b.runFileAction;
      if (typeof builder !== 'function' || typeof runner !== 'function' || typeof b.FileActionMenu !== 'function') {
        return { pass: false, detail: `导出缺失：fileActionItems=${typeof builder} runFileAction=${typeof runner} FileActionMenu=${typeof b.FileActionMenu}` };
      }
      const LABEL = { preview: '预览', open: '打开（系统默认软件）', reveal: '打开文件位置', 'copy-path': '复制路径', inject: '塞进输入框', delete: '删除（进回收站）', download: '下载' };
      const ids = (items) => (Array.isArray(items) ? items.map((it) => it.id) : []);
      const labelsOK = (items) => items.every((it) => it.label === LABEL[it.id]);
      const five = ['preview', 'open', 'reveal', 'copy-path', 'inject'];
      const six = [...five, 'delete'];

      // 附件（有 path）：self / shared / extra 同一张表 —— 5 项，无删除，全部可用且不带 hint
      const att = (p, isLocal = true) => builder({ surface: 'attachment', path: p, isLocal });
      const attSelf = att('self/notes/plan.md');
      const attShared = att('shared/docs/a.md');
      const attExtra = att('extra/docs/b.md');
      const attOK = [attSelf, attShared, attExtra].every(
        (items) => same(ids(items), five) && labelsOK(items) && items.every((it) => !it.disabled && it.hint === undefined && !it.destructive),
      );
      // 附件即使调用方误传 allowDelete 也绝不出现删除（六月 A4 v3：聊天窗口文件卡无删除）
      const attForce = builder({ surface: 'attachment', path: 'self/notes/plan.md', isLocal: true, allowDelete: true });
      const noDeleteAtt = !ids(attForce).includes('delete') && same(ids(attForce), five);

      // FilesPanel：含删除；删除项为 destructive、可用
      const fpFile = builder({ surface: 'files', path: 'self/docs/a.md', entryKind: 'file', allowDelete: true, isLocal: true });
      const fpDelete = fpFile.find((it) => it.id === 'delete');
      const fpOK =
        same(ids(fpFile), six) &&
        labelsOK(fpFile) &&
        fpFile.slice(0, 5).every((it) => !it.disabled && it.hint === undefined) &&
        !!fpDelete &&
        !fpDelete.disabled &&
        fpDelete.destructive === true;
      // 目录沿用现状：无「预览」，仍可删（非 extra）；extra 不出删除
      const fpDir = builder({ surface: 'files', path: 'self/docs/', entryKind: 'dir', allowDelete: true, isLocal: true });
      const fpExtra = builder({ surface: 'files', path: 'extra/资料/a.md', entryKind: 'file', allowDelete: false, isLocal: true });
      const dirOK = same(ids(fpDir), ['open', 'reveal', 'copy-path', 'inject', 'delete']) && labelsOK(fpDir);
      const extraOK = same(ids(fpExtra), five) && !ids(fpExtra).includes('delete') && labelsOK(fpExtra);

      // 同源：两处都 import 并调用同一个 fileActionItems / runFileAction，渲染同一个 FileActionMenu
      const importsShared = (src) => {
        const m = src.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/FileActionMenu\.tsx'/);
        return !!m && ['fileActionItems', 'runFileAction', 'FileActionMenu'].every((n) => new RegExp(`\\b${n}\\b`).test(m[1]));
      };
      const count = (src, re) => (src.match(re) ?? []).length;
      const sharedOK =
        importsShared(filesSrc) &&
        importsShared(bubbleSrc) &&
        count(filesSrc, /<FileActionMenu\b/g) === 1 &&
        count(bubbleSrc, /<FileActionMenu\b/g) === 1 &&
        /fileActionItems\(\{[^}]*surface:\s*'files'/.test(filesSrc) &&
        /fileActionItems\(\{[^}]*surface:\s*'attachment'/.test(bubbleSrc) &&
        /runFileAction\(/.test(filesSrc) &&
        /runFileAction\(/.test(bubbleSrc);
      // 不再是两份表：长文案只在 FileActionMenu.tsx 里；两处调用方都不再内联动作标签
      const labelsUnique =
        ['打开（系统默认软件）', '打开文件位置', '复制路径', '删除（进回收站）'].every(
          (label) => famSrc.includes(label) && !filesSrc.includes(label) && !bubbleSrc.includes(label),
        ) && ['预览', '塞进输入框', '下载'].every((label) => famSrc.includes(label));
      // 菜单壳：只有 FileActionMenu 里一处 <ContextMenu（传共用 items + ariaLabel）；气泡原有的消息菜单仍只有 1 处
      const shellOK =
        count(famSrc, /<ContextMenu\b/g) === 1 &&
        /ariaLabel=\{ariaLabel\}/.test(famSrc) &&
        /items=\{items\}/.test(famSrc) &&
        count(bubbleSrc, /<ContextMenu\b/g) === 1 &&
        !filesSrc.includes('<ContextMenu');

      // 执行器（stub 记录）：预览 / 打开 / 打开位置 / 复制路径 / 塞进输入框 / 下载 调对依赖与参数
      const r = actionRecorder();
      const blobHash = 'b'.repeat(64);
      await runner('preview', { surface: 'attachment', isLocal: false, path: 'self/notes/plan.md', agent: agentId, deps: r.deps });
      await runner('preview', { surface: 'attachment', isLocal: false, path: 'shared/docs/a.md', agent: agentId, deps: r.deps });
      await runner('preview', { surface: 'attachment', isLocal: false, blob: { messageId: 'm-1', index: 2, name: 'a.txt' }, deps: r.deps });
      await runner('open', { surface: 'attachment', isLocal: true, path: 'self/notes/plan.md', agent: agentId, deps: r.deps });
      await runner('open', { surface: 'files', isLocal: true, path: 'shared/docs/a.md', agent: agentId, deps: r.deps });
      await runner('reveal', { surface: 'attachment', isLocal: true, path: 'shared/docs/a.md', agent: agentId, deps: r.deps });
      await runner('reveal', { surface: 'files', isLocal: true, path: 'self/docs/plan.md', agent: agentId, deps: r.deps });
      await runner('copy-path', { surface: 'attachment', isLocal: true, path: 'extra/docs/b.md', deps: r.deps });
      await runner('inject', { surface: 'files', isLocal: true, path: 'shared/docs/a.md', deps: r.deps });
      await runner('download', { surface: 'attachment', isLocal: true, downloadUrl: `/api/blobs/${blobHash}`, name: 'a.bin', deps: r.deps });
      const wantCalls = [
        ['openPreview', 'self/notes/plan.md', agentId],
        ['openPreview', 'shared/docs/a.md', undefined],
        ['openBlobPreview', 'm-1', 2, 'a.txt'],
        ['fileOpen', 'self/notes/plan.md', agentId],
        ['fileOpen', 'shared/docs/a.md', undefined],
        ['fileReveal', 'shared/docs/a.md', undefined],
        ['fileReveal', 'self/docs/plan.md', agentId],
        ['copyText', 'extra/docs/b.md'],
        ['injectComposer', 'shared/docs/a.md'],
        ['startDownload', `/api/blobs/${blobHash}`, 'a.bin'],
      ];
      const execOK = same(r.calls, wantCalls) && !r.calls.some((c) => c[0] === 'confirm' || c[0] === 'fileDelete');

      // FilesPanel 删除：确认文案沿用 + fileDelete 参数 + 关匹配预览 + onDeleted 刷新；确认取消不删
      const del = actionRecorder({ railContent: () => ({ kind: 'preview', path: 'self/docs/plan.md', agent: agentId }) });
      let deleted = 0;
      await runner('delete', { surface: 'files', isLocal: false, path: 'self/docs/plan.md', name: 'plan.md', agent: agentId, onDeleted: () => { deleted += 1; }, deps: del.deps });
      const delOK =
        same(del.calls, [
          ['confirm', '删除「plan.md」？会移进回收站。'],
          ['fileDelete', 'self/docs/plan.md', agentId],
          ['closePreview'],
        ]) && deleted === 1;
      const cancel = actionRecorder();
      cancel.deps.confirm = (m) => {
        cancel.confirmMsg = m;
        return false;
      };
      let cancelDeleted = 0;
      await runner('delete', { surface: 'files', isLocal: true, path: 'self/docs/plan.md', name: 'plan.md', onDeleted: () => { cancelDeleted += 1; }, deps: cancel.deps });
      const cancelOK = cancel.confirmMsg === '删除「plan.md」？会移进回收站。' && cancel.calls.length === 0 && cancelDeleted === 0;
      // 附件执行器绝不删除（即使有人硬塞 delete id）
      const attDel = actionRecorder();
      let attDeleted = 0;
      await runner('delete', { surface: 'attachment', isLocal: true, path: 'self/notes/plan.md', name: 'plan.md', onDeleted: () => { attDeleted += 1; }, deps: attDel.deps });
      const attDelOK = attDel.calls.length === 0 && attDeleted === 0;

      return {
        pass: attOK && noDeleteAtt && fpOK && dirOK && extraOK && sharedOK && labelsUnique && shellOK && execOK && delOK && cancelOK && attDelOK,
        detail: `att=${ids(attSelf).join(',')} forced=${ids(attForce).join(',')} fp=${ids(fpFile).join(',')} dir=${ids(fpDir).join(',')} extra=${ids(fpExtra).join(',')} shared=${sharedOK} labelsUnique=${labelsUnique} shell=${shellOK} exec=${JSON.stringify(r.calls)} del=${JSON.stringify(del.calls)}/deleted=${deleted} cancel=${cancelOK} attDel=${attDelOK}`,
      };
    },
    '5b',
  );

  // ================================================================ #18（5b）!isLocal 禁用 / 无删除 / 删除回归 / blob-only
  await step(
    18,
    '!isLocal 时打开/打开位置 disabled 且 title 沿用；聊天文件卡 self/shared/extra 全部无删除；FilesPanel extra 不出删除、确认删除成功后关闭匹配预览并通知刷新；blob-only 只有预览/下载无伪造禁用项',
    async () => {
      const b = needBundle();
      const builder = b.fileActionItems;
      const runner = b.runFileAction;
      if (typeof builder !== 'function' || typeof runner !== 'function') return { pass: false, detail: `导出缺失：fileActionItems=${typeof builder} runFileAction=${typeof runner}` };
      const HINT = '只在跑 PodChat 那台电脑上有效';
      const ids = (items) => (Array.isArray(items) ? items.map((it) => it.id) : []);
      const five = ['preview', 'open', 'reveal', 'copy-path', 'inject'];
      const store = b.useStore;
      const savedApi = { fileOpen: b.api.fileOpen, fileReveal: b.api.fileReveal, fileDelete: b.api.fileDelete };

      try {
        // !isLocal：拥有「打开 / 打开位置」的菜单（FilesPanel 与有 path 附件）两项灰掉 + title 文案；其它项照常
        const off = (surface, p) => builder({ surface, path: p, isLocal: false, entryKind: 'file', allowDelete: true });
        const offFiles = off('files', 'self/docs/a.md');
        const offAtt = ['self/notes/plan.md', 'shared/docs/a.md', 'extra/docs/b.md'].map((p) => off('attachment', p));
        const disabledOK = [offFiles, ...offAtt].every((items) => {
          const o = items.find((it) => it.id === 'open');
          const rv = items.find((it) => it.id === 'reveal');
          const others = items.filter((it) => it.id !== 'open' && it.id !== 'reveal');
          return (
            !!o && !!rv &&
            o.disabled === true && rv.disabled === true &&
            o.hint === HINT && rv.hint === HINT &&
            others.every((it) => !it.disabled && it.hint === undefined)
          );
        });
        // isLocal=true 时无 disabled / 无 hint（不是永远灰）
        const onAtt = builder({ surface: 'attachment', path: 'self/notes/plan.md', isLocal: true });
        const enabledOK = onAtt.every((it) => !it.disabled && it.hint === undefined);
        // FilesPanel 的删除项在 !isLocal 时仍可用（删除不受本机标记影响），extra 不出删除
        const offFilesDelete = offFiles.find((it) => it.id === 'delete');
        const filesDeleteOK = !!offFilesDelete && !offFilesDelete.disabled && offFilesDelete.hint === undefined;
        const roots = ['self', 'shared', 'extra'];
        const noDelAllRoots = roots.every((root) => {
          for (const isLocal of [true, false]) {
            const items = builder({ surface: 'attachment', path: `${root}/docs/x.md`, isLocal, allowDelete: true });
            if (ids(items).includes('delete') || !same(ids(items), five)) return false;
          }
          return true;
        });
        const extraNoDelete = !ids(builder({ surface: 'files', path: 'extra/资料/a.md', entryKind: 'file', allowDelete: false, isLocal: true })).includes('delete');
        const selfSharedDelete = ['self/docs/a.md', 'shared/docs/a.md'].every((p) => ids(builder({ surface: 'files', path: p, entryKind: 'file', allowDelete: true, isLocal: true })).includes('delete'));
        const panelSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'FilesPanel.tsx'), 'utf8');
        const filesUsesExtraRule = /allowDelete:\s*root !== 'extra'/.test(panelSrc) && /onDeleted:\s*load/.test(panelSrc);

        // FilesPanel 删除：确认文案沿用、extra 不删；成功关匹配预览并调 onDeleted 刷新，别的预览/取消不关
        const apiCalls = [];
        const confirmMsgs = [];
        let refreshes = 0;
        const errs = [];
        b.api.fileDelete = async (...args) => {
          apiCalls.push(args);
          return { ok: true, path: args[0], trashedAs: 'x' };
        };
        const baseCtx = {
          surface: 'files',
          isLocal: true,
          path: 'self/docs/plan.md',
          name: 'plan.md',
          agent: agentId,
          onDeleted: () => {
            refreshes += 1;
          },
          onError: (m) => errs.push(m),
          deps: {
            confirm: (m) => {
              confirmMsgs.push(m);
              return true;
            },
          },
        };
        store.setState({ railContent: { kind: 'preview', path: 'self/docs/plan.md', agent: agentId }, preview: { path: 'self/docs/plan.md', agent: agentId }, railOpen: true, railTab: 'files' });
        await runner('delete', baseCtx);
        const afterMatch = store.getState();
        const closedOK = afterMatch.railContent === null && afterMatch.preview === null && afterMatch.railOpen === true;
        // 不匹配的预览不被关
        store.setState({ railContent: { kind: 'preview', path: 'self/docs/other.md', agent: agentId }, preview: { path: 'self/docs/other.md', agent: agentId }, railOpen: true, railTab: 'files' });
        await runner('delete', { ...baseCtx, path: 'self/docs/second.md', name: 'second.md' });
        const afterOther = store.getState();
        const otherKept = afterOther.railContent?.kind === 'preview' && afterOther.railContent?.path === 'self/docs/other.md';
        // blob 预览也不被 path 删除关错
        store.setState({ railContent: { kind: 'blob-preview', messageId: 'm-x', index: 0 }, preview: null, railOpen: true, railTab: 'files' });
        await runner('delete', { ...baseCtx, path: 'extra/资料/a.md', name: 'a.md' });
        const afterBlob = store.getState();
        const blobKept = afterBlob.railContent?.kind === 'blob-preview';
        // extra 路径即使 ctx 里带了 agent，也不该把 agent 发给 api（self/ 才带）
        const deleteCallsOK = same(apiCalls, [
          ['self/docs/plan.md', agentId],
          ['self/docs/second.md', agentId],
          ['extra/资料/a.md', undefined],
        ]);
        // 取消：不调 api、不刷新、不关预览
        store.setState({ railContent: { kind: 'preview', path: 'self/docs/plan.md', agent: agentId }, preview: { path: 'self/docs/plan.md', agent: agentId }, railOpen: true, railTab: 'files' });
        let canceledRefresh = 0;
        const nBefore = apiCalls.length;
        await runner('delete', {
          ...baseCtx,
          onDeleted: () => {
            canceledRefresh += 1;
          },
          deps: {
            confirm: (m) => {
              confirmMsgs.push(m);
              return false;
            },
          },
        });
        const cancelKept = store.getState().railContent?.kind === 'preview' && apiCalls.length === nBefore && canceledRefresh === 0;
        const confirmsOK = same(confirmMsgs, [
          '删除「plan.md」？会移进回收站。',
          '删除「second.md」？会移进回收站。',
          '删除「a.md」？会移进回收站。',
          '删除「plan.md」？会移进回收站。',
        ]);
        const delOK = closedOK && otherKept && blobKept && deleteCallsOK && cancelKept && confirmsOK && refreshes === 3 && canceledRefresh === 0 && errs.length === 0;
        // 删除失败不静默：onError 收到消息，不关预览 / 不刷新
        store.setState({ railContent: { kind: 'preview', path: 'self/docs/fail.md', agent: agentId }, preview: { path: 'self/docs/fail.md', agent: agentId }, railOpen: true, railTab: 'files' });
        const failErrs = [];
        let failRefresh = 0;
        b.api.fileDelete = async () => {
          throw new Error('删除失败 boom');
        };
        await runner('delete', {
          ...baseCtx,
          path: 'self/docs/fail.md',
          name: 'fail.md',
          onError: (m) => failErrs.push(m),
          onDeleted: () => {
            failRefresh += 1;
          },
          deps: { confirm: () => true },
        });
        const failOK = failErrs.length === 1 && failErrs[0] === '删除失败 boom' && failRefresh === 0 && store.getState().railContent?.kind === 'preview';
        // !isLocal 时执行器也不调 fileOpen/fileReveal（即使误调）
        let offApi = 0;
        b.api.fileOpen = async () => {
          offApi += 1;
        };
        b.api.fileReveal = async () => {
          offApi += 1;
        };
        await runner('open', { ...baseCtx, surface: 'attachment', isLocal: false });
        await runner('reveal', { ...baseCtx, surface: 'attachment', isLocal: false });
        const offExecOK = offApi === 0;

        // ---- blob-only：只有预览 / 下载，无伪造禁用项（isLocal 真/假都一样）
        const bads = [undefined, '', 'self', 'selfish/x.md', ' self/a.md', 'SELF/a.md', '/self/a.md', 'self\\a.md'];
        const blobMenus = [...bads.map((p) => builder({ surface: 'attachment', path: p, isLocal: false })), builder({ surface: 'attachment', path: undefined, isLocal: true })];
        const blobOK = blobMenus.every(
          (items) =>
            same(ids(items), ['preview', 'download']) &&
            same(items.map((it) => it.label), ['预览', '下载']) &&
            items.every((it) => !it.disabled && it.hint === undefined && !it.destructive) &&
            !ids(items).some((id) => ['open', 'reveal', 'copy-path', 'inject', 'delete'].includes(id)),
        );
        const dr = actionRecorder();
        const bh = 'c'.repeat(64);
        await runner('preview', { surface: 'attachment', isLocal: false, blob: { messageId: 'm-u', index: 0, name: 'user-note.txt' }, deps: dr.deps });
        await runner('download', { surface: 'attachment', isLocal: false, name: 'user-note.txt', downloadUrl: `/api/blobs/${bh}`, deps: dr.deps });
        const blobExecOK =
          same(dr.calls, [
            ['openBlobPreview', 'm-u', 0, 'user-note.txt'],
            ['startDownload', `/api/blobs/${bh}`, 'user-note.txt'],
          ]) && !JSON.stringify(dr.calls).includes('download=1');
        // 默认 deps 走真 store：preview(path) 写 railContent、inject 写 composerInject
        store.setState({ railContent: null, preview: null, railOpen: false, railTab: 'members', composerInject: null });
        await runner('preview', { surface: 'attachment', isLocal: false, path: 'self/docs/live.md', agent: agentId });
        const liveRail = store.getState().railContent;
        const livePreviewOK = liveRail?.kind === 'preview' && liveRail?.path === 'self/docs/live.md' && liveRail?.agent === agentId;
        await runner('inject', { surface: 'attachment', isLocal: true, path: 'shared/docs/readme.md' });
        const injectOK = store.getState().composerInject?.text === 'shared/docs/readme.md';
        // 默认 deps 走真 api：open / reveal 的参数正确（stub api 记录）
        const defCalls = [];
        b.api.fileOpen = async (...args) => {
          defCalls.push(['fileOpen', ...args]);
          return { ok: true };
        };
        b.api.fileReveal = async (...args) => {
          defCalls.push(['fileReveal', ...args]);
          return { ok: true };
        };
        await runner('open', { surface: 'attachment', isLocal: true, path: 'self/docs/live.md', agent: agentId });
        await runner('reveal', { surface: 'attachment', isLocal: true, path: 'shared/docs/readme.md' });
        const defOK = same(defCalls, [
          ['fileOpen', 'self/docs/live.md', agentId],
          ['fileReveal', 'shared/docs/readme.md', undefined],
        ]);

        // ---- MessageBubble 三入口源码结构（SSR 不出事件处理器，这里只锁接线；真交互见报告「未手测」）
        const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8');
        const ai = bubbleSrc.indexOf('className={styles.attachFile}');
        const btnStart = bubbleSrc.lastIndexOf('<button', ai);
        const attachBtn = ai >= 0 ? bubbleSrc.slice(btnStart, btnStart + 3200) : '';
        const imgIdx = bubbleSrc.indexOf('className={styles.attachImageButton}');
        const imgBranch = imgIdx >= 0 ? bubbleSrc.slice(imgIdx, ai) : '';
        const bubbleOK =
          ai > 0 &&
          bubbleSrc.includes('ariaLabel="附件操作"') &&
          bubbleSrc.includes('useFileActionsLocal()') &&
          /onContextMenu=\{\(e\) =>/.test(attachBtn) &&
          /e\.stopPropagation\(\)/.test(attachBtn) &&
          /e\.shiftKey\) return/.test(attachBtn) &&
          /onTouchStart=\{\(e\) =>/.test(attachBtn) &&
          /onTouchMove=\{\(e\) =>/.test(attachBtn) &&
          /onTouchEnd=\{\(e\) =>/.test(attachBtn) &&
          (attachBtn.match(/e\.stopPropagation\(\)/g) ?? []).length >= 5 &&
          /500/.test(attachBtn) &&
          /> 8/.test(attachBtn) &&
          /onKeyDown=\{\(e\) =>/.test(attachBtn) &&
          /getBoundingClientRect\(\)/.test(attachBtn) &&
          /F10/.test(attachBtn) &&
          /ContextMenu/.test(attachBtn) &&
          !imgBranch.includes('onContextMenu') &&
          !imgBranch.includes('onTouchStart') &&
          !imgBranch.includes('onKeyDown') &&
          !bubbleSrc.includes('删除（进回收站）');

        return {
          pass: disabledOK && enabledOK && filesDeleteOK && noDelAllRoots && extraNoDelete && selfSharedDelete && filesUsesExtraRule && delOK && failOK && offExecOK && blobOK && blobExecOK && livePreviewOK && injectOK && defOK && bubbleOK,
          detail: `disabled=${disabledOK} enabled=${enabledOK} filesDelete=${filesDeleteOK} noDelAllRoots=${noDelAllRoots} extraNoDelete=${extraNoDelete} selfShared=${selfSharedDelete} srcRule=${filesUsesExtraRule} del=${delOK}[closed=${closedOK},other=${otherKept},blob=${blobKept},calls=${deleteCallsOK},cancel=${cancelKept},confirm=${confirmsOK},refresh=${refreshes}] fail=${failOK} offExec=${offExecOK} blob=${blobOK} blobExec=${blobExecOK} livePreview=${livePreviewOK} inject=${injectOK} def=${defOK} bubble=${bubbleOK}`,
        };
      } finally {
        b.api.fileOpen = savedApi.fileOpen;
        b.api.fileReveal = savedApi.fileReveal;
        b.api.fileDelete = savedApi.fileDelete;
      }
    },
    '5b',
  );

  // ---------------------------------------------------------------- #11 旧 blob 端点 / 限流 / 鉴权（最后做，限流与重启会改变进程状态）
  await step(11, '旧 /api/blobs 既有行为不变（+ additive 兜底）；新端点复用 preview 限流与全局 auth，429/401 照常报错不显示「原文件已删除」', async () => {
    const b = needBundle();
    // 既有可解析类型：png / txt 必须逐字节、逐 header 原样（CT / Cache-Control immutable / 无 attachment）
    const pngHash = upPng?.body?.blob;
    const pngRaw = await fetch(`${BASE}/api/blobs/${pngHash}`);
    const pngRawBuf = Buffer.from(await pngRaw.arrayBuffer());
    const pngH = { ct: pngRaw.headers.get('content-type'), cc: pngRaw.headers.get('cache-control'), cd: pngRaw.headers.get('content-disposition'), n: pngRaw.headers.get('x-content-type-options') };
    const txtHash = sha256(upText ?? Buffer.from(''));
    const txtRaw = await fetch(`${BASE}/api/blobs/${txtHash}`);
    const txtRawBuf = Buffer.from(await txtRaw.arrayBuffer());
    const txtH = { ct: txtRaw.headers.get('content-type'), cc: txtRaw.headers.get('cache-control'), cd: txtRaw.headers.get('content-disposition'), n: txtRaw.headers.get('x-content-type-options') };
    const pngUnchanged =
      pngRaw.status === 200 &&
      pngRawBuf.equals(PNG1X1) &&
      pngH.ct === 'image/png' &&
      pngH.cc === 'public, max-age=31536000, immutable' &&
      pngH.cd === null &&
      pngH.n === 'nosniff';
    const txtUnchanged =
      txtRaw.status === 200 &&
      txtRawBuf.equals(upText ?? Buffer.alloc(0)) &&
      txtH.ct === 'text/plain' &&
      txtH.cc === 'public, max-age=31536000, immutable' &&
      txtH.cd === null &&
      txtH.n === 'nosniff';
    // additive 兜底：html 旧端点 200，octet-stream + nosniff + attachment；thumb 仍 404（只对 full 兜底）
    const htmlRaw = await fetch(`${BASE}/api/blobs/${htmlBlob?.hash}`);
    const htmlRawBuf = Buffer.from(await htmlRaw.arrayBuffer());
    const htmlH = { ct: htmlRaw.headers.get('content-type'), cd: htmlRaw.headers.get('content-disposition'), n: htmlRaw.headers.get('x-content-type-options'), cc: htmlRaw.headers.get('cache-control') };
    const htmlFallbackOK = htmlRaw.status === 200 && htmlH.ct === 'application/octet-stream' && htmlH.n === 'nosniff' && String(htmlH.cd).startsWith('attachment;') && htmlRawBuf.toString('utf8').includes('fp-html');
    const thumbHtml = await fetch(`${BASE}/api/blobs/${htmlBlob?.hash}?size=thumb`);
    const missingBlob = await fetch(`${BASE}/api/blobs/${'e'.repeat(64)}`);
    // 429：共享 previewHits（新端点与 /api/files/preview 同口径），带 Retry-After: 10
    let got429 = null;
    for (let i = 0; i < 40 && !got429; i++) {
      const r = await apiOnce(attQuery({ message: USER_MSG_ID, index: '0', chat: fixtureChatId }));
      if (r.status === 429) got429 = r;
    }
    const after429 = await apiOnce(attQuery({ message: USER_MSG_ID, index: '0', chat: fixtureChatId }));
    const files429 = await apiOnce(`/api/files/preview?${new URLSearchParams({ path: 'self/docs/plain.txt', agent: agentId, chat: chatId }).toString()}`);
    const msgsAfter = await apiOnce(`/api/chats/${fixtureChatId}/messages?limit=50&read=0`);
    const rateOK =
      !!got429 &&
      got429.headers.get('retry-after') === '10' &&
      typeof got429.body?.error === 'string' &&
      after429.status === 429 &&
      files429.status === 429 &&
      msgsAfter.status === 200;
    const cls = b.classifyPreviewError;
    const err429 = cls('preview', { status: 429, body: { error: got429?.body?.error ?? 'rate' }, message: got429?.body?.error ?? 'rate' });
    const err401 = cls('preview', { status: 401, body: { error: 'LAN_UNAUTHORIZED', message: '需要访问令牌' }, message: '需要访问令牌' });
    const err403 = cls('preview', { status: 403, body: { error: '这个 agent 不在当前会话里' }, message: '这个 agent 不在当前会话里' });
    const noMisclassify =
      err429.gone === false && err429.message === got429?.body?.error && err401.gone === false && err401.message === '需要访问令牌' && err403.gone === false && err403.message === '这个 agent 不在当前会话里';

    // 既有 auth：读 token，重启同 DATA 到 strict loopback，新端点无 token → 401，有 token → 正常
    const lanInfo = await api('/api/lan');
    const token = lanInfo.body?.token ?? '';
    await stopServer(srv);
    srv = startServer({ PODCHAT_LAN_STRICT_LOOPBACK: '1' });
    const strictHealth = await waitReady();
    const noAuth = await api(attQuery({ message: USER_MSG_ID, index: '0', chat: fixtureChatId }));
    const withAuthRes = await fetch(BASE + attQuery({ message: USER_MSG_ID, index: '0', chat: fixtureChatId }), { headers: { Authorization: `Bearer ${token}` } });
    const withAuthBody = await withAuthRes.json().catch(() => null);
    const authOK =
      !!strictHealth &&
      typeof token === 'string' &&
      token.length > 0 &&
      noAuth.status === 401 &&
      noAuth.body?.error === 'LAN_UNAUTHORIZED' &&
      withAuthRes.status === 200 &&
      withAuthBody?.kind === 'text';
    return {
      pass: pngUnchanged && txtUnchanged && htmlFallbackOK && thumbHtml.status === 404 && missingBlob.status === 404 && rateOK && noMisclassify && authOK,
      detail: `png=${JSON.stringify(pngH)}/ccOK=${pngUnchanged} txt=${JSON.stringify(txtH)}/txtOK=${txtUnchanged} htmlFallback=${htmlRaw.status}/${htmlH.ct}/${htmlH.n}/${htmlH.cd}/cc=${htmlH.cc} thumbHtml=${thumbHtml.status} missing=${missingBlob.status} rate=${got429?.status}/${got429?.headers.get('retry-after')}/${after429.status}/files=${files429.status}/msgs=${msgsAfter.status} noMisclassify=${noMisclassify} auth=${noAuth.status}/${withAuthRes.status} strict=${!!strictHealth}`,
    };
  });
} catch (e) {
  console.log('\n[顶层异常] ' + (e && e.stack ? e.stack : String(e)));
} finally {
  try {
    await stopServer(srv);
  } catch {
    /* ignore */
  }
  try {
    fake.close();
  } catch {
    /* ignore */
  }
}

// ================================================================ 清理与汇总（按编号排序输出）
results.sort((a, b) => a.n - b.n);
const passed = results.filter((r) => r.pass).length;
const missing = Array.from({ length: 18 }, (_, i) => i + 1).filter((n) => !results.some((r) => r.n === n));
console.log('\n' + results.map((r) => `#${r.n} ${r.pass ? '通过' : '未通过'}`).join(' · '));
if (missing.length) console.log('未执行的项：' + missing.join(','));
console.log(`\n摘要：${passed}/${results.length} 通过`);
try {
  fs.rmSync(bundleDir, { recursive: true, force: true });
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(passed === results.length && results.length === 18 && missing.length === 0 ? 0 : 1);
