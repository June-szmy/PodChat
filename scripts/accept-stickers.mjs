// 表情功能验收（v0.13）
//
// 这一套盯的是「agent 到底看到了什么」——那是整个功能的设计前提。
//
//   ① 纯函数：标签 40 字节（**不是 40 字符**）、自动补方括号、太泛的标签被拒、别名清洗
//   ② AI 起名的清洗：模型不听话时的四种典型形态都要能被洗成可用的标签
//   ③ CRUD：建 / 改 / 删 / 同名拒绝 / 超长拒绝
//   ④ ★ **静态段里只有 label，没有 blob** —— 这是「图不进上下文」的直接证据
//   ⑤ ★ 用户发表情：kind='sticker'、body.text 存 label（不是空串）
//   ⑥ ★ agent 用 send_sticker 发：真的插了一条消息，且回灌给它的是「已发表情：X」
//   ⑦ 表情进 L1 但不进 FTS（搜标签不该搜出一堆表情）
//
// 用法：node scripts/accept-stickers.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  LABEL_MAX_BYTES,
  labelBytes,
  normalizeAliases,
  normalizeLabel,
  validateLabel,
  findByLabel,
} from '../apps/server/src/core/stickers.ts';
import { cleanSuggestedLabel } from '../apps/server/src/core/stickersuggest.ts';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'stickers-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14693);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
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

const msgs = (chatId, limit = 200) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);

async function idle(chatId, timeout = 60000) {
  const t0 = Date.now();
  await sleep(700);
  while (Date.now() - t0 < timeout) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) return list;
    await sleep(250);
  }
  return null;
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function main() {
  console.log('\n=== 表情功能（v0.13）===\n');

  // ================================================================ ① 纯函数
  console.log('--- ① 标签校验（40 字节 ≠ 40 字符）---');
  ok('`[鲜花]` 8 字节，合规', validateLabel('[鲜花]').ok === true, '');
  ok('`[鲸鱼娘点头]` 17 字节，合规', validateLabel('[鲸鱼娘点头]').ok === true, `实际 ${labelBytes('[鲸鱼娘点头]')} 字节`);
  ok('★ `[蓝发鲸鱼娘女仆微笑摆手]` 35 字节，40 上限下**合规**（v0.21.20 从 20 提到 40 的直接后果）', validateLabel('[蓝发鲸鱼娘女仆微笑摆手]').ok === true, `实际 ${labelBytes('[蓝发鲸鱼娘女仆微笑摆手]')} 字节`);
  ok('★ `[蓝发鲸鱼娘女仆微笑着摆了摆手]` 44 字节，被拒', validateLabel('[蓝发鲸鱼娘女仆微笑着摆了摆手]').ok === false, `实际 ${labelBytes('[蓝发鲸鱼娘女仆微笑着摆了摆手]')} 字节`);
  /**
   * ★★ 这条是整套里最重要的一条负向断言：用 `s.length` 判会得到 16（< 40，判合规），
   *    实际 44 字节。把它写成显式断言，免得哪天有人「顺手优化」成 s.length。
   */
  ok(
    '★★ 同一个标签：s.length=16（会误判合规）但字节=44 —— 必须按字节判',
    '[蓝发鲸鱼娘女仆微笑着摆了摆手]'.length === 16 && labelBytes('[蓝发鲸鱼娘女仆微笑着摆了摆手]') === 44,
    `length=${'[蓝发鲸鱼娘女仆微笑着摆了摆手]'.length} bytes=${labelBytes('[蓝发鲸鱼娘女仆微笑着摆了摆手]')}`,
  );
  ok('上限常量就是 40', LABEL_MAX_BYTES === 40, String(LABEL_MAX_BYTES));

  ok('★ 不带方括号会自动补上', normalizeLabel('鲸鱼娘点头') === '[鲸鱼娘点头]', normalizeLabel('鲸鱼娘点头'));
  ok('★ 已经带方括号的不重复加', normalizeLabel('[鲸鱼娘点头]') === '[鲸鱼娘点头]', normalizeLabel('[鲸鱼娘点头]'));
  ok('只带半边括号也能规整', normalizeLabel('[鲸鱼娘点头') === '[鲸鱼娘点头]', normalizeLabel('[鲸鱼娘点头'));
  ok('换行被压成空格', normalizeLabel('[鲸鱼娘\n点头]') === '[鲸鱼娘 点头]', normalizeLabel('[鲸鱼娘\n点头]'));

  console.log('\n--- ① 太泛的标签要拒（不然 send_sticker 永远命中第一个）---');
  for (const bad of ['[表情]', '[图片]', '[未知]', '[什么]', '[无]']) {
    ok(`${bad} 被拒`, validateLabel(bad).ok === false, '');
  }
  ok('空标签被拒', validateLabel('  ').ok === false, '');

  console.log('\n--- ① 别名清洗 ---');
  ok('数组去重', JSON.stringify(normalizeAliases(['肯定', '肯定', '点头'])) === '["肯定","点头"]', JSON.stringify(normalizeAliases(['肯定', '肯定', '点头'])));
  ok('★ 逗号/顿号/空格都能分隔', JSON.stringify(normalizeAliases('肯定, 点头、同意 好')) === '["肯定","点头","同意","好"]', JSON.stringify(normalizeAliases('肯定, 点头、同意 好')));
  ok('超字节的别名被丢掉（不挤上下文）', !normalizeAliases(['蓝发鲸鱼娘女仆微笑摆手的别名词']).includes('蓝发鲸鱼娘女仆微笑摆手的别名词'), '');
  ok('别名最多 8 个', normalizeAliases(Array.from({ length: 20 }, (_, i) => `a${i}`)).length === 8, String(normalizeAliases(Array.from({ length: 20 }, (_, i) => `a${i}`)).length));

  // ================================================================ ② AI 起名清洗
  console.log('\n--- ② AI 起名：模型不听话时的四种形态 ---');
  const c1 = cleanSuggestedLabel('[鲸鱼娘点头]');
  ok('理想形态原样通过', c1.label === '[鲸鱼娘点头]' && !c1.truncated, JSON.stringify(c1));
  const c2 = cleanSuggestedLabel('标签：[鲸鱼娘点头]');
  ok('★ 前面带「标签：」也能取出方括号', c2.label === '[鲸鱼娘点头]', c2.label);
  const c3 = cleanSuggestedLabel('[鲸鱼娘点头]。[鲸鱼娘挥手]');
  ok('★ 一次给两个 → 只取第一个', c3.label === '[鲸鱼娘点头]', c3.label);
  const c4 = cleanSuggestedLabel('[蓝发鲸鱼娘女仆微笑着点点头]');
  ok('★ 超长会被截断且**标出来**（不是静默截断）', c4.truncated === true && labelBytes(c4.label) <= LABEL_MAX_BYTES, `${c4.label} ${labelBytes(c4.label)} 字节`);
  ok('★★ 截断不会把 UTF-8 序列切坏（结果仍是合法字符串）', !c4.label.includes('\uFFFD'), c4.label);
  const c5 = cleanSuggestedLabel('鲸鱼娘点头，表示同意');
  ok('★ 没方括号时取第一段', c5.label === '[鲸鱼娘点头]', c5.label);
  const c6 = cleanSuggestedLabel('  [鲜花]。  ');
  ok('句号被剥掉', c6.label === '[鲜花]', c6.label);

  // ================================================================ 服务端
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  const srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  console.log('\n--- ③ CRUD ---');
  const up = await fetch(`${BASE}/api/upload?name=st.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const upJson = await up.json();
  ok('上传一张图', up.status === 200 && !!upJson.blob, String(upJson.blob ?? '').slice(0, 12));

  const created = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '鲸鱼娘点头', aliases: ['肯定', '点头'] }) });
  ok('★ 建表情（自动补方括号）', created.status === 200 && created.body?.sticker?.label === '[鲸鱼娘点头]', created.body?.sticker?.label);
  ok('别名存下来了', JSON.stringify(created.body?.sticker?.aliases) === '["肯定","点头"]', JSON.stringify(created.body?.sticker?.aliases));
  const sid = created.body?.sticker?.id;

  const dup = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲸鱼娘点头]' }) });
  ok('★ 同名拒绝（否则 send_sticker 永远命中第一个）', dup.status === 400, `status=${dup.status}`);

  const longLabel = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '蓝发鲸鱼娘女仆微笑着摆了摆手' }) });
  ok('★ 超 40 字节被拒（服务端也校验，不只前端）', longLabel.status === 400, `status=${longLabel.status} ${String(longLabel.body?.error ?? '').slice(0, 40)}`);

  const flower = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲜花]' }) });
  ok('建第二个表情', flower.status === 200, '');

  const renamed = await api(`/api/stickers/${sid}`, { method: 'PUT', body: JSON.stringify({ label: '[鲸鱼娘点头2]' }) });
  ok('改名', renamed.status === 200 && renamed.body?.sticker?.label === '[鲸鱼娘点头2]', renamed.body?.sticker?.label);
  await api(`/api/stickers/${sid}`, { method: 'PUT', body: JSON.stringify({ label: '[鲸鱼娘点头]' }) });

  // ================================================================ ④ 静态段
  console.log('\n--- ④ ★ 静态段里只有 label，没有 blob ---');
  const agent = (await api('/api/agents')).body[0];
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '表情测试群', members: [agent.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  const chatId = chat.body?.id;
  ok('建群', !!chatId, String(chatId));

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '好的' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 说句话` }) });
  await idle(chatId);
  const dbg = await api(`/api/chats/${chatId}/debug`);
  const seg = String(dbg.body?.lastContext?.staticText ?? '');
  ok('debug 能读到静态段', seg.length > 0, `${seg.length} 字`);
  ok('★ 静态段里有「## 可用的表情」', seg.includes('## 可用的表情'), '');
  ok('★ 静态段里有标签', seg.includes('[鲸鱼娘点头]') && seg.includes('[鲜花]'), '');
  ok('★ 静态段里有别名（模型说「肯定」也认得）', seg.includes('肯定'), '');
  /**
   * ★★ 这是整个功能的**核心不变量**：图绝不能进上下文。
   *    用 blob 哈希去搜静态段 —— 搜到就说明哪里漏了。
   */
  ok('★★ 静态段里**没有 blob 哈希**（图不进上下文）', !seg.includes(upJson.blob), String(upJson.blob).slice(0, 12));

  // ================================================================ ⑤ 用户发表情
  console.log('\n--- ⑤ 用户发表情 ---');
  const sentSticker = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '', stickerId: sid }) });
  ok('★ 只传 stickerId、text 空也能发', sentSticker.status === 200, `status=${sentSticker.status}`);
  const um = sentSticker.body?.userMessage;
  ok("★★ kind 是 'sticker'", um?.kind === 'sticker', String(um?.kind));
  ok('★★ body.text 存的是 label 而不是空串（否则导出/预览会显示空气泡）', um?.body?.text === '[鲸鱼娘点头]', JSON.stringify(um?.body?.text));
  ok('★ body 里有附件（图）', (um?.body?.attachments ?? []).length === 1, String((um?.body?.attachments ?? []).length));
  await idle(chatId);

  // ================================================================ ⑥ v0.22：内联表情
  console.log('\n--- ⑥ v0.22：agent 在正文里写 [标签]（send_sticker 已删）---');
  const usesBefore = Number((await api('/api/stickers')).body.stickers.find((s) => s.id === sid)?.uses ?? 0);
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '好呀，我同意[肯定]。' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 你同意吗` }) });
  const list6 = (await idle(chatId)) ?? [];
  const agentReply = list6.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
  /** ★ 正文保留**模型写出来的那个词**（这里写的是别名「肯定」），不是标签原文 —— 渲染层才按别名换图 */
  ok('★ 表情跟着正文那一条走（不再单独插一条 sticker 消息）', String(agentReply?.body?.text ?? '').includes('[肯定]'), JSON.stringify(agentReply?.body?.text));
  ok(
    '★★ 这一轮没有「已发表情」的工具往返（省掉一次模型调用 —— 删工具的唯一理由）',
    !list6.some((m) => m.kind === 'tool_result' && String(m.body?.text ?? '').includes('已发表情')),
    '',
  );
  const usesAfter = Number((await api('/api/stickers')).body.stickers.find((s) => s.id === sid)?.uses ?? 0);
  ok('★★ 内联用了一次 → uses +1（记账在服务端落消息时做，别名「肯定」也要算）', usesAfter === usesBefore + 1, `${usesBefore} → ${usesAfter}`);
  ok('★ body.text 保留方括号原文（导出 / 搜索 / 复制都靠它）', String(agentReply?.body?.text ?? '').includes('[肯定]'), '');

  console.log('\n--- ⑥ 记账口径：markdown 链接里的那个不算 ---');
  const usesBefore2 = Number((await api('/api/stickers')).body.stickers.find((s) => s.id === sid)?.uses ?? 0);
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '看这个 [鲸鱼娘点头](https://example.com) 链接' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 给个链接` }) });
  await idle(chatId);
  const usesAfter2 = Number((await api('/api/stickers')).body.stickers.find((s) => s.id === sid)?.uses ?? 0);
  ok('★ `[标签](url)` 是链接，不记 use', usesAfter2 === usesBefore2, `${usesBefore2} → ${usesAfter2}`);

  // ================================================================ ⑦ FTS
  console.log('\n--- ⑦ 表情消息不进 FTS；内联表情是正文，性质不同 ---');
  const search = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('鲸鱼娘点头')}`);
  const hits = search.body?.hits ?? [];
  ok('搜索接口返回 hits 数组（形状对，别让下面的断言空转）', Array.isArray(hits), `status=${search.status}`);
  ok(
    "★ kind='sticker' 的旧表情消息**不进 FTS**（v0.13 的口径没变）",
    !hits.some((h) => h.kind === 'sticker'),
    `命中 ${hits.length} 条：${hits.map((h) => h.kind).join(',') || '（空）'}`,
  );
  /**
   * ★ v0.22 的新口径：内联表情是**正文的一部分**，所以它所在的那条 text 消息会被搜到 ——
   *   这是刻意的（「那句话里用过哪张表情」应该可检索），不是漏索引。
   *   这里不断言「一定搜到」：FTS 对中文的分词口径不是这套验收要管的，搜不到不算错。
   */
  ok('★ 内联表情不会把消息变成 sticker kind（正文仍是 text）', !hits.some((h) => h.kind !== 'text'), hits.map((h) => h.kind).join(',') || '（空）');
  // ================================================================ ⑧ 删除
  console.log('\n--- ⑧ 删除 ---');
  const del = await api(`/api/stickers/${sid}`, { method: 'DELETE' });
  ok('删得掉', del.status === 200, `status=${del.status}`);
  const after = await api('/api/stickers');
  ok('列表里没了', !(after.body?.stickers ?? []).some((s) => s.id === sid), JSON.stringify((after.body?.stickers ?? []).map((s) => s.label)));
  const delAgain = await api(`/api/stickers/${sid}`, { method: 'DELETE' });
  ok('删不存在的 → 404（不静默成功）', delAgain.status === 404, `status=${delAgain.status}`);

  srv.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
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
