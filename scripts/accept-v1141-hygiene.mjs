import './lib/isolate.mjs';
// v1.14.1 卫生与结构插空批 · 专项验收（12 项）
//
// 依据：docs/design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md §A & §5.1
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1141-hygiene.mjs
//
// by 知鱼
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `v1141-hygiene-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

let unhandledCount = 0;
const unhandledErrors = [];
process.on('unhandledRejection', (err) => {
  unhandledCount += 1;
  unhandledErrors.push(err instanceof Error ? err.message : String(err));
});

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 220)}` : ''}`);
}

const relPath = (rel) => path.join(ROOT, rel);
const exists = (rel) => fs.existsSync(relPath(rel));
const readSrc = (rel) => fs.readFileSync(relPath(rel), 'utf8');
const countLines = (text) => text.split(/\r?\n/).length;

async function safeImport(rel) {
  const full = relPath(rel);
  if (!fs.existsSync(full)) return { ok: false, mod: null, error: `文件不存在: ${rel}` };
  try {
    const mod = await import(pathToFileURL(full).href);
    return { ok: true, mod, error: null };
  } catch (err) {
    return { ok: false, mod: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// ================================================================ 项 1：B1 拆分结构与行数
try {
  const agentsTabPath = 'apps/web/src/components/settings/AgentsTab.tsx';
  const profileFormPath = 'apps/web/src/components/settings/agents/AgentProfileForm.tsx';
  const tierCardsPath = 'apps/web/src/components/settings/agents/AgentModelTierCards.tsx';

  const tabSrc = readSrc(agentsTabPath);
  const tabLines = countLines(tabSrc);
  const hasObsoleteComment =
    tabSrc.includes('全局运行时限卡（v0.14.7）：目前只有「单 turn 回复超时」') ||
    tabSrc.includes('用户的原话：「弄成全局吧，加一条留空或者为0时不设超时');

  const profileExists = exists(profileFormPath);
  const profileLines = profileExists ? countLines(readSrc(profileFormPath)) : -1;
  const tierExists = exists(tierCardsPath);
  const tierLines = tierExists ? countLines(readSrc(tierCardsPath)) : -1;

  const pass =
    tabLines <= 500 &&
    !hasObsoleteComment &&
    profileExists &&
    profileLines <= 500 &&
    tierExists &&
    tierLines <= 500;

  ok(
    '项 1（B1 拆分结构与行数）AgentsTab <=500 无废弃注释且两个子组件存在且 <=500 行',
    pass,
    `AgentsTab=${tabLines}行 obsoleteComment=${hasObsoleteComment} ProfileForm=${profileExists ? `${profileLines}行` : '缺失'} ModelTierCards=${tierExists ? `${tierLines}行` : '缺失'}`,
  );
} catch (err) {
  ok('项 1（B1 拆分结构与行数）AgentsTab <=500 无废弃注释且两个子组件存在且 <=500 行', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 2：B1 守卫同步
try {
  const splitSrc = readSrc('scripts/accept-settings-split.mjs');
  const v113Src = readSrc('scripts/accept-v113-ui-and-small.mjs');

  const splitCoversAgentsSubdir =
    /(?:settings\/agents|['"]agents['"])/.test(splitSrc) &&
    /900/.test(splitSrc) &&
    /(?:agentsDir|agentsFiles|settings\/agents|subFiles|readdirSync\([^)]*agents)/.test(splitSrc);
  const v113PointsToTierCards = v113Src.includes('AgentModelTierCards.tsx');

  ok(
    '项 2（B1 守卫同步）accept-settings-split 覆盖 settings/agents/ 且 accept-v113 指向 AgentModelTierCards.tsx',
    splitCoversAgentsSubdir && v113PointsToTierCards,
    `splitCoversAgentsSubdir=${splitCoversAgentsSubdir} v113PointsToTierCards=${v113PointsToTierCards}`,
  );
} catch (err) {
  ok('项 2（B1 守卫同步）accept-settings-split 覆盖 settings/agents/ 且 accept-v113 指向 AgentModelTierCards.tsx', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 项 3 & 项 4：B1 行为单测（agent-form-helpers.ts）
const helpersRes = await safeImport('apps/web/src/components/settings/agents/agent-form-helpers.ts');

// 项 3：新建与编辑主档 payload
try {
  const buildFn = helpersRes.mod?.buildAgentSavePayload;
  if (typeof buildFn !== 'function') {
    ok(
      '项 3（B1 行为单测·新建与编辑主档 payload）buildAgentSavePayload 正确组装字段与空值边界',
      false,
      helpersRes.error ?? '缺少导出 buildAgentSavePayload',
    );
  } else {
    // 场景 A：完整编辑主档
    const fullPayload = buildFn({
      id: 'ag_1',
      name: '  测试小助手  ',
      handle: '  helper_01  ',
      persona: '你是严谨的助手',
      provider_id: 'prov_1',
      model_id: 'deepseek-chat',
      temperature: 0.7,
      max_tokens: 8192,
      reasoning: 'medium',
      avatar_thumb_blob: 'preset:deepseek',
      speak_weight: 1.5,
    });
    const fullOk =
      fullPayload?.name === '测试小助手' &&
      fullPayload?.handle === 'helper_01' &&
      fullPayload?.persona === '你是严谨的助手' &&
      fullPayload?.provider_id === 'prov_1' &&
      fullPayload?.model_id === 'deepseek-chat' &&
      fullPayload?.avatar_thumb_blob === 'preset:deepseek' &&
      fullPayload?.avatar_blob === 'preset:deepseek' &&
      fullPayload?.params?.temperature === 0.7 &&
      fullPayload?.params?.max_tokens === 8192 &&
      fullPayload?.params?.reasoning === 'medium' &&
      fullPayload?.speak_weight === 1.5;

    // 场景 B：新建空值/未选值边界（temperature=undefined 不发送、handle/avatar/provider/model/reasoning 为空）
    const emptyPayload = buildFn({
      name: '空边界成员',
      handle: '   ',
      persona: '',
      provider_id: '',
      model_id: '',
      temperature: undefined,
      max_tokens: 65536,
      reasoning: '',
      avatar_thumb_blob: '',
      speak_weight: 1,
    });
    const emptyOk =
      emptyPayload?.name === '空边界成员' &&
      emptyPayload?.handle === undefined &&
      emptyPayload?.provider_id === null &&
      emptyPayload?.model_id === null &&
      emptyPayload?.avatar_thumb_blob === undefined &&
      emptyPayload?.avatar_blob === undefined &&
      !('temperature' in (emptyPayload?.params ?? {})) &&
      emptyPayload?.params?.max_tokens === 65536 &&
      !('reasoning' in (emptyPayload?.params ?? {})) &&
      emptyPayload?.speak_weight === 1;

    // 场景 C：温度为 0 必须保留（0 是合法温度，不能当空值删掉）
    const zeroTempPayload = buildFn({
      name: '零度成员',
      handle: 'zero',
      persona: '严谨',
      provider_id: 'prov_1',
      model_id: 'm1',
      temperature: 0,
      max_tokens: 4096,
      reasoning: '',
      avatar_thumb_blob: 'blob_abc',
      speak_weight: 0,
    });
    const zeroOk =
      zeroTempPayload?.params?.temperature === 0 &&
      zeroTempPayload?.avatar_blob === 'blob_abc' &&
      zeroTempPayload?.avatar_thumb_blob === 'blob_abc' &&
      zeroTempPayload?.speak_weight === 0;

    ok(
      '项 3（B1 行为单测·新建与编辑主档 payload）buildAgentSavePayload 正确组装字段与空值边界',
      fullOk && emptyOk && zeroOk,
      `fullOk=${fullOk} emptyOk=${emptyOk} zeroOk=${zeroOk}`,
    );
  }
} catch (err) {
  ok('项 3（B1 行为单测·新建与编辑主档 payload）buildAgentSavePayload 正确组装字段与空值边界', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// 项 4：省电档切换与清空
try {
  const applyTierFn = helpersRes.mod?.applyUtilityTierSelection;
  const buildFn = helpersRes.mod?.buildAgentSavePayload;
  if (typeof applyTierFn !== 'function' || typeof buildFn !== 'function') {
    ok(
      '项 4（B1 行为单测·省电档切换与清空）applyUtilityTierSelection 切换与清空无脏残留',
      false,
      helpersRes.error ?? '缺少导出 applyUtilityTierSelection 或 buildAgentSavePayload',
    );
  } else {
    const initial = {
      utility_provider_id: null,
      utility_model_id: null,
      utility_reasoning: null,
      custom: false,
    };

    // 1. 开启省电档
    const enabled = applyTierFn(initial, {
      utility_provider_id: 'prov_a',
      utility_model_id: 'deepseek-chat',
      utility_reasoning: 'low',
      custom: true,
    });
    const enableOk =
      enabled?.utility_provider_id === 'prov_a' &&
      enabled?.utility_model_id === 'deepseek-chat' &&
      enabled?.utility_reasoning === 'low' &&
      enabled?.custom === true;

    // 2. 切换省电档 provider（未传新 model 时，旧 model/reasoning/custom 必须清空，无脏残留）
    const switchedProv = applyTierFn(enabled, {
      utility_provider_id: 'prov_b',
    });
    const switchProvOk =
      switchedProv?.utility_provider_id === 'prov_b' &&
      switchedProv?.utility_model_id === null &&
      switchedProv?.utility_reasoning === null &&
      switchedProv?.custom === false;

    // 3. 切回「跟随主档（空）」：传空 model 或空 provider，所有省电档字段归 null / false
    const clearedByModel = applyTierFn(enabled, { utility_model_id: '' });
    const clearedByProv = applyTierFn(enabled, { utility_provider_id: '' });
    const clearOk =
      clearedByModel?.utility_provider_id === null &&
      clearedByModel?.utility_model_id === null &&
      clearedByModel?.utility_reasoning === null &&
      clearedByModel?.custom === false &&
      clearedByProv?.utility_provider_id === null &&
      clearedByProv?.utility_model_id === null &&
      clearedByProv?.utility_reasoning === null &&
      clearedByProv?.custom === false;

    // 4. 主档 payload 不携带任何 utility_* 脏字段
    const mainPayload = buildFn({
      name: '主档校验',
      handle: 'main_only',
      persona: '',
      provider_id: 'prov_a',
      model_id: 'model-main',
      temperature: 0.8,
      max_tokens: 65536,
      reasoning: '',
      avatar_thumb_blob: '',
      speak_weight: 1,
    });
    const noLeakOk =
      !('utility_provider_id' in mainPayload) &&
      !('utility_model_id' in mainPayload) &&
      !('utility_reasoning' in mainPayload);

    ok(
      '项 4（B1 行为单测·省电档切换与清空）applyUtilityTierSelection 切换与清空无脏残留',
      enableOk && switchProvOk && clearOk && noLeakOk,
      `enableOk=${enableOk} switchProvOk=${switchProvOk} clearOk=${clearOk} noLeakOk=${noLeakOk}`,
    );
  }
} catch (err) {
  ok('项 4（B1 行为单测·省电档切换与清空）applyUtilityTierSelection 切换与清空无脏残留', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
}

// ================================================================ 启动隔离服务端与本地 Mock LLM（供项 5 / 9 / 10）
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { keyring, encryptSecret } = await import('../apps/server/src/crypto/envelope.ts');
const {
  insertProvider,
  insertAgent,
  insertChat,
  appendMessage,
  activeSession,
  setSetting,
} = await import('../apps/server/src/core/repo.ts');
const { writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { normalizeKey, reconcileStickerConflicts } = await import('../apps/server/src/core/stickers.ts');
const { summarizeSession } = await import('../apps/server/src/core/summarize.ts');
const { reflect } = await import('../apps/server/src/core/reflect.ts');

ensureDirs();
migrate();
await setPassphrase('podchat-v1141-smoke');
setSetting('summarize.every_n_turns', { plain: '9999' });
setSetting('reflect.enabled', { plain: '0' });

function createMockLlm() {
  const captured = [];
  let nextContent = '默认回复';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let bodyJson = null;
      try {
        bodyJson = bodyStr ? JSON.parse(bodyStr) : null;
      } catch {
        /* ignore */
      }
      captured.push({ url: req.url, bodyJson, bodyStr });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const chunkFrame = {
        id: 'chatcmpl-v1141',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: nextContent }, finish_reason: null }],
      };
      const endFrame = {
        id: 'chatcmpl-v1141',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 20 },
      };
      res.write(`data: ${JSON.stringify(chunkFrame)}\n\n`);
      res.write(`data: ${JSON.stringify(endFrame)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return {
    server,
    captured,
    setResponse(text) {
      nextContent = text;
    },
    clear() {
      captured.length = 0;
    },
  };
}

const mockLlm = createMockLlm();
const mockPort = await freePort();
await new Promise((r) => mockLlm.server.listen(mockPort, '127.0.0.1', r));

const app = buildFastify();
registerRoutes(app, { version: '1.14.1-test' });
attachWs(app.server, []);
const apiPort = await freePort();
await app.listen({ port: apiPort, host: '127.0.0.1' });
const API_BASE = `http://127.0.0.1:${apiPort}`;

async function apiJson(method, urlPath, body) {
  const res = await fetch(`${API_BASE}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

try {
  // ================================================================ 项 5：B5 后端冲突 API 闭环
  try {
    const blob1 = writeBlob(Buffer.from('v1141-sticker-1'), '.png');
    const blob2 = writeBlob(Buffer.from('v1141-sticker-2'), '.png');

    // 先通过 API 创建第 1 张表情，再向隔离库插入同标签第 2 张并触发冲突自愈
    const createRes = await apiJson('POST', '/api/stickers', {
      blob: blob1,
      label: '[冲突表情测试]',
    });
    const s1Id = createRes.json?.sticker?.id;
    const s2Id = `stk_dup_${Date.now()}`;
    const norm = normalizeKey('[冲突表情测试]');
    getDb()
      .prepare(
        'INSERT INTO stickers (id,blob,thumb,label,aliases_json,scope,owner_id,uses,last_used_at,created_at,normalized_key,conflict) VALUES (?,?,?,?,?,?,?,0,NULL,?,?,1)',
      )
      .run(s2Id, blob2, null, '［冲突表情测试］', '[]', 'global', null, Date.now(), norm);
    reconcileStickerConflicts();

    const listBefore = await apiJson('GET', '/api/stickers');
    const b1 = listBefore.json?.stickers?.find((s) => s.id === s1Id);
    const b2 = listBefore.json?.stickers?.find((s) => s.id === s2Id);
    const bothConflict = b1?.conflict === true && b2?.conflict === true;

    const renameRes = await apiJson('PUT', `/api/stickers/${s2Id}`, {
      label: '[冲突表情已改名]',
    });
    const listAfter = await apiJson('GET', '/api/stickers');
    const a1 = listAfter.json?.stickers?.find((s) => s.id === s1Id);
    const a2 = listAfter.json?.stickers?.find((s) => s.id === s2Id);
    const bothCleared = a1?.conflict === false && a2?.conflict === false;

    ok(
      '项 5（B5 后端冲突 API 闭环）同标签两表情 conflict=true，改名其一后均归 false',
      createRes.status === 200 && bothConflict && renameRes.status === 200 && bothCleared,
      `create=${createRes.status} before=(${b1?.conflict},${b2?.conflict}) rename=${renameRes.status} after=(${a1?.conflict},${a2?.conflict})`,
    );
  } catch (err) {
    ok('项 5（B5 后端冲突 API 闭环）同标签两表情 conflict=true，改名其一后均归 false', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 6：B5 前端冲突表情 UI 接线
  try {
    const stickerSrc = readSrc('apps/web/src/components/StickerTab.tsx');
    const readsConflict = /\.conflict\b/.test(stickerSrc);
    const hasCountOrBanner = /conflictCount|conflicts\.length|\.filter\([^)]*\.conflict/.test(stickerSrc);
    const hasFilterToggle = stickerSrc.includes('仅看冲突') && stickerSrc.includes('查看全部');
    const hasBadgeAndRename =
      stickerSrc.includes('重名冲突') &&
      stickerSrc.includes('去改名') &&
      /openEditor\(/.test(stickerSrc);

    ok(
      '项 6（B5 前端冲突表情 UI 接线）StickerTab 读取 conflict、冲突告警条/筛选、重名冲突徽章与去改名交互',
      readsConflict && hasCountOrBanner && hasFilterToggle && hasBadgeAndRename,
      `readsConflict=${readsConflict} hasCountOrBanner=${hasCountOrBanner} hasFilterToggle=${hasFilterToggle} hasBadgeAndRename=${hasBadgeAndRename}`,
    );
  } catch (err) {
    ok('项 6（B5 前端冲突表情 UI 接线）StickerTab 读取 conflict、冲突告警条/筛选、重名冲突徽章与去改名交互', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 7：E1 顶栏「跟随全局」提示
  try {
    const chatViewSrc = readSrc('apps/web/src/components/ChatView.tsx');
    const checksGroupInherit =
      /chat\.kind\s*===\s*'group'/.test(chatViewSrc) &&
      /rules_mode\s*===\s*'inherit'/.test(chatViewSrc);
    const hasFollowGlobalText = chatViewSrc.includes('跟随全局');
    const idx = chatViewSrc.indexOf('跟随全局');
    const around = idx >= 0 ? chatViewSrc.slice(Math.max(0, idx - 320), Math.min(chatViewSrc.length, idx + 200)) : '';
    const isClickableToRules =
      /<button\b/.test(around) &&
      /onClick\s*=/.test(around) &&
      /(?:setEditingChat\s*\(\s*true\s*\)|onOpenSettings)/.test(around);

    ok(
      '项 7（E1 顶栏「跟随全局」提示）ChatView 对 group+inherit 渲染可点击「跟随全局」徽章跳转规则设置',
      checksGroupInherit && hasFollowGlobalText && isClickableToRules,
      `checksGroupInherit=${checksGroupInherit} hasFollowGlobalText=${hasFollowGlobalText} isClickableToRules=${isClickableToRules}`,
    );
  } catch (err) {
    ok('项 7（E1 顶栏「跟随全局」提示）ChatView 对 group+inherit 渲染可点击「跟随全局」徽章跳转规则设置', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 8：E2 公共函数行为单测
  try {
    const dtoMod = await import('../apps/server/src/core/dto.ts');
    const fmt = dtoMod.formatAgentDisplayName;
    const fnExists = typeof fmt === 'function';
    const extOut = fnExists ? fmt({ name: '知理', kind: 'external' }) : null;
    const hostedOut = fnExists ? fmt({ name: '小克', kind: 'hosted' }) : null;
    const fallbackOut = fnExists ? fmt({ name: '默认成员' }) : null;

    const ctxCalls = /\bformatAgentDisplayName\s*\(/.test(readSrc('apps/server/src/core/context.ts'));
    const sumCalls = /\bformatAgentDisplayName\s*\(/.test(readSrc('apps/server/src/core/summarize.ts'));
    const refCalls = /\bformatAgentDisplayName\s*\(/.test(readSrc('apps/server/src/core/reflect.ts'));

    const pass =
      fnExists &&
      extOut === '【知理·外部】' &&
      hostedOut === '小克' &&
      fallbackOut === '默认成员' &&
      ctxCalls &&
      sumCalls &&
      refCalls;

    ok(
      '项 8（E2 公共函数行为单测）dto.formatAgentDisplayName 行为正确且三处统一调用',
      pass,
      `fn=${fnExists} ext=${extOut} hosted=${hostedOut} calls=(ctx:${ctxCalls},sum:${sumCalls},ref:${refCalls})`,
    );
  } catch (err) {
    ok('项 8（E2 公共函数行为单测）dto.formatAgentDisplayName 行为正确且三处统一调用', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 准备项 9 / 项 10 共用的 Mock Provider + 宿主 Agent + 外部 Agent + 隔离群聊
  const providerId = 'prov-v1141-mock';
  const encKey = encryptSecret(keyring.peek(), 'sk-v1141-mock', `provider:${providerId}:api_key`);
  const provider = insertProvider({
    id: providerId,
    label: 'MockV1141',
    kind: 'openai-compat',
    base_url: `http://127.0.0.1:${mockPort}/v1`,
    api_key_enc: encKey.cipher,
    key_dek_enc: encKey.wrappedDek,
  });

  const HOSTED_NAME = '宿主小助手';
  const EXT_NAME = '外部观察者';

  const hostedAgent = insertAgent({
    name: HOSTED_NAME,
    handle: uniqueHandle('hosted1141'),
    persona: '你是托管测试成员。',
    provider_id: provider.id,
    model_id: 'mock-v1141-model',
  });

  const extAgent = insertAgent({
    name: EXT_NAME,
    handle: uniqueHandle('ext1141'),
    kind: 'external',
    persona: '',
    provider_id: null,
    model_id: null,
  });

  const e2Chat = insertChat({
    kind: 'group',
    title: 'E2 外部标注测试群',
    members: ['user:june', hostedAgent.id, extAgent.id],
    rules: {
      speak_policy: 'pooled',
      pool_size: 1,
      max_speakers_per_round: 1,
      agent_can_pass: false,
      gate_mode: 'off',
      auto_continue: false,
      cooldown_seconds: 0,
    },
  });
  const e2Session = activeSession(e2Chat.id);

  appendMessage({
    chatId: e2Chat.id,
    sessionId: e2Session.id,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    body: { text: '今天我们核对一下 v1.14.1 的卫生批进展。' },
  });
  appendMessage({
    chatId: e2Chat.id,
    sessionId: e2Session.id,
    senderKind: 'agent',
    senderId: extAgent.id,
    kind: 'text',
    body: { text: '我是外部通道发来的状态回报，请区分来源。' },
  });
  appendMessage({
    chatId: e2Chat.id,
    sessionId: e2Session.id,
    senderKind: 'agent',
    senderId: hostedAgent.id,
    kind: 'text',
    body: { text: '收到，托管侧已经确认拆分方案。' },
  });
  appendMessage({
    chatId: e2Chat.id,
    sessionId: e2Session.id,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    body: { text: '好的，接下来做摘要与反思记录。' },
  });

  const todayMmDd = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };

  // ================================================================ 项 9：E2 summarize 真实输出验证
  try {
    mockLlm.clear();
    mockLlm.setResponse(`${todayMmDd()} 核对了 v1.14.1 卫生批进展，外部与托管侧已同步状态。`);
    const sumRes = await summarizeSession(e2Session.id, { agentId: hostedAgent.id, retryOnBadDates: false });
    const reqPrompt = String(mockLlm.captured[0]?.bodyJson?.messages?.[0]?.content ?? '');

    const hasExtTag = reqPrompt.includes(`【${EXT_NAME}·外部】`);
    const hasHostedClean = reqPrompt.includes(HOSTED_NAME) && !reqPrompt.includes(`${HOSTED_NAME}·外部`);

    ok(
      '项 9（E2 summarize 真实输出验证）summarizeSession prompt 含【外部名·外部】且宿主不带·外部',
      sumRes.ok === true && mockLlm.captured.length >= 1 && hasExtTag && hasHostedClean,
      `sumOk=${sumRes.ok} calls=${mockLlm.captured.length} hasExtTag=${hasExtTag} hasHostedClean=${hasHostedClean}`,
    );
  } catch (err) {
    ok('项 9（E2 summarize 真实输出验证）summarizeSession prompt 含【外部名·外部】且宿主不带·外部', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 10：E2 reflect 真实输出验证
  try {
    mockLlm.clear();
    mockLlm.setResponse(
      JSON.stringify({
        questions: ['外部通道与托管成员如何协作？'],
        insights: [{ text: '外部观察者与宿主小助手已完成协作口径对齐。', because: [2, 3], importance: 0.6 }],
      }),
    );
    const refRes = await reflect(e2Chat.id, { source: 'manual', agentId: hostedAgent.id });
    const reqPrompt = String(mockLlm.captured[0]?.bodyJson?.messages?.[0]?.content ?? '');

    const hasExtTag = reqPrompt.includes(`【${EXT_NAME}·外部】`);
    const hasHostedClean = reqPrompt.includes(HOSTED_NAME) && !reqPrompt.includes(`${HOSTED_NAME}·外部`);

    ok(
      '项 10（E2 reflect 真实输出验证）reflect prompt 含【外部名·外部】且宿主不带·外部',
      refRes.ok === true && mockLlm.captured.length >= 1 && hasExtTag && hasHostedClean,
      `refOk=${refRes.ok} calls=${mockLlm.captured.length} hasExtTag=${hasExtTag} hasHostedClean=${hasHostedClean}`,
    );
  } catch (err) {
    ok('项 10（E2 reflect 真实输出验证）reflect prompt 含【外部名·外部】且宿主不带·外部', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 11：B3 RISK-ASSERTIONS 合并
  try {
    const riskDoc = readSrc('docs/reference/RISK-ASSERTIONS.md');
    const requiredIds = [52, 53, 54, 55, 56, 57, 58, 59];
    const missing = requiredIds.filter(
      (n) => !new RegExp(`^(?:\\|\\s*${n}\\s*\\||##\\s*#${n}\\b)`, 'm').test(riskDoc),
    );
    ok(
      '项 11（B3 RISK-ASSERTIONS 合并）主表已包含 #52 至 #59 全部 8 条记录',
      missing.length === 0,
      missing.length ? `缺失: ${missing.map((n) => `#${n}`).join(', ')}` : '8/8 齐全',
    );
  } catch (err) {
    ok('项 11（B3 RISK-ASSERTIONS 合并）主表已包含 #52 至 #59 全部 8 条记录', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ================================================================ 项 12：B4 过时文档核销
  try {
    const todoAbs = path.join(ROOT, 'todo/TODO.md');
    const hasTodo = fs.existsSync(todoAbs);
    const todoSrc = hasTodo ? fs.readFileSync(todoAbs, 'utf8') : '';
    const knownSrc = readSrc('docs/KNOWN-ISSUES.md');
    const handoffSrc = readSrc('docs/HANDOFF.md');

    const proxyRemoved =
      !hasTodo ||
      (!todoSrc.includes('PodChat 的代理设置') &&
        !todoSrc.includes('出站请求（provider / 搜索 / 识图）全直连'));
    const staleAgentsRe = /AgentsTab`?\s*(?:仍|共|单)?\s*(?:896|874)\s*行[^\n]{0,20}(?:整块|未拆|留到下一轮|红线)/;
    const knownClean = !staleAgentsRe.test(knownSrc);
    const handoffClean = !staleAgentsRe.test(handoffSrc);

    ok(
      '项 12（B4 过时文档核销）TODO 移除过时代理项且 KNOWN-ISSUES/HANDOFF 无 AgentsTab 896/874 旧快照',
      proxyRemoved && knownClean && handoffClean,
      `hasTodo=${hasTodo} proxyRemoved=${proxyRemoved} knownClean=${knownClean} handoffClean=${handoffClean}`,
    );
  } catch (err) {
    ok('项 12（B4 过时文档核销）TODO 移除过时代理项且 KNOWN-ISSUES/HANDOFF 无 AgentsTab 896/874 旧快照', false, `异常: ${err instanceof Error ? err.message : String(err)}`);
  }
} finally {
  try {
    mockLlm.server.closeAllConnections?.();
    mockLlm.server.close();
  } catch {
    /* ignore */
  }
  closeWs();
  await app.close();
  closeDb();
  fs.rmSync(DATA, { recursive: true, force: true });
}

const passed = results.filter((r) => r.pass).length;
const total = results.length;
console.log(`\n摘要：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
if (unhandledCount > 0) {
  console.error('未捕获拒绝详情：', unhandledErrors);
}
process.exit(passed === total && unhandledCount === 0 ? 0 : 1);
