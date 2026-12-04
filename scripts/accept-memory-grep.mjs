// v1.2 验收 · memory_grep（字面检索 + 按 owner 隔离）
//
// 背景（DESIGN-20261203-v1.2 §3.3）：
//   小克实测：「memory_search 是模糊匹配，搜『because of』会返回一堆正文里根本没这三个字、
//   只是语义沾边的记录」。根因不是没跑 LIKE（跑了），而是它和 FTS 结果一起按 score 融合排序被稀释。
//   小鹏建议加 literal 参数，评审 3/3 否掉 → 独立工具 `memory_grep`。
//
// ★★ 第 3 轮评审 3/3 抓的设计洞：**必须按 owner 隔离**。
//   实测 `because of` 的 11 条分属小白 6 / 千问 5 —— 若照「全库」实现就是**泄漏别人的记忆**。
//   本套件的 E 组就是钉这条：两个 agent 各自只看到自己那份，合计才 11。
//
// 用法：npx tsx scripts/accept-memory-grep.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ 必须在任何服务端模块之前

import fs from 'node:fs';
import path from 'node:path';
import { insertAgent } from '../apps/server/src/core/repo.ts';
import { insertMemory, grepMemories, listMemories } from '../apps/server/src/core/memory.ts';
import { MEMORY_TOOLS, runMemoryTool } from '../apps/server/src/core/tools.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'memory-grep-data');
fs.rmSync(DATA, { recursive: true, force: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function check(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `  ← ${detail}`}`);
}

// ================================================================ 准备两个 agent
const alpha = insertAgent({ name: 'Alpha', handle: 'alpha-probe', persona: '' });
const beta = insertAgent({ name: 'Beta', handle: 'beta-probe', persona: '' });

/** alpha 放 6 条带 because of、beta 放 5 条 —— 复刻真库的小白 6 / 千问 5 */
for (let i = 0; i < 6; i += 1) insertMemory({ ownerKind: 'agent', ownerId: alpha.id, text: `alpha 的推断 ${i}（because of 1）`, tier: 'L2' });
for (let i = 0; i < 5; i += 1) insertMemory({ ownerKind: 'agent', ownerId: beta.id, text: `beta 的推断 ${i}（because of 2）`, tier: 'L2' });
/** 各放 3 条不含该串的，证明它不会把无关的带出来 */
for (let i = 0; i < 3; i += 1) {
  insertMemory({ ownerKind: 'agent', ownerId: alpha.id, text: `alpha 的普通记忆 ${i}`, tier: 'L2' });
  insertMemory({ ownerKind: 'agent', ownerId: beta.id, text: `beta 的普通记忆 ${i}`, tier: 'L2' });
}

// ================================================================ A. 工具注册与描述
console.log('=== A. 工具注册 ===');
const def = MEMORY_TOOLS.find((t) => t.name === 'memory_grep');
check('A1 memory_grep 已注册', !!def);
check('A2 参数有 pattern', !!def?.parameters?.properties?.pattern);
check('A3 pattern 是必填', def?.parameters?.required?.includes('pattern') === true);
check('A4 描述里说明了「字面」而不是语义', /字面/.test(def?.description ?? ''), (def?.description ?? '').slice(0, 50));
check('A5 描述里指向 memory_search 做语义检索', /memory_search/.test(def?.description ?? ''));
check('A6 描述里说明只查自己的', /你自己的记忆|只查你/.test(def?.description ?? ''));

// ================================================================ B. 纯函数：字面命中
console.log('\n=== B. grepMemories 字面命中 ===');
const g1 = grepMemories('agent', alpha.id, 'because of');
check('B1 alpha 命中 6 条（不是 11）', g1.matched === 6, String(g1.matched));
check('B2 alpha 的活记忆总数是 9（6+3）', g1.total === 9, String(g1.total));
check('B3 ★ 每条命中正文都真含该串（没走 FTS）', g1.hits.every((m) => m.text.includes('because of')), '混入了不含的');

const g2 = grepMemories('agent', beta.id, 'because of');
check('B4 beta 命中 5 条', g2.matched === 5, String(g2.matched));

check('B5 ★ 双向对照：6 + 5 = 11（真库那 11 条）', g1.matched + g2.matched === 11, `${g1.matched}+${g2.matched}`);
check('B6 ★ 隔离：alpha 看不到 beta 的', g1.hits.every((m) => m.text.includes('alpha')), '出现了 beta 的记忆');
check('B7 ★ 隔离：beta 看不到 alpha 的', g2.hits.every((m) => m.text.includes('beta')), '出现了 alpha 的记忆');

// ================================================================ C. 不 merge FTS（本工具与 memory_search 的分界）
console.log('\n=== C. 只走字面，不做语义联想 ===');
/** 含「普通记忆」的只有 6 条（两 agent 各 3），命中必须是精确的 */
const g3 = grepMemories('agent', alpha.id, '普通记忆');
check('C1 精确串命中 3 条', g3.matched === 3, String(g3.matched));
/** ★ 阴性对照：搜一个只「语义沾边」的词，字面必须 0 命中 */
const g4 = grepMemories('agent', alpha.id, '推断');
check('C2 搜「推断」命中 6 条（正文真含）', g4.matched === 6, String(g4.matched));
const g5 = grepMemories('agent', alpha.id, '完全不存在的东西xyz');
check('C3 ★ 不存在的串 → 0 命中（不做语义联想）', g5.matched === 0, String(g5.matched));

// ================================================================ D. 边界
console.log('\n=== D. 边界 ===');
const g6 = grepMemories('agent', alpha.id, '   ');
check('D1 空白 pattern → 0 条，不跑全表', g6.matched === 0 && g6.hits.length === 0, JSON.stringify(g6.matched));
const g7 = grepMemories('agent', alpha.id, '');
check('D2 空串 → 0 条', g7.matched === 0);

/** ★ 通配符必须被转义：搜 `%` 不能命中全部 */
const g8 = grepMemories('agent', alpha.id, '%');
check('D3 ★ 搜 `%` 不命中全部（被转义成字面量）', g8.matched === 0, `命中 ${g8.matched}，说明 % 被当通配符了`);
const g9 = grepMemories('agent', alpha.id, '_');
check('D4 ★ 搜 `_` 同样被转义', g9.matched === 0, `命中 ${g9.matched}`);

const g10 = grepMemories('agent', alpha.id, 'because of', { limit: 2 });
check('D5 limit 生效：只回 2 条', g10.hits.length === 2, String(g10.hits.length));
check('D6 limit 截断时 matched 仍报真实总数 6', g10.matched === 6, String(g10.matched));

check('D7 排序按新的在前', g10.hits[0].createdAt >= g10.hits[1].createdAt, `${g10.hits[0]?.createdAt} vs ${g10.hits[1]?.createdAt}`);

// ================================================================ E. 工具层（runMemoryTool）
console.log('\n=== E. 工具层回执 ===');
const ctx = { agent: alpha, chatId: 'chat-x', sessionId: 'sess-x' };
const t1 = runMemoryTool('memory_grep', { pattern: 'because of' }, ctx);
check('E1 工具返回 ok', t1.ok === true, JSON.stringify(t1.result).slice(0, 80));
check('E2 result.matched = 6', t1.result.matched === 6, String(t1.result.matched));
check('E3 result.total = 9（这个 agent 自己的）', t1.result.total === 9, String(t1.result.total));
check('E4 ★ 回执写「你这个 agent 的活记忆」不写「全库」', /你这个 agent/.test(t1.result.note ?? ''), t1.result.note);
check('E5 ★ 回执里不出现全库总数 76', !/76/.test(t1.result.note ?? ''), t1.result.note);
check('E6 每条都带 shortId（方便后续 replace）', t1.result.memories.every((m) => typeof m.shortId === 'string' && m.shortId.length === 8));

const t2 = runMemoryTool('memory_grep', { pattern: '' }, ctx);
check('E7 空 pattern → ok:false 且说清怎么办', t2.ok === false && /memory_search/.test(String(t2.result.error)), JSON.stringify(t2.result));

// ================================================================ F. 阴性对照：memory_search 没被改
console.log('\n=== F. 阴性对照：memory_search 行为不变 ===');
const { retrieve } = await import('../apps/server/src/core/memory.ts');
const s1 = retrieve('agent', alpha.id, 'because of', { limit: 20 });
/**
 * ★ memory_search 是**融合检索**（FTS + LIKE + 标签 → RRF），它返回的条数/顺序与 grep 不同，
 *   这条只证明「它还在走老路」——不要求它等于 grep 的 6 条。
 */
check('F1 memory_search 仍可调用并返回结果', Array.isArray(s1) && s1.length > 0, String(s1.length));
/**
 * ★★ F2 这条第一版写错了（一跑就红，且红得没道理）：
 *   我用「返回条数不等于 6」当「没被改成纯字面」的判据 —— 但测试数据里 `because of`
 *   恰好是 FTS 也能精确命中的串，两者本就不该有差别。判据选错了，不是产品坏了。
 *
 *   真正能区分两者的场景是**长查询**：`memory_search` 会 `extractKeys()` 切成 2~4 字碎片
 *   走 FTS，于是「正文里根本没这几个字」的条目也可能命中；`grepMemories` 绝不会。
 */
const longQuery = 'alpha 的推断是不是因为某个原因';
const merged = retrieve('agent', alpha.id, longQuery, { limit: 20 });
const literal = grepMemories('agent', alpha.id, longQuery);
const mergedNoise = merged.filter((h) => !h.memory.text.includes(longQuery)).length;
check('F2 ★ 长查询下 memory_search 仍会带出字面不含的（融合检索没被改坏）', mergedNoise > 0, `噪音 ${mergedNoise} 条；它为 0 说明 memory_search 被切成纯字面了`);
check('F3 ★ 同一长查询 grep 只回字面命中（这里应为 0 条）', literal.matched === 0, String(literal.matched));
check('F4 两者行为可区分 → 证明是两个工具不是同一个', merged.length !== literal.matched, `merged=${merged.length} literal=${literal.matched}`);

// ================================================================ 收尾
const pass = results.filter(Boolean).length;
console.log(`\nmemory_grep：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
