// v1.20.2 验收 · L3 记忆分类重组、去重治理与可调字数上限（A~E 组 20 项硬断言）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-l3-memory-reorg.mjs
//
// Created by Zhiyu (知鱼)
// Executive Produced by June
import './lib/isolate.mjs';
import { useDataDir, assertIsolated } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'l3-memory-reorg-data');
fs.rmSync(DATA, { recursive: true, force: true });
useDataDir(DATA);
assertIsolated();

const { migrate } = await import('../apps/server/src/db/index.ts');
migrate();

const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const {
  insertAgent,
  getAgent,
  insertChat,
  insertProvider,
  activeSession,
  appendMessage,
  listMembers,
} = await import('../apps/server/src/core/repo.ts');
const {
  readCoreBlocks,
  writeCoreBlock,
  rollbackCoreBlock,
  coreBlockHistory,
  insertMemory,
  retrieve,
  checkCoreDedupe,
} = await import('../apps/server/src/core/memory.ts');
const {
  CORE_LIMIT_DEFAULTS,
  CORE_LIMIT_TOTAL_MAX,
  CORE_LIMIT_SINGLE_MAX,
  CORE_LIMIT_PERSONA_MIN,
  readCoreLimitsRecord,
} = await import('../apps/server/src/core/core-limits.ts');
const { assemble, renderCoreBlocks, SKELETON_MAX_CHARS } = await import('../apps/server/src/core/context.ts');
const { runMemoryTool, buildMemoryTools } = await import('../apps/server/src/core/tools.ts');
const { FILE_TOOLS } = await import('../apps/server/src/core/filetools.ts');
const { WEB_TOOLS } = await import('../apps/server/src/core/websearch.ts');
const { buildTurnTools, runTurn } = await import('../apps/server/src/core/turn.ts');
const { currentBrakeEpoch } = await import('../apps/server/src/core/brake-control.ts');
const { capabilitiesFor } = await import('../apps/server/src/providers/index.ts');
const { enqueueMockScript, clearMockScripts } = await import('../apps/server/src/providers/mock.ts');
const { onEvent } = await import('../apps/server/src/core/bus.ts');
const { writeUserProfile } = await import('../apps/server/src/core/user.ts');

const MOCK_CAPS = capabilitiesFor('mock');
function assembleFor(chat, agent, currentText) {
  return assemble({
    chat,
    agent,
    members: listMembers(chat.id),
    caps: MOCK_CAPS,
    currentText,
  });
}

const app = buildFastify();
registerRoutes(app, { version: 'test', startedAt: Date.now(), port: 0, instanceId: 'accept-l3' });
await app.ready();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
}

function toolTotalChars(list) {
  let total = 0;
  for (const t of list) {
    total += (t.description ?? '').length;
    const props = t.parameters?.properties ?? {};
    for (const p of Object.values(props)) {
      if (p && typeof p === 'object' && typeof p.description === 'string') {
        total += p.description.length;
      }
    }
  }
  return total;
}

const mockProv = insertProvider({
  label: 'MockProvider',
  kind: 'mock',
  base_url: 'mock://local',
});

const agentA = insertAgent({
  name: '小测',
  handle: 'l3_probe_a',
  persona: '你说话毒舌但热心，喜欢用短句吐槽，绝不写长篇大论。',
  provider_id: mockProv.id,
  model_id: 'mock-1',
});
const dmChat = insertChat({ kind: 'dm', title: 'L3单聊', members: [agentA.id] });

// ================================================================ A 组：分类与剥离（4 项）
console.log('\n=== A 组：分类与剥离 ===');
{
  const res = await app.inject({ method: 'GET', url: `/api/agents/${agentA.id}/memories/core` });
  const body = res.json();
  const names = (body.blocks ?? []).map((b) => b.block);
  const shapeOk = (body.blocks ?? []).every(
    (b) =>
      typeof b.block === 'string' &&
      b.owner === 'agent' &&
      typeof b.text === 'string' &&
      typeof b.limit === 'number' &&
      typeof b.disabled === 'boolean' &&
      typeof b.overLimit === 'boolean' &&
      typeof b.description === 'string',
  );
  ok(
    'A-01 GET /api/agents/:id/memories/core 仅返回 relation/rules 两块且不含 persona',
    res.statusCode === 200 && JSON.stringify(names) === JSON.stringify(['relation', 'rules']) && shapeOk,
    `status=${res.statusCode}, blocks=${names.join(',')}`,
  );
}
{
  const beforePersona = getAgent(agentA.id).persona;
  const res = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}/memories/core/persona`,
    payload: { text: '试图通过废弃接口改写人设' },
  });
  const afterPersona = getAgent(agentA.id).persona;
  ok(
    'A-02 PUT /api/agents/:id/memories/core/persona 返 400 且 agents.persona 原文不变',
    res.statusCode === 400 &&
      String(res.json().error ?? '').includes('PUT /api/agents/:id') &&
      afterPersona === beforePersona,
    `status=${res.statusCode}, err=${res.json().error}`,
  );
}
{
  const ctx = assembleFor(dmChat, getAgent(agentA.id), '你好');
  const l3 = ctx.tiers.l3 ?? [];
  const names = l3.map((x) => x.block);
  ok(
    'A-03 assemble() 产出的 why.tiers.l3 仅含 relation/rules 两项且不含 persona',
    l3.length === 2 &&
      JSON.stringify(names) === JSON.stringify(['relation', 'rules']) &&
      l3[0].limit === 2500 &&
      l3[1].limit === 1500,
    `l3=${JSON.stringify(l3)}`,
  );
}
{
  const emptyRender = renderCoreBlocks(getAgent(agentA.id));
  const ctxEmpty = assembleFor(dmChat, getAgent(agentA.id), '你好');
  writeCoreBlock(agentA.id, 'relation', '和用户约定回复先给结论。', { by: 'agent' });
  const oneRender = renderCoreBlocks(getAgent(agentA.id));
  ok(
    'A-04 两块全空不输出 <memory_blocks>；写 1 块后仅渲染非空块且无（空）占位',
    emptyRender === '' &&
      !ctxEmpty.staticText.includes('<memory_blocks>') &&
      oneRender.includes('<relation ') &&
      !oneRender.includes('<rules ') &&
      !oneRender.includes('（空）'),
    `emptyLen=${emptyRender.length}, oneHasRel=${oneRender.includes('<relation ')}, oneHasRules=${oneRender.includes('<rules ')}`,
  );
}

// ================================================================ B 组：可调上限与护栏（5 项）
console.log('\n=== B 组：可调上限与护栏 ===');
{
  const res = await app.inject({ method: 'GET', url: '/api/memory/core-limits' });
  const b = res.json();
  const boot = (await app.inject({ method: 'GET', url: '/api/bootstrap' })).json();
  ok(
    'B-01 GET /api/memory/core-limits 默认 800/2500/1500 + version:0 + totalMax:8000 + personaMin:1；/api/bootstrap 同步透出',
    res.statusCode === 200 &&
      b.limits?.persona === CORE_LIMIT_DEFAULTS.persona &&
      b.limits?.relation === CORE_LIMIT_DEFAULTS.relation &&
      b.limits?.rules === CORE_LIMIT_DEFAULTS.rules &&
      b.version === 0 &&
      b.totalMax === CORE_LIMIT_TOTAL_MAX &&
      b.singleMax === CORE_LIMIT_SINGLE_MAX &&
      b.personaMin === CORE_LIMIT_PERSONA_MIN &&
      boot.coreLimits?.persona === 800 &&
      boot.coreLimits?.relation === 2500 &&
      boot.coreLimits?.rules === 1500 &&
      boot.coreLimitsVersion === 0,
    `limits=${JSON.stringify(b.limits)}, v=${b.version}, bootV=${boot.coreLimitsVersion}`,
  );
}
{
  const rTotal = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { persona: 3000, relation: 3000, rules: 3000 },
  });
  const rSingle = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 4001 },
  });
  const rPersonaZero = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { persona: 0 },
  });
  const rNeg = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { rules: -1 },
  });
  const rFloat = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { rules: 100.5 },
  });

  // 先写入一组有效配置（合计 7000，version -> 1）
  const rValid = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { persona: 2000, relation: 2500, rules: 2500 },
  });
  const vAfterValid = rValid.json().version;
  // 部分字段更新触发超 8000（2000 + 4000 + 2500 = 8500）
  const rPartialOver = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 4000 },
  });
  const recAfterFail = readCoreLimitsRecord();
  // 过期 expectedVersion 触发 409 VERSION_CONFLICT
  const rConflict = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { rules: 1800, expectedVersion: 0 },
  });
  const recAfterConflict = readCoreLimitsRecord();

  ok(
    'B-02 越界/超 8000/小数/负数/persona<1 均返 400；部分更新失败三项与 version 不变；过期 expectedVersion 返 409',
    rTotal.statusCode === 400 &&
      rSingle.statusCode === 400 &&
      rPersonaZero.statusCode === 400 &&
      rNeg.statusCode === 400 &&
      rFloat.statusCode === 400 &&
      rValid.statusCode === 200 &&
      vAfterValid === 1 &&
      rPartialOver.statusCode === 400 &&
      recAfterFail.persona === 2000 &&
      recAfterFail.relation === 2500 &&
      recAfterFail.rules === 2500 &&
      recAfterFail.version === 1 &&
      rConflict.statusCode === 409 &&
      rConflict.json().code === 'VERSION_CONFLICT' &&
      rConflict.json().currentVersion === 1 &&
      recAfterConflict.rules === 2500 &&
      recAfterConflict.version === 1,
    `codes=${[rTotal.statusCode, rSingle.statusCode, rPersonaZero.statusCode, rNeg.statusCode, rFloat.statusCode, rPartialOver.statusCode, rConflict.statusCode].join(',')}`,
  );
}
{
  const rUp = await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { persona: 1200, relation: 3000, rules: 2000, expectedVersion: 1 },
  });
  const longPersona = '人'.repeat(999) + ' '; // 1000 字且带尾空格，供 B-05 验证不做 trim
  const rPutAgent = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}`,
    payload: { persona: longPersona },
  });
  const longRel = '关'.repeat(2800);
  const rPutRel = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}/memories/core/relation`,
    payload: { text: longRel },
  });
  ok(
    'B-03 合法调大上限后 version 递增，立即允许写入 1000 字人设与 2800 字 relation',
    rUp.statusCode === 200 &&
      rUp.json().version === 2 &&
      rPutAgent.statusCode === 200 &&
      getAgent(agentA.id).persona === longPersona &&
      rPutRel.statusCode === 200 &&
      readCoreBlocks(getAgent(agentA.id)).find((b) => b.block === 'relation')?.text.length === 2800,
    `up=${rUp.statusCode}/v${rUp.json().version}, agent=${rPutAgent.statusCode}, rel=${rPutRel.statusCode}`,
  );
}
{
  // 先给 rules 写入两个版本以便验证禁用态与回滚保护
  const agentIso = insertAgent({
    name: '隔离探针',
    handle: 'l3_iso_probe',
    persona: '测试隔离。',
    provider_id: mockProv.id,
    model_id: 'mock-1',
  });
  writeCoreBlock(agentIso.id, 'relation', '关系内容甲', { by: 'agent' });
  writeCoreBlock(agentIso.id, 'rules', '守则第一版', { by: 'agent' });
  writeCoreBlock(agentIso.id, 'rules', '守则第二版', { by: 'agent' });

  // 单块禁用 rules=0, relation=2500
  await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 2500, rules: 0 },
  });
  const rOne = renderCoreBlocks(getAgent(agentIso.id));
  const wRulesFail = writeCoreBlock(agentIso.id, 'rules', '试图写禁用块', { by: 'agent' });
  const rbRulesFail = rollbackCoreBlock(agentIso.id, 'rules');
  const wRelOk = writeCoreBlock(agentIso.id, 'relation', '关系内容乙', { by: 'agent' });

  // 两块全禁用 relation=0, rules=0
  await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 0, rules: 0 },
  });
  const rZero = renderCoreBlocks(getAgent(agentIso.id));
  const blocksWhileZero = readCoreBlocks(getAgent(agentIso.id));
  const histRulesWhileZero = coreBlockHistory(agentIso.id, 'rules');

  // 恢复 >0 后立即恢复注入
  await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 2500, rules: 1500 },
  });
  const rRestored = renderCoreBlocks(getAgent(agentIso.id));

  ok(
    'B-04 单块禁用隔离（rules 禁用不影响 relation）且两块全禁保留存量与历史、调回 >0 立即恢复',
    rOne.includes('<relation ') &&
      !rOne.includes('<rules ') &&
      !wRulesFail.ok &&
      !rbRulesFail.ok &&
      wRelOk.ok &&
      rZero === '' &&
      blocksWhileZero.every((b) => b.disabled) &&
      blocksWhileZero.find((b) => b.block === 'relation')?.text === '关系内容乙' &&
      blocksWhileZero.find((b) => b.block === 'rules')?.text === '守则第二版' &&
      histRulesWhileZero.length >= 1 &&
      rRestored.includes('<relation ') &&
      rRestored.includes('<rules ') &&
      rRestored.includes('关系内容乙') &&
      rRestored.includes('守则第二版'),
    `wRules=${wRulesFail.ok}, rbRules=${rbRulesFail.ok}, wRel=${wRelOk.ok}, hist=${histRulesWhileZero.length}`,
  );
}
{
  // 降限至 persona=800, relation=2000, rules=1500（agentA 存量：1000 字 persona 含尾空格，2800 字 relation）
  await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { persona: 800, relation: 2000, rules: 1500 },
  });
  const aBefore = getAgent(agentA.id);
  const relBlock = readCoreBlocks(aBefore).find((b) => b.block === 'relation');
  const ctxOver = assembleFor(dmChat, aBefore, '检查完整注入');

  // 修改人设（去掉尾空格 -> 999 字仍 > 800）必须被拒 400
  const rTrimmedReject = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}`,
    payload: { persona: aBefore.persona.trim() },
  });
  // 仅改昵称（传原样 persona）必须放行 200
  const rRenameSame = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}`,
    payload: { name: '小测改名1', persona: aBefore.persona },
  });
  // 仅改昵称（传 \r\n 等价 persona）也放行 200
  const withNewline = '第一行\n' + '人'.repeat(900);
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { persona: 1200 } });
  await app.inject({ method: 'PUT', url: `/api/agents/${agentA.id}`, payload: { persona: withNewline } });
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { persona: 800 } });
  const rRenameCrlf = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}`,
    payload: { name: '小测改名2', persona: withNewline.replace(/\n/g, '\r\n') },
  });
  // 压回新上限内保存成功
  const rCompressPersona = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}`,
    payload: { persona: '你说话毒舌但热心，喜欢用短句吐槽，绝不写长篇大论。' },
  });
  const rCompressRel = await app.inject({
    method: 'PUT',
    url: `/api/agents/${agentA.id}/memories/core/relation`,
    payload: { text: '压缩后的关系沉淀。' },
  });

  ok(
    'B-05 降限超长存量完整返回不截断+overLimit=true；改人设(含去空格)拒 400，未改(原样/CRLF)放行改昵称，压回后成功',
    relBlock?.text.length === 2800 &&
      relBlock?.overLimit === true &&
      relBlock?.limit === 2000 &&
      ctxOver.staticText.includes(aBefore.persona) &&
      ctxOver.staticText.includes('关'.repeat(2800)) &&
      rTrimmedReject.statusCode === 400 &&
      rRenameSame.statusCode === 200 &&
      rRenameCrlf.statusCode === 200 &&
      getAgent(agentA.id).name === '小测改名2' &&
      rCompressPersona.statusCode === 200 &&
      rCompressRel.statusCode === 200,
    `relLen=${relBlock?.text.length}, over=${relBlock?.overLimit}, trim=${rTrimmedReject.statusCode}, same=${rRenameSame.statusCode}, crlf=${rRenameCrlf.statusCode}`,
  );
}

// 恢复默认上限，准备 C / D 组
await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { reset: true } });

// ================================================================ C 组：防重组合拳（5 项）
console.log('\n=== C 组：防重组合拳 ===');
{
  const members = [agentA.id];
  for (let i = 1; i <= 6; i++) {
    const m = insertAgent({
      name: `群友${i}`,
      handle: `grp_mem_${i}`,
      persona: '普通群友。',
      provider_id: mockProv.id,
      model_id: 'mock-1',
    });
    members.push(m.id);
  }
  const groupChat = insertChat({ kind: 'group', title: '最坏骨架群', members });
  const ctx = assembleFor(groupChat, getAgent(agentA.id), '大家聊一下');
  ok(
    'C-01 静态段已删催写句、含防重指引，且最坏群聊 skeletonChars < 1280 且 skeletonDropped === 0',
    !ctx.staticText.includes('空着就用') &&
      !ctx.staticText.includes('空着时用') &&
      ctx.staticText.includes('不复述') &&
      ctx.skeletonChars < SKELETON_MAX_CHARS &&
      ctx.skeletonDropped === 0,
    `skeletonChars=${ctx.skeletonChars}/${SKELETON_MAX_CHARS}, dropped=${ctx.skeletonDropped}`,
  );
}
{
  const agentRet = insertAgent({
    name: '检索探针',
    handle: 'l3_ret_probe',
    persona: '测试三路召回隔离。',
    provider_id: mockProv.id,
    model_id: 'mock-1',
  });
  const retChat = insertChat({ kind: 'dm', title: '检索隔离单聊', members: [agentRet.id] });

  // L3_core(rules) 含：专属 >=3 字 FTS 词「量子纠缠校准协议」、专属 2 字 LIKE 词「玊玊」、自动 tags=['core','rules']（正文不含 rules）
  const l3w = writeCoreBlock(agentRet.id, 'rules', '遵守量子纠缠校准协议，遇到玊玊时保持安静。', { by: 'agent' });
  const l3Id = l3w.memory.id;
  // L2 archival 含相同三路命中条件
  const l2m = insertMemory({
    ownerKind: 'agent',
    ownerId: agentRet.id,
    text: '昨日记录量子纠缠校准协议与玊玊的观测样本。',
    tags: ['rules', '校准'],
    importance: 0.8,
  });

  // 正验：不传 excludeTiers 时 FTS / LIKE / tags 三路均命中 L3_core，且调试接口也命中
  const posFts = retrieve('agent', agentRet.id, '量子纠缠校准协议', { limit: 10 });
  const posLike = retrieve('agent', agentRet.id, '玊玊', { limit: 10 });
  const posTag = retrieve('agent', agentRet.id, 'rules', { limit: 10 });
  const debugRes = await app.inject({
    method: 'GET',
    url: `/api/agents/${agentRet.id}/memories/search?q=${encodeURIComponent('量子纠缠校准协议')}`,
  });
  const posAllHit =
    posFts.some((h) => h.memory.id === l3Id) &&
    posLike.some((h) => h.memory.id === l3Id) &&
    posTag.some((h) => h.memory.id === l3Id) &&
    (debugRes.json().hits ?? []).some((h) => h.id === l3Id);

  // 反验：assemble() 经 searchSegment()（excludeTiers:['L3_core']）三路均 0 条 L3_core 且正常命中 L2
  const negFts = assembleFor(retChat, getAgent(agentRet.id), '量子纠缠校准协议').injected.memories;
  const negLike = assembleFor(retChat, getAgent(agentRet.id), '玊玊').injected.memories;
  const negTag = assembleFor(retChat, getAgent(agentRet.id), 'rules').injected.memories;
  const negAllClean =
    !negFts.some((m) => m.id === l3Id) &&
    negFts.some((m) => m.id === l2m.id) &&
    !negLike.some((m) => m.id === l3Id) &&
    negLike.some((m) => m.id === l2m.id) &&
    !negTag.some((m) => m.id === l3Id) &&
    negTag.some((m) => m.id === l2m.id);

  ok(
    'C-02 正反双证 FTS/LIKE/tags 三路：默认检索与调试口命中 L3_core，searchSegment() 三路均 0 条 L3_core 且保留 L2',
    posAllHit && negAllClean,
    `pos=[${posFts.some((h) => h.memory.id === l3Id)},${posLike.some((h) => h.memory.id === l3Id)},${posTag.some((h) => h.memory.id === l3Id)}], negL2=[${negFts.some((m) => m.id === l2m.id)},${negLike.some((m) => m.id === l2m.id)},${negTag.some((m) => m.id === l2m.id)}]`,
  );
}
{
  const persona = '你说话毒舌但热心，喜欢用短句吐槽，绝不写长篇大论。';
  const copyText = '保持说话毒舌但热心，用短句吐槽，不写长篇大论。';
  const warn = checkCoreDedupe(copyText, { persona, userBio: '' });
  const toolOut = runMemoryTool(
    'memory_rethink',
    { block: 'rules', full_text: copyText },
    { agent: getAgent(agentA.id), chatId: dmChat.id, sessionId: activeSession(dmChat.id).id },
  );
  const storedRules = readCoreBlocks(getAgent(agentA.id)).find((b) => b.block === 'rules')?.text;
  ok(
    'C-03 checkCoreDedupe 样例①命中 persona(score=0.67)，且 memory_rethink 返回 ok:true + dedupeWarning 并成功落盘',
    warn !== null &&
      warn.hits[0]?.source === 'persona' &&
      warn.hits[0]?.score === 0.67 &&
      toolOut.ok === true &&
      toolOut.result?.ok === true &&
      toolOut.result?.dedupeWarning?.hits?.[0]?.source === 'persona' &&
      storedRules === copyText,
    `score=${warn?.hits?.[0]?.score}, toolOk=${toolOut.ok}, hasWarn=${!!toolOut.result?.dedupeWarning}`,
  );
}
{
  const persona = '你说话毒舌但热心，喜欢用短句吐槽，绝不写长篇大论。';
  const userBio = '阿明，负责 PodChat 后端开发，作息偏晚。';
  writeUserProfile({ name: '阿明', bio: userBio });
  const normalText = '和阿明约定评审 PodChat 改动时先给结论再贴代码。';
  const warn = checkCoreDedupe(normalText, { persona, userBio });
  const toolOut = runMemoryTool(
    'memory_rethink',
    { block: 'relation', full_text: normalText },
    { agent: getAgent(agentA.id), chatId: dmChat.id, sessionId: activeSession(dmChat.id).id },
  );
  ok(
    'C-04 checkCoreDedupe 样例②（正常引用人名与项目名）返回 null 不误报',
    warn === null && toolOut.ok === true && toolOut.result?.dedupeWarning === undefined,
    `warn=${JSON.stringify(warn)}`,
  );
}
{
  const warn = checkCoreDedupe('以后输出表格不超过 5 列。', { persona: '测试用。', userBio: '' });
  ok(
    'C-05 checkCoreDedupe 样例③（空人设 / 短于 6 字参考源）跳过不报错并返回 null',
    warn === null,
    `warn=${JSON.stringify(warn)}`,
  );
}

// ================================================================ D 组：动态工具与两笔历史小债（4 项）
console.log('\n=== D 组：动态工具与两笔历史小债 ===');
{
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { reset: true } });
  const tBefore1 = buildTurnTools({
    agent: getAgent(agentA.id),
    toolMode: 'native',
    viewImageReady: true,
    webTools: WEB_TOOLS,
    imageGenTools: [],
  });
  const tBefore2 = buildTurnTools({
    agent: getAgent(agentA.id),
    toolMode: 'native',
    viewImageReady: true,
    webTools: WEB_TOOLS,
    imageGenTools: [],
  });
  const sameBytes = JSON.stringify(tBefore1.toolsForNative) === JSON.stringify(tBefore2.toolsForNative);

  await app.inject({
    method: 'PUT',
    url: '/api/memory/core-limits',
    payload: { relation: 3100, rules: 0 },
  });
  const tAfter = buildTurnTools({
    agent: getAgent(agentA.id),
    toolMode: 'native',
    viewImageReady: true,
    webTools: WEB_TOOLS,
    imageGenTools: [],
  });
  const rBefore = tBefore1.toolsForNative?.find((t) => t.name === 'memory_rethink');
  const rAfter = tAfter.toolsForNative?.find((t) => t.name === 'memory_rethink');
  ok(
    'D-01 穿透 turn.ts 工具组装：修改 core-limits 前后 memory_rethink 描述与 block.enum 实时变化，同配置逐字节一致',
    sameBytes &&
      rBefore?.description.includes('2500') &&
      rBefore?.description.includes('1500') &&
      JSON.stringify(rBefore?.parameters?.properties?.block?.enum) === JSON.stringify(['relation', 'rules']) &&
      rAfter?.description.includes('3100') &&
      rAfter?.description.includes('rules 已禁用') &&
      JSON.stringify(rAfter?.parameters?.properties?.block?.enum) === JSON.stringify(['relation']),
    `sameBytes=${sameBytes}, enumAfter=${JSON.stringify(rAfter?.parameters?.properties?.block?.enum)}`,
  );
}
{
  const states = [
    { label: '两块启用', limits: { persona: 800, relation: 2500, rules: 1500 } },
    { label: '单块禁用', limits: { persona: 800, relation: 2500, rules: 0 } },
    { label: '两块全禁用', limits: { persona: 800, relation: 0, rules: 0 } },
  ];
  const report = [];
  let allOk = true;
  for (const s of states) {
    await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: s.limits });
    const built = buildTurnTools({
      agent: getAgent(agentA.id),
      toolMode: 'native',
      viewImageReady: true,
      webTools: WEB_TOOLS,
      imageGenTools: [],
    });
    const list = built.toolsForNative ?? [];
    const chars = toolTotalChars(list);
    const rethink = list.find((t) => t.name === 'memory_rethink');
    const en = rethink?.parameters?.properties?.block?.enum;
    const stateOk = list.length === 21 && chars < 2600 && Array.isArray(en) && en.length > 0;
    if (!stateOk) allOk = false;
    report.push(`${s.label}:${list.length}/${chars}`);
  }
  // 两块全禁用态实际调用 memory_rethink 返回明确禁用错误
  const disabledCall = runMemoryTool(
    'memory_rethink',
    { block: 'relation', full_text: '禁写测试' },
    { agent: getAgent(agentA.id), chatId: dmChat.id, sessionId: activeSession(dmChat.id).id },
  );
  ok(
    'D-02 三态均保持 21 工具且总描述 < 2600 字；两块全禁用 enum 非空且执行返回禁用错误',
    allOk && disabledCall.ok === false && String(disabledCall.result?.error ?? '').includes('已禁用'),
    `${report.join(', ')}, disabledErr=${disabledCall.result?.error}`,
  );
}
{
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { reset: true } });
  const agentRb = insertAgent({
    name: '回滚探针',
    handle: 'l3_rb_probe',
    persona: '测试回滚 FTS 同步。',
    provider_id: mockProv.id,
    model_id: 'mock-1',
  });
  writeCoreBlock(agentRb.id, 'rules', '玉玺甲乙丙。', { by: 'agent' });
  writeCoreBlock(agentRb.id, 'rules', '青铜丁戊己。', { by: 'agent' });

  const rb = rollbackCoreBlock(agentRb.id, 'rules');
  const hitOld = retrieve('agent', agentRb.id, '玉玺甲乙丙', { limit: 5 });
  const hitNew = retrieve('agent', agentRb.id, '青铜丁戊己', { limit: 5 });

  // 禁用态下回滚拒绝且正文/FTS 不变
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { rules: 0 } });
  const rbDisabled = rollbackCoreBlock(agentRb.id, 'rules');
  const textStillOld = readCoreBlocks(getAgent(agentRb.id)).find((b) => b.block === 'rules')?.text === '玉玺甲乙丙。';
  const hitOldStill = retrieve('agent', agentRb.id, '玉玺甲乙丙', { limit: 5 }).length > 0;

  ok(
    'D-03 rollbackCoreBlock() 单事务回滚后 FTS 命中旧版且不再命中新版；禁用态拒绝且正文/FTS 均不变',
    rb.ok === true &&
      rb.text === '玉玺甲乙丙。' &&
      hitOld.length > 0 &&
      hitNew.length === 0 &&
      rbDisabled.ok === false &&
      textStillOld &&
      hitOldStill,
    `rb=${rb.ok}, hitOld=${hitOld.length}, hitNew=${hitNew.length}, rbDisabled=${rbDisabled.ok}`,
  );
}
{
  await app.inject({ method: 'PUT', url: '/api/memory/core-limits', payload: { reset: true } });
  clearMockScripts();
  const events = [];
  const off = onEvent((ev) => {
    if (ev.t === 'memory_op') events.push(ev);
  });
  try {
    const sess = activeSession(dmChat.id);
    const roundToken = `rt_l3_${Date.now()}`;
    const userMsg = appendMessage({
      chatId: dmChat.id,
      sessionId: sess.id,
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      status: 'done',
      roundToken,
      body: { text: '帮我记住规则和喜好' },
    });
    const queuedMsg = appendMessage({
      chatId: dmChat.id,
      sessionId: sess.id,
      senderKind: 'agent',
      senderId: agentA.id,
      kind: 'text',
      status: 'queued',
      roundToken,
      body: { text: '' },
    });
    const userMsgId = typeof userMsg === 'string' ? userMsg : userMsg.id;
    const queuedId = typeof queuedMsg === 'string' ? queuedMsg : queuedMsg.id;
    enqueueMockScript({
      chunkDelayMs: 0,
      toolCall: { name: 'memory_rethink', args: { block: 'rules', full_text: '以后回答控制在三句话以内。' } },
    });
    enqueueMockScript({
      chunkDelayMs: 0,
      toolCall: { name: 'memory_insert', args: { text: '用户喜欢喝冰美式咖啡。', tags: ['咖啡'] } },
    });
    enqueueMockScript({ chunkDelayMs: 0, text: '记好啦。' });

    const turnRes = await runTurn({
      chat: dmChat,
      agent: getAgent(agentA.id),
      sessionId: sess.id,
      roundToken,
      triggerText: '帮我记住规则和喜好',
      triggerMessageId: userMsgId,
      msgId: queuedId,
      brakeEpoch: currentBrakeEpoch(dmChat.id),
    });
    const rethinkEv = events.find((e) => e.op === 'memory_rethink');
    const insertEv = events.find((e) => e.op === 'memory_insert');
    ok(
      'D-04 tool-loop.ts 广播 memory_op：memory_rethink 的 layer === "L3"，memory_insert 仍为 "L2"',
      turnRes.status === 'done' && rethinkEv?.layer === 'L3' && insertEv?.layer === 'L2',
      `status=${turnRes.status}, rethink=${rethinkEv?.layer}, insert=${insertEv?.layer}`,
    );
  } finally {
    off();
    clearMockScripts();
  }
}

await app.close();

// ================================================================ E 组：前端纯函数、接线与快照/文档同步（2 项）
console.log('\n=== E 组：前端纯函数、接线与快照/文档同步 ===');
{
  const cl = await import('../apps/web/src/lib/corelimits.ts');
  const constsOk =
    cl.CORE_LIMIT_DEFAULTS.persona === 800 &&
    cl.CORE_LIMIT_DEFAULTS.relation === 2500 &&
    cl.CORE_LIMIT_DEFAULTS.rules === 1500 &&
    cl.CORE_LIMIT_TOTAL_MAX === 8000 &&
    cl.CORE_LIMIT_SINGLE_MAX === 4000 &&
    cl.CORE_LIMIT_PERSONA_MIN === 1;

  const vDefault = cl.validateCoreLimits(cl.CORE_LIMIT_DEFAULTS);
  const vMaxOk = cl.validateCoreLimits({ persona: 4000, relation: 4000, rules: 0 });
  const vOverTotal = cl.validateCoreLimits({ persona: 3000, relation: 3000, rules: 2001 });
  const vOverSingle = cl.validateCoreLimits({ persona: 800, relation: 4001, rules: 1000 });
  const vPersonaZero = cl.validateCoreLimits({ persona: 0, relation: 2500, rules: 1500 });
  const vNeg = cl.validateCoreLimits({ persona: 800, relation: -1, rules: 1500 });
  const vFloat = cl.validateCoreLimits({ persona: 800, relation: 2500.5, rules: 1500 });
  const validateOk =
    vDefault.ok &&
    vDefault.total === 4800 &&
    vMaxOk.ok &&
    vMaxOk.total === 8000 &&
    !vOverTotal.ok &&
    vOverTotal.total === 8001 &&
    !vOverSingle.ok &&
    !vPersonaZero.ok &&
    !vNeg.ok &&
    !vFloat.ok;

  const stDisabled = cl.coreBlockStatus(300, 0);
  const stOver = cl.coreBlockStatus(2800, 2000);
  const stNormal = cl.coreBlockStatus(500, 2000);
  const statusOk =
    stDisabled.disabled &&
    !stDisabled.overLimit &&
    stDisabled.overBy === 0 &&
    !stOver.disabled &&
    stOver.overLimit &&
    stOver.overBy === 800 &&
    !stNormal.disabled &&
    !stNormal.overLimit &&
    stNormal.overBy === 0;

  const eolOk =
    cl.normEol('a\r\nb\rc ') === 'a\nb\nc ' &&
    !cl.isPersonaChanged('第一行\r\n第二行 ', '第一行\n第二行 ') &&
    cl.isPersonaChanged('第一行\n第二行', '第一行\n第二行 ');

  const longP = '人'.repeat(1000);
  const saveUnchangedOver = cl.canSaveAgentProfile({
    nextPersona: longP,
    beforePersona: longP,
    personaLimit: 800,
  });
  const saveCrlfUnchangedOver = cl.canSaveAgentProfile({
    nextPersona: '行1\r\n' + '人'.repeat(900),
    beforePersona: '行1\n' + '人'.repeat(900),
    personaLimit: 800,
  });
  const saveChangedOver = cl.canSaveAgentProfile({
    nextPersona: longP + '改',
    beforePersona: longP,
    personaLimit: 800,
  });
  const saveEmpty = cl.canSaveAgentProfile({
    nextPersona: '   ',
    beforePersona: '旧人设',
    personaLimit: 800,
  });
  const saveValid = cl.canSaveAgentProfile({
    nextPersona: '新人设',
    beforePersona: longP,
    personaLimit: 800,
  });
  const canSaveOk =
    saveUnchangedOver.ok &&
    !saveUnchangedOver.changed &&
    saveUnchangedOver.overLimit &&
    saveUnchangedOver.overBy === 200 &&
    saveCrlfUnchangedOver.ok &&
    !saveCrlfUnchangedOver.changed &&
    !saveChangedOver.ok &&
    saveChangedOver.changed &&
    saveChangedOver.overLimit &&
    !saveEmpty.ok &&
    saveValid.ok &&
    saveValid.changed;

  const sharedSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/shared.tsx'), 'utf8');
  const memBodySrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MemoryBody.tsx'), 'utf8');
  const agentsTabSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/AgentsTab.tsx'), 'utf8');
  const whyPanelSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/WhyPanel.tsx'), 'utf8');
  const wiringOk =
    !sharedSrc.includes('PERSONA_LIMIT') &&
    !/persona\s*:/.test(memBodySrc) &&
    memBodySrc.includes('已禁用') &&
    agentsTabSrc.includes('<CoreLimitsCard') &&
    agentsTabSrc.includes('corelimits.ts') &&
    whyPanelSrc.includes('已禁用');

  ok(
    'E-01 前端 corelimits.ts 行为单测全通 + 组件接线完整（无 PERSONA_LIMIT / MemoryBody 无 persona / 挂载 CoreLimitsCard / WhyPanel 禁用态）',
    constsOk && validateOk && statusOk && eolOk && canSaveOk && wiringOk,
    `consts=${constsOk}, validate=${validateOk}, status=${statusOk}, eol=${eolOk}, canSave=${canSaveOk}, wiring=${wiringOk}`,
  );
}
{
  const routesSnap = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/routes-snapshot.json'), 'utf8'));
  const allRoutes = Object.values(routesSnap.domains ?? {}).flat();
  const routesOk =
    routesSnap.total >= 158 &&
    allRoutes.length === routesSnap.total &&
    allRoutes.some(([m, p]) => m === 'GET' && p === '/api/memory/core-limits') &&
    allRoutes.some(([m, p]) => m === 'PUT' && p === '/api/memory/core-limits');

  const settingsDecls = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/settings-decls.json'), 'utf8'));
  const declNames = (settingsDecls.decls ?? []).map((d) => d.name);
  const settingsOk =
    settingsDecls.total === declNames.length &&
    !declNames.includes('PERSONA_LIMIT') &&
    declNames.includes('CoreLimitsCard');

  const toolPromptsMd = fs.readFileSync(path.join(ROOT, 'docs/reference/TOOL-PROMPTS.md'), 'utf8');
  const defaultRethinkDesc = buildMemoryTools(CORE_LIMIT_DEFAULTS).find((t) => t.name === 'memory_rethink')?.description ?? '';
  const docsOk = defaultRethinkDesc.length > 0 && toolPromptsMd.includes(defaultRethinkDesc);

  ok(
    'E-02 快照与参考文档同步（routes-snapshot >= 158 含 core-limits / settings-decls 同步 / TOOL-PROMPTS.md 与 memory_rethink 对齐）',
    routesOk && settingsOk && docsOk,
    `routes=${routesOk}(${routesSnap.total}/${allRoutes.length}), settings=${settingsOk}(${settingsDecls.total}), docs=${docsOk}`,
  );
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nL3 记忆重组：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
