// v1.10.0（R2b）验收 · 工具调用残渣解析恢复执行与通用审计写入器（accept-residue-recover）
//
// 覆盖 DESIGN-20261213-r2b-residue-recover-draft.md v5.1 §5 全部 24 组可执行断言：
//   A (1~9)  ：手写 O(N) 线性扫描解析器、代码区豁免、L0 双闸白名单、严格 Schema Coercion、对抗畸形输入
//   B (10~17)：端到端闭环、哨兵串真执行取证、非空 assistant、原生/恢复交替、跨 turn 隔离、L1/L2 拒执行、双上限终因、Abort
//   C (18~20)：回灌后中转 400/422 降级、带图轮不误走去图重试、部分输出遇 400 降级、maxTokensLimit 不被误杀
//   D (21~24)：residue_alert 精确跨阈值与归零重计、residue_recover 审计、并发 20 行与轮转行数守恒、通道隔离与安全边界
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-residue-recover.mjs
//
// Created by Zhiyu
// Executive Produced by June
import './lib/isolate.mjs';
import { useDataDir } from './lib/isolate.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';
import { RESIDUE_MARKERS, stripToolResidue } from '../apps/server/src/core/residue.ts';
import {
  MAX_RECOVER_CALLS_PER_HOP,
  MAX_RECOVER_ROUNDS,
  MAX_RECOVER_STRING_ARG_CHARS,
  parseToolResidue,
  RECOVER_READONLY_ZERO_COST,
} from '../apps/server/src/core/residue-recover.ts';
import { MEMORY_TOOLS } from '../apps/server/src/core/tools.ts';
import { FILE_TOOLS } from '../apps/server/src/core/filetools.ts';
import { WEB_TOOLS } from '../apps/server/src/core/websearch.ts';
import { createAuditWriter, queryAudit } from '../apps/server/src/core/audit.ts';
import { runToolLoop } from '../apps/server/src/core/turn/tool-loop.ts';
import { TurnBudget } from '../apps/server/src/core/files.ts';
import { ProviderError } from '../apps/server/src/providers/types.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'residue-recover-data');
fs.rmSync(DATA, { recursive: true, force: true });
useDataDir(DATA);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 220)}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 25000, interval = 120) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

const ALL_TOOLS = [...MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS];

// ================================================================ A. 线性扫描解析器与对抗样例（1~9）
console.log('\n=== A. 线性扫描解析器与对抗样例 ===');
{
  // #1 GLM 主形态（无 <tool_call>）
  const r1 = parseToolResidue('memory_search<arg_key>query</arg_key><arg_value>PodChat</arg_value></tool_call>', ALL_TOOLS, 1);
  ok(
    'A1 GLM 主形态（无 <tool_call>）解析为 recovered 且 cleanPrefix 为空',
    r1.kind === 'recovered' &&
      r1.cleanPrefix === '' &&
      r1.calls.length === 1 &&
      r1.calls[0].name === 'memory_search' &&
      r1.calls[0].args.query === 'PodChat' &&
      r1.calls[0].id === 'recover_1_0' &&
      r1.calls[0].argsOk === true,
    JSON.stringify(r1),
  );

  // #2 合规句末前缀 + 多参数 Coercion（且与 stripToolResidue 同口径）
  const s2 = '我先查一下。memory_search<arg_key>query</arg_key><arg_value>路由</arg_value><arg_key>limit</arg_key><arg_value>5</arg_value></tool_call>';
  const r2 = parseToolResidue(s2, ALL_TOOLS, 2);
  const strip2 = stripToolResidue(s2);
  ok(
    'A2 合规句末前缀 + 多参数 Coercion（cleanPrefix 与 stripToolResidue 全等）',
    r2.kind === 'recovered' &&
      r2.cleanPrefix === '我先查一下。' &&
      r2.cleanPrefix === strip2.text &&
      r2.calls[0].args.query === '路由' &&
      r2.calls[0].args.limit === 5 &&
      typeof r2.calls[0].args.limit === 'number',
    JSON.stringify(r2),
  );

  // #3 带 <tool_call> 包装的 GLM 形态（含零参调用）
  const r3a = parseToolResidue('<tool_call>list_dir<arg_key>path</arg_key><arg_value>shared</arg_value></tool_call>', ALL_TOOLS);
  const r3b = parseToolResidue('<tool_call>list_stickers</tool_call>', ALL_TOOLS);
  ok(
    'A3 带 <tool_call> 包装的 GLM 形态与零参调用均正确解析',
    r3a.kind === 'recovered' &&
      r3a.calls[0].name === 'list_dir' &&
      r3a.calls[0].args.path === 'shared' &&
      r3b.kind === 'recovered' &&
      r3b.calls[0].name === 'list_stickers' &&
      Object.keys(r3b.calls[0].args).length === 0,
    JSON.stringify({ r3a, r3b }),
  );

  // #4 代码区豁免（标准围栏 / 缩进围栏 / 未闭合围栏 / 同行成对反引号）
  const codeCases = [
    '示例：\n```\nmemory_search<arg_key>query</arg_key><arg_value>x</arg_value></tool_call>\n```\n结束。',
    '示例：\n  ```\n  memory_search<arg_key>query</arg_key><arg_value>x</arg_value></tool_call>\n  ```\n结束。',
    '示例：\n```\nmemory_search<arg_key>query</arg_key><arg_value>x</arg_value></tool_call>',
    '写法是 `memory_search<arg_key>query</arg_key><arg_value>x</arg_value></tool_call>` 这样。',
  ];
  const r4 = codeCases.map((s) => parseToolResidue(s, ALL_TOOLS).kind);
  ok('A4 代码区豁免（标准围栏 / 缩进围栏 / 未闭合围栏 / 同行成对反引号）均返回 none', r4.every((k) => k === 'none'), JSON.stringify(r4));

  // #5 L1 计费工具与 L2 写删工具全部拒恢复
  const disallowedSamples = [
    'web_search<arg_key>query</arg_key><arg_value>news</arg_value></tool_call>',
    'web_fetch<arg_key>url</arg_key><arg_value>https://example.com</arg_value></tool_call>',
    '<tool_call>view_image</tool_call>',
    'write_file<arg_key>path</arg_key><arg_value>self/a.md</arg_value><arg_key>content</arg_key><arg_value>x</arg_value></tool_call>',
    'delete_file<arg_key>path</arg_key><arg_value>self/a.md</arg_value></tool_call>',
    'empty_trash<arg_key>older_than_days</arg_key><arg_value>7</arg_value></tool_call>',
    'send_file<arg_key>path</arg_key><arg_value>self/a.md</arg_value></tool_call>',
    'memory_insert<arg_key>text</arg_key><arg_value>hi</arg_value></tool_call>',
    'memory_forget<arg_key>memory_id</arg_key><arg_value>12345678</arg_value></tool_call>',
  ];
  const r5 = disallowedSamples.map((s) => parseToolResidue(s, ALL_TOOLS));
  ok(
    'A5 L1 计费工具（3）与 L2 写删工具（6）全部拒恢复（disallowed_tool）且 L0 白名单恰为 9 个',
    RECOVER_READONLY_ZERO_COST.size === 9 && r5.every((x) => x.kind === 'rejected' && x.reason === 'disallowed_tool'),
    JSON.stringify(r5.map((x) => (x.kind === 'rejected' ? `${x.reason}:${x.rejectedTool}` : x.kind))),
  );

  // #6 双闸权限校验：L0 工具不在 allowedTools 时拒恢复
  const withoutSearch = ALL_TOOLS.filter((t) => t.name !== 'memory_search');
  const r6 = parseToolResidue('memory_search<arg_key>query</arg_key><arg_value>hi</arg_value></tool_call>', withoutSearch);
  ok(
    'A6 双闸权限校验：memory_search 不在 allowedTools 时返回 disallowed_tool',
    r6.kind === 'rejected' && r6.reason === 'disallowed_tool' && r6.rejectedTool === 'memory_search',
    JSON.stringify(r6),
  );

  // #7 参数 Schema 严格校验
  const badArgSamples = [
    'memory_search<arg_key>limit</arg_key><arg_value>5</arg_value></tool_call>',
    'memory_search<arg_key>query</arg_key><arg_value>x</arg_value><arg_key>limit</arg_key><arg_value>abc</arg_value></tool_call>',
    'memory_search<arg_key>query</arg_key><arg_value>x</arg_value><arg_key>limit</arg_key><arg_value></arg_value></tool_call>',
    'memory_search<arg_key>query</arg_key><arg_value>x</arg_value><arg_key>extra_key</arg_key><arg_value>1</arg_value></tool_call>',
    `memory_search<arg_key>query</arg_key><arg_value>${'a'.repeat(MAX_RECOVER_STRING_ARG_CHARS + 1)}</arg_value></tool_call>`,
    'search_files<arg_key>query</arg_key><arg_value>x</arg_value><arg_key>scope</arg_key><arg_value>mars</arg_value></tool_call>',
  ];
  const r7 = badArgSamples.map((s) => parseToolResidue(s, ALL_TOOLS));
  ok(
    'A7 参数 Schema 严格校验（缺必填/非法 number/空串/未知键/超 4096/非法 enum）全拒 invalid_args',
    r7.every((x) => x.kind === 'rejected' && x.reason === 'invalid_args'),
    JSON.stringify(r7.map((x) => (x.kind === 'rejected' ? `${x.reason}:${x.detail}` : x.kind))),
  );

  // #8 对抗畸形输入、未支持形态与 50KB O(N) 性能
  const fiveCalls = Array.from({ length: MAX_RECOVER_CALLS_PER_HOP + 1 }, () => '<tool_call>list_stickers</tool_call>').join('\n');
  const malformedSamples = [
    'memory_search<arg_key>query</arg_key><arg_value>x</arg_value>',
    'memory_search<arg_key>query</arg_key><arg_value>x</tool_call>',
    'search_files<arg_key>query</arg_key><arg_value>a </arg_value><arg_key>scope</arg_key><arg_value>extra</arg_value></arg_value></tool_call>',
    'search_files<arg_key>query</arg_key><arg_value>foo<arg_key>bar</arg_value></tool_call>',
    'memory_search<arg_key>query</arg_key><arg_value>a</arg_value><arg_key>query</arg_key><arg_value>b</arg_value></tool_call>',
    '<tool_call>{"name":"stat","arguments":{"path":"self/a.md"}}</tool_call>',
    fiveCalls,
  ];
  const r8 = malformedSamples.map((s) => parseToolResidue(s, ALL_TOOLS));
  const big50k = `memory_search<arg_key>query</arg_key><arg_value>${'z'.repeat(50 * 1024)}`;
  const t0 = Date.now();
  const r8Big = parseToolResidue(big50k, ALL_TOOLS);
  const elapsed50k = Date.now() - t0;
  ok(
    'A8 对抗畸形/重复 key/内嵌标签/JSON 形态/超 4 块全拒 malformed，50KB 截断 < 50ms',
    r8.every((x) => x.kind === 'rejected' && x.reason === 'malformed') &&
      r8Big.kind === 'rejected' &&
      r8Big.reason === 'malformed' &&
      elapsed50k < 50,
    `elapsed=${elapsed50k}ms details=${JSON.stringify(r8.map((x) => (x.kind === 'rejected' ? x.detail : x.kind)))}`,
  );

  // #9 单跳多调用含非法项 → 整跳拒恢复
  const s9 =
    'memory_search<arg_key>query</arg_key><arg_value>ok</arg_value></tool_call>\n' +
    'write_file<arg_key>path</arg_key><arg_value>self/a.md</arg_value><arg_key>content</arg_key><arg_value>no</arg_value></tool_call>';
  const r9 = parseToolResidue(s9, ALL_TOOLS);
  ok(
    'A9 单跳多调用（memory_search + write_file）整跳拒恢复（disallowed_tool）',
    r9.kind === 'rejected' && r9.reason === 'disallowed_tool' && r9.rejectedTool === 'write_file',
    JSON.stringify(r9),
  );
}

// ================================================================ 假 OpenAI 端点 + 本地服务
const FAKE_PORT = await freePort(14881);
const PORT = await freePort(14882);
const BASE = `http://127.0.0.1:${PORT}`;

let asked = [];
let handlers = [];

function sseEvent(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
function sseText(chunks, usage = { prompt_tokens: 20, completion_tokens: 30 }) {
  return (_body, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const c of chunks) sseEvent(res, { choices: [{ delta: { content: c } }] });
    sseEvent(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
    sseEvent(res, { choices: [], usage });
    res.write('data: [DONE]\n\n');
    res.end();
  };
}
function sseToolCalls(calls, prefixText = '') {
  return (_body, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (prefixText) sseEvent(res, { choices: [{ delta: { content: prefixText } }] });
    calls.forEach((c, idx) => {
      sseEvent(res, {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: idx,
                  id: c.id ?? `native_call_${idx}`,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
                },
              ],
            },
          },
        ],
      });
    });
    sseEvent(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    sseEvent(res, { choices: [], usage: { prompt_tokens: 20, completion_tokens: 20 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };
}
function httpJsonError(status, payload) {
  return (_body, _req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}
function slowSse(firstChunk, holdMs = 15000) {
  return (_body, req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    sseEvent(res, { choices: [{ delta: { content: firstChunk } }] });
    const timer = setTimeout(() => {
      try {
        sseEvent(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
        res.end();
      } catch {
        /* ignore */
      }
    }, holdMs);
    req.on('close', () => clearTimeout(timer));
  };
}

const fake = http.createServer((req, res) => {
  if ((req.url || '').includes('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-recover' }] }));
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
    asked.push({ url: req.url, body });
    const h = handlers.shift() ?? sseText(['默认回复。']);
    h(body, req, res);
  });
});
await new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));

const api = async (p, init) => {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null && !init?.headers ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
};

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

let savedChatOn = null;
let savedAgOn = null;
let savedProvOn = null;
let savedSessionId = null;

try {
  const ready = await waitFor(async () => {
    try {
      return (await api('/api/health')).status === 200;
    } catch {
      return false;
    }
  }, 30000);
  if (!ready) throw new Error('server 未就绪：' + boot.slice(-1000));

  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const provOff = (
    await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({ kind: 'openai-compat', label: '残渣关', base_url: `http://127.0.0.1:${FAKE_PORT}/v1`, api_key: 'sk-off' }),
    })
  ).body;
  const provOn = (
    await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'openai-compat',
        label: '残渣开',
        base_url: `http://127.0.0.1:${FAKE_PORT}/v1`,
        api_key: 'sk-on',
        extra: { residueRecover: true },
      }),
    })
  ).body;
  savedProvOn = provOn;

  const mkAgent = async (name, providerId, params) =>
    (
      await api('/api/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          handle: uniqueHandle('rr'),
          persona: '你是测试助手。',
          provider_id: providerId,
          model_id: 'fake-recover',
          ...(params ? { params } : {}),
        }),
      })
    ).body;

  const mkChat = async (agentId, title) =>
    (
      await api('/api/chats', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'group',
          title,
          members: [agentId],
          rules: {
            speak_policy: 'pooled',
            pool_size: 1,
            max_speakers_per_round: 1,
            gate_mode: 'off',
            agent_can_pass: false,
            auto_continue: false,
            cooldown_seconds: 0,
          },
        }),
      })
    ).body;

  const agOff = await mkAgent('关闭探针', provOff.id);
  const agOn = await mkAgent('开启探针', provOn.id);
  const agAlert = await mkAgent('告警探针', provOff.id);
  const agMaxTok = await mkAgent('上限探针', provOn.id, { max_tokens: 524288 });
  savedAgOn = agOn;

  // 关闭后台自动摘要与反思，避免长序列测试中途后台请求抢占 mock handler 队列
  await api('/api/summary/auto', { method: 'PUT', body: JSON.stringify({ enabled: false }) });
  await api('/api/reflect-enabled', { method: 'PUT', body: JSON.stringify({ enabled: false }) });

  const chatOff = await mkChat(agOff.id, '关开关群');
  const chatOn = await mkChat(agOn.id, '开开关群');
  const chatAlert = await mkChat(agAlert.id, '告警群');
  const chatMaxTok = await mkChat(agMaxTok.id, '上限群');
  savedChatOn = chatOn;

  async function runTurn(chatId, text, scriptList, attachments) {
    asked = [];
    handlers = [...scriptList];
    const r = await api(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, ...(attachments ? { attachments } : {}) }),
    });
    const round = r.body?.userMessage?.roundToken;
    const msg = await waitFor(async () => {
      const list = (await api(`/api/chats/${chatId}/messages?limit=80&read=0`)).body.messages ?? [];
      const mine = list.filter((m) => m.roundToken === round && m.senderKind === 'agent' && m.kind === 'text');
      if (mine.length && mine.every((m) => m.status === 'done' || m.status === 'error' || m.status === 'aborted')) {
        return mine[mine.length - 1];
      }
      return null;
    }, 25000);
    await sleep(120);
    return msg;
  }

  // 写入哨兵记忆供 B 组取证
  await api(`/api/agents/${agOn.id}/memories`, {
    method: 'POST',
    body: JSON.stringify({ text: '机密暗号是 SENTINEL_R2B_9527，必须准确回报。', tags: ['sentinel'], importance: 0.9 }),
  });

  // ================================================================ B. 端到端恢复闭环与哨兵取证（10~17）
  console.log('\n=== B. 端到端恢复闭环与哨兵取证 ===');
  const SEARCH_RESIDUE = 'memory_search<arg_key>query</arg_key><arg_value>SENTINEL_R2B_9527</arg_value></tool_call>';

  // #10 默认关阴性对照
  const m10 = await runTurn(chatOff.id, '默认关测试', [sseText([SEARCH_RESIDUE])]);
  ok(
    'B10 默认关阴性对照：仅请求 1 次、不执行工具、落库切净无 recovered',
    asked.length === 1 &&
      m10?.status === 'done' &&
      m10?.body?.text === '' &&
      m10?.body?.tool_residue?.marker === '<arg_key>' &&
      !m10?.body?.tool_residue?.recovered,
    JSON.stringify({ asked: asked.length, text: m10?.body?.text, residue: m10?.body?.tool_residue }),
  );

  // #11 开启开关 + 哨兵串真执行取证 + 非空 assistant 校验（带前缀 + 纯残渣）
  const m11a = await runTurn(chatOn.id, '查哨兵带前缀', [
    sseText([`我先查一下。${SEARCH_RESIDUE}`]),
    sseText(['找到了，暗号是 SENTINEL_R2B_9527。']),
  ]);
  savedSessionId = m11a?.sessionId ?? null;
  const req11a2 = asked[1]?.body?.messages ?? [];
  const req11a2Str = JSON.stringify(req11a2);
  const ok11a =
    asked.length === 2 &&
    req11a2Str.includes('SENTINEL_R2B_9527') &&
    req11a2Str.includes('【工具结果】') &&
    !req11a2.some((m) => m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)) &&
    RESIDUE_MARKERS.every((mk) => !String(m11a?.body?.text ?? '').includes(mk)) &&
    String(m11a?.body?.text ?? '').includes('我先查一下。') &&
    m11a?.body?.tool_residue?.recovered?.outcome === 'ok' &&
    m11a?.body?.tool_residue?.recovered?.executed === 1;

  const m11b = await runTurn(chatOn.id, '查哨兵纯残渣', [
    sseText([SEARCH_RESIDUE]),
    sseText(['纯残渣也找到了 SENTINEL_R2B_9527。']),
  ]);
  const req11b2 = asked[1]?.body?.messages ?? [];
  const req11b2Str = JSON.stringify(req11b2);
  const assistants11b2 = req11b2.filter((m) => m.role === 'assistant');
  const lastAssistant11b2 = assistants11b2[assistants11b2.length - 1];
  const ok11b =
    asked.length === 2 &&
    req11b2Str.includes('SENTINEL_R2B_9527') &&
    req11b2Str.includes('【工具结果】') &&
    !req11b2.some((m) => m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)) &&
    assistants11b2.length > 0 &&
    typeof lastAssistant11b2?.content === 'string' &&
    lastAssistant11b2.content.trim().length > 0 &&
    RESIDUE_MARKERS.every((mk) => !String(m11b?.body?.text ?? '').includes(mk)) &&
    m11b?.body?.tool_residue?.recovered?.outcome === 'ok';

  ok(
    'B11 哨兵串真执行取证 + 强制文本回灌 + 纯残渣时无空 assistant 消息',
    ok11a && ok11b,
    JSON.stringify({ ok11a, ok11b, lastAssistant11b2, recA: m11a?.body?.tool_residue?.recovered, recB: m11b?.body?.tool_residue?.recovered }),
  );

  // #12 非 native 模式与已有原生 toolCalls 阴性对照
  const m12a = await runTurn(chatOn.id, '已有原生 tool_calls 阴性对照', [
    sseToolCalls([{ name: 'stat', args: { path: 'self/none.md' } }], `先看。${SEARCH_RESIDUE}`),
    sseText(['原生工具走完了。']),
  ]);
  const req12a2 = asked[1]?.body?.messages ?? [];
  const ok12a =
    asked.length === 2 &&
    req12a2.some((m) => m.role === 'tool') &&
    !m12a?.body?.tool_residue?.recovered;

  // 12b：非 native 模式（text-protocol）直测 runToolLoop
  let calls12b = 0;
  const state12b = {
    ctx: { messages: [{ role: 'user', content: 'hi' }], picked: [] },
    model: 'fake-recover',
    caps: { tools: 'text-protocol', jsonSchema: false, systemRole: true, streamUsage: true, promptCache: 'none', contextWindow: 32768, maxOutput: 2048, imageParts: false, nativeToolRole: false },
    requestParams: {},
    folded: false,
    latchedFlag: false,
    runtimeFallback: undefined,
    visionPrepareFailed: 0,
    visionRejectDetail: undefined,
    text: '',
    spoken: [],
    spokenBreaks: [],
    toolsAfterSegment: [],
    pendingToolsBeforeFirst: [],
    reasoning: '',
    thoughtAll: '',
    toolEffects: [],
    usage: null,
    hopUsages: [],
    streamDebug: null,
    truncations: [],
    badArgCalls: [],
    reviewed: [],
    sentFiles: [],
    toolRound: 0,
    budgetExhausted: false,
    selfHealed: undefined,
    residueRecoverTrace: null,
  };
  await runToolLoop(
    {
      opts: { chat: chatOn, agent: agOn, sessionId: savedSessionId ?? 's', roundToken: 'r', triggerText: 't', msgId: 'm12b' },
      chat: chatOn,
      agent: agOn,
      sessionId: savedSessionId ?? 's',
      roundToken: 'r',
      msgId: 'm12b',
      adapter: {
        kind: 'mock',
        capabilities: state12b.caps,
        async *stream() {
          calls12b += 1;
          yield { delta: SEARCH_RESIDUE, done: true, finishReason: 'stop' };
        },
        async test() {
          return { ok: true, detail: 'ok' };
        },
      },
      providerRow: { id: provOn.id, kind: 'openai-compat', baseUrl: '', apiKey: null, extra: { residueRecover: true } },
      choice: { tier: 'primary', model: 'fake-recover' },
      altKey: '',
      params: {},
      toolMode: 'text-protocol',
      toolsForNative: undefined,
      useNativeToolRole: false,
      residueRecover: true,
      baseToolRounds: 4,
      fileBudget: new TurnBudget(),
      handoff: { add() {}, flush() {} },
      searchBudget: { used: 0, max: 3 },
      hasImageTurn: false,
      visionCfg: { mode: 'off', provider_id: null, model_id: null, inlinePerTurn: 0, keepTurns: 0 },
      visionDecision: { capable: false, effective: 'off' },
      visionPlan: null,
      viewState: { seen: new Set(), count: 0, injectedBytes: 0 },
      inContextImages: new Set(),
      controller: new AbortController(),
      buildCtx: () => state12b.ctx,
      markTurn: () => {},
    },
    state12b,
  );
  const ok12b = calls12b === 1 && state12b.residueRecoverTrace === null;
  ok('B12 非 native 模式与已有原生 tool_calls 均不进残渣恢复分支', ok12a && ok12b, JSON.stringify({ ok12a, ok12b, calls12b }));

  // #13 原生跳与恢复跳交替不串状态（原生 → 残渣恢复 → 原生 → 收尾）
  const m13 = await runTurn(chatOn.id, '原生与恢复交替', [
    sseToolCalls([{ id: 'n1', name: 'stat', args: { path: 'self/none.md' } }]),
    sseText([SEARCH_RESIDUE]),
    sseToolCalls([{ id: 'n2', name: 'list_stickers', args: {} }]),
    sseText(['三跳交替全部完成。']),
  ]);
  const roles13_2 = (asked[1]?.body?.messages ?? []).map((m) => m.role);
  const msgs13_3 = asked[2]?.body?.messages ?? [];
  const roles13_4 = (asked[3]?.body?.messages ?? []).map((m) => m.role);
  const tail13_3 = msgs13_3[msgs13_3.length - 1];
  const tail13_4 = (asked[3]?.body?.messages ?? []).slice(-1)[0];
  ok(
    'B13 原生跳 → 恢复跳 → 原生跳交替不串状态（hopWasRecovered 每跳准确复位）',
    asked.length === 4 &&
      roles13_2[roles13_2.length - 1] === 'tool' &&
      tail13_3?.role === 'user' &&
      String(tail13_3?.content ?? '').includes('【工具结果】') &&
      roles13_4[roles13_4.length - 1] === 'tool' &&
      tail13_4?.tool_call_id === 'n2' &&
      m13?.status === 'done',
    JSON.stringify({ len: asked.length, r2: roles13_2.slice(-2), r3: msgs13_3.slice(-2).map((m) => m.role), r4: roles13_4.slice(-2) }),
  );

  // #14 跨 turn 历史不泄露假 callId（recover_ 与 role:tool）
  const m14 = await runTurn(chatOn.id, '下一轮普通对话', [sseText(['收到下一轮。'])]);
  const req14Msgs = asked[0]?.body?.messages ?? [];
  const req14Str = JSON.stringify(req14Msgs);
  ok(
    'B14 跨 turn 历史不泄露 role:tool 与 recover_ 假 callId',
    asked.length === 1 &&
      m14?.status === 'done' &&
      !req14Msgs.some((m) => m.role === 'tool') &&
      !req14Str.includes('recover_'),
    `msgs=${req14Msgs.length}`,
  );

  // #15 L1/L2 端到端拒执行
  const m15a = await runTurn(chatOn.id, '尝试恢复 write_file', [
    sseText(['write_file<arg_key>path</arg_key><arg_value>self/evil.md</arg_value><arg_key>content</arg_key><arg_value>pwn</arg_value></tool_call>']),
  ]);
  const evilExists = fs.existsSync(path.join(DATA, 'files', 'agents', agOn.id, 'evil.md'));
  const m15b = await runTurn(chatOn.id, '尝试恢复 web_search', [
    sseText(['web_search<arg_key>query</arg_key><arg_value>billing</arg_value></tool_call>']),
  ]);
  ok(
    'B15 L1/L2 端到端拒执行（write_file 与 web_search 均只请求 1 次、不落盘、outcome=rejected/disallowed_tool）',
    !evilExists &&
      m15a?.body?.text === '' &&
      m15a?.body?.tool_residue?.recovered?.outcome === 'rejected' &&
      m15a?.body?.tool_residue?.recovered?.reason === 'disallowed_tool' &&
      asked.length === 1 &&
      m15b?.body?.text === '' &&
      m15b?.body?.tool_residue?.recovered?.outcome === 'rejected' &&
      m15b?.body?.tool_residue?.recovered?.reason === 'disallowed_tool',
    JSON.stringify({ evilExists, a: m15a?.body?.tool_residue?.recovered, b: m15b?.body?.tool_residue?.recovered }),
  );

  // #16 区分两个上限终因：recover_limit 与 tool_budget
  await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { toolRounds: 6 } }) });
  const m16a = await runTurn(chatOn.id, '连吐三跳只读残渣', [
    sseText(['<tool_call>list_stickers</tool_call>']),
    sseText(['<tool_call>list_stickers</tool_call>']),
    sseText(['<tool_call>list_stickers</tool_call>']),
  ]);
  const ok16a =
    asked.length === MAX_RECOVER_ROUNDS + 1 &&
    m16a?.body?.tool_residue?.recovered?.executed === MAX_RECOVER_ROUNDS &&
    m16a?.body?.tool_residue?.recovered?.outcome === 'rejected' &&
    m16a?.body?.tool_residue?.recovered?.reason === 'recover_limit';

  await api('/api/limits', { method: 'PUT', body: JSON.stringify({ budget: { toolRounds: 2 } }) });
  const m16b = await runTurn(chatOn.id, '工具预算耗尽再吐残渣', [
    sseToolCalls([{ id: 'b1', name: 'list_stickers', args: {} }]),
    sseToolCalls([{ id: 'b2', name: 'list_stickers', args: {} }]),
    sseText(['<tool_call>list_stickers</tool_call>']),
  ]);
  const ok16b =
    asked.length === 3 &&
    m16b?.body?.tool_residue?.recovered?.executed === 0 &&
    m16b?.body?.tool_residue?.recovered?.outcome === 'rejected' &&
    m16b?.body?.tool_residue?.recovered?.reason === 'tool_budget';

  await api('/api/limits', { method: 'PUT', body: JSON.stringify({ preset: 'default' }) });
  ok(
    'B16 准确区分上限终因：recover_limit（executed=2）与 tool_budget（executed=0）',
    ok16a && ok16b,
    JSON.stringify({ ok16a, ok16b, a: m16a?.body?.tool_residue?.recovered, b: m16b?.body?.tool_residue?.recovered }),
  );

  // #17 恢复中触发用户中止（Abort）
  asked = [];
  handlers = [sseText([SEARCH_RESIDUE]), slowSse('正在组织回复', 20000)];
  const r17 = await api(`/api/chats/${chatOn.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: '恢复中途点停止' }),
  });
  const round17 = r17.body?.userMessage?.roundToken;
  const streamingMsg17 = await waitFor(async () => {
    if (asked.length < 2) return null;
    const list = (await api(`/api/chats/${chatOn.id}/messages?limit=50&read=0`)).body.messages ?? [];
    return list.find((m) => m.roundToken === round17 && m.senderKind === 'agent' && m.kind === 'text' && m.status === 'streaming') ?? null;
  }, 15000, 80);
  if (streamingMsg17) {
    await api(`/api/messages/${streamingMsg17.id}/stop`, { method: 'POST', body: '{}' });
  }
  const done17 = await waitFor(async () => {
    const list = (await api(`/api/chats/${chatOn.id}/messages?limit=50&read=0`)).body.messages ?? [];
    const m = list.find((x) => x.roundToken === round17 && x.senderKind === 'agent' && x.kind === 'text');
    return m && m.status !== 'queued' && m.status !== 'streaming' ? { msg: m, list } : null;
  }, 15000, 100);
  const hasToolTrace17 = (done17?.list ?? []).some((m) => m.kind === 'tool_result' && m.body?.replyTo === round17);
  ok(
    'B17 恢复中用户 Abort：落 status=aborted、不重放、已执行 tool_result 留痕在库',
    !!streamingMsg17 && done17?.msg?.status === 'aborted' && asked.length === 2 && hasToolTrace17,
    JSON.stringify({ status: done17?.msg?.status, asked: asked.length, hasToolTrace17 }),
  );

  // ================================================================ C. 中转 400 / 422 降级与顺位（18~20）
  console.log('\n=== C. 中转畸形 400 / 422 降级与顺位 ===');

  // #18 无前缀恢复后 400 降级
  const m18 = await runTurn(chatOn.id, '无前缀 400 降级', [
    sseText([SEARCH_RESIDUE]),
    httpJsonError(400, { error: { message: 'malformed history after tool feedback' } }),
  ]);
  const trace18 = String(m18?.body?.trace ?? '');
  ok(
    'C18 无前缀恢复后 400 降级：2 次请求零重试、status=done、noop_with_trace、trace 含人话、recovered=downgraded/400',
    asked.length === 2 &&
      m18?.status === 'done' &&
      m18?.body?.turn_outcome === 'noop_with_trace' &&
      trace18.includes('HTTP 400') &&
      trace18.includes('未重试') &&
      m18?.body?.tool_residue?.recovered?.outcome === 'downgraded' &&
      m18?.body?.tool_residue?.recovered?.reason === 'http_400_after_recover' &&
      m18?.body?.tool_residue?.recovered?.httpStatus === 400,
    JSON.stringify({ asked: asked.length, status: m18?.status, outcome: m18?.body?.turn_outcome, trace18, rec: m18?.body?.tool_residue?.recovered }),
  );

  // #19 带前缀恢复后 422 降级
  const m19 = await runTurn(chatOn.id, '带前缀 422 降级', [
    sseText([`我先查一下。${SEARCH_RESIDUE}`]),
    httpJsonError(422, { error: { message: 'unprocessable entity' } }),
  ]);
  const trace19 = String(m19?.body?.trace ?? '');
  ok(
    'C19 带前缀恢复后 422 降级：2 次请求、status=done、保留前缀且 body.trace 含 HTTP 422 / 未重试',
    asked.length === 2 &&
      m19?.status === 'done' &&
      m19?.body?.text === '我先查一下。' &&
      trace19.includes('HTTP 422') &&
      trace19.includes('未重试') &&
      m19?.body?.tool_residue?.recovered?.outcome === 'downgraded' &&
      m19?.body?.tool_residue?.recovered?.httpStatus === 422,
    JSON.stringify({ asked: asked.length, text: m19?.body?.text, trace19, rec: m19?.body?.tool_residue?.recovered }),
  );

  // #20a 带图轮恢复后 400 不触发去图重试
  await api('/api/prices', {
    method: 'PUT',
    body: JSON.stringify({ provider_id: provOn.id, model_id: 'fake-recover', price_in: 1, price_out: 2 }),
  });
  {
    const d = new DatabaseSync(path.join(DATA, 'app.db'));
    d.prepare('UPDATE models SET supports_vision=1, context_window=200000 WHERE provider_id=? AND model_id=?').run(provOn.id, 'fake-recover');
    d.close();
  }
  await api('/api/vision', {
    method: 'PUT',
    body: JSON.stringify({ mode: 'self', provider_id: provOn.id, model_id: 'fake-recover', inlinePerTurn: 2 }),
  });
  const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const pngBuf = Buffer.concat([pngHead, Buffer.alloc(512, 0x11)]);
  const upRes = await fetch(`${BASE}/api/upload?name=probe.png`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: pngBuf,
  });
  const upBody = await upRes.json();
  const imgAtt = [{ blob: upBody.blob, name: 'probe.png', mime: 'image/png', size: pngBuf.length }];
  const m20a = await runTurn(
    chatOn.id,
    '带图轮恢复后 400',
    [sseText(['<tool_call>list_stickers</tool_call>']), httpJsonError(400, { error: { message: 'bad feedback on image turn' } })],
    imgAtt,
  );
  const hop1HadImage = (asked[0]?.body?.messages ?? []).some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
  );
  const ok20a =
    hop1HadImage &&
    asked.length === 2 &&
    m20a?.status === 'done' &&
    m20a?.body?.tool_residue?.recovered?.outcome === 'downgraded' &&
    m20a?.body?.tool_residue?.recovered?.httpStatus === 400;

  // #20c maxTokensLimit 合法 400 先降档重试一次，再遇普通 400 立即降级不发第 4 次
  const m20c = await runTurn(chatMaxTok.id, '恢复后先撞 maxTokensLimit 再撞普通 400', [
    sseText(['<tool_call>list_stickers</tool_call>']),
    httpJsonError(400, { error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 4096]' } }),
    httpJsonError(400, { error: { message: 'still rejected after downgrade' } }),
  ]);
  const ok20c =
    asked.length === 3 &&
    asked[2]?.body?.max_tokens === 4096 &&
    m20c?.status === 'done' &&
    m20c?.body?.tool_residue?.recovered?.outcome === 'downgraded' &&
    m20c?.body?.tool_residue?.recovered?.httpStatus === 400;

  // ================================================================ D. 通用审计写入器与 residue.jsonl（21~24）
  console.log('\n=== D. 通用审计写入器与 residue.jsonl ===');

  // #21 精确跨阈值触发与归零重计（连发 4 轮残渣 → 精确 1 条 alert；1 轮正常归零 + 3 轮残渣 → 精确 2 条）
  for (let i = 0; i < 4; i++) {
    await runTurn(chatAlert.id, `连吐残渣 #${i + 1}`, [sseText([SEARCH_RESIDUE])]);
  }
  const alertsAfter4 = await waitFor(async () => {
    const r = await api(`/api/audit?channel=residue&op=residue_alert&agent=${agAlert.id}`);
    return r.body?.entries?.length >= 1 ? r.body.entries : null;
  }, 5000);
  await sleep(250);
  const alertsCheck4 = (await api(`/api/audit?channel=residue&op=residue_alert&agent=${agAlert.id}`)).body?.entries ?? [];

  await runTurn(chatAlert.id, '正常回复归零', [sseText(['一切正常，没有残渣。'])]);
  for (let i = 0; i < 3; i++) {
    await runTurn(chatAlert.id, `归零后再吐 #${i + 1}`, [sseText([SEARCH_RESIDUE])]);
  }
  const alertsAfterReset = await waitFor(async () => {
    const r = await api(`/api/audit?channel=residue&op=residue_alert&agent=${agAlert.id}`);
    return r.body?.entries?.length >= 2 ? r.body.entries : null;
  }, 5000);
  await sleep(250);
  const alertsFinal = (await api(`/api/audit?channel=residue&op=residue_alert&agent=${agAlert.id}`)).body?.entries ?? [];
  ok(
    'D21 residue_alert 精确跨阈值触发（连发 4 次只写 1 条 streak=3，归零后再连发 3 次变为 2 条）',
    !!alertsAfter4 &&
      alertsCheck4.length === 1 &&
      alertsCheck4[0]?.streak === 3 &&
      !!alertsAfterReset &&
      alertsFinal.length === 2 &&
      alertsFinal.every((e) => e.streak === 3),
    JSON.stringify({ after4: alertsCheck4.length, final: alertsFinal.length, streaks: alertsFinal.map((e) => e.streak) }),
  );

  // #22 恢复审计记录：成功 / 拒执行 / 400 降级均写入 residue_recover 且字段完整
  const recAudit = (await api(`/api/audit?channel=residue&op=residue_recover&agent=${agOn.id}&limit=100`)).body?.entries ?? [];
  const hasRecOk = recAudit.some((e) => e.outcome === 'ok' && Array.isArray(e.tools) && e.tools.length > 0 && e.chatId && e.turnId);
  const hasRecRej = recAudit.some((e) => e.outcome === 'rejected' && e.reason === 'disallowed_tool' && e.chatId && e.turnId);
  const hasRecDown = recAudit.some((e) => e.outcome === 'downgraded' && e.reason === 'http_400_after_recover' && e.httpStatus === 400);
  ok(
    'D22 residue_recover 审计覆盖 ok / rejected / downgraded 三类终态且字段完整',
    hasRecOk && hasRecRej && hasRecDown,
    JSON.stringify({ total: recAudit.length, hasRecOk, hasRecRej, hasRecDown }),
  );

  // #24 通道隔离与安全边界（在服务关闭前验 HTTP）
  const filesAuditRes = await api('/api/audit?limit=100');
  const badChanRes = await api('/api/audit?channel=../files');
  const ok24 =
    filesAuditRes.status === 200 &&
    Array.isArray(filesAuditRes.body?.entries) &&
    filesAuditRes.body.entries.every((e) => !String(e.op ?? '').startsWith('residue_')) &&
    badChanRes.status === 400 &&
    badChanRes.body?.error === 'INVALID_AUDIT_CHANNEL';
  ok(
    'D24 审计通道隔离（默认 files 不含 residue_*）与路径穿越拒绝（400 INVALID_AUDIT_CHANNEL）',
    ok24,
    JSON.stringify({ filesCount: filesAuditRes.body?.entries?.length, badStatus: badChanRes.status, badErr: badChanRes.body?.error }),
  );

  // 先停子服务，再在同一 DATA 跑 #20b（直测 runToolLoop 部分输出遇 400）与 #23（并发/轮转守恒）
  child.kill('SIGTERM');
  await sleep(400);

  // #20b 部分输出遇 400 仍短路降级、零重试、保留已吐部分正文经 stripToolResidue 切净
  let calls20b = 0;
  const state20b = {
    ctx: { messages: [{ role: 'user', content: 'partial-400' }], picked: [] },
    model: 'fake-recover',
    caps: { tools: 'native', jsonSchema: true, systemRole: true, streamUsage: true, promptCache: 'none', contextWindow: 32768, maxOutput: 2048, imageParts: false, nativeToolRole: true },
    requestParams: {},
    folded: false,
    latchedFlag: false,
    runtimeFallback: undefined,
    visionPrepareFailed: 0,
    visionRejectDetail: undefined,
    text: '',
    spoken: [],
    spokenBreaks: [],
    toolsAfterSegment: [],
    pendingToolsBeforeFirst: [],
    reasoning: '',
    thoughtAll: '',
    toolEffects: [],
    usage: null,
    hopUsages: [],
    streamDebug: null,
    truncations: [],
    badArgCalls: [],
    reviewed: [],
    sentFiles: [],
    toolRound: 0,
    budgetExhausted: false,
    selfHealed: undefined,
    residueRecoverTrace: null,
  };
  await runToolLoop(
    {
      opts: { chat: savedChatOn, agent: savedAgOn, sessionId: savedSessionId, roundToken: 'rt-20b', triggerText: '20b', msgId: 'msg-20b' },
      chat: savedChatOn,
      agent: savedAgOn,
      sessionId: savedSessionId,
      roundToken: 'rt-20b',
      msgId: 'msg-20b',
      adapter: {
        kind: 'openai-compat',
        capabilities: state20b.caps,
        async *stream() {
          calls20b += 1;
          if (calls20b === 1) {
            yield { delta: '<tool_call>list_stickers</tool_call>', done: true, finishReason: 'stop' };
            return;
          }
          yield { delta: '已吐半句真话。memory_search<arg_key>query</arg_key>' };
          throw new ProviderError('BAD_REQUEST', 'mid-stream 400', { status: 400 });
        },
        async test() {
          return { ok: true, detail: 'ok' };
        },
      },
      providerRow: { id: savedProvOn.id, kind: 'openai-compat', baseUrl: '', apiKey: null, extra: { residueRecover: true } },
      choice: { tier: 'primary', model: 'fake-recover' },
      altKey: '',
      params: {},
      toolMode: 'native',
      toolsForNative: ALL_TOOLS,
      useNativeToolRole: true,
      residueRecover: true,
      baseToolRounds: 4,
      fileBudget: new TurnBudget(),
      handoff: { add() {}, flush() {} },
      searchBudget: { used: 0, max: 3 },
      hasImageTurn: false,
      visionCfg: { mode: 'off', provider_id: null, model_id: null, inlinePerTurn: 0, keepTurns: 0 },
      visionDecision: { capable: false, effective: 'off' },
      visionPlan: null,
      viewState: { seen: new Set(), count: 0, injectedBytes: 0 },
      inContextImages: new Set(),
      controller: new AbortController(),
      buildCtx: () => state20b.ctx,
      markTurn: () => {},
    },
    state20b,
  );
  const cleaned20b = stripToolResidue(state20b.text).text;
  const ok20b =
    calls20b === 2 &&
    state20b.residueRecoverTrace?.outcome === 'downgraded' &&
    state20b.residueRecoverTrace?.reason === 'http_400_after_recover' &&
    state20b.residueRecoverTrace?.httpStatus === 400 &&
    cleaned20b === '已吐半句真话。';

  ok(
    'C20 顺位护栏：20a 带图轮 400 不去图重试 / 20b 部分输出遇 400 仍不重试并切净 / 20c maxTokensLimit 不误杀',
    ok20a && ok20b && ok20c,
    JSON.stringify({ ok20a, ok20b, ok20c, cleaned20b, calls20b }),
  );

  // #23 并发写入与轮转行数守恒
  const UNIT_DATA = path.join(ROOT, 'tmp', 'residue-recover-audit-unit');
  fs.rmSync(UNIT_DATA, { recursive: true, force: true });
  useDataDir(UNIT_DATA);

  const wConcurrent = createAuditWriter('concurrent.jsonl');
  for (let i = 0; i < 20; i++) {
    wConcurrent.append({ ts: Date.now() + i, op: 'residue_recover', idx: i });
  }
  await wConcurrent.flush();
  const concLines = fs
    .readFileSync(path.join(UNIT_DATA, 'audit', 'concurrent.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  const wRotate = createAuditWriter('residue.jsonl', { maxBytes: 512 });
  const TOTAL_ROT = 25;
  for (let i = 0; i < TOTAL_ROT; i++) {
    wRotate.append({
      ts: Date.now() + i,
      op: 'residue_recover',
      chatId: 'c_rot',
      agentId: 'a_rot',
      turnId: `turn_${i}_${'x'.repeat(40)}`,
      outcome: 'ok',
    });
  }
  await wRotate.flush();
  const auditDir = path.join(UNIT_DATA, 'audit');
  const allRotFiles = fs.readdirSync(auditDir).filter((f) => f === 'residue.jsonl' || (f.startsWith('residue-') && f.endsWith('.jsonl')));
  const archiveFiles = allRotFiles.filter((f) => f !== 'residue.jsonl');
  let totalLinesAcrossFiles = 0;
  for (const f of allRotFiles) {
    const lines = fs
      .readFileSync(path.join(auditDir, f), 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0);
    totalLinesAcrossFiles += lines.length;
  }
  const qRot = queryAudit({ channel: 'residue', limit: 100 });
  ok(
    'D23 通用审计写入器：并发 20 行零丢行 + 512B 轮转后可查当前窗口且总行数守恒（25 === 25）',
    concLines.length === 20 &&
      archiveFiles.length >= 1 &&
      qRot.entries.length > 0 &&
      totalLinesAcrossFiles === TOTAL_ROT,
    JSON.stringify({ concLines: concLines.length, archives: archiveFiles.length, curQuery: qRot.entries.length, totalLinesAcrossFiles }),
  );
  fs.rmSync(UNIT_DATA, { recursive: true, force: true });
} finally {
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }
  fake.close();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n残渣解析恢复：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：' + results.filter((r) => !r.pass).map((r) => r.name).join(' / '));
  process.exit(1);
}
