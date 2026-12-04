// 表情命名空间归一化验收（v0.13.3）
//
// 千问第七轮第 4 条，也是我自己判断「该提前做」的那条：
//
//   已上线的唯一性用的是**未归一化**比较，`DeepSeek肯定` 和 `deepseek肯定` 能共存。
//   加归一化会让**存量数据「变成非法」** —— 这是和前面所有 bug 都不同的一类风险。
//
// 这一套盯四件事：
//   ① `normalizeKey` 的规则（NFKC / 小写 / 去括号 / 去空白）
//   ② ★★ **两处实现不能漂**（core 一份、db 迁移里一份，靠这条断言对齐）
//   ③ ★★ **迁移不能翻车**：造一个「归一化后撞车」的老库，重启后
//        · 撞车的整组被标 conflict=1
//        · 唯一索引**仍然建得起来**（partial `WHERE conflict=0`）
//        · 它们**不参与命中**（宁可不发，不发错）
//   ④ 歧义不取第一个：两条撞车 → lookup 返回 ambiguous
//
// 用法：node scripts/accept-sticker-norm.mjs
//
// Created by Zhili
// Executive Produced by June
import { useDataDir, assertIsolated } from './lib/isolate.mjs'; // ★ v0.21.12：必须在任何服务端模块之前

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeKey } from '../apps/server/src/core/stickers.ts';
import { normalizeKeyForMigration } from '../apps/server/src/db/index.ts';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'sticker-norm-data');
useDataDir(DATA); // ★ v0.21.12：父进程与子服务必须同一个库
assertIsolated(); // ★ v0.21.12：父进程的库必须落在 tmp/ 下
const PORT = await freePort(14699);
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
      /* not up */
    }
    await sleep(200);
  }
  return null;
}

/**
 * ★★ 走 HTTP 查，不直接 import `lookupSticker`。
 *
 *   验收脚本是**独立进程**，直接 import 那个函数会让它去查**自己进程**的库
 *   （那份库是空的），于是断言会「看起来跑了、其实查了错库」—— 假绿。
 *   这类假绿只能靠架构避免：**一切走 HTTP**。
 */
const resolve = (label) => api(`/api/stickers/resolve?label=${encodeURIComponent(label)}`).then((r) => r.body);

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function main() {
  console.log('\n=== 表情命名空间归一化（v0.13.3）===\n');

  // ================================================================ ① 规则
  console.log('--- ① normalizeKey 的规则 ---');
  ok('去方括号', normalizeKey('[鲜花]') === '鲜花', normalizeKey('[鲜花]'));
  ok('★ 全角方括号 → 半角（NFKC）', normalizeKey('［鲜花］') === '鲜花', normalizeKey('［鲜花］'));
  ok('★ 大小写折叠', normalizeKey('DeepSeek肯定') === normalizeKey('deepseek肯定'), normalizeKey('DeepSeek肯定'));
  ok('去首尾空白', normalizeKey('  鲜花  ') === '鲜花', normalizeKey('  鲜花  '));
  ok('去内部空白（`鲜 花` 和 `鲜花` 同一个）', normalizeKey('鲜 花') === '鲜花', normalizeKey('鲜 花'));
  ok('★ 全角字母也折叠', normalizeKey('ＡＢＣ') === 'abc', normalizeKey('ＡＢＣ'));
  ok('中文不受影响', normalizeKey('[鲸鱼娘点头]') === '鲸鱼娘点头', normalizeKey('[鲸鱼娘点头]'));
  ok('空串还是空串', normalizeKey('') === '' && normalizeKey('  ') === '', '');

  /**
   * ★★ v0.13.4（千问第八轮第 6 条）：三个**没说清的口径**，现在逐个写清楚并断言。
   *
   *   她要求的是「写明口径」，「不管」也是合法口径 —— 但必须是被决定的，不是漏掉的。
   *   这里的断言就是那份口径的可执行版本（文档在 DESIGN §22.10.14.1）：
   *
   *   | 口径 | 决定 | 为什么 |
   *   |---|---|---|
   *   | U+FE0F 变体选择符 | **不管**（`[🥺️]` 与 `[🥺]` 是两个键） | 剥了会让某些 emoji 的渲染形态变掉；而贴纸名字是人手输入的，同一个人不太会两种写法混用 |
   *   | 零宽字符（U+200B/C/D、U+FEFF） | **不管** | U+200D 是 emoji 连字（👨‍👩‍👧）的必要成分，全剥会改变语义 |
   *   | 大小写 | **toLowerCase，不做 Unicode casefold** | 土耳其 İ / 德语 ß 折叠在中文场景没有收益，换来的是一份更难解释的规则 |
   */
  console.log('\n--- ①b ★★ 三个「不管」的口径（决定了就要钉住，不能有一天悄悄变） ---');
  ok('★ NFD 输入会被 NFKC 折回 NFC（`e` + 组合重音 = `é`）', normalizeKey('[cafe\u0301]') === normalizeKey('[café]'), `${JSON.stringify(normalizeKey('[cafe\u0301]'))} vs ${JSON.stringify(normalizeKey('[café]'))}`);
  ok(
    '★ 口径①：U+FE0F 变体选择符**不折**（两个写法是两个键）',
    normalizeKey('[🥺\uFE0F]') !== normalizeKey('[🥺]'),
    `${JSON.stringify(normalizeKey('[🥺\uFE0F]'))} ≠ ${JSON.stringify(normalizeKey('[🥺]'))}`,
  );
  ok(
    '★ 口径②：零宽字符**不剥**（U+200D 是 emoji 连字必需）',
    normalizeKey('[a\u200Db]') !== normalizeKey('[ab]'),
    `${JSON.stringify(normalizeKey('[a\u200Db]'))} ≠ ${JSON.stringify(normalizeKey('[ab]'))}`,
  );
  ok('★ 口径③：用 toLowerCase 而不是 casefold（德语 ß 不折成 ss）', normalizeKey('[ß]') !== normalizeKey('[ss]'), `${JSON.stringify(normalizeKey('[ß]'))} vs ${JSON.stringify(normalizeKey('[ss]'))}`);
  ok('（对照）土耳其 İ 走的是 toLowerCase 的默认行为，不是 casefold', normalizeKey('[İ]') === 'i̇', JSON.stringify(normalizeKey('[İ]')));

  // ================================================================ ② 两处实现一致
  console.log('\n--- ② ★★ 两处实现不能漂（core 一份 / db 迁移一份）---');
  const samples = ['[鲜花]', '［鲜花］', '  鲜花 ', 'DeepSeek肯定', 'deepseek肯定', 'ＡＢＣ', '鲜 花', '', '[鲸鱼娘点头]', '🥺', 'A b C', 'cafe\u0301', '[café]', 'ß', 'İ'];
  const drift = samples.filter((s) => normalizeKey(s) !== normalizeKeyForMigration(s));
  ok('★★ 样本逐条对比：两处结果完全相同', drift.length === 0, drift.length ? `不一致：${JSON.stringify(drift)}` : `${samples.length} 个样本全一致`);

  // ================================================================ 服务端
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });
  let srv = startServer();
  if (!(await waitReady())) {
    console.log('\n[启动失败]\n' + srv.getOut().slice(-2000));
    srv.child.kill('SIGTERM');
    finish();
    return;
  }
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const up = await fetch(`${BASE}/api/upload?name=s.png`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG });
  const upJson = await up.json();

  console.log('\n--- ③ 写入时按归一化查重 ---');
  const a = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[DeepSeek肯定]' }) });
  ok('建第一张', a.status === 200, a.body?.sticker?.label);
  const b = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[deepseek肯定]' }) });
  ok('★★ 只是大小写不同 → 拒绝（以前能共存）', b.status === 400, `status=${b.status}`);
  const c = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '［deepseek肯定］' }) });
  ok('★★ 全角方括号也拦住', c.status === 400, `status=${c.status}`);
  const d = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ blob: upJson.blob, label: '[鲜花]' }) });
  ok('换个不撞的能建', d.status === 200, d.body?.sticker?.label);

  console.log('\n--- ③ 命中：归一化之后同一件事 ---');
  const found1 = await resolve('deepseek肯定');
  ok('★ 用小写查得到大写那张', found1.result === 'hit', found1.result);
  ok('★ 归一化键也一起回出来（排查用）', found1.normalizedKey === 'deepseek肯定', String(found1.normalizedKey));
  const found2 = await resolve('［鲜花］');
  ok('★ 用全角查得到半角那张', found2.result === 'hit' && found2.sticker.label === '[鲜花]', found2.result);
  const found3 = await resolve('完全不相关');
  ok('★ 查不到就是 miss（不做模糊匹配 —— 模糊命中比 miss 更坏）', found3.result === 'miss', found3.result);

  // ================================================================ ④ 迁移不能翻车
  console.log('\n--- ④ ★★ 迁移：造一个「归一化后撞车」的老库 ---');
  srv.child.kill('SIGTERM');
  await sleep(800);

  /**
   * 模拟 v0.13.2 时代的老数据：`DeepSeekA` 和 `deepseeka` 归一化后是同一个键，
   * 但当时按未归一化比较，所以它俩合法共存。
   *
   * 做法：先把 partial 唯一索引删掉（否则插不进去），再插两条 conflict=0 的。
   */
  const dbPath = path.join(DATA, 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec('DROP INDEX IF EXISTS idx_stickers_norm');
  const now = Date.now();
  const ins = db.prepare(
    'INSERT INTO stickers (id,blob,thumb,label,aliases_json,scope,owner_id,uses,last_used_at,created_at,normalized_key,conflict) VALUES (?,?,?,?,?,?,?,0,NULL,?,?,0)',
  );
  ins.run('legacy_a', upJson.blob, null, '[DeepSeekA]', '[]', 'global', null, now, 'deepseeka');
  ins.run('legacy_b', upJson.blob, null, '[deepseeka]', '[]', 'global', null, now + 1, 'deepseeka');
  db.close();
  console.log('  造出两条 normalized_key 相同的老数据（conflict=0）');

  srv = startServer();
  ok('重启（跑一次 migrate）', !!(await waitReady()));
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const db2 = new DatabaseSync(dbPath, { readOnly: true });
  const legacy = db2.prepare("SELECT id, conflict, normalized_key FROM stickers WHERE id IN ('legacy_a','legacy_b') ORDER BY id").all();
  const idx = db2.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_stickers_norm'").all();
  db2.close();
  ok('★★ 撞车那组**两条都被标** conflict=1（不是只标后来的）', legacy.every((r) => Number(r.conflict) === 1), JSON.stringify(legacy));
  ok('★★ 而且唯一索引**仍然建起来了**（partial `WHERE conflict=0` 的作用）', idx.length === 1, JSON.stringify(idx));

  console.log('\n--- ④ 冲突项不参与命中（宁可不发，不发错）---');
  const amb = await resolve('deepseeka');
  ok('★★ 撞车的那组查不到（miss，不是随便挑一个）', amb.result === 'miss', amb.result);
  const okOne = await resolve('鲜花');
  ok('（对照）没撞车的照常命中', okOne.result === 'hit', okOne.result);

  console.log('\n--- ④ 用户在设置页改掉之后能恢复 ---');
  const renamed = await api('/api/stickers/legacy_a', { method: 'PUT', body: JSON.stringify({ label: '[DeepSeekA改好了]' }) });
  ok('改名成功', renamed.status === 200, `status=${renamed.status}`);
  const after = await resolve('deepseeka');
  ok('★ 改好之后那条恢复命中（conflict 被清掉）', after.result === 'hit' && after.sticker.id === 'legacy_b', after.result === 'hit' ? after.sticker.id : after.result);

  console.log('\n--- ④ 接口把冲突标出来（UI 能显示）---');
  const listAll = await api('/api/stickers');
  ok('列表里带 conflict 字段', (listAll.body?.stickers ?? []).every((s) => typeof s.conflict === 'boolean'), JSON.stringify((listAll.body?.stickers ?? []).map((s) => s.conflict)));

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
