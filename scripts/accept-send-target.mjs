// v0.21.16 验收 · 往指定会话段发消息（乙B）
//
// 这一套来自两轮三人评审 + 六月拍板（做 / 双入口 / 按条件提示）。
// 上游：docs/design/PLAN-20261128-往指定会话段发消息-施工单-v2.md
//
// 验四层（缺一层就会出现「模型这次恰好听话」式假绿）：
//   A. 纯函数（apps/web/src/lib/sendtarget.ts）—— 判定与文案
//   B. 服务端契约 —— 落段 / 409 / 400 / 不许 fallback 造新段
//   C. preview 与真实轮次**同一份预算判定**（这条是本轮最容易写错的断言）
//   D. 接线（前端两个发送入口 + 共用排除表）—— 有后端没界面 = 用户用不到；
//      有 store 而漏掉 StickerPicker = 发表情静默写错段
//
// ★ 全房间开 `safe_mode`：发送只落库、不起轮，结果完全确定（不赌 mock provider 的时序）。
//   预算闸在刹车判定**之前**算（v0.21.16 特意提前的），所以 safe_mode 下 `budget` 仍在。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-send-target.mjs
//   （要 tsx：直接 import 前端 .ts）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import { serverRoutes } from './lib/source.mjs'; // ★ v1.9.2：路由拆成目录后读整棵树
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';
import {
  anchorTailHint,
  newestActiveId,
  resolveSendSessionId,
  shouldWarnAnchorTail,
  writeTargetLabel,
} from '../apps/web/src/lib/sendtarget.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'send-target-data');
const PORT = await freePort(14910);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}

function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

/** 直接改测试库（造摘要锚点 / 预置超支）。WAL + busy_timeout 已在服务端设过 */
function withDb(fn) {
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

const send = (chatId, text, sessionId) =>
  api(`/api/chats/${chatId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text, ...(sessionId ? { sessionId } : {}) }),
  });
const sessionsOf = async (chatId) => {
  const r = await api(`/api/chats/${chatId}/sessions`);
  return Array.isArray(r.body) ? r.body : [];
};

console.log('\n=== v0.21.16 验收：往指定会话段发消息 ===\n');

// ================================================================ A 纯函数
console.log('--- A 纯函数（sendtarget.ts）---');
const sampleSessions = [
  { id: 's1', status: 'active' },
  { id: 's2', status: 'archived' },
];
ok(
  'auto / all / null → { kind: "default" }',
  resolveSendSessionId('auto', sampleSessions).kind === 'default' &&
    resolveSendSessionId('all', sampleSessions).kind === 'default' &&
    resolveSendSessionId(null, sampleSessions).kind === 'default',
);
ok(
  '★ 指向活跃段 → { kind: "explicit", sessionId }',
  (() => {
    const r = resolveSendSessionId({ sessionId: 's1' }, sampleSessions);
    return r.kind === 'explicit' && r.sessionId === 's1';
  })(),
);
ok(
  '★ 指向已归档段 → { kind: "blocked", reason: "archived" }（绝不折叠为 default 静默串段）',
  (() => {
    const r = resolveSendSessionId({ sessionId: 's2' }, sampleSessions);
    return r.kind === 'blocked' && r.sessionId === 's2' && r.reason === 'archived';
  })(),
);
ok(
  '★ 指向不存在段 → { kind: "blocked", reason: "missing" }',
  (() => {
    const r = resolveSendSessionId({ sessionId: 's_missing' }, sampleSessions);
    return r.kind === 'blocked' && r.sessionId === 's_missing' && r.reason === 'missing';
  })(),
);

ok('没摘要 → 不提示', shouldWarnAnchorTail({ summary: null, after_anchor: 0 }) === false);
ok('有摘要 + 原文剩 0 条 → 提示', shouldWarnAnchorTail({ summary: 'x', after_anchor: 0 }) === true);
ok('★ 边界：有摘要 + 剩 2 条 → 提示', shouldWarnAnchorTail({ summary: 'x', after_anchor: 2 }) === true);
ok('★ 边界：有摘要 + 剩 3 条 → 不提示', shouldWarnAnchorTail({ summary: 'x', after_anchor: 3 }) === false);
ok('after_anchor 缺失 → 按 0 处理（提示）', shouldWarnAnchorTail({ summary: 'x' }) === true);
ok('n=0 的文案不说「只剩 0 条」', anchorTailHint({ summary: 'x', after_anchor: 0 }).includes('原文已全进摘要'));
ok('n=2 的文案带具体条数', anchorTailHint({ summary: 'x', after_anchor: 2 }).includes('只剩 2 条'));

ok(
  'newestActiveId = started_at 最大的 active',
  newestActiveId([
    { id: 'a', status: 'active', started_at: 10 },
    { id: 'b', status: 'archived', started_at: 99 },
    { id: 'c', status: 'active', started_at: 20 },
  ]) === 'c',
);
ok('newestActiveId 没有 active → null', newestActiveId([{ id: 'a', status: 'archived', started_at: 1 }]) === null);
ok('段名为空时给一句能看的话，不是空串', writeTargetLabel({ sessionId: 's', title: '' }) === '（这段没有标题）');

// ================================================================ 起服务
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const mkAgent = async (name) =>
  (
    await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name,
        handle: `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
        persona: '测试。',
        provider_id: 'p_mock',
        model_id: 'mock-echo',
      }),
    })
  ).body;
const a1 = await mkAgent('落段测A');
ok('建 mock agent', !!a1?.id, String(a1?.id));

/** 建一个「不起轮」的群：safe_mode 开 → 发送只落库，结果确定 */
const mkRoom = async (title, extraRules = {}) =>
  (
    await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'group',
        title,
        members: [a1.id],
        rules: { safe_mode: true, ...extraRules },
      }),
    })
  ).body;

// ================================================================ B 落段
console.log('\n--- B1 落段 / 不设目标时保持默认 ---');
const room = await mkRoom('落段测');
const chatId = room.id;
const s0 = await sessionsOf(chatId);
ok('新房间自带一段', s0.length === 1, `${s0.length} 段`);
const S1 = s0[0].id;

const r1 = await send(chatId, '第一条');
ok('★ 不传 sessionId → 落最新段（今天的行为不许变）', r1.body.sessionId === S1 && r1.body.userMessage?.sessionId === S1, String(r1.body.sessionId));
ok('★ 回执带 budget（验收比对口径的前提）', !!r1.body.budget && typeof r1.body.budget.downgrade === 'boolean', JSON.stringify(r1.body.budget));

const created = await api(`/api/chats/${chatId}/sessions`, { method: 'POST', body: '{}' });
const S2 = created.body.session.id;
ok('开新会话后旧段被归档、新段 active', (await sessionsOf(chatId)).map((s) => s.status).join(',') === 'archived,active');

const un = await api(`/api/sessions/${S1}/archive`, { method: 'PUT', body: JSON.stringify({ archived: false }) });
ok('取消归档旧段 → active', un.status === 200 && un.body.session?.status === 'active');

/**
 * ★ 条数基线要在发送**前**取：刹车开着时每轮会落一条 `system_note`（「刹车已启用…」），
 *   所以「+1 条」这种绝对断言会假红 —— 只能断言**增量方向**（目标段涨、最新段不动）。
 */
const beforeCounts = new Map((await sessionsOf(chatId)).map((s) => [s.id, s.message_count]));
const r2 = await send(chatId, '写进老段', S1);
ok('★★ 带 sessionId → 真的落进那一段', r2.body.userMessage?.sessionId === S1, String(r2.body.userMessage?.sessionId));
ok('★ 回执 sessionId 与消息的 session_id 一致（前端切视图靠它）', r2.body.sessionId === S1);
const afterWrite = await sessionsOf(chatId);
const cnt = (id) => afterWrite.find((s) => s.id === id)?.message_count ?? 0;
ok(
  '★ 最新段一条都没多（没有顺手写两份）',
  cnt(S2) === (beforeCounts.get(S2) ?? 0),
  `S2 ${beforeCounts.get(S2) ?? 0} → ${cnt(S2)}`,
);
ok(
  '★ 目标段确实涨了',
  cnt(S1) > (beforeCounts.get(S1) ?? 0),
  `S1 ${beforeCounts.get(S1) ?? 0} → ${cnt(S1)}`,
);

const r3 = await send(chatId, '不设目标再来一条');
ok(
  '★★ 发完老段后再发、不带 sessionId → 仍落最新段（不是「刚写过的那段」）',
  r3.body.userMessage?.sessionId === S2,
  String(r3.body.userMessage?.sessionId),
);

console.log('\n--- B2 非法目标：400 / 409 / 不许造新段 ---');
const otherRoom = await mkRoom('另一个房间');
const otherSession = (await sessionsOf(otherRoom.id))[0].id;

const sessionsBefore = (await sessionsOf(chatId)).length;
const msgsBefore = (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages.length;

const cross = await send(chatId, '跨房间', otherSession);
ok('★ 拿别 chat 的段 id → 400', cross.status === 400 && cross.body.code === 'session_not_found', `${cross.status} ${cross.body.code}`);

const ghost = await send(chatId, '不存在的段', 'NO_SUCH_SESSION_0001');
ok('★ 不存在的段 id → 400', ghost.status === 400 && ghost.body.code === 'session_not_found', `${ghost.status} ${ghost.body.code}`);
ok(
  '★★ 解析**没有**回落到 activeSession（会话行数不变，没偷偷建新段）',
  (await sessionsOf(chatId)).length === sessionsBefore,
  `${sessionsBefore} → ${(await sessionsOf(chatId)).length}`,
);
ok('失败的发送一条消息都没落库', (await api(`/api/chats/${chatId}/messages?limit=200&read=0`)).body.messages.length === msgsBefore);

// 再开一段：S1/S2 都被全归档
const created2 = await api(`/api/chats/${chatId}/sessions`, { method: 'POST', body: '{}' });
const S3 = created2.body.session.id;
const archivedSend = await send(chatId, '往归档段发', S2);
ok('★ 往归档段发 → 409 + session_archived', archivedSend.status === 409 && archivedSend.body.code === 'session_archived', `${archivedSend.status} ${archivedSend.body.code}`);
ok(
  '★ 409 不替用户改状态（S2 仍 archived，S3 仍 active）',
  (await sessionsOf(chatId)).find((s) => s.id === S2)?.status === 'archived' &&
    (await sessionsOf(chatId)).find((s) => s.id === S3)?.status === 'active',
);

// ================================================================ C preview 同口径
console.log('\n--- C preview 与真实轮次：同一段、同一份预算判定 ---');
const room2 = await mkRoom('预算测', { budget_max_tokens: 1 });
const c1 = room2.id;
const sc1 = (await sessionsOf(c1))[0].id;
await send(c1, '先发一条');
const cs2 = (await api(`/api/chats/${c1}/sessions`, { method: 'POST', body: '{}' })).body.session.id;
await api(`/api/sessions/${sc1}/archive`, { method: 'PUT', body: JSON.stringify({ archived: false }) });

// 预置：老段已超支（tokens 1000 > 阈值 1），最新段干净
withDb((db) => {
  db.prepare('UPDATE sessions SET stats_json = ? WHERE id = ?').run(
    JSON.stringify({ tokens_in: 600, tokens_out: 400, cost: 0, turns: 3 }),
    sc1,
  );
  db.prepare('UPDATE sessions SET stats_json = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0 }), cs2);
});

const pvOld = await api(`/api/chats/${c1}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '预览老段', sessionId: sc1 }) });
ok('★ 预览按**指定段**算（sessionId 回的是老段）', pvOld.body.sessionId === sc1, String(pvOld.body.sessionId));
ok('★ 预览说这一轮会降级（老段超支）', pvOld.body.budget?.downgrade === true, JSON.stringify(pvOld.body.budget));

const sendOld = await send(c1, '真的发进老段', sc1);
ok('★ 真实轮次也降级', sendOld.body.budget?.downgrade === true, JSON.stringify(sendOld.body.budget));
ok(
  '★★ 两处结论一致：downgrade 相同 + reason 相同（防不同原因凑巧都 true）',
  pvOld.body.budget?.downgrade === sendOld.body.budget?.downgrade && pvOld.body.budget?.reason === sendOld.body.budget?.reason,
  `preview=${pvOld.body.budget?.reason} / send=${sendOld.body.budget?.reason}`,
);
ok('★ 两处算的是同一段', pvOld.body.sessionId === sendOld.body.sessionId && sendOld.body.sessionId === sc1);

const pvNew = await api(`/api/chats/${c1}/preview-round`, { method: 'POST', body: JSON.stringify({ text: '预览最新段' }) });
const sendNew = await send(c1, '发进最新段');
ok('★ 阴性对照：不带 sessionId → 按最新段算，两边都不降级', pvNew.body.budget?.downgrade === false && sendNew.body.budget?.downgrade === false, `${pvNew.body.sessionId} / ${sendNew.body.sessionId}`);
ok('★ 阴性对照的段也对（最新段）', pvNew.body.sessionId === cs2 && sendNew.body.sessionId === cs2);

console.log('\n--- C2 preview 对不可用的段：软失败，不 4xx ---');
const pvArch = await api(`/api/chats/${c1}/preview-round`, { method: 'POST', body: JSON.stringify({ text: 'x', sessionId: cs2 === sc1 ? sc1 : cs2 }) });
const pvGhost = await api(`/api/chats/${c1}/preview-round`, { method: 'POST', body: JSON.stringify({ text: 'x', sessionId: 'NO_SUCH_SESSION_0002' }) });
ok('★ 目标段不存在 → HTTP 200（预览是咨询，不能每敲一下弹错）', pvGhost.status === 200, String(pvGhost.status));
ok('★ 回 sessionError（不是空 speakers 了事）', pvGhost.body.sessionError === 'session_not_found', String(pvGhost.body.sessionError));
ok('★ 预览的 sessionError 和真发的 code 是同一个枚举', pvGhost.body.sessionError === ghost.body.code);
ok('归档段预览也回 200', pvArch.status === 200, String(pvArch.status));

// ================================================================ D after_anchor
console.log('\n--- D after_anchor：锚点后还能进 L1 的原文条数 ---');
const room3 = await mkRoom('锚点测');
const d1 = room3.id;
for (let i = 1; i <= 5; i++) await send(d1, `第 ${i} 条`);
const ds = await sessionsOf(d1);
const D = ds[0].id;
ok('没摘要时 after_anchor = 全部正文条数', ds[0]?.after_anchor === 5, String(ds[0]?.after_anchor));

// 把锚点推到第 3 条
/**
 * ★ 锚点要按**正文消息**（kind='text'）取，不能按「第 3 行」——
 *   刹车模式下每轮都夹一条 `system_note`，第 3 行根本不是第 3 条人话。
 *   （这条我第一次就写错了：`after=3` 是对的，是我的期望值错。）
 */
const seq3 = withDb((db) => {
  const rows = db.prepare("SELECT seq FROM messages WHERE chat_id = ? AND session_id = ? AND kind = 'text' ORDER BY seq ASC").all(d1, D);
  const s3 = rows[2].seq;
  db.prepare('UPDATE sessions SET summary = ?, summary_until_seq = ? WHERE id = ?').run('（测试摘要）', s3, D);
  return s3;
});
const ds2 = await sessionsOf(d1);
ok('★ 锚点推到第 3 条 → after_anchor = 2', ds2[0]?.after_anchor === 2, `anchor=${seq3} after=${ds2[0]?.after_anchor}`);
ok('有摘要 + 剩 2 条 → 该提示', shouldWarnAnchorTail(ds2[0]) === true);

// 四类「不进 L1」的消息插在锚点之后，一条都不许被数进去
const inserted = withDb((db) => {
  const maxSeq = db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id = ?').get(d1).n;
  const ins = db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
     VALUES (?,?,?,?,'system',NULL,?,'done',0,NULL,?,NULL,?,0)`,
  );
  const kinds = ['system_note', 'tool_call', 'summary_marker', 'memory_op'];
  kinds.forEach((k, i) => ins.run(`01TEST${k.toUpperCase().padEnd(20, 'X').slice(0, 20)}`, d1, D, maxSeq + 1 + i, k, JSON.stringify({ text: 'x' }), Date.now()));
  // 再插一条**删掉**的正文
  db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
     VALUES (?,?,?,?,'user','user:june','text','done',0,NULL,?,NULL,?,1)`,
  ).run('01TESTDELETEDXXXXXXXXXXX', d1, D, maxSeq + 5, JSON.stringify({ text: '已撤回' }), Date.now());
  return maxSeq;
});
const ds3 = await sessionsOf(d1);
ok('★★ 四类系统 kind + 软删的那条，一条都不算进原文', ds3[0]?.after_anchor === 2, `maxSeq=${inserted} after=${ds3[0]?.after_anchor}`);

// ================================================================ E 接线
console.log('\n--- E 接线（后端有、界面没接 = 用户用不到）---');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const orch = read('apps/server/src/core/orchestrator.ts');
const repo = read('apps/server/src/core/repo.ts');
const routes = serverRoutes();
const ctx = read('apps/server/src/core/context.ts');
const store = read('apps/web/src/lib/store.ts');
const composer = read('apps/web/src/components/Composer.tsx');
const bar = read('apps/web/src/components/SessionBar.tsx');
const picker = read('apps/web/src/components/StickerPicker.tsx');

const resolveBody = orch.slice(orch.indexOf('function resolveSendSession'), orch.indexOf('function resolveSendSession') + 600);
ok('★ 有 resolveSendSession，且**没有** `?? activeSession` 兜底', resolveBody.includes('findSessionForSend') && !resolveBody.includes('?? activeSession'));
ok('★ 老路径还在（不设目标时仍走 activeSession）', orch.includes('return activeSession(chatId)'));
ok('解析只查本 chat（WHERE 带 chat_id）', repo.includes("'SELECT * FROM sessions WHERE id = ? AND chat_id = ?'"));
ok('SendTargetError 有独立的类（路由按 code 分状态码）', repo.includes('export class SendTargetError'));
ok('路由把 sessionId 传给 sendUserMessage', routes.includes('sessionId: typeof b.sessionId'));
ok('路由按 code 分 409 / 400', routes.includes("e.code === 'session_archived' ? 409 : 400"));
ok('preview-round 也收 sessionId', routes.includes('req.body?.sessionId'));

ok('★ L1 排除表只有一个真源（repo 导出、context import）', repo.includes('export const L1_QUERY_EXCLUDED_KINDS') && ctx.includes('L1_QUERY_EXCLUDED_KINDS'));
ok('after_anchor 的 SQL 用同一份「最终看不到」清单', repo.includes('L1_EFFECTIVE_KIND_SQL') && repo.includes('AS after_anchor'));

ok('★ store 的 send 走单一状态机 resolveSendSessionId', store.includes('resolveSendSessionId(get().sessionFilter, get().sessions)'));
ok('★ 发完切到落点段', store.includes('sessionFilter: { sessionId: landed }'));
ok('★ store 已彻底移除 writeTarget / setWriteTarget 双轨状态', !store.includes('writeTarget') && !store.includes('setWriteTarget'));
ok('★ WS session_changed 走统一 refreshSessionsAndReconcile + reconcileSessionFilter', store.includes('refreshSessionsAndReconcile') && store.includes('reconcileSessionFilter'));
ok('★ setSessionFilter 同步设置 focusSessionId 与 sessionFilter', store.includes('focusSessionId: sessionId ?? null') && store.includes('sessionFilter: sessionId ? { sessionId } :'));

ok('Composer 有「当前会话段：」与「回最新段」提示条', composer.includes('当前会话段：') && composer.includes('回最新段'));
ok('Composer 把 sessionId 传给 preview', composer.includes('previewRound(activeChatId, text, undefined, explicitSessionId'));
ok('★ Composer 显式渲染 sessionError（别显示成「没人会回」）', composer.includes('r.sessionError'));

ok('SessionBar 已移除旧双轨按钮文案', !bar.includes('在这段里继续') && !bar.includes('取消归档并继续') && !bar.includes('正在往这段写'));
ok('SessionBar 已归档段提供「取消归档」与「删除」按钮', bar.includes('取消归档') && bar.includes('DeleteSessionConfirmModal'));
ok('SessionBar 点击条目经 onSelectSessionItem 拦截已归档段', bar.includes('onSelectSessionItem'));
ok('★ 最新 active 段保留「默认」标徽', bar.includes('isNewest') && bar.includes('默认'));

/**
 * ★★ v0.22.2 翻面：StickerPicker **不再发消息**了（点格子改成把 `[标签]` 插进输入框）。
 *
 *   以前这条断言守的是「发表情不许绕过写目标」—— 那条路已经不存在。
 *   现在要守的是两件事：
 *     ① picker 里**不许再出现 `api.send`**（真绕过去就说明改漏了）；
 *     ② 发送这条路只剩 `store.send`，它带着 `sessionId`（上面那条还在）。
 */
ok('★★ StickerPicker 不再直接发消息（v0.22.2：点格子只插进输入框）', !picker.includes('api.send') && !picker.includes('resolveSendSessionId'));
ok('★ 而且它确实是「插进输入框」（回调名 onInsert）', picker.includes('onInsert'));
const msgList = read('apps/web/src/components/MessageList.tsx');
ok(
  '★ 用户发送消息后递增 scrollToBottomSeq 且 MessageList 消费并恢复 stickToBottom',
  store.includes('scrollToBottomSeq: s.scrollToBottomSeq + 1') &&
    msgList.includes('scrollToBottomSeq') &&
    msgList.includes('stickToBottom.current = true'),
);

// ================================================================ 收尾
const passed = results.filter(Boolean).length;
/**
 * ★ 汇总行格式必须带 `前缀：X/Y 通过`（全角冒号）——
 *   `accept-parallel` / `accept-count` 用 `/([\u4e00-\u9fa5A-Za-z]+)：(\d+)\/(\d+) 通过/` 抠项数，
 *   写成 `=== 68/68 项通过 ===` 它们抠不到，账本里这一套就是 -1（第一次跑就栽在这）。
 */
console.log(`\n往指定会话段：${passed}/${results.length} 通过`);
if (passed !== results.length) console.log('[有失败项] 上面标 [NG] 的几行就是。');

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(passed === results.length ? 0 : 1);
