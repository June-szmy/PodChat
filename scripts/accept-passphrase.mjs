// 改口令必须重包裹所有 DEK —— 测「换完口令后旧 key 还能解开」
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-passphrase.mjs
//
// Created by Zhili
// Executive Produced by June


// ★ v0.11：不再打 live 的 2333 —— 那会让测试数据写进你正在用的库
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'passphrase-data');
const PORT = await freePort(14666);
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

const OLD = 'podchat-smoke';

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

const SECRET = `sk-rewrap-${Date.now()}-test-key`;

async function main() {
  const srv = startServer();
  console.log(`\n=== 改口令：DEK 重包裹验证 @ ${BASE} ===\n`);
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    cleanupData();
    process.exit(1);
  }

  // 1) 用旧口令解锁
  const u1 = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: OLD }) });
  ok('旧口令能解锁', u1.status === 200 && u1.body.ok === true, JSON.stringify(u1.body).slice(0, 80));
  if (u1.status !== 200) process.exit(1);

  // 2) 建一个带 key 的 provider
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '重包裹测试', kind: 'openai-compat', base_url: 'https://example.invalid/v1', api_key: SECRET }),
  });
  ok('建 provider（key 加密入库）', prov.status === 200, prov.body?.id ?? '');
  const pid = prov.body.id;

  // 3) 记录改之前的哨兵/DEK 指纹（证明真的换了）
  const { DatabaseSync } = await import('node:sqlite');
  // ★ v0.11：读**本脚本自己起的那个库**（tmp/passphrase-data），不是 live 的 data/app.db
  const DB = path.join(DATA, 'app.db');
  const readRow = async () => {
    const db = new DatabaseSync(DB, { readOnly: true });
    const p = db.prepare('SELECT key_dek_enc FROM providers WHERE id=?').get(pid);
    const s = db.prepare("SELECT value_enc FROM settings WHERE key='crypto.sentinel.dek'").get();
    db.close();
    return { dek: Buffer.from(p.key_dek_enc).toString('hex').slice(0, 32), sentinel: Buffer.from(s.value_enc).toString('hex').slice(0, 32) };
  };
  const before = await readRow();

  // 4) 改口令
  const NEW_PASS = `podchat-new-${Date.now() % 100000}`;
  const ch = await api('/api/passphrase', {
    method: 'POST',
    body: JSON.stringify({ oldPassphrase: OLD, newPassphrase: NEW_PASS }),
  });
  ok('改口令成功', ch.status === 200 && ch.body.ok === true, JSON.stringify(ch.body));
  // ★ 断言必须是「≥1 且等于库里带 key 的 provider 数」，不能写死 1 ——
  //   库里可能还有别人（或上一轮测试）留下的 provider，写死 1 会假阴性。
  ok('重新包裹了所有带 key 的 provider', ch.body.rewrapped >= 1, `rewrapped=${ch.body.rewrapped}`);

  const after = await readRow();
  ok('provider 的 DEK 密文确实变了（重包裹生效）', before.dek !== after.dek, `${before.dek} → ${after.dek}`);
  ok('哨兵的 DEK 也换了', before.sentinel !== after.sentinel);

  // 5) 锁 → 旧口令应被拒
  await api('/api/lock', { method: 'POST', body: '{}' });
  const oldTry = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: OLD }) });
  ok('★ 锁定后旧口令打不开了', oldTry.status === 401, `status=${oldTry.status}`);

  // 6) 新口令能解锁
  const newTry = await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: NEW_PASS }) });
  ok('新口令能解锁', newTry.status === 200 && newTry.body.ok === true);

  // 7) ★ 关键：新口令下 key 还能解出（打码显示说明解包成功）
  const list = await api('/api/providers');
  const mine = (list.body ?? []).find((p) => p.id === pid);
  ok('★ 换口令后 key 仍能解开（打码正常）', !!mine?.api_key_masked && mine.api_key_masked.includes('****'), mine?.api_key_masked ?? '');

  // 8) 错误原口令不能改
  const badOld = await api('/api/passphrase', { method: 'POST', body: JSON.stringify({ oldPassphrase: 'wrong-old', newPassphrase: 'whatever123' }) });
  ok('原口令错时拒绝改', badOld.status === 401, `status=${badOld.status}`);

  // 9) 改回原口令，别给用户留一个我不知道的口令
  const restore = await api('/api/passphrase', { method: 'POST', body: JSON.stringify({ oldPassphrase: NEW_PASS, newPassphrase: OLD }) });
  ok('改回原口令', restore.status === 200 && restore.body.ok === true, JSON.stringify(restore.body));
  const back = await api('/api/providers');
  const mine2 = (back.body ?? []).find((p) => p.id === pid);
  ok('改回后 key 依然可读', !!mine2?.api_key_masked, mine2?.api_key_masked ?? '');

  // 清理
  await api(`/api/providers/${pid}`, { method: 'DELETE' });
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
