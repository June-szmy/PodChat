// v0.17.0 验收 · 文件审计（读侧 + 界面接线）
//
// 为什么单独一套：审计列表最大的坑不是「读不出来」，是**读出来不全却不告诉人**。
// 所以这套的重点是阴性用例：`since` 早于尾部窗口时必须明说「结果不全」；
// 首行被窗口切开时必须丢掉而不是当成一条坏记录。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-audit.mjs
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'audit-data');
fs.rmSync(DATA, { recursive: true, force: true });
process.env.DATA_DIR = DATA;
const AUDIT = path.join(DATA, 'audit');
fs.mkdirSync(AUDIT, { recursive: true });

const { queryAudit, readAuditTail, parseAuditTs, AUDIT_TAIL_BYTES } = await import('../apps/server/src/core/audit.ts');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ' — ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FILE = path.join(AUDIT, 'files.jsonl');

function entry(ts, agentId, op, p, extra = {}) {
  return { ts, agentId, op, path: p, result: 'ok', ...extra };
}

console.log('\n=== v0.17.0 验收：文件审计 ===\n');
console.log('--- ① 尾部读取与解析 ---');
fs.rmSync(FILE, { force: true });
ok('没有审计文件 → 空结果（不炸）', (() => {
  const r = queryAudit({});
  return r.entries.length === 0 && r.window.from === null && r.sinceOutOfRange === false;
})(), '');

const now = Date.now();
const rows = [
  entry(now - 5000, 'a1', 'write', 'self/x.md', { bytes: 10, hash: 'h1' }),
  entry(now - 4000, 'a1', 'append', 'self/x.md', { bytes: 5, hash: 'h2' }),
  entry(now - 3000, 'a2', 'read', 'shared/y.md'),
  entry(now - 2000, 'a1', 'grep', 'self', { pattern: 'TODO'.repeat(20), scanned: 3, hits: 2 }),
  entry(now - 1000, 'user', 'shared_upload', 'shared/z.md'),
];
fs.writeFileSync(FILE, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const all = queryAudit({});
ok('★ 全部读出来、按时间**倒序**（新的在前）', all.entries.length === 5 && all.entries[0].ts === now - 1000, `${all.entries.length} 条`);
ok('agent 过滤', queryAudit({ agent: 'a1' }).entries.length === 3, '');
ok('op 过滤', queryAudit({ op: 'append' }).entries.length === 1, '');
ok('since 过滤（含边界）', queryAudit({ since: now - 3000 }).entries.length === 3, `${queryAudit({ since: now - 3000 }).entries.length}`);
ok('before 翻页（不含边界，不会重复）', queryAudit({ before: now - 2000 }).entries.every((e) => e.ts < now - 2000), '');
ok('limit 生效', queryAudit({ limit: 2 }).entries.length === 2, '');
ok('limit 上限 500（传 9999 也只回 5 条，不炸）', queryAudit({ limit: 9999 }).entries.length === 5, '');

fs.appendFileSync(FILE, 'this line is not json\n');
ok('★ 坏行跳过（一行坏了不能整页空）', queryAudit({}).entries.length === 5, '');
ok('轮转出去的老文件不参与（只看 files.jsonl）', (() => {
  fs.writeFileSync(path.join(AUDIT, 'files-2026-01-01-x.jsonl'), JSON.stringify(entry(1, 'old', 'write', 'self/old.md')) + '\n');
  return queryAudit({}).entries.every((e) => e.agentId !== 'old');
})(), '');
// ★ pattern 截断要在**真工具**里验，不能手工造一条 60 字的记录来假装
const { grepFileOp } = await import('../apps/server/src/core/grepfile.ts');
fs.mkdirSync(path.join(DATA, 'files', 'agents', 'aud'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'files', 'agents', 'aud', 'g.md'), 'needle\n');
await grepFileOp('aud', { pattern: `${'x'.repeat(100)}|needle` });
await sleep(400);
const gEntry = queryAudit({ op: 'grep' }).entries[0];
ok('★ grep 的 pattern 在审计里被截断成 60 字（不存全文）', gEntry?.pattern?.length === 60, `len=${gEntry?.pattern?.length}`);
ok('★ grep 审计还记了扫描数 / 命中数（不记正文）', gEntry?.scanned === 1 && gEntry?.hits === 1, `scanned=${gEntry?.scanned} hits=${gEntry?.hits}`);

console.log('\n--- ② 尾部窗口的「不全」必须明说 ---');
// 造 >4MB 的审计（尾部窗口只读最后 4MB）
const line = (i) => JSON.stringify(entry(now - 100000 + i, 'bulk', 'read', `self/f${i}.md`, { bytes: i })) + '\n';
let bulk = '';
for (let i = 0; bulk.length < AUDIT_TAIL_BYTES + 200 * 1024; i++) bulk += line(i);
fs.writeFileSync(FILE, bulk);
const tail = readAuditTail();
ok('★ 文件超窗口 → window.truncated=true', tail.window.truncated === true, `${(tail.window.fileBytes / 1024 / 1024).toFixed(2)}MB`);
ok('★ 首行半截被丢掉（不会算成一条坏记录）', tail.entries.length > 0 && tail.entries.every((e) => typeof e.ts === 'number'), `${tail.entries.length} 条`);
ok('★★ since 早于窗口 → sinceOutOfRange=true + 明说「结果不全」', (() => {
  const r = queryAudit({ since: now - 10 * 86400000 });
  return r.sinceOutOfRange === true && String(r.message ?? '').includes('不全');
})(), String(queryAudit({ since: now - 10 * 86400000 }).message ?? '').slice(0, 60));
ok('★ since 在窗口内 → 不算不全', (() => {
  const r = queryAudit({ since: tail.window.from + 10 });
  return r.sinceOutOfRange === false;
})(), '');
ok('★ 窗口信息里有可查范围（界面要显示）', typeof tail.window.from === 'number' && typeof tail.window.to === 'number', `${new Date(tail.window.from).toLocaleTimeString()} ~ ${new Date(tail.window.to).toLocaleTimeString()}`);

console.log('\n--- ③ 时间入参 ---');
ok('毫秒数字', parseAuditTs('1795370000000') === 1795370000000, '');
ok('ISO 字符串', parseAuditTs('2026-11-23T01:00:00Z') === Date.parse('2026-11-23T01:00:00Z'), '');
ok('空 / 垃圾值 → undefined（不是 NaN 把过滤搞坏）', parseAuditTs('') === undefined && parseAuditTs('abc') === undefined, '');

// ================================================================ HTTP + 接线
console.log('\n--- ④ HTTP 与界面接线 ---');
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
async function api(p) {
  const res = await fetch(BASE + p);
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}
const child = spawn(process.execPath, [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => (out += d.toString()));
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
if (!(await ready())) {
  console.log('[启动失败]\n' + out.slice(-2000));
  process.exit(1);
}
const r1 = await api('/api/audit?limit=5');
ok('GET /api/audit 200 + 结构对', r1.status === 200 && Array.isArray(r1.body.entries) && typeof r1.body.window === 'object', `${r1.body.entries?.length} 条`);
ok('★ HTTP 也带 sinceOutOfRange / message', r1.body.sinceOutOfRange === false, '');
const r2 = await api(`/api/audit?agent=bulk&limit=2`);
ok('HTTP 过滤 agent + limit', r2.body.entries.length === 2 && r2.body.entries.every((e) => e.agentId === 'bulk'), '');
const r3 = await api(`/api/audit?since=${now - 10 * 86400000}&limit=3`);
ok('★★ HTTP 的 since 越窗：sinceOutOfRange=true + message 有「不全」', r3.body.sinceOutOfRange === true && String(r3.body.message ?? '').includes('不全'), String(r3.body.message ?? '').slice(0, 50));
const r4 = await api(`/api/audit?op=grep`);
ok('HTTP 按 op 过滤（grep 已经不在窗口里 → 0 条，正常）', r4.status === 200 && Array.isArray(r4.body.entries), `${r4.body.entries?.length}`);
child.kill('SIGTERM');
await sleep(300);

// 接线断言（界面真的接了，不只接口在）
const settingsSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'Settings.tsx'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');
ok('★★ 界面接线：Settings.tsx 里有「文件审计」并调 api.audit', settingsSrc.includes('文件审计') && /api\s*\.\s*audit\s*\(/.test(settingsSrc), '');
ok('★ 界面会显示「结果不全 / 可查范围」', settingsSrc.includes('sinceOutOfRange') || settingsSrc.includes('可查范围'), '');
ok('★ api.ts 里真有 /api/audit 这个口', /\/api\/audit/.test(apiSrc), '');

try {
  fs.rmSync(DATA, { recursive: true, force: true });
} catch {
  /* ignore */
}
const pass = results.filter(Boolean).length;
console.log(`\n摘要：${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
