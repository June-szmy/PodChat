// accept-memory-extend —— C8：`extension` 合并时别再丢 tags / importance（v1.9.3 · R1.5）
//
// 病灶（KNOWN-ISSUES §一 #4）：
//   `replaceMemory()` 只 `UPDATE memories SET text=?` —— 一条记忆被「扩展」之后，
//   这次新加的信息对应的**标签**与**权重**直接消失；FTS 还拿**旧** tags 重建索引。
//   于是「新内容搜不到」而「旧标签还在」。
//
// 这条断言分两层（缺一层就等于没修）：
//   ① 纯函数 + 真 SQLite：合并规则（并集去重、重要度取 max、FTS 跟着重建）；
//   ② 三个 extension 调用点**真的把新标签传下去了** —— 规则对了但没人传，界面上照样丢。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-memory-extend.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ 必须是第一条（防写脏 live 库）

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'mem-extend-data');
useDataDir(DATA);
assertIsolated();
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* 上一轮可能还占着句柄 */
}

const mem = await import('../apps/server/src/core/memory.ts');
const dbmod = await import('../apps/server/src/db/index.ts');
dbmod.getDb(); // 触发开库 + 迁移（DB 句柄在 db/index.ts，memory.ts 不对外导出）

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const code = (p) => fs.readFileSync(p, 'utf8');
const toolsSrc = code('apps/server/src/core/tools.ts');
const agentsSrc = code('apps/server/src/api/routes/agents.ts');
const reflectSrc = code('apps/server/src/core/reflect.ts');
const memorySrc = code('apps/server/src/core/memory.ts');

console.log('\n=== v1.9.3 验收：extension 合并（C8）===\n');

console.log('--- ① 纯函数：标签合并规则 ---');
{
  const got = mem.mergeMemoryTags(['a', 'b'], ['b', ' c ', '', '  ', 'a', 'd']);
  ok('★★ 并集去重 + trim + 丢空串', JSON.stringify(got) === JSON.stringify(['a', 'b', 'c', 'd']), JSON.stringify(got));
  ok('★ 旧标签顺序在前面（合并不会把旧标签挪走）', got[0] === 'a' && got[1] === 'b', JSON.stringify(got));
  ok('★ 空的新标签不改动旧条', JSON.stringify(mem.mergeMemoryTags(['x'], [])) === '["x"]');
  ok('★ 不截断（截断等于丢旧标签）', mem.mergeMemoryTags(new Array(13).fill('t').map((_, i) => `t${i}`), ['z']).length === 14);
}

console.log('\n--- ② 真 SQLite：扩展一条记忆 ---');
const agentId = 'agent_extend_test';
const oldText = '老大喜欢喝可乐';
const first = mem.insertMemory({ ownerKind: 'agent', ownerId: agentId, text: oldText, tags: ['a', 'b'], importance: 0.4 });
ok('准备：插入一条（tags=a,b / importance=0.4）', first.tags.join(',') === 'a,b' && Math.abs(first.importance - 0.4) < 1e-9, JSON.stringify({ tags: first.tags, imp: first.importance }));

const newText = '老大喜欢喝可乐，还喜欢喝雪碧';
const verdict = mem.dedupe('agent', agentId, newText);
ok('★★ 判重把它认成 extension（不是 new / duplicate）', verdict.kind === 'extension', JSON.stringify({ kind: verdict.kind, reason: verdict.reason }));

const r1 = mem.replaceMemory(first.id, newText, '扩展：测试', { addTags: ['b', 'deepseek'], importance: 0.9 });
ok('扩展成功', r1.ok === true, JSON.stringify(r1.error ?? ''));
ok(
  '★★ 合并后 tags = a,b,deepseek（并集，不是替换成 b,deepseek）',
  r1.memory.tags.join(',') === 'a,b,deepseek',
  JSON.stringify(r1.memory.tags),
);
ok('★★ 重要度取 max（0.4 → 0.9）', Math.abs(r1.memory.importance - 0.9) < 1e-9, String(r1.memory.importance));

const r2 = mem.replaceMemory(first.id, newText + '。', '扩展：测试再扩', { addTags: ['d'], importance: 0.2 });
ok(
  '★ 新内容的重要度更低时**不压低旧值**（仍是 0.9）',
  Math.abs(r2.memory.importance - 0.9) < 1e-9,
  String(r2.memory.importance),
);
ok('★ 重要的夹取：给 1.7 → 夹到 1', Math.abs(mem.replaceMemory(first.id, newText + '。。', '扩展：越界', { addTags: [], importance: 1.7 }).memory.importance - 1) < 1e-9);

console.log('\n--- ③ FTS 跟着重建（不是只改了 tags_json）---');
{
  const db = dbmod.getDb();
  const row = db
    .prepare('SELECT tags FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)')
    .get(first.id);
  ok(
    '★★ FTS 行里的 tags 是**合并后**的（a b deepseek d）',
    String(row?.tags ?? '').trim().split(/\s+/).join(' ') === 'a b deepseek d',
    JSON.stringify(row),
  );
  /**
   * ★ 再加一条**检索**断言：只改 `tags_json`、不重建 FTS 时，按新标签是搜不到这条的
   *   （FTS 是独立表，`DELETE + INSERT` 那两句少一句就会假绿）。
   *   ★ 用 ≥3 字的标签查：这套 FTS 是 **trigram** 分词，1~2 字查不到东西（别被它骗成假红）。
   */
  const hit = db
    .prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? LIMIT 5')
    .all('deepseek');
  const memRowid = db.prepare('SELECT rowid FROM memories WHERE id=?').get(first.id).rowid;
  ok('★★ 按**新标签** deepseek 能在 FTS 里命中这条', hit.some((h) => h.rowid === memRowid), `命中 ${hit.length} 行`);
}

console.log('\n--- ④ `memory_replace` 那条显式改写路：不传 addTags 就不动标签 ---');
{
  const r = mem.replaceMemory(first.id, '老大喜欢喝可乐、雪碧、芬达', '纠正：测试显式改写');
  ok('★ tags 一个字节不动', r.memory.tags.join(',') === 'a,b,deepseek,d', JSON.stringify(r.memory.tags));
  ok('★ importance 也不动', Math.abs(r.memory.importance - 1) < 1e-9, String(r.memory.importance));
  ok('★ 版本链有三条 revision（每次改写都留痕）', (() => {
    const n = dbmod.getDb().prepare('SELECT COUNT(*) AS c FROM memory_revisions WHERE memory_id=?').get(first.id);
    return n.c >= 3;
  })());
}

console.log('\n--- ⑤ 三个 extension 调用点真的把新标签传下去了 ---');
{
  // 只读**代码行**：注释里解释「以前怎么丢的」不算缺陷残留
  const codeLines = (src) =>
    src
      .split(/\r?\n/)
      .filter((l) => {
        const t = l.trim();
        return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/'));
      })
      .join('\n');
  const extBlock = (src) => {
    const c = codeLines(src);
    const i = c.indexOf('kind === \'extension\'');
    return i < 0 ? '' : c.slice(i, i + 700);
  };
  ok(
    '★★ memory_insert（tools.ts）的 extension 分支传了 addTags + importance',
    /addTags/.test(extBlock(toolsSrc)) && /importance:\s*typeof args\.importance/.test(extBlock(toolsSrc)),
    extBlock(toolsSrc).match(/addTags[^\n]*/)?.[0] ?? '没找到 addTags',
  );
  ok(
    '★★ 手动补录（agents.ts）的 extension 分支传了 addTags + importance',
    /addTags/.test(extBlock(agentsSrc)) && /importance:\s*typeof req\.body\?\.importance/.test(extBlock(agentsSrc)),
  );
  ok(
    '★★ 反思（reflect.ts）的 extension 分支传了 reflection 标签与权重',
    /addTags:\s*\[?['\s]*reflection/.test(extBlock(reflectSrc)) && /importance:\s*ins\.importance/.test(extBlock(reflectSrc)),
  );
  ok(
    '★ replaceMemory 本身接受 addTags / importance（源码签名）',
    /addTags\?:\s*string\[\]/.test(memorySrc) && /importance\?:\s*number/.test(memorySrc),
  );
}

dbmod.closeDb();
const bad = results.filter((r) => !r.pass);
console.log(`\nextension 合并：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* 删不掉就留着，tmp 会被清 */
}

