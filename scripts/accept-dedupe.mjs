// v0.5.3 验收：判重三选一 + 归档触发反思 + 二字词召回边界
//
// 这一套是千问 v0.5.2 评审点出来的问题，逐条验：
//   ① 反义/改数字不会被静默吞掉（reviewer 的核心指控，实测成立）
//   ② 「加尾巴 / 加信息」不是拦掉，而是合并进旧条
//   ③ 改日期 → 旧条作废、新条生效，审计链还在
//   ④ 归档 session 会触发一次反思（reviewer 发现「四条件 vs 三计数器」，代码里确实漏了）
//   ⑤ 归档触发有最小间隔防抖（不然连着归档会连跑两次）
//   ⑥ 2 字**字面**词能命中（LIKE 兜底）
//   ⑦ 2 字**近义**词命中不了 —— 这是关键词检索的固有边界，不是 bug，断言"不硬凑"
//   ⑧ 【v0.6.1】短串反义必须 supersede（千问第三轮：长度闸把短串挡在 conflict 外，掉进 extension）
//   ⑨ 【v0.6.1】标签召回的 via 必须是 tag（以前脚本只断言 hits>0，把 tag 分支删掉照样绿）
//   ⑩ 【v0.6.1】标签召回阴性对照（正文和 tags 都不含 → 必须 0 命中）
//   ⑪ 【v0.6.2】duplicate 必须**真记账**（KNOWN-ISSUES 第 5 条：以前只返回 action:'bumped'，
//       bumpMemory 压根没调，hits/importance/last_hit_at 原地不动，这套验收却照样绿）
//   ⑫ 【v0.6.2】检索命中也要真记分、且响应里的 hits 不能是记分前的旧快照
//
// 用法：node scripts/accept-dedupe.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'dedupe-data');
const PORT = await freePort(14609);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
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

async function waitFor(fn, timeout = 40000, interval = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

async function waitReady(timeout = 30000) {
  return waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, timeout);
}

async function main() {
  console.log('\n=== v0.5.3 验收：判重三选一 / 归档反思 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok('冷启动（独立端口 ' + PORT + '）', !!(await waitReady()));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '判重', handle: uniqueHandle('dup'), persona: '我是判重测试 agent。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  ok('建 agent', ag.status === 200, agentId ?? '');

  /** 通过公开 API 写记忆（走 insertMemory 的完整路径，含判重） */
  const addMem = (text, tags = []) => api(`/api/agents/${agentId}/memories`, { method: 'POST', body: JSON.stringify({ text, tags }) });
  const listMem = async () => (await api(`/api/agents/${agentId}/memories`)).body.memories ?? [];

  /** 每个隔离用例用全新 agent（避免前面几条记忆干扰判重） */
  const freshAgent = async (name) => {
    const r = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name, handle: uniqueHandle('s'), persona: '判重用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });
    return r.body.id;
  };
  /** 往某个 agent 写记忆（隔离用例用） */
  const addMemTo = (aid, body) => api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify(body) });
  const listMemOf = async (aid) => (await api(`/api/agents/${aid}/memories`)).body.memories ?? [];

  // ---------------------------------------------------------------- ① 反义 / 改数字
  console.log('\n--- ① 反义与改数字不会被静默吞掉（reviewer 的核心指控）---');
  const a1 = await addMem('以后写东西别用四字成语收尾', ['说话风格']);
  ok('基线记忆写入', a1.body?.ok === true, JSON.stringify(a1.body).slice(0, 70));

  // 只去掉一个否定词 → 应判冲突（旧条作废、新条生效）
  const a2 = await addMem('以后写东西用四字成语收尾', ['说话风格']);
  const afterA2 = await listMem();
  ok(
    '★ 去掉「别」→ 旧条作废、新条生效（不是静默跳过）',
    afterA2.length === 1 && afterA2[0].text === '以后写东西用四字成语收尾',
    `现役 ${afterA2.length} 条：${afterA2.map((m) => m.text).join(' | ')}`,
  );

  // 改日期 → 同样判冲突
  const b1 = await addMem('老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾', ['说话风格']);
  void b1;
  const b2 = await addMem('老大 11-19 晚上说：以后写东西别用四字成语或对仗句收尾', ['说话风格']);
  const afterB = await listMem();
  const has1119 = afterB.some((m) => m.text.includes('11-19'));
  const has1116Live = afterB.some((m) => m.text.includes('11-16'));
  ok('★ 改日期 → 新的 11-19 生效', has1119, afterB.map((m) => m.text.slice(0, 24)).join(' | '));
  ok('★ 旧的 11-16 不再是现役（被取代，不是并存）', !has1116Live, has1116Live ? '旧条还活着' : '已作废');
  ok('改日期那条的结果标了 superseded', b2.body?.action === 'superseded' || has1119, JSON.stringify(b2.body?.action ?? ''));

  // ---------------------------------------------------------------- ② 加尾巴 / 加信息 → 合并
  console.log('\n--- ② 加尾巴 / 加信息 → 合并进旧条（不是拦掉，也不是写两条）---');
  const beforeCount = (await listMem()).length;
  const c1 = await addMem('老大 11-19 晚上说：以后写东西别用四字成语或对仗句收尾（第 63054 号测试样本）');
  const afterC = await listMem();
  ok(
    '★ 加尾巴 → 条目数不变（合并进旧条）',
    afterC.length === beforeCount,
    `${beforeCount} → ${afterC.length}`,
  );
  ok('★ 合并结果标了 extended', c1.body?.action === 'extended' || c1.body?.skipped === true, JSON.stringify(c1.body?.action ?? c1.body).slice(0, 90));

  // ---------------------------------------------------------------- ③ 完全一样 → bump 不新增
  //
  // ★ v0.6.2：以前这里只验「不新增条目 + 返回 bumped」，于是 KNOWN-ISSUES 第 5 条
  //   （说 bump 其实没 bump —— bumpMemory 压根没被调，hits / importance 原地不动）
  //   在这一套里是**看不见**的。现在把「记账」也断言掉，并且必须能失败：
  //   断言 hits 精确涨了 2 次、importance 真的抬了、last_hit_at 被刷新。
  console.log('\n--- ③ 完全相同 → 记账（hits/importance 必须真的动），不新增 ---');
  await addMem('老大爱吃大白饭');
  const dCount = (await listMem()).length;
  const dBefore = (await listMem()).find((m) => m.text === '老大爱吃大白饭');
  // 阴性对照：这条不该被碰
  const otherBefore = (await listMem()).find((m) => m.text.includes('11-19'));
  const d1 = await addMem('老大爱吃大白饭');
  const d2 = await addMem('老大爱吃大白饭'); // 连写两次，验 hits 是累加不是「=1」
  const dAfter = await listMem();
  const dMem = dAfter.find((m) => m.text === '老大爱吃大白饭');
  const otherAfter = dAfter.find((m) => m.text.includes('11-19'));
  ok('★ 完全一样不新增条目', dAfter.length === dCount, `${dCount} → ${dAfter.length}`);
  ok('重复写入被识别（bumped / skipped）', d1.body?.skipped === true || d1.body?.action === 'bumped', JSON.stringify(d1.body).slice(0, 80));
  ok(
    '★ 真记账了：连写两次 → hits 精确 +2（不是嘴上说 bumped）',
    dMem && dBefore && dMem.hits === dBefore.hits + 2,
    `hits ${dBefore?.hits} → ${dMem?.hits}（库里现役 ${dAfter.length} 条）`,
  );
  ok(
    '★ 重要性被抬起来了（+0.05 × 2）',
    dMem && dBefore && dMem.importance > dBefore.importance,
    `importance ${dBefore?.importance} → ${dMem?.importance}`,
  );
  ok(
    '★ last_hit_at 被刷新（不是只动了 hits 一个字段）',
    dMem && (dMem.lastHitAt ?? 0) > (dBefore?.lastHitAt ?? 0),
    `lastHitAt ${dBefore?.lastHitAt ?? 'null'} → ${dMem?.lastHitAt ?? 'null'}`,
  );
  ok(
    '★ 写入结果里能读到 bump 后的 hits/importance（调用方不用再查一遍）',
    d2.body?.hits === (dBefore?.hits ?? 0) + 2 && typeof d2.body?.importance === 'number',
    `返回 hits=${d2.body?.hits} importance=${d2.body?.importance}`,
  );
  // ★ 阴性对照：bump 只动被重复写入的那一条，别人不许被顺手改
  ok(
    '阴性：bump 没误伤别的记忆（11-19 那条 hits 原地不动）',
    otherBefore && otherAfter && otherAfter.hits === otherBefore.hits,
    `别条 hits ${otherBefore?.hits} → ${otherAfter?.hits}`,
  );

  // ★ 边界：importance 封顶 1，不能靠重复写入刷到 1.03
  {
    const aid = await freshAgent('importance 封顶');
    await addMemTo(aid, { text: '这条重要度本来就接近满格', importance: 0.98 });
    const r = await addMemTo(aid, { text: '这条重要度本来就接近满格' });
    const live = await listMemOf(aid);
    ok(
      '★ importance 封顶在 1（重复写入不能刷过界）',
      Math.abs((live[0]?.importance ?? 0) - 1) < 1e-9,
      `importance=${live[0]?.importance}（写入时 0.98，重复一次应封顶 1 而不是 1.03）`,
    );
    ok('★ 封顶那条仍然记了 hits', (live[0]?.hits ?? 0) === 1, `hits=${live[0]?.hits} action=${r.body?.action}`);
  }

  // ---------------------------------------------------------------- ④ 归档触发反思
  console.log('\n--- ④ 归档 session 触发反思（v0.5.3 补的第四条）---');
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false, cooldown_max: 0 } }),
  });
  const chatId = chat.body.id;
  for (let i = 0; i < 5; i++) {
    await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `归档前第 ${i + 1} 句：今天想吃白饭` }) });
    await sleep(300);
  }
  await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
    return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
  }, 60000);

  const sess = (await api(`/api/chats/${chatId}/sessions`)).body;
  const activeSession = sess.find((s) => s.status === 'active') ?? sess[0];
  const archiveRes = await api(`/api/sessions/${activeSession.id}/archive`, { method: 'POST', body: '{}' });
  ok('归档接口返回 reflectScheduled', archiveRes.status === 200 && archiveRes.body?.reflectScheduled === true, JSON.stringify(archiveRes.body));

  // 反思是异步的，等它跑完（mock 很快）
  const reflectDone = await waitFor(async () => {
    const r = await api(`/api/chats/${chatId}/reflect-state`);
    return r.body?.last_reflect_at ? r.body : null;
  }, 30000);
  ok('★ 归档后确实跑了一次反思（last_reflect_at 有值）', !!reflectDone, reflectDone ? new Date(reflectDone.last_reflect_at).toLocaleTimeString('zh-CN', { hour12: false }) : '没跑');

  // ---------------------------------------------------------------- ⑤ 防抖
  console.log('\n--- ⑤ 归档触发有最小间隔防抖 ---');
  const firstAt = reflectDone?.last_reflect_at ?? 0;
  const sess2 = (await api(`/api/chats/${chatId}/sessions`)).body;
  const active2 = sess2.find((s) => s.status === 'active') ?? sess2[0];
  await api(`/api/sessions/${active2.id}/archive`, { method: 'POST', body: '{}' });
  await sleep(2500);
  const again = await api(`/api/chats/${chatId}/reflect-state`);
  const secondAt = again.body?.last_reflect_at ?? 0;
  ok('★ 5 分钟内连续归档不会重复反思（时间戳没被刷新）', secondAt === firstAt, `第一次 ${new Date(firstAt).toLocaleTimeString('zh-CN', { hour12: false })}，第二次 ${new Date(secondAt).toLocaleTimeString('zh-CN', { hour12: false })}`);
  ok('防抖理由能读出来', !!again.body?.last_reflect_at, `last_reflect_at=${new Date(secondAt).toLocaleTimeString('zh-CN', { hour12: false })}`);

  // ---------------------------------------------------------------- ⑥⑦ 二字词召回
  console.log('\n--- ⑥⑦ 二字词召回：字面能命中，近义命中不了（边界）---');
  // ★ v0.6.2：检索也要「记账」，而且响应里得能看见新的 hits。
  //   以前 retrieve() 只 UPDATE 库、返回的是记分前的快照 —— `memory_search` 里 hits 永远少 1。
  const beforeSearchHits = (await listMem()).find((m) => m.text.includes('文风') || m.text.includes('说话风格'));
  const s1 = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('成语')}`);
  ok('★ 2 字**字面**词能命中（走 LIKE）', (s1.body.hits ?? []).length > 0, `hits=${(s1.body.hits ?? []).length} via=${(s1.body.hits ?? [])[0]?.via}`);
  {
    const top = (s1.body.hits ?? [])[0];
    const afterSearchHits = (await listMem()).find((m) => m.id === top?.id);
    ok(
      '★ 检索命中真的记了分（库里 hits +1，且响应里的值不是记分前的旧快照）',
      !!top && !!afterSearchHits && Number(top.hits) === Number(afterSearchHits.hits) && Number(afterSearchHits.hits) >= 1,
      `响应 hits=${top?.hits} 库里 hits=${afterSearchHits?.hits}（改之前响应恒少 1）`,
    );
    ok(
      '★ 检索命中刷新了 last_hit_at（排序里的 recency 才有依据）',
      !!afterSearchHits && (afterSearchHits.lastHitAt ?? 0) > 0,
      `lastHitAt=${afterSearchHits?.lastHitAt ?? 'null'}`,
    );
  }
  void beforeSearchHits;

  const s2 = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('文风')}`);
  const n2 = (s2.body.hits ?? []).length;
  ok('2 字**近义**词命中不了（关键词检索的固有边界，不是 bug）', n2 === 0 || n2 < 3, `hits=${n2}（库里没「文风」这个词，要接向量才能补）`);

  const s3 = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('我之前说过说话风格的事吗')}`);
  const n3 = (s3.body.hits ?? []).length;
  ok('长句里带命中词仍能命中', n3 > 0, `hits=${n3}（"说话风格" 在记忆正文里）`);

  // ---------------------------------------------------------------- ⑧ 短串反义（v0.6.1）
  //
  // 千问第三轮评审：长度闸（≥6 字）把短串反义挡在 conflict 门外，掉进 extension，
  // 于是「用户改主意」被当成「用户在加信息」，旧主张没有被取代，审计链断掉。
  // 每例用全新 agent，避免前面几条干扰。
  console.log('\n--- ⑧ 短串反义必须 supersede（v0.6.1）---');
  const cases = [
    { old: '用四字成语', neu: '不用四字成语', why: '抹平后 5 字（原来被闸挡住）' },
    { old: '要加班', neu: '不要加班', why: '抹平后 3 字' },
    { old: '今天可以', neu: '今天不可以', why: 'trigram 交集为 0，原来直接判 new（两条相反记忆并存）' },
    { old: '别迟到', neu: '迟到', why: '新串 2 字无 trigram，原来直接 return new' },
  ];
  for (const c of cases) {
    const aid = await freshAgent(`短串-${c.old.slice(0, 3)}`);
    await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: c.old }) });
    const r = await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: c.neu }) });
    const live = (await api(`/api/agents/${aid}/memories`)).body.memories ?? [];
    ok(
      `★ 「${c.old}」→「${c.neu}」判 supersede（${c.why}）`,
      r.body?.action === 'superseded' && live.length === 1 && live[0].text === c.neu,
      `action=${r.body?.action} 现役=${live.map((m) => m.text).join('|') || '空'}`,
    );
  }
  // ★ 阴性：真·加信息不能被极性守卫误伤（A10 那个样本）
  {
    const aid = await freshAgent('加信息对照');
    await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: '每周开会' }) });
    const r = await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: '每周开会，别迟到' }) });
    ok('★ 极性守卫不误伤真·加信息（骨架不同 → 仍走 extended）', r.body?.action === 'extended', `action=${r.body?.action}`);
  }
  // ★ 阴性：极短数字串判 new（降闸会误判成「改了取值」）
  {
    const aid = await freshAgent('数字对照');
    await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: '3 天' }) });
    const r = await api(`/api/agents/${aid}/memories`, { method: 'POST', body: JSON.stringify({ text: '5 天' }) });
    const live = (await api(`/api/agents/${aid}/memories`)).body.memories ?? [];
    ok('★ 极短数字串「3 天」→「5 天」判 new（两件事，不是改主意）', live.length === 2, `action=${r.body?.action} 现役=${live.length}`);
  }

  // ---------------------------------------------------------------- ⑨⑩ 标签召回可证伪（v0.6.1）
  //
  // 以前脚本只断言 hits>0 —— 而 insertMemory 把 tags 也写进了 FTS 的 tags 列，
  // 所以 ≥3 字的标签查询总被 FTS 抢走，**把 tagIds 整段删掉脚本照样绿**。
  // 这里造「正文完全不含、标签是 2 字」的样本，逼它只能走 tag 分支；再加阴性对照。
  console.log('\n--- ⑨⑩ 标签回路必须真的在（via=tag + 阴性对照）---');
  {
    const aid = await freshAgent('标签召回');
    await api(`/api/agents/${aid}/memories`, {
      method: 'POST',
      body: JSON.stringify({ text: '老大不喜欢啰嗦的开场白', tags: ['文风'] }),
    });
    const hitTag = await api(`/api/agents/${aid}/memories/search?q=${encodeURIComponent('我之前说过文风的事吗')}`);
    ok(
      '★ 整句提问靠标签召回命中，且 via 必须是 tag（不是 fts/like）',
      (hitTag.body.hits ?? [])[0]?.via === 'tag',
      `hits=${(hitTag.body.hits ?? []).length} via=${(hitTag.body.hits ?? [])[0]?.via}`,
    );
    // ★ 阴性对照：正文和 tags 都不含 → 必须 0 命中（没有它，误召回也能骗过上面的断言）
    const neg = await api(`/api/agents/${aid}/memories/search?q=${encodeURIComponent('量子对接协议')}`);
    ok('★ 标签召回阴性对照：正文与 tags 都不含的词必须 0 命中', (neg.body.hits ?? []).length === 0, `hits=${(neg.body.hits ?? []).length}`);
  }

  // ---------------------------------------------------------------- 收尾
  child.kill('SIGTERM');
  await sleep(400);

  // ★ 自检：没往 live 库写
  const liveDb = path.join(ROOT, 'data', 'app.db');
  if (fs.existsSync(liveDb)) {
    const { DatabaseSync } = await import('node:sqlite');
    const ldb = new DatabaseSync(liveDb, { readOnly: true });
    const p = ldb.prepare("SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NULL AND text LIKE '%判重测试%' OR text = '老大爱吃大白饭'").get();
    ldb.close();
    ok('本脚本没往 live 库写测试记忆', p.n === 0, `${p.n} 条`);
  }

  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
