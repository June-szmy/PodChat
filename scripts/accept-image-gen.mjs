import './lib/isolate.mjs';
// v1.20.0 批 1 专项验收：LLM 生图（Mock + OpenAI）与最小形态按日预算硬闸
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import Fastify from 'fastify';
import { ensureDirs, dataDir } from '../apps/server/src/config.ts';
import { getDb } from '../apps/server/src/db/index.ts';
import { keyring } from '../apps/server/src/crypto/envelope.ts';
import * as repo from '../apps/server/src/core/repo.ts';
import { MEMORY_TOOLS } from '../apps/server/src/core/tools.ts';
import { FILE_TOOLS } from '../apps/server/src/core/filetools.ts';
import { WEB_TOOLS } from '../apps/server/src/core/websearch.ts';
import {
  IMAGE_GEN_TOOLS,
  buildImageGenToolSchema,
  imageGenToolsIfReady,
  readImageGenConfig,
  resetImageGenTestRateLimitForTest,
  runImageGenTool,
  saveImageGenConfig,
  setImageGenTestHooksForTest,
} from '../apps/server/src/core/imagegen.ts';
import {
  acquireDailyBudget,
  acquireImageGenLease,
  budgetNowMs,
  dailySpend,
  getDailyBudgetSnapshot,
  reloadStickyDebtForTest,
  resetDailyBudgetStateForTest,
  saveDailyBudgetConfig,
  setBudgetClockForTest,
  setStickyDebtPersistErrorForTest,
} from '../apps/server/src/core/daily-budget.ts';
import { purposeOf, recordCost, upsertPrice, writeFx } from '../apps/server/src/core/cost.ts';
import {
  MINIMAL_PNG_1X1,
  clearMockImageScripts,
  enqueueMockImageScript,
  generateImage,
  resolveImageProtocol,
} from '../apps/server/src/providers/imagegen.ts';
import { invalidateGoogleTokenCache } from '../apps/server/src/providers/google-auth.ts';
import { clearMockScripts, enqueueMockScript, mockCalls } from '../apps/server/src/providers/mock.ts';
import {
  resetOutboundAgents,
  setOutboundProxyResolver,
  setOutboundTestHooks,
} from '../apps/server/src/core/outbound.ts';
import { parseToolResidue } from '../apps/server/src/core/residue-recover.ts';
import { runTurn } from '../apps/server/src/core/turn.ts';
import { engageChatBrake, currentBrakeEpoch, runGate, startRoundFromMessage } from '../apps/server/src/core/orchestrator.ts';
import { planInlineImages } from '../apps/server/src/core/visioninline.ts';
import { describeAttachments, writeVisionConfig } from '../apps/server/src/core/vision.ts';
import { newViewImageState, viewImage } from '../apps/server/src/core/viewimage.ts';
import { summarizeSession } from '../apps/server/src/core/summarize.ts';
import { reflect } from '../apps/server/src/core/reflect.ts';
import { onEvent } from '../apps/server/src/core/bus.ts';
import { onExtEvent } from '../apps/server/src/core/ext-events.ts';
import { registerVisionRoutes } from '../apps/server/src/api/routes/vision.ts';
import { registerCostRoutes } from '../apps/server/src/api/routes/cost.ts';
import { MAX_IMAGE_BYTES } from '../apps/server/src/media/upload.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function makeDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function clearCostLedger() {
  getDb().prepare('DELETE FROM cost_ledger').run();
  resetDailyBudgetStateForTest();
  const debtPath = path.join(dataDir(), 'budget-sticky-debt.json');
  if (fs.existsSync(debtPath)) fs.rmSync(debtPath, { force: true });
}

function listAllBlobs() {
  const root = ensureDirs().blobs;
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(root);
  return out;
}

async function startServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => srv.close(resolve)),
  };
}

console.log('\n=== v1.20.0 批 1 专项验收：生图与按日预算 ===\n');

const db = getDb();
keyring.setKek(Buffer.alloc(32, 7));

const app = Fastify({ logger: false });
registerVisionRoutes(app, {});
registerCostRoutes(app, {});
await app.ready();

const provMockA = repo.insertProvider({
  kind: 'mock',
  label: 'MockA',
  base_url: 'http://mock-a.local',
});
const provMockB = repo.insertProvider({
  kind: 'mock',
  label: 'MockB',
  base_url: 'http://mock-b.local',
});
const provOpenAi = repo.insertProvider({
  kind: 'openai',
  label: 'OpenAI-Img',
  base_url: 'http://127.0.0.1:1/v1/chat/completions',
});
const provAnthropic = repo.insertProvider({
  kind: 'anthropic',
  label: 'Anthropic-NoImg',
  base_url: 'https://api.anthropic.com',
});

const agentA = repo.insertAgent({
  name: '画师甲',
  handle: 'painter_a',
  persona: '擅长画画的测试助手。',
  provider_id: provMockA.id,
  model_id: 'mock-echo',
});
const agentB = repo.insertAgent({
  name: '评委乙',
  handle: 'critic_b',
  persona: '群聊里的同伴。',
  provider_id: provMockA.id,
  model_id: 'mock-echo',
});
const chat = repo.insertChat({ kind: 'group', title: '生图测试群', members: [agentA.id, agentB.id] });
const session = repo.activeSession(chat.id);

// ================================================================ A 组
console.log('--- A 组：工具守卫、配置校验、多候选动态 Schema 与 Vault 语义 ---');

// A-01
{
  const baseTools = [...MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS];
  let totalChars = 0;
  for (const t of baseTools) {
    totalChars += (t.description ?? '').length;
    const props = t.parameters?.properties ?? {};
    for (const p of Object.values(props)) {
      if (p && typeof p === 'object' && typeof p.description === 'string') {
        totalChars += p.description.length;
      }
    }
  }
  ok(
    'A-01 21 工具守卫与独立 IMAGE_GEN_TOOLS',
    baseTools.length === 21 &&
      totalChars < 2600 &&
      IMAGE_GEN_TOOLS.length === 1 &&
      IMAGE_GEN_TOOLS[0].name === 'generate_image',
    `base=${baseTools.length} chars=${totalChars} imgTools=${IMAGE_GEN_TOOLS.length}`,
  );
}

// A-02
{
  // 未启用
  const toolsOff = imageGenToolsIfReady();
  // 配置 mock_fast (default) + openai_hq
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'mock_fast',
      maxPerDay: 20,
      candidates: [
        { key: 'mock_fast', note: '草图快出', enabled: true, provider_id: provMockA.id, model_id: 'mock-img-fast', estimatedCostCny: 0.05 },
        { key: 'openai_hq', note: '高清精绘', enabled: true, provider_id: provOpenAi.id, model_id: 'gpt-image-1', estimatedCostCny: 0.3 },
      ],
    },
  });
  const getUnlocked = (await app.inject({ method: 'GET', url: '/api/image-gen' })).json();

  // 默认非 mock + 锁定
  await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: { defaultModelKey: 'openai_hq' },
  });
  keyring.lock();
  const getDefaultLocked = (await app.inject({ method: 'GET', url: '/api/image-gen' })).json();

  // 切回默认 mock_fast + 次候选 openai_hq，保持 keyring.locked === true
  keyring.setKek(Buffer.alloc(32, 7));
  await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: { defaultModelKey: 'mock_fast' },
  });
  keyring.lock();
  const getMixedLocked = (await app.inject({ method: 'GET', url: '/api/image-gen' })).json();
  const schemaMixedLocked = buildImageGenToolSchema(readImageGenConfig());
  const hqStatus = getMixedLocked.candidateStatuses.find((s) => s.key === 'openai_hq');
  const lockToolRes = await runImageGenTool(
    { prompt: '一只猫', model: 'openai_hq' },
    {
      chatId: chat.id,
      sessionId: session.id,
      agentId: agentA.id,
      roundToken: 'rt_a02',
      brakeEpoch: currentBrakeEpoch(chat.id),
      generatedImages: [],
    },
  );
  const afterLockUsage = dailySpend();
  keyring.setKek(Buffer.alloc(32, 7));

  ok(
    'A-02 逐候选与全局状态 / Vault 锁定语义 / ready 过滤',
    toolsOff.length === 0 &&
      putRes.statusCode === 200 &&
      getUnlocked.configured === true &&
      getUnlocked.vaultLocked === false &&
      getUnlocked.ready === true &&
      getDefaultLocked.configured === true &&
      getDefaultLocked.vaultLocked === true &&
      getDefaultLocked.ready === false &&
      getMixedLocked.ready === true &&
      hqStatus?.vaultLocked === true &&
      hqStatus?.ready === false &&
      !('model' in schemaMixedLocked.parameters.properties) &&
      lockToolRes.ok === false &&
      lockToolRes.result.code === 'VAULT_LOCKED' &&
      afterLockUsage.imageCount === 0,
    `unlocked=${getUnlocked.ready} defLock=${getDefaultLocked.vaultLocked} mixedReady=${getMixedLocked.ready} toolCode=${lockToolRes.result.code}`,
  );
}

// A-03
{
  const before = readImageGenConfig();
  const badTimeout = await app.inject({ method: 'PUT', url: '/api/image-gen', payload: { timeoutMs: 1000 } });
  const badTurn = await app.inject({ method: 'PUT', url: '/api/image-gen', payload: { maxPerTurn: 99 } });
  const badUsdNoFx = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      candidates: [
        { key: 'mock_fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-img', estimatedCost: 1, unit: 'usd' },
      ],
    },
  });
  const after = readImageGenConfig();
  ok(
    'A-03 越界参数与无汇率 USD 单价整单拒存 400',
    badTimeout.statusCode === 400 &&
      badTurn.statusCode === 400 &&
      badUsdNoFx.statusCode === 400 &&
      after.timeoutMs === before.timeoutMs &&
      after.maxPerTurn === before.maxPerTurn,
    `statuses=${badTimeout.statusCode},${badTurn.statusCode},${badUsdNoFx.statusCode}`,
  );
}

// A-04
{
  // ① 候选 A 有价 + 候选 B 0 元 + maxPerDay: 0 -> 400
  const r1 = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'a',
      maxPerDay: 0,
      candidates: [
        { key: 'a', enabled: true, provider_id: provMockA.id, model_id: 'm1', estimatedCostCny: 0.1 },
        { key: 'b', enabled: true, provider_id: provMockB.id, model_id: 'm2', estimatedCostCny: 0 },
      ],
    },
  });
  // ② 全有价 + maxPerDay: 0，但 provMockB 无日预算闸且无全局日预算闸 -> 400
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 0, byProviderCny: { [provMockA.id]: 10 } });
  const r2 = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'a',
      maxPerDay: 0,
      candidates: [
        { key: 'a', enabled: true, provider_id: provMockA.id, model_id: 'm1', estimatedCostCny: 0.1 },
        { key: 'b', enabled: true, provider_id: provMockB.id, model_id: 'm2', estimatedCostCny: 0.2 },
      ],
    },
  });
  // ③ 全部有价 + 开启全局日预算闸 -> 放行 maxPerDay: 0
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 20, byProviderCny: {} });
  const r3 = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'a',
      maxPerDay: 0,
      candidates: [
        { key: 'a', enabled: true, provider_id: provMockA.id, model_id: 'm1', estimatedCostCny: 0.1 },
        { key: 'b', enabled: true, provider_id: provMockB.id, model_id: 'm2', estimatedCostCny: 0.2 },
      ],
    },
  });
  // ④ 含 0 元候选 + maxPerDay: 5 -> 保存成功且 hasUnpriced: true
  const r4 = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'a',
      maxPerDay: 5,
      candidates: [
        { key: 'a', enabled: true, provider_id: provMockA.id, model_id: 'm1', estimatedCostCny: 0.1 },
        { key: 'b', enabled: true, provider_id: provMockB.id, model_id: 'm2', estimatedCostCny: 0 },
      ],
    },
  });
  const g4 = (await app.inject({ method: 'GET', url: '/api/image-gen' })).json();
  const bStat = g4.candidateStatuses.find((s) => s.key === 'b');
  saveDailyBudgetConfig({ enabled: false, globalDailyCostCny: 0, byProviderCny: {} });

  ok(
    'A-04 多候选未定价安全绑定',
    r1.statusCode === 400 &&
      r2.statusCode === 400 &&
      r3.statusCode === 200 &&
      r4.statusCode === 200 &&
      g4.hasUnpriced === true &&
      bStat?.unpriced === true,
    `r1=${r1.statusCode} r2=${r2.statusCode} r3=${r3.statusCode} r4=${r4.statusCode} hasUnpriced=${g4.hasUnpriced}`,
  );
}

// A-05
{
  const parsed = parseToolResidue(
    '<tool_call>generate_image<arg_key>prompt</arg_key><arg_value>cat</arg_value></tool_call>',
    IMAGE_GEN_TOOLS,
    1,
  );
  ok(
    'A-05 残渣恢复白名单拒绝 generate_image',
    parsed.kind === 'rejected' && parsed.reason === 'disallowed_tool',
    `kind=${parsed.kind} reason=${parsed.reason ?? ''}`,
  );
}

// A-06
{
  // ① 2 启用 + 1 停用
  await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'fast',
      maxPerDay: 20,
      candidates: [
        { key: 'fast', note: '草图快出', enabled: true, provider_id: provMockA.id, model_id: 'm-fast', estimatedCostCny: 0.05 },
        { key: 'hq', note: '高清精绘', enabled: true, provider_id: provMockB.id, model_id: 'm-hq', estimatedCostCny: 0.3 },
        { key: 'off_one', note: '停用', enabled: false, provider_id: provMockA.id, model_id: 'm-off', estimatedCostCny: 0.1 },
      ],
    },
  });
  const sMulti = imageGenToolsIfReady()[0];
  const modelPropMulti = sMulti?.parameters?.properties?.model;

  // ② 仅 1 启用
  await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'fast',
      candidates: [
        { key: 'fast', note: '草图快出', enabled: true, provider_id: provMockA.id, model_id: 'm-fast', estimatedCostCny: 0.05 },
      ],
    },
  });
  const sSingle = imageGenToolsIfReady()[0];

  // ③ 4 类非法配置
  const dupKey = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      candidates: [
        { key: 'dup', enabled: true, provider_id: provMockA.id, model_id: 'm1' },
        { key: 'dup', enabled: true, provider_id: provMockA.id, model_id: 'm2' },
      ],
    },
  });
  const badKey = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      candidates: [{ key: 'Bad Key!', enabled: true, provider_id: provMockA.id, model_id: 'm1' }],
    },
  });
  const defDisabled = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'off_c',
      candidates: [
        { key: 'on_c', enabled: true, provider_id: provMockA.id, model_id: 'm1' },
        { key: 'off_c', enabled: false, provider_id: provMockA.id, model_id: 'm2' },
      ],
    },
  });
  const tooMany = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      candidates: Array.from({ length: 17 }, (_, i) => ({
        key: `k${i}`,
        enabled: true,
        provider_id: provMockA.id,
        model_id: `m${i}`,
      })),
    },
  });

  ok(
    'A-06 多候选校验与动态工具 Schema',
    Array.isArray(modelPropMulti?.enum) &&
      modelPropMulti.enum.length === 2 &&
      modelPropMulti.enum.includes('fast') &&
      modelPropMulti.enum.includes('hq') &&
      !modelPropMulti.enum.includes('off_one') &&
      String(modelPropMulti.description).includes('草图快出') &&
      !('model' in (sSingle?.parameters?.properties ?? {})) &&
      dupKey.statusCode === 400 &&
      badKey.statusCode === 400 &&
      defDisabled.statusCode === 400 &&
      tooMany.statusCode === 400,
    `multiEnum=${JSON.stringify(modelPropMulti?.enum)} singleHasModel=${'model' in (sSingle?.parameters?.properties ?? {})}`,
  );
}

// ================================================================ B 组
console.log('\n--- B 组：OpenAI Images 协议与外链 SSRF/OOM/魔数护栏 ---');

let lastApiPath = '';
let nextOpenAiPayload = () => ({ data: [{ b64_json: MINIMAL_PNG_1X1.toString('base64'), revised_prompt: 'rev' }] });
const openAiMockSrv = await startServer((req, res) => {
  lastApiPath = req.url || '';
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(nextOpenAiPayload()));
  });
});

let ssrfTargetHits = 0;
const ssrfTargetSrv = await startServer((req, res) => {
  ssrfTargetHits += 1;
  res.writeHead(200, { 'Content-Type': 'image/png' });
  res.end(MINIMAL_PNG_1X1);
});

const proxySrv = await startServer((req, res) => {
  const u = req.url || '';
  if (u.includes('/ok.png')) {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(MINIMAL_PNG_1X1);
    return;
  }
  if (u.includes('/big.png')) {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    let sent = 0;
    const total = MAX_IMAGE_BYTES + 256 * 1024;
    const pump = () => {
      if (res.destroyed || sent >= total) {
        if (!res.destroyed) res.end();
        return;
      }
      sent += chunk.length;
      if (res.write(chunk)) setImmediate(pump);
      else res.once('drain', pump);
    };
    pump();
    return;
  }
  if (u.includes('/svg.png')) {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    return;
  }
  if (u.includes('/redirect-local')) {
    res.writeHead(302, { Location: `http://127.0.0.1:${ssrfTargetSrv.port}/secret` });
    res.end();
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const openAiProvCfg = {
  id: provOpenAi.id,
  kind: 'openai',
  baseUrl: `${openAiMockSrv.url}/v1/chat/completions`,
  apiKey: 'sk-test-secret-1234',
  extra: {},
};

// B-01
{
  nextOpenAiPayload = () => ({ data: [{ b64_json: MINIMAL_PNG_1X1.toString('base64'), revised_prompt: 'a cute cat' }] });
  const r = await generateImage(
    { model: 'gpt-image-1', prompt: 'cat', protocol: 'openai', size: '1024x1024' },
    openAiProvCfg,
    { timeoutMs: 10_000 },
  );
  ok(
    'B-01 OpenAI b64_json 与 /chat/completions 剥离',
    lastApiPath === '/v1/images/generations' && r.mime === 'image/png' && r.data.equals(MINIMAL_PNG_1X1),
    `path=${lastApiPath} mime=${r.mime} bytes=${r.data.length}`,
  );
}

// B-02
{
  setOutboundProxyResolver((input) =>
    input.hostname === 'cdn.example.test' ? { action: 'proxy', proxyUrl: proxySrv.url } : { action: 'direct' },
  );
  nextOpenAiPayload = () => ({ data: [{ url: 'http://cdn.example.test/ok.png' }] });
  const r = await generateImage(
    { model: 'gpt-image-1', prompt: 'cat', protocol: 'openai' },
    openAiProvCfg,
    { timeoutMs: 10_000 },
  );
  setOutboundProxyResolver(null);
  ok(
    'B-02 OpenAI 外链 url 经 outboundFetchWithCleanup 拉图验真',
    r.mime === 'image/png' && r.data.equals(MINIMAL_PNG_1X1),
    `mime=${r.mime} bytes=${r.data.length}`,
  );
}

// B-03 四路 SSRF
{
  ssrfTargetHits = 0;
  const checkBlocked = async (url, setup, cleanup) => {
    setup?.();
    try {
      nextOpenAiPayload = () => ({ data: [{ url }] });
      await generateImage({ model: 'gpt-image-1', prompt: 'cat', protocol: 'openai' }, openAiProvCfg, { timeoutMs: 10_000 });
      return 'NOT_BLOCKED';
    } catch (e) {
      return e.code || e.message;
    } finally {
      cleanup?.();
    }
  };
  const c1 = await checkBlocked(`http://127.0.0.1:${ssrfTargetSrv.port}/a.png`);
  const c1b = await checkBlocked('http://169.254.169.254/latest/meta-data');
  const c2 = await checkBlocked(`http://[::1]:${ssrfTargetSrv.port}/a.png`);
  const c3 = await checkBlocked(
    `http://rebind.example.test:${ssrfTargetSrv.port}/a.png`,
    () =>
      setOutboundTestHooks({
        guardedLookup: (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
      }),
    () => setOutboundTestHooks(null),
  );
  const c4 = await checkBlocked(
    'http://cdn.example.test/redirect-local',
    () =>
      setOutboundProxyResolver((input) =>
        input.hostname === 'cdn.example.test' ? { action: 'proxy', proxyUrl: proxySrv.url } : { action: 'direct' },
      ),
    () => setOutboundProxyResolver(null),
  );
  const isRingErr = (c) => c === 'TARGET_RING_BLOCKED' || c === 'REDIRECT_TO_LOCAL_BLOCKED';
  ok(
    'B-03 外链四路 SSRF 拦停（IPv4/IPv6/DNS rebinding/302跳内网）',
    isRingErr(c1) && isRingErr(c1b) && isRingErr(c2) && isRingErr(c3) && isRingErr(c4) && ssrfTargetHits === 0,
    `c1=${c1} c1b=${c1b} c2=${c2} c3=${c3} c4=${c4} hits=${ssrfTargetHits}`,
  );
}

// B-04
{
  setOutboundProxyResolver((input) =>
    input.hostname === 'cdn.example.test' ? { action: 'proxy', proxyUrl: proxySrv.url } : { action: 'direct' },
  );
  nextOpenAiPayload = () => ({ data: [{ url: 'http://cdn.example.test/big.png' }] });
  let errCode = '';
  try {
    await generateImage({ model: 'gpt-image-1', prompt: 'cat', protocol: 'openai' }, openAiProvCfg, { timeoutMs: 10_000 });
  } catch (e) {
    errCode = e.code;
  }
  setOutboundProxyResolver(null);
  ok('B-04 外链流式体积超 5 MiB 立即截断抛 IMAGE_TOO_LARGE', errCode === 'IMAGE_TOO_LARGE', `code=${errCode}`);
}

// B-05
{
  const blobsBefore = listAllBlobs().length;
  setOutboundProxyResolver((input) =>
    input.hostname === 'cdn.example.test' ? { action: 'proxy', proxyUrl: proxySrv.url } : { action: 'direct' },
  );
  nextOpenAiPayload = () => ({ data: [{ url: 'http://cdn.example.test/svg.png' }] });
  let errCode = '';
  try {
    await generateImage({ model: 'gpt-image-1', prompt: 'cat', protocol: 'openai' }, openAiProvCfg, { timeoutMs: 10_000 });
  } catch (e) {
    errCode = e.code;
  }
  setOutboundProxyResolver(null);
  const blobsAfter = listAllBlobs().length;
  ok(
    'B-05 伪造 image/png 的 SVG 载荷魔数拒收 INVALID_IMAGE_MIME',
    errCode === 'INVALID_IMAGE_MIME' && blobsAfter === blobsBefore,
    `code=${errCode} blobs=${blobsBefore}->${blobsAfter}`,
  );
}

// Gemini 假端点 + OAuth2 假换票端点（B-06 ~ B-08）
const geminiReqs = [];
let geminiHandler = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{}');
};
const geminiMockSrv = await startServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      /* ignore */
    }
    geminiReqs.push({ method: req.method, url: req.url || '', headers: req.headers, body });
    geminiHandler(req, res, body);
  });
});

let oauthHits = 0;
const oauthMockSrv = await startServer((req, res) => {
  req.resume();
  req.on('end', () => {
    oauthHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        access_token: `ya29.fake-gemini-img-token-${oauthHits}`,
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    );
  });
});

const geminiApiKeyCfg = {
  id: 'prov_gemini_img_apikey',
  kind: 'gemini',
  baseUrl: geminiMockSrv.url,
  apiKey: 'AIza-fake-gemini-img-key',
  extra: {},
};

// B-06
{
  geminiReqs.length = 0;
  geminiHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: 'sunset over calm sea, warm golden light' },
                { inlineData: { mimeType: 'image/png', data: MINIMAL_PNG_1X1.toString('base64') } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      }),
    );
  };
  const proto = resolveImageProtocol('gemini', 'models/gemini-2.5-flash-image-preview', 'auto');
  const r = await generateImage(
    { model: 'models/gemini-2.5-flash-image-preview', prompt: '海边日落', protocol: proto, aspectRatio: '16:9' },
    geminiApiKeyCfg,
    { timeoutMs: 10_000 },
  );
  const last = geminiReqs[geminiReqs.length - 1];
  const mods = last?.body?.generationConfig?.responseModalities;
  ok(
    'B-06 Gemini generateContent 发送 responseModalities/aspectRatio 并提取 inlineData PNG 与 revisedPrompt',
    proto === 'gemini_generate' &&
      last?.url === '/v1beta/models/gemini-2.5-flash-image-preview:generateContent' &&
      last?.headers?.['x-goog-api-key'] === 'AIza-fake-gemini-img-key' &&
      Array.isArray(mods) &&
      mods.length === 2 &&
      mods[0] === 'IMAGE' &&
      mods[1] === 'TEXT' &&
      last?.body?.generationConfig?.imageConfig?.aspectRatio === '16:9' &&
      r.protocol === 'gemini_generate' &&
      r.mime === 'image/png' &&
      r.data.equals(MINIMAL_PNG_1X1) &&
      r.revisedPrompt === 'sunset over calm sea, warm golden light',
    `url=${last?.url} mods=${JSON.stringify(mods)} ar=${last?.body?.generationConfig?.imageConfig?.aspectRatio} rev=${r.revisedPrompt}`,
  );
}

// B-07
{
  geminiReqs.length = 0;
  geminiHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        predictions: [
          {
            bytesBase64Encoded: MINIMAL_PNG_1X1.toString('base64'),
            mimeType: 'image/png',
          },
        ],
      }),
    );
  };
  const proto = resolveImageProtocol('gemini', 'imagen-3.0-generate-002', 'auto');
  const r = await generateImage(
    { model: 'imagen-3.0-generate-002', prompt: '赛博朋克雨夜', protocol: proto, aspectRatio: '4:3' },
    geminiApiKeyCfg,
    { timeoutMs: 10_000 },
  );
  const last = geminiReqs[geminiReqs.length - 1];
  ok(
    'B-07 Gemini Imagen auto 识别 imagen-3.0-generate-002 打到 :predict 并解析 bytesBase64Encoded',
    proto === 'gemini_imagen' &&
      last?.url === '/v1beta/models/imagen-3.0-generate-002:predict' &&
      last?.body?.instances?.[0]?.prompt === '赛博朋克雨夜' &&
      last?.body?.parameters?.sampleCount === 1 &&
      last?.body?.parameters?.aspectRatio === '4:3' &&
      r.protocol === 'gemini_imagen' &&
      r.mime === 'image/png' &&
      r.data.equals(MINIMAL_PNG_1X1),
    `proto=${proto} url=${last?.url} params=${JSON.stringify(last?.body?.parameters)} mime=${r.mime}`,
  );
}

// B-08
{
  const savedIso = process.env.PODCHAT_ISOLATED_TEST;
  const savedTokenUrl = process.env.PODCHAT_TEST_OAUTH_TOKEN_URL;
  process.env.PODCHAT_ISOLATED_TEST = '1';
  process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = `${oauthMockSrv.url}/token`;

  const auCredJson = JSON.stringify({
    type: 'authorized_user',
    client_id: 'cid-gemini-img-test',
    client_secret: 'csec-gemini-img-secret-999',
    refresh_token: '1//fake-refresh-token-gemini-img-888',
    quota_project_id: 'quota-proj-img',
  });
  const geminiOAuthCfg = {
    id: 'prov_gemini_img_oauth',
    kind: 'gemini',
    baseUrl: geminiMockSrv.url,
    apiKey: auCredJson,
    extra: { authMode: 'adc_authorized_user' },
  };

  try {
    // ① 首请求 401 -> 自动 forceRefresh 重试一次 -> 200 成功出图
    invalidateGoogleTokenCache(geminiOAuthCfg.id);
    oauthHits = 0;
    geminiReqs.length = 0;
    let attemptSeen = 0;
    geminiHandler = (_req, res) => {
      attemptSeen += 1;
      if (attemptSeen === 1) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Request had invalid authentication credentials.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ inlineData: { mimeType: 'image/png', data: MINIMAL_PNG_1X1.toString('base64') } }],
              },
              finishReason: 'STOP',
            },
          ],
        }),
      );
    };

    const rOk = await generateImage(
      { model: 'gemini-2.5-flash-image-preview', prompt: 'oauth 401 retry', protocol: 'gemini_generate' },
      geminiOAuthCfg,
      { timeoutMs: 10_000 },
    );
    const auth0 = geminiReqs[0]?.headers?.authorization;
    const auth1 = geminiReqs[1]?.headers?.authorization;
    const quotaHdr = geminiReqs[1]?.headers?.['x-goog-user-project'];
    const hitsAfterOk = oauthHits;
    const reqsAfterOk = geminiReqs.length;

    // ② 连续 401 报错脱敏：上游回显 Bearer token 时错误信息不含 token 原文
    invalidateGoogleTokenCache(geminiOAuthCfg.id);
    geminiReqs.length = 0;
    geminiHandler = (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid token ${req.headers.authorization || ''} refresh=1//fake-refresh-token-gemini-img-888`,
          },
        }),
      );
    };
    let errMsg = '';
    try {
      await generateImage(
        { model: 'gemini-2.5-flash-image-preview', prompt: 'oauth double 401', protocol: 'gemini_generate' },
        geminiOAuthCfg,
        { timeoutMs: 10_000 },
      );
    } catch (e) {
      errMsg = e?.message || String(e);
    }
    const leaked =
      errMsg.includes('ya29.fake-gemini-img-token-') ||
      errMsg.includes('1//fake-refresh-token-gemini-img-888') ||
      errMsg.includes('csec-gemini-img-secret-999');

    ok(
      'B-08 Gemini OAuth2 401 单次 forceRefresh 自动恢复与报错 Bearer token 脱敏',
      rOk.mime === 'image/png' &&
        rOk.data.equals(MINIMAL_PNG_1X1) &&
        hitsAfterOk === 2 &&
        reqsAfterOk === 2 &&
        auth0 === 'Bearer ya29.fake-gemini-img-token-1' &&
        auth1 === 'Bearer ya29.fake-gemini-img-token-2' &&
        quotaHdr === 'quota-proj-img' &&
        geminiReqs.length === 2 &&
        Boolean(errMsg) &&
        !leaked,
      `hits=${hitsAfterOk} reqs=${reqsAfterOk} auth0=${auth0} auth1=${auth1} leaked=${leaked}`,
    );
  } finally {
    if (savedIso === undefined) delete process.env.PODCHAT_ISOLATED_TEST;
    else process.env.PODCHAT_ISOLATED_TEST = savedIso;
    if (savedTokenUrl === undefined) delete process.env.PODCHAT_TEST_OAUTH_TOKEN_URL;
    else process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = savedTokenUrl;
  }
}

// ================================================================ C 组
console.log('\n--- C 组：工具闭环、防 N 倍喂图、view_image、WS/外部联动与多候选路由 ---');

clearCostLedger();
clearMockScripts();
clearMockImageScripts();
saveDailyBudgetConfig({ enabled: false, globalDailyCostCny: 0, byProviderCny: {} });
saveImageGenConfig({
  enabled: true,
  defaultModelKey: 'fast',
  maxPerTurn: 2,
  maxPerDay: 20,
  candidates: [
    { key: 'fast', note: '快速', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.05 },
    { key: 'hq', note: '精绘', enabled: true, provider_id: provMockB.id, model_id: 'mock-hq', estimatedCostCny: 0.3 },
  ],
});

// C-01 & C-02 & C-05
let c1ImgMsg = null;
{
  writeVisionConfig({ mode: 'vlm', provider_id: provMockA.id, model_id: 'mock-vision' });
  const wsMsgs = [];
  const extIds = [];
  const offWs = onEvent((ev) => {
    if (ev.t === 'message' && ev.msg?.kind === 'image') wsMsgs.push(ev.msg);
  });
  const offExt = onExtEvent((ev) => {
    if (ev.type === 'message_final') extIds.push(ev.msgId);
  });

  enqueueMockScript({
    text: '',
    chunkDelayMs: 0,
    toolCall: { name: 'generate_image', args: { prompt: '雪山日出极光' } },
  });
  enqueueMockScript({ text: '', chunkDelayMs: 0 }); // 只出图不说话

  const ph = repo.appendMessage({
    chatId: chat.id,
    sessionId: session.id,
    senderKind: 'agent',
    senderId: agentA.id,
    kind: 'text',
    status: 'queued',
    roundToken: 'rt_c01',
    body: { text: '' },
  });

  const turnRes = await runTurn({
    chat,
    agent: agentA,
    sessionId: session.id,
    roundToken: 'rt_c01',
    triggerText: '帮我画一张雪山日出',
    msgId: ph.id,
    brakeEpoch: currentBrakeEpoch(chat.id),
  });
  offWs();
  offExt();

  const allMsgs = repo.visibleMessages(chat.id, { limit: 50 });
  c1ImgMsg = allMsgs.find((m) => m.kind === 'image' && m.round_token === 'rt_c01');
  const turnMsg = repo.getMessage(ph.id);
  const vlmLedgerRows = db.prepare("SELECT COUNT(*) AS c FROM cost_ledger WHERE kind = 'vision'").get();

  ok(
    'C-01 无正文仅出图落盘 kind=image 且不误判 empty_completion',
    turnRes.ok &&
      turnRes.delivered === true &&
      turnMsg?.body?.turn_outcome !== 'empty_completion' &&
      !!c1ImgMsg &&
      c1ImgMsg.body.attachments?.[0]?.image === true &&
      c1ImgMsg.body.generated?.modelKey === 'fast',
    `delivered=${turnRes.delivered} outcome=${turnMsg?.body?.turn_outcome ?? 'none'} imgId=${c1ImgMsg?.id ?? 'none'}`,
  );

  ok(
    'C-02 vlm 模式下产图预填 imageText 且 0 次 VLM 识图调用',
    Array.isArray(c1ImgMsg?.body?.imageText) &&
      c1ImgMsg.body.imageText[0]?.includes('AI 生成图片') &&
      Number(vlmLedgerRows?.c ?? 0) === 0,
    `imageText=${JSON.stringify(c1ImgMsg?.body?.imageText)} vlmCalls=${vlmLedgerRows?.c}`,
  );

  ok(
    'C-05 WS 广播 image 消息且触发 notifyExtMessageFinalized',
    wsMsgs.some((m) => m.id === c1ImgMsg?.id && m.body?.attachments?.[0]?.image === true) &&
      extIds.includes(c1ImgMsg?.id),
    `ws=${wsMsgs.length} extHit=${extIds.includes(c1ImgMsg?.id)}`,
  );
}

// C-03 & C-04
{
  const picked = repo.visibleMessages(chat.id, { limit: 50 });
  const sameRoundPlan = planInlineImages({
    picked,
    roundTokens: ['rt_c01'],
    agentId: agentB.id,
    decision: { capable: true, effective: 'self' },
  });
  const nextRoundPlan = planInlineImages({
    picked,
    roundTokens: ['rt_c02', 'rt_c01'],
    agentId: agentB.id,
    decision: { capable: true, effective: 'self' },
  });
  ok(
    'C-03 同轮与跨轮对 AI 生图消息跳过自动 inline 原图（防 N 倍喂图）',
    c1ImgMsg?.round_token === 'rt_c01' &&
      sameRoundPlan.images.length === 0 &&
      nextRoundPlan.images.length === 0,
    `sameRound=${sameRoundPlan.images.length} nextRound=${nextRoundPlan.images.length}`,
  );

  const viewRes = await viewImage({
    chatId: chat.id,
    sessionId: session.id,
    rawId: c1ImgMsg.id.slice(-8),
    index: 0,
    capable: true,
    inContext: new Set(),
    state: newViewImageState(),
    maxPerTurn: 4,
  });
  ok(
    'C-04 历史产图通过 view_image 短码按需调出原图',
    viewRes.ok === true && viewRes.mode === 'attached' && viewRes.msgId === c1ImgMsg.id,
    `ok=${viewRes.ok} mode=${viewRes.mode}`,
  );
}

// C-06
{
  clearCostLedger();
  const oFast = await runImageGenTool(
    { prompt: '森林小屋' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_c06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const oHq = await runImageGenTool(
    { prompt: '星空城堡', model: 'hq' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_c06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const oGhost = await runImageGenTool(
    { prompt: '幽灵', model: 'ghost' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_c06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );

  // 破坏 provMockB 为不支持生图的 anthropic，触发 IMAGE_MODEL_UNAVAILABLE
  repo.updateProvider(provMockB.id, { kind: 'anthropic' });
  const schemaAfterBreak = buildImageGenToolSchema(readImageGenConfig());
  const oUnavail = await runImageGenTool(
    { prompt: '坏掉的候选', model: 'hq' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_c06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  repo.updateProvider(provMockB.id, { kind: 'mock' });

  const ledger = db.prepare("SELECT provider_id, model_id, cost, detail FROM cost_ledger WHERE kind = 'other' ORDER BY id ASC").all();
  const msgFast = repo.getMessage(oFast.result.msgId);
  const msgHq = repo.getMessage(oHq.result.msgId);

  ok(
    'C-06 默认/指定候选归属 + UNKNOWN_IMAGE_MODEL + IMAGE_MODEL_UNAVAILABLE',
    oFast.ok &&
      oHq.ok &&
      msgFast?.body?.generated?.modelKey === 'fast' &&
      msgHq?.body?.generated?.modelKey === 'hq' &&
      ledger.length === 2 &&
      ledger[0].provider_id === provMockA.id &&
      ledger[0].detail.includes('key=fast') &&
      ledger[1].provider_id === provMockB.id &&
      ledger[1].detail.includes('key=hq') &&
      oGhost.ok === false &&
      oGhost.result.code === 'UNKNOWN_IMAGE_MODEL' &&
      !('model' in schemaAfterBreak.parameters.properties) &&
      oUnavail.ok === false &&
      oUnavail.result.code === 'IMAGE_MODEL_UNAVAILABLE',
    `ledger=${ledger.length} ghost=${oGhost.result.code} unavail=${oUnavail.result.code}`,
  );
}

// ================================================================ D 组
console.log('\n--- D 组：并发屏障、stickyDebt 持久化、刹车防孤儿与跨 provider 隔离 ---');

// D-01 Deferred barrier
{
  clearCostLedger();
  clearMockImageScripts();
  saveImageGenConfig({
    enabled: true,
    defaultModelKey: 'fast',
    maxPerTurn: 4,
    maxPerDay: 2,
    candidates: [
      { key: 'fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.05 },
    ],
  });
  const barrier = makeDeferred();
  enqueueMockImageScript({ barrier: barrier.promise });
  enqueueMockImageScript({ barrier: barrier.promise });

  const callOne = (idx) =>
    runImageGenTool(
      { prompt: `并发图 ${idx}` },
      { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d01', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
    );

  const p1 = callOne(1);
  const p2 = callOne(2);
  await new Promise((r) => setTimeout(r, 30));
  const midSnap = (await app.inject({ method: 'GET', url: '/api/cost/daily' })).json();
  const r3 = await callOne(3);
  barrier.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  const endSnap = (await app.inject({ method: 'GET', url: '/api/cost/daily' })).json();

  ok(
    'D-01 Deferred barrier 真并发屏障预占与第 3 路拒 IMAGE_DAILY_LIMIT',
    midSnap.imageGen.reservedCount === 2 &&
      r3.ok === false &&
      r3.result.code === 'IMAGE_DAILY_LIMIT' &&
      r1.ok &&
      r2.ok &&
      endSnap.imageGen.reservedCount === 0 &&
      endSnap.imageGen.count === 2,
    `midRes=${midSnap.imageGen.reservedCount} r3=${r3.result.code} endCount=${endSnap.imageGen.count}`,
  );
}

// D-02 stickyDebt 落盘 + 重载 + 磁盘不可写降级 + 刹车防孤儿
{
  clearCostLedger();
  clearMockImageScripts();
  saveImageGenConfig({
    enabled: true,
    defaultModelKey: 'fast',
    maxPerTurn: 4,
    maxPerDay: 1,
    candidates: [
      { key: 'fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.5 },
    ],
  });

  // ① recordCost 连续抛错 -> 落盘 budget-sticky-debt.json
  setImageGenTestHooksForTest({
    recordCost: () => {
      throw new Error('simulated sqlite busy');
    },
  });
  const rFailLedger = await runImageGenTool(
    { prompt: '写账失败测试' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d02', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  setImageGenTestHooksForTest(null);

  const debtPath = path.join(dataDir(), 'budget-sticky-debt.json');
  const debtExists = fs.existsSync(debtPath);
  reloadStickyDebtForTest();
  const blockedAfterReload = await runImageGenTool(
    { prompt: '重载后应被欠账拦截' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d02', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );

  // 极端磁盘不可写降级内存滞留
  clearCostLedger();
  setStickyDebtPersistErrorForTest(true);
  setImageGenTestHooksForTest({
    recordCost: () => {
      throw new Error('simulated sqlite busy 2');
    },
  });
  await runImageGenTool(
    { prompt: '双写失败降级内存' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d02b', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  setImageGenTestHooksForTest(null);
  setStickyDebtPersistErrorForTest(false);
  const memSnap = getDailyBudgetSnapshot({ maxPerDay: 1, hasUnpriced: false });

  // ② 落盘前触发群刹车：保留实费账单、0 孤儿 Blob、0 新消息
  clearCostLedger();
  const chatBrake = repo.insertChat({ kind: 'dm', title: '刹车防孤儿', members: [agentA.id] });
  const sessBrake = repo.activeSession(chatBrake.id);
  const epochBefore = currentBrakeEpoch(chatBrake.id);
  const uniquePng = Buffer.concat([MINIMAL_PNG_1X1, Buffer.from('unique-brake-orphan-test')]);
  enqueueMockImageScript({ data: uniquePng });
  const blobsBeforeBrake = listAllBlobs().length;
  setImageGenTestHooksForTest({
    beforePersist: () => {
      engageChatBrake(chatBrake.id, { reason: 'test_brake' });
    },
  });
  const rBraked = await runImageGenTool(
    { prompt: '刹车前返图' },
    { chatId: chatBrake.id, sessionId: sessBrake.id, agentId: agentA.id, roundToken: 'rt_d02c', brakeEpoch: epochBefore, generatedImages: [] },
  );
  setImageGenTestHooksForTest(null);
  const blobsAfterBrake = listAllBlobs().length;
  const brakeMsgs = repo.visibleMessages(chatBrake.id, { limit: 20 });
  const brakeSpend = dailySpend();

  ok(
    'D-02 stickyDebt 原子持久化/重载 + 双写失败降级 + 刹车 0 孤儿 Blob',
    rFailLedger.ok &&
      debtExists &&
      blockedAfterReload.ok === false &&
      blockedAfterReload.result.code === 'IMAGE_DAILY_LIMIT' &&
      memSnap.imageGen.stickyDebtCount === 1 &&
      rBraked.ok === false &&
      rBraked.result.code === 'ABORTED' &&
      blobsAfterBrake === blobsBeforeBrake &&
      brakeMsgs.length === 0 &&
      brakeSpend.imageCount === 1,
    `debtFile=${debtExists} reloadCode=${blockedAfterReload.result.code} memDebt=${memSnap.imageGen.stickyDebtCount} blobs=${blobsBeforeBrake}->${blobsAfterBrake} billed=${brakeSpend.imageCount}`,
  );
}

// D-03 POST /api/image-gen/test 全路径、防压价、零价防绕闸、限流、预算闸与 Vault 锁定
{
  clearCostLedger();
  clearMockImageScripts();
  resetImageGenTestRateLimitForTest();
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 20, byProviderCny: {} });

  let bypassHits = 0;
  const bypassSrv = await startServer((req, res) => {
    bypassHits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: MINIMAL_PNG_1X1.toString('base64') }] }));
    });
  });
  const provOpenAiBypass = repo.insertProvider({
    kind: 'openai',
    label: 'OpenAI-BypassCheck',
    base_url: `${bypassSrv.url}/v1/chat/completions`,
  });

  // 配置 fast (默认, 0.05) + hq (非默认, 0.30) + openai_priced (非 mock, 0.25)
  await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: {
      enabled: true,
      defaultModelKey: 'fast',
      maxPerDay: 20,
      candidates: [
        { key: 'fast', note: '快图', enabled: true, provider_id: provMockA.id, model_id: 'm-fast', estimatedCostCny: 0.05 },
        { key: 'hq', note: '精绘', enabled: true, provider_id: provMockB.id, model_id: 'm-hq', estimatedCostCny: 0.3 },
        { key: 'openai_priced', note: '云端', enabled: true, provider_id: provOpenAiBypass.id, model_id: 'gpt-image-1', estimatedCostCny: 0.25 },
      ],
    },
  });

  // ① 指定 modelKey='hq' 测试非默认候选
  const rHq = await app.inject({
    method: 'POST',
    url: '/api/image-gen/test',
    payload: { modelKey: 'hq' },
  });
  const jHq = rHq.json();
  const rowHq = db.prepare("SELECT cost, detail, model_id FROM cost_ledger WHERE kind = 'other' ORDER BY id DESC LIMIT 1").get();

  // ② 传 modelKey='hq' 试图压价 estimatedCostCny: 0 → 强制沿用 0.30
  const rNoLower = await app.inject({
    method: 'POST',
    url: '/api/image-gen/test',
    payload: { modelKey: 'hq', estimatedCostCny: 0 },
  });
  const jNoLower = rNoLower.json();
  const rowNoLower = db.prepare("SELECT cost, detail FROM cost_ledger WHERE kind = 'other' ORDER BY id DESC LIMIT 1").get();

  // ③ 全定价 + maxPerDay === 0 下，纯临时覆盖非 mock provider 且传 estimatedCostCny: 0 → 400 UNPRICED_TEST_REQUIRES_DAILY_LIMIT 且 0 上游请求
  resetImageGenTestRateLimitForTest();
  const putZeroDay = await app.inject({
    method: 'PUT',
    url: '/api/image-gen',
    payload: { maxPerDay: 0 },
  });
  const rBypass = await app.inject({
    method: 'POST',
    url: '/api/image-gen/test',
    payload: { provider_id: provOpenAiBypass.id, model_id: 'gpt-image-1', estimatedCostCny: 0 },
  });
  const jBypass = rBypass.json();

  // ④ 命中 maxPerDay 返回 429 含 retryAfterMidnightSec
  clearCostLedger();
  resetImageGenTestRateLimitForTest();
  await app.inject({ method: 'PUT', url: '/api/image-gen', payload: { maxPerDay: 1 } });
  const rDay1 = await app.inject({ method: 'POST', url: '/api/image-gen/test', payload: {} });
  const rDay2 = await app.inject({ method: 'POST', url: '/api/image-gen/test', payload: {} });
  const jDay2 = rDay2.json();

  // ⑤ 1 分钟内连续第 6 次调用返回 429 RATE_LIMITED
  clearCostLedger();
  resetImageGenTestRateLimitForTest();
  await app.inject({ method: 'PUT', url: '/api/image-gen', payload: { maxPerDay: 20 } });
  const rateStatuses = [];
  for (let i = 0; i < 5; i++) {
    const rr = await app.inject({ method: 'POST', url: '/api/image-gen/test', payload: {} });
    rateStatuses.push(rr.statusCode);
  }
  const rRate6 = await app.inject({ method: 'POST', url: '/api/image-gen/test', payload: {} });
  const jRate6 = rRate6.json();

  // ⑥ 目标非 mock provider 且 Vault 锁定返回 423 VAULT_LOCKED 且 0 预占 0 记账
  clearCostLedger();
  resetImageGenTestRateLimitForTest();
  keyring.lock();
  const rLocked = await app.inject({
    method: 'POST',
    url: '/api/image-gen/test',
    payload: { modelKey: 'openai_priced' },
  });
  const jLocked = rLocked.json();
  const spendAfterLocked = dailySpend();
  const snapAfterLocked = getDailyBudgetSnapshot({ maxPerDay: 20, hasUnpriced: false });
  keyring.setKek(Buffer.alloc(32, 7));

  await bypassSrv.close();
  saveDailyBudgetConfig({ enabled: false, globalDailyCostCny: 0, byProviderCny: {} });

  ok(
    'D-03 POST /api/image-gen/test 计价/防压价/零价防绕闸/日限/限流/Vault 锁定',
    rHq.statusCode === 200 &&
      jHq.ok === true &&
      jHq.modelKey === 'hq' &&
      Math.abs(jHq.estimatedCostUsedCny - 0.3) < 1e-6 &&
      jHq.unpriced === false &&
      Math.abs(Number(rowHq?.cost) - 0.3) < 1e-6 &&
      String(rowHq?.detail).includes('key=hq') &&
      String(rowHq?.detail).includes('source=test') &&
      rNoLower.statusCode === 200 &&
      jNoLower.ok === true &&
      Math.abs(jNoLower.estimatedCostUsedCny - 0.3) < 1e-6 &&
      Math.abs(Number(rowNoLower?.cost) - 0.3) < 1e-6 &&
      putZeroDay.statusCode === 200 &&
      rBypass.statusCode === 400 &&
      jBypass.error === 'UNPRICED_TEST_REQUIRES_DAILY_LIMIT' &&
      bypassHits === 0 &&
      rDay1.statusCode === 200 &&
      rDay2.statusCode === 429 &&
      jDay2.code === 'IMAGE_DAILY_LIMIT' &&
      typeof jDay2.retryAfterMidnightSec === 'number' &&
      jDay2.retryAfterMidnightSec > 0 &&
      rateStatuses.every((s) => s === 200) &&
      rRate6.statusCode === 429 &&
      jRate6.error === 'RATE_LIMITED' &&
      rLocked.statusCode === 423 &&
      jLocked.error === 'VAULT_LOCKED' &&
      spendAfterLocked.imageCount === 0 &&
      snapAfterLocked.imageGen.reservedCount === 0,
    `hq=${rHq.statusCode}/${jHq.estimatedCostUsedCny} noLower=${jNoLower.estimatedCostUsedCny} bypass=${rBypass.statusCode}/${jBypass.error}/hits=${bypassHits} day2=${rDay2.statusCode}/${jDay2.code} rate6=${rRate6.statusCode}/${jRate6.error} lock=${rLocked.statusCode}/${jLocked.error}`,
  );
}

// D-04
{
  clearCostLedger();
  clearMockImageScripts();
  saveImageGenConfig({
    enabled: true,
    defaultModelKey: 'fast',
    maxPerTurn: 1,
    maxPerDay: 20,
    candidates: [
      { key: 'fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.05 },
    ],
  });
  const genList = [];
  const t1 = await runImageGenTool(
    { prompt: '第一张' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d04', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: genList },
  );
  const t2 = await runImageGenTool(
    { prompt: '第二张' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d04', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: genList },
  );
  ok(
    'D-04 单轮 maxPerTurn=1 第 2 次返 IMAGE_TURN_LIMIT',
    t1.ok && t2.ok === false && t2.result.code === 'IMAGE_TURN_LIMIT',
    `t1=${t1.ok} t2=${t2.result.code}`,
  );
}

// D-05
{
  clearCostLedger();
  clearMockImageScripts();
  saveImageGenConfig({
    enabled: true,
    defaultModelKey: 'fast',
    maxPerTurn: 2,
    maxPerDay: 1,
    candidates: [
      { key: 'fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.1 },
    ],
  });
  enqueueMockImageScript({ error: { code: 'UPSTREAM_ERROR', message: 'boom' } });
  const failRes = await runImageGenTool(
    { prompt: '上游失败' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d05', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const afterFail = dailySpend();
  const okAfter = await runImageGenTool(
    { prompt: '重试成功' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d05', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  ok(
    'D-05 阶段 2 上游失败释放 lease 且 0 记账 0 欠账，随后可正常出图',
    failRes.ok === false && afterFail.imageCount === 0 && okAfter.ok === true,
    `fail=${failRes.result.code} afterFailCount=${afterFail.imageCount} retryOk=${okAfter.ok}`,
  );
}

// D-06
{
  clearCostLedger();
  clearMockImageScripts();
  saveImageGenConfig({
    enabled: true,
    defaultModelKey: 'fast',
    maxPerTurn: 4,
    maxPerDay: 20,
    candidates: [
      { key: 'fast', enabled: true, provider_id: provMockA.id, model_id: 'mock-fast', estimatedCostCny: 0.05 },
      { key: 'hq', enabled: true, provider_id: provMockB.id, model_id: 'mock-hq', estimatedCostCny: 0.3 },
    ],
  });
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 0, byProviderCny: { [provMockB.id]: 0.3 } });

  const hq1 = await runImageGenTool(
    { prompt: '精绘1', model: 'hq' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const hq2 = await runImageGenTool(
    { prompt: '精绘2', model: 'hq' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const fast1 = await runImageGenTool(
    { prompt: '切回默认' },
    { chatId: chat.id, sessionId: session.id, agentId: agentA.id, roundToken: 'rt_d06', brakeEpoch: currentBrakeEpoch(chat.id), generatedImages: [] },
  );
  const snap = (await app.inject({ method: 'GET', url: '/api/cost/daily' })).json();
  ok(
    'D-06 多候选跨 provider 日预算隔离与精确归属',
    hq1.ok &&
      hq2.ok === false &&
      hq2.result.code === 'PROVIDER_DAILY_BUDGET_EXCEEDED' &&
      fast1.ok &&
      Math.abs((snap.byProvider[provMockB.id]?.spentCny ?? 0) - 0.3) < 1e-6 &&
      Math.abs((snap.byProvider[provMockA.id]?.spentCny ?? 0) - 0.05) < 1e-6,
    `hq2=${hq2.result.code} fast1=${fast1.ok} provB=${snap.byProvider[provMockB.id]?.spentCny} provA=${snap.byProvider[provMockA.id]?.spentCny}`,
  );
}

// ================================================================ E 组
console.log('\n--- E 组：对话预占与多跳重查、按 provider 拦截、跨午夜时钟、后台跳过与 GLOB ---');

// E-01
{
  clearCostLedger();
  clearMockScripts();
  // 给 mock-echo 配高单价：1000 元 / 百万 token => 200 tokens = 0.2 元
  upsertPrice({ provider_id: provMockA.id, model_id: 'mock-echo', price_in: 1000, price_out: 1000 });
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 1.0, byProviderCny: {} });
  // 写入 0.8 API 流水 + 50.0 manual 手工账（manual 不计入）
  recordCost({ kind: 'chat', providerId: provMockA.id, modelId: 'mock-echo', cost: 0.8, tokensIn: 10, tokensOut: 10 });
  recordCost({ kind: 'manual', cost: 50.0, detail: '前期手工账' });

  // ① 并发保守预占：每次预占 > 0.2（因 estOut=512 * 1000 / 1e6 = 0.512）=> 0.8 + 0.512 > 1.0 拦住
  const conc1 = await acquireDailyBudget({ providerId: provMockA.id, reserveCny: 0.15, kind: 'chat' });
  const conc2 = await acquireDailyBudget({ providerId: provMockA.id, reserveCny: 0.15, kind: 'chat' });
  if (conc1.ok) await conc1.lease.release();

  // ② 多跳工具循环：第 1 跳花 0.25 触顶（0.8 + 0.25 = 1.05 >= 1.0），第 2 跳前重查熔断，保留第 1 跳可见输出
  upsertPrice({ provider_id: provMockA.id, model_id: 'mock-echo', price_in: 100, price_out: 100 }); // 预占约 0.06 < 0.2 放行第 1 跳
  enqueueMockScript({
    text: '第一跳已说出的正文',
    chunkDelayMs: 0,
    toolCall: { name: 'memory_search', args: { query: 'test' } },
    usage: { tokens_in: 1500, tokens_out: 1000 }, // 2500 * 100 / 1e6 = 0.25 元 => 0.8 + 0.25 = 1.05 >= 1.0
  });
  enqueueMockScript({ text: '不该跑到的第二跳', chunkDelayMs: 0 });
  const phE1 = repo.appendMessage({
    chatId: chat.id,
    sessionId: session.id,
    senderKind: 'agent',
    senderId: agentA.id,
    kind: 'text',
    status: 'queued',
    roundToken: 'rt_e01',
    body: { text: '' },
  });
  const e1Turn = await runTurn({
    chat,
    agent: agentA,
    sessionId: session.id,
    roundToken: 'rt_e01',
    triggerText: '测试多跳日预算',
    msgId: phE1.id,
    brakeEpoch: currentBrakeEpoch(chat.id),
  });

  ok(
    'E-01 忽略 manual 手工账 + 并发预占防穿透 + 多跳中途熔断保留可见产出',
    conc1.ok === true &&
      conc2.ok === false &&
      conc2.code === 'DAILY_BUDGET_EXCEEDED' &&
      e1Turn.status === 'done' &&
      e1Turn.text.includes('第一跳已说出的正文') &&
      !e1Turn.text.includes('不该跑到的第二跳') &&
      e1Turn.dailyBudgetExceeded?.code === 'DAILY_BUDGET_EXCEEDED' &&
      typeof e1Turn.dailyBudgetExceeded?.retryAfterMidnightSec === 'number',
    `conc2=${conc2.ok ? 'ok' : conc2.code} text=${e1Turn.text} exceeded=${e1Turn.dailyBudgetExceeded?.code}`,
  );
}

// E-02
{
  clearCostLedger();
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 0, byProviderCny: { [provMockA.id]: 0.5 } });
  recordCost({ kind: 'chat', providerId: provMockA.id, modelId: 'mock-echo', cost: 0.5, tokensIn: 10, tokensOut: 10 });
  const rA = await acquireDailyBudget({ providerId: provMockA.id, reserveCny: 0.01, kind: 'chat' });
  const rB = await acquireDailyBudget({ providerId: provMockB.id, reserveCny: 0.01, kind: 'chat' });
  if (rB.ok) await rB.lease.release();
  ok(
    'E-02 按 provider 日预算硬拦隔离（provA 拦，provB 放行）',
    rA.ok === false && rA.code === 'PROVIDER_DAILY_BUDGET_EXCEEDED' && rB.ok === true,
    `rA=${rA.ok ? 'ok' : rA.code} rB=${rB.ok}`,
  );
}

// E-03 假时钟跨午夜
{
  clearCostLedger();
  saveDailyBudgetConfig({ enabled: false, globalDailyCostCny: 0, byProviderCny: {} });
  let fakeNow = new Date(2026, 11, 29, 23, 59, 59, 500).getTime();
  setBudgetClockForTest(() => fakeNow);

  const l1 = await acquireImageGenLease({ providerId: provMockA.id, estimatedCostCny: 0.1, maxImagesPerDay: 2 });
  fakeNow = new Date(2026, 11, 30, 0, 0, 1, 0).getTime();
  const l2 = await acquireImageGenLease({ providerId: provMockA.id, estimatedCostCny: 0.1, maxImagesPerDay: 2 });
  fakeNow = new Date(2026, 11, 30, 0, 0, 2, 0).getTime();

  await l1.lease.commitAndRelease((atMs) => {
    recordCost({
      kind: 'other',
      at: atMs,
      providerId: provMockA.id,
      modelId: 'mock-fast',
      cost: 0.1,
      recordZero: true,
      detail: 'image_gen:v1 key=fast protocol=mock size=1024x1024 source=tool',
    });
  });

  const snapMid = getDailyBudgetSnapshot({ maxPerDay: 2, hasUnpriced: false });
  await l2.lease.release();
  const snapEnd = getDailyBudgetSnapshot({ maxPerDay: 2, hasUnpriced: false });
  const rowD2 = db.prepare("SELECT at, detail FROM cost_ledger WHERE kind = 'other' ORDER BY id DESC LIMIT 1").get();
  setBudgetClockForTest(null);

  ok(
    'E-03 跨午夜时钟 leaseId 精确清理与零双扣/零双免',
    l1.ok &&
      l2.ok &&
      rowD2?.at === new Date(2026, 11, 30, 0, 0, 2, 0).getTime() &&
      purposeOf('other', rowD2?.detail) === 'image_gen' &&
      snapMid.imageGen.count === 1 &&
      snapMid.imageGen.reservedCount === 1 &&
      snapEnd.imageGen.count === 1 &&
      snapEnd.imageGen.reservedCount === 0,
    `midCount=${snapMid.imageGen.count} midRes=${snapMid.imageGen.reservedCount} endRes=${snapEnd.imageGen.reservedCount}`,
  );
}

// E-04 未定价对话口径 + includeBackground 优雅跳过
{
  clearCostLedger();
  clearMockScripts();
  const unpricedAgent = repo.insertAgent({
    name: '未定价助手',
    handle: 'unpriced_a',
    persona: '测试',
    provider_id: provMockB.id,
    model_id: 'unpriced-model',
  });
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 1.0, byProviderCny: {}, includeBackground: false });
  const snapNote = (await app.inject({ method: 'GET', url: '/api/cost/daily' })).json();
  // 未触顶放行未定价
  const uOk = await acquireDailyBudget({ providerId: provMockB.id, reserveCny: 0, kind: 'chat' });
  if (uOk.ok) await uOk.lease.release();
  // 触顶后拦截未定价
  recordCost({ kind: 'chat', providerId: provMockA.id, modelId: 'mock-echo', cost: 1.0, tokensIn: 10, tokensOut: 10 });
  const uBlocked = await acquireDailyBudget({ providerId: provMockB.id, reserveCny: 0, kind: 'chat' });

  // 后台任务：includeBackground: false 放行，true 优雅跳过
  const bgChat = repo.insertChat({ kind: 'group', title: '后台测试', members: [unpricedAgent.id] });
  const bgSess = repo.activeSession(bgChat.id);
  for (let i = 0; i < 4; i++) {
    repo.appendMessage({
      chatId: bgChat.id,
      sessionId: bgSess.id,
      senderKind: 'user',
      senderId: 'user',
      kind: 'text',
      status: 'done',
      roundToken: `rt_bg_${i}`,
      body: { text: `12-29 测试消息 ${i}` },
    });
  }
  saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 1.0, includeBackground: true });
  const sumSkip = await summarizeSession(bgSess.id);
  const refSkip = await reflect(bgChat.id, { source: 'manual' });
  const gateSkip = await runGate(
    unpricedAgent,
    {
      chat: bgChat,
      session: bgSess,
      rules: repo.chatRules(bgChat),
      roundToken: 'rt_bg_gate',
      brakeEpoch: currentBrakeEpoch(bgChat.id),
    },
    'llm',
  );
  const visMsg = repo.appendMessage({
    chatId: bgChat.id,
    sessionId: bgSess.id,
    senderKind: 'user',
    senderId: 'user',
    kind: 'image',
    status: 'done',
    roundToken: 'rt_bg_vis',
    body: { text: '', attachments: [{ blob: 'dummy', mime: 'image/png', name: 'a.png' }] },
  });
  const visSkip = await describeAttachments(visMsg.id);

  ok(
    'E-04 未定价对话口径与 includeBackground=true 后台优雅跳过',
    uOk.ok === true &&
      uBlocked.ok === false &&
      uBlocked.code === 'DAILY_BUDGET_EXCEEDED' &&
      String(snapNote.unpricedNote).includes('未定价模型') &&
      sumSkip.ok === false &&
      sumSkip.reason === 'daily_budget_exceeded' &&
      refSkip.ok === false &&
      String(refSkip.skipped).includes('DAILY_BUDGET_EXCEEDED') &&
      gateSkip.speak === false &&
      gateSkip.reason === 'daily_budget_exceeded' &&
      visSkip.skipped === 'daily_budget_exceeded',
    `sum=${sumSkip.reason} ref=${refSkip.skipped} gate=${gateSkip.reason} vis=${visSkip.skipped}`,
  );
}

// E-05 干扰行 imageXgen:v1
{
  clearCostLedger();
  recordCost({
    kind: 'other',
    providerId: provMockA.id,
    modelId: 'x',
    cost: 0,
    recordZero: true,
    detail: 'imageXgen:v1 key=fake',
  });
  const sp = dailySpend();
  const purp = purposeOf('other', 'imageXgen:v1');
  ok(
    'E-05 SQL GLOB 与 purposeOf 严格区分 imageXgen:v1 干扰行',
    sp.imageCount === 0 && purp !== 'image_gen',
    `imageCount=${sp.imageCount} purpose=${purp}`,
  );
}

// ================================================================ F 组
console.log('\n--- F 组：静态守卫不变量与前端接线校核 ---');

// F-01
{
  const rootDir = path.resolve(import.meta.dirname, '..');
  const routeSnap = JSON.parse(fs.readFileSync(path.join(rootDir, 'scripts/fixtures/routes-snapshot.json'), 'utf8'));
  const allSnapRoutes = Object.values(routeSnap.domains).flat().map(([m, p]) => `${m} ${p}`);
  const expectedNewRoutes = [
    'GET /api/image-gen',
    'PUT /api/image-gen',
    'POST /api/image-gen/test',
    'GET /api/cost/budget',
    'PUT /api/cost/budget',
    'GET /api/cost/daily',
  ];
  const routesOk =
    routeSnap.total >= 155 &&
    allSnapRoutes.length === routeSnap.total &&
    expectedNewRoutes.every((r) => allSnapRoutes.includes(r));

  const packSrc = fs.readFileSync(path.join(rootDir, 'scripts/pack-portable.mjs'), 'utf8');
  const packOk = /FORBIDDEN[\s\S]*budget-sticky-debt\\\.json/.test(packSrc);

  const settingsDecls = JSON.parse(fs.readFileSync(path.join(rootDir, 'scripts/fixtures/settings-decls.json'), 'utf8'));
  const settingsDir = path.join(rootDir, 'apps/web/src/components/settings');
  const settingsFiles = fs.readdirSync(settingsDir).filter((n) => n.endsWith('.tsx')).sort();
  const defRe = /^(?:export )?(?:async )?(?:function|const|type|interface)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  const gotDecls = new Set();
  for (const n of settingsFiles) {
    const src = fs.readFileSync(path.join(settingsDir, n), 'utf8');
    for (const m of src.matchAll(defRe)) gotDecls.add(m[1]);
  }
  const settingsSyncOk =
    settingsDecls.total === gotDecls.size &&
    settingsDecls.decls.length === settingsDecls.total &&
    settingsDecls.decls.every((d) => gotDecls.has(d.name)) &&
    gotDecls.has('ImageGenCard') &&
    gotDecls.has('DailyBudgetCard');

  const bubbleSrc = fs.readFileSync(path.join(rootDir, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
  const pluginsTabSrc = fs.readFileSync(path.join(settingsDir, 'PluginsTab.tsx'), 'utf8');
  const visionTabSrc = fs.readFileSync(path.join(settingsDir, 'VisionTab.tsx'), 'utf8');
  const costTabSrc = fs.readFileSync(path.join(settingsDir, 'CostTab.tsx'), 'utf8');
  const frontendWiredOk =
    bubbleSrc.includes('AI 生成') &&
    bubbleSrc.includes('retryAfterMidnightSec') &&
    pluginsTabSrc.includes('<ImageGenCard') &&
    !visionTabSrc.includes('<ImageGenCard') &&
    costTabSrc.includes('<DailyBudgetCard');

  ok(
    'F-01 静态不变量与前端接线（155 路由 / pack FORBIDDEN / settings-decls 同步 / UI 接线）',
    routesOk && packOk && settingsSyncOk && frontendWiredOk,
    `routes=${routesOk}(${routeSnap.total}) pack=${packOk} settings=${settingsSyncOk}(${gotDecls.size}/${settingsDecls.total}) ui=${frontendWiredOk}`,
  );
}

// 清理
await openAiMockSrv.close();
await geminiMockSrv.close();
await oauthMockSrv.close();
await ssrfTargetSrv.close();
await proxySrv.close();
await resetOutboundAgents();
await app.close();

const passed = results.filter((r) => r.pass).length;
const total = results.length;
console.log(`\n生图与按日预算：${passed}/${total} 通过`);
if (passed !== total) {
  process.exit(1);
}
