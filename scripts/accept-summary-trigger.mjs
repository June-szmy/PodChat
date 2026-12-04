// 摘要触发 / 三态开关 / 冷却（2026-12-01）
//
// 验的是「累计值改成锚点后积压」这条修复：
//   · 锚点后 <20 条且 <90KB → 不触发
//   · 锚点后 ≥20 条 → 触发
//   · 把锚点推到最新 → 再次不触发（不是看 session 累计 turns/tokens）
//   · summary_mode=off / 全局关 → 不触发；on / 全局开 → 触发
//   · summaryBackoffUntil 未过期 → 不触发
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-summary-trigger.mjs
import { assertIsolated, useDataDir } from './lib/isolate.mjs';

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'summary-trigger-data');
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
const { insertChat, listSessions, appendMessage, patchSessionStats, updateChat } = await import('../apps/server/src/core/repo.ts');
const { shouldSummarize, summaryBacklog } = await import('../apps/server/src/core/summarize.ts');
const { writeSummaryAuto } = await import('../apps/server/src/core/summaryswitch.ts');

console.log('\n=== 摘要触发：锚点积压 / 三态开关 / 冷却 ===\n');

const chat = insertChat({ kind: 'group', title: 'trigger-test', members: [] });
const session = listSessions(chat.id)[0];
const sid = session.id;
let seq = 0;

function add(n) {
  for (let i = 0; i < n; i++) {
    seq++;
    appendMessage({
      chatId: chat.id,
      sessionId: sid,
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      status: 'done',
      body: { text: `消息 ${seq}` },
    });
  }
}

add(19);
ok('锚点后 19 条 → 不触发', shouldSummarize(sid) === false, `backlog=${summaryBacklog(sid)}`);
add(1);
ok('锚点后 20 条 → 触发', shouldSummarize(sid) === true, `backlog=${summaryBacklog(sid)}`);

// 模拟摘完：锚点推到最新
const last = getDb().prepare("SELECT MAX(seq) AS s FROM messages WHERE session_id=?").get(sid).s;
getDb().prepare('UPDATE sessions SET summary_until_seq=? WHERE id=?').run(last, sid);
ok('锚点推到最新 → 不再触发（不是看 session 累计）', shouldSummarize(sid) === false, `backlog=${summaryBacklog(sid)}`);

add(20);
ok('锚点后又积 20 条 → 再触发', shouldSummarize(sid) === true, `backlog=${summaryBacklog(sid)}`);

// 单会话 off
updateChat(chat.id, { rules: { summary_mode: 'off' } });
ok('summary_mode=off → 不触发', shouldSummarize(sid) === false, '');
updateChat(chat.id, { rules: { summary_mode: 'on' } });
ok('summary_mode=on → 触发', shouldSummarize(sid) === true, '');

// 全局关 + inherit
updateChat(chat.id, { rules: { summary_mode: 'inherit' } });
writeSummaryAuto(false);
ok('全局关 + inherit → 不触发', shouldSummarize(sid) === false, '');
writeSummaryAuto(true);
ok('全局开 + inherit → 触发', shouldSummarize(sid) === true, '');

// 失败冷却
patchSessionStats(sid, { summaryBackoffUntil: Date.now() + 60_000 });
ok('冷却期内（summaryBackoffUntil 未到）→ 不触发', shouldSummarize(sid) === false, '');
patchSessionStats(sid, { summaryBackoffUntil: 0 });
ok('冷却结束 → 恢复触发', shouldSummarize(sid) === true, '');

try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n摘要：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
