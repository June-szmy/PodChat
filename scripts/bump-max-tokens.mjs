// 把存量 agent 的 max_tokens 从旧默认值 1024 抬到 65536（v0.21.13）
//
// 背景：`repo.ts:163` 的新建默认值 11-27 从 1024 改成 65536（六月 11-25 拍）。
//   存量 agent 还停在 1024 —— 1024 一轮工具调用就用完，回复被截断成「没说话」。
//   **只改默认值改不到存量**，所以有这个小工具。
//
// ★★ 三条克制（评审定的）：
//   ① 默认 dry-run；`--apply` 才写库
//   ② **只动 `max_tokens === 1024`（或这个键不存在）** —— 不碰用户故意调低的值（2048 之类）
//   ③ 审计行存**每个 agent 的旧 `params_json` 原文**，配 `--revert` 能整行还原；
//      写库前还会先 `VACUUM INTO` 备份（双保险）
//
// 用法：
//   node scripts/bump-max-tokens.mjs                 # 只列候选（默认）
//   node scripts/bump-max-tokens.mjs --apply         # 真写（先备份）
//   node scripts/bump-max-tokens.mjs --revert        # 按审计行还原
//   node scripts/bump-max-tokens.mjs --data <dir>    # 指定数据目录
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
/** 两种写法都认：`--data=dir` 和 `--data dir`（clean-orphans 的文档写的是空格那种） */
const val = (n, d = null) => {
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  if (eq) return eq.slice(n.length + 1);
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return d;
};

const APPLY = flag('--apply');
const REVERT = flag('--revert');
const DATA = val('--data') ? path.resolve(ROOT, val('--data')) : path.join(ROOT, 'data');
const DB_PATH = path.join(DATA, 'app.db');
const AUDIT_KEY = 'agents.max_tokens_bumped';
const TARGET = 65536;
const OLD_DEFAULT = 1024;

if (!fs.existsSync(DB_PATH)) {
  console.error(`找不到库：${DB_PATH}`);
  process.exit(2);
}
if (APPLY && REVERT) {
  console.error('--apply 与 --revert 不能一起用');
  process.exit(2);
}

const C = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m` };

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');

function backup() {
  const dir = path.join(DATA, 'backups', 'bump-max-tokens');
  fs.mkdirSync(dir, { recursive: true });
  /**
   * ★ 时间戳带到毫秒，而且**撞名就加序号**。
   *   第一版只到秒：`--apply` 之后立刻 `--revert`（同一秒内）会得到同名文件，
   *   `VACUUM INTO` 直接报「output file already exists」—— 验收里就这么炸的。
   */
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '');
  let file = path.join(dir, `app-${stamp}.db`);
  let i = 1;
  while (fs.existsSync(file)) file = path.join(dir, `app-${stamp}-${i++}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

function readAudit() {
  const row = db.prepare('SELECT value_plain FROM settings WHERE key = ?').get(AUDIT_KEY);
  if (!row?.value_plain) return null;
  try {
    return JSON.parse(row.value_plain);
  } catch {
    return null;
  }
}

function writeAudit(obj) {
  db.prepare(
    'INSERT INTO settings (key,value_plain,value_enc) VALUES (?,?,NULL) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, value_enc=NULL',
  ).run(AUDIT_KEY, JSON.stringify(obj));
}

/** 解析 params_json：坏 JSON / 空值都返回 kind 标记，不抛 */
function parseParams(raw) {
  if (raw === null || raw === undefined) return { kind: 'empty', params: {} };
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { kind: 'bad', raw: String(raw) };
    return { kind: 'ok', params: p };
  } catch {
    return { kind: 'bad', raw: String(raw) };
  }
}

function providerLabel(providerId) {
  if (!providerId) return '（未配）';
  const row = db.prepare('SELECT label, kind, base_url FROM providers WHERE id = ?').get(providerId);
  if (!row) return `${providerId}（找不到 provider）`;
  return `${row.label ?? row.kind} ${row.base_url ?? ''}`.trim();
}

/** 判断是不是「没配过 / 还是旧默认」 */
function isOldDefault(params) {
  const v = params.max_tokens;
  if (v === undefined || v === null) return { hit: true, why: '没设 max_tokens' };
  if (Number(v) === OLD_DEFAULT) return { hit: true, why: '仍是旧默认 1024' };
  return { hit: false, why: `已是 ${v}` };
}

const agents = db.prepare('SELECT id, name, handle, provider_id, model_id, params_json FROM agents ORDER BY name').all();

console.log(`\n${C.bold('=== max_tokens 存量抬档 ===')}`);
console.log(C.dim(`库：${DB_PATH}`));
console.log(C.dim(`模式：${REVERT ? C.yellow('还原（--revert）') : APPLY ? C.red('真写（--apply）') : C.green('只列候选（dry-run，默认）')}`));

// ---------------------------------------------------------------- 还原
if (REVERT) {
  const audit = readAudit();
  if (!audit?.items?.length) {
    console.log(C.yellow('\n没有可还原的审计行（settings.agents.max_tokens_bumped 为空）。'));
    db.close();
    process.exit(0);
  }
  const bak = backup();
  console.log(`\n${C.green('已备份：')}${bak}`);
  let n = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const it of audit.items) {
      db.prepare('UPDATE agents SET params_json = ? WHERE id = ?').run(it.oldParamsJson ?? null, it.id);
      n += 1;
    }
    db.prepare('DELETE FROM settings WHERE key = ?').run(AUDIT_KEY);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error(C.red(`还原失败：${e.message}`));
    db.close();
    process.exit(1);
  }
  console.log(C.green(`还原了 ${n} 个 agent 的 params_json，审计行已清。`));
  db.close();
  process.exit(0);
}

// ---------------------------------------------------------------- 列候选
const cands = [];
const skipped = [];
const others = [];
for (const a of agents) {
  const p = parseParams(a.params_json);
  if (p.kind === 'bad') {
    skipped.push({ a, why: 'params_json 不是合法 JSON（跳过，不改）' });
    continue;
  }
  const hit = isOldDefault(p.params ?? {});
  if (!hit.hit) {
    others.push({ a, cur: p.params.max_tokens });
    continue;
  }
  cands.push({ a, p, why: hit.why });
}

console.log(`\n${C.bold('--- 候选（旧默认 1024 / 没设）---')}`);
if (cands.length === 0) console.log(C.dim('  （没有）'));
for (const c of cands) {
  console.log(`  ${c.a.name}（${c.a.handle}）  当前 ${c.p.params.max_tokens ?? '未设'} → ${TARGET}`);
  console.log(C.dim(`      provider: ${providerLabel(c.a.provider_id)} / model: ${c.a.model_id ?? '未配'}`));
}
if (others.length) {
  console.log(`\n${C.bold('--- 不动（用户自己配过）---')}`);
  for (const o of others) console.log(C.dim(`  ${o.a.name}（${o.a.handle}）  当前 ${o.cur}`));
}
if (skipped.length) {
  console.log(`\n${C.bold('--- 跳过（坏数据）---')}`);
  for (const s of skipped) console.log(C.yellow(`  ${s.a.name}（${s.a.handle}）：${s.why}`));
}

/**
 * ★ 非 DeepSeek 的 provider 单独标出来：降档兜底只认 `valid range is [1, N]` 这一种报错文案，
 *   上下文窗口小的模型常报「max_tokens + prompt 超过 context」，文案不同 → 不触发降档。
 */
const risky = cands.filter((c) => !/deepseek/i.test(providerLabel(c.a.provider_id)));
if (risky.length) {
  console.log(`\n${C.yellow('⚠ 这些候选的 provider 不是 DeepSeek，先人工确认该模型的上限再 --apply：')}`);
  for (const r of risky) console.log(C.yellow(`  ${r.a.name} — ${providerLabel(r.a.provider_id)}`));
}

if (!APPLY) {
  console.log(`\n${C.yellow('dry-run，什么都没写。')}确认要抬 ${cands.length} 个就加 --apply。`);
  db.close();
  process.exit(0);
}

if (cands.length === 0) {
  console.log(`\n${C.green('没有需要改的。')}`);
  db.close();
  process.exit(0);
}

// ---------------------------------------------------------------- 真写
const bak = backup();
console.log(`\n${C.green('已备份：')}${bak}`);

const audit = { at: new Date().toISOString(), from: OLD_DEFAULT, to: TARGET, items: [] };
let n = 0;
db.exec('BEGIN IMMEDIATE');
try {
  for (const c of cands) {
    const next = { ...c.p.params, max_tokens: TARGET };
    db.prepare('UPDATE agents SET params_json = ? WHERE id = ?').run(JSON.stringify(next), c.a.id);
    audit.items.push({ id: c.a.id, name: c.a.name, oldParamsJson: c.a.params_json });
    n += 1;
  }
  writeAudit(audit);
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error(C.red(`写库失败，已回滚：${e.message}`));
  db.close();
  process.exit(1);
}

console.log(C.green(`\n抬了 ${n} 个 agent 的 max_tokens → ${TARGET}。审计在 settings['${AUDIT_KEY}']，可 --revert 还原。`));
db.close();
process.exit(0);
