// 工具调用折叠卡片验收（v0.11）
//
// 验的是「agent 调了工具之后，界面上那条记录到底长什么样」：
//   ① 工具结果不再自己占一条气泡（`splitToolResults` 把它摘出去）
//   ② 它挂到**前面最近那条同 sender 的 agent 消息**下面（归属规则）
//   ③ 找不到归属也不丢（游离组，宁可位置怪也不让审计记录消失）
//   ④ 一条回复调 3 次工具 → 合成一个卡片，summary 里写明次数和工具名
//   ⑤ 有一次失败 → 整个卡片标「失败」
//   ⑥ 并行调多个工具（一个 toolResult 数组里 2 个）要都列出来
//
// ★ 这一套全程是纯函数断言：`lib/toolcards.ts` 是纯函数，直接 import 跑。
//   不开服务、不开浏览器 —— 跟 accept-timeline 验 `lib/timeline.ts` 是同一个套路
//   （HANDOFF 第 ⑤ 条：界面逻辑抽纯函数，别只打 API）。
//
// 用法：node scripts/accept-toolcard.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { groupToolCalls, splitToolResults, toToolItem } from '../apps/web/src/lib/toolcards.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

let seqN = 0;
function mkMsg(o) {
  return {
    id: o.id,
    chatId: 'c1',
    sessionId: o.sessionId ?? 's1',
    seq: o.seq,
    senderKind: o.senderKind ?? 'agent',
    senderId: o.senderId ?? 'a1',
    kind: o.kind,
    status: 'done',
    attemptIdx: 0,
    roundToken: null,
    body: { text: o.text ?? '', ...(o.toolResult ? { toolResult: o.toolResult } : {}) },
    usage: null,
    createdAt: 1700000000000 + (o.seq ?? 0) * 1000,
    deleted: 0,
  };
}

function toolMsg(seq, senderId, tools, brief = '') {
  return mkMsg({
    id: `tool-${seq}`,
    seq,
    senderId,
    kind: 'tool_result',
    text: brief,
    toolResult: tools.map((t) => ({ name: t.name, ok: t.ok ?? true, result: t.result ?? { n: 1 } })),
  });
}
seqN = 0;

function main() {
  console.log('\n=== 工具调用折叠卡片（v0.11）===\n');

  // ---------------------------------------------------------------- ① splitToolResults
  console.log('--- ① 工具结果不该自己占一条气泡 ---');
  const stream = [
    mkMsg({ id: 'u1', seq: 1, senderKind: 'user', senderId: 'user:june', kind: 'text', text: '帮我查查' }),
    mkMsg({ id: 'a1', seq: 2, kind: 'text', text: '我查一下' }),
    toolMsg(3, 'a1', [{ name: 'memory_search' }], 'memory_search → 1 条'),
    mkMsg({ id: 'a2', seq: 4, kind: 'text', text: '查到了，是这样' }),
  ];
  const split = splitToolResults(stream);
  ok('可见消息里没有 tool_result', !split.visible.some((m) => m.kind === 'tool_result'), split.visible.map((m) => m.kind).join(','));
  ok('工具消息被单独收走了', split.tools.length === 1 && split.tools[0].id === 'tool-3', `${split.tools.length} 条`);
  ok('可见消息条数 = 原来的 - 工具条数', split.visible.length === 3, `${split.visible.length} 条`);

  // ---------------------------------------------------------------- ② 归属规则
  console.log('\n--- ② 归属：挂到前面最近那条同 sender 的 agent 消息 ---');
  const g = groupToolCalls(stream);
  ok('★ 工具挂在 a1（它前面最近的同 sender 消息）下面', g.has('a1') && !g.has('a2'), [...g.keys()].join(','));
  ok('a1 组里有 1 条工具', g.get('a1')?.items.length === 1, String(g.get('a1')?.items.length));
  ok('组上没有游离项', !g.has('__orphan__'), [...g.keys()].join(','));

  // 不同 agent 的工具不能串
  const twoAgents = [
    mkMsg({ id: 'x1', seq: 1, senderId: 'a1', kind: 'text', text: 'A 说话' }),
    mkMsg({ id: 'x2', seq: 2, senderId: 'a2', kind: 'text', text: 'B 说话' }),
    toolMsg(3, 'a2', [{ name: 'web_search' }], 'web_search → 3 条'),
  ];
  const g2 = groupToolCalls(twoAgents);
  ok('★ B 的工具不会挂到 A 的回复上', g2.has('x2') && !g2.has('x1'), [...g2.keys()].join(','));

  // ---------------------------------------------------------------- ③ 游离组
  console.log('\n--- ③ 找不到归属也不丢 ---');
  const orphanStream = [toolMsg(1, 'a9', [{ name: 'memory_search' }], 'memory_search → 0 条')];
  const g3 = groupToolCalls(orphanStream);
  ok('★ 前面没有同 sender 消息 → 收进游离组（不消失）', g3.has('__orphan__'), [...g3.keys()].join(','));
  ok('游离组 summary 里说明「找不到归属」', String(g3.get('__orphan__')?.summary ?? '').includes('找不到归属'), String(g3.get('__orphan__')?.summary));

  // ---------------------------------------------------------------- ④ 多次工具合成一个卡片
  console.log('\n--- ④ 一条回复调 3 次工具 → 合成一个折叠项 ---');
  const multi = [
    mkMsg({ id: 'm1', seq: 1, kind: 'text', text: '我查三样' }),
    toolMsg(2, 'a1', [{ name: 'memory_search' }], 'memory_search → 2 条'),
    toolMsg(3, 'a1', [{ name: 'web_search' }], 'web_search → 3 条'),
    toolMsg(4, 'a1', [{ name: 'memory_insert' }], 'memory_insert → 已记住'),
    mkMsg({ id: 'm2', seq: 5, kind: 'text', text: '三样都查完了' }),
  ];
  const g4 = groupToolCalls(multi);
  ok('★ 3 次工具合成 1 个组（不是 3 个）', g4.size === 1 && g4.get('m1')?.items.length === 3, `${g4.size} 组 / ${g4.get('m1')?.items.length} 项`);
  ok('summary 写了次数与工具名', /调用了 3 次工具/.test(String(g4.get('m1')?.summary)) && String(g4.get('m1')?.summary).includes('memory_search'), String(g4.get('m1')?.summary));

  // ---------------------------------------------------------------- ⑤ 失败要标出来
  console.log('\n--- ⑤ 有一次失败 → 整张卡片标失败 ---');
  const failStream = [
    mkMsg({ id: 'f1', seq: 1, kind: 'text', text: '我试试' }),
    toolMsg(2, 'a1', [{ name: 'web_search', ok: false }], 'web_search 失败：429'),
  ];
  const g5 = groupToolCalls(failStream);
  ok('★ summary 里点出失败次数', /1 次失败/.test(String(g5.get('f1')?.summary)), String(g5.get('f1')?.summary));
  ok('★ 条目上 ok=false（界面据此标红）', g5.get('f1')?.items[0]?.ok === false, String(g5.get('f1')?.items[0]?.ok));

  // ---------------------------------------------------------------- ⑥ 并行多工具
  console.log('\n--- ⑥ 同一次里并行调了两个工具 ---');
  const parallel = [
    mkMsg({ id: 'p1', seq: 1, kind: 'text', text: '同时查' }),
    toolMsg(2, 'a1', [{ name: 'memory_search' }, { name: 'web_search' }], '两个工具一起回'),
  ];
  const g6 = groupToolCalls(parallel);
  ok('★ 两个工具名都出现在 name 里', String(g6.get('p1')?.items[0]?.name).includes('memory_search') && String(g6.get('p1')?.items[0]?.name).includes('web_search'), String(g6.get('p1')?.items[0]?.name));
  ok('两个都 ok 才算 ok', g6.get('p1')?.items[0]?.ok === true, String(g6.get('p1')?.items[0]?.ok));

  const oneBad = [
    mkMsg({ id: 'q1', seq: 1, kind: 'text', text: '同时查' }),
    toolMsg(2, 'a1', [{ name: 'memory_search', ok: true }, { name: 'web_search', ok: false }], '一个成功一个失败'),
  ];
  const g7 = groupToolCalls(oneBad);
  ok('★ 一个失败 → 整条标失败（不能只看第一个）', g7.get('q1')?.items[0]?.ok === false, String(g7.get('q1')?.items[0]?.ok));

  // ---------------------------------------------------------------- ⑦ toToolItem 的健壮性
  console.log('\n--- ⑦ 脏数据不能炸 ---');
  const noPayload = mkMsg({ id: 'n1', seq: 1, kind: 'tool_result', text: '只有文本', toolResult: undefined });
  const it = toToolItem(noPayload);
  ok('没有 toolResult 载荷时不炸，名字回落成「工具」', it.name === '工具', it.name);

  const emptyArr = mkMsg({ id: 'n2', seq: 1, kind: 'tool_result', text: '', toolResult: [] });
  ok('空数组也不炸', toToolItem(emptyArr).name === '工具', toToolItem(emptyArr).name);

  // ---------------------------------------------------------------- ⑧ 真实数据形态
  console.log('\n--- ⑧ 照真实库里的形态走一遍 ---');
  // 真实形态：text 是 renderToolBrief 写的人话摘要，toolResult 是结构化载荷
  const real = [
    mkMsg({ id: 'r1', seq: 154, kind: 'text', text: '我记一下' }),
    mkMsg({
      id: 'r2',
      seq: 155,
      kind: 'tool_result',
      text: 'memory_search → 1 条\n  1. 千问提议、我照办的一条：老大再问「吃什么」就都不答菜名',
      toolResult: [{ name: 'memory_search', ok: true, result: { hits: [{ id: 'x', text: '…' }] } }],
    }),
  ];
  const g8 = groupToolCalls(real);
  ok('★ 真实形态能挂上', g8.has('r1') && g8.get('r1')?.items.length === 1, [...g8.keys()].join(','));
  ok('brief 保留了后端写的多行摘要', String(g8.get('r1')?.items[0]?.brief).includes('千问提议'), '');
  ok('原始载荷能带出去（展开时用）', Array.isArray(g8.get('r1')?.items[0]?.result ?? null), '');

  // ---------------------------------------------------------------- ⑨ 跨 session 隔离与 MessageList 按段归组
  console.log('\n--- ⑨ 跨会话段不串台 & 旧段游离记录不跨段泄露 ---');
  const crossSeg = [
    mkMsg({ id: 'old1', sessionId: 's_old', seq: 1, senderId: 'a1', kind: 'text', text: '旧会话回复' }),
    { ...toolMsg(2, 'a1', [{ name: 'read_file' }], 'read_file → 旧'), sessionId: 's_new' },
  ];
  const g9 = groupToolCalls(crossSeg);
  ok('★ 不同 session 的 tool_result 不会错挂到旧会话同 sender 回复上', !g9.has('old1') && g9.has('__orphan__'), [...g9.keys()].join(','));
  const msgListSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../apps/web/src/components/MessageList.tsx'), 'utf8');
  ok(
    '★ MessageList.tsx 按 view.segments 逐段调用 groupToolCalls(seg.messages)，绝不对全量未过滤 messages 挂全局 __orphan__',
    msgListSrc.includes('groupToolCalls(seg.messages)') && !msgListSrc.includes('groupToolCalls(messages)'),
    '',
  );

  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

void seqN;
main();
