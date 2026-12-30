// v0.15.1 验收 · 记忆写入规矩
//
// 线上实况（2026-11-22）：库里吉米奈记忆 0 条、小克 L3 三个块全空；
// 千问调过 memory_search×5 / insert×4 / rethink，吉米奈和小克**一次都没调过**。
// 工具明明在（五个 memory_* 都在 native schema 里），问题是**系统提示里只教了文件工具怎么用**，
// 一个字没提记忆 —— 会用的靠自觉，不会用的永远空着。
//
// 还有一条：小克那 16 条 `inferred` 里一半是「任务第 1 步是读 29.13 节」这种操作流水，
// 是反思管线把工具日志当洞察写进了长期记忆。
//
// 用法：npx tsx scripts/accept-memory-rules.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { looksLikeProcessResidue } from '../apps/server/src/core/reflect.ts';
import { buildMemoryTools } from '../apps/server/src/core/tools.ts';
import { CORE_LIMIT_DEFAULTS } from '../apps/server/src/core/core-limits.ts';
import { FILE_TOOLS } from '../apps/server/src/core/filetools.ts';
import { WEB_TOOLS } from '../apps/server/src/core/websearch.ts';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'memory-rules-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14834);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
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
      /* not up yet */
    }
    await sleep(200);
  }
  return false;
}
const msgs = (chatId) => api(`/api/chats/${chatId}/messages?limit=100&read=0`).then((r) => r.body.messages ?? []);

fs.rmSync(DATA, { recursive: true, force: true });
console.log('\n=== v0.15.1 验收：记忆写入规矩 + 反思挡残渣 ===\n');

const child = spawn(
  process.execPath,
  [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
  { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

const ag = await api('/api/agents', {
  method: 'POST',
  body: JSON.stringify({ name: '记忆鸟', handle: uniqueHandle('mem'), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
});
const agentId = ag.body.id;
const chat = await api('/api/chats', {
  method: 'POST',
  body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
});
const chatId = chat.body.id;

async function enqueue(scripts) {
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  for (const s of scripts) await api('/api/__mock__/script', { method: 'POST', body: JSON.stringify(s) });
}

// ================================================================ ① 静态段里有记忆规矩
console.log('--- ① 静态段必须教「怎么用记忆」（以前只有文件工具的三条）---');
{
  await enqueue([{ text: '记住了。' }]);
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '你好' }) });
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
    await sleep(150);
  }
  const dbg = await api(`/api/chats/${chatId}/debug`);
  const staticText = String(dbg.body?.lastContext?.staticText ?? '');
  ok('拿得到静态段（还断言真的喂进去了）', staticText.length > 100, `${staticText.length} 字`);
  ok('★★ agent_can_pass=false 时静态段不再提供 [pass]', !/\[pass\]/.test(staticText), '');
  ok('★★ 提到了 memory_insert（什么时候记）', /memory_insert/.test(staticText), '');
  ok('★★ 提到了 memory_search 查重', /memory_search/.test(staticText), '');
  ok('★★ 提到了 L3 的 relation / rules 只有自己能写', /relation/.test(staticText) && /rules/.test(staticText) && /只有你自己能写/.test(staticText), '');
  ok('★★ 删去旧催写句，改为「不复述」防重指引', /memory_rethink/.test(staticText) && !/空着就用/.test(staticText) && /不复述/.test(staticText), '');
  ok('★★ 说了不许记流水账', /流水账/.test(staticText), '');
  /**
   * ★★ 2026-11-26（六月拍板「先只量 memory + rules」）：**尺子换了对象**。
   *
   *   旧断言：`staticText.length < 1200` —— 量的是**整段静态段**，
   *     里面包着 identity（用户写的人设）、profile（用户简介）、
   *     core（L3 核心块，自己就有 800/2500/1500 上限）、stickers（2KB 预算）。
   *     拿 1200 去框用户内容，等于**量错对象**。
   *
   *   实证：这条断言用极简人设（`测试用。`）量出 1006 字，永远绿；
   *     而真实群里小克的 staticText 是 1662 字 —— 它从来没红过，也永远红不了。
   *     2026-11-25 想加一行 35 字提示词，1186 → 1221 就把这条无关断言压红。
   *
   *   新断言：只量**骨架段**（memory + rules，系统写的提示词），硬顶 900 字。
   *     这才是「我们写的提示词有没有膨胀」的正确问题。
   */
  const skel = dbg.body?.lastContext?.skeletonChars;
  ok(
    '★★ 骨架段（memory + rules）没超顶（< 1280 字）',
    typeof skel === 'number' && skel < 1280 && skel > 0,
    `骨架段 ${skel} 字 / 硬顶 1280 / 整段 staticText ${staticText.length} 字`,
  );
  ok(
    '★ 而且没被截断（skeletonDropped = 0）',
    dbg.body?.lastContext?.skeletonDropped === 0,
    String(dbg.body?.lastContext?.skeletonDropped),
  );
  ok(
    '★ 整段 staticText 本身不设上限（会被用户人设顶高，这是正常的）',
    staticText.length >= skel,
    `staticText ${staticText.length} ≥ 骨架段 ${skel}`,
  );

  /**
   * ★ v0.16.1：记忆规矩要**独立成段、而且排在说话约束前面**。
   *   之前它埋在「## 说话约束」的清单中间，模型读到那儿时在想措辞、不是「要不要记」。
   *   实测同一份 prompt：千问/吉米奈顺手记、小克一个都没调。
   */
  const headAt = staticText.indexOf('## 你的长期记忆');
  const rulesAt = staticText.indexOf('## 说话约束');
  ok('★★ 记忆是独立一段（## 你的长期记忆）', headAt >= 0, headAt >= 0 ? `位置 ${headAt}` : '没找到');
  ok('★★ 而且排在 ## 说话约束 之前（往前挪了）', headAt >= 0 && rulesAt > headAt, `memory@${headAt} vs rules@${rulesAt}`);
  if (headAt >= 0) {
    const section = staticText.slice(headAt, rulesAt > headAt ? rulesAt : headAt + 600);
    ok('三条规矩都在这一段里', /memory_insert/.test(section) && /memory_rethink/.test(section) && /流水账/.test(section), '');
    /**
     * ★★ 2026-12-07（吐槽区 4 人一致）：原来那句「只记以后还用得上的判断」把闲聊和梗全误伤了，
     *   而 `memory_insert` 的工具说明又写「闲聊、梗都可以记」—— 两边打架，模型只会缩爪子。
     *   改成白名单 + 黑名单：只拦干活流水账，不拦活人日常；梗要带主语（不然三个月后检索出来等于没记）。
     */
    ok(
      '★★ 记忆规矩是「该记 / 别记」两张清单（不再靠自我审查）',
      /该记/.test(section) && /别记/.test(section),
      section.slice(0, 60),
    );
    ok('★★ 梗要求带主语（「谁 + 什么事」）', /谁 \+ 什么事/.test(section), '');
    /**
     * ★★ 2026-12-07（六月）：这份提示词是**要发给别人用的**，里面不能出现项目作者的主子/昵称。
     *   第一版把「六月信奉关我屁事哲学」当例子写了进去，被当场拦下。
     */
    ok(
      '★★ 系统提示里没有「六月 / 老大 / 大肥鱼」这类私有称呼',
      !/六月|老大|大肥鱼/.test(staticText),
      staticText.match(/六月|老大|大肥鱼/)?.[0] ?? '',
    );
    ok('（阴性）旧口径「只记以后还用得上的判断」已经删掉', !/只记以后还用得上/.test(section), '');
    ok('（阴性）这一段里没有混进文件规矩', !/自.己的工作区|write_file/.test(section), section.slice(0, 40));
    ok(
      '★★ v1.22.5 冲突裁决与防震荡/禁复述规则完整（以新为准 / 事实边界 / 说话约束 / 防误删）',
      section.includes('以新为准') &&
        section.includes('仅认用户原话与工具实测') &&
        section.includes('未核实') &&
        section.includes('说话约束') &&
        section.includes('没实质变化') &&
        section.includes('保留未变条目'),
      section.slice(-120),
    );
  }
}

// ================================================================ ② L3 空着 → 能写进去
console.log('\n--- ② 空着的 L3 块写得进去（工具不是摆设）---');
{
  const before = await api(`/api/agents/${agentId}/memories/core`);
  const blocks = before.body?.blocks ?? [];
  // ★ persona 是用户建的（建 agent 时就有），这里只看 agent 自己的两块
  const ownBlocks = blocks.filter((b) => b.block === 'relation' || b.block === 'rules');
  const emptyBefore = ownBlocks.length === 2 && ownBlocks.every((b) => !String(b.text ?? '').trim());
  ok('新建 agent 的 relation / rules 一开始是空的（这就是吉米奈/小克的现状）', emptyBefore, JSON.stringify(blocks.map((b) => [b.block, String(b.text ?? '').length])).slice(0, 140));
  ok('两个 L3 核心块都在（relation / rules，不含 persona）', blocks.length === 2 && !blocks.some((b) => b.block === 'persona'), `${blocks.length} 块`);

  // 走 agent 自己的路：memory_rethink（这才是「L3 空着就写一版」那条提示对应的工具）
  await enqueue([
    { toolCall: { name: 'memory_rethink', args: { block: 'relation', full_text: '老大喜欢直接说结论，别绕。' } }, text: '我记一下我们的相处方式。' },
    { text: '记好了。' },
  ]);
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '以后说话直接点' }) });
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming') && list.some((m) => m.roundToken === r.body.roundToken && m.senderKind === 'agent')) break;
    await sleep(150);
  }
  const after = await api(`/api/agents/${agentId}/memories/core`);
  const rel = (after.body?.blocks ?? []).find((b) => b.block === 'relation');
  ok('★ memory_rethink 真把 relation 写进去了', String(rel?.text ?? '').includes('直接说结论'), String(rel?.text ?? '').slice(0, 40));
  ok('写进去的是整块内容（不是增量拼接）', String(rel?.text ?? '').trim().length > 0 && !String(rel?.text ?? '').includes('undefined'), String(rel?.text ?? '').slice(0, 50));
}

// ================================================================ ③ 残渣过滤器（纯函数）
console.log('\n--- ③ 过程残渣判据（纯函数，能失败才算断言）---');
{
  ok('挡：提到工具名 read_file', looksLikeProcessResidue('助手通过 read_file 读完了 07 文档'), '');
  ok('挡：任务第 1 步是读 spec', looksLikeProcessResidue('任务第 1 步是读 29.13 节的设计稿'), '');
  ok('挡：读了某个 md', looksLikeProcessResidue('读了 design/spec/07-文件与共享区.md 的前 489 行'), '');
  ok('不挡：关于人的偏好', !looksLikeProcessResidue('老大喜欢先看结论，讨厌客套'), '');
  ok('不挡：关系与约定', !looksLikeProcessResidue('我们说好了：改完代码必须先 build 再重启'), '');
  ok('不挡：自己定的规矩', !looksLikeProcessResidue('我给自己定：不确定的事实先说不知道'), '');
}

// ================================================================ ④ 反思：残渣不写库，好洞察照写
console.log('\n--- ④ 反思产出里混着残渣 → 只写好那条 ---');
{
  // 先凑够 ≥4 条消息（反思的水位线门槛）
  for (const t of ['第一句', '第二句']) {
    await enqueue([{ text: `回：${t}` }]);
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: t }) });
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      const list = await msgs(chatId);
      if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
      await sleep(150);
    }
  }
  const memBefore = await api(`/api/agents/${agentId}/memories?tier=archival`);
  const countBefore = (memBefore.body?.memories ?? []).length;

  const reflectPayload = {
    questions: ['他喜欢什么', '过程'],
    insights: [
      { text: '任务第 1 步是读 a.md，第 2 步是写 b.md', because: [1], importance: 0.4 },
      { text: '老大说话短，喜欢先听结论', because: [1, 2], importance: 0.8 },
    ],
  };
  await enqueue([{ text: JSON.stringify(reflectPayload) }]);
  const ref = await api(`/api/chats/${chatId}/reflect`, { method: 'POST', body: '{}' });
  ok('反思跑完了', ref.status === 200 && ref.body?.ok === true, JSON.stringify(ref.body).slice(0, 120));
  ok('★★ 挡下 1 条残渣（filtered=1）', ref.body?.filtered === 1, String(ref.body?.filtered ?? '（没有这个字段）'));
  ok('★★ 好洞察照写（written=1）', ref.body?.written === 1, String(ref.body?.written ?? ''));
  ok('计入账本的只有 1 条', /写入 1 条/.test(String(JSON.stringify(ref.body ?? {}))) || ref.body?.written === 1, '');

  const memAfter = await api(`/api/agents/${agentId}/memories?tier=archival`);
  const items = memAfter.body?.memories ?? [];
  ok('库里的条数只多了 1', items.length === countBefore + 1, `${countBefore} → ${items.length}`);
  ok('★★ 库里没有那条「任务第 1 步」', !items.some((m) => /任务第 1 步/.test(String(m.text ?? ''))), '');
  ok('库里有那条真洞察', items.some((m) => /先听结论/.test(String(m.text ?? ''))), '');
}

// ================================================================ ⑤ 「记得的」和「忘掉的」要分清
console.log('\n--- ⑤ 已遗忘（软删）单独计数 —— 「57 条 / 抽屉 5 条」不该看着像丢数据 ---');
{
  const before = await api(`/api/agents/${agentId}/memories?tier=archival`);
  const liveBefore = (before.body?.memories ?? []).length;
  const forgottenBefore = before.body?.forgotten ?? 0;
  ok('接口带 forgotten 字段（没有也说得过去，但现在必须有）', typeof before.body?.forgotten === 'number', String(before.body?.forgotten ?? '缺失'));
  ok('开始时没有已遗忘的', forgottenBefore === 0, String(forgottenBefore));

  const items = before.body?.memories ?? [];
  const victim = items[items.length - 1];
  if (victim) {
    const del = await api(`/api/memories/${victim.id}`, { method: 'DELETE' });
    ok('遗忘一条（DELETE /api/memories/:id）', del.status === 200, `status=${del.status}`);
    const after = await api(`/api/agents/${agentId}/memories?tier=archival`);
    ok('★★ 列表少一条', (after.body?.memories ?? []).length === liveBefore - 1, `${liveBefore} → ${(after.body?.memories ?? []).length}`);
    ok('★★ forgotten 涨一（软删不是消失）', (after.body?.forgotten ?? 0) === forgottenBefore + 1, `${forgottenBefore} → ${after.body?.forgotten}`);
    ok('（阴性）那条确实不在列表里了', !(after.body?.memories ?? []).some((m) => m.id === victim.id), '');
  }
  // ★ v0.21.9：记忆从「抽屉浮层」改成「右侧栏级 1」的一页，文件是 MemoryBody.tsx
  const drawer = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/MemoryBody.tsx'), 'utf8');
  ok('接线：记忆正文真的读了 forgotten 并显示', /forgotten/.test(drawer) && /已遗忘/.test(drawer), '');
}

// ================================================================ ⑥ 禁止 pass：硬回也只折叠 + 留痕
console.log('\n--- ⑥ agent_can_pass=false：模型硬回 [pass] 的处理 ---');
{
  await enqueue([{ text: '[pass]' }]);
  const r = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `@${ag.body.handle} 这句你总得回吧` }) });
  /**
   * ★ pass 消息默认被 `visibleMessages` 排掉（L1/时间线都不该显示它），
   *   所以这里直接读库里的 pass 行来验 `pass_forced` 痕，而不是从 /messages 里找。
   */
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  let passBody = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const row = db.prepare("SELECT body_json FROM messages WHERE round_token = ? AND kind = 'pass' ORDER BY seq DESC LIMIT 1").get(r.body.roundToken);
    if (row?.body_json) {
      passBody = JSON.parse(row.body_json);
      break;
    }
    await sleep(200);
  }
  db.close();
  ok('硬回 [pass] 仍按 pass 折叠（字面量不露给用户）', passBody?.turn_outcome === 'pass', JSON.stringify(passBody ?? {}).slice(0, 140));
  ok('★ 而且留了 pass_forced 痕（能解释为什么还是没说话）', passBody?.pass_forced === true, String(passBody?.pass_forced));
}

// ================================================================ ⑦ 群聊机制两句（v1.7.4）
console.log('\n--- ⑦ 群聊机制两句：只进群聊、而且没顶穿 ---');
{
  /**
   * ★★ v1.7.4：猫猫 / 小嘎在「吐槽区」各提 3 条，合并成两句塞进 `## 说话约束` ——
   *   治的是「按机制误推断别人」（没抽中当掉线 / 按到达顺序猜谁装死 / 把话拆到下一轮）。
   *   两句合计 98 字 + 2 个换行；硬顶从 900 抬到 1280（实测 1024 会当场截掉这两句）。
   *   ★ 只在群聊出现：私聊没有抽签、没有续轮，这两句在私聊里是噪音。
   */
  const dmDbg = await api(`/api/chats/${chatId}/debug`);
  const dmText = String(dmDbg.body?.lastContext?.staticText ?? '');
  ok('★ 私聊里不出现这两句（阴性）', !dmText.includes('别人没出声') && !dmText.includes('聊完收口'), '');

  const gchat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '记忆规矩群聊探针',
      members: [agentId],
      rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_seconds: 0 },
    }),
  });
  const gid = gchat.body.id;
  await enqueue([{ text: '收到。' }]);
  await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '你好' }) });
  const gt0 = Date.now();
  while (Date.now() - gt0 < 15000) {
    const list = await msgs(gid);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
    await sleep(150);
  }
  const gdbg = await api(`/api/chats/${gid}/debug`);
  const gText = String(gdbg.body?.lastContext?.staticText ?? '');
  const gSkel = gdbg.body?.lastContext?.skeletonChars;
  ok(
    '★★ 群聊里两句都在（掉线 / 收口）',
    gText.includes('别人没出声不代表掉线') && gText.includes('一轮把话说完'),
    `len=${gText.length}`,
  );
  ok(
    '★★ 群聊骨架段落在 800~1280 之间（真加了、没顶穿）',
    typeof gSkel === 'number' && gSkel > 800 && gSkel < 1280,
    `群聊骨架段 ${gSkel} 字 / 硬顶 1280`,
  );
  ok('★ 群聊骨架段没被截断（skeletonDropped = 0）', gdbg.body?.lastContext?.skeletonDropped === 0, String(gdbg.body?.lastContext?.skeletonDropped));
  await api(`/api/chats/${gid}`, { method: 'DELETE' });
}

// ================================================================ v1.9.1：成员段独立
console.log('--- v1.9.1 成员名单独立成段 ---');
{
  const roster = [];
  for (let i = 0; i < 8; i++) {
    const a = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: `名单${i}号`, handle: uniqueHandle(`r${i}`), persona: '测试用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });
    roster.push({ id: a.body.id, name: `名单${i}号`, handle: a.body.handle });
  }
  const g = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'group', title: '名单群', members: roster.map((r) => r.id), rules: { speak_policy: 'pooled', pool_size: 8, max_speakers_per_round: 8, gate_mode: 'off', agent_can_pass: false, auto_continue: false } }),
  });
  const gid = g.body.id;
  await enqueue([{ text: '收到。' }, { text: '收到。' }, { text: '收到。' }]);
  const sendRes = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text: '点名一下' }) });
  const rt = sendRes.body?.roundToken;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const list = await msgs(gid);
    const mine = list.filter((m) => m.roundToken === rt && m.senderKind === 'agent' && m.status === 'done');
    if (mine.length > 0) break;
    await sleep(150);
  }
  const dbg = await api(`/api/chats/${gid}/debug`);
  const gText = String(dbg.body?.lastContext?.staticText ?? '');
  const others = roster.filter((r) => gText.includes(r.name));
  ok('★ 8 人群里其他 7 位成员都在静态段里', others.length >= 7, `${others.length}/8 个名字命中`);
  ok('★ 成员独立成段（有「## 成员」）', gText.includes('## 成员'), '');
  ok('★ 成员不再拼在 rules 行里（旧写法「成员：我（」已消失）', !gText.includes('成员：我（'), '');
  ok('★ 8 人群骨架段没被截（skeletonDropped = 0）', dbg.body?.lastContext?.skeletonDropped === 0, String(dbg.body?.lastContext?.skeletonDropped));
  ok('★ 私聊没有成员段', !(await api(`/api/chats/${chatId}/debug`)).body?.lastContext?.staticText?.includes?.('## 成员'), '');
  await api(`/api/chats/${gid}`, { method: 'DELETE' });
}

// ================================================================ ⑧ v1.22.5：D2=A 禁记忆 / 极端长名群聊骨架 / 21 基础工具字数
console.log('\n--- ⑧ v1.22.5 D2=A 禁记忆 + 极端长名群聊骨架 + 21 基础工具字数 ---');
{
  // 8.1 D2=A：agent 显式禁用记忆（memory_policy.enabled === false）时跳过 memoryRules 与 <memory_blocks>
  const patchOff = await api(`/api/agents/${agentId}`, {
    method: 'PUT',
    body: JSON.stringify({ memory_policy: { enabled: false } }),
  });
  ok('PUT agent 禁用记忆成功', patchOff.status === 200, `status=${patchOff.status}`);
  await enqueue([{ text: '收到（禁记忆）。' }]);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '禁记忆探针' }) });
  const tOff = Date.now();
  while (Date.now() - tOff < 15000) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
    await sleep(150);
  }
  const dbgOff = await api(`/api/chats/${chatId}/debug`);
  const textOff = String(dbgOff.body?.lastContext?.staticText ?? '');
  ok(
    '★★ D2=A：memory_policy.enabled=false 时静态段不含 ## 你的长期记忆 且不含 <memory_blocks>',
    !textOff.includes('## 你的长期记忆') && !textOff.includes('<memory_blocks>'),
    `hasRules=${textOff.includes('## 你的长期记忆')}, hasBlocks=${textOff.includes('<memory_blocks>')}`,
  );

  // 恢复启用后两者正常恢复出现（agentId 在 ② 中已写入 relation，因此 <memory_blocks> 非空）
  const patchOn = await api(`/api/agents/${agentId}`, {
    method: 'PUT',
    body: JSON.stringify({ memory_policy: { enabled: true } }),
  });
  ok('PUT agent 恢复启用记忆成功', patchOn.status === 200, `status=${patchOn.status}`);
  await enqueue([{ text: '收到（恢复记忆）。' }]);
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '恢复记忆探针' }) });
  const tOn = Date.now();
  while (Date.now() - tOn < 15000) {
    const list = await msgs(chatId);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
    await sleep(150);
  }
  const dbgOn = await api(`/api/chats/${chatId}/debug`);
  const textOn = String(dbgOn.body?.lastContext?.staticText ?? '');
  ok(
    '★★ D2=A：恢复启用后静态段重新包含 ## 你的长期记忆 与 <memory_blocks>',
    textOn.includes('## 你的长期记忆') && textOn.includes('<memory_blocks>'),
    `hasRules=${textOn.includes('## 你的长期记忆')}, hasBlocks=${textOn.includes('<memory_blocks>')}`,
  );

  // 8.2 极端长名群聊（20 字节上限用户昵称 + 25 字 handle + 29 字发布名、allowPass=true）
  const origProfile = await api('/api/user-profile');
  const origName = origProfile.body?.profile?.name ?? '用户';
  const longUserName = 'LongUserName12345678'; // 20 字节（NAME_MAX_BYTES 硬顶）
  const longHandle = 'extreme_long_handle_12345'; // 25 字
  const longPubName = 'extreme_publish_dir_name_1234'; // 29 字
  const putProf = await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: longUserName }) });
  ok('PUT 极长用户昵称成功（20 字节上限）', putProf.status === 200, `status=${putProf.status}`);
  const longAg = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '极端长名探针',
      handle: longHandle,
      persona: '测试用。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  const longAgId = longAg.body.id;
  {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'app.db'));
    const row = db.prepare("SELECT value_plain FROM settings WHERE key = 'files.publish_dirs'").get();
    const map = row?.value_plain ? JSON.parse(row.value_plain) : {};
    map[longAgId] = longPubName;
    db.prepare(
      "INSERT INTO settings (key, value_plain, value_enc) VALUES ('files.publish_dirs', ?, NULL) ON CONFLICT(key) DO UPDATE SET value_plain = excluded.value_plain",
    ).run(JSON.stringify(map));
    db.close();
  }
  const longGroup = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '极端长名群聊探针',
      members: [longAgId],
      rules: { speak_policy: 'pooled', pool_size: 1, gate_mode: 'off', agent_can_pass: true, auto_continue: false, cooldown_seconds: 0 },
    }),
  });
  const longGid = longGroup.body.id;
  await enqueue([{ text: '收到。' }]);
  await api(`/api/chats/${longGid}/messages`, { method: 'POST', body: JSON.stringify({ text: '极端骨架探针' }) });
  const tLong = Date.now();
  while (Date.now() - tLong < 15000) {
    const list = await msgs(longGid);
    if (!list.some((m) => m.status === 'queued' || m.status === 'streaming')) break;
    await sleep(150);
  }
  const longDbg = await api(`/api/chats/${longGid}/debug`);
  const longText = String(longDbg.body?.lastContext?.staticText ?? '');
  const longSkel = longDbg.body?.lastContext?.skeletonChars;
  const longDropped = longDbg.body?.lastContext?.skeletonDropped;
  ok(
    '★★ 极端长名群聊输入生效（20 字节昵称 + 25 字 handle + 29 字发布名 + [pass]）',
    longUserName.length === 20 &&
      longHandle.length === 25 &&
      longPubName.length === 29 &&
      longText.includes(longUserName) &&
      longText.includes(`@${longHandle}`) &&
      longText.includes(`shared/agents/${longPubName}/`) &&
      longText.includes('[pass]'),
    `len=${longUserName.length}/${longHandle.length}/${longPubName.length}, u=${longText.includes(longUserName)}, h=${longText.includes(`@${longHandle}`)}, p=${longText.includes(`shared/agents/${longPubName}/`)}, pass=${longText.includes('[pass]')}`,
  );
  ok(
    '★★ 极端长名群聊最坏骨架 <= 1220 且 < 1280 且 skeletonDropped === 0',
    typeof longSkel === 'number' && longSkel <= 1220 && longSkel < 1280 && longDropped === 0,
    `skeletonChars=${longSkel}, skeletonDropped=${longDropped}`,
  );
  await api(`/api/chats/${longGid}`, { method: 'DELETE' });
  await api('/api/user-profile', { method: 'PUT', body: JSON.stringify({ name: origName }) });

  // 8.3 21 基础工具总字数（buildMemoryTools(CORE_LIMIT_DEFAULTS) + FILE_TOOLS + WEB_TOOLS 的 desc + params）< 2600
  const baseTools = [...buildMemoryTools(CORE_LIMIT_DEFAULTS), ...FILE_TOOLS, ...WEB_TOOLS];
  let baseToolChars = 0;
  for (const t of baseTools) {
    baseToolChars += (t.description ?? '').length;
    const props = t.parameters?.properties ?? {};
    for (const p of Object.values(props)) {
      if (p && typeof p === 'object' && typeof p.description === 'string') {
        baseToolChars += p.description.length;
      }
    }
  }
  ok(
    '★★ 21 基础工具总字数（desc + params）< 2600',
    baseTools.length === 21 && baseToolChars < 2600,
    `count=${baseTools.length}, chars=${baseToolChars}`,
  );
}

// ================================================================ 收尾
child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n记忆规矩：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
