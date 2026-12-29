// v1.2 验收 · memory_rethink 字数上限（描述有数字 + 超限报错而不是截断）
//
// 背景（DESIGN-20261203-v1.2 §3.4）：
//   交接 `HANDOFF-20261203-1030-接手.md` §3 第 4 条说「字数上限没写进工具描述」——
//   **这条成立**：description 里一个字没提上限。
//   但「超限是截断还是报错也没说清」这半句，**实现上早就选了报错**（`writeCoreBlock` 的
//   `text.length > def.limit` 直接返回 `{ok:false}`）。所以本套件真正的验收点是：
//     ① 描述里有数字与「超限会报错」
//     ② 超限**真的**被拒，且 `memories` 里原文**一个字没动**（证明不是截断）
//     ③ 限内能正常写入且内容一字不差
//     ④ 三段各自的上限都生效（800 / 2500 / 1500）
//
// 用法：npx tsx scripts/accept-memory-rethink.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ 必须在任何服务端模块之前

import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_TOOLS } from '../apps/server/src/core/tools.ts';
import { writeCoreBlock, readCoreBlocks, CORE_BLOCKS } from '../apps/server/src/core/memory.ts';
import { CORE_LIMIT_DEFAULTS } from '../apps/server/src/core/core-limits.ts';
import { insertAgent } from '../apps/server/src/core/repo.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'memory-rethink-data');
/** ★ 开跑前清库：上一次跑完留下的 agents.handle 会让 insertAgent 撞 UNIQUE */
fs.rmSync(DATA, { recursive: true, force: true });
useDataDir(DATA);
assertIsolated();

const results = [];
function check(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : `  ← ${detail}`}`);
}

// ================================================================ A. 描述
console.log('=== A. 工具描述写了上限与行为 ===');
const def = MEMORY_TOOLS.find((d) => d.name === 'memory_rethink');
check('A1 存在 memory_rethink 定义', !!def);
const desc = def?.description ?? '';
check('A2 描述里有 relation 的 2500', desc.includes('2500'), desc.slice(0, 120));
check('A3 描述里有 rules 的 1500', desc.includes('1500'), desc.slice(0, 120));
check('A4 描述里明说「超限会报错」', /超限.*报错|报错.*超限/.test(desc), desc);
check('A5 描述里明说不是截断', desc.includes('不是截断') || desc.includes('不是部分'), desc);
/** ★ 阴性对照：旧描述里没有数字，这条证明改动是真的生效了，不是原本就有 */
check('A6 描述比旧版长（旧版没有任何字数）', desc.length > 110, `len=${desc.length}`);

// ================================================================ B. 三段上限
console.log('\n=== B. 三段上限各自生效（800 / 2500 / 1500）===');
const limits = Object.fromEntries(CORE_BLOCKS.map((d) => [d.block, d.limit]));
check('B1 persona 默认上限 800（归属 CORE_LIMIT_DEFAULTS）', CORE_LIMIT_DEFAULTS.persona === 800, String(CORE_LIMIT_DEFAULTS.persona));
check('B2 relation 上限 2500', limits.relation === 2500, String(limits.relation));
check('B3 rules 上限 1500', limits.rules === 1500, String(limits.rules));

// ================================================================ C. 超限被拒（不是截断）
console.log('\n=== C. 超限报错，原文一字不动 ===');
const agent = insertAgent({
  name: 'RethinkProbe',
  handle: 'rethink-probe',
  persona: '',
});

// 先写一个限内的小块，记下原文
const small = '规则一：说话简短。';
const w1 = writeCoreBlock(agent.id, 'rules', small, { by: 'agent' });
check('C1 限内写入成功', w1.ok === true, w1.error);

const before = readCoreBlocks(agent).find((b) => b.block === 'rules')?.text ?? '';
check('C2 写入后内容一字不差', before === small, JSON.stringify(before));

// 再写一个超限的（1501 字）
const tooLong = '规'.repeat(1501);
const w2 = writeCoreBlock(agent.id, 'rules', tooLong, { by: 'agent' });
check('C3 超限被拒（ok:false）', w2.ok === false, JSON.stringify(w2));
check('C4 报错里带上限 1500', String(w2.error).includes('1500'), String(w2.error));
check('C5 报错里带实际字数 1501', String(w2.error).includes('1501'), String(w2.error));

const after = readCoreBlocks(agent).find((b) => b.block === 'rules')?.text ?? '';
check('C6 ★ 超限后原文**没被截断**（还是原来那句）', after === small, JSON.stringify(after).slice(0, 80));
check('C7 ★ 没被塞进 1500 字的截断版', after !== tooLong.slice(0, 1500));

// ================================================================ D. 边界：正好等于上限
console.log('\n=== D. 边界 ===');
const exactly = '规'.repeat(1500);
const w3 = writeCoreBlock(agent.id, 'rules', exactly, { by: 'agent' });
check('D1 正好 1500 字能写入（上限含等号）', w3.ok === true, w3.error);
const stored = readCoreBlocks(agent).find((b) => b.block === 'rules')?.text ?? '';
check('D2 1500 字原样存下，一个字不少', stored.length === 1500 && stored === exactly, `len=${stored.length}`);

const w4 = writeCoreBlock(agent.id, 'rules', '规'.repeat(1499), { by: 'agent' });
check('D3 1499 字也能写入', w4.ok === true, w4.error);

// ================================================================ E. relation 段同样生效
console.log('\n=== E. relation 段同一判定 ===');
const r1 = writeCoreBlock(agent.id, 'relation', '约'.repeat(2501), { by: 'agent' });
check('E1 relation 超 2500 被拒', r1.ok === false, JSON.stringify(r1));
check('E2 报错带 2500', String(r1.error).includes('2500'), String(r1.error));
const r2 = writeCoreBlock(agent.id, 'relation', '约'.repeat(2500), { by: 'agent' });
check('E3 relation 正好 2500 能写入', r2.ok === true, r2.error);

// ================================================================ F. persona 护栏仍在（回归）
console.log('\n=== F. persona 护栏没被改坏（回归）===');
const p1 = writeCoreBlock(agent.id, 'persona', '新人格', { by: 'agent' });
check('F1 agent 改 persona 仍被拒', p1.ok === false, JSON.stringify(p1));
check('F2 拒绝原因是 persona 归属', String(p1.error).includes('persona'), String(p1.error));

// ================================================================ 收尾
const pass = results.filter(Boolean).length;
console.log(`\nrethink 字数上限：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
