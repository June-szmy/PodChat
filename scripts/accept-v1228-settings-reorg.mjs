import './lib/isolate.mjs';
// v1.22.8 专项验收 · 设置页 9 页定版重分类（含「插件」主从布局）
// 对照 docs/plans/PLAN-20261231-settings-reorg-v1228.md v3 §5.2 T1~T9（D1~D4 全按默认 A）
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1228-settings-reorg.mjs
//
// Created by Zhili
// Executive Produced by June

import fs from 'node:fs';
import path from 'node:path';
import { readTree } from './lib/source.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SETTINGS_DIR = 'apps/web/src/components/settings';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 260)}` : ''}`);
}

function readSafe(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return { exists: false, content: '' };
  return { exists: true, content: fs.readFileSync(abs, 'utf8') };
}

function idsOf(list) {
  return Array.isArray(list) ? list.map((p) => p?.id) : [];
}

function arrEq(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function hasLazyKeepAlive(src) {
  const hasSetState =
    /useState\s*<\s*Set\s*</.test(src) ||
    /new\s+Set\s*\(/.test(src);
  const hasMountedCheck = /\b(?:mounted|visited)\w*\.has\(/.test(src);
  const hasHiddenKeepAlive =
    /\bhidden\s*=\s*\{/.test(src) ||
    /styles\.hiddenPane/.test(src);
  return {
    ok: hasSetState && hasMountedCheck && hasHiddenKeepAlive,
    detail: `set=${hasSetState} has=${hasMountedCheck} hide=${hasHiddenKeepAlive}`,
  };
}

function checkNoNestedButtons(src) {
  const tokenRe = /<button\b|<\/\s*button\s*>/gi;
  let depth = 0;
  let maxDepth = 0;
  for (const m of src.matchAll(tokenRe)) {
    if (/^<\//.test(m[0])) {
      depth = Math.max(0, depth - 1);
    } else {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    }
  }
  return { ok: maxDepth <= 1, maxDepth };
}

/**
 * 核查源码中每个指定 API 保存调用点（如 api.saveVision(）所在的 try 块内均调用 onSaved?.()
 */
function checkSaveCallSitesOnSaved(src, apiCallName, expectedCount) {
  const indices = [];
  let pos = 0;
  while (true) {
    const idx = src.indexOf(apiCallName, pos);
    if (idx === -1) break;
    indices.push(idx);
    pos = idx + apiCallName.length;
  }
  if (indices.length !== expectedCount) {
    return {
      ok: false,
      detail: `${apiCallName} 出现 ${indices.length} 处（期望 ${expectedCount} 处）`,
    };
  }
  const missingSites = [];
  for (let i = 0; i < indices.length; i++) {
    const callIdx = indices[i];
    // 取调用点后至同级 catch 之前的代码片段（若无 catch 则取至函数结束大括号）
    const after = src.slice(callIdx, callIdx + 1200);
    const catchIdx = after.search(/\}\s*catch\b/);
    const block = catchIdx >= 0 ? after.slice(0, catchIdx) : after.slice(0, 600);
    if (!/\bonSaved\?\.\(\s*\)/.test(block)) {
      const lineNo = src.slice(0, callIdx).split(/\r?\n/).length;
      missingSites.push(`L${lineNo}`);
    }
  }
  return {
    ok: missingSites.length === 0,
    detail: missingSites.length === 0
      ? `${apiCallName} ×${expectedCount} 均含 onSaved?.()`
      : `${apiCallName} 缺失 onSaved?.(): ${missingSites.join(', ')}`,
  };
}

function verifyDeclsSetEquality(actualSet, baselineList) {
  const baselineSet = new Set(baselineList);
  if (actualSet.size !== baselineSet.size) return false;
  for (const name of baselineSet) {
    if (!actualSet.has(name)) return false;
  }
  for (const name of actualSet) {
    if (!baselineSet.has(name)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- Dynamic import (TDD 先红兼容)
let pluginsMod = null;
let pluginsImportErr = '';
try {
  pluginsMod = await import('../apps/web/src/lib/settingsPlugins.ts');
} catch (e) {
  pluginsImportErr = (e && e.message) ? e.message : String(e);
}

const SETTINGS_PLUGINS = pluginsMod?.SETTINGS_PLUGINS;
const filterPlugins = pluginsMod?.filterPlugins;
const derivePluginStatus = pluginsMod?.derivePluginStatus;
const createPluginStatusStore = pluginsMod?.createPluginStatusStore;
const beginPluginRequest = pluginsMod?.beginPluginRequest;
const applyPluginResponse = pluginsMod?.applyPluginResponse;

console.log('\n=== v1.22.8 专项验收（设置页 9 页定版重分类 T1~T9）===\n');

// ================================================================ T1
console.log('--- T1. SETTINGS_PLUGINS 注册表完整性与可扩展契约 ---');
{
  const modReady =
    Array.isArray(SETTINGS_PLUGINS) &&
    typeof filterPlugins === 'function' &&
    typeof derivePluginStatus === 'function' &&
    typeof createPluginStatusStore === 'function' &&
    typeof beginPluginRequest === 'function' &&
    typeof applyPluginResponse === 'function';
  ok(
    'T1-1 settingsPlugins.ts 可导入且导出全部核心符号',
    modReady,
    modReady ? '6 exports ready' : `import failed: ${pluginsImportErr || 'missing exports'}`,
  );

  const expectedIds = ['vision', 'imagegen', 'video', 'search'];
  const actualIds = idsOf(SETTINGS_PLUGINS);
  const uniqueIds = new Set(actualIds);
  ok(
    'T1-2 SETTINGS_PLUGINS 恰好 4 项（vision/imagegen/video/search）且 id 唯一',
    arrEq(actualIds, expectedIds) && uniqueIds.size === 4,
    `got=[${actualIds.join(',')}]`,
  );

  const fieldsOk =
    Array.isArray(SETTINGS_PLUGINS) &&
    SETTINGS_PLUGINS.length === 4 &&
    SETTINGS_PLUGINS.every(
      (p) =>
        p &&
        typeof p.name === 'string' &&
        p.name.trim().length > 0 &&
        typeof p.desc === 'string' &&
        p.desc.trim().length > 0 &&
        Array.isArray(p.keywords) &&
        p.keywords.length > 0 &&
        p.keywords.every((kw) => typeof kw === 'string' && kw.trim().length > 0),
    );
  ok('T1-3 每项具备非空 name / desc / keywords 数组', fieldsOk);
}

// ================================================================ T2
console.log('\n--- T2. filterPlugins 搜索过滤 ---');
{
  const canRun = Array.isArray(SETTINGS_PLUGINS) && typeof filterPlugins === 'function';
  const f = (q) => (canRun ? idsOf(filterPlugins(SETTINGS_PLUGINS, q)) : []);

  ok(
    'T2-1 空串与空白返回全量 4 项',
    canRun &&
      arrEq(f(''), ['vision', 'imagegen', 'video', 'search']) &&
      arrEq(f('   \t '), ['vision', 'imagegen', 'video', 'search']),
    `empty=[${f('').join(',')}] blank=[${f('   \t ').join(',')}]`,
  );

  ok(
    "T2-2 '识图' / 'VLM' / 'ocr' 命中 vision",
    canRun && arrEq(f('识图'), ['vision']) && arrEq(f('VLM'), ['vision']) && arrEq(f('ocr'), ['vision']),
    `识图=[${f('识图')}] VLM=[${f('VLM')}] ocr=[${f('ocr')}]`,
  );

  ok(
    "T2-3 '画图' / 'imagegen' 命中 imagegen",
    canRun && arrEq(f('画图'), ['imagegen']) && arrEq(f('imagegen'), ['imagegen']),
    `画图=[${f('画图')}] imagegen=[${f('imagegen')}]`,
  );

  ok(
    "T2-4 '抽帧' / 'video' 命中 video",
    canRun && arrEq(f('抽帧'), ['video']) && arrEq(f('video'), ['video']),
    `抽帧=[${f('抽帧')}] video=[${f('video')}]`,
  );

  ok(
    "T2-5 'fetch' / '网页' 命中 search",
    canRun && arrEq(f('fetch'), ['search']) && arrEq(f('网页'), ['search']),
    `fetch=[${f('fetch')}] 网页=[${f('网页')}]`,
  );

  ok(
    "T2-6 'gif' 同时命中 vision 与 video",
    canRun && arrEq(f('gif'), ['vision', 'video']),
    `gif=[${f('gif').join(',')}]`,
  );

  ok(
    "T2-7 多词 AND '本地 抓取' 仅命中 search",
    canRun && arrEq(f('本地 抓取'), ['search']),
    `本地 抓取=[${f('本地 抓取').join(',')}]`,
  );

  ok(
    "T2-8 无匹配 'xyz_none' 返回空数组 []",
    canRun && arrEq(f('xyz_none'), []),
    `xyz_none=[${f('xyz_none').join(',')}]`,
  );
}

// ================================================================ T3
console.log('\n--- T3. derivePluginStatus 判别联合全路径与缺字段兜底 ---');
{
  const canRun = typeof derivePluginStatus === 'function';
  const call = (input) => (canRun ? derivePluginStatus(input) : null);

  // vision
  const vOff = call({ id: 'vision', ok: true, data: { config: { mode: 'off' }, ready: false } });
  const vSelf = call({ id: 'vision', ok: true, data: { config: { mode: 'self' }, ready: false } });
  const vVlmOk = call({ id: 'vision', ok: true, data: { config: { mode: 'vlm' }, ready: true } });
  const vBothWarn = call({ id: 'vision', ok: true, data: { config: { mode: 'both' }, ready: false } });
  const vNull = call({ id: 'vision', ok: true, data: { config: null } });
  const vEmpty = call({ id: 'vision', ok: true, data: {} });
  const vWeird = call({ id: 'vision', ok: true, data: { config: { mode: 'weird' }, ready: true } });

  ok(
    'T3-1 vision: off / self(ready=false→active模型直传) / vlm(ready=true→active) / both(ready=false→warning)',
    vOff?.state === 'off' &&
      vSelf?.state === 'active' &&
      String(vSelf?.label ?? '').includes('模型直传') &&
      vVlmOk?.state === 'active' &&
      vBothWarn?.state === 'warning',
    `off=${JSON.stringify(vOff)} self=${JSON.stringify(vSelf)} vlm=${JSON.stringify(vVlmOk)} both=${JSON.stringify(vBothWarn)}`,
  );

  ok(
    "T3-2 vision: config:null / {} / 未知 mode:'weird' 均兜底 off（已关闭）",
    vNull?.state === 'off' &&
      String(vNull?.label ?? '').includes('已关闭') &&
      vEmpty?.state === 'off' &&
      String(vEmpty?.label ?? '').includes('已关闭') &&
      vWeird?.state === 'off' &&
      String(vWeird?.label ?? '').includes('已关闭'),
    `null=${JSON.stringify(vNull)} empty=${JSON.stringify(vEmpty)} weird=${JSON.stringify(vWeird)}`,
  );

  // imagegen
  const iOff = call({ id: 'imagegen', ok: true, data: { config: { enabled: false }, ready: false } });
  const iNull = call({ id: 'imagegen', ok: true, data: { config: null } });
  const iOk = call({ id: 'imagegen', ok: true, data: { config: { enabled: true }, ready: true } });
  const iLocked = call({ id: 'imagegen', ok: true, data: { config: { enabled: true }, ready: false, vaultLocked: true } });
  const iNoCand = call({ id: 'imagegen', ok: true, data: { config: { enabled: true }, ready: false, vaultLocked: false } });

  ok(
    'T3-3 imagegen: off / config:null / active / warning(凭据库锁定 vs 需配可用候选)',
    iOff?.state === 'off' &&
      iNull?.state === 'off' &&
      String(iNull?.label ?? '').includes('已关闭') &&
      iOk?.state === 'active' &&
      iLocked?.state === 'warning' &&
      String(iLocked?.label ?? '').includes('凭据库锁定') &&
      iNoCand?.state === 'warning' &&
      String(iNoCand?.label ?? '').includes('需配可用候选'),
    `off=${JSON.stringify(iOff)} ok=${JSON.stringify(iOk)} locked=${JSON.stringify(iLocked)} noCand=${JSON.stringify(iNoCand)}`,
  );

  // video
  const vidOff = call({ id: 'video', ok: true, data: { config: { mode: 'off' }, ready: false } });
  const vidNull = call({ id: 'video', ok: true, data: { config: null } });
  const vidWeird = call({ id: 'video', ok: true, data: { config: { mode: 'weird' }, ready: true } });
  const vidSelf = call({ id: 'video', ok: true, data: { config: { mode: 'self' }, ready: false } });
  const vidVlmOk = call({ id: 'video', ok: true, data: { config: { mode: 'vlm' }, ready: true } });
  const vidLocked = call({ id: 'video', ok: true, data: { config: { mode: 'vlm' }, ready: false, vaultLocked: true } });
  const vidNoModel = call({ id: 'video', ok: true, data: { config: { mode: 'vlm' }, ready: false, vaultLocked: false } });

  ok(
    'T3-4 video: off / config:null / 未知 mode / self(ready=false→active模型直传) / vlm(active & warning 锁定/需配视频模型)',
    vidOff?.state === 'off' &&
      vidNull?.state === 'off' &&
      String(vidNull?.label ?? '').includes('已关闭') &&
      vidWeird?.state === 'off' &&
      String(vidWeird?.label ?? '').includes('已关闭') &&
      vidSelf?.state === 'active' &&
      String(vidSelf?.label ?? '').includes('模型直传') &&
      vidVlmOk?.state === 'active' &&
      vidLocked?.state === 'warning' &&
      String(vidLocked?.label ?? '').includes('凭据库锁定') &&
      vidNoModel?.state === 'warning' &&
      String(vidNoModel?.label ?? '').includes('需配视频模型'),
    `self=${JSON.stringify(vidSelf)} locked=${JSON.stringify(vidLocked)} noModel=${JSON.stringify(vidNoModel)}`,
  );

  // search
  const sOff = call({ id: 'search', ok: true, data: { config: { enabled: false }, searchReady: false } });
  const sNull = call({ id: 'search', ok: true, data: { config: null } });
  const sOk = call({ id: 'search', ok: true, data: { config: { enabled: true }, searchReady: true } });
  const sLocal = call({
    id: 'search',
    ok: true,
    data: { config: { enabled: true, fetchMode: 'local' }, searchReady: false, fetchReady: true },
  });
  const sNoProv = call({
    id: 'search',
    ok: true,
    data: { config: { enabled: true, fetchMode: 'local' }, searchReady: false, fetchReady: false },
  });

  ok(
    'T3-5 search: off / config:null / active / warning(仅本地抓取就绪 vs 需配搜索供应商)',
    sOff?.state === 'off' &&
      sNull?.state === 'off' &&
      String(sNull?.label ?? '').includes('已关闭') &&
      sOk?.state === 'active' &&
      sLocal?.state === 'warning' &&
      String(sLocal?.label ?? '').includes('仅本地抓取就绪') &&
      sNoProv?.state === 'warning' &&
      String(sNoProv?.label ?? '').includes('需配搜索供应商'),
    `ok=${JSON.stringify(sOk)} local=${JSON.stringify(sLocal)} noProv=${JSON.stringify(sNoProv)}`,
  );

  // error
  const errs = ['vision', 'imagegen', 'video', 'search'].map((id) => call({ id, ok: false, error: 'network' }));
  ok(
    'T3-6 任一 { id, ok: false } 均返回 error（状态获取失败）',
    errs.every((e) => e?.state === 'error' && String(e?.label ?? '').includes('状态获取失败')),
    JSON.stringify(errs),
  );
}

// ================================================================ T4
console.log('\n--- T4. 顶层 9 页契约与入口兼容 ---');
{
  const sharedSrc = readSafe(`${SETTINGS_DIR}/shared.tsx`).content;
  const indexSrc = readSafe(`${SETTINGS_DIR}/index.tsx`).content;
  const chatViewSrc = readSafe('apps/web/src/components/ChatView.tsx').content;

  const expectedTabs = [
    ['profile', '个人与外观'],
    ['chats', '会话与表情'],
    ['rules', '群聊规则'],
    ['agents', 'Agent 与记忆'],
    ['network', '连接与网络'],
    ['plugins', '插件'],
    ['data', '数据'],
    ['cost', '花费与预算'],
    ['security', '安全'],
  ];
  const expectedKeys = expectedTabs.map(([k]) => k);

  const tabTypeMatch = sharedSrc.match(/export\s+type\s+Tab\s*=\s*([\s\S]*?);/);
  const tabTypeBody = tabTypeMatch ? tabTypeMatch[1].replace(/\/\/[^\n]*/g, '') : '';
  const actualKeys = [...tabTypeBody.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  ok(
    'T4-1 shared.tsx Tab 联合类型恰好 9 个 key 且顺序精确匹配定版 9 页',
    arrEq(actualKeys, expectedKeys),
    `got=[${actualKeys.join(',')}]`,
  );

  const tabPairs = [...indexSrc.matchAll(/\[\s*'([a-z]+)'\s*,\s*'([^']+)'\s*\]/g)].map((m) => [m[1], m[2]]);
  const pairsMatch =
    tabPairs.length === expectedTabs.length &&
    tabPairs.every(([k, l], i) => k === expectedTabs[i][0] && l === expectedTabs[i][1]);
  ok(
    'T4-2 index.tsx 页签数组顺序与文案完全匹配定版 9 页',
    pairsMatch,
    `got=${JSON.stringify(tabPairs)}`,
  );

  const branches = [...indexSrc.matchAll(/\{tab === '([a-z]+)' && <([A-Za-z]+)/g)].map((m) => [m[1], m[2]]);
  const branchKeys = branches.map(([k]) => k);
  ok(
    'T4-3 index.tsx 渲染分支恰好 9 条且覆盖全部 9 页 key',
    branches.length === 9 && arrEq(branchKeys, expectedKeys),
    `branches=${branches.map((b) => b.join('>')).join(',')}`,
  );

  const hasInitialTabSync =
    indexSrc.includes('initialTab?: Tab') &&
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(initialTab\)\s*setTab\(initialTab\);\s*\},\s*\[initialTab\]\)/.test(indexSrc);
  const chatViewCallsRules = chatViewSrc.includes("onOpenSettings('rules')");
  ok(
    "T4-4 保留 initialTab?: Tab 与 useEffect 同步，且 ChatView.tsx 仍调用 onOpenSettings('rules')",
    hasInitialTabSync && chatViewCallsRules,
    `initTabSync=${hasInitialTabSync} chatViewRules=${chatViewCallsRules}`,
  );
}

// ================================================================ T5
console.log('\n--- T5. 融合页接线、共用 SubTabs、惰性保活与零遗漏 ---');
{
  const sharedSrc = readSafe(`${SETTINGS_DIR}/shared.tsx`).content;
  const profileApp = readSafe(`${SETTINGS_DIR}/ProfileAppearanceTab.tsx`);
  const chatsStickers = readSafe(`${SETTINGS_DIR}/ChatsStickersTab.tsx`);
  const network = readSafe(`${SETTINGS_DIR}/NetworkTab.tsx`);
  const dataStorage = readSafe(`${SETTINGS_DIR}/DataStorageTab.tsx`);
  const agentsSrc = readSafe(`${SETTINGS_DIR}/AgentsTab.tsx`).content;
  const memoryCards = readSafe(`${SETTINGS_DIR}/MemoryCards.tsx`);
  const dataSrc = readSafe(`${SETTINGS_DIR}/DataTab.tsx`).content;
  const securitySrc = readSafe(`${SETTINGS_DIR}/SecurityTab.tsx`).content;

  const hasSubTabs =
    /export\s+function\s+SubTabs\b/.test(sharedSrc) &&
    /export\s+interface\s+SubTabItem\b/.test(sharedSrc) &&
    sharedSrc.includes('role="tablist"') &&
    sharedSrc.includes('role="tab"') &&
    sharedSrc.includes('aria-selected');
  ok('T5-1 shared.tsx 导出 SubTabItem / SubTabs（含 role="tablist"/role="tab"/aria-selected）', hasSubTabs);

  ok(
    'T5-2 ProfileAppearanceTab.tsx 挂载 <ProfileTab 与 <UiTab',
    profileApp.exists && /<ProfileTab\b/.test(profileApp.content) && /<UiTab\b/.test(profileApp.content),
    profileApp.exists ? 'found' : 'ProfileAppearanceTab.tsx missing',
  );

  const csLazy = hasLazyKeepAlive(chatsStickers.content);
  ok(
    'T5-3 ChatsStickersTab.tsx 复用 <SubTabs、挂载 <ChatsTab/<StickersTab 且实现惰性保活',
    chatsStickers.exists &&
      /<SubTabs\b/.test(chatsStickers.content) &&
      /<ChatsTab\b/.test(chatsStickers.content) &&
      /<StickersTab\b/.test(chatsStickers.content) &&
      csLazy.ok,
    chatsStickers.exists ? csLazy.detail : 'ChatsStickersTab.tsx missing',
  );

  const netLazy = hasLazyKeepAlive(network.content);
  const netDefs =
    /export\s+function\s+OutboundNetworkCard\b/.test(network.content) &&
    /export\s+function\s+LanSection\b/.test(network.content);
  const netMounts =
    /<SubTabs\b/.test(network.content) &&
    /<ProvidersTab\b/.test(network.content) &&
    /<ExternalTab\b/.test(network.content) &&
    /<OutboundNetworkCard\b/.test(network.content);
  ok(
    'T5-4 NetworkTab.tsx 复用 <SubTabs、惰性保活、同文件定义 OutboundNetworkCard/LanSection 并挂载三块内容',
    network.exists && netDefs && netMounts && netLazy.ok,
    network.exists ? `defs=${netDefs} mounts=${netMounts} ${netLazy.detail}` : 'NetworkTab.tsx missing',
  );

  const dsLazy = hasLazyKeepAlive(dataStorage.content);
  ok(
    'T5-5 DataStorageTab.tsx 复用 <SubTabs、挂载 <DataTab/<SharedTab 且实现惰性保活',
    dataStorage.exists &&
      /<SubTabs\b/.test(dataStorage.content) &&
      /<DataTab\b/.test(dataStorage.content) &&
      /<SharedTab\b/.test(dataStorage.content) &&
      dsLazy.ok,
    dataStorage.exists ? dsLazy.detail : 'DataStorageTab.tsx missing',
  );

  const memCardsOk =
    memoryCards.exists &&
    /export\s+function\s+AutoSummaryCard\b/.test(memoryCards.content) &&
    /export\s+function\s+ReflectCard\b/.test(memoryCards.content);
  ok('T5-6 MemoryCards.tsx 导出 AutoSummaryCard 与 ReflectCard', memCardsOk);

  const agentsLines = agentsSrc.split(/\r?\n/).length;
  const agentsImportsMem = /from\s+['"]\.\/MemoryCards\.tsx['"]/.test(agentsSrc);
  const agentsMountsMem =
    /<CoreLimitsCard\b/.test(agentsSrc) &&
    /<AutoSummaryCard\b/.test(agentsSrc) &&
    /<ReflectCard\b/.test(agentsSrc);
  const agentsCollapsible =
    /<CollapsibleSection\b[\s\S]{0,200}?id="agent-limits"/.test(agentsSrc) &&
    /useState\(\s*false\s*\)/.test(agentsSrc) &&
    /<GlobalLimitsCard\b/.test(agentsSrc) &&
    /<ToolBudgetCard\b/.test(agentsSrc) &&
    /<UtilityModelCard\b/.test(agentsSrc);

  // D1=A：JSX 中 Agent 档案主体（styles.agentLayout）排在记忆三件套与折叠限额之前
  const returnIdx = agentsSrc.lastIndexOf('return (');
  const jsxPart = returnIdx >= 0 ? agentsSrc.slice(returnIdx) : agentsSrc;
  const layoutPos = jsxPart.indexOf('styles.agentLayout');
  const corePos = jsxPart.indexOf('<CoreLimitsCard');
  const autoSumPos = jsxPart.indexOf('<AutoSummaryCard');
  const reflectPos = jsxPart.indexOf('<ReflectCard');
  const collapsePos = jsxPart.indexOf('<CollapsibleSection');
  const d1OrderOk =
    layoutPos >= 0 &&
    corePos > layoutPos &&
    autoSumPos > layoutPos &&
    reflectPos > layoutPos &&
    collapsePos > layoutPos;

  ok(
    'T5-7 AgentsTab.tsx 显式挂载记忆三件套 + 受控默认收起 agent-limits 折叠区 + D1=A 顺序 + ≤500 行',
    agentsImportsMem && agentsMountsMem && agentsCollapsible && d1OrderOk && agentsLines <= 500,
    `imports=${agentsImportsMem} mounts=${agentsMountsMem} collapse=${agentsCollapsible} d1=${d1OrderOk} lines=${agentsLines}`,
  );

  const dataClean =
    !dataSrc.includes('api.summaryAuto') &&
    !dataSrc.includes('api.setSummaryAuto') &&
    dataSrc.includes('立即摘要') &&
    dataSrc.includes('api.summarize');
  ok(
    'T5-8 DataTab.tsx 迁出 summaryAuto 全局开关并保留「立即摘要」+ api.summarize',
    dataClean,
    `hasSummaryAuto=${dataSrc.includes('summaryAuto')} hasSummarize=${dataSrc.includes('api.summarize')}`,
  );

  const securityClean =
    !securitySrc.includes('reflectEnabled') &&
    !securitySrc.includes('getProxyConfig') &&
    !securitySrc.includes('LanSection') &&
    !securitySrc.includes('chatLayout');
  ok(
    'T5-9 SecurityTab.tsx 不再含 reflectEnabled / getProxyConfig / LanSection / chatLayout 死代码',
    securityClean,
    `reflect=${securitySrc.includes('reflectEnabled')} proxy=${securitySrc.includes('getProxyConfig')} lan=${securitySrc.includes('LanSection')} layout=${securitySrc.includes('chatLayout')}`,
  );
}

// ================================================================ T6
console.log('\n--- T6. 插件竞态状态机运行态单测 + 重试契约 + 6 处保存连线 + 字面量惰性保活 ---');
{
  const canRunMachine =
    typeof createPluginStatusStore === 'function' &&
    typeof beginPluginRequest === 'function' &&
    typeof applyPluginResponse === 'function';

  // ① 4 路并发中 1 路 ok:false 落 error，不阻断其余 3 路落盘
  {
    let pass = false;
    let detail = 'settingsPlugins.ts unavailable';
    if (canRunMachine) {
      let store = createPluginStatusStore();
      const ids = ['vision', 'imagegen', 'video', 'search'];
      const reqIds = {};
      for (const id of ids) {
        const next = beginPluginRequest(store, id);
        store = next.store;
        reqIds[id] = next.reqId;
      }
      const r1 = applyPluginResponse(store, 'vision', reqIds.vision, { id: 'vision', ok: true, data: { config: { mode: 'self' }, ready: false } });
      store = r1.store;
      const r2 = applyPluginResponse(store, 'imagegen', reqIds.imagegen, { id: 'imagegen', ok: false, error: '500' });
      store = r2.store;
      const r3 = applyPluginResponse(store, 'video', reqIds.video, { id: 'video', ok: true, data: { config: { mode: 'vlm' }, ready: true } });
      store = r3.store;
      const r4 = applyPluginResponse(store, 'search', reqIds.search, { id: 'search', ok: true, data: { config: { enabled: false }, searchReady: false } });
      store = r4.store;
      pass =
        r1.applied === true &&
        r2.applied === true &&
        r3.applied === true &&
        r4.applied === true &&
        store.status.vision?.state === 'active' &&
        store.status.imagegen?.state === 'error' &&
        store.status.video?.state === 'active' &&
        store.status.search?.state === 'off';
      detail = JSON.stringify(store.status);
    }
    ok('T6-1 运行态①：4 路并发中 1 路 ok:false 落 error，不阻断其余 3 路落盘', pass, detail);
  }

  // ② 初始慢 GET #1 在途 → beginPluginRequest 分配 #2 先返回 off → 旧 #1 晚到返回 active 必须拒收
  {
    let pass = false;
    let detail = 'settingsPlugins.ts unavailable';
    if (canRunMachine) {
      let store = createPluginStatusStore();
      const b1 = beginPluginRequest(store, 'vision');
      store = b1.store;
      const b2 = beginPluginRequest(store, 'vision');
      store = b2.store;
      const a2 = applyPluginResponse(store, 'vision', b2.reqId, { id: 'vision', ok: true, data: { config: { mode: 'off' }, ready: false } });
      store = a2.store;
      const a1 = applyPluginResponse(store, 'vision', b1.reqId, { id: 'vision', ok: true, data: { config: { mode: 'vlm' }, ready: true } });
      store = a1.store;
      pass =
        b2.reqId > b1.reqId &&
        a2.applied === true &&
        a1.applied === false &&
        store.status.vision?.state === 'off';
      detail = `req1=${b1.reqId} req2=${b2.reqId} a2=${a2.applied} a1=${a1.applied} state=${store.status.vision?.state}`;
    }
    ok('T6-2 运行态②：慢 GET #1 晚到被新代次 #2 拒收（applied===false），状态维持 off', pass, detail);
  }

  // ③ 连续两次保存乱序回包只认最新代次
  {
    let pass = false;
    let detail = 'settingsPlugins.ts unavailable';
    if (canRunMachine) {
      let store = createPluginStatusStore();
      const s1 = beginPluginRequest(store, 'search');
      store = s1.store;
      const s2 = beginPluginRequest(store, 'search');
      store = s2.store;
      const s3 = beginPluginRequest(store, 'search');
      store = s3.store;
      const r3 = applyPluginResponse(store, 'search', s3.reqId, { id: 'search', ok: true, data: { config: { enabled: true }, searchReady: true } });
      store = r3.store;
      const r2 = applyPluginResponse(store, 'search', s2.reqId, { id: 'search', ok: true, data: { config: { enabled: false }, searchReady: false } });
      store = r2.store;
      const r1 = applyPluginResponse(store, 'search', s1.reqId, { id: 'search', ok: false, error: 'timeout' });
      store = r1.store;
      pass =
        r3.applied === true &&
        r2.applied === false &&
        r1.applied === false &&
        store.status.search?.state === 'active';
      detail = `r3=${r3.applied} r2=${r2.applied} r1=${r1.applied} state=${store.status.search?.state}`;
    }
    ok('T6-3 运行态③：连续多次保存乱序回包只认最新代次', pass, detail);
  }

  // ④ 错误态重试恢复 + 旧失败包晚到拒收
  {
    let pass = false;
    let detail = 'settingsPlugins.ts unavailable';
    if (canRunMachine) {
      let store = createPluginStatusStore();
      const e1 = beginPluginRequest(store, 'imagegen');
      store = e1.store;
      const applyErr = applyPluginResponse(store, 'imagegen', e1.reqId, { id: 'imagegen', ok: false, error: 'fail-1' });
      store = applyErr.store;
      const failedState = store.status.imagegen?.state;

      const e2 = beginPluginRequest(store, 'imagegen');
      store = e2.store;
      const applyOk = applyPluginResponse(store, 'imagegen', e2.reqId, {
        id: 'imagegen',
        ok: true,
        data: { config: { enabled: true }, ready: true },
      });
      store = applyOk.store;
      const recoveredState = store.status.imagegen?.state;

      // 更早 #1 失败包晚到必须被拒收，不能打回 error
      const lateErr = applyPluginResponse(store, 'imagegen', e1.reqId, { id: 'imagegen', ok: false, error: 'late-fail-1' });
      store = lateErr.store;

      pass =
        applyErr.applied === true &&
        failedState === 'error' &&
        applyOk.applied === true &&
        recoveredState === 'active' &&
        lateErr.applied === false &&
        store.status.imagegen?.state === 'active';
      detail = `failed=${failedState} recovered=${recoveredState} lateApplied=${lateErr.applied} final=${store.status.imagegen?.state}`;
    }
    ok('T6-4 运行态④：错误态重试恢复为 active，且旧 #1 失败包晚到被拒收不打回 error', pass, detail);
  }

  // ⑤ PluginsTab.tsx 源码连线
  const pluginsTab = readSafe(`${SETTINGS_DIR}/PluginsTab.tsx`);
  const pSrc = pluginsTab.content;
  const pLazy = hasLazyKeepAlive(pSrc);
  const hasEmptySearch =
    pSrc.includes('没有匹配的插件') &&
    /清空/.test(pSrc) &&
    !/setSelected(?:Id)?\(\s*(?:null|undefined|'')/.test(pSrc);
  const pWiring =
    pluginsTab.exists &&
    pSrc.includes('Promise.allSettled') &&
    pSrc.includes('createPluginStatusStore') &&
    pSrc.includes('beginPluginRequest') &&
    pSrc.includes('applyPluginResponse') &&
    /\blocked\b/.test(pSrc) &&
    pLazy.ok &&
    hasEmptySearch;
  ok(
    'T6-5 PluginsTab.tsx 接入 Promise.allSettled + 状态机 + locked 监听 + 惰性保活 + 空搜索态保住选中态',
    pWiring,
    pluginsTab.exists
      ? `settled=${pSrc.includes('Promise.allSettled')} locked=${/\blocked\b/.test(pSrc)} ${pLazy.detail} empty=${hasEmptySearch}`
      : 'PluginsTab.tsx missing',
  );

  // ⑥ 错误态显式重试 UI 契约（外层 .pluginItemRow + 同级 .pluginRetryBtn + 非嵌套 button + refreshPlugin(）
  const noNestedBtn = checkNoNestedButtons(pSrc);
  const hasRetryUi =
    pluginsTab.exists &&
    pSrc.includes('styles.pluginItemRow') &&
    pSrc.includes('styles.pluginRetryBtn') &&
    /state\s*===\s*'error'/.test(pSrc) &&
    /refreshPlugin\s*\(/.test(pSrc) &&
    noNestedBtn.ok;
  ok(
    'T6-6 PluginsTab.tsx 错误态显式重试 UI（.pluginItemRow + 同级 .pluginRetryBtn + 无嵌套 <button> + refreshPlugin）',
    hasRetryUi,
    pluginsTab.exists
      ? `row=${pSrc.includes('styles.pluginItemRow')} retryBtn=${pSrc.includes('styles.pluginRetryBtn')} maxBtnDepth=${noNestedBtn.maxDepth}`
      : 'PluginsTab.tsx missing',
  );

  // ⑦ 字面量挂载 4 个插件组件并传 onSaved 触发 refreshPlugin(
  const literalMountsOk =
    pluginsTab.exists &&
    /<VisionTab\b[\s\S]{0,160}?onSaved=\{[\s\S]{0,120}?refreshPlugin\s*\(\s*'vision'\s*\)/.test(pSrc) &&
    /<ImageGenCard\b[\s\S]{0,160}?onSaved=\{[\s\S]{0,120}?refreshPlugin\s*\(\s*'imagegen'\s*\)/.test(pSrc) &&
    /<VideoCard\b[\s\S]{0,160}?onSaved=\{[\s\S]{0,120}?refreshPlugin\s*\(\s*'video'\s*\)/.test(pSrc) &&
    /<SearchTab\b[\s\S]{0,160}?onSaved=\{[\s\S]{0,120}?refreshPlugin\s*\(\s*'search'\s*\)/.test(pSrc);
  ok(
    'T6-7 PluginsTab.tsx 字面量挂载 <VisionTab/<ImageGenCard/<VideoCard/<SearchTab 且全传 onSaved 触发 refreshPlugin',
    literalMountsOk,
  );

  // ⑧ 4 个叶组件全部 6 处保存调用点均调 onSaved?.()
  const visionSrc = readSafe(`${SETTINGS_DIR}/VisionTab.tsx`).content;
  const imageGenSrc = readSafe(`${SETTINGS_DIR}/ImageGenCard.tsx`).content;
  const videoSrc = readSafe(`${SETTINGS_DIR}/VideoCard.tsx`).content;
  const searchSrc = readSafe(`${SETTINGS_DIR}/SearchTab.tsx`).content;

  const vSave = checkSaveCallSitesOnSaved(visionSrc, 'api.saveVision(', 2);
  const iSave = checkSaveCallSitesOnSaved(imageGenSrc, 'api.putImageGen(', 2);
  const vidSave = checkSaveCallSitesOnSaved(videoSrc, 'api.saveVideo(', 1);
  const sSave = checkSaveCallSitesOnSaved(searchSrc, 'api.saveSearch(', 1);

  ok(
    'T6-8 四叶组件全部 6 处保存调用点均调用 onSaved?.()（saveVision×2 / putImageGen×2 / saveVideo×1 / saveSearch×1）',
    vSave.ok && iSave.ok && vidSave.ok && sSave.ok,
    `${vSave.detail} | ${iSave.detail} | ${vidSave.detail} | ${sSave.detail}`,
  );

  // ⑨ VisionTab.tsx 剥离 ImageGenCard 与 VideoCard
  const visionDetached =
    !visionSrc.includes('ImageGenCard') &&
    !visionSrc.includes('VideoCard');
  ok(
    'T6-9 VisionTab.tsx 不再 import 或渲染 <ImageGenCard 与 <VideoCard',
    visionDetached,
    `ImageGenCard=${visionSrc.includes('ImageGenCard')} VideoCard=${visionSrc.includes('VideoCard')}`,
  );
}

// ================================================================ T7
console.log('\n--- T7. 样式与移动端红线 ---');
{
  const cssSrc = readSafe('apps/web/src/components/Settings.module.css').content;
  const requiredClasses = [
    '.pluginLayout',
    '.pluginItemRow',
    '.pluginRetryBtn',
    '.subTabs',
    '.hiddenPane',
    '.pluginDotActive',
    '.pluginDotWarning',
    '.pluginDotOff',
    '.pluginDotError',
  ];
  const missingClasses = requiredClasses.filter((cls) => !new RegExp(`\\${cls}(?![A-Za-z0-9_-])`).test(cssSrc));
  ok(
    'T7-1 Settings.module.css 定义全部必需插件/子页签/圆点样式类',
    missingClasses.length === 0,
    missingClasses.length ? `missing: ${missingClasses.join(', ')}` : 'all 9 classes present',
  );

  const media640Blocks = [...cssSrc.matchAll(/@media\s*\(\s*max-width\s*:\s*640px\s*\)\s*\{([\s\S]*?)\r?\n\}/g)].map(
    (m) => m[1],
  );
  const media640Text = media640Blocks.join('\n');
  const hasNarrowAdapt =
    media640Text.includes('.pluginLayout') &&
    (media640Text.includes('.pluginList') || media640Text.includes('grid-template-columns'));
  ok(
    'T7-2 Settings.module.css 在 @media (max-width: 640px) 下包含插件布局窄屏适配',
    hasNarrowAdapt,
    `blocks=${media640Blocks.length}`,
  );

  const settingsTree = readTree(SETTINGS_DIR);
  const vhCount = (cssSrc.match(/100vh/g) ?? []).length + (settingsTree.match(/100vh/g) ?? []).length;
  ok('T7-3 无新增 100vh（Settings.module.css + settings/ 总数 ≤ 2）', vhCount <= 2, `100vh count=${vhCount}`);

  const lsMatches = settingsTree.match(/localStorage\.(?:setItem|getItem|removeItem)\(([^,)]+)/g) ?? [];
  const onlySizeKey = lsMatches.every((m) => m.includes('SETTINGS_SIZE_KEY'));
  ok(
    'T7-4 settings/ 下无新增 localStorage 键（只允许 SETTINGS_SIZE_KEY）',
    onlySizeKey,
    `matches=${lsMatches.length}`,
  );
}

// ================================================================ T8
console.log('\n--- T8. 旧 Tab 路径中文引导文案清理 ---');
{
  const appSrc = readSafe('apps/web/src/App.tsx').content;
  const stickerSrc = readSafe('apps/web/src/components/StickerPicker.tsx').content;
  const chatListSrc = readSafe('apps/web/src/components/ChatList.tsx').content;
  const rulesSrc = readSafe(`${SETTINGS_DIR}/RulesTab.tsx`).content;
  const chatsSrc = readSafe(`${SETTINGS_DIR}/ChatsTab.tsx`).content;
  const visionSrc = readSafe(`${SETTINGS_DIR}/VisionTab.tsx`).content;

  ok(
    'T8-1 App.tsx 不再含旧「设置 → 安全」/「安全」页签指引 LAN 令牌，已改为「连接与网络」',
    !appSrc.includes('设置 → 安全') &&
      !appSrc.includes('「安全」页签') &&
      appSrc.includes('连接与网络'),
  );

  ok(
    'T8-2 StickerPicker.tsx 不再含旧裸路径「设置 → 表情」，已更新为「设置 → 会话与表情 → 表情」',
    !stickerSrc.includes('设置 → 表情') && stickerSrc.includes('设置 → 会话与表情 → 表情'),
  );

  const chatListVisible = chatListSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok(
    'T8-3 ChatList.tsx 不再含旧裸路径「设置 → 会话」，已更新为「设置 → 会话与表情」',
    !/设置\s*→\s*会话(?!与表情)/.test(chatListVisible) && chatListVisible.includes('设置 → 会话与表情'),
  );

  const tabsCopyUpdated =
    !rulesSrc.includes('先去「会话」页') &&
    rulesSrc.includes('「会话与表情」页') &&
    !chatsSrc.includes('先去 Agent 页') &&
    chatsSrc.includes('「Agent 与记忆」页') &&
    !visionSrc.includes('「供应商」页') &&
    visionSrc.includes('「连接与网络」页');
  ok(
    'T8-4 RulesTab / ChatsTab / VisionTab 中文引导文案已同步为新 9 页名称',
    tabsCopyUpdated,
    `rules=${rulesSrc.includes('「会话与表情」页')} chats=${chatsSrc.includes('「Agent 与记忆」页')} vision=${visionSrc.includes('「连接与网络」页')}`,
  );
}

// ================================================================ T9
console.log('\n--- T9. settings-decls.json（66 项）双向集合相等 + 变异自检 ---');
{
  const baseline = JSON.parse(readSafe('scripts/fixtures/settings-decls.json').content || '{}');
  const baselineList = Array.isArray(baseline.decls) ? baseline.decls.map((d) => d.name) : [];
  const files = fs
    .readdirSync(path.join(ROOT, SETTINGS_DIR))
    .filter((n) => n.endsWith('.tsx'))
    .sort();

  const defRe = /^(?:export )?(?:async )?(?:function|const|type|interface)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  const actualSet = new Set();
  const dupes = [];
  for (const n of files) {
    const src = readSafe(`${SETTINGS_DIR}/${n}`).content;
    const seenInFile = new Set();
    for (const m of src.matchAll(defRe)) {
      const name = m[1];
      if (seenInFile.has(name)) dupes.push(`${n}:${name}`);
      seenInFile.add(name);
      actualSet.add(name);
    }
  }

  ok(
    'T9-1 settings-decls.json 基线总数更新为 66 项',
    baseline.total === 66 && baselineList.length === 66,
    `total=${baseline.total} len=${baselineList.length}`,
  );

  const baselineSet = new Set(baselineList);
  const missing = baselineList.filter((name) => !actualSet.has(name));
  const extra = [...actualSet].filter((name) => !baselineSet.has(name));
  const eqOk = verifyDeclsSetEquality(actualSet, baselineList) && dupes.length === 0;
  ok(
    'T9-2 settings/*.tsx 实际顶层声明与 settings-decls.json 双向精确集合相等且单文件无重名',
    eqOk,
    `actual=${actualSet.size} baseline=${baselineSet.size} missing=[${missing.join(',')}] extra=[${extra.join(',')}] dupes=[${dupes.join(',')}]`,
  );

  // 内存态增/删变异自检：删 1 项与多 1 项均必返回 false
  const sampleSet = new Set(baselineList);
  const minusOne = new Set(baselineList.slice(1));
  const plusOne = new Set([...baselineList, '__MutatedExtraDecl__']);
  const mutationSelfCheck =
    baselineList.length > 0 &&
    verifyDeclsSetEquality(sampleSet, baselineList) === true &&
    verifyDeclsSetEquality(minusOne, baselineList) === false &&
    verifyDeclsSetEquality(plusOne, baselineList) === false;
  ok(
    'T9-3 内存态增/删变异自检（删 1 项与多 1 项均必触发校验函数返回 false）',
    mutationSelfCheck,
  );
}

// ================================================================ 汇总
const pass = results.filter((r) => r.pass).length;
console.log(`\nv1.22.8 设置页重分类专项：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
