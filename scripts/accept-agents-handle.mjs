// 测试 agent 的 handle 唯一性 + 服务端冲突契约验收
//
// ★ 这一套是被「偶发红」逼出来的，记一下来龙去脉：
//   accept-p1 / p1b / p2a / passphrase 这几套**直接打 live 的 2333 库**（不建独立 DATA_DIR），
//   而它们造 agent 用的 handle 是 `t${i+1}${Date.now() % 1000}` 这种
//   「前缀 + 0~999 尾数」的形状。handle 在库里是 UNIQUE 的，跑够多轮尾数必然重复
//   （实测 live 库里堆了 169 个测试 agent，t1xxx 占了 4.9%、mm*xxx 各占 2.3%），
//   于是「建 3 个 agent」偶发红 —— 而同一套代码单独跑永远是绿的。
//
//   两个问题一起验：
//     A. handle 撞车时服务端必须给 **409 + 说清是 handle 撞了**，不能是空 body 的 500
//        （以前 UNIQUE 约束直接抛到最外层，日志里只有一句 UNIQUE constraint failed）
//     B. 验收脚本用的 uniqueHandle() 真的不撞（这是「以后不会再偶发红」的保证）
//
// 用法：node scripts/accept-agents-handle.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'handle-data');
const PORT = await freePort(14618);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, raw: text };
}

async function waitFor(fn, timeout = 30000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

// ---------------------------------------------------------------- A. uniqueHandle 纯函数

function testUniqueHandle() {
  console.log('\n--- A. uniqueHandle()：造得出真的唯一 handle ---');
  const N = 500;
  const set = new Set();
  for (let i = 0; i < N; i++) set.add(uniqueHandle('mm1'));
  ok(`★ 连造 ${N} 个同前缀 handle 不重复（旧写法尾数只有 1000 个槽，早晚撞）`, set.size === N, `unique=${set.size}/${N}`);

  // 阴性对照：旧写法在同一毫秒下**必然**撞（这就是当初偶发红的成因）
  const t = Date.now();
  const oldStyle = new Set([0, 1, 2].map(() => `mm1${t % 1000}`));
  ok(
    '阴性对照：旧写法 `mm1${Date.now()%1000}` 在同一毫秒内必然撞（成因复现）',
    oldStyle.size === 1,
    `三种写法产出 ${oldStyle.size} 个不同值`,
  );

  ok('handle 里不含 @（发出去会变成 @@）', !uniqueHandle('x').includes('@'), uniqueHandle('x'));
  ok('handle 只含 [a-z0-9_]（能直接进 @ 补全）', /^[a-z0-9_]+$/.test(uniqueHandle('probe')), uniqueHandle('probe'));
  ok('带得进人读的前缀（库里一眼看出是哪套脚本造的）', uniqueHandle('soak').startsWith('soak_'), uniqueHandle('soak'));
}

// ---------------------------------------------------------------- B. 服务端冲突契约

async function testServer() {
  console.log('\n--- B. 服务端：handle 撞车必须是 409，不是 500 ---');
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const handle = uniqueHandle('probe');
  const mk = (h) =>
    api('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ name: '撞车探针', handle: h, persona: 'x', provider_id: 'p_mock', model_id: 'mock-echo' }),
    });

  const first = await mk(handle);
  ok('第一次建成功（200 + 拿到 id）', first.status === 200 && !!first.body?.id, first.body?.id ?? first.raw.slice(0, 80));

  const second = await mk(handle);
  ok('★ 同 handle 再建 → 409（以前是空 body 的 500）', second.status === 409, `status=${second.status} body=${second.raw.slice(0, 120)}`);
  ok(
    '★ 409 的 body 说清了「是 handle 撞了」（调用方能据此换名重试）',
    second.body?.conflict === 'handle' && String(second.body?.error ?? '').includes(handle),
    `conflict=${second.body?.conflict} error=${String(second.body?.error ?? '').slice(0, 60)}`,
  );
  ok('★ 409 不是 500：响应体不是空串（列上面那个 500 的真实症状）', second.raw.length > 0, `${second.raw.length} 字节`);

  // 阴性：不撞的时候不该被误拒
  const other = await mk(uniqueHandle('probe'));
  ok('阴性：换个 handle 就能建（不是把所有创建都拒了）', other.status === 200 && !!other.body?.id, `status=${other.status}`);

  // 阴性：不带 handle 时服务端自己生成，不该撞
  const noHandle = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '无 handle', persona: 'x', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  ok('阴性：不传 handle 也能建（服务端自己生成 a<id尾6>）', noHandle.status === 200 && !!noHandle.body?.handle, `handle=${noHandle.body?.handle}`);

  // 连造 30 个：验「批量建也不会撞」
  const many = [];
  for (let i = 0; i < 30; i++) {
    const r = await mk(uniqueHandle('bulk'));
    if (r.status === 200) many.push(r.body.id);
  }
  ok('★ 连造 30 个 agent 全成功（旧写法在这个量级就已经会偶发撞）', many.length === 30, `成功 ${many.length}/30`);

  // ★ 改名的冲突也要是 409（同一条规则，不能只修创建那条）
  const renameDup = await api(`/api/agents/${many[0]}`, {
    method: 'PUT',
    body: JSON.stringify({ handle: first.body.handle }),
  });
  ok(
    '★ 改名改成别人的 handle → 也是 409（不能只修创建那条路）',
    renameDup.status === 409,
    `status=${renameDup.status} body=${renameDup.raw.slice(0, 100)}`,
  );

  // 清理
  for (const id of many) await api(`/api/agents/${id}`, { method: 'DELETE' });
  for (const id of [first.body?.id, other.body?.id, noHandle.body?.id].filter(Boolean)) {
    await api(`/api/agents/${id}`, { method: 'DELETE' });
  }
  // ★ 用「本套造出来的 handle 还在不在」判清理，不要用「库里还剩几个 agent」——
  //   独立 DATA_DIR 会 seed 一个「知理」+ 一个默认 agent，用总数会永远假红（第一次跑就踩到了）。
  const left = await api('/api/agents');
  const mine = (left.body ?? []).filter((a) => /^(probe|bulk)_/.test(String(a.handle)));
  ok('清理干净（本套造的 probe_/bulk_ agent 一个不剩）', mine.length === 0, `剩 ${mine.length} 个：${mine.map((a) => a.handle).join(',') || '无'}`);
}

// ---------------------------------------------------------------- v0.21.13：max_tokens 默认值 + 存量脚本

/**
 * 两件事：
 *   ① 新建 agent 的默认 `params.max_tokens` 必须 = 65536（v0.21.13 从 1024 抬上来的）
 *   ② 存量脚本 `bump-max-tokens.mjs`：dry-run 不写 / 只动 1024 / 2048 不碰 / --apply 写 65536 / --revert 还原
 *
 * ★ 都打在**本套自己的隔离库**上：脚本 `--data` 指过来，改完还原，不碰 live。
 */
async function testMaxTokens() {
  console.log('\n--- v0.21.13 max_tokens 默认值 + 存量脚本 ---');

  // ① 新建默认值
  const h = uniqueHandle('tok');
  const created = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '默认值探针', handle: h, persona: '测 max_tokens 默认值。' }),
  });
  ok('新建 agent 的默认 max_tokens = 65536（不是 1024）', created.status === 200 && created.body?.params?.max_tokens === 65536, JSON.stringify(created.body?.params ?? created.body ?? {}).slice(0, 120));

  // 准备：把一个 agent 改成旧默认 1024，另一个改成「用户故意配的」2048
  const db = new DatabaseSync(path.join(DATA, 'app.db'));
  const all = db.prepare("SELECT id, name, params_json FROM agents WHERE handle NOT LIKE 'probe%' ORDER BY name").all();
  const a = all[0];
  const b = all[1];
  if (!a || !b) {
    ok('库里有至少两个 agent 供脚本测试', false, `只有 ${all.length} 个`);
    db.close();
    return;
  }
  const withMax = (raw, v) => {
    const p = raw ? JSON.parse(raw) : {};
    p.max_tokens = v;
    return JSON.stringify(p);
  };
  const aOld = withMax(a.params_json, 1024);
  const bOld = withMax(b.params_json, 2048);
  db.prepare('UPDATE agents SET params_json=? WHERE id=?').run(aOld, a.id);
  db.prepare('UPDATE agents SET params_json=? WHERE id=?').run(bOld, b.id);
  const readMax = (id) => {
    const row = db.prepare('SELECT params_json FROM agents WHERE id=?').get(id);
    return row?.params_json ? JSON.parse(row.params_json).max_tokens : undefined;
  };

  // ② dry-run：列出候选但不写
  const dry = runBump([]);
  ok('dry-run：退出 0，并列出候选', dry.status === 0 && /候选/.test(dry.stdout), `exit=${dry.status}`);
  ok('★★ dry-run 一个字节都没写（1024 还是 1024）', readMax(a.id) === 1024, String(readMax(a.id)));

  // ③ --apply：只动 1024，2048 不碰
  const applied = runBump(['--apply']);
  ok('--apply：退出 0', applied.status === 0, `exit=${applied.status} ${applied.stderr.slice(-200)}`);
  ok('★★ 抬上去了（1024 → 65536）', readMax(a.id) === 65536, String(readMax(a.id)));
  ok('★★ 用户故意配的 2048 不被碰', readMax(b.id) === 2048, String(readMax(b.id)));
  const audit = db.prepare("SELECT value_plain FROM settings WHERE key='agents.max_tokens_bumped'").get();
  ok('★ 审计行存了旧 params_json（能回滚，不是一个光秃秃的 flag）', !!audit?.value_plain && audit.value_plain.includes(a.id), audit?.value_plain ? audit.value_plain.slice(0, 80) : '(无)');

  // ④ --revert：按审计还原
  const reverted = runBump(['--revert']);
  ok('--revert：退出 0 且还原成原样（含 temperature/reasoning 等其它键）', reverted.status === 0 && readMax(a.id) === 1024, `exit=${reverted.status} max=${readMax(a.id)} err=${(reverted.stderr ?? '').slice(-200)}`);
  const rowBack = db.prepare('SELECT params_json FROM agents WHERE id=?').get(a.id);
  ok('★ 还原是**逐字节**回到旧 JSON（不是「把 1024 再写回去」）', rowBack?.params_json === aOld, `now=${String(rowBack?.params_json).slice(0, 80)}`);

  db.close();
}

/** 跑 bump-max-tokens（隔离数据目录） */
function runBump(args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'bump-max-tokens.mjs'), '--data', DATA, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, TMP: path.join(ROOT, 'tmp', 'esbuild-tmp'), TEMP: path.join(ROOT, 'tmp', 'esbuild-tmp') },
  });
}

// ---------------------------------------------------------------- 主流程

async function main() {
  console.log('\n=== 测试 agent handle 唯一性 + 服务端冲突契约 ===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  testUniqueHandle();

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  const ready = await waitFor(async () => {
    try {
      const r = await api('/api/health');
      return r.status === 200 ? r.body : null;
    } catch {
      return null;
    }
  }, 30000);
  ok(`冷启动（独立端口 ${PORT}）`, !!ready);

  try {
    await testServer();
    await testMaxTokens();
  } catch (e) {
    ok('服务端契约段跑完（没抛异常）', false, String(e));
  }

  child.kill('SIGTERM');
  await sleep(400);
  if (fs.existsSync(DATA)) {
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n摘要：${pass}/${results.length} 通过`);
  if (pass !== results.length) {
    console.log('\n--- 服务日志尾部 ---');
    console.log(out.split('\n').slice(-25).join('\n'));
  }
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
