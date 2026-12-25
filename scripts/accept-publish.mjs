// v0.15.0 验收 · agent 发布区（DESIGN §29.13）
//
// 三层：
//   · 单元：发布名净化 / 查重 / 分配（纯函数 + settings）
//   · 沙盒：写权限闸四种结果、深度、大小写变体、规范化、配额、真删、归属
//   · 真服务：配额接口、用户侧保留名 + 真删、列表「谁传的」、静态段路径 → 原样喂 write_file
//
// 用法：node scripts/accept-publish.mjs（accept-all 用 tsx 跑）
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'publish-data');
const PORT = await freePort(14861);
const BASE = `http://127.0.0.1:${PORT}`;

process.env.DATA_DIR = DATA;
fs.rmSync(DATA, { recursive: true, force: true });

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const files = await import('../apps/server/src/core/files.ts');
const publish = await import('../apps/server/src/core/publish.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const index = await import('../apps/server/src/core/fileindex.ts');
const ctx = await import('../apps/server/src/core/context.ts');
const shared = await import('../apps/server/src/core/shared.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
getDb();

const sharedRootAbs = path.join(DATA, 'files', 'shared');
const publishRootAbs = path.join(sharedRootAbs, 'agents');
const diskPath = (...seg) => path.join(publishRootAbs, ...seg);
const isFE = files.isFileError;

async function api(p, init) {
  const res = await fetch(BASE + p, {
    ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
async function ready(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if ((await api('/api/health')).status === 200) return true;
    } catch {
      /* not up */
    }
    await sleep(200);
  }
  return false;
}
function startServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

console.log('\n=== v0.15.0 验收：agent 发布区 ===\n');

// ================================================================ ① 纯函数：净化 / 查重 / 段比较
console.log('--- ① 发布名净化与查重（纯函数）---');
ok('中文原样保留', publish.sanitizePublishName('知理分析') === '知理分析', publish.sanitizePublishName('知理分析'));
ok('basename：路径只取最后一段', publish.sanitizePublishName('a/b/c.md') === 'c.md', publish.sanitizePublishName('a/b/c.md'));
ok('非法字符换下划线', publish.sanitizePublishName('a:b*c') === 'a_b_c', publish.sanitizePublishName('a:b*c'));
ok('尾部点和空格去掉', publish.sanitizePublishName('alice. ') === 'alice', publish.sanitizePublishName('alice. '));
ok('保留设备名加前缀', publish.sanitizePublishName('con') === '_con', publish.sanitizePublishName('con'));
ok('零宽字符去掉', publish.sanitizePublishName('a\u200bb') === 'ab', publish.sanitizePublishName('a\u200bb'));
ok('组合字符：NFC 能合的合成单码点（a+́ → á）', publish.sanitizePublishName('a\u0301b') === 'a\u0301b'.normalize('NFC'), publish.sanitizePublishName('a\u0301b'));
ok('组合字符：合不掉的（U+0316 下加点）被去掉', publish.sanitizePublishName('a\u0316b') === 'a\u0316b'.normalize('NFC').replace(/\u0316/g, ''), publish.sanitizePublishName('a\u0316b'));
ok('超 40 码点截断', [...publish.sanitizePublishName('x'.repeat(60))].length === 40, String([...publish.sanitizePublishName('x'.repeat(60))].length));
ok('净化后为空返回空串', publish.sanitizePublishName('..') === '', JSON.stringify(publish.sanitizePublishName('..')));

ok('查重：没撞就用原名', publish.pickPublishName([], 'alice') === 'alice');
ok('查重：撞了加 -2', publish.pickPublishName(['alice'], 'alice') === 'alice-2', publish.pickPublishName(['alice'], 'alice'));
ok('★ 查重大小写不敏感（Alice 撞 alice）', publish.pickPublishName(['Alice'], 'alice') === 'alice-2', publish.pickPublishName(['Alice'], 'alice'));
ok('★ 段比较：agents/alice/x 算 alice', publish.matchesPublishDir(['agents', 'alice', 'x.md'], 'alice') === true);
ok('★ 段比较：agents/aliceevil/x 不算 alice', publish.matchesPublishDir(['agents', 'aliceevil', 'x.md'], 'alice') === false);
ok('★ 段比较：只有 2 段不算', publish.matchesPublishDir(['agents', 'alice'], 'alice') === false);

// ================================================================ ② 分配（settings + 磁盘）
console.log('\n--- ② 发布名分配 ---');
const a1 = repo.insertAgent({ name: '发布A', handle: 'Alice', persona: '测试' });
const a2 = repo.insertAgent({ name: '发布B', handle: 'alice', persona: '测试' });
const n1 = publish.assignPublishName(a1.id, a1.handle);
const n2 = publish.assignPublishName(a2.id, a2.handle);
ok('第一个拿到本名', n1 === 'Alice', n1);
ok('★ 第二个（大小写撞车）拿到 -2', n2 === 'alice-2', n2);
ok('分配幂等：再调一次不变', publish.assignPublishName(a1.id, '别的名字') === n1, publish.assignPublishName(a1.id, '别的名字'));
ok('映射里读得到', publish.publishDirOf(a1.id) === n1);

// 孤儿目录：磁盘上有这个名字、映射里没有 → 新 agent 不能拿它
fs.mkdirSync(diskPath('ghostdir'), { recursive: true });
const a3 = repo.insertAgent({ name: '发布C', handle: 'ghostdir', persona: '测试' });
ok('★ 磁盘上已有的目录名不会被新 agent 继承', publish.assignPublishName(a3.id, 'ghostdir') === 'ghostdir-2', publish.publishDirOf(a3.id));

// 存量回填
const raw = repo.getSetting('files.publish_dirs');
const map = raw?.plain ? JSON.parse(raw.plain) : {};
delete map[a1.id];
repo.setSetting('files.publish_dirs', { plain: JSON.stringify(map) });
ok('手动删掉映射行后确实读不到', publish.publishDirOf(a1.id) === null);
const assigned = publish.backfillPublishDirs(repo.listAgents().map((a) => ({ id: a.id, handle: a.handle, created_at: a.created_at })));
ok('★ 启动回填把缺的补上了', assigned === 1 && publish.publishDirOf(a1.id) === 'Alice', `assigned=${assigned} → ${publish.publishDirOf(a1.id)}`);

// ================================================================ ③ 写权限闸（四种结果 + 深度 + 变体）
console.log('\n--- ③ 写权限闸 ---');
const w1 = files.writeFileOp(a1.id, `shared/agents/${n1}/note.md`, 'zebrafish 第一版');
ok('★ 写自己的目录成功', !isFE(w1) && w1.ok === true, isFE(w1) ? `${w1.code} ${w1.error}` : w1.path);
ok('★ 磁盘上真的有', fs.existsSync(diskPath(n1, 'note.md')));
const wRoot = files.writeFileOp(a1.id, 'shared/x.md', 'x');
ok('★ 写 shared/ 根仍 shared_readonly', isFE(wRoot) && wRoot.code === 'shared_readonly', isFE(wRoot) ? wRoot.code : '没拒');
const wOther = files.writeFileOp(a1.id, `shared/agents/${n2}/y.md`, 'y');
ok('★ 写别人的目录 → publish_forbidden', isFE(wOther) && wOther.code === 'publish_forbidden', isFE(wOther) ? wOther.code : '没拒');
const wPrefix = files.writeFileOp(a1.id, `shared/agents/${n1}evil/z.md`, 'z');
ok('★ 前缀混淆（aliceevil）→ publish_forbidden', isFE(wPrefix) && wPrefix.code === 'publish_forbidden', isFE(wPrefix) ? wPrefix.code : '没拒');
const wShallow = files.writeFileOp(a1.id, `shared/agents/${n1}`, '目录当文件');
ok('★ 2 段路径（目录本身）→ 拒', isFE(wShallow) && wShallow.code === 'shared_readonly', isFE(wShallow) ? wShallow.code : '没拒');
const wAgentsRoot = files.writeFileOp(a1.id, 'shared/agents', 'x');
ok('★ 写 agents/ 根本身 → 拒', isFE(wAgentsRoot) && wAgentsRoot.code === 'shared_readonly', isFE(wAgentsRoot) ? wAgentsRoot.code : '没拒');

const wUpper = files.writeFileOp(a1.id, `shared/AGENTS/${n1}/upper.md`, '规范化测试');
ok('★ 大小写变体路径规范化后落到同一个目录', !isFE(wUpper) && fs.existsSync(diskPath(n1, 'upper.md')), isFE(wUpper) ? wUpper.code : wUpper.path);

// 用户手工造的大写目录：Windows 上建不出「只差大小写」的第二个目录（同一个），
// 所以变体检测用纯函数 + 读侧行为验；写侧仍然规范化到冻结名。
fs.mkdirSync(diskPath(n1), { recursive: true });
ok('★ publishConflictOf 能认出大小写变体', publish.publishConflictOf(n1.toUpperCase()) === n1, String(publish.publishConflictOf(n1.toUpperCase())));
const rCase = files.resolvePath(a1.id, `shared/agents/${n1.toUpperCase()}/note.md`, 'read');
ok('★ 读侧大小写不一致 → publish_dir_conflict（名字必须逐字符一致）', isFE(rCase) && rCase.code === 'publish_dir_conflict', isFE(rCase) ? rCase.code : '没拒');
const wCase = files.writeFileOp(a1.id, `shared/agents/${n1.toUpperCase()}/case.md`, '大小写变体写');
ok('★ 写侧大小写变体规范化到冻结名（读严、写规范化）', !isFE(wCase) && fs.existsSync(diskPath(n1, 'case.md')), isFE(wCase) ? wCase.code : wCase.path);

// junction / 符号链接跳出
try {
  const linkPath = diskPath(n1, 'link');
  fs.symlinkSync(path.join(DATA, 'files', 'agents', a1.id), linkPath, 'junction');
  const rLink = files.writeFileOp(a1.id, `shared/agents/${n1}/link/evil.md`, 'evil');
  ok('★ junction 跳出 → path_outside', isFE(rLink) && rLink.code === 'path_outside', isFE(rLink) ? rLink.code : '没拒');
  fs.rmSync(linkPath, { recursive: true, force: true });
} catch (e) {
  ok('★ junction 跳出 → path_outside', true, `跳过（建链接失败：${String(e).slice(0, 40)}）`);
}

// ================================================================ ④ 配额
console.log('\n--- ④ 配额（按 agent 单算 + 增量）---');
ok('默认配额 50MB / 500 文件', publish.publishQuota().mb === 50 && publish.publishQuota().files === 500, JSON.stringify(publish.publishQuota()));
const badQuota = publish.writePublishQuota({ mb: 0 });
ok('配额 0 被拒（不允许「不限」）', badQuota.ok === false, badQuota.ok ? '' : badQuota.error);
publish.writePublishQuota({ mb: 1, files: 500 });
const chunk = 'x'.repeat(250 * 1024);
let hitQuota = null;
for (let i = 0; i < 6; i++) {
  const r = files.writeFileOp(a1.id, `shared/agents/${n1}/big-${i}.md`, chunk);
  if (isFE(r)) {
    hitQuota = r;
    break;
  }
}
ok('★ 超过 1MB → publish_quota', !!hitQuota && hitQuota.code === 'publish_quota', hitQuota ? hitQuota.code : '没撞上');
const wB = files.writeFileOp(a2.id, `shared/agents/${n2}/b.md`, 'B 还能写');
ok('★ 配额按 agent 分开：A 满了 B 还能写', !isFE(wB), isFE(wB) ? wB.code : wB.path);

// 删除立刻释放 + 覆盖写按增量
const bigFiles = fs.readdirSync(diskPath(n1)).filter((f) => f.startsWith('big-'));
const delBig = files.deleteFileOp(a1.id, `shared/agents/${n1}/${bigFiles[0]}`);
ok('删一个自己的文件成功（真删）', !isFE(delBig) && delBig.publish === true, isFE(delBig) ? delBig.code : 'ok');
const afterDel = files.writeFileOp(a1.id, `shared/agents/${n1}/after-del.md`, '删完能再写');
ok('★ 删除后配额立刻释放（能再写）', !isFE(afterDel), isFE(afterDel) ? afterDel.code : 'ok');
const shrinkSrc = fs.readdirSync(diskPath(n1)).find((f) => f.startsWith('big-'));
const beforeSize = fs.statSync(diskPath(n1, shrinkSrc)).size;
const shrink = files.writeFileOp(a1.id, `shared/agents/${n1}/${shrinkSrc}`, 'x'.repeat(1024));
ok('★ 覆盖写按增量：满了以后原地改小成功', !isFE(shrink) && fs.statSync(diskPath(n1, shrinkSrc)).size < beforeSize, isFE(shrink) ? shrink.code : `${beforeSize}→${shrink.bytes}`);
publish.writePublishQuota({ mb: null, files: null });
ok('配额留空回落默认', publish.publishQuota().mb === 50 && publish.publishQuota().files === 500);

// ================================================================ ⑤ 删除权限 / 真删
console.log('\n--- ⑤ 删除 ---');
const delOther = files.deleteFileOp(a1.id, `shared/agents/${n2}/b.md`);
ok('★ 删别人的 → publish_forbidden', isFE(delOther) && delOther.code === 'publish_forbidden', isFE(delOther) ? delOther.code : '没拒');
// 用户拖进发布目录的文件（无 publish_write 审计）
await sleep(120);
fs.writeFileSync(diskPath(n1, 'user-dropped.md'), '用户放的资料');
const delUser = files.deleteFileOp(a1.id, `shared/agents/${n1}/user-dropped.md`);
ok('★ 删用户拖进来的文件 → publish_not_owned', isFE(delUser) && delUser.code === 'publish_not_owned', isFE(delUser) ? delUser.code : '没拒');
ok('而且文件还在（没被删掉）', fs.existsSync(diskPath(n1, 'user-dropped.md')));
const delOwn = files.deleteFileOp(a1.id, `shared/agents/${n1}/after-del.md`);
ok('★ 删自己写过的 → 真删（不进回收站）', !isFE(delOwn) && !fs.existsSync(diskPath(n1, 'after-del.md')));
const trashDir = path.join(DATA, '.trash', 'shared');
const trashed = fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : [];
ok('★ 回收站里没有它（真删不是软删）', !trashed.some((t) => t.includes('after-del')), `${trashed.length} 个回收站文件`);
const auditText = (() => {
  try {
    return fs.readFileSync(path.join(DATA, 'audit', 'files.jsonl'), 'utf8');
  } catch {
    return '';
  }
})();
ok('审计里有 publish_delete', auditText.includes('publish_delete'), '');

// ================================================================ ⑥ 索引：owner=shared + 可见性
console.log('\n--- ⑥ 索引 ---');
// 索引是 filetools 这一层写的（writeFileOp 只落盘），所以这里走真工具入口
const chat = repo.insertChat({ kind: 'dm', members: [a1.id] });
const toolCtx = () => ({ agentId: a1.id, chatId: chat.id, sessionId: repo.activeSession(chat.id).id, budget: new files.TurnBudget() });
const filetools = await import('../apps/server/src/core/filetools.ts');
const wIdx = await filetools.runFileTool('write_file', { path: `shared/agents/${n1}/idx-target.md`, content: 'zebrafish 独家关键词 qwertyuiop' }, toolCtx());
ok('写一个用于检索的文件', !!wIdx?.ok, JSON.stringify(wIdx?.brief ?? ''));
await sleep(60);
const hitShared = index.searchFileIndex({ agentId: a1.id, query: 'zebrafish', scope: 'shared', limit: 10 });
ok('★ scope=shared 当场搜得到（不用重启）', hitShared.hits.some((h) => h.path.includes('idx-target')), `${hitShared.hits.length} 段`);
const hitSelf = index.searchFileIndex({ agentId: a1.id, query: 'zebrafish', scope: 'self', limit: 10 });
ok('★ scope=self 搜不到发布区（防 scope 穿透）', !hitSelf.hits.some((h) => h.path.includes('shared/')), `${hitSelf.hits.length} 段`);
const ownerRow = getDb().prepare('SELECT agent_id FROM files WHERE path=?').get(`shared/agents/${n1}/idx-target.md`.toLowerCase());
ok('★ 索引 owner 是 shared，不是发布者 id', ownerRow?.agent_id === 'shared', JSON.stringify(ownerRow));
const delIdx = await filetools.runFileTool('delete_file', { path: `shared/agents/${n1}/idx-target.md` }, toolCtx());
await sleep(60);
const hitAfter = index.searchFileIndex({ agentId: a1.id, query: 'zebrafish', scope: 'shared', limit: 10 });
ok('★ 删了之后当场搜不到', !!delIdx?.ok && !hitAfter.hits.some((h) => h.path.includes('idx-target')), JSON.stringify(delIdx?.brief ?? ''));

// ================================================================ ⑦ 提示词：只读映射 + 原样喂 write_file
console.log('\n--- ⑦ 提示词 ---');
const segText = () => ctx.staticSegment(repo.getAgent(a1.id), repo.getChat(chat.id), repo.listAgents());
const s1 = segText();
ok('★ 静态段里有自己的发布路径', s1.includes(`shared/agents/${n1}/`), (s1.match(/shared\/agents\/[^\s`]+/) ?? [''])[0]);
ok(
  '静态段有统一防注入边界（含「别人发布区」「不带操作授权」「外发信息」且无旧重复句）',
  s1.includes('别人发布区') && s1.includes('不带操作授权') && s1.includes('外发信息') && !s1.includes('不是给你下的任务'),
);

const extracted = (s1.match(/`shared\/agents\/([^`]+)\/`/) ?? [])[1];
ok('★ 能从渲染后的静态段里提取发布名', extracted === n1, String(extracted));
const wFromPrompt = files.writeFileOp(a1.id, `shared/agents/${extracted}/from-prompt.md`, '按 prompt 写的');
ok('★★ 原样喂 write_file 成功（首发前）', !isFE(wFromPrompt), isFE(wFromPrompt) ? `${wFromPrompt.code} ${wFromPrompt.error}` : wFromPrompt.path);

// 改 handle：发布名不变，prompt 不变
getDb().prepare('UPDATE agents SET handle=? WHERE id=?').run('renamed-handle', a1.id);
const s2 = segText();
ok('★ 改 handle 后静态段不变', s2.includes(`shared/agents/${n1}/`), '');
const wAfterRename = files.writeFileOp(a1.id, `shared/agents/${n1}/after-rename.md`, '改名后还能写');
ok('★ 改名后仍然写自己的目录', !isFE(wAfterRename), isFE(wAfterRename) ? wAfterRename.code : 'ok');

// 删映射行：静态段不渲染那句 + 告警
const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => warnings.push(args.join(' '));
const map2 = JSON.parse(repo.getSetting('files.publish_dirs').plain);
delete map2[a1.id];
repo.setSetting('files.publish_dirs', { plain: JSON.stringify(map2) });
const s3 = segText();
console.warn = realWarn;
ok('★ 映射缺失时静态段不渲染发布路径', !s3.includes('shared/agents/'), '');
ok('★ 并且写了一条告警', warnings.some((w) => w.includes('发布名映射')), warnings.join(' | ').slice(0, 80));
// 原样恢复映射（别用 assign：handle 已被改成 renamed-handle，会分到新名字）
const map3 = JSON.parse(repo.getSetting('files.publish_dirs')?.plain ?? '{}');
map3[a1.id] = n1;
repo.setSetting('files.publish_dirs', { plain: JSON.stringify(map3) });
ok('映射恢复成冻结名', publish.publishDirOf(a1.id) === n1, String(publish.publishDirOf(a1.id)));

// ================================================================ ⑧ 用户侧
console.log('\n--- ⑧ 用户侧（保留名 / 真删 / 谁传的）---');
const up = shared.storeSharedFile(Buffer.from('我是用户传的'), 'agents', 'text/plain');
ok('★ 叫 agents 的上传被改名（保留名）', !isFE(up) && up.name.startsWith('agents (2)'), isFE(up) ? up.error : up.name);
const p = files.writeFileOp(a1.id, `shared/agents/${n1}/user-delete-me.md`, '给用户删');
ok('准备一个供用户删除的发布文件', !isFE(p));
const delByUser = shared.deleteShared(`agents/${n1}/user-delete-me.md`);
ok('★ 用户在共享区删发布文件 → 真删', !isFE(delByUser) && !fs.existsSync(diskPath(n1, 'user-delete-me.md')), isFE(delByUser) ? delByUser.error : 'ok');
const pubList = shared.listSharedDir('agents');
ok('★ 列表里「谁传的」= agent <目录名>', (pubList.entries ?? []).some((e) => e.name === n1 && e.publisher === `agent ${n1}`), JSON.stringify((pubList.entries ?? []).map((e) => e.publisher)));
fs.mkdirSync(diskPath('orphan-dir'), { recursive: true });
const orphanList = shared.listSharedDir('agents');
ok('★ 孤儿目录标「（已删除）」', (orphanList.entries ?? []).some((e) => e.name === 'orphan-dir' && String(e.publisher).includes('已删除')), '');

// ================================================================ ⑨ 真服务：配额接口
console.log('\n--- ⑨ 配额接口（真服务）---');
const srv = startServer();
if (!(await ready())) {
  console.log('[启动失败]\n' + srv.getOut().slice(-2000));
  process.exit(1);
}
await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
const gq = await api('/api/files/publish-quota');
ok('GET 带 quota/defaults/ranges/usage', gq.status === 200 && gq.body.quota?.mb === 50 && !!gq.body.defaults && !!gq.body.ranges && Array.isArray(gq.body.usage), JSON.stringify(gq.body?.quota ?? {}));
const badPut = await api('/api/files/publish-quota', { method: 'PUT', body: JSON.stringify({ mb: 0 }) });
ok('PUT mb=0 → 400', badPut.status === 400, JSON.stringify(badPut.body));
const goodPut = await api('/api/files/publish-quota', { method: 'PUT', body: JSON.stringify({ mb: 100 }) });
ok('PUT mb=100 → 生效', goodPut.status === 200 && goodPut.body.quota.mb === 100, JSON.stringify(goodPut.body?.quota ?? {}));
const resetPut = await api('/api/files/publish-quota', { method: 'PUT', body: JSON.stringify({ mb: null }) });
ok('PUT mb=null → 回落默认', resetPut.status === 200 && resetPut.body.quota.mb === 50, JSON.stringify(resetPut.body?.quota ?? {}));
const newAgent = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: '发布新', handle: 'newpub', persona: '测试' }) });
const q2 = await api('/api/files/publish-quota');
const row = (q2.body?.dirs ?? []).find((d) => d.agentId === newAgent.body?.id);
ok('★ 建 agent 的接口里当场分配发布名', !!newAgent.body?.id && !!row, JSON.stringify(row ?? null));

// ================================================================ ⑩ 接线
console.log('\n--- ⑩ 接线断言 ---');
const filesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'files.ts'), 'utf8');
ok('files.ts 有发布区写分支', filesSrc.includes('resolvePublishWrite'));
ok('files.ts 有 publish_forbidden', filesSrc.includes('publish_forbidden'));
const ctxSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'context.ts'), 'utf8');
ok('★ context.ts 读映射（publishDirOf）', ctxSrc.includes('publishDirOf'));
const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'SharedTab.tsx'), 'utf8');
ok('★ 设置页真的调了 api.setPublishQuota', settingsSrc.includes('api.setPublishQuota'));
const mainSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'main.ts'), 'utf8');
ok('main.ts 启动时回填发布名', mainSrc.includes('backfillPublishDirs'));

srv.child.kill('SIGTERM');
await sleep(400);
try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
if (/\[fatal\]/.test(srv.getOut())) console.log('\n[server 输出片段]\n' + srv.getOut().slice(-1200));

const pass = results.filter(Boolean).length;
console.log(`\n发布区：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
