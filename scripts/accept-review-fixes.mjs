// v1.8.1 审查修复批验收（PLAN-20261209-v1.8.1 的 F1~F8）
//
// 覆盖：
//   F1 外部 ?before= 必须夹 floor（before=0 / before=floor+1 都空）
//   F2 visibleMessages / lastAgentMessage 默认排未定稿与占位（半截正文保留）
//   F3 LAN 轮换后旧令牌失效、新令牌可用；/api/lan 端口是实际监听端口
//   F4 /api/files/open 按解析后的 abs 判后缀；open-workspace 拒反代头
//   F5 mention 群没 @ 不抽人、@ 了只回被点的人；speak_weight=0 不抽
//   F6 改口令成功、新口令可解锁、旧口令失效
//   F7 一轮跑完队列清空、没有 queued/streaming 残留
//   F8 回收站配额（同步 + 异步）、发布区覆盖/追加不越权
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-review-fixes.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'review-fixes-data');
const UNIT = path.join(ROOT, 'tmp', 'review-fixes-unit');
const PORT = await freePort(15666);
const BASE = `http://127.0.0.1:${PORT}`;
const TRASH_QUOTA = 1024 * 1024;

process.env.DATA_DIR = UNIT;
process.env.PODCHAT_FILE_TRASH_BYTES = String(TRASH_QUOTA);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 190)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok || r.status === 401) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return false;
}

function readLanToken() {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  try {
    const row = db.prepare("SELECT value_plain FROM settings WHERE key='lan.token'").get();
    return row?.value_plain ?? '';
  } finally {
    db.close();
  }
}

let TOKEN = '';
async function api(p, init = {}) {
  const headers = { ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(TOKEN ? { 'x-podchat-token': TOKEN } : {}), ...(init.headers ?? {}) };
  const res = await fetch(BASE + p, { ...init, headers });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
    }
  return { status: res.status, body, headers: res.headers };
}

const json = (v) => ({ body: JSON.stringify(v) });

async function waitIdle(chatId, timeout = 60000) {
  const t0 = Date.now();
  let last = [];
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=200`);
    last = r.body?.messages ?? [];
    if (!last.some((m) => m.status === 'queued' || m.status === 'streaming')) return last;
    await sleep(500);
  }
  return last;
}

async function makeAgent(name, handle, extra = {}) {
  const r = await api('/api/agents', { method: 'POST', ...json({ name, handle, persona: `我是${name}。`, provider_id: 'p_mock', model_id: 'mock-echo', ...extra }) });
  return r.status === 200 ? r.body : null;
}

async function makeChat(title, members, rules) {
  const r = await api('/api/chats', { method: 'POST', ...json({ kind: 'group', title, members, rules }) });
  return r.status === 200 ? r.body : null;
}

const POOLED = { speak_policy: 'pooled', pool_size: 2, max_speakers_per_round: 2, gate_mode: 'off', agent_can_pass: false, auto_continue: false, cooldown_seconds: 0 };
const MENTION = { ...POOLED, speak_policy: 'mention' };

async function main() {
  for (const d of [DATA, UNIT]) fs.rmSync(d, { recursive: true, force: true });
  const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '60', PODCHAT_FILE_TRASH_BYTES: String(TRASH_QUOTA), PODCHAT_LAN_STRICT_LOOPBACK: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  let closeUnitDb;

  try {
    console.log(`\n=== v1.8.1 修复批验收 @ ${BASE} ===\n`);
    if (!(await waitReady())) {
      console.log('\n[启动失败]\n' + out.slice(-2000));
      process.exit(1);
    }
    TOKEN = readLanToken();
    ok('拿到 LAN 令牌（strict loopback 下所有请求都要它）', !!TOKEN, `${TOKEN.length} 字符`);

    const unlock = await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
    ok('初始口令能解锁', unlock.status === 200 && unlock.body?.ok === true, JSON.stringify(unlock.body).slice(0, 80));

    // ============================================================ F3 LAN
    console.log('\n--- F3 LAN 轮换 + 端口 ---');
    const healthOld = await api('/api/health');
    ok('旧令牌现在可用', healthOld.status === 200, String(healthOld.status));

    const rotate = await api('/api/lan', { method: 'PUT', ...json({ rotate: true }) });
    const newToken = rotate.body?.token ?? '';
    ok('轮换返回新令牌', rotate.status === 200 && newToken && newToken !== TOKEN, `${String(newToken).length} 字符`);

    const oldGone = await api('/api/health', { headers: { 'x-podchat-token': TOKEN } });
    ok('★★ 轮换后旧令牌立刻 401', oldGone.status === 401, String(oldGone.status));

    TOKEN = newToken;
    const healthNew = await api('/api/health');
    ok('★★ 新令牌可用', healthNew.status === 200, String(healthNew.status));

    const auth = await api('/api/lan/auth', { method: 'POST', ...json({ token: newToken }) });
    const cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0];
    const cookieHealth = await fetch(BASE + '/api/health', { headers: { cookie } });
    ok('新令牌换的 cookie 也能过', auth.status === 200 && cookieHealth.status === 200, `${auth.status}/${cookieHealth.status}`);

    const lanInfo = await api('/api/lan');
    ok('★ /api/lan 的 port 是实际监听端口（不是硬编 2333）', lanInfo.body?.port === PORT, `${lanInfo.body?.port} vs ${PORT}`);

    // ============================================================ F4 打开闸
    console.log('\n--- F4 打开动作后缀闸 ---');
    const aOpen = await makeAgent('开文件', 'openfile');
    ok('建 agent', !!aOpen, aOpen?.id ?? '');
    const agentDir = path.join(DATA, 'files', 'agents', aOpen.id);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'x.js'), 'WScript.Echo(1)');
    fs.writeFileSync(path.join(agentDir, 'x.ps1'), 'Write-Host 1');

    const openJs = await api('/api/files/open', { method: 'POST', ...json({ path: 'self/x.js', agent: aOpen.id }) });
    ok('★★ .js 打开 → 403', openJs.status === 403 && openJs.body?.error, JSON.stringify(openJs.body).slice(0, 80));
    const openDot = await api('/api/files/open', { method: 'POST', ...json({ path: 'self/x.ps1.', agent: aOpen.id }) });
    ok('★★ 尾点归一后的 .ps1 打开 → 403', openDot.status === 403 && openDot.body?.error, JSON.stringify(openDot.body).slice(0, 80));
    const openWs = await api(`/api/agents/${aOpen.id}/open-workspace`, { method: 'POST', ...json({}), headers: { 'x-forwarded-for': '1.2.3.4' } });
    ok('★ open-workspace 带反代头 → 403', openWs.status === 403, JSON.stringify(openWs.body).slice(0, 80));

    // ============================================================ F5 发言策略
    console.log('\n--- F5 mention / 权重 ---');
    const a1 = await makeAgent('策1', 'pol1', { speak_weight: 1 });
    const a2 = await makeAgent('策2', 'pol2', { speak_weight: 1 });
    ok('建两个策略 agent', !!a1 && !!a2, `${a1?.id}/${a2?.id}`);
    const gMention = await makeChat('mention 测试', [a1.id, a2.id], MENTION);
    const noAt = await api(`/api/chats/${gMention.id}/messages`, { method: 'POST', ...json({ text: '没人被 @' }) });
    ok('★★ mention 群没 @ → 不抽人', (noAt.body?.speakers ?? []).length === 0, JSON.stringify(noAt.body?.speakers));
    const withAt = await api(`/api/chats/${gMention.id}/messages`, { method: 'POST', ...json({ text: `@${a1.handle} 你说` }) });
    ok('★★ mention 群 @ 了 a1 → 只回 a1', (withAt.body?.speakers ?? []).length === 1 && withAt.body.speakers[0] === a1.id, JSON.stringify(withAt.body?.speakers));

    const gWeight = await makeChat('权重测试', [a1.id, a2.id], POOLED);
    const setW = await api(`/api/agents/${a2.id}`, { method: 'PUT', ...json({ speak_weight: 0 }) });
    const wSend = await api(`/api/chats/${gWeight.id}/messages`, { method: 'POST', ...json({ text: '抽人' }) });
    ok('★★ speak_weight=0 的人不被抽中', (wSend.body?.speakers ?? []).indexOf(a2.id) === -1, JSON.stringify(wSend.body?.speakers));
    await waitIdle(gWeight.id);
    await api(`/api/agents/${a2.id}`, { method: 'PUT', ...json({ speak_weight: 1 }) });

    // ============================================================ F1 外部 before
    console.log('\n--- F1 外部 ?before= 夹 floor ---');
    const ext = await api('/api/agents', { method: 'POST', ...json({ name: '外部读', handle: 'extread', kind: 'external' }) });
    const on = await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
    ok('打开外部通道', on.status === 200 && on.body?.enabled === true, JSON.stringify(on.body).slice(0, 80));
    const key = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ext.body.id }) });
    const extH = { Authorization: `Bearer ${key.body?.secret}` };
    ok('发外部钥匙', key.status === 200 && /^pk_ext_/.test(key.body?.secret ?? ''), String(key.status));
    const gHist = await makeChat('历史测试', [a1.id], { ...MENTION });
    for (const t of ['早一', '早二', '早三']) await api(`/api/chats/${gHist.id}/messages`, { method: 'POST', ...json({ text: t }) });
    const addExt = await api(`/api/chats/${gHist.id}/members`, { method: 'POST', ...json({ memberId: ext.body.id }) });
    ok('把外部 agent 加进群（joined_seq 在这里定）', addExt.status === 200, String(addExt.status));
    const afterJoin = await api(`/api/chats/${gHist.id}/messages`, { method: 'POST', ...json({ text: '入群之后' }) });
    ok('（造数据）入群后再发一条', afterJoin.status === 200, '');

    const extRead = (q) => api(`/api/ext/chats/${gHist.id}/messages?${q}`, { headers: extH });
    const extMe = await api('/api/ext/me', { headers: extH });
    ok('外部 key 认人', extMe.status === 200 && extMe.body?.agent?.id === ext.body.id, `${extMe.status} ${JSON.stringify(extMe.body).slice(0, 120)}`);
    const b0 = await extRead('before=0&limit=200');
    ok('★★ before=0 → 一条都不回（旧代码会读出全部入群前历史）', b0.status === 200 && (b0.body?.messages ?? []).length === 0, `${b0.status} ${JSON.stringify(b0.body).slice(0, 150)}`);
    const floor = b0.body?.windowStart ?? 0;
    const b1 = await extRead(`before=${floor + 1}&limit=200`);
    ok('★★ before=floor+1 → 空页', b1.status === 200 && (b1.body?.messages ?? []).length === 0, `floor=${floor}, status=${b1.status}, n=${b1.body?.messages?.length}`);
    const b50 = await extRead(`before=${floor + 50}&limit=200`);
    const b50n = (b50.body?.messages ?? []).length;
    ok('★ before=floor+50 只回 floor 之后的（最多 1 条）', b50n <= 1, `n=${b50n}`);

    // ============================================================ F7 队列收尾
    console.log('\n--- F7 子轮收尾 ---');
    const gRun = await makeChat('收尾测试', [a1.id, a2.id], { ...POOLED, max_speakers_per_round: 2 });
    const run = await api(`/api/chats/${gRun.id}/messages`, { method: 'POST', ...json({ text: '跑一轮' }) });
    ok('起一轮', (run.body?.speakers ?? []).length > 0, JSON.stringify(run.body?.speakers));
    const rest = await waitIdle(gRun.id);
    const stuck = rest.filter((m) => m.status === 'queued' || m.status === 'streaming');
    ok('★ 跑完后没有 queued/streaming 残留', stuck.length === 0, JSON.stringify(stuck.map((m) => m.status)));
    const dbg = await api(`/api/chats/${gRun.id}/debug`);
    ok('★ debug 队列已清空', (dbg.body?.queue ?? []).length === 0, JSON.stringify(dbg.body?.queue));

    // ============================================================ F6 改口令
    console.log('\n--- F6 改口令事务 ---');
    const prov = await api('/api/providers', { method: 'POST', ...json({ label: '重包测试', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: 'sk-review-fixes' }) });
    ok('建 provider（key 加密入库）', prov.status === 200, prov.body?.id ?? '');
    const NEW_PASS = `review-fixes-${Date.now() % 100000}`;
    const ch = await api('/api/passphrase', { method: 'POST', ...json({ oldPassphrase: 'podchat-smoke', newPassphrase: NEW_PASS }) });
    ok('改口令成功', ch.status === 200 && ch.body?.ok === true, JSON.stringify(ch.body).slice(0, 100));
    await api('/api/lock', { method: 'POST' });
    const oldUnlock = await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });
    ok('★ 旧口令解不开', oldUnlock.status === 401, String(oldUnlock.status));
    const newUnlock = await api('/api/unlock', { method: 'POST', ...json({ passphrase: NEW_PASS }) });
    ok('★ 新口令能解锁（所有 DEK 已重包裹）', newUnlock.status === 200 && newUnlock.body?.ok === true, JSON.stringify(newUnlock.body).slice(0, 80));

    // ============================================================ F2 / F8 核心函数（单元）
    console.log('\n--- F2 占位过滤 / F8 配额与所有权（核心函数）---');
    const repo = await import('../apps/server/src/core/repo.ts');
    const files = await import('../apps/server/src/core/files.ts');
    const dbmod = await import('../apps/server/src/db/index.ts');
    closeUnitDb = dbmod.closeDb;

    // F2：先有一条已定稿的 agent 发言，再加 queued 占位
    const uChat = repo.insertChat({ kind: 'group', title: '单元 F2', members: [] });
    const uAgent = repo.insertAgent({ name: '单元甲', persona: '测占位过滤' });
    const uSession = repo.activeSession(uChat.id);
    const mk = (text, status, extra = {}) =>
      repo.appendMessage({ chatId: uChat.id, sessionId: uSession.id, senderKind: 'agent', senderId: uAgent.id, kind: 'text', status, body: { text, ...extra } });
    mk('same text', 'done');
    mk('', 'queued');
    ok('★★ lastAgentMessage 跳过 queued 占位', repo.lastAgentMessage(uChat.id, uAgent.id)?.body.text === 'same text', String(repo.lastAgentMessage(uChat.id, uAgent.id)?.body.text));
    ok('★★ visibleMessages 默认不返回未定稿', repo.visibleMessages(uChat.id, { limit: 20 }).length === 1, String(repo.visibleMessages(uChat.id, { limit: 20 }).length));
    ok('★ includeUnfinished 才看得到占位', repo.visibleMessages(uChat.id, { limit: 20, includeUnfinished: true }).length === 2, '');
    mk('（本轮提前收束：no_new_info）', 'aborted', { placeholder: true });
    mk('半截但用户看得到', 'aborted');
    mk('', 'interrupted');
    mk('用户点停止前的半截', 'interrupted');
    const finals = repo.visibleMessages(uChat.id, { limit: 20 }).map((m) => m.body.text);
    ok('★★ 占位 aborted 被排、半截 aborted 保留', finals.includes('半截但用户看得到') && !finals.some((t) => t.startsWith('（本轮提前收束')), JSON.stringify(finals));
    ok('★ 空 interrupted 被排、半截 interrupted 保留', finals.includes('用户点停止前的半截') && !finals.includes(''), JSON.stringify(finals));

    // F8a：回收站配额（同步 + 异步）
    const trashAgent = 'trash1';
    const ad = path.join(UNIT, 'files', 'agents', trashAgent);
    fs.mkdirSync(ad, { recursive: true });
    fs.writeFileSync(path.join(ad, 'big1.bin'), Buffer.alloc(600 * 1024));
    const d1 = await files.deleteFileOpAsync(trashAgent, 'self/big1.bin');
    ok('★★ 异步删 600KB 成功（1MB 配额内）', d1?.ok === true, JSON.stringify(d1).slice(0, 80));
    fs.writeFileSync(path.join(ad, 'big2.bin'), Buffer.alloc(600 * 1024));
    const d2 = await files.deleteFileOpAsync(trashAgent, 'self/big2.bin');
    ok('★★ 再删 600KB → trash_full', d2?.ok !== true && d2?.code === 'trash_full', JSON.stringify(d2).slice(0, 100));
    fs.writeFileSync(path.join(ad, 'big3.bin'), Buffer.alloc(600 * 1024));
    const d3 = files.deleteFileOp(trashAgent, 'self/big3.bin');
    ok('★ 同步删也受配额（trash_full）', d3?.ok !== true && d3?.code === 'trash_full', JSON.stringify(d3).slice(0, 100));

    // F8b：发布区所有权
    const pub = await import('../apps/server/src/core/publish.ts');
    const pubAgent = 'pub1';
    const pubDir = pub.assignPublishName(pubAgent, 'pub1');
    const ownPath = `shared/agents/${pubDir}/own.md`;
    const w1 = files.writeFileOp(pubAgent, ownPath, '第一版');
    ok('★ 自己新建发布文件 → 允许', w1?.ok === true, JSON.stringify(w1).slice(0, 80));
    const w2 = files.writeFileOp(pubAgent, ownPath, '第二版');
    ok('★ 覆盖自己写过的文件 → 允许', w2?.ok === true, JSON.stringify(w2).slice(0, 80));
    const userPath = `shared/agents/${pubDir}/user.md`;
    const userAbs = path.join(UNIT, 'files', 'shared', 'agents', pubDir, 'user.md');
    fs.mkdirSync(path.dirname(userAbs), { recursive: true });
    fs.writeFileSync(userAbs, '用户放的资料');
    const w3 = files.writeFileOp(pubAgent, userPath, 'agent 想覆盖');
    ok('★★ 覆盖用户投放的文件 → publish_not_owned', w3?.ok !== true && w3?.code === 'publish_not_owned', JSON.stringify(w3).slice(0, 100));
    const ap = files.appendFileOp(pubAgent, userPath, '\nagent 想追加');
    ok('★★ 追加用户投放的文件 → publish_not_owned', ap?.ok !== true && ap?.code === 'publish_not_owned', JSON.stringify(ap).slice(0, 100));

    // 汇总
    const passed = results.filter((r) => r.pass).length;
    console.log(`\n摘要：${passed}/${results.length} 通过`);
    if (passed !== results.length) {
      console.log('\n失败项：');
      for (const r of results.filter((x) => !x.pass)) console.log(`- ${r.name}`);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    try {
      closeUnitDb?.();
    } catch {
      /* DB 已关 */
    }
    await sleep(500);
    if (!process.argv.includes('--keep')) {
      for (const d of [DATA, UNIT]) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch (e) {
          console.log(`[清理失败] ${d}: ${e.message}`);
        }
      }
    }
  }
}

await main();
