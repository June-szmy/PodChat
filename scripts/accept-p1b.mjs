// P1 验收 · 加密与 pass 管线（DESIGN §11.2 / §7.2 b）
//   ① provider key 落库是密文（DB 里 grep 不到明文）
//   ② 错口令打不开（哨兵校验失败，不是靠 GCM 报错猜）
//   ③ 备份默认剥离密钥
//   ④ [pass] 不进 FTS 索引
//   ⑤ [pass] 不进 L1（visibleMessages 默认排除）
//   ⑥ 多 provider / 多模型 agent 被 @ 后各自回复
// 用法：node scripts/accept-p1b.mjs
//
// Created by Zhili
// Executive Produced by June
// ★ v0.11：不再打 live 的 2333 —— 那会让测试数据写进你正在用的库
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'p1b-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14662);
const BASE = `http://127.0.0.1:${PORT}`;

/** 起一个独立进程 + 独立数据目录（跟 accept-interactions 那套一模一样） */
function startServer() {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  return { child, getOut: () => out };
}

async function waitReady(timeout = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch {
      /* 还没起来 */
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return null;
}

function cleanupData() {
  if (process.argv.includes('--keep')) {
    console.log(`现场留在 ${DATA}`);
    return;
  }
  try {
    if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const DB_PATH = path.join(DATA, 'app.db');

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitTerminal(chatId, roundToken, timeout = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const r = await api(`/api/chats/${chatId}/messages?limit=60`);
    const list = (r.body.messages ?? []).filter((m) => m.roundToken === roundToken && m.senderKind === 'agent');
    if (list.length && list.every((m) => m.status !== 'queued' && m.status !== 'streaming')) return list;
    await sleep(300);
  }
  return null;
}

async function main() {
  const srv = startServer();
  console.log(`\n=== P1 验收：加密 + pass 管线 @ ${BASE} ===\n`);
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    cleanupData();
    process.exit(1);
  }

  // ★ 全套连跑时前面的套件可能往 mock 队列里塞过 pass 脚本（零延迟窗口），
  //   不清掉就会出现「@ 了三个人只回了两个」——这是测试污染，不是产品 bug。
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' }).catch(() => undefined);

  // ---------- ① 加密：写入一个 key，确认库里没有明文 ----------
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const SECRET = `sk-test-${Date.now()}-DO-NOT-LEAK-abcdefg`;
  const created = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '加密测试供应商', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: SECRET }),
  });
  ok('创建带 key 的 provider', created.status === 200, created.body?.id ?? JSON.stringify(created.body).slice(0, 100));
  const providerId = created.body?.id;

  // 直接查库：api_key_enc 是 BLOB，且明文不出现在任何列里
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const row = db.prepare('SELECT * FROM providers WHERE id=?').get(providerId);
  db.close();
  const rowText = JSON.stringify(row, (_k, v) => (v instanceof Uint8Array ? `<bin ${v.length}B>` : v));
  ok('key 落库是二进制密文（不是明文列）', row?.api_key_enc instanceof Uint8Array && row.api_key_enc.length > 0, `${row?.api_key_enc?.length ?? 0} bytes`);
  ok('被包裹的 DEK 也在库里', row?.key_dek_enc instanceof Uint8Array && row.key_dek_enc.length > 0);
  ok('★ 整行 JSON 里grep 不到明文 key', !rowText.includes(SECRET));
  ok('明文 key 长度与密文不同（没存原文）', String(row?.api_key_enc?.length ?? 0) !== String(SECRET.length));

  // API 只回打码
  const list = await api('/api/providers');
  const masked = (list.body ?? []).find((p) => p.id === providerId);
  ok('API 返回打码后的 key（sk-****cdefg 形状）', !!masked?.api_key_masked && masked.api_key_masked.includes('****'), masked?.api_key_masked ?? '');
  ok('API 响应体里没有明文 key', !JSON.stringify(list.body).includes(SECRET));

  // ---------- ② 错口令打不开 ----------
  const badUnlock = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'definitely-wrong-passphrase' }) });
  ok('★ 错口令被拒（401）', badUnlock.status === 401, `status=${badUnlock.status} ${JSON.stringify(badUnlock.body).slice(0, 60)}`);
  const goodUnlock = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });
  ok('对口令能解开', goodUnlock.status === 200 && goodUnlock.body.ok === true);

  // 打码能正常显示 = KEK 解包 DEK 成功
  const listed2 = await api('/api/providers');
  const m2 = (listed2.body ?? []).find((p) => p.id === providerId);
  ok('解锁后能解出并打码（信封加解密闭环）', !!m2?.api_key_masked, m2?.api_key_masked ?? '');

  // ---------- ③ 备份默认剥离密钥 ----------
  const backup = await api('/api/backup', { method: 'POST', body: '{}' });
  ok('备份成功', backup.status === 200 && !!backup.body.file, backup.body?.file ?? '');
  if (backup.body?.file && fs.existsSync(backup.body.file)) {
    const bdb = new DatabaseSync(backup.body.file, { readOnly: true });
    const bprov = bdb.prepare('SELECT api_key_enc, key_dek_enc FROM providers WHERE id=?').get(providerId);
    const bsentinel = bdb.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'crypto.sentinel%'").get();
    bdb.close();
    ok('★ 备份里 api_key_enc 是 NULL', bprov?.api_key_enc === null);
    ok('★ 备份里 key_dek_enc 是 NULL', bprov?.key_dek_enc === null);
    ok('备份里哨兵也被删掉（没有可爆破的目标）', bsentinel.n === 0);
    fs.rmSync(backup.body.file, { force: true });
  }

  // ---------- ④⑤ pass 管线 ----------
  const boot = await api('/api/bootstrap');
  const chat = boot.body.chats[0];
  const agent = boot.body.agents[0];
  await api(`/api/chats/${chat.id}`, {
    method: 'PUT',
    body: JSON.stringify({ rules: { speak_policy: 'pooled', agent_can_pass: true, gate_mode: 'off', pool_size: 1 } }),
  });

  // mock 脚本队列里塞一个 [pass]，让 agent 真的回 pass
  //   —— 走真实链路：mock adapter 的 pass 路径由 scriptQueue 控制，这里用一个更朴素的办法：
  //   直接把一条 pass 消息写进库（等价于 agent 回了 [pass]），验证下游过滤。
  const { getDb } = await import('../apps/server/src/db/index.ts').catch(() => ({ getDb: null }));
  const { appendMessage, visibleMessages, searchMessages } = await import('../apps/server/src/core/repo.ts').catch(() => ({}));
  if (appendMessage && visibleMessages && searchMessages) {
    getDb();
    const sessionRow = await api(`/api/chats/${chat.id}/sessions`);
    const sessionId = sessionRow.body[0].id;
    const passMsg = appendMessage({
      chatId: chat.id,
      sessionId,
      senderKind: 'agent',
      senderId: agent.id,
      kind: 'pass',
      status: 'done',
      body: { text: '[pass] 这话题我不接' },
    });
    ok('写入一条 kind=pass 的消息', !!passMsg?.id, passMsg?.id?.slice(-6) ?? '');

    // ④ 不进 FTS
    const dbr = new DatabaseSync(DB_PATH, { readOnly: true });
    const ftsRow = dbr.prepare('SELECT COUNT(*) AS n FROM messages_fts WHERE rowid=(SELECT rowid FROM messages WHERE id=?)').get(passMsg.id);
    dbr.close();
    ok('★ pass 不进 FTS 索引', ftsRow.n === 0, `fts rows=${ftsRow.n}`);

    // ⑤ 不进 L1
    const visible = visibleMessages(chat.id, { limit: 100 });
    ok('★ pass 不在 visibleMessages 默认结果里', !visible.some((m) => m.id === passMsg.id), `visible=${visible.length}`);
    const withPass = visibleMessages(chat.id, { limit: 100, excludePass: false });
    ok('显式 excludePass:false 才看得到（只有 debug 面板这么用）', withPass.some((m) => m.id === passMsg.id));

    // 检索也搜不到
    const hits = searchMessages(chat.id, '这话题我不接', 10);
    ok('★ 检索不到 pass 的正文', !hits.some((m) => m.id === passMsg.id), `hits=${hits.length}`);
  } else {
    ok('pass 管线（需要 tsx 才能 import .ts）', false, '改用 tsx 跑本脚本');
  }

  // ---------- ⑥ 多 provider / 多模型 ----------
  const multi = [];
  for (const [i, model] of ['mock-echo', 'mock-echo', 'mock-echo'].entries()) {
    const r = await api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({
        name: `多模${i + 1}`,
        handle: uniqueHandle('mm'),
        persona: `我是第 ${i + 1} 个测试 agent。`,
        provider_id: 'p_mock',
        model_id: model,
      }),
    });
    if (r.status === 200) multi.push(r.body);
  }
  ok('建 3 个 agent', multi.length === 3);

  const g = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'group',
      title: '多模测试群',
      members: multi.map((a) => a.id),
      rules: { speak_policy: 'mention', mention_mode: 'exclusive', gate_mode: 'off', agent_can_pass: false },
    }),
  });
  const gid = g.body.id;
  const text = `@${multi[0].handle} @${multi[1].handle} @${multi[2].handle} 各自说一句`;
  const sent = await api(`/api/chats/${gid}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  ok('一次 @ 三个人', sent.status === 200 && (sent.body.speakers ?? []).length === 3, `speakers=${(sent.body.speakers ?? []).length}`);
  const replies = await waitTerminal(gid, sent.body.roundToken, 90000);
  ok('三个 agent 各自正确回复（不是只有一个）', !!replies && replies.length === 3, replies ? `${replies.length} 条` : '超时');
  if (replies) {
    ok('回复分别来自三个不同 agent', new Set(replies.map((m) => m.senderId)).size === 3);
    ok('三条都是 done 状态', replies.every((m) => m.status === 'done'));
  }

  // 清理
  await api(`/api/providers/${providerId}`, { method: 'DELETE' });
  for (const a of multi) await api(`/api/agents/${a.id}`, { method: 'DELETE' });
  await api(`/api/chats/${gid}`, { method: 'DELETE' });
  await api(`/api/chats/${chat.id}`, { method: 'PUT', body: JSON.stringify({ rules: { speak_policy: 'mention', mention_mode: 'exclusive', gate_mode: 'llm', agent_can_pass: true } }) });
  srv.child.kill('SIGTERM');
  cleanupData();

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
