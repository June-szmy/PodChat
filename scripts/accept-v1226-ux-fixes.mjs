import './lib/isolate.mjs';
// v1.22.6 专项验收 · UX 修复四件（#3a GIF/JPEG 缩略图 / #1 生图模型下拉刷新 / #4 顶栏图标 / #9 子附件气泡归位）
// by 知鱼
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1226-ux-fixes.mjs

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `v1226-ux-fixes-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.PODCHAT_TEST = '1';
process.env.PODCHAT_MOCK_CHUNK_MS = '0';
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 260)}` : ''}`);
}

const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { seedIfEmpty } = await import('../apps/server/src/core/seed.ts');
const { resolveBlob, writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { exportSession, orderMessagesForDisplay } = await import('../apps/server/src/core/exporter.ts');
const { toMessageDto } = await import('../apps/server/src/core/dto.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const {
  orderSegmentForDisplay,
  flattenOrderedMessages,
  groupOrderedEntriesByDay,
} = await import('../apps/web/src/lib/messageOrder.ts');
const { groupToolCalls } = await import('../apps/web/src/lib/toolcards.ts');

ensureDirs();
migrate();
await setPassphrase('v1226-accept-pass');
await seedIfEmpty();

const apiPort = await freePort(15310);
const BASE = `http://127.0.0.1:${apiPort}`;

const app = await buildFastify();
registerRoutes(app, { port: apiPort, version: '1.22.6-test' });
await app.listen({ port: apiPort, host: '127.0.0.1' });

// 最小合法 1×1 GIF89a（43 字节）
const MIN_GIF89A = Buffer.from(
  '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
  'hex',
);

// 最小合法 JPEG（SOI + APP0 + EOI）
const MIN_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffd9',
  'hex',
);

function mkUiMsg(o) {
  return {
    id: o.id,
    chatId: o.chatId ?? 'c1',
    sessionId: o.sessionId ?? 's1',
    seq: o.seq,
    senderKind: o.senderKind ?? 'agent',
    senderId: o.senderId ?? 'a1',
    kind: o.kind ?? 'text',
    status: o.status ?? 'done',
    attemptIdx: 0,
    roundToken: o.roundToken ?? null,
    body: {
      text: o.text ?? '',
      ...(o.parentMsgId !== undefined ? { parentMsgId: o.parentMsgId } : {}),
      ...(o.parentAttachSlot !== undefined ? { parentAttachSlot: o.parentAttachSlot } : {}),
      ...(o.toolResult !== undefined ? { toolResult: o.toolResult } : {}),
    },
    usage: null,
    createdAt: o.createdAt ?? 1700000000000 + o.seq * 1000,
    completedAt: null,
    deleted: 0,
  };
}

console.log('\n=== v1.22.6 专项验收（#3a 缩略图 / #1 生图下拉 / #4 顶栏图标 / #9 气泡归位）===\n');

try {
  // ================================================================ 1. #3a GIF & JPEG 缩略图 200 止血
  console.log('--- 1. #3a GIF & JPEG 缩略图 200 止血 ---');
  {
    const upRes = await fetch(`${BASE}/api/upload?name=anim.gif`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/gif' },
      body: MIN_GIF89A,
    });
    const upJson = await upRes.json();
    const gifHash = upJson?.blob;
    const resolved = typeof gifHash === 'string' ? resolveBlob(gifHash, 'thumb') : null;
    const httpRes = typeof gifHash === 'string' ? await fetch(`${BASE}/api/blobs/${gifHash}?size=thumb`) : null;
    const httpBuf = httpRes ? Buffer.from(await httpRes.arrayBuffer()) : Buffer.alloc(0);
    const ct = httpRes?.headers.get('content-type') ?? '';
    ok(
      '01. #3a GIF 上传后 resolveBlob(hash, "thumb") 与 GET /api/blobs/:hash?size=thumb 均 200 且 image/gif',
      upRes.status === 200 &&
        typeof gifHash === 'string' &&
        resolved !== null &&
        resolved.mime === 'image/gif' &&
        httpRes?.status === 200 &&
        ct.startsWith('image/gif') &&
        httpBuf.equals(MIN_GIF89A),
      `upload=${upRes.status} hash=${String(gifHash).slice(0, 12)} resolve=${resolved?.mime ?? 'null'} http=${httpRes?.status} ct=${ct}`,
    );
  }
  {
    const jpegHash = writeBlob(MIN_JPEG, '.jpeg');
    const resolved = resolveBlob(jpegHash, 'thumb');
    const httpRes = await fetch(`${BASE}/api/blobs/${jpegHash}?size=thumb`);
    const httpBuf = Buffer.from(await httpRes.arrayBuffer());
    const ct = httpRes?.headers.get('content-type') ?? '';
    ok(
      '02. #3a .jpeg 落盘后 resolveBlob(hash, "thumb") 与 GET /api/blobs/:hash?size=thumb 均 200 且 image/jpeg',
      resolved !== null &&
        resolved.mime === 'image/jpeg' &&
        httpRes.status === 200 &&
        ct.startsWith('image/jpeg') &&
        httpBuf.equals(MIN_JPEG),
      `hash=${jpegHash.slice(0, 12)} resolve=${resolved?.mime ?? 'null'} http=${httpRes.status} ct=${ct}`,
    );
  }

  // ================================================================ 2. #1 生图模型 ID 下拉与刷新
  console.log('--- 2. #1 生图模型 ID 下拉与刷新 ---');
  {
    const imgCardSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/ImageGenCard.tsx'), 'utf8');
    const callsProviderModels = /api\.providerModels\s*\(/.test(imgCardSrc);
    const hasDatalist = imgCardSrc.includes('<datalist id="podchat-imagegen-models">');
    const hasInputListAttr = imgCardSrc.includes('list="podchat-imagegen-models"');
    const hasRefreshBtn =
      /onClick=\{\(\)\s*=>\s*void\s+fetchProviderModels\(draft\.provider_id,\s*true\)\}/.test(imgCardSrc) &&
      imgCardSrc.includes("'刷新'");
    ok(
      '03. #1 ImageGenCard 调用 api.providerModels、渲染 datalist#podchat-imagegen-models、绑定 list 并提供刷新按钮',
      callsProviderModels && hasDatalist && hasInputListAttr && hasRefreshBtn,
      `api=${callsProviderModels} datalist=${hasDatalist} listAttr=${hasInputListAttr} refreshBtn=${hasRefreshBtn}`,
    );

    const hasSeqRef = /const\s+modelReqSeqRef\s*=\s*useRef\(0\)/.test(imgCardSrc);
    const hasSeqGuard =
      imgCardSrc.includes('const seq = ++modelReqSeqRef.current;') &&
      imgCardSrc.includes('if (seq !== modelReqSeqRef.current) return;') &&
      /return\s*\(\)\s*=>\s*\{\s*modelReqSeqRef\.current\s*\+=\s*1;\s*\}/.test(imgCardSrc);
    const fetchBlockMatch = imgCardSrc.match(/const fetchProviderModels = useCallback[\s\S]*?\}, \[\]\);/);
    const fetchBlock = fetchBlockMatch ? fetchBlockMatch[0] : '';
    const catchBlockMatch = fetchBlock.match(/catch\s*\([^)]*\)\s*\{[\s\S]*?\}\s*finally/);
    const catchBlock = catchBlockMatch ? catchBlockMatch[0] : '';
    const catchDoesNotTouchDraft = catchBlock.length > 0 && !/setDraft|model_id/.test(catchBlock);
    ok(
      '04. #1 ImageGenCard 具备请求竞态序号/取消保护，且拉取失败分支不重置 draft.model_id',
      hasSeqRef && hasSeqGuard && catchDoesNotTouchDraft,
      `seqRef=${hasSeqRef} seqGuard=${hasSeqGuard} catchSafe=${catchDoesNotTouchDraft}`,
    );
  }

  // ================================================================ 3. #4 顶栏 3 按钮小图标
  console.log('--- 3. #4 顶栏 3 按钮小图标 ---');
  {
    const chatViewSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatView.tsx'), 'utf8');
    const chatCssSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatView.module.css'), 'utf8');

    const newSessionSlice = chatViewSrc.slice(
      chatViewSrc.indexOf("id: 'newSession'"),
      chatViewSrc.indexOf("id: 'combo'"),
    );
    const settingsSlice = chatViewSrc.slice(
      chatViewSrc.indexOf("id: 'settings'"),
      chatViewSrc.indexOf('if (onToggleRail)'),
    );
    const railSlice = chatViewSrc.slice(
      chatViewSrc.indexOf("id: 'rail'"),
      chatViewSrc.indexOf('if (sessions.length > 1)'),
    );
    const svgCheck = (s) =>
      s.includes('<svg') &&
      s.includes('currentColor') &&
      s.includes("pointerEvents: 'none'") &&
      s.includes('aria-hidden="true"');
    const hasTitleAndAria =
      chatViewSrc.includes('title={a.title ?? a.label}') &&
      chatViewSrc.includes('aria-label={a.title ?? a.label}');
    const keepsLabelsAndRailText =
      newSessionSlice.includes("label: busy ? '…' : '新会话'") &&
      settingsSlice.includes("label: '设置'") &&
      railSlice.includes('label: railToggleText(railOpen)') &&
      chatViewSrc.includes('railToggleText');
    ok(
      '05. #4 ChatView 桌面 3 按钮（newSession/settings/rail）配内联 SVG（currentColor/pointerEvents/aria-hidden）、title+aria-label 且保留文字 label 与 railToggleText',
      svgCheck(newSessionSlice) &&
        svgCheck(settingsSlice) &&
        svgCheck(railSlice) &&
        hasTitleAndAria &&
        keepsLabelsAndRailText,
      `new=${svgCheck(newSessionSlice)} set=${svgCheck(settingsSlice)} rail=${svgCheck(railSlice)} a11y=${hasTitleAndAria} labels=${keepsLabelsAndRailText}`,
    );

    const iconBtnMatch = chatCssSrc.match(/\.iconButton\s*\{[^}]*\}/);
    const iconBtnCss = iconBtnMatch ? iconBtnMatch[0] : '';
    const has28px = /width:\s*28px/.test(iconBtnCss) && /height:\s*28px/.test(iconBtnCss);
    const hasFlexCenter =
      /display:\s*inline-flex/.test(iconBtnCss) &&
      /align-items:\s*center/.test(iconBtnCss) &&
      /justify-content:\s*center/.test(iconBtnCss);
    ok(
      '06. #4 ChatView.module.css 定义 .iconButton（28px 对齐与居中布局）',
      has28px && hasFlexCenter,
      `28px=${has28px} flexCenter=${hasFlexCenter}`,
    );
  }

  // ================================================================ 4. #9 发文件/生图/长回复兜底气泡归位
  console.log('--- 4. #9 气泡归位纯函数 / 导出 / API DTO / 静态守卫 ---');
  {
    const msgs = [
      mkUiMsg({ id: 'm2', seq: 2, senderId: 'aA', text: 'A 回复' }),
      mkUiMsg({ id: 'm3', seq: 3, senderId: 'aB', text: 'B 回复' }),
      mkUiMsg({ id: 'm4', seq: 4, senderId: 'aC', text: 'C 回复' }),
      mkUiMsg({ id: 'm5', seq: 5, senderId: 'aA', kind: 'file', text: 'report.md', parentMsgId: 'm2', parentAttachSlot: 'after_tools' }),
      mkUiMsg({ id: 'm6', seq: 6, senderId: 'aA', kind: 'file', text: 'long-reply.md', parentMsgId: 'm2', parentAttachSlot: 'before_tools' }),
      mkUiMsg({ id: 'm7', seq: 7, senderId: 'aB', kind: 'image', text: '', parentMsgId: 'm3', parentAttachSlot: 'after_tools' }),
    ];
    const entries = orderSegmentForDisplay(msgs);
    const topIds = entries.map((e) => e.parent.id);
    const aEntry = entries[0];
    const bEntry = entries[1];
    const cEntry = entries[2];
    const flatIds = flattenOrderedMessages(msgs).map((m) => m.id);
    ok(
      '07. #9 多 agent 预占位乱序：顶层 [A, B, C]，A 挂 beforeTools=[#6]/afterTools=[#5]，B 挂 afterTools=[#7]，展平序 [#2,#6,#5,#3,#7,#4]',
      JSON.stringify(topIds) === JSON.stringify(['m2', 'm3', 'm4']) &&
        JSON.stringify(aEntry?.beforeTools.map((m) => m.id)) === JSON.stringify(['m6']) &&
        JSON.stringify(aEntry?.afterTools.map((m) => m.id)) === JSON.stringify(['m5']) &&
        JSON.stringify(bEntry?.beforeTools.map((m) => m.id)) === JSON.stringify([]) &&
        JSON.stringify(bEntry?.afterTools.map((m) => m.id)) === JSON.stringify(['m7']) &&
        JSON.stringify(cEntry?.beforeTools.map((m) => m.id)) === JSON.stringify([]) &&
        JSON.stringify(cEntry?.afterTools.map((m) => m.id)) === JSON.stringify([]) &&
        JSON.stringify(flatIds) === JSON.stringify(['m2', 'm6', 'm5', 'm3', 'm7', 'm4']),
      `top=${topIds.join(',')} flat=${flatIds.join(',')}`,
    );
  }

  {
    const msgs = [
      mkUiMsg({ id: 'pq', seq: 1, status: 'queued', text: '' }),
      mkUiMsg({ id: 'ps', seq: 2, status: 'streaming', text: '正在输出…' }),
      mkUiMsg({ id: 'pa', seq: 3, status: 'aborted', text: '中断正文' }),
      mkUiMsg({ id: 'cq', seq: 4, kind: 'file', parentMsgId: 'pq', parentAttachSlot: 'after_tools' }),
      mkUiMsg({ id: 'cs', seq: 5, kind: 'image', parentMsgId: 'ps', parentAttachSlot: 'after_tools' }),
      mkUiMsg({ id: 'ca', seq: 6, kind: 'file', parentMsgId: 'pa', parentAttachSlot: 'before_tools' }),
    ];
    const entries = orderSegmentForDisplay(msgs);
    const flatIds = flattenOrderedMessages(msgs).map((m) => m.id);
    ok(
      '08. #9 父消息处于 queued / streaming / aborted 态时，子附件照常归位',
      entries.length === 3 &&
        entries[0].afterTools.map((m) => m.id).join(',') === 'cq' &&
        entries[1].afterTools.map((m) => m.id).join(',') === 'cs' &&
        entries[2].beforeTools.map((m) => m.id).join(',') === 'ca' &&
        JSON.stringify(flatIds) === JSON.stringify(['pq', 'cq', 'ps', 'cs', 'pa', 'ca']),
      `flat=${flatIds.join(',')}`,
    );
  }

  {
    const msgs = [
      mkUiMsg({ id: 'm10', seq: 10, text: '正常消息' }),
      mkUiMsg({ id: 'orphan_file', seq: 11, kind: 'file', text: 'lost-parent.md', parentMsgId: 'deleted_parent', parentAttachSlot: 'after_tools' }),
      mkUiMsg({ id: 'm12', seq: 12, text: '后续消息' }),
    ];
    const entries = orderSegmentForDisplay(msgs);
    const flatIds = flattenOrderedMessages(msgs).map((m) => m.id);
    ok(
      '09. #9 父消息缺失（被删或跨页截断）时子附件作为孤儿原位兜底、绝不丢失',
      entries.length === 3 &&
        entries[1].parent.id === 'orphan_file' &&
        JSON.stringify(flatIds) === JSON.stringify(['m10', 'orphan_file', 'm12']),
      `flat=${flatIds.join(',')}`,
    );
  }

  {
    const day1Ts = new Date(2026, 11, 30, 23, 59, 50).getTime();
    const day2ChildTs = new Date(2026, 11, 31, 0, 0, 10).getTime();
    const day2OrphanTs = new Date(2026, 11, 31, 0, 0, 20).getTime();
    const parent = mkUiMsg({ id: 'p_mid', seq: 1, text: '午夜前发言', createdAt: day1Ts });
    const child = mkUiMsg({
      id: 'c_mid',
      seq: 2,
      kind: 'file',
      text: 'midnight.md',
      createdAt: day2ChildTs,
      parentMsgId: 'p_mid',
      parentAttachSlot: 'after_tools',
    });
    const orphan = mkUiMsg({
      id: 'o_mid',
      seq: 3,
      kind: 'file',
      text: 'orphan.md',
      createdAt: day2OrphanTs,
      parentMsgId: 'missing_parent',
      parentAttachSlot: 'after_tools',
    });
    const entries = orderSegmentForDisplay([parent, child, orphan]);
    const dayKey = (ts) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const groups = groupOrderedEntriesByDay(entries, dayKey, dayKey);
    ok(
      '10. #9 跨午夜日期分组：子附件归入父消息日期桶且不改自身 createdAt；孤儿附件按自身 createdAt 分日',
      groups.length === 2 &&
        groups[0].day === '2026-12-30' &&
        groups[0].entries.length === 1 &&
        groups[0].entries[0].parent.id === 'p_mid' &&
        groups[0].entries[0].afterTools[0]?.id === 'c_mid' &&
        groups[0].entries[0].afterTools[0]?.createdAt === day2ChildTs &&
        groups[1].day === '2026-12-31' &&
        groups[1].entries.length === 1 &&
        groups[1].entries[0].parent.id === 'o_mid',
      `groups=${groups.map((g) => `${g.day}:${g.entries.map((e) => e.parent.id).join(',')}`).join(' | ')}`,
    );
  }

  {
    const msgs = [
      mkUiMsg({ id: 'dup_p', seq: 1, status: 'streaming', text: '旧片段' }),
      mkUiMsg({ id: 'dup_p', seq: 1, status: 'done', text: '最终完整文本' }),
      mkUiMsg({ id: 'dup_c', seq: 2, kind: 'file', text: 'old.md', parentMsgId: 'dup_p', parentAttachSlot: 'after_tools' }),
      mkUiMsg({ id: 'dup_c', seq: 2, kind: 'file', text: 'new.md', parentMsgId: 'dup_p', parentAttachSlot: 'after_tools' }),
    ];
    const entries = orderSegmentForDisplay(msgs);
    ok(
      '11. #9 重复消息 ID 去重并保留最新对象，不产生重复父/子气泡',
      entries.length === 1 &&
        entries[0].parent.body.text === '最终完整文本' &&
        entries[0].afterTools.length === 1 &&
        entries[0].afterTools[0].body.text === 'new.md',
      `entries=${entries.length} parentText=${entries[0]?.parent.body.text} childCount=${entries[0]?.afterTools.length}`,
    );
  }

  {
    const stream = [
      mkUiMsg({ id: 'a_parent', seq: 2, senderId: 'aA', text: '我来生图并发文件' }),
      mkUiMsg({
        id: 'a_img',
        seq: 3,
        senderId: 'aA',
        kind: 'image',
        text: '',
        parentMsgId: 'a_parent',
        parentAttachSlot: 'after_tools',
      }),
      mkUiMsg({
        id: 't1',
        seq: 4,
        senderId: 'aA',
        kind: 'tool_result',
        text: 'generate_image → ok',
        toolResult: [{ name: 'generate_image', ok: true, result: { ok: true } }],
      }),
      mkUiMsg({
        id: 'a_file',
        seq: 5,
        senderId: 'aA',
        kind: 'file',
        text: 'out.md',
        parentMsgId: 'a_parent',
        parentAttachSlot: 'after_tools',
      }),
      mkUiMsg({
        id: 't2',
        seq: 6,
        senderId: 'aA',
        kind: 'tool_result',
        text: 'send_file → ok',
        toolResult: [{ name: 'send_file', ok: true, result: { ok: true } }],
      }),
    ];
    const grouped = groupToolCalls(stream);
    const parentGroup = grouped.get('a_parent');
    ok(
      '12. #9 groupToolCalls 排除同段归位子附件抢占 anchor：两次 tool_result 均稳挂回父回复 A',
      grouped.size === 1 &&
        !grouped.has('a_img') &&
        !grouped.has('a_file') &&
        !grouped.has('__orphan__') &&
        parentGroup?.items.length === 2 &&
        parentGroup.items.map((i) => i.id).join(',') === 't1,t2',
      `keys=${[...grouped.keys()].join(',')} items=${parentGroup?.items.map((i) => i.id).join(',')}`,
    );
  }

  // 真实 DB 构造多 agent 预占位乱序会话 → 实测 exporter + API DTO
  const agA = repo.insertAgent({
    name: '甲号',
    handle: uniqueHandle('uxa'),
    persona: '测试甲',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  });
  const agB = repo.insertAgent({
    name: '乙号',
    handle: uniqueHandle('uxb'),
    persona: '测试乙',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  });
  const agC = repo.insertAgent({
    name: '丙号',
    handle: uniqueHandle('uxc'),
    persona: '测试丙',
    provider_id: 'p_mock',
    model_id: 'mock-echo',
  });
  const chat = repo.insertChat({
    kind: 'group',
    title: 'v1226归位实测群',
    members: [agA.id, agB.id, agC.id],
    rules: { gate_mode: 'off', agent_can_pass: false },
  });
  const session = repo.activeSession(chat.id);
  const sid = session.id;

  const mUser = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    status: 'done',
    body: { text: '请大家依次回复' },
  });
  const mA = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agA.id,
    kind: 'text',
    status: 'done',
    body: { text: 'MARKER_A_REPLY' },
  });
  const mB = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agB.id,
    kind: 'text',
    status: 'done',
    body: { text: 'MARKER_B_REPLY' },
  });
  const mC = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agC.id,
    kind: 'text',
    status: 'done',
    body: { text: 'MARKER_C_REPLY' },
  });
  const mAFile = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agA.id,
    kind: 'file',
    status: 'done',
    body: {
      text: 'MARKER_A_FILE_AFTER',
      attachments: [{ blob: 'a'.repeat(64), name: 'a-report.md', mime: 'text/markdown', size: 12 }],
      parentMsgId: mA.id,
      parentAttachSlot: 'after_tools',
    },
  });
  const mAFallback = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agA.id,
    kind: 'file',
    status: 'done',
    body: {
      text: 'MARKER_A_FALLBACK_BEFORE',
      attachments: [{ blob: 'b'.repeat(64), name: 'a-long.md', mime: 'text/markdown', size: 24 }],
      parentMsgId: mA.id,
      parentAttachSlot: 'before_tools',
    },
  });
  const mBImg = repo.appendMessage({
    chatId: chat.id,
    sessionId: sid,
    senderKind: 'agent',
    senderId: agB.id,
    kind: 'image',
    status: 'done',
    body: {
      text: 'MARKER_B_IMAGE_AFTER',
      attachments: [{ blob: 'c'.repeat(64), name: 'b-art.png', mime: 'image/png', size: 32, image: true }],
      parentMsgId: mB.id,
      parentAttachSlot: 'after_tools',
    },
  });

  {
    const rawList = [mUser, mA, mB, mC, mAFile, mAFallback, mBImg];
    const orderedIds = orderMessagesForDisplay(rawList).map((m) => m.id);
    const expectedIds = [mUser.id, mA.id, mAFallback.id, mAFile.id, mB.id, mBImg.id, mC.id];

    const md = exportSession(sid, 'md');
    const html = exportSession(sid, 'html');
    const inOrder = (s) => {
      const idx = [
        s.indexOf('MARKER_A_REPLY'),
        s.indexOf('MARKER_A_FALLBACK_BEFORE'),
        s.indexOf('MARKER_A_FILE_AFTER'),
        s.indexOf('MARKER_B_REPLY'),
        s.indexOf('MARKER_B_IMAGE_AFTER'),
        s.indexOf('MARKER_C_REPLY'),
      ];
      return idx.every((n) => n >= 0) && idx.every((n, i) => i === 0 || idx[i - 1] < n);
    };
    ok(
      '13. #9 exporter.ts orderMessagesForDisplay 与 Markdown/HTML 导出按归位序输出（A 兜底→A 文件均在 B 之前，B 图在 C 之前）',
      JSON.stringify(orderedIds) === JSON.stringify(expectedIds) && inOrder(md) && inOrder(html),
      `orderedOk=${JSON.stringify(orderedIds) === JSON.stringify(expectedIds)} md=${inOrder(md)} html=${inOrder(html)}`,
    );
  }

  {
    const jsonl = exportSession(sid, 'jsonl');
    const msgLines = jsonl
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.type === 'message');
    const seqs = msgLines.map((r) => r.seq);
    const ids = msgLines.map((r) => r.id);
    const physicalIds = [mUser.id, mA.id, mB.id, mC.id, mAFile.id, mAFallback.id, mBImg.id];
    const strictAsc = seqs.every((s, i) => i === 0 || seqs[i - 1] < s);
    ok(
      '14. #9 JSONL 导出保持原始物理 seq 升序（不因展示归位重排）',
      strictAsc && JSON.stringify(ids) === JSON.stringify(physicalIds),
      `seqs=${seqs.join(',')}`,
    );
  }

  {
    const apiRes = await fetch(`${BASE}/api/chats/${chat.id}/messages?limit=50&read=0`);
    const apiJson = await apiRes.json();
    const list = apiJson?.messages ?? [];
    const dtoFile = list.find((m) => m.id === mAFile.id);
    const dtoFallback = list.find((m) => m.id === mAFallback.id);
    const dtoImg = list.find((m) => m.id === mBImg.id);
    const directDto = toMessageDto(mAFile, { compact: true });
    const noReplyPollution = (m) => m?.body?.replyTo === undefined || m?.body?.replyTo === null;
    ok(
      '15. #9 GET /api/chats/:id/messages 与 toMessageDto 完整保留 body.parentMsgId 与 body.parentAttachSlot，且不污染 body.replyTo',
      apiRes.status === 200 &&
        dtoFile?.body?.parentMsgId === mA.id &&
        dtoFile?.body?.parentAttachSlot === 'after_tools' &&
        noReplyPollution(dtoFile) &&
        dtoFallback?.body?.parentMsgId === mA.id &&
        dtoFallback?.body?.parentAttachSlot === 'before_tools' &&
        noReplyPollution(dtoFallback) &&
        dtoImg?.body?.parentMsgId === mB.id &&
        dtoImg?.body?.parentAttachSlot === 'after_tools' &&
        noReplyPollution(dtoImg) &&
        directDto?.body?.parentMsgId === mA.id &&
        directDto?.body?.parentAttachSlot === 'after_tools' &&
        noReplyPollution(directDto),
      `status=${apiRes.status} file=${dtoFile?.body?.parentMsgId}/${dtoFile?.body?.parentAttachSlot} fallback=${dtoFallback?.body?.parentAttachSlot} img=${dtoImg?.body?.parentAttachSlot}`,
    );
  }

  {
    const toolLoopSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/turn/tool-loop.ts'), 'utf8');
    const turnSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/turn.ts'), 'utf8');
    const imageGenSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/imagegen.ts'), 'utf8');
    const contextSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/context.ts'), 'utf8');

    const toolLoopImgPass = /runImageGenTool\([\s\S]{0,400}parentMsgId:\s*msgId/.test(toolLoopSrc);
    const toolLoopFilePass =
      /kind:\s*'file'[\s\S]{0,400}parentMsgId:\s*msgId[\s\S]{0,120}parentAttachSlot:\s*'after_tools'/.test(toolLoopSrc);
    const turnFallbackPass =
      /kind:\s*'file'[\s\S]{0,400}parentMsgId:\s*msgId[\s\S]{0,120}parentAttachSlot:\s*'before_tools'/.test(turnSrc);
    const imageGenPass =
      imageGenSrc.includes('parentMsgId?: string;') &&
      /ctx\.parentMsgId\s*\?\s*\{\s*parentMsgId:\s*ctx\.parentMsgId,\s*parentAttachSlot:\s*'after_tools'/.test(imageGenSrc);
    const contextUntouched = !/parentMsgId|parentAttachSlot/.test(contextSrc);

    ok(
      '16. #9 静态守卫：tool-loop.ts / turn.ts / imagegen.ts 三处写入点均透传 parentMsgId，且 context.ts L1 拼接未改动',
      toolLoopImgPass && toolLoopFilePass && turnFallbackPass && imageGenPass && contextUntouched,
      `toolLoopImg=${toolLoopImgPass} toolLoopFile=${toolLoopFilePass} turnFallback=${turnFallbackPass} imageGen=${imageGenPass} contextClean=${contextUntouched}`,
    );
  }
} finally {
  await app.close();
  closeDb();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nv1.22.6 UX 修复专项：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
