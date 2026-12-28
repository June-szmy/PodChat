// 公用进程内串行写队列、原子落盘与损坏 JSON 备份恢复（v1.18.0 B1）
//
// 供 core/ext-media.ts 与 core/ext-msg-quota.ts 共享，避免重复实现锁与原子写。
import fs from 'node:fs';
import path from 'node:path';

export type SerialLock = <T>(fn: () => Promise<T> | T) => Promise<T>;

/**
 * 创建进程内 FIFO Promise 串行锁：
 * 前序任务抛异常时不会断链，后续任务仍按入队顺序执行。
 */
export function createSerialQueue(): SerialLock {
  let chain: Promise<void> = Promise.resolve();
  return function withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** 确保父目录存在后，先写 `${filePath}.tmp` 再 `renameSync` 原子替换目标文件。 */
export function writeFileAtomic(filePath: string, data: Buffer | string): void {
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.tmp`;
  if (typeof data === 'string') {
    fs.writeFileSync(tmp, data, 'utf8');
  } else {
    fs.writeFileSync(tmp, data);
  }
  fs.renameSync(tmp, filePath);
}

/** 序列化为缩进 2 格的 JSON 并原子落盘。 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

/** 本地日历日键 `YYYY-MM-DD`。 */
export function localDateKey(ms = Date.now()): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 距本地次日 00:00 的秒数（至少 1）。 */
export function retryAfterMidnightSec(ms = Date.now()): number {
  const d = new Date(ms);
  const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
  return Math.max(1, Math.ceil((nextMidnight - ms) / 1000));
}

/**
 * 读取 JSON 文件；不存在返回 `fallback()`；
 * 解析失败时将损坏文件 rename 为 `${filePath}.corrupt.${Date.now()}` 并回调 `onCorrupt`，再返回 `fallback()`。
 */
export function loadOrRecoverJson<T>(
  filePath: string,
  fallback: () => T,
  onCorrupt?: (backupPath: string, err: unknown) => void,
): T {
  if (!fs.existsSync(filePath)) {
    return fallback();
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch (err) {
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    try {
      fs.renameSync(filePath, backupPath);
    } catch {
      try {
        fs.copyFileSync(filePath, backupPath);
      } catch {
        /* ignore */
      }
    }
    onCorrupt?.(backupPath, err);
    return fallback();
  }
}
