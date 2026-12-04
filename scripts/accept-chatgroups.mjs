// 会话分组 + 手机下钻的可测部分（v0.11.2）
//
// 这一套只验**能纯函数验的**：分组规则、DM 显示名。
// 手机下钻（返回键 / 抽屉 / popstate）本质是浏览器行为，
// 用纯函数验不了，靠 build + 手测（HANDOFF 里记着「手机端只做到能开能发」）。
//
// 用法：node scripts/accept-chatgroups.mjs
//
// Created by Zhili
// Executive Produced by June
import { groupChatItems, initialCollapsed, sortChats, toChatItems } from '../apps/web/src/lib/chatgroups.ts';
import { chatDisplayName, dmPartner, dmTitle } from '../apps/web/src/lib/chatname.ts';
import { previewOfMessage } from '../apps/web/src/lib/chatpreview.ts';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function chat(o) {
  return {
    id: o.id,
    kind: o.kind,
    title: o.title ?? null,
    avatar_blob: null,
    avatar_thumb_blob: null,
    rules: {},
    archived: 0,
    members: o.members ?? [],
    updated_at: o.updated_at ?? 0,
    last_message: o.last_message ?? null,
  };
}

function agent(id, name) {
  return { id, name, handle: id, persona: '', persona_extra: null, avatar_blob: null, avatar_thumb_blob: null, avatar_focus: null, model_id: 'm', params: {}, enabled: 1 };
}

const A1 = agent('a1', '知理');
const A2 = agent('a2', '千问');
const AGENTS = [A1, A2];

function main() {
  console.log('\n=== 会话分组 + DM 显示名（v0.11.2）===\n');

  // ---------------------------------------------------------------- ① 分组
  console.log('--- ① 私聊 / 群聊分组 ---');
  const CHATS = [
    chat({ id: 'c1', kind: 'dm', members: ['a1'] }),
    chat({ id: 'c2', kind: 'group', title: '写代码的群', members: ['a1', 'a2'] }),
    chat({ id: 'c3', kind: 'dm', members: ['a2'], title: '备注A' }),
    chat({ id: 'c4', kind: 'group', title: '闲聊群', members: ['a1'] }),
  ];
  const items = toChatItems(CHATS, AGENTS);
  ok('toChatItems 保留顺序', items.map((i) => i.chat.id).join(',') === 'c1,c2,c3,c4', items.map((i) => i.chat.id).join(','));

  const groups = groupChatItems(items);
  ok('★ 分成两组', groups.length === 2, groups.map((g) => `${g.label}(${g.items.length})`).join(' '));
  ok('私聊在前（默认顺序）', groups[0].key === 'dm', groups.map((g) => g.key).join(','));
  ok('★ 私聊组只含 dm', groups[0].items.every((i) => i.chat.kind === 'dm'), String(groups[0].items.length));
  ok('★ 群聊组只含 group', groups[1].items.every((i) => i.chat.kind === 'group'), String(groups[1].items.length));
  ok('组内顺序原样保留（不重排）', groups[0].items.map((i) => i.chat.id).join(',') === 'c1,c3', groups[0].items.map((i) => i.chat.id).join(','));
  ok('两组加起来 = 全部（不丢会话）', groups.reduce((n, g) => n + g.items.length, 0) === CHATS.length, '');

  // ---------------------------------------------------------------- ② 空组不出
  console.log('\n--- ② 空组不出（不然顶着「群聊 0」是噪声）---');
  const onlyDm = groupChatItems(toChatItems([chat({ id: 'x1', kind: 'dm', members: ['a1'] })], AGENTS));
  ok('★ 只有私聊时不出「群聊」那行', onlyDm.length === 1 && onlyDm[0].key === 'dm', onlyDm.map((g) => g.key).join(','));
  const onlyGroup = groupChatItems(toChatItems([chat({ id: 'x2', kind: 'group', title: 'g', members: ['a1'] })], AGENTS));
  ok('★ 只有群聊时不出「私聊」那行', onlyGroup.length === 1 && onlyGroup[0].key === 'group', onlyGroup.map((g) => g.key).join(','));
  ok('全空时两组都不出', groupChatItems([]).length === 0, String(groupChatItems([]).length));

  // ---------------------------------------------------------------- ③ 折叠默认值
  console.log('\n--- ③ 折叠默认全展开 ---');
  const init = initialCollapsed();
  ok('★ 默认 dm 展开', init.dm === false, String(init.dm));
  ok('★ 默认 group 展开', init.group === false, String(init.group));
  ok('两个 key 都是独立的（不是同一个对象引用）', typeof init.dm === 'boolean' && typeof init.group === 'boolean', '');

  // ---------------------------------------------------------------- ④ DM 显示名
  console.log('\n--- ④ DM 显示名（「agent名 - 备注」）---');
  ok('没备注 → 只有 agent 名', chatDisplayName(chat({ id: 'd1', kind: 'dm', members: ['a1'] }), AGENTS) === '知理', '');
  ok('★ 有备注 → 「知理 - 备注A」', chatDisplayName(chat({ id: 'd2', kind: 'dm', members: ['a1'], title: '备注A' }), AGENTS) === '知理 - 备注A', '');
  ok('备注等于 agent 名不重复', dmTitle('知理', '知理') === '知理', dmTitle('知理', '知理'));
  ok('群聊走 title', chatDisplayName(chat({ id: 'd3', kind: 'group', title: '写代码的群', members: ['a1'] }), AGENTS) === '写代码的群', '');
  ok('群聊没 title 回落「群聊」', chatDisplayName(chat({ id: 'd4', kind: 'group', title: null, members: ['a1'] }), AGENTS) === '群聊', '');
  ok('DM 找不到对方 → 「私聊」', chatDisplayName(chat({ id: 'd5', kind: 'dm', members: ['gone'] }), AGENTS) === '私聊', '');

  // ---------------------------------------------------------------- ⑤ dmPartner
  console.log('\n--- ⑤ dmPartner ---');
  ok('DM 能取到对方', dmPartner(chat({ id: 'p1', kind: 'dm', members: ['a2'] }), AGENTS)?.id === 'a2', '');
  ok('群聊返回 undefined（不是拿第一个成员冒充）', dmPartner(chat({ id: 'p2', kind: 'group', members: ['a1', 'a2'] }), AGENTS) === undefined, '');
  ok('DM 里对方不在 agents 里时返回 undefined（不炸）', dmPartner(chat({ id: 'p3', kind: 'dm', members: ['nobody'] }), AGENTS) === undefined, '');

  // ---------------------------------------------------------------- ⑥ 左栏预览（2026-12-01）
  console.log('\n--- ⑥ 左栏预览 / 排序口径 ---');
  const msg = (o) => ({
    id: 'm1', chatId: 'c1', sessionId: 's1', seq: 1, senderKind: 'agent', senderId: 'a1',
    kind: 'text', status: 'done', attemptIdx: 0, roundToken: null, body: { text: '' }, usage: null,
    createdAt: 100, deleted: 0, ...o,
  });
  ok('★ queued 空占位不预览（别把左栏刷白）', previewOfMessage(msg({ status: 'queued' })) === null, '');
  ok('★ turn_outcome 不预览（pass/noop/empty）', previewOfMessage(msg({ body: { text: 'x', turn_outcome: 'empty_completion' } })) === null, '');
  ok('★ 正文预览截到 120 字', previewOfMessage(msg({ body: { text: 'x'.repeat(200) } }))?.text.length === 120, '');
  ok('★ 空正文 + 图片 → [图片]', previewOfMessage(msg({ kind: 'image', body: { text: '', attachments: [{ blob: 'b', mime: 'image/png' }] } }))?.text === '[图片]', '');
  const a = chat({ id: 'a', kind: 'dm', updated_at: 999 });
  const b = chat({ id: 'b', kind: 'dm', updated_at: 1, last_message: { at: 1000, text: 'x' } });
  ok('★ 排序用 last_message.at（不是 updated_at）', sortChats([a, b])[0].id === 'b', '');

  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main();
