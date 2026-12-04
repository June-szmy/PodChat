// accept-ext-audit —— 外部 agent 管理动作审计（v1.1 批 1）
//
// 只验**审计接线**（stats / note 在批 3 加进来时另补断言）。要证三件事：
//   ① 两条开轮路径（`/round` 与 `/messages{trigger:'round'}`）**都**落审计
//   ② 没开成（busy / 冷却 / 配额 / safe_mode / no_speakers）**也**落审计
//   ③ 审计里**没有正文**，只有 sha256 前 12 位指纹；不含完整 key
//
// ★ 为什么必须走真 HTTP：审计写在「认证 → 判闸 → 起轮」之后，三段判据都在路由体里，
//   单测接不进去。
// ★ 为什么用「只有外部成员的群」：开轮必然 `no_speakers`，**不调模型、不烧钱**，
//   但一样会经过完整判闸 + 审计路径。
//
// 用法：node scripts/accept-ext-audit.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'ext-audit-data');
fs.rmSync(DATA, { recursive: true, force: true });
const PORT = await freePort(14631);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let boot = '';
child.stdout.on('data', (d) => (boot += d));
child.stderr.on('data', (d) => (boot += d));

let ready = null;
for (let i = 0; i < 150; i++) {
  try {
    const h = await api('/api/health');
    if (h.status === 200) {
      ready = h.body;
      break;
    }
  } catch {
    /* not up yet */
  }
  await sleep(200);
}

/** 审计文件（DATA 是临时目录，不会碰到真库） */
const auditFile = path.join(DATA, 'audit', 'ext-admin.jsonl');

function readAudit() {
  try {
    return fs
      .readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

try {
  ok('服务起来（schema 12）', ready?.schema?.version === 12, JSON.stringify(ready?.schema?.version));
  await api('/api/unlock', { method: 'POST', ...json({ passphrase: 'podchat-smoke' }) });

  // ---------------------------------------------------------------- 准备
  console.log('\n--- 准备：开通道 / 建外部 agent / 发钥匙 / 建群 ---');
  await api('/api/external/channel', { method: 'PUT', ...json({ enabled: true }) });
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 0, quotaPer5min: 0 }) });

  const ag = await api('/api/agents', { method: 'POST', ...json({ name: '审计探针', handle: 'auditprobe', kind: 'external' }) });
  ok('建外部 agent', ag.status === 200 && ag.body?.kind === 'external', JSON.stringify(ag.body).slice(0, 100));

  const key = await api('/api/external/keys', { method: 'POST', ...json({ agentId: ag.body.id, name: 'audit-key' }) });
  const secret = key.body?.secret;
  ok('发钥匙', /^pk_ext_[A-Za-z0-9_-]{43}$/.test(secret ?? ''), String(secret?.length));
  const H = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };

  /**
   * ★ 群里**只有外部 agent**（没有托管 agent）→ 开轮时 `pickSpeakers` 抽不到人 →
   *   `no_speakers`。这一路上照样过「safe_mode → 冷却 → 配额 → claim → 抽人」，
   *   所以审计该写的都写了，而且**一次模型调用都不会发生**。
   */
  const chat = await api('/api/chats', {
    method: 'POST',
    ...json({
      kind: 'group',
      title: '审计验收群',
      members: [ag.body.id],
      rules: {
        speak_policy: 'pooled',
        pool_size: 1,
        pool_mode: 'once',
        auto_continue: false,
        maxAutoTurns: 1,
        poolBudget: 0,
        gate_mode: 'off',
        agent_can_pass: false,
        cooldown_seconds: 0,
        min_speakers: 0,
        max_speakers_per_round: 1,
      },
    }),
  });
  ok('建群（只有外部成员）', chat.status === 200 && !!chat.body?.id, JSON.stringify(chat.body).slice(0, 120));
  const chatId = chat.body.id;

  // ---------------------------------------------------------------- ① 两条开轮路径都落审计
  console.log('\n--- ① 两条开轮路径 ---');
  const t0 = Date.now();

  const r1 = await api(`/api/ext/chats/${chatId}/round`, { method: 'POST', ...json({ reason: 'audit-probe' }) , headers: H });
  ok('/round 有响应', r1.status === 200, `status=${r1.status} ${JSON.stringify(r1.body).slice(0, 100)}`);

  const r2 = await api(`/api/ext/chats/${chatId}/messages`, { method: 'POST', ...json({ text: '审计旁路探针', trigger: 'round' }), headers: H });
  ok('/messages{trigger:round} 有响应', r2.status === 200, `status=${r2.status}`);

  const r3 = await api(`/api/ext/chats/${chatId}/messages`, { method: 'POST', ...json({ text: '纯发言探针', trigger: 'none' }), headers: H });
  ok('/messages{trigger:none} 有响应', r3.status === 200, `status=${r3.status}`);

  await sleep(500);
  const rows = readAudit().filter((x) => x.chatId === chatId && x.ts >= t0);
  console.log(`  审计行（本群 ${rows.length} 条）：`);
  for (const r of rows) console.log(`    ${new Date(r.ts).toISOString().slice(11, 19)} ${r.action} ok=${r.ok}${r.reason ? ` ${r.reason}` : ''}`);

  ok('审计文件已生成', fs.existsSync(auditFile), auditFile);
  ok('/round 落了审计行', rows.some((r) => r.action === 'round'), `actions=${[...new Set(rows.map((r) => r.action))].join(',')}`);
  ok(
    '/messages{trigger:round} 落了审计行（★ 这条是 v1.0.1 漏掉的旁路）',
    rows.some((r) => r.action === 'say_round'),
    '只记 /round 的话，从发言接口带 trigger 进来的触发完全没有痕迹',
  );
  ok('纯发言也落审计', rows.some((r) => r.action === 'say'));
  ok('审计带 keyPrefix', rows.every((r) => typeof r.keyPrefix === 'string' && r.keyPrefix.startsWith('pk_ext_')));
  ok('审计带 payloadHash（12 位）', rows.every((r) => typeof r.payloadHash === 'string' && r.payloadHash.length === 12));
  ok('★ 审计**不含正文**', !fs.readFileSync(auditFile, 'utf8').includes('纯发言探针'));
  ok('★ 审计**不含完整 key**', !fs.readFileSync(auditFile, 'utf8').includes(secret));

  // ---------------------------------------------------------------- ② no_speakers 也记
  console.log('\n--- ② 没开成也记 ---');
  ok('抽不到人 → 审计记了 no_speakers（不是静默）', rows.some((r) => r.action === 'round' && r.reason === 'no_speakers'), `round 行的 reason：${rows.filter((r) => r.action === 'round').map((r) => r.reason ?? '(无)').join(',')}`);
  ok('reply 里也如实说 no_speakers', r1.body?.reason === 'no_speakers', `实际 ${r1.body?.reason}`);

  /**
   * ★★ 两条路径的 `ok` 必须**同一个口径**（`ok` = 这一轮开成没开成）。
   *
   *   踩过的坑：`/round` 写 `ok:false + reason:no_speakers`，`say_round` 却写 `ok:true + reason:no_speakers`
   *   —— 输出长成 `ok=true no_speakers`，自相矛盾，审计里最忌讳「看字段猜意思」。
   *   这条断言在当时的实现上**必红**。
   */
  const roundNoSpeak = rows.find((r) => r.action === 'round' && r.reason === 'no_speakers');
  const sayRoundNoSpeak = rows.find((r) => r.action === 'say_round' && r.reason === 'no_speakers');
  ok(
    '★★ 两条开轮路径的 ok 口径一致（no_speakers 都算 ok:false）',
    !!roundNoSpeak && !!sayRoundNoSpeak && roundNoSpeak.ok === false && sayRoundNoSpeak.ok === false,
    `round.ok=${roundNoSpeak?.ok} / say_round.ok=${sayRoundNoSpeak?.ok}`,
  );
  ok(
    '★ 纯发言（trigger:none）的 ok 是 true（消息确实落了）',
    rows.find((r) => r.action === 'say')?.ok === true,
    `say.ok=${rows.find((r) => r.action === 'say')?.ok}`,
  );

  // ---------------------------------------------------------------- ③ 归档群不开轮，且不误记成功
  console.log('\n--- ③ 归档群 ---');
  await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ archived: 1 }) });
  const t1 = Date.now();
  const r4 = await api(`/api/ext/chats/${chatId}/round`, { method: 'POST', ...json({}), headers: H });
  await sleep(400);
  const rows2 = readAudit().filter((x) => x.chatId === chatId && x.ts >= t1);
  ok('归档群 /round → 400 EXT_ARCHIVED', r4.status === 400, `status=${r4.status} ${JSON.stringify(r4.body).slice(0, 80)}`);
  ok('★ 被拒那次**没有**被记成成功的 round', !rows2.some((r) => r.action === 'round' && r.ok === true), `新增行 ${JSON.stringify(rows2).slice(0, 200)}`);

  // ---------------------------------------------------------------- ④ 冷却/配额也记
  console.log('\n--- ④ 冷却与配额 ---');
  await api(`/api/chats/${chatId}`, { method: 'PUT', ...json({ archived: 0 }) });
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 300, quotaPer5min: 0 }) });
  const t2 = Date.now();
  await api(`/api/ext/chats/${chatId}/round`, { method: 'POST', ...json({}), headers: H });
  const r5 = await api(`/api/ext/chats/${chatId}/round`, { method: 'POST', ...json({}), headers: H });
  await sleep(400);
  const rows3 = readAudit().filter((x) => x.chatId === chatId && x.ts >= t2);
  ok('第二次 /round 被冷却/配额拦下', r5.body?.started === false, JSON.stringify(r5.body).slice(0, 120));
  ok(
    '★ 被拦下的那次也写了审计（带 reason）',
    rows3.some((r) => r.action === 'round' && r.ok === false && typeof r.reason === 'string'),
    `rows=${JSON.stringify(rows3.map((r) => [r.action, r.ok, r.reason]))}`,
  );

  // 还原设置
  await api('/api/external/settings', { method: 'PUT', ...json({ cooldownSec: 30, quotaPer5min: 5 }) });
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  try {
    child.kill('SIGKILL');
  } catch {
    /* 已退 */
  }
}

const bad = results.filter((r) => !r.pass);
console.log(`外部 agent 审计：${results.length - bad.length}/${results.length} 通过`);
if (bad.length) {
  console.log('\n失败项：');
  for (const b of bad) console.log(`  - ${b.name}`);
  if (boot) console.log(`\n--- server boot tail ---\n${boot.slice(-1500)}`);
  process.exit(1);
}
