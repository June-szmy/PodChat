// agent 发布区（v0.15.0 · DESIGN §29.13）：发布名映射 / 净化 / 查重 / 配额 / 归属
//
// ★ 为什么单开一个模块：发布名的分配、查重、配额、归属判定是**四件互相牵连**的事
//   （配额按发布目录算、删除权限按归属算、设置页「谁传的」也按它算），
//   散在 files.ts / shared.ts 里必然漂。这里只放「纯逻辑 + settings 读写 + 磁盘扫描」，
//   权限闸仍然只有 `files.ts` 的 `resolvePath` 一处（§29.13）。
//
// ★ 无 schema 变更：两个设置键
//     `files.publish_dirs`   { agentId: 发布名 }
//     `files.publish_quota`  { mb, files }（默认 50MB / 500 文件）
//
// ★ 分配点：agent **创建时**（`repo.insertAgent` 之后由路由调用）+ 启动时给存量 agent 幂等回填。
//   prompt 只读映射、永不现算 —— 现算就是三轮评审里被戳了三次的那个坑。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../config.js';
import { getSetting, setSetting } from './repo.js';

/** `shared/` 下这一层归 agent 写 */
export const PUBLISH_ROOT_NAME = 'agents';
/** 发布名最多多少码点 */
export const PUBLISH_NAME_MAX = 40;
/** 默认配额：50MB / 500 文件（可在设置里改） */
export const PUBLISH_QUOTA_DEFAULT = { mb: 50, files: 500 };
export const PUBLISH_QUOTA_RANGES = { mb: { min: 1, max: 2048 }, files: { min: 1, max: 100000 } };

const DIRS_KEY = 'files.publish_dirs';
const QUOTA_KEY = 'files.publish_quota';

// ---------------------------------------------------------------- 路径

/** `data/files/shared/agents` */
export function publishRoot(): string {
  return path.join(dataDir(), 'files', 'shared', PUBLISH_ROOT_NAME);
}

/** 某个发布名对应的绝对目录（不保证存在） */
export function publishDirAbs(name: string): string {
  return path.join(publishRoot(), name);
}

/** 磁盘上现有的发布目录名（读不出来就当没有） */
export function listPublishDirsOnDisk(): string[] {
  try {
    return fs
      .readdirSync(publishRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 映射（settings）

/** 读 `files.publish_dirs`：坏数据一律当空，绝不因为一个设置把启动弄挂 */
export function readPublishDirs(): Record<string, string> {
  const row = getSetting(DIRS_KEY);
  if (!row?.plain) return {};
  try {
    const parsed = JSON.parse(row.plain) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [id, name] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof name !== 'string') continue;
      const n = sanitizePublishName(name);
      if (!n || !id) continue;
      out[id] = n;
    }
    return out;
  } catch {
    return {};
  }
}

function writePublishDirs(map: Record<string, string>): void {
  setSetting(DIRS_KEY, { plain: JSON.stringify(map) });
}

/** 这个 agent 的发布名（只读映射，**不现算**） */
export function publishDirOf(agentId: string): string | null {
  return readPublishDirs()[agentId] ?? null;
}

/** 反查：哪个 agent 用着这个目录名（大小写不敏感） */
export function publishOwnerOfDir(dirName: string): string | null {
  const want = String(dirName ?? '').toLowerCase();
  if (!want) return null;
  for (const [id, name] of Object.entries(readPublishDirs())) {
    if (name.toLowerCase() === want) return id;
  }
  return null;
}

/** 给设置页用：{ agentId, name } 列表 */
export function listPublishDirs(): { agentId: string; name: string }[] {
  return Object.entries(readPublishDirs()).map(([agentId, name]) => ({ agentId, name }));
}

// ---------------------------------------------------------------- 净化 / 查重 / 分配

/**
 * 净化一个候选发布名。
 *
 * 规则（§29.13 表 + 三轮评审）：
 *   basename → NFC → 去控制字符 / 非法字符 / 零宽 / RTL 覆盖符 / 组合字符
 *   → 去尾部点和空格 → 保留设备名加 `_` → ≤40 码点 → 空了返回 ''
 *
 * ★ 不要「退化成 ASCII」：中文 agent 的发布名就该能看出是谁（`list_dir` 里认人）。
 *   Unicode 的一致性靠**分配时 NFC + 拒绝组合字符**解决，而不是把中文赶走。
 */
export function sanitizePublishName(raw: string): string {
  let s = String(raw ?? '').normalize('NFC');
  // basename（用户可能从路径粘过来）
  const parts = s.split(/[\\/]+/).filter((p) => p.length > 0);
  s = parts.length ? parts[parts.length - 1]! : '';
  s = s
    .replace(/[\u0000-\u001f\u007f]/g, '') // 控制字符
    .replace(/[<>:"|?*]/g, '_') // Windows 非法
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '') // 零宽 / RTL 覆盖符
    .replace(/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g, ''); // 组合字符
  s = s.replace(/[. ]+$/, '').replace(/^[ ]+/, '').trim();
  if (!s) return '';
  // Windows 保留设备名（照 extrapaths 的做法，别为它造新表）
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s.split('.')[0]!)) s = `_${s}`;
  const cps = [...s];
  if (cps.length > PUBLISH_NAME_MAX) s = cps.slice(0, PUBLISH_NAME_MAX).join('');
  return s;
}

/**
 * 在「已占用」集合里挑一个不撞的名字。
 * ★ 查重**大小写不敏感**：Windows 上 `Alice` / `alice` 是同一个目录。
 * ★ 纯函数（验收直接 import）。
 */
export function pickPublishName(existing: Iterable<string>, base: string): string {
  const used = new Set<string>();
  for (const e of existing) used.add(String(e).toLowerCase());
  const b = base || 'agent';
  if (!used.has(b.toLowerCase())) return b;
  for (let i = 2; i <= 999; i++) {
    const cand = `${b}-${i}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return `${b}-${Date.now().toString(36)}`;
}

/**
 * 给一个 agent 分配发布名（幂等：已有就原样返回）。
 *
 * ★ 同步、无 await：check 与 set 之间不许有让出点（§29.13「分配原子性」）。
 * ★ 查重来源 = 磁盘现有目录 ∪ 映射值 —— 只查映射会在「agent 删了、目录留着」时
 *   把老名字派给新 agent，等于继承别人的文件。
 */
export function assignPublishName(agentId: string, handle: string | null | undefined): string {
  const map = readPublishDirs();
  const had = map[agentId];
  if (had) return had;
  const base = sanitizePublishName(handle ?? '') || `a${agentId.slice(-6).toLowerCase()}`;
  const existing = [...Object.values(map), ...listPublishDirsOnDisk()];
  const name = pickPublishName(existing, base);
  map[agentId] = name;
  writePublishDirs(map);
  return name;
}

/**
 * 启动时给存量 agent 回填（§29.13「存量 agent」）。
 * 按创建序分配，越老的 agent 越先拿到"本名"。
 */
export function backfillPublishDirs(agents: { id: string; handle: string | null; created_at?: number | null }[]): number {
  const map = readPublishDirs();
  const missing = agents.filter((a) => !map[a.id]);
  if (!missing.length) return 0;
  missing.sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || a.id.localeCompare(b.id));
  let assigned = 0;
  for (const a of missing) {
    assignPublishName(a.id, a.handle);
    assigned += 1;
  }
  return assigned;
}

// ---------------------------------------------------------------- 路径判定（纯函数）

/**
 * 段比较：`shared/agents/<dir>/...` 里的 `<dir>` 是不是这个名字，**而且确实指到文件**。
 * ★ 只比前两段、**两段都转小写**；绝不用字符串前缀（`agents/aliceevil` 不能算 alice）。
 * ★ 要求 ≥ 3 段：`shared/agents/<dir>` 是目录本身，不能当写/删的目标（会把目录写成普通文件）。
 */
export function matchesPublishDir(segments: string[], dirName: string): boolean {
  if (!dirName || segments.length < 3) return false;
  if (segments[0]!.toLowerCase() !== PUBLISH_ROOT_NAME) return false;
  return segments[1]!.toLowerCase() === dirName.toLowerCase();
}

/** 这条 rel 是不是发布区（`agents/<dir>/...`） */
export function isPublishRel(rel: string): boolean {
  const seg = String(rel ?? '').split('/').filter(Boolean);
  return seg.length >= 2 && seg[0]!.toLowerCase() === PUBLISH_ROOT_NAME;
}

/** rel 里的发布目录名（不是发布区就 null） */
export function publishDirOfRel(rel: string): string | null {
  const seg = String(rel ?? '').split('/').filter(Boolean);
  if (seg.length < 2 || seg[0]!.toLowerCase() !== PUBLISH_ROOT_NAME) return null;
  return seg[1]!;
}

/**
 * 大小写变体冲突：`agents/` 下已经有一个和 `dirName` 只差大小写的目录（且不是它自己）。
 *
 * ★ 为什么必须有：索引键是全小写虚拟路径，两个只差大小写的目录会撞成一条；
 *   而且 Windows 上读写会落到同一个目录、Linux 上却是两个 —— 「碰巧能用」是最坏的状态。
 *   规则定死：**拒**（`publish_dir_conflict`），不 rename 用户手工建的目录。
 * ★ `agents` 本身被用户占用成一个**文件**时也在这里报（否则首次 mkdir 全 ENOTDIR）。
 */
export function publishConflictOf(dirName: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(publishRoot(), { withFileTypes: true });
  } catch {
    return null;
  }
  const want = dirName.toLowerCase();
  for (const e of entries) {
    if (!e.isDirectory()) {
      // 根被占成文件（比如用户传了个叫 agents 的文件）→ 由调用方判；这里只管「目录名变体」
      continue;
    }
    if (e.name.toLowerCase() === want && e.name !== dirName) return e.name;
  }
  return null;
}

/** `shared/agents` 本身是不是被用户占成了普通文件 */
export function publishRootIsFile(): boolean {
  try {
    const st = fs.statSync(publishRoot());
    return !st.isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 配额

export interface PublishQuota {
  mb: number;
  files: number;
}

/** 读配额：没配过 / 坏数据 / 越界 → 默认 50MB / 500 文件 */
export function publishQuota(): PublishQuota {
  const row = getSetting(QUOTA_KEY);
  if (!row?.plain) return { ...PUBLISH_QUOTA_DEFAULT };
  try {
    const p = JSON.parse(row.plain) as { mb?: unknown; files?: unknown };
    const mb = Number(p.mb);
    const files = Number(p.files);
    return {
      mb: Number.isInteger(mb) && mb >= PUBLISH_QUOTA_RANGES.mb.min && mb <= PUBLISH_QUOTA_RANGES.mb.max ? mb : PUBLISH_QUOTA_DEFAULT.mb,
      files:
        Number.isInteger(files) && files >= PUBLISH_QUOTA_RANGES.files.min && files <= PUBLISH_QUOTA_RANGES.files.max
          ? files
          : PUBLISH_QUOTA_DEFAULT.files,
    };
  } catch {
    return { ...PUBLISH_QUOTA_DEFAULT };
  }
}

/** 写配额：`null` / 空 → 回落默认；越界 → 400 的原文 */
export function writePublishQuota(patch: { mb?: unknown; files?: unknown }): { ok: true; quota: PublishQuota } | { ok: false; error: string } {
  const cur = publishQuota();
  const next: PublishQuota = { ...cur };
  for (const key of ['mb', 'files'] as const) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      next[key] = PUBLISH_QUOTA_DEFAULT[key];
      continue;
    }
    const n = Number(raw);
    const r = PUBLISH_QUOTA_RANGES[key];
    if (!Number.isInteger(n) || n < r.min || n > r.max) {
      return { ok: false, error: `${key === 'mb' ? '容量（MB）' : '文件数'}只能是 ${r.min}~${r.max} 之间的整数` };
    }
    next[key] = n;
  }
  setSetting(QUOTA_KEY, { plain: JSON.stringify(next) });
  return { ok: true, quota: publishQuota() };
}

/**
 * 一个发布目录的磁盘用量。
 *
 * ★ 从磁盘现算，**不用索引表**：索引会滞后，而 F-02 要求「删一个立刻能再写」。
 * ★ walk 细则（评审二轮）：`readdirSync(withFileTypes)` + `lstatSync`，**不跟符号链接**
 *   （用户种个 junction 指向大文件就能把计数撑爆）；跳过 `.tmp` 目录**和 `*.tmp` 文件**
 *   （`write_file` 是 `x.md.tmp` → rename，崩溃残留会被算成一个文件）。
 * ★ 不做 mtime 缓存：目录 mtime 不随文件原地覆盖变化，缓存必然漏算。
 */
export function publishUsageOfDir(dirName: string): { bytes: number; files: number } {
  const root = publishDirAbs(dirName);
  let bytes = 0;
  let files = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.tmp' || e.name.endsWith('.tmp')) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue; // 不跟链接
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      files += 1;
      bytes += st.size;
    }
  };
  walk(root);
  return { bytes, files };
}

export interface PublishUsageRow {
  agentId: string | null;
  name: string;
  bytes: number;
  files: number;
  /** 目录存在但映射里没有 = agent 已删（孤儿目录） */
  orphan: boolean;
}

/** 设置页用：所有发布目录的用量（含孤儿目录） */
export function publishUsageAll(): PublishUsageRow[] {
  const map = readPublishDirs();
  const byName = new Map<string, string>();
  for (const [id, name] of Object.entries(map)) byName.set(name.toLowerCase(), id);
  const rows: PublishUsageRow[] = [];
  for (const name of listPublishDirsOnDisk()) {
    const u = publishUsageOfDir(name);
    rows.push({ agentId: byName.get(name.toLowerCase()) ?? null, name, bytes: u.bytes, files: u.files, orphan: !byName.has(name.toLowerCase()) });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

// ---------------------------------------------------------------- 归属（删除权限）

interface AuditLine {
  op?: string;
  agentId?: string;
  path?: string;
}

let ownedCache: { mtime: number; size: number; byAgent: Map<string, Set<string>> } | null = null;

/**
 * 读审计尾部，建「每个 agent 写过哪些发布区路径」的集合。
 * ★ 只认 `publish_write`（agent 自己写的），用户拖进来的没有这条记录 → 删不掉。
 * ★ 尾部 4MB：审计 10MB 轮转，更老的记录读不到 —— 这是已知边界（宁可删不掉，不能乱删）。
 */
function ownedPaths(): Map<string, Set<string>> {
  const file = path.join(dataDir(), 'audit', 'files.jsonl');
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return new Map();
  }
  if (ownedCache && ownedCache.mtime === st.mtimeMs && ownedCache.size === st.size) return ownedCache.byAgent;
  const byAgent = new Map<string, Set<string>>();
  try {
    const start = Math.max(0, st.size - 4 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    for (const line of text.split('\n')) {
      if (!line.includes('publish_write')) continue;
      let e: AuditLine;
      try {
        e = JSON.parse(line) as AuditLine;
      } catch {
        continue;
      }
      if (e.op !== 'publish_write' || !e.agentId || !e.path) continue;
      let set = byAgent.get(e.agentId);
      if (!set) byAgent.set(e.agentId, (set = new Set()));
      set.add(e.path.toLowerCase());
    }
  } catch {
    /* 读不出来 = 谁都不拥有，删除会被拒（安全侧） */
  }
  ownedCache = { mtime: st.mtimeMs, size: st.size, byAgent };
  return byAgent;
}

/** 这个发布区路径是不是这个 agent 写的（删除权限判据） */
export function publishOwnedBy(agentId: string, displayPath: string): boolean {
  const set = ownedPaths().get(agentId);
  if (!set) return false;
  return set.has(String(displayPath ?? '').toLowerCase());
}
