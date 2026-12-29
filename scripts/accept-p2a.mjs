// P2a 验收：记忆三层 + 双路检索 + persona 只读 + 回滚 + §8.5 三步用例
// 用法：node scripts/accept-p2a.mjs
//
// Created by Zhili
// Executive Produced by June


// ★ v0.11：不再打 live 的 2333 —— 那会让测试数据写进你正在用的库
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'p2a-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14663);
const BASE = `http://127.0.0.1:${PORT}`;

/** 起一个独立进程 + 独立数据目录（跟 accept-interactions 那套一模一样） */
function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch {
      /* 还没起来 */
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return null;
}

function cleanupData() {
  if (process.argv.includes('--keep')) {
    console.log(`现场留在 ${DATA}`);
    return;
  }
  try {
    if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const PASS = 'podchat-smoke';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function main() {
  const srv = startServer();
  console.log(`\n=== P2a 验收 @ ${BASE} ===\n`);
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    cleanupData();
    process.exit(1);
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASS }) });

  const agents = (await api('/api/agents')).body;
  const agent = agents[0];
  ok('取到 agent', !!agent, agent?.name);

  // 1) L3 core 两块（★ v0.11：`user` 块删了；★ v1.20.2：`persona` 剥离回归 Agent 人设字段）
  const core = await api(`/api/agents/${agent.id}/memories/core`);
  const blocks = core.body.blocks ?? [];
  const names = blocks.map((b) => b.block).join(',');
  ok('core 两块存在（relation/rules，不含 persona）', blocks.length === 2 && !blocks.some((b) => b.block === 'persona'), names);
  ok('★ `user` 块已删（v0.11：职责并进用户资料卡 + L2 archival）', !blocks.some((b) => b.block === 'user'), names);
  ok('L3 核心块均归属 agent 可写', blocks.every((b) => b.owner === 'agent'), blocks.map((b) => `${b.block}:${b.owner}`).join(','));
  ok('每个块都有 chars_limit', blocks.every((b) => typeof b.limit === 'number'), JSON.stringify(blocks.map((b) => b.limit)));
  ok(
    '★ 上限按新口径分配（relation 2500 / rules 1500，不含 persona）',
    !blocks.some((b) => b.block === 'persona') &&
      blocks.find((b) => b.block === 'relation')?.limit === 2500 &&
      blocks.find((b) => b.block === 'rules')?.limit === 1500,
    JSON.stringify(Object.fromEntries(blocks.map((b) => [b.block, b.limit]))),
  );

  /**
   * ★★ v0.14.4：persona 的 800 字上限以前只有 `writeCoreBlock` 拦，
   *   创建/编辑 agent 和 core/persona 两条路都能写超 —— 写进去之后 prompt 用全文、
   *   抽屉只显示前 800，一编辑保存就把尾巴切掉。这里把两个口都钉住。
   */
  const longPersona = '人'.repeat(801);
  const editLong = await api(`/api/agents/${agent.id}`, { method: 'PUT', body: JSON.stringify({ persona: longPersona }) });
  ok('★★ 编辑 agent 时人设 801 字被拒（400）', editLong.status === 400, `status=${editLong.status} ${JSON.stringify(editLong.body).slice(0, 60)}`);
  const coreLong = await api(`/api/agents/${agent.id}/memories/core/persona`, { method: 'PUT', body: JSON.stringify({ text: longPersona }) });
  ok('★★ core/persona 路径已退场返 400（v1.20.2 归属 PUT /api/agents/:id）', coreLong.status === 400, `status=${coreLong.status} ${JSON.stringify(coreLong.body).slice(0, 60)}`);
  const relationOver = await api(`/api/agents/${agent.id}/memories/core/relation`, { method: 'PUT', body: JSON.stringify({ text: '关'.repeat(2501) }) });
  ok('★ relation 超 2500 字被拒（400）', relationOver.status === 400, `status=${relationOver.status}`);
  const relationFull = await api(`/api/agents/${agent.id}/memories/core/relation`, { method: 'PUT', body: JSON.stringify({ text: '关'.repeat(2500) }) });
  ok('★ relation 恰好 2500 字能写（上限不是摆设）', relationFull.status === 200, `status=${relationFull.status}`);

  // 2) 用户改 core（★ v0.11：拿 relation 块验写入/版本/回滚，user 块没了）
  const w1 = await api(`/api/agents/${agent.id}/memories/core/relation`, {
    method: 'PUT',
    body: JSON.stringify({ text: `我们之间的约定：写东西别用四字成语收尾（第 ${Date.now() % 100000} 次验收）` }),
  });
  ok('用户能写 core.relation 块', w1.status === 200, JSON.stringify(w1.body).slice(0, 80));

  // 3) 再改一次 → 应留下版本 → 回滚
  const w2 = await api(`/api/agents/${agent.id}/memories/core/relation`, {
    method: 'PUT',
    body: JSON.stringify({ text: '我们之间的约定：写东西别用四字成语收尾。' }),
  });
  ok('第二次写覆盖', w2.status === 200);
  const hist = await api(`/api/agents/${agent.id}/memories/core/relation/history`);
  ok('留下 diff 版本', (hist.body.history ?? []).length >= 1, `versions=${(hist.body.history ?? []).length}`);
  const rb = await api(`/api/agents/${agent.id}/memories/core/relation/rollback`, { method: 'POST', body: '{}' });
  ok('能回滚到上一版', rb.status === 200 && String(rb.body.text ?? '').includes('四字成语'), JSON.stringify(rb.body).slice(0, 80));

  /**
   * ★ v0.11：**`user` 块现在写不了了 —— 这是对的，要断言它被拒**。
   *
   *   删掉一块之后最容易出的问题是「接口还在、接受了写入、但读的时候没人管」——
   *   那会变成一种新的静默失败：用户以为记进去了，agent 从来没看见。
   */
  const wUser = await api(`/api/agents/${agent.id}/memories/core/user`, { method: 'PUT', body: JSON.stringify({ text: '这条应该写不进去' }) });
  ok('★★ 写 core.user 被拒（400，不能静默接受）', wUser.status === 400, `status=${wUser.status} ${JSON.stringify(wUser.body).slice(0, 60)}`);

  // 4) ★ persona 只读：agent 不可改写（v0.13.5 补齐「只读」的另一半）
  const { writeCoreBlock } = await import('../apps/server/src/core/memory.ts').catch(() => ({ writeCoreBlock: null }));
  // 直接打 API 模拟「agent 身份」不可行（API 是用户身份），所以走单测式的服务端逻辑验证
  // 这里改用 reflect/tools 路径验证：memory_rethink persona 必须被拒
  const { runMemoryTool, MEMORY_TOOLS } = await import('../apps/server/src/core/tools.ts').catch(() => ({ runMemoryTool: null, MEMORY_TOOLS: null }));
  if (runMemoryTool) {
    const out = runMemoryTool('memory_rethink', { block: 'persona', full_text: '我是另一个完全不同的人' }, { agent, chatId: 'x', sessionId: 'x' });
    ok('★ agent 改不动 persona（护栏生效）', out.ok === false && String(out.result?.error ?? '').includes('persona'), String(out.result?.error ?? out.brief));
  } else {
    ok('★ agent 改不动 persona（护栏生效）', false, '无法加载 tools.ts（tsx 才能 import .ts）');
  }

  /**
   * ★★ v0.13.5（RISK-ASSERTIONS 的 P1 #18）：「agent 改不了人设」以前只有**一条**工具路径断言。
   *   那验的是 `memory_rethink` 这个工具，不是**不变量本身**。补三件：
   *     ① 闸在**写入函数**上（任何未来新增的工具都得走 `writeCoreBlock`）
   *     ② 工具 schema 里连 `persona` 这个选项都没有（模型提不出来）
   *     ③ 被拒之后库里**真的没变**（不是只返回了错误）
   */
  const beforeAgents = await api('/api/agents');
  const beforePersona = String((beforeAgents.body ?? []).find((a) => a.id === agent.id)?.persona ?? '');
  if (writeCoreBlock) {
    const direct = writeCoreBlock(agent.id, 'persona', '我是另一个完全不同的人（直接打函数）', { by: 'agent' });
    ok('★★ 闸在写入函数上：`writeCoreBlock(by:agent)` 改 persona 也被拒', direct.ok === false && String(direct.error ?? '').includes('persona'), String(direct.error ?? ''));
  } else {
    ok('★★ 闸在写入函数上：`writeCoreBlock(by:agent)` 改 persona 也被拒', false, '无法加载 memory.ts');
  }
  if (MEMORY_TOOLS) {
    const rethink = MEMORY_TOOLS.find((t) => t.name === 'memory_rethink');
    const enumBlocks = rethink?.parameters?.properties?.block?.enum ?? [];
    ok('★★ 工具 schema 里块枚举**没有** persona（模型连提都提不出来）', Array.isArray(enumBlocks) && !enumBlocks.includes('persona') && enumBlocks.includes('relation'), JSON.stringify(enumBlocks));
    /**
     * ★ 判据用「**参数里有 block 的才是能写 core 块的**」——
     *   第一版按名字/描述匹配 core，把 `memory_search` 也算了进去（它的描述里也写着 L3 core，
     *   但它是**读**）。参数形状比文案可靠。
     */
    const coreWriters = MEMORY_TOOLS.filter((t) => !!t.parameters?.properties?.block);
    ok('★ 能写 core 块的工具只有 memory_rethink 一个', coreWriters.length === 1 && coreWriters[0].name === 'memory_rethink', coreWriters.map((t) => t.name).join(','));
  } else {
    ok('★★ 工具 schema 里块枚举没有 persona', false, '无法加载 tools.ts');
    ok('★ 能写 core 块的工具只有 memory_rethink 一个', false, '');
  }
  const afterAgents = await api('/api/agents');
  const afterPersona = String((afterAgents.body ?? []).find((a) => a.id === agent.id)?.persona ?? '');
  ok('★★ 两次被拒之后 persona 真的没变（不是「报错但写了」）', afterPersona === beforePersona && afterPersona.length > 0, `${beforePersona.length} → ${afterPersona.length} 字`);

  // ★ 另一半：用户改得动（v1.20.2 起经 PUT /api/agents/:id 更新人设）
  const userPersona = `${beforePersona.slice(0, 20)}（v0.13.5 验收改过一次 ${Date.now() % 10000}）`;
  const wPersona = await api(`/api/agents/${agent.id}`, { method: 'PUT', body: JSON.stringify({ persona: userPersona }) });
  ok('★★ 用户改 persona：PUT /api/agents/:id 接口 200', wPersona.status === 200, `status=${wPersona.status}`);
  const agentsAfterUser = await api('/api/agents');
  ok('★★ 而且真的读得回来（不是写进了没人读的表）', String((agentsAfterUser.body ?? []).find((a) => a.id === agent.id)?.persona ?? '') === userPersona, '');

  // 5) 写入记忆 + 双路检索
  //    ★ 以前这里靠「原文 + 第 N 号测试样本」后缀来绕过查重 —— 2026-11-20 加了含入率判重之后
  //      这招失效了（加尾巴的重复会被正确拦住，这是对的）。现在改成用**真的不同**的内容。
  const stamp = Date.now() % 100000;
  const uniqueText = `老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾（版本 ${stamp}，另外还提了标点的事）`;
  const brandNew = `老大 11-20 凌晨说：验收脚本用这句话测试写入路径（随机标记 ${stamp}）`;
  // ★ v0.11：判重/检索用例改成先用 HTTP 把语料写进去 ——
  //   以前靠 import tools.ts 走 runMemoryTool，但那是 .ts，只有 tsx 能加载。
  //   这一套在 accept-all 里是 `tsx: true` 跑的，所以还能用；但如果哪天改成 node 直跑，
  //   这里会静默变成「一条语料都没有的检索测试」（阴性用例还会绿）。
  //   先把语料用 API 铺好，runMemoryTool 那条路只用来验「工具自己的判重语义」。
  const seed = await api(`/api/agents/${agent.id}/memories`, {
    method: 'POST',
    body: JSON.stringify({ text: '老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾', tags: ['说话风格'] }),
  });
  ok('用 API 铺一条检索语料（不依赖 tsx）', seed.status === 200, JSON.stringify(seed.body).slice(0, 70));

  if (runMemoryTool) {
    // ★ v0.5.3：判重是四档，不再是「重复就跳过」。
    //   「加尾巴」判 extension（并进旧条），完全一样判 duplicate（记账），
    //   改日期/改否定词判 conflict（旧条作废）。三条都要验到。
    const dupTail = runMemoryTool(
      'memory_insert',
      { text: '老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾（第 99999 号测试样本）', tags: ['说话风格'] },
      { agent, chatId: 'x', sessionId: 'x' },
    );
    ok(
      '★ 加尾巴判 extension（并进旧条，不新增）',
      dupTail.result?.action === 'extended' || dupTail.result?.skipped === true,
      dupTail.brief,
    );

    // 真正不同的内容要能写进去
    const t1 = runMemoryTool('memory_insert', { text: brandNew, tags: ['验收'], importance: 0.3 }, { agent, chatId: 'x', sessionId: 'x' });
    ok('memory_insert 写入成功', t1.ok && (t1.result?.action === 'created' || !!t1.result?.id), t1.brief);
    const dup = runMemoryTool('memory_insert', { text: brandNew, tags: ['验收'] }, { agent, chatId: 'x', sessionId: 'x' });
    ok(
      '完全相同判 duplicate（记账，不新增）',
      dup.result?.action === 'bumped' || dup.result?.skipped === true,
      dup.brief,
    );
    // 用完就清（这条是测试数据，别留在库里）
    const cleanupId = t1.result?.id ?? t1.result?.memory?.id;
    if (cleanupId) runMemoryTool('memory_forget', { memory_id: cleanupId, reason: '验收清理' }, { agent, chatId: 'x', sessionId: 'x' });
  }
  void uniqueText;

  // ★ 2 字中文查询必须命中（FTS trigram 对 2 字失效 → LIKE 兜底）
  const s2 = await api(`/api/agents/${agent.id}/memories/search?q=${encodeURIComponent('成语')}`);
  ok('★ 2 字中文查询能命中（LIKE 兜底）', (s2.body.hits ?? []).length > 0, `hits=${(s2.body.hits ?? []).length} via=${(s2.body.hits ?? [])[0]?.via}`);
  const s3 = await api(`/api/agents/${agent.id}/memories/search?q=${encodeURIComponent('四字成语')}`);
  ok('≥3 字查询能命中（FTS trigram）', (s3.body.hits ?? []).length > 0, `hits=${(s3.body.hits ?? []).length} via=${(s3.body.hits ?? [])[0]?.via}`);
  ok('检索带分数分解（recency/importance/relevance）', (s3.body.hits ?? [])[0]?.recency !== undefined && (s3.body.hits ?? [])[0]?.relevance !== undefined, JSON.stringify((s3.body.hits ?? [])[0] ?? {}).slice(0, 140));

  // ★ v0.5.2：整句提问也要能命中（以前整句丢给 trigram 必然 0 命中）
  const s4 = await api(`/api/agents/${agent.id}/memories/search?q=${encodeURIComponent('我之前说过说话风格的事吗')}`);
  ok('★ 整句提问能命中（关键词切分 + 标签召回）', (s4.body.hits ?? []).length > 0, `hits=${(s4.body.hits ?? []).length} via=${(s4.body.hits ?? [])[0]?.via}`);

  // 6) 反思状态 + 水位线
  const chats = (await api('/api/chats')).body;
  const chatId = chats[0].id;
  const rs = await api(`/api/chats/${chatId}/reflect-state`);
  ok('反思状态可读（水位线 + 计数 + 预算）', rs.status === 200 && 'reflected_upto_seq' in (rs.body ?? {}), JSON.stringify(rs.body).slice(0, 160));

  // 7) 摘要触发条件可判
  const sess = (await api(`/api/chats/${chatId}/sessions`)).body;
  ok('会话可列出', Array.isArray(sess) && sess.length > 0, `sessions=${sess.length}`);
  srv.child.kill('SIGTERM');
  cleanupData();

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
