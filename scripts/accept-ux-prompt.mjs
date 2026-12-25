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
import * as publish from '../apps/server/src/core/publish.ts';
import { resolveExportTarget } from '../apps/web/src/lib/timeline.ts';
import {
  shouldInterceptBubbleContextMenu,
  resolveBubbleSelection,
  nextBubbleSelectionSnapshot,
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

const pass = results.filter((r) => r.pass).length;
console.log(`\n便利性与提示词优化：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
