// 源码读取工具：把「按路径读源码」的断言收敛到一处。
//
// ★ 2026-12-11 v1.9.2：`api/routes.ts`（3524 行）与 `Settings.tsx`（5029 行）按域/按页签拆成目录后，
//   套件里写死的单文件路径会全部失效。与其在十几个套件里各改一遍，不如只在这里登记目录：
//   拆下一次文件，改一处映射就够。
//
// 为什么是「拼接整棵树」而不是「逐文件提供」：
//   原断言多数是 `/某段代码在不在/` 这种源码级判据，并不关心它落在哪个文件；
//   拼成一份文本后，原正则不必放宽就能继续用（放宽了就等于偷偷降级断言）。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';

/** 仓库根（scripts/lib/ 往上两级） */
export const ROOT = path.resolve(import.meta.dirname, '../..');

/** 递归收集某个目录下指定后缀的相对路径，按忽略大小写字典序排（让子目录 agents/ 紧跟 AgentsTab.tsx） */
function collectRelPaths(baseDir, relPrefix, exts) {
  const out = [];
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const abs = path.join(baseDir, ent.name);
    if (ent.isDirectory()) {
      out.push(...collectRelPaths(abs, rel, exts));
    } else if (exts.some((e) => ent.name.endsWith(e))) {
      out.push(rel);
    }
  }
  return out;
}

/** 把某个目录下的源码（含子目录）按路径顺序拼成一份文本（默认 .ts/.tsx） */
export function readTree(relDir, exts = ['.ts', '.tsx']) {
  const dir = path.join(ROOT, relDir);
  const names = collectRelPaths(dir, '', exts).sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
  const parts = names.map((n) => fs.readFileSync(path.join(dir, n), 'utf8'));
  // 分隔符带文件名，报错时能看出是哪个文件（不进正则匹配面：用注释形式）
  return parts.map((t, i) => `\n// ==== ${names[i]} ====\n${t}`).join('');
}

/** 服务端路由文件树（v1.9.2 起是 api/routes/*.ts） */
export function serverRoutes() {
  return readTree('apps/server/src/api/routes');
}

/** 设置页页签文件树（v1.9.2 起是 components/settings/*.tsx） */
export function settingsTabs() {
  return readTree('apps/web/src/components/settings');
}

/** 单 turn 状态机文件树（v1.9.4 R2a 起是 core/turn.ts + core/turn/*.ts） */
export function turnSource() {
  return `\n// ==== turn.ts ====\n${readFile('apps/server/src/core/turn.ts')}${readTree('apps/server/src/core/turn')}`;
}

/** 单个文件（相对仓库根） */
export function readFile(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}
