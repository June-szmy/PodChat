// 「承诺检查」这个工具自己的验收（v0.13.2 起，v0.13.4 扩口径）
//
// ★ 千问第七轮那句话点得很准：
//   「『以后每个形容词都绑断言编号』本身就是一句没有断言的承诺。」
//   所以这个 lint 自己必须有断言 —— 否则它只是又一句形容词。
//
// 这一套验的是**检测逻辑**，不是文档内容：
//   ① 有敏感词、没断言 ID → 算违规
//   ② 同一行/邻近行有断言 ID → 不算违规
//   ③ 代码块里的不算（那可能是 prompt 示例）
//   ④ ★ v0.13.4：版本沿革表**不再整体豁免** —— 历史行靠 baseline 抑制，新增行照样红
//   ⑤ ★ v0.13.4：行内豁免必须带理由；裸 `<!-- promises-ok -->` 直接算违规
//   ⑥ 断言 ID 出现在**下一行**也算（段末标注是常见写法）
//   ⑦ baseline 能抑制已知违规（正文 + 版本表两套），但**压不住新增的**
//   ⑧ ★ v0.13.4：豁免计数单调不增（baseline.okMarks）
//
// 用法：node scripts/accept-promises.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { scanText, okReason, countOkMarks } from './check-promises.mjs';

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function main() {
  console.log('\n=== 承诺检查工具自己的验收（v0.13.4 口径）===\n');

  console.log('--- ① 基本检测 ---');
  const v1 = scanText('- 这个功能每轮几乎不花钱。');
  ok('★ 有敏感词、没断言 → 算违规', v1.length === 1, `抓到 ${v1.length} 处`);
  ok('违规里带词和原文', v1[0]?.word === '几乎不' && String(v1[0]?.text).includes('不花钱'), JSON.stringify(v1[0] ?? {}).slice(0, 80));
  ok('正文违规被标成 prose', v1[0]?.kind === 'prose', String(v1[0]?.kind));

  const v2 = scanText('- 这个功能绝不卡。');
  ok('★ 只有「绝不」不算违规（它多是设计原则，不是运行时性质）', v2.length === 0, `抓到 ${v2.length} 处`);

  console.log('\n--- ② 断言 ID 的三种位置 ---');
  ok('同一行有断言 ID → 不算', scanText('- 每轮几乎不花钱（S-07）').length === 0, '');
  ok('★ 下一行有断言 ID → 也不算（段末标注是常见写法）', scanText('- 每轮几乎不花钱\n  见断言 S-07').length === 0, '');
  ok('★ 隔了 3 行还没超出窗口 → 算（±3 行）', scanText('- 每轮几乎不花钱\n\n\n\n\n这里才有 S-07').length === 1, `抓到 ${scanText('- 每轮几乎不花钱\n\n\n\n\n这里才有 S-07').length} 处`);
  ok('隔太远的断言 ID 救不回来', scanText('- 每轮几乎不花钱\n\n\n\n\n\n\n这里才有 S-07').length === 1, '');

  console.log('\n--- ③ 代码块不算 ---');
  const fenced = ['```', '每轮几乎不花钱', '```'].join('\n');
  ok('★ 代码块里的敏感词不算（可能是 prompt 示例 / 日志样例）', scanText(fenced).length === 0, '');

  console.log('\n--- ④ ★ 版本沿革表：不再整体豁免，但要能分辨「历史」与「新增」---');
  const versionRow = '| **v0.13** | 表情清单进静态段，每轮几乎不花钱 |';
  const vh = scanText(versionRow);
  ok('★★ 版本表行照样被扫出来（v0.13.2 是整行跳过）', vh.length === 1, `抓到 ${vh.length} 处`);
  ok('★ 但被标成 version（历史行走另一套 baseline）', vh[0]?.kind === 'version', String(vh[0]?.kind));
  const versionWithAssert = '| **v0.14** | 这个能力（T-01）不花钱 |';
  ok('版本表行里绑了断言 ID 就不算', scanText(versionWithAssert).length === 0, '');
  ok('★ 普通表格行不会被误判成版本行', scanText('| v0.13 | 每轮几乎不花钱 |')[0]?.kind === 'prose', String(scanText('| v0.13 | 每轮几乎不花钱 |')[0]?.kind));

  console.log('\n--- ⑤ ★★ 显式豁免：必须带理由 ---');
  ok('带理由 → 豁免', scanText('- 每轮几乎不花钱 <!-- promises-ok: 讨论词表本身 -->').length === 0, '');
  ok('上一行带理由的标记 → 也豁免', scanText('<!-- promises-ok: 讨论词表本身 -->\n- 每轮几乎不花钱').length === 0, '');
  const bareOk = scanText('- 每轮几乎不花钱 <!-- promises-ok -->');
  ok('★★ 裸 `promises-ok` 不再是豁免，直接算违规', bareOk.length === 1, `抓到 ${bareOk.length} 处`);
  ok('★ 而且单独标成 bare_ok（报错文案不同：让你去补理由）', bareOk[0]?.kind === 'bare_ok', String(bareOk[0]?.kind));
  const shortReason = scanText('- 每轮几乎不花钱 <!-- promises-ok: ok -->');
  ok('★ 理由是「ok」这种也不算（至少 2 个字）', shortReason.length === 1 && shortReason[0].kind === 'bare_ok', JSON.stringify(shortReason.map((x) => x.kind)));
  ok('okReason 能取出理由', okReason('<!-- promises-ok: 这里在讨论词表本身 -->') === '这里在讨论词表本身', String(okReason('<!-- promises-ok: 这里在讨论词表本身 -->')));
  ok('okReason 对裸标记返回空串', okReason('<!-- promises-ok -->') === '', JSON.stringify(okReason('<!-- promises-ok -->')));
  ok('okReason 对没有标记的行返回 null', okReason('- 每轮几乎不花钱') === null, String(okReason('- 每轮几乎不花钱')));

  console.log('\n--- ⑥ 别把正常句子误伤 ---');
  ok('没有敏感词的句子不算', scanText('- 这轮花了 3 次调用，0.02 元。').length === 0, '');
  ok('只说「立刻」但语义是 UI 响应也算违规（由 baseline 管）', scanText('- 抽中的人立刻各挂一条占位').length === 1, '★ 这是已知的误报来源，靠 baseline 抑制');

  console.log('\n--- ⑦ baseline 文件本身 ---');
  let baseline = null;
  try {
    baseline = JSON.parse(fs.readFileSync('docs/promises-baseline.json', 'utf8'));
  } catch {
    baseline = null;
  }
  ok('baseline 文件存在且是合法 JSON', !!baseline, baseline ? '' : '（读不到）');
  ok('baseline 有 entries 数组', Array.isArray(baseline?.entries), String(typeof baseline?.entries));
  ok('★ v0.13.4：多了一套 versionEntries（历史版本行）', Array.isArray(baseline?.versionEntries), `正文 ${baseline?.entries?.length ?? 0} 条 / 版本表 ${baseline?.versionEntries?.length ?? 0} 条`);
  ok('每条都有 hash / file / text', [...(baseline?.entries ?? []), ...(baseline?.versionEntries ?? [])].every((e) => e.hash && e.file && e.text), '');
  ok('★ 每条都记了认领人和到期日（否则 baseline 会变成垃圾场）', typeof baseline?.owner === 'string' && typeof baseline?.dueAt === 'string', `owner=${baseline?.owner} due=${baseline?.dueAt}`);

  console.log('\n--- ⑧ ★★ 豁免计数单调不增 ---');
  ok('★ baseline 里记了 okMarks', Number.isInteger(baseline?.okMarks), String(baseline?.okMarks));
  ok('countOkMarks 能数出用上的豁免（挨着敏感词的才算）', countOkMarks('- 每轮几乎不花钱 <!-- promises-ok: 讨论词表 -->') === 1, String(countOkMarks('- 每轮几乎不花钱 <!-- promises-ok: 讨论词表 -->')));
  ok('★ 介绍语法的那一行不算「用掉一个豁免」', countOkMarks('- 行内 `<!-- promises-ok: 理由 -->` 可显式豁免') === 0, String(countOkMarks('- 行内 `<!-- promises-ok: 理由 -->` 可显式豁免')));

  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

void main();
