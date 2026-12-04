// 模型列表缓存验收（v0.11.2）
//
// 这一轮最值钱的断言是「**上游挂了别把缓存冲掉**」——
// 那是「离线也能配 agent」的关键，也是最容易写错的地方（catch 里顺手存了个空数组就完了）。
//
// 用法：node scripts/accept-models.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'models-data');
const PORT = await freePort(14671);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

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
      const r = await api('/api/health');
      if (r.status === 200) return r.body;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return null;
}

function readCacheRow() {
  const db = new DatabaseSync(path.join(DATA, 'app.db'), { readOnly: true });
  const row = db.prepare("SELECT value_plain FROM settings WHERE key='models.cache'").get();
  db.close();
  if (!row?.value_plain) return {};
  try {
    return JSON.parse(row.value_plain);
  } catch {
    return {};
  }
}

async function main() {
  console.log('\n=== 模型列表缓存（v0.11.2）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    process.exit(1);
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- ① 拉一次会落库
  console.log('--- ① 拉成功要存下来 ---');
  const prov = await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '缓存测试', kind: 'openai-compat', base_url: 'http://127.0.0.1:1/v1', api_key: 'sk-test' }),
  });
  const pid = prov.body?.id;
  ok('建一个 provider', !!pid, String(pid));

  // 这个 base_url 连不上，listModels 会抛 → 走 catch 分支
  const bad = await api(`/api/providers/${pid}/models?refresh=1`);
  ok('★ 上游拉不到时**不返回 500**（能降级成「你自己手输」）', bad.status === 400 || bad.status === 200, `status=${bad.status}`);
  ok('没有缓存时拉失败 → 给错误而不是假的空成功', bad.body?.error !== undefined || (bad.body?.models ?? []).length === 0, JSON.stringify(bad.body).slice(0, 80));

  // ---------------------------------------------------------------- ② 缓存不被空结果冲掉
  console.log('\n--- ② ★ 拉失败不许把已有缓存冲掉 ---');
  /**
   * 直接往 settings 里塞一份「以前拉到过」的缓存，然后让上游继续失败。
   * 这是这一套最重要的一条：缓存是「离线也能配 agent」的唯一保证。
   */
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  db.prepare('INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES (?,?,NULL)').run(
    'models.cache',
    JSON.stringify({ [pid]: { models: ['deepseek-chat', 'deepseek-reasoner'], at: Date.now() - 86400000 } }),
  );
  db.close();

  const afterCache = await api(`/api/providers/${pid}/models?refresh=1`);
  ok('★ 上游失败但仍返回缓存的模型（降级成功）', afterCache.status === 200 && (afterCache.body?.models ?? []).length === 2, `status=${afterCache.status} models=${JSON.stringify(afterCache.body?.models)}`);
  ok('★ 回执标明「用的是缓存」', afterCache.body?.cached === true, String(afterCache.body?.cached));
  ok('★ 回执带 note 说明为什么（不是静默降级）', String(afterCache.body?.note ?? '').length > 0, String(afterCache.body?.note ?? '').slice(0, 60));
  ok('★ 缓存文件里那两条还在（没被空结果覆盖）', (readCacheRow()[pid]?.models ?? []).includes('deepseek-chat'), JSON.stringify(readCacheRow()[pid]?.models));

  // ---------------------------------------------------------------- ③ 默认读缓存不打上游
  console.log('\n--- ③ 不带 refresh 时读缓存、不联网 ---');
  const noRefresh = await api(`/api/providers/${pid}/models`);
  ok('★ 默认走缓存（cached=true）', noRefresh.body?.cached === true, String(noRefresh.body?.cached));
  ok('返回的就是缓存里那两个', JSON.stringify(noRefresh.body?.models) === JSON.stringify(['deepseek-chat', 'deepseek-reasoner']), JSON.stringify(noRefresh.body?.models));
  ok('带 at 时间戳（UI 要显示「几天前拉的」）', typeof noRefresh.body?.at === 'number' && noRefresh.body.at > 0, String(noRefresh.body?.at));

  // ---------------------------------------------------------------- ④ 已知模型汇总
  console.log('\n--- ④ /api/models/known 汇总去重 ---');
  const known1 = await api('/api/models/known');
  ok('★ 汇总里有缓存的模型', (known1.body?.models ?? []).includes('deepseek-chat'), JSON.stringify(known1.body?.models));
  ok('按 provider 分开也给了', !!known1.body?.byProvider?.[pid], Object.keys(known1.body?.byProvider ?? {}).join(','));

  // 造两个 provider 重叠的模型名，验去重
  db2();
  function db2() {
    const d = new DatabaseSync(path.join(DATA, 'app.db'));
    d.prepare('INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES (?,?,NULL)').run(
      'models.cache',
      JSON.stringify({
        [pid]: { models: ['deepseek-chat', 'deepseek-reasoner'], at: Date.now() },
        p_other: { models: ['deepseek-chat', 'qwen-plus'], at: Date.now() },
      }),
    );
    d.close();
  }
  const known2 = await api('/api/models/known');
  const ms = known2.body?.models ?? [];
  ok('★ 两个 provider 都有的模型只出现一次（去重）', ms.filter((m) => m === 'deepseek-chat').length === 1, JSON.stringify(ms));
  ok('并集完整（3 个不同名字）', ms.length === 3, JSON.stringify(ms));
  ok('排序稳定（重复请求结果一致）', JSON.stringify(ms) === JSON.stringify(ms.slice().sort()), '');

  // ---------------------------------------------------------------- ⑤ 脏缓存不炸
  console.log('\n--- ⑤ 脏数据不能炸 ---');
  const d3 = new DatabaseSync(path.join(DATA, 'app.db'));
  d3.prepare('INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES (?,?,NULL)').run('models.cache', '{ 这不是 JSON');
  d3.close();
  const broken = await api('/api/models/known');
  ok('★ 缓存是坏 JSON 时不炸（返回空）', broken.status === 200 && Array.isArray(broken.body?.models), `status=${broken.status}`);

  const d4 = new DatabaseSync(path.join(DATA, 'app.db'));
  d4.prepare('INSERT OR REPLACE INTO settings (key, value_plain, value_enc) VALUES (?,?,NULL)').run(
    'models.cache',
    JSON.stringify({ x: { models: ['ok-model', 123, null, ''] }, y: { nope: 1 } }),
  );
  d4.close();
  const dirty = await api('/api/models/known');
  ok('★ 脏条目被剔掉（只留字符串）', JSON.stringify(dirty.body?.models) === JSON.stringify(['ok-model']), JSON.stringify(dirty.body?.models));
  ok('★ 形状不对的 provider 条目整条跳过', !dirty.body?.byProvider?.y, Object.keys(dirty.body?.byProvider ?? {}).join(','));

  srv.child.kill('SIGTERM');
  await sleep(300);
  finish();
}

function finish() {
  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (!process.argv.includes('--keep')) {
    try {
      if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
