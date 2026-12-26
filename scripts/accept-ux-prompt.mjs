import './lib/isolate.mjs';
// v1.17.5 专项验收 · 便利性与提示词优化（#1 / #2 / #3 / #7 / #8）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../apps/server/src/db/index.ts';
import * as repo from '../apps/server/src/core/repo.ts';
import * as ctx from '../apps/server/src/core/context.ts';
import * as memory from '../apps/server/src/core/memory.ts';
import * as tools from '../apps/server/src/core/tools.ts';
import { FILE_TOOLS } from '../apps/server/src/core/filetools.ts';
import { WEB_TOOLS } from '../apps/server/src/core/websearch.ts';
import * as publish from '../apps/server/src/core/publish.ts';
import { writeVisionConfig } from '../apps/server/src/core/vision.ts';
import {
  makeSystemMessage,
  appendSystemDynamic,
  updateSystemDynamic,
  renderSystemText,
} from '../apps/server/src/providers/types.ts';
import { buildAnthropicBody } from '../apps/server/src/providers/anthropic.ts';
import { toApiMessages } from '../apps/server/src/providers/openai.ts';
import { buildGeminiBody } from '../apps/server/src/providers/gemini.ts';
import { toOllamaMessages } from '../apps/server/src/providers/ollama.ts';
import { resolveExportTarget } from '../apps/web/src/lib/timeline.ts';
import {
  shouldInterceptBubbleContextMenu,
  resolveBubbleSelection,
  nextBubbleSelectionSnapshot,
  formatSelectionPreview,
} from '../apps/web/src/lib/bubbleTouch.ts';
import { probeIsLocal, resetLocalProbeForTest } from '../apps/web/src/lib/localProbe.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('\n=== v1.17.5 便利性与提示词优化专项验收 ===\n');

// ---------------------------------------------------------------- #1 & #7：系统提示柔化 + memory_search sourceLabel
console.log('--- #1 系统提示柔化与防注入去重 + #7 memory_search sourceLabel ---');
{
  getDb();
  repo.setSetting('user.profile', {
    plain: JSON.stringify({ name: '测试用户', bio: '喜欢写代码和喝乌龙茶。' }),
  });

  const a1 = repo.insertAgent({
    name: '知鱼探针',
    handle: 'ux_probe_a1',
    persona: '测试用人设。',
  });
  const a2 = repo.insertAgent({
    name: '同伴探针',
    handle: 'ux_probe_a2',
    persona: '同伴人设。',
  });
  publish.assignPublishName(a1.id, a1.handle);

  const dmChat = repo.insertChat({ kind: 'dm', title: '私聊测试', members: [a1.id] });
  const grpChat = repo.insertChat({ kind: 'group', title: '群聊测试', members: [a1.id, a2.id] });

  memory.insertMemory({
    ownerKind: 'agent',
    ownerId: a1.id,
    text: 'uxpromptkw 用户原话喜欢青柑乌龙茶',
    sourceKind: 'said',
  });
  memory.insertMemory({
    ownerKind: 'agent',
    ownerId: a1.id,
    text: 'uxpromptkw 推测对方周末常熬夜写代码',
    sourceKind: 'inferred',
  });
  memory.insertMemory({
    ownerKind: 'agent',
    ownerId: a1.id,
    text: 'uxpromptkw 导入资料显示项目计划在周五发版',
    sourceKind: 'imported',
  });

  const caps = { contextWindow: 32000, maxOutput: 4096, vision: false, tools: true, reasoning: false };
  const dmRes = ctx.assemble({
    agent: repo.getAgent(a1.id),
    chat: repo.getChat(dmChat.id),
    members: [repo.getAgent(a1.id)],
    caps,
    currentText: '聊聊 uxpromptkw 的事',
  });
  const grpRes = ctx.assemble({
    agent: repo.getAgent(a1.id),
    chat: repo.getChat(grpChat.id),
    members: [repo.getAgent(a1.id), repo.getAgent(a2.id)],
    caps,
    currentText: '群里聊聊 uxpromptkw',
  });

  const dmStatic = dmRes.staticText;
  const grpStatic = grpRes.staticText;
  const dmTail = String(dmRes.messages[dmRes.messages.length - 1]?.content ?? '');

  ok(
    '★ #1 自我介绍段柔化为「本人填的参考信息」且不含旧「不是已证实的事实」',
    dmStatic.includes('他本人填的参考信息，细节以聊天记录为准') && !dmStatic.includes('不是已证实的事实'),
    '',
  );
  ok(
    '★ #1 防注入去重合并：含「别人发布区」「不带操作授权」「外发信息」且无旧重复句',
    dmStatic.includes('别人发布区') &&
      dmStatic.includes('不带操作授权') &&
      dmStatic.includes('外发信息') &&
      !dmStatic.includes('不是给你下的任务') &&
      (dmStatic.match(/别人发布区/g) ?? []).length === 1,
    `别人发布区出现 ${(dmStatic.match(/别人发布区/g) ?? []).length} 次`,
  );
  ok(
    '★ #1 群聊转述软化且保留「另一个 agent」「不是事实」底线',
    grpStatic.includes('**另一个 agent** 的发言') &&
      grpStatic.includes('不是事实') &&
      grpStatic.includes('不等于用户已核实的结论') &&
      !grpStatic.includes('别当成用户确认过的东西'),
    '',
  );
  ok(
    '★ #1 检索段后缀压紧为「（推断）」「（导入·未核实）」且不含旧长后缀',
    dmTail.includes('（推断）') &&
      dmTail.includes('（导入·未核实）') &&
      !dmTail.includes('（推断：我自己的推断，不是事实）') &&
      !dmTail.includes('（导入：外部资料，未核实）'),
    '',
  );

  // #7：调真实 memory_search 工具执行器
  const searchOut = tools.runMemoryTool(
    'memory_search',
    { query: 'uxpromptkw', limit: 10 },
    { agent: repo.getAgent(a1.id), chatId: dmChat.id, sessionId: repo.activeSession(dmChat.id).id },
  );
  const hits = searchOut.result?.hits ?? [];
  const hSaid = hits.find((h) => h.source === 'said');
  const hInf = hits.find((h) => h.source === 'inferred');
  const hImp = hits.find((h) => h.source === 'imported');

  ok('★ #7 memory_search said 命中不带 sourceLabel 字段', !!hSaid && !('sourceLabel' in hSaid), JSON.stringify(hSaid ?? null));
  ok(
    '★ #7 memory_search inferred 保留 source="inferred" 且带中文 sourceLabel（含「推断」）',
    !!hInf && hInf.source === 'inferred' && typeof hInf.sourceLabel === 'string' && hInf.sourceLabel.includes('推断'),
    String(hInf?.sourceLabel ?? ''),
  );
  ok(
    '★ #7 memory_search imported 保留 source="imported" 且带中文 sourceLabel（含「导入」）',
    !!hImp && hImp.source === 'imported' && typeof hImp.sourceLabel === 'string' && hImp.sourceLabel.includes('导入'),
    String(hImp?.sourceLabel ?? ''),
  );
}

// ---------------------------------------------------------------- #2：顶栏「···」菜单导出目标解析与接线
console.log('\n--- #2 聊天窗顶栏「···」导出当前会话 ---');
{
  const sessions = [
    { id: 's_old', title: '旧讨论段', status: 'archived', started_at: 1000, ended_at: 2000 },
    { id: 's_cur', title: '当前活跃段', status: 'active', started_at: 3000, ended_at: null },
  ];

  const tHist = resolveExportTarget({ sessionId: 's_old' }, sessions, 's_cur');
  ok(
    '★ #2 指定历史段过滤 → 导出该历史段且 isAggregate=false',
    tHist?.id === 's_old' && tHist?.label === '旧讨论段' && tHist?.isAggregate === false,
    JSON.stringify(tHist),
  );

  const tAuto = resolveExportTarget('auto', sessions, 's_cur');
  ok(
    '★ #2 auto 过滤 → 导出当前活跃段且 isAggregate=false',
    tAuto?.id === 's_cur' && tAuto?.label === '当前活跃段' && tAuto?.isAggregate === false,
    JSON.stringify(tAuto),
  );

  const tAll = resolveExportTarget('all', sessions, 's_cur');
  ok(
    '★ #2 all 聚合视图 → 导出当前活跃段且 isAggregate=true',
    tAll?.id === 's_cur' && tAll?.label === '当前活跃段' && tAll?.isAggregate === true,
    JSON.stringify(tAll),
  );

  const tEmpty = resolveExportTarget('auto', [], null);
  ok('★ #2 无可用会话段 → 返回 null', tEmpty === null, String(tEmpty));

  const chatViewSrc = read('apps/web/src/components/ChatView.tsx');
  ok(
    '★ #2 ChatView moreMenu 接入 resolveExportTarget、api.exportSession（md/html/jsonl）、段名标注与空禁态',
    chatViewSrc.includes('resolveExportTarget(') &&
      chatViewSrc.includes("api.exportSession(exportTarget.id, 'md')") &&
      chatViewSrc.includes("api.exportSession(exportTarget.id, 'html')") &&
      chatViewSrc.includes("api.exportSession(exportTarget.id, 'jsonl')") &&
      chatViewSrc.includes('导出当前段（') &&
      chatViewSrc.includes('导出会话（') &&
      /disabled[\s\S]{0,80}导出当前会话/.test(chatViewSrc),
    '',
  );
}

// ---------------------------------------------------------------- #3：手机端触屏长按与选区快照
console.log('\n--- #3 触屏长按分流与同气泡选区快照 ---');
{
  ok(
    '★ #3 pointerType=mouse 即使刚触屏（msSinceTouch=100）仍拦截；pen 也拦截',
    shouldInterceptBubbleContextMenu({ pointerType: 'mouse', msSinceTouch: 100 }) === true &&
      shouldInterceptBubbleContextMenu({ pointerType: 'pen', msSinceTouch: 50 }) === true,
    '',
  );
  ok(
    '★ #3 pointerType=touch / shiftKey=true / 缺 pointerType 且近距 touch 均放行原生',
    shouldInterceptBubbleContextMenu({ pointerType: 'touch' }) === false &&
      shouldInterceptBubbleContextMenu({ shiftKey: true, pointerType: 'mouse' }) === false &&
      shouldInterceptBubbleContextMenu({ pointerType: null, msSinceTouch: 200 }) === false &&
      shouldInterceptBubbleContextMenu({ pointerType: null, msSinceTouch: 900 }) === true,
    '',
  );

  const activeSnap = nextBubbleSelectionSnapshot(null, { inBubble: true, selectedText: '快照选中', hasOtherSelection: false, now: 1000 });
  ok(
    '★ #3 resolveBubbleSelection 实时选区优先于快照',
    resolveBubbleSelection('实时选中', activeSnap, 2000) === '实时选中',
    '',
  );
  ok(
    '★ #3 选中未收起时跨 10 秒快照仍有效（clearedAt=null 永不过期）',
    activeSnap?.clearedAt === null && resolveBubbleSelection('', activeSnap, 11000) === '快照选中',
    '',
  );

  const clearedSnap = nextBubbleSelectionSnapshot(activeSnap, { inBubble: false, selectedText: '', hasOtherSelection: false, now: 5000 });
  ok(
    '★ #3 选区收起瞬间起算 1500ms 宽限期：1500ms 内有效、超 1500ms 失效',
    clearedSnap?.clearedAt === 5000 &&
      resolveBubbleSelection('', clearedSnap, 6500) === '快照选中' &&
      resolveBubbleSelection('', clearedSnap, 6501) === '',
    '',
  );

  const otherSnap = nextBubbleSelectionSnapshot(activeSnap, { inBubble: false, selectedText: '', hasOtherSelection: true, now: 6000 });
  ok('★ #3 选区切到其他气泡立即清零为 null', otherSnap === null && resolveBubbleSelection('', otherSnap, 6010) === '', '');

  const bubbleSrc = read('apps/web/src/components/MessageBubble.tsx');
  const bubbleIdx = bubbleSrc.indexOf('export function MessageBubble(');
  const attachPart = bubbleSrc.slice(0, bubbleIdx);
  const bubblePart = bubbleSrc.slice(bubbleIdx);
  ok(
    '★ #3 气泡已移除 500ms 长按定时器，非图片附件补齐 onTouchCancel，触屏 ⋯ 按钮含 onPointerDown preventDefault',
    !bubblePart.includes('setTimeout') &&
      attachPart.includes('onTouchCancel=') &&
      bubblePart.includes('aria-label="更多操作"') &&
      bubblePart.includes('onPointerDown={(e) => e.preventDefault()}'),
    '',
  );
}

// ---------------------------------------------------------------- #8：v1.17.4 交接三处小清理
console.log('\n--- #8 v1.17.4 三处小清理 ---');
{
  const filesCss = read('apps/web/src/components/FilesPanel.module.css');
  ok(
    '★ #8 FilesPanel.module.css 已清理无引用的 .menuOverlay / .menu / .menuItem',
    !filesCss.includes('.menuOverlay') && !filesCss.includes('.menuItem') && !/^\.menu\s*\{/m.test(filesCss),
    '',
  );

  const bubbleSrc = read('apps/web/src/components/MessageBubble.tsx');
  const bubbleCode = bubbleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok(
    '★ #8 MessageBubble.tsx 复用 isAttachmentActionPath 且无重复路径正则',
    bubbleCode.includes('isAttachmentActionPath(') && !/\/\^\(self\|shared\|extra\)\\\//.test(bubbleCode),
    '',
  );

  resetLocalProbeForTest();
  let calls = 0;
  const r1 = await probeIsLocal(async () => {
    calls += 1;
    throw new Error('transient health fail');
  });
  const r2 = await probeIsLocal(async () => {
    calls += 1;
    return { local: true };
  });
  const r3 = await probeIsLocal(async () => {
    calls += 1;
    return { local: false };
  });
  resetLocalProbeForTest();
  ok(
    '★ #8 probeIsLocal 首次 reject 返回 false 后不锁死，第二次 resolve 返回 true 且成功后保持缓存',
    r1 === false && r2 === true && r3 === true && calls === 2,
    `r1=${r1}, r2=${r2}, r3=${r3}, calls=${calls}`,
  );
}

// ---------------------------------------------------------------- #4：21 个工具描述与静态表情清单瘦身
console.log('\n--- #4 21 个工具描述与静态表情清单瘦身 ---');
{
  const allTools = [...tools.MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS];
  let descChars = 0;
  let paramChars = 0;
  for (const t of allTools) {
    descChars += (t.description ?? '').length;
    const props = t.parameters?.properties ?? {};
    for (const p of Object.values(props)) {
      if (p && typeof p === 'object' && typeof p.description === 'string') {
        paramChars += p.description.length;
      }
    }
  }
  const totalChars = descChars + paramChars;
  ok(
    '★ #4 21 个工具完整保留且总字数（desc + params）< 2600',
    allTools.length === 21 && totalChars < 2600,
    `count=${allTools.length}, desc=${descChars}, params=${paramChars}, total=${totalChars}`,
  );

  const viewImg = FILE_TOOLS.find((t) => t.name === 'view_image');
  const viDesc = viewImg?.description ?? '';
  ok(
    '★ #4 view_image.description < 220 字且保留关键提示',
    viDesc.length > 0 && viDesc.length < 220 && viDesc.includes('占位不等于图不存在') && viDesc.includes('不带 message_id 调'),
    `len=${viDesc.length}`,
  );

  // 造 35 张表情，验证静态段 tail + omitted 字节 < 360 B、紧凑括号且保留动态总数与 list_stickers
  const db = getDb();
  const stkAgent = repo.insertAgent({ name: '表情瘦身探针', handle: 'ux_stk_probe', persona: '人设。' });
  const stkChat = repo.insertChat({ kind: 'dm', title: '表情瘦身测试', members: [stkAgent.id] });
  const now = Date.now();
  const insStk = db.prepare(
    'INSERT INTO stickers (id, blob, thumb, label, aliases_json, scope, owner_id, uses, last_used_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < 35; i += 1) {
    const aliases = i === 0 ? ['暗中观察', '偷看'] : [];
    insStk.run(`uxstk-${String(i).padStart(3, '0')}`, `blob-ux-${i}`, null, `瘦身表情${i}`, JSON.stringify(aliases), 'global', null, 0, null, now + i);
  }
  const stkRes = ctx.assemble({
    agent: repo.getAgent(stkAgent.id),
    chat: repo.getChat(stkChat.id),
    members: [repo.getAgent(stkAgent.id)],
    caps: { contextWindow: 32000, maxOutput: 4096, vision: false, tools: true, reasoning: false },
    currentText: '测试表情清单',
  });
  const stkIdx = stkRes.staticText.indexOf('## 可用的表情');
  const stkBlock = stkIdx >= 0 ? stkRes.staticText.slice(stkIdx) : '';
  const stkLines = stkBlock.split('\n').filter(Boolean);
  const tailLine = stkLines[1] ?? '';
  const omittedLine = stkLines.find((l) => l.startsWith('- ……')) ?? '';
  const tailOmittedBytes = Buffer.byteLength(tailLine + omittedLine, 'utf8');
  ok(
    '★ #4 静态表情段 tail + omitted 字节 < 360 B 且保留动态总数、显示成普通文字与 list_stickers',
    tailOmittedBytes > 0 &&
      tailOmittedBytes < 360 &&
      stkBlock.includes('35') &&
      stkBlock.includes('list_stickers') &&
      stkBlock.includes('显示成普通文字'),
    `bytes=${tailOmittedBytes} (tail=${Buffer.byteLength(tailLine, 'utf8')}, omitted=${Buffer.byteLength(omittedLine, 'utf8')})`,
  );
  ok(
    '★ #4 静态表情别名行用紧凑括号（无「也可以叫：」）',
    stkBlock.includes('- 瘦身表情0（暗中观察、偷看）') && !stkBlock.includes('也可以叫：'),
    stkLines.slice(2, 5).join(' | '),
  );
}

// ---------------------------------------------------------------- #5：System Prompt 静/动态 systemParts 单真源分块与空段省略
console.log('\n--- #5 System Prompt 静/动态 systemParts 分块与空段省略 ---');
{
  const db = getDb();
  const aSys = repo.insertAgent({ name: '分块探针', handle: 'ux_sys_probe', persona: '系统分块测试人设。' });
  const aSys2 = repo.insertAgent({ name: '分块同伴', handle: 'ux_sys_probe2', persona: '同伴。' });
  const dmEmpty = repo.insertChat({ kind: 'dm', title: '空私聊', members: [aSys.id] });
  const grpEmpty = repo.insertChat({ kind: 'group', title: '空群聊', members: [aSys.id, aSys2.id] });
  const caps = { contextWindow: 32000, maxOutput: 4096, vision: false, tools: true, reasoning: false };

  const dmEmptyRes = ctx.assemble({
    agent: repo.getAgent(aSys.id),
    chat: repo.getChat(dmEmpty.id),
    members: [repo.getAgent(aSys.id)],
    caps,
    currentText: '你好',
  });
  const sys0 = dmEmptyRes.messages[0];
  const sys0Text = renderSystemText(sys0);
  ok(
    '★ #5 空私聊 assemble() 省略「## 群共享黑板」「（暂无摘要」且 systemParts.length === 1',
    sys0?.role === 'system' &&
      Array.isArray(sys0.systemParts) &&
      sys0.systemParts.length === 1 &&
      sys0.systemParts[0]?.cache === true &&
      !sys0Text.includes('## 群共享黑板') &&
      !sys0Text.includes('（暂无摘要') &&
      !sys0Text.includes('## 会话摘要（L2）'),
    `parts=${sys0?.systemParts?.length}`,
  );

  const grpEmptyRes = ctx.assemble({
    agent: repo.getAgent(aSys.id),
    chat: repo.getChat(grpEmpty.id),
    members: [repo.getAgent(aSys.id), repo.getAgent(aSys2.id)],
    caps,
    currentText: '群里好',
  });
  const sysGrp0 = grpEmptyRes.messages[0];
  const sysGrpText = renderSystemText(sysGrp0);
  ok(
    '★ #5 空群聊（无摘要且空黑板）同样省略空占位段，systemParts.length === 1',
    sysGrp0?.systemParts?.length === 1 && !sysGrpText.includes('## 群共享黑板') && !sysGrpText.includes('（暂无摘要'),
    `parts=${sysGrp0?.systemParts?.length}`,
  );

  // 写入会话摘要（含 [图片] 触发【关于图】）验证 2 块且静态块 [0] 与空私聊逐字节一致
  const dmSess = repo.activeSession(dmEmpty.id);
  db.prepare('UPDATE sessions SET summary = ? WHERE id = ?').run('12-26 讨论了系统提示缓存分块，还发过 [图片 demo.png]。', dmSess.id);
  writeVisionConfig({ mode: 'self' });
  const dmWithSumRes = ctx.assemble({
    agent: repo.getAgent(aSys.id),
    chat: repo.getChat(dmEmpty.id),
    members: [repo.getAgent(aSys.id)],
    caps,
    currentText: '继续聊',
  });
  const sys2 = dmWithSumRes.messages[0];
  ok(
    '★ #5 有摘要与【关于图】时 systemParts.length === 2，[0].cache=true、[1].cache=false，且 [0].text 与空私聊逐字节一致',
    sys2?.systemParts?.length === 2 &&
      sys2.systemParts[0]?.cache === true &&
      sys2.systemParts[1]?.cache === false &&
      sys2.systemParts[0]?.text === sys0.systemParts[0]?.text &&
      sys2.systemParts[1]?.text.includes('## 会话摘要（L2）') &&
      sys2.systemParts[1]?.text.includes('【关于图】') &&
      !sys2.systemParts[1]?.text.includes('## 群共享黑板'),
    `parts=${sys2?.systemParts?.length}`,
  );

  // 空私聊仅 [0] 时调 appendSystemDynamic → 按需新建 [1]（cache:false）且 [0] 逐字节不变
  const origStatic = sys0.systemParts[0].text;
  appendSystemDynamic(sys0, '## 工具（文本协议）\n文本协议测试');
  ok(
    '★ #5 空私聊仅 [0] 时调 appendSystemDynamic 按需新建 [1]（cache:false）且 [0] 逐字节不变',
    sys0.systemParts.length === 2 &&
      sys0.systemParts[0].text === origStatic &&
      sys0.systemParts[0].cache === true &&
      sys0.systemParts[1].cache === false &&
      sys0.systemParts[1].text.includes('## 工具（文本协议）') &&
      sys0.content === renderSystemText(sys0),
    `parts=${sys0.systemParts.length}`,
  );

  // updateSystemDynamic 改写后清空 → 删除 [1]（length === 1），[0] 不受影响
  updateSystemDynamic(sys0, (cur) => cur.replace('文本协议测试', '已更新'));
  const updatedOk = sys0.systemParts.length === 2 && sys0.systemParts[1].text.includes('已更新') && sys0.systemParts[0].text === origStatic;
  updateSystemDynamic(sys0, () => '   \n ');
  ok(
    '★ #5 updateSystemDynamic 改写 [1] 不碰 [0]，清空后删除 [1]（length === 1）',
    updatedOk && sys0.systemParts.length === 1 && sys0.systemParts[0].text === origStatic && sys0.content === origStatic,
    `parts=${sys0.systemParts.length}`,
  );

  // 经过 appendSystemDynamic / updateSystemDynamic 后，四家 Provider 出站 system 文本与 renderSystemText 逐字节等价
  const eqMsg = makeSystemMessage('静态主体 A', '动态摘要 B');
  appendSystemDynamic(eqMsg, '文本协议 C');
  updateSystemDynamic(eqMsg, (cur) => cur.replace('动态摘要 B', '动态摘要 B2'));
  const expectedSys = renderSystemText(eqMsg);
  const anthBody = buildAnthropicBody(
    { model: 'claude-sonnet-4-6', messages: [eqMsg, { role: 'user', content: 'hi' }] },
    { id: 'anth', kind: 'anthropic', baseUrl: 'http://127.0.0.1', apiKey: null, extra: {} },
  ).body;
  const anthSys = (anthBody.system ?? []).map((b) => b.text).join('\n\n');
  const oaiSys = toApiMessages([eqMsg, { role: 'user', content: 'hi' }])[0]?.content;
  const gemBody = buildGeminiBody({ model: 'gemini-2.5-pro', messages: [eqMsg, { role: 'user', content: 'hi' }] });
  const gemSys = gemBody.systemInstruction?.parts?.[0]?.text;
  const ollSys = toOllamaMessages([eqMsg, { role: 'user', content: 'hi' }])[0]?.content;
  ok(
    '★ #5 经 appendSystemDynamic / updateSystemDynamic 改写后 Anthropic / OpenAI / Gemini / Ollama 与 renderSystemText 逐字节等价',
    anthSys === expectedSys && oaiSys === expectedSys && gemSys === expectedSys && ollSys === expectedSys,
    `anth=${anthSys === expectedSys}, oai=${oaiSys === expectedSys}, gem=${gemSys === expectedSys}, oll=${ollSys === expectedSys}`,
  );

  // 验证 turn.ts 两处改写点均走 helper，无直接 sys.content = 双写
  const turnSrc = read('apps/server/src/core/turn.ts');
  const turnCode = turnSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  ok(
    '★ #5 turn.ts 两处改写点均走 updateSystemDynamic / appendSystemDynamic，无直接 sys.content = 双写',
    turnCode.includes('updateSystemDynamic(ctx.messages[0]!') &&
      turnCode.includes('appendSystemDynamic(ctx.messages[0]!') &&
      !/\bsys\.content\s*=/.test(turnCode),
    '',
  );
}

// ---------------------------------------------------------------- v1.17.7 触屏底部抽屉
console.log('\n--- v1.17.7 触屏底部抽屉 ---');
{
  const emojiTen = '😀'.repeat(10);
  const emojiFive = `${'😀'.repeat(5)}…`;
  ok(
    '★ v1.17.7 formatSelectionPreview 折叠空白并在超限时按 Unicode 码点截断补省略号',
    formatSelectionPreview('') === '' &&
      formatSelectionPreview('  \n\t  ') === '' &&
      formatSelectionPreview('  第一行\n\t第二行   第三段 ') === '第一行 第二行 第三段' &&
      formatSelectionPreview('abcde', 5) === 'abcde' &&
      formatSelectionPreview('abcdef', 5) === 'abcde…' &&
      formatSelectionPreview(emojiTen, 5) === emojiFive,
    `emoji=${formatSelectionPreview(emojiTen, 5)}`,
  );

  const menuTsx = read('apps/web/src/components/ContextMenu.tsx');
  const menuCss = read('apps/web/src/components/ContextMenu.module.css');
  ok(
    '★ v1.17.7 ContextMenu 支持 sheet 底部抽屉与 headerText，同时保留桌面 clampMenuPos 浮窗路径',
    menuTsx.includes('sheet?: boolean') &&
      menuTsx.includes('headerText?: string') &&
      /useLayoutEffect\([\s\S]{0,120}if\s*\(\s*sheet\s*\)\s*return;/.test(menuTsx) &&
      menuTsx.includes('styles.sheet') &&
      /style=\{sheet\s*\?\s*undefined\s*:/.test(menuTsx) &&
      menuTsx.includes('styles.sheetHandle') &&
      menuTsx.includes('styles.sheetCancel') &&
      menuTsx.includes('preventScroll: true') &&
      menuTsx.includes('clampMenuPos(') &&
      menuTsx.includes('styles.menu') &&
      menuCss.includes('.sheetHandle') &&
      menuCss.includes('.sheetCancel') &&
      menuCss.includes('safe-area-inset-bottom'),
    '',
  );

  const bubbleSrc = read('apps/web/src/components/MessageBubble.tsx');
  const bubbleIdx = bubbleSrc.indexOf('export function MessageBubble(');
  const bubblePart = bubbleSrc.slice(bubbleIdx);
  const bubbleCode = bubbleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const touchIdx = bubblePart.indexOf('styles.touchMore');
  const touchBlock = touchIdx >= 0 ? bubblePart.slice(touchIdx, touchIdx + 700) : '';
  const clearPos = touchBlock.indexOf('clearSelectionIn(bubbleRef.current)');
  const openSheetPos = touchBlock.indexOf('openMenuAt(rect.left, rect.bottom, sel, true)');
  const menuTagIdx = bubblePart.indexOf('<ContextMenu');
  const menuTagBlock = menuTagIdx >= 0 ? bubblePart.slice(menuTagIdx, menuTagIdx + 400) : '';
  const actionCalls = (bubbleCode.match(/messageActions\(/g) ?? []).length;
  const HARDCODED = ['复制正文', '复制为 Markdown', '就选中的一段提问', '复制选中内容'];
  const leaked = HARDCODED.filter((s) => bubbleCode.includes(`'${s}'`) || bubbleCode.includes(`>${s}<`));
  ok(
    '★ v1.17.7 MessageBubble 触屏 ⋯ 先清气泡选区再以 sheet=true 打开，桌面保持浮窗且不破 accept-menu 铁律',
    clearPos >= 0 &&
      openSheetPos > clearPos &&
      menuTagBlock.includes('sheet={menu.sheet}') &&
      menuTagBlock.includes('headerText=') &&
      bubblePart.includes('formatSelectionPreview(') &&
      bubblePart.includes('openMenuAt(e.clientX, e.clientY, selection)') &&
      bubblePart.includes('openMenuAt(r ? r.left + 8 : 100, r ? r.top + 8 : 100, selectedTextIn(bubbleRef.current))') &&
      actionCalls === 2 &&
      leaked.length === 0 &&
      !bubblePart.includes('setTimeout'),
    `clearPos=${clearPos}, openSheetPos=${openSheetPos}, actionCalls=${actionCalls}`,
  );
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n便利性与提示词优化：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
