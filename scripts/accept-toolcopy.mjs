// accept-toolcopy —— 工具描述与返回的 6 条缺陷修正（v1.1 批 2）
//
// 每一条都对应一个**已核实的缺陷**（不是「有人说过」）：
//   A `read_file` 读本地文件被包成「外部网页内容」 → 按根分流围栏
//   B 提示词里还写着已删除的 `send_sticker`
//   C `because of 1,2,4` 被写进记忆正文（永久污染检索）
//   D `write_file` 描述只写 `self/`，实际能写发布区
//   E `read_file` 的 `limit` 语义两处矛盾
//   F 注入块只给序号、不给 id → 给后 8 位 + 唯一后缀匹配
//
// ★ 全静态断言（读源码/读 schema 常量），不起服务 —— 这些都是「文案与规则」，
//   真跑一遍模型反而验不到（模型不会告诉你「你描述写错了」）。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { turnSource } from './lib/source.mjs'; // ★ v1.9.4 R2a：turn 拆成目录后读整棵树

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const read = (p) => fs.readFileSync(p, 'utf8');
const turn = turnSource();
const filetools = read('apps/server/src/core/filetools.ts');
const context = read('apps/server/src/core/context.ts');
const reflect = read('apps/server/src/core/reflect.ts');
const memory = read('apps/server/src/core/memory.ts');
const tools = read('apps/server/src/core/tools.ts');

// 从这里往下的断言都只匹配**代码行**，不匹配注释/文档串。
// 起因：`accept-toolcopy` 第一版有三条假红 —— 断言命中的是**解释历史 bug 的注释**
// （例如注释里写着「以前是 `withRef = `${text}（because of …）``」来说明改了什么），
// 那不是缺陷残留，是变更记录。**断言要读行为，不读注释。**
function codeLines(src) {
  return src
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      if (t.startsWith('//')) return false; // 行注释
      if (t.startsWith('*')) return false; // JSDoc 续行
      if (t.startsWith('/*')) return false; // 块注释开头
      if (t.startsWith('*/')) return false;
      return true;
    })
    .join('\n');
}

const code = {
  turn: codeLines(turn),
  filetools: codeLines(filetools),
  context: codeLines(context),
  reflect: codeLines(reflect),
  memory: codeLines(memory),
  tools: codeLines(tools),
};

console.log('\n--- A. read_file 的围栏按根分流 ---');
ok('有 shared 专用围栏常量', turn.includes('SHARED_OPEN') && turn.includes('共享区里的内容'));
ok('有 extra 专用围栏常量', turn.includes('EXTRA_OPEN') && turn.includes('额外只读区'));
ok('★ 按路径前缀选围栏', /function wrapForReadResult/.test(code.turn) && code.turn.includes("startsWith('shared/')"));
ok('★ 文件工具不再无条件 wrapUntrusted', !/renderFileOutcomeForModel\(o as never, wrapUntrusted\)/.test(code.turn));
ok('web 工具仍走 UNTRUSTED', /wrapUntrusted\(renderWebOutcomeForModel\(o\)\)/.test(code.turn));

console.log('\n--- B. 不再提已删除的 send_sticker ---');
ok(
  '★ 代码里不再出现 send_sticker（注释里的变更记录不算）',
  !code.context.includes('send_sticker'),
  code.context.includes('send_sticker') ? '代码里还有' : '已清',
);
ok('替代文案说清「写错名字会显示成普通文字」', code.context.includes('显示成普通文字'));

console.log('\n--- C. because of 不再写进记忆正文 ---');
ok(
  '★★ 代码里不再把 because 拼进 text（`withRef = text`）',
  /const withRef = text;/.test(code.reflect) && !/withRef = `\$\{text\}/.test(code.reflect),
  /withRef = `\$\{text\}/.test(code.reflect) ? '还在拼' : '已拆',
);
ok('引用编号存进 provenance.because', code.reflect.includes('because: becauseNums'));
ok('Memory.provenance 类型有 because 字段', /because\?: number\[\]/.test(memory));

console.log('\n--- D. write_file 描述写清两个根 ---');
ok('★ 描述提到 shared/agents/<发布名>', /shared\/agents\//.test(filetools.slice(filetools.indexOf("name: 'write_file'"))));
ok('路径参数说明也写了两个根', /shared\/agents\/<你的发布名>\//.test(filetools));

console.log('\n--- E. read_file 的 limit 语义统一 ---');
{
  const seg = filetools.slice(filetools.indexOf("name: 'read_file'"), filetools.indexOf("name: 'stat'"));
  const segCode = codeLines(seg);
  ok('★ limit 描述说清「行数 vs 字节预算」', seg.includes('字节预算') && seg.includes('5000'));
  ok(
    '★ 生效文案里没有「默认读到底」这种矛盾说法',
    !segCode.includes('默认读到底'),
    segCode.includes('默认读到底') ? '还有' : '已清（注释里保留历史说明）',
  );
  ok('告诉模型读更多要调设置', seg.includes('单次读取'));
}

console.log('\n--- F. 注入块给 id + 唯一后缀匹配 ---');
ok('★ 注入行给**后 8 位**', /slice\(-8\)/.test(code.context));
ok('★★ 不是前缀（ULID 前 10 位是时间戳）', !/id\.slice\(0, 8\)/.test(code.context));
ok('有 findMemoryByShortId', /export function findMemoryByShortId/.test(code.memory));
ok('★ 后缀匹配用 substr(id, -n)', /substr\(id, -\?\)/.test(code.memory));
ok('★ 歧义报 ambiguous 并给候选', /error: 'ambiguous'/.test(code.memory) && /candidates/.test(code.memory));
ok('replace 走短 id 解析', /findMemoryByShortId\('agent', agent\.id, rawRef\)/.test(code.tools));
ok('forget 也走短 id 解析', (code.tools.match(/findMemoryByShortId\('agent', agent\.id, rawRef\)/g) ?? []).length >= 2);
ok('注入行超长加「…」', code.context.includes("? '…' : ''") || /'…' : ''/.test(code.context));

console.log('\n--- 附：描述文案 ---');
ok('memory_search 说清「少于 3 字会退化」', code.tools.includes('少于 3 个字') || code.tools.includes('少于 3 字'));
ok('importance 给了锚点例子', /闲聊梗 ≈ 0\.3/.test(code.tools));

const bad = results.filter((r) => !r.pass);
console.log(`工具描述缺陷：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  process.exit(1);
}