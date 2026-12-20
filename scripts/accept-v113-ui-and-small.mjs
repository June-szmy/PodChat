// 专项验收 · v1.13.0 前端供应商预设/联动、搜索超时、路径前缀报错与外部 API 文档对账（`accept-v113-ui-and-small`）
//
// 覆盖 DESIGN-20261219-provider-adapters-draft.md §3.4 / §3.5 / §5 批 4 验收项：
//   1. websearch.ts：timeoutMs 钳位 [3000, 120000]（下限 / 上限 / NaN / 合法值）
//   2. SearchTab.tsx：单次超时输入框（min=3 / max=120 / 保存 timeoutMs）
//   3. shared.tsx & ProvidersTab.tsx：去掉过时文案、原生预设含 kind、联动更新、/openai 警告
//   4. files.ts & preview.ts：路径前缀报错回显、前导符号提示、shared/ 存在性提示（仍拒绝）、../ 防泄露
//   5. docs/reference/EXTERNAL-API.md：6 处代码对账断言
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v113-ui-and-small.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const readFile = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const { readSearchConfig, writeSearchConfig } = await import('../apps/server/src/core/websearch.ts');
const { setSetting, insertProvider, insertAgent } = await import('../apps/server/src/core/repo.ts');
const { checkAltModel, setAltModel, resolveModel } = await import('../apps/server/src/core/modeltier.ts');
const { splitVirtualPath, sharedRoot, formatPathOutsidePrefixError } = await import('../apps/server/src/core/files.ts');
const { previewFile } = await import('../apps/server/src/core/preview.ts');

// ================================================================ 1. websearch.ts timeoutMs 钳位
console.log('\n--- 1. websearch.ts timeoutMs 钳位 [3000, 120000] ---');
{
  const low = writeSearchConfig({ timeoutMs: 500 });
  ok('1.1 writeSearchConfig(500) 下限钳位到 3000ms', low.timeoutMs === 3000 && readSearchConfig().timeoutMs === 3000, JSON.stringify(low));

  const high = writeSearchConfig({ timeoutMs: 999999 });
  ok('1.2 writeSearchConfig(999999) 上限钳位到 120000ms', high.timeoutMs === 120000 && readSearchConfig().timeoutMs === 120000, JSON.stringify(high));

  const valid = writeSearchConfig({ timeoutMs: 45000 });
  ok('1.3 writeSearchConfig(45000) 合法值原样落盘', valid.timeoutMs === 45000 && readSearchConfig().timeoutMs === 45000, JSON.stringify(valid));

  const nanKeep = writeSearchConfig({ timeoutMs: Number.NaN });
  setSetting('search.config', { plain: JSON.stringify({ enabled: false, provider_id: null, timeoutMs: 'not-a-number' }) });
  const nanRead = readSearchConfig();
  ok(
    '1.4 NaN 写入保持原值且脏 JSON 读出回落默认 20000ms',
    nanKeep.timeoutMs === 45000 && nanRead.timeoutMs === 20000,
    JSON.stringify({ nanKeep: nanKeep.timeoutMs, nanRead: nanRead.timeoutMs }),
  );
}

// ================================================================ 2. SearchTab.tsx 源码断言
console.log('\n--- 2. SearchTab.tsx 单次超时输入断言 ---');
{
  const src = readFile('apps/web/src/components/settings/SearchTab.tsx');
  ok(
    '2.1 SearchTab.tsx 含「单次超时」输入框、min={3}、max={120} 且保存 timeoutMs',
    src.includes('单次超时') && src.includes('min={3}') && src.includes('max={120}') && /save\(\{\s*timeoutMs:/.test(src),
    '',
  );
}

// ================================================================ 3. shared.tsx & ProvidersTab.tsx 源码断言
console.log('\n--- 3. shared.tsx & ProvidersTab.tsx 原生预设与联动断言 ---');
{
  const sharedSrc = readFile('apps/web/src/components/settings/shared.tsx');
  const provSrc = readFile('apps/web/src/components/settings/ProvidersTab.tsx');

  ok(
    '3.1 shared.tsx 已去掉过时「P1 暂按兼容端点走」并换为原生 API 文案',
    !sharedSrc.includes('P1 暂按兼容端点走') &&
      sharedSrc.includes('Anthropic 原生 Messages API') &&
      sharedSrc.includes('Google Gemini 原生 API'),
    '',
  );

  ok(
    '3.2 BASE_URL_PRESETS 含 Anthropic 原生 / Gemini 原生 / Gemini OpenAI 兼容且带 kind',
    /Anthropic（原生）[\s\S]{0,80}kind:\s*'anthropic'/.test(sharedSrc) &&
      /Gemini（原生 AI Studio）[\s\S]{0,80}kind:\s*'gemini'/.test(sharedSrc) &&
      /Gemini（OpenAI 兼容）[\s\S]{0,80}kind:\s*'openai-compat'/.test(sharedSrc) &&
      /Ollama（本机）[\s\S]{0,80}kind:\s*'ollama'/.test(sharedSrc),
    '',
  );

  ok(
    '3.3 ProvidersTab.tsx 点击快填芯片联动更新 kind 且按 kind 切换 placeholder',
    /kind:\s*b\.kind\s*\?\?\s*draft\.kind/.test(provSrc) &&
      provSrc.includes('sk-ant-...') &&
      provSrc.includes('AIza...'),
    '',
  );

  const provUserText = provSrc.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
  ok(
    '3.4 ProvidersTab.tsx 含 Gemini + /openai 误配警告且用户可见文案不含 v1.13 版本号',
    /\/openai/.test(provSrc) &&
      provSrc.includes('generativelanguage.googleapis.com/v1beta') &&
      !/v1\.13/.test(provUserText),
    '',
  );
}

// ================================================================ 4. files.ts & preview.ts 路径前缀报错实测
console.log('\n--- 4. files.ts & preview.ts 路径前缀报错实测 ---');
{
  const e1 = splitVirtualPath('foo/bar.md');
  const p1 = await previewFile('foo/bar.md');
  ok(
    '4.1 foo/bar.md → code==="path_outside"，回显收到路径并含 shared/ 示例（files 与 preview 一致）',
    !('root' in e1) &&
      e1.code === 'path_outside' &&
      e1.error.includes('foo/bar.md') &&
      e1.error.includes('shared/') &&
      !p1.ok &&
      p1.code === 'path_outside' &&
      p1.error === e1.error,
    JSON.stringify({ e1, p1 }),
  );

  const e2 = splitVirtualPath('./shared/demo/a.md');
  ok(
    '4.2 ./shared/demo/a.md → code==="path_outside"，提示去掉前导符号后应为 "shared/demo/a.md"',
    !('root' in e2) &&
      e2.code === 'path_outside' &&
      e2.error.includes('去掉前导符号后应为 "shared/demo/a.md"'),
    JSON.stringify(e2),
  );

  const hintDir = path.join(sharedRoot(), 'hint-dir');
  fs.mkdirSync(hintDir, { recursive: true });
  fs.writeFileSync(path.join(hintDir, 'doc.md'), '# hello\n', 'utf8');
  const e3 = splitVirtualPath('hint-dir/doc.md');
  ok(
    '4.3 shared/ 下存在的 hint-dir/doc.md 仍严格拒绝（path_outside）并提示是不是想访问 "shared/hint-dir/doc.md"',
    !('root' in e3) &&
      e3.code === 'path_outside' &&
      e3.error.includes('是不是想访问 "shared/hint-dir/doc.md"'),
    JSON.stringify(e3),
  );

  // 在 sharedRoot 同级建一个越界文件，验证 ../escape.md 绝不泄露存在性提示
  const escapeFile = path.resolve(sharedRoot(), '..', 'escape.md');
  fs.writeFileSync(escapeFile, 'secret', 'utf8');
  const e4 = splitVirtualPath('../escape.md');
  const e4Fmt = formatPathOutsidePrefixError('../escape.md');
  ok(
    '4.4 ../escape.md → code==="path_outside" 且绝不泄露越界存在性提示',
    !('root' in e4) &&
      e4.code === 'path_outside' &&
      !e4.error.includes('是不是想访问') &&
      !e4Fmt.error.includes('是不是想访问'),
    JSON.stringify({ e4, e4Fmt }),
  );
}

// ================================================================ 5. EXTERNAL-API.md 6 处代码对账
console.log('\n--- 5. docs/reference/EXTERNAL-API.md 6 处代码对账 ---');
{
  const doc = readFile('docs/reference/EXTERNAL-API.md');
  ok(
    '5.1 抬头已更新（不再停留在旧 # ...（v1.8.0）标题）且引用真实路径 apps/server/src/api/ext.ts（无 api/routes/ext.ts）',
    !/^#[^\n]*v1\.8\.0/m.test(doc) &&
      doc.includes('apps/server/src/api/ext.ts') &&
      !doc.includes('api/routes/ext.ts'),
    '',
  );
  ok(
    '5.2 补明 /messages limit 上限 200 与 maxChars 属客户端 MCP 桥参数（服务端无此参数）',
    /limit[^\n]*200/.test(doc) && /maxChars[^\n]*服务端[^\n]*无此/.test(doc),
    '',
  );
  ok(
    '5.3 补齐 /wait 第 6 个 reason="closed"、roundActive 硬编码 false 说明与 /me files.root 两道闸说明',
    /\|\s*`closed`\s*\|/.test(doc) &&
      /roundActive[\s\S]{0,80}false/.test(doc) &&
      /expose_paths/.test(doc) &&
      /两道闸/.test(doc),
    '',
  );
}

// ================================================================ 6. 省电档自定义模型（前后端闭环）
console.log('\n--- 6. 省电档自定义模型（custom:true 放行 + 默认仍 400 + AgentsTab UI） ---');
{
  insertProvider({ id: 'prov-alt-custom', label: 'Vertex Custom', kind: 'gemini', base_url: 'https://aiplatform.googleapis.com/v1/publishers/google' });
  const ag = insertAgent({ id: 'ag-alt-custom', name: 'TestAlt', persona: 'test', provider_id: 'prov-alt-custom', model_id: 'gemini-4-hydrogen' });
  const rReject = checkAltModel(ag, { provider_id: 'prov-alt-custom', model_id: 'gemini-3.8-flash' });
  const rAllow = setAltModel(ag, { provider_id: 'prov-alt-custom', model_id: 'gemini-3.8-flash', reasoning: 'low', custom: true });
  const resolved = resolveModel(ag, { model_tier: 'alt' });
  ok(
    '6.1 未标 custom 时不在列表的模型仍报 unknown_model；标 custom:true 允许保存且 resolveModel 命中 alt（不回落 bad_alt）',
    rReject.ok === false &&
      rReject.error?.code === 'unknown_model' &&
      rAllow.ok === true &&
      resolved.tier === 'alt' &&
      resolved.modelId === 'gemini-3.8-flash' &&
      resolved.reasoning === 'low' &&
      !resolved.fallback,
    JSON.stringify({ rReject, rAllow, resolved }),
  );

  const agentsSrc = readFile('apps/web/src/components/settings/AgentsTab.tsx');
  const tierCardsSrc = readFile('apps/web/src/components/settings/agents/AgentModelTierCards.tsx');
  const profileFormSrc = readFile('apps/web/src/components/settings/agents/AgentProfileForm.tsx');
  ok(
    '6.2 AgentsTab + AgentModelTierCards 省电模型含「自定义…」与新建态暂存随建写入，且温度 row3 顶部对齐',
    tierCardsSrc.includes('altModelCustom') &&
      tierCardsSrc.includes('输入省电模型 ID') &&
      /custom:\s*true/.test(agentsSrc) &&
      !tierCardsSrc.includes('disabled={!draft.id || altBusy}') &&
      !agentsSrc.includes('disabled={!draft.id || altBusy}') &&
      agentsSrc.includes('created.id') &&
      profileFormSrc.includes("alignItems: 'flex-start'"),
    '',
  );
}

const passed = results.filter((r) => r.ok).length;
const total = results.length;
console.log(`\n验收汇总：${passed}/${total} 通过`);
if (passed < total) process.exit(1);
