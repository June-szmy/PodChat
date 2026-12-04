// 验收脚本的隔离守卫（v0.21.12 新增）
//
// ★ 为什么要有这个文件：
//   2026-11-26 查孤儿消息时发现，`accept-p1b.mjs` 在**自己的进程里** import 了
//   `apps/server/src/db/index.ts` 和 `core/repo.ts`，但**从没设 `process.env.DATA_DIR`**。
//   于是 `config.ts` 的 `dataDir()` 回落到 `appRoot()/data` = **live 库**，
//   脚本再拿隔离实例的 chat.id 去 `appendMessage()` —— live 里没有这个 chat，
//   一行 `[pass]` 孤儿就这么落进去了（实测复现：跑一次 messages 1371→1372）。
//
// ★ 两道防线（缺一不可）：
//   ① **本文件（前置）**：任何 import 了本文件的脚本，从这一刻起 `PODCHAT_TEST='1'`，
//      且若 `DATA_DIR` 还没设，就指到 `tmp/isolate-<pid>`。放在**第一条 import** 的位置。
//   ② **`db/index.ts` 的硬闸**：`PODCHAT_TEST='1'` 且目标路径不在 `tmp/` 下面 → 直接抛错。
//      这道闸才是真的守卫：忘了 import 本文件的脚本也写不进 live 库。
//
// ★ 用法（每个验收脚本的第一条 import）：
//     import './lib/isolate.mjs';
//   脚本自己有 `const DATA = ...` 的，在它后面补一句 `useDataDir(DATA)` 即可对齐父子进程。
//
// Created by Zhili
// Executive Produced by June
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/** 从这一刻起，本进程算「测试进程」—— db/index.ts 的硬闸据此生效 */
process.env.PODCHAT_TEST = '1';

/** 没设就指到 per-pid 的临时目录（设了就不动，脚本自己的 DATA 优先） */
if (!process.env.DATA_DIR) {
  const dir = path.join(ROOT, 'tmp', `isolate-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.DATA_DIR = dir;
}

/** 脚本算好自己的 DATA 之后调它，保证**父进程与子服务指向同一个库** */
export function useDataDir(dir) {
  process.env.DATA_DIR = dir;
  return dir;
}

/** 拿当前进程会用到的库路径（不 import 服务端模块，自己算，避免「一 import 就开库」） */
export function currentDbPath() {
  const raw = process.env.DATA_DIR;
  const dir = raw ? (path.isAbsolute(raw) ? raw : path.resolve(ROOT, raw)) : path.join(ROOT, 'data');
  return path.join(dir, 'app.db');
}

/**
 * 断言当前进程确实落在 `tmp/` 下面的库上。
 *
 * @param {string} [childDbPath] 子服务 `/api/health` 报的 `db`（有就一起比——父子必须同库）
 * @returns {{ parent: string, child: string | null }}
 */
export function assertIsolated(childDbPath = null) {
  const parent = currentDbPath();
  const rel = path.relative(ROOT, parent);
  const inTmp = rel.split(path.sep).includes('tmp') && !rel.startsWith('..');
  if (!inTmp) {
    throw new Error(
      `[isolate] 父进程的库不在 tmp/ 下：${parent}\n` +
        `           这会写脏 live 库。请在本脚本的 import 之前设 process.env.DATA_DIR。`,
    );
  }
  if (childDbPath) {
    const a = path.resolve(parent);
    const b = path.resolve(childDbPath);
    if (a !== b) {
      throw new Error(`[isolate] 父子进程库不一致：\n  父 ${a}\n  子 ${b}\n  两边必须是同一个 tmp 库。`);
    }
  }
  return { parent, child: childDbPath };
}

export const ISOLATED_ROOT = ROOT;
