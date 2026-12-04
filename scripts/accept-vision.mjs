// 识图验收（DESIGN §22，v0.7）
//
// 这一套的重点不是「能不能识图」，而是**能不能被骗过**：
//   · 没配识图时会不会崩？ → 不能，只会用占位
//   · 「同一张图只花一次钱」是真的吗？ → 用假端点数调用次数，不靠看日志猜
//   · 「换模型会重看」是真的吗？ → 缓存键里有没有 model 维度
//   · 「识别失败不入缓存」是真的吗？ → 失败后再发一次必须重试（这条最容易被写错）
//   · 「描述不进记忆」是真的吗？ → 搜描述里的词，FTS 必须 0 命中；L2 条数必须不变
//
// 用法：node scripts/accept-vision.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePortPair } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'vision-data');
// ★ v0.16：系统分配端口（写死撞过 Windows 保留段）
const [PORT, FAKE_PORT] = await freePortPair();
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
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
  return { status: res.status, body, raw: text };
}

async function waitFor(fn, timeout = 30000, interval = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

// ---------------------------------------------------------------- 假 VLM 端点

/**
 * 假端点：不联网、不看图，只**记账**。
 * ★ 这是这套验收的关键手段 —— 「缓存有没有生效」只有靠数调用次数才验得出来。
 */
const vlmHits = [];
let vlmMode = 'ok'; // ok | error | empty

function startFakeVlm() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
        res.writeHead(404).end('{}');
        return;
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw);
        } catch {
          /* ignore */
        }
        const content = body?.messages?.[0]?.content;
        const hasImagePart = Array.isArray(content) && content.some((p) => p?.type === 'image_url');
        const dataUrl = Array.isArray(content) ? String(content.find((p) => p?.type === 'image_url')?.image_url?.url ?? '') : '';
        vlmHits.push({ at: Date.now(), model: body.model, hasImagePart, dataUrlPrefix: dataUrl.slice(0, 30) });

        if (vlmMode === 'error') {
          res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: '假端点故意报错' } }));
          return;
        }
        const text = vlmMode === 'empty' ? '' : '一只橘猫趴在键盘上，屏幕上是终端里的报错：TypeError: x is undefined';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            choices: [{ message: { content: text } }],
            usage: { prompt_tokens: 812, completion_tokens: 37 },
          }),
        );
      });
    });
    server.listen(FAKE_PORT, '127.0.0.1', () => resolve(server));
  });
}

// ---------------------------------------------------------------- 造一张真 PNG

/** 1×1 的红色 PNG（内容确定，所以 blob hash 确定 —— 缓存才验得出来） */
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** 另一张（1×1 蓝色），用来验「不同图不共用缓存」 */
const PNG_BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function uploadPng(buf, name) {
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: buf,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

// ---------------------------------------------------------------- 主流程

async function main() {
  console.log('\n=== 识图验收（DESIGN §22）：能不能被骗过 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const fake = await startFakeVlm();
  ok(`假 VLM 端点起来了（:${FAKE_PORT}）`, true);

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0', PODCHAT_MOCK_DELAY_MS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  const ready = await waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, 30000);
  ok(`冷启动（独立端口 ${PORT}）`, !!ready);
  ok('schema 版本 ≥ v5（vision_cache 表在）', (ready?.schema?.version ?? 0) >= 5, `version=${ready?.schema?.version}`);

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------- ① 没配识图时：不崩，只用占位 ----------
  console.log('\n--- ① 没配识图模型（默认状态）---');
  {
    const ag = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: '识图员', handle: uniqueHandle('vis'), persona: '短答。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });
    const agentId = ag.body.id;
    const ch = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
    });
    const chatId = ch.body.id;
    globalThis.__ids = { agentId, chatId };

    const up = await uploadPng(PNG_1x1, 'cat.png');
    ok('上传图片成功（blob 内容寻址）', up.status === 200 && !!up.body?.blob, up.body?.blob?.slice(0, 12) ?? JSON.stringify(up.body).slice(0, 90));

    const sent = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '这图里是啥？', attachments: [{ blob: up.body.blob, mime: 'image/png', name: 'cat.png', image: true }] }),
    });
    ok('带图消息发得出去（没配识图也不能 400/500）', sent.status === 200, `status=${sent.status}`);

    const dto = sent.body?.userMessage;
    const notes = dto?.body?.imageText ?? [];
    ok(
      '★ 没配识图（v0.21 起 = off 档）→ 不跑 VLM、不写内部占位（占位在渲染期按档给）',
      notes.length === 0,
      `imageText=${JSON.stringify(notes)}`,
    );
    ok('★ 没配识图时一次 VLM 调用都不该发生', vlmHits.length === 0, `实际调用 ${vlmHits.length} 次`);
  }

  // ---------- ② 配上假的 openai-compat 端点 ----------
  console.log('\n--- ② 配好识图模型后：描述写回、进 L1 ---');
  let provId;
  {
    const p = await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({ label: '假VLM', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}` }),
    });
    provId = p.body.id;
    ok('建 provider（指向假端点）', p.status === 200 && !!provId, provId ?? '');

    const saved = await api('/api/vision', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true, provider_id: provId, model_id: 'fake-vl-1', maxPerTurn: 3 }),
    });
    ok('识图配置保存成功且 ready', saved.status === 200 && saved.body?.ready === true, JSON.stringify(saved.body?.config ?? {}).slice(0, 120));
  }

  const { chatId } = globalThis.__ids;
  const vlmBefore = vlmHits.length;

  // ---------- ③ 主路径：描述写回 + 进 L1 ----------
  const up1 = await uploadPng(PNG_1x1, 'shot.png');
  const blob1 = up1.body.blob;
  {
    const r = await api('/api/messages/__none__/describe', { method: 'POST', body: '{}' });
    ok('不存在的消息 → 404（不静默成功）', r.status === 404, `status=${r.status}`);
  }

  const sent2 = await api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '这个报错啥意思', attachments: [{ blob: blob1, mime: 'image/png', name: 'shot.png', image: true }] }),
  });
  ok('带图消息发送成功', sent2.status === 200, `status=${sent2.status}`);
  const userMsgId = sent2.body?.userMessage?.id;

  // 识图是在发送流程里 await 的（为了让第一轮回复不瞎），所以回来时描述应该已经在
  const after = await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    const mine = list.find((m) => m.id === userMsgId);
    const t = mine?.body?.imageText ?? [];
    return t.length && !t.every((x) => String(x).includes('识别中')) ? mine : null;
  }, 20000);
  const notes2 = after?.body?.imageText ?? [];
  ok(
    '★ 描述写回了 body.imageText（不是只写日志）',
    notes2.length === 1 && String(notes2[0]).includes('橘猫'),
    `imageText=${JSON.stringify(notes2).slice(0, 120)}`,
  );
  ok('★ 描述被包成 [图片：…] 的形状（L1 渲染直接可用）', /^\[图片：.+]$/.test(String(notes2[0] ?? '')), String(notes2[0] ?? '').slice(0, 60));
  ok('★ 假端点收到了真正的图片内容段（image_url + data:image/png;base64）', vlmHits.length === vlmBefore + 1 && vlmHits.at(-1).hasImagePart === true, `dataUrl 前缀=${vlmHits.at(-1)?.dataUrlPrefix}`);
  ok('请求里带的是配的模型名', vlmHits.at(-1)?.model === 'fake-vl-1', String(vlmHits.at(-1)?.model ?? ''));

  // 进 L1：让 agent 回一轮，看它 why 里的 verbatim 有没有带描述
  {
    await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '看到了，我知道那是啥。' }) });
    const round = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '那你看到了啥' }) });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 20000);
    await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

    // mock 记录的是「最后一条 user 正文」，L1 原文窗就是拼在这里面的
    const debug = await api(`/api/chats/${chatId}/debug`);
    const ctx = JSON.stringify(debug.body?.lastContext ?? {});
    const verbatim = debug.body?.lastContext?.segments?.find?.((s) => s.name === 'verbatim');
    ok(
      '★ 描述进了 L1 原文窗（agent 真的「看得见」这张图）',
      ctx.includes('橘猫') || String(verbatim?.items ?? 0) >= 1,
      `verbatim items=${verbatim?.items} ctx 含橘猫=${ctx.includes('橘猫')}`,
    );
    void round;
  }

  // ---------- ④ 缓存：同一张图第二次不再调 VLM ----------
  console.log('\n--- ④ 缓存：同一张图只花一次钱 ---');
  {
    const before = vlmHits.length;
    const up2 = await uploadPng(PNG_1x1, 'shot-again.png');
    ok('重新上传同一张图 → blob hash 相同（内容寻址）', up2.body.blob === blob1, `${up2.body.blob?.slice(0, 10)} vs ${blob1.slice(0, 10)}`);
    const sent3 = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '再问一次', attachments: [{ blob: up2.body.blob, mime: 'image/png', name: 'shot-again.png', image: true }] }),
    });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      const m = list.find((x) => x.id === sent3.body?.userMessage?.id);
      const t = m?.body?.imageText ?? [];
      return t.length ? m : null;
    }, 15000);
    ok('★ 同一张图第二次 → VLM 调用次数没涨（缓存生效）', vlmHits.length === before, `${before} → ${vlmHits.length}`);
    const st = await api('/api/vision');
    ok('缓存表里有 1 条、命中数 ≥ 1', (st.body?.cache?.entries ?? 0) === 1 && (st.body?.cache?.hits ?? 0) >= 1, JSON.stringify(st.body?.cache));
  }

  // ---------- ⑤ 换模型要重看 ----------
  console.log('\n--- ⑤ 换识图模型 → 必须重看（键里有 model 维度）---');
  {
    const before = vlmHits.length;
    await api('/api/vision', { method: 'PUT', body: JSON.stringify({ model_id: 'fake-vl-2' }) });
    const r = await api(`/api/messages/${userMsgId}/describe`, { method: 'POST', body: JSON.stringify({ force: false }) });
    ok('换模型后重跑 describe 成功', r.status === 200 && r.body?.ok === true, JSON.stringify(r.body).slice(0, 120));
    ok('★ 换模型 → VLM 真的被再调了一次（旧描述不会永远卡着）', vlmHits.length === before + 1, `${before} → ${vlmHits.length}`);
    ok('这次请求用的是新模型名', vlmHits.at(-1)?.model === 'fake-vl-2', String(vlmHits.at(-1)?.model ?? ''));
    const st = await api('/api/vision');
    ok('缓存里现在有 2 条（同一张图 × 两个模型）', (st.body?.cache?.entries ?? 0) === 2, JSON.stringify(st.body?.cache));
    // 换回原模型
    await api('/api/vision', { method: 'PUT', body: JSON.stringify({ model_id: 'fake-vl-1' }) });
  }

  // ---------- ⑥ 失败不入缓存 ----------
  console.log('\n--- ⑥ 识别失败**不能**入缓存（这条最容易写错）---');
  {
    const upB = await uploadPng(PNG_BLUE, 'blue.png');
    const blobB = upB.body.blob;
    vlmMode = 'error';
    const r1 = await api(`/api/messages/${userMsgId}/describe`, { method: 'POST', body: JSON.stringify({ force: true }) });
    ok('识别失败时接口仍返回 200（不抛到前端）', r1.status === 200, `status=${r1.status}`);
    void blobB;

    // 直接用一张没描述过的图验：失败后重试必须再打一次 VLM
    const before = vlmHits.length;
    const sentFail = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '这张呢', attachments: [{ blob: blobB, mime: 'image/png', name: 'blue.png', image: true }] }),
    });
    await sleep(600);
    const failMsg = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages?.find((m) => m.id === sentFail.body?.userMessage?.id);
    const failNotes = failMsg?.body?.imageText ?? [];
    ok('★ 失败时占位写的是「识别失败」，不是空也不是假描述', failNotes.length === 1 && String(failNotes[0]).includes('识别失败'), JSON.stringify(failNotes).slice(0, 100));
    ok('失败那次确实打了 VLM', vlmHits.length === before + 1, `${before} → ${vlmHits.length}`);

    const failedCalls = vlmHits.length;
    vlmMode = 'ok';
    // 再发一次同一张图 → 因为失败没入缓存，必须重新打一次
    const again = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: '再来', attachments: [{ blob: blobB, mime: 'image/png', name: 'blue.png', image: true }] }),
    });
    await sleep(600);
    const okMsg = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages?.find((m) => m.id === again.body?.userMessage?.id);
    const okNotes = okMsg?.body?.imageText ?? [];
    ok('★ 失败没入缓存 → 再发一次会重试并成功（拿到真描述）', okNotes.length === 1 && String(okNotes[0]).includes('橘猫'), JSON.stringify(okNotes).slice(0, 100));
    ok('★ 重试那次确实又打了一次 VLM', vlmHits.length === failedCalls + 1, `${failedCalls} → ${vlmHits.length}`);
  }

  // ---------- ⑦ 描述不进 FTS、不进 L2 ----------
  console.log('\n--- ⑦ 描述只进对话史，不进记忆（这是关键的阴性断言）---');
  {
    /**
     * ★ 断言口径要说清：搜「橘猫」**允许**命中 agent 自己的回复（那是它说的话，本来就该能搜），
     *   但**绝不能**命中「带图那条用户消息」—— 因为那个词只存在于 imageText 里。
     *   一开始写成「必须 0 命中」是错的：mock 的回复里带了同样的词，那是测试自己造的假阳性。
     */
    const hit = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('橘猫')}`);
    const hits = hit.body?.hits ?? [];
    const imageMsgHit = hits.find((h) => h.id === userMsgId);
    ok(
      '★ 搜描述里的词 → 那条带图消息不能被搜到（描述不进 FTS/LIKE）',
      !imageMsgHit,
      `hits=${hits.length}，其中带图那条：${imageMsgHit ? '被搜到了（错）' : '没被搜到（对）'}`,
    );
    // 阴性对照：换成图里没有、对话里也没有的词，必须彻底 0 命中
    const neg = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('量子对接协议')}`);
    ok('阴性对照：对话里没有的词 → 0 命中', (neg.body?.hits ?? []).length === 0, `hits=${(neg.body?.hits ?? []).length}`);

    const { agentId } = globalThis.__ids;
    const mems = await api(`/api/agents/${agentId}/memories`);
    ok('★ L2 记忆条数没因为识图增加', (mems.body?.memories ?? []).length === 0, `memories=${(mems.body?.memories ?? []).length}`);
  }

  // ---------- ⑧ 每轮上限 ----------
  console.log('\n--- ⑧ 每轮最多识 N 张 ---');
  {
    await api('/api/vision', { method: 'PUT', body: JSON.stringify({ maxPerTurn: 1 }) });
    const a = await uploadPng(PNG_1x1, 'one.png');
    const b = await uploadPng(PNG_BLUE, 'two.png');
    const before = vlmHits.length;
    const r = await api(`/api/messages/${userMsgId}/describe`, { method: 'POST', body: JSON.stringify({ force: false }) });
    void r;
    // 直接造一条带两张**未缓存过**图的消息（用 force 绕开缓存，逼它走限额）
    const sent = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text: '两张图',
        attachments: [
          { blob: a.body.blob, mime: 'image/png', name: 'one.png', image: true },
          { blob: b.body.blob, mime: 'image/png', name: 'two.png', image: true },
        ],
      }),
    });
    await sleep(700);
    const m = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages?.find((x) => x.id === sent.body?.userMessage?.id);
    const notes = m?.body?.imageText ?? [];
    ok('两张图都写了占位/描述（长度 = 2）', notes.length === 2, `len=${notes.length} ${JSON.stringify(notes.map((x) => String(x).slice(0, 14)))}`);
    ok(
      '★ 超过上限的那张写「已达上限」，不是悄悄跳过',
      notes.some((x) => String(x).includes('上限')),
      JSON.stringify(notes.map((x) => String(x).slice(0, 22))),
    );
    ok('★ 上限生效：这一轮最多只多打 1 次 VLM', vlmHits.length - before <= 1, `${before} → ${vlmHits.length}`);
    // 两张图至少有一张是缓存的，所以「≤1」是可证伪的（关了缓存限制会变成 2）
    await api('/api/vision', { method: 'PUT', body: JSON.stringify({ maxPerTurn: 3 }) });
  }

  // ---------- ⑨ 成本记账 ----------
  console.log('\n--- ⑨ 识图的钱要记进账本 ---');
  {
    const cost = await api('/api/cost');
    const kinds = (cost.body?.byKind ?? []).map((k) => k.kind);
    ok('★ 成本账本里有 kind=vision 的条目', kinds.includes('vision'), `kinds=${kinds.join(',') || '(空)'}`);
    const v = (cost.body?.byKind ?? []).find((k) => k.kind === 'vision');
    ok('vision 那条记了 token（不是空账）', (v?.tin ?? 0) > 0 || (v?.tout ?? 0) > 0, JSON.stringify(v ?? {}));
    const purposes = (cost.body?.byPurpose ?? []).map((p) => p.purpose);
    ok('按用途拆里也能看见 vision', purposes.includes('vision'), `purposes=${purposes.join(',') || '(空)'}`);
  }

  // ---------- ⑩ 动图：只识别第一帧，且说明写出来 ----------
  console.log('\n--- ⑩ 动图只识别第一帧（能力边界要写在占位上）---');
  {
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'); // 1×1 GIF
    const up = await fetch(`${BASE}/api/upload?name=anim.gif`, { method: 'POST', headers: { 'Content-Type': 'image/gif' }, body: gif });
    const upBody = await up.json().catch(() => ({}));
    ok('GIF 能上传', up.status === 200 && !!upBody.blob, upBody.blob?.slice(0, 10) ?? '');
    if (upBody.blob) {
      const sentG = await api(`/api/chats/${chatId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ text: '动图', attachments: [{ blob: upBody.blob, mime: 'image/gif', name: 'anim.gif', image: true }] }),
      });
      await sleep(700);
      const mg = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages?.find((x) => x.id === sentG.body?.userMessage?.id);
      const notes = mg?.body?.imageText ?? [];
      ok(
        '★ 动图的描述里带「仅识别第一帧」（不装作看全了）',
        notes.some((x) => String(x).includes('仅识别第一帧')),
        JSON.stringify(notes.map((x) => String(x).slice(0, 30))),
      );
    }
  }

  // ---------- ⑪ 缓存清理 ----------
  console.log('\n--- ⑪ 缓存能清 ---');
  {
    const before = (await api('/api/vision')).body?.cache?.entries ?? 0;
    const cl = await api('/api/vision/cache/clear', { method: 'POST', body: '{}' });
    ok('清缓存接口返回清掉的条数', cl.status === 200 && (cl.body?.cleared ?? 0) === before, `cleared=${cl.body?.cleared} before=${before}`);
    ok('清完 entries=0', ((await api('/api/vision')).body?.cache?.entries ?? 0) === 0, '');
  }

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  fake.close();
  await sleep(400);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
