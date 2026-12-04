// 表情手动排序 + 别名编辑验收（v0.22.1）
//
// 六月 2026-11-29 拍的两条：
//   ① 「比起置顶，要能调顺序」→ 设置页拖动 / ↑↓，存 settings，**新加的插最前**（QQ 习惯）
//   ② 「别名还是不能改」→ 编辑框一次改描述 + 别名
//
// 这一套盯：
//   A. 顺序接口：整表覆盖 / 去重 / 忽略不存在的 id / 没提到的补尾巴 / 坏参数 400
//   B. 新建插最前、删除摘掉死 id
//   C. **顺序真的影响模型清单**（前 10 = 固定位）—— 不然用户排了半天只影响界面
//   D. 别名：新建宽容（warnings）、编辑严格（400）、首尾方括号归一
//   E. 纯函数：`selectWindowParts({order})` 的固定位 / 轮换 / 稳定性
//
// 用法：node scripts/accept-sticker-order.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { aliasIssues, describeAliasDrop } from '../apps/server/src/core/stickers.ts';
import { selectWindowParts } from '../apps/server/src/core/stickerwindow.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'sticker-order-data');
useDataDir(DATA);
assertIsolated();
const PORT = await freePort(14713);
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
  await sleep(600);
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

// ---------------------------------------------------------------- 纯函数
console.log('\n=== 表情排序 + 别名编辑（v0.22.1）===\n');
console.log('--- ① selectWindowParts：顺序决定固定位与轮换 ---');
const mkSticker = (i) => ({ id: `s${i}`, blob: 'b', thumb: null, label: `[表情${i}]`, aliases: [], scope: 'global', ownerId: null, uses: 0, lastUsedAt: null, createdAt: 1000 + i, conflict: false });
const many = Array.from({ length: 25 }, (_, i) => mkSticker(i));
const order = many.map((s) => s.id).reverse(); // 倒着来
const w = selectWindowParts({ stickers: many, seq: 1, order });
ok('25 张 < 窗口 30：全在清单里（库小，不轮换、也没有固定位之分）', w.ids.length === 25 && w.pinned.length === 0, `${w.ids.length} 条`);
ok('清单第一条就是 order 第一条', w.ids[0] === order[0], `${w.ids[0]} vs ${order[0]}`);
const w2 = selectWindowParts({ stickers: many, seq: 1, order });
ok('同一 seq 两次输出完全一致（缓存友好）', JSON.stringify(w) === JSON.stringify(w2), '');
const many2 = Array.from({ length: 45 }, (_, i) => mkSticker(1000 + i));
const flatOrder = many2.map((s) => s.id);
const w4 = selectWindowParts({ stickers: many2, seq: 1, order: flatOrder });
ok('★★ 库比窗口大：常驻 16 个，uses 全 0 时按 order 顺序兜底', w4.pinned.length === 16 && JSON.stringify(w4.pinned) === JSON.stringify(flatOrder.slice(0, 16)), `${w4.pinned.length} 条`);
ok('清单总长 40、第一条仍是 order 第一条', w4.ids.length === 40 && w4.ids[0] === flatOrder[0], `${w4.ids.length}`);
// ★★ v0.22.2 的核心：常驻位按 uses 排，不按 order 排
const usedPool = many2.map((s, i) => ({ ...s, uses: i >= 40 ? 99 : 0 }));
const w4b = selectWindowParts({ stickers: usedPool, seq: 1, order: flatOrder });
ok('★★★ 常驻位是 uses 前 16（把最后 5 张刷成高使用 → 它们进常驻）', w4b.pinned.slice(0, 5).every((id) => flatOrder.slice(40).includes(id)), `${w4b.pinned.slice(0, 3).join(',')}`);
const w5 = selectWindowParts({ stickers: many2, seq: 2, order: flatOrder });
ok('seq 变了会轮换（成员有变化，但固定位不变）', JSON.stringify(w5.pinned) === JSON.stringify(w4.pinned) && JSON.stringify(w5.ids) !== JSON.stringify(w4.ids), '');
ok('没有 order 时退回老策略（不报错、还是 40 条）', selectWindowParts({ stickers: many2, seq: 1 }).ids.length === 40, '');
ok('轮换能覆盖到窗口外的：seq 多跑几轮，出现的 id 集合会变大', (() => {
  const seen = new Set();
  for (let seq = 0; seq < 8; seq++) for (const id of selectWindowParts({ stickers: many2, seq, order: flatOrder }).ids) seen.add(id);
  return seen.size > 40;
})(), '');

console.log('\n--- ① 别名清洗的 dropped 明细 ---');
const ai = aliasIssues(['肯定', '蓝发鲸鱼娘女仆微笑摆手的别名词', 'a[b', '肯定']);
ok('合法别名保留、重复静默去重', JSON.stringify(ai.list) === '["肯定"]', JSON.stringify(ai.list));
ok('★ 超长 / 夹方括号的都给理由（不再静默吞）', ai.dropped.length === 2 && ai.dropped.some((d) => d.reason === 'too_long') && ai.dropped.some((d) => d.reason === 'bracket'), JSON.stringify(ai.dropped.map((d) => d.reason)));
ok('理由是人话（界面直接显示）', describeAliasDrop({ value: 'x', reason: 'too_long' }).includes('字节'), describeAliasDrop({ value: 'x', reason: 'too_long' }));
ok('超过 8 个的部分也会被标出来', aliasIssues(Array.from({ length: 10 }, (_, i) => `a${i}`)).dropped.length === 2, '');

// ---------------------------------------------------------------- 服务端
if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
const srv = startServer();
if (!(await waitReady())) {
  console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
  srv.child.kill('SIGTERM');
  finish(); // finish() 内部 process.exit，不会再往下走
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const up = await fetch(`${BASE}/api/upload?name=st.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
const upJson = await up.json();
const blob = upJson.blob;

async function create(label, aliases = []) {
  const r = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob, label, aliases }) });
  return r;
}
const listNow = async () => (await api('/api/stickers')).body.stickers;
const idsOf = (l) => l.map((s) => s.id);
const labelsOf = (l) => l.map((s) => s.label);

console.log('\n--- ② 新建插最前（QQ 习惯）---');
const a = await create('[甲]');
const b = await create('[乙]');
const c = await create('[丙]');
ok('三张都建好了', !!(a.body?.sticker?.id && b.body?.sticker?.id && c.body?.sticker?.id), '');
let l = await listNow();
ok('★★ 最新建的排第一（[丙]、[乙]、[甲]）', JSON.stringify(labelsOf(l)) === '["[丙]","[乙]","[甲]"]', JSON.stringify(labelsOf(l)));

console.log('\n--- ③ 顺序接口 ---');
const reordered = await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: [a.body.sticker.id, c.body.sticker.id, b.body.sticker.id] }) });
ok('调顺序成功', reordered.status === 200, JSON.stringify(reordered.body).slice(0, 60));
l = await listNow();
ok('★ GET 回来的顺序就是摆的顺序', JSON.stringify(labelsOf(l)) === '["[甲]","[丙]","[乙]"]', JSON.stringify(labelsOf(l)));

const dup = await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: [b.body.sticker.id, b.body.sticker.id, a.body.sticker.id] }) });
ok('重复 id 被去重', dup.status === 200, '');
l = await listNow();
ok('没提到的（[丙]）补到尾巴', JSON.stringify(labelsOf(l)) === '["[乙]","[甲]","[丙]"]', JSON.stringify(labelsOf(l)));

const badId = await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: ['stk_不存在', a.body.sticker.id] }) });
ok('不存在的 id 被忽略（不 500、不写坏数据）', badId.status === 200, '');
l = await listNow();
ok('只把有效的那个挪到最前', labelsOf(l)[0] === '[甲]', JSON.stringify(labelsOf(l)));

ok('ids 不是数组 → 400', (await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: 'abc' }) })).status === 400, '');
ok('一个有效 id 都没有 → 400（不把 order 清空）', (await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: ['stk_都没有'] }) })).status === 400, '');
l = await listNow();
ok('400 之后顺序没被改动', labelsOf(l)[0] === '[甲]', JSON.stringify(labelsOf(l)));

console.log('\n--- ④ 删除表情要摘掉死 id ---');
await api(`/api/stickers/${a.body.sticker.id}`, { method: 'DELETE' });
l = await listNow();
ok('删掉的那张不在列表里', !idsOf(l).includes(a.body.sticker.id), '');
ok('剩下的顺序保持（[乙] 或 [丙] 顶上，不炸）', l.length === 2, JSON.stringify(labelsOf(l)));

console.log('\n--- ⑤ 顺序真的影响模型清单（不然排了白排）---');
// 建到 12 张，确保「固定位 10 条」生效
for (let i = 0; i < 10; i += 1) await create(`[填充${i}]`);
l = await listNow();
ok('现在有 12 张', l.length === 12, String(l.length));
// 把最后一张挪到第一位
const last = l[l.length - 1];
const restIds = idsOf(l).filter((x) => x !== last.id);
await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: [last.id, ...restIds] }) });
const agent = (await api('/api/agents')).body[0];
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'group', title: '排序测试群', members: [agent.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body?.id;
await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '好的' }) });
await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 说句话` }) });
await idle(chatId);
const dbg = await api(`/api/chats/${chatId}/debug`);
const seg = String(dbg.body?.lastContext?.staticText ?? '');
const firstBullet = (seg.match(/^- (\[[^\]]+\])/m) ?? [])[1] ?? '';
ok('★★ 静态段清单第一条 = 用户摆的第一条（顺序进了 prompt）', firstBullet === last.label, `首条 ${firstBullet} / 期望 ${last.label}`);

console.log('\n--- ⑥ 别名：新建宽容 / 编辑严格 ---');
const loose = await create('[别名测试]', ['肯定', '蓝发鲸鱼娘女仆微笑摆手的别名词']);
ok('★ 新建：非法别名不挡整张图（200）', loose.status === 200, String(loose.status));
ok('★ 而且明确说「哪个没存上、为什么」', Array.isArray(loose.body?.warnings) && loose.body.warnings.join('').includes('字节'), JSON.stringify(loose.body?.warnings));
const looseId = loose.body?.sticker?.id;
ok('存下来的别名只有合法的那个', JSON.stringify(loose.body?.sticker?.aliases) === '["肯定"]', JSON.stringify(loose.body?.sticker?.aliases));

const strict = await api(`/api/stickers/${looseId}`, { method: 'PUT', body: JSON.stringify({ label: '[别名测试]', aliases: ['好', '这个别名特别特别特别特别特别特别长'] }) });
ok('★★ 编辑：任一别名非法 → 整条 400（不搞「保存成功但少了俩」）', strict.status === 400, `status=${strict.status}`);
const afterStrict = (await listNow()).find((s) => s.id === looseId);
ok('★ 400 之后别名词表**一点没变**（不是改了一半）', JSON.stringify(afterStrict?.aliases) === '["肯定"]', JSON.stringify(afterStrict?.aliases));

const fix = await api(`/api/stickers/${looseId}`, { method: 'PUT', body: JSON.stringify({ label: '[别名测试2]', aliases: ['点头', '同意'] }) });
ok('★ 合法输入能改描述 + 别名（一次保存）', fix.status === 200 && fix.body?.sticker?.label === '[别名测试2]' && JSON.stringify(fix.body?.sticker?.aliases) === '["点头","同意"]', JSON.stringify(fix.body?.sticker).slice(0, 80));

const bracketed = await create('[方括号别名]', ['[肯定]']);
ok('别名首尾方括号归一（[肯定] → 肯定）', JSON.stringify(bracketed.body?.sticker?.aliases) === '["肯定"]' && (bracketed.body?.warnings ?? []).length === 0, JSON.stringify(bracketed.body?.sticker?.aliases));

console.log('\n--- ⑦ 顺序变了要广播（别的标签页要重拉）---');
const events = [];
const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws`);
await new Promise((resolve) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', resolve);
  setTimeout(resolve, 3000);
});
ws.addEventListener('message', (e) => {
  try {
    events.push(JSON.parse(String(e.data)));
  } catch {
    /* ignore */
  }
});
await sleep(200);
const x = await create('[广播排序]');
await api('/api/stickers/order', { method: 'PUT', body: JSON.stringify({ ids: [x.body.sticker.id, ...idsOf(await listNow())] }) });
await sleep(600);
ok('★ 调顺序 → 广播 stickers_changed', events.some((e) => e?.t === 'stickers_changed'), `收到 ${events.length} 个事件`);
try {
  ws.close();
} catch {
  /* ignore */
}

srv.child.kill('SIGTERM');
await sleep(300);
finish();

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
