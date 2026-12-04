// v0.13.4 验收 · 表情 epoch 的「判定一次、链内一致、重启不变」（千问第八轮第 3、5 条）
//
// 千问的原话是这一套的提纲：
//   「一个 user turn 内，epoch 判定**恰好发生一次**，结果冻结；
//     接龙全链（A→B→C）拿到的清单**逐字节相同**。」
//
// ★ 为什么不再用「源码 regex」验：v0.13.3 那条断言（`selectWindow` 函数体里不许出现
//   `Date.now`）有三处漏洞 —— 时钟只是搬了家（`shouldRefresh` 里还有 `now - w.at`）、
//   `Date["now"]()` 这类写法躲得过去、重构一下就红或者**静默通过**。
//   所以这一套改成三层：
//     ① **依赖面**：`stickerwindow.ts` 的 import 图里没有时间能力（重构不失效）
//     ② **纯函数 + 假时钟**：跨零点 / 跨 7 天 / 连续 100 轮，输出哈希该不变就不变
//     ③ **行为**：链内 3 条消息的 `why.epoch.hash` 逐字节相同；中途改表情库也不刷新
//
// 用法：node scripts/accept-epoch.mjs [--keep]
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { selectWindow, selectWindowParts, shouldRefresh, nextWindow, epochSnapshot, hashIds, PINNED_SLOTS, WINDOW_SIZE, MAX_AGE_MS } from '../apps/server/src/core/stickerwindow.ts';
import { uniqueHandle } from './lib/unique.mjs';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = await freePort(14750);
const FAKE_PORT = await freePort(14751);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const DATA = path.join(ROOT, 'tmp', 'epoch-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 假 OpenAI 端点
const acts = [];
let delayMs = 0;
const prompts = [];

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const fake = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-gpt' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = {};
    }
    prompts.push(parsed);
    const act = acts.shift() ?? { type: 'text', text: '嗯' };
    setTimeout(() => {
      if (act.type === 'empty') {
        sse(res, { model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'stop' }] });
        sse(res, { model: 'fake-gpt', choices: [], usage: { prompt_tokens: 90, completion_tokens: 0 } });
      } else {
        for (const p of String(act.text ?? '嗯').match(/[\s\S]{1,6}/g) ?? ['']) sse(res, { model: 'fake-gpt', choices: [{ delta: { content: p } }] });
        sse(res, { model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'stop' }] });
        sse(res, { model: 'fake-gpt', choices: [], usage: { prompt_tokens: 120, completion_tokens: 8 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    }, delayMs);
  });
});

// ---------------------------------------------------------------- 服务进程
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

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(APP_PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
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
      if (r.status === 200) return r.body;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return null;
}

/**
 * ★★★ v1.3.0：列表 DTO 从 v1.3.0 起剥掉 `why` / `toolResult` / `raw_tail`（省 82% 体积），
 *   改走详情接口 `GET /api/messages/:id?full=1&chatId=...`。
 *
 *   本套件有 **15 处**按 `m.body.why.epoch` 过滤和取值。逐个改成异步 `await` 太容易漏，
 *   而且会把断言结构搅乱。
 *
 *   → 在这里**统一补全**：列表照旧拉（它还带 status/seq 这些列表独有的字段），
 *     再把带 `hasWhy` / `toolResultFull===false` 的那些消息用详情**填回 body**。
 *     下面所有断言一个字都不用改。
 *
 *   ★ 只补「确实被剥过」的那些（看 `hasWhy` / `hasRawTail` / `toolResultFull` 标记），
 *     没被剥的（比如用户消息）不多打一次请求。
 */
const msgs = async (chatId, limit = 200) => {
  const list = (await api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`)).body.messages ?? [];
  const need = list.filter((m) => m.body?.hasWhy || m.body?.hasRawTail || m.body?.toolResultFull === false);
  if (need.length === 0) return list;
  await Promise.all(
    need.map(async (m) => {
      const d = await api(`/api/messages/${m.id}?full=1&chatId=${chatId}`);
      const full = d?.body?.message?.body;
      if (full) {
        m.body = full;
        delete m.body.hasWhy;
        delete m.body.hasRawTail;
      }
    }),
  );
  return list;
};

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

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const mk = (i, uses = 0) => ({ id: `s${String(i).padStart(2, '0')}`, blob: 'b', thumb: null, label: `[s${i}]`, aliases: [], scope: 'global', ownerId: null, uses, lastUsedAt: null, createdAt: 1000 + i });

async function main() {
  console.log('\n=== v0.13.4 验收：epoch 判定一次 / 链内一致 / 重启不变 ===\n');

  // ================================================================ ① 依赖面
  console.log('--- ① 依赖面：选窗这个模块不许有时间能力 ---');
  // ★ 切片前先把换行归一成 LF：仓库里这份是 LF，但 `core.autocrlf=true` 检出后工作区是 CRLF，
  //   而下面几处终点标记写的是 `'/**\n * ...'` —— 找不到就 indexOf 返回 -1，
  //   切片一路切到文件尾，把 `ensureWindow()` 里的 `Date.now()` 也算进来，凭空红一条。
  //   （2026-12-05 实测：文件 CRLF 时 nextBody 长 2947 字符、命中 Date.now；归一后只剩本函数。）
  const winSrc = fs
    .readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'stickerwindow.ts'), 'utf8')
    .replace(/\r\n/g, '\n');
  const imports = [...winSrc.matchAll(/^import\s+([^;]+)\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => ({ spec: m[2], raw: m[1] }));
  ok('抓到 import 列表（不然下面两条会空转）', imports.length >= 2, imports.map((i) => i.spec).join('、'));
  ok(
    '★★ 依赖面干净：只 import node:crypto / ./repo.js / ./stickers.js',
    imports.every((i) => ['node:crypto', './repo.js', './stickers.js'].includes(i.spec)),
    imports.map((i) => i.spec).join('、'),
  );
  ok('★ 没有任何时间能力模块（node:timers / date-fns / dayjs 都不许）', !imports.some((i) => /timers|date-fns|dayjs|moment|luxon/.test(i.spec)), '');
  const partsBody = winSrc.slice(winSrc.indexOf('export function selectWindowParts'), winSrc.indexOf('// ---------------------------------------------------------------- 快照读写'));
  ok('抓到 selectWindowParts 的函数体', partsBody.length > 400, `${partsBody.length} 字符`);
  ok('★★ 选窗函数体里没有时间来源（Date / now / 86400000 / performance）', !/Date\.now|new Date|86_?400_?000|86400000|performance\.|`Date\[/.test(partsBody), (partsBody.match(/Date\.now|new Date|86_?400_?000|86400000|performance\./) ?? ['干净'])[0]);
  const nextBody = winSrc.slice(winSrc.indexOf('export function nextWindow'), winSrc.indexOf('/**\n * 拿到（必要时新建）这个群的窗口'));
  ok('★★ nextWindow 只用**传进来的 now**（函数体里没有 Date.now）', nextBody.length > 100 && !/Date\.now|new Date\(/.test(nextBody), nextBody.match(/Date\.now|new Date\(/)?.[0] ?? '干净');

  // ================================================================ ② 纯函数边界
  console.log('\n--- ② 选窗边界：0 / 1 / 10 / 11 / 31 ---');
  for (const n of [0, 1, 10]) {
    const arr = Array.from({ length: n }, (_, i) => mk(i));
    const p = selectWindowParts({ stickers: arr, seq: 1 });
    ok(`${n} 张：不崩、原样列出、mode=all`, p.ids.length === n && p.mode === 'all', `${p.ids.length} 条 mode=${p.mode}`);
  }
  const eleven = Array.from({ length: 11 }, (_, i) => mk(i));
  ok('10 张 + 1 张：还是 <=40，走 all 不轮换', selectWindowParts({ stickers: eleven, seq: 3 }).mode === 'all', selectWindowParts({ stickers: eleven, seq: 3 }).mode);
  const elevenTight = selectWindowParts({ stickers: eleven, seq: 3, size: 10 });
  ok('★ 11 张、窗口 10：固定位塞满、没有轮换位 → mode=pinned（不除零）', elevenTight.mode === 'pinned' && elevenTight.ids.length === 10, `mode=${elevenTight.mode} ids=${elevenTight.ids.length}`);
  const just41 = Array.from({ length: 41 }, (_, i) => mk(i));
  const p41 = selectWindowParts({ stickers: just41, seq: 99 });
  ok('★ 41 张：轮换生效，窗口 40、固定位 16、轮换 24', p41.ids.length === 40 && p41.pinned.length === PINNED_SLOTS && p41.rotated.length === 24, `${p41.ids.length}/${p41.pinned.length}/${p41.rotated.length}`);
  ok('★ 41 张时窗口数是 2（ceil(25/24)），slot 落 0 或 1', p41.windows === 2 && p41.slot >= 0 && p41.slot < 2, `windows=${p41.windows} slot=${p41.slot}`);
  ok('负数 seq 不崩', selectWindowParts({ stickers: just41, seq: -5 }).ids.length === 40, '');
  ok('★ selectWindow 与 parts.ids 永远一致（两处实现不漂）', JSON.stringify(selectWindow({ stickers: just41, seq: 7 })) === JSON.stringify(selectWindowParts({ stickers: just41, seq: 7 }).ids), '');

  // ================================================================ ③ 假时钟
  console.log('\n--- ③ ★★ 假时钟：跨零点 / 跨 7 天 / 连续 100 轮 ---');
  const pool = Array.from({ length: 60 }, (_, i) => mk(i, i % 3));
  const T0 = Date.UTC(2026, 10, 20, 15, 59, 0); // 北京时间 23:59
  const w0 = nextWindow(null, 5, T0, pool);
  ok('首次一定新建（seq=1）', w0.seq === 1, String(w0.seq));
  ok('★ 新快照带 pinnedIds 与 mode（why 的取证来源）', Array.isArray(w0.pinnedIds) && w0.pinnedIds.length === PINNED_SLOTS && !!w0.mode, `${w0.pinnedIds?.length} / ${w0.mode}`);
  const acrossMidnight = nextWindow(w0, 5, T0 + 2 * 60_000, pool);
  ok('★★ 跨零点（23:59 → 00:01）不刷新：seq 与清单都不变', acrossMidnight.seq === w0.seq && JSON.stringify(acrossMidnight.ids) === JSON.stringify(w0.ids), `seq ${w0.seq}→${acrossMidnight.seq}`);
  const sixDays = nextWindow(w0, 5, T0 + 6 * 86_400_000, pool);
  ok('6 天后仍不刷新（不到 MAX_AGE）', sixDays.seq === w0.seq, String(sixDays.seq));
  const eightDays = nextWindow(w0, 5, T0 + 8 * 86_400_000, pool);
  ok('★ 8 天后强制刷新一次（长会话兜底）', eightDays.seq === w0.seq + 1, `${w0.seq} → ${eightDays.seq}`);
  const bumped = nextWindow(w0, 6, T0 + 60_000, pool);
  ok('★ 版本变了立刻刷新（用户改了表情库）', bumped.seq === w0.seq + 1, String(bumped.seq));
  let w = w0;
  const hashes = new Set();
  for (let i = 0; i < 100; i++) {
    w = nextWindow(w, 5, T0 + i * 60_000, pool); // 100 分钟，时钟一直在走
    hashes.add(JSON.stringify(w.ids));
  }
  ok('★★ 连续 100 轮（时钟在走）清单逐字节不变', hashes.size === 1, `${hashes.size} 种`);
  ok('★ 老快照（没有 pinnedIds）→ 必须刷一次补上', shouldRefresh({ seq: 2, seenVersion: 5, at: T0, ids: ['s01'] }, 5, T0) === true, '');
  ok('★ 新快照 → 不该刷', shouldRefresh(w0, 5, T0 + 60_000) === false, '');
  ok('MAX_AGE 就是 7 天（常量别漂）', MAX_AGE_MS === 7 * 24 * 3600 * 1000 && WINDOW_SIZE === 40, `${MAX_AGE_MS} / ${WINDOW_SIZE}`);

  console.log('\n--- ③b 快照/指纹 ---');
  ok('hashIds 稳定（同序列同值）', hashIds(['a', 'b']) === hashIds(['a', 'b']), hashIds(['a', 'b']));
  ok('★ hashIds 对顺序敏感（顺序变了=prompt 变了）', hashIds(['a', 'b']) !== hashIds(['b', 'a']), '');
  const snap = epochSnapshot({ window: w0, shownIds: w0.ids.slice(0, 5), omitted: 25, total: 40 });
  ok('★ epochSnapshot 只有 shown 里的固定位才算 pinned', snap.pinned === w0.ids.slice(0, 5).filter((id) => w0.pinnedIds.includes(id)).length, `pinned=${snap.pinned} rotated=${snap.rotated}`);
  ok('★ 快照里没有窗口时返回 null（别造一个全是 0 的假快照）', epochSnapshot({ window: null, shownIds: [], omitted: 0, total: 0 }) === null, '');

  // ================================================================ ④ 真服务：链内一致
  console.log('\n--- ④ ★★ 接龙全链：三条消息拿到的清单必须逐字节相同 ---');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  let srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '假端点', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-fake' }),
  });
  const pid = prov.body?.id;
  const agents = [];
  for (let i = 0; i < 3; i++) {
    const a = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: `E${i}`, handle: uniqueHandle(`epoch${i}`), persona: '测试用。', provider_id: pid, model_id: 'fake-gpt' }),
    });
    agents.push(a.body);
  }
  ok('建三个 agent', agents.every((a) => !!a?.id), agents.map((a) => a?.name).join('、'));

  const up = await fetch(`${BASE}/api/upload?name=s.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const upJson = await up.json();
  for (const label of ['[点头]', '[摇头]', '[鲜花]']) {
    await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label }) });
  }
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: 'epoch',
      members: agents.map((a) => a.id),
      rules: { speak_policy: 'pooled', pool_size: 3, max_speakers_per_round: 3, gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_max: 0, pool_mode: 'merge' },
    }),
  });
  const chatId = chat.body?.id;
  ok('建群（pooled，一轮 3 人）', !!chatId, String(chatId));

  acts.length = 0;
  acts.push({ type: 'text', text: '好' }, { type: 'text', text: '嗯' }, { type: 'text', text: '行' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '三个人都说说' }) });
  const l1 = (await idle(chatId)) ?? [];
  const spokes = l1.filter((m) => m.senderKind === 'agent' && m.kind === 'text' && m.body?.why?.epoch);
  ok('一轮里三个人都回了（才有「全链」可言）', spokes.length === 3, `${spokes.length} 条`);
  const epochs = spokes.map((m) => m.body.why.epoch);
  ok('★★ 三条的 epoch.seq 完全相同', new Set(epochs.map((e) => e.seq)).size === 1, epochs.map((e) => e.seq).join(','));
  ok('★★ 三条的清单哈希逐字节相同', new Set(epochs.map((e) => e.hash)).size === 1, epochs.map((e) => e.hash).join(','));
  const e1 = epochs[0] ?? {};
  ok(
    '★ why.epoch 字段齐全（seq/seenVersion/at/hash/shown/omitted/pinned/rotated/total/mode）',
    ['seq', 'seenVersion', 'at', 'hash', 'shown', 'omitted', 'pinned', 'rotated', 'total', 'mode'].every((k) => e1[k] !== undefined),
    JSON.stringify(e1),
  );
  ok('★ 库只有 3 张 → mode=all、total=3、shown=3', e1.mode === 'all' && e1.total === 3 && e1.shown === 3, `${e1.mode} ${e1.shown}/${e1.total}`);

  console.log('\n--- ④b 同一份快照能跨 user turn 复用（没改库就不刷） ---');
  acts.length = 0;
  acts.push({ type: 'text', text: '嗯' }, { type: 'text', text: '嗯' }, { type: 'text', text: '嗯' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再说一遍' }) });
  const l2 = (await idle(chatId)) ?? [];
  const again = l2.filter((m) => m.senderKind === 'agent' && m.body?.why?.epoch).pop();
  ok('★ 第二个 user turn 的 seq 不变（没有理由重算）', again?.body?.why?.epoch?.seq === e1.seq, `${e1.seq} → ${again?.body?.why?.epoch?.seq}`);
  ok('★ 哈希也不变', again?.body?.why?.epoch?.hash === e1.hash, String(again?.body?.why?.epoch?.hash));

  console.log('\n--- ④c 改表情库 → 下一个 user turn 才刷（seq+1、哈希变） ---');
  await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[笑哭]' }) });
  acts.length = 0;
  acts.push({ type: 'text', text: '嗯' }, { type: 'text', text: '嗯' }, { type: 'text', text: '嗯' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '加了张表情再说' }) });
  const l3 = (await idle(chatId)) ?? [];
  const e3 = l3.filter((m) => m.senderKind === 'agent' && m.body?.why?.epoch).pop()?.body?.why?.epoch;
  ok('★★ seq 只 +1（判定一次，不是每个 speaker 各判一次）', e3?.seq === e1.seq + 1, `${e1.seq} → ${e3?.seq}`);
  ok('★ 哈希变了（清单确实变了，不是假刷新）', e3?.hash !== e1.hash, `${e1.hash} → ${e3?.hash}`);
  ok('★ total 跟着变（4 张）', e3?.total === 4, String(e3?.total));

  console.log('\n--- ④d ★★ 一轮跑到一半改表情库：本轮不许变（结果冻结） ---');
  delayMs = 500;
  acts.length = 0;
  acts.push({ type: 'text', text: '嗯' }, { type: 'text', text: '嗯' }, { type: 'text', text: '嗯' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '中途改库试试' }) });
  await sleep(250); // 这时候 A 大概已经回完、B/C 还在跑
  await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[中途加的]' }) });
  const l4 = (await idle(chatId)) ?? [];
  const mid = l4.filter((m) => m.senderKind === 'agent' && m.body?.why?.epoch).slice(-3);
  ok('这一轮仍然三个人都回了', mid.length === 3, `${mid.length} 条`);
  ok('★★ 中途改库不影响本轮：三条的 seq 还是同一个', new Set(mid.map((m) => m.body.why.epoch.seq)).size === 1, mid.map((m) => m.body.why.epoch.seq).join(','));
  ok('★★ 而且 seq 仍是加表情之前那一代（没重算）', mid.every((m) => m.body.why.epoch.seq === e3.seq), `期望 ${e3.seq}，实际 ${mid.map((m) => m.body.why.epoch.seq).join(',')}`);
  const midPrompts = prompts.slice(-3).map((p) => JSON.stringify(p.messages ?? []));
  ok('★★ 连 prompt 里都没有那张中途加的表情（冻结的是真内容，不只是数字）', midPrompts.every((t) => !t.includes('中途加的')), `${midPrompts.filter((t) => t.includes('中途加的')).length} 条含它`);
  delayMs = 0;

  console.log('\n--- ④e 下一条 user turn 才把新表情算进去 ---');
  acts.length = 0;
  acts.push({ type: 'text', text: '嗯' }, { type: 'text', text: '嗯' }, { type: 'text', text: '嗯' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '现在应该有了' }) });
  const l5 = (await idle(chatId)) ?? [];
  const e5 = l5.filter((m) => m.senderKind === 'agent' && m.body?.why?.epoch).pop()?.body?.why?.epoch;
  ok('★ 下一个 turn seq +1', e5?.seq === e3.seq + 1, `${e3.seq} → ${e5?.seq}`);
  ok('★ 新表情进清单了（total 5）', e5?.total === 5, String(e5?.total));

  // ================================================================ ⑤ 重启不变
  console.log('\n--- ⑤ ★★ 重启前后：seq 与清单哈希都不许变 ---');
  const beforeRestart = await api(`/api/chats/${chatId}/debug`);
  const staticBefore = String(beforeRestart.body?.lastContext?.staticText ?? '');
  ok('拿到重启前的静态段', staticBefore.length > 0, `${staticBefore.length} 字`);
  srv.child.kill('SIGTERM');
  await sleep(800);
  srv = startServer();
  ok('服务重启成功', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  const afterRestartDbg = await api(`/api/chats/${chatId}/debug`);
  const staticAfter = String(afterRestartDbg.body?.lastContext?.staticText ?? '');
  ok('★★ 重启后静态段（含表情清单）逐字相同', staticAfter === staticBefore, `${staticBefore === staticAfter ? '一致' : '不一致'}`);
  acts.length = 0;
  acts.push({ type: 'text', text: '嗯' }, { type: 'text', text: '嗯' }, { type: 'text', text: '嗯' });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '重启后再说一句' }) });
  const l6 = (await idle(chatId)) ?? [];
  const e6 = l6.filter((m) => m.senderKind === 'agent' && m.body?.why?.epoch).pop()?.body?.why?.epoch;
  ok('★★ 重启后 epoch.seq 不变（快照是持久化的）', e6?.seq === e5?.seq, `${e5?.seq} → ${e6?.seq}`);
  ok('★★ 重启后清单哈希不变', e6?.hash === e5?.hash, `${e5?.hash} → ${e6?.hash}`);

  srv.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  try {
    fake.close();
  } catch {
    /* ignore */
  }
  if (!process.argv.includes('--keep')) {
    try {
      if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
