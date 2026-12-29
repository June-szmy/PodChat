// v1.20.3 多跳工具循环防抽风独立验收套件（accept-tool-loop-guard）
//
// 严格覆盖 PLAN-20261229-tool-loop-runaway-fix.md v3 §5.2 全部 24 项硬断言：
//   A (4) : 纯函数守卫、归一化、同参签名与 400/422 分类器 + 投影不可变性
//   B (4) : 端到端熔断、零副作用拦截、阴性对照与规则 B 切段自洽
//   C (2) : 终态重复正文去重与前端 splitByBreaks 切段契约
//   D (7) : toolChoice: 'none' 四家协议映射、瞬态标志与防偷调硬闸
//   E (7) : openai-compat 同轮 reasoning_content 双上限回传、隔离与精准 400 降级
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-tool-loop-guard.mjs

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'accept-tool-loop-guard');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

// 动态导入服务端与前端纯函数模块（务必在 useDataDir + assertIsolated 之后）
const { ensureDirs, dataDir } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const {
  insertProvider,
  insertAgent,
  insertChat,
  activeSession,
  appendMessage,
  getMessage,
} = await import('../apps/server/src/core/repo.ts');
const { runTurn } = await import('../apps/server/src/core/turn.ts');
const { runToolLoop } = await import('../apps/server/src/core/turn/tool-loop.ts');
const { REASONING_KEEP_CHARS } = await import('../apps/server/src/core/turn/types.ts');
const { currentBrakeEpoch } = await import('../apps/server/src/core/brake-control.ts');
const { TurnBudget, writeFileOp } = await import('../apps/server/src/core/files.ts');
const { MEMORY_TOOLS } = await import('../apps/server/src/core/tools.ts');
const { FILE_TOOLS } = await import('../apps/server/src/core/filetools.ts');
const { resetOutboundAgents } = await import('../apps/server/src/core/outbound.ts');
const {
  normalizeSpokenForLoop,
  isAdjacentRepeatSpoken,
  canonicalToolSignature,
  projectMessagesForHop,
  isContextLengthError,
  isToolChoiceRejectError,
  isReasoningReplayRejectError,
  isGenericSchemaRejectError,
  decide400Downgrade,
  LOOP_REPEAT_TEXT_MIN_CHARS,
  LOOP_FINAL_DEDUP_MIN_CHARS,
  REPEAT_TOOL_CALL_LIMIT,
  HOP_REASONING_REPLAY_MAX_CHARS,
  TURN_REASONING_REPLAY_BUDGET_CHARS,
} = await import('../apps/server/src/core/loop-guard.ts');
const { OpenAiCompatAdapter } = await import('../apps/server/src/providers/openai.ts');
const { buildAnthropicBody } = await import('../apps/server/src/providers/anthropic.ts');
const { buildGeminiBody } = await import('../apps/server/src/providers/gemini.ts');
const { OllamaAdapter } = await import('../apps/server/src/providers/ollama.ts');
const { ProviderError } = await import('../apps/server/src/providers/types.ts');
const { splitByBreaks } = await import('../apps/web/src/lib/spoken.ts');

const results = [];
function check(id, title, cond, detail = '') {
  const pass = Boolean(cond);
  results.push({ id, title, pass, detail });
  if (pass) {
    console.log(`  ✓ ${id} ${title}`);
  } else {
    console.log(`  ✗ ${id} ${title}${detail ? ` — ${String(detail).slice(0, 320)}` : ''}`);
  }
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ================================================================ 假 HTTP 端点（OpenAI Compat + Ollama）
const FAKE_OPENAI_PORT = await freePort(14910);
const FAKE_OLLAMA_PORT = await freePort(14911);
const FAKE_OPENAI_BASE = `http://127.0.0.1:${FAKE_OPENAI_PORT}/v1`;
const FAKE_OLLAMA_BASE = `http://127.0.0.1:${FAKE_OLLAMA_PORT}`;

let openaiRequests = [];
let openaiHandlers = [];

function sseEvent(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function sseReply({ text = '', reasoning = '', reasoningField = 'reasoning_content', toolCalls = [], finishReason } = {}) {
  return (_body, _req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (reasoning) {
      sseEvent(res, { choices: [{ delta: { [reasoningField]: reasoning } }] });
    }
    if (text) {
      sseEvent(res, { choices: [{ delta: { content: text } }] });
    }
    if (toolCalls.length > 0) {
      toolCalls.forEach((c, idx) => {
        sseEvent(res, {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: c.id ?? `call_${Date.now()}_${idx}`,
                    type: 'function',
                    function: {
                      name: c.name,
                      arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}),
                    },
                  },
                ],
              },
            },
          ],
        });
      });
    }
    const fin = finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');
    sseEvent(res, { choices: [{ delta: {}, finish_reason: fin }] });
    sseEvent(res, { choices: [], usage: { prompt_tokens: 40, completion_tokens: 25 } });
    res.write('data: [DONE]\n\n');
    res.end();
  };
}

function httpError(status, message) {
  return (_body, _req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message } }));
  };
}

const fakeOpenAi = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
    openaiRequests.push({ url: req.url, body });
    const h = openaiHandlers.shift();
    if (!h) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unexpected extra request in fakeOpenAi' } }));
      return;
    }
    h(body, req, res);
  });
});

let ollamaRequests = [];
const fakeOllama = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
    ollamaRequests.push({ url: req.url, body });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ message: { content: 'ollama-ok' }, done: true, prompt_eval_count: 10, eval_count: 5 }) + '\n');
    res.end();
  });
});

await new Promise((r) => fakeOpenAi.listen(FAKE_OPENAI_PORT, '127.0.0.1', r));
await new Promise((r) => fakeOllama.listen(FAKE_OLLAMA_PORT, '127.0.0.1', r));

const ALL_TOOLS = [...MEMORY_TOOLS, ...FILE_TOOLS.filter((t) => t.name !== 'view_image')];

let roundCounter = 0;
function nextRoundToken(tag) {
  roundCounter += 1;
  return `rt_${tag}_${roundCounter}_${Date.now()}`;
}

function countToolResultCalls(chatId, roundToken, toolName) {
  const rows = getDb()
    .prepare(`SELECT body_json FROM messages WHERE chat_id = ? AND kind = 'tool_result'`)
    .all(chatId);
  let count = 0;
  for (const r of rows) {
    try {
      const b = JSON.parse(r.body_json);
      if (b.replyTo !== roundToken) continue;
      for (const item of b.toolResult ?? []) {
        if (!toolName || item.name === toolName) count += 1;
      }
    } catch {
      /* ignore */
    }
  }
  return count;
}

function agentSelfFile(agentId, rel) {
  return path.join(dataDir(), 'files', 'agents', agentId, rel);
}

try {
  ensureDirs();
  migrate();
  await setPassphrase('loop-guard-accept-pass');

  const prov = insertProvider({
    label: '假 OpenAI 守卫端',
    kind: 'openai-compat',
    base_url: FAKE_OPENAI_BASE,
    api_key_enc: null,
    key_dek_enc: null,
    extra_json: JSON.stringify({ nativeToolRole: true }),
  });

  const agent = insertAgent({
    name: '守卫探针',
    handle: uniqueHandle('lg'),
    persona: '你是多跳工具循环守卫测试助手。',
    provider_id: prov.id,
    model_id: 'fake-guard-model',
  });

  const chat = insertChat({
    kind: 'dm',
    title: '守卫单聊',
    members: [agent.id],
    rules: {
      gate_mode: 'off',
      agent_can_pass: false,
      auto_continue: false,
      cooldown_seconds: 0,
    },
  });
  const session = activeSession(chat.id);

  // 预置受保护文件与分页文件
  writeFileOp(agent.id, 'self/keep-me.md', '原始保留内容第一行\n第二行\n第三行\n');
  const pagedLines = Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 行测试数据`).join('\n');
  writeFileOp(agent.id, 'self/paged.md', pagedLines);

  async function execTurn(tag, triggerText, handlers, { maxToolRounds = 6 } = {}) {
    openaiRequests = [];
    openaiHandlers = [...handlers];
    const rt = nextRoundToken(tag);
    const userMsg = appendMessage({
      chatId: chat.id,
      sessionId: session.id,
      senderKind: 'user',
      senderId: null,
      kind: 'text',
      status: 'done',
      roundToken: rt,
      body: { text: triggerText },
    });
    const placeholder = appendMessage({
      chatId: chat.id,
      sessionId: session.id,
      senderKind: 'agent',
      senderId: agent.id,
      kind: 'text',
      status: 'queued',
      roundToken: rt,
      body: { text: '' },
    });
    const res = await runTurn({
      chat,
      agent,
      sessionId: session.id,
      roundToken: rt,
      triggerText,
      triggerMessageId: userMsg.id,
      msgId: placeholder.id,
      brakeEpoch: currentBrakeEpoch(chat.id),
      maxToolRounds,
    });
    const msg = getMessage(placeholder.id);
    return { res, msg, roundToken: rt, requests: [...openaiRequests] };
  }

  async function execDirectLoop(tag, initialMessages, handlers, { baseToolRounds = 4, initialToolRound = 0 } = {}) {
    openaiRequests = [];
    openaiHandlers = [...handlers];
    const adapter = new OpenAiCompatAdapter();
    const rt = nextRoundToken(tag);
    const msgId = `direct_${rt}`;
    const state = {
      ctx: { messages: initialMessages, picked: [] },
      model: 'fake-guard-model',
      caps: { ...adapter.capabilities },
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
      generatedImages: [],
      chatLeases: [],
      toolRound: initialToolRound,
      budgetExhausted: false,
      selfHealed: undefined,
      residueRecoverTrace: null,
      loopGuard: undefined,
    };
    const deps = {
      opts: {
        chat,
        agent,
        sessionId: session.id,
        roundToken: rt,
        triggerText: tag,
        msgId,
        brakeEpoch: currentBrakeEpoch(chat.id),
      },
      chat,
      agent,
      sessionId: session.id,
      roundToken: rt,
      msgId,
      adapter,
      providerRow: {
        id: prov.id,
        kind: 'openai-compat',
        baseUrl: FAKE_OPENAI_BASE,
        apiKey: 'sk-test-guard',
        extra: { nativeToolRole: true },
      },
      choice: { tier: 'primary', model: 'fake-guard-model' },
      altKey: '',
      params: {},
      toolMode: 'native',
      toolsForNative: ALL_TOOLS,
      useNativeToolRole: true,
      baseToolRounds,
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
      buildCtx: () => state.ctx,
      markTurn: () => {},
    };
    let caught = null;
    try {
      await runToolLoop(deps, state);
    } catch (e) {
      caught = e;
    }
    return { state, caught, roundToken: rt, requests: [...openaiRequests] };
  }

  console.log('\n=== A 组：纯函数守卫、归一化与 400 分类器（4 项）===');

  // A1
  {
    const n1 = normalizeSpokenForLoop('  第一行\r\n   第二行   。  ');
    const n2 = normalizeSpokenForLoop('第一行 第二行。');
    const n3 = normalizeSpokenForLoop('我先查一下\r\n  ！');
    const short1 = isAdjacentRepeatSpoken('我先查一下', ['我先查一下']);
    const short2 = isAdjacentRepeatSpoken('好的，我再看看', ['好的，我再看看']);
    check(
      'A1',
      'normalizeSpokenForLoop 空白归一化与 <24 字短过渡语不触发判重',
      n1 === n2 && n3 === '我先查一下！' && !short1 && !short2 && LOOP_REPEAT_TEXT_MIN_CHARS === 24,
      JSON.stringify({ n1, n2, n3, short1, short2 }),
    );
  }

  // A2
  {
    const longA = '我已经仔细核对了全部记录， 确认当前配置一切正常，没有任何异常或遗漏需要额外处理。';
    const longB = '另外我也复查了备份目录里的历史快照，最近三天的时间戳与校验和都完全一致没有偏差。';
    const adjHit = isAdjacentRepeatSpoken(`  ${longA.replace(' ', '\r\n   ').replace('。', '   。')}  `, [longA]);
    const crossMiss = isAdjacentRepeatSpoken(longA, [longA, longB]);
    const afterEmptyHit = isAdjacentRepeatSpoken(longA, [longA]);
    const emptySpoken = isAdjacentRepeatSpoken(longA, []);
    check(
      'A2',
      '紧邻上一段匹配边界（>=24 字命中、跨段复用返回 false、无正文跳不入 spoken）',
      longA.length >= 24 && longB.length >= 24 && adjHit === true && crossMiss === false && afterEmptyHit === true && emptySpoken === false,
      JSON.stringify({ lenA: longA.length, adjHit, crossMiss, afterEmptyHit, emptySpoken }),
    );
  }

  // A3
  {
    const sig1 = canonicalToolSignature([
      { name: 'read_file', args: { a: 1, b: 2, nested: { x: true, y: 'k' } }, argsOk: true },
      { name: 'memory_search', args: { query: 'hi', limit: 5 }, argsOk: true },
    ]);
    const sig2 = canonicalToolSignature([
      { name: 'memory_search', args: { limit: 5, query: 'hi' }, argsOk: true },
      { name: 'read_file', args: { nested: { y: 'k', x: true }, b: 2, a: 1 }, argsOk: true },
    ]);
    const sigOff0 = canonicalToolSignature([{ name: 'read_file', args: { path: 'self/a.md', offset: 0 }, argsOk: true }]);
    const sigOff100 = canonicalToolSignature([{ name: 'read_file', args: { path: 'self/a.md', offset: 100 }, argsOk: true }]);
    const sigBad = canonicalToolSignature([{ name: 'read_file', args: {}, argsOk: false }]);
    const sigEmpty = canonicalToolSignature([]);
    check(
      'A3',
      'canonicalToolSignature 键序/并行顺序稳定、异参不同、argsOk:false 返回 null',
      sig1 !== null && sig1 === sig2 && sigOff0 !== sigOff100 && sigBad === null && sigEmpty === null,
      JSON.stringify({ same: sig1 === sig2, diff: sigOff0 !== sigOff100, sigBad, sigEmpty }),
    );
  }

  // A4
  {
    const ctxErrors = [
      'context_length_exceeded: 131072',
      'maximum context length is 65536 tokens',
      'request has too many tokens',
      'prompt is too long for this model',
    ];
    const allCtxSafe = ctxErrors.every((errText) => {
      const dec = decide400Downgrade({
        errText,
        reasoningReplayDisabled: false,
        toolChoiceNoneDisabled: false,
        hopSentReasoning: true,
        sentToolChoiceNone: true,
      });
      return (
        isContextLengthError(errText) &&
        !isToolChoiceRejectError(errText) &&
        !isReasoningReplayRejectError(errText) &&
        !isGenericSchemaRejectError(errText) &&
        !dec.flipReason &&
        !dec.flipTool
      );
    });
    const unkReasonErr = "Unknown field 'reasoning_content'";
    const decReasonOnly = decide400Downgrade({
      errText: unkReasonErr,
      reasoningReplayDisabled: false,
      toolChoiceNoneDisabled: false,
      hopSentReasoning: true,
      sentToolChoiceNone: true,
    });
    const decExtraForbidden = decide400Downgrade({
      errText: '422 extra_forbidden',
      reasoningReplayDisabled: false,
      toolChoiceNoneDisabled: false,
      hopSentReasoning: true,
      sentToolChoiceNone: true,
    });
    const m0 = Object.freeze({ role: 'user', content: 'hi' });
    const m1 = Object.freeze({ role: 'assistant', content: '', reasoningContent: '思考内容不可变' });
    const frozenMsgs = Object.freeze([m0, m1]);
    const sameRef = projectMessagesForHop(frozenMsgs, false) === frozenMsgs;
    const projected = projectMessagesForHop(frozenMsgs, true);
    const strippedOk =
      projected !== frozenMsgs &&
      projected[0] === m0 &&
      projected[1] !== m1 &&
      !('reasoningContent' in projected[1]) &&
      m1.reasoningContent === '思考内容不可变';
    check(
      'A4',
      '400 分类器正交性（超长豁免/精准单剥/通用双剥）与 projectMessagesForHop 不可变性',
      allCtxSafe &&
        isReasoningReplayRejectError(unkReasonErr) &&
        decReasonOnly.flipReason === true &&
        decReasonOnly.flipTool === false &&
        decExtraForbidden.flipReason === true &&
        decExtraForbidden.flipTool === true &&
        sameRef &&
        strippedOk,
      JSON.stringify({ allCtxSafe, decReasonOnly, decExtraForbidden, sameRef, strippedOk }),
    );
  }

  console.log('\n=== B 组：端到端熔断、零副作用拦截与规则 B 切段自洽（4 项）===');

  // B1: 复现小咪事故流
  {
    const CONCLUSION_48 =
      '我已经核对完这份文档的全部重点，结论非常明确：当前方案可以直接落地，不需要再做额外改动或重复检查了。';
    const forbiddenCreatePath = agentSelfFile(agent.id, 'should-not-exist-b1.md');
    const keepMePath = agentSelfFile(agent.id, 'keep-me.md');
    const keepBefore = fs.readFileSync(keepMePath, 'utf8');
    fs.rmSync(forbiddenCreatePath, { force: true });

    const { msg, requests } = await execTurn('b1', '复现小咪事故流', [
      sseReply({ toolCalls: [{ id: 'b1_c1', name: 'read_file', args: { path: 'self/keep-me.md' } }] }),
      sseReply({
        text: CONCLUSION_48,
        toolCalls: [{ id: 'b1_c2', name: 'memory_insert', args: { text: 'B1 正常写入的记忆', importance: 3 } }],
      }),
      sseReply({
        text: CONCLUSION_48,
        toolCalls: [
          { id: 'b1_c3', name: 'write_file', args: { path: 'self/should-not-exist-b1.md', content: '不应被写入' } },
          { id: 'b1_c4', name: 'delete_file', args: { path: 'self/keep-me.md' } },
        ],
      }),
    ]);

    const blocked = msg?.body?.loop_guard?.blocked_tools ?? [];
    const okB1 =
      requests.length === 3 &&
      !fs.existsSync(forbiddenCreatePath) &&
      fs.existsSync(keepMePath) &&
      fs.readFileSync(keepMePath, 'utf8') === keepBefore &&
      msg?.body?.text === CONCLUSION_48 &&
      msg?.body?.loop_guard?.reason === 'repeat_spoken_with_tools' &&
      blocked.includes('write_file') &&
      blocked.includes('delete_file');
    check(
      'B1',
      '复现小咪事故流：第 3 跳执行前零副作用熔断、正文仅 1 遍、loop_guard 留痕完整',
      okB1,
      JSON.stringify({
        reqs: requests.length,
        created: fs.existsSync(forbiddenCreatePath),
        kept: fs.existsSync(keepMePath),
        textLen: msg?.body?.text?.length,
        guard: msg?.body?.loop_guard,
      }),
    );
  }

  // B2: 无正文连续 3 跳同参 memory_search -> 自动触发第 4 跳 tool_choice: 'none' 收尾
  {
    const FINAL_B2 = '根据前两次检索结果，目前记忆库里没有匹配 foo 的记录。';
    const { msg, roundToken, requests } = await execTurn('b2', '连续同参搜索无正文', [
      sseReply({ toolCalls: [{ id: 'b2_c1', name: 'memory_search', args: { query: 'foo' } }] }),
      sseReply({ toolCalls: [{ id: 'b2_c2', name: 'memory_search', args: { query: 'foo' } }] }),
      sseReply({ toolCalls: [{ id: 'b2_c3', name: 'memory_search', args: { query: 'foo' } }] }),
      sseReply({ text: FINAL_B2 }),
    ]);

    const execCount = countToolResultCalls(chat.id, roundToken, 'memory_search');
    const okB2 =
      requests.length === 4 &&
      execCount === 2 &&
      msg?.body?.loop_guard?.reason === 'repeat_identical_tool_calls' &&
      msg?.body?.loop_guard?.repeat_count === REPEAT_TOOL_CALL_LIMIT &&
      requests[3]?.body?.tool_choice === 'none' &&
      msg?.body?.text === FINAL_B2;
    check(
      'B2',
      '无正文连续 3 跳同参 memory_search：实际仅执行 2 次、第 4 跳带 tool_choice=none 收尾',
      okB2,
      JSON.stringify({
        reqs: requests.length,
        execCount,
        req4ToolChoice: requests[3]?.body?.tool_choice,
        guard: msg?.body?.loop_guard,
        text: msg?.body?.text,
      }),
    );
  }

  // B3: 阴性对照——连续 4 跳不同 offset 翻页读文，全部放行
  {
    const FINAL_B3 = '四段分页内容已全部读完，数据完整无缺。';
    const { msg, roundToken, requests } = await execTurn(
      'b3',
      '分页读完整个文件',
      [
        sseReply({ toolCalls: [{ id: 'b3_c1', name: 'read_file', args: { path: 'self/paged.md', offset: 1, limit: 5 } }] }),
        sseReply({ toolCalls: [{ id: 'b3_c2', name: 'read_file', args: { path: 'self/paged.md', offset: 6, limit: 5 } }] }),
        sseReply({ toolCalls: [{ id: 'b3_c3', name: 'read_file', args: { path: 'self/paged.md', offset: 11, limit: 5 } }] }),
        sseReply({ toolCalls: [{ id: 'b3_c4', name: 'read_file', args: { path: 'self/paged.md', offset: 16, limit: 5 } }] }),
        sseReply({ text: FINAL_B3 }),
      ],
      { maxToolRounds: 6 },
    );

    const execCount = countToolResultCalls(chat.id, roundToken, 'read_file');
    check(
      'B3',
      '阴性对照：连续 4 跳不同 offset 翻页 read_file 全部放行、第 5 跳正常收口、无 loop_guard',
      requests.length === 5 && execCount === 4 && msg?.body?.loop_guard === undefined && msg?.body?.text === FINAL_B3,
      JSON.stringify({ reqs: requests.length, execCount, guard: msg?.body?.loop_guard }),
    );
  }

  // B4: 规则 B 提前 break 切段对齐与去重（子场景一 + 子场景二）
  {
    // 子场景一：带新正文提前 break
    const s1 = '第一跳先查一遍基础信息。';
    const s2 = '第二跳再复核一次明细条目。';
    const s3 = '第三跳整理出全新结论，直接给出最终答复。';
    const r1 = await execTurn('b4_new', '规则B带新正文提前收口', [
      sseReply({ text: s1, toolCalls: [{ id: 'b4n_1', name: 'memory_search', args: { query: 'b4_new' } }] }),
      sseReply({ text: s2, toolCalls: [{ id: 'b4n_2', name: 'memory_search', args: { query: 'b4_new' } }] }),
      sseReply({ text: s3, toolCalls: [{ id: 'b4n_3', name: 'memory_search', args: { query: 'b4_new' } }] }),
    ]);
    const split1 = splitByBreaks(r1.msg?.body?.text ?? '', r1.msg?.body?.spoken_breaks);
    const okSub1 =
      r1.requests.length === 3 &&
      r1.msg?.body?.loop_guard?.reason === 'repeat_identical_tool_calls' &&
      r1.msg?.body?.text === `${s1}\n\n${s2}\n\n${s3}` &&
      r1.msg?.body?.spoken_breaks?.length === 2 &&
      r1.msg?.body?.tools_after_segment?.length === 2 &&
      deepEqual(split1.parts, [s1, s2, s3]) &&
      split1.cuts === 2;

    // 子场景二：带重复正文提前 break（>=8 且 <24 字，专走规则 B 而非规则 A）
    const d1 = '第一段初步核对完成。';
    const d2 = '第二段复核结果已确认。'; // 11 字，满足 8 <= len < 24
    const r2 = await execTurn('b4_dup', '规则B带重复正文去重', [
      sseReply({ text: d1, toolCalls: [{ id: 'b4d_1', name: 'memory_search', args: { query: 'b4_dup' } }] }),
      sseReply({ text: d2, toolCalls: [{ id: 'b4d_2', name: 'memory_search', args: { query: 'b4_dup' } }] }),
      sseReply({ text: d2, toolCalls: [{ id: 'b4d_3', name: 'memory_search', args: { query: 'b4_dup' } }] }),
    ]);
    const breaks2 = r2.msg?.body?.spoken_breaks ?? [];
    const text2 = r2.msg?.body?.text ?? '';
    const split2 = splitByBreaks(text2, breaks2);
    const okSub2 =
      d2.length >= LOOP_FINAL_DEDUP_MIN_CHARS &&
      d2.length < LOOP_REPEAT_TEXT_MIN_CHARS &&
      r2.requests.length === 3 &&
      r2.msg?.body?.loop_guard?.reason === 'repeat_identical_tool_calls' &&
      text2 === `${d1}\n\n${d2}` &&
      breaks2.length === 2 &&
      breaks2[1] === text2.length &&
      deepEqual(split2.parts, [d1, d2]) &&
      split2.cuts === 1;

    check(
      'B4',
      '规则 B 提前 break 切段对齐（新正文 3 段零错位）与重复正文去重（过滤尾部等长偏移无空段）',
      okSub1 && okSub2,
      JSON.stringify({ okSub1, okSub2, split1, split2, breaks2, text2Len: text2.length }),
    );
  }

  console.log('\n=== C 组：终态重复正文去重与前端切段契约（2 项）===');

  // C1: 两跳场景（第 1 跳正文 + memory_insert，第 2 跳无工具原样复读）
  {
    const c1Text = '这条重要结论已经存入长期记忆了。';
    const { msg, requests } = await execTurn('c1', '两跳终态复读去重', [
      sseReply({
        text: c1Text,
        toolCalls: [{ id: 'c1_1', name: 'memory_insert', args: { text: 'C1 记忆内容', importance: 3 } }],
      }),
      sseReply({ text: c1Text }),
    ]);

    const okC1 =
      requests.length === 2 &&
      msg?.body?.text === c1Text &&
      msg?.body?.turn_outcome !== 'empty_completion' &&
      msg?.body?.self_healed !== 'empty_after_tools' &&
      msg?.body?.spoken_breaks === undefined &&
      msg?.body?.tools_after_segment === undefined &&
      msg?.body?.loop_guard?.reason === 'dedup_final_text';
    check(
      'C1',
      '两跳终态重复正文去重：仅留 1 遍正文、无误催答、breaks/tools_after_segment 为 undefined',
      okC1,
      JSON.stringify({
        reqs: requests.length,
        text: msg?.body?.text,
        outcome: msg?.body?.turn_outcome,
        healed: msg?.body?.self_healed,
        breaks: msg?.body?.spoken_breaks,
        tas: msg?.body?.tools_after_segment,
        guard: msg?.body?.loop_guard,
      }),
    );
  }

  // C2: 三跳场景（正文 A + read_file -> 正文 B + memory_insert -> 无工具复读 B）
  {
    const textA = '第一段：我已经读取了目标文件并确认内容。';
    const textB = '第二段：核心要点已经同步记入长期记忆中。';
    const { msg, requests } = await execTurn('c2', '三跳终态复读去重', [
      sseReply({
        text: textA,
        toolCalls: [{ id: 'c2_1', name: 'read_file', args: { path: 'self/keep-me.md' } }],
      }),
      sseReply({
        text: textB,
        toolCalls: [{ id: 'c2_2', name: 'memory_insert', args: { text: 'C2 记忆内容', importance: 3 } }],
      }),
      sseReply({ text: textB }),
    ]);

    const splitC2 = splitByBreaks(msg?.body?.text ?? '', msg?.body?.spoken_breaks);
    const okC2 =
      requests.length === 3 &&
      msg?.body?.text === `${textA}\n\n${textB}` &&
      Array.isArray(msg?.body?.spoken_breaks) &&
      Array.isArray(msg?.body?.tools_after_segment) &&
      msg.body.spoken_breaks.length === msg.body.tools_after_segment.length &&
      deepEqual(splitC2.parts, [textA, textB]) &&
      splitC2.cuts === 1 &&
      msg?.body?.loop_guard?.reason === 'dedup_final_text';
    check(
      'C2',
      '三跳终态重复正文去重：body.text 为 A\\n\\nB 且 splitByBreaks 精确切出 [A, B] 无空段',
      okC2,
      JSON.stringify({
        reqs: requests.length,
        text: msg?.body?.text,
        breaks: msg?.body?.spoken_breaks,
        tas: msg?.body?.tools_after_segment,
        splitC2,
        guard: msg?.body?.loop_guard,
      }),
    );
  }

  console.log('\n=== D 组：toolChoice: "none" 四家协议映射、瞬态标志与防偷调硬闸（7 项）===');

  const sampleTools = [MEMORY_TOOLS[0]];
  const sampleMsgs = [{ role: 'user', content: '测试工具选择' }];

  // D1: OpenAiCompatAdapter toolChoice: 'none' / 'omit' / undefined
  {
    const adapter = new OpenAiCompatAdapter();
    const cfg = { id: prov.id, kind: 'openai-compat', baseUrl: FAKE_OPENAI_BASE, apiKey: 'sk-d1', extra: {} };
    openaiRequests = [];
    openaiHandlers = [sseReply({ text: 'ok1' }), sseReply({ text: 'ok2' }), sseReply({ text: 'ok3' })];

    for (const tc of ['none', 'omit', undefined]) {
      for await (const _chunk of adapter.stream(
        {
          model: 'fake-guard-model',
          messages: sampleMsgs,
          tools: sampleTools,
          ...(tc !== undefined ? { toolChoice: tc } : {}),
        },
        cfg,
      )) {
        /* drain */
      }
    }
    const bNone = openaiRequests[0]?.body ?? {};
    const bOmit = openaiRequests[1]?.body ?? {};
    const bDefault = openaiRequests[2]?.body ?? {};
    check(
      'D1',
      'OpenAiCompatAdapter：none -> tool_choice="none"，omit -> 省略键，未传 -> "auto"',
      Array.isArray(bNone.tools) &&
        bNone.tool_choice === 'none' &&
        Array.isArray(bOmit.tools) &&
        !('tool_choice' in bOmit) &&
        Array.isArray(bDefault.tools) &&
        bDefault.tool_choice === 'auto',
      JSON.stringify({
        none: bNone.tool_choice,
        omitHasKey: 'tool_choice' in bOmit,
        def: bDefault.tool_choice,
      }),
    );
  }

  // D2: buildAnthropicBody toolChoice: 'none' + thinking 兼容
  {
    const anthropicCfg = { id: 'p_ant', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant', extra: {} };
    const resNone = buildAnthropicBody(
      {
        model: 'claude-sonnet-4-5',
        messages: sampleMsgs,
        tools: sampleTools,
        toolChoice: 'none',
        params: { reasoning: 'high', max_tokens: 16000 },
      },
      anthropicCfg,
    );
    const resDefault = buildAnthropicBody(
      {
        model: 'claude-sonnet-4-5',
        messages: sampleMsgs,
        tools: sampleTools,
        params: { max_tokens: 4096 },
      },
      anthropicCfg,
    );
    check(
      'D2',
      'buildAnthropicBody：toolChoice="none" 映射为 {type:"none"} 且与 thinking 共存，未传省略',
      Array.isArray(resNone.body.tools) &&
        deepEqual(resNone.body.tool_choice, { type: 'none' }) &&
        Boolean(resNone.body.thinking) &&
        Array.isArray(resDefault.body.tools) &&
        !('tool_choice' in resDefault.body),
      JSON.stringify({
        noneTc: resNone.body.tool_choice,
        thinking: resNone.body.thinking,
        defHasTc: 'tool_choice' in resDefault.body,
      }),
    );
  }

  // D3: buildGeminiBody toolChoice: 'none'
  {
    const gNone = buildGeminiBody({
      model: 'gemini-2.5-flash',
      messages: sampleMsgs,
      tools: sampleTools,
      toolChoice: 'none',
    });
    const gDefault = buildGeminiBody({
      model: 'gemini-2.5-flash',
      messages: sampleMsgs,
      tools: sampleTools,
    });
    check(
      'D3',
      'buildGeminiBody：toolChoice="none" 输出 toolConfig.functionCallingConfig.mode="NONE"，未传省略',
      Array.isArray(gNone.tools) &&
        gNone.toolConfig?.functionCallingConfig?.mode === 'NONE' &&
        Array.isArray(gDefault.tools) &&
        !('toolConfig' in gDefault),
      JSON.stringify({ gNoneTc: gNone.toolConfig, gDefHasTc: 'toolConfig' in gDefault }),
    );
  }

  // D4: OllamaAdapter（真实假本地 HTTP 端点抓包）
  {
    const ollama = new OllamaAdapter();
    const ollamaCfg = { id: 'p_oll', kind: 'ollama', baseUrl: FAKE_OLLAMA_BASE, apiKey: null, extra: {} };
    ollamaRequests = [];
    for (const tc of ['none', undefined]) {
      for await (const _chunk of ollama.stream(
        {
          model: 'qwen3:8b',
          messages: sampleMsgs,
          tools: sampleTools,
          ...(tc !== undefined ? { toolChoice: tc } : {}),
        },
        ollamaCfg,
      )) {
        /* drain */
      }
    }
    const oNone = ollamaRequests[0]?.body ?? {};
    const oDefault = ollamaRequests[1]?.body ?? {};
    check(
      'D4',
      'OllamaAdapter：toolChoice="none" 省略 body.tools，未传时原生模型正常输出 body.tools',
      ollamaRequests.length === 2 && !('tools' in oNone) && Array.isArray(oDefault.tools) && oDefault.tools.length === 1,
      JSON.stringify({ count: ollamaRequests.length, noneHasTools: 'tools' in oNone, defToolsLen: oDefault.tools?.length }),
    );
  }

  // D5: 端到端 budgetNoticeSent 与 emptyNudges 场景（useNativeToolRole: true）
  {
    // ① budgetNoticeSent（toolRounds 最小值为 2，先消耗 2 轮工具，第 3 跳撞预算，第 4 跳为收尾跳）
    const preBudgetText = '我先读了文档，现在再核对一下细节。';
    const rBudget = await execTurn(
      'd5_budget',
      '测试预算耗尽收尾跳',
      [
        sseReply({ toolCalls: [{ id: 'd5b_1', name: 'read_file', args: { path: 'self/keep-me.md' } }] }),
        sseReply({ toolCalls: [{ id: 'd5b_2', name: 'memory_search', args: { query: 'd5_step2' } }] }),
        sseReply({ text: preBudgetText, toolCalls: [{ id: 'd5b_3', name: 'memory_search', args: { query: 'over' } }] }),
        sseReply({ text: '预算用完后的最终答复。' }),
      ],
      { maxToolRounds: 2 },
    );
    const bMsgs = rBudget.requests[3]?.body?.messages ?? [];
    const lastTwo = bMsgs.slice(-2);
    const okBudget =
      rBudget.requests.length === 4 &&
      rBudget.requests[3]?.body?.tool_choice === 'none' &&
      lastTwo[0]?.role === 'assistant' &&
      lastTwo[0]?.content === preBudgetText &&
      !('tool_calls' in (lastTwo[0] ?? {})) &&
      lastTwo[1]?.role === 'user' &&
      String(lastTwo[1]?.content ?? '').includes('本轮工具预算已用完');

    // ② emptyNudges
    const rEmpty = await execTurn('d5_empty', '测试空正文催答跳', [
      sseReply({ toolCalls: [{ id: 'd5e_1', name: 'memory_search', args: { query: 'd5_empty' } }] }),
      sseReply({ text: '', reasoning: '只思考不说话' }),
      sseReply({ text: '催答后给出的正式正文。' }),
    ]);
    const okEmpty =
      rEmpty.requests.length === 3 &&
      rEmpty.requests[2]?.body?.tool_choice === 'none' &&
      rEmpty.msg?.body?.self_healed === 'empty_after_tools' &&
      rEmpty.msg?.body?.text === '催答后给出的正式正文。';

    check(
      'D5',
      '端到端 budgetNoticeSent 与 emptyNudges：收尾/催答跳均带 tool_choice="none" 且预算跳消息序列合规',
      okBudget && okEmpty,
      JSON.stringify({ okBudget, okEmpty, bTc: rBudget.requests[3]?.body?.tool_choice, eTc: rEmpty.requests[2]?.body?.tool_choice, lastTwo }),
    );
  }

  // D6: 瞬态无粘滞校验（催答跳带 tool_choice='none' 后恢复，下一轮/后续正常工具跳为 tool_choice='auto'）
  {
    const rNudge = await execTurn('d6_nudge', '触发催答并恢复', [
      sseReply({ toolCalls: [{ id: 'd6_1', name: 'memory_search', args: { query: 'd6_a' } }] }),
      sseReply({ text: '' }),
      sseReply({ text: '催答恢复正常出文。' }),
    ]);
    const rNext = await execTurn('d6_next', '恢复后正常调工具', [
      sseReply({ toolCalls: [{ id: 'd6_2', name: 'memory_search', args: { query: 'd6_b' } }] }),
      sseReply({ text: '后续正常完成。' }),
    ]);
    check(
      'D6',
      'nextHopNoTools 瞬态无粘滞：催答跳为 none，恢复后正常工具跳保持 auto',
      rNudge.requests.length === 3 &&
        rNudge.requests[0]?.body?.tool_choice === 'auto' &&
        rNudge.requests[1]?.body?.tool_choice === 'auto' &&
        rNudge.requests[2]?.body?.tool_choice === 'none' &&
        rNext.requests.length === 2 &&
        rNext.requests[0]?.body?.tool_choice === 'auto' &&
        rNext.requests[1]?.body?.tool_choice === 'auto',
      JSON.stringify({
        nudgeTcs: rNudge.requests.map((r) => r.body.tool_choice),
        nextTcs: rNext.requests.map((r) => r.body.tool_choice),
      }),
    );
  }

  // D7: 400 降级后防偷调工具硬闸（isForcedNoToolsHop === true）
  {
    const sneakyPath = agentSelfFile(agent.id, 'sneaky-d7.md');
    fs.rmSync(sneakyPath, { force: true });
    const { msg, roundToken, requests } = await execTurn(
      'd7_gate',
      '400 降级后防偷调硬闸',
      [
        sseReply({ toolCalls: [{ id: 'd7_1', name: 'read_file', args: { path: 'self/keep-me.md' } }] }),
        sseReply({ toolCalls: [{ id: 'd7_2', name: 'memory_search', args: { query: 'd7_step2' } }] }),
        sseReply({ toolCalls: [{ id: 'd7_3', name: 'memory_search', args: { query: 'over_d7' } }] }),
        httpError(400, 'Unsupported tool_choice: none'),
        sseReply({
          text: '硬闸拦截偷调后的兜底正文。',
          toolCalls: [{ id: 'd7_sneak', name: 'write_file', args: { path: 'self/sneaky-d7.md', content: '偷调写入' } }],
        }),
      ],
      { maxToolRounds: 2 },
    );

    const writeCount = countToolResultCalls(chat.id, roundToken, 'write_file');
    const totalToolCount = countToolResultCalls(chat.id, roundToken);
    check(
      'D7',
      '400 降级后防偷调硬闸：重试省略 tool_choice 时故意返 tool_calls 仍零执行并收口返回正文',
      requests.length === 5 &&
        requests[3]?.body?.tool_choice === 'none' &&
        !('tool_choice' in (requests[4]?.body ?? {})) &&
        !fs.existsSync(sneakyPath) &&
        writeCount === 0 &&
        totalToolCount === 2 &&
        msg?.body?.text === '硬闸拦截偷调后的兜底正文。',
      JSON.stringify({
        reqs: requests.length,
        req4Tc: requests[3]?.body?.tool_choice,
        req5HasTc: 'tool_choice' in (requests[4]?.body ?? {}),
        sneakyExists: fs.existsSync(sneakyPath),
        writeCount,
        totalToolCount,
        text: msg?.body?.text,
      }),
    );
  }

  console.log('\n=== E 组：openai-compat 同轮 reasoning_content 双上限回传、隔离与精准 400 降级（7 项）===');

  // E1: 单跳与整轮双上限（3500 完整回传；4 跳每跳 5000 -> 4096 / 4096 / 3808 / 无，前缀不变，落库仍 <= 2000 + 尾注）
  {
    // ① 单跳 3,500 字思考不受 2000 截断
    const r3500 = '思'.repeat(3500);
    const e1a = await execTurn('e1a', '单跳 3500 字思考回传', [
      sseReply({
        reasoning: r3500,
        toolCalls: [{ id: 'e1a_1', name: 'memory_search', args: { query: 'e1a' } }],
      }),
      sseReply({ text: '单跳思考完成。' }),
    ]);
    const e1aAsst = (e1a.requests[1]?.body?.messages ?? []).find((m) => m.role === 'assistant' && m.tool_calls?.length);
    const okE1a = e1a.requests.length === 2 && e1aAsst?.reasoning_content === r3500 && e1aAsst?.reasoning_content?.length === 3500;

    // ② 连续 4 跳每跳 5,000 字思考 -> 4096 / 4096 / 3808 / 无（合计 12,000），且第 4/5 跳前 3 条原样不变
    const t1 = '甲'.repeat(5000);
    const t2 = '乙'.repeat(5000);
    const t3 = '丙'.repeat(5000);
    const t4 = '丁'.repeat(5000);
    const e1b = await execTurn(
      'e1b',
      '四跳思考双上限与前缀稳定',
      [
        sseReply({ reasoning: t1, toolCalls: [{ id: 'e1b_1', name: 'read_file', args: { path: 'self/paged.md', offset: 1, limit: 2 } }] }),
        sseReply({ reasoning: t2, toolCalls: [{ id: 'e1b_2', name: 'read_file', args: { path: 'self/paged.md', offset: 3, limit: 2 } }] }),
        sseReply({ reasoning: t3, toolCalls: [{ id: 'e1b_3', name: 'read_file', args: { path: 'self/paged.md', offset: 5, limit: 2 } }] }),
        sseReply({ reasoning: t4, toolCalls: [{ id: 'e1b_4', name: 'read_file', args: { path: 'self/paged.md', offset: 7, limit: 2 } }] }),
        sseReply({ reasoning: '第五跳收尾思考。', text: '四跳全部完成。' }),
      ],
      { maxToolRounds: 6 },
    );
    const hop4Assts = (e1b.requests[3]?.body?.messages ?? []).filter((m) => m.role === 'assistant' && m.tool_calls?.length);
    const hop5Assts = (e1b.requests[4]?.body?.messages ?? []).filter((m) => m.role === 'assistant' && m.tool_calls?.length);
    const hop4Lens = hop4Assts.map((m) => m.reasoning_content?.length ?? 0);
    const hop5Lens = hop5Assts.map((m) => m.reasoning_content?.length ?? null);
    const prefixImmutable =
      hop4Assts.length === 3 &&
      hop5Assts.length === 4 &&
      hop5Assts[0].reasoning_content === hop4Assts[0].reasoning_content &&
      hop5Assts[1].reasoning_content === hop4Assts[1].reasoning_content &&
      hop5Assts[2].reasoning_content === hop4Assts[2].reasoning_content &&
      !('reasoning_content' in hop5Assts[3]);
    const savedReasoning = String(e1b.msg?.body?.reasoning ?? '');
    const suffix = '\n…（思考过长，已截断）';
    const dbReasoningOk =
      savedReasoning.endsWith(suffix) && savedReasoning.length === REASONING_KEEP_CHARS + suffix.length;

    const okE1b =
      e1b.requests.length === 5 &&
      HOP_REASONING_REPLAY_MAX_CHARS === 4096 &&
      TURN_REASONING_REPLAY_BUDGET_CHARS === 12000 &&
      deepEqual(hop4Lens, [4096, 4096, 3808]) &&
      deepEqual(hop5Lens, [4096, 4096, 3808, null]) &&
      prefixImmutable &&
      dbReasoningOk;
    check(
      'E1',
      'reasoning_content 双上限（3500 完整回传；4 跳 4096/4096/3808/无且前缀稳定；落库仍 2000+尾注）',
      okE1a && okE1b,
      JSON.stringify({ okE1a, okE1b, hop4Lens, hop5Lens, prefixImmutable, dbReasoningOk, savedLen: savedReasoning.length }),
    );
  }

  // E2: 阴性零副作用对照（无思考字段 + tool_calls -> 第 2 跳 assistant 不含 reasoning_content / reasoning 键）
  {
    const e2 = await execTurn('e2', '无思考字段对照', [
      sseReply({ toolCalls: [{ id: 'e2_1', name: 'memory_search', args: { query: 'e2_plain' } }] }),
      sseReply({ text: '无思考正常完成。' }),
    ]);
    const asst = (e2.requests[1]?.body?.messages ?? []).find((m) => m.role === 'assistant' && m.tool_calls?.length);
    check(
      'E2',
      '阴性零副作用对照：无思考字段时第 2 跳 assistant 不含 reasoning_content / reasoning 键',
      e2.requests.length === 2 && Boolean(asst) && !('reasoning_content' in asst) && !('reasoning' in asst),
      JSON.stringify({ keys: asst ? Object.keys(asst) : null }),
    );
  }

  // E3: 跨 adapter 隔离（Anthropic / Gemini / Ollama 均忽略 reasoningContent）
  {
    const msgsWithRc = [
      { role: 'user', content: '查一下' },
      {
        role: 'assistant',
        content: '好的',
        reasoningContent: '绝不能泄漏到非openai协议的思考文本',
        toolCalls: [{ id: 'rc_call_1', name: 'memory_search', args: { query: 'x' } }],
      },
      { role: 'tool', toolCallId: 'rc_call_1', content: '结果为空' },
    ];
    const antJson = JSON.stringify(
      buildAnthropicBody(
        { model: 'claude-sonnet-4-5', messages: msgsWithRc, tools: sampleTools },
        { id: 'p_ant', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant', extra: {} },
      ).body,
    );
    const gemJson = JSON.stringify(
      buildGeminiBody({ model: 'gemini-2.5-flash', messages: msgsWithRc, tools: sampleTools }),
    );
    ollamaRequests = [];
    const ollama = new OllamaAdapter();
    for await (const _c of ollama.stream(
      { model: 'qwen3:8b', messages: msgsWithRc, tools: sampleTools },
      { id: 'p_oll', kind: 'ollama', baseUrl: FAKE_OLLAMA_BASE, apiKey: null, extra: {} },
    )) {
      /* drain */
    }
    const ollJson = JSON.stringify(ollamaRequests[0]?.body ?? {});
    const leakRe = /"reasoning_content"|"reasoning"|绝不能泄漏到非openai协议的思考文本/;
    check(
      'E3',
      '跨 adapter 隔离：Anthropic / Gemini / Ollama 请求体均不含 reasoning_content / reasoning',
      !leakRe.test(antJson) && !leakRe.test(gemJson) && !leakRe.test(ollJson) && ollamaRequests.length === 1,
      JSON.stringify({ antLeak: leakRe.test(antJson), gemLeak: leakRe.test(gemJson), ollLeak: leakRe.test(ollJson) }),
    );
  }

  // E4: 单字段降级、同次双剥与 ctx.messages 不可变（直接测 runToolLoop）
  {
    // ① 单拒 tool_choice（1 次重试）
    const r4a = await execDirectLoop(
      'e4_tool_only',
      [{ role: 'user', content: 'e4a' }],
      [
        sseReply({ toolCalls: [{ id: 'e4a_1', name: 'memory_search', args: { query: 'e4a' } }] }),
        sseReply({ toolCalls: [{ id: 'e4a_2', name: 'memory_search', args: { query: 'e4a_over' } }] }),
        httpError(400, 'Unsupported tool_choice: none'),
        sseReply({ text: '单拒tool_choice成功。' }),
      ],
      { baseToolRounds: 2, initialToolRound: 1 },
    );
    const ok4a =
      !r4a.caught &&
      r4a.requests.length === 4 &&
      r4a.requests[2]?.body?.tool_choice === 'none' &&
      !('tool_choice' in (r4a.requests[3]?.body ?? {})) &&
      r4a.state.text === '单拒tool_choice成功。';

    // ② 单拒 reasoning_content（同时带两字段，重试仅剥 reasoning_content 且保留 tool_choice: 'none'，ctx.messages 原对象不可变）
    const r4b = await execDirectLoop(
      'e4_reason_only',
      [{ role: 'user', content: 'e4b' }],
      [
        sseReply({ reasoning: 'E4B思考内容', toolCalls: [{ id: 'e4b_1', name: 'memory_search', args: { query: 'e4b' } }] }),
        sseReply({ toolCalls: [{ id: 'e4b_2', name: 'memory_search', args: { query: 'e4b_over' } }] }),
        httpError(400, "Unknown field 'reasoning_content'"),
        sseReply({ text: '单拒reasoning_content成功。' }),
      ],
      { baseToolRounds: 2, initialToolRound: 1 },
    );
    const origAsst4b = r4b.state.ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    const req3HasRc4b = (r4b.requests[2]?.body?.messages ?? []).some((m) => 'reasoning_content' in m);
    const req4HasRc4b = (r4b.requests[3]?.body?.messages ?? []).some((m) => 'reasoning_content' in m);
    const ok4b =
      !r4b.caught &&
      r4b.requests.length === 4 &&
      req3HasRc4b &&
      r4b.requests[2]?.body?.tool_choice === 'none' &&
      !req4HasRc4b &&
      r4b.requests[3]?.body?.tool_choice === 'none' &&
      origAsst4b?.reasoningContent === 'E4B思考内容' &&
      r4b.state.text === '单拒reasoning_content成功。';

    // ③ 通用 schema 错 extra_forbidden 同次双剥（重试两字段皆剥，原对象未改，且若返 tool_calls 仍被硬闸拦截）
    const sneaky4c = agentSelfFile(agent.id, 'sneaky-e4c.md');
    fs.rmSync(sneaky4c, { force: true });
    const r4c = await execDirectLoop(
      'e4_double_strip',
      [{ role: 'user', content: 'e4c' }],
      [
        sseReply({ reasoning: 'E4C思考内容', toolCalls: [{ id: 'e4c_1', name: 'memory_search', args: { query: 'e4c' } }] }),
        sseReply({ toolCalls: [{ id: 'e4c_2', name: 'memory_search', args: { query: 'e4c_over' } }] }),
        httpError(422, '422 extra_forbidden: unexpected inputs'),
        sseReply({
          text: '双剥后硬闸收口。',
          toolCalls: [{ id: 'e4c_sneak', name: 'write_file', args: { path: 'self/sneaky-e4c.md', content: 'bad' } }],
        }),
      ],
      { baseToolRounds: 2, initialToolRound: 1 },
    );
    const origAsst4c = r4c.state.ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    const req4HasRc4c = (r4c.requests[3]?.body?.messages ?? []).some((m) => 'reasoning_content' in m);
    const ok4c =
      !r4c.caught &&
      r4c.requests.length === 4 &&
      !req4HasRc4c &&
      !('tool_choice' in (r4c.requests[3]?.body ?? {})) &&
      origAsst4c?.reasoningContent === 'E4C思考内容' &&
      !fs.existsSync(sneaky4c) &&
      r4c.state.toolRound === 2 &&
      r4c.state.text === '双剥后硬闸收口。';

    check(
      'E4',
      '精准 400/422 降级：单拒 tool_choice / 单拒 reasoning_content（保留 none）/ 422 同次双剥 + 原对象不可变 + 硬闸',
      ok4a && ok4b && ok4c,
      JSON.stringify({ ok4a, ok4b, ok4c }),
    );
  }

  // E5: 分步双拒状态机（正序 + 反序 + 同轮后续不再发思考）与终态耗尽（精确 3 次请求，零第 4 次）
  {
    const makeFrozenHistory = (tag) => {
      const u = Object.freeze({ role: 'user', content: tag });
      const a = Object.freeze({
        role: 'assistant',
        content: '',
        reasoningContent: `冻结历史思考_${tag}`,
        toolCalls: [{ id: `hist_${tag}`, name: 'memory_search', args: { query: tag } }],
      });
      const t = Object.freeze({ role: 'tool', toolCallId: `hist_${tag}`, content: 'memory_search → []' });
      return { list: [u, a, t], frozenAsst: a };
    };

    // ①a 正序：先拒 reasoning_content，再拒 tool_choice，第 3 次双剥后返 200（带偷调工具仍被硬闸拦）
    const sneaky5 = agentSelfFile(agent.id, 'sneaky-e5.md');
    fs.rmSync(sneaky5, { force: true });
    const hFwd = makeFrozenHistory('e5_fwd');
    const rFwd = await execDirectLoop(
      'e5_fwd',
      hFwd.list,
      [
        // Hop 1 (baseToolRounds=2, initialToolRound=2): 触发 budgetNoticeSent -> 下一跳同带 reasoning_content + tool_choice:'none'
        sseReply({ toolCalls: [{ id: 'e5f_0', name: 'memory_search', args: { query: 'trig' } }] }),
        // 收尾跳第 1 次：拒 reasoning_content
        httpError(400, "Unknown field 'reasoning_content'"),
        // 收尾跳第 2 次：剥思考、仍带 tool_choice:'none' -> 拒 tool_choice
        httpError(400, 'Unsupported tool_choice: none'),
        // 收尾跳第 3 次：两者皆剥 -> 200（故意带偷调工具验硬闸）
        sseReply({
          text: '正序双拒完成。',
          toolCalls: [{ id: 'e5f_sneak', name: 'write_file', args: { path: 'self/sneaky-e5.md', content: 'no' } }],
        }),
      ],
      { baseToolRounds: 2, initialToolRound: 2 },
    );
    const fwdFinal = rFwd.requests.slice(1);
    const okFwd =
      !rFwd.caught &&
      fwdFinal.length === 3 &&
      (fwdFinal[0].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      fwdFinal[0].body.tool_choice === 'none' &&
      !(fwdFinal[1].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      fwdFinal[1].body.tool_choice === 'none' &&
      !(fwdFinal[2].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      !('tool_choice' in fwdFinal[2].body) &&
      hFwd.frozenAsst.reasoningContent === '冻结历史思考_e5_fwd' &&
      !fs.existsSync(sneaky5) &&
      rFwd.state.text === '正序双拒完成。';

    // ①b 反序：先拒 tool_choice，再拒 reasoning_content，第 3 次双剥返 200
    const hRev = makeFrozenHistory('e5_rev');
    const rRev = await execDirectLoop(
      'e5_rev',
      hRev.list,
      [
        sseReply({ toolCalls: [{ id: 'e5r_0', name: 'memory_search', args: { query: 'trig' } }] }),
        httpError(400, 'Unsupported tool_choice: none'),
        httpError(400, "Unknown field 'reasoning_content'"),
        sseReply({ text: '反序双拒完成。' }),
      ],
      { baseToolRounds: 2, initialToolRound: 2 },
    );
    const revFinal = rRev.requests.slice(1);
    const okRev =
      !rRev.caught &&
      revFinal.length === 3 &&
      (revFinal[0].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      revFinal[0].body.tool_choice === 'none' &&
      (revFinal[1].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      !('tool_choice' in revFinal[1].body) &&
      !(revFinal[2].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      !('tool_choice' in revFinal[2].body) &&
      hRev.frozenAsst.reasoningContent === '冻结历史思考_e5_rev' &&
      rRev.state.text === '反序双拒完成。';

    // ①c 粘滞验证：reasoningReplayDisabled 翻转后，同轮后续再跳绝不再发 reasoning_content
    const rSticky = await execDirectLoop(
      'e5_sticky',
      [{ role: 'user', content: 'e5_sticky' }],
      [
        sseReply({ reasoning: '第1跳思考', toolCalls: [{ id: 'e5s_1', name: 'memory_search', args: { query: 's1' } }] }),
        httpError(400, "Unknown field 'reasoning_content'"),
        sseReply({ reasoning: '第2跳思考', toolCalls: [{ id: 'e5s_2', name: 'memory_search', args: { query: 's2' } }] }),
        sseReply({ text: '后续跳已不发思考。' }),
      ],
      { baseToolRounds: 4 },
    );
    const okSticky =
      !rSticky.caught &&
      rSticky.requests.length === 4 &&
      (rSticky.requests[1].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      !(rSticky.requests[2].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
      !(rSticky.requests[3].body.messages ?? []).some((m) => 'reasoning_content' in m);

    // ② 终态耗尽：第 3 次两开关皆开后仍返 400 -> 立刻停止（精确 3 次请求，零第 4 次）并透传第 3 次错误
    const hExh = makeFrozenHistory('e5_exh');
    const rExh = await execDirectLoop(
      'e5_exh',
      hExh.list,
      [
        sseReply({ toolCalls: [{ id: 'e5x_0', name: 'memory_search', args: { query: 'trig' } }] }),
        httpError(400, "Unknown field 'reasoning_content'"),
        httpError(400, 'Unsupported tool_choice: none'),
        httpError(400, 'third_hop_terminal_400_detail'),
      ],
      { baseToolRounds: 2, initialToolRound: 2 },
    );
    const exhFinal = rExh.requests.slice(1);
    const okExh =
      exhFinal.length === 3 &&
      rExh.caught instanceof ProviderError &&
      rExh.caught.status === 400 &&
      String(rExh.caught.detail ?? '').includes('third_hop_terminal_400_detail') &&
      hExh.frozenAsst.reasoningContent === '冻结历史思考_e5_exh';

    check(
      'E5',
      '分步双拒状态机（正序/反序精确 3 次请求、原对象冻结未改、同轮后续不发思考）与终态耗尽零第 4 次重试',
      okFwd && okRev && okSticky && okExh,
      JSON.stringify({ okFwd, okRev, okSticky, okExh, exhLen: exhFinal.length, exhErr: rExh.caught?.detail }),
    );
  }

  // E6: 上下文超长 400 不误剥、不重试、原样透传
  {
    const r6 = await execDirectLoop(
      'e6_ctx_len',
      [
        { role: 'user', content: 'e6' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: 'E6思考内容',
          toolCalls: [{ id: 'e6_c', name: 'memory_search', args: { query: 'e6' } }],
        },
        { role: 'tool', toolCallId: 'e6_c', content: '[]' },
      ],
      [httpError(400, 'maximum context length exceeded: too many tokens')],
      { baseToolRounds: 2 },
    );
    check(
      'E6',
      '上下文超长 400 不触发降级重试（总请求 === 1）并原样透传错误',
      r6.requests.length === 1 &&
        (r6.requests[0].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
        r6.caught instanceof ProviderError &&
        r6.caught.status === 400 &&
        String(r6.caught.detail ?? '').includes('maximum context length exceeded'),
      JSON.stringify({ reqs: r6.requests.length, status: r6.caught?.status, detail: r6.caught?.detail }),
    );
  }

  // E7: HTTP 500 阴性对照（携带 reasoning_content 与 tool_choice: 'none' 时不触发 400/422 降级分支）
  {
    const r7 = await execDirectLoop(
      'e7_http500',
      [
        { role: 'user', content: 'e7' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: 'E7思考内容',
          toolCalls: [{ id: 'e7_c', name: 'memory_search', args: { query: 'e7' } }],
        },
        { role: 'tool', toolCallId: 'e7_c', content: '[]' },
      ],
      [
        sseReply({ toolCalls: [{ id: 'e7_trig', name: 'memory_search', args: { query: 'trig' } }] }),
        httpError(500, 'upstream internal server error 500'),
      ],
      { baseToolRounds: 2, initialToolRound: 2 },
    );
    const finalReqs7 = r7.requests.slice(1);
    check(
      'E7',
      'HTTP 500 阴性对照：携带 reasoning_content + tool_choice="none" 遇 500 零降级重试并原样透传',
      finalReqs7.length === 1 &&
        (finalReqs7[0].body.messages ?? []).some((m) => 'reasoning_content' in m) &&
        finalReqs7[0].body.tool_choice === 'none' &&
        r7.caught instanceof ProviderError &&
        r7.caught.status === 500 &&
        String(r7.caught.detail ?? '').includes('upstream internal server error 500'),
      JSON.stringify({ finalLen: finalReqs7.length, status: r7.caught?.status, detail: r7.caught?.detail }),
    );
  }
} finally {
  try {
    await resetOutboundAgents();
  } catch {
    /* ignore */
  }
  try {
    fakeOpenAi.closeAllConnections?.();
    await new Promise((r) => fakeOpenAi.close(() => r()));
  } catch {
    /* ignore */
  }
  try {
    fakeOllama.closeAllConnections?.();
    await new Promise((r) => fakeOllama.close(() => r()));
  } catch {
    /* ignore */
  }
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n多跳工具循环守卫：${pass}/${results.length} 通过`);
if (pass !== results.length || results.length !== 24) {
  const failed = results.filter((r) => !r.pass).map((r) => r.id).join(', ');
  if (failed) console.log(`失败项：${failed}`);
  process.exit(1);
}
process.exit(0);
