// 生成「更新记录」文件（放进发布目录 + 打进便携包里）
//
// 为什么单独一份：RELEASE-NOTES.txt 是「怎么验包」的说明，用户下载时要看的；
// **更新记录**是「这一版改了什么」，两份混在一起谁都不好读。
// 内容取自 docs/changelogs/CHANGELOG-v<ver>.md 的头部摘要 —— 不手抄，免漂。
//
// 用法：node scripts/make-update-notes.mjs --ver v0.21.15 [--out <目录>] [--author <署名>]
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};

const dbIndex = fs.readFileSync(path.join(ROOT, 'apps/server/src/db/index.ts'), 'utf8');
const design = argOf('--ver', dbIndex.match(/DESIGN_VERSION\s*=\s*'([^']+)'/)?.[1] ?? '');
if (!design) {
  console.error('[notes] 读不到版本');
  process.exit(1);
}
const ver = design.replace(/^v/, '');
const outDir = argOf('--out', path.join(ROOT, 'backups', 'release', design));

const changelog = path.join(ROOT, 'docs', 'changelogs', `CHANGELOG-${design}.md`);
if (!fs.existsSync(changelog)) {
  console.error(`[notes] 找不到 ${path.relative(ROOT, changelog)}`);
  process.exit(1);
}
const src = fs.readFileSync(changelog, 'utf8');

/** 从 changelog 里抽「0. 一句话」那节 → 当更新记录的开头；再抽 1./2. 的表格行 */
function section(title) {
  const start = src.indexOf(title);
  if (start < 0) return '';
  const rest = src.slice(start + title.length);
  const end = rest.search(/\n## /);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

const oneLine = section('## 0. 一句话') || section('## 1. 一句话') || section('## 一句话');
const author = argOf('--author', '').trim()
  || src.split(/\r?\n/).slice(0, 15).join('\n').match(/\bby\s+([^\s·•（）()，,。;；]+)/i)?.[1]?.trim()
  || '';
const lines = [
  `PodChat ${design} 更新记录`,
  '',
  '── 这一版改了什么 ──',
  '',
  oneLine,
  '',
];

/**
 * 再抓「七个接线洞」那张表（序号 + 谁的发现 + 修法），
 * 这是用户最想看的部分：到底修了哪些真问题。
 * ★ 序号是 ①②③ 这类圈号，不是阿拉伯数字 —— 别拿 /^\d+$/ 过滤（第一次就栽在这）。
 */
const holes = [];
const holesStart = src.indexOf('## 2. 七个接线洞');
const holesEnd = holesStart >= 0 ? src.indexOf('\n## ', holesStart + 5) : -1;
if (holesStart >= 0) {
  const block = src.slice(holesStart, holesEnd < 0 ? undefined : holesEnd);
  const rowRe = /^\|\s*(?:\*\*)?([①-⑳])[^|]*\|([^|]*)\|([^|]*)\|([^|]*)\|/gm;
  let m;
  while ((m = rowRe.exec(block))) {
    const [, no, what, who, fix] = m;
    const clean = (s) => s.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
    holes.push(`  ${no} ${clean(what)}`);
    holes.push(`     发现：${clean(who)}`);
    holes.push(`     修法：${clean(fix)}`);
  }
}
if (holes.length) {
  lines.push('── 修掉的接线洞 ──', '', ...holes, '');
}

lines.push(
  '── 怎么验 ──',
  '',
  '  详见同目录的 RELEASE-NOTES.txt（SHA256 + 签名校验，双击 verify-release.cmd）。',
  '',
  '── 完整记录 ──',
  '',
  `  docs/changelogs/CHANGELOG-${design}.md（仓库内）`,
);
if (author) lines.push('', `— by ${author}`);

fs.mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, `UPDATE-NOTES-${design}.txt`);
fs.writeFileSync(target, lines.join('\r\n'), 'utf8');
console.log(`[notes] 写出 ${path.relative(ROOT, target)}（${fs.statSync(target).size} 字节）`);
