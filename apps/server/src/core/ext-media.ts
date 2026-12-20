// 外部 Agent 发图暂存、日配额、并发占锁与崩溃恢复（v1.16.1 R4b）
//
// 口径（DESIGN-20261220-ext-heartbeat-and-image-draft.md §B）：
//   · 暂存区：data/blobs/.ext-staging/<uploadId><ext> + quota.json + index.json
//   · 回收站：data/blobs/.ext-trash/<ts>_<name>（7 天 / 200 MiB FIFO 清理）
//   · 磁盘 JSON 为唯一真源，所有修改经 extMediaMutex 串行 + .tmp rename 原子替换
//   · 上传成功即扣当日配额（失败/过期/回滚不退）；0 = 不限制仍受 500 张 / 500 MiB 硬天花板约束
//
// by 知鱼
// Executive Produced by June
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appRoot, dataDir, ensureDirs } from '../config.js';
import { logExtAdmin } from './extaudit.js';
import type { ExternalSettings } from './external.js';
import { appendMessage, hasMessageWithExtUploadId } from './repo.js';
import { ulid } from './ulid.js';

export const STAGING_TTL_MS = 15 * 60_000;
export const EXT_MEDIA_SWEEP_MS = 10 * 60_000;
export const TRASH_MAX_AGE_MS = 7 * 24 * 3600_000;
export const TRASH_MAX_BYTES = 200 * 1024 * 1024;
export const IMAGE_HARD_CAP_PER_DAY = 500;
export const IMAGE_HARD_CAP_MB_PER_DAY = 500;

export interface ExtStagingEntry {
  uploadId: string;
  agentId: string;
  sha256: string;
  ext: string;
  mime: string;
  size: number;
  name: string;
  status: 'staged' | 'claiming';
  createdAt: number;
  expiresAt: number;
}

export interface ClaimedExtUpload {
  entry: ExtStagingEntry;
  filePath: string;
  name: string;
}

type QuotaNode = { count: number; bytes: number };
type QuotaFile = Record<string, Record<string, QuotaNode>>;
type IndexFile = Record<string, ExtStagingEntry>;

export class ExtMediaError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ExtMediaError';
  }
}

export function extStagingDir(): string {
  return path.join(ensureDirs().blobs, '.ext-staging');
}

export function extTrashDir(): string {
  return path.join(ensureDirs().blobs, '.ext-trash');
}

function quotaFilePath(): string {
  return path.join(extStagingDir(), 'quota.json');
}

function indexFilePath(): string {
  return path.join(extStagingDir(), 'index.json');
}

// ---------------------------------------------------------------- 双门禁测试钩子

let clockFn: (() => number) | null = null;
type AppendMessageFn = typeof appendMessage;
type AppendMessageHook = (
  orig: AppendMessageFn,
  input: Parameters<AppendMessageFn>[0],
) => ReturnType<AppendMessageFn>;
let appendMessageHookForTest: AppendMessageHook | null = null;

function nowMs(): number {
  return clockFn ? clockFn() : Date.now();
}

function assertExtMediaTestGate(): void {
  const tmpRoot = path.resolve(appRoot(), 'tmp');
  const resolvedData = path.resolve(dataDir());
  const rel = path.relative(tmpRoot, resolvedData);
  const inTmp = !rel.startsWith('..') && !path.isAbsolute(rel);
  if (process.env.PODCHAT_TEST !== '1' || !inTmp) {
    throw new Error('test hooks disabled outside isolated test');
  }
}

export function setExtMediaClockForTest(fn: (() => number) | null): void {
  if (fn !== null) assertExtMediaTestGate();
  clockFn = fn;
}

export function setExtAppendMessageHookForTest(fn: AppendMessageHook | null): void {
  if (fn !== null) assertExtMediaTestGate();
  appendMessageHookForTest = fn;
}

export function resetExtMediaForTest(): void {
  assertExtMediaTestGate();
  clockFn = null;
  appendMessageHookForTest = null;
  extMediaMutex = Promise.resolve();
}

export function appendExtMessage(
  input: Parameters<AppendMessageFn>[0],
): ReturnType<AppendMessageFn> {
  return appendMessageHookForTest
    ? appendMessageHookForTest(appendMessage, input)
    : appendMessage(input);
}

// ---------------------------------------------------------------- 进程内 FIFO 互斥锁与磁盘读写

let extMediaMutex: Promise<void> = Promise.resolve();

function withExtMediaLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = extMediaMutex.then(fn, fn);
  extMediaMutex = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function retryAfterMidnightSec(ms: number): number {
  const d = new Date(ms);
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
  return Math.max(1, Math.ceil((nextMidnight - ms) / 1000));
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function writeFileAtomic(filePath: string, buf: Buffer): void {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, filePath);
}

function readQuotaMap(): QuotaFile {
  const file = quotaFilePath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? (parsed as QuotaFile) : {};
  } catch {
    return {};
  }
}

function readIndexMap(): IndexFile {
  const file = indexFilePath();
  if (!fs.existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? (parsed as IndexFile) : {};
  } catch {
    return {};
  }
}

function moveToTrash(srcPath: string, trashName: string): void {
  const trash = extTrashDir();
  fs.mkdirSync(trash, { recursive: true });
  const dst = path.join(trash, trashName);
  try {
    fs.renameSync(srcPath, dst);
  } catch {
    try {
      fs.copyFileSync(srcPath, dst);
      fs.rmSync(srcPath, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function cleanupTrash(now: number): void {
  const trash = extTrashDir();
  if (!fs.existsSync(trash)) return;
  const items: { fullPath: string; mtimeMs: number; size: number }[] = [];
  for (const name of fs.readdirSync(trash)) {
    const fullPath = path.join(trash, name);
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > TRASH_MAX_AGE_MS) {
        fs.rmSync(fullPath, { force: true });
        continue;
      }
      items.push({ fullPath, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* ignore */
    }
  }
  items.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = items.reduce((acc, x) => acc + x.size, 0);
  while (totalBytes > TRASH_MAX_BYTES && items.length > 0) {
    const oldest = items.shift()!;
    try {
      fs.rmSync(oldest.fullPath, { force: true });
    } catch {
      /* ignore */
    }
    totalBytes -= oldest.size;
  }
}

// ---------------------------------------------------------------- 核心业务操作

export function stageExtImage(args: {
  agentId: string;
  buf: Buffer;
  mime: string;
  ext: string;
  name: string;
  settings: Pick<ExternalSettings, 'imagePerDay' | 'imageMbPerDay'>;
}): Promise<ExtStagingEntry> {
  const { agentId, buf, mime, ext, name, settings } = args;
  return withExtMediaLock(() => {
    const staging = extStagingDir();
    fs.mkdirSync(staging, { recursive: true });

    const now = nowMs();
    const day = localDateKey(now);
    const quota = readQuotaMap();
    const dayMap = isPlainObject(quota[day]) ? quota[day] : {};
    const prevNode = isPlainObject(dayMap[agentId]) ? dayMap[agentId] : null;
    const curCount = typeof prevNode?.count === 'number' && Number.isFinite(prevNode.count) ? prevNode.count : 0;
    const curBytes = typeof prevNode?.bytes === 'number' && Number.isFinite(prevNode.bytes) ? prevNode.bytes : 0;

    const effectiveMaxCount =
      settings.imagePerDay === 0
        ? IMAGE_HARD_CAP_PER_DAY
        : Math.min(settings.imagePerDay, IMAGE_HARD_CAP_PER_DAY);
    const effectiveMaxBytes =
      (settings.imageMbPerDay === 0
        ? IMAGE_HARD_CAP_MB_PER_DAY
        : Math.min(settings.imageMbPerDay, IMAGE_HARD_CAP_MB_PER_DAY)) *
      1024 *
      1024;

    if (curCount + 1 > effectiveMaxCount || curBytes + buf.length > effectiveMaxBytes) {
      throw new ExtMediaError(429, 'EXT_IMAGE_QUOTA_EXCEEDED', {
        retryAfterSec: retryAfterMidnightSec(now),
      });
    }

    const uploadId = ulid();
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const expiresAt = now + STAGING_TTL_MS;
    const filePath = path.join(staging, `${uploadId}${ext}`);
    writeFileAtomic(filePath, buf);

    quota[day] = {
      ...dayMap,
      [agentId]: { count: curCount + 1, bytes: curBytes + buf.length },
    };
    writeJsonAtomic(quotaFilePath(), quota);

    const index = readIndexMap();
    const entry: ExtStagingEntry = {
      uploadId,
      agentId,
      sha256,
      ext,
      mime,
      size: buf.length,
      name: name || `image${ext}`,
      status: 'staged',
      createdAt: now,
      expiresAt,
    };
    index[uploadId] = entry;
    writeJsonAtomic(indexFilePath(), index);

    return entry;
  });
}

export function claimExtUploads(
  agentId: string,
  items: { uploadId: string; name?: string }[],
): Promise<ClaimedExtUpload[]> {
  return withExtMediaLock(() => {
    const staging = extStagingDir();
    const now = nowMs();
    const index = readIndexMap();

    const claimed: ClaimedExtUpload[] = [];
    for (const item of items) {
      const entry = index[item.uploadId];
      if (!entry || entry.agentId !== agentId || now > entry.expiresAt) {
        throw new ExtMediaError(404, 'EXT_UPLOAD_NOT_FOUND', { uploadId: item.uploadId });
      }
      const filePath = path.join(staging, `${entry.uploadId}${entry.ext}`);
      if (!fs.existsSync(filePath)) {
        throw new ExtMediaError(404, 'EXT_UPLOAD_NOT_FOUND', { uploadId: item.uploadId });
      }
      if (entry.status !== 'staged' || hasMessageWithExtUploadId(agentId, entry.uploadId)) {
        throw new ExtMediaError(409, 'EXT_UPLOAD_CONFLICT', { uploadId: item.uploadId });
      }
      const resolvedName =
        typeof item.name === 'string' && item.name.trim()
          ? item.name.trim().slice(0, 120)
          : entry.name;
      claimed.push({ entry, filePath, name: resolvedName });
    }

    for (const c of claimed) {
      index[c.entry.uploadId] = { ...c.entry, status: 'claiming' };
    }
    writeJsonAtomic(indexFilePath(), index);
    return claimed;
  });
}

export function rollbackExtUploads(uploadIds: string[]): Promise<void> {
  if (uploadIds.length === 0) return Promise.resolve();
  return withExtMediaLock(() => {
    const index = readIndexMap();
    let changed = false;
    for (const id of uploadIds) {
      const entry = index[id];
      if (entry && entry.status === 'claiming') {
        index[id] = { ...entry, status: 'staged' };
        changed = true;
      }
    }
    if (changed) writeJsonAtomic(indexFilePath(), index);
  });
}

export function finalizeExtUploads(uploadIds: string[]): Promise<void> {
  if (uploadIds.length === 0) return Promise.resolve();
  return withExtMediaLock(() => {
    const staging = extStagingDir();
    const index = readIndexMap();
    let changed = false;
    for (const id of uploadIds) {
      const entry = index[id];
      if (entry) {
        try {
          fs.rmSync(path.join(staging, `${entry.uploadId}${entry.ext}`), { force: true });
        } catch {
          /* ignore */
        }
        delete index[id];
        changed = true;
      }
    }
    if (changed) writeJsonAtomic(indexFilePath(), index);
  });
}

// ---------------------------------------------------------------- 启动恢复与定时清扫

function loadOrRecoverJson(staging: string, fileName: 'quota.json' | 'index.json', now: number): Record<string, unknown> {
  const filePath = path.join(staging, fileName);
  if (!fs.existsSync(filePath)) {
    writeJsonAtomic(filePath, {});
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (isPlainObject(parsed)) return parsed;
    throw new Error('json root is not an object');
  } catch {
    const backupPath = path.join(staging, `${fileName}.corrupt.${now}`);
    try {
      fs.renameSync(filePath, backupPath);
    } catch {
      try {
        fs.copyFileSync(filePath, backupPath);
      } catch {
        /* ignore */
      }
    }
    writeJsonAtomic(filePath, {});
    logExtAdmin({
      ts: now,
      agentId: 'system',
      keyPrefix: '',
      chatId: '',
      action: 'media_recovery',
      ok: true,
      detail: `corrupt ${fileName} reset`,
    });
    return {};
  }
}

export function initExtMedia(): void {
  const staging = extStagingDir();
  const trash = extTrashDir();
  fs.mkdirSync(staging, { recursive: true });
  fs.mkdirSync(trash, { recursive: true });

  const now = nowMs();
  loadOrRecoverJson(staging, 'quota.json', now);
  const index = loadOrRecoverJson(staging, 'index.json', now) as IndexFile;

  let indexDirty = false;
  for (const [uploadId, entry] of Object.entries(index)) {
    if (!isPlainObject(entry) || typeof entry.uploadId !== 'string' || typeof entry.ext !== 'string') {
      delete index[uploadId];
      indexDirty = true;
      continue;
    }
    if (entry.status === 'claiming') {
      const filePath = path.join(staging, `${entry.uploadId}${entry.ext}`);
      if (hasMessageWithExtUploadId(entry.agentId, entry.uploadId)) {
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          /* ignore */
        }
        delete index[uploadId];
        indexDirty = true;
      } else if (now <= entry.expiresAt && fs.existsSync(filePath)) {
        index[uploadId] = { ...entry, status: 'staged' };
        indexDirty = true;
      } else {
        if (fs.existsSync(filePath)) {
          moveToTrash(filePath, `${now}_${entry.uploadId}${entry.ext}`);
        }
        delete index[uploadId];
        indexDirty = true;
      }
    }
  }
  if (indexDirty) {
    writeJsonAtomic(path.join(staging, 'index.json'), index);
  }

  const indexedNames = new Set(Object.values(index).map((e) => `${e.uploadId}${e.ext}`));
  for (const f of fs.readdirSync(staging)) {
    if (f.startsWith('quota.json') || f.startsWith('index.json') || f.endsWith('.tmp')) continue;
    if (indexedNames.has(f)) continue;
    const fullPath = path.join(staging, f);
    try {
      const st = fs.statSync(fullPath);
      if (st.isFile() && now - st.mtimeMs > STAGING_TTL_MS) {
        moveToTrash(fullPath, `${now}_${f}`);
      }
    } catch {
      /* ignore */
    }
  }

  cleanupTrash(now);
}

export function sweepExtMedia(): Promise<void> {
  return withExtMediaLock(() => {
    const staging = extStagingDir();
    const now = nowMs();
    if (!fs.existsSync(staging)) {
      cleanupTrash(now);
      return;
    }
    const index = readIndexMap();
    let changed = false;
    for (const [uploadId, entry] of Object.entries(index)) {
      if (entry && entry.status === 'staged' && now > entry.expiresAt) {
        const filePath = path.join(staging, `${entry.uploadId}${entry.ext}`);
        if (fs.existsSync(filePath)) {
          moveToTrash(filePath, `${now}_${entry.uploadId}${entry.ext}`);
        }
        delete index[uploadId];
        changed = true;
        logExtAdmin({
          ts: now,
          agentId: entry.agentId,
          keyPrefix: '',
          chatId: '',
          action: 'upload_expired',
          ok: true,
          uploadId: entry.uploadId,
        });
      }
    }
    if (changed) {
      writeJsonAtomic(indexFilePath(), index);
    }
    cleanupTrash(now);
  });
}

export function startExtMediaSweeper(): () => void {
  const timer = setInterval(() => {
    void sweepExtMedia().catch(() => {});
  }, EXT_MEDIA_SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
