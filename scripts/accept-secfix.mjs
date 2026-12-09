// v0.21.18 安全修复验收：静态兜底路径穿越 / activeTurns 泄漏 / store 接线 / extra junction 洞
//  ① 静态兜底不再按 url 拼盘路径：`..`、`%2f`、`%5c` 一律 404，整库读不到
//  ② 正常静态资源与 SPA 深链照旧（改坏了会红）
//  ③ `activeTurns` 不再只进不出：已完成的 msgId 点 stop 必须 `ok:false`
//  ④ store 三件套接线（loadMessages 丢弃判据 / boot 重入闸 / 7 处调用点不再重跑 boot）
//  ⑤ `extra/` 挂载点被换成 junction 时必须 not_found（配置期双向排除不许被链接绕过）
// 用法：node scripts/accept-secfix.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'secfix-data');
const FIXTURE = path.join(ROOT, 'tmp', 'secfix-fixture');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let PORT = await freePort(14690);
let BASE = `http://127.0.0.1:${PORT}`;

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

/**
 * ★ 关键：用 node:http 发**原始请求行**（fetch/浏览器都会把 `..` 规范化掉）。
 *   这条正是评审 P1-1 的复现手法（等价 `curl --path-as-is`）。
 */
function rawGet(rawPath) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path: rawPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, type: String(res.headers['content-type'] ?? ''), body }));
    });
    req.on('error', () => resolve({ status: 0, type: '', body: '' }));
    req.end();
  });
}

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

const peek = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function waitRoundDone(chatId, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const list = await peek(chatId);
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    const done = list.some((m) => m.senderKind === 'agent' && (m.status === 'done' || m.status === 'error'));
    if (!busy && done) return list;
    await sleep(200);
  }
  return null;
}

/** 建 junction：Node 的 symlink 在本机 tmp 上会 ENOENT（KNOWN-ISSUES 记过），退回 mklink /J */
function makeJunction(link, target) {
  try {
    fs.symlinkSync(target, link, 'junction');
    return true;
  } catch {
    /* 换 cmd */
  }
  try {
    const r = spawn('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' });
    return new Promise((resolve) => r.on('exit', (code) => resolve(code === 0 && fs.existsSync(link))));
  } catch {
    return false;
  }
}

async function main() {
  console.log('\n=== v0.21.18 安全修复验收：静态穿越 / activeTurns / store 接线 / extra junction ===\n');
  PORT = await freePort(14690);
  BASE = `http://127.0.0.1:${PORT}`;
  console.log(`（端口 ${PORT}）`);
  for (const d of [DATA, FIXTURE]) if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  const health = await waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  });
  ok(`冷启动（独立端口 ${PORT}）`, !!health);

  // ---------------------------------------------------------------- A1 静态兜底
  const assetDir = path.join(ROOT, 'dist', 'web', 'assets');
  const asset = fs.existsSync(assetDir) ? fs.readdirSync(assetDir).find((n) => n.endsWith('.js') || n.endsWith('.css')) : null;
  const root = await rawGet('/');
  ok('A1 `/` 仍回 SPA 壳（200 + html）', root.status === 200 && root.type.includes('text/html') && root.body.includes('<div id='), `status=${root.status}`);
  if (asset) {
    const a = await rawGet(`/assets/${asset}`);
    ok('A1 真实静态产物仍 200（防白名单写死把资源挡了）', a.status === 200 && a.body.length > 500, `${asset} len=${a.body.length}`);
  } else {
    ok('A1 真实静态产物仍 200', false, 'dist/web/assets 里没有产物，先 pnpm build');
  }
  const deep = await rawGet('/chat/deep-link-refresh');
  ok('A1 SPA 深链刷新仍回 index.html（白名单不能把深链弄成 404）', deep.status === 200 && deep.body.includes('<div id='), `status=${deep.status}`);

  const t1 = await rawGet('/../../package.json');
  ok('A1 `GET /../../package.json` 必须 404（原来 200 + 原文）', t1.status === 404, `status=${t1.status} len=${t1.body.length}`);
  const t2 = await rawGet('/..%2f..%2fpackage.json');
  ok('A1 `GET /..%2f..%2fpackage.json` 必须 404（要 decode 之后再判）', t2.status === 404, `status=${t2.status}`);
  const t3 = await rawGet('/..%5c..%5cpackage.json');
  ok('A1 `GET /..%5c..%5cpackage.json` 必须 404（Windows 反斜杠也是分隔符）', t3.status === 404, `status=${t3.status}`);
  const t4 = await rawGet('/../../data/app.db');
  ok('A1 `GET /../../data/app.db` 必须 404 且不是 SQLite 字节（原来整库下载）', t4.status === 404 && !t4.body.startsWith('SQLite format 3'), `status=${t4.status} len=${t4.body.length}`);

  // ---------------------------------------------------------------- A3 activeTurns
  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '安全A', handle: uniqueHandle('sec'), persona: '我是验收 agent，说话很短。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  ok('建 mock agent', ag.status === 200, String(ag.body?.id ?? ''));
  const agentId = ag.body.id;
  const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'group', title: '安全验收', members: [agentId], rules: { speak_policy: 'pooled', pool_size: 1, max_speakers_per_round: 1 } }) });
  ok('建群', chat.status === 200, String(chat.body?.id ?? ''));
  const chatId = chat.body.id;

  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第一轮' }) });
  const list1 = await waitRoundDone(chatId);
  const agentMsg1 = (list1 ?? []).filter((m) => m.senderKind === 'agent').pop();
  ok('第一轮跑完', !!agentMsg1 && agentMsg1.status === 'done', `msg=${agentMsg1?.id ?? '-'}`);
  const stop1 = await api(`/api/messages/${agentMsg1.id}/stop`, { method: 'POST' });
  ok('★ A3 对**已完成**的消息点 stop 必须 ok:false（原来恒 true，UI 显示「已停止」其实没停）', stop1.status === 200 && stop1.body?.ok === false, JSON.stringify(stop1.body));

  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '第二轮' }) });
  await waitRoundDone(chatId);
  const stop2 = await api(`/api/messages/${agentMsg1.id}/stop`, { method: 'POST' });
  ok('★ A3 跑过第二轮之后，第一条仍必须 ok:false（Map 不再只进不出）', stop2.status === 200 && stop2.body?.ok === false, JSON.stringify(stop2.body));

  // ---------------------------------------------------------------- A2 store 接线断言
  const storeSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'store.ts'), 'utf8');
  ok('A2 loadMessages 见到旧会话响应要整段丢弃', /if \(s\.activeChatId !== chatId\) return \{\};/.test(storeSrc));
  ok('A2 boot() 有重入闸 + 复用 socket（CONNECTING 也算活）', /if \(booting\) return;/.test(storeSrc) && /cur\.isOpen\(\)/.test(storeSrc));
  const webSrc = path.join(ROOT, 'apps', 'web', 'src');
  let bootCalls = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name)) bootCalls += (fs.readFileSync(p, 'utf8').match(/\.boot\(\)/g) ?? []).length;
    }
  };
  walk(webSrc);
  ok('A2 全前端不再有 `.boot()` 调用点（7 处刷新全改 refreshStore）', bootCalls === 0, `命中 ${bootCalls} 处`);

  // ---------------------------------------------------------------- A4 extra junction 洞
  const outside = path.join(FIXTURE, 'outside');
  const mount = path.join(FIXTURE, 'mount');
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(mount, { recursive: true });
  fs.writeFileSync(path.join(outside, 'leak.txt'), 'OUTSIDE-SECRET-MARKER', 'utf8');
  fs.writeFileSync(path.join(mount, 'ok.txt'), 'inside-ok', 'utf8');
  const add = await api('/api/files/extra-roots', { method: 'POST', body: JSON.stringify({ alias: 'secfix', path: mount }) });
  const inside = await api('/api/files/preview?path=extra/secfix/ok.txt');
  ok('A4 正常挂载点仍可读', add.status === 200 && inside.status === 200 && String(inside.body?.text ?? '').includes('inside-ok'), `add=${add.status} read=${inside.status}`);
  fs.rmSync(mount, { recursive: true, force: true });
  const junctionOk = await makeJunction(mount, outside);
  if (!junctionOk) {
    console.log('[SKIP] A4 junction 洞：本机建不了 junction（KNOWN-ISSUES 记过 symlink 在 tmp 报 ENOENT）');
  } else {
    const leak = await api('/api/files/preview?path=extra/secfix/leak.txt');
    const text = String(leak.body?.text ?? '');
    ok('★ A4 挂载点被换成 junction 时必须 not_found（否则能读外面文件）', !(leak.status === 200 && text.includes('OUTSIDE-SECRET-MARKER')), `status=${leak.status}`);
  }

  // ---------------------------------------------------------------- 收尾
  child.kill('SIGTERM');
  await sleep(500);
  for (const d of [DATA, FIXTURE]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
