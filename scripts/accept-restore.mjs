// 恢复演练验收（DESIGN §5.3 / 千问第四轮评审的第 3 条建议）
//
// 为什么单写一套：`accept-export` 只验了「备份文件能打开 / 密钥被剥」，
// 从没真的**换个干净目录恢复一次**。而这是上线第一天最可能炸的地方 ——
// 「备份能用」和「备份能恢复」是两件事。
//
// 本套做的事，全是真刀真枪：
//   ① 建一个全新 DATA_DIR，导入几个 agent / 群 / 记忆 / 消息
//   ② 跑一次备份（走 /api/backup，内部是 VACUUM INTO + 剥密钥）
//   ③ 把备份文件搬到一个**全新的空目录**，用同一份 dist 起服务
//   ④ 断言：数据全在 / 密钥确实没了 / 重填 key 之后能正常发消息
//
// 用法：node scripts/accept-restore.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { uniqueHandle } from './lib/unique.mjs';

import { freePort } from './lib/port.mjs';
const ROOT = path.resolve(import.meta.dirname, '..');
const BASE_DIR = path.join(ROOT, 'tmp', 'restore');
const LIVE_DIR = path.join(BASE_DIR, 'live');
const RESTORE_DIR = path.join(BASE_DIR, 'restored');
const LIVE_PORT = await freePort(14633);
const RESTORE_PORT = await freePort(14634);

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkApi(base) {
  return async function api(p, init) {
    const res = await fetch(base + p, {
      ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}),
      ...init,
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body, raw: text };
  };
}

async function waitFor(fn, timeout = 45000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/** 起一个服务，等它健康，返回 { child, out() } */
async function boot(dataDir, port) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, PODCHAT_MOCK_CHUNK_MS: '0', PODCHAT_MOCK_DELAY_MS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));
  const api = mkApi(`http://127.0.0.1:${port}`);
  const ready = await waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, 40000);
  return { child, api, ready, out: () => out };
}

async function stop(child, dataDir) {
  child.kill('SIGTERM');
  await sleep(500);
  if (dataDir && fs.existsSync(dataDir)) {
    // 留活口：出错时要能看到现场
    if (!process.exitCode) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  console.log('\n=== 恢复演练：真的换个干净目录从备份恢复一次 ===\n');
  for (const d of [BASE_DIR]) if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  fs.mkdirSync(RESTORE_DIR, { recursive: true });

  // ---------- ① 起一个「原始环境」 ----------
  let live = await boot(LIVE_DIR, LIVE_PORT);
  ok(`原始环境起来了（:${LIVE_PORT}）`, !!live.ready);
  await live.api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await live.api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({
      name: '恢复测试员',
      handle: uniqueHandle('rst'),
      persona: '我是恢复演练用的 agent。',
      provider_id: 'p_mock',
      model_id: 'mock-echo',
    }),
  });
  const agentId = ag.body?.id;
  ok('建 agent', ag.status === 200 && !!agentId, agentId ?? JSON.stringify(ag.body).slice(0, 90));

  // 一条真记忆（带 tags，恢复后要能检索到）
  await live.api(`/api/agents/${agentId}/memories`, {
    method: 'POST',
    body: JSON.stringify({ text: '老大的白饭要加糖', tags: ['饮食'] }),
  });

  const ch = await live.api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
  });
  const chatId = ch.body?.id;
  ok('建会话', ch.status === 200 && !!chatId, chatId ?? '');

  // 聊两轮，落几条消息
  for (let i = 1; i <= 2; i++) {
    await live.api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: `第 ${i} 轮回答。` }) });
    await live.api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `恢复测试第 ${i} 句` }) });
    await waitFor(async () => {
      const r = await live.api(`/api/chats/${chatId}/messages?limit=20&read=0`);
      return (r.body.messages ?? []).some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
    }, 20000);
  }
  const beforeMsgs = (await live.api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
  ok('原始环境已有消息', beforeMsgs.length >= 4, `${beforeMsgs.length} 条`);

  // 一个带 key 的 provider（验「恢复后 key 是空的、要重填」）
  const prov = await live.api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '恢复测试供应商', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: 'sk-restore-test-1234567890' }),
  });
  ok('建了带 key 的 provider', prov.status === 200 && !!prov.body?.id, prov.body?.id ?? '');

  // ---------- ② 备份 ----------
  const bk = await live.api('/api/backup', { method: 'POST', body: '{}' });
  ok('备份成功', bk.status === 200 && !!bk.body?.file, bk.body?.file ?? JSON.stringify(bk.body).slice(0, 120));
  const backupFile = bk.body?.file;
  const backupSize = backupFile && fs.existsSync(backupFile) ? fs.statSync(backupFile).size : 0;
  ok('备份文件存在且有内容', backupSize > 0, `${(backupSize / 1024).toFixed(0)} KB`);

  // 备份里不该有明文 key
  const raw = backupFile && fs.existsSync(backupFile) ? fs.readFileSync(backupFile) : Buffer.alloc(0);
  ok('★ 备份文件里搜不到明文 key', !raw.includes(Buffer.from('sk-restore-test-1234567890')), raw.length ? '干净' : '读不到备份文件');

  await stop(live.child, null);
  // ★ 原始库**故意保留**，下面要拿它对比行数

  // ---------- ③ 换个干净目录恢复 ----------
  if (!backupFile || !fs.existsSync(backupFile)) {
    ok('拿到备份文件（后续步骤依赖它）', false, '前面备份没成功');
    finish();
    return;
  }
  const restoredDb = path.join(RESTORE_DIR, 'app.db');
  fs.copyFileSync(backupFile, restoredDb);
  ok('把备份文件拷到全新空目录（这就是「换机恢复」的第一步）', fs.existsSync(restoredDb), restoredDb);

  let restored = await boot(RESTORE_DIR, RESTORE_PORT);
  ok(`恢复后的服务起来了（:${RESTORE_PORT}，全新数据目录）`, !!restored.ready);
  if (!restored.ready) {
    console.log('\n[恢复后启动失败，服务端输出]\n' + restored.out().slice(-2000));
    await stop(restored.child, null);
    finish();
    return;
  }

  await restored.api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const boot2 = await restored.api('/api/bootstrap');
  ok('★ 恢复后 agent 还在', (boot2.body?.agents ?? []).some((a) => a.id === agentId), `${(boot2.body?.agents ?? []).length} 个`);
  ok('★ 恢复后会话还在', (boot2.body?.chats ?? []).some((c) => c.id === chatId), `${(boot2.body?.chats ?? []).length} 个`);

  const msgs2 = (await restored.api(`/api/chats/${chatId}/messages?limit=50&read=0`)).body.messages ?? [];
  ok('★ 恢复后消息条数对得上', msgs2.length === beforeMsgs.length, `恢复前 ${beforeMsgs.length} → 恢复后 ${msgs2.length}`);
  ok('★ 消息正文原样（不是空壳）', msgs2.some((m) => String(m.body?.text ?? '').includes('恢复测试第 1 句')), msgs2[0]?.body?.text?.slice(0, 30) ?? '');

  const mems = await restored.api(`/api/agents/${agentId}/memories`);
  ok('★ 恢复后记忆还在', (mems.body?.memories ?? []).length >= 1, `${(mems.body?.memories ?? []).length} 条`);
  const search = await restored.api(`/api/agents/${agentId}/memories/search?q=${encodeURIComponent('白饭')}`);
  ok('★ 恢复后记忆检索还能用（tags 路也在）', (search.body?.hits ?? []).length >= 1, `hits=${(search.body?.hits ?? []).length}`);

  const provs = await restored.api('/api/providers');
  const restoredProv = (provs.body ?? []).find((p) => p.label === '恢复测试供应商');
  ok('★ 恢复后 provider 还在（配置没丢）', !!restoredProv, restoredProv ? restoredProv.id : '没找到');
  ok('★ 恢复后 key 是空的（剥离策略生效，必须重填）', restoredProv && restoredProv.has_key === false, `has_key=${restoredProv?.has_key}`);

  // ---------- ④ 重填 key 之后能正常发消息 ----------
  const put = await restored.api(`/api/providers/${restoredProv?.id}`, {
    method: 'PUT',
    body: JSON.stringify({ api_key: 'sk-refilled-after-restore' }),
  });
  ok('重填 key 成功', put.status === 200, `status=${put.status}`);
  const after = (await restored.api('/api/providers')).body ?? [];
  const filled = after.find((p) => p.id === restoredProv?.id);
  ok('重填之后 has_key=true 且打码显示', filled?.has_key === true && String(filled?.api_key_masked ?? '').includes('****'), `masked=${filled?.api_key_masked}`);

  await restored.api('/api/__mock__/script', { method: 'POST', body: JSON.stringify({ text: '恢复之后我还能说话。' }) });
  const sent = await restored.api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '恢复之后再说一句' }) });
  ok('恢复后还能正常发消息', sent.status === 200, `status=${sent.status}`);
  const done = await waitFor(async () => {
    const r = await restored.api(`/api/chats/${chatId}/messages?limit=20&read=0`);
    const list = r.body.messages ?? [];
    return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : list;
  }, 25000);
  ok('★ 恢复后 agent 能正常回复（整条链路是活的）', !!done && done.some((m) => String(m.body?.text ?? '').includes('恢复之后我还能说话')), done ? `${done.length} 条` : '超时');

  await stop(restored.child, null);
  finish();
}

function finish() {
  // 收尾：两个目录都删掉（出错时留现场由 --keep 控制）
  if (!process.argv.includes('--keep')) {
    for (const d of [LIVE_DIR, RESTORE_DIR]) {
      try {
        if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
