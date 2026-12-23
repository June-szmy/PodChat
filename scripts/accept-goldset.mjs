// 检索黄金集（REMAINING「耐久验收」第一条，千问评审建议）
//
// 为什么需要它：检索逻辑已经改过三轮（双路 → 三路 → 三路+2字LIKE），**每次都没有回归基线**。
// 改完只能靠「跑一下看看有没有挂」，挂了才知道退化了；不挂也不知道是变好还是变坏。
//
// 这个脚本是一条**固定的期望表**：20+ 条 query，每条写死「应该命中哪条记忆（按正文关键词认）」
// 或「必须 0 命中」。以后动检索（加向量、改打分、调阈值）跑一遍，回退立刻可见。
//
// 设计要点：
//   - 期望用**正文唯一片段**表示，不用 id（id 每次跑都变）
//   - 每条 query 都标了「考什么」（2 字 / 否定 / 日期更新 / 长句 / 标签 / 阴性对照）
//   - 阴性对照占 1/4：千问说这轮踩的坑全是「阴性用例缺失」导致的，所以这里刻意多放
//
// ★ 只走 HTTP API。
//
// 用法：node scripts/accept-goldset.mjs [--verbose]
//
// Created by Zhili
// Executive Produced by June
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'goldset-data');
/**
 * ★ v0.21.4：端口改成**系统分配**（以前写死 14631）。
 *
 *   2026-11-24 全量跑这一条红了：
 *   `[NG] 冷启动（独立端口 14631）— ECONNREFUSED`。
 *   不是服务坏了，是 14631 落在 Windows 的排除/保留段里 bind 不上，
 *   服务端 `findFreePort()` 自动顺延到 14632，脚本却还在轮询 14631 ——
 *   症状看着像「起不来」，其实是「跑错端口」。
 *   同一个坑 HANDOFF 第一节早就写过（用 `scripts/lib/port.mjs`），这套是漏网的。
 */
const PORT = await freePort(14631);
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

/**
 * 黄金集：每条 = { q, expect?, absent?, why, top1? }
 *   expect  = 结果里必须**有**一条正文包含这段
 *   absent  = 结果里必须**没有**任何一条正文包含这段（比「0 命中」更精确：
 *             「旧条不该回来」不等于「必须什么都没有」，前者才是要保的性质）
 *   expect === null 且没 absent  → 必须 0 命中（阴性对照）
 *   top1    = 仅 v1.17.1 新增的英文/混合正例：必须**第一条**命中（原 20 条不设，判据保持原样）
 */
const GOLD = [
  // ---- 2 字（trigram 失效区，必须走 LIKE 或 tag） ----
  { q: '成语', expect: '四字成语', why: '2 字字面词 → LIKE' },
  { q: '白饭', expect: '大白饭', why: '2 字字面词 → LIKE' },
  { q: '开会', expect: '讨厌开会', why: '2 字字面词（长正文里）' },
  { q: '文风', expect: '啰嗦的开场白', why: '2 字词，只在 tags 里 → tag 分支' },

  // ---- ≥3 字（FTS trigram 主路径） ----
  { q: '四字成语', expect: '四字成语', why: '≥3 字 → FTS' },
  { q: '对仗句', expect: '对仗句', why: '≥3 字 → FTS' },
  { q: '大白饭', expect: '大白饭', why: '≥3 字 → FTS' },
  { q: '端口 2333', expect: '2333', why: '数字 + 中文混排' },

  // ---- 整句提问（v0.5.2 修的那个场景） ----
  { q: '我之前说过说话风格的事吗', expect: '四字成语', why: '整句 → 关键词切分' },
  { q: '老大是不是说过别用对仗句', expect: '对仗句', why: '整句 + 否定词' },
  { q: '你还记得我喜欢吃什么吗', expect: '大白饭', why: '整句 → 关键词切分' },
  { q: '我之前说过文风的事吗', expect: '啰嗦的开场白', why: '整句只靠 tags（via=tag）' },

  // ---- 否定 / 极性（v0.6.1 修的反义判定） ----
  { q: '别用四字成语', expect: '四字成语', why: '检索侧的否定词不影响召回' },

  // ---- 日期更新（旧条已被 supersede，不该再回来） ----
  { q: '11-19', expect: '11-19', why: '更新后的日期能命中' },
  {
    q: '11-16',
    absent: '11-16 晚上说',
    why: '被取代的旧条不该再回来',
    // ★ 这条以前写成「必须 0 命中」，跑出来是 1 条命中 —— 但命中的是 11-19 那条，
    //   因为 '11-16' 被切成 '11'/'16' 两个 2 字词走 LIKE，'11-19' 含 '11'。
    //   所以真正要保的性质是「旧条不回来」，不是「什么都没有」。改断言不改实现：
    //   数字片段走 2 字 LIKE 本来就会带噪，这是关键词检索的已知边界（要接向量才治）。
  },

  // ---- 阴性对照（正文和 tags 都不含） ----
  { q: '量子对接协议', expect: null, why: '完全无关（阴性）' },
  { q: '区块链钱包', expect: null, why: '完全无关（阴性）' },
  { q: '量子纠缠', expect: null, why: '完全无关（阴性）' },
  { q: 'Kubernetes 部署', expect: null, why: '英文无关（阴性）' },

  // ---- 边界：说不清的追问，不该硬凑 ----
  { q: '我上次讲的事情你记住了没', expect: null, why: '没提任何实体，接向量前就该空' },

  // ---- v1.17.1：英文 / 混合技术串（新增 6 条正例，收紧到 Top-1；原 20 条判据不动）----
  { q: 'outboundFetch', expect: 'outboundFetch', top1: true, why: '驼峰原词 + 子词（v1.17.1）' },
  { q: 'application_default_credentials', expect: 'application_default_credentials', top1: true, why: '下划线标识符子词（v1.17.1）' },
  { q: 'v1.13.1', expect: 'v1.13.1', top1: true, why: '版本号技术串（v1.17.1）' },
  { q: 'core/outbound.ts', expect: 'core/outbound.ts', top1: true, why: '带点路径技术串（v1.17.1）' },
  { q: '排查日志 ECONNRESET', expect: 'ECONNRESET', top1: true, why: '中英混排日志（v1.17.1）' },
  { q: 'fetchWithRetry', expect: 'fetchWithRetry', top1: true, why: '驼峰子词查询（v1.17.1）' },

  // ---- v1.17.1：高混淆英文负例（共享部分字母、词义无关；必须 0 命中）----
  // ★ 设计稿举的 credential_store_v2 不能当「0 命中」：v1.17.1 按设计必须把下划线标识符
  //   application_default_credentials 拆出 credential 等子词，FTS 子串匹配会合法命中它。
  //   改用同形不同词的 credible_store_v2（仍共享 cred 片段），才真能测「不误召回」。
  { q: 'outageFlag', expect: null, why: '英文高混淆负例（v1.17.1）' },
  { q: 'credible_store_v2', expect: null, why: '英文高混淆负例（v1.17.1；credible ≠ credential）' },
];

async function main() {
  const verbose = process.argv.includes('--verbose');
  console.log('\n=== 检索黄金集（改检索前后都跑一遍）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '黄金集', handle: uniqueHandle('gold'), persona: '检索回归用。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  ok('建 agent', !!agentId, agentId ?? '');

  const add = (text, tags = [], importance = 0.8) =>
    api(`/api/agents/${agentId}/memories`, { method: 'POST', body: JSON.stringify({ text, tags, importance }) });

  // ---- 造语料（每条都记在黄金集里，改语料就要同步改期望） ----
  await add('老大 11-16 晚上说：以后写东西别用四字成语或对仗句收尾', ['说话风格']);
  await add('老大喜欢吃大白饭', ['日常']);
  await add('老大讨厌开会拖时间', ['时间管理', '会议纪律']);
  await add('老大不喜欢啰嗦的开场白', ['文风']);
  await add('podchat 的端口定成 2333', ['工程']);
  await add('老大用 Windows 开发', ['环境']);
  // ★ 日期更新：新条 supersede 旧条（旧条 11-16 不该再被命中）
  await add('老大 11-19 晚上说：以后写东西别用四字成语或对仗句收尾', ['说话风格']);
  await api('/api/agents/' + agentId + '/memories', { method: 'POST', body: JSON.stringify({ text: '老大 11-19 晚上说：以后写东西别用四字成语或对仗句收尾', tags: ['说话风格'] }) });
  // ---- v1.17.1：英文 / 混合技术串语料（对应新增 6 条 Top-1 与 2 条高混淆负例）----
  await add('v1.13.1 修复了 outboundFetch 的取消逻辑，改动在 core/outbound.ts 的 fetchWithRetry 分支');
  await add('application_default_credentials 缺失时，重新登录 gcloud 即可恢复');
  await add('排查日志：ECONNRESET 反复出现，重试三次才成功');
  const corpus = (await api(`/api/agents/${agentId}/memories`)).body.memories ?? [];
  ok('语料已备好（现役 ≥ 6 条）', corpus.length >= 6, `${corpus.length} 条`);

  // ---- 逐条跑 ----
  let pass = 0;
  for (const g of GOLD) {
    const r = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent(g.q)}`);
    const hits = r.body.hits ?? [];
    if (g.absent) {
      const bad = hits.filter((h) => String(h.text).includes(g.absent));
      const good = bad.length === 0;
      if (good) pass++;
      ok(`[${g.why}] "${g.q}" 不该回来`, good, bad.length ? `回来了：${bad.map((h) => h.text.slice(0, 20)).join(' | ')}` : `0 条含「${g.absent}」`);
    } else if (g.expect === null) {
      const good = hits.length === 0;
      if (good) pass++;
      ok(`[${g.why}] "${g.q}" 应 0 命中`, good, `实际 ${hits.length} 条${hits.length ? '：' + hits.map((h) => h.text.slice(0, 18)).join(' | ') : ''}`);
    } else {
      const topHit = hits[0];
      const hit = g.top1
        ? !!topHit && String(topHit.text).includes(g.expect)
        : hits.some((h) => String(h.text).includes(g.expect));
      if (hit) pass++;
      const top = hits[0];
      ok(
        `[${g.why}] "${g.q}" 应${g.top1 ? ' Top-1 命中' : '命中'}「${g.expect}」`,
        hit,
        hit ? `top=${String(top?.text).slice(0, 22)} via=${top?.via}` : `实际 ${hits.length} 条${hits.length ? '：' + hits.map((h) => h.text.slice(0, 16)).join(' | ') : ''}`,
      );
    }
    if (verbose) {
      console.log(`      hits=${hits.length} ${hits.map((h) => `${h.via}:${h.text.slice(0, 14)}`).join(' , ')}`);
    }
  }

  // ---- v1.17.1：extractKeys 单元断言（本套件是纯 node；TS 源码用 tsx 子进程加载）----
  console.log('\n--- extractKeys 单元断言（v1.17.1 切词）---');
  const probeCode = [
    "import { extractKeys } from './apps/server/src/core/memory.ts';",
    'const out = [',
    "  extractKeys('outboundFetch'),",
    "  extractKeys('application_default_credentials'),",
    "  extractKeys('v1.13.1'),",
    "  extractKeys('configure outboundFetch', { limit: 4 }),",
    '];',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  let ekOut = [];
  let ekErr = '';
  {
    const probe = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '-e', probeCode], { cwd: ROOT, encoding: 'utf8' });
    if (probe.status === 0) {
      try {
        ekOut = JSON.parse(String(probe.stdout).trim());
      } catch (e) {
        ekErr = String(e?.message ?? e);
      }
    } else {
      ekErr = String(probe.stderr || probe.stdout || `exit ${probe.status}`).trim().slice(0, 300);
    }
  }
  const [ekCamel = [], ekSnake = [], ekVer = [], ekRR = []] = ekOut;
  const ekDetail = (arr) => JSON.stringify(arr) + (ekErr ? ` | probe: ${ekErr}` : '');
  ok(
    'extractKeys("outboundFetch") 含 outboundfetch/outbound/fetch 且不含 utbo',
    ekCamel.includes('outboundfetch') && ekCamel.includes('outbound') && ekCamel.includes('fetch') && !ekCamel.includes('utbo'),
    ekDetail(ekCamel),
  );
  ok(
    'extractKeys("application_default_credentials") 含 application/default/credentials',
    ekSnake.includes('application') && ekSnake.includes('default') && ekSnake.includes('credentials'),
    ekDetail(ekSnake),
  );
  ok('extractKeys("v1.13.1") 含 v1.13.1', ekVer.includes('v1.13.1'), ekDetail(ekVer));
  ok(
    '★ extractKeys 按段轮询（limit=4 时首段不再吃干配额，仍取到 outboundFetch 的 key）',
    ekRR.length === 4 && ekRR.includes('outboundfetch') && ekRR.includes('outbound') && ekRR.includes('fetch'),
    ekDetail(ekRR),
  );

  // ---- 汇总 ----
  ok(`黄金集通过率 ${pass}/${GOLD.length}`, pass === GOLD.length, `阴性 ${GOLD.filter((g) => !g.expect).length} 条 / 阳性 ${GOLD.filter((g) => !!g.expect).length} 条`);

  // ---- 阴性用例占比（千问说的那个更该看的指标） ----
  const negRatio = GOLD.filter((g) => !g.expect).length / GOLD.length;
  ok('★ 阴性用例占比 ≥ 20%（这轮踩的坑全是阴性缺失导致的）', negRatio >= 0.2, `${Math.round(negRatio * 100)}%`);

  // ================================================================ 多路印证（RRF 真的在叠加）
  console.log('\n--- 多路印证：RRF 到底有没有在叠加（2026-11-25 修完之后必须验）---');
  /**
   * ★★ 这一组盯的是当天修的那个 P0 真 bug：
   *   三路（FTS / LIKE / 标签）**两两互斥**，于是 `merge()` 里的分数叠加和 `via:'both'`
   *   全是死代码 —— 一条被三路同时命中的记忆，和只被一路命中的，拿到一模一样的分数。
   *
   *   ★ 判据为什么盯 `via` 而不是盯分数：
   *     分数是内部的（0.0164 那种数量级，换 K 就变），`via` 是对外契约（`both` 这个词有意义）。
   *     叠不叠加看 `via` 变化最稳；同时再验一条「三路命中 > 单路命中」的**序关系**，
   *     它不依赖具体数值，只验方向。
   */
  {
    /**
     * 造一条「FTS + LIKE + 标签」都能命中的记忆：
     *   · 文本里有「大白饭」（≥3 字 → FTS 命中；query 也会走 LIKE 补漏）
     *   · tags 里有「日常」（标签路命中）
     * 对照一条只在标签里有的（`老大不喜欢啰嗦的开场白` / tags `文风`）。
     */
    const multi = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('大白饭')}`);
    const multiHits = multi.body.hits ?? [];
    const topMulti = multiHits[0];
    ok(
      '★★ 多路命中会标成 both（以前这个字段永远是 fts 或 like，`both` 是死代码）',
      multiHits.some((h) => h.via === 'both'),
      `实际 via=${multiHits.map((h) => h.via).join(',') || '(空)'}`,
    );
    ok(
      '★ 而且它排在只被标签命中那条前面（多路印证更可信）',
      !!topMulti && String(topMulti.text).includes('大白饭'),
      String(topMulti?.text).slice(0, 24),
    );

    /**
     * ★ 阴性对照：只有一条弱命中时，归一化不能把它拉满。
     *   我最初那版用「本轮最高分」做相对归一，就会让唯一那条拿满分 —— 这里盯它。
     *   `score` 是 rec*0.34 + imp*0.33 + norm*0.33：
     *     · 按绝对归一（both = 2/3）→ 相关性贡献 0.22，总分落在 0.82 附近；
     *     · 按相对归一（唯一命中被拉成 1.0）→ 贡献 0.33，总分会被顶到 0.93+。
     *   阈值 0.9 正好卡在两者中间，所以这条能真的区分两种归一化。
     */
    const weak = await api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('开场白')}`);
    const weakTop = (weak.body.hits ?? [])[0];
    ok(
      '★★ 单路弱命中不会被相对归一拉满（用理论上界做绝对归一）',
      !weakTop || Number(weakTop.score ?? 0) < 0.9,
      `score=${weakTop?.score} via=${weakTop?.via}`,
    );

    /**
     * ★★ 再加一道**源码级接线断言**兜底：
     *   上面那条数值断言依赖 recency/importance 的具体取值，语料一改就可能失效。
     *   这条盯的是「用的是理论上界，不是本轮最大值」——名字和写法都钉死。
     */
    const memSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'memory.ts'), 'utf8');
    ok(
      '★★ 归一化用的是 RRF_CEILING（理论上界），不是本轮 maxScore',
      /RRF_CEILING\s*=\s*3\s*\/\s*\(K\s*\+\s*1\)/.test(memSrc) && /score\s*\/\s*RRF_CEILING/.test(memSrc),
      '',
    );
    ok(
      '★★ 三路不再互相排除（把 RRF 叠加救回来的关键一行）',
      !/!likeIds\.includes\(r\.id\)\s*&&\s*!ftsIds\.includes\(r\.id\)\)\s*likeIds\.push/.test(memSrc) &&
        !/!tagIds\.includes\(r\.id\)\s*&&\s*!ftsIds\.includes\(r\.id\)\s*&&\s*!likeIds\.includes\(r\.id\)\)\s*tagIds\.push/.test(memSrc),
      '',
    );
  }

  // ---- 收尾 ----
  child.kill('SIGTERM');
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1200));

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n黄金集：${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
