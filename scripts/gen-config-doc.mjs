// 配置项唯一真源表：把散在 core/* 的默认值、夹取范围、环境变量合成一页 Markdown。
//
// 用法：
//   node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs            # 只打印到 stdout
//   node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs --write    # 写 docs/reference/CONFIG.md
//
// 默认值一律用 tsx 直接 import 真实模块取（DEFAULT_RULES / DEFAULT_* / 各 clamp 常量），
// 不解析源码猜值。唯一例外是环境变量：`process.env.*` 的读取点必须扫源码才知道在哪一行。
// 输出是确定性的：无时间戳、无随机数、无绝对路径；键序 = DEFAULT_RULES 声明序 → 全局设置 → 环境变量字母序；行尾 LF。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RULES } from '../apps/server/src/core/types.ts';
import { normalizeRules } from '../apps/server/src/core/brakes.ts';
import { DEFAULT_TURN_TIMEOUT_MS, MAX_TURN_TIMEOUT_MS } from '../apps/server/src/core/limits.ts';
import { AUTOLOCK_OPTIONS, DEFAULT_AUTOLOCK_MINUTES } from '../apps/server/src/core/autolock.ts';
import { DEFAULT_PREFS } from '../apps/server/src/core/prefs.ts';
import { DEFAULT_SEARCH } from '../apps/server/src/core/websearch.ts';
import {
  DEFAULT_VISION,
  INLINE_PER_TURN_MIN,
  INLINE_PER_TURN_MAX,
  VISION_WINDOW_TURNS_ALLOWED,
  VISION_MAX_PER_TURN_MIN,
  VISION_MAX_PER_TURN_MAX,
  VISION_MAX_TOKENS_MIN,
  VISION_MAX_TOKENS_MAX,
  VISION_TIMEOUT_MS_MIN,
  VISION_TIMEOUT_MS_MAX,
  VISION_GIF_MAX_FRAMES_ALLOWED,
} from '../apps/server/src/core/vision.ts';
import { DEFAULT_VIDEO, VIDEO_LIMITS, VIDEO_VLM_STRATEGIES } from '../apps/server/src/core/video.ts';
import { VIDEO_MODES } from '../apps/server/src/core/videomode.ts';
import { DEFAULT_IMAGEGEN } from '../apps/server/src/core/imagegen.ts';
import { DEFAULT_DAILY_BUDGET } from '../apps/server/src/core/daily-budget.ts';
import {
  CORE_LIMIT_DEFAULTS,
  CORE_LIMIT_PERSONA_MIN,
  CORE_LIMIT_SINGLE_MAX,
  CORE_LIMIT_TOTAL_MAX,
} from '../apps/server/src/core/core-limits.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'docs', 'reference', 'CONFIG.md');

const F = {
  types: 'apps/server/src/core/types.ts',
  brakes: 'apps/server/src/core/brakes.ts',
  limits: 'apps/server/src/core/limits.ts',
  autolock: 'apps/server/src/core/autolock.ts',
  prefs: 'apps/server/src/core/prefs.ts',
  websearch: 'apps/server/src/core/websearch.ts',
  vision: 'apps/server/src/core/vision.ts',
  video: 'apps/server/src/core/video.ts',
  imagegen: 'apps/server/src/core/imagegen.ts',
  dailyBudget: 'apps/server/src/core/daily-budget.ts',
  coreLimits: 'apps/server/src/core/core-limits.ts',
};

/** 会话规则里**有数值夹取**的键：范围由 `normalizeRules` 实测（-999999 / 999999 各喂一次取边界）。 */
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

/**
 * 环境变量的「未设置时」与夹取/校验说明。
 * 这一节必须扫源码才知道读取点（行号），默认值是各读取点的回落口径，人工维护在这里；
 * 扫到 ENV_META 里没有的变量时生成器直接抛错，防止新变量漏进表。
 */
const ENV_META = {
  APPDATA: { def: '未设置时 configHome 回落 os.homedir()/AppData/Roaming（只对 Windows 生效）', clamp: '无' },
  DATA_DIR: { def: '未设置时 = appRoot()/data；相对路径按 appRoot() 解析', clamp: '无' },
  GOOGLE_APPLICATION_CREDENTIALS: { def: '空（仅 Gemini adc_file 的 env 模式按此路径读取本机 ADC JSON）', clamp: '无' },
  HOST: { def: "127.0.0.1（局域网模式的绑定地址由 main.ts 现算）", clamp: '无' },
  NODE_ENV: { def: '未设置 = 非生产；只认 production 为生产', clamp: '无' },
  PODCHAT_DEBUG_TIMING: { def: '关；非空即开', clamp: '无' },
  PODCHAT_EXT_CREATE_DELAY_MS: { def: '0（毫秒）', clamp: '无' },
  PODCHAT_EXT_CREATE_HARD_CAP: { def: '200（次/天）', clamp: '大于 0 且取整；否则回落 200' },
  PODCHAT_GREP_TIMEOUT_MS: { def: '800（毫秒）', clamp: '大于 0；否则回落 800' },
  PODCHAT_GREP_TOTAL_MS: { def: '20000（毫秒）', clamp: '大于 0；否则回落 20000' },
  PODCHAT_ISOLATED_TEST: { def: '关；只认 1（测试隔离门禁，非 1 时忽略测试换票 URL 覆盖）', clamp: '无' },
  PODCHAT_KEY_IN_DATA: { def: '关；只认 1', clamp: '无' },
  PODCHAT_LAN_STRICT_LOOPBACK: { def: '关；只认 1', clamp: '无' },
  PODCHAT_MOCK_CHUNK_MS: { def: '0（毫秒）', clamp: '无' },
  PODCHAT_MOCK_DELAY_MS: { def: '0（毫秒）', clamp: '无' },
  PODCHAT_NO_BROWSER: { def: '开浏览器；只认 1 才不打开', clamp: '无' },
  PODCHAT_NO_PROXY: { def: '空（逗号分隔主机/后缀/IPv4 CIDR 豁免列表；默认不继承系统 NO_PROXY）', clamp: '无（仅支持 IPv4 CIDR，其余 / 项保守忽略并打一次性 WARN）' },
  PODCHAT_PDF_TIMEOUT_MS: { def: '30000（毫秒）', clamp: '大于 0；否则回落 30000' },
  PODCHAT_PROXY: { def: '空（直连；默认不继承系统 HTTP(S)_PROXY/ALL_PROXY，启动检测到系统变量会打迁移 WARN）', clamp: '仅认 http:// 或 https://，非法或 socks*:// 显式报错且不静默直连' },
  PODCHAT_PROXY_DISABLE: { def: '关；认 1 / true / yes / on（紧急全线直连闸，在代理校验前短路）', clamp: '无' },
  PODCHAT_TEST: { def: '关；只认 1', clamp: '无' },
  PODCHAT_TEST_OAUTH_TOKEN_URL: { def: '空（仅 PODCHAT_ISOLATED_TEST=1 时生效，覆写 Google OAuth2 换票地址）', clamp: '无' },
  PODCHAT_UTILITY_CIRCUIT_MS: { def: '600000（毫秒）', clamp: '不小于 1000' },
  PORT: { def: '2333', clamp: '无' },
  XDG_CONFIG_HOME: { def: '未设置时 configHome 回落 os.homedir()/.config（非 Windows/macOS）', clamp: '无' },
};

/** 环境变量扫描范围：这两个位置（测试脚本目录不在内） */
const ENV_SCAN_DIRS = ['apps/server/src'];
const ENV_SCAN_FILES = ['scripts/portable/launcher.mjs'];

const fileCache = new Map();
function srcLines(rel) {
  if (!fileCache.has(rel)) fileCache.set(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/));
  return fileCache.get(rel);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 第一条包含 needle 的行号（1 起） */
function lineNo(rel, needle, fromLine = 1) {
  const lines = srcLines(rel);
  for (let i = fromLine - 1; i < lines.length; i++) if (lines[i].includes(needle)) return i + 1;
  throw new Error(`[gen-config-doc] 在 ${rel} 找不到 ${JSON.stringify(needle)}`);
}

/** 对象字面量块里某个键的行号：块从 blockNeedle 那行开始，到第一行 `};` 结束 */
function blockKeyLine(rel, blockNeedle, key) {
  const lines = srcLines(rel);
  const start = lineNo(rel, blockNeedle);
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (lines[i].trim() === '};') {
      end = i;
      break;
    }
  }
  const re = new RegExp(`^\\s*${escapeRe(key)}:\\s`);
  for (let i = start; i < end; i++) if (re.test(lines[i])) return i + 1;
  throw new Error(`[gen-config-doc] 在 ${rel} 的 ${blockNeedle} 块里找不到键 ${key}`);
}

/** 由实时 clamp 反推边界：喂两个远超范围的值，返回值就是 lo / hi */
function clampRange(key) {
  const lo = normalizeRules({ ...DEFAULT_RULES, [key]: -999999 })[key];
  const hi = normalizeRules({ ...DEFAULT_RULES, [key]: 999999 })[key];
  return `${lo}..${hi}`;
}

/** 表格单元格里的值：字符串原样，空字符串写成 ''，null 写 null */
function show(v) {
  if (v === null) return 'null';
  if (v === '') return "''";
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function isCodeLine(line) {
  const t = line.trim();
  return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/'));
}

function walkFiles(dir, out) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (['test', 'tests', '__tests__', 'fixtures'].includes(entry.name)) continue;
      walkFiles(rel, out);
      continue;
    }
    if (!entry.name.endsWith('.ts') || /\.test\.ts$/.test(entry.name)) continue;
    out.push(rel);
  }
  return out;
}

/**
 * 扫 `process.env.<名字>`。只认点号具名读取，`process.env[...]` 动态下标不计；
 * 注释行不计；同名变量取扫描序里的第一条读取点。
 */
function scanEnvVars() {
  const files = [...ENV_SCAN_FILES];
  for (const dir of ENV_SCAN_DIRS) walkFiles(dir, files);
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const map = new Map();
  const re = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const rel of files) {
    const lines = srcLines(rel);
    for (let i = 0; i < lines.length; i++) {
      if (!isCodeLine(lines[i])) continue;
      for (const m of lines[i].matchAll(re)) {
        if (!map.has(m[1])) map.set(m[1], { file: rel, line: i + 1 });
      }
    }
  }
  return map;
}

function table(rows) {
  const out = ['| 键 | 默认值 | 夹取范围 | 真源位置 |', '| --- | --- | --- | --- |'];
  for (const r of rows) out.push(`| ${r.join(' | ')} |`);
  return out;
}

export function buildDoc() {
  const env = scanEnvVars();
  for (const name of env.keys()) {
    if (!ENV_META[name]) throw new Error(`[gen-config-doc] 新环境变量 ${name} 没有写进 ENV_META：${env.get(name).file}:${env.get(name).line}`);
  }
  for (const name of Object.keys(ENV_META)) {
    if (!env.has(name)) throw new Error(`[gen-config-doc] ENV_META 里的 ${name} 在源码里已经扫不到了`);
  }

  // ---------------------------------------------------------------- ① 会话规则
  const rulesStart = lineNo(F.types, 'export const DEFAULT_RULES');
  let rulesEnd = srcLines(F.types).length;
  const typeLines = srcLines(F.types);
  for (let i = rulesStart; i < typeLines.length; i++) {
    if (typeLines[i].trim() === '};') {
      rulesEnd = i;
      break;
    }
  }
  const ruleRows = Object.keys(DEFAULT_RULES).map((key) => {
    const def = show(DEFAULT_RULES[key]);
    const keyLine = blockKeyLine(F.types, 'export const DEFAULT_RULES', key);
    if (CLAMPED_RULES.includes(key)) {
      const clampLine = lineNo(F.brakes, `clamp(r.${key},`);
      return [key, def, clampRange(key), `${F.types}:${keyLine}；夹取 ${F.brakes}:${clampLine}`];
    }
    return [key, def, '无', `${F.types}:${keyLine}`];
  });

  // ---------------------------------------------------------------- ② 全局设置
  const globalRows = [];
  globalRows.push([
    'llm.turn_timeout_ms',
    show(DEFAULT_TURN_TIMEOUT_MS),
    `0..${MAX_TURN_TIMEOUT_MS}`,
    `${F.limits}:${lineNo(F.limits, 'export const DEFAULT_TURN_TIMEOUT_MS')}；夹取 ${F.limits}:${lineNo(F.limits, 'Math.min(Math.floor(n), MAX_TURN_TIMEOUT_MS)')}`,
  ]);
  globalRows.push([
    'llm.background_temperature',
    'true',
    '无',
    `${F.limits}:${lineNo(F.limits, "getSetting(BG_TEMP_KEY)?.plain ?? '1'")}`,
  ]);
  globalRows.push([
    'crypto.autolock_minutes',
    show(DEFAULT_AUTOLOCK_MINUTES),
    AUTOLOCK_OPTIONS.join(' / '),
    `${F.autolock}:${lineNo(F.autolock, 'export const DEFAULT_AUTOLOCK_MINUTES')}`,
  ]);
  for (const key of Object.keys(DEFAULT_PREFS)) {
    globalRows.push([`ui.prefs.${key}`, show(DEFAULT_PREFS[key]), '无', `${F.prefs}:${blockKeyLine(F.prefs, 'export const DEFAULT_PREFS', key)}`]);
  }
  const SEARCH_CLAMP = {
    maxResults: '1..50',
    maxCallsPerTurn: '不小于 1',
    timeoutMs: '3000..120000',
  };
  for (const key of Object.keys(DEFAULT_SEARCH)) {
    globalRows.push([
      `search.config.${key}`,
      show(DEFAULT_SEARCH[key]),
      SEARCH_CLAMP[key] ?? '无',
      `${F.websearch}:${blockKeyLine(F.websearch, 'export const DEFAULT_SEARCH', key)}`,
    ]);
  }
  const VISION_CLAMP = {
    inlinePerTurn: `${INLINE_PER_TURN_MIN}..${INLINE_PER_TURN_MAX}`,
    windowTurns: VISION_WINDOW_TURNS_ALLOWED.join(' / '),
    maxPerTurn: `${VISION_MAX_PER_TURN_MIN}..${VISION_MAX_PER_TURN_MAX}`,
    maxTokens: `${VISION_MAX_TOKENS_MIN}..${VISION_MAX_TOKENS_MAX}`,
    timeoutMs: `${VISION_TIMEOUT_MS_MIN}..${VISION_TIMEOUT_MS_MAX}`,
    cacheLimit: '不小于 1',
    gifMaxFrames: `${VISION_GIF_MAX_FRAMES_ALLOWED.join(' / ')}（动态 GIF 分片雪碧图自适应抽帧最大帧数上限，硬顶 60）`,
  };
  for (const key of Object.keys(DEFAULT_VISION)) {
    globalRows.push([
      `vision.config.${key}`,
      show(DEFAULT_VISION[key]),
      VISION_CLAMP[key] ?? '无',
      `${F.vision}:${blockKeyLine(F.vision, 'export const DEFAULT_VISION', key)}`,
    ]);
  }
  const VIDEO_CLAMP = {
    mode: VIDEO_MODES.join(' / '),
    vlmStrategy: VIDEO_VLM_STRATEGIES.join(' / '),
    maxUploadBytes: `${VIDEO_LIMITS.maxUploadBytesMin}..${VIDEO_LIMITS.maxUploadBytesMax}`,
    inlineMaxBytes: `${VIDEO_LIMITS.inlineMaxBytesMin}..${VIDEO_LIMITS.inlineMaxBytesMax}`,
    inlineVideosPerTurn: `${VIDEO_LIMITS.inlineVideosPerTurnMin}..${VIDEO_LIMITS.inlineVideosPerTurnMax}`,
    windowTurns: VIDEO_LIMITS.windowTurnsAllowed.join(' / '),
    keyframeCount: `${VIDEO_LIMITS.keyframeCountMin}..${VIDEO_LIMITS.keyframeCountMax}`,
    keyframeMaxBytes: `${VIDEO_LIMITS.keyframeMaxBytesMin}..${VIDEO_LIMITS.keyframeMaxBytesMax}`,
    maxPerTurn: `${VIDEO_LIMITS.maxPerTurnMin}..${VIDEO_LIMITS.maxPerTurnMax}`,
    timeoutMs: `${VIDEO_LIMITS.timeoutMsMin}..${VIDEO_LIMITS.timeoutMsMax}`,
    maxTokens: `${VIDEO_LIMITS.maxTokensMin}..${VIDEO_LIMITS.maxTokensMax}`,
    prompt: '0..4000 字符',
    cacheLimit: `${VIDEO_LIMITS.cacheLimitMin}..${VIDEO_LIMITS.cacheLimitMax}`,
  };
  for (const key of Object.keys(DEFAULT_VIDEO)) {
    globalRows.push([
      `video.config.${key}`,
      show(DEFAULT_VIDEO[key]),
      VIDEO_CLAMP[key] ?? '无',
      `${F.video}:${blockKeyLine(F.video, 'export const DEFAULT_VIDEO', key)}`,
    ]);
  }
  const IMAGEGEN_CLAMP = {
    timeoutMs: '10000..300000',
    maxPerTurn: '1..4',
    maxPerDay: '0..500（任意已启用候选单价为 0 时不小于 1）',
    candidates: '0..16 条',
  };
  for (const key of Object.keys(DEFAULT_IMAGEGEN)) {
    globalRows.push([
      `imagegen.config.${key}`,
      show(DEFAULT_IMAGEGEN[key]),
      IMAGEGEN_CLAMP[key] ?? '无',
      `${F.imagegen}:${blockKeyLine(F.imagegen, 'export const DEFAULT_IMAGEGEN', key)}`,
    ]);
  }
  const BUDGET_CLAMP = {
    globalDailyCostCny: '0..100000',
    byProviderCny: '0..64 项，每项 0..100000',
    unit: 'CNY / USD',
  };
  for (const key of Object.keys(DEFAULT_DAILY_BUDGET)) {
    globalRows.push([
      `budget.daily.${key}`,
      show(DEFAULT_DAILY_BUDGET[key]),
      BUDGET_CLAMP[key] ?? '无',
      `${F.dailyBudget}:${blockKeyLine(F.dailyBudget, 'export const DEFAULT_DAILY_BUDGET', key)}`,
    ]);
  }
  globalRows.push([
    'memory.core_limits',
    show(CORE_LIMIT_DEFAULTS),
    `persona ${CORE_LIMIT_PERSONA_MIN}..${CORE_LIMIT_SINGLE_MAX}，relation/rules 0..${CORE_LIMIT_SINGLE_MAX}，总和 <= ${CORE_LIMIT_TOTAL_MAX}`,
    `${F.coreLimits}:${lineNo(F.coreLimits, 'export const CORE_LIMIT_DEFAULTS')}；校验 ${F.coreLimits}:${lineNo(F.coreLimits, 'export function validateCoreLimits')}`,
  ]);

  // ---------------------------------------------------------------- ③ 环境变量
  const envRows = [...env.entries()]
    .map(([name, loc]) => ({ name, loc, meta: ENV_META[name] }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ name, loc, meta }) => [name, meta.def, meta.clamp, `${loc.file}:${loc.line}`]);

  const lines = [
    '# 配置项唯一真源表',
    '',
    '> 生成物：改代码后跑 `node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs --write`，别手改。',
    '> 生成器 = `scripts/gen-config-doc.mjs`；断言 = `scripts/accept-config-doc.mjs`。',
    '',
    '## 说明',
    '',
    '- 三节分工：',
    '  - **① 会话规则**：`DEFAULT_RULES` 的键，按声明顺序；落在 `chat.rules_json`，读取时经 `normalizeRules()` 归一化。',
    '  - **② 全局设置**：`settings` 表的设置项。`ui.prefs` / `search.config` / `vision.config` / `video.config` / `imagegen.config` / `budget.daily` 是 JSON，子键逐行展开。',
    '  - **③ 环境变量**：`process.env.<名字>` 的具名读取点（`process.env[...]` 动态下标不计），按名字字母序；默认值列写未设置时的口径。',
    '- 四个列：',
    '  - `键`：会话规则名 / 设置键 / 环境变量名。',
    '  - `默认值`：没写进库、没设置时生效的值；`\'\'` = 空字符串，`null` = 空。',
    '  - `夹取范围`：`lo..hi` = 归一化后的闭区间；`无` = 没有数值夹取；`不小于 N` = 只有下限；`A / B / ...` = 白名单。',
    '  - `真源位置`：`文件:行`，行号在生成时按源码算；会话规则另注夹取所在的 `brakes.ts` 行。',
    '',
    `## ① 会话规则（DEFAULT_RULES，${ruleRows.length} 键）`,
    '',
    ...table(ruleRows),
    '',
    `## ② 全局设置（settings 表，${globalRows.length} 键）`,
    '',
    ...table(globalRows),
    '',
    `## ③ 环境变量（process.env，${envRows.length} 个）`,
    '',
    ...table(envRows),
    '',
  ];
  return lines.join('\n');
}

const SELF = fileURLToPath(import.meta.url);
const INVOKED = process.argv[1] ? path.resolve(process.argv[1]) === path.resolve(SELF) : false;
if (INVOKED) {
  const text = buildDoc();
  if (process.argv.includes('--write')) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, text, 'utf8');
    console.log(`已写入 docs/reference/CONFIG.md（${text.split('\n').filter(Boolean).length} 行非空）`);
  } else {
    process.stdout.write(text);
  }
}
