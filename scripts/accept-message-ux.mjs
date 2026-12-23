// v1.17.3 批 1 验收 · 消息时间 UX（#2 标题置顶 + #3 气泡悬停/纯表情时间）—— 12 项（#1~#12）
//
// 依据：docs/plans/20261223/PLAN-20261223-v1.17.N-optimization.md §2.2 / §2.3 / §5.2
// 口径：
//   · 时间工具只在 apps/web/src/lib/messageTime.ts 一份：displayedAt / fmtClock / fmtFullTime
//   · 普通气泡 / kind='sticker' / stickerOnly 三条渲染路径统一用 HoverTime + MessageTimeText
//   · 按天分组仍由 MessageList 按 createdAt / seq 做（不跟 displayedAt 走）
//   · 标题在整份 staticText 只出现一次，位于最开头 `## 当前会话` 块（在 `## 人设` 之前）
//   · 只碰隔离 tmp 库；组件走 esbuild 打包后 react-dom/server 真渲染，不拿源码正则冒充视觉验收
//   · 真实 hover 重叠 / 触屏 / 键盘焦点 / 布局走手测，自动断言只验能验的部分
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-message-ux.mjs
import './lib/isolate.mjs'; // 第一条 import：隔离守卫，绝不碰 live 库
import { useDataDir, assertIsolated } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'message-ux-data');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 900)}` : ''}`);
}
async function step(n, label, fn) {
  let pass = false;
  let detail = '';
  try {
    const out = await fn();
    if (out && typeof out === 'object' && 'pass' in out) {
      pass = !!out.pass;
      detail = out.detail ?? '';
    } else {
      pass = !!out;
    }
  } catch (e) {
    detail = 'EXC ' + (e && e.stack ? e.stack : String(e)).split('\n').slice(0, 3).join(' | ');
  }
  ok(`#${n} ${label}`, pass, detail);
  return pass;
}

/** 本地时间构造函数：期望值写死本地字段，验证「本地时区 + 零填充」 */
const T = (y, mo, d, hh, mm, ss) => new Date(y, mo - 1, d, hh, mm, ss).getTime();
const pad2 = (n) => String(n).padStart(2, '0');
const clockOf = (ts) => {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};
const fullOf = (ts) => {
  const d = new Date(ts);
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clockOf(ts)}`;
};
const dayKeyOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};
/** 和 MessageList.dayLabel 同一口径，只用于算出「按 createdAt 分组时应出现的日期线文案」 */
function expectedDayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const dayKey = (x) => {
    const y = new Date(x);
    return `${y.getFullYear()}-${y.getMonth() + 1}-${y.getDate()}`;
  };
  if (dayKeyOf(ts) === dayKey(now.getTime())) return `今天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const yesterday = new Date(now.getTime() - 86400000);
  if (dayKeyOf(ts) === dayKey(yesterday.getTime())) return `昨天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const LEGEND = '原文窗每行开头的 [YYYY-MM-DD HH:MM:SS] 是消息时间；agent 的 [开始 → 完成] 后者是回答完成时间。';

console.log('\n=== v1.17.3 批 1 验收：标题置顶 + 气泡时间 UX ===\n');

// ================================================================ 前端纯函数（直接 import，不用打包）
const mt = await import('../apps/web/src/lib/messageTime.ts');

// ================================================================ 隔离 tmp 库：只用来验 context.ts 的服务端静态文本
const config = await import('../apps/server/src/config.ts');
const dbmod = await import('../apps/server/src/db/index.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const ctxmod = await import('../apps/server/src/core/context.ts');
const types = await import('../apps/server/src/providers/types.ts');
const vault = await import('../apps/server/src/crypto/vault.ts');

config.ensureDirs();
dbmod.migrate();
await vault.setPassphrase('ux-' + crypto.randomBytes(12).toString('hex'));

const agentA = repo.insertAgent({ id: 'ag-ux-a', name: '甲', handle: 'ux-a', persona: '测试用。' });
const agentB = repo.insertAgent({ id: 'ag-ux-b', name: '乙', handle: 'ux-b', persona: '测试用。' });
const normalRules = { gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_max: 0, rules_mode: 'custom' };
function newChat(kind, title, memberIds = [agentA.id]) {
  return repo.insertChat({ kind, title, members: memberIds, rules: normalRules });
}
function assembleFor(chat, memberIds) {
  return ctxmod.assemble({
    agent: repo.getAgent(agentA.id),
    chat: repo.getChat(chat.id),
    members: memberIds.map((id) => repo.getAgent(id)),
    caps: { ...types.DEFAULT_CAPS, contextWindow: 8000 },
    currentText: '现在的问题',
    sessionId: repo.activeSession(chat.id).id,
  });
}
const GROUP_TITLE = 'UX群聊标题唯一性验证';
const groupChat = newChat('group', GROUP_TITLE, [agentA.id, agentB.id]);
const groupMembers = [agentA.id, agentB.id];
const asmGroup = assembleFor(groupChat, groupMembers);
const stGroup = String(asmGroup.staticText ?? '');

// ================================================================ 前端组件：esbuild 打包（.module.css → local-css）再 react-dom/server 真渲染
let bundle = null;
let bundleErr = '';
const bundleDir = fs.mkdtempSync(path.join(ROOT, 'tmp', 'ux-bundle-'));
try {
  const rel = (p) => path.relative(bundleDir, path.join(ROOT, p)).split(path.sep).join('/');
  const entry = path.join(bundleDir, 'entry.tsx');
  const entrySrc = [
    `import mbStyles from '${rel('apps/web/src/components/MessageBubble.module.css')}';`,
    `import mlStyles from '${rel('apps/web/src/components/MessageList.module.css')}';`,
    `export { mbStyles, mlStyles };`,
    `export * from '${rel('apps/web/src/components/MessageBubble.tsx')}';`,
    `export { MessageList } from '${rel('apps/web/src/components/MessageList.tsx')}';`,
    `export { useStore } from '${rel('apps/web/src/lib/store.ts')}';`,
    `export { __setStickerIndexForTest } from '${rel('apps/web/src/lib/stickers.ts')}';`,
  ].join('\n');
  fs.writeFileSync(entry, entrySrc, 'utf8');
  const outfile = path.join(bundleDir, 'bundle.mjs');
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    loader: { '.module.css': 'local-css' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
    logLevel: 'silent',
  });
  bundle = await import(pathToFileURL(outfile).href);
} catch (e) {
  bundleErr = e && e.stack ? e.stack : String(e);
}

const UX_AGENT = {
  id: 'ag-ux',
  name: '小验',
  handle: 'ux',
  kind: 'hosted',
  persona: '',
  persona_extra: null,
  avatar_blob: null,
  avatar_thumb_blob: null,
  avatar_focus: null,
  accent_color: null,
  provider_id: null,
  model_id: null,
  params: null,
  memory_policy: null,
  speak_weight: 1,
  last_spoke_at: null,
  enabled: 1,
};
const UX_ME = { id: 'user:june', name: '六月', avatar: null };

function needBundle() {
  if (!bundle) throw new Error('bundle failed: ' + bundleErr);
  return bundle;
}
/**
 * 测试里把状态同时塞进 zustand 的 current state 和 initial state：
 * react-dom/server 走 useSyncExternalStore 的 getServerSnapshot（zustand v5 取 getInitialState），
 * 只 setState 的话 SSR 读到的仍是初始空列表。两处都写才等价于浏览器里「客户端快照」。
 */
function seedStore(patch) {
  const b = needBundle();
  b.useStore.setState(patch);
  Object.assign(b.useStore.getInitialState(), patch);
}
let msgSeq = 0;
function mkMsg(over = {}) {
  msgSeq += 1;
  return {
    id: `ux-msg-${msgSeq}`,
    chatId: 'c-ux',
    sessionId: 's-ux',
    seq: msgSeq,
    senderKind: 'agent',
    senderId: UX_AGENT.id,
    kind: 'text',
    status: 'done',
    attemptIdx: 0,
    roundToken: null,
    createdAt: T(2026, 1, 5, 3, 4, 0),
    completedAt: null,
    body: { text: '', attachments: [], mentions: [], replyTo: null },
    ...over,
  };
}
function renderBubble(msg, showName = true) {
  const b = needBundle();
  seedStore({
    me: UX_ME,
    agents: [UX_AGENT],
    messages: [msg],
    streaming: {},
    reasoning: {},
    hiddenNotices: {},
    replyTo: null,
  });
  return renderToStaticMarkup(h(b.MessageBubble, { msg, showName }));
}
/** 取「class 恰好等于 cls」的第一个元素（React SSR 输出 class="..."；本地化 CSS 模块名从 bundle 导出） */
function byClass(html, cls) {
  if (!cls) return null;
  // 支持多 class（v1.17.3 手测修正后 hoverTime 可带 hoverTimeAbove 修饰类）
  const re = new RegExp(`<([a-z0-9]+)[^>]*class="(?:[^"]*\\s)?${escRe(cls)}(?:\\s[^"]*)?"[^>]*>([\\s\\S]*?)</\\1>`);
  const m = html.match(re);
  return m ? { tag: m[0], inner: m[2] } : null;
}
function countClass(html, cls) {
  if (!cls) return 0;
  return (html.match(new RegExp(`class="(?:[^"]*\\s)?${escRe(cls)}(?:\\s[^"]*)?"`, 'g')) ?? []).length;
}

// 三条渲染路径的固定夹具（同一时间口径：displayedAt -> fmtClock/fmtFullTime）
const normalCreated = T(2026, 1, 5, 3, 4, 0);
const normalDone = T(2026, 1, 5, 3, 4, 9);
const normalMsg = mkMsg({
  senderKind: 'agent',
  senderId: UX_AGENT.id,
  kind: 'text',
  createdAt: normalCreated,
  completedAt: normalDone,
  body: { text: '普通气泡正文', attachments: [], mentions: [], replyTo: null },
});
const stickerCreated = T(2026, 2, 6, 4, 5, 0);
const stickerDone = T(2026, 2, 6, 4, 5, 9);
const kindStickerMsg = mkMsg({
  senderKind: 'agent',
  senderId: UX_AGENT.id,
  kind: 'sticker',
  createdAt: stickerCreated,
  completedAt: stickerDone,
  body: {
    text: '表情标签',
    attachments: [{ blob: 'blob-kind-sticker', name: 's.png', mime: 'image/png', size: 12, image: true }],
    mentions: [],
    replyTo: null,
  },
});
const stickerOnlyCreated = T(2026, 3, 7, 5, 6, 0);
const stickerOnlyFakeDone = T(2026, 3, 7, 5, 6, 59);
const stickerOnlyMsg = mkMsg({
  senderKind: 'user',
  senderId: 'user:june',
  kind: 'text',
  createdAt: stickerOnlyCreated,
  completedAt: stickerOnlyFakeDone,
  body: { text: '[测试表情]', attachments: [], mentions: [], replyTo: null },
});

// ================================================================ #1 纯函数格式
await step(1, 'fmtClock(ts) = HH:MM:SS；fmtFullTime(ts) = YYYY-MM-DD HH:MM:SS（本地时区、含年份、零填充）', () => {
  const ts1 = T(2026, 1, 5, 3, 4, 9);
  const ts2 = T(2026, 11, 30, 23, 59, 58);
  const c1 = mt.fmtClock(ts1);
  const f1 = mt.fmtFullTime(ts1);
  const c2 = mt.fmtClock(ts2);
  const f2 = mt.fmtFullTime(ts2);
  return {
    pass:
      c1 === '03:04:09' &&
      f1 === '2026-01-05 03:04:09' &&
      c2 === '23:59:58' &&
      f2 === '2026-11-30 23:59:58' &&
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(f1) &&
      /^\d{2}:\d{2}:\d{2}$/.test(c1),
    detail: JSON.stringify({ c1, f1, c2, f2 }),
  };
});

// ================================================================ #2 displayedAt 口径
await step(2, 'displayedAt(msg)：agent 优先 completedAt、无则 createdAt；user 只取 createdAt（即使带 completedAt）', () => {
  const done = mt.displayedAt({ senderKind: 'agent', createdAt: 100, completedAt: 200 });
  const oldNull = mt.displayedAt({ senderKind: 'agent', createdAt: 100, completedAt: null });
  const oldMissing = mt.displayedAt({ senderKind: 'agent', createdAt: 100 });
  const user = mt.displayedAt({ senderKind: 'user', createdAt: 100, completedAt: 200 });
  return {
    pass: typeof mt.displayedAt === 'function' && done === 200 && oldNull === 100 && oldMissing === 100 && user === 100,
    detail: JSON.stringify({ done, oldNull, oldMissing, user }),
  };
});

// ================================================================ #3 普通气泡常驻 .time
await step(3, '普通气泡右下角 .time 用 displayedAt + fmtClock（优先 completedAt），title / aria-label 为 fmtFullTime', () => {
  const b = needBundle();
  const html = renderBubble(normalMsg, true);
  const timeEl = byClass(html, b.mbStyles.time);
  const wantClock = clockOf(normalDone);
  const wantFull = fullOf(normalDone);
  const staleClock = clockOf(normalCreated);
  return {
    pass:
      !!timeEl &&
      timeEl.inner.trim() === wantClock &&
      timeEl.tag.includes(`title="${wantFull}"`) &&
      timeEl.tag.includes(`aria-label="${wantFull}"`) &&
      timeEl.inner.trim() !== staleClock &&
      timeEl.inner.trim() !== clockOf(stickerDone),
    detail: `${JSON.stringify(timeEl)} want=${wantClock}/${wantFull} stale=${staleClock}`,
  };
});

// ================================================================ #4 普通气泡 hover 浮层
await step(4, '普通气泡行内有 hover 时间浮层：文本是完整 YYYY-MM-DD HH:MM:SS，来自 fmtFullTime(displayedAt)', () => {
  const b = needBundle();
  const html = renderBubble(normalMsg, true);
  const hoverEl = byClass(html, b.mbStyles.hoverTime);
  const wantFull = fullOf(normalDone);
  return {
    pass: !!hoverEl && hoverEl.inner.trim() === wantFull && countClass(html, b.mbStyles.hoverTime) === 1,
    detail: `hover=${JSON.stringify(hoverEl)} want=${wantFull} count=${countClass(html, b.mbStyles.hoverTime)}`,
  };
});

// ================================================================ #5 kind='sticker' 分支
await step(5, "kind='sticker' 分支同一个浮层 + 右下角常驻 .time，同一 displayedAt 时间来源（非仅普通气泡）", () => {
  const b = needBundle();
  const html = renderBubble(kindStickerMsg, true);
  const timeEl = byClass(html, b.mbStyles.time);
  const hoverEl = byClass(html, b.mbStyles.hoverTime);
  const wantClock = clockOf(stickerDone);
  const wantFull = fullOf(stickerDone);
  const hasStickerImg = new RegExp(`<img[^>]*class="${escRe(b.mbStyles.sticker)}"[^>]*>`).test(html);
  return {
    pass:
      hasStickerImg &&
      !!timeEl &&
      timeEl.inner.trim() === wantClock &&
      timeEl.tag.includes(`title="${wantFull}"`) &&
      timeEl.tag.includes(`aria-label="${wantFull}"`) &&
      !!hoverEl &&
      hoverEl.inner.trim() === wantFull,
    detail: `clock=${JSON.stringify(timeEl)} hover=${JSON.stringify(hoverEl)} want=${wantClock}/${wantFull} stickerImg=${hasStickerImg}`,
  };
});

// ================================================================ #6 stickerOnly 分支
await step(6, 'stickerOnly 分支同一个浮层 + 右下角常驻 .time；user 消息带 completedAt 也只显示 createdAt', () => {
  const b = needBundle();
  b.__setStickerIndexForTest([
    { id: 'stk-ux-1', label: '测试表情', aliases: [], blob: 'blob-sticker-only', thumb: null, scope: 'global', ownerId: null, uses: 0 },
  ]);
  try {
    const html = renderBubble(stickerOnlyMsg, false);
    const timeEl = byClass(html, b.mbStyles.time);
    const hoverEl = byClass(html, b.mbStyles.hoverTime);
    const wantClock = clockOf(stickerOnlyCreated);
    const wantFull = fullOf(stickerOnlyCreated);
    const hasLone = countClass(html, b.mbStyles.stickerLone) === 1;
    const rowMine = html.includes(b.mbStyles.mine) && html.includes(b.mbStyles.row);
    return {
      pass:
        hasLone &&
        rowMine &&
        !!timeEl &&
        timeEl.inner.trim() === wantClock &&
        timeEl.tag.includes(`title="${wantFull}"`) &&
        timeEl.tag.includes(`aria-label="${wantFull}"`) &&
        !!hoverEl &&
        hoverEl.inner.trim() === wantFull &&
        hoverEl.tag.includes(b.mbStyles.hoverTimeAbove) &&
        timeEl.inner.trim() !== clockOf(stickerOnlyFakeDone),
      detail: `lone=${hasLone} mine=${rowMine} time=${JSON.stringify(timeEl)} hover=${JSON.stringify(hoverEl)} want=${wantClock}/${wantFull}`,
    };
  } finally {
    b.__setStickerIndexForTest(null);
  }
});

// ================================================================ #7 共用组件 + CSS 可见性/定位
await step(7, '三分支共用 HoverTime / MessageTimeText（导出 + 3 处调用）；CSS .main relative / .hoverTime absolute、默认 opacity:0 + pointer-events:none，row:hover 与 focus-within 显示（粗回归，不冒充视觉验收）', () => {
  const b = needBundle();
  const bubbleSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.tsx'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MessageBubble.module.css'), 'utf8');
  const hoverUses = (bubbleSrc.match(/<HoverTime\b/g) ?? []).length;
  const timeUses = (bubbleSrc.match(/<MessageTimeText\b/g) ?? []).length;
  const mainBlock = (css.match(/(?:^|\n)\.main\s*\{([^}]*)\}/) ?? [])[1] ?? '';
  const hoverDefault = (css.match(/(?:^|\n)\.hoverTime\s*\{([^}]*)\}/) ?? [])[1] ?? '';
  const showRule = css.match(/\.row:hover\s+\.hoverTime\s*,\s*\.row:focus-within\s+\.hoverTime\s*\{([^}]*)\}/);
  const showBlock = showRule ? showRule[1] : '';
  const mineAlign = (css.match(/(?:^|\n)\.row\.mine\s+\.hoverTime\s*\{([^}]*)\}/) ?? [])[1] ?? '';
  const aboveBlock = (css.match(/(?:^|\n)\.hoverTimeAbove\s*\{([^}]*)\}/) ?? [])[1] ?? '';
  const aboveUses = (bubbleSrc.match(/<HoverTime\b[^>]*\babove=\{mine \|\| !showName\}/g) ?? []).length;
  const threeRendered = [normalMsg, kindStickerMsg, stickerOnlyMsg];
  b.__setStickerIndexForTest([
    { id: 'stk-ux-1', label: '测试表情', aliases: [], blob: 'blob-sticker-only', thumb: null, scope: 'global', ownerId: null, uses: 0 },
  ]);
  let renderedOK = false;
  try {
    renderedOK = threeRendered.every((m) => {
      const html = renderBubble(m, m === normalMsg);
      return !!byClass(html, b.mbStyles.time) && !!byClass(html, b.mbStyles.hoverTime);
    });
  } finally {
    b.__setStickerIndexForTest(null);
  }
  // 自己发的普通气泡：row 带 mine，浮层仍在 .main 内、靠右（绝对定位 right:0）
  const mineMsg = mkMsg({
    senderKind: 'user',
    senderId: 'user:june',
    kind: 'text',
    createdAt: T(2026, 4, 8, 6, 7, 8),
    body: { text: '我发的普通气泡', attachments: [], mentions: [], replyTo: null },
  });
  const mineHtml = renderBubble(mineMsg, false);
  const mineOK = mineHtml.includes(b.mbStyles.mine) && !!byClass(mineHtml, b.mbStyles.hoverTime);
  const pass =
    typeof b.HoverTime === 'function' &&
    typeof b.MessageTimeText === 'function' &&
    hoverUses === 3 &&
    timeUses === 3 &&
    renderedOK &&
    /position:\s*relative/.test(mainBlock) &&
    /position:\s*absolute/.test(hoverDefault) &&
    /opacity:\s*0(?:\D|$)/.test(hoverDefault) &&
    /pointer-events:\s*none/.test(hoverDefault) &&
    /right:\s*0/.test(hoverDefault) &&
    !/max-width:\s*100%/.test(hoverDefault) &&
    /top:\s*auto/.test(aboveBlock) &&
    /bottom:\s*calc\(100%\s*\+\s*3px\)/.test(aboveBlock) &&
    aboveUses === 3 &&
    /opacity:\s*1(?:\D|$)/.test(showBlock) &&
    /right:\s*0/.test(mineAlign) &&
    mineOK;
  return {
    pass,
    detail: JSON.stringify({
      HoverTime: typeof b.HoverTime,
      MessageTimeText: typeof b.MessageTimeText,
      hoverUses,
      timeUses,
      renderedOK,
      mineOK,
      mainBlock,
      hoverDefault,
      showBlock,
      mineAlign,
      aboveBlock,
      aboveUses,
    }),
  };
});

// ================================================================ #8 按天分组回归（真实渲染 MessageList）
await step(8, '按天分组仍按 createdAt/seq：跨午夜前 createdAt、次日 completedAt 的 agent 答句不把日期线提前；日期线 2 条、不裂不重复、顺序不乱', () => {
  const b = needBundle();
  const d1 = T(2026, 11, 30, 23, 59, 30);
  const d1b = T(2026, 11, 30, 23, 59, 40);
  const d2 = T(2026, 12, 1, 0, 0, 30);
  const d3 = T(2026, 12, 1, 0, 0, 35);
  const m1 = mkMsg({
    id: 'ux-day-1',
    chatId: 'c-ux-day',
    sessionId: 's-ux-day',
    seq: 1,
    senderKind: 'user',
    senderId: 'user:june',
    createdAt: d1,
    completedAt: null,
    body: { text: '睡前问一句', attachments: [], mentions: [], replyTo: null },
  });
  const m2 = mkMsg({
    id: 'ux-day-2',
    chatId: 'c-ux-day',
    sessionId: 's-ux-day',
    seq: 2,
    senderKind: 'agent',
    senderId: UX_AGENT.id,
    createdAt: d1b,
    completedAt: d2,
    body: { text: '跨午夜才答完', attachments: [], mentions: [], replyTo: null },
  });
  const m3 = mkMsg({
    id: 'ux-day-3',
    chatId: 'c-ux-day',
    sessionId: 's-ux-day',
    seq: 3,
    senderKind: 'agent',
    senderId: UX_AGENT.id,
    createdAt: d3,
    completedAt: T(2026, 12, 1, 0, 0, 40),
    body: { text: '第二天接着答', attachments: [], mentions: [], replyTo: null },
  });
  seedStore({
    me: UX_ME,
    agents: [UX_AGENT],
    messages: [m1, m2, m3],
    sessions: [{ id: 's-ux-day', title: '跨午夜会话', status: 'active', started_at: d1, ended_at: null, message_count: 3 }],
    sessionFilter: 'all',
    focusSessionId: null,
    streaming: {},
    reasoning: {},
    typing: {},
    hiddenNotices: {},
    loading: false,
    messagesHasMore: false,
    loadingMore: false,
  });
  const html = renderToStaticMarkup(h(b.MessageList));
  const sepRe = new RegExp(`<div[^>]*class="${escRe(b.mlStyles.daySep)}"[^>]*>([^<]*)</div>`, 'g');
  const seps = [...html.matchAll(sepRe)];
  const labels = seps.map((m) => m[1]);
  const idx1 = html.indexOf('睡前问一句');
  const idx2 = html.indexOf('跨午夜才答完');
  const idx3 = html.indexOf('第二天接着答');
  const label1 = expectedDayLabel(d1);
  const label2 = expectedDayLabel(d3);
  const pass =
    seps.length === 2 &&
    labels[0] === label1 &&
    labels[1] === label2 &&
    idx1 >= 0 &&
    idx1 < idx2 &&
    idx2 < idx3 &&
    seps[0].index < idx1 &&
    seps[1].index > idx2 &&
    seps[1].index < idx3;
  return {
    pass,
    detail: `seps=${seps.length} labels=${JSON.stringify(labels)} want=${JSON.stringify([label1, label2])} idx=${idx1}/${idx2}/${idx3} sepIdx=${JSON.stringify(seps.map((m) => m.index))}`,
  };
});

// ================================================================ #9 群聊标题在最开头 + 图例
await step(9, '群聊 staticText 最开头是 `## 当前会话` + `群聊「标题」` + 时间戳图例，且都在 `## 人设` 之前', () => {
  const wantHead = `## 当前会话\n群聊「${GROUP_TITLE}」\n${LEGEND}`;
  const personaAt = stGroup.indexOf('## 人设');
  const legendAt = stGroup.indexOf(LEGEND);
  const titleAt = stGroup.indexOf(`群聊「${GROUP_TITLE}」`);
  return {
    pass: stGroup.startsWith(wantHead) && personaAt > 0 && legendAt > 0 && legendAt < personaAt && titleAt > 0 && titleAt < personaAt,
    detail: `head=${JSON.stringify(stGroup.slice(0, 120))} personaAt=${personaAt} legendAt=${legendAt}`,
  };
});

// ================================================================ #10 标题只出现一次 + 旧从句已删
await step(10, '同一份 staticText 标题只出现一次；`## 说话约束` 的旧标题从句已删且仍含「这是群聊」', () => {
  const segs = ctxmod.staticSegments(repo.getAgent(agentA.id), repo.getChat(groupChat.id), groupMembers.map((id) => repo.getAgent(id)));
  const rulesSeg = segs.find((s) => s.name === 'rules')?.text ?? '';
  const stOccur = stGroup.split(GROUP_TITLE).length - 1;
  const rulesOccur = rulesSeg.split(GROUP_TITLE).length - 1;
  const pass =
    stOccur === 1 &&
    rulesOccur === 0 &&
    rulesSeg.includes('这是群聊') &&
    !rulesSeg.includes('这是群聊「') &&
    rulesSeg.includes('成员名单见下面');
  return {
    pass,
    detail: `stOccur=${stOccur} rulesOccur=${rulesOccur} rulesLine=${JSON.stringify(rulesSeg.match(/这是群聊[^\n]*/)?.[0] ?? '')}`,
  };
});

// ================================================================ #11 私聊 / 空标题 / 24 字截断
await step(11, '私聊写 `一对一私聊（会话标题「…」）`（空标题不括标题）；空标题群 `群聊「（无标题）」`；>24 字仍截到 24 字 + …', () => {
  const dmTitle = '私聊标题验证甲';
  const dm = newChat('dm', dmTitle, [agentA.id]);
  const stDm = String(assembleFor(dm, [agentA.id]).staticText ?? '');
  const dmEmpty = newChat('dm', '', [agentA.id]);
  const stDmEmpty = String(assembleFor(dmEmpty, [agentA.id]).staticText ?? '');
  const grpEmpty = newChat('group', '', [agentA.id]);
  const stGrpEmpty = String(assembleFor(grpEmpty, [agentA.id]).staticText ?? '');
  const longTitle = '长'.repeat(30);
  const grpLong = newChat('group', longTitle, [agentA.id]);
  const stGrpLong = String(assembleFor(grpLong, [agentA.id]).staticText ?? '');
  const dmOK = stDm.startsWith(`## 当前会话\n一对一私聊（会话标题「${dmTitle}」）\n${LEGEND}`);
  const dmEmptyOK = stDmEmpty.startsWith(`## 当前会话\n一对一私聊\n${LEGEND}`);
  const grpEmptyOK = stGrpEmpty.startsWith(`## 当前会话\n群聊「（无标题）」\n${LEGEND}`);
  const grpLongOK =
    stGrpLong.startsWith(`## 当前会话\n群聊「${'长'.repeat(24)}…」\n${LEGEND}`) && !stGrpLong.includes('长'.repeat(25));
  return {
    pass: dmOK && dmEmptyOK && grpEmptyOK && grpLongOK,
    detail: JSON.stringify({
      dmOK,
      dmEmptyOK,
      grpEmptyOK,
      grpLongOK,
      dmHead: stDm.slice(0, 80),
      dmEmptyHead: stDmEmpty.slice(0, 70),
      grpEmptyHead: stGrpEmpty.slice(0, 70),
      longTitleCount: stGrpLong.split('长'.repeat(24)).length - 1,
    }),
  };
});

// ================================================================ #12 hash 覆盖 / skeleton / tail 不重复
await step(12, "`segmentHashes.identity` hash 覆盖顶部标题；skeletonChars ≤ 1280；同一 chat 连续两轮 title 不在 tail 重复", () => {
  const segs = ctxmod.staticSegments(repo.getAgent(agentA.id), repo.getChat(groupChat.id), groupMembers.map((id) => repo.getAgent(id)));
  const idSeg = segs.find((s) => s.name === 'identity');
  const idHash = asmGroup.segmentHashes?.find((x) => x.name === 'identity');
  const expectedHash = idSeg ? crypto.createHash('sha256').update(idSeg.text, 'utf8').digest('hex').slice(0, 16) : '';
  const hashOK =
    !!idSeg &&
    idSeg.text.startsWith('## 当前会话') &&
    idSeg.text.includes(`群聊「${GROUP_TITLE}」`) &&
    idSeg.text.includes(LEGEND) &&
    idSeg.text.indexOf(LEGEND) > idSeg.text.indexOf('## 当前会话') &&
    idSeg.text.indexOf(LEGEND) < idSeg.text.indexOf('## 人设') &&
    !!idHash &&
    idHash.hash === expectedHash;
  const asm2 = (() => {
    const members = groupMembers.map((id) => repo.getAgent(id));
    return ctxmod.assemble({
      agent: repo.getAgent(agentA.id),
      chat: repo.getChat(groupChat.id),
      members,
      caps: { ...types.DEFAULT_CAPS, contextWindow: 8000 },
      currentText: '第二轮的问题（不同正文）',
      sessionId: repo.activeSession(groupChat.id).id,
    });
  })();
  const tailOf = (asm) => String(asm.messages?.[asm.messages.length - 1]?.content ?? '');
  const tail1 = tailOf(asmGroup);
  const tail2 = tailOf(asm2);
  const titleInTail1 = tail1.includes(GROUP_TITLE);
  const titleInTail2 = tail2.includes(GROUP_TITLE);
  const skel = asmGroup.skeletonChars;
  const skelOK = typeof skel === 'number' && skel > 0 && skel <= 1280;
  const allText = [asmGroup, asm2].map((a) => (a.messages ?? []).map((m) => String(m.content ?? '')).join('\n'));
  const eachOnce = allText.every((t) => t.split(GROUP_TITLE).length - 1 === 1);
  const pass = hashOK && skelOK && !titleInTail1 && !titleInTail2 && tail1.includes('## 现在（') && tail2.includes('## 现在（') && eachOnce;
  return {
    pass,
    detail: `hashOK=${hashOK} skel=${skel} skelOK=${skelOK} titleInTail1=${titleInTail1} titleInTail2=${titleInTail2} eachOnce=${eachOnce} tail1Head=${JSON.stringify(tail1.slice(0, 50))}`,
  };
});

// ================================================================ 清理与汇总
try {
  fs.rmSync(bundleDir, { recursive: true, force: true });
} catch {
  /* ignore */
}

const passed = results.filter((r) => r.pass).length;
console.log(`\n摘要：${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
