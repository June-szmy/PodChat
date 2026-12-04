// 群规则「全局默认 / 每群跟随」验收（2026-12-01）
//
// 验的是三件事：
//   · 新群默认 inherit、存量群（没有 rules_mode 字段）默认 custom
//   · inherit 群吃全局策略；custom 群不受全局影响
//   · 刹车 / 模型档 / 摘要开关永远单群，全局写入不能覆盖
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-rules-scope.mjs
import { assertIsolated, useDataDir } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'rules-scope-data');
useDataDir(DATA);
assertIsolated();
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
}

const { getDb } = await import('../apps/server/src/db/index.ts');
const { insertChat, getChat, updateChat, chatRules, readGlobalRules, writeGlobalRules } = await import('../apps/server/src/core/repo.ts');

console.log('\n=== 群规则：全局默认 / 每群跟随 ===\n');

const gNew = insertChat({ kind: 'group', title: '新群', members: [] });
ok('新群默认 rules_mode=inherit', chatRules(getChat(gNew.id)).rules_mode === 'inherit', chatRules(getChat(gNew.id)).rules_mode);

const dm = insertChat({ kind: 'dm', title: null, members: [] });
ok('DM 默认 rules_mode=custom（不吃群规则）', chatRules(getChat(dm.id)).rules_mode === 'custom', chatRules(getChat(dm.id)).rules_mode);

const gExplicit = insertChat({ kind: 'group', title: '建群时就带了规则', members: [], rules: { pool_size: 4 } });
ok('建群时显式带 rules → custom（不被 inherit 吞掉）', chatRules(getChat(gExplicit.id)).rules_mode === 'custom' && chatRules(getChat(gExplicit.id)).pool_size === 4, `${chatRules(getChat(gExplicit.id)).rules_mode}/${chatRules(getChat(gExplicit.id)).pool_size}`);

writeGlobalRules({ pool_size: 5, agent_can_pass: true });
ok('全局规则能写（pool_size=5）', readGlobalRules().pool_size === 5, String(readGlobalRules().pool_size));
ok('inherit 群吃到全局 pool_size=5', chatRules(getChat(gNew.id)).pool_size === 5, String(chatRules(getChat(gNew.id)).pool_size));

const gCustom = insertChat({ kind: 'group', title: '独立群', members: [], rules: { rules_mode: 'custom', pool_size: 2 } });
writeGlobalRules({ pool_size: 7, agent_can_pass: false });
ok('custom 群不被全局改（pool_size=2）', chatRules(getChat(gCustom.id)).pool_size === 2, String(chatRules(getChat(gCustom.id)).pool_size));
ok('inherit 群跟着全局变（pool_size=7）', chatRules(getChat(gNew.id)).pool_size === 7, String(chatRules(getChat(gNew.id)).pool_size));
ok('inherit 群也吃到 agent_can_pass=false', chatRules(getChat(gNew.id)).agent_can_pass === false, String(chatRules(getChat(gNew.id)).agent_can_pass));

// 刹车 / 模型档 / 摘要：永远单群
updateChat(gNew.id, { rules: { ...chatRules(getChat(gNew.id)), safe_mode: true, safe_mode_reason: '本地测试' } });
writeGlobalRules({ pool_size: 3, safe_mode: false, model_tier: 'alt', summary_mode: 'off' });
const after = chatRules(getChat(gNew.id));
ok('全局写 safe_mode 不覆盖本群刹车', after.safe_mode === true && after.safe_mode_reason === '本地测试', String(after.safe_mode));
ok('全局写 model_tier 不覆盖本群档位', after.model_tier !== 'alt', String(after.model_tier));
ok('全局写 summary_mode 不覆盖本群摘要开关', after.summary_mode === 'inherit', String(after.summary_mode));

// 存量群：raw JSON 里没有 rules_mode → custom（行为不变）
const legacy = insertChat({ kind: 'group', title: '存量群', members: [] });
getDb().prepare('UPDATE chats SET rules_json = ? WHERE id = ?').run(JSON.stringify({ pool_size: 9 }), legacy.id);
ok('存量群没有 rules_mode → custom', chatRules(getChat(legacy.id)).rules_mode === 'custom', chatRules(getChat(legacy.id)).rules_mode);
ok('存量群不被全局 pool_size 改', chatRules(getChat(legacy.id)).pool_size === 9, String(chatRules(getChat(legacy.id)).pool_size));

try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n群规则：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
