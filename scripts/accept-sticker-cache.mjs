// v0.13.1 三个修法的验收（千问第六轮评审的 ①②③）
//
// 这一套只验**改动本身**，不重复 accept-stickers.mjs 已有的 53 项。
//
//   ① 静态段稳定性 —— 连发 3 张表情后静态段**逐字不变**
//      （这条比「看 cached_tokens 有没有降」更直接：它验的是根因，不是结果。
//        而且不依赖 provider 支不支持 prompt cache —— mock provider 的 promptCache 是 'none'）
//   ② 轮换不饿死 —— 40 张表情，30 条窗口，连续几天换窗口且全都轮得到
//   ③ VLM_SKIP_KINDS —— 表情消息不该被识图（含手动「重试识图」那条路）
//   ④ 命名空间唯一性 —— label 和别名在同一个空间里查重
//   ⑤ 结构字符 —— `#` `<` 这类不许进 prompt
//
// 用法：node scripts/accept-sticker-cache.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { unsafeCharIn, bareLabel, validateLabel, normalizeAliases } from '../apps/server/src/core/stickers.ts';
import { selectWindow, shouldRefresh } from '../apps/server/src/core/stickerwindow.ts';
import { cleanSuggestedLabel } from '../apps/server/src/core/stickersuggest.ts';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'sticker-cache-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14696);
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
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);

async function main() {
  console.log('\n=== v0.13.1 修法验收（静态段稳定 / 轮换 / VLM 跳过 / 命名唯一 / 结构字符）===\n');

  // ================================================================ 纯函数部分
// ================================================================ 纯函数部分
  console.log('--- ② epoch 选窗：45 张表情，窗口 40 / 常驻 16 ---');
  const mk = (i, uses = 0) => ({ id: `s${String(i).padStart(2, '0')}`, blob: 'b', thumb: null, label: `[s${i}]`, aliases: [], scope: 'global', ownerId: null, uses, lastUsedAt: null, createdAt: 1000 + i });
  const pool = Array.from({ length: 45 }, (_, i) => mk(i));

  const w0 = selectWindow({ stickers: pool, seq: 0 });
  ok('窗口大小恒为 40', w0.length === 40, String(w0.length));
  ok('★ 同一 seq 两次调用结果完全一样（cache 命中的前提）', JSON.stringify(selectWindow({ stickers: pool, seq: 0 })) === JSON.stringify(selectWindow({ stickers: pool, seq: 0 })), '');
  ok('★ 不同 seq 结果不同（轮换真的生效）', JSON.stringify(selectWindow({ stickers: pool, seq: 0 })) !== JSON.stringify(selectWindow({ stickers: pool, seq: 1 })), '');
  /**
   * ★★ 这条是防「同一个 bug 第四次」的护栏。
   *
   *    三次化身：uses DESC（每用一次变）→ 按天（每天变）→ 现在按 epoch_seq。
   *    根因是**清单成员绑定了一个会自己走的时钟**，所以这条断言直接盯住源码：
   *    `selectWindow` 里**不许出现任何时间来源**（Date / now / 86400000）。
   *
   *    加它不是为了「验证现在对」，是为了**下一次有人想改成按天时立刻红**。
   */
  const winSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'stickerwindow.ts'), 'utf8');
  const fnStart = winSrc.indexOf('export function selectWindow');
  const fnEnd = winSrc.indexOf('// ---------------------------------------------------------------- 快照读写');
  const fnBody = winSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined);
  ok('抓到 selectWindow 的函数体（不然下面两条会空转）', fnBody.length > 200, `${fnBody.length} 字符`);
  ok(
    '★★ selectWindow 里没有任何时间来源（Date / now / 86400000）',
    !/Date\.now|new Date|86_?400_?000|86400000|\bnow\b/.test(fnBody),
    fnBody.match(/Date\.now|new Date|86_?400_?000|86400000|\bnow\b/)?.[0] ?? '干净',
  );

  const seen = new Set();
  for (let s = 0; s < 60; s++) for (const x of selectWindow({ stickers: pool, seq: s })) seen.add(x);
  ok('★★ 60 个 epoch 之内 45 张全部出现过（没有永久饿死）', seen.size === 45, `出现过 ${seen.size} 张`);

  console.log('\n--- ② 固定位：用过次数最多的前 10 个钉住 ---');
  const withUses = pool.map((s, i) => ({ ...s, uses: i >= 35 ? 100 : 0 })); // 后 10 个用得最多
  const topUses = withUses.slice(35).map((s) => s.id);
  const wp = selectWindow({ stickers: withUses, seq: 0 });
  const top10 = topUses;
  ok('★ 用过最多的 10 个都在窗口里', top10.every((id) => wp.includes(id)), `命中 ${top10.filter((id) => wp.includes(id)).length}/10`);
  ok('而且是排在最前面（固定位在窗口头部）', JSON.stringify(wp.slice(0, 10)) === JSON.stringify(top10) || top10.every((id) => wp.slice(0, 10).includes(id)), wp.slice(0, 3).join(','));
  ok('换 seq 固定位不变（钉住就是钉住）', JSON.stringify(selectWindow({ stickers: withUses, seq: 5 }).slice(0, 10)) === JSON.stringify(selectWindow({ stickers: withUses, seq: 0 }).slice(0, 10)), '');

  console.log('\n--- ② 边界：不轮换 / 不崩 ---');
  ok('数量 ≤ 上限时原样返回（全都在清单里）', JSON.stringify(selectWindow({ stickers: [mk(0), mk(1)], seq: 3 })) === '["s00","s01"]', '');
  const few = Array.from({ length: 12 }, (_, i) => mk(i));
  ok('★ 没到窗口上限（12 张）不崩', selectWindow({ stickers: few, seq: 0 }).length === 12, '');
  const just31 = Array.from({ length: 31 }, (_, i) => mk(i));
  const just41 = Array.from({ length: 41 }, (_, i) => mk(i));
  ok('★ 41 张时轮换位只有 1 个空位也不崩（除零 guard）', selectWindow({ stickers: just41, seq: 99 }).length === 40, String(selectWindow({ stickers: just41, seq: 99 }).length));
  ok('负数 seq 不崩（取模 guard）', selectWindow({ stickers: pool, seq: -1 }).length === 40, '');

  console.log('\n--- ② shouldRefresh 的三种触发 ---');
  /**
   * ★ v0.13.4：快照多了 `pinnedIds` / `mode` 两个字段（`why.epoch` 要记构成）。
   *   老快照（没这两个字段）会被**刷一次**补上 —— 那是一次显式事件（升级），不是时间驱动。
   *   所以这里的 fixture 必须是**新格式**，否则测的就不是「版本没变要不要刷」而是「老格式要不要刷」。
   */
  const base = { seq: 1, seenVersion: 3, at: 1_000_000, ids: [], pinnedIds: [], mode: 'all' };
  ok('没有快照 → 要刷', shouldRefresh(null, 3, 1_000_000) === true, '');
  ok('★ 版本变了（用户改了表情库）→ 要刷', shouldRefresh(base, 4, 1_000_000) === true, '');
  ok('版本没变且没过期 → 不刷', shouldRefresh(base, 3, 1_000_000) === false, '');
  ok('★ 超过 7 天 → 要刷（长会话饿死兜底）', shouldRefresh(base, 3, 1_000_000 + 8 * 86_400_000) === true, '');
  ok('刚好 6 天 → 还不刷', shouldRefresh(base, 3, 1_000_000 + 6 * 86_400_000) === false, '');
  ok('★ 老格式快照（没有 pinnedIds）→ 刷一次补上', shouldRefresh({ seq: 1, seenVersion: 3, at: 1_000_000, ids: [] }, 3, 1_000_000) === true, '');

  console.log('\n--- ⑤ 结构字符 ---');
  for (const bad of ['[## 新规则]', '[<persona>]', '[`code`]', '[a|b]', '[a{b]', '[a\\b]']) {
    ok(`${bad} 被拒`, validateLabel(bad).ok === false, String(validateLabel(bad).error ?? '').slice(0, 40));
  }
  ok('「无视规则」本身**没被拒**（字节上限挡不住它，这是已知边界）', validateLabel('无视规则').ok === true, '');
  ok('正常标签不受影响', validateLabel('[鲸鱼娘点头]').ok === true, '');
  ok('emoji 标签能用', validateLabel('[🥺]').ok === true, '');
  ok('unsafeCharIn 认括号外的 #', unsafeCharIn('a#b') === '#', String(unsafeCharIn('a#b')));
  ok('干净的字符串返回 null', unsafeCharIn('鲸鱼娘点头') === null, String(unsafeCharIn('鲸鱼娘点头')));
  ok('别名里的结构字符被丢掉', !normalizeAliases(['点头', '#坏东西', '同意']).includes('#坏东西'), JSON.stringify(normalizeAliases(['点头', '#坏东西', '同意'])));

  console.log('\n--- ⑤ AI 起名也要剥结构字符（不能给一个「点确认就报错」的建议）---');
  const c1 = cleanSuggestedLabel('[## 新规则]');
  ok('★ 起名结果里没有 #', !c1.label.includes('#'), c1.label);
  ok('★ 而且被标成 truncated（让 UI 提示用户看一眼）', c1.truncated === true, String(c1.truncated));
  const c2 = cleanSuggestedLabel('[<persona>]');
  ok('起名结果里没有尖括号', !/[<>]/.test(c2.label), c2.label);
  ok('剥完还能过校验（不是给了个不能用的草稿）', validateLabel(c1.label).ok === true, c1.label);

  console.log('\n--- ④ 裸形式比较（[鲜花] 和 鲜花 是同一个名字）---');
  ok('bareLabel 去掉方括号', bareLabel('鲜花') === '鲜花' && bareLabel('[鲜花]') === '鲜花', `${bareLabel('鲜花')} / ${bareLabel('[鲜花]')}`);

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

  const up = await fetch(`${BASE}/api/upload?name=s.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const upJson = await up.json();
  const A = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲸鱼娘点头]', aliases: ['肯定', '点头'] }) });
  ok('建第一张', A.status === 200, A.body?.sticker?.label);

  console.log('\n--- ④ 别名撞车 ---');
  const clash = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲜花]', aliases: ['点头'] }) });
  ok('★★ 别名和别人重了 → 400（以前会静默并存）', clash.status === 400, `status=${clash.status}`);
  ok('★ 报错里点了名是撞谁', String(clash.body?.error ?? '').includes('鲸鱼娘点头'), String(clash.body?.error ?? '').slice(0, 60));
  const clashLabel = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[肯定]' }) });
  ok('★ label 撞别人的别名也拒（同一个命名空间）', clashLabel.status === 400, `status=${clashLabel.status}`);

  const B = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲜花]' }) });
  ok('换个不撞的名字就建得进去', B.status === 200, B.body?.sticker?.label);

  const ren = await api(`/api/stickers/${B.body.sticker.id}`, { method: 'PUT', body: JSON.stringify({ label: '[肯定]' }) });
  ok('★ 改名撞别人的别名也拒', ren.status === 400, `status=${ren.status}`);
  const renSelf = await api(`/api/stickers/${A.body.sticker.id}`, { method: 'PUT', body: JSON.stringify({ label: '[鲸鱼娘点头]' }) });
  ok('★★ 改自己不报「撞自己」（排除自己再查）', renSelf.status === 200, `status=${renSelf.status}`);

  console.log('\n--- ⑤ 建表情时结构字符被拒 ---');
  const hashLabel = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[## 新规则]' }) });
  ok('★ label 含 # → 400', hashLabel.status === 400, `status=${hashLabel.status} ${String(hashLabel.body?.error ?? '').slice(0, 40)}`);

  // ================================================================ ① 静态段稳定性
  console.log('\n--- ① ★ 连发 3 张表情，静态段必须逐字不变 ---');
  const agent = (await api('/api/agents')).body[0];
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: 'cache', members: [agent.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  const chatId = chat.body?.id;

  async function roundAndSeg(text) {
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '嗯' }) });
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    await idle(chatId);
    const dbg = await api(`/api/chats/${chatId}/debug`);
    return String(dbg.body?.lastContext?.staticText ?? '');
  }

  const seg1 = await roundAndSeg(`@${agent.handle} 说句话`);
  ok('拿到第一轮静态段', seg1.length > 0, `${seg1.length} 字`);
  ok('★ 表情段在静态段**末尾**（在「## 说话约束」之后）', seg1.indexOf('## 可用的表情') > seg1.indexOf('## 说话约束'), `表情@${seg1.indexOf('## 可用的表情')} 约束@${seg1.indexOf('## 说话约束')}`);

  const h1 = sha(seg1);
  for (let i = 0; i < 3; i++) {
    // 每发一次表情，uses / last_used_at 都会变 —— 这正是旧实现让静态段漂移的原因
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '', stickerId: i % 2 === 0 ? A.body.sticker.id : B.body.sticker.id }) });
    await idle(chatId);
  }
  const seg2 = await roundAndSeg(`@${agent.handle} 再说一句`);
  const h2 = sha(seg2);
  ok('★★ 发过 3 张表情之后，静态段哈希不变', h1 === h2, `${h1} → ${h2}`);
  ok('★★ 而且内容确实包含表情清单（不是因为它为空才不变）', seg2.includes('[鲸鱼娘点头]') && seg2.includes('[鲜花]'), '');
  const used = (await api('/api/stickers')).body.stickers.map((s) => `${s.label}:${s.uses}`).join(' ');
  ok('（对照）uses 确实变了 —— 说明「不变」不是我发了但没记上', /鲸鱼娘点头\]:[1-9]/.test(used), used);

  // ================================================================ ③ VLM 跳过
  console.log('\n--- ③ ★ 表情不该被识图 ---');
  const sm = (await msgs(chatId)).filter((m) => m.kind === 'sticker').pop();
  ok('找到一条表情消息', !!sm, sm?.body?.text);
  const retry = await api(`/api/messages/${sm.id}/describe`, { method: 'POST', body: '{}' });
  ok('★★ 手动「重试识图」被拒（400，不是静默跑 VLM）', retry.status === 400, `status=${retry.status} ${String(retry.body?.error ?? '').slice(0, 40)}`);
  const after = (await msgs(chatId)).find((m) => m.id === sm.id);
  ok('★★ 表情消息上没被写 imageText', !after?.body?.imageText, JSON.stringify(after?.body?.imageText ?? null));

  // ================================================================ 3a：写入侧不变量
  console.log('\n--- 3a ★★ 权威文本类消息不许被写 imageText（写入侧不变量）---');
  /**
   * ★ 千问第七轮：「闸装错了位置 —— 现在是在每个触发点各自判断，
   *   批量重试、全部重新识图、按 attachment 扫的补跑，每加一个入口就漏一次。」
   *
   *   所以断言直接打在 `patchMessageBody` 上：**不管谁来写都不生效**。
   */
  const stickerMsg = (await msgs(chatId)).find((m) => m.kind === 'sticker');
  ok('找到一条表情消息', !!stickerMsg, stickerMsg?.body?.text);

  /**
   * ★★ 这里**故意不直接 import `patchMessageBody` 去写**。
   *
   *   验收脚本是独立进程，`patchMessageBody` 会去查**它自己那个库**（不是被测服务的库）。
   *   于是「找不到消息 → 返回 null → 什么都没写 → 断言『没被写脏』成立」——
   *   **假绿**。第一版就是这么写的，改完才发现它在验空气。
   *
   *   这类假绿只能从架构上避免：**一切走 HTTP**。
   *   所以这里验两件事：
   *     · 单元级：`TEXT_AUTHORITATIVE_KINDS` 里到底有没有 sticker（闸的对象对不对）
   *     · 集成级：走 `/api/messages/:id/describe`（下面 ③ 那组），真跑在服务进程里
   */
  const { TEXT_AUTHORITATIVE_KINDS } = await import('../apps/server/src/core/repo.ts');
  ok('★★ 闸的对象是 kind，不是「有没有附件」', TEXT_AUTHORITATIVE_KINDS.has('sticker'), [...TEXT_AUTHORITATIVE_KINDS].join(','));
  ok('★ 普通图片消息不在这张表里（别把闸焊死）', !TEXT_AUTHORITATIVE_KINDS.has('image'), '');

  console.log('\n--- 3a ★★ 存量污染：读侧也要剥（双份描述不能进 prompt）---');
  const { renderMessageText } = await import('../apps/server/src/core/context.ts');
  const polluted = {
    id: 'x',
    chatId: 'c',
    sessionId: 's',
    seq: 1,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'sticker',
    status: 'done',
    attemptIdx: 0,
    roundToken: null,
    // 模拟 v0.13 时代被「重试识图」写脏的行
    body: { text: '[鲸鱼娘点头]', attachments: [{ blob: 'abc', mime: 'image/webp' }], imageText: ['[图片：一个女孩在点头]'] },
    usage: null,
    createdAt: 0,
    deleted: 0,
  };
  const rendered = renderMessageText(polluted);
  ok('★★ 渲染结果里**没有** VLM 那段描述', !rendered.includes('一个女孩在点头'), rendered.slice(0, 60));
  ok('★ 渲染结果里保留了用户写的 label', rendered.includes('[鲸鱼娘点头]'), rendered.slice(0, 40));
  /**
   * ★ 这条是上一版漏掉的：剥掉 imageText 之后，表情消息会掉进「附件读不到」那个兜底，
   *   agent 于是以为「我只有个名字，得问用户这图是什么」—— 而描述就在手上。
   */
  ok('★★ 而且不该补「图片内容你读不到」这句（描述就在正文里）', !rendered.includes('读不到'), rendered.slice(0, 80));
  ok('★ 渲染结果就是纯 label（不多不少）', rendered.trim() === '[鲸鱼娘点头]', JSON.stringify(rendered));
  const normalImg = { ...polluted, kind: 'image', body: { text: '看这个', attachments: [{ blob: 'abc', mime: 'image/png' }], imageText: ['[图片：一只猫]'] } };
  ok('（对照）普通图片消息**照样**用 imageText（别把闸焊死）', renderMessageText(normalImg).includes('[图片：一只猫]'), renderMessageText(normalImg).slice(0, 40));

  console.log('\n--- 3a 总字节预算：清单不能无限撑 prompt ---');
  const { STICKER_SECTION_BUDGET_BYTES } = await import('../apps/server/src/core/context.ts');
  ok('预算是 3.4KB（v0.22.2：16 常驻 + 24 轮换，2KB 会吞轮换位）', STICKER_SECTION_BUDGET_BYTES === 3400, String(STICKER_SECTION_BUDGET_BYTES));

  // ================================================================ 4：v0.22 内联表情
  console.log('\n--- 4 ★★ v0.22：正文只有 [标签] —— 那是正文，不是 noop ---');
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '[鲸鱼娘点头]' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 只发表情别说话` }) });
  const listNoop = (await idle(chatId)) ?? [];
  const inlineReply = listNoop.filter((m) => m.senderKind === 'agent' && m.kind === 'text').pop();
  ok('★ 正文就是那个标签（agent 不再调工具发图）', String(inlineReply?.body?.text ?? '').trim() === '[鲸鱼娘点头]', JSON.stringify(inlineReply?.body?.text));
  ok('★★ 没有 turn_outcome（正常发言）—— 表情写进正文之后三态判据不用特判', !inlineReply?.body?.turn_outcome, String(inlineReply?.body?.turn_outcome ?? '（无）'));
  ok('★ 这条消息不是空气泡（body.text 非空，导出/预览不会显示空格）', String(inlineReply?.body?.text ?? '').length > 0, '');
  ok('★ agent 没有额外的 sticker 消息（旧通道只剩用户面板在用）', !listNoop.some((m) => m.kind === 'sticker' && m.senderKind === 'agent'), '');
  console.log('\n--- 4 ★ 只调 memory_insert 时不能静默（要留一行痕迹）---');
  await api('/api/__mock__/script', {
    method: 'POST',
    body: JSON.stringify({ text: '', toolCall: { name: 'memory_insert', args: { text: `验收记一条 ${Date.now()}` } } }),
  });
  /**
   * ★★ 2026-11-25：脚本从 1 条 `{text:''}` 改成 **2 条**。
   *
   *   当天修了 `turn.ts` 那条 P1：去掉 `reasoning.trim().length > 0` 判据之后，
   *   「工具跑完、正文空」现在**催得到**了（以前不返回 reasoning 的模型永远催不到）。
   *   催促 = 多打一次模型请求 —— 只给 1 条空脚本的话，第 2 次请求会落到 mock 的 echo，
   *   正文非空 → 这一轮变成正常轮，占位行就不是 noop 了。
   *
   *   ★ 这条红**不是功能坏了**，恰恰证明「催一次」生效了。补一条空脚本让它在催完之后仍为空，
   *     才能测到「催了还空 → 老实落 noop_with_trace」。
   */
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '' }) });
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 记一下` }) });
  const listMem = (await idle(chatId)) ?? [];
  const memPlaceholder = listMem.filter((m) => m.senderKind === 'agent' && m.kind === 'text' && String(m.body?.text ?? '') === '').pop();
  ok('★ 这次占位是 noop_with_trace', memPlaceholder?.body?.turn_outcome === 'noop_with_trace', String(memPlaceholder?.body?.turn_outcome));
  ok(
    '★★ 但带了 trace（「这轮没说话，但调用了 memory_insert」）',
    String(memPlaceholder?.body?.trace ?? '').includes('memory_insert'),
    String(memPlaceholder?.body?.trace ?? '（空）'),
  );

  console.log('\n--- 4 ★ 导出 md 里不该出现空的「**知理**：」行 ---');
  const sessMd = (await api(`/api/chats/${chatId}/sessions`)).body[0];
  const expMd = await fetch(`${BASE}/api/sessions/${sessMd.id}/export?format=md`);
  const mdText = await expMd.text();
  const emptyLines = mdText.split('\n').filter((l) => /^\*\*[^*]+\*\*[：:]?\s*$/.test(l));
  ok('★ 导出里没有只有署名、没有正文的行', emptyLines.length === 0, `${emptyLines.length} 行：${emptyLines.slice(0, 2).join(' | ')}`);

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
