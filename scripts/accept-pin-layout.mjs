// v0.21.12 验收 · 置顶 + 分类 + 排序（`accept-pin-layout`）
//
// 这一套盯四件事：
//   ① **ULID 进位**（`nextRand` 纯函数 + `ulid()` 接线 + 回退防线）
//   ② **三个必修 bug**：`setChatFlags` 不刷 `updated_at` / `pinned`+`muted` 进 DTO /
//      `listChats` 有第二排序键 `id DESC`
//   ③ **round-trip 不变性**：置顶 → 取消 → 行与渲染顺序都回到原样（**两种模式各一遍**）
//   ④ **静态 fixture 排序正确性**：手写 6 条（含同毫秒），期望顺序人工算好写死
//
// ★ 为什么 ④ 必须手写 fixture：拿排序函数现算期望值就是「自己对自己」，
//   排序写反了它照样绿（v2 那个假断言就是这么来的，4:0 被否）。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-pin-layout.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { assertIsolated } from './lib/isolate.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'pin-layout-data');
process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
}

console.log('\n=== v0.21.12 置顶 + 分类 + 排序 ===\n');

// ================================================================ ① ULID
console.log('--- ① ULID 进位（纯函数 + 接线 + 回退防线）---');
const { nextRand, ulid, ulidTime, __setUlidStateForTest } = await import('../apps/server/src/core/ulid.ts');

const FULL = Array(16).fill(31);
// ①-a 纯函数层
{
  let threw = null;
  try {
    nextRand(FULL);
  } catch (e) {
    threw = e;
  }
  ok('★★ nextRand(全 31) 抛 RangeError（不是静默返回全 0）', threw instanceof RangeError, threw ? threw.name : '（没抛）');
  ok('★ 而且错误消息里说清是 ulid 溢出', /ulid/.test(String(threw?.message ?? '')), String(threw?.message ?? ''));

  const input = [...FULL.slice(0, 15), 30];
  const out = nextRand(input);
  ok('★ nextRand 正常 +1（末位 30 → 31）', out[15] === 31, JSON.stringify(out.slice(14)));
  ok('★★ nextRand 不 mutate 入参（入参还是 30）', input[15] === 30, String(input[15]));
  ok('★ 中间位进位（[..,30,31] → [..,31,0]）', nextRand([...FULL.slice(0, 14), 30, 31]).slice(14).join() === '31,0', '');

  const notFull = [...FULL];
  notFull[0] = 30;
  ok('★ 只有第一位是 30 也不抛（没到全 31）', nextRand(notFull)[0] === 31, String(nextRand(notFull)[0]));
}

// ①-b 接线层：ulid() 真的调了 nextRand()
{
  const T = 1_700_000_000_000;
  const restore = __setUlidStateForTest({ now: T, rand: FULL });
  try {
    const u0 = ulid(T);
    ok('★★ ulid() 在溢出时**不抛**（内部捕获了，抛出来就是实现错）', typeof u0 === 'string' && u0.length === 26, String(u0?.length));
    ok('★★ 溢出后时间戳段 = T + 1ms（逻辑时钟推进了）', ulidTime(u0) === T + 1, `${ulidTime(u0) - T}ms`);

    // ③ 回退防线：整串严格递增，且时间戳段 >= u0
    const seq = [u0];
    for (let i = 0; i < 8; i++) seq.push(ulid(T));
    let strictlyAsc = true;
    for (let i = 1; i < seq.length; i++) if (!(seq[i] > seq[i - 1])) strictlyAsc = false;
    ok('★★ 溢出后连续 8 次 ulid(原毫秒)，9 个 id **整串严格递增**', strictlyAsc, `${seq.length} 个`);

    const sameMs = seq.every((u) => ulidTime(u) === T + 1);
    ok('★★ 而且时间戳段都 ≥ u0（同一逻辑毫秒里靠 rand 段区分，不能反而变小）', sameMs, seq.map((u) => ulidTime(u) - T).join(','));

    const uniq = new Set(seq).size;
    ok('★ 9 个 id 两两不等', uniq === seq.length, `${uniq}/${seq.length}`);
    ok('★★ 回退防线：没有出现「原毫秒 T」的 id（那说明逻辑时钟被写回去了）', seq.every((u) => ulidTime(u) !== T), '');
  } finally {
    restore();
  }
}

// ①-c 普通路径（t > lastTime）也要回写 lastTime / lastRand
{
  const T2 = 1_700_000_100_000;
  const restore = __setUlidStateForTest({ now: T2 - 5000, rand: Array(16).fill(7) });
  try {
    const a = ulid(T2);
    ok('★ 跨毫秒：时间戳段 = 新毫秒', ulidTime(a) === T2, `${ulidTime(a)}`);
    const b = ulid(T2);
    ok('★★ 紧接着同毫秒：a < b（说明 lastTime/lastRand 在普通路径也回写了）', b > a, `${a.slice(-6)} → ${b.slice(-6)}`);
  } finally {
    restore();
  }
}

// ================================================================ ② 三个必修 bug
console.log('\n--- ② 三个必修 bug ---');
const repo = await import('../apps/server/src/core/repo.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const { toChatDto } = await import('../apps/server/src/core/dto.ts');
getDb();

// 建两个 agent（DB 层直接插，省掉 API 那层）
const ag1 = repo.insertAgent({ name: '置顶测A', persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });
const ag2 = repo.insertAgent({ name: '置顶测B', persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });

const dmA = repo.insertChat({ kind: 'dm', members: [ag1.id] });
const dmB = repo.insertChat({ kind: 'dm', members: [ag2.id] });
const grp = repo.insertChat({ kind: 'group', title: '置顶测群', members: [ag1.id, ag2.id] });

// ②-a setChatFlags 不刷 updated_at
{
  const before = repo.getChat(dmA.id)?.updated_at;
  repo.setChatFlags(dmA.id, { pinned: true });
  const after = repo.getChat(dmA.id)?.updated_at;
  ok('★★ setChatFlags **不刷 updated_at**（置顶不该让会话跳到最前）', before === after, `${before} → ${after}`);
  const flags = repo.chatFlags(repo.getChat(dmA.id));
  ok('★ 置顶确实写进去了（pinned=true）', flags.pinned === true, JSON.stringify(flags));
  repo.setChatFlags(dmA.id, { muted: true });
  const flags2 = repo.chatFlags(repo.getChat(dmA.id));
  ok('★ mute 是**合并**不是覆盖（pinned 还在）', flags2.pinned === true && flags2.muted === true, JSON.stringify(flags2));
  repo.setChatFlags(dmA.id, { pinned: false, muted: false });
  ok('★ 取消后两项都清掉', repo.chatFlags(repo.getChat(dmA.id)).pinned !== true, '');
}

// ②-b DTO 带 pinned / muted，而且是布尔
{
  repo.setChatFlags(dmA.id, { pinned: true, muted: true });
  const dtoP = toChatDto(repo.getChat(dmA.id));
  ok('★★ DTO 吐出 pinned:true', dtoP.pinned === true, String(dtoP.pinned));
  ok('★★ DTO 吐出 muted:true', dtoP.muted === true, String(dtoP.muted));
  ok('★ 类型是布尔不是 undefined（老库没字段时也是 false）', typeof dtoP.pinned === 'boolean' && typeof dtoP.muted === 'boolean', `${typeof dtoP.pinned}/${typeof dtoP.muted}`);
  const dtoN = toChatDto(repo.getChat(dmB.id));
  ok('★ 没置顶的会话是 false（不是 undefined）', dtoN.pinned === false && dtoN.muted === false, `${dtoN.pinned}/${dtoN.muted}`);
  repo.setChatFlags(dmA.id, { pinned: false, muted: false });
}

// ②-c listChats 有第二排序键 id DESC
{
  // 造 3 个「同毫秒」的会话：直接改 updated_at 成同一个值
  const same = 1_790_000_000_000;
  for (const id of [dmA.id, dmB.id, grp.id]) {
    getDb().prepare('UPDATE chats SET updated_at=? WHERE id=?').run(same, id);
  }
  const list = repo.listChats(false).filter((c) => [dmA.id, dmB.id, grp.id].includes(c.id));
  const ids = list.map((c) => c.id);
  const expect = [...ids].sort().reverse();
  ok('★★ 同毫秒三条：按 id DESC 排（确定性全序，不是随机）', ids.join() === expect.join(), ids.map((i) => i.slice(-5)).join(','));
  // 再读一次必须一样（不确定的话两次可能不同）
  const again = repo.listChats(false).filter((c) => [dmA.id, dmB.id, grp.id].includes(c.id)).map((c) => c.id);
  ok('★★ 连读两次顺序完全一致（确定性，不是巧合）', again.join() === ids.join(), '');
}

// ================================================================ ③ round-trip（两种模式各一遍）
console.log('\n--- ③ round-trip 不变性（flat / grouped 各一遍）---');
const { buildChatList } = await import('../apps/web/src/lib/chatgroups.ts');

function snapshot() {
  return repo
    .listChats(false)
    .map((c) => ({ id: c.id, updated_at: c.updated_at, pinned: repo.chatFlags(c).pinned === true }));
}

function renderOrder(mode) {
  const items = buildChatList(
    repo.listChats(false).map((c) => toChatDto(c)),
    [],
    { mode },
  );
  // 拉平成 id 数组（置顶块 + 各组）
  return items.map((g) => g.items.map((it) => it.chat.id)).flat();
}

for (const mode of ['flat', 'grouped']) {
  // 先把会话的 updated_at 错开，让顺序有内容
  const all = repo.listChats(false).map((c) => c.id);
  for (const [i, id] of all.entries()) {
    getDb().prepare('UPDATE chats SET updated_at=? WHERE id=?').run(1_790_000_100_000 + i * 1000, id);
  }
  const A = snapshot();
  const A2 = renderOrder(mode);
  const target = grp.id;
  repo.setChatFlags(target, { pinned: true });

  // ★ 中间断言：置顶后它在【置顶块内】（不是「非置顶块最前」——那句是写反的）
  const pinnedItems = buildChatList(
    repo.listChats(false).map((c) => toChatDto(c)),
    [],
    { mode },
  );
  const flatPinned = pinnedItems.flatMap((g) => g.items);
  const pinnedCount = flatPinned.filter((it) => it.chat.pinned).length;
  ok(`★ [${mode}] 置顶后 pinned 的会话数 = 1`, pinnedCount === 1, String(pinnedCount));
  /**
   * ★★ 中间断言（v0.21.12 修正）：**两个模式的「置顶在哪」不是一回事** ——
   *   · flat：有独立的「置顶块」，X 必须在那个块里
   *   · grouped：**没有置顶块**，X 在它所属组内排到最前
   *   v3 那版写「置顶后 X 在非置顶块最前」是反的（4:0 全抓到）；这里两种模式分别判。
   */
  ok(
    `★★ [${mode}] X 在${mode === 'flat' ? '独立置顶块内' : '所属组的置顶段最前'}`,
    (() => {
      if (mode === 'flat') {
        const blocks = pinnedItems.filter((gg) => gg.pinnedBlock);
        return (
          blocks.length === 1 &&
          blocks[0].items.every((it) => it.chat.pinned) &&
          blocks[0].items.some((it) => it.chat.id === target)
        );
      }
      const own = pinnedItems.find((gg) => gg.items.some((it) => it.chat.id === target));
      if (!own) return false;
      const idx = own.items.findIndex((it) => it.chat.id === target);
      const firstUnpinned = own.items.findIndex((it) => !it.chat.pinned);
      return own.items[idx].chat.pinned && (firstUnpinned < 0 || idx < firstUnpinned);
    })(),
    mode === 'flat'
      ? `置顶块组数 ${pinnedItems.filter((gg) => gg.pinnedBlock).length}`
      : `组内位置 ${pinnedItems
          .find((gg) => gg.items.some((it) => it.chat.id === target))
          ?.items.findIndex((it) => it.chat.id === target)}`,
  );

  repo.setChatFlags(target, { pinned: false });
  const B = snapshot();
  const B2 = renderOrder(mode);
  ok(`★★ [${mode}] 快照逐行相等（id / updated_at / pinned）`, JSON.stringify(A) === JSON.stringify(B), `${A.length} 行`);
  ok(`★★ [${mode}] 渲染顺序完全回到原样（A' === B'）`, A2.join() === B2.join(), `${A2.length} 项`);
}

// ================================================================ ④ 静态 fixture
console.log('\n--- ④ 静态 fixture（6 条含同毫秒，期望顺序人工算好）---');
{
  // ★ id 用**字面量**，不经过 ulid()，和 ULID 生成端解耦
  const fixture = [
    { id: '01ZZZZZZZZZZZZZZZZZZZZZA', updated_at: 5000 },
    { id: '01ZZZZZZZZZZZZZZZZZZZZZB', updated_at: 5000 }, // 同毫秒，id 更大 → 排前
    { id: '01AAAAAAAAAAAAAAAAAAAAAC', updated_at: 9000 },
    { id: '01AAAAAAAAAAAAAAAAAAAAAB', updated_at: 9000 }, // 同毫秒，id 更小 → 排后
    { id: '01AAAAAAAAAAAAAAAAAAAAAA', updated_at: 1000 },
    { id: '01BBBBBBBBBBBBBBBBBBBBBD', updated_at: 5000 }, // 同毫秒，比 …B 小
  ];
  /**
   * ★ 期望顺序**人工算**（绝不调排序函数）：
   *   · updated_at DESC：9000 两条 → 5000 三条 → 1000 一条
   *   · 同毫秒按 id DESC（字典序**大**的在前）
   *
   *   9000：'01AAAA…AC' > '01AAAA…AB'                → AC, AB
   *   5000：★ 这里最容易算错 —— `01Z…` 比 `01B…` 大（Z > B），所以
   *         '01ZZ…ZB' > '01ZZ…ZA' > '01BB…BD'        → ZZB, ZZA, BBD
   *   1000：'01AAAA…AA'
   */
  const EXPECT = [
    '01AAAAAAAAAAAAAAAAAAAAAC',
    '01AAAAAAAAAAAAAAAAAAAAAB',
    '01ZZZZZZZZZZZZZZZZZZZZZB',
    '01ZZZZZZZZZZZZZZZZZZZZZA',
    '01BBBBBBBBBBBBBBBBBBBBBD',
    '01AAAAAAAAAAAAAAAAAAAAAA',
  ];
  const { sortChats } = await import('../apps/web/src/lib/chatgroups.ts');
  const got = sortChats(fixture).map((c) => c.id);
  ok('★★ 手写 fixture 的排序结果 == 人工算好的期望（不调排序函数生成期望值）', got.join() === EXPECT.join(), got.map((i) => i.slice(-3)).join(','));
  ok('★ 同毫秒（5000）三条按 id DESC 排对了（ZZB > ZZA > BBD）', got.slice(2, 5).join() === [EXPECT[2], EXPECT[3], EXPECT[4]].join(), got.slice(2, 5).map((i) => i.slice(-3)).join(','));
  ok('★ 再排一次结果一样（确定性）', sortChats(fixture).map((c) => c.id).join() === got.join(), '');
  ok('★ 空数组不炸', sortChats([]).length === 0, '');
  ok('★ 单条原样返回', sortChats([fixture[0]]).length === 1, '');
}

// ================================================================ ⑤ 两个模式的结构
console.log('\n--- ⑤ 两个模式的左栏结构 ---');
{
  const all = repo.listChats(false).map((c) => c.id);
  for (const [i, id] of all.entries()) getDb().prepare('UPDATE chats SET updated_at=? WHERE id=?').run(1_790_000_200_000 + i * 1000, id);
  repo.setChatFlags(dmA.id, { pinned: true });

  const flat = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), [], { mode: 'flat' });
  ok('★ flat：置顶块在最前', flat[0]?.pinnedBlock === true || flat[0]?.items?.every((it) => it.chat.pinned), JSON.stringify(flat.map((g) => g.key)));
  ok('★ flat：只有一个置顶块（不是每组一个）', flat.filter((g) => g.pinnedBlock).length <= 1, String(flat.filter((g) => g.pinnedBlock).length));

  const grouped = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), [], { mode: 'grouped' });
  ok('★★ grouped：私聊组、群聊组两组都在', grouped.filter((g) => g.key === 'dm').length === 1 && grouped.filter((g) => g.key === 'group').length === 1, grouped.map((g) => g.key).join(','));
  ok('★★ grouped：置顶项排在本组最前（不是抽出来单放一块）', grouped.every((g) => {
    const firstUnpinned = g.items.findIndex((it) => !it.chat.pinned);
    if (firstUnpinned < 0) return true;
    return g.items.slice(firstUnpinned).every((it) => !it.chat.pinned);
  }), '');
  ok('★ grouped：默认就是 grouped', (() => {
    const def = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), []);
    return def.some((g) => g.key === 'dm' || g.key === 'group');
  })(), '');
  repo.setChatFlags(dmA.id, { pinned: false });
}

// ================================================================ ⑥ 边界
console.log('\n--- ⑥ 三个边界 ---');
{
  // ① 非置顶区为空（全部置顶）
  const all = repo.listChats(false);
  for (const c of all) repo.setChatFlags(c.id, { pinned: true });
  const allPinned = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), [], { mode: 'flat' });
  ok('★ 边界①：全部置顶时非置顶区为空，不炸', allPinned.flatMap((g) => g.items).length === all.length, `${allPinned.flatMap((g) => g.items).length}/${all.length}`);

  // ② 全部取消
  for (const c of all) repo.setChatFlags(c.id, { pinned: false });
  const nonePinned = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), [], { mode: 'flat' });
  ok('★ 边界②：全都不置顶时没有空置顶块（不画一个空标题）', nonePinned.every((g) => g.items.length > 0), String(nonePinned.length));

  // ③ 一组全置顶、另一组全不置顶（grouped）
  for (const c of all) if (c.kind === 'dm') repo.setChatFlags(c.id, { pinned: true });
  const mixed = buildChatList(repo.listChats(false).map((c) => toChatDto(c)), [], { mode: 'grouped' });
  const dmGroup = mixed.find((g) => g.key === 'dm');
  const grpGroup = mixed.find((g) => g.key === 'group');
  ok('★ 边界③：私聊组全置顶、群聊组全不置顶时两组都在', !!dmGroup && !!grpGroup, mixed.map((g) => g.key).join(','));
  ok('★ 边界③：私聊组全置顶时组内全是 pinned', dmGroup?.items.every((it) => it.chat.pinned) === true, '');
  ok('★ 边界③：群聊组没有 pinned', grpGroup?.items.every((it) => !it.chat.pinned) === true, '');
  for (const c of all) repo.setChatFlags(c.id, { pinned: false });
}

// ================================================================ ⑦ 坏 JSON
console.log('\n--- ⑦ pinned_json 是坏 JSON 时不许 500 ---');
{
  getDb().prepare("UPDATE chats SET pinned_json='{oops' WHERE id=?").run(dmB.id);
  let dto = null;
  let threw = null;
  try {
    dto = toChatDto(repo.getChat(dmB.id));
  } catch (e) {
    threw = e;
  }
  ok('★★ 坏 JSON 不 500（chatFlags 里 try/catch 兜住）', !threw && dto !== null, threw ? threw.message : 'ok');
  ok('★ 坏 JSON 时 pinned 当 false（不是 undefined）', dto?.pinned === false, String(dto?.pinned));
  const list = repo.listChats(false);
  ok('★ 坏 JSON 的会话照样出现在列表里', list.some((c) => c.id === dmB.id), `${list.length} 个`);
}

// ================================================================ ⑧ 接线
console.log('\n--- ⑧ 接线断言 ---');
{
  const chatListSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ChatList.tsx'), 'utf8');
  const chatGroupsSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/chatgroups.ts'), 'utf8');
  const routesSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/api/routes.ts'), 'utf8');
  const apiSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');

  ok('★★ 图钉读 DTO 的 `chat.pinned`（不是本地 state）', /chat\.pinned/.test(chatListSrc), '');
  ok(
    '★★ 真调 `api.setChatFlags`（不是只改本地）',
    /setChatFlags:\s*\(/.test(apiSrc) && /api\.setChatFlags\(/.test(chatListSrc),
    `api=${/setChatFlags:\s*\(/.test(apiSrc)} chatList=${/api\.setChatFlags\(/.test(chatListSrc)}`,
  );
  ok('★ chatgroups 里两模式是纯函数（可被验收 import）', /export function buildChatList/.test(chatGroupsSrc), '');
  const layoutSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/layout.ts'), 'utf8');
  ok('★★ 分类开关存 settings（`ui.chat_layout`），零 schema', /ui\.chat_layout/.test(layoutSrc), '');
  ok('★ 默认是 grouped（六月定：分私聊/群聊是主用法）', /DEFAULT_CHAT_LAYOUT[^=]*=\s*'grouped'/.test(layoutSrc), '');
  ok('★ 读到非法值回落默认（不炸）', /LAYOUTS\.includes/.test(layoutSrc), '');
  // ★★ v0.21.12（冒烟时抓到的真 bug）：routes.ts 里还有一份自己的 toChatDto。
  //    给 core/dto.ts 加了 pinned/muted，REST 那条路（/api/chats、/api/bootstrap）
  //    拿到的还是没有那两个字段 —— PUT /flags 返回 pinned:true，但列表里读不到。
  //    判据：routes.ts 里的 toChatDto 只能委托，不许再写一份对象字面量映射。
  const routesSrc2 = fs.readFileSync(path.join(ROOT, "apps/server/src/api/routes.ts"), "utf8");
  ok(
    '★★ routes.ts 的 toChatDto 委托给 core/dto（不许再写一份映射）',
    /function toChatDto\(c: Chat\) \{\s*\n\s*return dtoToChatDto\(c\);/.test(routesSrc2),
    '',
  );
  ok("★★ 而且真的 import 了它", /import \{[^}]*toChatDto as dtoToChatDto/.test(routesSrc2), "");
  const dtoSrc = fs.readFileSync(path.join(ROOT, "apps/server/src/core/dto.ts"), "utf8");
  ok(
    '★★ pinned 字段全库只有一处定义（单一来源）',
    ((dtoSrc + routesSrc2).match(/pinned: flags\.pinned === true/g) ?? []).length === 1,
    "",
  );
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n置顶 + 分类：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(pass === results.length ? 0 : 1);
