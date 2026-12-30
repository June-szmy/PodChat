// v0.21.12 验收 · 孤儿数据（`accept-orphans`）
//
// 六件事：
//   ① `deleteChat()` 一个事务、七张表全清（含 v0.21.12 新补的 `reflect_state`）
//   ② `appendMessage()` **事务内**校验 chat 存在 → 抛 `ChatGoneError('CHAT_GONE')`
//   ③ `appendMessage()` 再校验 agent 存在（chat 还在但成员被删）→ `AGENT_GONE`
//   ④ `nextSeq()` 在事务里分配（同 chat 并发写不撞号）
//   ⑤ `deleteAgent()`：标哨兵不硬删 + 护住原有的 `__forgotten__` + 删 FTS + 记一行名字
//   ⑥ 编排循环遇到 `ChatGoneError` **不炸、不重试**（只 warn）
//
// ★★ 这一套的价值在 ②③⑥ 的**阴性用例**：只验「删干净了」的话，把整段校验删掉照样绿
//   （`deleteChat` 本来就删 messages）—— 必须验「往不存在的 chat 写会被拒」。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-orphans.mjs
//
// Created by Zhili
// Executive Produced by June
import './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { assertIsolated } from './lib/isolate.mjs';
import { serverRoutes, turnSource } from './lib/source.mjs'; // ★ v1.9.2 / v1.9.4：拆成目录后读整棵树

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'orphans-data');
process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`);
}

console.log('\n=== v0.21.12 孤儿数据 ===\n');

const repo = await import('../apps/server/src/core/repo.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const db = getDb();

const ag = repo.insertAgent({ name: '孤儿测A', handle: `orp${Date.now().toString(36)}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });
const chat = repo.insertChat({ kind: 'group', title: '孤儿测试群', members: [ag.id] });
const session = repo.activeSession(chat.id);

function counts() {
  const q = (sql) => db.prepare(sql).get().n;
  return {
    chats: q('SELECT COUNT(*) n FROM chats'),
    messages: q('SELECT COUNT(*) n FROM messages'),
    fts: q('SELECT COUNT(*) n FROM messages_fts'),
    sessions: q('SELECT COUNT(*) n FROM sessions'),
    members: q('SELECT COUNT(*) n FROM chat_members'),
    cursors: q('SELECT COUNT(*) n FROM cursors'),
    reflect: q('SELECT COUNT(*) n FROM reflect_state'),
  };
}

// 造一点内容：两条消息（一条进 FTS）、一个游标、一行 reflect_state
repo.appendMessage({ chatId: chat.id, sessionId: session.id, senderKind: 'user', senderId: 'user:june', kind: 'text', status: 'done', body: { text: '你好呀这是测试' } });
repo.appendMessage({ chatId: chat.id, sessionId: session.id, senderKind: 'agent', senderId: ag.id, kind: 'text', status: 'done', body: { text: '收到收到' } });
repo.setCursor(chat.id, 'user:june', 2);
db.prepare('INSERT INTO reflect_state (chat_id,reflected_upto_seq,turns_since,tokens_since,importance_since,daily_budget_used) VALUES (?,0,0,0,0,0)').run(chat.id);

const before = counts();
ok('★ 造好了：2 条消息 + 2 条 FTS + 1 游标 + 1 reflect_state', before.messages >= 2 && before.cursors >= 1 && before.reflect >= 1, JSON.stringify(before));

// ================================================================ ① deleteChat 全清
console.log('\n--- ① deleteChat：一个事务、七张表全清 ---');
{
  repo.deleteChat(chat.id);
  const after = counts();
  ok('★★ messages 清空（这个会话的）', db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_id=?').get(chat.id).n === 0, '');
  ok('★★ messages_fts 也清空（先 FTS 后 messages，不留残渣）', db.prepare('SELECT COUNT(*) n FROM messages_fts f WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.rowid=f.rowid)').get().n === 0, '');
  ok('★ sessions 清空', db.prepare('SELECT COUNT(*) n FROM sessions WHERE chat_id=?').get(chat.id).n === 0, '');
  ok('★ chat_members 清空', db.prepare('SELECT COUNT(*) n FROM chat_members WHERE chat_id=?').get(chat.id).n === 0, '');
  ok('★ cursors 清空', db.prepare('SELECT COUNT(*) n FROM cursors WHERE chat_id=?').get(chat.id).n === 0, '');
  ok('★★ reflect_state 清空（v0.21.12 新补的那张表）', db.prepare('SELECT COUNT(*) n FROM reflect_state WHERE chat_id=?').get(chat.id).n === 0, '');
  ok('★★ chats 行本身没了', !repo.getChat(chat.id), '');
  ok('★★ 删完之后全库一张孤儿都不剩', (() => {
    const a = counts();
    return a.messages === 0 || db.prepare('SELECT COUNT(*) n FROM messages m WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id=m.chat_id)').get().n === 0;
  })(), '');
}

// ================================================================ ② appendMessage 校验 chat
console.log('\n--- ② 往不存在的 chat 写消息 → 抛 ChatGoneError ---');
{
  const { ChatGoneError } = await import('../apps/server/src/core/repo.ts');
  let err = null;
  try {
    repo.appendMessage({
      chatId: 'NO_SUCH_CHAT',
      sessionId: 'NO_SUCH_SESSION',
      senderKind: 'user',
      senderId: 'user:june',
      kind: 'text',
      status: 'done',
      body: { text: '这条不该写进去' },
    });
  } catch (e) {
    err = e;
  }
  ok('★★ 抛了 ChatGoneError（不是静默写入）', err instanceof ChatGoneError, err ? err.name : '（没抛）');
  ok('★★ code 是 CHAT_GONE', err?.code === 'CHAT_GONE', String(err?.code));
  ok('★ 错误信息里带 chat_id（日志能点名到是哪个）', String(err?.message ?? '').includes('NO_SUCH_CHAT'), String(err?.message ?? ''));
  ok('★★ 库里一行都没多（抛错之前就 rollback 了）', db.prepare("SELECT COUNT(*) n FROM messages WHERE chat_id='NO_SUCH_CHAT'").get().n === 0, '');
  ok('★ messages 总数没变', counts().messages === 0, String(counts().messages));
}

// ================================================================ ③ appendMessage 校验 agent
console.log('\n--- ③ chat 还在但 agent 已被删 → AGENT_GONE ---');
{
  const chat2 = repo.insertChat({ kind: 'group', title: '半活群', members: [ag.id] });
  const ses2 = repo.activeSession(chat2.id);
  // ★ 只删 agent，chat 留着（这正是 deleteAgent 造成的形态）
  db.prepare('DELETE FROM agents WHERE id=?').run(ag.id);
  const { ChatGoneError } = await import('../apps/server/src/core/repo.ts');
  let err = null;
  try {
    repo.appendMessage({
      chatId: chat2.id,
      sessionId: ses2.id,
      senderKind: 'agent',
      senderId: ag.id,
      kind: 'text',
      status: 'done',
      body: { text: '往半活群里写' },
    });
  } catch (e) {
    err = e;
  }
  ok('★★ chat 校验拦不住的那条，被 agent 校验拦住了', err instanceof ChatGoneError, err ? err.name : '（没抛）');
  ok('★★ code 是 AGENT_GONE（区分得出来）', err?.code === 'AGENT_GONE', String(err?.code));
  ok('★★ 阴性对照：system 类 senderId=null 照样写得进去（不误杀）', (() => {
    try {
      const m = repo.appendMessage({
        chatId: chat2.id,
        sessionId: ses2.id,
        senderKind: 'system',
        senderId: null,
        kind: 'system_note',
        status: 'done',
        body: { text: '系统提示' },
      });
      return !!m?.id;
    } catch {
      return false;
    }
  })(), '');
  ok('★ 阴性对照：user 类（user:june）也照样写得进去', (() => {
    try {
      const m = repo.appendMessage({
        chatId: chat2.id,
        sessionId: ses2.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'text',
        status: 'done',
        body: { text: '用户说话' },
      });
      return !!m?.id;
    } catch {
      return false;
    }
  })(), '');
  repo.deleteChat(chat2.id);
}

// ================================================================ ④ nextSeq 在事务里
console.log('\n--- ④ nextSeq 在事务里分配（同 chat 连续写不撞号）---');
{
  const ag2 = repo.insertAgent({ name: '序号测', handle: `seq${Date.now().toString(36)}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });
  const c3 = repo.insertChat({ kind: 'dm', members: [ag2.id] });
  const s3 = repo.activeSession(c3.id);
  const seqs = [];
  for (let i = 0; i < 5; i++) {
    const m = repo.appendMessage({ chatId: c3.id, sessionId: s3.id, senderKind: 'user', senderId: 'user:june', kind: 'text', status: 'done', body: { text: `第 ${i} 条` } });
    seqs.push(m.seq);
  }
  ok('★★ 连续写 5 条，seq 严格 1..5（不撞号、不跳号）', seqs.join() === '1,2,3,4,5', seqs.join());
  repo.deleteChat(c3.id);
  repo.deleteAgent(ag2.id);
}

// ================================================================ ⑤ deleteAgent
console.log('\n--- ⑤ deleteAgent：标哨兵不硬删 + 护旧链 + 删 FTS + 记名字 ---');
{
  const mem = await import('../apps/server/src/core/memory.ts');
  const victim = repo.insertAgent({ name: '待删agent', handle: `vic${Date.now().toString(36)}`, persona: '测试。', provider_id: 'p_mock', model_id: 'mock-echo' });
  const live1 = mem.insertMemory({ ownerKind: 'agent', ownerId: victim.id, text: '这是它学到的第一条' });
  const live2 = mem.insertMemory({ ownerKind: 'agent', ownerId: victim.id, text: '这是它学到的第二条' });
  const forgotten = mem.insertMemory({ ownerKind: 'agent', ownerId: victim.id, text: '这条用户主动忘掉了' });
  mem.forgetMemory(forgotten.id, '验收');

  const beforeLive = db.prepare("SELECT COUNT(*) n FROM memories WHERE owner_id=? AND superseded_by IS NULL").get(victim.id).n;
  ok('★ 造好了：2 条活着 + 1 条已忘', beforeLive === 2, String(beforeLive));

  repo.deleteAgent(victim.id);

  const afterRows = db.prepare('SELECT id, superseded_by FROM memories WHERE owner_id=?').all(victim.id);
  ok('★★ 记忆**没被硬删**（3 行都还在库里）', afterRows.length === 3, String(afterRows.length));
  ok('★★ 活着的两条标成 __agent_deleted__', afterRows.filter((r) => r.superseded_by === '__agent_deleted__').length === 2, '');
  ok('★★ 原本 __forgotten__ 的那条**没被覆盖**（IS NULL 护住了旧链）', afterRows.find((r) => r.id === forgotten.id)?.superseded_by === '__forgotten__', afterRows.find((r) => r.id === forgotten.id)?.superseded_by);
  ok('★ 两条的 FTS 行删掉了（和 forgetMemory 一个口径）', db.prepare('SELECT COUNT(*) n FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').get(live1.id).n === 0, '');
  ok('★ agent 行本身删了', !repo.getAgent(victim.id), '');
  const marker = repo.getSetting(`memories.deleted_agent.${victim.id}`);
  ok('★★ settings 里记了一行「谁被删了」（恢复脚本要靠它认人）', !!marker?.plain, marker?.plain?.slice(0, 60) ?? '');
  ok('★ 那一行带 name / handle / at', (() => {
    try {
      const j = JSON.parse(marker.plain);
      return j.name === '待删agent' && !!j.handle && typeof j.at === 'number';
    } catch {
      return false;
    }
  })(), '');
  ok('★ 被标哨兵的检索不到（listMemories 只列 IS NULL）', mem.listMemories('agent', victim.id).length === 0, String(mem.listMemories('agent', victim.id).length));
}

// ================================================================ ⑥ 编排不炸
console.log('\n--- ⑥ `ChatGoneError` 在编排里被接住（不重试、不刷错误条）---');
{
  const orchSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/orchestrator.ts'), 'utf8');
  ok('★★ orchestrator 有 isChatGone()（按类型判，不按字符串）', /e instanceof ChatGoneError/.test(orchSrc), '');
  ok('★ 有 warnChatGone()（一行日志，点名到 where/chatId）', /function warnChatGone/.test(orchSrc), '');
  ok('★★ runRound 的 catch 里先判 ChatGoneError（不是一律 console.error）', /isChatGone\(e\)[\s\S]{0,120}warnChatGone/.test(orchSrc), '');
  ok('★★ 收束时只 emit turn_end:chat_gone，**不刷 setError**', /reason: 'chat_gone'/.test(orchSrc), '');
  ok('★ runSubRound / runForcedSpeaker / retry+continue 三处也都接了', (orchSrc.match(/isChatGone\(/g) ?? []).length >= 4, `命中 ${(orchSrc.match(/isChatGone\(/g) ?? []).length} 处`);
  ok('★ 中间层（turn / filetools / handoff）不吞 ChatGoneError', ['turn.ts', 'filetools.ts', 'handoff.ts'].every((f) => {
    const s = f === 'turn.ts' ? turnSource() : fs.readFileSync(path.join(ROOT, 'apps/server/src/core', f), 'utf8');
    // 这三个文件里不该出现「把 ChatGoneError 当普通错误处理」的写法
    return !/ChatGoneError[\s\S]{0,80}console\.error/.test(s);
  }), '');
}

// ================================================================ ⑦ clean-orphans 脚本
console.log('\n--- ⑦ clean-orphans.mjs（默认 dry-run / VACUUM INTO 备份 / 不碰 memories）---');
{
  const src = fs.readFileSync(path.join(ROOT, 'scripts/clean-orphans.mjs'), 'utf8');
  ok('★★ 默认 dry-run（只有 --apply 才真删）', /const APPLY = flag\('--apply'\)/.test(src) && /if \(!APPLY\)/.test(src), '');
  ok('★★ 备份用 VACUUM INTO（不裸拷 .db）', /VACUUM INTO/.test(src), '');
  ok('★★ live 库上不跑裸 VACUUM', !/db\.exec\('VACUUM'\)/.test(src) && !/VACUUM;/.test(src), '');
  ok('★★ 先 messages_fts 后 messages（顺序写死）', src.indexOf('DELETE FROM messages_fts') < src.indexOf('DELETE FROM messages WHERE NOT EXISTS'), '');
  ok('★★ 清三张表：messages / cursors / reflect_state', /cursors/.test(src) && /reflect_state/.test(src) && /messages/.test(src), '');
  ok('★★ 不碰 memories（只报不删）', /本脚本不碰/.test(src) && !/DELETE FROM memories\b(?!_)/.test(src), '');
  ok('★ 备份失败就中止（一行都不删）', /备份失败，中止/.test(src), '');
  ok('★ 清完复核（还有残留就 exit 1）', /清完复核/.test(src), '');
}

// ================================================================ ⑦ 「标为已读」不造孤儿（v0.21.13）
console.log('\n--- ⑦ 标为已读：maxSeq + 路由先校验 chat 存在（别转身又造孤儿）---');
{
  const c2 = repo.insertChat({ kind: 'group', title: '已读测试群', members: [ag.id] });
  ok('★ 空会话 maxSeq = 0', repo.maxSeq(c2.id) === 0, String(repo.maxSeq(c2.id)));
  const s2 = repo.activeSession(c2.id);
  for (let i = 1; i <= 3; i += 1) {
    // ★ 用 user 发消息：本套前面已经把那个 agent 删了（它自己的用例），
    //   拿 agent 发会正确地抛 AGENT_GONE —— 这里要测的是游标，不是那条闸。
    repo.appendMessage({ chatId: c2.id, sessionId: s2.id, senderKind: 'user', senderId: 'user:june', kind: 'text', body: { text: `第 ${i} 条` } });
  }
  ok('★ 有 3 条消息后 maxSeq = 3', repo.maxSeq(c2.id) === 3, String(repo.maxSeq(c2.id)));
  repo.setCursor(c2.id, 'user:june', repo.maxSeq(c2.id));
  ok('★★ 游标推到 maxSeq 之后未读 = 0（这就是「标为已读」的效果）', repo.unreadCount(c2.id, 'user:june') === 0, String(repo.unreadCount(c2.id, 'user:june')));

  /**
   * ★ 路由顺序断言：先 `getChat()` 校验，再 `setCursor()`。
   *   反过来的话，传一个已删的 chatId 会往 `cursors` 写一条孤儿 ——
   *   正是 v0.21.12 刚清掉的那类数据。
   */
  const src = serverRoutes();
  const iRoute = src.indexOf("'/api/chats/:id/read'");
  const seg = iRoute >= 0 ? src.slice(iRoute, iRoute + 1200) : '';
  ok('★ 路由存在（POST /api/chats/:id/read）', iRoute >= 0, '');
  ok('★★ 先校验 getChat 再 advanceCursor（顺序反了就又造孤儿）', seg.includes('getChat(') && seg.includes('advanceCursor(') && seg.indexOf('getChat(') < seg.indexOf('advanceCursor('), `getChat@${seg.indexOf('getChat(')} / advanceCursor@${seg.indexOf('advanceCursor(')}`);
  ok('★★ 不存在/已删的 chat 直接 404（不写 cursors）', /reply\.code\(404\)/.test(seg), '');
}

const pass = results.filter((r) => r.pass).length;
console.log(`\n孤儿数据：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
db.close();
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(pass === results.length ? 0 : 1);
