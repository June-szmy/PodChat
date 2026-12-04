// 联网搜索验收（DESIGN §23，v0.8）
//
// 重点不是「能不能搜」，是**能不能被骗过**：
//   · 没配搜索 → 工具压根不该注入（否则模型会瞎调一个不存在的工具）
//   · 模型一次发两个调用 → **两个都要回灌**（少一个就是 400，实测踩过）
//   · 搜索 API 挂了 → turn 不能崩（锦上添花的东西不许带崩主线）
//   · 每轮上限 → 超出的调用被拒，但整轮还在
//   · 结果里的 URL 必须**完整**（模型要靠它引用；截断就没法追溯）
//   · 搜索结果**不进 FTS、不进 L2**（外部内容不是「我们记得的事」）
//
// 用法：node scripts/accept-websearch.mjs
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
const DATA = path.join(ROOT, 'tmp', 'websearch-data');
const PORT = await freePort(14621);
const FAKE_PORT = await freePort(14622);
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

/** 假搜索端点 + 假 chat 端点（同一个服务器） */
const searchHits = [];
const chatHits = [];
let searchMode = 'ok'; // ok | error | empty
/**
 * ★ 下一次假聊天端点该回什么：
 *   'two'（默认）→ 一次发两个 web_search 调用
 *   'one'        → 只发一个
 *   'answer'     → 直接作答（模拟不需要搜索的轮次）
 *
 *   为什么要有这个状态位：第一版按 `chatHits.length === 1` 判断「第一轮」，
 *   但它在**整个进程**里只对第一次请求成立 —— 后面几段测试的第一次请求全走了别的分支，
 *   于是「两个调用」这件事只验了一遍，其余段落根本测不到。
 */
let nextCallMode = 'two';

/**
 * ★ 假聊天端点必须回 **SSE 流**，不能回普通 JSON。
 *   podchat 的 openai adapter 发请求时带 `stream: true` + `stream_options.include_usage`，
 *   它按 `data: {...}` 逐行解析。回一整块 JSON 的话 adapter 读不到任何 chunk，
 *   表现为「模型什么都没说、也没发起工具调用」—— 第一版就栽在这里，
 *   现象是 searchHits 一次都没涨，看着像搜索没接上，其实是假端点喂错了格式。
 */
function sseReply(res, chunks, usage) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  if (usage) {
    res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 拼一个「带 tool_calls 的流式回复」：先发角色，再逐个发 tool_call 增量 */
function sseToolCalls(res, calls) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    ...calls.map((c, i) => ({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: i,
                id: c.id,
                type: 'function',
                function: { name: c.function.name, arguments: c.function.arguments },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })),
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  sseReply(res, chunks, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
}

/** 拼一个「普通文本流式回复」 */
function sseText(res, text) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  sseReply(res, chunks, { prompt_tokens: 500, completion_tokens: 60, total_tokens: 560 });
}

function startFake() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          /* ignore */
        }

        // ---------- 假搜索 API ----------
        if (req.url?.includes('/tools/search')) {
          searchHits.push({ at: Date.now(), query: body.query, count: body.count, need_content: body.need_content });
          if (searchMode === 'error') {
            res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: '假端点故意炸' } }));
            return;
          }
          const items =
            searchMode === 'empty'
              ? []
              : [
                  {
                    title: `关于「${body.query}」的结果一`,
                    url: 'https://example.com/a/very/long/path/that/should/not/be/truncated/article-1?with=query&and=params',
                    snippet: '这是第一条结果的摘要。',
                    summary: '这是第一条结果的长摘要，用来给模型读。',
                    date: '2026-11-19T16:00:00+00:00',
                    authority: 4,
                    site_name: '示例站',
                    rerank_score: 2.3,
                  },
                  {
                    title: '结果二',
                    url: 'https://example.org/article-2',
                    snippet: '第二条的摘要。',
                    summary: '第二条的长摘要。',
                    date: null,
                    authority: 2,
                    site_name: null,
                    rerank_score: 1.6,
                  },
                ];
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ results: items }));
          return;
        }

        // ---------- 假聊天端点（模型在这里「发起工具调用」） ----------
        if (req.url?.includes('/chat/completions')) {
          chatHits.push({ at: Date.now(), tools: (body.tools ?? []).map((t) => t.function?.name ?? t.name ?? t.type) });
          const hasToolMsg = (body.messages ?? []).some((m) => m.role === 'tool');
          void hasToolMsg;
          /**
           * ★★ 2026-11-26：判断「是不是已经拿到工具结果了」必须**两条路都认**。
           *
           *   · 原生（v0.21.9 之后，`openai-compat` 走这条）：`role:'tool'` 消息
           *   · 文本回灌（老路 / 不认原生 tool role 的 provider）：`user` 正文里带「【工具结果】」
           *
           *   ★ 以前这里写着「podchat 不发 role:'tool'」—— 那是因为当时真的不发。
           *     原生回灌上线之后，只认文本那条就会**每轮都当成「第一轮」**、
           *     继续发工具调用，直到把 3 次搜索预算打爆（实测 NG 6 条）。
           *     所以判据改成并集：**先看有没有 tool 消息，再看文本签名**。
           */
          const msgs = body.messages ?? [];
          const toolMsgs = msgs.filter((m) => m.role === 'tool');
          const lastUserContent = String([...msgs].reverse().find((m) => m.role === 'user')?.content ?? '');
          /** 回灌正文 = 原生那条 tool 消息的 content，或文本回灌那条 user 正文 */
          const 回灌 = toolMsgs.length
            ? toolMsgs.map((m) => String(m.content ?? '')).join('\n')
            : lastUserContent;
          const alreadyGotResults = toolMsgs.length > 0 || lastUserContent.includes('【工具结果】');

          // 已经拿到工具结果了 → 直接作答
          //
          // ★ 2026-11-26：`回灌` 已经在上面算好（原生 tool 消息 或 文本回灌签名，
          //   哪条来了用哪条）。这里**不要再重算一遍** —— 第一版就是在这里又写了一次
          //   `const 回灌 = lastUserContent`，把上面那份盖掉，于是原生模式下 hasQ1/hasQ2
          //   恒为 false、6 条断言假红。
          if (alreadyGotResults || nextCallMode === 'answer') {
            const hasQ1 = 回灌.includes('第一个查询') || 回灌.includes('单个查询');
            const hasQ2 = 回灌.includes('第二个查询');
            const hasUrl = 回灌.includes('article-1?with=query&and=params');
            sseText(
              res,
              alreadyGotResults
                ? `我查到了。第一条结果来自 https://example.com/a/very/long/path/that/should/not/be/truncated/article-1?with=query&and=params 【回灌 ${hasQ1 ? 'Q1' : '-'}${hasQ2 ? '+Q2' : ''}${hasUrl ? '+URL' : ''}】`
                : `不用查，这个我知道。【回灌 无】`,
            );
            return;
          }

          const makeCall = (id, q) => ({
            id,
            type: 'function',
            function: { name: 'web_search', arguments: JSON.stringify({ query: q }) },
          });
          const calls = nextCallMode === 'one' ? [makeCall('call_a', '单个查询')] : [makeCall('call_a', '第一个查询'), makeCall('call_b', '第二个查询')];
          sseToolCalls(res, calls);
          return;
        }

        res.writeHead(404).end('{}');
      });
    });
    server.listen(FAKE_PORT, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  console.log('\n=== 联网搜索验收（DESIGN §23）：能不能被骗过 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const fake = await startFake();
  ok(`假端点起来了（:${FAKE_PORT}，搜索 + 聊天同一个端口）`, true);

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

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);

  // ---------- ① 没配搜索：工具不该注入 ----------
  console.log('\n--- ① 没配搜索（默认状态）---');
  {
    const st = await api('/api/search');
    ok('GET /api/search 返回配置且 ready=false', st.status === 200 && st.body?.ready === false, `ready=${st.body?.ready}`);

    const t = await api('/api/search/test', { method: 'POST', body: JSON.stringify({ query: '随便' }) });
    ok('未配置时试搜 → 400 且说明原因（不 500）', t.status === 400 && String(t.body?.error ?? '').includes('未配置'), JSON.stringify(t.body).slice(0, 110));
  }

  // ---------- ② 配上假搜索 ----------
  console.log('\n--- ② 配好搜索后：工具注入 + 真的搜 ---');
  let chatId = '';
  let agentId = '';
  {
    // provider 指向假端点（它同时提供 chat 和 tools/search）
    // ★ 必须带 api_key：搜索执行时会校验「这条 provider 有没有 key」，
    //   不带的话 searchWeb 直接返回「没有 key」，假端点一次都不会被调用（第一次跑就栽在这）。
    const prov = await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({ label: '假搜索', kind: 'openai-compat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'fake-search-key' }),
    });
    ok('建 provider（指向假端点，带 api_key）', prov.status === 200 && !!prov.body?.id, prov.body?.id ?? '');

    const saved = await api('/api/search', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true, provider_id: prov.body.id, maxResults: 5, maxCallsPerTurn: 3 }),
    });
    ok('保存搜索配置', saved.status === 200 && saved.body?.config?.enabled === true, JSON.stringify(saved.body?.config ?? {}).slice(0, 100));

    // 建一个用**假端点**当 provider 的 agent（这样模型也走假端点，能精确编排它发什么工具调用）
    const ag = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: '搜搜',
        handle: uniqueHandle('web'),
        persona: '短答。',
        provider_id: prov.body.id,
        model_id: 'fake-chat',
      }),
    });
    agentId = ag.body.id;
    ok('建 agent（也用假端点当模型）', ag.status === 200 && !!agentId, agentId ?? '');

    const ch = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
    });
    chatId = ch.body.id;
    ok('建私聊', ch.status === 200 && !!chatId, chatId ?? '');

    const t = await api('/api/search/test', { method: 'POST', body: JSON.stringify({ query: 'DeepSeek V4.1' }) });
    ok('试搜成功且拿到结果', t.status === 200 && (t.body?.results ?? []).length === 2, `n=${(t.body?.results ?? []).length} ms=${t.body?.ms}`);
    ok(
      '★ 试搜返回的 URL 是**完整**的（没被截断）',
      String(t.body?.results?.[0]?.url ?? '').endsWith('article-1?with=query&and=params'),
      String(t.body?.results?.[0]?.url ?? '').slice(-40),
    );
    ok('结果里带发布时间与权威分', !!t.body?.results?.[0]?.date && t.body?.results?.[0]?.authority === 4, `date=${t.body?.results?.[0]?.date} auth=${t.body?.results?.[0]?.authority}`);
    ok('搜了一次 → 假端点记到 1 次', searchHits.length === 1, `${searchHits.length} 次`);
  }

  // ---------- ③ 模型发两个调用 → 两个都要回灌 ----------
  //
  // ★ 这一套的假聊天端点有个设计缺陷（第一版栽了两次）：
  //   它按「chatHits.length === 1」判断是第一轮，但同一进程里后面几段测试
  //   会让计数继续涨，于是「两个调用」只在最早那一次出现，其余段全都走了别的分支。
  //   现在改成**用状态位显式控制**：`nextCallMode` 决定下一次要它发什么。
  console.log('\n--- ③ 模型一次发 2 个 tool_call → 必须逐条回灌（这条不测就等着 400）---');
  {
    nextCallMode = 'two';
    const before = searchHits.length;
    const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '帮我查两个东西' }) });
    ok('发送成功', sent.status === 200, `status=${sent.status}`);

    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);

    ok('★ 两个调用都打了搜索 API（不是只搜一个）', searchHits.length === before + 2, `${before} → ${searchHits.length}`);
    ok('两个查询词分别是「第一个查询」「第二个查询」', searchHits.slice(before).map((s) => s.query).join(',') === '第一个查询,第二个查询', searchHits.slice(before).map((s) => s.query).join(','));

    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    const toolMsgs = list.filter((m) => m.kind === 'tool_result');
    ok('★ 落了一条 tool_result 消息（完整 JSON 进库，可审计）', toolMsgs.length >= 1, `${toolMsgs.length} 条`);

    const tr = toolMsgs[0]?.body?.toolResult;
    ok('tool_result 里两条结果都在（多个调用结果合并存一条消息）', Array.isArray(tr) && tr.length === 2, `${Array.isArray(tr) ? tr.length : '?'} 条`);

    const replies = list.filter((m) => m.senderKind === 'agent' && m.kind === 'text' && m.status === 'done');
    const last = replies[replies.length - 1];
    ok('★ agent 最后给出了回复（turn 没被 400 打断）', !!last, last ? String(last.body.text).slice(0, 60) : '没有回复');
    /**
     * ★ 断言口径要按 podchat 的**真实回灌形态**写（见假端点上那段注释）：
     *   它把两条搜索结果拼成一条 `role:'user'` 的「【工具结果】…」正文再发一轮。
     *   所以这里验的是「那一条正文里**两个查询的结果都在**」——
     *   这才是「少一个就 400」在本地实现里的真正等价物。
     */
    const txt = String(last?.body?.text ?? '');
    ok(
      '★ 两个查询的结果都回灌了（缺一个就等于少一条 tool 结果）',
      txt.includes('Q1') && txt.includes('+Q2'),
      txt.slice(-30),
    );
    ok('回灌的正文里 URL 是完整的（没截断）', txt.includes('+URL'), txt.slice(-30));
    ok('回答里也引用了搜索结果里的完整 URL', txt.includes('article-1?with=query&and=params'), '');
  }

  // ---------- ④ 搜索结果不进 FTS / 不进 L2 ----------
  console.log('\n--- ④ 搜索结果只进 toolResult，不进记忆 ---');
  {
    const hit = await api(`/api/chats/${chatId}/search?q=${encodeURIComponent('关于「第一个查询」的结果一')}`);
    ok('★ 搜结果里的标题 → 消息检索命中不到 tool_result', (hit.body?.hits ?? []).length === 0, `hits=${(hit.body?.hits ?? []).length}`);
    const mems = await api(`/api/agents/${agentId}/memories`);
    ok('★ L2 记忆条数没因为搜索增加', (mems.body?.memories ?? []).length === 0, `memories=${(mems.body?.memories ?? []).length}`);
  }

  // ---------- ⑤ 搜索 API 挂了 → turn 不崩 ----------
  console.log('\n--- ⑤ 搜索 API 报错时 turn 不能崩 ---');
  {
    searchMode = 'error';
    const sent = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '再查一次' }) });
    ok('发送成功（没在入口就炸）', sent.status === 200, `status=${sent.status}`);
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);
    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    const lastAgent = [...list].reverse().find((m) => m.senderKind === 'agent' && m.kind === 'text');
    ok('★ 搜索失败但 agent 仍然回复了（错误降级成 observation，不是抛异常）', !!lastAgent && lastAgent.status === 'done', lastAgent ? `${lastAgent.status}` : '没有回复');
    const trs = list.filter((m) => m.kind === 'tool_result');
    /**
     * ★★★ v1.3.0：列表里的 `toolResult` 只剩 `{name, ok}`（省 82% 体积），
     *   `error` / `result` 这些详细字段改走详情接口。
     *   ← 这里原来直接读列表，拿到 `[{"name":"web_search","ok":false}]`，必然没有 error 字段。
     */
    const trLast = trs[trs.length - 1];
    const trDetail = trLast ? await api(`/api/messages/${trLast.id}?full=1&chatId=${chatId}`) : null;
    const errText = JSON.stringify(trDetail?.body?.message?.body?.toolResult ?? '');
    ok('失败的搜索结果里带 error 字段（不是静默空）', errText.includes('HTTP 500') || errText.includes('假端点故意炸'), errText.slice(0, 120));
    searchMode = 'ok';
  }

  // ---------- ⑥ 空结果 ----------
  console.log('\n--- ⑥ 搜不到东西时也不能崩 ---');
  {
    searchMode = 'empty';
    const before = searchHits.length;
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '查个没有的' }) });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);
    ok('空结果也照常走完', searchHits.length > before, `${before} → ${searchHits.length}`);
    searchMode = 'ok';
  }

  // ---------- ⑦ 每轮上限 ----------
  console.log('\n--- ⑦ 每轮搜索次数上限 ---');
  {
    await api('/api/search', { method: 'PUT', body: JSON.stringify({ maxCallsPerTurn: 1 }) });
    // 假端点每次第 1 轮都发两个调用；上限 1 时第二个应该被拒
    const before = searchHits.length;
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '两个查询但只准搜一次' }) });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);
    ok('★ 上限=1 时只打了 1 次搜索 API', searchHits.length === before + 1, `${before} → ${searchHits.length}`);
    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    const trs = list.filter((m) => m.kind === 'tool_result');
    // ★ v1.3.0：同样改从详情拿全文（列表只剩 {name, ok}）
    const trLastCap = trs[trs.length - 1];
    const trDetailCap = trLastCap ? await api(`/api/messages/${trLastCap.id}?full=1&chatId=${chatId}`) : null;
    const last = JSON.stringify(trDetailCap?.body?.message?.body?.toolResult ?? '');
    ok('超出的那次返回「本轮搜索次数已用完」给模型', last.includes('搜索次数已用完'), last.slice(0, 140));
    await api('/api/search', { method: 'PUT', body: JSON.stringify({ maxCallsPerTurn: 3 }) });
  }

  // ---------- ⑧ 成本记账 ----------
  console.log('\n--- ⑧ 搜索的钱要记进账本 ---');
  {
    const cost = await api('/api/cost');
    const kinds = (cost.body?.byKind ?? []).map((k) => k.kind);
    ok('★ 成本账本里有 kind=search 的条目', kinds.includes('search'), `kinds=${kinds.join(',') || '(空)'}`);
    const v = (cost.body?.byKind ?? []).find((k) => k.kind === 'search');
    ok('search 那条记了金额（千次 5 元，不是 0）', (v?.cost ?? 0) > 0, JSON.stringify(v ?? {}));
  }

  // ---------- ⑨ 关掉搜索 → 工具不再注入 ----------
  console.log('\n--- ⑨ 关掉搜索后工具不再注入 ---');
  {
    await api('/api/search', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
    chatHits.length = 0;
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '关了之后还查吗' }) });
    await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
      return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 30000);
    const names = chatHits[0]?.tools ?? [];
    ok('★ 关闭后 tools 里没有 web_search / web_fetch', !names.includes('web_search') && !names.includes('web_fetch'), `tools=${names.join(',') || '(空)'}`);
    await api('/api/search', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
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
    console.log(out.split('\n').slice(-30).join('\n'));
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
