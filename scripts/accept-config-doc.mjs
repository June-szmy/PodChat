// accept-config-doc —— 配置项唯一真源表（docs/reference/CONFIG.md）的守卫。
//
// 六组断言（每条都能红）：
//   ① 重新生成一遍与 CONFIG.md 逐字节一致（改代码不改文档 → 红，并打出差异前几行）
//   ② DEFAULT_RULES 的每个键都出现在表里，且不多不少（对比 Object.keys）
//   ③ 每个会话规则的夹取范围与 brakes.ts 的 normalizeRules 实测一致；没 clamp 的标「无」
//   ④ 环境变量：套件自身覆盖的数量 = 实际扫到的 process.env.* 数量 = 表里的行数，且每个真源位置能回指源码行
//   ⑤ 表格正文与各节标题不含劝告/辩护句式（表头 `>` 与「说明」段白名单）
//   ⑥ DEFAULT_TURN_TIMEOUT_MS 的字面值 60000 在表里，且该行「真源位置」指向 core/limits.ts
// 另加三条：文档格式、全局设置键/默认值、会话规则默认值。
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-config-doc.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_RULES } from '../apps/server/src/core/types.ts';
import { normalizeRules } from '../apps/server/src/core/brakes.ts';
import { DEFAULT_TURN_TIMEOUT_MS } from '../apps/server/src/core/limits.ts';
import { DEFAULT_AUTOLOCK_MINUTES } from '../apps/server/src/core/autolock.ts';
import { DEFAULT_PREFS } from '../apps/server/src/core/prefs.ts';
import { DEFAULT_SEARCH } from '../apps/server/src/core/websearch.ts';
import { DEFAULT_VISION } from '../apps/server/src/core/vision.ts';
import { DEFAULT_VIDEO } from '../apps/server/src/core/video.ts';
import { DEFAULT_IMAGEGEN } from '../apps/server/src/core/imagegen.ts';
import { DEFAULT_DAILY_BUDGET } from '../apps/server/src/core/daily-budget.ts';
import { CORE_LIMIT_DEFAULTS } from '../apps/server/src/core/core-limits.ts';
import { buildDoc } from './gen-config-doc.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOC_REL = 'docs/reference/CONFIG.md';
const DOC_PATH = path.join(ROOT, DOC_REL);

/**
 * 会话规则里「有数值夹取」的键表 —— 硬编码的映射表。
 * 边界不写死数字，每次由 `normalizeRules` 实测（喂 -999999 / 999999 取返回值），
 * 所以 brakes.ts 改了范围，这里立刻能对上（对不上就红）。
 */
const CLAMPED_RULES = [
  'pool_size',
  'pool_window',
  'max_speakers_per_round',
  'max_speaks_per_agent',
  'max_agent_chain',
  'maxAutoTurns',
  'poolBudget',
  'min_speakers',
  'cooldown_seconds',
  'cooldown_max',
];

/** 套件自身覆盖的环境变量（与生成器的 ENV_META、源码扫描三边对账） */
const ENV_COVERED = [
  'APPDATA',
  'DATA_DIR',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'HOST',
  'NODE_ENV',
  'PODCHAT_DEBUG_TIMING',
  'PODCHAT_EXT_CREATE_DELAY_MS',
  'PODCHAT_EXT_CREATE_HARD_CAP',
  'PODCHAT_GREP_TIMEOUT_MS',
  'PODCHAT_GREP_TOTAL_MS',
  'PODCHAT_ISOLATED_TEST',
  'PODCHAT_KEY_IN_DATA',
  'PODCHAT_LAN_STRICT_LOOPBACK',
  'PODCHAT_MOCK_CHUNK_MS',
  'PODCHAT_MOCK_DELAY_MS',
  'PODCHAT_NO_BROWSER',
  'PODCHAT_NO_PROXY',
  'PODCHAT_PDF_TIMEOUT_MS',
  'PODCHAT_PROXY',
  'PODCHAT_PROXY_DISABLE',
  'PODCHAT_TEST',
  'PODCHAT_TEST_OAUTH_TOKEN_URL',
  'PODCHAT_UTILITY_CIRCUIT_MS',
  'PORT',
  'XDG_CONFIG_HOME',
];

const results = [];
function ok(name, cond, detail = '') {
  results.push(!!cond);
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}

const docBuf = fs.readFileSync(DOC_PATH);
const doc = docBuf.toString('utf8');
const docLines = doc.split('\n');

const show = (v) => (v === null ? 'null' : v === '' ? "''" : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** 从 `## <marker>` 那节取表格行（跳过表头与分隔行） */
function sectionRows(marker) {
  const start = doc.indexOf(`## ${marker}`);
  if (start < 0) return null;
  const next = doc.indexOf('\n## ', start + 3);
  const chunk = doc.slice(start, next < 0 ? doc.length : next);
  const lines = chunk.split('\n').filter((l) => l.trim().startsWith('|'));
  if (lines.length < 2) return [];
  return lines.slice(2).map((l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim()));
}
const byKey = (rows) => new Map((rows ?? []).map((r) => [r[0], r]));

// ---------------------------------------------------------------- ① 逐字节一致
{
  const regen = buildDoc();
  const regenBuf = Buffer.from(regen, 'utf8');
  let same = Buffer.compare(docBuf, regenBuf) === 0;
  let detail = 'bytes 相同';
  if (!same) {
    const a = doc.split('\n');
    const b = regen.split('\n');
    let i = 0;
    while (i < Math.min(a.length, b.length) && a[i] === b[i]) i++;
    detail = `第一个差异在第 ${i + 1} 行`;
    for (let k = i; k < Math.min(i + 3, Math.max(a.length, b.length)); k++) {
      console.log(`  [差异] 第 ${k + 1} 行 文档=${JSON.stringify(a[k] ?? '<EOF>')}`);
      console.log(`         第 ${k + 1} 行 生成=${JSON.stringify(b[k] ?? '<EOF>')}`);
    }
  }
  ok('① 重新生成与 docs/reference/CONFIG.md 逐字节一致', same, detail);
}

// ---------------------------------------------------------------- ② DEFAULT_RULES 全在表里
const ruleRows = sectionRows('①');
const ruleMap = byKey(ruleRows);
{
  const expected = Object.keys(DEFAULT_RULES);
  const tableKeys = new Set((ruleRows ?? []).map((r) => r[0]));
  const missing = expected.filter((k) => !tableKeys.has(k));
  const extra = [...tableKeys].filter((k) => !expected.includes(k));
  const pass = ruleRows !== null && missing.length === 0 && extra.length === 0;
  ok(
    '② DEFAULT_RULES 的每个键都在表里（对比 Object.keys）',
    pass,
    missing.length || extra.length ? `缺少 ${missing.join(', ') || '-'}；多出 ${extra.join(', ') || '-'}` : `${expected.length} 键全在`,
  );
}

// ---------------------------------------------------------------- ③ 夹取范围 vs brakes 实测
{
  const errors = [];
  const rowMap = ruleMap;
  for (const key of CLAMPED_RULES) {
    const row = rowMap.get(key);
    const lo = normalizeRules({ ...DEFAULT_RULES, [key]: -999999 })[key];
    const hi = normalizeRules({ ...DEFAULT_RULES, [key]: 999999 })[key];
    const want = `${lo}..${hi}`;
    if (!row) errors.push(`${key} 缺行`);
    else {
      if (row[2] !== want) errors.push(`${key} 表=${row[2]} 实测=${want}`);
      if (!row[3].includes('brakes.ts')) errors.push(`${key} 真源未指向 brakes.ts`);
    }
  }
  for (const key of Object.keys(DEFAULT_RULES)) {
    if (CLAMPED_RULES.includes(key)) continue;
    const row = rowMap.get(key);
    if (row && row[2] !== '无') errors.push(`${key} 无 clamp 但表=${row[2]}`);
  }
  ok('③ 会话规则夹取范围与 brakes.ts 的 normalizeRules 实测一致（无 clamp 标「无」）', errors.length === 0, errors.length === 0 ? `${CLAMPED_RULES.length} 个 clamp 键 + ${Object.keys(DEFAULT_RULES).length - CLAMPED_RULES.length} 个「无」` : errors.join('；'));
}

// ---------------------------------------------------------------- ④ 环境变量三边对账
/** 与生成器独立的一份扫描：只认具名点号读取，注释行不计，动态下标不计 */
function scanEnv() {
  const rels = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (['test', 'tests', '__tests__', 'fixtures'].includes(e.name)) continue;
        walk(rel);
      } else if (e.name.endsWith('.ts') && !/\.test\.ts$/.test(e.name)) rels.push(rel);
    }
  };
  for (const dir of ['apps/server/src']) walk(dir);
  rels.push('scripts/portable/launcher.mjs');
  rels.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const found = new Map();
  const re = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const rel of rels) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/')) continue;
      for (const m of lines[i].matchAll(re)) if (!found.has(m[1])) found.set(m[1], { file: rel, line: i + 1 });
    }
  }
  return found;
}

const scanned = scanEnv();
const envRows = sectionRows('③');
const envMap = byKey(envRows);
{
  const scannedNames = [...scanned.keys()].sort();
  const coveredNames = [...ENV_COVERED].sort();
  const docNames = [...new Set((envRows ?? []).map((r) => r[0]))].sort();
  const missCover = scannedNames.filter((n) => !coveredNames.includes(n));
  const extraCover = coveredNames.filter((n) => !scannedNames.includes(n));
  const missDoc = scannedNames.filter((n) => !docNames.includes(n));
  const extraDoc = docNames.filter((n) => !scannedNames.includes(n));
  const pass = scanned.size === ENV_COVERED.length && missCover.length === 0 && extraCover.length === 0 && missDoc.length === 0 && extraDoc.length === 0;
  ok(
    '④a 环境变量覆盖数 = 实际扫描数（套件 19 / 扫描 / 表行 三边相等）',
    pass,
    pass
      ? `套件 ${ENV_COVERED.length} / 扫描 ${scanned.size} / 表 ${docNames.length}`
      : `套件=${ENV_COVERED.length} 扫描=${scanned.size} 表=${docNames.length}；套件缺 ${missCover.join(',') || '-'}；套件多 ${extraCover.join(',') || '-'}；表缺 ${missDoc.join(',') || '-'}；表多 ${extraDoc.join(',') || '-'}`,
  );
}
{
  const errors = [];
  for (const [name, loc] of scanned) {
    const row = envMap.get(name);
    if (!row) continue;
    const m = /^(.+):(\d+)$/.exec(row[3]);
    if (!m) {
      errors.push(`${name} 真源格式=${row[3]}`);
      continue;
    }
    const line = fs.readFileSync(path.join(ROOT, m[1]), 'utf8').split(/\r?\n/)[Number(m[2]) - 1] ?? '';
    if (!line.includes(`process.env.${name}`)) errors.push(`${name} 指到 ${m[1]}:${m[2]} 但该行没有 process.env.${name}`);
  }
  ok('④b 表里每个环境变量的真源位置都能回指到源码行', errors.length === 0, errors.length === 0 ? `${scanned.size} 个读取点全部对上` : errors.join('；'));
}

// ---------------------------------------------------------------- ⑤ 无劝告句式
{
  const ADVICE = /别|不要|务必|请自己|建议你/;
  let inExplain = false;
  const offenders = [];
  for (let i = 0; i < docLines.length; i++) {
    const t = docLines[i].trim();
    if (t.startsWith('## ')) {
      inExplain = t.startsWith('## 说明');
      continue;
    }
    // 白名单：文件头 `>` 引述行 + 「说明」整段
    if (inExplain || t.startsWith('>')) continue;
    if (ADVICE.test(docLines[i])) offenders.push(`第 ${i + 1} 行 ${JSON.stringify(docLines[i])}`);
  }
  ok('⑤ 表格正文与各节标题不含劝告/辩护句式（头部 `>` 与说明段白名单）', offenders.length === 0, offenders.length === 0 ? '无 别/不要/务必/请自己/建议你' : offenders.join('；'));
}

// ---------------------------------------------------------------- ⑥ 生物学：60000 + core/limits.ts
{
  const globalMap = byKey(sectionRows('②'));
  const row = globalMap.get('llm.turn_timeout_ms');
  const pass =
    DEFAULT_TURN_TIMEOUT_MS === 60000 &&
    doc.includes('60000') &&
    !!row &&
    row[1] === String(DEFAULT_TURN_TIMEOUT_MS) &&
    row[3].includes('apps/server/src/core/limits.ts');
  ok(
    '⑥ DEFAULT_TURN_TIMEOUT_MS=60000 在表里，真源指向 core/limits.ts',
    pass,
    pass ? `60000 / ${row[3]}` : `常量=${DEFAULT_TURN_TIMEOUT_MS} 表里=${row ? row[1] : '缺行'} 真源=${row ? row[3] : '-'} 文档含60000=${doc.includes('60000')}`,
  );
}

// ---------------------------------------------------------------- ⑦ 文档格式
{
  const noBom = !(docBuf[0] === 0xef && docBuf[1] === 0xbb && docBuf[2] === 0xbf);
  const noCr = !doc.includes('\r');
  const endsLf = doc.endsWith('\n') && !doc.endsWith('\n\n');
  const noAbs = !/[A-Za-z]:\\/.test(doc) && !doc.includes(ROOT.replace(/\\/g, '/'));
  const noStamp = !/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(doc);
  ok(
    '⑦ 文档格式：UTF-8 无 BOM / 行尾 LF / 无绝对路径 / 无时间戳',
    noBom && noCr && endsLf && noAbs && noStamp,
    `BOM=${noBom ? '无' : '有'} CR=${noCr ? '无' : '有'} 结尾LF=${endsLf} 绝对路径=${noAbs ? '无' : '有'} 时间戳=${noStamp ? '无' : '有'}`,
  );
}

// ---------------------------------------------------------------- ⑧ 全局设置键与默认值
{
  const expected = [
    ['llm.turn_timeout_ms', DEFAULT_TURN_TIMEOUT_MS],
    ['llm.background_temperature', 'true'],
    ['crypto.autolock_minutes', DEFAULT_AUTOLOCK_MINUTES],
    ...Object.entries(DEFAULT_PREFS).map(([k, v]) => [`ui.prefs.${k}`, v]),
    ...Object.entries(DEFAULT_SEARCH).map(([k, v]) => [`search.config.${k}`, v]),
    ...Object.entries(DEFAULT_VISION).map(([k, v]) => [`vision.config.${k}`, v]),
    ...Object.entries(DEFAULT_VIDEO).map(([k, v]) => [`video.config.${k}`, v]),
    ...Object.entries(DEFAULT_IMAGEGEN).map(([k, v]) => [`imagegen.config.${k}`, v]),
    ...Object.entries(DEFAULT_DAILY_BUDGET).map(([k, v]) => [`budget.daily.${k}`, v]),
    ['memory.core_limits', CORE_LIMIT_DEFAULTS],
  ];
  const globalRows = sectionRows('②') ?? [];
  const errors = [];
  for (const [key, val] of expected) {
    const row = byKey(globalRows).get(key);
    if (!row) errors.push(`${key} 缺行`);
    else if (row[1] !== (val === 'true' ? 'true' : show(val))) errors.push(`${key} 表=${row[1]} 期望=${val === 'true' ? 'true' : show(val)}`);
  }
  for (const row of globalRows) if (!expected.some(([k]) => k === row[0])) errors.push(`多出 ${row[0]}`);
  ok('⑧ 全局设置键齐、默认值与模块常量一致', errors.length === 0, errors.length === 0 ? `${expected.length} 键` : errors.join('；'));
}

// ---------------------------------------------------------------- ⑨ 会话规则默认值
{
  const errors = [];
  for (const key of Object.keys(DEFAULT_RULES)) {
    const row = ruleMap.get(key);
    if (row && row[1] !== show(DEFAULT_RULES[key])) errors.push(`${key} 表=${row[1]} 期望=${show(DEFAULT_RULES[key])}`);
  }
  ok('⑨ 会话规则默认值与 DEFAULT_RULES 一致', errors.length === 0, errors.length === 0 ? `${Object.keys(DEFAULT_RULES).length} 键` : errors.join('；'));
}

// ---------------------------------------------------------------- 汇总
const passed = results.filter(Boolean).length;
console.log(`\n配置项真源表：${passed}/${results.length} 通过`);
if (passed !== results.length) process.exit(1);
