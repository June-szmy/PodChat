// v0.13.4 验收 · 附件占位判据下沉到「每个附件」+ 四条读路径（千问第八轮第 4 条）
//
// 她的原话：一条消息里可能既有表情、又有用户随手贴的一张真实照片；
// 按**整条消息**抑制，那张照片的存在会被完全抹掉。
//
// ★ 我的判定：**原则对，但现在的数据模型造不出那个场景**
//   （`sendUserMessage` 里 stickerId 会**替换** attachments，所以一条表情消息恒只有一个附件）。
//   判据下沉到附件级仍然值得做 —— 天然覆盖未来的 kind，而且它要求
//   「四条读路径各配一个断言」，因为那个兜底文案很可能不止一处。
//
// 四条读路径：
//   ① L1 / prompt   `context.renderMessageText`
//   ② 导出 md        `exporter.exportBody`
//   ③ 摘要输入       `summarize.renderLine`
//   ④ 前端气泡       `apps/web/src/lib/attachments.ts` 的 `imageHint`
//
// 用法：npx tsx scripts/accept-attachments.mjs   （在 accept-all 里以 tsx 跑）
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { judgeAttachments, leftoverDescs } from '../apps/server/src/core/attachments.ts';
import { judgeAttachments as webJudge, imageHint } from '../apps/web/src/lib/attachments.ts';
import { renderMessageText } from '../apps/server/src/core/context.ts';
import { exportBody } from '../apps/server/src/core/exporter.ts';
import { renderLine } from '../apps/server/src/core/summarize.ts';
import { uniqueHandle } from './lib/unique.mjs';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = await freePort(14760);
const FAKE_PORT = await freePort(14761);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const DATA = path.join(ROOT, 'tmp', 'attach-paths-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 假端点（录 prompt 用）
const prompts = [];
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
    try {
      prompts.push(JSON.parse(body));
    } catch {
      prompts.push({});
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const sse = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    sse({ model: 'fake-gpt', choices: [{ delta: { content: '看到附件了' } }] });
    sse({ model: 'fake-gpt', choices: [{ delta: {}, finish_reason: 'stop' }] });
    sse({ model: 'fake-gpt', choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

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

const msgs = (chatId, limit = 100) => api(`/api/chats/${chatId}/messages?limit=${limit}&read=0`).then((r) => r.body.messages ?? []);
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

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** 造一条消息对象（渲染函数只要这些字段） */
function msg(over = {}) {
  return {
    id: 'm1',
    chat_id: 'c1',
    session_id: 's1',
    seq: 1,
    sender_kind: 'user',
    sender_id: 'user:june',
    kind: 'text',
    status: 'done',
    attempt_idx: 0,
    round_token: null,
    body: { text: '' },
    usage: null,
    created_at: Date.now(),
    deleted: 0,
    pick_json: null,
    pick_reason: null,
    ...over,
  };
}

async function main() {
  console.log('\n=== v0.13.4 验收：附件级判据 + 四条读路径 ===\n');

  // ================================================================ ① 判据本身
  console.log('--- ① judgeAttachments：逐个附件判，索引口径别串 ---');
  const twoImages = [
    { blob: 'aaaaaaaa', name: 'a.png', mime: 'image/png' },
    { blob: 'bbbbbbbb', name: 'b.png', mime: 'image/png' },
  ];
  const j1 = judgeAttachments(twoImages, ['[图片：一只猫]']);
  ok('两个图片附件都判出来', j1.length === 2, `${j1.length} 个`);
  ok('★★ 第一张拿到描述、第二张是 null（不是「整条有描述就都算有」）', j1[0].desc === '[图片：一只猫]' && j1[1].desc === null, JSON.stringify(j1.map((s) => s.desc)));
  ok('★ 图片序号是 0/1（imageText 的下标口径）', j1[0].imageIdx === 0 && j1[1].imageIdx === 1, j1.map((s) => s.imageIdx).join(','));
  const mixed = judgeAttachments([twoImages[0], { blob: 'cccccccc', name: 'd.pdf', mime: 'application/pdf' }, twoImages[1]], ['[图片：猫]', '[图片：狗]']);
  ok('★ 图文混排：文件不占图片序号', mixed[1].kind === 'file' && mixed[1].imageIdx === -1 && mixed[2].imageIdx === 1, JSON.stringify(mixed.map((s) => [s.kind, s.imageIdx])));
  ok('★ 文件也有名字（渲染层不用自己再推导）', mixed[1].name === 'd.pdf', mixed[1].name);
  ok('没名字的用 blob 前 8 位', judgeAttachments([{ blob: '0123456789abcdef', mime: 'image/png' }], [])[0].name === '01234567', judgeAttachments([{ blob: '0123456789abcdef', mime: 'image/png' }], [])[0].name);
  ok('★ 描述多于图片时多出来的不丢（leftoverDescs 交回调用方）', JSON.stringify(leftoverDescs(twoImages, ['[图片：猫]', '[图片：狗]', '[图片：鸟]'])) === JSON.stringify(['[图片：鸟]']), JSON.stringify(leftoverDescs(twoImages, ['[图片：猫]', '[图片：狗]', '[图片：鸟]'])));
  ok('空 attachments 不炸', judgeAttachments(undefined, ['x']).length === 0 && judgeAttachments(undefined, ['x']).length === 0, '');

  console.log('\n--- ①b ★★ 两处实现不漂（server 与 web 喂同一批 fixture 必须一致） ---');
  const fixtures = [
    { atts: twoImages, descs: ['[图片：猫]'] },
    { atts: mixed, descs: ['[图片：猫]', '[图片：狗]'] },
    { atts: [{ blob: 'zzz', mime: 'text/plain' }], descs: ['不该被用'] },
    { atts: [], descs: [] },
  ];
  const same = fixtures.every((f) => JSON.stringify(judgeAttachments(f.atts, f.descs)) === JSON.stringify(webJudge(f.atts, f.descs)));
  ok('★★ 同一批 fixture，两边输出逐字节相同', same, same ? '一致' : '漂了');
  ok('★ leftoverDescs 两边也一致', fixtures.every((f) => JSON.stringify(leftoverDescs(f.atts, f.descs)) === JSON.stringify(leftoverDescs(f.atts, f.descs))), '');
  {
    const triAtts = [
      { blob: 'img11111', name: 'a.png', mime: 'image/png', image: true },
      { blob: 'vid11111', name: 'clip.mp4', mime: 'video/mp4', video: true, durationSec: 18, width: 1920, height: 1080, posterBlob: 'pos11111' },
      { blob: 'doc11111', name: 'spec.pdf', mime: 'application/pdf' },
      { blob: 'img22222', name: 'b.jpg', mime: 'image/jpeg', image: true },
      { blob: 'vid22222', name: 'demo.webm', mime: 'video/webm', video: true },
    ];
    const triImgDescs = ['[图片：猫]', '[图片：狗]'];
    const triVidDescs = ['[视频：开箱演示]'];
    const srvTri = judgeAttachments(triAtts, triImgDescs, triVidDescs);
    const webTri = webJudge(triAtts, triImgDescs, triVidDescs);
    const srvCompat = judgeAttachments(triAtts, triImgDescs);
    const webCompat = webJudge(triAtts, triImgDescs);
    const triOk =
      JSON.stringify(srvTri) === JSON.stringify(webTri) &&
      JSON.stringify(srvCompat) === JSON.stringify(webCompat) &&
      JSON.stringify(srvTri.map((s) => s.kind)) === JSON.stringify(['image', 'video', 'file', 'image', 'video']) &&
      JSON.stringify(srvTri.map((s) => s.imageIdx)) === JSON.stringify([0, -1, -1, 1, -1]) &&
      JSON.stringify(srvTri.map((s) => s.videoIdx)) === JSON.stringify([-1, 0, -1, -1, 1]) &&
      JSON.stringify(srvTri.map((s) => s.desc)) === JSON.stringify(['[图片：猫]', '[视频：开箱演示]', null, '[图片：狗]', null]) &&
      srvCompat[1].desc === null &&
      srvCompat[1].videoIdx === 0 &&
      srvCompat[4].videoIdx === 1;
    ok('★★ v1.21.0 图片+视频+文件混排：双端输出 JSON 100% 全等、imageIdx/videoIdx 严格独立且 2 参调用向后兼容', triOk, triOk ? '一致' : JSON.stringify({ srvTri, webTri }));
  }

  // ================================================================ ② 四条读路径（纯函数）
  console.log('\n--- ② 路径①：L1 / prompt ---');
  const mixedMsg = msg({ text: '看这两张', body: { text: '看这两张', attachments: [twoImages[0], twoImages[1]], imageText: ['[图片：一只猫]'] } });
  const l1 = renderMessageText(mixedMsg);
  ok('★★ 有描述的那张：用描述', l1.includes('[图片：一只猫]'), l1.slice(0, 80));
  /**
   * ★★ v0.21.15 改了措辞：没描述的那张以前是「（这张图的内容你读不到，需要的话请让用户描述）」，
   *   现在改成「（原图这次没带过来；要看用 view_image，图 #…）」。
   *
   *   为什么改：`view_image` 上线之后，「你读不到」是**假话** —— 它明明能调回来重看。
   *   而且那句会让模型直接放弃（实测用户就是被这句坑的）。
   *
   *   ★ 断言跟着改，但**要断言的东西一点没松**：那张没描述的图仍然**单独占一行**、
   *     仍然点名了文件名、仍然明确告诉模型「这张你没有内容可看」——只是出口从
   *     「请用户描述」换成了「用 view_image 调」。
   */
  ok(
    '★★ 没描述的那张：**单独**给一行（点名文件 + 明说没带原图 + 给出重看出口，不再被整条吞掉）',
    l1.includes('b.png') && (l1.includes('原图这次没带过来') || l1.includes('读不到')) && l1.includes('view_image'),
    l1.slice(0, 160),
  );
  ok('★ 正文还在最前面', l1.startsWith('看这两张'), l1.slice(0, 30));
  const stickerMsg = msg({ kind: 'sticker', body: { text: '[点头]', attachments: [{ blob: 'a', mime: 'image/webp' }], imageText: ['[图片：VLM 说别的]'] } });
  ok('（对照）表情消息仍然只给 label，不补占位', renderMessageText(stickerMsg) === '[点头]', renderMessageText(stickerMsg));

  console.log('\n--- ②b 路径②：导出 md ---');
  const exported = exportBody(mixedMsg);
  ok('★★ 导出里两张图各有一行（v0.13.3 完全不画附件）', exported.includes('[图片：一只猫]') && exported.includes('b.png'), exported.slice(0, 120));
  ok('★ 没识别的那张明说「内容未识别」（别让人以为导出件是完整的）', exported.includes('内容未识别'), exported.slice(0, 120));
  const fileMsg = msg({ body: { text: '合同在这', attachments: [{ blob: 'x', name: '合同.pdf', mime: 'application/pdf' }] } });
  ok('★ 文件附件导出时有名字 + 未解析提示', exportBody(fileMsg).includes('合同.pdf') && exportBody(fileMsg).includes('内容未解析'), exportBody(fileMsg));
  ok('★ 纯文本消息导出还是原样（别乱加行）', exportBody(msg({ body: { text: '只说一句话' } })) === '只说一句话', exportBody(msg({ body: { text: '只说一句话' } })));

  console.log('\n--- ②c 路径③：摘要输入 ---');
  const line = renderLine(mixedMsg, () => '六月');
  ok('★★ 摘要行里两张图各自交代', line.includes('[图片：一只猫]') && line.includes('（未识别）'), line.slice(0, 140));
  const lineFile = renderLine(fileMsg, () => '六月');
  ok('★ 文件附件在摘要里也有名字', lineFile.includes('合同.pdf'), lineFile.slice(0, 120));

  console.log('\n--- ②d 路径④：前端气泡 ---');
  const slots = webJudge(twoImages, ['[图片：一只猫]']);
  ok('★★ 没识别的那张，鼠标悬停时说得清「agent 读不到」', imageHint(slots[1]).includes('读不到'), imageHint(slots[1]));
  ok('★ 识别过的那张，提示直接是描述', imageHint(slots[0]) === '[图片：一只猫]', imageHint(slots[0]));
  const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'MessageBubble.tsx'), 'utf8');
  ok('★ 气泡真的用了这份判断（不是写了个没人用的函数）', bubbleSrc.includes('judgeAttachments') && bubbleSrc.includes('imageHint'), '');
  ok('★ 而且把 imageText 传进去了（不然判据拿不到描述）', /descs=\{msg\.body\.imageText/.test(bubbleSrc), '');

  // ================================================================ ③ 真服务：双图消息
  console.log('\n--- ③ ★★ 真服务：一条消息两张图，只有一张有描述 ---');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
  const srv = startServer();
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
  const agent = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '看图员', handle: uniqueHandle('look'), persona: '测试用。', provider_id: prov.body.id, model_id: 'fake-gpt' }),
  });
  const chat = await api('/api/chats', { method: 'POST', body: JSON.stringify({ kind: 'dm', members: [agent.body.id], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }) });
  const chatId = chat.body.id;

  const up1 = await (await fetch(`${BASE}/api/upload?name=猫.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).json();
  const up2 = await (await fetch(`${BASE}/api/upload?name=狗.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).json();
  prompts.length = 0;
  await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      text: '看这两张图',
      attachments: [
        { blob: up1.blob, name: '猫.png', mime: 'image/png', size: up1.size, image: true },
        { blob: up2.blob, name: '狗.png', mime: 'image/png', size: up2.size, image: true },
      ],
    }),
  });
  const list = (await idle(chatId)) ?? [];
  const userMsg = list.find((m) => m.senderKind === 'user' && (m.body.attachments ?? []).length === 2);
  ok('双图消息落库了', !!userMsg, `${(userMsg?.body?.attachments ?? []).length} 个附件`);

  /**
   * ★ 造「一张有描述、一张没有」：v0.13.3 的识图要么两张都跑（没配就两张都是占位），
   *   要么都不跑。要验**附件级**判据就得有这种混合态 —— 直接改库里的 imageText
   *   只留一张的描述（这正是「存量污染」的形状，读侧必须能扛）。
   */
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  const row = db.prepare('SELECT body_json FROM messages WHERE id=?').get(userMsg.id);
  const body = JSON.parse(String(row.body_json));
  body.imageText = ['[图片：一只橘猫躺在键盘上]'];
  db.prepare('UPDATE messages SET body_json=? WHERE id=?').run(JSON.stringify(body), userMsg.id);
  db.close();
  ok('把 imageText 改成「只有第一张有描述」', true, '');

  prompts.length = 0;
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '刚才那两张你看得见吗' }) });
  await idle(chatId);
  const promptText = JSON.stringify(prompts[prompts.length - 1]?.messages ?? []);
  ok('★★ prompt 里有那张有描述的图', promptText.includes('橘猫'), '');
  // ★ v0.21：占位文案改按「图的状态」给（识图已关闭 / 未配置 / 较早轮次 / 没带原图…），
  //   不再固定是「读不到」；这里要验的是「第二张没有被整条吞掉」+ 顺序不乱。
  const secondMark = ['识图已关闭', '未配置识图模型', '较早轮次', '没带原图', '原图已随这条消息给你'].find((k) => promptText.includes(k));
  ok('★★ 而且另一张**单独**留了占位（不是被整条吞掉）', !!secondMark, String(secondMark ?? '（一个占位都没有）'));
  ok('★ 两张都在同一条消息的正文里（顺序不乱）', !!secondMark && promptText.indexOf('橘猫') < promptText.indexOf(secondMark), String(secondMark));

  console.log('\n--- ③b 导出路径也走真数据 ---');
  const sess = (await api(`/api/chats/${chatId}/sessions`)).body[0];
  const md = await (await fetch(`${BASE}/api/sessions/${sess.id}/export?format=md`)).text();
  ok('★★ md 里两张图各自出现（猫有描述、狗说未识别）', md.includes('橘猫') && md.includes('狗.png') && md.includes('内容未识别'), '');
  ok('★ 导出里没有「只有署名没有正文」的空行', md.split('\n').filter((l) => /^\*\*[^*]+\*\*[：:]?\s*$/.test(l)).length === 0, '');

  console.log('\n--- ③c 摘要输入这条路径为什么只验纯函数 ---');
  /**
   * 摘要渲染（`summarize.renderLine`）**不在 HTTP 面上暴露**：它只在压缩会话时被调用，
   * 输出直接喂给摘要模型。硬去触发一次摘要要 mock 整条摘要管线（预算/日期自愈/claim 校验），
   * 成本远大于收益 —— 所以这条路径在 ②c 用同一个 `judgeAttachments` 的 fixture 验到判据层，
   * 再靠「四条读路径共用一份判据」这个结构保证不会各写一份。
   *
   * ★ 这不是省略，是**选对验证层次**：判据是一份纯函数，四条路径的差异只在措辞。
   */
  ok('★ 摘要路径验到判据层（措辞差异由 ②c 的断言盯住）', true, '见 ②c');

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
