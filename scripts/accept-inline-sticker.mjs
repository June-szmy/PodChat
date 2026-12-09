// 内联表情验收（v0.22）
//
// 这一套盯的是「正文里的 `[标签]` 什么时候该变成图、什么时候绝对不能变」。
//
//   ① 纯函数：`normalizeKey` 前端/后端**逐样本一致**（两份实现，一条防漂移断言）
//   ② 变换：命中 → markdown 图片；围栏代码块 / 行内代码 / 真链接 / 未注册 / 撞车 / 坏标签 → 一律不动
//   ③ 两层映射：A、B 各有一张同名私有表情时**各渲各的**，不连坐（群评审第二轮）
//   ④ 真渲染（react-dom/server + 产品那份 MarkdownCore 映射）：
//      · alt 里带方括号也能被正确解析成 `<img>`（不用转义）
//      · 非法 `sticker:` 被清洗后**退成文字**，不消失（猫猫/小克第二轮）
//      · 空 src 的图片 → alt 文字
//   ⑤ 服务端：工具表里没有 send_sticker（文件已删）、内联记账、链接不算、用户手打不算
//   ⑥ WS：表情增删改广播 `stickers_changed`（跨标签页同步）
//
// 用法：node scripts/accept-inline-sticker.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { MarkdownCore } from '../apps/web/src/components/MarkdownCore.tsx';
import { buildStickerIndex, normalizeKey, stickerOnlyRefs, wrapStickerTokensForMarkdown } from '../apps/web/src/lib/stickermd.ts';
import { normalizeKey as serverNormalizeKey, normalizeAliases, validateLabel } from '../apps/server/src/core/stickers.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'inline-sticker-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14712);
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

// ---------------------------------------------------------------- 造索引
const ID_A = 'stk_01JAAAAAAAAAAAAAAAAAAAAAAA';
const ID_B = 'stk_01JBBBBBBBBBBBBBBBBBBBBBBBB';
const ID_PRIV_A = 'stk_01JPPPPPPPPPPPPPPPPPPPPPPPP';
const ID_PRIV_A2 = 'stk_01JRRRRRRRRRRRRRRRRRRRRRRRR';
const ID_PRIV_B = 'stk_01JQQQQQQQQQQQQQQQQQQQQQQQQ';
const ID_CONFLICT = 'stk_01JCCCCCCCCCCCCCCCCCCCCCCCC';
const ID_BAD = 'stk_01JDDDDDDDDDDDDDDDDDDDDDDDD';

const mk = (over = {}) => ({
  id: ID_A,
  label: '[鲸鱼点头]',
  aliases: ['点头'],
  blob: 'blobA',
  thumb: 'thumbA',
  scope: 'global',
  ownerId: null,
  uses: 0,
  ...over,
});

const INDEX = buildStickerIndex([
  mk(),
  mk({ id: ID_B, label: '[猫猫哈]', aliases: [], blob: 'blobB', thumb: null }),
  mk({ id: ID_PRIV_A, label: '[私有]', aliases: [], blob: 'blobPA', scope: 'agent', ownerId: 'agentA' }),
  mk({ id: ID_PRIV_B, label: '[私有]', aliases: [], blob: 'blobPB', scope: 'agent', ownerId: 'agentB' }),
  mk({ id: ID_CONFLICT, label: '[撞车]', aliases: [], blob: 'blobC', conflict: true }),
  mk({ id: ID_BAD, label: '[a]b]', aliases: [], blob: 'blobD' }),
]);

const Stub = ({ sticker }) => createElement('img', { className: 'stk', src: `/api/blobs/${sticker.blob}`, alt: sticker.label });
const render = (text, senderId = null) =>
  renderToStaticMarkup(createElement(MarkdownCore, { text, stickers: INDEX, senderId, styles: {}, StickerImg: Stub }));

async function main() {
  console.log('\n=== 内联表情（v0.22）===\n');

  // ================================================================ ① 归一化口径
  console.log('--- ① 前端 / 后端 normalizeKey 必须逐样本一致 ---');
  const samples = ['[鲸鱼点头]', ' ［鲸鱼点头］ ', '鲸鱼  点头', 'DeepSeek肯定', 'deepseek 肯定', '[鲜 花]', '［鲜 花］', '表情'];
  const drift = samples.filter((s) => normalizeKey(s) !== serverNormalizeKey(s));
  ok('★★ 两份实现没有漂（漂了就是「界面上不渲、后端却算命中」）', drift.length === 0, drift.length ? `不一致：${drift.join(' / ')}` : `${samples.length} 个样本`);
  ok('全角括号 / 大小写 / 空格都归一到同一个键', normalizeKey('［DeepSeek 肯定］') === 'deepseek肯定', normalizeKey('［DeepSeek 肯定］'));

  // ================================================================ ② 变换
  console.log('\n--- ② 该变的变、不该变的绝不能动 ---');
  const t1 = wrapStickerTokensForMarkdown('哈哈[鲸鱼点头]真的好用', INDEX, null);
  ok('★ 夹在字中间的标签 → 图片语法', t1 === `哈哈![${'[鲸鱼点头]'}](${`sticker:${ID_A}`})真的好用`, t1);
  ok('★ 别名（[点头]）也能命中', wrapStickerTokensForMarkdown('[点头] ', INDEX, null).includes(`sticker:${ID_A}`), '');
  ok('围栏代码块里不动', wrapStickerTokensForMarkdown('```\n[鲸鱼点头]\n```', INDEX, null) === '```\n[鲸鱼点头]\n```', '');
  ok('行内代码里不动', wrapStickerTokensForMarkdown('用 `[鲸鱼点头]` 表示', INDEX, null) === '用 `[鲸鱼点头]` 表示', '');
  ok('★★ 真链接的 label 不动（`[标签](url)` 一个字符都不改）', wrapStickerTokensForMarkdown('[鲸鱼点头](https://x.com)', INDEX, null) === '[鲸鱼点头](https://x.com)', '');
  ok('引用式链接不动', wrapStickerTokensForMarkdown('[鲸鱼点头][ref]', INDEX, null) === '[鲸鱼点头][ref]', '');
  ok('未注册的方括号原样是文字', wrapStickerTokensForMarkdown('[随便说说] 这句', INDEX, null) === '[随便说说] 这句', '');
  ok('`conflict=1` 的不渲（宁可不渲，不渲错）', wrapStickerTokensForMarkdown('[撞车]', INDEX, null) === '[撞车]', '');
  ok('存量坏标签（内部夹方括号）不渲', wrapStickerTokensForMarkdown('[a]b]', INDEX, null) === '[a]b]', '');
  ok('一条消息里两张表情都变', (() => {
    const t = wrapStickerTokensForMarkdown('[鲸鱼点头] 和 [猫猫哈]', INDEX, null);
    return t.includes(`sticker:${ID_A}`) && t.includes(`sticker:${ID_B}`);
  })(), '');

  // ================================================================ ③ 两层映射
  console.log('\n--- ③ 两层映射：同名的私有表情各渲各的，不连坐 ---');
  ok('★★ A 的消息里 [私有] 渲成 A 那张', wrapStickerTokensForMarkdown('[私有]', INDEX, 'agentA').includes(`sticker:${ID_PRIV_A}`), wrapStickerTokensForMarkdown('[私有]', INDEX, 'agentA'));
  ok('★★ B 的消息里 [私有] 渲成 B 那张（不同 id，不是同一张）', wrapStickerTokensForMarkdown('[私有]', INDEX, 'agentB').includes(`sticker:${ID_PRIV_B}`), wrapStickerTokensForMarkdown('[私有]', INDEX, 'agentB'));
  ok('别的 agent 的消息里别人的私有表情不渲', wrapStickerTokensForMarkdown('[私有]', INDEX, 'agentC') === '[私有]', '');
  ok('用户消息（无 senderId）只认全局', wrapStickerTokensForMarkdown('[私有]', INDEX, null) === '[私有]', '');
  ok('私有和全局同名时，自己的那张赢', (() => {
    const idx = buildStickerIndex([mk({ id: ID_PRIV_A2, label: '[鲸鱼点头]', aliases: [], scope: 'agent', ownerId: 'agentA' }), mk()]);
    return wrapStickerTokensForMarkdown('[鲸鱼点头]', idx, 'agentA').includes(`sticker:${ID_PRIV_A2}`);
  })(), '');
  ok('同一层里真撞车 → 该键作废（都不渲）', (() => {
    const idx = buildStickerIndex([mk(), mk({ id: ID_B, label: '[鲸鱼点头]', aliases: [] })]);
    return wrapStickerTokensForMarkdown('[鲸鱼点头]', idx, null) === '[鲸鱼点头]';
  })(), '');

  // ================================================================ ④ 真渲染
  console.log('\n--- ④ 真的用产品那份 MarkdownCore 渲染 ---');
  const html1 = render('哈哈[鲸鱼点头]真的好用');
  ok('★ 渲染出真 <img>（alt 带方括号也能解析成图片，不用转义）', html1.includes('<img class="stk"') && html1.includes('alt="[鲸鱼点头]"'), html1.slice(0, 160));
  const html2 = render('![坏](sticker:../../evil) 尾巴');
  ok('★★ 非法 sticker: 被清洗后退成文字，不消失（猫猫/小克第二轮）', html2.includes('<span>坏</span>') && !html2.includes('<img'), html2);
  const html3 = render('![文字](javascript:alert(1)) 后');
  ok('空 src（被清洗的）→ alt 文字', html3.includes('<span>文字</span>'), html3);
  const html4 = render('```\n[鲸鱼点头]\n``` 和 `[鲸鱼点头]`');
  ok('代码块 / 行内代码里仍是文字', !html4.includes('<img'), html4.slice(0, 120));
  const html5 = render('看 shared/notes.md 和 [鲸鱼点头]');
  ok('★ 路径包装不会把表情图片再包一层（顺序：先表情后路径）', html5.includes('<img class="stk"') && html5.includes('podchat-file:'), html5.slice(0, 200));

  // ================================================================ ⑤ 无气泡大图判定
  console.log('\n--- ⑤ 「正文只有表情」的判定 ---');
  ok('单个命中 → 走无气泡大图', JSON.stringify((stickerOnlyRefs(' [鲸鱼点头] ', INDEX, null) ?? []).map((s) => s.id)) === JSON.stringify([ID_A]), '');
  ok('两个（中间空白）→ 也走', (stickerOnlyRefs('[鲸鱼点头]\n[猫猫哈]', INDEX, null) ?? []).length === 2, '');
  ok('三个 → 不走（太多，排成一行会很怪）', stickerOnlyRefs('[鲸鱼点头] [猫猫哈] [鲸鱼点头]', INDEX, null) === null, '');
  ok('★ 带附件 → 不走（否则附件那张会被排坏）', stickerOnlyRefs('[鲸鱼点头]', INDEX, null, { hasAttachments: true }) === null, '');
  ok('★ 未命中的方括号 → 不走（不能被当成表情）', stickerOnlyRefs('[随便]', INDEX, null) === null, '');
  ok('空正文 → 不走', stickerOnlyRefs('   ', INDEX, null) === null, '');

  // ================================================================ ⑥ 校验
  console.log('\n--- ⑥ 标签 / 别名禁内部方括号 ---');
  ok('`[a]b]` 构造的标签被拒', validateLabel('[a]b]').ok === false, '');
  ok('正常标签不受影响', validateLabel('[鲸鱼点头]').ok === true, '');
  ok('别名去掉首尾方括号（[肯定] 和 肯定 是同一个）', JSON.stringify(normalizeAliases('[肯定], 肯定')) === '["肯定"]', JSON.stringify(normalizeAliases('[肯定], 肯定')));
  ok('别名中间夹方括号 → 丢掉', normalizeAliases('a[b').length === 0, JSON.stringify(normalizeAliases('a[b')));

  // ================================================================ ⑥b CSS：不许用负 margin
  console.log('\n--- ⑥b 内联图不许用负 margin（v0.22.2：单独一行会压住上面的字）---');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Markdown.module.css'), 'utf8');
  const inlineRuleStart = cssSrc.indexOf('.inlineSticker {');
  const inlineRule = cssSrc.slice(inlineRuleStart, cssSrc.indexOf('}', inlineRuleStart)).replace(/\/\*[\s\S]*?\*\//g, '');
  ok('★★ `.inlineSticker` 的 margin 没有负值', inlineRuleStart > 0 && !/margin:\s*-/.test(inlineRule), (inlineRule.match(/margin:[^;]+/) ?? ['（没写 margin）'])[0]);
  ok('而且它是 `vertical-align: middle`（不靠负边距对齐）', /vertical-align:\s*middle/.test(inlineRule), '');
  const htmlSoft = render('正文一句\n[鲸鱼点头]');
  ok('★ 「正文 + 软换行 + 表情」仍渲染成图（结构上是一个 <p> 里的行内图）', htmlSoft.includes('<img class="stk"'), htmlSoft.slice(0, 120));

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

  console.log('\n--- ⑦ 工具表里没有 send_sticker ---');
  ok('★ 源码文件已删（结构断言：不是「还留着但没注册」）', !fs.existsSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'stickertools.ts')), '');

  const up = await fetch(`${BASE}/api/upload?name=st.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const upJson = await up.json();
  const created = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '鲸鱼娘点头', aliases: ['肯定', '点头'] }) });
  ok('建一张表情', created.status === 200 && !!created.body?.sticker?.id, String(created.body?.sticker?.label));
  const sid = created.body?.sticker?.id;

  const agent = (await api('/api/agents')).body[0];
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '内联表情测试群', members: [agent.id], rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  const chatId = chat.body?.id;
  ok('建群', !!chatId, String(chatId));

  const usesOf = async () => Number((await api('/api/stickers')).body.stickers.find((s) => s.id === sid)?.uses ?? 0);

  console.log('\n--- ⑧ 内联记账 ---');
  const u0 = await usesOf();
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '好呀，我同意[肯定]。' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 你同意吗` }) });
  await idle(chatId);
  const u1 = await usesOf();
  ok('★★ agent 正文里写了一次 → uses +1（别名也算）', u1 === u0 + 1, `${u0} → ${u1}`);

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '看 [鲸鱼娘点头](https://example.com) 这个' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 给个链接` }) });
  await idle(chatId);
  const u2 = await usesOf();
  ok('★ `[标签](url)` 是链接，不记 use', u2 === u1, `${u1} → ${u2}`);

  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '[根本没有这张] 乱写的' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 乱写一个` }) });
  await idle(chatId);
  ok('★ 没命中的方括号不记 use', (await usesOf()) === u2, '');

  const uBeforeUser = await usesOf();
  // ★ 先把 mock 的下一条剧本设成「没有标签的回复」，否则它会回声用户那句、把 use 记到 agent 头上
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '收到' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '[鲸鱼娘点头] 这是用户手打的' }) });
  await idle(chatId);
  const uAfterUser = await usesOf();
  ok('★★ v0.22.2：用户正文里的 `[标签]` 也记一次（面板不再调 /use，只能从正文记）', uAfterUser === uBeforeUser + 1, `${uBeforeUser} → ${uAfterUser}`);

  // ★★ v0.22.2（评审小克/猫猫）：同一条消息里同一个标签出现多次只记 1 次 ——
  //    否则刷 `[x][x][x]` 就能把常驻位刷走（常驻是按 uses 排的）。
  const uBeforeDup = await usesOf();
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '[鲸鱼娘点头][鲸鱼娘点头][鲸鱼娘点头]' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 连发三个` }) });
  await idle(chatId);
  ok('★ 同一条消息里同一张只记 1 次（不能被刷）', (await usesOf()) === uBeforeDup + 1, `${uBeforeDup} → ${await usesOf()}`);

  // ★★ v0.22.2（评审猫猫）：围栏代码块里的 `[标签]` 不记 —— 贴代码不该把表情顶进常驻。
  const uBeforeFence = await usesOf();
  await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '看这段：\n```\n[鲸鱼娘点头]\n```' }) });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${agent.handle} 给段代码` }) });
  await idle(chatId);
  ok('★ 围栏代码块里的 `[标签]` 不记账', (await usesOf()) === uBeforeFence, `${uBeforeFence} → ${await usesOf()}`);

  console.log('\n--- ⑨ WS：表情库变了要广播 ---');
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
  const created2 = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[广播用]' }) });
  const sid2 = created2.body?.sticker?.id;
  await sleep(600);
  ok('★ 新建表情 → 广播了 stickers_changed（跨标签页才会刷新）', events.some((e) => e?.t === 'stickers_changed'), `收到 ${events.length} 个事件`);
  await api(`/api/stickers/${sid2}`, { method: 'PUT', body: JSON.stringify({ label: '[广播用2]' }) });
  await sleep(500);
  ok('★ 改表情也会广播', events.filter((e) => e?.t === 'stickers_changed').length >= 2, `共 ${events.filter((e) => e?.t === 'stickers_changed').length} 次`);
  try {
    ws.close();
  } catch {
    /* ignore */
  }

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
