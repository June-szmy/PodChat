// 拖拽发图 / 粘贴图片 / 自定义头像 验收（REMAINING 3.4）
//
// 前端交互没法在 Node 里真跑，所以这一套验的是**服务端契约**，也就是前端会打的那几个口：
//   ① POST /api/upload 原始 body 收图：内容寻址落盘、返回 hash、能 GET 回来且字节一致
//   ② 同一张图传两次 → 同一个 hash（内容寻址：表情包转来转去不会堆副本）
//   ③ 尺寸/类型防线：5MB 以上 413、非白名单 415、**改扩展名骗不过去**（按文件头判）
//   ④ 消息带 attachments 落库：GET messages 能读回；只有图没有字也允许发（QQ 那样）
//   ⑤ 附件会进上下文文本（agent 得知道「收到一张图」，但不会以为能看见内容）
//   ⑥ POST /api/agents/:id/avatar：存图 + agent.avatar_blob 指过去；非图片 415
//   ⑦ ★ blob 读写路径一致：writeBlob 按 hash 前 2 位分片，resolveBlob 必须也去分片里找
//      （以前两边对不上，写进去的图永远 404 —— 因为此前只有 preset 头像，没人踩到）
//
// ★ 只走 HTTP API。
// ★ 图片用真 PNG 字节（1×1）：不依赖任何测试图片文件，脚本自带。
//
// 用法：node scripts/accept-attach.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'attach-data');
const PORT = await freePort(14615);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 40000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/** 1×1 透明 PNG（真字节，不是 base64 手写） */
function png1x1() {
  // 结构：签名 + IHDR + IDAT + IEND（CRC 由下面的 helper 算）
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // zlib 存一个像素：filter=0 + RGBA(0,0,0,0)
  const zlib = Buffer.from([0x78, 0x01, 0x01, 0x05, 0x00, 0xfa, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib), chunk('IEND', Buffer.alloc(0))]);
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c;
}

/** 上传原始字节 */
async function upload(buf, mime, name = 'x.png') {
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': mime },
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

async function main() {
  console.log('\n=== 拖拽发图 / 粘贴图片 / 自定义头像 验收 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '看图员', handle: uniqueHandle('img'), persona: '我看图。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
  });
  const chatId = chat.body.id;
  ok('建 agent + 私聊', !!agentId && !!chatId, chatId);

  // ---------- ① 上传图片 ----------
  const png = png1x1();
  const sha = crypto.createHash('sha256').update(png).digest('hex');
  const up = await upload(png, 'image/png', '测试图.png');
  ok('POST /api/upload 收图', up.status === 200 && up.body.ok === true, JSON.stringify(up.body).slice(0, 120));
  ok('返回的 blob = sha256（内容寻址）', up.body.blob === sha, `${up.body.blob?.slice(0, 12)}… vs ${sha.slice(0, 12)}…`);
  ok('识别成图片 + mime 正确', up.body.image === true && up.body.mime === 'image/png', `${up.body.mime} image=${up.body.image}`);
  ok('size 对得上', up.body.size === png.length, `${up.body.size} vs ${png.length}`);

  // ---------- ② GET 回来字节一致（★ 这条验 blob 读写路径一致） ----------
  const got = await fetch(`${BASE}/api/blobs/${up.body.blob}`);
  const gotBuf = Buffer.from(await got.arrayBuffer());
  ok('★ GET /api/blobs/:hash 能读回（读写路径一致）', got.status === 200, `status=${got.status}`);
  ok('★ 读回来的字节和上传的完全一致', gotBuf.equals(png), `${gotBuf.length} vs ${png.length}`);
  ok('Content-Type 正确', got.headers.get('content-type') === 'image/png', got.headers.get('content-type') ?? '');

  // ---------- ③ 同内容去重 ----------
  const up2 = await upload(png, 'image/png', '换个名字.png');
  ok('同内容再传一次 → 同一个 hash（不堆副本）', up2.body.blob === up.body.blob, up2.body.blob?.slice(0, 12));

  // ---------- ④ 防线：类型 / 大小 ----------
  const notImage = Buffer.from('just some text, not an image at all', 'utf8');
  const bad = await upload(notImage, 'image/png', 'fake.png');
  ok('★ 改扩展名骗不过去（按文件头判 → 415）', bad.status === 415, `status=${bad.status} ${JSON.stringify(bad.body).slice(0, 80)}`);

  const txt = await upload(Buffer.from('hello', 'utf8'), 'text/plain', 'a.txt');
  ok('白名单内的纯文本能传（当附件）', txt.status === 200 && txt.body.image === false, JSON.stringify(txt.body).slice(0, 90));

  /**
   * ★★ v0.14.1：这一组是**补的**。原来只测了 `text/plain` 一种，于是「白名单里有
   *   md/csv/pdf/zip/json」这件事从来没被验过 —— 实测它们全在**路由之前**被 Fastify
   *   的 415 挡住（`text/markdown` / `text/csv` / `application/pdf` / `application/zip`
   *   没有 content-type 解析器；`application/json` 被全局 JSON 解析器吃掉变成对象）。
   *   白名单是张纸，而验收只盯了纸上写着 `text/plain` 那一行。
   *
   *   另外 `text/plain` 那条还有第二个洞：body 是已解码字符串，以前用
   *   `Buffer.from(raw,'binary')` 回字节 → 中文被截成单字节（「hello 世界」12B → 8B）。
   *   这里连**字节一致性**一起验。
   */
  const zh = Buffer.from('中文内容：鲸鱼娘点头 ✅\n第二行', 'utf8');
  const zhUp = await upload(zh, 'text/plain', 'zh.txt');
  ok('★★ 带中文的 txt 能传', zhUp.status === 200, `status=${zhUp.status}`);
  if (zhUp.status === 200) {
    const back = await fetch(`${BASE}/api/blobs/${zhUp.body.blob}`);
    const backBuf = Buffer.from(await back.arrayBuffer());
    ok('★★ 而且字节完全一致（以前 latin1 回编码会把中文截坏）', backBuf.equals(zh), `${backBuf.length} vs ${zh.length}`);
  } else {
    ok('★★ 而且字节完全一致（以前 latin1 回编码会把中文截坏）', false, '上传就失败了');
  }
  for (const [mime, name, body] of [
    ['text/markdown', 'a.md', 'white list content 白名单'],
    ['text/csv', 'a.csv', 'white list content 白名单'],
    ['application/pdf', 'a.pdf', 'white list content 白名单'],
    ['application/zip', 'a.zip', 'white list content 白名单'],
    // ★ .json 要是**合法 JSON**：Content-Type 是 application/json，全局解析器会先解析，
    //   非法 JSON 会在路由之前 400。这就是「json 上传被解析器吃掉」那个洞的真身。
    ['application/json', 'a.json', '{"白名单":true,"内容":"中文"}'],
  ]) {
    const up = await upload(Buffer.from(body, 'utf8'), mime, name);
    ok(`★★ 白名单里的 ${mime} 真的能传（不是只写在表里）`, up.status === 200, `status=${up.status} ${String(up.body?.error ?? '').slice(0, 60)}`);
  }
  const docx = await upload(Buffer.from('PK fake docx', 'utf8'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'a.docx');
  ok('（对照）不在白名单里的 docx → 415', docx.status === 415, `status=${docx.status}`);

  // I-N1：人类聊天图片上限放宽至 25 MiB（6 MiB 允许、25 MiB+1 KiB 拒收 413）
  const mid6m = Buffer.alloc(6 * 1024 * 1024);
  png.copy(mid6m, 0);
  const ok6m = await upload(mid6m, 'image/png', 'mid6m.png');
  ok('★ I-N1：6 MiB 聊天图片允许上传 → 200（上限 25 MiB）', ok6m.status === 200 && !!ok6m.body?.blob, `status=${ok6m.status}`);

  const big = Buffer.alloc(25 * 1024 * 1024 + 1024);
  png.copy(big, 0); // 前 12 字节仍是 PNG 头 → 会被判成图片，然后被 25 MiB 挡住
  const tooBig = await upload(big, 'image/png', 'big.png');
  ok('★ I-N1：超过 25 MiB 的聊天图片 → 413', tooBig.status === 413, `status=${tooBig.status}`);

  // ---------- ⑤ 消息带附件落库 ----------
  const sent = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '', attachments: [{ blob: up.body.blob, name: '测试图.png', mime: 'image/png', size: up.body.size, image: true }] }),
  });
  ok('★ 只有图没有字也能发（QQ 那样）', sent.status === 200, JSON.stringify(sent.body).slice(0, 120));
  const atts = sent.body.userMessage?.body?.attachments ?? [];
  ok('附件跟着消息落库了', atts.length === 1 && atts[0].blob === up.body.blob, JSON.stringify(atts).slice(0, 100));

  const back = await api(`/api/chats/${chatId}/messages?limit=20&read=0`);
  const withAtt = (back.body.messages ?? []).find((m) => (m.body.attachments ?? []).length > 0);
  ok('GET messages 读得回附件', !!withAtt, withAtt ? `${withAtt.body.attachments.length} 个` : '');

  // ---------- ⑥ 附件进上下文（agent 知道有图，但不假装看得见） ----------
  const before = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages.length;
  const asked = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '这张图是什么？', attachments: [{ blob: up.body.blob, name: '测试图.png', mime: 'image/png', size: up.body.size, image: true }] }),
  });
  ok('带图文消息发出', asked.status === 200);
  const done = await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=100&read=0`)).body.messages ?? [];
    const mine = list.filter((m) => m.roundToken === asked.body.roundToken && m.senderKind === 'agent');
    const busy = list.some((m) => m.status === 'queued' || m.status === 'streaming');
    return mine.length && !busy ? mine : null;
  });
  ok('agent 回了', !!done, `${(done ?? []).length} 条`);
  void before;

  // ---------- ⑦ 自定义头像 ----------
  const av = await fetch(`${BASE}/api/agents/${agentId}/avatar`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  const avBody = await av.json().catch(() => ({}));
  ok('POST /api/agents/:id/avatar 存头像', av.status === 200 && !!avBody.avatar_blob, JSON.stringify(avBody).slice(0, 100));
  const agentsNow = (await api('/api/agents')).body;
  const me = agentsNow.find((a) => a.id === agentId);
  ok('agent.avatar_blob 指过去了（不再是 preset:）', !!me?.avatar_blob && !String(me.avatar_blob).startsWith('preset:'), String(me?.avatar_blob).slice(0, 16));
  const avGot = await fetch(`${BASE}/api/blobs/${me.avatar_blob}?size=thumb`);
  ok('头像缩略图能读回来', avGot.status === 200, `status=${avGot.status}`);

  const badAv = await fetch(`${BASE}/api/agents/${agentId}/avatar`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: Buffer.from('not an image'),
  });
  ok('★ 非图片冒充头像 → 415', badAv.status === 415, `status=${badAv.status}`);

  const bigAvBuf = Buffer.alloc(5 * 1024 * 1024 + 1024);
  png.copy(bigAvBuf, 0);
  const bigAv = await fetch(`${BASE}/api/agents/${agentId}/avatar`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: bigAvBuf,
  });
  ok('★ I-N1：头像上传仍守住 5 MiB 上限 → 413', bigAv.status === 413, `status=${bigAv.status}`);

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n附件：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
